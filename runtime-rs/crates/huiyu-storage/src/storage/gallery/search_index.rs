use super::*;
use huiyu_core::search_index::{ASCII_TRIGRAM_SLOTS, InvertedPostings, extract_doc_grams};
use huiyu_core::search_semantics::TermGroup;
use rayon::prelude::*;

const MAX_SEARCH_BYTES: usize = 32 * 1024 * 1024;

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
            "SELECT g.time,g.id_key,json_extract(g.facets,'$.favorite'),
                CAST(coalesce(nullif(json_extract(i.summary,'$.title'),''),
                    nullif(json_extract(i.summary,'$.sceneTitle'),''),
                    json_extract(i.summary,'$.scene'),'') AS TEXT),
                i.search_text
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
            let favorite: bool = row.get(2)?;
            let title: String = text_column(row, 3)?.to_owned();
            let search_text: Box<str> = text_column(row, 4)?.into();
            bytes = bytes.saturating_add(
                std::mem::size_of::<GalleryDoc>()
                    + id_key.len()
                    + title.len()
                    + search_text.len(),
            );
            if bytes > MAX_SEARCH_BYTES {
                return Ok(None);
            }
            raw_rows.push((time, id_key, favorite, title, search_text));
        }
        drop(rows);
        drop(stmt);
        c.check_cancel()?;

        let extracted: Vec<(GalleryDoc, Vec<char>, Vec<u64>, Vec<u32>)> = raw_rows
            .into_par_iter()
            .map_init(
                || (vec![0u32; ASCII_TRIGRAM_SLOTS], 0u32),
                |(seen_tri, epoch), (time, id_key, favorite, title, search_text)| {
                    let title_lower: Box<str> = title.to_lowercase().into();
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
