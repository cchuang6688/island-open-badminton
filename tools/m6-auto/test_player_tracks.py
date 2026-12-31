#!/usr/bin/env python3
"""
Tests for clip_cleanup.py, the automatic court fit and player_tracks.py on rendered scenes with known truth.
The numpy-only part runs in CI; the picture part needs cv2 (and scipy for the court fit).
"""
from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import clip_cleanup as cc  # noqa: E402
import court_homography as ch  # noqa: E402
import player_tracks as pt  # noqa: E402

try:
    import cv2
    import scipy  # noqa: F401
    HAVE_CV = True
except ImportError:
    HAVE_CV = False

W, H = 874, 492


def camera(f=2340.0, pos=(-0.15, 8.7, 34.9), look=(0.0, 0.55, 0.0)):
    """Broadcast camera looking down the court; returns (RearCamera, CourtHomography)."""
    c, t = np.array(pos, float), np.array(look, float)
    fwd = (t - c) / np.linalg.norm(t - c)
    right = np.cross(fwd, [0, 1, 0])
    right /= np.linalg.norm(right)
    down = np.cross(fwd, right)
    R = np.stack([right, down, fwd])
    K = np.array([[f, 0, W / 2], [0, f, H / 2], [0, 0, 1.0]])
    P = K @ np.hstack([R, (-R @ c)[:, None]])
    G = P[:, [0, 2, 3]]
    Hi = np.linalg.inv(G)
    return ch.RearCamera(P, f, c), ch.CourtHomography(H=Hi / Hi[2, 2], rms_m=0.0, n_points=30)


class TestTiming(unittest.TestCase):
    """25 fps footage in a 30 fps file."""

    def clip(self, n=240, missed=(), early=()):
        src = np.floor(np.arange(n) * 25 / 30 + 1e-6).astype(int)
        rep = np.r_[False, np.diff(src) == 0]
        for i in missed:
            rep[i] = False
        for i in early:
            rep[i], rep[i - 1] = False, True
        return src, rep, 600 + np.arange(n) / 30

    def test_native_rate_and_grid(self):
        src, rep, t = self.clip()
        tm = cc.native_timing(t, rep, 30)
        self.assertEqual((tm.fps, tm.retimed), (25.0, True))
        np.testing.assert_array_equal(tm.index, np.arange(src[-1] + 1))
        np.testing.assert_array_equal(src[tm.keep], np.arange(src[-1] + 1))

    def test_missed_and_shifted_repeats_do_not_move_later_frames(self):
        src, _, _ = self.clip()
        reps = np.flatnonzero(np.r_[False, np.diff(src) == 0])
        _, rep, t = self.clip(missed=reps[[3, 11, 12, 20]], early=reps[[7, 30]])
        tm = cc.native_timing(t, rep, 30)
        self.assertEqual(tm.fps, 25.0)
        self.assertLessEqual(np.abs(src[tm.keep] - tm.index).max(), 0)

    def test_true_30_fps_is_left_alone(self):
        t = np.arange(200) / 30
        tm = cc.native_timing(t, np.zeros(200, bool), 30)
        self.assertEqual((tm.fps, tm.retimed, tm.repeated), (30.0, False, 0))
        rep = np.zeros(200, bool)
        rep[[40, 90, 91]] = True  # stale captures: dropped, the gap stays
        tm = cc.native_timing(t, rep, 30)
        self.assertEqual((tm.fps, tm.retimed, tm.repeated), (30.0, False, 3))
        self.assertEqual(tm.index[-1], 199)

    def test_repeats_found_in_noisy_differences(self):
        rng = np.random.default_rng(1)
        src, rep, _ = self.clip()
        d = np.where(rep, rng.uniform(0.02, 0.15, rep.size), rng.uniform(0.6, 3.0, rep.size))
        d[0] = np.nan
        np.testing.assert_array_equal(cc.repeated_frames(d), rep)
        self.assertEqual(cc.repeated_frames(np.r_[np.nan, rng.uniform(0.4, 3, 199)]).sum(), 0)


