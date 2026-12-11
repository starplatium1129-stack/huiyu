//! Loopback-only visual test runtime. Never opens the normal workspace,
//! launches services, or resolves a model installation.
mod mock_inference;

use crate::{AppState, catalog, config::Config, host::HostAuthority};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use image::{ExtendedColorType, ImageEncoder, RgbImage};
use serde_json::{Value, json};
use std::{
    fs, io,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) async fn run(args: &[String]) -> Result<()> {
    let mut app_root = std::env::current_dir()?;
    let mut bind: SocketAddr = "127.0.0.1:0".parse()?;
    let mut flags = args.iter();
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--fixture-mode" => {}
            "--app-root" => app_root = PathBuf::from(flags.next().ok_or_else(invalid_flag)?),
            "--bind" => bind = flags.next().ok_or_else(invalid_flag)?.parse()?,
            _ => return Err(invalid_flag().into()),
        }
    }
    if !bind.ip().is_loopback() {
        return Err(io::Error::other("fixture mode only listens on loopback").into());
    }
    if std::env::var_os("AICS_DESKTOP_PACKAGED").as_deref() == Some(std::ffi::OsStr::new("1"))
        || std::env::var_os("AICS_ASSETS_ROOT").is_some()
    {
        return Err(io::Error::other(
            "fixture mode requires source assets, not an installed profile",
        )
        .into());
    }

    let isolated = tempfile::Builder::new()
        .prefix("huiyu-fixture-")
        .tempdir()?;
    let app_root = app_root.canonicalize()?;
    if !app_root.join("dist/index.html").is_file() {
        return Err(io::Error::other("fixture mode requires npm run build first").into());
    }
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let bind = listener.local_addr()?;
    let runtime_root = isolated.path().join("runtime");
    let config = Arc::new(Config {
        app_root,
        runtime_root: runtime_root.clone(),
        ai_workspace_root: isolated.path().join("no-inference"),
        sd_host: String::new(),
        comfy_host: String::new(),
        bind,
        token: uuid::Uuid::new_v4().to_string(),
        desktop_secret: None,
        source_profile_id: None,
        workspace_pointer: None,
        workspace_candidate: None,
        config_root: None,
        gateway_origin: format!("http://{bind}"),
        workspace_root: None,
        workspace_id: None,
        create_workspace: false,
    });
    let seed = isolated.path().join("seed");
    let database = runtime_root.join("content/catalog.sqlite");
    let (images, thumbs) =
        tokio::task::spawn_blocking(move || -> std::result::Result<_, String> {
            seed_catalog(&seed, database).map_err(|e| e.to_string())?;
            let images: Vec<Bytes> = (0..3)
                .map(portrait_png)
                .collect::<image::ImageResult<_>>()
                .map_err(|e| e.to_string())?;
            let thumbs = (0..3)
                .map(portrait_webp)
                .collect::<image::ImageResult<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            Ok((Arc::new(images), thumbs))
        })
        .await?
        .map_err(io::Error::other)?;

    let shutdown = CancellationToken::new();
    let host = Arc::new(HostAuthority::new(None, None, None));
    let state = AppState::new(config.clone(), host, shutdown);
    let mut media: Router<AppState> = Router::new()
        .route("/assets/fixture/{index}", get(portrait))
        .route("/scene-showcase/images/{index}", get(portrait))
        .route("/scene-showcase/thumbs/{index}", get(portrait))
        .route("/scene-showcase/manifest.json", get(showcase_manifest))
        .with_state(images.clone());
    // Keep all non-fixture paths on the normal checked static-file resolver.
    for (id, index) in [("yuki", 2), ("sora", 0), ("mio", 1)] {
        let thumbnail = thumbs[index].clone();
        media = media.route(
            &format!("/assets/characters/thumbs/popular-fixture-{id}.webp"),
            get(move || async move {
                (
                    [
                        ("content-type", "image/webp"),
                        ("cache-control", "no-store"),
                    ],
                    thumbnail,
                )
            }),
        );
    }
    let router = Router::new()
        .route("/api/health", get(fixture_health))
        .merge(catalog::fixture_routes())
        .merge(mock_inference::routes(images))
        .merge(media)
        .fallback(crate::static_files::serve)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::security::guard,
        ))
        .with_state(state);
    println!(
        "{}",
        json!({"event":"ready","origin":config.gateway_origin,"runtime":"rust","fixture":true})
    );
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}

fn invalid_flag() -> io::Error {
    io::Error::other("usage: huiyu-runtime --fixture-mode [--app-root PATH] [--bind LOOPBACK:PORT]")
}

fn write_json(root: &Path, rel: &str, value: &Value) -> Result<()> {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_vec(value)?)?;
    Ok(())
}

