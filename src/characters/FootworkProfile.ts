/**
 * Pure pelvis-profile math for footwork patterns (motion-model-plan M3). No three.js import so it can
 * be unit-checked in Node (tools/motion/check-footwork.mjs).
 *
 * Model (per step, inferred from ordinary gait mechanics, see plan section 3.2):
 *  - The pelvis rides along a ground polyline through the pattern's pelvis waypoints.
 *  - Its speed is built per support phase: just after each foot strike the stance leg brakes
 *    (speed dips), then the push-off re-accelerates it until the next strike, so the speed shows a
 *    visible per-step pulse (target about +-10-20 %).
 *  - The start uses a minimum-jerk ramp on the acceleration (acceleration rises from 0), the stop
 *    ramps the braking back to 0 (load / settle), and every sample stays inside the movement
 *    limits (vmax, accel, decel). When the pattern has no time slack the pulse amplitude shrinks
 *    first, then the start ramp, and only as a last resort the limits are scaled (reported).
 */

export interface P2 {
  x: number;
  z: number;
}

export interface ProfileLimits {
  vmax: number;
  accel: number;
  decel: number;
}

/** Cubic Bezier lead-in (p0 = start, p3 = first point of `path`), evaluated exactly (no corners) */
export interface CubicLeadIn {
  p0: P2;
  p1: P2;
  p2: P2;
  p3: P2;
}

export interface PelvisProfileInput {
  /** Pelvis ground polyline (first point = start position, or = leadIn.p3 when a lead-in is given) */
  path: P2[];
  /** Optional smooth curved start (leaving along the current velocity / the loaded foot's push) */
  leadIn?: CubicLeadIn;
  /** Duration of the profile (s) */
  total: number;
  /** Foot-strike (step landing) times on the profile clock */
  strikes: number[];
  limits: ProfileLimits;
  /** Initial speed along the path (re-planning while moving) */
  v0?: number;
  /** Speed at the end of the profile (0 = arrive stopped) */
  vEnd?: number;
  /** Target per-step speed dip as a fraction of the cruise speed (default 0.2) */
  amp?: number;
  /** Seconds for the acceleration to ramp from 0 to the limit (minimum-jerk, default 0.12) */
  startRamp?: number;
  /** Seconds over which braking fades out at the end (default 0.08) */
  endRamp?: number;
  /** Fraction of each strike-to-strike interval spent braking (speed minimum), default 0.3 */
  brakeFrac?: number;
  /** Pelvis held still for this long before the first push (lunge absorption), default 0 */
  hold?: number;
}

export interface PelvisProfile {
  dt: number;
  n: number;
  /** Arc length along the path at each sample (n + 1 samples) */
  s: number[];
  /** Speed at each sample */
  v: number[];
  path: P2[];
  cum: number[];
  /** Lead-in curve and its arc-length table (curve parameter at evenly spaced arc lengths) */
  leadIn?: CubicLeadIn;
  leadLen: number;
  leadS: number[];
  leadT: number[];
  length: number;
  total: number;
  ampUsed: number;
  rampUsed: number;
  /** 1 when the profile fits the limits; > 1 when the limits had to be scaled to fit the time */
  limitScale: number;
  cruise: number;
}

/** Minimum-jerk position shape 10u^3 - 15u^4 + 6u^5 (0..1, zero velocity & acceleration at both ends) */
export function minJerk(u: number): number {
  const x = u <= 0 ? 0 : u >= 1 ? 1 : u;
  return x * x * x * (10 + x * (-15 + 6 * x));
}

function cubicAt(c: CubicLeadIn, t: number, out: P2): P2 {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const d = 3 * u * t * t;
  const e = t * t * t;
  out.x = a * c.p0.x + b * c.p1.x + d * c.p2.x + e * c.p3.x;
  out.z = a * c.p0.z + b * c.p1.z + d * c.p2.z + e * c.p3.z;
  return out;
}

