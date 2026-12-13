mod codec;
mod export;

use super::{Error, Result, local, request_body, running};
use crate::{AppState, catalog::Options, error::ApiError, images::remote::ops::public_text};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use codec::{
    MAX_JSON, MAX_UPLOAD, build_summary, normalize_document, not_found, parse_document,
    parse_mutation_request, project_card, storage_error, unpack_png, with_avatar, with_catalog,
    with_database,
};
use export::{export_card, read_card_bundle};
pub(super) use export::load_card;
pub(super) use huiyu_catalog::card::is_id;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, net::SocketAddr, path::Path as FsPath, time::Duration};

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/chat/cards",
            get(list)
                .post(import)
                .layer(DefaultBodyLimit::max(MAX_UPLOAD + 65536)),
        )
        .route(
            "/api/chat/cards/create",
            post(create).layer(DefaultBodyLimit::max(MAX_UPLOAD + 65536)),
        )
        .route(
            "/api/chat/cards/{id}",
            get(detail)
                .put(update)
                .delete(remove)
                .layer(DefaultBodyLimit::max(MAX_UPLOAD + 65536)),
        )
        .route("/api/chat/cards/{id}/avatar", get(avatar))
        .route("/api/chat/cards/{id}/export", get(export_card))
}

fn import_card(root: &FsPath, bytes: &[u8]) -> Result<Value> {
    let (payload, avatar) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let (payload, avatar) = unpack_png(bytes)?;
        (std::borrow::Cow::Owned(payload), Some(avatar))
    } else {
        (std::borrow::Cow::Borrowed(bytes), None)
    };
    let (mut document, card) = parse_document(&payload)?;
    // Whitespace, object field order, containers and filenames do not split a conversation.
    document.sort_all_objects();
    let source = serde_json::to_vec(&document).map_err(storage_error)?;
    let id = format!("card-{:x}", Sha256::digest(&source));
    let summary = build_summary(&id, &card, "user", false);
    let has_avatar: bool = with_database(root, |db| {
        db.query_row(
            "INSERT INTO cards(id, document, summary, avatar) VALUES (?1,?2,?3,?4)
        ON CONFLICT(id) DO UPDATE SET avatar = coalesce(excluded.avatar, cards.avatar)
        RETURNING avatar IS NOT NULL",
            params![id, source, summary.to_string(), avatar],
            |row| row.get(0),
        )
        .map_err(storage_error)
    })?;
    Ok(with_avatar(summary, &id, has_avatar))
}

async fn import(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    mut form: Multipart,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let slot = request_body::admit(&app.shutdown).await?;
    let receive = async {
        let err = |e: axum::extract::multipart::MultipartError| {
            Error::new(
                e.status().as_u16(),
                "CARD_UPLOAD_FAILED",
                "文件过大或角色卡表单无效",
            )
        };
        let field = form
            .next_field()
            .await
            .map_err(err)?
            .ok_or_else(|| Error::invalid("请选择一张角色卡"))?;
        if field.name() != Some("file") {
            return Err(Error::invalid("请选择角色卡文件"));
        }
        let bytes = field.bytes().await.map_err(err)?;
        if bytes.len() > MAX_UPLOAD {
            return Err(Error::invalid("角色卡文件最大 16 MiB"));
        }
        if form.next_field().await.map_err(err)?.is_some() {
            return Err(Error::invalid("每次导入一张角色卡"));
        }
        Ok(bytes)
    };
    let bytes = tokio::time::timeout(Duration::from_secs(60), receive)
        .await
        .map_err(|_| Error::new(408, "CARD_UPLOAD_TIMEOUT", "角色卡上传超时"))??;
    let worker = request_body::acquire(&app.shutdown).await?;
    let root = app.config.runtime_root.clone();
    let card = tokio::task::spawn_blocking(move || {
        let _permits = (slot, worker);
        import_card(&root, &bytes)
    })
    .await
    .map_err(storage_error)??;
    Ok(Json(json!({"card":card})))
}

#[derive(Deserialize)]
struct CardFilter { id: Option<String> }

impl From<Error> for ApiError {
    fn from(error: Error) -> Self {
        Self::new(error.status.as_u16(), error.code, error.message)
    }
}

fn desktop_error(error: ApiError) -> Error {
    Error::new(error.status.as_u16(), &error.code, error.message)
}

fn add_card_metadata(summary: &mut Value, document: &Value) {
    let data = document.get("data").unwrap_or(document);
    for field in ["tags", "creator", "description"] {
        if let Some(value) = data.get(field) {
            summary[field] = value.clone();
        }
    }
}

