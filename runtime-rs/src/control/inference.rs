
use super::*;
use crate::generation::native::{
    Settings,
    sd_cpp::{cuda_free_bytes, cuda_vram_bytes},
};
use axum::{
    Extension, Json, Router, extract::Query,
    routing::{get, post},
};
use serde::Deserialize;

const GIB: u64 = 1 << 30;
// 16 GB cards report ~15.5-15.99 GiB via CUDA; 24 GB cards report ~23.5-24.0 GiB.
const GPT_SOVITS_COEXIST_TOTAL_BYTES: u64 = 15 * GIB;
const GPT_SOVITS_COEXIST_FREE_BYTES: u64 = 3 * GIB;
const VOXCPM_COEXIST_TOTAL_BYTES: u64 = 22 * GIB;
const VOXCPM_COEXIST_FREE_BYTES: u64 = 6 * GIB;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VoiceCoexistKind {
    /// Local GPT-SoVITS (~1.5-2.5 GiB FP16 VRAM).
    GptSoVits,
    /// Local VoxCPM2 (~4-5 GiB VRAM).
    VoxCpm2,
}

impl VoiceCoexistKind {
    fn min_total_vram(self) -> u64 {
        match self {
            Self::GptSoVits => GPT_SOVITS_COEXIST_TOTAL_BYTES,
            Self::VoxCpm2 => VOXCPM_COEXIST_TOTAL_BYTES,
        }
    }

    fn min_free_vram(self) -> u64 {
        match self {
            Self::GptSoVits => GPT_SOVITS_COEXIST_FREE_BYTES,
            Self::VoxCpm2 => VOXCPM_COEXIST_FREE_BYTES,
        }
    }
}

fn voice_coexist_total_ok(kind: VoiceCoexistKind, total_vram: Option<u64>) -> bool {
    total_vram.is_some_and(|total| total >= kind.min_total_vram())
}

fn voice_coexist_launch_ok(
    kind: VoiceCoexistKind,
    total_vram: Option<u64>,
    free_vram: Option<u64>,
    worker_ready: bool,
) -> bool {
    if !voice_coexist_total_ok(kind, total_vram) {
        return false;
    }
    worker_ready || free_vram.is_some_and(|free| free >= kind.min_free_vram())
}

pub(super) fn routes() -> Router<crate::AppState> {
    Router::new()
        .route("/api/inference/settings", get(settings).post(save))
        .route("/api/inference/status", get(status))
        .route("/api/inference/muse-token", post(muse_relay::muse_token))
        .route(
            "/api/control/muse-relay/status",
            get(muse_relay::muse_relay_status),
        )
        .route("/api/inference/diagnostics", post(diagnostics::diagnose))
}

impl ControlService {
    pub(crate) fn bind_images(&self, images: &Arc<crate::images::ImageService>) {
        *self.images.write().unwrap() = Arc::downgrade(images);
    }

