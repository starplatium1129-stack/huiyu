use super::aux_onnx::Auxiliary;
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
pub(super) type Cache = onnx_runtime::resident::Cache<Auxiliary>;

fn graph() -> &'static PinnedFile {
    onnx_runtime::auxiliary_model(ID)
        .files
        .iter()
        .find(|file| file.path == GRAPH)
        .expect("bundled MangaLine graph")
}

pub fn available(models_root: &Path) -> bool {
    onnx_runtime::is_installed(models_root) && graph().present(models_root)
}

pub fn device(models_root: &Path) -> &'static str {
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
    onnx_runtime::stopped(cancel)?;
    if crate::fast_trust::strict() {
        cache.release();
    }
    let (pen, device) = cache.with(
        models_root,
        || Auxiliary::load(models_root, graph(), cancel),
        |session| {
            let pen = session.infer(models_root, graph(), cancel, |session| {
                infer(session, image, cancel)
            })?;
            Ok((pen, session.device))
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
    session: &mut Auxiliary,
    image: &RgbImage,
    cancel: &CancellationToken,
) -> Result<Vec<f32>> {
    let (padded_width, padded_height, pixels) = preprocess(image);
    let input = Tensor::from_array(([1, 1, padded_height, padded_width], pixels))
        .map_err(onnx_runtime::ort_error)?;
    let result = session.run(vec![("image", input.into_dyn())], "line", cancel)?;
    let invalid = || {
        ApiError::new(
            502,
            "MANGA_LINE_INFERENCE_FAILED",
            "MangaLine 返回的线稿尺寸或像素无效",
        )
    };
    let (shape, values) = result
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
