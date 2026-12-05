"""Strict local component loading, with byte-identified unadapted reuse."""
from concurrent.futures import ThreadPoolExecutor
import time


def load(root, cfg, blocks, reusable, tools, device, stage=None):
    from diffusers import AnimaModularPipeline, AnimaTextConditioner, AutoencoderKLQwenImage, CosmosTransformer3DModel, FlowMatchEulerDiscreteScheduler, ClassifierFreeGuidance
    from transformers import Qwen3Model, Qwen2Tokenizer, T5Tokenizer, T5TokenizerFast
    dtype = device.dtype
    pipeline = AnimaModularPipeline(blocks=blocks) if blocks is not None else AnimaModularPipeline()
    classes = {"text_encoder": Qwen3Model, "text_conditioner": AnimaTextConditioner,
               "transformer": CosmosTransformer3DModel, "vae": AutoencoderKLQwenImage,
               "tokenizer": Qwen2Tokenizer, "t5_tokenizer": (T5Tokenizer if (root / "t5_tokenizer" / "spiece.model").is_file() else T5TokenizerFast),
               "scheduler": FlowMatchEulerDiscreteScheduler}
    memory = tools("anima_memory")
    memory.validate()
    components = {name: component for name, component in (reusable or {}).items()
                  if name in classes and type(component) is classes[name]
                  and (name not in memory.WEIGHTS or component.dtype == dtype)}
    reused, loading = tuple(components), []

    def load_tokenizer(name):
        if name == "tokenizer":
            return tools("qwen_tokenizer").load(Qwen2Tokenizer, root / name)
        return classes[name].from_pretrained(str(root / name), local_files_only=True, trust_remote_code=False)

    # Overlap CPU tokenizers specifically with the largest CUDA upload. Starting
    # them during model construction makes both Python constructors wait on the GIL.
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="anima-tokenizer") as pool:
        tokens = {}
        for name, cls in classes.items():
            if stage is not None:
                stage("loading", component=name)
            if name in components:
                continue
            if name in ("tokenizer", "t5_tokenizer"):
                components[name] = tokens[name].result() if name in tokens else load_tokenizer(name)
            elif name in memory.WEIGHTS:
                kwargs = dict(local_files_only=True, use_safetensors=True, torch_dtype=dtype, low_cpu_mem_usage=True)
                if name == "text_encoder":
                    kwargs["trust_remote_code"] = False
                started = time.perf_counter()
                with tools("mapped_weights").windows_weight_reads(
                        protect=device.dynamic_vram, private_tensors=device.memory_policy == "offload" and not device.dynamic_vram):
                    components[name] = tools("resident_anima").load_weights(name, cls, str(root / name), **kwargs)
                read_wall = time.perf_counter() - started
                started = time.perf_counter()
                if stage is not None:
                    stage("uploading", component=name)
                if name == "transformer" and device.backend == "cuda" and device.memory_policy == "resident":
                    tokens = {key: pool.submit(load_tokenizer, key) for key in ("tokenizer", "t5_tokenizer")
                              if key not in components}
                upload = memory.upload_component(name, components[name], tools, device)
                loading.append(dict(name=name, readWallSeconds=read_wall,
                    uploadWallSeconds=time.perf_counter() - started, upload=upload))
            else:
                components[name] = cls.from_pretrained(str(root / name), local_files_only=True)
    components["guider"] = ClassifierFreeGuidance(guidance_scale=cfg)
    pipeline.update_components(**components)
    # Prompt encoding never consumes KV state; avoid constructing/discarding it.
    pipeline.text_encoder.config.use_cache = False
    execution = tools("anima_execution").Execution(pipeline.transformer)
    pipeline.transformer._huiyu_execution = execution
    tools("anima_acceleration").configure(pipeline.transformer, execution, tools, device)
    pipeline._huiyu_component_reuse = reused
    pipeline._huiyu_loading = dict(strategy="component-sequential-v1", components=loading)
    pipeline.set_progress_bar_config(disable=True)
    return pipeline
