// Held poses: a character (John / Jane, a library person, a humanoid creature, a player's own
// avatar) holding one still pose. Set by hand (pose-editor.js: focus mode's Pose section and
// "Pose" in Customize my character), by the assistant (update_entity / create_object `pose`) or
// by a script (entity.pose). Shared by the browser and the server (validation); no DOM.
//
//   entity.pose = {
//     joints: { upperArmR: [x, y, z], ... },  // degrees, the procedural format (anim-proc.js):
//                                             // relative to the parent joint, [0,0,0] = standing
//     hips: [x, y, z],                        // optional body offset in metres (y up)
//     mask: 'full' | 'upper',                 // full: the whole body, instead of the animation;
//                                             // upper: spine, arms and head over the animation
//                                             // (it walks or idles with the raised arm)
//     preset: 'hands_on_hips',                // optional: a preset's joints under `joints`
//     ground: true,                           // default: the body height follows the legs
//   }
//
// A pose is ONE keyframe of the procedural format, held: poseDef() makes it a held procedural
// clip, so it plays on any rig through the same retargeter as every clip (pose-layer.js lays it
// over the animation on the masked parts). "Save as preset" stores exactly that clip in the
// registry (data/anims/custom/, tagged "pose").
//
// The figure is anim-proc.js's: x = the character's left, y = up, z = forward; limbs hang along
// fixed directions; a joint's world rotation is its parent's times its own (Euler YXZ, applied
// z, then x, then y). procWorld() is that forward kinematics; solveLimb() the two-bone IK of the
// drag handles on the same figure, with the real bone lengths.

import * as THREE from 'three';
import { PROC_JOINTS, PROC_LIMITS, PROC_PARENT, PROC_ARM_OUT, PROC_LEG_M } from './anim-proc.js';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
export const POSE_LEG_M = PROC_LEG_M; // metres per leg length of the figure (hips offsets are in metres for a 1.75 m person)
const MAX_BEND = 150 * D2R; // elbows and knees: 0 (straight) to 150 degrees, one way only
const MASKS = ['full', 'upper'];
const round1 = (n) => Math.round(n * 10) / 10 || 0;
const round3 = (n) => Math.round(n * 1000) / 1000 || 0;

/** Joints the "upper" mask takes from the pose (the rest comes from the animation). */
export const UPPER_JOINTS = new Set(['spine', 'chest', 'neck', 'head', 'shoulderL', 'shoulderR', 'upperArmL', 'upperArmR', 'lowerArmL', 'lowerArmR', 'handL', 'handR']);
/** The same for a rig's canonical parts (anim-core.js: spine0.., neck, head, shoulderL, upperArmL, ...). */
export const isUpperPart = (part) => /^(spine\d|neck|head|shoulder[LR]|upperArm[LR]|lowerArm[LR]|hand[LR])$/.test(part);

// ---- presets ------------------------------------------------------------------------------------

