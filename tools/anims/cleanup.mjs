// Clean-up passes for motions that come from motion capture (public/js/anim-core.js motions):
// trim, face forward, find the ground, take out or keep the travel, find and close loops.
// All work in place on the motion's arrays and return the motion (or a new, shorter one).

import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const CORE = /^(hips|spine\d+|neck|head|upperArm[LR]|lowerArm[LR]|upperLeg[LR]|lowerLeg[LR])$/;
const positions = (m) => [m.hips, m.feet?.L, m.feet?.R].filter(Boolean);
const q1 = new THREE.Quaternion(), q2 = new THREE.Quaternion(), v1 = new THREE.Vector3();

/** Frames a..b (inclusive) as a motion of their own, starting at time 0. */
export function sliceMotion(m, a, b) {
  const n = b - a + 1;
  const out = { ...m, deltas: {}, times: new Float32Array(n), duration: (n - 1) / m.fps };
  for (let i = 0; i < n; i++) out.times[i] = i / m.fps;
  for (const k of m.keys) out.deltas[k] = m.deltas[k].slice(a * 4, (b + 1) * 4);
  out.hips = m.hips.slice(a * 3, (b + 1) * 3);
  out.feet = m.feet ? { L: m.feet.L.slice(a * 3, (b + 1) * 3), R: m.feet.R.slice(a * 3, (b + 1) * 3), plant: m.feet.plant ? m.feet.plant.slice(a, b + 1) : null } : null;
  return out;
}

/** Drops parts that carry no captured motion (CMU's finger stubs). */
export function dropParts(m, re) {
  for (const k of m.keys.filter((k) => re.test(k))) delete m.deltas[k], delete m.dirs[k];
  m.keys = m.keys.filter((k) => !re.test(k));
  return m;
}

/** Degrees between a part's rotation and the pelvis' in one frame (0 = as in the reference pose). */
function bentFromRest(m, k, i) {
  q1.fromArray(m.deltas.hips, i * 4).invert().multiply(q2.fromArray(m.deltas[k], i * 4));
  return (2 * Math.acos(Math.min(1, Math.abs(q1.w))) * 180) / Math.PI;
}

/**
 * Cuts the reference pose off both ends: mocap takes open (and often close) with the actor in
 * a T-pose. `first`: frames to drop at the start whatever they show (a conversion that adds
 * a T-pose frame).
 */
export function trimRest(m, { first = 0, degrees = 16, maxSeconds = 2 } = {}) {
  const n = m.times.length;
  const limbs = ['upperArmL', 'upperArmR', 'lowerArmL', 'lowerArmR', 'upperLegL', 'upperLegR'].filter((k) => m.deltas[k]);
  const resting = (i) => limbs.every((k) => bentFromRest(m, k, i) < degrees);
  const max = Math.round(maxSeconds * m.fps);
  let a = Math.min(first, n - 2);
  while (a < n - 2 && a < first + max && resting(a)) a++;
  let b = n - 1;
  while (b > a + 1 && b > n - 1 - max && resting(b)) b--;
  return a > 0 || b < n - 1 ? sliceMotion(m, a, b) : m;
}

/** Turns and moves the whole clip so that it starts over the origin, facing forward (+z). */
export function faceForward(m) {
  const n = m.times.length;
  // which way the pelvis' left side points in the first frame
  v1.set(1, 0, 0).applyQuaternion(q1.fromArray(m.deltas.hips, 0));
  if (Math.hypot(v1.x, v1.z) < 0.3) return m; // lying on its side: leave it
  const undo = new THREE.Quaternion().setFromAxisAngle(UP, -Math.atan2(-v1.z, v1.x));
  for (const k of m.keys) {
    const d = m.deltas[k];
    for (let i = 0; i < n; i++) q1.copy(undo).multiply(q2.fromArray(d, i * 4)).toArray(d, i * 4);
  }
  const x0 = m.hips[0], z0 = m.hips[2];
  for (const p of positions(m)) {
    for (let i = 0; i < n; i++) {
      v1.set(p[i * 3] - x0, p[i * 3 + 1], p[i * 3 + 2] - z0).applyQuaternion(undo).toArray(p, i * 3);
    }
  }
  return m;
}

