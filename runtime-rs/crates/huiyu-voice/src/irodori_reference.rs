//! Validate a local reference without passing an arbitrary file to the speech worker.
use huiyu_core::{
    error::{ApiError, Result},
    file_identity, file_paths,
};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};

const MAX_FILE_BYTES: u64 = 6 * 1024 * 1024;
const MAX_SECONDS: u64 = 15;
const MAX_CHUNKS: usize = 64;

fn unsafe_reference() -> ApiError {
    ApiError::new(
        400,
        "IRODORI_REFERENCE_UNSAFE",
        "参考音频必须是 Voice 目录内的普通本地文件，不能使用链接",
    )
}

fn reference_io(error: io::Error) -> ApiError {
    if error.kind() == io::ErrorKind::NotFound {
        ApiError::new(400, "IRODORI_REFERENCE_MISSING", "所选参考音频不存在")
    } else {
        unsafe_reference()
    }
}

fn invalid_wav() -> ApiError {
    ApiError::new(
        400,
        "IRODORI_REFERENCE_WAV",
        "请选择 16–96 kHz、单声道或双声道的 16 位 PCM WAV 参考音频",
    )
}

fn absolute_local(path: &Path) -> bool {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        // No UNC, raw device namespaces, or NTFS alternate data streams.
        if !matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return false;
        }
        if path.components().any(|part| {
            matches!(part, Component::Normal(name)
            if name.to_string_lossy().contains(':'))
        }) {
            return false;
        }
    }
    true
}

#[cfg(not(windows))]
fn relative_to(path: &Path, root: &Path) -> Option<PathBuf> {
    Some(path.strip_prefix(root).ok()?.to_path_buf())
}

#[cfg(windows)]
fn relative_to(path: &Path, root: &Path) -> Option<PathBuf> {
    let mut parts = path.components();
    for expected in root.components() {
        let actual = parts.next()?;
        if actual != expected
            && !actual
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&expected.as_os_str().to_string_lossy())
        {
            return None;
        }
    }
    Some(parts.as_path().to_path_buf())
}

fn has_wav_extension(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
}

struct OpenedReference {
    file: File,
    #[cfg(windows)]
    _parents: Vec<File>,
}

#[cfg(unix)]
fn open_reference(workspace: &Path, relative: &Path) -> Result<OpenedReference> {
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
    };
    const FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    let mut opened = OpenOptions::new()
        .read(true)
        .custom_flags(FLAGS | libc::O_DIRECTORY)
        .open(workspace)
        .map_err(reference_io)?;
    let mut parts = std::iter::once(OsStr::new("Voice"))
        .chain(relative.iter())
        .peekable();
    while let Some(name) = parts.next() {
        let name = CString::new(name.as_bytes()).map_err(|_| unsafe_reference())?;
        let directory = if parts.peek().is_some() {
            libc::O_DIRECTORY
        } else {
            0
        };
        // Each name is a single component relative to the already-open directory.
        // No component is followed if replaced by a link during traversal.
        let fd = unsafe { libc::openat(opened.as_raw_fd(), name.as_ptr(), FLAGS | directory) };
        if fd < 0 {
            return Err(reference_io(io::Error::last_os_error()));
        }
        // SAFETY: successful openat returns an owned descriptor.
        opened = unsafe { File::from_raw_fd(fd) };
    }
    Ok(OpenedReference { file: opened })
}

