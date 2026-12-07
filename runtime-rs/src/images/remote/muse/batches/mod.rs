mod lifecycle;

use super::*;

pub(super) const MAX_BATCH: usize = 16;
const MAX_WAITING: i64 = 64;

pub(super) use enqueue::{create, enqueue, enqueue_prepared};
pub(super) use lifecycle::{cancel_batch, cancel_item, dispatch, item_status, status, view};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Batch {
    pub(super) request_key: String,
    model_id: Option<String>,
    variants: Option<u8>,
    seed: Option<u64>,
    width: Option<u64>,
    height: Option<u64>,
    upscale: Option<submission::Upscale>,
    tea_cache: Option<bool>,
    tea_cache_thresh: Option<f64>,
    moss_sampler: Option<String>,
    moss_acceleration: Option<String>,
    moss_spectrum_flex_window: Option<f64>,
    steps: Option<u64>,
    cfg: Option<f64>,
    sampler: Option<String>,
    scheduler: Option<String>,
    #[serde(alias = "imageId")]
    init_image: Option<String>,
    reference_images: Option<Vec<String>>,
    denoising_strength: Option<f64>,
    mask_image: Option<String>,
    mask_prompt: Option<String>,
    mask_threshold: Option<f64>,
    grow_mask_by: Option<u64>,
    style_lora_id: Option<String>,
    style_lora_strength: Option<f64>,
    style_loras: Option<Vec<krea_styles::Style>>,
    sketch_control: Option<Value>,
    regions: Option<Vec<Value>>,
    layout: Option<Value>,
    cast: Option<Vec<cast::CastMemberInput>>,
    #[serde(alias = "castFormation")]
    formation: Option<String>,
    #[serde(alias = "sceneInteraction", alias = "relations", alias = "relation")]
    interaction: Option<cast::InteractionInput>,
    reference_caption: Option<String>,
    reference_tags: Option<Vec<String>>,
    reference_layout: Option<Value>,
    reference_identity_terms: Option<Vec<String>>,
    #[serde(default, alias = "items")]
    scenes: Vec<SceneSelection>,
    #[serde(default)]
    ids: Vec<String>,
}

impl Batch {
    pub(super) fn selections(mut self) -> Result<(Option<String>, Vec<SceneSelection>)> {
        if !self.ids.is_empty() && !self.scenes.is_empty() {
            return Err(ApiError::invalid(
                "请用 ids 提交目录 ID，或用 items 为每项指定参数",
            ));
        }
        self.scenes
            .extend(self.ids.into_iter().map(|id| SceneSelection {
                id: Some(id),
                ..Default::default()
            }));
        if self.style_lora_id.is_some() || self.style_loras.is_some() {
            let styles = krea_styles::fields(self.style_lora_id.as_deref(), self.style_lora_strength, self.style_loras.as_deref());
            krea_styles::selection(&styles, true)?;
        } else if let Some(weight) = self.style_lora_strength {
            validation::number(&json!(weight), "styleLoraStrength", -2., 2., false)?;
        }
        let default_size = submission::dimensions(self.width, self.height)?;
        fn fill<T: Clone>(dst: &mut Option<T>, src: &Option<T>) {
            if dst.is_none() {
                dst.clone_from(src);
            }
        }
        for scene in &mut self.scenes {
            scene.variants = scene.variants.or(self.variants);
            scene.seed = scene.seed.or(self.seed);
            scene.upscale = scene.upscale.or(self.upscale);
            scene.tea_cache = scene.tea_cache.or(self.tea_cache);
            scene.tea_cache_thresh = scene.tea_cache_thresh.or(self.tea_cache_thresh);
            fill(&mut scene.moss_sampler, &self.moss_sampler);
            fill(&mut scene.moss_acceleration, &self.moss_acceleration);
            scene.moss_spectrum_flex_window = scene
                .moss_spectrum_flex_window
                .or(self.moss_spectrum_flex_window);
            scene.steps = scene.steps.or(self.steps);
            scene.cfg = scene.cfg.or(self.cfg);
            fill(&mut scene.sampler, &self.sampler);
            fill(&mut scene.scheduler, &self.scheduler);
            fill(&mut scene.init_image, &self.init_image);
            fill(&mut scene.reference_images, &self.reference_images);
            scene.denoising_strength = scene.denoising_strength.or(self.denoising_strength);
            fill(&mut scene.mask_image, &self.mask_image);
            fill(&mut scene.mask_prompt, &self.mask_prompt);
            scene.mask_threshold = scene.mask_threshold.or(self.mask_threshold);
            scene.grow_mask_by = scene.grow_mask_by.or(self.grow_mask_by);
            if scene.style_lora_id.is_none() && scene.style_loras.is_none() {
                scene.style_lora_id.clone_from(&self.style_lora_id);
                scene.style_loras.clone_from(&self.style_loras);
                if let (Some(weight), Some(first)) = (scene.style_lora_strength,
                    scene.style_loras.as_mut().and_then(|rows| rows.first_mut())) {
                    first.strength = weight;
                }
                scene.style_lora_strength = scene.style_lora_strength.or(self.style_lora_strength);
            } else if self.style_lora_id.is_none() && self.style_loras.is_none() && scene.style_loras.is_none() {
                scene.style_lora_strength = scene.style_lora_strength.or(self.style_lora_strength);
            }
            fill(&mut scene.sketch_control, &self.sketch_control);
            fill(&mut scene.regions, &self.regions);
            fill(&mut scene.layout, &self.layout);
            fill(&mut scene.cast, &self.cast);
            fill(&mut scene.formation, &self.formation);
            fill(&mut scene.interaction, &self.interaction);
            fill(&mut scene.reference_caption, &self.reference_caption);
            fill(&mut scene.reference_tags, &self.reference_tags);
            fill(&mut scene.reference_layout, &self.reference_layout);
            fill(&mut scene.reference_identity_terms, &self.reference_identity_terms);
            if scene.width.is_none()
                && scene.height.is_none()
                && let Some((width, height)) = default_size
            {
                scene.width = Some(width);
                scene.height = Some(height);
            }
        }
        Ok((self.model_id, self.scenes))
    }
}

