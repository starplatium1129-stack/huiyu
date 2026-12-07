//! Native MangaScreen; optional model steps never route through ComfyUI.
use super::*;
use generation::native::{Plan, Settings, adapters, manga_line_onnx};
use std::path::Path;
use std::sync::{LazyLock, Mutex};

static MANIFEST: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../tools/inference/manga-screen.json"))
        .expect("bundled MangaScreen contract")
});
const KEYS: &[&str] = &[
    "operation",
    "initImage",
    "penLines",
    "levels",
    "finish",
    "panel",
    "rewrite",
    "autoLines",
    "penLinesPolarity",
    "penLinesFit",
];
const LINE_SETUP: &str = "请在控制室的「辅助模型与 LoRA」准备 MangaLine 漫画线稿（manga-line-extraction-onnx），同时安装 ONNX Runtime。";

pub(super) fn validate(raw: &Value) -> Result<Value> {
    let object = raw
        .as_object()
        .ok_or_else(|| error("INVALID_BODY", "请求体必须为对象"))?;
    if object.keys().any(|key| !KEYS.contains(&key.as_str())) {
        return Err(error(
            "UNKNOWN_PARAMETER",
            "漫画处理仅接受操作、输入图、线稿来源/极性/对齐、重绘与对应参数组",
        ));
    }
    let operation = raw
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("lite");
    if raw.get("operation").is_some_and(|v| !v.is_string()) {
        return Err(error("INVALID_PARAMETER", "operation 必须为文本"));
    }
    let groups = MANIFEST["operations"][operation]
        .as_array()
        .ok_or_else(|| error("INVALID_PARAMETER", "未知漫画处理操作"))?;
    let image = raw["initImage"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error("INVALID_PARAMETER", "漫画处理需要已上传的 initImage"))?;
    let pen = match raw.get("penLines") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() && groups.iter().any(|v| v == "finish") => {
            Some(s.as_str())
        }
        _ => {
            return Err(error(
                "INVALID_PARAMETER",
                "penLines 仅用于 finish/lite/comic，需为已上传的线稿；黑白极性由 penLinesPolarity 指定",
            ));
        }
    };
    let mut result = json!({"operation":operation,"initImage":image,"penLines":pen,"family":"manga-screen",
        "processorId":"manga-screen","processorRevision":MANIFEST["revision"],"processorVersion":MANIFEST["schemaVersion"],
        "inferenceEngine":"native","device":"cpu","validation":MANIFEST["validation"]});
    for (key, choices) in [
        ("penLinesPolarity", ["white-on-black", "black-on-white"]),
        ("penLinesFit", ["stretch", "exact"]),
    ] {
        if pen.is_some() {
            let value = raw.get(key).unwrap_or(&Value::Null);
            let selected = if value.is_null() && raw.get(key).is_none() {
                choices[0]
            } else {
                value
                    .as_str()
                    .filter(|v| choices.contains(v))
                    .ok_or_else(|| error("INVALID_PARAMETER", format!("未知 {key}")))?
            };
            result[key] = json!(selected);
        } else if raw.get(key).is_some() {
            return Err(error(
                "INVALID_PARAMETER",
                format!("{key} 需要外部 penLines"),
            ));
        }
    }
    for (group, schema) in MANIFEST["parameters"].as_object().unwrap() {
        if !groups.iter().any(|g| g == group) {
            if raw.get(group).is_some() {
                return Err(error(
                    "INVALID_PARAMETER",
                    format!("{operation} 不使用 {group} 参数"),
                ));
            }
            continue;
        }
        let supplied = raw
            .get(group)
            .map(|v| {
                v.as_object()
                    .ok_or_else(|| error("INVALID_PARAMETER", "参数组必须为对象"))
            })
            .transpose()?;
        let schema = schema.as_object().unwrap();
        if supplied.is_some_and(|m| m.keys().any(|k| !schema.contains_key(k))) {
            return Err(error("UNKNOWN_PARAMETER", format!("未知 {group} 参数")));
        }
        let mut values = serde_json::Map::new();
        for (key, rule) in schema {
            let value = supplied
                .and_then(|s| s.get(key))
                .unwrap_or(&rule["default"]);
            let valid = if let Some(choices) = rule["choices"].as_array() {
                choices.contains(value)
            } else {
                value.as_f64().is_some_and(|v| {
                    v.is_finite()
                        && v >= rule["min"].as_f64().unwrap()
                        && v <= rule["max"].as_f64().unwrap()
                        && (rule["integer"] != true || value.as_u64().is_some())
                })
            };
            if !valid {
                return Err(error(
                    "INVALID_PARAMETER",
                    format!("{group}.{key} 超出支持范围"),
                ));
            }
            values.insert(key.clone(), value.clone());
        }
        result[group] = Value::Object(values);
    }
    if groups.iter().any(|v| v == "levels")
        && result["levels"]["white"].as_f64() <= result["levels"]["black"].as_f64()
    {
        return Err(error("INVALID_PARAMETER", "levels.white 必须大于 black"));
    }
    if groups.iter().any(|v| v == "finish")
        && (result["finish"]["white_point"].as_f64() <= result["finish"]["black_point"].as_f64()
            || result["finish"]["dark_tone"].as_f64() < result["finish"]["light_tone"].as_f64())
    {
        return Err(error(
            "INVALID_PARAMETER",
            "white_point 必须大于 black_point，dark_tone 不小于 light_tone",
        ));
    }
    models::parameters(raw, &mut result)?;
    Ok(result)
}
pub(super) fn normalize(input: &Value) -> Result<Value> {
    if input["inferenceEngine"] != "native"
        || input["processorVersion"] != MANIFEST["schemaVersion"]
        || input["processorRevision"] != MANIFEST["revision"]
    {
        return Err(ApiError::new(
            409,
            "TASK_RESUME_UNSAFE",
            "漫画处理配方版本已改变，请重新创建任务",
        ));
    }
    let raw = KEYS
        .iter()
        .filter_map(|key| input.get(*key).map(|v| ((*key).to_owned(), v.clone())))
        .collect();
    let result = validate(&Value::Object(raw))?;
    if ["rewriteModelRevision", "lineartRevision"]
        .iter()
        .any(|key| input[*key] != result[*key])
    {
        return Err(ApiError::new(
            409,
            "TASK_RESUME_UNSAFE",
            "漫画模型版本已改变，请重新创建任务",
        ));
    }
    Ok(result)
}
fn rewrite_resources(models_root: &Path, id: &str) -> Result<PathBuf> {
    if id != MANIFEST["rewrite"]["defaultModel"].as_str().unwrap() {
        return Err(ApiError::new(409, "MANGA_REWRITE_MODEL_UNSUPPORTED",
            "此漫画配方使用旧版 BF16 模型，请在漫画编辑器选择 QWEN-Manga Turbo INT8 后重新提交。"));
    }
    adapters::checked_sd_cpp_model_dir(models_root, id).map_err(|reason| ApiError::new(
        503, "MANGA_REWRITE_MODEL_MISSING",
        format!("{}（控制室 → 绘图与模型 → QWEN-Manga Turbo INT8）。", reason.trim_end_matches('。')),
    ))
}

