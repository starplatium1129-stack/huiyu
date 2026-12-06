use super::{sd_cpp_runtime::rename_with_retry, *};
use crate::onnx_runtime::{self, PinnedFile};
use flate2::read::GzDecoder;
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
};

const NATIVE_PREFIX: &str = "package/bin/napi-v6/win32/x64/";
const ARM64_PREFIX: &str = "package/bin/napi-v6/win32/arm64/";
const TAR_BLOCK: usize = 512;
const MAX_EXTRACTED: u64 = 256 * 1024 * 1024;
const MAX_TAR_STREAM: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;
pub(super) const LABEL: &str = "Microsoft ONNX Runtime 1.31.1（WebGPU GPU / CPU 免 Python）";

pub(super) fn windows_build() -> Option<u64> {
    #[cfg(windows)]
    {
        hardware::windows_build().map(u64::from)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub(super) fn support_reason(
    windows_x64: bool,
    build: Option<u64>,
    minimum: u64,
) -> Option<String> {
    if !windows_x64 {
        Some("ONNX Runtime 安装包适用于 Windows x64".into())
    } else if build.is_none_or(|build| build < minimum) {
        Some("ONNX Runtime 需要 Windows 10 22H2（19045）或更新版本".into())
    } else {
        None
    }
}

impl ControlService {
    pub(super) async fn install_ort_runtime(
        &self,
        models_root: &Path,
        operation: &Value,
        cancel: &CancellationToken,
        require_webgpu: bool,
    ) -> Result<()> {
        let manifest = onnx_runtime::manifest()?;
        let target = onnx_runtime::runtime_dir(models_root);
        let ready = move |dir: &Path| onnx_runtime::installed_runtime_dir(dir)
            .is_ok_and(|kind| !require_webgpu || kind == onnx_runtime::RuntimeKind::WebGpu);
        if ready(&target) {
            return Ok(());
        }
        let cache = models_root
            .join("_runners/.downloads")
            .join(&manifest.runtime_id);
        let pinned = &manifest.archive.file;
        let file = Artifact::plain(
            pinned.path.clone(),
            manifest.archive.url.clone(),
            pinned.bytes,
            pinned.sha256.clone(),
        );
        self.download_native_files(&cache, &[file], operation, cancel)
            .await?;
        if operation["kind"] == "prepare-pixai" {
            self.stage(operation, 2);
        }
        self.native_progress(
            operation,
            json!({"phase":"installing","message":"安装并核验 ONNX Runtime"}),
        );
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            let mut archive = pinned.verify_full(&cache, &cancel)?;
            static INSTALL: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _install = INSTALL
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if ready(&target) {
                return Ok(());
            }
            if require_webgpu && onnx_runtime::legacy_runtime_loaded() {
                return Err(ApiError::new(409, "ORT_IN_USE", "旧版 ONNX Runtime 正在使用，请重启绘遇后先升级反推"));
            }
            install(
                &mut archive.file,
                &target,
                &manifest.files,
                &manifest.runtime_id,
                &cancel,
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "ORT_INSTALL_FAILED", "ONNX Runtime 安装未完成"))?
    }
}

fn invalid(message: &str) -> ApiError {
    ApiError::new(502, "ARCHIVE_INVALID", message)
}

fn tar_text(field: &[u8]) -> Result<&str> {
    let end = field
        .iter()
        .position(|&byte| byte == 0)
        .unwrap_or(field.len());
    if field[end..].iter().any(|&byte| byte != 0) {
        return Err(invalid("ONNX Runtime TAR 文本字段无效"));
    }
    std::str::from_utf8(&field[..end]).map_err(|_| invalid("ONNX Runtime TAR 文本字段无效"))
}

fn tar_octal(field: &[u8]) -> Result<u64> {
    let field = std::str::from_utf8(field)
        .unwrap_or_default()
        .trim_matches(' ');
    let digits = field.trim_end_matches(['\0', ' ']);
    if digits.is_empty() || !digits.bytes().all(|byte| matches!(byte, b'0'..=b'7')) {
        return Err(invalid("ONNX Runtime TAR 数字字段无效"));
    }
    u64::from_str_radix(digits, 8).map_err(|_| invalid("ONNX Runtime TAR 数字字段无效"))
}

fn tar_entry(header: &[u8; TAR_BLOCK]) -> Result<(String, u64, bool)> {
    let checksum = header[..148]
        .iter()
        .chain(&header[156..])
        .map(|&byte| u64::from(byte))
        .sum::<u64>()
        + 8 * u64::from(b' ');
    if tar_octal(&header[148..156])? != checksum {
        return Err(invalid("ONNX Runtime TAR 文件头校验失败"));
    }
    let prefix = match &header[257..265] {
        b"ustar\x0000" => tar_text(&header[345..500])?,
        bytes if bytes.iter().all(|&byte| byte == 0) => "",
        _ => return Err(invalid("ONNX Runtime TAR 文件头格式无效")),
    };
    let directory = match header[156] {
        0 | b'0' => false,
        b'5' => true,
        _ => return Err(invalid("ONNX Runtime TAR 包含不安全的条目类型")),
    };
    let size = tar_octal(&header[124..136])?;
    let name = tar_text(&header[..100])?;
    let name = if directory {
        name.strip_suffix('/').unwrap_or(name)
    } else {
        name
    };
    let safe = |path: &str| {
        path.split('/').all(|part| {
            !part.is_empty()
                && !part.ends_with('.')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-[]".contains(&b))
        })
    };
    if !safe(name)
        || (!prefix.is_empty() && !safe(prefix))
        || (directory && size != 0)
        || header[157..257].iter().any(|&byte| byte != 0)
    {
        return Err(invalid("ONNX Runtime TAR 包含不安全的路径或文件链接"));
    }
    let path = if prefix.is_empty() {
        name.into()
    } else {
        format!("{prefix}/{name}")
    };
    Ok((path, size, directory))
}

fn extract<'a>(
    archive: impl Read,
    dest: &Path,
    files: &'a [PinnedFile],
    cancel: &CancellationToken,
) -> Result<Vec<(&'a PinnedFile, crate::fast_trust::Fingerprint)>> {
    let mut reader = GzDecoder::new(archive).take(MAX_TAR_STREAM);
    let mut names = HashSet::new();
    let mut verified = Vec::new();
    let mut extracted_bytes = 0u64;
    let mut buffer = [0; 64 * 1024];
    let mut header = [0; TAR_BLOCK];
    loop {
        stopped(cancel)?;
        reader.read_exact(&mut header)?;
        if header.iter().all(|&byte| byte == 0) {
            reader.read_exact(&mut header)?;
            if header.iter().any(|&byte| byte != 0) {
                return Err(invalid("ONNX Runtime TAR 结束标记无效"));
            }
            // Drain to gzip EOF to verify its CRC and reject entries after the end marker.
            loop {
                stopped(cancel)?;
                let len = reader.read(&mut buffer)?;
                if len == 0 {
                    break;
                }
                if buffer[..len].iter().any(|&byte| byte != 0) {
                    return Err(invalid("ONNX Runtime TAR 结束标记后包含数据"));
                }
            }
            break;
        }
        let (path, size, directory) = tar_entry(&header)?;
        if names.len() == MAX_ENTRIES || !names.insert(path.to_ascii_lowercase()) {
            return Err(invalid("ONNX Runtime TAR 路径重复或条目过多"));
        }
        let padding = size.next_multiple_of(TAR_BLOCK as u64) - size;
        if size + padding >= reader.limit() {
            return Err(invalid("ONNX Runtime TAR 超出解压上限"));
        }
        let pinned = path
            .strip_prefix(NATIVE_PREFIX)
            .and_then(|name| files.iter().find(|file| file.path == name));
        let binary = Path::new(&path).extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("dll") || extension.eq_ignore_ascii_case("exe")
        });
        let foreign_dll = path
            .strip_prefix(ARM64_PREFIX)
            .is_some_and(|name| files.iter().any(|file| file.path == name));
        if binary && (directory || (pinned.is_none() && !foreign_dll)) {
            return Err(invalid("ONNX Runtime TAR 包含未登记的 Windows 二进制文件"));
        }
        let mut output = pinned
            .map(|file| {
                if size != file.bytes {
                    return Err(invalid("ONNX Runtime DLL 文件大小不符"));
                }
                extracted_bytes += size;
                if extracted_bytes > MAX_EXTRACTED {
                    return Err(invalid("ONNX Runtime DLL 超出解压上限"));
                }
                let mut options = OpenOptions::new();
                options.create_new(true).read(true).write(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.share_mode(1);
                }
                Ok(options.open(dest.join(&file.path))?)
            })
            .transpose()?;

        let mut sha = Sha256::new();
        let mut remaining = size;
        while remaining > 0 {
            stopped(cancel)?;
            let length = remaining.min(buffer.len() as u64) as usize;
            reader.read_exact(&mut buffer[..length])?;
            remaining -= length as u64;
            let bytes = &buffer[..length];
            if let Some(output) = &mut output {
                sha.update(bytes);
                output.write_all(bytes)?;
            }
        }
        let padding = &mut buffer[..padding as usize];
        reader.read_exact(padding)?;
        if padding.iter().any(|&byte| byte != 0) {
            return Err(invalid("ONNX Runtime TAR 填充无效"));
        }
        if let (Some(file), Some(output)) = (pinned, output) {
            if hex::encode(sha.finalize()) != file.sha256 {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_DIGEST_MISMATCH",
                    format!("ONNX Runtime DLL 摘要不符：{}", file.path),
                ));
            }
            output.sync_all()?;
            verified.push((file, crate::fast_trust::Fingerprint::of(&output)?));
        }
    }
    // A reader that exhausted its budget may still have unverified gzip data.
    if reader.limit() == 0 || (MAX_TAR_STREAM - reader.limit()) % TAR_BLOCK as u64 != 0 {
        return Err(invalid("ONNX Runtime TAR 长度无效或超出解压上限"));
    }
    if verified.len() != files.len() {
        return Err(invalid("ONNX Runtime 压缩包缺少已登记的 DLL"));
    }
    Ok(verified)
}

