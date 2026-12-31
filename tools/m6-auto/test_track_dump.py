#!/usr/bin/env python3
"""
Tests for the video-match track file (`extract_timing.py --dump-track`, track_dump.py, numpy only).

All tracks are SYNTHETIC (test_footwork.Synth: known foot / pelvis paths with seeded noise, and a fake pose
model with known landmarks). Nothing here comes from real video.
  python3 -m unittest discover -s tools/m6-auto -p 'test_*.py'
"""
from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import court_homography as ch  # noqa: E402
import extract_timing  # noqa: E402
import track_dump  # noqa: E402
from test_footwork import CORNERS4, H, META, POINTS8, Synth, court_corner_px, make_camera, net_approach, project  # noqa: E402


def rally(fps: float = 50.0):
    """Near: 3-step FH net approach to a 1.85 s hit, then recovery; far: split step at the near hit."""
    s, truth = net_approach(fps, 0.012, 50)
    s.dur = 3.6
    s.step("L", 2.10, 0.30, (0.2, 2.9))
    s.step("R", 2.30, 0.30, (0.45, 3.6))
    s.step("L", 2.50, 0.30, (-0.2, 3.85))
    s.move(2.00, 0.85, (0.0, 3.8))
    f = Synth(fps, 3.6, (0.2, -3.8), (-0.2, -3.8), (0.0, -3.8), side="far", seed=51)
    f.step("L", 1.77, 0.13, (0.32, -3.8))
    f.step("R", 1.77, 0.13, (-0.32, -3.8))
    hits = [H(1.0, "far"), H(1.85, "near"), H(3.0, "far")]
    return s, f, hits, truth


