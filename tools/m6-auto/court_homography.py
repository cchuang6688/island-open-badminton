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

def _line_intersection(l1: Tuple[float, float, float, float], l2: Tuple[float, float, float, float]) -> Optional[Tuple[float, float]]:
    x1, y1, x2, y2 = l1
    x3, y3, x4, y4 = l2
    den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
    if abs(den) < 1e-9:
        return None
    a = x1 * y2 - y1 * x2
    b = x3 * y4 - y3 * x4
    return ((a * (x3 - x4) - (x1 - x2) * b) / den, (a * (y3 - y4) - (y1 - y2) * b) / den)


def detect_court_homography(frame_bgr: Any, *, min_support: float = 0.55) -> Optional[CourtHomography]:
    """
    Deterministic best-effort fit for a broadcast_rear frame: white-line mask -> Canny -> HoughLinesP,
    the outermost near-horizontal segments are taken as the far / near baselines and the outermost
    slanted ones as the doubles sidelines; their 4 intersections give H. The fit is then verified by
    projecting the short service lines and centre line back into the image and counting white pixels
    along them. Returns None (caller falls back to `court_px` or the approximation) whenever any step
    is not confident. Requires cv2; returns None without it.
    """
    if cv2 is None or frame_bgr is None:
        return None
    h, w = frame_bgr.shape[:2]
    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    # Restrict white-line search to the green/teal court mat region so stadium ad-boards
    # and scoreboards cannot hijack the outermost baseline/sideline picks.
    green = cv2.inRange(hsv, (35, 30, 30), (105, 255, 240))
    green = cv2.morphologyEx(green, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
    cnts, _ = cv2.findContours(green, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    court_mask = np.zeros((h, w), dtype=np.uint8)
    if cnts:
        biggest = max(cnts, key=cv2.contourArea)
        if cv2.contourArea(biggest) > 0.08 * h * w:
            hull = cv2.convexHull(biggest)
            cv2.drawContours(court_mask, [hull], -1, 255, thickness=-1)
            court_mask = cv2.dilate(court_mask, np.ones((17, 17), np.uint8))
    if np.count_nonzero(court_mask) == 0:
        court_mask[int(0.18 * h) : int(0.98 * h), int(0.05 * w) : int(0.95 * w)] = 255

    white = cv2.inRange(hsv, (0, 0, 160), (180, 75, 255))
    white = cv2.bitwise_and(white, court_mask)
    edges = cv2.Canny(white, 40, 130)
    segs = cv2.HoughLinesP(edges, 1, np.pi / 360, threshold=40, minLineLength=max(30, w // 18), maxLineGap=14)
    if segs is None or len(segs) < 4:
        return None
    horiz: List[Tuple[float, float, float, float]] = []
    slant: List[Tuple[float, float, float, float]] = []
    for s in segs.reshape(-1, 4):
        x1, y1, x2, y2 = map(float, s)
        ang = abs(math.degrees(math.atan2(y2 - y1, x2 - x1))) % 180.0
        ang = min(ang, 180.0 - ang)
        if ang < 7.0:
            horiz.append((x1, y1, x2, y2))
        elif 30.0 < ang < 85.0:
            slant.append((x1, y1, x2, y2))
    if len(horiz) < 2 or len(slant) < 2:
        return None

    # Cluster near-duplicate segments by y (horizontal) and x_at_mid (slanted)
    horiz.sort(key=lambda l: 0.5 * (l[1] + l[3]))
    horiz_u: List[Tuple[float, float, float, float]] = []
    for seg in horiz:
        ym = 0.5 * (seg[1] + seg[3])
        if not horiz_u or abs(ym - 0.5 * (horiz_u[-1][1] + horiz_u[-1][3])) > 0.015 * h:
            horiz_u.append(seg)
    if len(horiz_u) < 2:
        return None

    def x_at_mid(l: Tuple[float, float, float, float]) -> float:
        x1, y1, x2, y2 = l
        ym = 0.55 * h
        if abs(y2 - y1) < 1e-6:
            return 0.5 * (x1 + x2)
        return x1 + (ym - y1) * (x2 - x1) / (y2 - y1)

    slant.sort(key=x_at_mid)
    slant_u: List[Tuple[float, float, float, float]] = []
    for seg in slant:
        xm = x_at_mid(seg)
        if not slant_u or abs(xm - x_at_mid(slant_u[-1])) > 0.015 * w:
            slant_u.append(seg)
    if len(slant_u) < 2:
        return None

    check_lines = [
        (COURT_POINTS["near_short_service_left_doubles"], COURT_POINTS["near_short_service_right_doubles"]),
        (COURT_POINTS["far_short_service_left_doubles"], COURT_POINTS["far_short_service_right_doubles"]),
        (COURT_POINTS["near_short_service_centre"], COURT_POINTS["near_baseline_centre"]),
        (COURT_POINTS["far_short_service_centre"], COURT_POINTS["far_baseline_centre"]),
    ]
    dil = cv2.dilate(white, np.ones((7, 7), np.uint8))
    crt_pts = [COURT_POINTS["far_left"], COURT_POINTS["far_right"], COURT_POINTS["near_left"], COURT_POINTS["near_right"]]

    far_cands = horiz_u[:3]
    near_cands = horiz_u[-3:]
    left_cands = slant_u[:3]
    right_cands = slant_u[-3:]

    best_hom: Optional[CourtHomography] = None
    best_score = -1.0

    for far_base in far_cands:
        for near_base in near_cands:
            if 0.5 * (near_base[1] + near_base[3]) - 0.5 * (far_base[1] + far_base[3]) < 0.22 * h:
                continue
            for left in left_cands:
                for right in right_cands:
                    if x_at_mid(right) - x_at_mid(left) < 0.22 * w:
                        continue
                    corners = [
                        _line_intersection(far_base, left),
                        _line_intersection(far_base, right),
                        _line_intersection(near_base, left),
                        _line_intersection(near_base, right),
                    ]
                    if any(c is None for c in corners):
                        continue
                    img_pts = [c for c in corners if c is not None]
                    if not all(-0.15 * w <= u <= 1.15 * w and -0.1 * h <= v <= 1.15 * h for u, v in img_pts):
                        continue
                    # Perspective sanity: near baseline must be wider than far baseline
                    far_w = img_pts[1][0] - img_pts[0][0]
                    near_w = img_pts[3][0] - img_pts[2][0]
                    if far_w <= 0.1 * w or near_w <= far_w * 1.08:
                        continue
                    try:
                        hom = homography_from_pairs(img_pts, crt_pts, source="auto_lines")
                    except ValueError:
                        continue
                    hits = 0
                    total = 0
                    for (ax, az), (bx, bz) in check_lines:
                        for t in np.linspace(0.05, 0.95, 36):
                            u, v = hom.court_to_image(ax + (bx - ax) * t, az + (bz - az) * t)
                            if 0 <= int(v) < h and 0 <= int(u) < w:
                                total += 1
                                hits += 1 if dil[int(v), int(u)] > 0 else 0
                    if total >= 40:
                        score = hits / total
                        if score > best_score:
                            best_score = score
                            best_hom = hom

    if best_hom is None or best_score < min_support:
        return None
    best_hom.rms_m = 0.06 * math.sqrt(max(0.0, 1.0 / max(1e-3, best_score) - 1.0))
    return best_hom