fn prepared_model_dir(settings: &Settings, input: &Value) -> Result<PathBuf> {
    if input["autoLines"] == true && !manga_line_onnx::available(&settings.models_root) {
        return Err(ApiError::new(503, "MANGA_LINE_MODEL_MISSING", LINE_SETUP));
    }
    input["rewrite"]["modelId"].as_str().map(|id| rewrite_resources(&settings.models_root, id))
        .unwrap_or_else(|| Ok(PathBuf::new()))
}

pub(super) async fn plan(
    runtime: &Settings,
    input: Value,
    originals: &[inputs::Original],
) -> Result<Plan> {
    let input = normalize(&input)?;
    let settings = runtime.clone();
    let model_dir = {
        let settings = settings.clone();
        let input = input.clone();
        tokio::task::spawn_blocking(move || prepared_model_dir(&settings, &input)).await
            .map_err(|_| ApiError::new(503, "MANGA_RESOURCE_CHECK_FAILED", "漫画资源读取未完成，请重试"))??
    };
    let source = |key: &str| -> Result<Option<generation::native::InputFile>> {
        input[key]
            .as_str()
            .map(|name| {
                originals
                    .iter()
                    .find(|o| o.name == name)
                    .map(|o| o.input.clone())
                    .ok_or_else(|| error("TASK_INPUT_MISSING", "缺少受保护的漫画输入图像"))
            })
            .transpose()
    };
    let init_image = Mutex::new(source("initImage")?);
    let pen_lines = Mutex::new(source("penLines")?);
    Ok(Plan {
        sd_cpp: input["rewrite"].is_object(),
        input: input.into(),
        settings,
        model_dir,
        mask_model_dir: None,
        upscale_model_path: None,
        init_image,
        reference_images: Mutex::new(vec![]),
        last_frame: Mutex::new(None),
        driving_media: Mutex::new(None),
        pen_lines,
        mask_image: Mutex::new(None),
        sketch_image: Mutex::new(None),
        sketch_model_path: None,
        loras: vec![],
    })
}
pub(super) async fn status(backend: &generation::Service) -> Result<Value> {
    let runtime = backend.native_settings()?;
    let capabilities = tokio::task::spawn_blocking(move || models::status(&runtime))
        .await
        .map_err(|_| ApiError::new(503, "MANGA_RESOURCE_CHECK_FAILED", "漫画模型状态读取未完成"))?;
    Ok(status_view(capabilities, backend.pending()))
}

