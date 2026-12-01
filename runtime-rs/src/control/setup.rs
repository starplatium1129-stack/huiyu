use super::*;
use std::{collections::BTreeSet, path::Path};

pub(super) const RECOMMENDED_MODEL: &str = "anima-miaomiao-v1.6";

// Compile the real, no-LoRA baseline. This is inspection only: never submit a
// prompt or silently change the user's selected model, draft, or defaults.
fn baseline_workflow(model_id: &str) -> Result<Value> {
    let input = crate::images::validate(
        &json!({"modelId":model_id,"prompt":"landscape","width":1024,
            "height":1024,"seed":0,"teaCache":true,"hiresFix":false}),
        "anima",
    )?;
    crate::images::build_workflow(&input)
}

async fn presence(path: &Path, directory: bool) -> (&'static str, Option<u64>) {
    match tokio::fs::metadata(path).await {
        Ok(meta) if directory && meta.is_dir() => ("present", None),
        Ok(meta) if !directory && meta.is_file() => {
            // Empty placeholder/partial files are not a usable model. A nonzero
            // length still makes no checksum, format, or loadability claim.
            (
                if meta.len() > 0 { "present" } else { "unknown" },
                Some(meta.len()),
            )
        }
        Ok(_) => ("missing", None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ("missing", None),
        Err(_) => ("unknown", None),
    }
}

fn valid_stats(response: &Result<(u16, Option<Value>)>) -> Option<&Value> {
    match response {
        Ok((200..=299, Some(value)))
            if value["system"].is_object() && value["devices"].is_array() =>
        {
            Some(value)
        }
        _ => None,
    }
}

fn bytes(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
}

impl ControlService {
    pub(super) async fn local_setup(&self) -> Result<Value> {
        self.local_setup_for(RECOMMENDED_MODEL).await
    }
    pub(super) async fn local_setup_for(&self, recommended: &str) -> Result<Value> {
        let source = setup_verify::model_source(recommended)?;
        if source["kind"] != "image" || !recommended.starts_with("anima-") {
            return Err(ApiError::invalid("请选择已登记的 Anima 起步底模"));
        }
        let graph = baseline_workflow(recommended)?;
        let required: BTreeSet<_> = graph
            .as_object()
            .unwrap()
            .values()
            .filter_map(|node| node["class_type"].as_str().map(str::to_owned))
            .collect();
        // Snapshot active settings, not saved configuration pending a restart.
        let host = self
            .runtime_setting("comfyHost")
            .as_str()
            .unwrap_or("")
            .to_owned();
        let (stats, node_response) = tokio::join!(
            self.request(&host, "/system_stats", None, 3),
            self.request(&host, "/object_info", None, 5),
        );
        let stats_value = valid_stats(&stats);
        let connection = if stats_value.is_some() {
            "online"
        } else if stats
            .as_ref()
            .is_err_and(|e| matches!(e.code.as_str(), "UPSTREAM_UNAVAILABLE" | "UPSTREAM_TIMEOUT"))
        {
            "offline"
        } else {
            "unknown"
        };
        let node_info = match &node_response {
            Ok((200..=299, Some(value))) => value.as_object().filter(|map| {
                !map.is_empty() && map.values().all(|node| node["input"].is_object())
            }),
            _ => None,
        };
        let missing: Vec<_> = node_info
            .map(|info| {
                required
                    .iter()
                    .filter(|name| !info.contains_key(name.as_str()))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let nodes_checked = node_info.is_some();
        drop(node_response);

        let workspace = &self.config.ai_workspace_root;
        let comfy = self.comfy_root();
        let (workspace_state, _) = presence(workspace, true).await;
        let (installation, _) = presence(&comfy.join("main.py"), false).await;
        let venv = presence(&comfy.join("venv/Scripts/python.exe"), false)
            .await
            .0
            == "present"
            || presence(&comfy.join("venv/bin/python"), false).await.0 == "present";
        let external_venv = presence(&comfy.join(".venv/Scripts/python.exe"), false)
            .await
            .0
            == "present";
        let portable = presence(
            &comfy
                .parent()
                .unwrap_or(workspace)
                .join("python_embeded/python.exe"),
            false,
        )
        .await
        .0 == "present";

        let catalog = crate::images::catalog();
        let model = &catalog["MODELS"][recommended];
        let model_file = graph["1"]["inputs"]["unet_name"].as_str().unwrap();
        let encoder = graph["2"]["inputs"]["clip_name"].as_str().unwrap();
        let vae = graph["3"]["inputs"]["vae_name"].as_str().unwrap();
        let mut files = vec![
            (
                recommended,
                model["label"].as_str().unwrap(),
                "diffusion_models",
                model_file,
                true,
            ),
            (
                "qwen-encoder",
                "Qwen 文本编码器",
                "text_encoders",
                encoder,
                true,
            ),
            ("qwen-vae", "Qwen Image VAE", "vae", vae, true),
        ];
        for (id, model) in catalog["MODELS"].as_object().unwrap() {
            if model["family"] == "anima" && id != recommended {
                files.push((
                    id,
                    model["label"].as_str().unwrap(),
                    "diffusion_models",
                    model["file"].as_str().unwrap(),
                    false,
                ));
            }
        }
        // One pinned source shared with the maintenance downloader. Never fetch
        // metadata/weights or infer license acceptance while inspecting setup.
        let manifest = setup_verify::model_manifest()?;
        let mut models = Vec::new();
        for (id, label, kind, name, required) in files {
            let relative = format!("{kind}/{name}");
            // Keep the same lexical path as the manifest-backed download and
            // verification endpoints (Windows preserves mixed separators).
            let path = workspace.join("ComfyUI/models").join(&relative);
            let (state, size) = presence(&path, false).await;
            let source = manifest["files"].as_array().unwrap().iter()
                .find(|entry| entry["path"] == relative).map(|entry| {
                    json!({"url":entry["sourceUrl"].as_str().map(str::to_owned).unwrap_or_else(||format!("https://huggingface.co/{}/resolve/{}/{}",
                        entry["repo"].as_str().unwrap(), entry["revision"].as_str().unwrap(), entry["remotePath"].as_str().unwrap()),
                        ),"modelCardUrl":entry.get("modelCardUrl").unwrap_or(&manifest["modelCardUrl"]),"licenseUrl":entry.get("licenseUrl").unwrap_or(&manifest["licenseUrl"]),
                        "upstreamLicenseUrl":entry["upstreamLicenseUrl"],"revision":entry["revision"],"expectedBytes":entry["bytes"],"sha256":entry["sha256"]})
                });
            let entry = setup_verify::model_source(id).ok();
            let mut item = json!({"id":id,"label":label,"path":path,"state":state,"bytes":size,"required":required,"preparation":null,"kind":"image","purpose":entry.as_ref().and_then(|e| e["purpose"].as_str()).unwrap_or("候选 · 默认画风较统一，便于稳定创作")});
            item["preparation"] = source.unwrap_or(Value::Null);
            models.push(item);
        }

        for entry in manifest["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] != "image")
        {
            let id = entry["id"].as_str().unwrap();
            let path =
                setup_verify::model_root(workspace, id)?.join(entry["path"].as_str().unwrap());
            let (state, size) = presence(&path, false).await;
            models.push(json!({"id":id,"label":entry["label"],"path":path,"state":state,"bytes":size,"required":false,
                "kind":entry["kind"],"purpose":entry["purpose"],"preparation":{"url":entry["sourceUrl"],"modelCardUrl":entry["modelCardUrl"],"licenseUrl":entry["licenseUrl"],"upstreamLicenseUrl":entry["upstreamLicenseUrl"],"revision":entry["revision"],"expectedBytes":entry["bytes"],"sha256":entry["sha256"]}}));
        }

        let mut ram = stats_value.and_then(|s| bytes(&s["system"]["ram_total"]));
        let mut devices: Vec<_> = stats_value.and_then(|s| s["devices"].as_array()).into_iter().flatten()
            .filter_map(|device| {
                let name = device["name"].as_str()?.trim();
                let kind = device["type"].as_str()?.trim();
                if name.is_empty() || kind.is_empty() { return None; }
                Some(json!({"name":self.redact(&name.chars().take(160).collect::<String>()),
                    "type":kind.chars().take(32).collect::<String>(),"vramBytes":bytes(&device["vram_total"])}))
            }).collect();
        drop(stats);
        if ram.is_none() || devices.is_empty() {
            let local = hardware::local_hardware().await;
            if ram.is_none() {
                ram = local["ramBytes"].as_u64();
            }
            if devices.is_empty() {
                devices = local["devices"].as_array().cloned().unwrap_or_default();
                if devices.is_empty() {
                    devices = local["otherDevices"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|device| {
                            json!({"name":device["name"],"type":"display",
                            "vramBytes":null,"driverVersion":device["driverVersion"]})
                        })
                        .collect();
                }
            }
        }
        let free_bytes = crate::resources::available_space(&workspace).ok();
        let mut value = json!({"ok":true,"checkedAt":now(),"recommendedModel":recommended,
            "workspace":{"path":workspace,"state":workspace_state,"freeBytes":free_bytes},
            "comfy":{"path":comfy,"installation":installation,"layout":if portable{"portable"}else if venv{"venv"}else if external_venv{"external-venv"}else{"unrecognized"},"host":host,"connection":connection,"managedEnvironment":setup_environment::managed_comfy_environment(&comfy)},
            "models":null,"chat":{"host":self.runtime_setting("llamaHost"),"runtimePresent":workspace.join("Chat/runtime/llama-server.exe").is_file()},"nodes":{"state":if nodes_checked{"checked"}else{"unknown"},"required":null,"missing":null},
            "hardware":{"state":if ram.is_some()||!devices.is_empty(){"reported"}else{"unknown"},"devices":null,"ramBytes":ram}});
        value["models"] = Value::Array(models);
        value["nodes"]["required"] =
            Value::Array(required.into_iter().map(Value::String).collect());
        value["nodes"]["missing"] = missing.into();
        value["hardware"]["devices"] = Value::Array(devices);
        Ok(value)
    }
}

pub(super) mod setup_http {
    use super::super::*;
    use axum::{
        Extension, Json, Router,
        extract::{Path, Query},
        response::Response,
        routing::{get, post},
    };
    use std::collections::HashMap;

    pub(in super::super) fn routes() -> Router<crate::AppState> {
        Router::new()
            .route("/api/local-setup", get(local_setup))
            .route(
                "/api/local-setup/environment/{environment}",
                post(prepare_environment),
            )
            .route(
                "/api/local-setup/environment-cancel",
                post(cancel_environment),
            )
            .route(
                "/api/local-setup/llama",
                post(start_llama).delete(stop_llama),
            )
            .route("/api/local-setup/llama-ensure", post(ensure_llama))
            .route("/api/local-setup/operation", get(setup_operation))
            .route("/api/local-setup/verify/{model}", post(verify_setup_model))
            .route(
                "/api/local-setup/download/{model}",
                post(download_setup_model),
            )
            .route(
                "/api/local-setup/download-batch",
                post(download_setup_batch),
            )
    }
    async fn local_setup(
        Extension(s): Extension<Arc<ControlService>>,
        Query(query): Query<HashMap<String, String>>,
    ) -> Result<Json<Value>> {
        Ok(Json(match query.get("model") {
            Some(model) => s.local_setup_for(model).await?,
            None => s.local_setup().await?,
        }))
    }
    async fn prepare_environment(
        Extension(s): Extension<Arc<ControlService>>,
        Path(environment): Path<String>,
        Json(body): Json<setup_environment::EnvironmentRequest>,
    ) -> Result<Json<Value>> {
        Ok(Json(s.prepare_environment(environment, body)?))
    }
    async fn cancel_environment(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<Value>,
    ) -> Result<Json<Value>> {
        Ok(Json(s.cancel_environment(body["operationId"].as_str())?))
    }
    async fn start_llama(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<llama::StartRequest>,
    ) -> Result<Json<Value>> {
        Ok(Json(s.start_llama(body)?))
    }
    async fn stop_llama(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
        s.stop_llama().await?;
        Ok(Json(json!({"ok":true})))
    }
    async fn ensure_llama(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<Value>,
    ) -> Result<Json<Value>> {
        Ok(Json(
            s.ensure_llama(body["baseUrl"].as_str().unwrap_or(""))
                .await?,
        ))
    }
    async fn setup_operation(
        Extension(s): Extension<Arc<ControlService>>,
        Query(query): Query<HashMap<String, String>>,
    ) -> Result<Json<Value>> {
        let id = query.get("id").map(String::as_str);
        let operation = s.journal_operation(id)?;
        Ok(Json(
            json!({"ok":true,"operation":operation,"runtimeId":s.instance_id}),
        ))
    }
    async fn verify_setup_model(
        Extension(s): Extension<Arc<ControlService>>,
        Path(model): Path<String>,
    ) -> Result<Response> {
        s.verify_setup_model(model)
    }
    async fn download_setup_model(
        Extension(s): Extension<Arc<ControlService>>,
        Path(model): Path<String>,
        Json(body): Json<setup_download::DownloadRequest>,
    ) -> Result<Response> {
        s.download_setup_model(model, body)
    }

    async fn download_setup_batch(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<setup_download::BatchDownloadRequest>,
    ) -> Result<Response> {
        s.download_setup_batch(body)
    }
}
