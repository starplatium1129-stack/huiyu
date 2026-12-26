//! Anima's five-point RCAS finishing pass for decoded sd.cpp images.
//! Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
//! See tools/inference/RCAS_LICENSE.txt for the MIT notice and provenance.

use super::super::closed;
use super::media::{anima_png_reader, transform_anima_png};
use crate::error::Result;
use tokio_util::sync::CancellationToken;

pub(super) const STRENGTH: f32 = 0.75;
pub(super) const HIRES_STRENGTH: f32 = 0.35;

pub(super) fn finish(
    bytes: Vec<u8>,
    dimensions: (u32, u32),
    strength: f32,
    server_rcas: bool,
    cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    if !server_rcas {
        return sharpen_png(&bytes, dimensions, strength, cancel);
    }
    anima_png_reader(&bytes, dimensions)?;
    Ok(bytes)
}

fn sharpen_png(
    bytes: &[u8],
    dimensions: (u32, u32),
    strength: f32,
    cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    transform_anima_png(bytes, dimensions, |pixels, channels| {
        sharpen(
            &pixels,
            dimensions.0 as usize,
            dimensions.1 as usize,
            channels,
            strength,
            cancel,
        )
    })
}

const RGB_UNIT: [f32; 256] = {
    let mut values = [0.0; 256];
    let mut i = 0;
    while i < values.len() {
        values[i] = i as f32 / 255.0;
        i += 1;
    }
    values
};

