// Face expressions for the parametric characters (FORMAT.md "expressions.bin").
//
// MakeHuman expresses a face with ~60 "pose units": rotations of the face bones of its
// "default" skeleton (jaw, lips, lids, brows, cheeks, tongue, eyes), one BVH frame each
// (poseunits/face-poseunits.bvh, names in face-poseunits.json). Our runtime rig is game_engine,
// which has no face bones, so each unit is baked here into vertex deltas: the default skeleton
// is posed on the base mesh and the mesh skinned with linear blend skinning (MakeHuman's
// default_weights.mhw), delta = posed - rest. The deltas are stored sparse and quantized like
// targets.bin; the runtime adds weighted sums of them before skinning, so the face still follows
// the head's animation.
//
// Conventions reproduced from MakeHuman (shared/skeleton.py, shared/bvh.py), re-implemented:
//  - joint position = mean of its vertices (the joint helper cubes) on the mesh;
//  - bone rest frame: Y along head -> tail, X from the normal of the bone's "rotation plane"
//    (three joints), Z = X x Y; origin at the head;
//  - a BVH frame's rotation is the bone's pose matrix in that rest frame:
//    poseGlobal = parent.poseGlobal * restRelative * pose, skin = poseGlobal * restGlobal^-1;
//  - this BVH is Z-up (auto-detected like MakeHuman does): offsets (x, y, z) -> (x, z, -y) and the
//    rotation channels follow (X -> x, Y -> -z, Z -> y), applied in file order.

import fs from 'node:fs';
import path from 'node:path';

// ---- small 4x4 rigid-matrix helpers (row-major) ---------------------------------------------

const I4 = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a, b) {
  const o = new Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[r * 4 + c] = a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c] + a[r * 4 + 3] * b[12 + c];
  return o;
}
/** Inverse of a rotation + translation matrix. */
function rigidInv(m) {
  const o = I4();
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 4 + c] = m[c * 4 + r];
  for (let r = 0; r < 3; r++) o[r * 4 + 3] = -(o[r * 4] * m[3] + o[r * 4 + 1] * m[7] + o[r * 4 + 2] * m[11]);
  return o;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
function rotAxis(axis, a) {
  const c = Math.cos(a), s = Math.sin(a);
  const m = I4();
  if (axis === 'x') (m[5] = c), (m[6] = -s), (m[9] = s), (m[10] = c);
  else if (axis === 'y') (m[0] = c), (m[2] = s), (m[8] = -s), (m[10] = c);
  else (m[0] = c), (m[1] = -s), (m[4] = s), (m[5] = c);
  return m;
}

// ---- BVH ------------------------------------------------------------------------------------

/** { joints: [{ name, parent, offset, channels, children }], frames: [[numbers]], frameTime } */
export function parseBvh(text) {
  const tok = text.split(/\s+/).filter(Boolean);
  let p = 0;
  const joints = [];
  const stack = [];
  let motion = -1;
  while (p < tok.length) {
    const t = tok[p++];
    if (t === 'ROOT' || t === 'JOINT') {
      const j = { name: tok[p++], parent: stack.length ? stack[stack.length - 1] : null, offset: [0, 0, 0], channels: [], children: [] };
      if (j.parent) j.parent.children.push(j);
      joints.push(j);
      stack.push(j);
    } else if (t === 'End') {
      p++; // "Site"
      stack.push({ name: '__end', parent: stack[stack.length - 1], offset: [0, 0, 0], channels: [], children: [], end: true });
    } else if (t === 'OFFSET') {
      stack[stack.length - 1].offset = [+tok[p], +tok[p + 1], +tok[p + 2]];
      p += 3;
    } else if (t === 'CHANNELS') {
      const n = +tok[p++];
      stack[stack.length - 1].channels = tok.slice(p, p + n);
      p += n;
    } else if (t === '}') stack.pop();
    else if (t === 'MOTION') {
      motion = p;
      break;
    }
  }
  if (motion < 0) throw new Error('BVH without MOTION');
  const nFrames = +tok[motion + 1]; // "Frames:" N
  const frameTime = +tok[motion + 4]; // "Frame" "Time:" t
  let q = motion + 5;
  const nCh = joints.reduce((s, j) => s + j.channels.length, 0);
  const frames = [];
  for (let f = 0; f < nFrames; f++) {
    frames.push(tok.slice(q, q + nCh).map(Number));
    q += nCh;
  }
  // Absolute rest positions, and MakeHuman's up-axis guess (bvh.py _autoGuessCoordinateSystem).
  const byName = new Map(joints.map((j) => [j.name, j]));
  let zUp = false;
  for (const name of ['lowerleg02.L', 'upperleg02.L', 'spine01', 'spine02', 'spine03', 'head']) {
    const j = byName.get(name);
    if (!j || !j.children.length) continue;
    const d = j.children[0].offset;
    zUp = Math.abs(d[2]) > Math.abs(d[1]);
    break;
  }
  return { joints, frames, frameTime, zUp };
}

