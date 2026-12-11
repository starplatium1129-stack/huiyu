use super::{ChatService, Error, Result, local, running, validation};
use crate::{AppState, upstream::LocalUpstream};
use axum::{
    Extension, Json,
    extract::{ConnectInfo, Query, State},
    http::HeaderMap,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const DEFAULT_ORIGIN: &str = "http://127.0.0.1:8080";
pub(super) const MODEL: &str = "qwen4-35b-a3b-compact";
const DEFAULT_WEIGHTS: &str = "Qwen4-35B-A3B-Compact-abliterated.strata";
const DEFAULT_PROFILE: &str = "harness-sc117-compact-128k";
const DEFAULT_CONTEXT: u64 = 131072;

#[derive(Clone, Debug)]
pub(super) struct ProfileSpec {
    pub id: String,
    pub label: String,
    pub model: String,
    pub weights: String,
    pub context: u64,
    pub kv: Option<String>,
    pub port: u16,
    pub origin: String,
    pub vision: bool,
    pub available: bool,
    pub shared_harness: bool,
}

#[derive(Clone, Debug)]
struct LiveServer {
    origin: String,
    model: String,
    weights: String,
    context: u64,
    idle: bool,
    vision: bool,
    matched_profile: Option<String>,
}

pub(super) struct StrataConnection {
    pub api: validation::ApiSource,
    pub vision: bool,
}

#[derive(Default)]
pub(super) struct Strata {
    http: LocalUpstream,
    operation: tokio::sync::Mutex<()>,
}

fn is_valid_profile_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

fn format_origin(host: &str, port: u16) -> String {
    let host = if is_loopback_host(host) {
        if host == "::1" { "[::1]" } else { host }
    } else {
        "127.0.0.1"
    };
    format!("http://{host}:{port}")
}

fn arg_value<'a>(args: &'a [String], flags: &[&str]) -> Option<&'a str> {
    args.windows(2)
        .find(|pair| flags.iter().any(|flag| pair[0] == *flag))
        .map(|pair| pair[1].as_str())
}

fn filename_of(path: &str) -> String {
    // Profile paths can have been written on Windows even when parsed on Unix.
    let bytes = path.as_bytes();
    let windows_path = path.starts_with(r"\\")
        || (bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1) == Some(&b':'));
    if windows_path {
        return path[if path.starts_with(r"\\") { 0 } else { 2 }..]
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(path)
            .to_owned();
    }
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_owned()
}

fn friendly_label(id: &str, model: &str, weights: &str, cfg: &Value) -> String {
    if let Some(name) = cfg["display_name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_owned();
    }
    let id_low = id.to_ascii_lowercase();
    let weights_low = weights.to_ascii_lowercase();
    if id == DEFAULT_PROFILE || id_low.contains("sc117") || weights_low.contains("abliterated") {
        return "Qwen4 Compact · SC117 低拒答版".into();
    }
    if !weights.is_empty() {
        let stem = weights
            .strip_suffix(".strata")
            .or_else(|| weights.strip_suffix(".gguf"))
            .unwrap_or(weights);
        let stem = stem
            .strip_suffix("-trunk40")
            .or_else(|| stem.strip_suffix("_trunk40"))
            .unwrap_or(stem);
        if stem.eq_ignore_ascii_case("trunk40") {
            let clean_id = id.strip_prefix("launch-").unwrap_or(id);
            return clean_id.to_owned();
        }
        if let Some(rest) = stem.strip_prefix("trunk40-")
            && !rest.is_empty()
        {
            return format!("Qwen4-35B-A3B · {rest}");
        }
        if !stem.is_empty() {
            return stem.replace("Qwen4-35B-A3B-", "Qwen4 ");
        }
    }
    if let Some(title) = cfg["shape_title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("{title} ({model})");
    }
    if !model.is_empty() {
        return model.to_owned();
    }
    id.to_owned()
}

