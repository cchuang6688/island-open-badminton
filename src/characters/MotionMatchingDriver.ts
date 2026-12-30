/**
 * Per-character motion-matching driver (motion-model-plan M8): builds the matcher query from the
 * character's state and movement intent, runs the matcher and writes the lower-body channels into
 * the 'run' target pose. Only used while `motionOn('m8')` (`?mm=1`); ProceduralCharacter calls it
 * from one clearly marked hook at the end of computeTargetPose().
 *
 * Desired trajectory (+0.2 / +0.4 / +0.6 s):
 *   - a running M3 footwork pattern: sampled exactly from the pattern clock (samplePatternBody);
 *   - otherwise the movement goal (AI: decision.moveTargetX/Z) or desired velocity (human input)
 *     integrated with the same movement model the game uses (approachSpeed + stepVelocity);
 *   - otherwise the current velocity held.
 * Future facing follows the game's run facing rule (ProceduralCharacter.update(), copied here) with
 * the same 13/s turn rate.
 *
 * `?mmdebug`: window.__island.mm.stats() (query rate, average / max search cost, switches per second)
 * and a console line every 10 s of matched motion.
 */
import * as THREE from 'three';
import { approachSpeed, MoveLimits, MOVE_PROFILE, stepVelocity } from '../engine/MovementModel';
import { FootworkPattern, samplePatternBody } from './FootworkPlanner';
import {
  getMotionMatchingStats,
  MMMatcherOptions,
  MotionMatcher,
  MM_BODY_Y,
  MM_CHANNELS,
  MM_NF,
  MM_TRAJ_TIMES,
  resetMotionMatchingStats,
  toLocal,
} from './MotionMatching';
import { getMotionDatabase, listPackedMotionDbs } from './MotionMatchingDb';

export interface MMIntent {
  mode: 'none' | 'goal' | 'velocity';
  x: number;
  z: number;
  limits: MoveLimits | null;
  /** seconds since the game last set it (stale intents are ignored) */
  age: number;
}

export function createMMIntent(): MMIntent {
  return { mode: 'none', x: 0, z: 0, limits: null, age: Infinity };
}

/** Everything the driver reads from the character each frame (filled in place by the hook) */
export interface MMContext {
  dt: number;
  posX: number;
  posZ: number;
  velX: number;
  velZ: number;
  facingYaw: number;
  /** court facing (near team: PI) */
  baseYaw: number;
  heightScale: number;
  pattern: FootworkPattern | null;
  patternClock: number;
  lFootX: number;
  lFootZ: number;
  rFootX: number;
  rFootZ: number;
  intent: MMIntent;
}

const PRED_DT = 1 / 60;
const PRED_STEPS = Math.round(MM_TRAJ_TIMES[MM_TRAJ_TIMES.length - 1] / PRED_DT);
const SAMPLE_AT = MM_TRAJ_TIMES.map((t) => Math.round(t / PRED_DT));

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

/** Copy of the 'run' branch of the facing rule in ProceduralCharacter.update() */
export function runFacingTarget(baseYaw: number, vx: number, vz: number): number {
  if (Math.hypot(vx, vz) <= 0.45) return baseYaw;
  const netFwd = vx * Math.sin(baseYaw) + vz * Math.cos(baseYaw);
  const netLeft = vx * Math.cos(baseYaw) - vz * Math.sin(baseYaw);
  if (netFwd > 0.35) return baseYaw + THREE.MathUtils.clamp(Math.atan2(netLeft, netFwd) * 0.85, -0.92, 0.92);
  if (netFwd < -0.35) return baseYaw + (netLeft > 0.65 ? 0.92 : -1.02);
  return baseYaw + THREE.MathUtils.clamp(Math.sign(netLeft) * 0.74, -0.74, 0.74);
}

/** `?mmopt=switchRel:0.3,minSwitchInterval:0.25` overrides matcher options (tuning) */
function urlMatcherOptions(): Partial<MMMatcherOptions> {
  const out: Record<string, number | string> = {};
  try {
    if (typeof window === 'undefined') return out;
    const v = new URLSearchParams(window.location.search).get('mmopt');
    for (const part of (v ?? '').split(',')) {
      const [k, val] = part.split(':');
      if (!k || val === undefined) continue;
      out[k.trim()] = Number.isFinite(Number(val)) ? Number(val) : val.trim();
    }
  } catch {
    // ignore
  }
  return out as Partial<MMMatcherOptions>;
}

/**
 * Smoothness of the lower-body target pose while matching vs the procedural run pose it replaces
 * (mean |second difference| per channel per frame, rad or m): the jitter check for ?mmdebug.
 */
const rough = { n: 0, mm: 0, proc: 0, diff: 0, diffY: 0 };

let debugAttached = false;
let debugLogAt = 10;
const debugOn = (() => {
  try {
    return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('mmdebug');
  } catch {
    return false;
  }
})();

