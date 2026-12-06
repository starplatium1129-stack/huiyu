use crate::error::{ApiError, Result};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Rgb, RgbImage};
use serde::Deserialize;
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};
use tokio_util::sync::CancellationToken;

mod graph_cache;
pub(crate) mod resident;

const DIRECTORY: &str = "_runners/onnxruntime";
const LIBRARY: &str = "onnxruntime.dll";
pub(crate) const RECEIPT: &str = "huiyu-ort-runtime.json";
pub(crate) const MANIFEST_JSON: &str =
    include_str!("../../tools/inference/managed-ort-runtime.windows-x64.json");

#[derive(Clone, Deserialize)]
pub(crate) struct PinnedFile {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

impl PinnedFile {
    fn valid(&self) -> bool {
        self.bytes > 0
            && self.sha256.len() == 64
            && self.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    pub fn present(&self, root: &Path) -> bool {
        checked_file(&root.join(&self.path)).is_ok_and(|meta| meta.len() == self.bytes)
    }

    pub fn verify(&self, root: &Path, cancel: &CancellationToken) -> Result<FileLease> {
        self.verify_file(root, cancel, false)
    }

    pub fn verify_full(&self, root: &Path, cancel: &CancellationToken) -> Result<FileLease> {
        self.verify_file(root, cancel, true)
    }

    fn verify_file(
        &self,
        root: &Path,
        cancel: &CancellationToken,
        full: bool,
    ) -> Result<FileLease> {
        let path = root.join(&self.path);
        let mut lease = FileLease::open(&path)?;
        if lease.file.metadata()?.len() != self.bytes {
            return Err(integrity(&self.path));
        }
        if full {
            let before = crate::fast_trust::Fingerprint::of(&lease.file)?;
            if crate::fast_trust::full_sha256(&mut lease.file, cancel)? != self.sha256
                || crate::fast_trust::Fingerprint::of(&lease.file)? != before
            {
                return Err(integrity(&self.path));
            }
        } else {
            crate::fast_trust::verify_or_trust(&path, &mut lease.file, Some(&self.sha256), cancel)
                .map_err(|error| {
                    if error.code == "NATIVE_INTEGRITY_FAILED" {
                        integrity(&self.path)
                    } else {
                        error
                    }
                })?;
        }
        Ok(lease)
    }
}

fn integrity(path: &str) -> ApiError {
    ApiError::new(
        409,
        "ONNX_INTEGRITY_FAILED",
        format!("ONNX 文件尺寸或 SHA-256 不符：{path}"),
    )
}

#[derive(Deserialize)]
pub(crate) struct Archive {
    #[serde(flatten)]
    pub file: PinnedFile,
    pub url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Manifest {
    schema_version: u32,
    pub runtime_id: String,
    directory: String,
    pub library: String,
    pub download_bytes: u64,
    pub required_free_bytes: u64,
    pub minimum_windows_build: u64,
    pub archive: Archive,
    pub files: Vec<PinnedFile>,
    pub sources: serde_json::Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RuntimeKind {
    WebGpu,
    LegacyDirectMl,
}

impl RuntimeKind {
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::WebGpu => "ort-1.31.1-win-x64-webgpu",
            Self::LegacyDirectMl => "ort-1.24.4-win-x64-directml",
        }
    }

    fn files(self) -> Result<&'static [PinnedFile]> {
        static LEGACY_FILES: LazyLock<[PinnedFile; 2]> = LazyLock::new(|| {
            [
                PinnedFile {
                    path: LIBRARY.into(),
                    bytes: 17_328_152,
                    sha256: "e7eedec6a6f26dc39dc948276a75ef6d2bee3fff944d874ceed0bbd3b97bff40"
                        .into(),
                },
                PinnedFile {
                    path: "onnxruntime_providers_shared.dll".into(),
                    bytes: 22_040,
                    sha256: "265c8daf29637cb259cac8be9f08f2cd45f3883f0f0e4949cbfddd5b4cbec3b6"
                        .into(),
                },
            ]
        });
        match self {
            Self::WebGpu => Ok(&manifest()?.files),
            Self::LegacyDirectMl => Ok(&*LEGACY_FILES),
        }
    }

