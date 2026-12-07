use crate::{
    error::{ApiError, Result},
    onnx_runtime::{self, PinnedFile},
};
use image::{DynamicImage, ImageFormat, imageops::FilterType};
use ort::{session::Session, value::Tensor};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

const SIDE: u32 = 1008;
const CLASSES: usize = 30_877;
pub(super) const MODEL_ID: &str = "pixai-tagger-v1.0";
const CATEGORIES: [&str; 6] = [
    "general",
    "character",
    "copyright",
    "style",
    "meta",
    "rating",
];

#[derive(Deserialize)]
pub(crate) struct Manifest {
    pub repo: String,
    pub revision: String,
    pub files: Vec<PinnedFile>,
}

pub(crate) fn manifest() -> &'static Manifest {
    #[derive(Deserialize)]
    struct Document {
        onnx: Manifest,
    }
    static MANIFEST: LazyLock<Document> = LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../../tools/interrogate/pixai-manifest.json"
        ))
        .expect("bundled PixAI manifest")
    });
    &MANIFEST.onnx
}

#[derive(Clone)]
pub(super) struct Settings {
    pub models_root: PathBuf,
    pub model_dir: PathBuf,
}

impl Settings {
    pub fn for_workspace(workspace: &Path) -> Self {
        Self {
            models_root: workspace.join("inference/models"),
            model_dir: workspace.join("PixAI/onnx"),
        }
    }

    pub fn model_present(&self) -> bool {
        model_present(&self.model_dir)
    }
}

pub(crate) fn model_present(model_dir: &Path) -> bool {
    manifest().files.iter().all(|file| file.present(model_dir))
}

#[derive(Deserialize)]
struct Tags {
    num_classes: usize,
    categories: Vec<Category>,
}

#[derive(Deserialize)]
struct Category {
    name: String,
    offset: usize,
    count: usize,
    tags: Vec<String>,
}

fn invalid() -> ApiError {
    ApiError::new(
        502,
        "PIXAI_INFERENCE_FAILED",
        "PixAI ONNX 返回的标签或结果无效",
    )
}

impl Tags {
    fn check(&self) -> Result<()> {
        let mut offset = 0;
        if self.categories.len() != CATEGORIES.len() {
            return Err(invalid());
        }
        for (category, name) in self.categories.iter().zip(CATEGORIES) {
            if category.name != name
                || category.offset != offset
                || category.count != category.tags.len()
            {
                return Err(invalid());
            }
            offset += category.count;
        }
        if offset != self.num_classes {
            return Err(invalid());
        }
        Ok(())
    }

    fn result(&self, logits: &[f32], threshold: f64, meta: Value) -> Result<Value> {
        if logits.len() != self.num_classes || logits.iter().any(|value| !value.is_finite()) {
            return Err(invalid());
        }
        let score = |logit: f32| 1.0 / (1.0 + (-logit).exp());
        let ranked = |index: usize, limit: f64| {
            let category = &self.categories[index];
            let mut matches: Vec<_> = category
                .tags
                .iter()
                .zip(&logits[category.offset..category.offset + category.count])
                .map(|(tag, logit)| (tag, score(*logit)))
                .filter(|(_, score)| f64::from(*score) > limit)
                .collect();
            matches.sort_by(|left, right| right.1.total_cmp(&left.1));
            matches.truncate(100);
            matches
        };
        let names = |index, limit| {
            ranked(index, limit)
                .into_iter()
                .map(|(tag, _)| tag)
                .collect::<Vec<_>>()
        };
        let general = ranked(0, threshold);
        let rating = &self.categories[5];
        let mut ratings = Map::new();
        for (tag, logit) in rating.tags.iter().zip(&logits[rating.offset..]) {
            let name = match tag.as_str() {
                "rating:g" => "general",
                "rating:s" => "sensitive",
                "rating:q" => "questionable",
                "rating:e" => "explicit",
                _ => return Err(invalid()),
            };
            ratings.insert(name.into(), json!(score(*logit)));
        }
        if ratings.len() != 4 {
            return Err(invalid());
        }
        Ok(json!({
            "ok":true, "engine":"pixai", "model":MODEL_ID,
            "tags":general.iter().map(|(tag, _)| tag).collect::<Vec<_>>(),
            "scores":general.into_iter().map(|(tag, score)| (tag.clone(), json!(score))).collect::<Map<_,_>>(),
            "characterTags":names(1, 0.27), "copyrightTags":names(2, 0.24),
            "styleTags":names(3, 0.15), "rating":ratings, "meta":meta,
        }))
    }
}

