//! Image decoding and encoding, preview sizing, and FFmpeg video assembly.

use super::super::{Engine, closed, protocol_error};
use super::upscale::lanczos;
use crate::error::{ApiError, Result};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD as B64, STANDARD_NO_PAD as B64_NO_PAD},
};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, Rgb, RgbImage,
    codecs::jpeg::JpegEncoder,
    imageops,
};
use std::{
    fs::File,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use rayon::prelude::*;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

const MAX_INPUT_PIXELS: u64 = 4096 * 4096;

pub(in super::super) fn open_still_image(path: &Path) -> Result<DynamicImage> {
    let reader = image::ImageReader::open(path)
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "无法读取输入图像"))?
        .with_guessed_format()
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "无法识别输入图像格式"))?;
    let format = reader.format().ok_or_else(|| {
        ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        )
    })?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP) {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        ));
    }
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "Cannot decode edit input"))?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_INPUT_PIXELS {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        ));
    }
    let orientation = decoder.orientation().ok();
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "Cannot decode edit input"))?;
    if let Some(orientation) = orientation {
        img.apply_orientation(orientation);
    }
    Ok(img)
}

pub(super) fn anima_png_reader(bytes: &[u8], dimensions: (u32, u32)) -> Result<(png::Reader<Cursor<&[u8]>>, usize)> {
    let invalid = |_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 解码失败。");
    let reader = png::Decoder::new(Cursor::new(bytes)).read_info().map_err(invalid)?;
    let info = reader.info();
    let channels = match (info.color_type, info.bit_depth) {
        (png::ColorType::Rgb, png::BitDepth::Eight) => 3,
        (png::ColorType::Rgba, png::BitDepth::Eight) => 4,
        _ => return Err(ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 必须为 8 位 RGB 或 RGBA。")),
    };
    if info.size() != dimensions || info.width < 2 || info.height < 2 {
        return Err(ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 画布与任务不一致。"));
    }
    Ok((reader, channels))
}

pub(super) fn transform_anima_png(
    bytes: &[u8],
    dimensions: (u32, u32),
    transform: impl FnOnce(Vec<u8>, usize) -> Result<Vec<u8>>,
) -> Result<Vec<u8>> {
    let invalid = |_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 解码失败。");
    let (mut reader, channels) = anima_png_reader(bytes, dimensions)?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or_else(protocol_error)?];
    reader.next_frame(&mut pixels).map_err(invalid)?;
    reader.finish().map_err(invalid)?;
    let processed = transform(pixels, channels)?;
    let mut bytes = Vec::new();
    let encode_error = |_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "Anima 处理结果编码失败。");
    // Keep the original color information and the runner's embedded parameters.
    let mut encoder = png::Encoder::with_info(&mut bytes, reader.info().clone()).map_err(encode_error)?;
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_filter(png::Filter::Up);
    let mut writer = encoder.write_header().map_err(encode_error)?;
    writer.write_image_data(&processed).map_err(encode_error)?;
    writer.finish().map_err(encode_error)?;
    Ok(bytes)
}

pub(super) fn encode_fast_png(image: &DynamicImage) -> Result<String> {
    let (w, h, color, raw_owned);
    let raw: &[u8] = match image {
        DynamicImage::ImageLuma8(gray) => {
            w = gray.width();
            h = gray.height();
            color = png::ColorType::Grayscale;
            gray.as_raw()
        }
        DynamicImage::ImageRgb8(rgb) => {
            w = rgb.width();
            h = rgb.height();
            color = png::ColorType::Rgb;
            rgb.as_raw()
        }
        DynamicImage::ImageRgba8(rgba) => {
            w = rgba.width();
            h = rgba.height();
            color = png::ColorType::Rgba;
            rgba.as_raw()
        }
        _ => {
            let rgba = image.to_rgba8();
            w = rgba.width();
            h = rgba.height();
            color = png::ColorType::Rgba;
            raw_owned = rgba.into_raw();
            &raw_owned
        }
    };
    encode_png_pixels(raw, w, h, color)
}

pub(super) fn encode_fast_mask(mask: &image::GrayImage) -> Result<String> {
    encode_png_pixels(mask.as_raw(), mask.width(), mask.height(), png::ColorType::Grayscale)
}

/// Lossless multi-threaded PNG encoder using parallel Up row filtering,
/// AVX2 Adler-32, and independent raw deflate strips joined into a single
/// standard RFC 1950 zlib stream.
pub(super) fn encode_parallel_png(
    raw: &[u8],
    w: u32,
    h: u32,
    color: png::ColorType,
    itxt_dgl: Option<&str>,
) -> Result<Vec<u8>> {
    huiyu_core::image_png::encode_parallel_png(raw, w, h, color, itxt_dgl)
        .map_err(|_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "原生图像输出编码失败"))
}

fn encode_png_pixels(raw: &[u8], w: u32, h: u32, color: png::ColorType) -> Result<String> {
    let out = encode_parallel_png(raw, w, h, color, None)
        .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "无法编码输入 PNG"))?;
    Ok(B64.encode(out))
}