class TestTrackFile(unittest.TestCase):
    def setUp(self) -> None:
        self.P = make_camera()
        self.court = court_corner_px(self.P, POINTS8)
        self.hom = ch.homography_from_court_px(self.court)

    def build(self, fps=50.0, **kw):
        s, f, hits, truth = rally(fps)
        near, far = s.frames(), f.frames()
        n = len(near)
        args = dict(width=1920, height=1080, near_track=near, far_track=far, frame_indices=range(n), hits=hits,
                    hom=self.hom, court_px=self.court, video_file="/tmp/x/clip.mp4")
        args.update(kw)
        return track_dump.build_track_file(META(fps), **args), s, f, truth, near

    def test_shape_and_frames(self) -> None:
        d, s, f, _, near = self.build()
        self.assertEqual(track_dump.validate_track_file(d), [])
        self.assertEqual(d["format"], "island-video-track")
        self.assertEqual(d["version"], 1)
        self.assertEqual(d["video"], {"fps": 50.0, "width": 1920, "height": 1080, "file": "clip.mp4",
                                      "title": "Synthetic Footwork", "url": "local://synthetic_footwork.mp4"})
        self.assertEqual([p["side"] for p in d["players"]], ["near", "far"])
        for p in d["players"]:
            self.assertEqual(len(p["frames"]), len(near))
            ts = [fr["t"] for fr in p["frames"]]
            self.assertTrue(all(b > a for a, b in zip(ts, ts[1:])))
            self.assertAlmostEqual(ts[10], 10 / 50.0)
        fr = d["players"][0]["frames"][0]
        self.assertAlmostEqual(fr["pelvis"][0], near[0].pelvis_cx, places=3)
        self.assertAlmostEqual(fr["rAnkle"][1], near[0].r_ankle_z, places=3)
        self.assertIsNone(fr["lContact"])  # Synth has no contact fields -> not measured
        # JSON round trip (what the browser reads)
        self.assertEqual(json.loads(json.dumps(d)), d)

    def test_court_px_and_homography(self) -> None:
        d, *_ = self.build()
        self.assertEqual({c["name"] for c in d["court_px"]}, set(POINTS8))
        Hc = np.asarray(d["homography"])
        self.assertAlmostEqual(Hc[2, 2], 1.0)
        for name in ("near_baseline_centre", "far_short_service_left_doubles", "net_right_doubles"):
            x, z = ch.COURT_POINTS[name]
            w = Hc @ np.array([x, z, 1.0])
            u, v = project(self.P, (x, 0.0, z))
            self.assertLess(abs(w[0] / w[2] - u) + abs(w[1] / w[2] - v), 1e-4)
        # list / court-coordinate forms keep (or recover) the standard names
        lst = [{"court": list(ch.COURT_POINTS["near_left"]), "px": [1, 2]}, ["far_baseline_centre", 3, 4], {"name": "net_left_doubles", "u": 5, "v": 6}]
        self.assertEqual(track_dump.court_px_list(lst), [
            {"name": "near_baseline_left_doubles", "u": 1.0, "v": 2.0},
            {"name": "far_baseline_centre", "u": 3.0, "v": 4.0},
            {"name": "net_left_doubles", "u": 5.0, "v": 6.0},
        ])

    def test_videomatch_calibration_file_as_court_px(self) -> None:
        """A ?videomatch calibration (or track) file works as --court-px; the 3D net-post tops are skipped."""
        calib = {"format": "island-video-calibration", "version": 1, "video": {"width": 1920, "height": 1080},
                 "court_px": [{"name": n, "u": uv[0], "v": uv[1]} for n, uv in self.court.items()]
                 + [{"name": "net_post_left_top", "u": 400.0, "v": 300.0}], "offset_ms": 0}
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / "calib.json"
            f.write_text(json.dumps(calib), encoding="utf-8")
            hom = ch.homography_from_court_px(str(f))
        self.assertEqual(hom.n_points, len(POINTS8))
        self.assertLess(hom.rms_m, 1e-6)
        names = [c["name"] for c in track_dump.court_px_list(calib)]
        self.assertIn("net_post_left_top", names)  # kept in the track file for the camera solve

    def test_auto_homography_lists_projected_points_inside_frame(self) -> None:
        auto = ch.homography_from_pairs(list(court_corner_px(self.P, CORNERS4).values()),
                                        [ch.COURT_POINTS[n] for n in CORNERS4], source="auto_lines")
        d, *_ = self.build(court_px=None, hom=auto)
        names = {c["name"] for c in d["court_px"]}
        self.assertIn("near_short_service_centre", names)
        self.assertNotIn("near_left", names)  # aliases written once, under the long name
        for c in d["court_px"]:
            self.assertTrue(0 <= c["u"] < 1920 and 0 <= c["v"] < 1080)
            x, z = ch.COURT_POINTS[c["name"]]
            u, v = project(self.P, (x, 0.0, z))
            self.assertLess(abs(c["u"] - u) + abs(c["v"] - v), 0.05)
        # a camera that cuts off the near baseline: only the visible points are listed
        P2 = make_camera(cam=(0.0, 4.0, 9.0), target=(0.0, 0.0, -2.0))
        names4 = ["far_left", "far_right", "near_short_service_left_doubles", "near_short_service_right_doubles"]
        auto2 = ch.homography_from_pairs(list(court_corner_px(P2, names4).values()), [ch.COURT_POINTS[n] for n in names4])
        pts = track_dump.projected_court_points(auto2, 1920, 1080)
        got = {c["name"] for c in pts}
        self.assertNotIn("near_baseline_centre", got)
        self.assertIn("far_baseline_centre", got)
        self.assertIn("auto", self.build(court_px=None, hom=auto)[0]["notes"].replace("auto_lines", "auto"))

    def test_events_match_synthetic_truth(self) -> None:
        d, s, f, truth, _ = self.build()
        ev = d["events"]
        near_land = [e for e in ev if e["player"] == "near" and e["type"] == "step_land"]
        # every true touchdown (swing end) of the near player is found within 30 ms, with its landing point
        for foot, t0, T, _, B in s.swings:
            best = min((e for e in near_land if e["foot"] == foot), key=lambda e: abs(e["t"] - (t0 + T)))
            self.assertLess(abs(best["t"] - (t0 + T)), 0.03, (foot, t0 + T, best))
            self.assertLess(np.hypot(best["x"] - B[0], best["z"] - B[1]), 0.03)
        near_off = [e for e in ev if e["player"] == "near" and e["type"] == "step_off"]
        for foot, t0, T, _, _ in s.swings:
            best = min((e for e in near_off if e["foot"] == foot), key=lambda e: abs(e["t"] - t0))
            self.assertLess(abs(best["t"] - t0), 0.03, (foot, t0, best))
        lunge = [e for e in ev if e["type"] == "lunge_land"]
        self.assertEqual(len(lunge), 1)
        self.assertEqual((lunge[0]["player"], lunge[0]["foot"]), ("near", "R"))
        self.assertLess(abs(lunge[0]["t"] - 1.85), 0.03)
        split = [e for e in ev if e["type"] == "split_land"]
        self.assertEqual([e["player"] for e in split], ["far"])
        self.assertLess(abs(split[0]["t"] - 1.90), 0.03)
        self.assertLess(abs(split[0]["z"] + 3.8), 0.03)
        self.assertEqual([(e["t"], e["player"]) for e in ev if e["type"] == "hit"], [(1.0, "far"), (1.85, "near"), (3.0, "far")])
        self.assertEqual(ev, sorted(ev, key=lambda e: (e["t"], e["type"])))
        # 30 fps: same events within one frame
        d30, s30, *_ = self.build(30.0)
        lunge30 = [e for e in d30["events"] if e["type"] == "lunge_land"]
        self.assertEqual(len(lunge30), 1)
        self.assertLess(abs(lunge30[0]["t"] - 1.85), 1 / 30 + 0.01)

    def test_missing_pose_and_no_homography(self) -> None:
        s, f, hits, _ = rally()
        near = [p for p in s.frames() if not (40 <= p.frame_idx < 45)]
        n = int(round(3.6 * 50))
        d = track_dump.build_track_file(META(50.0), width=1920, height=1080, near_track=near, far_track=[], frame_indices=range(n), hits=hits)
        self.assertEqual(track_dump.validate_track_file(d), [])
        fr = d["players"][0]["frames"]
        self.assertEqual(len(fr), n)
        self.assertEqual(fr[42], {"t": 0.84, "conf": 0.0, "kp": None, "pelvis": None, "lAnkle": None, "rAnkle": None, "lContact": None, "rContact": None})
        self.assertEqual(len(d["players"][1]["frames"]), n)
        # without a homography nothing court-plane is written (the ROI approximation is not a measurement)
        self.assertIsNone(d["homography"])
        self.assertEqual(d["court_px"], [])
        self.assertTrue(all(e["type"] == "hit" for e in d["events"]))
        approx = s.frames()
        for p in approx:
            p.view_quality = "approx"
        d2 = track_dump.build_track_file(META(50.0), width=1920, height=1080, near_track=approx, far_track=[], frame_indices=range(n), hits=hits, hom=self.hom)
        self.assertTrue(all(fr["pelvis"] is None for fr in d2["players"][0]["frames"]))