    fn verify(self, dir: &Path, cancel: &CancellationToken) -> Result<Vec<FileLease>> {
        self.files()?
            .iter()
            .map(|file| file.verify(dir, cancel))
            .collect()
    }
}

fn parse_manifest(json: &str) -> Result<Manifest> {
    let manifest: Manifest = serde_json::from_str(json)?;
    if manifest.schema_version != 1
        || manifest.directory != DIRECTORY
        || manifest.runtime_id != RuntimeKind::WebGpu.id()
        || manifest.library != LIBRARY
        || manifest.files.len() != 3
        || ![LIBRARY, "dxcompiler.dll", "DirectML.dll"]
            .iter()
            .all(|name| manifest.files.iter().any(|f| f.path == *name && f.valid()))
        || !manifest.archive.file.valid()
        || manifest.archive.file.path != "onnxruntime-node-1.31.1.tgz"
        || manifest.archive.url
            != "https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz"
        || manifest.download_bytes != manifest.archive.file.bytes
        || manifest.required_free_bytes < 256 * 1024 * 1024
        || manifest.required_free_bytes < manifest.download_bytes
        || manifest.minimum_windows_build != 19045
    {
        return Err(ApiError::invalid("ONNX Runtime 清单无效"));
    }
    Ok(manifest)
}

pub(crate) fn manifest() -> Result<&'static Manifest> {
    static MANIFEST: LazyLock<Result<Manifest>> = LazyLock::new(|| parse_manifest(MANIFEST_JSON));
    MANIFEST
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

#[derive(Deserialize)]
pub(crate) struct AuxiliaryModel {
    id: String,
    pub path: String,
    pub revision: String,
    pub files: Vec<PinnedFile>,
}

pub(crate) fn auxiliary_model(id: &str) -> &'static AuxiliaryModel {
    #[derive(Deserialize)]
    struct AuxiliaryManifest {
        resources: Vec<AuxiliaryModel>,
    }
    static MODELS: LazyLock<AuxiliaryManifest> = LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../tools/inference/managed-auxiliary-models.json"
        ))
        .expect("bundled auxiliary model manifest")
    });
    MODELS
        .resources
        .iter()
        .find(|model| model.id == id)
        .expect("bundled ONNX model")
}

pub(crate) fn runtime_dir(models_root: &Path) -> PathBuf {
    models_root.join(DIRECTORY)
}

pub(crate) fn is_installed(models_root: &Path) -> bool {
    installed_runtime_dir(&runtime_dir(models_root)).is_ok()
}

pub(crate) fn installed_runtime_dir(dir: &Path) -> Result<RuntimeKind> {
    let receipt = dir.join(RECEIPT);
    let receipt_meta = checked_file(&receipt)?;
    if receipt_meta.len() > 4096 {
        return Err(integrity(RECEIPT));
    }
    let reader = FileLease::open(&receipt)?.file;
    let receipt: serde_json::Value = serde_json::from_reader(reader.take(4096))?;
    if receipt["schemaVersion"] != 1 {
        return Err(integrity(RECEIPT));
    }
    let kind = [RuntimeKind::WebGpu, RuntimeKind::LegacyDirectMl]
        .into_iter()
        .find(|kind| receipt["runtimeId"] == kind.id())
        .ok_or_else(|| integrity(RECEIPT))?;
    let files = kind.files()?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        let name = entry.file_name();
        let binary = entry.path().extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("dll") || extension.eq_ignore_ascii_case("exe")
        });
        if !metadata.is_file()
            || reparse(&metadata)
            || (binary && !files.iter().any(|file| name == file.path.as_str()))
        {
            return Err(ApiError::invalid(
                "ONNX Runtime 目录包含链接、子目录或未登记的二进制文件",
            ));
        }
    }
    for file in files {
        if !file.present(dir) {
            return Err(integrity(&file.path));
        }
    }
    Ok(kind)
}

struct Runtime {
    path: PathBuf,
    kind: RuntimeKind,
    environment: Arc<ort::environment::Environment>,
    _files: Vec<FileLease>,
    #[cfg(windows)]
    _libraries: Vec<libloading::os::windows::Library>,
}

static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);

pub(crate) fn legacy_runtime_loaded() -> bool {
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

pub(crate) fn verify_runtime_files(dir: &Path, cancel: &CancellationToken) -> Result<RuntimeKind> {
    let kind = installed_runtime_dir(dir)?;
    kind.verify(dir, cancel)?;
    Ok(kind)
}

#[derive(Clone, Copy)]
pub(crate) enum ExecutionPreference {
    CpuOnly,
    DirectMlThenCpu,
    WebGpuThenCpu,
}

pub(crate) fn create_session(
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

pub(crate) fn directml_present() -> bool {
    cfg!(windows)
        && std::env::var_os("SystemRoot").is_some_and(|root| {
            checked_file(&PathBuf::from(root).join("System32/DirectML.dll")).is_ok()
        })
}

pub(crate) fn ort_error(error: impl std::fmt::Display) -> ApiError {
    eprintln!("ONNX Runtime: {error}");
    ApiError::new(
        503,
        "ONNX_RUNTIME_FAILED",
        "ONNX Runtime 无法加载或执行模型",
    )
}

pub(crate) fn stopped(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "ONNX 推理已取消"));
    }
    Ok(())
}

