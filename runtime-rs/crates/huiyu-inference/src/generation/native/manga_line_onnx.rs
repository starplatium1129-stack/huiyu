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
    use rayon::prelude::*;
    if &**shape != [1, 1, padded_height as i64, padded_width as i64]
        || values
            .par_chunks(65536)
            .any(|chunk| chunk.iter().any(|value| !value.is_finite()))
    {
        return Err(invalid());
    }
    // Keep the model's existing u8 line semantics with the worker's pen polarity.
    let w = image.width() as usize;
    let h = image.height() as usize;
    let mut out = vec![0.0f32; w * h];
    out.par_chunks_exact_mut(w)
        .zip(values.par_chunks_exact(padded_width).take(h))
        .for_each(|(dst, src)| {
            for (d, &value) in dst.iter_mut().zip(&src[..w]) {
                *d = 1.0 - value.clamp(0.0, 255.0).trunc() / 255.0;
            }
        });
    Ok(out)
}

fn preprocess(image: &RgbImage) -> (usize, usize, Vec<f32>) {
    use rayon::prelude::*;
    let w = image.width() as usize;
    let h = image.height() as usize;
    let width = image.width().next_multiple_of(16) as usize;
    let height = image.height().next_multiple_of(16) as usize;
    let raw = image.as_raw();
    let mut data = vec![0.0f32; width * height];
    data.par_chunks_exact_mut(width)
        .enumerate()
        .for_each(|(y, dst)| {
            if y < h {
                let src = &raw[y * w * 3..(y + 1) * w * 3];
                for (out, px) in dst[..w].iter_mut().zip(src.chunks_exact(3)) {
                    *out = 0.299 * f32::from(px[0])
                        + 0.587 * f32::from(px[1])
                        + 0.114 * f32::from(px[2]);
                }
                dst[w..].fill(255.0);
            } else {
                dst.fill(255.0);
            }
        });
    (width, height, data)
}

#[cfg(test)]
mod bench_ort_manga_line {
    use super::*;
    use std::time::Instant;

    #[tokio::test]
    #[ignore]
    async fn bench_rust_manga_line_1to1() {
        let root = Path::new(r"E:\code\2\lora\AI\inference\models");
        let img_path = Path::new(
            r"E:\code\2\lora\AI-CG-Studio\runtime\outputs\anima\native-5f411f800f34411285c174d8eca9ae47.png",
        );
        let blood_png = Path::new(
            r"C:\Users\Administrator\.gemini\antigravity\brain\b3c97891-3fc9-45e5-a3ef-ad197f25da41\scratch\blood_manga_line_out.png",
        );
        let cancel = CancellationToken::new();
        let rgb = image::open(img_path).expect("open input").to_rgb8();

        let t_load = Instant::now();
        let mut aux = Auxiliary::load(root, graph(), &cancel).expect("load manga line");
        let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;
        let mut pen = infer(&mut aux, &rgb, &cancel).expect("warmup");
        let mut samples = Vec::with_capacity(3);
        for _ in 0..3 {
            let t0 = Instant::now();
            pen = infer(&mut aux, &rgb, &cancel).expect("warm run");
            samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        samples.sort_by(f64::total_cmp);

        let blood_rgb = image::open(blood_png).expect("open blood line png").to_rgb8();
        assert_eq!(blood_rgb.dimensions(), rgb.dimensions());
        let mut max_diff: i32 = 0;
        for (i, &p) in pen.iter().enumerate() {
            let rust_u8 = ((1.0 - p) * 255.0).round().clamp(0.0, 255.0) as i32;
            let blood_u8 = blood_rgb.as_raw()[i * 3] as i32;
            let d = (rust_u8 - blood_u8).abs();
            if d > max_diff {
                max_diff = d;
            }
        }
        println!(
            "RUST_ORT_MANGALINE ep={} load_ms={:.3} warm_ms={:.3} rust_vs_blood_max_diff={} pixels={}",
            aux.device,
            load_ms,
            samples[1],
            max_diff,
            pen.len()
        );
    }
}
