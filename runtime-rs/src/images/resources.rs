use super::*;
async fn file(config: &Config, kind: &str, name: &str) -> Option<PathBuf> {
    let path = config
        .ai_workspace_root
        .join("ComfyUI/models")
        .join(kind)
        .join(name);
    tokio::fs::metadata(&path)
        .await
        .ok()
        .filter(|m| m.is_file())
        .map(|_| path)
}
async fn required(config: &Config, input: &Value) -> Result<Vec<PathBuf>> {
    let model = catalog::model(input["modelId"].as_str().unwrap_or(""))?;
    let family = model["family"].as_str().unwrap();
    let mut paths = Vec::new();
    for (kind, name, code, message) in [
        (
            "diffusion_models",
            model["file"].as_str().unwrap(),
            "ANIMA_MODEL_UNAVAILABLE",
            "所选生成底模资源不可用",
        ),
        (
            "text_encoders",
            if family == "krea2" {
                "qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors"
            } else {
                "qwen_3_06b_base.safetensors"
            },
            "ANIMA_ENCODER_UNAVAILABLE",
            "所选底模的文本编码器资源不可用",
        ),
        (
            "vae",
            "qwen_image_vae.safetensors",
            "ANIMA_VAE_UNAVAILABLE",
            "所选底模的 VAE 资源不可用",
        ),
    ] {
        paths.push(
            file(config, kind, name)
                .await
                .ok_or_else(|| ApiError::new(503, code, message))?,
        );
    }
    if let Some(lora) = input["loraId"].as_str().filter(|id| !id.is_empty()) {
        let lora = catalog::lora(lora).ok_or_else(|| error("UNKNOWN_LORA", "未知 Anima LoRA"))?;
        paths.push(
            file(config, "loras", lora["file"].as_str().unwrap())
                .await
                .ok_or_else(|| {
                    ApiError::new(503, "ANIMA_LORA_UNAVAILABLE", "所选 Anima LoRA 文件不可用")
                })?,
        );
    }
    if family == "krea2" {
        let styles = krea_styles::selection(input, true)?;
        if !styles.is_empty() {
            let root = config.ai_workspace_root.join("ComfyUI/models/loras");
            let checkpoint = paths[0].clone();
            let files = tokio::task::spawn_blocking(move || krea_styles::comfy_files(&root, &checkpoint, &styles))
                .await.map_err(|_| ApiError::new(503,"KREA_STYLE_LORA_UNAVAILABLE","读取风格文件未完成"))??;
            paths.extend(files);
        }
    }
    for key in ["initImage", "maskImage"] {
        if let Some(name) = input[key].as_str() {
            let path = inputs::path(config, name)?;
            if !tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_file()) {
                return Err(ApiError::new(
                    503,
                    if key == "initImage" {
                        "ANIMA_IMAGE_UNAVAILABLE"
                    } else {
                        "ANIMA_MASK_UNAVAILABLE"
                    },
                    "局部重绘图像不存在或已过期",
                ));
            }
            paths.push(path);
        }
    }
    Ok(paths)
}
pub(super) async fn plan(config: &Config, input: Value) -> Result<ComfyPlan> {
    plan_inner(config, input, false).await
}
pub(super) async fn frozen_plan(config: &Config, input: Value) -> Result<ComfyPlan> {
    plan_inner(config, input, true).await
}
async fn plan_inner(config: &Config, mut input: Value, frozen: bool) -> Result<ComfyPlan> {
    let mut resources = required(config, &input).await?;
    let family = if input["family"] == "krea2" {
        "krea2"
    } else {
        "anima"
    };
    if !frozen {
        input["requestedHiresUpscaler"] = input["hiresUpscaler"].clone();
        if family == "krea2" {
            let styles = krea_styles::selection(&input, true)?;
            if !styles.is_empty() {
                let root = config.ai_workspace_root.join("ComfyUI/models/loras");
                let prompt_text = input["prompt"].as_str().unwrap_or_default().to_owned();
                let updated = tokio::task::spawn_blocking(move || {
                    krea_styles::prompt_with_root(&prompt_text, &styles, Some(&root))
                })
                .await
                .map_err(|_| ApiError::new(503, "KREA_STYLE_LORA_UNAVAILABLE", "读取风格元数据未完成"))??;
                input["prompt"] = json!(updated);
            }
        }
    }
    if input["hiresFix"] == true && family != "krea2" && input["hiresUpscaler"] != "Latent" {
        let selected = if frozen {
            input["superResModel"].as_str().map(str::to_owned)
        } else {
            let requested = input["hiresUpscaler"]
                .as_str()
                .filter(|name| *name != "Auto");
            let model = generation::super_res(config, requested).await;
            if model.is_none() && requested.is_some() {
                return Err(ApiError::new(
                    503,
                    "SUPER_RES_MODEL_UNAVAILABLE",
                    "所选超分模型文件不可用，请选择已安装模型或 Latent",
                ));
            }
            model
        };
        if let Some(model) = selected {
            resources.push(
                config
                    .ai_workspace_root
                    .join("ComfyUI/models/upscale_models")
                    .join(&model),
            );
            input["hiresUpscaler"] = json!(generation::super_res_name(&model));
            input["superResModel"] = json!(model);
        } else if !frozen {
            input["hiresUpscaler"] = json!("Latent");
        }
    }
    let loras = if generation::truthy(&input["loraId"]) {
        json!([{"id":input["loraId"],"strength":input["loraStrength"]}])
    } else {
        json!([])
    };
    let mut metadata = json!({"engine":family,"provider":"comfy","prompt":input["prompt"],"negative":input["negative"],"profileId":input["profileId"].as_str().unwrap_or(""),"modelId":input["modelId"],"loras":loras,"loraStrength":input["loraStrength"],"styleLoraId":input["styleLoraId"],"width":input["width"],"height":input["height"],"hiresFix":input["hiresFix"]==true,"hiresScale":input["hiresScale"],"denoisingStrength":input["denoisingStrength"],"faceDetailer":generation::truthy(&input["faceDetailer"]),"steps":input["steps"],"cfg":input["cfg"],"sampler":input["sampler"].as_str().unwrap_or("res_multistep"),"scheduler":input["scheduler"].as_str().unwrap_or("simple"),"teaCache":generation::truthy(&input["teaCache"]),"teaCacheThresh":input["teaCacheThresh"],"seed":input["seed"],"character":if generation::truthy(&input["character"]){input["character"].clone()}else{Value::Null},"preview":false,"resultUrl":null});
    for key in [
        "loraId",
        "styleLoraStrength",
        "styleLoras",
        "hiresOnly",
        "hiresSteps",
        "hiresCfg",
        "hiresDenoise",
        "requestedHiresUpscaler",
        "superResModel",
    ] {
        if let Some(value) = input.get(key) {
            metadata[key] = value.clone();
        }
    }
    metadata["hiresUpscaler"] = input["hiresUpscaler"].clone();
    metadata["hiresSampler"] = if input["hiresUpscaler"] == "4x-UltraSharp" {
        json!("euler")
    } else if family != "krea2"
        && input["hiresFix"] == true
        && ((generation::truthy(&input["initImage"])
            && (generation::truthy(&input["maskImage"])
                || generation::truthy(&input["maskPrompt"])))
            || !input["superResModel"].is_string())
    {
        catalog::model(input["modelId"].as_str().unwrap())?
            .get("hiresSampler")
            .unwrap_or(&catalog::contract()["HIRES_SAMPLER"])
            .clone()
    } else {
        Value::Null
    };
    metadata["hiresScheduler"] = if input["hiresUpscaler"] == "4x-UltraSharp" {
        json!("normal")
    } else if !metadata["hiresSampler"].is_null() {
        catalog::model(input["modelId"].as_str().unwrap())?
            .get("hiresScheduler")
            .unwrap_or(&catalog::contract()["HIRES_SCHEDULER"])
            .clone()
    } else {
        Value::Null
    };
    metadata["preview"] = json!(false);
    Ok(ComfyPlan {
        workflow: workflow::build(&input)?,
        input: input.into(),
        metadata,
        resources,
        family,
        namespace: "anima",
        route_base: if family == "krea2" {
            "/api/creative"
        } else {
            "/api/anima"
        },
        output_prefix: if family == "krea2" {
            "creative_app"
        } else {
            "anima_app"
        },
        media_kind: generation::MediaKind::Image,
        output_node: "10",
        timeout: std::time::Duration::from_secs(10 * 60),
        retention: std::time::Duration::from_secs(30 * 60),
    })
}
pub(super) async fn status(
    config: &Config,
    backend: &generation::Service,
    family: &str,
) -> Result<Value> {
    let root = config.ai_workspace_root.join("ComfyUI/models");
    let anima = family == "anima";
    let (resources, online, super_res, nodes) = tokio::join!(
        tokio::task::spawn_blocking(move || local_status(root, anima)),
        backend.comfy_online(),
        generation::super_res(config, None),
        backend.comfy_optional_status(),
    );
    let mut result = resources
        .map_err(|_| ApiError::new(503, "ANIMA_STATUS_UNAVAILABLE", "生成资源状态暂不可用"))?;
    result["online"] = json!(
        online
            && result["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|model| model["available"] == true)
    );
    result["provider"] = json!("comfy");
    result["capabilities"] = json!({"automaticMask":nodes["automaticMask"]["state"] == "ready","automaticMaskStatus":nodes["automaticMask"]});
    for model in result["models"].as_array_mut().unwrap() {
        if model["family"] == "krea2" {
            model["nodeReadiness"] = nodes["krea2"].clone();
        }
    }
    result["managedStartAvailable"] = json!(backend.comfy_start_available());
    result["hires"] = json!({"superResModel":super_res});
    result["pending"] = json!(backend.pending());
    Ok(result)
}

fn local_status(root: PathBuf, anima: bool) -> Value {
    // One blocking job per poll; shared encoders/VAE are inspected once within
    // this request. The next poll and generation preparation still read afresh.
    let mut checked = std::collections::HashMap::new();
    let mut available = |kind: &str, name: &str| {
        *checked
            .entry(root.join(kind).join(name))
            .or_insert_with_key(|path| std::fs::metadata(path).is_ok_and(|m| m.is_file()))
    };
    let mut models = Vec::new();
    for (id, model) in catalog::CATALOG["MODELS"].as_object().unwrap() {
        if anima && model["family"] != "anima" {
            continue;
        }
        let krea = model["family"] == "krea2";
        let available = available("diffusion_models", model["file"].as_str().unwrap())
            && available(
                "text_encoders",
                if krea {
                    "qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors"
                } else {
                    "qwen_3_06b_base.safetensors"
                },
            )
            && available("vae", "qwen_image_vae.safetensors");
        let mut entry = json!({"id":id,"label":model["label"],"family":model["family"],"profileId":model["profileId"],"available":available,"defaults":{"steps":model["steps"],"cfg":model["cfg"],"sampler":model["sampler"],"scheduler":model["scheduler"],"teaCacheThresh":model.get("teaCacheThresh").cloned().unwrap_or(json!(0.08))},"sizes":model["sizes"],"capabilities":{"negative":!krea||model["negative"]==true,"fixedSampling":model["fixedSampling"]==true,"lora":!krea&&model["lora"]!=false,"noLora":krea||model["noLora"]==true,"characterIdentity":!krea,"experimental":krea||model["noLora"]==true}});
        if !krea {
            entry["capabilities"]["customSize"] = validation::anima_size_limits();
        }
        models.push(entry);
    }
    let mut loras = Vec::new();
    for (id, lora) in catalog::CATALOG["LORAS"].as_object().unwrap() {
        loras.push(json!({"id":id,"name":lora["name"],"character":lora["character"],"characters":lora["characters"],"compatibleModels":lora["compatibleModels"],"preview":lora["preview"]==true,"validation":lora["validation"].as_str().unwrap_or("production"),"available":available("loras",lora["file"].as_str().unwrap())}));
    }
    let styles = if anima { vec![] } else { krea_styles::list(&root.join("loras")) };
    json!({"online":false,"models":models,"loras":loras,"styleLoras":styles,"characters":catalog::CATALOG["CHARACTERS"].as_object().unwrap().values().cloned().collect::<Vec<_>>(),"hires":null,"pending":0,"maxPending":4})
}