async fn list(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(filter): Query<CardFilter>,
) -> Result<Response> {
    local(&headers, peer)?;
    running(&app)?;
    if filter.id.as_deref().is_some_and(|id| !is_id(id)) {
        return Err(not_found());
    }
    let root = app.config.runtime_root.clone();
    let catalog = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let cards = tokio::task::spawn_blocking(move || {
        list_cards_sync(&root, catalog, Some(&reader), filter.id.as_deref(), false)
    })
    .await
    .map_err(storage_error)?
    .map_err(desktop_error)?;
    Ok((
        [("cache-control", "no-store")],
        Json(json!({"cards":cards})),
    )
        .into_response())
}

pub(crate) fn list_cards_sync(
    root: &FsPath,
    options: Options,
    reader: Option<&crate::catalog::Reader>,
    id: Option<&str>,
    include_metadata: bool,
) -> crate::error::Result<Vec<Value>> {
    let mut cards = Vec::new();
    with_catalog(options, reader, |catalog| {
        if let Some(catalog) = catalog {
            cards = catalog.chat_cards(id).map_err(storage_error)?;
            // Load the catalog document once. chat_cards supplies the active character order and IDs.
            let documents = if include_metadata && !cards.is_empty() {
                Some(catalog.document("chat-cards").map_err(storage_error)?)
            } else {
                None
            };
            for card in &mut cards {
                card["source"] = json!("catalog");
                card["overridden"] = json!(false);
                if let Some(documents) = &documents
                    && let Some(entry) = card["catalogId"].as_str().and_then(|id| documents.get(id))
                {
                    add_card_metadata(card, &entry["document"]);
                }
            }
        }
        Ok(())
    })?;
    if !root
        .join("state/chat-cards.sqlite")
        .try_exists()
        .map_err(storage_error)?
    {
        return Ok(cards);
    }
    let project_indices: HashMap<String, usize> = cards
        .iter()
        .enumerate()
        .filter_map(|(i, card)| Some((card["id"].as_str()?.to_owned(), i)))
        .collect();
    with_database(root, |db| {
        let mut query = db
            .prepare_cached("SELECT id, summary, avatar IS NOT NULL FROM cards WHERE (?1 IS NULL OR id = ?1) ORDER BY rowid")
            .map_err(storage_error)?;
        let rows = query
            .query_map([id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })
            .map_err(storage_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_error)?;
        for (id, summary, has_avatar) in rows {
            let index = project_indices.get(&id);
            let source = if index.is_some() { "catalog" } else { "user" };
            let cached_summary = (!include_metadata)
                .then(|| serde_json::from_str::<Value>(&summary).ok())
                .flatten()
                .filter(|v| {
                    v.get("name").and_then(Value::as_str).is_some()
                        && v["greetings"].is_array()
                        && v["loreCount"].is_number()
                });
            let summary = if let Some(mut value) = cached_summary {
                value["source"] = json!(source);
                value["overridden"] = json!(index.is_some());
                value
            } else {
                let document: Vec<u8> = db
                    .prepare_cached("SELECT document FROM cards WHERE id=?1")
                    .map_err(storage_error)?
                    .query_row([&id], |r| r.get(0))
                    .map_err(storage_error)?;
                if let Ok((doc, card)) = parse_document(&document) {
                    let mut value = build_summary(&id, &card, source, index.is_some());
                    if include_metadata {
                        add_card_metadata(&mut value, &doc);
                    }
                    value
                } else {
                    let mut value: Value = serde_json::from_str(&summary).map_err(storage_error)?;
                    value["source"] = json!(source);
                    value["overridden"] = json!(index.is_some());
                    value
                }
            };
            let entry = with_avatar(summary, &id, has_avatar);
            if let Some(&index) = index {
                cards[index] = entry;
            } else {
                cards.push(entry);
            }
        }
        Ok(())
    })?;
    Ok(cards)
}

async fn avatar(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response> {
    local(&headers, peer)?;
    running(&app)?;
    if !is_id(&id) {
        return Err(not_found());
    }
    let root = app.config.runtime_root.clone();
    let image = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
        with_database(&root, |db| {
            db.query_row(
                "SELECT avatar FROM cards WHERE id=? AND avatar IS NOT NULL",
                [&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage_error)?
            .ok_or_else(not_found)
        })
    })
    .await
    .map_err(storage_error)??;
    Ok((
        [
            ("content-type", "image/png"),
            ("cache-control", "private, no-cache"),
        ],
        image,
    )
        .into_response())
}

