use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageDecoder, ImageFormat, ImageReader};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::Cursor;
pub(super) const PARTICLE_FORMAT_VERSION: u32 = 2;
const SOURCE_WIDTH: u32 = 200;
const MAX_GRID_HEIGHT: u32 = 600;
const PALETTE_SIZE: usize = 36;
const KMEANS_ITERS: usize = 12;
const FEATHER_RATIO: f64 = 0.05;
const ALPHA_THRESHOLD: u8 = 60;

struct SplitMix64(u64);
impl SplitMix64 {
    fn from_seed(seed: &str, salt: u64) -> Self {
        let base = seed
            .bytes()
            .fold(0_u64, |acc, b| acc.wrapping_add(u64::from(b)));
        Self(base ^ salt)
    }
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / ((1_u64 << 53) as f64))
    }
}

#[inline]
fn dist_sq_f32(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dr = a[0] - b[0];
    let dg = a[1] - b[1];
    let db = a[2] - b[2];
    dr * dr + dg * dg + db * db
}

#[inline]
fn nearest_center(pixel: [f32; 3], centers: &[[f32; 3]]) -> usize {
    let mut best_idx = 0;
    let mut best_dist = f32::INFINITY;
    for (i, center) in centers.iter().enumerate() {
        let d = dist_sq_f32(pixel, *center);
        if d < best_dist {
            best_dist = d;
            best_idx = i;
        }
    }
    best_idx
}

/// Deterministic k-means++ initialization followed by Lloyd iterations.
/// Matches build-particle-portraits.py's 36-color centroid quantization while
/// preserving small vivid accents (eyes, ribbons, highlights).
fn kmeans_palette(pixels: &[[f32; 3]], k: usize, seed: &str) -> Vec<[u8; 3]> {
    let k = k.min(pixels.len());
    if k == 0 {
        return Vec::new();
    }
    let mut rng = SplitMix64::from_seed(seed, 0x243f_6a88_85a3_08d3);
    let mut centers = Vec::with_capacity(k);
    let first = (rng.next_u64() as usize) % pixels.len();
    centers.push(pixels[first]);
    let mut min_dist_sq: Vec<f64> = pixels
        .iter()
        .map(|&p| f64::from(dist_sq_f32(p, centers[0])))
        .collect();
    for _ in 1..k {
        let total: f64 = min_dist_sq.iter().sum();
        if total <= 1e-6 {
            break;
        }
        let target = rng.next_f64() * total;
        let mut acc = 0.0;
        let mut chosen = pixels.len() - 1;
        for (i, &d) in min_dist_sq.iter().enumerate() {
            acc += d;
            if acc >= target {
                chosen = i;
                break;
            }
        }
        let next_center = pixels[chosen];
        centers.push(next_center);
        for (slot, &p) in min_dist_sq.iter_mut().zip(pixels.iter()) {
            let d = f64::from(dist_sq_f32(p, next_center));
            if d < *slot {
                *slot = d;
            }
        }
    }

    let c_len = centers.len();
    let mut sums = vec![[0.0_f64; 3]; c_len];
    let mut counts = vec![0_usize; c_len];
    for _ in 0..KMEANS_ITERS {
        sums.fill([0.0; 3]);
        counts.fill(0);
        for &p in pixels {
            let idx = nearest_center(p, &centers);
            counts[idx] += 1;
            sums[idx][0] += f64::from(p[0]);
            sums[idx][1] += f64::from(p[1]);
            sums[idx][2] += f64::from(p[2]);
        }
        for i in 0..c_len {
            if counts[i] > 0 {
                let inv = 1.0 / (counts[i] as f64);
                centers[i] = [
                    (sums[i][0] * inv) as f32,
                    (sums[i][1] * inv) as f32,
                    (sums[i][2] * inv) as f32,
                ];
            }
        }
    }

    counts.fill(0);
    for &p in pixels {
        counts[nearest_center(p, &centers)] += 1;
    }
    let mut ranked: Vec<([u8; 3], usize)> = centers
        .into_iter()
        .zip(counts)
        .filter(|(_, count)| *count > 0)
        .map(|(c, count)| {
            (
                [
                    c[0].round().clamp(0.0, 255.0) as u8,
                    c[1].round().clamp(0.0, 255.0) as u8,
                    c[2].round().clamp(0.0, 255.0) as u8,
                ],
                count,
            )
        })
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    ranked.into_iter().map(|(rgb, _)| rgb).collect()
}

