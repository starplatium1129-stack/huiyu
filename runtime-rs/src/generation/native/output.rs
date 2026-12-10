use super::*;
use std::path::Path;

pub(super) fn progress(event: &Value) -> Result<(u64, u64, Option<String>)> {
    let step = event["step"].as_u64().ok_or_else(protocol_error)?;
    let total = event["total"].as_u64()
        .filter(|total| *total > 0 && step <= *total)
        .ok_or_else(protocol_error)?;
    let Some(sampling) = event.get("sampling") else {
        return Ok((step, total, None));
    };
    let passes = sampling["passes"].as_u64().filter(|n| (1..=2).contains(n)).ok_or_else(protocol_error)?;
    let pass = sampling["pass"].as_u64().filter(|n| (1..=passes).contains(n)).ok_or_else(protocol_error)?;
    let count = sampling["total"].as_u64().filter(|n| *n > 0 && *n <= total).ok_or_else(protocol_error)?;
    let done = sampling["step"].as_u64().filter(|n| *n <= count && *n <= step).ok_or_else(protocol_error)?;
    let text = if passes == 1 {
        format!("采样 {done}/{count} 步")
    } else {
        format!("第 {pass}/{passes} 轮 · {done}/{count} 步")
    };
    Ok((step, total, Some(text)))
}

pub(super) fn anima_request(
    job: &Job,
    plan: &Plan,
    output: &Path,
    image: Option<PathBuf>,
    mask: Option<PathBuf>,
    sketch: Option<PathBuf>,
) -> Value {
    use sha2::{Digest, Sha256};
    // Worker IDs are opaque to older workers. Only the authenticated host can
    // bind a resident image cache to an owner, without sending a credential.
    let worker_id = format!("anima1.{}.{}", hex::encode(Sha256::digest(job.owner.as_bytes())), job.id);
    let mut input = json!({"negativePrompt":plan.input["negative"]});
    for key in [
        "prompt",
        "width",
        "height",
        "steps",
        "cfg",
        "seed",
        "family",
        "sampler",
        "scheduler",
        "teaCache",
        "hiresFix",
        "hiresScale",
        "hiresDenoise",
        "hiresSteps",
        "hiresCfg",
        "hiresUpscaler",
        "superResModel",
        "hiresSampler",
        "hiresScheduler",
        "rcasStrength",
    ] {
        input[key] = plan.input[key].clone();
    }
    for key in ["hiresOnly", "sketchControl", "regions"] {
        if let Some(value) = plan.input.get(key) {
            input[key] = value.clone();
        }
    }
    input["teaCacheAuto"] = json!(plan.input["teaCacheAuto"] == true);
    if let Some(threshold) = plan.input.get("teaCacheThresh") {
        input["teaCacheThresh"] = threshold.clone();
    }
    if image.is_some() {
        input["denoisingStrength"] = plan.input["denoisingStrength"].clone();
    }
    if plan.mask_model_dir.is_some() {
        for key in ["maskPrompt", "maskThreshold", "growMaskBy"] {
            input[key] = plan.input[key].clone();
        }
    }
    if mask.is_some() {
        input["growMaskBy"] = plan.input["growMaskBy"].clone();
    }
    let mut request = json!({"id":worker_id,"op":"generate","modelDir":plan.model_dir,"maskModelDir":plan.mask_model_dir,"upscaleModelPath":plan.upscale_model_path,"outputPath":output,"input":null,"inputImagePath":image,"maskImagePath":mask,"loras":plan.loras});
    request["input"] = input;
    if let Some(path) = sketch {
        request["sketchImagePath"] = json!(path);
    }
    if let Some(path) = &plan.sketch_model_path {
        request["sketchModelPath"] = json!(path);
    }
    request
}

pub(super) fn manga_request(
    plan: &Plan,
    output: &Path,
    image: Option<PathBuf>,
    pen: Option<PathBuf>,
) -> Value {
    let input = [
        "operation",
        "levels",
        "finish",
        "panel",
        "rewrite",
        "autoLines",
        "penLinesPolarity",
        "penLinesFit",
    ]
    .iter()
    .filter_map(|key| plan.input.get(*key).map(|v| ((*key).to_owned(), v.clone())))
    .collect::<serde_json::Map<_, _>>();
    json!({"outputPath":output,"input":input,"inputImagePath":image,"penLinesPath":pen,
        "lineartOutputPath":if manga::has_lines(&plan.input){json!(manga::lineart_path(output, &plan.input))}else{Value::Null}})
}
// Called only after full PNG decoder admission. Dimensions describe the actual
// cropped/framed result, not the upload or an assumed diffusion canvas.
pub(super) async fn png_dimensions(path: &Path) -> Result<(u32, u32)> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || -> Result<_> {
        use std::io::Read;
        let mut header = [0; 24];
        std::fs::File::open(path)?.read_exact(&mut header)?;
        Ok((
            u32::from_be_bytes(header[16..20].try_into().unwrap()),
            u32::from_be_bytes(header[20..24].try_into().unwrap()),
        ))
    })
    .await
    .map_err(|error| ApiError::from(std::io::Error::other(error)))?
}

