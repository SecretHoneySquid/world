// Animation core: humanoid rig mapping, rig-independent motions, and retargeting.
// Plain three.js maths with no DOM, so the browser (anims.js) and Node (tools/anims/import.mjs,
// server/anims.js) share it.
//
// A MOTION is a clip freed from its skeleton:
//   { fps, duration, loop, spine, keys: [part], dirs: { part: [x, y, z] },
//     times: Float32Array(n), deltas: { part: Float32Array(n * 4) }, hips: Float32Array(n * 3),
//     feet: null | { L: Float32Array(n * 3), R: Float32Array(n * 3), plant: Uint8Array(n) } }
// - parts are canonical names: hips, spine0.., neck, head, shoulderL, upperArmL, lowerArmL, handL,
//   upperLegL, lowerLegL, footL, toeL (and R), fingers (indexL1...).
// - deltas: per part, per frame, the change of world rotation away from the source's reference
//   pose, in the character frame (x = the character's left, y = up, z = forward).
// - dirs: where each part points in that reference pose (character frame). A target rig's rest
//   pose is first bent to point its bones the same way, so T-pose and A-pose rigs agree.
// - hips: the midpoint of the hip joints, in leg lengths, measured from the point under it at
//   standing-ankle height (so [0, 1, 0] is standing straight).
// - feet: the ankles in the same units, and which of them are planted (bit 0 left, bit 1 right).
//   With feet, retarget() keeps planted feet where they are on the target (no sliding, no
//   sinking) by moving the hips; without, the hips just follow the source (walk cycles).
//
// Motions come from GLB / BVH clips (sampleWorld + toMotion), from the per-clip files the
// importer writes (decodeMotion), or from procedural keyframes (anim-proc.js).

import * as THREE from 'three';

export const FPS = 30;

// ---- rig mapping ------------------------------------------------------------------

// Canonical parts. Sided parts get an 'L' / 'R' suffix; the spine is whatever chain links the
// hips to the neck; fingers are the chains under each hand.
const PARTS = [
  ['hips', /(hips?|pelvis)$/, false],
  ['neck', /neck(twist)?\d*$/, false], // (Character Creator: "NeckTwist01", "NeckTwist02")
  ['head', /head$/, false],
  ['shoulder', /(shoulder|clavicle|collar(bone)?)$/, true],
  ['lowerArm', /(forearm|lowerarm|lowarm|elbow)$/, true], // before upperArm: "lower_arm" ends in "arm"
  ['upperArm', /arm$/, true],
  ['hand', /(hand|wrist|palm)$/, true],
  ['upperLeg', /(upleg|upperleg|thigh)$/, true], // before lowerLeg: Mixamo's shin is "Leg"
  ['lowerLeg', /(leg|shin|calf|knee)$/, true],
  ['foot', /(foot|ankle)$/, true],
  ['toe', /(toebase|toes?|ball)$/, true],
];
// Which part each part hangs under (the parent's subtree must contain it).
const UNDER = { neck: 'hips', head: 'neck', upperArm: 'shoulder', lowerArm: 'upperArm', hand: 'lowerArm', lowerLeg: 'upperLeg', foot: 'lowerLeg', toe: 'foot' };
// (Hands may be missing on a rig whose forearms are its last arm bones: see mapRig.)
const REQUIRED = ['hips', 'head', 'upperArmL', 'lowerArmL', 'handL', 'upperLegL', 'lowerLegL', 'footL', 'upperArmR', 'lowerArmR', 'handR', 'upperLegR', 'lowerLegR', 'footR'];
const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
const FINGER_RE = /(thumb|index|middle|ring|pinky|little|mid)/; // "mid": Character Creator's middle finger

/** A bone name without exporter noise, split into [side|null, lowercase core]. */
function parseName(name) {
  let s = name.replace(/_\d+$/, ''); // Sketchfab appends the node index
  s = s.replace(/^.*?mixamorig\d*[:_]?/i, ''); // "mixamorig:Hips" (the loader drops the ':')
  s = s.replace(/^(DEF|ORG|MCH)[-_]/i, '');
  s = s.replace(/^CC_Base_/i, ''); // Reallusion Character Creator: "CC_Base_L_Thigh", "CC_Base_R_Upperarm"
  let low = s.toLowerCase();
  let m;
  // 3ds Max CAT: "Base HumanRThigh", "Base HumanLLegCalf", "Base HumanRArmForearm" (the side
  // letter leads, "Arm" / "Leg" may follow it); "Base HumanPelvis" has no side.
  if (/^base[ _]?human/.test(low)) {
    low = low.replace(/^base[ _]?human[ _]?/, '');
    if ((m = low.match(/^([lr])(?:arm|leg)? ?(thigh|calf|foot|collarbone|upperarm|forearm|palm)$/))) return [m[1].toUpperCase(), m[2]];
    return [null, low];
  }
  if ((m = low.match(/^(left|right)[_ .-]?(.+)$/))) return [m[1] === 'left' ? 'L' : 'R', m[2]];
  if ((m = low.match(/^(.+?)[_ .-]?(left|right)$/))) return [m[2] === 'left' ? 'L' : 'R', m[1]];
  if ((m = low.match(/^(.+)[_ .-]([lr])$/))) return [m[2].toUpperCase(), m[1]];
  if ((m = low.match(/^([lr])[_ .-](.+)$/))) return [m[1].toUpperCase(), m[2]];
  return [null, low];
}

function partOf(name) {
  const [side, core] = parseName(name);
  const flat = core.replace(/[_ .-]/g, '');
  const match = (sideOk, text) => {
    for (const [part, re, sided] of PARTS) if (sided === sideOk && re.test(text)) return part;
    return null;
  };
  if (side) {
    const p = match(true, flat);
    return p ? p + side : null;
  }
  const p = match(false, flat);
  if (p) return p;
  // Blender ".L" / ".R" suffixes lose their dot in three.js: "DEF-upper_arm.L" -> "upper_arml".
  const last = flat.slice(-1);
  if (last === 'l' || last === 'r') {
    const q = match(true, flat.slice(0, -1));
    if (q) return q + last.toUpperCase();
  }
  return null;
}

