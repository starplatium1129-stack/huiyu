"""Budgeted GPU retention over immutable CPU/file-backed weights.

Reuse Diffusers' group discovery and hooks. Keep fitting groups on the GPU across
sampling steps; overflow groups restore their original CPU views, never copy GPU
weights to new RAM or serialize them to a second checkpoint.
"""
from huiyu_worker_lifecycle import load_sibling

memory = load_sibling("native_memory")


def activation_reserve(pixels, image_conditioned):
    return max((2 if image_conditioned else 1) * 1024**3,
               512 * 1024**2 + pixels * (1024 if image_conditioned else 512))


class Residency(memory.Residency):
    def __init__(self, components, policy, pixels, *, image_conditioned, decode_pixels, retain_components=False,
                 stream_text=False, stream_mapped_dit=False):
        self.records, self.entry_hooks, self.active = [], [], None
        self.readers, self.staging, self.staging_views = {}, None, None
        self.copy_events, self.copy_active, self.copy_index = [], [False, False], 0
        self.control = None
        self.retain_components = retain_components
        self.retention_requested = retain_components
        self.stream_text = stream_text
        self.stream_mapped_dit = stream_mapped_dit
        self.cast_reserve = 0
        self.block_reserves = {}
        self.decode_reserve = max(1024**3, decode_pixels * 1536)
        super().__init__(components, policy, activation_reserve=activation_reserve(pixels, image_conditioned))
        if retain_components:
            import torch
            self.cast_reserve = max((sum(t.numel() * 2 for t in module.parameters(recurse=False)
                if t.dtype == torch.float8_e4m3fn) for component in self.modules.values()
                for module in component.modules() if not (getattr(module, "_huiyu_packed_linear", False)
                                                          and module.fast)), default=0)
        self.report["strategy"] = "mapped-retained-offload-v1"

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
        apply_group_offloading(module, onload_device=torch.device("cuda:0"),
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
            offloaded = {tensor: (torch.empty(0, dtype=torch.bfloat16) if source.dtype == torch.float16 else source)
                         for tensor, source in original.items()}
            record = dict(name=name, sources=original, offloaded=offloaded, keep=keep, group=group, bytes=amount,
                          vision_only=bool(tensors) and all(id(tensor) in vision_tensors for tensor in tensors))
            self.records.append(record)
            self.restore(record)

            def onload(record=record):
                self.enter(record["name"])
                self.load_record(record)

            def offload(record=record):
                if not record["keep"] or self.active != record["name"]:
                    self.restore(record)

            group.onload_, group.offload_ = onload, offload
        self.entry_hooks.append(module.register_forward_pre_hook(lambda *_args: self.enter(name)))
        row.update(mode=mode, blocksPerGroup=1, retainedWeightBytes=sum(
            source.numel() * source.element_size() for record in self.records
            if record["name"] == name and record["keep"] for source in record["sources"].values()))
        self.manager.add(name, module)

    def load_record(self, record):
        warm_text = record["name"] == "text_encoder" and record.get("loaded_once", False)
        for tensor, source in record["sources"].items():
            if self.control is not None:
                self.control.check()
            if tensor.device.type != "cuda":
                tensor.data = self.to_cuda(source, record["keep"] or record["name"] == "text_encoder",
                                           mapped_pages=warm_text)
        record["loaded_once"] = True

    def to_cuda(self, source, retain, *, mapped_pages=False):
        import torch
        mapped_pages = mapped_pages or (self.stream_mapped_dit and not retain)
        location = getattr(source.untyped_storage(), "_huiyu_file_slice", None)
        size = source.numel() * source.element_size()
        dtype = torch.bfloat16 if source.dtype == torch.float16 else source.dtype
        if not (retain or mapped_pages) or location is None or not source.is_contiguous() or size < 16 * 1024**2:
            return source.to(device="cuda:0", dtype=dtype, non_blocking=False)
        # Like Comfy's fast-disk path, avoid faulting a complete mapped tensor
        # through CUDA's pageable-memory upload. Two bounded pinned buffers
        # overlap file reads and transfers without staging a second checkpoint.
        if self.staging is None:
            self.staging = torch.empty((2, 32 * 1024**2), dtype=torch.uint8, pin_memory=True)
            self.staging_views = [memoryview(buffer.numpy()) for buffer in self.staging]
            self.copy_events = [torch.cuda.Event(), torch.cuda.Event()]
        # Keep the originally opened file, including across drive-letter remaps;
        # never reopen an unprotected path halfway through a request.
        stream = location[0]
        self.readers[id(stream)] = stream
        if mapped_pages:
            # A streamed denoiser or warm text encoder revisits hot OS file
            # cache pages; copying from its read-only view avoids unbuffered
            # FileIO readinto syscalls while keeping transfers pinned.
            source_bytes = source.view(torch.uint8).reshape(-1)
        else:
            stream.seek(location[1] + source.storage_offset() * source.element_size())
        target = torch.empty_like(source, device="cuda:0")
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
            elif stream.readinto(self.staging_views[slot][:count]) != count:
                raise OSError("Checkpoint ended during pinned weight upload")
            target_bytes[offset:offset + count].copy_(self.staging[slot, :count], non_blocking=True)
            self.copy_events[slot].record(torch.cuda.current_stream())
            self.copy_active[slot] = True
        return target.to(dtype=dtype)

    @staticmethod
    def restore(record):
        for tensor, source in record["offloaded"].items():
            tensor.data = source

    def enter(self, name):
        import torch
        if self.active == name:
            return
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
        # Allocate retained weights before activations. Interleaving their long
        # lifetimes with short FFN buffers fragments Windows' CUDA allocator and
        # can spill to shared RAM even while live tensors fit in dedicated VRAM.
        for record in self.records:
            if record["name"] == name and record["keep"]:
                self.load_record(record)
        if name == "vae":
            weights = memory.tensor_bytes(self.modules["vae"]) if self.retain_components else 0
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
        self.make_room(required)
        vae.use_tiling = torch.cuda.mem_get_info()[0] < required

    def make_room(self, required):
        import torch
        free, _ = torch.cuda.mem_get_info()
        released, seen = 0, set()
        # Reclaim text weights before retiring the denoiser, which will be used
        # again for the next image. Legacy offload retains only the denoiser.
        order = ("text_encoder", "transformer") if self.retain_components else ("transformer",)
        candidates = [record for name in order for record in reversed(self.records) if record["name"] == name]
        for record in candidates:
            if free + released >= required:
                break
            for tensor in record["sources"]:
                if tensor.device.type == "cuda" and id(tensor) not in seen:
                    seen.add(id(tensor))
                    released += tensor.numel() * tensor.element_size()
            self.restore(record)
        if released:
            torch.cuda.empty_cache()

    def finish(self):
        # Retain denoiser weights across decode and the next request. They remain
        # owned by the existing native worker and are released on handoff/timeout.
        for record in self.records:
            if record["name"] != "transformer":
                self.restore(record)

    def plan(self, pixels, *, image_conditioned=False, control=None, decode_pixels, available_bytes=None,
             capacity_bytes=None, lookahead_bytes=None, activation_bytes=None):
        import torch
        self.control = control
        self.decode_reserve = max(1024**3, decode_pixels * 1536)
        torch.cuda.empty_cache()
        free, _ = torch.cuda.mem_get_info()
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
        allocatable = min(free, available_bytes) if available_bytes is not None else free
        capacity = allocatable + sum(t.numel() * t.element_size() for t in owned.values())
        if capacity_bytes is not None:
            capacity = min(capacity, capacity_bytes)
        budget = max(0, capacity - reserve)
        self.report.update(freeBytes=free, activationReserveBytes=reserve, weightBudgetBytes=budget)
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
        for record in self.records:
            self.restore(record)
        super().offload_all()

    def close(self):
        for event, active in zip(self.copy_events, self.copy_active):
            if active:
                event.synchronize()
        super().close()
        for hook in self.entry_hooks:
            hook.remove()
        self.entry_hooks.clear()
        self.records.clear()
        for reader in self.readers.values():
            reader.close()
        self.readers.clear()
        self.staging_views = self.staging = None
        self.copy_events.clear()
        self.block_reserves.clear()
        self.control = None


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
            commit = load_sibling("video_memory").available_commit()
            if commit is not None:
                headroom = max(0, commit - 2 * 1024**3)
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
        commit = load_sibling("video_memory").available_commit()
        if commit is not None:
            available = min(available, max(0, commit - 2 * 1024**3))
        # Limit growth to half the expired prefill arena after K/V staging.
        # The remaining slabs can be reused by the target's transient kernels.
        expired = max(0, reusable - prefix_layer_bytes - 2 * staging_layer_bytes)
        room = min(savings, available - reserve - block_bytes, expired // 2)
        main_blocks = set(self.modules["transformer"].transformer_blocks)
        promoted = 0
        for record in self.records:
            modules = record["group"].modules
            if (not record["keep"] and 0 < record["bytes"] <= room and len(modules) == 1
                    and modules[0] in main_blocks):
                record["keep"] = True  # Uploaded by its normal next-use hook.
                promoted += record["bytes"]
                room -= record["bytes"]
        if promoted:
            # The long-lived weights need contiguous slabs. Release fragmented
            # prefill scratch once at the phase boundary before their first use.
            torch.cuda.empty_cache()
        return promoted

    def make_room(self, required):
        import torch
        if self.capacity is not None:
            free, _ = torch.cuda.mem_get_info(self.device)
            allowed = max(0, self.capacity - torch.cuda.memory_reserved(self.device))
            required += max(0, free - allowed)
        super().make_room(required)