pub(super) fn adapter_request(
    job: &Job,
    plan: &Plan,
    output: &Path,
    image: Option<PathBuf>,
    mask: Option<PathBuf>,
) -> Value {
    let mut input = json!({});
    if plan.input["mediaKind"] != "video" {
        input["negativePrompt"] = plan.input["negative"].clone();
    } else if let Some(negative) = plan.input["negative"].as_str().filter(|text| !text.is_empty()) {
        input["negativePrompt"] = json!(negative);
    }
    if plan.input["mossUpscaleScale"].is_number() {
        input["mossUpscaleScale"] = plan.input["mossUpscaleScale"].clone();
    } else if plan.input["family"] == "moss-image" {
        input["mossSampler"] = json!(plan.input["mossSampler"].as_str().unwrap_or("euler"));
        input["mossAcceleration"] = plan.input["mossAcceleration"].clone();
        input["mossSpectrumFlexWindow"] =
            json!(plan.input["mossSpectrumFlexWindow"].as_f64().unwrap_or(0.0));
        input["mossTextPrecision"] =
            json!(plan.input["mossTextPrecision"].as_str().unwrap_or("bf16"));
        input["mossCompile"] = json!(plan.input["mossCompile"] == true);
        input["mossWeightPrecision"] =
            json!(plan.input["mossWeightPrecision"].as_str().unwrap_or("auto"));
    }
    for key in [
        "modelId", "prompt", "width", "height", "steps", "cfg", "seed",
    ] {
        input[key] = plan.input[key].clone();
    }
    if plan.sd_cpp && plan.input["family"] == "anima" {
        for key in ["sampler", "scheduler", "denoisingStrength", "hiresFix", "hiresOnly", "hiresScale", "hiresDenoise", "hiresUpscaler", "hiresSteps", "hiresCfg",
            "maskPrompt", "maskThreshold", "growMaskBy", "teaCache", "teaCacheThresh"] {
            if let Some(value) = plan.input.get(key) {
                input[key] = value.clone();
            }
        }
    }
    if plan.input["mediaKind"] == "video" {
        if matches!(plan.input["modelId"].as_str(), Some("minimax-h3" | "minimax-h3-ref2va")) {
            input["nativeModelFormat"] = json!(plan.input["nativeModelFormat"].as_str().unwrap_or("diffusers"));
            if let Some(decoder) = plan.input.get("h3Decoder") {
                input["h3Decoder"] = decoder.clone();
            }
            if let Some(shift) = plan.input.get("h3VideoShift") {
                input["h3VideoShift"] = shift.clone();
            }
        }
        input["frames"] = plan.input["frames"].clone();
        if let Some(frames) = plan.input.get("audioFrames") {
            input["audioFrames"] = frames.clone();
        }
        input["fps"] = plan.input["fps"].clone();
        input["videoAttention"] = json!(plan.input["videoAttention"].as_str().unwrap_or("auto"));
    }
    if let Some(trigger) = plan.input["styleLoraTrigger"].as_str() {
        input["prompt"] = json!(format!(
            "{}, {}",
            plan.input["prompt"].as_str().unwrap_or(""),
            trigger
        ));
    }
    let mut request = json!({"id":job.id,"op":"generate","modelDir":plan.model_dir,"outputPath":output,"input":null,"inputImagePath":image});
    if let Some(mask) = mask {
        request["maskImagePath"] = json!(mask);
    }
    if let Some(root) = &plan.mask_model_dir {
        request["maskModelDir"] = json!(root);
    }
    if let Some(path) = &plan.upscale_model_path {
        request["upscaleModelPath"] = json!(path);
    }
    if !plan.loras.is_empty() {
        request["loras"] = json!(plan.loras);
    }
    request["input"] = input;
    request
}
pub(super) const MAX_PNG_BYTES: usize = 32 * 1024 * 1024;

pub(super) async fn validate(path: &Path, video: bool, cancel: &CancellationToken) -> Result<()> {
    if video {
        // Match the existing video boundary: bounded MP4 container, not an
        // assertion of visual/audio quality or real model correctness.
        let mut file = tokio::fs::File::open(path).await?;
        let mut header = [0; 12];
        file.read_exact(&mut header).await?;
        if &header[4..8] != b"ftyp" {
            return Err(protocol_error());
        }
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "视频保存已取消"));
        }
        Ok(())
    } else {
        crate::image_decode::validate_png_file(path.to_owned(), cancel).await
    }
}

