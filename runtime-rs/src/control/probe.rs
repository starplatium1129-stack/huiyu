use super::*;
impl ControlService {
    pub(super) async fn request(
        &self,
        host: &str,
        path: &str,
        body: Option<&Value>,
        seconds: u64,
    ) -> Result<(u16, Option<Value>)> {
        self.transport
            .json(
                host,
                path,
                body,
                Duration::from_secs(seconds),
                8 * 1024 * 1024,
                &self.shutdown,
            )
            .await
            .map(|(status, body)| (status, body.ok()))
    }
    pub(super) async fn online(&self, kind: ServiceKind, settings: &Value) -> bool {
        self.online_observed(kind, settings, true).await
    }
    async fn online_observed(&self, kind: ServiceKind, settings: &Value, fresh: bool) -> bool {
        if kind == ServiceKind::Translation {
            return self.voice.translation_status(fresh).await["ready"] == true;
        }
        if kind == ServiceKind::Voice {
            match settings["ttsEngine"].as_str() {
                Some("system") => return true,
                Some("off") => return false,
                Some("openai-tts") => return self.voice.openai_configured(),
                Some("gpt-sovits-native") => return self.voice.native_ready(),
                _ => {}
            }
        }
        let probes = self.voice.health_probes();
        let host = settings[if kind == ServiceKind::Comfy { "comfyHost" } else { "ttsHost" }]
            .as_str()
            .unwrap_or("");
        if kind == ServiceKind::Voice && settings["ttsEngine"] == "voxcpm2" {
            return probes
                .read(
                    host,
                    "/health",
                    Duration::from_secs(3),
                    8 * 1024 * 1024,
                    fresh,
                )
                .await
                .is_some_and(|probe| {
                    (200..300).contains(&probe.status)
                        && probe
                            .json
                            .as_ref()
                            .is_some_and(|v| v["online"] == true && v["engine"] == "VoxCPM2")
                });
        }
        match probes
            .read(
                host,
                if kind == ServiceKind::Comfy { "/system_stats" } else { "/docs" },
                Duration::from_secs(3),
                8 * 1024 * 1024,
                fresh,
            )
            .await
        {
            Some(probe) => {
                (200..if kind == ServiceKind::Comfy { 300 } else { 500 }).contains(&probe.status)
                    && (kind != ServiceKind::Voice
                        || !probes
                            .read(
                                host,
                                "/health",
                                Duration::from_secs(2),
                                8 * 1024 * 1024,
                                fresh,
                            )
                            .await
                            .is_some_and(|probe| {
                                probe
                                    .json
                                    .as_ref()
                                    .is_some_and(|v| v["engine"] == "VoxCPM2")
                            }))
            }
            None if kind == ServiceKind::Voice => probes
                .read(host, "/", Duration::from_secs(3), 8 * 1024 * 1024, fresh)
                .await
                .is_some_and(|probe| (200..500).contains(&probe.status)),
            None => false,
        }
    }
    async fn ollama(&self, settings: &Value) -> Value {
        let host = settings["ollamaHost"].as_str().unwrap_or("");
        match self.request(host, "/api/ps", None, 3).await {
            Ok((status, data)) if (200..300).contains(&status) => {
                let data = data.unwrap_or(Value::Null);
                let models = data["models"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                let names: Vec<&str> = models
                    .iter()
                    .filter_map(|m| m["name"].as_str().or_else(|| m["model"].as_str()))
                    .filter(|s| !s.is_empty())
                    .collect();
                let vram: u64 = models
                    .iter()
                    .map(|m| {
                        m["size_vram"]
                            .as_u64()
                            .or_else(|| m["size"].as_u64())
                            .unwrap_or(0)
                    })
                    .sum();
                json!({"ollamaOnline":true,"ollamaModels":names,"ollamaVram":vram})
            }
            result => {
                let online = if result.is_err() {
                    self.request(host, "/api/tags", None, 3)
                        .await
                        .is_ok_and(|(s, _)| s == 200)
                } else {
                    false
                };
                json!({"ollamaOnline":online,"ollamaModels":[],"ollamaVram":0})
            }
        }
    }
    fn cached_health(&self) -> Option<Arc<Value>> {
        let state = self.state.lock().unwrap();
        state
            .health_at
            .filter(|at| at.elapsed() < Duration::from_secs(7))
            .map(|_| state.health.clone())
    }
    pub(super) async fn health(&self, fresh: bool) -> Arc<Value> {
        // A forced probe may be waiting on offline services. Ordinary polls can
        // still use a valid snapshot without joining that network wait.
        if !fresh && let Some(value) = self.cached_health() {
            return value;
        }
        let _guard = self.probe_lock.lock().await;
        // Another caller may have published a snapshot while we waited.
        if !fresh && let Some(value) = self.cached_health() {
            return value;
        }
        let settings = self.runtime_settings();
        let (comfy, tts, translation, mut result, llama) = tokio::join!(
            self.online_observed(ServiceKind::Comfy, &settings, fresh),
            self.online_observed(ServiceKind::Voice, &settings, fresh),
            self.online_observed(ServiceKind::Translation, &settings, fresh),
            self.ollama(&settings),
            self.llama_status()
        );
        result["sdOnline"] = json!(false);
        result["comfyOnline"] = json!(comfy);
        result["ttsOnline"] = json!(tts);
        result["translationOnline"] = json!(translation);
        result["llama"] = llama;
        let inference = self.active_inference().ok();
        result["imageProvider"] = json!(inference.as_ref().map(|settings| &settings.engine));
        let images = { self.images.read().unwrap().upgrade() };
        result["nativeRuntimeFilesReady"] = json!(match inference {
            Some(settings) if settings.engine == "native" =>
                settings.validate_image_files().await.is_ok(),
            Some(settings) if settings.engine == "remote" => match images {
                Some(images) => images
                    .get_status("krea2")
                    .await
                    .is_ok_and(|status| status["online"] == true),
                None => false,
            },
            _ => false,
        });
        let comfy_owned = self.comfy_owned().await;
        let mut state = self.state.lock().unwrap();
        result["webuiManaged"] = json!(false);
        result["comfyManaged"] = json!(comfy_owned);
        let result = Arc::new(result);
        state.health = result.clone();
        state.health_at = Some(Instant::now());
        drop(state);
        result
    }
    pub(super) async fn online_ollama(&self) -> bool {
        self.ollama(&self.runtime_settings()).await["ollamaOnline"] == true
    }
    pub(super) async fn watchdog(self: &Arc<Self>) {
        {
            let mut state = self.state.lock().unwrap();
            let translation = &mut state.managed[ServiceKind::Translation as usize];
            translation.owned = self.voice.translation_owned();
            translation.desired = translation.owned;
        }
        let selected = {
            let state = self.state.lock().unwrap();
            if state
                .operation
                .as_ref()
                .is_some_and(|op| op["status"] == "running")
            {
                return;
            }
            ServiceKind::ALL.into_iter()
                .filter(|kind| {
                    let managed = &state.managed[*kind as usize];
                    managed.desired && managed.owned
                })
                .collect::<Vec<_>>()
        };
        for kind in selected {
            if kind == ServiceKind::Comfy && self.native_gpu_owned() {
                continue;
            }
            if self.shutdown.is_cancelled() {
                return;
            }
            let sequence = self.state.lock().unwrap().seq;
            let healthy = self.online(kind, &self.runtime_settings()).await;
            let ready = {
                let mut state = self.state.lock().unwrap();
                // An explicit operation or another watchdog restart supersedes
                // the probe. It must not clear the new cycle's retry state.
                if self.shutdown.is_cancelled()
                    || state.seq != sequence
                    || state
                        .operation
                        .as_ref()
                        .is_some_and(|op| op["status"] == "running")
                {
                    continue;
                }
                if kind == ServiceKind::Translation {
                    let health = Arc::make_mut(&mut state.health);
                    if !health.is_object() {
                        *health = json!({});
                    }
                    health["translationOnline"] = json!(healthy);
                }
                let entry = &mut state.managed[kind as usize];
                if !entry.desired || !entry.owned {
                    false
                } else if healthy {
                    entry.attempt = 0;
                    entry.next = None;
                    entry.last_error.clear();
                    false
                } else if let Some(next) = entry.next {
                    Instant::now() >= next
                } else {
                    entry.next = Some(Instant::now() + Duration::from_secs(5));
                    false
                }
            };
            if !ready {
                continue;
            }
            let Ok(op) = self.begin("watchdog", &["正在恢复已启动服务", "正在验证服务状态"])
            else {
                return;
            };
            let result = self.service_action(kind, true, &op).await;
            {
                let mut state = self.state.lock().unwrap();
                if self.shutdown.is_cancelled()
                    || state
                        .operation
                        .as_ref()
                        .is_none_or(|current| current["id"] != op["id"])
                {
                    return;
                }
                let entry = &mut state.managed[kind as usize];
                entry.last_restart = now();
                if let Err(error) = &result {
                    entry.attempt = entry.attempt.saturating_add(1);
                    entry.last_error = error.message.clone();
                    entry.next = Some(
                        Instant::now()
                            + Duration::from_secs(
                                (5u64.saturating_mul(1 << entry.attempt.min(4))).min(30),
                            ),
                    );
                } else {
                    entry.attempt = 0;
                    entry.next = None;
                    entry.last_error.clear();
                }
            }
            self.finish(&op, result);
        }
    }
    pub(super) fn watchdog_status(&self) -> Value {
        let state = self.state.lock().unwrap();
        let mut services = json!({"webui": {
            "healthy": false, "managed": false, "restarting": false,
            "attempt": 0, "lastError": "", "lastRestartAt": 0
        }});
        for (kind, name, online) in [
            (ServiceKind::Comfy, "comfy", "comfyOnline"),
            (ServiceKind::Voice, "tts", "ttsOnline"),
            (ServiceKind::Translation, "translation", "translationOnline"),
        ] {
            let m = &state.managed[kind as usize];
            let healthy = state.health[online] == true;
            services[name] = json!({"healthy":healthy,"managed":m.desired&&m.owned,"restarting":m.next.is_some(),"attempt":m.attempt,"lastError":self.redact(&m.last_error),"lastRestartAt":m.last_restart});
        }
        json!({"running":!self.shutdown.is_cancelled(),"services":services})
    }
}

pub(super) mod hardware {
    use serde_json::{Value, json};
    #[cfg(windows)]
    use std::time::Duration;

