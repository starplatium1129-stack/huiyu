#!/usr/bin/env python3
"""Fast zero-dependency Python static gate for tools/inference and scripts/maintenance.

Checks syntax (ast.parse) and high-signal correctness bugs only (zero style noise).
If `ruff` is available on PATH, also runs `ruff check` on the target files.
"""

from __future__ import annotations

import ast
import json
import pathlib
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
DEFAULT_DIRS = [ROOT / "tools" / "inference", ROOT / "scripts" / "maintenance"]


def collect_files(paths: list[str]) -> list[pathlib.Path]:
    if paths:
        out: list[pathlib.Path] = []
        for raw in paths:
            p = pathlib.Path(raw)
            if not p.is_absolute():
                p = ROOT / p
            if p.is_file() and p.suffix == ".py":
                out.append(p)
        return sorted(set(out))
    files: list[pathlib.Path] = []
    for base in DEFAULT_DIRS:
        if not base.exists():
            continue
        pattern = "**/*.py" if base.name == "inference" else "*.py"
        for p in base.glob(pattern):
            if "__pycache__" in p.parts:
                continue
            files.append(p)
    return sorted(set(files))


def check_ast(path: pathlib.Path) -> list[dict[str, object]]:
    rel = path.relative_to(ROOT).as_posix()
    issues: list[dict[str, object]] = []
    try:
        source = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        return [{"file": rel, "line": 1, "rule": "IOError", "message": str(exc)}]
    try:
        tree = ast.parse(source, filename=rel)
    except SyntaxError as exc:
        return [{
            "file": rel,
            "line": exc.lineno or 1,
            "rule": "SyntaxError",
            "message": exc.msg or str(exc),
        }]

    for node in ast.walk(tree):
        if isinstance(node, ast.Assert) and isinstance(node.test, ast.Tuple) and len(node.test.elts) > 0:
            issues.append({
                "file": rel,
                "line": node.lineno,
                "rule": "assert-tuple",
                "message": "Non-empty tuple in assert is always truthy",
            })
        elif isinstance(node, ast.Dict):
            seen: set[tuple[str, object]] = set()
            for key in node.keys:
                if isinstance(key, ast.Constant) and isinstance(key.value, (str, bytes, int, float, bool)):
                    sig = (type(key.value).__name__, key.value)
                    if sig in seen:
                        issues.append({
                            "file": rel,
                            "line": key.lineno,
                            "rule": "duplicate-dict-key",
                            "message": f"Duplicate literal dict key: {key.value!r}",
                        })
                    seen.add(sig)
        elif isinstance(node, ast.Compare):
            for op, comp in zip(node.ops, node.comparators):
                if isinstance(op, (ast.Is, ast.IsNot)) and isinstance(comp, ast.Constant):
                    if comp.value is not None and not isinstance(comp.value, bool):
                        issues.append({
                            "file": rel,
                            "line": node.lineno,
                            "rule": "is-literal",
                            "message": "Use == / != instead of is / is not for non-singleton literals",
                        })
    return issues


def run_ruff_if_installed(files: list[pathlib.Path]) -> list[dict[str, object]]:
    ruff = shutil.which("ruff")
    if not ruff or not files:
        return []
    proc = subprocess.run(
        [ruff, "check", "--output-format", "json", *[str(f) for f in files]],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if proc.returncode == 0 or not proc.stdout.strip():
        return []
    try:
        raw = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return [{"file": "<ruff>", "line": 1, "rule": "ruff", "message": (proc.stderr or proc.stdout).strip()}]
    out: list[dict[str, object]] = []
    for item in raw:
        filename = item.get("filename", "")
        try:
            rel = pathlib.Path(filename).resolve().relative_to(ROOT).as_posix()
        except ValueError:
            rel = filename
        out.append({
            "file": rel,
            "line": (item.get("location") or {}).get("row", 1),
            "rule": item.get("code", "ruff"),
            "message": item.get("message", ""),
        })
    return out


def main() -> int:
    args = [a for a in sys.argv[1:] if a not in ("--json", "--check")]
    as_json = "--json" in sys.argv[1:]
    files = collect_files(args)
    issues: list[dict[str, object]] = []
    for path in files:
        issues.extend(check_ast(path))
    issues.extend(run_ruff_if_installed(files))

    if as_json:
        print(json.dumps({"ok": not issues, "checked": len(files), "issues": issues}, ensure_ascii=False, indent=2))
    elif issues:
        for item in issues:
            print(f"{item['file']}:{item['line']} [{item['rule']}] {item['message']}", file=sys.stderr)
        print(f"Python static check failed: {len(issues)} issue(s) across {len(files)} file(s).", file=sys.stderr)
    else:
        print(f"[check:python] PASS ({len(files)} files)")
    return 1 if issues else 0


if __name__ == "__main__":
    raise SystemExit(main())