pub(super) fn stage_text(event: &Value) -> Result<String> {
    let label = match event["stage"].as_str() {
        Some("dependencies") => "准备推理环境",
        Some("fingerprint") => "核验模型文件",
        Some("preparing_image") => "处理输入图像",
        Some("loading") => "加载模型",
        Some("compiling") => "编译 MOSS 推理内核（首次较慢）",
        Some("uploading") => "传输模型到显卡",
        Some("adapters") => "应用 LoRA",
        Some("encoding") => "编码提示词",
        Some("sampling") => "采样",
        Some("decoding") => {
            if event.get("component").and_then(Value::as_str).is_none() {
                return Ok("正在解码成片…".to_owned());
            }
            "正在解码成片"
        }
        Some("upscaling") => "放大图像",
        Some("saving") => "保存生成内容",
        Some("manga_rewrite") => "Qwen 漫画重绘",
        Some("manga_line_loading") => "加载自动线稿模型",
        Some("manga_line_extract") => "自动提取漫画线稿",
        Some("manga_line_saving") => "保存独立线稿",
        Some("manga_levels") => "漫画灰度与色阶",
        Some("manga_lines") => "分离漫画线条",
        Some("manga_values") => "整理漫画明暗",
        Some("manga_tones") => "规划漫画色块",
        Some("manga_screen") => "绘制漫画网点",
        Some("manga_panel") => "漫画裁框与纸张",
        _ => return Err(protocol_error()),
    };
    let component = match event.get("component").and_then(Value::as_str) {
        None => "",
        Some("text_encoder") => " · 文本编码器",
        Some("image_encoder") => " · 图像编码器",
        Some("text_encoder_2") => " · 第二文本编码器",
        Some("text_conditioner") => " · 文本条件模型",
        Some("transformer") => " · 扩散模型",
        Some("transformer_ref") => " · 参考图扩散模型",
        Some("vae") => " · VAE",
        Some("dwd") => " · DWD 像素头",
        Some("audio_vae") => " · 音频 VAE",
        Some("processor") => " · 多模态处理器",
        Some("tokenizer" | "t5_tokenizer") => " · 分词器",
        Some("scheduler") => " · 调度器",
        Some("audio_scheduler") => " · 音频调度器",
        Some(_) => return Err(protocol_error()),
    };
    Ok(format!("独立推理{label}{component}"))
}

pub(super) mod input {
    use super::super::*;
    use crate::file_identity;
    use sha2::{Digest, Sha256};
    use std::{
        fs::File,
        io::{Read, Write},
        path::Path,
        sync::LazyLock,
    };
    use tokio::sync::{OwnedSemaphorePermit, Semaphore};

