mod compress;
use huiyu_catalog::{maintenance::data_build_invalid as invalid, tags};

use crate::{
    config::Config,
    maintenance::{self, Options, Result, blueprints, fs, transaction::Transaction},
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio_util::sync::CancellationToken;
const REFERENCE_PRODUCTS: &[&str] = &[
    "character-reference-standards.json",
    "character-reference-view.json",
];
const PRODUCTS: &[&str] = &[
    "scenes.json",
    "scenes-nene.json",
    "scenes-natsume.json",
    "scenes-shared.json",
    "scenes-core.json",
    "scenes-index.json",
    "popular-characters.json",
    "scene-blueprints.json",
    "tags.json",
    "tags-dictionary.json",
    "character-reference-standards.json",
    "character-reference-view.json",
];
fn cancelled(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(invalid("启动聚合已取消"))
    } else {
        Ok(())
    }
}
struct Plan {
    outputs: Vec<(PathBuf, Vec<u8>)>,
    count: usize,
    mode: &'static str,
    extra_compress: Vec<PathBuf>,
}
fn plan(root: &Path, face: &str) -> Result<Plan> {
    let (items, count, mode) = match face {
        "scenes" => {
            let (_, scenes) = maintenance::state::load_scenes(root)?;
            let count = scenes.len();
            (
                maintenance::scenes::scene_products(root, scenes),
                count,
                "compressed",
            )
        }
        "popular" => {
            let characters = blueprints::load_popular(root)?;
            let count = characters.len();
            let mut value = json!({"version":1,"characters":null});
            value["characters"] = Value::Array(characters);
            (
                vec![("popular-characters.json", value)],
                count,
                "compressed",
            )
        }
        "blueprints" => {
            let blueprints = blueprints::load(root)?;
            let count = blueprints.len();
            let mut value = json!({"version":2,"blueprints":null});
            value["blueprints"] = Value::Array(blueprints);
            (vec![("scene-blueprints.json", value)], count, "compressed")
        }
        "tags" => {
            let (tags, dictionary) = tags::load(root)?;
            let count = tags.len();
            (
                vec![
                    ("tags.json", Value::Array(tags)),
                    ("tags-dictionary.json", dictionary),
                ],
                count,
                "tags",
            )
        }
        "references" => {
            let (standards, view) =
                crate::reference::source_products(root).map_err(|error| invalid(error.message))?;
            let count = standards["characters"].as_array().unwrap().len();
            (
                vec![
                    ("character-reference-standards.json", standards),
                    ("character-reference-view.json", view),
                ],
                count,
                "references",
            )
        }
        _ => unreachable!(),
    };
    Ok(Plan {
        outputs: items
            .into_iter()
            .map(|(name, value)| {
                (
                    root.join("data").join(name),
                    blueprints::json_text(&value).into_bytes(),
                )
            })
            .collect(),
        count,
        mode,
        extra_compress: if face == "tags" {
            vec![root.join("data/tags/manifest.json")]
        } else {
            Vec::new()
        },
    })
}
fn current(plan: &Plan) -> Result<bool> {
    for (file, expected) in &plan.outputs {
        let Some(bytes) = fs::read(file, true)? else {
            return Ok(false);
        };
        if &bytes != expected {
            return Ok(false);
        }
        if plan.mode == "tags" && !compress::companions_current(file, &bytes)? {
            return Ok(false);
        }
    }
    Ok(true)
}
#[derive(serde::Serialize, serde::Deserialize, PartialEq, Eq)]
struct ReferencesStamp {
    version: u32,
    root: String,
    dir_hash: String,
    standards: (u64, u64, u32),
    view: (u64, u64, u32),
}

