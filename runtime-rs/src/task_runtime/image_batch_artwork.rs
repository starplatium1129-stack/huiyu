use super::*;

/** Mirrors the image result contract: recorded provider facts override recipe inputs. */
pub(super) async fn save(
    storage: &Storage,
    principal: &str,
    task: &TaskRecord,
) -> Result<(String, String)> {
    let alias = task
        .result_refs
        .iter()
        .find(|output| output.index == 0 && output.mime.starts_with("image/"))
        .ok_or_else(|| ApiError::invalid("Batch image result is unavailable"))?
        .alias
        .as_str();
    let id = format!("task-{}-0", task.task_id);
    let existing = storage
        .request(json!({"kind":"getArtwork","id":id}), principal)
        .await?;
    if !existing.is_null() {
        if !existing["deletedAt"].is_null() {
            return Err(ApiError::new(
                409,
                "ARTWORK_DELETED",
                "该作品已移入回收站，请先恢复原作品再核对批次。",
            ));
        }
        if existing["body"]["image_id"] == alias || existing["image_id"] == alias {
            return Ok((id, alias.to_owned()));
        }
        return Err(ApiError::invalid(
            "Batch artwork identity belongs to another image",
        ));
    }
    let context = &task.metadata["context"];
    let mut record = context["history"].as_object().cloned().unwrap_or_default();
    // Provider facts override the recipe, including an explicit null. Do
    // not clone unrelated diagnostics/checkpoints just to save a work card.
    let actual = |key: &str| task.metadata.get(key).or_else(|| task.input.get(key));
    for key in [
        "engine",
        "provider",
        "profile",
        "model",
        "checkpoint",
        "seed",
        "size",
        "prompt",
        "negative",
        "cfg",
        "steps",
        "sampler",
        "scheduler",
        "lora",
        "loraId",
        "loraStrength",
        "loras",
        "styleLoraId",
        "styleLoraStrength",
        "styleLoras",
        "preview",
        "hiresFix",
        "hiresScale",
        "hiresUpscaler",
        "hiresSteps",
        "hiresCfg",
        "hiresDenoise",
        "faceDetailer",
    ] {
        record.remove(key);
    }
    for key in [
        "prompt",
        "negative",
        "seed",
        "cfg",
        "steps",
        "sampler",
        "scheduler",
        "loraId",
        "loraStrength",
        "loras",
        "styleLoraId",
        "styleLoraStrength",
        "styleLoras",
        "preview",
        "hiresFix",
        "hiresScale",
        "hiresUpscaler",
        "hiresSteps",
        "hiresCfg",
        "hiresDenoise",
        "faceDetailer",
        "sketchControl",
        "sketchControlModel",
        "regions",
    ] {
        if key == "seed" && actual(key).is_none_or(|seed| seed.as_u64().is_none()) {
            continue;
        }
        if let Some(value) = actual(key) {
            record.insert(key.into(), value.clone());
        }
    }
    for (from, to) in [
        ("profileId", "profile"),
        ("modelId", "model"),
        ("modelId", "checkpoint"),
        ("loraId", "lora"),
    ] {
        if let Some(value) = actual(from) {
            record.insert(to.into(), value.clone());
        }
    }
    if let (Some(width), Some(height)) = (
        actual("width").and_then(Value::as_u64),
        actual("height").and_then(Value::as_u64),
    ) {
        record.insert("size".into(), json!(format!("{width}x{height}")));
    }
    for (key, value) in [
        ("id", json!(id)),
        ("image_id", json!(alias)),
        ("timestamp", json!(task.created_at)),
        (
            "engine",
            json!(match task.kind {
                TaskKind::Creative => "krea2",
                TaskKind::Qwen => "qwen-image",
                TaskKind::Moss => "moss-image",
                _ => "anima",
            }),
        ),
        ("provider", json!(task.provider)),
        ("taskId", json!(task.task_id)),
        ("outputIndex", json!(0)),
        ("favorite", json!(false)),
        ("rating", json!({})),
        ("version", json!(1)),
    ] {
        record.insert(key.into(), value);
    }
    storage.request(json!({"kind":"appendArtwork","operationId":format!("batch-artwork:{}",task.task_id),"artwork":record}), principal).await?;
    Ok((id, alias.to_owned()))
}
