use super::super::*;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension};
use std::{collections::HashMap, net::SocketAddr, time::Duration};
use tokio::sync::{Mutex, Notify};

mod batches;
mod cast;
pub(crate) use cast::fusion_scene_is_wardrobe_free;
pub(crate) mod companion;
mod history;
mod krea;
mod layout;
mod library;
mod submission;
pub(crate) mod upscale;
use library::{PreparedScene, RecipeLibrary, details, recipe_missing, studio_wardrobe, unavailable};
use cast::text;
use submission::SceneSelection;

pub(super) const PREVIEW_PATH: &str = "/api/muse/jobs/preview";
const DRAW_BODY_BYTES: usize = 64 * 1024;

pub(crate) const ANIMA: &str = "anima-miaomiao-v1.6";
pub(crate) const ANIMA_SDCPP: &str = "anima-miaomiao-v1.6-sdcpp";
pub(crate) const MOSS_SDCPP: &str = "moss-miaomiao-base-v1.1-sdcpp";
const MAX_SEED: u64 = 9_007_199_254_740_991;
const MAX_VARIANTS: u8 = 8;
pub(super) fn krea_models() -> Vec<&'static str> {
    generation::native::adapters::manifest()["models"].as_object().unwrap().iter()
        .filter(|(_, model)| model["family"] == "krea2" && model["media"] == "image")
        .map(|(id, _)| id.as_str()).collect()
}
pub(super) fn preferred_default_anima(models_root: &std::path::Path) -> &'static str {
    if generation::native::adapters::sd_cpp_model_ready(models_root, ANIMA_SDCPP) {
        return ANIMA_SDCPP;
    }
    if let Some((id, _)) = generation::native::adapters::manifest()["models"]
        .as_object()
        .into_iter()
        .flatten()
        .find(|(id, model)| {
            model["family"] == "anima"
                && model["runner"] == "sd-cpp"
                && generation::native::adapters::sd_cpp_model_ready(models_root, id)
        })
    {
        return id.as_str();
    }
    ANIMA
}
pub(super) fn preferred_default_moss(models_root: &std::path::Path) -> &'static str {
    if generation::native::adapters::sd_cpp_model_ready(models_root, MOSS_SDCPP) {
        MOSS_SDCPP
    } else {
        "moss-miaomiao-base-v1.1"
    }
}
pub(super) fn recipe_models() -> Vec<&'static str> {
    let mut models = vec![ANIMA_SDCPP, ANIMA, MOSS_SDCPP, "moss-miaomiao-base-v1.0-sdcpp", "moss-image-base-sdcpp", "moss-miaomiao-base-v1.0", "moss-miaomiao-base-v1.1"];
    for (id, model) in generation::native::adapters::manifest()["models"].as_object().into_iter().flatten() {
        if model["media"] == "image"
            && matches!(model["family"].as_str(), Some("anima" | "moss-image" | "krea2"))
            && !models.contains(&id.as_str())
        {
            models.push(id.as_str());
        }
    }
    models
}

pub(crate) async fn guest_catalog(state: &crate::AppState, uri: &axum::http::Uri) -> Result<Value> {
    let Query(mut input) =
        Query::<Search>::try_from_uri(uri).map_err(|_| ApiError::invalid("素材查询参数无效"))?;
    if !matches!(
        input.kind.as_str(),
        "character" | "blueprint" | "scene" | "media"
    ) {
        return Err(ApiError::invalid("请选择角色或场景蓝图"));
    }
    input.page_size = input.page_size.min(40);
    lookup(state, input).await
}

pub(in crate::images) async fn guest_recipe(
    state: &crate::AppState,
    images: &Service,
    scene: Option<(String, String)>,
    character: Option<String>,
) -> Result<Value> {
    let config = state.config.clone();
    let (models_root, loras) = if images.native {
        let settings = images.backend.native_settings()?;
        (Some(settings.models_root), settings.loras_root)
    } else {
        (None, config.ai_workspace_root.join("ComfyUI/models/loras"))
    };
    tokio::task::spawn_blocking(move || {
        let library = RecipeLibrary::new(&config, loras)?;
        let (kind, id) = if let Some(scene) = scene {
            scene
        } else {
            let character = character.ok_or_else(|| ApiError::invalid("请选择角色"))?;
            ("outfit".into(), library.guest_default_outfit(&character)?)
        };
        let selection = SceneSelection {
            kind: Some(kind),
            id: Some(id),
            ..Default::default()
        };
        let default_model = models_root.as_deref().map(preferred_default_anima).unwrap_or(ANIMA);
        Ok(library.prepare(selection, Some(default_model))?.payload)
    })
    .await
    .map_err(|_| unavailable())?
}

