use crate::maintenance::{Result, data_build_invalid as invalid, fs};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::path::Path;

#[derive(Default, Clone, Copy)]
struct FxBuildHasher;

struct FxHasher(u64);

impl BuildHasher for FxBuildHasher {
    type Hasher = FxHasher;
    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FxHasher(0)
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h = (h.rotate_left(5) ^ (b as u64)).wrapping_mul(0x517cc1b727220a95);
        }
        self.0 = h;
    }
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

type FxMap<K, V> = HashMap<K, V, FxBuildHasher>;

#[inline]
fn is_ascii_space(b: u8) -> bool {
    b == b' ' || (0x09..=0x0d).contains(&b)
}

#[inline]
fn space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

#[inline]
fn trim_js(value: &str) -> &str {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return value;
    }
    if bytes[0] < 128 && !is_ascii_space(bytes[0]) && bytes[bytes.len() - 1] < 128 && !is_ascii_space(bytes[bytes.len() - 1]) {
        return value;
    }
    value.trim_matches(space)
}

#[inline]
fn text_with(value: &Value, label: impl FnOnce() -> String) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !trim_js(s).is_empty())
        .ok_or_else(|| invalid(format!("{} must be a non-empty string", label())))
}

#[inline]
fn text<'a>(value: &'a Value, label: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|s| !trim_js(s).is_empty())
        .ok_or_else(|| invalid(format!("{label} must be a non-empty string")))
}

#[inline]
fn record<'a>(value: &'a Value, label: &str) -> Result<&'a serde_json::Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("{label} must be an object")))
}

#[inline]
fn is_reserved_key(k: &str) -> bool {
    matches!(k, "__proto__" | "prototype" | "constructor")
}

fn key(value: &str) -> Result<Cow<'_, str>> {
    let trimmed = trim_js(value);
    let bytes = trimmed.as_bytes();

    // Fast path: already canonical lowercase ASCII without separators.
    let mut needs_transform = false;
    for &b in bytes {
        if b >= 128 || b.is_ascii_uppercase() || is_ascii_space(b) || b == b'-' || b == b'/' {
            needs_transform = true;
            break;
        }
    }
    if !needs_transform {
        if is_reserved_key(trimmed) {
            return Err(invalid(format!("Reserved tag key: {trimmed}")));
        }
        return Ok(Cow::Borrowed(trimmed));
    }

    let mut output = String::with_capacity(trimmed.len());
    let mut gap = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 128 {
            if is_ascii_space(b) || b == b'-' || b == b'/' {
                if !gap {
                    output.push('_');
                    gap = true;
                }
            } else {
                output.push(b.to_ascii_lowercase() as char);
                gap = false;
            }
            i += 1;
        } else {
            let ch = trimmed[i..].chars().next().unwrap();
            let step = ch.len_utf8();
            if space(ch) {
                if !gap {
                    output.push('_');
                    gap = true;
                }
            } else {
                for lower in ch.to_lowercase() {
                    if space(lower) || lower == '-' || lower == '/' {
                        if !gap {
                            output.push('_');
                            gap = true;
                        }
                    } else {
                        output.push(lower);
                        gap = false;
                    }
                }
            }
            i += step;
        }
    }
    if is_reserved_key(&output) {
        return Err(invalid(format!("Reserved tag key: {output}")));
    }
    Ok(Cow::Owned(output))
}

struct GroupEntry<'a> {
    key: Cow<'a, str>,
    first: &'a Value,
    extra: Option<Vec<&'a Value>>,
    canonical_en: &'a Value,
    dup_used: bool,
    override_used: bool,
}

impl<'a> GroupEntry<'a> {
    #[inline]
    fn len(&self) -> usize {
        1 + self.extra.as_ref().map_or(0, Vec::len)
    }

    fn members_match(&self, expected: &Value) -> bool {
        let Some(items) = expected.as_array() else {
            return false;
        };
        let actual_len = self.len();
        if items.len() != actual_len {
            return false;
        }
        let first_id = self.first["id"].as_str().unwrap();
        let extra = self.extra.as_deref().unwrap_or(&[]);
        if actual_len <= 16 {
            // Allocation-free small-set check (actual group IDs are unique from Pass 1).
            for (i, item) in items.iter().enumerate() {
                let Some(s) = item.as_str() else {
                    return false;
                };
                if items[..i].iter().any(|prev| prev.as_str() == Some(s)) {
                    return false;
                }
                if s != first_id && !extra.iter().any(|tag| tag["id"].as_str() == Some(s)) {
                    return false;
                }
            }
            return true;
        }
        let mut expected_set = HashSet::with_capacity(items.len());
        for item in items {
            let Some(s) = item.as_str() else {
                return false;
            };
            if !expected_set.insert(s) {
                return false;
            }
        }
        expected_set.contains(first_id)
            && extra
                .iter()
                .all(|tag| expected_set.contains(tag["id"].as_str().unwrap()))
    }

