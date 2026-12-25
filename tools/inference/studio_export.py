"""Local assembly for frozen, ordered studio shot versions. Protocol uses one JSON object per line."""
import io
import json
import math
import os
from pathlib import Path
import sys
import time

# Frozen media must be self-contained; playlist demuxers can request other files.
MEDIA_FORMATS = "mov,matroska,webm,avi,mpegts,mpeg,m4v,asf,wav,w64,mp3,flac,ogg,aac,aiff"
ENCODE = ["-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", "-threads", "4"]
NVENC = ["-c:v", "h264_nvenc", "-preset", "p6", "-pix_fmt", "nv12", "-rc", "vbr", "-cq", "24", "-b:v", "0"]
PRIVATE_OUTPUT = ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart"]
LOCAL = ["-protocol_whitelist", "file,pipe"]
MEDIA = [*LOCAL, "-format_whitelist", MEDIA_FORMATS]
VIDEO_FIELDS = ("codec_name", "profile", "level", "codec_tag_string", "width", "height", "pix_fmt",
                "sample_aspect_ratio", "time_base", "avg_frame_rate", "r_frame_rate", "field_order",
                "color_range", "color_space", "color_transfer", "color_primaries", "chroma_location",
                "extradata_size", "extradata_hash")
AUDIO_FIELDS = ("codec_name", "codec_tag_string", "profile", "sample_rate", "channels", "channel_layout",
                "sample_fmt", "time_base", "extradata_hash")


class ExportError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _assets():
    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    import studio_export_assets
    return studio_export_assets


class Session:
    def __init__(self, task_id, emit):
        import threading
        self.id = task_id
        self.emit = emit
        self.cancelled = threading.Event()
        self.deadline = time.monotonic() + 4 * 60 * 60
        self.value = 0.0
        self.last = None
        self._progress_lock = threading.Lock()

    def check(self):
        if self.cancelled.is_set():
            raise ExportError("STUDIO_EXPORT_CANCELLED", "整片导出已取消。")
        if time.monotonic() > self.deadline:
            raise ExportError("STUDIO_EXPORT_TIMEOUT", "整片导出已超过四小时。")

    def progress(self, stage, index, total, value):
        self.check()
        with self._progress_lock:
            self.value = max(self.value, min(.999, max(0., value)))
            update = (stage, index, total, round(self.value, 4))
            if update != self.last:
                self.emit("progress", stage=stage, index=index, total=total, value=update[-1])
                self.last = update

    def run(self, args, cwd, progress=None, ffmpeg=False, tick=None, report_frames=False):
        import subprocess
        import tempfile
        self.check()
        if ffmpeg:
            args = [*args[:1], "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror",
                    "-progress", "pipe:1", "-nostats", *args[1:]]
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        # A file-backed pipe cannot stall an encoder that writes diagnostics or
        # frame progress faster than its supervisor. No shell interprets user paths.
        with tempfile.TemporaryFile() as errors, tempfile.NamedTemporaryFile(dir=cwd, delete=False) as out:
            output = Path(out.name)
            process = None
            try:
                process = subprocess.Popen(args, cwd=cwd, stdin=subprocess.DEVNULL, stdout=out,
                                           stderr=errors, creationflags=flags)
                with output.open("rb") as observed:
                    line_buffer = b""
                    next_tick = 0.0
                    while process.poll() is None:
                        self.check()
                        if tick is not None and time.monotonic() >= next_tick:
                            tick()
                            next_tick = time.monotonic() + .7
                        if progress is not None:
                            chunk = observed.read(64 * 1024)
                            if chunk:
                                lines = (line_buffer + chunk).split(b"\n")
                                line_buffer = lines.pop()
                                for line in lines:
                                    key, _, raw = line.strip().partition(b"=")
                                    if key == b"out_time_us" and raw.isdigit():
                                        progress(int(raw) / 1_000_000)
                        # Wake immediately on exit, even for short probes and remuxes.
                        try:
                            process.wait(timeout=.12)
                        except subprocess.TimeoutExpired:
                            pass
                self.check()
                if process.returncode:
                    end = errors.seek(0, 2)
                    errors.seek(max(0, end - 2400))
                    reason = errors.read().decode("utf-8", "replace").strip()
                    raise ExportError("STUDIO_EXPORT_TOOL_FAILED", f"{Path(args[0]).name} 退出（{process.returncode}）。{reason}")
                if ffmpeg:
                    return _decoded_frames(output) if report_frames else b""
                if output.stat().st_size > 4 * 1024 * 1024:
                    raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "媒体探针结果过大。")
                return output.read_bytes()
            finally:
                if process is not None and process.poll() is None:
                    process.kill()
                    process.wait()
                out.close()
                output.unlink(missing_ok=True)