/**
 * Heights become "above the standing ankle": the level the lower ankle rests at through the
 * clip (its 8th percentile), if that is a believable ankle height above the capture floor
 * (y = 0), else a typical one. Returns the level it used, in leg lengths.
 */
export function findGround(m) {
  const n = m.times.length;
  const low = [];
  for (let i = 0; i < n; i++) low.push(Math.min(m.feet.L[i * 3 + 1], m.feet.R[i * 3 + 1]));
  low.sort((a, b) => a - b);
  let level = low[Math.floor(n * 0.08)];
  if (!(level > 0.02 && level < 0.2)) level = 0.09;
  for (const p of positions(m)) for (let i = 0; i < n; i++) p[i * 3 + 1] -= level;
  return level;
}

/** How far the hips get from where they start, and where they end up (leg lengths, on the ground plane). */
export function travelOf(m) {
  const n = m.times.length, h = m.hips;
  let far = 0;
  for (let i = 0; i < n; i++) far = Math.max(far, Math.hypot(h[i * 3] - h[0], h[i * 3 + 2] - h[2]));
  return { far, net: Math.hypot(h[(n - 1) * 3] - h[0], h[(n - 1) * 3 + 2] - h[2]) };
}

/**
 * Takes the travel out of a clip but keeps its sway and steps: the hips' path, smoothed over
 * `seconds`, is subtracted (a walk becomes a walk on the spot, a walk-then-stop stays a
 * walk-then-stop). The game moves characters; clips do not.
 */
export function stayInPlace(m, seconds = 1) {
  const n = m.times.length;
  const half = Math.max(1, Math.round((seconds * m.fps) / 2));
  let sx = new Float64Array(n), sz = new Float64Array(n);
  for (let i = 0; i < n; i++) (sx[i] = m.hips[i * 3]), (sz[i] = m.hips[i * 3 + 2]);
  const box = (src) => {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) (s += src[j]), c++;
      out[i] = s / c;
    }
    return out;
  };
  for (let pass = 0; pass < 2; pass++) (sx = box(sx)), (sz = box(sz));
  const x0 = sx[0], z0 = sz[0];
  for (const p of positions(m)) {
    for (let i = 0; i < n; i++) {
      p[i * 3] -= sx[i] - x0;
      p[i * 3 + 2] -= sz[i] - z0;
    }
  }
  return m;
}

/**
 * Takes the jitter out of a motion captured from video: every rotation and position channel goes
 * through a Savitzky-Golay filter (a quadratic fitted over `window` frames around each frame),
 * which keeps the peaks of quick moves (a hip shake, a snapped arm) that an average flattens.
 */
export function smoothMotion(m, { window = 7 } = {}) {
  const n = m.times.length;
  const h = Math.floor(window / 2);
  if (h < 2 || n < 2 * h + 1) return m;
  const coef = [];
  for (let k = -h; k <= h; k++) coef.push((3 * (3 * h * h + 3 * h - 1) - 15 * k * k) / ((2 * h + 1) * (4 * h * h + 4 * h - 3)));
  const filter = (src, comps) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < comps; c++) {
        let s = 0;
        // the ends are mirrored around the first and last frame, which keeps their slope
        for (let k = -h; k <= h; k++) {
          const j = i + k;
          s += coef[k + h] * (j < 0 ? 2 * src[c] - src[-j * comps + c] : j >= n ? 2 * src[(n - 1) * comps + c] - src[(2 * (n - 1) - j) * comps + c] : src[j * comps + c]);
        }
        out[i * comps + c] = s;
      }
    }
    return out;
  };
  for (const k of m.keys) {
    const d = m.deltas[k];
    // one hemisphere throughout, so neighbouring quaternions can be averaged
    for (let i = 1; i < n; i++) {
      if (d[i * 4] * d[i * 4 - 4] + d[i * 4 + 1] * d[i * 4 - 3] + d[i * 4 + 2] * d[i * 4 - 2] + d[i * 4 + 3] * d[i * 4 - 1] < 0) for (let c = 0; c < 4; c++) d[i * 4 + c] = -d[i * 4 + c];
    }
    const s = filter(d, 4);
    for (let i = 0; i < n; i++) q1.fromArray(s, i * 4).normalize().toArray(s, i * 4);
    m.deltas[k] = s;
  }
  m.hips = filter(m.hips, 3);
  if (m.feet) m.feet = { L: filter(m.feet.L, 3), R: filter(m.feet.R, 3), plant: m.feet.plant };
  return m;
}

