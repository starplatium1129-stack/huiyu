use super::super::{Engine, Inner, Plan, PrewarmIntent, adapters, protocol_error};
use super::leases::{WeightIdentity, file_mtime_ns, identify_loras, resolve_resources};
use super::payload::{effective_conditioning_prompt, image_payload};
use super::moss_memory::{MossMemory, moss_activation_reserve};
use super::server::{
    GIB, PendingHandoff, ReusePolicy, SdCppServer, ServerIdentity, WeightPlacement,
    accepted_job_path, anima_activation_reserve, anima_minimum_vram, cancel_server_job,
    cuda_free_bytes, cuda_vram_bytes, job_poll_path,
    should_use_anima_int8, spawn_server,
};
use crate::error::{ApiError, Result};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

fn hash_u64(tag: &[u8], parts: &[&[u8]]) -> u64 {
    let mut hasher = Sha256::new();
    hasher.update(tag);
    for part in parts {
        hasher.update(b"\0");
        hasher.update(part);
    }
    let digest = hasher.finalize();
    u64::from_le_bytes(digest[..8].try_into().expect("sha256 has >= 8 bytes"))
}

fn lora_signature(loras: &[Value]) -> u64 {
    let mut hasher = Sha256::new();
    hasher.update(b"lora-sig");
    for lora in loras {
        if let Ok(bytes) = serde_json::to_vec(lora) {
            hasher.update(b"\0");
            hasher.update(&bytes);
        }
    }
    let digest = hasher.finalize();
    u64::from_le_bytes(digest[..8].try_into().expect("sha256 has >= 8 bytes"))
}

fn split_prompt_segments(prompt: &str) -> Vec<String> {
    prompt
        .split(|c: char| matches!(c, ',' | '，' | '\n' | ';' | '；'))
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .map(|segment| segment.to_ascii_lowercase())
        .collect()
}

/// Exact conditioning key indexed by model, LoRA stack, character recipe, and prompt fragments.
/// Independent of image width/height/seed/steps and numeric CFG scale (only tracks whether CFG > 1.0
/// evaluates a negative branch) to mirror sd.cpp's exact size-agnostic ConditioningCache.
#[derive(Clone, Debug)]
pub(super) struct ConditioningLookup {
    positive_fp: u64,
    negative_fp: Option<u64>,
    character_recipe_fp: Option<u64>,
    segments: HashSet<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct ConditioningCacheProbe {
    pub(super) positive_hit: bool,
    pub(super) negative_hit: bool,
    pub(super) exact_hit: bool,
    pub(super) character_recipe_hit: bool,
    pub(super) shared_segment_ratio: f64,
}

#[derive(Clone, Debug)]
struct CachedPromptMeta {
    character_recipe_fp: Option<u64>,
    segments: HashSet<u64>,
}

/// Exact LRU index mirroring sd.cpp's ConditioningCache slots (positive and negative stored separately),
/// augmented with character-recipe and prompt-fragment indexing for diagnostics and prewarm admission.
#[derive(Clone, Debug)]
pub(super) struct ConditioningCacheIndex {
    capacity: usize,
    lru: VecDeque<u64>,
    meta: HashMap<u64, CachedPromptMeta>,
}

impl ConditioningLookup {
    pub(super) fn new(
        model_id: &str,
        character_recipe: Option<&str>,
        prompt: &str,
        negative: &str,
        uses_negative: bool,
        loras: &[Value],
    ) -> Self {
        let lora_sig = lora_signature(loras).to_le_bytes();
        let positive_fp = hash_u64(b"cond-pos", &[model_id.as_bytes(), &lora_sig, prompt.as_bytes()]);
        let negative_fp = uses_negative.then(|| {
            hash_u64(b"cond-neg", &[model_id.as_bytes(), &lora_sig, negative.as_bytes()])
        });
        let raw_segments = split_prompt_segments(prompt);
        let character_recipe_fp = character_recipe
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|recipe| {
                let norm = recipe.to_ascii_lowercase();
                hash_u64(b"cond-char", &[model_id.as_bytes(), &lora_sig, norm.as_bytes()])
            })
            .or_else(|| {
                (raw_segments.len() >= 2).then(|| {
                    let prefix = format!("{},{}", raw_segments[0], raw_segments[1]);
                    hash_u64(b"cond-char-prefix", &[model_id.as_bytes(), &lora_sig, prefix.as_bytes()])
                })
            });
        let segments = raw_segments
            .into_iter()
            .map(|seg| hash_u64(b"cond-seg", &[model_id.as_bytes(), &lora_sig, seg.as_bytes()]))
            .collect();
        Self {
            positive_fp,
            negative_fp,
            character_recipe_fp,
            segments,
        }
    }

