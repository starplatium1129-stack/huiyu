#!/usr/bin/env python3
"""
Real 16 GB GPU concurrent coexistence verification:
  1. Resident native quantized VoxCPM2 (`q4_int8`, <= 2.5 GiB VRAM) loads and stays warm.
  2. While VoxCPM2 remains loaded (NO reclaim / NO eviction), real Anima image generation
     (`sd-cli.exe` + `miaomiaoHarem_anima8Step10.safetensors` + `qwen_3_06b_base.safetensors`
     + `qwen_image_vae.safetensors`, 896x1152, 8 steps) runs on the SAME GPU.
  3. CONCURRENTLY during Anima GPU diffusion, VoxCPM2 synthesizes a Japanese line and switches
     character LoRA, proving zero OOM, zero mutual eviction, and bit-exact PCM determinism.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import threading
import time

import numpy as np
import soundfile as sf


REPO_ROOT = Path(__file__).resolve().parents[2]
AI_ROOT = REPO_ROOT.parent / "AI"
VOXCPM_EXE = REPO_ROOT / "runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe"
VOXCPM_MODEL_DIR = AI_ROOT / "Voice/models/pretrained/VoxCPM2"
SD_CLI = AI_ROOT / "inference/models/_runners/sd-cpp/sd-cli.exe"
ANIMA_MODEL = AI_ROOT / "inference/models/anima-miaomiao-8step-v1.0-sdcpp/miaomiaoHarem_anima8Step10.safetensors"
ANIMA_LLM = AI_ROOT / "inference/models/_shared/qwen_3_06b_base.safetensors"
ANIMA_VAE = AI_ROOT / "inference/models/_shared/qwen_image_vae.safetensors"
OUT_DIR = REPO_ROOT / "runtime/tmp/voxcpm-native/coexist_16gb"


def query_gpu_mem() -> tuple[int, int, int]:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.total,memory.used,memory.free", "--format=csv,noheader,nounits"],
        text=True,
    ).strip()
    total, used, free = [int(x.strip()) for x in out.splitlines()[0].split(",")]
    return total, used, free


class VramMonitor:
    def __init__(self, interval_s: float = 0.15):
        self.interval_s = interval_s
        self.stop_event = threading.Event()
        self.samples: list[tuple[float, int, int]] = []
        self.t0 = time.perf_counter()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def _loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                _, used, free = query_gpu_mem()
                self.samples.append((round(time.perf_counter() - self.t0, 3), used, free))
            except Exception:
                pass
            time.sleep(self.interval_s)

    def stop(self) -> dict:
        self.stop_event.set()
        self.thread.join(timeout=3)
        if not self.samples:
            return {"peakUsedMiB": 0, "minFreeMiB": 0, "sampleCount": 0}
        peak_used = max(s[1] for s in self.samples)
        min_free = min(s[2] for s in self.samples)
        return {
            "peakUsedMiB": peak_used,
            "minFreeMiB": min_free,
            "sampleCount": len(self.samples),
        }


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for p in [VOXCPM_EXE, VOXCPM_MODEL_DIR / "model.q4.safetensors", SD_CLI, ANIMA_MODEL, ANIMA_LLM, ANIMA_VAE]:
        if not p.exists():
            raise FileNotFoundError(f"Required asset missing: {p}")

    total_mib, base_used_mib, base_free_mib = query_gpu_mem()
    print(f"[coexist] GPU total={total_mib} MiB, baseline used={base_used_mib} MiB, free={base_free_mib} MiB", flush=True)

    # 1. Start resident quantized VoxCPM2 worker
    vox = subprocess.Popen(
        [str(VOXCPM_EXE), "--model-dir", str(VOXCPM_MODEL_DIR), "--quant", "q4", "--serve"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
    )
    assert vox.stdin is not None and vox.stdout is not None

    def send(obj: dict) -> None:
        vox.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
        vox.stdin.flush()

    def recv_hdr() -> dict:
        line = vox.stdout.readline()
        if not line:
            err = vox.stderr.read().decode("utf-8", errors="replace") if vox.stderr else ""
            raise RuntimeError(f"VoxCPM2 EOF. stderr={err}")
        return json.loads(line.decode("utf-8"))

    def recv_exact(n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = vox.stdout.read(n - len(buf))
            if not chunk:
                raise RuntimeError("VoxCPM2 PCM EOF")
            buf.extend(chunk)
        return bytes(buf)

    def synth_line(req_id: str, voice: str, lora: str, ref_wav: str, prompt_txt: str, text: str) -> dict:
        t0 = time.perf_counter()
        send({
            "id": req_id,
            "op": "synthesize_stream",
            "voice": voice,
            "text": text,
            "lora_weights_path": lora,
            "ref_audio_path": ref_wav,
            "prompt_text": prompt_txt,
            "seed": 1234,
            "speed_factor": 1.0,
        })
        parts = []
        first_ms = None
        done = None
        while True:
            h = recv_hdr()
            if h["event"] == "chunk":
                d = recv_exact(h["bytes"])
                if first_ms is None:
                    first_ms = (time.perf_counter() - t0) * 1000.0
                parts.append(d)
            elif h["event"] == "done":
                done = h
                break
            else:
                raise RuntimeError(f"VoxCPM2 unexpected event: {h}")
        total_ms = (time.perf_counter() - t0) * 1000.0
        raw = b"".join(parts)
        return {
            "firstChunkMs": round(first_ms or 0.0, 2),
            "totalMs": round(total_ms, 2),
            "patches": done["patches"],
            "quant": done.get("quant", ""),
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
        }

    nene = {
        "voice": "nene",
        "lora": str(AI_ROOT / "Voice/models/nene/VoxCPM2-v17/lora_weights.safetensors"),
        "ref": str(AI_ROOT / "Voice/references/nene/ayachi-nene-neutral.wav"),
        "prompt": "気にしないで下さい。自分の分を毎日作ってますから",
        "text": "こんにちは、今日はいい天気ですね。一緒に散歩しませんか？",
    }
    natsume = {
        "voice": "natsume",
        "lora": str(AI_ROOT / "Voice/models/natsume/VoxCPM2-v17/lora_weights.safetensors"),
        "ref": str(AI_ROOT / "Voice/references/natsume/shiki-natsume-neutral.wav"),
        "prompt": "それ、単純に相手の誘いに気付いてなかっただけでしょ",
        "text": "ふふっ、そんな顔しなくても大丈夫だよ。ちゃんと聞いてるから。",
    }

    # Warm up VoxCPM2
    send({
        "id": "prep-nene",
        "op": "prepare",
        "voice": nene["voice"],
        "lora_weights_path": nene["lora"],
        "ref_audio_path": nene["ref"],
        "prompt_text": nene["prompt"],
    })
    prep = recv_hdr()
    assert prep["event"] == "result", prep
    solo_nene = synth_line("solo-nene", nene["voice"], nene["lora"], nene["ref"], nene["prompt"], nene["text"])
    _, vox_used_mib, vox_free_mib = query_gpu_mem()
    vox_delta_mib = vox_used_mib - base_used_mib
    print(f"[coexist] VoxCPM2 warm ({prep.get('quant')}): delta={vox_delta_mib} MiB, used={vox_used_mib} MiB, free={vox_free_mib} MiB", flush=True)

    # 2. Launch Anima 8-step 896x1152 generation while VoxCPM2 stays resident!
    monitor = VramMonitor(0.15)
    monitor.start()

    img_out = OUT_DIR / "anima_coexist_896x1152.png"
    if img_out.exists():
        img_out.unlink()
    sd_cmd = [
        str(SD_CLI),
        "--diffusion-model", str(ANIMA_MODEL),
        "--llm", str(ANIMA_LLM),
        "--vae", str(ANIMA_VAE),
        "-p", "masterpiece, best quality, 1girl, silver hair, school uniform, cherry blossoms, sunny afternoon, soft lighting",
        "-n", "lowres, bad anatomy, blurry",
        "-W", "896",
        "-H", "1152",
        "--steps", "8",
        "--cfg-scale", "3.5",
        "--seed", "42",
        "--flash-attn", "off,diffusion=on",
        "-o", str(img_out),
    ]
    print("[coexist] Launching Anima 896x1152 (8 steps) alongside resident VoxCPM2...", flush=True)
    t_anima0 = time.perf_counter()
    sd_proc = subprocess.Popen(
        sd_cmd,
        cwd=str(SD_CLI.parent),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )

    # Wait 3.0s so Anima has loaded weights & is actively denoising on GPU, then run VoxCPM2 CONCURRENTLY!
    time.sleep(3.0)
    _, during_used_mib, during_free_mib = query_gpu_mem()
    print(f"[coexist] During Anima run (t+3s): GPU used={during_used_mib} MiB, free={during_free_mib} MiB -> firing concurrent VoxCPM2!", flush=True)

    concurrent_natsume = synth_line("conc-natsume", natsume["voice"], natsume["lora"], natsume["ref"], natsume["prompt"], natsume["text"])
    concurrent_nene = synth_line("conc-nene", nene["voice"], nene["lora"], nene["ref"], nene["prompt"], nene["text"])

    sd_out, _ = sd_proc.communicate(timeout=180)
    anima_total_s = round(time.perf_counter() - t_anima0, 2)
    vram_stats = monitor.stop()

    # Check VoxCPM2 is STILL loaded and alive without eviction!
    send({"id": "ping-post", "op": "ping"})
    post_ping = recv_hdr()

    vox.stdin.close()
    vox.wait(timeout=10)

    img_ok = img_out.is_file() and img_out.stat().st_size > 10_000
    nene_bit_exact = (concurrent_nene["sha256"] == solo_nene["sha256"])

    report = {
        "gpuTotalMiB": total_mib,
        "baselineUsedMiB": base_used_mib,
        "voxcpmQuant": prep.get("quant", ""),
        "voxcpmDeltaMiB": vox_delta_mib,
        "voxcpmUnder2560MiB": vox_delta_mib <= 2560,
        "soloNene": solo_nene,
        "concurrentNatsume": concurrent_natsume,
        "concurrentNene": concurrent_nene,
        "concurrentNeneBitExact": nene_bit_exact,
        "voxcpmStillLoadedAfterAnima": bool(post_ping.get("vramLoaded", False)),
        "animaExitCode": sd_proc.returncode,
        "animaTotalSec": anima_total_s,
        "animaOutputPath": str(img_out),
        "animaOutputBytes": img_out.stat().st_size if img_out.is_file() else 0,
        "animaImageOk": img_ok,
        "concurrentVramPeak": vram_stats,
        "coexistPassed": (
            vox_delta_mib <= 2560
            and sd_proc.returncode == 0
            and img_ok
            and nene_bit_exact
            and bool(post_ping.get("vramLoaded", False))
        ),
    }

    report_path = OUT_DIR / "coexist_16gb_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("\n=== 16 GB COEXISTENCE VERIFICATION REPORT ===", flush=True)
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if sd_proc.returncode != 0:
        print("\n--- sd-cli output tail ---\n" + sd_out[-2000:], flush=True)
    return 0 if report["coexistPassed"] else 1


if __name__ == "__main__":
    sys.exit(main())
