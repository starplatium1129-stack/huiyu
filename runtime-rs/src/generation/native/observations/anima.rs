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
