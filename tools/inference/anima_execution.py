"""Task-owned RoPE and text projection reuse, and guarded Cosmos block compilation.

The first call for each canvas and text length can warm a guarded block.
Later calls on those inputs fall back to eager on a miss; device failures escape.
"""
from contextlib import contextmanager
import time

MAX_CROSS_ATTENTION_BYTES = 256 * 1024**2


class Execution:
    def __init__(self, transformer):
        self.active = False
        self.kernel_backend = "pytorch"
        self.use_sage = False
        self.effective_acceleration = "native"
        self.task = 0
        self.failures = set()
        self.rope = {}
        self.cache_cross_attention = False
        self.cross_attention = {}
        self.check = lambda: None
        original = transformer.rope.forward

        def rope(hidden_states, fps=None):
            if not self.active:
                return original(hidden_states, fps=fps)
            self.check()
            key = (tuple(hidden_states.shape[-3:]), hidden_states.device, fps)
            if key in self.rope:
                self.rope_hits += 1
                return self.rope[key]
            self.rope_misses += 1
            result = original(hidden_states, fps=fps)
            size = sum(value.numel() * value.element_size() for value in result)
            if self.rope_bytes + size <= 16 * 1024**2:
                self.rope[key] = result
                self.rope_bytes += size
            return result

        transformer.rope.forward = rope

    def cross_attention_kv(self, attn, encoder, project):
        import torch

        if (not self.active or not self.cross_attention_budget or attn.training or
                torch.is_grad_enabled() or encoder.is_inference() or
                torch.is_autocast_enabled(encoder.device.type)):
            return project(attn, encoder)
        # LoRA weights/scales are fixed for the task. Tensor identity and
        # version keep distinct CFG inputs and any in-place edits separate.
        identity = (attn, id(encoder), encoder._version)
        cached = self.cross_attention.get(identity)
        if cached is not None:
            self.cross_attention_hits += 1
            return cached[1:]
        key, value = project(attn, encoder)
        size = key.nbytes + value.nbytes
        if self.cross_attention_bytes + size <= self.cross_attention_budget:
            # Retain the encoder so its identity cannot be recycled.
            self.cross_attention[identity] = (encoder, key, value)
            self.cross_attention_bytes += size
            self.cross_attention_peak = max(self.cross_attention_peak, self.cross_attention_bytes)
        return key, value

    def compile_block(self, original):
        import torch
        compiled, eager_task, warm_task = None, -1, -1
        warm_shapes, failed_shapes = set(), {}

        def forward(*args, **kwargs):
            nonlocal compiled, eager_task, warm_task
            if not self.active or eager_task == self.task or not self.allow_compile:
                return original(*args, **kwargs)
            sequences = [value for value in args[:2] if isinstance(value, torch.Tensor) and value.ndim == 3]
            shape = tuple(value.shape[1] for value in sequences)
            if failed_shapes.get(self.compile_layout) == shape:
                return original(*args, **kwargs)
            from torch._dynamo.exc import RecompileError, TorchDynamoException
            from torch.fx.experimental.symbolic_shapes import ConstraintViolationError
            self.check()
            try:
                if compiled is None:
                    compiled = torch.compile(original, fullgraph=False, mode="default")
                # The same image-token count also occurs in both RoPE tables.
                # Leaving those static specializes a warm block to its first canvas.
                for value in sequences:
                    torch._dynamo.maybe_mark_dynamic(value, 1)
                if len(args) > 4 and isinstance(args[4], tuple):
                    for table in args[4]:
                        if isinstance(table, torch.Tensor) and table.ndim == 2:
                            torch._dynamo.maybe_mark_dynamic(table, 0)
                if len(args) > 5 and isinstance(args[5], torch.Tensor) and args[5].ndim == 3:
                    torch._dynamo.maybe_mark_dynamic(args[5], 1)
                # Sage can specialize inside a graph break even with dynamic RoPE.
                # Let the first call check/rebuild its graph for each CFG input
                # and HiRes canvas. Identical guards reuse PyTorch's cached graph.
                if warm_task != self.task:
                    warm_task = self.task
                    warm_shapes.clear()
                with torch.compiler.set_stance("fail_on_recompile" if shape in warm_shapes else "default"):
                    output = compiled(*args, **kwargs)
                warm_shapes.add(shape)
            except (TorchDynamoException, ConstraintViolationError, RuntimeError) as error:
                device_error = self._device_failure(error, torch)
                if device_error is not None:
                    raise device_error
                # PyTorch 2.8 omits the period present in 2.9's stance error.
                if isinstance(error, RecompileError) or str(error).startswith(
                    "Detected recompile when torch.compile stance is 'fail_on_recompile'"
                ):
                    eager_task = self.task
                    self.recompile_skips += 1
                elif isinstance(error, (TorchDynamoException, ConstraintViolationError)):
                    # Keep a bad specialization from disabling a previously usable canvas.
                    failed_shapes[self.compile_layout] = shape
                    eager_task = self.task
                    failure = type(error).__name__
                    self.failures.add(failure if failure in ("TorchDynamoException", "BackendCompilerFailed",
                        "ConstraintViolationError", "Unsupported", "InternalTorchDynamoError", "UserError",
                        "RecompileLimitExceeded") else "CompilerError")
                else:
                    raise
                return original(*args, **kwargs)
            self.compiled_calls += 1
            self.check()
            return output

        return forward

    @staticmethod
    def _device_failure(error, torch):
        seen, failure = set(), None
        while error is not None and id(error) not in seen:
            seen.add(id(error))
            if isinstance(error, torch.cuda.OutOfMemoryError):
                return error
            if any(message in str(error).lower() for message in ("cuda error:", "device-side assert", "out of memory")):
                failure = error
            error = error.__cause__ or error.__context__ or getattr(error, "inner_exception", None)
        return failure

    def phase(self, name):
        if not self.active or name == self.phase_name:
            return
        now = time.perf_counter()
        if self.phase_name is not None:
            self.timings[self.phase_name] = self.timings.get(self.phase_name, 0) + now - self.phase_started
        if name != "sampling":
            self.cross_attention.clear()
            self.cross_attention_bytes = 0
        self.phase_name = name if name in ("encoding", "sampling", "decoding") else None
        self.phase_started = now

    @contextmanager
    def track(self, pipeline, stage, check, *, optimize_attention=False):
        self.task += 1
        self.active, self.check = True, check
        self.rope_hits = self.rope_misses = self.rope_bytes = 0
        self.compiled_calls = self.recompile_skips = 0
        self.cross_attention_hits = self.cross_attention_peak = self.cross_attention_bytes = 0
        self.cross_attention_budget = 0
        self.timings, self.phase_name, self.phase_started = {}, None, time.perf_counter()
        placement = pipeline._huiyu_memory.observation()
        transformer = next(row for row in placement["components"] if row["name"] == "transformer")
        has_adapters = bool(getattr(pipeline.transformer, "peft_config", None))
        optimize_attention = (optimize_attention and transformer["mode"] == "resident"
                              and self.kernel_backend == "triton-cosmos-v1" and not pipeline.transformer.training)
        self.compile_layout = (has_adapters, optimize_attention)
        self.allow_compile = transformer["mode"] != "leaf_level"
        if self.cache_cross_attention and transformer["mode"] == "component":
            # Use only the headroom left after the full denoiser and the
            # scheduler's activation reserve. Layered offload has no such budget.
            headroom = placement["weightBudgetBytes"] - transformer["weightBytes"]
            self.cross_attention_budget = max(0, min(MAX_CROSS_ATTENTION_BYTES, headroom))
        handles = []
        processors = []
        def enter(name):
            if self.phase_name != name:
                stage(name)
        try:
            if optimize_attention:
                for block in pipeline.transformer.transformer_blocks:
                    processor = block.attn1.processor
                    if hasattr(processor, "bind_packed_qkv"):
                        processors.append(processor)
                        if has_adapters or not self.use_sage:
                            processor.compiled_lora_attention = True
                        else:
                            processor.bind_packed_qkv(block.attn1)
            for component, name in ((pipeline.text_encoder, "encoding"), (pipeline.text_conditioner, "encoding"),
                                    (pipeline.transformer, "sampling")):
                handles.append(component.register_forward_pre_hook(lambda *_args, name=name: enter(name)))
            yield
        finally:
            for processor in processors:
                processor.qkv_weight = None
                processor.compiled_lora_attention = False
            self.phase(None)
            for handle in handles:
                handle.remove()
            self.result = dict(schemaVersion=1, timingMode="cpu-wall-no-extra-sync", timingsAreAdditive=False,
                kernelBackend=self.kernel_backend, kernelScope="configured",
                timings=dict(self.timings), ropeCache=dict(hits=self.rope_hits, misses=self.rope_misses, bytes=self.rope_bytes),
                compile=dict(compiledBlockCalls=self.compiled_calls, recompileSkips=self.recompile_skips,
                             failures=sorted(self.failures), leafOffload=not self.allow_compile), performanceVerified=False)
            if self.cache_cross_attention:
                self.result["crossAttentionCache"] = dict(hits=self.cross_attention_hits, peakBytes=self.cross_attention_peak)
            self.rope.clear()
            self.cross_attention.clear()
            self.active, self.check = False, lambda: None
