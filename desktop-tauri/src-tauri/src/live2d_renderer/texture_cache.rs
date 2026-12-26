use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, OnceLock};
use std::time::UNIX_EPOCH;

use image::RgbaImage;
use ring::digest::{Context, SHA256};

const MAGIC: &[u8; 8] = b"AICSRG01";
const MAX_DIMENSION: u32 = 8192;
static WRITE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct KernelRow {
    start: usize,
    weights: Vec<f32>,
}

fn lanczos3_kernel(x: f32) -> f32 {
    let ax = x.abs();
    if ax < 1e-6 {
        return 1.0;
    }
    if ax >= 3.0 {
        return 0.0;
    }
    let px = std::f32::consts::PI * ax;
    let px3 = px / 3.0;
    (px.sin() / px) * (px3.sin() / px3)
}

fn build_lanczos3_table(src_len: usize, dst_len: usize) -> Vec<KernelRow> {
    let ratio = src_len as f32 / dst_len as f32;
    let scale = ratio.max(1.0);
    let support = 3.0 * scale;
    let inv_scale = 1.0 / scale;
    (0..dst_len)
        .map(|d| {
            let center = (d as f32 + 0.5) * ratio - 0.5;
            let left = (center - support).floor().max(0.0) as usize;
            let right = ((center + support).ceil() as usize).min(src_len - 1);
            let mut weights = Vec::with_capacity(right - left + 1);
            let mut sum = 0.0f32;
            for s in left..=right {
                let w = lanczos3_kernel((s as f32 - center) * inv_scale);
                weights.push(w);
                sum += w;
            }
            if sum > 0.0 {
                let inv = 1.0 / sum;
                for w in &mut weights {
                    *w *= inv;
                }
            }
            KernelRow {
                start: left,
                weights,
            }
        })
        .collect()
}

fn resize_rgba_lanczos3_parallel(src: &RgbaImage, dst_w: u32, dst_h: u32) -> RgbaImage {
    let sw = src.width() as usize;
    let sh = src.height() as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let src_raw = src.as_raw();
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(12));

    let h_table = build_lanczos3_table(sw, dw);
    let mut temp = vec![0u8; dw * sh * 4];
    let h_rows_per_chunk = sh.div_ceil(threads).max(1);
    std::thread::scope(|scope| {
        for (chunk_idx, dst_chunk) in temp.chunks_mut(h_rows_per_chunk * dw * 4).enumerate() {
            let y0 = chunk_idx * h_rows_per_chunk;
            let h_table = &h_table;
            scope.spawn(move || {
                for (local_y, dst_row) in dst_chunk.chunks_exact_mut(dw * 4).enumerate() {
                    let src_row = &src_raw[(y0 + local_y) * sw * 4..(y0 + local_y + 1) * sw * 4];
                    for (dx, kernel) in h_table.iter().enumerate() {
                        let taps = &src_row[kernel.start * 4..(kernel.start + kernel.weights.len()) * 4];
                        let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                        for (px, &w) in taps.chunks_exact(4).zip(&kernel.weights) {
                            r += f32::from(px[0]) * w;
                            g += f32::from(px[1]) * w;
                            b += f32::from(px[2]) * w;
                            a += f32::from(px[3]) * w;
                        }
                        let out = &mut dst_row[dx * 4..dx * 4 + 4];
                        out[0] = r.round().clamp(0.0, 255.0) as u8;
                        out[1] = g.round().clamp(0.0, 255.0) as u8;
                        out[2] = b.round().clamp(0.0, 255.0) as u8;
                        out[3] = a.round().clamp(0.0, 255.0) as u8;
                    }
                }
            });
        }
    });

    let v_table = build_lanczos3_table(sh, dh);
    let mut dst = vec![0u8; dw * dh * 4];
    let v_rows_per_chunk = dh.div_ceil(threads).max(1);
    let temp_ref = &temp;
    std::thread::scope(|scope| {
        for (chunk_idx, dst_chunk) in dst.chunks_mut(v_rows_per_chunk * dw * 4).enumerate() {
            let dy0 = chunk_idx * v_rows_per_chunk;
            let v_table = &v_table;
            scope.spawn(move || {
                let mut acc = vec![0.0f32; dw * 4];
                for (local_y, dst_row) in dst_chunk.chunks_exact_mut(dw * 4).enumerate() {
                    let kernel = &v_table[dy0 + local_y];
                    acc.fill(0.0);
                    for (k, &w) in kernel.weights.iter().enumerate() {
                        let src_row = &temp_ref[(kernel.start + k) * dw * 4..(kernel.start + k + 1) * dw * 4];
                        for (slot, &byte) in acc.iter_mut().zip(src_row.iter()) {
                            *slot += f32::from(byte) * w;
                        }
                    }
                    for (out, &val) in dst_row.iter_mut().zip(acc.iter()) {
                        *out = val.round().clamp(0.0, 255.0) as u8;
                    }
                }
            });
        }
    });

    RgbaImage::from_raw(dst_w, dst_h, dst).expect("valid resized RGBA buffer")
}