pub(super) fn particles_need_upgrade(bytes: &[u8]) -> bool {
    serde_json::from_slice::<Value>(bytes)
        .ok()
        .and_then(|v| v.get("v").and_then(Value::as_u64))
        != Some(u64::from(PARTICLE_FORMAT_VERSION))
}

pub(super) fn build_particles(
    id: &str,
    revision: &str,
    image: &image::DynamicImage,
    cancel: Option<&CancellationToken>,
    started: Option<Instant>,
) -> Result<Bytes> {
    let (width, height) = (image.width(), image.height());
    let grid_w = SOURCE_WIDTH;
    let grid_h = ((f64::from(height) * (f64::from(SOURCE_WIDTH) / f64::from(width))).round() as u32)
        .clamp(1, MAX_GRID_HEIGHT);
    if width < 5 || height < 5 || grid_w < 5 || grid_h < 5 {
        return Err(invalid("图片尺寸过小或宽高比过于极端，无法生成粒子头像"));
    }
    let grid = image
        .resize_exact(grid_w, grid_h, image::imageops::FilterType::Lanczos3)
        .to_rgba8();
    if let (Some(c), Some(s)) = (cancel, started) {
        check(c, s)?;
    }

    let opaque: Vec<[f32; 3]> = grid
        .pixels()
        .filter(|p| p[3] > ALPHA_THRESHOLD)
        .map(|p| [f32::from(p[0]), f32::from(p[1]), f32::from(p[2])])
        .collect();
    if opaque.is_empty() {
        return Err(invalid("图片没有可生成粒子的可见内容"));
    }

    let palette = kmeans_palette(&opaque, PALETTE_SIZE, id);
    if palette.is_empty() {
        return Err(invalid("图片没有可生成粒子的可见内容"));
    }
    if let (Some(c), Some(s)) = (cancel, started) {
        check(c, s)?;
    }

    let palette_f32: Vec<[f32; 3]> = palette
        .iter()
        .map(|p| [f32::from(p[0]), f32::from(p[1]), f32::from(p[2])])
        .collect();
    let mut feather_rng = SplitMix64::from_seed(id, 0x1319_8a2e_0370_7344);
    let mut cells = String::with_capacity((grid_w as usize) * (grid_h as usize));
    let inv_w = if grid_w > 1 {
        1.0 / f64::from(grid_w - 1)
    } else {
        0.0
    };
    let inv_h = if grid_h > 1 {
        1.0 / f64::from(grid_h - 1)
    } else {
        0.0
    };

    for y in 0..grid_h {
        let y_norm = f64::from(y) * inv_h;
        let fy_lin = (y_norm.min(1.0 - y_norm) / FEATHER_RATIO).clamp(0.0, 1.0);
        let fy = fy_lin * fy_lin * (3.0 - 2.0 * fy_lin);
        for x in 0..grid_w {
            let p = grid.get_pixel(x, y);
            if p[3] <= ALPHA_THRESHOLD {
                cells.push('.');
                continue;
            }
            let x_norm = f64::from(x) * inv_w;
            let fx_lin = (x_norm.min(1.0 - x_norm) / FEATHER_RATIO).clamp(0.0, 1.0);
            let fx = fx_lin * fx_lin * (3.0 - 2.0 * fx_lin);
            let keep = fx * fy;
            if keep < 1.0 && feather_rng.next_f64() >= keep {
                cells.push('.');
                continue;
            }
            let index = nearest_center(
                [f32::from(p[0]), f32::from(p[1]), f32::from(p[2])],
                &palette_f32,
            );
            cells.push(char::from_digit(index as u32, 36).unwrap());
        }
    }

    let particles = serde_json::to_vec(&json!({
        "id": id,
        "v": PARTICLE_FORMAT_VERSION,
        "sourceSha256": revision,
        "aspect": f64::from(width) / f64::from(height),
        "palette": palette
            .iter()
            .map(|p| format!("#{:02x}{:02x}{:02x}", p[0], p[1], p[2]))
            .collect::<Vec<_>>(),
        "grid": {
            "w": grid_w,
            "h": grid_h,
            "cells": cells
        }
    }))?
    .into();
    Ok(particles)
}

