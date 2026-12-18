use super::*;
use std::path::PathBuf;

/// The two real Comfy image providers share execution, while each compiler owns
/// its complete normalized input, exact graph, resource list and output scope.
pub struct ComfyPlan {
    pub input: Arc<Value>,
    pub workflow: Value,
    pub metadata: Value,
    pub resources: Vec<PathBuf>,
    pub family: &'static str,
    pub namespace: &'static str,
    pub route_base: &'static str,
    pub output_prefix: &'static str,
    pub media_kind: MediaKind,
    pub output_node: &'static str,
    pub timeout: Duration,
    pub retention: Duration,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Video,
}
pub(super) enum Execution {
    Comfy(Box<ComfyPlan>),
    Native(Box<native::Plan>),
}
impl Execution {
    pub fn provider(&self) -> &'static str {
        match self {
            Self::Comfy(_) => "comfy",
            Self::Native(_) => "native",
        }
    }
    pub fn input(&self) -> Arc<Value> {
        match self {
            Self::Comfy(plan) => plan.input.clone(),
            Self::Native(plan) => plan.input.clone(),
        }
    }
    pub fn route_base(&self) -> &str {
        match self {
            Self::Comfy(plan) => plan.route_base,
            Self::Native(plan) if plan.input["mediaKind"] == "video" => "/api/video",
            Self::Native(plan) => match plan.input["family"].as_str() {
                Some("krea2") => "/api/creative",
                Some("qwen-image") => "/api/qwen",
                Some("keyframe") => "/api/keyframe",
                Some("moss-image") => "/api/moss",
                Some("manga-screen") => "/api/manga",
                Some("wan2.2") => "/api/video",
                _ => "/api/anima",
            },
        }
    }
}
pub(super) fn wai(frozen: Value, config: &Config) -> Result<ComfyPlan> {
    use serde::Deserialize;
    let input = Input::deserialize(&frozen)
        .map_err(|_| ApiError::new(409, "TASK_RESUME_UNSAFE", "已保存的生成参数不能恢复"))?;
    let root = config.ai_workspace_root.join("ComfyUI/models");
    let mut resources = vec![root.join("checkpoints").join(constants::CHECKPOINT)];
    resources.extend(input.loras.iter().map(|l| root.join("loras").join(&l.file)));
    Ok(ComfyPlan {
        workflow: workflow::build(&input)?,
        metadata: jobs::wai_metadata(&input),
        input: frozen.into(),
        resources,
        family: "sd",
        namespace: "wai",
        route_base: "/api/generation",
        output_prefix: "wai_app",
        media_kind: MediaKind::Image,
        output_node: "10",
        timeout: Duration::from_secs(10 * 60),
        retention: Duration::from_secs(30 * 60),
    })
}
impl Service {
    pub fn for_images(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
    ) -> Result<Self> {
        Ok(Self::image_scope(config, transport, shutdown)?.finish(RuntimePorts::default()))
    }

    pub fn image_scope(config: Config, transport: LocalUpstream, shutdown: CancellationToken) -> Result<ScopeBuilder> {
        Self::with_scope(config, transport, shutdown, Scope::Images, None)
    }
    pub fn for_video(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
        native: super::NativeBootstrap,
    ) -> Result<Self> {
        Self::video_with_ports(config, transport, shutdown, native, RuntimePorts::default())
    }

    pub fn video_with_ports(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
        native: super::NativeBootstrap,
        ports: RuntimePorts,
    ) -> Result<Self> {
        Ok(Self::with_scope(config, transport, shutdown, Scope::Video, Some(native))?.finish(ports))
    }
    pub async fn prepare_comfy(
        &self,
        plan: ComfyPlan,
        cancel: CancellationToken,
    ) -> Result<Prepared> {
        if self.inner.closed.load(Ordering::Relaxed) || self.inner.cancel.is_cancelled() {
            return Err(closed());
        }
        let permit = self
            .inner
            .admission
            .clone()
            .try_acquire_owned()
            .map_err(|_| match self.inner.scope {
                Scope::Video => {
                    ApiError::new(429, "VIDEO_QUEUE_FULL", "视频队列已满，请等待当前任务完成")
                }
                _ => ApiError::new(429, "ANIMA_QUEUE_FULL", "Anima 队列已满，请稍后再试"),
            })?;
        let work = async {
            for file in &plan.resources {
                if !tokio::fs::metadata(file).await.is_ok_and(|m| m.is_file()) {
                    return Err(ApiError::new(
                        503,
                        if matches!(self.inner.scope, Scope::Video) {
                            "VIDEO_MODEL_UNAVAILABLE"
                        } else {
                            "ANIMA_RESOURCE_UNAVAILABLE"
                        },
                        "所选生成模型或输入资源不可用",
                    ));
                }
            }
            let gpu = self.inner.native.comfy_handoff().await?;
            let control = self.inner.control();
            if let Some(control) = control {
                control.ensure_comfy(&cancel).await?;
            } else if !probe::comfy_status(&self.inner, &cancel).await {
                return Err(ApiError::new(503, "COMFY_UNAVAILABLE", "ComfyUI 不可用"));
            }
            if optional_nodes::requested(&plan.workflow) {
                let nodes =
                    optional_nodes::status(&self.inner, &cancel, Some(&plan.workflow)).await;
                optional_nodes::validate(&plan.workflow, &nodes)?;
            }
            Ok(Prepared {
                input: plan.input.as_ref().clone(),
                execution: Execution::Comfy(Box::new(plan)),
                permit,
                gpu: Some(gpu),
            })
        };
        tokio::select! {result=work=>result,_=cancel.cancelled()=>Err(ApiError::new(499,"ABORT_ERR","生成请求已取消")),_=self.inner.cancel.cancelled()=>Err(closed())}
    }
    pub async fn comfy_optional_status(&self) -> Value {
        optional_nodes::status(&self.inner, &self.inner.cancel, None).await
    }
    pub async fn comfy_online(&self) -> bool {
        probe::comfy_status(&self.inner, &self.inner.cancel).await
    }
    pub fn pending(&self) -> usize {
        if self.inner.native_images {
            return self.inner.native.pending();
        }
        self.inner.scope.capacity() - self.inner.admission.available_permits()
    }
    pub async fn family_allowed(&self, id: &str, owner: &str, family: &str) -> Result<()> {
        snapshots::initialize(self.inner.clone()).await?;
        let state = self.inner.state.lock().await;
        let current = state
            .jobs
            .get(id)
            .filter(|j| j.owner == owner)
            .and_then(|j| j.input["family"].as_str());
        let lost = state
            .lost
            .get(id)
            .filter(|j| j.owner == owner)
            .and_then(|j| j.family.as_deref());
        if current.or(lost) == Some(family) {
            Ok(())
        } else {
            Err(ApiError::new(404, "JOB_NOT_FOUND", "生成任务不存在"))
        }
    }
}

