//! In-process frame operator boundary. Callers keep GPU providers optional;
//! the same checked RGB(A) frame contract works with the CPU implementation.

use huiyu_core::error::{ApiError, Result};
use image::{
    ExtendedColorType, ImageEncoder,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};

pub struct RgbFrame<'a> {
    pub width: u32,
    pub height: u32,
    pub channels: u8,
    pub pixels: &'a [u8],
}

pub trait FrameOperator {
    fn png(&self, frame: RgbFrame<'_>, limit: usize) -> Result<Vec<u8>>;
}

pub struct CpuFrameOperator;

impl FrameOperator for CpuFrameOperator {
    fn png(&self, frame: RgbFrame<'_>, limit: usize) -> Result<Vec<u8>> {
        let invalid = || ApiError::new(422, "INVALID_MODEL_OUTPUT", "Invalid RGB frame");
        let (color, fast_color) = match frame.channels {
            3 => (ExtendedColorType::Rgb8, png::ColorType::Rgb),
            4 => (ExtendedColorType::Rgba8, png::ColorType::Rgba),
            _ => return Err(invalid()),
        };
        if frame.width == 0
            || frame.height == 0
            || u64::from(frame.width) * u64::from(frame.height) > 32 * 1024 * 1024
            || u64::from(frame.width) * u64::from(frame.height) * u64::from(frame.channels)
                != frame.pixels.len() as u64
        {
            return Err(invalid());
        }
        // Fast parallel pass first; fall back to smaller single-thread presets
        // only when the encoded output exceeds the caller's byte budget.
        if let Ok(fast) = huiyu_core::image_png::encode_parallel_png(
            frame.pixels,
            frame.width,
            frame.height,
            fast_color,
            None,
        ) && fast.len() <= limit
        {
            return Ok(fast);
        }
        let mut png = Vec::new();
        for (quality, filter) in [
            (CompressionType::Fast, FilterType::Up),
            (CompressionType::Default, FilterType::Adaptive),
        ] {
            png.clear();
            PngEncoder::new_with_quality(&mut png, quality, filter)
                .write_image(frame.pixels, frame.width, frame.height, color)
                .map_err(|_| invalid())?;
            if png.len() <= limit {
                return Ok(png);
            }
        }
        Err(invalid())
    }
}