/** Rotation matrix (4x4) of each joint at a frame, in MakeHuman's Y-up axes: Map(name -> m). */
export function bvhFrame(bvh, f) {
  const D = Math.PI / 180;
  const out = new Map();
  let k = 0;
  const row = bvh.frames[f];
  for (const j of bvh.joints) {
    let m = I4();
    for (const ch of j.channels) {
      const v = row[k++];
      if (!/rotation$/i.test(ch)) continue; // pose units: rotations only (MakeHuman loads them with allowTranslation "none")
      const a = ch[0].toUpperCase();
      let axis = a.toLowerCase(), ang = v * D;
      if (bvh.zUp && a === 'Y') (axis = 'z'), (ang = -ang);
      else if (bvh.zUp && a === 'Z') axis = 'y';
      m = mul(m, rotAxis(axis, ang)); // channels apply in file order: R = R(c0) R(c1) R(c2)
    }
    out.set(j.name, m);
  }
  return out;
}

// ---- the skeleton ----------------------------------------------------------------------------

/** MakeHuman default skeleton (.mhskel) on a mesh: bones in parent-first order with rest frames. */
export function restSkeleton(skel, pos) {
  const jointPos = (name) => {
    const vs = skel.joints[name];
    if (!vs?.length) throw new Error(`no joint ${name}`);
    const s = [0, 0, 0];
    for (const v of vs) for (let c = 0; c < 3; c++) s[c] += pos[v * 3 + c];
    return s.map((x) => x / vs.length);
  };
  const planeNormal = (name) => {
    const js = skel.planes?.[name];
    if (!js) return [0, 0, 0];
    const [p1, p2, p3] = js.map(jointPos);
    return norm(cross(norm(sub(p3, p2)), norm(sub(p2, p1))));
  };
  const names = Object.keys(skel.bones);
  const order = [];
  const seen = new Set();
  const visit = (n) => {
    if (seen.has(n)) return;
    const par = skel.bones[n].parent;
    if (par) visit(par);
    seen.add(n);
    order.push(n);
  };
  names.forEach(visit);
  const bones = new Map();
  for (const name of order) {
    const b = skel.bones[name];
    const head = jointPos(b.head), tail = jointPos(b.tail);
    let n = [0, 0, 0];
    const planes = Array.isArray(b.rotation_plane) ? b.rotation_plane : b.rotation_plane ? [b.rotation_plane] : [];
    let count = 0;
    for (const pl of planes) {
      const x = planeNormal(pl);
      if (Math.hypot(...x) > 1e-5) (n = [n[0] + x[0], n[1] + x[1], n[2] + x[2]]), count++;
    }
    n = count ? norm(n) : [0, 1, 0];
    const dir = norm(sub(tail, head));
    const z = norm(cross(n, dir));
    const x = norm(cross(dir, z));
    const rest = [x[0], dir[0], z[0], head[0], x[1], dir[1], z[1], head[1], x[2], dir[2], z[2], head[2], 0, 0, 0, 1];
    const parent = b.parent ? bones.get(b.parent) : null;
    bones.set(name, { name, parent, rest, restRel: parent ? mul(rigidInv(parent.rest), rest) : rest, restInv: rigidInv(rest) });
  }
  return bones;
}

