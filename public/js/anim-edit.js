// Edits of a clip: any clip of the animation registry played differently, without touching it.
// The animation editor (anim-editor.js) makes them for recorded and generated clips (sampled
// motions), and the assistant adjusts them with edit_animation. Shared by the browser (anims.js
// plays them, the editor previews them) and the server (server/anims.js checks and stores them
// as data/anims/custom/<name>.json, next to the procedural clips). No DOM.
//
//   {
//     "name": "dance arm up", "description": "...",
//     "base": "unique-dance/unique_dance",  // the clip edited: a registry id (it is never changed)
//     "in": 2.0, "out": 8.5,                 // the range of the base that plays, in its seconds
//     "speed": 1.25,                         // playback speed: the edit lasts (out - in) / speed s
//     "loop": true,                          // repeats; its end eases back into its start
//     "in_place": true,                      // no net travel over the range (a loop stays put)
//     "mirror": false,                       // left and right swapped
//     "mask": "upper",                       // optional: only spine, arms and head, over the
//                                            // character's own animation (default whole body)
//     "layer": {                             // offsets ADDED on top, keyed like anim-proc.js
//       "easing": "smooth",
//       "keyframes": [
//         { "t": 2.0, "pose": {} },
//         { "t": 2.6, "pose": { "upperArmR": [0, 0, -30] } },
//         { "t": 3.5, "pose": {} }
//       ]
//     }
//   }
//
// Layer keyframes: t in seconds of the BASE clip, so a key stays on the same moment of the motion
// when the range or the speed changes. pose: joint -> [x, y, z] degrees added to that joint's
// turn, about its parent joint's axes (the joints and axes of anim-proc.js: upperArmR z -30
// lifts the right arm 30 degrees further out to the side, whatever it is doing). hips: metres
// [x left, y up, z forward] added to the body's position. Offsets blend between keyframes (each
// key's easing says how it is reached, as in anim-proc.js) and hold before the first and after
// the last key: a change for a moment needs keys with no offset where it starts and ends.

import * as THREE from 'three';
import { FPS, loopBlend, removeDrift } from './anim-core.js';
import { PROC_JOINTS, PROC_PARENT, PROC_ARM_OUT, PROC_LEG_M, EASINGS, EASE, procPoseAt } from './anim-proc.js';
import { eulerQ, qEuler, mirrorName, mirrorVec, procWorld, limbDir, armParent } from './posing.js';

export const EDIT_LIMITS = { speed: [0.1, 5], keyframes: 60, seconds: 3600, offset: 180, hips: 3, duration: [0.1, 600] };
const ANIM_ID = /^[a-z0-9][a-z0-9_-]{0,39}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const MASKS = ['full', 'upper'];
const r1 = (n) => Math.round(n * 10) / 10 || 0;
const r3 = (n) => Math.round(n * 1000) / 1000 || 0;

const VEC = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
/** JSON schema of a layer (the edit_animation tool's input). */
export const LAYER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'Offsets added on top of the motion, keyed: e.g. raise the right arm a bit from 2.0 s to 3.5 s = keys {"t":2.0,"pose":{}}, {"t":2.4,"pose":{"upperArmR":[0,0,-30]}}, {"t":3.1,"pose":{"upperArmR":[0,0,-30]}}, {"t":3.5,"pose":{}}. Offsets hold before the first and after the last key.',
  properties: {
    easing: { type: 'string', enum: EASINGS },
    keyframes: {
      type: 'array',
      maxItems: EDIT_LIMITS.keyframes,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['t'],
        properties: {
          t: { type: 'number', minimum: 0, description: 'Seconds of the ORIGINAL clip (before any trim or speed change).' },
          pose: { type: 'object', additionalProperties: false, properties: Object.fromEntries(PROC_JOINTS.map((j) => [j, VEC])), description: 'Joint -> [x, y, z] degrees added to its turn (create_animation joints and axes).' },
          hips: { ...VEC, description: 'Metres added to the body position [x left, y up, z forward].' },
          easing: { type: 'string', enum: EASINGS },
        },
      },
    },
  },
};