def _decoded_frames(report):
    # The tool writes this progress file itself. Read only the last block so
    # long exports don't retain their entire progress log.
    budget = 16 * 1024
    with report.open("rb") as stream:
        length = stream.seek(0, 2)
        stream.seek(max(0, length - budget))
        lines = stream.read(budget).splitlines()
    if not lines or lines[-1].strip() != b"progress=end":
        return None
    for line in reversed(lines[:-1]):
        key, _, value = line.strip().partition(b"=")
        if key == b"progress":
            break
        if key == b"frame":
            frames = value.strip()
            return int(frames) if len(frames) <= 12 and frames.isdigit() else None
    return None


def binaries():
    import shutil
    ffmpeg = shutil.which(os.environ.get("HUIYU_NATIVE_FFMPEG") or "ffmpeg")
    if not ffmpeg:
        raise ExportError("STUDIO_EXPORT_FFMPEG_MISSING", "找不到 FFmpeg，请安装本机 FFmpeg 或设置 HUIYU_NATIVE_FFMPEG。")
    explicit = os.environ.get("HUIYU_NATIVE_FFPROBE")
    sibling = Path(ffmpeg).with_name("ffprobe.exe" if os.name == "nt" else "ffprobe")
    ffprobe = shutil.which(explicit) if explicit else (str(sibling) if sibling.is_file() else shutil.which("ffprobe"))
    if not ffprobe:
        raise ExportError("STUDIO_EXPORT_FFPROBE_MISSING", "找不到 ffprobe，请安装同套 FFmpeg 工具。")
    return ffmpeg, ffprobe


def probe(session, tools, path, work, count=False):
    argv = [tools[1], "-v", "error", "-protocol_whitelist", "file,pipe", "-format_whitelist", MEDIA_FORMATS]
    if count:
        argv += ["-count_frames"]
    argv += ["-show_streams", "-show_format", "-show_data_hash", "sha256", "-of", "json", str(path)]
    return json.loads(session.run(argv, work))


def _frac(*args):
    from fractions import Fraction
    return Fraction(*args)


def fraction(value):
    try:
        return _frac(str(value).replace(":", "/"))
    except (ValueError, ZeroDivisionError):
        return _frac(0)


def nearest(value):
    return math.floor(value + _frac(1, 2))


def length(stream):
    ticks = fraction(stream.get("duration_ts"))
    timebase = fraction(stream.get("time_base"))
    return ticks * timebase if ticks > 0 and timebase > 0 else fraction(stream.get("duration"))


def video_streams(document):
    return [s for s in document.get("streams", []) if s.get("codec_type") == "video"
            and not s.get("disposition", {}).get("attached_pic")]


def audio_streams(document):
    return [s for s in document.get("streams", []) if s.get("codec_type") == "audio"]


def rate(stream):
    value = fraction(stream.get("avg_frame_rate")) or fraction(stream.get("r_frame_rate"))
    if not (0 < value <= 240):
        raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "视频帧率无法用于时间线。")
    return value


def rotation(stream):
    side = next((entry.get("rotation") for entry in stream.get("side_data_list", []) if "rotation" in entry), 0)
    return nearest(fraction(side)) % 360


def display_size(stream):
    w, h = int(stream.get("width") or 0), int(stream.get("height") or 0)
    if not w or not h or w * h > 8192 ** 2:
        raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "视频画幅无效或超过可解码尺寸。")
    sar = fraction(stream.get("sample_aspect_ratio")) or _frac(1)
    w = max(2, 2 * nearest(_frac(w, 2) * sar))
    h = max(2, 2 * nearest(_frac(h, 2)))
    return (h, w) if rotation(stream) in (90, 270) else (w, h)


def signature(stream, fields):
    return tuple(stream.get(k) for k in fields)


def num_frames(stream):
    n = stream.get("nb_frames")
    return int(n) if n and str(n).isdigit() else 0


def can_copy_video(clips):
    first = clips[0]["video"]
    if first.get("codec_name") not in ("h264", "hevc", "mpeg4", "av1") or not first.get("extradata_hash"):
        return False
    expected = signature(first, VIDEO_FIELDS)
    for clip in clips:
        stream = clip["video"]
        n = num_frames(stream)
        if (signature(stream, VIDEO_FIELDS) != expected or rotation(stream) != rotation(first)
                or n < 1 or abs(_frac(n, 1) / rate(stream) - clip["duration"]) > _frac(1, 1000)
                or abs(fraction(stream.get("start_time"))) > _frac(1, 1000)):
            return False
    return True


def can_copy_audio(clips):
    first = clips[0]["audio"]
    if not first or first.get("codec_name") not in ("aac", "alac", "mp3", "ac3", "eac3"):
        return False
    expected = signature(first, AUDIO_FIELDS)
    return all(not clip["override"] and clip["audio"] and signature(clip["audio"], AUDIO_FIELDS) == expected
               and abs(length(clip["audio"]) - clip["duration"]) <= _frac(1, 1000)
               and abs(fraction(clip["audio"].get("start_time"))) < _frac(1, 1000) for clip in clips)


