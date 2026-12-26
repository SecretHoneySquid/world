// Procedural animations: a tiny keyframe format the assistant (or anyone) can write by hand,
// compiled to a motion (anim-core.js) that plays on any humanoid rig. Shared by the browser
// (anims.js compiles and retargets) and the server (server/anims.js validates and stores).
//
//   {
//     "name": "wave", "description": "raises the right hand and waves",
//     "duration": 2.4, "loop": true,
//     "easing": "smooth",                       // default for all keyframes
//     "plant": "both",                          // which feet stay put: both | left | right | none
//     "ground": true,                           // the lowest body part rests on the ground
//     "mask": "upper",                          // optional: only the upper body plays, over the
//                                               // character's own animation (default: whole body)
//     "keyframes": [
//       { "t": 0,   "pose": { "upperArmR": [0, 0, -110], "lowerArmR": [0, 0, -40] } },
//       { "t": 0.6, "pose": { "lowerArmR": [0, 0, -85] }, "hips": [0, 0, 0], "easing": "smooth" },
//       ...
//     ]
//   }
//
// The figure: a person standing straight, arms hanging at the sides (palms to the thighs),
// facing +z. Axes: x = the character's LEFT, y = up, z = forward. Each joint's value is
// [x, y, z] in degrees, a rotation relative to its parent joint (0, 0, 0 = the standing pose):
//   x  pitch about the left axis:  + bows a spine / head forward; a hanging limb swings BACK
//      with + and FORWARD / up with - (upperArm x -90 points the arm forward, -180 straight up;
//      upperLeg x -90 lifts the thigh to horizontal); lowerLeg x + bends the knee; lowerArm x -
//      bends the elbow.
//   y  yaw about the up axis: + turns to the character's left. On a hanging limb it twists the
//      limb about its own length (hand y turns the palm).
//   z  roll about the forward axis: + leans a spine / head to the character's RIGHT; lifts the
//      LEFT arm or leg out to the side (upperArmL z 90 = horizontal); the RIGHT arm or leg goes
//      out with z -.
// Applied in the order z, then x, then y, about the parent's axes.
// Joints: hips (the pelvis, and everything with it), spine, chest, neck, head, shoulderL/R,
// upperArmL/R, lowerArmL/R, handL/R, upperLegL/R, lowerLegL/R, footL/R.
// A joint missing from a keyframe is interpolated between the keyframes that do set it (a
// joint never set stays at 0). Feet stay flat on the ground by themselves whatever the legs
// do; a foot value turns the foot away from flat (x + = toes down).
// "hips": [x, y, z] in metres (for a 1.75 m person) moves the whole body: y lifts it off the
// ground (a jump), x / z shift it. With "ground" the body's height is otherwise worked out from
// the legs (bend the knees and it squats; lift the thighs to horizontal and it sits on the
// ground), and with "plant" the planted feet stay where they are while the hips sway.

import * as THREE from 'three';
import { FPS, markPlants } from './anim-core.js';

export const PROC_JOINTS = ['hips', 'spine', 'chest', 'neck', 'head', 'shoulderL', 'shoulderR', 'upperArmL', 'upperArmR', 'lowerArmL', 'lowerArmR', 'handL', 'handR', 'upperLegL', 'upperLegR', 'lowerLegL', 'lowerLegR', 'footL', 'footR'];
// hold: the previous keyframe's pose stays until this one, which is then reached at once (a step).
export const EASINGS = ['smooth', 'linear', 'in', 'out', 'hold'];
const PLANTS = ['both', 'left', 'right', 'none'];
const MASKS = ['full', 'upper'];
export const PROC_LIMITS = { duration: [0.2, 30], keyframes: 60, hips: 3 };

const PARENT = {
  spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck',
  shoulderL: 'chest', shoulderR: 'chest', upperArmL: 'shoulderL', upperArmR: 'shoulderR',
  lowerArmL: 'upperArmL', lowerArmR: 'upperArmR', handL: 'lowerArmL', handR: 'lowerArmR',
  upperLegL: 'hips', upperLegR: 'hips', lowerLegL: 'upperLegL', lowerLegR: 'upperLegR', footL: 'lowerLegL', footR: 'lowerLegR',
};
// joint -> part name in a motion
const KEY = { hips: 'hips', spine: 'spine0', chest: 'spine1' };
const partKey = (j) => KEY[j] ?? j;

