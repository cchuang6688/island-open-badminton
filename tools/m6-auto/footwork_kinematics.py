#!/usr/bin/env python3
"""
Footwork kinematics segmentation (numpy only, no scipy / cv2 / mediapipe).

Input: a track of PoseFrames for one player with court-plane foot fields (see extract_timing.PoseFrame:
l/r_ankle_x/z, pelvis_cx/cz, l/r_foot_vis, pelvis_h_px, stature_px, hom_quality) plus the rally's hit
events. Output: rows with exactly the columns of docs/timing/footwork-kinematics-data.csv, one per
movement (approach / recovery) or split step.

Definitions follow src/characters/FootworkPlanner.ts:
  - player frame: fwd = toward the net (near: -z, far: +z), right = player's right (near: +x, far: -x);
    racket side = right for a right-handed player (VideoMeta.near_hand / far_hand = "L" flips it)
  - approach zone (planFootwork): d = pelvis(end) - pelvis(start), D = |d| (< 0.55 m -> no row),
    df = d.fwd, dr = d.racket; NET if df > 0.5 and front-court contact (dr >= -0.15 -> FH), REAR if
    df < -0.5 (dr >= -0.15 -> FH), else SIDE (dr >= 0 -> FH)
  - recovery zone (planRecovery kind by where the hit was): front court -> RECOVER_FROM_NET (needs
    df <= -0.3), rear court -> RECOVER_FROM_REAR (df >= 0.3), else SIDE_RETURN (|dr| >= 0.6 |df|)
  - overlap: (previous foot touchdown - next foot lift-off) / previous swing duration

All velocities / accelerations come from Savitzky-Golay derivative kernels, never from finite
differences of the raw positions. No generative AI / LLM APIs are called anywhere in this module.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import sys
from pathlib import Path

import numpy as np

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from qc_filter import FOOTWORK_HEADERS  # noqa: E402  (single source of the CSV schema)

APPROACH_ZONES = ("FH_NET", "BH_NET", "FH_REAR", "BH_REAR", "FH_SIDE", "BH_SIDE")
RECOVERY_ZONES = ("RECOVER_FROM_NET", "RECOVER_FROM_REAR", "SIDE_RETURN")

FRONT_COURT_Z = 3.0   # pelvis |z| at contact below this = front-court contact (game: contact |z| < 2.9)
REAR_COURT_Z = 4.2    # pelvis |z| at contact above this = rear-court contact
MIN_PATTERN_D = 0.55  # FootworkPlanner: D < 0.55 m -> no pattern
MIN_CONTACT_SPEED = 0.45  # m/s, floor of the adaptive stance threshold
JITTER_K = 4.0
STILL_S = 0.08             # a planted foot stays inside a STILL_X x STILL_Z box (m) for this long
STILL_X, STILL_Z = 0.05, 0.08  # court x comes from the image column, z from the row: at least twice as noisy
STILL_K = 2.0              # ... or inside this many noise std of that axis, when that is larger
STEP_X = 0.10              # a step lands this far (m) from the foot's last contact in x, or STEP_K noise std in z:
STEP_K = 7.5               # the pose of a standing player jumps in z by up to 6.5, the smallest real steps are 8.3
FOOT_NOISE_MAX = 0.06      # m in z; above this the contacts of that foot are guesses (good clips: 0.03-0.045)
APPROACH_TD_TOL_S = 0.06  # a lunge heel strike may land up to this long after the hit and still count


# ---------------------------------------------------------------------------
# Savitzky-Golay (numpy)
# ---------------------------------------------------------------------------

def savgol_coeffs(window: int, polyorder: int, deriv: int = 0, pos: Optional[int] = None) -> np.ndarray:
    """Least-squares polynomial kernel evaluated at `pos` (default: centre), unit sample spacing.
    Returned as weights w so that est = sum(w[k] * y[k]) over the window (correlation order)."""
    if window % 2 != 1 or window < 1:
        raise ValueError("window must be a positive odd integer")
    if polyorder >= window:
        raise ValueError("polyorder must be < window")
    half = window // 2
    if pos is None:
        pos = half
    t = np.arange(window, dtype=float) - pos
    A = np.vander(t, polyorder + 1, increasing=True)  # columns t^0..t^p
    pinv = np.linalg.pinv(A)  # (p+1, window): coefficients of the fit
    if deriv > polyorder:
        return np.zeros(window)
    return pinv[deriv] * math.factorial(deriv)


def savgol_filter(y: np.ndarray, window: int, polyorder: int, deriv: int = 0, delta: float = 1.0) -> np.ndarray:
    """SG filter with polynomial-fit edges (scipy's mode='interp'). y must be finite."""
    y = np.asarray(y, dtype=float)
    n = y.shape[0]
    if n < window:
        window = n if n % 2 == 1 else n - 1
        polyorder = min(polyorder, window - 1)
    if window < 1:
        return np.full(n, np.nan)
    half = window // 2
    out = np.empty(n)
    c = savgol_coeffs(window, polyorder, deriv)
    if n >= window:
        # correlation of y with c for the interior
        for i in range(half, n - half):
            out[i] = float(np.dot(c, y[i - half : i + half + 1]))
        for i in range(half):
            ce = savgol_coeffs(window, polyorder, deriv, pos=i)
            out[i] = float(np.dot(ce, y[:window]))
            ce2 = savgol_coeffs(window, polyorder, deriv, pos=window - 1 - i)
            out[n - 1 - i] = float(np.dot(ce2, y[n - window :]))
    return out / (delta ** deriv)


def _odd(x: float) -> int:
    return int(round(x)) | 1


def sg_window(fps: float, seconds: float = 0.12, polyorder: int = 2) -> int:
    return max(_odd(seconds * fps), polyorder + 3 if (polyorder + 3) % 2 == 1 else polyorder + 4, 5)


# ---------------------------------------------------------------------------
# Track preparation
# ---------------------------------------------------------------------------

def _runs(valid: np.ndarray) -> List[Tuple[int, int]]:
    out: List[Tuple[int, int]] = []
    i = 0
    n = valid.shape[0]
    while i < n:
        if valid[i]:
            j = i
            while j + 1 < n and valid[j + 1]:
                j += 1
            out.append((i, j + 1))
            i = j + 1
        else:
            i += 1
    return out


def _fill_short_gaps(a: np.ndarray, max_gap: int = 2) -> np.ndarray:
    """Linear interpolation over NaN gaps of <= max_gap frames (bounded on both sides)."""
    a = a.copy()
    valid = np.all(np.isfinite(a), axis=1) if a.ndim == 2 else np.isfinite(a)
    n = valid.shape[0]
    i = 0
    while i < n:
        if not valid[i]:
            j = i
            while j < n and not valid[j]:
                j += 1
            if i > 0 and j < n and (j - i) <= max_gap:
                for k in range(i, j):
                    w = (k - (i - 1)) / (j - (i - 1))
                    a[k] = a[i - 1] * (1 - w) + a[j] * w
            i = j
        else:
            i += 1
    return a


@dataclass
class Series:
    raw: np.ndarray      # (N, 2)
    pos: np.ndarray      # smoothed (N, 2), NaN outside usable runs
    vel: np.ndarray      # (N, 2) m/s
    acc: np.ndarray      # (N, 2) m/s^2
    sigma_m: float       # per-axis position noise estimate (m)
    speed_noise: float   # per-axis velocity noise std (m/s)

    @property
    def speed(self) -> np.ndarray:
        return np.sqrt((self.vel ** 2).sum(axis=1))


def smooth_series(raw: np.ndarray, fps: float, *, seconds: float = 0.12, polyorder: int = 2, acc_seconds: Optional[float] = None) -> Series:
    raw = _fill_short_gaps(np.asarray(raw, dtype=float))
    n = raw.shape[0]
    win = sg_window(fps, seconds, polyorder)
    pos = np.full((n, 2), np.nan)
    vel = np.full((n, 2), np.nan)
    acc = np.full((n, 2), np.nan)
    resid: List[np.ndarray] = []
    valid = np.all(np.isfinite(raw), axis=1)
    min_len = max(polyorder + 2, 5)
    for a, b in _runs(valid):
        if b - a < min_len:
            continue
        seg = raw[a:b]
        w = win if (b - a) >= win else ((b - a) if (b - a) % 2 == 1 else (b - a) - 1)
        for k in range(2):
            pos[a:b, k] = savgol_filter(seg[:, k], w, polyorder, 0)
            vel[a:b, k] = savgol_filter(seg[:, k], w, polyorder, 1, delta=1.0 / fps)
        # acceleration: SG derivative of the SG velocity (two cascaded kernels; a single 2nd-derivative
        # kernel of the same length is ~3x noisier on 1-3 cm pixel jitter)
        aw = sg_window(fps, acc_seconds if acc_seconds is not None else seconds, polyorder)
        aw = aw if (b - a) >= aw else w
        for k in range(2):
            acc[a:b, k] = savgol_filter(vel[a:b, k], aw, polyorder, 1, delta=1.0 / fps)
        resid.append((seg - pos[a:b])[w // 2 : (b - a) - w // 2] if (b - a) > w else seg - pos[a:b])
    if resid:
        r = np.concatenate(resid, axis=0)
        mad = np.median(np.abs(r - np.median(r, axis=0)), axis=0) * 1.4826
        c0 = savgol_coeffs(win, polyorder, 0)[win // 2]
        sig = float(np.sqrt(np.mean(mad ** 2)) / math.sqrt(max(1e-6, 1.0 - c0)))
    else:
        sig = 0.0
    c1 = savgol_coeffs(win, polyorder, 1)
    speed_noise = sig * fps * float(np.linalg.norm(c1))
    return Series(raw=raw, pos=pos, vel=vel, acc=acc, sigma_m=sig, speed_noise=speed_noise)


# ---------------------------------------------------------------------------
# Foot contacts
# ---------------------------------------------------------------------------

@dataclass
class Stance:
    foot: str          # "L" | "R"
    i0: int            # first stance frame (index into the track arrays)
    i1: int            # last stance frame (inclusive)
    t_td: float        # touchdown time (s)
    t_lo: float        # lift-off time (s)
    land: np.ndarray   # landing point (median raw position over the stance), (2,)
    td_seen: bool = True   # False: the foot was not measured just before i0, so t_td is no touchdown
    lo_seen: bool = True   # False: the foot was not measured just after i1, so t_lo is no lift-off
    shift: Tuple[float, float] = (math.inf, math.inf)  # |x|, |z| from the foot's last contact, 1 = step_limit

    @property
    def is_step(self) -> bool:
        """The foot went somewhere: a raised heel or a pose that jumps and comes back is no step."""
        return max(self.shift) > 1.0


def contact_threshold(series: Series, *, floor: float = MIN_CONTACT_SPEED, k: float = JITTER_K) -> float:
    return max(floor, k * series.speed_noise)


def axis_noise(raw: np.ndarray) -> np.ndarray:
    """Position noise std per axis (m), from second differences (steady movement cancels out)."""
    d = raw[2:] - 2.0 * raw[1:-1] + raw[:-2]
    d = d[np.all(np.isfinite(d), axis=1)]
    return np.median(np.abs(d), axis=0) * 1.4826 / math.sqrt(6.0) if d.shape[0] else np.zeros(2)


def step_limit(raw: np.ndarray) -> np.ndarray:
    return np.maximum((STEP_X, STILL_Z), (0.0, STEP_K * axis_noise(raw)[1]))


def in_place(raw: np.ndarray, fps: float) -> np.ndarray:
    """
    Frames in which a foot point stays put: part of a STILL_S window whose measured positions fit in the box.
    Position instead of speed, because at 25 fps the smoothing kernel spans 5 frames and a contact of 3-5
    frames never gets slow in the smoothed track: the swings on both sides leak into it.
    """
    raw = _fill_short_gaps(np.asarray(raw, dtype=float))
    n, w = raw.shape[0], max(3, int(round(STILL_S * fps)) + 1)
    box = np.maximum((STILL_X, STILL_Z), STILL_K * axis_noise(raw))
    out = np.zeros(n, bool)
    for i in range(n - w + 1):
        q = raw[i : i + w]
        if np.all(np.isfinite(q)) and np.all(np.ptp(q, axis=0) <= box):
            out[i : i + w] = True
    return out


def _hinge_fit(t: np.ndarray, q: np.ndarray, t_lo: float, t_hi: float, *, mirror: bool = False) -> Optional[float]:
    """
    Sub-frame contact edge: least-squares fit of q = c * max(0, t - t0)^2 (lift-off, the foot starts
    from rest with roughly constant acceleration) or q = c * max(0, t0 - t)^2 (touchdown, mirrored),
    t0 searched on a 1 ms grid in [t_lo, t_hi]. q is the raw displacement away from the stance point
    along the swing axis, so no smoothing lag enters the edge time.
    """
    m = np.isfinite(q)
    if m.sum() < 4:
        return None
    t, q = t[m], q[m]
    best: Optional[Tuple[float, float]] = None
    for t0 in np.arange(t_lo, t_hi + 5e-4, 1e-3):
        w = np.maximum(0.0, (t0 - t) if mirror else (t - t0)) ** 2
        den = float(w @ w)
        if den <= 1e-12:
            continue
        c = float(q @ w) / den
        if c <= 0:
            continue
        sse = float(((q - c * w) ** 2).sum())
        if best is None or sse < best[0]:
            best = (sse, float(t0))
    return None if best is None else best[1]


def _refine_edges(t: np.ndarray, raw: np.ndarray, a: "Stance", b: "Stance", fps: float) -> Tuple[Optional[float], Optional[float]]:
    """(lift-off of stance a, touchdown of stance b) for one swing of the same foot from a to b."""
    dvec = b.land - a.land
    D = float(np.linalg.norm(dvec))
    if D < 0.08:
        return None, None
    u = dvec / D
    m = max(2, int(round(0.06 * fps)))
    n = raw.shape[0]
    lo0 = max(0, a.i1 - m)
    hi0 = min(n - 1, b.i0 + m)
    q = (raw[lo0 : hi0 + 1] - a.land[None, :]) @ u
    r = (b.land[None, :] - raw[lo0 : hi0 + 1]) @ u
    tt = t[lo0 : hi0 + 1]
    # lift-off: frames up to where the foot covered ~22 % of the step
    k_hi = next((k for k in range(q.shape[0]) if np.isfinite(q[k]) and q[k] >= 0.22 * D), None)
    t_lo_fit = None
    if k_hi is not None and k_hi >= 3:
        t_lo_fit = _hinge_fit(tt[: k_hi + 1], q[: k_hi + 1], float(t[lo0]), float(tt[k_hi]))
    k_lo = next((k for k in range(r.shape[0] - 1, -1, -1) if np.isfinite(r[k]) and r[k] >= 0.22 * D), None)
    t_td_fit = None
    if k_lo is not None and r.shape[0] - k_lo >= 4:
        t_td_fit = _hinge_fit(tt[k_lo:], r[k_lo:], float(tt[k_lo]), float(t[hi0]), mirror=True)
    return t_lo_fit, t_td_fit


def detect_stances(t: np.ndarray, series: Series, foot: str, fps: float, *, threshold: Optional[float] = None, toe: Optional[np.ndarray] = None) -> List[Stance]:
    """
    Contacts of one foot: frames where the smoothed ankle point is slow, or where the ankle or the toe point
    stays in place (the toe holds still while the heel rises). A frame without a measured position is in no
    stance, and it is not a swing either: the stances next to it get td_seen / lo_seen = False.
    """
    thr = contact_threshold(series) if threshold is None else threshold
    sp = series.speed
    ok = np.all(np.isfinite(series.raw), axis=1)
    slow = np.isfinite(sp)
    slow[slow] = sp[slow] < thr
    min_frames = max(3, int(round(0.05 * fps)))
    runs = [(a, b - 1) for a, b in _runs(slow & ok) if (b - a) >= min_frames]
    widened = max(0, 5 - _odd(0.12 * fps))   # frames the smoothing kernel is longer than asked for (2 at 25 fps, 0 from 30)
    put = in_place(series.raw, fps)
    if toe is not None:
        put |= in_place(toe, fps)
    for a, b in _runs(put & ok):
        b -= 1
        met = [k for k, r in enumerate(runs) if r[0] <= b and r[1] >= a]
        if not met:
            runs.append((a, b))
        for k in met:   # both rules see it: the slow frames, plus those in place that the kernel can have hidden
            lo, hi = runs[k]
            runs[k] = (min(lo, max(a, lo - widened)), max(hi, min(b, hi + widened)))
    runs.sort()
    # merge stances split by a <= 2-frame blip that moved the foot < 8 cm (noise, slow slide tail):
    # a real swing, even a hop in place, lasts >= 0.1 s
    merged: List[Tuple[int, int]] = []
    for a, b in runs:
        if merged:
            pa, pb = merged[-1]
            gap = a - pb - 1
            p_land = np.nanmedian(series.raw[pa : pb + 1], axis=0)
            n_land = np.nanmedian(series.raw[a : b + 1], axis=0)
            if gap <= 2 and float(np.linalg.norm(n_land - p_land)) < 0.08 and np.all(ok[pb : a + 1]):
                merged[-1] = (pa, b)
                continue
        merged.append((a, b))
    out: List[Stance] = []
    for a, b in merged:
        land = np.nanmedian(series.raw[a : b + 1], axis=0)
        out.append(Stance(foot=foot, i0=a, i1=b, t_td=float(t[a]), t_lo=float(t[b]), land=land,
                          td_seen=bool(a > 1 and ok[a - 1]), lo_seen=bool(b + 1 < ok.shape[0] and ok[b + 1])))
    # how far each contact is from the last one, by the point (ankle or toe) that moved less: raising the heel
    # shifts the ankle's floor point, turning on the ball of the foot shifts the toe's
    pts = [(p, step_limit(p)) for p in (series.raw, toe) if p is not None and np.isfinite(p).any()]
    where = [[np.nanmedian(p[s.i0 : s.i1 + 1], axis=0) / lim if np.isfinite(p[s.i0 : s.i1 + 1]).any() else np.full(2, np.nan) for p, lim in pts] for s in out]
    if out and out[0].td_seen:                        # was it there before the first contact found?
        i0 = out[0].i0
        out[0].shift = min((tuple(float(v) for v in np.abs(np.nanmedian(p[:i0], axis=0) / lim - w)) for (p, lim), w in zip(pts, where[0])
                            if np.isfinite(p[:i0]).any() and np.all(np.isfinite(w))), key=max, default=(math.inf, math.inf))
    base = 0                                          # the contact the foot last stepped to
    for k in range(1, len(out)):
        d = [np.abs(where[k][q] - where[j][q]) for j in (k - 1, base) for q in range(len(pts))]
        d = [v for v in d if np.all(np.isfinite(v))]
        if d:
            out[k].shift = tuple(float(v) for v in min(d, key=max))
        if out[k].is_step:
            base = k
    # sub-frame contact edges from the raw displacement of each swing (threshold edges lag by the
    # smoothing half-window and by the speed ramp)
    for k in range(len(out) - 1):
        if not np.all(ok[out[k].i1 : out[k + 1].i0 + 1]):
            continue
        lo, td = _refine_edges(t, series.raw, out[k], out[k + 1], fps)
        # the fit may move an edge outward from the threshold stance by any amount (smoothing lag), but
        # inward (into the stance) by at most one frame; also outward where the foot is known to move, that is
        # where the frames in place end with the stance
        dt = 1.0 / fps
        i, j = out[k].i1, out[k + 1].i0
        if lo is not None and put[i] and not put[i + 1]:
            lo = min(lo, float(t[i]) + dt)
        if td is not None and put[j] and not put[j - 1]:
            td = max(td, float(t[j]) - dt)
        if lo is not None:
            out[k].t_lo = min(max(lo, float(t[out[k].i1]) - dt, float(t[out[k].i0])), float(t[out[k + 1].i0]))
        if td is not None:
            out[k + 1].t_td = max(min(td, float(t[out[k + 1].i0]) + dt), out[k].t_lo + 1e-3)
    return out


# ---------------------------------------------------------------------------
# Track container
# ---------------------------------------------------------------------------

def _f(v: Any) -> float:
    return float(v) if v is not None else float("nan")


@dataclass
class FootworkTrack:
    side: str
    fps: float
    t: np.ndarray
    frames: np.ndarray
    pelvis: Series
    feet: Dict[str, Series]
    stances: Dict[str, List[Stance]]
    thresholds: Dict[str, float]
    vis: np.ndarray           # mean foot visibility per frame
    hom_q: np.ndarray         # homography quality per frame (0.5 when approximated)
    view_quality: str
    pelvis_h_px: np.ndarray
    stature_px: np.ndarray
    foot_h: Dict[str, np.ndarray] = field(default_factory=dict)

    def idx_at(self, time_s: float) -> int:
        return int(np.clip(np.searchsorted(self.t, time_s - 0.5 / self.fps), 0, self.t.shape[0] - 1))

    def departures(self) -> List[Stance]:
        """Contacts the foot left for another place, by lift-off time."""
        out = [s for st in self.stances.values() for s, nxt in zip(st, [*st[1:], None]) if s.lo_seen and (nxt is None or nxt.is_step)]
        return sorted(out, key=lambda s: s.t_lo)

    def feet_problem(self, i0: int, i1: int) -> str:
        """Why the steps in frames i0..i1 cannot be counted; "" if they can (gaps of up to 2 frames are interpolated)."""
        if any(axis_noise(f.raw)[1] > FOOT_NOISE_MAX for f in self.feet.values()):
            return "foot points too noisy"
        if not all(np.all(np.isfinite(f.raw[max(0, i0) : i1 + 1])) for f in self.feet.values()):
            return "a foot was not measured in some frames"
        return ""

    def all_stances(self) -> List[Stance]:
        return sorted(self.stances["L"] + self.stances["R"], key=lambda s: s.t_td)


def build_track(track: Sequence[Any], fps: float, side: str, *, smooth_s: float = 0.12, pelvis_smooth_s: float = 0.20) -> Optional[FootworkTrack]:
    frames = [p for p in track if getattr(p, "l_ankle_x", None) is not None and getattr(p, "r_ankle_x", None) is not None]
    if len(frames) < 8:
        return None
    frames.sort(key=lambda p: p.frame_idx)
    f0, f1 = frames[0].frame_idx, frames[-1].frame_idx
    n = f1 - f0 + 1
    nan2 = lambda: np.full((n, 2), np.nan)  # noqa: E731
    pel, la, ra = nan2(), nan2(), nan2()
    toes = {"L": nan2(), "R": nan2()}
    vis = np.full(n, np.nan)
    hq = np.full(n, np.nan)
    ph = np.full(n, np.nan)
    st = np.full(n, np.nan)
    lh = np.full(n, np.nan)
    rh = np.full(n, np.nan)
    vq = "approx"
    for p in frames:
        if getattr(p, "occluded", False):
            continue
        i = p.frame_idx - f0
        px = getattr(p, "pelvis_cx", None)
        pz = getattr(p, "pelvis_cz", None)
        pel[i] = (_f(px if px is not None else p.pelvis_x), _f(pz if pz is not None else p.pelvis_z))
        la[i] = (_f(p.l_ankle_x), _f(p.l_ankle_z))
        ra[i] = (_f(p.r_ankle_x), _f(p.r_ankle_z))
        for k, s in (("L", "l"), ("R", "r")):
            toes[k][i] = (_f(getattr(p, f"{s}_toe_x", None)), _f(getattr(p, f"{s}_toe_z", None)))
        lv = getattr(p, "l_foot_vis", None)
        rv = getattr(p, "r_foot_vis", None)
        vis[i] = np.nanmean([_f(lv) if lv is not None else p.conf, _f(rv) if rv is not None else p.conf])
        hq[i] = _f(getattr(p, "hom_quality", None))
        ph[i] = _f(getattr(p, "pelvis_h_px", None))
        st[i] = _f(getattr(p, "stature_px", None))
        lh[i] = _f(getattr(p, "l_foot_h", None))
        rh[i] = _f(getattr(p, "r_foot_h", None))
        vq = getattr(p, "view_quality", vq) or vq
    t = (np.arange(n) + f0) / fps
    pelvis = smooth_series(pel, fps, seconds=pelvis_smooth_s, acc_seconds=pelvis_smooth_s)
    feet = {"L": smooth_series(la, fps, seconds=smooth_s), "R": smooth_series(ra, fps, seconds=smooth_s)}
    thresholds = {k: contact_threshold(s) for k, s in feet.items()}
    stances = {k: detect_stances(t, s, k, fps, threshold=thresholds[k], toe=toes[k]) for k, s in feet.items()}
    return FootworkTrack(
        side=side, fps=fps, t=t, frames=np.arange(n) + f0, pelvis=pelvis, feet=feet, stances=stances,
        thresholds=thresholds, vis=vis, hom_q=np.where(np.isfinite(hq), hq, 0.5), view_quality=vq,
        pelvis_h_px=ph, stature_px=st, foot_h={"L": lh, "R": rh},
    )


# ---------------------------------------------------------------------------
# Per-segment measurements
# ---------------------------------------------------------------------------

def player_frame(side: str, hand: str = "R") -> Tuple[np.ndarray, np.ndarray]:
    """(fwd, racket) unit vectors in (x, z). Right-handed: racket side = player's right."""
    fwd = np.array([0.0, -1.0]) if side == "near" else np.array([0.0, 1.0])
    right = np.array([1.0, 0.0]) if side == "near" else np.array([-1.0, 0.0])
    return fwd, (right if str(hand).upper() != "L" else -right)


def classify_approach(d: np.ndarray, fwd: np.ndarray, racket: np.ndarray, front_contact: bool) -> Optional[str]:
    D = float(np.linalg.norm(d))
    if D < MIN_PATTERN_D:
        return None
    df = float(d @ fwd)
    dr = float(d @ racket)
    if df > 0.5 and front_contact:
        return "FH_NET" if dr >= -0.15 else "BH_NET"
    if df < -0.5:
        return "FH_REAR" if dr >= -0.15 else "BH_REAR"
    return "FH_SIDE" if dr >= 0 else "BH_SIDE"


def classify_recovery(d: np.ndarray, fwd: np.ndarray, racket: np.ndarray, hit_depth: float) -> Optional[str]:
    D = float(np.linalg.norm(d))
    if D < MIN_PATTERN_D:
        return None
    df = float(d @ fwd)
    dr = float(d @ racket)
    if hit_depth < FRONT_COURT_Z:
        return "RECOVER_FROM_NET" if df <= -0.3 else None
    if hit_depth > REAR_COURT_Z:
        return "RECOVER_FROM_REAR" if df >= 0.3 else None
    return "SIDE_RETURN" if abs(dr) >= abs(df) * 0.6 else None


def pelvis_endpoint(tr: "FootworkTrack", i: int, *, v_still: float = 0.3, half_s: float = 0.1) -> np.ndarray:
    """Pelvis position at frame i; when the pelvis is (nearly) still there, the mean of the raw pelvis over
    the contiguous still frames within +-half_s (less noise on dist_m than one smoothed sample)."""
    sp = tr.pelvis.speed
    if not np.isfinite(sp[i]) or sp[i] >= v_still:
        return tr.pelvis.pos[i]
    k = int(round(half_s * tr.fps))
    a = i
    while a - 1 >= max(0, i - k) and np.isfinite(sp[a - 1]) and sp[a - 1] < v_still:
        a -= 1
    b = i
    while b + 1 <= min(sp.shape[0] - 1, i + k) and np.isfinite(sp[b + 1]) and sp[b + 1] < v_still:
        b += 1
    h = min(i - a, b - i)  # symmetric about i, so a pelvis just arriving / leaving is not biased
    raw = tr.pelvis.raw[i - h : i + h + 1]
    raw = raw[np.all(np.isfinite(raw), axis=1)]
    return raw.mean(axis=0) if raw.shape[0] else tr.pelvis.pos[i]


def _r(v: Optional[float], nd: int = 3) -> Any:
    if v is None or not math.isfinite(v):
        return ""
    return round(float(v), nd)


def pelvis_kinematics(tr: FootworkTrack, i0: int, i1: int, *, v_min: float = 0.3) -> Tuple[float, float, float]:
    """(vmax, peak tangential accel, peak braking as a positive number) over frames i0..i1."""
    v = tr.pelvis.vel[i0 : i1 + 1]
    a = tr.pelvis.acc[i0 : i1 + 1]
    sp = np.sqrt((v ** 2).sum(axis=1))
    ok = np.isfinite(sp)
    if not ok.any():
        return float("nan"), float("nan"), float("nan")
    vmax = float(np.nanmax(sp))
    m = ok & (sp > v_min) & np.all(np.isfinite(a), axis=1)
    if not m.any():
        return vmax, float("nan"), float("nan")
    at = (v[m] * a[m]).sum(axis=1) / sp[m]
    return vmax, float(max(0.0, at.max())), float(max(0.0, -at.min()))


def overlap_stats(steps: Sequence[Stance], prev_lo: Dict[str, float]) -> Tuple[Optional[float], int]:
    """
    Game definition: for consecutive touchdowns of alternating feet, (prev touchdown - next lift-off) /
    prev swing duration. `prev_lo` maps foot -> lift-off time that started each foot's first swing.
    Returns (mean with negatives clipped at 0, number of clipped pairs).
    """
    swing: List[Tuple[str, float, float]] = []  # (foot, lift-off, touchdown)
    last_lo = dict(prev_lo)
    by_foot_prev: Dict[str, Optional[Stance]] = {}
    for s in steps:
        lo = last_lo.get(s.foot)
        if lo is not None and lo < s.t_td:
            swing.append((s.foot, lo, s.t_td))
        last_lo[s.foot] = s.t_lo
        by_foot_prev[s.foot] = s
    vals: List[float] = []
    clipped = 0
    for (fa, lo_a, td_a), (fb, lo_b, td_b) in zip(swing, swing[1:]):
        if fa == fb:
            continue
        dur = td_a - lo_a
        if dur <= 1e-3:
            continue
        r = (td_a - lo_b) / dur
        if r < 0:
            clipped += 1
            r = 0.0
        vals.append(min(r, 1.0))
    if not vals:
        return None, 0
    return float(np.mean(vals)), clipped


def _stance_at(stances: Sequence[Stance], i: int) -> Optional[Stance]:
    for s in stances:
        if s.i0 <= i <= s.i1:
            return s
    return None


def _last_lo_before(stances: Sequence[Stance], t: float) -> Optional[float]:
    los = [s.t_lo for s in stances if s.lo_seen and s.t_lo <= t + 1e-9]
    return max(los) if los else None


@dataclass
class SplitInfo:
    t_air: float
    t_land: float
    width: float
    drop_ratio: Optional[float]
    i_land: int


def detect_split(tr: FootworkTrack, t_opp: float, *, near_player: bool) -> Optional[SplitInfo]:
    """
    Split step around the opponent's hit: both feet out of stance at the same time (>= 2 frames;
    through a ground-plane homography a lifted foot projects away from its stance point, so a hop
    shows as simultaneous swing), then both feet touching down within 0.10 s of each other inside
    [t_opp - 0.35, t_opp + 0.40]. Frames without a measured foot are unknown, not airborne: the flight and
    both touchdowns must have been measured.
    """
    lo_w, hi_w = t_opp - 0.35, t_opp + 0.40
    L = [s for s in tr.stances["L"] if lo_w <= s.t_td <= hi_w]
    R = [s for s in tr.stances["R"] if lo_w <= s.t_td <= hi_w]
    best: Optional[Tuple[Stance, Stance]] = None
    for sl in L:
        for sr in R:
            if abs(sl.t_td - sr.t_td) > 0.10:
                continue
            # the pose of a standing player can jump up and back for some frames, which looks like a hop but
            # leaves x alone; a split step spreads the feet
            if min(sl.shift[0], sr.shift[0]) * STEP_X <= STILL_X:
                continue
            # previous stances of each foot must have lifted off before both landed, overlapping in air
            pl = [s for s in tr.stances["L"] if s.i1 < sl.i0]
            pr = [s for s in tr.stances["R"] if s.i1 < sr.i0]
            if not pl or not pr:
                continue
            air0 = max(pl[-1].i1, pr[-1].i1) + 1
            air1 = min(sl.i0, sr.i0) - 1
            if air1 - air0 + 1 < 2 or tr.feet_problem(min(pl[-1].i1, pr[-1].i1), max(sl.i0, sr.i0)):
                continue
            if best is None or abs(0.5 * (sl.t_td + sr.t_td) - t_opp) < abs(0.5 * (best[0].t_td + best[1].t_td) - t_opp):
                best = (sl, sr)
    if best is None:
        return None
    sl, sr = best
    i_land = max(sl.i0, sr.i0)
    pl = [s for s in tr.stances["L"] if s.i1 < sl.i0][-1]
    pr = [s for s in tr.stances["R"] if s.i1 < sr.i0][-1]
    i_air = max(pl.i1, pr.i1) + 1
    # frame by frame, because the pose moves both feet up or down the picture together; as long as both stay put
    ends = []
    for s in (sl, sr):
        end = s.i1
        for q in tr.stances[s.foot]:
            if q.i0 > end:
                if q.is_step:
                    break
                end = q.i1
        ends.append(end)
    apart = np.linalg.norm(tr.feet["L"].raw - tr.feet["R"].raw, axis=1)[i_land : max(i_land, min(ends)) + 1]
    width = float(np.nanmedian(apart)) if np.isfinite(apart).any() else float(np.linalg.norm(sl.land - sr.land))
    drop: Optional[float] = None
    if near_player:
        fps = tr.fps
        a0 = max(0, i_air - int(round(0.30 * fps)))
        ref = tr.pelvis_h_px[a0:i_air]
        post = tr.pelvis_h_px[i_land : min(tr.t.shape[0], i_land + int(round(0.30 * fps)))]
        stat = tr.stature_px[max(0, i_air - int(1.5 * fps)) : min(tr.t.shape[0], i_land + int(1.5 * fps))]
        vis = tr.vis[a0 : i_land + 1]
        if ref.size and post.size and np.isfinite(ref).sum() >= 3 and np.isfinite(post).sum() >= 3 and np.isfinite(stat).sum() >= 3 and np.nanmean(vis) >= 0.75:
            ref_h = float(np.nanmedian(ref))
            k = max(5, int(round(0.08 * fps)) | 1)
            ps = post[np.isfinite(post)]
            if ps.size >= k:
                ps = np.convolve(ps, np.ones(k) / k, mode="valid")
            stature = float(np.nanpercentile(stat, 90))
            if stature > 1e-6:
                drop = max(0.0, (ref_h - float(np.min(ps))) / stature)
    return SplitInfo(t_air=float(tr.t[i_air]), t_land=float(tr.t[i_land]), width=width, drop_ratio=drop, i_land=i_land)


def rear_foot_mode(tr: FootworkTrack, i_hit: int, lead: str) -> Tuple[Optional[str], str]:
    """
    RECOVER_FROM_NET rear-foot mode (FootworkPlanner.chooseLungeRearFoot kinds):
      hop    - rear foot leaves within 0.12 s of the lead-foot lift-off and both are out of stance
               together for >= 2 frames
      stepin - rear foot moves >= 6 cm before the lead foot lifts, quickly (peak >= 1.4 m/s) or with
               measured lift (foot_h > 3 cm when heights are supplied)
      drag   - rear foot moves >= 6 cm before the lead foot lifts, slowly / staying low
    """
    rear = "L" if lead == "R" else "R"
    ls = _stance_at(tr.stances[lead], i_hit)
    if ls is None:
        return None, "lead foot not in stance at hit"
    i_lead_lo = ls.i1
    t_lead_lo = ls.t_lo
    fps = tr.fps
    sp = tr.feet[rear].speed
    pos = tr.feet[rear].pos
    i_a = max(0, i_hit - int(round(0.05 * fps)))
    # hop: rear swing that starts near the lead lift-off and overlaps the lead swing
    nxt_lead = [s for s in tr.stances[lead] if s.i0 > ls.i1]
    lead_air = (ls.i1 + 1, (nxt_lead[0].i0 - 1) if nxt_lead else min(tr.t.shape[0] - 1, ls.i1 + int(0.3 * fps)))
    rs_hit = _stance_at(tr.stances[rear], i_hit)
    if rs_hit is not None:
        rear_lo = rs_hit.i1 + 1
        nxt_rear = [s for s in tr.stances[rear] if s.i0 > rs_hit.i1]
        rear_air = (rear_lo, (nxt_rear[0].i0 - 1) if nxt_rear else rear_lo)
        overlap_frames = min(lead_air[1], rear_air[1]) - max(lead_air[0], rear_air[0]) + 1
        if abs(rs_hit.t_lo - t_lead_lo) <= 0.12 and overlap_frames >= 2:
            return "hop", f"both feet airborne {overlap_frames} frames"
    seg = slice(i_a, i_lead_lo + 1)
    p = pos[seg]
    pv = p[np.all(np.isfinite(p), axis=1)]
    if pv.shape[0] < 2:
        return None, "rear foot not tracked"
    disp = float(np.linalg.norm(pv[-1] - pv[0]))
    if disp < 0.06:
        return None, f"rear foot static ({disp:.2f} m)"
    peak = float(np.nanmax(sp[seg]))
    h = tr.foot_h.get(rear)
    hmax = float(np.nanmax(h[seg])) if h is not None and np.isfinite(h[seg]).any() else None
    if hmax is not None:
        mode = "stepin" if hmax > 0.03 else "drag"
        return mode, f"rear {disp:.2f} m, lift {hmax:.3f} m"
    mode = "stepin" if peak >= 1.4 else "drag"
    return mode, f"rear {disp:.2f} m, peak {peak:.2f} m/s"


def _format_timestamp(time_s: float, fps: float) -> str:
    t = max(0.0, time_s)
    mins = int(t // 60)
    secs = int(t % 60)
    sub_frame = int(math.floor((t - math.floor(t)) * fps + 1e-6))
    return f"{mins:02d}:{secs:02d}+{sub_frame:02d}"


def _blank_row(meta: Any, player: str, zone: str, phase: str, t0: float, fps: float) -> Dict[str, Any]:
    row = {h: "" for h in FOOTWORK_HEADERS}
    row.update({
        "video_title": meta.video_title,
        "channel": meta.channel,
        "url": meta.url,
        "timestamp": _format_timestamp(t0, fps),
        "fps": fps,
        "player": player,
        "gender": meta.gender,
        "zone": zone,
        "phase": phase,
        "view": getattr(meta, "view", "broadcast_rear"),
        "source": "cv",
    })
    return row


def _seg_conf(tr: FootworkTrack, i0: int, i1: int) -> float:
    v = tr.vis[i0 : i1 + 1] * tr.hom_q[i0 : i1 + 1]
    v = v[np.isfinite(v)]
    return float(v.mean()) if v.size else 0.0


def _plant_reach(tr: FootworkTrack, i0: int, i1: int) -> Optional[float]:
    best = None
    for foot in ("L", "R"):
        for s in tr.stances[foot]:
            a, b = max(i0, s.i0), min(i1, s.i1)
            if a > b:
                continue
            pel = tr.pelvis.pos[a : b + 1]
            d = np.sqrt(((pel - s.land[None, :]) ** 2).sum(axis=1))
            d = d[np.isfinite(d)]
            if d.size:
                m = float(d.max())
                best = m if best is None else max(best, m)
    return best


def _stride_mean(steps: Sequence[Stance], start_land: Dict[str, np.ndarray]) -> Optional[float]:
    if not steps:
        return None
    pts = [s.land for s in steps]
    if len(pts) >= 2:
        return float(np.mean([np.linalg.norm(b - a) for a, b in zip(pts, pts[1:])]))
    s0 = start_land.get(steps[0].foot)
    return float(np.linalg.norm(steps[0].land - s0)) if s0 is not None else None


def segment_footwork(
    track: Sequence[Any],
    hits: Sequence[Any],
    meta: Any,
    side: str,
    *,
    player: Optional[str] = None,
    hand: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Rows for one player's track. `hits` need hitter in {"near", "far"}; others are ignored."""
    fps = float(meta.fps)
    tr = build_track(track, fps, side)
    if tr is None:
        return []
    if player is None:
        player = meta.near_player if side == "near" else meta.far_player
    if hand is None:
        hand = getattr(meta, "near_hand" if side == "near" else "far_hand", "R") or "R"
    fwd, racket = player_frame(side, hand)
    lead_foot = "R" if str(hand).upper() != "L" else "L"
    other = "far" if side == "near" else "near"
    own = sorted(h.time_s for h in hits if h.hitter == side)
    opp = sorted(h.time_s for h in hits if h.hitter == other)
    t_lo_track, t_hi_track = float(tr.t[0]), float(tr.t[-1])
    rows: List[Dict[str, Any]] = []
    leaving = tr.departures()
    base_tier = "tier high: steps/dist/stride/split width/overlap/speed/accel" + ("/rear-foot" if getattr(meta, "view", "broadcast_rear") == "broadcast_rear" else "")
    vq_note = f"view-quality {tr.view_quality}"
    thr_note = f"contact thr L{tr.thresholds['L']:.2f}/R{tr.thresholds['R']:.2f} m/s"

    def pel_at(i: int) -> np.ndarray:
        return tr.pelvis.pos[i]

    splits: Dict[float, SplitInfo] = {}
    for to in opp:
        if not (t_lo_track + 0.35 <= to <= t_hi_track - 0.4):
            continue
        sp = detect_split(tr, to, near_player=(side == "near"))
        if sp is None:
            continue
        splits[to] = sp
        row = _blank_row(meta, player, "SPLIT", "split", to, fps)
        row["split_width_m"] = _r(sp.width)
        row["pelvis_drop_ratio"] = _r(sp.drop_ratio, 4)
        i0 = tr.idx_at(sp.t_air)
        row["conf"] = round(_seg_conf(tr, i0, sp.i_land), 3)
        notes = [base_tier, "tier medium: pelvis drop" if sp.drop_ratio is not None else "pelvis drop not measured (far player or low visibility)",
                 f"land +{(sp.t_land - to) * 1000:.0f} ms after opp hit", vq_note]
        row["notes"] = "; ".join(notes)
        rows.append(row)

    for th in own:
        i_hit = tr.idx_at(th)
        if not (t_lo_track <= th <= t_hi_track) or not np.all(np.isfinite(pel_at(i_hit))):
            continue
        hit_depth = abs(float(pel_at(i_hit)[1]))
        # ---------------- approach ----------------
        prev = [to for to in opp if to < th and th - to <= 2.5]
        if prev:
            to = prev[-1]
            t_from = splits[to].t_land if to in splits else to - 0.05
            los = [s.t_lo for s in leaving if t_from - 1e-6 <= s.t_lo < th - 0.05]
            if los:
                t_start = min(los)
                i0 = tr.idx_at(t_start)
                d = pelvis_endpoint(tr, i_hit) - pelvis_endpoint(tr, i0)
                if np.all(np.isfinite(d)):
                    zone = classify_approach(d, fwd, racket, hit_depth < FRONT_COURT_Z)
                    if zone is not None:
                        rows.append(_approach_row(tr, meta, player, zone, i0, i_hit, t_start, th, d, fwd, racket, lead_foot, base_tier, vq_note, thr_note))
        # ---------------- recovery ----------------
        nxt = [to for to in opp if to > th and to - th <= 3.0]
        if nxt and nxt[0] <= t_hi_track:
            to = nxt[0]
            i1 = tr.idx_at(to)
            d = pelvis_endpoint(tr, i1) - pelvis_endpoint(tr, i_hit)
            if np.all(np.isfinite(d)):
                zone = classify_recovery(d, fwd, racket, hit_depth)
                if zone is not None:
                    rows.append(_recovery_row(tr, meta, player, zone, i_hit, i1, th, to, d, lead_foot, base_tier, vq_note, thr_note))
    rows.sort(key=lambda r: (r["timestamp"], r["phase"]))
    return rows


def _steps_between(tr: FootworkTrack, t_a: float, t_b: float) -> List[Stance]:
    return [s for s in tr.all_stances() if s.is_step and t_a + 1e-6 < s.t_td <= t_b + 1e-6]


def _approach_row(tr, meta, player, zone, i0, i_hit, t_start, th, d, fwd, racket, lead_foot, base_tier, vq_note, thr_note) -> Dict[str, Any]:
    fps = tr.fps
    row = _blank_row(meta, player, zone, "approach", t_start, fps)
    D = float(np.linalg.norm(d))
    # a foot that was already in the air at the start (landing from the split) takes no step of this movement
    steps = []
    for s in _steps_between(tr, t_start, th + APPROACH_TD_TOL_S):
        before = [q for q in tr.stances[s.foot] if q.i1 < s.i0]
        if not before or before[-1].t_lo >= t_start - 1e-6:
            steps.append(s)
    start_land: Dict[str, np.ndarray] = {}
    for foot in ("L", "R"):
        s0 = _stance_at(tr.stances[foot], i0)
        if s0 is None:
            prev = [s for s in tr.stances[foot] if s.t_lo <= t_start + 1e-6]
            s0 = prev[-1] if prev else None
        if s0 is not None:
            start_land[foot] = s0.land
    prev_lo = {}
    for foot in ("L", "R"):
        lo = _last_lo_before(tr.stances[foot], steps[0].t_td if steps else th)
        if lo is not None and lo >= t_start - 1e-6:
            prev_lo[foot] = lo
    i_end = max(i_hit, tr.idx_at(steps[-1].t_td)) if steps else i_hit
    row["dist_m"] = _r(D)
    row["time_avail_s"] = _r(th - t_start)
    problem = tr.feet_problem(i0, i_end)
    row["step_count"] = len(steps) if not problem else ""
    row["stride_mean_m"] = _r(_stride_mean(steps, start_land)) if not problem else ""
    row["plant_reach_max_m"] = _r(_plant_reach(tr, i0, i_end))
    ov, clipped = overlap_stats(steps, prev_lo)
    row["overlap_ratio"] = _r(ov) if not problem else ""
    g = d / max(D, 1e-9)
    notes = [base_tier, vq_note, thr_note] + ([f"{problem}: steps, stride and overlap left blank"] if problem else [])
    if zone.endswith("_NET"):
        lead_steps = [s for s in steps if s.foot == lead_foot and s.td_seen]
        if lead_steps and not problem:
            s = lead_steps[-1]
            i_td = tr.idx_at(s.t_td)
            row["lunge_lead_m"] = _r(float((s.land - tr.pelvis.pos[i_td]) @ g))
    if zone.endswith("_SIDE") and steps and not problem:
        s = steps[-1]
        row["side_step_m"] = _r(abs(float((s.land - tr.pelvis.pos[i_end]) @ racket)))
    vmax, acc, dec = pelvis_kinematics(tr, i0, i_end)
    row["vmax_mps"] = _r(vmax)
    row["accel_mps2"] = _r(acc, 2)
    row["decel_mps2"] = _r(dec, 2)
    row["conf"] = round(_seg_conf(tr, i0, i_end), 3)
    if clipped:
        notes.append(f"overlap: {clipped} negative pair(s) clipped to 0")
    row["notes"] = "; ".join(notes)
    return row


def _recovery_row(tr, meta, player, zone, i_hit, i1, th, to, d, lead_foot, base_tier, vq_note, thr_note) -> Dict[str, Any]:
    fps = tr.fps
    row = _blank_row(meta, player, zone, "recovery", th, fps)
    D = float(np.linalg.norm(d))
    problem = tr.feet_problem(i_hit, i1)
    notes = [base_tier, vq_note, thr_note] + ([f"{problem}: steps, stride and overlap left blank"] if problem else [])
    steps = _steps_between(tr, th + APPROACH_TD_TOL_S, to)
    if zone == "RECOVER_FROM_NET" and not problem:
        # lead = the foot further toward the net at the hit (normally the racket foot)
        fwd, _ = player_frame(tr.side)
        lead = lead_foot
        sl = _stance_at(tr.stances["L"], i_hit)
        sr = _stance_at(tr.stances["R"], i_hit)
        if sl is not None and sr is not None:
            lead = "L" if float(sl.land @ fwd) > float(sr.land @ fwd) else "R"
        mode, why = rear_foot_mode(tr, i_hit, lead)
        row["rear_foot_mode"] = mode or ""
        notes.append(f"rear-foot: {why}")
        if mode == "hop":   # its landing is a step even on the same spot
            rear = "L" if lead == "R" else "R"
            hop = next((s for s in tr.stances[rear] if s.i0 > i_hit and s.t_td > th + APPROACH_TD_TOL_S), None)
            if hop is not None and hop.t_td <= to and not hop.is_step:
                steps = sorted([*steps, hop], key=lambda s: s.t_td)
    start_land: Dict[str, np.ndarray] = {}
    prev_lo: Dict[str, float] = {}
    for foot in ("L", "R"):
        s0 = _stance_at(tr.stances[foot], i_hit)
        if s0 is not None:
            start_land[foot] = s0.land
        lo = _last_lo_before(tr.stances[foot], steps[0].t_td if steps else to)
        if lo is not None and lo >= th - 0.15:
            prev_lo[foot] = lo
    row["dist_m"] = _r(D)
    row["time_avail_s"] = _r(to - th)
    row["step_count"] = len(steps) if not problem else ""
    row["stride_mean_m"] = _r(_stride_mean(steps, start_land)) if not problem else ""
    row["plant_reach_max_m"] = _r(_plant_reach(tr, i_hit, i1))
    ov, clipped = overlap_stats(steps, prev_lo)
    row["overlap_ratio"] = _r(ov) if not problem else ""
    vmax, acc, dec = pelvis_kinematics(tr, i_hit, i1)
    row["vmax_mps"] = _r(vmax)
    row["accel_mps2"] = _r(acc, 2)
    row["decel_mps2"] = _r(dec, 2)
    row["conf"] = round(_seg_conf(tr, i_hit, i1), 3)
    if clipped:
        notes.append(f"overlap: {clipped} negative pair(s) clipped to 0")
    row["notes"] = "; ".join(notes)
    return row


def segment_footwork_from_tracks(near_track: Sequence[Any], far_track: Sequence[Any], hits: Sequence[Any], meta: Any) -> List[Dict[str, Any]]:
    rows = segment_footwork(near_track, hits, meta, "near") + segment_footwork(far_track, hits, meta, "far")
    return rows


# ---------------------------------------------------------------------------
# Per-event list for the video-match track file (extract_timing.py --dump-track)
# ---------------------------------------------------------------------------

def track_events(track: Sequence[Any], hits: Sequence[Any], meta: Any, side: str, *, player_id: Optional[str] = None,
                 hand: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    Timed events of one player's footwork in the TrackEvent shape of src/debug/videomatch/types.ts:
      step_land / step_off  every step found by detect_stances (touchdown / lift-off edge, with the
                            stance's landing point x, z); a stance that starts at the first track frame or right
                            after frames without a foot position has no step_land, one that ends that way no
                            step_off (not observed); neither has a contact in the same place as the last one
      split_land            detect_split around each opponent hit (t = later foot touchdown, x/z = midpoint
                            of the two landing points)
      lunge_land            for each own hit in the front court whose approach classifies as *_NET (same
                            start / zone rules as segment_footwork), the last racket-foot touchdown up to
                            APPROACH_TD_TOL_S after the hit
    Times are seconds (track time = frame_idx / fps), sorted. Nothing here changes the CSV rows.
    """
    fps = float(meta.fps)
    tr = build_track(track, fps, side)
    if tr is None:
        return []
    pid = player_id or side
    if hand is None:
        hand = getattr(meta, "near_hand" if side == "near" else "far_hand", "R") or "R"
    fwd, racket = player_frame(side, hand)
    lead_foot = "R" if str(hand).upper() != "L" else "L"
    out: List[Dict[str, Any]] = []

    def ev(t: float, typ: str, foot: Optional[str] = None, xz: Optional[np.ndarray] = None) -> None:
        e: Dict[str, Any] = {"t": round(float(t), 4), "player": pid, "type": typ}
        if foot is not None:
            e["foot"] = foot
        if xz is not None and np.all(np.isfinite(xz)):
            e["x"] = round(float(xz[0]), 3)
            e["z"] = round(float(xz[1]), 3)
        out.append(e)

    for foot in ("L", "R"):
        st = tr.stances[foot]
        for s, nxt in zip(st, [*st[1:], None]):
            if s.td_seen and s.is_step:
                ev(s.t_td, "step_land", foot, s.land)
            if s.lo_seen and (nxt is None or nxt.is_step):
                ev(s.t_lo, "step_off", foot, s.land)

    other = "far" if side == "near" else "near"
    own = sorted(h.time_s for h in hits if h.hitter == side)
    opp = sorted(h.time_s for h in hits if h.hitter == other)
    t_lo_track, t_hi_track = float(tr.t[0]), float(tr.t[-1])
    splits: Dict[float, SplitInfo] = {}
    for to in opp:
        if not (t_lo_track + 0.35 <= to <= t_hi_track - 0.4):
            continue
        sp = detect_split(tr, to, near_player=(side == "near"))
        if sp is None:
            continue
        splits[to] = sp
        sl = _stance_at(tr.stances["L"], sp.i_land) or next((s for s in tr.stances["L"] if s.i0 >= sp.i_land - 3), None)
        sr = _stance_at(tr.stances["R"], sp.i_land) or next((s for s in tr.stances["R"] if s.i0 >= sp.i_land - 3), None)
        mid = 0.5 * (sl.land + sr.land) if sl is not None and sr is not None else tr.pelvis.pos[sp.i_land]
        ev(sp.t_land, "split_land", None, mid)

    leaving = tr.departures()
    for th in own:
        if not (t_lo_track <= th <= t_hi_track):
            continue
        i_hit = tr.idx_at(th)
        if not np.all(np.isfinite(tr.pelvis.pos[i_hit])):
            continue
        hit_depth = abs(float(tr.pelvis.pos[i_hit][1]))
        prev = [to for to in opp if to < th and th - to <= 2.5]
        if not prev or hit_depth >= FRONT_COURT_Z:
            continue
        to = prev[-1]
        t_from = splits[to].t_land if to in splits else to - 0.05
        los = [s.t_lo for s in leaving if t_from - 1e-6 <= s.t_lo < th - 0.05]
        if not los:
            continue
        t_start = min(los)
        i0 = tr.idx_at(t_start)
        d = pelvis_endpoint(tr, i_hit) - pelvis_endpoint(tr, i0)
        if not np.all(np.isfinite(d)):
            continue
        zone = classify_approach(d, fwd, racket, True)
        if zone is None or not zone.endswith("_NET"):
            continue
        lead_steps = [s for s in _steps_between(tr, t_start, th + APPROACH_TD_TOL_S) if s.foot == lead_foot and s.td_seen]
        if lead_steps:
            s = lead_steps[-1]
            ev(s.t_td, "lunge_land", s.foot, s.land)

    out.sort(key=lambda e: (e["t"], e["type"]))
    return out
