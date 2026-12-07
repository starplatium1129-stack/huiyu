use super::*;

pub(super) struct Flight {
    model: Value,
    loras: Vec<Value>,
    token: CancellationToken,
}

struct FlightGuard(Arc<Engine>);
impl Drop for FlightGuard {
    fn drop(&mut self) {
        self.0.prewarm.lock().unwrap_or_else(|error| error.into_inner()).take();
    }
}

impl Engine {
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
}

impl Service {
    pub(crate) async fn prewarm_sd_cpp(&self, plan: Plan) -> Result<Value> {
        if !cfg!(windows) || !plan.sd_cpp || crate::fast_trust::strict() {
            return Ok(json!({"state":"unsupported"}));
        }
        let owner = self.inner.clone();
        let token = owner.cancel.child_token();
        let _disconnect = token.clone().drop_guard();
        let flight = Flight { model: plan.input["modelId"].clone(), loras: plan.loras.clone(), token: token.clone() };
        let guard = {
            let mut current = owner.native.prewarm.lock().unwrap_or_else(|error| error.into_inner());
            if current.is_some() { return Ok(json!({"state":"busy"})); }
            *current = Some(flight);
            FlightGuard(owner.native.clone())
        };
        self.inner.tasks.spawn(async move {
            let _guard = guard;
            let Ok(slot) = owner.native.slot.clone().try_acquire_owned() else { return Ok(json!({"state":"busy"})); };
            let control = owner.control.read().unwrap().upgrade();
            if token.is_cancelled() || owner.closed.load(Ordering::Relaxed)
                || owner.native.admission.available_permits() != MAX_PENDING || !owner.native.queue.is_idle()
                || owner.native.owns_gpu()
                || match control { Some(control) => !control.managed_gpu_idle_for_prewarm().await, None => false }
            {
                return Ok(json!({"state":"busy"}));
            }
            let deadline = token.clone();
            let timer = tokio::spawn(async move { tokio::time::sleep(Duration::from_secs(35)).await; deadline.cancel(); });
            let result = sd_cpp::prewarm_sd_cpp(&owner, &plan, &token).await;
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
