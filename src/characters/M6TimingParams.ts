/**
 * Auto-generated M6 video-timing calibration parameters.
 * Source: docs/timing/video-timing-data.csv (85 measured 1x rows / 97 total rows)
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
  "totalRows": 97,
  "measuredRows": 85,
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

export const M6_TIMING_PARAMS: M6TimingParams = {
  "splitStepDuration": 0.163,
  "lungeStanceTarget": 0.603,
  "netRecoveryTarget": 0.9,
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

if (typeof window !== 'undefined') {
  (window as unknown as { __islandM6Timing: unknown }).__islandM6Timing = {
    params: M6_TIMING_PARAMS,
    meta: M6_TIMING_META,
  };
}
