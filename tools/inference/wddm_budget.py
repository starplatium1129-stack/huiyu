"""Read this CUDA worker's local and non-local WDDM segments on its actual adapter."""
import ctypes


class _OpenAdapter(ctypes.Structure):
    _fields_ = [("luid", ctypes.c_ubyte * 8), ("handle", ctypes.c_uint32)]


class _VideoMemory(ctypes.Structure):
    # Windows SDK d3dkmthk.h, D3DKMT_QUERYVIDEOMEMORYINFO. NULL process = caller.
    _fields_ = [("process", ctypes.c_void_p), ("adapter", ctypes.c_uint32),
                ("segment", ctypes.c_uint32), ("budget", ctypes.c_uint64),
                ("usage", ctypes.c_uint64), ("reservation", ctypes.c_uint64),
                ("available_for_reservation", ctypes.c_uint64), ("node", ctypes.c_uint32)]


class Budget:
    def __init__(self, gdi, handle, node):
        self.gdi, self.handle, self.node = gdi, handle, node

    @classmethod
    def open(cls, ordinal):
        # Called after CUDA initialization. Match visible CUDA ordinal to the
        # graphics LUID, including the physical node of a linked adapter.
        try:
            cuda = ctypes.WinDLL("nvcuda.dll", winmode=0x800)
            gdi = ctypes.WinDLL("gdi32.dll", winmode=0x800)
            gdi.D3DKMTOpenAdapterFromLuid.argtypes = [ctypes.POINTER(_OpenAdapter)]
            gdi.D3DKMTQueryVideoMemoryInfo.argtypes = [ctypes.POINTER(_VideoMemory)]
            gdi.D3DKMTCloseAdapter.argtypes = [ctypes.POINTER(ctypes.c_uint32)]
            device, mask, adapter = ctypes.c_int(), ctypes.c_uint32(), _OpenAdapter()
            cuda.cuDeviceGet.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int]
            cuda.cuDeviceGetLuid.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_int]
            if (cuda.cuDeviceGet(ctypes.byref(device), ordinal)
                    or cuda.cuDeviceGetLuid(adapter.luid, ctypes.byref(mask), device)
                    or mask.value.bit_count() != 1
                    or gdi.D3DKMTOpenAdapterFromLuid(ctypes.byref(adapter))):
                return None
            return cls(gdi, adapter.handle, mask.value.bit_length() - 1)
        except (AttributeError, OSError):
            return None

    def read(self, segment):
        info = _VideoMemory(adapter=self.handle, segment=segment, node=self.node)
        if self.handle and self.gdi.D3DKMTQueryVideoMemoryInfo(ctypes.byref(info)) == 0:
            return info
        return None

    def close(self):
        if self.handle:
            self.gdi.D3DKMTCloseAdapter(ctypes.byref(ctypes.c_uint32(self.handle)))
            self.handle = 0