export const depthOf = (o) => {
  let d = 0;
  for (let p = o.parent; p; p = p.parent) d++;
  return d;
};
export const isAncestor = (a, o) => {
  for (let p = o?.parent; p; p = p.parent) if (p === a) return true;
  return false;
};

/**
 * Maps a skeleton's bones to canonical humanoid parts: { parts: { hips: bone, upperArmL: bone,
 * spine0: bone, indexL1: bone, ... }, family, missing: [...] }.
 * `names` ({ part: bone name }, a library's skeleton map) overrules what the bone names say.
 */
export function mapRig(root, names = null) {
  const bones = [];
  root.traverse((o) => o.isBone && bones.push(o));
  const forced = names ? new Map(Object.entries(names).map(([part, bone]) => [bone, part])) : null;
  const cands = {};
  for (const b of bones) {
    const p = forced?.get(b.name) ?? (forced && Object.hasOwn(names, partOf(b.name) ?? '') ? null : partOf(b.name));
    if (p) (cands[p] ??= []).push(b);
  }
  const parts = {};
  let looseFeet = null; // sides whose foot is not under its shin
  const pick = (key, under) => {
    const list = (cands[key] ?? []).filter((b) => !under || isAncestor(under, b));
    if (list.length) parts[key] = list.reduce((a, b) => (depthOf(b) < depthOf(a) ? b : a));
  };
  pick('hips');
  if (!parts.hips) {
    // No bone named hips or pelvis ("Root", "Main", "belly"...): the hips are the bone that the
    // head and both thighs hang under.
    const top = (key) => (cands[key] ?? []).reduce((a, b) => (!a || depthOf(b) < depthOf(a) ? b : a), null);
    const [head, legL, legR] = ['head', 'upperLegL', 'upperLegR'].map(top);
    if (head && legL && legR) {
      let c = head.parent;
      while (c && !(isAncestor(c, legL) && isAncestor(c, legR))) c = c.parent;
      // (Not a spine bone: on hunched creature rigs whose thighs hang from the spine the
      // library clips push the feet into the ground.)
      if (c?.isBone && !/spine|chest/i.test(c.name)) parts.hips = c;
    }
  }
  for (const key of ['neck', 'head']) pick(key, parts[UNDER[key]] ?? parts.hips);
  for (const side of ['L', 'R']) {
    pick('shoulder' + side, parts.hips);
    for (const key of ['upperArm', 'lowerArm', 'hand']) pick(key + side, parts[UNDER[key] + side] ?? parts.hips);
    pick('upperLeg' + side, parts.hips?.parent ?? parts.hips);
    pick('lowerLeg' + side, parts['upperLeg' + side]);
    pick('foot' + side, parts['lowerLeg' + side]);
    const shin = parts['lowerLeg' + side];
    if (shin && !parts['foot' + side] && parts.hips) {
      // Rigs exported with their IK setup: the shin ends without a foot, which hangs under an
      // IK bone outside the body instead. retarget() moves such a foot along with the leg.
      const loose = (cands['foot' + side] ?? []).filter((b) => !isAncestor(parts.hips, b));
      if (loose.length) {
        parts['foot' + side] = loose.reduce((a, b) => (depthOf(b) < depthOf(a) ? b : a));
        (looseFeet ??= []).push(side);
      }
    }
    pick('toe' + side, parts['foot' + side]);
  }
  // Spine: the bones between the hips and the neck (or head).
  const top = parts.neck ?? parts.head;
  const spine = [];
  if (top && parts.hips && isAncestor(parts.hips, top)) {
    for (let p = top.parent; p && p !== parts.hips; p = p.parent) if (p.isBone) spine.unshift(p);
  }
  spine.forEach((b, i) => (parts['spine' + i] = b));
  // Fingers: chains under each hand, named by finger; "end"/"tip" helper bones are dropped.
  for (const side of ['L', 'R']) {
    const hand = parts['hand' + side];
    if (!hand) continue;
    for (const child of hand.children) {
      const f = child.name.toLowerCase().match(FINGER_RE)?.[1];
      if (!f) continue;
      const finger = f === 'little' ? 'pinky' : f === 'mid' ? 'middle' : f;
      let seg = child;
      for (let i = 1; i <= 3 && seg && !/(end|tip|nub)/i.test(seg.name.replace(/^.*mixamorig/i, '')); i++) {
        parts[`${finger}${side}${i}`] ??= seg;
        seg = seg.children.find((c) => c.isBone && c.name.toLowerCase().includes(f));
      }
    }
  }
  // A bone map may name finger bones too (SOMA: a finger's first bone is its metacarpal).
  for (const [part, bone] of Object.entries(names ?? {})) {
    const b = /^(thumb|index|middle|ring|pinky)[LR][1-3]$/.test(part) && bones.find((x) => x.name === bone);
    if (b && parts['hand' + part.match(/[LR]/)[0]] && isAncestor(parts['hand' + part.match(/[LR]/)[0]], b)) parts[part] = b;
  }
  const all = bones.map((b) => b.name).join(' ');
  const family = /mixamorig/i.test(all) ? 'mixamo' : /(^| )DEF-/.test(all) ? 'rigify' : /(^| )rp_/.test(all) ? 'renderpeople' : bones.length ? 'generic' : 'none';
  // A rig without hand bones (the forearm is the last bone of the arm) is still a humanoid.
  const handless = (k) => /^hand[LR]$/.test(k) && parts['lowerArm' + k.slice(-1)] && !parts['lowerArm' + k.slice(-1)].children.some((c) => c.isBone);
  const missing = REQUIRED.filter((k) => !parts[k] && !handless(k));
  return { parts, family, spineLength: spine.length, missing, looseFeet };
}

// ---- rest poses -----------------------------------------------------------------------

const vec = (m) => new THREE.Vector3().setFromMatrixPosition(m);
const quat = (m) => {
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  m.decompose(p, q, s);
  return q;
};