    pub(super) fn from_request(
        model_id: &str,
        spec: &Value,
        input: &Value,
        cfg: f64,
        loras: &[Value],
    ) -> Self {
        let raw_prompt = input["prompt"].as_str().unwrap_or("");
        let effective_prompt = effective_conditioning_prompt(spec, raw_prompt)
            .unwrap_or_else(|_| raw_prompt.to_owned());
        let negative = input["negativePrompt"]
            .as_str()
            .or_else(|| input["negative"].as_str())
            .unwrap_or("");
        let character_recipe = input["characterRecipe"]
            .as_str()
            .or_else(|| input["characterId"].as_str());
        Self::new(model_id, character_recipe, &effective_prompt, negative, cfg > 1.0, loras)
    }
}

impl ConditioningCacheIndex {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            lru: VecDeque::with_capacity(capacity),
            meta: HashMap::new(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.lru.clear();
        self.meta.clear();
    }

    fn touch(&mut self, fp: u64) {
        if self.capacity == 0 {
            return;
        }
        if let Some(pos) = self.lru.iter().position(|&item| item == fp) {
            self.lru.remove(pos);
        }
        self.lru.push_back(fp);
        while self.lru.len() > self.capacity {
            if let Some(evicted) = self.lru.pop_front() {
                self.meta.remove(&evicted);
            }
        }
    }

    pub(super) fn probe(&self, lookup: &ConditioningLookup) -> ConditioningCacheProbe {
        let positive_hit = self.lru.contains(&lookup.positive_fp);
        let negative_hit = lookup.negative_fp.is_none_or(|fp| self.lru.contains(&fp));
        let exact_hit = positive_hit && negative_hit;
        let character_recipe_hit = lookup.character_recipe_fp.is_some_and(|char_fp| {
            self.meta
                .values()
                .any(|entry| entry.character_recipe_fp == Some(char_fp))
        });
        let shared_segment_ratio = if lookup.segments.is_empty() {
            if positive_hit { 1.0 } else { 0.0 }
        } else {
            let best = self
                .meta
                .values()
                .map(|entry| lookup.segments.intersection(&entry.segments).count())
                .max()
                .unwrap_or(0);
            ((best as f64 / lookup.segments.len() as f64) * 1000.0).round() / 1000.0
        };
        ConditioningCacheProbe {
            positive_hit,
            negative_hit,
            exact_hit,
            character_recipe_hit,
            shared_segment_ratio,
        }
    }

    pub(super) fn record(&mut self, lookup: &ConditioningLookup) {
        if self.capacity == 0 {
            return;
        }
        self.touch(lookup.positive_fp);
        self.meta.insert(
            lookup.positive_fp,
            CachedPromptMeta {
                character_recipe_fp: lookup.character_recipe_fp,
                segments: lookup.segments.clone(),
            },
        );
        if let Some(neg_fp) = lookup.negative_fp {
            self.touch(neg_fp);
        }
    }
}

/// Extra free-VRAM cushion required on top of activation reserve before
/// executing a speculative read-only conditioning pass on a resident model.
const RECIPE_WARM_FREE_CUSHION: u64 = GIB;