/** JSON schema of the edit_animation tool's input (server/anims.js editAnimTool). */
export const EDIT_TOOL_SCHEMA = {
  from: { type: 'string', maxLength: 121, description: 'The clip to start from, by id (find_animations): a recorded or generated clip, an edit (its result has edit_of) or a procedural clip. It is never changed.' },
  name: { type: 'string', maxLength: 40, description: 'Name of the new clip (default: the name of from; a name in use gets a number).' },
  description: { type: 'string', maxLength: 200 },
  in: { type: 'number', minimum: 0, description: 'Start of the part that plays, in seconds of the original clip (for an edit: of the clip it edits, edit_of).' },
  out: { type: 'number', minimum: 0, description: 'End of the part that plays, seconds as for in (default: the end).' },
  speed: { type: 'number', minimum: EDIT_LIMITS.speed[0], maximum: EDIT_LIMITS.speed[1], description: 'Times faster than from: 1.5 = faster ("make the bounce faster"), 0.5 = half speed.' },
  loop: { type: 'boolean', description: 'Repeat the part (its end eases back into its start).' },
  in_place: { type: 'boolean', description: 'No net travel: a loop stays where it is (default with loop).' },
  mirror: { type: 'boolean', description: 'true: swap left and right (again, for an edit that was mirrored).' },
  mask: { type: 'string', enum: MASKS, description: 'upper: only the spine, arms and head play, over what the character does with its legs.' },
  layer: LAYER_SCHEMA,
};

/** The edit, checked and tidied (throws an Error that says what is wrong). out may stay null: the base's end. */
export function checkEdit(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('an edit is an object with base, in, out, speed, loop, layer');
  const num = (v, lo, hi, what, def) => {
    if (v === undefined || v === null) return def;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
    return Math.min(hi, Math.max(lo, v));
  };
  if (typeof raw.base !== 'string' || !ANIM_ID.test(raw.base)) throw new Error('base must be the id of a clip, e.g. "cmu/05_12"');
  const tin = num(raw.in, 0, EDIT_LIMITS.seconds, 'in', 0);
  const tout = raw.out === undefined || raw.out === null ? null : num(raw.out, 0, EDIT_LIMITS.seconds, 'out', null);
  if (tout !== null && tout - tin < 0.05) throw new Error('out must be after in');
  const speed = num(raw.speed, ...EDIT_LIMITS.speed, 'speed', 1);
  const bool = (v, what, def) => {
    if (v === undefined) return def;
    if (typeof v !== 'boolean') throw new Error(`${what} must be true or false`);
    return v;
  };
  const loop = bool(raw.loop, 'loop', false);
  const out = { base: raw.base, in: r3(tin), out: tout === null ? null : r3(tout), speed: +speed.toFixed(3), loop, in_place: bool(raw.in_place, 'in_place', loop), mirror: bool(raw.mirror, 'mirror', false) };
  if (raw.mask !== undefined) {
    if (!MASKS.includes(raw.mask)) throw new Error('mask must be "full" or "upper"');
    if (raw.mask === 'upper') out.mask = 'upper';
  }
  if (raw.layer !== undefined && raw.layer !== null) {
    const L = raw.layer;
    if (typeof L !== 'object' || Array.isArray(L)) throw new Error('layer must be { easing, keyframes }');
    const easing = L.easing === undefined ? 'smooth' : L.easing;
    if (!EASINGS.includes(easing)) throw new Error(`layer easing must be one of ${EASINGS.join(', ')}`);
    const keys = L.keyframes ?? [];
    if (!Array.isArray(keys)) throw new Error('layer keyframes must be a list');
    if (keys.length > EDIT_LIMITS.keyframes) throw new Error(`at most ${EDIT_LIMITS.keyframes} layer keyframes`);
    const vec = (v, lim, what, round) => {
      if (!Array.isArray(v) || v.length !== 3) throw new Error(`${what} must be [x, y, z]`);
      return v.map((x) => round(num(x, -lim, lim, what, 0)));
    };
    const keyframes = keys.map((k, i) => {
      if (!k || typeof k !== 'object') throw new Error(`layer keyframe ${i} must be an object`);
      if (typeof k.t !== 'number' || !Number.isFinite(k.t)) throw new Error(`layer keyframe ${i} t must be a number (seconds of the base clip)`);
      const o = { t: r3(Math.min(EDIT_LIMITS.seconds, Math.max(0, k.t))), pose: {} };
      if (k.pose !== undefined) {
        if (!k.pose || typeof k.pose !== 'object' || Array.isArray(k.pose)) throw new Error(`layer keyframe ${i} pose must be an object of joints`);
        for (const [j, v] of Object.entries(k.pose)) {
          if (!PROC_JOINTS.includes(j)) throw new Error(`unknown joint "${j}". Joints: ${PROC_JOINTS.join(', ')}`);
          o.pose[j] = vec(v, EDIT_LIMITS.offset, `layer keyframe ${i} ${j}`, r1);
        }
      }
      if (k.hips !== undefined) o.hips = vec(k.hips, EDIT_LIMITS.hips, `layer keyframe ${i} hips`, r3);
      if (k.easing !== undefined) {
        if (!EASINGS.includes(k.easing)) throw new Error(`layer keyframe ${i} easing must be one of ${EASINGS.join(', ')}`);
        o.easing = k.easing;
      }
      return o;
    });
    keyframes.sort((a, b) => a.t - b.t);
    if (keyframes.length) out.layer = { easing, keyframes };
  }
  for (const [k, n] of [['name', 40], ['description', 200], ['kind', 20]]) if (typeof raw[k] === 'string') out[k] = raw[k].slice(0, n);
  if (Array.isArray(raw.tags)) out.tags = raw.tags.filter((t) => typeof t === 'string').slice(0, 12).map((t) => t.slice(0, 24));
  return out;
}

