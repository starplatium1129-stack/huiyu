//! Windows Anima transport for the pinned sd.cpp C API. A single owner sends
//! one pass at a time. The existing process tree, leases and memory policy
//! stay in the gateway, while CUDA and the model context live in its child.
mod ffi;
mod mapping;
mod pipeline;

use super::super::protocol_error;
use super::{
    Job,
    server::{ServerIdentity, WeightPlacement},
    set_progress, set_stage,
};
use crate::error::{ApiError, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use image::{GrayImage, RgbImage};
use mapping::Mapping;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;

pub(super) use pipeline::{execute, execute_single_ref};
const MAX_CONTROL: usize = 4 * 1024 * 1024;
const MAX_PREVIEW: usize = 512 * 1024;
const MAX_REF_IMAGES: usize = 8;
const PREFIX: &str = r"\\.\pipe\huiyu-anima-";

fn closed() -> ApiError {
    ApiError::new(499, "ABORT_ERR", "独立推理已取消")
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid sd.cpp worker frame")
}

#[derive(Serialize, Deserialize)]
pub(super) struct Launch {
    dir: PathBuf,
    backend: String,
    context: Value,
    loras: BTreeMap<String, PathBuf>,
}

impl Launch {
    pub fn new(
        identity: &ServerIdentity,
        dir: &Path,
        components: &BTreeMap<String, (PathBuf, String)>,
        packed: bool,
        model_args: Option<&str>,
        lora_dir: Option<&Path>,
    ) -> Result<Self> {
        let backend_arg = if identity.text_encoder_cpu {
            format!("{},te=cpu", identity.backend)
        } else {
            identity.backend.clone()
        };
        let mut context = json!({
            "backend": backend_arg, "rng_type":"cpu", "flash_attn_mode":"on", "enable_mmap":true,
        });
        for (flag, key) in [
            ("diffusion-model", "diffusion_model_path"),
            ("llm", "llm_path"),
            ("vae", "vae_path"),
        ] {
            let path = &components.get(flag).ok_or_else(protocol_error)?.0;
            context[key] = json!(crate::file_paths::absolute(path)?);
        }
        for (flag, key) in [
            ("tokenizer", "tokenizer"),
            ("llm-vision", "llm_vision_path"),
            ("llm_vision", "llm_vision_path"),
        ] {
            if let Some((path, _)) = components.get(flag) {
                context[key] = json!(crate::file_paths::absolute(path)?);
            }
        }
        if identity.placement.resident() {
            context["eager_load"] = json!(true);
        } else if identity.placement == WeightPlacement::MossStaged {
            // Reclaim the text encoder when the DiT needs its memory while keeping
            // mmap streaming without forced disk-only offload.
            context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
        } else {
            context["params_backend"] = json!("disk");
            context["disable_prefetch"] = json!(true);
            context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
        }
        if identity.int8_fused {
            if !packed && lora_dir.is_none() {
                context["wtype"] = json!("q8_0");
            }
            context["linear_type"] = json!("dit=i8");
        }
        if identity.placement != WeightPlacement::Disk || identity.int8_fused {
            context["conditioning_cache_size"] = json!(4);
        }
        if identity.backend.starts_with("cuda")
            && super::server::should_use_sage_attn(&identity.model_id)
        {
            context["sage_attn"] = json!(true);
        }
        if let Some(args) = model_args {
            context["model_args"] = json!(args);
        }
        let mut loras = BTreeMap::new();
        for entry in &identity.anima_loras {
            let name = entry
                .path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(protocol_error)?;
            let staged = lora_dir.ok_or_else(protocol_error)?.join(name);
            loras.insert(name.to_owned(), crate::file_paths::absolute(&staged)?);
        }
        Ok(Self {
            dir: crate::file_paths::absolute(dir)?,
            backend: identity.backend.clone(),
            context,
            loras,
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Frame {
    id: Uuid,
    output: [u32; 2],
    input: Option<[u32; 2]>,
    mask: bool,
    #[serde(default)]
    ref_images: Vec<[u32; 2]>,
}

fn pixels([w, h]: [u32; 2]) -> io::Result<usize> {
    if !(2..=16384).contains(&w) || !(2..=16384).contains(&h) || w * h > 64 * 1024 * 1024 {
        return Err(invalid());
    }
    Ok((w * h) as usize)
}

impl Frame {
    fn capacity(&self) -> io::Result<usize> {
        let out = pixels(self.output)? * 3;
        if self.mask && self.input != Some(self.output) {
            return Err(invalid());
        }
        if !self.ref_images.is_empty() && (self.input.is_some() || self.mask || self.ref_images.len() > MAX_REF_IMAGES) {
            return Err(invalid());
        }
        let input_bytes = if !self.ref_images.is_empty() {
            let mut total = 0usize;
            for &dims in &self.ref_images {
                total = total
                    .checked_add(pixels(dims)? * 3)
                    .ok_or_else(invalid)?;
            }
            total
        } else {
            self.input.map(pixels).transpose()?.unwrap_or(0) * if self.mask { 4 } else { 3 }
        };
        Ok(out.max(input_bytes))
    }
}

#[derive(Serialize, Deserialize)]
struct Request {
    frame: Frame,
    payload: Value,
}

#[derive(Serialize, Deserialize)]
enum Event {
    Ready,
    Progress {
        step: u64,
        total: u64,
        preview: usize,
    },
    Decoding,
    Complete {
        recipe: String,
    },
    Cancelled,
    Failure(String),
}

fn encode(value: &impl Serialize) -> io::Result<Vec<u8>> {
    let body = serde_json::to_vec(value)?;
    if body.len() > MAX_CONTROL {
        return Err(invalid());
    }
    Ok([&(body.len() as u32).to_le_bytes()[..], &body].concat())
}

fn body(len: u32) -> io::Result<Vec<u8>> {
    if len == 0 || len as usize > MAX_CONTROL {
        return Err(invalid());
    }
    Ok(vec![0; len as usize])
}

fn receive<T: DeserializeOwned>(pipe: &mut File) -> io::Result<T> {
    let mut header = [0; 4];
    pipe.read_exact(&mut header)?;
    let mut bytes = body(u32::from_le_bytes(header))?;
    pipe.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn event(pipe: &mut NamedPipeServer) -> io::Result<Event> {
    let mut bytes = body(pipe.read_u32_le().await?)?;
    pipe.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub(super) struct Client {
    pipe: NamedPipeServer,
    pub clean_cancel: bool,
}

pub(super) struct Output {
    pub image: RgbImage,
    pub recipe: String,
}

impl Client {
    pub fn create(command: &mut tokio::process::Command) -> io::Result<Self> {
        let id = Uuid::new_v4().simple().to_string();
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create(format!("{PREFIX}{id}"))?;
        *command = tokio::process::Command::new(std::env::current_exe()?);
        command
            .arg("--anima-worker")
            .arg(id)
            .env_remove("GGML_BACKEND_PATH");
        Ok(Self {
            pipe,
            clean_cancel: false,
        })
    }

    pub async fn connect(&mut self, pid: u32, launch: Launch) -> io::Result<()> {
        self.pipe.connect().await?;
        let mut peer = 0;
        // SAFETY: pipe stays open and peer is a writable DWORD. No paths or
        // requests are sent until the kernel confirms the child's identity.
        if unsafe { GetNamedPipeClientProcessId(self.pipe.as_raw_handle(), &mut peer) } == 0
            || pid == 0
            || peer != pid
        {
            return Err(invalid());
        }
        self.pipe.write_all(&encode(&launch)?).await?;
        match event(&mut self.pipe).await? {
            Event::Ready => Ok(()),
            Event::Failure(detail) => Err(io::Error::other(detail)),
            _ => Err(invalid()),
        }
    }

    pub async fn generate(
        &mut self,
        job: Option<&Arc<Job>>,
        payload: &Value,
        input: Option<&RgbImage>,
        ref_images: &[RgbImage],
        mask: Option<&GrayImage>,
        cancel: &CancellationToken,
    ) -> Result<Output> {
        self.clean_cancel = false;
        if cancel.is_cancelled() {
            return Err(closed());
        }
        if !ref_images.is_empty() && (input.is_some() || mask.is_some() || ref_images.len() > MAX_REF_IMAGES) {
            return Err(protocol_error());
        }
        let side = |key: &str| {
            payload[key]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(protocol_error)
        };
        let frame = Frame {
            id: Uuid::new_v4(),
            output: [side("width")?, side("height")?],
            input: input.map(|i| i.dimensions().into()),
            mask: mask.is_some(),
            ref_images: ref_images.iter().map(|i| i.dimensions().into()).collect(),
        };
        if mask.is_some_and(|m| Some(m.dimensions().into()) != frame.input) {
            return Err(protocol_error());
        }
        let [width, height] = frame.output;
        let mut map = Mapping::map(&frame, true)?;
        if !ref_images.is_empty() {
            let mut offset = 0usize;
            for image in ref_images {
                let raw = image.as_raw();
                map.write(offset, raw)?;
                offset += raw.len();
            }
        } else {
            if let Some(image) = input {
                map.write(0, image.as_raw())?;
            }
            if let Some(mask) = mask {
                map.write(pixels(frame.output)? * 3, mask.as_raw())?;
            }
        }
        let request = encode(&Request {
            frame,
            payload: payload.clone(),
        })?;
        let pipe = &mut self.pipe;
        let work = async {
            pipe.write_all(&request).await?;
            loop {
                match event(pipe).await? {
                    Event::Progress {
                        step,
                        total,
                        preview,
                    } if preview <= MAX_PREVIEW => {
                        let mut jpeg = vec![0; preview];
                        pipe.read_exact(&mut jpeg).await?;
                        if let Some(job) = job {
                            let url = (!jpeg.is_empty())
                                .then(|| format!("data:image/jpeg;base64,{}", B64.encode(&jpeg)));
                            set_progress(job, step, total, url).await;
                        }
                    }
                    Event::Decoding => {
                        if let Some(job) = job {
                            set_stage(job, "decoding").await;
                        }
                    }
                    Event::Complete { recipe } => return Ok(Some(recipe)),
                    Event::Cancelled => return Ok(None),
                    Event::Failure(detail) => return Err(io::Error::other(detail)),
                    _ => return Err(invalid()),
                }
            }
        };
        tokio::pin!(work);
        let recipe = tokio::select! {
            biased;
            _=cancel.cancelled() => {
                map.stop();
                // Keep draining the same framed read. A late response may never
                // be consumed as the next pass's first message.
                self.clean_cancel = matches!(tokio::time::timeout(Duration::from_millis(350),work).await, Ok(Ok(_)));
                return Err(closed());
            }
            result = &mut work => result.map_err(|err| ApiError::new(502,"NATIVE_WORKER_FAILED",format!("原生推理进程异常退出或返回错误（{err}）")))?,
            _=tokio::time::sleep(Duration::from_secs(40*60)) => return Err(ApiError::new(504,"NATIVE_TIMEOUT","原生推理超时")),
        }.ok_or_else(closed)?;
        let bytes = map.read(0, pixels([width, height])? * 3)?.to_vec();
        Ok(Output {
            image: RgbImage::from_raw(width, height, bytes).ok_or_else(protocol_error)?,
            recipe,
        })
    }
}

pub(crate) fn child(id: &str) -> io::Result<()> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    // The worker does not grant the pipe server an impersonation token.
    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(0x0001_0000)
        .open(format!("{PREFIX}{id}"))?;
    let launch: Launch = receive(&mut pipe)?;
    let mut model = match ffi::Model::open(launch) {
        Ok(model) => model,
        Err(e) => {
            pipe.write_all(&encode(&Event::Failure(e.to_string()))?)?;
            return Err(e);
        }
    };
    pipe.write_all(&encode(&Event::Ready)?)?;
    loop {
        let request: Request = receive(&mut pipe)?;
        let response = match model.generate(&mut pipe, request) {
            Ok(event) => event,
            Err(e) => {
                pipe.write_all(&encode(&Event::Failure(e.to_string()))?)?;
                return Err(e);
            }
        };
        pipe.write_all(&encode(&response)?)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_drains_the_partial_reply_before_reusing_the_pipe() {
        use tokio::net::windows::named_pipe::ClientOptions;
        let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
        let mut client = Client {
            pipe: ServerOptions::new()
                .first_pipe_instance(true)
                .create(&name)
                .unwrap(),
            clean_cancel: false,
        };
        let mut peer = ClientOptions::new().open(&name).unwrap();
        client.pipe.connect().await.unwrap();
        let token = CancellationToken::new();
        let payload = json!({"width": 8, "height": 4});
        let parent = async {
            let first = client.generate(None, &payload, None, &[], None, &token).await;
            assert_eq!(first.err().unwrap().code, "ABORT_ERR");
            assert!(client.clean_cancel);
            let next = client
                .generate(None, &payload, None, &[], None, &CancellationToken::new())
                .await
                .unwrap();
            assert!(!client.clean_cancel);
            assert_eq!(next.recipe, "next");
            assert_eq!(next.image.as_raw(), &[42; 96]);
        };
        let child = async {
            for recipe in ["stale", "next"] {
                let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
                peer.read_exact(&mut bytes).await.unwrap();
                let request: Request = serde_json::from_slice(&bytes).unwrap();
                let mut map = Mapping::map(&request.frame, false).unwrap();
                let reply = encode(&Event::Complete {
                    recipe: recipe.into(),
                })
                .unwrap();
                map.write(0, &[42; 96]).unwrap();
                peer.write_all(&reply[..5]).await.unwrap();
                if recipe == "stale" {
                    tokio::task::yield_now().await;
                    token.cancel();
                    while map.cancel().load(std::sync::atomic::Ordering::Acquire) == 0 {
                        tokio::task::yield_now().await;
                    }
                }
                peer.write_all(&reply[5..]).await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(parent, child)
        })
        .await
        .unwrap();
    }

    #[test]
    fn rejects_invalid_bounds_before_allocating_or_opening_a_mapping() {
        assert!(body(u32::MAX).is_err());
        assert!(body(0).is_err());
        assert!(pixels([u32::MAX, 1]).is_err());
        let mut frame = Frame {
            id: Uuid::new_v4(),
            output: [832, 1216],
            input: None,
            mask: true,
            ref_images: Vec::new(),
        };
        assert!(frame.capacity().is_err());
        frame.input = Some([1216, 832]);
        assert!(frame.capacity().is_err());
        frame.input = Some(frame.output);
        assert_eq!(frame.capacity().unwrap(), 832 * 1216 * 4);

        let mut ref_frame = Frame {
            id: Uuid::new_v4(),
            output: [512, 512],
            input: None,
            mask: false,
            ref_images: vec![[768, 1024], [512, 512]],
        };
        assert_eq!(
            ref_frame.capacity().unwrap(),
            (768 * 1024 + 512 * 512) * 3
        );
        ref_frame.input = Some([512, 512]);
        assert!(ref_frame.capacity().is_err());
    }
}