struct Muse {
    images: Arc<Service>,
    search_limit: generation::RateLimit,
    poll_limit: generation::RateLimit,
    job_limit: generation::RateLimit,
    batch_ready: Notify,
    batch_gate: Mutex<()>,
}

pub(super) fn router(
    images: Arc<Service>,
    host: Arc<crate::host::HostAuthority>,
) -> Router<crate::AppState> {
    let muse = Arc::new(Muse {
        images,
        search_limit: generation::RateLimit::with("素材查询", 30, 500),
        poll_limit: generation::RateLimit::with("出图进度查询", 60, 100),
        job_limit: generation::RateLimit::new("场景出图"),
        batch_ready: Notify::new(),
        batch_gate: Mutex::new(()),
    });
    let worker = muse.clone();
    muse.images
        .uploads
        .spawn(async move { batches::dispatch(worker, host).await });
    Router::new()
        .route("/api/muse/catalog", get(search))
        .route(companion::OPTIONS_PATH, get(companion::remote_drawing_options))
        .route(
            "/api/muse/catalog/{kind}/{*id}",
            get(details::recipe_detail),
        )
        .route(
            "/api/muse/jobs",
            get(history::recent)
                .post(draw)
                .layer(DefaultBodyLimit::max(DRAW_BODY_BYTES)),
        )
        .route(
            PREVIEW_PATH,
            post(preview::draw_preview).layer(DefaultBodyLimit::max(DRAW_BODY_BYTES)),
        )
        .route("/api/muse/queue", get(history::queue))
        .route(
            "/api/muse/batches",
            post(batches::create).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            upscale::UPSCALE_PATH,
            post(upscale::create).layer(DefaultBodyLimit::max(upscale::MAX_BODY_BYTES)),
        )
        .route(
            "/api/muse/batches/{key}",
            get(batches::status).delete(batches::cancel_batch),
        )
        .route(
            "/api/muse/batches/{key}/{request}",
            get(batches::item_status).delete(batches::cancel_item),
        )
        .layer(Extension(muse))
}

impl Muse {
    fn store(&self) -> Result<&Arc<generation::remote_images::Store>> {
        self.images.backend.remote_store().ok_or_else(closed)
    }
}

/// Resolve just the requested slot, using the same owner, ordering and durable receipts as batch status.
pub(super) async fn batch_preview_job(
    images: &Service,
    key: &str,
    item: usize,
) -> Result<Option<(String, String)>> {
    let store = images.backend.remote_store().ok_or_else(closed)?;
    let Some(offset) = item.checked_sub(1).and_then(|n| i64::try_from(n).ok()) else {
        return Ok(None);
    };
    let batch = key.to_owned();
    let row = store
        .work(move |db, store| {
            let row = db.query_row(
                "SELECT request, family, job, status FROM muse_items
                 WHERE owner=?1 AND batch=?2 ORDER BY pos LIMIT 1 OFFSET ?3",
                rusqlite::params![store.owner, batch, offset],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            ).optional()?;
            Ok(row)
        })
        .await?;
    match row {
        Some((_, family, Some(job), _)) => Ok(Some((job, family))),
        Some((request, family, None, status)) if status == "waiting" => {
            let receipt = images
                .requests
                .status(&request, &store.owner, &family)
                .await?;
            Ok(receipt.and_then(|r| r.job_id).map(|id| (id, family)))
        }
        None if item == 1 => Ok(legacy::find_owned(images, &store.owner, key)
            .await?
            .and_then(|receipt| receipt.job_id.map(|id| (id, receipt.family)))),
        _ => Ok(None),
    }
}

#[derive(serde::Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    kind: String,
    search: String,
    character: String,
    category: String,
    rating: String,
    semantic: Option<bool>,
    sort: Option<String>,
    page: i64,
    page_size: i64,
}

impl Default for Search {
    fn default() -> Self {
        Self {
            kind: "media".into(),
            search: String::new(),
            character: String::new(),
            category: String::new(),
            rating: String::new(),
            semantic: None,
            sort: None,
            page: 1,
            page_size: 15,
        }
    }
}

async fn search(
    State(state): State<crate::AppState>,
    Extension(muse): Extension<Arc<Muse>>,
    Query(input): Query<Search>,
) -> Response {
    if let Some(response) = muse.search_limit.check(false) {
        return response;
    }
    let result = async {
        state.host.check_running()?;
        lookup(&state, input).await
    }
    .await;
    http::response(result, StatusCode::OK)
}

