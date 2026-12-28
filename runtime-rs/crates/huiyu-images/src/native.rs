use super::*;
use generation::native::resources::{self, MOSR_FILE, REMACRI_FILE, ULTRASHARP_FILE};
use generation::native::{Plan, Settings};
use std::time::{Duration, Instant};

fn supported_sampling(input: &Value) -> bool {
    matches!(input["sampler"].as_str(), Some("euler" | "res_multistep"))
        && matches!(
            input["scheduler"].as_str(),
            Some("simple" | "normal" | "sgm_uniform")
        )
}

pub fn normalize(raw: &Value, mut input: Value) -> Result<Value> {
    if input["family"] == "manga-screen" {
        return manga::normalize(&input);
    }
    if generation::native::adapters::model(input["modelId"].as_str().unwrap_or("")).is_some() {
        return native_adapters::normalize(raw, input);
    }
    if input["family"] != "anima" {
        return Err(ApiError::new(
            501,
            "NATIVE_FAMILY_UNSUPPORTED",
            "独立推理当前仅支持 Anima",
        ));
    }
    // Defaults belong to the selected provider. Explicit unsupported requests
    // are never silently converted into a different operation.
    for key in ["styleLoraId", "rcas", "faceDetailer"] {
        if generation::truthy(&raw[key]) {
            return Err(ApiError::new(
                501,
                "NATIVE_FEATURE_UNSUPPORTED",
                format!("独立推理尚不支持 {key}"),
            ));
        }
    }
    if generation::truthy(&raw["maskImage"])
        && !input["maskImage"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
    {
        return Err(error("INVALID_PARAMETER", "手绘遮罩必须是已上传的图像名称"));
    }
    let manual = input["maskImage"]
        .as_str()
        .is_some_and(|name| !name.is_empty());
    let automatic = input["maskPrompt"]
        .as_str()
        .filter(|prompt| !prompt.trim().is_empty());
    if generation::truthy(&raw["maskPrompt"]) && automatic.is_none() {
        return Err(error("INVALID_PARAMETER", "自动遮罩需要非空识别词"));
    }
    if manual && automatic.is_some() {
        return Err(error("INVALID_PARAMETER", "手绘遮罩与自动识别不能同时提交"));
    }
    if let Some(prompt) = automatic {
        let phrases = prompt
            .split('|')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .count();
        if prompt.chars().count() > 4096 || phrases == 0 || phrases > 32 {
            return Err(error(
                "INVALID_PARAMETER",
                "自动识别词最多 4096 字符、32 个以 | 分隔的区域词",
            ));
        }
        validation::number(&input["maskThreshold"], "maskThreshold", 0.05, 0.95, false)?;
    }
    if manual || automatic.is_some() {
        if !input["initImage"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
        {
            return Err(error("INVALID_PARAMETER", "局部遮罩重绘必须同时提供原图"));
        }
        validation::number(&input["growMaskBy"], "growMaskBy", 0., 32., true)?;
    }
    // Preserve validated public sampling choices and frozen task recipes.
    if input["sampler"].is_null() {
        input["sampler"] = json!("res_multistep");
    }
    if input["scheduler"].is_null() {
        input["scheduler"] = json!("simple");
    }
    if !supported_sampling(&input) {
        return Err(ApiError::new(
            501,
            "NATIVE_FEATURE_UNSUPPORTED",
            "原生推理不支持该采样组合",
        ));
    }
    let tea_cache = match raw.get("teaCache") {
        None => true,
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err(error("INVALID_PARAMETER", "独立推理 teaCache 必须为布尔值")),
    };
    input["teaCache"] = json!(tea_cache);
    // Retain the host marker for saved task recipes. Both modes now use the
    // bundled Anima strategy; neither requires a per-recipe calibration file.
    input["teaCacheAuto"] = json!(raw.get("teaCache").is_none());
    if input["hiresFix"] == true {
        validation::number(&input["hiresScale"], "hiresScale", 1.1, 3., false)?;
        validation::number(&input["hiresDenoise"], "hiresDenoise", 0.1, 1., false)?;
        if !matches!(
            raw.get("hiresUpscaler")
                .unwrap_or(&input["hiresUpscaler"])
                .as_str(),
            Some("Auto" | "Latent" | "4xNomos2_hq_mosr" | "Remacri" | "4x-UltraSharp")
        ) {
            return Err(ApiError::new(
                501,
                "NATIVE_FEATURE_UNSUPPORTED",
                "原生高清放大仅支持 Auto、Latent、4xNomos2_hq_mosr、Remacri 或 4x-UltraSharp",
            ));
        }
    }
    // Share the Comfy workflow threshold, including restored numeric settings.
    input.as_object_mut().unwrap().remove("teaCacheThresh");
    if let Some(threshold) = raw.get("teaCacheThresh") {
        let threshold = validation::number(threshold, "teaCacheThresh", 0., 1., false)?;
        if tea_cache {
            input["teaCacheThresh"] = threshold;
        }
    } else if tea_cache {
        input["teaCacheThresh"] = json!(0.10);
    }
    input["inferenceEngine"] = json!("native");
    composition::normalize_native(raw, &mut input)?;
    Ok(input)
}
pub async fn plan(
    settings: &Settings,
    input: Value,
    originals: &[inputs::Original],
) -> Result<Plan> {
    if input["family"] == "manga-screen" {
        return manga::plan(settings, input, originals).await;
    }
    if generation::native::adapters::model(input["modelId"].as_str().unwrap_or("")).is_some() {
        let input = native_adapters::normalize(&input, input.clone())?;
        let mask = input["maskImage"].as_str().map(|name| {
            originals.iter().find(|original| original.name == name)
                .map(|original| original.input.clone())
                .ok_or_else(|| ApiError::new(409, "TASK_INPUT_MISSING", "缺少受保护的手绘遮罩"))
        }).transpose()?;
        let image = input["initImage"]
            .as_str()
            .map(|name| {
                originals
                    .iter()
                    .find(|o| o.name == name)
                    .map(|o| o.input.clone())
                    .ok_or_else(|| ApiError::new(409, "TASK_INPUT_MISSING", "缺少受保护的编辑原图"))
            })
            .transpose()?;
        let references = input["referenceImages"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|value| {
                originals
                    .iter()
                    .find(|original| Some(original.name.as_str()) == value.as_str())
                    .map(|original| original.input.clone())
                    .ok_or_else(|| ApiError::new(409, "TASK_INPUT_MISSING", "缺少受保护的参考图"))
            })
            .collect::<Result<Vec<_>>>()?;
        let plan = native_adapters::plan(settings, input, image).await?;
        *plan.reference_images.lock().unwrap() = references;
        *plan.mask_image.lock().unwrap() = mask;
        return Ok(plan);
    }
    let _ = originals;
    Err(ApiError::new(
        503,
        "NATIVE_MODEL_UNAVAILABLE",
        "旧 Python 版 Anima 已退役，请改用免 Python 原生 Anima（-sdcpp）模型",
    ))
}

type Snapshot = tokio::sync::Mutex<Option<(Instant, Settings, Value)>>;

#[derive(Default)]
pub struct StatusCache {
    combined: Snapshot,
    anima: Snapshot,
    qwen: Snapshot,
    moss: Snapshot,
    keyframe: Snapshot,
}

impl StatusCache {
    fn for_family(&self, family: &str) -> Option<&Snapshot> {
        match family {
            "" => Some(&self.combined),
            "anima" => Some(&self.anima),
            "qwen-image" => Some(&self.qwen),
            "moss-image" => Some(&self.moss),
            "keyframe" => Some(&self.keyframe),
            _ => None,
        }
    }
}

pub async fn status(
    backend: &generation::Service,
    cache: &StatusCache,
    family: &str,
    cancel: CancellationToken,
) -> Result<Value> {
    status_check(&cancel)?;
    let runtime = backend.native_settings()?;
    let mut value = if let Some(snapshot) = cache.for_family(family) {
        let mut snapshot = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(inputs::cancelled()),
            guard = snapshot.lock() => guard,
        };
        if let Some((at, settings, cached)) = snapshot.as_ref()
            && at.elapsed() < Duration::from_secs(15)
            && *settings == runtime
        {
            cached.clone()
        } else {
            let value = scan(runtime.clone(), family, cancel.clone()).await?;
            *snapshot = Some((Instant::now(), runtime, value.clone()));
            value
        }
    } else {
        scan(runtime, family, cancel.clone()).await?
    };
    status_check(&cancel)?;
    value["pending"] = json!(backend.pending());
    Ok(value)
}

async fn scan(
    runtime: Settings,
    family: &str,
    cancel: CancellationToken,
) -> Result<Value> {
    let runtime_error = if family.is_empty() || family == "anima" {
        runtime
            .validate_anima_files()
            .await
            .err()
            .map(|error| error.code)
    } else {
        None
    };
    let family = family.to_owned();
    tokio::task::spawn_blocking(move || {
        local_status(&runtime, &family, runtime_error, &cancel)
    })
    .await
    .map_err(|_| ApiError::new(503, "ANIMA_STATUS_UNAVAILABLE", "生成资源状态暂不可用"))?
}

fn status_check(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(inputs::cancelled())
    } else {
        Ok(())
    }
}

