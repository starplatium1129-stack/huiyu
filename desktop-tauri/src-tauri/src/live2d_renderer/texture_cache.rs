use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, OnceLock};
use std::time::UNIX_EPOCH;

use image::RgbaImage;
use live2d_native::renderer::{
    self, EncodedTextureMips, TextureMipFormat, mip_level_count,
};
use ring::digest::{Context, SHA256};

const MAGIC_V2: &[u8; 8] = b"AICSBC71";
const LEGACY_RGBA_MAGIC: &[u8; 8] = b"AICSRG01";
const HEADER_V2_BYTES: usize = 24;
const MAX_DIMENSION: u32 = 8192;
static WRITE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(super) enum PreparedTexture {
    CachedMips(EncodedTextureMips),
    DecodedFull {
        image: RgbaImage,
        dst_width: u32,
        dst_height: u32,
        cache_path: Option<PathBuf>,
    },
}

fn mip_payload_bytes(width: u32, height: u32, mip_count: u32, format: TextureMipFormat) -> Option<u64> {
    let mut total = 0u64;
    for level in 0..mip_count {
        let (mw, mh) = renderer::mip_dimensions(width, height, level);
        let level_bytes = match format {
            TextureMipFormat::Rgba8UnormSrgb => u64::from(mw) * u64::from(mh) * 4,
            TextureMipFormat::Bc7RgbaUnormSrgb => {
                u64::from(mw.div_ceil(4)) * u64::from(mh.div_ceil(4)) * 16
            }
        };
        total = total.checked_add(level_bytes)?;
    }
    Some(total)
}

fn fingerprint(source: &Path, scale: u32, supports_bc7: bool, root: Option<&Path>) -> Option<PathBuf> {
    let root = root?;
    let metadata = source.metadata().ok()?;
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let mut key = Context::new(&SHA256);
    key.update(source.as_os_str().as_encoded_bytes());
    key.update(&metadata.len().to_le_bytes());
    key.update(&modified.as_nanos().to_le_bytes());
    key.update(&scale.to_le_bytes());
    key.update(&[u8::from(supports_bc7)]);
    let digest: String = key.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    Some(root.join(format!("{digest}.bc7m")))
}

fn read_v2(path: &Path, supports_bc7: bool) -> Option<EncodedTextureMips> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let mut header = [0u8; HEADER_V2_BYTES];
    file.read_exact(&mut header).ok()?;
    if &header[..8] != MAGIC_V2 {
        return None;
    }
    let width = u32::from_le_bytes(header[8..12].try_into().ok()?);
    let height = u32::from_le_bytes(header[12..16].try_into().ok()?);
    let mip_count = header[16];
    let format = TextureMipFormat::from_u8(header[17])?;
    if !(1..=MAX_DIMENSION).contains(&width) || !(1..=MAX_DIMENSION).contains(&height) {
        return None;
    }
    if u32::from(mip_count) != mip_level_count(width, height) {
        return None;
    }
    if format == TextureMipFormat::Bc7RgbaUnormSrgb
        && (!supports_bc7 || width < 4 || height < 4 || width % 4 != 0 || height % 4 != 0)
    {
        return None;
    }
    let payload_size = mip_payload_bytes(width, height, u32::from(mip_count), format)?;
    if length != payload_size.checked_add(HEADER_V2_BYTES as u64)? {
        return None;
    }
    let payload_usize = usize::try_from(payload_size).ok()?;
    let mut data = vec![0u8; payload_usize];
    file.read_exact(&mut data).ok()?;
    Some(EncodedTextureMips {
        width,
        height,
        mip_count,
        format,
        data,
    })
}

