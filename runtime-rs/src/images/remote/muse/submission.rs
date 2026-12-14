use super::*;

const MOSS_PREVIEW_SETTINGS: [&str; 4] = ["steps", "cfg", "mossAcceleration", "mossSpectrumFlexWindow"];

#[path = "cast/request.rs"]
mod request;
use request::{check_uploaded_name, set_option};

#[derive(Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SceneSelection {
    pub(super) kind: Option<String>,
    pub(super) id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) outfit_id: Option<String>,
    pub(super) model_id: Option<String>,
    pub(super) seed: Option<u64>,
    pub(super) variants: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) negative: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) width: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) height: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) upscale: Option<Upscale>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) tea_cache: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) tea_cache_thresh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) moss_sampler: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) moss_acceleration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) moss_spectrum_flex_window: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) steps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cfg: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) sampler: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) scheduler: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) character: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) lora_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) lora_strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) style_lora_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) style_lora_strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) style_loras: Option<Vec<krea_styles::Style>>,
    // Multi-character cast composition (1–5 studio, popular or original characters)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cast: Option<Vec<cast::CastMemberInput>>,
    #[serde(skip_serializing_if = "Option::is_none", alias = "castFormation")]
    pub(super) formation: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        alias = "sceneInteraction",
        alias = "relations",
        alias = "relation"
    )]
    pub(super) interaction: Option<cast::InteractionInput>,
    // Keep extracted reference material separate from the author's prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reference_caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reference_tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reference_layout: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reference_identity_terms: Option<Vec<String>>,
    // Image-to-image / inpaint / reference / composition parameters
    #[serde(skip_serializing_if = "Option::is_none", alias = "imageId")]
    pub(super) init_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reference_images: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) denoising_strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) mask_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) mask_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) mask_threshold: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) grow_mask_by: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) sketch_control: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) regions: Option<Vec<Value>>,
    // MOSS structured layout (accepts assistLayout, normalized 0..1, abs/xyxy, or abs_centralized/yxyx)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) layout: Option<Value>,
    // MangaScreen parameters (when modelId == "manga-screen" or kind == "manga")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) operation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) pen_lines: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) pen_lines_polarity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) pen_lines_fit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) auto_lines: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) levels: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) finish: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) panel: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) rewrite: Option<Value>,
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Upscale {
    Off,
    UltraSharp,
    Remacri,
}

pub(super) fn resolve_image_model(model: &str) -> Result<(&'static Value, &'static str)> {
    let adapter = generation::native::adapters::model(model)
        .filter(|spec| spec["media"] == "image" && spec["packedManga"] != true);
    let spec = match adapter {
        Some(spec) => spec,
        None => catalog::model(model)?,
    };
    let family = match spec["family"].as_str() {
        Some(family @ ("anima" | "krea2" | "qwen-image" | "moss-image" | "keyframe")) => family,
        _ => return Err(ApiError::invalid("请选择已配置的原生图像模型")),
    };
    Ok((spec, family))
}

pub(super) fn parse_size(raw: &str) -> Option<(u64, u64)> {
    let (width, height) = raw.split_once(['x', '×'])?;
    size_pair((width.trim(), height.trim()))
}

fn size_pair((width, height): (&str, &str)) -> Option<(u64, u64)> {
    width.parse().ok().zip(height.parse().ok())
}

pub(super) fn prompt_payload(model: &str, prompt: String, width: u64, height: u64) -> Value {
    json!({"modelId": model, "prompt": prompt, "width": width, "height": height})
}

pub(super) fn closest_size(spec: &Value, desired: Option<(u64, u64)>) -> Option<(u64, u64)> {
    let mut sizes = text::strings(&spec["sizes"]).filter_map(parse_size);
    let Some((w, h)) = desired.filter(|&(w, h)| w > 0 && h > 0) else {
        return sizes.next();
    };
    let ratio = w as f64 / h as f64;
    let distance = |(width, height): (u64, u64)| (width as f64 / height as f64 - ratio).abs();
    sizes.min_by(|&a, &b| distance(a).total_cmp(&distance(b)))
}

pub(super) fn dimensions(width: Option<u64>, height: Option<u64>) -> Result<Option<(u64, u64)>> {
    match (width, height) {
        (Some(width), Some(height)) => Ok(Some((width, height))),
        (None, None) => Ok(None),
        _ => Err(ApiError::invalid("width 和 height 必须一起指定")),
    }
}

