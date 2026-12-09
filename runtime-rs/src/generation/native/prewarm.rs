use super::*;

const LIVE_ANIMA_MODEL: &str = "anima-miaomiao-8step-v1.0-sdcpp";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PrewarmIntent {
    Background,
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
    intent: PrewarmIntent,
    token: CancellationToken,
    foreground: Arc<AtomicBool>,
}

impl Flight {
    fn can_replace(&self, active: &Self) -> bool {
        self.intent != PrewarmIntent::Background && active.intent != PrewarmIntent::LivePreview
            && (self.model != active.model || self.loras != active.loras)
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
        !self.manga_line.active_or_resident(|(_, device)| *device == "directml")
            && matches!(self.worker.lock().await.as_ref(),
                Some(worker::Resident::SdCpp(server)) if server.model_loaded && drawing_model(&server.model))
    }

    pub(super) fn cancel_prewarm(&self) -> bool {
        let flight = self.prewarm.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(flight) = flight.as_ref() { flight.token.cancel(); }
        flight.is_some()
    }

    pub(super) fn cancel_different_prewarm(&self, plan: &Plan) {
        let flight = self.prewarm.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(flight) = flight.as_ref().filter(|flight| flight.model != plan.input["modelId"] || flight.loras != plan.loras) {
            flight.token.cancel();
        }
    }

    pub(super) fn request_prewarm_handoff(&self, plan: &Plan) {
        if !plan.sd_cpp || plan.input["hiresOnly"] == true || plan.input["mediaKind"] == "video" {
            return;
        }
        let flight = self.prewarm.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(flight) = flight.as_ref().filter(|flight| {
            flight.model == plan.input["modelId"] && flight.loras == plan.loras
        }) {
            flight.foreground.store(true, Ordering::Release);
        }
    }
}

impl Service {
    pub(crate) async fn prewarm_sd_cpp(&self, plan: Plan, intent: PrewarmIntent) -> Result<Value> {
        if !cfg!(windows) || !plan.sd_cpp || crate::fast_trust::strict()
            || !plan.input["modelId"].as_str().is_some_and(drawing_model)
            || intent == PrewarmIntent::LivePreview && (plan.input["modelId"] != LIVE_ANIMA_MODEL || !plan.loras.is_empty())
        {
            return Ok(json!({"state":"unsupported"}));
        }
        let owner = self.inner.clone();
        let token = owner.cancel.child_token();
        let _disconnect = token.clone().drop_guard();
        let foreground = Arc::new(AtomicBool::new(false));
        let flight = Flight {
            model: plan.input["modelId"].clone(),
            loras: plan.loras.clone(),
            intent,
            token: token.clone(),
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
                return Ok(json!({"state":"busy"}));
            }
            *current = Some(flight);
            FlightGuard(owner.native.clone())
        };
        self.inner.tasks.spawn(async move {
            let _guard = guard;
            let Ok(slot) = owner.native.slot.clone().try_acquire_owned() else { return Ok(json!({"state":"busy"})); };
            let control = owner.control.read().unwrap().upgrade();
            let has_resident = owner.native.owns_gpu();
            if token.is_cancelled() || owner.closed.load(Ordering::Relaxed)
                || !owner.native.idle_for_prewarm()
                || has_resident && (intent == PrewarmIntent::Background || !owner.native.idle_drawing_model().await)
                || match control { Some(control) => !control.managed_gpu_idle_for_prewarm().await, None => false }
            {
                return Ok(json!({"state":"busy"}));
            }
            let deadline = token.clone();
            let timer = tokio::spawn(async move { tokio::time::sleep(Duration::from_secs(35)).await; deadline.cancel(); });
            let result = sd_cpp::prewarm_sd_cpp(&owner, &plan, has_resident, &token, &foreground).await;
            timer.abort();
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
            model: json!(model), loras: vec![], intent, token: CancellationToken::new(),
            foreground: Arc::new(AtomicBool::new(false)),
        };
        let main = flight("anima-miaomiao-v1.6-sdcpp", Background);
        let moss = flight("moss-miaomiao-base-v1.1-sdcpp", ModelSwitch);
        let preview = flight(LIVE_ANIMA_MODEL, LivePreview);
        assert!(moss.can_replace(&main));
        assert!(preview.can_replace(&moss));
        assert!(!main.can_replace(&moss));
        assert!(!moss.can_replace(&preview));
        assert!(!moss.can_replace(&moss));
        assert!(!moss.can_replace(&flight("minimax-h3", Background)));
    }
}