// Static poses. The arm ones are "upper" (they layer over idle and walk), the rest "full".
// (hands_on_hips, thinking and crossed_arms were solved with solveLimb on John's rig.)
export const PRESETS = {
  t_pose: { label: 'T-pose', mask: 'full', joints: { upperArmL: [0, 0, 82], upperArmR: [0, 0, -82] } },
  a_pose: { label: 'A-pose', mask: 'full', joints: { upperArmL: [0, 0, 37], upperArmR: [0, 0, -37] } },
  relaxed: {
    label: 'Relaxed stand',
    mask: 'full',
    joints: {
      hips: [0, 4, 3], spine: [2, -2, -2], chest: [2, -2, -1], neck: [3, 0, 0], head: [3, 4, 2],
      upperArmL: [4, 6, -4], upperArmR: [2, -6, 4], lowerArmL: [-14, 0, 0], lowerArmR: [-18, 0, 0], handL: [0, 10, 0], handR: [0, -10, 0],
      upperLegL: [-4, 0, -3], upperLegR: [-2, 0, -2], lowerLegL: [8, 0, 0], footL: [0, 8, 0], footR: [0, -6, 0],
    },
  },
  arms_raised: { label: 'Arms raised', mask: 'upper', joints: { upperArmL: [0, 0, 160], upperArmR: [0, 0, -160], lowerArmL: [0, 0, 12], lowerArmR: [0, 0, -12], handL: [0, 90, 0], handR: [0, -90, 0], chest: [-4, 0, 0], head: [-12, 0, 0] } },
  hands_on_hips: { label: 'Hands on hips', mask: 'upper', joints: { upperArmL: [48, -88, -25], upperArmR: [48, 88, 25], lowerArmL: [-99, 0, 0], lowerArmR: [-99, 0, 0], handL: [-15, 0, 25], handR: [-15, 0, -25] } },
  sit: {
    label: 'Sit',
    mask: 'full',
    joints: {
      spine: [-4, 0, 0], head: [4, 0, 0],
      upperLegL: [-90, 0, 5], upperLegR: [-90, 0, -5], lowerLegL: [90, 0, 0], lowerLegR: [90, 0, 0],
      upperArmL: [-32, 0, 8], upperArmR: [-32, 0, -8], lowerArmL: [-38, 0, 0], lowerArmR: [-38, 0, 0],
    },
  },
  kneel: {
    label: 'Kneel',
    mask: 'full',
    hips: [0, -0.065, 0], // down onto the right knee
    joints: {
      spine: [4, 0, 0], head: [6, 0, 0],
      upperLegL: [-95, 0, 4], lowerLegL: [95, 0, 0], upperLegR: [0, 0, -3], lowerLegR: [95, 0, 0], footR: [40, 0, 0],
      upperArmL: [-40, 0, 6], lowerArmL: [-50, 0, 0], upperArmR: [-8, 0, -6], lowerArmR: [-20, 0, 0],
    },
  },
  wave: { label: 'Wave', mask: 'upper', joints: { upperArmR: [0, 0, -115], lowerArmR: [0, 0, -60], handR: [0, -90, 0], chest: [0, 0, 3], head: [0, -6, 3] } },
  point: { label: 'Point', mask: 'upper', joints: { upperArmR: [-86, 0, -4], lowerArmR: [-4, 0, 0], chest: [0, 8, 0], head: [-3, -4, 0] } },
  thinking: { label: 'Thinking', mask: 'upper', joints: { upperArmR: [-23, 80, -42], lowerArmR: [-124, 0, 0], handR: [35, 0, 0], upperArmL: [-29, -91, 20], lowerArmL: [-53, 0, 0], head: [8, 0, 6], neck: [4, 0, 0] } },
  crossed_arms: { label: 'Crossed arms', mask: 'upper', joints: { upperArmL: [-17, -88, 5], lowerArmL: [-94, 0, 0], upperArmR: [-21, 85, -10], lowerArmR: [-93, 0, 0], chest: [-2, 0, 0], head: [-3, 0, 0] } },
};

// ---- checking ---------------------------------------------------------------------------------------

const VEC = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };

/** JSON schema of `pose` (server/tools.js objectProps; null lets go). */
export const POSE_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  description: 'A still pose held by a character or humanoid model ("raise her right arm and hold it", "hands on hips", "kneel"). One keyframe of the create_animation format: joints in degrees relative to the parent joint, [0,0,0] = standing with the arms hanging. null lets go (back to its animation).',
  properties: {
    preset: { type: 'string', enum: Object.keys(PRESETS), description: 'Start from a ready pose; joints given as well override its joints.' },
    joints: { type: 'object', additionalProperties: false, properties: Object.fromEntries(PROC_JOINTS.map((j) => [j, VEC])), description: 'Joint -> [x, y, z] degrees (only the joints that change; the others stand straight).' },
    hips: { ...VEC, description: 'Whole-body offset in metres [x left, y up, z forward]; usually left out (the height follows the legs).' },
    mask: { type: 'string', enum: MASKS, description: 'upper (default for arm / head poses): spine, arms and head from the pose, the legs keep walking or idling. full: the whole body (sitting, kneeling, standing like a statue); then also give it behavior {"type":"none"}.' },
    ground: { type: 'boolean', description: 'Default true: the body height follows the legs (bent knees lower it).' },
  },
};

