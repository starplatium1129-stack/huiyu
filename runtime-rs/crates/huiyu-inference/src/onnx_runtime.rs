//! ONNX execution: DLL lifetime, session creation, graph cache and pixel conversion.
//! Re-export the historical API while keeping installation and file pins engine-independent.
use crate::error::{ApiError, Result};
use huiyu_runtime_distribution::{onnx::LIBRARY, verified_file::checked_file};
pub use huiyu_runtime_distribution::onnx::{
    Archive, AuxiliaryModel, MANIFEST_JSON, Manifest, RECEIPT, RuntimeKind, auxiliary_model,
    installed_runtime_dir, is_installed, manifest, runtime_dir, verify_runtime_files,
};
#[cfg(any(test, feature = "test-support"))]
pub use huiyu_runtime_distribution::onnx::test_installation;
pub use huiyu_runtime_distribution::verified_file::{FileLease, PinnedFile, check_parents, reparse, stopped};
#[cfg(windows)]
pub use huiyu_runtime_distribution::verified_file::pin_parents;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Rgb, RgbImage};
use std::{io, path::{Path, PathBuf}, sync::{Arc, Mutex}};
use tokio_util::sync::CancellationToken;

mod graph_cache;
pub mod resident;

struct Runtime {
    path: PathBuf,
    kind: RuntimeKind,
    environment: Arc<ort::environment::Environment>,
    _files: Vec<FileLease>,
    #[cfg(windows)]
    _libraries: Vec<libloading::os::windows::Library>,
}

static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);

pub fn legacy_runtime_loaded() -> bool {
    RUNTIME.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref().is_some_and(|runtime| runtime.kind == RuntimeKind::LegacyDirectMl)
}

fn verify_and_init(
    models_root: &Path,
    cancel: &CancellationToken,
) -> Result<(Arc<ort::environment::Environment>, RuntimeKind)> {
    let mut runtime = RUNTIME
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let dir = runtime_dir(models_root);
    let kind = installed_runtime_dir(&dir)?;
    let dll_path = dir.join(LIBRARY);
    let canonical = dll_path.canonicalize()?;
    if let Some(loaded) = runtime.as_ref() {
        if loaded.path != canonical || loaded.kind != kind || crate::fast_trust::strict() {
            // Two configured model roots can share the same already verified library.
            // Confirm the second installation before accepting it.
            kind.verify(&dir, cancel)?;
        }
        return Ok((loaded.environment.clone(), loaded.kind));
    }
    let files = kind.verify(&dir, cancel)?;
    let canonical = dll_path.canonicalize()?;
    #[cfg(windows)]
    let libraries = {
        use libloading::os::windows::{
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
        };
        // Preload pinned dependencies so delay-loading also uses these copies.
        let mut libraries = Vec::new();
        if kind == RuntimeKind::WebGpu {
            for name in ["DirectML.dll", "dxcompiler.dll"] {
                libraries.push(
                    unsafe {
                        Library::load_with_flags(
                            canonical.with_file_name(name),
                            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
                        )
                    }
                    .map_err(ort_error)?,
                );
            }
        }
        // ort takes its own reference using the same absolute path.
        libraries.push(
            unsafe {
                Library::load_with_flags(
                    &canonical,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
                )
            }
            .map_err(ort_error)?,
        );
        libraries
    };
    let environment = Arc::new(
        ort::init_from(&canonical)
            .map_err(ort_error)?
            .build()
            .map_err(ort_error)?,
    );
    *runtime = Some(Runtime {
        path: canonical,
        kind,
        environment: environment.clone(),
        _files: files,
        #[cfg(windows)]
        _libraries: libraries,
    });
    Ok((environment, kind))
}

#[derive(Clone, Copy)]
pub enum ExecutionPreference {
    CpuOnly,
    DirectMlThenCpu,
    WebGpuThenCpu,
}