/**
 * Skinning matrices (bone name -> 4x4) for BVH rotations (name -> 4x4 in world-aligned axes).
 * MakeHuman's Skeleton.setPose turns a BVH rotation R into the bone frame (Rest^-1 R Rest), and
 * skinning undoes the frame again, so a bone's skin matrix is its parent's times R about the
 * bone's head: the bone frames (rolls) cancel out.
 */
export function skinMatrices(bones, pose) {
  const out = new Map();
  for (const b of bones.values()) {
    const r = pose.get(b.name);
    const h = [b.rest[3], b.rest[7], b.rest[11]];
    let local = I4();
    if (r) {
      local = [...r];
      // T(h) R T(-h)
      for (let i = 0; i < 3; i++) local[i * 4 + 3] = h[i] - (r[i * 4] * h[0] + r[i * 4 + 1] * h[1] + r[i * 4 + 2] * h[2]);
    }
    out.set(b.name, b.parent ? mul(out.get(b.parent.name), local) : local);
  }
  return out;
}

// ---- unit metadata ---------------------------------------------------------------------------

/** Panel group, side and a readable label for a pose unit name. */
export function unitInfo(name) {
  const side = /^Left/.test(name) ? 'l' : /^Right/.test(name) ? 'r' : null;
  const rest = name.replace(/^(Left|Right)/, '');
  const group =
    /Brow/.test(name) ? 'brows'
      : /Lid/.test(name) ? 'eyelids'
        : /Eye/.test(name) ? 'eyes'
          : /Cheek/.test(name) ? 'cheeks'
            : /Nose|Nasolabial/.test(name) ? 'nose'
              : /Tongue/.test(name) ? 'tongue'
                : /Jaw|Chin/.test(name) ? 'jaw'
                  : /[lL]ip/.test(name) && !/Kiss/.test(name) ? 'lips'
                    : 'mouth';
  const words = rest.replace(/turn/g, 'Turn').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const label = `${words.charAt(0).toUpperCase()}${words.slice(1)}${side ? ` (${side === 'l' ? 'left' : 'right'})` : ''}`;
  return { side, group, label };
}

// ---- the bake ---------------------------------------------------------------------------------

/**
 * Bakes every pose unit into sparse deltas on the kept vertex layout.
 *  base: parsed hm08 (lib/mh.mjs parseObj); unit: MakeHuman units -> meters;
 *  mhToKept / mhToGl: the vertex layout of body.glb (build.mjs section 2);
 *  files: { skel, weights, bvh, units } paths.
 * Returns { units: [{ name, group, side, label, idx (gl), q (int16), scale, count, maxMm }], frames, bones }.
 */
