use huiyu_core::zip64::{self, ZipLimits};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PackKind {
    Portraits,
    Showcase,
}

pub(super) const MAX_FILES: usize = 100_000;
pub(super) const MAX_PACK_BYTES: u64 = 32 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
static PORTRAIT_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^popular-[a-z0-9_-]+\.(?:png|jpe?g|webp)$").unwrap()
});
static PARTICLE_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^p_[a-z0-9_-]+\.json$").unwrap()
});
static SHOWCASE_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^(?:sc[0-9]{3,}|artist_[a-z0-9_-]+|pc_[a-z0-9_-]+|lora_[a-z0-9_-]+)\.(?:jpg|png|webp)$").unwrap()
});

pub(super) fn sanitize_target(kind: PackKind, raw_name: &str) -> Result<Option<PathBuf>, String> {
    if raw_name.contains(['\\', '\0', ':']) || raw_name.starts_with('/') {
        return Err(format!("压缩包内含非法路径：{raw_name}"));
    }
    let parts = raw_name.strip_suffix('/').unwrap_or(raw_name).split('/');
    if parts.clone().any(|p| p.is_empty() || p.starts_with('.')) {
        return Err(format!("压缩包内含越界或隐藏路径：{raw_name}"));
    }
    if raw_name.ends_with('/') {
        return Ok(None);
    }
    match kind {
        PackKind::Portraits => {
            let normalized = raw_name
                .strip_prefix("pack/")
                .unwrap_or(raw_name);
            if let Some(tail) = normalized
                .strip_prefix("assets/particles/")
                .or_else(|| normalized.strip_prefix("particles/"))
            {
                if PARTICLE_NAME.is_match(tail) {
                    return Ok(Some(PathBuf::from("assets").join("particles").join(tail)));
                }
                return Ok(None);
            }
            let file_name = if let Some(tail) = normalized.strip_prefix("assets/characters/") {
                tail
            } else if let Some(tail) = normalized.strip_prefix("characters/") {
                tail
            } else if !normalized.contains('/') {
                normalized
            } else {
                return Ok(None);
            };
            if PORTRAIT_NAME.is_match(file_name) {
                Ok(Some(PathBuf::from("assets").join("characters").join(file_name)))
            } else {
                Ok(None)
            }
        }
        PackKind::Showcase => {
            let normalized = raw_name
                .strip_prefix("showcase/")
                .unwrap_or(raw_name);
            if normalized == "manifest.json" {
                return Ok(Some(PathBuf::from("manifest.json")));
            }
            if let Some((dir, file_name)) = normalized.split_once('/')
                && matches!(dir, "images" | "thumbs")
                && SHOWCASE_NAME.is_match(file_name)
            {
                return Ok(Some(PathBuf::from(dir).join(file_name)));
            }
            Ok(None)
        }
    }
}

pub(super) fn extract_pack<F>(
    archive_path: &Path,
    dest_dir: &Path,
    kind: PackKind,
    expected: (usize, u64),
    cancel: &CancellationToken,
    on_progress: F,
) -> Result<(usize, u64), String>
where
    F: FnMut(usize, usize),
{
    extract_pack_inner(
        archive_path,
        dest_dir,
        kind,
        Some(expected),
        expected.1,
        false,
        cancel,
        on_progress,
    )
}

pub(super) fn extract_pack_unbounded<F>(
    archive_path: &Path,
    dest_dir: &Path,
    kind: PackKind,
    archive_bytes_hint: u64,
    cancel: &CancellationToken,
    on_progress: F,
) -> Result<(usize, u64), String>
where
    F: FnMut(usize, usize),
{
    let max_unbounded = archive_bytes_hint
        .saturating_mul(2)
        .saturating_add(64 * 1024 * 1024)
        .min(MAX_PACK_BYTES);
    extract_pack_inner(
        archive_path,
        dest_dir,
        kind,
        None,
        max_unbounded,
        false,
        cancel,
        on_progress,
    )
}

pub(super) fn extract_pack_overlay<F>(
    archive_path: &Path,
    dest_dir: &Path,
    kind: PackKind,
    expected: (usize, u64),
    cancel: &CancellationToken,
    on_progress: F,
) -> Result<(usize, u64), String>
where
    F: FnMut(usize, usize),
{
    extract_pack_inner(
        archive_path,
        dest_dir,
        kind,
        Some(expected),
        expected.1,
        true,
        cancel,
        on_progress,
    )
}

pub(super) fn clone_tree_hardlink_or_copy(
    src_dir: &Path,
    dst_dir: &Path,
    cancel: &CancellationToken,
) -> Result<(), String> {
    fs::create_dir_all(dst_dir).map_err(|e| format!("创建暂存目录失败：{e}"))?;
    let mut stack = vec![(src_dir.to_path_buf(), dst_dir.to_path_buf())];
    while let Some((src, dst)) = stack.pop() {
        if cancel.is_cancelled() {
            return Err("CANCELLED".into());
        }
        let entries = fs::read_dir(&src).map_err(|e| format!("读取现有资源目录失败：{e}"))?;
        for entry in entries {
            if cancel.is_cancelled() {
                return Err("CANCELLED".into());
            }
            let entry = entry.map_err(|e| format!("遍历现有资源目录失败：{e}"))?;
            let meta = entry.metadata().map_err(|e| format!("读取文件元数据失败：{e}"))?;
            let src_path = entry.path();
            let dst_path = dst.join(entry.file_name());
            if meta.is_dir() {
                fs::create_dir_all(&dst_path).map_err(|e| format!("创建暂存子目录失败：{e}"))?;
                stack.push((src_path, dst_path));
            } else if meta.is_file() {
                if fs::hard_link(&src_path, &dst_path).is_err() {
                    fs::copy(&src_path, &dst_path)
                        .map_err(|e| format!("复制旧版资源文件失败：{e}"))?;
                }
            }
        }
    }
    Ok(())
}

