//! Anima's five-point RCAS finishing pass for decoded sd.cpp images.
//! Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
//! See tools/inference/RCAS_LICENSE.txt for the MIT notice and provenance.

use super::super::closed;
use super::media::{anima_png_reader, transform_anima_png};
use crate::error::Result;
use std::sync::LazyLock;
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

// The unscaled limit depends only on the extrema of five 8-bit samples.
// Use the same FP32 formula as the pinned C++ server, once per possible pair.
static LOBE_LIMIT: LazyLock<[f32; 256 * 256]> = LazyLock::new(|| {
    let mut limits = [0.0; 256 * 256];
    for high in 0..256 {
        for low in 0..=high {
            let low_value = RGB_UNIT[low];
            let high_value = RGB_UNIT[high];
            let dark_limit = -low_value / (4.0 * high_value + 1e-6);
            let light_limit = -(1.0 - high_value) / (4.0 * (1.0 - low_value) + 1e-6);
            limits[high * 256 + low] = dark_limit.max(light_limit);
        }
    }
    limits
});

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
    #[cfg(windows)]
    if let Some(output) =
        super::super::postprocess::sharpen(pixels, width, height, channels, strength)
    {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        return Ok(output);
    }
    // Every RGB byte is overwritten below; avoid copying the entire source image first.
    let mut output = vec![0u8; pixels.len()];
    let limits = &*LOBE_LIMIT;
    let stride = width * channels;
    #[cfg(windows)]
    use rayon::prelude::*;
    #[cfg(windows)]
    let rows = output.par_chunks_exact_mut(stride).with_min_len(16);
    #[cfg(not(windows))]
    let rows = output.chunks_exact_mut(stride);
    rows.enumerate().try_for_each(|(y, row)| {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        let north = if y == 0 { 1 } else { y - 1 };
        let south = if y + 1 == height { y - 1 } else { y + 1 };
        let center_row = &pixels[y * stride..(y + 1) * stride];
        let north_row = &pixels[north * stride..(north + 1) * stride];
        let south_row = &pixels[south * stride..(south + 1) * stride];
        let get_rgb = |source: &[u8], x| {
            let offset = x * channels;
            <[u8; 3]>::try_from(&source[offset..offset + 3]).expect("RGB pixel")
        };
        for x in 0..width {
            let west = if x == 0 { 1 } else { x - 1 };
            let east = if x + 1 == width { x - 1 } else { x + 1 };
            let center = get_rgb(center_row, x);
            let n = get_rgb(north_row, x);
            let s = get_rgb(south_row, x);
            let e = get_rgb(center_row, east);
            let w = get_rgb(center_row, west);
            let lobe = (0..3)
                .map(|i| {
                    let low = center[i].min(n[i]).min(s[i]).min(e[i]).min(w[i]);
                    let high = center[i].max(n[i]).max(s[i]).max(e[i]).max(w[i]);
                    limits[usize::from(high) * 256 + usize::from(low)]
                })
                .fold(0.0_f32, f32::min);
            let lobe = (lobe * strength).clamp(-0.1875, 0.0);
            let normalize = (1.0 + 4.0 * lobe).recip();
            let offset = x * channels;
            for i in 0..3 {
                let unit = |value: u8| RGB_UNIT[usize::from(value)];
                let neighbors = ((unit(n[i]) + unit(s[i])) + unit(e[i])) + unit(w[i]);
                let value = (unit(center[i]) + neighbors * lobe) * normalize;
                let scaled = value.clamp(0.0, 1.0) * 255.0;
                // For 0..=255, preserve ties-up without rounding the sum x + 0.5.
                let truncated = scaled as u8;
                row[offset + i] = truncated + u8::from(scaled - f32::from(truncated) >= 0.5);
            }
            if channels == 4 {
                row[offset + 3] = center_row[offset + 3];
            }
        }
        Ok(())
    })?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn anima_quality_rcas_sharpens_edges_and_keeps_png_text_and_alpha() {
        let mut source = [128_u8; 36];
        source[16..19].fill(160);
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 3, 3);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .add_itxt_chunk("dgl".into(), "original recipe".into())
            .unwrap();
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&source).unwrap();
        writer.finish().unwrap();

        let cancel = CancellationToken::new();
        let result = sharpen_png(&png, (3, 3), STRENGTH, &cancel).unwrap();
        assert_eq!(
            finish(png.clone(), (3, 3), STRENGTH, false, &cancel).unwrap(),
            result
        );
        let mild = finish(png, (3, 3), HIRES_STRENGTH, false, &cancel).unwrap();
        let mut mild_reader = png::Decoder::new(Cursor::new(mild)).read_info().unwrap();
        let mut mild_pixels = [0; 36];
        mild_reader.next_frame(&mut mild_pixels).unwrap();
        assert!((161..201).contains(&mild_pixels[16]));
        assert_eq!(
            finish(result.clone(), (3, 3), STRENGTH, true, &cancel).unwrap(),
            result
        );
        assert!(finish(result.clone(), (2, 3), STRENGTH, true, &cancel).is_err());
        let mut reader = png::Decoder::new(Cursor::new(result)).read_info().unwrap();
        let mut decoded = [0; 36];
        reader.next_frame(&mut decoded).unwrap();
        reader.finish().unwrap();
        assert_eq!(&decoded[16..20], &[201, 201, 201, 128]);
        assert_eq!(&decoded[..4], &[128; 4]);
        assert!(decoded.chunks_exact(4).all(|pixel| pixel[3] == 128));
        assert_eq!(
            reader.info().utf8_text[0].get_text().unwrap(),
            "original recipe"
        );
    }
}