/// Free-VRAM incremental threshold (before adding activation reserve) required to
/// prewarm resident Anima weights alongside co-resident services such as GPT-SoVITS.
/// Total GPU capacity is still gated separately by `anima_minimum_vram`.
fn anima_prewarm_free_vram(model_id: &str, diffusion_bytes: u64, int8_fused: bool) -> u64 {
    let large = model_id.contains("2.9b") || diffusion_bytes > 5_000_000_000;
    let free_gib = match (int8_fused, large) {
        (true, true) => 8,
        (true, false) => 6,
        (false, true) => 10,
        (false, false) => 8,
    };
    free_gib * GIB
}

// The old context still holds VRAM during selection. First reject budgets
// impossible on this device, then check the actual free bytes after handoff.
#[derive(Clone, Copy)]
enum WarmBudget {
    Anima {
        min_total: u64,
        min_free: u64,
        total: Option<u64>,
    },
    Moss { preferred: WeightPlacement, total: Option<u64>, reserve: u64 },
}

impl WarmBudget {
    fn fit(self, budget: u64, free: u64) -> Option<u64> {
        match self {
            Self::Anima { min_total, min_free, total } => {
                (total.is_none_or(|bytes| bytes >= min_total) && free >= min_free).then_some(budget)
            }
            Self::Moss { preferred, total, reserve } => {
                // Use the same staged cap as a foreground job. Never prewarm
                // disk/compact mode, or downgrade a requested resident model.
                if !matches!(preferred, WeightPlacement::MossStaged | WeightPlacement::MossResident) {
                    return None;
                }
                let fitted = MossMemory::fit(preferred, budget, total, Some(free), reserve);
                (fitted.placement == preferred).then_some(fitted.budget_gib)
            }
        }
    }
}

// Resolve and pin every input before deriving a cache, without taking the
// GPU permit, retiring a resident worker, or loading a CUDA context. The
// actual launch resolves the current paths and checks all leases again.
#[cfg(windows)]
pub(in super::super) async fn prepare_anima_weights(plan: &Plan, cancel: &CancellationToken) -> Result<bool> {
    let model = plan.input["modelId"].as_str().ok_or_else(protocol_error)?.to_owned();
    let spec = adapters::model(&model).ok_or_else(protocol_error)?;
    if spec["family"] != "anima" || plan.settings.memory_policy == "offload" {
        return Ok(true);
    }
    let models = plan.settings.models_root.clone();
    let dir = plan.model_dir.clone();
    let has_loras = !plan.loras.is_empty();
    let token = cancel.clone();
    tokio::task::spawn_blocking(move || {
        let (runner, installed, components) = resolve_resources(&models, &dir, &model, None)?;
        if !should_use_anima_int8(spec, &installed.backend, has_loras) {
            return Ok(true);
        }
        let (leases, ()) = super::server::verify_inputs(&runner, &installed, &components, &token, || ())?;
        Ok(super::server::prepare_anima_pack(&components, &leases, &token).is_some())
    }).await.map_err(|_| ApiError::new(503, "PREWARM_UNAVAILABLE", "预热模型准备未完成"))?
}

