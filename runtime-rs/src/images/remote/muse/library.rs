use super::*;
use flate2::{Decompress, FlushDecompress, Status, read::DeflateDecoder};
use rusqlite::OpenFlags;
use std::io::Read;

const RECIPE_DATABASE: &str = "remote-scene-recipes.sqlite";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SceneRecipe {
    sources: Vec<[String; 2]>,
    anima: Value,
    anima_with_lora: Option<Value>,
    anima_lora_source: Option<[String; 2]>,
    moss: Value,
    #[serde(default)]
    krea2: Option<Value>,
}

pub(super) fn unavailable() -> ApiError {
    ApiError::new(503, "SCENE_RECIPES_UNAVAILABLE", "远程资料未安装，请同步桌面端")
}

pub(super) fn open_bundled_library(config: &crate::config::Config) -> Result<Connection> {
    let db = Connection::open_with_flags(
        config.app_root.join(RECIPE_DATABASE),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| unavailable())?;
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if !matches!(version, 3 | 4) {
        return Err(unavailable());
    }
    Ok(db)
}

fn apply_recipe_patch(base: &mut Value, patch: Value) -> Result<()> {
    match (base, patch) {
        (Value::String(text), Value::Object(mut map)) if map.len() == 1 && map.contains_key("$s") => {
            let Some(Value::Array(parts)) = map.remove("$s") else {
                return Err(unavailable());
            };
            if parts.len() != 3 {
                return Err(unavailable());
            }
            let start = parts[0].as_u64().ok_or_else(unavailable)? as usize;
            let end = parts[1].as_u64().ok_or_else(unavailable)? as usize;
            let middle = parts[2].as_str().ok_or_else(unavailable)?;
            if start > end
                || end > text.len()
                || !text.is_char_boundary(start)
                || !text.is_char_boundary(end)
            {
                return Err(unavailable());
            }
            let next_len = start + middle.len() + (text.len() - end);
            if next_len > 131072 {
                return Err(unavailable());
            }
            let mut replaced = String::with_capacity(next_len);
            replaced.push_str(&text[..start]);
            replaced.push_str(middle);
            replaced.push_str(&text[end..]);
            *text = replaced;
            Ok(())
        }
        (Value::Object(base_map), Value::Object(patch_map)) => {
            for (key, value) in patch_map {
                match base_map.get_mut(&key) {
                    Some(existing) => apply_recipe_patch(existing, value)?,
                    None => {
                        base_map.insert(key, value);
                    }
                }
            }
            Ok(())
        }
        (target, replacement) => {
            *target = replacement;
            Ok(())
        }
    }
}

pub(super) fn open_catalog(config: &crate::config::Config) -> Result<crate::catalog::Catalog> {
    crate::catalog::Catalog::open_readonly(crate::catalog::Options::from_config(config))
}

