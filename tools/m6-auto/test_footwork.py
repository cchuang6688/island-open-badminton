#!/usr/bin/env python3
"""
Footwork-kinematics unit tests (numpy only): court homography, Savitzky-Golay, synthetic footwork
tracks at 50 and 30 fps with seeded pixel-level noise, QC and an end-to-end CSV write.

All tracks here are SYNTHETIC (built from known foot / pelvis trajectories). Nothing here comes from
real video. Run with the rest of the M6 tests:
  python3 -m unittest tools/m6-auto/test_m6_auto.py
"""
from __future__ import annotations

import csv
import math
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import court_homography as ch  # noqa: E402
import extract_timing  # noqa: E402
import footwork_kinematics as fk  # noqa: E402
import qc_filter  # noqa: E402

REPO = THIS_DIR.parent.parent
FOOTWORK_CSV = REPO / "docs" / "timing" / "footwork-kinematics-data.csv"


# ---------------------------------------------------------------------------
# Synthetic broadcast camera
# ---------------------------------------------------------------------------

def make_camera(cam=(0.4, 6.5, 13.5), target=(0.0, 0.0, 0.8), f=1500.0, size=(1920, 1080)) -> np.ndarray:
    """3x4 projection P for world (X=x, Y=up, Z=z) points, looking from behind the near baseline."""
    c = np.array(cam, float)
    fwd = np.array(target, float) - c
    fwd /= np.linalg.norm(fwd)
    up = np.array([0.0, 1.0, 0.0])
    right = np.cross(fwd, up)
    right /= np.linalg.norm(right)
    down = np.cross(fwd, right)
    R = np.vstack([right, down, fwd])  # camera axes: x right, y down, z forward
    K = np.array([[f, 0, size[0] / 2], [0, f, size[1] / 2], [0, 0, 1]])
    return K @ np.hstack([R, (-R @ c)[:, None]])


def project(P: np.ndarray, X: Sequence[float]) -> Tuple[float, float]:
    p = P @ np.array([X[0], X[1], X[2], 1.0])
    return float(p[0] / p[2]), float(p[1] / p[2])


def court_corner_px(P: np.ndarray, names: Sequence[str]) -> Dict[str, List[float]]:
    return {n: list(project(P, (ch.COURT_POINTS[n][0], 0.0, ch.COURT_POINTS[n][1]))) for n in names}


CORNERS4 = ["near_left", "near_right", "far_left", "far_right"]
POINTS8 = CORNERS4 + ["near_short_service_left_doubles", "near_short_service_right_doubles",
                      "far_short_service_centre", "near_long_service_centre"]


