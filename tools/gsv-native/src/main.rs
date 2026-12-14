//! Resident zero-Python Japanese GPT-SoVITS v2Pro / v2ProPlus worker.
//!
//! Modes:
//!   1. `--serve --ort-dll <onnxruntime.dll> --base-dir <gsv-native-base>`
//!      Framed JSONL stdin/stdout protocol aligned with VoxCPM2 native worker
//!      (`ping`, `prepare`, `synthesize`, `synthesize_stream`, `cancel`, `reclaim`).
//!   2. `--synthesize --ort-dll ... --base-dir ... --voice-dir ... --ref-wav ... --prompt-text ... --text ... --out <wav>`
//!      One-shot CLI synthesis for offline verification and benchmarking.

mod audio;
mod cuda_t2s;
mod engine;
mod japanese;
mod onnx_weights;
mod sampler;

use audio::{encode_pcm16, encode_wav_pcm16};
use engine::{EpMode, GsvEngine, SynthOutcome, SynthRequest, resolve_voice_dir};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Instant,
};

const MAX_REQUEST_BYTES: usize = 65536;
const MAX_AUDIO_BYTES: usize = 128 * 1024 * 1024;

fn write_frame(out: &mut impl Write, header: &Value, payload: &[u8]) -> io::Result<()> {
    let mut line = serde_json::to_vec(header).map_err(io::Error::other)?;
    line.push(b'\n');
    out.write_all(&line)?;
    if !payload.is_empty() {
        out.write_all(payload)?;
    }
    out.flush()
}

fn parse_ep(value: &str) -> EpMode {
    match value.to_ascii_lowercase().as_str() {
        "dml" | "directml" | "gpu" | "auto" => EpMode::DirectMl,
        _ => EpMode::Cpu,
    }
}

struct QueuedJob {
    req_id: Value,
    id_str: String,
    op: String,
    req: Value,
    cancel: Arc<AtomicBool>,
}

fn handle_job(
    engine: &mut GsvEngine,
    out: &mut impl Write,
    job: &QueuedJob,
) -> Result<(), String> {
    let id_str = job.id_str.as_str();
    let req = &job.req;
    match job.op.as_str() {
        "ping" => {
            write_frame(out, &json!({"id": id_str, "event": "pong", "bytes": 0}), &[])
                .map_err(|e| format!("写入响应失败: {e}"))?;
            Ok(())
        }
        "reclaim" => {
            engine.reclaim();
            write_frame(
                out,
                &json!({"id": id_str, "event": "reclaimed", "vramLoaded": false, "bytes": 0}),
                &[],
            )
            .map_err(|e| format!("写入响应失败: {e}"))?;
            Ok(())
        }
        "prepare" | "synthesize" | "synthesize_stream" => {
            if job.cancel.load(Ordering::Acquire) {
                write_frame(out, &json!({"id": id_str, "event": "cancelled", "bytes": 0}), &[])
                    .map_err(|e| format!("写入取消帧失败: {e}"))?;
                return Ok(());
            }
            let voice_dir = resolve_voice_dir(
                req.get("voiceDir").and_then(Value::as_str),
                req.get("sovits").and_then(Value::as_str),
                req.get("gpt").and_then(Value::as_str),
            )
            .ok_or("未找到该角色的原生语音模型目录（onnx/voice.manifest.json）")?;
            let payload = req.get("payload").ok_or("缺少 payload")?;
            let ref_audio_path = PathBuf::from(
                payload
                    .get("ref_audio_path")
                    .and_then(Value::as_str)
                    .ok_or("缺少参考音频路径")?,
            );
            if !ref_audio_path.is_file() {
                return Err("参考音频文件不存在".into());
            }

            if job.op == "prepare" {
                engine.prepare(&voice_dir, &ref_audio_path)?;
                write_frame(out, &json!({"id": id_str, "event": "result", "bytes": 0}), &[])
                    .map_err(|e| format!("写入响应失败: {e}"))?;
                return Ok(());
            }

            let synth_req = SynthRequest {
                voice_dir,
                ref_audio_path,
                prompt_text: payload
                    .get("prompt_text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                text: payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                text_split_method: payload
                    .get("text_split_method")
                    .and_then(Value::as_str)
                    .unwrap_or("cut5")
                    .to_string(),
                top_k: payload.get("top_k").and_then(Value::as_u64).unwrap_or(15) as usize,
                top_p: payload.get("top_p").and_then(Value::as_f64).unwrap_or(1.0) as f32,
                temperature: payload.get("temperature").and_then(Value::as_f64).unwrap_or(1.0) as f32,
                repetition_penalty: payload
                    .get("repetition_penalty")
                    .and_then(Value::as_f64)
                    .unwrap_or(1.35) as f32,
                speed_factor: payload
                    .get("speed_factor")
                    .and_then(Value::as_f64)
                    .unwrap_or(1.0) as f32,
                fragment_interval: payload
                    .get("fragment_interval")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.3) as f32,
                seed: payload.get("seed").and_then(Value::as_i64).unwrap_or(-1),
            };

            if job.op == "synthesize_stream" {
                let mut total_bytes = 0usize;
                let mut audible = false;
                let outcome = engine.synthesize_streaming(&synth_req, &job.cancel, |rate, samples| {
                    if samples.is_empty() {
                        return Ok(());
                    }
                    if samples.iter().any(|&s| s.abs() > 1e-5) {
                        audible = true;
                    }
                    let pcm = encode_pcm16(samples);
                    total_bytes += pcm.len();
                    if total_bytes > MAX_AUDIO_BYTES {
                        return Err("生成的语音超过大小上限".into());
                    }
                    write_frame(
                        out,
                        &json!({
                            "id": id_str,
                            "event": "chunk",
                            "rate": rate,
                            "bytes": pcm.len()
                        }),
                        &pcm,
                    )
                    .map_err(|e| format!("写入流式音频分片失败: {e}"))
                })?;
                if outcome == SynthOutcome::Cancelled {
                    write_frame(out, &json!({"id": id_str, "event": "cancelled", "bytes": 0}), &[])
                        .map_err(|e| format!("写入取消帧失败: {e}"))?;
                    return Ok(());
                }
                if total_bytes == 0 || !audible {
                    return Err("语音模型未生成有效音频".into());
                }
                write_frame(out, &json!({"id": id_str, "event": "done", "bytes": 0}), &[])
                    .map_err(|e| format!("写入完成帧失败: {e}"))?;
                Ok(())
            } else {
                let mut all_samples: Vec<f32> = Vec::new();
                let mut sample_rate = 32000u32;
                let outcome = engine.synthesize_streaming(&synth_req, &job.cancel, |rate, samples| {
                    sample_rate = rate;
                    all_samples.extend_from_slice(samples);
                    Ok(())
                })?;
                if outcome == SynthOutcome::Cancelled {
                    write_frame(out, &json!({"id": id_str, "event": "cancelled", "bytes": 0}), &[])
                        .map_err(|e| format!("写入取消帧失败: {e}"))?;
                    return Ok(());
                }
                if all_samples.is_empty() || !all_samples.iter().any(|&s| s.abs() > 1e-5) {
                    return Err("语音模型未生成有效音频".into());
                }
                let wav = encode_wav_pcm16(&all_samples, sample_rate);
                if wav.len() > MAX_AUDIO_BYTES {
                    return Err("生成的语音超过大小上限".into());
                }
                write_frame(
                    out,
                    &json!({"id": id_str, "event": "result", "bytes": wav.len()}),
                    &wav,
                )
                .map_err(|e| format!("写入 WAV 结果失败: {e}"))?;
                Ok(())
            }
        }
        other => Err(format!("不支持的语音操作: {other}")),
    }
}