pub(super) struct Art {
    pub portrait: Bytes,
    pub thumbnail: Bytes,
    pub particles: Bytes,
    pub revision: String,
    pub width: u32,
    pub height: u32,
    pub transparent: bool,
}
fn png(image: &image::DynamicImage) -> Result<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    image
        .write_to(&mut out, ImageFormat::Png)
        .map_err(|_| invalid("无法编码图片"))?;
    Ok(out.into_inner())
}
pub(super) fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
// image-webp allocates EXIF from declared chunk sizes before reading its bytes.
// Bound every RIFF chunk first; bytes after the RIFF container are not image data.
fn webp_container(bytes: &[u8]) -> Result<&[u8]> {
    let invalid = || super::invalid("WebP 数据块超出文件边界");
    let size = bytes.get(4..8).ok_or_else(invalid)?;
    let end = (u32::from_le_bytes(size.try_into().unwrap()) as usize)
        .checked_add(8)
        .filter(|end| *end >= 12 && *end <= bytes.len())
        .ok_or_else(invalid)?;
    webp_chunks(&bytes[12..end], true)?;
    Ok(&bytes[..end])
}
fn webp_chunks(mut bytes: &[u8], frames: bool) -> Result<()> {
    let invalid = || super::invalid("WebP 数据块超出文件边界");
    while !bytes.is_empty() {
        let header = bytes.get(..8).ok_or_else(invalid)?;
        let size = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
        let end = 8usize.checked_add(size).ok_or_else(invalid)?;
        let padded = end
            .checked_add(size & 1)
            .filter(|end| *end <= bytes.len())
            .ok_or_else(invalid)?;
        // The codec also discovers metadata inside the first animation frame.
        if frames && &header[..4] == b"ANMF" {
            webp_chunks(bytes.get(24..end).ok_or_else(invalid)?, false)?;
        }
        bytes = &bytes[padded..];
    }
    Ok(())
}
pub(super) fn build(
    id: &str,
    data: String,
    cancel: &CancellationToken,
    started: Instant,
) -> Result<Art> {
    let (mut image, orientation) = {
        let (head, encoded) = data
            .split_once(',')
            .ok_or_else(|| invalid("请上传 PNG、JPEG 或 WebP 图片"))?;
        let format = match head {
            "data:image/png;base64" => ImageFormat::Png,
            "data:image/jpeg;base64" => ImageFormat::Jpeg,
            "data:image/webp;base64" => ImageFormat::WebP,
            _ => return Err(invalid("请上传 PNG、JPEG 或 WebP 图片")),
        };
        if encoded.len() > 20 * 1024 * 1024 {
            return Err(invalid("图片超过 15 MiB"));
        }
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| invalid("图片编码无效"))?;
        drop(data);
        if bytes.len() > 15 * 1024 * 1024 || image::guess_format(&bytes).ok() != Some(format) {
            return Err(invalid("图片格式或大小无效"));
        }
        let bytes = if format == ImageFormat::WebP {
            webp_container(&bytes)?
        } else {
            &bytes
        };
        let (width, height) = ImageReader::with_format(Cursor::new(bytes), format)
            .into_dimensions()
            .map_err(|_| invalid("无法读取图片尺寸"))?;
        if width == 0
            || height == 0
            || width > 8192
            || height > 8192
            || u64::from(width) * u64::from(height) > 32_000_000
        {
            return Err(invalid("图片尺寸超过 8192 边长或 3200 万像素"));
        }
        check(cancel, started)?;
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(256 * 1024 * 1024);
        reader.limits(limits);
        let mut decoder = reader.into_decoder().map_err(|_| invalid("图片解码失败"))?;
        let orientation = decoder
            .orientation()
            .map_err(|_| invalid("图片方向信息无效"))?;
        let image =
            image::DynamicImage::from_decoder(decoder).map_err(|_| invalid("图片解码失败"))?;
        (image, orientation)
    };
    image.apply_orientation(orientation);
    let (width, height) = (image.width(), image.height());
    let grid_h = ((f64::from(height) * (f64::from(SOURCE_WIDTH) / f64::from(width))).round() as u32)
        .clamp(1, MAX_GRID_HEIGHT);
    if width < 5 || height < 5 || grid_h < 5 {
        return Err(invalid("图片尺寸过小或宽高比过于极端，无法生成粒子头像"));
    }
    let transparent = if !image.color().has_alpha() {
        false
    } else if let Some(rgba) = image.as_rgba8() {
        rgba.pixels().any(|p| p[3] < 255)
    } else {
        // Preserve the original conversion's 16-bit alpha rounding without
        // allocating a full RGBA8 copy just to inspect its alpha channel.
        let mut transparent = false;
        for top in (0..height).step_by(128) {
            check(cancel, started)?;
            let rows = image.crop_imm(0, top, width, (height - top).min(128));
            if rows.to_rgba8().pixels().any(|p| p[3] < 255) {
                transparent = true;
                break;
            }
        }
        transparent
    };
    check(cancel, started)?;
    let portrait: Bytes = png(&image)?.into();
    let revision = hash(&portrait);
    let thumbnail = if width > 560 || height > 560 {
        png(&image.resize(560, 560, image::imageops::FilterType::Lanczos3))?.into()
    } else {
        portrait.clone()
    };
    check(cancel, started)?;
    let particles = build_particles(id, &revision, &image, Some(cancel), Some(started))?;
    drop(image);
    check(cancel, started)?;
    Ok(Art {
        portrait,
        thumbnail,
        particles,
        revision,
        width,
        height,
        transparent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, Rgba, RgbaImage};

    #[test]
    fn build_particles_feathers_border_and_preserves_vivid_accent() {
        let mut img = RgbaImage::from_pixel(200, 280, Rgba([238, 224, 214, 255]));
        // Dark hair block
        for y in 20..120 {
            for x in 40..160 {
                img.put_pixel(x, y, Rgba([38, 34, 48, 255]));
            }
        }
        // Small vivid crimson ribbon accent (~1% of pixels)
        for y in 95..112 {
            for x in 86..114 {
                img.put_pixel(x, y, Rgba([236, 48, 92, 255]));
            }
        }
        let dyn_img = DynamicImage::ImageRgba8(img);
        let first = build_particles("test_char", "rev_abc", &dyn_img, None, None).unwrap();
        let second = build_particles("test_char", "rev_abc", &dyn_img, None, None).unwrap();
        assert_eq!(first, second, "particle cloud output must be deterministic");
        assert!(!particles_need_upgrade(&first));

        let parsed: Value = serde_json::from_slice(&first).unwrap();
        assert_eq!(parsed["v"], u64::from(PARTICLE_FORMAT_VERSION));
        let gw = parsed["grid"]["w"].as_u64().unwrap() as usize;
        let gh = parsed["grid"]["h"].as_u64().unwrap() as usize;
        let cells = parsed["grid"]["cells"].as_str().unwrap();
        assert_eq!(gw, 200);
        assert_eq!(gh, 280);
        assert_eq!(cells.len(), gw * gh);

        // Outer border row must be feathered (mostly dots), interior solid
        let top_row_dots = cells[..gw].bytes().filter(|&b| b == b'.').count();
        assert_eq!(top_row_dots, gw, "top border row (y=0) should be fully feathered");
        let center_row = &cells[(gh / 2) * gw..(gh / 2) * gw + gw];
        let interior_dots = center_row[20..gw - 20].bytes().filter(|&b| b == b'.').count();
        assert_eq!(interior_dots, 0, "opaque interior must remain solid");

        // Palette must preserve vivid crimson accent close to #ec305c
        let palette = parsed["palette"].as_array().unwrap();
        let has_vivid_red = palette.iter().filter_map(Value::as_str).any(|hex| {
            let r = u8::from_str_radix(&hex[1..3], 16).unwrap();
            let g = u8::from_str_radix(&hex[3..5], 16).unwrap();
            let b = u8::from_str_radix(&hex[5..7], 16).unwrap();
            r > 210 && g < 80 && b > 60 && b < 130
        });
        assert!(has_vivid_red, "k-means++ palette should retain vivid small-area ribbon color: {palette:?}");
    }

    #[test]
    fn legacy_particles_detected_for_upgrade() {
        let legacy = br##"{"id":"x","aspect":0.7,"palette":["#101010"],"grid":{"w":10,"h":10,"cells":"0"}}"##;
        assert!(particles_need_upgrade(legacy));
    }
}