pub(in super::super) async fn prewarm_sd_cpp(
    inner: &Arc<Inner>, plan: &Plan, has_idle_model: bool, intent: PrewarmIntent,
    cancel: &CancellationToken, foreground: &AtomicBool,
) -> Result<Value> {
    let model_id = plan.input["modelId"].as_str().ok_or_else(protocol_error)?;
    let spec = adapters::model(model_id)
        .filter(|spec| matches!(spec["family"].as_str(), Some("anima" | "moss-image")) && adapters::is_sd_cpp(spec))
        .ok_or_else(protocol_error)?;
    let moss = spec["family"] == "moss-image";
    let recipe_conditioning = intent == PrewarmIntent::RecipeConditioning;
    if (!moss && plan.settings.memory_policy == "offload") || cancel.is_cancelled() {
        return Ok(json!({"state":"skipped","reason":"policy_or_cancelled"}));
    }
    let warm_prompt = if recipe_conditioning {
        plan.input["prompt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("simple shapes")
    } else {
        "simple shapes"
    };
    let warm_negative = if recipe_conditioning {
        plan.input["negative"]
            .as_str()
            .or_else(|| plan.input["negativePrompt"].as_str())
            .unwrap_or("")
            .trim()
    } else {
        ""
    };
    let default_cfg = if moss {
        spec["cfg"].as_f64().unwrap_or(1.0)
    } else {
        spec["defaults"]["cfg"].as_f64().filter(|v| *v > 1.0).unwrap_or(4.5)
    };
    let prime_cfg = if recipe_conditioning {
        plan.input["cfg"]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 20.0)
            .unwrap_or(default_cfg)
    } else if moss {
        1.0
    } else {
        default_cfg
    };
    let recipe_lookup = recipe_conditioning.then(|| {
        let effective_prompt = effective_conditioning_prompt(spec, warm_prompt)
            .unwrap_or_else(|_| warm_prompt.to_owned());
        let character_recipe = plan.input["characterRecipe"]
            .as_str()
            .or_else(|| plan.input["characterId"].as_str());
        ConditioningLookup::new(
            model_id,
            character_recipe,
            &effective_prompt,
            warm_negative,
            prime_cfg > 1.0,
            &plan.loras,
        )
    });
    let settings = plan.settings.clone();
    let model_dir = plan.model_dir.clone();
    let model = model_id.to_owned();
    let loras = plan.loras.clone();
    let reserve = if moss { moss_activation_reserve(&plan.input) } else { anima_activation_reserve(&plan.input) };
    let budget = spec["vramBudgetGiB"].as_u64().unwrap_or(8);
    let token = cancel.clone();
    let resolve = tokio::task::spawn_blocking(move || -> Result<_> {
        let (runner, installed, components) = resolve_resources(&settings.models_root, &model_dir, &model, None)?;
        let Some(available) = cuda_free_bytes(&installed.backend) else { return Ok(None); };
        let diffusion_bytes = components.get("diffusion-model")
            .and_then(|(path, _)| path.metadata().ok()).map_or(0, |meta| meta.len());
        let int8_fused = should_use_anima_int8(spec, &installed.backend, !loras.is_empty());
        let total = cuda_vram_bytes(&installed.backend);
        let (placement, warm_budget) = if moss {
            let placement = WeightPlacement::moss(&installed.backend, &settings.adapter_memory_policy, Some(diffusion_bytes), total);
            (placement, WarmBudget::Moss { preferred: placement, total, reserve })
        } else {
            let min_total = anima_minimum_vram(&model, diffusion_bytes, int8_fused);
            let min_free = anima_prewarm_free_vram(&model, diffusion_bytes, int8_fused).saturating_add(reserve);
            (WeightPlacement::AnimaResident, WarmBudget::Anima { min_total, min_free, total })
        };
        let free = if has_idle_model { total.unwrap_or(0) } else { available };
        let Some(budget_gib) = warm_budget.fit(budget, free) else { return Ok(None); };
        let weights = components.values().map(|(path, sha)| Ok(WeightIdentity {
            path: path.clone(), sha256: sha.clone(), mtime_ns: file_mtime_ns(path)?,
        })).collect::<Result<Vec<_>>>()?;
        let identity = ServerIdentity {
            runner: runner.clone(), backend: installed.backend.clone(), model_id: model, weights,
            budget_gib, placement,
            int8_fused, has_loras: !loras.is_empty(), anima_loras: identify_loras(&settings.loras_root, &loras, &token)?,
            text_encoder_cpu: false,
        };
        Ok(Some((runner, installed, components, identity, warm_budget)))
    });
    let resolved = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(json!({"state":"skipped"})),
        result = resolve => result.map_err(|_| ApiError::new(503, "PREWARM_UNAVAILABLE", "预热模型准备未完成"))??,
    };
    let Some((runner, installed, components, mut identity, warm_budget)) = resolved else { return Ok(json!({"state":"skipped"})); };
    let idle_seconds = identity.placement.moss_ttl_secs().unwrap_or(300);
    let side = 512;
    let mut payload = image_payload(&json!({"input":{
        "prompt": warm_prompt, "negativePrompt": warm_negative, "seed": 1,
        "width": side, "height": side, "steps": 1, "cfg": prime_cfg, "sampler": "euler", "scheduler": "simple"
    }}), spec, Vec::new(), &plan.loras, identity.placement == WeightPlacement::AnimaResident)?;
    payload.as_object_mut().expect("image payload").remove("preview");
    payload.as_object_mut().expect("image payload").remove("preview_interval");

    if has_idle_model {
        if cancel.is_cancelled() { return Ok(json!({"state":"skipped","reason":"cancelled"})); }
        let reuse = match warm_budget {
            WarmBudget::Anima { .. } => ReusePolicy::Anima(reserve),
            WarmBudget::Moss { total, .. } => ReusePolicy::Moss { reserve, total },
        };
        if let Some(mut server) = inner.native.take_sd_cpp(&identity, reuse).await? {
            let ttl = if server.completed > 0 { 600 } else { idle_seconds };
            if let Some(lookup) = recipe_lookup.as_ref() {
                if server.probe_conditioning(lookup).exact_hit {
                    Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
                    return Ok(json!({"state":"ready","recipeCached":true}));
                }
                let free_ok = cuda_free_bytes(&identity.backend)
                    .is_some_and(|free| free >= reserve.saturating_add(RECIPE_WARM_FREE_CUSHION));
                if !free_ok || cancel.is_cancelled() || foreground.load(Ordering::Acquire) {
                    Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
                    return Ok(json!({"state":"skipped","reason":"vram_watermark"}));
                }
                let started = Instant::now();
                let primed = prime(&mut server, &payload, cancel).await;
                let warm_ms = started.elapsed().as_millis() as u64;
                if !primed || cancel.is_cancelled() {
                    #[cfg(windows)]
                    let keep_resident = server.worker.as_ref().is_some_and(|w| w.clean_cancel);
                    #[cfg(not(windows))]
                    let keep_resident = false;
                    if keep_resident {
                        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
                    } else {
                        server.stop().await?;
                    }
                    return Ok(json!({"state":"skipped","reason":"preempted"}));
                }
                server.record_conditioning(lookup);
                server.last_image_at = Some(Instant::now());
                Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
                return Ok(json!({"state":"ready","recipeWarm":true,"warmMs":warm_ms}));
            }
            Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
            return Ok(json!({"state":"ready"}));
        }
        // UltraSharp can share the previous Anima context. Release its idle
        // weights before measuring how much room the replacement has.
        if super::upscaler_resident() {
            super::release_upscaler().await;
        }
        inner.native.gpu_owned.store(false, Ordering::SeqCst);
        let Some(fitted) = cuda_free_bytes(&identity.backend).and_then(|free| warm_budget.fit(budget, free)) else {
            return Ok(json!({"state":"skipped","reason":"vram_watermark"}));
        };
        identity.budget_gib = fitted;
    }
    if cancel.is_cancelled() { return Ok(json!({"state":"skipped","reason":"cancelled"})); }
    // The pinned server initializes its inference graph on the first request.
    // A single small in-memory pass loads the same model and adapters, with no job or result published by Huiyu.
    // Warm Anima with cfg > 1.0 so batched-CFG (batch=2) CUDA workspaces are allocated upfront.
    let started = Instant::now();
    let mut server = spawn_server(&inner.native, None, runner, &installed, &components, identity,
        false, false, None, cancel, spec["modelArgs"].as_str(), &plan.settings.loras_root, &plan.loras,
        &inner.config.runtime_root).await?;
    if server.uses_worker()
        && foreground.load(Ordering::Acquire)
        && !cancel.is_cancelled()
    {
        // The actual job is already queued. Reuse the configured process and
        // pinned assets, but let its own request load the model and run the graph.
        // No synthetic generation is sent, and the warmed-model flag stays off.
        server.pending_handoff = Some(match warm_budget {
            WarmBudget::Anima { min_total, .. } => PendingHandoff::Anima { minimum: min_total },
            WarmBudget::Moss { .. } => PendingHandoff::Moss,
        });
        inner.native.gpu_owned.store(true, Ordering::SeqCst);
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(15)).await;
        return Ok(json!({"state":"handoff"}));
    }
    let primed = prime(&mut server, &payload, cancel).await;
    let warm_ms = started.elapsed().as_millis() as u64;
    if !primed || cancel.is_cancelled() {
        server.stop().await?;
        return Ok(json!({"state":"skipped","reason":"preempted"}));
    }
    if let Some(lookup) = recipe_lookup.as_ref() {
        server.record_conditioning(lookup);
    }
    server.last_image_at = Some(Instant::now());
    server.prewarmed = true;
    server.model_loaded = true;
    inner.native.gpu_owned.store(true, Ordering::SeqCst);
    Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(idle_seconds)).await;
    Ok(json!({"state":"ready","recipeWarm":recipe_lookup.is_some(),"warmMs":warm_ms}))
}

