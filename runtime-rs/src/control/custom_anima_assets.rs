//! Durable registration for user-provided Anima model and LoRA assets.
//!
//! The registry is deliberately independent from the official model manifest.
//! It records user-owned copies and metadata, but does not make an unknown
//! model pass the native adapter validator.

use crate::error::{ApiError, Result};
use huiyu_runtime_distribution::weight_header::{self, HeaderProbe, ProbeError, WeightKind};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const REGISTRY_VERSION: u64 = 1;
const MAX_ID_BYTES: usize = 128;
const MAX_METADATA_BYTES: usize = 128 * 1024;
const CHUNK: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AssetKind {
    Model,
    Lora,
}
impl AssetKind {
    fn key(self) -> &'static str {
        match self {
            Self::Model => "models",
            Self::Lora => "loras",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Lora => "lora",
        }
    }
}

pub(crate) struct Registry {
    ai_workspace_root: PathBuf,
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}
impl Registry {
    pub(crate) fn new(runtime_root: PathBuf, ai_workspace_root: PathBuf) -> Arc<Self> {
        let path = runtime_root.join("state/custom-anima-assets.json");
        Arc::new(Self {
            path,
            ai_workspace_root,
            lock: Arc::new(Mutex::new(())),
        })
    }

    pub(crate) fn snapshot(&self) -> Result<Value> {
        let _guard = self.lock.lock().map_err(|_| unavailable("资产注册表锁已损坏"))?;
        self.read_locked()
    }

    pub(crate) fn status_entries(&self) -> Result<(Vec<Value>, Vec<Value>)> {
        let value = self.snapshot()?;
        let models = entries_for_status(
            value.get("models"),
            AssetKind::Model,
            &self.destination_root(AssetKind::Model),
        );
        let loras = entries_for_status(
            value.get("loras"),
            AssetKind::Lora,
            &self.destination_root(AssetKind::Lora),
        );
        Ok((models, loras))
    }

    pub(crate) async fn create(self: &Arc<Self>, kind: AssetKind, body: Value) -> Result<Value> {
        let registry = self.clone();
        tokio::task::spawn_blocking(move || registry.mutate(kind, Mutation::Create, None, body))
            .await
            .map_err(|_| unavailable("资产注册操作未完成"))?
    }

    pub(crate) async fn patch(
        self: &Arc<Self>,
        kind: AssetKind,
        id: String,
        body: Value,
    ) -> Result<Value> {
        let registry = self.clone();
        tokio::task::spawn_blocking(move || {
            registry.mutate(kind, Mutation::Patch, Some(id), body)
        })
        .await
        .map_err(|_| unavailable("资产注册操作未完成"))?
    }

    pub(crate) async fn delete(self: &Arc<Self>, kind: AssetKind, id: String, lease: Option<String>) -> Result<Value> {
        let registry = self.clone();
        tokio::task::spawn_blocking(move || {
            registry.mutate(
                kind,
                Mutation::Delete,
                Some(id),
                lease.map(|lease| json!({"lease": lease})).unwrap_or_else(|| json!({})),
            )
        })
        .await
        .map_err(|_| unavailable("资产删除操作未完成"))?
    }

    fn mutate(
        &self,
        kind: AssetKind,
        mutation: Mutation,
        path_id: Option<String>,
        body: Value,
    ) -> Result<Value> {
        let _guard = self.lock.lock().map_err(|_| unavailable("资产注册表锁已损坏"))?;
        ensure_state_parent(&self.path)?;
        let mut registry = self.read_locked()?;
        let list = registry
            .get_mut(kind.key())
            .and_then(Value::as_array_mut)
            .ok_or_else(|| unavailable("资产注册表结构无效"))?;

        let id = match path_id {
            Some(id) => validate_id(&id)?,
            None => validate_id(
                body.get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::invalid("资产缺少 id"))?,
            )?,
        };
        let existing_index = list.iter().position(|entry| entry["id"].as_str() == Some(&id));
        match mutation {
            Mutation::Create if existing_index.is_some() => {
                return Err(ApiError::new(409, "ASSET_EXISTS", "该自定义资产已注册"));
            }
            Mutation::Patch | Mutation::Delete if existing_index.is_none() => {
                return Err(ApiError::new(404, "ASSET_NOT_FOUND", "自定义资产不存在"));
            }
            _ => {}
        }