/**
 * World matrices of every skinned bone in its bind pose (the pose the mesh was modeled in),
 * placed where the model's torso stands now. Exporters disagree on the space inverse bind
 * matrices live in (Z-up, synthetic root joints), so the bind pose is moved onto the current
 * pose by the frame of hips, head and thighs. Null if those bones are not skinned.
 */
function bindPose(root, P) {
  root.updateWorldMatrix(true, true);
  const raw = new Map(); // bone -> bind matrix in the skin's own space
  root.traverse((o) => {
    if (!o.isSkinnedMesh) return;
    o.skeleton.bones.forEach((b, i) => {
      if (b && !raw.has(b)) raw.set(b, new THREE.Matrix4().copy(o.skeleton.boneInverses[i]).invert());
    });
  });
  if (!['hips', 'head', 'upperLegL', 'upperLegR'].every((k) => raw.has(P[k]))) return null;
  const torso = (at) => {
    const hips = at('hips');
    const up = at('head').sub(hips);
    const len = up.length();
    up.normalize();
    const left = at('upperLegL').sub(at('upperLegR'));
    left.addScaledVector(up, -left.dot(up)).normalize();
    const fwd = new THREE.Vector3().crossVectors(left, up);
    return { m: new THREE.Matrix4().makeBasis(left, up, fwd).setPosition(hips), len };
  };
  const now = torso((k) => P[k].getWorldPosition(new THREE.Vector3()));
  const bind = torso((k) => vec(raw.get(P[k])));
  const k = now.len / bind.len;
  const place = now.m.clone().multiply(new THREE.Matrix4().makeScale(k, k, k)).multiply(bind.m.clone().invert());
  const world = new Map();
  for (const [b, m] of raw) world.set(b, place.clone().multiply(m));
  return world;
}

/** The current world matrices (fallback reference pose when the bind pose is unusable). */
function currentPose(root) {
  root.updateWorldMatrix(true, true);
  const world = new Map();
  root.traverse((o) => o.isBone && world.set(o, o.matrixWorld.clone()));
  return world;
}

/** Positions, rotations and character frame of the parts in one reference pose, or a reason it is no humanoid stance. */
function measurePose(rig, pose) {
  const P = rig.parts;
  const pos = {}, rot = {};
  for (const [k, b] of Object.entries(P)) {
    const m = pose.get(b) ?? b.matrixWorld;
    pos[k] = vec(m);
    rot[k] = quat(m);
  }
  const up = new THREE.Vector3(0, 1, 0);
  const left = pos.upperLegL.clone().sub(pos.upperLegR).add(pos.upperArmL.clone().sub(pos.upperArmR));
  left.addScaledVector(up, -left.dot(up));
  if (left.lengthSq() < 1e-12) return { reason: 'left and right overlap' };
  left.normalize();
  const fwd = new THREE.Vector3().crossVectors(left, up);
  const frame = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(left, up, fwd));
  // A humanoid stands upright with its legs down and its hands above its knees.
  const dir = (a, b) => pos[b].clone().sub(pos[a]).normalize();
  const reasons = [];
  if (dir('hips', 'head').dot(up) < 0.6) reasons.push('spine is not upright');
  for (const s of ['L', 'R']) {
    if (dir('upperLeg' + s, 'foot' + s).dot(up) > -0.6) reasons.push(`leg ${s} does not point down`);
    if ((pos['hand' + s] ?? pos['lowerArm' + s]).y < pos['lowerLeg' + s].y) reasons.push(`hand ${s} below the knee`);
  }
  return reasons.length ? { reason: reasons.join('; ') } : { pos, rot, frame, reason: null };
}

/**
 * Everything the retargeting needs about one rig in its reference pose (the bind pose, else
 * the current one): the part map, each part's world rotation and position, the direction each
 * part points (to its next part), the character frame (left / up / forward), the leg length.
 * ok: false (with a reason) if it is not a humanoid. `names`: see mapRig.
 */
export function describeRig(root, { names = null } = {}) {
  const rig = mapRig(root, names);
  if (rig.missing.length) return { ...rig, ok: false, reason: `missing ${rig.missing.join(', ')}` };
  const P = rig.parts;
  const bind = bindPose(root, P);
  let ref = bind ? measurePose(rig, bind) : { reason: 'no bind pose' };
  let reference = 'bind';
  if (ref.reason) {
    const cur = measurePose(rig, currentPose(root));
    if (cur.reason) return { ...rig, ok: false, reason: ref.reason };
    (ref = cur), (reference = 'current');
  }
  const { pos, rot, frame } = ref;
  const legLen = (s) => pos['upperLeg' + s].distanceTo(pos['lowerLeg' + s]) + pos['lowerLeg' + s].distanceTo(pos['foot' + s]);

  // Direction each part points in the bind pose (toward the next part down the chain).
  const next = {};
  const chain = ['hips', ...Array.from({ length: rig.spineLength }, (_, i) => 'spine' + i), 'neck', 'head'].filter((k) => P[k]);
  for (let i = 0; i < chain.length - 1; i++) next[chain[i]] = chain[i + 1];
  for (const s of ['L', 'R']) {
    const limbs = [['shoulder', 'upperArm', 'lowerArm', 'hand'], ['upperLeg', 'lowerLeg', 'foot', 'toe']];
    for (const limb of limbs) {
      const ks = limb.map((k) => k + s).filter((k) => P[k]);
      for (let i = 0; i < ks.length - 1; i++) next[ks[i]] = ks[i + 1];
    }
    if (P['middle' + s + '1']) next['hand' + s] = 'middle' + s + '1';
    for (const f of FINGERS) for (const i of [1, 2]) if (P[`${f}${s}${i}`] && P[`${f}${s}${i + 1}`]) next[`${f}${s}${i}`] = `${f}${s}${i + 1}`;
  }
  const dirs = {};
  for (const [k, n] of Object.entries(next)) {
    const d = pos[n].clone().sub(pos[k]);
    if (d.lengthSq() > 1e-12) dirs[k] = d.normalize();
  }
  const ankle = Math.min(pos.footL.y, pos.footR.y);
  const thighs = pos.upperLegL.clone().add(pos.upperLegR).multiplyScalar(0.5);
  return {
    ...rig,
    ok: true,
    reason: null,
    pos,
    rot,
    dirs,
    frame,
    reference,
    legLength: 0.5 * (legLen('L') + legLen('R')),
    thighs, // midpoint of the hip joints
    anchor: new THREE.Vector3(thighs.x, ankle, thighs.z), // under the hip joints, at ankle height
  };
}