class TestCourtHomography(unittest.TestCase):
    def test_recovers_known_camera_within_1cm(self) -> None:
        P = make_camera()
        hom = ch.homography_from_court_px(court_corner_px(P, CORNERS4))
        assert hom is not None
        rng = np.random.default_rng(1)
        worst = 0.0
        for _ in range(200):
            x, z = rng.uniform(-3.05, 3.05), rng.uniform(-6.7, 6.7)
            u, v = project(P, (x, 0.0, z))
            xr, zr = hom.image_to_court(u, v)
            worst = max(worst, math.hypot(xr - x, zr - z))
        self.assertLess(worst, 0.01)
        self.assertLess(hom.rms_m, 1e-6)
        self.assertLessEqual(hom.quality, 0.85)  # minimal 4-point set is capped

    def test_noisy_corners_give_finite_rms_and_quality(self) -> None:
        P = make_camera()
        rng = np.random.default_rng(7)
        px = court_corner_px(P, POINTS8)
        noisy = {k: [v[0] + rng.normal(0, 1.5), v[1] + rng.normal(0, 1.5)] for k, v in px.items()}
        hom = ch.homography_from_court_px(noisy)
        assert hom is not None
        self.assertTrue(math.isfinite(hom.rms_m))
        self.assertGreater(hom.rms_m, 1e-4)
        self.assertLess(hom.rms_m, 0.08)
        self.assertGreater(hom.quality, 0.4)
        self.assertLess(hom.quality, 1.0)
        # list forms and JSON string are accepted
        as_list = [{"name": k, "px": v} for k, v in noisy.items()]
        self.assertAlmostEqual(ch.homography_from_court_px(as_list).rms_m, hom.rms_m, places=9)
        import json
        self.assertAlmostEqual(ch.homography_from_court_px(json.dumps(noisy)).rms_m, hom.rms_m, places=9)

    def test_degenerate_input_rejected(self) -> None:
        P = make_camera()
        px = court_corner_px(P, CORNERS4)
        with self.assertRaises(ValueError):
            ch.homography_from_court_px({k: px[k] for k in CORNERS4[:3]})  # 3 points
        collinear = {
            "near_left": px["near_left"], "near_baseline_centre": court_corner_px(P, ["near_baseline_centre"])["near_baseline_centre"],
            "near_right": px["near_right"], "far_left": px["far_left"],
        }
        with self.assertRaises(ValueError):
            ch.homography_from_court_px(collinear)
        with self.assertRaises(ValueError):
            ch.fit_homography([[0, 0], [0, 0], [0, 0], [0, 0]], [[0, 0], [1, 0], [0, 1], [1, 1]])
        with self.assertRaises(ValueError):
            ch.homography_from_court_px({"nonexistent_point": [1, 2], **px})
        self.assertEqual(ch.quality_from_rms(float("inf")), 0.0)
        self.assertGreater(ch.quality_from_rms(0.01, 8), ch.quality_from_rms(0.05, 8))

    def test_pose_feet_from_full_frame_pixels(self) -> None:
        """A standing synthetic skeleton rendered through the camera: ankle floor points and the pelvis
        floor point come back from the pixel landmarks within 3 cm."""
        P = make_camera()
        hom = ch.homography_from_court_px(court_corner_px(P, POINTS8))
        stature = 1.75
        for (px_, pz_) in [(0.3, 3.5), (-1.2, 5.6), (1.6, 1.9)]:
            la = (px_ - 0.18, pz_ + 0.05)
            ra = (px_ + 0.18, pz_ - 0.05)
            lm: Dict[int, Tuple[float, float, float]] = {}

            def put(i: int, X: Tuple[float, float, float]) -> None:
                u, v = project(P, X)
                lm[i] = (u, v, 0.9)

            put(0, (px_, 0.92 * stature, pz_ - 0.08))
            put(23, (px_ - 0.1, 0.53 * stature, pz_))
            put(24, (px_ + 0.1, 0.53 * stature, pz_))
            for (ai, hi, ti), (ax, az) in ((extract_timing.FOOT_LANDMARKS["l"], la), (extract_timing.FOOT_LANDMARKS["r"], ra)):
                put(ai, (ax, 0.039 * stature, az))
                put(hi, (ax, 0.0, az + 0.05))  # heel behind the ankle (near player faces -z)
                put(ti, (ax, 0.0, az - 0.15))
            out = extract_timing.court_feet_from_landmarks(lm, hom)
            self.assertEqual(out["view_quality"], "homography")
            self.assertLess(math.hypot(out["l_ankle_x"] - la[0], out["l_ankle_z"] - la[1]), 0.03)
            self.assertLess(math.hypot(out["r_ankle_x"] - ra[0], out["r_ankle_z"] - ra[1]), 0.03)
            self.assertLess(math.hypot(out["l_heel_x"] - la[0], out["l_heel_z"] - (la[1] + 0.05)), 0.01)
            self.assertLess(math.hypot(out["pelvis_cx"] - px_, out["pelvis_cz"] - pz_), 0.06)
            pf = extract_timing.PoseFrame(0, 0.0, 0.9, 0, 0, 0.9, 0, 0, 0, 0, 170, 1, 1, 120, **out)
            self.assertIsNotNone(pf.l_ankle_x)


class TestSavitzkyGolay(unittest.TestCase):
    def test_polynomial_exact_and_parabola_derivative(self) -> None:
        t = np.arange(40) / 50.0
        y = 0.3 + 1.2 * t - 4.0 * t ** 2
        for w in (5, 7, 9):
            self.assertTrue(np.allclose(fk.savgol_filter(y, w, 2), y, atol=1e-10))
            d = fk.savgol_filter(y, w, 2, deriv=1, delta=1 / 50.0)
            self.assertTrue(np.allclose(d, 1.2 - 8.0 * t, atol=1e-8))
            d2 = fk.savgol_filter(y, w, 2, deriv=2, delta=1 / 50.0)
            self.assertTrue(np.allclose(d2, -8.0, atol=1e-6))
        cubic = t ** 3
        self.assertTrue(np.allclose(fk.savgol_filter(cubic, 7, 3), cubic, atol=1e-10))
        self.assertEqual(fk.sg_window(50, 0.12) % 2, 1)
        self.assertEqual(fk.sg_window(30, 0.12), 5)


# ---------------------------------------------------------------------------
# Synthetic footwork tracks
# ---------------------------------------------------------------------------

def _smooth(s: float) -> float:
    s = min(1.0, max(0.0, s))
    return s * s * (3 - 2 * s)


