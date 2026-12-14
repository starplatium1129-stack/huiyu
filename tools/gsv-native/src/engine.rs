//! ONNX Runtime engine for zero-Python Japanese GPT-SoVITS v2Pro / v2ProPlus.
//!
//! Supports:
//! - Static-shape FP16 T2S prefill + single-step decode on DirectML GPU with
//!   device-resident KV cache via ping-pong ORT IoBinding (zero host-device KV copies).
//! - Lazy load & immediate drop of reference-only encoders (CNHuBERT, ERes2Net, ref_ge)
//!   once `(prompt_semantic, ge)` is cached, minimizing resident VRAM.
//! - Cooperative cancellation via `AtomicBool` (checked every T2S step and sentence).
//! - Explicit `reclaim()` to release all GPU/ORT sessions while keeping the worker alive.

use crate::{
    audio::{kaldi_fbank_80, read_wav_mono, resample, spectrogram_v2pro},
    cuda_t2s::CudaT2S,
    japanese::JapaneseFrontend,
    onnx_weights::{AudioEmbedTable, T2SModelWeights, TextEmbedTable},
    sampler::{Rng64, SampleParams, sample_token},
};
use ort::{
    environment::Environment,
    memory::{AllocationDevice, AllocatorType, MemoryInfo, MemoryType},
    session::Session,
    value::{DynValue, Tensor},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpMode {
    Cpu,
    DirectMl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SynthOutcome {
    Completed,
    Cancelled,
}

#[derive(Debug, Deserialize)]
struct FileEntry {
    bytes: u64,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaseManifest {
    schema_version: u32,
    files: HashMap<String, FileEntry>,
}

fn default_prefill_len() -> usize {
    512
}
fn default_max_seq() -> usize {
    1024
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceManifest {
    pub schema_version: u32,
    pub version: String,
    pub sampling_rate: u32,
    pub hz: u32,
    pub max_sec: u32,
    pub eos_token: i64,
    pub num_layers: usize,
    pub num_heads: usize,
    pub head_dim: usize,
    pub hidden_dim: usize,
    #[serde(default = "default_prefill_len")]
    pub prefill_len: usize,
    #[serde(default = "default_max_seq")]
    pub max_seq: usize,
    files: HashMap<String, FileEntry>,
}

struct BaseSessions {
    cnhubert: Session,
    sv_eres2net: Session,
}

enum T2SBackend {
    CudaNative(Box<CudaT2S>),
    Static {
        prefill: Session,
        step: Session,
        on_gpu: bool,
    },
    LegacyDynamic {
        transformer: Session,
    },
}

enum TextEmbedBackend {
    Native(TextEmbedTable),
    Ort(Session),
}

enum AudioEmbedBackend {
    Native(AudioEmbedTable),
    Ort(Session),
}

struct VoiceSessions {
    voice_dir: PathBuf,
    manifest: VoiceManifest,
    sovits_latent_path: PathBuf,
    sovits_ref_ge_path: PathBuf,
    sovits_decode: Session,
    t2s_text_embed: TextEmbedBackend,
    t2s_audio_embed: AudioEmbedBackend,
    t2s: T2SBackend,
}

#[derive(Clone)]
struct CachedRef {
    prompt_semantic: Vec<i64>,
    ge: Vec<f32>,
}

pub struct SynthRequest {
    pub voice_dir: PathBuf,
    pub ref_audio_path: PathBuf,
    pub prompt_text: String,
    pub text: String,
    pub text_split_method: String,
    pub top_k: usize,
    pub top_p: f32,
    pub temperature: f32,
    pub repetition_penalty: f32,
    pub speed_factor: f32,
    pub fragment_interval: f32,
    pub seed: i64,
}

pub struct GsvEngine {
    env: Arc<Environment>,
    base_dir: PathBuf,
    ep: EpMode,
    verify_hashes: bool,
    frontend: JapaneseFrontend,
    base: Option<BaseSessions>,
    voice: Option<VoiceSessions>,
    ref_cache: HashMap<(PathBuf, PathBuf), CachedRef>,
    verified_paths: HashMap<PathBuf, u64>,
}

fn verify_single_file_sync(
    dir: &Path,
    name: &str,
    expected: &FileEntry,
    need_hash: bool,
) -> Result<(PathBuf, u64), String> {
    let path = dir.join(name);
    let meta = std::fs::metadata(&path)
        .map_err(|_| format!("缺少原生语音模型文件: {}", path.display()))?;
    if !meta.is_file() || meta.len() != expected.bytes {
        return Err(format!(
            "原生语音模型文件大小不符: {} (期望 {} 字节)",
            path.display(),
            expected.bytes
        ));
    }
    if need_hash {
        let mut f = File::open(&path).map_err(|e| format!("读取模型失败 {}: {e}", path.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 4 * 1024 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(|e| format!("校验模型失败 {}: {e}", path.display()))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let digest = hex::encode(hasher.finalize());
        if digest != expected.sha256 {
            return Err(format!("原生语音模型 SHA-256 校验失败: {}", path.display()));
        }
    }
    Ok((path, expected.bytes))
}

fn verify_files_parallel(
    dir: &Path,
    items: &[(&str, &FileEntry)],
    full_hash: bool,
    verified: &mut HashMap<PathBuf, u64>,
) -> Result<Vec<PathBuf>, String> {
    let tasks: Vec<(&str, &FileEntry, bool)> = items
        .iter()
        .map(|&(name, entry)| {
            let path = dir.join(name);
            let need_hash = full_hash && verified.get(&path).copied() != Some(entry.bytes);
            (name, entry, need_hash)
        })
        .collect();

    let results: Vec<Result<(PathBuf, u64, bool), String>> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(tasks.len());
        for (name, entry, need_hash) in tasks {
            handles.push(s.spawn(move || {
                verify_single_file_sync(dir, name, entry, need_hash)
                    .map(|(p, sz)| (p, sz, need_hash))
            }));
        }
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_else(|_| Err("模型校验线程异常退出".into())))
            .collect()
    });

    let mut paths = Vec::with_capacity(results.len());
    for res in results {
        let (path, bytes, hashed) = res?;
        if hashed {
            verified.insert(path.clone(), bytes);
        }
        paths.push(path);
    }
    Ok(paths)
}

impl GsvEngine {
    pub fn new(ort_dll: &Path, base_dir: PathBuf, ep: EpMode, verify_hashes: bool) -> Result<Self, String> {
        let env = Arc::new(
            ort::init_from(ort_dll)
                .map_err(|e| format!("加载 ONNX Runtime 失败 ({}): {e}", ort_dll.display()))?
                .with_name("huiyu-gsv")
                .build()
                .map_err(|e| format!("初始化 ONNX Runtime 环境失败: {e}"))?,
        );
        let frontend = JapaneseFrontend::new()?;
        Ok(Self {
            env,
            base_dir,
            ep,
            verify_hashes,
            frontend,
            base: None,
            voice: None,
            ref_cache: HashMap::new(),
            verified_paths: HashMap::new(),
        })
    }

    fn load_session(&self, model_path: &Path, allow_gpu: bool) -> Result<(Session, bool), String> {
        let cpu_threads = std::thread::available_parallelism()
            .map_or(4, |n| n.get().min(8));
        if allow_gpu && self.ep == EpMode::DirectMl {
            let dml = ort::ep::DirectML::default().with_device_id(0).build();
            let attempt = (|| -> ort::Result<Session> {
                Session::builder(&self.env)?
                    .with_memory_pattern(false)?
                    .with_parallel_execution(false)?
                    .with_execution_providers([dml.error_on_failure()])?
                    .commit_from_file(model_path)
            })();
            match attempt {
                Ok(sess) => {
                    eprintln!(
                        "[huiyu-gsv] loaded {} on DirectML",
                        model_path.file_name().unwrap_or_default().to_string_lossy()
                    );
                    return Ok((sess, true));
                }
                Err(err) => {
                    eprintln!(
                        "[huiyu-gsv] DirectML failed for {}: {err}; falling back to CPU",
                        model_path.display()
                    );
                }
            }
        }
        let sess = Session::builder(&self.env)
            .map_err(|e| format!("创建 ORT 会话失败: {e}"))?
            .with_intra_threads(cpu_threads)
            .map_err(|e| format!("设置 ORT 线程数失败: {e}"))?
            .commit_from_file(model_path)
            .map_err(|e| format!("加载 ONNX 模型失败 ({}): {e}", model_path.display()))?;
        eprintln!(
            "[huiyu-gsv] loaded {} on CPU ({cpu_threads} threads)",
            model_path.file_name().unwrap_or_default().to_string_lossy()
        );
        Ok((sess, false))
    }

    fn ensure_base(&mut self) -> Result<(), String> {
        if self.base.is_some() {
            return Ok(());
        }
        let manifest_path = self.base_dir.join("base.manifest.json");
        let raw = std::fs::read_to_string(&manifest_path)
            .map_err(|_| format!("缺少基础语音模型清单: {}", manifest_path.display()))?;
        let manifest: BaseManifest = serde_json::from_str(&raw)
            .map_err(|e| format!("基础语音模型清单格式无效: {e}"))?;
        if manifest.schema_version != 1 {
            return Err(format!("不支持的基础清单版本: {}", manifest.schema_version));
        }
        let hubert_entry = manifest.files.get("cnhubert.onnx").ok_or("基础清单缺少 cnhubert.onnx")?;
        let sv_entry = manifest.files.get("sv_eres2net.onnx").ok_or("基础清单缺少 sv_eres2net.onnx")?;
        let verified_paths = verify_files_parallel(
            &self.base_dir,
            &[("cnhubert.onnx", hubert_entry), ("sv_eres2net.onnx", sv_entry)],
            self.verify_hashes,
            &mut self.verified_paths,
        )?;
        let hubert_path = &verified_paths[0];
        let sv_path = &verified_paths[1];

        // Reference feature extraction runs only once per (voice, ref_wav); run on GPU if available
        // and immediately release right after caching to keep resident VRAM tiny.
        let (cnhubert, _) = self.load_session(hubert_path, true)?;
        let (sv_eres2net, _) = self.load_session(sv_path, true)?;
        self.base = Some(BaseSessions { cnhubert, sv_eres2net });
        Ok(())
    }

    fn ensure_voice(&mut self, voice_dir: &Path) -> Result<(), String> {
        if let Some(current) = &self.voice
            && current.voice_dir == voice_dir
        {
            return Ok(());
        }
        self.voice = None;

        let manifest_path = voice_dir.join("voice.manifest.json");
        let raw = std::fs::read_to_string(&manifest_path)
            .map_err(|_| format!("缺少角色原生语音模型清单: {}", manifest_path.display()))?;
        let manifest: VoiceManifest = serde_json::from_str(&raw)
            .map_err(|e| format!("角色语音模型清单格式无效: {e}"))?;
        if manifest.schema_version != 1 && manifest.schema_version != 2 {
            return Err(format!("不支持的角色清单版本: {}", manifest.schema_version));
        }
        let has_static_t2s = manifest.schema_version >= 2
            && manifest.files.contains_key("t2s_prefill.onnx")
            && manifest.files.contains_key("t2s_step.onnx");

        let get_entry = |name: &str| -> Result<&FileEntry, String> {
            manifest
                .files
                .get(name)
                .ok_or_else(|| format!("角色清单缺少 {name}"))
        };
        let mut to_verify: Vec<(&str, &FileEntry)> = vec![
            ("sovits_latent.onnx", get_entry("sovits_latent.onnx")?),
            ("sovits_ref_ge.onnx", get_entry("sovits_ref_ge.onnx")?),
            ("sovits_decode.onnx", get_entry("sovits_decode.onnx")?),
            ("t2s_text_embed.onnx", get_entry("t2s_text_embed.onnx")?),
            ("t2s_audio_embed.onnx", get_entry("t2s_audio_embed.onnx")?),
        ];
        if has_static_t2s {
            to_verify.push(("t2s_prefill.onnx", get_entry("t2s_prefill.onnx")?));
            to_verify.push(("t2s_step.onnx", get_entry("t2s_step.onnx")?));
        } else {
            to_verify.push(("t2s_transformer.onnx", get_entry("t2s_transformer.onnx")?));
        }

        let paths = verify_files_parallel(
            voice_dir,
            &to_verify,
            self.verify_hashes,
            &mut self.verified_paths,
        )?;
        let p_latent = paths[0].clone();
        let p_ref_ge = paths[1].clone();
        let p_decode = paths[2].clone();
        let p_text_emb = paths[3].clone();
        let p_audio_emb = paths[4].clone();

        let allow_cuda_t2s = has_static_t2s
            && self.ep == EpMode::DirectMl
            && std::env::var("AICS_GSV_T2S_CUDA").as_deref() != Ok("0");

        // Overlap pure-Rust embedding/weight extraction with DirectML sovits_decode session load.
        let (decode_res, text_table_res, audio_table_res, step_weights_res) = std::thread::scope(|s| {
            let h_text = s.spawn(|| TextEmbedTable::load_from_onnx(&p_text_emb));
            let h_audio = s.spawn(|| AudioEmbedTable::load_from_onnx(&p_audio_emb));
            let h_weights = s.spawn(|| {
                if allow_cuda_t2s {
                    Some(T2SModelWeights::load_from_step_onnx(
                        &paths[6],
                        manifest.num_layers,
                        manifest.hidden_dim,
                    ))
                } else {
                    None
                }
            });
            let decode_res = self.load_session(&p_decode, true);
            (
                decode_res,
                h_text.join().unwrap_or_else(|_| Err("text embed parse panicked".into())),
                h_audio.join().unwrap_or_else(|_| Err("audio embed parse panicked".into())),
                h_weights.join().unwrap_or(None),
            )
        });
        let (sovits_decode, _) = decode_res?;

        let t2s_text_embed = match text_table_res {
            Ok(tbl) => TextEmbedBackend::Native(tbl),
            Err(err) => {
                eprintln!("[huiyu-gsv] native text_embed parse skipped ({err}); using ORT CPU");
                TextEmbedBackend::Ort(self.load_session(&p_text_emb, false)?.0)
            }
        };
        let t2s_audio_embed = match audio_table_res {
            Ok(tbl) => AudioEmbedBackend::Native(tbl),
            Err(err) => {
                eprintln!("[huiyu-gsv] native audio_embed parse skipped ({err}); using ORT CPU");
                AudioEmbedBackend::Ort(self.load_session(&p_audio_emb, false)?.0)
            }
        };

        let mut cuda_t2s_opt: Option<CudaT2S> = None;
        if let (Some(weights_res), AudioEmbedBackend::Native(audio_tbl)) =
            (step_weights_res, &t2s_audio_embed)
        {
            match weights_res.and_then(|w| {
                CudaT2S::new(
                    &w,
                    audio_tbl,
                    manifest.num_heads,
                    manifest.head_dim,
                    manifest.prefill_len,
                    manifest.max_seq,
                )
            }) {
                Ok(engine) => cuda_t2s_opt = Some(engine),
                Err(err) => {
                    eprintln!("[huiyu-gsv] native CUDA T2S unavailable ({err}); falling back to ORT DirectML");
                }
            }
        }

        let t2s = if let Some(cuda) = cuda_t2s_opt {
            T2SBackend::CudaNative(Box::new(cuda))
        } else if has_static_t2s {
            let (prefill, pf_gpu) = self.load_session(&paths[5], true)?;
            let (step, st_gpu) = self.load_session(&paths[6], true)?;
            T2SBackend::Static {
                prefill,
                step,
                on_gpu: pf_gpu && st_gpu,
            }
        } else {
            let (transformer, _) = self.load_session(&paths[5], false)?;
            T2SBackend::LegacyDynamic { transformer }
        };

        eprintln!(
            "[huiyu-gsv] loaded voice {} (version={}, schema={}, sr={}Hz, t2s={})",
            voice_dir.display(),
            manifest.version,
            manifest.schema_version,
            manifest.sampling_rate,
            match &t2s {
                T2SBackend::CudaNative(_) => "native-cuda-graph-fp16",
                T2SBackend::Static { on_gpu: true, .. } => "static-fp16-dml",
                T2SBackend::Static { on_gpu: false, .. } => "static-fp16-cpu",
                T2SBackend::LegacyDynamic { .. } => "legacy-dynamic-cpu",
            }
        );
        self.voice = Some(VoiceSessions {
            voice_dir: voice_dir.to_path_buf(),
            manifest,
            sovits_latent_path: p_latent,
            sovits_ref_ge_path: p_ref_ge,
            sovits_decode,
            t2s_text_embed,
            t2s_audio_embed,
            t2s,
        });
        Ok(())
    }

    pub fn reclaim(&mut self) {
        self.voice = None;
        self.base = None;
        // Keep `ref_cache` (tiny CPU vectors) so reloading after reclaim skips CNHuBERT/ERes2Net.
    }

    pub fn sampling_rate(&self) -> u32 {
        self.voice
            .as_ref()
            .map(|v| v.manifest.sampling_rate)
            .unwrap_or(32000)
    }

    pub fn prepare(&mut self, voice_dir: &Path, ref_audio_path: &Path) -> Result<(), String> {
        let _ = self.prepare_ref(voice_dir, ref_audio_path)?;
        Ok(())
    }

    fn prepare_ref(&mut self, voice_dir: &Path, ref_audio_path: &Path) -> Result<CachedRef, String> {
        self.ensure_voice(voice_dir)?;
        let key = (voice_dir.to_path_buf(), ref_audio_path.to_path_buf());
        if let Some(cached) = self.ref_cache.get(&key) {
            return Ok(cached.clone());
        }
        self.ensure_base()?;

        let t0 = Instant::now();
        let wav = read_wav_mono(ref_audio_path)?;
        let sr_target = self.sampling_rate();

        // 1. 16 kHz audio for CNHuBERT (append 0.3s * 32000 = 9600 zeros matching TTS.py:811)
        let mut wav16k = resample(&wav.samples, wav.sample_rate, 16000);
        if wav16k.len() < 48000 || wav16k.len() > 160000 {
            self.base = None;
            return Err("参考音频长度需在 3~10 秒之间".into());
        }
        let pad_zeros = ((sr_target as f32) * 0.3) as usize;
        wav16k.resize(wav16k.len() + pad_zeros, 0.0);

        let wav16k_len = wav16k.len();
        let hubert_in = Tensor::from_array(([1usize, wav16k_len], wav16k))
            .map_err(|e| format!("构造 CNHuBERT 输入失败: {e}"))?;
        let ssl_vec: (Vec<usize>, Vec<f32>) = {
            let base = self.base.as_mut().unwrap();
            let outputs = base
                .cnhubert
                .run(ort::inputs!["wav16k" => hubert_in])
                .map_err(|e| format!("CNHuBERT 推理失败: {e}"))?;
            let (shape, data) = outputs["ssl_content"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 CNHuBERT 输出失败: {e}"))?;
            (shape.iter().map(|&d| d as usize).collect(), data.to_vec())
        };

        // 2. Extract prompt_semantic via transient CPU sovits_latent session
        let p_latent = self.voice.as_ref().unwrap().sovits_latent_path.clone();
        let (mut sovits_latent, _) = self.load_session(&p_latent, false)?;
        let ssl_in = Tensor::from_array((ssl_vec.0, ssl_vec.1))
            .map_err(|e| format!("构造 sovits_latent 输入失败: {e}"))?;
        let prompt_semantic: Vec<i64> = {
            let outputs = sovits_latent
                .run(ort::inputs!["ssl_content" => ssl_in])
                .map_err(|e| format!("sovits_latent 推理失败: {e}"))?;
            let (_shape, data) = outputs["prompt_semantic"]
                .try_extract_tensor::<i64>()
                .map_err(|e| format!("读取 prompt_semantic 失败: {e}"))?;
            data.to_vec()
        };
        drop(sovits_latent);

        // 3. 32 kHz spectrogram + 16 kHz Kaldi fbank -> ERes2NetV2 sv_emb -> transient sovits_ref_ge
        let mut wav32k = resample(&wav.samples, wav.sample_rate, sr_target);
        let maxx = wav32k.iter().fold(0.0f32, |a, &b| a.max(b.abs()));
        if maxx > 1.0 {
            let scale = maxx.min(2.0);
            for s in &mut wav32k {
                *s /= scale;
            }
        }
        let (n_bins, n_frames, spec_data) = spectrogram_v2pro(&wav32k);
        let wav16k_for_sv = resample(&wav32k, sr_target, 16000);
        let (fb_frames, fb_bins, fb_data) = kaldi_fbank_80(&wav16k_for_sv);

        let fb_in = Tensor::from_array(([1usize, fb_frames, fb_bins], fb_data))
            .map_err(|e| format!("构造 ERes2Net 输入失败: {e}"))?;
        let sv_emb_data: Vec<f32> = {
            let base = self.base.as_mut().unwrap();
            let outputs = base
                .sv_eres2net
                .run(ort::inputs!["fbank" => fb_in])
                .map_err(|e| format!("ERes2Net 推理失败: {e}"))?;
            let (_shape, data) = outputs["sv_emb"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 sv_emb 失败: {e}"))?;
            data.to_vec()
        };

        // Release CNHuBERT (360 MB) + ERes2Net (174 MB) immediately to keep steady-state VRAM low.
        self.base = None;

        let p_ref_ge = self.voice.as_ref().unwrap().sovits_ref_ge_path.clone();
        let (mut sovits_ref_ge, _) = self.load_session(&p_ref_ge, true)?;
        let spec_in = Tensor::from_array(([1usize, n_bins, n_frames], spec_data))
            .map_err(|e| format!("构造 refer_spec 输入失败: {e}"))?;
        let sv_in = Tensor::from_array(([1usize, sv_emb_data.len()], sv_emb_data))
            .map_err(|e| format!("构造 sv_emb 输入失败: {e}"))?;
        let ge_data: Vec<f32> = {
            let outputs = sovits_ref_ge
                .run(ort::inputs!["refer_spec" => spec_in, "sv_emb" => sv_in])
                .map_err(|e| format!("sovits_ref_ge 推理失败: {e}"))?;
            let (_shape, data) = outputs["ge"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 ge 失败: {e}"))?;
            data.to_vec()
        };
        drop(sovits_ref_ge);

        eprintln!(
            "[huiyu-gsv] prepared ref audio {} in {:.0}ms (prompt_sem={}, ge={}); released ref encoders",
            ref_audio_path.file_name().unwrap_or_default().to_string_lossy(),
            t0.elapsed().as_secs_f64() * 1000.0,
            prompt_semantic.len(),
            ge_data.len()
        );
        let cached = CachedRef {
            prompt_semantic,
            ge: ge_data,
        };
        if self.ref_cache.len() >= 16 {
            self.ref_cache.clear();
        }
        self.ref_cache.insert(key, cached.clone());
        Ok(cached)
    }

    fn embed_single_audio_token(&mut self, token: i64, pos: i64) -> Result<Vec<f32>, String> {
        let voice = self.voice.as_mut().unwrap();
        match &mut voice.t2s_audio_embed {
            AudioEmbedBackend::Native(tbl) => tbl.embed(&[token], pos.max(0) as usize),
            AudioEmbedBackend::Ort(sess) => {
                let y_in = Tensor::from_array(([1usize, 1usize], vec![token]))
                    .map_err(|e| format!("构造单步 token 失败: {e}"))?;
                let start_in = Tensor::from_array(([1usize], vec![pos]))
                    .map_err(|e| format!("构造单步位置失败: {e}"))?;
                let outputs = sess
                    .run(ort::inputs!["y_tokens" => y_in, "start_pos" => start_in])
                    .map_err(|e| format!("单步 audio_embed 失败: {e}"))?;
                let data = outputs["y_pos"]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| format!("读取单步 y_pos 失败: {e}"))?
                    .1
                    .to_vec();
                Ok(data)
            }
        }
    }

    fn run_t2s(
        &mut self,
        all_phones: &[i64],
        prompt_semantic: &[i64],
        params: &SampleParams,
        rng: &mut Rng64,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<i64>>, String> {
        let (num_layers, num_heads, head_dim, hidden_dim, early_stop_num, prefill_len, max_seq, mode) = {
            let v = self.voice.as_ref().unwrap();
            let m = &v.manifest;
            let mode = match v.t2s {
                T2SBackend::CudaNative(_) => 2u8,
                T2SBackend::Static { .. } => 1u8,
                T2SBackend::LegacyDynamic { .. } => 0u8,
            };
            (
                m.num_layers,
                m.num_heads,
                m.head_dim,
                m.hidden_dim,
                (m.hz as usize) * (m.max_sec as usize),
                m.prefill_len,
                m.max_seq,
                mode,
            )
        };

        let x_len = all_phones.len();
        let y_len = prompt_semantic.len();

        // 1. Text embedding (zero-BERT Japanese baked)
        let x_pos: Vec<f32> = {
            let voice = self.voice.as_mut().unwrap();
            match &mut voice.t2s_text_embed {
                TextEmbedBackend::Native(tbl) => tbl.embed(all_phones)?,
                TextEmbedBackend::Ort(sess) => {
                    let ph_in = Tensor::from_array(([1usize, x_len], all_phones.to_vec()))
                        .map_err(|e| format!("构造文本输入失败: {e}"))?;
                    let outputs = sess
                        .run(ort::inputs!["phoneme_ids" => ph_in])
                        .map_err(|e| format!("t2s_text_embed 失败: {e}"))?;
                    outputs["x_pos"]
                        .try_extract_tensor::<f32>()
                        .map_err(|e| format!("读取 x_pos 失败: {e}"))?
                        .1
                        .to_vec()
                }
            }
        };

        // 2. Prompt audio embedding
        let mut xy_pos = x_pos;
        if y_len > 0 {
            let y_pos: Vec<f32> = {
                let voice = self.voice.as_mut().unwrap();
                match &mut voice.t2s_audio_embed {
                    AudioEmbedBackend::Native(tbl) => tbl.embed(prompt_semantic, 0)?,
                    AudioEmbedBackend::Ort(sess) => {
                        let y_in = Tensor::from_array(([1usize, y_len], prompt_semantic.to_vec()))
                            .map_err(|e| format!("构造参考语义输入失败: {e}"))?;
                        let start_in = Tensor::from_array(([1usize], vec![0i64]))
                            .map_err(|e| format!("构造起始位置失败: {e}"))?;
                        let outputs = sess
                            .run(ort::inputs!["y_tokens" => y_in, "start_pos" => start_in])
                            .map_err(|e| format!("t2s_audio_embed 失败: {e}"))?;
                        outputs["y_pos"]
                            .try_extract_tensor::<f32>()
                            .map_err(|e| format!("读取 y_pos 失败: {e}"))?
                            .1
                            .to_vec()
                    }
                }
            };
            xy_pos.extend_from_slice(&y_pos);
        }

        if cancel.load(Ordering::Acquire) {
            return Ok(None);
        }

        match mode {
            2 => self.run_t2s_cuda(
                &xy_pos,
                x_len,
                y_len,
                max_seq,
                early_stop_num,
                prompt_semantic,
                params,
                rng,
                cancel,
            ),
            1 => self.run_t2s_static(
                xy_pos,
                x_len,
                y_len,
                hidden_dim,
                prefill_len,
                max_seq,
                early_stop_num,
                prompt_semantic,
                params,
                rng,
                cancel,
            ),
            _ => self.run_t2s_legacy(
                xy_pos,
                x_len,
                y_len,
                num_layers,
                num_heads,
                head_dim,
                hidden_dim,
                early_stop_num,
                prompt_semantic,
                params,
                rng,
                cancel,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_t2s_cuda(
        &mut self,
        xy_pos: &[f32],
        x_len: usize,
        y_len: usize,
        max_seq: usize,
        early_stop_num: usize,
        prompt_semantic: &[i64],
        params: &SampleParams,
        rng: &mut Rng64,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<i64>>, String> {
        let t_pf = Instant::now();
        let src_len = x_len + y_len;
        let mut logits = {
            let voice = self.voice.as_mut().unwrap();
            let T2SBackend::CudaNative(cuda) = &mut voice.t2s else {
                unreachable!()
            };
            cuda.prefill(xy_pos, x_len, src_len)?
        };
        let pf_ms = t_pf.elapsed().as_secs_f64() * 1000.0;
        let profile = std::env::var("HUIYU_GSV_PROFILE").as_deref() == Ok("1");
        let mut step_gpu_ms = 0.0f64;
        let mut step_wall_ms = 0.0f64;
        let mut step_count = 0usize;

        let mut all_y: Vec<i64> = prompt_semantic.to_vec();
        let mut generated: Vec<i64> = Vec::with_capacity(256);
        let max_steps = max_seq.saturating_sub(src_len).min(1500);

        for idx in 0..max_steps {
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            let (tok, argmax_is_eos) = sample_token(&logits, &all_y, idx, params, rng);
            let mut stop = false;
            if early_stop_num > 0 && generated.len() + 1 > early_stop_num {
                stop = true;
            }
            if argmax_is_eos || tok == params.eos_token {
                stop = true;
            } else {
                all_y.push(tok);
                generated.push(tok);
            }
            if idx + 1 >= max_steps {
                stop = true;
            }
            if stop {
                if generated.is_empty() {
                    generated.push(0);
                }
                break;
            }

            let t_st = Instant::now();
            let voice = self.voice.as_mut().unwrap();
            let T2SBackend::CudaNative(cuda) = &mut voice.t2s else {
                unreachable!()
            };
            let g_ms = cuda.decode_step(tok, y_len + idx, src_len + idx, &mut logits)?;
            step_gpu_ms += g_ms as f64;
            step_wall_ms += t_st.elapsed().as_secs_f64() * 1000.0;
            step_count += 1;
        }
        if profile && step_count > 0 {
            eprintln!(
                "[huiyu-gsv][profile] src_len={src_len} steps={step_count} prefill={pf_ms:.2}ms step_wall={step_wall_ms:.2}ms ({:.3}ms/tok) step_gpu={step_gpu_ms:.2}ms ({:.3}ms/tok)",
                step_wall_ms / step_count as f64,
                step_gpu_ms / step_count as f64
            );
        }
        Ok(Some(generated))
    }

    #[allow(clippy::too_many_arguments)]
    fn run_t2s_static(
        &mut self,
        xy_pos: Vec<f32>,
        x_len: usize,
        y_len: usize,
        hidden_dim: usize,
        prefill_len: usize,
        max_seq: usize,
        early_stop_num: usize,
        prompt_semantic: &[i64],
        params: &SampleParams,
        rng: &mut Rng64,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<i64>>, String> {
        let src_len = x_len + y_len;
        if src_len == 0 || src_len > prefill_len {
            return Err(format!(
                "单句输入长度超限 ({src_len} > {prefill_len})，请缩短参考音频或分段合成"
            ));
        }

        // Pad hidden to [1, prefill_len, hidden_dim] and build [1, 1, prefill_len, prefill_len] mask.
        let mut pf_hidden = vec![0.0f32; prefill_len * hidden_dim];
        pf_hidden[..src_len * hidden_dim].copy_from_slice(&xy_pos[..src_len * hidden_dim]);

        let mut pf_mask = vec![-1e9f32; prefill_len * prefill_len];
        for r in 0..x_len {
            for c in 0..x_len {
                pf_mask[r * prefill_len + c] = 0.0;
            }
        }
        for r in 0..y_len {
            let row = x_len + r;
            for c in 0..=row {
                pf_mask[row * prefill_len + c] = 0.0;
            }
        }
        // Give padded rows one unmasked slot so softmax never produces NaN.
        for r in src_len..prefill_len {
            pf_mask[r * prefill_len] = 0.0;
        }

        let hidden_in = Tensor::from_array(([1usize, prefill_len, hidden_dim], pf_hidden))
            .map_err(|e| format!("构造静态 prefill hidden 失败: {e}"))?;
        let mask_in = Tensor::from_array(([1usize, 1usize, prefill_len, prefill_len], pf_mask))
            .map_err(|e| format!("构造静态 prefill mask 失败: {e}"))?;
        let last_pos_in = Tensor::from_array(([1usize], vec![(src_len - 1) as i64]))
            .map_err(|e| format!("构造 last_pos 失败: {e}"))?;

        let on_gpu = matches!(
            self.voice.as_ref().unwrap().t2s,
            T2SBackend::Static { on_gpu: true, .. }
        );
        let kv_mem = if on_gpu {
            MemoryInfo::new(
                AllocationDevice::DIRECTML,
                0,
                AllocatorType::Device,
                MemoryType::Default,
            )
            .map_err(|e| format!("创建 DirectML MemoryInfo 失败: {e}"))?
        } else {
            MemoryInfo::new(
                AllocationDevice::CPU,
                0,
                AllocatorType::Device,
                MemoryType::Default,
            )
            .map_err(|e| format!("创建 CPU MemoryInfo 失败: {e}"))?
        };
        let cpu_mem = MemoryInfo::new(
            AllocationDevice::CPU,
            0,
            AllocatorType::Device,
            MemoryType::Default,
        )
        .map_err(|e| format!("创建 CPU 输出 MemoryInfo 失败: {e}"))?;

        // Run prefill via IoBinding so KV cache outputs stay directly on GPU (zero copy).
        let (mut logits, mut cur_k, mut cur_v): (Vec<f32>, DynValue, DynValue) = {
            let voice = self.voice.as_mut().unwrap();
            let T2SBackend::Static { prefill, .. } = &mut voice.t2s else {
                unreachable!()
            };
            let mut pf_bind = prefill
                .create_binding()
                .map_err(|e| format!("创建 prefill IoBinding 失败: {e}"))?;
            pf_bind
                .bind_input("hidden", &hidden_in)
                .map_err(|e| format!("绑定 prefill hidden 失败: {e}"))?;
            pf_bind
                .bind_input("attn_mask", &mask_in)
                .map_err(|e| format!("绑定 prefill mask 失败: {e}"))?;
            pf_bind
                .bind_input("last_pos", &last_pos_in)
                .map_err(|e| format!("绑定 prefill last_pos 失败: {e}"))?;
            pf_bind
                .bind_output_to_device("logits", &cpu_mem)
                .map_err(|e| format!("绑定 prefill logits 失败: {e}"))?;
            pf_bind
                .bind_output_to_device("k_cache_out", &kv_mem)
                .map_err(|e| format!("绑定 prefill k_cache_out 失败: {e}"))?;
            pf_bind
                .bind_output_to_device("v_cache_out", &kv_mem)
                .map_err(|e| format!("绑定 prefill v_cache_out 失败: {e}"))?;

            let mut outputs = prefill
                .run_binding(&pf_bind)
                .map_err(|e| format!("静态 T2S prefill 失败: {e}"))?;
            let logits = outputs["logits"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 prefill logits 失败: {e}"))?
                .1
                .to_vec();
            let k_val = outputs
                .remove("k_cache_out")
                .ok_or("prefill 缺少 k_cache_out")?;
            let v_val = outputs
                .remove("v_cache_out")
                .ok_or("prefill 缺少 v_cache_out")?;
            (logits, k_val, v_val)
        };

        // Two alternating IoBindings guarantee input KV buffer and output KV buffer never alias
        // while keeping both KV buffers permanently resident on GPU across the entire decode loop.
        let (mut bind_even, mut bind_odd) = {
            let voice = self.voice.as_ref().unwrap();
            let T2SBackend::Static { step, .. } = &voice.t2s else {
                unreachable!()
            };
            let mut b0 = step
                .create_binding()
                .map_err(|e| format!("创建 step IoBinding 0 失败: {e}"))?;
            let mut b1 = step
                .create_binding()
                .map_err(|e| format!("创建 step IoBinding 1 失败: {e}"))?;
            for b in [&mut b0, &mut b1] {
                b.bind_output_to_device("logits", &cpu_mem)
                    .map_err(|e| format!("绑定 step logits 失败: {e}"))?;
                b.bind_output_to_device("k_cache_out", &kv_mem)
                    .map_err(|e| format!("绑定 step k_cache_out 失败: {e}"))?;
                b.bind_output_to_device("v_cache_out", &kv_mem)
                    .map_err(|e| format!("绑定 step v_cache_out 失败: {e}"))?;
            }
            (b0, b1)
        };

        let mut all_y: Vec<i64> = prompt_semantic.to_vec();
        let mut generated: Vec<i64> = Vec::with_capacity(256);
        let max_steps = max_seq.saturating_sub(src_len).min(1500);

        for idx in 0..max_steps {
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            let (tok, argmax_is_eos) = sample_token(&logits, &all_y, idx, params, rng);
            let mut stop = false;
            if early_stop_num > 0 && generated.len() + 1 > early_stop_num {
                stop = true;
            }
            if argmax_is_eos || tok == params.eos_token {
                stop = true;
            } else {
                all_y.push(tok);
                generated.push(tok);
            }
            if idx + 1 >= max_steps {
                stop = true;
            }
            if stop {
                if generated.is_empty() {
                    generated.push(0);
                }
                break;
            }

            let step_hidden = self.embed_single_audio_token(tok, (y_len + idx) as i64)?;
            let h_in = Tensor::from_array(([1usize, 1usize, hidden_dim], step_hidden))
                .map_err(|e| format!("构造单步 hidden 失败: {e}"))?;
            let pos_in = Tensor::from_array(([1usize], vec![(src_len + idx) as i64]))
                .map_err(|e| format!("构造 cache_pos 失败: {e}"))?;

            let bind = if idx % 2 == 0 { &mut bind_even } else { &mut bind_odd };
            bind.bind_input("hidden", &h_in)
                .map_err(|e| format!("绑定 step hidden 失败: {e}"))?;
            bind.bind_input("cache_pos", &pos_in)
                .map_err(|e| format!("绑定 step cache_pos 失败: {e}"))?;
            bind.bind_input("k_cache", &cur_k)
                .map_err(|e| format!("绑定 step k_cache 失败: {e}"))?;
            bind.bind_input("v_cache", &cur_v)
                .map_err(|e| format!("绑定 step v_cache 失败: {e}"))?;

            let (next_logits, next_k, next_v) = {
                let voice = self.voice.as_mut().unwrap();
                let T2SBackend::Static { step, .. } = &mut voice.t2s else {
                    unreachable!()
                };
                let mut outputs = step
                    .run_binding(bind)
                    .map_err(|e| format!("静态 T2S 单步解码失败 (step={idx}): {e}"))?;
                let l = outputs["logits"]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| format!("读取单步 logits 失败: {e}"))?
                    .1
                    .to_vec();
                let k = outputs
                    .remove("k_cache_out")
                    .ok_or("step 缺少 k_cache_out")?;
                let v = outputs
                    .remove("v_cache_out")
                    .ok_or("step 缺少 v_cache_out")?;
                (l, k, v)
            };
            logits = next_logits;
            cur_k = next_k;
            cur_v = next_v;
        }
        Ok(Some(generated))
    }

    #[allow(clippy::too_many_arguments)]
    fn run_t2s_legacy(
        &mut self,
        xy_pos: Vec<f32>,
        x_len: usize,
        y_len: usize,
        num_layers: usize,
        num_heads: usize,
        head_dim: usize,
        hidden_dim: usize,
        early_stop_num: usize,
        prompt_semantic: &[i64],
        params: &SampleParams,
        rng: &mut Rng64,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<i64>>, String> {
        let src_len = x_len + y_len;
        let mut mask = vec![0.0f32; src_len * src_len];
        for r in 0..x_len {
            for c in x_len..src_len {
                mask[r * src_len + c] = -1e9;
            }
        }
        for r in 0..y_len {
            let row = x_len + r;
            for c in (r + 1)..y_len {
                mask[row * src_len + (x_len + c)] = -1e9;
            }
        }

        let hidden_in = Tensor::from_array(([1usize, src_len, hidden_dim], xy_pos))
            .map_err(|e| format!("构造 prefill hidden 失败: {e}"))?;
        let mask_in = Tensor::from_array(([1usize, 1usize, src_len, src_len], mask))
            .map_err(|e| format!("构造 prefill mask 失败: {e}"))?;
        let empty_k = Tensor::from_array(([num_layers, 1usize, num_heads, 0usize, head_dim], Vec::<f32>::new()))
            .map_err(|e| format!("构造空 k_cache 失败: {e}"))?;
        let empty_v = Tensor::from_array(([num_layers, 1usize, num_heads, 0usize, head_dim], Vec::<f32>::new()))
            .map_err(|e| format!("构造空 v_cache 失败: {e}"))?;

        let (mut logits, mut k_cache, mut v_cache) = {
            let voice = self.voice.as_mut().unwrap();
            let T2SBackend::LegacyDynamic { transformer } = &mut voice.t2s else {
                unreachable!()
            };
            let outputs = transformer
                .run(ort::inputs![
                    "hidden" => hidden_in,
                    "attn_mask" => mask_in,
                    "k_cache" => empty_k,
                    "v_cache" => empty_v
                ])
                .map_err(|e| format!("T2S prefill 失败: {e}"))?;
            let logits = outputs["logits"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 prefill logits 失败: {e}"))?
                .1
                .to_vec();
            let k = outputs["k_cache_out"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 prefill k_cache 失败: {e}"))?
                .1
                .to_vec();
            let v = outputs["v_cache_out"]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("读取 prefill v_cache 失败: {e}"))?
                .1
                .to_vec();
            (logits, k, v)
        };

        let mut all_y: Vec<i64> = prompt_semantic.to_vec();
        let mut generated: Vec<i64> = Vec::with_capacity(256);

        for (idx, past_len) in (0..1500usize).zip(src_len..) {
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            let (tok, argmax_is_eos) = sample_token(&logits, &all_y, idx, params, rng);
            let mut stop = false;
            if early_stop_num > 0 && generated.len() + 1 > early_stop_num {
                stop = true;
            }
            if argmax_is_eos || tok == params.eos_token {
                stop = true;
            } else {
                all_y.push(tok);
                generated.push(tok);
            }
            if idx == 1499 {
                stop = true;
            }
            if stop {
                if generated.is_empty() {
                    generated.push(0);
                }
                break;
            }

            let step_hidden = self.embed_single_audio_token(tok, (y_len + idx) as i64)?;
            let step_mask = vec![0.0f32; past_len + 1];
            let h_in = Tensor::from_array(([1usize, 1usize, hidden_dim], step_hidden))
                .map_err(|e| format!("构造单步 hidden 失败: {e}"))?;
            let m_in = Tensor::from_array(([1usize, 1usize, 1usize, past_len + 1], step_mask))
                .map_err(|e| format!("构造单步 mask 失败: {e}"))?;
            let k_in = Tensor::from_array(([num_layers, 1usize, num_heads, past_len, head_dim], k_cache))
                .map_err(|e| format!("构造单步 k_cache 失败: {e}"))?;
            let v_in = Tensor::from_array(([num_layers, 1usize, num_heads, past_len, head_dim], v_cache))
                .map_err(|e| format!("构造单步 v_cache 失败: {e}"))?;

            let (next_logits, next_k, next_v) = {
                let voice = self.voice.as_mut().unwrap();
                let T2SBackend::LegacyDynamic { transformer } = &mut voice.t2s else {
                    unreachable!()
                };
                let outputs = transformer
                    .run(ort::inputs![
                        "hidden" => h_in,
                        "attn_mask" => m_in,
                        "k_cache" => k_in,
                        "v_cache" => v_in
                    ])
                    .map_err(|e| format!("T2S 单步解码失败 (step={idx}): {e}"))?;
                let l = outputs["logits"]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| format!("读取单步 logits 失败: {e}"))?
                    .1
                    .to_vec();
                let k = outputs["k_cache_out"]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| format!("读取单步 k_cache 失败: {e}"))?
                    .1
                    .to_vec();
                let v = outputs["v_cache_out"]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| format!("读取单步 v_cache 失败: {e}"))?
                    .1
                    .to_vec();
                (l, k, v)
            };
            logits = next_logits;
            k_cache = next_k;
            v_cache = next_v;
        }
        Ok(Some(generated))
    }

    fn run_sovits_decode(
        &mut self,
        codes: &[i64],
        text_phones: &[i64],
        ge: &[f32],
        speed: f32,
        rng: &mut Rng64,
    ) -> Result<Vec<f32>, String> {
        let sem_len = codes.len();
        let base_frames = sem_len * 2;
        let out_frames = if (speed - 1.0).abs() < 1e-4 {
            base_frames
        } else {
            (((base_frames as f32) / speed.max(0.25)) as usize + 1).max(2)
        };
        let mut noise = Vec::with_capacity(192 * out_frames);
        for _ in 0..(192 * out_frames) {
            noise.push(rng.next_normal() * 0.5);
        }

        let codes_in = Tensor::from_array(([1usize, 1usize, sem_len], codes.to_vec()))
            .map_err(|e| format!("构造 codes 输入失败: {e}"))?;
        let text_in = Tensor::from_array(([1usize, text_phones.len()], text_phones.to_vec()))
            .map_err(|e| format!("构造 text 输入失败: {e}"))?;
        let ge_in = Tensor::from_array(([1usize, ge.len(), 1usize], ge.to_vec()))
            .map_err(|e| format!("构造 ge 输入失败: {e}"))?;
        let noise_in = Tensor::from_array(([1usize, 192usize, out_frames], noise))
            .map_err(|e| format!("构造 noise 输入失败: {e}"))?;
        let out_len_in = Tensor::from_array(([1usize], vec![out_frames as i64]))
            .map_err(|e| format!("构造 out_len 输入失败: {e}"))?;

        let voice = self.voice.as_mut().unwrap();
        let outputs = voice
            .sovits_decode
            .run(ort::inputs![
                "codes" => codes_in,
                "text" => text_in,
                "ge" => ge_in,
                "noise" => noise_in,
                "out_len" => out_len_in
            ])
            .map_err(|e| format!("SoVITS 解码失败: {e}"))?;
        let audio = outputs["audio"]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("读取音频输出失败: {e}"))?
            .1
            .to_vec();
        Ok(audio)
    }

    /// Synthesize text sentence-by-sentence, invoking `on_chunk(sample_rate, samples)` per sentence.
    /// Returns `Ok(SynthOutcome::Cancelled)` cleanly when `cancel` is triggered.
    pub fn synthesize_streaming(
        &mut self,
        req: &SynthRequest,
        cancel: &AtomicBool,
        mut on_chunk: impl FnMut(u32, &[f32]) -> Result<(), String>,
    ) -> Result<SynthOutcome, String> {
        if cancel.load(Ordering::Acquire) {
            return Ok(SynthOutcome::Cancelled);
        }
        let cached_ref = self.prepare_ref(&req.voice_dir, &req.ref_audio_path)?;
        if cancel.load(Ordering::Acquire) {
            return Ok(SynthOutcome::Cancelled);
        }
        let sr = self.sampling_rate();
        let eos_token = self.voice.as_ref().unwrap().manifest.eos_token;

        let prompt_phones = if req.prompt_text.trim().is_empty() {
            Vec::new()
        } else {
            let norm_prompt = JapaneseFrontend::normalize_prompt_text(&req.prompt_text);
            self.frontend.text_to_phoneme_ids(&norm_prompt)?
        };

        let sentences = self
            .frontend
            .split_sentences(&req.text, &req.text_split_method);
        if sentences.is_empty() {
            return Err("输入文本为空或无可朗读内容".into());
        }

        let mut rng = Rng64::new(req.seed);
        let sample_params = SampleParams {
            top_k: req.top_k,
            top_p: req.top_p,
            temperature: req.temperature,
            repetition_penalty: req.repetition_penalty,
            eos_token,
        };
        let pause_samples = ((sr as f32) * req.fragment_interval.clamp(0.0, 2.0)) as usize;

        for (i, sentence) in sentences.iter().enumerate() {
            if cancel.load(Ordering::Acquire) {
                return Ok(SynthOutcome::Cancelled);
            }
            let t0 = Instant::now();
            let text_phones = self.frontend.text_to_phoneme_ids(sentence)?;
            if text_phones.is_empty() {
                continue;
            }
            let mut all_phones = Vec::with_capacity(prompt_phones.len() + text_phones.len());
            all_phones.extend_from_slice(&prompt_phones);
            all_phones.extend_from_slice(&text_phones);

            let prompt_sem: &[i64] = if prompt_phones.is_empty() {
                &[]
            } else {
                &cached_ref.prompt_semantic
            };
            let t_t2s = Instant::now();
            let Some(pred_semantic) =
                self.run_t2s(&all_phones, prompt_sem, &sample_params, &mut rng, cancel)?
            else {
                return Ok(SynthOutcome::Cancelled);
            };
            let dt_t2s = t_t2s.elapsed().as_secs_f64();

            if cancel.load(Ordering::Acquire) {
                return Ok(SynthOutcome::Cancelled);
            }
            let t_vits = Instant::now();
            let mut audio = self.run_sovits_decode(
                &pred_semantic,
                &text_phones,
                &cached_ref.ge,
                req.speed_factor,
                &mut rng,
            )?;
            let dt_vits = t_vits.elapsed().as_secs_f64();

            if cancel.load(Ordering::Acquire) {
                return Ok(SynthOutcome::Cancelled);
            }
            let max_amp = audio.iter().fold(0.0f32, |a, &b| a.max(b.abs()));
            if max_amp > 1.0 {
                for s in &mut audio {
                    *s /= max_amp;
                }
            }
            if pause_samples > 0 && i + 1 < sentences.len() {
                audio.resize(audio.len() + pause_samples, 0.0);
            }
            eprintln!(
                "[huiyu-gsv] seg {}/{}: phones={} sem={} audio={:.2}s | t2s={:.3}s vits={:.3}s total={:.3}s",
                i + 1,
                sentences.len(),
                text_phones.len(),
                pred_semantic.len(),
                audio.len() as f64 / sr as f64,
                dt_t2s,
                dt_vits,
                t0.elapsed().as_secs_f64()
            );
            on_chunk(sr, &audio)?;
        }
        Ok(SynthOutcome::Completed)
    }
}

/// Resolve the converted character `onnx/` directory from legacy `.ckpt` / `.pth` paths
/// or an explicit `voiceDir` field.
pub fn resolve_voice_dir(explicit: Option<&str>, sovits_path: Option<&str>, gpt_path: Option<&str>) -> Option<PathBuf> {
    if let Some(dir) = explicit
        && !dir.trim().is_empty()
    {
        let p = PathBuf::from(dir);
        if p.join("voice.manifest.json").is_file() {
            return Some(p);
        }
    }
    for candidate_file in [sovits_path, gpt_path].into_iter().flatten() {
        if candidate_file.trim().is_empty() {
            continue;
        }
        let p = PathBuf::from(candidate_file);
        if p.is_dir() && p.join("voice.manifest.json").is_file() {
            return Some(p);
        }
        if let Some(parent) = p.parent() {
            if let Some(grandparent) = parent.parent() {
                let sibling_onnx = grandparent.join("onnx");
                if sibling_onnx.join("voice.manifest.json").is_file() {
                    return Some(sibling_onnx);
                }
            }
            let child_onnx = parent.join("onnx");
            if child_onnx.join("voice.manifest.json").is_file() {
                return Some(child_onnx);
            }
            if parent.join("voice.manifest.json").is_file() {
                return Some(parent.to_path_buf());
            }
        }
    }
    None
}