/** The pose, checked and tidied (null for null / nothing), or throws an Error that says what is wrong. */
export function checkPose(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('a pose is an object: { joints, mask } (or null)');
  for (const k of Object.keys(raw)) if (!['preset', 'joints', 'hips', 'mask', 'ground'].includes(k)) throw new Error(`unknown pose field "${k}" (preset, joints, hips, mask, ground)`);
  const out = {};
  const num = (v, lim, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
    return Math.min(lim, Math.max(-lim, v));
  };
  const vec = (v, lim, what, r) => {
    if (!Array.isArray(v) || v.length !== 3) throw new Error(`${what} must be [x, y, z]`);
    return v.map((x) => r(num(x, lim, what)));
  };
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== 'string' || !Object.hasOwn(PRESETS, raw.preset)) throw new Error(`unknown preset "${raw.preset}". Presets: ${Object.keys(PRESETS).join(', ')}`);
    out.preset = raw.preset;
  }
  if (raw.joints !== undefined) {
    if (!raw.joints || typeof raw.joints !== 'object' || Array.isArray(raw.joints)) throw new Error('joints must be an object of joint: [x, y, z]');
    out.joints = {};
    for (const [j, v] of Object.entries(raw.joints)) {
      if (!PROC_JOINTS.includes(j)) throw new Error(`unknown joint "${j}". Joints: ${PROC_JOINTS.join(', ')}`);
      out.joints[j] = vec(v, 360, `joint ${j}`, round1);
    }
  }
  if (raw.hips !== undefined) out.hips = vec(raw.hips, PROC_LIMITS.hips, 'hips', round3);
  if (raw.mask !== undefined) {
    if (!MASKS.includes(raw.mask)) throw new Error('mask must be "full" or "upper"');
    out.mask = raw.mask;
  }
  if (raw.ground !== undefined) {
    if (typeof raw.ground !== 'boolean') throw new Error('ground must be true or false');
    out.ground = raw.ground;
  }
  return out;
}

const resolved = new WeakMap();
/**
 * What a pose holds, presets expanded: { joints, hips?, mask, ground } (treat it as read-only:
 * cached per pose object), or null (no pose, or one that does not check).
 */
export function resolvePose(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (resolved.has(raw)) return resolved.get(raw);
  let out = null;
  try {
    const p = checkPose(raw);
    const preset = p.preset ? PRESETS[p.preset] : null;
    const joints = { ...(preset?.joints ?? {}), ...(p.joints ?? {}) };
    // No mask given: a pose of the arms, spine and head only goes over the animation.
    const upperOnly = Object.keys(joints).length > 0 && Object.keys(joints).every((j) => UPPER_JOINTS.has(j)) && !p.hips && !preset?.hips;
    out = { joints, ...(p.hips ?? preset?.hips ? { hips: p.hips ?? preset.hips } : {}), mask: p.mask ?? preset?.mask ?? (upperOnly ? 'upper' : 'full'), ground: p.ground ?? true };
  } catch {}
  resolved.set(raw, out);
  return out;
}

/** A pose as it is stored and sent (no zero joints, no defaults), from a resolved one. */
export function tidyPose(p) {
  if (!p) return null;
  const joints = {};
  for (const j of PROC_JOINTS) {
    const v = p.joints?.[j];
    if (v && v.some((x) => Math.abs(x) >= 0.05)) joints[j] = v.map(round1);
  }
  const out = { joints, mask: p.mask === 'upper' ? 'upper' : 'full' };
  if (p.hips && p.hips.some((x) => Math.abs(x) >= 0.0005)) out.hips = p.hips.map(round3);
  if (p.ground === false) out.ground = false;
  return out;
}

/** A key that is equal for equal poses (null for none). */
export const poseKey = (p) => (p ? JSON.stringify(tidyPose(p)) : null);

/**
 * The held procedural clip of a resolved pose (anim-proc.js format): one keyframe, looped. The
 * pelvis stays over the character's origin (plant none): feet go where the legs put them, and
 * with ground the lowest part rests on the ground.
 */
export function poseDef(p, name = 'pose') {
  const k = { t: 0, pose: { ...p.joints } };
  if (p.hips) k.hips = [...p.hips];
  return { name, duration: 1, loop: true, easing: 'linear', plant: 'none', ground: p.ground !== false, keyframes: [k] };
}

// ---- mirroring ------------------------------------------------------------------------------------

