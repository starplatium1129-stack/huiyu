//! Native image parameters are distinct from Anima and Comfy sampling recipes.
use super::*;
use generation::native::{adapters, sd_cpp};

/// Architecture is the stable compatibility key. family remains the route
/// selector for old receipts and older manifests.
pub(crate) fn architecture(spec: &Value) -> Option<&str> {
    spec["architecture"].as_str()
}

pub(crate) fn is_anima(spec: &Value) -> bool {
    architecture(spec).is_some_and(|value| matches!(value, "anima-2b" | "anima-2.9b"))
        || spec["family"] == "anima"
}

fn supports_lora(spec: &Value) -> bool {
    // A missing capability is advisory metadata, not a hard incompatibility.
    // Explicit lora=false remains authoritative (current 2.9B manifests), while
    // older/custom 2B manifests are allowed to reach the real loader.
    spec["capabilities"]["lora"]
        .as_bool()
        .or_else(|| spec["lora"].as_bool())
        .unwrap_or(true)
}

fn lora_compatible(lora: &Value, spec: &Value, model_id: &str) -> bool {
    // The manifest capability is authoritative: current Anima 2.9B entries
    // explicitly set lora=false and must remain disabled, while the 8-step
    // Anima 2B entry explicitly sets lora=true and can mount LoRA.
    if !supports_lora(spec) {
        return false;
    }
    // Architecture is the hard compatibility boundary after capability.
    // Model ids are version aliases (notably Anima 8-step), so an exact
    // compatibleModels list must not reject a LoRA when no conflict is known.
    if let Some(architecture) = architecture(spec) {
        if let Some(values) = lora["compatibleArchitectures"].as_array() {
            if !values.is_empty() {
                return values
                    .iter()
                    .any(|value| value.as_str() == Some(architecture));
            }
        }
    }
    let base = model_id.trim_end_matches("-sdcpp");
    if lora["compatibleModels"].as_array().is_some_and(|models| {
        models.iter().any(|model| model.as_str() == Some(base))
    }) {
        return true;
    }

    // Older/custom LoRA metadata may omit a compatibility matrix entirely or
    // list only a few tested aliases. Do not turn that uncertainty into a
    // hard rejection; the runtime can attempt the load and return its actual
    // error if the tensor layout is incompatible.
    true
}
pub const KEYS: &[&str] = &[
    "mossSampler",
    "mossAcceleration",
    "mossMemoryMode",
    "mossUpscaleScale",
    "mossUpscaleSourceTaskId",
    "mossSpectrumFlexWindow",
    "mossTextPrecision",
    "mossCompile",
    "mossWeightPrecision",
    "modelId",
    "prompt",
    "negative",
    "width",
    "height",
    "steps",
    "cfg",
    "seed",
    "initImage",
    "referenceImages",
    "styleLoraId",
    "styleLoraStrength",
    "styleLoras",
];
pub const ANIMA_KEYS: &[&str] = &[
    "loraId", "loraStrength", "character", "sampler", "scheduler", "denoisingStrength",
    "teaCache", "teaCacheThresh",
    "hiresFix", "hiresOnly", "hiresScale", "hiresDenoise", "hiresUpscaler", "hiresSteps", "hiresCfg", "ultraSharpClassic",
    "maskImage", "maskPrompt", "maskThreshold", "growMaskBy",
];
const ANIMA_UI_KEYS: &[&str] = &["profileId"];
const ANIMA_UNSUPPORTED: &[&str] = &["regions", "sketchControl"];
const UNSUPPORTED: &[&str] = &[
    "loraId",
    "loraStrength",
    "character",
    "maskImage",
    "maskPrompt",
    "maskThreshold",
    "growMaskBy",
    "denoisingStrength",
    "hiresFix",
    "hiresOnly",
    "hiresScale",
    "hiresDenoise",
    "hiresUpscaler",
    "teaCache",
    "teaCacheThresh",
    "rcas",
    "rcasStrength",
    "faceDetailer",
];