#[cfg(windows)]
fn open_reference(workspace: &Path, relative: &Path) -> Result<OpenedReference> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const OPEN_REPARSE: u32 = 0x0020_0000;
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const REPARSE_POINT: u32 = 0x0400;
    let target = workspace.join("Voice").join(relative);
    let parents = target.parent().ok_or_else(unsafe_reference)?;
    let mut pinned = Vec::new();
    let ancestors: Vec<_> = parents
        .ancestors()
        .take_while(|dir| dir.starts_with(workspace))
        .collect();
    for dir in ancestors.into_iter().rev() {
        let handle = OpenOptions::new()
            .read(true)
            .share_mode(3) // No FILE_SHARE_DELETE: keep each checked directory at this path.
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE)
            .open(dir)
            .map_err(reference_io)?;
        let meta = handle.metadata().map_err(reference_io)?;
        if !meta.is_dir() || meta.file_attributes() & REPARSE_POINT != 0 {
            return Err(unsafe_reference());
        }
        pinned.push(handle);
    }
    let file = OpenOptions::new()
        .read(true)
        .share_mode(1) // Keep the ordinary file stable during validation.
        .custom_flags(OPEN_REPARSE)
        .open(target)
        .map_err(reference_io)?;
    Ok(OpenedReference {
        file,
        _parents: pinned,
    })
}

#[cfg(not(any(unix, windows)))]
fn open_reference(_: &Path, _: &Path) -> Result<OpenedReference> {
    Err(unsafe_reference())
}

/// A validated open file, rather than permission for the worker to reopen
/// the owner's original pathname after validation.
pub struct PinnedReference {
    pub path: PathBuf,
    pub identity: file_identity::FileId,
    pub version: file_identity::Version,
    opened: OpenedReference,
    length: u64,
}

impl PinnedReference {
    /// Copy into a caller-owned private scratch directory for worker registration.
    /// Keep the returned temporary WAV alive until the worker acknowledges it.
    pub fn stage(mut self, temp_dir: &Path) -> Result<tempfile::NamedTempFile> {
        let stage_error =
            |_: io::Error| ApiError::new(503, "IRODORI_REFERENCE_STAGE", "无法准备本机参考音频");
        self.opened
            .file
            .seek(SeekFrom::Start(0))
            .map_err(stage_error)?;
        let mut staged = tempfile::Builder::new()
            .suffix(".wav")
            .tempfile_in(temp_dir)
            .map_err(stage_error)?;
        let copied = io::copy(
            &mut (&mut self.opened.file).take(self.length + 1),
            staged.as_file_mut(),
        )
        .map_err(stage_error)?;
        if copied != self.length
            || file_identity::file(&self.opened.file).map_err(reference_io)? != self.identity
            || file_identity::Version::of(&self.opened.file).map_err(reference_io)? != self.version
        {
            return Err(unsafe_reference());
        }
        staged.as_file_mut().flush().map_err(stage_error)?;
        Ok(staged)
    }
}

pub fn checked_reference(workspace: &Path, raw: &str) -> Result<PathBuf> {
    pinned_reference(workspace, raw).map(|reference| reference.path)
}

/// Only the user's explicitly configured base WAV within the workspace is accepted.
pub fn pinned_reference(workspace: &Path, raw: &str) -> Result<PinnedReference> {
    let path = Path::new(raw.trim());
    if path.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "IRODORI_REFERENCE_MISSING",
            "所选参考音频不存在",
        ));
    }
    if !absolute_local(path) || !absolute_local(workspace) {
        return Err(unsafe_reference());
    }
    if !has_wav_extension(path) {
        return Err(invalid_wav());
    }
    let canonical_workspace = fs::canonicalize(workspace).map_err(reference_io)?;
    if !absolute_local(&canonical_workspace) {
        return Err(unsafe_reference());
    }
    let path = file_paths::absolute(path).map_err(reference_io)?;
    let configured = file_paths::absolute(&workspace.join("Voice")).map_err(reference_io)?;
    let voice = canonical_workspace.join("Voice");
    let canonical_spelling = file_paths::absolute(&voice).map_err(reference_io)?;
    let relative = relative_to(&path, &configured)
        .or_else(|| relative_to(&path, &canonical_spelling))
        .filter(|r| {
            !r.as_os_str().is_empty()
                && r.components()
                    .all(|part| matches!(part, Component::Normal(_)))
        })
        .ok_or_else(unsafe_reference)?;

    let mut opened = open_reference(&canonical_workspace, &relative)?;
    let file = &mut opened.file;
    let identity = file_identity::file(file).map_err(reference_io)?;
    if identity.links != 1 {
        return Err(unsafe_reference());
    }
    let version = file_identity::Version::of(file).map_err(reference_io)?;
    let len = file.metadata().map_err(reference_io)?.len();
    if len > MAX_FILE_BYTES {
        return Err(ApiError::new(
            400,
            "IRODORI_REFERENCE_SIZE",
            "参考 WAV 文件不能超过 6 MiB",
        ));
    }
    validate_wav(file, len)?;

    let chosen = voice.join(relative);
    let canonical = fs::canonicalize(&chosen).map_err(reference_io)?;
    let resolved = relative_to(&canonical, &voice).ok_or_else(unsafe_reference)?;
    if canonical.to_str().is_none() || !has_wav_extension(&canonical) {
        return Err(unsafe_reference());
    }
    // Bind the canonical path returned to the validated file. The worker
    // receives only a staged copy of the original open handle, never this path.
    let again = open_reference(&canonical_workspace, &resolved)?;
    if file_identity::file(&again.file).map_err(reference_io)? != identity
        || file_identity::Version::of(&again.file).map_err(reference_io)? != version
    {
        return Err(unsafe_reference());
    }
    Ok(PinnedReference {
        path: canonical,
        identity,
        version,
        opened,
        length: len,
    })
}

