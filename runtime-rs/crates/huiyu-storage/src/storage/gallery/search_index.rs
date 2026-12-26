use super::*;
use huiyu_core::search_index::{ASCII_TRIGRAM_SLOTS, InvertedPostings, extract_doc_grams};
use huiyu_core::search_semantics::TermGroup;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::value::RawValue;

const MAX_SEARCH_BYTES: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(untagged)]
enum FacetFavorite {
    Bool(bool),
    Int(i64),
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct GalleryFacetsLite {
    favorite: Option<FacetFavorite>,
}

#[derive(Deserialize)]
struct SummaryTitleLite<'a> {
    #[serde(borrow)]
    title: Option<&'a RawValue>,
    #[serde(rename = "sceneTitle", borrow)]
    scene_title: Option<&'a RawValue>,
    #[serde(borrow)]
    scene: Option<&'a RawValue>,
}

fn extract_favorite(facets_json: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<GalleryFacetsLite>(facets_json) else {
        return false;
    };
    match parsed.favorite {
        Some(FacetFavorite::Bool(b)) => b,
        Some(FacetFavorite::Int(n)) => n != 0,
        _ => false,
    }
}

fn extract_title_lower(summary_json: &str) -> Box<str> {
    let Ok(parsed) = serde_json::from_str::<SummaryTitleLite<'_>>(summary_json) else {
        return "".into();
    };
    for cand in [parsed.title, parsed.scene_title, parsed.scene]
        .into_iter()
        .flatten()
    {
        let raw = cand.get().trim();
        if raw.is_empty() || raw == "null" || raw == "\"\"" {
            continue;
        }
        if raw.starts_with('"') {
            if let Ok(text) = serde_json::from_str::<String>(raw)
                && !text.is_empty()
            {
                return text.to_lowercase().into();
            }
        } else if raw == "true" {
            return "1".into();
        } else if raw == "false" {
            return "0".into();
        } else {
            return raw.to_lowercase().into();
        }
    }
    "".into()
}

/// Ordered strictly by `(time DESC, id_key ASC)` so posting list order matches
/// gallery chronological pagination with zero extra sorting.
pub(super) struct GalleryDoc {
    pub(super) time: f64,
    pub(super) id_key: Box<str>,
    pub(super) favorite: bool,
    pub(super) title_lower: Box<str>,
    pub(super) search_text: Box<str>,
}

pub(super) struct GallerySearchIndex {
    pub(super) docs: Vec<GalleryDoc>,
    postings: InvertedPostings,
}

impl GallerySearchIndex {
    pub(super) fn build(c: &Context) -> Result<Option<Self>> {
        let mut stmt = c.db.prepare_cached(
            "SELECT g.time,g.id_key,g.facets,i.summary,i.search_text
             FROM artwork_gallery_index g JOIN artwork_read_index i USING(id_key)
             ORDER BY g.time DESC,g.id_key",
        )?;
        let mut rows = stmt.query([])?;
        let mut raw_rows = Vec::new();
        let mut bytes = ASCII_TRIGRAM_SLOTS * std::mem::size_of::<Vec<u32>>();
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            if raw_rows.len() > u32::MAX as usize {
                return Ok(None);
            }
            let time: f64 = row.get(0)?;
            let id_key: Box<str> = text_column(row, 1)?.into();
            let facets_json: String = text_column(row, 2)?.to_owned();
            let summary_json: String = text_column(row, 3)?.to_owned();
            let search_text: Box<str> = text_column(row, 4)?.into();
            bytes = bytes.saturating_add(
                std::mem::size_of::<GalleryDoc>() + id_key.len() + search_text.len(),
            );
            if bytes > MAX_SEARCH_BYTES {
                return Ok(None);
            }
            raw_rows.push((time, id_key, facets_json, summary_json, search_text));
        }
        drop(rows);
        drop(stmt);
        c.check_cancel()?;

        let extracted: Vec<(GalleryDoc, Vec<char>, Vec<u64>, Vec<u32>)> = raw_rows
            .into_par_iter()
            .map_init(
                || (vec![0u32; ASCII_TRIGRAM_SLOTS], 0u32),
                |(seen_tri, epoch), (time, id_key, facets_json, summary_json, search_text)| {
                    let favorite = extract_favorite(&facets_json);
                    let title_lower = extract_title_lower(&summary_json);
                    let (doc_cjk, doc_bi, doc_tri) =
                        extract_doc_grams(&search_text, seen_tri, epoch);
                    (
                        GalleryDoc {
                            time,
                            id_key,
                            favorite,
                            title_lower,
                            search_text,
                        },
                        doc_cjk,
                        doc_bi,
                        doc_tri,
                    )
                },
            )
            .collect();

        let title_bytes: usize = extracted.iter().map(|(doc, _, _, _)| doc.title_lower.len()).sum();
        bytes = bytes.saturating_add(title_bytes);
        if bytes > MAX_SEARCH_BYTES {
            return Ok(None);
        }

        let (postings, postings_bytes) = InvertedPostings::from_extracted(&extracted);
        bytes = bytes.saturating_add(postings_bytes);
        if bytes > MAX_SEARCH_BYTES {
            return Ok(None);
        }
        let docs: Vec<GalleryDoc> = extracted.into_iter().map(|(doc, _, _, _)| doc).collect();
        Ok(Some(Self { docs, postings }))
    }

    pub(super) fn candidates_for_groups(&self, groups: &[TermGroup]) -> Option<Vec<u32>> {
        self.postings.candidates_for_groups(groups)
    }

    pub(super) fn candidates_for_terms(&self, terms: &[String]) -> Option<Vec<u32>> {
        self.postings
            .candidates_for_terms(terms.iter().map(String::as_str))
    }
}