// The figure, in leg lengths (hip joint to ankle = 1). Heights are above standing-ankle level.
const HIP_HALF = 0.1, THIGH = 0.5, SHIN = 0.5;
const ARM_OUT = (8 * Math.PI) / 180; // arms hang a little away from the body
const LEG_M = 0.9; // metres per leg length, for "hips" offsets given in metres
// What may touch the ground and how far above ankle level its joint then is.
const SOLE = -0.09; // the ground, below the standing ankle

const JSON_SCHEMA_VEC = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
/** JSON schema of the format (the create_animation tool's input, minus what the server adds). */
export const PROC_SCHEMA = {
  name: { type: 'string', maxLength: 40, description: 'Short name, e.g. "twerk", "victory dance", "wipe brow".' },
  description: { type: 'string', maxLength: 200, description: 'What the body does, in a sentence (searchable later).' },
  duration: { type: 'number', minimum: PROC_LIMITS.duration[0], maximum: PROC_LIMITS.duration[1], description: 'Seconds.' },
  loop: { type: 'boolean', description: 'true: repeats seamlessly (the pose at the end eases back into the first keyframe). false: plays once (a gesture).' },
  easing: { type: 'string', enum: EASINGS, description: 'How poses blend between keyframes. smooth (default) suits almost everything; linear for mechanical or very fast motion.' },
  plant: { type: 'string', enum: PLANTS, description: 'Feet that stay where they are while the body moves: both (default), left, right, or none (the pelvis stays in place instead: kicks, jumps with moving legs).' },
  ground: { type: 'boolean', description: 'Default true: the body height follows the legs so the lowest part (feet, knees or seat) rests on the ground. false: the pelvis stays at standing height unless hips says otherwise.' },
  mask: { type: 'string', enum: MASKS, description: 'full (default): the clip moves the whole body. upper: only the spine, arms and head play, over whatever the character does with its legs (idle, walk): a gesture while walking.' },
  keyframes: {
    type: 'array',
    minItems: 1,
    maxItems: PROC_LIMITS.keyframes,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['t'],
      properties: {
        t: { type: 'number', minimum: 0, maximum: PROC_LIMITS.duration[1], description: 'Time in seconds, 0 to duration.' },
        pose: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(PROC_JOINTS.map((j) => [j, JSON_SCHEMA_VEC])),
          description: 'Joint rotations in degrees, [x, y, z] relative to the parent joint; only the joints this keyframe sets.',
        },
        hips: { ...JSON_SCHEMA_VEC, description: 'Whole-body offset in metres [x left, y up, z forward], e.g. [0, 0.3, 0] at the top of a jump.' },
        easing: { type: 'string', enum: EASINGS, description: 'Blend into this keyframe (overrides the clip easing). hold: the previous pose holds, then this one comes at once.' },
      },
    },
  },
};

