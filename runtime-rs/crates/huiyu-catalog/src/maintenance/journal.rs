use super::{
    Error, Result, codec,
    context::{Context, Options},
    fs, identity,
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

pub(super) struct Journal {
    pub value: Value,
    pub hash: String,
    pub directory: Value,
}
pub(super) fn nonce(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 36
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    })
}
fn pid(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|n| n > 0 && n <= 9_007_199_254_740_991)
}
pub(super) fn read(ctx: &Context) -> Result<Option<Journal>> {
    if fs::safe(&ctx.lease, true, true)?.is_none() {
        return Ok(None);
    }
    let bytes = fs::metadata_bytes(&ctx.lease.join("journal.json"))?;
    let journal = codec::unseal(
        serde_json::from_slice(&bytes).map_err(|_| Error::journal("元数据不是有效 JSON"))?,
        &ctx.key(false)?,
    )?;
    let participants = journal["participants"].as_array();
    if journal["schemaVersion"] != 1
        || journal["kind"] != "maintenance-journal"
        || !pid(&journal["pid"])
        || !nonce(&journal["nonce"])
        || !codec::equal(&journal["root"], &ctx.root_identity)
        || !journal["runtimeRoot"]
            .as_str()
            .is_some_and(|path| fs::same(std::path::Path::new(path), &ctx.options.runtime))
        || !codec::equal(
            &journal["runtimeIdentity"],
            &fs::directory_identity(&ctx.options.runtime)?,
        )
        || !journal["phase"].as_str().is_some_and(|s| {
            [
                "preparing",
                "writing",
                "rolling-back",
                "committed",
                "rolled-back",
                "recovering",
                "recovery-failed",
                "recovered",
                "INCONSISTENT",
            ]
            .contains(&s)
        })
        || participants.is_none_or(|entries| {
            entries.iter().any(|entry| {
                !pid(&entry["pid"])
                    || !matches!(entry["state"].as_str(), Some("running" | "exited"))
            })
        })
    {
        return Err(Error::journal("维护 journal 格式或根身份无效"));
    }
    if journal["phase"] != "preparing"
        && !(journal["phase"] == "recovered" && journal["noMutation"] == true)
        && (!journal["backup"]["id"].is_string() || !sha(&journal["backup"]["sha256"]))
    {
        return Err(Error::journal("维护 journal 缺少已建立备份"));
    }
    Ok(Some(Journal {
        value: journal,
        hash: codec::digest(bytes),
        directory: fs::directory_identity(&ctx.lease)?,
    }))
}
pub(super) fn sha(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
pub(super) fn owner_dead(journal: &Value) -> bool {
    identity::process(journal["pid"].as_u64().unwrap_or(0)) == "dead"
        && journal["participants"].as_array().is_some_and(|entries| {
            entries.iter().all(|entry| {
                entry["state"] == "exited"
                    || identity::process(entry["pid"].as_u64().unwrap_or(0)) == "dead"
            })
        })
}
pub(super) struct RecoveryOwner {
    pub value: Value,
    pub directory: PathBuf,
    pub finished: bool,
    pub process: &'static str,
}
pub(super) fn recovery_owners(ctx: &Context, journal: &Value) -> Result<Vec<RecoveryOwner>> {
    let mut result = Vec::new();
    let mut directory = ctx.lease.join("recovery");
    while fs::safe(&directory, true, true)?.is_some() {
        if result.len() >= 32 {
            return Err(Error::journal("恢复重入层数超过安全上限"));
        }
        let value = ctx.read_signed(&directory.join("owner.json"))?;
        if !pid(&value["pid"])
            || !nonce(&value["nonce"])
            || value["transaction"] != journal["nonce"]
        {
            return Err(Error::journal("恢复锁身份无效"));
        }
        let finished = if fs::safe(&directory.join("finished.json"), false, true)?.is_some() {
            let finish = ctx.read_signed(&directory.join("finished.json"))?;
            if finish["nonce"] != value["nonce"] || finish["transaction"] != journal["nonce"] {
                return Err(Error::journal("恢复结束标记无效"));
            }
            true
        } else {
            false
        };
        let process = identity::process(value["pid"].as_u64().unwrap_or(0));
        result.push(RecoveryOwner {
            value,
            directory: directory.clone(),
            finished,
            process,
        });
        directory = directory.join("next");
    }
    Ok(result)
}
fn inspect_context(options: &Options) -> Result<(Context, Value)> {
    let ctx = Context::new(options)?;
    let Some(current) = read(&ctx)? else {
        return Ok((ctx, json!({"status":"free","recoveryRequired":false})));
    };
    let owners = recovery_owners(&ctx, &current.value)?;
    let active = owners
        .iter()
        .find(|owner| !owner.finished && owner.process != "dead");
    let mut state = json!({"status":if !owner_dead(&current.value)||active.is_some(){"active"}else{"stale"},"recoveryRequired":true,"journal":null,"journalSha256":null,
        "recoveryOwner":active.map(|owner|json!({"pid":owner.value["pid"],"nonce":owner.value["nonce"]}))});
    state["journal"] = current.value;
    state["journalSha256"] = current.hash.into();
    Ok((ctx, state))
}
fn invalid_state(error: Error) -> Value {
    json!({"status":"invalid","recoveryRequired":true,"code":error.code,"error":error.message})
}
pub fn inspect(options: &Options) -> Value {
    inspect_context(options)
        .map(|(_, state)| state)
        .unwrap_or_else(invalid_state)
}
pub(super) fn blocked(state: &Value) -> Error {
    let status = state["status"].as_str().unwrap_or("invalid");
    let code = match status {
        "active" => "MAINTENANCE_BUSY",
        "invalid" => "MAINTENANCE_INVALID_JOURNAL",
        _ => "MAINTENANCE_RECOVERY_REQUIRED",
    };
    let mut error = Error::new(
        409,
        code,
        if status == "active" {
            "维护事务仍在运行，请稍后重试"
        } else {
            "维护事务尚未完整结束，请先预览并执行恢复"
        },
    );
    error.extra = json!({"transactionId":state["journal"]["nonce"],"phase":state["journal"]["phase"],"leaseStatus":status,"recoveryRequired":true}).into();
    error
}
pub fn read_token(options: &Options) -> Result<Option<String>> {
    // Reuse only this inspection's context; the trailing inspect and the HTTP
    // response fence still build fresh contexts and recheck filesystem identity.
    let (ctx, state) = inspect_context(options).map_err(|error| blocked(&invalid_state(error)))?;
    if state["status"] != "free" {
        return Err(blocked(&state));
    }
    let path = ctx.state.join("epoch.json");
    if fs::safe(&path, false, true)?.is_none() {
        return Ok(None);
    }
    let value = ctx.read_signed(&path)?;
    if !nonce(&value["nonce"]) || !codec::equal(&value["root"], &ctx.root_identity) {
        return Err(Error::journal("维护读取代次无效"));
    }
    let state = inspect(options);
    if state["status"] != "free" {
        return Err(blocked(&state));
    }
    Ok(value["nonce"].as_str().map(str::to_owned))
}
pub fn assert_token(options: &Options, token: &Option<String>) -> Result<()> {
    if &read_token(options)? != token {
        Err(Error::conflict("读取期间维护事务已变化，请重新读取"))
    } else {
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    identity: crate::file_identity::Identity,
}

struct CachedFence {
    root: PathBuf,
    runtime: PathBuf,
    showcase: Option<PathBuf>,
    ctx: Context,
    state_stamp: crate::file_identity::Identity,
    epoch_stamp: Option<FileStamp>,
    key_stamp: Option<FileStamp>,
    token: Option<String>,
}

#[derive(Default)]
pub struct ReadFence(Mutex<Option<CachedFence>>);

fn is_reparse(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn file_stamp(path: &Path, meta: &std::fs::Metadata) -> Result<FileStamp> {
    if !meta.is_file() || is_reparse(meta) {
        return Err(Error::path("文件类型不符"));
    }
    let identity = identity::path(path, false)?;
    if identity.links != 1 {
        return Err(Error::path("拒绝硬链接文件"));
    }
    Ok(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        identity,
    })
}

impl ReadFence {
    pub fn invalidate(&self) {
        *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    fn fast_check(&self, options: &Options) -> Option<Option<String>> {
        let guard = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let cached = guard.as_ref()?;
        if cached.root != options.root
            || cached.runtime != options.runtime
            || cached.showcase != options.showcase
        {
            return None;
        }
        // Only bypass full tree inspection when no lease directory exists and
        // state/epoch/key filesystem stamps match our last verified snapshot.
        let Err(lease_err) = std::fs::symlink_metadata(&cached.ctx.lease) else {
            return None;
        };
        if lease_err.kind() != std::io::ErrorKind::NotFound {
            return None;
        }
        let state_meta = std::fs::symlink_metadata(&cached.ctx.state).ok()?;
        if !state_meta.is_dir() || is_reparse(&state_meta) {
            return None;
        }
        if identity::path(&cached.ctx.state, true).ok()? != cached.state_stamp {
            return None;
        }
        let epoch_path = cached.ctx.state.join("epoch.json");
        match std::fs::symlink_metadata(&epoch_path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if cached.epoch_stamp.is_none() {
                    return Some(cached.token.clone());
                }
                return None;
            }
            Ok(meta) => {
                let current_epoch = file_stamp(&epoch_path, &meta).ok()?;
                if cached.epoch_stamp.as_ref() != Some(&current_epoch) {
                    return None;
                }
                let key_path = cached.ctx.state.join("key");
                let key_meta = std::fs::symlink_metadata(&key_path).ok()?;
                let current_key = file_stamp(&key_path, &key_meta).ok()?;
                if cached.key_stamp.as_ref() != Some(&current_key) {
                    return None;
                }
                return Some(cached.token.clone());
            }
            Err(_) => return None,
        }
    }

    pub fn read_token(&self, options: &Options) -> Result<Option<String>> {
        if let Some(token) = self.fast_check(options) {
            return Ok(token);
        }
        self.invalidate();
        let token = read_token(options)?;
        if let Ok(ctx) = Context::new(options)
            && let Ok(state_stamp) = identity::path(&ctx.state, true)
        {
            let epoch_path = ctx.state.join("epoch.json");
            let epoch_stamp = std::fs::symlink_metadata(&epoch_path)
                .ok()
                .and_then(|meta| file_stamp(&epoch_path, &meta).ok());
            let key_stamp = if epoch_stamp.is_some() {
                let key_path = ctx.state.join("key");
                std::fs::symlink_metadata(&key_path)
                    .ok()
                    .and_then(|meta| file_stamp(&key_path, &meta).ok())
            } else {
                None
            };
            if token.is_none() == epoch_stamp.is_none() {
                *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some(CachedFence {
                        root: options.root.clone(),
                        runtime: options.runtime.clone(),
                        showcase: options.showcase.clone(),
                        ctx,
                        state_stamp,
                        epoch_stamp,
                        key_stamp,
                        token: token.clone(),
                    });
            }
        }
        Ok(token)
    }

    pub fn assert_token(&self, options: &Options, token: &Option<String>) -> Result<()> {
        if &self.read_token(options)? != token {
            self.invalidate();
            Err(Error::conflict("读取期间维护事务已变化，请重新读取"))
        } else {
            Ok(())
        }
    }
}
pub(super) fn write(ctx: &Context, mut value: Value) -> Result<()> {
    value["updatedAt"] = codec::timestamp().into();
    ctx.write_signed(&ctx.lease.join("journal.json"), value)
}
pub(super) fn publish(
    ctx: &Context,
    target: &std::path::Path,
    name: &str,
    value: Value,
) -> Result<()> {
    let staging = ctx.state.join(format!(".claim-{}", uuid::Uuid::new_v4()));
    fs::ensure(&staging)?;
    ctx.write_signed(&staging.join(name), value)?;
    let result = (|| {
        fs::safe(target.parent().unwrap(), true, false)?;
        std::fs::rename(&staging, target)?;
        fs::sync(target.parent().unwrap())
    })();
    if result.is_err() {
        let _ = fs::remove(&staging.join(name));
        let _ = std::fs::remove_dir(&staging);
    }
    result
}
pub(super) fn archive(ctx: &Context, nonce: &str) -> Result<()> {
    let directory = ctx.state.join("completed");
    fs::ensure(&directory)?;
    let target = directory.join(nonce);
    if fs::safe(&target, true, true)?.is_some() {
        return Err(Error::conflict("事务归档身份已存在"));
    }
    ctx.write_signed(
        &ctx.state.join("epoch.json"),
        json!({"nonce":nonce,"root":ctx.root_identity}),
    )?;
    std::fs::rename(&ctx.lease, target)?;
    fs::sync(&ctx.state)
}