def read_clip(session, tools, work, video_path, audio_path):
    document = probe(session, tools, video_path, work)
    streams = video_streams(document)
    if len(streams) != 1:
        raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "每个分镜需有一条可播放的视频流。")
    video = streams[0]
    duration = length(video) or fraction(document.get("format", {}).get("duration"))
    if duration <= 0 or duration > 24 * 60 * 60:
        raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "视频缺少可用时长。")
    pictures = display_size(video)
    tracks = audio_streams(probe(session, tools, audio_path, work)) if audio_path else audio_streams(document)
    if audio_path and not tracks:
        raise ExportError("STUDIO_EXPORT_INVALID_AUDIO", "所绑定配音没有可播放的音频流。")
    return {"path": video_path, "audioPath": audio_path or video_path, "override": bool(audio_path),
            "video": video, "audio": tracks[0] if tracks else None, "duration": duration, "display": pictures}


def frame_filter(clip, canvas, fps, target_frames):
    w, h = canvas
    source_w, source_h = clip["display"]
    factor = min(_frac(w, source_w), _frac(h, source_h))
    fit_w = min(w, max(2, 2 * nearest(source_w * factor / 2)))
    fit_h = min(h, max(2, 2 * nearest(source_h * factor / 2)))
    filters = []
    if clip["video"].get("color_transfer") in ("smpte2084", "arib-std-b67"):
        filters += ["zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709",
                    "tonemap=hable", "zscale=t=bt709:m=bt709:r=tv"]
    if clip["video"].get("field_order") not in (None, "unknown", "progressive"):
        filters.append("bwdif=mode=send_frame")
    filters += ["setpts=PTS-STARTPTS", f"fps=fps={fps}:round=near",
                f"scale={fit_w}:{fit_h}:flags=lanczos", "setsar=1", f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2",
                "tpad=stop_mode=clone:stop_duration=1", f"trim=end_frame={target_frames}"]
    return ",".join(filters)


def concat_list(work, name, files, durations=None):
    # Only host-generated relative names enter a concat script. Original aliases
    # and user path characters never become directives or protocols.
    lines = ["ffconcat version 1.0"]
    for index, file in enumerate(files):
        relative = Path(file).relative_to(work).as_posix()
        if any(not (c.isascii() and (c.isalnum() or c in "-_./")) for c in relative):
            raise ExportError("STUDIO_EXPORT_INVALID_PATH", "导出暂存文件名无效。")
        lines.append(f"file '{relative}'")
        if durations:
            lines.append(f"duration {float(durations[index]):.9f}")
    target = work / name
    target.write_text("\n".join(lines) + "\n", encoding="ascii")
    return target


def import_cpu_runtime():
    try:
        import torch
        import numpy
        from PIL import Image
    except ImportError as error:
        raise ExportError("STUDIO_EXPORT_RUNTIME_MISSING", "神经网络超分需要绘遇独立图像 Python 中的 PyTorch、NumPy 和 Pillow。") from error


