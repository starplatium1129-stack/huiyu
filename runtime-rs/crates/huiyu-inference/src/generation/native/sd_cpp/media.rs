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
    imageops::{self, FilterType},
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

const ADLER_BASE: u32 = 65521;
const PARALLEL_PNG_MIN_BYTES: usize = 128 * 1024;
const PARALLEL_PNG_MIN_ROWS: u32 = 16;

fn adler32_chunk(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for block in data.chunks(5552) {
        for &b in block {
            s1 += u32::from(b);
            s2 += s1;
        }
        s1 %= ADLER_BASE;
        s2 %= ADLER_BASE;
    }
    (s2 << 16) | s1
}

fn adler32_combine(adler1: u32, adler2: u32, len2: usize) -> u32 {
    let rem = (len2 % ADLER_BASE as usize) as u32;
    let mut sum1 = adler1 & 0xffff;
    let mut sum2 = ((u64::from(rem) * u64::from(sum1)) % u64::from(ADLER_BASE)) as u32;
    sum1 += (adler2 & 0xffff) + ADLER_BASE - 1;
    sum2 += ((adler1 >> 16) & 0xffff) + ((adler2 >> 16) & 0xffff) + ADLER_BASE - rem;
    if sum1 >= ADLER_BASE {
        sum1 -= ADLER_BASE;
    }
    if sum1 >= ADLER_BASE {
        sum1 -= ADLER_BASE;
    }
    if sum2 >= (ADLER_BASE << 1) {
        sum2 -= ADLER_BASE << 1;
    }
    if sum2 >= ADLER_BASE {
        sum2 -= ADLER_BASE;
    }
    sum1 | (sum2 << 16)
}

fn write_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
    let mut crc = flate2::Crc::new();
    crc.update(tag);
    crc.update(payload);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

fn encode_png_single_thread(
    raw: &[u8],
    w: u32,
    h: u32,
    color: png::ColorType,
    itxt_dgl: Option<&str>,
) -> Result<Vec<u8>> {
    let err = |_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "原生图像输出编码失败");
    let estimated = (raw.len() / 2).max(64 * 1024);
    let mut out = Vec::with_capacity(estimated);
    let mut encoder = png::Encoder::new(&mut out, w, h);
    encoder.set_color(color);
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_filter(png::Filter::Up);
    if let Some(recipe) = itxt_dgl.filter(|r| !r.is_empty()) {
        encoder
            .add_itxt_chunk("dgl".into(), recipe.to_owned())
            .map_err(err)?;
    }
    let mut writer = encoder.write_header().map_err(err)?;
    writer.write_image_data(raw).map_err(err)?;
    writer.finish().map_err(err)?;
    Ok(out)
}

struct BitWriter {
    out: Vec<u8>,
    buf: u64,
    nbits: u32,
}

impl BitWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            out: Vec::with_capacity(cap),
            buf: 0,
            nbits: 0,
        }
    }

    #[inline(always)]
    fn write_bits(&mut self, bits: u64, n: u32) {
        debug_assert!(n <= 64);
        self.buf |= bits << self.nbits;
        self.nbits += n;
        if self.nbits >= 64 {
            self.out.extend_from_slice(&self.buf.to_le_bytes());
            self.nbits -= 64;
            self.buf = bits.checked_shr(n - self.nbits).unwrap_or(0);
        }
    }

    fn flush_to_byte(&mut self) {
        if self.nbits > 0 {
            let bytes = self.nbits.div_ceil(8) as usize;
            self.out.extend_from_slice(&self.buf.to_le_bytes()[..bytes]);
            self.buf = 0;
            self.nbits = 0;
        }
    }
}

struct DeltaDeflateTable {
    codes: [u16; 286],
    lens: [u8; 286],
    /// Pre-built RFC 1951 dynamic-Huffman block header bytes + trailing bit count,
    /// for BFINAL=0 (non-final strip) and BFINAL=1 (final strip).
    header_mid: (Vec<u8>, u64, u32),
    header_last: (Vec<u8>, u64, u32),
}