/**
 * How high the ankles are above the soles (the lowest point of the mesh) in the current pose,
 * which should be the rest pose (T or A pose, feet flat). Null if that does not look right
 * (unless `raw`, for debugging).
 */
export function soleHeight(root, rig, raw = false) {
  root.updateWorldMatrix(true, true);
  root.traverse((o) => o.isSkinnedMesh && o.skeleton.update());
  const floor = new THREE.Box3().setFromObject(root, true).min.y;
  const ankle = Math.min(rig.parts.footL.getWorldPosition(new THREE.Vector3()).y, rig.parts.footR.getWorldPosition(new THREE.Vector3()).y);
  const h = ankle - floor;
  return raw || (h > 0 && h < 0.25 * rig.legLength) ? h : null;
}

// ---- sampling a clip into a motion ---------------------------------------------------------

/**
 * Plays `clip` on its own skeleton and records, per frame, the world rotation of every part,
 * the midpoint of the hip joints and both ankles (world space).
 * { times, duration, rot: { part: Float32Array(n * 4) }, mid, ankleL, ankleR: Float32Array(n * 3) }
 */
export function sampleWorld(root, rig, clip, fps = FPS) {
  const steps = Math.max(1, Math.round(clip.duration * fps));
  const n = steps + 1;
  const keys = Object.keys(rig.parts);
  const times = new Float32Array(n);
  const rot = Object.fromEntries(keys.map((k) => [k, new Float32Array(n * 4)]));
  const mid = new Float32Array(n * 3), ankleL = new Float32Array(n * 3), ankleR = new Float32Array(n * 3);
  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip).play();
  const q = new THREE.Quaternion(), a = new THREE.Vector3(), b = new THREE.Vector3();
  try {
    for (let i = 0; i < n; i++) {
      times[i] = (i / steps) * clip.duration;
      action.time = times[i];
      mixer.update(0);
      root.updateWorldMatrix(true, true);
      for (const k of keys) rig.parts[k].getWorldQuaternion(q).toArray(rot[k], i * 4);
      // the hip joints (not the hips bone, whose pivot height differs between rigs)
      rig.parts.upperLegL.getWorldPosition(a).add(rig.parts.upperLegR.getWorldPosition(b)).multiplyScalar(0.5).toArray(mid, i * 3);
      rig.parts.footL.getWorldPosition(a).toArray(ankleL, i * 3);
      rig.parts.footR.getWorldPosition(a).toArray(ankleR, i * 3);
    }
  } finally {
    action.stop();
    mixer.uncacheRoot(root);
  }
  return { times, duration: clip.duration, rot, mid, ankleL, ankleR };
}

/**
 * A motion from sampleWorld()'s recording: rotations become changes away from the rig's
 * reference pose in its character frame, positions are measured from `anchor` (world point
 * under the hip joints at standing-ankle height; default: the rig's own) in leg lengths.
 */
export function toMotion(raw, rig, { anchor = rig.anchor, loop = true, fps = FPS } = {}) {
  const keys = Object.keys(rig.parts);
  const n = raw.times.length;
  const frame = rig.frame, frameInv = rig.frame.clone().invert();
  const deltas = {};
  const q = new THREE.Quaternion(), d = new THREE.Quaternion();
  for (const k of keys) {
    const restInv = rig.rot[k].clone().invert();
    const out = (deltas[k] = new Float32Array(n * 4));
    for (let i = 0; i < n; i++) {
      // character-frame delta: frame^-1 * (world * rest^-1) * frame
      q.fromArray(raw.rot[k], i * 4);
      d.copy(frameInv).multiply(q.multiply(restInv)).multiply(frame).toArray(out, i * 4);
    }
  }
  const v = new THREE.Vector3();
  const place = (src) => {
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) v.fromArray(src, i * 3).sub(anchor).applyQuaternion(frameInv).divideScalar(rig.legLength).toArray(out, i * 3);
    return out;
  };
  const dirs = {};
  for (const [k, dir] of Object.entries(rig.dirs)) dirs[k] = dir.clone().applyQuaternion(frameInv).toArray();
  return {
    fps,
    duration: raw.duration,
    loop,
    spine: rig.spineLength,
    keys,
    dirs,
    times: raw.times.slice(),
    deltas,
    hips: place(raw.mid),
    feet: { L: place(raw.ankleL), R: place(raw.ankleR), plant: null },
  };
}

/** Removes the net horizontal travel over the clip (the movement code moves characters, not the clip). */
export function removeDrift(motion) {
  const n = motion.times.length, h = motion.hips;
  if (n < 2) return motion;
  const dx = h[(n - 1) * 3] - h[0], dz = h[(n - 1) * 3 + 2] - h[2];
  for (const arr of [h, motion.feet?.L, motion.feet?.R]) {
    if (!arr) continue;
    for (let i = 0; i < n; i++) {
      arr[i * 3] -= (dx * i) / (n - 1);
      arr[i * 3 + 2] -= (dz * i) / (n - 1);
    }
  }
  return motion;
}

