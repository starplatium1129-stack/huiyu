#!/usr/bin/env python3
"""Side-by-side benchmark & audio quality comparison: Native C++ CUDA VoxCPM2 vs Python VoxCPM2."""
from __future__ import annotations

import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import time

import librosa
import numpy as np
import soundfile as sf


REPO_ROOT = Path(__file__).resolve().parents[2]
AI_ROOT = REPO_ROOT.parent / "AI"
MODEL_DIR = AI_ROOT / "Voice/models/pretrained/VoxCPM2"
NATIVE_EXE = REPO_ROOT / "runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe"
OUT_DIR = REPO_ROOT / "runtime/tmp/voxcpm-native/compare"


def audio_metrics(wav_a: np.ndarray, wav_b: np.ndarray, sr: int = 48000) -> dict:
    def stats(x: np.ndarray) -> dict:
        rms = float(np.sqrt(np.mean(x ** 2))) if x.size else 0.0
        peak = float(np.max(np.abs(x))) if x.size else 0.0
        clip_ratio = float(np.mean(np.abs(x) >= 0.999)) if x.size else 0.0
        finite = bool(np.isfinite(x).all())
        return {
            "durationSec": round(x.size / sr, 3),
            "samples": int(x.size),
            "rmsDb": round(20.0 * np.log10(max(rms, 1e-12)), 2),
            "peak": round(peak, 4),
            "clipRatio": round(clip_ratio, 6),
            "finite": finite,
        }

    # Speaker timbre / spectral envelope consistency (independent of slight prosody/timing shifts)
    mel_a = librosa.feature.melspectrogram(y=wav_a, sr=sr, n_fft=2048, hop_length=512, n_mels=80)
    mel_b = librosa.feature.melspectrogram(y=wav_b, sr=sr, n_fft=2048, hop_length=512, n_mels=80)
    log_mel_a = librosa.power_to_db(mel_a + 1e-10)
    log_mel_b = librosa.power_to_db(mel_b + 1e-10)
    mean_mel_a = log_mel_a.mean(axis=1)
    mean_mel_b = log_mel_b.mean(axis=1)
    mel_env_cos = float(
        np.dot(mean_mel_a, mean_mel_b) / (np.linalg.norm(mean_mel_a) * np.linalg.norm(mean_mel_b) + 1e-12)
    )

    mfcc_a = librosa.feature.mfcc(S=log_mel_a, n_mfcc=20)
    mfcc_b = librosa.feature.mfcc(S=log_mel_b, n_mfcc=20)
    mean_mfcc_a = mfcc_a.mean(axis=1)
    mean_mfcc_b = mfcc_b.mean(axis=1)
    mfcc_cos = float(
        np.dot(mean_mfcc_a, mean_mfcc_b) / (np.linalg.norm(mean_mfcc_a) * np.linalg.norm(mean_mfcc_b) + 1e-12)
    )

    # DTW-aligned mel cosine similarity (measures phonetic/content alignment even with slight tempo variation)
    from librosa.sequence import dtw
    a_norm = (log_mel_a - log_mel_a.mean(axis=0, keepdims=True)) / (log_mel_a.std(axis=0, keepdims=True) + 1e-6)
    b_norm = (log_mel_b - log_mel_b.mean(axis=0, keepdims=True)) / (log_mel_b.std(axis=0, keepdims=True) + 1e-6)
    _, wp = dtw(X=a_norm, Y=b_norm, metric="cosine")
    aligned_cos = float(
        np.mean([
            np.dot(a_norm[:, i], b_norm[:, j]) / (np.linalg.norm(a_norm[:, i]) * np.linalg.norm(b_norm[:, j]) + 1e-12)
            for i, j in wp
        ])
    )

    # F0 (pitch) median comparison
    f0_a = librosa.yin(wav_a, fmin=80, fmax=600, sr=sr)
    f0_b = librosa.yin(wav_b, fmin=80, fmax=600, sr=sr)
    f0_a_med = float(np.median(f0_a[(f0_a > 90) & (f0_a < 580)])) if np.any((f0_a > 90) & (f0_a < 580)) else 0.0
    f0_b_med = float(np.median(f0_b[(f0_b > 90) & (f0_b < 580)])) if np.any((f0_b > 90) & (f0_b < 580)) else 0.0

    return {
        "native": stats(wav_a),
        "python": stats(wav_b),
        "melEnvelopeCosine": round(mel_env_cos, 6),
        "mfccMeanCosine": round(mfcc_cos, 6),
        "dtwAlignedMelCosine": round(aligned_cos, 6),
        "medianF0Hz": {"native": round(f0_a_med, 1), "python": round(f0_b_med, 1)},
    }