/// The blocking inference owns its job slot until ORT returns. RunOptions lets
/// cancellation request termination without racing the release of the session.
pub(crate) fn run_options(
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

pub(crate) fn reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn unsafe_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "ONNX path contains a link or an unexpected entry",
    )
}

fn checked_file(path: &Path) -> io::Result<Metadata> {
    check_parents(path)?;
    let meta = fs::symlink_metadata(path)?;
    if reparse(&meta) || !meta.is_file() {
        return Err(unsafe_path());
    }
    Ok(meta)
}

pub(crate) fn check_parents(path: &Path) -> io::Result<()> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(unsafe_path());
    }
    for parent in path
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let meta = fs::symlink_metadata(parent)?;
        if reparse(&meta) || !meta.is_dir() {
            return Err(unsafe_path());
        }
    }
    Ok(())
}

pub(crate) struct FileLease {
    pub file: File,
    #[cfg(windows)]
    _directories: Vec<File>,
}

#[cfg(windows)]
pub(crate) fn pin_parents(path: &Path) -> io::Result<Vec<File>> {
    use std::os::windows::fs::OpenOptionsExt;
    check_parents(path)?;
    let mut pins = Vec::new();
    for parent in path
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let dir = OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .custom_flags(0x0200_0000 | 0x0020_0000) // Backup semantics and open reparse point.
            .open(parent)?;
        let meta = dir.metadata()?;
        if reparse(&meta) || !meta.is_dir() {
            return Err(unsafe_path());
        }
        pins.push(dir);
    }
    Ok(pins)
}

impl FileLease {
    pub fn open(path: &Path) -> Result<Self> {
        #[cfg(not(windows))]
        checked_file(path)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        let directories = {
            use std::os::windows::fs::OpenOptionsExt;
            const OPEN_REPARSE: u32 = 0x0020_0000;
            options.share_mode(1).custom_flags(OPEN_REPARSE);
            pin_parents(path)?
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path)?;
        let meta = file.metadata()?;
        if reparse(&meta) || !meta.is_file() {
            return Err(unsafe_path().into());
        }
        Ok(Self {
            file,
            #[cfg(windows)]
            _directories: directories,
        })
    }
}

pub(crate) fn decode_image(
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

pub(crate) fn rgb_on_white(image: &DynamicImage) -> RgbImage {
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

#[cfg(test)]
pub(crate) fn test_installation(models_root: &Path) {
    test_installation_kind(models_root, RuntimeKind::WebGpu);
}

#[cfg(test)]
fn test_installation_kind(models_root: &Path, kind: RuntimeKind) {
    let dir = runtime_dir(models_root);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join(RECEIPT),
        serde_json::json!({
            "schemaVersion": 1, "runtimeId": kind.id()
        })
        .to_string(),
    )
    .unwrap();
    for file in kind.files().unwrap() {
        File::create(dir.join(&file.path))
            .unwrap()
            .set_len(file.bytes)
            .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_runtime_manifest_and_rejects_unsafe_entries() {
        assert_eq!(manifest().unwrap().download_bytes, 115_391_311);
        let mut json: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        json["files"][1]["path"] = "../onnxruntime_providers_shared.dll".into();
        assert!(parse_manifest(&json.to_string()).is_err());
        let temp = tempfile::tempdir().unwrap();
        let dir = runtime_dir(temp.path());
        test_installation(temp.path());
        assert!(is_installed(temp.path()));
        assert!(verify_runtime_files(&dir, &CancellationToken::new()).is_err());
        fs::write(dir.join("extra.DLL"), b"extra").unwrap();
        assert!(!is_installed(temp.path()));
    }

    #[test]
    fn recognizes_legacy_runtime_with_its_own_file_pins() {
        let temp = tempfile::tempdir().unwrap();
        let dir = runtime_dir(temp.path());
        test_installation_kind(temp.path(), RuntimeKind::LegacyDirectMl);
        assert_eq!(
            installed_runtime_dir(&dir).unwrap(),
            RuntimeKind::LegacyDirectMl
        );
        assert!(is_installed(temp.path()));
        assert_eq!(
            verify_runtime_files(&dir, &CancellationToken::new())
                .unwrap_err()
                .code,
            "ONNX_INTEGRITY_FAILED"
        );
        fs::write(dir.join("dxcompiler.dll"), b"extra").unwrap();
        assert!(!is_installed(temp.path()));
    }
}
