mod popular;
pub(crate) use core::profile_field_issues;
pub(crate) use popular::authored_field_issues;

use super::{Error, Result, fs, prompt::truthy};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashSet, path::Path};

struct DataRoot<'a> {
    path: &'a Path,
    overrides: std::collections::HashMap<String, Value>,
}
impl std::ops::Deref for DataRoot<'_> {
    type Target = Path;
    fn deref(&self) -> &Path {
        self.path
    }
}
impl AsRef<Path> for DataRoot<'_> {
    fn as_ref(&self) -> &Path {
        self.path
    }
}
pub(crate) fn validate_with(
    root: &Path,
    overrides: std::collections::HashMap<String, Value>,
) -> Result<Value> {
    let mut issues = Vec::new();
    let source = DataRoot {
        path: root,
        overrides,
    };
    let root = &source;
    let data = match (
        read(root, "data/characters.json"),
        read(root, "data/loras.json"),
        read(root, "data/scenes.json"),
    ) {
        (Ok(characters), Ok(loras), Ok(scenes)) => Some((characters, loras, scenes)),
        results => {
            for result in [results.0, results.1, results.2] {
                if let Err(error) = result {
                    issues.push(error);
                }
            }
            None
        }
    };
    let ((core_issues, pop_issues), (art_issues, (ref_issues, reference))) = rayon::join(
        || {
            rayon::join(
                || {
                    let mut list = Vec::new();
                    if let Some((characters, loras, scenes)) = &data {
                        core::validate(root, characters, loras, scenes, &mut list);
                    }
                    list
                },
                || {
                    let mut list = Vec::new();
                    popular::validate(root, &mut list);
                    list
                },
            )
        },
        || {
            rayon::join(
                || {
                    let mut list = Vec::new();
                    artifacts::validate(root, &mut list);
                    list
                },
                || {
                    let mut list = Vec::new();
                    let reference = references::validate(root, &mut list);
                    (list, reference)
                },
            )
        },
    );
    issues.extend(core_issues);
    issues.extend(pop_issues);
    issues.extend(art_issues);
    issues.extend(ref_issues);
    if !issues.is_empty() {
        let mut error = Error::invalid("内容契约校验未通过");
        error.extra = json!({"stage":"validate-content-contracts","issues":issues}).into();
        return Err(error);
    }
    let (characters, loras, scenes) = data.unwrap();
    Ok(
        json!({"stage":"validate-content-contracts","characters":list(&characters).len(),"loras":list(&loras).len(),"scenes":list(&scenes).len(),"referenceAudit":reference}),
    )
}
fn read<'a>(root: &'a DataRoot<'_>, relative: &str) -> std::result::Result<Cow<'a, Value>, String> {
    if let Some(value) = root.overrides.get(relative) {
        return Ok(Cow::Borrowed(value));
    }
    std::fs::read(root.join(relative))
        .map_err(|e| format!("{relative} is missing or unreadable: {e}"))
        .and_then(|bytes| {
            serde_json::from_slice(&bytes)
                .map(Cow::Owned)
                .map_err(|e| format!("{relative} cannot be parsed: {e}"))
        })
}
fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a
            .iter()
            .map(|v| if v.is_null() { String::new() } else { text(v) })
            .collect::<Vec<_>>()
            .join(","),
        _ => value.to_string(),
    }
}
fn property(value: &Value, key: &str) -> String {
    value
        .get(key)
        .map(text)
        .unwrap_or_else(|| "undefined".into())
}
fn number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.,
        Some(Value::Bool(v)) => {
            if *v {
                1.
            } else {
                0.
            }
        }
        Some(Value::Number(v)) => v.as_f64().unwrap_or(f64::NAN),
        Some(value) => {
            let s = text(value);
            let s = s.trim();
            if s.is_empty() {
                0.
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
    }
}
fn key(value: Option<&Value>) -> String {
    value
        .map(huiyu_core::canonical::stringify)
        .unwrap_or_else(|| "undefined".into())
}

