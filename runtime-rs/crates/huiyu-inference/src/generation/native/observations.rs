use super::*;

fn memory_observation(source: &Value) -> Option<Value> {
    if !matches!(
        source["strategy"].as_str(),
        Some("budgeted-offload-v1" | "mapped-retained-offload-v1" | "dynamic-block-offload-v1" | "video-file-backed-offload-v1" | "h3-file-backed-blocks-v2")
    ) {
        return None;
    }
    let components = source["components"].as_array()?;
    if components.len() > 16 {
        return None;
    }
    let mut result = json!({"strategy":source["strategy"],"components":[]});
    for key in [
        "freeBytes", "activationReserveBytes", "weightBudgetBytes", "availableCommitBytes",
        "minimumAvailableCommitBytes", "wddmLocalBudgetBytes", "wddmLocalUsageBytes",
        "wddmNonLocalUsageBytes",
    ] {
        if let Some(value) = source.get(key) {
            result[key] = json!(value.as_u64().filter(|n| *n <= 1_u64 << 40)?);
        }
    }
    if let Some(value) = source.get("reclaimedWeightBytes") {
        result["reclaimedWeightBytes"] = json!(value.as_u64().filter(|n| *n <= 1_u64 << 48)?);
    }
    if let Some(value) = source.get("lowCommitStreamGroups") {
        result["lowCommitStreamGroups"] = json!(value.as_u64().filter(|n| *n <= 1_000_000)?);
    }
    let mut names = std::collections::HashSet::new();
    let mut rows = Vec::new();
    for component in components {
        let name = component["name"].as_str()?;
        let mode = component["mode"].as_str()?;
        if !matches!(
            name,
            "text_encoder"
                | "image_encoder"
                | "text_encoder_2"
                | "text_conditioner"
                | "transformer"
                | "transformer_2"
                | "vae"
                | "audio_vae"
                | "connectors"
                | "vocoder"
        ) || !names.insert(name)
            || !matches!(
                mode,
                "resident" | "component" | "block_level" | "leaf_level" | "mapped-component"
            )
        {
            return None;
        }
        let bytes = component["weightBytes"]
            .as_u64()
            .filter(|n| *n <= 1_u64 << 40)?;
        let mut row = json!({"name":name,"mode":mode,"weightBytes":bytes});
        if let Some(retained) = component.get("retainedWeightBytes") {
            row["retainedWeightBytes"] = json!(retained.as_u64().filter(|n| *n <= bytes)?);
        }
        if mode == "block_level" {
            row["blocksPerGroup"] = json!(
                component["blocksPerGroup"]
                    .as_u64()
                    .filter(|n| (1..=8).contains(n))?
            );
        }
        rows.push(row);
    }
    result["components"] = json!(rows);
    if result["strategy"] == "dynamic-block-offload-v1" {
        let stats = source.get("dynamicBlocks")?;
        let mut captured = json!({});
        for key in ["managedBlocks", "blockHits", "streamedBlocks", "uploadRetries",
                    "uploadedBytes", "pressureEvictedBytes", "retainedBytes"] {
            captured[key] = json!(stats[key].as_u64().filter(|n| *n <= 1_u64 << 48)?);
        }
        result["dynamicBlocks"] = captured;
    }
    if let Some(stats) = source.get("h3BlockTransfers") {
        let mut captured = json!({});
        for key in ["plannedBlockBytes", "peakHeldBlockBytes", "blockHits", "uploadedTransformerBytes", "pressureReleases",
                    "prefetchEligibleBlocks", "prefetchHits", "prefetchGuardSkips", "prefetchedBlockBytes",
                    "completedMainPasses", "pressureReleaseRounds", "guardSkips"] {
            if let Some(value) = stats.get(key).and_then(Value::as_u64).filter(|n| *n <= 1_u64 << 48) {
                captured[key] = json!(value);
            }
        }
        if let Some(paused) = stats["retentionPaused"].as_bool() { captured["retentionPaused"] = json!(paused); }
        if let Some(headroom) = stats.get("firstBlockHeadroom") {
            let mut first = json!({});
            for key in ["freeBytes", "availableCommitBytes", "incomingBlockBytes", "reusableCudaBytes"] {
                if let Some(n) = headroom[key].as_u64().filter(|n| *n <= 1_u64 << 40) { first[key] = json!(n); }
            }
            captured["firstBlockHeadroom"] = first;
        }
        result["h3BlockTransfers"] = captured;
    }
    Some(result)
}

fn upload_observation(source: &Value) -> Option<Value> {
    let strategy = source["strategy"].as_str()?;
    if !matches!(
        strategy,
        "packed-pinned" | "packed-direct" | "module-to" | "deferred"
    ) {
        return None;
    }
    let mut captured = json!({"strategy":strategy});
    for (key, maximum) in [
        ("tensorBytes", 1_u64 << 40),
        ("transferBytes", 1 << 40),
        ("copyCalls", 1_000_000),
        ("stagingBytes", 64 * 1024 * 1024),
    ] {
        if let Some(value) = source.get(key) {
            let count = value.as_u64()?;
            if count > maximum {
                return None;
            }
            captured[key] = json!(count);
        }
    }
    Some(captured)
}

