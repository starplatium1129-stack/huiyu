use super::{
    Call, Client, Failure, Result,
    arguments::{agent_name, int_range, js_string, safe_integer, safe_text, truthy},
};
use http::StatusCode;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn card_id(id: &str) -> bool {
    id.strip_prefix("card-").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

pub fn valid_project_id(id: &str) -> bool {
    !id.trim().is_empty()
        && id.chars().count() <= 160
        && !id.chars().any(char::is_control)
        && !id.contains(['/', '\\'])
        && !id.contains("..")
}

type Query = BTreeMap<String, String>;
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(39)
    .remove(b'(')
    .remove(b')');
pub fn segment(s: &str) -> String {
    utf8_percent_encode(s, COMPONENT).to_string()
}

fn path(route: &str, params: &Query) -> String {
    if params.is_empty() {
        return route.into();
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params)
        .finish();
    format!("{route}?{query}")
}

pub async fn dispatch(client: &Client<'_>, call: Call<'_>) -> Result<Value> {
    match call.action {
        "health" => client.get("/api/muse/health").await,
        "queue" => {
            call.no_params()?;
            client.get("/api/muse/queue").await
        }
        "models" => {
            let mut q = Query::new();
            for (name, value) in call.params {
                let msg = "models 只接受可选的 modelId 和 character 文本。";
                if !matches!(name.as_str(), "modelId" | "character") {
                    return Err(msg.into());
                }
                let text = safe_text(value.as_str().ok_or(msg)?, 160, &name)?;
                q.insert(name, text.into());
            }
            // This in-memory server always registers the options route in the shared Muse router.
            let receipt = client.get(&path("/api/muse/options", &q)).await?;
            if !receipt["models"].is_array() {
                return Err(Failure::invalid_response("模型接口缺少模型列表。"));
            }
            Ok(receipt)
        }
        "detail" => {
            let invalid = "detail 需要 params.kind 和 params.id。";
            let kind = call
                .params
                .get("kind")
                .and_then(Value::as_str)
                .ok_or(invalid)?;
            let id = call
                .params
                .get("id")
                .and_then(Value::as_str)
                .ok_or(invalid)?;
            if call.params.len() != 2 {
                return Err(invalid.into());
            }
            if !matches!(kind, "character" | "outfit" | "scene" | "blueprint")
                || id.split('/').any(|part| matches!(part, "" | "." | ".."))
            {
                return Err("请使用目录返回的类型和完整 ID。".into());
            }
            let id = id.split('/').map(segment).collect::<Vec<_>>().join("/");
            client.get(&format!("/api/muse/catalog/{kind}/{id}")).await
        }
        "catalog" => {
            let mut q = history_or_catalog_params(&call)?;
            q.entry("pageSize".into()).or_insert_with(|| "5".into());
            client.get(&path("/api/muse/catalog", &q)).await
        }
        "recent" | "errors" => history(client, &call).await,
        "gallery_list" => gallery_list(client, &call).await,
        "gallery_show" => gallery_show(client, &call).await,
        "preview" => preview(client, &call).await,
        "memory_search" => memory_search(client, &call).await,
        "studio_projects" => {
            call.no_params()?;
            client.get("/api/muse/studio/projects").await
        }
        "studio_project" | "card_show" => {
            call.allow_params(&["id"])?;
            let id = call
                .params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("请提供字符串 id。")?;
            let resource = if call.action == "card_show" {
                if !card_id(id) {
                    return Err("角色卡 ID 无效。".into());
                }
                "cards"
            } else {
                if !valid_project_id(id) {
                    return Err("工作室项目 ID 无效。".into());
                }
                "projects"
            };
            client
                .get(&format!("/api/muse/studio/{resource}/{}", segment(id)))
                .await
        }
        "card_list" => {
            call.allow_params(&["search"])?;
            let mut q = Query::new();
            if let Some(search) = call.params.get("search") {
                let text = search.as_str().ok_or("search 须为字符串。")?;
                if !text.is_empty() {
                    q.insert("search".into(), safe_text(text, 160, "search")?.into());
                }
            }
            client.get(&path("/api/muse/studio/cards", &q)).await
        }
        _ => Err("请选择有效的绘图操作。".into()),
    }
}

fn history_or_catalog_params(call: &Call<'_>) -> Result<Query> {
    let allowed: &[&str] = match call.action {
        "catalog" => &[
            "kind",
            "search",
            "character",
            "category",
            "rating",
            "semantic",
            "sort",
            "page",
            "pageSize",
        ],
        "recent" => &["agent", "status", "since", "before", "limit"],
        _ => &["agent", "since", "before", "limit"],
    };
    let mut q = Query::new();
    for (k, v) in &call.params {
        let name = if k == "page-size" { "pageSize" } else { k };
        let valid = match name {
            "semantic" => v.is_boolean(),
            "sort" => matches!(
                v.as_str(),
                Some("relevance" | "order" | "title" | "newest" | "updated")
            ),
            _ => v.is_string() || safe_integer(v).is_some(),
        };
        if !allowed.contains(&name) || !valid {
            return Err(format!("无效的查询参数：{k}").into());
        }
        q.insert(name.into(), js_string(v));
    }
    Ok(q)
}

pub fn check_history_params(call: &Call<'_>) -> Result<()> {
    history_or_catalog_params(call).map(|_| ())
}

async fn history(client: &Client<'_>, call: &Call<'_>) -> Result<Value> {
    let mut q = history_or_catalog_params(call)?;
    q.entry("limit".into()).or_insert_with(|| "10".into());
    let agent = q.remove("agent");
    if let Some(a) = &agent {
        agent_name(a)?;
    }
    let status = q.remove("status");
    if status.as_deref().is_some_and(|s| {
        !matches!(
            s,
            "waiting"
                | "queued"
                | "running"
                | "cancelling"
                | "succeeded"
                | "failed"
                | "cancelled"
                | "interrupted"
                | "completed"
        )
    }) {
        return Err("--status 需要有效的任务状态。".into());
    }
    let page = path("/api/muse/jobs", &q);
    if call.action == "errors" {
        return errors(&client.get(&page).await?, None, agent.as_deref());
    }
    if agent.is_none() && status.is_none() {
        return client.get(&page).await;
    }
    if let Some(a) = &agent {
        q.insert("agent".into(), a.clone());
    }
    if let Some(s) = &status {
        q.insert("status".into(), s.clone());
    }
    let mut receipt = match client.get(&path("/api/muse/jobs", &q)).await {
        Err(e)
            if matches!(
                e.status,
                Some(StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY)
            ) =>
        {
            client.get(&page).await?
        }
        result => result?,
    };
    let prefix = agent.map(|a| format!("{a}_"));
    let rows = receipt
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .ok_or("历史回执缺少任务清单。")?;
    rows.retain(|r| {
        prefix
            .as_ref()
            .is_none_or(|p| r["batchKey"].as_str().is_some_and(|key| key.starts_with(p)))
            && status
                .as_ref()
                .is_none_or(|s| r["status"].as_str() == Some(s))
    });
    receipt["batches"] = Value::Array(
        rows.iter()
            .filter(|r| r["entryType"] == "batch")
            .cloned()
            .collect(),
    );
    Ok(receipt)
}

fn copy_fields(source: &Value, target: &mut Value, fields: &[&str]) {
    for &field in fields {
        if let Some(v) = source.get(field) {
            target[field] = v.clone();
        }
    }
}

pub fn errors(receipt: &Value, batch: Option<&str>, agent: Option<&str>) -> Result<Value> {
    let rows = receipt["items"]
        .as_array()
        .ok_or_else(|| Failure::invalid_response("回执缺少任务列表。"))?;
    let prefix = agent.map(|a| format!("{a}_"));
    let mut items = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        let key = batch.or(row["batchKey"].as_str());
        if prefix
            .as_ref()
            .is_some_and(|p| !key.is_some_and(|k| k.starts_with(p)))
        {
            continue;
        }
        let mut ctx = json!({});
        copy_fields(
            row,
            &mut ctx,
            &["batchKey", "requestKey", "modelId", "statusPath"],
        );
        if let Some(batch) = batch {
            ctx["batchKey"] = batch.into();
            ctx["item"] = (i + 1).into();
        }
        if let Some(id) = row.get("jobId").filter(|v| !v.is_null()).or_else(|| {
            (row["entryType"] == "image")
                .then(|| row.get("id"))
                .flatten()
        }) {
            ctx["jobId"] = id.clone();
        }
        if let Some(time) = row
            .get("createdAt")
            .filter(|v| !v.is_null())
            .or_else(|| receipt.get("createdAt"))
        {
            ctx["createdAt"] = time.clone();
        }
        let status = row["status"].as_str().unwrap_or("");
        if (truthy(&row["error"]) && status != "cancelled")
            || row["failedCount"].as_i64().unwrap_or_default() > 0
            || matches!(status, "failed" | "interrupted")
        {
            let mut issue = ctx.clone();
            issue["stage"] = "generation".into();
            issue["code"] = row["code"].clone();
            copy_fields(row, &mut issue, &["status", "failedCount"]);
            issue["message"] = if truthy(&row["error"]) {
                row["error"].clone()
            } else if truthy(&row["failedCount"]) {
                "此批次含失败项，请按批次编号查询明细。".into()
            } else {
                "任务已停止，回执没有详细错误信息。".into()
            };
            items.push(issue);
        }
        let delivery = row["deliveryStatus"].as_str().unwrap_or("");
        let (code, status, message) = match delivery {
            "expired" => (
                delivery,
                delivery,
                "原图已过期，请在出图机检查是否仍有本地副本。",
            ),
            "integrityError" => (
                delivery,
                delivery,
                "中转校验原图失败，请核对出图机的原图和回执。",
            ),
            "storageFull" => (delivery, delivery, "中转存储已满，请检查容量。"),
            "invalidReceipt" => (delivery, delivery, "原图回执缺少有效的大小、地址或校验值。"),
            "" if status == "succeeded" && row["resultAvailable"] == false => (
                "RESULT_UNAVAILABLE",
                status,
                "生成已完成，回执显示原图不可用。请核对保留期和出图机上的文件。",
            ),
            _ => continue,
        };
        ctx["stage"] = "delivery".into();
        ctx["status"] = status.into();
        ctx["code"] = code.into();
        ctx["message"] = message.into();
        items.push(ctx);
    }
    let mut out = json!({"scope":if batch.is_some() { "batch" } else { "historyPage" }, "scanned":rows.len(), "nextBefore":receipt["nextBefore"], "items":items});
    if let Some(b) = batch {
        out["batchKey"] = b.into();
    }
    if let Some(a) = agent {
        out["agent"] = a.into();
    }
    if truthy(&receipt["relayUpdatedAt"]) {
        copy_fields(receipt, &mut out, &["relayUpdatedAt", "laptopOnline"]);
    }
    Ok(out)
}