        let previous = existing_index.map(|index| list[index].clone());
        if let Some(expected) = body.get("lease").and_then(Value::as_str) {
            if previous
                .as_ref()
                .and_then(|entry| entry["lease"].as_str())
                != Some(expected)
            {
                return Err(ApiError::new(409, "ASSET_LEASE_MISMATCH", "资产已被其他操作更新，请刷新后重试"));
            }
        }

        if matches!(mutation, Mutation::Delete) {
            let old_path = previous
                .as_ref()
                .and_then(managed_path)
                .map(PathBuf::from);
            if let Some(old) = &old_path {
                ensure_destination(old, self.destination_root(kind))?;
            }
            let backup = old_path
                .as_ref()
                .filter(|path| path.exists())
                .map(|path| self.backup_path(path));
            if let (Some(old), Some(backup)) = (&old_path, &backup) {
                self.rename_checked(old, backup)?;
            }
            list.remove(existing_index.unwrap());
            if let Err(error) = self.write_locked(&registry) {
                if let (Some(old), Some(backup)) = (&old_path, &backup) {
                    let _ = fs::rename(backup, old);
                }
                return Err(error);
            }
            if let Some(backup) = backup {
                let _ = remove_path(&backup);
            }
            return Ok(json!({"ok":true,"deleted":id,"lease":null}));
        }

        let mut entry = match body {
            Value::Object(object) => Value::Object(object),
            _ => return Err(ApiError::invalid("资产请求必须是 JSON 对象")),
        };
        let requested_source = {
            let object = entry
                .as_object()
                .ok_or_else(|| ApiError::invalid("资产请求必须是 JSON 对象"))?;
            source_path(object, None)?
        };
        if matches!(mutation, Mutation::Patch) {
            if let Some(previous) = previous.as_ref().and_then(Value::as_object) {
                let object = entry
                    .as_object_mut()
                    .ok_or_else(|| ApiError::invalid("资产请求必须是 JSON 对象"))?;
                let mut merged = previous.clone();
                for (key, value) in object.iter() {
                    merged.insert(key.clone(), value.clone());
                }
                entry = Value::Object(merged);
            }
        }
        if serde_json::to_vec(&entry).map(|bytes| bytes.len()).unwrap_or(usize::MAX) > MAX_METADATA_BYTES {
            return Err(ApiError::invalid("资产元数据过大"));
        }
        let object = entry
            .as_object_mut()
            .ok_or_else(|| ApiError::invalid("资产请求必须是 JSON 对象"))?;
        if let Some(value) = object.get("id") {
            if value.as_str() != Some(id.as_str()) {
                return Err(ApiError::invalid("路径中的 id 与请求 id 不一致"));
            }
        }
        object.insert("id".into(), Value::String(id.clone()));
        object.insert("kind".into(), Value::String(kind.label().into()));

        let source = requested_source;
        let target = previous
            .as_ref()
            .and_then(managed_path)
            .map(PathBuf::from)
            .unwrap_or_else(|| self.target_path(kind, &id, source.as_deref()));
        ensure_destination(&target, self.destination_root(kind))?;
        let replace_same = previous
            .as_ref()
            .and_then(managed_path)
            .is_some_and(|old| old == target.to_string_lossy());
        if target.exists() && !replace_same {
            return Err(ApiError::new(409, "ASSET_TARGET_EXISTS", "目标资产路径已被占用"));
        }

        let mut copied = None;
        if let Some(source) = source {
            let staged = self.stage_copy(kind, &id, &source)?;
            let result = staged.result.clone();
            let probe = staged.probe.clone();
            copied = Some((staged, result, probe));
        } else if previous.is_none() {
            return Err(ApiError::invalid("新资产缺少 sourcePath"));
        }