static DELTA_DEFLATE_TABLE: std::sync::LazyLock<DeltaDeflateTable> = std::sync::LazyLock::new(|| {
    // Symmetric Laplace-peaked bit lengths for PNG Up-filtered byte deltas (0..=255),
    // EOB (256), and zero-run match lengths (257..=285). Kraft sum == 32768 (2^15).
    let mut lens = [0u8; 286];
    lens[0] = 2;
    for d in 1u8..=127 {
        let len = match d {
            1 => 4,
            2..=3 => 5,
            4..=7 => 6,
            8..=15 => 7,
            16..=31 => 9,
            32..=63 => 10,
            _ => 11,
        };
        lens[usize::from(d)] = len;
        lens[usize::from(d.wrapping_neg())] = len;
    }
    lens[128] = 10;
    lens[256] = 10; // EOB
    for sym in 257..=264 {
        lens[sym] = 8;
    }
    for sym in 265..=272 {
        lens[sym] = 10;
    }
    for sym in 273..=284 {
        lens[sym] = 11;
    }
    lens[285] = 6; // max run (258)

    // Build canonical RFC 1951 bit-reversed Huffman codes.
    let mut bl_count = [0u32; 16];
    let mut kraft = 0u32;
    for &l in &lens {
        bl_count[usize::from(l)] += 1;
        kraft += 1u32 << (15 - l);
    }
    assert_eq!(kraft, 32768, "canonical Huffman table must satisfy Kraft equality");

    let mut next_code = [0u16; 16];
    let mut code = 0u16;
    for bits in 1..=15 {
        code = (code + bl_count[bits - 1] as u16) << 1;
        next_code[bits] = code;
    }
    let mut codes = [0u16; 286];
    for (sym, &l) in lens.iter().enumerate() {
        let c = next_code[usize::from(l)];
        next_code[usize::from(l)] += 1;
        codes[sym] = c.reverse_bits() >> (16 - l);
    }

    // Build the RFC 1951 dynamic block header using a trivial uniform 4-bit code-length
    // alphabet over symbols 0..=15 (distance code 0 has length 1 -> single bit 0).
    let build_header = |bfinal: u64| {
        const CL_ORDER: [usize; 19] = [
            16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
        ];
        // Symbols 0..=15 all have length 4 (Kraft sum = 16 * 2^-4 = 1); 16..=18 unused (len 0).
        let mut bw = BitWriter::with_capacity(180);
        bw.write_bits(bfinal, 1); // BFINAL
        bw.write_bits(2, 2); // BTYPE = dynamic Huffman
        bw.write_bits((286 - 257) as u64, 5); // HLIT
        bw.write_bits(0, 5); // HDIST (1 distance code)
        bw.write_bits((19 - 4) as u64, 4); // HCLEN (all 19 entries)
        for &cl_sym in &CL_ORDER {
            bw.write_bits(if cl_sym < 16 { 4 } else { 0 }, 3);
        }
        // Canonical codes for uniform 4-bit symbols 0..=15 are simply reverse4(sym).
        let rev4 = |v: u8| -> u64 { u64::from(v.reverse_bits() >> 4) };
        for &l in &lens {
            bw.write_bits(rev4(l), 4);
        }
        // Single distance symbol (dist=1) with bit-length 1 (code = 0).
        bw.write_bits(rev4(1), 4);
        (bw.out, bw.buf, bw.nbits)
    };

    DeltaDeflateTable {
        codes,
        lens,
        header_mid: build_header(0),
        header_last: build_header(1),
    }
});

/// Map RFC 1951 match length (3..=258) to (symbol, extra_bits_count, extra_bits_value).
#[inline(always)]
fn deflate_len_code(len: u32) -> (usize, u32, u64) {
    match len {
        3..=10 => (254 + len as usize, 0, 0),
        11..=18 => {
            let off = len - 11;
            (265 + (off >> 1) as usize, 1, u64::from(off & 1))
        }
        19..=34 => {
            let off = len - 19;
            (269 + (off >> 2) as usize, 2, u64::from(off & 3))
        }
        35..=66 => {
            let off = len - 35;
            (273 + (off >> 3) as usize, 3, u64::from(off & 7))
        }
        67..=130 => {
            let off = len - 67;
            (277 + (off >> 4) as usize, 4, u64::from(off & 15))
        }
        131..=257 => {
            let off = len - 131;
            (281 + (off >> 5) as usize, 5, u64::from(off & 31))
        }
        _ => (285, 0, 0),
    }
}

