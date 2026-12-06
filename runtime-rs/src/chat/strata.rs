use super::{ChatService, Error, Result, local, running, validation};
use crate::{AppState, upstream::LocalUpstream};
use axum::{
    Extension, Json,
    extract::{ConnectInfo, State},
    http::HeaderMap,
};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const ORIGIN: &str = "http://127.0.0.1:8080";
pub(super) const MODEL: &str = "qwen4-35b-a3b-compact";
const WEIGHTS: &str = "Qwen4-35B-A3B-Compact-abliterated.strata";
const PROFILE: &str = "harness-sc117-compact-128k";
const CONTEXT: u64 = 131072;

struct Live {
    idle: bool,
}

#[derive(Default)]
pub(super) struct Strata {
    http: LocalUpstream,
    operation: tokio::sync::Mutex<()>,
}

impl Strata {
    async fn live(&self, cancel: &CancellationToken) -> Result<Option<Live>> {
        let read = |path| {
            self.http.json(
                ORIGIN,
                path,
                None,
                Duration::from_secs(4),
                2 * 1024 * 1024,
                cancel,
            )
        };
        let occupied = || {
            Error::new(
                409,
                "STRATA_PORT_IN_USE",
                "本机 8080 端口正在运行其他服务或模型，请先释放端口，再启动 SC117 128K。",
            )
        };
        let health = match read("/health").await {
            Err(error) if error.code == "UPSTREAM_UNAVAILABLE" => return Ok(None),
            Err(_) => {
                return Err(Error::stream(
                    "STRATA_UNREACHABLE",
                    "本机 8080 端口暂时没有响应，请稍后重试。",
                ));
            }
            Ok((503, Ok(data))) if data["service"] == "strata" => return Ok(None),
            Ok((200, Ok(data))) if data["service"] == "strata" => data,
            _ => return Err(occupied()),
        };
        if health["loaded"] == false {
            return Ok(None);
        }
        if health["loaded"] != true || health["model"] != MODEL || health["max_context"] != CONTEXT
        {
            return Err(occupied());
        }
        // Stock Compact and SC117 advertise the same API model ID.
        match read("/metrics").await {
            Ok((200, Ok(data)))
                if data["engine"]["model"] == WEIGHTS
                    && data["engine"]["max_context"] == CONTEXT =>
            {
                Ok(Some(Live {
                    idle: data["live"]["state"] == "idle" && data["live"]["queued"] == 0,
                }))
            }
            Ok((200, Ok(_))) => Err(occupied()),
            _ => Err(Error::stream(
                "STRATA_UNVERIFIED",
                "暂时无法确认 Strata 加载的模型，请稍后重试。",
            )),
        }
    }

    // Chat, summaries and status polling only observe the runtime.
    pub(super) async fn connection(
        &self,
        cancel: &CancellationToken,
    ) -> Result<validation::ApiSource> {
        if self.live(cancel).await?.is_none() {
            return Err(Error::new(
                409,
                "STRATA_NOT_RUNNING",
                "本地千问尚未就绪，请在聊天设置中点「启动本地千问」。",
            ));
        }
        Ok(validation::ApiSource::Personal(validation::Api {
            base_url: ORIGIN.into(),
            pathname: "/v1/chat/completions".into(),
            model: MODEL.into(),
            key: String::new(),
            vendor: "strata".into(),
        }))
    }