/** Quadratic Bezier sampled into a polyline (n segments) */
export function bezierPolyline(p0: P2, c: P2, p1: P2, n = 8): P2[] {
  const out: P2[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = (1 - t) * (1 - t);
    const b = 2 * (1 - t) * t;
    const d = t * t;
    out.push({ x: a * p0.x + b * c.x + d * p1.x, z: a * p0.z + b * c.z + d * p1.z });
  }
  return out;
}

function dedupe(path: P2[]): P2[] {
  const out: P2[] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const q = out[out.length - 1];
    if (Math.hypot(path[i].x - q.x, path[i].z - q.z) > 1e-6) out.push(path[i]);
  }
  return out;
}

/** 0 at a strike, 1 at the braking minimum (brakeFrac into the interval), back to 0 at the next strike */
function dipAt(t: number, strikes: number[], total: number, bf: number): number {
  let k = -1;
  for (let i = 0; i < strikes.length; i++) if (strikes[i] <= t) k = i;
  if (k < 0) return 0; // initial push-off: no strike yet
  const s0 = strikes[k];
  const s1 = k + 1 < strikes.length ? strikes[k + 1] : total;
  const span = s1 - s0;
  if (span < 0.06) return 0;
  const phi = (t - s0) / span;
  if (phi < bf) return 0.5 * (1 - Math.cos((Math.PI * phi) / bf));
  return 0.5 * (1 + Math.cos((Math.PI * (phi - bf)) / (1 - bf)));
}

/** True during the braking part (first brakeFrac) of a strike-to-strike interval */
function inBrakeWindow(t: number, strikes: number[], total: number, bf: number): boolean {
  let k = -1;
  for (let i = 0; i < strikes.length; i++) if (strikes[i] <= t) k = i;
  if (k < 0) return false;
  const s0 = strikes[k];
  const s1 = k + 1 < strikes.length ? strikes[k + 1] : total;
  return t - s0 < bf * (s1 - s0);
}

interface Attempt {
  v: number[];
  dist: number;
}

function runPasses(
  vdes: number[],
  n: number,
  dt: number,
  total: number,
  lim: ProfileLimits,
  scale: number,
  v0: number,
  vEnd: number,
  ramp: number,
  endRamp: number,
  hold: number,
  dips: number[],
  brake: boolean[],
  capMod: number,
  kap: ((s: number) => number) | null
): Attempt {
  const v = new Array<number>(n + 1);
  const sF = new Array<number>(n + 1);
  const vmax = lim.vmax * scale;
  const accel = lim.accel * scale;
  const decel = lim.decel * scale;
  // on the curved lead-in the sideways (centripetal) part shares the acceleration budget
  const latOf = (i: number, vi: number) => (kap ? vi * vi * kap(sF[i]) : 0);
  const vCurve = (sv: number) => {
    const k = kap ? kap(sv) : 0;
    return k > 1e-6 ? Math.sqrt((0.85 * decel) / k) : Infinity;
  };
  sF[0] = 0;
  v[0] = Math.min(v0, vmax);
  for (let i = 0; i < n; i++) {
    const t = i * dt;
    if (t < hold - 1e-9) {
      v[i + 1] = 0;
      sF[i + 1] = sF[i];
      continue;
    }
    // minimum-jerk ramp on the acceleration from the start (or from the end of the hold)
    const r = ramp > 1e-4 ? minJerk((t + dt * 0.5 - hold) / ramp) : 1;
    // push-off happens after the braking part of each support phase: weaker drive right after a strike
    let aCap = accel * r * (brake[i] ? 1 - capMod : 1);
    const lat = latOf(i, v[i]);
    // (3 % margin on the curve: the arc-length table is piecewise linear)
    if (lat > 0) aCap = Math.sqrt(Math.max(0, 0.94 * aCap * aCap - lat * lat));
    v[i + 1] = Math.min(vdes[i + 1], v[i] + aCap * dt, vmax);
    sF[i + 1] = sF[i] + 0.5 * (v[i] + v[i + 1]) * dt;
    if (kap) {
      const dLat = Math.sqrt(Math.max(0.04 * decel * decel, 0.94 * decel * decel - lat * lat));
      v[i + 1] = Math.min(v[i + 1], Math.max(v[i] - dLat * dt, vCurve(sF[i + 1])));
    }
  }
  v[n] = Math.min(v[n], vEnd);
  for (let i = n - 1; i >= 0; i--) {
    const tLeft = total - (i + 0.5) * dt;
    const r = endRamp > 1e-4 ? minJerk(tLeft / endRamp) : 1;
    // keep a small floor so a stop is always reachable
    // braking is concentrated at the foot strikes (heel plant / loading), lighter in the swing
    let dCap = decel * Math.max(0.04, r) * (brake[i] || dips[i] > 0.5 ? 1 : 1 - capMod);
    const lat = latOf(i, v[i]);
    if (lat > 0) dCap = Math.sqrt(Math.max(0.04 * dCap * dCap, 0.94 * dCap * dCap - lat * lat));
    v[i] = Math.min(v[i], v[i + 1] + dCap * dt);
  }
  let dist = 0;
  for (let i = 0; i < n; i++) dist += 0.5 * (v[i] + v[i + 1]) * dt;
  return { v, dist };
}