class Synth:
    """Known foot swings + pelvis path -> PoseFrames with seeded court-plane noise."""

    def __init__(self, fps: float, dur: float, L0, R0, P0, *, side: str = "near", sigma: float = 0.012, seed: int = 0):
        self.fps, self.dur, self.side = fps, dur, side
        self.L0, self.R0, self.P0 = np.array(L0, float), np.array(R0, float), np.array(P0, float)
        self.sigma, self.seed = sigma, seed
        self.swings: List[Tuple[str, float, float, np.ndarray, np.ndarray]] = []
        self.pel_moves: List[Tuple[float, float, np.ndarray, np.ndarray]] = []
        self.pel_fn = None
        self.pelvis_h = lambda t: 159.0  # px
        self.stature = 300.0

    def foot_at(self, foot: str, t: float) -> np.ndarray:
        p = (self.L0 if foot == "L" else self.R0).copy()
        for f, t0, T, A, B in self.swings:
            if f != foot:
                continue
            if t >= t0 + T:
                p = B.copy()
            elif t > t0:
                p = A + (B - A) * _smooth((t - t0) / T)
        return p

    def step(self, foot: str, t0: float, T: float, to) -> "Synth":
        A = self.foot_at(foot, t0)
        self.swings.append((foot, t0, T, A, np.array(to, float)))
        return self

    def move(self, t0: float, T: float, to) -> "Synth":
        A = self.pel_at(t0)
        self.pel_moves.append((t0, T, A, np.array(to, float)))
        return self

    def pel_at(self, t: float) -> np.ndarray:
        if self.pel_fn is not None:
            return np.asarray(self.pel_fn(t), float)
        p = self.P0.copy()
        for t0, T, A, B in self.pel_moves:
            if t >= t0 + T:
                p = B.copy()
            elif t > t0:
                p = A + (B - A) * _smooth((t - t0) / T)
        return p

    def frames(self) -> List[extract_timing.PoseFrame]:
        rng = np.random.default_rng(self.seed)
        out = []
        n = int(round(self.dur * self.fps))
        for i in range(n):
            t = i / self.fps
            L = self.foot_at("L", t) + rng.normal(0, self.sigma, 2)
            R = self.foot_at("R", t) + rng.normal(0, self.sigma, 2)
            Pp = self.pel_at(t) + rng.normal(0, self.sigma, 2)
            out.append(extract_timing.PoseFrame(
                frame_idx=i, time_s=t, conf=0.9, pelvis_x=float(Pp[0]), pelvis_z=float(Pp[1]), pelvis_y=0.9,
                lead_ankle_x=float(R[0]), lead_ankle_z=float(R[1]), lead_ankle_y=0.02, trail_ankle_y=0.02,
                knee_angle_deg=150, racket_wrist_y=1.1, racket_elbow_y=0.9, racket_arm_angle_deg=120,
                l_ankle_x=float(L[0]), l_ankle_z=float(L[1]), r_ankle_x=float(R[0]), r_ankle_z=float(R[1]),
                l_foot_vis=0.92, r_foot_vis=0.92, pelvis_cx=float(Pp[0]), pelvis_cz=float(Pp[1]),
                pelvis_h_px=float(self.pelvis_h(t) + rng.normal(0, 1.0)),
                stature_px=float(self.stature + rng.normal(0, 1.0)), hom_quality=0.95, view_quality="homography",
            ))
        return out

    def true_overlap(self, swings: Sequence[int]) -> float:
        vals = []
        for a, b in zip(swings, swings[1:]):
            _, t0a, Ta, _, _ = self.swings[a]
            _, t0b, _, _, _ = self.swings[b]
            vals.append(((t0a + Ta) - t0b) / Ta)
        return float(np.mean(vals))


def META(fps: float) -> extract_timing.VideoMeta:
    return extract_timing.VideoMeta(video_title="Synthetic Footwork", channel="local", url="local://synthetic_footwork.mp4",
                                    fps=fps, near_player="Player A", far_player="Player B", gender="M")


def H(t: float, who: str) -> extract_timing.HitEvent:
    return extract_timing.HitEvent(frame_idx=0, time_s=t, hitter=who, source="dual", conf=0.95)


def net_approach(fps: float, sigma: float = 0.012, seed: int = 0) -> Tuple[Synth, Dict[str, float]]:
    """3-step FH net approach of a near right-hander; the lunge (R) lands heel-first at contact."""
    P0 = np.array([0.0, 3.8])
    P1 = np.array([0.55, 2.05])
    g = (P1 - P0) / np.linalg.norm(P1 - P0)
    lunge = P1 + 0.55 * g
    s = Synth(fps, 2.6, (-0.2, 3.8), (0.2, 3.8), P0, sigma=sigma, seed=seed)
    s.step("R", 1.10, 0.25, (0.40, 3.25))
    s.step("L", 1.30, 0.25, (0.05, 2.80))
    s.step("R", 1.50, 0.35, tuple(lunge))
    s.move(1.08, 0.77, tuple(P1))
    truth = {"D": float(np.linalg.norm(P1 - P0)), "steps": 3, "lunge": 0.55, "overlap": s.true_overlap([0, 1, 2]),
             "t_hit": 1.85, "t_opp": 1.0, "t_start": 1.10}
    lands = [np.array((0.40, 3.25)), np.array((0.05, 2.80)), lunge]
    truth["stride"] = float(np.mean([np.linalg.norm(b - a) for a, b in zip(lands, lands[1:])]))
    return s, truth


def find(rows: Sequence[Dict], zone: str, phase: Optional[str] = None) -> Dict:
    for r in rows:
        if r["zone"] == zone and (phase is None or r["phase"] == phase):
            return r
    raise AssertionError(f"no {zone} row in {[ (r['zone'], r['phase']) for r in rows]}")


def DIST_TOL(fps: float) -> float:
    """Pelvis distance tolerance: 3 cm at 50 fps, 3.5 cm at 30 fps (the start pelvis is sampled at the
    detected first lift-off, whose timing error grows at lower fps while the pelvis is already moving)."""
    return 0.03 if fps >= 50 else 0.035


RESULTS: List[Tuple[str, str, float, float]] = []  # (case, metric, true, recovered) for the report


def record(case: str, metric: str, true: float, got: float) -> None:
    RESULTS.append((case, metric, float(true), float(got)))


