#!/usr/bin/env python3
"""
Separate pose tracks of the two players from one broadcast_rear shot with a fixed camera.

A single pose model on a wide crop often returns the wrong person (the near player for the far one, a line
judge, the umpire). Here the players are told apart before any pose is estimated:

  1. moving pixels = difference to the shot's median picture (repaired where a player stood still in it)
  2. each player's floor path over the whole shot (Viterbi on a court grid): the court homography gives how
     tall a person looks at every spot, so only a person-sized shape standing on that half counts
  3. both players' clothing colours are learned from frames where they are apart, and used where they overlap
  4. pose on the separated pictures (4 crops, each also mirrored), fused; left / right kept consistent over time
  5. floor points only from feet that are on the floor and visible: jumps are bridged, hidden feet are null

Steps 1-4 need cv2 (4 also mediapipe); step 5 is numpy only. Deterministic, no generative AI / LLM APIs.
"""
from __future__ import annotations

import math
import multiprocessing as mpc
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - CI runs numpy only
    cv2 = None  # type: ignore

import court_homography as ch
import footwork_kinematics as fk

SIDES = ("near", "far")
STEP = 0.2                 # court grid (m)
CROP = 384
# mirrored landmark order (left <-> right)
MIRROR = [0, 4, 5, 6, 1, 2, 3, 8, 7, 10, 9] + [x for a in range(11, 33, 2) for x in (a + 1, a)]
BODY = list(range(11, 17)) + list(range(23, 33))
BONES = [(11, 12), (11, 23), (12, 24), (23, 24), (11, 13), (13, 15), (12, 14), (14, 16), (23, 25), (25, 27), (24, 26), (26, 28)]


# ---------------------------------------------------------------------------
# 1. moving pixels
# ---------------------------------------------------------------------------

def _floor_zone(cam: ch.RearCamera, shape: Tuple[int, int], margin_x: float, margin_z: float) -> np.ndarray:
    x, z = ch.DOUBLES_HALF_WIDTH + margin_x, ch.HALF_LENGTH + margin_z
    quad = np.array([cam.project(px, 0.0, pz) for px, pz in ((-x, -z), (x, -z), (x, z), (-x, z))])
    out = np.zeros(shape, np.uint8)
    cv2.fillConvexPoly(out, quad.round().astype(np.int32), 1)
    return out > 0


