// An object's orientation from its entity fields (shared by entities.js and physics.js).
//
// Objects keep a heading, rotation_y (degrees), and optionally `rotation`: a full quaternion
// [x, y, z, w] for things that lie tipped over (a crate on its side, saved by physics.js when a
// pickup comes to rest). rotation_y stays the heading of that quaternion. If the two disagree
// (someone turned the object with rotation_y alone), the heading wins and the object stands upright.
// facing_offset (the model's own correction) is applied on top of both.

import * as THREE from 'three';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _z = new THREE.Vector3(), _q = new THREE.Quaternion();

/** Heading (radians about +Y) of a rotation: where its +Z points, or its +X when +Z points up or down. */
export function yawOf(q) {
  const z = _z.set(0, 0, 1).applyQuaternion(q);
  if (Math.hypot(z.x, z.z) > 0.2) return Math.atan2(z.x, z.z);
  const x = _z.set(1, 0, 0).applyQuaternion(q);
  return Math.atan2(x.x, x.z) - Math.PI / 2;
}

/** The entity's `rotation` as a quaternion if it is there and agrees with rotation_y, else null. */
export function tiltOf(e, out = new THREE.Quaternion()) {
  const r = e.rotation;
  if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite)) return null;
  out.set(r[0], r[1], r[2], r[3]);
  if (out.lengthSq() < 0.5) return null;
  out.normalize();
  const d = Math.abs((((yawOf(out) / D2R - (e.rotation_y ?? 0)) % 360) + 540) % 360 - 180);
  return d < 1.5 ? out : null;
}

/** World orientation of an object's root: rotation (or the heading rotation_y), then facing_offset. */
export function entityQuaternion(e, out = new THREE.Quaternion()) {
  const fo = _q.setFromAxisAngle(UP, (e.facing_offset ?? 0) * D2R);
  if (tiltOf(e, out)) return out.multiply(fo);
  return out.setFromAxisAngle(UP, ((e.rotation_y ?? 0) + (e.facing_offset ?? 0)) * D2R);
}

/** True when the entity lies tipped (its `rotation` is in use and not just a heading). */
export function isTilted(e) {
  const q = tiltOf(e, _q2);
  return !!q && _z.set(0, 1, 0).applyQuaternion(q).y < 0.9995;
}
const _q2 = new THREE.Quaternion();
