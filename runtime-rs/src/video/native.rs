use super::*;
use generation::native::adapters;
use std::path::Path;

#[derive(Default)]
pub(super) struct PackedH3 {
    steps: Vec<u64>,
    sd_steps: Vec<u64>,
    h3_native: bool,
    dwd: bool,
    lightvae: bool,
    reference_hd: bool,
    sla: bool,
    fused: bool,
}

fn local_pack(root: &Path, id: &str) -> Option<PackedH3> {
    let mut steps = adapters::h3_packed_steps(root, id)?;
    let installed = |kind| adapters::h3_accelerator(root, id, kind);
    if id == catalog::REF2VA {
        if installed("turbo-4") { steps.insert(0, 4); }
        if installed("turbo-8") { steps.push(8); }
    }
    let reference_hd = id == catalog::REF2VA
        && adapters::model(id)?["referenceHd"]["accelerator"].as_str().is_some_and(installed);
    Some(PackedH3 { steps, reference_hd, dwd: installed("dwd"), lightvae: installed("lightvae"),
        sla: installed("sla"), fused: installed("fused"), ..Default::default() })
}

fn reference_hd(input: &Value) -> bool {
    input["modelId"] == catalog::REF2VA && input["quality"] == "fine"
}

fn require_reference_hd(pack: Option<&PackedH3>) -> Result<()> {
    if !pack.is_some_and(|p| p.reference_hd) {
        return Err(error(400, "UNSUPPORTED_ACCELERATION", "高清加速包未就绪，请选择标准画质或准备 768p 四步加速包。"));
    }
    Ok(())
}

pub(super) async fn packed_h3(
    settings: &generation::native::Settings,
    id: &Value,
) -> Result<Option<PackedH3>> {
    let Some(id @ ("minimax-h3" | catalog::REF2VA)) = id.as_str() else { return Ok(None) };
    let settings = settings.clone();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        let root = &settings.models_root;
        let python = || local_pack(&root.join(&id), &id);
        if id != adapters::H3_VIDEO {
            return python();
        }
        let sd_steps = adapters::h3_sd_steps(root);
        let h3_native = generation::native::ref2va_native::fl2va_runtime_ready(&settings);
        let h3_sla = h3_native && generation::native::ref2va_native::fl2va_sla_ready(&settings);
        let pack = adapters::Status::new(&settings).h3_python_ready(&id).then(python).flatten();
        if sd_steps.is_empty() && !h3_native { return pack; }
        let mut merged = pack.unwrap_or_default();
        merged.sd_steps = sd_steps;
        if h3_native {
            merged.h3_native = true;
            if !merged.steps.contains(&4) {
                merged.steps.insert(0, 4);
            }
            merged.lightvae = true;
            merged.sla = h3_sla;
        }
        Some(merged)
    }).await
        .map_err(|_| error(503, "NATIVE_STATUS_UNAVAILABLE", "读取本机 H3 配方失败，请重新检查"))
}

