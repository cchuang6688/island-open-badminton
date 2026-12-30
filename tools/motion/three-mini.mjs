/**
 * Minimal stand-in for the few three.js classes SkinnedAvatar's per-frame arm solve uses
 * (Vector3, Quaternion, Object3D/Group/Bone, MathUtils), for the headless M4 check in
 * check-swing-twist.mjs. Math follows three.js conventions (Hamilton product, a.multiply(b) = a * b,
 * Euler 'XYZ'). Scale is ignored (all scales are 1 in the check). Not a general three.js replacement.
 */
export class Vector3 {
  constructor(x = 0, y = 0, z = 0) {
    this.x = x;
    this.y = y;
    this.z = z;
  }
  set(x, y, z) {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }
  setX(x) {
    this.x = x;
    return this;
  }
  copy(v) {
    return this.set(v.x, v.y, v.z);
  }
  clone() {
    return new Vector3(this.x, this.y, this.z);
  }
  add(v) {
    return this.set(this.x + v.x, this.y + v.y, this.z + v.z);
  }
  subVectors(a, b) {
    return this.set(a.x - b.x, a.y - b.y, a.z - b.z);
  }
  addScaledVector(v, s) {
    return this.set(this.x + v.x * s, this.y + v.y * s, this.z + v.z * s);
  }
  multiplyScalar(s) {
    return this.set(this.x * s, this.y * s, this.z * s);
  }
  divideScalar(s) {
    return this.multiplyScalar(1 / s);
  }
  dot(v) {
    return this.x * v.x + this.y * v.y + this.z * v.z;
  }
  lengthSq() {
    return this.dot(this);
  }
  length() {
    return Math.sqrt(this.lengthSq());
  }
  normalize() {
    return this.divideScalar(this.length() || 1);
  }
  distanceTo(v) {
    return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z);
  }
  crossVectors(a, b) {
    return this.set(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
  }
  applyQuaternion(q) {
    const vx = this.x, vy = this.y, vz = this.z;
    const tx = 2 * (q.y * vz - q.z * vy);
    const ty = 2 * (q.z * vx - q.x * vz);
    const tz = 2 * (q.x * vy - q.y * vx);
    return this.set(
      vx + q.w * tx + q.y * tz - q.z * ty,
      vy + q.w * ty + q.z * tx - q.x * tz,
      vz + q.w * tz + q.x * ty - q.y * tx
    );
  }
  setFromMatrixPosition(m) {
    return this.copy(m.pos);
  }
}

export class Quaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
  }
  set(x, y, z, w) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
    return this;
  }
  identity() {
    return this.set(0, 0, 0, 1);
  }
  copy(q) {
    return this.set(q.x, q.y, q.z, q.w);
  }
  clone() {
    return new Quaternion(this.x, this.y, this.z, this.w);
  }
  fromArray(a, o = 0) {
    return this.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
  }
  invert() {
    return this.set(-this.x, -this.y, -this.z, this.w);
  }
  multiply(q) {
    return this.multiplyQuaternions(this, q);
  }
  premultiply(q) {
    return this.multiplyQuaternions(q, this);
  }
  multiplyQuaternions(a, b) {
    const ax = a.x, ay = a.y, az = a.z, aw = a.w;
    const bx = b.x, by = b.y, bz = b.z, bw = b.w;
    return this.set(
      ax * bw + aw * bx + ay * bz - az * by,
      ay * bw + aw * by + az * bx - ax * bz,
      az * bw + aw * bz + ax * by - ay * bx,
      aw * bw - ax * bx - ay * by - az * bz
    );
  }
  setFromAxisAngle(a, ang) {
    const s = Math.sin(ang / 2);
    return this.set(a.x * s, a.y * s, a.z * s, Math.cos(ang / 2));
  }
  setFromEulerXYZ(x, y, z) {
    const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
    const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
    return this.set(
      s1 * c2 * c3 + c1 * s2 * s3,
      c1 * s2 * c3 - s1 * c2 * s3,
      c1 * c2 * s3 + s1 * s2 * c3,
      c1 * c2 * c3 - s1 * s2 * s3
    );
  }
  setFromUnitVectors(f, t) {
    let r = f.x * t.x + f.y * t.y + f.z * t.z + 1;
    if (r < 1e-8) {
      r = 0;
      if (Math.abs(f.x) > Math.abs(f.z)) this.set(-f.y, f.x, 0, r);
      else this.set(0, -f.z, f.y, r);
    } else {
      this.set(f.y * t.z - f.z * t.y, f.z * t.x - f.x * t.z, f.x * t.y - f.y * t.x, r);
    }
    return this.normalize();
  }
  normalize() {
    const n = Math.hypot(this.x, this.y, this.z, this.w) || 1;
    return this.set(this.x / n, this.y / n, this.z / n, this.w / n);
  }
  slerp(qb, t) {
    if (t === 0) return this;
    if (t === 1) return this.copy(qb);
    let cos = this.w * qb.w + this.x * qb.x + this.y * qb.y + this.z * qb.z;
    let bx = qb.x, by = qb.y, bz = qb.z, bw = qb.w;
    if (cos < 0) {
      cos = -cos;
      bx = -bx;
      by = -by;
      bz = -bz;
      bw = -bw;
    }
    if (cos > 0.9995) {
      return this.set(
        this.x + (bx - this.x) * t,
        this.y + (by - this.y) * t,
        this.z + (bz - this.z) * t,
        this.w + (bw - this.w) * t
      ).normalize();
    }
    const th = Math.acos(cos);
    const sa = Math.sin((1 - t) * th) / Math.sin(th);
    const sb = Math.sin(t * th) / Math.sin(th);
    return this.set(this.x * sa + bx * sb, this.y * sa + by * sb, this.z * sa + bz * sb, this.w * sa + bw * sb);
  }
}

export class Object3D {
  constructor() {
    this.name = '';
    this.position = new Vector3();
    this.quaternion = new Quaternion();
    this.scale = new Vector3(1, 1, 1);
    this.parent = null;
    this.children = [];
    this.matrixWorld = { pos: new Vector3(), quat: new Quaternion() };
  }
  add(...objs) {
    for (const o of objs) {
      o.parent = this;
      this.children.push(o);
    }
    return this;
  }
  updateSelf() {
    const p = this.parent ? this.parent.matrixWorld : { pos: new Vector3(), quat: new Quaternion() };
    this.matrixWorld.quat.copy(p.quat).multiply(this.quaternion);
    this.matrixWorld.pos.copy(this.position).applyQuaternion(p.quat).add(p.pos);
  }
  updateMatrixWorld() {
    this.updateSelf();
    for (const c of this.children) c.updateMatrixWorld(true);
  }
  updateWorldMatrix(updateParents) {
    if (updateParents && this.parent) this.parent.updateWorldMatrix(true);
    this.updateSelf();
  }
  getWorldQuaternion(target) {
    this.updateWorldMatrix(true);
    return target.copy(this.matrixWorld.quat);
  }
  getWorldPosition(target) {
    this.updateWorldMatrix(true);
    return target.copy(this.matrixWorld.pos);
  }
  traverse(fn) {
    fn(this);
    for (const c of this.children) c.traverse(fn);
  }
}
export class Group extends Object3D {}
export class Bone extends Object3D {}

export const MathUtils = {
  clamp: (x, a, b) => Math.max(a, Math.min(b, x)),
  lerp: (a, b, t) => a + (b - a) * t,
};