class TestFootworkSegmentation(unittest.TestCase):
    def check_net(self, fps: float, sigma: float, seed: int, case: str) -> Dict:
        s, tr = net_approach(fps, sigma, seed)
        rows = fk.segment_footwork(s.frames(), [H(tr["t_opp"], "far"), H(tr["t_hit"], "near")], META(fps), "near")
        r = find(rows, "FH_NET", "approach")
        self.assertEqual(r["step_count"], tr["steps"], r)
        self.assertAlmostEqual(r["dist_m"], tr["D"], delta=DIST_TOL(fps))
        self.assertAlmostEqual(r["lunge_lead_m"], tr["lunge"], delta=0.03)
        self.assertAlmostEqual(r["stride_mean_m"], tr["stride"], delta=0.03)
        self.assertAlmostEqual(r["overlap_ratio"], tr["overlap"], delta=0.10)
        self.assertAlmostEqual(r["time_avail_s"], tr["t_hit"] - tr["t_start"], delta=1.5 / fps)
        self.assertGreaterEqual(r["conf"], 0.8)
        self.assertEqual(r["source"], "cv")
        for k, v in (("dist_m", tr["D"]), ("step_count", tr["steps"]), ("lunge_lead_m", tr["lunge"]), ("overlap_ratio", tr["overlap"]), ("stride_mean_m", tr["stride"])):
            record(case, k, v, r[k])
        return r

    def test_net_approach_50fps(self) -> None:
        self.check_net(50.0, 0.012, 3, "FH_NET 50fps")

    def test_net_approach_30fps(self) -> None:
        self.check_net(30.0, 0.012, 4, "FH_NET 30fps")

    def test_contact_threshold_adapts_to_noise(self) -> None:
        """3 cm jitter: a fixed 0.45 m/s threshold fragments the stances, the adaptive one does not."""
        s, tr = net_approach(50.0, sigma=0.03, seed=11)
        frames = s.frames()
        track = fk.build_track(frames, 50.0, "near")
        assert track is not None
        self.assertGreater(track.thresholds["L"], 0.6)
        fixed = {k: fk.detect_stances(track.t, track.feet[k], k, 50.0, threshold=0.45) for k in ("L", "R")}
        n_fixed = len(fixed["L"]) + len(fixed["R"])
        self.assertGreater(n_fixed, 5)  # true: 2 standing stances + 3 landings
        self.assertEqual(len(track.all_stances()), 5)
        rows = fk.segment_footwork(frames, [H(1.0, "far"), H(1.85, "near")], META(50.0), "near")
        r = find(rows, "FH_NET", "approach")
        self.assertEqual(r["step_count"], 3)
        self.assertAlmostEqual(r["dist_m"], tr["D"], delta=0.10)
        record("FH_NET 50fps 3cm noise", "dist_m", tr["D"], r["dist_m"])
        record("FH_NET 50fps 3cm noise", "step_count", 3, r["step_count"])
        record("FH_NET 50fps 3cm noise", "stances (fixed 0.45 m/s thr)", 5, n_fixed)
        record("FH_NET 50fps 3cm noise", "stances (adaptive thr)", 5, len(track.all_stances()))

    def test_side_approach(self) -> None:
        for fps, seed in ((50.0, 5), (30.0, 6)):
            P0, P1 = np.array([0.0, 3.8]), np.array([1.45, 3.6])
            s = Synth(fps, 2.4, (-0.2, 3.8), (0.2, 3.8), P0, seed=seed)
            s.step("L", 1.10, 0.25, (0.25, 3.75))
            s.step("R", 1.30, 0.32, (1.45 + 0.42, 3.6))
            s.move(1.10, 0.52, tuple(P1))
            rows = fk.segment_footwork(s.frames(), [H(1.0, "far"), H(1.62, "near")], META(fps), "near")
            r = find(rows, "FH_SIDE", "approach")
            self.assertEqual(r["step_count"], 2)
            self.assertAlmostEqual(r["side_step_m"], 0.42, delta=0.03)
            self.assertAlmostEqual(r["dist_m"], float(np.linalg.norm(P1 - P0)), delta=DIST_TOL(fps))
            record(f"FH_SIDE {fps:.0f}fps", "side_step_m", 0.42, r["side_step_m"])

    def test_rear_chasse_far_player(self) -> None:
        """Far player (fwd = +z, right = -x) chasses back to the FH rear corner."""
        for fps, seed in ((50.0, 8), (30.0, 9)):
            P0, P1 = np.array([0.0, -3.8]), np.array([-0.8, -5.6])
            s = Synth(fps, 2.6, (0.2, -3.8), (-0.2, -3.8), P0, side="far", seed=seed)
            s.step("R", 1.10, 0.25, (-0.55, -4.35))
            s.step("L", 1.30, 0.25, (-0.35, -4.75))
            s.step("R", 1.50, 0.35, (-1.05, -5.65))
            s.move(1.08, 0.77, tuple(P1))
            rows = fk.segment_footwork(s.frames(), [H(1.0, "near"), H(1.95, "far")], META(fps), "far")
            r = find(rows, "FH_REAR", "approach")
            self.assertEqual(r["step_count"], 3)
            self.assertAlmostEqual(r["dist_m"], float(np.linalg.norm(P1 - P0)), delta=DIST_TOL(fps))
            self.assertAlmostEqual(r["overlap_ratio"], s.true_overlap([0, 1, 2]), delta=0.10)
            record(f"FH_REAR far {fps:.0f}fps", "overlap_ratio", s.true_overlap([0, 1, 2]), r["overlap_ratio"])
            record(f"FH_REAR far {fps:.0f}fps", "dist_m", float(np.linalg.norm(P1 - P0)), r["dist_m"])

    def net_recovery(self, mode: str, fps: float, seed: int) -> Dict:
        P0, base = np.array([0.5, 2.0]), np.array([0.0, 3.8])
        s = Synth(fps, 2.8, (0.1, 2.75), (0.8, 1.45), P0, seed=seed)
        t_hit, t_lead = 1.0, 1.40
        if mode == "drag":
            s.step("L", 1.02, 0.36, (0.23, 2.58))
        elif mode == "stepin":
            s.step("L", 1.06, 0.24, (0.25, 2.50))
        else:  # hop
            s.step("L", t_lead - 0.06, 0.20, (0.05, 2.85))
        s.step("R", t_lead, 0.26, (0.4, 2.7))
        s.step("L", 1.66, 0.26, (-0.25, 3.5))
        s.step("R", 1.88, 0.26, (0.25, 3.8))
        s.move(t_lead - 0.14, 0.80, tuple(base))
        rows = fk.segment_footwork(s.frames(), [H(t_hit, "near"), H(2.4, "far")], META(fps), "near")
        r = find(rows, "RECOVER_FROM_NET", "recovery")
        self.assertEqual(r["rear_foot_mode"], mode, r["notes"])
        self.assertEqual(r["step_count"], 4)
        self.assertAlmostEqual(r["dist_m"], float(np.linalg.norm(base - P0)), delta=DIST_TOL(fps))
        self.assertAlmostEqual(r["time_avail_s"], 1.4, delta=1e-6)
        return r

    def test_net_recovery_rear_foot_modes(self) -> None:
        for mode in ("drag", "stepin", "hop"):
            for fps, seed in ((50.0, 20), (30.0, 21)):
                r = self.net_recovery(mode, fps, seed)
                RESULTS.append((f"RECOVER_FROM_NET {mode} {fps:.0f}fps", "rear_foot_mode", 0.0, 0.0))
                self.assertEqual(r["rear_foot_mode"], mode)

    def test_native_25_fps(self) -> None:
        """At 25 fps the smoothing kernel (5 frames) is longer than the shortest contacts (3-4 frames)."""
        for seed in range(40, 48):
            s, tru = net_approach(25.0, seed=seed)
            r = find(fk.segment_footwork(s.frames(), [H(tru["t_opp"], "far"), H(tru["t_hit"], "near")], META(25.0), "near"), "FH_NET")
            self.assertEqual(r["step_count"], 3)
            self.assertAlmostEqual(r["dist_m"], tru["D"], delta=0.05)
            self.assertAlmostEqual(r["stride_mean_m"], tru["stride"], delta=0.05)
        s = Synth(25.0, 2.4, (0.2, -3.6), (-0.2, -3.6), (0.0, -3.6), side="far", seed=44)   # three quick chasse steps
        s.step("R", 0.60, 0.20, (-0.75, -4.3)).step("L", 0.72, 0.20, (-0.35, -4.6)).step("R", 0.98, 0.20, (-1.15, -5.1))
        tr = fk.build_track(s.frames(), 25.0, "far")
        self.assertEqual([x.foot for x in tr.all_stances() if x.t_td > 0.3], ["R", "L", "R"])

    @staticmethod
    def standing(fps: float, side: str = "near", seed: int = 0) -> List:
        z = 3.6 if side == "near" else -3.6
        return Synth(fps, 3.0, (-0.25, z), (0.25, z), (0.0, z), side=side, seed=seed).frames()

    def test_unmeasured_feet_are_not_in_the_air(self) -> None:
        for fps in (25.0, 50.0):
            tr = self.standing(fps)
            for p in tr:
                if 1.0 <= p.time_s < 1.3:
                    p.l_ankle_x = p.l_ankle_z = p.r_ankle_x = p.r_ankle_z = None
            t = fk.build_track(tr, fps, "near")
            self.assertIsNone(fk.detect_split(t, 1.1, near_player=True))
            self.assertEqual(fk.segment_footwork(tr, [H(1.1, "far"), H(2.0, "near")], META(fps), "near"), [])
            ev = [e for e in fk.track_events(tr, [H(1.1, "far")], META(fps), "near") if e["type"] != "step_off"]
            self.assertEqual(ev, [])
            # the same gap inside a real approach: distance and speed stay, whatever needs the feet is blank
            s, tru = net_approach(fps)
            fr, hits = s.frames(), [H(tru["t_opp"], "far"), H(tru["t_hit"], "near")]
            whole = find(fk.segment_footwork(fr, hits, META(fps), "near"), "FH_NET")
            mid = 0.5 * (tru["t_opp"] + tru["t_hit"]) + 0.1
            for p in fr:
                if mid <= p.time_s < mid + 0.17:
                    p.l_ankle_x = p.l_ankle_z = None
            r = find(fk.segment_footwork(fr, hits, META(fps), "near"), "FH_NET")
            self.assertEqual(whole["step_count"], 3)
            for col in ("step_count", "stride_mean_m", "overlap_ratio", "lunge_lead_m"):
                self.assertEqual(r[col], "", col)
            self.assertAlmostEqual(r["dist_m"], whole["dist_m"], delta=0.03)
            self.assertIn("not measured", r["notes"])
            self.assertIn("step_count", qc_filter.validate_footwork_row(r)[1])

    def test_pose_jumps_and_raised_heels_are_no_steps(self) -> None:
        for fps in (25.0, 50.0):
            for side in ("near", "far"):
                tr = self.standing(fps, side, seed=3)
                rng = np.random.default_rng(5)
                for p in tr:
                    # depth is about three times noisier than x on real clips; the pose of a standing player
                    # jumps up the legs for a quarter of a second: both feet project further from the camera
                    up = 0.20 if 1.0 <= p.time_s < 1.24 else 0.0
                    p.l_ankle_z += rng.normal(0, 0.03) - up
                    p.r_ankle_z += rng.normal(0, 0.03) - up
                    p.l_toe_x, p.l_toe_z = p.l_ankle_x, p.l_ankle_z + 0.15
                    # right heel up from 1.8 s: the ankle's floor point moves, the toe's does not
                    p.r_toe_x, p.r_toe_z = p.r_ankle_x, p.r_ankle_z + 0.15
                    if p.time_s >= 1.8:
                        p.r_ankle_z -= 0.45
                t = fk.build_track(tr, fps, side)
                other = "far" if side == "near" else "near"
                self.assertIsNone(fk.detect_split(t, 1.1, near_player=False))
                self.assertEqual([x for x in t.all_stances() if math.isfinite(x.shift[0]) and x.is_step], [], (fps, side))
                self.assertEqual([e["type"] for e in fk.track_events(tr, [H(1.1, other)], META(fps), side)], [])

    def test_noisy_feet_are_not_counted(self) -> None:
        s, tru = net_approach(25.0)
        fr, rng = s.frames(), np.random.default_rng(1)
        for p in fr:
            p.l_ankle_z += rng.normal(0, 0.12)
            p.r_ankle_z += rng.normal(0, 0.12)
        t = fk.build_track(fr, 25.0, "near")
        self.assertIn("noisy", t.feet_problem(0, 5))
        for r in fk.segment_footwork(fr, [H(tru["t_opp"], "far"), H(tru["t_hit"], "near")], META(25.0), "near"):
            self.assertNotEqual(r["phase"], "split")
            self.assertEqual(r["step_count"], "")

    def test_foot_landing_from_the_split_is_no_step_of_the_approach(self) -> None:
        for fps in (25.0, 50.0):
            s, tru = net_approach(fps)
            # the left foot is still coming down when the right one leaves at 1.10
            s.swings.insert(0, ("L", 0.90, 0.24, np.array((-0.5, 3.8)), np.array((-0.2, 3.8))))
            s.L0 = np.array((-0.5, 3.8))
            r = find(fk.segment_footwork(s.frames(), [H(tru["t_opp"], "far"), H(tru["t_hit"], "near")], META(fps), "near"), "FH_NET")
            self.assertEqual(r["step_count"], 3)

    def test_split_width_and_drop(self) -> None:
        for fps, seed in ((50.0, 30), (30.0, 31)):
            s = Synth(fps, 2.0, (-0.2, 3.8), (0.2, 3.8), (0.0, 3.8), seed=seed)
            s.step("L", 0.92, 0.13, (-0.32, 3.8))
            s.step("R", 0.92, 0.13, (0.32, 3.8))

            def ph(t: float) -> float:
                if 1.05 <= t <= 1.45:
                    return 159.0 - 0.07 * 300.0 * math.sin(math.pi * (t - 1.05) / 0.4)
                return 159.0
            s.pelvis_h = ph
            rows = fk.segment_footwork(s.frames(), [H(1.0, "far")], META(fps), "near")
            r = find(rows, "SPLIT", "split")
            self.assertAlmostEqual(r["split_width_m"], 0.64, delta=0.03)
            self.assertAlmostEqual(r["pelvis_drop_ratio"], 0.07, delta=0.012)
            self.assertIn("tier medium", r["notes"])
            record(f"SPLIT {fps:.0f}fps", "split_width_m", 0.64, r["split_width_m"])
            record(f"SPLIT {fps:.0f}fps", "pelvis_drop_ratio", 0.07, r["pelvis_drop_ratio"])
        # far player: width measured, drop not
        s = Synth(50.0, 2.0, (0.2, -3.8), (-0.2, -3.8), (0.0, -3.8), side="far", seed=32)
        s.step("L", 0.92, 0.13, (0.32, -3.8))
        s.step("R", 0.92, 0.13, (-0.32, -3.8))
        r = find(fk.segment_footwork(s.frames(), [H(1.0, "near")], META(50.0), "far"), "SPLIT")
        self.assertEqual(r["pelvis_drop_ratio"], "")
        self.assertAlmostEqual(r["split_width_m"], 0.64, delta=0.03)

    def test_speed_accel_decel_profile(self) -> None:
        """Lateral run: accel 9 m/s^2 to 3.6 m/s, 0.3 s cruise, brake at 14 m/s^2."""
        vmax, acc, dec = 3.6, 9.0, 14.0
        t1 = vmax / acc
        t2 = t1 + 0.3
        t3 = t2 + vmax / dec
        x1 = 0.5 * acc * t1 ** 2
        x2 = x1 + vmax * 0.3
        t0 = 1.05

        def px(t: float) -> float:
            u = t - t0
            if u <= 0:
                return 0.0
            if u <= t1:
                return 0.5 * acc * u * u
            if u <= t2:
                return x1 + vmax * (u - t1)
            if u <= t3:
                w = u - t2
                return x2 + vmax * w - 0.5 * dec * w * w
            return x2 + vmax * (t3 - t2) - 0.5 * dec * (t3 - t2) ** 2

        X0 = -1.1
        for fps, seed in ((50.0, 40), (30.0, 41)):
            s = Synth(fps, 2.8, (X0 - 0.2, 3.6), (X0 + 0.2, 3.6), (X0, 3.6), seed=seed, sigma=0.008)
            s.pel_fn = lambda t: (X0 + px(t), 3.6)
            # feet: alternating side steps keeping up with the pelvis
            s.step("R", 1.06, 0.22, (X0 + px(1.28) + 0.25, 3.6))
            s.step("L", 1.24, 0.22, (X0 + px(1.46) - 0.1, 3.6))
            s.step("R", 1.42, 0.22, (X0 + px(1.64) + 0.25, 3.6))
            s.step("L", 1.60, 0.24, (X0 + px(2.3) - 0.25, 3.6))
            s.step("R", 1.80, 0.20, (X0 + px(2.3) + 0.25, 3.6))
            t_hit = t0 + t3 + 0.05
            rows = fk.segment_footwork(s.frames(), [H(1.0, "far"), H(t_hit, "near")], META(fps), "near")
            r = find(rows, "FH_SIDE", "approach")
            self.assertAlmostEqual(r["vmax_mps"], vmax, delta=0.05 * vmax)
            self.assertAlmostEqual(r["accel_mps2"], acc, delta=0.15 * acc)
            self.assertAlmostEqual(r["decel_mps2"], dec, delta=0.15 * dec)
            record(f"run {fps:.0f}fps", "vmax_mps", vmax, r["vmax_mps"])
            record(f"run {fps:.0f}fps", "accel_mps2", acc, r["accel_mps2"])
            record(f"run {fps:.0f}fps", "decel_mps2", dec, r["decel_mps2"])


