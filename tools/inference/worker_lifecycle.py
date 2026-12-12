"""Shared resident-worker kernel and serial JSONL cancellation lifecycle.

Only the generation thread emits protocol events or touches model state. The
reader sets a per-request event; CUDA operations finish at explicit safe points.
"""
import contextlib
import gc
import importlib.util
import json
import math
import os
from pathlib import Path
import sys
import threading
import time

_SIBLING_LOCK = threading.RLock()

if sys.platform == "win32" and os.environ.get("HUIYU_INFERENCE_MEMORY") in ("auto", "offload"):
    # PyTorch's Windows mimalloc must return freed weight pages between stages,
    # rather than retaining commit while the next component is being loaded.
    os.environ.setdefault("MIMALLOC_PURGE_DELAY", "0")
    os.environ.setdefault("MIMALLOC_ARENA_EAGER_COMMIT", "0")

JSONL_LIMIT_BYTES = 2 * 1024 * 1024


@contextlib.contextmanager
def model_imports():
    # Most objects constructed by Torch/Transformers imports live for this
    # worker's lifetime. Avoid repeatedly scanning them before loading weights.
    thresholds = gc.get_threshold()
    try:
        if thresholds[0]:
            gc.set_threshold(max(8192, thresholds[0]), *thresholds[1:])
        yield
    finally:
        gc.set_threshold(*thresholds)


def emit(stream, job_id, event, **values):
    stream.write(json.dumps({"id": job_id, "event": event, **values}, ensure_ascii=False) + "\n")
    stream.flush()

def pipe_png_enabled(stream):
    return os.environ.get("HUIYU_RESULT_PNG_PIPE") == "1" and hasattr(stream, "buffer")


def store_shared_frame(image):
    """Optional private RGB(A) slot. Failure leaves the PNG paths available."""
    path = os.environ.get("HUIYU_PRIVATE_FRAME_SLOT")
    if not path or isinstance(image, bytes) or getattr(image, "info", None):
        return None
    if getattr(image, "mode", None) not in ("RGB", "RGBA"):
        return None
    try:
        import mmap
        import stat
        width, height = image.size
        channels = 3 if image.mode == "RGB" else 4
        size = width * height * channels
        if not (0 < width <= 4096 and 0 < height <= 4096 and 0 < size <= 32 * 1024 * 1024):
            return None
        fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
        with os.fdopen(fd, "r+b") as slot:
            info = os.fstat(slot.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or info.st_mode & 0o077 or info.st_size < size or info.st_nlink != 1):
                return None
            with mmap.mmap(slot.fileno(), size, access=mmap.ACCESS_WRITE) as view:
                view[:] = image.tobytes()
        return dict(version=1, width=width, height=height, channels=channels, bytes=size)
    except (OSError, ValueError, MemoryError, AttributeError):
        return None


def emit_png(stream, job_id, png, **values):
    if not 0 < len(png) <= 32 * 1024 * 1024:
        raise WorkerError("INVALID_MODEL_OUTPUT", "PNG result exceeds the transport limit")
    emit(stream, job_id, "result", pngBytes=len(png), **values)
    # Complete the frame even if a cancellation arrives during the write.
    stream.buffer.write(png)
    stream.buffer.flush()


