import * as THREE from 'three';
import { MoveLimits, timeToCover } from '../engine/MovementModel';

/**
 * Footwork pattern planner: turns "get from here to the hitting stance by contact time" into a
 * textbook step sequence, and the pelvis then rides on those steps (feet lead the body) instead of
 * the feet chasing a body that glides on its own.
 *
 * Patterns (coaching references; first phase covers the main corners):
 *   FH/BH net  : split -> (small step / cross step) -> racket-foot lunge landing on the contact beat
 *   FH rear    : split -> racket-foot pivot back (turn side-on) -> chasse (left closes, right goes back)
 *   BH rear    : split -> racket-foot pivot back-left (round-the-head side) -> chasse
 *   FH/BH side : split -> one wide side step (racket foot), or pivot + cross step on the backhand side
 */
export type FootStepKind = 'small' | 'cross' | 'lunge' | 'pivot' | 'chasse' | 'side';
export type FootworkZone = 'FH_NET' | 'BH_NET' | 'FH_REAR' | 'BH_REAR' | 'FH_SIDE' | 'BH_SIDE';

export interface PlannedFootStep {
  foot: 'L' | 'R';
  kind: FootStepKind;
  target: THREE.Vector3; // world-space foot landing
  start: number; // seconds on the pattern clock
  duration: number;
  lift: number;
  bodyFrom: THREE.Vector3; // pelvis ground position when this step starts
  bodyTo: THREE.Vector3; // pelvis ground position when this step lands
}

export interface FootworkPattern {
  zone: FootworkZone;
  steps: PlannedFootStep[];
  goal: THREE.Vector3;
  totalTime: number;
}

const tmp = new THREE.Vector3();

/**
 * Build a pattern. `fwd` / `right` are the player's court frame (toward the net / racket side).
 * Returns null for tiny adjustments (< 0.55 m) or when no pattern fits the time available.
 */
