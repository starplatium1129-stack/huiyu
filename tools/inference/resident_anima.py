"""One resident base and adapter group; fresh scheduling and denoiser state per job."""
from __future__ import annotations

import gc
import copy
import hashlib
import json
import re
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor


def load_weights(name, cls, path, **kwargs):
    component, info = cls.from_pretrained(path, output_loading_info=True, **kwargs)
    # Use upstream's final tied/ignored-key report; unexpected export heads are allowed.
    issues = [key for key in ("missing_keys", "mismatched_keys", "error_msgs") if info.get(key)]
    if issues:
        raise ValueError(f"Anima {name} weights incomplete ({', '.join(issues)}); prepare a matching local export")
    return component


def _can_unload_adapters(components):
    # PEFT 0.19 PiSSA/OLoRA/CorDA/LoftQ/LoRA-GA initialization can mutate
    # base weights. Preserve their existing reload behavior, and only reuse
    # ordinary LoRA configurations whose base layer survives unload unchanged.
    # https://github.com/huggingface/peft/blob/v0.19.0/src/peft/tuners/lora/layer.py
    for name in ("transformer", "text_conditioner"):
        for config in getattr(components[name], "peft_config", {}).values():
            if (config.init_lora_weights not in (True, False, "gaussian", "eva", "orthogonal")
                    or any(getattr(config, option, None) for option in
                           ("use_qalora", "use_bdlora", "arrow_config", "ensure_weight_tying", "megatron_config"))):
                return False
    return True


def requires_exact_identity(job, tools, *, calibrated=False):
    return calibrated or bool(job.get("teaCacheProfilePath")) \
        or tools("anima_acceleration").may_fuse_loras()


