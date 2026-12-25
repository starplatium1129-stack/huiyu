//! speech.cpp v0.19.0 worker protocol. Only one request is in flight.
use super::{PROTOCOL, RATE, VERSION, aborted, failure, protocol, until};
use crate::error::{ApiError, Result};
use crate::irodori_reference::PinnedReference;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::Bytes;
use huiyu_core::{
    file_identity::{FileId, Version},
    processes::{OwnedProcess, Processes},
};
use serde_json::{Value, json};
use std::{
    io::ErrorKind,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    time::{Instant, timeout, timeout_at},
};
use tokio_util::sync::CancellationToken;

// This pinned codec emits at most 48 frames (1,920 samples each) in
// regular chunks; 1 MiB also bounds malformed/control output.
const LINE_LIMIT: usize = 1024 * 1024;
const PCM_LIMIT: usize = RATE as usize * 2 * 360;
const MAX_REGISTERED_VOICES: usize = 32;

pub(super) struct Worker {
    pub(super) device: String,
    process: OwnedProcess,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    partial_line: Vec<u8>,
    request: Option<String>,
    reusable: bool,
    lifetime: Arc<Lifetime>,
    voices: Vec<(FileId, Version, String)>,
}

// Outlive the I/O owner if Windows cannot yet confirm process exit. This
// keeps package leases and a pending private WAV until the child is reaped.
struct Lifetime {
    _assets: Arc<dyn Send + Sync>,
    reference: Mutex<Option<(tempfile::NamedTempFile, tempfile::TempDir)>>,
}

