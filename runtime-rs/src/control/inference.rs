
pub(super) mod wire;

use super::*;
use wire::InferenceSettingsSnapshot;
use crate::generation::native::{
    Settings,
    sd_cpp::{cuda_free_bytes, primary_gpu_memory},
};
use axum::{
    Extension, Json, Router, extract::Query,
    routing::{get, post},
};
use serde::Deserialize;

use huiyu_control::{
    voice_budget::{InferenceMemorySnapshot, voice_coexist_keep_ok, voice_coexist_launch_ok},
    vram_scheduler::{VramConsumer, VramDemand, VramResidentState, plan_reclamation},
};
use huiyu_core::host_memory::{host_memory_snapshot, voice_host_headroom};

fn inference_memory_snapshot_with_backend() -> (&'static str, InferenceMemorySnapshot) {
    let (backend, total_vram, free_vram) = primary_gpu_memory();
    (
        backend,
        InferenceMemorySnapshot {
            total_vram,
            free_vram,
            host: host_memory_snapshot(),
        },
    )
}

fn inference_memory_snapshot() -> InferenceMemorySnapshot {
    inference_memory_snapshot_with_backend().1
}

pub(super) fn routes() -> Router<crate::AppState> {
    Router::new()
        .route("/api/inference/settings", get(settings).post(save))
        .route("/api/inference/status", get(status))
        .route("/api/control/vram-scheduler", get(vram_scheduler_status))
        .route("/api/inference/muse-token", post(muse_relay::muse_token))
        .route(
            "/api/control/muse-relay/status",
            get(muse_relay::muse_relay_status),
        )
        .route("/api/inference/diagnostics", post(diagnostics::diagnose))
}

impl ControlService {
    fn invalidate_speculative_vram(&self, reason: &'static str) {
        self.speculative.invalidate_vram_pressure(reason);
    }

