/**
 * Auto-generated M6 video-timing calibration parameters (scripts/calibrate-timing.mjs, do not edit by hand).
 * Source: docs/timing/video-timing-data.csv (26 measured 1x rows / 38 total rows)
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run m6:apply      # or: npm run m6:calibrate
 *
 * Two parameter sets:
 *   M6_TIMING_PARAMS_R1  round 1 (M6): lab/game baselines, minSamples 5-10, no row weights (exact round-1 values)
 *   M6_TIMING_PARAMS_N3  round 2 (N3): match-video priors, lab values only as upper bounds, minSamples 5,
 *                        b4 = push-off -> next split-step landing, b5 = push-off -> first recovery step touchdown
 * M6_TIMING_PARAMS reads the N3 set when motionOn('n3') (default) and the R1 set otherwise (?motion=r1 / -n3).
 * Women: the CSV has no measured women's rows yet (V027-V038 empty), so both sets are male values; the game
 * scales them for women by stature (211/183).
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
  "totalRows": 38,
  "measuredRows": 26,
  "scheme": "r1: lab/game baseline, minSamples 5-10",
  "events": {
    "splitStepDuration": {
      "n": 4,
      "weight": 0.444,
      "baselineMs": 200,
      "measuredMedianMs": 133,
      "measuredMeanMs": 125,
      "calibratedMs": 170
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
      "n": 1,
      "weight": 0.167,
      "baselineMs": 880,
      "measuredMedianMs": 233,
      "measuredMeanMs": 233,
      "calibratedMs": 772
    },
    "jumpLandBuffer": {
      "n": 2,
      "weight": 0.286,
      "baselineMs": 130,
      "measuredMedianMs": 167,
      "measuredMeanMs": 167,
      "calibratedMs": 140
    },
    "overheadOnset": {
      "n": 2,
      "weight": 0.167,
      "baselineMs": 185,
      "measuredMedianMs": 200,
      "measuredMeanMs": 200,
      "calibratedMs": 188
    },
    "overheadFollowThrough": {
      "n": 1,
      "weight": 0.167,
      "baselineMs": 300,
      "measuredMedianMs": 133,
      "measuredMeanMs": 133,
      "calibratedMs": 272
    },
    "driveForward": {
      "n": 2,
      "weight": 0.286,
      "baselineMs": 120,
      "measuredMedianMs": 84,
      "measuredMeanMs": 84,
      "calibratedMs": 110
    }
  }
};

export const M6_TIMING_PARAMS_R1: M6TimingParams = {
  "splitStepDuration": 0.17,
  "splitLandToFirstStep": 0.02,
  "lungeStanceTarget": 0.603,
  "netRecoveryTarget": 0.772,
  "netRecoveryFirstStep": 0.26,
  "jumpLandBuffer": 0.14,
  "overheadForwardScale": 1.016,
  "driveForwardScale": 0.917,
  "strokeTiming": {
    "swing_overhead": {
      "duration": 0.732,
      "contact": 0.46,
      "fwd": 0.183
    },
    "swing_smash": {
      "duration": 0.732,
      "contact": 0.46,
      "fwd": 0.173
    },
    "jump_smash": {
      "duration": 0.96,
      "contact": 0.44,
      "fwd": 0.173
    },
    "swing_forehand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.11
    },
    "swing_backhand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.11
    },
    "swing_net_touch": {
      "duration": 0.62,
      "contact": 0.3,
      "fwd": 0.083
    },
    "swing_underhand_lunge": {
      "duration": 0.66,
      "contact": 0.3,
      "fwd": 0.11
    }
  }
};

export const M6_TIMING_META_N3: M6TimingMeta = {
  "sourceCsv": "docs/timing/video-timing-data.csv",
  "totalRows": 38,
  "measuredRows": 26,
  "scheme": "n3: match prior, lab cap, minSamples 5, row weights",
  "events": {
    "splitLandToFirstStep": {
      "n": 4,
      "weight": 0.444,
      "baselineMs": 140,
      "measuredMedianMs": 133,
      "measuredMeanMs": 125,
      "calibratedMs": 137,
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
      "n": 2,
      "weight": 0.286,
      "baselineMs": 130,
      "measuredMedianMs": 167,
      "measuredMeanMs": 167,
      "calibratedMs": 140
    },
    "overheadOnset": {
      "n": 2,
      "weight": 0.286,
      "baselineMs": 185,
      "measuredMedianMs": 200,
      "measuredMeanMs": 200,
      "calibratedMs": 189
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
      "n": 2,
      "weight": 0.286,
      "baselineMs": 120,
      "measuredMedianMs": 84,
      "measuredMeanMs": 84,
      "calibratedMs": 110
    }
  }
};

export const M6_TIMING_PARAMS_N3: M6TimingParams = {
  "splitStepDuration": 0.287,
  "splitLandToFirstStep": 0.137,
  "lungeStanceTarget": 0.441,
  "netRecoveryTarget": 0.339,
  "netRecoveryFirstStep": 0.25,
  "jumpLandBuffer": 0.14,
  "overheadForwardScale": 1.022,
  "driveForwardScale": 0.917,
  "strokeTiming": {
    "swing_overhead": {
      "duration": 0.64,
      "contact": 0.46,
      "fwd": 0.184
    },
    "swing_smash": {
      "duration": 0.64,
      "contact": 0.46,
      "fwd": 0.174
    },
    "jump_smash": {
      "duration": 0.96,
      "contact": 0.44,
      "fwd": 0.174
    },
    "swing_forehand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.11
    },
    "swing_backhand": {
      "duration": 0.54,
      "contact": 0.25,
      "fwd": 0.11
    },
    "swing_net_touch": {
      "duration": 0.62,
      "contact": 0.3,
      "fwd": 0.083
    },
    "swing_underhand_lunge": {
      "duration": 0.66,
      "contact": 0.3,
      "fwd": 0.11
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