/** Marks planted feet: an ankle that is near standing height and (almost) still. */
export function markPlants(motion, { speed = 0.3, height = 0.16 } = {}) {
  const f = motion.feet;
  if (!f) return motion;
  const n = motion.times.length;
  const plant = new Uint8Array(n);
  const dt = motion.duration / Math.max(1, n - 1) || 1 / FPS;
  [f.L, f.R].forEach((a, s) => {
    const still = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const j = Math.min(n - 1, i + 1), k = Math.max(0, i - 1);
      const v = Math.hypot(a[j * 3] - a[k * 3], a[j * 3 + 1] - a[k * 3 + 1], a[j * 3 + 2] - a[k * 3 + 2]) / Math.max(dt, (j - k) * dt);
      still[i] = v < speed && a[i * 3 + 1] < height ? 1 : 0;
    }
    // runs shorter than 3 frames are noise
    for (let i = 0; i < n; ) {
      let j = i;
      while (j < n && still[j] === still[i]) j++;
      if (still[i] && j - i >= Math.min(3, n)) for (let k = i; k < j; k++) plant[k] |= 1 << s;
      i = j;
    }
  });
  f.plant = plant;
  return motion;
}

/**
 * A copy whose last `seconds` ease into its first frame, so a one-shot clip can repeat
 * without a pop (the end pose is given up for it).
 */
export function loopBlend(motion, seconds = 0.35) {
  const n = motion.times.length;
  const span = Math.min(Math.round(seconds * motion.fps), Math.floor((n - 1) / 2));
  if (span < 1) return motion;
  const out = { ...motion, loop: true, deltas: {}, hips: motion.hips.slice(), feet: motion.feet ? { L: motion.feet.L.slice(), R: motion.feet.R.slice(), plant: motion.feet.plant?.slice() ?? null } : null };
  const a = new THREE.Quaternion(), b = new THREE.Quaternion();
  const w = (i) => {
    const t = (i - (n - 1 - span)) / span;
    return t <= 0 ? 0 : t * t * (3 - 2 * t);
  };
  for (const k of motion.keys) {
    const src = motion.deltas[k], dst = (out.deltas[k] = src.slice());
    b.fromArray(src, 0);
    for (let i = n - span; i < n; i++) a.fromArray(src, i * 4).slerp(b, w(i)).toArray(dst, i * 4);
  }
  for (const arr of [out.hips, out.feet?.L, out.feet?.R]) {
    if (!arr) continue;
    for (let i = n - span; i < n; i++) for (let c = 0; c < 3; c++) arr[i * 3 + c] += (arr[c] - arr[i * 3 + c]) * w(i);
  }
  return out;
}

// ---- per-clip files ---------------------------------------------------------------------------
//
// One motion, quantized: [u32 header bytes][header JSON, padded to 2 bytes][int16...][plant bytes].
// Rotations are int16 quaternions (unmoving parts stored once), hips and ankles int16 at the
// header's scale; every channel is delta-coded in time so that deflate (done by the caller)
// shrinks it well.

const HEADER = 1;

export function encodeMotion(m) {
  const n = m.times.length;
  const parts = [];
  const blocks = [];
  const prev = new THREE.Quaternion(), q = new THREE.Quaternion();
  for (const k of m.keys) {
    const src = m.deltas[k];
    const vals = new Int16Array(n * 4);
    let constant = true;
    for (let i = 0; i < n; i++) {
      q.fromArray(src, i * 4).normalize();
      if (i && prev.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
      prev.copy(q);
      const comp = [q.x, q.y, q.z, q.w];
      for (let c = 0; c < 4; c++) {
        const v = Math.round(Math.max(-1, Math.min(1, comp[c])) * 32767);
        vals[c * n + i] = v; // planar: all x, then y, z, w
        if (Math.abs(v - vals[c * n]) > 12) constant = false;
      }
    }
    parts.push([k, m.dirs[k] ? m.dirs[k].map((x) => +x.toFixed(4)) : null, constant ? 1 : 0]);
    if (constant) blocks.push(Int16Array.of(vals[0], vals[n], vals[2 * n], vals[3 * n]));
    else blocks.push(deltaCode(vals, n, 4));
  }
  const pos = [m.hips, ...(m.feet ? [m.feet.L, m.feet.R] : [])];
  let max = 1e-6;
  for (const a of pos) for (const v of a) max = Math.max(max, Math.abs(v));
  const scale = max / 32000;
  for (const a of pos) {
    const vals = new Int16Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) vals[c * n + i] = Math.round(a[i * 3 + c] / scale);
    blocks.push(deltaCode(vals, n, 3));
  }
  const header = { v: HEADER, fps: m.fps, n, duration: +m.duration.toFixed(5), loop: !!m.loop, spine: m.spine, parts, scale, feet: !!m.feet, plant: !!m.feet?.plant };
  let json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length % 2) json = new TextEncoder().encode(JSON.stringify(header) + ' ');
  const words = blocks.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(4 + json.length + words * 2 + (header.plant ? n : 0));
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  let o = 4 + json.length;
  for (const b of blocks) {
    out.set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), o);
    o += b.byteLength;
  }
  if (header.plant) out.set(m.feet.plant, o);
  return out;
}

function deltaCode(vals, n, comps) {
  const out = new Int16Array(vals.length);
  for (let c = 0; c < comps; c++) {
    out[c * n] = vals[c * n];
    for (let i = 1; i < n; i++) out[c * n + i] = vals[c * n + i] - vals[c * n + i - 1];
  }
  return out;
}

/** The motion in a per-clip file (already inflated): ArrayBuffer or Uint8Array. */
export function decodeMotion(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLen = view.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + jsonLen)));
  if (header.v !== HEADER) throw new Error(`clip file version ${header.v}`);
  const n = header.n;
  let o = 4 + jsonLen;
  const read = (count) => {
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) out[i] = view.getInt16(o + i * 2, true);
    o += count * 2;
    return out;
  };
  const planes = (comps) => {
    const v = read(n * comps);
    for (let c = 0; c < comps; c++) for (let i = 1; i < n; i++) v[c * n + i] += v[c * n + i - 1];
    return v;
  };
  const keys = [], dirs = {}, deltas = {};
  const q = new THREE.Quaternion();
  for (const [k, dir, constant] of header.parts) {
    keys.push(k);
    if (dir) dirs[k] = dir;
    const out = (deltas[k] = new Float32Array(n * 4));
    if (constant) {
      const v = read(4);
      q.set(v[0], v[1], v[2], v[3]).normalize();
      for (let i = 0; i < n; i++) q.toArray(out, i * 4);
    } else {
      const v = planes(4);
      for (let i = 0; i < n; i++) q.set(v[i], v[n + i], v[2 * n + i], v[3 * n + i]).normalize().toArray(out, i * 4);
    }
  }
  const position = () => {
    const v = planes(3), out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = v[c * n + i] * header.scale;
    return out;
  };
  const hips = position();
  const feet = header.feet ? { L: position(), R: position(), plant: null } : null;
  if (header.plant) feet.plant = bytes.slice(o, o + n);
  const times = new Float32Array(n);
  for (let i = 0; i < n; i++) times[i] = n > 1 ? (i / (n - 1)) * header.duration : 0;
  return { fps: header.fps, duration: header.duration, loop: header.loop, spine: header.spine, keys, dirs, times, deltas, hips, feet };
}

