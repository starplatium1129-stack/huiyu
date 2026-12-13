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