fn krea_execution(source: &Value) -> Option<Value> {
    let tokens = source["textTokens"].as_array()?;
    if tokens.len() > 2 || !tokens.iter().all(|n| n.as_u64().is_some_and(|n| (1..=512).contains(&n))) {
        return None;
    }
    let mut result = json!({"textTokens":tokens});
    if matches!(source["weightTransport"].as_str(), Some("fp8-to-bf16" | "int8-convrot")) {
        result["weightTransport"] = source["weightTransport"].clone();
        result["transferredMatrices"] = json!(source["transferredMatrices"].as_u64().filter(|n| *n <= 1_000_000)?);
        result["packedTransferBytes"] = json!(source["packedTransferBytes"].as_u64().filter(|n| *n <= 1_u64 << 48)?);
    }
    if source["weightTransport"] == "int8-convrot" {
        if let Some(backend @ ("torch" | "kitchen")) = source["int8Backend"].as_str() {
            result["int8Backend"] = json!(backend);
        }
    }
    for key in ["conditioningHits", "conditioningMisses", "fusionHits", "projectionHits", "rotaryHits"] {
        result[key] = json!(source[key].as_u64().filter(|n| *n <= 400)?);
    }
    for key in ["packedBlockMatrices", "directPackedMatrices", "textPackedMatrices", "int8GemmCalls", "fp8GemmCalls", "fp8InputHits", "fusedInputPacks", "textEncoderBlocks",
                "groupedAttentionCalls", "cudnnGqaCalls", "prefetchHits", "warmBlocks", "residentBlocks", "preloadMs"] {
        if let Some(count) = source[key].as_u64().filter(|n| *n <= 1_000_000) {
            result[key] = json!(count);
        }
    }
    for key in ["textPackedTransferBytes", "fusionOffloadedBytes", "preloadedPackedBytes"] {
        if let Some(bytes) = source[key].as_u64().filter(|n| *n <= 1_u64 << 48) {
            result[key] = json!(bytes);
        }
    }
    if let Some(mode) = source["vaeDecode"].as_str().filter(|m| matches!(*m, "full" | "tiled")) {
        result["vaeDecode"] = json!(mode);
        result["vaeTiles"] = json!(source["vaeTiles"].as_u64().filter(|n| *n <= 4096)?);
    }
    Some(result)
}

fn esrgan_observation(value: &Value, upscaler: &str, width: u64, height: u64) -> Option<Value> {
    use super::sd_cpp::upscale::{DIRECT_REVISION, REVISION, ULTRASHARP_SHA256};
    let device = value["device"].as_str().filter(|name| matches!(*name, "cuda" | "vulkan"))?;
    let sha = value["upscaleModelSha256"].as_str().filter(|sha| {
        if upscaler == "4x-UltraSharp" {
            *sha == ULTRASHARP_SHA256
        } else {
            sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
        }
    })?;
    let revision = match value["executionRevision"].as_str()? {
        REVISION => REVISION,
        DIRECT_REVISION if matches!(upscaler, "4x-UltraSharp" | "Remacri" | "4xNomos2_hq_mosr") && device == "cuda" => {
            DIRECT_REVISION
        }
        _ => return None,
    };
    if value["upscaler"] != upscaler
        || value["width"] != width || value["height"] != height
    {
        return None;
    }
    let source_side = |key: &str| value[key].as_u64().filter(|n| (512..=2048).contains(n) && n % 16 == 0);
    let elapsed = value["elapsedSeconds"].as_f64().filter(|n| (0.0..=3600.0).contains(n))?;
    let tile_size = value["tileSize"].as_u64().filter(|tile| matches!(tile, 128 | 256))?;
    let tile_count = value["tileCount"].as_u64().filter(|tiles| (1..=4096).contains(tiles));
    Some(json!({"upscaler":upscaler,"device":device,"sourceWidth":source_side("sourceWidth")?,
        "sourceHeight":source_side("sourceHeight")?,"width":width,"height":height,"upscaleModelSha256":sha,
        "elapsedSeconds":elapsed,"tileSize":tile_size,"tileCount":tile_count,"weightsCacheHit":value["weightsCacheHit"].as_bool()?,
        "executionRevision":revision}))
}

fn capture_sd_cpp_hires(spec: &Value, value: &Value, result: &mut Value) {
    if value["runner"] != "sd-cpp" || value["hiresFix"] != true || spec["family"] != "anima" {
        return;
    }
    let upscaler_name = value["hiresUpscaler"].as_str();
    let max = if matches!(upscaler_name, Some("Remacri" | "4xNomos2_hq_mosr")) {
        3072
    } else {
        spec["maxSize"].as_u64().unwrap_or(3072)
    };
    let side = |key: &str| value[key].as_u64().filter(|n| (512..=max).contains(n) && n % 16 == 0);
    if let (Some(width), Some(height), Some(scale), Some(upscaler @ ("Latent" | "Remacri" | "4xNomos2_hq_mosr" | "4x-UltraSharp"))) = (
        side("hiresWidth"), side("hiresHeight"),
        value["hiresScale"].as_f64().filter(|n| (1.1..=2.0).contains(n)),
        upscaler_name,
    ) {
        result["runner"] = json!("sd-cpp");
        result["hiresFix"] = json!(true);
        if value["hiresOnly"] == true {
            result["hiresOnly"] = json!(true);
        }
        result["hiresUpscaler"] = json!(upscaler);
        result["hiresScale"] = json!(scale);
        result["hiresWidth"] = json!(width);
        result["hiresHeight"] = json!(height);
        if upscaler != "Latent" && let Some(upscale) = esrgan_observation(&value["upscale"], upscaler, width, height) {
            result["upscale"] = upscale;
        }
    }
}

