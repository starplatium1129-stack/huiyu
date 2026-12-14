use super::*;

const LIVE_ANIMA_MODEL: &str = "anima-miaomiao-8step-v1.0-sdcpp";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PrewarmIntent {
    Background,
    RecipeConditioning,
    ModelSwitch,
    LivePreview,
}

fn drawing_model(id: &str) -> bool {
    adapters::model(id).is_some_and(|spec| adapters::is_sd_cpp(spec)
        && matches!(spec["family"].as_str(), Some("anima" | "moss-image")))
}

pub(super) struct Flight {
    model: Value,
    loras: Vec<Value>,
    recipe_key: Option<String>,
    intent: PrewarmIntent,
    token: CancellationToken,
    files_ready: CancellationToken,
    foreground: Arc<AtomicBool>,
}

impl Flight {
    fn can_replace(&self, active: &Self) -> bool {
        if active.intent == PrewarmIntent::LivePreview {
            return false;
        }
        if self.intent == PrewarmIntent::RecipeConditioning {
            return matches!(active.intent, PrewarmIntent::Background | PrewarmIntent::RecipeConditioning)
                && (self.model != active.model || self.loras != active.loras || self.recipe_key != active.recipe_key)
                && active.model.as_str().is_some_and(drawing_model);
        }
        self.intent != PrewarmIntent::Background
            && (self.model != active.model || self.loras != active.loras || active.intent == PrewarmIntent::RecipeConditioning)
            && active.model.as_str().is_some_and(drawing_model)
    }
}

struct FlightGuard(Arc<Engine>);
impl Drop for FlightGuard {
    fn drop(&mut self) {
        self.0.prewarm.lock().unwrap_or_else(|error| error.into_inner()).take();
    }
}

impl Engine {
    fn idle_for_prewarm(&self) -> bool {
        self.admission.available_permits() == MAX_PENDING && self.queue.is_idle()
    }

    // The GPU slot is held, so an ESRGAN cache alongside an idle drawing model
    // is idle too. A replacement server releases it before loading new weights.
    async fn idle_drawing_model(&self) -> bool {
        !self.manga_line.active_or_resident(|model| model.device == "directml")
            && !self.clipseg.active_or_resident(|model| model.session.device == "directml")
            && matches!(self.worker.lock().await.as_ref(),
                Some(worker::Resident::SdCpp(server)) if server.model_loaded && drawing_model(&server.model))
    }

    pub(super) fn cancel_prewarm(&self) -> bool {
        let flight = self.prewarm.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(flight) = flight.as_ref() { flight.token.cancel(); }
        flight.is_some()
    }

    pub(super) async fn align_prewarm(&self, plan: &Plan, cancel: &CancellationToken) -> Result<()> {
        let (ready, stop) = {
            let current = self.prewarm.lock().unwrap_or_else(|error| error.into_inner());
            let Some(flight) = current.as_ref() else { return Ok(()) };
            if flight.intent == PrewarmIntent::RecipeConditioning {
                // Speculative conditioning prewarm must never delay a formal job.
                flight.foreground.store(true, Ordering::Release);
                flight.token.cancel();
                return Ok(());
            }
            if flight.model != plan.input["modelId"] || flight.loras != plan.loras {
                flight.token.cancel();
                return Ok(());
            }
            if !plan.sd_cpp || plan.input["hiresOnly"] == true || plan.input["mediaKind"] == "video" {
                return Ok(());
            }
            flight.foreground.store(true, Ordering::Release);
            if flight.files_ready.is_cancelled() { return Ok(()); }
            (flight.files_ready.clone(), flight.token.clone().drop_guard())
        };
        // Wait without the mutex or GPU permit. Dropping the selected ticket
        // must also stop the CPU conversion it has taken over.
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(closed()),
            _ = ready.cancelled() => { stop.disarm(); Ok(()) }
        }
    }
}

impl Service {
    pub fn cancel_speculative_prewarm(&self) -> bool {
        if let Some(spec) = self.inner.speculative_coordinator() {
            spec.cancel_lane(crate::speculative::SpeculativeLane::Recipe, "client_cancel");
        }
        self.inner.native.cancel_prewarm()
    }

