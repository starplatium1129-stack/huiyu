//! Pinned speech.cpp and GGUF setup. Only a successful worker probe may publish
//! an installation. The versioned paths remain immutable to a running worker;
//! a single small receipt commits both components, not the user's voice settings.
use crate::{
    artifact::{Artifact, validate_artifacts},
    fast_trust::{self, Fingerprint},
    install::{safe_directory, stopped},
    native_runners,
    verified_file::{self, FileLease, PinnedFile, reparse},
};
use huiyu_core::{
    error::{ApiError, Result},
    zip64::{self, ZipLimits},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{self, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tokio_util::sync::CancellationToken;

pub const MANIFEST_JSON: &str = include_str!("../../../../tools/voice/managed-irodori.json");
const NOTICES: &[(&str, &[u8])] = &[
    (
        "NOTICE.txt",
        include_bytes!("../../../../tools/voice/irodori-licenses/NOTICE.txt"),
    ),
    (
        "speech-cpp-MIT.txt",
        include_bytes!("../../../../tools/voice/irodori-licenses/speech-cpp-MIT.txt"),
    ),
    (
        "ggml-MIT.txt",
        include_bytes!("../../../../tools/voice/irodori-licenses/ggml-MIT.txt"),
    ),
    (
        "irodori-model-MIT.txt",
        include_bytes!("../../../../tools/voice/irodori-licenses/irodori-model-MIT.txt"),
    ),
    (
        "dacvae-APACHE-2.0.txt",
        include_bytes!("../../../../tools/voice/irodori-licenses/dacvae-APACHE-2.0.txt"),
    ),
];
const LOCAL_MODEL: &str = "local";
const RECEIPT: &str = "installed.json";
const MAX_RECEIPT: u64 = 16 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    schema_version: u32,
    pub version: String,
    pub revision: String,
    pub worker_protocol: u32,
    pub source_url: String,
    pub license: String,
    pub platforms: Vec<Platform>,
    pub model: Model,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Platform {
    pub id: String,
    pub device: String,
    pub executable: String,
    pub archive: Artifact,
    files: Vec<PinnedFile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    pub revision: String,
    pub source_url: String,
    pub license: String,
    pub codec_license: String,
    pub file: Artifact,
}

fn lower_hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn pinned(artifact: &Artifact) -> PinnedFile {
    PinnedFile {
        path: artifact.path.clone(),
        bytes: artifact.bytes,
        sha256: artifact.sha256.clone(),
    }
}

pub fn manifest() -> Result<&'static Manifest> {
    static PARSED: LazyLock<Result<Manifest>> = LazyLock::new(|| {
        let invalid = || ApiError::invalid("随包 Irodori 下载清单无效，请更新绘遇后重试");
        let m: Manifest = serde_json::from_str(MANIFEST_JSON).map_err(|_| invalid())?;
        validate_artifacts(std::slice::from_ref(&m.model.file))?;
        if m.schema_version != 1
            || m.worker_protocol != 4
            || !native_runners::valid_semver(&m.version)
            || !lower_hex(&m.revision, 40)
            || !lower_hex(&m.model.revision, 40)
            || m.platforms.len() != 2
            || !zip64::is_safe_flat_filename(&m.model.file.path)
            || !m.model.file.path.ends_with(".gguf")
            || !lower_hex(&m.model.file.sha256, 64)
            || m.model.source_url
                != format!(
                    "https://huggingface.co/sakasegawa/Irodori-TTS-v5-Small-MF-GGUF/tree/{}",
                    m.model.revision
                )
            || m.model.file.url
                != format!(
                    "{}/{}",
                    m.model.source_url.replacen("/tree/", "/resolve/", 1),
                    m.model.file.path
                )
            || m.source_url
                != format!(
                    "https://github.com/nyosegawa/speech.cpp/releases/tag/v{}",
                    m.version
                )
        {
            return Err(invalid());
        }
        let mut platforms = HashSet::new();
        for p in &m.platforms {
            let (suffix, exe) = match p.id.as_str() {
                "windows-x64" => ("windows-x64-vulkan", "speech.exe"),
                "linux-x64-gnu" => ("linux-x64-cpu", "speech"),
                _ => return Err(invalid()),
            };
            let mut names = HashSet::new();
            validate_artifacts(std::slice::from_ref(&p.archive))?;
            if !platforms.insert(&p.id)
                || p.executable != exe
                || p.archive.path != format!("speech-{}-{suffix}.zip", m.version)
                || p.archive.url
                    != format!(
                        "https://github.com/nyosegawa/speech.cpp/releases/download/v{}/{}",
                        m.version, p.archive.path
                    )
                || !lower_hex(&p.archive.sha256, 64)
                || p.archive.bytes > 128 * 1024 * 1024
                || !p.files.iter().any(|f| f.path == exe)
                || p.files.len() > 32
                || p.files.iter().any(|f| {
                    !zip64::is_safe_flat_filename(&f.path)
                        || (!f.valid())
                        || !lower_hex(&f.sha256, 64)
                        || f.bytes > 128 * 1024 * 1024
                        || !(f.path == exe || p.id == "windows-x64" && f.path.ends_with(".dll"))
                        || !names.insert(f.path.to_ascii_lowercase())
                })
            {
                return Err(invalid());
            }
        }
        Ok(m)
    });
    PARSED
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

pub fn platform() -> Result<&'static Platform> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64", target_env = "gnu"))]
    let cpu_linux = {
        // glibc returns the address of its own static, NUL-terminated version string.
        let text = unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) };
        text.to_str()
            .ok()
            .and_then(|version| {
                let mut fields = version.split('.').map(str::parse::<u32>);
                Some((fields.next()?.ok()?, fields.next()?.ok()?))
            })
            .is_some_and(|version| version >= (2, 34))
    };
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64", target_env = "gnu")))]
    let cpu_linux = false;
    let id = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cpu_linux {
        "linux-x64-gnu"
    } else {
        return Err(ApiError::new(
            409,
            "IRODORI_PLATFORM",
            "Irodori 原生包需要 Windows x64 或 glibc ≥ 2.34 的 Linux x64",
        ));
    };
    manifest()?
        .platforms
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| ApiError::invalid("缺少当前系统的 Irodori 运行包"))
}

