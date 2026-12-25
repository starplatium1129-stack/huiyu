use super::*;
use std::{path::PathBuf, process::Stdio};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

pub(super) async fn output<R: AsyncRead + Unpin>(
    stream: Option<R>,
    cancel: CancellationToken,
) -> Vec<u8> {
    let Some(mut stream) = stream else {
        return vec![];
    };
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = tokio::select! {r=stream.read(&mut buffer)=>r,_=cancel.cancelled()=>break};
        match read {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let remaining = (64 * 1024usize).saturating_sub(data.len());
                data.extend_from_slice(&buffer[..n.min(remaining)]);
            }
        }
    }
    data
}
impl ControlService {
    pub(super) fn comfy_script(&self) -> PathBuf {
        self.config.app_root.join("scripts/lib/managed-comfyui.ps1")
    }
    pub(super) fn voice_script(&self) -> PathBuf {
        self.config.app_root.join("scripts/lib/managed-voice.ps1")
    }
    pub(super) fn script_paths(&self) -> Value {
        let voice = self.voice_script();
        let comfy = self.comfy_script();
        let voice_exists = voice.is_file();
        json!({
            "voiceStart": voice, "voiceStop": voice, "webui": "", "comfy": comfy,
            "voiceStartExists": voice_exists, "voiceStopExists": voice_exists,
            "webuiExists": false, "comfyExists": comfy.is_file()
        })
    }
    fn voice_args(&self, start: bool, settings: &Value) -> Vec<String> {
        vec![
            "-Action".into(),
            if start { "Start".into() } else { "Stop".into() },
            "-RuntimeRoot".into(),
            self.config.runtime_root.to_string_lossy().into_owned(),
            "-AIWorkspaceRoot".into(),
            self.config.ai_workspace_root.to_string_lossy().into_owned(),
            "-Engine".into(),
            settings["ttsEngine"]
                .as_str()
                .unwrap_or("gpt-sovits")
                .into(),
            "-TtsHost".into(),
            settings["ttsHost"].as_str().unwrap_or("").into(),
        ]
    }
    pub(super) async fn run_script(
        &self,
        path: PathBuf,
        args: Vec<String>,
        seconds: u64,
    ) -> Result<Value> {
        if !path.is_file() {
            return Err(ApiError::new(
                503,
                "SCRIPT_UNAVAILABLE",
                "服务管理脚本未安装",
            ));
        }
        let mut command = Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(path)
            .args(args)
            .current_dir(&self.config.app_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        self.run_command(command, seconds).await
    }
    pub(super) async fn run_command(&self, mut command: Command, seconds: u64) -> Result<Value> {
        let mut process = self.processes.spawn(&mut command)?;
        let (stdout, stderr) = process.take_output();
        let stop = self.shutdown.child_token();
        let drained = tokio::sync::Notify::new();
        let pipes = async {
            let data = tokio::join!(output(stdout, stop.clone()), output(stderr, stop.clone()));
            drained.notify_one();
            data
        };
        let wait = async {
            let result = tokio::select! {
                biased;
                _ = self.shutdown.cancelled() => Err(ApiError::new(499, "ABORTED", "服务操作已取消")),
                status = tokio::time::timeout(Duration::from_secs(seconds), process.wait_status()) =>
                    status.unwrap_or_else(|_| Err(ApiError::new(504, "CONTROL_TIMEOUT", "服务操作超时"))),
            };
            if result.is_err() {
                let _ = process.stop().await;
            }
            // Only spend the grace period on pipes that are still open. A
            // descendant holding either handle must not stall the operation.
            if tokio::time::timeout(Duration::from_millis(30), drained.notified())
                .await
                .is_err()
            {
                stop.cancel();
            }
            result
        };
        let ((out, err), result) = tokio::join!(pipes, wait);
        let status = result?;
        let out = String::from_utf8_lossy(&out)
            .trim()
            .trim_start_matches('\u{feff}')
            .to_string();
        let parsed = serde_json::from_str::<Value>(&out)
            .ok()
            .or_else(|| {
                out.lines()
                    .rev()
                    .find_map(|line| serde_json::from_str(line).ok())
            })
            .unwrap_or(json!({}));
        if !status.success() || parsed["ok"] == false {
            let stderr = std::str::from_utf8(&err).unwrap_or("服务脚本失败");
            let detail = if stderr.trim().is_empty() {
                out.as_str()
            } else {
                stderr
            };
            let message = if detail.trim().is_empty() {
                match status.code() {
                    Some(code) => format!("本机服务操作失败（退出码 {code}），脚本未返回错误详情"),
                    None => "本机服务进程意外结束，未返回错误详情".into(),
                }
            } else {
                self.redact(detail)
            };
            return Err(ApiError::new(502, "CONTROL_FAILED", message));
        }
        Ok(parsed)
    }
    pub(super) async fn service_action(
        self: &Arc<Self>,
        kind: ServiceKind,
        start: bool,
        op: &Value,
    ) -> Result<()> {
        let settings = self.runtime_settings();
        if kind == ServiceKind::Voice {
            let engine = settings["ttsEngine"].as_str().unwrap_or("system");
            if matches!(engine, "off" | "system" | "openai-tts")
                || (!start && engine == "gpt-sovits" && !self.voice_script().is_file())
            {
                if !op["kind"]
                    .as_str()
                    .is_some_and(|kind| kind.starts_with("mode-"))
                {
                    self.stage(op, 1);
                }
                return Ok(());
            }
        }
        if kind == ServiceKind::Voice && self.voice.irodori_selected() {
            if start {
                self.voice.probe_irodori().await?;
            } else {
                self.voice.retire_irodori().await?;
            }
            self.state.lock().unwrap().health_at = None;
            if !op["kind"].as_str().is_some_and(|kind| kind.starts_with("mode-")) {
                self.stage(op, 1);
            }
            return Ok(());
        }
        if kind == ServiceKind::Voice && self.voice.native_selected() {
            if start {
                self.voice.start_native(Some(self.clone())).await?;
            } else {
                self.voice.retire_native().await?;
            }
            self.state.lock().unwrap().health_at = None;
            if !op["kind"]
                .as_str()
                .is_some_and(|kind| kind.starts_with("mode-"))
            {
                self.stage(op, 1);
            }
            return Ok(());
        }
        // No Python fallback: do not let the compatibility PowerShell stub
        // acknowledge a missing native worker as a successful start.
        if kind == ServiceKind::Voice && self.voice.voxcpm_selected() {
            if start {
                self.voice.start_voxcpm(Some(self.clone())).await?;
            } else {
                self.voice.retire_native().await?;
            }
            self.state.lock().unwrap().health_at = None;
            if !op["kind"]
                .as_str()
                .is_some_and(|kind| kind.starts_with("mode-"))
            {
                self.stage(op, 1);
            }
            return Ok(());
        }
        if !start {
            {
                let mut state = self.state.lock().unwrap();
                state.managed[kind as usize].desired = false;
                state.managed[kind as usize].next = None;
            }
            self.save_managed().await?;
        }
        if start && self.online(kind, &settings).await {
            if kind == ServiceKind::Comfy {
                let owned = self.comfy_owned().await;
                self.state.lock().unwrap().managed[ServiceKind::Comfy as usize].owned = owned;
                self.comfy_cancel.lock().unwrap().take();
            }
            if !op["kind"]
                .as_str()
                .is_some_and(|kind| kind.starts_with("mode-"))
            {
                self.stage(op, if op["kind"] == "comfy-start" { 2 } else { 1 });
            }
            return Ok(());
        }
        let result = if kind == ServiceKind::Comfy {
            self.run_comfy(start).await
        } else {
            let seconds = if start { 120 } else { 30 };
            self.run_script(self.voice_script(), self.voice_args(start, &settings), seconds)
                .await
        };
        if kind == ServiceKind::Comfy {
            self.comfy_cancel.lock().unwrap().take();
            if start && result.is_err() {
                return result.map(|_| ());
            }
        }
        if self.shutdown.is_cancelled() {
            return Err(ApiError::new(499, "ABORTED", "服务操作已取消"));
        }
        if !op["kind"]
            .as_str()
            .is_some_and(|kind| kind.starts_with("mode-"))
        {
            self.stage(op, if op["kind"] == "comfy-start" { 2 } else { 1 });
        }
        let online = self.online(kind, &settings).await;
        if online != start {
            return Err(result.err().unwrap_or_else(|| {
                ApiError::new(
                    502,
                    "SERVICE_STATE_UNCONFIRMED",
                    "脚本结束，但服务未达到目标状态",
                )
            }));
        }
        let owned = start && result.as_ref().is_ok_and(|v| v["managed"] == true);
        {
            let mut state = self.state.lock().unwrap();
            let m = &mut state.managed[kind as usize];
            m.owned = owned;
            m.desired = owned;
            state.health_at = None;
            self.voice.health_probes().invalidate();
        }
        self.save_managed().await?;
        self.log(if start {
            "服务已启动并通过健康检查"
        } else {
            "服务已停止"
        });
        Ok(())
    }
    async fn save_managed(&self) -> Result<()> {
        let managed = {
            let state = self.state.lock().unwrap();
            json!({"webui":false,"comfy":state.managed[ServiceKind::Comfy as usize].desired, "comfyHost":self.config.comfy_host, "comfyRoot":self.comfy_root()})
        };
        self.patch(json!({"managedServices":managed})).await?;
        Ok(())
    }
    pub(super) async fn unload(&self) -> Result<()> {
        let settings = self.runtime_settings();
        let host = settings["ollamaHost"].as_str().unwrap_or("");
        let (status, data) = self.request(host, "/api/ps", None, 4).await?;
        if !(200..300).contains(&status) {
            return Err(ApiError::new(502, "OLLAMA_UNAVAILABLE", "Ollama 未响应"));
        }
        let data = data.unwrap_or(Value::Null);
        for model in data["models"].as_array().into_iter().flatten() {
            let Some(name) = model["name"].as_str().or_else(|| model["model"].as_str()) else {
                continue;
            };
            let (status, _) = self
                .request(
                    host,
                    "/api/generate",
                    Some(&json!({"model":name,"keep_alive":0,"stream":false})),
                    20,
                )
                .await?;
            if !(200..300).contains(&status) {
                return Err(ApiError::new(
                    502,
                    "OLLAMA_UNLOAD_FAILED",
                    "聊天模型未完成卸载",
                ));
            }
        }
        let (status, data) = self.request(host, "/api/ps", None, 4).await?;
        if !(200..300).contains(&status)
            || data
                .as_ref()
                .and_then(|v| v["models"].as_array())
                .is_none_or(|v| !v.is_empty())
        {
            return Err(ApiError::new(
                502,
                "OLLAMA_UNLOAD_UNCONFIRMED",
                "聊天模型未能全部卸载，请重试",
            ));
        }
        Ok(())
    }
    pub(super) fn launch(self: &Arc<Self>, kind: String) -> Result<Value> {
        let remote_drawing = kind == "mode-draw" && self.active_inference()?.engine == "remote";
        let native_drawing = kind == "mode-draw"
            && matches!(
                self.active_inference()?.engine.as_str(),
                "native" | "remote"
            );
        let stages = if kind == "mode-draw" {
            vec![
                if remote_drawing {
                    "正在连接远程绘图"
                } else {
                    "正在停止语音服务"
                },
                if remote_drawing {
                    "正在读取远程模型"
                } else {
                    "正在卸载聊天模型"
                },
                if native_drawing {
                    "正在准备独立绘图"
                } else {
                    "正在启动绘图服务"
                },
                if native_drawing {
                    "入口文件就绪，模型按需加载"
                } else {
                    "正在验证绘图环境"
                },
            ]
        } else if kind == "mode-chat" {
            vec![
                "正在释放空闲绘图模型",
                "正在启动语音服务",
                "正在验证聊天环境",
            ]
        } else if kind == "comfy-start" {
            vec!["检查环境文件", "启动 Python 与绘图节点", "确认服务连接"]
        } else {
            vec!["正在操作服务", "正在验证服务状态"]
        };
        let op = self.begin(&kind, &stages)?;
        if kind == "comfy-start" || (kind == "mode-draw" && !native_drawing) {
            *self.comfy_cancel.lock().unwrap() = Some(self.shutdown.child_token());
        }
        let response = json!({"ok":true,"pending":true,"operation":op,"message":"操作已开始"});
        let service = self.clone();
        self.tasks.spawn(async move {
            let work = async {
                match kind.as_str() {
                    "llama-stop" => service.stop_llama().await,
                    "ollama-unload" => service.unload().await,
                    "mode-draw" => {
                        if remote_drawing {
                            let remote = service.drawing.upgrade().and_then(|drawing| drawing.remote.clone()).ok_or_else(|| ApiError::new(503, "REMOTE_UNAVAILABLE", "远程绘图服务未接入"))?;
                            if !remote.online().await? {
                                return Err(ApiError::new(503, "REMOTE_MODEL_UNAVAILABLE", "远程绘图已连接，但没有可用的原生图像模型"));
                            }
                            service.stage(&op, 3);
                            service.log("远程原生绘图已连接");
                            return Ok(());
                        }
                        if native_drawing {
                            service.active_inference()?.validate_image_files().await?;
                        }
                        service.chat.release_strata_for_drawing(&service.shutdown).await?;
                        let keep_voice = native_drawing && service.can_keep_voice_for_sd_cpp_image();
                        if !keep_voice {
                            service.service_action(ServiceKind::Voice, false, &op).await?;
                        }
                        service.stage(&op, 1);
                        service.stop_llama().await?;
                        if service.runtime_setting("ollamaHost").is_string()
                            && service.online_ollama().await
                        {
                            service.unload().await?;
                        }
                        service.stage(&op, 2);
                        if native_drawing {
                            service.release_comfy_models().await?;
                            service.log("独立绘图入口文件就绪，首次生成时按需加载模型；依赖与 CUDA 需另行检查");
                        } else {
                            service.service_action(ServiceKind::Comfy, true, &op).await?;
                        }
                        service.stage(&op, 3);
                        Ok(())
                    }
                    "mode-chat" => {
                        let engine = service
                            .runtime_setting("ttsEngine")
                            .as_str()
                            .unwrap_or("system")
                            .to_owned();
                        if matches!(engine.as_str(), "off" | "system" | "openai-tts") {
                            let _handoff = service.native_chat_handoff().await?;
                            service.release_comfy_models().await?;
                            service.stage(&op, 1);
                            service.log("当前语音模式无需启动本地语音服务");
                        } else if service.voice.irodori_selected() {
                            // CPU Irodori never takes GPU handoff permits. Preserve
                            // this mode's existing drawing cleanup independently.
                            {
                                let _handoff = service.native_chat_handoff().await?;
                                service.release_comfy_models().await?;
                            }
                            service.stage(&op, 1);
                            if let Err(error) = service.service_action(ServiceKind::Voice, true, &op).await {
                                service.log(&format!("本机语音未启动（{}），仍可进入聊天", error.message));
                            }
                        } else if service.voice.native_selected()
                            || (engine == "voxcpm2" && service.voice.voxcpm_files_present())
                        {
                            // Both native workers take their own drawing permit in
                            // native_voice_handoff. Holding a chat permit here would
                            // block the same request on GPUs without coexistence.
                            service.stop_comfy_for_native().await?;
                            service.stage(&op, 1);
                            if engine == "voxcpm2" || service.voice.native_files_present() {
                                if let Err(error) = service.service_action(ServiceKind::Voice, true, &op).await {
                                    service.log(&format!("未启用本机语音（{}），仍可进入聊天", error.message));
                                }
                            } else {
                                service.log("尚未导入本地 GPT-SoVITS 环境或声线配置，仍可进入聊天并在「语音配置」切换系统朗读");
                            }
                        } else {
                            let _handoff = service.native_chat_handoff().await?;
                            service.release_comfy_models().await?;
                            service.stage(&op, 1);
                            if engine == "gpt-sovits" && service.voice_script().is_file()
                                && service.config.ai_workspace_root.join("GPT-SoVITS").is_dir()
                            {
                                if let Err(error) = service.service_action(ServiceKind::Voice, true, &op).await {
                                    service.log(&format!("本地语音未启动（{}），仍可进入聊天", error.message));
                                }
                            } else {
                                service.log("尚未备齐本地语音组件，仍可进入聊天。请到控制室「语音与朗读」检查或修复。");
                            }
                        }
                        service.stage(&op, 2);
                        Ok(())
                    }
                    _ => {
                        let (name, action) = kind
                            .split_once('-')
                            .ok_or_else(|| ApiError::invalid("Invalid operation"))?;
                        let kind = match name {
                            "comfy" => ServiceKind::Comfy,
                            "voice" => ServiceKind::Voice,
                            _ => return Err(ApiError::invalid("不支持的服务操作")),
                        };
                        service.service_action(kind, action == "start", &op).await
                    }
                }
            };
            let result = work.await;
            service.finish(&op, result);
        });
        Ok(response)
    }
}
