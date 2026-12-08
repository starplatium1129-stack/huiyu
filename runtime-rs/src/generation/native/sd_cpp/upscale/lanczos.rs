//! Lanczos3 for reducing the 4x RGB intermediate. Filter vertically into one
//! scratch row per parallel task, then horizontally, in image::imageops order.
use super::{CancellationToken, Result, RgbImage, abort};
use rayon::prelude::*;

struct Span {
    start: usize,
    weights: Vec<f32>,
}

fn sinc(x: f32) -> f32 {
    let angle = std::f32::consts::PI * x;
    if x == 0.0 { 1.0 } else { angle.sin() / angle }
}

fn spans(src: u32, dst: u32) -> Vec<Span> {
    let ratio = src as f32 / dst as f32;
    let scale = ratio.max(1.0);
    let support = 3.0 * scale;
    (0..dst)
        .map(|index| {
            let center = (index as f32 + 0.5) * ratio;
            let start = ((center - support).floor() as usize).min(src as usize - 1);
            let end = ((center + support).ceil() as usize).clamp(start + 1, src as usize);
            let mut weights: Vec<_> = (start..end)
                .map(|i| {
                    let x = (i as f32 - (center - 0.5)) / scale;
                    if x.abs() < 3.0 {
                        sinc(x) * sinc(x / 3.0)
                    } else {
                        0.0
                    }
                })
                .collect();
            let sum = weights.iter().sum::<f32>();
            for weight in &mut weights {
                *weight /= sum;
            }
            Span { start, weights }
        })
        .collect()
}

pub(in super::super) fn resize(
    source: &RgbImage,
    (width, height): (u32, u32),
    cancel: &CancellationToken,
) -> Result<RgbImage> {
    let columns = spans(source.width(), width);
    let rows = spans(source.height(), height);
    let stride = source.width() as usize * 3;
    let mut output = RgbImage::new(width, height);
    output
        .par_chunks_exact_mut(width as usize * 3)
        .with_min_len(16)
        .zip(rows.par_iter())
        .try_for_each_init(
            || vec![0.0f32; stride],
            |scratch, (out, row)| {
                if cancel.is_cancelled() {
                    return Err(abort());
                }
                scratch.fill(0.0);
                let lines = source.as_raw()[row.start * stride..].chunks_exact(stride);
                for (line, &weight) in lines.zip(&row.weights) {
                    for (acc, &channel) in scratch.iter_mut().zip(line) {
                        *acc += channel as f32 * weight;
                    }
                }
                for (pixel, col) in out.chunks_exact_mut(3).zip(&columns) {
                    let mut rgb = [0.0f32; 3];
                    let samples = scratch[col.start * 3..].chunks_exact(3);
                    for (sample, &weight) in samples.zip(&col.weights) {
                        for c in 0..3 {
                            rgb[c] += sample[c] * weight;
                        }
                    }
                    pixel.copy_from_slice(&rgb.map(|c| c.round() as u8));
                }
                Ok(())
            },
        )?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, imageops};

    #[test]
    fn matches_image_lanczos_with_overlaps_edges_and_rounded_targets() {
        let token = CancellationToken::new();
        for (w, h, out_w, out_h) in [
            (1, 1, 1, 1),
            (64, 128, 32, 64),
            (256, 384, 96, 144),
            (836, 1216, 320, 464),
            (1024, 512, 288, 144),
        ] {
            let source = RgbImage::from_fn(w, h, |x, y| {
                Rgb([(x * 19 + y * 47) as u8, (x ^ y) as u8, (x * y * 7) as u8])
            });
            let expected = imageops::resize(&source, out_w, out_h, imageops::FilterType::Lanczos3);
            let actual = resize(&source, (out_w, out_h), &token).unwrap();
            assert!(actual == expected, "{w}x{h} -> {out_w}x{out_h}");
        }
        token.cancel();
        assert!(resize(&RgbImage::new(64, 64), (24, 24), &token).is_err());
    }
}