    pub(crate) async fn native_chat_handoff(
        &self,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>> {
        self.invalidate_speculative_vram("native_chat_handoff");
        if let Some(drawing) = self.drawing.upgrade() {
            return drawing.gpu.for_chat().await;
        }
        let settings = self.active_inference()?;
        if settings.engine == "native" || settings.video_engine() == "native" {
            return Err(ApiError::new(
                503,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "独立绘图服务未就绪，无法释放显存",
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
        voice_coexist_launch_ok(kind, inference_memory_snapshot(), worker_ready)
    }

    pub(crate) async fn can_prewarm_voice(&self, kind: VoiceCoexistKind, ready: bool) -> bool {
        // A speculative warmup must never displace drawing or local chat.
        if !self.active_inference().is_ok_and(|s| s.engine == "native") {
            return false;
        }
        let snapshot = inference_memory_snapshot();
        (ready || voice_host_headroom(snapshot.host))
            && voice_coexist_launch_ok(kind, snapshot, ready)
            && self.idle_for_prewarm(snapshot).await
    }

    pub(super) fn can_keep_voice_for_sd_cpp_image(&self) -> bool {
        let snapshot = inference_memory_snapshot();
        if self.voice.voxcpm_ready() {
            return voice_coexist_launch_ok(self.voice.voxcpm_coexist_kind(), snapshot, true);
        }
        if self.voice.irodori_ready() {
            return voice_coexist_launch_ok(VoiceCoexistKind::Irodori, snapshot, true);
        }
        if self.voice.native_ready() {
            return voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, snapshot, true);
        }
        if self.voice.voxcpm_selected() {
            return voice_coexist_launch_ok(self.voice.voxcpm_coexist_kind(), snapshot, false);
        }
        if self.voice.irodori_selected() {
            return voice_coexist_launch_ok(VoiceCoexistKind::Irodori, snapshot, false);
        }
        if self.voice.native_selected() {
            return voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, snapshot, false);
        }
        false
    }

    pub(crate) async fn native_voice_handoff(
        &self,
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

    fn active_voice_kind(&self) -> Option<VoiceCoexistKind> {
        if self.voice.voxcpm_ready() {
            Some(self.voice.voxcpm_coexist_kind())
        } else if self.voice.irodori_ready() {
            Some(VoiceCoexistKind::Irodori)
        } else if self.voice.native_ready() {
            Some(VoiceCoexistKind::GptSoVits)
        } else {
            None
        }
    }

    async fn vram_resident_state(&self) -> VramResidentState {
        let (upscaler_resident, standby_worker_resident) = match self.drawing.upgrade() {
            Some(drawing) => (
                drawing.gpu.upscaler_resident(),
                drawing.gpu.standby_worker_resident().await,
            ),
            None => (false, false),
        };
        let interrogate_gpu_resident = match &self.interrogate {
            Some(service) => service.gpu_resident().await,
            None => false,
        };
        let llama_active = self
            .llama_process
            .lock()
            .await
            .as_ref()
            .is_some_and(|process| process.exited().ok().flatten().is_none());
        VramResidentState {
            upscaler_resident,
            standby_worker_resident,
            interrogate_gpu_resident,
            voice_resident: self.active_voice_kind(),
            llama_active,
            comfy_active: self.comfy_owned().await,
        }
    }

    /// Reclaims lower-priority GPU residents in priority order (`SpeculativePrewarm` ->
    /// exclusive `Llama`/`Comfy` -> `Upscaler` -> `StandbyWorker` -> idle `Interrogate` ->
    /// `Voice`) until live free VRAM reaches `required_free_bytes`.
    /// Re-samples NVML free VRAM after each P2 cache step and checks `voice_coexist_keep_ok`
    /// before retiring voice so coexisting voice stays resident whenever headroom permits.
    pub(crate) async fn reclaim_vram_for_drawing(
        &self,
        required_free_bytes: u64,
        allow_retire_voice: bool,
    ) -> Result<bool> {
        let (backend, snapshot) = inference_memory_snapshot_with_backend();
        if required_free_bytes > 0
            && snapshot
                .free_vram
                .is_some_and(|free| free >= required_free_bytes)
        {
            return Ok(false);
        }
        let residents = self.vram_resident_state().await;
        let plan = plan_reclamation(
            snapshot,
            residents,
            VramDemand {
                required_free_bytes,
                allow_voice_coexist: true,
                native_only: true,
                is_foreground: true,
            },
        );
        let headroom_satisfied = || {
            required_free_bytes > 0
                && cuda_free_bytes(backend)
                    .is_some_and(|free| free >= required_free_bytes)
        };
        let mut reclaimed = false;
        for consumer in plan.evict {
            match consumer {
                VramConsumer::SpeculativePrewarm => {
                    self.invalidate_speculative_vram("vram_reclaim_drawing");
                }
                VramConsumer::Llama => {
                    self.stop_llama().await?;
                    reclaimed = true;
                }
                VramConsumer::Comfy => {
                    self.stop_comfy_for_native().await?;
                    reclaimed = true;
                }
                VramConsumer::Upscaler => {
                    if reclaimed && headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                    if let Some(drawing) = self.drawing.upgrade()
                        && drawing.gpu.reclaim_upscaler().await
                    {
                        reclaimed = true;
                    }
                    if headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                }
                VramConsumer::StandbyWorker => {
                    if reclaimed && headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                    if let Some(drawing) = self.drawing.upgrade()
                        && drawing.gpu.reclaim_standby_worker().await?
                    {
                        reclaimed = true;
                    }
                    if headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                }
                VramConsumer::Interrogate => {
                    if reclaimed && headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                    if let Some(interrogate) = &self.interrogate
                        && interrogate.retire_gpu_if_idle().await
                    {
                        reclaimed = true;
                    }
                    if headroom_satisfied() {
                        return Ok(reclaimed);
                    }
                }
                VramConsumer::Voice(kind) if allow_retire_voice => {
                    let fresh = inference_memory_snapshot();
                    if voice_coexist_keep_ok(kind, fresh, required_free_bytes) {
                        return Ok(reclaimed);
                    }
                    self.voice.retire_native().await?;
                    reclaimed = true;
                }
                VramConsumer::Voice(_) => {}
            }
        }
        Ok(reclaimed)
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
        self.invalidate_speculative_vram("ensure_native_drawing");
        if !allow_voice_coexist {
            if let Some(interrogate) = &self.interrogate {
                let _ = interrogate.retire_gpu_if_idle().await;
            }
        }
        let voice_active = self.voice.native_ready() || self.voice.voxcpm_ready() || self.voice.irodori_ready();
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
        self.invalidate_speculative_vram("drawing_oom");
        if let Some(interrogate) = &self.interrogate {
            let _ = interrogate.retire_gpu_if_idle().await;
        }
        self.voice.retire_native().await
    }

    pub(crate) async fn managed_gpu_idle_for_prewarm(&self) -> bool {
        self.idle_for_prewarm(inference_memory_snapshot()).await
    }

    async fn idle_for_prewarm(&self, snapshot: InferenceMemorySnapshot) -> bool {
        let voice_blocks = (self.voice.native_ready()
            && !voice_coexist_launch_ok(VoiceCoexistKind::GptSoVits, snapshot, true))
            || (self.voice.voxcpm_ready()
                && !voice_coexist_launch_ok(self.voice.voxcpm_coexist_kind(), snapshot, true))
            || (self.voice.irodori_ready()
                && !voice_coexist_launch_ok(VoiceCoexistKind::Irodori, snapshot, true));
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
        Ok(serde_json::to_value(self.inference_snapshot(None)?.0)?)
    }

    fn inference_snapshot(
        &self,
        extension: Option<&crate::python_extension::Inspection>,
    ) -> Result<(InferenceSettingsSnapshot, Settings)> {
        let active = self.active_inference()?;
        let configured = self.configured_inference_with(extension)?;
        let view = InferenceSettingsSnapshot {
            ok: huiyu_contracts::HttpOk,
            restart_required: !active.equivalent(&configured),
            active: wire::resolved(active),
            configured: wire::resolved(&configured),
            environment_overrides: active.environment_overrides.clone(),
            remote_listening: crate::images::remote::listening(),
        };
        Ok((view, configured))
    }

    async fn save_inference(&self, configured: Settings) -> Result<InferenceSettingsSnapshot> {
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
        self.inference_snapshot(None).map(|(view, _)| view)
    }
}

async fn vram_scheduler_status(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    let snapshot = inference_memory_snapshot();
    let residents = s.vram_resident_state().await;
    let voice_kind = residents.voice_resident.map(|kind| match kind {
        VoiceCoexistKind::GptSoVits => "gpt-sovits",
        VoiceCoexistKind::VoxCpm2Compact => "voxcpm2-compact",
        VoiceCoexistKind::Irodori => "irodori",
        VoiceCoexistKind::VoxCpm2 => "voxcpm2",
    });
    Ok(Json(json!({
        "ok": true,
        "totalVramBytes": snapshot.total_vram,
        "freeVramBytes": snapshot.free_vram,
        "host": snapshot.host.map(|h| json!({
            "totalPhysBytes": h.total_phys,
            "availPhysBytes": h.avail_phys,
            "availCommitBytes": h.avail_commit,
        })),
        "residents": {
            "upscaler": residents.upscaler_resident,
            "standbyWorker": residents.standby_worker_resident,
            "voice": voice_kind,
            "interrogateGpu": residents.interrogate_gpu_resident,
            "llama": residents.llama_active,
            "comfy": residents.comfy_active,
        }
    })))
}

async fn settings(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<InferenceSettingsSnapshot>> {
    Ok(Json(s.inference_snapshot(None)?.0))
}

async fn save(
    Extension(s): Extension<Arc<ControlService>>,
    Json(mut body): Json<Value>,
) -> Result<Json<InferenceSettingsSnapshot>> {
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
) -> Result<Json<wire::InferenceStatusWire>> {
    let service = s.clone();
    let (view, diagnostics, configured, extension) = tokio::task::spawn_blocking(move || -> Result<_> {
        let extension = Settings::inspect_extension(&service.config.ai_workspace_root);
        let (view, configured) = service.inference_snapshot(Some(&extension))?;
        let diagnostics = wire::file_diagnostics(&configured);
        Ok((view, diagnostics, configured, extension))
    })
    .await
    .map_err(|_| ApiError::new(503, "INFERENCE_STATUS_FAILED", "推理文件状态读取未完成"))??;
    let listening_port = s
        .active_inference()
        .ok()
        .filter(|settings| settings.remote_serve && view.remote_listening)
        .map(|settings| settings.remote_port);
    let discovery = s.inference_discovery(query.python_path, configured, extension);
    let (discovery, address) = tokio::join!(discovery, async {
        match listening_port {
            Some(port) => tailscale::tailscale_drawing_address(port).await,
            None => None,
        }
    });
    let discovery = discovery?;
    let muse_relay_url = crate::images::remote::muse_relay_address(&s.config.runtime_root)
        .await
        .map(|url| url.origin().ascii_serialization());
    Ok(Json(wire::InferenceStatusWire {
        snapshot: view, diagnostics, discovery, remote_address: address, muse_relay_url,
    }))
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
        let adapter = crate::generation::native::adapters::settings(&settings)?;
        crate::generation::native::adapters::validate_runtime(&adapter)?;
        let mut command = adapter.worker_command();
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
    use serde::Deserialize;
    use huiyu_contracts::{HttpOk, control::{MuseTokenReply, MuseRelayStatus, MuseRelayCapabilities, MuseRelayStorage}};
    use std::{process::Stdio, sync::Arc, time::Duration};

    // The caller key is DPAPI-protected in the user's existing deployment vault.
    // Only the local control router can request it. Never serialize the agent key.
    pub(super) async fn muse_token(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<MuseTokenReply>> {
        let (url, token) = muse_credentials(&s, false).await?;
        Ok(Json(MuseTokenReply { ok: HttpOk, url: url.origin().ascii_serialization(), token }))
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

    pub(super) async fn muse_relay_status(
        Extension(s): Extension<Arc<ControlService>>,
    ) -> Result<Json<MuseRelayStatus>> {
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
            static MUSE_STATUS_CLIENT: std::sync::OnceLock<crate::http_client::DynamicClient> =
                std::sync::OnceLock::new();
            let client = if let Some(cached) = MUSE_STATUS_CLIENT.get() {
                cached.current()
            } else {
                let built = crate::http_client::DynamicClient::try_new(|b| {
                    b.redirect(reqwest::redirect::Policy::none())
                        .timeout(Duration::from_secs(5))
                        .build()
                })
                .map_err(network_error)?;
                MUSE_STATUS_CLIENT.get_or_init(|| built).current()
            };
            let mut response = client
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
            Ok(Json(MuseRelayStatus {
                ok: HttpOk, url: url.origin().ascii_serialization(),
                laptop_online: status.laptop_online, last_seen_at: status.last_seen_at,
                storage: status.storage, capabilities: status.capabilities,
            }))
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

impl huiyu_core::runtime_ports::VoiceGpuControl for ControlService {
    fn try_reserve_voice_start(&self, kind: VoiceCoexistKind) -> Result<Option<tokio::sync::OwnedSemaphorePermit>> {
        if std::env::var_os("HUIYU_VOICE_WARMUP_GATE").as_deref() == Some(std::ffi::OsStr::new("0")) {
            return Ok(None);
        }
        let busy = || ApiError::new(409, "VOICE_PREWARM_BUSY", "绘图或显存紧张，已跳过后台语音预热");
        let slot = self.drawing.upgrade().and_then(|drawing| drawing.gpu.try_voice_prewarm())
            .ok_or_else(busy)?;
        let snapshot = inference_memory_snapshot();
        if self.shutdown.is_cancelled() || !voice_host_headroom(snapshot.host)
            || !voice_coexist_launch_ok(kind, snapshot, false)
        {
            return Err(busy());
        }
        Ok(Some(slot))
    }

    fn native_voice_handoff(&self, kind: VoiceCoexistKind, ready: bool)
        -> futures_util::future::BoxFuture<'_, Result<huiyu_core::runtime_ports::VoiceLease>>
    {
        Box::pin(ControlService::native_voice_handoff(self, kind, ready))
    }

    fn can_prewarm_voice(&self, kind: VoiceCoexistKind, ready: bool)
        -> futures_util::future::BoxFuture<'_, bool>
    {
        Box::pin(ControlService::can_prewarm_voice(self, kind, ready))
    }
}