type CancelMap = Arc<Mutex<Vec<(String, Arc<AtomicBool>)>>>;

fn run_serve(ort_dll: PathBuf, base_dir: PathBuf, ep: EpMode, verify_hashes: bool) -> Result<(), String> {
    let mut engine = GsvEngine::new(&ort_dll, base_dir, ep, verify_hashes)?;
    let (tx, rx) = mpsc::channel::<Result<QueuedJob, (Value, String)>>();
    let cancel_map: CancelMap = Arc::new(Mutex::new(Vec::new()));
    let reader_cancels = Arc::clone(&cancel_map);

    // Background stdin reader so `op: "cancel"` flips the AtomicBool immediately
    // while the worker thread is busy inside T2S or SoVITS inference.
    let reader_handle = thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut line_buf = Vec::new();
        loop {
            line_buf.clear();
            let n = match reader.read_until(b'\n', &mut line_buf) {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                // Stdin closed: cancel any active synthesis so worker exits promptly.
                if let Ok(list) = reader_cancels.lock() {
                    for (_, flag) in list.iter() {
                        flag.store(true, Ordering::Release);
                    }
                }
                break;
            }
            if line_buf.len() > MAX_REQUEST_BYTES || !line_buf.ends_with(b"\n") {
                let _ = tx.send(Err((Value::Null, "语音请求格式无效".into())));
                continue;
            }
            let req: Value = match serde_json::from_slice(&line_buf) {
                Ok(v) => v,
                Err(_) => {
                    let _ = tx.send(Err((Value::Null, "语音请求 JSON 解析失败".into())));
                    continue;
                }
            };
            let req_id = req.get("id").cloned().unwrap_or(Value::Null);
            let Some(op) = req.get("op").and_then(Value::as_str).map(str::to_owned) else {
                let _ = tx.send(Err((req_id, "缺少操作类型".into())));
                continue;
            };
            if op == "cancel" {
                let target_id = req_id.as_str();
                if let Ok(list) = reader_cancels.lock() {
                    for (id, flag) in list.iter() {
                        if target_id.is_none() || target_id == Some(id.as_str()) {
                            flag.store(true, Ordering::Release);
                        }
                    }
                }
                continue;
            }
            let Some(id_str) = req_id.as_str().map(str::to_owned) else {
                let _ = tx.send(Err((req_id, "缺少请求编号".into())));
                continue;
            };
            let cancel = Arc::new(AtomicBool::new(false));
            if let Ok(mut list) = reader_cancels.lock() {
                list.push((id_str.clone(), Arc::clone(&cancel)));
            }
            if tx
                .send(Ok(QueuedJob {
                    req_id,
                    id_str,
                    op,
                    req,
                    cancel,
                }))
                .is_err()
            {
                break;
            }
        }
    });

    let stdout = io::stdout();
    let mut out = stdout.lock();
    while let Ok(item) = rx.recv() {
        match item {
            Ok(job) => {
                let res = handle_job(&mut engine, &mut out, &job);
                if let Ok(mut list) = cancel_map.lock() {
                    list.retain(|(id, _)| id != &job.id_str);
                }
                if let Err(err) = res {
                    eprintln!("[huiyu-gsv] error: {err}");
                    let _ = write_frame(
                        &mut out,
                        &json!({"id": job.req_id, "event": "error", "message": err}),
                        &[],
                    );
                }
            }
            Err((req_id, err)) => {
                eprintln!("[huiyu-gsv] error: {err}");
                let _ = write_frame(
                    &mut out,
                    &json!({"id": req_id, "event": "error", "message": err}),
                    &[],
                );
            }
        }
    }
    let _ = reader_handle.join();
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let get_arg = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let has_flag = |flag: &str| args.iter().any(|a| a == flag);

    if has_flag("--help") || args.len() <= 1 {
        eprintln!(
            "huiyu-gsv: zero-Python Japanese GPT-SoVITS v2Pro/v2ProPlus native worker\n\
             Usage:\n\
               huiyu-gsv --serve --ort-dll <onnxruntime.dll> --base-dir <gsv-native> [--ep dml|cpu] [--no-verify]\n\
               huiyu-gsv --synthesize --ort-dll <dll> --base-dir <dir> --voice-dir <dir> --ref-wav <wav> --prompt-text <ja> --text <ja> --out <wav> [--ep dml|cpu] [--seed 42]"
        );
        return;
    }

    let ort_dll = PathBuf::from(get_arg("--ort-dll").expect("missing --ort-dll"));
    let base_dir = PathBuf::from(get_arg("--base-dir").expect("missing --base-dir"));
    let ep = parse_ep(&get_arg("--ep").unwrap_or_else(|| "auto".into()));
    let verify_hashes = !has_flag("--no-verify");

    if has_flag("--serve") {
        if let Err(e) = run_serve(ort_dll, base_dir, ep, verify_hashes) {
            eprintln!("[huiyu-gsv] fatal: {e}");
            std::process::exit(1);
        }
        return;
    }

    if has_flag("--synthesize") {
        let voice_dir = PathBuf::from(get_arg("--voice-dir").expect("missing --voice-dir"));
        let ref_wav = PathBuf::from(get_arg("--ref-wav").expect("missing --ref-wav"));
        let prompt_text = get_arg("--prompt-text").unwrap_or_default();
        let text = get_arg("--text").expect("missing --text");
        let out_path = PathBuf::from(get_arg("--out").expect("missing --out"));
        let seed: i64 = get_arg("--seed").and_then(|s| s.parse().ok()).unwrap_or(42);

        let mut engine = match GsvEngine::new(&ort_dll, base_dir, ep, verify_hashes) {
            Ok(e) => e,
            Err(e) => {
                eprintln!("[huiyu-gsv] init failed: {e}");
                std::process::exit(1);
            }
        };
        let req = SynthRequest {
            voice_dir,
            ref_audio_path: ref_wav,
            prompt_text,
            text,
            text_split_method: get_arg("--split").unwrap_or_else(|| "cut5".into()),
            top_k: 15,
            top_p: 1.0,
            temperature: 1.0,
            repetition_penalty: 1.35,
            speed_factor: 1.0,
            fragment_interval: 0.3,
            seed,
        };
        let t0 = Instant::now();
        let cancel = AtomicBool::new(false);
        let mut all_samples = Vec::new();
        let mut sr = 32000u32;
        if let Err(e) = engine.synthesize_streaming(&req, &cancel, |rate, chunk| {
            sr = rate;
            all_samples.extend_from_slice(chunk);
            Ok(())
        }) {
            eprintln!("[huiyu-gsv] synthesize failed: {e}");
            std::process::exit(1);
        }
        let elapsed = t0.elapsed().as_secs_f64();
        let wav = encode_wav_pcm16(&all_samples, sr);
        if let Some(parent) = out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&out_path, &wav).expect("failed to write output wav");
        let dur = all_samples.len() as f64 / sr as f64;
        println!(
            "Wrote {} ({} bytes, {:.2}s @ {}Hz, elapsed={:.3}s, RTF={:.3})",
            out_path.display(),
            wav.len(),
            dur,
            sr,
            elapsed,
            if dur > 0.0 { elapsed / dur } else { 0.0 }
        );
    }
}
