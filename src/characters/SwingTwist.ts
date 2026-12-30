/**
 * Swing-twist quaternion helpers (motion-model-plan M4). Pure math, no three.js import, so the
 * numeric self-test (tools/motion/check-swing-twist.mjs) can run it without node_modules.
 *
 * All functions take plain {x, y, z, w} objects, so THREE.Quaternion / THREE.Vector3 instances can
 * be passed directly (three's Quaternion exposes x/y/z/w accessors). Outputs are written in place and
 * every function is alias-safe (an output may be the same object as an input).
 *
 * Convention: q = swing * twist, where `twist` is a rotation about the bone axis `a` expressed in the
 * bone's own (child) frame and `swing` is a rotation whose axis is perpendicular to `a`. The same
 * twist also satisfies q = twist * swing' with swing' = twist^-1 * q (swing' = twist^-1 swing twist,
 * also perpendicular to `a`), so the twist angle does not depend on which side it is factored out.
 */

export interface QuatLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

function write(out: QuatLike, x: number, y: number, z: number, w: number): QuatLike {
  out.x = x;
  out.y = y;
  out.z = z;
  out.w = w;
  return out;
}

/** out = a * b (Hamilton product; b is applied first, like THREE.Quaternion.multiplyQuaternions) */
export function quatMul(out: QuatLike, a: QuatLike, b: QuatLike): QuatLike {
  const ax = a.x, ay = a.y, az = a.z, aw = a.w;
  const bx = b.x, by = b.y, bz = b.z, bw = b.w;
  return write(
    out,
    ax * bw + aw * bx + ay * bz - az * by,
    ay * bw + aw * by + az * bx - ax * bz,
    az * bw + aw * bz + ax * by - ay * bx,
    aw * bw - ax * bx - ay * by - az * bz
  );
}

/** out = conjugate(q) (= inverse for unit quaternions) */
export function quatConj(out: QuatLike, q: QuatLike): QuatLike {
  return write(out, -q.x, -q.y, -q.z, q.w);
}

/** out = rotation of `angle` rad about the unit axis `a` */
export function quatAxisAngle(out: QuatLike, a: Vec3Like, angle: number): QuatLike {
  const s = Math.sin(angle * 0.5);
  return write(out, a.x * s, a.y * s, a.z * s, Math.cos(angle * 0.5));
}

/** Wrap an angle to (-pi, pi] */
export function wrapPi(a: number): number {
  const t = Math.PI * 2;
  let r = a - t * Math.floor((a + Math.PI) / t);
  if (r <= -Math.PI) r += t;
  return r;
}

/**
 * Signed twist angle (rad, in (-pi, pi]) of q about the unit axis `a`. Returns 0 where the twist is
 * undefined (q is a 180-degree swing that flips `a`).
 */
export function twistAngle(q: QuatLike, a: Vec3Like): number {
  const p = q.x * a.x + q.y * a.y + q.z * a.z;
  if (p * p + q.w * q.w < 1e-12) return 0;
  let ang = 2 * Math.atan2(p, q.w);
  if (ang > Math.PI) ang -= 2 * Math.PI;
  else if (ang <= -Math.PI) ang += 2 * Math.PI;
  return ang;
}

/**
 * Swing-twist decomposition about the unit axis `a`: q = swing * twist. Writes both parts (either may
 * be null) and returns the twist angle (rad, in (-pi, pi]). Degenerate case (180-degree swing): the
 * twist is identity and the swing is q.
 */
