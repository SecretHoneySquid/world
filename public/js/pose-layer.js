// A held pose (posing.js) laid over whatever the mixer played. entities.js (characters, library
// people, humanoid creatures) and avatars.js (players) call PoseBlend.apply() every frame right
// after mixer.update().
//
// The pose is compiled to its held procedural clip (posing.js poseDef, anim-proc.js) and
// retargeted onto the rig exactly like every clip (anim-core.js retarget, with the snapshot of
// the rig anims.js took in its rest pose), so it fits any humanoid: John / Jane, Mixamo, Rigify,
// Renderpeople. Its one frame is then copied onto the bones as an override layer:
//   full    every mapped part and the hips' position (feet planted, height from the legs);
//   upper   spine, neck, head, shoulders, arms and hands only: the legs and the hips keep the
//           animation (walk or idle), and the upper body rides on its hips.
// Fingers, toes and the face are never touched. A new pose crossfades in; taking it away fades
// back to the animation.

import * as THREE from 'three';
import { retarget } from './anim-core.js';
import { checkProc, compileProc } from './anim-proc.js';
import { rigTarget } from './anims.js';
import { poseDef, poseKey, isUpperPart, eulerQ } from './posing.js';

const FADE = 0.35; // s
const layers = new WeakMap(); // skeleton key -> Map(pose key -> layer), most recent last
const boneMaps = new WeakMap(); // scene root -> Map(bone name -> bone)

function bonesByName(root) {
  let m = boneMaps.get(root);
  if (!m) {
    m = new Map();
    root.traverse((o) => o.isBone && !m.has(o.name) && m.set(o.name, o));
    boneMaps.set(root, m);
  }
  return m;
}

/**
 * A resolved pose on this instance's rig: { rotations: [{ bone, q }], positions: [{ bone, p }] }
 * (local values), or null while the rig is not measured. Cached per (rig, pose).
 */
export function poseLayer(inst, pose, key = poseKey(pose)) {
  const rig = rigTarget(inst);
  if (!rig || !pose) return null;
  let cache = layers.get(rig.key);
  if (!cache) layers.set(rig.key, (cache = new Map()));
  let layer = cache.get(key);
  if (layer) {
    cache.delete(key);
    cache.set(key, layer);
    return layer;
  }
  const clip = retarget(compileProc(checkProc(poseDef(pose))), rig.tgt, 'pose', rig.base);
  const bones = bonesByName(rig.sceneRoot);
  const partOf = new Map(Object.entries(rig.tgt.names).map(([k, n]) => [n, k]));
  const upper = pose.mask === 'upper';
  layer = { rotations: [], positions: [] };
  for (const t of clip.tracks) {
    const dot = t.name.lastIndexOf('.');
    const bone = bones.get(t.name.slice(0, dot));
    if (!bone) continue;
    const prop = t.name.slice(dot + 1);
    if (prop === 'quaternion') {
      if (!upper || isUpperPart(partOf.get(bone.name) ?? '')) layer.rotations.push({ bone, q: new THREE.Quaternion().fromArray(t.values, 0) });
    } else if (prop === 'position' && !upper) layer.positions.push({ bone, p: new THREE.Vector3().fromArray(t.values, 0) });
  }
  // Parts the pose does not set that sit between ones it does (the shoulders under the arms):
  // the retargeting counted them at rest, so they are held at rest too, not left to the animation.
  const held = new Set(layer.rotations.map((r) => r.bone));
  const mapped = new Set([...held].map((b) => partOf.get(b.name)).filter(Boolean));
  for (const k of mapped) {
    for (const link of rig.tgt.chain[k] ?? []) {
      if (link.keys?.some((x) => mapped.has(x))) break; // up to the next part the pose sets
      const part = link.keys?.[0];
      const bone = part && bones.get(rig.tgt.names[part]);
      if (!bone || held.has(bone) || (upper && !isUpperPart(part))) continue;
      held.add(bone);
      layer.rotations.push({ bone, q: link.q.clone() });
    }
  }
  if (upper) {
    // The upper body rides on the animation's hips; the parts right above them get upright() each
    // frame. (What the pose's hips would be, in the rig's terms: see uprightTurn.)
    const roots = [...mapped].filter((k) => k !== 'hips' && isUpperPart(k) && (rig.tgt.chain[k] ?? []).find((l) => l.keys?.some((x) => mapped.has(x) || x === 'hips'))?.keys.includes('hips'));
    layer.upright = { roots: roots.map((k) => bones.get(rig.tgt.names[k])).filter(Boolean), hips: bones.get(rig.tgt.names.hips), ...frameOf(rig), dHips: eulerQ(pose.joints.hips ?? [0, 0, 0]) };
  }
  cache.set(key, layer);
  while (cache.size > 16) cache.delete(cache.keys().next().value);
  return layer;
}