pub fn manifest_sha256() -> &'static str {
    static HASH: LazyLock<String> = LazyLock::new(|| {
        let mut hash = Sha256::new();
        hash.update(MANIFEST_JSON.as_bytes());
        for (name, contents) in NOTICES {
            hash.update(name.as_bytes());
            hash.update(contents);
        }
        hex::encode(hash.finalize())
    });
    &HASH
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    schema_version: u32,
    manifest_sha256: String,
    platform: String,
    runner_generation: String,
    model_generation: String,
    worker_protocol: u32,
    // Evidence from the files held during the successful worker load. This
    // passive view survives eviction from the general-purpose hash cache.
    runner_files: Vec<Fingerprint>,
    model_file: Fingerprint,
}

fn runner_root(workspace: &Path, m: &Manifest, p: &Platform) -> PathBuf {
    native_runners::runners_root(&workspace.join("inference/models"))
        .join("irodori-tts")
        .join(&m.version)
        .join(&p.id)
}

fn model_dir(workspace: &Path, generation: &str) -> PathBuf {
    let base = workspace.join("Voice/models/pretrained/Irodori-TTS");
    if generation == LOCAL_MODEL {
        base
    } else {
        base.join(generation)
    }
}

fn archive_dir(workspace: &Path, p: &Platform) -> PathBuf {
    workspace
        .join("Voice/.downloads/irodori-tts")
        .join(&p.archive.sha256)
}

