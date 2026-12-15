//! Use the shared packed-row filter with the native inference cancellation code.
use super::{CancellationToken, Result, RgbImage, abort};
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{GrayImage, RgbaImage};

pub(in super::super) fn resize(
    source: &RgbImage,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Result<RgbImage> {
    image_resize::resize::<3, _>(source, target, Filter::Lanczos3, Workers::Parallel, cancel)
        .ok_or_else(abort)
}

pub(in super::super) fn resize_gray(
    source: &GrayImage,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Result<GrayImage> {
    image_resize::resize::<1, _>(source, target, Filter::Lanczos3, Workers::Parallel, cancel)
        .ok_or_else(abort)
}

pub(in super::super) fn resize_rgba(
    source: &RgbaImage,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Result<RgbaImage> {
    image_resize::resize::<4, _>(source, target, Filter::Lanczos3, Workers::Parallel, cancel)
        .ok_or_else(abort)
}