mod optional_nodes {
    use super::*;

    const AUTOMATIC_MASK: &[&str] = &["AP_CLIPSeg_TextMask"];
    const KREA: &[&str] = &["ConditioningKrea2Rebalance", "ComfyUI-Krea2T-Enhancer"];

    async fn available(inner: &Inner, name: &str, cancel: &CancellationToken) -> Option<bool> {
        let info = inner
            .json(
                reqwest::Method::GET,
                &format!("/object_info/{name}"),
                None,
                Duration::from_secs(5),
                cancel,
            )
            .await
            .ok()?;
        let nodes = info.as_object()?;
        // Comfy returns {} for an absent class; HTTP/shape failures stay unknown.
        if nodes.is_empty() {
            Some(false)
        } else if nodes.len() == 1 && nodes.get(name)?["input"].is_object() {
            Some(true)
        } else {
            None
        }
    }

    fn readiness(required: &[&str], states: &[Option<bool>]) -> Value {
        let known = states.iter().all(Option::is_some);
        let missing: Vec<_> = required
            .iter()
            .zip(states)
            .filter_map(|(name, state)| (known && *state == Some(false)).then_some(*name))
            .collect();
        json!({"state":if !known{"unknown"}else if missing.is_empty(){"ready"}else{"missing"},"required":required,"missing":missing})
    }

    pub(super) async fn status(
        inner: &Inner,
        cancel: &CancellationToken,
        workflow: Option<&Value>,
    ) -> Value {
        // Admission queries only the selected groups; the control panel queries all.
        // Required classes stay fresh without enumerating all installed nodes.
        let mask_selected = workflow.is_none_or(|workflow| selected(workflow, AUTOMATIC_MASK));
        let krea_selected = workflow.is_none_or(|workflow| selected(workflow, KREA));
        let (mask, rebalance, enhancer) = tokio::join!(
            async {
                if mask_selected {
                    available(inner, AUTOMATIC_MASK[0], cancel).await
                } else {
                    None
                }
            },
            async {
                if krea_selected {
                    available(inner, KREA[0], cancel).await
                } else {
                    None
                }
            },
            async {
                if krea_selected {
                    available(inner, KREA[1], cancel).await
                } else {
                    None
                }
            },
        );
        json!({"automaticMask":readiness(AUTOMATIC_MASK,&[mask]),"krea2":readiness(KREA,&[rebalance,enhancer])})
    }

    pub(super) fn requested(workflow: &Value) -> bool {
        selected(workflow, AUTOMATIC_MASK) || selected(workflow, KREA)
    }

    fn selected(workflow: &Value, names: &[&str]) -> bool {
        workflow
            .as_object()
            .into_iter()
            .flat_map(|graph| graph.values())
            .any(|node| {
                node["class_type"]
                    .as_str()
                    .is_some_and(|name| names.contains(&name))
            })
    }

    pub(super) fn validate(workflow: &Value, status: &Value) -> Result<()> {
        for (key, names, label) in [
            ("automaticMask", AUTOMATIC_MASK, "文字自动蒙版"),
            ("krea2", KREA, "Krea 2"),
        ] {
            if !selected(workflow, names) || status[key]["state"] == "ready" {
                continue;
            }
            let message = if status[key]["state"] == "missing" {
                let missing = status[key]["missing"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("、");
                format!(
                    "{label}缺少 ComfyUI 节点：{missing}。当前一键准备包不包含这些扩展，也没有已登记的固定安装来源；请在控制面板核对所用环境。文字蒙版可改用手绘遮罩。"
                )
            } else {
                format!(
                    "{label}的 ComfyUI 节点尚未确认，未提交生成。请到控制面板确认服务已启动后重新检查；文字蒙版可改用手绘遮罩。"
                )
            };
            return Err(ApiError::new(
                409,
                "COMFY_OPTIONAL_NODES_UNAVAILABLE",
                message,
            ));
        }
        Ok(())
    }
}