mod enqueue {
    use super::super::*;
    use super::{Batch, MAX_BATCH, MAX_WAITING, lifecycle};
    use futures_util::{StreamExt, stream};
    use rusqlite::params;
    use std::time::Duration;

    const FUSION_CONCURRENCY: usize = 4;
    const FUSION_BUDGET: Duration = Duration::from_secs(25);

    pub(in super::super) async fn create(
        State(state): State<crate::AppState>,
        Extension(muse): Extension<Arc<Muse>>,
        ConnectInfo(peer): ConnectInfo<SocketAddr>,
        headers: HeaderMap,
        Json(input): Json<Batch>,
    ) -> Response {
        if let Some(response) = muse.job_limit.check(false) {
            return response;
        }
        let result = async {
            state.host.check_running()?;
            let owner = generation::request_owner(&headers, peer, &HashMap::new());
            let key = input.request_key.clone();
            let (model, scenes) = input.selections()?;
            enqueue(&state, &muse, &owner, key, model, scenes).await
        }
        .await;
        http::response(result, StatusCode::ACCEPTED)
    }

    async fn verify_owned_inputs(muse: &Muse, owner: &str, prepared: &[PreparedScene]) -> Result<()> {
        let mut names: Vec<String> = prepared
            .iter()
            .flat_map(|scene| inputs::input_names(&scene.payload))
            .map(str::to_owned)
            .collect();
        names.sort_unstable();
        names.dedup();
        if names.is_empty() {
            return Ok(());
        }
        let root = inputs::root(&muse.images.config, muse.images.native);
        let cancel = muse.images.shutdown.child_token();
        let _guard = cancel.clone().drop_guard();
        const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;
        for name in names {
            if !inputs::valid_name(&name) {
                return Err(ApiError::invalid("输入图像文件名无效"));
            }
            let file = root.join(&name);
            let meta = tokio::fs::symlink_metadata(&file).await.map_err(|_| {
                ApiError::new(
                    404,
                    "TASK_INPUT_MISSING",
                    format!("找不到已上传的参考图 {name}，请先上传至对应模型 images/raw"),
                )
            })?;
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(ApiError::new(
                    400,
                    "TASK_INPUT_INVALID",
                    "输入图像不是普通文件",
                ));
            }
            if meta.len() == 0 || meta.len() > MAX_INPUT_BYTES as u64 {
                return Err(ApiError::new(
                    400,
                    "TASK_INPUT_INVALID",
                    "输入图像超过 16 MiB 限制",
                ));
            }
            let bytes = Arc::new(tokio::fs::read(&file).await?);
            if bytes.is_empty() || bytes.len() > MAX_INPUT_BYTES {
                return Err(ApiError::new(
                    400,
                    "TASK_INPUT_INVALID",
                    "输入图像超过 16 MiB 限制",
                ));
            }
            if decode::sniff(&bytes).is_none() {
                return Err(ApiError::new(
                    400,
                    "TASK_INPUT_INVALID",
                    "任务输入不是受支持的 PNG/JPEG/WebP 图像",
                ));
            }
            if !admission::owner_matches(&root, &name, bytes, owner, &cancel).await? {
                return Err(ApiError::new(
                    403,
                    "TASK_INPUT_FORBIDDEN",
                    "图像素材不属于当前所有者",
                ));
            }
        }
        Ok(())
    }

    pub(in super::super) async fn enqueue(
        state: &crate::AppState,
        muse: &Muse,
        owner: &str,
        key: String,
        model: Option<String>,
        scenes: Vec<SceneSelection>,
    ) -> Result<Value> {
        let config = &state.config;
        let count: usize = scenes
            .iter()
            .map(|s| usize::from(s.variants.unwrap_or(1).max(1)))
            .sum();
        if !(1..=MAX_BATCH).contains(&count) {
            return Err(ApiError::invalid("每批可提交 1–16 张图片，包含场景变体"));
        }
        let store = muse.store()?;
        if owner != store.owner {
            return Err(ApiError::new(
                403,
                "TASK_INPUT_FORBIDDEN",
                "远程出图需要有效的当前所有者凭据",
            ));
        }
        muse.images
            .requests
            .intent(key.clone(), owner.into(), "anima")?;
        let fingerprint = crate::storage::json_fingerprint(&json!([model, scenes]));
        let settings = muse.images.backend.native_settings()?;
        let batch_check = key.clone();
        let fp_check = fingerprint.clone();
        let already_exists = store
            .work(move |db, store| {
                match db
                    .query_row(
                        "SELECT fingerprint FROM muse_batches WHERE owner=?1 AND key=?2",
                        params![store.owner, batch_check],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                {
                    None => Ok(false),
                    Some(value) if value == fp_check => Ok(true),
                    Some(_) => Err(ApiError::new(
                        409,
                        "MUSE_BATCH_CONFLICT",
                        "此编号已用于其他出图参数；修改参数后请换一个 requestKey",
                    )),
                }
            })
            .await?;
        if already_exists {
            return lifecycle::read(muse, key, None, false).await;
        }

        let config = config.clone();
        let loras_root = settings.loras_root.clone();
        let models_root = settings.models_root.clone();
        let mut prepared = tokio::task::spawn_blocking(move || {
            let fallback = model.as_deref().unwrap_or_else(|| preferred_default_anima(&models_root));
            submission::prepare_batch(&config, loras_root, scenes, Some(fallback))
        })
        .await
        .map_err(|_| unavailable())??;

        // Best-effort Chat-API semantic fusion for multi-character MOSS cast layouts;
        // falls back silently to the deterministic Layer-1 layout when offline/unconfigured.
        if state.chat.is_some() {
            let empty_headers = HeaderMap::new();
            let cancel = muse.images.shutdown.child_token();
            let _guard = cancel.clone().drop_guard();
            let candidates = prepared.iter_mut().filter_map(|scene| {
                scene
                    .cast_fusion
                    .take()
                    .map(|input| (&mut scene.payload, input))
            });
            let work =
                stream::iter(candidates).for_each_concurrent(FUSION_CONCURRENCY, |(payload, input)| {
                    let cancel = &cancel;
                    let headers = &empty_headers;
                    async move {
                        let outcome =
                            crate::interrogate::fuse::fuse_moss_cast(state, headers, input, cancel)
                                .await;
                        if outcome.fused {
                            payload["prompt"] = json!(outcome.prompt);
                        }
                    }
                });
            let _ = tokio::time::timeout(FUSION_BUDGET, work).await;
        }

        if let Some(receipt) = legacy::find(muse, &key).await? {
            if !legacy::matches(&receipt, &mut prepared) {
                return Err(ApiError::new(
                    409,
                    "MUSE_BATCH_CONFLICT",
                    "此编号已用于其他出图参数；新任务请换一个 requestKey",
                ));
            }
            if receipt.job_id.is_some()
                || receipt.cancel_requested
                || !receipt
                    .error
                    .as_ref()
                    .is_some_and(|error| error.status == 429)
            {
                return legacy::view(muse, receipt).await;
            }
        }

        verify_owned_inputs(muse, owner, &prepared).await?;

        let needs_ultrasharp = prepared.iter().any(|scene| {
            scene.payload["hiresFix"] == true && scene.payload["hiresUpscaler"] == "4x-UltraSharp"
        });
        let needs_remacri = prepared.iter().any(|scene| {
            (scene.payload["hiresFix"] == true && scene.payload["hiresUpscaler"] == "Remacri")
                || scene.payload["mossUpscaleScale"].is_number()
        });
        enqueue_prepared(
            muse,
            owner,
            key,
            fingerprint,
            prepared,
            needs_remacri,
            needs_ultrasharp,
        )
        .await
    }

    pub(in super::super) async fn enqueue_prepared(
        muse: &Muse,
        owner: &str,
        key: String,
        fingerprint: String,
        prepared: Vec<PreparedScene>,
        needs_remacri: bool,
        needs_ultrasharp: bool,
    ) -> Result<Value> {
        let count: usize = prepared
            .iter()
            .map(|scene| usize::from(scene.variants.max(1)))
            .sum();
        if !(1..=MAX_BATCH).contains(&count) {
            return Err(ApiError::invalid("每批可提交 1–16 张图片，包含场景变体"));
        }
        let store = muse.store()?;
        if owner != store.owner {
            return Err(ApiError::new(
                403,
                "TASK_INPUT_FORBIDDEN",
                "远程出图需要有效的当前所有者凭据",
            ));
        }
        let settings = muse.images.backend.native_settings()?;
        let batch = key.clone();
        store
            .work(move |db, store| {
                let existing = |db: &Connection| -> Result<bool> {
                    match db
                        .query_row(
                            "SELECT fingerprint FROM muse_batches WHERE owner=?1 AND key=?2",
                            params![store.owner, batch],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()?
                    {
                        None => Ok(false),
                        Some(value) if value == fingerprint => Ok(true),
                        Some(_) => Err(ApiError::new(
                            409,
                            "MUSE_BATCH_CONFLICT",
                            "此编号已用于其他出图参数；修改参数后请换一个 requestKey",
                        )),
                    }
                };
                if existing(db)? {
                    return Ok(());
                }
                let upscalers = &settings.models_root;
                for (needed, name, installed) in [
                    (
                        needs_ultrasharp,
                        "4x-UltraSharp",
                        generation::native::resources::ultrasharp(upscalers),
                    ),
                    (
                        needs_remacri,
                        "Remacri",
                        generation::native::resources::remacri(upscalers),
                    ),
                ] {
                    if needed && installed.is_none() {
                        return Err(ApiError::new(
                            409,
                            "NATIVE_UPSCALER_UNAVAILABLE",
                            format!("出图机尚未安装 {name}，请先在控制室准备权重"),
                        ));
                    }
                }
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                if existing(&tx)? {
                    return Ok(());
                }
                let waiting: i64 = tx.query_row(
                    "SELECT count(*) FROM muse_items WHERE owner=?1 AND status='waiting'",
                    [&store.owner],
                    |r| r.get(0),
                )?;
                if waiting + count as i64 > MAX_WAITING {
                    return Err(ApiError::new(
                        429,
                        "MUSE_QUEUE_FULL",
                        "远程批量队列已满，请等前面的任务完成或取消等待项",
                    ));
                }
                tx.execute(
                    "INSERT INTO muse_batches(owner,key,fingerprint,created) VALUES (?1,?2,?3,?4)",
                    params![store.owner, batch, fingerprint, generation::now()],
                )?;
                let mut insert = tx.prepare(
                    "INSERT INTO muse_items(owner,batch,request,family,kind,scene,model,seed,variant,payload)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                )?;
                for (index, mut scene) in prepared.into_iter().enumerate() {
                    let source = crate::storage::json_fingerprint(&json!([store.owner, batch, index]));
                    let base = scene.seed.unwrap_or_else(|| {
                        u64::from_str_radix(&source[..15], 16).unwrap() % (scene.max_seed + 1)
                    });
                    let model = scene.model_id.clone();
                    for variant in 0..scene.variants {
                        let request = format!("muse_{source}_{variant}");
                        let seed = (base + u64::from(variant)) % (scene.max_seed + 1);
                        if scene.family != "manga-screen" {
                            scene.payload["seed"] = json!(seed);
                        }
                        insert.execute(params![
                            store.owner,
                            batch,
                            request,
                            scene.family,
                            scene.kind,
                            scene.id,
                            model,
                            seed as i64,
                            i64::from(variant) + 1,
                            scene.payload.to_string()
                        ])?;
                    }
                }
                drop(insert);
                tx.commit()?;
                Ok(())
            })
            .await?;
        muse.batch_ready.notify_one();
        lifecycle::read(muse, key, None, false).await
    }
}