class FakePose:
    """Pose model stub: 33 landmarks at known normalised crop positions."""

    def __init__(self) -> None:
        rng = np.random.default_rng(3)
        self.norm = rng.uniform(0.1, 0.9, size=(33, 2))
        self.norm[[27, 28, 29, 30, 31, 32], 1] = [0.93, 0.94, 0.95, 0.955, 0.97, 0.96]  # feet low in the crop
        self.norm[0, 1] = 0.05
        self.vis = np.linspace(0.5, 0.99, 33)

    def detect(self, crop):
        return [SimpleNamespace(x=float(x), y=float(y), visibility=float(v)) for (x, y), v in zip(self.norm, self.vis)]


class TestKeypointsFullFrame(unittest.TestCase):
    def test_pose_from_roi_maps_crop_landmarks_to_full_frame(self) -> None:
        fake = FakePose()
        frame = np.zeros((1080, 1920, 3), dtype=np.uint8)
        x0, y0, x1, y1 = 288, 453, 1632, 1058
        hom = ch.homography_from_court_px(court_corner_px(make_camera(), POINTS8))
        pf = extract_timing._pose_from_roi(fake, frame, x0, y0, x1, y1, 7, 50.0, "near", hom)
        self.assertIsNotNone(pf)
        self.assertEqual(len(pf.kp_px), 33)
        for i in (0, 11, 16, 27, 32):
            u, v, vis = pf.kp_px[i]
            self.assertAlmostEqual(u, x0 + fake.norm[i, 0] * (x1 - x0), places=6)
            self.assertAlmostEqual(v, y0 + fake.norm[i, 1] * (y1 - y0), places=6)
            self.assertAlmostEqual(vis, fake.vis[i])
        # the court-plane contact point is the homography image of the lowest foot landmark of that kp
        lo = max((pf.kp_px[i] for i in (28, 30, 32)), key=lambda p: p[1])
        cx, cz = hom.image_to_court(lo[0], lo[1])
        self.assertAlmostEqual(pf.r_contact_x, cx, places=6)
        self.assertAlmostEqual(pf.r_contact_z, cz, places=6)
        d = track_dump.build_track_file(META(50.0), width=1920, height=1080, near_track=[pf], far_track=[], frame_indices=[7], hom=hom)
        fr = d["players"][0]["frames"][0]
        self.assertAlmostEqual(fr["t"], 7 / 50.0)
        self.assertAlmostEqual(fr["kp"][16][0], round(pf.kp_px[16][0], 2))
        self.assertEqual(track_dump.validate_track_file(d), [])


