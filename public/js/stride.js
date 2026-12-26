// Stride matching: stops walking characters and animals from gliding.
// An in-place walk/run clip only looks right at one ground speed: the speed at which its
// planted feet travel backward under the body. naturalSpeed() measures that speed once per
// clip; matchSpeed() scales the action's playback rate to the speed the movement code uses,
// so planted feet stay put.
//
//   const clip = inPlace(findClip(inst.clips, 'walk'));
//   const action = inst.mixer.clipAction(clip).play();
//   const natural = naturalSpeed(inst.root, inst.mixer, clip); // m/s, or null
//   matchSpeed(action, natural, 1.4); // whenever the movement speed changes
//
// The same measurement also tells which way the body travels (the opposite of the planted
// feet), which profile.js uses to find a model's front. sampleClip() + analyzeStride() expose
// it with all details; calmTime() picks the frame of a walk cycle that looks most like standing.

import * as THREE from 'three';

const FOOT = /foot|toe|paw|hoof|ankle|heel/i;
// Rig helpers that only look like feet (IK targets, poles, roll controls, mechanism bones).
const HELPER = /pole|target|ctrl|control|helper|mch|pivot|roll|locator|(?:^|[^a-z])ik(?:[^a-z]|$)/i;
const HELPER_CASED = /IK/; // FootIK, IK_Foot

const MIN_SPEED = 0.1; // m/s; anything outside this range is treated as a failed measurement
const MAX_SPEED = 25;

// ---- clip names and measured roles ---------------------------------------------------------