    fn join_ids(&self) -> String {
        let first_id = self.first["id"].as_str().unwrap();
        let Some(extra) = &self.extra else {
            return first_id.to_owned();
        };
        let mut out = String::from(first_id);
        for tag in extra {
            out.push_str(", ");
            out.push_str(tag["id"].as_str().unwrap());
        }
        out
    }
}

struct ActiveTag<'a> {
    tag: &'a Value,
    id: &'a str,
    en: &'a str,
    owner_gid: usize,
}

fn is_windows_device_stem(stem: &str) -> bool {
    let b = stem.as_bytes();
    if b.len() == 3 {
        stem.eq_ignore_ascii_case("con")
            || stem.eq_ignore_ascii_case("prn")
            || stem.eq_ignore_ascii_case("aux")
            || stem.eq_ignore_ascii_case("nul")
    } else if b.len() == 4 {
        matches!(b[3], b'1'..=b'9')
            && (b[..3].eq_ignore_ascii_case(b"com") || b[..3].eq_ignore_ascii_case(b"lpt"))
    } else {
        false
    }
}

fn validate_manifest(value: &Value) -> Result<()> {
    let files = value["files"]
        .as_array()
        .filter(|files| value["version"] == 1 && !files.is_empty())
        .ok_or_else(|| invalid("Tag manifest must have version 1 and a non-empty files array"))?;
    let mut names = HashSet::with_capacity(files.len());
    let mut categories = HashSet::with_capacity(files.len());
    for entry in files {
        record(entry, "Tag manifest entry")?;
        let file = text(&entry["file"], "Tag shard file")?;
        let category = text(&entry["category"], "Tag shard category")?;
        let valid_ext = file.len() > 5 && file.as_bytes()[file.len() - 5..].eq_ignore_ascii_case(b".json");
        let stem = if valid_ext { &file[..file.len() - 5] } else { "" };
        if !valid_ext
            || stem.is_empty()
            || !stem.as_bytes()[0].is_ascii_alphanumeric()
            || !stem
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            || file.eq_ignore_ascii_case("manifest.json")
            || is_windows_device_stem(stem)
        {
            return Err(invalid(format!("Unsafe tag shard filename: {file}")));
        }
        if !names.insert(file.to_ascii_lowercase()) {
            return Err(invalid(format!("Duplicate tag shard file: {file}")));
        }
        if !categories.insert(category.to_lowercase()) {
            return Err(invalid(format!("Duplicate tag category: {category}")));
        }
        if category != trim_js(category) {
            return Err(invalid(format!("Untrimmed tag category: {category}")));
        }
        if !entry["count"]
            .as_f64()
            .is_some_and(|number| number.is_finite() && number >= 0.0 && number.fract() == 0.0)
        {
            return Err(invalid(format!("Invalid tag count: {file}")));
        }
        if let Some(label) = entry.get("label") {
            text_with(label, || format!("{file} label"))?;
        }
    }
    if let Some(policy) = value.get("dictionary") {
        record(policy, "Tag dictionary policy")?;
        for field in ["duplicates", "aliasOverrides"] {
            if let Some(value) = policy.get(field) {
                record(value, &format!("Tag dictionary {field}"))?;
            }
        }
    }
    Ok(())
}

pub(crate) fn dictionary(tags: &[Value], policy: &Value) -> Result<Value> {
    dictionary_impl(tags, policy, true)
}

pub(crate) fn validate_dictionary(tags: &[Value], policy: &Value) -> Result<()> {
    dictionary_impl(tags, policy, false).map(|_| ())
}