class Enhancement:
    """Real-ESRGAN AnimeVideo and RIFE v4.6, both explicitly on CPU."""
    def __init__(self, model_root, upscale, interpolate):
        assets = _assets()
        self.root = model_root
        self.net = None
        self.threads = min(4, os.cpu_count() or 1)
        if upscale:
            if not assets.checked_files(model_root, {assets.SR_FILE: assets.SR_SHA}):
                raise ExportError("STUDIO_EXPORT_MODELS_MISSING", "缺少经过校验的 Real-ESRGAN AnimeVideo 权重，请准备导出增强组件。")
            self.net = self._network(assets.SR_FILE)
        self.rife = interpolate and os.name == "nt" and assets.checked_files(model_root, assets.RIFE)
        self.interpolator = ("rife-v4.6-cpu" if self.rife else "ffmpeg-minterpolate") if interpolate else "none"
        self.upscaler = "realesr-animevideov3-cpu" if upscale else "none"

    def _network(self, sr_file):
        import torch
        from torch import nn
        torch.set_num_threads(self.threads)
        # Original AnimeVideo v3 is the compact SRVGG network: 17 convolutions
        # with channel-wise PReLU, pixel shuffle x4 and nearest-neighbour residual.
        class AnimeVideo(nn.Module):
            def __init__(self):
                super().__init__()
                ops = []
                for layer in range(17):
                    ops += [nn.Conv2d(3 if layer == 0 else 64, 64, 3, padding=1), nn.PReLU(64)]
                ops.append(nn.Conv2d(64, 48, 3, padding=1))
                self.body = nn.Sequential(*ops)

            def forward(self, x):
                learned = nn.functional.pixel_shuffle(self.body(x), 4)
                residual = nn.functional.interpolate(x, scale_factor=4, mode="nearest")
                return nn.functional.avg_pool2d(learned.add_(residual), 2)
        net = AnimeVideo().cpu().eval()
        weight = torch.load(self.root / sr_file, map_location="cpu", weights_only=True)
        net.load_state_dict(weight["params"], strict=True)
        return net.to(memory_format=torch.channels_last)

    def upscale(self, files, destination, session, update):
        import numpy as np
        from PIL import Image
        import torch
        destination.mkdir()
        core, halo = 192, 18
        with torch.inference_mode():
            for position, path in enumerate(files):
                session.check()
                with Image.open(path) as source:
                    rgb = np.array(source.convert("RGB"))
                h, w = rgb.shape[:2]
                frame = np.empty((h * 2, w * 2, 3), dtype=np.uint8)
                for top in range(0, h, core):
                    for left in range(0, w, core):
                        session.check()
                        bottom, right = min(top + core, h), min(left + core, w)
                        y0, x0 = max(0, top - halo), max(0, left - halo)
                        patch = rgb[y0:min(h, bottom + halo), x0:min(w, right + halo)]
                        tensor = torch.from_numpy(np.ascontiguousarray(patch)).permute(2, 0, 1).unsqueeze(0)
                        tensor = tensor.to(dtype=torch.float32, memory_format=torch.channels_last).div_(255)
                        out = self.net(tensor)[0, :, 2*(top-y0):2*(bottom-y0), 2*(left-x0):2*(right-x0)]
                        frame[top*2:bottom*2, left*2:right*2] = out.clamp_(0, 1).mul_(255).round_().byte().permute(1, 2, 0).numpy()
                with Image.fromarray(frame) as image:
                    image.save(destination / f"{position+1:08d}.png", compress_level=1)
                update((position + 1) / len(files))

    def interpolate(self, session, tools, source, target, n, fps, work, update):
        import shutil
        target.mkdir()
        if n == 1:
            file = next(source.glob("*.png"))
            for i in range(1, 3):
                shutil.copyfile(file, target / f"{i:08d}.png")
            return
        if self.rife:
            argv = [str(self.root / "rife-ncnn-vulkan.exe"), "-g", "-1", "-j", f"1:{self.threads}:1",
                    "-m", str(self.root / "rife-v4.6"), "-i", str(source), "-o", str(target),
                    "-n", str(2*n), "-f", "%08d.png"]
            session.run(argv, work, tick=lambda: update(min(.99, len(list(target.glob("*.png"))) / (2*n))))
        else:
            # Padding supplies the look-ahead at each individual shot's edges.
            # Its exact output length is fixed before the next shot is visited.
            vf = (f"tpad=start_mode=clone:start=2:stop_mode=clone:stop=3,"
                  f"minterpolate=fps={fps*2}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir,"
                  f"trim=start_frame=4:end_frame={4+2*n},setpts=PTS-STARTPTS")
            session.run([tools[0], "-filter_threads", str(self.threads), "-framerate", str(fps),
                         "-i", str(source / "%08d.png"), "-vf", vf, "-threads", "2",
                         "-frames:v", str(2*n), str(target / "%08d.png")], work,
                        progress=lambda sec: update(min(.99, sec * float(fps) / n)), ffmpeg=True)

    @staticmethod
    def sequence(directory, count):
        files = sorted(directory.glob("*.png"))
        if len(files) != count:
            raise ExportError("STUDIO_EXPORT_MISSING_FRAMES", f"分镜增强输出了 {len(files)} 帧，预期 {count} 帧。")
        # FFmpeg image2 numbering begins at 1; the pinned RIFE CLI does too.
        if any(path.name != f"{i:08d}.png" for i, path in enumerate(files, 1)):
            raise ExportError("STUDIO_EXPORT_MISSING_FRAMES", "分镜增强帧序号不连续。")
        return files


def local_path(value, exists=True):
    if not isinstance(value, str) or not value or "\0" in value or "\n" in value or "\r" in value:
        raise ExportError("STUDIO_EXPORT_INVALID_PATH", "导出需要本地绝对路径。")
    path = Path(value)
    if not path.is_absolute():
        raise ExportError("STUDIO_EXPORT_INVALID_PATH", "导出需要本地绝对路径。")
    if exists and not path.is_file():
        raise ExportError("STUDIO_EXPORT_MISSING_MEDIA", "冻结分镜的本地原件不可用。")
    return path.resolve(strict=exists)