fn write_v2(path: &Path, mips: &EncodedTextureMips) {
    let Some(root) = path.parent() else { return; };
    if fs::create_dir_all(root).is_err() { return; }
    let serial = WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = path.with_extension(format!("{}.{}.tmp", std::process::id(), serial));
    let result = (|| -> std::io::Result<()> {
        let mut file = File::create(&temporary)?;
        let mut header = [0u8; HEADER_V2_BYTES];
        header[..8].copy_from_slice(MAGIC_V2);
        header[8..12].copy_from_slice(&mips.width.to_le_bytes());
        header[12..16].copy_from_slice(&mips.height.to_le_bytes());
        header[16] = mips.mip_count;
        header[17] = mips.format as u8;
        file.write_all(&header)?;
        file.write_all(&mips.data)?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() { let _ = fs::remove_file(temporary); }
}

fn cleanup_stale_cache_files(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return; };
    let own_marker = format!(".{}.", std::process::id());
    for entry in entries.flatten() {
        let path = entry.path();
        match path.extension().and_then(|e| e.to_str()) {
            Some("tmp") => {
                if !path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.contains(&own_marker))
                {
                    let _ = fs::remove_file(path);
                }
            }
            Some("rgba") => {
                let is_legacy = File::open(&path)
                    .and_then(|mut f| {
                        let mut magic = [0u8; 8];
                        f.read_exact(&mut magic)?;
                        Ok(&magic == LEGACY_RGBA_MAGIC)
                    })
                    .unwrap_or(false);
                if is_legacy {
                    let _ = fs::remove_file(path);
                }
            }
            _ => {}
        }
    }
}

fn schedule_legacy_cleanup_once(root: &Path) {
    static CLEANED: OnceLock<()> = OnceLock::new();
    let dir = root.to_path_buf();
    CLEANED.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("live2d-cache-cleanup".into())
            .spawn(move || cleanup_stale_cache_files(&dir));
    });
}

fn write_behind(path: PathBuf, mips: EncodedTextureMips) {
    // Allow up to 8192x8192 mipmapped RGBA fallback (341 MiB); BC7 is ~85 MiB.
    const MAX_CACHED_BYTES: usize = 384 * 1024 * 1024;
    if mips.data.len() > MAX_CACHED_BYTES { return; }
    type CacheWrite = (PathBuf, EncodedTextureMips);
    static WRITER: OnceLock<Option<mpsc::SyncSender<CacheWrite>>> = OnceLock::new();
    let initial_root = path.parent().map(Path::to_path_buf);
    if let Some(sender) = WRITER.get_or_init(|| {
        if let Some(root) = initial_root {
            cleanup_stale_cache_files(&root);
        }
        let (sender, receiver) = mpsc::sync_channel::<CacheWrite>(8);
        std::thread::Builder::new()
            .name("live2d-texture-cache".into())
            .spawn(move || {
                while let Ok((path, mips)) = receiver.recv() {
                    write_v2(&path, &mips);
                }
            })
            .ok()
            .map(|_| sender)
    }) {
        // The cache is optional. Skip a write if the bounded queue is full.
        let _ = sender.try_send((path, mips));
    }
}

fn prepare(
    source: &Path,
    scale: u32,
    supports_bc7: bool,
    root: Option<&Path>,
) -> Result<PreparedTexture, String> {
    let cached = fingerprint(source, scale, supports_bc7, root);
    if let Some(mips) = cached.as_deref().and_then(|p| read_v2(p, supports_bc7)) {
        return Ok(PreparedTexture::CachedMips(mips));
    }
    let image = image::open(source)
        .map_err(|error| format!("open texture {}: {error}", source.display()))?
        .into_rgba8();
    let (src_w, src_h) = image.dimensions();
    let (dst_width, dst_height) = super::frame_pacing::texture_dimensions(src_w, src_h, scale);
    if src_w > MAX_DIMENSION || src_h > MAX_DIMENSION || dst_width > MAX_DIMENSION || dst_height > MAX_DIMENSION {
        return Err(format!("Live2D texture exceeds the GPU limit: {}", source.display()));
    }
    // An asset can be replaced while its previous bytes are decoding.
    let cache_path = cached.filter(|path| fingerprint(source, scale, supports_bc7, root).as_ref() == Some(path));
    Ok(PreparedTexture::DecodedFull {
        image,
        dst_width,
        dst_height,
        cache_path,
    })
}