class MarkerPose:
    """Pose model stub for --follow-roi: the 'person' is the white rectangle in the crop; like a real detector
    it only finds it when it covers a reasonable part of the crop (here >= 4 % of the area)."""

    def __init__(self) -> None:
        self.calls = 0

    def detect(self, crop):
        self.calls += 1
        m = crop[:, :, 0] > 200
        if m.mean() < 0.04:
            return None
        ys, xs = np.nonzero(m)
        h, w = m.shape
        x0, x1, y0, y1 = xs.min() / w, (xs.max() + 1) / w, ys.min() / h, (ys.max() + 1) / h
        lm = []
        for i in range(33):
            fy = 0.02 + 0.96 * (i / 32.0)  # head at the top, feet (27..32) at the bottom
            fx = 0.3 + 0.4 * ((i % 2) == 0)
            lm.append(SimpleNamespace(x=x0 + fx * (x1 - x0), y=y0 + fy * (y1 - y0), visibility=0.9))
        return lm


class TestFollowRoi(unittest.TestCase):
    def test_small_far_player_found_by_tiles_then_followed(self) -> None:
        P = make_camera()
        hom = ch.homography_from_court_px(court_corner_px(P, POINTS8))
        frame = np.zeros((1080, 1920, 3), dtype=np.uint8)
        # far player standing at court (0.5, -4.0), ~95 px tall
        u, v = project(P, (0.5, 0.0, -4.0))
        bx0, by0, bx1, by1 = int(u - 18), int(v - 95), int(u + 18), int(v)
        frame[by0:by1, bx0:bx1] = 255
        model = MarkerPose()
        # the fixed far ROI is too wide for this small figure
        fx = extract_timing._fixed_box("far", 1920, 1080)
        self.assertIsNone(extract_timing._pose_from_roi(model, frame, *fx, 0, 30.0, "far", hom))
        fol = extract_timing._RoiFollower("far")
        pf = fol.detect(model, frame, 0, 30.0, hom)
        self.assertIsNotNone(pf)
        self.assertIsNotNone(fol.box)
        # landmarks are in full-frame px on the marker; the feet map near the true court spot
        self.assertLess(abs(pf.kp_px[0][1] - (by0 + 0.02 * (by1 - by0))), 2.0)
        self.assertLess(abs(0.5 * (pf.l_contact_z + pf.r_contact_z) + 4.0), 0.3)
        # next frame: the player moved 20 px; found again in the follow box with one detector call
        frame2 = np.zeros_like(frame)
        frame2[by0:by1, bx0 + 20:bx1 + 20] = 255
        model.calls = 0
        pf2 = fol.detect(model, frame2, 1, 30.0, hom)
        self.assertIsNotNone(pf2)
        self.assertEqual(model.calls, 1)
        self.assertAlmostEqual(pf2.kp_px[1][0] - pf.kp_px[1][0], 20.0, delta=1.0)
        # old ROI-normalised fields still refer to the fixed ROI (same meaning as without --follow-roi)
        self.assertAlmostEqual(pf.pelvis_x, ((0.5 * (pf.kp_px[23][0] + pf.kp_px[24][0]) - fx[0]) / (fx[2] - fx[0]) - 0.5) * 6.1, places=6)

    def test_pose_on_the_wrong_half_is_rejected(self) -> None:
        P = make_camera()
        hom = ch.homography_from_court_px(court_corner_px(P, POINTS8))
        frame = np.zeros((1080, 1920, 3), dtype=np.uint8)
        u, v = project(P, (0.0, 0.0, 1.0))  # someone standing on the NEAR half, inside the far ROI's rows
        frame[int(v - 150):int(v), int(u - 30):int(u + 30)] = 255
        model = MarkerPose()
        self.assertIsNotNone(extract_timing._pose_from_roi(model, frame, 864, 400, 1056, 592, 0, 30.0, "far", hom))  # a far tile sees it
        fol = extract_timing._RoiFollower("far")
        self.assertIsNone(fol.detect(model, frame, 0, 30.0, hom))  # ... but its feet are on the near half
        self.assertIsNone(fol.box)
        self.assertIsNotNone(extract_timing._RoiFollower("near").detect(model, frame, 0, 30.0, hom))


