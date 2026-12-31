#!/usr/bin/env python3
"""
Video-match self-test, step 2: ground truth helpers and the comparison report.

  court-px  truth.json --view tv [--names a,b,..] -> court points (true projection) for --court-px
  gt-track  truth.json --view tv -o gt_track.json -> TrackFile v1 built from the ground truth (perfect track:
            projected game joints in BlazePose order, true court positions, true foot plants)
  compare   truth.json track.json --view tv [-o report.json]
            -> landmark pixel error per joint group (and per animation state), court-plane pelvis / ankle
               error (cm), step event timing error (ms), homography error

truth.json comes from tools/videomatch/render-selftest.mjs, track.json from
tools/m6-auto/extract_timing.py --dump-track. Needs numpy only (and tools/m6-auto on the path).
No generative AI / LLM APIs are called anywhere in this module.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

M6 = Path(__file__).resolve().parent.parent / "m6-auto"
if str(M6) not in sys.path:
    sys.path.insert(0, str(M6))
import court_homography as ch  # noqa: E402

# game joint -> BlazePose landmark index (the ones with a real counterpart)
JOINT_TO_BP: Dict[str, int] = {
    "head": 0, "lShoulder": 11, "rShoulder": 12, "lElbow": 13, "rElbow": 14, "lHand": 15, "rWrist": 16,
    "lHip": 23, "rHip": 24, "lKnee": 25, "rKnee": 26, "lAnkle": 27, "rAnkle": 28,
}
GROUPS: Dict[str, Tuple[str, ...]] = {
    "head (game head centre vs nose)": ("head",),
    "shoulders": ("lShoulder", "rShoulder"),
    "elbows": ("lElbow", "rElbow"),
    "wrists": ("lHand", "rWrist"),
    "hips": ("lHip", "rHip"),
    "knees": ("lKnee", "rKnee"),
    "ankles": ("lAnkle", "rAnkle"),
}
LIMBS = ("lShoulder", "rShoulder", "lElbow", "rElbow", "lHand", "rWrist", "lHip", "rHip", "lKnee", "rKnee", "lAnkle", "rAnkle")
MIRROR = {"lShoulder": "rShoulder", "lElbow": "rElbow", "lHand": "rWrist", "lHip": "rHip", "lKnee": "rKnee", "lAnkle": "rAnkle"}
MIRROR.update({v: k for k, v in list(MIRROR.items())})


def load(p: str) -> Dict[str, Any]:
    return json.loads(Path(p).read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# camera
# ---------------------------------------------------------------------------

def camera_matrix(cam: Dict[str, Any]) -> np.ndarray:
    """3x4 world -> image pixel projection from the three.js view / projection matrices (column-major)."""
    V = np.asarray(cam["viewMatrix"], float).reshape(4, 4).T
    P = np.asarray(cam["projectionMatrix"], float).reshape(4, 4).T
    W, H = float(cam["width"]), float(cam["height"])
    A = np.array([[W / 2, 0, 0, W / 2], [0, -H / 2, 0, H / 2], [0, 0, 0, 1.0]])  # clip (x, y, z, w) -> (u w, v w, w)
    return A @ P @ V


def project(M: np.ndarray, X: Sequence[float]) -> Tuple[float, float]:
    p = M @ np.array([X[0], X[1], X[2], 1.0])
    return float(p[0] / p[2]), float(p[1] / p[2])


def court_to_image_true(M: np.ndarray) -> np.ndarray:
    Hc = M[:, [0, 2, 3]]
    return Hc / Hc[2, 2]


def view_camera(truth: Dict[str, Any], view: str) -> Dict[str, Any]:
    return truth["views"][view]["camera"]


def visible_court_points(truth: Dict[str, Any], view: str, names: Optional[Sequence[str]] = None, margin: float = 4.0) -> Dict[str, List[float]]:
    cam = view_camera(truth, view)
    M = camera_matrix(cam)
    W, H = cam["width"], cam["height"]
    out: Dict[str, List[float]] = {}
    for name in names or [n for n in ch.COURT_POINTS if n not in ("near_left", "near_right", "far_left", "far_right")]:
        x, z = ch.COURT_POINTS[name]
        u, v = project(M, (x, 0.0, z))
        if margin <= u <= W - 1 - margin and margin <= v <= H - 1 - margin:
            out[name] = [round(u, 2), round(v, 2)]
    return out


# the 8 points a person would click on a TV frame: 4 outer corners + short service line ends + 2 T's
DEFAULT_CLICK = ["near_baseline_left_doubles", "near_baseline_right_doubles", "far_baseline_left_doubles", "far_baseline_right_doubles",
                 "near_short_service_left_doubles", "near_short_service_right_doubles", "far_short_service_centre", "near_short_service_centre"]


# ---------------------------------------------------------------------------
# ground-truth events
# ---------------------------------------------------------------------------

def truth_plants(truth: Dict[str, Any], k: int) -> List[Dict[str, Any]]:
    """Foot plant / lift events of player k from the rig's `locked` flag (first frame has no event)."""
    fps = truth["fps"]
    ev: List[Dict[str, Any]] = []
    fr = truth["frames"]
    for foot, key in (("L", "l"), ("R", "r")):
        prev = None
        off: Optional[Dict[str, Any]] = None
        for i, f in enumerate(fr):
            lk = bool(f["players"][k]["feet"][key]["locked"])
            if prev is not None and lk != prev:
                sole = f["players"][k]["feet"][key]["sole"]
                e = {"t": i / fps, "type": "step_land" if lk else "step_off", "foot": foot, "x": sole["x"], "z": sole["z"]}
                if lk and off is not None:
                    # swing length lift-off -> touchdown (both events of this swing carry it)
                    e["swing_m"] = off["swing_m"] = math.hypot(e["x"] - off["x"], e["z"] - off["z"])
                off = e if not lk else None
                ev.append(e)
            prev = lk
    # stance duration (touchdown -> next lift-off of the same foot) on both events of that stance
    for foot in ("L", "R"):
        fe = [e for e in ev if e["foot"] == foot]
        for a, b in zip(fe, fe[1:]):
            if a["type"] == "step_land" and b["type"] == "step_off":
                a["stance_s"] = b["stance_s"] = b["t"] - a["t"]
    return sorted(ev, key=lambda e: e["t"])