fn supported_options(raw: &Value, anima: bool) -> Result<()> {
    for key in UNSUPPORTED.iter().chain(ANIMA_UNSUPPORTED.iter().filter(|_| anima)) {
        if anima && ANIMA_KEYS.contains(key) {
            continue;
        }
        if generation::truthy(&raw[*key]) && !(*key == "regions" && raw[*key].as_array().is_some_and(Vec::is_empty)) {
            let message = if ANIMA_UNSUPPORTED.contains(key) {
                "区域提示词与 LLLite 草图需要 Python 版 Anima，请在控制室准备可选 Python 扩展后切换模型。".into()
            } else {
                format!("该原生适配尚未接入 {key}；请移除此参数。Qwen 编辑使用原图和文字指令")
            };
            return Err(ApiError::new(
                501,
                "NATIVE_FEATURE_UNSUPPORTED",
                message,
            ));
        }
    }
    Ok(())
}
pub fn validate(raw: &Value, family: &str) -> Result<Value> {
    validate_image(raw, family)
}

pub fn validate_manga_rewrite(raw: &Value) -> Result<Value> {
    validate_image(raw, "qwen-image")
}

fn validate_image(raw: &Value, family: &str) -> Result<Value> {
    let object = raw
        .as_object()
        .ok_or_else(|| error("INVALID_BODY", "请求体必须为对象"))?;
    let id = raw["modelId"]
        .as_str()
        .ok_or_else(|| error("UNKNOWN_MODEL", "缺少模型 ID"))?;
    let spec = adapters::model(id)
        .filter(|m| m["media"] == "image")
        .ok_or_else(|| error("UNKNOWN_MODEL", "未知原生图像模型"))?;
    let anima = is_anima(spec);
    for key in object.keys() {
        let key = key.as_str();
        if !KEYS.contains(&key) && !UNSUPPORTED.contains(&key)
            && !(anima && (ANIMA_KEYS.contains(&key) || ANIMA_UI_KEYS.contains(&key) || ANIMA_UNSUPPORTED.contains(&key)))
        {
            return Err(error("UNKNOWN_PARAMETER", format!("不支持的参数：{key}")));
        }
    }
    supported_options(raw, anima)?;
    if !family.is_empty() && spec["family"] != family {
        return Err(error("WRONG_ROUTE_FAMILY", "请求路径与模型 family 不匹配"));
    }
    if raw.get("mossUpscaleScale").is_some() {
        return super::native_upscale::validate(raw, spec);
    }
    if raw.get("mossUpscaleSourceTaskId").is_some() {
        return Err(error("INVALID_PARAMETER", "原任务身份仅用于 Remacri 放大"));
    }
    let moss_sampler = match raw.get("mossSampler") {
        None => "euler",
        Some(Value::String(value))
            if spec["family"] == "moss-image"
                && (value == "euler" || spec["mossPreview"]["sampler"].as_str() == Some(value)) =>
        {
            value.as_str()
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "请选择此 MOSS 版本支持的采样配方",
            ));
        }
    };
    let moss_acceleration = match raw.get("mossAcceleration") {
        None => "off",
        Some(Value::String(value))
            if spec["family"] == "moss-image"
                && (matches!(value.as_str(), "off" | "spectrum")
                    || (value == "spectrum-adaptive" && spec["mossAdaptiveSpectrum"] == true)) =>
        {
            value
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "请选择此 MOSS 版本支持的缓存加速模式",
            ));
        }
    };
    let moss_memory_mode = match raw.get("mossMemoryMode") {
        None => "auto",
        Some(Value::String(value))
            if spec["family"] == "moss-image"
                && matches!(value.as_str(), "auto" | "max" | "eco") =>
        {
            value
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "MOSS 显存档位模式仅支持 auto、max 和 eco",
            ));
        }
    };
    let moss_flex_window = match raw.get("mossSpectrumFlexWindow") {
        None => 0.0,
        Some(value) if spec["family"] == "moss-image" => value
            .as_f64()
            .filter(|value| value.is_finite() && (0.0..=2.0).contains(value))
            .ok_or_else(|| error("INVALID_PARAMETER", "Spectrum 加速强度需为 0–2 的数值"))?,
        _ => return Err(error("INVALID_PARAMETER", "仅 MOSS 支持 Spectrum 加速强度")),
    };
    let moss_text_precision = match raw.get("mossTextPrecision") {
        None => "auto",
        Some(Value::String(value))
            if spec["family"] == "moss-image"
                && matches!(value.as_str(), "auto" | "bf16" | "fp8" | "int8") =>
        {
            value
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "MOSS 文本编码精度支持 auto、bf16、fp8 和 int8",
            ));
        }
    };
    let moss_compile = match raw.get("mossCompile") {
        None => false,
        Some(Value::Bool(value)) if spec["family"] == "moss-image" => *value,
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "mossCompile 仅接受 MOSS 的布尔参数",
            ));
        }
    };
    if spec["family"] == "moss-image" && adapters::is_sd_cpp(spec) && moss_compile {
        return Err(error(
            "NATIVE_FEATURE_UNSUPPORTED",
            "免 Python MOSS 不需要 torch.compile（请保持 mossCompile=false）",
        ));
    }
    let moss_weight_precision = match raw.get("mossWeightPrecision") {
        None => "auto",
        Some(Value::String(value))
            if spec["family"] == "moss-image"
                && matches!(value.as_str(), "auto" | "fp16" | "int8") =>
        {
            value
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "MOSS 主模型权重仅支持 auto、fp16 或 int8",
            ));
        }
    };
    let styles = krea_styles::selection(raw, spec["family"] == "krea2")?;
    let prompt = raw["prompt"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 12000)
        .ok_or_else(|| error("INVALID_PARAMETER", "prompt 需为 1—12000 字符"))?;
    let trigger = krea_styles::trigger_suffix(prompt, &styles)?;
    let negative = match raw.get("negative") {
        None => "",
        Some(Value::String(s)) if s.encode_utf16().count() <= 8000 => s.trim(),
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "负向描述需为不超过 8000 字符的文本",
            ));
        }
    };
    if !negative.is_empty() && spec["negative"] != true {
        return Err(error(
            "NATIVE_FEATURE_UNSUPPORTED",
            "该模型未接入负向提示词",
        ));
    }
    let width = validation::number(
        &raw["width"],
        "width",
        512.,
        spec["maxSize"].as_f64().unwrap(),
        true,
    )?;
    let height = validation::number(
        &raw["height"],
        "height",
        512.,
        spec["maxSize"].as_f64().unwrap(),
        true,
    )?;
    let alignment = spec["alignment"].as_u64().unwrap();
    if width.as_u64().unwrap() % alignment != 0 || height.as_u64().unwrap() % alignment != 0 {
        return Err(error(
            "INVALID_PARAMETER",
            format!("宽高必须是 {alignment} 的倍数"),
        ));
    }
    let preview = moss_sampler == "er-sde";
    let sampling_defaults = if preview { &spec["mossPreview"] } else { spec };
    let limits = crate::engine_manifest::parameters("nativeImage");
    let setting = |key: &str| validation::number(
        raw.get(key).unwrap_or(&sampling_defaults[key]),
        key,
        limits[key]["min"].as_f64().unwrap(),
        limits[key]["max"].as_f64().unwrap(),
        limits[key]["integer"] == true,
    );
    let steps = setting("steps")?;
    let cfg = setting("cfg")?;
    if spec["distilled"] == true && (steps != spec["steps"] || cfg.as_f64() != spec["cfg"].as_f64())
    {
        return Err(error(
            "INVALID_PARAMETER",
            "Turbo 必须使用该版本声明的步数和 CFG",
        ));
    }
    if spec["family"] == "qwen-image" && (!negative.is_empty() != (cfg.as_f64().unwrap() > 1.)) {
        return Err(error(
            "INVALID_PARAMETER",
            "Qwen 负向提示词须与 CFG > 1 同时使用；无负向时 CFG 不超过 1",
        ));
    }
    let image = match raw.get("initImage") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) if spec["edit"] == true => Some(s.clone()),
        _ => {
            return Err(error(
                "NATIVE_FEATURE_UNSUPPORTED",
                "所选模型不支持这张编辑原图",
            ));
        }
    };
    let seed = raw
        .get("seed")
        .map(|v| validation::number(v, "seed", 0., 2147483647., true))
        .transpose()?
        .unwrap_or_else(|| json!((uuid::Uuid::new_v4().as_u128() % 2147483647) as u64));
    let keyframe = spec["family"] == "keyframe";
    if keyframe && image.is_none() {
        return Err(error("INVALID_PARAMETER", "关键帧编辑需要至少一张参考图"));
    }
    let accepts_references = keyframe || spec["family"] == "qwen-image";
    let references = match raw.get("referenceImages") {
        None => vec![],
        Some(Value::Array(values)) if accepts_references && values.len() <= 3 => {
            let mut names = Vec::new();
            for value in values {
                let name = value
                    .as_str()
                    .filter(|name| !name.is_empty() && name.len() <= 128)
                    .ok_or_else(|| error("INVALID_PARAMETER", "参考图必须是已上传的图像名称"))?;
                if image.as_deref() == Some(name) || names.contains(&name) {
                    return Err(error("INVALID_PARAMETER", "原图与参考图不能重复"));
                }
                names.push(name);
            }
            if !names.is_empty() && image.is_none() {
                return Err(error("INVALID_PARAMETER", "多图编辑需要先提供原图"));
            }
            names.into_iter().map(str::to_owned).collect()
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "此模型的参考图数量或格式不受支持",
            ));
        }
    };
    let mut input = json!({"modelId":id,"family":spec["family"],"prompt":prompt.trim(),"negative":negative,
        "width":width,"height":height,"steps":steps,"cfg":cfg,"seed":seed,"initImage":image,
        "mossSampler":if spec["family"] == "moss-image" {Some(moss_sampler)}else{None},
        "mossAcceleration":if spec["family"] == "moss-image" {Some(moss_acceleration)}else{None},
        "mossMemoryMode":if spec["family"] == "moss-image" {Some(moss_memory_mode)}else{None},
        "mossSpectrumFlexWindow":if spec["family"] == "moss-image" {Some(moss_flex_window)}else{None},
        "mossTextPrecision":if spec["family"] == "moss-image" {Some(moss_text_precision)}else{None},
        "mossCompile":if spec["family"] == "moss-image" {Some(moss_compile)}else{None},
        "mossWeightPrecision":if spec["family"] == "moss-image" {Some(moss_weight_precision)}else{None},
        "referenceImages":if accepts_references {Some(references)}else{None},
        "profileId":spec["profileId"],"styleLoraId":null,"styleLoraTrigger":trigger,
        "inferenceEngine":"native","nativeAdapterVersion":1,
        "sampler":moss_sampler,"scheduler":if preview {sampling_defaults["scheduler"].as_str().unwrap_or("simple")} else {"model-config"},
        "teaCache":false,"hiresFix":false,"rcasStrength":0});
    krea_styles::write_selection(&mut input, &styles);
    if anima {
        let tea_cache = match raw.get("teaCache") {
            None => true,
            Some(Value::Bool(enabled)) => *enabled,
            Some(_) => return Err(error("INVALID_PARAMETER", "独立推理 teaCache 必须为布尔值")),
        };
        let threshold = raw.get("teaCacheThresh")
            .map(|value| validation::number(value, "teaCacheThresh", 0., 1., false))
            .transpose()?;
        input["teaCache"] = json!(tea_cache);
        if tea_cache {
            input["teaCacheThresh"] = threshold.unwrap_or_else(|| json!(0.10));
        }
        validate_mask(raw, &mut input)?;
        validate_hires(raw, spec, &mut input)?;
        let sd_cpp_runner = spec["runner"].as_str() == Some("sd-cpp");
        let sampler = match raw.get("sampler").unwrap_or(&spec["sampler"]).as_str() {
            Some(name @ ("euler" | "euler_a" | "res_multistep")) => name,
            Some(name @ ("er_sde" | "dpm++2m" | "dpm++2m_sde")) if sd_cpp_runner => name,
            _ => return Err(error("INVALID_PARAMETER", "不支持所选 Anima 采样器")),
        };
        let scheduler = match raw.get("scheduler").unwrap_or(&spec["scheduler"]).as_str() {
            Some(name @ ("simple" | "normal" | "sgm_uniform")) => name,
            Some(name @ ("karras" | "beta")) if sd_cpp_runner => name,
            _ => return Err(error("INVALID_PARAMETER", "不支持所选 Anima 调度器")),
        };
        input["sampler"] = json!(sampler);
        input["scheduler"] = json!(scheduler);
        if image.is_some() {
            input["denoisingStrength"] = validation::number(
                raw.get("denoisingStrength").unwrap_or(&json!(0.8)),
                "denoisingStrength", 0.01, 1., false,
            )?;
        }
        let lora_id = raw.get("loraId").filter(|id| !id.is_null() && *id != "");
        let character = match raw.get("character") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) if value.trim().is_empty() => None,
            Some(Value::String(value)) => Some(value.trim()),
            Some(_) => return Err(error("INVALID_PARAMETER", "character 必须为文本")),
        };
        let (_, tags) = sd_cpp::parse_lora_prompt(prompt)?;
        if !supports_lora(spec) && (lora_id.is_some() || !tags.is_empty()) {
            return Err(error("NATIVE_FEATURE_UNSUPPORTED", "此 Anima 版本不支持 LoRA"));
        }
        if lora_id.is_none() && character.is_some() {
            return Err(error("INVALID_PARAMETER", "no-LoRA 模式不接受角色身份字段"));
        }
        if let Some(id) = lora_id {
            let lora = id.as_str().and_then(catalog::lora)
                .filter(|lora| lora_compatible(lora, spec, input["modelId"].as_str().unwrap_or_default()))
                .ok_or_else(|| error("UNKNOWN_LORA", "未知或不兼容的 Anima LoRA"))?;
            if let Some(ch) = character {
                if catalog::CATALOG["CHARACTERS"]
                    .get(ch)
                    .is_none_or(|c| c["loraId"] != *id)
                {
                    return Err(error("INCOMPATIBLE_CHARACTER", "角色与 LoRA 组合不受支持"));
                }
                input["character"] = json!(ch);
            }
            input["loraId"] = id.clone();
            input["loraStrength"] = validation::number(
                raw.get("loraStrength").filter(|value| !value.is_null())
                    .unwrap_or(spec.get("defaultLoraStrength").unwrap_or(&json!(0.8))),
                "loraStrength", lora["minStrength"].as_f64().unwrap(), lora["maxStrength"].as_f64().unwrap(), false,
            )?;
        }
    }
    Ok(input)
}