fn seed_catalog(root: &Path, database: PathBuf) -> Result<()> {
    let rows = [
        ("nene", "宁宁"),
        ("natsume", "夏目"),
        ("fixture-yuki", "雪"),
        ("fixture-sora", "空"),
        ("fixture-mio", "澪"),
    ].into_iter().enumerate().map(|(i, (id, name))| json!({
        "id": id, "name": name, "source": "Fixture Studio", "speech": "欢迎来到测试工作室。",
        "portrait": {"image":format!("/assets/fixture/{}.png", i % 3)},
        "traits": ["calm", "creative", "curious"], "visual_dna": {"signature":"fixture portrait"}
    })).collect::<Vec<_>>();
    write_json(root, "data/characters.json", &json!(rows))?;
    write_json(
        root,
        "data/popular/manifest.json",
        &json!({"files":[{"file":"fixture.json"}]}),
    )?;
    let popular = rows
        .iter()
        .map(|row| {
            json!({
                "id":row["id"],"displayName":row["name"],"originalName":row["name"],
                "franchise":"Fixture Studio","identityProse":"A synthetic test character.",
                "identityTokens":["fixture portrait"],"recommendedEngine":"anima",
                "portrait":row["portrait"],"outfits":[]
            })
        })
        .collect::<Vec<_>>();
    write_json(
        root,
        "data/popular/fixture.json",
        &json!({"characters":popular}),
    )?;
    write_json(root, "data/blueprints/manifest.json", &json!({"files":[]}))?;
    write_json(root, "data/curation.json", &json!({"signatureSceneIds":[]}))?;
    write_json(root, "data/tags.json", &json!([]))?;
    write_json(root, "data/prompt-pinned-scenes.json", &json!({}))?;
    write_json(root, "data/loras.json", &json!([]))?;
    write_json(
        root,
        "data/scenes/manifest.json",
        &json!({
            "version":1, "files":[{"file":"fixture.json","character":"nene","series":"core"}]
        }),
    )?;
    write_json(
        root,
        "data/scenes/fixture.json",
        &json!([{
            "id":"sc001","title":"窗边的练习","story":"宁宁在窗边准备一组创作练习。",
            "char":"nene","series":"core","rating":"All","mature":false,
            "category":"日常","prompt":"window, soft sunlight","negative":"",
            "animaCaption":"Nene prepares a sketch by a sunny window."
        }]),
    )?;
    catalog::Catalog::open(catalog::Options {
        source: root.to_owned(),
        seed_source: None,
        database,
    })?;
    Ok(())
}

fn portrait_pixels(index: u8) -> RgbImage {
    RgbImage::from_fn(160, 200, |x, y| {
        let silhouette = (i64::from(x) - 80).pow(2) + (i64::from(y) - 76).pow(2) < 40_i64.pow(2)
            || (y > 125 && x.abs_diff(80) < 54);
        let shade = [62 + index * 28, 86 + (y / 5) as u8, 143 + (x / 4) as u8];
        image::Rgb(if silhouette {
            [233, 208 - index * 19, 165 + index * 24]
        } else {
            shade
        })
    })
}

fn portrait_png(index: u8) -> image::ImageResult<Bytes> {
    let img = portrait_pixels(index);
    let mut output = Vec::new();
    image::codecs::png::PngEncoder::new(&mut output).write_image(
        img.as_raw(),
        img.width(),
        img.height(),
        ExtendedColorType::Rgb8,
    )?;
    Ok(Bytes::from(output))
}

fn portrait_webp(index: u8) -> image::ImageResult<Bytes> {
    let img = portrait_pixels(index);
    let mut output = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut output).write_image(
        img.as_raw(),
        img.width(),
        img.height(),
        ExtendedColorType::Rgb8,
    )?;
    Ok(Bytes::from(output))
}

async fn portrait(
    State(images): State<Arc<Vec<Bytes>>>,
    AxumPath(index): AxumPath<String>,
) -> Response {
    let index = index.strip_prefix("fixture-").unwrap_or(&index);
    let image = index
        .strip_suffix(".png")
        .and_then(|i| i.parse::<usize>().ok())
        .and_then(|i| images.get(i));
    match image {
        Some(bytes) => (
            [("content-type", "image/png"), ("cache-control", "no-store")],
            bytes.clone(),
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn showcase_manifest() -> Json<Value> {
    let entries = (0..3)
        .map(|i| {
            json!({
                "id":if i == 0 {"sc001".to_owned()} else {format!("fixture-sample-{i}")},"title":format!("测试样张 {}", i + 1),
                "story":"临时测试工作室的合成立绘。",
                "category":"Fixture","char":"nene","rating":"All","attempt":0,"type":"scene",
                "image":format!("images/fixture-{i}.png"),"thumb":format!("thumbs/fixture-{i}.png"),
                "width":160,"height":200,"thumbWidth":160,"thumbHeight":200
            })
        })
        .collect::<Vec<_>>();
    Json(
        json!({"sceneCount":3,"entryCount":3,"counts":{"All":3,"R15":0,"R18":0},"entries":entries}),
    )
}

async fn fixture_health() -> Json<Value> {
    Json(json!({"ok":true,"runtime":"rust","fixture":true,"local":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_only_synthetic_catalog_and_valid_deterministic_portraits() {
        let temp = tempfile::tempdir().unwrap();
        let database = temp.path().join("runtime/content/catalog.sqlite");
        seed_catalog(&temp.path().join("seed"), database.clone()).unwrap();
        let db = rusqlite::Connection::open(database).unwrap();
        let count = |kind: &str| {
            db.query_row(
                "SELECT count(*) FROM content_records WHERE kind=?1",
                [kind],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!(count("character"), 5);
        assert_eq!(count("scene"), 1);
        for index in 0..3 {
            let bytes = portrait_png(index).unwrap();
            assert_eq!(bytes, portrait_png(index).unwrap());
            let img = image::load_from_memory(&bytes).unwrap();
            assert_eq!((img.width(), img.height()), (160, 200));
            let thumb = image::load_from_memory(&portrait_webp(index).unwrap()).unwrap();
            assert_eq!(img.to_rgb8(), thumb.to_rgb8());
        }
        assert_ne!(portrait_png(0).unwrap(), portrait_png(1).unwrap());
    }
}
