/**
 * Auto-generated M6 video-timing calibration parameters (scripts/calibrate-timing.mjs, do not edit by hand).
 * Source: docs/timing/video-timing-data.csv (85 measured 1x rows / 97 total rows)
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run m6:apply      # or: npm run m6:calibrate
 *
 * Two parameter sets:
 *   M6_TIMING_PARAMS_R1  round 1 (M6): lab/game baselines, minSamples 5-10, no row weights (exact round-1 values)
 *   M6_TIMING_PARAMS_N3  round 2 (N3): match-video priors, lab values only as upper bounds, minSamples 5,
 *                        b4 = push-off -> next split-step landing, b5 = push-off -> first recovery step touchdown
 * M6_TIMING_PARAMS reads the N3 set when motionOn('n3') (default) and the R1 set otherwise (?motion=r1 / -n3).
 * Women: R1 uses every row (as main does); N3 uses men's rows only. The game scales the values for women
 * by stature (211/183).
 * Active when MotionFlags.m6 is enabled; ?motion=-m6 / legacy uses the hard-coded pre-M6 constants.
 */
import { motionOn } from './MotionConfig';

export interface M6StrokeTimingOverride {
  duration: number;
  contact: number;
  fwd: number;
}

export interface M6EventCalibrationSummary {
  n: number;
  weight: number;
  baselineMs: number;
  measuredMedianMs: number | null;
  measuredMeanMs: number | null;
  calibratedMs: number;
  labMaxMs?: number;
}

export interface M6TimingParams {
  /** Split-step animation duration (s): R1 = event a2 vs the animation length; N3 = loaded-foot landing (0.15 s) + a2 */
  splitStepDuration: number;
  /** Split-step loaded-foot landing -> first step lift-off (s), event a2 (N3 target; R1: animation end - landing) */
  splitLandToFirstStep: number;
  /** Net lunge heel-strike to push-off stance target (s), calibrated from event b3 */
  lungeStanceTarget: number;
  /** Net recovery (s). R1: push-off -> base (old b4). N3: push-off -> next split-step landing (b4), i.e. the
   *  recovery pattern is split-ready (second recovery step down) this long after the lead foot lifts */
  netRecoveryTarget: number;
  /** Net recovery: lead-foot push-off -> first recovery step touchdown (s), event b5 (R1: fixed 0.26 s) */
  netRecoveryFirstStep: number;
  /** Jump-smash landing knee/hip absorption buffer (s), calibrated from event c2 */
  jumpLandBuffer: number;
  /** Overhead / smash curve forward-swing time scale, calibrated from event d1 */
  overheadForwardScale: number;
  /** Drive / backhand / net curve forward-swing time scale, calibrated from event e1 */
  driveForwardScale: number;
  /** Contact-aligned stroke timing overrides (s) */
  strokeTiming: Partial<Record<string, M6StrokeTimingOverride>>;
}

export interface M6TimingMeta {
  sourceCsv: string;
  totalRows: number;
  measuredRows: number;
  scheme: string;
  events: Record<string, M6EventCalibrationSummary>;
}

export const M6_TIMING_META_R1: M6TimingMeta = {
  "sourceCsv": "docs/timing/video-timing-data.csv",
  "totalRows": 97,
  "measuredRows": 85,
  "scheme": "r1: lab/game baseline, minSamples 5-10",
  "events": {
    "splitStepDuration": {
      "n": 6,
      "weight": 0.545,
      "baselineMs": 200,
      "measuredMedianMs": 133,
      "measuredMeanMs": 128,
      "calibratedMs": 163
    },
    "lungeStanceTarget": {
      "n": 2,
      "weight": 0.167,
      "baselineMs": 640,
      "measuredMedianMs": 417,
      "measuredMeanMs": 417,
      "calibratedMs": 603
    },
    "netRecoveryTarget": {
      "n": 3,
      "weight": 0.375,
      "baselineMs": 880,
      "measuredMedianMs": 933,
      "measuredMeanMs": 733,
      "calibratedMs": 900
    },
    "jumpLandBuffer": {
      "n": 3,
      "weight": 0.375,
      "baselineMs": 130,
      "measuredMedianMs": 133,
      "measuredMeanMs": 133,
      "calibratedMs": 131
    },
    "overheadOnset": {
      "n": 9,
      "weight": 0.474,
      "baselineMs": 185,
      "measuredMedianMs": 233,
      "measuredMeanMs": 226,
      "calibratedMs": 208
    },
    "overheadFollowThrough": {
      "n": 2,
      "weight": 0.286,
      "baselineMs": 300,
      "measuredMedianMs": 117,
      "measuredMeanMs": 117,
      "calibratedMs": 248
    },
    "driveForward": {
      "n": 30,
      "weight": 0.857,
      "baselineMs": 120,
      "measuredMedianMs": 133,
      "measuredMeanMs": 144,
      "calibratedMs": 131
    }
  }
};

export const M6_TIMING_PARAMS_R1: M6TimingParams = {
  "splitStepDuration": 0.163,
  "splitLandToFirstStep": 0.013,
  "lungeStanceTarget": 0.603,
  "netRecoveryTarget": 0.9,
  "netRecoveryFirstStep": 0.26,
  "jumpLandBuffer": 0.131,
  "overheadForwardScale": 1.124,
  "driveForwardScale": 1.092,
  "strokeTiming": {
    "swing_overhead": {
      "duration": 0.708,
      "contact": 0.46,
      "fwd": 0.202
    },
    "swing_smash": {
      "duration": 0.708,
      "contact": 0.46,
      "fwd": 0.191
    },
    "jump_smash": {
      "duration": 0.96,
      "contact": 0.44,
      "fwd": 0.191
    },
    "swing_forehand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.131
    },
    "swing_backhand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.131
    },
    "swing_net_touch": {
      "duration": 0.62,
      "contact": 0.3,
      "fwd": 0.098
    },
    "swing_underhand_lunge": {
      "duration": 0.66,
      "contact": 0.3,
      "fwd": 0.131
    }
  }
};

