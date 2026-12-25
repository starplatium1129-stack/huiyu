use crate::{
    AppState,
    error::{ApiError, Result},
    storage::Storage,
};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

fn config_root(state: &AppState) -> Result<&Path> {
    state.config.config_root.as_deref().ok_or_else(|| {
        ApiError::new(
            501,
            "HOST_CONFIG_REQUIRED",
            "Host migration requires an explicit desktop config root",
        )
    })
}

fn candidate_pointer(id: &str) -> Value {
    json!({"formatVersion":1,"workspaceId":id,"generation":1,"domains":[],"activatedRevision":0,"migrationId":null,"backupId":null,"restoreCandidateId":null,"bundledUi":false})
}

/// A managed desktop can accept local tasks before its existing gallery or
/// chat data has been migrated. Keep those domains inactive until verified.
pub(crate) async fn open_task_workspace(root: &Path) -> Result<(Storage, Value)> {
    let id = Uuid::new_v4().to_string();
    let path = checked(root, &format!("workspaces/{id}"))?;
    let storage = Storage::open(path, id.clone(), true).await?;
    let pointer = candidate_pointer(&id);
    if let Err(error) = write_pointer(root, &pointer, true) {
        storage.close().await?;
        return Err(error);
    }
    Ok((storage, pointer))
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum CandidateSelection {
    New,
    Resume {
        workspace_id: Option<String>,
        migration_id: String,
        expected_fingerprint: String,
    },
}
pub(super) async fn prepare(state: &AppState, input: &Value, origin: &str) -> Result<()> {
    let selection: CandidateSelection = serde_json::from_value(input.clone()).map_err(|_| {
        ApiError::new(
            400,
            "HOST_REQUEST",
            "Choose a new or saved migration candidate",
        )
    })?;
    let previous = state.host.storage();
    let selected = state.host.selected();
    if state.host.active().is_some() || (previous.is_some() && selected.is_none()) {
        return Err(ApiError::new(
            409,
            "WORKSPACE_BUSY",
            "An active or explicitly opened workspace cannot be replaced by a migration candidate",
        ));
    }
    let root = config_root(state)?;
    let (id, resume) = match selection {
        CandidateSelection::New => (Uuid::new_v4().to_string(), None),
        CandidateSelection::Resume {
            workspace_id,
            migration_id,
            expected_fingerprint,
        } => {
            if migration_id.is_empty()
                || migration_id.len() > 200
                || expected_fingerprint.len() != 64
                || !expected_fingerprint
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err(ApiError::new(
                    400,
                    "HOST_REQUEST",
                    "Invalid saved migration identity",
                ));
            }
            let id=workspace_id.or_else(||selected.as_ref()?.get("workspaceId")?.as_str().map(str::to_owned)).ok_or_else(||ApiError::new(409,"MIGRATION_TARGET_REQUIRED","This older backup can only resume its current candidate; start a new migration"))?;
            if Uuid::parse_str(&id).is_err() || id.len() != 36 || id != id.to_ascii_lowercase() {
                return Err(ApiError::new(
                    400,
                    "HOST_REQUEST",
                    "Invalid candidate workspace identity",
                ));
            }
            (id, Some((migration_id, expected_fingerprint)))
        }
    };
    let unchanged = previous
        .as_ref()
        .is_some_and(|storage| storage.workspace_id() == id);
    let storage = if unchanged {
        previous.as_ref().unwrap().clone()
    } else {
        let workspace_root = checked(root, &format!("workspaces/{id}"))?;
        tokio::time::timeout(
            Duration::from_secs(30),
            Storage::open(workspace_root, id.clone(), resume.is_none()),
        )
        .await
        .map_err(|_| {
            ApiError::new(
                504,
                "WORKSPACE_TIMEOUT",
                "Opening migration candidate timed out",
            )
        })??
        .with_native_images(crate::native_images::library_path(&state.config))
    };
    if let Some((migration_id, expected_fingerprint)) = resume {
        let principal = format!(
            "desktop:{}",
            state.config.source_profile_id.as_deref().unwrap_or("")
        );
        let result = execute(
            &storage,
            &principal,
            json!({"kind":"migration.status","migrationId":migration_id}),
        )
        .await;
        let verified = result.as_ref().is_ok_and(|session| {
            session["fingerprint"] == expected_fingerprint
                && session["workspaceId"] == id
                && session["source"]["sourceProfileId"].as_str()
                    == state.config.source_profile_id.as_deref()
                && session["source"]["origin"] == origin
                && matches!(session["state"].as_str(), Some("importing" | "verified"))
        });
        if !verified {
            if !unchanged {
                retire(state, storage).await?;
            }
            if let Err(error) = result
                && error.status != axum::http::StatusCode::NOT_FOUND
            {
                return Err(error);
            }
            return Err(ApiError::new(
                409,
                "MIGRATION_CONFLICT",
                "Saved migration identity does not match this candidate; older backups require their original current candidate",
            ));
        }
        if unchanged {
            return Ok(());
        }
    }
    let pointer = candidate_pointer(&id);
    if let Err(error) = write_pointer(root, &pointer, true) {
        retire(state, storage).await?;
        return Err(error);
    }
    state.host.install(storage, pointer, true);
    if let Some(previous) = previous {
        retire(state, previous).await?;
    }
    Ok(())
}
async fn retire(state: &AppState, storage: Storage) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(120), state.host.retire(storage))
        .await
        .map_err(|_| {
            ApiError::new(
                504,
                "WORKSPACE_TIMEOUT",
                "Previous candidate is still closing",
            )
        })?
        .map_err(|_| ApiError::new(503, "WORKSPACE_CLOSE", "Candidate close worker failed"))?
}