/** A clip name as lowercase words: "BreakdanceStep-StandUp" -> "breakdance step stand up". */
export const nameWords = (name) =>
  String(name ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Whole words (or word stems), so "player" is no "lay", "white" no "hit", "soldier" no "die".
const ACTION = /(?:^| )(?:death|dead|dying|die[sd]?(?= |\d|$)|l(?:ie|ay)s?(?= |\d|$)|lying|laying|hit|attack|bite|biting|jump|fall|sleep|sit|roll|kick|punch|shoot|hurt|damage|stun|intimidat|bark|howl|roar|danc|breakdanc|salsa|emote|wave|waving|talk|pose|scratch|shake|shaking|pet(?= |\d|$)|petting|block|dodg|aim|reload|throw|spell|cast|interact|use(?= |\d|$)|pick ?up|cheer|eat|swim|fly(?= |\d|$)|flying|flap|glid|climb)/;
const TRANSITION = /(?:^| )(?:to|from|into|up|down|start|begin|stop|end|enter|exit|final|trans[a-z]*|turn[a-z]*|react[a-z]*|spawn)(?= |\d|$)|standup|getup|situp|sitdown/;

/** A name that says the clip is an action or a one-shot (attack, death, dance, sit...), not a gait or an idle. */
export const isActionName = (name) => ACTION.test(nameWords(name));
/** A name that says the clip leads from one state to another ("StandUp", "Idle_to_Walk", "Walk_Start", "TurnL"). */
export const isTransitionName = (name) => TRANSITION.test(nameWords(name));

/** Roles measured by profile.js, per clip object: { role: 'idle' | 'walk' | 'run' | 'other', best }. */
const measuredRoles = new WeakMap();
/** Records what a clip was measured to be (`best`: the profile's pick for that role). */
export function setClipRole(clip, role, best = false) {
  if (clip) measuredRoles.set(clip, { role, best });
}
/** The measured role of a clip ({ role, best }), or null if it was never measured. */
export function clipRole(clip) {
  return (clip && measuredRoles.get(clip)) || null;
}

// ---- stride -----------------------------------------------------------------------------------

/** Per clip: ground speed in the animated model's own units (before the instance's scale). */
const cache = new WeakMap();

/**
 * The ground speed (meters/second at the model's current scale) that `clip` is animated for,
 * or null if it cannot be measured (no feet found, or an implausible result).
 * `root` is the group from instantiateModel(), `mixer` its mixer, `clip` the in-place clip
 * that will be played. The pose is sampled on a temporary mixer bound to the same model:
 * the given mixer, its actions and the model's current pose are left as they were.
 * Measured once per clip (cached), then only rescaled for each instance.
 */
export function naturalSpeed(root, mixer, clip, { samples = 48 } = {}) {
  if (!root || !mixer || !clip) return null;
  if (!cache.has(clip)) {
    let native = null;
    try {
      native = measureStride(root, mixer, clip, { samples }).native;
    } catch (err) {
      console.warn('[stride] could not measure', clip.name, err);
    }
    cache.set(clip, native);
  }
  const native = cache.get(clip);
  if (native == null) return null;
  const speed = native * modelScale(root, mixer.getRoot());
  return speed >= MIN_SPEED && speed <= MAX_SPEED ? speed : null;
}

/** Forgets the measured stride of `clip` (its keys were rewritten, e.g. a character's legs changed). */
export function forgetStride(clip) {
  if (clip) cache.delete(clip);
}

/**
 * Plays `action` at the rate that makes its feet match `movementSpeed` (m/s):
 * timeScale = movementSpeed / naturalSpeed, clamped to [min, max] (default 0.5..2).
 * A null natural speed (clip could not be measured) leaves the time scale alone.
 * Returns the action.
 */
export function matchSpeed(action, naturalSpeed, movementSpeed, { min = 0.5, max = 2 } = {}) {
  if (!action || !(naturalSpeed > 0) || !Number.isFinite(movementSpeed)) return action;
  action.timeScale = Math.min(max, Math.max(min, Math.abs(movementSpeed) / naturalSpeed));
  return action;
}

/**
 * The measurement behind naturalSpeed(), uncached, with details for debugging:
 * { speed: m/s at the current scale or null, native: model units/s or null,
 *   feet: [bone names], legs: number of legs, intervals: stance samples used,
 *   rootMotion: m/s of root motion the clip still had, reason: why it failed (or null),
 *   and the extras listed at analyzeStride() }.
 */
export function measureStride(root, mixer, clip, { samples = 48 } = {}) {
  if (!(clip.duration > 0)) return failed('clip has no duration');
  return analyzeStride(sampleClip(root, mixer, clip, { samples }));
}

/**
 * Samples one cycle of `clip` on a temporary mixer bound to the model: the position of every
 * node at N+1 evenly spaced times (both ends included), in the frame of root's parent but in
 * the model's own units (divided by the instance scale), so results can be cached per clip.
 * The model's pose and its own mixer are left as they were.
 * `sampler` (optional): a spare AnimationMixer on the same model to reuse across clips, so
 * track bindings are resolved once (call sampler.uncacheRoot(mixer.getRoot()) when done).
 * Returns { nodes, px, py, pz (Float64Array per node), N, T, scale }.
 */
export function sampleClip(root, mixer, clip, { samples = 48, sampler = null } = {}) {
  const target = mixer.getRoot();
  const T = clip.duration;
  const N = Math.max(8, Math.round(samples));
  // Every node is sampled: the reference for leftover root motion (the feet's common
  // ancestor) can be a plain node such as the armature.
  const nodes = [];
  target.traverse((o) => nodes.push(o));
  root.updateWorldMatrix(true, false);
  const toFrame = root.matrix.clone().multiply(root.matrixWorld.clone().invert());
  const scale = modelScale(root, target);
  const px = nodes.map(() => new Float64Array(N + 1));
  const py = nodes.map(() => new Float64Array(N + 1));
  const pz = nodes.map(() => new Float64Array(N + 1));
  const v = new THREE.Vector3();
  const tmp = sampler ?? new THREE.AnimationMixer(target);
  const action = tmp.clipAction(clip);
  action.reset().play();
  try {
    for (let i = 0; i <= N; i++) {
      action.time = (i / N) * T;
      tmp.update(0);
      target.updateWorldMatrix(true, true);
      nodes.forEach((o, j) => {
        v.setFromMatrixPosition(o.matrixWorld).applyMatrix4(toFrame).divideScalar(scale);
        px[j][i] = v.x;
        py[j][i] = v.y;
        pz[j][i] = v.z;
      });
    }
  } finally {
    // Stopping the only action of the temporary mixer puts every bone back where it was.
    action.stop();
    if (!sampler) tmp.uncacheRoot(target);
    target.updateWorldMatrix(true, true);
    target.traverse((o) => o.isSkinnedMesh && o.skeleton.update());
  }
  return { nodes, px, py, pz, N, T, scale };
}

const failed = (reason, extra = {}) => ({ speed: null, native: null, feet: [], legs: 0, intervals: 0, rootMotion: 0, reason, ...extra });

/**
 * Foot bones of a sampled clip (indices into s.nodes), grouped into legs:
 * { feet, legs, lo, hi, H, boneIdx } or { reason } when there are none. Feet are bones that
 * come down near the ground and swing back and forth (by name, else the lowest leaf bones).
 */
export function footBones(s) {
  const { nodes, px, py, pz } = s;
  const boneIdx = nodes.map((o, j) => j).filter((j) => nodes[j].isBone);
  if (!boneIdx.length) return { reason: 'no bones' };
  const lo = py.map((ys) => Math.min(...ys));
  const hi = py.map((ys) => Math.max(...ys));
  const H = Math.max(...boneIdx.map((j) => hi[j])) - Math.min(...boneIdx.map((j) => lo[j]));
  if (!(H > 0)) return { reason: 'skeleton has no height' };

  const range = (a) => Math.max(...a) - Math.min(...a);
  const usable = (list, nearGround) => {
    if (!list.length) return [];
    const ground = Math.min(...list.map((j) => lo[j]));
    return list.filter((j) => lo[j] <= ground + nearGround * H && hi[j] - lo[j] >= 0.01 * H && Math.hypot(range(px[j]), range(pz[j])) > 0.03 * H);
  };
  const named = boneIdx.filter((j) => FOOT.test(nodes[j].name) && !HELPER.test(nodes[j].name) && !HELPER_CASED.test(nodes[j].name));
  let feet = usable(named, 0.25);
  if (!feet.length) feet = usable(boneIdx.filter((j) => !nodes[j].children.some((c) => c.isBone)), 0.1);
  if (!feet.length) return { reason: 'no foot bones', H, lo, hi, boneIdx };

  // Legs: foot bones grouped under their topmost foot ancestor (foot -> toe -> toe end).
  // Only bones near the leg's sole count as contact points (not a dog's hock, say).
  const byLeg = new Map();
  for (const j of feet) {
    let top = nodes[j];
    for (let o = top.parent; o; o = o.parent) if (feet.includes(nodes.indexOf(o))) top = o;
    if (!byLeg.has(top)) byLeg.set(top, []);
    byLeg.get(top).push(j);
  }
  const legs = [...byLeg.values()].map((leg) => {
    const sole = Math.min(...leg.map((j) => lo[j]));
    return leg.filter((j) => lo[j] <= sole + 0.06 * H);
  });
  return { feet, legs, lo, hi, H, boneIdx };
}

/**
 * Stride analysis of a sampleClip() result. Besides measureStride()'s fields:
 *   forward: {x, z} unit direction the body travels (opposite the planted feet), model frame
 *   axis: {x, z} walking axis; elongation: how clearly the feet swing along it (eigenvalue ratio)
 *   drift: {x, z} root motion over the clip, model units; H: skeleton height, model units
 *   agree: share of ground-contact samples that move the stance way (1 = all)
 *   duty: share of time a leg is in ground contact; stride: stance travel per leg / H
 *   ground: lowest contact point / H above the skeleton's lowest point
 *   share: stance samples of the least-used leg / those of the most-used leg (1 = all legs alike)
 *
 * Method: find foot bones (by name, else the lowest leaf bones) and group them into legs. In
 * each time step a leg's contact point is its bone closest to that bone's lowest height; if it
 * is (nearly) on the ground at both ends of the step, the step is a stance sample and its
 * horizontal speed along the walking axis is recorded. A planted foot slides backward under an
 * in-place body at the ground speed, so the answer is the median stance speed. Swing feet that
 * skim the ground move the other way and are dropped (the stance direction is the one most
 * low samples share).
 */
export function analyzeStride(s) {
  const { nodes, px, py, pz, N, T, scale } = s;
  if (!(T > 0)) return failed('clip has no duration');
  const f = footBones(s);
  if (!f.feet) return failed(f.reason, { H: f.H });
  const { feet, legs, lo, H, boneIdx } = f;

  // Remove whatever root motion the clip still has (the feet's common ancestor drifting over
  // the cycle), so the body stays in place and planted feet slide backward under it.
  const ref = nodes.indexOf(commonAncestor(feet.map((j) => nodes[j])));
  const dx = ref >= 0 ? px[ref][N] - px[ref][0] : 0;
  const dz = ref >= 0 ? pz[ref][N] - pz[ref][0] : 0;
  const hx = (j, i) => px[j][i] - (dx * i) / N;
  const hz = (j, i) => pz[j][i] - (dz * i) / N;

  // The walking axis: the direction the feet swing along (principal axis of their spread).
  let sxx = 0, sxz = 0, szz = 0;
  for (const j of feet) {
    let mx = 0, mz = 0;
    for (let i = 0; i < N; i++) (mx += hx(j, i)), (mz += hz(j, i));
    (mx /= N), (mz /= N);
    for (let i = 0; i < N; i++) {
      const a = hx(j, i) - mx, c = hz(j, i) - mz;
      (sxx += a * a), (sxz += a * c), (szz += c * c);
    }
  }
  const ang = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  const ax = Math.cos(ang), az = Math.sin(ang);
  const along = (j, i) => hx(j, i) * ax + hz(j, i) * az;
  const tr = sxx + szz, det = sxx * szz - sxz * sxz;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const elongation = (tr / 2 + disc) / Math.max(1e-12, tr / 2 - disc);

  // Stance samples: per time step and leg, the contact bone is on the ground at both ends.
  const dt = T / N;
  const ground = 0.02 * H;
  const clear = (j, i) => py[j][i] - lo[j];
  const speeds = [];
  const byLeg = legs.map(() => []);
  for (let i = 0; i < N; i++) {
    legs.forEach((leg, l) => {
      const j = leg.reduce((best, k) => (clear(k, i) < clear(best, i) ? k : best), leg[0]);
      if (Math.max(clear(j, i), clear(j, i + 1)) <= ground) {
        const v = (along(j, i + 1) - along(j, i)) / dt;
        speeds.push(v);
        byLeg[l].push(v);
      }
    });
  }
  const backward = Math.sign(median(speeds)) || 1;
  // Every leg takes its turn: the least-used leg's stance samples against the most-used one's.
  const turns = byLeg.map((list) => list.filter((v) => v * backward > 0 && Math.abs(v) * T > 1e-4 * H).length);
  const share = Math.max(...turns) > 0 ? Math.min(...turns) / Math.max(...turns) : 0;
  const stance = speeds.map((v) => v * backward).filter((v) => v > 0);
  const moving = speeds.filter((v) => Math.abs(v) * T > 1e-4 * H);
  const body = ref >= 0 ? boneIdx.filter((j) => isAncestor(nodes[ref], nodes[j])) : boneIdx;
  const bottom = Math.min(...(body.length ? body : boneIdx).map((j) => lo[j]));
  const contactLow = Math.min(...legs.flat().map((j) => lo[j]));
  const details = {
    feet: feet.map((j) => nodes[j].name),
    legs: legs.length,
    intervals: stance.length,
    rootMotion: (Math.hypot(dx, dz) / T) * scale,
    H,
    axis: { x: ax, z: az },
    elongation,
    forward: { x: -backward * ax, z: -backward * az },
    drift: { x: dx, z: dz },
    agree: moving.length ? moving.filter((v) => v * backward > 0).length / moving.length : 0,
    duty: speeds.length / (N * legs.length),
    share,
    scale,
    ground: (contactLow - bottom) / H,
  };
  if (stance.length < 3) return { ...failed('no stance phase found'), ...details };
  const native = median(stance);
  const speed = native * scale;
  details.stride = (native * T * details.duty) / H;
  const ok = speed >= MIN_SPEED && speed <= MAX_SPEED;
  return { speed: ok ? speed : null, native, ...details, reason: ok ? null : `implausible ${speed.toFixed(2)} m/s` };
}

/**
 * Root motion of a sampled clip: how far the body travels over the clip ({x, z} in model
 * units), taken from the feet's common ancestor, else the hips, else the top bone.
 */
export function rootDrift(s) {
  const { nodes, px, pz, N } = s;
  const f = footBones(s);
  let ref = f.feet ? commonAncestor(f.feet.map((j) => nodes[j])) : null;
  ref ??= nodes.find((o) => o.isBone && /hips?$|pelvis/i.test(o.name)) ?? nodes.find((o) => o.isBone) ?? null;
  const j = ref ? nodes.indexOf(ref) : -1;
  if (j < 0) return { x: 0, z: 0 };
  return { x: px[j][N] - px[j][0], z: pz[j][N] - pz[j][0] };
}

const calmCache = new WeakMap();
/**
 * For a walk cycle used as a standing pose: the time of the frame that looks most like
 * standing (the pose closest to the cycle's average, with every foot down). Works for any
 * number of legs and needs no bone names. Cached per clip; the model's pose is left alone.
 */
export function calmTime(root, mixer, clip) {
  if (!clip || !(clip.duration > 0) || !mixer) return 0;
  if (calmCache.has(clip)) return calmCache.get(clip);
  let best = 0;
  try {
    const s = sampleClip(root, mixer, clip, { samples: 24 });
    const { nodes, px, py, pz, N, T } = s;
    const f = footBones(s);
    const bones = nodes.map((o, j) => j).filter((j) => nodes[j].isBone);
    if (bones.length) {
      const H = f.H || 1;
      const mean = (a) => a.reduce((n, v, i) => (i < N ? n + v : n), 0) / N;
      const m = bones.map((j) => [mean(px[j]), mean(py[j]), mean(pz[j])]);
      let bestScore = Infinity;
      for (let i = 0; i < N; i++) {
        let d = 0;
        bones.forEach((j, k) => (d += (px[j][i] - m[k][0]) ** 2 + (py[j][i] - m[k][1]) ** 2 + (pz[j][i] - m[k][2]) ** 2));
        let score = d / bones.length / (H * H);
        // Every foot on the ground: a lifted foot reads as walking, not standing.
        for (const leg of f.legs ?? []) score += 4 * (Math.min(...leg.map((j) => py[j][i] - f.lo[j])) / H) ** 2 * 50;
        if (score < bestScore) (bestScore = score), (best = (i / N) * T);
      }
    }
  } catch (err) {
    console.warn('[stride] calm frame', clip.name, err);
  }
  calmCache.set(clip, best);
  return best;
}

/** Scale from the animated model's own units to root's parent frame (uniform scale). */
function modelScale(root, target) {
  let s = 1;
  for (let o = target; o; o = o.parent) {
    s *= Math.abs(o.scale.x);
    if (o === root) return s;
  }
  // root is not above the animated model: compare world scales instead
  const a = target.getWorldScale(new THREE.Vector3()).x;
  const b = root.parent ? root.parent.getWorldScale(new THREE.Vector3()).x : 1;
  return Math.abs(a / b);
}

function commonAncestor(objs) {
  for (let c = objs[0]; c; c = c.parent) if (objs.every((o) => isAncestor(c, o))) return c;
  return null;
}

function isAncestor(a, o) {
  for (; o; o = o.parent) if (o === a) return true;
  return false;
}

function median(list) {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}