    pub(in super::super) async fn local_hardware() -> Value {
        #[cfg(windows)]
        {
            let mut command = tokio::process::Command::new("nvidia-smi.exe");
            command
                .args([
                    "--query-gpu=name,memory.total,memory.free,driver_version,compute_cap",
                    "--format=csv,noheader,nounits",
                ])
                .creation_flags(0x08000000)
                .kill_on_drop(true);
            let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await;
            let devices = output
                .ok()
                .and_then(Result::ok)
                .filter(|o| o.status.success())
                .map(|o| parse_nvidia(&String::from_utf8_lossy(&o.stdout)))
                .unwrap_or_default();
            let other_devices = if devices.is_empty() {
                display_adapters().await
            } else {
                Vec::new()
            };
            let mut value = json!({"ramBytes":system_ram().map(|(total, _)| total),"devices":null,"otherDevices":null,"windowsBuild":windows_build()});
            value["devices"] = Value::Array(devices);
            value["otherDevices"] = Value::Array(other_devices);
            value
        }
        #[cfg(not(windows))]
        {
            json!({"ramBytes":null,"devices":[]})
        }
    }

    #[cfg(windows)]
    async fn display_adapters() -> Vec<Value> {
        use std::process::Stdio;
        use tokio::io::AsyncReadExt;
        let mut command = tokio::process::Command::new("powershell.exe");
        command.args(["-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $huiyuAdapters=@(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI*' } | Select-Object Name,DriverVersion); ConvertTo-Json -InputObject $huiyuAdapters -Compress"])
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
            .creation_flags(0x08000000).kill_on_drop(true);
        let query = async {
            let mut child = command.spawn().ok()?;
            let mut bytes = Vec::new();
            child
                .stdout
                .take()?
                .take(65537)
                .read_to_end(&mut bytes)
                .await
                .ok()?;
            if bytes.len() > 65536 || !child.wait().await.ok()?.success() {
                return None;
            }
            let value: Value = serde_json::from_slice(&bytes).ok()?;
            Some(
                value
                    .as_array()?
                    .iter()
                    .filter_map(|device| {
                        let name = device["Name"].as_str()?.trim();
                        if name.is_empty() {
                            return None;
                        }
                        Some(json!({"name":name,"driverVersion":device["DriverVersion"].as_str()}))
                    })
                    .collect::<Vec<_>>(),
            )
        };
        tokio::time::timeout(Duration::from_secs(4), query)
            .await
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    #[cfg(windows)]
    pub(in super::super) fn windows_build() -> Option<u32> {
        #[repr(C)]
        struct Version {
            size: u32,
            major: u32,
            minor: u32,
            build: u32,
            platform: u32,
            service: [u16; 128],
        }
        #[link(name = "ntdll")]
        unsafe extern "system" {
            fn RtlGetVersion(version: *mut Version) -> i32;
        }
        let mut version = Version {
            size: std::mem::size_of::<Version>() as u32,
            major: 0,
            minor: 0,
            build: 0,
            platform: 0,
            service: [0; 128],
        };
        (unsafe { RtlGetVersion(&mut version) } == 0).then_some(version.build)
    }

    #[cfg(windows)]
    fn parse_nvidia(text: &str) -> Vec<Value> {
        text.lines().filter_map(|line| {
            let mut values = line.split(',').map(str::trim);
            let (name, total, free, driver, compute) = (
                values.next()?, values.next()?, values.next()?, values.next()?, values.next()?,
            );
            if values.next().is_some() { return None; }
            let mib = |value: &str| value.parse::<u64>().ok().and_then(|n| n.checked_mul(1024 * 1024));
            Some(json!({"name":name,"type":"cuda","vramBytes":mib(total),"freeVramBytes":mib(free),"driverVersion":driver,"computeCapability":compute}))
        }).collect()
    }

    #[cfg(windows)]
    pub(in super::super) fn system_ram() -> Option<(u64, u64)> {
        #[repr(C)]
        struct MemoryStatus {
            length: u32,
            load: u32,
            total: u64,
            available: u64,
            page_total: u64,
            page_available: u64,
            virtual_total: u64,
            virtual_available: u64,
            extended: u64,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
        }
        let mut status = MemoryStatus {
            length: std::mem::size_of::<MemoryStatus>() as u32,
            load: 0,
            total: 0,
            available: 0,
            page_total: 0,
            page_available: 0,
            virtual_total: 0,
            virtual_available: 0,
            extended: 0,
        };
        (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some((status.total, status.available))
    }
}

pub(super) mod inference_discovery {
    use super::super::*;
    use crate::generation::native::Settings;
    use serde::Deserialize;

    const SAVED_FIELDS: [&str; 8] = [
        "python",
        "adapterPython",
        "worker",
        "modelsRoot",
        "lorasRoot",
        "acceleration",
        "memoryPolicy",
        "adapterMemoryPolicy",
    ];

    impl ControlService {
        pub(in super::super) async fn inference_discovery(
            self: &Arc<Self>,
            python_path: Option<std::path::PathBuf>,
            configured: Settings,
            extension: crate::python_extension::Inspection,
        ) -> Result<Value> {
            let service = self.clone();
            // Use the same configured settings and extension as the status diagnostics.
            tokio::task::spawn_blocking(move || {
                let config = &service.config;
                let active = service.active_inference()?;
                let explicit = {
                    let saved = service.saved.read().unwrap();
                    let workspace_matches = saved["inferenceWorkspacePath"]
                        .as_str()
                        .is_none_or(|path| std::path::Path::new(path) == config.ai_workspace_root);
                    saved
                        .get("inference")
                        .filter(|_| workspace_matches)
                        .map(|value| {
                            SAVED_FIELDS
                                .into_iter()
                                .filter(|key| value.get(*key).is_some())
                                .collect::<Vec<_>>()
                        })
                };
                let (mut suggested, receipt) =
                    Settings::discovered_with_extension(&config.ai_workspace_root, Some(&extension));
                suggested.engine = "native".into();
                let mut target = serde_json::to_value(&suggested)?;
                target["videoEngine"] = json!(configured.video_engine());
                let saved = serde_json::to_value(&configured)?;
                for key in ["remoteUrl", "remoteKey", "remoteServe", "remotePort"] {
                    target[key] = saved[key].clone();
                }
                // Reusing local files also switches away from a remote client; a
                // server flag is valid only when the selected engine is local.
                // Existing settings and environment overrides have precedence. A
                // discovery refresh must not replace paths deliberately selected by a user.
                for key in SAVED_FIELDS {
                    if explicit
                        .as_ref()
                        .is_some_and(|fields| fields.contains(&key))
                    {
                        target[key] = saved[key].clone();
                    }
                }
                let current = serde_json::to_value(&active)?;
                for key in &active.environment_overrides {
                    target[key] = current[key].clone();
                }
                let selected = Settings::deserialize(&target)?;
                selected.validate()?;
                let adapter_count =
                    crate::generation::native::adapters::Status::new(&selected).image_count();
                let model_count = selected.anima_model_count() + adapter_count;
                let lora_count = selected.lora_count();
                let mut missing = Vec::new();
                let receipt = receipt.filter(|_| selected.python == suggested.python);
                let explicit_python = explicit
                    .as_ref()
                    .is_some_and(|fields| fields.contains(&"python"))
                    || active
                        .environment_overrides
                        .iter()
                        .any(|key| key == "python");
                if adapter_count == 0
                    && (!selected.python.is_file() || (receipt.is_none() && !explicit_python))
                {
                    missing.push("兼容的本机 Python 运行库");
                }
                if !selected.worker.is_file() {
                    missing.push("随绘遇安装的推理 Worker");
                }
                if model_count == 0 {
                    missing.push("完整的原生图像模型目录");
                }
                if selected.engine != "native" {
                    missing.push("启动环境固定了其他绘图引擎");
                }
                use crate::generation::native::local_python;
                let mut candidates = local_python::discover(&config.ai_workspace_root);
                if let Some(path) = python_path
                    && !candidates.iter().any(|candidate| candidate.python == path)
                    && let Some(candidate) = local_python::inspect(&path)
                {
                    candidates.insert(0, candidate);
                }
                let mut value = json!({"suggested":null,"canAdopt":missing.is_empty(),
                    "modelCount":model_count,"loraCount":lora_count,"missing":missing,
                    "runtimeReceipt":receipt,"preservesSavedSettings":explicit.is_some(),
                    "pythonCandidates":candidates,
                    "scope":"local-files-only"});
                value["suggested"] = target;
                Ok(value)
            })
            .await
            .map_err(|_| ApiError::new(503, "INFERENCE_DISCOVERY_FAILED", "本机推理资源读取未完成"))?
        }
    }
}