/// Keep upload order and bound the number of decoded textures held at once.
pub(super) fn load(
    directory: &Path,
    textures: &[String],
    scale: u32,
    supports_bc7: bool,
    cache: Option<&Path>,
    mut consume: impl FnMut(PreparedTexture) -> Result<Option<(PathBuf, EncodedTextureMips)>, String>,
) -> Result<(), String> {
    if let Some(root) = cache {
        schedule_legacy_cleanup_once(root);
    }
    let workers = std::thread::available_parallelism()
        .map_or(1, |parallelism| parallelism.get().min(4));
    for group in textures.chunks(workers) {
        std::thread::scope(|scope| {
            let jobs: Vec<_> = group
                .iter()
                .map(|name| {
                    scope.spawn(move || prepare(&directory.join(name), scale, supports_bc7, cache))
                })
                .collect();
            let mut outcome = Ok(());
            for job in jobs {
                match job
                    .join()
                    .map_err(|_| "Live2D texture decoding stopped".to_owned())
                    .and_then(|result| result)
                {
                    Ok(prepared) if outcome.is_ok() => match consume(prepared) {
                        Ok(Some((path, encoded))) => write_behind(path, encoded),
                        Ok(None) => {}
                        Err(error) => outcome = Err(error),
                    },
                    Ok(_) => {}
                    Err(error) => outcome = Err(error),
                }
            }
            outcome
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_disk_cache_roundtrip_and_bc7_key_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("atlas.png");
        fs::write(&src, b"fake-png-bytes").unwrap();

        let key_bc7 = fingerprint(&src, 2, true, Some(dir.path())).unwrap();
        let key_rgba = fingerprint(&src, 2, false, Some(dir.path())).unwrap();
        assert_ne!(key_bc7, key_rgba);
        assert_eq!(key_bc7.extension().and_then(|e| e.to_str()), Some("bc7m"));

        // Write a valid 8x4 BC7 mip chain (4 mips = 5 blocks = 80 bytes).
        let bc7_mips = EncodedTextureMips {
            width: 8,
            height: 4,
            mip_count: 4,
            format: TextureMipFormat::Bc7RgbaUnormSrgb,
            data: vec![0x40u8; 80],
        };
        write_v2(&key_bc7, &bc7_mips);

        // Loads cleanly when BC7 is supported, rejected when adapter lacks BC7.
        let loaded = read_v2(&key_bc7, true).expect("BC7 cache should read");
        assert_eq!(loaded.width, 8);
        assert_eq!(loaded.height, 4);
        assert_eq!(loaded.mip_count, 4);
        assert_eq!(loaded.format, TextureMipFormat::Bc7RgbaUnormSrgb);
        assert_eq!(loaded.data.len(), 80);
        assert!(read_v2(&key_bc7, false).is_none());

        // Truncated file is cleanly ignored.
        let bad = dir.path().join("bad.bc7m");
        fs::write(&bad, b"AICSBC71short").unwrap();
        assert!(read_v2(&bad, true).is_none());

        // Legacy AICSRG01 .rgba files are cleaned without touching unrelated files.
        let legacy = dir.path().join("old.rgba");
        let mut legacy_bytes = Vec::from(LEGACY_RGBA_MAGIC.as_slice());
        legacy_bytes.extend_from_slice(&[0u8; 24]);
        fs::write(&legacy, legacy_bytes).unwrap();
        let unrelated = dir.path().join("keep.rgba");
        fs::write(&unrelated, b"NOTMAGIC12345678").unwrap();
        cleanup_stale_cache_files(dir.path());
        assert!(!legacy.exists());
        assert!(unrelated.exists());
    }
}
