use super::*;
use axum::body::Bytes;
use hmac::{Hmac, Mac};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{path::Path, sync::LazyLock, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex, Semaphore},
};

static CAPACITY: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(2)));
static HASHERS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(2)));
static SERIAL: Mutex<()> = Mutex::const_new(());
static OWNED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:aics_video_(?:ref|input)|aics_anima_input|huiyu_video_frame)_[a-f0-9]+\.(?:png|jpe?g|webp)|aics_video_motion_[a-f0-9]{40}\.mp4|(?:aics|huiyu)_video_audio_[a-f0-9]{40}\.wav)$")
        .unwrap()
});
#[derive(Clone, Copy)]
pub struct Limits {
    pub bytes: u64,
    pub files: u64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            bytes: 512 * 1024 * 1024,
            files: 1024,
        }
    }
}
impl Limits {
    pub fn from_environment() -> Self {
        let defaults = Self::default();
        Self {
            bytes: std::env::var("AICS_IMAGE_STORAGE_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|v| (1024..=8 * 1024 * 1024 * 1024).contains(v))
                .unwrap_or(defaults.bytes),
            files: std::env::var("AICS_IMAGE_STORAGE_FILES")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|v| (1..=100000).contains(v))
                .unwrap_or(defaults.files),
        }
    }
}
#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Anima,
    VideoInput,
    StudioVideoInput,
    VideoReference,
    NativeVideoReference,
    MotionVideo,
    DrivingAudio,
    StudioAudio,
}
impl Kind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Anima => "aics_anima_input",
            Self::VideoInput => "aics_video_input",
            Self::StudioVideoInput => "huiyu_video_frame",
            Self::VideoReference => "aics_video_ref",
            Self::NativeVideoReference => "huiyu_video_ref",
            Self::MotionVideo => "aics_video_motion",
            Self::DrivingAudio => "aics_video_audio",
            Self::StudioAudio => "huiyu_video_audio",
        }
    }
    pub(crate) fn format(self, bytes: &[u8]) -> Option<(&'static str, &'static str)> {
        match self {
            Self::MotionVideo => (crate::storage::detected_mime(bytes) == Some("video/mp4"))
                .then_some(("video/mp4", "mp4")),
            Self::DrivingAudio | Self::StudioAudio => crate::voice::is_pcm_wave(bytes).then_some(("audio/wav", "wav")),
            _ => decode::sniff(bytes),
        }
    }
    pub(super) fn maximum(self) -> usize {
        match self {
            Self::Anima => 16 * 1024 * 1024,
            _ => 20 * 1024 * 1024,
        }
    }
}
async fn name<B: AsRef<[u8]> + Send + Sync + 'static>(
    salt: Vec<u8>,
    owner: String,
    bytes: Arc<B>,
    extension: &'static str,
    kind: Kind,
    cancel: &CancellationToken,
) -> Result<String> {
    let scope = cancel.child_token();
    let _guard = scope.clone().drop_guard();
    let permit = tokio::select! {
        biased;
        _ = scope.cancelled() => return Err(inputs::cancelled()),
        permit = HASHERS.clone().acquire_owned() => permit.map_err(|_| inputs::cancelled())?,
    };
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if scope.is_cancelled() {
            return Err(inputs::cancelled());
        }
        let mut hmac = Hmac::<Sha256>::new_from_slice(&salt).expect("HMAC accepts owner salt");
        hmac.update(owner.as_bytes());
        hmac.update(&[0]);
        for chunk in bytes.as_ref().as_ref().chunks(1024 * 1024) {
            if scope.is_cancelled() {
                return Err(inputs::cancelled());
            }
            hmac.update(chunk);
        }
        if scope.is_cancelled() {
            return Err(inputs::cancelled());
        }
        Ok(format!(
            "{}_{}.{}",
            kind.prefix(),
            &hex::encode(hmac.finalize().into_bytes())[..40],
            extension
        ))
    })
    .await
    .map_err(|_| ApiError::new(503, "IMAGE_OWNER_UNAVAILABLE", "素材身份校验未完成"))?
}
pub(super) async fn owner_matches(
    root: &Path,
    filename: &str,
    bytes: Arc<Vec<u8>>,
    owner: &str,
    cancel: &CancellationToken,
) -> Result<bool> {
    owner_matches_for(root, filename, bytes, owner, Kind::Anima, cancel).await
}
pub(crate) async fn owner_matches_for(
    root: &Path,
    filename: &str,
    bytes: Arc<Vec<u8>>,
    owner: &str,
    kind: Kind,
    cancel: &CancellationToken,
) -> Result<bool> {
    let salt = tokio::fs::read(root.join(".aics-image-owner-salt")).await?;
    if salt.len() != 32 {
        return Err(ApiError::new(
            409,
            "IMAGE_STORAGE_INVALID",
            "素材身份文件损坏，请检查后重试。",
        ));
    }
    let Some((_, extension)) = kind.format(&bytes) else {
        return Ok(false);
    };
    Ok(filename == name(salt, owner.into(), bytes, extension, kind, cancel).await?)
}
async fn owner_salt(root: &Path, cancel: &CancellationToken) -> Result<Vec<u8>> {
    let target = root.join(".aics-image-owner-salt");
    match tokio::fs::read(&target).await {
        Ok(salt) => return Ok(salt), // Existing corrupt identities remain fail-closed.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut salt = Vec::with_capacity(32);
    salt.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    salt.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    let (file, pending) = tempfile::Builder::new()
        .prefix(".aics-image-owner-salt.")
        .suffix(".pending")
        .tempfile_in(root)?
        .into_parts();
    let file = tokio::fs::File::from_std(file);

    let mut file = file;
    file.write_all(&salt).await?;
    file.flush().await?;
    file.sync_all().await?;
    drop(file);
    if cancel.is_cancelled() {
        return Err(inputs::cancelled());
    }
    // The existing admission lock serializes writers; no-clobber publication
    // additionally preserves any identity installed by a racing external owner.
    match pending.persist_noclobber(&target) {
        Ok(()) => Ok(salt),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            Ok(tokio::fs::read(target).await?)
        }
        Err(error) => Err(error.error.into()),
    }
}