class TestFloor(unittest.TestCase):
    def setUp(self):
        self.cam, self.hom = camera()
        self.fps = 25.0

    def track(self, z, lift, x=0.5, noise=0.0, seed=3):
        """
        PoseFrames-to-be of a player at floor depth z. lift: metres off the floor, one value per frame (both
        feet) or a pair (left, right); feet: depth of each foot when it differs from z.
        """
        rng = np.random.default_rng(seed)
        out, hip = [], []
        for i, (zz, up) in enumerate(zip(z, lift)):
            p = SimpleNamespace(frame_idx=i)
            pair = up if isinstance(up, tuple) else ((up, zz), (up, zz))
            vs = []
            for s, (h, zf) in zip(("l", "r"), pair):
                u, v = self.cam.project(x, h, zf)
                v += rng.normal(0, noise) if noise else 0.0
                vs.append(v)
                fx, fz = self.hom.image_to_court(u, v)
                for part in ("ankle", "heel", "toe", "contact"):
                    setattr(p, f"{s}_{part}_x", fx)
                    setattr(p, f"{s}_{part}_z", fz)
            hu, hv = self.cam.project(x, 0.95 + (up if not isinstance(up, tuple) else 0.0), zz)
            p.pelvis_cx, p.pelvis_cz = self.hom.image_to_court(hu, 0.5 * sum(vs))
            out.append(p)
            hip.append((hu, hv))
        return out, np.array(hip), np.array([self.cam.height_px(x, zz) for zz in z])

    def fix(self, tr, hip, body, hidden=None):
        return pt.correct_floor(tr, hip, self.hom, self.fps, np.zeros((len(tr), 2), bool) if hidden is None else hidden, body)

    def jump(self, n=60, a=20, b=34, top=0.45):
        up = np.zeros(n)
        u = np.linspace(0, 1, b - a + 1)
        up[a : b + 1] = 4 * top * u * (1 - u)
        return up

    @staticmethod
    def error(tr, z):
        return max(abs(p.pelvis_cz - q) for p, q in zip(tr, z))

    def test_jump_is_bridged_at_both_ends_of_the_court(self):
        for z0, vz in ((4.5, -1.0), (-4.5, 0.8)):
            z = z0 + vz * np.arange(60) / self.fps
            tr, hip, body = self.track(z, self.jump())
            self.assertGreater(self.error(tr, z), 1.5)
            info = self.fix(tr, hip, body)
            self.assertEqual(len(info["airborne"]), 1)
            self.assertLess(self.error(tr, z), 0.2)
            self.assertIsNone(tr[27].l_contact_x)
            self.assertIsNotNone(tr[5].l_contact_x)
            kept, hip, body = self.track(z, self.jump())      # for the footfalls: same path, feet as measured
            raw = [(p.l_ankle_z, p.r_toe_z) for p in kept]
            pt.correct_floor(kept, hip, self.hom, self.fps, np.zeros((60, 2), bool), body, keep_airborne=True)
            self.assertEqual([(p.l_ankle_z, p.r_toe_z) for p in kept], raw)
            self.assertEqual([p.pelvis_cz for p in kept], [p.pelvis_cz for p in tr])

    def test_running_steps_are_not_jumps(self):
        # 3 m/s towards the camera, feet planted in turn for 7 frames, the other one swinging 0.2 m high
        n, step = 70, 7
        for z0 in (-6.0, 0.6):
            z = z0 + 0.06 * np.arange(n)          # 1.5 m/s
            lift = []
            for i in range(n):
                k, u = divmod(i, step)
                stance = z0 + 0.06 * step * (k + 0.5)
                swing = (0.2 * 4 * (u / step) * (1 - u / step), stance + 0.06 * step * (2 * u / step - 1))
                lift.append((((0.0, stance), swing) if k % 2 else (swing, (0.0, stance))))
            tr, hip, body = self.track(z, lift, noise=0.3)
            before = self.error(tr, z)
            info = self.fix(tr, hip, body)
            self.assertEqual(info["airborne"], [])
            self.assertGreaterEqual(info["steps"], 7)
            self.assertLess(self.error(tr[3:-3], z[3:-3]), 0.6 * before)
            self.assertTrue(all(p.l_contact_x is not None and p.r_contact_x is not None for p in tr))

    def test_real_run_away_and_back_is_kept(self):
        t = np.arange(75) / self.fps
        z = 4.5 - 1.2 * np.exp(-(((t - 1.5) / 0.45) ** 2))  # 1.2 m there and back within about 1.5 s
        tr, hip, body = self.track(z, np.zeros(75))
        self.assertEqual(self.fix(tr, hip, body)["airborne"], [])
        self.assertLess(self.error(tr, z), 1e-3)

    def test_lunge_away_from_the_camera_is_kept(self):
        z = np.full(60, 3.0)                      # 1.5 m forward in 0.28 s, 0.2 s on the front foot, back again
        z[20:28] = 3.0 - 1.5 * np.linspace(0, 1, 8)
        z[28:33] = 1.5
        z[33:42] = 1.5 + 1.5 * np.linspace(0, 1, 9)
        z[42:] = 3.0
        tr, hip, body = self.track(z, np.zeros(60))
        self.assertEqual(self.fix(tr, hip, body)["airborne"], [])
        self.assertLess(self.error(tr, z), 1e-3)

    def test_pixel_noise_at_the_far_end_is_not_a_jump(self):
        for seed in range(6):                     # 0.5 px is well above what is left after smoothing
            tr, hip, body = self.track(np.full(100, -5.0), np.zeros(100), noise=0.5, seed=seed)
            self.assertEqual(self.fix(tr, hip, body)["steps"], 0)

    def test_hidden_feet_use_the_hips(self):
        z = -4.0 + 0.6 * np.sin(np.arange(60) / 12)
        tr, hip, body = self.track(z, np.zeros(60))
        hidden = np.zeros((60, 2), bool)
        hidden[25:35] = True
        for i in range(25, 35):
            tr[i].pelvis_cz = tr[i].l_ankle_z = tr[i].r_ankle_z = -9.0  # nonsense from feet nobody can see
        self.assertEqual(self.fix(tr, hip, body, hidden)["hidden"], 10)
        self.assertLess(self.error(tr, z), 0.35)
        self.assertIsNone(tr[30].r_ankle_z)
        self.assertIsNotNone(tr[24].r_ankle_z)

    def test_positions_nobody_can_run_to_are_replaced(self):
        z = 3.0 + 0.8 * np.sin(np.arange(80) / 12)
        tr, hip, body = self.track(z, np.zeros(80))
        for i in range(30, 36):                   # pose on somebody else for 0.24 s
            for q in ("l_ankle_z", "r_ankle_z"):
                setattr(tr[i], q, 5.6)
        self.assertEqual(self.fix(tr, hip, body)["unreachable"], 6)
        self.assertLess(self.error(tr, z), 0.15)
        tr, hip, body = self.track(z, np.zeros(80))
        for i in range(30, 50):                   # 0.8 s: nothing to go by, better no position than a made-up one
            for q in ("l_ankle_z", "r_ankle_z"):
                setattr(tr[i], q, 8.0)
        self.fix(tr, hip, body)
        self.assertIsNone(tr[40].pelvis_cz)
        self.assertIsNotNone(tr[60].pelvis_cz)

    def test_camera_from_homography(self):
        cam = ch.camera_from_homography(self.hom, W, H)
        self.assertLess(np.abs(cam.position - self.cam.position).max(), 0.02)
        for p in ((0, 1.75, 4), (-3.05, 1.55, 0), (2, 0.9, -6)):
            self.assertLess(math.dist(cam.project(*p), self.cam.project(*p)), 0.05)