/** The other side's joint name ('upperArmL' <-> 'upperArmR'), or the joint itself. */
export const mirrorName = (j) => (/[LR]$/.test(j) ? j.slice(0, -1) + (j.endsWith('L') ? 'R' : 'L') : j);
/** A joint value seen in a mirror (left and right swapped): turns and sideways rolls change sign. */
export const mirrorVec = (v) => [v[0], -v[1] || 0, -v[2] || 0];
/** The whole pose mirrored. */
export function mirrorPose(p) {
  const joints = {};
  for (const [j, v] of Object.entries(p.joints ?? {})) joints[mirrorName(j)] = mirrorVec(v);
  return { ...p, joints, ...(p.hips ? { hips: [-p.hips[0] || 0, p.hips[1], p.hips[2]] } : {}) };
}

// ---- the figure: forward kinematics and two-bone IK ----------------------------------------------------

const _e = new THREE.Euler();
/** A joint value [x, y, z] (degrees) as a rotation. */
export const eulerQ = (v, out = new THREE.Quaternion()) => out.setFromEuler(_e.set(v[0] * D2R, v[1] * D2R, v[2] * D2R, 'YXZ'));
/** A rotation as a joint value [x, y, z] (degrees, 0.1). */
export function qEuler(q) {
  _e.setFromQuaternion(q, 'YXZ');
  let x = _e.x * R2D, y = _e.y * R2D, z = _e.z * R2D;
  // (x, y, z) and (180 - x, y + 180, z + 180) are the same turn: take the one with less twist
  // and roll ([-94, 0, 0] rather than [-86, 180, 180] for a bent elbow).
  const wrap = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
  const x2 = wrap(180 - x), y2 = wrap(y + 180), z2 = wrap(z + 180);
  if (Math.abs(y2) + Math.abs(z2) < Math.abs(y) + Math.abs(z) - 1e-6) (x = x2), (y = y2), (z = z2);
  return [round1(x), round1(y), round1(z)];
}

/** Where a hanging limb points in the figure (its parent's frame): arms a little out, legs straight down. */
export function limbDir(limb, side) {
  if (limb === 'leg') return new THREE.Vector3(0, -1, 0);
  const out = side === 'L' ? Math.sin(PROC_ARM_OUT) : -Math.sin(PROC_ARM_OUT);
  return new THREE.Vector3(out, -Math.cos(PROC_ARM_OUT), 0);
}

/**
 * World rotation of every joint in the character frame (as compileProc() builds them, feet
 * left as their legs leave them): { joint: Quaternion }. Unset shoulders are skipped (the arms
 * hang from the chest then).
 */
export function procWorld(joints) {
  const world = {};
  const q = new THREE.Quaternion();
  for (const j of PROC_JOINTS) {
    if (/^shoulder/.test(j) && !joints[j]) continue;
    const parent = PROC_PARENT[j] && (world[PROC_PARENT[j]] ?? world[PROC_PARENT[PROC_PARENT[j]]]);
    const w = parent ? parent.clone() : new THREE.Quaternion();
    if (joints[j]) w.multiply(eulerQ(joints[j], q));
    world[j] = w;
  }
  return world;
}
/** The joint an arm hangs from in procWorld (its shoulder when the pose sets one, else the chest). */
export const armParent = (joints, side) => (joints['shoulder' + side] ? 'shoulder' + side : 'chest');

/**
 * Two-bone IK in the character frame: the upper and lower joint of an arm or leg so that its end
 * (wrist / ankle) reaches `target` from `root` (shoulder / hip joint), with the elbow or knee
 * turned toward `pole`. The lower joint is a hinge, bent 0 to 150 degrees about the axis it is
 * bent about now (else the natural one: elbows forward, knees back), so it never bends the wrong
 * way. a, b: the real bone lengths; parent: the world rotation of the limb's parent joint
 * (procWorld); lower: the current lower joint value.
 * Returns { upper, lower: [x, y, z], elbow, end: Vector3, reached }.
 */