export function bakeUnits({ base, unit, mhToKept, mhToGl, files, log = () => {} }) {
  const skel = JSON.parse(fs.readFileSync(files.skel, 'utf8'));
  const mhw = JSON.parse(fs.readFileSync(files.weights, 'utf8'));
  const names = JSON.parse(fs.readFileSync(files.units, 'utf8')).framemapping;
  const bvh = parseBvh(fs.readFileSync(files.bvh, 'utf8'));
  if (bvh.frames.length !== names.length) throw new Error(`face-poseunits.bvh has ${bvh.frames.length} frames for ${names.length} unit names`);
  const pos = base.v;
  const N = base.vertexCount;
  const bones = restSkeleton(skel, pos);

  // Weights per vertex: [[bone, w]], normalized.
  const vw = Array.from({ length: N }, () => []);
  for (const [bone, list] of Object.entries(mhw.weights)) {
    if (!bones.has(bone)) continue;
    for (const [v, w] of list) if (w > 0 && v < N) vw[v].push([bone, w]);
  }
  for (const list of vw) {
    const s = list.reduce((a, [, w]) => a + w, 0);
    if (s > 0) for (const e of list) e[1] /= s;
  }
  const lower = new Map([...bones.keys()].map((n) => [n.toLowerCase(), n]));
  const units = [];
  const delta = new Float64Array(N * 3);
  const glToMhLocal = new Map();
  for (let v = 0; v < N; v++) for (const g of mhToGl.get(v) ?? []) glToMhLocal.set(g, v);
  for (let f = 0; f < names.length; f++) {
    const name = names[f];
    if (name === 'Rest') continue;
    const raw = bvhFrame(bvh, f);
    const pose = new Map();
    const moved = [];
    for (const [jn, m] of raw) {
      const bn = bones.has(jn) ? jn : lower.get(jn.toLowerCase());
      if (!bn) continue;
      const angle = Math.acos(Math.max(-1, Math.min(1, (m[0] + m[5] + m[10] - 1) / 2)));
      if (angle < 1e-6) continue;
      pose.set(bn, m);
      moved.push(bn);
    }
    const S = skinMatrices(bones, pose);
    delta.fill(0);
    let maxD = 0;
    for (let v = 0; v < N; v++) {
      if (mhToKept[v] < 0) continue;
      const list = vw[v];
      if (!list.length) continue;
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      let px = 0, py = 0, pz = 0;
      for (const [b, w] of list) {
        const m = S.get(b);
        px += w * (m[0] * x + m[1] * y + m[2] * z + m[3]);
        py += w * (m[4] * x + m[5] * y + m[6] * z + m[7]);
        pz += w * (m[8] * x + m[9] * y + m[10] * z + m[11]);
      }
      const dx = (px - x) * unit, dy = (py - y) * unit, dz = (pz - z) * unit;
      if (Math.abs(dx) < 1e-5 && Math.abs(dy) < 1e-5 && Math.abs(dz) < 1e-5) continue; // under 0.01 mm
      delta[v * 3] = dx;
      delta[v * 3 + 1] = dy;
      delta[v * 3 + 2] = dz;
      maxD = Math.max(maxD, Math.abs(dx), Math.abs(dy), Math.abs(dz));
    }
    const gl = [];
    for (let v = 0; v < N; v++) {
      if (delta[v * 3] === 0 && delta[v * 3 + 1] === 0 && delta[v * 3 + 2] === 0) continue;
      for (const g of mhToGl.get(v) ?? []) gl.push(g);
    }
    gl.sort((a, b) => a - b);
    const scale = maxD / 32767 || 1e-9;
    const q = new Int16Array(gl.length * 3);
    gl.forEach((g, k) => {
      const v = glToMhLocal.get(g);
      for (let c = 0; c < 3; c++) q[k * 3 + c] = Math.round(delta[v * 3 + c] / scale);
    });
    // How far the eyes turn (degrees at weight 1): the runtime's eye "look at" uses these units.
    const eye = pose.get('eye.L') ?? pose.get('eye.R');
    const eyeDeg = eye ? +((Math.acos(Math.max(-1, Math.min(1, (eye[0] + eye[5] + eye[10] - 1) / 2))) * 180) / Math.PI).toFixed(2) : undefined;
    units.push({ name, ...unitInfo(name), bones: moved, idx: Uint32Array.from(gl), q, scale, count: gl.length, maxMm: +(maxD * 1000).toFixed(2), eyeDeg });
  }
  log(`expressions: ${units.length} pose units baked (${units.filter((u) => u.count).length} move the mesh), default skeleton ${bones.size} bones, BVH ${bvh.zUp ? 'Z-up' : 'Y-up'}`);
  return { units, bones };
}

/** MakeHuman's .mhpose expressions: [{ name, units: { unit: weight }, tags, license, author }]. */
export function readMhpose(dir, unitNames) {
  if (!dir || !fs.existsSync(dir)) return [];
  const known = new Set(unitNames);
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mhpose')).sort()) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const units = Object.fromEntries(Object.entries(j.unit_poses ?? {}).filter(([k, v]) => known.has(k) && Number.isFinite(v) && v !== 0).map(([k, v]) => [k, +(+v).toFixed(3)]));
      if (Object.keys(units).length) out.push({ name: f.replace(/\.mhpose$/, ''), units, tags: j.tags ?? [], header: j.license ?? null, author: j.author ?? null });
    } catch {
      /* not JSON */
    }
  }
  return out;
}

