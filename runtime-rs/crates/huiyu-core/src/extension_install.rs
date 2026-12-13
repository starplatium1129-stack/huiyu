//! Local desktop packages only. The installed descriptor is the authority,
//! never the archive name, its paths or an adjacent checksum file.
use std::{
    fs,
    io::{self, Read},
    path::Path,
};

fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}

fn safe_dir(dir: &Path) -> bool {
    dir.is_absolute()
        && dir
            .ancestors()
            .all(|p| fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && plain(&m)))
}

fn unpack(path: &Path, stage: &Path, directory: &str, files: &[(&str, u64)]) -> io::Result<()> {
    let mut zip = zip::ZipArchive::new(fs::File::open(path)?)?;
    if zip.len() != files.len() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    for &(name, size) in files {
        if !name.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with('.')
                && part.chars().all(|c| {
                    c.is_ascii_alphanumeric()
                        || "._-@".contains(c)
                        || (directory.starts_with("live2d-") && ('一'..='鿿').contains(&c))
                })
        }) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut entry = zip.by_name(&format!("{directory}/{name}"))?;
        if entry.size() != size || !entry.is_file() || entry.encrypted() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let out = stage.join(name);
        fs::create_dir_all(out.parent().unwrap())?;
        if !safe_dir(out.parent().unwrap()) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut file = fs::File::create_new(out)?;
        if io::copy(&mut entry.by_ref().take(size + 1), &mut file)? != size {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

pub fn previous_version(workspace: &Path, valid: impl Fn(&str) -> bool) -> bool {
    let dir = workspace.join("extensions");
    safe_dir(&dir)
        && fs::read_dir(dir).is_ok_and(|entries| {
            entries.take(256).flatten().any(|e| {
                e.file_name().to_str().is_some_and(&valid)
                    && fs::symlink_metadata(e.path()).is_ok_and(|m| m.is_dir() && plain(&m))
            })
        })
}

/// Called with validated manifest fields. Never replace a directory, including
/// an incomplete installation which may contain user files.
pub fn restore<'a>(
    app: &Path,
    workspace: &Path,
    package: &str,
    version: &str,
    directory: &str,
    files: impl Iterator<Item = (&'a str, u64)>,
    verify: impl Fn(&Path) -> bool,
) -> Option<std::path::PathBuf> {
    let root = workspace.join("extensions");
    let target = root.join(directory);
    if !directory
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || directory.is_empty()
        || !safe_dir(workspace)
    {
        return None;
    }
    let fallback = root.join(format!("{directory}.repaired"));
    for existing in [&target, &fallback] {
        if existing.is_dir() && verify(existing) {
            return Some(existing.clone());
        }
    }
    let target = match fs::symlink_metadata(&target) {
        Ok(m) if plain(&m) && m.is_dir() => fallback,
        Err(e) if e.kind() == io::ErrorKind::NotFound => target,
        _ => return None,
    };
    if !matches!(fs::symlink_metadata(&target), Err(e) if e.kind() == io::ErrorKind::NotFound) {
        return None;
    }
    let filename = format!("HUIYU-{package}-{version}.zip");
    if !filename
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
    {
        return None;
    }
    let mut dirs = vec![
        root.clone(),
        workspace.join("downloads"),
        crate::config::extension_root(app),
    ];
    if let Some(home) = std::env::var_os("USERPROFILE") {
        dirs.push(std::path::PathBuf::from(home).join("Downloads"));
    }
    // Sibling build outputs are for upgrades only. A development checkout
    // must not silently opt the user into unrelated optional features.
    if let Some(parent) = workspace.parent()
        && let Some((prefix, _)) = directory.split_once('-')
        && previous_version(workspace, |name| {
            name.split_once('-').is_some_and(|(kind, hash)| {
                kind == prefix && hash.len() == 24 && hash.bytes().all(|b| b.is_ascii_hexdigit())
            })
        })
    {
        dirs.push(parent.join("AI-CG-Studio/runtime/desktop-updates"));
    }
    let files: Vec<_> = files.collect();
    let total = files.iter().map(|f| f.1).sum::<u64>();
    if total == 0 || total > 512 * 1024 * 1024 {
        return None;
    }
    // Only throttle failures. The cache can never authorize loading a file.
    use std::{
        sync::Mutex,
        time::{Instant, SystemTime},
    };
    type Failure = (std::path::PathBuf, String, u64, SystemTime, Instant);
    static FAILURES: Mutex<Vec<Failure>> = Mutex::new(Vec::new());
    for dir in dirs {
        let path = dir.join(&filename);
        if !safe_dir(&dir) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !plain(&meta) || !meta.is_file() || meta.len() > total + 1024 * 1024 {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if FAILURES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|(p, d, size, time, at)| {
                p == &path
                    && d == directory
                    && *size == meta.len()
                    && *time == modified
                    && at.elapsed().as_secs() < 30
            })
        {
            continue;
        }
        if !root.exists() && fs::create_dir(&root).is_err() {
            return None;
        }
        if !safe_dir(&root) {
            return None;
        }
        let Ok(stage) = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(&root)
        else {
            return None;
        };
        if unpack(&path, stage.path(), directory, &files).is_err() || !verify(stage.path()) {
            let mut failed = FAILURES.lock().unwrap_or_else(|e| e.into_inner());
            if failed.len() >= 16 {
                failed.remove(0);
            }
            failed.push((
                path,
                directory.to_owned(),
                meta.len(),
                modified,
                Instant::now(),
            ));
            continue;
        }
        if matches!(target.try_exists(), Ok(false)) && fs::rename(stage.path(), &target).is_ok() {
            // The staged directory has changed names. Do not remove a new
            // directory that might appear under its former name.
            let _ = stage.keep();
        }
        // A concurrent installer may also have completed first.
        return (target.is_dir() && verify(&target)).then_some(target);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn only_pinned_files_are_published_and_existing_directories_survive() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("extensions");
        fs::create_dir(&root).unwrap();
        let target = root.join("python-1234567890abcdef12345678");
        let package = root.join("HUIYU-Python-1.0.0.zip");
        let write = |name: &str, data: &[u8]| {
            let mut archive = zip::ZipWriter::new(fs::File::create(&package).unwrap());
            archive
                .start_file(
                    format!("python-1234567890abcdef12345678/{name}"),
                    zip::write::SimpleFileOptions::default(),
                )
                .unwrap();
            archive.write_all(data).unwrap();
            let archive = archive.finish().unwrap();
            // Give each replacement a distinct timestamp even on coarse filesystems.
            archive
                .set_modified(
                    std::time::UNIX_EPOCH
                        + std::time::Duration::from_secs(if data == b"evil" { 120 } else { 240 }),
                )
                .unwrap();
        };
        let install = || {
            restore(
                temp.path(),
                temp.path(),
                "Python",
                "1.0.0",
                "python-1234567890abcdef12345678",
                [("tools/worker.py", 4)].into_iter(),
                |stage| fs::read(stage.join("tools/worker.py")).unwrap() == b"good",
            )
        };
        write("../escape", b"good");
        assert!(install().is_none());
        assert!(!root.join("escape").exists());
        write("tools/worker.py", b"evil");
        assert!(install().is_none());
        assert!(!target.exists());
        write("tools/worker.py", b"good");
        assert_eq!(install().as_ref(), Some(&target));
        fs::write(target.join("tools/worker.py"), b"edit").unwrap();
        let fixed = install().unwrap();
        assert_ne!(fixed, target);
        assert_eq!(install(), Some(fixed));
        assert_eq!(fs::read(target.join("tools/worker.py")).unwrap(), b"edit");
    }
}