/** What the rig needs to find the character frame now (see poseRig). */
function frameOf(rig) {
  const snapInv = new THREE.Quaternion();
  rig.tgt.hipsParentInv.decompose(new THREE.Vector3(), snapInv, new THREE.Vector3());
  return { snapInv, frameT: rig.tgt.frame.clone(), frameTInv: rig.tgt.frame.clone().invert(), rotHips: rig.tgt.rot.hips.clone() };
}

const _a = new THREE.Quaternion(), _b = new THREE.Quaternion(), _c = new THREE.Quaternion(), _u = new THREE.Vector3();
/**
 * Under an upper-body pose, how the posed upper body is turned now (world): the animation's hips
 * against the pose's own, but only their turn about the character's up axis. A walk pitches the
 * hips forward and bends its spine back; the pose takes the spine, so the whole turn would tip
 * the torso over. Returns [turn, the full difference] or null.
 */
function uprightTurn(u, out = new THREE.Quaternion()) {
  const hp = u.hips?.parent;
  if (!hp) return null;
  hp.getWorldQuaternion(_a).multiply(u.snapInv).multiply(u.frameT); // the character frame now
  _u.set(0, 1, 0).applyQuaternion(_a);
  _b.copy(_a).multiply(u.dHips).multiply(u.frameTInv).multiply(u.rotHips); // the pose's hips, world
  u.hips.getWorldQuaternion(_c).multiply(_b.invert()); // animation hips against the pose's: C
  const d = _c.x * _u.x + _c.y * _u.y + _c.z * _u.z;
  out.set(_u.x * d, _u.y * d, _u.z * d, _c.w);
  if (out.lengthSq() < 1e-10) out.identity();
  else out.normalize();
  return [out, _c];
}

/** Puts the parts right above the hips back upright (uprightTurn), w of the way. */
function upright(u, w) {
  const r = uprightTurn(u);
  if (!r) return;
  const fix = r[0].clone().multiply(r[1].clone().invert()); // twist * C^-1
  if (w < 1) fix.slerp(new THREE.Quaternion(), 1 - w);
  for (const bone of u.roots) {
    bone.parent.getWorldQuaternion(_a);
    bone.quaternion.premultiply(_a).premultiply(fix).premultiply(_a.invert());
  }
}

function put(layer, w) {
  for (const r of layer.rotations) {
    if (w >= 1) r.bone.quaternion.copy(r.q);
    else r.bone.quaternion.slerp(r.q, w);
  }
  for (const p of layer.positions) {
    if (w >= 1) p.bone.position.copy(p.p);
    else p.bone.position.lerp(p.p, w);
  }
}

/** One body's pose layer over time (one per entity view / avatar). */
export class PoseBlend {
  constructor() {
    this.pose = undefined; // the resolved pose asked for last
    this.want = null; // its key
    this.layer = null; // what shows
    this.layerKey = null;
    this.layerRig = null;
    this.prev = null; // what fades out
    this.k = 1;
  }

  /** True while a pose shows (or fades). */
  get active() {
    return !!(this.layer || this.prev);
  }