class TestFootworkQc(unittest.TestCase):
    def good(self) -> Dict:
        s, _ = net_approach(50.0, 0.012, 3)
        rows = fk.segment_footwork(s.frames(), [H(1.0, "far"), H(1.85, "near")], META(50.0), "near")
        return dict(find(rows, "FH_NET", "approach"))

    def test_rejections(self) -> None:
        row = self.good()
        ok, err = qc_filter.validate_footwork_row(row)
        self.assertIsNone(err, err)
        _, err = qc_filter.validate_footwork_row({**row, "source": "synthetic"})
        self.assertIn("synthetic", err or "")
        _, err = qc_filter.validate_footwork_row({**row, "source": "llm"})
        self.assertIn("source", err or "")
        _, err = qc_filter.validate_footwork_row({**row, "dist_m": 12.0})
        self.assertIn("dist_m", err or "")
        for col in ("lunge_lead_m", "plant_reach_max_m"):   # longer than a leg
            _, err = qc_filter.validate_footwork_row({**row, col: 1.1})
            self.assertIn(col, err or "")
        _, err = qc_filter.validate_footwork_row({**row, "vmax_mps": 11.0})
        self.assertIn("vmax_mps", err or "")
        _, err = qc_filter.validate_footwork_row({**row, "conf": 0.4})
        self.assertIn("conf", err or "")
        _, err = qc_filter.validate_footwork_row({**row, "zone": "RECOVER_FROM_NET"})
        self.assertIsNotNone(err)  # approach phase with a recovery zone
        _, err = qc_filter.validate_footwork_row({**row, "step_count": ""})
        self.assertIn("step_count", err or "")
        _, err = qc_filter.validate_footwork_row({**row, "rear_foot_mode": "drag"})
        self.assertIn("rear_foot_mode", err or "")

    def test_dedup_merge_keeps_header_and_order(self) -> None:
        row = self.good()
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "fk.csv"
            target.write_text(FOOTWORK_CSV.read_text(encoding="utf-8").splitlines()[0] + "\n", encoding="utf-8")
            res = qc_filter.merge_footwork_into_csv([row, dict(row)], target, write=True)
            self.assertEqual(res["accepted"], 1)
            self.assertEqual(res["duplicates"], 1)
            other = {**row, "timestamp": "00:05+00"}
            res2 = qc_filter.merge_footwork_into_csv([row, other], target, write=True)
            self.assertEqual(res2["accepted"], 1)
            self.assertEqual(res2["duplicates"], 1)
            with target.open(encoding="utf-8", newline="") as f:
                rd = csv.reader(f)
                header = next(rd)
                body = list(rd)
            self.assertEqual(header, FOOTWORK_CSV.read_text(encoding="utf-8").splitlines()[0].split(","))
            self.assertEqual([b[0] for b in body], ["F001", "F002"])
            self.assertEqual(body[0][header.index("timestamp")], row["timestamp"])