fn status_view(capabilities: Value, pending: usize) -> Value {
    json!({"provider":"native","engine":"native","processor":*MANIFEST,"online":true,
        "available":true,"unavailableReason":null,"readiness":"files-only",
        "validation":MANIFEST["validation"],"generationVerified":false,"performanceVerified":false,
        "pending":pending,"maxPending":generation::native::MAX_PENDING,
        "defaults":{"operation":"lite"},"capabilities":capabilities})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manga_status_offers_lite_without_python_or_models_and_adds_onnx_lineart() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        let status = status_view(models::status(&settings), 0);
        assert_eq!(status["online"], true);
        assert_eq!(status["available"], true);
        assert_eq!(status["defaults"]["operation"], "lite");
        assert_eq!(status["capabilities"]["lineart"]["available"], false);
        crate::onnx_runtime::test_installation(&settings.models_root);
        let model = crate::onnx_runtime::auxiliary_model("manga-line-extraction-onnx");
        let graph = model.files.iter().find(|file| file.path.ends_with(".onnx")).unwrap();
        let path = settings.models_root.join(&graph.path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::File::create(path).unwrap().set_len(graph.bytes).unwrap();
        let status = status_view(models::status(&settings), 0);
        assert_eq!(status["online"], true);
        assert_eq!(status["capabilities"]["lineart"]["available"], true);
        assert_eq!(status["capabilities"]["lineart"]["runtime"], "onnx");
        assert_eq!(status["defaults"]["operation"], "lite");
    }

    #[test]
    fn missing_native_manga_resources_match_status_and_admission() {
        let temp = tempfile::tempdir().unwrap();
        let settings = Settings::discovered(temp.path()).0;
        let status = models::status(&settings);
        let lite = json!({"operation":"lite"});
        assert!(prepared_model_dir(&settings, &lite).unwrap().as_os_str().is_empty());
        let error = prepared_model_dir(&settings, &json!({"autoLines":true})).unwrap_err();
        assert_eq!(error.code, "MANGA_LINE_MODEL_MISSING");
        assert_eq!(status["lineart"]["unavailableReason"], error.message);
        for (id, code) in [("qwen-image-2.1-manga-int8", "MANGA_REWRITE_MODEL_MISSING"),
            ("qwen-image-2.1-turbo", "MANGA_REWRITE_MODEL_UNSUPPORTED")] {
            let error = prepared_model_dir(&settings, &json!({"rewrite":{"modelId":id}})).unwrap_err();
            assert_eq!(error.code, code);
            let model = status["rewrite"].as_array().unwrap().iter().find(|model| model["id"] == id).unwrap();
            assert_eq!(model["unavailableReason"], error.message);
            assert_eq!(model["available"], false);
        }
    }

    #[test]
    fn manga_rewrite_uses_sd_cpp_files_without_any_python_receipt() {
        use adapters::sd_cpp_test_files;
        let temp = tempfile::tempdir().unwrap();
        let settings = Settings::discovered(temp.path()).0;
        let id = MANIFEST["rewrite"]["defaultModel"].as_str().unwrap();
        let runner = sd_cpp_test_files::runtime(&settings.models_root);
        sd_cpp_test_files::model_assets(&settings.models_root, id);
        let input = json!({"rewrite":{"modelId":id}});
        assert_eq!(prepared_model_dir(&settings, &input).unwrap(), settings.models_root.join(id).canonicalize().unwrap());
        std::fs::write(runner.join("unexpected.dll"), b"extra").unwrap();
        assert_eq!(prepared_model_dir(&settings, &input).unwrap_err().code, "MANGA_REWRITE_MODEL_MISSING");
    }
}