fn read_receipt(root: &Path, p: &Platform, m: &Manifest) -> Option<Receipt> {
    let receipt = FileLease::open(&root.join(RECEIPT)).ok()?;
    let mut bytes = Vec::new();
    receipt
        .file
        .take(MAX_RECEIPT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_RECEIPT {
        return None;
    }
    let value: Receipt = serde_json::from_slice(&bytes).ok()?;
    (value.schema_version == 1
        && value.manifest_sha256 == manifest_sha256()
        && value.platform == p.id
        && value.worker_protocol == m.worker_protocol
        && value.runner_files.len() == p.files.len()
        && (value.runner_generation.len() == 32
            && value
                .runner_generation
                .bytes()
                .all(|b| b.is_ascii_alphanumeric()))
        && (value.model_generation == LOCAL_MODEL || lower_hex(&value.model_generation, 32)))
    .then_some(value)
}

// Never let another DLL in the directory participate in the official worker's
// automatic CPU/backend discovery. SDK files from the release are not installed.
fn check_runner_directory(root: &Path, p: &Platform) -> Result<()> {
    safe_directory(root)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let meta = fs::symlink_metadata(entry.path())?;
        if !meta.is_file()
            || reparse(&meta)
            || !(p
                .files
                .iter()
                .any(|pin| entry.file_name() == pin.path.as_str())
                || NOTICES.iter().any(|(name, _)| entry.file_name() == *name))
        {
            return Err(integrity("Irodori 运行目录包含未登记组件"));
        }
    }
    for (name, text) in NOTICES {
        let lease = FileLease::open(&root.join(name))?;
        let mut installed = Vec::new();
        lease
            .file
            .take(text.len() as u64 + 1)
            .read_to_end(&mut installed)?;
        if &installed != text {
            return Err(integrity("Irodori 许可证文件缺失或已更改"));
        }
    }
    Ok(())
}

fn known(path: &Path, pin: &PinnedFile) -> bool {
    fast_trust::has_file_receipt(&path.join(&pin.path), &pin.sha256)
}

pub fn presence(workspace: &Path) -> (bool, bool) {
    let (Ok(m), Ok(p)) = (manifest(), platform()) else {
        return (false, false);
    };
    let root = runner_root(workspace, m, p);
    let Some(r) = read_receipt(&root, p, m) else {
        return (false, false);
    };
    let runner = root.join(r.runner_generation);
    let model = model_dir(workspace, &r.model_generation);
    let matches = |path: &Path, expected: &Fingerprint| {
        FileLease::open(path)
            .and_then(|f| Ok(Fingerprint::of(&f.file)?))
            .is_ok_and(|current| current == *expected)
    };
    // These are last-probed fingerprints, not authority to launch a worker.
    // `installed_paths` still checks the upstream SHA-256 for every component.
    (
        check_runner_directory(&runner, p).is_ok()
            && p.files
                .iter()
                .zip(&r.runner_files)
                .all(|(pin, expected)| matches(&runner.join(&pin.path), expected)),
        matches(&model.join(&m.model.file.path), &r.model_file),
    )
}

pub struct Availability {
    pub installed: bool,
    pub runtime_download: bool,
    pub model_download: bool,
    pub download_bytes: u64,
    pub required_bytes: u64,
}

// The next model slot is deterministic while the existing receipt is unchanged,
// so the shared downloader can resume after an interrupted preparation. Keeping
// the prior slot avoids overwriting a user's file or a running worker's model.
fn next_model_slot(receipt: Option<&Receipt>, m: &Manifest) -> String {
    let mut hash = Sha256::new();
    hash.update(b"huiyu-irodori-model-slot-v1\0");
    hash.update(m.model.file.sha256.as_bytes());
    if let Some(receipt) = receipt {
        hash.update(receipt.model_generation.as_bytes());
    }
    hex::encode(&hash.finalize()[..16])
}

