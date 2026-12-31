#!/usr/bin/env python3
"""
Court-plane homography for the footwork extractor (numpy only; cv2 optional).

Court model (BWF, metres) in the extractor's convention (see extract_timing.py):
  x across the court (doubles sidelines at x = +-3.05, singles at +-2.59), x > 0 is image-right
    for the broadcast_rear camera behind the near baseline
  z along the court, z = 0 at the net, near court z > 0 (baseline z = +6.70), far court z < 0
  short service lines at |z| = 1.98, doubles long service lines at |z| = 6.70 - 0.76 = 5.94,
  centre line x = 0 from the short service line to the baseline.

Point names accepted in `court_px` (full-frame pixels):
  {near|far}_{baseline|long_service|short_service}_{left|right}_{doubles|singles}
  {near|far}_{baseline|long_service|short_service}_centre      (centre-line T junctions)
  net_{left|right}_{doubles|singles}                            (net posts' floor points)
  aliases: near_left / near_right / far_left / far_right = baseline x doubles sideline corners

`court_px` may be a dict {name: [u, v]}, a list of {"name": .., "px": [u, v]} / {"name": .., "u": .., "v": ..} or
{"court": [x, z], "px": [u, v]}, or a list of [name, u, v]. A JSON string or a path to a JSON file
holding any of these (or {"court_px": ...}, e.g. a ?videomatch calibration or track file) is accepted by
`parse_court_px`; "net_post_*_top" points (3D, off the floor) are skipped for the ground homography.

No generative AI / LLM APIs are called anywhere in this module.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

try:
    import cv2  # optional: only for the best-effort automatic line detector
except ImportError:  # pragma: no cover - cv2 is not installed in CI's numpy-only runs
    cv2 = None  # type: ignore

COURT_LENGTH = 13.40
HALF_LENGTH = COURT_LENGTH / 2.0
DOUBLES_HALF_WIDTH = 6.10 / 2.0
SINGLES_HALF_WIDTH = 2.59
SHORT_SERVICE = 1.98
DOUBLES_LONG_SERVICE = HALF_LENGTH - 0.76


def _build_court_points() -> Dict[str, Tuple[float, float]]:
    pts: Dict[str, Tuple[float, float]] = {}
    lines = {"baseline": HALF_LENGTH, "long_service": DOUBLES_LONG_SERVICE, "short_service": SHORT_SERVICE}
    for half, sgn in (("near", 1.0), ("far", -1.0)):
        for lname, dz in lines.items():
            z = sgn * dz
            for side, sx in (("left", -1.0), ("right", 1.0)):
                pts[f"{half}_{lname}_{side}_doubles"] = (sx * DOUBLES_HALF_WIDTH, z)
                pts[f"{half}_{lname}_{side}_singles"] = (sx * SINGLES_HALF_WIDTH, z)
            pts[f"{half}_{lname}_centre"] = (0.0, z)
        pts[f"{half}_left"] = (-DOUBLES_HALF_WIDTH, sgn * HALF_LENGTH)
        pts[f"{half}_right"] = (DOUBLES_HALF_WIDTH, sgn * HALF_LENGTH)
    for side, sx in (("left", -1.0), ("right", 1.0)):
        pts[f"net_{side}_doubles"] = (sx * DOUBLES_HALF_WIDTH, 0.0)
        pts[f"net_{side}_singles"] = (sx * SINGLES_HALF_WIDTH, 0.0)
    return pts


COURT_POINTS: Dict[str, Tuple[float, float]] = _build_court_points()


# ---------------------------------------------------------------------------
# DLT with Hartley normalisation
# ---------------------------------------------------------------------------

def _normalisation(pts: np.ndarray) -> np.ndarray:
    c = pts.mean(axis=0)
    d = np.sqrt(((pts - c) ** 2).sum(axis=1)).mean()
    s = math.sqrt(2.0) / max(d, 1e-12)
    return np.array([[s, 0.0, -s * c[0]], [0.0, s, -s * c[1]], [0.0, 0.0, 1.0]])


def _apply(H: np.ndarray, pts: np.ndarray) -> np.ndarray:
    pts = np.asarray(pts, dtype=float).reshape(-1, 2)
    hom = np.hstack([pts, np.ones((pts.shape[0], 1))]) @ H.T
    w = hom[:, 2:3]
    w = np.where(np.abs(w) < 1e-12, np.nan, w)
    return hom[:, :2] / w


def _collinear_triplet(pts: np.ndarray, tol: float = 1e-3) -> bool:
    """True if any 3 of the (normalised) points are (nearly) collinear; used for the minimal 4-point case."""
    n = pts.shape[0]
    for i in range(n):
        for j in range(i + 1, n):
            for k in range(j + 1, n):
                a, b, c = pts[i], pts[j], pts[k]
                area = abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
                if area < tol:
                    return True
    return False


def fit_homography(image_pts: Sequence[Sequence[float]], court_pts: Sequence[Sequence[float]]) -> np.ndarray:
    """
    DLT estimate of H (3x3, image -> court) from >= 4 point pairs, with Hartley normalisation of both
    point sets. Raises ValueError for fewer than 4 pairs, non-finite input or degenerate configurations
    (collinear / coincident points, rank-deficient system, singular H).
    """
    img = np.asarray(image_pts, dtype=float).reshape(-1, 2)
    crt = np.asarray(court_pts, dtype=float).reshape(-1, 2)
    if img.shape[0] != crt.shape[0]:
        raise ValueError("image and court point counts differ")
    if img.shape[0] < 4:
        raise ValueError("need at least 4 point pairs for a homography")
    if not (np.all(np.isfinite(img)) and np.all(np.isfinite(crt))):
        raise ValueError("non-finite point coordinates")
    Ti = _normalisation(img)
    Tc = _normalisation(crt)
    ni = _apply(Ti, img)
    nc = _apply(Tc, crt)
    if img.shape[0] == 4 and (_collinear_triplet(ni) or _collinear_triplet(nc)):
        raise ValueError("degenerate point configuration (3 collinear points in a 4-point set)")
    rows = []
    for (u, v), (x, z) in zip(ni, nc):
        rows.append([-u, -v, -1.0, 0.0, 0.0, 0.0, x * u, x * v, x])
        rows.append([0.0, 0.0, 0.0, -u, -v, -1.0, z * u, z * v, z])
    A = np.asarray(rows)
    _, s, vt = np.linalg.svd(A)
    # A unique solution needs rank 8: the second-smallest singular value must be clearly non-zero
    if s.shape[0] < 9:
        s = np.concatenate([s, np.zeros(9 - s.shape[0])])
    if s[-2] < 1e-9 * s[0]:
        raise ValueError("degenerate point configuration (rank-deficient DLT system)")
    Hn = vt[-1].reshape(3, 3)
    H = np.linalg.inv(Tc) @ Hn @ Ti
    if abs(np.linalg.det(H)) < 1e-15 or abs(H[2, 2]) < 1e-15 and np.allclose(H[2], 0):
        raise ValueError("singular homography")
    H = H / (H[2, 2] if abs(H[2, 2]) > 1e-12 else np.linalg.norm(H))
    # every input point must map in front of the camera (same sign of w)
    w = np.hstack([img, np.ones((img.shape[0], 1))]) @ H[2]
    if not (np.all(w > 0) or np.all(w < 0)):
        raise ValueError("points straddle the horizon line; inconsistent correspondences")
    return H


def reprojection_rms(H: np.ndarray, image_pts: Sequence[Sequence[float]], court_pts: Sequence[Sequence[float]]) -> float:
    """RMS of image->court residuals in metres on the court plane."""
    pred = _apply(H, np.asarray(image_pts, dtype=float))
    crt = np.asarray(court_pts, dtype=float).reshape(-1, 2)
    err = np.sqrt(((pred - crt) ** 2).sum(axis=1))
    if not np.all(np.isfinite(err)):
        return float("inf")
    return float(np.sqrt(np.mean(err ** 2)))


def quality_from_rms(rms_m: float, n_points: int = 5, *, scale_m: float = 0.06) -> float:
    """
    0..1 quality factor from the reprojection RMS (metres). 1 / (1 + (rms / 6 cm)^2): 1 cm -> 0.97,
    3 cm -> 0.80, 6 cm -> 0.5, 15 cm -> 0.14. A minimal 4-point fit has RMS 0 by construction, so it is
    capped at 0.85 (no redundancy to detect a mis-clicked corner).
    """
    if not math.isfinite(rms_m) or rms_m < 0:
        return 0.0
    q = 1.0 / (1.0 + (rms_m / scale_m) ** 2)
    if n_points <= 4:
        q = min(q, 0.85)
    return float(max(0.0, min(1.0, q)))


@dataclass
class CourtHomography:
    H: np.ndarray  # image (full-frame px) -> court (x, z) metres
    rms_m: float
    n_points: int
    source: str = "court_px"  # court_px | auto_lines

    @property
    def quality(self) -> float:
        return quality_from_rms(self.rms_m, self.n_points)

    @property
    def H_inv(self) -> np.ndarray:
        return np.linalg.inv(self.H)

    def image_to_court(self, px: float, py: float) -> Tuple[float, float]:
        out = _apply(self.H, np.array([[px, py]]))[0]
        return float(out[0]), float(out[1])

    def court_to_image(self, x: float, z: float) -> Tuple[float, float]:
        out = _apply(self.H_inv, np.array([[x, z]]))[0]
        return float(out[0]), float(out[1])


def image_to_court(H: np.ndarray, px: float, py: float) -> Tuple[float, float]:
    out = _apply(H, np.array([[px, py]]))[0]
    return float(out[0]), float(out[1])


def homography_from_pairs(image_pts: Sequence[Sequence[float]], court_pts: Sequence[Sequence[float]], source: str = "court_px") -> CourtHomography:
    H = fit_homography(image_pts, court_pts)
    return CourtHomography(H=H, rms_m=reprojection_rms(H, image_pts, court_pts), n_points=len(image_pts), source=source)


# ---------------------------------------------------------------------------
# court_px parsing
# ---------------------------------------------------------------------------

def _pair_from_item(item: Any) -> Tuple[Tuple[float, float], Tuple[float, float]]:
    if isinstance(item, dict):
        px = item.get("px") or item.get("pixel") or item.get("image")
        if px is None and "u" in item and "v" in item:
            px = [item["u"], item["v"]]
        if "court" in item:
            cxz = item["court"]
        else:
            name = str(item.get("name", "")).strip()
            if name not in COURT_POINTS:
                raise ValueError(f"unknown court point name '{name}'")
            cxz = COURT_POINTS[name]
        return (float(px[0]), float(px[1])), (float(cxz[0]), float(cxz[1]))
    if isinstance(item, (list, tuple)) and len(item) == 3:
        name = str(item[0]).strip()
        if name not in COURT_POINTS:
            raise ValueError(f"unknown court point name '{name}'")
        return (float(item[1]), float(item[2])), COURT_POINTS[name]
    raise ValueError(f"cannot parse court point entry {item!r}")


def court_pairs(court_px: Any) -> Tuple[List[Tuple[float, float]], List[Tuple[float, float]]]:
    """Normalise any accepted court_px form into (image_pts, court_pts)."""
    if isinstance(court_px, dict) and "court_px" in court_px:
        court_px = court_px["court_px"]
    items: List[Any]
    if isinstance(court_px, dict):
        items = [{"name": k, "px": v} for k, v in court_px.items()]
    elif isinstance(court_px, (list, tuple)):
        items = list(court_px)
    else:
        raise ValueError("court_px must be a dict or a list")
    img: List[Tuple[float, float]] = []
    crt: List[Tuple[float, float]] = []
    for it in items:
        name = it.get("name") if isinstance(it, dict) else (it[0] if isinstance(it, (list, tuple)) and len(it) == 3 else None)
        if isinstance(name, str) and name.strip().startswith("net_post_"):
            continue  # 3D net-post tops (y = 1.55 m) from a ?videomatch calibration file: not on the floor plane
        p, c = _pair_from_item(it)
        img.append(p)
        crt.append(c)
    return img, crt


def parse_court_px(arg: Any) -> Any:
    """Accept a parsed object, a JSON string, or a path to a JSON file."""
    if arg is None or arg == "":
        return None
    if isinstance(arg, (dict, list)):
        return arg
    s = str(arg).strip()
    if s.startswith("{") or s.startswith("["):
        return json.loads(s)
    p = Path(s)
    if p.exists():
        return json.loads(p.read_text(encoding="utf-8"))
    raise ValueError(f"--court-px is neither JSON nor an existing file: {s[:60]}")


def homography_from_court_px(court_px: Any) -> Optional[CourtHomography]:
    if court_px is None:
        return None
    img, crt = court_pairs(parse_court_px(court_px))
    return homography_from_pairs(img, crt, source="court_px")


# ---------------------------------------------------------------------------
# Optional best-effort automatic line detector (cv2 only)
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Automatic court fit from all painted lines
# ---------------------------------------------------------------------------

def court_lines() -> List[Tuple[Tuple[float, float], Tuple[float, float]]]:
    """The 12 painted segments, as court (x, z) end points."""
    D, S_, B, L, V = DOUBLES_HALF_WIDTH, SINGLES_HALF_WIDTH, HALF_LENGTH, DOUBLES_LONG_SERVICE, SHORT_SERVICE
    out = [((-D, sg * z), (D, sg * z)) for sg in (1.0, -1.0) for z in (B, L, V)]
    out += [((x, B), (x, -B)) for x in (-D, -S_, S_, D)]
    out += [((0.0, B), (0.0, V)), ((0.0, -V), (0.0, -B))]
    return out


@dataclass
class CourtFit:
    hom: CourtHomography
    rms_px: float              # line-centre residual of the samples used
    support: float             # share of the line samples with a white line where the model says (0-1)
    lines_ok: int              # painted segments (of 12) with at least 40 % support


def _line_samples(n: int) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    pts, tangents, ids = [], [], []
    for k, (a, b) in enumerate(court_lines()):
        a_, b_ = np.asarray(a), np.asarray(b)
        for t in np.linspace(0.02, 0.98, n):
            pts.append(a_ + (b_ - a_) * t)
            tangents.append((b_ - a_) / np.linalg.norm(b_ - a_) * 0.05)
            ids.append(k)
    return np.asarray(pts), np.asarray(tangents), np.asarray(ids)


def _quad_to_court_to_image(quad: np.ndarray) -> np.ndarray:
    """Exact court -> image homography from the 4 image corners (far L, far R, near L, near R)."""
    # double precision (cv2.getPerspectiveTransform is not): the optimiser differentiates through this
    D, B = DOUBLES_HALF_WIDTH, HALF_LENGTH
    A, y = np.zeros((8, 8)), np.zeros(8)
    for i, ((x, z), (u, v)) in enumerate(zip(((-D, -B), (D, -B), (-D, B), (D, B)), np.asarray(quad, dtype=float))):
        A[2 * i] = (x, z, 1, 0, 0, 0, -u * x, -u * z)
        A[2 * i + 1] = (0, 0, 0, x, z, 1, -v * x, -v * z)
        y[2 * i : 2 * i + 2] = u, v
    return np.append(np.linalg.solve(A, y), 1.0).reshape(3, 3)


def fit_court_homography(background_bgr: Any, *, max_rms_px: float = 1.2, min_support: float = 0.6) -> Optional[CourtFit]:
    """
    Court fit from all 12 painted lines of a clean broadcast_rear picture (a median over the shot).

    Four outer lines alone are not enough: the long service line passes for the baseline and a singles for a
    doubles sideline. Every combination of candidate lines is scored on all 12 lines, the best ones are pulled
    onto the lines (distance to the nearest line pixel, coarse to fine), and the winner is refined to sub-pixel
    line centres. None unless the lines are really there: `min_support` of the samples, 9 of 12 segments,
    rms <= max_rms_px. Requires cv2 and scipy.
    """
    if cv2 is None or background_bgr is None:
        return None
    from scipy.optimize import least_squares  # in requirements.txt; only this function needs it

    img = background_bgr
    h, w = img.shape[:2]
    k = max(7, int(round(w / 97)) | 1)
    low = img.min(axis=2)
    ridge = cv2.morphologyEx(low, cv2.MORPH_TOPHAT, np.ones((k, k), np.uint8)).astype(np.float32)
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    green = cv2.inRange(hsv, (35, 30, 30), (105, 255, 240))
    green = cv2.morphologyEx(green, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    # line pixel = narrow, brighter than its surroundings, with mat on both sides of it
    mat = cv2.boxFilter((green > 0).astype(np.float32), -1, (2 * k + 1, 2 * k + 1))
    line = ((ridge > 22) & (mat > 0.35)).astype(np.uint8)
    n_lab, lab, st, _ = cv2.connectedComponentsWithStats(line, connectivity=8)
    for i in range(1, n_lab):  # letters and specks
        if max(st[i, 2], st[i, 3]) < 0.03 * w:
            line[lab == i] = 0
    if np.count_nonzero(line) < 0.002 * w * h:
        return None
    dist = cv2.distanceTransform(1 - line, cv2.DIST_L2, 5)

    segs = cv2.HoughLinesP(line * 255, 1, np.pi / 720, threshold=60, minLineLength=int(0.12 * w), maxLineGap=int(0.03 * w))
    if segs is None:
        return None
    flat: List[Tuple[float, float, float]] = []   # (row at the picture centre, slope, length)
    steep: List[Tuple[float, float, float]] = []  # (column at mid height, dx/dy, length)
    for x1, y1, x2, y2 in segs.reshape(-1, 4).astype(float):
        ln = math.hypot(x2 - x1, y2 - y1)
        if abs(y2 - y1) < 0.12 * abs(x2 - x1):
            m = (y2 - y1) / (x2 - x1)
            flat.append((y1 + (w / 2 - x1) * m, m, ln))
        elif abs(y2 - y1) > 0.7 * abs(x2 - x1):
            m = (x2 - x1) / (y2 - y1)
            steep.append((x1 + (0.6 * h - y1) * m, m, ln))

    def distinct(c: List[Tuple[float, float, float]], gap: float) -> List[Tuple[float, float, float]]:
        keep: List[Tuple[float, float, float]] = []
        for q in sorted(c, key=lambda q: -q[2]):
            if all(abs(q[0] - o[0]) > gap for o in keep):
                keep.append(q)
        return sorted(keep[:14])

    flat, steep = distinct(flat, 0.008 * h), distinct(steep, 0.008 * w)
    if len(flat) < 2 or len(steep) < 2:
        return None
    P, T, ids = _line_samples(24)
    Ph = np.hstack([P, np.ones((len(P), 1))])

    def project(quad: np.ndarray, pts_h: np.ndarray = Ph) -> np.ndarray:
        q = pts_h @ _quad_to_court_to_image(quad).T
        return q[:, :2] / q[:, 2:3]

    def distances(quad: np.ndarray, cap: float) -> np.ndarray:
        uv = project(quad)
        x, y = uv[:, 0], uv[:, 1]
        inside = (x >= 0) & (y >= 0) & (x < w - 1) & (y < h - 1)
        x0, y0 = np.clip(x, 0, w - 1.001), np.clip(y, 0, h - 1.001)
        i, j = x0.astype(int), y0.astype(int)
        fx, fy = x0 - i, y0 - j
        d = (dist[j, i] * (1 - fx) + dist[j, i + 1] * fx) * (1 - fy) + (dist[j + 1, i] * (1 - fx) + dist[j + 1, i + 1] * fx) * fy
        return np.where(inside, np.minimum(d, cap), cap)

    def cross(f: Tuple[float, float, float], s: Tuple[float, float, float]) -> Tuple[float, float]:
        # y = r + m (x - w/2), x = c + n (y - 0.6 h)
        r, m, _ = f
        c, n, _ = s
        y = (r + m * (c - 0.6 * h * n - w / 2)) / (1 - m * n)
        return c + n * (y - 0.6 * h), y

    cands = []
    for a in range(len(flat)):
        for b in range(a + 1, len(flat)):
            if flat[b][0] - flat[a][0] < 0.2 * h:
                continue
            for c in range(len(steep)):
                for d_ in range(c + 1, len(steep)):
                    if steep[d_][0] - steep[c][0] < 0.25 * w or steep[c][1] - steep[d_][1] > -0.02:
                        continue
                    quad = np.array([cross(flat[a], steep[c]), cross(flat[a], steep[d_]), cross(flat[b], steep[c]), cross(flat[b], steep[d_])])
                    far_w, near_w = quad[1, 0] - quad[0, 0], quad[3, 0] - quad[2, 0]
                    if far_w < 0.1 * w or near_w < 1.05 * far_w or near_w > 1.6 * w:
                        continue
                    cands.append((float(distances(quad, 12.0).mean()), quad))
    if not cands:
        return None
    cands.sort(key=lambda q: q[0])
    best = None
    for _, quad in cands[:12]:
        x = quad.ravel()
        for cap in (15.0, 6.0, 3.0):
            x = least_squares(lambda v: distances(v.reshape(4, 2), cap), x, method="trf", x_scale=1.0, diff_step=1e-4, max_nfev=40).x
        sc = float(distances(x.reshape(4, 2), 4.0).mean())
        if best is None or sc < best[0]:
            best = (sc, x.reshape(4, 2))
        if sc < 0.35:
            break
    assert best is not None
    quad = best[1]

    # Sub-pixel: centre of the bright ridge across each line, then a robust fit
    P, T, ids = _line_samples(60)
    Ph = np.hstack([P, np.ones((len(P), 1))])
    lowf = cv2.GaussianBlur(low, (3, 3), 0).astype(np.float32)
    offs = np.arange(-3.5, 3.51, 0.25)
    res = np.full(len(P), np.nan)
    for _ in range(4):
        uv = project(quad, Ph)
        uv2 = project(quad, np.hstack([P + T, np.ones((len(P), 1))]))
        t = uv2 - uv
        t /= np.maximum(1e-9, np.linalg.norm(t, axis=1, keepdims=True))
        nrm = np.stack([-t[:, 1], t[:, 0]], axis=1)
        gx = (uv[:, None, 0] + offs * nrm[:, None, 0]).astype(np.float32)
        gy = (uv[:, None, 1] + offs * nrm[:, None, 1]).astype(np.float32)
        prof = cv2.remap(lowf, gx, gy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        base = np.percentile(prof, 25, axis=1, keepdims=True)
        peak = prof.max(axis=1, keepdims=True)
        wgt = np.maximum(0.0, prof - base - 0.4 * (peak - base))
        cen = (wgt * offs).sum(1) / np.maximum(1e-6, wgt.sum(1))
        good = ((peak - base)[:, 0] > 18) & (np.abs(cen) < 2.8) & (uv[:, 0] > 2) & (uv[:, 1] > 2) & (uv[:, 0] < w - 3) & (uv[:, 1] < h - 3)
        if good.sum() < 100:
            return None
        target = uv + cen[:, None] * nrm

        def resid(v: np.ndarray) -> np.ndarray:
            return ((project(v.reshape(4, 2), Ph[good]) - target[good]) * nrm[good]).sum(1)

        quad = least_squares(resid, quad.ravel(), loss="soft_l1", f_scale=0.4, x_scale=1.0).x.reshape(4, 2)
        res = np.full(len(P), np.nan)
        res[good] = resid(quad.ravel())
    ok = np.abs(np.nan_to_num(res, nan=9.0)) < 1.5
    support = float(ok.mean())
    lines_ok = int(sum(ok[ids == i].mean() >= 0.4 for i in range(ids.max() + 1)))
    rms_px = float(np.sqrt(np.mean(res[ok] ** 2))) if ok.any() else float("inf")
    if support < min_support or lines_ok < 9 or rms_px > max_rms_px:
        return None
    # array index -> image coordinates (centre of the first pixel = 0.5), as pose landmarks and the game use them
    H = np.linalg.inv(np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 0.5], [0.0, 0.0, 1.0]]) @ _quad_to_court_to_image(quad))
    H /= H[2, 2]
    hom = CourtHomography(H=H, rms_m=0.0, n_points=int(ok.sum()), source="auto_lines")
    # residual in metres on the floor, at the image offset of each sample
    uv = project(quad, Ph) + 0.5
    off_m = [math.dist(hom.image_to_court(*(p + r * n)), hom.image_to_court(*p)) for p, r, n, g in zip(uv, res, nrm, ok) if g]
    hom.rms_m = float(np.sqrt(np.mean(np.square(off_m))))
    return CourtFit(hom, rms_px, support, lines_ok)


@dataclass
class RearCamera:
    """Pinhole camera of a court homography: square pixels, optical axis at the picture centre."""
    P: np.ndarray              # 3 x 4, (x, y up, z, 1) -> (u, v, w)
    focal_px: float
    position: np.ndarray       # metres

    def project(self, x: float, y: float, z: float) -> Tuple[float, float]:
        q = self.P @ np.array([x, y, z, 1.0])
        return float(q[0] / q[2]), float(q[1] / q[2])

    def scaled(self, k: float) -> "RearCamera":
        """The same camera for a picture resized by k."""
        return RearCamera(np.diag([k, k, 1.0]) @ self.P, self.focal_px * k, self.position)

    def height_px(self, x: float, z: float, height_m: float = 1.75) -> float:
        return self.project(x, 0.0, z)[1] - self.project(x, height_m, z)[1]


def camera_from_homography(hom: CourtHomography, width: int, height: int) -> Optional[RearCamera]:
    """Focal length from the two orthogonality conditions of a floor homography; None when it is unusable."""
    G = np.linalg.inv(hom.H)  # court (x, z, 1) -> image
    C = np.array([[1.0, 0.0, -width / 2.0], [0.0, 1.0, -height / 2.0], [0.0, 0.0, 1.0]]) @ G
    a, b = C[:, 0], C[:, 1]
    # (a1 b1 + a2 b2) / f^2 + a3 b3 = 0   and   |a|^2 = |b|^2, least squares in 1 / f^2
    A = np.array([a[0] * b[0] + a[1] * b[1], a[0] ** 2 + a[1] ** 2 - b[0] ** 2 - b[1] ** 2])
    y = -np.array([a[2] * b[2], a[2] ** 2 - b[2] ** 2])
    q = float(A @ y) / float(A @ A)
    if not q > 0:
        return None
    f = 1.0 / math.sqrt(q)
    K = np.diag([f, f, 1.0])
    M = np.linalg.inv(K) @ C
    s = 2.0 / (np.linalg.norm(M[:, 0]) + np.linalg.norm(M[:, 1]))
    if (M[:, 2] * s)[2] < 0:  # court centre in front of the camera
        s = -s
    r1, r3, t = M[:, 0] * s, M[:, 1] * s, M[:, 2] * s
    r2 = np.cross(r3, r1)
    U, _, Vt = np.linalg.svd(np.stack([r1, r2, r3], axis=1))
    R = U @ Vt
    pos = -R.T @ t
    if pos[1] < 0:
        return None
    Kc = np.array([[f, 0.0, width / 2.0], [0.0, f, height / 2.0], [0.0, 0.0, 1.0]])
    return RearCamera(Kc @ np.hstack([R, t[:, None]]), f, pos)