fn validate_mask(raw: &Value, input: &mut Value) -> Result<()> {
    let optional_text = |key| match raw.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.trim())),
        _ => Err(error("INVALID_PARAMETER", format!("{key} 必须为文本"))),
    };
    let manual = optional_text("maskImage")?;
    let automatic = optional_text("maskPrompt")?;
    if manual.is_some() && automatic.is_some() {
        return Err(error("INVALID_PARAMETER", "手绘遮罩与自动识别不能同时提交"));
    }
    let grow = validation::number(raw.get("growMaskBy").filter(|value| !value.is_null()).unwrap_or(&json!(8)),
        "growMaskBy", 0., 64., true)?;
    let threshold = validation::number(raw.get("maskThreshold").filter(|value| !value.is_null()).unwrap_or(&json!(0.45)),
        "maskThreshold", 0.05, 0.95, false)?;
    if manual.is_some() || automatic.is_some() {
        if !input["initImage"].is_string() {
            return Err(error("INVALID_PARAMETER", "局部遮罩重绘必须同时提供原图"));
        }
        if let Some(name) = manual {
            if !inputs::valid_name(name) {
                return Err(error("INVALID_PARAMETER", "手绘遮罩必须是已上传的图像名称"));
            }
            input["maskImage"] = json!(name);
        }
        if let Some(prompt) = automatic {
            generation::native::clipseg_onnx::phrases(prompt)?;
            input["maskPrompt"] = json!(prompt);
        }
        input["growMaskBy"] = grow;
        input["maskThreshold"] = threshold;
    }
    Ok(())
}