        let (staged, result, probe) = copied
            .as_ref()
            .map(|(staged, result, probe)| (Some(staged), Some(result), Some(probe)))
            .unwrap_or((None, None, None));
        if let (Some(result), Some(probe)) = (result, probe) {
            object.insert("sourcePath".into(), Value::String(result.source.display().to_string()));
            object.insert("path".into(), Value::String(target.display().to_string()));
            object.insert("managedPath".into(), Value::String(target.display().to_string()));
            object.insert("sha256".into(), Value::String(result.sha256.clone()));
            object.insert("bytes".into(), Value::Number(result.bytes.into()));
            object.insert("weightHeader".into(), weight_header_json(probe));
            if kind == AssetKind::Model
                && matches!(probe.kind, WeightKind::Anima2B | WeightKind::Anima29B)
                && object
                    .get("architecture")
                    .and_then(Value::as_str)
                    .is_none_or(|value| value.trim().is_empty())
            {
                object.insert("architecture".into(), Value::String(probe.kind.as_str().into()));
            }
        } else if let Some(previous) = &previous {
            for key in ["sourcePath", "path", "managedPath", "sha256", "bytes", "weightHeader"] {
                if let Some(value) = previous.get(key) {
                    object.insert(key.into(), value.clone());
                }
            }
        }
        object.insert("lease".into(), Value::String(uuid::Uuid::new_v4().to_string()));
        object.insert("updatedAt".into(), Value::Number(now_ms().into()));
        object.insert("custom".into(), Value::Bool(true));

        let old_path = previous.as_ref().and_then(managed_path).map(PathBuf::from);
        let backup = old_path
            .as_ref()
            .filter(|path| fs::symlink_metadata(path).is_ok())
            .map(|path| self.backup_path(path));
        if let (Some(old), Some(backup)) = (&old_path, &backup) {
            if let Err(error) = self.rename_checked(old, backup) {
                if let Some(staged) = staged {
                    let _ = remove_path(&staged.stage);
                }
                return Err(error);
            }
        }
        if let Some(staged) = staged {
            if let Err(error) = self.commit_stage(staged, &target) {
                let _ = remove_path(&staged.stage);
                if let (Some(old), Some(backup)) = (&old_path, &backup) {
                    let _ = fs::rename(backup, old);
                }
                return Err(error);
            }
        }