// Optional evidence must neither break legacy workers nor forward arbitrary worker data.
// Missing/malformed evidence stays visibly unverified; image/protocol checks are unchanged.
pub(super) fn capture(value: &Value) -> Value {
    if value["operation"] == "anima-pixel-upscale" && value["hiresOnly"] == true
        && matches!(value["hiresUpscaler"].as_str(), Some("Remacri" | "4xNomos2_hq_mosr"))
        && let Some(spec) = value["adapter"].as_str().and_then(super::adapters::model)
    {
        let mut result = json!({"operation":"anima-pixel-upscale"});
        capture_sd_cpp_hires(spec, value, &mut result);
        return result;
    }
    if value["operation"] == "moss-upscale" {
        return super::moss::upscale(value).unwrap_or_else(|| json!({"status":"unverified","reason":"invalid-moss-upscale"}));
    }
    if let Some((id, spec)) = value["adapter"]
        .as_str()
        .and_then(|id| super::adapters::model(id).map(|spec| (id, spec)))
    {
        if value["modelSha256"]
            .as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            && matches!(value["memoryPolicy"].as_str(), Some("resident" | "offload"))
            && value["weightReuse"].is_boolean()
        {
            let mut result = json!({"adapter":id,"modelSha256":value["modelSha256"],"memoryPolicy":value["memoryPolicy"],
                "weightReuse":value["weightReuse"]});
            capture_sd_cpp_hires(spec, value, &mut result);
            if super::adapters::is_sd_cpp(spec) && value["runner"] == "sd-cpp"
                && matches!(spec["family"].as_str(), Some("anima" | "moss-image"))
            {
                result["runner"] = json!("sd-cpp");
                if matches!(value["cudaKernels"].as_str(), Some("ada-h256-v1" | "ada-h256-ext-v1"))
                    && (spec["family"] == "moss-image" || (value["animaPrepacked"] == true && value["quantization"] == "w8a8-int8"))
                {
                    result["cudaKernels"] = value["cudaKernels"].clone();
                }
                if spec["family"] == "anima" && value["quantization"] == "w8a8-int8"
                    && let Some(packed) = value["animaPrepacked"].as_bool()
                {
                    result["quantization"] = json!("w8a8-int8");
                    result["animaPrepacked"] = json!(packed);
                }
                if value["prewarmed"].is_boolean() {
                    result["prewarmed"] = value["prewarmed"].clone();
                }
                if value["prewarmHandoff"] == true
                    && value["prewarmed"] == false
                    && value["weightReuse"] == false
                {
                    result["prewarmHandoff"] = json!(true);
                }
                if let Some(budget) = value["vramBudgetGiB"].as_u64().filter(|n| (1..=64).contains(n)) {
                    result["vramBudgetGiB"] = json!(budget);
                }
                if spec["family"] == "moss-image" {
                    if matches!(value["mossWeightPlacement"].as_str(), Some("resident" | "staged" | "disk")) {
                        result["mossWeightPlacement"] = value["mossWeightPlacement"].clone();
                    }
                    if let Some(seconds) = value["mossWeightIdleSeconds"].as_u64().filter(|n| (1..=60).contains(n)) {
                        result["mossWeightIdleSeconds"] = json!(seconds);
                    }
                    for key in ["dxgiBudgetMiB", "dxgiUsageMiB"] {
                        if let Some(mib) = value[key].as_u64().filter(|n| *n <= 1024 * 1024) {
                            result[key] = json!(mib);
                        }
                    }
                }
                if spec["family"] == "anima" {
                    if matches!(value["inpaintMode"].as_str(), Some("manual" | "clipseg")) {
                        result["inpaintMode"] = value["inpaintMode"].clone();
                    }
                    if let Some(strength) = value["rcasStrength"].as_f64().filter(|n| (0.0..=1.0).contains(n)) {
                        result["rcasStrength"] = json!(strength);
                    }
                    if value["samplingRevision"] == "anima-python-flowmatch-v1" {
                        result["samplingRevision"] = value["samplingRevision"].clone();
                    }
                }
            }
            if spec["family"] == "anima" && super::adapters::is_sd_cpp(spec)
                && value["runner"] == "sd-cpp" && value["cacheMode"] == "easycache"
                && let Some(threshold) = value["teaCacheThresh"].as_f64().filter(|n| (0.0..=1.0).contains(n))
            {
                result["cacheMode"] = json!("easycache");
                result["teaCacheThresh"] = json!(threshold);
            }
            if id == "musetalk-1.5" && value["modelReused"] == value["weightReuse"]
                && value["contextId"].as_str().is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                && matches!(value["portraitDetector"].as_str(), Some("anime" | "frontal"))
            {
                for key in ["modelReused", "contextId", "portraitDetector"] { result[key] = value[key].clone(); }
                for key in ["workerPid", "loadCount", "contextJobs", "speechSampleRate", "speechSamples",
                            "speechFrames", "outputFrames", "cudaPeakAllocatedBytes"] {
                    if let Some(n) = value[key].as_u64().filter(|n| *n <= 1_u64 << 40) {
                        result[key] = json!(n);
                    }
                }
                if let Some(rect) = value["faceBox"].as_array().filter(|rect| rect.len() == 4 &&
                    rect.iter().all(|n| n.as_u64().is_some_and(|n| n <= 4096))) {
                    result["faceBox"] = json!(rect);
                }
            }
            if id == super::adapters::H3_VIDEO && value["runner"] == "sd-cpp"
                && let Some(steps @ (4 | 8)) = value["turboSteps"].as_u64()
                && let Some(assets) = super::adapters::h3_sd_assets(steps)
                && assets.iter().all(|asset| value["componentSha256"][asset.flag] == asset.sha256)
            {
                result["runner"] = json!("sd-cpp");
                result["turboSteps"] = json!(steps);
                result["firstLastFrame"] = json!(value["firstLastFrame"] == true);
            }
            if matches!(id, "flux-kontext-dev" | "minimax-h3-image-q4")
                && value["contextId"].as_str().is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                && value["modelReused"] == value["weightReuse"]
            {
                result["contextId"] = value["contextId"].clone();
                result["modelReused"] = value["modelReused"].clone();
                for key in ["workerPid", "loadCount", "contextJobs", "referenceCount"] {
                    if let Some(count) = value[key].as_u64().filter(|n| *n > 0 && *n <= u32::MAX as u64) {
                        result[key] = json!(count);
                    }
                }
            }
            if id == "wan2.2-i2v-a14b-gguf" && value["tiledVae"] == true
                && value["contextId"].as_str().is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                && value["modelReused"] == value["weightReuse"]
                && matches!(value["wanMemoryTier"].as_str(), Some("balanced" | "conservative"))
            {
                for key in ["contextId","modelReused","wanMemoryTier","tiledVae"] {
                    result[key] = value[key].clone();
                }
                for key in ["workerPid","loadCount","contextJobs","vaeTilePixels","highNoiseSteps","lowNoiseSteps","vramBudgetGiB"] {
                    if value[key].as_u64().is_some_and(|n| n > 0 && n <= u32::MAX as u64) { result[key] = value[key].clone(); }
                }
                if value["firstLastFrame"].is_boolean() { result["firstLastFrame"] = value["firstLastFrame"].clone(); }
                if value["attentionPolicy"] == "cuda-flash-requested" && value["parameterBackend"] == "disk-mmap" {
                    result["attentionPolicy"] = value["attentionPolicy"].clone();
                    result["parameterBackend"] = value["parameterBackend"].clone();
                }
                if let Some(n) = value["tensorLoadEvents"].as_u64().filter(|n| *n <= 1_000_000) {
                    result["tensorLoadEvents"] = json!(n);
                }
                if let Some(n) = value["minCommitBytes"].as_u64().filter(|n| *n <= 1_u64 << 40) {
                    result["minCommitBytes"] = json!(n);
                }
                let times = &value["expertPassSeconds"];
                if ["high", "low"].iter().all(|key| times[*key].as_f64().is_some_and(|s| (0.0..=7200.0).contains(&s))) {
                    result["expertPassSeconds"] = json!({"high": times["high"], "low": times["low"]});
                }
                if let Some(assets) = super::adapters::model(id).and_then(|m| m["components"].as_object()) {
                    let hashes = &value["componentSha256"];
                    if hashes.as_object().is_some_and(|obj| obj.len() == assets.len())
                        && assets.iter().all(|(name, asset)| asset.as_str().is_some_and(|key|
                        hashes[name] == super::adapters::manifest()["keyframeAssets"][key]["sha256"])) {
                        result["componentSha256"] = hashes.clone();
                        if value["distillation"] == "lightx2v-260412-dual-checkpoint" {
                            result["distillation"] = value["distillation"].clone();
                        }
                    }
                }
                if value["nativeRelease"] == super::adapters::manifest()["keyframeRuntime"]["release"] {
                    result["nativeRelease"] = value["nativeRelease"].clone();
                }
            }
            if matches!(
                value["modelIdentityScope"].as_str(),
                Some("prepared-download-record" | "prepared-local-weights" | "full-byte-chunk-sha256")
            ) {
                result["modelIdentityScope"] = value["modelIdentityScope"].clone();
            }
            if matches!(value["prefixCacheDevice"].as_str(), Some("cpu" | "cuda" | "mixed" | "none")) {
                result["prefixCacheDevice"] = value["prefixCacheDevice"].clone();
            }
            if id.starts_with("qwen-") && value["resultReused"].is_boolean() { result["resultReused"] = value["resultReused"].clone(); }
            if id.starts_with("qwen-") && let Some(prefix) = value.get("qwenPrefixCache") {
                result["qwenPrefixCache"] = super::execution::qwen_prefix(prefix).unwrap_or_else(|| json!({"status":"unverified","reason":"invalid-qwen-prefix"}));
            }
            if matches!(
                value["attentionBackend"].as_str(),
                Some("sageattention-2.2" | "comfy-kitchen-int8" | "pytorch-sdpa" | "default")
            ) {
                result["attentionBackend"] = value["attentionBackend"].clone();
            }
            if id.starts_with("krea2-")
                && value["styleLoraSha256"]
                    .as_str()
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                result["styleLoraSha256"] = value["styleLoraSha256"].clone();
            }
            if id.starts_with("krea2-") && let Some(hashes) = value["styleLoraSha256s"].as_array()
                && (1..=2).contains(&hashes.len()) && hashes.iter().all(|v| v.as_str().is_some_and(|s|
                    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())))
                && hashes.first() == result.get("styleLoraSha256")
            {
                result["styleLoraSha256s"] = json!(hashes);
            }
            if id.starts_with("krea2-") && let Some(execution) = krea_execution(&value["kreaExecution"]) {
                result["kreaExecution"] = execution;
            }
            let dwd = value["h3Decoder"] == "dwd" && value["h3Sampler"] == "pi-flow-v2"
                && value["h3Steps"] == 2 && value["h3VideoShift"] == 12 && value["h3AudioShift"] == 3
                && value["h3DwdDecodeMs"].as_f64().is_some_and(|n| n.is_finite() && n >= 0.);
            let turbo = matches!(value["turboSteps"].as_u64(), Some(4 | 8));
            let reference = id == "minimax-h3-ref2va" && value["nativeModelFormat"] == "h3-ref2va-comfy-packed-v1"
                && (value["h3VideoShift"] == 12 || value["h3VideoShift"] == 6 && value["turboSteps"] == 4 && value["h3Steps"] == 4)
                && value["h3AudioShift"] == 3
                && (value["h3Steps"] == 20 || turbo && value["h3Steps"] == value["turboSteps"])
                && value["h3ReferenceImages"].as_u64().is_some_and(|n| (1..=9).contains(&n));
            if reference || id == "minimax-h3" && value["nativeModelFormat"] == "h3-comfy-packed-v1" && (dwd || turbo) {
                result["nativeModelFormat"] = value["nativeModelFormat"].clone();
                if value["runner"] == "huiyu-h3-cuda" {
                    result["runner"] = json!("huiyu-h3-cuda");
                }
                if reference {
                    result["h3Steps"] = value["h3Steps"].clone();
                    result["h3ReferenceImages"] = value["h3ReferenceImages"].clone();
                } else if turbo && value["h3Steps"].as_u64().is_some_and(|n| matches!(n, 4 | 8)) {
                    result["h3Steps"] = value["h3Steps"].clone();
                }
                if dwd {
                    for key in ["h3Decoder", "h3Sampler", "h3Steps", "h3DwdDecodeMs"] {
                        result[key] = value[key].clone();
                    }
                } else {
                    if turbo {
                        result["turboSteps"] = value["turboSteps"].clone();
                    }
                    if matches!(value["h3Decoder"].as_str(), Some("original" | "lightvae-lite-fp16")) {
                        result["h3Decoder"] = value["h3Decoder"].clone();
                    }
                }
                if matches!(value["h3VideoShift"].as_u64(), Some(6 | 12)) && value["h3AudioShift"] == 3 {
                    result["h3VideoShift"] = value["h3VideoShift"].clone();
                    result["h3AudioShift"] = value["h3AudioShift"].clone();
                }
                if let Some(counts) = value.get("h3Conditioning") {
                    let mut captured = json!({});
                    for key in ["textHits", "textMisses", "visionHits", "visionMisses", "keyframeHits", "keyframeMisses",
                                "referenceHits", "referenceMisses",
                                "nvfp4FusedMatrices", "nvfp4EagerMatrices",
                                "textProjectionHits", "textProjectionMisses", "tokenRefinerHits", "tokenRefinerMisses",
                                "qkvLoraGroupedMatrices"] {
                        if let Some(n) = counts[key].as_u64().filter(|n| *n <= 1_000_000) { captured[key] = json!(n); }
                    }
                    if let Some(n) = counts["qkvLoraOmittedZeroBytes"].as_u64().filter(|n| *n <= 1_u64 << 33) {
                        captured["qkvLoraOmittedZeroBytes"] = json!(n);
                    }
                    result["h3Conditioning"] = captured;
                }
                if let Some(stats) = value.get("h3Modulation") {
                    let mut captured = json!({});
                    for key in ["boundBlocks", "scaleShiftCalls", "gatedResidualCalls", "eagerCalls"] {
                        if let Some(n) = stats[key].as_u64().filter(|n| *n <= 1_000_000) { captured[key] = json!(n); }
                    }
                    if let Some(kernel) = stats["kernel"].as_str().filter(|s| s.len() <= 48 && s.is_ascii()) {
                        captured["kernel"] = json!(kernel);
                    }
                    result["h3Modulation"] = captured;
                }
                if let Some(stats) = value.get("h3Rotary") {
                    let mut captured = json!({});
                    for key in ["calls", "verifiedRows", "verifiedCalls", "eagerCalls"] {
                        if let Some(n) = stats[key].as_u64().filter(|n| *n <= 1_000_000) { captured[key] = json!(n); }
                    }
                    if stats["kernel"] == "triton-cuda-bf16" { captured["kernel"] = stats["kernel"].clone(); }
                    result["h3Rotary"] = captured;
                }
            }
            if let Some(memory) = value.get("memoryScheduling") {
                result["memoryScheduling"] = memory_observation(memory).unwrap_or_else(
                    || json!({"status":"unverified","reason":"invalid-memory-scheduling"}),
                );
            }
            let video = &value["videoAcceleration"];
            if super::adapters::model(id).is_some_and(|m| m["media"] == "video")
                && matches!(video["device"].as_str(), Some("cuda" | "rocm" | "xpu"))
                && matches!(video["requested"].as_str(), Some("auto" | "sdpa" | "flash2" | "sage" | "h3-sol" | "h3-sla" | "h3-fused"))
                && matches!(video["selected"].as_str(), Some("sdpa" | "flash2" | "sage" | "h3-sol" | "h3-sla" | "h3-fused"))
                && matches!(video["encoder"].as_str(), Some("h264_nvenc" | "h264_amf" | "h264_qsv" | "libx264"))
                && ["sdpa", "slicedSdpa", "flash2", "sage"].iter().all(|key| video["calls"][*key].is_u64())
            {
                result["videoAcceleration"] = json!({
                    "device":video["device"], "requested":video["requested"], "selected":video["selected"], "encoder":video["encoder"],
                    "calls":{"sdpa":video["calls"]["sdpa"], "slicedSdpa":video["calls"]["slicedSdpa"],
                             "flash2":video["calls"]["flash2"], "sage":video["calls"]["sage"]}
                });
                if id == "minimax-h3" {
                    let stored = &mut result["videoAcceleration"];
                    for key in ["h3-sol", "h3-sla", "h3-fused"] {
                        if let Some(n) = video["calls"][key].as_u64().filter(|n| *n <= 10_000) {
                            stored["calls"][key] = json!(n);
                        }
                    }
                    let sparse = &video["sparse"];
                    if let Some(reason) = sparse["reason"].as_str().filter(|s| matches!(*s, "not-used" | "executed"
                        | "unsupported-layout" | "unsupported-shape" | "unsupported-model" | "unsupported-device"
                        | "short-sequence" | "dense-first-pass" | "compiled-kernel-unavailable" | "kernel-rejected-call")) {
                        let mut route = json!({"reason":reason});
                        if sparse["kernel"] == "comfy-kitchen-cuda" { route["kernel"] = sparse["kernel"].clone(); }
                        if matches!(sparse["routing"].as_str(), Some("top-k" | "adaptive")) { route["routing"] = sparse["routing"].clone(); }
                        if sparse["keepRatio"] == 0.15 || sparse["keepRatio"] == 0.10 { route["keepRatio"] = sparse["keepRatio"].clone(); }
                        for key in ["rows", "protectedRows"] {
                            if let Some(n) = sparse[key].as_u64().filter(|n| *n <= 1_000_000) { route[key] = json!(n); }
                        }
                        stored["sparse"] = route;
                    }
                }
            }
            if id.starts_with("moss-") {
                result["mossAcceleration"] = super::moss::acceleration(&value["mossAcceleration"])
                    .unwrap_or_else(
                        || json!({"status":"unverified","reason":"invalid-moss-acceleration"}),
                    );
                if let Some(execution) = value.get("mossExecution") {
                    result["mossExecution"] = super::moss::execution(execution).unwrap_or_else(
                        || json!({"status":"unverified","reason":"invalid-moss-execution"}));
                }
            }
            return result;
        }
    }
    anima::capture(value)
}

