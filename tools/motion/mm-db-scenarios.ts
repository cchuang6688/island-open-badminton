/**
 * Demo motion-matching database generator (M8), bundled and run in Node by build-mm-db.mjs.
 *
 * Drives the game's own ProceduralCharacter (three.js runs fine headless: no renderer is created)
 * through the same movement code the AI uses in BadmintonGame:
 *   - M3 approach patterns to the six corners + centre front / rear (planFootwork), at two time
 *     budgets and both movement profiles,
 *   - M3 recovery patterns back to base (planRecovery: net / rear / side),
 *   - free running toward goals that change mid-run (approachSpeed + stepVelocity), incl. slow jogs,
 * and records, at `fps`, every frame the character is in the 'run' state:
 *   pelvis ground position + facing, foot-lock sole positions, and the lower-body channels of the
 *   run TARGET pose (computeTargetPose output, before the pose low-pass and foot-lock IK).
 *
 * The result is procedural motion, not capture. It exists so the matcher has data until real
 * footwork capture (docs/MOCAP_RECORDING.md, tools/mocap/convert.mjs --kind footwork) is bundled.
 */
import * as THREE from 'three';
import { ProceduralCharacter } from '../../src/characters/ProceduralCharacter';
import { CHARACTER_PRESETS } from '../../src/characters/RosterPresets';
import { planFootwork, planRecovery } from '../../src/characters/FootworkPlanner';
import { approachSpeed, MoveLimits, MOVE_PROFILE, stepVelocity, timeToCover } from '../../src/engine/MovementModel';
import { MMChannel, MMSourceClip, MM_CHANNELS } from '../../src/characters/MotionMatching';

export interface GenOptions {
  seed?: number;
  simHz?: number;
  fps?: number;
  minClipSeconds?: number;
}