/** Writes expressions.bin (same layout as targets.bin) and returns the index for expressions.json. */
export function packUnits(units) {
  const parts = [];
  let offset = 0;
  const list = [];
  for (const u of units) {
    const bytes = u.idx.length * 4 + u.q.length * 2;
    const pad = (4 - (bytes % 4)) % 4;
    list.push({ name: u.name, group: u.group, side: u.side, label: u.label, offset, count: u.idx.length, scale: u.scale, maxMm: u.maxMm, ...(u.eyeDeg ? { eyeDeg: u.eyeDeg } : {}) });
    parts.push(Buffer.from(u.idx.buffer, u.idx.byteOffset, u.idx.byteLength), Buffer.from(u.q.buffer, u.q.byteOffset, u.q.byteLength), Buffer.alloc(pad));
    offset += bytes + pad;
  }
  return { bin: Buffer.concat(parts), list };
}

// ---- presets ----------------------------------------------------------------------------------

/** { LeftX: w, RightX: w } for a symmetric unit pair. */
const both = (unit, w) => ({ [`Left${unit}`]: w, [`Right${unit}`]: w });

/**
 * Named expressions as pose unit weights, written for this game (CC0): the everyday ones, then
 * the mature ones (mature: true; shown only in worlds with mature content on, and only on
 * characters 18 or older: character-limits.js expressionGate). MakeHuman's own 32 expressions
 * come after these (group "makehuman"). eyePitch (optional): degrees the eyeballs roll up beyond
 * the eye units (times the intensity), turned at runtime about each eye's center (character.js).
 */