def contact_stats(truth: Dict[str, Any], k: int) -> Dict[str, Any]:
    """Rig foot contacts of player k: stance / swing durations and the share of frames with no foot
    planted, per animation state (ground truth only, no video involved)."""
    fps = truth["fps"]
    ev = truth_plants(truth, k)
    stance = [e["stance_s"] for e in ev if e["type"] == "step_land" and "stance_s" in e]
    swing: List[float] = []
    for foot in ("L", "R"):
        fe = [e for e in ev if e["foot"] == foot]
        swing += [b["t"] - a["t"] for a, b in zip(fe, fe[1:]) if a["type"] == "step_off" and b["type"] == "step_land"]
    per: Dict[str, Dict[str, int]] = {}
    for f in truth["frames"]:
        pl = f["players"][k]
        r = per.setdefault(pl["state"], {"frames": 0, "no_foot": 0, "one_foot": 0})
        n = int(bool(pl["feet"]["l"]["locked"])) + int(bool(pl["feet"]["r"]["locked"]))
        r["frames"] += 1
        r["no_foot"] += int(n == 0)
        r["one_foot"] += int(n == 1)
    ms = lambda a: _stats(a, 1000.0)  # noqa: E731
    return {
        "stance_ms": ms(stance), "swing_ms": ms(swing),
        "stances_under_100ms": int(sum(1 for x in stance if x < 0.1 - 1e-6)), "stances": len(stance),
        "per_state_pct": {st: {"frames": r["frames"], "no_foot_planted_pct": round(100 * r["no_foot"] / r["frames"], 1),
                               "one_foot_pct": round(100 * r["one_foot"] / r["frames"], 1)} for st, r in sorted(per.items(), key=lambda kv: -kv[1]["frames"])},
        "fps_note": f"contacts sampled at {fps} fps (1 frame = {1000 / fps:.0f} ms)",
    }