pub(super) struct Resident {
    session: Session,
    tags: Tags,
    pub device: &'static str,
    pub idle: CancellationToken,
}

impl Resident {
    pub fn load(settings: &Settings, cancel: &CancellationToken) -> Result<Self> {
        let mut tags = None;
        let mut verified = Vec::new();
        for file in &manifest().files {
            let lease = file.verify(&settings.model_dir, cancel)?;
            if file.path == "tags.json" {
                tags = Some(serde_json::from_reader::<_, Tags>(&lease.file)?);
            }
            verified.push(lease);
        }
        let tags = tags.ok_or_else(invalid)?;
        tags.check()?;
        if tags.num_classes != CLASSES {
            return Err(invalid());
        }
        onnx_runtime::stopped(cancel)?;
        let graph = manifest()
            .files
            .iter()
            .find(|file| file.path == "model.onnx")
            .expect("bundled PixAI graph");
        let (session, device) = onnx_runtime::create_session(
            &settings.models_root,
            &settings.model_dir.join("model.onnx"),
            &graph.sha256,
            onnx_runtime::ExecutionPreference::WebGpuThenCpu,
            cancel,
        )?;
        onnx_runtime::stopped(cancel)?;
        Ok(Self {
            session,
            tags,
            device,
            idle: CancellationToken::new(),
        })
    }

    pub fn infer(
        &mut self,
        image: &[u8],
        threshold: f64,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let start = Instant::now();
        let (image_decoded, format) = onnx_runtime::decode_image(image, 8192, 32_000_000, true)?;
        let pixels = letterbox(&image_decoded);
        let input = Tensor::from_array(([1, 3, SIDE as usize, SIDE as usize], pixels))
            .map_err(onnx_runtime::ort_error)?;
        let (options, _done) = onnx_runtime::run_options(cancel)?;
        let output = self.session.run_with_options(ort::inputs![input], &options);
        onnx_runtime::stopped(cancel)?;
        let output = output.map_err(onnx_runtime::ort_error)?;
        if output.len() != 1 {
            return Err(invalid());
        }
        let (shape, logits) = output[0]
            .try_extract_tensor::<f32>()
            .map_err(onnx_runtime::ort_error)?;
        if &**shape != [1, CLASSES as i64] {
            return Err(invalid());
        }
        let source = match format {
            ImageFormat::Png => "PNG",
            ImageFormat::Jpeg => "JPEG",
            ImageFormat::WebP => "WEBP",
            ImageFormat::Gif => "GIF",
            _ => return Err(invalid()),
        };
        self.tags.result(logits, threshold, json!({
            "device":self.device, "runtime":"onnx", "modelRevision":manifest().revision,
            "width":image_decoded.width(), "height":image_decoded.height(),
            "imageBytes":image.len(), "sourceFormat":source, "inferenceSeconds":start.elapsed().as_secs_f64(),
            "peakAllocatedBytes":0, "peakReservedBytes":0, "characterThreshold":0.27,
        }))
    }
}