/**
 * Build the per-step pelvis speed profile along `path` so the pelvis covers the path exactly in
 * `total` seconds, starting at v0 and ending at vEnd.
 */
export function buildPelvisProfile(inp: PelvisProfileInput): PelvisProfile {
  const path = dedupe(inp.path);
  const cum = [0];
  for (let i = 1; i < path.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z));
  }
  const leadS: number[] = [0];
  const leadT: number[] = [0];
  let leadLen = 0;
  if (inp.leadIn) {
    const q: P2 = { x: 0, z: 0 };
    let prev: P2 = { ...inp.leadIn.p0 };
    const m = 480;
    for (let i = 1; i <= m; i++) {
      cubicAt(inp.leadIn, i / m, q);
      leadLen += Math.hypot(q.x - prev.x, q.z - prev.z);
      leadS.push(leadLen);
      leadT.push(i / m);
      prev = { ...q };
    }
  }
  const L = leadLen + cum[cum.length - 1];
  // curvature along the lead-in (|B' x B''| / |B'|^3), tabulated at the arc-length nodes
  let kap: ((s: number) => number) | null = null;
  if (inp.leadIn && leadLen > 1e-4) {
    const c = inp.leadIn;
    const kv = leadT.map((t) => {
      const u = 1 - t;
      const d1x = 3 * u * u * (c.p1.x - c.p0.x) + 6 * u * t * (c.p2.x - c.p1.x) + 3 * t * t * (c.p3.x - c.p2.x);
      const d1z = 3 * u * u * (c.p1.z - c.p0.z) + 6 * u * t * (c.p2.z - c.p1.z) + 3 * t * t * (c.p3.z - c.p2.z);
      const d2x = 6 * u * (c.p2.x - 2 * c.p1.x + c.p0.x) + 6 * t * (c.p3.x - 2 * c.p2.x + c.p1.x);
      const d2z = 6 * u * (c.p2.z - 2 * c.p1.z + c.p0.z) + 6 * t * (c.p3.z - 2 * c.p2.z + c.p1.z);
      const sp = Math.hypot(d1x, d1z);
      return sp > 1e-6 ? Math.abs(d1x * d2z - d1z * d2x) / (sp * sp * sp) : 0;
    });
    kap = (sv: number) => {
      if (sv >= leadLen || sv < 0) return 0;
      const f = (sv / leadLen) * (leadS.length - 1);
      // leadS is close to uniform; search locally
      let i = Math.min(leadS.length - 2, Math.max(0, Math.floor(f)));
      while (i > 0 && leadS[i] > sv) i--;
      while (i < leadS.length - 2 && leadS[i + 1] < sv) i++;
      return Math.max(kv[i], kv[i + 1]);
    };
  }
  const total = Math.max(0.05, inp.total);
  const n = Math.max(16, Math.ceil(total * 240));
  const dt = total / n;
  const v0 = Math.max(0, inp.v0 ?? 0);
  const vEnd = Math.max(0, inp.vEnd ?? 0);
  const bf = inp.brakeFrac ?? 0.3;
  const hold = Math.min(Math.max(0, inp.hold ?? 0), total * 0.6);
  const endRamp = inp.endRamp ?? 0.08;
  const strikes = inp.strikes.filter((s) => s > hold + 0.03 && s < total - 0.05).sort((a, b) => a - b);
  const dips = new Array<number>(n + 1);
  const brake = new Array<boolean>(n + 1);
  for (let i = 0; i <= n; i++) {
    dips[i] = dipAt(i * dt, strikes, total, bf);
    brake[i] = inBrakeWindow(i * dt, strikes, total, bf);
  }

  const ampTry = [inp.amp ?? 0.2];
  for (let k = 0; k < 4; k++) ampTry.push(ampTry[ampTry.length - 1] * 0.65);
  ampTry.push(0);
  const ramp0 = inp.startRamp ?? 0.12;
  const rampTry: Array<[number, number]> = [
    [ramp0, endRamp],
    [Math.min(ramp0, 0.07), Math.min(endRamp, 0.05)],
    [Math.min(ramp0, 0.035), Math.min(endRamp, 0.03)],
    [Math.min(ramp0, 0.03), 0],
  ];

  const solve = (amp: number, ramp: number, eRamp: number, scale: number): (Attempt & { vc: number }) | null => {
    const capMod = Math.min(0.6, amp * 3.2);
    const vdesFor = (vc: number) => {
      const d = new Array<number>(n + 1);
      for (let i = 0; i <= n; i++) d[i] = vc * (1 - amp * dips[i]);
      return d;
    };
    const hi = inp.limits.vmax * scale;
    const top = runPasses(vdesFor(hi), n, dt, total, inp.limits, scale, v0, vEnd, ramp, eRamp, hold, dips, brake, capMod, kap);
    if (top.dist < L) return null;
    let lo = 0;
    let up = hi;
    let best = top;
    let bestVc = hi;
    for (let it = 0; it < 40; it++) {
      const mid = 0.5 * (lo + up);
      const a = runPasses(vdesFor(mid), n, dt, total, inp.limits, scale, v0, vEnd, ramp, eRamp, hold, dips, brake, capMod, kap);
      if (a.dist >= L) {
        up = mid;
        best = a;
        bestVc = mid;
      } else lo = mid;
    }
    return { ...best, vc: bestVc };
  };

  let result: (Attempt & { vc: number }) | null = null;
  let ampUsed = 0;
  let rampUsed = 0;
  let limitScale = 1;
  // Prefer a visible per-step pulse over a long start ramp (every ramp still starts at 0 accel)
  outer: for (const amp of ampTry) {
    for (const [ramp, eRamp] of rampTry) {
      const r = solve(amp, ramp, eRamp, 1);
      if (r) {
        result = r;
        ampUsed = amp;
        rampUsed = ramp;
        break outer;
      }
    }
  }
  if (!result) {
    // No time slack at all: keep the shape, scale the limits just enough (reported via limitScale)
    const [lastRamp, lastEnd] = rampTry[rampTry.length - 1];
    rampUsed = lastRamp;
    for (let sc = 1.02; sc < 3.01; sc += 0.02) {
      const r = solve(0, lastRamp, lastEnd, sc);
      if (r) {
        result = r;
        limitScale = sc;
        break;
      }
    }
  }
  if (!result) {
    // Degenerate input: constant speed
    const vc = L / total;
    result = { v: new Array<number>(n + 1).fill(vc), dist: L, vc };
    limitScale = Infinity;
  }

  // Integrate arc length, then rescale so the profile ends exactly on the path end
  const v = result.v;
  const s = new Array<number>(n + 1);
  s[0] = 0;
  for (let i = 0; i < n; i++) s[i + 1] = s[i] + 0.5 * (v[i] + v[i + 1]) * dt;
  const k = s[n] > 1e-9 ? L / s[n] : 0;
  for (let i = 0; i <= n; i++) {
    s[i] *= k;
    v[i] *= k;
  }
  return {
    dt,
    n,
    s,
    v,
    path,
    cum,
    leadIn: inp.leadIn,
    leadLen,
    leadS,
    leadT,
    length: L,
    total,
    ampUsed,
    rampUsed,
    limitScale,
    cruise: result.vc * k,
  };
}