pub fn availability(workspace: &Path, p: &Platform) -> Result<Availability> {
    let m = manifest()?;
    let (runner, model) = presence(workspace);
    let receipt = read_receipt(&runner_root(workspace, m, p), p, m);
    let pending = model_dir(workspace, &next_model_slot(receipt.as_ref(), m));
    let model_pin = pinned(&m.model.file);
    let archives = archive_dir(workspace, p);
    let runtime_download = !runner && !known(&archives, &pinned(&p.archive));
    let model_download = !model
        && !known(&pending, &model_pin)
        && !known(&model_dir(workspace, LOCAL_MODEL), &model_pin);
    let download_bytes = (if runtime_download { p.archive.bytes } else { 0 })
        + (if model_download {
            m.model.file.bytes
        } else {
            0
        });
    let remaining = |dir: &Path, art: &Artifact| {
        let part = dir.join(format!(".huiyu-{}.part", art.sha256));
        let retained = verified_file::checked_file(&part)
            .ok()
            .map_or(0, |m| m.len().min(art.bytes));
        art.bytes.saturating_sub(retained).saturating_add(65536)
    };
    let required_bytes = (if runtime_download {
        remaining(&archives, &p.archive)
    } else {
        0
    }) + (if model_download {
        remaining(&pending, &m.model.file)
    } else {
        0
    }) + (if runner {
        0
    } else {
        p.files.iter().map(|f| f.bytes).sum::<u64>() + 65536
    });
    Ok(Availability {
        installed: runner && model,
        runtime_download,
        model_download,
        download_bytes,
        required_bytes,
    })
}

fn integrity(message: &str) -> ApiError {
    ApiError::new(409, "IRODORI_INTEGRITY_FAILED", message)
}

fn changed() -> ApiError {
    ApiError::new(
        409,
        "IRODORI_INSTALL_CHANGED",
        "Irodori 文件或安装记录已变化，请重新检查并确认",
    )
}

struct Checked {
    path: PathBuf,
    _lease: FileLease,
    fingerprint: Fingerprint,
}

impl Checked {
    fn verify(dir: &Path, pin: &PinnedFile, cancel: &CancellationToken) -> Result<Self> {
        let path = dir.join(&pin.path);
        let mut lease = FileLease::open(&path)?;
        let fingerprint = Fingerprint::of(&lease.file)?;
        if lease.file.metadata()?.len() != pin.bytes {
            return Err(integrity(&format!("Irodori 文件尺寸不符：{}", pin.path)));
        }
        fast_trust::verify_or_trust(&path, &mut lease.file, Some(&pin.sha256), cancel)?;
        if Fingerprint::of(&lease.file)? != fingerprint {
            return Err(changed());
        }
        let checked = Self {
            path,
            _lease: lease,
            fingerprint,
        };
        if !checked.unchanged() {
            return Err(changed());
        }
        Ok(checked)
    }

    fn unchanged(&self) -> bool {
        FileLease::open(&self.path)
            .and_then(|lease| Ok(Fingerprint::of(&lease.file)?))
            .is_ok_and(|fingerprint| fingerprint == self.fingerprint)
    }
}

// Keep the component leases for the worker lifetime. Presence checks do not
// imply readiness, and every launch revalidates these pins before using paths.
pub struct InstalledPaths {
    pub executable: PathBuf,
    pub model: PathBuf,
    runner: Vec<Checked>,
    weights: Checked,
}

impl InstalledPaths {
    pub fn unchanged(&self) -> bool {
        self.weights.unchanged() && self.runner.iter().all(Checked::unchanged)
    }
}

fn verify_runner(dir: &Path, p: &Platform, cancel: &CancellationToken) -> Result<Vec<Checked>> {
    check_runner_directory(dir, p)?;
    p.files
        .iter()
        .map(|file| Checked::verify(dir, file, cancel))
        .collect()
}