mod anima {
    use super::{memory_observation, upload_observation};
    use crate::generation::native::execution;
    use serde_json::{Value, json};

    pub(super) fn capture(value: &Value) -> Value {
        fn finite(value: &Value) -> Option<f64> {
            value.as_f64().filter(|n| n.is_finite() && *n >= 0.)
        }
        let parsed = (|| -> Option<Value> {
            if value["schemaVersion"] != 1
                || value["timingMode"] != "cpu-wall-no-extra-sync"
                || value["timingsAreAdditive"] != false
            {
                return None;
            }
            let mut result = json!({"schemaVersion":1,"timingMode":"cpu-wall-no-extra-sync",
                "timingsAreAdditive":false,"baseReused":value["baseReused"].as_bool()?,
                "existingReportSynchronization":value["existingReportSynchronization"].as_bool()?,
                "completedSteps":value["completedSteps"].as_u64()?,"timings":{}});
            if let Some(reused) = value.get("resultReused") {
                result["resultReused"] = json!(reused.as_bool()?);
            }
            if let Some(execution) = value.get("execution") {
                result["execution"] = execution::anima(execution).unwrap_or_else(|| json!({"status":"unverified","reason":"invalid-anima-execution"}));
            }
            if let Some(device) = value.get("accelerator") {
                let backend = device["backend"].as_str()?;
                let dtype = device["dtype"].as_str()?;
                if !matches!(backend, "cuda" | "rocm" | "xpu")
                    || !matches!(dtype, "float16" | "bfloat16" | "float32")
                {
                    return None;
                }
                result["accelerator"] = json!({
                    "backend":backend,"dtype":dtype,"sharedMemory":device["sharedMemory"].as_bool()?
                });
            }
            if let Some(policy) = value.get("memoryPolicy") {
                let policy = policy.as_str()?;
                if !matches!(policy, "resident" | "offload") {
                    return None;
                }
                result["memoryPolicy"] = json!(policy);
            }
            if let Some(memory) = value.get("memoryScheduling") {
                result["memoryScheduling"] = memory_observation(memory)?;
            }
            if let Some(revision) = value.get("samplingRevision") {
                if !matches!(
                    revision.as_str()?,
                    "anima-comfy-noise-tail-v2" | "anima-workflow-effects-v3"
                ) {
                    return None;
                }
                result["samplingRevision"] = revision.clone();
            }
            if let Some(revision) = value.get("maskExecutionRevision") {
                if revision.as_str()? != "clipseg-single-image-vision-v1" {
                    return None;
                }
                result["maskExecutionRevision"] = revision.clone();
            }
            if let Some(components) = value.get("componentReuse") {
                let components = components.as_array()?;
                let mut names = std::collections::HashSet::new();
                for component in components {
                    let name = component.as_str()?;
                    if !matches!(name, "text_encoder" | "vae" | "tokenizer" | "t5_tokenizer")
                        || !names.insert(name)
                    {
                        return None;
                    }
                }
                result["componentReuse"] = json!(components);
            }
            for key in [
                "workerWallSeconds",
                "imagePreparationWallSeconds",
                "modelAcquireWallSeconds",
                "pipelineWallSeconds",
                "compositeWallSeconds",
                "outputSaveSeconds",
                "residentFingerprintSeconds",
            ] {
                result["timings"][key] = json!(finite(&value["timings"][key])?);
            }
            if let Some(seconds) = value["timings"].get("postprocessWallSeconds") {
                result["timings"]["postprocessWallSeconds"] = json!(finite(seconds)?);
            }
            if let Some(seconds) = value["timings"].get("dependencySetupWallSeconds") {
                result["timings"]["dependencySetupWallSeconds"] = json!(finite(seconds)?);
            }
            if let Some(loading) = value.get("loading").filter(|v| !v.is_null()) {
                if loading["strategy"] != "component-sequential-v1" {
                    return None;
                }
                let components = loading["components"].as_array()?;
                if components.len() > 4 {
                    return None;
                }
                let mut names = std::collections::HashSet::new();
                let mut captured_components = Vec::new();
                for component in components {
                    let name = component["name"].as_str()?;
                    if !matches!(
                        name,
                        "text_encoder" | "text_conditioner" | "transformer" | "vae"
                    ) || !names.insert(name)
                    {
                        return None;
                    }
                    let captured = json!({"name":name,
                        "readWallSeconds":finite(&component["readWallSeconds"])?,
                        "uploadWallSeconds":finite(&component["uploadWallSeconds"])?,
                        "upload":upload_observation(&component["upload"])?});
                    captured_components.push(captured);
                }
                result["loading"] =
                    json!({"strategy":"component-sequential-v1","components":captured_components});
            }
            if let Some(loading) = value.get("loraLoading") {
                let mode = loading["mode"].as_str()?;
                let count = loading["adapterCount"].as_u64()?;
                let uploads = loading["uploads"].as_array()?;
                if !matches!(mode, "load" | "hotswap") || count == 0 || count > 16 || uploads.len() > 32
                {
                    return None;
                }
                let mut captured_uploads = Vec::new();
                for transfer in uploads {
                    let index = transfer["adapterIndex"].as_u64()?;
                    let device = transfer["deviceIndex"].as_u64()?;
                    if index >= count || device > 255 {
                        return None;
                    }
                    captured_uploads.push(json!({"adapterIndex":index,"deviceIndex":device,
                        "wallSeconds":finite(&transfer["wallSeconds"])?,
                        "upload":upload_observation(&transfer["upload"])?}));
                }
                result["loraLoading"] = json!({"mode":mode,"adapterCount":count,
                    "wallSeconds":finite(&loading["wallSeconds"])?,"uploads":captured_uploads});
            }
            if let Some(restore) = value.get("fusionRestore") {
                let mut captured = json!({"wallSeconds":finite(&restore["wallSeconds"])?});
                for (key, maximum) in [
                    ("sourceBytes", 1_u64 << 40),
                    ("snapshotBytes", 1 << 40),
                    ("bufferPeakBytes", 32 * 1024 * 1024),
                    ("copyCalls", 1_000_000),
                    ("pipelinedGroups", 1_000_000),
                    ("serialGroups", 1_000_000),
                ] {
                    let count = restore[key].as_u64()?;
                    if count > maximum {
                        return None;
                    }
                    captured[key] = json!(count);
                }
                result["fusionRestore"] = captured;
            }
            let groups: [(&str, &[&str], &[&str]); 3] = [
                (
                    "textCache",
                    &[],
                    &[
                        "hits",
                        "misses",
                        "partialNegativeHits",
                        "entries",
                        "cpuBytes",
                    ],
                ),
                (
                    "maskCache",
                    &["used", "modelReused", "resultReused", "visionReused"],
                    &["resultBytes", "visionBytes", "visionEncodes"],
                ),
                (
                    "teaCache",
                    &[],
                    &[
                        "fullComputes",
                        "skippedComputes",
                        "skippedBlocks",
                        "resets",
                        "nonfinite",
                    ],
                ),
            ];
            for (group, flags, counters) in groups {
                let source = value[group].as_object()?;
                result[group] = json!({"enabled":source.get("enabled")?.as_bool()?});
                for &key in flags {
                    if let Some(v) = source.get(key) {
                        result[group][key] = json!(v.as_bool()?);
                    }
                }
                for &key in counters {
                    if let Some(v) = source.get(key) {
                        result[group][key] = json!(v.as_u64()?);
                    }
                }
            }
            if let Some(v) = value["maskCache"].get("fingerprintSeconds") {
                result["maskCache"]["fingerprintSeconds"] = json!(finite(v)?);
            }
            if let Some(reason) = value["teaCache"].get("reason") {
                let reason = reason.as_str()?;
                if !matches!(
                    reason,
                    "matched-profile"
                        | "request-disabled"
                        | "no-matching-profile"
                        | "builtin-anima"
                        | "threshold-zero"
                        | "calibration"
                ) {
                    return None;
                }
                result["teaCache"]["reason"] = json!(reason);
            }
            if let Some(algorithm) = value["teaCache"].get("algorithm") {
                if !matches!(
                    algorithm.as_str()?,
                    "anima-teacache-e7a7382-v1" | "calibrated-local"
                ) {
                    return None;
                }
                result["teaCache"]["algorithm"] = algorithm.clone();
                let threshold = finite(&value["teaCache"]["threshold"])?;
                if threshold > 1. {
                    return None;
                }
                result["teaCache"]["threshold"] = json!(threshold);
            }
            let memory = &value["memory"];
            let index = memory["deviceIndex"].as_u64().filter(|index| *index <= 999)?;
            if memory["scope"] != "image-preparation-through-pipeline" {
                return None;
            }
            let mut captured = json!({"deviceIndex":index,"scope":"image-preparation-through-pipeline"});
            match memory["status"].as_str()? {
                "per-job-allocator" => {
                    captured["status"] = json!("per-job-allocator");
                    captured["reason"] = Value::Null;
                    for key in ["peakAllocatedBytes", "peakReservedBytes"] {
                        captured[key] = json!(memory[key].as_u64()?);
                    }
                    for key in ["currentAllocatedBytes", "currentReservedBytes"] {
                        if let Some(value) = memory.get(key) {
                            captured[key] = json!(value.as_u64()?);
                        }
                    }
                }
                "unverified" => {
                    let reason = memory["reason"].as_str()?;
                    if !matches!(
                        reason,
                        "cuda-uninitialized-at-window-start" | "device-uninitialized-at-window-start"
                            | "unsupported-allocator"
                            | "allocator-observation-error"
                    ) || !memory["peakAllocatedBytes"].is_null()
                        || !memory["peakReservedBytes"].is_null()
                    {
                        return None;
                    }
                    captured["status"] = json!("unverified");
                    captured["reason"] = json!(reason);
                    captured["peakAllocatedBytes"] = Value::Null;
                    captured["peakReservedBytes"] = Value::Null;
                }
                _ => return None,
            }
            result["memory"] = captured;
            if let Some(refinement) = value.get("refinement") {
                let operations = refinement["vaeOperations"].as_array()?;
                if operations.len() > 4 {
                    return None;
                }
                let tile = |source: &Value| -> Option<Value> {
                    let mut captured = json!({});
                    for key in ["tileSize", "overlap", "tileCount"] {
                        let number = source[key].as_u64()?;
                        if number > 1_000_000 {
                            return None;
                        }
                        captured[key] = json!(number);
                    }
                    let device = source["outputDevice"].as_str()?;
                    if !matches!(device, "cpu" | "cuda" | "xpu") {
                        return None;
                    }
                    captured["outputDevice"] = json!(device);
                    Some(captured)
                };
                let mut parsed_operations = Vec::new();
                for operation in operations {
                    let kind = operation["kind"].as_str()?;
                    let mode = operation["mode"].as_str()?;
                    if !matches!(kind, "encode" | "decode") || !matches!(mode, "full" | "tiled") {
                        return None;
                    }
                    let mut captured = tile(operation)?;
                    captured["kind"] = json!(kind);
                    captured["mode"] = json!(mode);
                    parsed_operations.push(captured);
                }
                result["refinement"] = json!({"vaeOperations":parsed_operations,"upscale":null});
                if let Some(revision) = refinement.get("rcasExecutionRevision") {
                    if revision.as_str()? != "rcas-fp32-rows128-v1" {
                        return None;
                    }
                    result["refinement"]["rcasExecutionRevision"] = revision.clone();
                }
                if !refinement["upscale"].is_null() {
                    let source = &refinement["upscale"];
                    let mut captured = tile(source)?;
                    if let Some(revision) = source.get("executionRevision") {
                        if revision.as_str()? != "remacri-no-single-cat-packed-v1" {
                            return None;
                        }
                        captured["executionRevision"] = revision.clone();
                    }
                    if let Some(loading) = source.get("loading") {
                        captured["loading"] = json!({
                            "readWallSeconds":finite(&loading["readWallSeconds"])?,
                            "uploadWallSeconds":finite(&loading["uploadWallSeconds"])?,
                            "upload":upload_observation(&loading["upload"])?});
                        if let Some(hit) = loading.get("cacheHit") {
                            captured["loading"]["cacheHit"] = json!(hit.as_bool()?);
                        }
                        if let Some(seconds) = loading.get("fingerprintWallSeconds") {
                            captured["loading"]["fingerprintWallSeconds"] = json!(finite(seconds)?);
                        }
                    }
                    result["refinement"]["upscale"] = captured;
                }
            }
            Some(result)
        })();
        parsed.unwrap_or_else(|| json!({"status":"unverified","reason":if value.is_null(){"worker-metrics-missing"}else{"invalid-worker-metrics"}}))
    }
}