/** Arc length on the profile clock (clamped to the profile) */
export function profileArcAt(p: PelvisProfile, clock: number): number {
  if (clock <= 0) return 0;
  if (clock >= p.total) return p.length;
  const f = clock / p.dt;
  const i = Math.min(p.n - 1, Math.floor(f));
  const u = f - i;
  return p.s[i] + (p.s[i + 1] - p.s[i]) * u;
}

/** Speed on the profile clock */
export function profileSpeedAt(p: PelvisProfile, clock: number): number {
  if (clock <= 0) return p.v[0];
  if (clock >= p.total) return p.v[p.n];
  const f = clock / p.dt;
  const i = Math.min(p.n - 1, Math.floor(f));
  const u = f - i;
  return p.v[i] + (p.v[i + 1] - p.v[i]) * u;
}

/** Point on the polyline at arc length `s` */
export function pathPointAt(p: PelvisProfile, sIn: number, out: P2): P2 {
  const { path, cum } = p;
  if (p.leadIn && sIn < p.leadLen) {
    if (sIn <= 0) {
      out.x = p.leadIn.p0.x;
      out.z = p.leadIn.p0.z;
      return out;
    }
    // invert the arc-length table, then evaluate the curve exactly
    let lo = 0;
    let hi = p.leadS.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (p.leadS[mid] <= sIn) lo = mid;
      else hi = mid;
    }
    const seg = p.leadS[hi] - p.leadS[lo];
    const t = p.leadT[lo] + (seg > 1e-9 ? (sIn - p.leadS[lo]) / seg : 0) * (p.leadT[hi] - p.leadT[lo]);
    return cubicAt(p.leadIn, t, out);
  }
  const s = sIn - p.leadLen;
  if (path.length === 1 || s <= 0) {
    out.x = path[0].x;
    out.z = path[0].z;
    return out;
  }
  for (let i = 1; i < path.length; i++) {
    if (s <= cum[i] || i === path.length - 1) {
      const seg = cum[i] - cum[i - 1];
      const u = seg > 1e-9 ? Math.min(1, Math.max(0, (s - cum[i - 1]) / seg)) : 1;
      out.x = path[i - 1].x + (path[i].x - path[i - 1].x) * u;
      out.z = path[i - 1].z + (path[i].z - path[i - 1].z) * u;
      return out;
    }
  }
  out.x = path[path.length - 1].x;
  out.z = path[path.length - 1].z;
  return out;
}