mod artifacts {
    use super::*;
    use rayon::prelude::*;
    use std::io::Read;
    pub(super) fn validate(root: &DataRoot, issues: &mut Vec<String>) {
        let data = root.join("data");
        if !data.exists() {
            return;
        }
        let mut pairs = Vec::new();
        if let Err(error) = collect(root, &data, issues, &mut pairs) {
            issues.push(format!("precompressed artifact audit failed: {error}"));
            return;
        }
        let results: Vec<Result<Option<String>>> = pairs
            .into_par_iter()
            .map(|(path, source, extension, relative)| {
                fs::safe(&path, false, false)?;
                fs::safe(&source, false, false)?;
                let packed = std::fs::File::open(&path)?;
                let decoded: Box<dyn Read> = if extension == "br" {
                    Box::new(brotli::Decompressor::new(packed, 8192))
                } else {
                    Box::new(flate2::read::GzDecoder::new(packed))
                };
                match equal_streams(std::fs::File::open(source)?, decoded) {
                    Ok(true) => Ok(None),
                    Ok(false) => Ok(Some(format!(
                        "{relative} 与源文件内容不一致（改过源 json 后必须重跑 npm run precompress，否则服务端会静默发送过期压缩数据）"
                    ))),
                    Err(error) => Ok(Some(format!("{relative} cannot be decompressed: {error}"))),
                }
            })
            .collect();
        for item in results {
            match item {
                Ok(Some(issue)) => issues.push(issue),
                Ok(None) => {}
                Err(error) => {
                    issues.push(format!("precompressed artifact audit failed: {error}"));
                    break;
                }
            }
        }
    }
    fn collect(
        root: &DataRoot,
        directory: &Path,
        issues: &mut Vec<String>,
        pairs: &mut Vec<(std::path::PathBuf, std::path::PathBuf, String, String)>,
    ) -> Result<()> {
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_dir() {
                fs::safe(&path, true, false)?;
                collect(root, &path, issues, pairs)?;
                continue;
            }
            let extension = path.extension().and_then(|s| s.to_str()).unwrap_or("");
            if !matches!(extension, "br" | "gz") {
                continue;
            }
            let source = path.with_extension("");
            let relative = path.strip_prefix(root).unwrap_or(&path).display().to_string();
            if !source.exists() {
                issues.push(format!("orphan precompressed artifact: {relative} (源 json 已不存在，删除该产物或重跑 npm run precompress)"));
                continue;
            }
            let extension = extension.to_owned();
            pairs.push((path, source, extension, relative));
        }
        Ok(())
    }
    fn equal_streams(mut source: impl Read, mut decoded: impl Read) -> std::io::Result<bool> {
        let mut expected = [0u8; 8192];
        let mut actual = [0u8; 8192];
        loop {
            let length = source.read(&mut expected)?;
            if length == 0 {
                return Ok(decoded.read(&mut actual[..1])? == 0);
            }
            let mut offset = 0;
            while offset < length {
                let count = decoded.read(&mut actual[offset..length])?;
                if count == 0 {
                    return Ok(false);
                }
                offset += count;
            }
            if expected[..length] != actual[..length] {
                return Ok(false);
            }
        }
    }
}

mod core {
    use super::*;
    use std::sync::LazyLock;

    static ID_RE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^[a-z][a-z0-9_-]*$").unwrap());