class TestDumpTrackCli(unittest.TestCase):
    def run_main(self, argv, fake):
        with mock.patch.object(extract_timing, "extract_from_video_full", return_value=fake) as m:
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = extract_timing.main(argv)
        return rc, out.getvalue(), err.getvalue(), m

    def test_flag_writes_track_and_leaves_other_output_unchanged(self) -> None:
        s, f, hits, _ = rally()
        near, far = s.frames(), f.frames()
        P = make_camera()
        court = court_corner_px(P, POINTS8)
        hom = ch.homography_from_court_px(court)
        dump = {"meta": META(50.0), "width": 1920, "height": 1080, "hom": hom, "court_px": court, "near_track": near,
                "far_track": far, "live_near": near, "live_far": far, "frame_indices": list(range(len(near))), "hits": hits,
                "video_file": "/x/clip.mp4"}
        fake = {"timing": [], "footwork": [], "view_quality": "homography", "homography_rms_m": 0.0, "_dump": dump}
        with tempfile.TemporaryDirectory() as tmp:
            video = Path(tmp) / "clip.mp4"
            video.write_bytes(b"")
            base = ["--video", str(video), "--court-px", json.dumps(court), "--merge-csv", str(Path(tmp) / "t.csv"),
                    "--footwork-csv", str(Path(tmp) / "f.csv"), "--json"]
            rc0, out0, _, _ = self.run_main(base, fake)
            self.assertEqual(rc0, 0)
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ["clip.mp4"])  # nothing else written
            out_path = Path(tmp) / "sub" / "track.json"
            rc1, out1, err1, _ = self.run_main(base + ["--dump-track", str(out_path)], fake)
            self.assertEqual(rc1, 0)
            self.assertEqual(out1, out0)  # stdout summary is identical with and without the flag
            self.assertIn("track file", err1)
            d = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual(track_dump.validate_track_file(d), [])
            self.assertEqual(len(d["players"][0]["frames"]), len(near))
            self.assertTrue(any(e["type"] == "lunge_land" for e in d["events"]))
            # an extraction without per-frame data fails loudly instead of writing an empty track
            rc2, _, err2, _ = self.run_main(base + ["--dump-track", str(Path(tmp) / "t2.json")], {k: v for k, v in fake.items() if k != "_dump"})
            self.assertEqual(rc2, 1)
            self.assertIn("--dump-track", err2)

    def test_arg_default(self) -> None:
        self.assertEqual(extract_timing.build_arg_parser().parse_args(["--video", "x.mp4"]).dump_track, "")


if __name__ == "__main__":
    unittest.main()