/** How long an edit plays (seconds), given its base's duration. */
export const editDuration = (e, baseDuration) => Math.max(0.05, (Math.min(e.out ?? baseDuration, baseDuration) - Math.min(e.in, baseDuration)) / e.speed);

// ---- motions --------------------------------------------------------------------------------------

/** 'upperArmL' <-> 'upperArmR', 'indexL1' <-> 'indexR1'; others stay. */
export const mirrorPart = (k) => k.replace(/([LR])(\d?)$/, (m, s, d) => (s === 'L' ? 'R' : 'L') + d);

/** A motion seen in a mirror: left and right parts swapped, turns and sideways moves mirrored. */
export function mirrorMotion(m) {
  const n = m.times.length;
  const deltas = {};
  for (const k of m.keys) {
    const src = m.deltas[mirrorPart(k)] ?? m.deltas[k];
    const out = (deltas[k] = new Float32Array(n * 4));
    for (let i = 0; i < n * 4; i += 4) (out[i] = src[i]), (out[i + 1] = -src[i + 1]), (out[i + 2] = -src[i + 2]), (out[i + 3] = src[i + 3]);
  }
  const dirs = {};
  for (const k of Object.keys(m.dirs)) {
    const d = m.dirs[mirrorPart(k)] ?? m.dirs[k];
    dirs[k] = [-d[0], d[1], d[2]];
  }
  const flip = (a) => {
    const out = a.slice();
    for (let i = 0; i < out.length; i += 3) out[i] = -out[i];
    return out;
  };
  let feet = null;
  if (m.feet) {
    const plant = m.feet.plant ? m.feet.plant.map((b) => ((b & 1) << 1) | ((b & 2) >> 1)) : null;
    feet = { L: flip(m.feet.R), R: flip(m.feet.L), plant };
  }
  return { ...m, deltas, dirs, hips: flip(m.hips), feet };
}

