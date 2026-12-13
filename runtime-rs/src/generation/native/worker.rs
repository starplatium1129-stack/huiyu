use super::*;
use crate::processes::OwnedProcess;
use tokio::process::{ChildStdin, ChildStdout};
use tokio::task::JoinHandle;

pub(super) enum Resident {
    Python(Worker),
    SdCpp(super::sd_cpp::SdCppServer),
}
impl Resident {
    pub(super) fn idle_token(&self) -> &CancellationToken {
        match self {
            Self::Python(worker) => &worker.idle,
            Self::SdCpp(server) => &server.idle,
        }
    }
    pub(super) fn reset_idle(&mut self) -> CancellationToken {
        let token = CancellationToken::new();
        match self {
            Self::Python(worker) => worker.idle = token.clone(),
            Self::SdCpp(server) => server.idle = token.clone(),
        }
        token
    }
    pub(super) fn resident_model(&self) -> Option<String> {
        match self {
            Self::Python(worker) => worker.model_loaded.then(|| worker.model.clone()),
            Self::SdCpp(server) => server.model_loaded.then(|| server.model.clone()),
        }
    }
    pub(super) async fn stop(&mut self) -> Result<()> {
        match self {
            Self::Python(worker) => worker.stop().await,
            Self::SdCpp(server) => server.stop().await,
        }
    }
}

pub(super) struct Worker {
    pub process: OwnedProcess,
    #[cfg(windows)]
    tree: crate::processes::windows_tree::WorkerTree,
    pub input: ChildStdin,
    pub output: BufReader<ChildStdout>,
    pub(super) current_temp: Arc<std::sync::Mutex<Option<Arc<RunFiles>>>>,
    event_line: Vec<u8>,
    png_frame: Option<PngFrame>,
    allow_png: bool,
    shared: Option<Arc<super::shared_frames::Slot>>,
    raw_encode: Option<JoinHandle<Result<Arc<Vec<u8>>>>>,
    stderr: JoinHandle<()>,
    pub idle: CancellationToken,
    model: String,
    family: String,
    pub model_loaded: bool,
    settings: Settings,
    ref2va: Option<Vec<std::fs::File>>,
}
struct PngFrame {
    bytes: Vec<u8>,
    received: usize,
}

impl PngFrame {
    fn new(length: &Value) -> Result<Self> {
        let size = length.as_u64()
            .filter(|size| (1..=output::MAX_PNG_BYTES as u64).contains(size))
            .ok_or_else(protocol_error)? as usize;
        Ok(Self { bytes: vec![0; size], received: 0 })
    }

    async fn read(&mut self, input: &mut (impl tokio::io::AsyncRead + Unpin)) -> Result<()> {
        while self.received < self.bytes.len() {
            let count = input.read(&mut self.bytes[self.received..]).await?;
            if count == 0 {
                return Err(protocol_error());
            }
            self.received += count;
        }
        Ok(())
    }
}

