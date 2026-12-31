#!/usr/bin/env python3
"""
Deterministic unit tests for Stage 2 (`extract_timing.py`) and Stage 3 (`qc_filter.py`).
Runs on pure Python standard library (zero external dependencies) for local & CI verification.
"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import extract_timing  # noqa: E402
import qc_filter  # noqa: E402


class TestQcFilter(unittest.TestCase):
    def test_rejects_low_conf_occlusion_slowmo_and_outliers(self) -> None:
        base = {
            "category": "a_split",
            "event": "a2",
            "video_title": "Test Match",
            "channel": "BWF TV",
            "url": "https://www.youtube.com/watch?v=o34W2SvMj2s",
            "timestamp": "12:00+05",
            "fps": 50,
            "slowmo_factor": 1,
            "player": "Test Player",
            "gender": "M",
            "shot_type": "split_step",
            "frames": 7,  # 140 ms (valid in [40, 320])
            "view": "broadcast_rear",
            "conf": 0.88,
        }

        ok, err = qc_filter.validate_and_normalize_row(base)
        self.assertIsNone(err)
        self.assertIsNotNone(ok)
        assert ok is not None
        self.assertEqual(ok["ms"], "140")
        self.assertEqual(ok["uncertainty_ms"], "40")  # 2 frames at 50fps for broadcast_rear

        # Gate 1a: low confidence
        _, err = qc_filter.validate_and_normalize_row({**base, "conf": 0.62})
        self.assertIn("low keypoint confidence", err or "")

        # Gate 1a: occluded
        _, err = qc_filter.validate_and_normalize_row({**base, "occluded": "true"})
        self.assertIn("occluded", err or "")

        # Gate 1b: slow-motion
        _, err = qc_filter.validate_and_normalize_row({**base, "slowmo_factor": 2})
        self.assertIn("non-realtime", err or "")

        # Gate 2: physical bounds outlier (a2 = 500 ms > 320 ms)
        _, err = qc_filter.validate_and_normalize_row({**base, "frames": 25})
        self.assertIn("outside physical bounds", err or "")

    def test_idempotent_dedup_and_placeholder_preservation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "timing.csv"
            qc_filter.write_csv_rows(
                csv_path,
                [
                    {
                        "id": "V001",
                        "category": "a_split",
                        "event": "a2",
                        "video_title": "Test",
                        "channel": "BWF TV",
                        "url": "https://www.youtube.com/watch?v=o34W2SvMj2s",
                        "timestamp": "",
                        "fps": "50",
                        "slowmo_factor": "1",
                        "player": "Placeholder",
                        "gender": "W",
                        "shot_type": "split_step",
                        "frames": "",
                        "ms": "",
                        "uncertainty_ms": "",
                        "view": "broadcast_rear",
                        "notes": "待填",
                    }
                ],
            )
            cand = [
                {
                    "event": "d2",
                    "video_title": "Test",
                    "channel": "BWF TV",
                    "url": "https://www.youtube.com/watch?v=o34W2SvMj2s&t=100",
                    "timestamp": "05:10+00",
                    "fps": 50,
                    "slowmo_factor": 1,
                    "player": "Koki Watanabe",
                    "gender": "M",
                    "shot_type": "smash",
                    "frames": 6,  # 120 ms
                    "view": "broadcast_rear",
                    "conf": 0.91,
                }
            ]
            r1 = qc_filter.merge_candidates_into_csv(cand, csv_path, write=True)
            self.assertEqual(r1["accepted"], 1)
            self.assertEqual(r1["duplicates"], 0)
            self.assertTrue(r1["written"])

            # Running a second time with same candidate must be idempotent (0 accepted, 1 duplicate)
            r2 = qc_filter.merge_candidates_into_csv(cand, csv_path, write=True)
            self.assertEqual(r2["accepted"], 0)
            self.assertEqual(r2["duplicates"], 1)
            self.assertFalse(r2["written"])

            rows = qc_filter.read_csv_rows(csv_path)
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["frames"], "6")  # measured row placed before placeholder
            self.assertEqual(rows[1]["frames"], "")   # placeholder preserved


class TestExtractTimingKinematics(unittest.TestCase):
    def test_align_hit_frames_and_slowmo_filter(self) -> None:
        hits = extract_timing.align_hit_frames([50, 120], [51, 200], fps=50.0, tol_frames=2)
        self.assertEqual(len(hits), 3)
        self.assertEqual(hits[0].source, "dual")
        self.assertEqual(hits[0].frame_idx, 50)
        self.assertEqual(hits[1].source, "audio")
        self.assertEqual(hits[2].source, "visual")

        # Slow-motion energy drop in the middle
        energies = [10.0] * 25 + [1.5] * 20 + [10.0] * 25
        self.assertFalse(extract_timing.is_slowmo_or_replay(energies, 10))
        self.assertTrue(extract_timing.is_slowmo_or_replay(energies, 35))

    def test_segment_split_lunge_jump_and_overhead_pass_qc(self) -> None:
        fps = 50.0
        meta = extract_timing.VideoMeta(
            video_title="Synthetic Match",
            channel="local",
            url="local://synthetic_match.mp4",
            fps=fps,
            near_player="Player A",
            far_player="Player B",
            gender="M",
        )

        # Build 250 frames (5.0 seconds @ 50 fps) of deterministic kinematic tracks:
        #   - Frame 50: Near player hits rear-court jump smash (c1, c2, d1, d2, d3)
        #     * Far player split-steps around frame 50 -> lands at frame 56 (+120ms = a1), lifts at frame 63 (+140ms = a2)
        #   - Frame 150: Near player hits front-court net lunge (b1, b2, b3, b4, e1)
        near_track = []
        far_track = []
        for f in range(250):
            # Near player default: standing midcourt (z=3.8m)
            pz = 3.8
            ax = 0.0
            az = 3.8
            ay = 0.02
            tay = 0.02
            wy = 1.1
            arm_deg = 120.0

            # Rear-court jump smash around f=50
            if 10 <= f <= 90:
                pz = 5.0
                az = 5.0
                if 15 <= f < 30:
                    pz = 4.2 + (f - 15) * 0.06
                    az = pz
                if 30 <= f <= 62:  # airborne
                    ay = 0.30
                    tay = 0.30
                if 72 <= f <= 85:  # recovery step lift-off after landing buffer (f=63..72 => 9 frames = 180ms = c2)
                    az = 5.0 - (f - 71) * 0.05
                # Overhead wrist & arm trajectory:
                # trophy peak f=40 (d1=10f=200ms), lay-back nadir f=44 (d2=6f=120ms), hit f=50, follow-through stops f=60 (d3=10f=200ms)
                if f == 40:
                    wy = 2.0
                elif 41 <= f <= 44:
                    wy = 2.0 - (f - 40) * 0.12  # drops to 1.52 at f=44
                elif 45 <= f <= 50:
                    wy = 1.52 + (f - 44) * 0.15  # rises to 2.42 at contact f=50
                elif f > 50:
                    wy = 2.0
                if 44 <= f <= 58:
                    arm_deg = 80.0 + (f - 44) * 7.0  # fast angular velocity 350 deg/s
                elif f >= 59:
                    arm_deg = 178.0  # angular velocity drops to 0 => d3 at f=60

            # Front-court net lunge around f=150
            elif 120 <= f <= 230:
                if 125 <= f < 145:  # approaching net (b1: f=126 -> f=145 = 19 frames = 380ms)
                    pz = 3.5 - (f - 125) * 0.08
                    az = pz
                elif 145 <= f < 168:  # planted lunge stance (b2: f=145->150 = 100ms; b3: f=145->168 = 460ms)
                    pz = 1.9
                    az = 1.9
                    ay = 0.02
                elif 168 <= f <= 215:  # push-off and recover to midcourt z >= 3.2 (b4: f=168->195 = 540ms)
                    pz = 1.9 + (f - 167) * 0.05
                    az = pz
                    ay = 0.18 if f == 168 else 0.02
                # Drive / net forward swing (e1: apex f=144 -> hit f=150 = 6 frames = 120ms)
                wy = 1.0
                if 140 <= f <= 144:
                    arm_deg = 110.0 - (f - 140) * 8.0
                elif 145 <= f <= 152:
                    arm_deg = 78.0 + (f - 144) * 12.0

            near_track.append(
                extract_timing.PoseFrame(
                    frame_idx=f,
                    time_s=f / fps,
                    conf=0.92,
                    pelvis_x=0.0,
                    pelvis_z=pz,
                    pelvis_y=0.90,
                    lead_ankle_x=ax,
                    lead_ankle_z=az,
                    lead_ankle_y=ay,
                    trail_ankle_y=tay,
                    knee_angle_deg=140.0,
                    racket_wrist_y=wy,
                    racket_elbow_y=wy - 0.2,
                    racket_arm_angle_deg=arm_deg,
                )
            )

            # Far player: split step around f=50 (falling f=53..56, lands f=56 -> a1=+120ms, steps out f=63 -> a2=140ms)
            f_ay = 0.02
            f_ax = 0.0
            if 52 <= f <= 55:
                f_ay = 0.22 - (f - 52) * 0.05
            elif f == 56:
                f_ay = 0.02
            if f >= 63:
                f_ax = (f - 62) * 0.06  # 3.0 m/s horizontal step

            far_track.append(
                extract_timing.PoseFrame(
                    frame_idx=f,
                    time_s=f / fps,
                    conf=0.90,
                    pelvis_x=f_ax,
                    pelvis_z=-3.8,
                    pelvis_y=0.90,
                    lead_ankle_x=f_ax,
                    lead_ankle_z=-3.8,
                    lead_ankle_y=f_ay,
                    trail_ankle_y=0.02,
                    knee_angle_deg=145.0,
                    racket_wrist_y=1.1,
                    racket_elbow_y=0.9,
                    racket_arm_angle_deg=120.0,
                )
            )

        hits = [
            extract_timing.HitEvent(frame_idx=50, time_s=1.0, hitter="near", source="dual", conf=0.95),
            extract_timing.HitEvent(frame_idx=150, time_s=3.0, hitter="near", source="dual", conf=0.95),
        ]

        raw_rows = extract_timing.segment_events_from_tracks(near_track, far_track, hits, meta)
        events_found = {r["event"] for r in raw_rows}
        for required in ("a1", "a2", "b1", "b2", "b3", "b4", "c1", "c2", "d1", "d2", "d3", "e1"):
            self.assertIn(required, events_found, f"Missing expected event {required} in {events_found}")

        # All 12 synthetic events must pass Stage 3 QC cleanly
        with tempfile.TemporaryDirectory() as tmp:
            res = qc_filter.merge_candidates_into_csv(raw_rows, Path(tmp) / "out.csv", write=True)
            self.assertEqual(res["rejected"], 0, f"Unexpected QC rejections: {res['rejected_details']}")
            self.assertEqual(res["accepted"], len(raw_rows))


def load_tests(loader: unittest.TestLoader, tests: unittest.TestSuite, pattern: object) -> unittest.TestSuite:
    """`python3 -m unittest tools/m6-auto/test_m6_auto.py` also runs the footwork tests (numpy).
    Under `unittest discover` (pattern set) test_footwork.py is collected on its own, so skip it here."""
    if pattern is None:
        try:
            import test_footwork  # noqa: E402
        except ImportError as exc:  # numpy missing: footwork tests cannot run
            print(f"[test_m6_auto] footwork tests skipped: {exc}", file=sys.stderr)
        else:
            tests.addTests(loader.loadTestsFromModule(test_footwork))
            import test_track_dump  # noqa: E402  (video-match --dump-track, numpy only)

            tests.addTests(loader.loadTestsFromModule(test_track_dump))
    return tests


if __name__ == "__main__":
    unittest.main()