def request(value):
    shots, options = value.get("shots"), value.get("options")
    if value.get("op") != "compose" or not isinstance(shots, list) or not 1 <= len(shots) <= 256:
        raise ExportError("STUDIO_EXPORT_INVALID_INPUT", "需要按时间线排序的分镜列表。")
    keys = {"upscale", "interpolate", "useShotAudio"}
    if (not isinstance(options, dict) or options.keys() not in (keys, keys | {"preferNvenc"})
            or any(type(v) is not bool for v in options.values())):
        raise ExportError("STUDIO_EXPORT_INVALID_INPUT", "导出选项必须明确指定超分、插帧和分镜配音。")
    paths = []
    for shot in shots:
        if not isinstance(shot, dict):
            raise ExportError("STUDIO_EXPORT_INVALID_INPUT", "分镜输入格式无效。")
        audio = shot.get("audioPath") if options["useShotAudio"] else None
        paths.append((local_path(shot.get("videoPath")), local_path(audio) if audio is not None else None))
    target = local_path(value.get("outputPath"), False)
    if (Path(value["outputPath"]).is_symlink() or target.suffix.lower() != ".mp4"
            or not target.parent.is_dir() or target.exists()):
        raise ExportError("STUDIO_EXPORT_INVALID_OUTPUT", "导出目标需要是私有目录内尚未使用的 MP4 路径。")
    models = local_path(value["modelsRoot"], False) / _assets().NAME if value.get("modelsRoot") else None
    return paths, options, target, models


class NvencUnavailable(ExportError):
    pass


def encode_video(session, work, args, encoder, output, progress):
    try:
        session.run([*args, *encoder, *PRIVATE_OUTPUT, str(output)], work, ffmpeg=True, progress=progress)
    except ExportError as exc:
        # An encoder name can also occur in a muxer error. Only retry a
        # failure attributed to NVENC, never a write error or cancellation.
        diagnostic = str(exc).lower()
        if (encoder is NVENC and exc.code == "STUDIO_EXPORT_TOOL_FAILED"
                and any(key in diagnostic for key in ("[h264_nvenc @", "unknown encoder 'h264_nvenc'",
                                                       "nvencodeapi", "nvcuda.dll", "libcuda.so",
                                                       "h264_nvenc] error while opening encoder"))
                and "no space left" not in diagnostic):
            raise NvencUnavailable(exc.code, str(exc)) from exc
        raise


def staged_video(session, tools, work, clip, i, canvas, fps, count, copy, audio_copy, enhance, interpolate, update, encoder):
    import tempfile
    output = work / f"video-{i:04d}.mp4"
    source = [tools[0], *MEDIA, "-i", str(clip["path"]), "-map", f"0:{clip['video']['index']}"]
    if copy:
        tracks = ["-map", f"0:{clip['audio']['index']}", "-c:a", "copy"] if audio_copy else ["-an"]
        session.run([*source, *tracks, "-c:v", "copy", *PRIVATE_OUTPUT, str(output)], work,
                    ffmpeg=True, progress=lambda sec: update("copy", min(1, sec / float(clip["duration"]))))
        return output
    vf = frame_filter(clip, canvas, fps, count)
    if enhance.net is None and not interpolate:
        encode_video(session, work, [*source, "-an", "-filter_threads", "2", "-vf", vf, "-frames:v", str(count)],
                     encoder, output, lambda sec: update("normalize", min(1, sec / float(clip["duration"]))))
        return output
    # Only one shot's frame sequence exists at a time. Enhancement stays on CPU.
    with tempfile.TemporaryDirectory(prefix="frames-", dir=work) as directory:
        temporary = Path(directory)
        frames = temporary / "source"
        frames.mkdir()
        session.run([*source, "-an", "-filter_threads", "2", "-vf", vf, "-frames:v", str(count),
                     "-pix_fmt", "rgb24", "-threads", "2", "-compression_level", "1",
                     str(frames / "%08d.png")], work, ffmpeg=True,
                    progress=lambda sec: update("decode", min(.1, .1 * sec / float(clip["duration"]))))
        pictures = enhance.sequence(frames, count)
        if interpolate:
            next_frames = temporary / "interpolated"
            share = .4 if enhance.net is not None else .8
            enhance.interpolate(session, tools, frames, next_frames, count, fps, work,
                                lambda x: update("interpolate", .1 + share * x))
            count *= 2
            fps *= 2
            frames = next_frames
            pictures = enhance.sequence(frames, count)
        if enhance.net is not None:
            next_frames = temporary / "enlarged"
            start = .5 if interpolate else .1
            enhance.upscale(pictures, next_frames, session, lambda x: update("upscale", start + (.9-start)*x))
            frames = next_frames
        encode_video(session, work, [tools[0], "-framerate", str(fps), "-i", str(frames / "%08d.png"),
                     "-an", "-frames:v", str(count)], encoder, output,
                     lambda sec: update("encode", min(1, .9 + .1*sec/float(clip["duration"]))))
    return output