fn profile_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("STRATA_PROFILE_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA").map(|base| PathBuf::from(base).join("Strata").join("profiles"))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|base| base.join("strata").join("profiles"))
    }
}

fn parse_json_sig(bytes: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text);
    serde_json::from_str(trimmed).ok()
}

fn parse_profile_spec(id: &str, profile_val: &Value, cfg: &Value) -> Option<ProfileSpec> {
    let args: Vec<String> = cfg["args"]
        .as_array()?
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let weights_path = arg_value(&args, &["--model", "--native"]).unwrap_or("");
    let weights = if weights_path.is_empty() {
        String::new()
    } else {
        filename_of(weights_path)
    };
    let available = !weights_path.is_empty() && Path::new(weights_path).is_file();
    let model = cfg["model_name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(MODEL)
        .to_owned();
    let context = arg_value(&args, &["--max-ctx", "--max-context", "--ctx"])
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_CONTEXT);
    let kv = arg_value(&args, &["--kv"]).map(str::to_owned);
    let overrides = &profile_val["overrides"];
    let host = overrides["host"]
        .as_str()
        .or_else(|| cfg["host"].as_str())
        .unwrap_or("127.0.0.1");
    let port = overrides["port"]
        .as_u64()
        .or_else(|| cfg["port"].as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
        .unwrap_or(8080);
    let origin = format_origin(host, port);
    let has_vision_block = cfg
        .get("vision")
        .and_then(|v| v.get("mmproj"))
        .and_then(Value::as_str)
        .is_some_and(|p| !p.is_empty() && Path::new(p).is_file());
    let vision = has_vision_block && args.iter().any(|a| a == "--vision");
    let label = friendly_label(id, &model, &weights, cfg);
    Some(ProfileSpec {
        id: id.to_owned(),
        label,
        model,
        weights,
        context,
        kv,
        port,
        origin,
        vision,
        available,
        shared_harness: id == DEFAULT_PROFILE,
    })
}

async fn discover_profiles() -> Vec<ProfileSpec> {
    let Some(dir) = profile_dir() else {
        return Vec::new();
    };
    let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
        return Vec::new();
    };
    let mut specs = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_profile_id(stem) {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(&path).await else {
            continue;
        };
        let Some(profile_val) = parse_json_sig(&bytes) else {
            continue;
        };
        if profile_val["schema_version"] != 1 || profile_val["id"].as_str() != Some(stem) {
            continue;
        }
        let Some(source) = profile_val["source_config"].as_str() else {
            continue;
        };
        let source_path = Path::new(source);
        if !source_path.is_absolute() {
            continue;
        }
        let Ok(cfg_bytes) = tokio::fs::read(source_path).await else {
            continue;
        };
        let Some(cfg) = parse_json_sig(&cfg_bytes) else {
            continue;
        };
        if let Some(spec) = parse_profile_spec(stem, &profile_val, &cfg) {
            specs.push(spec);
        }
    }
    specs.sort_by(|a, b| {
        b.available
            .cmp(&a.available)
            .then_with(|| b.shared_harness.cmp(&a.shared_harness))
            .then_with(|| a.id.starts_with("launch-").cmp(&b.id.starts_with("launch-")))
            .then_with(|| a.id.cmp(&b.id))
    });
    specs
}

fn match_profile<'a>(
    profiles: &'a [ProfileSpec],
    origin: &str,
    model: &str,
    weights: &str,
    context: u64,
) -> Option<&'a ProfileSpec> {
    if !weights.is_empty() {
        if let Some(p) = profiles
            .iter()
            .find(|p| p.origin == origin && p.weights == weights && p.context == context)
        {
            return Some(p);
        }
        if let Some(p) = profiles
            .iter()
            .find(|p| p.origin == origin && p.weights == weights)
        {
            return Some(p);
        }
    }
    if let Some(p) = profiles
        .iter()
        .find(|p| p.origin == origin && p.model == model && p.context == context)
    {
        return Some(p);
    }
    profiles
        .iter()
        .find(|p| p.origin == origin && p.model == model)
}