    pub(crate) async fn native_chat_handoff(
        &self,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>> {
        self.check_llama_release()?;
        let images = self.images.read().unwrap().upgrade();
        if let Some(images) = images {
            return images.native_chat_handoff().await;
        }
        let settings = self.active_inference()?;
        if settings.engine == "native" || settings.video_engine() == "native" {
            return Err(ApiError::new(
                503,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "独立绘图服务未接入，无法确认显存释放",
            ));
        }
        Ok(None)
    }

    pub(super) fn can_coexist_voice_with_sd_cpp(
        &self,
        kind: VoiceCoexistKind,
        worker_ready: bool,
    ) -> bool {
        if self
            .active_inference()
            .ok()
            .is_none_or(|settings| settings.engine != "native")
        {
            return false;
        }
        voice_coexist_launch_ok(
            kind,
            cuda_vram_bytes("cuda0"),
            cuda_free_bytes("cuda0"),
            worker_ready,
        )
    }

    pub(crate) async fn can_prewarm_voice(&self, kind: VoiceCoexistKind, ready: bool) -> bool {
        // A speculative warmup must never displace drawing or local chat.
        (ready || voice_memory_headroom())
            && self.can_coexist_voice_with_sd_cpp(kind, ready)
            && self.managed_gpu_idle_for_prewarm().await
    }

    pub(super) fn can_keep_voice_for_sd_cpp_image(&self) -> bool {
        let total = cuda_vram_bytes("cuda0");
        if self.voice.voxcpm_ready() {
            return voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, total);
        }
        if self.voice.native_ready() {
            return voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, total);
        }
        if self.voice.voxcpm_selected() {
            return voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, total);
        }
        if self.voice.native_selected() {
            return voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, total);
        }
        false
    }

    pub(crate) async fn native_voice_handoff(
        self: &Arc<Self>,
        kind: VoiceCoexistKind,
        worker_ready: bool,
    ) -> Result<(
        Option<tokio::sync::OwnedSemaphorePermit>,
        tokio::sync::OwnedMutexGuard<()>,
    )> {
        let drawing = if self.can_coexist_voice_with_sd_cpp(kind, worker_ready) {
            None
        } else {
            self.native_chat_handoff().await?
        };
        let comfy = self.comfy_action.clone().lock_owned().await;
        self.confirm_comfy_stopped_for_voice().await?;
        Ok((drawing, comfy))
    }

    pub(crate) async fn ensure_native_drawing(
        &self,
        cancel: &tokio_util::sync::CancellationToken,
        native_only: bool,
        allow_voice_coexist: bool,
    ) -> Result<bool> {
        if cancel.is_cancelled() || self.shutdown.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        let voice_active = self.voice.native_ready() || self.voice.voxcpm_ready();
        let keep_voice = allow_voice_coexist && self.can_keep_voice_for_sd_cpp_image();
        if !keep_voice {
            self.voice.retire_native().await?;
        }
        self.stop_llama().await?;
        if !native_only || self.comfy_owned().await {
            self.stop_comfy_for_native().await?;
        }
        if cancel.is_cancelled() || self.shutdown.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        Ok(keep_voice && voice_active)
    }

    pub(crate) async fn retire_voice_for_drawing_oom(&self) -> Result<()> {
        self.voice.retire_native().await
    }

    pub(crate) async fn managed_gpu_idle_for_prewarm(&self) -> bool {
        let total = cuda_vram_bytes("cuda0");
        let voice_blocks = (self.voice.native_ready()
            && !voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, total))
            || (self.voice.voxcpm_ready()
                && !voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, total));
        !self.shutdown.is_cancelled()
            && !voice_blocks
            && !self.comfy_owned().await
            && self.llama_process.lock().await.as_ref().is_none_or(|process| process.exited().is_ok_and(|status| status.is_some()))
    }

    pub(super) fn active_inference(&self) -> Result<&Settings> {
        self.inference
            .as_ref()
            .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
    }

    pub(super) fn configured_inference(&self) -> Result<Settings> {
        self.configured_inference_with(None)
    }

    pub(super) fn configured_inference_with(
        &self,
        extension: Option<&crate::python_extension::Inspection>,
    ) -> Result<Settings> {
        let active = self.active_inference()?;
        let saved = self.saved.read().unwrap();
        let Some(value) = saved.get("inference") else {
            return Ok(active.clone());
        };
        if saved["inferenceWorkspacePath"]
            .as_str()
            .is_some_and(|path| std::path::Path::new(path) != self.config.ai_workspace_root)
        {
            // Saved paths belong to the previous workspace. Keep those user files
            // and saved data, but do not advertise them as resources of this one.
            let selected = Settings::deserialize(value)
                .map_err(|_| ApiError::invalid("已保存的推理配置无效"))?;
            drop(saved);
            let mut current =
                Settings::discovered_with_extension(&self.config.ai_workspace_root, extension).0;
            current.video_engine = Some(selected.video_engine().to_owned());
            current.engine = selected.engine;
            current.remote_url = selected.remote_url;
            current.remote_key = selected.remote_key;
            current.remote_serve = selected.remote_serve;
            current.remote_port = selected.remote_port;
            current.environment_overrides = active.environment_overrides.clone();
            return Ok(current);
        }
        let mut configured =
            Settings::deserialize(value).map_err(|_| ApiError::invalid("已保存的推理配置无效"))?;
        drop(saved);
        configured.fill_managed_python(&self.config.ai_workspace_root, extension);
        if !active.environment_overrides.is_empty() {
            let active_json = serde_json::to_value(active)?;
            let mut target = serde_json::to_value(&configured)?;
            for key in &active.environment_overrides {
                target[key] = active_json[key].clone();
            }
            configured = serde_json::from_value(target)?;
        }
        configured.validate()?;
        Ok(configured)
    }

    pub(super) fn inference_view(&self) -> Result<Value> {
        self.inference_snapshot(None).map(|(value, _)| value)
    }

    fn inference_snapshot(
        &self,
        extension: Option<&crate::python_extension::Inspection>,
    ) -> Result<(Value, Settings)> {
        let active = self.active_inference()?;
        let configured = self.configured_inference_with(extension)?;
        let mut current = serde_json::to_value(active)?;
        let mut target = serde_json::to_value(&configured)?;
        // Older saved configurations derive the video provider from the image provider.
        current["videoEngine"] = json!(active.video_engine());
        target["videoEngine"] = json!(configured.video_engine());
        let value = json!({"ok":true,"restartRequired":!active.equivalent(&configured),"active":current,
            "configured":target,"environmentOverrides":active.environment_overrides,
            "remoteListening":crate::images::remote::listening()});
        Ok((value, configured))
    }

    async fn save_inference(&self, configured: Settings) -> Result<Value> {
        configured.validate()?;
        let active = self.active_inference()?;
        let target = serde_json::to_value(&configured)?;
        let current = serde_json::to_value(active)?;
        for key in &active.environment_overrides {
            if target[key] != current[key] {
                return Err(ApiError::new(
                    409,
                    "CONFIG_ENV_OVERRIDE",
                    format!("{key} 由启动环境覆盖，请修改启动环境后重启"),
                ));
            }
        }
        self.patch(
            json!({"inference":target,"inferenceWorkspacePath":self.config.ai_workspace_root}),
        )
        .await?;
        self.inference_view()
    }
}