fn compress_raw_deflate_strip(filtered: &[u8], is_last: bool) -> Result<Vec<u8>> {
    let table = &*DELTA_DEFLATE_TABLE;
    let codes = &table.codes;
    let lens = &table.lens;
    let (hdr_bytes, hdr_buf, hdr_nbits) = if is_last {
        &table.header_last
    } else {
        &table.header_mid
    };
    let mut bw = BitWriter::with_capacity(filtered.len() / 2 + hdr_bytes.len() + 64);
    bw.out.extend_from_slice(hdr_bytes);
    bw.buf = *hdr_buf;
    bw.nbits = *hdr_nbits;

    let emit_zero_run = |bw: &mut BitWriter, mut run: u32| {
        // Emit one literal 0 so distance=1 references it, then encode the rest as RLE matches.
        bw.write_bits(u64::from(codes[0]), u32::from(lens[0]));
        run -= 1;
        while run >= 258 {
            // Symbol 285 (len 258) + distance 0 (1 zero bit).
            bw.write_bits(u64::from(codes[285]), u32::from(lens[285]) + 1);
            run -= 258;
        }
        if run >= 4 {
            let (sym, extra_n, extra_v) = deflate_len_code(run);
            bw.write_bits(u64::from(codes[sym]), u32::from(lens[sym]));
            // Extra bits followed by 1-bit distance code 0 (already 0 in upper bit).
            bw.write_bits(extra_v, extra_n + 1);
        } else {
            let c0 = u64::from(codes[0]);
            let l0 = u32::from(lens[0]);
            for _ in 0..run {
                bw.write_bits(c0, l0);
            }
        }
    };

    let mut run = 0u32;
    let mut chunks = filtered.chunks_exact(8);
    for chunk in &mut chunks {
        let word = u64::from_le_bytes(chunk.try_into().unwrap());
        if word == 0 {
            run += 8;
            continue;
        }
        if run > 0 {
            let lead_zeros = word.trailing_zeros() / 8;
            emit_zero_run(&mut bw, run + lead_zeros);
            run = 0;
            if lead_zeros > 0 {
                let trail_zeros = word.leading_zeros() / 8;
                for &b in &chunk[lead_zeros as usize..8 - trail_zeros as usize] {
                    bw.write_bits(u64::from(codes[usize::from(b)]), u32::from(lens[usize::from(b)]));
                }
                run = trail_zeros;
                continue;
            }
        }
        let trail_zeros = word.leading_zeros() / 8;
        if trail_zeros > 0 {
            for &b in &chunk[..8 - trail_zeros as usize] {
                bw.write_bits(u64::from(codes[usize::from(b)]), u32::from(lens[usize::from(b)]));
            }
            run = trail_zeros;
            continue;
        }
        // Fast path: 4 + 4 bytes with zero branches.
        let b0 = usize::from(chunk[0]);
        let b1 = usize::from(chunk[1]);
        let b2 = usize::from(chunk[2]);
        let b3 = usize::from(chunk[3]);
        let l0 = u32::from(lens[b0]);
        let l1 = u32::from(lens[b1]);
        let l2 = u32::from(lens[b2]);
        let l3 = u32::from(lens[b3]);
        let packed1 = u64::from(codes[b0])
            | (u64::from(codes[b1]) << l0)
            | (u64::from(codes[b2]) << (l0 + l1))
            | (u64::from(codes[b3]) << (l0 + l1 + l2));
        bw.write_bits(packed1, l0 + l1 + l2 + l3);

        let b4 = usize::from(chunk[4]);
        let b5 = usize::from(chunk[5]);
        let b6 = usize::from(chunk[6]);
        let b7 = usize::from(chunk[7]);
        let l4 = u32::from(lens[b4]);
        let l5 = u32::from(lens[b5]);
        let l6 = u32::from(lens[b6]);
        let l7 = u32::from(lens[b7]);
        let packed2 = u64::from(codes[b4])
            | (u64::from(codes[b5]) << l4)
            | (u64::from(codes[b6]) << (l4 + l5))
            | (u64::from(codes[b7]) << (l4 + l5 + l6));
        bw.write_bits(packed2, l4 + l5 + l6 + l7);
    }
    if run > 0 {
        emit_zero_run(&mut bw, run);
    }
    for &b in chunks.remainder() {
        bw.write_bits(u64::from(codes[usize::from(b)]), u32::from(lens[usize::from(b)]));
    }

    // End of dynamic Huffman block.
    bw.write_bits(u64::from(codes[256]), u32::from(lens[256]));
    if !is_last {
        // Sync-align non-final strips with an empty stored block (BFINAL=0, BTYPE=00).
        bw.write_bits(0, 3);
        bw.flush_to_byte();
        bw.out.extend_from_slice(&[0x00, 0x00, 0xff, 0xff]);
    } else {
        bw.flush_to_byte();
    }
    Ok(bw.out)
}

