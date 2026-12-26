//! Exact separable filters for packed 8-bit images. Keep only one filtered
//! row per worker rather than the full-width floating-point intermediate.
use image::{ImageBuffer, Pixel};
use rayon::prelude::*;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy)]
pub enum Filter {
    Triangle,
    Lanczos3,
}

#[derive(Clone, Copy)]
pub enum Workers {
    Serial,
    Parallel,
}

struct FlatSpans {
    starts: Vec<u32>,
    offsets: Vec<u32>,
    weights: Vec<f32>,
}

/// Largest f32 strictly less than 0.5 (`nextafter(0.5f, 0.0f)`).
/// For all finite `c` in `[0.0, 255.0]`, `(c + NEXT_BELOW_HALF) as u8` matches
/// `c.round() as u8` bit-for-bit without invoking `libm::roundf`.
const NEXT_BELOW_HALF: f32 = f32::from_bits(0x3eff_ffff);

#[inline(always)]
fn round_clamp_u8(c: f32) -> u8 {
    (c.clamp(0.0, 255.0) + NEXT_BELOW_HALF) as u8
}

fn sinc(x: f32) -> f32 {
    let angle = std::f32::consts::PI * x;
    if x == 0.0 { 1.0 } else { angle.sin() / angle }
}

fn flat_spans(src: u32, dst: u32, filter: Filter) -> FlatSpans {
    let ratio = src as f32 / dst as f32;
    let scale = ratio.max(1.0);
    let radius = match filter {
        Filter::Triangle => 1.0,
        Filter::Lanczos3 => 3.0,
    };
    let support = radius * scale;
    let est_taps = (support * 2.0).ceil() as usize + 2;
    let mut starts = Vec::with_capacity(dst as usize);
    let mut offsets = Vec::with_capacity(dst as usize + 1);
    let mut weights = Vec::with_capacity(dst as usize * est_taps);
    offsets.push(0);
    for index in 0..dst {
        let center = (index as f32 + 0.5) * ratio;
        let start = ((center - support).floor() as usize).min(src as usize - 1);
        let end = ((center + support).ceil() as usize).clamp(start + 1, src as usize);
        let w_start = weights.len();
        let mut sum = 0.0f32;
        for i in start..end {
            let x = (i as f32 - (center - 0.5)) / scale;
            let w = if x.abs() >= radius {
                0.0
            } else {
                match filter {
                    Filter::Triangle => 1.0 - x.abs(),
                    Filter::Lanczos3 => sinc(x) * sinc(x / 3.0),
                }
            };
            weights.push(w);
            sum += w;
        }
        // Keep exact `/= sum` to preserve IEEE-754 bit-exact parity.
        for w in &mut weights[w_start..] {
            *w /= sum;
        }
        starts.push(start as u32);
        offsets.push(weights.len() as u32);
    }
    FlatSpans {
        starts,
        offsets,
        weights,
    }
}

fn vert_row_scalar(
    scratch: &mut [f32],
    pixels: &[u8],
    stride: usize,
    start_row: usize,
    weights: &[f32],
) {
    let Some((&w0, rest)) = weights.split_first() else {
        scratch.fill(0.0);
        return;
    };
    let first = &pixels[start_row * stride..(start_row + 1) * stride];
    for (acc, &channel) in scratch.iter_mut().zip(first) {
        *acc = channel as f32 * w0;
    }
    let lines = pixels[(start_row + 1) * stride..].chunks_exact(stride);
    for (line, &weight) in lines.zip(rest) {
        for (acc, &channel) in scratch.iter_mut().zip(line) {
            *acc += channel as f32 * weight;
        }
    }
}

