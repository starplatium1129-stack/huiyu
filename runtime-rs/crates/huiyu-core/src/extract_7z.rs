use crate::file_paths;
use sevenz_rust2::{ArchiveReader, Password};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, BufWriter, Write},
    path::{Component, Path, PathBuf},
    time::Instant,
};

pub fn cli(args: &[String]) -> io::Result<Option<()>> {
    if args.get(1).map(String::as_str) != Some("extract-7z") {
        return Ok(None);
    }
    if args.len() != 4 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "用法: huiyu-runtime extract-7z <archive> <destination>",
        ));
    }
    extract(Path::new(&args[2]), Path::new(&args[3]))?;
    Ok(Some(()))
}

fn check_no_reparse_if_present(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let mut blocked = meta.file_type().is_symlink();
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
                if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    blocked = true;
                }
            }
            if blocked {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "禁止通过符号链接或重解析点解压文件",
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn ensure_clean_ancestors(root: &Path, target: &Path) -> io::Result<()> {
    let Ok(relative) = target.strip_prefix(root) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "压缩包路径越出目标目录",
        ));
    };
    let mut cursor = root.to_path_buf();
    for component in relative.components() {
        cursor.push(component.as_os_str());
        check_no_reparse_if_present(&cursor)?;
    }
    Ok(())
}

fn ensure_clean_destination_ancestors(destination: &Path) -> io::Result<()> {
    let abs = file_paths::absolute(destination)?;
    let mut cursor = PathBuf::new();
    for part in abs.components() {
        cursor.push(part.as_os_str());
        #[cfg(windows)]
        if matches!(
            part,
            Component::Prefix(prefix)
                if matches!(
                    prefix.kind(),
                    std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
                )
        ) {
            continue;
        }
        check_no_reparse_if_present(&cursor)?;
    }
    Ok(())
}

fn safe_relative(name: &str) -> io::Result<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.contains(':')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.bytes().any(|b| b == 0 || b < 0x20)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("压缩包包含非法路径：{name}"),
        ));
    }
    let normalized = trimmed.replace('\\', "/");
    let mut out = PathBuf::new();
    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("压缩包包含上级目录跳转：{name}"),
            ));
        }
        out.push(segment);
    }
    if out.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("压缩包路径无效：{name}"),
        ));
    }
    Ok(out)
}

fn ensure_clean_dir(
    root: &Path,
    dir: &Path,
    verified_dirs: &mut HashSet<PathBuf>,
) -> io::Result<()> {
    if verified_dirs.contains(dir) {
        return Ok(());
    }
    ensure_clean_ancestors(root, dir)?;
    fs::create_dir_all(dir)?;
    ensure_clean_ancestors(root, dir)?;
    verified_dirs.insert(dir.to_path_buf());
    Ok(())
}

fn copy_with_buf(
    reader: &mut dyn io::Read,
    writer: &mut impl Write,
    buf: &mut [u8],
) -> io::Result<()> {
    loop {
        let n = reader.read(buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn process_entry(
    entry: &sevenz_rust2::ArchiveEntry,
    reader: &mut dyn io::Read,
    root: &Path,
    total: u64,
    done: &mut u64,
    last_report: &mut Instant,
    verified_dirs: &mut HashSet<PathBuf>,
    copy_buf: &mut [u8],
) -> std::result::Result<bool, sevenz_rust2::Error> {
    *done += 1;
    if entry.is_anti_item {
        return Ok(true);
    }
    let rel =
        safe_relative(entry.name()).map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
    if rel.as_os_str().is_empty() {
        return Ok(true);
    }
    let target = root.join(&rel);
    if entry.is_directory {
        ensure_clean_dir(root, &target, verified_dirs)
            .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
    } else {
        if let Some(parent) = target.parent() {
            ensure_clean_dir(root, parent, verified_dirs)
                .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
        }
        check_no_reparse_if_present(&target)
            .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
        let out = File::create(&target)?;
        let cap = (entry.size as usize).clamp(8 * 1024, 512 * 1024);
        let mut writer = BufWriter::with_capacity(cap, out);
        copy_with_buf(reader, &mut writer, copy_buf)?;
        writer.flush()?;
    }
    if last_report.elapsed().as_millis() >= 200 || *done == total {
        *last_report = Instant::now();
        eprintln!(
            "HUIYU:ENV|{done}|{total}|正在解压（{done}/{total}）：{}",
            rel.display()
        );
    }
    Ok(true)
}

fn extract(archive: &Path, destination: &Path) -> io::Result<()> {
    if !archive.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "待解压的 .7z 文件不存在",
        ));
    }
    ensure_clean_destination_ancestors(destination)?;
    fs::create_dir_all(destination)?;
    check_no_reparse_if_present(destination)?;
    let root = file_paths::absolute(destination)?;
    let mut reader = ArchiveReader::open(archive, Password::empty())
        .map_err(|e| io::Error::other(format!("无法打开 .7z 运行包：{e}")))?;
    let total = reader.archive().files.len() as u64;
    let mut done = 0u64;
    let mut last_report = Instant::now();
    let mut verified_dirs = HashSet::new();
    verified_dirs.insert(root.clone());
    let mut copy_buf = vec![0u8; 512 * 1024];
    reader
        .for_each_entries(|entry, reader| {
            process_entry(
                entry,
                reader,
                &root,
                total,
                &mut done,
                &mut last_report,
                &mut verified_dirs,
                &mut copy_buf,
            )
        })
        .map_err(|e| io::Error::other(format!("解压 .7z 运行包失败：{e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_relative_rejects_traversal_and_control_bytes() {
        for bad in [
            "",
            "   ",
            "../evil.dll",
            "a/../../evil.dll",
            "a\\..\\evil.dll",
            "/abs/file",
            "\\abs\\file",
            "C:evil.dll",
            "C:\\evil.dll",
            "ok\0bad.dll",
            "ok\nbad.dll",
        ] {
            assert!(safe_relative(bad).is_err(), "expected rejection for {bad:?}");
        }
        assert_eq!(safe_relative("sub/dir/./file.dll").unwrap(), PathBuf::from("sub/dir/file.dll"));
    }

    #[test]
    fn ensure_clean_ancestors_rejects_dangling_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("dest");
        fs::create_dir_all(&root).unwrap();
        let outside = dir.path().join("outside-nonexistent.dll");
        let link = root.join("payload.dll");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_file(&outside, &link);
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &link);
        if created.is_err() {
            // Unprivileged Windows without Developer Mode cannot create file symlinks; skip gracefully.
            return;
        }
        assert!(!link.exists(), "fixture must be a dangling symlink");
        let err = ensure_clean_ancestors(&root, &link).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }
}
