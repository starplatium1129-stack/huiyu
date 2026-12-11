"""Local-only Anima generation; --serve reuses weights with fresh per-job state.

No dependency installation, downloads, arbitrary model code, or single-file conversion.
--validate checks local layout/dependency imports, not weight correctness or GPU fit.
"""
from __future__ import annotations

import os
from pathlib import Path
import sys
import threading

_LIFECYCLE_LOCK = threading.RLock()

# Set before any ML imports. Component classes and paths below are explicit.
for _key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY", "DO_NOT_TRACK"):
    os.environ[_key] = "1"

WEIGHTS = ("text_encoder", "text_conditioner", "transformer", "vae")
COMPONENTS = WEIGHTS + ("tokenizer", "t5_tokenizer", "scheduler")


def _lifecycle():
    path = Path(__file__).with_name("worker_lifecycle.py").resolve()
    with _LIFECYCLE_LOCK:
        mod = sys.modules.get("huiyu_worker_lifecycle")
        if mod is not None:
            if Path(getattr(mod, "__file__", "")).resolve() != path:
                raise ImportError("Bundled worker lifecycle belongs to another runtime")
            return mod
        import importlib.util
        spec = importlib.util.spec_from_file_location("huiyu_worker_lifecycle", path)
        mod = sys.modules[spec.name] = importlib.util.module_from_spec(spec)
        try:
            spec.loader.exec_module(mod)
        except BaseException:
            sys.modules.pop(spec.name, None)
            raise
        return mod


def __getattr__(name):
    if name == "WorkerError":
        return _lifecycle().WorkerError
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def emit(stream, job_id, event, **values):
    return _lifecycle().emit(stream, job_id, event, **values)


def load_mask_tools(name="masked_anima"):
    # -I excludes the script directory: load only this bundled sibling, never PYTHONPATH.
    lc = _lifecycle()
    if name == "worker_lifecycle":
        return lc
    return lc.load_sibling(name, error=lc.WorkerError)


def read_json(path):
    return load_mask_tools("anima_validation").read_json(path, _lifecycle().WorkerError)


def validate_model(value):
    return load_mask_tools("anima_validation").validate_model(value, _lifecycle().WorkerError)


def dependencies(*, full=True):
    # A diagnostic/first-job check reads the bundled code afresh. A resident
    # worker freezes those modules after successful initialization.
    lc = _lifecycle()
    lc.clear_sibling_cache()
    with lc.model_imports():
        return load_mask_tools("anima_dependencies").check(load_mask_tools, lc.WorkerError, full=full)


def number(data, key, default, low, high, integer=False):
    return load_mask_tools("anima_composition").number(data, key, default, low, high, integer, error=_lifecycle().WorkerError)


def validate_job(job):
    return load_mask_tools("anima_validation").validate_job(job, load_mask_tools, _lifecycle().WorkerError)


def local_file(value, label, extensions):
    return load_mask_tools("anima_validation").local_file(value, label, extensions, _lifecycle().WorkerError)


def load_input_image(path):
    lc = _lifecycle()
    return lc.open_still_image(path, lc.WorkerError)


def load_loras(pipeline, adapters):
    if not adapters:
        return
    helper = load_mask_tools("anima_lora")
    try:
        helper.load_loras(pipeline, adapters)
    except helper.UnsupportedLora as exc:
        raise _lifecycle().WorkerError("UNSUPPORTED_LORA", str(exc)) from exc


def try_hotswap_loras(pipeline, adapters):
    helper = load_mask_tools("anima_lora")
    try:
        return helper.try_hotswap(pipeline, adapters, upload=load_mask_tools("native_upload").try_packed_upload)
    except helper.UnsupportedLora as exc:
        raise _lifecycle().WorkerError("UNSUPPORTED_LORA", str(exc)) from exc


def load_pipeline(root, cfg, blocks=None, reusable=None, stage=None, *, device):
    return load_mask_tools("anima_loader").load(validate_model(str(root)), cfg,
        blocks, reusable, load_mask_tools, device, stage=stage)