fn wardrobe_entry<T>(
    db: &Connection,
    id: &str,
    read: impl FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Result<Option<T>> {
    Ok(db.query_row("SELECT * FROM studio_wardrobe WHERE id=?1", [id], read).optional()?)
}

pub(super) fn studio_outfit_tags(db: &Connection, id: &str) -> Result<Option<(String, String)>> {
    wardrobe_entry(db, id, |row| Ok((row.get("character")?, row.get("tags")?)))
}

pub(super) fn qualified_outfit_id(character: &str, outfit: &str) -> String {
    if outfit.contains('/') { outfit.to_owned() } else { format!("{character}/{outfit}") }
}

pub(super) enum CharacterId<'a> {
    Exact(&'a str),
    Cast(&'a str),
}

impl CharacterId<'_> {
    pub(super) fn record(self, catalog: &crate::catalog::Catalog) -> Result<huiyu_catalog::catalog::Record> {
        let get = |id: &str| catalog.get("character", id);
        let raw = match self {
            Self::Exact(id) => return get(id),
            Self::Cast(raw) => raw,
        };
        let resolved = catalog.remote_character_id(raw)?;
        match get(&resolved) {
            Err(error)
                if error.code == "CATALOG_NOT_FOUND"
                    || (resolved == raw && error.code == "INVALID_REQUEST") =>
            {
                let id = catalog.cast_character_alias_id(raw)?.ok_or_else(|| {
                    ApiError::new(
                        404,
                        "CAST_CHARACTER_NOT_FOUND",
                        format!("未找到角色 {raw}，请先用 catalog --kind character 确认角色 ID"),
                    )
                })?;
                get(&id)
            }
            result => result,
        }
    }
}

pub(super) fn identity_prose(data: &Value, style: text::Prose) -> Option<String> {
    data["popular"]["identityProse"]
        .as_str()
        .and_then(text::nonempty)
        .map(|text| style.identity_without_outfit(text))
}

pub(super) fn display_name(data: &Value) -> Option<&str> {
    data["popular"]["displayName"].as_str().or_else(|| data["profile"]["name"].as_str())
}

pub(super) fn scene_record(
    catalog: &crate::catalog::Catalog,
    kind: Option<&str>,
    id: &str,
) -> Result<huiyu_catalog::catalog::Record> {
    match kind {
        Some(kind @ ("scene" | "blueprint")) => catalog.get(kind, id),
        Some("prompt") | None => catalog.get("scene", id).or_else(|_| {
            catalog.get("blueprint", id).map_err(|_| {
                ApiError::new(404, "SCENE_RECIPE_NOT_FOUND", format!("未找到目录场景或蓝图 {id}"))
            })
        }),
        Some(_) => Err(ApiError::invalid(
            "多角色同框仅支持搭配 scene 或 blueprint 目录场景，不能与 outfit/manga 混用",
        )),
    }
}

pub(super) fn scene_caption<'a>(data: &'a Value, order: [&str; 2]) -> Option<&'a str> {
    order.into_iter().find_map(|key| data[key].as_str()).and_then(text::nonempty)
}

pub(super) fn adult_scene_prose(data: &Value) -> Option<&str> {
    (data["adult"] == true).then(|| data["nsfwProse"].as_str().and_then(text::nonempty)).flatten()
}

pub(super) fn recommended_size(data: &Value) -> Option<(u64, u64)> {
    data["recommendedSize"].as_str().and_then(submission::parse_size)
}

pub(super) fn studio_wardrobe(
    config: &crate::config::Config,
    query: &crate::catalog::Query,
) -> Result<Vec<Value>> {
    let db = open_bundled_library(config)?;
    let mut statement = db.prepare(
        "SELECT id,character,title,terms FROM studio_wardrobe
         WHERE (?1='' OR character=?1) ORDER BY rowid",
    )?;
    let groups = huiyu_core::search_semantics::expand_query(&query.search, query.semantic);
    let mut results = Vec::new();
    let mut rows = statement.query([query.character.as_str()])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let character: String = row.get(1)?;
        let title: String = row.get(2)?;
        let terms: String = row.get(3)?;
        if !groups.is_empty() {
            let title_lower = title.to_lowercase();
            let haystack = format!("{title_lower} {}", terms.to_lowercase());
            if huiyu_core::search_semantics::score_text(&haystack, Some(&title_lower), &groups)
                .is_none()
            {
                continue;
            }
        }
        results.push(json!({"id":id, "characterId":character,
            "title":title, "kind":"outfit", "category":"Clothing", "rating":"Unrated"}));
    }
    Ok(results)
}

pub(super) struct RecipeLibrary {
    pub(super) db: Connection,
    version: i64,
    pub(super) catalog: crate::catalog::Catalog,
    snapshots: PathBuf,
    loras: PathBuf,
}

impl RecipeLibrary {
    pub(super) fn new(config: &crate::config::Config, loras: PathBuf) -> Result<Self> {
        let db = open_bundled_library(config)?;
        let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        Ok(Self {
            db,
            version,
            catalog: open_catalog(config)?,
            snapshots: config.app_root.join("data/catalog"),
            loras,
        })
    }

    pub(super) fn guest_default_outfit(&self, character: &str) -> Result<String> {
        if let Some(id) = self.catalog.default_outfit_id(character)? {
            return Ok(id);
        }
        self.db
            .query_row(
                "SELECT id FROM studio_wardrobe WHERE character=?1 ORDER BY rowid LIMIT 1",
                [character],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| {
                ApiError::new(
                    404,
                    "GUEST_CHARACTER_RECIPE_MISSING",
                    "该角色暂未同步出图配方，请选择她的场景蓝图",
                )
            })
    }