export function swingTwist(q: QuatLike, a: Vec3Like, swingOut: QuatLike | null, twistOut: QuatLike | null): number {
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const p = qx * a.x + qy * a.y + qz * a.z;
  let tx = a.x * p;
  let ty = a.y * p;
  let tz = a.z * p;
  let tw = qw;
  const n = Math.sqrt(tx * tx + ty * ty + tz * tz + tw * tw);
  if (n < 1e-9) {
    tx = 0;
    ty = 0;
    tz = 0;
    tw = 1;
  } else {
    tx /= n;
    ty /= n;
    tz /= n;
    tw /= n;
  }
  // Keep the twist in the w >= 0 hemisphere so its angle is the shortest one
  if (tw < 0) {
    tx = -tx;
    ty = -ty;
    tz = -tz;
    tw = -tw;
  }
  const angle = n < 1e-9 ? 0 : twistAngle({ x: tx, y: ty, z: tz, w: tw }, a);
  if (swingOut) {
    // swing = q * conj(twist)
    quatMul(swingOut, { x: qx, y: qy, z: qz, w: qw }, { x: -tx, y: -ty, z: -tz, w: tw });
  }
  if (twistOut) write(twistOut, tx, ty, tz, tw);
  return angle;
}

/**
 * Rotation vector (axis * angle) of a unit quaternion. Used to read a swing as two angles
 * (e.g. wrist flexion about X and deviation about Z when the twist axis is Y).
 */
export function quatToRotVec(q: QuatLike, out: Vec3Like): Vec3Like {
  let x = q.x, y = q.y, z = q.z, w = q.w;
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const s = Math.sqrt(x * x + y * y + z * z);
  if (s < 1e-9) {
    // small-angle limit: angle ~ 2 s, axis*angle ~ 2 * (x, y, z)
    out.x = 2 * x;
    out.y = 2 * y;
    out.z = 2 * z;
    return out;
  }
  const ang = 2 * Math.atan2(s, w);
  const k = ang / s;
  out.x = x * k;
  out.y = y * k;
  out.z = z * k;
  return out;
}

/** Unit quaternion from a rotation vector (axis * angle) */
export function quatFromRotVec(out: QuatLike, rx: number, ry: number, rz: number): QuatLike {
  const ang = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (ang < 1e-9) return write(out, rx * 0.5, ry * 0.5, rz * 0.5, 1);
  const s = Math.sin(ang * 0.5) / ang;
  return write(out, rx * s, ry * s, rz * s, Math.cos(ang * 0.5));
}

/** Shortest-arc rotation taking unit vector `from` onto unit vector `to` (like setFromUnitVectors) */
export function quatFromUnitVectors(out: QuatLike, from: Vec3Like, to: Vec3Like): QuatLike {
  let r = from.x * to.x + from.y * to.y + from.z * to.z + 1;
  let x: number, y: number, z: number;
  if (r < 1e-8) {
    r = 0;
    if (Math.abs(from.x) > Math.abs(from.z)) {
      x = -from.y;
      y = from.x;
      z = 0;
    } else {
      x = 0;
      y = -from.z;
      z = from.y;
    }
  } else {
    x = from.y * to.z - from.z * to.y;
    y = from.z * to.x - from.x * to.z;
    z = from.x * to.y - from.y * to.x;
  }
  const n = Math.sqrt(x * x + y * y + z * z + r * r) || 1;
  return write(out, x / n, y / n, z / n, r / n);
}

/** Rotate vector v by unit quaternion q (out may alias v) */
export function rotateVec(q: QuatLike, v: Vec3Like, out: Vec3Like): Vec3Like {
  const vx = v.x, vy = v.y, vz = v.z;
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out.x = vx + qw * tx + qy * tz - qz * ty;
  out.y = vy + qw * ty + qz * tx - qx * tz;
  out.z = vz + qw * tz + qx * ty - qy * tx;
  return out;
}

