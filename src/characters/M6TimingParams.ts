/**
 * Auto-generated M6 video-timing calibration parameters.
 * Source: docs/timing/video-timing-data.csv (26 measured 1x rows / 38 total rows)
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run m6:calibrate
 *   # or: npm run m6:apply
 *
 * Active when MotionFlags.m6 is enabled (?motion=new, default).
 * Disable with ?motion=-m6 or ?motion=legacy for exact baseline A/B comparison.
 */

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
}

export interface M6TimingParams {
  /** Split-step animation duration (s), calibrated from event a2 */
  splitStepDuration: number;
  /** Net lunge heel-strike to push-off stance target (s), calibrated from event b3 */
  lungeStanceTarget: number;
  /** Net lunge push-off to midcourt recovery target (s), calibrated from event b4 */
  netRecoveryTarget: number;
  /** Jump-smash landing knee/hip absorption buffer (s), calibrated from event c2 */
  jumpLandBuffer: number;
  /** Overhead / smash curve forward-swing time scale, calibrated from event d1 */
  overheadForwardScale: number;
  /** Drive / backhand / net curve forward-swing time scale, calibrated from event e1 */
  driveForwardScale: number;
  /** Contact-aligned stroke timing overrides (s) */
  strokeTiming: Partial<Record<string, M6StrokeTimingOverride>>;
}

export const M6_TIMING_META: {
  sourceCsv: string;
  totalRows: number;
  measuredRows: number;
  events: Record<string, M6EventCalibrationSummary>;
} = {
  "sourceCsv": "docs/timing/video-timing-data.csv",
  "totalRows": 38,
  "measuredRows": 26,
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

export const M6_TIMING_PARAMS: M6TimingParams = {
  "splitStepDuration": 0.17,
  "lungeStanceTarget": 0.603,
  "netRecoveryTarget": 0.772,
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

if (typeof window !== 'undefined') {
  (window as unknown as { __islandM6Timing: unknown }).__islandM6Timing = {
    params: M6_TIMING_PARAMS,
    meta: M6_TIMING_META,
  };
}