    fn kind(&self, requested: Option<&str>, id: &str) -> Result<String> {
        if id.is_empty() || id.len() > 180 {
            return Err(ApiError::invalid("请选择目录返回的场景或蓝图 ID"));
        }
        match requested {
            Some(kind @ ("scene" | "blueprint" | "outfit")) => Ok(kind.to_owned()),
            Some(_) => Err(ApiError::invalid("出图类型须为 scene、blueprint、outfit 或 prompt")),
            None => self
                .db
                .query_row(
                    "SELECT kind FROM recipes WHERE kind IN ('scene','blueprint','outfit') AND id=?1
                ORDER BY CASE kind WHEN 'scene' THEN 0 WHEN 'blueprint' THEN 1 ELSE 2 END LIMIT 1",
                    [id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(recipe_missing),
        }
    }

    fn read(&self, kind: &str, id: &str, outfit: Option<&str>) -> Result<SceneRecipe> {
        let bytes: Vec<u8> = self
            .db
            .query_row("SELECT recipe FROM recipes WHERE kind=?1 AND id=?2", [kind, id], |row| row.get(0))
            .optional()?
            .ok_or_else(recipe_missing)?;
        if self.version == 4 {
            if bytes.len() > 131072 {
                return Err(unavailable());
            }
            if let Some(outfit) = outfit {
                let alternate: Vec<u8> = self
                    .db
                    .query_row(
                        "SELECT recipe FROM outfit_overrides WHERE kind=?1 AND scene=?2 AND outfit=?3",
                        [kind, id, outfit],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or_else(|| {
                        ApiError::new(
                            422,
                            "OUTFIT_INCOMPATIBLE",
                            "这套服装不能用于该场景，请选同一角色的完整服装 ID；多人和无角色场景需要保留原配方",
                        )
                    })?;
                if alternate.len() > 131072 {
                    return Err(unavailable());
                }
                let mut base: Value = serde_json::from_slice(&bytes)?;
                let patch: Value = serde_json::from_slice(&alternate)?;
                apply_recipe_patch(&mut base, patch)?;
                return Ok(serde_json::from_value(base)?);
            }
            return Ok(serde_json::from_slice(&bytes)?);
        }
        let mut decoded = Vec::new();
        DeflateDecoder::new(bytes.as_slice()).take(131073).read_to_end(&mut decoded)?;
        if decoded.len() > 131072 {
            return Err(unavailable());
        }
        if let Some(outfit) = outfit {
            let alternate: Vec<u8> = self
                .db
                .query_row(
                    "SELECT recipe FROM outfit_overrides WHERE kind=?1 AND scene=?2 AND outfit=?3",
                    [kind, id, outfit],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| {
                    ApiError::new(
                        422,
                        "OUTFIT_INCOMPATIBLE",
                        "这套服装不能用于该场景，请选同一角色的完整服装 ID；多人和无角色场景需要保留原配方",
                    )
                })?;
            let mut reader = Decompress::new(false);
            reader.set_dictionary(&decoded).map_err(|_| unavailable())?;
            let mut replacement = Vec::with_capacity(131073);
            if reader
                .decompress_vec(&alternate, &mut replacement, FlushDecompress::Finish)
                .map_err(|_| unavailable())?
                != Status::StreamEnd
                || replacement.len() > 131072
            {
                return Err(unavailable());
            }
            decoded = replacement;
        }
        Ok(serde_json::from_slice(&decoded)?)
    }

    pub(super) fn prepare(
        &self,
        scene: SceneSelection,
        default_model: Option<&str>,
    ) -> Result<PreparedScene> {
        if scene.uses_prompt_only_fields() {
            return Err(ApiError::invalid(
                "negative、steps、cfg、角色 LoRA、layout、referenceImages 和漫画处理参数需要与自定义 prompt/manga 一起使用；目录出图支持 width/height、Anima 底图/蒙版和 Krea 2 styleLoraId",
            ));
        }
        let (kind, id, outfit) = match (scene.id.as_deref(), scene.outfit_id.as_deref()) {
            (Some(id), outfit) => (self.kind(scene.kind.as_deref(), id)?, id, outfit),
            (None, Some(id)) if matches!(scene.kind.as_deref(), None | Some("outfit")) => {
                ("outfit".into(), id, None)
            }
            _ => {
                return Err(ApiError::invalid("请指定目录 id、独立 outfitId 或自定义 prompt"));
            }
        };
        if id.is_empty()
            || id.len() > 180
            || outfit.is_some_and(|id| id.is_empty() || id.len() > 180)
            || (kind == "outfit" && outfit.is_some())
        {
            return Err(ApiError::invalid("请选择目录返回的场景、蓝图或服装 ID"));
        }
        let model = scene.model_id.as_deref().or(default_model).unwrap_or(ANIMA);
        let adapter_spec = generation::native::adapters::model(model);
        let family = match model {
            ANIMA => "anima",
            "moss-miaomiao-base-v1.0" | "moss-miaomiao-base-v1.1" => "moss-image",
            _ => match adapter_spec.and_then(|m| m["family"].as_str()) {
                Some("anima") => "anima",
                Some("moss-image") => "moss-image",
                Some("krea2") => "krea2",
                _ => {
                    return Err(ApiError::invalid(
                        "按目录 ID 出图支持 MiaoMiao Anima（含免 Python sd.cpp 版）、MOSS（含免 Python sd.cpp 版）与已登记的原生 Krea 2",
                    ));
                }
            },
        };
        if scene.has_edit_fields() && family != "anima" {
            return Err(ApiError::invalid("目录出图的参考底图、蒙版和构图控制仅适用于 Anima"));
        }
        let (max_seed, variants) = submission::limits(&scene, model, family)?;
        let mut recipe = self.read(&kind, id, outfit)?;
        let lora_supported = adapter_spec.is_none_or(|m| m["lora"] != false);
        let candidate = recipe.anima_with_lora.take().filter(|binding| {
            family == "anima"
                && lora_supported
                && binding["loraId"]
                    .as_str()
                    .and_then(catalog::lora)
                    .and_then(|lora| lora["file"].as_str())
                    .and_then(|file| generation::native::resources::file(&self.loras, file, false))
                    .is_some()
        });
        if candidate.is_some()
            && let Some(source) = recipe.anima_lora_source
        {
            recipe.sources.push(source);
        }
        if !self.catalog.matches_bundled_records(&self.snapshots, &recipe.sources)? {
            return Err(ApiError::new(
                409,
                "SCENE_RECIPE_CHANGED",
                "本机场景、角色或服装已经修改，请在画室使用当前内容出图",
            ));
        }
        let mut payload = match family {
            "anima" => candidate.unwrap_or(recipe.anima),
            "krea2" => match recipe.krea2.take() {
                Some(krea_payload) => krea_payload,
                None => krea::build_catalog_payload(self, &kind, id, outfit, model, &recipe.anima)?,
            },
            _ => recipe.moss,
        };
        let fields = payload.as_object_mut().ok_or_else(unavailable)?;
        fields.insert("modelId".into(), json!(model));
        if let Some(spec) = adapter_spec {
            if family == "krea2" {
                fields.insert("steps".into(), spec["steps"].clone());
                fields.insert("cfg".into(), spec["cfg"].clone());
            } else if family == "anima" {
                for key in ["steps", "cfg", "sampler", "scheduler"] {
                    if let Some(val) = spec.get(key) {
                        fields.insert(key.into(), val.clone());
                    }
                }
            }
        }
        scene.apply_options(&mut payload, family)?;
        let size = submission::dimensions(scene.width, scene.height)?;
        if let Some((width, height)) = size {
            if family == "moss-image" {
                layout::resize_catalog_prompt(&mut payload, width, height)?;
            }
            payload["width"] = json!(width);
            payload["height"] = json!(height);
        }
        if family == "moss-image"
            || family == "krea2"
            || adapter_spec.is_some()
            || size.is_some()
            || scene.upscale.is_some()
            || scene.has_tea_cache()
            || scene.has_styles()
            || scene.has_edit_fields()
        {
            submission::prepare_payload(&mut payload, family)?;
        }
        Ok(PreparedScene {
            cast_fusion: None,
            kind,
            id: id.to_owned(),
            family,
            model_id: model.to_owned(),
            payload,
            seed: scene.seed,
            max_seed,
            variants,
        })
    }
}

pub(super) struct PreparedScene {
    pub(super) cast_fusion: Option<crate::interrogate::fuse::FuseCastInput>,
    pub(super) kind: String,
    pub(super) id: String,
    pub(super) family: &'static str,
    pub(super) model_id: String,
    pub(super) payload: Value,
    pub(super) seed: Option<u64>,
    pub(super) max_seed: u64,
    pub(super) variants: u8,
}

pub(super) fn recipe_missing() -> ApiError {
    ApiError::new(404, "SCENE_RECIPE_NOT_FOUND", "该记录没有打包的出图配方，请确认 kind 和完整 id")
}

pub(super) mod details {
    use super::*;

    pub(in super::super) async fn recipe_detail(
        State(state): State<crate::AppState>,
        Extension(muse): Extension<Arc<Muse>>,
        Path((kind, id)): Path<(String, String)>,
    ) -> Response {
        if let Some(response) = muse.search_limit.check(false) {
            return response;
        }
        http::response(describe(&state, kind, id).await, StatusCode::OK)
    }

    pub(in super::super) async fn describe(
        state: &crate::AppState,
        kind: String,
        id: String,
    ) -> Result<Value> {
        state.host.check_running()?;
        let config = state.config.clone();
        tokio::task::spawn_blocking(move || lookup_detail(&config, &kind, &id))
            .await
            .map_err(|_| unavailable())?
    }

    fn lookup_detail(config: &crate::config::Config, kind: &str, id: &str) -> Result<Value> {
        if !matches!(kind, "character" | "scene" | "blueprint" | "outfit") || id.is_empty() || id.len() > 180
        {
            return Err(ApiError::invalid("请选择目录返回的场景、蓝图或服装 ID"));
        }
        if kind == "character" {
            let catalog = open_catalog(config)?;
            let id = catalog.remote_character_id(id)?;
            let record = CharacterId::Exact(&id).record(&catalog)?;
            let profile = &record.data["profile"];
            let popular = &record.data["popular"];
            return Ok(json!({"character": {
                "id": id, "title": profile.get("name").unwrap_or(&popular["displayName"]),
                "franchise": popular.get("franchise").unwrap_or(&profile["source"]),
                "characterTokens": popular["characterTokens"], "copyrightTokens": popular["copyrightTokens"],
                "identityTokens": popular["identityTokens"], "identityProse": popular["identityProse"],
                "visualDna": profile["visual_dna"]
            }}));
        }

        let library = RecipeLibrary::new(config, PathBuf::new())?;
        let bundled: bool = library.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM recipes WHERE kind=?1 AND id=?2)",
            [kind, id],
            |row| row.get(0),
        )?;
        let models = || if bundled { json!(recipe_models()) } else { json!([]) };
        if kind == "outfit" {
            let mut detail = if id.starts_with("studio/") {
                let (character, title, tags): (String, String, String) =
                    wardrobe_entry(&library.db, id, |row| {
                        Ok((row.get("character")?, row.get("title")?, row.get("tags")?))
                    })?
                    .ok_or_else(recipe_missing)?;
                json!({"characterId": character, "title": title, "tokens": serde_json::from_str::<Value>(&tags)?, "rating": "Unrated"})
            } else {
                let record = library.catalog.get(kind, id)?;
                let outfit = &record.data["outfit"];
                json!({
                    "characterId": record.data["characterId"], "title": outfit["name"], "tokens": outfit["tokens"],
                    "prose": outfit["prose"], "rating": library.catalog.remote_rating(kind, id)?
                })
            };
            detail["id"] = json!(id);
            detail["kind"] = json!(kind);
            detail["compatibleModels"] = models();
            return Ok(json!({"outfit": detail}));
        }
        let record = scene_record(&library.catalog, Some(kind), id)?;
        let data = &record.data;
        let (seed, source) = if let Some(seed) = data["seed"].as_u64().filter(|seed| *seed <= MAX_SEED) {
            (Some(seed % (submission::ADAPTER_MAX_SEED + 1)), Some("scene"))
        } else {
            let seed = data["audit"]["seed"]
                .as_u64()
                .filter(|seed| *seed <= MAX_SEED)
                .map(|seed| seed % (submission::ADAPTER_MAX_SEED + 1));
            (seed, seed.map(|_| "reference"))
        };
        Ok(json!({"scene": {
            "kind": kind, "id": id, "title": data["title"],
            "characterId": data.get("characterId").unwrap_or(&data["char"]), "outfitId": data["outfitId"],
            "size": data["recommendedSize"], "seed": seed, "seedSource": source,
            "variants": 1, "maxVariants": MAX_VARIANTS, "hasBundledRecipe": bundled, "compatibleModels": models()
        }}))
    }
}
