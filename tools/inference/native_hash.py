"""Full-file SHA-256 with a Windows NTFS fast-trust cache."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import json
import os
from pathlib import Path
import stat
import tempfile
from threading import Lock


_CHUNK_BYTES = 8 * 1024 * 1024
_REPARSE_POINT = 0x400
_MAX_ENTRIES = 512
_MAX_CACHE_BYTES = 100_000
_cache_lock = Lock()
_persist_lock = Lock()
_cache_path = None
_entries = {}
# LOAD_LIBRARY_SEARCH_SYSTEM32: this provider is part of Windows, not the model.
_bcrypt = ctypes.WinDLL("bcrypt.dll", winmode=0x800) if os.name == "nt" else None
if _bcrypt is not None:
    _handle, _ulong = ctypes.c_void_p, ctypes.c_ulong
    for _name, _arguments in {
        "BCryptOpenAlgorithmProvider": [ctypes.POINTER(_handle), ctypes.c_wchar_p, ctypes.c_wchar_p, _ulong],
        "BCryptCreateHash": [_handle, ctypes.POINTER(_handle), _handle, _ulong, _handle, _ulong, _ulong],
        "BCryptHashData": [_handle, _handle, _ulong, _ulong],
        "BCryptFinishHash": [_handle, _handle, _ulong, _ulong],
        "BCryptDestroyHash": [_handle],
        "BCryptCloseAlgorithmProvider": [_handle, _ulong],
    }.items():
        _function = getattr(_bcrypt, _name)
        _function.argtypes = _arguments
        _function.restype = ctypes.c_long  # Signed 32-bit Windows NTSTATUS.

    import msvcrt

    class _FileInformation(ctypes.Structure):
        _fields_ = [("attributes", wintypes.DWORD),
                    ("creation", wintypes.FILETIME), ("access", wintypes.FILETIME),
                    ("write", wintypes.FILETIME), ("volume", wintypes.DWORD),
                    ("size_high", wintypes.DWORD), ("size_low", wintypes.DWORD),
                    ("links", wintypes.DWORD), ("index_high", wintypes.DWORD),
                    ("index_low", wintypes.DWORD)]

    class _FileBasicInformation(ctypes.Structure):
        _fields_ = [("creation", ctypes.c_int64), ("access", ctypes.c_int64),
                    ("write", ctypes.c_int64), ("change", ctypes.c_int64),
                    ("attributes", wintypes.DWORD)]

    class _DataBlob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]

    _kernel = ctypes.WinDLL("kernel32.dll", winmode=0x800, use_last_error=True)
    _crypt = ctypes.WinDLL("crypt32.dll", winmode=0x800, use_last_error=True)
    for _library, _name, _result, _arguments in [
        (_kernel, "CreateFileW", _handle, [wintypes.LPCWSTR, _ulong, _ulong, _handle, _ulong, _ulong, _handle]),
        (_kernel, "CloseHandle", wintypes.BOOL, [_handle]),
        (_kernel, "GetFileInformationByHandle", wintypes.BOOL, [_handle, ctypes.POINTER(_FileInformation)]),
        (_kernel, "GetFileInformationByHandleEx", wintypes.BOOL, [_handle, ctypes.c_int, _handle, _ulong]),
        (_kernel, "GetVolumeInformationByHandleW", wintypes.BOOL,
         [_handle, _handle, _ulong, _handle, _handle, _handle, wintypes.LPWSTR, _ulong]),
        (_kernel, "GetFinalPathNameByHandleW", _ulong, [_handle, wintypes.LPWSTR, _ulong, _ulong]),
        (_kernel, "LocalFree", _handle, [_handle]),
        (_crypt, "CryptProtectData", wintypes.BOOL,
         [ctypes.POINTER(_DataBlob), wintypes.LPCWSTR, _handle, _handle, _handle, _ulong, ctypes.POINTER(_DataBlob)]),
        (_crypt, "CryptUnprotectData", wintypes.BOOL,
         [ctypes.POINTER(_DataBlob), _handle, _handle, _handle, _handle, _ulong, ctypes.POINTER(_DataBlob)]),
    ]:
        _function = getattr(_library, _name)
        _function.argtypes = _arguments
        _function.restype = _result


def _reject_links(path):
    for part in (path, *path.parents):
        try:
            metadata = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & _REPARSE_POINT:
            raise OSError(f"Symlink or reparse point is not supported: {part}")


def _open_regular(path):
    _reject_links(path)
    if _bcrypt is None:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    else:
        # Open the leaf itself and deny changes to it while it is being verified.
        handle = _kernel.CreateFileW(str(path), 0x80000000, 1, None, 3, 0x00200000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except BaseException:
            _kernel.CloseHandle(handle)
            raise
    source = os.fdopen(fd, "rb", buffering=0)
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & _REPARSE_POINT:
            raise OSError(f"Not a regular file: {path}")
        return source
    except BaseException:
        source.close()
        raise


def _windows_identity(handle):
    info, basic = _FileInformation(), _FileBasicInformation()
    if not _kernel.GetFileInformationByHandle(handle, ctypes.byref(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    if info.attributes & _REPARSE_POINT:
        raise OSError("Opened file is a reparse point")
    # FileBasicInfo is 0. Filesystems without it still support full hashing.
    if not _kernel.GetFileInformationByHandleEx(handle, 0, ctypes.byref(basic), ctypes.sizeof(basic)):
        basic.change = 0
    if basic.attributes & _REPARSE_POINT:
        raise OSError("Opened file is a reparse point")
    return (info.volume, (info.index_high << 32) | info.index_low,
            (info.size_high << 32) | info.size_low,
            ((info.write.dwHighDateTime << 32) | info.write.dwLowDateTime) * 100,
            basic.change * 100, info.links)


def _cache_key(handle, identity):
    if not identity[1] or not identity[4] or not identity[5]:
        return None
    filesystem = ctypes.create_unicode_buffer(32)
    if (not _kernel.GetVolumeInformationByHandleW(handle, None, 0, None, None, None, filesystem, len(filesystem))
            or filesystem.value != "NTFS"):
        return None
    name = ctypes.create_unicode_buffer(512)
    count = _kernel.GetFinalPathNameByHandleW(handle, name, len(name), 0)
    if count >= len(name):
        name = ctypes.create_unicode_buffer(count)
        count = _kernel.GetFinalPathNameByHandleW(handle, name, len(name), 0)
    if not 0 < count < len(name):
        return None
    return hashlib.sha256(_json([os.path.normcase(name.value), *identity])).hexdigest()


def _json(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("ascii")


def _dpapi(data, protect):
    # DPAPI binds the HMAC key to this Windows user and machine.
    buffer = ctypes.create_string_buffer(data)
    source = _DataBlob(len(data), ctypes.addressof(buffer))
    result = _DataBlob()
    call = _crypt.CryptProtectData if protect else _crypt.CryptUnprotectData
    if not call(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        _kernel.LocalFree(result.data)


def _read_cache(path):
    try:
        with _open_regular(path) as source:
            data = source.read(_MAX_CACHE_BYTES)
        if len(data) >= _MAX_CACHE_BYTES:
            return {}
        document = json.loads(data)
        entries = document["entries"]
        if not isinstance(entries, dict) or len(entries) > _MAX_ENTRIES:
            return {}
        key = _dpapi(bytes.fromhex(document["key"]), False)
        if len(key) != 32 or not hmac.compare_digest(
                hmac.digest(key, _json(entries), "sha256").hex(), document["mac"]):
            return {}
        return entries
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return {}


def _write_cache(path, entries):
    temporary = None
    try:
        _reject_links(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        _reject_links(path)
        key = os.urandom(32)
        document = {"key": _dpapi(key, True).hex(), "entries": entries,
                    "mac": hmac.digest(key, _json(entries), "sha256").hex()}
        data = _json(document)
        if len(data) >= _MAX_CACHE_BYTES:
            return
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".fast-trust-py-", delete=False) as file:
            temporary = Path(file.name)
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        _reject_links(path)
        os.replace(temporary, path)
    except OSError:
        # Cache availability never determines whether hashing can succeed.
        pass
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def _trust_cache_path():
    override = os.environ.get("AICS_FAST_TRUST_DIR")
    local = os.environ.get("LOCALAPPDATA")
    directory = Path(override) if override else Path(local or tempfile.gettempdir()) / "Huiyu"
    return Path(os.path.abspath(directory)) / "fast-trust-py-v1.json"


def _cached_entries(path):
    global _cache_path, _entries
    if path != _cache_path:
        _cache_path, _entries = path, _read_cache(path)
    return _entries


def _remember(path, key, digest):
    with _persist_lock:
        # Merge any entries published by other workers. Warm hits can continue
        # while this worker reads and replaces the disk cache.
        entries = _read_cache(path)
        with _cache_lock:
            memory = _cached_entries(path)
            entries.update(memory)
            entries.pop(key, None)
            entries[key] = digest
            while len(entries) > _MAX_ENTRIES:
                del entries[next(iter(entries))]
            memory.clear()
            memory.update(entries)
        _write_cache(path, entries)


def _check(status, operation):
    if status < 0:
        raise OSError(f"{operation} failed with NTSTATUS 0x{status & 0xffffffff:08x}")


def _hash_windows_file(handle, source, check, prefetch):
    size = os.fstat(source.fileno()).st_size
    if not prefetch or size < 8 * _CHUNK_BYTES:
        page = (ctypes.c_ubyte * min(_CHUNK_BYTES, max(4096, size)))()
        while count := source.readinto(page):
            if check is not None:
                check()
            _check(_bcrypt.BCryptHashData(handle, page, count, 0), "BCryptHashData")
        return
    # Read N+1 while CNG consumes N. Keep the same total buffer size and one
    # ordered hash state. The reader joins on cancellation and I/O errors too.
    Page = ctypes.c_ubyte * (_CHUNK_BYTES // 2)
    current, following = Page(), Page()
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="weight-read") as reader:
        count = source.readinto(current)
        while count:
            if check is not None:
                check()
            pending = reader.submit(source.readinto, following)
            _check(_bcrypt.BCryptHashData(handle, current, count, 0), "BCryptHashData")
            count = pending.result()
            current, following = following, current


def file_sha256(path, *, check=None, prefetch=False, strict=False):
    """Hash a regular file, reusing authenticated digests for unchanged NTFS files."""
    path = Path(os.path.abspath(path))
    with _open_regular(path) as source:
        if check is not None:
            check()
        if _bcrypt is None:
            if check is None and hasattr(hashlib, "file_digest"):
                return hashlib.file_digest(source, "sha256").hexdigest()
            digest = hashlib.sha256()
            while chunk := source.read(_CHUNK_BYTES):
                if check is not None:
                    check()
                digest.update(chunk)
            return digest.hexdigest()

        handle = msvcrt.get_osfhandle(source.fileno())
        identity = _windows_identity(handle)
        key = _cache_key(handle, identity)
        cache = _trust_cache_path() if key is not None else None
        if cache is not None and not strict and os.environ.get("AICS_STRICT_HASH") != "1":
            with _cache_lock:
                entries = _cached_entries(cache)
                if key in entries:
                    digest = entries.pop(key)
                    entries[key] = digest
                    return digest

        digest = _windows_sha256(source, check, prefetch)
        if _windows_identity(handle) != identity:
            raise OSError(f"File changed during SHA-256 verification: {path}")
        if cache is not None:
            _remember(cache, key, digest)
        return digest


def _windows_sha256(source, check, prefetch):
    # Handles and buffers belong to this call, including concurrent callers.
    algorithm, digest_handle = ctypes.c_void_p(), ctypes.c_void_p()
    try:
        _check(_bcrypt.BCryptOpenAlgorithmProvider(ctypes.byref(algorithm), "SHA256", None, 0),
               "BCryptOpenAlgorithmProvider")
        # Windows 7+ allocates the object when NULL/0 is passed; DestroyHash frees it.
        _check(_bcrypt.BCryptCreateHash(algorithm, ctypes.byref(digest_handle), None, 0, None, 0, 0),
               "BCryptCreateHash")
        _hash_windows_file(digest_handle, source, check, prefetch)
        digest = (ctypes.c_ubyte * 32)()
        _check(_bcrypt.BCryptFinishHash(digest_handle, digest, len(digest), 0), "BCryptFinishHash")
        return bytes(digest).hex()
    finally:
        try:
            if digest_handle:
                _check(_bcrypt.BCryptDestroyHash(digest_handle), "BCryptDestroyHash")
        finally:
            if algorithm:
                _check(_bcrypt.BCryptCloseAlgorithmProvider(algorithm, 0), "BCryptCloseAlgorithmProvider")