function mmReport() {
  const db = getMotionDatabase();
  const s = getMotionMatchingStats();
  return {
    database: db
      ? {
          frames: db.n,
          fps: db.fps,
          seconds: db.n / db.fps,
          clips: db.clips.length,
          sources: [...new Set(db.clips.map((c) => c.source))],
          bundled: listPackedMotionDbs(),
        }
      : null,
    activeSeconds: s.activeTime,
    searches: s.searches,
    forcedSearches: s.forcedSearches,
    searchesPerSec: s.searchesPerSec,
    avgSearchMs: s.avgSearchMs,
    maxSearchMs: s.maxSearchMs,
    slowSearches: s.slowSearches,
    avgFramesEvaluated: s.avgFramesEvaluated,
    switches: s.switches,
    endSwitches: s.endSwitches,
    trajSwitches: s.trajSwitches,
    switchesPerSec: s.switchesPerSec,
    avgPlayingCost: s.avgPlayingCost,
    avgPlayingCostByGroup: s.avgPlayingCostByGroup,
    avgChosenCost: s.avgChosenCost,
    activations: s.activations,
    roughness: rough.n
      ? {
          frames: rough.n,
          matched: rough.mm / rough.n,
          procedural: rough.proc / rough.n,
          ratio: rough.mm / Math.max(1e-9, rough.proc),
          /** mean |matched - procedural| over the joint-angle channels (rad) and for bodyY (m) */
          meanAbsDiffRad: rough.diff / rough.n,
          meanAbsDiffBodyY: rough.diffY / rough.n,
        }
      : null,
  };
}

/** window.__island.mm (attached lazily: main.ts may replace window.__island at startup) */
function attachDebug(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __island?: Record<string, unknown> };
  const island = (w.__island ??= {});
  if (island.mm && debugAttached) return;
  island.mm = {
    stats: mmReport,
    reset: () => {
      resetMotionMatchingStats();
      rough.n = rough.mm = rough.proc = rough.diff = rough.diffY = 0;
    },
  };
  debugAttached = true;
}

export class MotionMatchingDriver {
  readonly ctx: MMContext = {
    dt: 0,
    posX: 0,
    posZ: 0,
    velX: 0,
    velZ: 0,
    facingYaw: 0,
    baseYaw: 0,
    heightScale: 1,
    pattern: null,
    patternClock: 0,
    lFootX: 0,
    lFootZ: 0,
    rFootX: 0,
    rFootZ: 0,
    intent: createMMIntent(),
  };
  private matcher: MotionMatcher | null = null;
  private noData = false;
  private raw = new Float32Array(MM_NF);
  private prevFeet = [0, 0, 0, 0];
  private havePrevFeet = false;
  private pv = { x: 0, z: 0 };
  private tmpV = new THREE.Vector3();
  private tmp2 = [0, 0];
  private readonly opts: Partial<MMMatcherOptions>;
  // last two frames of matched / procedural lower-body pose (roughness metric)
  private histMM = [new Float32Array(MM_CHANNELS.length), new Float32Array(MM_CHANNELS.length)];
  private histProc = [new Float32Array(MM_CHANNELS.length), new Float32Array(MM_CHANNELS.length)];
  private histN = 0;

  constructor(opts: Partial<MMMatcherOptions> = {}) {
    this.opts = { ...urlMatcherOptions(), ...opts };
  }

  /** Not running: the next run phase starts with a fresh search (no blend) */
  deactivate(): void {
    this.matcher?.deactivate();
    this.havePrevFeet = false;
    this.histN = 0;
  }

