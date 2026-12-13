"""Budgeted component/block placement through pinned Diffusers offload APIs.

No prefetch streams: conditional Anima/TeaCache and dual video denoisers must
not leave an unvisited prefetched group on CUDA. Placement never changes dtype.
"""
import copy
import ctypes
import os
import time
from collections import Counter, namedtuple
from functools import cache


HostMemory = namedtuple("HostMemory", ("total_phys", "avail_phys", "total_commit", "avail_commit"))


class _MemoryStatus(ctypes.Structure):
    _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                ("total_phys", ctypes.c_uint64), ("avail_phys", ctypes.c_uint64),
                ("total_page", ctypes.c_uint64), ("avail_page", ctypes.c_uint64),
                ("total_virtual", ctypes.c_uint64), ("avail_virtual", ctypes.c_uint64),
                ("extended", ctypes.c_uint64)]


@cache
def _memory_status_api():
    api = ctypes.WinDLL("kernel32", winmode=0x800).GlobalMemoryStatusEx
    api.argtypes = [ctypes.POINTER(_MemoryStatus)]
    api.restype = ctypes.c_int
    return api


def _host_memory():
    if os.name != "nt":
        return None
    status = _MemoryStatus()
    status.length = ctypes.sizeof(status)
    return status if _memory_status_api()(ctypes.byref(status)) else None


def host_memory():
    status = _host_memory()
    if status is None:
        return None
    return HostMemory(status.total_phys, status.avail_phys, status.total_page, status.avail_page)


def available_commit():
    host = host_memory()
    return host.avail_commit if host else None


def available_physical():
    host = host_memory()
    return host.avail_phys if host else None


@cache
def _working_set_api():
    kernel32 = ctypes.WinDLL("kernel32", winmode=0x800)
    current = kernel32.GetCurrentProcess
    current.argtypes = []
    current.restype = ctypes.c_void_p
    empty = getattr(kernel32, "K32EmptyWorkingSet", None)
    if empty is not None:
        empty.argtypes = [ctypes.c_void_p]
        empty.restype = ctypes.c_int
        return current, empty, None
    trim = kernel32.SetProcessWorkingSetSize
    trim.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t]
    trim.restype = ctypes.c_int
    return current, None, trim


def trim_working_set():
    """Return clean file-backed and idle pages to the Windows Standby List."""
    if os.name != "nt":
        return False
    try:
        current, empty, trim = _working_set_api()
        handle = current()
        if empty is not None:
            return bool(empty(handle))
        limit = ctypes.c_size_t(-1).value
        return bool(trim(handle, limit, limit))
    except (OSError, AttributeError):
        return False