fn encode_hires_input(path: &Path, cancel: &CancellationToken) -> Result<String> {
    use std::io::Read;
    let mut file = File::open(path)?;
    let bytes = usize::try_from(file.metadata()?.len()).map_err(|_| protocol_error())?;
    let encoded = base64::encoded_len(bytes, true).ok_or_else(protocol_error)?;
    let mut output = Vec::new();
    output.try_reserve_exact(encoded).map_err(|_| protocol_error())?;
    output.resize(encoded, 0);
    // A non-final chunk contains complete Base64 groups, so no padding can
    // be emitted before the true end of the file.
    const CHUNK: usize = 96 * 1024;
    let mut buffer = vec![0; bytes.clamp(1, CHUNK)];
    let mut remaining = bytes;
    let mut written = 0;
    while remaining != 0 {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        let count = remaining.min(CHUNK);
        file.read_exact(&mut buffer[..count])?;
        written += B64.encode_slice(&buffer[..count], &mut output[written..])
            .map_err(|_| protocol_error())?;
        remaining -= count;
    }
    if cancel.is_cancelled() {
        return Err(closed());
    }
    if written != encoded || file.read(&mut buffer[..1])? != 0 {
        return Err(protocol_error());
    }
    String::from_utf8(output).map_err(|_| protocol_error())
}

pub(super) async fn encode_hires_input_file(path: PathBuf, cancel: &CancellationToken) -> Result<String> {
    let cancel = cancel.clone();
    // The PNG was already resized and written to disk. Keep only the request
    // text, and leave other Tokio tasks runnable while preparing its bytes.
    tokio::task::spawn_blocking(move || encode_hires_input(&path, &cancel))
        .await
        .map_err(|_| protocol_error())?
}

pub(super) fn pad_image_gray(
    source: DynamicImage,
    target_w: u32,
    target_h: u32,
    cancel: &CancellationToken,
) -> Result<DynamicImage> {
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let rgba = source.into_rgba8();
    let (sw, sh) = (rgba.width(), rgba.height());
    let scale = (target_w as f64 / sw as f64).min(target_h as f64 / sh as f64);
    let rw = ((sw as f64 * scale).round() as u32).clamp(1, target_w);
    let rh = ((sh as f64 * scale).round() as u32).clamp(1, target_h);
    let resized = if (sw, sh) == (rw, rh) {
        rgba
    } else {
        lanczos::resize_rgba(&rgba, (rw, rh), cancel)?
    };
    let mut canvas = RgbImage::from_pixel(target_w, target_h, Rgb([127, 127, 127]));
    let ox = (target_w - rw) / 2;
    let oy = (target_h - rh) / 2;
    // Each source row blends into a distinct destination row. Keep the original
    // encoded-channel alpha rounding and the untouched gray borders.
    canvas
        .as_mut()
        .par_chunks_exact_mut(target_w as usize * 3)
        .skip(oy as usize)
        .zip(resized.as_raw().par_chunks_exact(rw as usize * 4))
        .with_min_len(16)
        .try_for_each(|(dst, src)| {
            if cancel.is_cancelled() {
                return Err(closed());
            }
            for (pixel, p) in dst[ox as usize * 3..]
                .chunks_exact_mut(3)
                .zip(src.chunks_exact(4))
            {
                let a = u16::from(p[3]);
                let inv = 255 - a;
                for (dst, &channel) in pixel.iter_mut().zip(p) {
                    *dst = ((u16::from(channel) * a + 127 * inv + 127) / 255) as u8;
                }
            }
            Ok(())
        })?;
    Ok(DynamicImage::ImageRgb8(canvas))
}

pub(super) fn fit_image_rgb(
    source: DynamicImage,
    target_w: u32,
    target_h: u32,
    cancel: &CancellationToken,
) -> Result<DynamicImage> {
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let rgb = source.into_rgb8();
    let (sw, sh) = (rgb.width(), rgb.height());
    if (sw, sh) == (target_w, target_h) {
        return Ok(DynamicImage::ImageRgb8(rgb));
    }
    let src_ratio = sw as f64 / sh as f64;
    let dst_ratio = target_w as f64 / target_h as f64;
    let (cw, ch, cx, cy) = if src_ratio > dst_ratio {
        let cw = ((sh as f64 * dst_ratio).round() as u32).clamp(1, sw);
        (cw, sh, (sw - cw) / 2, 0)
    } else {
        let ch = ((sw as f64 / dst_ratio).round() as u32).clamp(1, sh);
        (sw, ch, 0, (sh - ch) / 2)
    };
    let resized = if (cw, ch) == (sw, sh) {
        lanczos::resize(&rgb, (target_w, target_h), cancel)?
    } else {
        let cropped = imageops::crop_imm(&rgb, cx, cy, cw, ch).to_image();
        if (cw, ch) == (target_w, target_h) {
            cropped
        } else {
            lanczos::resize(&cropped, (target_w, target_h), cancel)?
        }
    };
    Ok(DynamicImage::ImageRgb8(resized))
}