def staged_audio(session, tools, work, clip, i, samples):
    target = work / f"audio-{i:04d}.wav"
    offset = 0
    if clip["audio"]:
        input_args = [*MEDIA, "-i", str(clip["audioPath"]), "-map", f"0:{clip['audio']['index']}"]
        if not clip["override"]:
            offset = nearest((fraction(clip["audio"].get("start_time")) - fraction(clip["video"].get("start_time"))) * 48000)
    else:
        input_args = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
    sync = f"adelay={min(samples, offset)}S:all=1," if offset > 0 else (
        f"atrim=start_sample={-offset},asetpts=PTS-STARTPTS," if offset < 0 else "")
    vf = ("asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo," + sync +
          f"apad,atrim=end_sample={samples},asetpts=N/SR/TB")
    session.run([tools[0], *input_args, "-vn", "-af", vf, "-c:a", "pcm_s16le", str(target)], work, ffmpeg=True)
    return target


class _VideoDecodeGap(ExportError):
    pass


def short_shot_timing(clips, lengths, fps, copy, encoder):
    # libx264 can emit a one- or two-frame shot with DTS == PTS while
    # longer shots with the same header start two frame periods earlier.
    # Only touch those short packets on an exact constant-rate timeline.
    if not copy and encoder is not ENCODE:
        return []
    short = []
    start = 0
    for clip, duration in zip(clips, lengths):
        count = duration * fps
        stream = clip["video"]
        if count.denominator != 1:
            return []
        if copy and (stream.get("codec_name") != "h264" or stream.get("has_b_frames") != 2
                     or stream.get("start_pts") != 0 or num_frames(stream) != count
                     or fraction(stream.get("r_frame_rate")) != fps):
            return []
        if count <= 2:
            short.append(f"between(N,{start},{start + int(count) - 1})")
        start += int(count)
    if not short or len(short) == len(clips):
        return []
    # setts also replaces PTS unless explicitly preserved. Leave every
    # other DTS intact; never change the compressed media or presentation.
    match = f"eq(DTS,PTS)*eq(DTS,N*DURATION)*({'+'.join(short)})"
    return ["-bsf:v", f"setts=pts=PTS:dts='if({match},DTS-2*DURATION,DTS)'"]


def verify(session, tools, work, output, size, fps, frames, duration, audio, on_progress):
    # FFprobe reads track metadata. The strict full decode below also counts
    # its passthrough video frames, including the tail, in a single pass.
    tracks = probe(session, tools, output, work)
    videos, audios = video_streams(tracks), audio_streams(tracks)
    if len(videos) != 1 or len(audios) != int(audio):
        raise ExportError("STUDIO_EXPORT_VERIFY_FAILED", "导出视频或音轨数量与分镜清单不一致。")
    v = videos[0]
    measured = length(v)
    size_ok = (v.get("width"), v.get("height")) == size
    if not size_ok or abs(float(rate(v) - fps)) > .05 or abs(measured-duration) > 1/fps:
        # With a short final shot the same DTS gap can inflate the decode
        # duration without tripping the muxer's monotonicity check.
        gap = (size_ok and measured == duration and num_frames(v) == frames
               and fraction(v.get("avg_frame_rate")) * (frames + 2) == fps * frames)
        error = _VideoDecodeGap if gap else ExportError
        raise error("STUDIO_EXPORT_VERIFY_FAILED", "成片的实际画幅、帧数、帧率或时长与冻结时间线不一致。")
    if audios and abs(length(audios[0]) - duration) > max(_frac(1024, 48000), 1/fps):
        raise ExportError("STUDIO_EXPORT_VERIFY_FAILED", "成片的音轨时长与视频时间线不一致。")
    decoded = session.run(
        [tools[0], *MEDIA, "-err_detect", "explode", "-i", str(output), "-map", f"0:{v['index']}",
         "-map", "0:a:0?", "-vsync", "0", "-f", "null", "-"],
        work, ffmpeg=True, progress=lambda sec: on_progress(min(1, sec / float(duration))), report_frames=True,
    )
    if decoded is None:
        # Older tools may omit a terminal counter. They must still pass strict
        # decoding, and the original frame-count probe remains authoritative.
        counted = video_streams(probe(session, tools, output, work, count=True))
        decoded = counted[0].get("nb_read_frames") if len(counted) == 1 else None
    if str(decoded) != str(frames):
        raise ExportError("STUDIO_EXPORT_VERIFY_FAILED", "成片的实际画幅、帧数、帧率或时长与冻结时间线不一致。")
    return {"width": size[0], "height": size[1], "frames": frames, "fps": float(fps),
            "frameRate": str(fps), "duration": float(measured), "hasAudio": bool(audios),
            "videoCodec": v["codec_name"], "audioCodec": audios[0]["codec_name"] if audios else None}


