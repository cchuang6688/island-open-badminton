/**
 * Auto-generated M6 footwork calibration parameters (scripts/calibrate-footwork.mjs, do not edit by hand).
 * Source: docs/timing/footwork-kinematics-data.csv (9 usable rows: M 6, W 3; 9 rows in the file,
 * ignored: 0 synthetic, 0 conf < 0.6, 0 without gender)
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run footwork:calibrate
 *
 * Each value: calibrated = clamp(baseline + w * (stat - baseline)), w = n / (n + minSamples), men and women
 * separately. With no rows every value equals M6_FOOTWORK_DEFAULTS (the pre-calibration constants).
 * Active when MotionFlags.m6 is on (default); ?motion=-m6 / legacy uses M6_FOOTWORK_DEFAULTS.
 *
 * Angles (hip yaw, foot yaw, knee flexion) are NOT parameters: the CSV reserves hip_yaw_deg / foot_yaw_deg /
 * knee_deg, but they are deliberately not wired, because broadcast MediaPipe world-landmark error (>= ~15 deg)
 * is about the size of the 15-30 deg effect they would tune.
 */
import { motionOn } from './MotionConfig';

export interface FootworkParams {
  /** NET approach: D above this adds a small step before the lunge (m) */
  netTwoStepDist: number;
  /** NET approach: D above this uses small + cross step before the lunge (m) */
  netThreeStepDist: number;
  /** REAR approach: D above this adds the chasse pair (m) */
  rearChasseDist: number;
  /** FH side: D above this adds a chasse before the side step (m) */
  sideChasseDist: number;
  /** Net lunge lead foot ahead of the pelvis goal (m, M3; legacy 0.62 stays hard-coded) */
  lungeLead: number;
  /** Largest planted-foot distance from the pelvis before the foot lifts early (m; leg IK tether 0.96 m) */
  plantedReach: number;
  /** FH side final step: racket foot this far to the racket side of the pelvis goal (m) */
  fhSideStep: number;
  /** BH side cross step: racket foot this far to the backhand side of the pelvis goal (m) */
  bhSideCross: number;
  /** Next foot lifts this fraction of the previous step's swing before it lands */
  overlap: number;
  /** Split-step foot lateral offset from the pelvis, as a fraction of stature */
  splitHalfWidth: number;
  /** Split-step loaded squat: pelvis drop after landing (m) */
  splitPelvisDrop: number;
  /** Net lunge recovery: time available below this -> rear foot hops (s) */
  rearFootHopBelow: number;
  /** Net lunge recovery: time available below this -> rear foot drags, else steps in (s) */
  rearFootDragBelow: number;
  /** Realism 'sim' movement ceilings (MovementModel; 'arcade' is not calibrated) */
  move: { vmax: number; accel: number; decel: number };
}

export interface FootworkFieldMeta {
  n: number;
  minSamples: number;
  weight: number;
  baseline: number;
  measured: number | null;
  calibrated: number;
  clamp: [number, number];
  detail: string;
}

/** Pre-calibration hard-coded values (exact) */
export const M6_FOOTWORK_DEFAULTS: FootworkParams = {
  "netTwoStepDist": 1.25,
  "netThreeStepDist": 2.3,
  "rearChasseDist": 1.4,
  "sideChasseDist": 1.3,
  "lungeLead": 0.5,
  "plantedReach": 0.86,
  "fhSideStep": 0.42,
  "bhSideCross": 0.38,
  "overlap": 0.18,
  "splitHalfWidth": 0.25,
  "splitPelvisDrop": 0.16,
  "rearFootHopBelow": 0.75,
  "rearFootDragBelow": 1.05,
  "move": {
    "vmax": 3.8,
    "accel": 10,
    "decel": 15
  }
};

export const M6_FOOTWORK_PARAMS_BY_GENDER: { M: FootworkParams; W: FootworkParams } = {
  "M": {
    "netTwoStepDist": 1.25,
    "netThreeStepDist": 2.3,
    "rearChasseDist": 1.4,
    "sideChasseDist": 1.3,
    "lungeLead": 0.5,
    "plantedReach": 0.834,
    "fhSideStep": 0.412,
    "bhSideCross": 0.38,
    "overlap": 0.238,
    "splitHalfWidth": 0.216,
    "splitPelvisDrop": 0.126,
    "rearFootHopBelow": 0.75,
    "rearFootDragBelow": 1.05,
    "move": {
      "vmax": 3.875,
      "accel": 10.295,
      "decel": 15.028
    }
  },
  "W": {
    "netTwoStepDist": 1.25,
    "netThreeStepDist": 2.3,
    "rearChasseDist": 1.4,
    "sideChasseDist": 1.3,
    "lungeLead": 0.5,
    "plantedReach": 0.86,
    "fhSideStep": 0.42,
    "bhSideCross": 0.38,
    "overlap": 0.18,
    "splitHalfWidth": 0.226,
    "splitPelvisDrop": 0.171,
    "rearFootHopBelow": 0.75,
    "rearFootDragBelow": 1.05,
    "move": {
      "vmax": 3.8,
      "accel": 10,
      "decel": 15
    }
  }
};