#[inline(always)]
fn sharpen_pixel_scalar<const CH: usize>(
    center_row: &[u8],
    north_row: &[u8],
    south_row: &[u8],
    out_row: &mut [u8],
    x: usize,
    width: usize,
    strength: f32,
) {
    let west = if x == 0 { 1 } else { x - 1 };
    let east = if x + 1 == width { x - 1 } else { x + 1 };
    let o = x * CH;
    let wo = west * CH;
    let eo = east * CH;
    let mut lobe = 0.0_f32;
    for i in 0..3 {
        let c = center_row[o + i];
        let n = north_row[o + i];
        let s = south_row[o + i];
        let e = center_row[eo + i];
        let w = center_row[wo + i];
        let low = RGB_UNIT[usize::from(c.min(n).min(s).min(e).min(w))];
        let high = RGB_UNIT[usize::from(c.max(n).max(s).max(e).max(w))];
        let dark = -low / (4.0 * high + 1e-6);
        let light = -(1.0 - high) / (4.0 * (1.0 - low) + 1e-6);
        lobe = lobe.min(dark.max(light));
    }
    let lobe = (lobe * strength).clamp(-0.1875, 0.0);
    let normalize = (1.0 + 4.0 * lobe).recip();
    for i in 0..3 {
        let neighbors = ((RGB_UNIT[usize::from(north_row[o + i])]
            + RGB_UNIT[usize::from(south_row[o + i])])
            + RGB_UNIT[usize::from(center_row[eo + i])])
            + RGB_UNIT[usize::from(center_row[wo + i])];
        let value = (RGB_UNIT[usize::from(center_row[o + i])] + neighbors * lobe) * normalize;
        let scaled = value.clamp(0.0, 1.0) * 255.0;
        // For 0..=255, preserve ties-up without rounding the sum x + 0.5.
        let truncated = scaled as u8;
        out_row[o + i] = truncated + u8::from(scaled - f32::from(truncated) >= 0.5);
    }
    if CH == 4 {
        out_row[o + 3] = center_row[o + 3];
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[inline]
unsafe fn load_rgb8<const CH: usize>(
    ptr: *const u8,
) -> (
    std::arch::x86_64::__m256i,
    std::arch::x86_64::__m256i,
    std::arch::x86_64::__m256i,
) {
    use std::arch::x86_64::*;
    if CH == 3 {
        let mut r = [0i32; 8];
        let mut g = [0i32; 8];
        let mut b = [0i32; 8];
        for k in 0..8 {
            // SAFETY: caller ensures at least 8 * 3 readable bytes from ptr.
            unsafe {
                r[k] = i32::from(*ptr.add(k * 3));
                g[k] = i32::from(*ptr.add(k * 3 + 1));
                b[k] = i32::from(*ptr.add(k * 3 + 2));
            }
        }
        unsafe {
            (
                _mm256_loadu_si256(r.as_ptr().cast()),
                _mm256_loadu_si256(g.as_ptr().cast()),
                _mm256_loadu_si256(b.as_ptr().cast()),
            )
        }
    } else {
        // SAFETY: caller ensures at least 8 * 4 = 32 readable bytes from ptr.
        let raw = unsafe { _mm256_loadu_si256(ptr.cast()) };
        let mask = _mm256_set1_epi32(0xFF);
        let r = _mm256_and_si256(raw, mask);
        let g = _mm256_and_si256(_mm256_srli_epi32(raw, 8), mask);
        let b = _mm256_and_si256(_mm256_srli_epi32(raw, 16), mask);
        (r, g, b)
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn sharpen_row_avx2<const CH: usize>(
    center_row: &[u8],
    north_row: &[u8],
    south_row: &[u8],
    out_row: &mut [u8],
    width: usize,
    strength: f32,
) {
    use std::arch::x86_64::*;
    if width < 10 {
        for x in 0..width {
            sharpen_pixel_scalar::<CH>(center_row, north_row, south_row, out_row, x, width, strength);
        }
        return;
    }
    sharpen_pixel_scalar::<CH>(center_row, north_row, south_row, out_row, 0, width, strength);

    let v_255 = _mm256_set1_ps(255.0);
    let v_four = _mm256_set1_ps(4.0);
    let v_one = _mm256_set1_ps(1.0);
    let v_zero = _mm256_setzero_ps();
    let v_eps = _mm256_set1_ps(1e-6);
    let v_strength = _mm256_set1_ps(strength);
    let v_min_lobe = _mm256_set1_ps(-0.1875);
    let v_half = _mm256_set1_ps(0.5);
    let v_neg_zero = _mm256_set1_ps(-0.0);

    let mut x = 1usize;
    let end8 = width - 1 - ((width - 2) % 8);
    let c_ptr = center_row.as_ptr();
    let n_ptr = north_row.as_ptr();
    let s_ptr = south_row.as_ptr();
    let o_ptr = out_row.as_mut_ptr();

    while x < end8 {
        // SAFETY: x in 1..width-8 guarantees x-1..=x+8 are all in bounds of width * CH.
        let (cr, cg, cb) = unsafe { load_rgb8::<CH>(c_ptr.add(x * CH)) };
        let (nr, ng, nb) = unsafe { load_rgb8::<CH>(n_ptr.add(x * CH)) };
        let (sr, sg, sb) = unsafe { load_rgb8::<CH>(s_ptr.add(x * CH)) };
        let (wr, wg, wb) = unsafe { load_rgb8::<CH>(c_ptr.add((x - 1) * CH)) };
        let (er, eg, eb) = unsafe { load_rgb8::<CH>(c_ptr.add((x + 1) * CH)) };

        // Non-FMA FP32 operations match scalar IEEE-754 rounding bit-for-bit without 256 KiB LUT.
        let channel_lobe = |c: __m256i, n: __m256i, s: __m256i, e: __m256i, w: __m256i| -> __m256 {
            let lo_i = _mm256_min_epi32(
                _mm256_min_epi32(_mm256_min_epi32(c, n), _mm256_min_epi32(s, e)),
                w,
            );
            let hi_i = _mm256_max_epi32(
                _mm256_max_epi32(_mm256_max_epi32(c, n), _mm256_max_epi32(s, e)),
                w,
            );
            let lo = _mm256_div_ps(_mm256_cvtepi32_ps(lo_i), v_255);
            let hi = _mm256_div_ps(_mm256_cvtepi32_ps(hi_i), v_255);
            let dark = _mm256_div_ps(
                _mm256_xor_ps(lo, v_neg_zero),
                _mm256_add_ps(_mm256_mul_ps(v_four, hi), v_eps),
            );
            let one_m_hi = _mm256_sub_ps(v_one, hi);
            let one_m_lo = _mm256_sub_ps(v_one, lo);
            let light = _mm256_div_ps(
                _mm256_xor_ps(one_m_hi, v_neg_zero),
                _mm256_add_ps(_mm256_mul_ps(v_four, one_m_lo), v_eps),
            );
            _mm256_max_ps(dark, light)
        };

        let lr = channel_lobe(cr, nr, sr, er, wr);
        let lg = channel_lobe(cg, ng, sg, eg, wg);
        let lb = channel_lobe(cb, nb, sb, eb, wb);
        let mut lobe = _mm256_min_ps(v_zero, _mm256_min_ps(_mm256_min_ps(lr, lg), lb));
        lobe = _mm256_min_ps(_mm256_max_ps(_mm256_mul_ps(lobe, v_strength), v_min_lobe), v_zero);
        let normalize = _mm256_div_ps(v_one, _mm256_add_ps(v_one, _mm256_mul_ps(v_four, lobe)));

        let filter_ch = |c: __m256i, n: __m256i, s: __m256i, e: __m256i, w: __m256i| -> __m256i {
            let cf = _mm256_div_ps(_mm256_cvtepi32_ps(c), v_255);
            let nf = _mm256_div_ps(_mm256_cvtepi32_ps(n), v_255);
            let sf = _mm256_div_ps(_mm256_cvtepi32_ps(s), v_255);
            let ef = _mm256_div_ps(_mm256_cvtepi32_ps(e), v_255);
            let wf = _mm256_div_ps(_mm256_cvtepi32_ps(w), v_255);
            let neighbors = _mm256_add_ps(_mm256_add_ps(_mm256_add_ps(nf, sf), ef), wf);
            let val = _mm256_mul_ps(_mm256_add_ps(cf, _mm256_mul_ps(neighbors, lobe)), normalize);
            let clamped = _mm256_min_ps(_mm256_max_ps(val, v_zero), v_one);
            let scaled = _mm256_mul_ps(clamped, v_255);
            let trunc_i = _mm256_cvttps_epi32(scaled);
            let trunc_f = _mm256_cvtepi32_ps(trunc_i);
            let ge_half = _mm256_cmp_ps(_mm256_sub_ps(scaled, trunc_f), v_half, _CMP_GE_OQ);
            _mm256_sub_epi32(trunc_i, _mm256_castps_si256(ge_half))
        };

        let or = filter_ch(cr, nr, sr, er, wr);
        let og = filter_ch(cg, ng, sg, eg, wg);
        let ob = filter_ch(cb, nb, sb, eb, wb);

        if CH == 3 {
            let mut ra = [0i32; 8];
            let mut ga = [0i32; 8];
            let mut ba = [0i32; 8];
            unsafe {
                _mm256_storeu_si256(ra.as_mut_ptr().cast(), or);
                _mm256_storeu_si256(ga.as_mut_ptr().cast(), og);
                _mm256_storeu_si256(ba.as_mut_ptr().cast(), ob);
                let dst = o_ptr.add(x * 3);
                for k in 0..8 {
                    *dst.add(k * 3) = ra[k] as u8;
                    *dst.add(k * 3 + 1) = ga[k] as u8;
                    *dst.add(k * 3 + 2) = ba[k] as u8;
                }
            }
        } else {
            let raw_c = unsafe { _mm256_loadu_si256(c_ptr.add(x * 4).cast()) };
            let alpha = _mm256_and_si256(raw_c, _mm256_set1_epi32(0xFF00_0000u32 as i32));
            let packed = _mm256_or_si256(
                _mm256_or_si256(or, _mm256_slli_epi32(og, 8)),
                _mm256_or_si256(_mm256_slli_epi32(ob, 16), alpha),
            );
            unsafe { _mm256_storeu_si256(o_ptr.add(x * 4).cast(), packed) };
        }
        x += 8;
    }
    while x < width {
        sharpen_pixel_scalar::<CH>(center_row, north_row, south_row, out_row, x, width, strength);
        x += 1;
    }
}

pub(super) fn sharpen(
    pixels: &[u8],
    width: usize,
    height: usize,
    channels: usize,
    strength: f32,
    cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let mut output = vec![0u8; pixels.len()];
    let stride = width * channels;
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::arch::is_x86_feature_detected!("avx2");
    use rayon::prelude::*;
    output
        .par_chunks_exact_mut(stride)
        .with_min_len(16)
        .enumerate()
        .try_for_each(|(y, row)| {
            if cancel.is_cancelled() {
                return Err(closed());
            }
            let north = if y == 0 { 1 } else { y - 1 };
            let south = if y + 1 == height { y - 1 } else { y + 1 };
            let center_row = &pixels[y * stride..(y + 1) * stride];
            let north_row = &pixels[north * stride..(north + 1) * stride];
            let south_row = &pixels[south * stride..(south + 1) * stride];
            #[cfg(target_arch = "x86_64")]
            if use_avx2 {
                unsafe {
                    if channels == 3 {
                        sharpen_row_avx2::<3>(center_row, north_row, south_row, row, width, strength);
                    } else {
                        sharpen_row_avx2::<4>(center_row, north_row, south_row, row, width, strength);
                    }
                }
                return Ok(());
            }
            if channels == 3 {
                for x in 0..width {
                    sharpen_pixel_scalar::<3>(center_row, north_row, south_row, row, x, width, strength);
                }
            } else {
                for x in 0..width {
                    sharpen_pixel_scalar::<4>(center_row, north_row, south_row, row, x, width, strength);
                }
            }
            Ok(())
        })?;
    Ok(output)
}