fn active_pointer(
    workspace_id: &str,
    active: Option<&Value>,
    migration: &Value,
    migration_id: &str,
    activated_revision: &Value,
    bundled: bool,
) -> Result<Value> {
    let generation = active
        .and_then(|p| p["generation"].as_u64())
        .unwrap_or(0)
        + 1;
    if generation > 9_007_199_254_740_991 {
        return Err(ApiError::new(
            409,
            "WORKSPACE_IDENTITY",
            "Workspace generation exceeds the supported range",
        ));
    }
    // Preserve any existing backup/restore metadata when upgrading an active
    // pointer; otherwise record non-empty markers for desktop pointer readers
    // (ui_entry.rs / atelier_boot.rs) without running a backup/restore loopback.
    let backup_id = active
        .and_then(|p| p["backupId"].as_str())
        .filter(|id| !id.is_empty())
        .unwrap_or("direct");
    let restore_candidate_id = active
        .and_then(|p| p["restoreCandidateId"].as_str())
        .filter(|id| !id.is_empty())
        .unwrap_or(workspace_id);
    Ok(json!({
        "formatVersion": 1,
        "workspaceId": workspace_id,
        "generation": generation,
        "domains": migration["domains"],
        "activatedRevision": activated_revision,
        "migrationId": migration_id,
        "backupId": backup_id,
        "restoreCandidateId": restore_candidate_id,
        "bundledUi": bundled,
    }))
}

pub(super) async fn activate(
    state: &AppState,
    migration_id: &str,
    bundled: bool,
    job: std::sync::Arc<crate::workspace_jobs::Job>,
) -> Result<()> {
    let root = config_root(state)?;
    let active = state.host.active();
    if active.as_ref().is_some_and(|pointer| {
        pointer["migrationId"] == migration_id && pointer["bundledUi"] == bundled
    }) {
        return Ok(());
    }
    let storage = state.host.storage().ok_or_else(|| {
        ApiError::new(
            503,
            "WORKSPACE_UNAVAILABLE",
            "Migration candidate is not open",
        )
    })?;
    let principal = format!(
        "desktop:{}",
        state.config.source_profile_id.as_deref().unwrap_or("")
    );
    let migration = execute(
        &storage,
        &principal,
        json!({"kind": "migration.status", "migrationId": migration_id}),
    )
    .await?;
    let already_active = active
        .as_ref()
        .is_some_and(|pointer| pointer["migrationId"] == migration_id);
    let has_domain = |domain: &str| {
        migration["domains"]
            .as_array()
            .is_some_and(|domains| domains.iter().any(|item| item == domain))
    };
    if (migration["state"] != "verified" && !(already_active && migration["state"] == "activated"))
        || !migration["blockers"].as_array().is_some_and(Vec::is_empty)
        || migration["source"]["sourceProfileId"].as_str()
            != state.config.source_profile_id.as_deref()
        || !has_domain("artwork")
        || (bundled
            && !["artwork", "settings", "chat", "draft"]
                .iter()
                .all(|domain| has_domain(domain)))
    {
        return Err(ApiError::new(
            409,
            "MIGRATION_NOT_VERIFIED",
            "All requested source domains must be verified before activation",
        ));
    }
    let status = execute(&storage, &principal, json!({"kind": "status"})).await?;
    if !already_active && status["revision"] != migration["revision"] {
        return Err(ApiError::new(
            409,
            "ACTIVATION_CHANGED",
            "Candidate changed after source verification",
        ));
    }
    let next = active_pointer(
        storage.workspace_id(),
        active.as_ref(),
        &migration,
        migration_id,
        &status["revision"],
        bundled,
    )?;
    // This tiny durable rename is deliberately synchronous: cancellation must
    // not release maintenance while a detached worker still publishes authority.
    job.check()?;
    job.progress("activating", 0, 1);
    write_pointer(root, &next, false)?;
    state.host.install(storage.clone(), next, false);
    execute(
        &storage,
        &principal,
        json!({"kind": "migration.activate", "operationId": format!("activate:{migration_id}"),
        "migrationId": migration_id, "expectedFingerprint": migration["fingerprint"]}),
    )
    .await?;
    Ok(())
}