  /** Fill the raw query (character frame at the current pelvis / facing) */
  private buildQuery(c: MMContext): void {
    const raw = this.raw;
    const pat = c.pattern;
    const v = this.pv;
    v.x = c.velX;
    v.z = c.velZ;
    let px = c.posX;
    let pz = c.posZ;
    let face = c.facingYaw;
    const it = c.intent;
    const intentLive = it.age < 0.25 && it.mode !== 'none';
    const lim = it.limits ?? MOVE_PROFILE.arcade;
    let k = 0;
    let lastX = px;
    let lastZ = pz;
    for (let s = 1; s <= PRED_STEPS; s++) {
      if (pat) {
        samplePatternBody(pat, c.patternClock + s * PRED_DT, this.tmpV);
        v.x = (this.tmpV.x - lastX) / PRED_DT;
        v.z = (this.tmpV.z - lastZ) / PRED_DT;
        px = this.tmpV.x;
        pz = this.tmpV.z;
      } else {
        if (intentLive) {
          let dx = it.x;
          let dz = it.z;
          if (it.mode === 'goal') {
            const gx = it.x - px;
            const gz = it.z - pz;
            const d = Math.hypot(gx, gz);
            const sp = d > 0.08 ? approachSpeed(d, lim) : 0;
            dx = d > 0.08 ? (gx / d) * sp : 0;
            dz = d > 0.08 ? (gz / d) * sp : 0;
          }
          stepVelocity(v, dx, dz, lim, PRED_DT);
        }
        px += v.x * PRED_DT;
        pz += v.z * PRED_DT;
      }
      lastX = px;
      lastZ = pz;
      face += wrap(runFacingTarget(c.baseYaw, v.x, v.z) - face) * Math.min(1, PRED_DT * 13);
      if (s === SAMPLE_AT[k]) {
        toLocal(px - c.posX, pz - c.posZ, c.facingYaw, raw, 2 * k);
        raw[6 + 2 * k] = Math.sin(face - c.facingYaw);
        raw[6 + 2 * k + 1] = Math.cos(face - c.facingYaw);
        k++;
      }
    }
    // live feet (after foot-lock IK, so the matched leg pose agrees with where the feet really are)
    const hs = c.heightScale;
    toLocal((c.lFootX - c.posX) / hs, (c.lFootZ - c.posZ) / hs, c.facingYaw, raw, 12);
    toLocal((c.rFootX - c.posX) / hs, (c.rFootZ - c.posZ) / hs, c.facingYaw, raw, 14);
    const pf = this.prevFeet;
    const dt = Math.max(1e-4, c.dt);
    if (this.havePrevFeet) {
      toLocal((c.lFootX - pf[0]) / dt, (c.lFootZ - pf[1]) / dt, c.facingYaw, raw, 16);
      toLocal((c.rFootX - pf[2]) / dt, (c.rFootZ - pf[3]) / dt, c.facingYaw, raw, 18);
    } else {
      raw[16] = raw[17] = raw[18] = raw[19] = 0;
    }
    pf[0] = c.lFootX;
    pf[1] = c.lFootZ;
    pf[2] = c.rFootX;
    pf[3] = c.rFootZ;
    this.havePrevFeet = true;
    toLocal(c.velX, c.velZ, c.facingYaw, this.tmp2, 0);
    raw[20] = this.tmp2[0];
    raw[21] = this.tmp2[1];
  }

  /**
   * Run state: overwrite the lower-body channels of `pose` with the matched pose (bodyY scaled by
   * heightScale). Returns false (pose untouched) when there is no database.
   */
  applyRun(pose: Record<string, number>): boolean {
    const c = this.ctx;
    c.intent.age += c.dt;
    if (this.noData) return false;
    if (!this.matcher) {
      const db = getMotionDatabase();
      if (!db || db.n === 0) {
        this.noData = true;
        return false;
      }
      this.matcher = new MotionMatcher(db, this.opts);
      attachDebug();
    }
    this.buildQuery(c);
    const out = this.matcher.update(c.dt, this.raw);
    const [m1, m2] = this.histMM;
    const [p1, p2] = this.histProc;
    let rm = 0;
    let rp = 0;
    let df = 0;
    let dy = 0;
    for (let k = 0; k < MM_CHANNELS.length; k++) {
      const ch = MM_CHANNELS[k];
      const proc = pose[ch];
      const mm = k === MM_BODY_Y ? out[k] * c.heightScale : out[k];
      if (k === MM_BODY_Y) dy = Math.abs(mm - proc);
      else df += Math.abs(mm - proc);
      if (this.histN >= 2) {
        rm += Math.abs(mm - 2 * m1[k] + m2[k]);
        rp += Math.abs(proc - 2 * p1[k] + p2[k]);
      }
      m2[k] = m1[k];
      m1[k] = mm;
      p2[k] = p1[k];
      p1[k] = proc;
      pose[ch] = mm;
    }
    if (this.histN >= 2) {
      rough.n++;
      rough.mm += rm / MM_CHANNELS.length;
      rough.proc += rp / MM_CHANNELS.length;
      rough.diff += df / (MM_CHANNELS.length - 1);
      rough.diffY += dy;
    }
    this.histN++;
    if (debugOn) {
      attachDebug();
      const s = getMotionMatchingStats();
      if (s.activeTime >= debugLogAt) {
        debugLogAt = s.activeTime + 10;
        const r = mmReport();
        console.info(
          `[mm] ${r.activeSeconds.toFixed(0)} s matched: ${r.searchesPerSec.toFixed(1)} searches/s, ` +
            `avg ${(r.avgSearchMs * 1000).toFixed(0)} us (max ${(r.maxSearchMs * 1000).toFixed(0)} us, ` +
            `${r.avgFramesEvaluated.toFixed(0)} frames), ${r.switchesPerSec.toFixed(2)} switches/s, db ${r.database?.frames ?? 0} frames`
        );
      }
    }
    return true;
  }

  /** Clip being played (debug) */
  get clipName(): string | null {
    return this.matcher?.clip?.name ?? null;
  }
}