fn local_status(
    runtime: &Settings,
    family: &str,
    runtime_error: Option<String>,
    cancel: &CancellationToken,
) -> Result<Value> {
    status_check(cancel)?;
    let mut adapter_models = Vec::new();
    let sd_cpp_ready;
    {
        let adapters = generation::native::adapters::Status::new(runtime);
        sd_cpp_ready = adapters.sd_cpp_ready;
        for (id, spec) in generation::native::adapters::manifest()["models"]
            .as_object()
            .unwrap()
        {
            status_check(cancel)?;
            if spec["media"] == "image"
                && (family.is_empty() || spec["family"] == family)
            {
                let mut model = adapters.model(id);
                if spec["architecture"].is_string() {
                    model["architecture"] = spec["architecture"].clone();
                }
                if let Some(capabilities) = spec["capabilities"].as_object() {
                    for (key, value) in capabilities {
                        model["capabilities"][key] = value.clone();
                    }
                }
                if native_adapters::is_anima(spec) {
                    let max = spec["maxSize"].as_u64().unwrap();
                    model["capabilities"]["customSize"] = json!({
                        "min": spec["minSize"], "max": max, "step": spec["alignment"], "maxPixels": max * max
                    });
                }
                adapter_models.push(model);
            }
        }
        if !matches!(family, "" | "anima") && !adapter_models.is_empty() {
            let online = adapter_models.iter().any(|model| model["available"] == true
                || (family == "moss-image" && sd_cpp_ready && model["mossRemacri"] == true));
            let edit = adapter_models
                .iter()
                .any(|model| model["capabilities"]["img2img"] == true);
            let mut value = json!({"provider":"native","engine":"native","online":online,"readiness":"files-only",
                "runtimeError":if online { None } else { adapters.runtime_error.map(|e| e.code) },
                "models":null,"loras":[],"characters":[],"styleLoras":[],"hires":null,"pending":0,"maxPending":generation::native::MAX_PENDING,
                "capabilities":{"txt2img":true,"img2img":edit,"mask":false,"manualMask":false,"automaticMask":false,
                "experimental":true,"lora":false,"teaCache":false,"rcas":false,"hires":false,"weightSyntax":false}});
            value["models"] = Value::Array(adapter_models);
            if family == "keyframe" {
                value["capabilities"]["txt2img"] = json!(false);
            }
            if family == "krea2" {
                value["styleLoras"] = json!(native_adapters::styles(runtime));
            }
            return Ok(value);
        }
    }
    let automatic_mask = sd_cpp_ready && generation::native::clipseg_onnx::available(&runtime.models_root);
    status_check(cancel)?;
    let tea_cache_ready = sd_cpp_ready;
    let hires_upscalers = if sd_cpp_ready {
        generation::native::adapters::hires_upscalers(&runtime.models_root, true)
    } else {
        vec!["Auto", "Latent"]
    };
    let super_res = if hires_upscalers.contains(&"4xNomos2_hq_mosr") {
        Some(MOSR_FILE)
    } else if hires_upscalers.contains(&"Remacri") {
        Some(REMACRI_FILE)
    } else if hires_upscalers.contains(&"4x-UltraSharp") {
        Some(ULTRASHARP_FILE)
    } else {
        None
    };
    let mut models = Vec::new();
    for (id, model) in catalog::CATALOG["MODELS"].as_object().unwrap() {
        status_check(cancel)?;
        if model["family"] != "anima" || !family.is_empty() && model["family"] != family {
            continue;
        }
        let issue = Some("旧 Python 版 Anima 已退役，请改用免 Python 原生（-sdcpp）版本".to_owned());
        let mut defaults = json!({"steps":model["steps"],"cfg":model["cfg"],"sampler":model["sampler"],"scheduler":model["scheduler"],"teaCache":false,"teaCachePolicy":"builtin-anima","teaCacheThresh":0.10});
        if id == "anima-miaomiao-v1.6" {
            defaults["loraStrength"] = json!(0.8);
        }
        let mut entry = json!({"id":id,"label":model["label"],"family":model["family"],"architecture":model["architecture"],"profileId":model["profileId"],"available":false,"readiness":"unavailable","unavailableReason":issue,"sizes":model["sizes"],"defaults":defaults,"teaCacheProfile":{"support":"builtin-anima","readiness":"builtin","policy":"builtin-anima","validation":"on-load"},"capabilities":{"negative":true,"lora":model["capabilities"]["lora"].as_bool().unwrap_or(model["lora"] != false),"noLora":model["capabilities"]["noLora"].as_bool().unwrap_or(model["noLora"]==true),"characterIdentity":true,"experimental":true,"teaCache":false,"hires":false,"rcas":false,"weightSyntax":false,"hiresUpscalers":[],"customSize":validation::anima_size_limits(),"automaticMask":false,"sketchControl":false,"regionalPrompting":false}});
        let sketch = composition::status(runtime, None, false);
        entry["capabilities"]["sketchControlStatus"] = sketch;
        models.push(entry);
    }
    let native_moss_upscale = sd_cpp_ready && adapter_models.iter().any(|model| model["mossRemacri"] == true);
    let native_ready = native_moss_upscale
        || adapter_models.iter().any(|model| model["available"] == true && model["zeroPython"] == true);
    let anima_native = adapter_models.iter().filter(|model| native_adapters::is_anima(model)).collect::<Vec<_>>();
    let mut loras = Vec::new();
    for (id, lora) in catalog::CATALOG["LORAS"].as_object().unwrap() {
        status_check(cancel)?;
        let available = lora["file"]
            .as_str()
            .is_some_and(|name| resources::file(&runtime.loras_root, name, false).is_some());
        let mut compatible_models = lora["compatibleModels"].as_array().unwrap().clone();
        compatible_models.extend(anima_native.iter().filter_map(|model| {
            if model["capabilities"]["lora"] != true {
                return None;
            }
            let base = model["id"].as_str()?.strip_suffix("-sdcpp")?;
            let architecture = model["architecture"].as_str();
            let architecture_match = architecture.is_some_and(|value| {
                lora["compatibleArchitectures"].as_array().is_some_and(|values| {
                    values.iter().any(|candidate| candidate.as_str() == Some(value))
                })
            });
            let model_match = lora["compatibleModels"].as_array().is_some_and(|compat| {
                compat.iter().any(|candidate| candidate.as_str() == Some(base))
            });
            (architecture_match || model_match).then(|| model["id"].clone())
        }));
        loras.push(json!({"id":id,"name":lora["name"],"character":lora["character"],"characters":lora["characters"],"compatibleModels":compatible_models,"compatibleArchitectures":lora["compatibleArchitectures"],"preview":lora["preview"]==true,"validation":lora["validation"].as_str().unwrap_or("production"),"available":available,"formatValidation":"on-load"}));
    }
    models.extend(adapter_models);
    let runtime_error = if native_ready { None } else { runtime_error };
    let online = native_moss_upscale || models.iter().any(|model| model["available"] == true);
    let styles = if family.is_empty() || family == "krea2" {
        native_adapters::styles(runtime)
    } else {
        vec![]
    };
    let anima_ready = sd_cpp_ready;
    let mut value = json!({"provider":"native","engine":"native","online":online,"readiness":"files-only","runtimeError":runtime_error,"models":models,"loras":loras,"styleLoras":[],"characters":catalog::CATALOG["CHARACTERS"].as_object().unwrap().values().cloned().collect::<Vec<_>>(),"hires":{"superResModel":super_res},"capabilities":{"txt2img":true,"img2img":true,"mask":anima_ready,"manualMask":anima_ready,"automaticMask":automatic_mask,"experimental":true,"lora":true,"teaCache":tea_cache_ready,"teaCacheReadiness":tea_cache_ready.then_some("builtin"),"rcas":anima_ready,"hires":anima_ready,"hiresOnly":anima_ready,"hiresTeaCache":tea_cache_ready,"upscalers":super_res.is_some(),"hiresUpscalers":hires_upscalers,"weightSyntax":anima_ready},"pending":0,"maxPending":generation::native::MAX_PENDING});
    value["styleLoras"] = json!(styles);
    Ok(value)
}