  /**
   * Per frame, after mixer.update(): lays `pose` (resolved, posing.js resolvePose; null for none)
   * over the bones of `inst` ({ root, mixer } or a character). instant: switch without a
   * crossfade (the editor's live preview).
   */
  apply(inst, pose, dt, instant = false) {
    if (pose !== this.pose) {
      this.pose = pose;
      this.want = pose ? poseKey(pose) : null;
    }
    const root = inst?.mixer?.getRoot() ?? inst?.root?.children[0] ?? inst?.root ?? null;
    if (root !== this.root) {
      this.root = root;
      this.mesh = null;
      root?.traverse((o) => !this.mesh && o.isSkinnedMesh && (this.mesh = o));
    }
    // A character re-shaped gets a new skeleton key (and later a new rig measurement): the
    // pose is retargeted again then; meanwhile the old layer keeps showing.
    const rigKey = this.mesh?.skeleton.boneInverses ?? null;
    if (this.want !== this.layerKey || (this.want && rigKey !== this.layerRig)) {
      const next = this.want && rigKey ? poseLayer(inst, this.pose, this.want) : null;
      if (!this.want || next) {
        if (this.want !== this.layerKey) {
          this.prev = instant ? null : this.layer;
          this.k = instant ? 1 : 0;
        }
        this.layer = next;
        this.layerKey = this.want;
        this.layerRig = rigKey;
      }
    }
    if (!this.layer && !this.prev) return;
    this.k = Math.min(1, this.k + dt / FADE);
    const w = this.k * this.k * (3 - 2 * this.k);
    if (this.prev && this.k < 1) {
      if (this.layer) {
        put(this.prev, 1);
        put(this.layer, w);
        if (this.layer.upright) upright(this.layer.upright, w);
        else if (this.prev.upright) upright(this.prev.upright, 1 - w);
      } else {
        put(this.prev, 1 - w);
        if (this.prev.upright) upright(this.prev.upright, 1 - w);
      }
      return;
    }
    this.prev = null;
    if (this.layer) {
      put(this.layer, w);
      if (this.layer.upright) upright(this.layer.upright, w);
    }
  }
}

// ---- upper-body clips ---------------------------------------------------------------------------

/**
 * An upper-body clip on this instance's rig (retargeted by anims.js; userData.hips: the hips'
 * turn per frame, anims.js hipsTurns): its spine, neck, head, shoulders, arms and hands tracks,
 * the parts held at rest between them, and what keeps them upright on the animation's hips.
 */
function overlayLayer(inst, clip) {
  const rig = rigTarget(inst);
  if (!rig) return null;
  const bones = bonesByName(rig.sceneRoot);
  const partOf = new Map(Object.entries(rig.tgt.names).map(([k, n]) => [n, k]));
  const tracks = [];
  for (const t of clip.tracks) {
    if (!t.name.endsWith('.quaternion')) continue;
    const bone = bones.get(t.name.slice(0, -'.quaternion'.length));
    const part = bone && partOf.get(bone.name);
    if (part && isUpperPart(part)) tracks.push({ bone, part, interp: t.createInterpolant() });
  }
  const mapped = new Set(tracks.map((t) => t.part));
  const held = [];
  const taken = new Set(tracks.map((t) => t.bone));
  for (const k of mapped) {
    for (const link of rig.tgt.chain[k] ?? []) {
      if (link.keys?.some((x) => mapped.has(x))) break;
      const part = link.keys?.[0];
      const bone = part && bones.get(rig.tgt.names[part]);
      if (!bone || taken.has(bone) || !isUpperPart(part)) continue;
      taken.add(bone);
      held.push({ bone, q: link.q.clone() });
    }
  }
  const roots = [...mapped].filter((k) => (rig.tgt.chain[k] ?? []).find((l) => l.keys?.some((x) => mapped.has(x) || x === 'hips'))?.keys.includes('hips'));
  const upright = { roots: roots.map((k) => bones.get(rig.tgt.names[k])).filter(Boolean), hips: bones.get(rig.tgt.names.hips), ...frameOf(rig), dHips: new THREE.Quaternion() };
  return { tracks, held, upright, turns: clip.userData?.hips ?? null, duration: clip.duration, rigKey: rig.key };
}

