"""Budgeted GPU retention over immutable CPU/file-backed weights.

Reuse Diffusers' group discovery and hooks. Keep fitting groups on the GPU across
sampling steps; overflow groups restore their original CPU views, never copy GPU
weights to new RAM or serialize them to a second checkpoint.
"""
from huiyu_worker_lifecycle import load_sibling

memory = load_sibling("native_memory")
_FILE_STREAM_MIN_BYTES = 1024**2
_HOST_PHYS_FLOOR = 2 * 1024**3
_HOST_PHYS_STREAM_THRESHOLD = 4 * 1024**3
_HOST_COMMIT_RESERVE = 1024**3


def read_file_slice(stream, offset, view):
    """Read an exact byte range from an unbuffered file handle into a buffer view."""
    stream.seek(offset)
    total = len(view)
    read = 0
    while read < total:
        chunk = stream.readinto(view[read:])
        if not chunk:
            raise OSError("Checkpoint ended during pinned weight upload")
        read += chunk


def activation_reserve(pixels, image_conditioned):
    return max((2 if image_conditioned else 1) * 1024**3,
               512 * 1024**2 + pixels * (1024 if image_conditioned else 512))


class Residency(memory.Residency):
    def __init__(self, components, policy, pixels, *, image_conditioned, decode_pixels, retain_components=False,
                 stream_text=False, stream_mapped_dit=False, dynamic_blocks=False, device="cuda:0",
                 preserve_dtype=False, async_block_upload=False):
        import torch
        self.records, self.entry_hooks, self.active = [], [], None
        self.demand = memory.DynamicBlocks() if dynamic_blocks else None
        self.preserve_dtype = preserve_dtype
        self.async_block_upload = async_block_upload
        self.staging = self.staging_views = None
        self.copy_events, self.copy_active, self.copy_index = [], [False, False], 0
        self.working_set_trims = 0
        self.control = None
        self.retain_components = retain_components
        self.retention_requested = retain_components
        self.stream_text = stream_text
        self.stream_mapped_dit = stream_mapped_dit
        self.cast_reserve = 0
        self.block_reserves = {}
        self.decode_reserve = max(1024**3, decode_pixels * 1536)
        super().__init__(components, policy, activation_reserve=activation_reserve(pixels, image_conditioned), device=device)
        if retain_components:
            self.cast_reserve = max((sum(t.numel() * 2 for t in module.parameters(recurse=False)
                if t.dtype == torch.float8_e4m3fn) for component in self.modules.values()
                for module in component.modules() if not (getattr(module, "_huiyu_packed_linear", False)
                                                          and module.fast)), default=0)
        self.report["strategy"] = "dynamic-block-offload-v1" if self.demand else "mapped-retained-offload-v1"

    def add(self, name, module):
        import torch
        if self.policy == "resident" or not isinstance(module, torch.nn.Module):
            return super().add(name, module)
        self.modules[name] = module
        size = memory.tensor_bytes(module)
        row = dict(name=name, mode="component", weightBytes=size)
        self.report["components"].append(row)
        if name not in ("text_encoder", "transformer"):
            # VAE encode/decode bypasses forward; enter at its actual submodules.
            for child in (getattr(module, "encoder", None), getattr(module, "decoder", None)):
                if isinstance(child, torch.nn.Module):
                    self.entry_hooks.append(child.register_forward_pre_hook(
                        lambda *_args, name=name: self.enter(name)))
            self.manager.add(name, module)
            return
        from diffusers.hooks.group_offloading import apply_group_offloading
        ancestors, blocks, remainder = memory.block_layout(module)
        if name == "text_encoder":
            ancestors.add("embed_tokens")
        largest = max((memory.tensor_bytes(block) for block in blocks), default=0)
        self.block_reserves[name] = largest
        budget = self.report["weightBudgetBytes"]
        mode = "block_level" if blocks and largest + remainder <= budget else "leaf_level"
        self.grouped.append(module)
        apply_group_offloading(module, onload_device=self.device,
            offload_device=torch.device("cpu"), offload_type=mode,
            num_blocks_per_group=1 if mode == "block_level" else None,
            block_modules=sorted(ancestors), use_stream=False, non_blocking=False)
        seen, available = set(), max(0, budget - largest)
        # Root/ancestor groups can hold weights needed while a child computes;
        # reserve them before choosing which transformer blocks stay resident.
        groups = []
        for child in module.modules():
            registry = getattr(child, "_diffusers_hook", None)
            hook = registry.get_hook("group_offloading") if registry is not None else None
            if hook is not None and id(hook.group) not in seen:
                seen.add(id(hook.group))
                groups.append(hook.group)
        live = {id(tensor) for tensor in (*module.parameters(), *module.buffers())}
        vision = getattr(getattr(module, "model", module), "visual", None) if name == "text_encoder" else None
        vision_tensors = ({id(tensor) for tensor in (*vision.parameters(), *vision.buffers())}
                          if isinstance(vision, torch.nn.Module) else set())
        first = len(self.records)
        for group in groups:
            tensors = {tensor for child in group.modules for tensor in (*child.parameters(), *child.buffers())}
            tensors.update(group.parameters)
            tensors.update(group.buffers)
            tensors = {tensor for tensor in tensors if id(tensor) in live}
            # Hook installation calls .to(cpu); MOSS regenerates its nonpersistent
            # RoPE bands there. Capture the resulting tensors, not stale buffers.
            original = {tensor: tensor.detach() for tensor in tensors}
            amount = sum(source.numel() * source.element_size() for source in original.values())
            keep = size <= budget or amount <= available
            if keep:
                available -= amount
            offloaded = {tensor: (torch.empty(0, dtype=torch.bfloat16) if not self.preserve_dtype and source.dtype == torch.float16 else source)
                         for tensor, source in original.items()}
            record = dict(name=name, sources=original, offloaded=offloaded, keep=keep, group=group, bytes=amount,
                          vision_only=bool(tensors) and all(id(tensor) in vision_tensors for tensor in tensors))
            self.records.append(record)
            self.restore(record)

            def onload(record=record):
                self.enter(record["name"])
                if "device_probe" in record:
                    if self.control is not None:
                        self.control.check()
                    self.demand.load(record, self)
                else:
                    self.load_record(record)

            def offload(record=record):
                if "device_probe" in record:
                    self.demand.finish(record, self.restore)
                elif not record["keep"] or self.active != record["name"]:
                    self.restore(record)

            group.onload_, group.offload_ = onload, offload
        if self.demand and name == "transformer":
            self.demand.register(module, mode, self.records[first:])
        self.entry_hooks.append(module.register_forward_pre_hook(lambda *_args: self.enter(name)))
        row.update(mode=mode, blocksPerGroup=1, retainedWeightBytes=sum(
            source.numel() * source.element_size() for record in self.records
            if record["name"] == name and record["keep"] for source in record["sources"].values()))
        self.manager.add(name, module)

    def load_record(self, record):
        warm_text = record["name"] == "text_encoder" and record.get("loaded_once", False)
        if self.demand and "device_probe" not in record:
            incoming = sum(source.numel() * source.element_size() for tensor, source in record["sources"].items()
                           if tensor.device != self.device)
            if incoming:
                self.make_room(self.demand.reserve + incoming, blocks_only=True)
        # These immutable Anima weights stay owned by the record until the
        # worker retires. Submit a streamed block on its consumer's stream;
        # the next kernel already waits for all its DMA in stream order.
        stream_on_demand = (self.async_block_upload and "device_probe" in record
                            and (not record["keep"] or record.get("loaded_once", False)))
        for tensor, source in record["sources"].items():
            if self.control is not None:
                self.control.check()
            if tensor.device.type != "cuda":
                if stream_on_demand:
                    tensor.data = source.to(self.device, non_blocking=True)
                else:
                    tensor.data = self.to_cuda(source, record["keep"] or record["name"] == "text_encoder",
                                               mapped_pages=warm_text)
        record["loaded_once"] = True

    def trim_working_set(self):
        if memory.trim_working_set():
            self.working_set_trims += 1
            self.report["workingSetTrims"] = self.working_set_trims
            return True
        return False

    def release_staging(self):
        if self.staging is not None:
            for event, active in zip(self.copy_events, self.copy_active):
                if active:
                    event.synchronize()
            self.staging_views = self.staging = None
            self.copy_events, self.copy_active, self.copy_index = [], [False, False], 0

    def refresh_budget(self):
        budget = super().refresh_budget()
        host = memory.host_memory()
        if host is not None:
            if host.avail_phys < _HOST_PHYS_FLOOR:
                self.trim_working_set()
                host = memory.host_memory() or host
            self.report.update(availablePhysicalBytes=host.avail_phys, availableCommitBytes=host.avail_commit)
            budget = min(budget, max(0, host.avail_commit - _HOST_COMMIT_RESERVE))
            if host.avail_phys < _HOST_PHYS_FLOOR:
                budget = min(budget, max(0, host.avail_phys - 512 * 1024**2))
            self.report["weightBudgetBytes"] = budget
        return budget

    def to_cuda(self, source, retain, *, mapped_pages=False, file_stream=False, preserve_dtype=None):
        import torch
        mapped_pages = mapped_pages or (self.stream_mapped_dit and not retain and not file_stream)
        location = getattr(source.untyped_storage(), "_huiyu_file_slice", None)
        file_ready = location is not None and not location[0].closed
        if mapped_pages and not file_stream and file_ready:
            avail_phys = memory.available_physical()
            if avail_phys is not None and avail_phys < _HOST_PHYS_STREAM_THRESHOLD:
                file_stream, mapped_pages = True, False
        use_file_stream = file_stream and not mapped_pages
        size = source.numel() * source.element_size()
        keep_dtype = self.preserve_dtype if preserve_dtype is None else preserve_dtype
        dtype = torch.bfloat16 if not keep_dtype and source.dtype == torch.float16 else source.dtype
        min_bytes = _FILE_STREAM_MIN_BYTES if use_file_stream else 16 * 1024**2
        if not (retain or mapped_pages or use_file_stream) or not file_ready or not source.is_contiguous() or size < min_bytes:
            return source.to(device=self.device, dtype=dtype, non_blocking=False)
        # Like Comfy's fast-disk path, avoid faulting a complete mapped tensor
        # through CUDA's pageable-memory upload. Two bounded pinned buffers
        # overlap file reads and transfers without staging a second checkpoint.
        if self.staging is None:
            page = memory.pinned_page_bytes(32 * 1024**2)
            if not page:
                return source.to(device=self.device, dtype=dtype)
            try:
                self.staging = torch.empty((2, page), dtype=torch.uint8, pin_memory=True)
            except (torch.OutOfMemoryError, MemoryError):
                return source.to(device=self.device, dtype=dtype)
            self.staging_views = [memoryview(buffer.numpy()) for buffer in self.staging]
            self.copy_events = [torch.cuda.Event(), torch.cuda.Event()]
            self.copy_active = [False, False]
            self.copy_index = 0
        # Keep the originally opened file, including across drive-letter remaps;
        # never reopen an unprotected path halfway through a request.
        stream = location[0]
        file_offset = location[1] + source.storage_offset() * source.element_size()
        if mapped_pages:
            # A streamed denoiser or warm text encoder revisits hot OS file
            # cache pages; copying from its read-only view avoids unbuffered
            # FileIO readinto syscalls while keeping transfers pinned.
            source_bytes = source.view(torch.uint8).reshape(-1)
        target = torch.empty_like(source, device=self.device)
        target_bytes = target.view(torch.uint8).reshape(-1)
        capacity = self.staging.shape[1]
        for offset in range(0, size, capacity):
            if self.control is not None:
                self.control.check()
            slot = self.copy_index % 2
            self.copy_index += 1
            if self.copy_active[slot]:
                self.copy_events[slot].synchronize()
            count = min(size - offset, capacity)
            if mapped_pages:
                self.staging[slot, :count].copy_(source_bytes[offset:offset + count])
            else:
                read_file_slice(stream, file_offset + offset, self.staging_views[slot][:count])
            target_bytes[offset:offset + count].copy_(self.staging[slot, :count], non_blocking=True)
            self.copy_events[slot].record(torch.cuda.current_stream(self.device))
            self.copy_active[slot] = True
        return target if target.dtype == dtype else target.to(dtype=dtype)

    @staticmethod
    def restore(record):
        for tensor, source in record["offloaded"].items():
            tensor.data = source

    def stage_offloads(self, hooks, model_id, model, execution_device):
        if self.demand:
            # Accelerate may upload the whole codec inside encode/decode, before
            # any of its ordinary PyTorch child hooks have a chance to run.
            if model is self.modules.get("vae"):
                self.enter("vae")
            elif model is self.modules.get("text_conditioner"):
                self.enter("text_conditioner")
                self.make_room(self.demand.reserve + memory.tensor_bytes(model), blocks_only=True)
        return hooks

    def enter(self, name):
        import torch
        if self.active == name:
            return
        previous = self.active
        for record in self.records:
            # A warm prompt may encode around the live denoiser, but its text
            # weights must retire before sampling allocates joint-attention/FFN
            # activations. Keeping both almost fills 16 GB and Windows pages GPU
            # memory instead of failing promptly, stalling the next phase.
            if ((name == "transformer" and record["name"] == "text_encoder")
                    or (not self.retain_components and record["name"] != name
                        and not (name == "vae" and record["name"] == "transformer"))):
                self.restore(record)
        self.active = name
        for other_name, module in self.modules.items():
            if other_name != name and other_name not in ("text_encoder", "transformer"):
                for hook in self.manager.model_hooks or ():
                    if hook.model is module:
                        hook.offload()
        torch.cuda.empty_cache()
        if previous is not None:
            self.trim_working_set()
        # Allocate retained weights before activations. Interleaving their long
        # lifetimes with short FFN buffers fragments Windows' CUDA allocator and
        # can spill to shared RAM even while live tensors fit in dedicated VRAM.
        for record in self.records:
            if record["name"] == name and record["keep"] and "device_probe" not in record:
                self.load_record(record)
        if name == "vae":
            vae = self.modules["vae"]
            if self.demand:
                weights = memory.tensor_bytes(vae) if next(vae.parameters()).device != self.device else 0
            else:
                weights = memory.tensor_bytes(vae) if self.retain_components else 0
            self.make_room(self.decode_reserve + weights)

    def prepare_manga_vae(self, pixels, *, decode):
        import torch
        # Choose full-frame or tiled inference before the VAE dispatches to
        # its encoder/decoder. Their own module entry hooks run too late.
        vae = self.modules["vae"]
        self.enter("vae")
        # Wan's single-frame row strips bound intermediates. Comfy budgets
        # 600 elements per input pixel to encode and 900 per output pixel to decode.
        activations = pixels * (900 if decode else 600) * vae.dtype.itemsize
        required = memory.tensor_bytes(vae) + max(self.decode_reserve, activations)
        free, _ = self.make_room(required)
        vae.use_tiling = free < required

    def available(self):
        import torch
        if self.demand:
            return memory.cuda_room(self.device, reuse_limit=getattr(self.demand, "largest", 0),
                                    capacity=self.demand.capacity)
        return torch.cuda.mem_get_info(self.device)[0]

    def make_room(self, required, *, blocks_only=False):
        import torch
        room = self.available()
        if room >= required:
            return room, 0
        order = ("text_encoder", "transformer") if self.retain_components else ("transformer",)
        candidates = (reversed(self.demand.blocks) if blocks_only else
                      (r for name in order for r in reversed(self.records) if r["name"] == name))
        released = pending = 0
        for record in candidates:
            if self.demand and id(record) in self.demand.executing:
                continue
            size = sum(t.numel() * t.element_size() for t in record["sources"] if t.device == self.device)
            if not size:
                continue
            self.restore(record)
            if self.demand and "device_probe" in record:
                self.demand.stats["pressureEvictedBytes"] += size
            released += size
            pending += size
            if room + pending >= required:
                torch.cuda.empty_cache()
                room, pending = self.available(), 0
                if room >= required:
                    break
        if pending:
            torch.cuda.empty_cache()
            room = self.available()
        return room, released

    def finish(self):
        # Retain denoiser weights across decode and the next request. They remain
        # owned by the existing native worker and are released on handoff/timeout.
        for record in self.records:
            if record["name"] != "transformer":
                self.restore(record)
        if self.demand:
            for hook in self.manager.model_hooks or ():
                if hook.model not in self.grouped:
                    hook.offload()
            self.active = self.control = None

    def plan(self, pixels, *, image_conditioned=False, control=None, decode_pixels, available_bytes=None,
             capacity_bytes=None, lookahead_bytes=None, activation_bytes=None):
        import torch
        self.control = control
        self.decode_reserve = max(1024**3, decode_pixels * 1536)
        torch.cuda.empty_cache()
        free, _ = torch.cuda.mem_get_info(self.device)
        if callable(available_bytes):
            available_bytes = available_bytes()
        owned = {id(tensor): tensor for module in self.modules.values()
                 for tensor in (*module.parameters(), *module.buffers()) if tensor.device.type == "cuda"}
        # Cold loading has no denoiser to preserve: let the first text pass use
        # its normal budget. Warm requests can stream text around live denoiser
        # weights instead of uploading the same denoiser again after every edit.
        self.retain_components = self.retention_requested and any(
            tensor.device.type == "cuda" for tensor in self.modules["transformer"].parameters())
        workspace = activation_reserve(pixels, image_conditioned) if activation_bytes is None else activation_bytes
        reserve = workspace + self.cast_reserve
        if lookahead_bytes is not None:
            # The ordinary streamed group below pays for the current device
            # slot. Only the additional, concurrent lookahead is charged here.
            reserve += lookahead_bytes
        elif self.stream_text:
            # These denoisers have large joint-attention blocks. Leave another
            # block of headroom for transient allocations on shared desktops.
            reserve += self.block_reserves.get("transformer", 0)
        allocatable = memory.cuda_room(self.device, reuse_limit=0) if self.demand else free
        if available_bytes is not None:
            allocatable = min(allocatable, available_bytes)
        host = memory.host_memory()
        if host is not None:
            if host.avail_phys < _HOST_PHYS_FLOOR:
                self.trim_working_set()
                host = memory.host_memory() or host
            self.report.update(availablePhysicalBytes=host.avail_phys, availableCommitBytes=host.avail_commit)
            if host.avail_phys < _HOST_PHYS_FLOOR:
                allocatable = min(allocatable, max(0, host.avail_phys - 1024**3))
        capacity = allocatable + sum(t.numel() * t.element_size() for t in owned.values())
        if capacity_bytes is not None:
            capacity = min(capacity, capacity_bytes)
        budget = max(0, capacity - reserve)
        self.report.update(freeBytes=free, activationReserveBytes=reserve, weightBudgetBytes=budget)
        if self.demand:
            self.demand.begin(reserve, capacity_bytes)
        remaining = budget
        text_stream = max((record["bytes"] for record in self.records
                          if record["name"] == "text_encoder" and not record["vision_only"]), default=0)
        # The full-precision denoiser gets first claim. Text groups share
        # the remaining budget instead of evicting the denoiser at each prompt.
        rows = self.report["components"]
        if self.retain_components:
            rows = sorted(rows, key=lambda row: row["name"] != "transformer")
        for row in rows:
            records = [record for record in self.records if record["name"] == row["name"]]
            if not records:
                continue
            component_budget = remaining if self.retain_components else budget
            if self.retain_components and row["name"] == "transformer" and lookahead_bytes is None:
                component_budget = max(0, component_budget - text_stream)
            streamed = self.block_reserves[row["name"]]
            for _ in range(2):
                available = max(0, component_budget - streamed)
                for record in records:
                    # Text-only prompts never execute the vision tower. Image
                    # encoders stream their consumed layers to leave room for prefill.
                    unused = record["vision_only"] and not image_conditioned
                    retain = not unused and not ((image_conditioned or self.stream_text) and row["name"] == "text_encoder")
                    record["keep"] = retain and (row["weightBytes"] <= component_budget or record["bytes"] <= available)
                    if record["keep"]:
                        available -= record["bytes"]
                    else:
                        self.restore(record)
                needed = max((record["bytes"] for record in records if not record["keep"]
                              and not (record["vision_only"] and not image_conditioned)), default=0)
                if needed <= streamed:
                    break
                streamed = needed
            retained = {tensor: source for record in records if record["keep"]
                        for tensor, source in record["sources"].items()}
            row["retainedWeightBytes"] = sum(source.numel() * source.element_size() for source in retained.values())
            if self.retain_components:
                remaining = max(0, remaining - row["retainedWeightBytes"])

    def bind(self, pipeline):
        if self.manager is not None and not self.manager.model_hooks:
            self._activate()
        self.bound = True
        pipeline._huiyu_memory = self

    def offload_all(self):
        self.active = None
        if self.demand:
            self.demand.executing.clear()
        for record in self.records:
            self.restore(record)
        self.release_staging()
        super().offload_all()
        self.trim_working_set()

    def observation(self):
        report = super().observation()
        if self.demand:
            blocks = self.demand.blocks
            report["dynamicBlocks"] = dict(self.demand.stats, managedBlocks=len(blocks), retainedBytes=sum(
                r["bytes"] for r in blocks if r["device_probe"].device == self.device))
        return report

    def close(self):
        self.release_staging()
        super().close()
        for hook in self.entry_hooks:
            hook.remove()
        self.entry_hooks.clear()
        # Hooks are detached. Break group -> callback -> record -> group cycles
        # before the next model or LoRA group needs the CPU backing tensors.
        for record in self.records:
            vars(record["group"]).pop("onload_", None)
            vars(record["group"]).pop("offload_", None)
        self.records.clear()
        if self.demand:
            self.demand.blocks.clear()
        self.block_reserves.clear()
        self.control = None
        self.trim_working_set()


