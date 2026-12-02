use super::super::*;
use super::ResolvedActor;
use super::clean::public_tags;
use super::input::{CastMember, OutfitChoice, catalog_outfit_parts, outfit_missing, outfit_owner};
use super::text::Prose::Cast;
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
struct StudioOutfitDef {
    character: String,
    aliases: Vec<String>,
    tags: Vec<String>,
    prose: String,
}

impl StudioOutfitDef {
    fn parts(&self) -> (Vec<String>, String) {
        (public_tags(&self.tags), format!("Wearing {}.", self.prose))
    }
}

static STUDIO_OUTFITS: LazyLock<Vec<StudioOutfitDef>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("studio_outfits.json")).expect("studio_outfits.json must be valid")
});

fn find_studio_outfit(character: &str, outfit_id: &str) -> Option<&'static StudioOutfitDef> {
    let stripped = outfit_id.trim().strip_prefix("studio/").unwrap_or(outfit_id.trim());
    STUDIO_OUTFITS.iter().find(|def| {
        def.character == character && def.aliases.iter().any(|alias| alias.eq_ignore_ascii_case(stripped))
    })
}

pub(super) struct StudioCharacter {
    id: &'static str,
    names: [&'static str; 3],
    japanese: &'static str,
    identity: &'static [&'static str],
    copyright: &'static str,
    traits: &'static str,
    default_outfit: &'static str,
}

const NENE: StudioCharacter = StudioCharacter {
    id: "nene",
    names: ["Ayachi Nene", "宁宁", "绫地宁宁"],
    japanese: "綾地寧々",
    identity: &["ayachi_nene", "white_hair", "low_twintails", "purple_eyes", "pink_hair_ribbons"],
    copyright: "sanoba_witch",
    traits: "a woman with white hair, purple eyes, an ahoge, and pink hair ribbons.",
    default_outfit: "neneSchool",
};
const NATSUME: StudioCharacter = StudioCharacter {
    id: "natsume",
    names: ["Shiki Natsume", "夏目", "四季夏目"],
    japanese: "四季ナツメ",
    identity: &["shiki_natsume", "black_hair", "long_hair", "yellow_eyes", "mole_under_eye", "hairclip"],
    copyright: "cafe_stella_to_shinigami_no_chou",
    traits: "a woman with black hair, golden-yellow eyes, two red hairclips, and a small mole beneath one eye.",
    default_outfit: "natsumeCafe",
};

pub(in super::super) fn localized_id(name: &str) -> Option<&'static str> {
    [&NENE, &NATSUME].into_iter().find(|c| c.names[1] == name).map(|c| c.id)
}

pub(super) fn cast_character(raw: &str) -> Option<&'static StudioCharacter> {
    let id = raw.trim();
    [&NENE, &NATSUME].into_iter().find(|c| {
        c.names
            .into_iter()
            .chain([c.id, c.japanese, c.identity[0]])
            .any(|alias| alias.eq_ignore_ascii_case(id))
    })
}

pub(super) fn scene_identity_terms() -> [String; 6] {
    [
        NENE.names[0],
        NATSUME.names[0],
        NENE.identity[0],
        NATSUME.identity[0],
        NENE.copyright,
        NATSUME.copyright,
    ]
    .map(str::to_owned)
}

pub(in super::super) fn subject_prose(id: &str) -> Option<String> {
    if id == "triad" {
        return Some("Ayachi Nene (white hair, purple eyes, ahoge, pink hair ribbons) and Shiki Natsume (black hair, golden-yellow eyes, two red hairclips, small mole beneath one eye) appear together.".into());
    }
    let character = [&NENE, &NATSUME].into_iter().find(|character| character.id == id)?;
    Some(format!("{} is the only prominent character, {}", character.names[0], character.traits))
}

fn catalog_outfit(
    character: &StudioCharacter,
    id: &str,
    wardrobe_db: Option<&Connection>,
) -> Result<(Vec<String>, String)> {
    if let Some(def) = find_studio_outfit(character.id, id) {
        return Ok(def.parts());
    }
    let key = if id.starts_with("studio/") { id.to_owned() } else { format!("studio/{id}") };
    let missing = || outfit_missing(character.id, id);
    let db = wardrobe_db.ok_or_else(missing)?;
    let (owner, raw) = library::studio_outfit_tags(db, &key)?.ok_or_else(missing)?;
    outfit_owner(character.id, id, &owner)?;
    let tags = serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default();
    Ok(catalog_outfit_parts(None, public_tags(&tags)))
}

pub(super) fn resolve_studio_actor(
    data: &StudioCharacter,
    member: &CastMember,
    action: String,
    wardrobe_db: Option<&Connection>,
) -> Result<ResolvedActor> {
    let choice = OutfitChoice::for_member(member)?;
    let (outfit_tokens, outfit_caption) = match choice {
        OutfitChoice::Default => find_studio_outfit(data.id, data.default_outfit)
            .expect("default studio outfit must exist")
            .parts(),
        OutfitChoice::Catalog(id) => catalog_outfit(data, id, wardrobe_db)?,
        _ => choice.override_parts().unwrap_or_default(),
    };
    let name = data.names[0];
    let identity = public_tags(data.identity);
    let mut aliases = data.names.map(str::to_owned).to_vec();
    aliases.extend(identity.iter().cloned());
    Ok(ResolvedActor {
        key: format!("studio:{}", data.id),
        name: name.to_owned(),
        character_tokens: vec![data.identity[0].to_owned()],
        copyright_tokens: vec![data.copyright.into()],
        aliases,
        identity_tokens: identity,
        outfit_tokens,
        identity_caption: Cast.clean(&format!("{name}, {}", data.traits)),
        outfit_caption,
        outfit_explicit: choice.explicit(member.outfit_explicit),
        action,
        bbox: member.bbox,
        gender: "girl",
    })
}
