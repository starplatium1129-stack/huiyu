//! Bundled resource UI remains available while the authenticated gateway drains.
//! The renderer never supplies install roots, commands or approval fingerprints.
use crate::mutex::RecoverMutex;
use std::{io::{BufRead, BufReader, Read}, path::PathBuf, process::{Command, Stdio, ChildStdin}, sync::Mutex};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewWindow};
use crate::state::AppState;

#[derive(Default)]
struct Job {
    archive: Option<PathBuf>, staging: Option<String>, input: Option<ChildStdin>,
    busy: bool, paused: bool, drained: bool, cancelled: bool, snapshot: Value,
}
#[derive(Default)]
pub struct ResourceAssistant(Mutex<Job>, Mutex<()>);

pub fn command(name: &str) -> bool {
    matches!(name, "resource_assistant_status" | "resource_assistant_pick" | "resource_assistant_install" | "resource_assistant_cancel" | "resource_assistant_finish" | "resource_assistant_sync")
}
pub fn recovery_pending(app: &AppHandle) -> bool {
    app.state::<AppState>().paths.runtime_root.join("offline-install-pending.json").exists()
}
pub fn trusted(window: &tauri::Webview<tauri::Wry>) -> bool {
    window.label() == "resource-assistant" && window.url().is_ok_and(|url|
        crate::ui_entry::native_origin(&url) && url.path() == "/resource-assistant.html")
}
pub fn open(app: &AppHandle) -> Result<(), String> { open_with_locale(app, None) }

fn open_with_locale(app: &AppHandle, opener: Option<&str>) -> Result<(), String> {
    // Opening can arrive from the UI and the single-instance launcher at once.
    let host = app.state::<ResourceAssistant>();
    let _opening = host.1.lock().map_err(|_| crate::i18n::tr("无法打开资源安装助手，请重新启动绘遇。", "Unable to open Resource Installer. Please restart HUIYU.", "リソースインストーラーを開けません。HUIYU を再起動してください。").to_string())?;
    if let Some(window) = app.get_webview_window("resource-assistant") {
        let _ = window.unminimize(); let _ = window.show(); let _ = window.set_focus(); return Ok(());
    }
    let mut builder = tauri::WebviewWindowBuilder::new(app, "resource-assistant",
        tauri::WebviewUrl::App("resource-assistant.html".into()))
        .inner_size(1000.0, 760.0).min_inner_size(680.0, 560.0)
        .center().on_navigation(|url| crate::ui_entry::native_origin(url) && url.path() == "/resource-assistant.html");
    // Prefer the launching UI's validated presentation preference, including an
    // unflushed selection. Direct launch/recovery can use the bounded committed
    // local snapshot. Never consult this machine's snapshot for an external host.
    let state = app.state::<AppState>();
    let managed = app.try_state::<crate::gateway::GatewaySupervisor>().is_some_and(|g| g.owns_gateway());
    let locale = opener.and_then(|s| match s {
        "zh-CN" => Some("zh-CN"),
        "en" => Some("en"),
        "ja" => Some("ja"),
        _ => None,
    }).or_else(|| {
        if state.bundled_ui || managed {
            crate::atelier_boot::offline_ui_locale(&state.paths.config_root, &state.paths.source_profile_id, state.bundled_ui)
        } else { None }
    }).unwrap_or_else(crate::i18n::ui_locale_code);
    crate::i18n::set_ui_locale(locale);
    let (title, script) = match locale {
        "en" => ("HUIYU · Resource Installer", "window.__HUIYU_RESOURCE_LOCALE__='en'"),
        "ja" => ("HUIYU · リソースインストーラー", "window.__HUIYU_RESOURCE_LOCALE__='ja'"),
        _ => ("绘遇 · 资源安装助手", "window.__HUIYU_RESOURCE_LOCALE__='zh-CN'"),
    };
    builder = builder.title(title).initialization_script(script);
    if let Some(profile) = crate::ui_entry::isolated_profile() { builder = builder.data_directory(profile); }
    let window = builder.build().map_err(|error| error.to_string())?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let host = handle.state::<ResourceAssistant>();
            let mut job = host.0.recover_lock();
            if job.busy || job.paused {
                api.prevent_close();
                if job.busy { cancel(&mut job); }
            }
        }
    });
    Ok(())
}

pub fn open_in_background(app: &AppHandle) {
    let app = app.clone();
    // WebView2 window creation must not block the Windows event thread.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = open(&app) { app.state::<AppState>().warn(&format!("open resource assistant: {error}")); }
    });
}