class PipelineCache:
    # Four recent lossless PNGs, at most 16 MiB of CPU memory in total.
    png_limit = 4 * 1024 * 1024

    def __init__(self):
        self.identity = None
        self.components = None
        self.runtime_ready = False
        self.text_cache = None
        self.mask_cache = None
        self.upscale_cache = None
        self.weights_loaded = False
        self.file_identity = None
        self.exact_identity = None
        self.fusion = None
        self.memory = None
        self.device = None
        self.reused_components = ()
        self.pngs = OrderedDict()

    def png_key(self, job, data):
        # The Rust host scopes the opaque worker ID to its authenticated owner.
        # Standalone workers and older hosts keep their original behavior.
        scoped = re.fullmatch(r"anima1\.([0-9a-f]{64})\.[0-9a-f]{32}", job["id"])
        if (scoped is None or not self.file_identity.cached or not self.keep_allocator()
                or data.get("hiresFix") or data.get("sketchControl") or data.get("regions")
                or any(job.get(field) for field in ("inputImagePath", "maskImagePath", "maskModelDir",
                       "sketchImagePath", "sketchModelPath", "upscaleModelPath", "teaCacheProfilePath"))):
            return None
        # acquire() clears these entries on every change of model/adapter identity.
        # Include every validated input, including the seed and the full prompts.
        recipe = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        return scoped[1], hashlib.sha256(recipe).digest()

    def remember_png(self, key, png):
        self.pngs[key] = png
        if len(self.pngs) > 4:
            self.pngs.popitem(last=False)

    def prepare(self, check):
        if not self.runtime_ready:
            started = time.perf_counter()
            check()
            self.runtime_ready = True
            return time.perf_counter() - started
        return 0.0

    def fingerprint(self, root, loras, tools, *, exact, compute_identity=None, protected_identity=None):
        if self.file_identity is None or self.exact_identity != exact:
            if self.file_identity is not None:
                self.file_identity.close()
            # Keep the same lease owner across policy changes so an epoch never
            # repeats for a resident base. drop/reinitialize happens only on exit.
            else:
                self.file_identity = tools("locked_identity").IdentityLease()
            self.exact_identity = exact
        profile = tools("teacache_profile")
        if not exact and protected_identity is None:
            protected_identity = lambda root, loras: profile.model_identity(root, loras, shared_only=True)
        return self.file_identity.acquire(root, loras, compute_identity or profile.model_identity,
            profile.adapter_identity, protected_identity=protected_identity)

    def prepare_and_fingerprint(self, check, root, loras, tools, *, exact):
        # Capture the stdlib-only hash helpers before dependencies refreshes its
        # module cache. Lease ownership and DLL imports stay on the caller.
        helpers = {name: tools(name) for name in ("locked_identity", "teacache_profile")}
        dependency_seconds = hash_seconds = callback_seconds = 0.0

        def identify_bytes(root, loras, shared_only):
            started = time.perf_counter()
            identity = helpers["teacache_profile"].model_identity(root, loras, shared_only=shared_only)
            return identity, time.perf_counter() - started

        def identify_while_preparing(root, loras, *, shared_only=False):
            nonlocal dependency_seconds, hash_seconds, callback_seconds
            started = time.perf_counter()
            with ThreadPoolExecutor(max_workers=1) as pool:
                # acquire() already holds the lease, when supported. Only the
                # full-byte digest runs in the pool; never move lease handles.
                future = pool.submit(identify_bytes, root, loras, shared_only)
                dependency_seconds = self.prepare(check)
                identity, hash_seconds = future.result()
            callback_seconds = time.perf_counter() - started
            return identity

        started = time.perf_counter()
        if self.runtime_ready:
            identity = self.fingerprint(root, loras, helpers.__getitem__, exact=exact)
            return identity, time.perf_counter() - started, 0.0
        try:
            identity = self.fingerprint(root, loras, helpers.__getitem__, exact=exact,
                compute_identity=identify_while_preparing, protected_identity=None if exact else
                    lambda root, loras: identify_while_preparing(root, loras, shared_only=True))
            fingerprint_seconds = time.perf_counter() - started - callback_seconds + hash_seconds
            # A previously acquired lease can avoid the callback altogether.
            dependency_seconds += self.prepare(check)
            return identity, fingerprint_seconds, dependency_seconds
        except BaseException:
            # The executor has joined before handles can be retired.
            self.clear()
            raise

    def prepare_job(self, job, validate_job, validate_model, check, tools, imports_ready):
        """Validate before overlapping first-job imports and protected hashing."""
        data = validate_job(job)
        root = validate_model(job.get("modelDir"))
        def initialize():
            try:
                check()
            finally:
                # Resume cancellation reads as soon as DLL initialization ends,
                # including when a slow disk is still finishing its digest.
                imports_ready()
        identity = self.prepare_and_fingerprint(initialize, root, job.get("loras", []), tools,
            exact=requires_exact_identity(job, tools))
        return data, root, identity

    def clear(self, *, keep_mask=False, keep_fingerprint=False, keep_text=False):
        self.pngs.clear()
        self.clear_upscaler()
        if not keep_fingerprint and self.file_identity is not None:
            self.file_identity.close()
        had_resources = (self.components is not None or
                         (self.text_cache is not None and self.text_cache.bytes > 0) or
                         (not keep_mask and self.mask_cache is not None and self.mask_cache.components is not None))
        self.identity = self.components = None
        self.weights_loaded = False
        self.reused_components = ()
        if self.memory is not None:
            self.memory.close()
            self.memory = None
        if self.fusion is not None:
            self.fusion.clear()
            self.fusion = None
        if not keep_text and self.text_cache is not None:
            self.text_cache.clear()
        if not keep_mask and self.mask_cache is not None:
            self.mask_cache.clear()
        if not had_resources:
            return
        gc.collect()
        if self.device is not None:
            self.device.api.empty_cache()

    def clear_upscaler(self):
        if self.upscale_cache is not None:
            self.upscale_cache.clear()
            self.upscale_cache = None

    def keep_allocator(self):
        return self.memory is not None and (self.memory.policy == "resident" or self.device.dynamic_vram)

    def release_idle_allocator(self):
        if self.memory is not None and self.device.dynamic_vram:
            self.memory.offload_all()
        elif self.keep_allocator():
            # Keep the resident model, adapters and conditioning. Only return
            # free allocator blocks left by sampling/decoding to the desktop.
            gc.collect()
            self.device.api.empty_cache()

    def cancel_cleanup(self):
        self.pngs.clear()
        self.clear_upscaler()
        if self.memory is not None:
            self.memory.offload_all()

    def acquire(self, identity, root, cfg, blocks, loras, load, load_loras, try_hotswap=None, *, memory_tools, device, check=None):
        from diffusers import AnimaModularPipeline, FlowMatchEulerDiscreteScheduler, ClassifierFreeGuidance
        if self.identity != identity:
            self.pngs.clear()
        self.device = device
        base_key = {key: value for key, value in identity.items() if key != "loras"}
        previous_base = ({key: value for key, value in self.identity.items() if key != "loras"}
                         if self.identity is not None else None)
        adapters_changed = (self.identity is None or
            [row["sha256"] for row in identity["loras"]] != [row["sha256"] for row in self.identity["loras"]])
        reused = base_key == previous_base and self.components is not None
        self.weights_loaded = False
        self.reused_components = ()
        try:
            if (reused and self.fusion is not None and self.fusion.source_bytes
                    and not self.file_identity.base_is_valid(root, identity["modelSha256"])):
                reused = False
            if reused and adapters_changed:
                reused = _can_unload_adapters(self.components)
            if self.memory is not None and (not reused or identity != self.identity):
                self.memory.close()
                self.memory = None
            if not reused:
                previous = self.identity.get("componentSha256", {}) if self.identity else {}
                current = identity.get("componentSha256", {})
                # LoRA can mutate transformer/conditioner; those always reload.
                shared = {name: self.components[name] for name in
                    ("text_encoder", "vae", "tokenizer", "t5_tokenizer")
                    if self.components is not None and name in current and previous.get(name) == current[name]}
                keep_text = all(name in shared for name in ("text_encoder", "tokenizer", "t5_tokenizer"))
                # The just-validated read lease must protect the ensuing load.
                self.clear(keep_mask=True, keep_fingerprint=True, keep_text=keep_text)
                pipeline = load(root, cfg, blocks=blocks, reusable=shared)
                self.reused_components = pipeline._huiyu_component_reuse
                if keep_text and not all(name in self.reused_components for name in
                        ("text_encoder", "tokenizer", "t5_tokenizer")) and self.text_cache is not None:
                    self.text_cache.clear()
                load_loras(pipeline, loras)
                self.components = {name: pipeline.components[name] for name in
                                   ("text_encoder", "text_conditioner", "transformer", "vae", "tokenizer", "t5_tokenizer")}
                self.scheduler_config = dict(pipeline.scheduler.config)
                self.weights_loaded = True
                self.fusion = getattr(self.components["transformer"], "_huiyu_lora_fusion", None)
            else:
                pipeline = AnimaModularPipeline(blocks=blocks)
                pipeline.update_components(**self.components,
                    scheduler=FlowMatchEulerDiscreteScheduler.from_config(self.scheduler_config),
                    guider=ClassifierFreeGuidance(guidance_scale=cfg))
                pipeline.set_progress_bar_config(disable=True)
            if reused and identity != self.identity and self.fusion is not None:
                # Restore before set_adapters/unload can replace scales/modules.
                pipeline._huiyu_fusion_restore = self.fusion.restore()
            if reused and adapters_changed:
                # Anima's official mixin unloads BOTH transformer and conditioner,
                # removing PEFT wrappers/configs without merging into base weights.
                # https://github.com/huggingface/diffusers/blob/v0.41.0/src/diffusers/loaders/lora_base.py
                swapped = bool(self.identity["loras"] and loras and try_hotswap is not None
                               and try_hotswap(pipeline, loras))
                if not swapped:
                    if self.fusion is not None:
                        self.fusion.clear()
                    if self.identity["loras"]:
                        pipeline.unload_lora_weights()
                    load_loras(pipeline, loras)
                self.weights_loaded = bool(loras)
            elif reused and identity != self.identity and loras:
                pipeline.set_adapters([f"huiyu_{i}" for i in range(len(loras))],
                                      adapter_weights=[row["strength"] for row in loras])
            if self.fusion is not None and (not reused or identity != self.identity):
                if self.file_identity is not None and self.file_identity.base_is_valid(root, identity["modelSha256"]):
                    lease, model_sha256 = self.file_identity, identity["modelSha256"]
                    self.fusion.bind_source(root, model_sha256,
                        lambda: lease.base_is_valid(root, model_sha256))
                self.fusion.fuse(self.components,
                    stage_device=device.device if device.memory_policy == "offload" else None, check=check)
            if self.memory is None:
                self.memory = memory_tools.Residency(self.components, device)
            self.memory.bind(pipeline)
            self.identity = copy.deepcopy(identity)
        except Exception:
            # A failed unload/load/scale may have modified either shared component.
            self.clear()
            raise
        return pipeline, reused