pub(super) fn prepare_batch(
    config: &crate::config::Config,
    loras: PathBuf,
    scenes: Vec<SceneSelection>,
    model: Option<&str>,
) -> Result<Vec<PreparedScene>> {
    let mut library = None;
    scenes
        .into_iter()
        .map(|scene| {
            if scene.has_cast() {
                return cast::prepare(config, scene, model);
            }
            if scene.is_custom() {
                return custom(scene, model, &loras);
            }
            let recipes = match &library {
                Some(recipes) => recipes,
                None => library.insert(RecipeLibrary::new(config, loras.clone())?),
            };
            recipes.prepare(scene, model)
        })
        .collect()
}

pub(super) const ADAPTER_MAX_SEED: u64 = 2_147_483_647;

pub(super) fn max_seed_for(model_id: &str, family: &str) -> u64 {
    if matches!(family, "anima" | "krea2")
        && generation::native::adapters::model(model_id).is_none()
    {
        MAX_SEED
    } else {
        ADAPTER_MAX_SEED
    }
}

pub(super) fn limits(input: &SceneSelection, model_id: &str, family: &str) -> Result<(u64, u8)> {
    let max_seed = max_seed_for(model_id, family);
    if input.seed.is_some_and(|seed| seed > max_seed) {
        return Err(ApiError::invalid(format!("种子须为 0–{max_seed} 的整数")));
    }
    let variants = input.variants.unwrap_or(1);
    if !(1..=MAX_VARIANTS).contains(&variants) {
        return Err(ApiError::invalid("每项可请求 1–8 张变体"));
    }
    Ok((max_seed, variants))
}

pub(super) fn prepare_payload(payload: &mut Value, family: &str) -> Result<()> {
    if family == "moss-image"
        && payload["mossSampler"] != "er-sde"
        && payload.get("mossAcceleration").is_none_or(Value::is_null)
        && generation::native::adapters::model(payload["modelId"].as_str().unwrap_or(""))
            .is_some_and(|spec| {
                spec["mossAcceleration"]
                    .as_array()
                    .is_some_and(|modes| modes.iter().any(|mode| mode == "spectrum"))
            })
    {
        payload["mossAcceleration"] = json!("spectrum");
    }
    let validated = validate_payload(payload, family)?;
    if family == "moss-image" && payload["mossSampler"] == "er-sde" {
        // Freeze the resolved preview settings with the queued job.
        for key in MOSS_PREVIEW_SETTINGS {
            payload[key] = validated[key].clone();
        }
    }
    Ok(())
}

pub(super) fn validate_payload(payload: &Value, family: &str) -> Result<Value> {
    if family == "manga-screen" {
        return manga::validate(payload);
    }
    if generation::native::adapters::model(payload["modelId"].as_str().unwrap_or("")).is_some() {
        native_adapters::validate(payload, family)
    } else {
        let validated = validate(payload, family)?;
        if family == "anima" { native::normalize(payload, validated) } else { Ok(validated) }
    }
}

fn prepare_manga(input: SceneSelection) -> Result<PreparedScene> {
    if input.id.is_some()
        || input.outfit_id.is_some()
        || input.kind.as_deref().is_some_and(|kind| !matches!(kind, "manga" | "prompt"))
    {
        return Err(ApiError::invalid("漫画化任务不能与目录 ID 混用，kind 可省略或设为 manga"));
    }
    if input.prompt.is_some()
        || input.negative.is_some()
        || input.width.is_some()
        || input.height.is_some()
        || input.steps.is_some()
        || input.cfg.is_some()
        || input.seed.is_some()
        || input.upscale.is_some()
        || input.has_tea_cache()
        || input.has_moss_options()
        || input.has_character_lora()
        || input.has_styles()
        || input.layout.is_some()
        || input.reference_images.is_some()
        || input.has_anima_edit_fields()
        || input.cast.is_some()
        || input.formation.is_some()
        || input.interaction.is_some()
    {
        return Err(ApiError::invalid(
            "manga-screen 仅接受 initImage、operation、penLines、penLinesPolarity、penLinesFit、autoLines、levels、finish、panel 和 rewrite",
        ));
    }
    if input.variants.unwrap_or(1) != 1 {
        return Err(ApiError::invalid("manga-screen 每次仅支持 1 张输出（variants=1）"));
    }
    let init = input
        .init_image
        .as_deref()
        .ok_or_else(|| ApiError::invalid("manga-screen 需要已上传的 initImage"))?;
    check_uploaded_name(init, "initImage")?;
    let mut payload = json!({ "initImage": init });
    set_option(&mut payload, "operation", input.operation.as_deref());
    if let Some(pen) = &input.pen_lines {
        check_uploaded_name(pen, "penLines")?;
        payload["penLines"] = json!(pen);
    }
    set_option(&mut payload, "penLinesPolarity", input.pen_lines_polarity.as_deref());
    set_option(&mut payload, "penLinesFit", input.pen_lines_fit.as_deref());
    set_option(&mut payload, "autoLines", input.auto_lines);
    set_option(&mut payload, "levels", input.levels.as_ref());
    set_option(&mut payload, "finish", input.finish.as_ref());
    set_option(&mut payload, "panel", input.panel.as_ref());
    set_option(&mut payload, "rewrite", input.rewrite.as_ref());
    manga::validate(&payload)?;
    Ok(PreparedScene {
        cast_fusion: None,
        kind: "manga".into(),
        id: input.operation.unwrap_or_else(|| "lite".into()),
        family: "manga-screen",
        model_id: "manga-screen".into(),
        payload,
        seed: Some(0),
        max_seed: 2_147_483_647,
        variants: 1,
    })
}