fn letterbox(image: &DynamicImage) -> Vec<f32> {
    let rgb = onnx_runtime::rgb_on_white(image);
    let scale = f64::from(SIDE) / f64::from(rgb.width().max(rgb.height()));
    let length = |side| {
        (scale * f64::from(side))
            .round()
            .clamp(1.0, f64::from(SIDE)) as u32
    };
    let (width, height) = (length(rgb.width()), length(rgb.height()));
    let resized = image::imageops::resize(&rgb, width, height, FilterType::Triangle);
    let side = SIDE as usize;
    let plane = side * side;
    let mut pixels = vec![-1.0; 3 * plane];
    let left = ((SIDE - width) / 2) as usize;
    let top = ((SIDE - height) / 2) as usize;
    for (x, y, pixel) in resized.enumerate_pixels() {
        let index = (y as usize + top) * side + x as usize + left;
        for (channel, value) in pixel.0.into_iter().enumerate() {
            pixels[channel * plane + index] = (f32::from(value) / 255.0 - 0.5) / 0.5;
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letterboxes_after_compositing_alpha_on_white() {
        let image = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            2,
            1,
            image::Rgba([0, 0, 0, 0]),
        ));
        let pixels = letterbox(&image);
        let side = SIDE as usize;
        assert_eq!(pixels.len(), 3 * side * side);
        assert_eq!(pixels[0], -1.0);
        assert_eq!(pixels[251 * side], -1.0);
        assert_eq!(pixels[252 * side], 1.0);
        assert_eq!(pixels[755 * side + 1007], 1.0);
        assert_eq!(pixels[756 * side], -1.0);
    }

    #[test]
    fn resolves_categories_with_strict_thresholds_and_ratings() {
        let tags = Tags {
            num_classes: 11,
            categories: CATEGORIES
                .into_iter()
                .zip([
                    vec!["one", "two", "equal"],
                    vec!["character"],
                    vec!["copyright"],
                    vec!["style"],
                    vec!["unused"],
                    vec!["rating:s", "rating:g", "rating:q", "rating:e"],
                ])
                .scan(0, |offset, (name, tags)| {
                    let category = Category {
                        name: name.into(),
                        offset: *offset,
                        count: tags.len(),
                        tags: tags.into_iter().map(str::to_owned).collect(),
                    };
                    *offset += category.count;
                    Some(category)
                })
                .collect(),
        };
        tags.check().unwrap();
        let result = tags
            .result(
                &[1.0, 2.0, 0.0, -0.9, -1.3, -1.7, 9.0, 0.0, 1.0, -1.0, -2.0],
                0.5,
                Value::Null,
            )
            .unwrap();
        assert_eq!(result["tags"], json!(["two", "one"]));
        assert_eq!(result["characterTags"], json!(["character"]));
        assert_eq!(result["copyrightTags"], json!([]));
        assert_eq!(result["styleTags"], json!(["style"]));
        assert_eq!(result["rating"]["sensitive"], 0.5);
        assert_eq!(result["rating"].as_object().unwrap().len(), 4);
    }

    #[test]
    fn native_tag_limit_and_ties_keep_the_original_tag_order() {
        let mut offset = 0;
        let categories = CATEGORIES
            .into_iter()
            .map(|name| {
                let tags = match name {
                    "general" => (0..102).map(|i| format!("tag{i}")).collect::<Vec<_>>(),
                    "rating" => ["rating:g", "rating:s", "rating:q", "rating:e"]
                        .map(str::to_owned)
                        .to_vec(),
                    _ => Vec::new(),
                };
                let category = Category {
                    name: name.into(),
                    offset,
                    count: tags.len(),
                    tags,
                };
                offset += category.count;
                category
            })
            .collect();
        let tags = Tags {
            num_classes: offset,
            categories,
        };
        tags.check().unwrap();
        let result = tags.result(&vec![1.0; offset], 0.17, Value::Null).unwrap();
        assert_eq!(result["engine"], "pixai");
        assert_eq!(result["model"], MODEL_ID);
        assert_eq!(result["tags"].as_array().unwrap().len(), 100);
        assert_eq!(result["tags"][0], "tag0");
        assert_eq!(result["tags"][99], "tag99");
        assert_eq!(result["scores"].as_object().unwrap().len(), 100);
    }
}