pub(super) fn apply_removed_files(
    dest_dir: &Path,
    kind: PackKind,
    removed_files: &[String],
) -> Result<(), String> {
    for raw in removed_files {
        let Some(rel) = sanitize_target(kind, raw)? else {
            return Err(format!("增量补丁含非法的删除路径：{raw}"));
        };
        let target = dest_dir.join(rel);
        if target.exists() {
            fs::remove_file(&target).map_err(|e| format!("清理旧版样张文件失败 ({raw})：{e}"))?;
        }
    }
    Ok(())
}

pub(super) fn measure_tree(dir: &Path) -> Result<(usize, u64), String> {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let entries = fs::read_dir(&cur).map_err(|e| format!("统计资源目录失败：{e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("遍历资源目录失败：{e}"))?;
            let meta = entry.metadata().map_err(|e| format!("读取文件大小失败：{e}"))?;
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                files += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    Ok((files, bytes))
}

fn extract_pack_inner<F>(
    archive_path: &Path,
    dest_dir: &Path,
    kind: PackKind,
    expected: Option<(usize, u64)>,
    max_unbounded_bytes: u64,
    overlay: bool,
    cancel: &CancellationToken,
    mut on_progress: F,
) -> Result<(usize, u64), String>
where
    F: FnMut(usize, usize),
{
    let mut file = File::open(archive_path).map_err(|e| format!("打开资源压缩包失败：{e}"))?;
    let (entries, cd_offset) = zip64::read_entries(
        &mut file,
        ZipLimits {
            max_files: MAX_FILES,
            max_cd_bytes: 128 * 1024 * 1024,
        },
    )
    .map_err(|e| e.into_string("读取压缩包目录失败"))?;
    let mut targets = Vec::new();
    let mut paths = HashSet::new();
    let mut declared_bytes = 0_u64;
    let byte_limit = expected.map(|(_, bytes)| bytes).unwrap_or(max_unbounded_bytes);
    for entry in entries {
        if cancel.is_cancelled() {
            return Err("CANCELLED".into());
        }
        if entry.is_unix_symlink() {
            return Err(format!("拒绝解压符号链接：{}", entry.name));
        }
        if let Some(rel) = sanitize_target(kind, &entry.name)? {
            if !paths.insert(rel.to_string_lossy().to_ascii_lowercase()) {
                return Err(format!("压缩包包含重复目标：{}", entry.name));
            }
            declared_bytes = declared_bytes.saturating_add(entry.uncompressed_size);
            if entry.uncompressed_size > MAX_FILE_BYTES || declared_bytes > byte_limit {
                return Err(format!("ZIP 解压大小超过资源索引或单文件限制：{}", entry.name));
            }
            targets.push((entry, rel));
        }
    }
    match expected {
        Some(exp) => {
            if targets.is_empty() || (targets.len(), declared_bytes) != exp {
                return Err("资源压缩包的文件数或解压大小与索引不匹配".into());
            }
        }
        None => {
            if targets.is_empty() || targets.len() > MAX_FILES {
                return Err("资源压缩包的文件数量超出有效范围".into());
            }
        }
    }
    if !overlay
        && kind == PackKind::Showcase
        && (!paths.contains("manifest.json")
            || !paths.iter().any(|path| path.starts_with("images")))
    {
        return Err("样张资源包缺少 manifest.json 或原图".into());
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压目录失败：{e}"))?;
    let table = zip64::crc32_table();
    let total = targets.len();
    let mut extracted_files = 0usize;
    let mut extracted_bytes = 0u64;
    let mut buf = vec![0u8; 256 * 1024];
    let mut created_dirs = HashSet::<PathBuf>::new();
    created_dirs.insert(dest_dir.to_path_buf());

    for (index, (entry, rel)) in targets.into_iter().enumerate() {
        if cancel.is_cancelled() {
            return Err("CANCELLED".into());
        }
        zip64::seek_entry_data(&mut file, &entry, cd_offset, false)
            .map_err(|e| e.into_string("定位压缩条目失败"))?;

        let out_path = dest_dir.join(&rel);
        if let Some(parent) = out_path.parent()
            && !created_dirs.contains(parent)
        {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
            created_dirs.insert(parent.to_path_buf());
        }
        // Unlink existing hardlinked/old file first so overlay never mutates the live `current` tree.
        if overlay && out_path.exists() {
            fs::remove_file(&out_path).map_err(|e| format!("替换旧文件失败：{}（{e}）", entry.name))?;
        }
        let out_file = File::create_new(&out_path).map_err(|e| format!("写入文件失败：{e}"))?;
        let cap = (entry.uncompressed_size as usize).clamp(8 * 1024, 512 * 1024);
        let mut out = BufWriter::with_capacity(cap, out_file);
        let (written, actual_crc) = zip64::stream_entry(
            &mut file,
            &entry,
            entry.uncompressed_size,
            &table,
            &mut buf,
            cancel,
            |chunk| out.write_all(chunk),
        )
        .map_err(|e| e.into_string("解压写入失败"))?;
        out.flush().map_err(|e: io::Error| format!("刷盘失败：{e}"))?;
        if written != entry.uncompressed_size || actual_crc != entry.crc32 {
            return Err(format!("文件校验失败（CRC 或长度不匹配）：{}", entry.name));
        }
        extracted_files += 1;
        extracted_bytes += written;
        if (index + 1) % 8 == 0 || index + 1 == total {
            on_progress(index + 1, total);
        }
    }

    Ok((extracted_files, extracted_bytes))
}