fn file_stamp(file: &Path) -> Option<(u64, u64, u32)> {
    let meta = fs::safe(file, false, true).ok()??;
    if !meta.is_file() {
        return None;
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    Some((meta.len(), modified.0, modified.1))
}

fn references_stamp(root: &Path, cancel: &CancellationToken) -> Option<ReferencesStamp> {
    let dir_hash = crate::reference::dir_fingerprint_checked(root, cancel)?;
    let standards = file_stamp(&root.join("data/character-reference-standards.json"))?;
    let view = file_stamp(&root.join("data/character-reference-view.json"))?;
    Some(ReferencesStamp {
        version: 1,
        root: root.to_string_lossy().into_owned(),
        dir_hash,
        standards,
        view,
    })
}

fn references_stamp_path(options: &Options) -> PathBuf {
    options.runtime.join("cache/references-bootstrap-v1.json")
}

fn references_stamp_matches(options: &Options, stamp: &ReferencesStamp) -> bool {
    let path = references_stamp_path(options);
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    serde_json::from_slice::<ReferencesStamp>(&bytes)
        .is_ok_and(|stored| &stored == stamp)
}

fn save_references_stamp(options: &Options, stamp: &ReferencesStamp) {
    let path = references_stamp_path(options);
    let Some(parent) = path.parent() else {
        return;
    };
    let Ok(bytes) = serde_json::to_vec(stamp) else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let tmp = parent.join(format!("references-bootstrap-v1.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, &bytes).is_ok() {
        let _ = std::fs::rename(&tmp, &path).or_else(|_| {
            let _ = std::fs::remove_file(&path);
            std::fs::rename(&tmp, &path)
        });
        let _ = std::fs::remove_file(&tmp);
    }
}

fn face(options: &Options, name: &str, cancel: &CancellationToken) -> Result<Value> {
    cancelled(cancel)?;
    let token = maintenance::journal::read_token(options)?;
    let ref_stamp = if name == "references" {
        references_stamp(&options.root, cancel)
    } else {
        None
    };
    if let Some(stamp) = ref_stamp.as_ref()
        && references_stamp_matches(options, stamp)
    {
        maintenance::journal::assert_token(options, &token)?;
        return Ok(json!({"rebuilt":false}));
    }
    let candidate = plan(&options.root, name)?;
    let is_current = current(&candidate)?;
    maintenance::journal::assert_token(options, &token)?;
    if is_current {
        if let Some(stamp) = ref_stamp.as_ref() {
            save_references_stamp(options, stamp);
        }
        return Ok(json!({"rebuilt":false}));
    }
    drop(candidate);
    let mut transaction = Transaction::acquire(options)?;
    let result: Result<Value> = (|| {
        // Re-read under the shared maintenance lease: the first read is only an
        // inexpensive no-write decision, never the source of a delayed write.
        let candidate = plan(&options.root, name)?;
        let mut targets = Vec::new();
        for (file, _) in &candidate.outputs {
            targets.push(file.clone());
            targets.extend([
                PathBuf::from(format!("{}.gz", file.display())),
                PathBuf::from(format!("{}.br", file.display())),
            ]);
        }
        for file in &candidate.extra_compress {
            targets.extend([
                PathBuf::from(format!("{}.gz", file.display())),
                PathBuf::from(format!("{}.br", file.display())),
            ]);
        }
        transaction.prepare(&targets, &format!("data-build-{name}"))?;
        for (file, bytes) in &candidate.outputs {
            cancelled(cancel)?;
            let changed = fs::read(file, true)?.as_ref() != Some(bytes);
            if changed || candidate.mode == "tags" {
                transaction.write(file, bytes)?;
            }
            if candidate.mode == "references" {
                if changed {
                    for suffix in ["gz", "br"] {
                        transaction.remove(&PathBuf::from(format!(
                            "{}.{}",
                            file.display(),
                            suffix
                        )))?;
                    }
                }
            } else {
                compress::write(file, bytes, &transaction, cancel)?;
            }
        }
        for file in &candidate.extra_compress {
            let bytes = fs::read(file, false)?.unwrap();
            compress::write(file, &bytes, &transaction, cancel)?;
        }
        cancelled(cancel)?;
        transaction.commit()?;
        if name == "references"
            && let Some(stamp) = references_stamp(&options.root, cancel)
        {
            save_references_stamp(options, &stamp);
        }
        Ok(json!({"rebuilt":true,"count":candidate.count}))
    })();
    result.map_err(|error| {
        let rollback = transaction.rollback();
        let mut error = error;
        error.extra["rolledBack"] = rollback.is_ok().into();
        error.extra["recoveryRequired"] = rollback.is_err().into();
        if let Err(rollback) = rollback {
            error.extra["recovery"] = rollback.message.into();
        }
        error
    })
}
/// Explicit startup operation. Run in a blocking worker before opening the
/// listener. It never mutates canonical shards, prompts, or reference media.
pub fn ensure(config: &Config, cancel: &CancellationToken) -> Result<Value> {
    run(
        config,
        cancel,
        std::env::var("AICS_DESKTOP_PACKAGED").as_deref() == Ok("1"),
    )
}
fn run(config: &Config, cancel: &CancellationToken, packaged: bool) -> Result<Value> {
    cancelled(cancel)?;
    let options = Options {
        assets_root: Some(config.assets_root()),
        root: config.content_root_for(packaged),
        runtime: config.runtime_root.clone(),
        showcase: None,
    };
    let mut result = json!({});
    if packaged {
        let has_snapshot =
            huiyu_core::config::has_catalog_snapshot(&options.root.join("data/catalog"));
        let required = if has_snapshot {
            REFERENCE_PRODUCTS
        } else {
            PRODUCTS
        };
        for name in required {
            if fs::safe(&options.root.join("data").join(name), false, true)?.is_none() {
                return Err(invalid(format!("发布包缺少聚合产物：{name}")));
            }
        }
        for face in ["scenes", "popular", "blueprints", "tags", "references"] {
            result[face] = if has_snapshot && face != "references" {
                json!({"rebuilt":false,"source":"catalog-snapshot"})
            } else {
                json!({"rebuilt":false})
            };
        }
        result["packaged"] = true.into();
        return Ok(result);
    }
    for name in ["scenes", "popular", "blueprints", "tags", "references"] {
        if huiyu_core::config::has_catalog_snapshot(&options.root.join("data/catalog"))
            && ["scenes", "popular", "blueprints", "tags"].contains(&name)
        {
            result[name] = json!({"rebuilt":false,"source":"catalog-snapshot"});
            continue;
        }
        result[name] = face(&options, name, cancel)?;
    }
    Ok(result)
}
