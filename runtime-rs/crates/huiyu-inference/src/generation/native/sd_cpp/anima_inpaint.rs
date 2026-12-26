//! Anima mask geometry follows masked_anima.py. Fractional mask pixels
//! survive the final composite and zero-weight pixels copy the source.

use super::super::{closed, protocol_error};
use super::media::transform_anima_png;
use crate::error::{ApiError, Result};
use image::{
    DynamicImage, GrayImage, RgbImage,
    imageops::{self, FilterType},
};
use tokio_util::sync::CancellationToken;

pub(super) struct Composite {
    pub reference: RgbImage,
    pub mask: GrayImage,
}

const ROW_RESIZE_MIN_PIXELS: u64 = 192 * 1024;

pub(super) fn fit_reference(
    image: DynamicImage,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Result<RgbImage> {
    fit_canvas(image.into_rgb8(), target, |source, size| {
        resize_reference(source, size, cancel)
    })
}

fn resize_reference(
    source: &RgbImage,
    (width, height): (u32, u32),
    cancel: &CancellationToken,
) -> Result<RgbImage> {
    if cancel.is_cancelled() {
        return Err(closed());
    }
    if u64::from(width) * u64::from(height) >= ROW_RESIZE_MIN_PIXELS {
        // The packed RGB resize uses the same Lanczos order and rounding as
        // imageops without materializing a full floating-point intermediate.
        return super::upscale::lanczos::resize(source, (width, height), cancel);
    }
    Ok(imageops::resize(source, width, height, FilterType::Lanczos3))
}

fn fit_canvas<P: image::Pixel<Subpixel = u8> + 'static>(
    source: image::ImageBuffer<P, Vec<u8>>,
    target: (u32, u32),
    resize: impl FnOnce(
        &image::ImageBuffer<P, Vec<u8>>,
        (u32, u32),
    ) -> Result<image::ImageBuffer<P, Vec<u8>>>,
) -> Result<image::ImageBuffer<P, Vec<u8>>> {
    if source.dimensions() == target {
        return Ok(source);
    }
    let ratio = (f64::from(target.0) / f64::from(source.width()))
        .min(f64::from(target.1) / f64::from(source.height()));
    let width = ((f64::from(source.width()) * ratio) as u32).clamp(1, target.0);
    let height = ((f64::from(source.height()) * ratio) as u32).clamp(1, target.1);
    let size = (width, height);
    let fitted = if source.dimensions() == size { source } else { resize(&source, size)? };
    if size == target {
        return Ok(fitted);
    }
    let mut canvas = image::ImageBuffer::new(target.0, target.1);
    let channels = usize::from(P::CHANNEL_COUNT);
    let stride = target.0 as usize * channels;
    let row_len = width as usize * channels;
    let left = ((target.0 - width) / 2) as usize * channels;
    let top = ((target.1 - height) / 2) as usize;
    let dest: &mut [u8] = canvas.as_mut();
    for (row, input) in dest[top * stride..]
        .chunks_exact_mut(stride)
        .zip(fitted.as_raw().chunks_exact(row_len))
    {
        row[left..left + row_len].copy_from_slice(input);
    }
    Ok(canvas)
}

pub(super) fn manual_mask(
    image: DynamicImage,
    source_dimensions: (u32, u32),
    target: (u32, u32),
    grow: u32,
    cancel: &CancellationToken,
) -> Result<GrayImage> {
    if (image.width(), image.height()) != source_dimensions {
        return Err(ApiError::invalid(
            "手绘遮罩尺寸必须与应用方向信息后的原图一致",
        ));
    }
    if cancel.is_cancelled() {
        return Err(closed());
    }
    // The editor exports white brush strokes. Use the red band like the
    // Python workflow, preserving antialiased edges and grayscale weights.
    let rgb = image.into_rgb8();
    let red_bytes: Vec<u8> = rgb.as_raw().chunks_exact(3).map(|p| p[0]).collect();
    let red = GrayImage::from_raw(rgb.width(), rgb.height(), red_bytes)
        .ok_or_else(protocol_error)?;
    let fitted = fit_canvas(red, target, |source, (width, height)| {
        if u64::from(width) * u64::from(height) >= ROW_RESIZE_MIN_PIXELS {
            super::upscale::lanczos::resize_gray(source, (width, height), cancel)
        } else {
            Ok(imageops::resize(source, width, height, FilterType::Lanczos3))
        }
    })?;
    grow_manual_mask(fitted, grow, cancel)
}