/** The definition, checked and tidied (throws an Error that says what is wrong). */
export function checkProc(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('an animation is an object with duration and keyframes');
  const num = (v, lo, hi, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
    return Math.min(hi, Math.max(lo, v));
  };
  const duration = num(raw.duration, ...PROC_LIMITS.duration, 'duration');
  if (!Array.isArray(raw.keyframes) || !raw.keyframes.length) throw new Error('keyframes must be a list with at least one keyframe');
  if (raw.keyframes.length > PROC_LIMITS.keyframes) throw new Error(`at most ${PROC_LIMITS.keyframes} keyframes`);
  const pick = (v, list, what) => {
    if (v === undefined) return list[0];
    if (!list.includes(v)) throw new Error(`${what} must be one of ${list.join(', ')}`);
    return v;
  };
  const easing = pick(raw.easing, EASINGS, 'easing');
  const vec = (v, lim, what) => {
    if (!Array.isArray(v) || v.length !== 3) throw new Error(`${what} must be [x, y, z]`);
    return v.map((x) => +num(x, -lim, lim, what).toFixed(3));
  };
  const keyframes = raw.keyframes.map((k, i) => {
    if (!k || typeof k !== 'object') throw new Error(`keyframe ${i} must be an object`);
    const out = { t: +num(k.t, 0, duration, `keyframe ${i} t`).toFixed(4) };
    if (k.pose !== undefined) {
      if (!k.pose || typeof k.pose !== 'object' || Array.isArray(k.pose)) throw new Error(`keyframe ${i} pose must be an object of joints`);
      out.pose = {};
      for (const [j, v] of Object.entries(k.pose)) {
        if (!PROC_JOINTS.includes(j)) throw new Error(`unknown joint "${j}". Joints: ${PROC_JOINTS.join(', ')}`);
        out.pose[j] = vec(v, 720, `keyframe ${i} ${j}`);
      }
    }
    if (k.hips !== undefined) out.hips = vec(k.hips, PROC_LIMITS.hips, `keyframe ${i} hips`);
    if (k.easing !== undefined) out.easing = pick(k.easing, EASINGS, `keyframe ${i} easing`);
    return out;
  });
  keyframes.sort((a, b) => a.t - b.t);
  const out = { duration: +duration.toFixed(4), loop: raw.loop !== false, easing, plant: pick(raw.plant, PLANTS, 'plant'), ground: raw.ground !== false, keyframes };
  if (pick(raw.mask, MASKS, 'mask') === 'upper') out.mask = 'upper';
  if (typeof raw.name === 'string') out.name = raw.name.slice(0, 40);
  if (typeof raw.description === 'string') out.description = raw.description.slice(0, 200);
  return out;
}

export const EASE = {
  linear: (t) => t,
  smooth: (t) => t * t * (3 - 2 * t),
  in: (t) => t * t,
  out: (t) => 1 - (1 - t) * (1 - t),
  hold: () => 0,
};

/** One channel (a joint or "hips") over time: the keyframes that set it, interpolated. */
function track(def, get) {
  const keys = [];
  for (const k of def.keyframes) {
    const v = get(k);
    if (v) keys.push({ t: k.t, v, ease: EASE[k.easing ?? def.easing] });
  }
  if (!keys.length) return null;
  const D = def.duration;
  return (t, out) => {
    let a = null, b = null;
    for (const k of keys) {
      if (k.t <= t) a = k;
      else if (!b) b = k;
    }
    let ta = a?.t, tb = b?.t;
    if (def.loop && keys.length > 1) {
      // around the seam: from the last keyframe on to the first one again
      if (!a) (a = keys[keys.length - 1]), (ta = a.t - D);
      if (!b) (b = keys[0]), (tb = b.t + D);
    }
    if (!a) return out.set(b.v[0], b.v[1], b.v[2]);
    if (!b || tb - ta < 1e-6) return out.set(a.v[0], a.v[1], a.v[2]);
    const w = b.ease((t - ta) / (tb - ta));
    return out.set(a.v[0] + (b.v[0] - a.v[0]) * w, a.v[1] + (b.v[1] - a.v[1]) * w, a.v[2] + (b.v[2] - a.v[2]) * w);
  };
}

/**
 * The pose a checked definition has at time t (seconds): { pose: { joint: [x, y, z] } for every
 * joint some keyframe sets, hips: [x, y, z] | null } (the animation editor's "key from here").
 */
export function procPoseAt(def, t) {
  const v = new THREE.Vector3();
  const pose = {};
  for (const j of PROC_JOINTS) {
    const tr = track(def, (k) => k.pose?.[j]);
    if (tr) pose[j] = tr(t, v).toArray().map((n) => Math.round(n * 10) / 10 || 0);
  }
  const ht = track(def, (k) => k.hips);
  return { pose, hips: ht ? ht(t, v).toArray().map((n) => Math.round(n * 1000) / 1000 || 0) : null };
}