export function solveLimb({ limb, side, parent, root, a, b, target, pole = null, lower = null }) {
  const fd = limbDir(limb, side);
  // The hinge: the axis the lower joint is bent about now, unless that would twist the bone;
  // else the figure's own (lowerArm x -, lowerLeg x +).
  let u = null;
  if (lower) {
    const q = eulerQ(lower);
    if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
    if (2 * Math.acos(Math.min(1, q.w)) > 5 * D2R) {
      u = new THREE.Vector3(q.x, q.y, q.z).normalize();
      if (Math.abs(u.dot(fd)) > 0.26) u = null; // (a hinge within 15 degrees of square still bends 150)
    }
  }
  u ??= new THREE.Vector3(limb === 'arm' ? -1 : 1, 0, 0);
  const t = target.clone().sub(root);
  const shortest = Math.sqrt(a * a + b * b - 2 * a * b * Math.cos(Math.PI - MAX_BEND));
  const dist = t.length();
  const reached = dist <= a + b + 1e-4 && dist >= shortest - 1e-4;
  const d = Math.min((a + b) * 0.99995, Math.max(shortest + 1e-6, dist));
  // The angle between the bones, then the turn about the hinge that makes it (a hinge not
  // square to the bone turns it along a cone).
  const phi = Math.PI - Math.acos(Math.min(1, Math.max(-1, (a * a + b * b - d * d) / (2 * a * b))));
  const k = u.dot(fd);
  const theta = Math.acos(Math.min(1, Math.max(-1, (Math.cos(phi) - k * k) / (1 - k * k))));
  const bend = new THREE.Quaternion().setFromAxisAngle(u, theta);
  // End and elbow in the upper bone's frame; the elbow lies away from where the forearm swings.
  const h = fd.clone().multiplyScalar(a).addScaledVector(fd.clone().applyQuaternion(bend), b);
  const x1 = h.clone().normalize();
  let y1 = fd.clone().addScaledVector(x1, -fd.dot(x1));
  if (y1.lengthSq() < 1e-10) y1 = new THREE.Vector3().crossVectors(fd, u);
  y1.normalize();
  // The same two directions in the character frame: toward the target, and toward the pole.
  const x2 = t.lengthSq() > 1e-12 ? t.clone().normalize() : fd.clone().applyQuaternion(parent);
  let y2 = pole ? pole.clone().sub(root) : null;
  if (y2) y2.addScaledVector(x2, -y2.dot(x2));
  if (!y2 || y2.lengthSq() < 1e-10) {
    // No usable pole: elbows point back and knees forward, as the limb's parent faces.
    y2 = new THREE.Vector3(0, 0, limb === 'arm' ? -1 : 1).applyQuaternion(parent);
    y2.addScaledVector(x2, -y2.dot(x2));
    if (y2.lengthSq() < 1e-10) y2.set(0, limb === 'arm' ? -1 : 1, 0).addScaledVector(x2, -x2.y);
  }
  y2.normalize();
  const m1 = new THREE.Matrix4().makeBasis(x1, y1, new THREE.Vector3().crossVectors(x1, y1));
  const m2 = new THREE.Matrix4().makeBasis(x2, y2, new THREE.Vector3().crossVectors(x2, y2));
  const world = new THREE.Quaternion().setFromRotationMatrix(m2.multiply(m1.transpose()));
  const local = parent.clone().invert().multiply(world);
  return {
    upper: qEuler(local),
    lower: qEuler(bend),
    elbow: fd.clone().multiplyScalar(a).applyQuaternion(world).add(root),
    end: h.clone().applyQuaternion(world).add(root),
    reached,
    bend: phi * R2D,
  };
}

/**
 * Neck and head turned so the face looks along `dir` (character frame): yaw and pitch, the
 * head's own roll kept, `share` of the turn in the neck. Clamped to what a neck does.
 * Returns { neck, head } joint values.
 */