def generate(job, stream, **options):
    retry_device = None
    def select(device, *args):
        nonlocal retry_device
        selected = load_mask_tools("anima_memory").select_placement(device, *args)
        if device.memory_policy == "auto" and selected.memory_policy == "resident":
            retry_device = selected
        return selected
    try:
        return _generate(job, stream, select, **options)
    except RuntimeError as exc:
        if retry_device is None or not isinstance(exc, sys.modules["torch"].OutOfMemoryError):
            raise
    # The failed frame and its tensors must be gone before loading staged weights.
    if control := options.get("control"):
        control.check()
    if resident := options.get("resident"):
        resident.clear(keep_fingerprint=True)
    import gc
    gc.collect()
    retry_device.api.empty_cache()
    retry_device.memory_policy, retry_device.dynamic_vram = "offload", True
    options["prepared"] = None
    return _generate(job, stream, lambda *_: retry_device, **options)


def _generate(job, stream, select_placement, *, collect_teacache=False, teacache_profile=None, measure_teacache=False, resident=None, cache_text=True, cache_mask=True, collect_cache_strategy="phase-envelope", control=None, prepared=None):
    import time
    from functools import partial

    lc = _lifecycle()
    WorkerError = lc.WorkerError
    job_started = control.started if control is not None else time.perf_counter()
    execution = None
    def stage(name, component=None):
        if execution is not None:
            execution.phase(name)
        if control is not None:
            control.stage(name, component=component)
    stage("dependencies")
    if prepared is None:
        data = validate_job(job)
        root = validate_model(job.get("modelDir"))
        fingerprint = None
    else:
        data, root, fingerprint = prepared
    identity, resident_fingerprint, dependency_seconds = None, 0.0, 0.0
    exact = False
    if resident is None:
        dependencies(full=False)
    else:
        stage("fingerprint")
        exact = load_mask_tools("resident_anima").requires_exact_identity(job, load_mask_tools,
            calibrated=collect_teacache or measure_teacache or teacache_profile is not None)
        identity, resident_fingerprint, dependency_seconds = fingerprint if fingerprint is not None else resident.prepare_and_fingerprint(
            lambda: dependencies(full=False), root, job.get("loras", []), load_mask_tools, exact=exact)
    try:
        device = load_mask_tools("anima_device").select()
    except (ValueError, RuntimeError) as exc:
        raise WorkerError("DEVICE_UNAVAILABLE", str(exc)) from exc
    metrics = load_mask_tools("inference_metrics").RuntimeMetrics(device, job_started)
    metrics.timings["dependencySetupWallSeconds"] = dependency_seconds
    tea, tea_report = load_mask_tools("anima_cache").select(
        job, data, root, identity, load_mask_tools, WorkerError, device=device,
        collect=collect_teacache, profile=teacache_profile, measure=measure_teacache,
        strategy=collect_cache_strategy)
    composition = load_mask_tools("anima_composition").Composition(job, data, load_mask_tools, control.check if control is not None else None)
    blocks = None
    metrics.begin_memory(tea_report is not None)
    stage("preparing_image")
    mask_started = time.perf_counter()
    image = load_input_image(job["inputImagePath"]) if job.get("inputImagePath") else None
    mask_tools = None
    if job.get("maskImagePath") or data.get("maskPrompt"):
        mask_tools = load_mask_tools()
        try:
            size = (data["width"], data["height"])
            if data.get("maskPrompt"):
                image = mask_tools.resize_image(image, size)
                auto_tools = load_mask_tools("clipseg_mask")
                if resident is not None and cache_mask and resident.mask_cache is None:
                    resident.mask_cache = auto_tools.MaskCache(lease=load_mask_tools("locked_identity").AssetIdentityLease(tree=True))
                mask = auto_tools.generate_mask(Path(job["maskModelDir"]).resolve(), image, data["maskPrompt"], data["maskThreshold"],
                    grow=data["growMaskBy"], check=control.check if control is not None else None,
                    **({"cache": resident.mask_cache} if resident is not None and cache_mask else {}),
                    **({"expected_mask_sha256": tea_report["compatibility"]["maskModelSha256"]}
                       if tea_report is not None and tea_report["compatibility"] is not None else {}))
            else:
                image, mask = mask_tools.prepare_images(image, job["maskImagePath"], size, data["growMaskBy"])
        except ValueError as exc:
            raise WorkerError("INVALID_INPUT", str(exc)) from exc
        blocks = mask_tools.masked_blocks()
    elif image is not None:
        image = load_mask_tools().resize_image(image, (data["width"], data["height"]))
    metrics.image_prepared(mask_started, tea_report, resident, cache_mask, auto_tools.EXECUTION_REVISION if data.get("maskPrompt") else None)
    if blocks is None and (tea is not None or (resident is not None and cache_text)):
        from diffusers.modular_pipelines.anima.modular_blocks_anima import AnimaAutoBlocks
        blocks = AnimaAutoBlocks()
    if tea is not None:
        blocks = load_mask_tools("teacache_anima").apply_blocks(blocks, tea)
    if resident is not None and cache_text:
        text_tools = load_mask_tools("anima_text_cache")
        if resident.text_cache is None:
            resident.text_cache = text_tools.TextCache()
        blocks = text_tools.apply_text_cache(blocks, resident.text_cache)
    blocks = load_mask_tools("anima_prompt_weights").apply_prompt_weights(blocks,
        cache=resident.text_cache if resident is not None and cache_text else None)
    blocks = composition.apply_blocks(blocks)
    blocks = load_mask_tools("anima_vae").apply_blocks(blocks, load_mask_tools("anima_tiling"), check=control.check if control is not None else None)
    started = time.perf_counter()
    post_load_fingerprint, reused = 0, False
    device = select_placement(device, root, job, data, resident, identity)
    loader = partial(load_pipeline, stage=stage, device=device)
    if resident is None:
        pipeline = loader(root, data["cfg"], blocks=blocks)
        stage("adapters")
        load_loras(pipeline, job.get("loras", []))
        if getattr(pipeline.transformer, "_huiyu_lora_fusion", None) is not None:
            pipeline.transformer._huiyu_lora_fusion.fuse(pipeline.components,
                stage_device=device.device if device.memory_policy == "offload" else None,
                check=control.check if control is not None else None)
        memory = load_mask_tools("anima_memory").Residency(pipeline.components, device)
        memory.bind(pipeline)
    else:
        key = {"root": str(root), **identity}
        stage("adapters")
        pipeline, reused = resident.acquire(key, root, data["cfg"], blocks, job.get("loras", []), loader, load_loras, try_hotswap_loras,
            memory_tools=load_mask_tools("anima_memory"), device=device,
            check=control.check if control is not None else None)
        if resident.weights_loaded:
            protected_load = resident.file_identity.cached
            verified_at = time.perf_counter()
            loaded_identity = resident.fingerprint(root, job.get("loras", []), load_mask_tools, exact=exact)
            post_load_fingerprint = time.perf_counter() - verified_at
            resident_fingerprint += post_load_fingerprint
            if loaded_identity != identity or (protected_load and not resident.file_identity.reused):
                resident.clear()
                raise WorkerError("MODEL_CHANGED", "Model or LoRA bytes changed while loading; retry after preparation completes")
    pipeline._huiyu_memory.prepare(data, has_input=image is not None, masked=mask_tools is not None, control=control)
    metrics.model_acquired(started, tea_report, reused, resident_fingerprint, post_load_fingerprint, pipeline)
    pipeline.vae._huiyu_vae_events = []
    sampling = load_mask_tools("anima_sampling")
    pipeline.update_components(scheduler=sampling.new_scheduler(data.get("sampler", "euler"), dict(pipeline.scheduler.config)))
    if resident is not None and resident.text_cache is not None:
        resident.text_cache.begin_job()
    def upscale(images):
        stage("upscaling")
        helper = load_mask_tools("anima_upscale")
        if resident is not None and resident.upscale_cache is None:
            resident.upscale_cache = helper.CpuCache(lease=load_mask_tools("locked_identity").AssetIdentityLease(tree=False))
        pipeline._huiyu_memory.offload_all()
        expected = (tea_report.get("compatibility") or {}).get("upscaleModelSha256") if tea_report else None
        result, pipeline._huiyu_upscale_report = helper.run(images, job["upscaleModelPath"], pipeline._execution_device,
            tools=load_mask_tools, expected=expected, error=WorkerError,
            cache=resident.upscale_cache if resident is not None else None, check=control.check if control is not None else None)
        return result
    def prepare_second(blocks):
        stage("encoding")
        if "text_encoder" in blocks.sub_blocks:
            blocks = load_mask_tools("anima_prompt_weights").apply_prompt_weights(blocks,
                cache=resident.text_cache if resident is not None and cache_text else None)
        if tea is not None:
            tea.finish()
            if tea.stats["nonfinite"]:
                raise WorkerError("NONFINITE_INFERENCE", "The first pass left the finite calibration scope; no result is published")
            tea.clear()
            return load_mask_tools("teacache_anima").apply_blocks(blocks, tea)
        return blocks
    def before_decode():
        stage("decoding")
        if tea is not None:
            tea.finish()
            if tea.stats["nonfinite"]:
                raise WorkerError("NONFINITE_INFERENCE", "Denoising left the finite calibration scope; no result is published")
            tea.clear()  # Retain observations, release GPU residuals before VAE.
    capture = tea_report is not None and (collect_teacache or measure_teacache or teacache_profile is not None)
    png_key = (resident.png_key(job, data) if control is not None and resident is not None and cache_text and cache_mask
               and not (collect_teacache or measure_teacache or teacache_profile is not None) else None)
    cached_png = resident.pngs.get(png_key) if png_key is not None else None
    execution = pipeline.transformer._huiyu_execution
    started = time.perf_counter()
    try:
        qk_scope = load_mask_tools("anima_acceleration").native_qk_scope(
            pipeline.transformer, device, load_mask_tools,
            reference=cached_png is not None or collect_teacache or measure_teacache
            or teacache_profile is not None or bool(job.get("teaCacheProfilePath")))
        optimize_attention = (cached_png is None and not composition.active and not capture and not job.get("teaCacheProfilePath"))
        with qk_scope as qk_kernel, execution.track(pipeline, stage, control.check if control is not None else lambda: None,
                                                    optimize_attention=optimize_attention):
            if cached_png is not None:
                control.check()
                resident.pngs.move_to_end(png_key)
                result, step = cached_png, 0
                refinement = dict(compositeWallSeconds=0.0, postprocessWallSeconds=0.0, vaeOperations=[])
            else:
                stage("encoding")
                result, step, refinement = composition.run(pipeline, data,
                    image=image, mask=mask if mask_tools is not None else None, mask_tools=mask_tools,
                    sampling=sampling, postprocess=load_mask_tools("anima_postprocess"),
                    upscale=upscale if job.get("upscaleModelPath") else None,
                    prepare_second_blocks=prepare_second,
                    before_decode=before_decode, check=control.check if control is not None else None,
                    vae_tools=load_mask_tools("anima_vae"), tiling=load_mask_tools("anima_tiling"),
                    observe_schedule=(lambda phase, scheduler, count: load_mask_tools("resident_benchmark").capture_schedule(scheduler, count)) if capture and data.get("hiresFix") else None,
                    progress=control.progress if control is not None else lambda step, total, **extra: emit(
                        stream, job["id"], "progress", step=step, total=total, **extra))
        if tea is not None:
            tea.finish()
        pipeline._huiyu_memory.finish()
        metrics.memory_scheduling = pipeline._huiyu_memory.observation()
    finally:
        if tea is not None:
            tea.clear()
        if resident is None:
            memory.close()
    if tea is not None and tea.stats["nonfinite"]:
        raise WorkerError("NONFINITE_INFERENCE", "Inference left the finite calibration scope; no result is published")
    metrics.pipeline_finished(started, tea_report, tea, resident is not None and cache_text)
    metrics.execution = execution.result
    if qk_kernel is not None:
        metrics.execution["cudaRopeCalls" if device.backend == "cuda" else "rocmFusedQkCalls"] = qk_kernel.calls
        if device.backend == "cuda":
            metrics.execution["cudaRmsRopeCalls"] = qk_kernel.rms_calls
    if capture:
        tea_report["schedule"] = ({"schemaVersion": 2, "passes": refinement["schedules"]} if data.get("hiresFix") else
            load_mask_tools("resident_benchmark").capture_schedule(pipeline.scheduler, step))
    metrics.timings.update({key: refinement[key] for key in ("compositeWallSeconds", "postprocessWallSeconds")})
    metrics.refinement = {key: refinement[key] for key in ("vaeOperations", "rcasExecutionRevision") if key in refinement}
    metrics.refinement["upscale"] = getattr(pipeline, "_huiyu_upscale_report", None)
    stage("saving")
    retain_limit = resident.png_limit if png_key is not None and cached_png is None else 0
    png = None
    shared_frame = None
    save_started = time.perf_counter()
    if control is not None and _lifecycle().pipe_png_enabled(stream):
        shared_frame = _lifecycle().store_shared_frame(result)
    if shared_frame is not None:
        output_report = dict(outputSaveSeconds=time.perf_counter() - save_started, outputBytes=shared_frame["bytes"])
        retained = None
    elif control is not None and _lifecycle().pipe_png_enabled(stream):
        from io import BytesIO
        save_started = time.perf_counter()
        if isinstance(result, bytes):
            png = result
        else:
            with BytesIO() as encoded:
                load_mask_tools().write_png(result, encoded)
                png = encoded.getvalue()
        output_report = dict(outputSaveSeconds=time.perf_counter() - save_started, outputBytes=len(png))
        retained = png if len(png) <= retain_limit else None
    else:
        output_report = load_mask_tools().save_png(result, job["outputPath"], retain_limit=retain_limit)
        retained = output_report.pop("retainedPng", None)
    if control is not None:
        control.check()
    if retained is not None:
        resident.remember_png(png_key, retained)
    if tea_report is not None:
        tea_report.update(output_report)
        tea_report["refinement"] = refinement
    observation = metrics.result(output_report, reused, resident, cache_text, cache_mask, tea, tea_report, step,
        memory_policy=pipeline._huiyu_memory.policy, component_reuse=getattr(pipeline, "_huiyu_component_reuse", ()))
    if png_key is not None:
        observation["resultReused"] = cached_png is not None
    report = dict(modelReused=reused, nativeRuntime=observation)
    if resident is not None and cache_text:
        report["textCache"] = resident.text_cache.stats()
    if tea is not None:
        report["teaCache"] = dict(tea.stats)
    if shared_frame is not None:
        emit(stream, job["id"], "result", rawFrame=shared_frame, **report)
    elif png is not None:
        _lifecycle().emit_png(stream, job["id"], png, **report)
    else:
        emit(stream, job["id"], "result", outputPath=job["outputPath"], **report)
    return tea_report