/**
 * The range [in, out] of a motion at a speed, resampled at FPS, mirrored if asked: the edit
 * before its layer and loop (the editor reads the poses it adds offsets to from this).
 */
export function trimMotion(base, e) {
  const n0 = base.times.length;
  const D0 = base.duration;
  const tin = Math.min(e.in ?? 0, D0);
  const tout = Math.max(tin + 1 / FPS, Math.min(e.out ?? D0, D0));
  const speed = e.speed ?? 1;
  const dur = (tout - tin) / speed;
  const steps = Math.max(1, Math.round(dur * FPS));
  const n = steps + 1;
  const times = new Float32Array(n);
  const deltas = Object.fromEntries(base.keys.map((k) => [k, new Float32Array(n * 4)]));
  const hips = new Float32Array(n * 3);
  const feet = base.feet ? { L: new Float32Array(n * 3), R: new Float32Array(n * 3), plant: base.feet.plant ? new Uint8Array(n) : null } : null;
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion();
  const lerp3 = (src, dst, i, i0, i1, a) => {
    for (let c = 0; c < 3; c++) dst[i * 3 + c] = src[i0 * 3 + c] + (src[i1 * 3 + c] - src[i0 * 3 + c]) * a;
  };
  for (let i = 0; i < n; i++) {
    const t = (i / steps) * dur;
    times[i] = t;
    const f = n0 > 1 ? ((tin + t * speed) / D0) * (n0 - 1) : 0;
    const i0 = Math.max(0, Math.min(n0 - 1, Math.floor(f)));
    const i1 = Math.min(n0 - 1, i0 + 1);
    const a = Math.max(0, Math.min(1, f - i0));
    for (const k of base.keys) {
      qa.fromArray(base.deltas[k], i0 * 4);
      qb.fromArray(base.deltas[k], i1 * 4);
      qa.slerp(qb, a).toArray(deltas[k], i * 4);
    }
    lerp3(base.hips, hips, i, i0, i1, a);
    if (feet) {
      lerp3(base.feet.L, feet.L, i, i0, i1, a);
      lerp3(base.feet.R, feet.R, i, i0, i1, a);
      if (feet.plant) feet.plant[i] = base.feet.plant[a < 0.5 ? i0 : i1];
    }
  }
  const m = { fps: FPS, duration: dur, loop: !!e.loop, spine: base.spine, keys: [...base.keys], dirs: { ...base.dirs }, times, deltas, hips, feet };
  return e.mirror ? mirrorMotion(m) : m;
}

/** A trimmed motion (trimMotion) finished: the layer added, travel removed, the loop closed. */
export function finishEdit(pre, e) {
  let m = pre;
  if (e.layer?.keyframes?.length) m = addLayer(pre, e);
  else m = { ...pre, hips: pre.hips.slice(), feet: pre.feet ? { L: pre.feet.L.slice(), R: pre.feet.R.slice(), plant: pre.feet.plant } : null };
  if (e.in_place) removeDrift(m);
  if (e.loop) m = loopBlend(m, Math.min(0.35, m.duration / 4));
  m.loop = !!e.loop;
  return m;
}

/** The motion of an edit of `base` (a motion: anim-core.js). */
export const applyEdit = (base, e) => finishEdit(trimMotion(base, e), e);

// ---- the parts of a motion as the joints of the figure -------------------------------------------

/** A motion's part for a figure joint (anim-proc.js), or null. The chest is the top of the spine. */
function partFor(j, m) {
  if (j === 'spine') return m.deltas.spine0 ? 'spine0' : null;
  if (j === 'chest') return m.spine > 1 && m.deltas[`spine${m.spine - 1}`] ? `spine${m.spine - 1}` : null;
  return m.deltas[j] ? j : null;
}