def compose(session, data):
    started = time.monotonic()
    paths, options, target, models = request(data)
    tools = binaries()
    encoder = NVENC if options.get("preferNvenc") else ENCODE
    try:
        meta = assemble(session, paths, options, target, models, tools, encoder)
    except NvencUnavailable:
        # A concat must not mix encoder headers. All partials were private and
        # have been discarded. Keep the same task, deadline and frozen inputs.
        session.progress("fallback", 1, len(paths), session.value)
        meta = assemble(session, paths, options, target, models, tools, ENCODE)
    meta["exportSeconds"] = round(time.monotonic() - started, 3)
    return {"outputPath": data["outputPath"], "metadata": meta}


def assemble(session, paths, options, target, models, tools, encoder):
    import concurrent.futures
    import hashlib
    import tempfile
    total = len(paths)
    with tempfile.TemporaryDirectory(prefix=".huiyu-export-", dir=target.parent) as temporary:
        work = Path(temporary)
        if total <= 1:
            clips = []
            for n, (video, audio) in enumerate(paths, 1):
                session.progress("probe", n, total, .05*(n-1)/total)
                clips.append(read_clip(session, tools, work, video, audio))
        else:
            # Probe multiple frozen shots concurrently while preserving exact shot order.
            session.progress("probe", 1, total, 0.0)
            clips = [None] * total
            completed = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, total)) as pool:
                future_map = {
                    pool.submit(read_clip, session, tools, work, video, audio): idx
                    for idx, (video, audio) in enumerate(paths)
                }
                for future in concurrent.futures.as_completed(future_map):
                    idx = future_map[future]
                    clips[idx] = future.result()
                    completed += 1
                    session.progress("probe", completed, total, .05 * completed / total)
        enhance = Enhancement(models, options["upscale"], options["interpolate"])
        copy = not options["upscale"] and not options["interpolate"] and can_copy_video(clips)
        wanted_audio = any(clip["audio"] for clip in clips)
        direct_audio = bool(copy and wanted_audio and can_copy_audio(clips))
        base_fps, canvas = rate(clips[0]["video"]), clips[0]["display"]
        final_fps = base_fps * (2 if options["interpolate"] else 1)
        size = (clips[0]["video"]["width"], clips[0]["video"]["height"]) if copy else tuple(
            x * (2 if options["upscale"] else 1) for x in canvas)
        if size[0]*size[1] > 8192**2:
            raise ExportError("STUDIO_EXPORT_INVALID_MEDIA", "整片画布超过可编码尺寸。")
        lengths, videos, audio, frames, elapsed, samples = [], [], [], 0, _frac(0), 0
        frame_remainder = _frac(0)
        for i, clip in enumerate(clips, 1):
            def progress(stage, relative):
                session.progress(stage, i, total, .05 + .80*(i-1 + .95*relative)/total)
            progress("copy" if copy else "normalize", 0)
            if copy:
                count = num_frames(clip["video"])
            else:
                ideal = clip["duration"] * base_fps
                if ideal < 3:
                    # Keep tiny segments unchanged. Cutting a three-frame H.264
                    # segment to two can overlap decode timestamps at the join.
                    count = max(1, nearest(ideal))
                else:
                    # Carry fractional frames so cuts round on the first shot's
                    # clock instead of accumulating a new error for every shot.
                    exact = ideal + frame_remainder
                    count = nearest(exact)
                    frame_remainder = exact - count
            duration = clip["duration"] if copy else _frac(count, 1)/base_fps
            videos.append(staged_video(session, tools, work, clip, i, canvas, base_fps, count, copy, direct_audio,
                                       enhance, options["interpolate"], progress, encoder))
            lengths.append(duration)
            elapsed += duration
            frames += count * (2 if options["interpolate"] else 1)
            if wanted_audio and not direct_audio:
                progress("audio", 1)
                cumulative_samples = nearest(elapsed * 48000)
                audio.append(staged_audio(session, tools, work, clip, i, cumulative_samples-samples))
                samples = cumulative_samples
        session.progress("concat", total, total, .85)
        video_list = concat_list(work, "video.ffconcat", videos, lengths)
        def mux(output, preserve_timestamps, timing):
            # With the original audio still in the segments the first AAC
            # packet can start before zero. Keep the video's own zero origin.
            inputs = ["-copyts"] if preserve_timestamps else []
            inputs += [*LOCAL, "-f", "concat", "-safe", "1", "-i", str(video_list)]
            if audio:
                audio_list = concat_list(work, "audio.ffconcat", audio)
                inputs += [*LOCAL, "-f", "concat", "-safe", "1", "-i", str(audio_list)]
                sound = ["-map", "1:a:0", "-c:a", "aac", "-b:a", "192k"]
            else:
                sound = ["-map", "0:a:0", "-c:a", "copy"] if direct_audio else ["-an"]
            session.run([tools[0], *inputs, "-map", "0:v:0", "-c:v", "copy", *timing, *sound, *PRIVATE_OUTPUT, str(output)],
                        work, ffmpeg=True, progress=lambda sec: session.progress("concat", total, total, .85+.06*min(1, sec/float(elapsed))))
        output = work / "movie.mp4"
        preserve_timestamps, timing = False, []
        # At most one AAC realignment and one short-shot remux. Reuse the
        # staged video and the original session's deadline and cancellation.
        while True:
            joined = False
            try:
                mux(output, preserve_timestamps, timing)
                joined = True
                session.progress("verify", total, total, .92)
                meta = verify(session, tools, work, output, size, final_fps, frames, elapsed, wanted_audio,
                              lambda x: session.progress("verify", total, total, .93+.06*x))
                break
            except ExportError as exc:
                reason = str(exc).lower()
                dts = not joined and exc.code == "STUDIO_EXPORT_TOOL_FAILED" and "non-monotonic dts" in reason
                if dts and direct_audio:
                    # AAC priming packets can overlap at a cut even with matching stream metadata.
                    direct_audio = False
                    offset = _frac(0)
                    for i, (clip, duration) in enumerate(zip(clips, lengths), 1):
                        session.progress("audio", i, total, session.value)
                        offset += duration
                        end = nearest(offset * 48000)
                        audio.append(staged_audio(session, tools, work, clip, i, end-samples))
                        samples = end
                    output = work / "aligned.mp4"
                    preserve_timestamps = True
                    continue
                video_dts = dts and ("vost#0:0" in reason or "stream 0:0" in reason)
                tail = isinstance(exc, _VideoDecodeGap) and lengths[-1] * final_fps in (1, 2)
                if timing or not (video_dts or tail) or options["upscale"] or options["interpolate"]:
                    raise
                timing = short_shot_timing(clips, lengths, final_fps, copy, encoder)
                if not timing:
                    raise
                output = work / "retimed.mp4"
        digest = hashlib.sha256()
        with output.open("rb") as media:
            for block in iter(lambda: media.read(1024*1024), b""):
                session.check()
                digest.update(block)
        meta.update(sha256=digest.hexdigest(), bytes=output.stat().st_size, shotCount=total,
                    videoMode="stream-copy" if copy else "encode", audioMode="stream-copy" if direct_audio else
                    ("aligned-aac" if wanted_audio else "none"), upscaler=enhance.upscaler, interpolator=enhance.interpolator,
                    videoEncoder=None if copy else encoder[1],
                    device="cuda" if not copy and encoder is NVENC else "cpu")
        session.check()
        # Both paths are on the same volume. Publication never replaces a file,
        # even when two host operations accidentally name the same destination.
        (os.rename if os.name == "nt" else os.link)(output, target)
        return meta