/// Optional model steps share the native adapter boundary and GPU admission.
mod models {
    use super::*;

    pub(super) fn parameters(raw: &Value, result: &mut Value) -> Result<()> {
        let line_only = result["operation"] == "lineart";
        let auto = match raw.get("autoLines") {
            None => line_only,
            Some(Value::Bool(value)) => *value,
            _ => return Err(error("INVALID_PARAMETER", "autoLines 必须为布尔值")),
        };
        let has_finish = result.get("finish").is_some();
        let rewrite = raw.get("rewrite").filter(|v| !v.is_null());
        if line_only && (!auto || rewrite.is_some()) {
            return Err(error(
                "INVALID_PARAMETER",
                "仅提取线稿须启用自动提取，不能组合 Qwen 重绘",
            ));
        }
        if (auto && !line_only || rewrite.is_some()) && !has_finish {
            return Err(error(
                "INVALID_PARAMETER",
                "模型步骤需要包含网点与线条的处理方式",
            ));
        }
        if result["penLines"].is_string() && (auto || rewrite.is_some()) {
            return Err(error(
                "INVALID_PARAMETER",
                "外部线稿不能与自动线稿或 Qwen 重绘组合",
            ));
        }
        result["autoLines"] = json!(auto);
        if auto {
            result["lineartRevision"] = MANIFEST["lineart"]["revision"].clone();
        }
        if let Some(rewrite) = rewrite {
            let keys = ["modelId", "prompt", "width", "height", "seed"];
            if result.get("levels").is_some()
                || rewrite
                    .as_object()
                    .is_none_or(|v| v.keys().any(|k| !keys.contains(&k.as_str())))
            {
                return Err(error(
                    "INVALID_PARAMETER",
                    "Qwen 重绘使用 comic/finish；仅接受 modelId、prompt、width、height、seed",
                ));
            }
            if !MANIFEST["rewrite"]["models"]
                .as_array()
                .unwrap()
                .contains(&rewrite["modelId"])
            {
                return Err(error(
                    "INVALID_PARAMETER",
                    "漫画重绘仅接入 Qwen-Image 2.1 / Turbo",
                ));
            }
            let validated = super::super::native_adapters::validate_manga_rewrite(rewrite)?;
            if validated["width"].as_u64().unwrap() * validated["height"].as_u64().unwrap()
                > MANIFEST["rewrite"]["maxPixels"].as_u64().unwrap()
            {
                return Err(error("INVALID_PARAMETER", "重绘尺寸超过漫画画幅上限"));
            }
            result["rewrite"] = Value::Object(
                keys.iter()
                    .map(|key| ((*key).into(), validated[*key].clone()))
                    .collect(),
            );
            let spec = adapters::model(validated["modelId"].as_str().unwrap()).unwrap();
            result["rewriteModelRevision"] = spec["revision"].clone();
            result["rewriteSteps"] = spec["steps"].clone();
            result["rewriteCfg"] = spec["cfg"].clone();
            result["device"] = json!("cuda+cpu");
        }
        Ok(())
    }

    pub(super) fn status(settings: &Settings) -> Value {
        let onnx = manga_line_onnx::available(&settings.models_root);
        json!({"rewrite":MANIFEST["rewrite"]["models"].as_array().unwrap().iter()
            .map(|id| {
                let model = adapters::model(id.as_str().unwrap()).unwrap();
                let issue = rewrite_resources(&settings.models_root, id.as_str().unwrap()).err();
                json!({"id":id,"available":issue.is_none(),"unavailableReason":issue.map(|error| error.message),
                    "licenseUrl":model["licenseUrl"],"defaults":{"steps":model["steps"]},
                    "zeroPython":id == &MANIFEST["rewrite"]["defaultModel"],
                    "setupModelId":MANIFEST["rewrite"]["defaultModel"]})
            }).collect::<Vec<_>>(),
            "lineart":{"available":onnx,"unavailableReason":(!onnx).then_some(LINE_SETUP),"readiness":"files-only",
                "device":if onnx { manga_line_onnx::device(&settings.models_root) } else { "cpu" },
                "runtime":"onnx",
                "validation":"主力机已验证"},"memoryPolicy":settings.adapter_memory_policy})
    }
}