impl Worker {
    fn spawn(engine: &Engine, settings: &Settings, input: &Value) -> Result<Self> {
        let model = queue::model(input);
        let family = queue::family(input);
        let (mut command, ref2va) = if super::ref2va_native::selected(input, settings) {
            let (command, leases) = super::ref2va_native::command(settings)?;
            (command, Some(leases))
        } else {
            (settings.worker_command(), None)
        };
        let allow_png = matches!(family, "anima" | "moss-image");
        command.env_remove("HUIYU_PRIVATE_FRAME_SLOT");
        let shared = (allow_png && std::env::var_os("HUIYU_EXPERIMENTAL_SHARED_FRAMES").as_deref() == Some(std::ffi::OsStr::new("1")))
            .then(super::shared_frames::Slot::open).and_then(std::result::Result::ok).map(Arc::new);
        if let Some(slot) = &shared { command.env("HUIYU_PRIVATE_FRAME_SLOT",slot.path()); }
        command.env("HUIYU_RESULT_PNG_PIPE", if allow_png { "1" } else { "0" });
        command
            .arg("--serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // The child owns the same single-job slot before it can receive input.
        // Retirement keeps it through reap, even after this Worker is dropped.
        let current_temp = Arc::new(std::sync::Mutex::new(None));
        let process = engine
            .processes
            .spawn_with_keep_alive(&mut command, current_temp.clone())?;
        #[cfg(windows)]
        let tree = process.own_worker_tree()?;
        let input = process.take_input().ok_or_else(protocol_error)?;
        let (stdout, stderr) = process.take_output();
        let output = BufReader::with_capacity(16 * 1024, stdout.ok_or_else(protocol_error)?);
        let mut stderr = stderr.ok_or_else(protocol_error)?;
        let stderr = tokio::spawn(async move {
            let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
        });
        Ok(Self {
            process,
            #[cfg(windows)]
            tree,
            input,
            output,
            current_temp,
            event_line: Vec::with_capacity(4096),
            png_frame: None,
            allow_png,
            shared,
            raw_encode: None,
            stderr,
            idle: CancellationToken::new(),
            model: model.into(),
            family: family.into(),
            model_loaded: false,
            settings: settings.clone(),
            ref2va,
        })
    }
    pub async fn event(&mut self, id: &str) -> Result<Value> {
        // read_until is cancellation-safe only while its destination survives.
        // Keep a partial JSONL event when cancellation takes over the read loop.
        const MAX_EVENT_BYTES: usize = 144 * 1024;
        let remaining = MAX_EVENT_BYTES + 1 - self.event_line.len();
        let count = (&mut self.output)
            .take(remaining as u64)
            .read_until(b'\n', &mut self.event_line)
            .await?;
        if count == 0 {
            if self.ref2va.is_some() {
                return Err(ApiError::new(502, "H3_NATIVE_EXITED", "原生参考图视频引擎提前退出"));
            }
            #[cfg(windows)]
            if !super::config::usable_python(&self.settings.python) {
                return Err(ApiError::new(
                    503, "NATIVE_PYTHON_INCOMPLETE",
                    "所选原生 Python 环境文件不齐，请在控制室选择已安装的推理环境",
                ));
            }
            let status = self.process.exit_status()?.and_then(|s| s.code());
            let detail = status.map(|n| format!("（退出码 {n}）")).unwrap_or_default();
            return Err(ApiError::new(502, "NATIVE_WORKER_EXITED", format!("原生推理进程提前关闭了输出{detail}")));
        }
        if self.event_line.len() > MAX_EVENT_BYTES || self.event_line.last() != Some(&b'\n') {
            return Err(protocol_error());
        }
        let event: Value =
            serde_json::from_slice(&self.event_line).map_err(|_| protocol_error())?;
        self.event_line.clear();
        if event["id"] != id {
            return Err(protocol_error());
        }
        Ok(event)
    }
    pub(super) fn begin_result(&mut self, event: &Value, output: &std::path::Path) -> Result<()> {
        if let Some(raw) = event.get("rawFrame") {
            if event.get("pngBytes").is_some() || event.get("outputPath").is_some() || self.raw_encode.is_some() {
                return Err(protocol_error());
            }
            let shape = super::shared_frames::Shape::parse(raw)?;
            let slot = self.shared.clone().ok_or_else(protocol_error)?;
            self.raw_encode = Some(tokio::task::spawn_blocking(move || slot.encode(shape)));
        } else if let Some(length) = event.get("pngBytes") {
            if !self.allow_png || event.get("outputPath").is_some() {
                return Err(protocol_error());
            }
            self.png_frame = Some(PngFrame::new(length)?);
        } else if event["outputPath"].as_str() != output.to_str() {
            return Err(protocol_error());
        }
        Ok(())
    }

    pub(super) async fn read_png(&mut self) -> Result<Option<Arc<Vec<u8>>>> {
        if let Some(encoding) = &mut self.raw_encode {
            let done = encoding.await;
            self.raw_encode = None;
            return done.map_err(|_| protocol_error())?.map(Some);
        }
        if let Some(frame) = &mut self.png_frame {
            // The frame and its cursor survive cancellation of the caller.
            frame.read(&mut self.output).await?;
        }
        Ok(self.png_frame.take().map(|frame| Arc::new(frame.bytes)))
    }

    pub async fn cancel_and_wait(
        &mut self,
        id: &str,
        mut produced: bool,
        output: &std::path::Path,
    ) -> Result<()> {
        let settle = async {
            let mut cancel_wire = Vec::with_capacity(id.len() + 32);
            cancel_wire.extend_from_slice(br#"{"id":"#);
            serde_json::to_writer(&mut cancel_wire, id)?;
            cancel_wire.extend_from_slice(b",\"op\":\"cancel\"}\n");
            self.input.write_all(&cancel_wire).await?;
            self.input.flush().await?;
            // A result can be in flight as cancellation interrupts the event reader.
            self.read_png().await?;
            let mut cancelled = false;
            loop {
                let event = self.event(id).await?;
                match event["event"].as_str() {
                    Some("stage") if !produced && !cancelled => {
                        stage_text(&event)?;
                    }
                    Some("progress") if !produced && !cancelled => {
                        super::output::progress(&event)?;
                    }
                    Some("result") if !produced && !cancelled => {
                        self.begin_result(&event, output)?;
                        self.read_png().await?;
                        produced = true;
                    }
                    Some("cancelled") if !produced && !cancelled => cancelled = true,
                    // Generation can finish before the reader receives cancel.
                    // Either terminal event must be followed by cleanup's ready.
                    Some("ready") if produced || cancelled => return Ok(()),
                    _ => return Err(protocol_error()),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), settle)
            .await
            .map_err(|_| ApiError::new(504, "NATIVE_CANCEL_TIMEOUT", "独立推理取消等待超时"))?
    }
    pub async fn stop(&mut self) -> Result<()> {
        self.idle.cancel();
        #[cfg(windows)]
        self.tree.retire().await?;
        let result = self.process.stop().await.map_err(|error| {
            ApiError::new(
                503,
                "TERMINATION_UNCONFIRMED",
                format!(
                    "独立绘图进程退出未确认（{}），请完全退出并重启应用",
                    error.code
                ),
            )
        });
        self.stderr.abort();
        result
    }
}
#[cfg(test)]
mod png_pipe_tests {
    use super::*;

    #[tokio::test]
    async fn png_pipe_cancellation_preserves_partial_frame_and_next_event() {
        let (mut source, mut sink) = tokio::io::duplex(64);
        let mut image = PngFrame::new(&json!(8)).unwrap();
        sink.write_all(b"first").await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(10), image.read(&mut source)).await.is_err());
        assert_eq!(image.received, 5);
        sink.write_all(br#"PNG{"event":"ready"}"#).await.unwrap();
        sink.write_all(b"\n").await.unwrap();
        image.read(&mut source).await.unwrap();
        assert_eq!(image.bytes, b"firstPNG");
        let mut ready = String::new();
        BufReader::new(source).read_line(&mut ready).await.unwrap();
        assert_eq!(ready.trim_end(), r#"{"event":"ready"}"#);
    }

    #[tokio::test]
    async fn png_pipe_rejects_invalid_lengths_and_truncated_frames() {
        for invalid in [json!(0), json!(output::MAX_PNG_BYTES + 1), json!("4")] {
            assert!(PngFrame::new(&invalid).is_err());
        }
        let (mut source, mut sink) = tokio::io::duplex(8);
        sink.write_all(b"half").await.unwrap();
        drop(sink);
        assert!(PngFrame::new(&json!(8)).unwrap().read(&mut source).await.is_err());
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.idle.cancel();
        self.stderr.abort();
    }
}
pub(crate) struct ComfyLease {
    engine: Arc<Engine>,
    _slot: OwnedSemaphorePermit,
    _admission: OwnedSemaphorePermit,
}
impl Drop for ComfyLease {
    fn drop(&mut self) {
        self.engine.comfy_leased.store(false, Ordering::SeqCst);
    }
}
impl Engine {
    async fn acquire_exclusive_gpu(
        &self,
        admission_busy: &'static str,
        slot_busy: &'static str,
        on_unconfirmed: impl FnOnce(),
    ) -> Result<(OwnedSemaphorePermit, OwnedSemaphorePermit)> {
        let admission = self
            .admission
            .clone()
            .try_acquire_many_owned(MAX_PENDING as u32)
            .map_err(|_| {
                if self.admission.is_closed() {
                    release_error()
                } else {
                    ApiError::new(409, "DRAWING_BUSY", admission_busy)
                }
            })?;
        let busy_error = || {
            if self.slot.is_closed() {
                release_error()
            } else {
                ApiError::new(409, "DRAWING_BUSY", slot_busy)
            }
        };
        let slot = if self.cancel_prewarm() {
            tokio::time::timeout(Duration::from_secs(5), self.slot.clone().acquire_owned())
                .await.map_err(|_| busy_error())?.map_err(|_| busy_error())?
        } else {
            self.slot.clone().try_acquire_owned().map_err(|_| busy_error())?
        };
        self.release_idle().await;
        if let Err(error) = self.retire_worker().await {
            slot.forget();
            self.block_on_unconfirmed_release();
            on_unconfirmed();
            return Err(error);
        }
        self.gpu_owned.store(false, Ordering::SeqCst);
        Ok((admission, slot))
    }
    pub(super) async fn retire_standby(&self) -> Result<()> {
        if let Some(mut standby) = self.standby.lock().await.take() {
            standby.stop().await?;
        }
        Ok(())
    }

    pub(super) async fn retire_worker(&self) -> Result<()> {
        self.retire_standby().await?;
        if let Some(mut worker) = self.worker.lock().await.take() {
            worker.stop().await?;
        }
        self.queue.resident(None);
        Ok(())
    }

    pub(crate) async fn comfy_handoff(self: &Arc<Self>) -> Result<ComfyLease> {
        let engine = self.clone();
        // Retirement owns the slot even if preparation's HTTP future disappears.
        tokio::spawn(async move {
            let (admission, slot) = engine
                .acquire_exclusive_gpu(
                    "独立推理仍有准备、排队或显存交接，请待任务结束后重试",
                    "另一引擎仍在使用或释放显存，请待任务结束后重试",
                    || {},
                )
                .await?;
            engine.comfy_leased.store(true, Ordering::SeqCst);
            Ok(ComfyLease {
                engine,
                _slot: slot,
                _admission: admission,
            })
        })
        .await
        .map_err(|_| release_error())?
    }
    pub(super) async fn take_worker(&self, settings: &Settings, input: &Value) -> Result<Worker> {
        self.release_idle().await;
        self.retire_standby().await?;
        let model = queue::model(input);
        let family = queue::family(input);
        if let Some(resident) = self.worker.lock().await.take() {
            resident.idle_token().cancel();
            match resident {
                Resident::Python(mut worker) => {
                    let exited = match worker.process.exited() {
                        Ok(exited) => exited,
                        Err(error) => {
                            worker.stop().await?;
                            self.queue.resident(None);
                            return Err(error);
                        }
                    };
                    // Only the Anima protocol reuses shared components on a model change.
                    let compatible = worker.ref2va.is_some()
                        == super::ref2va_native::selected(input, settings);
                    if exited.is_none()
                        && compatible
                        && worker.settings == *settings
                        && worker.family == family
                        && (worker.model == model || family == "anima")
                    {
                        if worker.model != model {
                            worker.model = model.into();
                            worker.model_loaded = false;
                            self.queue.resident(None);
                        }
                        return Ok(worker);
                    }
                    worker.stop().await?;
                    self.queue.resident(None);
                }
                Resident::SdCpp(mut server) => {
                    server.stop().await?;
                    self.queue.resident(None);
                }
            }
        }
        Worker::spawn(self, settings, input)
    }
    pub(super) async fn peek_sd_cpp_wan_budget(
        &self,
        runner: &std::path::Path,
        backend: &str,
        model_id: &str,
        weights: &[super::sd_cpp::WeightIdentity],
    ) -> Option<u64> {
        let guard = self.worker.lock().await;
        match guard.as_ref() {
            Some(Resident::SdCpp(server)) => {
                server.wan_budget_for(runner, backend, model_id, weights)
            }
            _ => None,
        }
    }
    pub(super) async fn take_sd_cpp(
        &self,
        identity: &super::sd_cpp::ServerIdentity,
        reuse: super::sd_cpp::ReusePolicy,
    ) -> Result<Option<super::sd_cpp::SdCppServer>> {
        let mut parked_active: Option<super::sd_cpp::SdCppServer> = None;
        if let Some(resident) = self.worker.lock().await.take() {
            resident.idle_token().cancel();
            match resident {
                Resident::SdCpp(mut server) => {
                    let exited = match server.exited() {
                        Ok(exited) => exited,
                        Err(error) => {
                            server.stop().await?;
                            self.queue.resident(None);
                            return Err(error);
                        }
                    };
                    if !crate::fast_trust::strict() && exited.is_none() && server.can_reuse(identity, reuse) {
                        return Ok(Some(server));
                    }
                    // Keep one warm standby worker (with GPU VRAM unloaded) so switching
                    // between two lightweight models (e.g. Anima 1.6 <-> 8-Step / 2.9B) skips
                    // process spawn, DLL load, CUDA init, and host file-mapping cold start.
                    // Never park a CUDA worker when switching to/from MOSS: MOSS needs nearly
                    // all VRAM on 16 GiB cards, and a parked CUDA context/allocator pool can
                    // hold 2-5 GiB on WDDM and force MOSS into slow Disk-offload mode.
                    let is_moss_transition =
                        matches!(reuse, super::sd_cpp::ReusePolicy::Moss { .. }) || server.is_moss();
                    if !crate::fast_trust::strict()
                        && !is_moss_transition
                        && exited.is_none()
                        && server.uses_worker()
                        && server.unload_vram().await
                    {
                        parked_active = Some(server);
                    } else {
                        server.stop().await?;
                    }
                    self.queue.resident(None);
                }
                Resident::Python(mut worker) => {
                    worker.stop().await?;
                    self.queue.resident(None);
                }
            }
        }

        // Check if the warm standby worker matches the requested model identity.
        let mut promoted: Option<super::sd_cpp::SdCppServer> = None;
        if let Some(mut standby) = self.standby.lock().await.take() {
            let exited = match standby.exited() {
                Ok(exited) => exited,
                Err(error) => {
                    standby.stop().await?;
                    if let Some(mut old) = parked_active {
                        old.stop().await?;
                    }
                    return Err(error);
                }
            };
            if !crate::fast_trust::strict() && exited.is_none() && standby.can_reuse(identity, reuse) {
                promoted = Some(standby);
            } else if let Err(error) = standby.stop().await {
                if let Some(mut old) = parked_active {
                    let _ = old.stop().await;
                }
                return Err(error);
            }
        }

        if let Some(parked) = parked_active {
            *self.standby.lock().await = Some(parked);
        }
        Ok(promoted)
    }
    pub(super) async fn retain_worker(inner: Arc<Inner>, worker: Worker, timeout: Duration) {
        Self::retain_resident(inner, Resident::Python(worker), timeout).await;
    }
    pub(super) async fn retain_sd_cpp(
        inner: Arc<Inner>,
        server: super::sd_cpp::SdCppServer,
        timeout: Duration,
    ) {
        Self::retain_resident(inner, Resident::SdCpp(server), timeout).await;
    }
    async fn retain_resident(inner: Arc<Inner>, mut resident: Resident, timeout: Duration) {
        let idle = resident.reset_idle();
        let watch = match &resident {
            Resident::SdCpp(server) => server.staged_watch(),
            Resident::Python(_) => None,
        };
        inner.native.queue.resident(resident.resident_model());
        *inner.native.worker.lock().await = Some(resident);
        let owner = inner.clone();
        inner.tasks.spawn(async move {
            tokio::select! {
                _ = idle.cancelled() => return,
                _ = owner.cancel.cancelled() => return,
                _ = tokio::time::sleep(timeout) => {}
                _ = super::sd_cpp::wait_for_moss_pressure(watch) => {}
            }
            // Submission can fail before take_worker cancels the old timer.
            // Wait for its GPU slot instead of abandoning idle cleanup, but
            // stop waiting if that worker is reused or the service shuts down.
            let slot = tokio::select! {
                biased;
                _ = idle.cancelled() => return,
                _ = owner.cancel.cancelled() => return,
                slot = owner.native.slot.acquire() => match slot {
                    Ok(slot) => slot,
                    Err(_) => return,
                }
            };
            let mut resident = owner.native.worker.lock().await;
            if idle.is_cancelled() {
                return;
            }
            let standby_err = owner.native.retire_standby().await.err();
            if let Some(mut worker) = resident.take()
                && let Err(error) = worker.stop().await
            {
                slot.forget();
                owner.native.block_on_unconfirmed_release();
                owner.admission.close();
                eprintln!("native idle release: {}", error.code);
            } else if let Some(error) = standby_err {
                slot.forget();
                owner.native.block_on_unconfirmed_release();
                owner.admission.close();
                eprintln!("native idle standby release: {}", error.code);
            } else {
                super::sd_cpp::release_upscaler().await;
                owner.native.queue.resident(None);
                owner.native.gpu_owned.store(false, Ordering::SeqCst);
            }
        });
    }
}

impl Service {
    pub(crate) async fn native_chat_handoff(&self) -> Result<Option<OwnedSemaphorePermit>> {
        // Images and videos can select different providers but share this worker.
        if !self.native_enabled()
            && self.inner.native_settings.video_engine() != "native"
            && !self.inner.native.owns_gpu()
        {
            return Ok(None);
        }
        let owner = self.inner.clone();
        // Retain admission and the GPU slot until the child exits, even if the
        // request that initiated the handoff is cancelled or disconnected.
        self.inner
            .tasks
            .spawn(async move {
                if owner.closed.load(Ordering::Relaxed) || owner.cancel.is_cancelled() {
                    return Err(closed());
                }
                // Admission includes prepared, queued and running jobs; settlement and
                // idle retirement may still hold the GPU slot.
                let (admission, _slot) = owner
                    .native
                    .acquire_exclusive_gpu(
                        "绘图任务尚未结束，请稍后开启本地聊天或改用 API",
                        "独立绘图仍在结束或释放显存，请稍后重试",
                        || owner.admission.close(),
                    )
                    .await?;
                Ok(Some(admission))
            })
            .await
            .map_err(|_| release_error())?
    }
}

pub(super) fn release_error() -> ApiError {
    ApiError::new(
        503,
        "NATIVE_RELEASE_UNCONFIRMED",
        "独立绘图显存释放未确认，请完全退出并重启应用",
    )
}