async fn gallery_list(client: &Client<'_>, call: &Call<'_>) -> Result<Value> {
    let mut q = Query::from([("pageSize".into(), "10".into())]);
    for (k, v) in &call.params {
        let invalid = || Failure::from(format!("无效的作品册查询参数：{k}"));
        if !v.is_string() && !v.is_boolean() && safe_integer(v).is_none() {
            return Err(invalid());
        }
        let text = js_string(v);
        let text = match k.as_str() {
            "semantic" if v.is_boolean() => text,
            "sort" if matches!(v.as_str(), Some("relevance" | "newest")) => text,
            "page" => int_range(&text, 200, "--page")?.to_string(),
            "pageSize" => int_range(&text, 50, "--page-size")?.to_string(),
            "kind" | "favorite" | "reviewState" => {
                let (label, choices): (&str, &[&str]) = match k.as_str() {
                    "kind" => ("--kind", &["all", "image", "video", "audio"]),
                    "favorite" => ("--favorite", &["true", "false", "1", "0"]),
                    _ => ("--review-state", &["candidate", "preferred", "rejected"]),
                };
                let normalized = if k == "reviewState" {
                    text
                } else {
                    text.trim().to_ascii_lowercase()
                };
                if !choices.contains(&normalized.as_str()) {
                    return Err(format!("{label} 须为 {}。", choices.join("、")).into());
                }
                normalized
            }
            "character" | "search" | "tag" | "engine" | "model" => {
                if text.trim().is_empty() {
                    continue;
                }
                let max = match k.as_str() {
                    "search" => 200,
                    "engine" => 80,
                    _ => 160,
                };
                safe_text(&text, max, &format!("--{k}"))?.into()
            }
            _ => return Err(invalid()),
        };
        q.insert(k.clone(), text);
    }
    client.get(&path("/api/muse/gallery", &q)).await
}