def match_events(true_ev: Sequence[Dict[str, Any]], got: Sequence[Dict[str, Any]], typ: str, tol: float = 0.15) -> Dict[str, Any]:
    tr = [e for e in true_ev if e["type"] == typ]
    gt = [e for e in got if e["type"] == typ]
    used = set()
    errs: List[float] = []
    dist: List[float] = []
    for e in tr:
        best = None
        for j, g in enumerate(gt):
            if j in used or g.get("foot") != e["foot"]:
                continue
            d = g["t"] - e["t"]
            if abs(d) <= tol and (best is None or abs(d) < abs(best[1])):
                best = (j, d)
        if best is not None:
            used.add(best[0])
            errs.append(best[1])
            g = gt[best[0]]
            if "x" in g and "x" in e:
                dist.append(math.hypot(g["x"] - e["x"], g["z"] - e["z"]))
    a = np.abs(np.asarray(errs)) * 1000 if errs else np.zeros(0)
    return {
        "true": len(tr), "found": len(gt), "matched": len(errs), "missed": len(tr) - len(errs), "extra": len(gt) - len(errs),
        "mean_abs_ms": round(float(a.mean()), 1) if a.size else None,
        "median_abs_ms": round(float(np.median(a)), 1) if a.size else None,
        "bias_ms": round(float(np.mean(errs) * 1000), 1) if errs else None,
        "landing_point_err_cm_median": round(float(np.median(dist)) * 100, 1) if dist else None,
    }


# ---------------------------------------------------------------------------
# gt-track
# ---------------------------------------------------------------------------

def gt_track(truth: Dict[str, Any], view: str) -> Dict[str, Any]:
    cam = view_camera(truth, view)
    M = camera_matrix(cam)
    fps = truth["fps"]
    players = []
    for k, side in enumerate(("near", "far")):
        frames = []
        for i, f in enumerate(truth["frames"]):
            pl = f["players"][k]
            j = pl["joints"]
            pr = {n: project(M, (q["x"], q["y"], q["z"])) for n, q in j.items()}
            kp: List[List[float]] = [[0.0, 0.0, 0.0] for _ in range(33)]
            for n, idx in JOINT_TO_BP.items():
                kp[idx] = [round(pr[n][0], 2), round(pr[n][1], 2), 1.0]
            for idx in range(1, 11):  # eyes, ears, mouth: head centre (no face in the game rig)
                kp[idx] = [kp[0][0], kp[0][1], 0.5]
            for idx in (17, 19, 21):
                kp[idx] = [kp[15][0], kp[15][1], 0.5]
            for idx in (18, 20, 22):
                kp[idx] = [kp[16][0], kp[16][1], 0.5]
            for idx, n in ((29, "lSole"), (31, "lSole"), (30, "rSole"), (32, "rSole")):
                kp[idx] = [round(pr[n][0], 2), round(pr[n][1], 2), 0.8]
            r4 = lambda q: [round(q["x"], 4), round(q["z"], 4)]  # noqa: E731
            frames.append({"t": round(i / fps, 5), "conf": 1.0, "kp": kp, "pelvis": r4(pl["pelvis"]), "lAnkle": r4(j["lAnkle"]),
                           "rAnkle": r4(j["rAnkle"]), "lContact": r4(j["lSole"]), "rContact": r4(j["rSole"])})
        players.append({"id": side, "side": side, "frames": frames})
    events = []
    for k, side in enumerate(("near", "far")):
        for e in truth_plants(truth, k):
            events.append({"t": round(e["t"], 4), "player": side, "type": e["type"], "foot": e["foot"], "x": round(e["x"], 3), "z": round(e["z"], 3)})
    events.sort(key=lambda e: (e["t"], e["type"]))
    Hc = court_to_image_true(M)
    cpx = [{"name": n, "u": uv[0], "v": uv[1]} for n, uv in visible_court_points(truth, view).items()]
    return {
        "format": "island-video-track", "version": 1,
        "video": {"file": truth["views"][view]["video"], "fps": fps, "width": cam["width"], "height": cam["height"],
                  "title": f"game render ({view} camera), ground truth"},
        "court_px": cpx, "homography": Hc.tolist(), "players": players, "events": events,
        "notes": "GROUND TRUTH from the game (not an extraction): kp = projected rig joints in BlazePose order (face points = head "
                 "centre, heel/toe = sole marker); contact = sole marker; events = rig foot lock changes",
    }