/** The figure joint's parent that the motion has (an unkeyed shoulder: the chest; no chest: the spine). */
function procParentPart(j, m) {
  for (let p = PROC_PARENT[j]; p; p = PROC_PARENT[p]) {
    const part = partFor(p, m);
    if (part) return { joint: p, part };
  }
  return null;
}

const UPPER_FIG = new Set(['upperArmL', 'upperArmR', 'lowerArmL', 'lowerArmR', 'upperLegL', 'upperLegR', 'lowerLegL', 'lowerLegR']);
/** Where a limb hangs in the figure (anim-proc.js), character frame. */
function figureDir(k) {
  if (/Leg[LR]$/.test(k)) return new THREE.Vector3(0, -1, 0);
  const out = k.endsWith('L') ? Math.sin(PROC_ARM_OUT) : -Math.sin(PROC_ARM_OUT);
  return new THREE.Vector3(out, -Math.cos(PROC_ARM_OUT), 0);
}

/**
 * Per part, the turn from the figure's rest (limbs hanging) to the motion's own reference pose
 * (a T-pose source has its arms out): a part's figure rotation is delta * C. Hands and feet
 * take their limb's, as the retargeting bends them (anim-core.js retarget).
 */
function restTurns(m) {
  const C = {};
  for (const k of UPPER_FIG) {
    const d = m.dirs[k];
    if (d) C[k] = new THREE.Quaternion().setFromUnitVectors(figureDir(k), new THREE.Vector3(...d).normalize());
  }
  for (const s of ['L', 'R']) {
    if (C['lowerArm' + s]) C['hand' + s] = C['lowerArm' + s];
    if (C['lowerLeg' + s]) C['foot' + s] = C['lowerLeg' + s];
  }
  return C;
}

/** The parent of each part of a motion and the parts in order, parents first. */
function partTree(m) {
  const has = new Set(m.keys);
  const top = m.spine ? `spine${m.spine - 1}` : 'hips';
  const raw = (k) => {
    let r;
    if (k === 'hips') return null;
    if ((r = k.match(/^spine(\d+)$/))) return +r[1] ? `spine${+r[1] - 1}` : 'hips';
    if (k === 'neck' || /^shoulder[LR]$/.test(k)) return top;
    if (k === 'head') return 'neck';
    if ((r = k.match(/^upperArm([LR])$/))) return 'shoulder' + r[1];
    if ((r = k.match(/^lowerArm([LR])$/))) return 'upperArm' + r[1];
    if ((r = k.match(/^hand([LR])$/))) return 'lowerArm' + r[1];
    if (/^upperLeg[LR]$/.test(k)) return 'hips';
    if ((r = k.match(/^lowerLeg([LR])$/))) return 'upperLeg' + r[1];
    if ((r = k.match(/^foot([LR])$/))) return 'lowerLeg' + r[1];
    if ((r = k.match(/^toe([LR])$/))) return 'foot' + r[1];
    if ((r = k.match(/^([a-z]+)([LR])(\d)$/))) return +r[3] > 1 ? `${r[1]}${r[2]}${+r[3] - 1}` : 'hand' + r[2];
    return 'hips';
  };
  const parent = {};
  for (const k of m.keys) {
    let p = raw(k);
    while (p && !has.has(p)) p = p === top ? (p === 'hips' ? null : 'hips') : raw(p);
    parent[k] = p;
  }
  const depth = (k) => (parent[k] ? 1 + depth(parent[k]) : 0);
  const order = [...m.keys].sort((a, b) => depth(a) - depth(b));
  return { parent, order };
}

