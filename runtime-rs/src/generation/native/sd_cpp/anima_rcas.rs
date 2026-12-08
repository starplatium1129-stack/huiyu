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

pub(super) fn sharpen(
    pixels: &[u8],
    width: usize,
    height: usize,
    channels: usize,
    strength: f32,
    cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    let mut output = pixels.to_vec();
    let get_rgb = |x, y| {
        let offset: usize = (y * width + x) * channels;
        std::array::from_fn::<_, 3, _>(|i| pixels[offset + i] as f32 / 255.0)
    };
    #[cfg(windows)]
    use rayon::prelude::*;
    #[cfg(windows)]
    let rows = output
        .par_chunks_exact_mut(width * channels)
        .with_min_len(16);
    #[cfg(not(windows))]
    let rows = output.chunks_exact_mut(width * channels);
    rows.enumerate().try_for_each(|(y, row)| {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        let north = if y == 0 { 1 } else { y - 1 };
        let south = if y + 1 == height { y - 1 } else { y + 1 };
        for x in 0..width {
            let west = if x == 0 { 1 } else { x - 1 };
            let east = if x + 1 == width { x - 1 } else { x + 1 };
            let center = get_rgb(x, y);
            let n = get_rgb(x, north);
            let s = get_rgb(x, south);
            let e = get_rgb(east, y);
            let w = get_rgb(west, y);
            let lobe = (0..3)
                .map(|i| {
                    let min = center[i].min(n[i]).min(s[i]).min(e[i]).min(w[i]);
                    let max = center[i].max(n[i]).max(s[i]).max(e[i]).max(w[i]);
                    let dark_limit = -min / (4.0 * max + 1e-6);
                    let light_limit = -(1.0 - max) / (4.0 * (1.0 - min) + 1e-6);
                    dark_limit.max(light_limit)
                })
                .fold(0.0_f32, f32::min);
            let lobe = (lobe * strength).clamp(-0.1875, 0.0);
            let normalize = (1.0 + 4.0 * lobe).recip();
            let offset = x * channels;
            for i in 0..3 {
                let value = (center[i] + ((n[i] + s[i]) + e[i] + w[i]) * lobe) * normalize;
                row[offset + i] = (value.clamp(0.0, 1.0) * 255.0).round() as u8;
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
