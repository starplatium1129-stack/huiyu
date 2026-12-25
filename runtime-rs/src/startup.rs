mod timing;
use crate::{AppState, config::Config, host::HostAuthority, storage::Storage};
use axum::serve::ListenerExt;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut timing = timing::Timeline::start();
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.first().is_some_and(|arg| arg == "--fixture-mode") {
        return crate::fixture::run(&args).await;
    }
    #[cfg(windows)]
    if let [mode, id] = args.as_slice() && mode == "--anima-worker" {
        crate::generation::native::sd_cpp::worker::child(id)?;
        return Ok(());
    }
    let desktop_owned = args.iter().any(|arg| arg == "--desktop-owned");
    if desktop_owned {
        use std::io::Read;
        // Do not initialize services before the desktop attaches its Windows
        // Job Object. If the desktop exits during spawn/attach, stdin is EOF.
        let mut ready = [0; 6];
        std::io::stdin().read_exact(&mut ready)?;
        if &ready != b"owned\n" {
            return Err(
                std::io::Error::other("Desktop process ownership was not established").into(),
            );
        }
    }
    if crate::extract_7z::cli(&args)?.is_some() {
        return Ok(());
    }
    if let Some(result) = crate::catalog::cli(&args)? {
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }
    if let Some(result) = crate::resources::offline::cli(&args).await? {
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }
    if let Some(result) = crate::maintenance::cli::run(&args)? {
        println!("{}", serde_json::to_string_pretty(&result)?);
        if result.get("executable") == Some(&serde_json::Value::Bool(false))
            || result.get("ok") == Some(&serde_json::Value::Bool(false))
        {
            std::process::exit(1);
        }
        return Ok(());
    }
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!(
            "huiyu-runtime --app-root <path> [--bind 127.0.0.1:3000]\n  [--workspace-root <absolute-private-path> --workspace-id <id> [--create-workspace]]\nDesktop session: AICS_DESKTOP_GATEWAY_TOKEN + AICS_DESKTOP_SOURCE_PROFILE_ID.\nMaintenance recovery: huiyu-runtime maintenance-recovery --help\nOffline import: huiyu-runtime offline-import --help\nLocal tests: huiyu-runtime --fixture-mode [--app-root <path>] [--bind 127.0.0.1:0]"
        );
        return Ok(());
    }
    let mut config = Config::from_env()?;
    let _offline_session = crate::resources::offline::gateway_guard(&config)?;
    crate::fast_trust::init(&config.runtime_root, &config.cache_root());
    timing.mark("optionsAndGuards");
    config.prepare_content()?;
    timing.mark("contentSeed");
    let shutdown = CancellationToken::new();
    let signal = shutdown.clone();
    let signal_task = tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            signal.cancel();
        }
    });
    let prepare_config = config.clone();
    let prepare_cancel = shutdown.clone();
    let catalog_options = crate::catalog::Options::from_config(&config);
    let model_config = crate::generation::Config {
        legacy_sd_host: config.sd_host.clone(),
        comfy_host: config.comfy_host.clone(),
        ai_workspace_root: config.ai_workspace_root.clone(),
        runtime_root: config.runtime_root.clone(),
    };
    let transport = crate::upstream::LocalUpstream::new();
    let workspace_root = config.workspace_root.clone();
    let workspace_id = config.workspace_id.clone();
    let create_workspace = config.create_workspace;
    let config_root = config.config_root.clone();
    let image_model_config = model_config.clone();
    let image_transport = transport.clone();
    let image_shutdown = shutdown.clone();

    type StartupError = Box<dyn std::error::Error + Send + Sync>;

    // Overlap independent cold-start I/O: reference/data preparation, catalog open,
    // task workspace open, and native image bootstrap. When a catalog snapshot
    // exists, Catalog::open reads `data/catalog` while bootstrap::ensure only
    // checks/writes reference products, so both can safely run concurrently.
    let can_overlap_catalog = huiyu_core::config::has_catalog_snapshot(
        &prepare_config.content_root().join("data/catalog"),
    );
    let fts_options = catalog_options.clone();
    let catalog_task = async move {
        let open_catalog = move |options: crate::catalog::Options, cancel: CancellationToken| -> Result<bool, StartupError> {
            if cancel.is_cancelled() {
                return Ok(false);
            }
            let (mut catalog, needs_fts) = crate::catalog::Catalog::open_for_server(options)?;
            match catalog.sync_bundled_seed() {
                Ok(true) => eprintln!("Synced bundled catalog seed into local workspace"),
                Ok(false) => {}
                Err(error) => eprintln!(
                    "Bundled catalog sync skipped ({}): {}",
                    error.code, error.message
                ),
            }
            Ok(needs_fts)
        };
        if can_overlap_catalog {
            let cancel_for_catalog = prepare_cancel.clone();
            let bootstrap_handle = tokio::task::spawn_blocking(move || {
                let prepared = crate::bootstrap::ensure(&prepare_config, &prepare_cancel);
                let aggregate_ok = prepared.is_ok();
                if let Err(error) = prepared {
                    eprintln!(
                        "Data preparation incomplete ({}): {}",
                        error.code, error.message
                    );
                }
                aggregate_ok
            });
            let open_handle = tokio::task::spawn_blocking(move || {
                open_catalog(catalog_options, cancel_for_catalog)
            });
            let (bootstrap_res, open_res) = tokio::join!(bootstrap_handle, open_handle);
            let aggregate_ok = bootstrap_res.map_err(|e| -> StartupError { Box::new(e) })?;
            let needs_fts = open_res.map_err(|e| -> StartupError { Box::new(e) })??;
            Ok::<(bool, bool), StartupError>((aggregate_ok, needs_fts))
        } else {
            tokio::task::spawn_blocking(move || -> Result<(bool, bool), StartupError> {
                let prepared = crate::bootstrap::ensure(&prepare_config, &prepare_cancel);
                let aggregate_ok = prepared.is_ok();
                if let Err(error) = prepared {
                    // Source-mode startup retains the Node warning/degraded behavior. An
                    // unresolved maintenance journal still blocks data reads in the router.
                    eprintln!(
                        "Data preparation incomplete ({}): {}",
                        error.code, error.message
                    );
                }
                let needs_fts = open_catalog(catalog_options, prepare_cancel)?;
                Ok((aggregate_ok, needs_fts))
            })
            .await
            .map_err(|e| -> StartupError { Box::new(e) })?
        }
    };
    let workspace_task = async move {
        match (workspace_root, workspace_id) {
            (Some(root), Some(id)) => Ok::<_, StartupError>((
                Some(Storage::open(root, id, create_workspace).await?),
                None,
            )),
            _ => match config_root.as_deref() {
                Some(root) => match crate::host::open_task_workspace(root).await {
                    Ok((storage, pointer)) => Ok((Some(storage), Some(pointer))),
                    Err(error) => {
                        eprintln!("Desktop task workspace unavailable ({})", error.code);
                        Ok((None, None))
                    }
                },
                None => Ok((None, None)),
            },
        }
    };
    let images_task = tokio::task::spawn_blocking(move || {
        crate::images::ImageBootstrap::open(image_model_config, image_transport, image_shutdown)
    });
    let (catalog_res, workspace_res, images_res) =
        tokio::join!(catalog_task, workspace_task, images_task);
    let (aggregate_ok, needs_fts_backfill) =
        catalog_res.map_err(|e| -> Box<dyn std::error::Error> { e })?;
    timing.mark("aggregate");
    if shutdown.is_cancelled() {
        signal_task.abort();
        return Ok(());
    }
    timing.mark("catalogOpen");
    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    config.bind = listener.local_addr()?;
    config.gateway_origin = format!("http://{}", config.bind);
    timing.mark("bind");
    let (storage, workspace_candidate) =
        workspace_res.map_err(|e| -> Box<dyn std::error::Error> { e })?;
    if let Some(pointer) = workspace_candidate {
        config.workspace_candidate = Some(pointer);
    }
    timing.mark("workspaceOpen");
    let host = Arc::new(HostAuthority::new(
        storage.map(|storage| storage.with_native_images(crate::native_images::library_path(&config))),
        config.workspace_pointer.clone(),
        config.workspace_candidate.clone(),
    ));
    let images = images_res??;
    timing.mark("hostAndImageBootstrap");
    let mut state = AppState::new(Arc::new(config), host, shutdown.clone());
    let chat = Arc::new(crate::chat::ChatService::new());
    let voice = Arc::new(crate::voice::VoiceService::new(
        &state.config, shutdown.clone(), state.speculative.clone(),
    ));
    let interrogate = Arc::new(crate::interrogate::InterrogateService::new(
        &state.config,
        shutdown.clone(),
    ));
    let control = crate::control::ControlService::new(
        state.config.clone(), shutdown.clone(), voice.clone(), chat.clone(),
        Some(interrogate.clone()), Some(images.drawing_capabilities()), state.speculative.clone(),
    );
    let ports = crate::generation::RuntimePorts {
        control: Some(control.clone()), speculative: Some(state.speculative.clone()),
    };
    let images = Arc::new(images.finish(ports.clone()));
    // All three scopes start from the same verified settings and engine;
    // only the video scope projects its separately selected provider.
    let native = images.native_bootstrap();
    let gen_shutdown = shutdown.clone();
    let (generation, video) = tokio::task::spawn_blocking(move || -> Result<_, StartupError> {
        let generation = Arc::new(crate::generation::GenerationService::with_ports(
            model_config.clone(),
            transport.clone(),
            gen_shutdown.clone(),
            native.clone(),
            ports.clone(),
        )?);
        let video = Arc::new(crate::video::VideoService::new(
            model_config,
            transport,
            gen_shutdown,
            native,
            // Video never speculates: keep only its process-admission port.
            crate::generation::RuntimePorts { speculative: None, ..ports },
        )?);
        Ok((generation, video))
    })
    .await?
    .map_err(|e| -> Box<dyn std::error::Error> { e })?;
    timing.mark("modelServices");
    let tasks = Arc::new(crate::task_runtime::TaskRuntime::new(
        generation.clone(),
        images.clone(),
        video.clone(),
        shutdown.clone(),
    )?);
    if let Some(storage)=state.host.storage(){tasks.restore_studio(storage);}
    timing.mark("taskRuntimeAndRestoreScheduled");
    state.chat = Some(chat);
    state.voice = Some(voice.clone());
    state.generation = Some(generation);
    state.tasks = Some(tasks.clone());
    state.images = Some(images);
    state.video = Some(video);
    state.live2d = Some(Arc::new(crate::live2d::Live2dService::new(
        &state.config,
        shutdown.clone(),
    )));
    state.desktop_tools = Some(Arc::new(crate::desktop_tools::DesktopToolsService::new(
        &state.config,
        shutdown.clone(),
    )));
    state.maintenance = Some(Arc::new(crate::maintenance::MaintenanceService::new(
        &state.config,
    )));
    state.interrogate = Some(interrogate);
    state.remote = Some(Arc::new(crate::remote_content::RemoteAccess::new(
        &state.config,
        shutdown.clone(),
    )));
    state.resources = Some(Arc::new(crate::resources::Service::new(
        &state.config,
        shutdown.clone(),
    )?));
    state.media_packs = Some(crate::media_packs::MediaPacksService::new(
        &state.config,
        shutdown.clone(),
    ));
    control.start_watchdog();
    state.control = Some(control);
    timing.mark("auxServices");
    let app = crate::router(state.clone());
    timing.mark("router");
    if let Some(control) = &state.control {
        control.restore_guest_share(state.clone());
    }
    let channels = tokio::spawn(crate::companion_channels::run(state.clone()));
    let muse_tailnet = tokio::spawn(crate::chat::muse::tailnet::run(state.clone()));
    let remote_server = crate::images::remote::start(state.clone()).await;
    timing.mark("backgroundLaunch");
    println!(
        "{}",
        serde_json::json!({"event":"ready","origin":state.config.gateway_origin,"runtime":"rust","candidate":true})
    );
    if desktop_owned {
        // The parent wakes its authenticated handshake from this exact child
        // pipe. Leave the periodic probe available if stdout has already closed.
        let _ = std::io::Write::flush(&mut std::io::stdout());
        if let Some(generation) = state.generation.clone() {
            tokio::spawn(renderer_pressure(generation, voice.clone(), shutdown.clone()));
        }
    }
    timing.mark("candidateWritten");
    timing.finish(state.config.is_packaged(), aggregate_ok);
    if needs_fts_backfill && !shutdown.is_cancelled() {
        let cancel_fts = shutdown.clone();
        tokio::task::spawn_blocking(move || {
            if cancel_fts.is_cancelled() {
                return;
            }
            if let Err(error) = crate::catalog::Catalog::ensure_fts_index(fts_options) {
                eprintln!(
                    "Background catalog search index backfill skipped ({}): {}",
                    error.code, error.message
                );
            }
        });
    }
    let signal = shutdown.clone();
    let host = state.host.clone();
    // Interactive JSON and token streams must not wait for Nagle's batch timer.
    let listener = listener.tap_io(|stream| {
        if let Err(error) = stream.set_nodelay(true) {
            eprintln!("TCP_NODELAY: {error}");
        }
    });
    let served = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        signal.cancelled().await;
        host.jobs.close().await;
        host.drain().await;
    })
    .await;
    shutdown.cancel();
    let _ = channels.await;
    let _ = muse_tailnet.await;
    if let Some(mut server) = remote_server {
        if tokio::time::timeout(std::time::Duration::from_secs(5), &mut server)
            .await
            .is_err()
        {
            server.abort();
            let _ = server.await;
        }
    }
    voice.close().await;
    if let Some(service) = &state.live2d {
        service.close().await;
    }
    if let Some(tools) = &state.desktop_tools {
        tools.close().await;
    }
    tasks.close().await;
    if let Some(service) = &state.interrogate {
        service.close().await;
    }
    if let Some(service) = &state.media_packs {
        service.close().await;
    }
    if let Some(service) = &state.resources {
        service.close().await;
    }
    if let Some(service) = &state.control {
        service.close().await;
    }
    if let Some(storage) = state.host.storage() {
        storage.close().await?;
    }
    signal_task.abort();
    served?;
    Ok(())
}