async fn detail(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response> {
    local(&headers, peer)?;
    running(&app)?;
    if !is_id(&id) {
        return Err(not_found());
    }
    let root = app.config.runtime_root.clone();
    let catalog = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let body = tokio::task::spawn_blocking(move || get_card_detail_sync(&root, catalog, &reader, &id))
        .await
        .map_err(storage_error)?
        .map_err(desktop_error)?;
    Ok(([("cache-control", "no-store")], Json(body)).into_response())
}

pub(crate) fn get_card_detail_sync(
    root: &FsPath,
    catalog: Options,
    reader: &crate::catalog::Reader,
    id: &str,
) -> crate::error::Result<Value> {
    let (doc_bytes, card, avatar, source, overridden) = read_card_bundle(root, catalog, reader, id)?;
    let (document, _) =
        normalize_document(serde_json::from_slice(&doc_bytes).map_err(storage_error)?)?;
    let summary = with_avatar(
        build_summary(id, &card, source, overridden),
        id,
        avatar.is_some(),
    );
    Ok(
        json!({ "ok": true, "id": id, "source": source, "overridden": overridden, "summary": summary, "document": document }),
    )
}

fn public_field<'a>(value: &'a Value, field: &str) -> &'a str {
    public_text(value[field].as_str().unwrap_or_default())
}

fn sanitized_summary(summary: &Value, data: &Value) -> Value {
    let tags: Vec<_> = data["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(public_text)
        .collect();
    let greeting = summary["greeting"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            summary["alternateGreetings"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .find(|s| !s.trim().is_empty())
        })
        .unwrap_or_default();
    json!({
        "id": public_field(summary, "id"), "name": public_field(summary, "name"),
        "source": public_field(summary, "source"), "overridden": summary["overridden"] == true,
        "tags": tags, "characterId": summary["catalogId"].as_str().map(public_text),
        "hasAvatar": summary["avatarUrl"].as_str().is_some_and(|url| !url.is_empty()),
        "creator": public_field(data, "creator"), "greetingPreview": public_text(greeting).chars().take(200).collect::<String>()
    })
}

pub(crate) async fn list_sanitized_cards(
    app: &AppState,
    search: Option<&str>,
) -> crate::error::Result<Vec<Value>> {
    let root = app.config.runtime_root.clone();
    let options = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let search = search
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    tokio::task::spawn_blocking(move || {
        let cards = list_cards_sync(&root, options, Some(&reader), None, true)?;
        Ok(cards
            .iter()
            .filter(|raw| {
                search.as_ref().is_none_or(|needle| {
                    [public_field(raw, "name"), public_field(raw, "description")]
                        .into_iter()
                        .chain(
                            raw["tags"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                                .map(public_text),
                        )
                        .any(|s| s.to_lowercase().contains(needle))
                })
            })
            .map(|raw| sanitized_summary(raw, raw))
            .collect())
    })
    .await
    .map_err(storage_error)?
}

pub(crate) async fn get_sanitized_card(app: &AppState, id: &str) -> crate::error::Result<Value> {
    if !is_id(id) {
        return Err(not_found().into());
    }
    let root = app.config.runtime_root.clone();
    let options = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        let detail = get_card_detail_sync(&root, options, &reader, &id)?;
        let summary = &detail["summary"];
        let data = &detail["document"]["data"];
        let mut card = sanitized_summary(summary, data);
        for (field, source) in [
            ("description", "description"),
            ("personality", "personality"),
            ("scenario", "scenario"),
            ("firstMessage", "first_mes"),
        ] {
            card[field] = public_field(data, source).into();
        }
        card["characterBookCount"] = summary["loreCount"].clone();
        card["extensionsSummary"] = json!({
            "hasDepthPrompt": data["extensions"]["depth_prompt"].is_object(),
            "hasHuiyu": data["extensions"]["huiyu"].is_object()
        });
        Ok(card)
    })
    .await
    .map_err(storage_error)?
}

impl super::ChatService {
    pub(crate) async fn list_sanitized_cards(
        app: &AppState,
        search: Option<&str>,
    ) -> crate::error::Result<Vec<Value>> {
        running(app)?;
        list_sanitized_cards(app, search).await
    }