class TestFootworkEndToEnd(unittest.TestCase):
    def test_tracks_to_csv(self) -> None:
        """Rally: far hits at 1.0 s and 3.0 s; the near player runs a 3-step FH net approach to 1.85 s
        and recovers to base; the far player splits at the near hit. Rows pass QC into a temp CSV with
        the exact header of docs/timing/footwork-kinematics-data.csv."""
        fps = 50.0
        s, tr = net_approach(fps, 0.012, 50)
        s.dur = 3.6
        s.step("L", 2.10, 0.30, (0.2, 2.9))
        s.step("R", 2.30, 0.30, (0.45, 3.6))
        s.step("L", 2.50, 0.30, (-0.2, 3.85))
        s.move(2.00, 0.85, (0.0, 3.8))
        near = s.frames()
        f = Synth(fps, 3.6, (0.2, -3.8), (-0.2, -3.8), (0.0, -3.8), side="far", seed=51)
        f.step("L", 1.77, 0.13, (0.32, -3.8))
        f.step("R", 1.77, 0.13, (-0.32, -3.8))
        far = f.frames()
        hits = [H(1.0, "far"), H(1.85, "near"), H(3.0, "far")]
        rows = fk.segment_footwork_from_tracks(near, far, hits, META(fps))
        zones = {(r["zone"], r["phase"]) for r in rows}
        self.assertIn(("FH_NET", "approach"), zones)
        self.assertIn(("RECOVER_FROM_NET", "recovery"), zones)
        self.assertIn(("SPLIT", "split"), zones)
        before_real = FOOTWORK_CSV.read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "footwork.csv"
            target.write_text(before_real.splitlines()[0] + "\n", encoding="utf-8")
            res = qc_filter.merge_footwork_into_csv(rows, target, write=True)
            self.assertEqual(res["rejected"], 0, res["rejected_details"])
            self.assertEqual(res["accepted"], len(rows))
            lines = target.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], before_real.splitlines()[0])
            self.assertEqual(len(lines), 1 + len(rows))
            # re-running is idempotent
            res2 = qc_filter.merge_footwork_into_csv(rows, target, write=True)
            self.assertEqual(res2["accepted"], 0)
        # the real data file is untouched by the temp-dir test
        self.assertEqual(FOOTWORK_CSV.read_text(encoding="utf-8"), before_real)

    def test_extract_timing_cli_merges_footwork(self) -> None:
        """main() with a stubbed video reader (no cv2 / mediapipe here): --write merges the footwork
        rows into --footwork-csv and --json reports footwork counts; a degenerate --court-px fails."""
        import contextlib
        import io
        import json
        from unittest import mock
        s, _ = net_approach(50.0, 0.012, 3)
        rows = fk.segment_footwork(s.frames(), [H(1.0, "far"), H(1.85, "near")], META(50.0), "near")
        P = make_camera()
        court = json.dumps(court_corner_px(P, POINTS8))
        with tempfile.TemporaryDirectory() as tmp:
            video = Path(tmp) / "clip.mp4"
            video.write_bytes(b"")
            fw_csv = Path(tmp) / "fw.csv"
            fw_csv.write_text(FOOTWORK_CSV.read_text(encoding="utf-8").splitlines()[0] + "\n", encoding="utf-8")
            timing_csv = Path(tmp) / "timing.csv"
            fake = {"timing": [], "footwork": rows, "view_quality": "homography", "homography_rms_m": 0.0}
            with mock.patch.object(extract_timing, "extract_from_video_full", return_value=fake) as m:
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = extract_timing.main(["--video", str(video), "--court-px", court, "--merge-csv", str(timing_csv),
                                              "--footwork-csv", str(fw_csv), "--write", "--json"])
                self.assertEqual(rc, 0)
                self.assertIsNotNone(m.call_args.kwargs["court_px"])
            out = json.loads(buf.getvalue())
            self.assertEqual(out["footwork"]["accepted"], len(rows))
            self.assertEqual(out["footwork"]["view_quality"], "homography")
            self.assertEqual(len(fw_csv.read_text(encoding="utf-8").splitlines()), 1 + len(rows))
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                rc = extract_timing.main(["--video", str(video), "--court-px", '{"near_left":[1,2]}', "--json"])
            self.assertEqual(rc, 1)
            self.assertIn("court-px", err.getvalue())

    def test_extract_timing_footwork_cli_args(self) -> None:
        ns = extract_timing.build_arg_parser().parse_args(["--video", "x.mp4", "--court-px", '{"near_left":[1,2]}', "--no-footwork"])
        self.assertTrue(ns.no_footwork)
        self.assertEqual(ns.footwork_csv, "docs/timing/footwork-kinematics-data.csv")


if __name__ == "__main__":
    unittest.main()
