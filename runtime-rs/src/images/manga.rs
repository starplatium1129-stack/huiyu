//! Native MangaScreen; optional model steps never route through ComfyUI.
use super::*;
use generation::native::{Plan, Settings, manga_line_onnx};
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
const FILES: &[&str] = &[
    "manga_worker.py",
    "manga_contract.py",
    "manga_screen.py",
    "manga-screen.json",
    "MANGASCREEN_LICENSE.txt",
    "worker_lifecycle.py",
    "manga_models.py",
    "manga_cache.py",
    "locked_identity.py",
    "manga_line_model.py",
    "MANGALINE_LICENSE.txt",
];

async fn validate_runtime(settings: &Settings) -> Result<()> {
    settings.validate_files().await?;
    let worker = settings.worker.clone();
    let issue = tokio::task::spawn_blocking(move || {
        generation::native::resources::worker_bundle_issue(&worker, FILES)
    })
    .await
    .map_err(|_| ApiError::new(503, "MANGA_RUNTIME_MISSING", "漫画运行文件读取未完成"))?;
    if let Some(issue) = issue {
        return Err(ApiError::new(503, "MANGA_RUNTIME_MISSING", issue));
    }
    Ok(())
}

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
fn settings(runtime: &Settings) -> Result<Settings> {
    let mut settings = runtime.clone();
    settings.python = runtime.adapter_python.clone().ok_or_else(|| ApiError::new(503,
        "MANGA_RUNTIME_MISSING", "设置 HUIYU_NATIVE_ADAPTER_PYTHON，并在其独立环境准备 requirements-manga.txt；不修改 Anima 环境"))?;
    settings.worker = runtime.worker.with_file_name("manga_worker.py");
    settings.acceleration = "native".into();
    settings.memory_policy = runtime.adapter_memory_policy.clone();
    Ok(settings)
}
pub(super) async fn plan(
    runtime: &Settings,
    input: Value,
    originals: &[inputs::Original],
) -> Result<Plan> {
    let input = normalize(&input)?;
    let rewrite = input["rewrite"]["modelId"].as_str();
    let sd_cpp = rewrite.is_some_and(|id| generation::native::adapters::manga_sd_cpp_ready(runtime, id));
    let manga_rust = (input["autoLines"] != true || manga_line_onnx::available(&runtime.models_root))
        && (rewrite.is_none() || sd_cpp);
    let settings = if manga_rust {
        runtime.clone()
    } else {
        let settings = settings(runtime)?;
        validate_runtime(&settings).await?;
        settings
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
    let model_dir = if manga_rust {
        rewrite.map_or_else(PathBuf::new, |id| runtime.models_root.join(id))
    } else {
        models::model_dir(&settings, &input).await?
    };
    Ok(Plan {
        manga_rust,
        sd_cpp: manga_rust && sd_cpp,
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
    let settings = settings(&runtime);
    let issue = match &settings {
        Err(error) => Some(error.message.clone()),
        Ok(settings) => validate_runtime(settings).await.err().map(|e| e.message),
    };
    let capabilities = tokio::task::spawn_blocking(move || models::status(&runtime, issue))
        .await
        .map_err(|_| ApiError::new(503, "MANGA_RUNTIME_MISSING", "漫画模型状态读取未完成"))?;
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
        let issue = super::settings(&settings).err().unwrap().message;
        let status = status_view(models::status(&settings, Some(issue.clone())), 0);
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
        let status = status_view(models::status(&settings, Some(issue)), 0);
        assert_eq!(status["online"], true);
        assert_eq!(status["capabilities"]["lineart"]["available"], true);
        assert_eq!(status["capabilities"]["lineart"]["runtime"], "onnx");
        assert_eq!(status["defaults"]["operation"], "lite");
    }
}

/// Optional model steps share the native adapter boundary and GPU admission.
mod models {
    use super::*;
    use crate::generation::native::{adapters, resources};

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

    fn line_issue(settings: &Settings) -> Option<String> {
        let directory = settings.models_root.join("manga-line-extraction");
        let path = directory.join("erika.pth");
        if resources::file(
            &settings.models_root,
            "manga-line-extraction/erika.pth",
            true,
        )
        .is_none()
            || directory.is_symlink()
            || path.is_symlink()
            || !std::fs::metadata(&path).is_ok_and(|m| m.len() <= 256 * 1024 * 1024)
        {
            Some("模型根目录缺少 manga-line-extraction/erika.pth（官方 v1 权重）；不会自动下载".into())
        } else {
            None
        }
    }

    pub(super) async fn model_dir(settings: &Settings, input: &Value) -> Result<PathBuf> {
        if input["autoLines"] == true {
            let runtime = settings.clone();
            let issue = tokio::task::spawn_blocking(move || line_issue(&runtime))
                .await
                .map_err(|_| {
                    ApiError::new(
                        503,
                        "MANGA_LINE_MODEL_MISSING",
                        "线稿模型文件读取未完成，请重试",
                    )
                })?;
            if let Some(reason) = issue {
                return Err(ApiError::new(503, "MANGA_LINE_MODEL_MISSING", reason));
            }
        }
        if input["rewrite"].is_object() {
            // Reuse the same local layout validation, adapter execution settings and
            // model root containment as the existing Qwen image API.
            let plan = adapters::manga_plan(settings, input["rewrite"].clone()).await?;
            Ok(plan.model_dir)
        } else {
            Ok(PathBuf::new())
        }
    }

    pub(super) fn status(settings: &Settings, python_issue: Option<String>) -> Value {
        let onnx = manga_line_onnx::available(&settings.models_root);
        let issue = if onnx { None } else { line_issue(settings).or_else(|| python_issue.clone()) };
        let adapters = adapters::Status::new(settings);
        json!({"rewrite":MANIFEST["rewrite"]["models"].as_array().unwrap().iter()
            .map(|id| {
                let mut model = adapters.manga_model(id.as_str().unwrap());
                if model["zeroPython"] != true && let Some(reason) = &python_issue {
                    model["available"] = json!(false);
                    model["readiness"] = json!("unavailable");
                    model["unavailableReason"] = json!(reason);
                }
                model
            }).collect::<Vec<_>>(),
            "lineart":{"available":issue.is_none(),"unavailableReason":issue,"readiness":"files-only",
                "device":if onnx { manga_line_onnx::device(&settings.models_root) } else { "cpu" },
                "runtime":if onnx { "onnx" } else { "python" },
                "validation":"主力机已验证"},"memoryPolicy":settings.adapter_memory_policy})
    }
}
