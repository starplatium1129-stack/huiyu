"""Development runner for comparing two Ref2VA loops in the same local adapter."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]


def adapter():
    spec = importlib.util.spec_from_file_location("huiyu_adapter", ROOT / "tools/inference/adapter_worker.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


def packed(state):
    import torch
    fields = dict(video=state.latents, audio=state.audio_latents, text=state.prompt_embeds.squeeze(0),
                  prefix=torch.tensor([state.num_condition_video_rows, state.num_condition_audio_rows],
                                      dtype=torch.int32))
    for name in ("position_ids", "video_indices", "text_indices", "audio_indices", "token_tags"):
        value = state.denoiser_input_fields[name]
        fields[name] = value.float() if name == "position_ids" else value.int()
    return {key: value.contiguous().cpu() for key, value in fields.items()}


def execute(proc, folder, tensors, control):
    import torch
    from safetensors.torch import load_file, save_file
    save_file(tensors, folder / "input")
    proc.stdin.write("1")
    proc.stdin.flush()
    progress = 0
    for line in proc.stdout:
        print(line, end="", file=sys.stderr, flush=True)
        control.check()
        if " step=" in line:
            progress += 1
            control.progress(progress, 4)
    if proc.wait() or progress != 4:
        raise RuntimeError("native denoising did not finish")
    values = load_file(folder / "output")
    for key in ("video", "audio"):
        t = values[key]
        if t.shape != tensors[key].shape or t.dtype != torch.float32 or not torch.isfinite(t).all():
            raise RuntimeError(f"invalid native {key} prediction")
    count = int(tensors["prefix"][0])
    if not torch.equal(tensors["video"][:count], values["video"][:count]):
        raise RuntimeError("reference rows changed")
    return values


def decoders(blocks, decorate, args, model, folder, data, control):
    from diffusers.modular_pipelines.minimax_h3.decoders import MiniMaxH3VideoDecodeStep, MiniMaxH3AudioDecodeStep
    import torch

    def decode(block, components, state):
        control.check()
        video = isinstance(block, MiniMaxH3VideoDecodeStep)
        path = folder / ("pixels" if video else "pcm")
        cmd = [args.engine, "--lightvae" if video else "--audio", model, folder / "output", path]
        if video:
            cmd.extend(str(data[k]) for k in ("width", "height", "frames"))
        subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=sys.stderr, check=True)
        control.check()
        if video:
            count = data["frames"] * data["width"] * data["height"] * 3
            if path.stat().st_size != count*2:
                raise RuntimeError("incomplete LightVAE output")
            rgb = torch.from_file(str(path), size=count, dtype=torch.float16)
            rgb = rgb.view(data["frames"], data["height"], data["width"], 3)
            rgb = (rgb.float() * torch.tensor(components.pixel_std) + torch.tensor(components.pixel_mean)).clamp_(0, 1)
            state.set("videos", rgb[None].numpy())
        else:
            count = state.get("audio_latents").shape[-1] * 800 * 2
            if path.stat().st_size != count*4:
                raise RuntimeError("incomplete stereo output")
            audio = torch.from_file(str(path), size=count, dtype=torch.float32)
            state.set("audio", audio.view(1, 2, -1).clone())
            state.set("sampling_rate", components.audio_sampling_rate)
        return components, state

    for cls in (MiniMaxH3VideoDecodeStep, MiniMaxH3AudioDecodeStep):
        name, = [key for key, block in blocks.items() if isinstance(block, cls)]
        blocks[name] = decorate(blocks[name], decode)


def install(worker, args, model, folder, proc):
    def bind(pipe, data, control, report):
        import torch
        from diffusers.modular_pipelines.minimax_h3.denoise import MiniMaxH3Ref2VADenoiseStep
        from safetensors.torch import save_file
        if (data.get("_h3TurboSteps") != 4 or data["h3VideoShift"] != 12 or
                data["videoAttention"] != "sdpa" or data.get("cfg") != 1):
            raise ValueError("this comparison requires Ref2VA Turbo 4, shift 12, CFG 1 and SDPA")
        blocks = pipe._blocks.sub_blocks
        names = [k for k, v in blocks.items() if isinstance(v, MiniMaxH3Ref2VADenoiseStep)]
        if len(names) != 1:
            raise ValueError("unknown reference workflow")
        if not args.baseline:
            report["selected"] = "huiyu-h3-dense"

        def loop(block, components, state):
            sample = block.get_block_state(state)
            if (len(sample.timesteps) != 4 or components.keyframe_noise_aug != 0.999
                    or components.scheduler.shift != 12 or components.audio_scheduler.shift != 3):
                raise ValueError("incompatible reference schedule")
            torch.cuda.synchronize()
            start = time.perf_counter()
            inputs = packed(sample) if args.capture or not args.baseline else None
            if args.capture:
                save_file(inputs, args.capture / "input.safetensors")
            if args.baseline:
                components, state = block(components, state)
                sample = block.get_block_state(state)
            else:
                control.stage("sampling")
                pipe._huiyu_memory.offload_all()
                torch.cuda.empty_cache()
                result = execute(proc, folder, inputs, control)
                sample.latents.copy_(result["video"])
                sample.audio_latents.copy_(result["audio"])
                # The two tensors alias pipeline state. Intermediate velocities
                # belong to the native solver and have no downstream consumers.
                if state.get("latents") is not sample.latents or state.get("audio_latents") is not sample.audio_latents:
                    raise RuntimeError("unexpected latent ownership")
                control.stage("decoding")
            torch.cuda.synchronize()
            report["loopMs"] = round(1000 * (time.perf_counter() - start))
            if args.capture:
                save_file(dict(video=sample.latents.cpu(), audio=sample.audio_latents.cpu()),
                          args.capture / "output.safetensors")
            return components, state

        decorate = worker.sibling("h3_text").ConditionStep
        blocks[names[0]] = decorate(blocks[names[0]], loop)
        if not args.baseline and not args.loop_only:
            if data.get("h3Decoder") != "lightvae":
                raise ValueError("native decode requires LightVAE")
            decoders(blocks, decorate, args, model, folder, data, control)
            report["nativeDecoders"] = ["lightvae-fp16", "audio-fp32"]
    return bind


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path, help="local adapter job JSON")
    parser.add_argument("output", type=Path, help="new MP4 path")
    parser.add_argument("--capture", type=Path, help="new folder for numerical comparison")
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--loop-only", action="store_true", help="use adapter decoders")
    parser.add_argument("--mib", type=int, default=11000)
    parser.add_argument("--engine", type=Path, default=ROOT / "runtime/tmp/h3-native/huiyu-h3.exe")
    args = parser.parse_args()
    start = time.perf_counter()
    os.environ["HUIYU_INFERENCE_MEMORY"] = "offload"
    worker = adapter()
    job = json.loads(args.job.read_text(encoding="utf-8-sig"))
    if job["input"]["modelId"] != "minimax-h3-ref2va":
        raise ValueError("only minimax-h3-ref2va is supported")
    if args.output.exists() or args.output.suffix != ".mp4":
        raise ValueError("select a new MP4 output")
    if args.capture:
        args.capture.mkdir()
    job["outputPath"] = str(args.output.absolute())
    control = worker.lifecycle.JobControl(job["id"], sys.stdout, worker.emit)
    model = Path(job["modelDir"])
    worker.contract.validate(job)
    with tempfile.TemporaryDirectory(prefix="huiyu-ref2va-") as directory:
        folder = Path(directory)
        proc = None
        if not args.baseline:
            # SHA verification overlaps the adapter's setup and encoding. The
            # native worker cannot touch CUDA until the input packet is ready.
            command = [args.engine, model, folder / "input", folder / "output", str(args.mib), "1", "wait"]
            proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    encoding="utf-8", text=True)
        try:
            worker.generate(job, control, None, ref2va_hook=install(worker, args, model, folder, proc))
        finally:
            if proc is not None:
                if proc.poll() is None:
                    proc.kill()
                proc.wait()
                proc.stdin.close()
                proc.stdout.close()
    print(f"adapter_s={time.perf_counter()-start:.4f}", file=sys.stderr)


if __name__ == "__main__":
    main()