fn install(
    archive: &mut File,
    target: &Path,
    files: &[PinnedFile],
    runtime_id: &str,
    cancel: &CancellationToken,
) -> Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::invalid("ONNX Runtime 目录无效"))?;
    plan::safe_directory(target)?;
    fs::create_dir_all(parent)?;
    #[cfg(windows)]
    let (_parent_pin, _) = sd_cpp_runtime::pin_directory_no_delete(parent)?;
    let staging = tempfile::Builder::new()
        .prefix(".ort-install-")
        .tempdir_in(parent)?;
    let staged = staging.path().join("runtime");
    fs::create_dir(&staged)?;
    #[cfg(windows)]
    let (staged_pin, staged_id) = sd_cpp_runtime::pin_directory_no_delete(&staged)?;
    let verified = extract(archive, &staged, files, cancel)?;
    let mut receipt = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(staged.join(onnx_runtime::RECEIPT))?;
    receipt.write_all(&serde_json::to_vec_pretty(
        &json!({"schemaVersion":1,"runtimeId":runtime_id}),
    )?)?;
    receipt.sync_all()?;
    drop(receipt);
    stopped(cancel)?;
    plan::safe_directory(target)?;
    plan::safe_directory(&staged)?;
    #[cfg(windows)]
    {
        if crate::file_identity::path(&staged, true)? != staged_id {
            return Err(invalid("ONNX Runtime 暂存目录已改变"));
        }
        drop(staged_pin);
    }
    let previous = staging.path().join("previous");
    let had_previous = match fs::symlink_metadata(target) {
        Ok(_) => {
            rename_with_retry(target, &previous)?;
            true
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(err) => return Err(err.into()),
    };
    if let Err(error) = rename_with_retry(&staged, target) {
        if had_previous && let Err(restore) = rename_with_retry(&previous, target) {
            let saved = staging.keep().join("previous");
            return Err(ApiError::new(
                500,
                "ORT_RECOVERY_NEEDED",
                format!(
                    "ONNX Runtime 安装失败（{error}）；恢复失败（{restore}），旧版本保留于 {}",
                    saved.display()
                ),
            ));
        }
        return Err(error.into());
    }
    for (file, fingerprint) in verified {
        crate::fast_trust::record_verified(&target.join(&file.path), &file.sha256, &fingerprint);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};

    const DLL: &str = "package/bin/napi-v6/win32/x64/onnxruntime.dll";

    fn header(name: &str, size: u64, kind: u8, prefix: &str) -> [u8; TAR_BLOCK] {
        let mut header = [0; TAR_BLOCK];
        header[..name.len()].copy_from_slice(name.as_bytes());
        header[124..135].copy_from_slice(format!("{size:011o}").as_bytes());
        header[148..156].fill(b' ');
        header[156] = kind;
        header[257..265].copy_from_slice(b"ustar\x0000");
        header[345..345 + prefix.len()].copy_from_slice(prefix.as_bytes());
        let checksum = header.iter().map(|&byte| u64::from(byte)).sum::<u64>();
        header[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
        header
    }

    fn gzip(tar: &[u8]) -> Vec<u8> {
        let mut archive = GzEncoder::new(Vec::new(), Compression::fast());
        archive.write_all(tar).unwrap();
        archive.finish().unwrap()
    }

    fn tar(entries: &[(&str, &[u8], u8, &str)]) -> Vec<u8> {
        let mut tar = Vec::new();
        for &(name, data, kind, prefix) in entries {
            tar.extend(header(name, data.len() as u64, kind, prefix));
            tar.extend(data);
            tar.resize(tar.len().next_multiple_of(TAR_BLOCK), 0);
        }
        tar.resize(tar.len() + 2 * TAR_BLOCK, 0);
        tar
    }

    fn pin(name: &str, data: &[u8]) -> PinnedFile {
        PinnedFile {
            path: name.into(),
            bytes: data.len() as u64,
            sha256: hex::encode(Sha256::digest(data)),
        }
    }

    #[test]
    fn installs_only_pinned_dlls_and_keeps_old_install_on_digest_failure() {
        let temp = tempfile::tempdir().unwrap();
        let data = b"pinned";
        let files = [
            pin("onnxruntime.dll", data),
            pin("dxcompiler.dll", b"shader compiler"),
            pin("DirectML.dll", b"directml"),
        ];
        let target = temp.path().join("runtime");
        let cancel = CancellationToken::new();
        let attempt = |dll: &[u8]| {
            let path = temp.path().join("test.tgz");
            fs::write(
                &path,
                gzip(&tar(&[
                    ("package/", b"", b'5', ""),
                    (DLL, dll, b'0', ""),
                    (
                        "dxcompiler.dll",
                        b"shader compiler",
                        b'0',
                        NATIVE_PREFIX.trim_end_matches('/'),
                    ),
                    (
                        "package/bin/napi-v6/win32/x64/DirectML.dll",
                        b"directml",
                        b'0',
                        "",
                    ),
                    (
                        "package/bin/napi-v6/win32/arm64/DirectML.dll",
                        b"foreign DLL",
                        b'0',
                        "",
                    ),
                    ("package/README.md", b"ignored", b'0', ""),
                ])),
            )
            .unwrap();
            install(
                &mut File::open(path).unwrap(),
                &target,
                &files,
                "test-ort",
                &cancel,
            )
        };
        attempt(data).unwrap();
        assert_eq!(fs::read(target.join("onnxruntime.dll")).unwrap(), data);
        for file in &files {
            assert!(crate::fast_trust::has_file_receipt(
                &target.join(&file.path),
                &file.sha256
            ));
        }
        assert_eq!(fs::read_dir(&target).unwrap().count(), 4);
        assert_eq!(
            serde_json::from_reader::<_, Value>(
                File::open(target.join(onnx_runtime::RECEIPT)).unwrap()
            )
            .unwrap()["runtimeId"],
            "test-ort"
        );
        assert_eq!(
            attempt(b"edited").unwrap_err().code,
            "ARCHIVE_DIGEST_MISMATCH"
        );
        assert_eq!(fs::read(target.join("onnxruntime.dll")).unwrap(), data);
    }

    #[test]
    fn rejects_unsafe_tar_paths_and_types_even_for_unselected_entries() {
        for (name, kind, prefix) in [
            ("../escape", b'0', ""),
            ("escape", b'0', "package/.."),
            ("C:/escape", b'0', ""),
            ("package\\escape", b'0', ""),
            ("package/link", b'2', ""),
            ("package/hardlink", b'1', ""),
            ("package/device", b'3', ""),
            ("package/pax", b'x', ""),
            ("package/bin/napi-v6/win32/x64/extra.DLL", b'0', ""),
            ("package/extra.EXE", b'0', ""),
            ("PACKAGE/BIN/NAPI-V6/WIN32/X64/ONNXRUNTIME.DLL", b'0', ""),
            (DLL, b'0', ""),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let archive = gzip(&tar(&[
                (DLL, b"pinned", b'0', ""),
                (name, b"", kind, prefix),
            ]));
            let error = extract(
                &archive[..],
                temp.path(),
                &[pin("onnxruntime.dll", b"pinned")],
                &CancellationToken::new(),
            )
            .err()
            .unwrap();
            assert_eq!(error.code, "ARCHIVE_INVALID", "{name}");
        }
    }

    #[test]
    fn rejects_bad_headers_truncation_missing_dlls_and_size_limits() {
        let good = tar(&[(DLL, b"pinned", b'0', "")]);
        let mut bad_checksum = good.clone();
        bad_checksum[148] = b'7';
        let mut bad_tail = good.clone();
        bad_tail.extend(header("package/later", 0, b'0', ""));
        let mut bad_gzip = gzip(&good);
        let crc = bad_gzip.len() - 8;
        bad_gzip[crc] ^= 1;
        let pin = pin("onnxruntime.dll", b"pinned");
        let mut oversize = pin.clone();
        oversize.bytes = MAX_EXTRACTED + 1;
        for (archive, file) in [
            (gzip(&bad_checksum), &pin),
            (gzip(&bad_tail), &pin),
            (bad_gzip, &pin),
            (gzip(&good[..TAR_BLOCK + 2]), &pin),
            (gzip(&[0; 2 * TAR_BLOCK]), &pin),
            (gzip(&header(DLL, 7, b'0', "")), &pin),
            (gzip(&header(DLL, MAX_EXTRACTED + 1, b'0', "")), &oversize),
            (
                gzip(&header("package/ignored", MAX_TAR_STREAM, b'0', "")),
                &pin,
            ),
        ] {
            let temp = tempfile::tempdir().unwrap();
            assert!(
                extract(
                    &archive[..],
                    temp.path(),
                    std::slice::from_ref(file),
                    &CancellationToken::new()
                )
                .is_err()
            );
        }
    }
}