fn default_fallback_spec() -> ProfileSpec {
    ProfileSpec {
        id: DEFAULT_PROFILE.into(),
        label: "Qwen4 Compact · SC117 低拒答版".into(),
        model: MODEL.into(),
        weights: DEFAULT_WEIGHTS.into(),
        context: DEFAULT_CONTEXT,
        kv: Some("int8".into()),
        port: 8080,
        origin: DEFAULT_ORIGIN.into(),
        vision: false,
        available: false,
        shared_harness: true,
    }
}

fn profile_to_json(p: &ProfileSpec) -> Value {
    json!({
        "id": p.id,
        "label": p.label,
        "model": p.model,
        "weights": p.weights,
        "context": p.context,
        "kv": p.kv,
        "port": p.port,
        "vision": p.vision,
        "available": p.available,
        "sharedHarness": p.shared_harness,
    })
}

fn normalize_requested_profile(raw: Option<&str>) -> Result<Option<String>> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if !is_valid_profile_id(trimmed) {
        return Err(Error::invalid("Strata Profile 名称格式无效。"));
    }
    Ok(Some(trimmed.to_owned()))
}

impl Strata {
    async fn probe_origin(
        &self,
        origin: &str,
        profiles: &[ProfileSpec],
        cancel: &CancellationToken,
    ) -> Result<Option<LiveServer>> {
        let read = |path| {
            self.http.json(
                origin,
                path,
                None,
                Duration::from_secs(4),
                2 * 1024 * 1024,
                cancel,
            )
        };
        let occupied = || {
            Error::new(
                409,
                "STRATA_PORT_IN_USE",
                format!("本机 {origin} 正在运行其他非 Strata 服务，请先释放端口后再启动。"),
            )
        };
        let health = match read("/health").await {
            Err(error) if error.code == "UPSTREAM_UNAVAILABLE" => return Ok(None),
            Err(_) => {
                return Err(Error::stream(
                    "STRATA_UNREACHABLE",
                    &format!("本机 {origin} 暂时没有响应，请稍后重试。"),
                ));
            }
            Ok((503, Ok(data))) if data["service"] == "strata" => return Ok(None),
            Ok((200, Ok(data))) if data["service"] == "strata" => data,
            _ => return Err(occupied()),
        };
        if health["loaded"] == false {
            return Ok(None);
        }
        if health["loaded"] != true {
            return Err(occupied());
        }
        let model = health["model"].as_str().unwrap_or("").to_owned();
        let context = health["max_context"].as_u64().unwrap_or(0);
        let metrics = match read("/metrics").await {
            Ok((200, Ok(data))) => data,
            _ => {
                return Err(Error::stream(
                    "STRATA_UNVERIFIED",
                    "暂时无法确认 Strata 加载的模型，请稍后重试。",
                ));
            }
        };
        let weights = metrics["engine"]["model"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let metrics_ctx = metrics["engine"]["max_context"]
            .as_u64()
            .filter(|&v| v > 0)
            .unwrap_or(context);
        let idle = metrics["live"]["state"] == "idle" && metrics["live"]["queued"] == 0;
        let matched = match_profile(profiles, origin, &model, &weights, metrics_ctx);
        let vision = health["vision"] == true
            || metrics["engine"]["vision"] == true
            || matched.is_some_and(|p| p.vision);
        Ok(Some(LiveServer {
            origin: origin.to_owned(),
            model: if model.is_empty() {
                matched
                    .map(|p| p.model.clone())
                    .unwrap_or_else(|| MODEL.into())
            } else {
                model
            },
            weights,
            context: if metrics_ctx > 0 {
                metrics_ctx
            } else {
                DEFAULT_CONTEXT
            },
            idle,
            vision,
            matched_profile: matched.map(|p| p.id.clone()),
        }))
    }

    async fn find_live(
        &self,
        profiles: &[ProfileSpec],
        preferred_origin: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Option<LiveServer>> {
        let mut origins: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if let Some(origin) = preferred_origin
            && seen.insert(origin.to_owned())
        {
            origins.push(origin.to_owned());
        }
        for profile in profiles {
            if seen.insert(profile.origin.clone()) {
                origins.push(profile.origin.clone());
            }
        }
        if seen.insert(DEFAULT_ORIGIN.into()) {
            origins.push(DEFAULT_ORIGIN.into());
        }
        let mut first_error: Option<Error> = None;
        for origin in origins {
            match self.probe_origin(&origin, profiles, cancel).await {
                Ok(Some(live)) => return Ok(Some(live)),
                Ok(None) => {}
                Err(err) => {
                    if preferred_origin == Some(origin.as_str()) {
                        return Err(err);
                    }
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }
        }
        if let Some(err) = first_error {
            return Err(err);
        }
        Ok(None)
    }

    fn matches_profile(live: &LiveServer, target: &ProfileSpec) -> bool {
        if live.origin != target.origin {
            return false;
        }
        if live.matched_profile.as_deref() == Some(target.id.as_str()) {
            return true;
        }
        if !target.weights.is_empty() && !live.weights.is_empty() {
            live.weights == target.weights && live.context == target.context
        } else {
            live.model == target.model && live.context == target.context
        }
    }

    async fn status_payload(
        &self,
        requested_profile: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let profiles = discover_profiles().await;
        let requested = normalize_requested_profile(requested_profile)?;
        let selected = requested
            .as_deref()
            .and_then(|id| profiles.iter().find(|p| p.id == id))
            .cloned();
        let preferred_origin = selected.as_ref().map(|p| p.origin.as_str());
        let live = self.find_live(&profiles, preferred_origin, cancel).await?;

        let effective_profile = selected
            .or_else(|| {
                live.as_ref()
                    .and_then(|l| l.matched_profile.as_deref())
                    .and_then(|id| profiles.iter().find(|p| p.id == id))
                    .cloned()
            })
            .or_else(|| profiles.first().cloned());

        let ready = match (&live, &requested, &effective_profile) {
            (Some(live), Some(_), Some(target)) => Self::matches_profile(live, target),
            (Some(_), None, _) => true,
            _ => false,
        };

        let running_profile = live.as_ref().and_then(|l| l.matched_profile.clone());
        let running_label = live.as_ref().map(|l| {
            l.matched_profile
                .as_deref()
                .and_then(|id| profiles.iter().find(|p| p.id == id))
                .map(|p| p.label.clone())
                .unwrap_or_else(|| friendly_label("", &l.model, &l.weights, &Value::Null))
        });

        let active_model = if ready {
            live.as_ref()
                .map(|l| l.model.clone())
                .or_else(|| effective_profile.as_ref().map(|p| p.model.clone()))
                .unwrap_or_else(|| MODEL.into())
        } else {
            effective_profile
                .as_ref()
                .map(|p| p.model.clone())
                .unwrap_or_else(|| MODEL.into())
        };
        let active_context = if ready {
            live.as_ref()
                .map(|l| l.context)
                .or_else(|| effective_profile.as_ref().map(|p| p.context))
                .unwrap_or(DEFAULT_CONTEXT)
        } else {
            effective_profile
                .as_ref()
                .map(|p| p.context)
                .unwrap_or(DEFAULT_CONTEXT)
        };
        let active_vision = if ready {
            live.as_ref().is_some_and(|l| l.vision)
        } else {
            effective_profile.as_ref().is_some_and(|p| p.vision)
        };

        Ok(json!({
            "ok": true,
            "ready": ready,
            "profile": effective_profile.as_ref().map(|p| p.id.clone()),
            "model": active_model,
            "context": active_context,
            "vision": active_vision,
            "running": live.is_some(),
            "runningProfile": running_profile,
            "runningLabel": running_label,
            "runningModel": live.as_ref().map(|l| l.model.clone()),
            "runningWeights": live.as_ref().map(|l| l.weights.clone()),
            "runningContext": live.as_ref().map(|l| l.context),
            "profiles": profiles.iter().map(profile_to_json).collect::<Vec<_>>(),
        }))
    }

    // Chat, summaries and status polling only observe the runtime.
    pub(super) async fn connection(
        &self,
        requested_profile: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<StrataConnection> {
        let profiles = discover_profiles().await;
        let requested = normalize_requested_profile(requested_profile)?;
        let selected = requested
            .as_deref()
            .and_then(|id| profiles.iter().find(|p| p.id == id));
        let preferred_origin = selected.map(|p| p.origin.as_str());
        let Some(live) = self.find_live(&profiles, preferred_origin, cancel).await? else {
            return Err(Error::new(
                409,
                "STRATA_NOT_RUNNING",
                "本地千问尚未就绪，请在聊天设置中点「启动本地千问」。",
            ));
        };
        if let Some(target) = selected
            && !Self::matches_profile(&live, target)
        {
            return Err(Error::new(
                409,
                "STRATA_PROFILE_MISMATCH",
                format!(
                    "当前运行的是其他 Strata 模型，请在聊天设置中点击「切换并启动」加载 {}。",
                    target.label
                ),
            ));
        }
        Ok(StrataConnection {
            api: validation::ApiSource::Personal(validation::Api {
                base_url: live.origin,
                pathname: "/v1/chat/completions".into(),
                model: live.model,
                key: String::new(),
                vendor: "strata".into(),
            }),
            vision: live.vision,
        })
    }

    async fn stop_profile_locked(
        &self,
        terminal: &Path,
        profile_id: &str,
        expected_origin: &str,
        profiles: &[ProfileSpec],
        cancel: &CancellationToken,
        only_if_managed: bool,
    ) -> Result<()> {
        let status = runtime(terminal, profile_id, "status", &[]).await?;
        if matches!(status["state"].as_str(), Some("starting" | "stopping")) {
            return Err(Error::new(
                409,
                "STRATA_TRANSITION",
                "本地千问正在启停，请稍后重试。",
            ));
        }
        if status["state"] != "ready" {
            if only_if_managed || self.probe_origin(expected_origin, profiles, cancel).await?.is_none() {
                return Ok(());
            }
            return Err(Error::new(
                409,
                "STRATA_NOT_MANAGED",
                "当前千问由外部进程运行，请从启动它的程序停止。",
            ));
        }
        let (Some(owner), Some(instance)) =
            (status["owner_id"].as_str(), status["instance_id"].as_str())
        else {
            return Err(stop_unconfirmed());
        };
        let Some(live) = self.probe_origin(expected_origin, profiles, cancel).await? else {
            return Err(stop_unconfirmed());
        };
        if !live.idle {
            return Err(Error::new(
                409,
                "STRATA_BUSY",
                "本地千问正在处理绘遇或 Harness 的请求，请等回复结束后再释放显存。",
            ));
        }
        // The native owner verifies both IDs and drains any request admitted after the probe.
        let stopped = runtime(
            terminal,
            profile_id,
            "stop",
            &[
                "--if-owner-id",
                owner,
                "--if-instance-id",
                instance,
                "--wait",
                "60",
            ],
        )
        .await?;
        if stopped["ok"] != true
            || self
                .probe_origin(expected_origin, profiles, cancel)
                .await?
                .is_some()
        {
            return Err(stop_unconfirmed());
        }
        Ok(())
    }

    async fn start(&self, app: &AppState, requested_profile: Option<&str>) -> Result<Value> {
        let cancel = &app.shutdown;
        let requested = normalize_requested_profile(requested_profile)?;
        let work = async {
            let _guard = self.operation.lock().await;
            let profiles = discover_profiles().await;
            let target = match requested.as_deref() {
                Some(id) => profiles
                    .iter()
                    .find(|p| p.id == id)
                    .cloned()
                    .ok_or_else(|| {
                        Error::new(
                            404,
                            "STRATA_PROFILE_NOT_FOUND",
                            format!("没有找到名为 {id} 的 Strata Profile，请刷新列表后重试。"),
                        )
                    })?,
                None => profiles
                    .first()
                    .cloned()
                    .unwrap_or_else(default_fallback_spec),
            };

            let live_at_origin = self.probe_origin(&target.origin, &profiles, cancel).await?;
            if let Some(live) = &live_at_origin {
                if Self::matches_profile(live, &target) {
                    return Ok(target.id);
                }
                // Another Strata profile is currently holding this origin: stop it gracefully before switching.
                let terminal = terminal_root().await?;
                let stop_id = live.matched_profile.clone().or_else(|| {
                    profiles
                        .iter()
                        .find(|p| p.origin == target.origin)
                        .map(|p| p.id.clone())
                });
                let mut stopped_any = false;
                if let Some(ref other_id) = stop_id {
                    let st = runtime(&terminal, other_id, "status", &[]).await?;
                    if st["state"] == "ready" {
                        self.stop_profile_locked(
                            &terminal,
                            other_id,
                            &target.origin,
                            &profiles,
                            cancel,
                            false,
                        )
                        .await?;
                        stopped_any = true;
                    }
                }
                if !stopped_any {
                    for candidate in &profiles {
                        if candidate.origin != target.origin {
                            continue;
                        }
                        if let Ok(st) = runtime(&terminal, &candidate.id, "status", &[]).await
                            && st["state"] == "ready"
                        {
                            self.stop_profile_locked(
                                &terminal,
                                &candidate.id,
                                &target.origin,
                                &profiles,
                                cancel,
                                false,
                            )
                            .await?;
                            stopped_any = true;
                            break;
                        }
                    }
                }
                if !stopped_any {
                    return Err(Error::new(
                        409,
                        "STRATA_NOT_MANAGED",
                        "端口上正在运行外部启动的 Strata 模型，请先在外部终端停止后再切换。",
                    ));
                }
            }

            let terminal = terminal_root().await?;
            let mut status = runtime(&terminal, &target.id, "status", &[]).await?;
            let needs_start = !matches!(status["state"].as_str(), Some("starting" | "ready"));
            let _drawing = match (&app.control, needs_start) {
                (Some(control), true) => {
                    let admission = control.native_chat_handoff().await?;
                    control.release_comfy_models().await?;
                    admission
                }
                _ => None,
            };
            if needs_start {
                let start = runtime(&terminal, &target.id, "start", &["--wait", "0"]).await?;
                // The Harness shortcut may win the start between our status and start calls.
                status = runtime(&terminal, &target.id, "status", &[]).await?;
                if start["ok"] != true
                    && !matches!(status["state"].as_str(), Some("starting" | "ready"))
                {
                    return Err(start_failed(&target.label));
                }
            }
            loop {
                match status["state"].as_str() {
                    Some("ready")
                        if status["generation_ready"] == true
                            && self
                                .probe_origin(&target.origin, &profiles, cancel)
                                .await?
                                .as_ref()
                                .is_some_and(|l| Self::matches_profile(l, &target)) =>
                    {
                        break;
                    }
                    Some("starting" | "ready") => {}
                    _ => return Err(start_failed(&target.label)),
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                status = runtime(&terminal, &target.id, "status", &[]).await?;
            }
            Ok(target.id)
        };
        let started_id = tokio::select! {
            _ = cancel.cancelled() => Err(Error::stream("ABORTED", "模型启动检查已取消。")),
            result = tokio::time::timeout(Duration::from_secs(180), work) => result
                .unwrap_or_else(|_| Err(Error::stream("STRATA_TIMEOUT", "本地千问仍在加载，请稍后再检查运行状态。"))),
        }?;
        self.status_payload(Some(&started_id), cancel).await
    }

    async fn stop(
        &self,
        cancel: &CancellationToken,
        requested_profile: Option<&str>,
        only_if_managed: bool,
    ) -> Result<()> {
        let requested = normalize_requested_profile(requested_profile)?;
        let work = async {
            let _guard = self.operation.lock().await;
            let profiles = discover_profiles().await;
            let terminal = match terminal_root().await {
                Ok(path) => path,
                Err(_) if only_if_managed => return Ok(()),
                Err(e) => {
                    return if self.find_live(&profiles, None, cancel).await?.is_none() {
                        Ok(())
                    } else {
                        Err(e)
                    };
                }
            };

            let live = self.find_live(&profiles, None, cancel).await?;
            let mut candidates: Vec<(String, String)> = Vec::new();
            let mut push_unique = |id: String, origin: String| {
                if !candidates.iter().any(|(existing, _)| existing == &id) {
                    candidates.push((id, origin));
                }
            };

            if let Some(ref l) = live
                && let Some(ref matched) = l.matched_profile
            {
                push_unique(matched.clone(), l.origin.clone());
            }
            if let Some(ref req) = requested {
                let origin = profiles
                    .iter()
                    .find(|p| p.id == *req)
                    .map(|p| p.origin.clone())
                    .unwrap_or_else(|| DEFAULT_ORIGIN.into());
                push_unique(req.clone(), origin);
            }
            for p in &profiles {
                push_unique(p.id.clone(), p.origin.clone());
            }
            drop(push_unique);
            if candidates.is_empty() {
                candidates.push((DEFAULT_PROFILE.into(), DEFAULT_ORIGIN.into()));
            }

            for (id, origin) in &candidates {
                let Ok(status) = runtime(&terminal, id, "status", &[]).await else {
                    continue;
                };
                if matches!(status["state"].as_str(), Some("starting" | "stopping")) {
                    return Err(Error::new(
                        409,
                        "STRATA_TRANSITION",
                        "本地千问正在启停，请稍后重试。",
                    ));
                }
                if status["state"] == "ready" {
                    return self
                        .stop_profile_locked(&terminal, id, origin, &profiles, cancel, only_if_managed)
                        .await;
                }
            }

            if only_if_managed || live.is_none() {
                return Ok(());
            }
            Err(Error::new(
                409,
                "STRATA_NOT_MANAGED",
                "当前千问由外部进程运行，请从启动它的程序停止。",
            ))
        };
        tokio::select! {
            _ = cancel.cancelled() => Err(Error::stream("ABORTED", "模型停止检查已取消。")),
            result = tokio::time::timeout(Duration::from_secs(80), work) => result.unwrap_or_else(|_| Err(stop_unconfirmed())),
        }
    }
}

fn stop_unconfirmed() -> Error {
    Error::stream(
        "STRATA_STOP_UNCONFIRMED",
        "尚未确认本地千问已停止，请稍后检查运行状态。",
    )
}

impl ChatService {
    pub(crate) async fn release_strata_for_drawing(
        &self,
        cancel: &CancellationToken,
    ) -> crate::error::Result<()> {
        self.strata.stop(cancel, None, true).await.map_err(Into::into)
    }
}

fn start_failed(label: &str) -> Error {
    Error::stream(
        "STRATA_START_FAILED",
        &format!("Strata 未能启动 {label}，请检查本机的模型文件和可用显存。"),
    )
}

async fn terminal_root() -> Result<PathBuf> {
    let mut data = std::env::var_os("STRATA_DATA_DIR").map(PathBuf::from);
    if data.is_none()
        && let Some(settings) = std::env::var_os("APPDATA")
    {
        let path = PathBuf::from(settings).join("Strata").join("settings.json");
        if let Ok(bytes) = tokio::fs::read(path).await
            && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
        {
            data = value["data_dir"].as_str().map(PathBuf::from);
        }
    }
    let root = data
        .filter(|p| p.is_absolute())
        .map(|p| p.join("terminal").join("current"));
    if let Some(root) = root
        && root.join("strata.py").is_file()
        && root.join("python/python.exe").is_file()
    {
        return Ok(root);
    }
    Err(Error::stream(
        "STRATA_NOT_INSTALLED",
        "没有找到本机的 Strata Terminal 安装目录。",
    ))
}

// Only the bundled interpreter and validated saved profiles are launched. The shared runtime owns the GPU process.
async fn runtime(
    root: &std::path::Path,
    profile_id: &str,
    action: &str,
    args: &[&str],
) -> Result<Value> {
    let mut cmd = Command::new(root.join("python/python.exe"));
    cmd.current_dir(root)
        .arg(root.join("strata.py"))
        .args(["runtime", action, "--profile", profile_id, "--json"])
        .args(args)
        .env("PYTHONUTF8", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let failed = || {
        Error::stream(
            "STRATA_COMMAND_FAILED",
            "无法读取 Strata 的运行结果，请检查本机的 Strata Terminal。",
        )
    };
    let output = cmd.output().await.map_err(|_| failed())?;
    serde_json::from_slice(&output.stdout).map_err(|_| failed())
}

#[derive(serde::Deserialize, Default)]
pub(super) struct StatusQuery {
    #[serde(default)]
    profile: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct ActionRequest {
    #[serde(default)]
    profile: Option<String>,
}

pub(super) async fn status(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<StatusQuery>,
) -> Result<impl axum::response::IntoResponse> {
    local(&headers, peer)?;
    let payload = chat
        .strata
        .status_payload(query.profile.as_deref(), &app.shutdown)
        .await?;
    Ok(([("cache-control", "no-store")], Json(payload)))
}

pub(super) async fn start(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<ActionRequest>,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let _admission = app.host.admit()?;
    let payload = chat.strata.start(&app, body.profile.as_deref()).await?;
    Ok(Json(payload))
}

pub(super) async fn stop(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<ActionRequest>,
) -> Result<Json<Value>> {
    local(&headers, peer)?;
    running(&app)?;
    let _admission = app.host.admit()?;
    chat.strata
        .stop(&app.shutdown, body.profile.as_deref(), false)
        .await?;
    let payload = chat
        .strata
        .status_payload(body.profile.as_deref(), &app.shutdown)
        .await?;
    Ok(Json(payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_profile_ids() {
        assert!(is_valid_profile_id("harness-sc117-compact-128k"));
        assert!(is_valid_profile_id("dealignai_q4km-128k"));
        assert!(!is_valid_profile_id(""));
        assert!(!is_valid_profile_id("../evil"));
        assert!(!is_valid_profile_id("UpperCase"));
        assert!(!is_valid_profile_id("1starts-with-digit"));
    }

    #[test]
    fn parses_profile_args_and_labels() {
        let profile = json!({
            "id": "dealignai-q4km-128k",
            "overrides": { "port": 8080 },
            "schema_version": 1,
            "source_config": "D:\\Strata\\profiles\\dealignai-q4km-128k.json"
        });
        let cfg = json!({
            "model_name": "qwen4-35b-a3b-ud-q4_k_xl",
            "args": [
                "--native", "D:\\Strata\\models\\dealignai\\Qwen4-35B-A3B-Q4_K_M-trunk40.gguf",
                "--max-context", "131072",
                "--kv", "int8"
            ]
        });
        let spec = parse_profile_spec("dealignai-q4km-128k", &profile, &cfg).unwrap();
        assert_eq!(spec.context, 131072);
        assert_eq!(spec.kv.as_deref(), Some("int8"));
        assert_eq!(spec.port, 8080);
        assert_eq!(spec.label, "Qwen4 Q4_K_M");
        assert!(!spec.shared_harness);
    }
}