fn fingerprint(source: &Path, scale: u32, root: Option<&Path>) -> Option<PathBuf> {
    let root = root?;
    let metadata = source.metadata().ok()?;
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let mut key = Context::new(&SHA256);
    key.update(source.as_os_str().as_encoded_bytes());
    key.update(&metadata.len().to_le_bytes());
    key.update(&modified.as_nanos().to_le_bytes());
    key.update(&scale.to_le_bytes());
    let digest: String = key.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    Some(root.join(format!("{digest}.rgba")))
}

fn read(path: &Path) -> Option<RgbaImage> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let mut header = [0; 16];
    file.read_exact(&mut header).ok()?;
    let width = u32::from_le_bytes(header[8..12].try_into().ok()?);
    let height = u32::from_le_bytes(header[12..16].try_into().ok()?);
    if &header[..8] != MAGIC || !(1..=MAX_DIMENSION).contains(&width) || !(1..=MAX_DIMENSION).contains(&height) {
        return None;
    }
    let size = u64::from(width) * u64::from(height) * 4;
    if length != size + header.len() as u64 { return None; }
    let mut data = vec![0; size as usize];
    file.read_exact(&mut data).ok()?;
    RgbaImage::from_raw(width, height, data)
}

fn write(path: &Path, image: &RgbaImage) {
    let Some(root) = path.parent() else { return; };
    if fs::create_dir_all(root).is_err() { return; }
    let serial = WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = path.with_extension(format!("{}.{}.tmp", std::process::id(), serial));
    let result = (|| -> std::io::Result<()> {
        let mut file = File::create(&temporary)?;
        let mut header = [0u8; 16];
        header[..8].copy_from_slice(MAGIC);
        header[8..12].copy_from_slice(&image.width().to_le_bytes());
        header[12..16].copy_from_slice(&image.height().to_le_bytes());
        file.write_all(&header)?;
        file.write_all(image.as_raw())?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() { let _ = fs::remove_file(temporary); }
}

fn cleanup_stale_tmp(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return; };
    let own_marker = format!(".{}.", std::process::id());
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("tmp")
            && !path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.contains(&own_marker))
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn write_behind(path: PathBuf, image: RgbaImage) {
    // Allow up to 8192x8192 RGBA (256 MiB) so 8K Live2D atlases (e.g. Nene) hit disk cache.
    const MAX_CACHED_IMAGE_BYTES: usize = 256 * 1024 * 1024;
    if image.as_raw().len() > MAX_CACHED_IMAGE_BYTES { return; }
    type ImageWrite = (PathBuf, RgbaImage);
    static WRITER: OnceLock<Option<mpsc::SyncSender<ImageWrite>>> = OnceLock::new();
    let initial_root = path.parent().map(Path::to_path_buf);
    if let Some(sender) = WRITER.get_or_init(|| {
        if let Some(root) = initial_root { cleanup_stale_tmp(&root); }
        let (sender, receiver) = mpsc::sync_channel::<ImageWrite>(8);
        std::thread::Builder::new().name("live2d-texture-cache".into()).spawn(move || {
            while let Ok((path, image)) = receiver.recv() {
                write(&path, &image);
            }
        }).ok().map(|_| sender)
    }) {
        // The cache is optional. Skip a write if the bounded queue is full.
        let _ = sender.try_send((path, image));
    }
}

fn decode(source: &Path, scale: u32, root: Option<&Path>) -> Result<(RgbaImage, Option<PathBuf>), String> {
    let cached = fingerprint(source, scale, root);
    if let Some(image) = cached.as_deref().and_then(read) { return Ok((image, None)); }
    let image = image::open(source).map_err(|error| format!("open texture {}: {error}", source.display()))?.into_rgba8();
    let (width, height) = super::frame_pacing::texture_dimensions(image.width(), image.height(), scale);
    if width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(format!("Live2D texture exceeds the GPU limit: {}", source.display()));
    }
    let image = if scale > 1 {
        resize_rgba_lanczos3_parallel(&image, width, height)
    } else { image };
    // An asset can be replaced while its previous bytes are decoding.
    let cached = cached.filter(|path| fingerprint(source, scale, root).as_ref() == Some(path));
    Ok((image, cached))
}

/// Keep upload order and bound the number of decoded textures held at once.
pub(super) fn load(
    directory: &Path,
    textures: &[String],
    scale: u32,
    cache: Option<&Path>,
    mut consume: impl FnMut(&RgbaImage),
) -> Result<(), String> {
    let workers = std::thread::available_parallelism().map_or(1, |parallelism| parallelism.get().min(4));
    for group in textures.chunks(workers) {
        std::thread::scope(|scope| {
            let jobs: Vec<_> = group.iter().map(|name| {
                scope.spawn(move || decode(&directory.join(name), scale, cache))
            }).collect();
            let mut outcome = Ok(());
            for job in jobs {
                match job.join().map_err(|_| "Live2D texture decoding stopped".to_owned()).and_then(|result| result) {
                    Ok((image, path)) if outcome.is_ok() => {
                        consume(&image);
                        if let Some(path) = path { write_behind(path, image); }
                    }
                    Ok(_) => {}
                    Err(error) => outcome = Err(error),
                }
            }
            outcome
        })?;
    }
    Ok(())
}