/**
 * The motion (anim-core.js) of a checked definition: every joint's world rotation relative to
 * the standing figure, the hips grounded and the feet planted as the definition asks.
 */
export function compileProc(def, fps = FPS) {
  const steps = Math.max(1, Math.round(def.duration * fps));
  const n = steps + 1;
  const joints = PROC_JOINTS.filter((j) => !/^shoulder/.test(j) || def.keyframes.some((k) => k.pose?.[j]));
  const tracks = Object.fromEntries(joints.map((j) => [j, track(def, (k) => k.pose?.[j])]));
  const hipsTrack = track(def, (k) => k.hips);
  const keys = joints.map(partKey);
  const times = new Float32Array(n);
  const deltas = Object.fromEntries(keys.map((k) => [k, new Float32Array(n * 4)]));
  const hips = new Float32Array(n * 3), footL = new Float32Array(n * 3), footR = new Float32Array(n * 3);

  const D2R = Math.PI / 180;
  const e = new THREE.Euler(), v = new THREE.Vector3(), tmp = new THREE.Vector3();
  const world = Object.fromEntries(joints.map((j) => [j, new THREE.Quaternion()]));
  const local = new THREE.Quaternion(), yaw = new THREE.Quaternion();
  const UP = new THREE.Vector3(0, 1, 0);
  const ankle = { L: new THREE.Vector3(), R: new THREE.Vector3() };
  const rest = { L: new THREE.Vector3(HIP_HALF, 0, 0), R: new THREE.Vector3(-HIP_HALF, 0, 0) }; // ankles in the standing pose (xz)
  for (let i = 0; i < n; i++) {
    const t = (times[i] = (i / steps) * def.duration);
    for (const j of joints) {
      const parent = PARENT[j] && (world[PARENT[j]] ?? world[PARENT[PARENT[j]]]); // (an unkeyed shoulder is skipped)
      if (/^foot/.test(j)) {
        // flat on the ground: only the leg's turn about the up axis carries over
        const shin = world[PARENT[j]];
        // (from the shin's left axis, which a bent knee does not move; a leg lifted far out
        // to the side has none, then from its forward axis)
        tmp.set(1, 0, 0).applyQuaternion(shin);
        if (Math.hypot(tmp.x, tmp.z) > 0.35) yaw.setFromAxisAngle(UP, Math.atan2(-tmp.z, tmp.x));
        else {
          tmp.set(0, 0, 1).applyQuaternion(shin);
          yaw.setFromAxisAngle(UP, Math.atan2(tmp.x, tmp.z));
        }
        world[j].copy(yaw);
      } else if (parent) world[j].copy(parent);
      else world[j].identity();
      if (tracks[j]) {
        tracks[j](t, v);
        local.setFromEuler(e.set(v.x * D2R, v.y * D2R, v.z * D2R, 'YXZ'));
        world[j].multiply(local);
      }
      world[j].toArray(deltas[partKey(j)], i * 4);
    }
    // The legs, from the midpoint of the hip joints (which is where the pelvis turns).
    let low = Infinity;
    for (const s of ['L', 'R']) {
      const a = ankle[s].set(s === 'L' ? HIP_HALF : -HIP_HALF, 0, 0).applyQuaternion(world.hips);
      const knee = tmp.set(0, -THIGH, 0).applyQuaternion(world['upperLeg' + s]).add(a);
      low = Math.min(low, knee.y + 1 - (SOLE + 0.06));
      a.copy(knee).add(tmp.set(0, -SHIN, 0).applyQuaternion(world['lowerLeg' + s]));
      low = Math.min(low, a.y + 1); // the ankle at standing-ankle level
      const foot = world['foot' + s];
      low = Math.min(low, a.y + tmp.set(0, -0.07, 0.17).applyQuaternion(foot).y + 1 + 0.07); // toes
      low = Math.min(low, a.y + tmp.set(0, -0.07, -0.06).applyQuaternion(foot).y + 1 + 0.07); // heel
    }
    low = Math.min(low, 1 - (SOLE + 0.12)); // the seat
    // `low` is how far the lowest point is above the ground with the pelvis at standing height.
    let y = def.ground ? 1 - low : 1;
    let x = 0, z = 0;
    if (def.plant !== 'none') {
      const use = def.plant === 'left' ? ['L'] : def.plant === 'right' ? ['R'] : ['L', 'R'];
      for (const s of use) {
        x += (rest[s].x - ankle[s].x) / use.length;
        z += (rest[s].z - ankle[s].z) / use.length;
      }
    }
    if (hipsTrack) {
      hipsTrack(t, v);
      x += v.x / LEG_M;
      y += v.y / LEG_M;
      z += v.z / LEG_M;
    }
    hips.set([x, y, z], i * 3);
    footL.set([x + ankle.L.x, y + ankle.L.y, z + ankle.L.z], i * 3);
    footR.set([x + ankle.R.x, y + ankle.R.y, z + ankle.R.z], i * 3);
  }

  // Reference pose: only the limbs have a set direction (a target's spine, feet, hands and head
  // keep their own rest shape).
  const dirs = {};
  for (const s of ['L', 'R']) {
    const out = s === 'L' ? Math.sin(ARM_OUT) : -Math.sin(ARM_OUT);
    dirs['upperArm' + s] = dirs['lowerArm' + s] = [out, -Math.cos(ARM_OUT), 0];
    dirs['upperLeg' + s] = dirs['lowerLeg' + s] = [0, -1, 0];
  }
  const motion = { fps, duration: def.duration, loop: def.loop, spine: 2, keys, dirs, times, deltas, hips, feet: { L: footL, R: footR, plant: null } };
  return markPlants(motion);
}

