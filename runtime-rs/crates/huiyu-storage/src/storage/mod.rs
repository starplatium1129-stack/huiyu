mod artwork_export;
mod studio_video_save;
mod artwork_index;
mod artwork_search;
mod backup;
mod canonical;
mod gallery;
mod gallery_index;
pub use huiyu_core::canonical::fingerprint as json_fingerprint;
pub fn portable_workspace_path(root: &std::path::Path, id: &str) -> Result<PathBuf> {
    schema::safe(root, format!("workspaces/{id}"))
}
pub mod disk_diagnostics;
mod garbage;
mod handle;
mod image_batches;
mod media;
mod migration;
mod operations;
mod organization;
mod profile;
mod project_commands;
mod readers;
mod recent;
mod records;
mod restore;
mod result_commit;
mod saves;
mod schema;
mod studio;
mod tasks;
mod task_events;
pub use task_events::TaskListEvents;
mod thumbnail;
mod upload;
mod verification;
mod verified_media;
mod worker;

use crate::error::{ApiError, Result};
use axum::body::Bytes;
use rusqlite::{Connection, Row};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{OwnedSemaphorePermit, mpsc, oneshot};

pub use huiyu_core::canonical::{
    digest_object as json_object_digest, stringify, stringify_equal, stringify_object,
};
pub use media::Media;
pub use media::detected_mime;
pub use studio::StudioVideoBoard;
pub use tasks::{RecoveryPage, ResultReference};
pub use thumbnail::{Derivative, DerivativeResponse};
pub use thumbnail::ladder::{ThumbnailResponse, ThumbnailTier};
pub use verification::{OpenedMedia, Staged};

pub enum TaskMediaSource {
    Staged(Staged),
    Bytes(Arc<Vec<u8>>),
}

#[derive(Clone)]
pub struct Storage {
    sender: mpsc::Sender<Work>,
    task_events: Arc<task_events::Hub>,
    workspace_id: Arc<str>,
    runtime_epoch: Arc<str>,
    root: Arc<PathBuf>,
    native_images: Option<Arc<PathBuf>>,
    verification: Arc<verification::Verifier>,
    thumbnails: Arc<readers::Activity>,
    readers: Arc<readers::Pool>,
    derivatives: Arc<thumbnail::Cache>,
    gallery_catalog: Arc<std::sync::Mutex<Option<gallery::CatalogCache>>>,
    gallery_page_count: Arc<std::sync::Mutex<lru::LruCache<(i64, String, String), i64>>>,
    result_writes: result_commit::Admission,
    search_warming: Arc<AtomicBool>,
    pub jobs: Arc<crate::workspace_jobs::Jobs>,
}
enum Work {
    ResultVerified(String, Result<result_commit::Verified>),
    DiskConversion(disk_diagnostics::PreparedConversion),
    RestoreVerified(String, Result<restore::Verification>),
    UploadFinished(String, Result<upload::file::Written>),
    MigrationVerified(String, Result<migration::verification::Outcome>),
    TaskMediaCopy(
        Value,
        TaskMediaSource,
        String,
        Arc<AtomicBool>,
        oneshot::Sender<Result<Value>>,
        OwnedSemaphorePermit,
    ),
    Task(
        crate::task_contract::TaskCommand,
        String,
        Arc<AtomicBool>,
        oneshot::Sender<Result<Value>>,
    ),
    TaskPatch(
        String,
        i64,
        crate::task_contract::TaskPatch,
        String,
        Arc<AtomicBool>,
        oneshot::Sender<Result<crate::task_contract::TaskRecord>>,
    ),
    Request(
        Value,
        String,
        Arc<AtomicBool>,
        oneshot::Sender<Result<Value>>,
        Option<OwnedSemaphorePermit>,
        Option<Arc<crate::workspace_jobs::Job>>,
        Option<Bytes>,
    ),
    PrepareArtworkRead(bool, Arc<AtomicBool>, oneshot::Sender<Result<()>>),
    WarmArtworkSearch(
        Arc<AtomicBool>,
        Arc<AtomicBool>,
        oneshot::Sender<Result<bool>>,
    ),
    CopyFinished(
        backup::Completion,
        Result<Value>,
        oneshot::Sender<Result<Value>>,
    ),
    GarbageFinished(
        garbage::Completion,
        Result<garbage::Candidates>,
        oneshot::Sender<Result<Value>>,
    ),
    Close(oneshot::Sender<Result<()>>),
}
struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

