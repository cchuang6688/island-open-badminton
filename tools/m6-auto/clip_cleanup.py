#!/usr/bin/env python3
"""
Clean-up of a frame sequence before pose extraction (numpy + cv2, deterministic).

  repair_layout      captures made before browser_capture.mjs pinned the player: the clip rectangle was measured
                     once, then the watch page grew the player, so all frames but the first few show a cropped,
                     enlarged picture. The change is measured between those first frames and undone by padding, so
                     the picture is centred again (a camera solve assumes the optical axis at the picture centre).
  repeated_frames /  footage of 25 (or 24) fps inside a 30 fps file repeats every 6th (5th) picture. Repeats are
  native_timing      dropped and the rest is put back on the native frame grid, otherwise every speed is wrong:
                     zero across a repeat, 20 % too high elsewhere. Done per shot.
  rear_shots         runs of frames from the fixed camera behind the court (no cut, no dissolve, no camera move).

No generative AI / LLM APIs are called anywhere in this module.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, List, Optional, Sequence, Tuple

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - CI runs numpy only
    cv2 = None  # type: ignore

STANDARD_FPS = (24.0, 25.0, 30.0, 50.0, 60.0)
# repeated picture: mean abs difference (grey levels) below this, and well below the clip's usual difference
REPEAT_ABS = 0.35
REPEAT_REL = 0.25


# ---------------------------------------------------------------------------
# Repeated pictures and the native frame rate
# ---------------------------------------------------------------------------

def frame_differences(grays: Sequence[np.ndarray]) -> np.ndarray:
    """d[i] = mean abs grey difference between frame i and i - 1 (d[0] = nan)."""
    d = np.full(len(grays), np.nan)
    for i in range(1, len(grays)):
        if grays[i].shape == grays[i - 1].shape:
            d[i] = float(np.abs(grays[i].astype(np.float32) - grays[i - 1].astype(np.float32)).mean())
        else:
            d[i] = np.inf
    return d


def repeated_frames(d: np.ndarray, *, window: int = 12) -> np.ndarray:
    """True where frame i shows the same picture as frame i - 1. The usual difference is taken locally, over the
    upper half of the neighbours, so that the repeats themselves and quiet moments do not lower it."""
    d = np.asarray(d, dtype=float)
    rep = np.zeros(d.shape[0], dtype=bool)
    for i in range(1, d.shape[0]):
        nb = d[max(1, i - window) : i + window + 1]
        nb = nb[np.isfinite(nb)]
        if nb.size < 3 or not np.isfinite(d[i]):
            continue
        usual = float(np.median(np.sort(nb)[nb.size // 2 :]))
        rep[i] = d[i] < min(REPEAT_ABS, REPEAT_REL * usual)
    return rep


@dataclass
class Timing:
    fps: float                 # native frame rate
    keep: np.ndarray           # positions of the frames kept
    index: np.ndarray          # their frame number on the native grid, starting at 0 (gaps = missing frames)
    repeated: int              # frames dropped
    retimed: bool              # True: the clip's own rate was wrong and has been replaced


def native_timing(times: Sequence[float], repeated: np.ndarray, fps: float) -> Timing:
    """
    Native frame rate and one frame per native time slot, for one shot. A lower native rate f shows as repeats
    at the places floor(t * f + phase) stands still. The whole pattern is fitted, so single repeats that were
    missed or came one frame early (seek jitter) do not shift the frames after them.
    """
    t = np.asarray(times, dtype=float)
    rep = np.asarray(repeated, dtype=bool).copy()
    if rep.size:
        rep[0] = False
    slot = np.round((t - t[0]) * fps).astype(int)
    best = None
    for f in STANDARD_FPS:
        if f >= fps - 0.5 or f < 0.7 * fps:
            continue
        for phase in np.arange(0.0, 1.0, 0.05):
            n = np.floor(slot * f / fps + phase + 1e-6).astype(int)
            pred = np.r_[False, np.diff(n) == 0]
            if pred.sum() < 5:
                continue
            hit = int((pred & rep).sum())
            score = 2.0 * hit / (pred.sum() + max(1, rep.sum()))
            if best is None or score > best[0]:
                best = (score, f, n, hit / pred.sum(), hit / max(1, rep.sum()))
    if best is not None and best[3] >= 0.6 and best[4] >= 0.6:
        _, f, n, _, _ = best
        keep = np.flatnonzero(np.r_[True, np.diff(n) > 0])
        return Timing(f, keep, n[keep] - n[keep[0]], int(t.size - keep.size), True)
    keep = np.flatnonzero(~rep)
    return Timing(float(fps), keep, slot[keep] - slot[keep[0]], int(rep.sum()), False)


# ---------------------------------------------------------------------------
# Page layout change during old captures
# ---------------------------------------------------------------------------

def similarity(a: np.ndarray, b: np.ndarray) -> Optional[Tuple[float, float, float, int]]:
    """(scale, tx, ty, inliers) mapping picture a onto b, or None when they do not show the same scene."""
    sift = cv2.SIFT_create(2500)
    ka, da = sift.detectAndCompute(a, None)
    kb, db = sift.detectAndCompute(b, None)
    if da is None or db is None or len(ka) < 20 or len(kb) < 20:
        return None
    good = [m[0] for m in cv2.BFMatcher().knnMatch(da, db, k=2) if len(m) == 2 and m[0].distance < 0.7 * m[1].distance]
    if len(good) < 20:
        return None
    p = np.float32([ka[m.queryIdx].pt for m in good])
    q = np.float32([kb[m.trainIdx].pt for m in good])
    M, inl = cv2.estimateAffinePartial2D(p, q, ransacReprojThreshold=1.0)
    if M is None or int(inl.sum()) < max(20, 0.4 * len(good)):
        return None
    s = float(np.hypot(M[0, 0], M[1, 0]))
    if abs(np.degrees(np.arctan2(M[1, 0], M[0, 0]))) > 0.3:
        return None
    # least squares on the inliers for scale + shift only (a page layout never rotates)
    p, q = p[inl.ravel() > 0], q[inl.ravel() > 0]
    pc, qc = p.mean(0), q.mean(0)
    s = float(((p - pc) * (q - qc)).sum() / ((p - pc) ** 2).sum())
    tx, ty = (qc - s * pc).tolist()
    return s, float(tx), float(ty), int(p.shape[0])


@dataclass
class Layout:
    first: int                 # first frame with the final layout
    pad: Tuple[int, int, int, int]  # left, top, right, bottom padding that restores the full picture
    scale: float


def find_layout_change(grays: Sequence[np.ndarray], *, probe: int = 8) -> Optional[Layout]:
    """
    The player grows abruptly within the first frames and then stays put. A moving camera is told apart by
    its frame-to-frame motion going on: the steps after the change must all be still.
    """
    if cv2 is None or len(grays) < probe + 1:
        return None
    steps = [similarity(grays[i], grays[i + 1]) for i in range(probe)]
    if any(s is None for s in steps):
        return None
    moved = [i for i, (s, tx, ty, _) in enumerate(steps) if abs(s - 1) > 0.004 or np.hypot(tx, ty) > 1.0]  # type: ignore[misc]
    if not moved or moved[-1] > probe - 4 or len(moved) > 3:
        return None
    first = moved[-1] + 1
    full = similarity(grays[0], grays[first])
    if full is None or not 1.01 < full[0] < 1.4:
        return None
    s, tx, ty, _ = full
    h, w = grays[0].shape[:2]
    left, top = int(round(-tx)), int(round(-ty))
    right, bottom = int(round(s * w + tx)) - w, int(round(s * h + ty)) - h
    if min(left, top, right, bottom) < -1:
        return None
    return Layout(first, (max(0, left), max(0, top), max(0, right), max(0, bottom)), s)


def pad_even(img: np.ndarray, pad: Tuple[int, int, int, int]) -> np.ndarray:
    """Black padding; right / bottom get one more pixel when needed for the even size video encoders want."""
    l, t, r, b = pad
    h, w = img.shape[:2]
    r += (w + l + r) % 2
    b += (h + t + b) % 2
    if not (l or t or r or b):
        return img
    out = np.zeros((h + t + b, w + l + r) + img.shape[2:], img.dtype)
    out[t : t + h, l : l + w] = img
    return out


# ---------------------------------------------------------------------------
# Shots from the fixed rear camera
# ---------------------------------------------------------------------------

@dataclass
class Shot:
    a: int
    b: int                     # frames a .. b - 1
    background: np.ndarray     # median picture (players removed)


def _runs(mask: Sequence[bool], max_gap: int = 0) -> List[Tuple[int, int]]:
    out: List[Tuple[int, int]] = []
    start = None
    last = -1
    for i, m in enumerate(mask):
        if m:
            if start is None:
                start = i
            elif i - last - 1 > max_gap:
                out.append((start, last + 1))
                start = i
            last = i
    if start is not None:
        out.append((start, last + 1))
    return out


def median_background(frames: Sequence[np.ndarray], *, samples: int = 61) -> np.ndarray:
    idx = np.unique(np.linspace(0, len(frames) - 1, min(samples, len(frames))).round().astype(int))
    return np.median(np.stack([frames[i] for i in idx]), axis=0).astype(np.uint8)


def _detail(small: np.ndarray) -> np.ndarray:
    return small - cv2.GaussianBlur(small, (0, 0), 3)


def _alike(a: np.ndarray, b: np.ndarray) -> float:
    """Correlation of the fine detail. Fixed cameras gave 0.92 and more against the shot's median picture, a slow
    zoom 0.66: grey levels hardly change there because most of the picture is plain court."""
    return float((a * b).sum() / np.sqrt((a * a).sum() * (b * b).sum() + 1e-9))


def rear_shots(frames: Sequence[np.ndarray], is_rear: Callable[[np.ndarray], bool], fps: float, *, min_s: float = 1.5) -> List[Shot]:
    """Longest first. Frames of a shot differ from its median picture only where something moves."""
    small = [cv2.resize(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY), (218, 122), interpolation=cv2.INTER_AREA).astype(np.float32) for f in frames]
    changed = np.array([0.0] + [float((np.abs(a - b) > 20).mean()) for a, b in zip(small, small[1:])])
    rear = [bool(is_rear(f)) for f in frames]
    detail = [_detail(q) for q in small]
    near_by = np.array([1.0] + [_alike(a, b) for a, b in zip(detail, detail[1:])])
    win = cv2.createHanningWindow((218, 122), cv2.CV_32F)
    out: List[Shot] = []

    def like_median(p: int, q: int, a: int, b: int) -> Tuple[int, int, np.ndarray, np.ndarray]:
        """longest run in p..q (relative to p) that looks like the median picture of a..b"""
        med = np.median(np.stack(small[a : b : max(1, (b - a) // 40)]), axis=0)
        off = np.array([float((np.abs(small[i] - med) > 25).mean()) for i in range(p, q)])
        ref = _detail(med)
        same = np.array([_alike(detail[i], ref) for i in range(p, q)]) > 0.85
        r, s = max(_runs(((off < 0.12) & same).tolist(), max_gap=2), key=lambda x: x[1] - x[0], default=(0, 0))
        return r, s, med, off

    def split(p: int, q: int) -> None:
        if (q - p) / fps < min_s:
            return
        r, s, med, off = like_median(p, q, p, q)
        if s - r < 0.9 * (q - p):
            # the median of a mixed stretch shows none of its parts: try shorter pieces as the pattern
            n = int(round(min_s * fps))
            tries = [like_median(p, q, a, min(q, a + n)) for a in range(p, q - n // 2, max(1, n // 2))]
            best = max(tries + [(r, s, med, off)], key=lambda x: x[1] - x[0])
            if best[1] - best[0] >= n:
                r, s, med, off = like_median(p, q, p + best[0], p + best[1])
        if s <= r:
            return
        usual = 2.0 * float(np.median(off[r:s])) + 0.01
        while s - r > 8 and off[r] > usual:       # tail of a dissolve
            r += 1
        while s - r > 8 and off[s - 1] > usual:
            s -= 1
        r, s = r + p, s + p
        if (s - r) / fps >= min_s:
            # phaseCorrelate has a constant offset of its own on even picture sizes: measure it and take it off
            (ox, oy), _ = cv2.phaseCorrelate(med, med, win)
            shift = []
            for i in range(r, s, max(1, (s - r) // 12)):
                still = np.where(np.abs(small[i] - med) > 25, med, small[i])   # without the players
                (dx, dy), _ = cv2.phaseCorrelate(med, still.astype(np.float32), win)
                shift.append(float(np.hypot(dx - ox, dy - oy)))
            if np.median(shift) <= 0.3:  # (of 218 px) otherwise the camera pans or zooms
                out.append(Shot(r, s, median_background(frames[r:s])))
        # a dissolve leaves another shot on either side
        split(p, r)
        split(s, q)

    for a, b in _runs(rear, max_gap=2):
        cuts = [a] + [i for i in range(a + 1, b) if changed[i] > 0.25 or near_by[i] < 0.7] + [b]
        for p, q in zip(cuts, cuts[1:]):
            split(p, q)
    return sorted(out, key=lambda sh: -(sh.b - sh.a))