fn validate_hires(raw: &Value, spec: &Value, input: &mut Value) -> Result<()> {
    let only = match raw.get("hiresOnly") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => return Err(error("INVALID_PARAMETER", "hiresOnly 必须为布尔值")),
    };
    if let Some(classic) = raw.get("ultraSharpClassic") {
        if !classic.is_boolean() || !only || raw["hiresUpscaler"] != "4x-UltraSharp" {
            return Err(error("INVALID_PARAMETER", "ultraSharpClassic 仅适用于 UltraSharp 成片放大，且必须为布尔值"));
        }
        input["ultraSharpClassic"] = classic.clone();
    }
    match raw.get("hiresFix") {
        None | Some(Value::Bool(false)) if only => {
            return Err(error("INVALID_PARAMETER", "成片放大需要启用高清放大"));
        }
        None | Some(Value::Bool(false)) => return Ok(()),
        Some(Value::Bool(true)) => (),
        _ => return Err(error("INVALID_PARAMETER", "hiresFix 必须为布尔值")),
    }
    let scale = validation::number(raw.get("hiresScale").unwrap_or(&json!(1.5)), "hiresScale", 1.1, 2., false)?;
    let denoise = validation::number(raw.get("hiresDenoise").unwrap_or(&json!(0.8)), "hiresDenoise", 0.1, 1., false)?;
    let upscaler = match raw.get("hiresUpscaler").unwrap_or(&json!("Auto")).as_str() {
        Some(name @ ("Auto" | "Latent" | "4xNomos2_hq_mosr" | "Remacri" | "4x-UltraSharp")) => name.to_owned(),
        _ => return Err(error("INVALID_PARAMETER", "不支持所选高清放大模型")),
    };
    if only {
        if !matches!(upscaler.as_str(), "4xNomos2_hq_mosr" | "4x-UltraSharp" | "Remacri")
            || !input["initImage"].as_str().is_some_and(inputs::valid_name)
            || input["maskImage"].is_string()
            || input["maskPrompt"].is_string()
        {
            return Err(error("INVALID_PARAMETER", "成片放大需要一张原图和 MoSR、UltraSharp 或 Remacri，且不接受遮罩"));
        }
        input["hiresOnly"] = json!(true);
    }
    let pixel_only = matches!(upscaler.as_str(), "Remacri" | "4xNomos2_hq_mosr");
    let (width, height) = adapters::anima_hires_dimensions_for(
        spec, input["width"].as_u64().unwrap() as u32, input["height"].as_u64().unwrap() as u32, scale.as_f64().unwrap(), pixel_only,
    );
    let max_side = if pixel_only { 3072 } else { spec["maxSize"].as_u64().unwrap_or(3072) };
    let max_pixels = if pixel_only {
        max_side * max_side
    } else {
        spec["maxOutputPixels"].as_u64().unwrap_or(max_side * max_side)
    };
    if u64::from(width) * u64::from(height) > max_pixels {
        return Err(error("INVALID_PARAMETER", "高清输出画布超过像素上限"));
    }
    input["hiresFix"] = json!(true);
    input["hiresScale"] = scale;
    input["hiresDenoise"] = denoise;
    input["hiresUpscaler"] = json!(upscaler);
    input["requestedHiresUpscaler"] = json!(upscaler);
    for (key, min, max, integer) in [("hiresSteps", 1., 60., true), ("hiresCfg", 0.5, 10., false)] {
        if let Some(value) = raw.get(key) {
            input[key] = if value.as_f64() == Some(0.) { json!(0) } else { validation::number(value, key, min, max, integer)? };
        }
    }
    Ok(())
}