const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();
/** A part's delta at time t (slerped between frames). */
function deltaAt(m, k, t, out) {
  const n = m.times.length;
  const f = n > 1 ? Math.max(0, Math.min(n - 1, (t / m.duration) * (n - 1))) : 0;
  const i0 = Math.floor(f), i1 = Math.min(n - 1, i0 + 1);
  _qa.fromArray(m.deltas[k], i0 * 4);
  _qb.fromArray(m.deltas[k], i1 * 4);
  return out.copy(_qa).slerp(_qb, f - i0);
}

/**
 * The pose of a motion at time t as figure joints (anim-proc.js / posing.js): { joints, hips:
 * [0, 0, 0] } with every joint it has. The pose editor's handles and sliders work on it; the
 * offsets of a layer are the difference between it and the pose made from it (offsetsBetween).
 */
export function motionPose(m, t) {
  const C = restTurns(m);
  const F = {};
  const fig = (part) => {
    if (!F[part]) {
      F[part] = deltaAt(m, part, t, new THREE.Quaternion());
      if (C[part]) F[part].multiply(C[part]);
    }
    return F[part];
  };
  const joints = {};
  for (const j of PROC_JOINTS) {
    const part = partFor(j, m);
    if (!part) continue;
    const pp = procParentPart(j, m);
    const local = pp ? fig(pp.part).clone().invert().multiply(fig(part)) : fig(part).clone();
    joints[j] = qEuler(local);
  }
  return { joints, hips: [0, 0, 0] };
}

/** Offsets (layer key values) that turn pose `base` into `pose`: { joints, hips } (near-zero ones left out). */
export function offsetsBetween(base, pose) {
  const joints = {};
  const q = new THREE.Quaternion(), b = new THREE.Quaternion();
  for (const j of PROC_JOINTS) {
    const p = pose.joints?.[j], o = base.joints?.[j];
    if (!p && !o) continue;
    eulerQ(p ?? [0, 0, 0], q).multiply(eulerQ(o ?? [0, 0, 0], b).invert());
    const v = qEuler(q);
    if (v.some((x) => Math.abs(x) >= 0.1)) joints[j] = v;
  }
  const hp = pose.hips ?? [0, 0, 0], hb = base.hips ?? [0, 0, 0];
  const hips = hp.map((v, i) => r3(v - hb[i]));
  return { joints, hips: hips.some((v) => Math.abs(v) >= 0.0005) ? hips : null };
}

/**
 * After a handle drag (two-bone IK) on a recorded pose: the arms and legs of `pose` pointing where
 * the drag put them, but keeping the twist each bone had in `before` (a recorded forearm is turned
 * about its length; the IK's hinge would undo that and flip the hand). Only the swing of each bone
 * changes, so the offsets stay small and readable ("upperArmR": [0, 0, -30]).
 */
export function keepTwists(before, pose) {
  const Wb = procWorld(before.joints), Wp = procWorld(pose.joints);
  const joints = { ...pose.joints };
  const swing = (fd, a, b) => new THREE.Quaternion().setFromUnitVectors(fd.clone().applyQuaternion(a), fd.clone().applyQuaternion(b));
  for (const limb of ['arm', 'leg']) {
    for (const s of ['L', 'R']) {
      const u = (limb === 'arm' ? 'upperArm' : 'upperLeg') + s, l = (limb === 'arm' ? 'lowerArm' : 'lowerLeg') + s;
      if (!before.joints[u] || !pose.joints[u] || !Wb[l] || !Wp[l]) continue;
      const parent = limb === 'arm' ? Wp[armParent(pose.joints, s)] : Wp.hips;
      const fd = limbDir(limb, s);
      const Wu = swing(fd, Wb[u], Wp[u]).multiply(Wb[u]);
      const Wl = swing(fd, Wb[l], Wp[l]).multiply(Wb[l]);
      joints[u] = qEuler(parent.clone().invert().multiply(Wu));
      joints[l] = qEuler(Wu.clone().invert().multiply(Wl));
    }
  }
  return { ...pose, joints };
}