def pinned_page_bytes(maximum):
    """Size each of two DMA pages before allocating either one on Windows."""
    if os.name != "nt":
        return maximum
    status = _host_memory()
    if status is None:
        return 0
    room = min(status.avail_phys, status.avail_page) - 2 * 1024**3
    # Packed transfers also reinterpret aligned slices of each page as weights.
    size = (min(maximum, max(0, room) // 2) // 256) * 256
    return size if size >= 1024**2 else 0


class DesktopMemory:
    """Intersect the worker's WDDM budget with physical board space shared with other clients."""
    def __init__(self, props, wddm=None):
        self.wddm = wddm
        self.api = None
        if os.name != "nt":
            return
        class Memory(ctypes.Structure):
            _fields_ = [(key, ctypes.c_uint64) for key in ("total", "free", "used")]
        self.info, self.handle = Memory(), ctypes.c_void_p()
        try:
            api = ctypes.WinDLL("nvml.dll", winmode=0x800)
            uuid = str(props.uuid).removeprefix("GPU-")
            if api.nvmlInit_v2() == 0:
                if api.nvmlDeviceGetHandleByUUID(("GPU-" + uuid).encode(), ctypes.byref(self.handle)) == 0:
                    self.api = api
                else:
                    api.nvmlShutdown()
        except (OSError, AttributeError):
            pass

    def room(self):
        local = self.wddm.read(0) if self.wddm else None
        remaining = local.budget - local.usage if local is not None else None
        if self.api is not None and self.api.nvmlDeviceGetMemoryInfo(self.handle, ctypes.byref(self.info)) == 0:
            if remaining is None:
                return self.info.free - min(self.info.total // 8, 2 * 1024**3)
            return min(remaining, self.info.free)
        return remaining

    def observation(self):
        if self.wddm:
            local, shared = self.wddm.read(0), self.wddm.read(1)
            if local is not None:
                values = dict(wddmLocalBudgetBytes=local.budget, wddmLocalUsageBytes=local.usage)
                if shared is not None:
                    values["wddmNonLocalUsageBytes"] = shared.usage
                return values
        return {}

    def close(self):
        if self.wddm:
            self.wddm.close()
        if self.api is not None:
            self.api.nvmlShutdown()
            self.api = None


def desktop_memory(device):
    import torch
    index = device if isinstance(device, int) else torch.device(device).index
    return _desktop_memory(torch.cuda.current_device() if index is None else index)


@cache
def _desktop_memory(index):
    import atexit
    import torch
    wddm = None
    if os.name == "nt" and torch.version.cuda:
        from huiyu_worker_lifecycle import load_sibling
        wddm = load_sibling("wddm_budget").Budget.open(index)
    desktop = DesktopMemory(torch.cuda.get_device_properties(index), wddm)
    atexit.register(desktop.close)
    return desktop


def cuda_room(device, *, reuse_limit, capacity=None):
    """Additional allocatable bytes after desktop, host commit and allocator constraints."""
    import torch
    free, total = torch.cuda.mem_get_info(device)
    board = desktop_memory(device).room()
    host = host_memory()
    stats = torch.cuda.memory.memory_stats_as_nested_dict(device)
    reserved = stats["reserved_bytes"]["all"]["current"]
    reusable = max(0, reserved - stats["active_bytes"]["all"]["current"] - stats["inactive_split_bytes"]["all"]["current"])
    quota = int(total * torch.cuda.get_per_process_memory_fraction(device)) - reserved
    if board is not None:
        free = min(free, board)
    if host is not None:
        free = min(free, host.avail_commit - 2 * 1024**3)
        if host.avail_phys < 2 * 1024**3:
            free = min(free, max(0, host.avail_phys - 1024**3))
    room = min(quota, free) + min(reusable, reuse_limit)
    if capacity is not None:
        room = min(room, capacity - stats["allocated_bytes"]["all"]["current"])
    return max(0, room)


def require_local_block(device, size):
    """After eviction, reject a block that cannot fit even with ideal allocator reuse."""
    import torch
    budget = desktop_memory(device).wddm
    segment = budget.read(0) if budget else None
    if segment is None:
        return
    pooled = max(0, torch.cuda.memory_reserved(device) - torch.cuda.memory_allocated(device))
    growth = max(0, size - pooled)
    if growth > max(0, segment.budget - segment.usage):
        raise torch.OutOfMemoryError(
            f"CUDA out of memory: block needs at least {growth} new bytes, "
            f"WDDM local budget {segment.budget}, current usage {segment.usage}")


class DynamicBlocks:
    """Use the stage planner's eviction order, polling resident hits at most four times per second."""
    def __init__(self):
        self.blocks, self.executing = [], {}
        self.begin(0, None)

    def register(self, denoiser, mode, records):
        import torch
        stack = next((getattr(denoiser, name) for name in ("transformer_blocks", "layers", "blocks")
                      if isinstance(getattr(denoiser, name, None), torch.nn.ModuleList)), ())
        # A leaf-level plan can still cache independent Linear projections.
        # Parent and tied weights must keep their enclosing forward's lifetime.
        targets = set(stack) if mode == "block_level" else {
            child for block in stack for child in block.modules() if type(child) is torch.nn.Linear}
        owners = Counter(id(tensor) for record in records for tensor in record["sources"])
        for record in records:
            children = record["group"].modules
            if (record["bytes"] and len(children) == 1 and children[0] in targets
                    and all(owners[id(tensor)] == 1 for tensor in record["sources"])):
                record["device_probe"] = next(iter(record["sources"]))
                self.blocks.append(record)
        self.largest = max((record["bytes"] for record in self.blocks), default=0)

    def begin(self, reserve, capacity):
        self.reserve, self.capacity, self.next_check = reserve, capacity, 0
        self.stats = dict(blockHits=0, uploadedBytes=0, streamedBlocks=0, pressureEvictedBytes=0, uploadRetries=0)

    def load(self, record, owner):
        import torch
        released = 0
        if time.monotonic() >= self.next_check:
            _, released = owner.make_room(self.reserve, blocks_only=True)
            self.next_check = time.monotonic() + .25
        if record["device_probe"].device == owner.device:
            self.stats["blockHits"] += 1
        else:
            needed = self.reserve + record["bytes"]
            room, displaced = owner.make_room(needed, blocks_only=True)
            if os.name == "nt" and room < record["bytes"]:
                require_local_block(owner.device, record["bytes"])
            # Queued uploads can briefly expose a whole freed slab. Promoting
            # on that transient headroom churns the hot set on the next miss.
            queued_reclaim = owner.async_block_upload and (released or displaced)
            record["keep"] = room >= needed + self.largest and not queued_reclaim
            for attempt in range(2):
                try:
                    owner.load_record(record)
                    break
                except BaseException as exc:
                    owner.restore(record)
                    if attempt or not isinstance(exc, torch.OutOfMemoryError):
                        raise
                    if not owner.make_room(float("inf"), blocks_only=True)[1]:
                        raise
                    self.stats["uploadRetries"] += 1
            self.stats["uploadedBytes"] += record["bytes"]
        self.executing[id(record)] = record["keep"]

    def finish(self, record, restore):
        keep = self.executing.pop(id(record), None)
        if not keep:
            self.stats["streamedBlocks"] += keep is False
            restore(record)


def memory_info(device):
    import torch
    return getattr(torch, device.type).mem_get_info(device)


def tensor_bytes(module):
    tensors = {id(tensor): tensor for tensor in (*module.parameters(), *module.buffers())}
    return sum(tensor.numel() * tensor.element_size() for tensor in tensors.values())


def keep_token_table_on_cpu(language, *, copy_weight=False):
    """Read only the rows needed for inference from an immutable BF16 vocabulary."""
    import torch

    table = language.embed_tokens
    if (type(table) is not torch.nn.Embedding or table.weight.device.type != "cpu"
            or table.max_norm is not None or table.weight.dtype != torch.bfloat16):
        return

    class HostLookup(torch.nn.Module):
        def __init__(self, embedding):
            super().__init__()
            # A plain tensor stays outside placement hooks. Resident Anima can
            # outlive the source-file lease and needs an independent snapshot.
            self.weight = embedding.weight.detach()
            if copy_weight:
                self.weight = self.weight.clone()
            self.padding_idx = embedding.padding_idx

        def forward(self, ids):
            rows = torch.nn.functional.embedding(ids.cpu(), self.weight, self.padding_idx)
            return rows.to(device=ids.device)

    language.embed_tokens = HostLookup(table)


def block_layout(module):
    """Find block lists and the ancestor names accepted by apply_group_offloading."""
    import torch
    ancestors, blocks, grouped = set(), [], set()
    for path, child in module.named_modules():
        if isinstance(child, (torch.nn.ModuleList, torch.nn.Sequential)):
            if any(path.startswith(parent + ".") for parent in grouped):
                continue
            grouped.add(path)
            blocks.extend(list(child.children()))
            ancestors.update(path.split(".")[:-1])
    block_parameters = {id(tensor) for block in blocks for tensor in (*block.parameters(), *block.buffers())}
    remainder = sum(tensor.numel() * tensor.element_size()
                    for tensor in {id(t): t for t in (*module.parameters(), *module.buffers())}.values()
                    if id(tensor) not in block_parameters)
    return ancestors, blocks, remainder


def placement(size, budget, largest, remainder):
    if size <= budget:
        return "component", None
    if largest is None or largest + remainder > budget:
        return "leaf_level", None
    return "block_level", max(1, min(8, (budget - remainder) // max(1, largest)))


class Residency:
    """One existing worker owns placement; ComponentsManager owns stage handoff."""
    def __init__(self, components, policy, *, activation_reserve=None, device="cuda:0"):
        import torch
        self.device = torch.device(device)
        self.activation_reserve = activation_reserve
        self.policy, self.manager, self.grouped = policy, None, []
        self.bound = False
        self.modules = {}
        self.layer_plans = []
        self.report = dict(strategy="budgeted-offload-v1", components=[])
        if policy not in ("resident", "offload"):
            raise ValueError("Use resident or offload")
        try:
            if policy == "resident":
                for name, module in components.items():
                    self.add(name, module)
                return
            from diffusers import ComponentsManager
            self.refresh_budget()
            self.manager = ComponentsManager()
            for name, module in components.items():
                self.add(name, module)
            if self.modules:
                self._activate()
        except BaseException:
            self.close()
            raise

    def refresh_budget(self):
        import torch
        api = getattr(torch, self.device.type)
        with api.device(self.device):
            api.empty_cache()
        free, total = memory_info(self.device)
        reserve = self.activation_reserve if self.activation_reserve is not None else max(1024 ** 3, total // 4)
        budget = max(0, free - reserve)
        self.report.update(freeBytes=free, activationReserveBytes=reserve, weightBudgetBytes=budget)
        return budget

    def add(self, name, module):
        import torch
        if not isinstance(module, torch.nn.Module):
            return
        self.modules[name] = module
        size = tensor_bytes(module)
        row = dict(name=name, mode="resident" if self.policy == "resident" else "component", weightBytes=size)
        self.report["components"].append(row)
        if self.policy == "resident":
            module.to(self.device)
            return
        from diffusers.hooks.group_offloading import apply_group_offloading
        budget = self.report["weightBudgetBytes"]
        layered = name in ("text_encoder", "text_encoder_2", "text_conditioner", "transformer", "transformer_2")
        # VAE encode/decode can bypass forward; preserve its component placement.
        if layered:
            largest, remainder = None, 0
            if size > budget:
                ancestors, blocks, remainder = block_layout(module)
                if name == "text_encoder":
                    # Qwen VLM calls embed_tokens before language_model.forward.
                    ancestors.add("embed_tokens")
                largest = max((tensor_bytes(block) for block in blocks), default=None)
                mode, count = placement(size, budget, largest, remainder)
                self.grouped.append(module)
                apply_group_offloading(module, onload_device=self.device,
                    offload_device=torch.device("cpu"), offload_type=mode,
                    num_blocks_per_group=count, block_modules=sorted(ancestors),
                    use_stream=False, non_blocking=False)
                row.update(mode=mode, blocksPerGroup=count)
            self.layer_plans.append((size, largest, remainder, (row["mode"], row.get("blocksPerGroup"))))
        self.manager.add(name, module)

    def _activate(self):
        self.manager.enable_auto_cpu_offload(device=self.device,
            offload_strategy=self.stage_offloads)
        self._invalidate_registries()

    def stage_offloads(self, hooks, model_id, model, execution_device):
        return hooks

    def bind(self, pipeline):
        if self.bound and self.policy == "offload":
            # Re-evaluate real free memory at each task, after the previous
            # task's scheduler/wrappers and activations have been retired.
            self.offload_all()
            budget = self.refresh_budget()
            if any(placement(size, budget, largest, remainder) != previous
                   for size, largest, remainder, previous in self.layer_plans):
                modules = dict(self.modules)
                self.close()
                self.__init__(modules, self.policy, activation_reserve=self.activation_reserve, device=self.device)
        if self.manager is not None and not self.manager.model_hooks:
            self._activate()
        self.bound = True
        pipeline._huiyu_memory = self

    def observation(self):
        report = copy.deepcopy(self.report)
        if os.name == "nt" and self.device.type == "cuda":
            report.update(desktop_memory(self.device).observation())
        return report

    def finish(self):
        self.offload_all()

    def _invalidate_registries(self):
        # CacheMixin keeps descendant registries by reference. A placement
        # replan changes that set; later LoRA unload can remove its modules.
        # Do not keep stale registry/model references or miss newly added hooks.
        for module in self.modules.values():
            registry = getattr(module, "_diffusers_hook", None)
            if registry is not None:
                registry.invalidate_child_registries_cache()

    def offload_all(self):
        if self.manager is not None:
            for hook in self.manager.model_hooks or ():
                hook.offload()
        # Upstream post_forward does not run when inference raises/cancels.
        # Synchronous group transfers leave no pending prefetch to drain.
        seen = set()
        for module in self.grouped:
            for child in module.modules():
                registry = getattr(child, "_diffusers_hook", None)
                hook = registry.get_hook("group_offloading") if registry is not None else None
                if hook is not None and id(hook.group) not in seen:
                    seen.add(id(hook.group))
                    hook.group.offload_()

    def close(self):
        # Keep ownership until all transfers/hooks have actually retired.
        self._invalidate_registries()
        self.offload_all()
        if self.manager is not None:
            self.manager.disable_auto_cpu_offload()
            self.manager.components.clear()
            self.manager = None
        for module in self.grouped:
            for child in module.modules():
                registry = getattr(child, "_diffusers_hook", None)
                if registry is not None:
                    registry.remove_hook("group_offloading", recurse=False)
        self.grouped.clear()
        self.modules.clear()
