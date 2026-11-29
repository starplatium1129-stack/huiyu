"""Source image resolution and visual grouping shared by the Natsume training runs."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageOps

if __package__:
    from .anima_training import IMAGE_SUFFIXES, sha256
else:
    from anima_training import IMAGE_SUFFIXES, sha256


def perceptual_hash(path: Path) -> int:
    with Image.open(path) as image:
        image = ImageOps.grayscale(image).resize((8, 8), Image.Resampling.LANCZOS)
        pixels = image.tobytes()  # One byte per pixel after conversion to grayscale.
    average = sum(pixels) / len(pixels)
    result = 0
    for pixel in pixels:
        result = (result << 1) | int(pixel >= average)
    return result


def hamming(left: int, right: int) -> int:
    return (left ^ right).bit_count()


def source_event_key(source: str) -> str:
    stem = Path(source).stem.lower()
    stem = re.sub(r"_face$", "", stem)
    match = re.search(r"(?:^|_)(50(?:0|1)\d)(?:_|$)", stem)
    if match:
        return f"official_{match.group(1)}"
    match = re.search(r"v12_cg[_-]?(\d+)", stem)
    if match:
        return f"cg_v12_{int(match.group(1)):02d}"
    match = re.search(r"v12_stand[_-]?(\d+)", stem)
    if match:
        return f"stand_v12_{int(match.group(1)):02d}"
    if stem.startswith("screenshot_"):
        return "curated_" + stem.removeprefix("screenshot_")
    if stem.startswith("base_screenshot_"):
        return "qipao_addon_" + stem.removeprefix("base_screenshot_")
    match = re.search(r"(?:^|_)ev\d+_entry_\d+_([0-9a-z]+)", stem)
    if match:
        return f"official_{match.group(1)}"
    return "source_" + re.sub(r"[^a-z0-9]+", "_", stem).strip("_")


def index_source_images(source_root: Path) -> dict[str, Path]:
    hash_index: dict[str, Path] = {}
    for candidate in source_root.rglob("*"):
        if candidate.is_file() and candidate.suffix.lower() in IMAGE_SUFFIXES:
            hash_index.setdefault(sha256(candidate), candidate)
    return hash_index


def resolve_source_image(
    source_path: Path, declared_source: Path, expected_hash: str, hash_index: dict[str, Path]
) -> tuple[Path, str]:
    image = source_path
    if not image.is_file() and declared_source.is_file() and sha256(declared_source) == expected_hash:
        image = declared_source
    if image.suffix.lower() not in IMAGE_SUFFIXES or not image.is_file():
        image = hash_index.get(expected_hash, image)
    if image.suffix.lower() not in IMAGE_SUFFIXES or not image.is_file():
        raise RuntimeError(f"missing source image and hash match: {source_path}")
    actual_hash = sha256(image)
    if actual_hash != expected_hash:
        raise RuntimeError(f"source hash mismatch: {image}")
    return image, actual_hash


def group_visual_variants(entries: list[dict[str, Any]]) -> dict[str, str]:
    """Assign each entry its shared visual group and return the ordered manifest mapping."""
    # Exact bytes and very-close perceptual variants must share a group even
    # when a later curation pass used a different source stem.
    parent = {entry["visual_group"]: entry["visual_group"] for entry in entries}

    def find(value: str) -> str:
        while parent[value] != value:
            parent[value] = parent[parent[value]]
            value = parent[value]
        return value

    def union(left: str, right: str) -> None:
        left_root, right_root = find(left), find(right)
        if left_root != right_root:
            parent[right_root] = left_root

    for index, left in enumerate(entries):
        for right in entries[index + 1:]:
            same_bytes = left["sha256"] == right["sha256"]
            close_pixels = hamming(int(left["perceptual_hash"], 16), int(right["perceptual_hash"], 16)) <= 2
            if same_bytes or close_pixels:
                union(left["visual_group"], right["visual_group"])
    for entry in entries:
        entry["visual_group"] = find(entry["visual_group"])

    groups = sorted({entry["visual_group"] for entry in entries})
    return {group: group for group in groups}


def validate_split(entries: list[dict[str, Any]], holdout: set[str]) -> None:
    groups = {entry["visual_group"] for entry in entries}
    unknown = sorted(holdout - groups)
    if unknown:
        raise RuntimeError(f"unknown holdout groups: {unknown}")
    train_groups = groups - holdout
    if len(train_groups) < 20:
        raise RuntimeError(f"training split has only {len(train_groups)} independent visual groups")
    controls_by_partition: dict[str, set[str]] = {"train": set(), "validation": set()}
    for entry in entries:
        partition = "validation" if entry["visual_group"] in holdout else "train"
        controls_by_partition[partition].update(entry["controls"])
    unsupported = sorted(value for value in controls_by_partition["validation"] if value not in controls_by_partition["train"])
    if unsupported:
        raise RuntimeError(f"validation controls absent from training: {unsupported}")


def write_contact_sheets(entries: list[dict[str, Any]], evidence_root: Path) -> None:
    evidence_root.mkdir(parents=True, exist_ok=True)
    groups = sorted({entry["visual_group"] for entry in entries})
    font = ImageFont.load_default()
    for sheet_index in range(0, len(entries), 9):
        batch = entries[sheet_index:sheet_index + 9]
        sheet = Image.new("RGB", (1800, 1350), (22, 20, 27))
        draw = ImageDraw.Draw(sheet)
        for cell, entry in enumerate(batch):
            row, column = divmod(cell, 3)
            with Image.open(entry["source_file"]) as image:
                preview = ImageOps.contain(image.convert("RGB"), (560, 390))
            x = column * 600 + (560 - preview.width) // 2 + 20
            y = row * 450 + 20
            sheet.paste(preview, (x, y))
            label = f"{entry['id']} | {entry['visual_group']} | {'r18' if entry['r18'] else 'safe'}"
            draw.text((column * 600 + 20, row * 450 + 415), label, fill=(240, 235, 245), font=font)
        sheet.save(evidence_root / f"contact-sheet-{sheet_index // 9 + 1:02d}.jpg", quality=94)
    (evidence_root / "group-index.json").write_text(
        json.dumps({"groups": groups, "entries": entries}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