export const M6_FOOTWORK_META = {
  "sourceCsv": "docs/timing/footwork-kinematics-data.csv",
  "minConf": 0.6,
  "rows": {
    "total": 9,
    "used": 9,
    "synthetic": 0,
    "lowConf": 0,
    "noGender": 0,
    "M": 6,
    "W": 3
  },
  "stature": {
    "M": 1.8,
    "W": 1.66
  },
  "M": {
    "netTwoStepDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.25,
      "measured": null,
      "calibrated": 1.25,
      "clamp": [
        0.9,
        1.8
      ],
      "detail": "rows 0, no separable step counts"
    },
    "netThreeStepDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 2.3,
      "measured": null,
      "calibrated": 2.3,
      "clamp": [
        1.8,
        3
      ],
      "detail": "rows 0, no separable step counts"
    },
    "rearChasseDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.4,
      "measured": null,
      "calibrated": 1.4,
      "clamp": [
        1,
        2
      ],
      "detail": "rows 0, no separable step counts"
    },
    "sideChasseDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.3,
      "measured": null,
      "calibrated": 1.3,
      "clamp": [
        0.9,
        1.9
      ],
      "detail": "rows 1, no separable step counts"
    },
    "lungeLead": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.5,
      "measured": null,
      "calibrated": 0.5,
      "clamp": [
        0.4,
        0.62
      ],
      "detail": "FH_NET + BH_NET"
    },
    "plantedReach": {
      "n": 1,
      "minSamples": 8,
      "weight": 0.111,
      "baseline": 0.86,
      "measured": 0.63,
      "calibrated": 0.834,
      "clamp": [
        0.74,
        0.92
      ],
      "detail": "all zones"
    },
    "fhSideStep": {
      "n": 1,
      "minSamples": 8,
      "weight": 0.111,
      "baseline": 0.42,
      "measured": 0.346,
      "calibrated": 0.412,
      "clamp": [
        0.3,
        0.55
      ],
      "detail": "FH_SIDE"
    },
    "bhSideCross": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.38,
      "measured": null,
      "calibrated": 0.38,
      "clamp": [
        0.26,
        0.5
      ],
      "detail": "BH_SIDE, |x|"
    },
    "overlap": {
      "n": 1,
      "minSamples": 8,
      "weight": 0.111,
      "baseline": 0.18,
      "measured": 0.7,
      "calibrated": 0.238,
      "clamp": [
        0.05,
        0.35
      ],
      "detail": "approach + recovery"
    },
    "splitHalfWidth": {
      "n": 5,
      "minSamples": 8,
      "weight": 0.385,
      "baseline": 0.25,
      "measured": 0.161,
      "calibrated": 0.216,
      "clamp": [
        0.18,
        0.32
      ],
      "detail": "stature 1.8 m"
    },
    "splitPelvisDrop": {
      "n": 4,
      "minSamples": 15,
      "weight": 0.211,
      "baseline": 0.16,
      "measured": 0,
      "calibrated": 0.126,
      "clamp": [
        0.08,
        0.24
      ],
      "detail": "stature 1.8 m"
    },
    "rearFootHopBelow": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.75,
      "measured": null,
      "calibrated": 0.75,
      "clamp": [
        0.5,
        1
      ],
      "detail": "rows 0, both classes needed"
    },
    "rearFootDragBelow": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.05,
      "measured": null,
      "calibrated": 1.05,
      "clamp": [
        0.75,
        1.4
      ],
      "detail": "rows 0, both classes needed"
    },
    "move.vmax": {
      "n": 1,
      "minSamples": 10,
      "weight": 0.091,
      "baseline": 3.8,
      "measured": 4.626,
      "calibrated": 3.875,
      "clamp": [
        3,
        4.6
      ],
      "detail": "p90 of segment peaks"
    },
    "move.accel": {
      "n": 1,
      "minSamples": 10,
      "weight": 0.091,
      "baseline": 10,
      "measured": 13.24,
      "calibrated": 10.295,
      "clamp": [
        6,
        14
      ],
      "detail": "p90 of segment peaks"
    },
    "move.decel": {
      "n": 1,
      "minSamples": 10,
      "weight": 0.091,
      "baseline": 15,
      "measured": 15.31,
      "calibrated": 15.028,
      "clamp": [
        9,
        20
      ],
      "detail": "p90 of segment peaks"
    }
  },
  "W": {
    "netTwoStepDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.25,
      "measured": null,
      "calibrated": 1.25,
      "clamp": [
        0.9,
        1.8
      ],
      "detail": "rows 0, no separable step counts"
    },
    "netThreeStepDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 2.3,
      "measured": null,
      "calibrated": 2.3,
      "clamp": [
        1.8,
        3
      ],
      "detail": "rows 0, no separable step counts"
    },
    "rearChasseDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.4,
      "measured": null,
      "calibrated": 1.4,
      "clamp": [
        1,
        2
      ],
      "detail": "rows 0, no separable step counts"
    },
    "sideChasseDist": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.3,
      "measured": null,
      "calibrated": 1.3,
      "clamp": [
        0.9,
        1.9
      ],
      "detail": "rows 0, no separable step counts"
    },
    "lungeLead": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.5,
      "measured": null,
      "calibrated": 0.5,
      "clamp": [
        0.4,
        0.62
      ],
      "detail": "FH_NET + BH_NET"
    },
    "plantedReach": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.86,
      "measured": null,
      "calibrated": 0.86,
      "clamp": [
        0.74,
        0.92
      ],
      "detail": "all zones"
    },
    "fhSideStep": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.42,
      "measured": null,
      "calibrated": 0.42,
      "clamp": [
        0.3,
        0.55
      ],
      "detail": "FH_SIDE"
    },
    "bhSideCross": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.38,
      "measured": null,
      "calibrated": 0.38,
      "clamp": [
        0.26,
        0.5
      ],
      "detail": "BH_SIDE, |x|"
    },
    "overlap": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.18,
      "measured": null,
      "calibrated": 0.18,
      "clamp": [
        0.05,
        0.35
      ],
      "detail": "approach + recovery"
    },
    "splitHalfWidth": {
      "n": 3,
      "minSamples": 8,
      "weight": 0.273,
      "baseline": 0.25,
      "measured": 0.161,
      "calibrated": 0.226,
      "clamp": [
        0.18,
        0.32
      ],
      "detail": "stature 1.66 m"
    },
    "splitPelvisDrop": {
      "n": 1,
      "minSamples": 15,
      "weight": 0.063,
      "baseline": 0.16,
      "measured": 0.33,
      "calibrated": 0.171,
      "clamp": [
        0.08,
        0.24
      ],
      "detail": "stature 1.66 m"
    },
    "rearFootHopBelow": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 0.75,
      "measured": null,
      "calibrated": 0.75,
      "clamp": [
        0.5,
        1
      ],
      "detail": "rows 0, both classes needed"
    },
    "rearFootDragBelow": {
      "n": 0,
      "minSamples": 8,
      "weight": 0,
      "baseline": 1.05,
      "measured": null,
      "calibrated": 1.05,
      "clamp": [
        0.75,
        1.4
      ],
      "detail": "rows 0, both classes needed"
    },
    "move.vmax": {
      "n": 0,
      "minSamples": 10,
      "weight": 0,
      "baseline": 3.8,
      "measured": null,
      "calibrated": 3.8,
      "clamp": [
        3,
        4.6
      ],
      "detail": "p90 of segment peaks"
    },
    "move.accel": {
      "n": 0,
      "minSamples": 10,
      "weight": 0,
      "baseline": 10,
      "measured": null,
      "calibrated": 10,
      "clamp": [
        6,
        14
      ],
      "detail": "p90 of segment peaks"
    },
    "move.decel": {
      "n": 0,
      "minSamples": 10,
      "weight": 0,
      "baseline": 15,
      "measured": null,
      "calibrated": 15,
      "clamp": [
        9,
        20
      ],
      "detail": "p90 of segment peaks"
    }
  }
} as const;

/**
 * Footwork parameters for a character: the calibrated set for the gender when M6 is on, else the defaults.
 * The game palette uses 'F' for women (mapped to 'W'); unknown -> 'M'.
 */
export function footworkParams(gender?: 'M' | 'F' | 'W'): FootworkParams {
  if (!motionOn('m6')) return M6_FOOTWORK_DEFAULTS;
  return gender === 'F' || gender === 'W' ? M6_FOOTWORK_PARAMS_BY_GENDER.W : M6_FOOTWORK_PARAMS_BY_GENDER.M;
}