pub fn installed_paths(workspace: &Path, cancel: &CancellationToken) -> Result<InstalledPaths> {
    let (m, p) = (manifest()?, platform()?);
    let root = runner_root(workspace, m, p);
    let receipt = read_receipt(&root, p, m).ok_or_else(|| {
        ApiError::new(
            409,
            "IRODORI_NOT_INSTALLED",
            "Irodori 尚未通过本机工作器验收，请先安装或修复",
        )
    })?;
    let dir = root.join(&receipt.runner_generation);
    let runner = verify_runner(&dir, p, cancel)?;
    let weights = Checked::verify(
        &model_dir(workspace, &receipt.model_generation),
        &pinned(&m.model.file),
        cancel,
    )?;
    if read_receipt(&root, p, m).as_ref() != Some(&receipt) {
        return Err(changed());
    }
    Ok(InstalledPaths {
        executable: dir.join(&p.executable),
        model: weights.path.clone(),
        runner,
        weights,
    })
}

pub struct Download {
    pub directory: PathBuf,
    pub artifact: Artifact,
}

impl Download {
    /// Only the unselected, dedicated managed download slot can be reset. A
    /// conflicting ordinary file is retained, never overwritten by a repair.
    pub fn retain_conflict(&self, cancel: &CancellationToken) -> Result<()> {
        stopped(cancel)?;
        safe_directory(&self.directory)?;
        let path = self.directory.join(&self.artifact.path);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Ok(meta) if !meta.is_file() || reparse(&meta) => {
                return Err(integrity("Irodori 下载路径不是普通文件"));
            }
            Err(e) => return Err(e.into()),
            _ => {}
        }
        match Checked::verify(&self.directory, &pinned(&self.artifact), cancel) {
            Ok(_) => return Ok(()),
            Err(e)
                if e.code == "IRODORI_INTEGRITY_FAILED" || e.code == "NATIVE_INTEGRITY_FAILED" => {}
            Err(e) => return Err(e),
        }
        stopped(cancel)?;
        let backup = tempfile::Builder::new()
            .prefix("unverified-")
            .tempdir_in(&self.directory)?;
        #[cfg(windows)]
        let _pins = verified_file::pin_parents(&path)?;
        crate::sd_cpp_install::rename_with_retry(&path, &backup.path().join(&self.artifact.path))?;
        let _ = backup.keep();
        Ok(())
    }
}

pub struct Preparation {
    workspace: PathBuf,
    root: PathBuf,
    previous: Option<Receipt>,
    platform: &'static Platform,
    manifest: &'static Manifest,
    reused_runner: Option<(String, Vec<Checked>)>,
    reused_model: Option<Checked>,
    model_generation: String,
    pub runner_download: Option<Download>,
    pub model_download: Option<Download>,
}

impl Preparation {
    pub fn begin(workspace: &Path, cancel: &CancellationToken) -> Result<Self> {
        let (m, p) = (manifest()?, platform()?);
        let root = runner_root(workspace, m, p);
        let prior = read_receipt(&root, p, m);
        let reused_runner = prior.as_ref().and_then(|r| {
            verify_runner(&root.join(&r.runner_generation), p, cancel)
                .ok()
                .map(|lease| (r.runner_generation.clone(), lease))
        });
        stopped(cancel)?;
        let candidate_slot = next_model_slot(prior.as_ref(), m);
        let mut selected = None;
        for slot in [
            prior.as_ref().map(|r| r.model_generation.as_str()),
            Some(LOCAL_MODEL),
            Some(candidate_slot.as_str()),
        ]
        .into_iter()
        .flatten()
        {
            if let Ok(lease) =
                Checked::verify(&model_dir(workspace, slot), &pinned(&m.model.file), cancel)
            {
                selected = Some((slot.to_owned(), lease));
                break;
            }
            stopped(cancel)?;
        }
        let (model_generation, reused_model) = selected
            .map(|(slot, lease)| (slot, Some(lease)))
            .unwrap_or((candidate_slot, None));
        let archives = archive_dir(workspace, p);
        let runner_download = if reused_runner.is_none()
            && Checked::verify(&archives, &pinned(&p.archive), cancel).is_err()
        {
            Some(Download {
                directory: archives,
                artifact: p.archive.clone(),
            })
        } else {
            None
        };
        stopped(cancel)?;
        let model_download = reused_model.is_none().then(|| Download {
            directory: model_dir(workspace, &model_generation),
            artifact: m.model.file.clone(),
        });
        Ok(Self {
            workspace: workspace.to_owned(),
            root,
            previous: prior,
            platform: p,
            manifest: m,
            reused_runner,
            reused_model,
            model_generation,
            runner_download,
            model_download,
        })
    }