/** A short text of the format for prompts and error messages. */
export const PROC_GUIDE = `Figure: standing straight, arms hanging at the sides, facing +z. Axes: x = the character's left, y = up, z = forward. A joint value is [x, y, z] degrees relative to its parent joint; [0,0,0] is the standing pose.
- x (pitch): + bows the spine / head forward. A hanging limb swings BACK with + and FORWARD/up with -: upperArm x -90 = arm pointing forward, -180 = straight up; upperLeg x -90 = thigh horizontal in front. lowerLeg x + bends the knee (0 to 150). lowerArm x - bends the elbow forward (0 to -150).
- y (yaw): + turns to the character's left (hips, spine, chest, head). On a limb it twists it about its own length (handR y -90 turns the right palm forward on a raised arm).
- z (roll): + leans the spine / head to the character's right. upperArmL z + lifts the left arm out to the side (90 = horizontal, 170 = overhead); the right arm and leg go out with z - (upperArmR z -90). With an arm raised sideways, lowerArm z bends the elbow further up (L +, R -).
- Order: z, then x, then y, about the parent's axes. Joints: ${PROC_JOINTS.join(', ')}.
- A joint left out of a keyframe is interpolated between the keyframes that set it; a joint never set stays in the standing pose. Feet stay flat on the ground by themselves.
- The body height follows the legs (ground true): upperLeg x -70 with lowerLeg x 110 on both legs is a deep squat; upperLeg x -90 with lowerLeg x 0 sits on the ground. "hips": [x, y, z] metres moves the whole body (y 0.3 = a jump). plant: both feet stay put by default while the pelvis moves ("none" for kicks and leg swings).
- Loops: the first keyframe at t 0; the clip eases from the last keyframe back into the first, so do not repeat the first pose at the end unless you want a hold. Rhythm: 2 keyframes per beat (down, up). Fast shakes: 0.12-0.2 s apart.
- A keyframe's easing is how the motion arrives at it: smooth, linear, in (starts slow), out (ends slow), hold (the previous pose holds, then this one comes at once). "mask": "upper" plays only the spine, arms and head, over whatever the legs do (idle, walk). To make a clip faster or slower, scale every t and the duration by the same factor.`;

// The joint tree, the hanging arms' outward angle and metres per leg length, for held poses
// (posing.js: its forward kinematics and two-bone IK use the same figure).
export { PARENT as PROC_PARENT, ARM_OUT as PROC_ARM_OUT, LEG_M as PROC_LEG_M };