fn gallery_target(call: &Call<'_>) -> Result<(String, Query)> {
    let invalid = "作品查询需要字符串或整数 id。";
    let id = call.params.get("id").ok_or(invalid)?;
    let numeric = safe_integer(id).is_some();
    if !numeric && !id.is_string() {
        return Err(invalid.into());
    }
    let id_type = call
        .params
        .get("idType")
        .map(|v| v.as_str().ok_or(invalid))
        .transpose()?
        .or(numeric.then_some("number"));
    let raw = js_string(id);
    let id = raw.trim();
    if id.is_empty()
        || id == "."
        || raw.chars().count() > 256
        || raw.chars().any(char::is_control)
        || raw.contains(['/', '\\'])
        || raw.contains("..")
    {
        return Err("作品 ID 格式无效。".into());
    }
    let mut q = Query::new();
    if let Some(t) = id_type {
        if !matches!(t, "string" | "number") {
            return Err("--id-type 须为 string 或 number。".into());
        }
        q.insert("idType".into(), t.into());
    }
    Ok((format!("/api/muse/gallery/{}", segment(id)), q))
}

async fn gallery_show(client: &Client<'_>, call: &Call<'_>) -> Result<Value> {
    call.allow_params(&["id", "idType", "includePreview", "previewMaxEdge"])?;
    let edge = call.preview_edge()?;
    let (route, mut q) = gallery_target(call)?;
    let mut receipt = client.get(&path(&route, &q)).await?;
    if let Some(edge) = edge {
        q.insert("maxEdge".into(), edge.to_string());
        // Bind the preview to the exact ID type selected by the initial lookup.
        if let Some(t) = receipt["item"]["idType"].as_str() {
            q.insert("idType".into(), t.into());
        }
        let preview = client.get(&path(&format!("{route}/preview"), &q)).await;
        super::receipt::attach_preview(&mut receipt, preview);
    }
    Ok(receipt)
}