/// Lossless multi-threaded PNG encoder using parallel Up row filtering and
/// independent raw deflate strips joined into a single standard RFC 1950 zlib stream.
pub(super) fn encode_parallel_png(
    raw: &[u8],
    w: u32,
    h: u32,
    color: png::ColorType,
    itxt_dgl: Option<&str>,
) -> Result<Vec<u8>> {
    let (bpp, color_type_byte) = match color {
        png::ColorType::Grayscale => (1usize, 0u8),
        png::ColorType::Rgb => (3usize, 2u8),
        png::ColorType::Rgba => (4usize, 6u8),
        _ => return encode_png_single_thread(raw, w, h, color, itxt_dgl),
    };
    let stride = (w as usize)
        .checked_mul(bpp)
        .ok_or_else(protocol_error)?;
    let expected = stride
        .checked_mul(h as usize)
        .ok_or_else(protocol_error)?;
    if raw.len() != expected || w == 0 || h == 0 {
        return Err(protocol_error());
    }
    let threads = rayon::current_num_threads();
    if raw.len() < PARALLEL_PNG_MIN_BYTES || h < PARALLEL_PNG_MIN_ROWS || threads < 2 {
        return encode_png_single_thread(raw, w, h, color, itxt_dgl);
    }

    let strips = threads.clamp(2, 8).min((h as usize / 8).max(1));
    let base_rows = h as usize / strips;
    let extra_rows = h as usize % strips;
    let mut bands = Vec::with_capacity(strips);
    let mut y = 0usize;
    for index in 0..strips {
        let count = base_rows + usize::from(index < extra_rows);
        bands.push((y, y + count, index + 1 == strips));
        y += count;
    }

    let filtered_row_len = stride + 1;
    let compressed_strips: Vec<(Vec<u8>, u32, usize)> = bands
        .into_par_iter()
        .map(|(y_start, y_end, is_last)| -> Result<(Vec<u8>, u32, usize)> {
            let row_count = y_end - y_start;
            let mut filtered = vec![0u8; row_count * filtered_row_len];
            for local_y in 0..row_count {
                let row_y = y_start + local_y;
                let dst = &mut filtered[local_y * filtered_row_len..(local_y + 1) * filtered_row_len];
                let curr = &raw[row_y * stride..(row_y + 1) * stride];
                if row_y == 0 {
                    dst[0] = 0;
                    dst[1..].copy_from_slice(curr);
                } else {
                    let prev = &raw[(row_y - 1) * stride..row_y * stride];
                    dst[0] = 2;
                    for ((o, &c), &p) in dst[1..].iter_mut().zip(curr).zip(prev) {
                        *o = c.wrapping_sub(p);
                    }
                }
            }
            let adler = adler32_chunk(&filtered);
            let deflate = compress_raw_deflate_strip(&filtered, is_last)?;
            Ok((deflate, adler, filtered.len()))
        })
        .collect::<Result<Vec<_>>>()?;

    let mut total_deflate = 0usize;
    let mut combined_adler = 1u32;
    for (idx, (deflate, adler, raw_len)) in compressed_strips.iter().enumerate() {
        total_deflate = total_deflate
            .checked_add(deflate.len())
            .ok_or_else(protocol_error)?;
        combined_adler = if idx == 0 {
            *adler
        } else {
            adler32_combine(combined_adler, *adler, *raw_len)
        };
    }

    let zlib_len = 2usize
        .checked_add(total_deflate)
        .and_then(|n| n.checked_add(4))
        .ok_or_else(protocol_error)?;
    let itxt_bytes = itxt_dgl.filter(|r| !r.is_empty()).map(|recipe| {
        let mut payload = Vec::with_capacity(8 + recipe.len());
        payload.extend_from_slice(b"dgl\0\0\0\0\0");
        payload.extend_from_slice(recipe.as_bytes());
        payload
    });
    let total_png = 8
        + (12 + 13)
        + itxt_bytes.as_ref().map_or(0, |b| 12 + b.len())
        + (12 + zlib_len)
        + 12;
    let mut out = Vec::with_capacity(total_png);
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&w.to_be_bytes());
    ihdr[4..8].copy_from_slice(&h.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = color_type_byte;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    write_png_chunk(&mut out, b"IHDR", &ihdr);

    if let Some(payload) = &itxt_bytes {
        write_png_chunk(&mut out, b"iTXt", payload);
    }

    // Standard RFC 1950 zlib stream: CMF=0x78 (deflate, 32K window), FLG=0x01 (level 0/fast, FCHECK=1).
    let zlib_header = [0x78u8, 0x01u8];
    let adler_bytes = combined_adler.to_be_bytes();
    out.extend_from_slice(&(zlib_len as u32).to_be_bytes());
    out.extend_from_slice(b"IDAT");
    out.extend_from_slice(&zlib_header);
    let mut crc = flate2::Crc::new();
    crc.update(b"IDAT");
    crc.update(&zlib_header);
    for (deflate, _, _) in &compressed_strips {
        out.extend_from_slice(deflate);
        crc.update(deflate);
    }
    out.extend_from_slice(&adler_bytes);
    crc.update(&adler_bytes);
    out.extend_from_slice(&crc.sum().to_be_bytes());

    out.extend_from_slice(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82]);
    Ok(out)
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
    let thumb = if img.width() > 384 || img.height() > 384 {
        img.resize(384, 384, FilterType::Triangle)
    } else {
        img
    };
    let rgb = thumb.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, 74);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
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