/** A pose with offsets added (the inverse of offsetsBetween). */
export function addOffsets(base, off) {
  const joints = { ...base.joints };
  const q = new THREE.Quaternion(), b = new THREE.Quaternion();
  for (const [j, v] of Object.entries(off.joints ?? {})) joints[j] = qEuler(eulerQ(v, q).multiply(eulerQ(joints[j] ?? [0, 0, 0], b)));
  const hb = base.hips ?? [0, 0, 0];
  return { ...base, joints, hips: off.hips ? hb.map((v, i) => r3(v + off.hips[i])) : [...hb] };
}

// ---- the layer ------------------------------------------------------------------------------------

const ZERO = [0, 0, 0];
/**
 * One channel of a layer over output time: (t, out Vector3) -> out, or null if no key sets it.
 * A key that leaves the channel out has no offset there (layer keys are whole sets of offsets).
 */
function layerTrack(keys, get, easing) {
  if (!keys.some((k) => get(k))) return null;
  const ks = keys.map((k) => ({ t: k.time, v: get(k) ?? ZERO, ease: EASE[k.easing ?? easing] ?? EASE.smooth }));
  return (t, out) => {
    let a = null, b = null;
    for (const k of ks) {
      if (k.t <= t) a = k;
      else if (!b) b = k;
    }
    if (!a) return out.fromArray(b.v);
    if (!b || b.t - a.t < 1e-6) return out.fromArray(a.v);
    const w = b.ease((t - a.t) / (b.t - a.t));
    return out.set(a.v[0] + (b.v[0] - a.v[0]) * w, a.v[1] + (b.v[1] - a.v[1]) * w, a.v[2] + (b.v[2] - a.v[2]) * w);
  };
}

/** The layer's keys at output time (seconds of the edit): [{ time, pose, hips, easing }]. */
export function layerKeys(e) {
  return (e.layer?.keyframes ?? []).map((k) => ({ ...k, time: (k.t - (e.in ?? 0)) / (e.speed ?? 1) }));
}

/** The offsets of a layer at output time t: { joints, hips | null }. */
export function layerAt(e, t) {
  const keys = layerKeys(e);
  const v = new THREE.Vector3();
  const joints = {};
  for (const j of PROC_JOINTS) {
    const tr = layerTrack(keys, (k) => k.pose?.[j], e.layer?.easing ?? 'smooth');
    if (tr) {
      const x = tr(t, v).toArray().map(r1);
      if (x.some((n) => n)) joints[j] = x;
    }
  }
  const ht = layerTrack(keys, (k) => k.hips, e.layer?.easing ?? 'smooth');
  return { joints, hips: ht ? ht(t, v).toArray().map(r3) : null };
}