fn custom(input: SceneSelection, fallback: Option<&str>, loras: &std::path::Path) -> Result<PreparedScene> {
    let model = input.model_id.as_deref().or(fallback).unwrap_or(ANIMA);
    if model == "manga-screen" || input.kind.as_deref() == Some("manga") {
        if model != "manga-screen" && input.model_id.is_some() {
            return Err(ApiError::invalid("kind=manga 时 modelId 须为 manga-screen 或省略"));
        }
        return prepare_manga(input);
    }
    if input.has_manga_fields() {
        return Err(ApiError::invalid(
            "漫画处理参数（operation/penLines/levels/finish/panel/rewrite/autoLines）仅适用于 modelId=manga-screen",
        ));
    }
    if input.id.is_some()
        || input.outfit_id.is_some()
        || input.kind.as_deref().is_some_and(|kind| kind != "prompt")
    {
        return Err(ApiError::invalid("自定义 prompt/layout 和目录 ID 请分成独立提交项"));
    }
    let (spec, family) = resolve_image_model(model)?;
    input.check_layout_family(family)?;
    let (max_seed, variants) = limits(&input, model, family)?;
    let (width, height) =
        input.prompt_size(family, || spec["sizes"][0].as_str()?.split_once('x').and_then(size_pair))?;
    let resolved_prompt = if family == "moss-image" {
        layout::compile_custom_prompt(input.prompt.as_deref(), input.layout.as_ref(), width, height)?
    } else {
        input
            .prompt
            .as_deref()
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| ApiError::invalid("请输入非空的 prompt"))?
            .to_owned()
    };
    let mut payload = prompt_payload(model, resolved_prompt, width, height);
    input.apply_options(&mut payload, family)?;
    input.apply_sampling(&mut payload, input.negative.as_deref());
    if input.has_character_lora() {
        if family != "anima" {
            return Err(ApiError::invalid("角色 LoRA 参数仅适用于 Anima"));
        }
        let character =
            input.character.as_deref().map(|name| cast::studio::localized_id(name).unwrap_or(name));
        let lora = input
            .lora_id
            .as_deref()
            .or_else(|| character.and_then(|id| catalog::CATALOG["CHARACTERS"][id]["loraId"].as_str()))
            .ok_or_else(|| ApiError::invalid("未找到角色默认 LoRA，请指定 loraId 或省略角色 LoRA 参数"))?;
        let binding = catalog::lora(lora).ok_or_else(|| ApiError::invalid("未知的 Anima LoRA ID"))?;
        let character = character
            .or_else(|| {
                binding["characters"]
                    .as_array()
                    .and_then(|entries| if entries.len() == 1 { entries[0].as_str() } else { None })
            })
            .or_else(|| {
                binding["character"]
                    .as_str()
                    .filter(|id| catalog::CATALOG["CHARACTERS"][id]["loraId"] == lora)
            })
            .ok_or_else(|| ApiError::invalid("此 LoRA 包含多个角色，请同时传 character"))?;
        if !binding["file"]
            .as_str()
            .and_then(|file| generation::native::resources::file(loras, file, false))
            .is_some()
        {
            return Err(ApiError::new(
                409,
                "LORA_NOT_INSTALLED",
                "所选角色 LoRA 尚未装好，请在绘遇安装，或省略角色 LoRA 参数",
            ));
        }
        let strength = input.lora_strength.unwrap_or_else(|| {
            0.85_f64.clamp(
                binding["minStrength"].as_f64().unwrap_or(0.),
                binding["maxStrength"].as_f64().unwrap_or(1.),
            )
        });
        payload["character"] = json!(character);
        payload["loraId"] = json!(lora);
        payload["loraStrength"] = json!(strength);
    }
    // The normal family validator stays authoritative for prompts, dimensions,
    // options and known model/LoRA combinations.
    prepare_payload(&mut payload, family)?;
    Ok(PreparedScene {
        cast_fusion: None,
        kind: "prompt".into(),
        id: "prompt".into(),
        family,
        model_id: model.to_owned(),
        payload,
        seed: input.seed,
        max_seed,
        variants,
    })
}