/// A non-authoritative, expiring render-budget hint on the existing owned
/// gateway pipe. No HTTP polling, model load, or queue documents are needed.
async fn renderer_pressure(
    generation: Arc<crate::generation::GenerationService>,
    voice: Arc<crate::voice::VoiceService>,
    shutdown: CancellationToken,
) {
    use std::io::Write;
    use std::time::Duration;
    let wake = huiyu_core::inference_activity::desktop_wakeup();
    let mut busy_before = false;
    let mut renew = tokio::time::Instant::now();
    loop {
        if shutdown.is_cancelled() { return; }
        let busy = generation.native_inference_running() || voice.local_inference_running();
        let now = tokio::time::Instant::now();
        // Idle is silent. Renew the lease during a long run, including when a
        // renderer is opened halfway through it. Cloud speech has its own lane.
        if busy != busy_before || (busy && now >= renew) {
            let mut out = std::io::stdout().lock();
            if writeln!(out, "HUIYU_RENDER_PRESSURE_V1 {}", u8::from(busy)).and_then(|()| out.flush()).is_err() {
                return;
            }
            busy_before = busy;
            renew = now + Duration::from_secs(1);
        }
        // No idle timer or HTTP polls, even when the companion is closed.
        // Starts wake immediately; sample only an occupied lane for release.
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return,
            _ = wake.notified() => {},
            _ = tokio::time::sleep(Duration::from_millis(250)), if busy => {},
        }
    }
}
