use crate::error::{ApiError, Result};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) type Query = HashMap<String, String>;
const MAX_SAFE: u64 = 9_007_199_254_740_991;

pub(super) fn segments(path: &str) -> Result<Vec<String>> {
    path.trim_start_matches('/')
        .split('/')
        .map(|part| {
            let raw = part.as_bytes();
            let mut decoded = Vec::with_capacity(raw.len());
            let mut i = 0;
            while i < raw.len() {
                if raw[i] == b'%' {
                    let pair = raw
                        .get(i + 1..i + 3)
                        .ok_or_else(|| ApiError::invalid("Invalid path encoding"))?;
                    let hex = std::str::from_utf8(pair)
                        .map_err(|_| ApiError::invalid("Invalid path encoding"))?;
                    decoded.push(
                        u8::from_str_radix(hex, 16)
                            .map_err(|_| ApiError::invalid("Invalid path encoding"))?,
                    );
                    i += 3;
                } else {
                    decoded.push(raw[i]);
                    i += 1;
                }
            }
            String::from_utf8(decoded).map_err(|_| ApiError::invalid("Invalid UTF-8 path"))
        })
        .collect()
}

pub(super) fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256 && !s.contains('\0'))
        .ok_or_else(|| ApiError::invalid("Invalid text field"))
}
fn integer(value: &Value, min: u64) -> Result<Value> {
    value
        .as_u64()
        .filter(|value| *value >= min && *value <= MAX_SAFE)
        .map(Value::from)
        .ok_or_else(|| ApiError::invalid("Invalid integer field"))
}
pub(super) fn binary_chunk(path: &[String], query: &Query, workspace_id: &str) -> Result<Value> {
    if query.get("protocolVersion").map(String::as_str) != Some("1") {
        return Err(ApiError::new(
            409,
            "PROTOCOL_VERSION",
            "Workspace protocol version does not match",
        ));
    }
    if query.get("workspaceId").map(String::as_str) != Some(workspace_id) {
        return Err(ApiError::new(
            409,
            "WORKSPACE_IDENTITY",
            "Workspace identity does not match",
        ));
    }
    let offset = query
        .get("offset")
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| ApiError::invalid("Invalid chunk offset"))?;
    let id = json!(path[1]);
    text(&id)?;
    Ok(
        json!({"kind":if path[0]=="media-uploads" {"uploadMediaChunk"}else{"uploadChunk"},
        "operationId":id,"offset":integer(&json!(offset),0)?}),
    )
}
fn entity_id(value: &Value) -> Result<Value> {
    if !value.is_number() {
        text(value)?;
    }
    Ok(value.clone())
}
fn record(value: &Value) -> Result<&Value> {
    if !value.is_object() {
        return Err(ApiError::invalid("Expected an object"));
    }
    Ok(value)
}
fn body(value: &Value) -> Result<&Value> {
    entity_id(&value["id"])?;
    record(value)
}
fn array(value: &Value, bounded: bool) -> Result<&Vec<Value>> {
    value
        .as_array()
        .filter(|v| !bounded || (!v.is_empty() && v.len() <= 200))
        .ok_or_else(|| ApiError::invalid("Invalid item list"))
}
fn route_id(id: &str, query: &Query) -> Result<Value> {
    text(&json!(id))?;
    match query.get("idType").map(String::as_str) {
        None | Some("string") => Ok(json!(id)),
        Some("number") if id.trim() == id => {
            let number: f64 = id
                .parse()
                .map_err(|_| ApiError::invalid("Invalid numeric ID"))?;
            if !number.is_finite() {
                return Err(ApiError::invalid("Invalid numeric ID"));
            }
            Ok(json!(number))
        }
        _ => Err(ApiError::invalid("Invalid ID type")),
    }
}
fn media(value: &Value) -> Result<Value> {
    let sha = text(&value["sha256"])?;
    if sha.len() != 64
        || !sha
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err(ApiError::invalid("Invalid media digest"));
    }
    Ok(
        json!({"alias": text(&value["alias"])?, "sha256": sha, "bytes": integer(&value["bytes"], 1)?, "mime": text(&value["mime"])?}),
    )
}
fn chunk(value: &Value) -> Result<&str> {
    let data = value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 1_398_104)
        .ok_or_else(|| ApiError::invalid("Invalid media chunk"))?;
    // Borrow while validating; command construction owns the actor-bound value.
    // The storage decoder checks canonical encoding and byte length exactly once.
    Ok(data)
}
fn query_int(query: &Query, key: &str, default: u64, min: u64) -> Result<Value> {
    let value = query
        .get(key)
        .map(|s| s.parse::<u64>())
        .transpose()
        .map_err(|_| ApiError::invalid("Invalid query number"))?
        .unwrap_or(default);
    integer(&json!(value), min)
}