async fn execute(storage: &Storage, principal: &str, command: Value) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(30), storage.request(command, principal))
        .await
        .map_err(|_| {
            ApiError::new(
                504,
                "WORKSPACE_TIMEOUT",
                "Host workspace operation timed out",
            )
        })?
}

fn checked(root: &Path, name: &str) -> Result<PathBuf> {
    let path = root.join(name);
    let mut current = PathBuf::new();
    for part in path.components() {
        if matches!(part, std::path::Component::ParentDir) {
            return Err(ApiError::invalid("Workspace pointer path is not canonical"));
        }
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(ApiError::invalid(
                    "Workspace pointer symlinks are not supported",
                ));
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    Ok(path)
}

pub(super) fn write_pointer(root: &Path, pointer: &Value, candidate: bool) -> Result<()> {
    let name = if candidate {
        "workspace-candidate.json"
    } else {
        "workspace-active.json"
    };
    let target = checked(root, name)?;
    let temporary = checked(root, &format!("{name}.{}.pending", Uuid::new_v4()))?;
    fs::create_dir_all(root)?;
    let result = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(&serde_json::to_vec(pointer)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, target)?;
        #[cfg(not(windows))]
        fs::File::open(root)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_pointer_advances_generation_without_backup_loopback() {
        let workspace_id = "11111111-1111-4111-8111-111111111111";
        let migration = json!({ "domains": ["artwork", "settings", "chat", "draft"] });
        let first = active_pointer(workspace_id, None, &migration, "mig-1", &json!(42), true)
            .expect("first activation pointer");
        assert_eq!(first["formatVersion"], 1);
        assert_eq!(first["workspaceId"], workspace_id);
        assert_eq!(first["generation"], 1);
        assert_eq!(first["activatedRevision"], 42);
        assert_eq!(first["migrationId"], "mig-1");
        assert_eq!(first["backupId"], "direct");
        assert_eq!(first["restoreCandidateId"], workspace_id);
        assert_eq!(first["bundledUi"], true);

        let existing = json!({
            "generation": 4,
            "backupId": "bk-existing",
            "restoreCandidateId": "cand-existing",
        });
        let upgraded = active_pointer(
            workspace_id,
            Some(&existing),
            &migration,
            "mig-1",
            &json!(43),
            true,
        )
        .expect("upgraded activation pointer");
        assert_eq!(upgraded["generation"], 5);
        assert_eq!(upgraded["backupId"], "bk-existing");
        assert_eq!(upgraded["restoreCandidateId"], "cand-existing");
    }

    #[test]
    fn active_pointer_rejects_generation_overflow() {
        let overflow = json!({ "generation": 9_007_199_254_740_991u64 });
        let migration = json!({ "domains": ["artwork"] });
        let err = active_pointer(
            "11111111-1111-4111-8111-111111111111",
            Some(&overflow),
            &migration,
            "mig-1",
            &json!(1),
            false,
        )
        .expect_err("generation overflow must fail");
        assert_eq!(err.code, "WORKSPACE_IDENTITY");
    }

    #[test]
    fn write_pointer_writes_atomically_and_checked_rejects_parent_traversal() {
        let dir = std::env::temp_dir().join(format!("huiyu-activation-test-{}", Uuid::new_v4()));
        let pointer = candidate_pointer("11111111-1111-4111-8111-111111111111");
        write_pointer(&dir, &pointer, false).expect("write active pointer");
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.join("workspace-active.json")).expect("read"))
                .expect("parse pointer");
        assert_eq!(saved, pointer);
        assert!(checked(&dir, "../escape.json").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
