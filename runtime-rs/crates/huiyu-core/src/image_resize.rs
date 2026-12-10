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

struct Span {
    start: usize,
    weights: Vec<f32>,
}

fn sinc(x: f32) -> f32 {
    let angle = std::f32::consts::PI * x;
    if x == 0.0 { 1.0 } else { angle.sin() / angle }
}

fn spans(src: u32, dst: u32, filter: Filter) -> Vec<Span> {
    let ratio = src as f32 / dst as f32;
    let scale = ratio.max(1.0);
    let radius = match filter {
        Filter::Triangle => 1.0,
        Filter::Lanczos3 => 3.0,
    };
    let support = radius * scale;
    (0..dst)
        .map(|index| {
            let center = (index as f32 + 0.5) * ratio;
            let start = ((center - support).floor() as usize).min(src as usize - 1);
            let end = ((center + support).ceil() as usize).clamp(start + 1, src as usize);
            let mut weights: Vec<_> = (start..end)
                .map(|i| {
                    let x = (i as f32 - (center - 0.5)) / scale;
                    if x.abs() >= radius {
                        return 0.0;
                    }
                    match filter {
                        Filter::Triangle => 1.0 - x.abs(),
                        Filter::Lanczos3 => sinc(x) * sinc(x / 3.0),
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
    let (source_width, source_height) = source.dimensions();
    if cancel.is_cancelled() {
        return None;
    }
    let mut output = ImageBuffer::new(width, height);
    if (width, height) == (source_width, source_height) {
        output.as_mut().copy_from_slice(source.as_raw());
        return Some(output);
    }
    if source_width == 0 || source_height == 0 || width == 0 || height == 0 {
        return Some(output);
    }
    let columns = spans(source_width, width, filter);
    let rows = spans(source_height, height, filter);
    let stride = source_width as usize * CHANNELS;
    let pixels = source.as_raw();
    let sample_row = |scratch: &mut Vec<f32>, (out, row): (&mut [u8], &Span)| {
        if cancel.is_cancelled() {
            return None;
        }
        scratch.fill(0.0);
        let lines = pixels[row.start * stride..].chunks_exact(stride);
        for (line, &weight) in lines.zip(&row.weights) {
            for (acc, &channel) in scratch.iter_mut().zip(line) {
                *acc += channel as f32 * weight;
            }
        }
        for (pixel, col) in out.chunks_exact_mut(CHANNELS).zip(&columns) {
            let mut color = [0.0f32; CHANNELS];
            let samples = scratch[col.start * CHANNELS..].chunks_exact(CHANNELS);
            for (sample, &weight) in samples.zip(&col.weights) {
                for c in 0..CHANNELS {
                    color[c] += sample[c] * weight;
                }
            }
            pixel.copy_from_slice(&color.map(|c| c.round() as u8));
        }
        Some(())
    };
    let packed = width as usize * CHANNELS;
    match workers {
        Workers::Serial => {
            let mut scratch = vec![0.0f32; stride];
            for row in output.as_mut().chunks_exact_mut(packed).zip(&rows) {
                sample_row(&mut scratch, row)?;
            }
        }
        Workers::Parallel => output
            .as_mut()
            .par_chunks_exact_mut(packed)
            .with_min_len(16)
            .zip(rows.par_iter())
            .try_for_each_init(|| vec![0.0f32; stride], sample_row)?,
    }
    Some(output)
}
