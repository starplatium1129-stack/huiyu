//! Low-priority, instantaneously preemptible speculative pre-execution engine.
//!
//! Coordinates two isolated read-only lanes:
//! - `Voice`: first-sentence speculative pre-synthesis for local native VoxCPM2
//!   during deep tavern streaming.
//! - `Recipe`: read-only conditioning prewarm for atelier character/outfit/scene
//!   changes under safe free-VRAM watermarks.
//!
//! Hard invariants:
//! - Speculative work never blocks formal submissions, never creates persisted
//!   tasks/history/receipts, and never triggers paid cloud APIs.
//! - Any cancellation, account switch, session switch, tool call, or VRAM
//!   pressure event bumps the lane epoch and cancels active flights immediately.

use crate::{AppState, error::ApiError, security};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, State},
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

const LATENCY_WINDOW: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SpeculativeLane {
    Voice,
    Recipe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SpeculativeState {
    Idle,
    Armed,
    Admitted,
    Running,
    Ready,
    Consumed,
    Preempted,
    Cancelled,
    Evicted,
    Skipped,
}

impl SpeculativeState {
    pub(crate) const fn can_transition(self, next: Self) -> bool {
        use SpeculativeState::*;
        match (self, next) {
            (Idle, Armed | Skipped) => true,
            (Armed, Idle | Admitted | Skipped | Cancelled | Preempted) => true,
            (Admitted, Running | Preempted | Cancelled | Skipped) => true,
            (Running, Ready | Preempted | Cancelled | Evicted | Skipped) => true,
            (Ready, Consumed | Evicted | Preempted | Cancelled | Armed | Skipped) => true,
            (Consumed | Preempted | Cancelled | Evicted | Skipped, Idle | Armed | Skipped) => true,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct SpeculativeScope {
    pub account_id: Option<String>,
    pub session_id: Option<String>,
    pub character_id: Option<String>,
    pub fingerprint: String,
}

impl SpeculativeScope {
    fn matches(&self, session_id: Option<&str>, account_id: Option<&str>) -> bool {
        let session_ok = session_id.is_none_or(|id| self.session_id.as_deref() == Some(id));
        let account_ok = account_id.is_none_or(|id| self.account_id.as_deref() == Some(id));
        session_ok && account_ok
    }
}

struct ActiveFlight {
    id: u64,
    epoch: u64,
    scope: SpeculativeScope,
    token: CancellationToken,
    started_at: Instant,
    preempted_at: Option<Instant>,
    terminal: Option<SpeculativeState>,
}

#[derive(Default)]
struct LaneMetrics {
    armed: u64,
    admitted: u64,
    skipped: u64,
    completed: u64,
    consumed: u64,
    preempted: u64,
    cancelled: u64,
    evicted: u64,
    cache_hits: u64,
    in_flight_hits: u64,
    misses: u64,
    last_duration_ms: Option<u64>,
    last_preempt_drain_ms: Option<u64>,
    last_skip_reason: Option<&'static str>,
    last_cancel_reason: Option<&'static str>,
}

struct LaneState {
    epoch: u64,
    next_id: u64,
    state: SpeculativeState,
    active: Option<ActiveFlight>,
    ready_scope: Option<(u64, SpeculativeScope)>,
    metrics: LaneMetrics,
}

impl Default for LaneState {
    fn default() -> Self {
        Self {
            epoch: 1,
            next_id: 0,
            state: SpeculativeState::Idle,
            active: None,
            ready_scope: None,
            metrics: LaneMetrics::default(),
        }
    }
}

impl LaneState {
    fn transition(&mut self, next: SpeculativeState) {
        if self.state != next {
            debug_assert!(
                self.state.can_transition(next),
                "invalid speculative state transition: {:?} -> {:?}",
                self.state,
                next
            );
            self.state = next;
        }
    }

    fn bump_epoch(&mut self) -> u64 {
        self.epoch = self.epoch.wrapping_add(1).max(1);
        self.epoch
    }

    fn cancel_active(&mut self, target: SpeculativeState, reason: &'static str) -> bool {
        let mut affected = false;
        if let Some(active) = self.active.as_mut() {
            if !active.token.is_cancelled() {
                active.token.cancel();
                affected = true;
            }
            if active.terminal.is_none() {
                active.terminal = Some(target);
                if target == SpeculativeState::Preempted {
                    active.preempted_at = Some(Instant::now());
                    self.metrics.preempted += 1;
                } else if target == SpeculativeState::Cancelled {
                    self.metrics.cancelled += 1;
                } else if target == SpeculativeState::Evicted {
                    self.metrics.evicted += 1;
                }
                self.metrics.last_cancel_reason = Some(reason);
                if self.state.can_transition(target) {
                    self.transition(target);
                }
            }
        }
        if self.ready_scope.take().is_some() {
            affected = true;
            if self.active.is_none() {
                self.metrics.evicted += 1;
                self.metrics.last_cancel_reason = Some(reason);
                if self.state.can_transition(SpeculativeState::Evicted) {
                    self.transition(SpeculativeState::Evicted);
                }
                if self.state.can_transition(SpeculativeState::Idle) {
                    self.transition(SpeculativeState::Idle);
                }
            }
        }
        self.bump_epoch();
        affected
    }

    fn snapshot(&self) -> Value {
        json!({
            "state": self.state,
            "epoch": self.epoch,
            "active": self.active.is_some(),
            "ready": self.ready_scope.is_some(),
            "activeEpoch": self.active.as_ref().map(|f| f.epoch),
            "activeElapsedMs": self.active.as_ref().map(|f| f.started_at.elapsed().as_millis() as u64),
            "activeCharacterId": self.active.as_ref().and_then(|f| f.scope.character_id.as_deref()),
            "activeFingerprint": self.active.as_ref().map(|f| &f.scope.fingerprint),
            "readyCharacterId": self.ready_scope.as_ref().and_then(|(_, s)| s.character_id.as_deref()),
            "readyFingerprint": self.ready_scope.as_ref().map(|(_, s)| &s.fingerprint),
            "counts": {
                "armed": self.metrics.armed,
                "admitted": self.metrics.admitted,
                "skipped": self.metrics.skipped,
                "completed": self.metrics.completed,
                "consumed": self.metrics.consumed,
                "preempted": self.metrics.preempted,
                "cancelled": self.metrics.cancelled,
                "evicted": self.metrics.evicted,
                "cacheHits": self.metrics.cache_hits,
                "inFlightHits": self.metrics.in_flight_hits,
                "misses": self.metrics.misses,
            },
            "lastDurationMs": self.metrics.last_duration_ms,
            "lastPreemptDrainMs": self.metrics.last_preempt_drain_ms,
            "lastSkipReason": self.metrics.last_skip_reason,
            "lastCancelReason": self.metrics.last_cancel_reason,
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceLatencySample {
    synth_ms: u64,
    queue_wait_ms: u64,
    hit_kind: &'static str,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecipePrepSample {
    prepare_ms: u64,
    first_step_ms: Option<u64>,
    model_reused: bool,
    recipe_warm_hit: bool,
}

#[derive(Default)]
struct LatencyLedger {
    voice: VecDeque<VoiceLatencySample>,
    recipe: VecDeque<RecipePrepSample>,
}

impl LatencyLedger {
    fn push_voice(&mut self, sample: VoiceLatencySample) {
        if self.voice.len() >= LATENCY_WINDOW {
            self.voice.pop_front();
        }
        self.voice.push_back(sample);
    }

    fn push_recipe(&mut self, sample: RecipePrepSample) {
        if self.recipe.len() >= LATENCY_WINDOW {
            self.recipe.pop_front();
        }
        self.recipe.push_back(sample);
    }

    fn summary(&self) -> Value {
        let avg = |iter: &[u64]| -> Option<u64> {
            if iter.is_empty() {
                None
            } else {
                Some(iter.iter().sum::<u64>() / iter.len() as u64)
            }
        };
        let voice_hit_ms: Vec<u64> = self
            .voice
            .iter()
            .filter(|s| s.hit_kind != "miss")
            .map(|s| s.synth_ms)
            .collect();
        let voice_miss_ms: Vec<u64> = self
            .voice
            .iter()
            .filter(|s| s.hit_kind == "miss")
            .map(|s| s.synth_ms)
            .collect();
        let recipe_hit_ms: Vec<u64> = self
            .recipe
            .iter()
            .filter(|s| s.recipe_warm_hit)
            .map(|s| s.prepare_ms)
            .collect();
        let recipe_miss_ms: Vec<u64> = self
            .recipe
            .iter()
            .filter(|s| !s.recipe_warm_hit)
            .map(|s| s.prepare_ms)
            .collect();
        let recipe_hit_first_step_ms: Vec<u64> = self
            .recipe
            .iter()
            .filter(|s| s.recipe_warm_hit)
            .filter_map(|s| s.first_step_ms)
            .collect();
        let recipe_miss_first_step_ms: Vec<u64> = self
            .recipe
            .iter()
            .filter(|s| !s.recipe_warm_hit)
            .filter_map(|s| s.first_step_ms)
            .collect();
        json!({
            "voice": {
                "samples": self.voice.len(),
                "avgHitSynthMs": avg(&voice_hit_ms),
                "avgMissSynthMs": avg(&voice_miss_ms),
                "recent": self.voice,
            },
            "recipe": {
                "samples": self.recipe.len(),
                "avgWarmHitPrepareMs": avg(&recipe_hit_ms),
                "avgColdMissPrepareMs": avg(&recipe_miss_ms),
                "avgWarmHitFirstStepMs": avg(&recipe_hit_first_step_ms),
                "avgColdMissFirstStepMs": avg(&recipe_miss_first_step_ms),
                "recent": self.recipe,
            },
        })
    }
}

pub(crate) struct SpeculativeCoordinator {
    voice: Mutex<LaneState>,
    recipe: Mutex<LaneState>,
    latency: Mutex<LatencyLedger>,
}

impl Default for SpeculativeCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

pub(crate) struct SpeculativeLease {
    coordinator: Arc<SpeculativeCoordinator>,
    lane: SpeculativeLane,
    id: u64,
    epoch: u64,
    token: CancellationToken,
    started_at: Instant,
    settled: bool,
}

impl SpeculativeLease {
    pub(crate) fn epoch(&self) -> u64 {
        self.epoch
    }

    pub(crate) fn token(&self) -> &CancellationToken {
        &self.token
    }

    pub(crate) fn elapsed_ms(&self) -> u64 {
        self.started_at.elapsed().as_millis() as u64
    }

    pub(crate) fn mark_ready(mut self, scope: SpeculativeScope) -> bool {
        self.settled = true;
        self.coordinator
            .finish_lease(self.lane, self.id, self.epoch, Ok(scope), self.elapsed_ms())
    }

    pub(crate) fn mark_skipped(mut self, reason: &'static str) {
        self.settled = true;
        self.coordinator.finish_lease(
            self.lane,
            self.id,
            self.epoch,
            Err((SpeculativeState::Skipped, reason)),
            self.elapsed_ms(),
        );
    }

    pub(crate) fn mark_cancelled(mut self, reason: &'static str) {
        self.settled = true;
        self.coordinator.finish_lease(
            self.lane,
            self.id,
            self.epoch,
            Err((SpeculativeState::Cancelled, reason)),
            self.elapsed_ms(),
        );
    }
}

impl Drop for SpeculativeLease {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let reason = if self.token.is_cancelled() {
            "cancelled_or_preempted"
        } else {
            "dropped"
        };
        self.coordinator.finish_lease(
            self.lane,
            self.id,
            self.epoch,
            Err((SpeculativeState::Cancelled, reason)),
            self.elapsed_ms(),
        );
    }
}

impl SpeculativeCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            voice: Mutex::new(LaneState::default()),
            recipe: Mutex::new(LaneState::default()),
            latency: Mutex::new(LatencyLedger::default()),
        }
    }

    fn lane(&self, lane: SpeculativeLane) -> &Mutex<LaneState> {
        match lane {
            SpeculativeLane::Voice => &self.voice,
            SpeculativeLane::Recipe => &self.recipe,
        }
    }

    pub(crate) fn lane_epoch(&self, lane: SpeculativeLane) -> u64 {
        self.lane(lane)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .epoch
    }

    pub(crate) fn is_epoch_current(&self, lane: SpeculativeLane, epoch: u64) -> bool {
        self.lane_epoch(lane) == epoch
    }

    pub(crate) fn admit(
        self: &Arc<Self>,
        lane: SpeculativeLane,
        scope: SpeculativeScope,
        parent_cancel: &CancellationToken,
    ) -> SpeculativeLease {
        let mut guard = self.lane(lane).lock().unwrap_or_else(|e| e.into_inner());
        if guard.active.is_some() {
            guard.cancel_active(SpeculativeState::Evicted, "superseded");
            if guard.state.can_transition(SpeculativeState::Idle) {
                guard.transition(SpeculativeState::Idle);
            }
        }
        guard.metrics.armed += 1;
        if guard.state.can_transition(SpeculativeState::Armed) {
            guard.transition(SpeculativeState::Armed);
        }
        guard.metrics.admitted += 1;
        if guard.state.can_transition(SpeculativeState::Admitted) {
            guard.transition(SpeculativeState::Admitted);
        }
        if guard.state.can_transition(SpeculativeState::Running) {
            guard.transition(SpeculativeState::Running);
        }
        guard.next_id = guard.next_id.wrapping_add(1).max(1);
        let id = guard.next_id;
        let epoch = guard.epoch;
        let token = parent_cancel.child_token();
        let started_at = Instant::now();
        guard.active = Some(ActiveFlight {
            id,
            epoch,
            scope,
            token: token.clone(),
            started_at,
            preempted_at: None,
            terminal: None,
        });
        SpeculativeLease {
            coordinator: self.clone(),
            lane,
            id,
            epoch,
            token,
            started_at,
            settled: false,
        }
    }

    fn finish_lease(
        &self,
        lane: SpeculativeLane,
        id: u64,
        epoch: u64,
        outcome: Result<SpeculativeScope, (SpeculativeState, &'static str)>,
        duration_ms: u64,
    ) -> bool {
        let mut guard = self.lane(lane).lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = guard.active.as_ref() else {
            return false;
        };
        if active.id != id {
            return false;
        }
        let active = guard.active.take().unwrap();
        if let Some(preempted_at) = active.preempted_at {
            guard.metrics.last_preempt_drain_ms = Some(preempted_at.elapsed().as_millis() as u64);
        }
        if active.terminal.is_some() || active.token.is_cancelled() || guard.epoch != epoch {
            if active.terminal.is_none() {
                guard.metrics.cancelled += 1;
                guard.metrics.last_cancel_reason = Some(match outcome {
                    Err((_, reason)) => reason,
                    Ok(_) => "stale_epoch",
                });
                if guard.state.can_transition(SpeculativeState::Cancelled) {
                    guard.transition(SpeculativeState::Cancelled);
                }
            }
            if guard.state.can_transition(SpeculativeState::Idle) {
                guard.transition(SpeculativeState::Idle);
            }
            return false;
        }
        match outcome {
            Ok(scope) => {
                guard.metrics.completed += 1;
                guard.metrics.last_duration_ms = Some(duration_ms);
                guard.ready_scope = Some((epoch, scope));
                if guard.state.can_transition(SpeculativeState::Ready) {
                    guard.transition(SpeculativeState::Ready);
                }
                true
            }
            Err((SpeculativeState::Skipped, reason)) => {
                guard.metrics.skipped += 1;
                guard.metrics.last_skip_reason = Some(reason);
                if guard.state.can_transition(SpeculativeState::Skipped) {
                    guard.transition(SpeculativeState::Skipped);
                }
                if guard.state.can_transition(SpeculativeState::Idle) {
                    guard.transition(SpeculativeState::Idle);
                }
                false
            }
            Err((state, reason)) => {
                if state == SpeculativeState::Cancelled {
                    guard.metrics.cancelled += 1;
                } else if state == SpeculativeState::Evicted {
                    guard.metrics.evicted += 1;
                }
                guard.metrics.last_cancel_reason = Some(reason);
                if guard.state.can_transition(state) {
                    guard.transition(state);
                }
                if guard.state.can_transition(SpeculativeState::Idle) {
                    guard.transition(SpeculativeState::Idle);
                }
                false
            }
        }
    }

    pub(crate) fn record_skip(&self, lane: SpeculativeLane, reason: &'static str) {
        let mut guard = self.lane(lane).lock().unwrap_or_else(|e| e.into_inner());
        guard.metrics.skipped += 1;
        guard.metrics.last_skip_reason = Some(reason);
        if guard.active.is_none() && guard.state.can_transition(SpeculativeState::Skipped) {
            guard.transition(SpeculativeState::Skipped);
            if guard.state.can_transition(SpeculativeState::Idle) {
                guard.transition(SpeculativeState::Idle);
            }
        }
    }

    pub(crate) fn record_consume(&self, lane: SpeculativeLane, in_flight: bool) {
        let mut guard = self.lane(lane).lock().unwrap_or_else(|e| e.into_inner());
        guard.metrics.consumed += 1;
        if in_flight {
            guard.metrics.in_flight_hits += 1;
        } else {
            guard.metrics.cache_hits += 1;
        }
        guard.ready_scope = None;
        if guard.active.is_none() {
            if guard.state.can_transition(SpeculativeState::Consumed) {
                guard.transition(SpeculativeState::Consumed);
            }
            if guard.state.can_transition(SpeculativeState::Idle) {
                guard.transition(SpeculativeState::Idle);
            }
        }
    }

    pub(crate) fn record_miss(&self, lane: SpeculativeLane) {
        let mut guard = self.lane(lane).lock().unwrap_or_else(|e| e.into_inner());
        guard.metrics.misses += 1;
    }

    pub(crate) fn record_voice_latency(
        &self,
        synth_ms: u64,
        queue_wait_ms: u64,
        hit_kind: &'static str,
    ) {
        self.latency
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_voice(VoiceLatencySample {
                synth_ms,
                queue_wait_ms,
                hit_kind,
            });
    }

    pub(crate) fn record_recipe_prep(
        &self,
        prepare_ms: u64,
        first_step_ms: Option<u64>,
        model_reused: bool,
        recipe_warm_hit: bool,
    ) {
        if recipe_warm_hit {
            self.record_consume(SpeculativeLane::Recipe, false);
        } else {
            self.record_miss(SpeculativeLane::Recipe);
        }
        self.latency
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_recipe(RecipePrepSample {
                prepare_ms,
                first_step_ms,
                model_reused,
                recipe_warm_hit,
            });
    }

    pub(crate) fn preempt_lane(&self, lane: SpeculativeLane, reason: &'static str) -> bool {
        self.lane(lane)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_active(SpeculativeState::Preempted, reason)
    }

    pub(crate) fn cancel_lane(&self, lane: SpeculativeLane, reason: &'static str) -> bool {
        self.lane(lane)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_active(SpeculativeState::Cancelled, reason)
    }

    pub(crate) fn cancel_scope(
        &self,
        lane: Option<SpeculativeLane>,
        session_id: Option<&str>,
        account_id: Option<&str>,
        reason: &'static str,
    ) -> usize {
        let lanes: &[SpeculativeLane] = match lane {
            Some(SpeculativeLane::Voice) => &[SpeculativeLane::Voice],
            Some(SpeculativeLane::Recipe) => &[SpeculativeLane::Recipe],
            None => &[SpeculativeLane::Voice, SpeculativeLane::Recipe],
        };
        let mut count = 0;
        for &target in lanes {
            let mut guard = self.lane(target).lock().unwrap_or_else(|e| e.into_inner());
            let active_matches = guard
                .active
                .as_ref()
                .is_some_and(|flight| flight.scope.matches(session_id, account_id));
            let ready_matches = guard
                .ready_scope
                .as_ref()
                .is_some_and(|(_, scope)| scope.matches(session_id, account_id));
            let wildcard = session_id.is_none() && account_id.is_none();
            if wildcard || active_matches || ready_matches {
                if guard.cancel_active(SpeculativeState::Cancelled, reason) {
                    count += 1;
                }
            }
        }
        count
    }

    pub(crate) fn invalidate_account(&self, account_id: &str, reason: &'static str) {
        let _ = self.cancel_scope(None, None, Some(account_id), reason);
        // An account change also invalidates untagged voice/recipe flights.
        let _ = self.cancel_lane(SpeculativeLane::Voice, reason);
    }

    pub(crate) fn invalidate_vram_pressure(&self, reason: &'static str) {
        let _ = self.preempt_lane(SpeculativeLane::Voice, reason);
        let _ = self.preempt_lane(SpeculativeLane::Recipe, reason);
    }

    pub(crate) fn snapshot(&self) -> Value {
        let voice = self
            .voice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        let recipe = self
            .recipe
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        let latency = self
            .latency
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .summary();
        json!({
            "ok": true,
            "voice": voice,
            "recipe": recipe,
            "latency": latency,
        })
    }
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/speculative/status", get(status))
        .route(
            "/api/speculative/cancel",
            post(cancel).layer(DefaultBodyLimit::max(4 * 1024)),
        )
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn status(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return no_store(ApiError::new(403, "LOCAL_ONLY", "仅允许本机读取投机预执行状态").into_response());
    }
    no_store(Json(state.speculative.snapshot()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelRequest {
    lane: Option<String>,
    session_id: Option<String>,
    account_id: Option<String>,
    reason: Option<String>,
}

async fn cancel(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<CancelRequest>,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return no_store(ApiError::new(403, "LOCAL_ONLY", "仅允许本机取消投机预执行").into_response());
    }
    let lane = match input.lane.as_deref() {
        Some("voice") => Some(SpeculativeLane::Voice),
        Some("recipe") => Some(SpeculativeLane::Recipe),
        _ => None,
    };
    let reason: &'static str = match input.reason.as_deref() {
        Some("regenerate") => "regenerate",
        Some("account-switch") => "account_switch",
        Some("session-switch") => "session_switch",
        Some("character-switch") => "character_switch",
        Some("vram-pressure") => "vram_pressure",
        Some("tool-call") => "tool_call",
        _ => "client_cancel",
    };
    let cancelled = state.speculative.cancel_scope(
        lane,
        input.session_id.as_deref().filter(|s| !s.is_empty()),
        input.account_id.as_deref().filter(|s| !s.is_empty()),
        reason,
    );
    if lane.is_none() || lane == Some(SpeculativeLane::Voice) {
        if let Some(voice) = &state.voice {
            voice.cancel_speculative(input.session_id.as_deref().filter(|s| !s.is_empty()));
        }
    }
    if lane.is_none() || lane == Some(SpeculativeLane::Recipe) {
        if let Some(images) = &state.images {
            images.cancel_speculative_prewarm();
        }
    }
    no_store(Json(json!({ "ok": true, "cancelled": cancelled })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_machine_validates_legal_and_illegal_transitions() {
        use SpeculativeState::*;
        assert!(Idle.can_transition(Armed));
        assert!(Armed.can_transition(Admitted));
        assert!(Admitted.can_transition(Running));
        assert!(Running.can_transition(Ready));
        assert!(Running.can_transition(Preempted));
        assert!(Ready.can_transition(Consumed));
        assert!(Ready.can_transition(Evicted));
        assert!(Preempted.can_transition(Idle));
        assert!(!Idle.can_transition(Ready));
        assert!(!Idle.can_transition(Consumed));
        assert!(!Armed.can_transition(Consumed));
    }

    #[test]
    fn foreground_preemption_cancels_active_flight_and_bumps_epoch() {
        let coord = Arc::new(SpeculativeCoordinator::new());
        let parent = CancellationToken::new();
        let lease = coord.admit(
            SpeculativeLane::Voice,
            SpeculativeScope {
                account_id: Some("acc-1".into()),
                session_id: Some("sess-1".into()),
                character_id: Some("nene".into()),
                fingerprint: "fp-1".into(),
            },
            &parent,
        );
        let initial_epoch = lease.epoch();
        assert!(!lease.token().is_cancelled());
        assert!(coord.preempt_lane(SpeculativeLane::Voice, "foreground_tts"));
        assert!(lease.token().is_cancelled());
        assert!(!coord.is_epoch_current(SpeculativeLane::Voice, initial_epoch));
        // A preempted lease can never transition into Ready.
        assert!(!lease.mark_ready(SpeculativeScope::default()));
        let snap = coord.snapshot();
        assert_eq!(snap["voice"]["state"], "idle");
        assert_eq!(snap["voice"]["counts"]["preempted"], 1);
        assert!(snap["voice"]["lastPreemptDrainMs"].is_u64());
    }

    #[test]
    fn account_and_session_invalidation_evicts_ready_and_running_entries() {
        let coord = Arc::new(SpeculativeCoordinator::new());
        let parent = CancellationToken::new();
        let voice_lease = coord.admit(
            SpeculativeLane::Voice,
            SpeculativeScope {
                account_id: Some("acc-a".into()),
                session_id: Some("sess-a".into()),
                character_id: Some("nene".into()),
                fingerprint: "hello".into(),
            },
            &parent,
        );
        let voice_epoch = voice_lease.epoch();
        assert!(voice_lease.mark_ready(SpeculativeScope {
            account_id: Some("acc-a".into()),
            session_id: Some("sess-a".into()),
            character_id: Some("nene".into()),
            fingerprint: "hello".into(),
        }));
        assert!(coord.is_epoch_current(SpeculativeLane::Voice, voice_epoch));

        coord.invalidate_account("acc-a", "account_switch");
        assert!(!coord.is_epoch_current(SpeculativeLane::Voice, voice_epoch));

        let recipe_lease = coord.admit(
            SpeculativeLane::Recipe,
            SpeculativeScope {
                session_id: Some("atelier".into()),
                fingerprint: "recipe-1".into(),
                ..Default::default()
            },
            &parent,
        );
        coord.invalidate_vram_pressure("vram_low");
        assert!(recipe_lease.token().is_cancelled());
        drop(recipe_lease);
        let snap = coord.snapshot();
        assert_eq!(snap["recipe"]["counts"]["preempted"], 1);
        assert_eq!(snap["voice"]["counts"]["evicted"], 1);
    }
}
