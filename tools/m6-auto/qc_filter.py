#!/usr/bin/env python3
"""
Stage 3: Deterministic Quality-Control (QC) Gate for M6 Video Timing Measurements.

Pure Python standard library (zero external dependencies) so it runs identically
in local dev, cron jobs, and GitHub Actions CI.

Enforces 4 deterministic gates before any row enters docs/timing/video-timing-data.csv:
  1. Keypoint confidence >= 0.75 (default) + real-time 1x + valid fps/frames + no occlusion flag
  2. Physical plausibility bounds (ms) per event a1..e1 (outliers dropped)
  3. Automatic calculation of `ms` and `uncertainty_ms` from (frames, fps, slowmo_factor, view)
  4. Idempotent deduplication by normalized (url, timestamp, event, player)

Usage:
  python3 tools/m6-auto/qc_filter.py --in raw_extracted.csv --csv docs/timing/video-timing-data.csv --write
  python3 tools/m6-auto/qc_filter.py --in raw_extracted.csv --csv docs/timing/video-timing-data.csv --dry-run
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

EXPECTED_HEADERS: List[str] = [
    "id",
    "category",
    "event",
    "video_title",
    "channel",
    "url",
    "timestamp",
    "fps",
    "slowmo_factor",
    "player",
    "gender",
    "shot_type",
    "frames",
    "ms",
    "uncertainty_ms",
    "view",
    "notes",
]

EVENT_TO_CATEGORY: Dict[str, str] = {
    "a1": "a_split",
    "a2": "a_split",
    "b1": "b_lunge",
    "b2": "b_lunge",
    "b3": "b_lunge",
    "b4": "b_lunge",
    "c1": "c_rear",
    "c2": "c_rear",
    "d1": "d_overhead",
    "d2": "d_overhead",
    "d3": "d_overhead",
    "e1": "e_drive_bh_net",
}

# Physical plausibility bounds (milliseconds) for real-time 1x elite badminton
EVENT_MS_BOUNDS: Dict[str, Tuple[float, float]] = {
    "a1": (-160.0, 420.0),
    "a2": (40.0, 320.0),
    "b1": (180.0, 950.0),
    "b2": (-150.0, 320.0),
    "b3": (200.0, 900.0),
    "b4": (200.0, 1600.0),
    "c1": (120.0, 900.0),
    "c2": (60.0, 450.0),
    "d1": (80.0, 380.0),
    "d2": (40.0, 260.0),
    "d3": (80.0, 550.0),
    "e1": (40.0, 260.0),
}

DEFAULT_MIN_CONFIDENCE = 0.75
VALID_VIEWS = {"broadcast_rear", "side", "courtside"}
YOUTUBE_URL_RE = re.compile(r"^https://www\.youtube\.com/watch\?v=[\w-]+")
LOCAL_URL_RE = re.compile(r"^(https?://|local://)")


def parse_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    s = str(val).strip()
    if not s or s.lower() == "unknown":
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def parse_fps(raw: Any) -> Optional[float]:
    if raw is None:
        return None
    m = re.search(r"(\d+(?:\.\d+)?)", str(raw))
    if not m:
        return None
    v = float(m.group(1))
    return v if math.isfinite(v) and v > 0 else None


def normalize_url(url: str) -> str:
    u = (url or "").strip()
    # Canonicalize YouTube watch URLs to strip extra query params like &t= or &list=
    m = re.match(r"^(https://www\.youtube\.com/watch\?v=[\w-]+)", u)
    if m:
        return m.group(1)
    return u


def normalize_timestamp(ts: str) -> str:
    return re.sub(r"\s+", "", (ts or "").strip())


def dedup_key(row: Dict[str, str]) -> Tuple[str, str, str, str]:
    return (
        normalize_url(row.get("url", "")),
        normalize_timestamp(row.get("timestamp", "")),
        (row.get("event", "")).strip().lower(),
        (row.get("player", "")).strip().lower(),
    )


def compute_uncertainty_ms(fps: float, view: str, extra_frames: int = 0) -> int:
    base_frames = 2 if view == "broadcast_rear" else 1
    return int(round((1000.0 / fps) * (base_frames + max(0, extra_frames))))


def validate_and_normalize_row(
    raw_row: Dict[str, Any],
    *,
    min_conf: float = DEFAULT_MIN_CONFIDENCE,
    allow_local_url: bool = True,
) -> Tuple[Optional[Dict[str, str]], Optional[str]]:
    """
    Validate a candidate measurement row through Gates 1-3.
    Returns (normalized_row, None) if accepted, or (None, rejection_reason) if rejected.
    """
    event = str(raw_row.get("event", "")).strip().lower()
    if event not in EVENT_TO_CATEGORY:
        return None, f"unknown event '{event}'"

    expected_cat = EVENT_TO_CATEGORY[event]
    category = str(raw_row.get("category", "")).strip() or expected_cat
    if category != expected_cat:
        return None, f"category mismatch: '{category}' != '{expected_cat}' for event '{event}'"

    # Gate 1a: confidence & occlusion checks (optional columns when coming from CV extractor)
    conf = parse_float(raw_row.get("conf"))
    if conf is not None and conf < min_conf:
        return None, f"low keypoint confidence ({conf:.3f} < {min_conf:.2f})"

    occluded = str(raw_row.get("occluded", "")).strip().lower()
    if occluded in {"1", "true", "yes"}:
        return None, "occluded or jump-artifact frame sequence"

    # Gate 1b: real-time 1x + valid fps/frames
    fps = parse_fps(raw_row.get("fps"))
    if fps is None or fps < 15.0 or fps > 240.0:
        return None, f"invalid fps '{raw_row.get('fps')}'"

    slowmo = parse_float(raw_row.get("slowmo_factor", "1"))
    if slowmo != 1.0:
        return None, f"non-realtime slowmo_factor '{raw_row.get('slowmo_factor')}'"

    frames = parse_float(raw_row.get("frames"))
    if frames is None:
        return None, "missing or non-numeric frames"

    timestamp = normalize_timestamp(str(raw_row.get("timestamp", "")))
    if not timestamp:
        return None, "missing timestamp"

    url = normalize_url(str(raw_row.get("url", "")))
    if not url:
        return None, "missing url"
    if not YOUTUBE_URL_RE.match(url):
        if not (allow_local_url and LOCAL_URL_RE.match(url)):
            return None, f"invalid url format '{url}'"

    view = str(raw_row.get("view", "broadcast_rear")).strip() or "broadcast_rear"
    if view not in VALID_VIEWS:
        return None, f"invalid view '{view}'"

    gender = str(raw_row.get("gender", "M")).strip().upper()
    if gender not in {"M", "W"}:
        gender = "W" if gender == "F" else "M"

    # Gate 3: auto-calculate ms & uncertainty_ms
    calc_ms = int(round((frames * 1000.0) / fps / slowmo))
    lo_ms, hi_ms = EVENT_MS_BOUNDS[event]

    # Gate 2: physical plausibility bounds
    if calc_ms < lo_ms or calc_ms > hi_ms:
        return None, f"ms={calc_ms} outside physical bounds [{lo_ms:.0f}, {hi_ms:.0f}] for {event}"

    unc_in = parse_float(raw_row.get("uncertainty_ms"))
    unc_ms = int(round(unc_in)) if (unc_in is not None and unc_in > 0) else compute_uncertainty_ms(fps, view)

    frames_str = str(int(round(frames))) if abs(frames - round(frames)) < 1e-6 else f"{frames:.2f}"
    fps_str = str(int(round(fps))) if abs(fps - round(fps)) < 1e-6 else f"{fps:.2f}"

    notes = str(raw_row.get("notes", "")).strip()
    if conf is not None and "conf=" not in notes:
        notes = f"{notes} [cv conf={conf:.2f}]".strip()

    normalized: Dict[str, str] = {
        "id": str(raw_row.get("id", "")).strip(),
        "category": expected_cat,
        "event": event,
        "video_title": str(raw_row.get("video_title", "")).strip() or "Untitled Match",
        "channel": str(raw_row.get("channel", "")).strip() or "local",
        "url": url,
        "timestamp": timestamp,
        "fps": fps_str,
        "slowmo_factor": "1",
        "player": str(raw_row.get("player", "")).strip() or "Unknown",
        "gender": gender,
        "shot_type": str(raw_row.get("shot_type", "")).strip() or event,
        "frames": frames_str,
        "ms": str(calc_ms),
        "uncertainty_ms": str(unc_ms),
        "view": view,
        "notes": notes,
    }
    return normalized, None


def read_csv_rows(csv_path: Path) -> List[Dict[str, str]]:
    if not csv_path.exists():
        return []
    with csv_path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return [{k.strip(): (v or "").strip() for k, v in row.items() if k is not None} for row in reader]


def write_csv_rows(csv_path: Path, rows: List[Dict[str, str]]) -> None:
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=EXPECTED_HEADERS, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({h: row.get(h, "") for h in EXPECTED_HEADERS})


def next_id_number(rows: List[Dict[str, str]]) -> int:
    max_num = 0
    for r in rows:
        m = re.match(r"^V(\d+)$", (r.get("id") or "").strip())
        if m:
            max_num = max(max_num, int(m.group(1)))
    return max_num + 1


def merge_candidates_into_csv(
    candidates: List[Dict[str, Any]],
    target_csv: Path,
    *,
    min_conf: float = DEFAULT_MIN_CONFIDENCE,
    allow_local_url: bool = True,
    write: bool = False,
) -> Dict[str, Any]:
    existing = read_csv_rows(target_csv)
    seen = {dedup_key(r) for r in existing if (r.get("timestamp") or "").strip() and (r.get("frames") or "").strip()}

    accepted: List[Dict[str, str]] = []
    rejected: List[Dict[str, str]] = []
    duplicates: List[Dict[str, str]] = []

    next_num = next_id_number(existing)
    for idx, cand in enumerate(candidates):
        norm, err = validate_and_normalize_row(cand, min_conf=min_conf, allow_local_url=allow_local_url)
        if err or norm is None:
            rejected.append({"index": str(idx), "event": str(cand.get("event", "")), "reason": err or "invalid"})
            continue

        key = dedup_key(norm)
        if key in seen:
            duplicates.append({"index": str(idx), "event": norm["event"], "timestamp": norm["timestamp"], "player": norm["player"]})
            continue

        seen.add(key)
        norm["id"] = f"V{next_num:03d}"
        next_num += 1
        accepted.append(norm)

    if write and accepted:
        # Insert accepted real measurements BEFORE trailing empty placeholder rows
        measured_existing = [r for r in existing if (r.get("frames") or "").strip() != ""]
        placeholder_existing = [r for r in existing if (r.get("frames") or "").strip() == ""]
        merged = measured_existing + accepted + placeholder_existing
        # Re-number placeholders if any ID collided
        used_ids = {r["id"] for r in measured_existing + accepted}
        re_num = next_id_number(measured_existing + accepted)
        for p in placeholder_existing:
            if not p.get("id") or p["id"] in used_ids:
                p["id"] = f"V{re_num:03d}"
                re_num += 1
            used_ids.add(p["id"])
        write_csv_rows(target_csv, merged)

    return {
        "target_csv": str(target_csv),
        "candidates": len(candidates),
        "accepted": len(accepted),
        "duplicates": len(duplicates),
        "rejected": len(rejected),
        "written": bool(write and accepted),
        "accepted_rows": accepted,
        "rejected_details": rejected,
    }


# ---------------------------------------------------------------------------
# Footwork kinematics rows (docs/timing/footwork-kinematics-data.csv)
# ---------------------------------------------------------------------------

FOOTWORK_HEADERS: List[str] = [
    "id", "video_title", "channel", "url", "timestamp", "fps", "player", "gender", "zone", "phase",
    "dist_m", "time_avail_s", "step_count", "stride_mean_m", "lunge_lead_m", "side_step_m",
    "plant_reach_max_m", "split_width_m", "pelvis_drop_ratio", "overlap_ratio", "rear_foot_mode",
    "vmax_mps", "accel_mps2", "decel_mps2", "hip_yaw_deg", "foot_yaw_deg", "knee_deg", "view", "conf",
    "source", "notes",
]

FOOTWORK_PHASE_ZONES: Dict[str, Tuple[str, ...]] = {
    "approach": ("FH_NET", "BH_NET", "FH_REAR", "BH_REAR", "FH_SIDE", "BH_SIDE"),
    "recovery": ("RECOVER_FROM_NET", "RECOVER_FROM_REAR", "SIDE_RETURN"),
    "split": ("SPLIT",),
}

# Plausible physical bounds (elite badminton, court-plane metres / seconds)
FOOTWORK_BOUNDS: Dict[str, Tuple[float, float]] = {
    "dist_m": (0.3, 7.5),
    "time_avail_s": (0.1, 3.0),
    "step_count": (0, 10),
    "stride_mean_m": (0.05, 2.2),
    "lunge_lead_m": (-0.2, 0.95),      # pelvis to ankle: a leg is 0.49 of stature, so more is a pelvis error
    "side_step_m": (0.0, 1.4),
    "plant_reach_max_m": (0.0, 1.05),  # the same, and the ankle rolls ~0.1 m off the landing point over the toe
    "split_width_m": (0.1, 1.2),
    "pelvis_drop_ratio": (0.0, 0.3),
    "overlap_ratio": (0.0, 0.8),
    "vmax_mps": (0.2, 7.0),
    "accel_mps2": (0.3, 30.0),
    "decel_mps2": (0.3, 40.0),
    "hip_yaw_deg": (-180.0, 180.0),
    "foot_yaw_deg": (-180.0, 180.0),
    "knee_deg": (0.0, 180.0),
}

# Columns that only make sense for some zones / phases (anything else must stay blank)
FOOTWORK_ZONE_ONLY: Dict[str, Tuple[str, ...]] = {
    "lunge_lead_m": ("FH_NET", "BH_NET"),
    "side_step_m": ("FH_SIDE", "BH_SIDE"),
    "rear_foot_mode": ("RECOVER_FROM_NET",),
    "split_width_m": ("SPLIT",),
    "pelvis_drop_ratio": ("SPLIT",),
}
FOOTWORK_REQUIRED: Dict[str, Tuple[str, ...]] = {
    "approach": ("dist_m", "time_avail_s", "step_count"),
    "recovery": ("dist_m", "time_avail_s", "step_count"),
    "split": ("split_width_m",),
}
FOOTWORK_SOURCES = {"cv", "manual"}
REAR_FOOT_MODES = {"drag", "stepin", "hop"}


def footwork_dedup_key(row: Dict[str, Any]) -> Tuple[str, str, str, str, str]:
    return (
        normalize_url(str(row.get("url", ""))),
        normalize_timestamp(str(row.get("timestamp", ""))),
        str(row.get("player", "")).strip().lower(),
        str(row.get("zone", "")).strip().upper(),
        str(row.get("phase", "")).strip().lower(),
    )


def _fmt_num(v: float, nd: int = 3) -> str:
    if abs(v - round(v)) < 1e-9 and nd == 0:
        return str(int(round(v)))
    s = f"{v:.{nd}f}".rstrip("0").rstrip(".")
    return s if s not in {"-0", ""} else "0"


def validate_footwork_row(
    raw_row: Dict[str, Any],
    *,
    min_conf: float = DEFAULT_MIN_CONFIDENCE,
    allow_local_url: bool = True,
) -> Tuple[Optional[Dict[str, str]], Optional[str]]:
    """Validate one footwork row. Returns (normalized_row, None) or (None, reason)."""
    source = str(raw_row.get("source", "")).strip().lower()
    if source == "synthetic":
        return None, "synthetic rows may not enter the footwork CSV"
    if source not in FOOTWORK_SOURCES:
        return None, f"invalid source '{source}' (cv or manual)"
    phase = str(raw_row.get("phase", "")).strip().lower()
    zone = str(raw_row.get("zone", "")).strip().upper()
    if phase not in FOOTWORK_PHASE_ZONES:
        return None, f"invalid phase '{phase}'"
    if zone not in FOOTWORK_PHASE_ZONES[phase]:
        return None, f"zone '{zone}' not valid for phase '{phase}'"

    conf = parse_float(raw_row.get("conf"))
    if conf is None:
        return None, "missing conf"
    if conf < min_conf or conf > 1.0:
        return None, f"conf {conf:.3f} outside [{min_conf:.2f}, 1]"

    fps = parse_fps(raw_row.get("fps"))
    if fps is None or fps < 15.0 or fps > 240.0:
        return None, f"invalid fps '{raw_row.get('fps')}'"
    timestamp = normalize_timestamp(str(raw_row.get("timestamp", "")))
    if not timestamp:
        return None, "missing timestamp"
    url = normalize_url(str(raw_row.get("url", "")))
    if not url:
        return None, "missing url"
    if not YOUTUBE_URL_RE.match(url) and not (allow_local_url and LOCAL_URL_RE.match(url)):
        return None, f"invalid url format '{url}'"
    view = str(raw_row.get("view", "broadcast_rear")).strip() or "broadcast_rear"
    if view not in VALID_VIEWS:
        return None, f"invalid view '{view}'"
    gender = str(raw_row.get("gender", "M")).strip().upper()
    if gender not in {"M", "W"}:
        if gender == "F":
            gender = "W"
        else:
            return None, f"invalid gender '{gender}'"
    player = str(raw_row.get("player", "")).strip()
    if not player:
        return None, "missing player"

    nums: Dict[str, str] = {}
    for col, (lo, hi) in FOOTWORK_BOUNDS.items():
        raw = raw_row.get(col, "")
        if raw is None or str(raw).strip() == "":
            continue
        v = parse_float(raw)
        if v is None:
            return None, f"{col} not numeric ('{raw}')"
        if v < lo or v > hi:
            return None, f"{col}={v:g} outside physical bounds [{lo:g}, {hi:g}]"
        if col in FOOTWORK_ZONE_ONLY and zone not in FOOTWORK_ZONE_ONLY[col]:
            return None, f"{col} only valid for {'/'.join(FOOTWORK_ZONE_ONLY[col])}"
        if col == "step_count":
            if abs(v - round(v)) > 1e-9:
                return None, "step_count must be an integer"
            nums[col] = str(int(round(v)))
        else:
            nums[col] = _fmt_num(v, 4 if col == "pelvis_drop_ratio" else 3)
    for col in FOOTWORK_REQUIRED[phase]:
        if col not in nums:
            return None, f"missing required {col} for phase {phase}"

    mode = str(raw_row.get("rear_foot_mode", "") or "").strip().lower()
    if mode:
        if zone not in FOOTWORK_ZONE_ONLY["rear_foot_mode"]:
            return None, "rear_foot_mode only valid for RECOVER_FROM_NET"
        if mode not in REAR_FOOT_MODES:
            return None, f"invalid rear_foot_mode '{mode}'"

    # physical cross-checks
    if "vmax_mps" in nums and "dist_m" in nums and "time_avail_s" in nums and phase != "split":
        if float(nums["dist_m"]) / max(1e-3, float(nums["time_avail_s"])) > float(nums["vmax_mps"]) * 1.25 + 0.2:
            return None, "mean speed dist/time exceeds the measured vmax"

    fps_str = str(int(round(fps))) if abs(fps - round(fps)) < 1e-6 else f"{fps:.2f}"
    notes = str(raw_row.get("notes", "") or "").strip()
    out: Dict[str, str] = {h: "" for h in FOOTWORK_HEADERS}
    out.update(nums)
    out.update({
        "id": str(raw_row.get("id", "") or "").strip(),
        "video_title": str(raw_row.get("video_title", "")).strip() or "Untitled Match",
        "channel": str(raw_row.get("channel", "")).strip() or "local",
        "url": url,
        "timestamp": timestamp,
        "fps": fps_str,
        "player": player,
        "gender": gender,
        "zone": zone,
        "phase": phase,
        "rear_foot_mode": mode,
        "view": view,
        "conf": _fmt_num(conf, 3),
        "source": source,
        "notes": notes,
    })
    return out, None


def _footwork_headers(target_csv: Path) -> List[str]:
    if target_csv.exists():
        with target_csv.open("r", encoding="utf-8", newline="") as f:
            first = f.readline().strip()
        if first:
            hdr = [h.strip() for h in next(csv.reader([first]))]
            if hdr:
                return hdr
    return list(FOOTWORK_HEADERS)


def next_footwork_id(rows: List[Dict[str, str]]) -> int:
    max_num = 0
    for r in rows:
        m = re.match(r"^F(\d+)$", (r.get("id") or "").strip())
        if m:
            max_num = max(max_num, int(m.group(1)))
    return max_num + 1


def merge_footwork_into_csv(
    candidates: List[Dict[str, Any]],
    target_csv: Path,
    *,
    min_conf: float = DEFAULT_MIN_CONFIDENCE,
    allow_local_url: bool = True,
    write: bool = False,
) -> Dict[str, Any]:
    """QC + dedup + F### ids, appended after the existing rows (which are kept as they are)."""
    headers = _footwork_headers(target_csv)
    missing = [h for h in FOOTWORK_HEADERS if h not in headers]
    if missing:
        raise ValueError(f"{target_csv} header lacks footwork columns: {missing}")
    existing = read_csv_rows(target_csv)
    seen = {footwork_dedup_key(r) for r in existing}
    accepted: List[Dict[str, str]] = []
    rejected: List[Dict[str, str]] = []
    duplicates: List[Dict[str, str]] = []
    next_num = next_footwork_id(existing)
    for idx, cand in enumerate(candidates):
        norm, err = validate_footwork_row(cand, min_conf=min_conf, allow_local_url=allow_local_url)
        if err or norm is None:
            rejected.append({"index": str(idx), "zone": str(cand.get("zone", "")), "phase": str(cand.get("phase", "")), "reason": err or "invalid"})
            continue
        key = footwork_dedup_key(norm)
        if key in seen:
            duplicates.append({"index": str(idx), "zone": norm["zone"], "timestamp": norm["timestamp"], "player": norm["player"]})
            continue
        seen.add(key)
        norm["id"] = f"F{next_num:03d}"
        next_num += 1
        accepted.append(norm)
    if write and accepted:
        target_csv.parent.mkdir(parents=True, exist_ok=True)
        with target_csv.open("w", encoding="utf-8", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=headers, extrasaction="ignore", lineterminator="\n")
            writer.writeheader()
            for row in existing + accepted:
                writer.writerow({h: row.get(h, "") for h in headers})
    return {
        "target_csv": str(target_csv),
        "candidates": len(candidates),
        "accepted": len(accepted),
        "duplicates": len(duplicates),
        "rejected": len(rejected),
        "written": bool(write and accepted),
        "accepted_rows": accepted,
        "rejected_details": rejected,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Stage 3: Deterministic QC Gate for M6 video timing CSV")
    parser.add_argument("--in", dest="input_path", required=True, help="Input raw CSV or JSON file of candidate rows")
    parser.add_argument("--csv", dest="target_csv", default="docs/timing/video-timing-data.csv", help="Target master CSV")
    parser.add_argument("--min-conf", type=float, default=DEFAULT_MIN_CONFIDENCE, help="Minimum pose confidence [0.75]")
    parser.add_argument("--strict-youtube-url", action="store_true", help="Reject non-YouTube URLs")
    parser.add_argument("--write", action="store_true", help="Merge accepted rows into --csv")
    parser.add_argument("--dry-run", action="store_true", help="Preview QC results without writing")
    parser.add_argument("--json", dest="json_out", action="store_true", help="Emit machine-readable JSON summary")
    args = parser.parse_args(argv)

    in_path = Path(args.input_path)
    if not in_path.exists():
        print(f"[qc_filter] Input not found: {in_path}", file=sys.stderr)
        return 1

    if in_path.suffix.lower() == ".json":
        payload = json.loads(in_path.read_text(encoding="utf-8"))
        candidates = payload if isinstance(payload, list) else payload.get("rows", [])
    else:
        candidates = read_csv_rows(in_path)

    result = merge_candidates_into_csv(
        candidates,
        Path(args.target_csv),
        min_conf=args.min_conf,
        allow_local_url=not args.strict_youtube_url,
        write=bool(args.write and not args.dry_run),
    )

    if args.json_out:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(
            f"[qc_filter] candidates={result['candidates']} accepted={result['accepted']} "
            f"duplicates={result['duplicates']} rejected={result['rejected']} written={result['written']}"
        )
        for rej in result["rejected_details"][:10]:
            print(f"  - rejected #{rej['index']} ({rej['event']}): {rej['reason']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