        if let Some(index) = existing_index {
            list[index] = entry.clone();
        } else {
            list.push(entry.clone());
        }
        if let Err(error) = self.write_locked(&registry) {
            let _ = remove_path(&target);
            if let (Some(old), Some(backup)) = (&old_path, &backup) {
                let _ = fs::rename(backup, old);
            }
            return Err(error);
        }
        if let Some(backup) = backup {
            let _ = remove_path(&backup);
        }
        Ok(json!({"ok":true,"asset":entry}))
    }

    fn read_locked(&self) -> Result<Value> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(empty_registry()),
            Err(error) => return Err(error.into()),
        };
        let mut value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| unavailable("自定义资产注册表损坏"))?;
        let object = value
            .as_object_mut()
            .ok_or_else(|| unavailable("自定义资产注册表必须是对象"))?;
        if object.get("version").and_then(Value::as_u64) != Some(REGISTRY_VERSION) {
            return Err(unavailable("不支持的自定义资产注册表版本"));
        }
        for key in ["models", "loras"] {
            if !object.get(key).is_some_and(Value::is_array) {
                return Err(unavailable("自定义资产注册表缺少资产列表"));
            }
        }
        Ok(value)
    }

    fn write_locked(&self, value: &Value) -> Result<()> {
        ensure_state_parent(&self.path)?;
        let parent = self.path.parent().ok_or_else(|| unavailable("注册表目录无效"))?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        temp.write_all(&serde_json::to_vec_pretty(value)?)?;
        temp.write_all(b"\n")?;
        temp.as_file().sync_all()?;
        temp.persist(&self.path)
            .map_err(|error| ApiError::from(error.error))?;
        Ok(())
    }

    fn destination_root(&self, kind: AssetKind) -> PathBuf {
        self.ai_workspace_root
            .join("inference")
            .join(match kind {
                AssetKind::Model => "models",
                AssetKind::Lora => "loras",
            })
    }

    fn target_path(&self, kind: AssetKind, id: &str, source: Option<&Path>) -> PathBuf {
        let root = self.destination_root(kind);
        match kind {
            AssetKind::Model => root.join(id),
            AssetKind::Lora => root.join(id).with_extension(
                source
                    .and_then(Path::extension)
                    .and_then(|value| value.to_str())
                    .unwrap_or("safetensors"),
            ),
        }
    }

    fn stage_copy(&self, kind: AssetKind, id: &str, source: &Path) -> Result<Staged> {
        validate_source(source)?;
        probe_weight_asset(kind, source, None)?;
        let root = self.destination_root(kind);
        ensure_destination_root(&root)?;
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let stage = root.join(format!(".huiyu-custom-{id}-{suffix}.partial"));
        let result = match copy_asset(source, &stage) {
            Ok(result) => result,
            Err(error) => {
                let _ = remove_path(&stage);
                return Err(error);
            }
        };
        let probe = match probe_weight_asset(kind, &stage, Some(source)) {
            Ok(probe) => probe,
            Err(error) => {
                let _ = remove_path(&stage);
                return Err(error);
            }
        };
        Ok(Staged { stage, result, probe })
    }

    fn commit_stage(&self, staged: &Staged, target: &Path) -> Result<()> {
        ensure_destination(target, self.destination_root_for_path(target)?)?;
        if target.exists() {
            remove_path(target)?;
        }
        fs::rename(&staged.stage, target)?;
        Ok(())
    }

    fn destination_root_for_path(&self, path: &Path) -> Result<PathBuf> {
        let models = self.destination_root(AssetKind::Model);
        let loras = self.destination_root(AssetKind::Lora);
        for root in [&models, &loras] {
            if contained(root, path)? {
                return Ok(root.clone());
            }
        }
        Err(ApiError::new(400, "PATH_OUTSIDE_ROOT", "资产目标路径不在受控模型目录内"))
    }

    fn backup_path(&self, path: &Path) -> PathBuf {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("asset");
        path.with_file_name(format!(".huiyu-custom-{name}-{}.backup", uuid::Uuid::new_v4().simple()))
    }

    fn rename_checked(&self, from: &Path, to: &Path) -> Result<()> {
        reject_reparse_chain(from)?;
        reject_reparse_chain(to)?;
        fs::rename(from, to)?;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mutation {
    Create,
    Patch,
    Delete,
}
struct Staged {
    stage: PathBuf,
    result: CopyResult,
    probe: HeaderProbe,
}
#[derive(Clone)]
struct CopyResult {
    source: PathBuf,
    sha256: String,
    bytes: u64,
}
struct CopyDigest {
    hasher: Sha256,
    bytes: u64,
}
impl CopyDigest {
    fn new() -> Self { Self { hasher: Sha256::new(), bytes: 0 } }
    fn finish(self) -> (String, u64) {
        (hex::encode(self.hasher.finalize()), self.bytes)
    }
}

fn empty_registry() -> Value {
    json!({"version":REGISTRY_VERSION,"models":[],"loras":[]})
}
fn unavailable(message: impl Into<String>) -> ApiError {
    ApiError::new(503, "ASSET_REGISTRY_UNAVAILABLE", message)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn validate_id(id: &str) -> Result<String> {
    if id.is_empty() || id.len() > MAX_ID_BYTES || id == "." || id == ".."
        || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(ApiError::invalid("资产 id 只能包含 ASCII 字母、数字、点、下划线或连字符"));
    }
    Ok(id.to_owned())
}
fn source_path(object: &Map<String, Value>, _previous: Option<&Value>) -> Result<Option<PathBuf>> {
    let value = object
        .get("sourcePath")
        .or_else(|| object.get("source"))
        .or_else(|| object.get("filePath"));
    let Some(value) = value else { return Ok(None); };
    let path = value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::invalid("sourcePath 无效"))?;
    Ok(Some(PathBuf::from(path)))
}
fn validate_source(path: &Path) -> Result<()> {
    if !path.is_absolute() || path.to_string_lossy().contains('\0')
        || path.components().any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(ApiError::invalid("sourcePath 必须是无链接的绝对路径"));
    }
    reject_reparse_chain(path)?;
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| ApiError::new(404, "ASSET_SOURCE_NOT_FOUND", "资产源路径不存在"))?;
    if !(metadata.is_file() || metadata.is_dir()) {
        return Err(ApiError::invalid("资产源必须是普通文件或目录"));
    }
    Ok(())
}
fn probe_weight_asset(kind: AssetKind, path: &Path, name_source: Option<&Path>) -> Result<HeaderProbe> {
    reject_reparse_chain(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if metadata.is_file() {
        let file_name = name_source
            .unwrap_or(path)
            .file_name()
            .and_then(|value| value.to_str());
        let mut file = File::open(path)?;
        let probe = weight_header::probe_file(&mut file, file_name).map_err(probe_error_to_api)?;
        validate_probe_kind(kind, probe.kind)?;
        return Ok(probe);
    }
    if !metadata.is_dir() {
        return Err(ApiError::invalid("资产源必须是普通文件或目录"));
    }
    if kind == AssetKind::Lora {
        return Err(ApiError::invalid("自定义 LoRA 资产必须是单个 .safetensors 或 .gguf 文件"));
    }
    let mut files = Vec::new();
    collect_files(path, path, &mut files)?;
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut primary: Option<HeaderProbe> = None;
    let mut found_weight = false;
    let mut all_lora = true;
    for (_, file_path) in files {
        if !is_weight_file(&file_path) {
            continue;
        }
        found_weight = true;
        let file_name = file_path.file_name().and_then(|value| value.to_str());
        let mut file = File::open(&file_path)?;
        let probe = weight_header::probe_file(&mut file, file_name).map_err(probe_error_to_api)?;
        if probe.kind != WeightKind::Lora {
            all_lora = false;
        }
        let replace = primary.as_ref().is_none_or(|current| {
            probe_rank(probe.kind) > probe_rank(current.kind)
                || (probe_rank(probe.kind) == probe_rank(current.kind)
                    && probe.file_bytes > current.file_bytes)
        });
        if replace {
            primary = Some(probe);
        }
    }
    if !found_weight {
        return Err(ApiError::new(
            400,
            "INVALID_WEIGHT_HEADER",
            "模型目录中未找到 .safetensors 或 .gguf 权重文件",
        ));
    }
    if all_lora {
        validate_probe_kind(kind, WeightKind::Lora)?;
    }
    Ok(primary.expect("at least one weight file was probed"))
}
fn is_weight_file(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "safetensors" | "gguf"))
}
fn probe_rank(kind: WeightKind) -> u8 {
    match kind {
        WeightKind::Anima29B | WeightKind::Anima2B => 2,
        WeightKind::Unknown => 1,
        WeightKind::Lora => 0,
    }
}
fn validate_probe_kind(kind: AssetKind, detected: WeightKind) -> Result<()> {
    match (kind, detected) {
        (AssetKind::Lora, WeightKind::Anima2B | WeightKind::Anima29B) => Err(ApiError::new(
            400,
            "INVALID_WEIGHT_KIND",
            "检测到 Anima 底模权重，请注册到自定义模型而非 LoRA",
        )),
        (AssetKind::Model, WeightKind::Lora) => Err(ApiError::new(
            400,
            "INVALID_WEIGHT_KIND",
            "检测到 LoRA 权重，请注册到自定义 LoRA 而非模型",
        )),
        _ => Ok(()),
    }
}
fn probe_error_to_api(error: ProbeError) -> ApiError {
    ApiError::new(400, "INVALID_WEIGHT_HEADER", format!("权重文件头校验失败: {error}"))
}
fn weight_header_json(probe: &HeaderProbe) -> Value {
    let mut header = json!({
        "format": probe.format.as_str(),
        "kind": probe.kind.as_str(),
        "tensorCount": probe.tensor_count,
        "headerBytes": probe.header_bytes,
    });
    if let Some(version) = probe.gguf_version {
        header["ggufVersion"] = json!(version);
    }
    header
}
fn reject_reparse_chain(path: &Path) -> Result<()> {
    for ancestor in path.ancestors() {
        let metadata = match fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
            return Err(ApiError::new(400, "REPARSE_POINT_REJECTED", "不允许使用符号链接或重解析点"));
        }
    }
    Ok(())
}
#[cfg(windows)]
fn is_reparse_point(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn is_reparse_point(_: &Metadata) -> bool { false }

fn ensure_state_parent(path: &Path) -> Result<()> {
    let parent = path.parent().ok_or_else(|| unavailable("注册表目录无效"))?;
    reject_reparse_chain(parent)?;
    fs::create_dir_all(parent)?;
    reject_reparse_chain(parent)?;
    Ok(())
}
fn ensure_destination_root(root: &Path) -> Result<()> {
    if !root.is_absolute() || root.components().any(|part| matches!(part, std::path::Component::ParentDir)) {
        return Err(ApiError::new(400, "PATH_OUTSIDE_ROOT", "受控资产目录无效"));
    }
    reject_reparse_chain(root)?;
    fs::create_dir_all(root)?;
    reject_reparse_chain(root)?;
    Ok(())
}
fn ensure_destination(path: &Path, root: PathBuf) -> Result<()> {
    ensure_destination_root(&root)?;
    reject_reparse_chain(path)?;
    if !contained(&root, path)? {
        return Err(ApiError::new(400, "PATH_OUTSIDE_ROOT", "资产目标路径不在受控模型目录内"));
    }
    Ok(())
}
fn contained(root: &Path, path: &Path) -> Result<bool> {
    let root = fs::canonicalize(root)?;
    let candidate = if path.exists() {
        fs::canonicalize(path)?
    } else {
        let parent = path.parent().ok_or_else(|| ApiError::invalid("目标路径无父目录"))?;
        if !parent.exists() {
            return Ok(false);
        }
        fs::canonicalize(parent)?
            .join(path.file_name().ok_or_else(|| ApiError::invalid("目标路径缺少名称"))?)
    };
    Ok(candidate.starts_with(root))
}
fn copy_asset(source: &Path, stage: &Path) -> Result<CopyResult> {
    reject_reparse_chain(source)?;
    if source.is_file() {
        let parent = stage.parent().ok_or_else(|| unavailable("暂存目录无效"))?;
        fs::create_dir_all(parent)?;
        let mut digest = CopyDigest::new();
        copy_file(source, stage, &mut digest)?;
        let (sha256, bytes) = digest.finish();
        return Ok(CopyResult { source: source.to_owned(), sha256, bytes });
    }
    let metadata = fs::symlink_metadata(source)?;
    if !metadata.is_dir() { return Err(ApiError::invalid("资产源必须是普通文件或目录")); }
    fs::create_dir_all(stage)?;
    let mut files = Vec::new();
    collect_files(source, source, &mut files)?;
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut digest = CopyDigest::new();
    for (relative, file) in files {
        let target = stage.join(&relative);
        if let Some(parent) = target.parent() { fs::create_dir_all(parent)?; }
        digest.hasher.update(relative.to_string_lossy().as_bytes());
        copy_file(&file, &target, &mut digest)?;
    }
    let (sha256, bytes) = digest.finish();
    Ok(CopyResult { source: source.to_owned(), sha256, bytes })
}
fn collect_files(root: &Path, current: &Path, output: &mut Vec<(PathBuf, PathBuf)>) -> Result<()> {
    reject_reparse_chain(current)?;
    for item in fs::read_dir(current)? {
        let item = item?;
        let path = item.path();
        reject_reparse_chain(&path)?;
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.is_dir() {
            collect_files(root, &path, output)?;
        } else if metadata.is_file() {
            output.push((path.strip_prefix(root).map_err(|_| unavailable("资产路径超出源目录"))?.to_owned(), path));
        } else {
            return Err(ApiError::invalid("资产目录含有不支持的文件类型"));
        }
    }
    Ok(())
}
fn copy_file(source: &Path, destination: &Path, digest: &mut CopyDigest) -> Result<()> {
    let before = fs::metadata(source)?;
    let mut input = File::open(source)?;
    let mut output = File::create(destination)?;
    let mut buffer = vec![0u8; CHUNK];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 { break; }
        output.write_all(&buffer[..count])?;
        digest.hasher.update(&buffer[..count]);
        digest.bytes += count as u64;
    }
    output.sync_all()?;
    let after = fs::metadata(source)?;
    if before.len() != after.len() {
        return Err(ApiError::new(409, "ASSET_CHANGED", "资产源在复制时发生变化"));
    }
    Ok(())
}
fn managed_path(entry: &Value) -> Option<&str> {
    entry
        .get("managedPath")
        .or_else(|| entry.get("path"))
        .and_then(Value::as_str)
}
fn remove_path(path: &Path) -> Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    reject_reparse_chain(path)?;
    if metadata.is_dir() { fs::remove_dir_all(path)?; } else { fs::remove_file(path)?; }
    Ok(())
}
fn entries_for_status(value: Option<&Value>, kind: AssetKind, root: &Path) -> Vec<Value> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|entry| entry["kind"].as_str().is_none_or(|kind_name| kind_name == kind.label()))
        .filter_map(|entry| {
            let mut status = entry.clone();
            let object = status.as_object_mut()?;
            let path = managed_path(entry).map(Path::new);
            let contained = path.is_some_and(|path| contained(root, path).unwrap_or(false));
            let available = contained
                && path.is_some_and(|path| path.is_file() || path.is_dir())
                && path.is_some_and(|path| reject_reparse_chain(path).is_ok());
            object.insert("custom".into(), Value::Bool(true));
            object.insert("family".into(), Value::String("anima".into()));
            object.insert("available".into(), Value::Bool(available));
            object.insert("readiness".into(), Value::String(if available { "files-ready" } else { "unavailable" }.into()));
            object.insert("validation".into(), Value::String("custom-registry".into()));
            let format_validation = if object.get("weightHeader").is_some() {
                "header-probed"
            } else {
                "on-load"
            };
            object.insert("formatValidation".into(), Value::String(format_validation.into()));
            if kind == AssetKind::Model {
                if !object.contains_key("label") {
                    let value = object.get("id").cloned().unwrap_or(Value::Null);
                    object.insert("label".into(), value);
                }
                if !object.contains_key("defaults") {
                    object.insert("defaults".into(), json!({}));
                }
                if !object.contains_key("capabilities") {
                    object.insert("capabilities".into(), json!({"experimental":true,"custom":true}));
                }
            } else {
                if !object.contains_key("name") {
                    let value = object.get("id").cloned().unwrap_or(Value::Null);
                    object.insert("name".into(), value);
                }
                if !object.contains_key("character") {
                    object.insert("character".into(), Value::String("custom".into()));
                }
                if !object.contains_key("compatibleModels") {
                    object.insert("compatibleModels".into(), json!([]));
                }
                if !object.contains_key("preview") {
                    object.insert("preview".into(), Value::Bool(false));
                }
            }
            Some(status)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn id_rejects_path_traversal_and_keeps_normal_ids() {
        assert!(validate_id("../outside").is_err());
        assert!(validate_id("model/name").is_err());
        assert_eq!(validate_id("my_model-v1.2").unwrap(), "my_model-v1.2");
    }

    #[test]
    fn registry_shape_preserves_unknown_fields() {
        let mut entry = json!({"id":"nene","future":{"nested":true}});
        let object = entry.as_object_mut().unwrap();
        object.insert("kind".into(), "model".into());
        assert_eq!(entry["future"]["nested"], true);
        assert_eq!(entry["kind"], "model");
    }

    #[test]
    fn status_entries_keep_custom_metadata() {
        let value = json!({"id":"nene","kind":"model","managedPath":"/definitely/missing","x-extra":42});
        let entries = entries_for_status(Some(&json!([value])), AssetKind::Model, Path::new("/tmp"));
        assert_eq!(entries[0]["x-extra"], 42);
        assert_eq!(entries[0]["available"], false);
    }
}
