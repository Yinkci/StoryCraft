"""Punch-in cuts: fake extra camera shots from one scene image. A long scene is split into 2-3 shots; the
first shows the whole picture, the next ones cut to tighter crops of its busiest parts (people and props have
many outlines, plain walls and floors have few), so the scene feels edited instead of one slow pan.
Cuts land where a caption starts, so they follow the narration."""
import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np

from .config import CONFIG

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MIN_SHOT = 1.6          # seconds: no shot shorter than this
TWO_SHOTS = 4.5         # scenes at least this long get a second shot
THREE_SHOTS = 9.0       # ... and a third
CROP = (0.62, 0.55)     # crop size (fraction of the picture) for the 2nd and 3rd shot
SMALL = (192, 108)      # analysis size
_crop_cache = {}


def _gray(image, w, h):
    raw = subprocess.run([CONFIG["ffmpeg"], "-hide_banner", "-loglevel", "error", "-nostdin", "-i", str(image),
                          "-vf", f"scale={w}:{h}:flags=area", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                         capture_output=True, creationflags=NO_WINDOW, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(h, w).astype(np.float32)


def _interest(image):
    """Where the picture is busy: outline density, lightly smoothed, with a mild pull toward the middle."""
    w, h = SMALL
    g = _gray(image, w, h)
    gx, gy = np.zeros_like(g), np.zeros_like(g)
    gx[:, 1:-1], gy[1:-1] = np.abs(g[:, 2:] - g[:, :-2]), np.abs(g[2:] - g[:-2])
    e = np.minimum(gx + gy, 80)                      # strong lines count, but no single edge dominates
    ys, xs = np.mgrid[0:h, 0:w]
    center = 1.0 - 0.35 * (((xs - w / 2) / (w / 2)) ** 2 + ((ys - h / 2) / (h / 2)) ** 2)
    return e * center


def crops(image, size):
    """Two crop boxes (x, y, w, h) in image pixels, 16:9 like the picture: the busiest area, then the
    busiest area that is mostly somewhere else. Cached per image."""
    st = Path(image).stat()
    key = hashlib.sha1(json.dumps([str(image), st.st_mtime, st.st_size]).encode()).hexdigest()
    if key in _crop_cache:
        return _crop_cache[key]
    e = _interest(image)
    h, w = e.shape
    ii = np.pad(e.cumsum(0).cumsum(1), ((1, 0), (1, 0)))      # integral image: fast window sums
    boxes = []
    for frac in CROP:
        cw, ch = int(w * frac), int(h * frac)
        sums = ii[ch:, cw:] - ii[:-ch, cw:] - ii[ch:, :-cw] + ii[:-ch, :-cw]
        for bx, by, bw, bh in boxes:                           # the 2nd crop must show something else
            for y in range(sums.shape[0]):
                for x in range(sums.shape[1]):
                    ox = max(0, min(x + cw, bx + bw) - max(x, bx))
                    oy = max(0, min(y + ch, by + bh) - max(y, by))
                    if ox * oy > 0.35 * cw * ch:
                        sums[y, x] = -1
        y, x = np.unravel_index(np.argmax(sums), sums.shape)
        boxes.append((int(x), int(y), cw, ch))
    iw, ih = size
    sx, sy = iw / w, ih / h
    out = []
    for x, y, cw, ch in boxes:
        bw = int(cw * sx) // 2 * 2
        bh = int(bw * ih / iw) // 2 * 2                        # same shape as the picture
        bx = min(max(0, int(x * sx)), iw - bw)
        by = min(max(0, int(y * sy)), ih - bh)
        out.append((bx, by, bw, bh))
    _crop_cache[key] = out
    return out


def plan(frames, fps, lead_frames, caption_frames, n=None):
    """Split a scene clip of `frames` into shots. lead_frames: frames at the start that overlap the previous
    scene's transition (no cut there). caption_frames: frames (from clip start) where captions begin —
    cuts snap to the nearest one. n: number of shots wanted (real extra shots); by default 1-3 by length,
    and never more than fit at the minimum shot length. Returns the length of each shot in frames."""
    secs = (frames - lead_frames) / fps
    if n is None:
        n = 3 if secs >= THREE_SHOTS else 2 if secs >= TWO_SHOTS else 1
    n = max(1, min(n, int(secs // MIN_SHOT)))
    if n == 1:
        return [frames]
    min_f = int(MIN_SHOT * fps)
    cuts, prev = [], lead_frames
    for k in range(1, n):
        target = lead_frames + (frames - lead_frames) * k / n
        near = [c for c in caption_frames if prev + min_f <= c <= frames - min_f * (n - k)
                and abs(c - target) <= 1.5 * fps]
        cut = int(min(near, key=lambda c: abs(c - target)) if near else round(target))
        if cut - prev < min_f or frames - cut < min_f:
            continue
        cuts.append(cut)
        prev = cut
    bounds = [0, *cuts, frames]
    return [b - a for a, b in zip(bounds, bounds[1:])]
