use super::*;
use std::sync::LazyLock;

static PLACEHOLDER: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)\{\{[^{}\r\n]+\}\}|\$\{[^{}\r\n]+\}|<(?:character|character_id|outfit|outfit_id|scene|prompt|name)>").unwrap()
});

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    kind: String,
    id: String,
    field: String,
    code: &'static str,
    severity: &'static str,
    message: String,
}

fn fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "character" => &[
            "popular.identityProse",
            "popular.identityTokens",
            "popular.negativeTokens",
            "popular.exactTokens",
            "popular.exactPrefixes",
            "popular.aliases",
            "popular.characterTokens",
            "popular.copyrightTokens",
        ],
        "outfit" => &[
            "outfit.prose",
            "outfit.tokens",
            "outfit.identityTokensOverride",
            "outfit.identityProseOverride",
        ],
        "scene" => &[
            "prompt",
            "negative",
            "animaCaption",
            "promptProse",
            "identityTokensOverride",
            "identityProseOverride",
        ],
        "blueprint" => &[
            "promptTokens",
            "negativeTokens",
            "promptProse",
            "animaCaption",
            "nsfwTokens",
            "nsfwProse",
            "identityTokensOverride",
            "identityProseOverride",
            "characterTokens",
        ],
        _ => &[],
    }
}

fn at<'a>(data: &'a Value, field: &str) -> &'a Value {
    field.split('.').fold(data, |value, key| &value[key])
}

fn strings(value: &Value) -> Vec<&str> {
    if let Some(value) = value.as_str() {
        vec![value]
    } else {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    }
}

fn issue(
    kind: &str,
    id: &str,
    field: &str,
    code: &'static str,
    severity: &'static str,
    message: String,
) -> Issue {
    Issue {
        kind: kind.into(),
        id: id.into(),
        field: field.into(),
        code,
        severity,
        message,
    }
}

pub fn policy() -> Value {
    json!({
        "id": "studio-prompt-craft/source-v1",
        "scope": "changed-source-fields",
        "blocks": ["unresolved-placeholder"],
        "warnings": [],
        "pinnedFields": "existing-byte-baseline",
    })
}

/// Checks changed prompt source fields for unresolved template placeholders.
pub(super) fn review(diffs: &[Value], connection: &Connection, source: &Path) -> Result<Value> {
    let mut issues = Vec::new();
    let mut checked_fields = 0;
    let mut pins = validation::PinPolicy::default();
    for diff in diffs {
        let kind = diff["kind"].as_str().unwrap_or("");
        let id = diff["id"].as_str().unwrap_or("");
        if diff["after"].is_null() {
            continue;
        }
        let before = &diff["before"]["data"];
        let after = &diff["after"]["data"];
        let pinned =
            kind == "scene" && pins.select(connection, source)?["scenes"].get(id).is_some();
        let context_changed = [
            "adult",
            "outfitId",
            "characterId",
            "char",
            "generatedRecipe",
        ]
        .iter()
        .any(|field| before[*field] != after[*field]);
        if matches!(kind, "scene" | "blueprint")
            && after.get("generatedRecipe").is_some()
            && (context_changed
                || fields(kind)
                    .iter()
                    .any(|field| at(before, field) != at(after, field)))
        {
            crate::maintenance::generated::validate(after, kind == "blueprint").map_err(
                |error| {
                    ApiError::invalid(format!("{kind}:{id}.generatedRecipe: {}", error.message))
                },
            )?;
        }
        for field in fields(kind) {
            let value = at(after, field);
            if !context_changed && value == at(before, field)
                || pinned && validation::PINNED_FIELDS.contains(field)
            {
                continue;
            }
            checked_fields += 1;
            for text in strings(value) {
                if let Some(found) = PLACEHOLDER.find(text) {
                    issues.push(issue(
                        kind,
                        id,
                        field,
                        "unresolved-placeholder",
                        "error",
                        format!("存在未替换占位符 {}", found.as_str()),
                    ));
                }
            }
        }
    }
    let blocked: Vec<_> = issues
        .iter()
        .filter(|issue| issue.severity == "error")
        .collect();
    if !blocked.is_empty() {
        let details = blocked
            .iter()
            .take(12)
            .map(|issue| {
                format!(
                    "{}:{}.{} [{}] {}",
                    issue.kind, issue.id, issue.field, issue.code, issue.message
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        return Err(ApiError::new(
            422,
            "PROMPT_CRAFT_REJECTED",
            format!(
                "提示词规范检查拦截 {} 项问题，整批未保存：\n{details}",
                blocked.len()
            ),
        ));
    }
    Ok(json!({
        "policy": "studio-prompt-craft/source-v1",
        "checkedFields": checked_fields,
        "issues": issues,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(
            "CREATE TABLE content_records (kind TEXT, id TEXT, payload TEXT, deleted INTEGER);",
        )
        .expect("create table");
        conn
    }

    #[test]
    fn policy_only_blocks_unresolved_placeholders_and_omits_not_checked() {
        let p = policy();
        assert_eq!(p["blocks"], json!(["unresolved-placeholder"]));
        assert!(p.get("notChecked").is_none());
    }

    #[test]
    fn review_rejects_unresolved_placeholder() {
        let conn = memory_db();
        let diffs = vec![json!({
            "kind": "blueprint",
            "id": "bp_test",
            "before": null,
            "after": {
                "data": {
                    "promptTokens": ["{{character}}", "smiling"],
                    "negativeTokens": []
                }
            }
        })];
        let err = review(&diffs, &conn, Path::new(".")).expect_err("placeholder must be rejected");
        assert_eq!(err.status, 422);
        assert_eq!(err.code, "PROMPT_CRAFT_REJECTED");
        assert!(err.message.contains("{{character}}"));
    }

    #[test]
    fn review_allows_common_negative_words_and_omits_visual_review() {
        let conn = memory_db();
        let diffs = vec![json!({
            "kind": "blueprint",
            "id": "bp_neg",
            "before": null,
            "after": {
                "data": {
                    "promptTokens": ["masterpiece", "best quality", "smiling"],
                    "negativeTokens": ["worst quality", "low quality", "bad anatomy", "bad hands"]
                }
            }
        })];
        let result = review(&diffs, &conn, Path::new(".")).expect("common negatives must pass");
        assert!(result.get("visualReview").is_none());
        assert_eq!(result["issues"], json!([]));
        assert!(result["checkedFields"].as_u64().unwrap() >= 2);
    }
}