class QwenResidency(Residency):
    """Bound the BF16 image pipeline on WDDM, including its full-frame VAE."""
    capacity = None

    def plan(self, pixels, *, image_conditioned, control, decode_pixels):
        import os
        import torch
        self.target_pixels = decode_pixels if image_conditioned else 0
        self.capacity = headroom = None
        if os.name == "nt":
            total = torch.cuda.get_device_properties(self.device).total_memory
            self.capacity = total - min(total // 4, 4 * 1024**3)
            host = memory.host_memory()
            if host is not None:
                if host.avail_phys < _HOST_PHYS_FLOOR:
                    self.trim_working_set()
                    host = memory.host_memory() or host
                headroom = max(0, host.avail_commit - 2 * 1024**3)
                if host.avail_phys < _HOST_PHYS_FLOOR:
                    headroom = min(headroom, max(0, host.avail_phys - 1024**3))
        super().plan(pixels, image_conditioned=image_conditioned, control=control, decode_pixels=decode_pixels,
                     available_bytes=headroom, capacity_bytes=self.capacity)

    def retain_for_target(self, prefix_layer_bytes, staging_layer_bytes):
        """Trade expired reference-prefill workspace for repeatedly streamed DiT weights."""
        import torch
        if not self.target_pixels or self.capacity is None or self.active != "transformer":
            return 0
        # The target still attends to the prefix. Leave room for one joined
        # K/V pair, two upload slots and the ordinary target-only workspace.
        block_bytes = self.block_reserves["transformer"]
        reserve = activation_reserve(self.target_pixels, False) + block_bytes + prefix_layer_bytes + 2 * staging_layer_bytes
        savings = self.report["activationReserveBytes"] - reserve
        if not block_bytes or savings < block_bytes:
            return 0
        device = self.device
        used = torch.cuda.memory_allocated(device)
        free, _ = torch.cuda.mem_get_info(device)
        reusable = torch.cuda.memory_reserved(device) - used
        available = min(self.capacity - used, free + reusable - 1024**3)
        host = memory.host_memory()
        if host is not None:
            if host.avail_phys < _HOST_PHYS_FLOOR:
                self.trim_working_set()
                host = memory.host_memory() or host
            if host.avail_phys < _HOST_PHYS_FLOOR:
                return 0
            available = min(available, max(0, host.avail_commit - 2 * 1024**3))
        # Limit growth to half the expired prefill arena after K/V staging.
        # The remaining slabs can be reused by the target's transient kernels.
        expired = max(0, reusable - prefix_layer_bytes - 2 * staging_layer_bytes)
        room = min(savings, available - reserve - block_bytes, expired // 2)
        main_blocks = set(self.modules["transformer"].transformer_blocks)
        promoted = 0
        for record in self.records:
            modules = record["group"].modules
            if (not record["keep"] and 0 < record["bytes"] <= room and len(modules) == 1
                    and not ("device_probe" in record and record["device_probe"].device == self.device)
                    and modules[0] in main_blocks):
                record["keep"] = True  # Uploaded by its normal next-use hook.
                promoted += record["bytes"]
                room -= record["bytes"]
        if promoted:
            if self.demand:
                self.demand.reserve = reserve
            # The long-lived weights need contiguous slabs. Release fragmented
            # prefill scratch once at the phase boundary before their first use.
            torch.cuda.empty_cache()
        return promoted

    def make_room(self, required, *, blocks_only=False):
        import torch
        if self.capacity is not None and not self.demand:
            free, _ = torch.cuda.mem_get_info(self.device)
            allowed = max(0, self.capacity - torch.cuda.memory_reserved(self.device))
            required += max(0, free - allowed)
        return super().make_room(required, blocks_only=blocks_only)
