#!/usr/bin/env python3
"""
Stage 2: Zero-Human / Zero-LLM Badminton Video Timing Extractor.

Pure deterministic Computer Vision (OpenCV + MediaPipe Pose) + Audio DSP (ffmpeg + SciPy
1.5-6 kHz bandpass impact detector) pipeline that extracts a1..e1 timing intervals from
badminton match videos and pipes them directly into Stage 3 (`qc_filter.py`).

No generative AI / LLM APIs are called anywhere in this script.

Usage:
  python3 tools/m6-auto/extract_timing.py \
    --video raw_videos/match.mp4 \
    --title "Japan Open MS Final" \
    --channel "BWF TV" \
    --url "local://match.mp4" \
    --near-player "Koki Watanabe" --far-player "Christo Popov" \
    --gender M \
    --merge-csv docs/timing/video-timing-data.csv --write

  Footwork kinematics (docs/timing/footwork-kinematics-data.csv) are extracted in the same pass;
  give the court corners in full-frame pixels for a metric homography (otherwise a cv2 line fit is
  tried, then a crude approximation whose rows carry conf x 0.5 and mostly fail QC):
    --court-px '{"near_left":[212,1010],"near_right":[1710,1012],"far_left":[655,322],"far_right":[1268,322]}'
    --footwork-csv docs/timing/footwork-kinematics-data.csv   (default)   --no-footwork to skip

  Video-match mode (?videomatch in the game): `--dump-track OUT.json` also writes the per-frame track
  (TrackFile v1, src/debug/videomatch/types.ts; see track_dump.py) of the longest rear-camera shot, with the
  two players separated first (player_tracks.py), and OUT.mp4 to load with it:
    --frames-manifest data/video-frames/<clip>/manifest.json --dump-track data/video-frames/<clip>/rally.track.json
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
import urllib.request
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Local Stage 3 QC gate (pure stdlib)
THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))
import qc_filter  # noqa: E402

# Footwork stage (numpy only). The timing extractor keeps working without numpy.
try:
    import court_homography  # noqa: E402
    import footwork_kinematics  # noqa: E402
except ImportError:  # pragma: no cover
    court_homography = None  # type: ignore
    footwork_kinematics = None  # type: ignore

# Optional CV / DSP libraries (required for full video extraction; kinematic segmenter runs on pure stdlib)
try:
    import numpy as np
except ImportError:
    np = None  # type: ignore

try:
    import cv2
except ImportError:
    cv2 = None  # type: ignore

try:
    from scipy import signal as scipy_signal
except ImportError:
    scipy_signal = None  # type: ignore

try:
    import mediapipe as mp
except ImportError:
    mp = None  # type: ignore


# ---------------------------------------------------------------------------
# Data structures for deterministic kinematic tracks
# ---------------------------------------------------------------------------

@dataclass
class PoseFrame:
    """Per-frame court-mapped kinematics for one player (near or far court)."""
    frame_idx: int
    time_s: float
    conf: float
    # Court-plane coordinates (metres: z=0 at net, near court z in [0, +6.7], far court z in [-6.7, 0])
    pelvis_x: float
    pelvis_z: float
    pelvis_y: float  # height above ground (metres, upward positive)
    lead_ankle_x: float
    lead_ankle_z: float
    lead_ankle_y: float
    trail_ankle_y: float
    knee_angle_deg: float  # 180 = straight, smaller = deeper bend
    # Racket-side upper-limb kinematics (image/world normalized height & shoulder-elbow-wrist angle)
    racket_wrist_y: float  # higher = overhead
    racket_elbow_y: float
    racket_arm_angle_deg: float  # shoulder-elbow-wrist extension or swing angle
    occluded: bool = False
    # ---- Footwork (court-plane, metres; optional, None = not measured) -------------------------
    # Projected through the ground-plane homography from FULL-FRAME pixels (see court_feet_from_landmarks).
    # *_ankle_*: floor point under the ankle; *_heel_* / *_toe_*: valid only while that point is on the
    # floor; *_contact_*: lowest image point of heel/ankle/toe (the one most likely on the floor).
    l_ankle_x: Optional[float] = None
    l_ankle_z: Optional[float] = None
    r_ankle_x: Optional[float] = None
    r_ankle_z: Optional[float] = None
    l_heel_x: Optional[float] = None
    l_heel_z: Optional[float] = None
    r_heel_x: Optional[float] = None
    r_heel_z: Optional[float] = None
    l_toe_x: Optional[float] = None
    l_toe_z: Optional[float] = None
    r_toe_x: Optional[float] = None
    r_toe_z: Optional[float] = None
    l_contact_x: Optional[float] = None
    l_contact_z: Optional[float] = None
    r_contact_x: Optional[float] = None
    r_contact_z: Optional[float] = None
    l_foot_vis: Optional[float] = None  # mean MediaPipe visibility of 27/29/31
    r_foot_vis: Optional[float] = None  # mean MediaPipe visibility of 28/30/32
    l_foot_h: Optional[float] = None    # foot lift above the floor (m) when a source supplies it
    r_foot_h: Optional[float] = None
    pelvis_cx: Optional[float] = None   # pelvis floor point through the homography (pelvis_x/z keep the old approximation)
    pelvis_cz: Optional[float] = None
    pelvis_h_px: Optional[float] = None  # pelvis above the lowest foot point, full-frame pixels
    stature_px: Optional[float] = None   # (lowest foot point - nose) / 0.92, full-frame pixels
    hom_quality: Optional[float] = None  # homography quality 0..1 (0.5 = approximated court mapping)
    view_quality: str = "none"           # "homography" | "approx" | "none"
    # All 33 BlazePose landmarks in FULL-FRAME pixels (u, v, visibility); only for --dump-track
    kp_px: Optional[List[Tuple[float, float, float]]] = None


@dataclass
class HitEvent:
    frame_idx: int
    time_s: float
    hitter: str  # "near" | "far" | "unknown"
    source: str  # "dual" | "audio" | "visual"
    conf: float = 0.9


@dataclass
class VideoMeta:
    video_title: str
    channel: str
    url: str
    fps: float
    near_player: str = "Near Player"
    far_player: str = "Far Player"
    gender: str = "M"
    view: str = "broadcast_rear"
    near_hand: str = "R"  # "R" / "L": racket hand of the near player (footwork FH/BH and lead foot)
    far_hand: str = "R"


def format_timestamp(time_s: float, fps: float) -> str:
    t = max(0.0, time_s)
    mins = int(t // 60)
    secs = int(t % 60)
    sub_frame = int(math.floor((t - math.floor(t)) * fps))
    return f"{mins:02d}:{secs:02d}+{sub_frame:02d}"


# ---------------------------------------------------------------------------
# Stage 2.1: Broadcast-Rear Camera & Slow-Motion / Replay Filter
# ---------------------------------------------------------------------------

def is_broadcast_rear_frame(frame_bgr: Any) -> bool:
    """
    Deterministic check for standard badminton broadcast_rear court view:
      - Significant green/blue-green court mat area in the middle-lower frame
      - Sufficient white court line segments via Canny + HoughLinesP
    """
    if cv2 is None or np is None:
        return True
    h, w = frame_bgr.shape[:2]
    roi = frame_bgr[int(h * 0.25) : int(h * 0.92), int(w * 0.12) : int(w * 0.88)]
    hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
    # Green / teal badminton court mat (BWF standard green or blue-teal)
    green_mask = cv2.inRange(hsv, (35, 35, 35), (105, 255, 235))
    court_ratio = float(np.count_nonzero(green_mask)) / float(green_mask.size + 1e-6)
    if court_ratio < 0.18:
        return False

    # White court lines
    white_mask = cv2.inRange(hsv, (0, 0, 175), (180, 65, 255))
    edges = cv2.Canny(white_mask, 50, 150)
    lines = cv2.HoughLinesP(edges, 1, np.pi / 180, threshold=45, minLineLength=max(25, w // 25), maxLineGap=12)
    return lines is not None and len(lines) >= 6


def is_slowmo_or_replay(flow_energies: Sequence[float], idx: int, window: int = 15) -> bool:
    """
    Detect slow-motion instant replays using optical-flow energy drop relative to live rally median.
    Slow-motion replays (2x-4x) show abnormally low frame-to-frame motion energy with smooth continuity.
    """
    if len(flow_energies) < window * 2:
        return False
    sorted_e = sorted(flow_energies)
    global_med = sorted_e[len(sorted_e) // 2]
    if global_med <= 1e-6:
        return False
    lo = max(0, idx - window // 2)
    hi = min(len(flow_energies), idx + window // 2 + 1)
    local_med = sorted(flow_energies[lo:hi])[len(flow_energies[lo:hi]) // 2]
    # Sustained abnormally low motion energy (< 32% of rally median) indicates slow-motion replay
    return local_med < global_med * 0.32


# ---------------------------------------------------------------------------
# Stage 2.2: Dual Hit-Instant Detection (Audio 1.5-6 kHz Bandpass + Visual)
# ---------------------------------------------------------------------------

def detect_audio_hit_frames(
    video_path: Path,
    fps: float,
    *,
    low_hz: float = 1500.0,
    high_hz: float = 6000.0,
    min_gap_s: float = 0.25,
    mad_k: float = 4.5,
) -> List[int]:
    """
    Extract 16 kHz mono audio with ffmpeg, apply 1.5-6 kHz bandpass filter,
    and detect sharp badminton stringbed impact transients.
    """
    if np is None or scipy_signal is None:
        return []
    sr = 16000
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tmp_wav:
        cmd = [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(video_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(sr),
            "-f",
            "wav",
            tmp_wav.name,
        ]
        proc = subprocess.run(cmd, capture_output=True)
        if proc.returncode != 0:
            return []
        try:
            with wave.open(tmp_wav.name, "rb") as wf:
                raw = wf.readframes(wf.getnframes())
        except Exception:
            return []

    if not raw:
        return []
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    if samples.size < sr // 4:
        return []

    # 4th-order Butterworth bandpass (1.5 - 6 kHz isolates crisp shuttle-stringbed pop)
    sos = scipy_signal.butter(4, [low_hz, high_hz], btype="bandpass", fs=sr, output="sos")
    filtered = scipy_signal.sosfiltfilt(sos, samples)

    # Short-window RMS envelope (10 ms)
    win = max(16, int(sr * 0.01))
    env = np.sqrt(np.convolve(filtered * filtered, np.ones(win) / win, mode="same"))

    med = float(np.median(env))
    mad = float(np.median(np.abs(env - med))) + 1e-9
    threshold = med + mad_k * 1.4826 * mad

    peaks, _ = scipy_signal.find_peaks(env, height=threshold, distance=int(sr * min_gap_s), prominence=mad * 2.5)
    return [int(round((p / float(sr)) * fps)) for p in peaks]


def detect_visual_shuttle_hits(shuttle_xy: Sequence[Optional[Tuple[float, float]]], fps: float) -> List[int]:
    """
    Detect shuttle velocity direction reversals + acceleration peaks from (x, y) trajectory.
    """
    n = len(shuttle_xy)
    if n < 5:
        return []
    hits: List[int] = []
    min_gap = max(3, int(round(fps * 0.25)))
    for i in range(2, n - 2):
        p0, p1, p2 = shuttle_xy[i - 1], shuttle_xy[i], shuttle_xy[i + 1]
        if p0 is None or p1 is None or p2 is None:
            continue
        v1x, v1y = p1[0] - p0[0], p1[1] - p0[1]
        v2x, v2y = p2[0] - p1[0], p2[1] - p1[1]
        sp1 = math.hypot(v1x, v1y)
        sp2 = math.hypot(v2x, v2y)
        if sp1 < 2.0 and sp2 < 2.0:
            continue
        # Direction reversal (dot product < 0) or sharp acceleration jump
        dot = v1x * v2x + v1y * v2y
        acc = math.hypot(v2x - v1x, v2y - v1y)
        if (dot < 0 and acc > 6.0) or acc > 18.0:
            if not hits or (i - hits[-1]) >= min_gap:
                hits.append(i)
    return hits


def align_hit_frames(
    audio_hits: Sequence[int],
    visual_hits: Sequence[int],
    fps: float,
    tol_frames: int = 2,
) -> List[HitEvent]:
    """
    Cross-align audio impact peaks with visual shuttle reversal frames within +-tol_frames.
    Dual-confirmed hits receive highest confidence (0.95); single-modality hits are retained
    with lower confidence (0.80) so single-channel footage still works cleanly.
    """
    events: List[HitEvent] = []
    used_vis = set()

    for af in audio_hits:
        best_v = None
        best_d = tol_frames + 1
        for vi, vf in enumerate(visual_hits):
            if vi in used_vis:
                continue
            d = abs(vf - af)
            if d <= tol_frames and d < best_d:
                best_d = d
                best_v = (vi, vf)
        if best_v is not None:
            used_vis.add(best_v[0])
            f_aligned = int(round(0.5 * (af + best_v[1])))
            events.append(HitEvent(frame_idx=f_aligned, time_s=f_aligned / fps, hitter="unknown", source="dual", conf=0.95))
        else:
            events.append(HitEvent(frame_idx=af, time_s=af / fps, hitter="unknown", source="audio", conf=0.82))

    for vi, vf in enumerate(visual_hits):
        if vi not in used_vis:
            events.append(HitEvent(frame_idx=vf, time_s=vf / fps, hitter="unknown", source="visual", conf=0.80))

    events.sort(key=lambda e: e.frame_idx)
    return events


# ---------------------------------------------------------------------------
# Stage 2.3: Deterministic a1..e1 Kinematic Event Segmentation (Pure Python)
# ---------------------------------------------------------------------------

def _window_slice(track: Sequence[PoseFrame], f0: int, f1: int) -> List[PoseFrame]:
    return [pf for pf in track if f0 <= pf.frame_idx <= f1 and not pf.occluded]


def _mean_conf(frames: Sequence[PoseFrame]) -> float:
    if not frames:
        return 0.0
    return sum(f.conf for f in frames) / len(frames)


def _assign_hitters(
    hits: List[HitEvent],
    near_track: Sequence[PoseFrame],
    far_track: Sequence[PoseFrame],
) -> None:
    """Infer whether each hit was struck by the near or far player from peak racket-wrist speed."""
    near_by_f = {p.frame_idx: p for p in near_track}
    far_by_f = {p.frame_idx: p for p in far_track}

    def wrist_activity(by_f: Dict[int, PoseFrame], f_hit: int) -> float:
        p0, p1 = by_f.get(f_hit - 1), by_f.get(f_hit + 1)
        if not p0 or not p1:
            return 0.0
        return abs(p1.racket_arm_angle_deg - p0.racket_arm_angle_deg) + abs(p1.racket_wrist_y - p0.racket_wrist_y) * 80.0

    for h in hits:
        if h.hitter in {"near", "far"}:
            continue
        an = wrist_activity(near_by_f, h.frame_idx)
        af = wrist_activity(far_by_f, h.frame_idx)
        if an > af * 1.15 and an > 3.0:
            h.hitter = "near"
        elif af > an * 1.15 and af > 3.0:
            h.hitter = "far"


def segment_events_from_tracks(
    near_track: Sequence[PoseFrame],
    far_track: Sequence[PoseFrame],
    hits: List[HitEvent],
    meta: VideoMeta,
) -> List[Dict[str, Any]]:
    """
    Pure deterministic physical-rule event extractor for all 12 M6 events (a1..e1).
    Works identically on real MediaPipe Pose tracks and synthetic unit-test tracks.
    """
    fps = meta.fps
    _assign_hitters(hits, near_track, far_track)
    rows: List[Dict[str, Any]] = []

    def emit(
        event: str,
        player: str,
        shot_type: str,
        start_frame: int,
        end_frame: int,
        conf: float,
        notes: str,
    ) -> None:
        rows.append(
            {
                "category": qc_filter.EVENT_TO_CATEGORY[event],
                "event": event,
                "video_title": meta.video_title,
                "channel": meta.channel,
                "url": meta.url,
                "timestamp": format_timestamp(start_frame / fps, fps),
                "fps": fps,
                "slowmo_factor": 1,
                "player": player,
                "gender": meta.gender,
                "shot_type": shot_type,
                "frames": end_frame - start_frame,
                "view": meta.view,
                "conf": round(conf, 3),
                "notes": notes,
            }
        )

    tracks_by_side = {
        "near": (meta.near_player, near_track),
        "far": (meta.far_player, far_track),
    }

    for hit in hits:
        if hit.hitter not in {"near", "far"}:
            continue
        defender_side = "far" if hit.hitter == "near" else "near"
        hitter_name, hitter_track = tracks_by_side[hit.hitter]
        defender_name, defender_track = tracks_by_side[defender_side]

        # ------------------------------------------------------------------
        # 1) Split step (a1, a2) on the DEFENDING player around opponent hit
        # ------------------------------------------------------------------
        w_split = _window_slice(defender_track, hit.frame_idx - int(round(0.20 * fps)), hit.frame_idx + int(round(0.45 * fps)))
        if len(w_split) >= 4:
            # Find split-step landing: vertical ankle velocity crosses from negative (falling) to >= 0
            land_idx: Optional[int] = None
            for i in range(1, len(w_split) - 1):
                vy_prev = (w_split[i].lead_ankle_y - w_split[i - 1].lead_ankle_y) * fps
                vy_next = (w_split[i + 1].lead_ankle_y - w_split[i].lead_ankle_y) * fps
                if vy_prev < -0.15 and vy_next >= -0.05 and w_split[i].lead_ankle_y < 0.14:
                    land_idx = i
                    break
            if land_idx is not None:
                f_land = w_split[land_idx].frame_idx
                conf_a = min(hit.conf, _mean_conf(w_split[max(0, land_idx - 1) : land_idx + 2]))
                emit("a1", defender_name, "split_step", hit.frame_idx, f_land, conf_a, f"auto CV split-step land ({defender_side})")

                # a2: first horizontal ankle speed spike after landing (first-step lift-off)
                w_after = _window_slice(defender_track, f_land, f_land + int(round(0.35 * fps)))
                for j in range(1, len(w_after)):
                    dt = max(1e-3, (w_after[j].frame_idx - w_after[j - 1].frame_idx) / fps)
                    v_h = math.hypot(
                        w_after[j].lead_ankle_x - w_after[j - 1].lead_ankle_x,
                        w_after[j].lead_ankle_z - w_after[j - 1].lead_ankle_z,
                    ) / dt
                    if v_h > 1.35:
                        f_step1 = w_after[j].frame_idx
                        conf_a2 = _mean_conf(w_after[: j + 1])
                        emit("a2", defender_name, "split_step", f_land, f_step1, conf_a2, f"auto CV first-step lift-off ({defender_side})")
                        break

        # ------------------------------------------------------------------
        # 2) Hitter stroke & footwork around hit.frame_idx
        # ------------------------------------------------------------------
        h_around = _window_slice(hitter_track, hit.frame_idx - int(round(0.80 * fps)), hit.frame_idx + int(round(1.40 * fps)))
        if len(h_around) < 5:
            continue
        by_f = {p.frame_idx: p for p in h_around}
        p_hit = by_f.get(hit.frame_idx)
        if p_hit is None:
            continue

        dist_from_net = abs(p_hit.pelvis_z)

        # ---- 2A: Front-court Net Lunge (b1, b2, b3, b4) when |z| < 2.8m ----
        if dist_from_net < 2.8:
            pre_lunge = _window_slice(hitter_track, hit.frame_idx - int(round(0.75 * fps)), hit.frame_idx + int(round(0.15 * fps)))
            heel_frame: Optional[int] = None
            first_step_frame: Optional[int] = None
            for i in range(1, len(pre_lunge)):
                dt = max(1e-3, (pre_lunge[i].frame_idx - pre_lunge[i - 1].frame_idx) / fps)
                vh_prev = math.hypot(
                    pre_lunge[i].lead_ankle_x - pre_lunge[i - 1].lead_ankle_x,
                    pre_lunge[i].lead_ankle_z - pre_lunge[i - 1].lead_ankle_z,
                ) / dt
                if first_step_frame is None and vh_prev > 1.4:
                    first_step_frame = pre_lunge[i].frame_idx
                if first_step_frame is not None and vh_prev < 0.35 and pre_lunge[i].lead_ankle_y < 0.12:
                    heel_frame = pre_lunge[i].frame_idx
                    break

            if heel_frame is not None:
                conf_b = min(hit.conf, _mean_conf(pre_lunge))
                if first_step_frame is not None and heel_frame > first_step_frame:
                    emit("b1", hitter_name, "net_lift", first_step_frame, heel_frame, conf_b, f"auto CV net lunge approach ({hit.hitter})")
                emit("b2", hitter_name, "net_lift", heel_frame, hit.frame_idx, conf_b, f"auto CV net lunge contact ({hit.hitter})")

                post_lunge = _window_slice(hitter_track, heel_frame + 2, heel_frame + int(round(1.60 * fps)))
                push_frame: Optional[int] = None
                for i in range(1, len(post_lunge)):
                    dt = max(1e-3, (post_lunge[i].frame_idx - post_lunge[i - 1].frame_idx) / fps)
                    vh = math.hypot(
                        post_lunge[i].lead_ankle_x - post_lunge[i - 1].lead_ankle_x,
                        post_lunge[i].lead_ankle_z - post_lunge[i - 1].lead_ankle_z,
                    ) / dt
                    if vh > 1.1 or post_lunge[i].lead_ankle_y > 0.14:
                        push_frame = post_lunge[i].frame_idx
                        emit("b3", hitter_name, "net_lift", heel_frame, push_frame, _mean_conf(post_lunge[: i + 1]), f"auto CV lunge stance ({hit.hitter})")
                        break
                if push_frame is not None:
                    rec_slice = _window_slice(hitter_track, push_frame + 2, push_frame + int(round(1.50 * fps)))
                    for p_rec in rec_slice:
                        if abs(p_rec.pelvis_z) >= 3.2:
                            emit("b4", hitter_name, "net_lift", push_frame, p_rec.frame_idx, _mean_conf(rec_slice), f"auto CV net recovery ({hit.hitter})")
                            break

        # ---- 2B: Rear-court Jump / Scissor (c1, c2) when |z| > 4.0m ----
        if dist_from_net > 4.0:
            jump_win = _window_slice(hitter_track, hit.frame_idx - int(round(0.70 * fps)), hit.frame_idx + int(round(0.65 * fps)))
            takeoff_f: Optional[int] = None
            land_f: Optional[int] = None
            move_start_f: Optional[int] = None
            for i in range(1, len(jump_win)):
                dt = max(1e-3, (jump_win[i].frame_idx - jump_win[i - 1].frame_idx) / fps)
                vh = math.hypot(
                    jump_win[i].pelvis_x - jump_win[i - 1].pelvis_x,
                    jump_win[i].pelvis_z - jump_win[i - 1].pelvis_z,
                ) / dt
                if move_start_f is None and vh > 1.2 and jump_win[i].frame_idx < hit.frame_idx:
                    move_start_f = jump_win[i].frame_idx
                airborne = jump_win[i].lead_ankle_y > 0.18 and jump_win[i].trail_ankle_y > 0.18
                if takeoff_f is None and airborne and jump_win[i].frame_idx <= hit.frame_idx:
                    takeoff_f = jump_win[i].frame_idx
                elif takeoff_f is not None and land_f is None and not airborne and jump_win[i].frame_idx >= hit.frame_idx:
                    land_f = jump_win[i].frame_idx
                    break
            if move_start_f is not None and takeoff_f is not None and takeoff_f > move_start_f:
                emit("c1", hitter_name, "jump_smash", move_start_f, takeoff_f, _mean_conf(jump_win), f"auto CV rear approach to takeoff ({hit.hitter})")
            if land_f is not None:
                rec_buf = _window_slice(hitter_track, land_f, land_f + int(round(0.45 * fps)))
                for i in range(1, len(rec_buf)):
                    dt = max(1e-3, (rec_buf[i].frame_idx - rec_buf[i - 1].frame_idx) / fps)
                    vh = math.hypot(
                        rec_buf[i].lead_ankle_x - rec_buf[i - 1].lead_ankle_x,
                        rec_buf[i].lead_ankle_z - rec_buf[i - 1].lead_ankle_z,
                    ) / dt
                    if vh > 1.25 and rec_buf[i].frame_idx > land_f + 1:
                        emit("c2", hitter_name, "jump_smash", land_f, rec_buf[i].frame_idx, _mean_conf(rec_buf[: i + 1]), f"auto CV jump landing buffer ({hit.hitter})")
                        break

        # ---- 2C: Overhead Stroke (d1, d2, d3) vs Drive / Backhand / Net (e1) ----
        is_overhead = p_hit.racket_wrist_y > p_hit.pelvis_y + 0.65
        swing_pre = _window_slice(hitter_track, hit.frame_idx - int(round(0.40 * fps)), hit.frame_idx)
        swing_post = _window_slice(hitter_track, hit.frame_idx, hit.frame_idx + int(round(0.50 * fps)))

        if is_overhead and len(swing_pre) >= 4:
            # d1: trophy pose peak (racket head begins dropping behind back) in [-0.36s, -0.08s] before contact
            trophy_win = [p for p in swing_pre if hit.frame_idx - int(round(0.36 * fps)) <= p.frame_idx <= hit.frame_idx - max(2, int(round(0.08 * fps)))]
            d1_pt = max(trophy_win, key=lambda p: p.racket_wrist_y) if trophy_win else swing_pre[0]
            d1_f = d1_pt.frame_idx
            # d2: lay-back end = lowest wrist height strictly AFTER trophy pose and BEFORE contact
            post_trophy = [p for p in swing_pre[:-1] if p.frame_idx >= d1_f]
            layback_pt = min(post_trophy, key=lambda p: p.racket_wrist_y) if post_trophy else d1_pt
            d2_f = layback_pt.frame_idx
            conf_d = min(hit.conf, _mean_conf(swing_pre))
            shot = "jump_smash" if p_hit.lead_ankle_y > 0.16 else "smash"
            if d1_f < hit.frame_idx:
                emit("d1", hitter_name, shot, d1_f, hit.frame_idx, conf_d, f"auto CV overhead onset ({hit.hitter})")
            if d2_f < hit.frame_idx:
                emit("d2", hitter_name, shot, d2_f, hit.frame_idx, conf_d, f"auto CV lay-back to contact ({hit.hitter})")
            if len(swing_post) >= 3:
                for i in range(1, len(swing_post)):
                    dt = max(1e-3, (swing_post[i].frame_idx - swing_post[i - 1].frame_idx) / fps)
                    omega = abs(swing_post[i].racket_arm_angle_deg - swing_post[i - 1].racket_arm_angle_deg) / dt
                    if omega < 25.0 and swing_post[i].frame_idx >= hit.frame_idx + 2:
                        emit("d3", hitter_name, shot, hit.frame_idx, swing_post[i].frame_idx, _mean_conf(swing_post[: i + 1]), f"auto CV follow-through end ({hit.hitter})")
                        break
        elif not is_overhead and len(swing_pre) >= 3:
            # e1: drive / backhand / net backswing apex -> hit
            apex = min(swing_pre[:-1], key=lambda p: p.racket_arm_angle_deg)
            if apex.frame_idx < hit.frame_idx:
                shot = "net_touch" if dist_from_net < 2.8 else "drive"
                emit("e1", hitter_name, shot, apex.frame_idx, hit.frame_idx, min(hit.conf, _mean_conf(swing_pre)), f"auto CV {shot} fwd swing ({hit.hitter})")

    return rows


# ---------------------------------------------------------------------------
# Stage 2.4: OpenCV + MediaPipe Video Reader
# ---------------------------------------------------------------------------

def _angle_deg(a: Tuple[float, float], b: Tuple[float, float], c: Tuple[float, float]) -> float:
    bax, bay = a[0] - b[0], a[1] - b[1]
    bcx, bcy = c[0] - b[0], c[1] - b[1]
    n1 = math.hypot(bax, bay)
    n2 = math.hypot(bcx, bcy)
    if n1 < 1e-6 or n2 < 1e-6:
        return 180.0
    cos_v = max(-1.0, min(1.0, (bax * bcx + bay * bcy) / (n1 * n2)))
    return math.degrees(math.acos(cos_v))


POSE_MODEL_URL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"
POSE_MODEL_CACHE = THIS_DIR / ".models" / "pose_landmarker_lite.task"


def _ensure_pose_task_model() -> Path:
    if POSE_MODEL_CACHE.exists() and POSE_MODEL_CACHE.stat().st_size > 100_000:
        return POSE_MODEL_CACHE
    POSE_MODEL_CACHE.parent.mkdir(parents=True, exist_ok=True)
    urllib.request.urlretrieve(POSE_MODEL_URL, str(POSE_MODEL_CACHE))
    return POSE_MODEL_CACHE


class _PoseWrapper:
    """Unified MediaPipe Pose wrapper supporting both modern mp.tasks (v0.10.20+/1.x) and legacy mp.solutions."""

    def __init__(self) -> None:
        self._mode = "solutions"
        self._model: Any = None
        if hasattr(mp, "solutions") and hasattr(mp.solutions, "pose"):
            self._mode = "solutions"
            self._model = mp.solutions.pose.Pose(
                static_image_mode=False, model_complexity=1, min_detection_confidence=0.55
            )
        else:
            self._mode = "tasks"
            model_path = _ensure_pose_task_model()
            base_opts = mp.tasks.BaseOptions(model_asset_path=str(model_path))
            opts = mp.tasks.vision.PoseLandmarkerOptions(
                base_options=base_opts,
                running_mode=mp.tasks.vision.RunningMode.IMAGE,
                num_poses=1,
                min_pose_detection_confidence=0.45,
                min_pose_presence_confidence=0.45,
            )
            self._model = mp.tasks.vision.PoseLandmarker.create_from_options(opts)

    def detect(self, crop_rgb: Any) -> Optional[List[Any]]:
        if self._mode == "solutions":
            res = self._model.process(crop_rgb)
            return list(res.pose_landmarks.landmark) if res.pose_landmarks else None
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(crop_rgb))
        res = self._model.detect(mp_img)
        if not res.pose_landmarks:
            return None
        return list(res.pose_landmarks[0])

    def close(self) -> None:
        if self._model is not None and hasattr(self._model, "close"):
            self._model.close()


# MediaPipe foot landmarks: 27/28 ankles, 29/30 heels, 31/32 foot index (toe)
FOOT_LANDMARKS = {"l": (27, 29, 31), "r": (28, 30, 32)}
ANKLE_HEIGHT_RATIO = 0.039  # lateral malleolus height / stature (anthropometric mean)
NOSE_HEIGHT_RATIO = 0.92    # nose height / stature


def court_feet_from_landmarks(
    px: Dict[int, Tuple[float, float, float]],
    hom: Any = None,
    approx_map: Optional[Any] = None,
) -> Dict[str, Any]:
    """
    Per-foot court-plane fields for a PoseFrame from FULL-FRAME pixel landmarks
    px = {mediapipe_index: (u, v, visibility)}.

    Only points on the floor are valid through a ground-plane homography, so:
      - *_contact_*: the lowest image point (largest v) of ankle / heel / toe, projected as is
      - *_heel_* / *_toe_*: projected as is (valid while that point is on the floor)
      - *_ankle_*: the ankle pixel dropped vertically by ANKLE_HEIGHT_RATIO x stature_px, then projected
        (floor point under the ankle; image verticals and the stature are foreshortened alike)
      - pelvis_cx/cz: the pelvis pixel column at the mean image row of the two ankle floor points
        (the pelvis is assumed to be over the feet in depth: exact standing, ~midpoint in a lunge)
    With hom=None, `approx_map(u, v) -> (x, z)` (the old linear ROI approximation) is used instead and
    the frame is marked view_quality="approx", hom_quality=0.5.
    """
    out: Dict[str, Any] = {}
    need = [0, 23, 24] + [i for t in FOOT_LANDMARKS.values() for i in t]
    if any(i not in px for i in need):
        return out
    if hom is not None:
        mapper = hom.image_to_court
        out["hom_quality"] = round(float(hom.quality), 4)
        out["view_quality"] = "homography"
    elif approx_map is not None:
        mapper = approx_map
        out["hom_quality"] = 0.5
        out["view_quality"] = "approx"
    else:
        return out
    lows: Dict[str, Tuple[float, float]] = {}
    for side, (ia, ih, it) in FOOT_LANDMARKS.items():
        pts = [px[ia], px[ih], px[it]]
        low = max(pts, key=lambda p: p[1])
        lows[side] = (low[0], low[1])
        out[f"{side}_foot_vis"] = round(sum(p[2] for p in pts) / 3.0, 4)
    v_low = max(lows["l"][1], lows["r"][1])
    stature_px = max(1.0, (v_low - px[0][1]) / NOSE_HEIGHT_RATIO)
    out["stature_px"] = round(stature_px, 2)
    pu = 0.5 * (px[23][0] + px[24][0])
    pv = 0.5 * (px[23][1] + px[24][1])
    out["pelvis_h_px"] = round(v_low - pv, 2)
    try:
        for side, (ia, ih, it) in FOOT_LANDMARKS.items():
            ua, va, _ = px[ia]
            out[f"{side}_ankle_x"], out[f"{side}_ankle_z"] = mapper(ua, va + ANKLE_HEIGHT_RATIO * stature_px)
            out[f"{side}_heel_x"], out[f"{side}_heel_z"] = mapper(px[ih][0], px[ih][1])
            out[f"{side}_toe_x"], out[f"{side}_toe_z"] = mapper(px[it][0], px[it][1])
            out[f"{side}_contact_x"], out[f"{side}_contact_z"] = mapper(*lows[side])
        ankle_floor_v = [px[FOOT_LANDMARKS[sd][0]][1] + ANKLE_HEIGHT_RATIO * stature_px for sd in ("l", "r")]
        out["pelvis_cx"], out["pelvis_cz"] = mapper(pu, 0.5 * (ankle_floor_v[0] + ankle_floor_v[1]))
    except (ValueError, ZeroDivisionError, OverflowError):
        return {}
    for k, v in list(out.items()):
        if isinstance(v, float) and not math.isfinite(v):
            return {}
    return out


@dataclass
class _NormLm:
    x: float
    y: float
    visibility: float


# Fixed player ROIs (fractions of the frame) for the broadcast_rear view: x0, y0, x1, y1
FIXED_ROI = {"near": (0.15, 0.42, 0.85, 0.98), "far": (0.22, 0.14, 0.78, 0.62)}


def _fixed_box(side: str, w: int, h: int) -> Tuple[int, int, int, int]:
    f = FIXED_ROI[side]
    return int(w * f[0]), int(h * f[1]), int(w * f[2]), int(h * f[3])


class _RoiFollower:
    """
    --follow-roi: per player, a square crop around the last pose found (1.7 x its landmark extent), so the
    pose model sees the player large instead of a small figure in the wide fixed ROI. When there is no
    previous pose, the fixed ROI is tried, then square tiles across it. With a court homography a pose only
    counts when its feet are on that player's half (+-1.5 m), which rejects umpires, line judges and the
    other player. The old ROI-normalised fields are still computed relative to the fixed ROI.
    """

    def __init__(self, side: str) -> None:
        self.side = side
        self.box: Optional[Tuple[int, int, int, int]] = None

    def _plausible(self, pf: PoseFrame, margin: float = 1.5) -> bool:
        if pf.view_quality != "homography" or pf.l_contact_z is None or pf.r_contact_z is None:
            return True
        for x, z in ((pf.l_contact_x, pf.l_contact_z), (pf.r_contact_x, pf.r_contact_z)):
            if x is None or abs(x) > 3.05 + margin:
                return False
            if self.side == "near" and not (-0.3 <= z <= 6.7 + margin):
                return False
            if self.side == "far" and not (-6.7 - margin <= z <= 0.3):
                return False
        return True

    @staticmethod
    def _square(cx: float, cy: float, size: float, w: int, h: int) -> Tuple[int, int, int, int]:
        size = min(max(96.0, size), float(min(w, h)))
        x0 = int(round(min(max(0.0, cx - size / 2), w - size)))
        y0 = int(round(min(max(0.0, cy - size / 2), h - size)))
        return x0, y0, x0 + int(size), y0 + int(size)

    @classmethod
    def _box_from(cls, pf: PoseFrame, w: int, h: int) -> Optional[Tuple[int, int, int, int]]:
        if not pf.kp_px:
            return None
        us = [p[0] for p in pf.kp_px]
        vs = [p[1] for p in pf.kp_px]
        size = 1.7 * max(max(us) - min(us), max(vs) - min(vs))
        return cls._square(0.5 * (min(us) + max(us)), 0.5 * (min(vs) + max(vs)), size, w, h)

    @staticmethod
    def _tiles(box: Tuple[int, int, int, int], s: Optional[int] = None) -> List[Tuple[int, int, int, int]]:
        """Square tiles of side s (default: the box height) covering the box, half-overlapping."""
        x0, y0, x1, y1 = box
        s = int(s or (y1 - y0))
        if s <= 0 or (x1 - x0 <= s and y1 - y0 <= s):
            return []
        step = max(1, s // 2)
        xs = sorted(set(list(range(x0, max(x0, x1 - s), step)) + [max(x0, x1 - s)]))
        ys = sorted(set(list(range(y0, max(y0, y1 - s), step)) + [max(y0, y1 - s)]))
        return [(x, y, x + s, y + s) for y in ys for x in xs]

    def detect(self, model: Any, rgb: Any, frame_idx: int, fps: float, hom: Any) -> Optional[PoseFrame]:
        h, w = rgb.shape[:2]
        fixed = _fixed_box(self.side, w, h)
        cands: List[Tuple[Tuple[int, int, int, int], float]] = []
        if self.box:
            # follow: the last box, then a 1.6x larger one (fast move / jump); loose court check (a lifted
            # foot projects beyond the baseline through the ground homography)
            x0, y0, x1, y1 = self.box
            cands += [(self.box, 4.0), (self._square(0.5 * (x0 + x1), 0.5 * (y0 + y1), 1.6 * (x1 - x0), w, h), 4.0)]
        # acquisition: fixed ROI, then square tiles of its height and of half its height (the far player is small)
        cands += [(fixed, 1.5)] + [(t, 1.5) for t in self._tiles(fixed)] + [(t, 1.5) for t in self._tiles(fixed, (fixed[3] - fixed[1]) // 2)]
        for b, margin in cands:
            pf = _pose_from_roi(model, rgb, *b, frame_idx, fps, self.side, hom, approx_box=fixed)
            if pf is not None and self._plausible(pf, margin):
                self.box = self._box_from(pf, w, h)
                return pf
        self.box = None
        return None


def _pose_from_roi(
    pose_model: _PoseWrapper,
    frame_rgb: Any,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    frame_idx: int,
    fps: float,
    side: str,
    hom: Any = None,
    approx_box: Optional[Tuple[int, int, int, int]] = None,
) -> Optional[PoseFrame]:
    """Pose in the crop (x0, y0)-(x1, y1). `approx_box` (--follow-roi): the old ROI-normalised fields
    (pelvis_x/z, lead_ankle_*, heights, angles) are computed relative to this box instead of the crop, so
    they keep the meaning they have with the fixed ROIs; full-frame fields are unaffected."""
    crop = frame_rgb[y0:y1, x0:x1]
    if crop.size == 0:
        return None
    lm = pose_model.detect(crop)
    if not lm or len(lm) < 29:
        return None
    if approx_box is not None and tuple(approx_box) != (x0, y0, x1, y1):
        cw0, ch0 = float(x1 - x0), float(y1 - y0)
        ax0, ay0, ax1, ay1 = approx_box
        aw, ah = float(ax1 - ax0), float(ay1 - ay0)
        lm = [
            _NormLm((x0 + p.x * cw0 - ax0) / aw, (y0 + p.y * ch0 - ay0) / ah, float(getattr(p, "visibility", 0.85)))
            for p in lm
        ]
        x0, y0, x1, y1 = ax0, ay0, ax1, ay1
    # MediaPipe Pose indices: 11/12 shoulders, 13/14 elbows, 15/16 wrists, 23/24 hips, 25/26 knees, 27/28 ankles
    key_ids = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
    conf = sum(getattr(lm[i], "visibility", 0.85) for i in key_ids) / len(key_ids)

    # Map normalized ROI coordinates to approximate broadcast_rear court plane (13.4m x 6.1m)
    pelvis_nx = 0.5 * (lm[23].x + lm[24].x)
    pelvis_ny = 0.5 * (lm[23].y + lm[24].y)
    r_ank_x, r_ank_y = lm[28].x, lm[28].y
    l_ank_x, l_ank_y = lm[27].x, lm[27].y
    ground_ny = max(r_ank_y, l_ank_y, 0.85)

    # Approximate court-plane projection (metres)
    court_x = (pelvis_nx - 0.5) * 6.1
    if side == "near":
        court_z = 0.8 + pelvis_ny * 5.9
    else:
        court_z = -(0.8 + (1.0 - pelvis_ny) * 5.9)

    scale_m = 1.75 / max(0.25, abs(ground_ny - min(lm[11].y, lm[12].y)))
    pelvis_h = max(0.0, (ground_ny - pelvis_ny) * scale_m)
    r_ank_h = max(0.0, (ground_ny - r_ank_y) * scale_m)
    l_ank_h = max(0.0, (ground_ny - l_ank_y) * scale_m)
    r_wrist_h = max(0.0, (ground_ny - lm[16].y) * scale_m)
    r_elbow_h = max(0.0, (ground_ny - lm[14].y) * scale_m)

    knee_deg = _angle_deg((lm[24].x, lm[24].y), (lm[26].x, lm[26].y), (lm[28].x, lm[28].y))
    arm_deg = _angle_deg((lm[12].x, lm[12].y), (lm[14].x, lm[14].y), (lm[16].x, lm[16].y))

    # Footwork fields: landmarks in FULL-FRAME pixels (ROI offset + normalised x crop size)
    cw, ch = float(x1 - x0), float(y1 - y0)
    full_px = {
        i: (x0 + lm[i].x * cw, y0 + lm[i].y * ch, float(getattr(lm[i], "visibility", 0.85)))
        for i in [0, 23, 24, 27, 28, 29, 30, 31, 32]
        if i < len(lm)
    }

    def approx_map(u: float, v: float) -> Tuple[float, float]:
        nx, ny = (u - x0) / cw, (v - y0) / ch
        return (nx - 0.5) * 6.1, court_z + (ny - pelvis_ny) * scale_m

    feet = court_feet_from_landmarks(full_px, hom, approx_map) if len(lm) >= 33 else {}
    kp_px = (
        [(x0 + p.x * cw, y0 + p.y * ch, float(getattr(p, "visibility", 0.85))) for p in lm[:33]]
        if len(lm) >= 33
        else None
    )

    return PoseFrame(
        frame_idx=frame_idx,
        time_s=frame_idx / fps,
        conf=conf,
        pelvis_x=court_x,
        pelvis_z=court_z,
        pelvis_y=pelvis_h,
        lead_ankle_x=(r_ank_x - 0.5) * 6.1,
        lead_ankle_z=court_z + (r_ank_y - pelvis_ny) * scale_m,
        lead_ankle_y=r_ank_h,
        trail_ankle_y=l_ank_h,
        knee_angle_deg=knee_deg,
        racket_wrist_y=r_wrist_h,
        racket_elbow_y=r_elbow_h,
        racket_arm_angle_deg=arm_deg,
        kp_px=kp_px,
        **feet,
    )


def _resolve_homography(court_px: Any, frame_bgr: Any = None) -> Any:
    """court_px (manifest / CLI) first, then the automatic fit on all court lines; None -> approximation."""
    if court_homography is None:
        return None
    if court_px:
        return court_homography.homography_from_court_px(court_px)
    if frame_bgr is not None:
        fit = court_homography.fit_court_homography(frame_bgr)
        return fit.hom if fit is not None else None
    return None


def _footwork_rows(near_track: Sequence[PoseFrame], far_track: Sequence[PoseFrame], hits: List[HitEvent], meta: VideoMeta) -> List[Dict[str, Any]]:
    if footwork_kinematics is None:
        return []
    return footwork_kinematics.segment_footwork_from_tracks(near_track, far_track, hits, meta)


def extract_from_video(video_path: Path, meta: VideoMeta, *, max_seconds: Optional[float] = None) -> List[Dict[str, Any]]:
    """Timing rows only (unchanged return shape). See extract_from_video_full for footwork rows."""
    return extract_from_video_full(video_path, meta, max_seconds=max_seconds, footwork=False)["timing"]


def _read_window(cap: Any, fps: float, start_sec: float, seconds: float, *, max_frames: int = 600) -> Tuple[List[Any], List[float]]:
    """Frames of a time window, at most 1280 px wide, held in memory (hence the limit)."""
    cap.set(cv2.CAP_PROP_POS_FRAMES, int(round(start_sec * fps)))
    n0 = int(round(start_sec * fps))
    n = int(round(seconds * fps))
    if n > max_frames:
        print(f"[extract_timing] window cut to {max_frames / fps:.1f} s ({max_frames} frames)", file=sys.stderr)
        n = max_frames
    frames: List[Any] = []
    while len(frames) < n:
        ok, f = cap.read()
        if not ok:
            break
        if f.shape[1] > 1280:
            f = cv2.resize(f, (1280, int(round(f.shape[0] * 1280 / f.shape[1]))), interpolation=cv2.INTER_AREA)
        frames.append(f)
    return frames, [(n0 + i) / fps for i in range(len(frames))]


def extract_from_video_full(
    video_path: Path,
    meta: VideoMeta,
    *,
    max_seconds: Optional[float] = None,
    court_px: Any = None,
    footwork: bool = True,
    follow_roi: bool = False,
    separate: bool = False,
    start_sec: float = 0.0,
    manual_hits: Sequence[HitEvent] = (),
    workers: int = 4,
) -> Dict[str, Any]:
    """{"timing": rows, "footwork": rows, "view_quality": "homography"|"approx", "homography_rms_m": float|None}"""
    if cv2 is None or np is None or mp is None:
        missing = [name for name, mod in [("opencv-python-headless", cv2), ("numpy", np), ("mediapipe", mp)] if mod is None]
        raise RuntimeError(
            f"Missing Python CV packages: {', '.join(missing)}. "
            f"Install with: python3 -m pip install -r tools/m6-auto/requirements.txt"
        )

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise RuntimeError(f"Cannot open video: {video_path}")

    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if fps <= 0:
        fps = meta.fps or 30.0
    meta.fps = fps
    max_frames = int(round(max_seconds * fps)) if max_seconds else None
    if separate:
        frames, times = _read_window(cap, fps, start_sec, max_seconds or 12.0)
        cap.release()
        return extract_players(frames, times, fps, meta, court_px=court_px, footwork=footwork, manual_hits=manual_hits, workers=workers)

    audio_hits = detect_audio_hit_frames(video_path, fps)

    pose_near = _PoseWrapper()
    pose_far = _PoseWrapper()
    follow = {"near": _RoiFollower("near"), "far": _RoiFollower("far")} if follow_roi else None

    near_track: List[PoseFrame] = []
    far_track: List[PoseFrame] = []
    shuttle_xy: List[Optional[Tuple[float, float]]] = []
    flow_energies: List[float] = []
    valid_cam_mask: List[bool] = []
    prev_gray = None

    hom = _resolve_homography(court_px) if footwork else None
    hom_tried = bool(court_px) or not footwork
    n_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    if max_frames is not None and n_total > 0:
        n_total = min(n_total, max_frames)
    if footwork and hom is None and n_total > 0:
        # best automatic court fit over ~12 frames spread over the clip (as for frame manifests)
        step = max(1, n_total // 12)
        best_hom = None
        for f_s in range(0, n_total, step):
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_s)
            ok_s, s_img = cap.read()
            if not ok_s or s_img is None or not is_broadcast_rear_frame(s_img):
                continue
            cand_hom = _resolve_homography(None, s_img)
            if cand_hom is not None and (best_hom is None or cand_hom.quality > best_hom.quality):
                best_hom = cand_hom
                if best_hom.quality >= 0.84:
                    break
        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
        if best_hom is not None:
            hom = best_hom
            hom_tried = True
    idx = 0
    frame_w = frame_h = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok or (max_frames is not None and idx >= max_frames):
                break
            h, w = frame.shape[:2]
            frame_w, frame_h = w, h
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)

            # Camera & optical-flow motion check
            is_rear = is_broadcast_rear_frame(frame)
            valid_cam_mask.append(is_rear)
            if prev_gray is not None:
                diff = cv2.absdiff(gray, prev_gray)
                flow_energies.append(float(np.mean(diff)))
                # Lightweight bright-blob shuttle candidate on frame diff
                _, thresh = cv2.threshold(diff, 35, 255, cv2.THRESH_BINARY)
                cnts, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                best_blob = None
                for c in cnts:
                    area = cv2.contourArea(c)
                    if 4.0 <= area <= 140.0:
                        x, y, bw, bh = cv2.boundingRect(c)
                        if y < int(h * 0.78):
                            best_blob = (x + bw * 0.5, y + bh * 0.5)
                            break
                shuttle_xy.append(best_blob)
            else:
                flow_energies.append(0.0)
                shuttle_xy.append(None)
            prev_gray = gray

            if is_rear:
                if not hom_tried:
                    hom = _resolve_homography(None, frame)  # one auto attempt on the first rear-view frame
                    hom_tried = True
                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                if follow is not None:
                    pf_near = follow["near"].detect(pose_near, rgb, idx, fps, hom)
                    pf_far = follow["far"].detect(pose_far, rgb, idx, fps, hom)
                else:
                    pf_near = _pose_from_roi(pose_near, rgb, int(w * 0.15), int(h * 0.42), int(w * 0.85), int(h * 0.98), idx, fps, "near", hom)
                    pf_far = _pose_from_roi(pose_far, rgb, int(w * 0.22), int(h * 0.14), int(w * 0.78), int(h * 0.62), idx, fps, "far", hom)
                if pf_near:
                    near_track.append(pf_near)
                if pf_far:
                    far_track.append(pf_far)
            idx += 1
    finally:
        cap.release()
        pose_near.close()
        pose_far.close()

    # Reject slow-motion replay frames
    live_near = [p for p in near_track if not is_slowmo_or_replay(flow_energies, p.frame_idx)]
    live_far = [p for p in far_track if not is_slowmo_or_replay(flow_energies, p.frame_idx)]

    visual_hits = detect_visual_shuttle_hits(shuttle_xy, fps)
    hits = align_hit_frames(audio_hits, visual_hits, fps)
    live_hits = [h for h in hits if h.frame_idx < len(valid_cam_mask) and valid_cam_mask[h.frame_idx] and not is_slowmo_or_replay(flow_energies, h.frame_idx)]

    timing = segment_events_from_tracks(live_near, live_far, live_hits, meta)  # also assigns hitters
    return {
        "timing": timing,
        "footwork": _footwork_rows(live_near, live_far, live_hits, meta) if footwork else [],
        "view_quality": "homography" if hom is not None else "approx",
        "homography_rms_m": (round(float(hom.rms_m), 4) if hom is not None else None),
        # per-frame data for --dump-track (main() ignores these otherwise)
        "_dump": {
            "meta": meta, "width": frame_w, "height": frame_h, "hom": hom, "court_px": court_px,
            "near_track": near_track, "far_track": far_track, "live_near": live_near, "live_far": live_far,
            "frame_indices": list(range(idx)), "hits": live_hits, "video_file": str(video_path),
        },
    }


def load_manifest_frames(manifest: Dict[str, Any], base_dir: Path, fps: float, *, raw: bool = False) -> Dict[str, Any]:
    """
    Frames of a capture with its two known faults undone (clip_cleanup.py): the picture cut off when the page
    grew the player during captures made before capture_version 2, and pictures repeated because the footage has
    a lower frame rate than the file. {"frames", "index" (frame number at "fps"), "fps", "pad", "notes"}
    """
    import clip_cleanup

    frames: List[Any] = []
    index: List[int] = []
    times: List[float] = []
    for item in manifest.get("frames", []):
        img = cv2.imread(str(base_dir / item["file"]))
        if img is None:
            continue
        index.append(int(item.get("frame_idx", len(index))))
        times.append(float(item.get("time_s", index[-1] / fps)))
        frames.append(img)
    out: Dict[str, Any] = {"frames": frames, "index": index, "times": times, "fps": fps, "pad": (0, 0, 0, 0), "notes": []}
    if raw or len(frames) < 12:
        return out
    if int(manifest.get("capture_version") or 1) < 2:
        lay = clip_cleanup.find_layout_change([cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames[:12]])
        if lay is not None:
            frames = [clip_cleanup.pad_even(f, lay.pad) for f in frames[lay.first:]]
            index, times = index[lay.first:], times[lay.first:]
            out["pad"] = lay.pad
            out["notes"].append(f"cut-off capture padded back to the full picture (left {lay.pad[0]}, top {lay.pad[1]}, right {lay.pad[2]}, bottom {lay.pad[3]} px)")
    rep = clip_cleanup.repeated_frames(clip_cleanup.frame_differences([cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames]))
    tm = clip_cleanup.native_timing(times, rep, fps)
    if tm.repeated:
        out["notes"].append(f"{tm.repeated} repeated frame(s) dropped" + (f", native rate {tm.fps:g} fps" if tm.retimed else ""))
    if tm.retimed:
        first = int(round(times[tm.keep[0]] * tm.fps))
        index = [first + int(n) for n in tm.index]
    else:
        index = [index[i] for i in tm.keep]
    out.update(frames=[frames[i] for i in tm.keep], index=index, times=[times[i] for i in tm.keep], fps=tm.fps)
    return out


def _shifted_court_px(court_px: Any, pad: Tuple[int, int, int, int]) -> Any:
    """Court points measured on the cut-off frames, moved into the padded picture."""
    if not court_px or not (pad[0] or pad[1]) or court_homography is None:
        return court_px
    img, crt = court_homography.court_pairs(court_px)
    return [{"court": [x, z], "px": [u + pad[0], v + pad[1]]} for (u, v), (x, z) in zip(img, crt)]


def extract_from_frames_manifest(manifest_path: Path, meta_override: Optional[VideoMeta] = None) -> List[Dict[str, Any]]:
    """Timing rows only (unchanged return shape). See extract_from_frames_manifest_full."""
    return extract_from_frames_manifest_full(manifest_path, meta_override, footwork=False)["timing"]


def extract_from_frames_manifest_full(
    manifest_path: Path,
    meta_override: Optional[VideoMeta] = None,
    *,
    court_px: Any = None,
    footwork: bool = True,
    follow_roi: bool = False,
    separate: bool = False,
    raw_frames: bool = False,
    manual_hits: Sequence[HitEvent] = (),
    workers: int = 4,
) -> Dict[str, Any]:
    """
    Deterministic CV extraction from a browser_capture.mjs `manifest.json` frame sequence.
    Zero video files downloaded; operates purely on captured frames + exact timestamps.
    `court_px` overrides the manifest's own "court_px" field (full-frame pixels of named court points).
    Capture faults are repaired first unless `raw_frames` (load_manifest_frames); `separate`: see extract_players.
    """
    if cv2 is None or np is None or mp is None:
        missing = [name for name, mod in [("opencv-python-headless", cv2), ("numpy", np), ("mediapipe", mp)] if mod is None]
        raise RuntimeError(
            f"Missing Python CV packages: {', '.join(missing)}. "
            f"Install with: python3 -m pip install -r tools/m6-auto/requirements.txt"
        )

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    base_dir = manifest_path.parent
    fps = float(manifest.get("fps") or (meta_override.fps if meta_override else 30.0))
    meta = VideoMeta(
        video_title=(meta_override.video_title if meta_override and meta_override.video_title else manifest.get("title", manifest_path.stem)),
        channel=(meta_override.channel if meta_override and meta_override.channel else manifest.get("channel", "BWF TV")),
        url=(meta_override.url if meta_override and meta_override.url else manifest.get("url", f"local://{manifest_path.name}")),
        fps=fps,
        near_player=(meta_override.near_player if meta_override and meta_override.near_player else manifest.get("near_player", "Near Player")),
        far_player=(meta_override.far_player if meta_override and meta_override.far_player else manifest.get("far_player", "Far Player")),
        gender=(meta_override.gender if meta_override else manifest.get("gender", "M")),
        view=manifest.get("view", "broadcast_rear"),
        near_hand=str(manifest.get("near_hand", "R")),
        far_hand=str(manifest.get("far_hand", "R")),
    )
    if court_px is None:
        court_px = manifest.get("court_px")
    clip = load_manifest_frames(manifest, base_dir, fps, raw=raw_frames)
    fps = meta.fps = clip["fps"]
    court_px = _shifted_court_px(court_px, clip["pad"])
    for note in clip["notes"]:
        print(f"[extract_timing] {note}", file=sys.stderr)
    if separate:
        return extract_players(clip["frames"], clip["times"], fps, meta, court_px=court_px, footwork=footwork,
                               manual_hits=manual_hits, workers=workers, notes=clip["notes"], index=clip["index"])
    hom = _resolve_homography(court_px) if footwork else None
    hom_tried = bool(court_px) or not footwork
    if footwork and hom is None and clip["frames"]:
        step = max(1, len(clip["frames"]) // 12)
        best_hom = None
        for s_img in clip["frames"][::step]:
            if not is_broadcast_rear_frame(s_img):
                continue
            cand_hom = _resolve_homography(None, s_img)
            if cand_hom is not None and (best_hom is None or cand_hom.quality > best_hom.quality):
                best_hom = cand_hom
                if best_hom.quality >= 0.84:
                    break
        if best_hom is not None:
            hom = best_hom
            hom_tried = True

    pose_near = _PoseWrapper()
    pose_far = _PoseWrapper()
    follow = {"near": _RoiFollower("near"), "far": _RoiFollower("far")} if follow_roi else None

    near_track: List[PoseFrame] = []
    far_track: List[PoseFrame] = []
    shuttle_xy: List[Optional[Tuple[float, float]]] = []
    flow_energies: List[float] = []
    valid_cam_mask: List[bool] = []
    frame_indices: List[int] = []
    prev_gray = None
    frame_w = frame_h = 0

    try:
        for frame, f_idx in zip(clip["frames"], clip["index"]):
            h, w = frame.shape[:2]
            frame_w, frame_h = w, h
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            frame_indices.append(f_idx)

            is_rear = is_broadcast_rear_frame(frame)
            valid_cam_mask.append(is_rear)
            if prev_gray is not None:
                diff = cv2.absdiff(gray, prev_gray)
                flow_energies.append(float(np.mean(diff)))
                _, thresh = cv2.threshold(diff, 35, 255, cv2.THRESH_BINARY)
                cnts, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                best_blob = None
                for c in cnts:
                    area = cv2.contourArea(c)
                    if 4.0 <= area <= 140.0:
                        x, y, bw, bh = cv2.boundingRect(c)
                        if y < int(h * 0.78):
                            best_blob = (x + bw * 0.5, y + bh * 0.5)
                            break
                shuttle_xy.append(best_blob)
            else:
                flow_energies.append(0.0)
                shuttle_xy.append(None)
            prev_gray = gray

            if is_rear:
                if not hom_tried:
                    hom = _resolve_homography(None, frame)
                    hom_tried = True
                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                if follow is not None:
                    pf_near = follow["near"].detect(pose_near, rgb, f_idx, fps, hom)
                    pf_far = follow["far"].detect(pose_far, rgb, f_idx, fps, hom)
                else:
                    pf_near = _pose_from_roi(pose_near, rgb, int(w * 0.15), int(h * 0.42), int(w * 0.85), int(h * 0.98), f_idx, fps, "near", hom)
                    pf_far = _pose_from_roi(pose_far, rgb, int(w * 0.22), int(h * 0.14), int(w * 0.78), int(h * 0.62), f_idx, fps, "far", hom)
                if pf_near:
                    near_track.append(pf_near)
                if pf_far:
                    far_track.append(pf_far)
    finally:
        pose_near.close()
        pose_far.close()

    # Map local sequence indices back to absolute video frame_idx
    idx_to_pos = {f_idx: pos for pos, f_idx in enumerate(frame_indices)}
    live_near = [p for p in near_track if not is_slowmo_or_replay(flow_energies, idx_to_pos.get(p.frame_idx, 0))]
    live_far = [p for p in far_track if not is_slowmo_or_replay(flow_energies, idx_to_pos.get(p.frame_idx, 0))]

    vis_local = detect_visual_shuttle_hits(shuttle_xy, fps)
    hits = [
        HitEvent(frame_idx=frame_indices[pos], time_s=frame_indices[pos] / fps, hitter="unknown", source="visual", conf=0.82)
        for pos in vis_local
        if pos < len(valid_cam_mask) and valid_cam_mask[pos] and not is_slowmo_or_replay(flow_energies, pos)
    ]
    timing = segment_events_from_tracks(live_near, live_far, hits, meta)  # also assigns hitters
    return {
        "timing": timing,
        "footwork": _footwork_rows(live_near, live_far, hits, meta) if footwork else [],
        "view_quality": "homography" if hom is not None else "approx",
        "homography_rms_m": (round(float(hom.rms_m), 4) if hom is not None else None),
        "_dump": {
            "meta": meta, "width": frame_w, "height": frame_h, "hom": hom, "court_px": court_px,
            "near_track": near_track, "far_track": far_track, "live_near": live_near, "live_far": live_far,
            "frame_indices": frame_indices, "hits": hits, "video_file": manifest.get("video_file") or manifest.get("file") or "",
        },
    }


class _FixedPose:
    """Stands in for the pose model: hands _pose_from_roi landmarks that are already known (full-frame px)."""

    def __init__(self, w: int, h: int) -> None:
        self.size = (float(w), float(h))
        self.kp: Any = None

    def detect(self, _crop: Any) -> List[_NormLm]:
        w, h = self.size
        return [_NormLm(float(x) / w, float(y) / h, float(min(1.0, max(0.0, v)))) for x, y, v in self.kp]


def _shuttle_candidates(frames: Sequence[Any]) -> Tuple[List[float], List[Optional[Tuple[float, float]]]]:
    """(mean frame difference, bright moving blob) per frame, as in the wide-crop extraction."""
    energy: List[float] = [0.0]
    blobs: List[Optional[Tuple[float, float]]] = [None]
    prev = cv2.cvtColor(frames[0], cv2.COLOR_BGR2GRAY)
    for frame in frames[1:]:
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        diff = cv2.absdiff(gray, prev)
        prev = gray
        energy.append(float(np.mean(diff)))
        _, thresh = cv2.threshold(diff, 35, 255, cv2.THRESH_BINARY)
        cnts, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        best = None
        for c in cnts:
            if 4.0 <= cv2.contourArea(c) <= 140.0:
                x, y, bw, bh = cv2.boundingRect(c)
                if y < int(gray.shape[0] * 0.78):
                    best = (x + bw * 0.5, y + bh * 0.5)
                    break
        blobs.append(best)
    return energy, blobs


def extract_players(
    frames: Sequence[Any],
    times: Sequence[float],
    fps: float,
    meta: VideoMeta,
    *,
    court_px: Any = None,
    footwork: bool = True,
    manual_hits: Sequence[HitEvent] = (),
    workers: int = 4,
    notes: Sequence[str] = (),
    index: Optional[Sequence[int]] = None,
) -> Dict[str, Any]:
    """
    Same result as the extract_*_full functions, from the longest fixed rear-camera shot in `frames`, with the
    two players separated before pose estimation (player_tracks.py). RuntimeError when there is no such shot
    or its court lines cannot be fitted. manual_hits: times in seconds from the start of the shot.
    index: frame numbers at `fps` when the frames are cleaned already (load_manifest_frames); else done here.
    """
    import clip_cleanup
    import player_tracks as pt

    notes = list(notes)
    shots = clip_cleanup.rear_shots(frames, is_broadcast_rear_frame, fps)
    if not shots:
        raise RuntimeError("no shot of 1.5 s or longer from a fixed camera behind the court in this clip")
    hom = _resolve_homography(court_px) if court_px else None
    shot = shots[0]
    if hom is None:
        for shot in shots:
            hom = _resolve_homography(None, shot.background)
            if hom is not None:
                break
        else:
            raise RuntimeError(f"court lines not found in any of the {len(shots)} rear-view shot(s); give --court-px")
    pos = np.arange(shot.a, shot.b)
    if index is not None:
        idx = np.asarray(index, dtype=int)[pos] - int(index[shot.a])
    else:
        gray = [cv2.cvtColor(frames[i], cv2.COLOR_BGR2GRAY) for i in pos]
        tm = clip_cleanup.native_timing([times[i] for i in pos], clip_cleanup.repeated_frames(clip_cleanup.frame_differences(gray)), fps)
        pos, idx, fps = pos[tm.keep], tm.index, tm.fps
        if tm.repeated:
            notes.append(f"{tm.repeated} repeated frame(s) dropped" + (f", native rate {fps:g} fps" if tm.retimed else ""))
    meta.fps = fps
    stack = np.stack([clip_cleanup.pad_even(frames[i], (0, 0, 0, 0)) for i in pos])
    T, h, w = stack.shape[:3]
    cam = court_homography.camera_from_homography(hom, w, h)
    if cam is None:
        raise RuntimeError("the court points do not fit a camera behind the court")
    t_src = float(times[int(pos[0])])
    print(f"[extract_timing] shot {t_src:.2f}-{t_src + idx[-1] / fps:.2f} s, {T} frames @ {fps:g} fps; court fit {hom.rms_m * 100:.1f} cm", file=sys.stderr)

    sep = pt.separate(stack, clip_cleanup.pad_even(shot.background, (0, 0, 0, 0)), cam)  # same size as the frames
    passes = pt.pose_passes(stack, sep, str(_ensure_pose_task_model()), workers=workers)
    model = _FixedPose(w, h)
    tracks: Dict[str, List[PoseFrame]] = {}
    events: Dict[str, List[PoseFrame]] = {}
    for side in pt.SIDES:
        fused = pt.clean_track(pt.fuse_poses(passes[side], sep, side), sep.boxes[side].hp)
        hidden = pt.hidden_feet(fused.kp, sep, side)
        info: Dict[str, Any] = {}
        for K, dst in ((fused.kp, tracks), (fused.raw, events)):   # landings need the unsmoothed feet
            tr = []
            for t in range(T):
                if np.isnan(K[t, 0, 0]):
                    continue
                model.kp = K[t]
                pf = _pose_from_roi(model, stack[t], 0, 0, w, h, t, fps, side, hom, approx_box=_fixed_box(side, w, h))  # type: ignore[arg-type]
                if pf is not None:
                    tr.append(pf)
            info = info or pt.correct_floor(tr, K[:, [23, 24], :2].mean(axis=1), hom, fps, hidden, sep.boxes[side].hp)
            if dst is events:
                pt.correct_floor(tr, K[:, [23, 24], :2].mean(axis=1), hom, fps, hidden, sep.boxes[side].hp, keep_airborne=True)
            for p in tr:                          # a leg nobody can see is a guess: below the 0.3 that ?videomatch compares
                for q, js in enumerate(((25, 27, 29, 31), (26, 28, 30, 32))):
                    if hidden[p.frame_idx, q] and p.kp_px:
                        p.kp_px = [(u, v, min(c, 0.2)) if j in js else (u, v, c) for j, (u, v, c) in enumerate(p.kp_px)]
            dst[side] = tr
        spans = ", ".join(f"{idx[a] / fps:.2f}-{idx[b] / fps:.2f}" for a, b in info["airborne"])
        notes.append(f"{side}: pose in {fused.n_measured}/{T} frames, {fused.n_filled} interpolated"
                     + (f", {info['hidden']} frames with a hidden foot (position from the hips)" if info["hidden"] else "")
                     + (f", {info['unreachable']} positions replaced (too far to run to)" if info["unreachable"] else "")
                     + (f", path bridged while off the floor at {spans} s" if spans else ""))
    notes.append(f"players separated by motion, size and clothing colour (colour difference {sep.colour_separation:.2f} of 1)")

    # everything onto the source's frame numbers
    first = int(round(t_src * fps))
    for tr in list(tracks.values()) + list(events.values()):
        for p in tr:
            p.frame_idx = first + int(idx[p.frame_idx])
            p.time_s = p.frame_idx / fps
    if manual_hits:
        hits = [HitEvent(frame_idx=first + int(round(x.time_s * fps)), time_s=first / fps + x.time_s, hitter=x.hitter, source="manual", conf=x.conf) for x in manual_hits]
        notes.append(f"{len(hits)} hit(s) given by hand")
        near, far = events["near"], events["far"]
    else:
        energy, blobs = _shuttle_candidates(stack)
        hits = [HitEvent(frame_idx=first + int(idx[i]), time_s=(first + int(idx[i])) / fps, hitter="unknown", source="visual", conf=0.82)
                for i in detect_visual_shuttle_hits(blobs, fps) if not is_slowmo_or_replay(energy, i)]
        near, far = events["near"], events["far"]
        notes.append(f"{len(hits)} hit(s) guessed from bright moving blobs: unreliable, check them or give --hits")
    timing = segment_events_from_tracks(tracks["near"], tracks["far"], hits, meta)  # also assigns hitters
    return {
        "timing": timing,
        "footwork": _footwork_rows(near, far, hits, meta) if footwork else [],
        "view_quality": "homography",
        "homography_rms_m": round(float(hom.rms_m), 4),
        "_dump": {
            "meta": meta, "width": w, "height": h, "hom": hom, "court_px": court_px,
            "near_track": tracks["near"], "far_track": tracks["far"], "live_near": near, "live_far": far,
            "frame_indices": [first + i for i in range(int(idx[-1]) + 1)], "hits": hits, "video_file": "",
            "first_frame": first, "clip": (stack, idx), "source_start_s": t_src, "notes": notes,
        },
    }


def write_clip(path: Path, frames: Any, index: Any, fps: float) -> bool:
    """H.264 clip with one picture per track frame (a missing frame repeats the one before). Needs ffmpeg."""
    T, h, w = frames.shape[:3]
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", f"{fps:g}", "-i", "-",
           "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-g", "12", "-movflags", "+faststart", str(path)]
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    except FileNotFoundError:
        return False
    assert proc.stdin is not None
    for n in range(int(index[-1]) + 1):
        proc.stdin.write(frames[int(np.searchsorted(index, n, side="right")) - 1].tobytes())
    proc.stdin.close()
    return proc.wait() == 0


def dump_track_from_result(result: Dict[str, Any], out_path: Path) -> Optional[int]:
    """Write the TrackFile v1 JSON for an extract_*_full result; returns the frame count (None = no data)."""
    d = result.get("_dump")
    if not d:
        return None
    import copy

    import track_dump  # numpy only

    first = int(d.get("first_frame", 0))
    if first:  # the track starts at 0 and belongs to the clip written next to it
        moved = lambda seq: [_moved(copy.copy(p), first, d["meta"].fps) for p in seq]  # noqa: E731
        d = {**d, **{k: moved(d[k]) for k in ("near_track", "far_track", "live_near", "live_far", "hits")},
             "frame_indices": [i - first for i in d["frame_indices"]]}
    if d.get("clip"):
        clip_path = Path(out_path).with_name(Path(out_path).name.removesuffix(".json").removesuffix(".track") + ".mp4")
        clip_path.parent.mkdir(parents=True, exist_ok=True)
        if write_clip(clip_path, *d["clip"], d["meta"].fps):
            d["video_file"] = str(clip_path)
        else:
            print("[extract_timing] ffmpeg is missing or failed: no video clip written for the track", file=sys.stderr)
    track = track_dump.build_track_file(
        d["meta"],
        width=d["width"],
        height=d["height"],
        near_track=d["near_track"],
        far_track=d["far_track"],
        frame_indices=d["frame_indices"],
        hits=d["hits"],
        event_tracks={"near": d["live_near"], "far": d["live_far"]},
        hom=d["hom"],
        court_px=d["court_px"],
        video_file=d.get("video_file") or None,
        extra_notes=([f"clip starts at {d['source_start_s']:.2f} s of the source"] if "source_start_s" in d else []) + list(d.get("notes", [])),
    )
    track_dump.write_track_file(out_path, track)
    return len(d["frame_indices"])


def _moved(p: Any, first: int, fps: float) -> Any:
    p.frame_idx -= first
    p.time_s = p.frame_idx / fps
    return p


def parse_hits(arg: str) -> List[HitEvent]:
    """"near:1.96,far:2.68" (seconds from the start of the shot) -> hits"""
    out = []
    for part in filter(None, (q.strip() for q in arg.split(","))):
        side, _, t = part.partition(":")
        if side not in ("near", "far"):
            raise ValueError(f"hit '{part}' is not near:SECONDS or far:SECONDS")
        out.append(HitEvent(frame_idx=0, time_s=float(t), hitter=side, source="manual", conf=0.9))
    return sorted(out, key=lambda q: q.time_s)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Stage 2: Zero-Human / Zero-LLM Badminton CV+Audio Timing Extractor")
    src_group = parser.add_mutually_exclusive_group(required=True)
    src_group.add_argument("--video", help="Input badminton video file (.mp4/.mkv/.webm/.mov)")
    src_group.add_argument("--frames-manifest", help="Input manifest.json from browser_capture.mjs")
    parser.add_argument("--title", default="", help="Video title metadata")
    parser.add_argument("--channel", default="local", help="Channel / dataset source")
    parser.add_argument("--url", default="", help="Source URL (https://www.youtube.com/watch?v=... or local://...)")
    parser.add_argument("--near-player", default="Near Player", help="Near-court player name")
    parser.add_argument("--far-player", default="Far Player", help="Far-court player name")
    parser.add_argument("--gender", default="M", choices=["M", "W", "m", "w", "F", "f"], help="Gender M or W")
    parser.add_argument("--near-hand", default="R", choices=["R", "L", "r", "l"], help="Near player's racket hand [R]")
    parser.add_argument("--far-hand", default="R", choices=["R", "L", "r", "l"], help="Far player's racket hand [R]")
    parser.add_argument("--fps", type=float, default=30.0, help="Fallback FPS if container header is missing")
    parser.add_argument("--max-seconds", type=float, default=None, help="Optional limit for quick smoke scans")
    parser.add_argument("--min-conf", type=float, default=qc_filter.DEFAULT_MIN_CONFIDENCE, help="QC minimum pose confidence")
    parser.add_argument("--footwork-min-conf", type=float, default=0.60, help="QC minimum confidence for footwork kinematics [0.60]")
    parser.add_argument("--out-raw", default="", help="Optional path to dump raw pre-QC JSON rows")
    parser.add_argument("--merge-csv", default="docs/timing/video-timing-data.csv", help="Master CSV path for Stage 3 QC merge")
    parser.add_argument(
        "--court-px",
        default="",
        help="Court points in full-frame pixels for the footwork homography: JSON string or path, e.g. "
        '\'{"near_left":[212,1010],"near_right":[1710,1012],"far_left":[655,322],"far_right":[1268,322]}\'',
    )
    parser.add_argument("--footwork-csv", default="docs/timing/footwork-kinematics-data.csv", help="Footwork kinematics CSV for the QC merge")
    parser.add_argument("--no-footwork", action="store_true", help="Skip footwork kinematics extraction")
    parser.add_argument("--write", action="store_true", help="Write QC-accepted rows into --merge-csv (and --footwork-csv)")
    parser.add_argument("--json", dest="json_out", action="store_true", help="Emit JSON summary")
    parser.add_argument(
        "--follow-roi",
        action="store_true",
        help="Crop each player around their last pose (square, 1.7x the body) instead of the fixed wide ROIs; "
        "with --court-px a pose only counts when its feet are on that player's half. Off by default (old behaviour).",
    )
    parser.add_argument(
        "--dump-track",
        default="",
        help="Also write the per-frame video-match track (TrackFile v1, src/debug/videomatch/types.ts) to this JSON path: "
        "33 BlazePose landmarks per player and frame in full-frame px, court-plane pelvis / ankles, footwork events. "
        "Turns on --separate-players and writes the matching video clip next to it (OUT.mp4 for OUT.track.json)",
    )
    parser.add_argument(
        "--separate-players",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Tell the two players apart (motion, size on the court, clothing colour) before estimating poses, on the longest "
        "fixed rear-camera shot. Default: on with --dump-track, otherwise off (old wide crops).",
    )
    parser.add_argument("--raw-frames", action="store_true", help="Do not repair a frames manifest (cut-off pictures, repeated frames)")
    parser.add_argument("--start-sec", type=float, default=0.0, help="--separate-players with --video: start of the window read (length: --max-seconds [12])")
    parser.add_argument("--hits", default="", help='--separate-players: hits read by eye, seconds from the start of the shot, e.g. "far:1.12,near:1.96"')
    parser.add_argument("--workers", type=int, default=4, help="--separate-players: pose processes [4]")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_arg_parser().parse_args(argv)

    gender = "W" if args.gender.upper() in {"W", "F"} else "M"
    want_footwork = not args.no_footwork
    court_px: Any = None
    if args.court_px:
        if court_homography is None:
            print("[extract_timing] --court-px needs numpy", file=sys.stderr)
            return 1
        try:
            court_px = court_homography.parse_court_px(args.court_px)
            court_homography.homography_from_court_px(court_px)  # fail fast on bad / degenerate points
        except (ValueError, json.JSONDecodeError) as exc:
            print(f"[extract_timing] invalid --court-px: {exc}", file=sys.stderr)
            return 1
    separate = args.separate_players if args.separate_players is not None else bool(args.dump_track) and not args.follow_roi
    kw: Dict[str, Any] = {"follow_roi": True} if args.follow_roi else {}
    if separate:
        try:
            kw = {"separate": True, "manual_hits": parse_hits(args.hits), "workers": max(1, args.workers)}
        except ValueError as exc:
            print(f"[extract_timing] invalid --hits: {exc}", file=sys.stderr)
            return 1
    if args.frames_manifest:
        m_path = Path(args.frames_manifest)
        if not m_path.exists():
            print(f"[extract_timing] Manifest not found: {m_path}", file=sys.stderr)
            return 1
        meta_ov = VideoMeta(
            video_title=args.title,
            channel=args.channel,
            url=args.url,
            fps=args.fps,
            near_player=args.near_player,
            far_player=args.far_player,
            gender=gender,
            near_hand=args.near_hand.upper(),
            far_hand=args.far_hand.upper(),
        ) if args.title or args.url else None
        if args.raw_frames:
            kw["raw_frames"] = True
        try:
            result = extract_from_frames_manifest_full(m_path, meta_ov, court_px=court_px, footwork=want_footwork, **kw)
        except RuntimeError as exc:
            print(f"[extract_timing] {m_path}: {exc}", file=sys.stderr)
            return 1
        src_label = m_path.name
    else:
        video_path = Path(args.video)
        if not video_path.exists():
            print(f"[extract_timing] Video not found: {video_path}", file=sys.stderr)
            return 1
        meta = VideoMeta(
            video_title=args.title or video_path.stem,
            channel=args.channel,
            url=args.url or f"local://{video_path.name}",
            fps=args.fps,
            near_player=args.near_player,
            far_player=args.far_player,
            gender=gender,
            near_hand=args.near_hand.upper(),
            far_hand=args.far_hand.upper(),
        )
        if separate and args.start_sec:
            kw["start_sec"] = args.start_sec
        try:
            result = extract_from_video_full(video_path, meta, max_seconds=args.max_seconds, court_px=court_px, footwork=want_footwork, **kw)
        except RuntimeError as exc:
            print(f"[extract_timing] {video_path}: {exc}", file=sys.stderr)
            return 1
        src_label = video_path.name
    raw_rows = result["timing"]
    fw_rows = result["footwork"]
    if args.dump_track:
        n_dump = dump_track_from_result(result, Path(args.dump_track))
        if n_dump is None:
            print("[extract_timing] --dump-track: this extraction returned no per-frame data", file=sys.stderr)
            return 1
        print(f"[extract_timing] track file: {args.dump_track} ({n_dump} frames)", file=sys.stderr)
    if args.out_raw:
        Path(args.out_raw).write_text(json.dumps({"timing": raw_rows, "footwork": fw_rows}, ensure_ascii=False, indent=2), encoding="utf-8")

    summary = qc_filter.merge_candidates_into_csv(
        raw_rows,
        Path(args.merge_csv),
        min_conf=args.min_conf,
        allow_local_url=True,
        write=bool(args.write),
    )
    fw_summary: Dict[str, Any] = {"enabled": want_footwork, "candidates": 0, "accepted": 0, "duplicates": 0, "rejected": 0, "written": False}
    if want_footwork:
        fw_res = qc_filter.merge_footwork_into_csv(
            fw_rows,
            Path(args.footwork_csv),
            min_conf=args.footwork_min_conf,
            allow_local_url=True,
            write=bool(args.write),
        )
        fw_summary.update({k: fw_res[k] for k in ("target_csv", "candidates", "accepted", "duplicates", "rejected", "written", "rejected_details")})
    fw_summary["view_quality"] = result.get("view_quality")
    fw_summary["homography_rms_m"] = result.get("homography_rms_m")
    summary["footwork"] = fw_summary

    if args.json_out:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(
            f"[extract_timing] {src_label}: raw={len(raw_rows)} accepted={summary['accepted']} "
            f"duplicates={summary['duplicates']} rejected={summary['rejected']} written={summary['written']}"
        )
        if want_footwork:
            print(
                f"[extract_timing] footwork ({fw_summary['view_quality']}): raw={fw_summary['candidates']} accepted={fw_summary['accepted']} "
                f"duplicates={fw_summary['duplicates']} rejected={fw_summary['rejected']} written={fw_summary['written']}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