    pub(crate) async fn get_sanitized_card(
        app: &AppState,
        id: &str,
    ) -> crate::error::Result<Value> {
        running(app)?;
        get_sanitized_card(app, id).await
    }
}

async fn create(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    request: axum::extract::Request,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let _slot = request_body::admit(&app.shutdown).await?;
    let payload = tokio::time::timeout(
        Duration::from_secs(60),
        parse_mutation_request(&headers, request),
    )
    .await
    .map_err(|_| Error::new(408, "CARD_UPLOAD_TIMEOUT", "角色卡提交超时"))??;
    let _worker = request_body::acquire(&app.shutdown).await?;
    let root = app.config.runtime_root.clone();
    let card = tokio::task::spawn_blocking(move || -> Result<Value> {
        let (document, card) = normalize_document(payload.document)?;
        let source = serde_json::to_vec(&document).map_err(storage_error)?;
        if source.len() > MAX_JSON {
            return Err(Error::invalid("角色卡 JSON 超过 1 MiB"));
        }
        let mut hasher = Sha256::new();
        hasher.update(&source);
        hasher.update(uuid::Uuid::new_v4().as_bytes());
        let id = format!("card-{:x}", hasher.finalize());
        let summary = build_summary(&id, &card, "user", false);
        let has_avatar = payload.avatar.is_some();
        with_database(&root, |db| {
            db.execute(
                "INSERT INTO cards(id, document, summary, avatar) VALUES (?1,?2,?3,?4)",
                params![id, source, summary.to_string(), payload.avatar],
            )
            .map_err(storage_error)
        })?;
        Ok(with_avatar(summary, &id, has_avatar))
    })
    .await
    .map_err(storage_error)??;
    Ok(Json(json!({ "ok": true, "card": card })))
}

async fn update(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    if !is_id(&id) {
        return Err(not_found());
    }
    let _slot = request_body::admit(&app.shutdown).await?;
    let payload = tokio::time::timeout(
        Duration::from_secs(60),
        parse_mutation_request(&headers, request),
    )
    .await
    .map_err(|_| Error::new(408, "CARD_UPLOAD_TIMEOUT", "角色卡保存超时"))??;
    let _worker = request_body::acquire(&app.shutdown).await?;
    let root = app.config.runtime_root.clone();
    let catalog = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let card = tokio::task::spawn_blocking(move || -> Result<Value> {
        let (_, _, old_avatar, source_kind, _) = read_card_bundle(&root, catalog, &reader, &id)?;
        let is_catalog = source_kind == "catalog";
        let (document, card) = normalize_document(payload.document)?;
        let doc_bytes = serde_json::to_vec(&document).map_err(storage_error)?;
        if doc_bytes.len() > MAX_JSON {
            return Err(Error::invalid("角色卡 JSON 超过 1 MiB"));
        }
        let next_avatar = if payload.remove_avatar {
            None
        } else {
            payload.avatar.or(old_avatar)
        };
        let summary = build_summary(&id, &card, source_kind, is_catalog);
        let has_avatar = next_avatar.is_some();
        with_database(&root, |db| {
            db.execute(
                "INSERT INTO cards(id, document, summary, avatar) VALUES (?1,?2,?3,?4)
                ON CONFLICT(id) DO UPDATE SET document = excluded.document, summary = excluded.summary, avatar = excluded.avatar",
                params![id, doc_bytes, summary.to_string(), next_avatar],
            )
            .map_err(storage_error)
        })?;
        Ok(with_avatar(summary, &id, has_avatar))
    })
    .await
    .map_err(storage_error)??;
    Ok(Json(json!({ "ok": true, "card": card })))
}

async fn remove(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    if !is_id(&id) {
        return Err(not_found());
    }
    let root = app.config.runtime_root.clone();
    let catalog = Options::from_config(&app.config);
    let reader = app.catalog_reader.clone();
    let restored_catalog = tokio::task::spawn_blocking(move || -> Result<bool> {
        let in_catalog = project_card(catalog, &reader, &id)?.is_some();
        let affected = if root.join("state/chat-cards.sqlite").try_exists().map_err(storage_error)? {
            with_database(&root, |db| {
                db.execute("DELETE FROM cards WHERE id=?", [&id])
                    .map_err(storage_error)
            })?
        } else {
            0
        };
        if affected == 0 && !in_catalog {
            return Err(not_found());
        }
        Ok(in_catalog)
    })
    .await
    .map_err(storage_error)??;
    Ok(Json(json!({ "ok": true, "restoredCatalog": restored_catalog })))
}