// ---- retargeting -------------------------------------------------------------------------------

/**
 * A target rig for retarget(), with no reference to its bones left: describeRig()'s numbers
 * plus, per part, the bone name and what sits between it and the root (so clips can be made
 * later, while the model is posed, animated or gone). Take it in the rest pose.
 */
export function snapshotTarget(rig, sceneRoot) {
  sceneRoot.updateWorldMatrix(true, true);
  const P = rig.parts;
  const keysOf = new Map();
  for (const [k, b] of Object.entries(P)) (keysOf.get(b) ?? keysOf.set(b, []).get(b)).push(k);
  const names = {}, depth = {}, chain = {}, parentWorld = {};
  for (const [k, bone] of Object.entries(P)) {
    names[k] = bone.name;
    depth[k] = depthOf(bone);
    chain[k] = [];
    for (let p = bone.parent; p; p = p.parent) chain[k].push({ keys: keysOf.get(p) ?? null, q: p.quaternion.clone() });
    parentWorld[k] = bone.parent ? bone.parent.getWorldQuaternion(new THREE.Quaternion()) : new THREE.Quaternion();
  }
  return {
    keys: Object.keys(P),
    names,
    depth,
    chain,
    parentWorld,
    spineLength: rig.spineLength,
    pos: rig.pos,
    rot: rig.rot,
    dirs: rig.dirs,
    frame: rig.frame,
    legLength: rig.legLength,
    thighs: rig.thighs,
    hipsParentInv: P.hips.parent ? P.hips.parent.matrixWorld.clone().invert() : new THREE.Matrix4(),
    thighsFollow: isAncestor(P.hips, P.upperLegL),
    loose: (rig.looseFeet ?? []).map((side) => ({ side, parentInv: P['foot' + side].parent.matrixWorld.clone().invert() })),
  };
}

// The hips' reference is bent like any part, so the bone points the way the source's does. But
// the hips -> first spine bone direction is where an exporter put the bones, not how the pelvis
// sits: MakeHuman's (and similar rigs') leans ~30 degrees back in a plain standing rest pose, so
// standing it upright tipped those pelvises ~30 degrees forward in every clip (a hollow back,
// hips flexed past what bodies do in squats). The target's lean back is limited to HIPS_LEAN
// (others keep theirs: forward-leaning or upright rigs, rest poses that are not upright).
// ?pelvisfix=0: the old bend, for comparisons.
const PELVIS_FIX = !/[?&]pelvisfix=0(&|$)/.test(globalThis.location?.search ?? '');
const HIPS_LEAN = (7 * Math.PI) / 180;

/** The target's hips direction for the bend (world), its backward lean limited (see PELVIS_FIX). */
function hipsDir(tgt) {
  const d = tgt.dirs.hips;
  if (!PELVIS_FIX) return d;
  const inv = tgt.frame.clone().invert();
  const a = d.clone().applyQuaternion(inv); // character frame: x left, y up, z forward
  const r = Math.hypot(a.y, a.z);
  if (!(a.y > 0.5) || Math.atan2(a.z, a.y) >= -HIPS_LEAN) return d;
  a.y = r * Math.cos(HIPS_LEAN);
  a.z = -r * Math.sin(HIPS_LEAN);
  return a.applyQuaternion(tgt.frame).normalize();
}

// Knees are hinges: the shin bends about the thigh's hinge axis (the thigh's left-right axis, as
// the rest pose has it), not sideways. Captured clips can carry tens of degrees of sideways knee
// bend (ordinary_dance_v3 bends the left knee ~50 degrees inward in its deep forward bends),
// which no knee does. The shin's angle out of the hinge plane is let through up to KNEE_SIDE
// (relaxed stances in library clips reach ~15) and eased in to KNEE_SIDE_MAX beyond; the knee
// swivels about the hip-ankle line to get there, so the ankle (and the foot) stay exactly where
// the clip puts them. ?kneefix=0: as captured, for comparisons.
const KNEE_FIX = !/[?&]kneefix=0(&|$)/.test(globalThis.location?.search ?? '');
const KNEE_SIDE = (16 * Math.PI) / 180;
const KNEE_SIDE_MAX = (20 * Math.PI) / 180;

/** One leg's hinge for limitKnee: the bones' keys, lengths, and the hinge in the bind pose (world). */
function kneeHinge(tgt, s, frameT) {
  const up = 'upperLeg' + s, lo = 'lowerLeg' + s, ft = 'foot' + s;
  if (!tgt.dirs[up] || !tgt.dirs[lo] || !tgt.pos[ft] || !tgt.rot[up] || !tgt.rot[lo]) return null;
  if ((tgt.loose ?? []).some((l) => l.side === s)) return null; // (a foot outside the leg chain)
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(frameT);
  const hinge = new THREE.Vector3().crossVectors(tgt.dirs[up], fwd);
  if (hinge.lengthSq() < 1e-6) return null;
  return {
    up, lo, hinge: hinge.normalize(),
    a: tgt.pos[lo].distanceTo(tgt.pos[up]), b: tgt.pos[ft].distanceTo(tgt.pos[lo]),
    upInv: tgt.rot[up].clone().invert(), loInv: tgt.rot[lo].clone().invert(),
  };
}