async fn lookup(state: &crate::AppState, input: Search) -> Result<Value> {
    let kind = match input.kind.trim() {
        "wardrobe" | "服装" => "outfit",
        "角色" => "character",
        "场景" => "media",
        kind => kind,
    };
    if !matches!(
        kind,
        "character" | "outfit" | "scene" | "blueprint" | "media"
    ) || [
        &input.search,
        &input.character,
        &input.category,
        &input.rating,
    ]
    .iter()
    .any(|value| value.chars().count() > 160)
        || input.page < 1
        || !(1..=500).contains(&input.page_size)
    {
        return Err(ApiError::invalid(
            "查询类型或分页参数无效，pageSize 须为 1–500",
        ));
    }
    let sort = input.sort.as_deref().unwrap_or("relevance");
    if !matches!(sort, "relevance" | "order" | "title" | "newest" | "updated") {
        return Err(ApiError::invalid(
            "sort 仅支持 relevance、order、title、newest 或 updated",
        ));
    }
    let config = state.config.clone();
    let mut query = crate::catalog::Query {
        kind: kind.into(),
        sort: sort.into(),
        semantic: input.semantic.unwrap_or(!input.search.trim().is_empty()),
        search: input.search,
        character: input.character,
        category: input.category,
        rating: match input.rating.trim().to_ascii_lowercase().as_str() {
            "" => "",
            "all" => "All",
            "sfw" => "SFW",
            "sensitive" => "Sensitive",
            "r15" => "R15",
            "r18" | "nsfw" => "R18",
            "unrated" => "Unrated",
            _ => {
                return Err(ApiError::invalid(
                    "rating 可用 All、SFW、Sensitive、R15、R18 或 Unrated",
                ));
            }
        }
        .into(),
        page: Some(input.page),
        page_size: Some(input.page_size),
        ..Default::default()
    };
    let facets = state.catalog_facets.clone();
    tokio::task::spawn_blocking(move || {
        let catalog = library::open_catalog(&config)?;
        let character = query.character.trim();
        query.character = match cast::studio::localized_id(character) {
            Some(id) => id.to_owned(),
            None => catalog.remote_character_id(character)?,
        };
        let wardrobe = if query.kind == "outfit"
            && matches!(query.character.as_str(), "" | "nene" | "natsume")
            && matches!(query.category.as_str(), "" | "Clothing")
            && matches!(query.rating.as_str(), "" | "Unrated")
        {
            studio_wardrobe(&config, &query)?
        } else {
            Vec::new()
        };
        let mut result = catalog.remote_lookup(&query, &facets, &wardrobe)?;
        if query.kind == "outfit" {
            let ratings = result["ratings"].as_array_mut().unwrap();
            if !ratings.contains(&json!("Unrated")) {
                ratings.push(json!("Unrated"));
            }
        }
        Ok(result)
    })
    .await
    .map_err(|_| ApiError::new(503, "CATALOG_UNAVAILABLE", "内容库查询未完成"))?
}

async fn draw(
    State(state): State<crate::AppState>,
    Extension(muse): Extension<Arc<Muse>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(mut input): Json<Value>,
) -> Response {
    if let Some(response) = muse.job_limit.check(false) {
        return response;
    }
    let result = async {
        state.host.check_running()?;
        let owner = generation::request_owner(&headers, peer, &HashMap::new());
        let key = input
            .as_object_mut()
            .and_then(|object| object.remove("requestKey"))
            .and_then(|key| key.as_str().map(str::to_owned))
            .ok_or_else(|| ApiError::invalid("请为出图提交指定 requestKey"))?;
        let input: SceneSelection = serde_json::from_value(input)
            .map_err(|error| ApiError::invalid(format!("出图参数无效：{error}")))?;
        batches::enqueue(&state, &muse, &owner, key, None, vec![input]).await
    }
    .await;
    http::response(result, StatusCode::ACCEPTED)
}

mod preview {
    use super::*;

    pub(super) async fn draw_preview(
        State(state): State<crate::AppState>,
        Extension(muse): Extension<Arc<Muse>>,
        Json(mut input): Json<Value>,
    ) -> Response {
        if let Some(response) = muse.search_limit.check(false) {
            return response;
        }
        let result = async {
            state.host.check_running()?;
            input
                .as_object_mut()
                .ok_or_else(|| ApiError::invalid("预览请求体必须是 JSON 对象"))?
                .remove("requestKey");
            let scene: SceneSelection = serde_json::from_value(input)
                .map_err(|error| ApiError::invalid(format!("出图参数无效：{error}")))?;
            let config = state.config.clone();
            let settings = muse.images.backend.native_settings()?;
            let default_model = preferred_default_anima(&settings.models_root);
            tokio::task::spawn_blocking(move || compile(&config, settings.loras_root, scene, default_model))
                .await
                .map_err(|_| unavailable())?
        }
        .await;
        http::response(result, StatusCode::OK)
    }