def query_vram_mib() -> int:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
        text=True,
    ).strip()
    return int(out.splitlines()[0].strip())


def run_native_serve_test(cases: list[dict]) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    vram_before = query_vram_mib()
    t0 = time.perf_counter()
    proc = subprocess.Popen(
        [str(NATIVE_EXE), "--model-dir", str(MODEL_DIR), "--serve"],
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
            raise RuntimeError(f"Native worker EOF. stderr={err}")
        return json.loads(line.decode("utf-8"))

    def recv_exact(n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = proc.stdout.read(n - len(buf))
            if not chunk:
                raise RuntimeError("Unexpected EOF reading PCM payload")
            buf.extend(chunk)
        return bytes(buf)

    # Ping
    send({"id": "ping-1", "op": "ping"})
    ping = recv_header()
    assert ping["event"] == "ready", ping

    # Cold prepare (first voice)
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
    cold_start_ms = (time.perf_counter() - t_cold0) * 1000.0
    assert prep["event"] == "result", prep
    vram_loaded = query_vram_mib()

    results = {}
    for idx, case in enumerate(cases):
        # Run twice (first may switch LoRA, second is warm)
        for rep in range(2):
            req_id = f"synth-{idx}-{rep}"
            t_s0 = time.perf_counter()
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
            first_chunk_ms = None
            done_hdr = None
            while True:
                hdr = recv_header()
                assert hdr["id"] == req_id, hdr
                if hdr["event"] == "chunk":
                    data = recv_exact(hdr["bytes"])
                    if first_chunk_ms is None:
                        first_chunk_ms = (time.perf_counter() - t_s0) * 1000.0
                    pcm_parts.append(data)
                elif hdr["event"] == "done":
                    done_hdr = hdr
                    break
                else:
                    raise RuntimeError(f"Unexpected event: {hdr}")
            total_ms = (time.perf_counter() - t_s0) * 1000.0
            raw_pcm = b"".join(pcm_parts)
            samples_i16 = np.frombuffer(raw_pcm, dtype="<i2")
            wav_out = OUT_DIR / f"native_{case['voice']}_rep{rep}.wav"
            sf.write(wav_out, samples_i16, 48000, subtype="PCM_16")
            results[f"{case['voice']}_rep{rep}"] = {
                "wav": str(wav_out),
                "firstChunkMs": round(first_chunk_ms or 0.0, 2),
                "totalMs": round(total_ms, 2),
                "patches": done_hdr["patches"],
                "durationSec": round(samples_i16.size / 48000.0, 3),
                "rtf": round((total_ms / 1000.0) / max(samples_i16.size / 48000.0, 1e-6), 4),
                "cudaGraph": done_hdr["cudaGraph"],
            }

    # Test reclaim VRAM drop + re-synthesis after reclaim
    send({"id": "reclaim-1", "op": "reclaim"})
    rec = recv_header()
    assert rec["event"] == "reclaimed" and rec["vramLoaded"] is False, rec
    time.sleep(0.5)
    vram_after_reclaim = query_vram_mib()

    # Re-synthesize after reclaim to verify clean reload
    t_reload0 = time.perf_counter()
    send({
        "id": "after-reclaim",
        "op": "synthesize_stream",
        "voice": first["voice"],
        "text": first["text"],
        "lora_weights_path": first["lora"],
        "ref_audio_path": first["ref_audio"],
        "prompt_text": first["prompt_text"],
        "seed": first["seed"],
        "speed_factor": 1.0,
    })
    reload_pcm = []
    while True:
        hdr = recv_header()
        if hdr["event"] == "chunk":
            reload_pcm.append(recv_exact(hdr["bytes"]))
        elif hdr["event"] == "done":
            break
        else:
            raise RuntimeError(f"Unexpected event after reclaim: {hdr}")
    reload_total_ms = (time.perf_counter() - t_reload0) * 1000.0
    reload_bytes = b"".join(reload_pcm)
    rep0_wav, _ = sf.read(results[f"{first['voice']}_rep0"]["wav"], dtype="int16")
    deterministic_after_reclaim = (reload_bytes == rep0_wav.tobytes())

    proc.stdin.close()
    proc.wait(timeout=10)

    return {
        "coldStartMs": round(cold_start_ms, 1),
        "vramBeforeMiB": vram_before,
        "vramLoadedMiB": vram_loaded,
        "vramAfterReclaimMiB": vram_after_reclaim,
        "vramReclaimedMiB": vram_loaded - vram_after_reclaim,
        "reloadAfterReclaimMs": round(reload_total_ms, 1),
        "deterministicAfterReclaim": deterministic_after_reclaim,
        "runs": results,
    }


def run_python_voxcpm_baseline(cases: list[dict]) -> dict:
    sys.path.insert(0, str(AI_ROOT / "VoxCPM/src"))
    sys.path.insert(0, str(REPO_ROOT / "tools"))
    import importlib.util

    spec = importlib.util.spec_from_file_location("voxcpm_server", REPO_ROOT / "tools/voxcpm-server.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)

    # Create a temporary config pointing to the first case
    tmp_cfg = OUT_DIR / "py_bench_config.json"
    voices = {}
    for c in cases:
        voices[c["voice"]] = {
            "loraWeightsPath": c["lora"],
            "refAudioPath": c["ref_audio"],
            "promptText": c["prompt_text"],
        }
    tmp_cfg.write_text(json.dumps({"voices": voices}, ensure_ascii=False), encoding="utf-8")

    t_cold0 = time.perf_counter()
    engine = mod.Engine(AI_ROOT, tmp_cfg)
    cold_start_ms = (time.perf_counter() - t_cold0) * 1000.0

    import threading

    results = {}
    for case in cases:
        for rep in range(2):
            req = mod.Request(
                voice=case["voice"],
                text=case["text"],
                ref_audio_path=case["ref_audio"],
                prompt_text=case["prompt_text"],
                lora_weights_path=case["lora"],
                seed=case["seed"],
                speed_factor=1.0,
                media_type="raw",
                streaming_mode=True,
            )
            stopped = threading.Event()
            t_s0 = time.perf_counter()
            first_chunk_ms = None
            chunks = []
            for ch in engine.chunks(req, stopped):
                if first_chunk_ms is None:
                    first_chunk_ms = (time.perf_counter() - t_s0) * 1000.0
                chunks.append(ch)
            total_ms = (time.perf_counter() - t_s0) * 1000.0
            raw = b"".join(chunks)
            samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32767.0
            wav_out = OUT_DIR / f"python_{case['voice']}_rep{rep}.wav"
            sf.write(wav_out, samples, 48000, subtype="PCM_16")
            results[f"{case['voice']}_rep{rep}"] = {
                "wav": str(wav_out),
                "firstChunkMs": round(first_chunk_ms or 0.0, 2),
                "totalMs": round(total_ms, 2),
                "patches": len(chunks),
                "durationSec": round(samples.size / 48000.0, 3),
                "rtf": round((total_ms / 1000.0) / max(samples.size / 48000.0, 1e-6), 4),
                "optimized": bool(engine.optimized),
            }

    return {
        "coldStartMs": round(cold_start_ms, 1),
        "optimized": bool(engine.optimized),
        "runs": results,
    }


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

    print("Running native resident benchmark (including reclaim test)...", flush=True)
    native_res = run_native_serve_test(cases)
    print("Native done:", json.dumps(native_res, ensure_ascii=False, indent=2), flush=True)

    print("\nRunning Python VoxCPM2 baseline...", flush=True)
    py_res = run_python_voxcpm_baseline(cases)
    print("Python done:", json.dumps(py_res, ensure_ascii=False, indent=2), flush=True)

    quality = {}
    for c in cases:
        v = c["voice"]
        na, _ = sf.read(native_res["runs"][f"{v}_rep1"]["wav"], dtype="float32")
        pa, _ = sf.read(py_res["runs"][f"{v}_rep1"]["wav"], dtype="float32")
        quality[v] = audio_metrics(na, pa, 48000)

    report = {
        "native": native_res,
        "python": py_res,
        "qualityComparison": quality,
    }
    report_path = OUT_DIR / "comparison_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("\n=== QUALITY COMPARISON ===", flush=True)
    print(json.dumps(quality, ensure_ascii=False, indent=2), flush=True)
    print(f"\nSaved full report to: {report_path}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