pub(super) struct Context {
    db: Connection,
    task_journal: task_events::Journal,
    derivatives: Arc<thumbnail::Cache>,
    gallery_catalog: Arc<std::sync::Mutex<Option<gallery::CatalogCache>>>,
    gallery_page_count: Arc<std::sync::Mutex<lru::LruCache<(i64, String, String), i64>>>,
    image_batch_recovery: Option<(String, Value)>,
    studio_board: std::cell::RefCell<Option<studio::BoardCache>>,
    task_payloads: std::cell::RefCell<tasks::PayloadCache>,
    root: PathBuf,
    workspace_id: String,
    epoch: String,
    owner: Option<schema::Owner>,
    cancel: Arc<AtomicBool>,
    result_commits: result_commit::Queue,
    restore_commit: Option<restore::Pending>,
    upload: Option<upload::Pending>,
    migration_records: Option<migration::RecordIndex>,
    migration_verification: Option<migration::verification::Pending>,
    media_verified: Option<result_commit::Verified>,
    read_verification: Option<Arc<verification::Verifier>>,
    job: Option<Arc<crate::workspace_jobs::Job>>,
}
impl Context {
    fn durable<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.db.pragma_update(None, "synchronous", "FULL")?;
        let result = work(self);
        let restore = self.db.pragma_update(None, "synchronous", "NORMAL");
        match result {
            Ok(value) => { restore?; Ok(value) }
            Err(error) => Err(error),
        }
    }

    fn execute_read(&self, command: &Value, principal: &str) -> Result<Value> {
        self.check_cancel()?;
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        let kind = string(command, "kind")?;
        if kind.starts_with("studio.") {
            return studio::read_command(self, principal, command);
        }
        if kind.starts_with("imageBatch.") {
            return image_batches::read_command(self, principal, command);
        }
        validate_operation_id(command)?;
        match kind {
            "status" => Ok(
                json!({"workspaceId": self.workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":schema::VERSION,"writerEpoch":self.epoch,"revision":self.revision()?,"artworkRevision":artwork_index::revision(self)?,"sqliteVersion":rusqlite::version()}),
            ),
            "readArtworkExportPage" => records::read(self, command),
            "getOperation" => self
                .operation(principal, string(command, "operationId")?)?
                .map(|row| saves::state(self, row, false))
                .transpose()
                .map(|value| value.unwrap_or(Value::Null)),
            "countMedia" => Ok(json!(self.db.query_row(
                "SELECT count(*) FROM media_aliases",
                [],
                |r| r.get::<_, i64>(0)
            )?)),
            kind if kind.starts_with("profile.") => profile::read_command(self, command),
            _ => Err(ApiError::new(
                501,
                "COMMAND_NOT_MIGRATED",
                "Workspace command is not implemented by the Rust runtime",
            )),
        }
    }

    fn execute(&mut self, command: &Value, principal: &str) -> Result<Value> {
        self.check_cancel()?;
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        let kind = string(command, "kind")?;
        if kind.starts_with("studio.") {
            return studio::execute(self, principal, command);
        }
        if kind.starts_with("imageBatch.") {
            return image_batches::execute(self, principal, command);
        }
        if kind.starts_with("task.") {
            if !matches!(
                kind,
                "task.list"
                    | "task.get"
                    | "task.getMany"
                    | "task.legacy-history"
                    | "task.input.get"
            ) {
                self.writer()?;
            }
            return tasks::execute(self, principal, command);
        }
        if kind.starts_with("migration.") {
            if kind != "migration.status" {
                self.writer()?;
                let id = string(command, "operationId")?;
                if id.is_empty() || id.len() > 200 {
                    return Err(invalid("A stable operation ID is required"));
                }
            }
            return self.durable(|context| migration::execute(context, principal, command));
        }
        if !matches!(
            kind,
            "status"
                | "readArtworkExportPage"
                | "listArtworks"
                | "searchArtworks"
                | "readArtworkRecentIndex"
                | "readGalleryPage"
                | "readGalleryCatalog"
                | "getArtwork"
                | "getArtworks"
                | "listProjects"
                | "getOperation"
                | "patchArtwork"
                | "softDeleteArtwork"
                | "softDeleteArtworks"
                | "hardDeleteArtwork"
                | "saveProject"
                | "deleteSmartAlbum"
                | "purgeExpiredTrash"
                | "purgeTrash"
                | "prepareSave"
                | "uploadChunk"
                | "commitSave"
                | "abortSave"
                | "prepareMedia"
                | "uploadMediaChunk"
                | "commitMedia"
                | "releaseMedia"
                | "appendArtwork"
                | "organizeArtworks"
                | "undoArtworkOrganization"
                | "countMedia"
                | "readThumbnail"
                | "backup"
                | "restoreBackup"
                | "profile.readSettings"
                | "profile.readChat"
                | "profile.readChatArchive"
                | "profile.readLegacy"
                | "profile.importLegacy"
                | "profile.readDrafts"
                | "profile.saveSetting"
                | "profile.saveChatRecord"
                | "profile.archiveMissing"
                | "profile.archiveChunk"
                | "profile.saveDraft"
                | "profile.resetChat"
        ) {
            return Err(ApiError::new(
                501,
                "COMMAND_NOT_MIGRATED",
                "Workspace command is not implemented by the Rust runtime",
            ));
        }
        validate_operation_id(command)?;
        let read = is_read(kind);
        if !read {
            self.writer()?;
            string(command, "operationId")?;
        }
        match kind {
            "status" => Ok(
                json!({"workspaceId": self.workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":schema::VERSION,"writerEpoch":self.epoch,"revision":self.revision()?,"artworkRevision":artwork_index::revision(self)?,"sqliteVersion":rusqlite::version()}),
            ),
            "readArtworkExportPage" => records::read(self, command),
            "listArtworks"
            | "readArtworkRecentIndex"
            | "readGalleryPage"
            | "readGalleryCatalog"
            | "getArtwork"
            | "getArtworks"
            | "listProjects" => records::read(self, command),
            "getOperation" => self
                .operation(principal, string(command, "operationId")?)?
                .map(|row| saves::state(self, row, false))
                .transpose()
                .map(|value| value.unwrap_or(Value::Null)),
            "patchArtwork" | "softDeleteArtwork" | "softDeleteArtworks" | "hardDeleteArtwork"
            | "saveProject" | "deleteSmartAlbum" | "purgeExpiredTrash" | "purgeTrash" => {
                records::mutate(self, principal, command)
            }
            "organizeArtworks" | "undoArtworkOrganization" => {
                organization::execute(self, principal, command)
            }
            "prepareSave" | "abortSave" | "prepareMedia" | "releaseMedia" | "countMedia" => {
                saves::execute(self, principal, command)
            }
            kind if kind.starts_with("profile.") => profile::execute(self, principal, command),
            _ => Err(ApiError::new(
                501,
                "COMMAND_NOT_MIGRATED",
                "Workspace command is not implemented by the Rust runtime",
            )),
        }
    }
    fn check_cancel(&self) -> Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(ApiError::new(
                499,
                "CANCELLED",
                "Workspace request was cancelled",
            ))
        } else {
            Ok(())
        }
    }
    fn writer(&self) -> Result<()> {
        self.owner()?;
        let epoch: String =
            self.db
                .query_row("SELECT value FROM meta WHERE key='writerEpoch'", [], |r| {
                    r.get(0)
                })?;
        if epoch == self.epoch {
            Ok(())
        } else {
            Err(conflict("WRITER_EPOCH", "Workspace writer epoch is stale"))
        }
    }
    fn owner(&self) -> Result<&schema::Owner> {
        self.owner.as_ref().ok_or_else(unavailable)
    }
    fn transaction<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        let result = self
            .writer()
            .and_then(|_| self.check_cancel())
            .and_then(|_| work(self))
            .and_then(|v| {
                self.check_cancel()?;
                self.db
                    .execute_batch("COMMIT")
                    .map_err(|_| commit_unknown())?;
                Ok(v)
            });
        if result.is_err() {
            let _ = self.db.execute_batch("ROLLBACK");
        }
        self.task_journal.finish(result.is_ok());
        result
    }
    fn revision(&self) -> Result<i64> {
        Ok(self.db.query_row(
            "SELECT CAST(value AS INTEGER) FROM meta WHERE key='revision'",
            [],
            |r| r.get(0),
        )?)
    }
    fn next_revision(&self) -> Result<i64> {
        self.db.execute(
            "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
            [],
        )?;
        self.revision()
    }
    fn shutdown(&mut self) -> Result<()> {
        self.db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        self.owner.as_mut().ok_or_else(unavailable)?.release()
    }
}
fn validate_operation_id(command: &Value) -> Result<()> {
    if command.get("operationId").is_some_and(|id| {
        id.as_str().is_none_or(|value| value.is_empty() || value.len() > 200)
    }) {
        return Err(invalid("A stable operation ID is required"));
    }
    Ok(())
}
fn unavailable() -> ApiError {
    ApiError::new(503, "STORAGE_UNAVAILABLE", "Workspace storage is closed")
}
fn commit_unknown() -> ApiError {
    ApiError::new(
        503,
        "COMMIT_UNKNOWN",
        "Workspace mutation outcome is unknown; reconcile the stable operation ID",
    )
}
fn is_read(kind: &str) -> bool {
    matches!(
        kind,
        "status"
            | "readArtworkExportPage"
            | "studio.list"
            | "studio.get"
            | "studio.videoList"
            | "studio.videoPending"
            | "studio.videoOwners"
            | "studio.videoRun"
            | "studio.exportPending"
            | "studio.exportList"
            | "imageBatch.get"
            | "imageBatch.input"
            | "imageBatch.list"
            | "listArtworks"
            | "searchArtworks"
            | "readArtworkRecentIndex"
            | "readGalleryPage"
            | "readGalleryCatalog"
            | "getArtwork"
            | "getArtworks"
            | "listProjects"
            | "getOperation"
            | "readThumbnail"
            | "countMedia"
            | "profile.readSettings"
            | "profile.readChat"
            | "profile.readChatArchive"
            | "profile.readLegacy"
            | "profile.readDrafts"
            | "task.list"
            | "task.get"
            | "task.getMany"
            | "task.legacy-history"
            | "task.input.get"
            | "migration.status"
    )
}
fn invalid(message: &str) -> ApiError {
    ApiError::new(400, "INVALID_COMMAND", message)
}
fn conflict(code: &str, message: &str) -> ApiError {
    ApiError::new(409, code, message)
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(&format!("{key} must be a string")))
}
// Borrow SQLite text without changing the errors produced by Row::get::<String>.
fn text_column<'row>(row: &'row Row<'_>, column: usize) -> rusqlite::Result<&'row str> {
    match row.get_ref(column)? {
        rusqlite::types::ValueRef::Text(bytes) => {
            std::str::from_utf8(bytes).map_err(|error| rusqlite::Error::Utf8Error(column, error))
        }
        value => Err(rusqlite::Error::InvalidColumnType(
            column,
            row.as_ref().column_name(column)?.into(),
            value.data_type(),
        )),
    }
}
fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
