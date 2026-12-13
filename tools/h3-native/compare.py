"""Compare adapter/native captures on CPU. This is a development tool only."""
import argparse
from pathlib import Path

import torch
from safetensors.torch import load_file


def compare(key, ref, actual, exact=False):
    if ref.dtype != actual.dtype or ref.shape != actual.shape:
        raise ValueError(f"{key}: shape or dtype changed")
    if torch.equal(ref, actual):
        print(f"{key}: exact")
        return
    if exact:
        raise ValueError(f"{key}: alignment or RNG mismatch")
    a, b = ref.flatten().double(), actual.flatten().double()
    if not torch.isfinite(a).all() or not torch.isfinite(b).all() or not a.norm():
        raise ValueError(f"{key}: non-finite or degenerate sample")
    similarity = torch.cosine_similarity(a, b, dim=0)
    print(f"{key}: cosine={similarity:.9f} rel_L2={(a-b).norm()/a.norm():.7f} max_abs={(a-b).abs().max():.7f}")


def compare_frames(a, b):
    """Full-reference grayscale SSIM over aligned decoded frames, without rescaling."""
    import cv2
    import numpy as np

    def smoothed(x):
        return cv2.GaussianBlur(x, (11, 11), 1.5)[5:-5, 5:-5]

    def ssim(x, y):
        mx, my = smoothed(x), smoothed(y)
        var = smoothed(x*x) - mx*mx + smoothed(y*y) - my*my
        cov = smoothed(x*y) - mx*my
        luminance = (2*mx*my + 0.01**2) / (mx*mx + my*my + 0.01**2)
        return float((luminance * (2*cov + 0.03**2) / (var + 0.03**2)).mean())

    left, right = (cv2.VideoCapture(str(path.with_name(path.name + ".mp4"))) for path in (a, b))
    scores = []
    try:
        if not left.isOpened() or not right.isOpened():
            raise ValueError("Could not open both MP4s next to their capture directories")
        if left.get(cv2.CAP_PROP_FPS) != right.get(cv2.CAP_PROP_FPS):
            raise ValueError("Frame rates differ")
        while True:
            ok, x = left.read()
            more, y = right.read()
            if ok != more or (ok and x.shape != y.shape):
                raise ValueError("Frame counts or dimensions differ")
            if not ok:
                break
            scores.append(ssim(*(cv2.cvtColor(v, cv2.COLOR_BGR2GRAY).astype(np.float32)/255 for v in (x, y))))
        if not scores or any(len(scores) != int(v.get(cv2.CAP_PROP_FRAME_COUNT)) for v in (left, right)):
            raise ValueError("Incomplete video decode")
    finally:
        left.release()
        right.release()
    print(f"decoded frames={len(scores)} gray_SSIM={np.mean(scores):.6f} min={min(scores):.6f}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--exact", action="store_true", help="require identical tensor values")
    parser.add_argument("--frames", action="store_true", help="compare matching MP4s with OpenCV")
    args = parser.parse_args()
    pairs = [(load_file(folder / "input.safetensors"), load_file(folder / "output.safetensors"))
             for folder in (args.reference, args.candidate)]
    (before, expected), (after, result) = pairs
    for key in ("prefix", "position_ids", "video_indices", "text_indices", "audio_indices", "token_tags", "audio"):
        compare("input." + key, before[key], after[key], True)
    count, audio = before["prefix"].tolist()
    if audio or not 0 < count < len(before["video"]):
        raise ValueError("Expected Ref2VA image conditioning")
    for inputs, outputs in pairs:
        compare("locked reference", inputs["video"][:count], outputs["video"][:count], True)
    compare("input.video_noise", before["video"][count:], after["video"][count:], True)
    compare("input.reference", before["video"][:count], after["video"][:count], args.exact)
    compare("input.text", before["text"], after["text"], args.exact)
    # A single high-magnitude visual token can dominate a global cosine.
    reference, candidate = before["text"].float(), after["text"].float()
    scores = torch.cosine_similarity(reference, candidate, dim=1)
    row = int((reference-candidate).norm(dim=1).argmax())
    print(f"condition rows: median_cosine={scores.median():.7f} min={scores.min():.7f} "
          f"largest_error_row={row} norms={reference[row].norm():.3f}/{candidate[row].norm():.3f}")
    compare("prediction.video", expected["video"][count:], result["video"][count:], args.exact)
    compare("prediction.audio", expected["audio"], result["audio"], args.exact)
    if args.frames:
        compare_frames(args.reference, args.candidate)


if __name__ == "__main__":
    main()