export function planFootwork(p: {
  pos: THREE.Vector3;
  goal: THREE.Vector3;
  fwd: THREE.Vector3;
  right: THREE.Vector3;
  timeAvail: number;
  limits: MoveLimits;
  isFrontCourtContact: boolean;
  /** Seconds before contact the last step should land (0 for a lunge, ~0.15 s for an overhead coil) */
  landBeforeContact: number;
}): FootworkPattern | null {
  const d = tmp.subVectors(p.goal, p.pos).setY(0);
  const D = d.length();
  if (D < 0.55) return null;
  const df = d.dot(p.fwd);
  const dr = d.dot(p.right);

  let zone: FootworkZone;
  if (df > 0.5 && p.isFrontCourtContact) zone = dr >= -0.15 ? 'FH_NET' : 'BH_NET';
  else if (df < -0.5) zone = dr >= -0.15 ? 'FH_REAR' : 'BH_REAR';
  else zone = dr >= 0 ? 'FH_SIDE' : 'BH_SIDE';

  // Time budget: what the movement model needs vs what the contact allows
  const need = timeToCover(D, p.limits);
  const budget = p.timeAvail - p.landBeforeContact;
  // The pattern must respect the same speed/acceleration limits as free running
  if (budget < 0.16 || budget < need * 0.97) return null;
  const total = THREE.MathUtils.clamp(Math.max(need * 1.05, budget * 0.85), 0.18, budget);

  const at = (frac: number, f = 0, r = 0) =>
    new THREE.Vector3()
      .copy(p.pos)
      .addScaledVector(d, frac)
      .addScaledVector(p.fwd, f)
      .addScaledVector(p.right, r)
      .setY(0);

  // Each entry: foot, kind, landing (world), pelvis waypoint after landing, lift, relative length
  type Spec = { foot: 'L' | 'R'; kind: FootStepKind; land: THREE.Vector3; body: THREE.Vector3; lift: number; w: number };
  const specs: Spec[] = [];
  const goal = p.goal.clone().setY(0);

  switch (zone) {
    case 'FH_NET':
    case 'BH_NET': {
      const side = zone === 'FH_NET' ? 1 : -1;
      if (D > 2.3) {
        specs.push({ foot: 'R', kind: 'small', land: at(0.28, 0, 0.12), body: at(0.25), lift: 0.08, w: 0.8 });
        specs.push({ foot: 'L', kind: 'cross', land: at(0.58, 0, -0.14), body: at(0.55), lift: 0.11, w: 1.0 });
      } else if (D > 1.25) {
        specs.push({ foot: 'L', kind: 'small', land: at(0.42, 0, -0.16), body: at(0.4), lift: 0.09, w: 0.9 });
      }
      // Racket-foot lunge: lead foot lands well ahead of the pelvis, heel first, on the contact beat
      specs.push({
        foot: 'R',
        kind: 'lunge',
        land: goal.clone().addScaledVector(p.fwd, 0.62).addScaledVector(p.right, 0.14 * side),
        body: goal,
        lift: 0.12,
        w: 1.4,
      });
      break;
    }
    case 'FH_REAR':
    case 'BH_REAR': {
      const side = zone === 'FH_REAR' ? 1 : -1;
      // Pivot: racket foot steps back & out while the hips turn side-on
      specs.push({ foot: 'R', kind: 'pivot', land: at(0.32, -0.05, 0.22 * side), body: at(0.3), lift: 0.08, w: 1.0 });
      if (D > 1.4) {
        // Chasse: left foot closes behind the right without crossing, right foot goes back again
        specs.push({ foot: 'L', kind: 'chasse', land: at(0.6, 0.22, -0.12 * side), body: at(0.62), lift: 0.06, w: 0.75 });
      }
      // Final racket-foot step behind the body: rear foot loaded for the overhead coil / scissor kick
      specs.push({
        foot: 'R',
        kind: 'chasse',
        land: goal.clone().addScaledVector(p.fwd, -0.3).addScaledVector(p.right, 0.22),
        body: goal,
        lift: 0.07,
        w: 1.0,
      });
      if (D > 1.4) {
        specs.push({
          foot: 'L',
          kind: 'small',
          land: goal.clone().addScaledVector(p.fwd, 0.28).addScaledVector(p.right, -0.22),
          body: goal,
          lift: 0.05,
          w: 0.5,
        });
      }
      break;
    }
    case 'FH_SIDE': {
      if (D > 1.3) {
        specs.push({ foot: 'L', kind: 'chasse', land: at(0.45, 0, -0.28), body: at(0.45), lift: 0.06, w: 0.8 });
      }
      specs.push({ foot: 'R', kind: 'side', land: goal.clone().addScaledVector(p.right, 0.42), body: goal, lift: 0.08, w: 1.2 });
      break;
    }
    case 'BH_SIDE': {
      // Pivot on the left foot, then the racket foot crosses over toward the backhand side
      specs.push({ foot: 'L', kind: 'pivot', land: at(0.35, -0.08, -0.2), body: at(0.3), lift: 0.06, w: 0.8 });
      specs.push({ foot: 'R', kind: 'cross', land: goal.clone().addScaledVector(p.right, -0.38), body: goal, lift: 0.1, w: 1.2 });
      break;
    }
  }

  // Distribute the time over the steps by weight; consecutive steps overlap slightly (the next foot
  // leaves as the previous one is landing) which is what makes a chasse / run read as continuous.
  const wSum = specs.reduce((a, s) => a + s.w, 0);
  const overlap = 0.18;
  const effective = total / (1 - overlap * ((specs.length - 1) / Math.max(1, specs.length)));
  const steps: PlannedFootStep[] = [];
  let clock = 0;
  let bodyFrom = p.pos.clone().setY(0);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const dur = Math.max(0.1, (effective * s.w) / wSum);
    steps.push({
      foot: s.foot,
      kind: s.kind,
      target: s.land,
      start: clock,
      duration: dur,
      lift: s.lift,
      bodyFrom,
      bodyTo: s.body.clone(),
    });
    bodyFrom = s.body.clone();
    clock += dur * (1 - overlap);
  }
  const last = steps[steps.length - 1];
  return { zone, steps, goal, totalTime: last.start + last.duration };
}

/**
 * Pelvis ground position on the pattern clock. The body passes through each step's pelvis waypoint
 * as that step lands, along one eased push-off -> brake profile over the whole pattern (so speed and
 * acceleration stay inside the movement model while the feet arrive first).
 */
export function samplePatternBody(pattern: FootworkPattern, clock: number, out: THREE.Vector3): boolean {
  const pts: THREE.Vector3[] = [pattern.steps[0].bodyFrom];
  for (const s of pattern.steps) {
    if (!s.bodyTo.equals(pts[pts.length - 1])) pts.push(s.bodyTo);
  }
  const lens: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = pts[i].distanceTo(pts[i - 1]);
    lens.push(l);
    total += l;
  }
  const u = THREE.MathUtils.clamp(clock / pattern.totalTime, 0, 1);
  // eased arc-length parameter (zero speed at start and end)
  let target = total * (u * u * (3 - 2 * u));
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i] || i === lens.length - 1) {
      out.lerpVectors(pts[i], pts[i + 1], lens[i] > 1e-6 ? Math.min(1, target / lens[i]) : 1);
      return clock >= pattern.totalTime;
    }
    target -= lens[i];
  }
  out.copy(pts[pts.length - 1]);
  return clock >= pattern.totalTime;
}