class WorkerError(Exception):
    """Known failures shared by native workers, adapters and optional manga stages."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def load_sibling(name, *, error=None):
    """Reuse one bundled module instance without adding an import search path."""
    err_cls = error or WorkerError
    if not isinstance(name, str) or not name.isidentifier():
        raise err_cls("RUNTIME_INCOMPLETE", "Invalid bundled module name")
    path = Path(__file__).with_name(f"{name}.py").resolve()
    module_name = f"huiyu_{name}"
    with _SIBLING_LOCK:
        module = sys.modules.get(module_name)
        if module is not None:
            if Path(getattr(module, "__file__", "")).resolve() != path:
                raise err_cls("RUNTIME_INCOMPLETE", f"Bundled module belongs to another runtime: {name}")
            return module
        try:
            spec = importlib.util.spec_from_file_location(module_name, path)
            if spec is None or spec.loader is None:
                raise FileNotFoundError(path)
            module = sys.modules[module_name] = importlib.util.module_from_spec(spec)
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(module_name, None)
                raise
            return module
        except (OSError, ImportError, AttributeError) as exc:
            if error is not None:
                raise err_cls("RUNTIME_INCOMPLETE", f"Cannot load bundled {name}.py: {exc}") from exc
            raise


def clear_sibling_cache(*, keep=("worker_lifecycle",)):
    directory, kept = Path(__file__).resolve().parent, {f"huiyu_{n}" for n in keep}
    with _SIBLING_LOCK:
        for key in list(sys.modules):
            if key.startswith("huiyu_") and key not in kept:
                mod_file = getattr(sys.modules.get(key), "__file__", None)
                if mod_file and Path(mod_file).resolve().parent == directory:
                    sys.modules.pop(key, None)


def is_reparse_or_link(path):
    return path.is_symlink() or getattr(path, "is_junction", lambda: False)()


def read_json_object(path, error, *, code="MODEL_INVALID", max_bytes=None, missing_code=None):
    path = Path(path)
    if max_bytes is not None and (not path.is_file() or path.stat().st_size > max_bytes):
        raise error(missing_code or code, f"Missing/oversized JSON: {path}")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("expected object")
        return value
    except (OSError, ValueError) as exc:
        raise error(code, f"Invalid JSON: {path}: {exc}") from exc


def validate_number(data, key, default, low, high, integer=False, *, error=ValueError, code="INVALID_PARAMETER"):
    value = data.get(key, default)
    if (type(value) not in (int, float) or not math.isfinite(value)
            or not low <= value <= high or (integer and type(value) is not int)):
        msg = f"{key} must be {'an integer' if integer else 'a number'} in [{low}, {high}]"
        raise error(msg) if error is ValueError else error(code, msg)
    return value


def read_jsonl_request(stream, error, *, code="INVALID_REQUEST", limit=JSONL_LIMIT_BYTES):
    line = stream.readline(limit + 1)
    if not line:
        return None
    if len(line) > limit:
        raise error(code, "JSONL request exceeds 2 MiB")
    try:
        return json.loads(line)
    except ValueError as exc:
        raise error(code, "Expected a JSONL generation request") from exc


def open_still_image(path, error, *, code="INVALID_INPUT", mode="RGB", max_pixels=4096 * 4096,
                     format_message=None, size_message=None, decode_message=None):
    from PIL import Image, ImageOps
    try:
        with Image.open(path) as image:
            if image.format not in {"PNG", "JPEG", "WEBP"}:
                raise error(code, format_message or "Input image must be PNG, JPEG or WebP")
            if image.width * image.height > max_pixels or getattr(image, "n_frames", 1) != 1:
                raise error(code, size_message or "Input must be one still image of at most 16 megapixels")
            if mode == "RGB":
                if image.mode != "RGB":
                    ImageOps.exif_transpose(image, in_place=True)
                    return image.convert("RGB")
                oriented = ImageOps.exif_transpose(image)
                # Transposed EXIF needs convert's copy to normalize nested IFD offsets.
                untransposed = image.getexif().get(274) not in range(2, 9)
                return oriented if oriented.mode == "RGB" and untransposed else oriented.convert("RGB")
            return ImageOps.exif_transpose(image).convert(mode)
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise error(code, f"{decode_message or 'Cannot decode input image'}: {exc}") from exc


def publish_file(source, target):
    (os.rename if os.name == "nt" else os.link)(source, target)


def _failure_code(exc, known, fallback):
    if isinstance(exc, known):
        return exc.code
    torch = sys.modules.get("torch")
    if isinstance(exc, getattr(torch, "OutOfMemoryError", ())):
        return "NATIVE_OUT_OF_MEMORY"
    return fallback


def run_worker_cli(action, stream, *, fallback_code, error_types=(WorkerError,), job_id_fn=None):
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = action()
        return 0 if result is None else result
    except Exception as exc:
        code = _failure_code(exc, error_types, fallback_code)
        emit(stream, job_id_fn() if job_id_fn is not None else None, "error", code=code, message=str(exc))
        return 1


class GenerationCancelled(Exception):
    code = "ABORT_ERR"


class JobControl:
    def __init__(self, job_id, stream, emit_fn):
        import threading
        self.id, self.stream, self.emit = job_id, stream, emit_fn
        self.cancelled = threading.Event()
        self.started = time.perf_counter()
        self.trace_stages = os.environ.get("HUIYU_INFERENCE_NVTX") == "1"
        self.nvtx = None

    def check(self):
        if self.cancelled.is_set():
            raise GenerationCancelled("Native generation cancelled")

    def stage(self, name, component=None):
        self.check()
        if self.trace_stages:
            self.end_trace()
            torch = sys.modules.get("torch")
            if torch is not None and getattr(getattr(torch, "version", None), "cuda", None):
                try:
                    nvtx = torch.cuda.nvtx
                    nvtx.range_push("huiyu/" + name + ("/" + component if component else ""))
                    self.nvtx = nvtx
                except (AttributeError, RuntimeError):
                    self.trace_stages = False
        self.emit(self.stream, self.id, "stage", stage=name, **({"component": component} if component is not None else {}))

    def end_trace(self):
        if self.nvtx is not None:
            with contextlib.suppress(RuntimeError):
                self.nvtx.range_pop()
            self.nvtx = None

    def progress(self, step, total, **details):
        self.check()
        self.emit(self.stream, self.id, "progress", step=step, total=total, **details)


class Requests:
    def __init__(self, input_stream, stream, emit_fn, error):
        import queue
        import threading
        self.input_stream, self.stream, self.emit, self.error = input_stream, stream, emit_fn, error
        self.pending = queue.Queue()
        self.lock = threading.Lock()
        self.active = self.failure = None
        self.imports_ready = threading.Event()
        threading.Thread(target=self.read, name="native-requests", daemon=True).start()

    def read(self):
        try:
            while True:
                job = read_jsonl_request(self.input_stream, self.error)
                if job is None:
                    with self.lock:
                        if self.active is not None:
                            self.active.cancelled.set()
                    self.pending.put(None)
                    return
                if not isinstance(job, dict) or not isinstance(job.get("id"), str) or not job["id"]:
                    raise self.error("INVALID_REQUEST", "Each generation or cancellation needs a request id")
                with self.lock:
                    if job.get("op") == "cancel":
                        if set(job) != {"id", "op"}:
                            raise self.error("INVALID_REQUEST", "Cancellation accepts only id and op")
                        # Late cancellation of a completed job must not cancel
                        # the next request or leave an extra protocol event.
                        if self.active is not None and self.active.id == job["id"]:
                            self.active.cancelled.set()
                        continue
                    if job.get("op") != "generate" or self.active is not None:
                        raise self.error("INVALID_REQUEST", "Generate requests must wait for the previous ready event")
                    control = JobControl(job["id"], self.stream, self.emit)
                    self.active = control
                self.pending.put((job, control))
                # Do not enter another blocking stdin read during the first
                # NumPy/Torch DLL initialization. The main thread releases this
                # gate after imports; pending cancellation stays in the pipe.
                self.imports_ready.wait()
        except Exception as exc:
            with self.lock:
                self.failure = exc
                if self.active is not None:
                    self.active.cancelled.set()
            self.pending.put(exc)

    def finish(self, control):
        with self.lock:
            if self.failure is not None:
                raise self.failure
            if self.active is control:
                self.active = None


def settle_resources(cancelled):
    # Called after generate and outside the exception handler: its traceback must first release
    # the fresh pipeline, latent state and temporary wrappers. Keep the resident
    # components/adapters/text cache; no weight or model-state mutation occurs.
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is None:
        return
    for api in (torch.cuda, getattr(torch, "xpu", None)):
        if api is not None and api.is_initialized():
            if cancelled:
                api.synchronize()
            api.empty_cache()


def serve(generate, *, input_stream, stream, emit=emit, error=WorkerError, initialize, cancel_cleanup=None,
          keep_allocator=None, idle_cleanup=None):
    """Run generate(job, control, prepared); return a process exit code.

    initialize(job, imports_ready, control) releases the reader after imports and returns
    first-job preparation directly to generate, avoiding
    duplicate full-byte reads on filesystems without a reusable identity lease.
    generate owns its existing finally cleanup (TeaCache and temporary model
    wrappers). It must use control at load/inference boundaries and for each
    sampling step, and must never check cancellation after emitting result.
    Unexpected failures remain fatal: only cooperative cancellation reuses the
    model, and ready is emitted after all cancellation cleanup has completed.
    """
    import queue
    requests = Requests(input_stream, stream, emit, error)
    job_id = None
    initialized = False
    try:
        while True:
            # Only the inference thread mutates model placement. A request
            # arriving during cleanup stays in the queue until it finishes.
            if initialized and idle_cleanup is not None:
                try:
                    item = requests.pending.get(timeout=10)
                except queue.Empty:
                    idle_cleanup()
                    item = requests.pending.get()
            else:
                item = requests.pending.get()
            if item is None:
                return 0
            if isinstance(item, Exception):
                raise item
            job, control = item
            job_id = control.id
            prepared = None
            was_cancelled = False
            try:
                if not initialized:
                    try:
                        control.stage("dependencies")
                        prepared = initialize(job, requests.imports_ready.set, control)
                        initialized = True
                    finally:
                        requests.imports_ready.set()
                control.check()
                generate(job, control, prepared)
            except GenerationCancelled:
                was_cancelled = True
                if cancel_cleanup is not None:
                    cancel_cleanup()
            finally:
                control.end_trace()
            if was_cancelled or keep_allocator is None or not keep_allocator():
                settle_resources(was_cancelled)
            requests.finish(control)
            if was_cancelled:
                emit(stream, job_id, "cancelled")
            emit(stream, job_id, "ready")
    except Exception as exc:
        code = _failure_code(exc, (error, WorkerError), "GENERATION_FAILED")
        message = str(exc) if isinstance(exc, (error, WorkerError)) else f"{type(exc).__name__}: {exc}"
        emit(stream, job_id, "error", code=code, message=message)
        return 1