def mat_colour(bg: np.ndarray, zone: np.ndarray) -> np.ndarray:
    """Colour of the empty mat at every pixel: a quadratic surface through the common colour, so that clothes
    of a similar green do not pull it, plus the local remainder of the pixels that fit it."""
    h, w = bg.shape[:2]
    ys, xs = np.nonzero(zone)
    pick = slice(None, None, max(1, ys.size // 20000))
    yy, xx = np.mgrid[0:h, 0:w]

    def basis(y: np.ndarray, x: np.ndarray) -> np.ndarray:
        u, v = x / w - 0.5, y / h - 0.5
        return np.stack([np.ones_like(u), u, v, u * u, u * v, v * v], axis=-1)

    A, c = basis(ys[pick], xs[pick]), bg[ys[pick], xs[pick]].astype(np.float64)
    ok = np.abs(c - np.median(c, axis=0)).max(1) < 45
    coef = np.zeros((6, 3))
    for tol in (30, 20, 14, 12):
        coef = np.linalg.lstsq(A[ok], c[ok], rcond=None)[0]
        ok = np.abs(c - A @ coef).max(1) < tol
    fit = (basis(yy, xx) @ coef).astype(np.float32)
    rest = bg.astype(np.float32) - fit
    good = (zone & (np.abs(rest).max(2) < 12)).astype(np.float32)
    k = int(0.05 * w) | 1
    den = cv2.GaussianBlur(good, (k, k), 0)
    return fit + cv2.GaussianBlur(rest * good[..., None], (k, k), 0) / np.maximum(den, 0.05)[..., None]


def repair_background(bg: np.ndarray, frames: np.ndarray, cam: ch.RearCamera) -> np.ndarray:
    """
    A player standing still for half of the shot is part of the median picture. On the mat the empty floor is
    known (one smooth colour plus lines and flat white lettering), so there the samples closest to the mat
    colour are taken when it was seen at all, and tall leftovers are painted over.
    """
    zone = _floor_zone(cam, bg.shape[:2], 0.3, 0.5)
    mat = mat_colour(bg, zone)
    lines = np.zeros(bg.shape[:2], np.uint8)
    for a, b in ch.court_lines():
        p, q = cam.project(a[0], 0.0, a[1]), cam.project(b[0], 0.0, b[1])
        cv2.line(lines, tuple(int(round(v)) for v in p), tuple(int(round(v)) for v in q), 1, 7)
    b16 = bg.astype(np.float32)
    white = ((b16 - mat).min(2) > 15) & (b16.max(2) - b16.min(2) < 60)
    use = zone & (lines == 0) & ~white
    out = bg.copy()
    ys, xs = np.nonzero(use & (np.abs(b16 - mat).max(2) > 20))
    if ys.size == 0:
        return out
    idx = np.unique(np.linspace(0, len(frames) - 1, min(61, len(frames))).round().astype(int))
    smp = np.stack([frames[i][ys, xs] for i in idx]).astype(np.float32)          # samples x pixels x 3
    near = np.abs(smp - mat[ys, xs]).max(2) < 16
    seen = near.mean(0) > 0.06
    if seen.any():
        out[ys[seen], xs[seen]] = np.nanmedian(np.where(near[:, seen, None], smp[:, seen], np.nan), axis=0).astype(np.uint8)
    # what is still off the mat colour and stands tall is a player, not a logo
    left = (use & (np.abs(out.astype(np.float32) - mat).max(2) > 20)).astype(np.uint8)
    n, lab, st, _ = cv2.connectedComponentsWithStats(cv2.dilate(left, np.ones((5, 5), np.uint8)))
    tall = 0.3 * cam.height_px(0.0, 0.0)
    for i in range(1, n):
        if st[i, 3] > tall:
            m = (cv2.dilate((lab == i).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0) & zone & (lines == 0)
            out[m] = np.clip(mat[m], 0, 255).astype(np.uint8)
    return out


def moving_mask(frame: np.ndarray, bg_blur: np.ndarray, thr: int = 26) -> np.ndarray:
    # shadows stay in: they are thin and at foot height, while taking them out by colour also takes dark hair and clothes
    d = cv2.absdiff(cv2.GaussianBlur(frame, (3, 3), 0), bg_blur).max(axis=2)
    return cv2.morphologyEx((d > thr).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))


# ---------------------------------------------------------------------------
# 2. floor paths
# ---------------------------------------------------------------------------

class _Grid:
    """Person-sized boxes standing on every cell of one half of the court (with a run-off margin)."""

    def __init__(self, cam: ch.RearCamera, side: str, w: int, h: int) -> None:
        self.x = np.arange(-3.8, 3.81, STEP)
        self.z = np.arange(0.2, 8.01, STEP) if side == "near" else np.arange(-7.8, -0.19, STEP)
        Z, X = np.meshgrid(self.z, self.x, indexing="ij")
        foot = np.array([[cam.project(x, 0.0, z) for x, z in zip(rx, rz)] for rx, rz in zip(X, Z)])
        head = np.array([[cam.project(x, 1.75, z) for x, z in zip(rx, rz)] for rx, rz in zip(X, Z)])
        self.u, self.v = foot[..., 0], foot[..., 1]
        self.hp = self.v - head[..., 1]
        self.w, self.h = w, h
        self.core = self._box(-0.15, 0.15, -0.92, -0.02)
        self.below = self._box(-0.25, 0.25, 0.03, 0.18)
        self.above = self._box(-0.15, 0.15, -1.25, -1.05)
        self.legs = self._box(-0.25, 0.25, -0.35, 0.0)

    def _box(self, x0: float, x1: float, y0: float, y1: float) -> Tuple[np.ndarray, ...]:
        def cl(v: np.ndarray, hi: int) -> np.ndarray:
            return np.clip(np.round(v), 0, hi).astype(int)
        return (cl(self.u + x0 * self.hp, self.w), cl(self.u + x1 * self.hp, self.w),
                cl(self.v + y0 * self.hp, self.h), cl(self.v + y1 * self.hp, self.h))

    def score(self, weight: np.ndarray, visible: Optional[np.ndarray] = None) -> np.ndarray:
        """`visible` (0-1): pixels covered by the other player say nothing, neither for nor against a box."""
        def total(ii: np.ndarray, b: Tuple[np.ndarray, ...]) -> np.ndarray:
            x0, x1, y0, y1 = b
            return ii[y1, x1] - ii[y0, x1] - ii[y1, x0] + ii[y0, x0]

        iw = cv2.integral(weight.astype(np.float32), sdepth=cv2.CV_64F)
        iv = None if visible is None else cv2.integral(visible.astype(np.float32), sdepth=cv2.CV_64F)

        def mean(b: Tuple[np.ndarray, ...]) -> np.ndarray:
            area = np.maximum(1, (b[1] - b[0]) * (b[3] - b[2]))
            if iv is None:
                return total(iw, b) / area
            return total(iw, b) / np.maximum(0.25 * area, total(iv, b))

        legs = np.minimum(mean(self.legs), 0.3)
        return 3.0 * mean(self.core) + 2.0 * legs - 1.5 * mean(self.below) - 0.7 * mean(self.above)


def floor_path(scores: np.ndarray, *, cost: float = 2.0, reach: int = 3) -> np.ndarray:
    """Best path through T x nz x nx cell scores; moving d metres per frame costs cost * d^2."""
    T, nz, nx = scores.shape
    offs = [(a, b) for a in range(-reach, reach + 1) for b in range(-reach, reach + 1) if a * a + b * b <= reach * reach]
    acc = scores[0].astype(float)
    back = np.zeros((T, nz, nx), np.int16)
    for t in range(1, T):
        pad = np.full((nz + 2 * reach, nx + 2 * reach), -np.inf)
        pad[reach:-reach, reach:-reach] = acc
        cand = np.stack([pad[reach + a : reach + a + nz, reach + b : reach + b + nx] - cost * (a * a + b * b) * STEP * STEP for a, b in offs])
        back[t] = cand.argmax(0)
        acc = np.take_along_axis(cand, back[t][None].astype(int), 0)[0] + scores[t]
    path = np.zeros((T, 2), int)
    path[-1] = np.unravel_index(int(acc.argmax()), acc.shape)
    for t in range(T - 1, 0, -1):
        a, b = offs[back[t][tuple(path[t])]]
        path[t - 1] = path[t] + (a, b)
    return path


Weight = Callable[[int], np.ndarray]     # frame number -> how much each pixel counts for this player


@dataclass
class Boxes:
    """One player per frame: body axis column, foot row, person height (px) and floor cell (m)."""
    cx: np.ndarray
    foot: np.ndarray
    hp: np.ndarray
    x: np.ndarray
    z: np.ndarray
    score: np.ndarray
    top: np.ndarray                # highest row the head can be at (kept when the foot row is corrected)
    head: np.ndarray               # head column


def _boxes(grid: _Grid, path: np.ndarray, scores: np.ndarray) -> Boxes:
    i, j = path[:, 0], path[:, 1]
    return Boxes(grid.u[i, j].copy(), grid.v[i, j].copy(), grid.hp[i, j].copy(), grid.x[j].copy(), grid.z[i].copy(),
                 scores[np.arange(len(path)), i, j].copy(), grid.v[i, j] - grid.hp[i, j], grid.u[i, j].copy())


def _refine_boxes(b: Boxes, weight: Weight, front: Optional[Boxes] = None) -> None:
    """Column of the trunk (weighted median of the moving pixels at trunk height) and row of the feet.
    `front`: the player standing in front, whose trunk is not searched for feet."""
    for t in range(len(b.cx)):
        wt = weight(t)
        hp, cx, ft = b.hp[t], b.cx[t], b.foot[t]
        y0, y1 = int(max(0, ft - 0.85 * hp)), int(max(1, ft - 0.4 * hp))
        x0, x1 = int(max(0, cx - 0.3 * hp)), int(min(wt.shape[1], cx + 0.3 * hp))
        col = wt[y0:y1, x0:x1].sum(0)
        if col.sum() > 0.02 * hp * hp:
            b.cx[t] = x0 + float(np.searchsorted(np.cumsum(col), 0.5 * col.sum()))
        b.head[t] = b.cx[t]
        # foot row: follow the moving pixels down from the shins until they stop
        x0, x1 = int(max(0, b.cx[t] - 0.45 * hp)), int(min(wt.shape[1], b.cx[t] + 0.45 * hp))
        y0, y1 = int(max(0, ft - 0.25 * hp)), int(min(wt.shape[0], ft + 0.3 * hp))
        part = wt[y0:y1, x0:x1] > 0.15
        if front is not None:
            fx, fh = front.cx[t], front.hp[t]
            c0, c1 = int(max(x0, fx - 0.16 * fh)) - x0, int(min(x1, fx + 0.16 * fh)) - x0
            r0 = int(max(y0, front.foot[t] - 1.02 * fh)) - y0
            if c1 > c0:
                part = part.copy()
                part[r0:, c0:c1] = False
        rows = part.sum(1) >= max(2, 0.025 * hp)
        if rows.any():
            gap = max(2, int(0.05 * hp))
            last = int(np.argmax(rows))
            for i in range(last + 1, rows.size):
                if rows[i]:
                    if i - last > gap:
                        break
                    last = i
            b.foot[t] = y0 + last
        # in front: the head is one body height over the feet, what is higher up belongs to the player behind;
        # behind: the feet may be hidden, so the head keeps the room it had
        b.top[t] = max(b.top[t], b.foot[t] - hp) if front is None else min(b.top[t], b.foot[t] - hp)


# ---------------------------------------------------------------------------
# 3. colours and masks
# ---------------------------------------------------------------------------

class ColourModel:
    """log-ratio near / far of a pixel's Lab colour, from histograms of both players."""

    BINS = (10, 20, 20)

    def __init__(self) -> None:
        self.h = {s: np.zeros(self.BINS) for s in SIDES}
        self.lut: Optional[np.ndarray] = None
        self.separation = 0.0

    @classmethod
    def _idx(cls, px: np.ndarray) -> np.ndarray:
        """flat bin number"""
        v = np.arange(256)
        # a / b channels are concentrated around 128: spread bins over 78..178
        ab = np.clip((v - 78) * cls.BINS[1] // 100, 0, cls.BINS[1] - 1)
        n = cls.BINS[1] * cls.BINS[2]
        tab = [(v * cls.BINS[0] // 256 * n).astype(np.int32), (ab * cls.BINS[2]).astype(np.int32), ab.astype(np.int32)]
        return tab[0][px[..., 0]] + tab[1][px[..., 1]] + tab[2][px[..., 2]]

    def add(self, side: str, lab_px: np.ndarray) -> None:
        self.h[side] += np.bincount(self._idx(lab_px).ravel(), minlength=self.h[side].size).reshape(self.BINS)

    def finish(self) -> bool:
        if min(self.h[s].sum() for s in SIDES) < 2000:
            return False
        p = {}
        for s in SIDES:
            q = self.h[s] / self.h[s].sum()
            for ax in range(3):
                q = 0.25 * np.roll(q, 1, ax) + 0.5 * q + 0.25 * np.roll(q, -1, ax)
            p[s] = q + 2e-5
        self.lut = np.clip(np.log(p["near"] / p["far"]), -3.0, 3.0).astype(np.float32).ravel()
        self.separation = float(0.5 * np.abs(p["near"] / p["near"].sum() - p["far"] / p["far"].sum()).sum())
        return True

    def ratio(self, lab: np.ndarray) -> np.ndarray:
        assert self.lut is not None
        return self.lut[self._idx(lab)]


def _region(b: Boxes, t: int, shape: Tuple[int, int], *, behind: bool = False) -> Tuple[np.ndarray, np.ndarray]:
    """(inside the space the player can fill, log-weight falling off away from the body). `behind`: the far
    player, whose foot row is less certain because the other one may hide it."""
    yy, xx = np.ogrid[: shape[0], : shape[1]]
    hp = b.hp[t]
    dx = (xx - b.cx[t]) / hp
    low = (yy - b.foot[t]) / hp           # below the feet
    high = (b.top[t] - yy) / hp           # above the head: at most an arm or the racket, so it drops quickly
    room = 0.3 if behind else 0.12
    inside = (np.abs(dx) < 0.75) & (high < 0.45) & (low < room)
    side = (dx / 0.22) ** 2
    if not behind:  # at head height this player is only as wide as a head
        side = np.where(high > -0.17, np.minimum(9.0, ((xx - b.head[t]) / hp / 0.075) ** 2), side)
    wt = -0.5 * side - np.minimum(4.0, 0.5 * (np.maximum(0, high - 0.01) / 0.04) ** 2) - 0.5 * (np.maximum(0, low) / room) ** 2
    return inside, wt.astype(np.float32)


def lower_head(b: Boxes, t: int, ratio: np.ndarray, fg: np.ndarray) -> None:
    """The near player's head is lower than a standing person's when the knees are bent: take it from the top of
    the shirt (the colour that tells the players apart). What is above belongs to the player behind."""
    hp, cx = b.hp[t], b.cx[t]
    y0, y1 = int(max(0, b.top[t])), int(max(1, b.foot[t] - 0.4 * hp))
    x0, x1 = int(max(0, cx - 0.2 * hp)), int(max(1, cx + 0.2 * hp))
    shirt = (ratio[y0:y1, x0:x1] > 1.0) & (fg[y0:y1, x0:x1] > 0)
    run = np.flatnonzero(np.convolve(shirt.sum(1) >= 0.1 * hp, np.ones(4), "valid") > 3.5)
    if run.size:
        b.top[t] = min(max(b.top[t], y0 + run[0] - 0.2 * hp), b.top[t] + 0.4 * hp)
        b.head[t] = x0 + float(np.median(np.nonzero(shirt[run[0] : run[0] + max(4, int(0.08 * hp))])[1]))


def split_masks(fg: np.ndarray, ratio: Optional[np.ndarray], bn: Boxes, bf: Boxes, t: int) -> Tuple[np.ndarray, np.ndarray]:
    inn, wn = _region(bn, t, fg.shape)
    inf, wf = _region(bf, t, fg.shape, behind=True)
    m = fg > 0
    llr = wn - wf + 0.4             # the near player is in front
    if ratio is not None:
        llr = llr + 0.8 * cv2.GaussianBlur(ratio * m, (5, 5), 0)
    is_near = llr > 0
    # a blob that holds the trunk of one player only belongs to that player as a whole
    n, lab = cv2.connectedComponents(m.astype(np.uint8), connectivity=4)
    trunk = {}
    for s, b in (("near", bn), ("far", bf)):
        hp, y1 = b.hp[t], b.foot[t]
        y0 = min(b.top[t] + 0.15 * hp, y1 - 0.85 * hp) if s == "far" else y1 - 0.85 * hp
        box = lab[int(max(0, y0)) : int(max(1, y1 - 0.35 * hp)), int(max(0, b.cx[t] - 0.1 * hp)) : int(max(1, b.cx[t] + 0.1 * hp))]
        cnt = np.bincount(box.ravel(), minlength=n)
        cnt[0] = 0
        trunk[s] = set(np.flatnonzero(cnt > 0.15 * max(1, box.size)).tolist())
    for i in trunk["near"] ^ trunk["far"]:
        is_near[lab == i] = i in trunk["near"]
    near = m & inn & (~inf | is_near)
    far = m & inf & (~inn | ~is_near)
    out = []
    for mk, b in ((near, bn), (far, bf)):
        n, lab, st, ce = cv2.connectedComponentsWithStats(mk.astype(np.uint8), connectivity=8)
        if n > 1:
            hp = b.hp[t]
            main = max(range(1, n), key=lambda i: st[i, 4] * math.exp(-abs(ce[i][0] - b.cx[t]) / (0.25 * hp)))
            x, y, bw, bh, _ = st[main]
            keep = np.zeros(n, bool)
            keep[main] = True
            for i in range(1, n):  # limbs and racket parts close to the body
                gx = max(st[i, 0] - (x + bw), x - (st[i, 0] + st[i, 2]), 0)
                gy = max(st[i, 1] - (y + bh), y - (st[i, 1] + st[i, 3]), 0)
                if st[i, 4] >= 10 and math.hypot(gx, gy) < 0.14 * hp:
                    keep[i] = True
            mk = keep[lab]
        out.append(mk)
    return out[0], out[1]


@dataclass
class Separation:
    masks: Dict[str, np.ndarray]   # T x h x w bool
    boxes: Dict[str, Boxes]
    background: np.ndarray
    colour_separation: float       # 0 (same clothes) .. 1


WORK_WIDTH = 880           # separation runs on pictures no wider than this


def separate(frames: np.ndarray, background: np.ndarray, cam: ch.RearCamera) -> Separation:
    T, H, W = frames.shape[:3]
    k = min(1.0, WORK_WIDTH / W)
    if k < 1.0:
        w, h = int(round(W * k)), int(round(H * k))
        small = np.stack([cv2.resize(f, (w, h), interpolation=cv2.INTER_AREA) for f in frames])
        sep = _separate(small, cv2.resize(background, (w, h), interpolation=cv2.INTER_AREA), cam.scaled(k))
        up = lambda m, how: cv2.resize(m, (W, H), interpolation=how)  # noqa: E731
        sep.masks = {s: np.stack([up(m.astype(np.uint8), cv2.INTER_NEAREST) > 0 for m in v]) for s, v in sep.masks.items()}
        for b in sep.boxes.values():
            b.cx, b.foot, b.hp, b.top, b.head = b.cx / k, b.foot / k, b.hp / k, b.top / k, b.head / k
        sep.background = up(sep.background, cv2.INTER_LINEAR)
        return sep
    return _separate(frames, background, cam)


def _separate(frames: np.ndarray, background: np.ndarray, cam: ch.RearCamera) -> Separation:
    T, h, w = frames.shape[:3]
    bg = repair_background(background, frames, cam)
    bgb = cv2.GaussianBlur(bg, (3, 3), 0)
    fg = np.stack([moving_mask(f, bgb) for f in frames])
    grid = {s: _Grid(cam, s, w, h) for s in SIDES}

    def run(side: str, weight: Weight, front: Optional[Boxes] = None) -> Boxes:
        if front is None:
            sc = np.stack([grid[side].score(weight(t)) for t in range(T)])
        else:  # moving pixels taken off the weight are the front player's: nothing is known there
            sc = np.stack([grid[side].score(wt, 1.0 - np.clip(fg[t] - wt, 0, 1)) for t, wt in ((t, weight(t)) for t in range(T))])
        b = _boxes(grid[side], floor_path(sc), sc)
        _refine_boxes(b, weight, front)
        return b

    def without_near(t: int, bn: Boxes, share: Any) -> np.ndarray:
        inside, wt = _region(bn, t, (h, w))
        return (fg[t] * np.where(inside & (wt > -2.0), share, 1.0)).astype(np.float32)

    near = run("near", lambda t: fg[t].astype(np.float32))
    far = run("far", lambda t: without_near(t, near, 0.1), near)
    model, known = ColourModel(), False
    lab = np.stack([cv2.cvtColor(f, cv2.COLOR_BGR2LAB) for f in frames])

    for _ in range(2):
        model = ColourModel()
        for t in range(T):
            if abs(near.cx[t] - far.cx[t]) < 0.55 * near.hp[t] and far.foot[t] > near.foot[t] - 1.1 * near.hp[t]:
                continue  # overlapping
            for s, b in (("near", near), ("far", far)):
                if b.score[t] < 0.6:
                    continue
                y0, y1 = int(max(0, b.foot[t] - 0.95 * b.hp[t])), int(max(1, b.foot[t] - 0.1 * b.hp[t]))
                x0, x1 = int(max(0, b.cx[t] - 0.2 * b.hp[t])), int(max(1, b.cx[t] + 0.2 * b.hp[t]))
                model.add(s, lab[t][y0:y1, x0:x1][fg[t][y0:y1, x0:x1] > 0])
        known = model.finish()
        if not known:
            break
        ratio = np.stack([model.ratio(q).astype(np.float16) for q in lab])
        soft = lambda t: cv2.GaussianBlur(ratio[t] * fg[t].astype(np.float32), (5, 5), 0)  # noqa: E731
        near = run("near", lambda t: fg[t] / (1.0 + np.exp(-(1.5 * soft(t) + 1.0))))
        for t in range(T):
            lower_head(near, t, ratio[t], fg[t])
        far = run("far", lambda t: without_near(t, near, 1.0 / (1.0 + np.exp(1.5 * soft(t) + 0.5))), near)
    masks = {s: np.zeros((T, h, w), bool) for s in SIDES}
    for t in range(T):
        masks["near"][t], masks["far"][t] = split_masks(fg[t], ratio[t].astype(np.float32) if known else None, near, far, t)
    return Separation(masks, {"near": near, "far": far}, bg, model.separation if known else 0.0)


# ---------------------------------------------------------------------------
# 4. pose
# ---------------------------------------------------------------------------

N_PASS = 8
_W: Dict[str, Any] = {}


def _worker_init(folder: str, model_path: str) -> None:
    import mediapipe as mp

    cv2.setNumThreads(1)
    T = mp.tasks
    _W["mp"] = mp
    _W["pose"] = T.vision.PoseLandmarker.create_from_options(T.vision.PoseLandmarkerOptions(
        base_options=T.BaseOptions(model_asset_path=model_path), running_mode=T.vision.RunningMode.IMAGE, num_poses=1,
        min_pose_detection_confidence=0.15, min_pose_presence_confidence=0.15))
    for k in ("frames", "near", "far", "bg", "geom"):
        _W[k] = np.load(os.path.join(folder, k + ".npy"), mmap_mode="r")


def _worker(job: Tuple[int, int, int]) -> Tuple[int, int, np.ndarray]:
    """(side index, first, last) -> N x passes x 33 x (u, v, visibility), nan where nothing was found"""
    si, a, b = job
    mp = _W["mp"]
    own, other = _W[SIDES[si]], _W[SIDES[1 - si]]
    out = np.full((b - a, N_PASS, 33, 3), np.nan)
    for t in range(a, b):
        f = np.asarray(_W["frames"][t])
        mk = np.asarray(own[t]).astype(np.uint8)
        cx, cy, base = _W["geom"][si, t]
        al = cv2.GaussianBlur(cv2.dilate(mk, np.ones((3, 3), np.uint8)).astype(np.float32), (3, 3), 0)[..., None]
        flat = (f * al + 150.0 * (1 - al)).astype(np.uint8)
        # the picture itself, with only the other player taken out
        ot = cv2.GaussianBlur((cv2.dilate(np.asarray(other[t]).astype(np.uint8), np.ones((5, 5), np.uint8)) & (1 - mk)).astype(np.float32), (3, 3), 0)[..., None]
        plain = (f * (1 - ot) + np.asarray(_W["bg"]) * ot).astype(np.uint8)
        k = 0
        for img, scales in ((flat, (1.3, 1.7)), (plain, (1.4, 1.8))):
            for sc in scales:
                z = base * sc
                M = np.float32([[CROP / z, 0, CROP / 2 - cx * CROP / z], [0, CROP / z, CROP / 2 - cy * CROP / z]])
                c = cv2.warpAffine(img, M, (CROP, CROP), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
                c = cv2.cvtColor(c, cv2.COLOR_BGR2RGB)
                for flip in (0, 1):
                    q = np.ascontiguousarray(c[:, ::-1] if flip else c)
                    r = _W["pose"].detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=q)).pose_landmarks
                    if r:
                        p = np.array([[l.x * CROP, l.y * CROP, l.visibility] for l in r[0]])
                        if flip:
                            p[:, 0] = CROP - p[:, 0]
                            p = p[MIRROR]
                        p[:, 0] = (p[:, 0] - CROP / 2) * z / CROP + cx
                        p[:, 1] = (p[:, 1] - CROP / 2) * z / CROP + cy
                        out[t - a, k] = p
                    k += 1
    return si, a, out


def mask_extent(mask: np.ndarray, hp: float) -> Optional[Tuple[int, int, int, int]]:
    m = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    ys, xs = np.nonzero(m)
    if ys.size < 0.03 * hp * hp:
        return None
    return int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())


def pose_passes(frames: np.ndarray, sep: Separation, model_path: str, *, workers: int = 4) -> Dict[str, np.ndarray]:
    T = len(frames)
    geom = np.zeros((2, T, 3))
    for si, s in enumerate(SIDES):
        b = sep.boxes[s]
        for t in range(T):
            e = mask_extent(sep.masks[s][t], b.hp[t])
            if e is None:
                geom[si, t] = b.cx[t], b.foot[t] - 0.5 * b.hp[t], b.hp[t]
            else:
                geom[si, t] = (e[0] + e[1]) / 2, (e[2] + e[3]) / 2, max(e[1] - e[0], e[3] - e[2], 0.72 * b.hp[t])
    chunk = max(8, math.ceil(T / max(1, workers) / 2))
    jobs = [(si, a, min(T, a + chunk)) for si in (0, 1) for a in range(0, T, chunk)]
    out = {s: np.full((T, N_PASS, 33, 3), np.nan) for s in SIDES}
    with tempfile.TemporaryDirectory(prefix="m6-pose-") as d:
        for k, v in (("frames", frames), ("near", sep.masks["near"]), ("far", sep.masks["far"]), ("bg", sep.background), ("geom", geom)):
            np.save(os.path.join(d, k + ".npy"), v)
        with mpc.get_context("spawn").Pool(workers, _worker_init, (d, model_path)) as pool:
            for si, a, r in pool.imap_unordered(_worker, jobs):
                out[SIDES[si]][a : a + len(r)] = r
    return out


def _inside(p: np.ndarray, mask: np.ndarray) -> float:
    t = np.linspace(0, 1, 8)[:, None]
    q = np.concatenate([p[a, :2] * (1 - t) + p[b, :2] * t for a, b in BONES])
    x = np.clip(q[:, 0].astype(int), 0, mask.shape[1] - 1)
    y = np.clip(q[:, 1].astype(int), 0, mask.shape[0] - 1)
    return float(mask[y, x].mean())


@dataclass
class Fused:
    kp: np.ndarray                 # T x 33 x 3, nan = no trustworthy pose
    n_measured: int
    n_filled: int
    raw: np.ndarray                # same without temporal smoothing (for landings)


def fuse_poses(R: np.ndarray, sep: Separation, side: str) -> np.ndarray:
    """One pose per frame from the passes: those on the player's own pixels, robust mean, left / right by Viterbi."""
    T = R.shape[0]
    b = sep.boxes[side]
    got: List[Optional[Tuple[np.ndarray, float]]] = [None] * T
    for t in range(T):
        hp = b.hp[t]
        mask = cv2.dilate(sep.masks[side][t].astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
        ext = mask_extent(sep.masks[side][t], hp)
        sc = np.full(R.shape[1], np.nan)
        for k in range(R.shape[1]):
            p = R[t, k]
            if np.isnan(p[0, 0]):
                continue
            hip = p[[23, 24], :2].mean(0)
            size = max(p[27:33, 1]) - p[0, 1]
            if abs(hip[0] - b.cx[t]) > 0.6 * hp or not 0.35 * hp < size < 1.5 * hp:
                continue
            if ext is None or mask.sum() < 0.08 * hp * hp:
                sc[k] = 0.6 - 0.5 * abs(hip[0] - b.cx[t]) / hp   # hardly any moving pixels: standing still in the background
            else:
                sc[k] = _inside(p, mask) - 0.6 * max(0.0, abs(max(p[27:33, 1]) - ext[3]) / hp - 0.06)
        if np.isnan(sc).all():
            continue
        top = np.nanmax(sc)
        ks = [k for k in range(len(sc)) if sc[k] > max(0.5, top - 0.12)]
        if not ks:
            continue
        ref = R[t, max(ks, key=lambda k: sc[k])]
        al, vote = [], 0.0
        for k in ks:
            p = R[t, k]
            q = p[MIRROR]
            sw = np.abs(q[BODY, :2] - ref[BODY, :2]).sum() < np.abs(p[BODY, :2] - ref[BODY, :2]).sum()
            al.append(q if sw else p)
            vote += -1 if sw else 1
        A = np.stack(al)
        med = np.median(A[..., :2], axis=0)
        d = np.linalg.norm(A[..., :2] - med, axis=2)
        if np.median(d[:, 23:29]) > 0.04 * hp or (top < 0.7 and len(ks) < 2):
            continue  # the passes disagree
        wgt = np.exp(-((d / (0.027 * hp)) ** 2)) + 1e-6
        P = np.concatenate([(A[..., :2] * wgt[..., None]).sum(0) / wgt.sum(0)[:, None], A[..., 2].mean(0)[:, None]], axis=1)
        got[t] = (P, vote / len(ks))
    ix = [t for t in range(T) if got[t] is not None]
    K = np.full((T, 33, 3), np.nan)
    if not ix:
        return K
    # near players are seen from behind (their left is on the image left), far players from the front
    want = -1.0 if side == "near" else 1.0
    pose = lambda t, s: got[t][0][MIRROR] if s else got[t][0]  # type: ignore[index]
    cost = np.zeros((len(ix), 2))
    back = np.zeros((len(ix), 2), int)
    for a, t in enumerate(ix):
        hp, v = b.hp[t], got[t][1]  # type: ignore[index]
        for s in (0, 1):
            Q = pose(t, s)
            lr = ((Q[11, 0] - Q[12, 0]) + (Q[23, 0] - Q[24, 0])) / (0.4 * hp)
            u = (0.6 if s else -0.6) * v - want * float(np.clip(lr, -1, 1))
            if a == 0:
                cost[a, s] = u
                continue
            o = ix[a - 1]
            c = [cost[a - 1, r] + np.minimum(np.linalg.norm(Q[BODY, :2] - pose(o, r)[BODY, :2], axis=1), 0.22 * hp).mean() / (0.027 * hp * (t - o)) for r in (0, 1)]
            back[a, s] = int(np.argmin(c))
            cost[a, s] = u + min(c)
    s = int(np.argmin(cost[-1]))
    for a in range(len(ix) - 1, -1, -1):
        K[ix[a]] = pose(ix[a], s)
        s = back[a, s]
    return K


def clean_track(K: np.ndarray, hp: np.ndarray, *, max_gap: int = 4) -> Fused:
    """Single-frame spikes out, gaps up to `max_gap` frames filled (low visibility), 5-frame smoothing."""
    K = K.copy()
    T = len(K)
    meas = ~np.isnan(K[:, 0, 0])
    for j in range(33):
        x = K[:, j, :2].copy()
        for t in np.flatnonzero(meas):
            q = x[max(0, t - 3) : t + 4]
            q = q[~np.isnan(q[:, 0])]
            med = np.median(q, axis=0)
            r = np.linalg.norm(q - med, axis=1)
            if np.linalg.norm(x[t] - med) > max(0.05 * hp[t], 4 * 1.48 * float(np.median(r))):
                K[t, j, :2] = med
                K[t, j, 2] *= 0.6
    good = np.flatnonzero(meas)
    filled = 0
    for a, b in zip(good, good[1:]):
        if 1 < b - a <= max_gap + 1:
            for t in range(a + 1, b):
                u = (t - a) / (b - a)
                K[t] = K[a] * (1 - u) + K[b] * u
                K[t, :, 2] *= 0.4
                filled += 1
    raw = K.copy()
    ok = ~np.isnan(K[:, 0, 0])
    e = np.flatnonzero(np.diff(np.r_[0, ok.astype(int), 0]))
    for a, b in zip(e[::2], e[1::2]):
        if b - a >= 5:
            for j in range(33):
                for c in (0, 1):
                    K[a:b, j, c] = fk.savgol_filter(K[a:b, j, c], 5, 2)
    return Fused(K, int(meas.sum()), filled, raw)


LEG = 0.49  # hip joint to ankle / body height


def _cut_leg(k: np.ndarray, ankle: int, other: np.ndarray, hp: float) -> bool:
    hip, knee, foot = k[ankle - 4, :2], k[ankle - 2, :2], k[ankle, :2]
    if np.hypot(*(knee - hip)) + np.hypot(*(foot - knee)) > 0.75 * LEG * hp:
        return False
    d = foot - hip
    n = np.hypot(*d)
    if n < 1.0 or d[1] <= 0:
        return False
    end = hip + d / n * LEG * hp
    p = np.round(foot + np.linspace(0, 1, 12)[:, None] * (end - foot)).astype(int)
    p = p[(p[:, 0] >= 0) & (p[:, 0] < other.shape[1]) & (p[:, 1] >= 0) & (p[:, 1] < other.shape[0])]
    return len(p) > 0 and float(other[p[:, 1], p[:, 0]].mean()) > 0.3


def hidden_feet(K: np.ndarray, sep: Separation, side: str) -> np.ndarray:
    """
    T x (left, right): True where the ankle lies on the other player or off this player's own pixels, or where the
    leg is far too short and its missing part would be behind the other player (the pose model fits a whole leg
    into the part it can see).
    """
    T = len(K)
    out = np.zeros((T, 2), bool)
    own, other = sep.masks[side], sep.masks["far" if side == "near" else "near"]
    for t in range(T):
        if np.isnan(K[t, 0, 0]):
            out[t] = True
            continue
        r = max(3, int(0.045 * sep.boxes[side].hp[t]))
        blind = own[t].sum() < 0.08 * sep.boxes[side].hp[t] ** 2      # standing still: no own pixels to compare with
        for q, j in enumerate((27, 28)):
            x, y = int(K[t, j, 0]), int(K[t, j, 1])
            box = (slice(max(0, y - r), y + r + 1), slice(max(0, x - r), x + r + 1))
            a, c = other[t][box], own[t][box]
            if a.size == 0:
                out[t, q] = True
            elif side == "far":       # only the far player can be behind the other one
                out[t, q] = a.mean() > 0.3 or (not blind and c.mean() < 0.15 and a.mean() > 0.02) or _cut_leg(K[t], j, other[t], sep.boxes[side].hp[t])
    return out


# ---------------------------------------------------------------------------
# 5. floor points (numpy only)
# ---------------------------------------------------------------------------

def lifted_spans(z: np.ndarray, height: np.ndarray, fps: float, *, max_s: float = 0.9, min_lift: float = 0.06, max_acc: float = 20.0) -> List[Tuple[int, int]]:
    """
    One foot. While it is raised its floor point is projected too far from the camera (smaller z), so a step
    looks like a dash away and back. Spans (a, b) where, against the straight line between its ends,
      - the foot's image row is higher throughout, by `min_lift` metres somewhere (`height` = -row / pixels per
        metre of body height; a floor distance would not do: one pixel is 5 cm of floor near the camera and
        10 cm at the far end)
      - z dips deeper than a real there-and-back move can: d within T seconds needs 8 d / T^2 > max_acc
      - it is 3 cm up within 0.08 s of the first frame and until 0.08 s before the last (else time it stands
        on the floor counts too)
      - and it does not rest at the top for 0.2 s, as it does in a lunge away from the camera.
    Ends are the last / first floor frames.
    """
    z, height = np.asarray(z, dtype=float), np.asarray(height, dtype=float)
    n = z.size
    L, rest = int(round(max_s * fps)), max(3, int(round(0.2 * fps)))
    cand = []
    k = max(1, int(round(0.08 * fps)))
    padded = np.r_[np.full(k, np.nan), height, np.full(k, np.nan)]   # nan compares as False
    after, before = padded[2 * k :] - height, padded[:n] - height
    for a in range(n - 2):
        if not after[a] >= 0.03:
            continue
        for b in range(a + 2, min(n, a + L + 1)):
            if not np.isfinite(z[b]):
                break
            if not before[b] >= 0.03:
                continue
            u = np.arange(b - a + 1) / (b - a)
            up = height[a : b + 1] - (height[a] + (height[b] - height[a]) * u)
            if not up.max() >= min_lift or up[1:-1].min() <= 0.0:
                continue
            d = float((z[a] + (z[b] - z[a]) * u - z[a : b + 1]).max())
            if 8.0 * d / ((b - a) / fps) ** 2 <= max_acc:
                continue
            top = a + int(np.argmax(up))
            k0, k1 = max(a, top - rest + 1), min(top, b - rest + 1)
            if any(np.ptp(height[k : k + rest]) < 0.015 for k in range(k0, k1 + 1)):
                continue
            cand.append((float(up.sum()), a, b))
    out: List[Tuple[int, int]] = []
    for _, a, b in sorted(cand, reverse=True):
        if all(b <= p or a >= q for p, q in out):
            out.append((a, b))
    return sorted(out)


def reachable(t: np.ndarray, xz: np.ndarray, weight: np.ndarray, *, v_max: float = 7.5, slack: float = 0.15) -> np.ndarray:
    """
    Which points to keep: the heaviest chain in which every point can be reached from the one before at v_max
    (m/s; elite singles peaks at 6-7). A pose on the wrong person or a bad estimate falls out.
    """
    n = len(t)
    best, prev = np.asarray(weight, dtype=float).copy(), np.full(n, -1)
    for i in range(1, n):
        ok = np.hypot(*(xz[:i] - xz[i]).T) <= v_max * (t[i] - t[:i]) + slack
        if ok.any():
            j = int(np.argmax(np.where(ok, best[:i], -np.inf)))
            best[i] += best[j]
            prev[i] = j
    keep = np.zeros(n, bool)
    i = int(np.argmax(best))
    while i >= 0:
        keep[i] = True
        i = prev[i]
    return keep


def correct_floor(track: Sequence[Any], hip_px: np.ndarray, hom: Any, fps: float, hidden: np.ndarray, body_px: np.ndarray, *,
                  keep_airborne: bool = False) -> Dict[str, Any]:
    """
    In place on PoseFrames whose frame_idx counts from 0 (row of hip_px / hidden / body_px, the height in px of a
    1.75 m person there). The pelvis floor point is the hip column at the mean row of both feet on the floor:
      - a raised foot counts at the straight line between its last and next floor points, not where it projects
      - with a hidden foot, the hip row plus the usual hip height gives the row
      - points nobody could run to are replaced by the straight line between their neighbours (none if over 0.6 s)
    Feet that are hidden, or both off the floor, become None. keep_airborne leaves the second kind: the spans also
    catch a standing player whose pose jumps up and back, so whoever looks for footfalls needs the points as
    measured. Returns the spans off the floor and the counts.
    """
    by = {p.frame_idx: p for p in track if p.pelvis_cz is not None and p.l_ankle_z is not None and p.r_ankle_z is not None}
    if len(by) < 8:
        return {"airborne": [], "hidden": 0, "steps": 0, "unreachable": 0}
    T = len(hip_px)
    ix = np.array(sorted(by))
    rows, up = np.full((T, 2), np.nan), np.zeros((T, 2), bool)
    n_steps = 0
    for q, s in enumerate(("l", "r")):
        x, z = np.full(T, np.nan), np.full(T, np.nan)
        for i in ix:
            if not hidden[i, q]:
                x[i], z[i] = getattr(by[i], f"{s}_ankle_x"), getattr(by[i], f"{s}_ankle_z")
                rows[i, q] = hom.court_to_image(x[i], z[i])[1]
        for a, b in lifted_spans(z, -rows[:, q] / (body_px / 1.75), fps):
            u = np.arange(b - a + 1) / (b - a)
            for i in range(a + 1, b):
                rows[i, q] = hom.court_to_image(x[a] + (x[b] - x[a]) * u[i - a], z[a] + (z[b] - z[a]) * u[i - a])[1]
            up[a + 1 : b, q] = True
            n_steps += 1
    floor = rows.mean(axis=1)
    seen = np.isfinite(floor[ix])
    n_hidden = int((~seen).sum())
    if n_hidden and seen.sum() >= 5:
        # height of the hips over the floor point, from the frames with visible feet around (median over 5)
        s_ix = ix[seen]
        s_h = floor[s_ix] - hip_px[s_ix, 1]
        med = np.array([np.median(s_h[max(0, i - 2) : i + 3]) for i in range(len(s_h))])
        est = hip_px[ix, 1] + np.interp(ix, s_ix, med)
        floor[ix[~seen]] = est[~seen]
        src = floor.copy()                       # estimated stretches are noisier: running median
        for i in ix[~seen]:
            w = src[max(0, i - 3) : i + 4]
            floor[i] = np.median(w[np.isfinite(w)])
    d = np.diff(np.r_[False, up.all(axis=1), False].astype(int))
    spans = [(int(a), int(b)) for a, b in zip(np.flatnonzero(d == 1), np.flatnonzero(d == -1)) if b - a >= 0.12 * fps]
    off = np.zeros(T, bool)
    for a, b in spans:
        off[a:b] = True
    at = np.array([hom.image_to_court(hip_px[i, 0], floor[i]) if np.isfinite(floor[i]) else (by[i].pelvis_cx, by[i].pelvis_cz) for i in ix], dtype=float)
    keep = reachable(ix / fps, at, np.where(seen, 1.0, 0.3))
    gap = np.zeros(len(ix), bool)
    if not keep.all():
        kept = np.flatnonzero(keep)
        for c in (0, 1):
            at[~keep, c] = np.interp(ix[~keep], ix[keep], at[keep, c])
        for a, b in zip(np.r_[-1, kept], np.r_[kept, len(ix)]):
            ends = a < 0 or b == len(ix)           # nothing to interpolate from on one side
            gap[a + 1 : b] = ends or ix[b] - ix[a] > 0.6 * fps
    for n, i in enumerate(ix):
        by[i].pelvis_cx, by[i].pelvis_cz = (None, None) if gap[n] else (float(at[n, 0]), float(at[n, 1]))
        for q, s in enumerate(("l", "r")):
            if hidden[i, q] or (off[i] and not keep_airborne):
                _drop_foot(by[i], s)
    return {"airborne": spans, "hidden": n_hidden, "steps": n_steps, "unreachable": int((~keep).sum())}


def _drop_foot(p: Any, s: str) -> None:
    for part in ("ankle", "heel", "toe", "contact"):
        setattr(p, f"{s}_{part}_x", None)
        setattr(p, f"{s}_{part}_z", None)