async fn settings(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    Ok(Json(s.inference_view()?))
}

async fn save(
    Extension(s): Extension<Arc<ControlService>>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>> {
    // Older clients must preserve separately configured adapter settings.
    if let Some(object) = body.as_object_mut() {
        let configured = s.configured_inference()?;
        if !object.contains_key("videoEngine") {
            object.insert("videoEngine".into(), json!(configured.video_engine()));
        }
        if !object.contains_key("adapterMemoryPolicy") {
            object.insert(
                "adapterMemoryPolicy".into(),
                json!(configured.adapter_memory_policy),
            );
        }
        if !object.contains_key("adapterPython") {
            if let Some(python) = &configured.adapter_python {
                object.insert("adapterPython".into(), json!(python));
            }
        }
        let previous = serde_json::to_value(&configured)?;
        for key in ["remoteUrl", "remoteKey", "remoteServe", "remotePort"] {
            if !object.contains_key(key) {
                object.insert(key.into(), previous[key].clone());
            }
        }
    }
    let settings: Settings =
        serde_json::from_value(body).map_err(|_| ApiError::invalid("推理配置字段无效"))?;
    Ok(Json(s.save_inference(settings).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusQuery {
    python_path: Option<std::path::PathBuf>,
}

async fn status(
    Extension(s): Extension<Arc<ControlService>>,
    Query(query): Query<StatusQuery>,
) -> Result<Json<Value>> {
    let service = s.clone();
    let (mut value, configured, extension) = tokio::task::spawn_blocking(move || -> Result<_> {
        let extension = Settings::inspect_extension(&service.config.ai_workspace_root);
        let (mut value, configured) = service.inference_snapshot(Some(&extension))?;
        let mut files = json!({});
        for (key, path, directory) in [
            ("python", &configured.python, false),
            ("worker", &configured.worker, false),
            ("modelsRoot", &configured.models_root, true),
            ("lorasRoot", &configured.loras_root, true),
        ] {
            files[key] = json!(std::fs::metadata(path).is_ok_and(|m| if directory {
                m.is_dir()
            } else {
                m.is_file()
            }));
        }
        value["diagnostics"] = json!({"basis":"configured","configuration":"valid","files":null,
            "dependencies":"unchecked","runtime":"unverified",
            "message":"文件检查不代表依赖、CUDA 或模型推理可用；依赖检查需手动执行，真实出图尚未验证"});
        value["diagnostics"]["files"] = files;
        Ok((value, configured, extension))
    })
    .await
    .map_err(|_| ApiError::new(503, "INFERENCE_STATUS_FAILED", "推理文件状态读取未完成"))??;
    let listening_port = s
        .active_inference()
        .ok()
        .filter(|settings| settings.remote_serve && value["remoteListening"] == true)
        .map(|settings| settings.remote_port);
    let discovery = s.inference_discovery(query.python_path, configured, extension);
    let (discovery, address) = tokio::join!(discovery, async {
        match listening_port {
            Some(port) => tailscale::tailscale_drawing_address(port).await,
            None => None,
        }
    });
    value["discovery"] = discovery?;
    value["remoteAddress"] = json!(address);
    value["museRelayUrl"] = json!(
        crate::images::remote::muse_relay_address(&s.config.runtime_root)
            .await
            .map(|url| url.origin().ascii_serialization())
    );
    Ok(Json(value))
}

mod diagnostics {
    use super::ControlService;
    use crate::error::{ApiError, Result};
    use axum::{Extension, Json};
    use serde_json::{Value, json};
    use std::{process::Stdio, sync::Arc, time::Duration};
    use tokio::io::AsyncReadExt;

    pub(super) async fn diagnose(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
        let _guard = s
            .inference_probe
            .try_lock()
            .map_err(|_| ApiError::new(409, "INFERENCE_DIAGNOSTICS_BUSY", "已有依赖检查正在执行"))?;
        let settings = s.active_inference()?;
        settings.validate_anima_files().await?;
        let mut command = settings.worker_command();
        command
            .arg("--diagnose")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut process = s.processes.spawn(&mut command)?;
        let operation = async {
            let (stdout, _) = process.take_output();
            let mut stdout = stdout.ok_or_else(protocol_error)?.take(65537);
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).await?;
            if bytes.len() > 65536 {
                return Err(protocol_error());
            }
            let probe: Value = serde_json::from_slice(&bytes).map_err(|_| protocol_error())?;
            let success = process.wait_status().await?.success();
            if probe["event"] == "error" {
                return Err(ApiError::new(
                    503,
                    "NATIVE_DEPENDENCIES_UNAVAILABLE",
                    s.redact(probe["message"].as_str().unwrap_or("独立推理依赖检查失败")),
                ));
            }
            if !success
                || !probe["id"].is_null()
                || probe["event"] != "diagnostic"
                || probe["valid"] != true
                || !probe["dependencies"]
                    .as_object()
                    .is_some_and(|values| values.values().all(Value::is_string))
                || !probe["cudaAvailable"].is_boolean()
                || !(probe["deviceName"].is_null() || probe["deviceName"].is_string())
                || probe.get("backend").is_some_and(|value| {
                    !matches!(value.as_str(), Some("cuda" | "rocm" | "xpu"))
                })
                || !probe["scope"].is_string()
            {
                return Err(protocol_error());
            }
            Ok(Json(json!({"ok":true,"basis":"active","probe":probe})))
        };
        let result = tokio::select! {
            biased;
            _ = s.shutdown.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "依赖检查已取消")),
            result = tokio::time::timeout(Duration::from_secs(30), operation) => result.unwrap_or_else(|_| Err(ApiError::new(504, "NATIVE_DIAGNOSTICS_TIMEOUT", "依赖检查超时"))),
        };
        process.stop().await?;
        result
    }

    fn protocol_error() -> ApiError {
        ApiError::new(
            502,
            "NATIVE_DIAGNOSTICS_PROTOCOL",
            "独立推理依赖检查返回无效结果",
        )
    }
}

mod muse_relay {
    use super::ControlService;
    use crate::error::{ApiError, Result};
    use axum::{Extension, Json};
    use serde::{Deserialize, Serialize};
    use serde_json::{Value, json};
    use std::{process::Stdio, sync::Arc, time::Duration};

    // The caller key is DPAPI-protected in the user's existing deployment vault.
    // Only the local control router can request it. Never serialize the agent key.
    pub(super) async fn muse_token(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
        let (url, token) = muse_credentials(&s, false).await?;
        Ok(Json(
            json!({"ok":true,"url":url.origin().ascii_serialization(),"token":token}),
        ))
    }

    async fn muse_credentials(s: &ControlService, require_worker: bool) -> Result<(reqwest::Url, String)> {
        let unavailable = || {
            ApiError::new(
                404,
                "MUSE_TOKEN_UNAVAILABLE",
                "无法读取这台电脑保存的 Muse 调用方密钥，请确认登录的是开通中转时的 Windows 用户",
            )
        };
        let url = crate::images::remote::muse_relay_address(&s.config.runtime_root)
            .await
            .ok_or_else(unavailable)?;
        let mut command = tokio::process::Command::new("powershell.exe");
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        command.args(["-NoProfile", "-NonInteractive", "-Command", r#"
            $ErrorActionPreference='Stop'
            $pair=Import-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'com.aics.studio/muse-relay/connection.clixml')
            $conn=Get-Content -Raw -LiteralPath $env:HUIYU_MUSE_CONNECTOR | ConvertFrom-Json
            if (([Net.NetworkCredential]::new('', $pair.Agent)).Password -cne $conn.agentToken) { exit 1 }
            if ($env:HUIYU_MUSE_REQUIRE_WORKER -eq '1') {
                $relay = [Uri]$conn.url
                if ($relay.GetLeftPart([UriPartial]::Authority) -cne $env:HUIYU_MUSE_ORIGIN) { exit 1 }
                $pattern = '^' + [regex]::Escape([string]$pair.Name) + '\.[a-z0-9-]+\.workers\.dev$'
                if ($pair.Name -cnotmatch '^huiyu-muse-[a-f0-9]{10}$' -or !$relay.IsDefaultPort -or $relay.Host -cnotmatch $pattern) { exit 1 }
            }
            [Console]::Write(([Net.NetworkCredential]::new('', $pair.Muse)).Password)
        "#])
        .env("HUIYU_MUSE_CONNECTOR", s.config.runtime_root.join("muse-relay.json"))
        .env("HUIYU_MUSE_ORIGIN", url.origin().ascii_serialization())
        .env("HUIYU_MUSE_REQUIRE_WORKER", if require_worker { "1" } else { "0" })
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(6), command.output())
            .await
            .ok()
            .and_then(|v| v.ok())
            .filter(|v| v.status.success())
            .ok_or_else(unavailable)?;
        let token = std::str::from_utf8(&output.stdout)
            .ok()
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(unavailable)?;
        Ok((url, token.to_owned()))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct MuseRelayConnectionStatus {
        ok: bool,
        laptop_online: bool,
        last_seen_at: Option<u64>,
        storage: Option<MuseRelayStorage>,
        capabilities: Option<MuseRelayCapabilities>,
    }

    #[derive(Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct MuseRelayStorage {
        used_bytes: u64,
        max_bytes: u64,
        ready_files: u64,
        transferring_files: u64,
        oldest_expires_at: Option<u64>,
    }

    #[derive(Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct MuseRelayCapabilities {
        voice: bool,
        model_read: bool,
    }

    pub(super) async fn muse_relay_status(
        Extension(s): Extension<Arc<ControlService>>,
    ) -> Result<Json<Value>> {
        let operation = async {
            let (url, token) = muse_credentials(&s, true).await?;
            let invalid_response = || {
                ApiError::new(502, "MUSE_STATUS_PROTOCOL", "中转返回的状态格式无效")
            };
            let network_error = |error: reqwest::Error| {
                if error.is_timeout() {
                    ApiError::new(504, "MUSE_STATUS_TIMEOUT", "检查中转状态超时")
                } else {
                    ApiError::new(502, "MUSE_STATUS_UNAVAILABLE", "无法连接已配置的 Muse 中转")
                }
            };
            let endpoint = url.join("/api/muse/connection").map_err(|_| invalid_response())?;
            let mut token = reqwest::header::HeaderValue::from_str(&token).map_err(|_| invalid_response())?;
            token.set_sensitive(true);
            let mut response = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .map_err(network_error)?
                .get(endpoint)
                .header("X-Token", token)
                .header(reqwest::header::USER_AGENT, "Huiyu-Muse/1.0")
                .send()
                .await
                .map_err(network_error)?;
            if response.status() != reqwest::StatusCode::OK {
                return Err(ApiError::new(502, "MUSE_STATUS_REJECTED", "中转未返回状态，请检查中转配置"));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(network_error)? {
                if bytes.len() + chunk.len() > 4096 {
                    return Err(invalid_response());
                }
                bytes.extend_from_slice(&chunk);
            }
            let status: MuseRelayConnectionStatus = serde_json::from_slice(&bytes).map_err(|_| invalid_response())?;
            if !status.ok || status.storage.as_ref().is_some_and(|storage| storage.max_bytes == 0) {
                return Err(invalid_response());
            }
            Ok(Json(json!({
                "ok": true, "url": url.origin().ascii_serialization(),
                "laptopOnline": status.laptop_online, "lastSeenAt": status.last_seen_at,
                "storage": status.storage, "capabilities": status.capabilities
            })))
        };
        tokio::select! {
            biased;
            _ = s.shutdown.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "检查中转状态已取消")),
            result = operation => result,
        }
    }
}