pub(super) async fn store(
    root: PathBuf,
    image: Bytes,
    owner: String,
    limits: Limits,
    cancel: CancellationToken,
) -> Result<String> {
    store_for(root, image, owner, limits, cancel, Kind::Anima).await
}
pub(crate) async fn store_for(
    root: PathBuf,
    image: Bytes,
    owner: String,
    limits: Limits,
    cancel: CancellationToken,
    kind: Kind,
) -> Result<String> {
    store_source_for(root, Source::Raw(image), owner, limits, cancel, kind).await
}

pub(crate) async fn store_media_for(
    root: PathBuf,
    media: crate::storage::Media,
    owner: String,
    limits: Limits,
    cancel: CancellationToken,
    kind: Kind,
) -> Result<String> {
    store_source_for(root, Source::Stored(media), owner, limits, cancel, kind).await
}

enum Source {
    Raw(Bytes),
    Stored(crate::storage::Media),
}

async fn store_source_for(
    root: PathBuf,
    source: Source,
    owner: String,
    limits: Limits,
    cancel: CancellationToken,
    kind: Kind,
) -> Result<String> {
    let permit = CAPACITY
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::new(503, "QUEUE_FULL", "素材写入队列已满，请稍后再试"))?;
    let _serial = tokio::select! {guard=SERIAL.lock()=>guard,_=cancel.cancelled()=>return Err(inputs::cancelled())};
    let bytes = match source {
        Source::Raw(bytes) => bytes,
        Source::Stored(media) => Bytes::from(read_original(media, kind.maximum(), &cancel, kind).await?),
    };
    if bytes.is_empty() || bytes.len() > kind.maximum() {
        return Err(error("INVALID_IMAGE", "图片数据超出大小限制"));
    }
    let extension = kind.format(&bytes)
        .ok_or_else(|| {
            error(
                "INVALID_IMAGE_FORMAT",
                match kind {
                    Kind::MotionVideo => "动作素材需要 MP4 视频",
                    Kind::DrivingAudio | Kind::StudioAudio => "配音需要单声道或立体声 PCM WAV 文件",
                    _ => "不支持的图片格式（仅限 PNG、JPEG、WebP）",
                },
            )
        })?
        .1;
    let bytes = Arc::new(bytes);
    tokio::fs::create_dir_all(&root).await?;
    let lock = root.join(".aics-image-admission.lock");
    let mut acquired = false;
    for _ in 0..100 {
        if cancel.is_cancelled() {
            return Err(inputs::cancelled());
        }
        match tokio::fs::create_dir(&lock).await {
            Ok(()) => {
                acquired = true;
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        tokio::select! {_=tokio::time::sleep(Duration::from_millis(20))=>{},_=cancel.cancelled()=>return Err(inputs::cancelled())}
    }
    if !acquired {
        return Err(ApiError::new(
            503,
            "IMAGE_STORAGE_BUSY",
            "素材写入繁忙；若网关曾异常退出，请检查素材锁后重试。",
        ));
    }
    let pending = lock.join(format!("{}_{}.tmp", kind.prefix(), uuid::Uuid::new_v4()));
    let result=async{
        let salt = owner_salt(&root, &cancel).await?;
        if salt.len()!=32{return Err(ApiError::new(409,"IMAGE_STORAGE_INVALID","素材身份文件损坏，请检查后重试。"))}let filename=name(salt,owner,bytes.clone(),extension,kind,&cancel).await?;let target=root.join(&filename);
        if stored_matches(&target, &bytes, &cancel).await? { return Ok(filename); }
        let (used_bytes, files) = usage(root.clone(), cancel.clone()).await?;
        if used_bytes.saturating_add(bytes.len()as u64)>limits.bytes||files+1>limits.files{return Err(ApiError::new(413,"IMAGE_QUOTA",format!("素材额度不足（{files}/{} 文件，{used_bytes}/{} 字节）；请先检查并整理未引用素材。",limits.files,limits.bytes)))}
        if !matches!(kind, Kind::MotionVideo | Kind::DrivingAudio | Kind::StudioAudio) {
            decode::validate(bytes.clone(), &cancel).await?;
        }
        if cancel.is_cancelled(){return Err(inputs::cancelled())}
        let file=tokio::fs::OpenOptions::new().write(true).create_new(true).open(&pending).await?;

        let mut file=file;
        file.write_all(&bytes).await?;
        // Tokio may still be writing in the background; finish and surface errors before publishing.
        // This is a visibility barrier, not a new crash-durability guarantee for uploaded images.
        file.flush().await?;
        drop(file);
        if cancel.is_cancelled(){return Err(inputs::cancelled())}tokio::fs::hard_link(&pending,target).await?;Ok(filename)
    }.await;
    let _ = tokio::fs::remove_file(&pending).await;
    let cleanup = tokio::fs::remove_dir(&lock).await;
    drop(permit);
    if result.is_ok() {
        cleanup?;
    }
    result
}

async fn stored_matches(path: &Path, bytes: &[u8], cancel: &CancellationToken) -> Result<bool> {
    let opened = tokio::select! { biased;
        _ = cancel.cancelled() => return Err(inputs::cancelled()),
        file = tokio::fs::File::open(path) => file,
    };
    let file = match opened {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    // Content-addressed retries compare bytes without allocating another full
    // image. One extra byte distinguishes a longer/corrupt existing file.
    let mut file = file.take(bytes.len() as u64 + 1);
    let mut buffer = vec![0; 256 * 1024];
    let mut offset = 0;
    let mut equal = true;
    loop {
        let count = tokio::select! { biased;
            _ = cancel.cancelled() => return Err(inputs::cancelled()),
            count = file.read(&mut buffer) => count?,
        };
        if count == 0 {
            break;
        }
        equal &= bytes.get(offset..offset + count) == Some(&buffer[..count]);
        offset += count;
    }
    Ok(equal && offset == bytes.len())
}

pub(crate) async fn read_media(
    media: crate::storage::Media,
    maximum: usize,
    cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    read_original(media, maximum, cancel, Kind::Anima).await
}
async fn read_original(
    media: crate::storage::Media,
    maximum: usize,
    cancel: &CancellationToken,
    kind: Kind,
) -> Result<Vec<u8>> {
    if cancel.is_cancelled() {
        return Err(inputs::cancelled());
    }
    if media.total_bytes == 0 || media.total_bytes > maximum as u64 {
        return Err(error("INVALID_IMAGE", "图片数据超出大小限制"));
    }
    let file = tokio::fs::File::open(&media.path).await?;
    let metadata = file.metadata().await?;
    if !metadata.is_file() || metadata.len() != media.total_bytes {
        return Err(error("MEDIA_INVALID", "任务图片已改变"));
    }
    let mut bytes = Vec::with_capacity(media.total_bytes as usize + 1);
    let mut file = file.take(media.total_bytes + 1);
    // A stop no longer waits for all source bytes before hashing can see it.
    tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(inputs::cancelled()),
        read = file.read_to_end(&mut bytes) => { read?; }
    }
    let scope = cancel.child_token();
    let _cancel_on_drop = scope.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        let mut hash = Sha256::new();
        for chunk in bytes.chunks(1024 * 1024) {
            if scope.is_cancelled() {
                return Err(inputs::cancelled());
            }
            hash.update(chunk);
        }
        if bytes.len() as u64 != media.total_bytes
            || hex::encode(hash.finalize()) != media.sha256
            || kind.format(&bytes).map(|(mime, _)| mime) != Some(media.mime.as_str())
        {
            return Err(error("MEDIA_INVALID", "素材原件校验失败"));
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| error("MEDIA_INVALID", "任务图片校验未完成"))?
}

async fn usage(root: PathBuf, cancel: CancellationToken) -> Result<(u64, u64)> {
    // The tracked upload keeps SERIAL and its on-disk lock while awaiting this
    // single filesystem job. Cancellation returns through the normal cleanup.
    tokio::task::spawn_blocking(move || {
        if cancel.is_cancelled() {
            return Err(inputs::cancelled());
        }
        let (mut bytes, mut files) = (0u64, 0u64);
        for entry in std::fs::read_dir(root)? {
            if cancel.is_cancelled() {
                return Err(inputs::cancelled());
            }
            let entry = entry?;
            if !OWNED.is_match(&entry.file_name().to_string_lossy()) {
                continue;
            }
            if !entry.file_type()?.is_file() {
                return Err(ApiError::new(
                    409,
                    "IMAGE_STORAGE_INVALID",
                    "素材库存在异常文件，请先检查。",
                ));
            }
            bytes = bytes.saturating_add(entry.metadata()?.len());
            files += 1;
        }
        if cancel.is_cancelled() {
            return Err(inputs::cancelled());
        }
        Ok((bytes, files))
    })
    .await
    .map_err(|_| ApiError::new(503, "IMAGE_STORAGE_UNAVAILABLE", "素材额度检查未完成"))?
}