function mulberry32(a: number): () => number {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rec = {
  px: number[];
  pz: number[];
  yaw: number[];
  lfx: number[];
  lfz: number[];
  rfx: number[];
  rfz: number[];
  ch: Record<MMChannel, number[]>;
  tags: Set<string>;
};

export function generateDemoClips(opts: GenOptions = {}): { clips: MMSourceClip[]; log: string[] } {
  const simHz = opts.simHz ?? 240;
  const fps = opts.fps ?? 30;
  const minFrames = Math.ceil((opts.minClipSeconds ?? 0.5) * fps);
  const rnd = mulberry32(opts.seed ?? 20261230);
  const dt = 1 / simHz;
  const every = Math.round(simHz / fps);
  const log: string[] = [];

  const palette = Object.values(CHARACTER_PRESETS).find((p) => p.gender === 'M') ?? Object.values(CHARACTER_PRESETS)[0];
  const c = new ProceduralCharacter('mm-demo', 'near', 0, palette);
  const anyC = c as unknown as Record<string, any>;
  const hs: number = anyC.heightScale;
  // capture the run TARGET pose (what the matcher's output replaces at runtime)
  let lastTarget: Record<string, number> | null = null;
  const origTarget = anyC.computeTargetPose.bind(c);
  anyC.computeTargetPose = (d: number, sp: number) => {
    const p = origTarget(d, sp);
    lastTarget = { ...p };
    return p;
  };

  const BASE = new THREE.Vector3(0, 0, 3.72);
  const fwd = new THREE.Vector3(0, 0, -1);
  const right = new THREE.Vector3(1, 0, 0);
  const clips: MMSourceClip[] = [];
  let rec: Rec | null = null;
  let tick = 0;
  let curTags: string[] = [];

  const newRec = (): Rec => ({
    px: [],
    pz: [],
    yaw: [],
    lfx: [],
    lfz: [],
    rfx: [],
    rfz: [],
    ch: Object.fromEntries(MM_CHANNELS.map((k) => [k, [] as number[]])) as unknown as Record<MMChannel, number[]>,
    tags: new Set(),
  });
  const flush = () => {
    if (rec && rec.px.length >= minFrames) {
      const ch = {} as Record<MMChannel, number[]>;
      for (const k of MM_CHANNELS) ch[k] = rec.ch[k];
      clips.push({
        name: `demo_${String(clips.length).padStart(3, '0')}_${[...rec.tags].join('+') || 'run'}`,
        fps,
        px: rec.px,
        pz: rec.pz,
        yaw: rec.yaw,
        lfx: rec.lfx,
        lfz: rec.lfz,
        rfx: rec.rfx,
        rfz: rec.rfz,
        channels: ch,
        heightScale: hs,
        source: 'procedural-demo',
        tags: [...rec.tags],
      });
    }
    rec = null;
  };

  const stepChar = () => {
    c.update(dt, true);
    tick++;
    if (tick % every !== 0) return;
    if (c.animState !== 'run' || !lastTarget) {
      flush();
      return;
    }
    rec ??= newRec();
    for (const t of curTags) rec.tags.add(t);
    rec.px.push(c.pos.x);
    rec.pz.push(c.pos.z);
    rec.yaw.push(c.facingYaw);
    const lf = c.getFootWorld(true);
    const rf = c.getFootWorld(false);
    rec.lfx.push(lf.x);
    rec.lfz.push(lf.z);
    rec.rfx.push(rf.x);
    rec.rfz.push(rf.z);
    const tp = lastTarget as Record<string, number>;
    for (const k of MM_CHANNELS) rec.ch[k].push(k === 'bodyY' ? tp[k] / hs : tp[k]);
  };

  /** free running toward goal (AI else-branch of BadmintonGame) for up to `maxT` s */
  const freeRun = (goal: THREE.Vector3, lim: MoveLimits, maxT: number, stopWhenArrived = true) => {
    const n = Math.round(maxT * simHz);
    for (let i = 0; i < n; i++) {
      const dx = goal.x - c.pos.x;
      const dz = goal.z - c.pos.z;
      const dist = Math.hypot(dx, dz);
      const sp = dist > 0.08 ? approachSpeed(dist, lim) : 0;
      stepVelocity(c.vel, dist > 0.08 ? (dx / dist) * sp : 0, dist > 0.08 ? (dz / dist) * sp : 0, lim, dt);
      c.pos.x += c.vel.x * dt;
      c.pos.z += c.vel.z * dt;
      stepChar();
      if (stopWhenArrived && dist < 0.1 && Math.hypot(c.vel.x, c.vel.z) < 0.05) return;
    }
  };

  /** run the started pattern to its end (BadmintonGame pattern branch) */
  const runPattern = () => {
    for (let i = 0; i < simHz * 4; i++) {
      const body = c.advanceFootPattern(dt);
      if (!body) return;
      const nvx = (body.x - c.pos.x) / dt;
      const nvz = (body.z - c.pos.z) / dt;
      c.vel.x += (nvx - c.vel.x) * Math.min(1, dt * 30);
      c.vel.z += (nvz - c.vel.z) * Math.min(1, dt * 30);
      c.pos.x = body.x;
      c.pos.z = body.z;
      stepChar();
    }
  };

  const hold = (t: number) => freeRun(c.pos.clone(), MOVE_PROFILE.arcade, t, false);

  const goals: { tag: string; g: THREE.Vector3; front: boolean; rec: 'net' | 'rear' | 'side' }[] = [
    { tag: 'FH_NET', g: new THREE.Vector3(1.7, 0, 1.25), front: true, rec: 'net' },
    { tag: 'BH_NET', g: new THREE.Vector3(-1.7, 0, 1.25), front: true, rec: 'net' },
    { tag: 'C_NET', g: new THREE.Vector3(0.25, 0, 1.35), front: true, rec: 'net' },
    { tag: 'FH_REAR', g: new THREE.Vector3(1.9, 0, 5.75), front: false, rec: 'rear' },
    { tag: 'BH_REAR', g: new THREE.Vector3(-1.9, 0, 5.75), front: false, rec: 'rear' },
    { tag: 'C_REAR', g: new THREE.Vector3(0.1, 0, 5.9), front: false, rec: 'rear' },
    { tag: 'FH_SIDE', g: new THREE.Vector3(2.3, 0, 3.6), front: false, rec: 'side' },
    { tag: 'BH_SIDE', g: new THREE.Vector3(-2.3, 0, 3.6), front: false, rec: 'side' },
  ];
  const profiles: { tag: string; lim: MoveLimits }[] = [
    { tag: 'arcade', lim: MOVE_PROFILE.arcade },
    { tag: 'sim', lim: MOVE_PROFILE.sim },
  ];
  let patterns = 0;
  let recoveries = 0;

  for (const prof of profiles) {
    for (const goal of goals) {
      for (const slack of [1.05, 1.45]) {
        c.resetPose(BASE.x + (rnd() - 0.5) * 0.3, BASE.z + (rnd() - 0.5) * 0.3);
        curTags = [];
        hold(0.25);
        const lim = prof.lim;
        const g = goal.g.clone().add(new THREE.Vector3((rnd() - 0.5) * 0.3, 0, (rnd() - 0.5) * 0.3));
        const D = g.distanceTo(c.pos);
        const landBefore = goal.front ? 0.06 : goal.rec === 'rear' ? 0.14 : 0;
        // time budget like the AI's contact time: what the movement model needs x slack
        const need = timeToCover(D, lim);
        curTags = [goal.tag, 'go'];
        const pat = planFootwork({
          pos: c.pos,
          goal: g,
          fwd,
          right,
          timeAvail: need * slack + landBefore,
          limits: lim,
          isFrontCourtContact: goal.front,
          landBeforeContact: landBefore,
          vel: c.vel,
          pushFoot: null,
          feet: { L: c.getFootWorld(true), R: c.getFootWorld(false) },
        });
        if (pat) {
          c.startFootPattern(pat, patterns++);
          runPattern();
        }
        freeRun(g, lim, 0.6);
        hold(0.1 + rnd() * 0.25);
        curTags = [goal.tag, 'return'];
        const rp = planRecovery({
          kind: goal.rec,
          pos: c.pos,
          goal: BASE,
          fwd,
          right,
          vel: c.vel,
          limits: lim,
          timeAvail: 1.0 + rnd() * 0.6,
          stanceSoFar: 0.3,
          leftFoot: c.getFootWorld(true),
          rightFoot: c.getFootWorld(false),
        });
        if (rp) {
          c.startFootPattern(rp, 1000 + recoveries++);
          runPattern();
        }
        freeRun(BASE, lim, 1.6);
        hold(0.15);
        flush();
      }
    }
  }
  log.push(`patterns ${patterns}, recoveries ${recoveries}`);

  // free running with goals that change mid-run (turns, cuts, slow jogs)
  for (let ep = 0; ep < 10; ep++) {
    c.resetPose((rnd() - 0.5) * 2, 2.2 + rnd() * 3);
    hold(0.2);
    const slow = ep % 3 === 2;
    const lim: MoveLimits = slow ? { vmax: 1.6, accel: 6, decel: 8 } : ep % 2 ? MOVE_PROFILE.sim : MOVE_PROFILE.arcade;
    curTags = [slow ? 'jog' : 'free'];
    for (let k = 0; k < 4; k++) {
      const g = new THREE.Vector3((rnd() - 0.5) * 4.6, 0, 1.2 + rnd() * 4.8);
      freeRun(g, lim, 0.35 + rnd() * 1.1, false);
    }
    freeRun(c.pos.clone(), lim, 0.8); // brake to a stop
    flush();
  }
  flush();
  log.push(`clips ${clips.length}, frames ${clips.reduce((a, x) => a + x.px.length, 0)} @ ${fps} fps`);
  return { clips, log };
}