mod tailscale {
    use serde_json::Value;
    use std::process::Stdio;

    pub(super) async fn tailscale_drawing_address(local_port: u16) -> Option<String> {
        use std::net::{IpAddr, SocketAddr};

        let (network, serving) = tokio::join!(
            tailscale_json(&["status", "--json", "--peers=false"]),
            tailscale_json(&["serve", "status", "--json"]),
        );
        let network = network?;
        if network["BackendState"] != "Running" {
            return None;
        }
        let ip = network["Self"]["TailscaleIPs"]
            .as_array()?
            .iter()
            .filter_map(|value| value.as_str()?.parse::<IpAddr>().ok())
            .min_by_key(|ip| !ip.is_ipv4())?;
        let serving = serving?;
        let loopback = format!("127.0.0.1:{local_port}");
        let localhost = format!("localhost:{local_port}");
        let port = serving["TCP"]
            .as_object()?
            .iter()
            .filter_map(|(port, handler)| {
                let target = handler["TCPForward"].as_str()?;
                if (target != loopback && target != localhost)
                    || handler["TerminateTLS"]
                        .as_str()
                        .is_some_and(|host| !host.is_empty())
                {
                    return None;
                }
                port.parse::<u16>().ok().filter(|port| *port != 0)
            })
            .min_by_key(|port| (*port != local_port, *port))?;
        Some(format!("http://{}", SocketAddr::new(ip, port)))
    }