pub(super) fn command(
    method: &Method,
    path: &[String],
    query: &Query,
    input: &mut Value,
) -> Result<Value> {
    let parts: Vec<&str> = path.iter().map(String::as_str).collect();
    let p = parts.as_slice();
    let verb = if method == Method::HEAD {
        "GET"
    } else {
        method.as_str()
    };
    let operation = || text(&input["operationId"]);
    let revision = || integer(&input["expectedRevision"], 0);
    let route_op = |id: &str| -> Result<Value> {
        text(&json!(id))?;
        Ok(json!(id))
    };
    let result = match (verb, p) {
        ("GET", ["status"]) => json!({"kind": "status"}),
        ("GET", ["studio","projects"]) => json!({"kind":"studio.list"}),
        ("GET", ["studio","projects",id]) => json!({"kind":"studio.get","id":route_op(id)?}),
        ("POST", ["studio","changes"]) => {
            let id = operation()?.to_owned();
            record(&input["change"])?;
            json!({"kind":"studio.write","operationId":id,"change":input["change"].take()})
        }
        ("GET", ["media", "count"]) => json!({"kind": "countMedia"}),
        ("GET", ["media", alias, "thumbnail"]) => {
            let mut command = json!({"kind": "readThumbnail", "alias": route_op(alias)?});
            if query.contains_key("width") {
                command["width"] = query_int(query, "width", 560, 1)?;
            }
            command
        }
        ("POST", ["media-uploads", id]) => {
            json!({"kind": "prepareMedia", "operationId": route_op(id)?, "media": media(&input["media"])?})
        }
        ("POST", ["artwork-saves", id]) => {
            let mut command = json!({"kind": "prepareSave", "operationId": route_op(id)?, "media": media(&input["media"])?, "artwork": body(&input["artwork"]).map(|_| Value::Null)?});
            command["artwork"] = input["artwork"].take();
            command
        }
        (
            "POST",
            [
                collection @ ("media-uploads" | "artwork-saves"),
                id,
                "commit",
            ],
        ) => {
            json!({"kind": if *collection == "media-uploads" { "commitMedia" } else { "commitSave" }, "operationId": route_op(id)?})
        }
        ("POST", ["artwork-saves", id, "abort"]) => {
            json!({"kind": "abortSave", "operationId": route_op(id)?})
        }
        ("DELETE", ["media", alias]) => {
            json!({"kind": "releaseMedia", "operationId": operation()?, "alias": route_op(alias)?})
        }
        ("POST", ["artworks"]) => {
            let mut command = json!({"kind": "appendArtwork", "operationId": operation()?, "artwork": body(&input["artwork"]).map(|_| Value::Null)?});
            command["artwork"] = input["artwork"].take();
            command
        }
        ("GET", ["artworks"]) => {
            let mut command = json!({"kind": "listArtworks"});
            if let Some(projection) = query.get("projection") {
                command["projection"] = json!(projection);
            }
            if query.contains_key("limit") {
                command["limit"] = query_int(query, "limit", 1, 1)?;
            }
            if let Some(cursor) = query.get("cursor") {
                command["cursor"] = route_op(cursor)?;
            }
            if let Some(deleted) = query.get("includeDeleted") {
                command["includeDeleted"] = json!(deleted == "true");
            }
            if let Some(deleted_only) = query.get("deletedOnly") {
                command["deletedOnly"] = match deleted_only.as_str() {
                    "true" => json!(true),
                    "false" => json!(false),
                    _ => return Err(ApiError::invalid("deletedOnly must be true or false")),
                };
            }
            command
        }
        ("GET", ["artwork-search"]) => {
            let terms: Value =
                serde_json::from_str(query.get("terms").map(String::as_str).unwrap_or("[]"))?;
            let mut command = json!({"kind":"searchArtworks","terms":terms});
            if let Some(cursor) = query.get("cursor") {
                command["cursor"] = cursor.clone().into();
            }
            command
        }
        ("GET", ["artwork-export"]) => {
            let mut command = json!({"kind":"readArtworkExportPage"});
            if let Some(cursor) = query.get("cursor") {
                command["cursor"] = json!(cursor);
            }
            if query.contains_key("revision") {
                command["revision"] = query_int(query, "revision", 0, 0)?;
            }
            command
        }
        ("GET", ["artwork-recent-index"]) => {
            let mut command = json!({"kind": "readArtworkRecentIndex"});
            if query.contains_key("candidateLimit") {
                command["candidateLimit"] = query_int(query, "candidateLimit", 1, 1)?;
            }
            if let Some(projection) = query.get("projection") {
                if projection != "records" { return Err(ApiError::invalid("Unknown recent artwork projection")); }
                command["projection"] = json!(projection);
            }
            command
        }
        ("POST", ["gallery", "query"]) => {
            let mut command =
                json!({"kind":"readGalleryPage","query":record(&input["query"])?.clone()});
            if let Some(cursor) = input.get("cursor") {
                command["cursor"] = cursor.clone();
            }
            if let Some(limit) = input.get("limit") {
                command["limit"] = integer(limit, 1)?;
            }
            command
        }
        ("GET", ["gallery", "catalog"]) => json!({"kind":"readGalleryCatalog","projection":query.get("projection")}),
        ("GET", ["artworks", id]) => json!({"kind": "getArtwork", "id": route_id(id, query)?}),
        ("POST", ["artworks", "lookup"]) => {
            let mut command = json!({"kind": "getArtworks", "ids": array(&input["ids"], true)?.iter().map(entity_id).collect::<Result<Vec<_>>>()?});
            match input.get("projection") {
                None | Some(Value::Null) => {}
                Some(Value::String(value)) if value == "revision" || value == "gallery" => {
                    command["projection"] = json!(value);
                }
                _ => return Err(ApiError::invalid("Unknown artwork projection")),
            }
            command
        }
        ("POST", ["artworks", "trash-batch"]) => {
            let items = array(&input["items"], true)?.iter().map(|item| Ok(json!({"id": entity_id(&item["id"])?, "expectedRevision": integer(&item["expectedRevision"], 0)?}))).collect::<Result<Vec<_>>>()?;
            json!({"kind": "softDeleteArtworks", "operationId": operation()?, "items": items})
        }
        ("POST", ["artworks", "restore-batch"]) => {
            let items = array(&input["items"], true)?.iter().map(|item| Ok(json!({"id": entity_id(&item["id"])?, "expectedRevision": integer(&item["expectedRevision"], 0)?}))).collect::<Result<Vec<_>>>()?;
            json!({"kind": "restoreArtworks", "operationId": operation()?, "items": items})
        }
        ("POST", ["artworks", "organize"]) => {
            let ids = array(&input["ids"], true)?
                .iter()
                .map(entity_id)
                .collect::<Result<Vec<_>>>()?;
            let revisions = array(&input["expectedRevisions"], true)?.iter().map(|item| Ok(json!({"id":entity_id(&item["id"])?,"revision":integer(&item["revision"],0)?}))).collect::<Result<Vec<_>>>()?;
            let mut command = json!({"kind":"organizeArtworks","operationId":operation()?,"ids":ids,"expectedRevisions":revisions});
            if let Some(project) = input.get("projectId") {
                command["projectId"] = if project.is_null() {
                    Value::Null
                } else {
                    entity_id(project)?
                };
            }
            if let Some(tags) = input.get("collectionTags") {
                command["collectionTags"] = record(tags)?.clone();
            }
            command
        }
        ("POST", ["artworks", "organization-undo"]) => {
            json!({"kind":"undoArtworkOrganization","operationId":operation()?,"sourceOperationId":route_op(text(&input["sourceOperationId"])?)?})
        }
        ("PATCH", ["artworks", id]) => {
            let mut command = json!({"kind": "patchArtwork", "operationId": operation()?, "id": route_id(id, query)?, "expectedRevision": revision()?, "patch": record(&input["patch"]).map(|_| Value::Null)?});
            command["patch"] = input["patch"].take();
            command
        }
        ("DELETE", ["artworks", id]) => {
            json!({"kind": "softDeleteArtwork", "operationId": operation()?, "id": route_id(id, query)?, "expectedRevision": revision()?})
        }
        ("DELETE", ["artworks", id, "permanent"]) => {
            json!({"kind": "hardDeleteArtwork", "operationId": operation()?, "id": route_id(id, query)?, "expectedRevision": revision()?})
        }
        ("POST", ["artworks", id, "restore"]) => {
            json!({"kind": "restoreArtwork", "operationId": operation()?, "id": route_id(id, query)?, "expectedRevision": revision()?})
        }
        ("GET", ["projects"]) => json!({"kind": "listProjects"}),
        ("POST", ["projects"]) => {
            let mut command = json!({"kind": "saveProject", "operationId": operation()?, "project": body(&input["project"]).map(|_| Value::Null)?, "artworkIds": array(&input["artworkIds"], false)?.iter().map(entity_id).collect::<Result<Vec<_>>>()?, "expectedRevision": if input.get("expectedRevision") == Some(&Value::Null) { Value::Null } else { revision()? }});
            command["project"] = input["project"].take();
            command
        }
        ("DELETE", ["projects", id, "smart"]) => {
            json!({"kind":"deleteSmartAlbum","operationId":operation()?,"id":route_id(id,query)?,"expectedRevision":revision()?})
        }
        ("GET", ["operations", id]) => {
            json!({"kind": "getOperation", "operationId": route_op(id)?})
        }
        ("GET", ["operations", id, "progress"]) => {
            json!({"kind":"jobStatus","operationId":route_op(id)?})
        }
        ("POST", ["operations", id, "cancel"]) => {
            json!({"kind":"jobCancel","operationId":route_op(id)?})
        }
        ("POST", ["trash", "purge"]) => {
            json!({"kind": "purgeExpiredTrash", "operationId": operation()?})
        }
        ("POST", ["trash", "purge-selected"]) => {
            let entries = array(&input["entries"], true)?.iter().map(|entry| Ok(json!({"id":entity_id(&entry["id"])?,"deletedAt":integer(&entry["deletedAt"],0)?}))).collect::<Result<Vec<_>>>()?;
            json!({"kind":"purgeTrash","operationId":operation()?,"entries":entries})
        }
        ("POST", ["media", "collect"]) => {
            json!({"kind": "collectGarbage", "operationId": operation()?})
        }
        ("POST", ["backups"]) => json!({"kind": "backup", "operationId": operation()?}),
        ("POST", ["backups", id, "restore"]) => {
            json!({"kind": "restoreBackup", "operationId": operation()?, "backupId": route_op(id)?})
        }
        ("GET", ["profile", "legacy"]) => {
            if query.get("scope").is_some_and(|scope| scope == "preferences-v1") {
                json!({"kind": "profile.readLegacy", "scope": "preferences-v1"})
            } else {
                json!({"kind": "profile.readLegacy"})
            }
        }
        ("POST", ["profile", "legacy"]) => {
            let mut command = json!({"kind":"profile.importLegacy", "operationId":operation()?,
                "key":text(&input["key"])?});
            command["value"] = input["value"].take();
            command
        }
        ("GET", ["profile", domain @ ("settings" | "chat" | "drafts")])
        | ("GET", ["profile", domain @ "chat", "archive"]) => {
            let kind = if path.len() == 3 {
                "profile.readChatArchive"
            } else {
                match *domain {
                    "settings" => "profile.readSettings",
                    "chat" => "profile.readChat",
                    _ => "profile.readDrafts",
                }
            };
            let mut command = json!({"kind":kind});
            for field in ["ifVersion", "ifArchiveVersion"] {
                if let Some(version) = query.get(field) {
                    if (field == "ifArchiveVersion" && kind != "profile.readChat")
                        || version.len() != 64
                        || !version
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                    {
                        return Err(ApiError::invalid("Invalid profile snapshot version"));
                    }
                    command[field] = json!(version);
                }
            }
            if *domain == "drafts" {
                command["windowId"] =
                    json!(query.get("windowId").map(String::as_str).unwrap_or(""));
            }
            if let Some(projection) = query.get("projection") {
                if kind != "profile.readChat"
                    || !matches!(projection.as_str(), "bootstrap" | "history")
                {
                    return Err(ApiError::invalid("Invalid profile projection"));
                }
                command["projection"] = json!(projection);
            }
            command
        }
        ("PUT", ["profile", domain @ ("settings" | "chat" | "drafts")]) => {
            let mut command = json!({"kind": match *domain { "settings" => "profile.saveSetting", "chat" => "profile.saveChatRecord", _ => "profile.saveDraft" }, "operationId": operation()?, "key": text(&input["key"])?, "value": input.get("value").map(|_| Value::Null).ok_or_else(|| ApiError::invalid("Missing profile value"))?, "expectedRevision": if input.get("expectedRevision") == Some(&Value::Null) { Value::Null } else { revision()? }});
            if let Some(mode) = input.get("ackOnly") {
                command["ackOnly"] = json!(
                    mode.as_bool()
                        .ok_or_else(|| ApiError::invalid("Invalid profile acknowledgement mode"))?
                );
            }
            if *domain != "settings" {
                command["expectedReset"] = json!(input["expectedReset"].as_str().unwrap_or(""));
            }
            if *domain == "drafts"
                && let Some(window) = input.get("windowId")
            {
                command["windowId"] = json!(text(window)?);
            }
            command["value"] = input["value"].take();
            command
        }
        ("POST", ["profile", "chat", "reset"]) => {
            json!({"kind": "profile.resetChat", "operationId": operation()?, "expectedReset": input["expectedReset"].as_str().unwrap_or("")})
        }
        ("POST", ["profile", "chat", "archive", "chunks"]) => {
            let hashes = array(&input["hashes"], false)?;
            if hashes.len() > 1000 {
                return Err(ApiError::invalid("Too many archive chunks"));
            }
            json!({"kind":"profile.archiveMissing","operationId":operation()?,"hashes":hashes,"expectedReset":input["expectedReset"]})
        }
        ("PUT", ["profile", "chat", "archive", "chunks", hash]) => {
            json!({"kind":"profile.archiveChunk","operationId":route_op(hash)?,"hash":hash,"data":input["data"].take(),"expectedReset":input["expectedReset"]})
        }
        ("POST", ["migrations"]) => {
            let mut command = json!({"kind": "migration.begin", "operationId": operation()?, "envelope": record(&input["envelope"]).map(|_| Value::Null)?});
            command["envelope"] = input["envelope"].take();
            command
        }
        ("GET", ["migrations", id]) => {
            json!({"kind": "migration.status", "migrationId": route_op(id)?})
        }
        ("POST", ["migrations", id, "verify"]) => {
            json!({"kind": "migration.verify", "operationId": operation()?, "migrationId": route_op(id)?})
        }
        ("POST", ["migrations", id, "records", item]) => {
            let mut command = json!({"kind": "migration.record", "operationId": operation()?, "migrationId": route_op(id)?, "itemId": route_op(item)?, "record": record(&input["record"]).map(|_| Value::Null)?});
            command["record"] = input["record"].take();
            command
        }
        (
            "PUT",
            [
                "migrations",
                id,
                collection @ ("records" | "media"),
                item,
                "chunks",
            ],
        ) => {
            let mut command = json!({"kind": if *collection == "records" { "migration.recordChunk" } else { "migration.media" }, "operationId": operation()?, "migrationId": route_op(id)?, "offset": integer(&input["offset"], 0)?, "data": chunk(&input["data"]).map(|_| Value::Null)?});
            command[if *collection == "records" {
                "itemId"
            } else {
                "alias"
            }] = route_op(item)?;
            command["data"] = input["data"].take();
            command
        }
        _ => {
            return Err(ApiError::new(
                404,
                "WORKSPACE_ROUTE",
                "Workspace resource does not exist",
            ));
        }
    };
    Ok(result)
}