    pub async fn prewarm_sd_cpp(
        &self,
        plan: Plan,
        intent: PrewarmIntent,
        session_id: Option<String>,
    ) -> Result<Value> {
        let speculative = self.inner.speculative_coordinator();
        if !cfg!(windows) || !plan.sd_cpp || crate::fast_trust::strict()
            || !plan.input["modelId"].as_str().is_some_and(drawing_model)
            || intent == PrewarmIntent::LivePreview && (plan.input["modelId"] != LIVE_ANIMA_MODEL || !plan.loras.is_empty())
        {
            return Ok(json!({"state":"unsupported"}));
        }
        let owner = self.inner.clone();
        let recipe_key = (intent == PrewarmIntent::RecipeConditioning).then(|| {
            format!(
                "{}|{}|{}|{}",
                plan.input["modelId"].as_str().unwrap_or(""),
                plan.input["prompt"].as_str().unwrap_or(""),
                plan.input["negative"]
                    .as_str()
                    .or_else(|| plan.input["negativePrompt"].as_str())
                    .unwrap_or(""),
                plan.input["cfg"].as_f64().is_some_and(|v| v > 1.0),
            )
        });
        let scope = crate::speculative::SpeculativeScope {
            account_id: None,
            session_id,
            character_id: None,
            fingerprint: recipe_key
                .clone()
                .unwrap_or_else(|| plan.input["modelId"].as_str().unwrap_or("").to_owned()),
        };
        let (lease, token) = if intent == PrewarmIntent::RecipeConditioning
            && let Some(coord) = speculative.as_ref()
        {
            let lease = coord.admit(
                crate::speculative::SpeculativeLane::Recipe,
                scope.clone(),
                &owner.cancel,
            );
            let token = lease.token().clone();
            (Some(lease), token)
        } else {
            (None, owner.cancel.child_token())
        };
        let _disconnect = token.clone().drop_guard();
        let foreground = Arc::new(AtomicBool::new(false));
        let ready = CancellationToken::new();
        let files_ready = ready.clone().drop_guard();
        let flight = Flight {
            model: plan.input["modelId"].clone(),
            loras: plan.loras.clone(),
            recipe_key,
            intent,
            token: token.clone(),
            files_ready: ready,
            foreground: foreground.clone(),
        };
        let guard = {
            let mut current = owner.native.prewarm.lock().unwrap_or_else(|error| error.into_inner());
            if let Some(active) = current.as_ref() {
                // A selected main model may still be warming in the background.
                // Let it drain before the canvas retries. Never interrupt a draw.
                if flight.can_replace(active) && owner.native.idle_for_prewarm() {
                    active.token.cancel();
                }
                if let Some(lease) = lease {
                    lease.mark_skipped("prewarm_busy");
                }
                return Ok(json!({"state":"busy"}));
            }
            *current = Some(flight);
            FlightGuard(owner.native.clone())
        };
        self.inner.tasks.spawn(async move {
            let _guard = guard;
            let lease = lease;
            // A cold Anima conversion can outlast an entire GPU warm-up.
            // Give it a separate bounded window. Dropping this guard also
            // wakes an attached job on errors, disconnection or shutdown.
            #[cfg(windows)]
            {
                if token.is_cancelled() || owner.closed.load(Ordering::Relaxed)
                    || !owner.native.idle_for_prewarm()
                    || owner.native.owns_gpu() && intent == PrewarmIntent::Background
                {
                    if let Some(lease) = lease {
                        lease.mark_skipped("gpu_busy");
                    }
                    return Ok(json!({"state":"busy"}));
                }
                let preparation = sd_cpp::prepare_anima_weights(&plan, &token);
                match tokio::time::timeout(Duration::from_secs(120), preparation).await {
                    Ok(Ok(true)) => {}
                    Ok(Err(error)) if !token.is_cancelled() => {
                        if let Some(lease) = lease {
                            lease.mark_skipped("weight_prep_failed");
                        }
                        return Err(error);
                    }
                    _ => {
                        token.cancel();
                        if let Some(lease) = lease {
                            lease.mark_skipped("weight_prep_skipped");
                        }
                        return Ok(json!({"state":"skipped"}));
                    }
                }
            }
            drop(files_ready);
            if foreground.load(Ordering::Acquire) {
                if let Some(lease) = lease {
                    lease.mark_cancelled("foreground_handoff");
                }
                return Ok(json!({"state":"handoff"}));
            }
            let Ok(slot) = owner.native.slot.clone().try_acquire_owned() else {
                if let Some(lease) = lease {
                    lease.mark_skipped("gpu_slot_busy");
                }
                return Ok(json!({"state":"busy"}));
            };
            let control = owner.control();
            let has_resident = owner.native.owns_gpu();
            if token.is_cancelled() || owner.closed.load(Ordering::Relaxed)
                || !owner.native.idle_for_prewarm()
                || has_resident && (intent == PrewarmIntent::Background || !owner.native.idle_drawing_model().await)
                || match control { Some(control) => !control.managed_gpu_idle_for_prewarm().await, None => false }
            {
                if let Some(lease) = lease {
                    lease.mark_skipped("gpu_not_idle");
                }
                return Ok(json!({"state":"busy"}));
            }
            let deadline = token.clone();
            let timeout_secs = if intent == PrewarmIntent::RecipeConditioning && has_resident { 12 } else { 35 };
            let timer = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(timeout_secs)).await;
                deadline.cancel();
            });
            let result = sd_cpp::prewarm_sd_cpp(&owner, &plan, has_resident, intent, &token, &foreground).await;
            timer.abort();
            if let Some(lease) = lease {
                match &result {
                    Ok(val) if val["state"] == "ready" => {
                        let _ = lease.mark_ready(scope);
                    }
                    Ok(val) if val["reason"] == "preempted" || token.is_cancelled() => {
                        lease.mark_cancelled("preempted");
                    }
                    _ => {
                        lease.mark_skipped("vram_or_unavailable");
                    }
                }
            }
            if result.as_ref().is_err_and(|error| error.code == "TERMINATION_UNCONFIRMED") {
                owner.native.block_on_unconfirmed_release();
                owner.admission.close();
                slot.forget();
            }
            result
        }).await.map_err(|_| ApiError::new(503, "PREWARM_UNAVAILABLE", "模型预热未完成"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_deliberate_switches_supersede_incompatible_drawing_prewarms() {
        use PrewarmIntent::*;
        let flight = |model: &str, intent| Flight {
            model: json!(model), loras: vec![], recipe_key: None, intent, token: CancellationToken::new(),
            files_ready: CancellationToken::new(), foreground: Arc::new(AtomicBool::new(false)),
        };
        let main = flight("anima-miaomiao-v1.6-sdcpp", Background);
        let recipe = Flight {
            model: json!("anima-miaomiao-v1.6-sdcpp"), loras: vec![], recipe_key: Some("a".into()),
            intent: RecipeConditioning, token: CancellationToken::new(),
            files_ready: CancellationToken::new(), foreground: Arc::new(AtomicBool::new(false)),
        };
        let next_recipe = Flight {
            model: json!("anima-miaomiao-v1.6-sdcpp"), loras: vec![], recipe_key: Some("b".into()),
            intent: RecipeConditioning, token: CancellationToken::new(),
            files_ready: CancellationToken::new(), foreground: Arc::new(AtomicBool::new(false)),
        };
        let moss = flight("moss-miaomiao-base-v1.1-sdcpp", ModelSwitch);
        let preview = flight(LIVE_ANIMA_MODEL, LivePreview);
        assert!(moss.can_replace(&main));
        assert!(moss.can_replace(&recipe));
        assert!(next_recipe.can_replace(&recipe));
        assert!(!recipe.can_replace(&recipe));
        assert!(preview.can_replace(&moss));
        assert!(!main.can_replace(&moss));
        assert!(!moss.can_replace(&preview));
        assert!(!moss.can_replace(&moss));
        assert!(!moss.can_replace(&flight("minimax-h3", Background)));
    }
}