pub(super) fn validate(
    raw: &Value,
    size: Option<(u32, u32)>,
    pack: Option<&PackedH3>,
) -> Result<Value> {
    let id = raw["modelId"].as_str().unwrap_or("");
    let spec = video_model(id)?;
    supported(raw, spec)?;
    let explicit = raw.get("steps").or_else(|| raw.get("turboSteps"));
    let mut raw = raw.clone();
    if reference_hd(&raw) {
        require_reference_hd(pack)?;
        if explicit.is_some_and(|n| validation::integer(n) != Some(4)) {
            return Err(error(400, "UNSUPPORTED_ACCELERATION", "高清参考图使用 768p 四步采样，请切换到四步或自动。"));
        }
        raw["steps"] = json!(4);
    }
    if let Some(alias) = raw.as_object_mut().and_then(|body| body.remove("turboSteps")) {
        if id != adapters::H3_VIDEO || explicit.is_some_and(|steps| steps != &alias) {
            return Err(error(400, "INVALID_PARAMETER", "turboSteps 仅用于 MiniMax H3，须与 steps 一致"));
        }
        raw["steps"] = alias;
    }
    let wants_h3_native = id == adapters::H3_VIDEO
        && pack.is_some_and(|p| p.h3_native)
        && raw.get("steps").is_none_or(|s| validation::integer(s) == Some(4))
        && raw.get("h3Decoder").is_none_or(|d| matches!(d.as_str(), Some("auto" | "lightvae")))
        && raw.get("videoAttention").is_none_or(|a| matches!(a.as_str(), Some("auto" | "sdpa" | "h3-sol" | "h3-sla")));
    let sd_steps = if wants_h3_native {
        None
    } else {
        pack.filter(|_| adapters::h3_sd_compatible(&raw)).and_then(|pack| {
            match raw.get("steps") {
                Some(steps) => validation::integer(steps).filter(|n| pack.sd_steps.contains(n)),
                None if !pack.dwd || raw.get("h3Decoder").is_some()
                    || raw["duration"] == 3 || raw["duration"] == "3" => pack.sd_steps.first().copied(),
                None => None,
            }
        })
    };
    let mut sd_spec;
    let mut input = if let Some(steps) = sd_steps {
        sd_spec = spec.clone();
        sd_spec["durationFrames"] = spec["sdCpp"]["durationFrames"].clone();
        sd_spec["fps"] = spec["sdCpp"]["fps"].clone();
        raw["steps"] = json!(steps);
        validation::validate_for(&raw, size, Some(&sd_spec))?
    } else if wants_h3_native {
        sd_spec = spec.clone();
        sd_spec["durationFrames"] = spec["sdCpp"]["durationFrames"].clone();
        sd_spec["fps"] = spec["sdCpp"]["fps"].clone();
        raw["steps"] = json!(4);
        validation::validate_for(&raw, size, Some(&sd_spec))?
    } else {
        validation::validate_for(&raw, size, Some(spec))?
    };
    input["inferenceEngine"] = json!("native");
    if sd_steps.is_some() {
        input["nativeModelFormat"] = json!(adapters::H3_SD_FORMAT);
        input["h3Decoder"] = json!("original");
    } else if wants_h3_native {
        input["nativeModelFormat"] = spec["localPack"]["format"].clone();
        input["h3Decoder"] = json!("lightvae");
        input["h3VideoShift"] = json!(12);
    } else if let Some(pack) = pack.filter(|p| !p.steps.is_empty()) {
        if raw.get("steps").is_none() {
            let auto_dwd = pack.dwd && raw.get("h3Decoder").is_none()
                && !matches!(raw["videoAttention"].as_str(), Some("h3-sla" | "h3-fused"));
            input["steps"] = json!(if raw["h3Decoder"] == "dwd" || auto_dwd { 2 } else { pack.steps[0] });
        }
        input["h3Decoder"] = raw.get("h3Decoder").cloned()
            .unwrap_or_else(|| json!(if input["steps"] == 2 { "dwd" } else if pack.lightvae { "lightvae" } else { "original" }));
        input["h3VideoShift"] = if reference_hd(&input) {
            spec["referenceHd"]["videoShift"].clone()
        } else {
            json!(if id != catalog::REF2VA && input["steps"] == 4 && input["videoAttention"] != "h3-fused" { 6 } else { 12 })
        };
        input["nativeModelFormat"] = spec["localPack"]["format"].clone();
    }
    Ok(input)
}
pub(super) fn video_model(id: &str) -> Result<&'static Value> {
    adapters::model(id)
        .filter(|m| m["media"] == "video")
        .ok_or_else(|| {
            error(
                501,
                "NATIVE_VIDEO_UNSUPPORTED",
                "该模型尚无原生视频适配；不会回退 ComfyUI",
            )
        })
}
fn supported(input: &Value, spec: &Value) -> Result<()> {
    validation::validate_frames(input, spec)?;
    let reference = spec["workflow"] == "ref2va";
    if reference && input["aspectRatio"] == "original" {
        return Err(error(400, "INVALID_PARAMETER", "参考图模式请选横屏、竖屏或方形画幅。"));
    }
    let references = validation::reference_images(input, reference, reference, true)?;
    if reference {
        if input["steps"] == 2 || input["h3Decoder"] == "dwd"
            || input["videoAttention"].as_str().is_some_and(|mode| mode.starts_with("h3-")) {
            return Err(error(400, "UNSUPPORTED_ACCELERATION", "Ref2VA 支持标准 20 步和已导入的 Ref2VA Turbo 4/8 步，不支持 DWD、Sol、SLA 或 FL2VA 融合权重。"));
        }
        if let Some(prompt) = input["prompt"].as_str() {
            static PICTURE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
                regex::Regex::new(r"(?i)<Picture ([0-9]+)>").unwrap());
            if let Some(tag) = PICTURE.captures_iter(prompt).find(|tag|
                !tag[1].parse::<usize>().is_ok_and(|index| (1..=references.len()).contains(&index))) {
                return Err(error(400, "INVALID_PARAMETER", format!("{} 没有对应的参考图。", &tag[0])));
            }
        }
    }
    if spec["runner"] == "wan-a14b-sd" && !validation::present(&input["image"]) {
        return Err(error(400, "MODEL_INPUT_MODE", "Wan A14B 图生视频需要首帧。"));
    }
    for (key, kind, mime, label) in [
        ("drivingVideo", "video", "video/mp4", "动作视频"),
        ("drivingAudio", "audio", "audio/wav", "配音 WAV"),
    ] {
        if spec["drivingInput"] == kind {
            if !input["image"].as_str().is_some_and(|name| inputs::valid_name(name, false))
                || input[key].as_str().and_then(inputs::driver_mime) != Some(mime) {
                return Err(error(400, "MODEL_INPUT_MODE", format!("此模型需要角色图片和{label}")));
            }
        } else if input.get(key).is_some() {
            return Err(error(400, "MODEL_INPUT_MODE", format!("所选模型不接收{label}")));
        }
    }
    if validation::present(&input["lastFrame"]) && !validation::present(&input["image"]) {
        return Err(error(
            400,
            "MODEL_INPUT_MODE",
            "首尾帧模式需要同时提供首帧和尾帧",
        ));
    }
    for (key, label) in [("dialogue", "独立对白"), ("dialogueLang", "对白语言"), ("shotSize", "独立景别")] {
        if validation::present(&input[key]) {
            return Err(error(
                501,
                "NATIVE_VIDEO_UNSUPPORTED",
                format!("所选原生模型不支持{label}（{key}）参数，请在镜头描述中表达。"),
            ));
        }
    }
    if input.get("promptRecipe").is_none()
        && spec["negative"] != true
        && input["negative"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
    {
        return Err(error(
            400,
            "NATIVE_VIDEO_UNSUPPORTED",
            "所选模型的配方不接受负向提示词",
        ));
    }
    Ok(())
}
pub(super) fn normalize(mut input: Value, pack: Option<&PackedH3>) -> Result<Value> {
    if input["inferenceEngine"] != "native" {
        return Err(error(
            409,
            "TASK_RESUME_UNSAFE",
            "旧视频配方没有原生引擎身份，请重新创建任务",
        ));
    }
    let id = input["modelId"].as_str().unwrap_or("");
    let spec = video_model(id)?;
    supported(&input, spec)?;
    let sd_cpp = id == adapters::H3_VIDEO && input["nativeModelFormat"] == adapters::H3_SD_FORMAT;
    let h3_native_job = id == adapters::H3_VIDEO
        && pack.is_some_and(|p| p.h3_native)
        && input["nativeModelFormat"] == spec["localPack"]["format"]
        && input["steps"] == 4
        && input["h3Decoder"] == "lightvae";
    let sd = &spec["sdCpp"];
    let use_sd_grid = sd_cpp || h3_native_job;
    let pack = pack.filter(|p| !p.steps.is_empty() || sd_cpp);
    let reference = spec["workflow"] == "ref2va";
    if reference && pack.is_none() {
        return Err(error(503, "VIDEO_REFERENCE_UNAVAILABLE", "请在控制室准备 MiniMax H3 参考图原生权重和运行环境。"));
    }
    let format = pack.map(|_| &spec["localPack"]["format"]);
    if sd_cpp {
        if !adapters::h3_sd_compatible(&input)
            || !pack.is_some_and(|p| input["steps"].as_u64().is_some_and(|n| p.sd_steps.contains(&n)))
        {
            return Err(error(409, "TASK_RESUME_UNSAFE", "所选 MiniMax H3 原生 Turbo 配方未就绪"));
        }
    } else if input.get("nativeModelFormat") != format {
        return Err(error(409, "TASK_RESUME_UNSAFE", "此任务保存的模型配方与本机视频权重不匹配，请核对所选模型"));
    }
    let wants_dwd = spec["family"] == "minimax-h3" && (input["steps"] == 2 || input["h3Decoder"] == "dwd");
    if wants_dwd {
        if !pack.is_some_and(|p| p.dwd) {
            return Err(error(400, "UNSUPPORTED_ACCELERATION", "本机尚未验证 pi-H3 DWD 两步权重，请先导入加速包。"));
        }
        if input["steps"] != 2 || input["h3Decoder"] != "dwd"
            || matches!(input["videoAttention"].as_str(), Some("h3-sla" | "h3-fused")) {
            return Err(error(400, "UNSUPPORTED_ACCELERATION", "pi-H3 DWD 需要 2 步，不能搭配 Turbo 解码器、SLA 或融合权重。"));
        }
    } else if reference_hd(&input) {
        require_reference_hd(pack)?;
        let hd = &spec["referenceHd"];
        let canvas = &hd["canvases"][input["aspectRatio"].as_str().unwrap_or("")];
        if input["steps"] != 4 || input["h3VideoShift"] != hd["videoShift"]
            || !canvas.is_array() || input["width"] != canvas[0] || input["height"] != canvas[1] {
            return Err(error(409, "TASK_RESUME_UNSAFE", "此任务与高清参考图配方不匹配，请重新选择画质。"));
        }
    } else if let Some(options) = pack.filter(|_| !sd_cpp).map(|p| &p.steps)
        && !input["steps"].as_u64().is_some_and(|n| options.contains(&n))
    {
        let supported = options.iter().map(u64::to_string).collect::<Vec<_>>().join(" 或 ");
        return Err(error(400, "INVALID_PARAMETER", format!("本机 H3 已准备 {supported} 步的配方，请调整生成步数")));
    }
    match input.get("videoAttention").map(Value::as_str) {
        None => input["videoAttention"] = json!("auto"),
        Some(Some("auto" | "sdpa" | "sage" | "flash2")) => {}
        Some(Some("h3-sol")) if pack.is_some() && !reference => {}
        Some(Some("h3-sla")) if pack.is_some_and(|p| p.sla) && input["steps"] == 4 => {}
        Some(Some("h3-sla")) => return Err(error(400, "UNSUPPORTED_ACCELERATION", "SLA 加速需要本机的 H3 四步 SLA 权重")),
        Some(Some("h3-fused")) if pack.is_some_and(|p| p.fused) && input["steps"] == 4 => {}
        Some(Some("h3-fused")) => return Err(error(400, "UNSUPPORTED_ACCELERATION", "社区融合加速需要本机的 Fused Turbo 权重及四步配方")),
        _ => return Err(error(400, "INVALID_PARAMETER", "未知的原生视频注意力选项")),
    }
    match input.get("h3Decoder").map(Value::as_str) {
        None => {} // Older tasks used the original decoder.
        Some(Some("original")) if pack.is_some() => {}
        Some(Some("lightvae")) if pack.is_some_and(|p| p.lightvae) => {}
        Some(Some("dwd")) if wants_dwd => {}
        _ => return Err(error(400, "UNSUPPORTED_ACCELERATION", "所选 H3 视频解码器在本机未就绪")),
    }
    if pack.is_some() && !sd_cpp && !reference_hd(&input) {
        // Jobs saved by the original importer used 12 for both adapter releases.
        if input.get("h3VideoShift").is_none() { input["h3VideoShift"] = json!(12); }
        if !matches!(input["h3VideoShift"].as_u64(), Some(12))
            && !(!reference && input["steps"] == 4 && input["h3VideoShift"] == 6) {
            return Err(error(409, "TASK_RESUME_UNSAFE", "H3 视频采样参数与保存的配方不符"));
        }
    }
    if spec["attentionModes"].as_array().is_some_and(|modes| !modes.contains(&input["videoAttention"])) {
        return Err(error(400, "UNSUPPORTED_ACCELERATION", "所选注意力内核与此模型不兼容"));
    }
    for key in ["width", "height"] {
        if !input[key].as_u64().is_some_and(|n| {
            (spec["minSize"].as_u64().unwrap_or(512)..=spec["maxSize"].as_u64().unwrap())
                .contains(&n)
                && n % spec["alignment"].as_u64().unwrap() == 0
        }) {
            return Err(error(
                400,
                "INVALID_PARAMETER",
                "原生视频宽高不符合所选版本的范围/对齐要求",
            ));
        }
    }
    if !input["steps"]
        .as_u64()
        .is_some_and(|n| (spec["minSteps"].as_u64().unwrap_or(1)..=100).contains(&n))
        || &input["fps"] != if use_sd_grid { &sd["fps"] } else { &spec["fps"] }
        || input["cfg"] != spec["cfg"]
        || (spec["distilled"] == true && !spec["stepOptions"].as_array()
            .map_or(input["steps"] == spec["steps"], |options| options.contains(&input["steps"])))
        || !use_sd_grid && !input["frames"].as_u64().is_some_and(|n| {
            (spec["minFrames"].as_u64().unwrap()..=spec["maxFrames"].as_u64().unwrap()).contains(&n)
                && (n - spec["frameOffset"].as_u64().unwrap())
                    % spec["frameMultiple"].as_u64().unwrap()
                    == 0
        })
        || input["duration"]
            .as_u64()
            .and_then(|n| (if use_sd_grid { sd } else { spec })["durationFrames"][n.to_string()].as_u64())
            .is_none_or(|capacity| match input.get("audioFrames") {
                Some(frames) => spec["runner"] != "musetalk-native" || frames != &input["frames"]
                    || frames.as_u64().is_none_or(|n| n > capacity),
                None => input["frames"] != capacity,
            })
    {
        return Err(error(
            400,
            "INVALID_PARAMETER",
            "原生视频帧数/步数/帧率/引导配方不匹配",
        ));
    }
    if let Some(canvases) = spec["canvases"].as_object() {
        if input["quality"] != "standard"
            || !canvases
                .values()
                .any(|c| c[0] == input["width"] && c[1] == input["height"])
        {
            return Err(error(
                400,
                "INVALID_PARAMETER",
                "所选模型仅支持声明的标准画布",
            ));
        }
    }
    if reference && !reference_hd(&input) && (!spec["qualities"].as_array().is_some_and(|qualities| qualities.contains(&input["quality"]))
        || catalog::constants()["QUALITIES"][input["quality"].as_str().unwrap_or("")]["sizes"]
            .get(input["aspectRatio"].as_str().unwrap_or("")).is_none_or(|size|
                size["width"] != input["width"] || size["height"] != input["height"])) {
        return Err(error(400, "INVALID_PARAMETER", "参考图画幅与所选画质不匹配，请重新选择。"));
    }
    if spec["runner"] == "wan-a14b-sd"
        && (input["wanResolution"] == 720 || input["width"].as_u64().unwrap() * input["height"].as_u64().unwrap() >= 960 * 960)
        && input["duration"].as_u64().unwrap() > u64::from(crate::studio_workflows::WAN_720_MAX_SECONDS)
    {
        return Err(error(400, "INVALID_PARAMETER", crate::studio_workflows::WAN_720_DURATION_LIMIT));
    }
    input["family"] = spec["family"].clone();
    input["mediaKind"] = json!("video");
    input["nativeAdapterVersion"] = json!(1);
    input["validation"] = json!("待主力机验证");
    // Zero means unknown to existing clients; never reuse Comfy timing estimates.
    input["estimatedSeconds"] = json!(0);
    input["sampler"] = if wants_dwd { json!("pi-flow-v2") } else { spec["sampler"].clone() };
    input["scheduler"] = json!(if wants_dwd { "pi-flow-v2-dx-grid" } else { "model-config" });
    input["audio"] = spec["audio"].clone();
    input["encodedDuration"] =
        json!(input["frames"].as_f64().unwrap() / input["fps"].as_f64().unwrap());
    Ok(input)
}
pub(super) async fn status(backend: &generation::Service) -> Result<Value> {
    let settings = backend.native_settings()?;
    let models = tokio::task::spawn_blocking(move || {
        let runtime = adapters::Status::new(&settings);
        let mut models = Vec::new();
        // Keep familiar models in the original order, then include native-only entries.
        let catalog = catalog::constants()["MODEL_CATALOG"].as_array().unwrap();
        let specs = adapters::manifest()["models"].as_object().unwrap();
        let existing = catalog.iter().filter_map(|item| item["id"].as_str());
        let extra = specs.keys().map(String::as_str).filter(|id| catalog::model(id).is_none());
        for id in existing.chain(extra) {
            let Some(spec) = specs.get(id).filter(|s| s["media"] == "video") else { continue };
            let mut status = runtime.model(id);
            status["executable"] = json!(true);
            status["durations"] = json!([2, 3, 5, 10, 15].into_iter().filter(|s| status["durationFrames"].get(s.to_string()).is_some()).collect::<Vec<_>>());
            status["qualities"] = if let Some(qualities) = spec.get("qualities") { qualities.clone() }
                else if spec["canvases"].is_object() { json!(["standard"]) } else { json!(["fast", "standard", "fine"]) };
            status["supportsNegative"] = spec["negative"].clone();
            status["supportsGeneratedAudio"] = json!(prompt_compiler::supports_audio(spec));
            if spec["runner"] == "musetalk-native" {
                status["supportsGeneratedAudio"] = json!(false);
            }
            for key in ["drivingInput", "attentionModes"] {
                if let Some(value) = spec.get(key)
                    && !(key == "attentionModes" && status["h3NativeReady"] == true)
                {
                    status[key] = value.clone();
                }
            }
            let reason = status["unavailableReason"].as_str().unwrap_or("").to_owned();
            status["reason"] = json!(reason);
            status["tier"] = json!(if status["available"] == true { "本机文件就绪" } else { "待准备" });
            status["summary"] = json!(match spec["drivingInput"].as_str() {
                Some("video") => "让角色跟随参考视频的动作",
                Some("audio") => "让角色跟随配音说话",
                _ if spec["audio"] == true => "原生生成视频与音轨",
                _ => "原生生成无声视频",
            });
            status["remaining"] = adapters::manifest()["pendingVideo"][id].clone();
            if matches!(id, adapters::H3_VIDEO | catalog::REF2VA)
                && (id == catalog::REF2VA || runtime.h3_python_ready(id))
                && let Some(pack) = local_pack(&settings.models_root.join(id), id)
            {
                let steps = &pack.steps;
                status["h3LightVae"] = json!(pack.lightvae);
                if id == "minimax-h3" { status["h3Dwd"] = json!(pack.dwd); }
                status["attentionModes"] = json!(spec["localPack"]["attentionModes"].as_array().unwrap()
                    .iter().filter(|mode| (**mode != "h3-sla" || pack.sla) && (**mode != "h3-fused" || pack.fused)).collect::<Vec<_>>());
                if pack.dwd {
                    status["label"] = json!("MiniMax H3 · pi-H3 DWD / Turbo");
                    status["defaults"]["sampler"] = json!("pi-flow-v2");
                    status["defaults"]["scheduler"] = json!("pi-flow-v2-dx-grid");
                } else if let Some(label) = spec["localPack"]["label"].as_str() {
                    status["label"] = json!(label);
                }
                status["defaults"]["steps"] = json!(if pack.dwd { 2 } else { steps[0] });
                status["summary"] = json!(if id == catalog::REF2VA { "用 1–9 张参考图生成画面与音轨" }
                    else if pack.dwd { "原生音视频，默认使用 pi-H3 DWD 两步生成" }
                    else if steps.contains(&8) { "原生音视频，可选 4 步或 8 步" } else { "原生音视频，4 步生成" });
                if id == catalog::REF2VA {
                    if pack.reference_hd {
                        status["h3HdCanvases"] = spec["referenceHd"]["canvases"].clone();
                    }
                    status["turboSteps"] = json!(steps.iter().filter(|&&n| n == 4 || n == 8).collect::<Vec<_>>());
                    status["h3StandardSteps"] = spec["steps"].clone();
                }
            }
            if id == catalog::REF2VA && status.get("h3HdCanvases").is_none() {
                status["qualities"].as_array_mut().unwrap().retain(|q| q != "fine");
            }
            if spec["runner"] == "wan-a14b-sd" {
                status["summary"] = json!("单张首帧或首尾帧，双专家 LightX2V，分块视频解码");
                status["turboSteps"] = spec["stepOptions"].clone();
                status["resolutions"] = json!([480,720]);
            }
            let environment = match spec["runner"].as_str() {
                _ if status["engine"] == "huiyu-h3" => "H3 CUDA 原生视频执行器",
                _ if status["engine"] == "sd-cpp" => "sd.cpp 原生视频执行器",
                _ if id == catalog::REF2VA && status["ref2vaNativeReady"] == true && status["zeroPython"] == true => {
                    "H3 CUDA 原生视频执行器"
                }
                Some("longcat-avatar") => "LongCat-Avatar 独立环境与官方源码",
                Some("wan-a14b-sd") => "sd.cpp CUDA 原生视频执行器",
                _ => "独立 adapters Python 环境",
            };
            let mut requirements = vec![environment.to_owned(), format!("{id}/ 完整模型目录"), "本机 ffmpeg".to_owned()];
            let mut missing = if status["available"] == true { Vec::new() } else { vec![reason] };
            if id == catalog::REF2VA && let Some(files) = spec["localPack"]["files"].as_array() {
                for asset in files {
                    let path = asset["path"].as_str().unwrap();
                    let name = format!("{id}/{path}");
                    if !std::fs::metadata(settings.models_root.join(&name)).is_ok_and(|meta|
                        meta.is_file() && Some(meta.len()) == asset["bytes"].as_u64()) {
                        missing.push(name.clone());
                    }
                    requirements.push(name);
                }
            }
            status["requirements"] = json!(requirements);
            status["missing"] = json!(missing);
            models.push(status);
        }
        models
    })
    .await
    .map_err(|_| error(503, "NATIVE_STATUS_UNAVAILABLE", "原生视频目录检查未完成"))?;
    let qualities = catalog::constants()["QUALITIES"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(id, q)| {
            let sizes = q["sizes"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(id, s)| {
                    (
                        id.clone(),
                        json!(format!("{} × {}", s["width"], s["height"])),
                    )
                })
                .collect::<serde_json::Map<_, _>>();
            json!({"id":id,"label":q["label"],"summary":"","sizes":sizes})
        })
        .collect::<Vec<_>>();
    let default = models.iter().find(|model| {
        model["available"] == true && model["modes"].as_array()
            .is_some_and(|modes| modes.iter().any(|mode| mode == "text"))
    }).or_else(|| models.iter().find(|model| model["id"] == "wan2.2-ti2v-5b"))
      .ok_or_else(|| error(503, "NATIVE_STATUS_UNAVAILABLE", "缺少原生视频模型清单"))?;
    Ok(
        json!({"engine":"native","provider":"native","readiness":"files-only","validation":"待主力机验证",
        "online":models.iter().any(|m| m["available"]==true),"models":models,"pending":backend.pending(),"maxPending":generation::native::MAX_PENDING,
        "defaults":{"modelId":default["id"],"aspectRatio":"landscape","duration":default["durations"][0],"camera":"still","motion":"subtle","quality":"standard","steps":default["defaults"]["steps"]},
        "qualities":qualities,"t8":{"available":false,"reason":"原生适配未接入 H3 T8"}}),
    )
}
