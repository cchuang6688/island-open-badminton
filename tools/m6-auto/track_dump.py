#!/usr/bin/env python3
"""
Video-match track file (TrackFile v1, src/debug/videomatch/types.ts) from the extractor's per-frame tracks.

Used by `extract_timing.py --dump-track OUT.json`; pure numpy (no cv2 / mediapipe) so it is unit-tested on
synthetic tracks. Layout:

  {"format": "island-video-track", "version": 1,
   "video": {file, fps, width, height, title?, url?},
   "court_px": [{name, u, v}, ...]       the given --court-px / manifest points, or for an automatically
                                         detected homography the standard court points projected through
                                         it that fall inside the frame
   "homography": [[...], [...], [...]]   court (x, z, 1) -> image (u, v, w), row-major, H[2][2] = 1
   "players": [{id, side, gender, frames: [{t, conf, kp, pelvis, lAnkle, rAnkle, lContact, rContact}]}],
   "events": [{t, player, type, foot?, x?, z?}], "notes": "..."}

Every processed frame index gets one entry per player (kp = null when no pose was found), so the frames
are on the video's own frame grid: t = frame_idx / fps. kp are the 33 BlazePose landmarks in full-frame
pixels [u, v, visibility]. Court points are metres (x, z) through the ground-plane homography and null
without one (the old ROI approximation is not written: it is not a court measurement).

No generative AI / LLM APIs are called anywhere in this module.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence

import numpy as np

import court_homography as ch
import footwork_kinematics as fk

FORMAT = "island-video-track"
VERSION = 1
# names in COURT_POINTS that duplicate another point (written once, under the long name)
_ALIASES = {"near_left", "near_right", "far_left", "far_right"}


def _name_for_court(xz: Sequence[float], tol: float = 0.01) -> Optional[str]:
    best = None
    for name, (x, z) in ch.COURT_POINTS.items():
        if name in _ALIASES:
            continue
        d = math.hypot(x - float(xz[0]), z - float(xz[1]))
        if d <= tol and (best is None or d < best[0]):
            best = (d, name)
    return best[1] if best else None


def court_px_list(court_px: Any) -> List[Dict[str, Any]]:
    """Any accepted --court-px form -> [{name, u, v}]. Entries given only by court coordinates get the
    matching standard name (within 1 cm); others are dropped (the video-match shell needs names)."""
    if court_px is None:
        return []
    court_px = ch.parse_court_px(court_px)
    if isinstance(court_px, dict) and "court_px" in court_px:
        court_px = court_px["court_px"]
    items: List[Any] = [{"name": k, "px": v} for k, v in court_px.items()] if isinstance(court_px, dict) else list(court_px)
    out: List[Dict[str, Any]] = []
    for it in items:
        name = None
        if isinstance(it, dict):
            px = it.get("px") or it.get("pixel") or it.get("image")
            if px is None and "u" in it and "v" in it:
                px = [it["u"], it["v"]]
            if "name" in it:
                name = str(it["name"]).strip()
            elif "court" in it:
                name = _name_for_court(it["court"])
        elif isinstance(it, (list, tuple)) and len(it) == 3:
            name, px = str(it[0]).strip(), [it[1], it[2]]
        else:
            continue
        if not name or px is None:
            continue
        out.append({"name": name, "u": round(float(px[0]), 2), "v": round(float(px[1]), 2)})
    return out


def projected_court_points(hom: Any, width: int, height: int, *, margin: float = 0.0) -> List[Dict[str, Any]]:
    """Standard court points (aliases skipped) projected court -> image through `hom`, inside the frame."""
    out: List[Dict[str, Any]] = []
    for name, (x, z) in ch.COURT_POINTS.items():
        if name in _ALIASES:
            continue
        try:
            u, v = hom.court_to_image(x, z)
        except (ValueError, ZeroDivisionError, np.linalg.LinAlgError):
            continue
        if not (math.isfinite(u) and math.isfinite(v)):
            continue
        if -margin <= u <= width - 1 + margin and -margin <= v <= height - 1 + margin:
            out.append({"name": name, "u": round(u, 2), "v": round(v, 2)})
    return out


def court_to_image_matrix(hom: Any) -> Optional[List[List[float]]]:
    if hom is None:
        return None
    Hi = np.linalg.inv(np.asarray(hom.H, dtype=float))
    if abs(Hi[2, 2]) > 1e-12:
        Hi = Hi / Hi[2, 2]
    return [[float(f"{v:.10g}") for v in row] for row in Hi.tolist()]


def _pt(pf: Any, xk: str, zk: str) -> Optional[List[float]]:
    x, z = getattr(pf, xk, None), getattr(pf, zk, None)
    if x is None or z is None or not (math.isfinite(x) and math.isfinite(z)):
        return None
    return [round(float(x), 4), round(float(z), 4)]


def player_frames(track: Sequence[Any], frame_indices: Iterable[int], fps: float) -> List[Dict[str, Any]]:
    by_f = {p.frame_idx: p for p in track}
    out: List[Dict[str, Any]] = []
    for f in frame_indices:
        pf = by_f.get(f)
        t = round(f / fps, 5)
        if pf is None:
            out.append({"t": t, "conf": 0.0, "kp": None, "pelvis": None, "lAnkle": None, "rAnkle": None, "lContact": None, "rContact": None})
            continue
        kp = getattr(pf, "kp_px", None)
        on_court = getattr(pf, "view_quality", "none") == "homography"
        out.append({
            "t": t,
            "conf": round(float(pf.conf), 4),
            "kp": [[round(float(u), 2), round(float(v), 2), round(float(vis), 4)] for (u, v, vis) in kp] if kp else None,
            "pelvis": _pt(pf, "pelvis_cx", "pelvis_cz") if on_court else None,
            "lAnkle": _pt(pf, "l_ankle_x", "l_ankle_z") if on_court else None,
            "rAnkle": _pt(pf, "r_ankle_x", "r_ankle_z") if on_court else None,
            "lContact": _pt(pf, "l_contact_x", "l_contact_z") if on_court else None,
            "rContact": _pt(pf, "r_contact_x", "r_contact_z") if on_court else None,
        })
    return out


def build_track_file(
    meta: Any,
    *,
    width: int,
    height: int,
    near_track: Sequence[Any],
    far_track: Sequence[Any],
    frame_indices: Sequence[int],
    hits: Sequence[Any] = (),
    event_tracks: Optional[Dict[str, Sequence[Any]]] = None,
    hom: Any = None,
    court_px: Any = None,
    video_file: Optional[str] = None,
    extra_notes: Sequence[str] = (),
) -> Dict[str, Any]:
    """TrackFile v1 dict. `event_tracks` ({"near": ..., "far": ...}, default the dumped tracks) feeds the
    footwork events (the extractor passes its replay-filtered live tracks, as for the CSV rows)."""
    fps = float(meta.fps)
    frame_indices = sorted(set(int(f) for f in frame_indices))
    notes: List[str] = []
    if court_px:
        cpx = court_px_list(court_px)
        notes.append(f"court_px: {len(cpx)} given point(s)")
    elif hom is not None:
        cpx = projected_court_points(hom, width, height)
        notes.append(f"court_px: {len(cpx)} standard point(s) projected through the {getattr(hom, 'source', 'auto')} homography")
    else:
        cpx = []
        notes.append("no court homography: court-plane points are null")
    if hom is not None:
        notes.append(f"homography rms {float(hom.rms_m) * 100:.1f} cm, quality {float(hom.quality):.2f} ({getattr(hom, 'source', '')})")
    ev_tr = event_tracks or {"near": near_track, "far": far_track}
    events: List[Dict[str, Any]] = []
    for side in ("near", "far"):
        events += fk.track_events(ev_tr.get(side, []), hits, meta, side) if hom is not None else []
    for h in hits:
        if getattr(h, "hitter", None) in ("near", "far"):
            e: Dict[str, Any] = {"t": round(float(h.time_s), 4), "player": h.hitter, "type": "hit"}
            if getattr(h, "source", "") == "manual":  # the video-match puppet swings at hits it can trust
                e["conf"] = round(float(h.conf), 2)
            events.append(e)
    events.sort(key=lambda e: (e["t"], e["type"]))
    video: Dict[str, Any] = {"fps": fps, "width": int(width), "height": int(height)}
    if video_file:
        video["file"] = Path(video_file).name
    if getattr(meta, "video_title", ""):
        video["title"] = meta.video_title
    if getattr(meta, "url", ""):
        video["url"] = meta.url
    gender = getattr(meta, "gender", None)
    players = []
    for side, tr in (("near", near_track), ("far", far_track)):
        p: Dict[str, Any] = {"id": side, "side": side}
        if gender in ("M", "W"):
            p["gender"] = gender
        name = getattr(meta, f"{side}_player", "")
        if name:
            notes.append(f"{side} = {name} (as given, not checked)")
        p["frames"] = player_frames(tr, frame_indices, fps)
        players.append(p)
    notes += list(extra_notes)
    return {
        "format": FORMAT,
        "version": VERSION,
        "video": video,
        "court_px": cpx,
        "homography": court_to_image_matrix(hom),
        "players": players,
        "events": events,
        "notes": "; ".join(notes),
    }


def write_track_file(path: Path, track: Dict[str, Any]) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(track, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def validate_track_file(d: Dict[str, Any]) -> List[str]:
    """Shape check against TrackFile v1 (types.ts); returns a list of problems (empty = valid)."""
    errs: List[str] = []
    if d.get("format") != FORMAT or d.get("version") != VERSION:
        errs.append("format/version")
    v = d.get("video") or {}
    for k in ("fps", "width", "height"):
        if not isinstance(v.get(k), (int, float)):
            errs.append(f"video.{k}")
    for c in d.get("court_px", []):
        if not (isinstance(c.get("name"), str) and isinstance(c.get("u"), (int, float)) and isinstance(c.get("v"), (int, float))):
            errs.append(f"court_px entry {c}")
    H = d.get("homography")
    if H is not None and not (len(H) == 3 and all(len(r) == 3 for r in H)):
        errs.append("homography shape")
    for p in d.get("players", []):
        if p.get("side") not in ("near", "far") or not isinstance(p.get("id"), str):
            errs.append("player id/side")
        for fr in p.get("frames", []):
            for k in ("t", "conf", "kp", "pelvis", "lAnkle", "rAnkle", "lContact", "rContact"):
                if k not in fr:
                    errs.append(f"frame missing {k}")
                    break
            kp = fr.get("kp")
            if kp is not None and (len(kp) != 33 or any(len(x) != 3 for x in kp)):
                errs.append("kp not 33 x [u, v, vis]")
            for k in ("pelvis", "lAnkle", "rAnkle", "lContact", "rContact"):
                q = fr.get(k)
                if q is not None and len(q) != 2:
                    errs.append(f"{k} not [x, z]")
    for e in d.get("events", []):
        if not (isinstance(e.get("t"), (int, float)) and isinstance(e.get("player"), str) and isinstance(e.get("type"), str)):
            errs.append(f"event {e}")
        if "foot" in e and e["foot"] not in ("L", "R"):
            errs.append("event foot")
    return sorted(set(errs))
