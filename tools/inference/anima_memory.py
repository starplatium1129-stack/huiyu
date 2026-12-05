"""Anima placement through the shared budgeted native memory owner."""
import copy
import math
import os
from functools import lru_cache
from pathlib import Path
from weakref import ref
from huiyu_worker_lifecycle import WorkerError, load_sibling, read_json_object

POLICY = os.environ.get("HUIYU_INFERENCE_MEMORY", "auto")
WEIGHTS = ("text_encoder", "text_conditioner", "transformer", "vae")


def validate():
    if POLICY not in ("auto", "resident", "offload"):
        raise ValueError("HUIYU_INFERENCE_MEMORY must be auto, resident or offload")
    _memory()
    if POLICY == "auto":
        load_sibling("mapped_residency")
    return POLICY


def _memory():
    return load_sibling("native_memory")


def _weight_bytes(path, itemsize, *, host_embedding=False):
    reader = load_sibling("mapped_weights")
    with reader.ReadOnlyWeights(path, framework="metadata") as weights:
        size = 0
        for name in weights.keys():
            entry = weights.header[name]
            if host_embedding and name == "embed_tokens.weight":
                continue
            dtype = entry["dtype"]
            size += math.prod(entry["shape"]) * (itemsize if dtype.startswith(("F", "BF")) else reader.TYPES[dtype][1])
        return size


@lru_cache(maxsize=16)
def _model_bytes(root, adapters, dtype, identity):
    """Include selected shards and FP32 PEFT adapters. Reuse only under the same verified identity."""
    size = sum(_weight_bytes(path, 4) for path in adapters)
    for name in WEIGHTS:
        text = name == "text_encoder"
        folder = root / name
        single = folder / ("model.safetensors" if text else "diffusion_pytorch_model.safetensors")
        index = single.with_suffix(".safetensors.index.json")
        files = [single]
        if index.is_file() and not (text and single.is_file()):
            shards = set(read_json_object(index, WorkerError)["weight_map"].values())
            files = [path for path in folder.glob("*.safetensors") if path.name in shards]
        elif not single.is_file():
            files = folder.glob("*.safetensors")
        for path in files:
            size += _weight_bytes(path, dtype.itemsize, host_embedding=text and str(dtype) == "torch.bfloat16")
    return size


def _pixels(data, has_input, masked):
    refinement = load_sibling("anima_refinement").plan(data, has_input=has_input, masked=masked)
    base = data["width"] * data["height"]
    output = max(base, refinement["width"] * refinement["height"])
    return output if refinement["second"] else base, output


def select_placement(device, root, job, data, resident, identity):
    if device.memory_policy != "auto":
        return device
    mapped = load_sibling("mapped_residency")
    has_input = bool(job.get("inputImagePath"))
    sampling, decode = _pixels(data, has_input, bool(job.get("maskImagePath") or data.get("maskPrompt")))
    workspace = max(mapped.activation_reserve(sampling, has_input), decode * 1536)
    if job.get("sketchModelPath"):
        workspace += Path(job["sketchModelPath"]).stat().st_size * 2 + 64 * 1024**2
    adapters = tuple(Path(row["path"]) for row in job.get("loras", ()))
    base = identity.get("modelSha256") if identity else None
    if base is None and identity and "baseLeaseEpoch" in identity and resident is not None:
        # An ordinary NTFS lease fingerprints only shareable components. Its
        # epoch is unique within this owner, not across new workers/caches.
        base = (ref(resident.file_identity), identity["baseLeaseEpoch"])
    versions = (base, *(row["sha256"] for row in identity["loras"])) if base is not None else None
    estimate = _model_bytes if versions is not None else _model_bytes.__wrapped__
    needed = estimate(root, adapters, device.dtype, versions)
    room = _memory().cuda_room(device.device, reuse_limit=workspace)
    previous = resident.memory if resident is not None else None
    if previous:
        owner = previous.scheduler
        if previous.policy == "resident":
            room += sum(row["weightBytes"] for row in owner.report["components"])
        elif previous.device.dynamic_vram:
            room += sum(r["bytes"] for r in owner.demand.blocks if r["device_probe"].device == device.device)
    selected = copy.copy(device)
    selected.dynamic_vram = room < needed + workspace
    selected.memory_policy = "offload" if selected.dynamic_vram else "resident"
    if previous and previous.policy != selected.memory_policy:
        resident.clear(keep_mask=True, keep_fingerprint=True)
    return selected


def upload_component(name, component, tools, device):
    """Retire one loaded CPU component before materializing the next one."""
    if device.memory_policy == "offload":
        if name == "text_encoder" and device.dynamic_vram:
            _memory().keep_token_table_on_cpu(component, copy_weight=os.name != "nt")
        return {"strategy": "deferred"}
    if name == "text_encoder" and device.backend == "cuda":
        # Qwen3Model only looks up input rows. A private CPU snapshot also
        # survives reuse after switching model directories and file leases.
        _memory().keep_token_table_on_cpu(component, copy_weight=True)
    observation = {}
    if device.backend != "cuda" or not tools("native_upload").try_packed_upload(
            [component], target_device=device.device, observation=observation):
        component.to(device.device)
        observation["strategy"] = "module-to"
    return observation


class Residency:
    def __init__(self, components, device):
        self.device = device
        self.policy = device.memory_policy
        weights = {name: components[name] for name in WEIGHTS}
        if device.dynamic_vram:
            execution = weights["transformer"]._huiyu_execution
            self.scheduler = load_sibling("mapped_residency").Residency(weights, self.policy, 0,
                image_conditioned=False, decode_pixels=0, retain_components=True, dynamic_blocks=True,
                device=device.device, preserve_dtype=True,
                async_block_upload=execution.effective_acceleration in ("compiled-fused", "compiled-fused-sage"))
        else:
            self.scheduler = _memory().Residency(weights, self.policy, device=device.device)

    def prepare(self, data, *, has_input, masked, control):
        if self.device.dynamic_vram:
            sampling, decode = _pixels(data, has_input, masked)
            self.scheduler.plan(sampling, image_conditioned=has_input, decode_pixels=decode, control=control)

    def ensure_free_bytes(self, needed):
        if self.device.dynamic_vram:
            room, _ = self.scheduler.make_room(needed)
            available = self.scheduler.available
        else:
            def available():
                if self.device.backend == "cuda":
                    return _memory().cuda_room(self.device.device, reuse_limit=needed)
                return _memory().memory_info(self.device.device)[0]
            room = available()
        if room >= needed:
            return True
        # Resident mode skips per-job empty_cache(); flush allocator cache on demand before failing.
        self.device.api.empty_cache()
        return available() >= needed

    def bind(self, pipeline):
        self.scheduler.bind(pipeline)
        pipeline._huiyu_memory = self

    def observation(self):
        return self.scheduler.observation()

    def offload_all(self):
        self.scheduler.offload_all()
        self.device.api.empty_cache()

    def finish(self):
        if self.device.dynamic_vram:
            self.scheduler.finish()

    def close(self):
        self.scheduler.close()