pub fn normalize(raw: &Value, mut input: Value) -> Result<Value> {
    let anima = is_anima(&input);
    supported_options(raw, anima)?;
    let mut request = serde_json::Map::new();
    for key in KEYS.iter().chain(ANIMA_KEYS.iter().filter(|_| anima)) {
        if let Some(value) = input.get_mut(*key) {
            if !value.is_null() {
                request.insert((*key).into(), value.take());
            }
        }
    }
    if anima && let Some(requested) = input.get("requestedHiresUpscaler") {
        request.insert("hiresUpscaler".into(), requested.clone());
    }
    validate(
        &Value::Object(request),
        input["family"].as_str().unwrap_or(""),
    )
}
pub async fn plan(
    settings: &generation::native::Settings,
    mut input: Value,
    image: Option<generation::native::InputFile>,
) -> Result<generation::native::Plan> {
    if is_anima(&input) {
        if input["hiresOnly"] == true && matches!(input["hiresUpscaler"].as_str(), Some("Remacri" | "4xNomos2_hq_mosr")) {
            return adapters::plan(settings, input, image).await;
        }
        let (prompt, tags) = sd_cpp::parse_lora_prompt(input["prompt"].as_str().unwrap_or_default())?;
        if prompt.is_empty() {
            return Err(error("INVALID_PARAMETER", "prompt 需要包含图像描述"));
        }
        let mut tags: Vec<_> = tags.into_iter().map(|(stem, strength)| (stem.to_owned(), strength)).collect();
        if let Some(lora) = input["loraId"].as_str().and_then(catalog::lora) {
            let stem = std::path::Path::new(lora["file"].as_str().unwrap())
                .file_stem().and_then(|name| name.to_str()).unwrap();
            if tags.len() >= 4 || tags.iter().any(|(name, _)| name.eq_ignore_ascii_case(stem)) {
                return Err(error("INVALID_PARAMETER", "LoRA 不能重复，每次最多使用四个"));
            }
            tags.push((stem.to_owned(), input["loraStrength"].as_f64().unwrap()));
        }
        let mut plan = adapters::plan(settings, input, image).await?;
        plan.loras = tags.into_iter().map(|(stem, strength)| {
            let path = sd_cpp::lora_path(&settings.loras_root, &stem)?;
            Ok(json!({"path":path,"strength":strength}))
        }).collect::<Result<_>>()?;
        return Ok(plan);
    }
    let styles = krea_styles::selection(&input, input["family"] == "krea2")?;
    if styles.is_empty() { return adapters::plan(settings, input, image).await; }
    let root = settings.loras_root.clone();
    let prompt_text = input["prompt"].as_str().unwrap_or_default().to_owned();
    let (loras, trigger) = tokio::task::spawn_blocking(move || {
        let loras = styles.iter().map(|style| {
            let path = krea_styles::resolve(&root, &style.id)?;
            Ok(json!({"path":path,"strength":style.strength}))
        }).collect::<Result<Vec<_>>>()?;
        let trigger = krea_styles::trigger_suffix_with_root(&prompt_text, &styles, Some(&root))?;
        Ok::<_, ApiError>((loras, trigger))
    }).await.map_err(|_| ApiError::new(503, "NATIVE_LORA_UNAVAILABLE", "风格文件读取未完成"))??;
    input["styleLoraTrigger"] = json!(trigger);
    let mut plan = adapters::plan(settings, input, image).await?;
    plan.loras = loras;
    Ok(plan)
}

pub fn styles(settings: &generation::native::Settings) -> Vec<Value> {
    krea_styles::list(&settings.loras_root)
}
