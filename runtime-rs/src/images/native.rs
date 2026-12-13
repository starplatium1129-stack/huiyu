use super::*;
use generation::native::resources::{self, REMACRI_FILE, ULTRASHARP_FILE};
use generation::native::{Plan, Settings};
use std::time::{Duration, Instant};

fn supported_sampling(input: &Value) -> bool {
    matches!(input["sampler"].as_str(), Some("euler" | "res_multistep"))
        && matches!(
            input["scheduler"].as_str(),
            Some("simple" | "normal" | "sgm_uniform")
        )
}

pub(super) fn normalize(raw: &Value, mut input: Value) -> Result<Value> {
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
            Some("Auto" | "Latent" | "Remacri" | "4x-UltraSharp")
        ) {
            return Err(ApiError::new(
                501,
                "NATIVE_FEATURE_UNSUPPORTED",
                "原生高清放大仅支持 Auto、Latent、Remacri 或 4x-UltraSharp",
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
pub(super) async fn plan(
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
pub(in crate::images) struct StatusCache {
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

pub(in crate::images) async fn status(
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
                if spec["family"] == "anima" {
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
                "validation":"待主力机验证","runtimeError":if online { None } else { adapters.runtime_error.map(|e| e.code) },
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
    let super_res = if hires_upscalers.contains(&"Remacri") {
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
        let mut entry = json!({"id":id,"label":model["label"],"family":model["family"],"profileId":model["profileId"],"available":false,"readiness":"unavailable","unavailableReason":issue,"sizes":model["sizes"],"defaults":defaults,"teaCacheProfile":{"support":"builtin-anima","readiness":"builtin","policy":"builtin-anima","validation":"on-load","performanceVerified":false,"qualityVerified":false},"capabilities":{"negative":true,"lora":model["lora"] != false,"noLora":model["noLora"]==true,"characterIdentity":true,"experimental":true,"teaCache":false,"hires":false,"rcas":false,"weightSyntax":false,"hiresUpscalers":[],"customSize":validation::anima_size_limits(),"automaticMask":false,"sketchControl":false,"regionalPrompting":false}});
        let sketch = composition::status(runtime, None, false);
        entry["capabilities"]["sketchControlStatus"] = sketch;
        models.push(entry);
    }
    let native_moss_upscale = sd_cpp_ready && adapter_models.iter().any(|model| model["mossRemacri"] == true);
    let native_ready = native_moss_upscale
        || adapter_models.iter().any(|model| model["available"] == true && model["zeroPython"] == true);
    let anima_native = adapter_models.iter().filter(|model| model["family"] == "anima").collect::<Vec<_>>();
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
            let compat = lora["compatibleModels"].as_array()?;
            let matched = compat.iter().any(|id| id == base)
                || (base.starts_with("anima-miaomiao-") && compat.iter().any(|id| id == "anima-miaomiao-v1.6"));
            matched.then(|| model["id"].clone())
        }));
        loras.push(json!({"id":id,"name":lora["name"],"character":lora["character"],"characters":lora["characters"],"compatibleModels":compatible_models,"preview":lora["preview"]==true,"validation":lora["validation"].as_str().unwrap_or("production"),"available":available,"formatValidation":"on-load"}));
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

#[cfg(test)]
mod tests {
    use super::*;
    use generation::native::adapters::sd_cpp_test_files;

    #[tokio::test]
    async fn creative_moss_status_and_plan_work_without_python() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        sd_cpp_test_files::runtime(&settings.models_root);
        let id = "moss-image-base-sdcpp";
        sd_cpp_test_files::model_assets(&settings.models_root, id);
        for family in ["moss-image", ""] {
            let result = scan(settings.clone(), family, CancellationToken::new()).await.unwrap();
            assert_eq!(result["online"], true);
            assert!(result["runtimeError"].is_null());
            let models = result["models"].as_array().unwrap();
            let native = models.iter().find(|model| model["id"] == id).unwrap();
            assert_eq!(native["available"], true);
            assert_eq!(native["zeroPython"], true);
            assert_eq!(native["mossAcceleration"], json!(["off", "spectrum"]));
            assert_eq!(native["mossSpectrumFlexWindow"], true);
            let python = models.iter().find(|model| model["id"] == "moss-miaomiao-base-v1.1").unwrap();
            assert_eq!(python["available"], false);
        }
        let mut raw = json!({"modelId":id,"prompt":"art","negative":"blur","width":768,"height":1280,
            "mossCompile":false,"mossAcceleration":"off","mossTextPrecision":"bf16"});
        let input = native_adapters::validate(&raw, "moss-image").unwrap();
        let baseline = plan(&settings, input, &[]).await.unwrap();
        assert!(baseline.sd_cpp);
        assert!(baseline.settings.adapter_python.is_none());
        assert_eq!(baseline.input["steps"], 50);
        assert_eq!(baseline.input["cfg"], 3.5);
        raw["mossAcceleration"] = json!("spectrum");
        raw["mossSpectrumFlexWindow"] = json!(0.75);
        let input = native_adapters::validate(&raw, "moss-image").unwrap();
        let spectrum = plan(&settings, input.clone(), &[]).await.unwrap();
        assert_eq!(spectrum.input["mossAcceleration"], "spectrum");
        assert_eq!(spectrum.input["mossSpectrumFlexWindow"], 0.75);

        raw["mossSampler"] = json!("er-sde");
        let preview = native_adapters::validate(&raw, "moss-image").unwrap();
        assert_eq!(preview["steps"], 25);
        raw["mossCompile"] = json!(true);
        assert!(matches!(native_adapters::validate(&raw, "moss-image"),
            Err(error) if error.code == "NATIVE_FEATURE_UNSUPPORTED"));
        raw["mossCompile"] = json!(false);
        raw["mossAcceleration"] = json!("spectrum-adaptive");
        assert!(matches!(native_adapters::validate(&raw, "moss-image"),
            Err(error) if error.code == "INVALID_PARAMETER"));
        for (key, value) in [("mossCompile", json!(true)), ("mossAcceleration", json!("spectrum-adaptive"))] {
            let mut frozen = input.clone();
            frozen[key] = value;
            assert!(generation::native::adapters::plan(&settings, frozen, None).await.is_err(), "{key}");
        }
    }

    #[tokio::test]
    async fn creative_anima_lora_support_matches_the_checkpoint() {
        let temp = tempfile::tempdir().unwrap();
        let settings = Settings::discovered(temp.path()).0;
        let result = scan(settings, "anima", CancellationToken::new()).await.unwrap();
        let models = result["models"].as_array().unwrap();
        let lora = result["loras"].as_array().unwrap().iter()
            .find(|lora| lora["id"] == "L_ARCANE_ANIMA_V2").unwrap();
        let compatible = lora["compatibleModels"].as_array().unwrap();
        let mut raw = json!({"prompt":"art","width":512,"height":512, "loraId":lora["id"]});
        for (id, enabled) in [
            ("anima-miaomiao-v1.6-sdcpp", true),
            ("anima-miaomiao-v1.2-sdcpp", true),
            ("anima-yume-v1.0-sdcpp", true),
            ("anima-miaomiao-2.9b-beta1.1-sdcpp", false),
            ("anima-miaomiao-realskin-2.9b-v1.0-sdcpp", false),
        ] {
            let model = models.iter().find(|model| model["id"] == id).unwrap();
            assert_eq!(model["capabilities"]["lora"], enabled);
            assert_eq!(model["capabilities"]["characterIdentity"], enabled);
            assert_eq!(compatible.contains(&json!(id)), enabled);
            raw["modelId"] = json!(id);
            assert_eq!(native_adapters::validate(&raw, "anima").is_ok(), enabled);
        }
        raw["loraId"] = Value::Null;
        raw["prompt"] = json!("art <lora:arcane_anima_v2:0.8>");
        assert!(native_adapters::validate(&raw, "anima").is_err());

        // Native Anima sd-cpp accepts matching character + loraId (e.g. Endfield Rossy)
        let rossy = json!({
            "modelId": "anima-miaomiao-v1.6-sdcpp",
            "prompt": "1girl, rossi (arknights)",
            "width": 832,
            "height": 1216,
            "loraId": "L_ENDFIELD_ALL_V1_ANIMA",
            "loraStrength": 0.8,
            "character": "rossy_arknights",
        });
        let validated = native_adapters::validate(&rossy, "anima").unwrap();
        assert_eq!(validated["character"], "rossy_arknights");
        assert_eq!(validated["loraId"], "L_ENDFIELD_ALL_V1_ANIMA");

        // Mismatched character + loraId is rejected
        let mut bad_pair = rossy.clone();
        bad_pair["character"] = json!("nene");
        assert!(matches!(
            native_adapters::validate(&bad_pair, "anima"),
            Err(error) if error.code == "INCOMPATIBLE_CHARACTER"
        ));

        // character without loraId is rejected in no-LoRA mode
        let mut no_lora = rossy.clone();
        no_lora["loraId"] = Value::Null;
        assert!(matches!(
            native_adapters::validate(&no_lora, "anima"),
            Err(error) if error.code == "INVALID_PARAMETER"
        ));

        // Non-Anima native models still reject character with 501
        let moss_with_char = json!({
            "modelId": "moss-image-base-sdcpp",
            "prompt": "art",
            "width": 768,
            "height": 1280,
            "character": "rossy_arknights",
        });
        assert!(matches!(
            native_adapters::validate(&moss_with_char, "moss-image"),
            Err(error) if error.code == "NATIVE_FEATURE_UNSUPPORTED"
        ));
    }

    #[tokio::test]
    async fn creative_status_and_plan_offer_native_anima_without_python() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        sd_cpp_test_files::runtime(&settings.models_root);
        let ids = ["anima-base-v1.0-sdcpp", "anima-aesthetic-v1.1-sdcpp"];
        for id in ids {
            sd_cpp_test_files::model_assets(&settings.models_root, id);
        }
        let upscalers = settings.models_root.join("upscale_models");
        std::fs::create_dir_all(&upscalers).unwrap();
        std::fs::write(upscalers.join(REMACRI_FILE), b"Remacri fixture").unwrap();
        std::fs::write(upscalers.join(ULTRASHARP_FILE), b"UltraSharp fixture").unwrap();
        let cancel = CancellationToken::new();
        let status = scan(settings.clone(), "", cancel.clone()).await.unwrap();
        assert_eq!(status["online"], true);
        assert!(status["runtimeError"].is_null());
        let available_upscalers = json!(["Auto", "Latent", "Remacri"]);
        assert_eq!(status["capabilities"]["teaCache"], true);
        assert_eq!(status["capabilities"]["teaCacheReadiness"], "builtin");
        assert_eq!(status["capabilities"]["hiresTeaCache"], true);
        assert_eq!(status["capabilities"]["hires"], true);
        assert_eq!(status["capabilities"]["upscalers"], true);
        assert_eq!(status["capabilities"]["hiresUpscalers"], available_upscalers);
        assert_eq!(status["hires"]["superResModel"], REMACRI_FILE);
        for id in ids {
            let entry = status["models"].as_array().unwrap().iter().find(|model| model["id"] == id).unwrap();
            assert_eq!(entry["zeroPython"], true);
            assert_eq!(entry["available"], true);
            assert_eq!(entry["family"], "anima");
            assert_eq!(entry["capabilities"]["txt2img"], true);
            assert_eq!(entry["capabilities"]["img2img"], true);
            assert_eq!(entry["capabilities"]["lora"], true);
            assert_eq!(entry["capabilities"]["teaCache"], true);
            assert_eq!(entry["teaCacheProfile"]["readiness"], "builtin");
            assert_eq!(entry["teaCacheProfile"]["policy"], "sd-cpp-easycache");
            assert_eq!(entry["defaults"]["teaCache"], true);
            assert_eq!(entry["defaults"]["teaCacheThresh"], 0.1);
            assert_eq!(entry["capabilities"]["hires"], true);
            assert_eq!(entry["capabilities"]["hiresOnly"], true);
            assert_eq!(entry["capabilities"]["weightSyntax"], true);
            assert_eq!(entry["capabilities"]["rcas"], true);
            assert_eq!(entry["capabilities"]["hiresUpscalers"], available_upscalers);

            let request = json!({"modelId":id,"prompt":"art","negative":"blur","width":512,"height":512,
                "sampler":"res_multistep","scheduler":"simple","hiresFix":true,"hiresScale":1.5,
                "hiresDenoise":0.4,"hiresSteps":12,"hiresCfg":5.5,"hiresUpscaler":"Auto","loraId":null,
                "teaCache":true,"teaCacheThresh":0.12});
            let input = native_adapters::validate(&request, "anima").unwrap();
            let plan = plan(&settings, input, &[]).await.unwrap();
            assert!(plan.sd_cpp);
            assert!(plan.settings.adapter_python.is_none());
            assert_eq!(plan.input["teaCache"], true);
            assert_eq!(plan.input["teaCacheThresh"], 0.12);
            assert_eq!(plan.input["sampler"], "res_multistep");
            assert_eq!(plan.input["hiresFix"], true);
            assert_eq!(plan.input["hiresScale"], 1.5);
            assert_eq!(plan.input["hiresDenoise"], 0.4);
            assert_eq!(plan.input["hiresSteps"], 12);
            assert_eq!(plan.input["hiresCfg"], 5.5);
            assert_eq!(plan.input["hiresUpscaler"], "Remacri");
            assert_eq!(plan.input["requestedHiresUpscaler"], "Auto");
            assert_eq!(plan.upscale_model_path, Some(upscalers.join(REMACRI_FILE).canonicalize().unwrap()));
        }
        let old = status["models"].as_array().unwrap().iter().find(|model| model["id"] == "anima-base-v1.0").unwrap();
        assert_eq!(old["available"], false);
        assert_eq!(old["capabilities"]["hires"], false);
        std::fs::remove_file(upscalers.join(REMACRI_FILE)).unwrap();
        let anima = scan(settings.clone(), "anima", cancel).await.unwrap();
        assert_eq!(anima["online"], true);
        assert_eq!(anima["capabilities"]["mask"], true);
        assert_eq!(anima["capabilities"]["manualMask"], true);
        assert_eq!(anima["capabilities"]["automaticMask"], false);
        assert!(anima["hires"]["superResModel"].is_null());
        let mut raw = json!({"modelId":ids[0],"prompt":"art","width":512,"height":512,"hiresFix":true,"hiresUpscaler":"Remacri"});
        let validated = native_adapters::validate(&raw, "anima").unwrap();
        assert!(matches!(plan(&settings, validated, &[]).await, Err(error) if error.code == "NATIVE_UPSCALER_UNAVAILABLE"));
        raw["hiresUpscaler"] = json!("Auto");
        let validated = native_adapters::validate(&raw, "anima").unwrap();
        let latent = plan(&settings, validated, &[]).await.unwrap();
        assert_eq!(latent.input["hiresUpscaler"], "Latent");
        assert!(latent.upscale_model_path.is_none());
        raw["hiresUpscaler"] = json!("4x-UltraSharp");
        let validated = native_adapters::validate(&raw, "anima").unwrap();
        assert!(matches!(plan(&settings, validated, &[]).await, Err(error) if error.code == "NATIVE_UPSCALER_UNAVAILABLE"));
        for (key, value) in [("hiresScale", json!(2.1)), ("hiresDenoise", json!(0.05)), ("hiresSteps", json!(61)),
            ("hiresCfg", json!(0.25)), ("hiresUpscaler", json!("unknown"))] {
            let mut invalid = raw.clone();
            invalid[key] = value;
            assert!(native_adapters::validate(&invalid, "anima").is_err(), "{key}");
        }
    }

    #[test]
    fn native_anima_validates_cache_settings() {
        let mut raw = json!({"modelId":"anima-base-v1.0-sdcpp","prompt":"art","width":512,"height":512});
        let defaults = native_adapters::validate(&raw, "anima").unwrap();
        assert_eq!(defaults["teaCache"], true);
        assert_eq!(defaults["teaCacheThresh"], 0.1);

        raw["teaCache"] = json!(true);
        assert_eq!(native_adapters::validate(&raw, "anima").unwrap()["teaCacheThresh"], 0.1);
        for threshold in [0.0, 0.10, 0.12, 1.0] {
            raw["teaCacheThresh"] = json!(threshold);
            let input = native_adapters::validate(&raw, "anima").unwrap();
            assert_eq!(input["teaCacheThresh"].as_f64(), Some(threshold));
        }

        raw["teaCache"] = json!(false);
        raw["teaCacheThresh"] = json!(0.12);
        let disabled = native_adapters::validate(&raw, "anima").unwrap();
        assert_eq!(disabled["teaCache"], false);
        assert!(disabled.get("teaCacheThresh").is_none());

        for (key, value) in [("teaCache", json!("false")), ("teaCacheThresh", json!(1.01)),
            ("teaCacheThresh", json!(-0.01)), ("teaCacheThresh", json!("0.12"))] {
            let mut invalid = raw.clone();
            invalid[key] = value;
            assert!(matches!(native_adapters::validate(&invalid, "anima"),
                Err(error) if error.code == "INVALID_PARAMETER"), "{key}");
        }
    }

    #[tokio::test]
    async fn automatic_mask_requires_the_pinned_onnx_bundle() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        let id = "anima-base-v1.0-sdcpp";
        sd_cpp_test_files::runtime(&settings.models_root);
        sd_cpp_test_files::model_assets(&settings.models_root, id);
        let raw = json!({"modelId":id,"prompt":"art","width":512,"height":512,
            "initImage":"aics_anima_input_0123456789abcdef.png","maskPrompt":"red dress|shoes"});
        let input = native_adapters::validate(&raw, "anima").unwrap();
        assert_eq!(input["maskThreshold"], 0.45);
        assert_eq!(input["growMaskBy"], 8);
        assert!(matches!(
            generation::native::adapters::plan(&settings, input.clone(), None).await,
            Err(error) if error.code == "NATIVE_MASK_MODEL_UNAVAILABLE"
        ));
        crate::onnx_runtime::test_installation(&settings.models_root);
        let model = crate::onnx_runtime::auxiliary_model("clipseg-rd64-refined-onnx");
        for file in &model.files {
            let path = settings.models_root.join(&file.path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::File::create(path).unwrap().set_len(file.bytes).unwrap();
        }
        let plan = generation::native::adapters::plan(&settings, input, None).await.unwrap();
        assert_eq!(plan.mask_model_dir, Some(settings.models_root.join(&model.path)));
        let status = scan(settings, "anima", CancellationToken::new()).await.unwrap();
        assert_eq!(status["capabilities"]["automaticMask"], true);
        let entry = status["models"].as_array().unwrap().iter().find(|model| model["id"] == id).unwrap();
        assert_eq!(entry["capabilities"]["automaticMask"], true);

        let mut invalid = raw.clone();
        invalid["maskImage"] = json!("aics_anima_input_0123456789abcdee.png");
        assert!(native_adapters::validate(&invalid, "anima").is_err());
        invalid = raw.clone();
        invalid["initImage"] = Value::Null;
        assert!(native_adapters::validate(&invalid, "anima").is_err());
        invalid = raw;
        invalid["growMaskBy"] = json!(65);
        assert!(native_adapters::validate(&invalid, "anima").is_err());
    }
}
