"""Download and verify the pinned MuseTalk model and shared speech assets."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import sys
import time


CHUNK = 1024 * 1024
RANGE = 128 * CHUNK


def child(root, relative):
    path = root / relative
    if path.is_symlink() or not path.resolve().is_relative_to(root) or path.resolve() == root:
        raise ValueError(f"文件超出所选目录：{relative}")
    return path


@contextmanager
def installation_lock(cache):
    cache.mkdir(parents=True, exist_ok=True)
    with child(cache, "prepare.lock").open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise OSError("另一条准备命令正在使用这个模型根目录。") from exc
        yield  # Closing the handle also releases the lock after interruption.


def sha256(stream):
    import hashlib
    digest = hashlib.sha256()
    while block := stream.read(4 * CHUNK):
        digest.update(block)
    return digest.hexdigest()


def matches(path, row):
    if not path.is_file() or ("bytes" in row and path.stat().st_size != row["bytes"]):
        return False
    with path.open("rb") as stream:
        return sha256(stream) == row["sha256"]


def fetch(url, part, expected, label):
    """Append only a contiguous Content-Range. A full response restarts the file."""
    from http.client import IncompleteRead
    from urllib.error import HTTPError, URLError
    from urllib.request import Request, urlopen
    failures = 0
    next_report = 0.0
    while True:
        offset = part.stat().st_size if part.exists() else 0
        if expected is not None and offset == expected:
            return
        if expected is not None and offset > expected:
            part.unlink()
            continue
        end = offset + RANGE - 1
        if expected is not None:
            end = min(end, expected - 1)
        # A fresh signed redirect avoids replaying a CDN link cached for an old range.
        sep = "&" if "?" in url else "?"
        request = Request(f"{url}{sep}huiyu_range={offset}-{time.time_ns()}",
                          headers={"Range": f"bytes={offset}-{end}", "Accept-Encoding": "identity",
                                   "User-Agent": "Huiyu-Keyframe-Setup/1"})
        try:
            with urlopen(request, timeout=60) as response:
                length = response.headers.get("Content-Length")
                length = int(length) if length is not None else None
                if response.status == 206:
                    span = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
                    if not span:
                        raise ValueError(f"{label} 缺少有效的续传范围。")
                    first, last, total = map(int, span.groups())
                    if first != offset or last < first or last > end or last >= total:
                        raise ValueError(f"{label} 的续传位置不一致。")
                    count = last - first + 1
                    if length is not None and length != count:
                        raise ValueError(f"{label} 的分段长度不一致。")
                    mode = "ab"
                elif response.status == 200:
                    total = length
                    count = length if length is not None else expected
                    mode = "wb"
                    offset = 0
                else:
                    raise ValueError(f"{label} 返回了 HTTP {response.status}。")
                if expected is not None and total is not None and total != expected:
                    raise ValueError(f"{label} 的远端长度与固定版本不符。")
                if total is not None:
                    expected = total
                received = 0
                with part.open(mode) as output:
                    while block := response.read(CHUNK):
                        if count is not None and received + len(block) > count:
                            raise ValueError(f"{label} 超过声明的下载长度。")
                        output.write(block)
                        received += len(block)
                        if time.monotonic() >= next_report:
                            size = f" / {expected / CHUNK:.0f}" if expected is not None else ""
                            print(f"  {label}  {(offset + received) / CHUNK:.0f}{size} MiB", flush=True)
                            next_report = time.monotonic() + 10
                if count is not None and received != count:
                    raise ConnectionError(f"{label} 分段传输中断。")
                if response.status == 200:
                    return
                failures = 0
        except HTTPError as exc:
            complete = re.fullmatch(r"bytes \*/(\d+)", exc.headers.get("Content-Range", ""))
            exc.close()
            if exc.code == 416 and complete and offset == int(complete[1]) and expected in (None, offset):
                return
            if exc.code not in (403, 408, 429, 500, 502, 503, 504):
                raise OSError(f"{label} 下载失败（HTTP {exc.code}）。") from exc
            failures += 1
        except (ConnectionError, IncompleteRead, TimeoutError, URLError) as exc:
            failures += 1
            if failures >= 4:
                raise OSError(f"{label} 的连接失败，重新运行可续传。") from exc
        if failures:
            if failures >= 4:
                raise OSError(f"{label} 仍无法从发布源下载，文件已保留以供续传。")
            time.sleep(2 ** (failures - 1))


def obtain(row, target):
    if target.is_file():
        print(f"正在核对  {target.name}", flush=True)
    if matches(target, row):
        print(f"已校验  {target.name}", flush=True)
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    part = child(target.parent.resolve(), f".{target.name}.{row['sha256'][:12]}.huiyu-part")
    for attempt in range(2):
        fetch(row["url"], part, row.get("bytes"), target.name)
        if matches(part, row):
            break
        part.unlink(missing_ok=True)
        if attempt:
            raise ValueError(f"{target.name} 的 SHA-256 与固定版本不符。")
        print(f"{target.name} 校验失败，重新获取完整文件。", flush=True)
    previous = None
    if target.exists():
        if not target.is_file():
            raise ValueError(f"安装位置已有同名目录：{target}")
        # Another preparation tool may have completed this file during transfer.
        if matches(target, row):
            part.unlink()
            print(f"已校验  {target.name}", flush=True)
            return
        import uuid
        previous = target.with_name(f"{target.name}.previous-{uuid.uuid4().hex[:12]}")
        target.rename(previous)
    try:
        part.replace(target)
    except BaseException:
        if previous is not None:
            previous.replace(target)
        raise
    if previous is not None:
        print(f"原文件已保存在 {previous}", flush=True)
    print(f"已准备  {target.name}", flush=True)


def main():
    import argparse

    parser = argparse.ArgumentParser(description="??? SHA-256 ?? MuseTalk ????????")
    parser.add_argument("--models-root", type=Path, required=True, help="??????????? D:/HuiyuAI/inference/models")
    args = parser.parse_args()
    manifest = json.loads(Path(__file__).with_name("adapter-models.json").read_text(encoding="utf-8"))
    model = "musetalk-1.5"
    root = args.models_root.expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    # Keep the same lock and partial-file locations for existing downloads.
    cache = child(root.parent, ".downloads/keyframes").resolve()
    with installation_lock(cache):
        components = dict.fromkeys(manifest["models"][model]["components"].values())
        for asset in components:
            row = manifest["keyframeAssets"][asset]
            obtain(row, child(root, row["path"]))
    print(f"??? {model}?????? {root}", flush=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("已暂停。重新运行相同命令可继续下载。")
    except Exception as error:
        if isinstance(error, (OSError, ValueError)):
            sys.exit(str(error))
        raise