export const PRESETS = [
  { name: 'neutral', label: 'Neutral', tags: ['calm', 'blank', 'normal'], units: {} },
  { name: 'happy', label: 'Happy', tags: ['glad', 'cheerful', 'joy'], units: { MouthLeftPullUp: 0.85, MouthRightPullUp: 0.85, ...both('CheekUp', 0.55), NasolabialDeepener: 0.3, ...both('LowerLidUp', 0.25), ...both('InnerBrowUp', 0.12) } },
  { name: 'smile', label: 'Smile', tags: ['friendly', 'pleased'], units: { MouthLeftPullUp: 0.7, MouthRightPullUp: 0.7, ...both('CheekUp', 0.3), NasolabialDeepener: 0.15, ...both('LowerLidUp', 0.1) } },
  { name: 'grin', label: 'Grin', tags: ['big smile', 'toothy'], units: { MouthLeftPullUp: 0.8, MouthRightPullUp: 0.8, UpperLipStretched: 0.45, lowerLipBackward: 0.3, ...both('CheekUp', 0.65), NasolabialDeepener: 0.5, ...both('LowerLidUp', 0.3), JawDrop: 0.08 } },
  { name: 'laugh', label: 'Laugh', tags: ['laughing', 'amused', 'lol'], units: { MouthLeftPullUp: 0.5, MouthRightPullUp: 0.5, UpperLipStretched: 0.55, lowerLipBackward: 0.25, NasolabialDeepener: 0.5, ...both('CheekUp', 0.7), ...both('LowerLidUp', 0.45), ...both('InnerBrowUp', 0.25), JawDropStretched: 0.7 } },
  { name: 'smirk', label: 'Smirk', tags: ['sly', 'smug'], units: { MouthLeftPullUp: 0.65, LeftCheekUp: 0.3, LeftLowerLidUp: 0.2, RightBrowDown: 0.15, MouthRightPullSide: 0.1 } },
  { name: 'sad', label: 'Sad', tags: ['unhappy', 'down', 'sorrow'], units: { ...both('InnerBrowUp', 0.6), MouthLeftPullDown: 0.55, MouthRightPullDown: 0.55, lowerLipUp: 0.3, ...both('UpperLidClosed', 0.18), ...both('EyeDown', 0.2) } },
  { name: 'cry', label: 'Crying', tags: ['tears', 'sobbing', 'weeping'], units: { ...both('InnerBrowUp', 0.7), NasolabialDeepener: 0.6, ...both('UpperLidClosed', 0.4), ...both('LowerLidUp', 0.6), MouthLeftPlatysma: 0.55, MouthRightPlatysma: 0.55, lowerLipDown: 0.25, JawDrop: 0.12 } },
  { name: 'angry', label: 'Angry', tags: ['mad', 'annoyed', 'cross'], units: { ...both('BrowDown', 0.75), NoseWrinkler: 0.45, UpperLipUp: 0.55, NasolabialDeepener: 0.55, ...both('CheekUp', 0.35), ...both('LowerLidUp', 0.4), MouthLeftPlatysma: 0.3, MouthRightPlatysma: 0.3, CheeksSuck: 0.2 } },
  { name: 'furious', label: 'Furious', tags: ['rage', 'shouting', 'yelling'], units: { ...both('BrowDown', 0.95), NoseWrinkler: 0.6, UpperLipUp: 0.8, NasolabialDeepener: 0.8, ...both('CheekUp', 0.5), ...both('LowerLidUp', 0.5), MouthLeftPlatysma: 0.6, MouthRightPlatysma: 0.6, JawDropStretched: 0.55, lowerLipDown: 0.4 } },
  { name: 'surprised', label: 'Surprised', tags: ['astonished', 'shocked', 'wow'], units: { ...both('InnerBrowUp', 0.6), ...both('OuterBrowUp', 0.6), ...both('UpperLidOpen', 0.65), JawDrop: 0.45, LipsKiss: 0.25 } },
  { name: 'scared', label: 'Scared', tags: ['afraid', 'fear', 'terrified', 'frightened'], units: { ...both('InnerBrowUp', 0.75), ...both('OuterBrowUp', 0.35), ...both('UpperLidOpen', 0.9), JawDropStretched: 0.35, MouthLeftPlatysma: 0.55, MouthRightPlatysma: 0.55, lowerLipDown: 0.25 } },
  { name: 'disgusted', label: 'Disgusted', tags: ['disgust', 'gross', 'yuck'], units: { NoseWrinkler: 0.55, UpperLipUp: 0.65, NasolabialDeepener: 0.8, ...both('BrowDown', 0.35), ...both('LowerLidUp', 0.3), LeftCheekUp: 0.65, RightCheekUp: 0.5, MouthLeftPlatysma: 0.5, MouthRightPlatysma: 0.6, lowerLipDown: 0.2 } },
  { name: 'thinking', label: 'Thinking', tags: ['pondering', 'hmm', 'wondering'], units: { LeftBrowDown: 0.3, RightOuterBrowUp: 0.45, RightInnerBrowUp: 0.2, ...both('EyeUp', 0.4), LeftEyeturnLeft: 0.35, RightEyeturnLeft: 0.35, lowerLipUp: 0.35, MouthRightPullSide: 0.25, MouthMoveRight: 0.2 } },
  { name: 'skeptical', label: 'Skeptical', tags: ['doubt', 'suspicious', 'unconvinced'], units: { RightOuterBrowUp: 0.65, LeftBrowDown: 0.35, LeftUpperLidClosed: 0.15, MouthLeftPullSide: 0.3, lowerLipUp: 0.25 } },
  { name: 'confused', label: 'Confused', tags: ['puzzled', 'what'], units: { LeftInnerBrowUp: 0.55, LeftOuterBrowUp: 0.3, RightBrowDown: 0.4, MouthMoveLeft: 0.3, lowerLipUp: 0.15, MouthRightPullDown: 0.2 } },
  { name: 'worried', label: 'Worried', tags: ['anxious', 'nervous', 'concerned'], units: { ...both('InnerBrowUp', 0.6), ...both('BrowDown', 0.1), MouthLeftPullDown: 0.3, MouthRightPullDown: 0.3, lowerLipUp: 0.25, ...both('UpperLidOpen', 0.15), CheeksSuck: 0.2 } },
  { name: 'determined', label: 'Determined', tags: ['focused', 'resolute'], units: { ...both('BrowDown', 0.45), lowerLipUp: 0.4, MouthLeftPullSide: 0.2, MouthRightPullSide: 0.2, NoseWrinkler: 0.1, ...both('LowerLidUp', 0.2) } },
  { name: 'pain', label: 'In pain', tags: ['hurt', 'ouch', 'wince'], units: { ...both('BrowDown', 0.4), ...both('InnerBrowUp', 0.35), ...both('UpperLidClosed', 0.55), ...both('LowerLidUp', 0.85), NoseWrinkler: 0.5, UpperLipUp: 0.6, MouthLeftPlatysma: 0.75, MouthRightPlatysma: 0.75, JawDrop: 0.15 } },
  { name: 'bored', label: 'Bored', tags: ['boredom', 'meh', 'tired'], units: { ...both('UpperLidClosed', 0.4), MouthLeftPullDown: 0.25, MouthRightPullDown: 0.25, lowerLipUp: 0.15, ...both('EyeUp', 0.1) } },
  { name: 'sleepy', label: 'Sleepy', tags: ['drowsy', 'tired', 'yawn'], units: { ...both('UpperLidClosed', 0.68), ...both('InnerBrowUp', 0.15), JawDrop: 0.08, ...both('EyeDown', 0.2) } },
  { name: 'asleep', label: 'Asleep', tags: ['sleeping', 'eyes closed'], units: { ...both('UpperLidClosed', 1), JawDrop: 0.06 } },
  { name: 'wink', label: 'Wink', tags: ['winking'], units: { LeftUpperLidClosed: 1, LeftLowerLidUp: 0.45, LeftCheekUp: 0.55, LeftBrowDown: 0.2, MouthLeftPullUp: 0.55, MouthRightPullUp: 0.25 } },
  { name: 'bliss', label: 'Bliss', tags: ['blissful', 'content', 'serene', 'relaxed'], units: { ...both('UpperLidClosed', 0.88), ...both('InnerBrowUp', 0.25), MouthLeftPullUp: 0.4, MouthRightPullUp: 0.4, ...both('CheekUp', 0.25), JawDrop: 0.16, lowerLipDown: 0.08 } },
  { name: 'kiss', label: 'Kiss', tags: ['kissing', 'pucker'], units: { LipsKiss: 1, UpperLipForward: 0.6, lowerLipForward: 0.6, ...both('UpperLidClosed', 0.35), ...both('InnerBrowUp', 0.15) } },
  { name: 'pout', label: 'Pout', tags: ['sulk', 'pouting'], units: { lowerLipForward: 0.7, lowerLipUp: 0.45, ...both('InnerBrowUp', 0.4), MouthLeftPullDown: 0.3, MouthRightPullDown: 0.3 } },
  { name: 'puffed', label: 'Puffed cheeks', tags: ['cheeks', 'holding breath'], units: { CheeksPump: 1, LipsKiss: 0.2, ...both('UpperLidOpen', 0.2) } },
  { name: 'tongue', label: 'Tongue out', tags: ['cheeky', 'teasing', 'raspberry'], units: { TongueOut: 0.85, JawDrop: 0.25, MouthLeftPullUp: 0.3, MouthRightPullUp: 0.3, LeftUpperLidClosed: 0.25, ...both('InnerBrowUp', 0.2) } },
  { name: 'shout', label: 'Shout', tags: ['shouting', 'yell', 'call out'], units: { JawDropStretched: 0.9, UpperLipUp: 0.35, ...both('BrowDown', 0.4), ...both('InnerBrowUp', 0.2), lowerLipDown: 0.35, NasolabialDeepener: 0.3 } },
  { name: 'ooh', label: 'Ooh', tags: ['o mouth', 'impressed'], units: { LipsKiss: 0.6, JawDrop: 0.35, ...both('InnerBrowUp', 0.35), ...both('OuterBrowUp', 0.25) } },
  // Mature (adults only, world setting). Built from the units: "pleasure" has no skin flush (the
  // units only move the face; a blush would need the skin's color).
  { name: 'pleasure', label: 'Pleasure', mature: true, tags: ['aroused', 'flushed', 'ecstasy'], units: { ...both('UpperLidClosed', 0.6), ...both('InnerBrowUp', 0.55), ...both('EyeUp', 0.25), JawDrop: 0.3, lowerLipDown: 0.28, MouthLeftPullUp: 0.22, MouthRightPullUp: 0.22, ...both('CheekUp', 0.2), NasolabialDeepener: 0.12 } },
  // ahegao: the eye units turn the eyes up only ~20 degrees, so eyePitch rolls them 8 more (irises
  // mostly under the lowered upper lids, a crescent showing). Lips stretched and pulled apart around
  // a wide-open jaw; the tongue out at full length and down over the lower lip (straight out, it
  // filled the whole opening and read as a round "O"), low enough to clear the upper teeth.
  { name: 'ahegao', label: 'Ahegao', mature: true, tags: ['eyes rolled up', 'tongue out'], eyePitch: 8, units: { ...both('EyeUp', 1), LeftEyeturnRight: 0.15, RightEyeturnLeft: 0.15, ...both('UpperLidClosed', 0.15), ...both('InnerBrowUp', 0.75), ...both('OuterBrowUp', 0.2), ...both('BrowDown', 0.12), JawDropStretched: 0.9, JawDrop: 0.1, UpperLipStretched: 0.45, UpperLipUp: 0.15, lowerLipDown: 0.45, MouthLeftPullSide: 0.2, MouthRightPullSide: 0.2, MouthLeftPullUp: 0.15, MouthRightPullUp: 0.15, TongueOut: 1, TongueDown: 0.5, TonguePointDown: 0.5, TongueUshape: 0.4, ...both('CheekUp', 0.3) } },
];

