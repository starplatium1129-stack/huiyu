use super::*;
use axum::response::IntoResponse;

impl Speech {
    pub(super) fn native_status(&self, settings: &Settings) -> Value {
        let voices: serde_json::Map<String, Value> = settings
            .voice_ids()
            .into_iter()
            .map(|id| {
                let ok = settings
                    .profiles
                    .get(&id)
                    .is_some_and(|profile| profile.native_files_present());
                (id, Value::Bool(ok))
            })
            .collect();
        let ready = self.native.ready();
        json!({"online":ready,"available":self.native.files_present(),"engine":settings.engine.label(),
            "engineId":settings.engine.id(),"needsTranslation":true,
            "streamingPcm":settings.engine.supports_pcm_streaming(),"voices":voices,"voiceLabels":settings.voice_labels(),"voiceCatalogMap":settings.voice_catalog_map(),
            "activeVoice":if ready { self.active_voice(settings) } else { String::new() },"queue":self.queue.status()})
    }

    pub(super) fn irodori_status(&self, settings: &Settings) -> Value {
        let irodori = self.irodori.status();
        let ready = irodori["phase"] == "ready";
        let gpu_ready = ready
            && irodori["device"]
                .as_str()
                .is_some_and(|d| !d.is_empty() && !d.eq_ignore_ascii_case("cpu"));
        let voices: serde_json::Map<String, Value> = settings.voice_ids().into_iter().map(|id| {
            let available = settings.irodori_profiles.get(&id).is_some_and(|profile| profile.irodori_reference_present(&settings.voxcpm_ai_root));
            (id, Value::Bool(available))
        }).collect();
        // CPU synthesis can be slower than playback, so default to fully validated WAV
        // on CPU and enable incremental PCM streaming once the Vulkan GPU worker is ready.
        json!({"online":ready,"available":irodori["runnerPresent"] == true && irodori["modelPresent"] == true,
            "engine":settings.engine.label(),"engineId":settings.engine.id(),
            "needsTranslation":true,"streamingPcm":gpu_ready,"irodori":irodori,
            "voices":voices,"voiceLabels":settings.voice_labels(),"voiceCatalogMap":settings.voice_catalog_map(),
            "activeVoice":if ready { self.active_voice(settings) } else { String::new() },"queue":self.queue.status()})
    }

    pub async fn audio(self: &Arc<Self>, value: Validated, deadline: Deadline) -> Result<Response> {
        let use_buffered = matches!(
            value.settings.engine,
            Engine::GptSoVits | Engine::GptSoVitsNative | Engine::OpenAiTts | Engine::VoxCpm2 | Engine::IrodoriTts
        );
        if !use_buffered {
            return self.stream(value, deadline).await;
        }
        let (bytes, content_type, cached, spec) = self.buffered_observed(value, deadline).await?;
        let mut response = (
            [
                ("x-tts-cache", if cached { "hit" } else { "miss" }),
                ("x-tts-speculative", spec),
            ],
            bytes,
        )
            .into_response();
        if let Ok(value) = axum::http::HeaderValue::from_str(&content_type) {
            response.headers_mut().insert("content-type", value);
        }
        Ok(response)
    }
}