impl Worker {
    pub(super) async fn start(
        processes: &Arc<Processes>,
        launch: &super::Launch,
        prefer_gpu: bool,
        warmup: bool,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<Self> {
        let mut command = Command::new(&launch.executable);
        let max_threads = if prefer_gpu { 4 } else { 8 };
        let threads = std::thread::available_parallelism().map_or(1, |v| v.get().min(max_threads));
        command
            .arg("worker")
            .arg(&launch.model)
            .args([
                "--device",
                if prefer_gpu { "auto" } else { "cpu" },
                "--threads",
                &threads.to_string(),
                "--steps",
                "4",
            ])
            .current_dir(launch.executable.parent().ok_or_else(protocol)?)
            .env_clear()
            .env("SPEECH_NO_UPDATE_CHECK", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // The child can report text or local reference paths on stderr;
            // never put that stream in a shared log or expose it to clients.
            .stderr(Stdio::null());
        // With a real line already waiting, compile kernels on that line.
        // Explicit probes and advance preparation still exercise the model.
        if prefer_gpu && !warmup {
            command.arg("--no-warmup");
        }
        #[cfg(windows)]
        for name in ["SystemRoot", "WINDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let lifetime = Arc::new(Lifetime {
            _assets: Arc::clone(&launch.keep_alive),
            reference: Mutex::new(None),
        });
        let process = processes
            .spawn_with_keep_alive(&mut command, lifetime.clone())
            .map_err(|_| {
                failure(
                    "IRODORI_START_FAILED",
                    "Irodori 原生运行器无法启动，请检查或修复安装",
                )
            })?;
        let input = process.take_input();
        let (output, _) = process.take_output();
        let Some(output) = output else {
            process.stop().await?;
            return Err(protocol());
        };
        let mut worker = Self {
            device: String::new(),
            process,
            input,
            output: BufReader::with_capacity(256 * 1024, output),
            partial_line: Vec::with_capacity(256 * 1024),
            request: None,
            reusable: false,
            lifetime,
            voices: Vec::new(),
        };
        let started = until(cancel, deadline, worker.read())
            .await
            .and_then(|message| {
                if message["type"] == "fatal" {
                    return Err(failure(
                        "IRODORI_START_FAILED",
                        "Irodori 无法载入固定权重，请检查运行库、内存或修复安装",
                    ));
                }
                let model = &message["model"];
                let device = model["device"].as_str().ok_or_else(protocol)?;
                let vulkan = prefer_gpu && device.strip_prefix("Vulkan")
                    .is_some_and(|id| !id.is_empty() && id.len() <= 3 && id.bytes().all(|b| b.is_ascii_digit()));
                if message["type"] != "ready"
                    || message["protocol"].as_u64() != Some(PROTOCOL)
                    || message["version"] != VERSION
                    || model["name"] != "Irodori-TTS-v5-Small-MF"
                    || model["architecture"] != "irodori-tts"
                    || model["layout"].as_u64() != Some(5)
                    || model["weight_type"] != "Q8_0"
                    || model["source"]["revision"] != "add78d8687cf8b99808ca79adf2212e1c3ee2aa6"
                    || model["file_bytes"].as_u64() != Some(1_647_491_296)
                    || model["languages"]
                        .as_array()
                        .is_none_or(|v| !v.iter().any(|x| x == "ja"))
                    || model["sample_rate"].as_u64() != Some(u64::from(RATE))
                    || model["voice_recordings"] != true
                    || !(device.eq_ignore_ascii_case("cpu") || vulkan)
                {
                    return Err(protocol());
                }
                Ok(device.to_owned())
            });
        worker.device = match started {
            Ok(device) => device,
            Err(error) => {
                worker.stop(false).await?;
                return Err(error);
            }
        };
        worker.reusable = true;
        Ok(worker)
    }

    pub(super) fn alive(&self) -> bool {
        matches!(self.process.exited(), Ok(None))
    }

    pub(super) fn can_reuse(&self) -> bool {
        self.reusable
            && self.request.is_none()
            && self.lifetime.reference.lock().unwrap().is_none()
            && self.alive()
    }

    pub(super) fn voices_full(&self) -> bool {
        self.voices.len() >= MAX_REGISTERED_VOICES
    }

    async fn write(&mut self, message: &Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(message).map_err(|_| protocol())?;
        bytes.push(b'\n');
        let input = self.input.as_mut().ok_or_else(protocol)?;
        input.write_all(&bytes).await.map_err(|_| protocol())?;
        input.flush().await.map_err(|_| protocol())
    }

    // Retain incomplete lines across cancellation so an orderly cancel can
    // still drain a same-ID terminal. Never accumulate an unbounded stdout.
    async fn read(&mut self) -> Result<Value> {
        loop {
            let available = self.output.fill_buf().await.map_err(|_| protocol())?;
            if available.is_empty() {
                return Err(failure(
                    "IRODORI_WORKER_EXITED",
                    "Irodori 运行器提前退出，请重试或修复安装",
                ));
            }
            let newline = available.iter().position(|&b| b == b'\n');
            let take = newline.map_or(available.len(), |pos| pos + 1);
            if self.partial_line.len().saturating_add(take) > LINE_LIMIT {
                return Err(protocol());
            }
            self.partial_line.extend_from_slice(&available[..take]);
            self.output.consume(take);
            if newline.is_some() {
                let message =
                    serde_json::from_slice::<Value>(&self.partial_line).map_err(|_| protocol())?;
                self.partial_line.clear();
                return message.is_object().then_some(message).ok_or_else(protocol);
            }
        }
    }

    async fn begin(&mut self, id: &str, request: &Value) -> Result<()> {
        self.reusable = false;
        self.write(request).await?;
        // A write interrupted before this point may have put half a JSON
        // line in the pipe: don't send a cancel or attempt to reuse it.
        self.request = Some(id.to_owned());
        Ok(())
    }

    fn terminal(&mut self) {
        self.request = None;
        self.lifetime.reference.lock().unwrap().take();
        self.reusable = true;
    }

    async fn reply(&mut self, id: &str) -> Result<Value> {
        let message = self.read().await?;
        if message["id"] != id {
            self.request = None;
            return Err(protocol());
        }
        Ok(message)
    }

    pub(super) async fn add_voice(&mut self, reference: PinnedReference) -> Result<String> {
        let identity = reference.identity;
        let version = reference.version.clone();
        if let Some((_, _, name)) = self
            .voices
            .iter()
            .find(|(id, stamp, _)| *id == identity && *stamp == version)
        {
            return Ok(name.clone());
        }
        let (file, directory) = tokio::task::spawn_blocking(move || {
            let directory = tempfile::Builder::new()
                .prefix("huiyu-irodori-")
                .tempdir()
                .map_err(|_| {
                    ApiError::new(503, "IRODORI_REFERENCE_STAGE", "无法准备本机参考音频")
                })?;
            let file = reference.stage(directory.path())?;
            Ok::<_, ApiError>((file, directory))
        })
        .await
        .map_err(|_| rejected_reference())??;
        let id = uuid::Uuid::new_v4().to_string();
        let voice = format!("profile-{}", uuid::Uuid::new_v4().simple());
        let path = file
            .path()
            .to_str()
            .ok_or_else(rejected_reference)?
            .to_owned();
        *self.lifetime.reference.lock().unwrap() = Some((file, directory));
        self.begin(
            &id,
            &json!({
                "type":"add_voice", "id":id, "name":voice, "path":path,
            }),
        )
        .await?;
        match self.reply(&id).await?["type"].as_str() {
            Some("end") => {
                self.terminal();
                self.voices.push((identity, version, voice.clone()));
                Ok(voice)
            }
            Some("error") => {
                self.terminal();
                Err(rejected_reference())
            }
            Some("cancelled") => {
                self.terminal();
                Err(aborted())
            }
            _ => {
                self.request = None;
                Err(protocol())
            }
        }
    }

    pub(super) async fn synthesize(
        &mut self,
        voice: String,
        line: super::Line,
        output: &mut super::Output,
    ) -> Result<()> {
        let id = uuid::Uuid::new_v4().to_string();
        self.begin(&id, &json!({
            "type":"synthesize", "id":id, "voice":voice, "text":line.text,
            "language":"ja", "seed":line.seed, "speed":line.speed, "instructions":line.instructions,
        })).await?;
        let mut samples = 0usize;
        let mut seq = 0u64;
        loop {
            let event = self.reply(&id).await?;
            match event["type"].as_str() {
                Some("progress") => {}
                Some("chunk") => {
                    if event["seq"].as_u64() != Some(seq) {
                        self.request = None;
                        return Err(protocol());
                    }
                    let data = event["pcm"].as_str().ok_or_else(protocol)?;
                    let pcm = STANDARD.decode(data).map_err(|_| protocol())?;
                    if pcm.is_empty() || !pcm.len().is_multiple_of(2) {
                        self.request = None;
                        return Err(protocol());
                    }
                    if samples.saturating_mul(2).saturating_add(pcm.len()) > PCM_LIMIT {
                        return Err(ApiError::new(
                            502,
                            "TTS_AUDIO_TOO_LARGE",
                            "Irodori 音频超出单次播放上限",
                        ));
                    }
                    samples += pcm.len() / 2;
                    seq += 1;
                    output.emit(Bytes::from(pcm)).await?;
                }
                Some("end") => {
                    if event["samples"].as_u64() != Some(samples as u64) || samples == 0 {
                        self.request = None;
                        return Err(protocol());
                    }
                    self.terminal();
                    return match event["stop"].as_str() {
                        Some("complete") => Ok(()),
                        Some("model_limit" | "max_seconds") => Err(text_limit()),
                        _ => {
                            self.reusable = false;
                            Err(protocol())
                        }
                    };
                }
                Some("cancelled") => {
                    self.terminal();
                    return Err(aborted());
                }
                Some("error") => {
                    self.terminal();
                    if event["error"]["code"] == "out_of_range"
                        && event["error"]["option"] == "text"
                    {
                        return Err(text_limit());
                    }
                    return Err(ApiError::new(
                        502,
                        "TTS_FAILED",
                        "Irodori 原生合成失败，请检查参考音频或缩短台词",
                    ));
                }
                _ => {
                    self.request = None;
                    return Err(protocol());
                }
            }
        }
    }

    pub(super) async fn cancel_pending(&mut self) {
        let Some(id) = self.request.clone() else {
            return;
        };
        let limit = Instant::now() + Duration::from_secs(2);
        let _ = timeout_at(limit, async {
            self.write(&json!({"type":"cancel","id":id})).await?;
            loop {
                match self.reply(&id).await?["type"].as_str() {
                    Some(kind @ ("end" | "cancelled" | "error")) => {
                        // A running add_voice cannot be interrupted. If its
                        // success wins the race, the alias was never recorded
                        // in our bounded cache: retire instead of accumulating
                        // untracked embeddings on repeated abandon/retry.
                        let untracked_voice =
                            kind == "end" && self.lifetime.reference.lock().unwrap().is_some();
                        self.terminal();
                        if untracked_voice {
                            self.reusable = false;
                        }
                        return Ok(());
                    }
                    Some("progress" | "chunk") => {}
                    _ => return Err(protocol()),
                }
            }
        })
        .await;
    }

    pub(super) async fn stop(mut self, graceful: bool) -> Result<()> {
        self.input.take();
        if graceful {
            // Close stdin first; drain so a last packet cannot block process exit.
            let finished = timeout(Duration::from_secs(2), async {
                tokio::io::copy(&mut self.output, &mut tokio::io::sink()).await?;
                self.process
                    .wait_status()
                    .await
                    .map_err(|_| std::io::Error::from(ErrorKind::Other))
            })
            .await;
            if matches!(finished, Ok(Ok(_))) {
                return Ok(());
            }
        }
        self.process.stop().await
    }
}

fn text_limit() -> ApiError {
    ApiError::new(
        422,
        "IRODORI_TEXT_LIMIT",
        "Irodori 未完整读完台词。请在句号处分成两段，未保存截断音频",
    )
}
fn rejected_reference() -> ApiError {
    ApiError::new(
        409,
        "IRODORI_REFERENCE_INVALID",
        "Irodori 无法载入参考 WAV，请检查声线设置",
    )
}