export function aimHead(joints, dir, share = 0.4) {
  const W = procWorld(joints);
  const base = W.chest; // the neck's parent
  const chestYaw = Math.atan2(new THREE.Vector3(0, 0, 1).applyQuaternion(base).x, new THREE.Vector3(0, 0, 1).applyQuaternion(base).z);
  let yaw = Math.atan2(dir.x, dir.z) - chestYaw;
  yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
  yaw = Math.max(-85 * D2R, Math.min(85 * D2R, yaw)) + chestYaw;
  const pitch = Math.max(-60 * D2R, Math.min(70 * D2R, -Math.asin(Math.max(-1, Math.min(1, dir.clone().normalize().y)))));
  _e.setFromQuaternion(W.head, 'YXZ');
  const roll = _e.z;
  const want = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
  const turn = want.clone().multiply(W.head.clone().invert()); // what the head turns by
  const neckW = new THREE.Quaternion().slerp(turn, share).multiply(W.neck);
  return { neck: qEuler(base.clone().invert().multiply(neckW)), head: qEuler(neckW.clone().invert().multiply(want)) };
}

// ---- the editor's parts -----------------------------------------------------------------------------

/** Body parts of the sliders: [key, label, sided]. A sided key gets 'L' / 'R'. */
export const POSE_PARTS = [
  ['hips', 'Hips', false], ['spine', 'Spine', false], ['chest', 'Chest', false], ['neck', 'Neck', false], ['head', 'Head', false],
  ['shoulder', 'Shoulders', true], ['upperArm', 'Upper arms', true], ['lowerArm', 'Lower arms', true], ['hand', 'Hands', true],
  ['upperLeg', 'Upper legs', true], ['lowerLeg', 'Lower legs', true], ['foot', 'Feet', true],
];

// Slider ranges in degrees for the left side (and the middle); the right side mirrors them.
const RANGES = {
  hips: [[-90, 90], [-90, 90], [-45, 45]],
  spine: [[-45, 80], [-60, 60], [-45, 45]],
  chest: [[-45, 60], [-60, 60], [-40, 40]],
  neck: [[-45, 60], [-70, 70], [-40, 40]],
  head: [[-60, 60], [-80, 80], [-45, 45]],
  shoulder: [[-30, 30], [-30, 30], [-20, 40]],
  upperArm: [[-180, 90], [-100, 100], [-40, 180]],
  lowerArm: [[-150, 0], [-90, 90], [0, 150]],
  hand: [[-80, 80], [-90, 90], [-40, 40]],
  upperLeg: [[-130, 50], [-50, 50], [-30, 90]],
  lowerLeg: [[0, 150], [-30, 30], [-15, 15]],
  foot: [[-45, 60], [-35, 35], [-25, 25]],
};
// What x, y and z do to each part, in words.
const AXES = {
  hips: ['Tilt forward', 'Turn', 'Lean right'], spine: ['Bow', 'Turn', 'Lean right'], chest: ['Bow', 'Turn', 'Lean right'],
  neck: ['Nod', 'Turn', 'Tilt right'], head: ['Nod', 'Turn', 'Tilt right'],
  shoulder: ['Forward / back', 'Turn', 'Shrug'], upperArm: ['Swing (- forward)', 'Twist', 'Out to the side'],
  lowerArm: ['Bend elbow', 'Swing', 'Bend sideways'], hand: ['Bend wrist', 'Twist', 'Tilt'],
  upperLeg: ['Lift (- forward)', 'Twist', 'Out to the side'], lowerLeg: ['Bend knee', 'Twist', 'Sideways'], foot: ['Toes down', 'Turn', 'Roll'],
};

/** Slider ranges [[lo, hi] x3] of a joint ('upperArmR'). */
export function jointRange(j) {
  const base = j.replace(/[LR]$/, '');
  const r = RANGES[base] ?? [[-180, 180], [-180, 180], [-180, 180]];
  if (!j.endsWith('R') || !/[a-z]R$/.test(j)) return r;
  return [r[0], [-r[1][1], -r[1][0]], [-r[2][1], -r[2][0]]];
}
/** Words for the three axes of a joint. */
export const jointAxes = (j) => AXES[j.replace(/[LR]$/, '')] ?? ['x', 'y', 'z'];

/** For prompts: how to write a pose. */
export const POSE_GUIDE = `pose = {"joints": {...}, "mask": "upper" | "full"} in the create_animation joint format (one keyframe, held), or {"preset": "${Object.keys(PRESETS).join('" | "')}"} (joints given with a preset override its joints). mask "upper" (arm and head poses) keeps the legs walking or idling under it; "full" holds the whole body (sit, kneel, statue) and wants behavior {"type":"none"}. pose null lets go.`;