    async fn start(&self, app: &AppState) -> Result<()> {
        let cancel = &app.shutdown;
        let work = async {
            let _guard = self.operation.lock().await;
            if self.live(cancel).await?.is_none() {
                let terminal = terminal_root().await?;
                let mut status = runtime(&terminal, "status", &[]).await?;
                let needs_start = !matches!(status["state"].as_str(), Some("starting" | "ready"));
                let _drawing = match (&app.control, needs_start) {
                    (Some(control), true) => {
                        let admission = control.native_chat_handoff().await?;
                        control.release_comfy_models().await?;
                        admission
                    }
                    _ => None,
                };
                if needs_start {
                    let start = runtime(&terminal, "start", &["--wait", "0"]).await?;
                    // The Harness shortcut may win the start between our status and start calls.
                    status = runtime(&terminal, "status", &[]).await?;
                    if start["ok"] != true
                        && !matches!(status["state"].as_str(), Some("starting" | "ready"))
                    {
                        return Err(start_failed());
                    }
                }
                loop {
                    match status["state"].as_str() {
                        Some("ready")
                            if status["generation_ready"] == true
                                && self.live(cancel).await?.is_some() =>
                        {
                            break;
                        }
                        Some("starting" | "ready") => {}
                        _ => return Err(start_failed()),
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    status = runtime(&terminal, "status", &[]).await?;
                }
            }
            Ok(())
        };
        tokio::select! {
            _ = cancel.cancelled() => Err(Error::stream("ABORTED", "模型启动检查已取消。")),
            result = tokio::time::timeout(Duration::from_secs(150), work) => result
                .unwrap_or_else(|_| Err(Error::stream("STRATA_TIMEOUT", "SC117 还在加载，请稍后再检查运行状态。"))),
        }
    }

    async fn stop(&self, cancel: &CancellationToken, only_if_managed: bool) -> Result<()> {
        let work = async {
            let _guard = self.operation.lock().await;
            let terminal = match terminal_root().await {
                Ok(path) => path,
                Err(_) if only_if_managed => return Ok(()),
                Err(e) => {
                    return if self.live(cancel).await?.is_none() {
                        Ok(())
                    } else {
                        Err(e)
                    };
                }
            };
            let status = runtime(&terminal, "status", &[]).await?;
            if matches!(status["state"].as_str(), Some("starting" | "stopping")) {
                return Err(Error::new(
                    409,
                    "STRATA_TRANSITION",
                    "本地千问正在启停，请稍后重试。",
                ));
            }
            if status["state"] != "ready" {
                if only_if_managed || self.live(cancel).await?.is_none() {
                    return Ok(());
                }
                return Err(Error::new(
                    409,
                    "STRATA_NOT_MANAGED",
                    "当前千问由外部进程运行，请从启动它的程序停止。",
                ));
            }
            let (Some(owner), Some(instance)) =
                (status["owner_id"].as_str(), status["instance_id"].as_str())
            else {
                return Err(stop_unconfirmed());
            };
            let Some(live) = self.live(cancel).await? else {
                return Err(stop_unconfirmed());
            };
            if !live.idle {
                return Err(Error::new(
                    409,
                    "STRATA_BUSY",
                    "本地千问正在处理绘遇或 Harness 的请求，请等回复结束后再释放显存。",
                ));
            }
            // The native owner verifies both IDs and drains any request admitted after the probe.
            let stopped = runtime(
                &terminal,
                "stop",
                &[
                    "--if-owner-id",
                    owner,
                    "--if-instance-id",
                    instance,
                    "--wait",
                    "60",
                ],
            )
            .await?;
            if stopped["ok"] != true || self.live(cancel).await?.is_some() {
                return Err(stop_unconfirmed());
            }
            Ok(())
        };
        tokio::select! {
            _ = cancel.cancelled() => Err(Error::stream("ABORTED", "模型停止检查已取消。")),
            result = tokio::time::timeout(Duration::from_secs(80), work) => result.unwrap_or_else(|_| Err(stop_unconfirmed())),
        }
    }
}

fn stop_unconfirmed() -> Error {
    Error::stream(
        "STRATA_STOP_UNCONFIRMED",
        "尚未确认本地千问已停止，请稍后检查运行状态。",
    )
}

impl ChatService {
    pub(crate) async fn release_strata_for_drawing(
        &self,
        cancel: &CancellationToken,
    ) -> crate::error::Result<()> {
        self.strata.stop(cancel, true).await.map_err(Into::into)
    }
}

fn start_failed() -> Error {
    Error::stream(
        "STRATA_START_FAILED",
        "Strata 未能启动 SC117 128K，请检查本机的模型文件和可用显存。",
    )
}

async fn terminal_root() -> Result<PathBuf> {
    let mut data = std::env::var_os("STRATA_DATA_DIR").map(PathBuf::from);
    if data.is_none()
        && let Some(settings) = std::env::var_os("APPDATA")
    {
        let path = PathBuf::from(settings).join("Strata").join("settings.json");
        if let Ok(bytes) = tokio::fs::read(path).await
            && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
        {
            data = value["data_dir"].as_str().map(PathBuf::from);
        }
    }
    let root = data
        .filter(|p| p.is_absolute())
        .map(|p| p.join("terminal").join("current"));
    if let Some(root) = root
        && root.join("strata.py").is_file()
        && root.join("python/python.exe").is_file()
    {
        return Ok(root);
    }
    Err(Error::stream(
        "STRATA_NOT_INSTALLED",
        "没有找到本机的 Strata Terminal 和 SC117 128K 配置。",
    ))
}

// Only the bundled interpreter and this fixed profile are launched. The shared runtime owns the GPU process.
async fn runtime(root: &std::path::Path, action: &str, args: &[&str]) -> Result<Value> {
    let mut cmd = Command::new(root.join("python/python.exe"));
    cmd.current_dir(root)
        .arg(root.join("strata.py"))
        .args(["runtime", action, "--profile", PROFILE, "--json"])
        .args(args)
        .env("PYTHONUTF8", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let failed = || {
        Error::stream(
            "STRATA_COMMAND_FAILED",
            "无法读取 Strata 的运行结果，请检查本机的 Strata Terminal。",
        )
    };
    let output = cmd.output().await.map_err(|_| failed())?;
    serde_json::from_slice(&output.stdout).map_err(|_| failed())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ActionRequest {}

fn response(ready: bool) -> Json<Value> {
    Json(json!({"ok": true, "ready": ready, "model": MODEL, "context": CONTEXT}))
}

pub(super) async fn status(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<impl axum::response::IntoResponse> {
    local(&headers, peer)?;
    let ready = chat.strata.live(&app.shutdown).await?.is_some();
    Ok(([("cache-control", "no-store")], response(ready)))
}

pub(super) async fn start(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(_): Json<ActionRequest>,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let _admission = app.host.admit()?;
    chat.strata.start(&app).await?;
    Ok(response(true))
}

pub(super) async fn stop(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(_): Json<ActionRequest>,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let _admission = app.host.admit()?;
    chat.strata.stop(&app.shutdown, false).await?;
    Ok(response(false))
}