fn horiz_row_scalar<const CHANNELS: usize>(out: &mut [u8], scratch: &[f32], cols: &FlatSpans) {
    for (x, pixel) in out.chunks_exact_mut(CHANNELS).enumerate() {
        let start = cols.starts[x] as usize;
        let w0 = cols.offsets[x] as usize;
        let w1 = cols.offsets[x + 1] as usize;
        let mut color = [0.0f32; CHANNELS];
        let samples = scratch[start * CHANNELS..].chunks_exact(CHANNELS);
        for (sample, &weight) in samples.zip(&cols.weights[w0..w1]) {
            for c in 0..CHANNELS {
                color[c] += sample[c] * weight;
            }
        }
        for c in 0..CHANNELS {
            pixel[c] = round_clamp_u8(color[c]);
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn vert_row_avx2(
    scratch: &mut [f32],
    pixels: &[u8],
    stride: usize,
    start_row: usize,
    weights: &[f32],
) {
    use std::arch::x86_64::*;
    let len = scratch.len();
    let dst_ptr = scratch.as_mut_ptr();
    if weights.is_empty() {
        scratch.fill(0.0);
        return;
    }
    // Non-FMA mul+add preserves exact IEEE-754 rounding order against scalar code.
    let w0 = _mm256_set1_ps(weights[0]);
    let src0 = unsafe { pixels.as_ptr().add(start_row * stride) };
    let mut i = 0usize;
    while i + 32 <= len {
        unsafe {
            let v0 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                src0.add(i) as *const _,
            )));
            let v1 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                src0.add(i + 8) as *const _,
            )));
            let v2 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                src0.add(i + 16) as *const _,
            )));
            let v3 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                src0.add(i + 24) as *const _,
            )));
            _mm256_storeu_ps(dst_ptr.add(i), _mm256_mul_ps(v0, w0));
            _mm256_storeu_ps(dst_ptr.add(i + 8), _mm256_mul_ps(v1, w0));
            _mm256_storeu_ps(dst_ptr.add(i + 16), _mm256_mul_ps(v2, w0));
            _mm256_storeu_ps(dst_ptr.add(i + 24), _mm256_mul_ps(v3, w0));
        }
        i += 32;
    }
    while i < len {
        unsafe {
            *dst_ptr.add(i) = *src0.add(i) as f32 * weights[0];
        }
        i += 1;
    }

    let mut k = 1usize;
    while k + 1 < weights.len() {
        let wa = _mm256_set1_ps(weights[k]);
        let wb = _mm256_set1_ps(weights[k + 1]);
        let sa = unsafe { pixels.as_ptr().add((start_row + k) * stride) };
        let sb = unsafe { pixels.as_ptr().add((start_row + k + 1) * stride) };
        let mut i = 0usize;
        while i + 16 <= len {
            unsafe {
                let mut a0 = _mm256_loadu_ps(dst_ptr.add(i));
                let mut a1 = _mm256_loadu_ps(dst_ptr.add(i + 8));
                let va0 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sa.add(i) as *const _,
                )));
                let va1 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sa.add(i + 8) as *const _,
                )));
                a0 = _mm256_add_ps(a0, _mm256_mul_ps(va0, wa));
                a1 = _mm256_add_ps(a1, _mm256_mul_ps(va1, wa));
                let vb0 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sb.add(i) as *const _,
                )));
                let vb1 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sb.add(i + 8) as *const _,
                )));
                a0 = _mm256_add_ps(a0, _mm256_mul_ps(vb0, wb));
                a1 = _mm256_add_ps(a1, _mm256_mul_ps(vb1, wb));
                _mm256_storeu_ps(dst_ptr.add(i), a0);
                _mm256_storeu_ps(dst_ptr.add(i + 8), a1);
            }
            i += 16;
        }
        while i < len {
            unsafe {
                let v = *dst_ptr.add(i) + *sa.add(i) as f32 * weights[k];
                *dst_ptr.add(i) = v + *sb.add(i) as f32 * weights[k + 1];
            }
            i += 1;
        }
        k += 2;
    }
    if k < weights.len() {
        let wa = _mm256_set1_ps(weights[k]);
        let sa = unsafe { pixels.as_ptr().add((start_row + k) * stride) };
        let mut i = 0usize;
        while i + 16 <= len {
            unsafe {
                let mut a0 = _mm256_loadu_ps(dst_ptr.add(i));
                let mut a1 = _mm256_loadu_ps(dst_ptr.add(i + 8));
                let va0 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sa.add(i) as *const _,
                )));
                let va1 = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64(
                    sa.add(i + 8) as *const _,
                )));
                a0 = _mm256_add_ps(a0, _mm256_mul_ps(va0, wa));
                a1 = _mm256_add_ps(a1, _mm256_mul_ps(va1, wa));
                _mm256_storeu_ps(dst_ptr.add(i), a0);
                _mm256_storeu_ps(dst_ptr.add(i + 8), a1);
            }
            i += 16;
        }
        while i < len {
            unsafe {
                *dst_ptr.add(i) += *sa.add(i) as f32 * weights[k];
            }
            i += 1;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn horiz_row_rgb_avx2(out: &mut [u8], scratch: &[f32], cols: &FlatSpans) {
    use std::arch::x86_64::*;
    let zero = _mm_setzero_ps();
    let max255 = _mm_set1_ps(255.0);
    let half = _mm_set1_ps(NEXT_BELOW_HALF);
    let sp = scratch.as_ptr();
    let wp = cols.weights.as_ptr();
    let op = out.as_mut_ptr();
    for x in 0..cols.starts.len() {
        let start = cols.starts[x] as usize;
        let w0 = cols.offsets[x] as usize;
        let w1 = cols.offsets[x + 1] as usize;
        let mut acc = _mm_setzero_ps();
        let mut p = unsafe { sp.add(start * 3) };
        let mut k = w0;
        while k < w1 {
            unsafe {
                // Safe: caller allocates `stride + 1` floats for trailing lane padding.
                let px = _mm_loadu_ps(p);
                let w = _mm_broadcast_ss(&*wp.add(k));
                acc = _mm_add_ps(acc, _mm_mul_ps(px, w));
                p = p.add(3);
            }
            k += 1;
        }
        let clamped = _mm_min_ps(_mm_max_ps(acc, zero), max255);
        let rounded = _mm_cvttps_epi32(_mm_add_ps(clamped, half));
        let mut tmp = [0i32; 4];
        unsafe {
            _mm_storeu_si128(tmp.as_mut_ptr() as *mut _, rounded);
            let d = op.add(x * 3);
            *d = tmp[0] as u8;
            *d.add(1) = tmp[1] as u8;
            *d.add(2) = tmp[2] as u8;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn horiz_row_rgba_avx2(out: &mut [u8], scratch: &[f32], cols: &FlatSpans) {
    use std::arch::x86_64::*;
    let zero = _mm_setzero_ps();
    let max255 = _mm_set1_ps(255.0);
    let half = _mm_set1_ps(NEXT_BELOW_HALF);
    let sp = scratch.as_ptr();
    let wp = cols.weights.as_ptr();
    let op = out.as_mut_ptr();
    for x in 0..cols.starts.len() {
        let start = cols.starts[x] as usize;
        let w0 = cols.offsets[x] as usize;
        let w1 = cols.offsets[x + 1] as usize;
        let mut acc = _mm_setzero_ps();
        let mut p = unsafe { sp.add(start * 4) };
        let mut k = w0;
        while k < w1 {
            unsafe {
                let px = _mm_loadu_ps(p);
                let w = _mm_broadcast_ss(&*wp.add(k));
                acc = _mm_add_ps(acc, _mm_mul_ps(px, w));
                p = p.add(4);
            }
            k += 1;
        }
        let clamped = _mm_min_ps(_mm_max_ps(acc, zero), max255);
        let rounded = _mm_cvttps_epi32(_mm_add_ps(clamped, half));
        let packed16 = _mm_packus_epi32(rounded, rounded);
        let packed8 = _mm_packus_epi16(packed16, packed16);
        let word = _mm_cvtsi128_si32(packed8);
        unsafe {
            (op.add(x * 4) as *mut i32).write_unaligned(word);
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn horiz_row_gray_avx2(out: &mut [u8], scratch: &[f32], cols: &FlatSpans) {
    let sp = scratch.as_ptr();
    let wp = cols.weights.as_ptr();
    let op = out.as_mut_ptr();
    for x in 0..cols.starts.len() {
        let start = cols.starts[x] as usize;
        let w0 = cols.offsets[x] as usize;
        let w1 = cols.offsets[x + 1] as usize;
        let mut acc = 0.0f32;
        let mut k = w0;
        let mut p = unsafe { sp.add(start) };
        while k < w1 {
            unsafe {
                acc += *p * *wp.add(k);
                p = p.add(1);
            }
            k += 1;
        }
        unsafe {
            *op.add(x) = round_clamp_u8(acc);
        }
    }
}

/// Resize raw packed 8-bit pixel slice without requiring an owned `ImageBuffer`.
pub fn resize_raw<const CHANNELS: usize>(
    pixels: &[u8],
    (source_width, source_height): (u32, u32),
    (width, height): (u32, u32),
    filter: Filter,
    workers: Workers,
    cancel: &CancellationToken,
) -> Option<Vec<u8>> {
    if cancel.is_cancelled() {
        return None;
    }
    let src_expected = (source_width as usize)
        .checked_mul(source_height as usize)?
        .checked_mul(CHANNELS)?;
    if pixels.len() != src_expected {
        return None;
    }
    let dst_len = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(CHANNELS)?;
    let mut output = vec![0u8; dst_len];
    if (width, height) == (source_width, source_height) {
        output.copy_from_slice(pixels);
        return Some(output);
    }
    if source_width == 0 || source_height == 0 || width == 0 || height == 0 {
        return Some(output);
    }
    let columns = flat_spans(source_width, width, filter);
    let rows = flat_spans(source_height, height, filter);
    let stride = source_width as usize * CHANNELS;
    let packed = width as usize * CHANNELS;
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::arch::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2 = false;

    let sample_row = |scratch: &mut Vec<f32>, (y, out): (usize, &mut [u8])| {
        if cancel.is_cancelled() {
            return None;
        }
        let start_row = rows.starts[y] as usize;
        let w0 = rows.offsets[y] as usize;
        let w1 = rows.offsets[y + 1] as usize;
        let row_weights = &rows.weights[w0..w1];
        #[cfg(target_arch = "x86_64")]
        if use_avx2 {
            unsafe {
                vert_row_avx2(&mut scratch[..stride], pixels, stride, start_row, row_weights);
                match CHANNELS {
                    3 => horiz_row_rgb_avx2(out, scratch, &columns),
                    4 => horiz_row_rgba_avx2(out, scratch, &columns),
                    1 => horiz_row_gray_avx2(out, scratch, &columns),
                    _ => horiz_row_scalar::<CHANNELS>(out, &scratch[..stride], &columns),
                }
            }
            return Some(());
        }
        vert_row_scalar(&mut scratch[..stride], pixels, stride, start_row, row_weights);
        horiz_row_scalar::<CHANNELS>(out, &scratch[..stride], &columns);
        Some(())
    };

    match workers {
        Workers::Serial => {
            let mut scratch = vec![0.0f32; stride + 1];
            for item in output.chunks_exact_mut(packed).enumerate() {
                sample_row(&mut scratch, item)?;
            }
        }
        Workers::Parallel => output
            .par_chunks_exact_mut(packed)
            .with_min_len(16)
            .enumerate()
            .try_for_each_init(|| vec![0.0f32; stride + 1], sample_row)?,
    }
    Some(output)
}

/// Resize sample values in the same vertical-then-horizontal order as
/// image::imageops. Callers own media budgets and color metadata. A cancelled
/// resize publishes nothing.
pub fn resize<const CHANNELS: usize, P: Pixel<Subpixel = u8>>(
    source: &ImageBuffer<P, Vec<u8>>,
    (width, height): (u32, u32),
    filter: Filter,
    workers: Workers,
    cancel: &CancellationToken,
) -> Option<ImageBuffer<P, Vec<u8>>> {
    assert_eq!(CHANNELS, usize::from(P::CHANNEL_COUNT));
    let raw = resize_raw::<CHANNELS>(
        source.as_raw(),
        source.dimensions(),
        (width, height),
        filter,
        workers,
        cancel,
    )?;
    ImageBuffer::from_raw(width, height, raw)
}