async fn prime(server: &mut SdCppServer, payload: &Value, cancel: &CancellationToken) -> bool {
    #[cfg(windows)]
    if let Some(worker) = server.worker.as_mut() {
        return worker.generate_discard(payload, cancel).await.is_ok();
    }
    let accepted = tokio::select! {
        biased;
        _ = cancel.cancelled() => return false,
        response = server.request_json(reqwest::Method::POST, "/sdcpp/v1/img_gen", Some(payload), Duration::from_secs(4)) => response,
    };
    let Ok(accepted) = accepted else { return false; };
    let Ok(path) = accepted_job_path(&accepted) else { return false; };
    let poll = job_poll_path(&path, "result=status", None);
    let observe = async {
        loop {
            let Ok(state) = server.request_json(reqwest::Method::GET, &poll, None, Duration::from_secs(4)).await else { return false; };
            match state["status"].as_str() {
                Some("completed") => return true,
                Some("failed" | "cancelled") => return false,
                _ => tokio::time::sleep(Duration::from_millis(150)).await,
            }
        }
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => { cancel_server_job(server, &path).await; false },
        result = observe => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prewarm_preserves_the_preferred_placement_and_activation_headroom() {
        let moss = |preferred, reserve| WarmBudget::Moss { preferred, total: Some(16 * GIB), reserve };
        let staged = moss(WeightPlacement::MossStaged, GIB);
        assert_eq!(staged.fit(8, 13 * GIB), Some(12));
        assert_eq!(staged.fit(8, 13 * GIB - 1), Some(11));
        assert_eq!(staged.fit(8, 9 * GIB - 1), None);
        assert_eq!(moss(WeightPlacement::MossStaged, 2 * GIB).fit(8, 13 * GIB), Some(11));
        assert_eq!(moss(WeightPlacement::MossResident, GIB).fit(8, 14 * GIB), None);
        assert_eq!(moss(WeightPlacement::MossResident, GIB).fit(8, 15 * GIB), Some(8));
        assert_eq!(moss(WeightPlacement::Disk, GIB).fit(8, 16 * GIB), None);

        // 16 GiB GPU with co-resident voice (~5.6 GiB used -> ~10.4 GiB free): Anima 1.6 W8A8 fits.
        let anima_16 = WarmBudget::Anima {
            min_total: anima_minimum_vram("anima-miaomiao-v1.6-sdcpp", 4 * GIB, true),
            min_free: anima_prewarm_free_vram("anima-miaomiao-v1.6-sdcpp", 4 * GIB, true) + GIB,
            total: Some(16 * GIB),
        };
        assert_eq!(anima_16.fit(8, 10 * GIB), Some(8));
        assert_eq!(anima_16.fit(8, 7 * GIB), Some(8));
        assert_eq!(anima_16.fit(8, 7 * GIB - 1), None);

        // 8 GiB GPU must stay blocked by min_total even if mostly free.
        let anima_8g = WarmBudget::Anima {
            min_total: anima_minimum_vram("anima-miaomiao-v1.6-sdcpp", 4 * GIB, true),
            min_free: anima_prewarm_free_vram("anima-miaomiao-v1.6-sdcpp", 4 * GIB, true) + GIB,
            total: Some(8 * GIB),
        };
        assert_eq!(anima_8g.fit(8, 7 * GIB + 512 * 1024 * 1024), None);

        // 2.9B / BF16 models keep stricter free-VRAM gates.
        assert_eq!(anima_prewarm_free_vram("anima-miaomiao-2.9b-beta1.1-sdcpp", 6 * GIB, true), 8 * GIB);
        assert_eq!(anima_prewarm_free_vram("anima-miaomiao-v1.6-sdcpp", 4 * GIB, false), 8 * GIB);
        assert_eq!(anima_prewarm_free_vram("anima-miaomiao-2.9b-beta1.1-sdcpp", 6 * GIB, false), 10 * GIB);
    }

    #[test]
    fn conditioning_index_tracks_exact_pos_neg_character_and_segments() {
        let mut cache = ConditioningCacheIndex::new(32);
        let loras = vec![json!({"path": "style.safetensors", "strength": 0.8})];
        let base = ConditioningLookup::new(
            "anima-miaomiao-v1.6-sdcpp",
            Some("char-alice"),
            "1girl, silver hair, red eyes, sunlit classroom",
            "lowres, bad anatomy",
            true,
            &loras,
        );
        assert!(!cache.probe(&base).exact_hit);
        cache.record(&base);

        // Same model/LoRA/prompt/negative hits even when numeric cfg or resolution changes.
        let same_exact = ConditioningLookup::new(
            "anima-miaomiao-v1.6-sdcpp",
            Some("char-alice"),
            "1girl, silver hair, red eyes, sunlit classroom",
            "lowres, bad anatomy",
            true,
            &loras,
        );
        let hit = cache.probe(&same_exact);
        assert!(hit.exact_hit && hit.positive_hit && hit.negative_hit && hit.character_recipe_hit);
        assert_eq!(hit.shared_segment_ratio, 1.0);

        // Same character + negative prompt, changed scene fragment: negative hits, exact misses.
        let edited_scene = ConditioningLookup::new(
            "anima-miaomiao-v1.6-sdcpp",
            Some("char-alice"),
            "1girl, silver hair, red eyes, rainy rooftop",
            "lowres, bad anatomy",
            true,
            &loras,
        );
        let partial = cache.probe(&edited_scene);
        assert!(!partial.exact_hit);
        assert!(!partial.positive_hit);
        assert!(partial.negative_hit);
        assert!(partial.character_recipe_hit);
        assert_eq!(partial.shared_segment_ratio, 0.75);

        // Different model must never match.
        let other_model = ConditioningLookup::new(
            "moss-miaomiao-base-v1.1-sdcpp",
            Some("char-alice"),
            "1girl, silver hair, red eyes, sunlit classroom",
            "lowres, bad anatomy",
            true,
            &loras,
        );
        let miss = cache.probe(&other_model);
        assert!(!miss.positive_hit && !miss.negative_hit && !miss.character_recipe_hit);
        assert_eq!(miss.shared_segment_ratio, 0.0);
    }
}