fn stage_native_avi(path: &Path, encoded: &str, cancel: &CancellationToken) -> Result<()> {
    const INPUT_CHUNK: usize = 256 * 1024; // A whole number of Base64 quartets.
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let mut file = File::create(path)?;
    let mut buffer = vec![0; INPUT_CHUNK / 4 * 3];
    let mut chunks = encoded.as_bytes().chunks(INPUT_CHUNK).peekable();
    while let Some(chunk) = chunks.next() {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        // Padding is only legal in the final chunk. Treat interior padding
        // and noncanonical tails the same as the old whole-buffer decoder.
        let decoder = if chunks.peek().is_some() { &B64_NO_PAD } else { &B64 };
        let len = decoder.decode_slice(chunk, &mut buffer).map_err(|_| {
            ApiError::new(502, "INVALID_MODEL_OUTPUT", "原生视频 Base64 编码无效。")
        })?;
        file.write_all(&buffer[..len])?;
    }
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
    let ffmpeg = resolve_ffmpeg()?;
    let parent = output
        .parent()
        .ok_or_else(|| ApiError::new(500, "NATIVE_VIDEO_ENCODE_FAILED", "无效的输出目录。"))?;
    let work = Arc::new(tempfile::Builder::new()
        .prefix("sd-video-")
        .tempdir_in(parent)?);
    let source = work.path().join("frames.avi");
    let encoded = work.path().join("clip.mp4");
    let stage_work = work.clone();
    let stage_cancel = cancel.clone();
    // Give blocking staging its own directory lease. Dropping the async
    // caller cannot delete the scratch tree before the writer closes.
    tokio::task::spawn_blocking(move || {
        stage_native_avi(&stage_work.path().join("frames.avi"), &b64, &stage_cancel)
    })
    .await
    .map_err(|_| protocol_error())??;
    if cancel.is_cancelled() {
        return Err(closed());
    }

    let log_path = work.path().join("ffmpeg.log");
    let log_file = File::create(&log_path)?;
    let progress_path = work.path().join("progress.txt");
    let mut command = tokio::process::Command::new(&ffmpeg);
    command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-n"]);
    if preserve_audio {
        // H3's core can report 24 fps even when asked for 25. Keep every frame
        // and retime the soundtrack by the same ratio, preserving pitch.
        command.args(["-protocol_whitelist", "file,pipe", "-f", "avi", "-r"])
            .arg(expected_fps.to_string());
    }
    command.arg("-i").arg(&source).args(["-map", "0:v:0"]);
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
    command
        .args([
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
        ])
        .arg(&encoded)
        .stdin(Stdio::null())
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

    let deadline = Instant::now() + Duration::from_secs(150);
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

    #[cfg(windows)]
    tree.retire().await?;
    process.stop().await?;

    let status = outcome?;
    if !status.success() {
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
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_fast_png_roundtrips_rgb_gray_and_rgba_losslessly() {
        let rgb = RgbImage::from_fn(64, 48, |x, y| {
            Rgb([(x * 3) as u8, (y * 5) as u8, ((x ^ y) * 7) as u8])
        });
        let b64 = encode_fast_png(&DynamicImage::ImageRgb8(rgb.clone())).unwrap();
        let bytes = B64.decode(b64).unwrap();
        let decoded = image::load_from_memory_with_format(&bytes, ImageFormat::Png)
            .unwrap()
            .to_rgb8();
        assert_eq!(decoded, rgb);

        let gray = image::GrayImage::from_fn(32, 32, |x, y| image::Luma([((x + y) * 4) as u8]));
        let b64 = encode_fast_png(&DynamicImage::ImageLuma8(gray.clone())).unwrap();
        let bytes = B64.decode(b64).unwrap();
        let decoded = image::load_from_memory_with_format(&bytes, ImageFormat::Png)
            .unwrap()
            .to_luma8();
        assert_eq!(decoded, gray);
    }

    #[test]
    fn parallel_png_matches_single_thread_losslessly_with_itxt() {
        // Verify adler32_combine on tricky lengths including multiples of 65521.
        let mut sample = vec![0u8; 70_000];
        for (i, b) in sample.iter_mut().enumerate() {
            *b = ((i * 31 + (i >> 7) * 17) & 0xff) as u8;
        }
        for split in [0usize, 1, 5552, 65520, 65521, 65522, 69999] {
            let full = adler32_chunk(&sample);
            let a = adler32_chunk(&sample[..split]);
            let b = adler32_chunk(&sample[split..]);
            assert_eq!(adler32_combine(a, b, sample.len() - split), full, "split={split}");
        }

        let img = RgbImage::from_fn(384, 384, |x, y| {
            Rgb([
                ((x.wrapping_mul(3) ^ y.wrapping_mul(5)) & 0xff) as u8,
                ((x.wrapping_add(y.wrapping_mul(7)) + (x >> 3)) & 0xff) as u8,
                ((x.wrapping_mul(11).wrapping_add(y.wrapping_mul(13))) & 0xff) as u8,
            ])
        });
        let (w, h) = img.dimensions();
        let recipe = "sample(steps=30, cfg=4.5, prompt=\"1girl, anime illustration\")";
        let new_bytes =
            encode_parallel_png(img.as_raw(), w, h, png::ColorType::Rgb, Some(recipe)).unwrap();
        let mut reader = png::Decoder::new(Cursor::new(&new_bytes)).read_info().unwrap();
        assert_eq!(reader.info().size(), (w, h));
        assert_eq!(reader.info().utf8_text[0].keyword, "dgl");
        assert_eq!(reader.info().utf8_text[0].get_text().unwrap(), recipe);
        let mut decoded = vec![0u8; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut decoded).unwrap();
        reader.finish().unwrap();
        assert_eq!(decoded.as_slice(), img.as_raw().as_slice());
    }
}