    fn compile(config: &crate::config::Config, loras: PathBuf, scene: SceneSelection, default_model: &str) -> Result<Value> {
        // Compile and normalize the same recipe as submission without creating a request receipt.
        let prepared = submission::prepare_batch(config, loras, vec![scene], Some(default_model))?
            .pop()
            .ok_or_else(unavailable)?;
        let payload = submission::validate_payload(&prepared.payload, prepared.family)?;
        let mut result = json!({
            "preview": true,
            "modelId": prepared.model_id,
            "family": prepared.family,
            "kind": prepared.kind,
            "id": prepared.id,
            "variants": prepared.variants,
            "width": payload["width"],
            "height": payload["height"],
            "prompt": payload["prompt"].as_str().unwrap_or_default(),
            "negative": payload["negative"].as_str().unwrap_or_default(),
        });
        for field in [
            "steps",
            "cfg",
            "sampler",
            "scheduler",
            "profileId",
            "loraId",
            "loraStrength",
            "styleLoraId",
            "styleLoraStrength",
            "styleLoras",
            "teaCache",
            "teaCacheThresh",
            "hiresFix",
            "hiresScale",
            "hiresUpscaler",
            "mossSampler",
            "mossAcceleration",
            "mossSpectrumFlexWindow",
            "mossUpscaleScale",
        ] {
            if let Some(value) = payload.get(field).filter(|value| !value.is_null()) {
                result[field] = value.clone();
            }
        }
        if prepared.family == "krea2" {
            let styles = krea_styles::selection(&payload, true)?;
            result["prompt"] = json!(krea_styles::prompt(payload["prompt"].as_str().unwrap_or_default(), &styles)?);
        }
        if let Some(seed) = prepared.seed {
            result["seed"] = json!(seed);
        }
        Ok(result)
    }
}

mod legacy {
    //! Single catalog draws used the caller's key directly as a family receipt.
    //! Those receipts survive upgrades and must never be dispatched a second time.
    use super::*;
    use crate::generation::receipts::Receipt;

    pub(super) async fn find(muse: &Muse, key: &str) -> Result<Option<Receipt>> {
        find_owned(&muse.images, &muse.store()?.owner, key).await
    }

    pub(super) async fn find_owned(
        images: &Service,
        owner: &str,
        key: &str,
    ) -> Result<Option<Receipt>> {
        let mut found = None;
        for family in ["anima", "moss-image"] {
            if let Some(receipt) = images.requests.status(key, owner, family).await? {
                if found.is_some() {
                    return Err(ApiError::new(
                        409,
                        "MUSE_KEY_AMBIGUOUS",
                        "旧请求在两个模型中用了同一编号，请使用原回执的 statusPath",
                    ));
                }
                found = Some(receipt);
            }
        }
        Ok(found)
    }

    pub(super) fn matches(receipt: &Receipt, scenes: &mut [PreparedScene]) -> bool {
        let [scene] = scenes else { return false };
        if scene.family != receipt.family || scene.variants != 1 || scene.kind == "prompt" {
            return false;
        }
        // The old single-draw route only inserted the seed when the caller supplied it.
        if let Some(seed) = scene.seed {
            scene.payload["seed"] = json!(seed);
        }
        crate::storage::json_fingerprint(&scene.payload) == receipt.fingerprint
    }

    pub(super) async fn view(muse: &Muse, receipt: Receipt) -> Result<Value> {
        let key = receipt.request_key.clone();
        let family = receipt.family.clone();
        let route = generation::remote_images::image_route(&family).unwrap();
        let direct = format!("/api/{route}/requests/{key}");
        let mut response = muse.images.receipt_value(receipt).await?;
        let job = &response["job"];
        let rejection = &response["rejected"];
        let status = job["status"].as_str().unwrap_or_else(|| {
            if rejection["code"] == "IMAGE_REQUEST_CANCELLED" {
                "cancelled"
            } else if rejection.is_object() {
                "failed"
            } else {
                "waiting"
            }
        });
        let mut item = json!({"requestKey":key,"batchKey":key,"family":family,"variant":1,
            "jobId":job["id"],"status":status,"statusPath":direct,"cancelPath":direct});
        for field in [
            "modelId",
            "seed",
            "progress",
            "progressText",
            "resultAvailable",
            "resultUrl",
            "resultBytes",
            "resultSha256",
            "generationMs",
            "finishedAt",
            "code",
            "error",
        ] {
            item[field] = job[field].clone();
        }
        if rejection.is_object() {
            item["code"] = rejection["code"].clone();
            item["error"] = rejection["message"].clone();
        }
        response["createdAt"] = job["createdAt"].clone();
        response["batchKey"] = json!(key);
        response["statusPath"] = json!(format!("/api/muse/batches/{key}"));
        response["cancelPath"] = json!(direct);
        response["items"] = json!([item]);
        Ok(response)
    }
}