def main():
    import argparse
    import threading
    parser = argparse.ArgumentParser()
    parser.add_argument("--serve", action="store_true", required=True)
    parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    # This private duplicate avoids holding Python's standard buffered stdin during interpreter shutdown.
    channel = io.BufferedReader(io.FileIO(os.dup(sys.stdin.fileno()), "rb"))
    task_id = ""
    def emit(event, **payload):
        print(json.dumps({"id":task_id, "event":event, **payload}, ensure_ascii=False, separators=(",", ":")), flush=True)
    try:
        line = channel.readline(2*1024*1024+1)
        if len(line) > 2*1024*1024:
            raise ExportError("STUDIO_EXPORT_INVALID_INPUT", "导出清单过大。")
        data = json.loads(line)
        if not isinstance(data, dict) or not isinstance(data.get("id"), str) or not 1<=len(data["id"])<=200:
            raise ExportError("STUDIO_EXPORT_INVALID_INPUT", "导出编号无效。")
        task_id = data["id"]
        session = Session(task_id, emit)
        # Blocking on a Windows CRT pipe during the first NumPy/Torch DLL load
        # can deadlock the loader. A pending cancel stays queued in the pipe.
        if isinstance(data.get("options"), dict) and data["options"].get("upscale") is True:
            session.progress("dependencies", 1, len(data.get("shots") or []), 0.)
            import_cpu_runtime()
        def controls():
            while True:
                cmd = channel.readline(4097)
                if not cmd:
                    session.cancelled.set()
                    return
                try:
                    value = json.loads(cmd)
                except (UnicodeError, ValueError):
                    continue
                if isinstance(value, dict) and value.get("id") == task_id and value.get("op") == "cancel":
                    session.cancelled.set()
                    return
        threading.Thread(target=controls, daemon=True).start()
        result = compose(session, data)
        emit("result", **result)
        return 0
    except Exception as error:
        code = getattr(error, "code", "STUDIO_EXPORT_FAILED")
        emit("cancelled" if code == "STUDIO_EXPORT_CANCELLED" else "error", code=code, message=str(error)[:2000])
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