class TestPath(unittest.TestCase):
    def test_path_prefers_a_continuous_track_over_a_brighter_blip(self):
        s = np.zeros((40, 12, 20))
        for t in range(40):
            s[t, 5, 4 + t // 4] = 1.0
        s[20, 1, 18] = 2.5
        path = pt.floor_path(s)
        self.assertEqual([tuple(p) for p in path], [(5, 4 + t // 4) for t in range(40)])

    def test_mirror_is_its_own_inverse(self):
        self.assertEqual([pt.MIRROR[i] for i in pt.MIRROR], list(range(33)))


# ---------------------------------------------------------------------------
# pictures
# ---------------------------------------------------------------------------

def court_picture(cam, *, noise=2.0, seed=0):
    rng = np.random.default_rng(seed)
    img = np.zeros((H, W, 3), np.float32)
    img[:] = (150, 90, 40)                       # blue surround
    img[:150] = (30, 30, 30)
    # OpenCV draws with pixel centres at whole numbers, picture coordinates have them at .5
    quad = lambda x, z: np.array([cam.project(a, 0, b) for a, b in ((-x, -z), (x, -z), (x, z), (-x, z))]) - 0.5  # noqa: E731
    cv2.fillConvexPoly(img, np.round(quad(3.8, 7.6) * 16).astype(np.int32), (110, 130, 60), cv2.LINE_AA, 4)
    for a, b in ch.court_lines():                # 4 cm lines
        d = np.array(b, float) - a
        n = np.array([-d[1], d[0]]) / np.linalg.norm(d) * 0.02
        p = [cam.project(q[0], 0, q[1]) for q in (a + n, b + n, b - n, a - n)]
        cv2.fillConvexPoly(img, np.round((np.array(p) - 0.5) * 16).astype(np.int32), (235, 240, 240), cv2.LINE_AA, 4)
    for x in np.linspace(-0.9, 0.9, 7):          # lettering at the net
        u, v = cam.project(x, 0, 0.6)
        cv2.rectangle(img, (int(u) - 6, int(v) - 5), (int(u) + 6, int(v) + 5), (240, 240, 240), 2)
    return np.clip(cv2.GaussianBlur(img, (3, 3), 0) + rng.normal(0, noise, img.shape), 0, 255).astype(np.uint8)


def person(img, cam, x, z, shirt, mask=None, up=0.0):
    k = cam.height_px(x, z) / 1.75
    pt_ = lambda dx, y: tuple(int(round(v)) for v in (cam.project(x, up, z)[0] + dx * k, cam.project(x, up, z)[1] - y * k))  # noqa: E731
    parts = [(cv2.line, (pt_(-0.12, 0.85), pt_(-0.2, 0.0)), (120, 150, 200), 0.13), (cv2.line, (pt_(0.12, 0.85), pt_(0.2, 0.0)), (120, 150, 200), 0.13),
             (cv2.line, (pt_(0, 0.75), pt_(0, 0.95)), (40, 40, 40), 0.36), (cv2.line, (pt_(0, 0.98), pt_(0, 1.38)), shirt, 0.38),
             (cv2.line, (pt_(0, 1.62), pt_(0, 1.65)), (30, 30, 40), 0.2)]
    for fn, (a, b), col, wd in parts:
        fn(img, a, b, col, max(1, int(wd * k)), cv2.LINE_AA)
        if mask is not None:
            fn(mask, a, b, 1, max(1, int(wd * k)))


@unittest.skipUnless(HAVE_CV, "cv2 / scipy not installed")
class TestCourtFit(unittest.TestCase):
    def test_exact_on_three_cameras(self):
        for i, kw in enumerate(({}, {"f": 1700.0, "pos": (-0.4, 6.8, 25.6)}, {"f": 2680.0, "pos": (0.5, 12.4, 44.8), "look": (0.6, 0.4, 0.0)})):
            cam, hom = camera(**kw)
            fit = ch.fit_court_homography(court_picture(cam, seed=i))
            self.assertIsNotNone(fit, kw)
            err = [math.dist(fit.hom.court_to_image(*p), hom.court_to_image(*p)) for p in ch.COURT_POINTS.values()]
            self.assertLess(max(err), 0.5, kw)
            self.assertEqual(fit.lines_ok, 12)

    def test_players_on_the_lines_do_not_matter(self):
        cam, hom = camera()
        img = court_picture(cam)
        person(img, cam, 0.1, 4.0, (40, 40, 210))
        person(img, cam, -2.4, -5.9, (60, 220, 220))
        fit = ch.fit_court_homography(img)
        self.assertLess(max(math.dist(fit.hom.court_to_image(*p), hom.court_to_image(*p)) for p in ch.COURT_POINTS.values()), 0.8)

    def test_no_fit_without_a_court(self):
        rng = np.random.default_rng(0)
        self.assertIsNone(ch.fit_court_homography(rng.integers(0, 255, (H, W, 3), np.uint8).astype(np.uint8)))
        cam, _ = camera()
        img = court_picture(cam)
        img[:, : W // 2] = (110, 130, 60)          # half of the lines are missing
        self.assertIsNone(ch.fit_court_homography(img))


@unittest.skipUnless(HAVE_CV, "cv2 / scipy not installed")
class TestSeparation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cam, _ = camera()
        n = 60
        bg = court_picture(cls.cam, noise=0)
        rng = np.random.default_rng(5)
        t = np.arange(n)
        # the near player crosses in front of the far one; the line judge behind the baseline keeps waving
        cls.near = np.stack([-1.6 + 3.2 * t / (n - 1), np.full(n, 2.6)], 1)
        cls.far = np.stack([1.5 - 2.8 * t / (n - 1), -4.5 + 0.8 * np.sin(t / 9)], 1)
        frames, cls.truth = [], {"near": [], "far": []}
        for i in range(n):
            img = bg.copy()
            person(img, cls.cam, 2.6 + 0.15 * (i % 2), -9.0, (30, 30, 30))
            mf, mn = np.zeros((H, W), np.uint8), np.zeros((H, W), np.uint8)
            person(img, cls.cam, *cls.far[i], (60, 220, 220), mf)
            person(img, cls.cam, *cls.near[i], (40, 40, 210), mn)
            mf[mn > 0] = 0
            cls.truth["near"].append(mn > 0)
            cls.truth["far"].append(mf > 0)
            frames.append(np.clip(img + rng.normal(0, 2, img.shape), 0, 255).astype(np.uint8))
        cls.frames = np.stack(frames)
        cls.sep = pt.separate(cls.frames, cc.median_background(frames), cls.cam)

    def test_positions(self):
        for side, xz in (("near", self.near), ("far", self.far)):
            u = np.array([self.cam.project(x, 0, z)[0] for x, z in xz])
            v = np.array([self.cam.project(x, 0, z)[1] for x, z in xz])
            b = self.sep.boxes[side]
            self.assertLess(np.abs(b.cx - u).max(), 0.16 * b.hp.mean(), side)
            self.assertLess(np.median(np.abs(b.foot - v)), 0.08 * b.hp.mean(), side)

    def test_masks_belong_to_the_right_player(self):
        for side in pt.SIDES:
            iou = []
            for m, q in zip(self.sep.masks[side], self.truth[side]):
                if q.sum() > 300:
                    iou.append((m & q).sum() / (m | q).sum())
            self.assertGreater(np.median(iou), 0.8, side)
            self.assertGreater(min(iou), 0.5, side)

    def test_wider_pictures_give_the_same_answer(self):
        big = np.stack([cv2.resize(f, (2 * W, 2 * H), interpolation=cv2.INTER_LINEAR) for f in self.frames[:30]])
        sep = pt.separate(big, cc.median_background(list(big)), self.cam.scaled(2.0))
        self.assertEqual(sep.masks["near"].shape[1:], (2 * H, 2 * W))
        u = np.array([self.cam.project(x, 0, z)[0] for x, z in self.near[:30]])
        self.assertLess(np.abs(sep.boxes["near"].cx / 2 - u).max(), 0.16 * 125)


class TestHiddenFeet(unittest.TestCase):
    def test_leg_squeezed_above_the_player_in_front(self):
        hp, T = 100.0, 3
        K = np.zeros((T, 33, 3))
        K[:, :, 2] = 0.9
        for j, x in ((23, 95), (24, 105)):
            K[:, j, :2] = (x, 100)
            K[0, j + 2, :2], K[0, j + 4, :2] = (x, 124), (x, 148)        # whole leg
            K[1:, j + 2, :2], K[1:, j + 4, :2] = (x, 112), (x, 122)      # fitted into half of it
        own, other = np.zeros((T, 200, 200), bool), np.zeros((T, 200, 200), bool)
        own[:, 40:160, 80:120] = True
        other[:2, 130:200, 80:120] = True         # player in front: covers the floor under the hips
        own[:2, 130:, :] = False
        other[0] = False
        own[0, 40:160, 80:120] = True
        box = SimpleNamespace(hp=np.full(T, hp))
        sep = SimpleNamespace(masks={"far": own, "near": other}, boxes={"far": box, "near": box})
        np.testing.assert_array_equal(pt.hidden_feet(K, sep, "far"), [[False, False], [True, True], [False, False]])


@unittest.skipUnless(HAVE_CV, "cv2 / scipy not installed")
class TestClip(unittest.TestCase):
    def test_cut_off_pictures_are_padded_back(self):
        cam, _ = camera()
        rng = np.random.default_rng(2)
        page = court_picture(cam)
        page[:140] = cv2.resize(rng.integers(0, 255, (35, 218, 3), np.uint8).astype(np.uint8), (W, 140))  # detail to match on
        small = cv2.resize(page, (830, 467), interpolation=cv2.INTER_AREA)
        cut = page[12 : 12 + 467, 8 : 8 + 830]     # same clip rectangle after the player grew
        g = [cv2.cvtColor(np.clip(f + rng.normal(0, 1.5, f.shape), 0, 255).astype(np.uint8), cv2.COLOR_BGR2GRAY) for f in [small] * 2 + [cut] * 12]
        lay = cc.find_layout_change(g)
        self.assertIsNotNone(lay)
        self.assertEqual(lay.first, 2)
        self.assertLessEqual(max(abs(a - b) for a, b in zip(lay.pad, (8, 12, W - 838, H - 479))), 1)
        self.assertEqual(cc.pad_even(cut, lay.pad).shape[0] % 2, 0)
        self.assertIsNone(cc.find_layout_change(g[2:]))

    def test_slow_zoom_is_not_a_fixed_camera(self):
        clip = [court_picture(camera(f=2000.0 * (1 + 0.004 * i))[0], noise=1.5, seed=i) for i in range(60)]
        self.assertEqual(cc.rear_shots(clip, lambda f: True, 25.0), [])

    def test_shots_split_at_cuts_and_moving_cameras_are_left_out(self):
        cam, _ = camera()
        rng = np.random.default_rng(4)
        a, b = court_picture(cam), court_picture(camera(f=1700.0, pos=(-0.4, 6.8, 25.6))[0])
        pan = [np.roll(a, 4 * i, axis=1) for i in range(50)]
        clip = [a] * 60 + [b] * 45 + pan
        clip = [np.clip(f + rng.normal(0, 1.5, f.shape), 0, 255).astype(np.uint8) for f in clip]
        shots = [(s.a, s.b) for s in cc.rear_shots(clip, lambda f: True, 25.0)]
        self.assertEqual(shots[0][0], 0)
        self.assertLessEqual(abs(shots[0][1] - 60), 4)
        self.assertIn((60, 105), shots)
        self.assertTrue(all(q <= 109 for _, q in shots), shots)


@unittest.skipUnless(HAVE_CV, "cv2 / scipy not installed")
class TestExtractorGlue(unittest.TestCase):
    def setUp(self):
        import extract_timing
        self.et = extract_timing

    def test_parse_hits(self):
        hits = self.et.parse_hits("near:1.96, far:1.12")
        self.assertEqual([(h.hitter, h.time_s, h.source) for h in hits], [("far", 1.12, "manual"), ("near", 1.96, "manual")])
        for bad in ("left:1", "near", "near:x"):
            with self.assertRaises(ValueError):
                self.et.parse_hits(bad)

    def test_dump_track_turns_separation_on_and_can_be_overruled(self):
        fake = {"timing": [], "footwork": [], "_dump": None}
        for extra, want in ((["--dump-track", "/nonexistent/x.json"], True), ([], False), (["--separate-players"], True),
                            (["--dump-track", "/nonexistent/x.json", "--no-separate-players"], False)):
            with mock.patch.object(self.et, "extract_from_frames_manifest_full", return_value=fake) as m, \
                    mock.patch.object(self.et.qc_filter, "merge_candidates_into_csv", return_value={"accepted": 0, "duplicates": 0, "rejected": 0, "written": False}), \
                    mock.patch.object(self.et, "dump_track_from_result", return_value=1), mock.patch("builtins.print"):
                self.assertEqual(self.et.main(["--frames-manifest", __file__, "--no-footwork", *extra]), 0)
            self.assertEqual(bool(m.call_args.kwargs.get("separate")), want, extra)

    def test_odd_picture_sizes(self):
        """Captures are 873 x 491: the frames are padded to an even size, and the background with them."""
        cam, _ = camera()
        clip = []
        for i in range(45):
            img = court_picture(cam, seed=i)
            person(img, cam, -1.5 + 0.06 * i, 3.0, (40, 40, 210))
            person(img, cam, 1.5 - 0.06 * i, -4.0, (60, 220, 220))
            clip.append(img[:491, :873])
        seen = {}

        def stop(stack, sep, *a, **k):
            seen["shapes"] = {stack.shape[1:3], sep.masks["near"].shape[1:], sep.background.shape[:2]}
            raise InterruptedError

        with mock.patch.object(pt, "pose_passes", stop), mock.patch.object(self.et, "is_broadcast_rear_frame", lambda f: True), \
                mock.patch.object(self.et, "_ensure_pose_task_model", lambda: "x"), mock.patch("builtins.print"), self.assertRaises(InterruptedError):
            self.et.extract_players(clip, [i / 25 for i in range(45)], 25.0, self.et.VideoMeta("t", "c", "u", 25.0, "a", "b", "M"))
        self.assertEqual(seen["shapes"], {(492, 874)})

    def test_no_rear_view_is_reported(self):
        frames = [np.zeros((H, W, 3), np.uint8)] * 60
        with self.assertRaisesRegex(RuntimeError, "behind the court"):
            self.et.extract_players(frames, [i / 25 for i in range(60)], 25.0, self.et.VideoMeta("t", "c", "u", 25.0, "a", "b", "M"))


if __name__ == "__main__":
    unittest.main()