fn le16(bytes: &[u8]) -> u16 {
    u16::from_le_bytes([bytes[0], bytes[1]])
}

fn le32(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn validate_wav(file: &mut File, len: u64) -> Result<()> {
    let mut header = [0; 12];
    file.read_exact(&mut header).map_err(|_| invalid_wav())?;
    if &header[..4] != b"RIFF"
        || &header[8..] != b"WAVE"
        || u64::from(le32(&header[4..8])) + 8 != len
    {
        return Err(invalid_wav());
    }
    let mut pos = 12;
    let mut format = None;
    let mut frames = None;
    for _ in 0..MAX_CHUNKS {
        if pos == len {
            break;
        }
        if len - pos < 8 {
            return Err(invalid_wav());
        }
        let mut chunk = [0; 8];
        file.read_exact(&mut chunk).map_err(|_| invalid_wav())?;
        let size = u64::from(le32(&chunk[4..]));
        let next = pos + 8 + size + (size & 1);
        if next > len {
            return Err(invalid_wav());
        }
        match &chunk[..4] {
            b"fmt " => {
                if format.is_some() || !matches!(size, 16 | 18) {
                    return Err(invalid_wav());
                }
                let mut fmt = [0; 18];
                file.read_exact(&mut fmt[..size as usize])
                    .map_err(|_| invalid_wav())?;
                let channels = le16(&fmt[2..]);
                let rate = le32(&fmt[4..]);
                let align = le16(&fmt[12..]);
                if le16(&fmt) != 1 // WAVE_FORMAT_PCM (signed little-endian at 16 bits).
                    || !matches!(channels, 1 | 2)
                    || !(16_000..=96_000).contains(&rate)
                    || le16(&fmt[14..]) != 16
                    || align != channels * 2
                    || le32(&fmt[8..]) != rate * u32::from(align)
                    || le16(&fmt[16..]) != 0
                {
                    return Err(invalid_wav());
                }
                format = Some((u64::from(rate), u64::from(align)));
            }
            b"data" => {
                let (_, align) = format.ok_or_else(invalid_wav)?;
                if frames.is_some() || size % align != 0 {
                    return Err(invalid_wav());
                }
                frames = Some(size / align);
            }
            _ => {}
        }
        file.seek(SeekFrom::Start(next))
            .map_err(|_| invalid_wav())?;
        pos = next;
    }
    if pos != len {
        return Err(invalid_wav());
    }
    let (rate, _) = format.ok_or_else(invalid_wav)?;
    let frames = frames.ok_or_else(invalid_wav)?;
    if frames * 2 < rate || frames > rate * MAX_SECONDS {
        return Err(ApiError::new(
            400,
            "IRODORI_REFERENCE_DURATION",
            "参考音频须在 0.5–15 秒之间",
        ));
    }
    Ok(())
}