    static IO: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(2)));
    async fn worker(cancel: &CancellationToken) -> Result<OwnedSemaphorePermit> {
        tokio::select! { biased;
            _ = cancel.cancelled() => Err(cancelled()),
            permit = IO.clone().acquire_owned() => permit.map_err(|_| cancelled()),
        }
    }

    fn read_and_hash(
        source: impl Read,
        expected: u64,
        cancel: &CancellationToken,
    ) -> Result<(Vec<u8>, String)> {
        let mut source = source.take(expected + 1);
        let mut bytes = Vec::with_capacity(expected as usize + 1);
        let mut hash = Sha256::new();
        loop {
            if cancel.is_cancelled() {
                return Err(cancelled());
            }
            let start = bytes.len();
            // Append to the final buffer and hash the bytes while hot. Leave
            // cancellation points between reads, not only after the file.
            if source.by_ref().take(256 * 1024).read_to_end(&mut bytes)? == 0 {
                break;
            }
            hash.update(&bytes[start..]);
        }
        Ok((bytes, hex::encode(hash.finalize())))
    }

    #[derive(Clone)]
    pub(crate) struct InputFile {
        file: Arc<tempfile::NamedTempFile>,
        identity: file_identity::Identity,
        version: file_identity::Version,
        pub bytes: u64,
        pub hash: String,
    }
    impl InputFile {
        pub async fn capture(
            root: PathBuf,
            bytes: Arc<Vec<u8>>,
            cancel: &CancellationToken,
        ) -> Result<Self> {
            let permit = worker(cancel).await?;
            let cancel = cancel.child_token();
            let _guard = cancel.clone().drop_guard();
            let wait_cancel = cancel.clone();
            let work = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                std::fs::create_dir_all(&root)?;
                let mut file = tempfile::Builder::new()
                    .prefix("image-input-")
                    .tempfile_in(root)?;
                let mut hash = Sha256::new();
                for chunk in bytes.chunks(256 * 1024) {
                    if cancel.is_cancelled() {
                        return Err(cancelled());
                    }
                    file.write_all(chunk)?;
                    hash.update(chunk);
                }
                file.flush()?;
                if cancel.is_cancelled() {
                    return Err(cancelled());
                }
                Ok(Self {
                    identity: file_identity::opened(file.as_file())?,
                    version: file_identity::Version::of(file.as_file())?,
                    file: Arc::new(file),
                    bytes: bytes.len() as u64,
                    hash: hex::encode(hash.finalize()),
                })
            });
            tokio::select! { biased;
                _ = wait_cancel.cancelled() => Err(cancelled()),
                result = work => result.map_err(|_| ApiError::new(503, "TASK_INPUT_UNAVAILABLE", "输入快照准备未完成"))?,
            }
        }
        pub async fn matches(
            &self,
            source: File,
            limit: u64,
            cancel: &CancellationToken,
        ) -> Result<bool> {
            let permit = worker(cancel).await?;
            let expected = self.clone();
            let cancel = cancel.child_token();
            let _guard = cancel.clone().drop_guard();
            let wait_cancel = cancel.clone();
            let work = tokio::task::spawn_blocking(move || {
                // Cancellation stops the caller immediately; actual I/O retains its
                // slot and snapshot until this worker has really finished.
                let _permit = permit;
                let mut source = source.take(limit + 1);
                let mut buffer = [0; 256 * 1024];
                let mut length = 0u64;
                let mut hash = Sha256::new();
                loop {
                    if cancel.is_cancelled() {
                        return Err(cancelled());
                    }
                    let count = source.read(&mut buffer)?;
                    if count == 0 {
                        break;
                    }
                    hash.update(&buffer[..count]);
                    length += count as u64;
                }
                if length == 0 || length > limit {
                    return Err(ApiError::new(
                        400,
                        "TASK_INPUT_INVALID",
                        "输入图像超过 16 MiB",
                    ));
                }
                if cancel.is_cancelled() {
                    return Err(cancelled());
                }
                Ok(length == expected.bytes && hex::encode(hash.finalize()) == expected.hash)
            });
            tokio::select! { biased;
                _ = wait_cancel.cancelled() => Err(cancelled()),
                result = work => result.map_err(|_| ApiError::new(503, "TASK_INPUT_UNAVAILABLE", "输入图像校验未完成"))?,
            }
        }
        pub async fn read_verified(&self, cancel: &CancellationToken) -> Result<Vec<u8>> {
            let permit = worker(cancel).await?;
            let snapshot = self.clone();
            let scope = cancel.child_token();
            let _guard = scope.clone().drop_guard();
            let work = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                // Read from the handle whose identity was checked instead of
                // opening the same path again after validation.
                let (bytes, hash) = read_and_hash(snapshot.open_checked()?, snapshot.bytes, &scope)?;
                if bytes.len() as u64 != snapshot.bytes || hash != snapshot.hash {
                    return Err(ApiError::new(409, "TASK_INPUT_CHANGED", "输入快照发生变化"));
                }
                Ok(bytes)
            });
            tokio::select! { biased;
                _ = cancel.cancelled() => Err(cancelled()),
                result = work => result.map_err(|_| ApiError::new(503, "TASK_INPUT_UNAVAILABLE", "输入快照读取未完成"))?,
            }
        }
        pub fn path(&self) -> &Path {
            self.file.path()
        }
        pub fn check(&self) -> Result<()> {
            self.open_checked().map(|_| ())
        }
        fn open_checked(&self) -> Result<File> {
            let current = File::open(self.path())?;
            if file_identity::opened(&current)? != self.identity
                || file_identity::Version::of(&current)? != self.version
                || file_identity::Version::of(self.file.as_file())? != self.version
            {
                return Err(ApiError::new(
                    409,
                    "TASK_INPUT_CHANGED",
                    "已接受的输入快照发生变化",
                ));
            }
            Ok(current)
        }
    }

    // The process entry owns these files until ready or confirmed retirement, even
    // if the request future or its Plan is dropped while Python is still reading.
    pub(in super::super) struct RunFiles {
        pub _output: Arc<tempfile::TempDir>,
        pub _inputs: Vec<InputFile>,
    }
    impl RunFiles {
        pub(in super::super) fn open_input(&self, path: &Path) -> Result<File> {
            self._inputs.iter().find(|input| input.path() == path)
                .ok_or_else(|| ApiError::invalid("缺少已接受的输入快照"))?
                .open_checked()
        }
    }
    fn cancelled() -> ApiError {
        ApiError::new(499, "CANCELLED", "输入快照准备已取消")
    }
}
