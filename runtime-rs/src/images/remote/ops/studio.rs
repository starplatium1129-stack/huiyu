use super::{OpsLimits, READ_PRINCIPAL, gallery::require_storage, limited_read, public_text};
use crate::{
    AppState,
    chat::ChatService,
    error::{ApiError, Result},
    video::VideoService,
};
use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Uri,
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Storyboard {
    blueprint_id: Option<String>,
    id: Option<String>,
    intent: Option<String>,
}

pub(super) async fn storyboard(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Json(body): Json<Storyboard>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        let id = [body.blueprint_id.as_deref(), body.id.as_deref()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|id| !id.is_empty())
            .ok_or_else(|| ApiError::invalid("请提供 blueprintId 或 id"))?;
        let storyboard =
            VideoService::generate_for_blueprint(&state, id, body.intent.as_deref()).await?;
        Ok(json!({ "storyboard": storyboard }))
    })
    .await
}

pub(in crate::images::remote) fn valid_project_id(id: &str) -> bool {
    !id.trim().is_empty()
        && id.chars().count() <= 160
        && !id.chars().any(char::is_control)
        && !id.contains(['/', '\\'])
        && !id.contains("..")
}

fn scalar_fields(source: &Value, fields: &[&str]) -> Value {
    let mut value = json!({});
    for &field in fields {
        match source.get(field) {
            Some(Value::String(text)) => value[field] = public_text(text).into(),
            Some(scalar @ (Value::Number(_) | Value::Bool(_))) => value[field] = scalar.clone(),
            _ => {}
        }
    }
    value
}

fn project_summary(project: &Value) -> Value {
    let mut summary = scalar_fields(
        project,
        &[
            "id",
            "title",
            "revision",
            "updatedAt",
            "createdAt",
            "aspectRatio",
            "modelId",
        ],
    );
    let settings = scalar_fields(&project["workbench"], &["aspectRatio", "modelId"]);
    for field in ["aspectRatio", "modelId"] {
        if summary[field].is_null() && !settings[field].is_null() {
            summary[field] = settings[field].clone();
        }
    }
    summary
}

fn shot_summary(shot: &Value) -> Value {
    let mut summary = scalar_fields(shot, &["id", "position", "title", "prompt", "revision"]);
    for (flag, slot) in [
        ("hasFirstFrame", "firstVersionId"),
        ("hasLastFrame", "lastVersionId"),
        ("hasAudio", "audioVersionId"),
        ("hasClip", "currentClipVersionId"),
    ] {
        summary[flag] = shot[slot].as_str().is_some_and(|id| !id.is_empty()).into();
    }
    summary
}

pub(super) async fn projects(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        let rows = require_storage(&state)?
            .request(json!({"kind": "studio.list"}), READ_PRINCIPAL)
            .await?;
        let items: Vec<_> = rows
            .as_array()
            .into_iter()
            .flatten()
            .map(project_summary)
            .collect();
        Ok(json!({ "total": items.len(), "items": items }))
    })
    .await
}

pub(super) async fn project(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Path(id): Path<String>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        if !valid_project_id(&id) {
            return Err(ApiError::invalid("工作室项目编号无效"));
        }
        let row = require_storage(&state)?
            .request(json!({"kind": "studio.get", "id": id}), READ_PRINCIPAL)
            .await?;
        let shots: Vec<_> = row["shots"]
            .as_array()
            .into_iter()
            .flatten()
            .map(shot_summary)
            .collect();
        Ok(json!({
            "project": project_summary(&row["project"]), "shots": shots,
            "assetCount": row["assets"].as_array().map_or(0, Vec::len),
            "versionCount": row["versions"].as_array().map_or(0, Vec::len)
        }))
    })
    .await
}

fn valid_text(text: &str, max: usize) -> bool {
    text.chars().count() <= max && !text.chars().any(char::is_control)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CardQuery {
    search: Option<String>,
}

impl CardQuery {
    fn validate(&self) -> Result<()> {
        if self.search.as_deref().is_some_and(|s| !valid_text(s, 160)) {
            return Err(ApiError::invalid("search 最多 160 字且不能含控制字符"));
        }
        Ok(())
    }
}

pub(in crate::images::remote) fn valid_card_query(uri: &Uri) -> bool {
    Query::<CardQuery>::try_from_uri(uri).is_ok_and(|q| q.validate().is_ok())
}

pub(super) async fn cards(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Query(query): Query<CardQuery>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        query.validate()?;
        let items =
            ChatService::list_sanitized_cards(&state, query.search.as_deref().map(str::trim))
                .await?;
        Ok(json!({ "total": items.len(), "items": items }))
    })
    .await
}

pub(super) async fn card(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Path(id): Path<String>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        let card = ChatService::get_sanitized_card(&state, &id).await?;
        Ok(json!({ "card": card }))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MemoryQuery {
    #[serde(alias = "q")]
    search: String,
    character: Option<String>,
    limit: Option<u8>,
    include_archive: Option<bool>,
}

impl MemoryQuery {
    fn validate(&self) -> Result<()> {
        if self.search.trim().is_empty() || !valid_text(&self.search, 200) {
            return Err(ApiError::invalid(
                "search 或 q 须为 1 至 200 字且不含控制字符",
            ));
        }
        if self
            .character
            .as_deref()
            .is_some_and(|s| !valid_text(s, 160))
        {
            return Err(ApiError::invalid("character 最多 160 字且不能含控制字符"));
        }
        if self.limit.is_some_and(|n| !(1..=30).contains(&n)) {
            return Err(ApiError::invalid("limit 须为 1 至 30"));
        }
        Ok(())
    }
}

pub(in crate::images::remote) fn valid_memory_query(uri: &Uri) -> bool {
    Query::<MemoryQuery>::try_from_uri(uri).is_ok_and(|q| q.validate().is_ok())
}

pub(super) async fn memories(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Query(query): Query<MemoryQuery>,
) -> Response {
    limited_read(&state, &limits.studio, async {
        query.validate()?;
        let search = query.search.trim();
        let command = json!({
            "kind": "searchChatMemories", "search": search,
            "character": query.character.as_deref().map(str::trim).filter(|s| !s.is_empty()), "limit": query.limit.unwrap_or(10),
            "includeArchive": query.include_archive.unwrap_or(true),
        });
        let mut result = require_storage(&state)?.request(command, READ_PRINCIPAL).await?;
        Ok(json!({
            "query": result["query"].take(), "expandedTerms": result["expandedTerms"].take(),
            "total": result["total"].take(), "items": result["items"].take()
        }))
    }).await
}
