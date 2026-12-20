//! Opt-in, workspace-bound queue. The network/download/install implementations
//! stay in the reviewed setup and media services; no caller supplies a URL or root.
use super::*;
use crate::AppState;
use axum::extract::State;
use huiyu_catalog::maintenance::fs;
use serde::Serialize;
use std::collections::BTreeSet;
use std::sync::Mutex;
mod worker;

const TIERS: &str = include_str!("../first-run-tiers.json");
const LIMIT: usize = 64;

#[derive(Deserialize)]
struct Minimal {
    image: String,
    voice: String,
}
#[derive(Deserialize)]
struct Order {
    priority: Vec<String>,
}
#[derive(Deserialize)]
struct Tiers {
    minimal: Minimal,
    deferred: Order,
}
static TIERS_VIEW: LazyLock<Tiers> =
    LazyLock::new(|| serde_json::from_str(TIERS).expect("validated first-run tiers"));

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    version: u8,
    workspace: String,
    paused: bool,
    rows: Vec<Row>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    key: String,
    pin: String,
    status: Phase,
    attempts: u8,
    next_at: u64,
    reason: String,
    operation: Option<String>,
    run: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Phase {
    Queued,
    Running,
    Yielding,
    Backoff,
    Blocked,
    Complete,
}
impl Row {
    fn pending(&self) -> bool {
        !matches!(self.status, Phase::Complete | Phase::Blocked)
    }
}
struct Inner {
    saved: Saved,
    fault: Option<String>,
    entered: bool,
    worker: bool,
    reason: &'static str,
    ready: Option<bool>,
    progress: Option<Value>,
}
pub(in crate::control) struct Coordinator {
    path: PathBuf,
    inner: Mutex<Inner>,
    wake: tokio::sync::Notify,
}
fn state_error(message: impl Into<String>) -> ApiError {
    ApiError::new(409, "FIRST_RUN_STATE", message)
}
impl Coordinator {
    pub(in crate::control) fn open(root: &Path) -> Self {
        let path = root.join("first-run-queue-v1.json");
        let loaded = fs::read_limited(&path, true, Some(128 * 1024))
            .map_err(|e| e.to_string())
            .and_then(|bytes| {
                let Some(bytes) = bytes else {
                    return Ok(Saved {
                        version: 1,
                        ..Default::default()
                    });
                };
                let s: Saved = serde_json::from_slice(&bytes)
                    .map_err(|_| "扩展队列记录无法读取，原文件已保留".to_string())?;
                let unique = s.rows.iter().map(|x| &x.key).collect::<BTreeSet<_>>();
                if s.version != 1
                    || s.rows.len() > LIMIT
                    || unique.len() != s.rows.len()
                    || s.rows.iter().any(|x| {
                        x.attempts > 5
                            || x.key.len() > 150
                            || x.pin.len() != 64
                            || (x.operation.is_some() != x.run.is_some())
                    })
                {
                    return Err("扩展队列版本或内容不受支持，原文件已保留".to_string());
                }
                Ok(s)
            });
        let fault = loaded.as_ref().err().cloned();
        Self {
            path,
            inner: Mutex::new(Inner {
                saved: loaded.unwrap_or_default(),
                fault,
                entered: false,
                worker: false,
                reason: "idle",
                ready: None,
                progress: None,
            }),
            wake: Default::default(),
        }
    }
    fn edit<T>(&self, f: impl FnOnce(&mut Saved) -> Result<T>) -> Result<T> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(msg) = &inner.fault {
            return Err(state_error(msg.clone()));
        }
        let mut next = inner.saved.clone();
        let result = f(&mut next)?;
        let encoded = serde_json::to_value(&next)?;
        if let Err(e) = fs::write_json(&self.path, &encoded) {
            inner.fault = Some(e.to_string());
            return Err(state_error("扩展队列写入失败，已停止派发；已下载内容保留"));
        }
        inner.saved = next;
        Ok(result)
    }
    fn view(&self) -> Value {
        let i = self.inner.lock().unwrap();
        json!({"ok":true,"enrolled":!i.saved.workspace.is_empty(),"paused":i.saved.paused,"entered":i.entered,
            "reason":i.reason,"fault":i.fault,"minimalReady":i.ready,"items":i.saved.rows.iter().map(|r|json!({
            "key":r.key,"status":r.status,"attempts":r.attempts,"nextAt":r.next_at,"reason":r.reason})).collect::<Vec<_>>(),
            "progress":i.progress})
    }
}
pub(super) fn minimal_image_id() -> &'static str {
    &TIERS_VIEW.minimal.image
}
fn hash(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}
fn workspace_id(s: &ControlService) -> String {
    let mut h = Sha256::new();
    h.update(plan_id(&s.config.ai_workspace_root, &s.config.app_root));
    h.update(TIERS);
    hex::encode(h.finalize())
}
impl ControlService {
    fn first_run_queue_view(&self) -> Value {
        let mut view = self.first_run.view();
        view["operation"]=self.state.lock().unwrap().operation.as_ref().map(|o|json!({
            "id":o["id"],"status":o["status"],"message":o["message"],"downloadedBytes":o["downloadedBytes"],"totalBytes":o["totalBytes"]
        })).unwrap_or(Value::Null);
        view
    }
    async fn first_run_plan(
        self: &Arc<Self>,
        app: &AppState,
        refresh_media: bool,
    ) -> Result<Value> {
        let tiers = &*TIERS_VIEW;
        let native = self.native_setup_plan(Some(&tiers.minimal.image)).await?;
        let voice = self.voice_plan_for(&native).await?;
        let v = &voice["engines"][&tiers.minimal.voice];
        let models = native["models"]
            .as_array()
            .ok_or_else(|| state_error("缺少模型清单"))?;
        let image = models
            .iter()
            .find(|m| m["id"] == tiers.minimal.image)
            .ok_or_else(|| state_error("缺少首启底模"))?;
        let ir = native["steps"]["engine"] == "enabled"
            && bundles()?
                .1
                .iter()
                .find(|m| m.id == tiers.minimal.image)
                .is_some_and(|m| {
                    sd_cpp_runtime::first_run_proven(
                        &self.config.ai_workspace_root.join("inference/models"),
                        m,
                    )
                });
        let vr = v["supported"] == true
            && v["ready"] == true
            && voice_setup::first_run_base_receipts(
                &self.config.ai_workspace_root,
                &tiers.minimal.voice,
            )
            && self.runtime_setting("ttsEngine") == tiers.minimal.voice;
        let identity = workspace_id(self);
        let mut candidates = Vec::new();
        for m in models.iter().filter(|m| m["id"] != tiers.minimal.image) {
            let id = m["id"].as_str().unwrap_or_default();
            // Conversion, gated models and imports require a separate interactive review.
            let manual = m["zeroPython"] != true
                || m["requiresAccess"] == true
                || m["checkpointOptional"] == false && !m["checkpointFilename"].is_null();
            candidates.push(
                json!({"key":format!("model:{id}"),"label":m["label"],"bytes":m["downloadBytes"],
                "ready":m["installed"],"source":m["licenseUrl"],"selectable":!manual,
                "review":hash(format!("{identity}/model/{id}").as_bytes())}),
            );
        }
        for r in native["resources"].as_array().into_iter().flatten() {
            let id = r["id"].as_str().unwrap_or_default();
            candidates.push(json!({"key":format!("resource:{id}"),"label":r["label"],"bytes":r["downloadBytes"],
                "ready":r["verifiedFiles"],"root":r["root"],"source":r["licenseUrl"],"selectable":r["prepareError"]=="",
                "review":hash(format!("{identity}/resource/{id}/{}",r["root"]).as_bytes())}));
        }
        if let Some(media) = &app.media_packs {
            for mut m in media.first_run_offers(refresh_media).await {
                m["selectable"] = json!(m["available"] == true && m["review"].is_string());
                candidates.push(m);
            }
        }
        for c in &mut candidates {
            c["priority"] = json!(
                tiers
                    .deferred
                    .priority
                    .iter()
                    .position(|k| c["key"] == *k)
                    .unwrap_or(1000)
            );
        }
        candidates.sort_by_key(|c| c["priority"].as_u64().unwrap_or(1000));
        self.first_run.inner.lock().unwrap().ready = Some(ir && vr);
        let operation = self.state.lock().unwrap().operation.clone();
        Ok(
            json!({"ok":true,"workspace":native["workspacePath"],"identity":identity,
            "image":{"id":image["id"],"label":image["label"],"source":image["licenseUrl"],"ready":ir,"supported":native["supported"],
              "modelReady":image["installed"],"runtimeReady":native["runtime"]["installed"],"restartRequired":native["restartRequired"],
              "bytes":image["downloadBytes"].as_u64().unwrap_or(0)+native["runtime"]["downloadBytes"].as_u64().unwrap_or(0),
              "requiredBytes":image["requiredBytes"].as_u64().unwrap_or(0)+native["runtime"]["requiredBytes"].as_u64().unwrap_or(0),
              "planId":native["planId"],"reasons":native["reasons"]},
            "voice":{"id":tiers.minimal.voice,"label":v["label"],"ready":vr,"supported":v["supported"],"bytes":v["downloadBytes"],
              "requiredBytes":v["requiredBytes"].as_u64().unwrap_or(0),"planId":voice["planId"],"missing":v["missingSteps"],"reason":v["unsupportedReason"],"conflict":v["profileConflict"]},
            "ready":ir&&vr,"deferred":candidates,"operation":operation}),
        )
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selected {
    key: String,
    review: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "action", deny_unknown_fields)]
enum Action {
    Enter,
    Pause,
    Resume,
    Priority {
        key: String,
    },
    Retry {
        key: String,
    },
    Enroll {
        identity: String,
        items: Vec<Selected>,
    },
}
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/first-run/plan", get(plan))
        .route("/api/first-run/media-index", post(media_index))
        .route("/api/first-run/queue", get(status).post(command))
}
async fn plan(
    Extension(s): Extension<Arc<ControlService>>,
    State(app): State<AppState>,
) -> Result<Json<Value>> {
    Ok(Json(s.first_run_plan(&app, false).await?))
}
async fn media_index(
    Extension(s): Extension<Arc<ControlService>>,
    State(app): State<AppState>,
) -> Result<Json<Value>> {
    Ok(Json(s.first_run_plan(&app, true).await?))
}
async fn status(Extension(s): Extension<Arc<ControlService>>) -> Json<Value> {
    Json(s.first_run_queue_view())
}
async fn command(
    Extension(s): Extension<Arc<ControlService>>,
    State(app): State<AppState>,
    Json(action): Json<Action>,
) -> Result<Json<Value>> {
    // The exclusive native operation journal is the workspace ownership fence.
    s.journal_operation(None)?;
    match action {
        Action::Enter => s.first_run.inner.lock().unwrap().entered = true,
        Action::Enroll { identity, items } => {
            if items.is_empty() || items.len() > LIMIT {
                return Err(ApiError::invalid("请先选择 1 至 64 项扩展"));
            }
            let plan = s.first_run_plan(&app, false).await?;
            if plan["identity"] != identity {
                return Err(state_error("工作区或清单已改变，请重新审阅"));
            }
            let offers = plan["deferred"].as_array().unwrap();
            let mut seen = BTreeSet::new();
            let mut rows = Vec::new();
            for i in items {
                let offer = offers
                    .iter()
                    .find(|o| {
                        o["key"] == i.key && o["review"] == i.review && o["selectable"] == true
                    })
                    .ok_or_else(|| state_error("扩展来源或清单已改变，请重新选择"))?;
                if !seen.insert(i.key.clone()) {
                    return Err(ApiError::invalid("重复的扩展选择"));
                }
                rows.push(Row {
                    key: i.key,
                    pin: i.review,
                    status: if offer["ready"] == true {
                        Phase::Complete
                    } else {
                        Phase::Queued
                    },
                    attempts: 0,
                    next_at: 0,
                    reason: String::new(),
                    operation: None,
                    run: None,
                });
            }
            s.first_run.edit(|save| {
                if save.rows.iter().any(|r| r.operation.is_some()) {
                    return Err(state_error("请先暂停当前下载并等待回执"));
                }
                *save = Saved {
                    version: 1,
                    workspace: identity,
                    paused: false,
                    rows,
                };
                Ok(())
            })?;
        }
        Action::Pause | Action::Resume => {
            s.first_run.edit(|save| {
                if save.workspace.is_empty() {
                    return Err(state_error("请先选择并确认扩展资源"));
                }
                save.paused = matches!(action, Action::Pause);
                Ok(())
            })?;
        }
        Action::Priority { key } => {
            s.first_run.edit(|save| {
                let p = save
                    .rows
                    .iter()
                    .position(|r| r.key == key && r.pending())
                    .ok_or_else(|| state_error("扩展不在待下载队列"))?;
                let item = save.rows.remove(p);
                save.rows.insert(0, item);
                Ok(())
            })?;
        }
        Action::Retry { key } => {
            s.first_run.edit(|save| {
                let r = save
                    .rows
                    .iter_mut()
                    .find(|r| {
                        r.key == key
                            && matches!(r.status, Phase::Blocked | Phase::Backoff)
                            && r.operation.is_none()
                    })
                    .ok_or_else(|| state_error("扩展没有可重试的已终止操作"))?;
                r.attempts = 0;
                r.status = Phase::Queued;
                r.next_at = 0;
                r.reason.clear();
                Ok(())
            })?;
        }
    }
    s.kick_first_run(app);
    Ok(Json(s.first_run_queue_view()))
}
