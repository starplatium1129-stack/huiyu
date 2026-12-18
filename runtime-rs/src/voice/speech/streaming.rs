use super::super::config::Engine;
use super::super::queue::speech_timeout;
use super::{AUDIO_LIMIT, AudioCache, CachedAudio, Speech, Validated, wave};
use crate::error::{ApiError, Result};
use axum::{
    body::{Body, Bytes},
    http::HeaderValue,
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tokio::time::Instant as Deadline;
use tokio_util::sync::CancellationToken;

impl Speech {
    // Both callers finish/validate the WAV before freezing it into immutable Bytes.
    pub(super) fn remember_into(
        store: &Mutex<AudioCache>,
        key: String,
        audio: CachedAudio,
        cancel: &CancellationToken,
        deadline: Deadline,
    ) {
        if audio.bytes.len() > AUDIO_LIMIT {
            return;
        }
        let mut cache = store.lock().unwrap();
        // close() clears under this same lock after cancellation. A late EOF
        // cannot repopulate the cache after shutdown has already cleared it.
        if cancel.is_cancelled() || deadline <= Deadline::now() {
            return;
        }
        if let Some(index) = cache.entries.iter().position(|(id, _)| id == &key) {
            cache.bytes -= cache.entries.remove(index).unwrap().1.bytes.len();
        }
        cache.bytes += audio.bytes.len();
        cache.entries.push_back((key, audio));
        while cache.entries.len() > 60 || cache.bytes > AUDIO_LIMIT {
            if let Some((_, old)) = cache.entries.pop_front() {
                cache.bytes -= old.bytes.len();
            }
        }
    }

    pub async fn stream_pcm(
        self: &Arc<Self>,
        mut value: Validated,
        deadline: Deadline,
    ) -> Result<Response> {
        // Reject stale client capability flags before cache lookup so their
        // pre-playback fallback also uses the complete-audio route.
        if !value.settings.engine.supports_pcm_streaming() {
            return Err(ApiError::new(
                409,
                "TTS_STREAM_UNAVAILABLE",
                "当前语音引擎使用完整音频播放",
            ));
        }
        // Native token streaming and full-quality WAV can produce different
        // waveforms. A chat preview must not replace a studio/CLI export.
        let mut key = self.cache_key(&value);
        if value.settings.engine == Engine::GptSoVitsNative {
            key.insert_str(0, "pcm:");
        }
        if let Some((audio, hit_kind)) = self.take_or_join_speculative(&key, deadline).await
            && let Some(mut response) = Self::build_cached_response(audio, true)
        {
            response
                .headers_mut()
                .insert("x-tts-speculative", HeaderValue::from_static(hit_kind));
            return Ok(response);
        }
        if let Some(mut response) = self.cached_response(&key, true) {
            response
                .headers_mut()
                .insert("x-tts-speculative", HeaderValue::from_static("miss"));
            return Ok(response);
        }
        let started = std::time::Instant::now();
        let mut response = match value.settings.engine {
            Engine::VoxCpm2 => {
                if !self.voxcpm.native_available() {
                    return Err(ApiError::new(
                        503,
                        "TTS_UNAVAILABLE",
                        "缺少原生 VoxCPM2 执行器或模型文件，请前往「控制室 → 语音与朗读」准备原生组件",
                    ));
                }
                self.stream_voxcpm_native_pcm(&value, key, deadline).await?
            }
            Engine::GptSoVits => {
                // Mode 3 enables token-level fixed-length chunking (~420ms TTFB vs ~1.8s full WAV).
                value.payload["streaming_mode"] = 3.into();
                value.payload["media_type"] = "raw".into();
                self.stream_inner(value, key, true, deadline).await?
            }
            Engine::GptSoVitsNative => self.stream_native_pcm(value, key, deadline).await?,
            Engine::IrodoriTts => {
                let permit = self.queue.enter(self.queue.reserve()?, &self.cancel, deadline, speech_timeout).await?;
                self.check_dispatch(&value)?;
                let wait = permit.wait_ms;
                let stream = self.irodori.start_stream(&value, permit, deadline).await?;
                self.record_active(&value);
                self.wrap_native_pcm_stream(stream, wait, key, deadline)
            }
            _ => {
                return Err(ApiError::new(
                    409,
                    "TTS_STREAM_UNAVAILABLE",
                    "当前语音引擎未提供 PCM 分片",
                ))
            }
        };
        if let Some(coord) = self.speculative_coordinator().as_ref() {
            let queue_wait = response
                .headers()
                .get("x-voice-queue-wait")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            coord.record_miss(crate::speculative::SpeculativeLane::Voice);
            coord.record_voice_latency(started.elapsed().as_millis() as u64, queue_wait, "miss");
        }
        response
            .headers_mut()
            .insert("x-tts-speculative", HeaderValue::from_static("miss"));
        Ok(response)
    }

    async fn stream_voxcpm_native_pcm(
        self: &Arc<Self>,
        value: &Validated,
        cache_key: String,
        deadline: Deadline,
    ) -> Result<Response> {
        let permit = self
            .queue
            .enter(
                self.queue.reserve()?,
                &self.cancel,
                deadline,
                speech_timeout,
            )
            .await?;
        self.check_dispatch(value)?;
        if let Some(mut response) = self.cached_response(&cache_key, true) {
            response.headers_mut().insert(
                "x-voice-queue-wait",
                permit.wait_ms.to_string().parse().unwrap(),
            );
            response
                .headers_mut()
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            return Ok(response);
        }
        let wait = permit.wait_ms;
        self.native.retire(permit.serial.clone()).await?;
        self.check_dispatch(value)?;
        let native_stream = self
            .voxcpm
            .start_native_stream(value, permit, deadline)
            .await?;
        self.record_active(value);
        Ok(self.wrap_native_pcm_stream(native_stream, wait, cache_key, deadline))
    }

    async fn stream_native_pcm(
        self: &Arc<Self>,
        value: Validated,
        cache_key: String,
        deadline: Deadline,
    ) -> Result<Response> {
        let permit = self
            .queue
            .enter(
                self.queue.reserve()?,
                &self.cancel,
                deadline,
                speech_timeout,
            )
            .await?;
        self.check_dispatch(&value)?;
        if let Some(mut response) = self.cached_response(&cache_key, true) {
            response.headers_mut().insert(
                "x-voice-queue-wait",
                permit.wait_ms.to_string().parse().unwrap(),
            );
            response
                .headers_mut()
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            return Ok(response);
        }
        let wait = permit.wait_ms;
        self.voxcpm.retire().await?;
        self.check_dispatch(&value)?;
        let native_stream = self.native.start_stream(&value, permit, deadline).await?;
        self.record_active(&value);
        Ok(self.wrap_native_pcm_stream(native_stream, wait, cache_key, deadline))
    }

    fn wrap_native_pcm_stream(
        &self,
        native_stream: super::super::native::NativePcmStream,
        wait: u128,
        cache_key: String,
        deadline: Deadline,
    ) -> Response {
        let sample_rate = native_stream.sample_rate;
        let first_chunk = native_stream.first_chunk;
        let mut rest = native_stream.rest;
        let native_complete = native_stream.complete;
        let cancel = native_stream.cancel;
        let body_cancel = cancel.clone().drop_guard();
        let (send, receive) = tokio::sync::mpsc::channel(8);
        let complete = Arc::new(AtomicBool::new(false));
        let producer_complete = complete.clone();
        let cache = self.cache.clone();
        tokio::spawn(async move {
            let mut captured = super::super::payload::pcm_wave_header(sample_rate);
            captured.extend_from_slice(&first_chunk);
            if send.send(Ok(first_chunk)).await.is_err() {
                cancel.cancel();
                return;
            }
            loop {
                let chunk = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep_until(deadline) => {
                        let _ = send.try_send(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Audio response timed out",
                        )));
                        break;
                    }
                    chunk = rest.recv() => chunk,
                };
                let Some(chunk) = chunk else {
                    if !native_complete.load(Ordering::Acquire) || Deadline::now() >= deadline {
                        break;
                    }
                    if let Some((data, pcm_rate)) = wave::finish(&mut captured)
                        && !send.is_closed()
                    {
                        Self::remember_into(
                            &cache,
                            cache_key,
                            CachedAudio {
                                bytes: Bytes::from(captured.into_boxed_slice()),
                                content_type: "audio/wav".into(),
                                pcm: pcm_rate.map(|rate| (data, rate)),
                            },
                            &cancel,
                            deadline,
                        );
                    }
                    producer_complete.store(true, Ordering::Release);
                    break;
                };
                let failed = chunk.is_err();
                if let Ok(bytes) = &chunk {
                    if captured.len().saturating_add(bytes.len()) > AUDIO_LIMIT {
                        break;
                    }
                    captured.extend_from_slice(bytes);
                }
                let sent = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => false,
                    _ = tokio::time::sleep_until(deadline) => false,
                    res = send.send(chunk) => res.is_ok(),
                };
                if failed || !sent {
                    cancel.cancel();
                    break;
                }
            }
        });
        let stream = futures_util::stream::unfold(
            (receive, body_cancel, complete, false),
            |(mut receive, cancel, complete, ended)| async move {
                if let Some(chunk) = receive.recv().await {
                    Some((chunk, (receive, cancel, complete, ended)))
                } else if !ended && !complete.load(Ordering::Acquire) {
                    Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "Audio stream was interrupted",
                        )),
                        (receive, cancel, complete, true),
                    ))
                } else {
                    None
                }
            },
        );
        let mut response = Body::from_stream(stream).into_response();
        response
            .headers_mut()
            .insert("content-type", HeaderValue::from_static("audio/pcm"));
        response.headers_mut().insert(
            "x-audio-sample-rate",
            sample_rate.to_string().parse().unwrap(),
        );
        response
            .headers_mut()
            .insert("x-audio-channels", HeaderValue::from_static("1"));
        response
            .headers_mut()
            .insert("x-audio-format", HeaderValue::from_static("pcm_s16le"));
        response
            .headers_mut()
            .insert("x-voice-queue-wait", wait.to_string().parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        response
    }
    pub(super) async fn stream_inner(
        &self,
        value: Validated,
        cache_key: String,
        raw_pcm: bool,
        deadline: Deadline,
    ) -> Result<Response> {
        let permit = self
            .queue
            .enter(
                self.queue.reserve()?,
                &self.cancel,
                deadline,
                speech_timeout,
            )
            .await?;
        self.check_dispatch(&value)?;
        // A queued duplicate can replay audio completed while it waited, before
        // switching voice weights or requesting another synthesis.
        if let Some(mut response) = self.cached_response(&cache_key, raw_pcm) {
            response.headers_mut().insert(
                "x-voice-queue-wait",
                permit.wait_ms.to_string().parse().unwrap(),
            );
            response
                .headers_mut()
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            return Ok(response);
        }
        let (response, permit, deadline) = self.upstream(&value, permit, deadline).await?;
        let mime = response
            .headers()
            .get("content-type")
            .cloned()
            .unwrap_or(HeaderValue::from_static("audio/wav"));
        let pcm_rate: u32 = if raw_pcm {
            if value.settings.engine == Engine::VoxCpm2 {
                if mime.to_str().ok() != Some("audio/pcm")
                    || response
                        .headers()
                        .get("x-audio-sample-rate")
                        .and_then(|h| h.to_str().ok())
                        != Some("48000")
                    || response
                        .headers()
                        .get("x-audio-channels")
                        .and_then(|h| h.to_str().ok())
                        != Some("1")
                    || response
                        .headers()
                        .get("x-audio-format")
                        .and_then(|h| h.to_str().ok())
                        != Some("pcm_s16le")
                {
                    return Err(ApiError::new(
                        502,
                        "TTS_INVALID_AUDIO",
                        "VoxCPM2 未返回 PCM 分片",
                    ));
                }
                48000
            } else {
                // GPT-SoVITS HTTP API returns audio/raw (or audio/pcm) s16le mono at 32000 Hz.
                let ct = mime
                    .to_str()
                    .ok()
                    .and_then(|s| s.split(';').next())
                    .map(str::trim)
                    .unwrap_or("");
                if !matches!(ct, "audio/raw" | "audio/pcm" | "application/octet-stream") {
                    return Err(ApiError::new(
                        502,
                        "TTS_INVALID_AUDIO",
                        "GPT-SoVITS 未返回流式 PCM 分片",
                    ));
                }
                response
                    .headers()
                    .get("x-audio-sample-rate")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|r| (8000..=96000).contains(r))
                    .unwrap_or(32000)
            }
        } else {
            48000
        };
        let wait = permit.wait_ms;
        let cancel = self.cancel.child_token();
        let body_cancel = cancel.clone().drop_guard();
        let (send, receive) = tokio::sync::mpsc::channel(4);
        let complete = Arc::new(AtomicBool::new(false));
        let producer_complete = complete.clone();
        let cache = self.cache.clone();
        let capture_wave = raw_pcm
            || mime.to_str().ok().is_some_and(|value| {
                matches!(
                    value.split(';').next().unwrap_or("").trim(),
                    "audio/wav"
                        | "audio/x-wav"
                        | "audio/wave"
                        | "audio/vnd.wave"
                        | "application/octet-stream"
                )
            });
        // A stalled listener must not keep the GPU queue forever: the bounded
        // producer enforces the same deadline while blocked on downstream flow.
        tokio::spawn(async move {
            let _permit = permit;
            let mut upstream = response.bytes_stream();
            // Reserve the WAV header up front, then keep each PCM sample only once.
            let mut captured = if raw_pcm {
                Some(super::super::payload::pcm_wave_header(pcm_rate))
            } else if capture_wave {
                Some(Vec::new())
            } else {
                None
            };
            loop {
                let chunk = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep_until(deadline) => {
                        let _ = send.try_send(Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Audio response timed out")));
                        break;
                    },
                    chunk = upstream.next() => chunk,
                };
                let Some(chunk) = chunk else {
                    let finished = captured.as_mut().and_then(|bytes| wave::finish(bytes));
                    if Deadline::now() >= deadline {
                        break;
                    }
                    if raw_pcm && finished.is_none() {
                        break;
                    }
                    if let Some((data, pcm_rate)) = finished
                        && !send.is_closed()
                    {
                        // A body drop cancels this child token. The cache lock also
                        // checks it so shutdown cannot be followed by a late refill.
                        Self::remember_into(
                            &cache,
                            cache_key,
                            CachedAudio {
                                bytes: Bytes::from(captured.take().unwrap().into_boxed_slice()),
                                content_type: "audio/wav".into(),
                                pcm: pcm_rate.map(|rate| (data, rate)),
                            },
                            &cancel,
                            deadline,
                        );
                    }
                    if Deadline::now() >= deadline {
                        break;
                    }
                    producer_complete.store(true, Ordering::Release);
                    break;
                };
                let chunk = chunk.map_err(std::io::Error::other);
                let failed = chunk.is_err();
                if let Ok(bytes) = &chunk {
                    if captured
                        .as_ref()
                        .is_some_and(|audio| audio.len().saturating_add(bytes.len()) > AUDIO_LIMIT)
                    {
                        if raw_pcm {
                            break;
                        }
                        // Preserve full-audio forwarding above the cache limit.
                        // Retention stops without growing another unbounded buffer.
                        captured = None;
                    } else if let Some(captured) = &mut captured {
                        captured.extend_from_slice(bytes);
                    }
                }
                let sent = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => false,
                    _ = tokio::time::sleep_until(deadline) => false,
                    result = send.send(chunk) => result.is_ok(),
                };
                if failed || !sent {
                    break;
                }
            }
        });
        let stream = futures_util::stream::unfold(
            (receive, body_cancel, complete, false),
            |(mut receive, cancel, complete, ended)| async move {
                if let Some(chunk) = receive.recv().await {
                    Some((chunk, (receive, cancel, complete, ended)))
                } else if !ended && !complete.load(Ordering::Acquire) {
                    Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "Audio stream was interrupted",
                        )),
                        (receive, cancel, complete, true),
                    ))
                } else {
                    None
                }
            },
        );
        let mut response = Body::from_stream(stream).into_response();
        if raw_pcm {
            response
                .headers_mut()
                .insert("content-type", HeaderValue::from_static("audio/pcm"));
            response.headers_mut().insert(
                "x-audio-sample-rate",
                pcm_rate.to_string().parse().unwrap(),
            );
            response
                .headers_mut()
                .insert("x-audio-channels", HeaderValue::from_static("1"));
            response
                .headers_mut()
                .insert("x-audio-format", HeaderValue::from_static("pcm_s16le"));
        } else {
            response.headers_mut().insert("content-type", mime);
        }
        response
            .headers_mut()
            .insert("x-voice-queue-wait", wait.to_string().parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        Ok(response)
    }
    pub(super) fn cached_response(&self, key: &str, raw_pcm: bool) -> Option<Response> {
        let audio = self.cached_audio(key)?;
        Self::build_cached_response(audio, raw_pcm)
    }
    pub(super) fn build_cached_response(audio: CachedAudio, raw_pcm: bool) -> Option<Response> {
        let mut response = if raw_pcm {
            let (data, rate) = audio.pcm?;
            let mut resp = (
                [
                    ("content-type", "audio/pcm"),
                    ("x-audio-channels", "1"),
                    ("x-audio-format", "pcm_s16le"),
                    ("x-tts-cache", "hit"),
                ],
                audio.bytes.slice(data),
            )
                .into_response();
            resp.headers_mut()
                .insert("x-audio-sample-rate", rate.to_string().parse().unwrap());
            resp
        } else {
            let mut resp = ([("x-tts-cache", "hit")], audio.bytes).into_response();
            if let Ok(ct) = HeaderValue::from_str(&audio.content_type) {
                resp.headers_mut().insert("content-type", ct);
            } else {
                resp.headers_mut()
                    .insert("content-type", HeaderValue::from_static("audio/wav"));
            }
            resp
        };
        response
            .headers_mut()
            .insert("x-voice-queue-wait", HeaderValue::from_static("0"));
        response
            .headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        Some(response)
    }
}