pub(super) fn encode_preview_jpeg(encoded_b64: &str) -> Option<String> {
    let raw = B64.decode(encoded_b64).ok()?;
    let img = image::load_from_memory(&raw).ok()?;
    let rgb = img.into_rgb8();
    let (w, h) = rgb.dimensions();
    let thumb = if w > 384 || h > 384 {
        let ratio = (384.0 / f64::from(w)).min(384.0 / f64::from(h));
        let tw = ((f64::from(w) * ratio).round() as u32).max(1);
        let th = ((f64::from(h) * ratio).round() as u32).max(1);
        huiyu_core::image_resize::resize::<3, _>(
            &rgb,
            (tw, th),
            huiyu_core::image_resize::Filter::Triangle,
            huiyu_core::image_resize::Workers::Serial,
            &CancellationToken::new(),
        )?
    } else {
        rgb
    };
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, 74);
    encoder
        .encode(
            thumb.as_raw(),
            thumb.width(),
            thumb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    (out.len() <= 96 * 1024).then(|| format!("data:image/jpeg;base64,{}", B64.encode(out)))
}

pub(in super::super) fn resolve_ffmpeg() -> Result<PathBuf> {
    if let Some(explicit) = std::env::var_os("HUIYU_NATIVE_FFMPEG").filter(|v| !v.is_empty()) {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return which_executable(&path).ok_or_else(|| {
            ApiError::new(
                503,
                "NATIVE_VIDEO_ENCODER_MISSING",
                "Install ffmpeg with libx264 or set HUIYU_NATIVE_FFMPEG to its executable; no automatic download",
            )
        });
    }
    which_executable(Path::new("ffmpeg")).ok_or_else(|| {
        ApiError::new(
            503,
            "NATIVE_VIDEO_ENCODER_MISSING",
            "Install ffmpeg with libx264 or set HUIYU_NATIVE_FFMPEG to its executable; no automatic download",
        )
    })
}

