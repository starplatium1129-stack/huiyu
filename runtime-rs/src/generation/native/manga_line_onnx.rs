use crate::{
    error::{ApiError, Result},
    onnx_runtime::{self, PinnedFile},
};
use image::RgbImage;
use ort::value::Tensor;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};
use tokio_util::sync::CancellationToken;

const ID: &str = "manga-line-extraction-onnx";
const GRAPH: &str = "manga-line-extraction/line-fp32.onnx";
pub(super) type Cache = onnx_runtime::resident::Cache<(ort::session::Session, &'static str)>;

fn graph() -> &'static PinnedFile {
    onnx_runtime::auxiliary_model(ID)
        .files
        .iter()
        .find(|file| file.path == GRAPH)
        .expect("bundled MangaLine graph")
}

pub(crate) fn available(models_root: &Path) -> bool {
    onnx_runtime::is_installed(models_root) && graph().present(models_root)
}

pub(crate) fn device(models_root: &Path) -> &'static str {
    if onnx_runtime::installed_runtime_dir(&onnx_runtime::runtime_dir(models_root))
        .is_ok_and(|kind| kind == onnx_runtime::RuntimeKind::WebGpu)
        || onnx_runtime::directml_present()
    {
        "directml/cpu"
    } else {
        "cpu"
    }
}

pub(super) fn extract_pen_map(
    cache: &Arc<Cache>,
    models_root: &Path,
    image: &RgbImage,
    cancel: &CancellationToken,
) -> Result<(Vec<f32>, Value)> {
    let _verified = graph().verify(models_root, cancel)?;
    let (padded_width, padded_height, pixels) = preprocess(image);
    onnx_runtime::stopped(cancel)?;
    if crate::fast_trust::strict() {
        cache.release();
    }
    let (pen, device) = cache.with(
        models_root,
        || {
            onnx_runtime::create_session(
                models_root,
                &models_root.join(GRAPH),
                &graph().sha256,
                onnx_runtime::ExecutionPreference::DirectMlThenCpu,
                cancel,
            )
        },
        |(session, device)| {
            let pen = infer(session, image, padded_width, padded_height, pixels, cancel)?;
            Ok((pen, *device))
        },
    )?;
    onnx_runtime::stopped(cancel)?;
    Ok((
        pen,
        json!({
            "model":"manga-line-extraction","modelSha256":graph().sha256,
                "sourceRevision":onnx_runtime::auxiliary_model(ID).revision,"device":device,
                "resultReused":false,"validation":"处理完成",
        }),
    ))
}

fn infer(
    session: &mut ort::session::Session,
    image: &RgbImage,
    padded_width: usize,
    padded_height: usize,
    pixels: Vec<f32>,
    cancel: &CancellationToken,
) -> Result<Vec<f32>> {
    let input = Tensor::from_array(([1, 1, padded_height, padded_width], pixels))
        .map_err(onnx_runtime::ort_error)?;
    let (options, _done) = onnx_runtime::run_options(cancel)?;
    let result = session.run_with_options(ort::inputs!["image" => input], &options);
    onnx_runtime::stopped(cancel)?;
    let invalid = || {
        ApiError::new(
            502,
            "MANGA_LINE_INFERENCE_FAILED",
            "MangaLine 返回的线稿尺寸或像素无效",
        )
    };
    let result = result.map_err(onnx_runtime::ort_error)?;
    let (shape, values) = result
        .get("line")
        .ok_or_else(invalid)?
        .try_extract_tensor::<f32>()
        .map_err(onnx_runtime::ort_error)?;
    if &**shape != [1, 1, padded_height as i64, padded_width as i64]
        || values.iter().any(|value| !value.is_finite())
    {
        return Err(invalid());
    }
    // Keep the model's existing u8 line semantics with the worker's pen polarity.
    Ok(values
        .chunks_exact(padded_width)
        .take(image.height() as usize)
        .flat_map(|row| row[..image.width() as usize].iter())
        .map(|&value| 1.0 - value.clamp(0.0, 255.0).trunc() / 255.0)
        .collect())
}

fn preprocess(image: &RgbImage) -> (usize, usize, Vec<f32>) {
    let width = image.width().next_multiple_of(16) as usize;
    let height = image.height().next_multiple_of(16) as usize;
    let mut data = vec![255.0; width * height];
    for (x, y, pixel) in image.enumerate_pixels() {
        let [red, green, blue] = pixel.0.map(f32::from);
        data[y as usize * width + x as usize] = 0.299 * red + 0.587 * green + 0.114 * blue;
    }
    (width, height, data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn evicts_resident_on_root_change_or_idle() {
        onnx_runtime::resident::assert_reuse_and_release("directml");
    }

    #[test]
    fn pads_bt601_grayscale_to_sixteen_with_white() {
        let mut image = image::RgbaImage::from_pixel(17, 3, image::Rgba([255, 0, 0, 255]));
        image.put_pixel(0, 0, image::Rgba([0, 0, 0, 0]));
        let rgb = onnx_runtime::rgb_on_white(&image::DynamicImage::ImageRgba8(image));
        let (width, height, data) = preprocess(&rgb);
        assert_eq!((width, height), (32, 16));
        assert!((data[0] - 255.0).abs() < 1e-4);
        assert!((data[1] - 76.245).abs() < 1e-4);
        assert_eq!(data[17], 255.0);
        assert_eq!(data[3 * width], 255.0);
    }
}