#[tauri::command]
pub async fn open_resource_assistant(app: AppHandle, ui_locale: Option<String>) -> Result<(), String> {
    open_with_locale(&app, ui_locale.as_deref())
}

fn snapshot(job: &Job) -> Value {
    let mut value = json!({"stage":"idle","phase":"","done":0,"total":0,"preview":null,"result":null,"error":null});
    if let Some(fields) = job.snapshot.as_object() { value.as_object_mut().unwrap().extend(fields.clone()); }
    value["busy"] = job.busy.into(); value["paused"] = job.paused.into();
    value["drainFailed"] = (job.paused && !job.drained).into();
    value["cancelRequested"] = job.cancelled.into(); value["canResume"] = job.staging.is_some().into();
    value
}
#[tauri::command]
pub fn resource_assistant_status(app: AppHandle) -> Value {
    snapshot(&app.state::<ResourceAssistant>().0.recover_lock())
}
fn cancel(job: &mut Job) {
    job.cancelled = true;
    // EOF is cooperative cancellation, also when the desktop host exits.
    job.input.take();
}
// The offline window never gets the main window's general API/session bridge.
#[tauri::command]
pub async fn resource_assistant_sync(app: AppHandle, action: String, key: Option<String>) -> Result<Value, String> {
    let state = app.state::<AppState>();
    if crate::maintenance::active(&app) { return Err(crate::i18n::tr("画室正准备离线导入；在线同步已暂停。", "Studio is preparing for offline import; online sync is paused.", "スタジオはオフラインインポートを準備中です。オンライン同期は一時停止されています。").into()); }
    let port = state.gateway_endpoint.recover_lock().origin.ok_or_else(|| crate::i18n::tr("画室运行时尚未连接", "Studio runtime is not connected yet.", "スタジオランタイムがまだ接続されていません。"))?.0;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20)).build().map_err(|_| crate::i18n::tr("无法连接本机资源服务", "Unable to connect to local resource service.", "ローカルリソースサービスに接続できません。"))?;
    let url = format!("http://127.0.0.1:{port}/api/first-run/");
    let request = match action.as_str() {
        "queue" | "plan" if key.is_none() => client.get(format!("{url}{action}")),
        "pause" | "resume" if key.is_none() => client.post(format!("{url}queue")).header("content-type","application/json")
            .body(json!({"action":action}).to_string()),
        "priority" | "retry" if key.as_ref().is_some_and(|k| (1..=150).contains(&k.len()) && k.bytes().all(|c|c.is_ascii_alphanumeric() || b":._-".contains(&c))) =>
            client.post(format!("{url}queue")).header("content-type","application/json").body(json!({"action":action,"key":key}).to_string()),
        _ => return Err(crate::i18n::tr("不支持的资源助手操作", "Unsupported Resource Installer action.", "サポートされていないリソースインストーラー操作です。").into()),
    };
    let mut response=request.send().await.map_err(|_| crate::i18n::tr("无法连接画室；离线安装仍可使用", "Unable to reach Studio; offline installation is still available.", "スタジオに接続できません。オフラインインストールは引き続き利用できます。"))?;
    let success=response.status().is_success();
    let mut body=Vec::new();
    while let Some(chunk)=response.chunk().await.map_err(|_| crate::i18n::tr("读取资源状态中断", "Interrupted while reading resource status.", "リソース状態の読み取りが中断されました。"))? {
        if body.len()+chunk.len()>256*1024 {return Err(crate::i18n::tr("资源状态超过大小限制", "Resource status exceeded size limit.", "リソース状態がサイズ上限を超えました。").into());}
        body.extend_from_slice(&chunk);
    }
    let value:Value=serde_json::from_slice(&body).map_err(|_| crate::i18n::tr("资源状态不可用", "Resource status unavailable.", "リソース状態を利用できません。"))?;
    if !success || value["ok"]!=true {return Err(value["error"].as_str().unwrap_or_else(|| crate::i18n::tr("无法确认同步状态", "Unable to verify sync status.", "同期状態を確認できません。")).chars().take(512).collect());}
    Ok(value)
}
#[tauri::command]
pub fn resource_assistant_cancel(app: AppHandle) {
    let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
    if job.busy { cancel(&mut job); }
}
fn fail(app: &AppHandle, error: String) {
    app.state::<AppState>().warn(&format!("resource assistant: {error}"));
    let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
    job.busy = false; job.input.take();
    job.snapshot["stage"] = if job.cancelled { "cancelled" } else { "failed" }.into();
    job.snapshot["error"] = error.into();
}
#[tauri::command]
pub async fn resource_assistant_pick(window: WebviewWindow, directory: Option<bool>) -> Result<(), String> {
    let app = window.app_handle().clone();
    {
        let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
        if job.busy || job.paused { return Err(crate::i18n::tr("请先完成当前安装，或返回画室后重新选择。", "Please finish the current installation or return to Studio before selecting again.", "現在のインストールを完了するか、スタジオに戻ってから再選択してください。").into()); }
        job.busy = true; job.cancelled = false;
        job.snapshot["phase"] = "choosing".into();
    }
    let picked = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let dialog = window.dialog().file().set_parent(&window);
        let picked = if directory.unwrap_or(false) {
            dialog.set_title(crate::i18n::tr("选择已解压的绘遇素材文件夹", "Choose Extracted HUIYU Asset Folder", "展開済みの HUIYU 素材フォルダを選択")).blocking_pick_folder()
        } else {
            dialog.set_title(crate::i18n::tr("选择绘遇资源包", "Choose HUIYU Resource Package", "HUIYU リソースパッケージを選択"))
                .add_filter(crate::i18n::tr("绘遇资源 ZIP", "HUIYU Resource ZIP", "HUIYU リソース ZIP"), &["zip"])
                .blocking_pick_file()
        };
        picked
            .map(|file| file.into_path().map_err(|error| error.to_string())).transpose()
    }).await;
    let archive = match picked {
        Ok(Ok(Some(path))) => path,
        Ok(Ok(None)) => { let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock(); job.busy = false; job.snapshot["phase"] = "".into(); return Ok(()); }
        other => { fail(&app, format!("无法选择文件：{other:?}")); return Ok(()); }
    };
    {
        let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
        job.snapshot = json!({"stage":"checking","phase":"inventory","done":0,"total":0,"preview":null,"result":null,"error":null,
            "fileName":archive.file_name().unwrap_or_default().to_string_lossy(),"startedAt":milliseconds()});
        job.archive = Some(archive); job.staging = None;
    }
    tauri::async_runtime::spawn_blocking(move || { if let Err(error) = run(&app, false) { fail(&app, error); } });
    Ok(())
}
#[tauri::command]
pub async fn resource_assistant_install(app: AppHandle) -> Result<(), String> {
    let paused = {
        let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
        if job.busy || job.archive.is_none() || !job.snapshot["preview"].is_object() || job.snapshot["stage"] == "completed" {
            return Err(crate::i18n::tr("请先选择并识别资源包。", "Please select and inspect a resource package first.", "先にリソースパッケージを選択して確認してください。").into());
        }
        if job.paused && !job.drained { return Err(crate::i18n::tr("画室暂停未确认，请先返回画室后重试。", "Studio pause was not confirmed. Return to Studio and try again.", "スタジオの一時停止が確認できませんでした。スタジオに戻って再試行してください。").into()); }
        job.busy = true; job.cancelled = false;
        job.snapshot["stage"] = "preparing".into(); job.snapshot["phase"] = "preparing".into();
        job.snapshot["error"] = Value::Null;
        job.snapshot["startedAt"] = milliseconds().into();
        job.paused
    };
    // Reserve synchronously before dispatch; repeated clicks cannot start a
    // second drain or overwrite the selected package.
    tauri::async_runtime::spawn(async move {
        if !paused {
            if let Err(error) = crate::maintenance::prepare_resources(&app).await {
                // Cancellation before drain thaws existing windows. A failed
                // drain remains frozen and can only leave through normal restart.
                app.state::<ResourceAssistant>().0.recover_lock().paused = crate::maintenance::active(&app);
                fail(&app, error); return;
            }
            let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
            job.paused = true; job.drained = true;
        }
        if app.state::<ResourceAssistant>().0.recover_lock().cancelled {
            fail(&app, "CANCELLED".into()); return;
        }
        let worker = app.clone();
        match tauri::async_runtime::spawn_blocking(move || run(&worker, true)).await {
            Ok(Ok(())) => {},
            Ok(Err(error)) => fail(&app, error),
            Err(error) => fail(&app, format!("安装进程未完成：{error}")),
        }
    });
    Ok(())
}
fn run(app: &AppHandle, apply: bool) -> Result<(), String> {
    let paths = app.state::<AppState>().paths.clone();
    let (archive, staging) = {
        let host = app.state::<ResourceAssistant>(); let job = host.0.recover_lock();
        (job.archive.clone().ok_or("未选择资源包")?, job.staging.clone())
    };
    let mut command = Command::new("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(paths.tools_root.join("offline-resource-job.ps1"))
        .arg("-Archive").arg(archive).arg("-GatewayRoot").arg(&paths.app_root)
        .arg("-NativeExecutable").arg(&paths.gateway_executable).arg("-RuntimeRoot").arg(&paths.runtime_root)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if apply {
        command.arg("-Apply");
        if let Some(staging) = staging { command.arg("-ResumeStaging").arg(staging); }
    }
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    let mut child = command.spawn().map_err(|error| format!("无法启动资源安装：{error}"))?;
    {
        let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
        let input = child.stdin.take();
        if !job.cancelled { job.input = input; }
        if apply { job.snapshot["stage"] = "installing".into(); }
    }
    // Drain both pipes so diagnostic output cannot block a long installation.
    let stderr = child.stderr.take().ok_or("无法读取安装日志")?;
    let diagnostics = std::thread::spawn(move || {
        let mut reader = BufReader::new(stderr); let mut bytes = Vec::new();
        let _ = reader.by_ref().take(64 * 1024).read_to_end(&mut bytes);
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let stdout = child.stdout.take().ok_or("无法读取安装进度")?;
    let mut outcome = None;
    let mut pipe_error = None;
    for line in BufReader::new(stdout).lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                app.state::<ResourceAssistant>().0.recover_lock().input.take();
                pipe_error = Some(error.to_string()); break;
            }
        };
        let Ok(record) = serde_json::from_str::<Value>(&line) else { continue; };
        if record["type"] == "result" { outcome = Some(record); continue; }
        if record["type"] == "progress" {
            let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
            for key in ["phase", "done", "total"] { job.snapshot[key] = record[key].clone(); }
        }
    }
    let exit = child.wait().map_err(|error| error.to_string())?;
    let diagnostic = diagnostics.join().unwrap_or_default();
    if let Some(error) = pipe_error { return Err(format!("安装进度通道中断：{error} {diagnostic}")); }
    let record = outcome.ok_or_else(|| format!("安装进程未返回结果（{exit}）：{diagnostic}"))?;
    let host = app.state::<ResourceAssistant>(); let mut job = host.0.recover_lock();
    job.input.take(); job.busy = false;
    job.staging = if record["canResume"] == true { record["staging"].as_str().map(str::to_owned) } else { None };
    let success = exit.success() && record["error"].is_null() && record["result"]["ok"] == true
        && (!apply || record["result"]["kind"] == "huiyu-offline-import-result");
    if success {
        job.snapshot[if apply { "result" } else { "preview" }] = record["result"].clone();
        job.snapshot["stage"] = if apply { "completed" } else { "ready" }.into();
        job.snapshot["error"] = Value::Null;
    } else {
        job.snapshot["stage"] = if record["cancelled"] == true { "cancelled" } else { "failed" }.into();
        job.snapshot["error"] = record["error"].as_str().unwrap_or("资源安装未确认完成，请重试。").into();
        app.state::<AppState>().warn(&format!("resource assistant: {}", job.snapshot["error"]));
    }
    Ok(())
}
#[tauri::command]
pub fn resource_assistant_finish(app: AppHandle) -> Result<(), String> {
    let host = app.state::<ResourceAssistant>(); let job = host.0.recover_lock();
    if job.busy { return Err(crate::i18n::tr("请等待安装或取消完成。", "Please wait for installation or cancellation to finish.", "インストールまたはキャンセルが完了するまでお待ちください。").into()); }
    if job.paused {
        let state = app.state::<AppState>();
        if state.paths.runtime_root.join("offline-install-pending.json").exists() {
            return Err(crate::i18n::tr("安装尚待恢复，请用同一资源包继续安装。", "Installation is pending recovery. Resume with the same resource package.", "インストールは復旧待ちです。同じリソースパッケージで再開してください。").into());
        }
        crate::maintenance_protocol::write_json(&state.paths.config_root.join("resource-restart.json"), &true)?;
        state.quitting.store(true, std::sync::atomic::Ordering::SeqCst);
        drop(job);
        crate::desktop_shutdown::request(&app, 0, true);
    } else { drop(job); if let Some(window) = app.get_webview_window("resource-assistant") { let _ = window.close(); } }
    Ok(())
}
fn milliseconds() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