/** Pelvis ground position on the profile clock; returns true when the profile is finished */
export function samplePelvisProfile(p: PelvisProfile, clock: number, out: P2): boolean {
  pathPointAt(p, profileArcAt(p, clock), out);
  return clock >= p.total;
}

/**
 * Speed/acceleration summary of a profile, sampled on its own grid (used by the check script and
 * handy in the console).
 */
export function profileStats(p: PelvisProfile): {
  vPeak: number;
  vPeakT: number;
  aMax: number;
  aMaxT: number;
  dMax: number;
  dMaxT: number;
  startAccelMax: number;
} {
  let vPeak = 0;
  let vPeakT = 0;
  let aMax = 0;
  let aMaxT = 0;
  let dMax = 0;
  let dMaxT = 0;
  let startAccelMax = 0;
  for (let i = 0; i <= p.n; i++) {
    if (p.v[i] > vPeak) {
      vPeak = p.v[i];
      vPeakT = i * p.dt;
    }
    if (i < p.n) {
      const a = (p.v[i + 1] - p.v[i]) / p.dt;
      const t = (i + 0.5) * p.dt;
      if (a > aMax) {
        aMax = a;
        aMaxT = t;
      }
      if (-a > dMax) {
        dMax = -a;
        dMaxT = t;
      }
      if (t < 0.1) startAccelMax = Math.max(startAccelMax, a);
    }
  }
  return { vPeak, vPeakT, aMax, aMaxT, dMax, dMaxT, startAccelMax };
}