    pub(crate) fn profile_field_issues(character: &Value) -> Vec<String> {
        let mut issues = Vec::new();
        for field in ["name", "source", "speech"] {
            if character[field]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
            {
                issues.push(format!("{field} is required and must be a nonempty string"));
            }
        }
        if character["portrait"]["image"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
        {
            issues.push("portrait.image is required and must be a nonempty string".into());
        }
        if character["visual_dna"]["signature"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
        {
            issues.push("visual_dna.signature is required and must be a nonempty string".into());
        }
        if character["traits"].as_array().is_none_or(|items| {
            items.len() < 3
                || items.iter().any(|v| match v {
                    Value::String(s) => s.trim().is_empty(),
                    Value::Object(_) => ["tag", "label"]
                        .iter()
                        .any(|key| v[*key].as_str().is_none_or(|s| s.trim().is_empty())),
                    _ => true,
                })
        }) {
            issues.push("traits must contain at least three nonempty identity anchors".into());
        }
        issues
    }

    pub(super) fn validate(
        root: &DataRoot,
        characters: &Value,
        loras: &Value,
        scenes: &Value,
        issues: &mut Vec<String>,
    ) {
        let initial = issues.len();
        if !characters.is_array() || list(characters).is_empty() {
            issues.push("characters.json must contain at least one character".into());
        }
        if !loras.is_array() || list(loras).is_empty() {
            issues.push("loras.json must contain at least one LoRA".into());
        }
        if !scenes.is_array() {
            issues.push("scenes.json must be an array".into());
        }
        if issues.len() != initial {
            return;
        }
        let mut character_ids = HashSet::new();
        let mut character_loras = HashSet::new();
        for (index, character) in list(characters).iter().enumerate() {
            let label = format!("characters[{index}]");
            if !character.is_object() {
                issues.push(format!("{label} must be an object"));
                continue;
            }
            let id = property(character, "id");
            if !ID_RE.is_match(&id) {
                issues.push(format!("{label}.id must be a stable lowercase key"));
            }
            if !character_ids.insert(key(character.get("id"))) {
                issues.push(format!("{label}.id is duplicated: {id}"));
            }
            issues.extend(
                profile_field_issues(character)
                    .into_iter()
                    .map(|issue| format!("{label}.{issue}")),
            );
            if let Some(image) = character["portrait"]["image"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                let path = image.split('?').next().unwrap_or(image);
                let file = root.join("data").join(path);
                let exists = file.exists()
                    || (file
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
                        && file.with_extension("webp").exists());
                if !exists {
                    issues.push(format!("{label}.portrait.image does not exist: {image}"));
                }
            }
            if character["type"] != "popular" {
                if let Some(name) = character["lora"]["name"].as_str() {
                    character_loras.insert(name.to_owned());
                } else {
                    issues.push(format!("{label}.lora.name is required"));
                }
                let weight = number(character["lora"].get("weight"));
                if !(weight > 0. && weight <= 2.) {
                    issues.push(format!("{label}.lora.weight must be in (0, 2]"));
                }
            }
        }
        let mut lora_ids = HashSet::new();
        let mut lora_names = HashSet::new();
        let scene_ids: HashSet<_> = list(scenes)
            .iter()
            .filter(|s| truthy(&s["id"]))
            .map(|s| key(s.get("id")))
            .collect();
        for (index, lora) in list(loras).iter().enumerate() {
            let label = format!("loras[{index}]");
            if !lora.is_object() {
                issues.push(format!("{label} must be an object"));
                continue;
            }
            if !truthy(&lora["id"]) || !lora_ids.insert(key(lora.get("id"))) {
                issues.push(format!("{label}.id is missing or duplicated"));
            }
            if !truthy(&lora["name"]) || !lora_names.insert(key(lora.get("name"))) {
                issues.push(format!("{label}.name is missing or duplicated"));
            }
            let strength = &lora["strength"];
            if !(number(strength.get("min")) <= number(strength.get("default"))
                && number(strength.get("default")) <= number(strength.get("max")))
            {
                issues.push(format!(
                    "{label}.strength must satisfy min <= default <= max"
                ));
            }
            if list(&lora["compatible_models"]).is_empty() {
                issues.push(format!("{label}.compatible_models is required"));
            }
            for scene in list(&lora["test_scene"]) {
                if !scene_ids.contains(&key(Some(scene))) {
                    issues.push(format!(
                        "{label}.test_scene references unknown scene: {}",
                        text(scene)
                    ));
                }
            }
        }
        for name in character_loras {
            if !lora_names.contains(&key(Some(&json!(name)))) {
                issues.push(format!("character references unknown LoRA: {name}"));
            }
        }
        for (index, scene) in list(scenes).iter().enumerate() {
            if truthy(&scene["char"]) {
                if scene["char"] != "triad" && !character_ids.contains(&key(scene.get("char"))) {
                    issues.push(format!(
                        "scenes[{index}].char references unknown character: {}",
                        property(scene, "char")
                    ));
                }
                for id in list(&scene["character"]) {
                    if !character_ids.contains(&key(Some(id))) {
                        issues.push(format!(
                            "scenes[{index}].character references unknown character: {}",
                            text(id)
                        ));
                    }
                }
            }
            if scene["rating"] == "R18" && !truthy(&scene["mature"]) {
                issues.push(format!(
                    "scene {}: rating=R18 但 mature!=true（红线 4 分级互锁）",
                    property(scene, "id")
                ));
            }
            if truthy(&scene["mature"]) && scene["rating"] != "R18" {
                issues.push(format!(
                    "scene {}: mature=true 但 rating={}（红线 4 分级互锁）",
                    property(scene, "id"),
                    key(scene.get("rating"))
                ));
            }
        }
    }
}

mod references {
    use super::*;
    use crate::file_paths;
    use std::path::PathBuf;

    pub(super) fn validate(root: &DataRoot, issues: &mut Vec<String>) -> Value {
        let view = match read(root, "data/character-reference-view.json") {
            Ok(v) => v,
            Err(error) => {
                issues.push(error);
                return Value::Null;
            }
        };
        if !view.is_object() {
            issues.push("character-reference-view: 视图文件不是角色对象表".into());
            return Value::Null;
        }
        let assets = std::env::var_os("AICS_ASSETS_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("assets"));
        let assets = std::path::absolute(assets).unwrap_or_else(|_| root.join("assets"));
        let references = huiyu_core::config::reference_root(root).filter(|p| p.is_dir());
        let structure = std::env::var("AICS_REFERENCE_AUDIT_MODE").as_deref() == Ok("structure");
        let (mut total, mut missing, mut pending, mut unverified) = (0, 0, 0, 0);
        for (id, profile) in view.as_object().unwrap() {
            let mut seen = HashSet::new();
            for outfit in list(&profile["outfits"]) {
                let outfit_id = property(outfit, "outfitId");
                if !seen.insert(key(outfit.get("outfitId"))) {
                    issues.push(format!(
                        "character-reference-view: {id}: duplicate outfit {outfit_id}"
                    ));
                }
                for reference in list(&outfit["references"]) {
                    if reference["pending"] == true {
                        pending += 1;
                        continue;
                    }
                    total += 1;
                    let url = reference["url"].as_str().unwrap_or("");
                    let prefix = if url.starts_with("/character-references/") {
                        Some(("/character-references/", references.as_deref()))
                    } else if url.starts_with("/assets/") {
                        Some(("/assets/", Some(assets.as_path())))
                    } else {
                        None
                    };
                    let target = prefix.and_then(|(prefix, base)| {
                        let suffix = &url[prefix.len()..];
                        if suffix.as_bytes().iter().enumerate().any(|(i, b)| {
                            *b == b'%'
                                && (suffix
                                    .as_bytes()
                                    .get(i + 1)
                                    .is_none_or(|b| !b.is_ascii_hexdigit())
                                    || suffix
                                        .as_bytes()
                                        .get(i + 2)
                                        .is_none_or(|b| !b.is_ascii_hexdigit()))
                        }) {
                            return None;
                        }
                        let suffix = percent_encoding::percent_decode_str(suffix)
                            .decode_utf8()
                            .ok()?;
                        if suffix.contains(['?', '#', '\0']) {
                            return None;
                        }
                        let fallback = root.join(".external-reference-audit");
                        let base = base.unwrap_or(&fallback);
                        let path = file_paths::absolute(&base.join(suffix.as_ref())).ok()?;
                        fs::within(base, &path).then_some(path)
                    });
                    if target.is_some()
                        && references.is_none()
                        && structure
                        && url.starts_with("/character-references/")
                    {
                        unverified += 1;
                        continue;
                    }
                    if target.is_none_or(|path| !path.is_file()) {
                        missing += 1;
                        if missing <= 15 {
                            issues.push(format!(
                                "character-reference-view: {id}/{outfit_id}: {}",
                                if url.is_empty() { "(missing URL)" } else { url }
                            ));
                        }
                    }
                }
            }
        }
        if missing > 0 {
            issues.push(format!(
                "参考图缺失 {missing}/{total}；素材根目录: {}。先确认素材路径与同步，不自动改写索引。",
                references
                    .as_ref()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "(未配置)".into())
            ));
        }
        json!({"total":total,"missing":missing,"pending":pending,"unverified":unverified,"structureOnly":structure})
    }
}