fn which_executable(name: &Path) -> Option<PathBuf> {
    if name.components().count() > 1 {
        return name.is_file().then(|| name.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    } else {
        vec![String::new()]
    };
    let has_ext = name.extension().is_some();
    for dir in std::env::split_paths(&path_var) {
        let direct = dir.join(name);
        if direct.is_file() {
            return Some(direct);
        }
        if !has_ext {
            for ext in &exts {
                let candidate = dir.join(format!("{}{}", name.to_string_lossy(), ext));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

const MAX_CAPTURED_FRAME_BYTES: usize = 16 * 1024 * 1024;
const B64_PIPE_INPUT_CHUNK: usize = 256 * 1024; // Whole number of Base64 quartets.

#[derive(Clone, Copy, PartialEq, Eq)]
enum ContainerKind {
    Riff,
    Movi,
    Rec,
}

#[derive(Clone, Copy)]
struct ContainerFrame {
    kind: ContainerKind,
    /// `None` represents an unbounded (size == 0) streaming RIFF/LIST container.
    remaining: Option<u64>,
    pad: bool,
}

enum ScannerState {
    Header { buf: [u8; 8], len: usize },
    ListType { fourcc: [u8; 4], size: u32, buf: [u8; 4], len: usize },
    CaptureVideo { remaining: usize, pad: bool },
    Skip { remaining: u64 },
}

/// Lightweight streaming RIFF/`movi` `00dc` chunk scanner that retains only the
/// latest complete MJPEG frame payload in memory while AVI bytes stream to FFmpeg.
/// Ping-pong double buffer + deferred-copy fast path for tracking the last complete MJPEG frame.
struct AviLastFrameScanner {
    stack: [ContainerFrame; 8],
    stack_len: usize,
    state: ScannerState,
    current: Vec<u8>,
    last_frame: Vec<u8>,
    has_last: bool,
    aborted: bool,
}

impl AviLastFrameScanner {
    fn new() -> Self {
        Self {
            stack: [ContainerFrame {
                kind: ContainerKind::Riff,
                remaining: None,
                pad: false,
            }; 8],
            stack_len: 0,
            state: ScannerState::Header { buf: [0; 8], len: 0 },
            current: Vec::new(),
            last_frame: Vec::new(),
            has_last: false,
            aborted: false,
        }
    }

    fn in_movi(&self) -> bool {
        self.stack[..self.stack_len]
            .iter()
            .any(|frame| matches!(frame.kind, ContainerKind::Movi))
    }

    fn abort(&mut self) {
        self.aborted = true;
        self.current.clear();
        self.last_frame.clear();
        self.has_last = false;
    }

    fn consume_parent_bytes(&mut self, count: u64) -> bool {
        for frame in &mut self.stack[..self.stack_len] {
            if let Some(rem) = &mut frame.remaining {
                if count > *rem {
                    return false;
                }
                *rem -= count;
            }
        }
        true
    }

    /// Pops completed containers at chunk boundaries; returns `true` if a
    /// closed odd-sized container requires skipping a trailing pad byte first.
    fn unwind_containers(&mut self) -> bool {
        while self.stack_len > 0 {
            let top = self.stack[self.stack_len - 1];
            if top.remaining != Some(0) {
                break;
            }
            self.stack_len -= 1;
            if top.pad {
                if !self.consume_parent_bytes(1) {
                    self.abort();
                    return false;
                }
                self.state = ScannerState::Skip { remaining: 1 };
                return true;
            }
        }
        false
    }

    fn push(&mut self, mut data: &[u8]) {
        let mut deferred: Option<&[u8]> = None;
        while !data.is_empty() && !self.aborted {
            match self.state {
                ScannerState::Skip { remaining } => {
                    let take = (data.len() as u64).min(remaining) as usize;
                    data = &data[take..];
                    let left = remaining - take as u64;
                    if left == 0 {
                        self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                        self.unwind_containers();
                    } else {
                        self.state = ScannerState::Skip { remaining: left };
                    }
                }
                ScannerState::CaptureVideo { remaining, pad } => {
                    let take = data.len().min(remaining);
                    self.current.extend_from_slice(&data[..take]);
                    data = &data[take..];
                    let left = remaining - take;
                    if left == 0 {
                        std::mem::swap(&mut self.current, &mut self.last_frame);
                        self.has_last = true;
                        deferred = None;
                        if pad {
                            self.state = ScannerState::Skip { remaining: 1 };
                        } else {
                            self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                            self.unwind_containers();
                        }
                    } else {
                        self.state = ScannerState::CaptureVideo { remaining: left, pad };
                    }
                }
                ScannerState::Header { mut buf, mut len } => {
                    if len == 0 && self.unwind_containers() {
                        continue;
                    }
                    let need = 8 - len;
                    let take = data.len().min(need);
                    buf[len..len + take].copy_from_slice(&data[..take]);
                    len += take;
                    data = &data[take..];
                    if len < 8 {
                        self.state = ScannerState::Header { buf, len };
                        continue;
                    }
                    if !self.consume_parent_bytes(8) {
                        self.abort();
                        deferred = None;
                        break;
                    }
                    let fourcc: [u8; 4] = [buf[0], buf[1], buf[2], buf[3]];
                    let size = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
                    if &fourcc == b"RIFF" || &fourcc == b"LIST" {
                        if size != 0 && size < 4 {
                            self.abort();
                            deferred = None;
                            break;
                        }
                        self.state = ScannerState::ListType {
                            fourcc,
                            size,
                            buf: [0; 4],
                            len: 0,
                        };
                        continue;
                    }
                    let pad = (size & 1) == 1;
                    let total_payload = u64::from(size) + u64::from(pad);
                    if !self.consume_parent_bytes(total_payload) {
                        self.abort();
                        deferred = None;
                        break;
                    }
                    let size_usize = size as usize;
                    if self.in_movi() && &fourcc == b"00dc" {
                        if size_usize == 0 {
                            self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                            self.unwind_containers();
                        } else if size_usize <= MAX_CAPTURED_FRAME_BYTES {
                            if data.len() >= size_usize {
                                // Whole frame already resides in `data`: defer copy until end of `push`.
                                deferred = Some(&data[..size_usize]);
                                data = &data[size_usize..];
                                if pad {
                                    self.state = ScannerState::Skip { remaining: 1 };
                                } else {
                                    self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                                    self.unwind_containers();
                                }
                            } else {
                                deferred = None;
                                self.current.clear();
                                if self.current.capacity() < size_usize {
                                    self.current.reserve(size_usize);
                                }
                                self.state = ScannerState::CaptureVideo {
                                    remaining: size_usize,
                                    pad,
                                };
                            }
                        } else {
                            // Latest video frame exceeds capture cap; drop any stale earlier frame.
                            self.has_last = false;
                            deferred = None;
                            self.state = ScannerState::Skip {
                                remaining: total_payload,
                            };
                        }
                    } else {
                        if self.in_movi() && &fourcc == b"00db" {
                            // Uncompressed video stream is not JPEG.
                            self.has_last = false;
                            deferred = None;
                        }
                        if total_payload == 0 {
                            self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                            self.unwind_containers();
                        } else {
                            self.state = ScannerState::Skip {
                                remaining: total_payload,
                            };
                        }
                    }
                }
                ScannerState::ListType {
                    fourcc,
                    size,
                    mut buf,
                    mut len,
                } => {
                    let need = 4 - len;
                    let take = data.len().min(need);
                    buf[len..len + take].copy_from_slice(&data[..take]);
                    len += take;
                    data = &data[take..];
                    if len < 4 {
                        self.state = ScannerState::ListType {
                            fourcc,
                            size,
                            buf,
                            len,
                        };
                        continue;
                    }
                    if !self.consume_parent_bytes(4) {
                        self.abort();
                        deferred = None;
                        break;
                    }
                    let pad = (size & 1) == 1;
                    let remaining = if size == 0 {
                        None
                    } else {
                        Some(u64::from(size - 4))
                    };
                    let enter = match (&fourcc, &buf) {
                        (b"RIFF", b"AVI " | b"AVIX") => Some(ContainerKind::Riff),
                        (b"LIST", b"movi") => Some(ContainerKind::Movi),
                        (b"LIST", b"rec ") if self.in_movi() => Some(ContainerKind::Rec),
                        _ => None,
                    };
                    if let Some(kind) = enter {
                        if self.stack_len >= 8 {
                            self.abort();
                            deferred = None;
                            break;
                        }
                        self.stack[self.stack_len] = ContainerFrame {
                            kind,
                            remaining,
                            pad,
                        };
                        self.stack_len += 1;
                        self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                        self.unwind_containers();
                    } else {
                        let Some(rem) = remaining else {
                            self.abort();
                            deferred = None;
                            break;
                        };
                        let skip = rem + u64::from(pad);
                        if !self.consume_parent_bytes(skip) {
                            self.abort();
                            deferred = None;
                            break;
                        }
                        if skip == 0 {
                            self.state = ScannerState::Header { buf: [0; 8], len: 0 };
                            self.unwind_containers();
                        } else {
                            self.state = ScannerState::Skip { remaining: skip };
                        }
                    }
                }
            }
        }
        if let Some(frame) = deferred
            && !self.aborted
        {
            self.last_frame.clear();
            self.last_frame.extend_from_slice(frame);
            self.has_last = true;
        }
    }

    fn finish(self) -> Option<Vec<u8>> {
        if self.aborted || matches!(self.state, ScannerState::CaptureVideo { .. }) || !self.has_last
        {
            return None;
        }
        let frame = self.last_frame;
        if frame.len() >= 4
            && frame[0] == 0xFF
            && frame[1] == 0xD8
            && frame[frame.len() - 2] == 0xFF
            && frame[frame.len() - 1] == 0xD9
        {
            Some(frame)
        } else {
            None
        }
    }
}

enum PipeFeedError {
    Cancelled,
    InvalidBase64,
    PipeClosed {
        next_offset: usize,
        scanner: AviLastFrameScanner,
    },
}

fn validate_and_scan_remaining_b64(
    encoded: &str,
    start_offset: usize,
    mut scanner: AviLastFrameScanner,
    cancel: &CancellationToken,
) -> Result<Option<Vec<u8>>> {
    let mut buffer = vec![0u8; B64_PIPE_INPUT_CHUNK / 4 * 3];
    let mut chunks = encoded.as_bytes()[start_offset..]
        .chunks(B64_PIPE_INPUT_CHUNK)
        .peekable();
    while let Some(chunk) = chunks.next() {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        let decoder = if chunks.peek().is_some() {
            &B64_NO_PAD
        } else {
            &B64
        };
        let len = decoder.decode_slice(chunk, &mut buffer).map_err(|_| {
            ApiError::new(502, "INVALID_MODEL_OUTPUT", "原生视频 Base64 编码无效。")
        })?;
        scanner.push(&buffer[..len]);
    }
    Ok(scanner.finish())
}

async fn stream_b64_avi_to_stdin(
    mut stdin: tokio::process::ChildStdin,
    encoded: &str,
    cancel: &CancellationToken,
) -> std::result::Result<Option<Vec<u8>>, PipeFeedError> {
    use tokio::io::AsyncWriteExt;
    let mut buffer = vec![0u8; B64_PIPE_INPUT_CHUNK / 4 * 3];
    let mut scanner = AviLastFrameScanner::new();
    let bytes = encoded.as_bytes();
    let mut offset = 0usize;
    while offset < bytes.len() {
        if cancel.is_cancelled() {
            drop(stdin);
            return Err(PipeFeedError::Cancelled);
        }
        let end = (offset + B64_PIPE_INPUT_CHUNK).min(bytes.len());
        let chunk = &bytes[offset..end];
        // Padding is only legal in the final chunk. Treat interior padding
        // and noncanonical tails identically to whole-buffer decoding.
        let decoder = if end < bytes.len() { &B64_NO_PAD } else { &B64 };
        let Ok(len) = decoder.decode_slice(chunk, &mut buffer) else {
            drop(stdin);
            return Err(PipeFeedError::InvalidBase64);
        };
        let decoded = &buffer[..len];
        scanner.push(decoded);
        let write_outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                drop(stdin);
                return Err(PipeFeedError::Cancelled);
            }
            res = stdin.write_all(decoded) => res,
        };
        if write_outcome.is_err() {
            drop(stdin);
            return Err(PipeFeedError::PipeClosed {
                next_offset: end,
                scanner,
            });
        }
        offset = end;
    }
    let _ = stdin.shutdown().await;
    drop(stdin);
    Ok(scanner.finish())
}

fn write_tail_sidecar_png(output_mp4: &Path, jpeg_bytes: &[u8]) -> std::io::Result<()> {
    let parent = output_mp4.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing output parent")
    })?;
    let image = image::load_from_memory_with_format(jpeg_bytes, ImageFormat::Jpeg)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    let rgb = image.into_rgb8();
    let png_bytes = huiyu_core::image_png::encode_parallel_png(
        rgb.as_raw(),
        rgb.width(),
        rgb.height(),
        png::ColorType::Rgb,
        None,
    )
    .map_err(|err| std::io::Error::other(err.to_string()))?;
    let sidecar = huiyu_media::transcode::tail_sidecar_path(output_mp4);
    let mut tmp = tempfile::Builder::new()
        .prefix(".tail-")
        .suffix(".png.tmp")
        .tempfile_in(parent)?;
    tmp.write_all(&png_bytes)?;
    tmp.flush()?;
    tmp.persist(&sidecar).map_err(|err| err.error)?;
    Ok(())
}

pub(super) async fn encode_video_clip(
    engine: &Engine,
    mut result: Value,
    output: &Path,
    expected_frames: u64,
    expected_fps: u64,
    preserve_audio: bool,
    cancel: &CancellationToken,
) -> Result<()> {
    let source_fps = result["fps"].as_u64().filter(|&fps|
        fps == expected_fps || preserve_audio && fps == 24).ok_or_else(protocol_error)?;
    if result["frame_count"].as_u64() != Some(expected_frames)
        || result["output_format"].as_str() != Some("avi")
        || output.exists()
    {
        return Err(ApiError::new(
            502,
            "INVALID_MODEL_OUTPUT",
            "原生视频帧数、容器或输出位置与请求不符。",
        ));
    }
    let Value::String(b64) = result["b64_json"].take() else {
        return Err(ApiError::new(502, "INVALID_MODEL_OUTPUT", "原生响应缺少视频数据。"));
    };
    drop(result);
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let b64 = Arc::new(b64);
    let ffmpeg = resolve_ffmpeg()?;
    let parent = output
        .parent()
        .ok_or_else(|| ApiError::new(500, "NATIVE_VIDEO_ENCODE_FAILED", "无效的输出目录。"))?;
    let work = tempfile::Builder::new()
        .prefix("sd-video-")
        .tempdir_in(parent)?;
    let encoded = work.path().join("clip.mp4");
    let log_path = work.path().join("ffmpeg.log");
    let progress_path = work.path().join("progress.txt");
    let disable_nvenc = std::env::var_os("HUIYU_DISABLE_NVENC").as_deref() == Some(std::ffi::OsStr::new("1"));
    let encoders: &[&str] = if disable_nvenc {
        &["libx264"]
    } else {
        &["h264_nvenc", "libx264"]
    };
    let deadline = Instant::now() + Duration::from_secs(150);
    let mut captured_tail_jpeg: Option<Vec<u8>> = None;

    for (attempt_idx, &encoder) in encoders.iter().enumerate() {
        let has_fallback = attempt_idx + 1 < encoders.len();
        let _ = tokio::fs::remove_file(&encoded).await;
        let log_file = File::create(&log_path)?;
        let mut command = tokio::process::Command::new(&ffmpeg);
        command.args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-xerror",
            "-n",
            "-protocol_whitelist",
            "file,pipe",
            "-f",
            "avi",
        ]);
        if preserve_audio {
            // H3's core can report 24 fps even when asked for 25. Keep every frame
            // and retime the soundtrack by the same ratio, preserving pitch.
            command.arg("-r").arg(expected_fps.to_string());
        }
        command.args(["-i", "pipe:0", "-map", "0:v:0"]);
        if preserve_audio {
            command.args(["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                "-map_metadata", "-1", "-vf", "scale=out_range=tv", "-color_range", "tv",
                "-fps_mode", "passthrough", "-progress", "pipe:1"]);
            let samples = expected_frames * 48_000 / expected_fps;
            let tempo = expected_fps as f64 / source_fps as f64;
            command.arg("-af").arg(format!(
                "atempo={tempo},aresample=48000,apad,atrim=end_sample={samples}"
            ));
        } else {
            command.arg("-an");
        }
        if encoder == "h264_nvenc" {
            command.args([
                "-c:v",
                "h264_nvenc",
                "-pix_fmt",
                "yuv420p",
                "-preset",
                "p5",
                "-cq",
                "19",
                "-b:v",
                "0",
                "-movflags",
                "+faststart",
            ]);
        } else {
            command.args([
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-crf",
                "17",
                "-preset",
                "fast",
                "-movflags",
                "+faststart",
            ]);
        }
        command
            .arg(&encoded)
            .stdin(Stdio::piped())
            .stdout(if preserve_audio { Stdio::from(File::create(&progress_path)?) } else { Stdio::null() })
            .stderr(Stdio::from(log_file));

        // Spawn FFmpeg inside the owned process pool + Windows Job Object tree so
        // cancellation and timeout always confirm full tree termination.
        let process = engine.processes.spawn(&mut command).map_err(|e| {
            ApiError::new(
                503,
                "NATIVE_VIDEO_ENCODER_MISSING",
                format!("无法启动 ffmpeg：{}", e.message),
            )
        })?;
        #[cfg(windows)]
        let tree = match process.own_worker_tree() {
            Ok(tree) => tree,
            Err(err) => {
                process.stop().await?;
                return Err(err);
            }
        };
        let Some(stdin) = process.take_input() else {
            #[cfg(windows)]
            tree.retire().await?;
            process.stop().await?;
            return Err(protocol_error());
        };

        let attempt_cancel = cancel.child_token();
        let feed_b64 = Arc::clone(&b64);
        let feed_cancel = attempt_cancel.clone();
        let feed_handle = tokio::spawn(async move {
            stream_b64_avi_to_stdin(stdin, &feed_b64, &feed_cancel).await
        });

        let outcome = loop {
            if cancel.is_cancelled() {
                break Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
            }
            if Instant::now() >= deadline {
                break Err(ApiError::new(
                    504,
                    "NATIVE_VIDEO_ENCODE_TIMEOUT",
                    "MP4 编码超时。",
                ));
            }
            match process.exit_status() {
                Ok(Some(status)) => break Ok(status),
                Err(error) => break Err(error),
                Ok(None) => {}
            }
            tokio::select! {
                _ = cancel.cancelled() => break Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消")),
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        };

        // Cancel and join the pipe feeder while retiring the worker tree so
        // stdin is always dropped and never deadlocks on cancellation or early exit.
        attempt_cancel.cancel();
        #[cfg(windows)]
        tree.retire().await?;
        process.stop().await?;
        let feed_result = feed_handle.await.map_err(|_| protocol_error())?;

        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        if matches!(feed_result, Err(PipeFeedError::InvalidBase64)) {
            return Err(ApiError::new(
                502,
                "INVALID_MODEL_OUTPUT",
                "原生视频 Base64 编码无效。",
            ));
        }

        let status = outcome?;
        if status.success() {
            match feed_result {
                Ok(jpeg) => captured_tail_jpeg = jpeg,
                Err(PipeFeedError::PipeClosed {
                    next_offset,
                    scanner,
                }) => {
                    // FFmpeg in non-seekable pipe mode can finish encoding at end of
                    // LIST movi before consuming trailing idx1. Finish validating Base64
                    // and scanning the remainder in memory.
                    let rem_b64 = Arc::clone(&b64);
                    let rem_cancel = cancel.clone();
                    captured_tail_jpeg = tokio::task::spawn_blocking(move || {
                        validate_and_scan_remaining_b64(&rem_b64, next_offset, scanner, &rem_cancel)
                    })
                    .await
                    .map_err(|_| protocol_error())??;
                }
                Err(PipeFeedError::Cancelled) => {
                    return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
                }
                Err(PipeFeedError::InvalidBase64) => unreachable!(),
            }
            break;
        }
        if has_fallback && !cancel.is_cancelled() {
            continue;
        }
        let detail = tokio::fs::read(&log_path)
            .await
            .map(|b| String::from_utf8_lossy(&b[..b.len().min(2048)]).into_owned())
            .unwrap_or_default();
        return Err(ApiError::new(502, "NATIVE_VIDEO_ENCODE_FAILED", detail));
    }
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }
    if preserve_audio {
        let progress = tokio::fs::read_to_string(progress_path).await?;
        if !progress.lines().any(|line| line == "progress=end")
            || progress.lines().filter_map(|line| line.strip_prefix("frame=")).next_back()
                .and_then(|value| value.trim().parse::<u64>().ok()) != Some(expected_frames)
        {
            return Err(protocol_error());
        }
    }
    tokio::fs::rename(&encoded, output).await?;
    if let Some(jpeg) = captured_tail_jpeg
        && !cancel.is_cancelled()
    {
        let sidecar_target = output.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = write_tail_sidecar_png(&sidecar_target, &jpeg);
        })
        .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_chunk(out: &mut Vec<u8>, fourcc: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(fourcc);
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(payload);
        if payload.len() & 1 == 1 {
            out.push(0);
        }
    }

    fn build_list(list_type: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + body.len());
        out.extend_from_slice(b"LIST");
        out.extend_from_slice(&((body.len() + 4) as u32).to_le_bytes());
        out.extend_from_slice(list_type);
        out.extend_from_slice(body);
        if (body.len() + 4) & 1 == 1 {
            out.push(0);
        }
        out
    }

    fn build_riff(riff_type: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + body.len());
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&((body.len() + 4) as u32).to_le_bytes());
        out.extend_from_slice(riff_type);
        out.extend_from_slice(body);
        out
    }

    fn encode_test_jpeg(rgb_pixel: [u8; 3]) -> Vec<u8> {
        let img = RgbImage::from_pixel(4, 4, Rgb(rgb_pixel));
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 90)
            .encode(img.as_raw(), 4, 4, image::ExtendedColorType::Rgb8)
            .unwrap();
        assert!(out.starts_with(&[0xFF, 0xD8]) && out.ends_with(&[0xFF, 0xD9]));
        out
    }

    #[test]
    fn avi_scanner_extracts_last_mjpeg_frame_across_odd_padding_audio_and_avix() {
        // Odd-length fake JPEG frames and audio chunks exercise RIFF word-alignment padding.
        let frame1 = vec![0xFF, 0xD8, 0x11, 0x22, 0x33, 0xFF, 0xD9]; // 7 bytes (odd)
        let frame2 = vec![0xFF, 0xD8, 0xAA, 0xBB, 0xFF, 0xD9]; // 6 bytes (even)
        let frame3 = vec![0xFF, 0xD8, 0x01, 0x02, 0x03, 0x04, 0x05, 0xFF, 0xD9]; // 9 bytes (odd)

        let mut hdrl_body = Vec::new();
        // Put a decoy "00dc" chunk inside hdrl — must be ignored!
        push_chunk(&mut hdrl_body, b"00dc", &[0xFF, 0xD8, 0xEE, 0xFF, 0xD9]);
        let hdrl = build_list(b"hdrl", &hdrl_body);

        let mut movi_body = Vec::new();
        push_chunk(&mut movi_body, b"00dc", &frame1);
        push_chunk(&mut movi_body, b"01wb", &[1, 2, 3]); // odd audio chunk
        let mut rec_body = Vec::new();
        push_chunk(&mut rec_body, b"00dc", &frame2);
        movi_body.extend_from_slice(&build_list(b"rec ", &rec_body));
        let movi = build_list(b"movi", &movi_body);

        let mut avi_body = Vec::new();
        avi_body.extend_from_slice(&hdrl);
        push_chunk(&mut avi_body, b"JUNK", &[0u8; 5]);
        avi_body.extend_from_slice(&movi);
        push_chunk(&mut avi_body, b"idx1", b"00dc\x00\x00\x00\x00");
        let mut stream = build_riff(b"AVI ", &avi_body);

        // Append an OpenDML AVIX extension carrying the true final frame.
        let mut avix_movi_body = Vec::new();
        push_chunk(&mut avix_movi_body, b"00dc", &frame3);
        let avix_movi = build_list(b"movi", &avix_movi_body);
        stream.extend_from_slice(&build_riff(b"AVIX", &avix_movi));

        // Whole buffer scan
        let mut scanner = AviLastFrameScanner::new();
        scanner.push(&stream);
        assert_eq!(scanner.finish().as_deref(), Some(frame3.as_slice()));

        // Byte-by-byte streaming scan must produce the identical last frame
        let mut byte_scanner = AviLastFrameScanner::new();
        for b in &stream {
            byte_scanner.push(std::slice::from_ref(b));
        }
        assert_eq!(byte_scanner.finish().as_deref(), Some(frame3.as_slice()));
    }

    #[test]
    fn avi_scanner_returns_none_for_truncated_or_non_jpeg_last_frame() {
        let valid_jpeg = vec![0xFF, 0xD8, 0x10, 0x20, 0xFF, 0xD9];
        let non_jpeg = vec![0x00, 0x01, 0x02, 0x03, 0x04, 0x05];

        // Non-JPEG final 00dc frame -> None (must not fall back to earlier frame)
        let mut movi_body = Vec::new();
        push_chunk(&mut movi_body, b"00dc", &valid_jpeg);
        push_chunk(&mut movi_body, b"00dc", &non_jpeg);
        let avi = build_riff(b"AVI ", &build_list(b"movi", &movi_body));
        let mut scanner = AviLastFrameScanner::new();
        scanner.push(&avi);
        assert!(scanner.finish().is_none());

        // Truncated final 00dc frame -> None
        let mut movi_body2 = Vec::new();
        push_chunk(&mut movi_body2, b"00dc", &valid_jpeg);
        push_chunk(&mut movi_body2, b"00dc", &valid_jpeg);
        let avi2 = build_riff(b"AVI ", &build_list(b"movi", &movi_body2));
        let truncated = &avi2[..avi2.len() - 2];
        let mut scanner2 = AviLastFrameScanner::new();
        scanner2.push(truncated);
        assert!(scanner2.finish().is_none());
    }

    #[test]
    fn write_tail_sidecar_png_creates_valid_sidecar_for_real_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let mp4 = dir.path().join("demo.mp4");
        std::fs::write(&mp4, b"mp4").unwrap();
        let jpeg = encode_test_jpeg([20, 140, 220]);
        write_tail_sidecar_png(&mp4, &jpeg).unwrap();
        let sidecar = huiyu_media::transcode::tail_sidecar_path(&mp4);
        assert!(sidecar.is_file());
        let decoded = image::open(&sidecar).unwrap().into_rgb8();
        assert_eq!(decoded.dimensions(), (4, 4));
    }

    #[test]
    #[ignore]
    fn bench_avi_scanner_vs_blood() {
        use std::hint::black_box;
        use std::time::Instant;

        let frame_size = 512 * 1024;
        let frame_count = 128usize;
        let mut frame = vec![0x55u8; frame_size];
        frame[0] = 0xFF;
        frame[1] = 0xD8;
        frame[frame_size - 2] = 0xFF;
        frame[frame_size - 1] = 0xD9;

        let movi_body_len = frame_count * (8 + frame_size);
        let movi_size = 4 + movi_body_len;
        let riff_size = 4 + 8 + movi_size;
        let mut avi = Vec::with_capacity(8 + riff_size);
        avi.extend_from_slice(b"RIFF");
        avi.extend_from_slice(&(riff_size as u32).to_le_bytes());
        avi.extend_from_slice(b"AVI LIST");
        avi.extend_from_slice(&(movi_size as u32).to_le_bytes());
        avi.extend_from_slice(b"movi");
        for i in 0..frame_count {
            frame[2] = (i & 0xFF) as u8;
            avi.extend_from_slice(b"00dc");
            avi.extend_from_slice(&(frame_size as u32).to_le_bytes());
            avi.extend_from_slice(&frame);
        }

        // Warmup
        for _ in 0..3 {
            let mut s = AviLastFrameScanner::new();
            s.push(&avi);
            assert_eq!(s.finish().unwrap().len(), frame_size);
        }

        let mut whole_ms = Vec::new();
        for _ in 0..9 {
            let t0 = Instant::now();
            let mut s = AviLastFrameScanner::new();
            s.push(black_box(&avi));
            let f = s.finish().unwrap();
            black_box(f[2]);
            whole_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        whole_ms.sort_by(|a, b| a.total_cmp(b));

        let mut chunk_ms = Vec::new();
        for _ in 0..9 {
            let t0 = Instant::now();
            let mut s = AviLastFrameScanner::new();
            for chunk in avi.chunks(192 * 1024) {
                s.push(black_box(chunk));
            }
            let f = s.finish().unwrap();
            black_box(f[2]);
            chunk_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        chunk_ms.sort_by(|a, b| a.total_cmp(b));

        println!(
            "RUST_AVI_BENCH bytes={} whole_ms={:.3} chunks_192k_ms={:.3}",
            avi.len(),
            whole_ms[4],
            chunk_ms[4]
        );
    }
}