def main(argv=None):
    import argparse

    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--validate", metavar="MODEL_DIR")
    mode.add_argument("--diagnose", action="store_true")
    mode.add_argument("--serve", action="store_true", help="Serial JSONL jobs; reuse one exact model/LoRA weight set")
    args = parser.parse_args(argv)
    lc = _lifecycle()
    stream = sys.stdout
    job_id = None

    def action():
        nonlocal job_id
        if args.diagnose:
            versions = dependencies()
            try:
                device = load_mask_tools("anima_device").select()
            except (ValueError, RuntimeError) as exc:
                raise lc.WorkerError("DEVICE_UNAVAILABLE", str(exc)) from exc
            acc = load_mask_tools("anima_acceleration")
            lc.emit(stream, None, "diagnostic", valid=True, dependencies=versions,
                    cudaAvailable=device.device.type == "cuda", memoryPolicy=device.memory_policy,
                    acceleration=acc.resolve(device), accelerationCapabilities=acc.capabilities(device),
                    scope="imports-and-device-only; no weights loaded or generation tested", **device.diagnostic())
        elif args.validate:
            root = validate_model(args.validate)
            versions = dependencies()
            lc.emit(stream, None, "validation", valid=True, modelDir=str(root), dependencies=versions,
                    scope="layout-and-imports-only; weights and GPU generation not tested")
        else:
            resident = load_mask_tools("resident_anima").PipelineCache() if args.serve else None
            try:
                if args.serve:
                    return lc.serve(
                        lambda job, control, prepared: generate(job, stream, resident=resident, control=control, prepared=prepared),
                        input_stream=sys.stdin, stream=stream, emit=lc.emit, error=lc.WorkerError,
                        cancel_cleanup=resident.cancel_cleanup, keep_allocator=resident.keep_allocator,
                        idle_cleanup=resident.release_idle_allocator,
                        initialize=lambda job, ready, _control: resident.prepare_job(job, validate_job, validate_model, lambda: dependencies(full=False), load_mask_tools, ready))
                job = lc.read_jsonl_request(sys.stdin, lc.WorkerError)
                if job is None:
                    raise lc.WorkerError("INVALID_REQUEST", "Expected a JSONL generation request")
                job_id = job.get("id") if isinstance(job, dict) else None
                generate(job, stream)
            finally:
                if resident is not None:
                    resident.clear()
        return 0

    return lc.run_worker_cli(action, stream, fallback_code="GENERATION_FAILED",
                             error_types=(lc.WorkerError,), job_id_fn=lambda: job_id)


if __name__ == "__main__":
    raise SystemExit(main())