/**
 * Joint limit on a local rotation q, expressed as swing-twist about the bone axis `a` relative to a
 * reference orientation `ref` (q = ref * swing * twist). `ref` is chosen so that its bone direction
 * (ref * a) is the centre of the swing cone; this keeps the decomposition far from its singularity
 * (bone pointing opposite to the cone centre) for every pose inside the cone.
 *
 *   - swing: bone direction kept within `coneHalfAngle` of the cone centre
 *   - twist: clamped to [twistMin, twistMax] (rad; the window may extend past +-pi, e.g. -0.5 .. 3.8,
 *            as long as twistMax - twistMin < 2 pi; angles are compared modulo 2 pi)
 *
 * Writes the limited rotation to `out` (may alias q). Returns true when anything was clamped.
 */
export function limitConeTwist(
  out: QuatLike,
  q: QuatLike,
  ref: QuatLike,
  a: Vec3Like,
  coneHalfAngle: number,
  twistMin: number,
  twistMax: number
): boolean {
  const refInv = quatConj({ x: 0, y: 0, z: 0, w: 1 }, ref);
  const rel = quatMul({ x: 0, y: 0, z: 0, w: 1 }, refInv, q);
  const swing = { x: 0, y: 0, z: 0, w: 1 };
  const twist = { x: 0, y: 0, z: 0, w: 1 };
  let tw = swingTwist(rel, a, swing, twist);
  let clamped = false;

  // Swing angle = angle between `a` and swing * a (swing axis is perpendicular to a)
  const sv = quatToRotVec(swing, { x: 0, y: 0, z: 0 });
  const sAng = Math.sqrt(sv.x * sv.x + sv.y * sv.y + sv.z * sv.z);
  if (sAng > coneHalfAngle && sAng > 1e-9) {
    const k = coneHalfAngle / sAng;
    quatFromRotVec(swing, sv.x * k, sv.y * k, sv.z * k);
    clamped = true;
  }
  // The twist window may straddle +-pi (twistMax - twistMin < 2 pi): clamp around its middle
  const mid = 0.5 * (twistMin + twistMax);
  const half = 0.5 * (twistMax - twistMin);
  const dTw = wrapPi(tw - mid);
  if (dTw > half || dTw < -half) {
    tw = mid + Math.min(half, Math.max(-half, dTw));
    quatAxisAngle(twist, a, tw);
    clamped = true;
  }
  if (!clamped) {
    if (out !== q) write(out, q.x, q.y, q.z, q.w);
    return false;
  }
  quatMul(out, ref, quatMul(swing, swing, twist));
  return true;
}

/**
 * Wrist-style limit: q = swing * twist about the bone axis `a` (no reference frame; the rest pose is
 * the neutral wrist). The swing is read as a rotation vector and its components about `flexAxis` and
 * `devAxis` (both perpendicular to `a` and to each other) are clamped independently. The twist is
 * kept unchanged. Returns true when anything was clamped.
 */
export function limitFlexDeviation(
  out: QuatLike,
  q: QuatLike,
  a: Vec3Like,
  flexAxis: Vec3Like,
  devAxis: Vec3Like,
  flexMin: number,
  flexMax: number,
  devMin: number,
  devMax: number
): boolean {
  const swing = { x: 0, y: 0, z: 0, w: 1 };
  const twist = { x: 0, y: 0, z: 0, w: 1 };
  swingTwist(q, a, swing, twist);
  const sv = quatToRotVec(swing, { x: 0, y: 0, z: 0 });
  const f = sv.x * flexAxis.x + sv.y * flexAxis.y + sv.z * flexAxis.z;
  const d = sv.x * devAxis.x + sv.y * devAxis.y + sv.z * devAxis.z;
  const fc = Math.min(flexMax, Math.max(flexMin, f));
  const dc = Math.min(devMax, Math.max(devMin, d));
  if (fc === f && dc === d) {
    if (out !== q) write(out, q.x, q.y, q.z, q.w);
    return false;
  }
  quatFromRotVec(
    swing,
    flexAxis.x * fc + devAxis.x * dc,
    flexAxis.y * fc + devAxis.y * dc,
    flexAxis.z * fc + devAxis.z * dc
  );
  quatMul(out, swing, twist);
  return true;
}
