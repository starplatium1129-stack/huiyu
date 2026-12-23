use super::*;
use parse::{blueprints, characters, strings};
use std::sync::LazyLock;

static RECIPES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("recipes.json")).expect("checked recipe snapshot")
});
static METADATA: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)(?:official_cg|visual_audited)").unwrap());
static RECIPE_TOKENS: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)(?:ayachi_nene|shiki_natsume|nene_|natsume_)").unwrap()
});
static STUDIO_NAME: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)(?:ayachi_nene|shiki_natsume)").unwrap());
static STUDIO_PREFIX: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)(?:^|[^a-z0-9_])(?:nene|natsume)_[a-z0-9_]+").unwrap()
});

fn leaks(text: &str) -> Vec<&'static str> {
    let mut leaks = vec![];
    if STUDIO_NAME.is_match(text) {
        leaks.push("studio character name");
    }
    if STUDIO_PREFIX.is_match(text) {
        leaks.push("studio control prefix");
    }
    leaks
}
fn environment(tokens: Vec<&str>) -> Vec<&str> {
    tokens
        .into_iter()
        .filter(|t| {
            [
                "beach",
                "summer",
                "winter",
                "autumn",
                "ocean",
                "sea",
                "underwater",
                "swimming_pool",
                "poolside",
                "indoors",
                "outdoors",
                "nightlife",
                "classroom",
                "library",
                "bedroom",
                "festival",
            ]
            .contains(&t.to_lowercase().replace(' ', "_").as_str())
        })
        .collect()
}
pub(crate) fn authored_field_issues(
    kind: &str,
    field: &str,
    value: &Value,
) -> Vec<(&'static str, String)> {
    let body = value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| strings(value).join(", "));
    let mut issues = Vec::new();
    if kind != "scene" {
        for leak in leaks(&body) {
            issues.push((
                "studio-identity-leak",
                format!("混入工作室专用身份或控制词：{leak}"),
            ));
        }
    }
    if (kind == "character" && field == "popular.identityTokens")
        || (kind == "outfit" && field == "outfit.tokens")
    {
        for token in environment(strings(value)) {
            issues.push((
                "environment-in-identity",
                format!("身份或衣装词条混入环境词 {token}，请放入场景字段"),
            ));
        }
    }
    issues
}
pub(super) fn validate(root: &DataRoot, issues: &mut Vec<String>) {
    if let Err(error) = run(root, issues) {
        issues.push(format!(
            "popular/scene-blueprints data failed to parse: {error}"
        ));
    }
}
fn run(root: &DataRoot, issues: &mut Vec<String>) -> std::result::Result<(), String> {
    let characters = characters(read(root, "data/popular-characters.json")?.as_ref())?;
    let blueprint_source = read(root, "data/scene-blueprints.json")?;
    let blueprints = blueprints(blueprint_source.as_ref())?;
    if characters.is_empty() {
        issues.push("popular-characters.json must contain at least one character".into());
    }
    for character in &characters {
        let id = character["id"].as_str().unwrap();
        if list(&character["outfits"])
            .iter()
            .filter(|o| o["default"] == true)
            .count()
            != 1
        {
            issues.push(format!("{id} must have exactly one default outfit"));
        }
        for field in [
            "identityProse",
            "aliases",
            "exactPrefixes",
            "identityTokens",
            "exactTokens",
        ] {
            let value = if field == "identityProse" {
                text(&character[field])
            } else {
                strings(&character[field]).join(", ")
            };
            for leak in leaks(&value) {
                issues.push(format!("pollution: {id}.{field}: {leak}"));
            }
        }
        for token in environment(strings(&character["identityTokens"])) {
            issues.push(format!(
                "pollution: {id}.identityTokens: environment token \"{token}\""
            ));
        }
        for outfit in list(&character["outfits"]) {
            let outfit_id = text(&outfit["id"]);
            for leak in leaks(&format!(
                "{} {}",
                text(&outfit["prose"]),
                strings(&outfit["tokens"]).join(" ")
            )) {
                issues.push(format!("pollution: {id}.outfit.{outfit_id}: {leak}"));
            }
            for token in environment(strings(&outfit["tokens"])) {
                issues.push(format!(
                    "pollution: {id}.outfit.{outfit_id}: environment token \"{token}\""
                ));
            }
        }
    }
    if blueprints.len() < 20 {
        issues.push("scene-blueprints.json must contain at least 20 blueprints".into());
    }
    if !blueprints.iter().any(|b| b["adult"] == true) {
        issues.push("scene-blueprints.json should keep at least one R18 blueprint".into());
    }
    let recipes = &*RECIPES;
    for blueprint in &blueprints {
        let id = text(&blueprint["id"]);
        let body = huiyu_core::canonical::stringify(blueprint);
        if !leaks(&body).is_empty() {
            issues.push(format!(
                "blueprint {id} must not reference nene/natsume tokens"
            ));
        }
        if METADATA.is_match(&body) {
            issues.push(format!("blueprint {id} must not leak retrieval metadata"));
        }
        for field in ["kreaStyleHint", "animaStyleHint"] {
            if let Some(hint) = blueprint[field].as_str().filter(|s| !s.trim().is_empty())
                && let Some(recipe) = list(recipes).iter().find(|r| r["id"] == hint)
                && recipe["adult"] == true
                && blueprint["adult"] != true
            {
                issues.push(format!("blueprint {id} {field} references adult recipe {} but the blueprint is not adult",text(&recipe["id"])));
            }
        }
    }
    let common = list(recipes).iter().filter(|r| r["adult"] != true).count();
    if common < 8 {
        issues.push(format!(
            "kreaStyleRecipes must ship at least 8 common recipes, got {common}"
        ));
    }
    if !list(recipes).iter().any(|r| r["adult"] == true) {
        issues.push("kreaStyleRecipes must ship explicit adult-only recipes".into());
    }
    for recipe in list(recipes) {
        let id = text(&recipe["id"]);
        if recipe["lead"].as_str().is_none_or(|s| s.trim().is_empty()) {
            issues.push(format!("kreaStyleRecipes.{id} must have a lead phrase"));
        }
        if RECIPE_TOKENS.is_match(&format!(
            "{} {}",
            text(&recipe["lead"]),
            recipe["medium"].as_str().unwrap_or("")
        )) {
            issues.push(format!(
                "kreaStyleRecipes.{id} must not reference studio LoRA tokens"
            ));
        }
    }
    Ok(())
}