/** A copy of motion m with the edit's layer of offsets on top. */
function addLayer(m, e) {
  const keys = layerKeys(e);
  const easing = e.layer.easing ?? 'smooth';
  const n = m.times.length;
  const C = restTurns(m);
  const { parent, order } = partTree(m);
  // Offset channels per part (the spine and chest share spine0 on a one-bone spine: the chest is left out then).
  const chan = {};
  for (const j of PROC_JOINTS) {
    const part = partFor(j, m);
    const tr = part && layerTrack(keys, (k) => k.pose?.[j], easing);
    if (tr) chan[part] = { tr, pp: procParentPart(j, m)?.part ?? null };
  }
  const hipsTr = layerTrack(keys, (k) => k.hips, easing);
  const under = {}; // parts that move because a part at or above them has an offset
  for (const k of order) under[k] = !!chan[k] || (!!parent[k] && under[parent[k]]);
  const deltas = {};
  for (const k of m.keys) deltas[k] = under[k] ? m.deltas[k].slice() : m.deltas[k];
  const hips = m.hips.slice();
  const feet = m.feet ? { L: m.feet.L.slice(), R: m.feet.R.slice(), plant: m.feet.plant } : null;
  const D = {}, Dn = {};
  for (const k of m.keys) (D[k] = new THREE.Quaternion()), (Dn[k] = new THREE.Quaternion());
  const v = new THREE.Vector3(), O = new THREE.Quaternion(), tmp = new THREE.Quaternion(), I = new THREE.Quaternion();
  const D2R = Math.PI / 180;
  const e3 = new THREE.Euler();
  for (let i = 0; i < n; i++) {
    const t = m.times[i];
    for (const k of order) {
      D[k].fromArray(m.deltas[k], i * 4);
      if (!under[k]) {
        Dn[k].copy(D[k]);
        continue;
      }
      const c = chan[k];
      let off = null;
      if (c) {
        c.tr(t, v);
        if (Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z) > 1e-3) off = O.setFromEuler(e3.set(v.x * D2R, v.y * D2R, v.z * D2R, 'YXZ'));
      }
      if (off) {
        // new = new(parent) C(parent) O C(parent)^-1 old(parent)^-1 old: turned about the parent's axes
        const pp = c.pp;
        const Cp = (pp && C[pp]) || I;
        if (pp) Dn[k].copy(Dn[pp]).multiply(Cp).multiply(off).multiply(tmp.copy(Cp).invert()).multiply(tmp.copy(D[pp]).invert()).multiply(D[k]);
        else Dn[k].copy(off).multiply(D[k]);
      } else if (parent[k]) Dn[k].copy(Dn[parent[k]]).multiply(tmp.copy(D[parent[k]]).invert()).multiply(D[k]);
      else Dn[k].copy(D[k]);
      Dn[k].normalize().toArray(deltas[k], i * 4);
    }
    if (hipsTr) {
      hipsTr(t, v).divideScalar(PROC_LEG_M);
      for (const arr of [hips, feet?.L, feet?.R]) if (arr) (arr[i * 3] += v.x), (arr[i * 3 + 1] += v.y), (arr[i * 3 + 2] += v.z);
    }
  }
  return { ...m, deltas, hips, feet };
}

// ---- procedural clips ---------------------------------------------------------------------------------

/**
 * A procedural definition (anim-proc.js, checked) retimed: the range [in, out] (seconds; keys
 * at the ends are made from the poses there), a speed (2 = twice as fast), mirrored. Returns a
 * new definition (unchecked).
 */
export function retimeProc(def, { in: tin = 0, out: tout = null, speed = 1, mirror = false } = {}) {
  const D = def.duration;
  const a = Math.max(0, Math.min(D, tin)), b = Math.max(a + 0.05, Math.min(D, tout ?? D));
  let keys = def.keyframes.filter((k) => k.t >= a - 1e-6 && k.t <= b + 1e-6).map((k) => structuredClone(k));
  const edge = (t) => {
    const p = procPoseAt(def, t);
    return { t, pose: p.pose, ...(p.hips ? { hips: p.hips } : {}) };
  };
  if (a > 0 || tout !== null) {
    if (!keys.some((k) => Math.abs(k.t - a) < 1e-4)) keys.unshift(edge(a));
    if (b < D && !keys.some((k) => Math.abs(k.t - b) < 1e-4)) keys.push(edge(b));
  }
  const s = Math.min(EDIT_LIMITS.speed[1], Math.max(EDIT_LIMITS.speed[0], speed));
  keys = keys.map((k) => ({ ...k, t: r3((k.t - a) / s) }));
  if (mirror) {
    keys = keys.map((k) => {
      const pose = {};
      for (const [j, v] of Object.entries(k.pose ?? {})) pose[mirrorName(j)] = mirrorVec(v);
      return { ...k, pose, ...(k.hips ? { hips: [-k.hips[0] || 0, k.hips[1], k.hips[2]] } : {}) };
    });
  }
  const plant = mirror ? { left: 'right', right: 'left' }[def.plant] ?? def.plant : def.plant;
  return { ...def, duration: r3((b - a) / s), plant, keyframes: keys };
}