# ---------------------------------------------------------------------------
# compare
# ---------------------------------------------------------------------------

def _stats(a: Sequence[float], scale: float = 1.0) -> Dict[str, Any]:
    x = np.asarray([v for v in a if v is not None and math.isfinite(v)], float) * scale
    if not x.size:
        return {"n": 0}
    return {"n": int(x.size), "median": round(float(np.median(x)), 1), "mean": round(float(x.mean()), 1), "p90": round(float(np.percentile(x, 90)), 1)}


def compare(truth: Dict[str, Any], track: Dict[str, Any], view: str) -> Dict[str, Any]:
    cam = view_camera(truth, view)
    M = camera_matrix(cam)
    fps = truth["fps"]
    rep: Dict[str, Any] = {"view": view, "frames": len(truth["frames"]), "track_notes": track.get("notes", "")}
    # ---- homography ----
    Ht = court_to_image_true(M)
    if track.get("homography"):
        He = np.asarray(track["homography"], float)
        img_err, crt_err = [], []
        He_inv = np.linalg.inv(He)
        for x in np.linspace(-3.05, 3.05, 7):
            for z in np.linspace(-6.7, 6.7, 15):
                pt, pe = Ht @ [x, z, 1.0], He @ [x, z, 1.0]
                ut, vt = pt[0] / pt[2], pt[1] / pt[2]
                img_err.append(math.hypot(pe[0] / pe[2] - ut, pe[1] / pe[2] - vt))
                q = He_inv @ [ut, vt, 1.0]
                crt_err.append(math.hypot(q[0] / q[2] - x, q[1] / q[2] - z))
        rep["homography"] = {"image_px": _stats(img_err), "court_cm": _stats(crt_err, 100.0),
                             "near_half_court_cm": _stats([e for e, (zz) in zip(crt_err, [z for x in range(7) for z in np.linspace(-6.7, 6.7, 15)]) if zz > 0], 100.0)}
    else:
        rep["homography"] = None
    # ---- per player ----
    tracks = {p["side"]: p for p in track["players"]}
    for k, side in enumerate(("near", "far")):
        tp = tracks.get(side)
        if tp is None:
            continue
        by_t = {round(fr["t"] * fps): fr for fr in tp["frames"]}
        grp_err: Dict[str, List[float]] = {g: [] for g in GROUPS}
        rel_err: List[float] = []
        state_rows: Dict[str, Dict[str, List[float]]] = {}
        pel, lank, rank, lcon, rcon = [], [], [], [], []
        swaps = 0
        found = 0
        for i, f in enumerate(truth["frames"]):
            pl = f["players"][k]
            st = pl["state"]
            srow = state_rows.setdefault(st, {"frames": [], "found": [], "conf": [], "limb_px": [], "limb_rel": []})
            srow["frames"].append(1)
            fr = by_t.get(i)
            kp = fr.get("kp") if fr else None
            if not kp:
                srow["found"].append(0)
                continue
            found += 1
            srow["found"].append(1)
            srow["conf"].append(fr["conf"])
            proj = f["proj"][view][k]
            # stature in px: head to lower ankle
            hu, hv = proj["head"][:2]
            av = max(proj["lAnkle"][1], proj["rAnkle"][1])
            stature_px = max(1.0, av - hv) / 0.84
            e = {n: math.hypot(kp[idx][0] - proj[n][0], kp[idx][1] - proj[n][1]) for n, idx in JOINT_TO_BP.items()}
            e_sw = {n: math.hypot(kp[JOINT_TO_BP[MIRROR[n]]][0] - proj[n][0], kp[JOINT_TO_BP[MIRROR[n]]][1] - proj[n][1]) for n in LIMBS}
            if np.mean([e_sw[n] for n in LIMBS]) < 0.6 * np.mean([e[n] for n in LIMBS]):
                swaps += 1
            for g, js in GROUPS.items():
                grp_err[g] += [e[j] for j in js]
            le = float(np.mean([e[n] for n in LIMBS]))
            rel_err.append(le / stature_px)
            srow["limb_px"].append(le)
            srow["limb_rel"].append(le / stature_px)
            j = pl["joints"]
            if fr.get("pelvis"):
                pel.append(math.hypot(fr["pelvis"][0] - pl["pelvis"]["x"], fr["pelvis"][1] - pl["pelvis"]["z"]))
            for key, arr, jn in (("lAnkle", lank, "lAnkle"), ("rAnkle", rank, "rAnkle"), ("lContact", lcon, "lSole"), ("rContact", rcon, "rSole")):
                if fr.get(key):
                    arr.append(math.hypot(fr[key][0] - j[jn]["x"], fr[key][1] - j[jn]["z"]))
        n = len(truth["frames"])
        pr: Dict[str, Any] = {
            "detected_frames": found, "detected_pct": round(100 * found / max(1, n), 1),
            "left_right_swapped_frames": swaps,
            "landmark_px": {g: _stats(v) for g, v in grp_err.items()},
            "limb_err_pct_of_height": _stats(rel_err, 100.0),
            "court_cm": {"pelvis": _stats(pel, 100.0), "ankles": _stats(lank + rank, 100.0), "contact_vs_sole": _stats(lcon + rcon, 100.0)},
            "per_state": {},
        }
        for st, r in sorted(state_rows.items(), key=lambda kv: -len(kv[1]["frames"])):
            pr["per_state"][st] = {
                "frames": len(r["frames"]), "detected_pct": round(100 * float(np.mean(r["found"])), 1),
                "mean_conf": round(float(np.mean(r["conf"])), 3) if r["conf"] else None,
                "limb_px_median": round(float(np.median(r["limb_px"])), 1) if r["limb_px"] else None,
                "limb_pct_height_median": round(100 * float(np.median(r["limb_rel"])), 1) if r["limb_rel"] else None,
            }
        tev = truth_plants(truth, k)
        got = [e for e in track.get("events", []) if e.get("player") == side]
        big = [e for e in tev if e.get("swing_m", 0.0) >= 0.15]
        long_st = [e for e in tev if e.get("stance_s", 0.0) >= 0.1 - 1e-6]
        pr["events"] = {"step_land": match_events(tev, got, "step_land"), "step_off": match_events(tev, got, "step_off"),
                        "step_land_swing_ge_15cm": match_events(big, got, "step_land"),
                        "step_off_swing_ge_15cm": match_events(big, got, "step_off"),
                        "step_land_stance_ge_100ms": match_events(long_st, got, "step_land"),
                        "step_off_stance_ge_100ms": match_events(long_st, got, "step_off"),
                        "other_found": sorted({e["type"] for e in got} - {"step_land", "step_off"})}
        pr["truth_contacts"] = contact_stats(truth, k)
        rep[side] = pr
    return rep


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("court-px")
    a.add_argument("truth")
    a.add_argument("--view", default="tv")
    a.add_argument("--names", default=",".join(DEFAULT_CLICK), help="comma list, or 'all' for every visible standard point")
    a.add_argument("-o", "--out", default="")
    b = sub.add_parser("gt-track")
    b.add_argument("truth")
    b.add_argument("--view", default="tv")
    b.add_argument("-o", "--out", required=True)
    c = sub.add_parser("compare")
    c.add_argument("truth")
    c.add_argument("track")
    c.add_argument("--view", default="tv")
    c.add_argument("-o", "--out", default="")
    args = ap.parse_args(argv)
    truth = load(args.truth)
    if args.cmd == "court-px":
        names = None if args.names == "all" else [s.strip() for s in args.names.split(",") if s.strip()]
        pts = visible_court_points(truth, args.view, names)
        s = json.dumps(pts)
        if args.out:
            Path(args.out).write_text(s, encoding="utf-8")
        print(s)
    elif args.cmd == "gt-track":
        Path(args.out).write_text(json.dumps(gt_track(truth, args.view), separators=(",", ":")), encoding="utf-8")
    else:
        rep = compare(truth, load(args.track), args.view)
        s = json.dumps(rep, ensure_ascii=False, indent=1)
        if args.out:
            Path(args.out).write_text(s, encoding="utf-8")
        print(s)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