fn grow_manual_mask(mask: GrayImage, grow: u32, cancel: &CancellationToken) -> Result<GrayImage> {
    if grow == 0 {
        return Ok(mask);
    }
    let (width, height) = (mask.width() as usize, mask.height() as usize);
    let whole = (0, width, 0, height);
    let pixels = mask.as_raw();
    // Two opposite nonzero corners already prove the region spans the canvas.
    if grow < 4
        || pixels[0] != 0 && pixels[pixels.len() - 1] != 0
        || pixels[width - 1] != 0 && pixels[pixels.len() - width] != 0
    {
        return dilate::<false>(mask, grow, whole, cancel);
    }
    // Pixels outside a brush's nonzero bounds cannot grow beyond one pixel
    // per pass. This keeps a small edit from sweeping the whole canvas.
    let (mut left, mut right, mut top, mut bottom) = (width, 0, height, 0);
    for (y, row) in pixels.chunks_exact(width).enumerate() {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        if let Some(first) = row.iter().position(|&pixel| pixel != 0) {
            left = left.min(first);
            right = right.max(row.iter().rposition(|&pixel| pixel != 0).unwrap() + 1);
            top = top.min(y);
            bottom = y + 1;
        }
    }
    let bounds = (left, right, top, bottom);
    if top == height {
        Ok(mask)
    } else if bounds == whole {
        dilate::<false>(mask, grow, whole, cancel)
    } else {
        dilate::<true>(mask, grow, bounds, cancel)
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn dilate_row_avx2(
    src_above: &[u8],
    src_cur: &[u8],
    src_below: &[u8],
    dst: &mut [u8],
    x_start: usize,
    x_end: usize,
    width: usize,
) {
    use std::arch::x86_64::*;
    if x_start >= x_end {
        return;
    }
    let mut x = x_start;
    if x == 0 {
        let xr = 1.min(width - 1);
        dst[0] = src_cur[0]
            .max(src_above[0])
            .max(src_below[0])
            .max(src_cur[xr]);
        x = 1;
    }
    let safe_end = x_end.min(width.saturating_sub(1));
    let sp_a = src_above.as_ptr();
    let sp_c = src_cur.as_ptr();
    let sp_b = src_below.as_ptr();
    let dp = dst.as_mut_ptr();
    while x + 32 <= safe_end {
        // SAFETY: x >= 1 and x + 32 <= width - 1 guarantee [x-1 .. x+33) are in bounds.
        unsafe {
            let a = _mm256_loadu_si256(sp_a.add(x).cast());
            let c = _mm256_loadu_si256(sp_c.add(x).cast());
            let b = _mm256_loadu_si256(sp_b.add(x).cast());
            let l = _mm256_loadu_si256(sp_c.add(x - 1).cast());
            let r = _mm256_loadu_si256(sp_c.add(x + 1).cast());
            let m = _mm256_max_epu8(
                _mm256_max_epu8(_mm256_max_epu8(c, a), _mm256_max_epu8(b, l)),
                r,
            );
            _mm256_storeu_si256(dp.add(x).cast(), m);
        }
        x += 32;
    }
    while x < x_end {
        dst[x] = src_cur[x]
            .max(src_above[x])
            .max(src_below[x])
            .max(src_cur[x.saturating_sub(1)])
            .max(src_cur[(x + 1).min(width - 1)]);
        x += 1;
    }
}

fn dilate<const CLIPPED: bool>(
    mut mask: GrayImage,
    grow: u32,
    (mut left, mut right, mut top, mut bottom): (usize, usize, usize, usize),
    cancel: &CancellationToken,
) -> Result<GrayImage> {
    use rayon::prelude::*;
    let (width, height) = (mask.width() as usize, mask.height() as usize);
    let mut next = GrayImage::new(mask.width(), mask.height());
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::arch::is_x86_feature_detected!("avx2");
    for _ in 0..grow {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        if CLIPPED {
            left = left.saturating_sub(1);
            right = (right + 1).min(width);
            top = top.saturating_sub(1);
            bottom = (bottom + 1).min(height);
        }
        let y_start = if CLIPPED { top } else { 0 };
        let y_end = if CLIPPED { bottom } else { height };
        let x_start = if CLIPPED { left } else { 0 };
        let x_end = if CLIPPED { right } else { width };
        let source = mask.as_raw();
        let destination: &mut [u8] = next.as_mut();
        destination[y_start * width..y_end * width]
            .par_chunks_exact_mut(width)
            .with_min_len(32)
            .enumerate()
            .try_for_each(|(dy, dst_row)| {
                if cancel.is_cancelled() {
                    return Err(closed());
                }
                let y = y_start + dy;
                let above = y.saturating_sub(1) * width;
                let below = (y + 1).min(height - 1) * width;
                let row = y * width;
                #[cfg(target_arch = "x86_64")]
                if use_avx2 {
                    unsafe {
                        dilate_row_avx2(
                            &source[above..above + width],
                            &source[row..row + width],
                            &source[below..below + width],
                            dst_row,
                            x_start,
                            x_end,
                            width,
                        );
                    }
                    return Ok(());
                }
                for x in x_start..x_end {
                    dst_row[x] = source[row + x]
                        .max(source[above + x])
                        .max(source[below + x])
                        .max(source[row + x.saturating_sub(1)])
                        .max(source[row + (x + 1).min(width - 1)]);
                }
                Ok(())
            })?;
        // Both buffers are zero outside the current bounds. Bounds only grow.
        std::mem::swap(&mut mask, &mut next);
    }
    Ok(mask)
}

impl Composite {
    pub fn new(reference: RgbImage, mask: GrayImage) -> Result<Self> {
        if reference.dimensions() != mask.dimensions() {
            return Err(protocol_error());
        }
        if mask.as_raw().iter().all(|&value| value == 0) {
            return Err(ApiError::invalid("遮罩没有可编辑的像素"));
        }
        Ok(Self { reference, mask })
    }

    pub fn resized(&self, (width, height): (u32, u32), cancel: &CancellationToken) -> Result<Self> {
        Ok(Self {
            reference: resize_reference(&self.reference, (width, height), cancel)?,
            mask: imageops::resize(&self.mask, width, height, FilterType::Nearest),
        })
    }

    pub fn paste_png(&self, bytes: &[u8], cancel: &CancellationToken) -> Result<Vec<u8>> {
        transform_anima_png(bytes, self.reference.dimensions(), |pixels, channels| {
            self.paste_pixels(pixels, channels, cancel)
        })
    }

    pub(super) fn paste_pixels_from_slice(
        &self,
        source: &[u8],
        channels: usize,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>> {
        if !matches!(channels, 3 | 4) || source.len() != self.mask.as_raw().len() * channels {
            return Err(protocol_error());
        }
        let width = self.reference.width() as usize;
        let row_stride = width * channels;
        let ref_stride = width * 3;
        let mut out = vec![0u8; source.len()];
        use rayon::prelude::*;
        out.par_chunks_exact_mut(row_stride)
            .zip(source.par_chunks_exact(row_stride))
            .zip(self.reference.as_raw().par_chunks_exact(ref_stride))
            .zip(self.mask.as_raw().par_chunks_exact(width))
            .with_min_len(16)
            .try_for_each(|(((row, src), reference), mask)| -> Result<()> {
                if cancel.is_cancelled() {
                    return Err(closed());
                }
                if mask.iter().all(|&alpha| alpha == 0) {
                    if channels == 3 {
                        row.copy_from_slice(reference);
                    } else {
                        for (pixel, original) in
                            row.chunks_exact_mut(4).zip(reference.chunks_exact(3))
                        {
                            pixel[..3].copy_from_slice(original);
                            pixel[3] = 255;
                        }
                    }
                    return Ok(());
                }
                if mask.iter().all(|&alpha| alpha == 255) {
                    row.copy_from_slice(src);
                    if channels == 4 {
                        for pixel in row.chunks_exact_mut(4) {
                            pixel[3] = 255;
                        }
                    }
                    return Ok(());
                }
                for (((pixel, src_px), original), &alpha) in row
                    .chunks_exact_mut(channels)
                    .zip(src.chunks_exact(channels))
                    .zip(reference.chunks_exact(3))
                    .zip(mask)
                {
                    if alpha == 0 {
                        pixel[..3].copy_from_slice(original);
                    } else if alpha == 255 {
                        pixel[..3].copy_from_slice(&src_px[..3]);
                    } else {
                        let a = u16::from(alpha);
                        for ((dst, &val), &orig) in pixel[..3]
                            .iter_mut()
                            .zip(&src_px[..3])
                            .zip(original)
                        {
                            *dst = ((u16::from(val) * a + u16::from(orig) * (255 - a) + 127) / 255)
                                as u8;
                        }
                    }
                    if channels == 4 {
                        pixel[3] = 255;
                    }
                }
                Ok(())
            })?;
        Ok(out)
    }

    pub(super) fn paste_pixels(&self, mut result: Vec<u8>, channels: usize, cancel: &CancellationToken) -> Result<Vec<u8>> {
        if !matches!(channels, 3 | 4) || result.len() != self.mask.as_raw().len() * channels {
            return Err(protocol_error());
        }
        use rayon::prelude::*;
        let width = self.reference.width() as usize;
        result
            .par_chunks_exact_mut(width * channels)
            .with_min_len(16)
            .zip(self.reference.as_raw().par_chunks_exact(width * 3))
            .zip(self.mask.as_raw().par_chunks_exact(width))
            .try_for_each(|((row, reference), mask)| {
                if cancel.is_cancelled() {
                    return Err(closed());
                }
                // Small strokes leave whole rows untouched. Keep their exact
                // source pixels without blending each channel with zero weight.
                if mask.iter().all(|&alpha| alpha == 0) {
                    if channels == 3 {
                        row.copy_from_slice(reference);
                    } else {
                        for (pixel, original) in row.chunks_exact_mut(4).zip(reference.chunks_exact(3)) {
                            pixel[..3].copy_from_slice(original);
                            pixel[3] = 255;
                        }
                    }
                    return Ok(());
                }
                if mask.iter().all(|&alpha| alpha == 255) {
                    if channels == 4 {
                        for pixel in row.chunks_exact_mut(4) {
                            pixel[3] = 255;
                        }
                    }
                    return Ok(());
                }
                for ((pixel, original), &alpha) in row
                    .chunks_exact_mut(channels)
                    .zip(reference.chunks_exact(3))
                    .zip(mask)
                {
                    if alpha == 0 {
                        pixel[..3].copy_from_slice(original);
                    } else if alpha != 255 {
                        let a = u32::from(alpha);
                        let inv = 255 - a;
                        for (value, &original) in pixel[..3].iter_mut().zip(original) {
                            // Exact division by 255 for all 0..=65152.
                            let t = u32::from(*value) * a + u32::from(original) * inv + 127;
                            *value = ((t + 1 + (t >> 8)) >> 8) as u8;
                        }
                    }
                    if channels == 4 {
                        pixel[3] = 255;
                    }
                }
                Ok(())
            })?;
        Ok(result)
    }
}