pub fn create_session(
    models_root: &Path,
    model_path: &Path,
    model_sha256: &str,
    preference: ExecutionPreference,
    cancel: &CancellationToken,
) -> Result<(ort::session::Session, &'static str)> {
    use ort::session::Session;
    let model = FileLease::open(model_path)?;
    let (environment, kind) = verify_and_init(models_root, cancel)?;
    let cache = if crate::fast_trust::strict() {
        None
    } else {
        graph_cache::GraphCache::open(models_root, model.file.metadata()?.len(), kind)
    };
    let accelerated = match preference {
        ExecutionPreference::WebGpuThenCpu if kind == RuntimeKind::WebGpu => Some((
            "webgpu",
            ort::ep::WebGPU::default()
                .with_dawn_backend_type(ort::ep::webgpu::DawnBackendType::D3D12)
                .build(),
        )),
        ExecutionPreference::WebGpuThenCpu => {
            eprintln!("ONNX WebGPU is unavailable on {}; using CPU", kind.id());
            None
        }
        ExecutionPreference::DirectMlThenCpu
            if kind == RuntimeKind::WebGpu || directml_present() =>
        {
            Some((
                "directml",
                ort::ep::DirectML::default().with_device_id(0).build(),
            ))
        }
        _ => None,
    };
    if let Some((device, provider)) = accelerated {
        let gpu = || {
            Session::builder(&environment)
                .map_err(ort_error)?
                .with_memory_pattern(false)
                .map_err(ort_error)?
                .with_parallel_execution(false)
                .map_err(ort_error)?
                .with_execution_providers([provider.clone().error_on_failure()])
                .map_err(ort_error)
        };
        match graph_cache::load(
            cache.as_ref(),
            model_path,
            model_sha256,
            device,
            gpu,
            cancel,
        ) {
            Ok(session) => return Ok((session, device)),
            Err(error) => {
                stopped(cancel)?;
                eprintln!("ONNX {device} session: {error}; using CPU");
            }
        }
    }
    let cpu_threads = std::thread::available_parallelism().map_or(1, |count| count.get().min(8));
    let cpu = || {
        Session::builder(&environment)
            .map_err(ort_error)?
            .with_intra_threads(cpu_threads)
            .map_err(ort_error)
    };
    let session = graph_cache::load(cache.as_ref(), model_path, model_sha256, "cpu", cpu, cancel)?;
    Ok((session, "cpu"))
}

pub fn directml_present() -> bool {
    cfg!(windows)
        && std::env::var_os("SystemRoot").is_some_and(|root| {
            checked_file(&PathBuf::from(root).join("System32/DirectML.dll")).is_ok()
        })
}

pub fn ort_error(error: impl std::fmt::Display) -> ApiError {
    eprintln!("ONNX Runtime: {error}");
    ApiError::new(
        503,
        "ONNX_RUNTIME_FAILED",
        "ONNX Runtime 无法加载或执行模型",
    )
}

/// The blocking inference owns its job slot until ORT returns. RunOptions lets
/// cancellation request termination without racing the release of the session.
pub fn run_options(
    cancel: &CancellationToken,
) -> Result<(Arc<ort::session::RunOptions>, tokio_util::sync::DropGuard)> {
    stopped(cancel)?;
    let options = Arc::new(ort::session::RunOptions::new().map_err(ort_error)?);
    let done = CancellationToken::new();
    let watcher_done = done.clone();
    let watcher_options = options.clone();
    let cancel = cancel.clone();
    tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = watcher_done.cancelled() => {}
            _ = cancel.cancelled() => { let _ = watcher_options.terminate(); }
        }
    });
    Ok((options, done.drop_guard()))
}

pub fn decode_image(
    bytes: &[u8],
    max_side: u32,
    max_pixels: u64,
    allow_gif: bool,
) -> Result<(DynamicImage, ImageFormat)> {
    let invalid = || ApiError::new(400, "INVALID_IMAGE", "图片格式、尺寸无效或无法解码");
    let format = image::guess_format(bytes).map_err(|_| invalid())?;
    if !(matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) || (allow_gif && format == ImageFormat::Gif))
    {
        return Err(invalid());
    }
    let mut reader = ImageReader::with_format(io::Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(max_side);
    limits.max_image_height = Some(max_side);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > max_pixels {
        return Err(invalid());
    }
    let orientation = decoder.orientation().map_err(|_| invalid())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    image.apply_orientation(orientation);
    Ok((image, format))
}

pub fn rgb_on_white(image: &DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        return image.to_rgb8();
    }
    let rgba = image.to_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, a] = rgba.get_pixel(x, y).0;
        let a = u16::from(a);
        Rgb([r, g, b].map(|channel| ((u16::from(channel) * a + 255 * (255 - a) + 127) / 255) as u8))
    })
}