/**
 * Writes expressions.bin + expressions.json into outDir. units: bakeUnits().units; mhpose:
 * readMhpose(); meta: { vertexCount, sources }. Returns { bytes, presets, units }.
 */
export function writeExpressions(outDir, { units, mhpose = [], vertexCount, sources = [] }) {
  const { bin, list } = packUnits(units);
  const known = new Set(units.map((u) => u.name));
  const clean = (w) => Object.fromEntries(Object.entries(w).filter(([k, v]) => known.has(k) && v));
  const presets = [
    ...PRESETS.map((p) => ({ name: p.name, label: p.label, group: p.mature ? 'mature' : 'basic', ...(p.mature ? { mature: true } : {}), tags: p.tags, units: clean(p.units), ...(p.eyePitch ? { eyePitch: p.eyePitch } : {}), source: 'world (CC0)' })),
    ...mhpose.map((m) => ({ name: m.name, label: m.name.replace(/(\d+)$/, ' $1').replace(/^./, (c) => c.toUpperCase()), group: 'makehuman', tags: m.tags, units: clean(m.units), source: 'MakeHuman 1.1 expressions (CC0)' })),
  ];
  const json = {
    format: 'world-mh-expressions/1',
    units: 'meters',
    vertexCount,
    note: 'Face pose units of MakeHuman baked into body vertex deltas (LBS of the default skeleton on the base mesh). Layout of each unit in expressions.bin as in targets.bin: count x uint32 body vertex indices, then count x 3 x int16, delta = int16 * scale. A face = sum(weight * unit delta), added before skinning. Presets are unit weights.',
    poseUnits: list,
    presets,
    blink: { left: 'LeftUpperLidClosed', right: 'RightUpperLidClosed', openLeft: 'LeftUpperLidOpen', openRight: 'RightUpperLidOpen' },
    look: { left: ['LeftEyeturnLeft', 'RightEyeturnLeft'], right: ['LeftEyeturnRight', 'RightEyeturnRight'], up: ['LeftEyeUp', 'RightEyeUp'], down: ['LeftEyeDown', 'RightEyeDown'] },
    mature: { minAge: 18, presets: presets.filter((p) => p.mature).map((p) => p.name), note: 'Mature presets only in worlds with mature content on, and only on characters whose age is 18 or more (character-limits.js expressionGate).' },
    sources,
  };
  fs.writeFileSync(path.join(outDir, 'expressions.bin'), bin);
  fs.writeFileSync(path.join(outDir, 'expressions.json'), JSON.stringify(json, null, 1));
  return { bytes: bin.length, presets: presets.length, units: list.length, json };
}