async fn preview(client: &Client<'_>, call: &Call<'_>) -> Result<Value> {
    let (route, mut q) = if call.batch.is_some() {
        call.allow_params(&["maxEdge", "quality", "format"])?;
        let key = call.required_key()?;
        let item = call.item_number().unwrap_or(1);
        (
            format!("/api/muse/preview/batch/{key}"),
            Query::from([("item".into(), item.to_string())]),
        )
    } else {
        call.allow_params(&["id", "idType", "maxEdge", "quality", "format"])?;
        let (route, q) = gallery_target(call)?;
        (format!("{route}/preview"), q)
    };
    for (field, range) in [("maxEdge", 128..=768), ("quality", 40..=92)] {
        if let Some(value) = call.params.get(field) {
            let n = safe_integer(value)
                .filter(|n| range.contains(n))
                .ok_or_else(|| {
                    format!("{field} 须为 {} 至 {} 的整数。", range.start(), range.end())
                })?;
            q.insert(field.into(), n.to_string());
        }
    }
    if let Some(format) = call.params.get("format") {
        let format = format
            .as_str()
            .filter(|s| matches!(*s, "jpeg" | "webp"))
            .ok_or("format 须为 jpeg 或 webp。")?;
        q.insert("format".into(), format.into());
    }
    client.get(&path(&route, &q)).await
}

async fn memory_search(client: &Client<'_>, call: &Call<'_>) -> Result<Value> {
    call.allow_params(&["search", "q", "character", "limit", "includeArchive"])?;
    let mut q = Query::new();
    let search = match (call.params.get("search"), call.params.get("q")) {
        (Some(v), None) | (None, Some(v)) => v.as_str(),
        _ => None,
    }
    .ok_or("请用 search 或 q 提供一个记忆搜索词。")?;
    q.insert("search".into(), safe_text(search, 200, "search")?.into());
    if let Some(value) = call.params.get("character") {
        let character = value.as_str().ok_or("character 须为字符串。")?;
        if !character.is_empty() {
            q.insert(
                "character".into(),
                safe_text(character, 160, "character")?.into(),
            );
        }
    }
    if let Some(value) = call.params.get("limit") {
        let limit = safe_integer(value)
            .filter(|n| (1..=30).contains(n))
            .ok_or("limit 须为 1 至 30 的整数。")?;
        q.insert("limit".into(), limit.to_string());
    }
    if let Some(value) = call.params.get("includeArchive") {
        let archive = value.as_bool().ok_or("includeArchive 须为布尔值。")?;
        q.insert("includeArchive".into(), archive.to_string());
    }
    client.get(&path("/api/muse/memories/search", &q)).await
}