    async fn tailscale_json(args: &[&str]) -> Option<Value> {
        use tokio::process::Command;

        #[cfg(windows)]
        let mut command = {
            let programs =
                std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles"))?;
            let mut command =
                Command::new(std::path::PathBuf::from(programs).join("Tailscale/tailscale.exe"));
            command.creation_flags(0x08000000);
            command
        };
        #[cfg(not(windows))]
        let mut command = Command::new("tailscale");

        command
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let output = tokio::time::timeout(std::time::Duration::from_secs(2), command.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        serde_json::from_slice(&output.stdout).ok()
    }
}

#[cfg(test)]
mod coexist_tests {
    use super::*;

    #[test]
    fn gpt_sovits_coexists_on_16gb_and_above_only() {
        // 8 GB and 12 GB cards stay exclusive.
        assert!(!voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, None));
        assert!(!voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, Some(8 * GIB)));
        assert!(!voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, Some(12 * GIB)));
        // 16 GB cards (e.g., 16376 MiB ≈ 15.99 GiB) and 24 GB+ cards allow coexistence.
        assert!(voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, Some(16_376 * 1024 * 1024)));
        assert!(voice_coexist_total_ok(VoiceCoexistKind::GptSoVits, Some(24 * GIB)));
    }

    #[test]
    fn voxcpm2_coexists_on_24gb_and_above_only() {
        assert!(!voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, Some(16_376 * 1024 * 1024)));
        assert!(voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, Some(24 * GIB)));
        assert!(voice_coexist_total_ok(VoiceCoexistKind::VoxCpm2, Some(32 * GIB)));
    }

    #[test]
    fn voice_cold_start_requires_live_free_vram_headroom() {
        let gpu_16g = Some(16_376 * 1024 * 1024);
        // Cold start with plenty of free VRAM -> coexist.
        assert!(voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, gpu_16g, Some(5 * GIB), false));
        // Cold start when sd.cpp left < 3 GiB free -> fall back to handoff.
        assert!(!voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, gpu_16g, Some(2 * GIB), false));
        assert!(!voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, gpu_16g, None, false));
        // Already-warm GPT-SoVITS worker stays coexistent even if free VRAM is tight.
        assert!(voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, gpu_16g, Some(2 * GIB), true));

        let gpu_24g = Some(24 * GIB);
        assert!(voice_coexist_launch_ok(VoiceCoexistKind::VoxCpm2, gpu_24g, Some(6 * GIB), false));
        assert!(!voice_coexist_launch_ok(VoiceCoexistKind::VoxCpm2, gpu_24g, Some(4 * GIB), false));
        assert!(voice_coexist_launch_ok(VoiceCoexistKind::VoxCpm2, gpu_24g, Some(4 * GIB), true));
    }
}