const _kq = new THREE.Quaternion(), _kr = new THREE.Quaternion();
const _kt = new THREE.Vector3(), _ks = new THREE.Vector3(), _kh = new THREE.Vector3(), _kD = new THREE.Vector3();
const _kc = new THREE.Vector3(), _kr0 = new THREE.Vector3(), _kK = new THREE.Vector3(), _kt2 = new THREE.Vector3(), _ks2 = new THREE.Vector3(), _kh2 = new THREE.Vector3();

/** The knee of one frame (world rotations) within its hinge (see KNEE_FIX); the ankle stays. */
function limitKnee(world, tgt, K) {
  const Wt = world[K.up], Ws = world[K.lo];
  if (!Wt || !Ws) return;
  // directions now: thigh, shin, the thigh's hinge
  _kq.copy(Wt).multiply(K.upInv);
  _kt.copy(tgt.dirs[K.up]).applyQuaternion(_kq);
  _kh.copy(K.hinge).applyQuaternion(_kq);
  _ks.copy(tgt.dirs[K.lo]).applyQuaternion(_kr.copy(Ws).multiply(K.loInv));
  const side = (t, s, h) => {
    _kh2.copy(h).addScaledVector(t, -h.dot(t));
    const l = _kh2.length();
    return l > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, s.dot(_kh2) / l))) : 0;
  };
  const off = side(_kt, _ks, _kh);
  const x = Math.abs(off) - KNEE_SIDE;
  if (x <= 0) return;
  const target = Math.sign(off) * (KNEE_SIDE + (KNEE_SIDE_MAX - KNEE_SIDE) * Math.tanh(x / (KNEE_SIDE_MAX - KNEE_SIDE)));
  // swivel the knee about the hip -> ankle line (the ankle stays): find the angle whose thigh
  // (turned the shortest way) holds the shin at `target` out of its hinge plane
  _kD.copy(_kt).multiplyScalar(K.a).addScaledVector(_ks, K.b);
  const dl = _kD.length();
  if (dl < 1e-6) return;
  const axis = _kD.clone().divideScalar(dl);
  _kc.copy(axis).multiplyScalar(_kt.dot(axis) * K.a);
  _kr0.copy(_kt).multiplyScalar(K.a).sub(_kc);
  if (_kr0.lengthSq() < 1e-10) return; // (a straight leg has no knee to swivel)
  const at = (psi) => {
    _kK.copy(_kr0).applyAxisAngle(axis, psi).add(_kc);
    _kt2.copy(_kK).divideScalar(K.a);
    _ks2.copy(_kD).sub(_kK).divideScalar(K.b);
    const h = _kh.clone().applyQuaternion(new THREE.Quaternion().setFromUnitVectors(_kt, _kt2));
    return side(_kt2, _ks2, h) - target;
  };
  // secant from no swivel, within +-80 degrees
  let p0 = 0, f0 = at(0), p1 = -Math.sign(f0) * 0.2, f1 = at(p1);
  for (let it = 0; it < 12 && Math.abs(f1) > 1e-4; it++) {
    if (Math.abs(f1 - f0) < 1e-9) break;
    const p2 = Math.max(-1.4, Math.min(1.4, p1 - (f1 * (p1 - p0)) / (f1 - f0)));
    (p0 = p1), (f0 = f1), (p1 = p2), (f1 = at(p2));
  }
  if (!(Math.abs(f1) < Math.abs(at(0)))) return;
  at(p1);
  world[K.up] = new THREE.Quaternion().setFromUnitVectors(_kt, _kt2).multiply(Wt);
  world[K.lo] = new THREE.Quaternion().setFromUnitVectors(_ks, _ks2.normalize()).multiply(Ws);
}

/**
 * The motion as an AnimationClip named `as` on the target rig (snapshotTarget). `base` is the
 * world point the hip joints stand over, at the target's ankle height above its floor.
 */