    pub fn stage(self, cancel: &CancellationToken) -> Result<Staged> {
        let (m, p) = (self.manifest, self.platform);
        stopped(cancel)?;
        if read_receipt(&self.root, p, m) != self.previous {
            return Err(changed());
        }
        let mut temporary = None;
        let (generation, runner) = if let Some(reused) = self.reused_runner {
            reused
        } else {
            let archive = archive_dir(&self.workspace, p);
            safe_directory(&self.root)?;
            fs::create_dir_all(&self.root)?;
            safe_directory(&self.root)?;
            #[cfg(windows)]
            let _pins = verified_file::pin_parents(&self.root.join(RECEIPT))?;
            let staged = tempfile::Builder::new()
                .prefix("")
                .rand_bytes(32)
                .tempdir_in(&self.root)?;
            let dir = staged.path();
            let generation = dir
                .file_name()
                .and_then(|part| part.to_str())
                .ok_or_else(changed)?
                .to_owned();
            let files = unpack(&archive, dir, p, cancel)?;
            temporary = Some(staged);
            (generation, files)
        };
        let weights = match self.reused_model {
            Some(lease) => lease,
            None => Checked::verify(
                &model_dir(&self.workspace, &self.model_generation),
                &pinned(&m.model.file),
                cancel,
            )?,
        };
        let paths = InstalledPaths {
            executable: self.root.join(&generation).join(&p.executable),
            model: weights.path.clone(),
            runner,
            weights,
        };
        let receipt = Receipt {
            schema_version: 1,
            manifest_sha256: manifest_sha256().into(),
            platform: p.id.clone(),
            runner_generation: generation,
            model_generation: self.model_generation,
            worker_protocol: m.worker_protocol,
            runner_files: paths
                .runner
                .iter()
                .map(|file| file.fingerprint.clone())
                .collect(),
            model_file: paths.weights.fingerprint.clone(),
        };
        Ok(Staged {
            paths,
            temporary,
            root: self.root,
            previous: self.previous,
            receipt,
        })
    }
}

pub struct Staged {
    pub paths: InstalledPaths,
    // Drop the leases before TempDir cleanup (required by Windows sharing mode).
    temporary: Option<tempfile::TempDir>,
    root: PathBuf,
    previous: Option<Receipt>,
    receipt: Receipt,
}

impl Staged {
    /// Call only after the owned CPU worker loaded these exact staged assets and exited.
    pub fn publish(self, cancel: &CancellationToken) -> Result<()> {
        let (m, p) = (manifest()?, platform()?);
        stopped(cancel)?;
        check_runner_directory(&self.root.join(&self.receipt.runner_generation), p)?;
        if !self.paths.unchanged() || read_receipt(&self.root, p, m) != self.previous {
            return Err(changed());
        }
        let destination = self.root.join(RECEIPT);
        safe_directory(&self.root)?;
        #[cfg(windows)]
        let _pins = verified_file::pin_parents(&destination)?;
        match fs::symlink_metadata(&destination) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Ok(meta) if meta.is_file() && !reparse(&meta) => {}
            Err(e) => return Err(e.into()),
            _ => return Err(integrity("Irodori 安装记录路径不是普通文件")),
        }
        let mut temp = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(&mut temp, &self.receipt)?;
        temp.as_file_mut().sync_all()?;
        stopped(cancel)?;
        temp.persist(&destination).map_err(|e| e.error)?;
        if let Some(dir) = self.temporary {
            let _ = dir.keep();
        }
        Ok(())
    }
}