export const M6_TIMING_META_N3: M6TimingMeta = {
  "sourceCsv": "docs/timing/video-timing-data.csv",
  "totalRows": 97,
  "measuredRows": 85,
  "scheme": "n3: match prior, lab cap, minSamples 5, row weights",
  "events": {
    "splitLandToFirstStep": {
      "n": 6,
      "weight": 0.545,
      "baselineMs": 140,
      "measuredMedianMs": 133,
      "measuredMeanMs": 128,
      "calibratedMs": 136,
      "labMaxMs": 250
    },
    "lungeStanceTarget": {
      "n": 2,
      "weight": 0.286,
      "baselineMs": 450,
      "measuredMedianMs": 417,
      "measuredMeanMs": 417,
      "calibratedMs": 441,
      "labMaxMs": 640
    },
    "netRecoveryTarget": {
      "n": 0.5,
      "weight": 0.091,
      "baselineMs": 350,
      "measuredMedianMs": 233,
      "measuredMeanMs": 233,
      "calibratedMs": 339,
      "labMaxMs": 880
    },
    "netRecoveryFirstStep": {
      "n": 0,
      "weight": 0,
      "baselineMs": 250,
      "measuredMedianMs": null,
      "measuredMeanMs": null,
      "calibratedMs": 250,
      "labMaxMs": 320
    },
    "jumpLandBuffer": {
      "n": 3,
      "weight": 0.375,
      "baselineMs": 130,
      "measuredMedianMs": 133,
      "measuredMeanMs": 133,
      "calibratedMs": 131
    },
    "overheadOnset": {
      "n": 6,
      "weight": 0.545,
      "baselineMs": 185,
      "measuredMedianMs": 250,
      "measuredMeanMs": 239,
      "calibratedMs": 220
    },
    "overheadFollowThrough": {
      "n": 1,
      "weight": 0.167,
      "baselineMs": 150,
      "measuredMedianMs": 133,
      "measuredMeanMs": 133,
      "calibratedMs": 147,
      "labMaxMs": 300
    },
    "driveForward": {
      "n": 14,
      "weight": 0.737,
      "baselineMs": 120,
      "measuredMedianMs": 133,
      "measuredMeanMs": 148,
      "calibratedMs": 130
    }
  }
};

export const M6_TIMING_PARAMS_N3: M6TimingParams = {
  "splitStepDuration": 0.286,
  "splitLandToFirstStep": 0.136,
  "lungeStanceTarget": 0.441,
  "netRecoveryTarget": 0.339,
  "netRecoveryFirstStep": 0.25,
  "jumpLandBuffer": 0.131,
  "overheadForwardScale": 1.189,
  "driveForwardScale": 1.083,
  "strokeTiming": {
    "swing_overhead": {
      "duration": 0.64,
      "contact": 0.46,
      "fwd": 0.214
    },
    "swing_smash": {
      "duration": 0.64,
      "contact": 0.46,
      "fwd": 0.202
    },
    "jump_smash": {
      "duration": 0.96,
      "contact": 0.44,
      "fwd": 0.202
    },
    "swing_forehand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.13
    },
    "swing_backhand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.13
    },
    "swing_net_touch": {
      "duration": 0.62,
      "contact": 0.3,
      "fwd": 0.097
    },
    "swing_underhand_lunge": {
      "duration": 0.66,
      "contact": 0.3,
      "fwd": 0.13
    }
  }
};

function activeSet(): M6TimingParams {
  return motionOn('n3') ? M6_TIMING_PARAMS_N3 : M6_TIMING_PARAMS_R1;
}

/** Active parameter set (N3 when motionOn('n3'), else R1); read it every time, flags can change at runtime */
export const M6_TIMING_PARAMS: M6TimingParams = {
  get splitStepDuration() {
    return activeSet().splitStepDuration;
  },
  get splitLandToFirstStep() {
    return activeSet().splitLandToFirstStep;
  },
  get lungeStanceTarget() {
    return activeSet().lungeStanceTarget;
  },
  get netRecoveryTarget() {
    return activeSet().netRecoveryTarget;
  },
  get netRecoveryFirstStep() {
    return activeSet().netRecoveryFirstStep;
  },
  get jumpLandBuffer() {
    return activeSet().jumpLandBuffer;
  },
  get overheadForwardScale() {
    return activeSet().overheadForwardScale;
  },
  get driveForwardScale() {
    return activeSet().driveForwardScale;
  },
  get strokeTiming() {
    return activeSet().strokeTiming;
  },
};

export function getM6TimingMeta(): M6TimingMeta {
  return motionOn('n3') ? M6_TIMING_META_N3 : M6_TIMING_META_R1;
}

if (typeof window !== 'undefined') {
  (window as unknown as { __islandM6Timing: unknown }).__islandM6Timing = {
    get params() {
      return activeSet();
    },
    get meta() {
      return getM6TimingMeta();
    },
    r1: M6_TIMING_PARAMS_R1,
    n3: M6_TIMING_PARAMS_N3,
  };
}