/** Moves the clip on the ground plane so that the hips are over the origin on average. */
export function centreMotion(m) {
  const n = m.times.length;
  let x = 0, z = 0;
  for (let i = 0; i < n; i++) (x += m.hips[i * 3]), (z += m.hips[i * 3 + 2]);
  (x /= n), (z /= n);
  for (const p of positions(m)) for (let i = 0; i < n; i++) (p[i * 3] -= x), (p[i * 3 + 2] -= z);
  return m;
}

/** How different two frames are: mean degrees between the main joints, plus the hips' height. */
export function poseDistance(m, i, j, keys = m.keys.filter((k) => CORE.test(k))) {
  let sum = 0;
  for (const k of keys) {
    const d = m.deltas[k];
    const dot = Math.abs(d[i * 4] * d[j * 4] + d[i * 4 + 1] * d[j * 4 + 1] + d[i * 4 + 2] * d[j * 4 + 2] + d[i * 4 + 3] * d[j * 4 + 3]);
    sum += 2 * Math.acos(Math.min(1, dot));
  }
  return ((sum / keys.length) * 180) / Math.PI + 100 * Math.abs(m.hips[i * 3 + 1] - m.hips[j * 3 + 1]);
}

/** True if the clip ends about where and how it began (it can repeat). */
export function looksLooping(m, degrees = 12) {
  const n = m.times.length;
  return n > 8 && poseDistance(m, 0, n - 1) < degrees && travelOf(m).net < 0.25;
}

/**
 * One repeat of a cyclic motion (a stride of a walk): the pair of frames a..b, 0.6 to 4 s
 * apart, whose poses and the poses just after them agree best. Null if nothing agrees within
 * `degrees`.
 */
export function findCycle(m, { min = 0.6, max = 4, degrees = 9 } = {}) {
  const n = m.times.length;
  const keys = m.keys.filter((k) => CORE.test(k));
  const lo = Math.round(min * m.fps), hi = Math.round(max * m.fps);
  if (n < lo + 6) return null;
  let best = null;
  // not in the first or last moments of a take (starting up, slowing down)
  const from = Math.min(Math.round(0.15 * n), n - lo - 4), to = n - 4;
  for (let a = from; a + lo < to; a++) {
    for (let b = a + lo; b <= Math.min(to, a + hi); b++) {
      const c0 = poseDistance(m, a, b, keys);
      if (best && c0 > best.cost * 1.5) continue;
      const cost = (c0 + poseDistance(m, a + 3, b + 3, keys)) / 2;
      if (!best || cost < best.cost) best = { a, b, cost };
    }
  }
  return best && best.cost < degrees ? best : null;
}

/** Makes the last frame equal the first by spreading the difference over the last `seconds`. */
export function closeLoop(m, seconds = 0.3) {
  const n = m.times.length;
  const span = Math.max(1, Math.min(Math.round(seconds * m.fps), Math.floor((n - 1) / 2)));
  const w = (i) => {
    const t = Math.max(0, (i - (n - 1 - span)) / span);
    return t * t * (3 - 2 * t);
  };
  const id = new THREE.Quaternion();
  const fix = new THREE.Quaternion();
  for (const k of m.keys) {
    const d = m.deltas[k];
    // fix * end = start
    fix.fromArray(d, 0).multiply(q1.fromArray(d, (n - 1) * 4).invert());
    for (let i = n - 1 - span; i < n; i++) q1.copy(id).slerp(fix, w(i)).multiply(q2.fromArray(d, i * 4)).toArray(d, i * 4);
  }
  for (const p of positions(m)) {
    const end = [p[(n - 1) * 3], p[(n - 1) * 3 + 1], p[(n - 1) * 3 + 2]];
    for (let i = n - 1 - span; i < n; i++) for (let c = 0; c < 3; c++) p[i * 3 + c] += (p[c] - end[c]) * w(i);
  }
  m.loop = true;
  return m;
}
