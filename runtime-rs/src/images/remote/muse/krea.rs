//! Dynamic Krea 2 natural-language catalog recipe builder.
//! Used when `remote-scene-recipes.sqlite` does not yet contain precompiled `krea2` payloads.
use super::*;
use text::{Prose::Catalog, nonempty, strings, wearing};

const KREA_ANIME_LEAD: &str = "An exquisite modern Japanese anime illustration with delicate fine linework, translucent luminous shading, rich chromatic depth, and cinematic atmospheric light";

fn studio_outfit(library: &RecipeLibrary, id: &str) -> Result<(String, Value)> {
    let (character, raw) = library::studio_outfit_tags(&library.db, id)?.ok_or_else(recipe_missing)?;
    Ok((character, serde_json::from_str(&raw)?))
}

fn catalog_outfit_caption(outfit: &Value) -> String {
    Catalog.outfit_caption(outfit["prose"].as_str(), strings(&outfit["tokens"]))
}

fn outfit_prose(library: &RecipeLibrary, id: &str) -> Result<String> {
    if id.starts_with("studio/") {
        let (_, tags) = studio_outfit(library, id)?;
        return Ok(Catalog.outfit_caption(None, strings(&tags)));
    }
    let record = library.catalog.get("outfit", id)?;
    Ok(catalog_outfit_caption(&record.data["outfit"]))
}

fn character_prose(library: &RecipeLibrary, id: &str) -> String {
    if let Some(prose) = cast::studio::subject_prose(id) {
        return prose;
    }
    let Ok(record) = library::CharacterId::Exact(id).record(&library.catalog) else {
        return String::new();
    };
    let popular = &record.data["popular"];
    if let Some(prose) = library::identity_prose(&record.data, Catalog) {
        return prose;
    }
    let name = library::display_name(&record.data).unwrap_or("");
    let tokens = Catalog.humanize_tokens(strings(&popular["identityTokens"]));
    [name, &tokens].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(", ")
}

pub(super) fn build_catalog_payload(
    library: &RecipeLibrary,
    kind: &str,
    id: &str,
    outfit: Option<&str>,
    model: &str,
    anima_fallback: &Value,
) -> Result<Value> {
    let spec = generation::native::adapters::model(model)
        .filter(|s| s["family"] == "krea2")
        .ok_or_else(|| ApiError::invalid("未知 Krea 2 原生模型"))?;

    let mut desired_size = anima_fallback["width"].as_u64().zip(anima_fallback["height"].as_u64());
    let mut parts = vec![KREA_ANIME_LEAD.to_owned()];
    match kind {
        "outfit" => {
            let (identity, clothing) = if id.starts_with("studio/") {
                let (character, tags) = studio_outfit(library, id)?;
                (
                    cast::studio::subject_prose(&character).unwrap_or_default(),
                    wearing(&Catalog.humanize_tokens(strings(&tags)), "She is dressed in ", ""),
                )
            } else {
                let record = library.catalog.get("outfit", id)?;
                (
                    character_prose(library, record.data["characterId"].as_str().unwrap_or("")),
                    catalog_outfit_caption(&record.data["outfit"]),
                )
            };
            parts.extend([identity, clothing]);
            parts.push("Framed in a graceful medium portrait bathed in luminous natural soft lighting and airy depth of field".into());
        }
        "scene" | "blueprint" => {
            let record = library::scene_record(&library.catalog, Some(kind), id)?;
            let data = &record.data;
            desired_size = library::recommended_size(data).or(desired_size);
            let character = data["characterId"].as_str().unwrap_or("");
            if kind == "scene" {
                parts.extend(cast::studio::subject_prose(data["char"].as_str().unwrap_or("none")));
            } else {
                parts.push(character_prose(library, character));
            }
            if let Some(id) = outfit {
                parts.push(outfit_prose(library, id)?);
            } else if kind == "blueprint"
                && data["adult"] != true
                && let Some(id) = data["outfitId"].as_str().filter(|id| !id.is_empty())
            {
                parts.extend(outfit_prose(library, &library::qualified_outfit_id(character, id)).ok());
            }
            if kind == "scene" {
                if let Some(caption) = library::scene_caption(data, ["animaCaption", "promptProse"]) {
                    parts.push(caption.to_owned());
                } else if let Some(raw) = data["prompt"].as_str() {
                    parts.push(Catalog.clean(raw).replace('_', " "));
                }
            } else {
                parts
                    .extend(library::scene_caption(data, ["promptProse", "animaCaption"]).map(str::to_owned));
                parts.extend(library::adult_scene_prose(data).map(str::to_owned));
                if let Some(camera) = data["camera"].as_str().and_then(nonempty).filter(|s| s.is_ascii()) {
                    parts.push(format!("Framed in {camera} with rich spatial depth"));
                }
            }
        }
        _ => return Err(recipe_missing()),
    }
    let prompt = Catalog.join_sentences(parts);
    if prompt.trim().is_empty() {
        return Err(ApiError::new(422, "KREA_RECIPE_EMPTY", "该目录记录缺少可用于 Krea 2 的自然语言描述"));
    }
    let prompt =
        if prompt.encode_utf16().count() > 11_500 { prompt.chars().take(11_000).collect() } else { prompt };
    let (width, height) = submission::closest_size(spec, desired_size).unwrap_or((1024, 1024));
    Ok(json!({
        "modelId": model,
        "prompt": prompt,
        "width": width,
        "height": height,
        "steps": spec["steps"],
        "cfg": spec["cfg"],
    }))
}
