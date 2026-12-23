use super::*;
pub(super) fn editable_document(id: &str) -> bool {
    matches!(
        id,
        "curation" | "tags" | "tag-dictionary-policy" | "chat-cards"
    )
}
pub(super) fn key(kind: &str, id: &str) -> Result<()> {
    if !KINDS.contains(&kind)
        || id.is_empty()
        || id.trim() != id
        || id.len() > 240
        || id.chars().any(|c| c.is_control())
    {
        return Err(ApiError::invalid("记录类型或 ID 无效"));
    }
    Ok(())
}
fn validate_moss_boxes(value: &Value, label: &str) -> Result<()> {
    let valid_box = |box_val: &Value| -> bool {
        box_val.as_array().is_some_and(|arr| {
            arr.len() == 4
                && arr
                    .iter()
                    .all(|n| n.as_f64().is_some_and(|f| f.is_finite() && (0.0..=1.0).contains(&f)))
                && arr[0].as_f64().unwrap_or(1.0) < arr[2].as_f64().unwrap_or(0.0)
                && arr[1].as_f64().unwrap_or(1.0) < arr[3].as_f64().unwrap_or(0.0)
        })
    };
    if let Some(char_box) = value.get("mossCharacterBox")
        && !char_box.is_null()
        && !valid_box(char_box)
    {
        return Err(ApiError::invalid(format!(
            "{label} mossCharacterBox 必须为归一化 [y1, x1, y2, x2]"
        )));
    }
    if let Some(objects) = value.get("mossObjects")
        && !objects.is_null()
    {
        let Some(arr) = objects.as_array() else {
            return Err(ApiError::invalid(format!("{label} mossObjects 必须为数组")));
        };
        if arr.len() > 8 {
            return Err(ApiError::invalid(format!(
                "{label} mossObjects 最多支持 8 个道具框"
            )));
        }
        for obj in arr {
            let ok = obj.is_object()
                && obj["caption"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
                && valid_box(&obj["bbox"]);
            if !ok {
                return Err(ApiError::invalid(format!(
                    "{label} mossObjects 条目需包含非空 caption 与归一化 bbox"
                )));
            }
        }
    }
    Ok(())
}

pub(super) fn data(kind: &str, id: &str, value: &Value) -> Result<()> {
    key(kind, id)?;
    if kind == "document" {
        if !editable_document(id) {
            return Err(ApiError::invalid("此系统记录只能通过专用维护流程更新"));
        }
        if id == "chat-cards" {
            let cards = value
                .as_object()
                .ok_or_else(|| ApiError::invalid("项目聊天卡目录需要按角色 ID 编排"))?;
            let mut ids = std::collections::HashSet::new();
            for (character, card) in cards {
                crate::card::validate_catalog_card(card, character)?;
                if !ids.insert(card["id"].as_str()) {
                    return Err(ApiError::invalid("项目聊天卡 ID 重复"));
                }
            }
            return Ok(());
        }
        if (id == "tags" && !value.is_array()) || (id != "tags" && !value.is_object()) {
            return Err(ApiError::invalid("标签或策展格式无效"));
        }
        if id == "tags" {
            crate::maintenance::validation::tags(value)
                .map_err(|e| ApiError::invalid(e.message))?;
        }
        return Ok(());
    }
    if !value.is_object() {
        return Err(ApiError::invalid("内容必须是对象"));
    }
    let has = |key: &str| value[key].as_str().is_some_and(|s| !s.trim().is_empty());
    match kind {
        "character" => {
            if value["id"] != id || (!value["profile"].is_object() && !value["popular"].is_object())
            {
                return Err(ApiError::invalid("人物需要稳定 ID 和档案或提示词身份"));
            }
            for field in ["profile", "popular"] {
                if value[field].is_object() && value[field]["id"] != id {
                    return Err(ApiError::invalid("人物档案和身份 ID 必须一致"));
                }
            }
            if value["profile"].is_object() {
                let issues = crate::maintenance::contracts::profile_field_issues(&value["profile"]);
                if !issues.is_empty() {
                    return Err(ApiError::invalid(format!(
                        "character:{id}.profile: {}",
                        issues.join("；")
                    )));
                }
            }
            if value["popular"].get("outfits").is_some() {
                return Err(ApiError::invalid("服装应独立维护，不能嵌入人物身份"));
            }
            if let Some(popular) = value.get("popular") {
                for key in [
                    "displayName",
                    "originalName",
                    "franchise",
                    "identityProse",
                    "recommendedEngine",
                ] {
                    if popular[key].as_str().is_none_or(|s| s.trim().is_empty()) {
                        return Err(ApiError::invalid(format!("人物身份缺少 {key}")));
                    }
                }
                if popular["identityTokens"]
                    .as_array()
                    .is_none_or(|items| items.is_empty() || items.iter().any(|v| !v.is_string()))
                {
                    return Err(ApiError::invalid("人物身份词条无效"));
                }
            }
        }
        "outfit" => {
            if !has("characterId")
                || !value["outfit"].is_object()
                || value["outfit"]["id"].as_str().is_none_or(|s| s.is_empty())
                || id
                    != format!(
                        "{}/{}",
                        value["characterId"].as_str().unwrap(),
                        value["outfit"]["id"].as_str().unwrap()
                    )
            {
                return Err(ApiError::invalid("服装 ID 与人物关联不一致"));
            }
            if value["outfit"]["name"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
                || value["outfit"]["prose"]
                    .as_str()
                    .is_none_or(|s| s.trim().is_empty())
                || value["outfit"]["tokens"].as_array().is_none_or(|items| {
                    items.is_empty()
                        || items
                            .iter()
                            .any(|v| v.as_str().is_none_or(|s| s.is_empty()))
                })
            {
                return Err(ApiError::invalid("服装名称、描述与词条必填"));
            }
        }
        "scene" => {
            crate::maintenance::validation::validate_items(std::slice::from_ref(value))
                .map_err(|e| ApiError::invalid(e.message))?;
            if value["id"] != id
                || !has("title")
                || !has("story")
                || !has("char")
                || crate::maintenance::state::scene_number(id).is_none()
            {
                return Err(ApiError::invalid("场景 ID、标题、故事和角色必填"));
            }
            if !["nene", "natsume", "triad"].contains(&value["char"].as_str().unwrap_or("")) {
                return Err(ApiError::invalid(
                    "工作室场景使用宁宁、夏目或双人；其他人物请创建蓝图",
                ));
            }
            if !["All", "R15", "R18"].contains(&value["rating"].as_str().unwrap_or(""))
                || !value["mature"].is_boolean()
                || (value["rating"] == "R18" && value["mature"] != true)
            {
                return Err(ApiError::invalid("场景分级与 mature 不一致"));
            }
            for field in ["prompt", "negative", "animaCaption"] {
                if value.get(field).is_some_and(|v| !v.is_string()) {
                    return Err(ApiError::invalid("提示词字段必须是字符串"));
                }
            }
            validate_moss_boxes(value, "场景")?;
        }
        "blueprint" => {
            crate::maintenance::blueprints::validate_items(std::slice::from_ref(value))
                .map_err(|e| ApiError::invalid(e.message))?;
            if value["id"] != id
                || !has("title")
                || !has("characterId")
                || !value["promptProse"].is_string()
                || !value["promptTokens"].is_array()
                || !value["negativeTokens"].is_array()
            {
                return Err(ApiError::invalid("蓝图 ID、标题、角色与提示词字段不完整"));
            }
            if value.get("compositionIntent").is_some_and(|v| {
                !["single", "group", "triptych"].contains(&v.as_str().unwrap_or(""))
            }) {
                return Err(ApiError::invalid("蓝图构图类型无效"));
            }
            validate_moss_boxes(value, "蓝图")?;
            for key in ["category", "description", "recommendedSize"] {
                if !has(key) {
                    return Err(ApiError::invalid(format!("蓝图缺少 {key}")));
                }
            }
            if value.get("generatedRecipe").is_none() {
                for key in [
                    "location",
                    "action",
                    "timeOfDay",
                    "lighting",
                    "camera",
                    "mood",
                    "promptProse",
                ] {
                    if !has(key) {
                        return Err(ApiError::invalid(format!("蓝图缺少 {key}")));
                    }
                }
                if value["promptTokens"].as_array().is_none_or(Vec::is_empty) {
                    return Err(ApiError::invalid("蓝图正向词条不能为空"));
                }
            }
        }
        _ => (),
    }
    Ok(())
}
enum PinSnapshot {
    File { bytes: Vec<u8>, value: Value },
    Database(Option<Value>),
}
#[derive(Default)]
pub(super) struct PinPolicy(Option<PinSnapshot>);
fn valid_pins(value: &Value) -> Result<()> {
    if !value["scenes"].is_object() {
        return Err(ApiError::invalid("定稿保护基线无效"));
    }
    Ok(())
}
impl PinPolicy {
    pub(super) fn select(&mut self, connection: &Connection, source: &Path) -> Result<&Value> {
        if self.0.is_none() {
            let policy = source.join("data/prompt-pinned-scenes.json");
            self.0 = Some(if policy.is_file() {
                let bytes = std::fs::read(policy)?;
                let value: Value = serde_json::from_slice(&bytes)?;
                valid_pins(&value)?;
                PinSnapshot::File { bytes, value }
            } else {
                PinSnapshot::Database(None)
            });
        }
        match self.0.as_mut().unwrap() {
            PinSnapshot::File { value, .. } => Ok(value),
            PinSnapshot::Database(cached) => {
                if cached.is_none() {
                    let value: Value = serde_json::from_str(&connection.query_row::<String, _, _>(
                        "SELECT payload FROM content_records WHERE kind='document' AND id='prompt-pinned-scenes' AND deleted=0",
                        [], |row| row.get(0),
                    )?)?;
                    valid_pins(&value)?;
                    *cached = Some(value);
                }
                Ok(cached.as_ref().unwrap())
            }
        }
    }
    pub(super) fn database_changed(&mut self) {
        if let Some(PinSnapshot::Database(cached)) = self.0.as_mut() {
            *cached = None;
        }
    }
    pub(super) fn check(&self, source: &Path) -> Result<()> {
        let policy = source.join("data/prompt-pinned-scenes.json");
        let changed = match &self.0 {
            Some(PinSnapshot::File { bytes, .. }) => {
                !policy.is_file() || std::fs::read(policy)? != *bytes
            }
            Some(PinSnapshot::Database(_)) => policy.is_file(),
            None => false,
        };
        if changed {
            return Err(ApiError::new(
                409,
                "CATALOG_CONFLICT",
                "定稿保护基线在变更期间改变，请重新预览后保存",
            ));
        }
        Ok(())
    }
}
pub(super) const PINNED_FIELDS: [&str; 6] = [
    "prompt",
    "negative",
    "animaCaption",
    "recommendedSize",
    "rating",
    "mature",
];

pub(super) fn pins(
    connection: &Connection,
    source: &Path,
    policy: &mut PinPolicy,
    before: &Record,
    after: Option<&Value>,
) -> Result<()> {
    if before.kind != "scene" {
        return Ok(());
    }
    // Lazy decoding keeps the original per-record validation point. Publication
    // re-reads the source bytes, so a changed file cannot authorize this batch.
    let pins = policy.select(connection, source)?;
    if pins["scenes"].get(&before.id).is_none() {
        return Ok(());
    }
    let after =
        after.ok_or_else(|| ApiError::invalid(format!("定稿场景不能下架：{}", before.id)))?;
    for field in PINNED_FIELDS {
        if before.data.get(field) != after.get(field)
            && after.get(field) != pins["scenes"][&before.id].get(field)
        {
            return Err(ApiError::invalid(format!(
                "定稿保护拒绝修改 {}.{field}",
                before.id
            )));
        }
    }
    Ok(())
}

/// A successful write can certify the current relationship graph, not the
/// payloads. Keep these guards in sync with the predicates in relations().
/// Invalidate on all inserts/deletes (including REPLACE) and on any update
/// that could change an edge, including writes from older clients. Compare
/// outfit IDs as text to match the concatenated key, even for legacy numbers.
const RELATION_GUARDS: [&str; 3] = [
    "catalog_relations_insert AFTER INSERT ON content_records
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END",
    "catalog_relations_delete AFTER DELETE ON content_records
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END",
    "catalog_relations_update AFTER UPDATE ON content_records
     WHEN old.rowid IS NOT new.rowid OR old.kind IS NOT new.kind OR old.id IS NOT new.id
       OR old.deleted IS NOT new.deleted OR old.character_id IS NOT new.character_id
       OR (old.payload IS NOT new.payload AND CASE
           WHEN new.kind='character' THEN
               json_type(old.payload,'$.popular') IS NOT json_type(new.payload,'$.popular')
           WHEN new.kind='outfit' THEN
               json_extract(old.payload,'$.outfit.default') IS NOT json_extract(new.payload,'$.outfit.default')
           WHEN new.kind IN ('scene','blueprint') THEN
               CAST(json_extract(old.payload,'$.outfitId') AS TEXT)
               IS NOT CAST(json_extract(new.payload,'$.outfitId') AS TEXT)
           ELSE 0 END)
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END",
];

pub(super) fn edit_relations(tx: &rusqlite::Transaction<'_>, publish: bool) -> Result<()> {
    // Check after all writes under the same IMMEDIATE transaction. The schema
    // cookie detects even a guard dropped and re-created between two edits.
    let verified = tx
        .prepare(
            "SELECT 1 FROM catalog_meta WHERE key='relationsV1'
             AND value=CAST((SELECT schema_version FROM pragma_schema_version) AS TEXT)
             AND (SELECT count(*) FROM sqlite_schema
                  WHERE type='trigger' AND tbl_name='content_records'
                  AND sql IN ('CREATE TRIGGER '||?1,'CREATE TRIGGER '||?2,'CREATE TRIGGER '||?3))=3",
        )?
        .exists(RELATION_GUARDS)?;
    if verified {
        return Ok(());
    }

    relations(tx)?;
    if publish {
        for guard in RELATION_GUARDS {
            tx.execute_batch(&format!("CREATE TRIGGER IF NOT EXISTS {guard};"))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO catalog_meta(key,value)
             SELECT 'relationsV1',schema_version FROM pragma_schema_version",
            [],
        )?;
    }
    Ok(())
}

pub(super) fn relations(connection: &Connection) -> Result<()> {
    // Materialize each active ID set once instead of seeking the same parent
    // for every referencing row. Exclude NULLs explicitly for NOT IN.
    let missing: Option<String> = connection
        .query_row(
            "SELECT kind||':'||id FROM content_records r
             WHERE deleted=0 AND kind IN('scene','blueprint','outfit')
               AND character_id<>'' AND character_id<>'triad'
               AND character_id NOT IN (
                 SELECT id FROM content_records WHERE kind='character' AND deleted=0 AND id IS NOT NULL
               ) LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = missing {
        return Err(ApiError::invalid(format!("人物关联不存在：{id}")));
    }
    let missing: Option<String> = connection
        .query_row(
            "SELECT r.kind||':'||r.id FROM content_records r
             JOIN content_records c ON c.kind='character' AND c.id=r.character_id AND c.deleted=0
             WHERE r.deleted=0 AND r.kind IN('blueprint','scene')
               AND json_type(c.payload,'$.popular')='object'
               AND COALESCE(json_extract(r.payload,'$.outfitId'),'')<>''
               AND (r.character_id||'/'||json_extract(r.payload,'$.outfitId')) NOT IN (
                 SELECT id FROM content_records WHERE kind='outfit' AND deleted=0 AND id IS NOT NULL
               ) LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = missing {
        return Err(ApiError::invalid(format!("服装关联不存在：{id}")));
    }
    let invalid: Option<String> = connection.query_row("SELECT c.id FROM content_records c WHERE c.kind='character' AND c.deleted=0 AND json_type(c.payload,'$.popular')='object' AND (SELECT count(*) FROM content_records o WHERE o.kind='outfit' AND o.deleted=0 AND o.character_id=c.id AND json_extract(o.payload,'$.outfit.default')=1)<>1 LIMIT 1",[],|r|r.get(0)).optional()?;
    if let Some(id) = invalid {
        return Err(ApiError::invalid(format!(
            "角色必须有且仅有一个默认服装：{id}"
        )));
    }
    Ok(())
}