mod parse {
    use super::*;
    use std::borrow::Cow;
    pub(super) fn strings(value: &Value) -> Vec<&str> {
        list(value).iter().filter_map(Value::as_str).collect()
    }
    fn required<'a>(value: &'a Value, key: &str) -> std::result::Result<&'a str, String> {
        value[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("popular data: {key} must be a non-empty string"))
    }
    fn copy_strings(source: &Value, target: &mut Value, fields: &[&str]) {
        for field in fields {
            target[*field] = json!(strings(&source[*field]));
        }
    }
    fn one_character(value: &Value) -> std::result::Result<Option<Value>, String> {
        if !value.is_object() {
            return Ok(None);
        }
        let mut output = json!({});
        for field in [
            "id",
            "displayName",
            "originalName",
            "franchise",
            "identityProse",
            "recommendedEngine",
        ] {
            output[field] = json!(required(value, field)?);
        }
        copy_strings(
            value,
            &mut output,
            &[
                "identityTokens",
                "characterTokens",
                "copyrightTokens",
                "exactTokens",
                "exactPrefixes",
                "aliases",
                "supportedEngines",
                "curatedArtistStyles",
            ],
        );
        if list(&output["identityTokens"]).is_empty() {
            return Err("popular data: identityTokens must be a non-empty string array".into());
        }
        let mut outfits = Vec::new();
        for outfit in list(&value["outfits"]) {
            if !outfit.is_object() {
                continue;
            }
            let id = required(outfit, "id")?;
            let tokens = strings(&outfit["tokens"]);
            if tokens.is_empty() {
                return Err(format!("popular data: outfit {id} requires tokens"));
            }
            outfits.push(json!({"id":id,"name":required(outfit,"name")?,"prose":required(outfit,"prose")?,"tokens":tokens,"default":outfit["default"]==true}));
        }
        if outfits.is_empty() {
            return Err(format!(
                "popular data: {} requires at least one outfit",
                text(&output["id"])
            ));
        }
        if !matches!(
            value["adultEligibility"].as_str(),
            Some("adult" | "unknown" | "underage")
        ) {
            return Err("popular data: adultEligibility must be one of adult/unknown/underage".into());
        }
        output["adultEligibility"] = value["adultEligibility"].clone();
        output["outfits"] = Value::Array(outfits);
        if value["dnaLock"].is_object() {
            let mut dna = json!({});
            copy_strings(&value["dnaLock"], &mut dna, &["must", "flexible", "avoid"]);
            output["dnaLock"] = dna;
        }
        Ok(Some(output))
    }
    pub(super) fn characters(value: &Value) -> std::result::Result<Vec<Value>, String> {
        let source = if value["characters"].is_array() {
            &value["characters"]
        } else {
            value
        };
        let parsed: Vec<_> = list(source)
            .iter()
            .filter_map(|item| one_character(item).ok().flatten())
            .collect();
        let mut ids = HashSet::new();
        for character in &parsed {
            let id = text(&character["id"]);
            if !ids.insert(id.clone()) {
                return Err(format!("popular data: duplicated character id {id}"));
            }
            let mut outfits = HashSet::new();
            for outfit in list(&character["outfits"]) {
                let outfit_id = text(&outfit["id"]);
                if !outfits.insert(outfit_id.clone()) {
                    return Err(format!(
                        "popular data: {id} has duplicated outfit id {outfit_id}"
                    ));
                }
            }
        }
        Ok(parsed)
    }
    fn negative(value: &Value) -> Value {
        let values = if let Some(text) = value.as_str() {
            vec![text]
        } else {
            strings(value)
        };
        json!(
            values
                .into_iter()
                .flat_map(|s| s.split(','))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        )
    }
    fn one_blueprint(value: &Value) -> std::result::Result<Option<Cow<'_, Value>>, String> {
        if value.get("generatedRecipe").is_some() {
            // blueprints() preflights captured recipes before filtering conversion errors.
            return Ok(Some(Cow::Borrowed(value)));
        }
        if !value.is_object() {
            return Ok(None);
        }
        let mut output = json!({});
        for field in [
            "id",
            "title",
            "category",
            "description",
            "location",
            "action",
            "timeOfDay",
            "lighting",
            "camera",
            "mood",
            "promptProse",
            "recommendedSize",
        ] {
            output[field] = json!(required(value, field)?);
        }
        copy_strings(
            value,
            &mut output,
            &[
                "sceneTags",
                "promptTokens",
                "coverageTags",
                "characterTokens",
            ],
        );
        if list(&output["promptTokens"]).is_empty() {
            return Err("popular data: promptTokens must be a non-empty string array".into());
        }
        for field in ["negativeTokens", "nsfwTokens"] {
            output[field] = negative(&value[field]);
        }
        output["adult"] = json!(value["adult"] == true);
        output["compositionIntent"] = match value["compositionIntent"].as_str() {
            Some("single" | "group" | "triptych") => value["compositionIntent"].clone(),
            None if value["compositionIntent"].is_null() => json!("single"),
            Some("") => json!("single"),
            _ => return Err("Invalid blueprint compositionIntent".into()),
        };
        output["allowRepeatedSubject"] = json!(value["allowRepeatedSubject"] == true);
        if value.get("identityTokensOverride").is_some() {
            let tokens = strings(&value["identityTokensOverride"]);
            if tokens.is_empty() {
                return Err(
                    "popular data: identityTokensOverride must be a non-empty string array".into(),
                );
            }
            output["identityTokensOverride"] = json!(tokens);
        }
        for field in [
            "characterId",
            "identityProseOverride",
            "kreaStyleHint",
            "animaStyleHint",
            "adultArtistHint",
            "sampleRating",
            "nsfwProse",
            "outfitId",
            "animaCaption",
        ] {
            if let Some(text) = value[field].as_str()
                && !(field == "characterId" && text.is_empty())
            {
                output[field] = json!(text);
            }
        }
        if value.get("mossCharacterBox").is_some_and(Value::is_array) {
            output["mossCharacterBox"] = value["mossCharacterBox"].clone();
        }
        if value.get("mossObjects").is_some_and(Value::is_array) {
            output["mossObjects"] = value["mossObjects"].clone();
        }
        Ok(Some(Cow::Owned(output)))
    }
    pub(super) fn blueprints(value: &Value) -> std::result::Result<Vec<Cow<'_, Value>>, String> {
        let source = if value["blueprints"].is_array() {
            &value["blueprints"]
        } else {
            value
        };
        for item in list(source) {
            if item.get("generatedRecipe").is_some() {
                crate::maintenance::generated::validate(item, true).map_err(|e| e.message)?;
            }
        }
        let parsed: Vec<_> = list(source)
            .iter()
            .filter_map(|item| one_blueprint(item).ok().flatten())
            .collect();
        let mut ids = HashSet::new();
        for blueprint in &parsed {
            let id = text(&blueprint["id"]);
            if !ids.insert(id.clone()) {
                return Err(format!("blueprints: duplicated blueprint id {id}"));
            }
        }
        Ok(parsed)
    }
}
