use super::*;
use axum::{
    body::{Body, Bytes},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::{convert::Infallible, path::{Path, PathBuf}};
pub(super) use huiyu_runtime_distribution::artifact_verify::{ModelFile, inspect};

impl ControlService {
    pub(super) fn verify_setup_model(self: &Arc<Self>, id: String) -> Result<Response> {
        let spec = model_file(&id)?;
        let permit = self
            .setup_verify_lock
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                ApiError::new(
                    409,
                    "VERIFICATION_BUSY",
                    "已有模型校验在进行，请先完成或取消",
                )
            })?;
        let root = model_root(&self.config.ai_workspace_root, &id)?;
        let cancel = self.shutdown.child_token();
        let guard = cancel.clone().drop_guard();
        let (send, receive) = tokio::sync::mpsc::unbounded_channel();
        // One bounded-buffer worker for the whole runtime, including other
        // windows. Neither filesystem reads nor hashing run on an async worker.
        self.tasks.spawn_blocking(move || {
            let _permit = permit;
            let result = inspect(&root, &spec, &id, &send, &cancel);
            if !cancel.is_cancelled() && !send.is_closed() {
                let _ = send.send(result);
            }
        });
        let stream =
            futures_util::stream::unfold((receive, guard), |(mut receive, guard)| async move {
                let value = receive.recv().await?;
                let mut bytes = serde_json::to_vec(&value).unwrap();
                bytes.push(b'\n');
                Some((Ok::<_, Infallible>(Bytes::from(bytes)), (receive, guard)))
            });
        let mut response = Body::from_stream(stream).into_response();
        response.headers_mut().insert(
            "content-type",
            "application/x-ndjson; charset=utf-8".parse().unwrap(),
        );
        response
            .headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", "no".parse().unwrap());
        Ok(response)
    }
}

pub(super) fn model_file(id: &str) -> Result<ModelFile> {
    Ok(ModelFile::deserialize(model_source(id)?)?)
}

pub(super) fn model_manifest() -> Result<&'static Value> {
    static MANIFEST: std::sync::LazyLock<Result<Value>> =
        std::sync::LazyLock::new(|| Ok(serde_json::from_str(include_str!("setup-models.json"))?));
    MANIFEST
        .as_ref()
        .map_err(|error| ApiError::new(error.status.as_u16(), &error.code, &error.message))
}

pub(super) fn model_source(id: &str) -> Result<&'static Value> {
    model_manifest()?["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == id)
        .ok_or_else(|| ApiError::invalid("只可操作绘遇已登记的模型和运行包"))
}

pub(super) fn model_root(workspace: &Path, id: &str) -> Result<PathBuf> {
    let source = model_source(id)?;
    Ok(workspace.join(match source["kind"].as_str() {
        Some("chat") => "Chat/models",
        Some("runtime") => ".setup/packages",
        _ => "ComfyUI/models",
    }))
}