const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
function putOverlay(L, t, w) {
  for (const tr of L.tracks) {
    _q.fromArray(tr.interp.evaluate(t));
    if (w >= 1) tr.bone.quaternion.copy(_q);
    else tr.bone.quaternion.slerp(_q, w);
  }
  for (const h of L.held) {
    if (w >= 1) h.bone.quaternion.copy(h.q);
    else h.bone.quaternion.slerp(h.q, w);
  }
  const T = L.turns;
  if (T && T.n) {
    const f = T.n > 1 ? Math.max(0, Math.min(T.n - 1, (t / (T.duration || 1)) * (T.n - 1))) : 0;
    const i0 = Math.floor(f), i1 = Math.min(T.n - 1, i0 + 1);
    L.upright.dHips.fromArray(T.q, i0 * 4).slerp(_q2.fromArray(T.q, i1 * 4), f - i0);
  }
  upright(L.upright, w);
}

/**
 * One body's upper-body clip over time (entities.js, after mixer.update): a saved clip whose
 * mask is "upper" (it plays on by itself, looping), or the animation editor's preview (its time
 * given each frame). It fades in and out like a pose; a new clip replaces the old one at once.
 */
export class ClipOverlay {
  constructor() {
    this.clip = null;
    this.layer = null;
    this.last = null; // what fades out: { layer, time }
    this.time = 0;
    this.k = 0;
  }

  get active() {
    return !!(this.layer || this.last);
  }

  /**
   * clip: retargeted on inst's rig (null: fade out); time: seconds into it (null: it plays on
   * by itself, looping); instant: no fade in.
   */
  apply(inst, clip, time, dt, instant = false) {
    if (clip !== this.clip || (this.layer && clip && rigTarget(inst)?.key !== this.layer.rigKey)) {
      const next = clip ? overlayLayer(inst, clip) : null;
      if (clip && !next) return; // (the rig is not measured yet)
      if (!next && this.layer) this.last = { layer: this.layer, time: this.time };
      if (next && !this.layer) this.k = instant ? 1 : 0;
      if (next) this.last = null;
      if (clip !== this.clip && time === null) this.time = 0;
      this.clip = clip;
      this.layer = next;
    }
    if (this.layer) {
      this.time = time ?? (this.time + dt) % Math.max(1e-3, this.layer.duration);
      this.k = Math.min(1, this.k + dt / FADE);
      putOverlay(this.layer, this.time, this.k * this.k * (3 - 2 * this.k));
    } else if (this.last) {
      this.k = Math.max(0, this.k - dt / FADE);
      if (this.k <= 0) return void (this.last = null);
      putOverlay(this.last.layer, this.last.time, this.k * this.k * (3 - 2 * this.k));
    }
  }
}

/**
 * The rig of a posed body for the editor's handles: { parts: { part: bone }, frame(), poseFrame(pose) }
 * or null while it is not measured. frame(): the world rotation of the character frame
 * (x left, y up, z forward) the pose's joint values are in; poseFrame(pose): the same for the
 * upper body, which under an "upper" pose rides on the animation's hips.
 */
export function poseRig(inst) {
  const rig = rigTarget(inst);
  if (!rig) return null;
  const bones = bonesByName(rig.sceneRoot);
  const parts = {};
  for (const [k, n] of Object.entries(rig.tgt.names)) {
    const b = bones.get(n);
    if (b) parts[k] = b;
  }
  if (!parts.hips) return null;
  const up = frameOf(rig);
  const snapInv = up.snapInv;
  const q = new THREE.Quaternion();
  const frame = (out = new THREE.Quaternion()) => {
    const hp = parts.hips.parent;
    out.identity();
    if (hp) hp.getWorldQuaternion(out);
    return out.multiply(snapInv).multiply(rig.tgt.frame);
  };
  return {
    parts,
    frame,
    poseFrame(pose, out = new THREE.Quaternion()) {
      frame(out);
      if (pose?.mask !== 'upper') return out;
      // The upper body turns with the animation's hips about the up axis (uprightTurn).
      const r = uprightTurn({ hips: parts.hips, ...up, dHips: eulerQ(pose.joints.hips ?? [0, 0, 0], q) });
      return r ? out.premultiply(r[0]) : out;
    },
  };
}