export function retarget(motion, tgt, as, base) {
  const frameT = tgt.frame, frameTInv = tgt.frame.clone().invert();
  const srcKeys = new Set(motion.keys);

  // Parts both have; the spine chains are matched by relative height.
  const map = {}; // target key -> source key
  for (const k of tgt.keys) if (!k.startsWith('spine') && srcKeys.has(k)) map[k] = k;
  const ns = motion.spine, nt = tgt.spineLength;
  for (let j = 0; j < nt && ns; j++) if (srcKeys.has('spine' + (Math.ceil(((j + 1) / nt) * ns) - 1))) map['spine' + j] = 'spine' + (Math.ceil(((j + 1) / nt) * ns) - 1);
  const order = Object.keys(map).sort((a, b) => tgt.depth[a] - tgt.depth[b]);

  // The nearest mapped part above each part, and the unanimated local rotations in between
  // (or the static parent's world rotation when there is none).
  const plan = order.map((k) => {
    const between = [];
    let anc = null;
    for (const link of tgt.chain[k]) {
      anc = link.keys?.find((x) => map[x]) ?? null;
      if (anc) break;
      between.unshift(link.q);
    }
    const fixed = new THREE.Quaternion();
    if (anc) for (const q of between) fixed.multiply(q);
    else fixed.copy(tgt.parentWorld[k]);
    return { k, anc, fixed };
  });

  // Target reference rotation per part: its bind rotation, bent so the bone points the way
  // the source's bone points in the source's reference pose. Parts without a direction (head,
  // finger tips, toes) are bent with the nearest part above them.
  const ref = {}, bend = {};
  const dir = new THREE.Vector3();
  for (const { k, anc } of plan) {
    const sd = motion.dirs[map[k]];
    let c = null;
    if (tgt.dirs[k] && sd) c = new THREE.Quaternion().setFromUnitVectors(k === 'hips' ? hipsDir(tgt) : tgt.dirs[k], dir.fromArray(sd).applyQuaternion(frameT).normalize());
    else if (anc) c = bend[anc];
    bend[k] = c ?? new THREE.Quaternion();
    ref[k] = bend[k].clone().multiply(tgt.rot[k]);
  }

  const n = motion.times.length;
  const values = Object.fromEntries(order.map((k) => [k, new Float32Array(n * 4)]));
  const hipsWorld = []; // the hips bone, world space, per frame
  const hipsRot = []; // its world rotation per frame (feet outside the leg chain need it)
  const legRot = { L: [], R: [] }; // [hips, thigh, shin] world rotations per frame, for the ankles
  // From the hips bone to the hip joints, in bind world space; it turns with the hips if the
  // thighs hang under them.
  const toThighs = tgt.thighs.clone().sub(tgt.pos.hips);
  const bindHipsInv = tgt.rot.hips.clone().invert();
  const needLegs = !!motion.feet?.plant || tgt.loose.length > 0;
  const world = {};
  const prev = {};
  const knees = KNEE_FIX ? ['L', 'R'].map((s) => kneeHinge(tgt, s, frameT)).filter(Boolean) : [];
  const d = new THREE.Quaternion(), local = new THREE.Quaternion(), parent = new THREE.Quaternion();
  for (let i = 0; i < n; i++) {
    // world = (delta, expressed in the target's frame) * ref
    for (const { k } of plan) {
      d.fromArray(motion.deltas[map[k]], i * 4);
      world[k] = frameT.clone().multiply(d).multiply(frameTInv).multiply(ref[k]);
    }
    for (const K of knees) limitKnee(world, tgt, K);
    for (const { k, anc, fixed } of plan) {
      if (anc) parent.copy(world[anc]).multiply(fixed);
      else parent.copy(fixed);
      local.copy(parent.invert().multiply(world[k])).normalize();
      if (prev[k] && prev[k].dot(local) < 0) local.set(-local.x, -local.y, -local.z, -local.w); // keep interpolation short
      (prev[k] ??= new THREE.Quaternion()).copy(local);
      local.toArray(values[k], i * 4);
    }
    const p = new THREE.Vector3().fromArray(motion.hips, i * 3).multiplyScalar(tgt.legLength).applyQuaternion(frameT).add(base);
    if (tgt.thighsFollow) p.sub(toThighs.clone().applyQuaternion(bindHipsInv).applyQuaternion(world.hips));
    else p.sub(toThighs);
    hipsWorld.push(p);
    if (needLegs) {
      hipsRot.push(world.hips.clone());
      for (const s of ['L', 'R']) legRot[s].push([world.hips.clone(), (world['upperLeg' + s] ?? world.hips).clone(), (world['lowerLeg' + s] ?? world['upperLeg' + s] ?? world.hips).clone()]);
    }
  }

  // The ankle of one leg in frame i: hips -> hip joint -> knee -> ankle, each bind offset
  // turned the way its bone has turned since the bind pose.
  const ankle = (side, i, out) => {
    out.copy(hipsWorld[i]);
    let from = 'hips';
    ['upperLeg' + side, 'lowerLeg' + side, 'foot' + side].forEach((k, j) => {
      const off = tgt.pos[k].clone().sub(tgt.pos[from]);
      if (j > 0 || tgt.thighsFollow) off.applyQuaternion(tgt.rot[from].clone().invert()).applyQuaternion(legRot[side][i][j]);
      out.add(off);
      from = k;
    });
    return out;
  };

  // Planted feet stay where they are, at the source's height above the ground: the hips take
  // up the difference (bodies differ in leg proportions and hip width, so copied rotations
  // alone let the feet slide and sink).
  if (motion.feet?.plant) {
    const f = motion.feet;
    const pin = { L: null, R: null };
    const c = new THREE.Vector3(), a = new THREE.Vector3(), sum = new THREE.Vector3();
    const fix = [];
    for (let i = 0; i < n; i++) {
      let count = 0;
      sum.set(0, 0, 0);
      for (const [s, bit] of [['L', 1], ['R', 2]]) {
        if (!(f.plant[i] & bit)) {
          pin[s] = null;
          continue;
        }
        ankle(s, i, a);
        pin[s] ??= { x: a.x + c.x, z: a.z + c.z };
        const y = base.y + f[s][i * 3 + 1] * tgt.legLength;
        sum.x += pin[s].x - a.x;
        sum.y += y - a.y;
        sum.z += pin[s].z - a.z;
        count++;
      }
      if (count) c.copy(sum).divideScalar(count);
      fix.push(c.clone());
    }
    if (motion.loop && n > 1) {
      const drift = fix[n - 1].clone().sub(fix[0]);
      fix.forEach((v, i) => v.addScaledVector(drift, -i / (n - 1)));
    }
    // a light smoothing takes the steps out of the hips where a pin starts or ends
    for (let pass = 0; pass < 2; pass++) {
      const copy = fix.map((v) => v.clone());
      for (let i = 0; i < n; i++) fix[i].copy(copy[i]).multiplyScalar(0.5).addScaledVector(copy[Math.max(0, i - 1)], 0.25).addScaledVector(copy[Math.min(n - 1, i + 1)], 0.25);
    }
    for (let i = 0; i < n; i++) hipsWorld[i].add(fix[i]);
  }

  const hipsPos = new Float32Array(n * 3);
  const loose = tgt.loose.map((l) => ({ ...l, values: new Float32Array(n * 3) }));
  const a = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    // Feet outside the leg chain follow the ankle.
    for (const l of loose) ankle(l.side, i, a).applyMatrix4(l.parentInv).toArray(l.values, i * 3);
    a.copy(hipsWorld[i]).applyMatrix4(tgt.hipsParentInv).toArray(hipsPos, i * 3);
  }
  const times = () => motion.times.slice();
  const tracks = order.map((k) => new THREE.QuaternionKeyframeTrack(`${tgt.names[k]}.quaternion`, times(), values[k]));
  tracks.push(new THREE.VectorKeyframeTrack(`${tgt.names.hips}.position`, times(), hipsPos));
  for (const l of loose) tracks.push(new THREE.VectorKeyframeTrack(`${tgt.names['foot' + l.side]}.position`, times(), l.values));
  return new THREE.AnimationClip(as, motion.duration, tracks);
}