fn unpack(
    source: &Path,
    destination: &Path,
    p: &Platform,
    cancel: &CancellationToken,
) -> Result<Vec<Checked>> {
    let mut archive = pinned(&p.archive).verify(source, cancel)?;
    let before = Fingerprint::of(&archive.file)?;
    let (entries, offset) = zip64::read_entries(
        &mut archive.file,
        ZipLimits {
            max_files: 32,
            max_cd_bytes: 256 * 1024,
        },
    )
    .map_err(|e| e.into_api_error("Irodori 安装已取消"))?;
    let crc_table = zip64::crc32_table();
    let mut buffer = vec![0; 256 * 1024];
    let mut seen = HashSet::new();
    for entry in &entries {
        stopped(cancel)?;
        if !zip64::is_safe_flat_filename(&entry.name)
            || !seen.insert(entry.name.to_ascii_lowercase())
        {
            return Err(integrity("Irodori 压缩包路径或组件重复"));
        }
        let Some(pin) = p.files.iter().find(|pin| pin.path == entry.name) else {
            // This exact pinned release also contains development-only files.
            // Never materialize the Linux SDK's libspeech.so symlink.
            if (p.id == "linux-x64-gnu"
                && matches!(
                    entry.name.as_str(),
                    "libspeech.so" | "libspeech.so.4" | "speech.h"
                ))
                || (p.id == "windows-x64"
                    && matches!(entry.name.as_str(), "speech.h" | "speech.lib"))
            {
                continue;
            }
            return Err(integrity("Irodori 压缩包包含未登记组件"));
        };
        if entry.is_unix_symlink() || entry.uncompressed_size != pin.bytes {
            return Err(integrity("Irodori 运行组件尺寸或类型不符"));
        }
        zip64::seek_entry_data(&mut archive.file, entry, offset, true)
            .map_err(|e| e.into_api_error("Irodori 安装已取消"))?;
        #[cfg(windows)]
        let _pins = verified_file::pin_parents(&destination.join(&pin.path))?;
        let path = destination.join(&pin.path);
        let file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .open(&path)?;
        let cap = (pin.bytes as usize).clamp(8 * 1024, 512 * 1024);
        let mut writer = BufWriter::with_capacity(cap, file);
        let mut hash = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
        let (written, crc) = zip64::stream_entry(
            &mut archive.file,
            entry,
            pin.bytes,
            &crc_table,
            &mut buffer,
            cancel,
            |chunk| {
                writer.write_all(chunk)?;
                hash.update(chunk);
                Ok(())
            },
        )
        .map_err(|e| e.into_api_error("Irodori 安装已取消"))?;
        let file = writer.into_inner().map_err(|e| e.into_error())?;
        if written != pin.bytes
            || crc != entry.crc32
            || hex::encode(hash.finish().as_ref()) != pin.sha256
        {
            return Err(integrity(&format!(
                "Irodori 运行组件校验失败：{}",
                pin.path
            )));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(if pin.path == p.executable {
                0o700
            } else {
                0o600
            }))?;
        }
        file.sync_all()?;
        let fingerprint = Fingerprint::of(&file)?;
        drop(file);
        fast_trust::record_verified(&path, &pin.sha256, &fingerprint);
    }
    if Fingerprint::of(&archive.file)? != before {
        return Err(changed());
    }
    for (name, text) in NOTICES {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(destination.join(name))?;
        file.write_all(text)?;
        file.sync_all()?;
    }
    verify_runner(destination, p, cancel)
}