fn dictionary_impl(tags: &[Value], policy: &Value, build: bool) -> Result<Value> {
    record(policy, "Tag dictionary policy")?;
    let mut by_id: FxMap<&str, &Value> =
        HashMap::with_capacity_and_hasher(tags.len(), FxBuildHasher);
    let mut group_index: FxMap<Cow<'_, str>, usize> =
        HashMap::with_capacity_and_hasher(tags.len(), FxBuildHasher);
    let mut groups: Vec<GroupEntry<'_>> = Vec::with_capacity(tags.len());
    let mut active_tags: Vec<ActiveTag<'_>> = Vec::with_capacity(tags.len());

    // Pass 1: validate tag entries, index by_id, and group active tags inline.
    for tag in tags {
        let obj = record(tag, "Tag entry")?;
        let raw_id = obj.get("id").and_then(Value::as_str);
        let id = text_with(obj.get("id").unwrap_or(&Value::Null), || {
            format!("Tag {} id", raw_id.unwrap_or("?"))
        })?;
        let category = text_with(obj.get("cat").unwrap_or(&Value::Null), || {
            format!("Tag {id} cat")
        })?;
        let en = text_with(obj.get("en").unwrap_or(&Value::Null), || {
            format!("Tag {id} en")
        })?;
        text_with(obj.get("cn").unwrap_or(&Value::Null), || {
            format!("Tag {id} cn")
        })?;

        if id != trim_js(id) || category != trim_js(category) {
            return Err(invalid(format!("Untrimmed tag ID/category: {id}")));
        }
        if by_id.insert(id, tag).is_some() {
            return Err(invalid(format!("Duplicate tag ID: {id}")));
        }
        if let Some(weight) = obj.get("weight")
            && weight
                .as_f64()
                .is_none_or(|weight| !weight.is_finite() || weight < 0.0)
        {
            return Err(invalid(format!("Invalid tag weight: {id}")));
        }
        if obj.get("desc").is_some_and(|value| !value.is_string()) {
            return Err(invalid(format!("Invalid tag description: {id}")));
        }
        let status = obj.get("status");
        if status.is_some_and(|value| !matches!(value.as_str(), Some("active" | "retired"))) {
            return Err(invalid(format!("Invalid tag status: {id}")));
        }
        for field in ["aliases", "related"] {
            if let Some(value) = obj.get(field) {
                let values = value
                    .as_array()
                    .ok_or_else(|| invalid(format!("Tag {id} {field} must be an array")))?;
                for item in values {
                    text_with(item, || format!("Tag {id} {field}"))?;
                }
            }
        }
        if status.and_then(Value::as_str) == Some("retired") {
            continue;
        }
        let k = key(en)?;
        let gid = if let Some(&existing) = group_index.get(k.as_ref()) {
            groups[existing]
                .extra
                .get_or_insert_with(|| Vec::with_capacity(2))
                .push(tag);
            existing
        } else {
            let gid = groups.len();
            group_index.insert(k.clone(), gid);
            groups.push(GroupEntry {
                key: k,
                first: tag,
                extra: None,
                canonical_en: &Value::Null,
                dup_used: false,
                override_used: false,
            });
            gid
        };
        active_tags.push(ActiveTag {
            tag,
            id,
            en,
            owner_gid: gid,
        });
    }

    // Pass 2: resolve duplicates in exact first-seen key order and build meanings.
    let mut meanings = if build {
        serde_json::Map::with_capacity(groups.len())
    } else {
        serde_json::Map::new()
    };
    let duplicates_policy = policy.get("duplicates").and_then(Value::as_object);
    let mut used_duplicates = 0usize;

    for group in &mut groups {
        let mut chosen = group.first;
        let mut meaning_override: Option<&Value> = None;
        if let Some(extra) = &group.extra {
            let decision = duplicates_policy
                .and_then(|map| map.get(group.key.as_ref()))
                .unwrap_or(&Value::Null);
            if !group.members_match(&decision["members"]) {
                return Err(invalid(format!(
                    "Unresolved duplicate tag: {} ({})",
                    group.key,
                    group.join_ids()
                )));
            }
            let canonical_id = &decision["canonical"];
            chosen = if group.first["id"] == *canonical_id {
                group.first
            } else {
                extra
                    .iter()
                    .find(|tag| tag["id"] == *canonical_id)
                    .copied()
                    .ok_or_else(|| invalid(format!("Invalid canonical tag: {}", group.key)))?
            };
            if let Some(meaning) = decision.get("meaning") {
                text_with(meaning, || format!("Canonical meaning {}", group.key))?;
                if !meaning.is_null() {
                    meaning_override = Some(meaning);
                }
            }
            group.dup_used = true;
            used_duplicates += 1;
        }
        group.canonical_en = &chosen["en"];
        if build {
            meanings.insert(
                group.key.as_ref().to_owned(),
                meaning_override
                    .cloned()
                    .unwrap_or_else(|| chosen["cn"].clone()),
            );
        }
    }
    if let Some(duplicates) = duplicates_policy
        && used_duplicates != duplicates.len()
    {
        for key in duplicates.keys() {
            let used = group_index
                .get(key.as_str())
                .is_some_and(|&gid| groups[gid].dup_used);
            if !used {
                return Err(invalid(format!("Stale duplicate tag decision: {key}")));
            }
        }
    }

    // Pass 3: validate related references and aliases using cached owner_gid.
    let mut aliases = if build {
        serde_json::Map::with_capacity(active_tags.len() / 2)
    } else {
        serde_json::Map::new()
    };
    let mut owners: FxMap<Cow<'_, str>, usize> =
        HashMap::with_capacity_and_hasher(active_tags.len() / 2, FxBuildHasher);
    let overrides_policy = policy.get("aliasOverrides").and_then(Value::as_object);
    let mut used_overrides = 0usize;

    for active in &active_tags {
        let obj = active.tag.as_object().unwrap();
        if let Some(related) = obj.get("related").and_then(Value::as_array) {
            for rel in related {
                let rel_id = rel.as_str().unwrap();
                if !by_id.contains_key(rel_id) {
                    return Err(invalid(format!(
                        "Tag {} references unknown related ID: {rel_id}",
                        active.id
                    )));
                }
            }
        }
        if let Some(values) = obj.get("aliases").and_then(Value::as_array) {
            let owner_gid = active.owner_gid;
            for alias_val in values {
                let alias = alias_val.as_str().unwrap();
                let akey = key(alias)?;
                if akey.as_ref() == groups[owner_gid].key.as_ref() {
                    continue;
                }
                let mut already_same_owner = false;
                if let Some(&before_gid) = owners.get(akey.as_ref()) {
                    if before_gid != owner_gid {
                        return Err(invalid(format!("Ambiguous tag alias: {alias}")));
                    }
                    already_same_owner = true;
                }
                if let Some(&shadow_gid) = group_index.get(akey.as_ref()) {
                    let decision = overrides_policy
                        .and_then(|map| map.get(akey.as_ref()))
                        .unwrap_or(&Value::Null);
                    if !groups[shadow_gid].members_match(&decision["shadowed"])
                        || decision["target"]
                            .as_str()
                            .and_then(|target| by_id.get(target))
                            .is_none_or(|target| target["en"].as_str() != Some(active.en))
                    {
                        return Err(invalid(format!(
                            "Alias shadows a canonical tag without a decision: {alias}"
                        )));
                    }
                    if !groups[shadow_gid].override_used {
                        groups[shadow_gid].override_used = true;
                        used_overrides += 1;
                    }
                }
                if !already_same_owner {
                    if build {
                        let owned_key = akey.as_ref().to_owned();
                        owners.insert(akey, owner_gid);
                        aliases.insert(owned_key, groups[owner_gid].canonical_en.clone());
                    } else {
                        owners.insert(akey, owner_gid);
                    }
                }
            }
        }
    }
    if let Some(overrides) = overrides_policy
        && used_overrides != overrides.len()
    {
        for key in overrides.keys() {
            let used = group_index
                .get(key.as_str())
                .is_some_and(|&gid| groups[gid].override_used);
            if !used {
                return Err(invalid(format!("Stale alias override: {key}")));
            }
        }
    }
    if !build {
        return Ok(Value::Null);
    }
    let mut dictionary = json!({"version":1,"meanings":null,"aliases":null});
    dictionary["meanings"] = Value::Object(meanings);
    dictionary["aliases"] = Value::Object(aliases);
    Ok(dictionary)
}
pub fn load(root: &Path) -> Result<(Vec<Value>, Value)> {
    let directory = root.join("data/tags");
    let manifest = fs::json(&directory.join("manifest.json"))?;
    validate_manifest(&manifest)?;
    let mut tags = Vec::new();
    for entry in manifest["files"].as_array().unwrap() {
        let file = entry["file"].as_str().unwrap();
        let mut shard = fs::json(&directory.join(file))?;
        let values = shard["tags"].as_array().ok_or_else(|| {
            invalid(format!(
                "{file} version/category/count does not match the manifest"
            ))
        })?;
        if shard["version"] != 1
            || shard["category"] != entry["category"]
            || entry["count"].as_f64() != Some(values.len() as f64)
            || values.iter().any(|tag| tag["cat"] != entry["category"])
        {
            return Err(invalid(format!(
                "{file} version/category/count does not match the manifest"
            )));
        }
        tags.append(shard["tags"].as_array_mut().unwrap());
    }
    let dict = dictionary(&tags, manifest.get("dictionary").unwrap_or(&json!({})))?;
    Ok((tags, dict))
}
