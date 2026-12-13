#!/usr/bin/env python3
"""Side-by-side benchmark & quality audit: Native VoxCPM2 BF16 baseline vs Q4_A32/I8_ROW quantized."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import time

import librosa
from librosa.sequence import dtw
import numpy as np
import soundfile as sf


REPO_ROOT = Path(__file__).resolve().parents[2]
AI_ROOT = REPO_ROOT.parent / "AI"
MODEL_DIR = AI_ROOT / "Voice/models/pretrained/VoxCPM2"
NATIVE_EXE = REPO_ROOT / "runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe"
OUT_DIR = REPO_ROOT / "runtime/tmp/voxcpm-native/quant_compare"
ASR_DIR = AI_ROOT / "Voice/models/asr"


def query_gpu_used_mib() -> int:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
        text=True,
    ).strip()
    return int(out.splitlines()[0].strip())


def query_pid_vram_mib(pid: int) -> int:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-compute-apps=pid,used_gpu_memory", "--format=csv,noheader,nounits"],
        text=True,
    ).strip()
    for line in out.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2 and parts[0].isdigit() and int(parts[0]) == pid:
            try:
                return int(parts[1])
            except ValueError:
                return -1
    return 0


def audio_metrics(wav_test: np.ndarray, wav_ref: np.ndarray, sr: int = 48000) -> dict:
    def stats(x: np.ndarray) -> dict:
        rms = float(np.sqrt(np.mean(x ** 2))) if x.size else 0.0
        peak = float(np.max(np.abs(x))) if x.size else 0.0
        clip_ratio = float(np.mean(np.abs(x) >= 0.999)) if x.size else 0.0
        return {
            "durationSec": round(x.size / sr, 3),
            "samples": int(x.size),
            "rmsDb": round(20.0 * np.log10(max(rms, 1e-12)), 2),
            "peak": round(peak, 4),
            "clipRatio": round(clip_ratio, 6),
            "finite": bool(np.isfinite(x).all()),
        }

    mel_a = librosa.feature.melspectrogram(y=wav_test, sr=sr, n_fft=2048, hop_length=512, n_mels=80)
    mel_b = librosa.feature.melspectrogram(y=wav_ref, sr=sr, n_fft=2048, hop_length=512, n_mels=80)
    log_a = librosa.power_to_db(mel_a + 1e-10)
    log_b = librosa.power_to_db(mel_b + 1e-10)
    ma, mb = log_a.mean(axis=1), log_b.mean(axis=1)
    mel_cos = float(np.dot(ma, mb) / (np.linalg.norm(ma) * np.linalg.norm(mb) + 1e-12))

    mfcc_a = librosa.feature.mfcc(S=log_a, n_mfcc=20).mean(axis=1)
    mfcc_b = librosa.feature.mfcc(S=log_b, n_mfcc=20).mean(axis=1)
    mfcc_cos = float(np.dot(mfcc_a, mfcc_b) / (np.linalg.norm(mfcc_a) * np.linalg.norm(mfcc_b) + 1e-12))

    a_norm = (log_a - log_a.mean(axis=0, keepdims=True)) / (log_a.std(axis=0, keepdims=True) + 1e-6)
    b_norm = (log_b - log_b.mean(axis=0, keepdims=True)) / (log_b.std(axis=0, keepdims=True) + 1e-6)
    _, wp = dtw(X=a_norm, Y=b_norm, metric="cosine")
    dtw_cos = float(
        np.mean([
            np.dot(a_norm[:, i], b_norm[:, j]) / (np.linalg.norm(a_norm[:, i]) * np.linalg.norm(b_norm[:, j]) + 1e-12)
            for i, j in wp
        ])
    )

    f0_a = librosa.yin(wav_test, fmin=80, fmax=600, sr=sr)
    f0_b = librosa.yin(wav_ref, fmin=80, fmax=600, sr=sr)
    f0_a_med = float(np.median(f0_a[(f0_a > 90) & (f0_a < 580)])) if np.any((f0_a > 90) & (f0_a < 580)) else 0.0
    f0_b_med = float(np.median(f0_b[(f0_b > 90) & (f0_b < 580)])) if np.any((f0_b > 90) & (f0_b < 580)) else 0.0

    return {
        "quant": stats(wav_test),
        "bf16": stats(wav_ref),
        "melEnvelopeCosine": round(mel_cos, 6),
        "mfccMeanCosine": round(mfcc_cos, 6),
        "dtwAlignedMelCosine": round(dtw_cos, 6),
        "medianF0Hz": {"quant": round(f0_a_med, 1), "bf16": round(f0_b_med, 1)},
    }


def run_mode(quant_flag: str, label: str, cases: list[dict]) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    time.sleep(0.5)
    gpu_before = query_gpu_used_mib()

    proc = subprocess.Popen(
        [str(NATIVE_EXE), "--model-dir", str(MODEL_DIR), "--quant", quant_flag, "--serve"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
    )
    assert proc.stdin is not None and proc.stdout is not None

    def send(obj: dict) -> None:
        proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
        proc.stdin.flush()

    def recv_header() -> dict:
        line = proc.stdout.readline()
        if not line:
            err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"Worker EOF ({label}). stderr={err}")
        return json.loads(line.decode("utf-8"))

    def recv_exact(n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = proc.stdout.read(n - len(buf))
            if not chunk:
                raise RuntimeError("Unexpected EOF reading PCM payload")
            buf.extend(chunk)
        return bytes(buf)

    send({"id": "ping-1", "op": "ping"})
    ping = recv_header()
    assert ping["event"] == "ready", ping

    first = cases[0]
    t_cold0 = time.perf_counter()
    send({
        "id": "prep-1",
        "op": "prepare",
        "voice": first["voice"],
        "lora_weights_path": first["lora"],
        "ref_audio_path": first["ref_audio"],
        "prompt_text": first["prompt_text"],
    })
    prep = recv_header()
    cold_ms = (time.perf_counter() - t_cold0) * 1000.0
    assert prep["event"] == "result", prep

    time.sleep(0.3)
    gpu_loaded = query_gpu_used_mib()
    pid_vram_loaded = query_pid_vram_mib(proc.pid)

    runs = {}
    peak_pid_vram = pid_vram_loaded
    for idx, case in enumerate(cases):
        for rep in range(2):
            req_id = f"{label}-{idx}-{rep}"
            t0 = time.perf_counter()
            send({
                "id": req_id,
                "op": "synthesize_stream",
                "voice": case["voice"],
                "text": case["text"],
                "lora_weights_path": case["lora"],
                "ref_audio_path": case["ref_audio"],
                "prompt_text": case["prompt_text"],
                "seed": case["seed"],
                "speed_factor": 1.0,
            })
            pcm_parts = []
            first_ms = None
            done_hdr = None
            while True:
                hdr = recv_header()
                if hdr["event"] == "chunk":
                    data = recv_exact(hdr["bytes"])
                    if first_ms is None:
                        first_ms = (time.perf_counter() - t0) * 1000.0
                    pcm_parts.append(data)
                elif hdr["event"] == "done":
                    done_hdr = hdr
                    break
                else:
                    raise RuntimeError(f"Unexpected event: {hdr}")
            total_ms = (time.perf_counter() - t0) * 1000.0
            cur_pid_vram = query_pid_vram_mib(proc.pid)
            peak_pid_vram = max(peak_pid_vram, cur_pid_vram)
            raw = b"".join(pcm_parts)
            samples = np.frombuffer(raw, dtype="<i2")
            wav_out = OUT_DIR / f"{label}_{case['voice']}_rep{rep}.wav"
            sf.write(wav_out, samples, 48000, subtype="PCM_16")
            dur = samples.size / 48000.0
            runs[f"{case['voice']}_rep{rep}"] = {
                "wav": str(wav_out),
                "prefillMs": round(done_hdr.get("prefillMs", 0.0), 2),
                "firstChunkMs": round(first_ms or 0.0, 2),
                "totalMs": round(total_ms, 2),
                "patches": done_hdr["patches"],
                "durationSec": round(dur, 3),
                "rtf": round((total_ms / 1000.0) / max(dur, 1e-6), 4),
                "quant": done_hdr.get("quant", ""),
                "cudaGraph": done_hdr["cudaGraph"],
            }

    send({"id": "reclaim-1", "op": "reclaim"})
    rec = recv_header()
    assert rec["event"] == "reclaimed" and rec["vramLoaded"] is False, rec
    time.sleep(0.5)
    gpu_after_reclaim = query_gpu_used_mib()
    pid_vram_reclaimed = query_pid_vram_mib(proc.pid)

    proc.stdin.close()
    proc.wait(timeout=10)

    return {
        "label": label,
        "quantMode": prep.get("quant", ""),
        "vramAllocatedMib": round(prep.get("vramAllocatedMib", 0.0), 1),
        "coldStartMs": round(cold_ms, 1),
        "gpuBeforeMiB": gpu_before,
        "gpuLoadedMiB": gpu_loaded,
        "gpuDeltaMiB": gpu_loaded - gpu_before,
        "pidVramLoadedMiB": pid_vram_loaded,
        "pidVramPeakMiB": peak_pid_vram,
        "gpuAfterReclaimMiB": gpu_after_reclaim,
        "pidVramAfterReclaimMiB": pid_vram_reclaimed,
        "vramReclaimedMiB": gpu_loaded - gpu_after_reclaim,
        "runs": runs,
    }


def transcribe_all(wavs: dict[str, str]) -> dict[str, str]:
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return {"_error": "faster_whisper not installed"}

    model_candidates = [
        ASR_DIR / "faster-whisper-small",
        ASR_DIR / "small",
    ]
    model_path = None
    for c in model_candidates:
        if c.is_dir():
            model_path = str(c)
            break
    if model_path is None:
        # Search for model.bin inside ASR_DIR
        for p in ASR_DIR.rglob("model.bin"):
            model_path = str(p.parent)
            break
    if model_path is None:
        return {"_error": f"no ASR model under {ASR_DIR}"}

    model = WhisperModel(model_path, device="cpu", compute_type="int8")
    out = {}
    for k, wp in wavs.items():
        segs, _ = model.transcribe(wp, language="ja", beam_size=5)
        out[k] = "".join(s.text for s in segs).strip()
    return out


def main() -> int:
    cases = [
        {
            "voice": "nene",
            "lora": str(AI_ROOT / "Voice/models/nene/VoxCPM2-v17/lora_weights.safetensors"),
            "ref_audio": str(AI_ROOT / "Voice/references/nene/ayachi-nene-neutral.wav"),
            "prompt_text": "気にしないで下さい。自分の分を毎日作ってますから",
            "text": "こんにちは、今日はいい天気ですね。一緒に散歩しませんか？",
            "seed": 1234,
        },
        {
            "voice": "natsume",
            "lora": str(AI_ROOT / "Voice/models/natsume/VoxCPM2-v17/lora_weights.safetensors"),
            "ref_audio": str(AI_ROOT / "Voice/references/natsume/shiki-natsume-neutral.wav"),
            "prompt_text": "それ、単純に相手の誘いに気付いてなかっただけでしょ",
            "text": "ふふっ、そんな顔しなくても大丈夫だよ。ちゃんと聞いてるから。",
            "seed": 1234,
        },
    ]

    print("=== Running Native VoxCPM2 BF16 Baseline ===", flush=True)
    bf16_res = run_mode("bf16", "bf16", cases)
    print(json.dumps(bf16_res, ensure_ascii=False, indent=2), flush=True)

    print("\n=== Running Native VoxCPM2 Q4_A32 + I8_ROW Quantized ===", flush=True)
    q4_res = run_mode("q4", "q4_int8", cases)
    print(json.dumps(q4_res, ensure_ascii=False, indent=2), flush=True)

    quality = {}
    wav_map = {}
    for c in cases:
        v = c["voice"]
        qa, _ = sf.read(q4_res["runs"][f"{v}_rep1"]["wav"], dtype="float32")
        ba, _ = sf.read(bf16_res["runs"][f"{v}_rep1"]["wav"], dtype="float32")
        quality[v] = audio_metrics(qa, ba, 48000)
        wav_map[f"bf16_{v}"] = bf16_res["runs"][f"{v}_rep1"]["wav"]
        wav_map[f"q4_{v}"] = q4_res["runs"][f"{v}_rep1"]["wav"]

    print("\n=== Running Local Japanese ASR Check ===", flush=True)
    asr = transcribe_all(wav_map)
    print(json.dumps(asr, ensure_ascii=False, indent=2), flush=True)

    report = {
        "bf16": bf16_res,
        "q4_int8": q4_res,
        "qualityComparison": quality,
        "asr": asr,
    }
    report_path = OUT_DIR / "quant_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("\n=== QUALITY SUMMARY ===", flush=True)
    print(json.dumps(quality, ensure_ascii=False, indent=2), flush=True)
    print(f"Saved: {report_path}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
