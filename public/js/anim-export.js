// Animation files: for other tools (BVH, glTF), and the game's own file to bring a clip back
// (the focus panel's Download and Import, anim-lib.js). No DOM: Node tests use it too.
//
//   toBVH(motion)                 a BVH on a standard humanoid skeleton (below): Blender,
//                                 MotionBuilder, Unreal / Unity through their BVH importers
//   await toGLB(motion, opts)     a .glb: the same skeleton with a simple skinned stick figure,
//                                 and the animation (three's GLTFExporter); credits inside
//   await gameFile(info)          the game's own file (.anim.json): the motion (anim-core.js
//                                 encodeMotion, deflated, base64), keys of a procedural clip,
//                                 and where it came from
//   await readGameFile(bytes)     { file, packed } of a .anim.json or of a .zip holding one
//   creditsText(info)             the text file that goes with them
//   await zipFiles(files)         one .zip of several files
//
// The standard skeleton: Mixamo's bone names (Hips, Spine, Spine1, Spine2, Neck, Head,
// LeftShoulder, LeftArm, LeftForeArm, LeftHand, LeftHandIndex1..., LeftUpLeg, LeftLeg, LeftFoot,
// LeftToeBase), in a T-pose, 1.74 m tall, Y up, facing +Z (its left is +X). A motion is put on it
// the way it is put on any character in the game (anim-core.js retarget), so the file shows what
// the game plays. BVH: centimetres, 30 frames a second, rotation channels Z X Y.

import * as THREE from 'three';
import { describeRig, snapshotTarget, retarget, encodeMotion, decodeMotion } from './anim-core.js';

export const FORMAT = 'world-animation';
const VERSION = 1;

// ---- the standard skeleton -------------------------------------------------------------------------

/** [name, parent, offset from the parent in cm: x = the character's left, y = up, z = forward]. */
function sideBones(S, s) {
  const finger = (f, base, segs) => segs.map((o, i) => [`${S}Hand${f}${i + 1}`, i ? `${S}Hand${f}${i}` : `${S}Hand`, i ? [o[0] * s, o[1], o[2]] : [base[0] * s, base[1], base[2]]]);
  return [
    [`${S}Shoulder`, 'Spine2', [4 * s, 11, 0]],
    [`${S}Arm`, `${S}Shoulder`, [12 * s, 0, 0]],
    [`${S}ForeArm`, `${S}Arm`, [27 * s, 0, 0]],
    [`${S}Hand`, `${S}ForeArm`, [25 * s, 0, 0]],
    ...finger('Thumb', [2, -1, 2.5], [null, [2.6, -0.4, 1.8], [2.2, 0, 1.2]]),
    ...finger('Index', [9, 0, 2.4], [null, [4, 0, 0], [2.5, 0, 0]]),
    ...finger('Middle', [9.5, 0, 0.7], [null, [4.4, 0, 0], [2.8, 0, 0]]),
    ...finger('Ring', [9, 0, -1], [null, [4, 0, 0], [2.6, 0, 0]]),
    ...finger('Pinky', [8.2, 0, -2.6], [null, [3.2, 0, 0], [2, 0, 0]]),
    [`${S}UpLeg`, 'Hips', [9 * s, -5, 0]],
    [`${S}Leg`, `${S}UpLeg`, [0, -42, 0]],
    [`${S}Foot`, `${S}Leg`, [0, -42, 0]],
    [`${S}ToeBase`, `${S}Foot`, [0, -6, 12]],
  ];
}
export const SKELETON = [
  ['Hips', null, [0, 97, 0]],
  ['Spine', 'Hips', [0, 10, 0]],
  ['Spine1', 'Spine', [0, 12, 0]],
  ['Spine2', 'Spine1', [0, 12, 0]],
  ['Neck', 'Spine2', [0, 15, 0]],
  ['Head', 'Neck', [0, 10, 0]],
  ...sideBones('Left', 1),
  ...sideBones('Right', -1),
];
// Where the last bone of each chain ends (BVH "End Site", the stick figure's tips).
const END = { Head: [0, 18, 0], LeftToeBase: [0, 0, 6], RightToeBase: [0, 0, 6] };
for (const S of ['Left', 'Right']) {
  const s = S === 'Left' ? 1 : -1;
  for (const [f, o] of [['Thumb', [1.8, 0, 1]], ['Index', [2, 0, 0]], ['Middle', [2.2, 0, 0]], ['Ring', [2, 0, 0]], ['Pinky', [1.7, 0, 0]]]) END[`${S}Hand${f}3`] = [o[0] * s, o[1], o[2]];
}
const CHILDREN = new Map();
for (const [name, parent] of SKELETON) if (parent) (CHILDREN.get(parent) ?? CHILDREN.set(parent, []).get(parent)).push(name);

/** The skeleton as three.js bones under a group (rest = T-pose, identity rotations): { root, bones }. */
function buildSkeleton() {
  const root = new THREE.Group();
  root.name = 'Armature';
  const bones = new Map();
  for (const [name, parent, o] of SKELETON) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(o[0] / 100, o[1] / 100, o[2] / 100);
    bones.set(name, b);
    (parent ? bones.get(parent) : root).add(b);
  }
  root.updateMatrixWorld(true);
  return { root, bones };
}

let standard = null;
/** The standard skeleton as retarget() needs it (made once). */
function standardTarget() {
  if (standard) return standard;
  const { root, bones } = buildSkeleton();
  const rig = describeRig(root);
  if (!rig.ok) throw new Error(`standard skeleton: ${rig.reason}`);
  standard = { root, bones, tgt: snapshotTarget(rig, root), base: rig.anchor.clone() };
  return standard;
}

/**
 * The motion on the standard skeleton, as the game would play it on a character: the clip
 * (local quaternions per bone, the hips' position in metres) and its frames.
 */
export function onStandard(motion) {
  const S = standardTarget();
  const clip = retarget(motion, S.tgt, 'animation', S.base);
  const tracks = new Map(clip.tracks.map((t) => [t.name, t]));
  return { clip, n: motion.times.length, times: motion.times, quat: (bone) => tracks.get(`${bone}.quaternion`)?.values ?? null, hips: tracks.get('Hips.position').values };
}

// ---- BVH -----------------------------------------------------------------------------------------------

/** The motion as BVH text (centimetres, Y up, facing +Z; channels Z X Y like Mixamo and CMU files). */
export function toBVH(motion) {
  const { n, quat, hips } = onStandard(motion);
  const f4 = (v) => (Math.abs(v) < 5e-7 ? 0 : v).toFixed(4);
  const lines = ['HIERARCHY'];
  const order = []; // joints in the order their channels come
  const write = (name, depth) => {
    const tab = '\t'.repeat(depth);
    const def = SKELETON.find((j) => j[0] === name);
    order.push(name);
    lines.push(`${tab}${depth ? 'JOINT' : 'ROOT'} ${name}`, `${tab}{`);
    // (the root's offset is zero: its position channels are where it is)
    lines.push(`${tab}\tOFFSET ${depth ? def[2].map(f4).join(' ') : '0.0000 0.0000 0.0000'}`);
    lines.push(`${tab}\tCHANNELS ${depth ? '3 Zrotation Xrotation Yrotation' : '6 Xposition Yposition Zposition Zrotation Xrotation Yrotation'}`);
    for (const c of CHILDREN.get(name) ?? []) write(c, depth + 1);
    if (!CHILDREN.has(name)) lines.push(`${tab}\tEnd Site`, `${tab}\t{`, `${tab}\t\tOFFSET ${(END[name] ?? [0, 0, 0]).map(f4).join(' ')}`, `${tab}\t}`);
    lines.push(`${tab}}`);
  };
  write('Hips', 0);
  const frameTime = n > 1 ? motion.duration / (n - 1) : 1 / 30;
  lines.push('MOTION', `Frames: ${n}`, `Frame Time: ${frameTime.toFixed(6)}`);
  const q = new THREE.Quaternion(), e = new THREE.Euler();
  const prev = new Map(); // joint -> last [z, x, y] in degrees (kept continuous)
  const D = 180 / Math.PI;
  const near = (a, ref) => a + 360 * Math.round((ref - a) / 360);
  for (let i = 0; i < n; i++) {
    const row = [hips[i * 3] * 100, hips[i * 3 + 1] * 100, hips[i * 3 + 2] * 100].map(f4);
    for (const name of order) {
      const v = quat(name);
      if (v) q.fromArray(v, i * 4);
      else q.identity();
      e.setFromQuaternion(q, 'ZXY');
      let z = e.z * D, x = e.x * D, y = e.y * D;
      const p = prev.get(name);
      if (p) {
        // The same turn has a second set of angles (x' = 180 - x, y + 180, z + 180): the one
        // nearer the last frame, unwrapped, so importers do not see the angles jump.
        const a = [near(z, p[0]), near(x, p[1]), near(y, p[2])];
        const b = [near(z + 180, p[0]), near(180 - x, p[1]), near(y + 180, p[2])];
        const dist = (c) => Math.abs(c[0] - p[0]) + Math.abs(c[1] - p[1]) + Math.abs(c[2] - p[2]);
        [z, x, y] = dist(b) < dist(a) ? b : a;
      }
      prev.set(name, [z, x, y]);
      row.push(f4(z), f4(x), f4(y));
    }
    lines.push(row.join(' '));
  }
  return lines.join('\n') + '\n';
}

// ---- glTF ---------------------------------------------------------------------------------------------

/** Box from a to b (metres), `w` x `d` thick, skinned to bone index `bi`: into the arrays. */
function segment(out, a, b, w, d, bi) {
  const dir = b.clone().sub(a);
  const len = dir.length();
  if (len < 1e-4) return;
  const g = new THREE.BoxGeometry(w, len, d);
  g.translate(0, len / 2, 0);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()));
  g.translate(a.x, a.y, a.z);
  const base = out.pos.length / 3;
  out.pos.push(...g.attributes.position.array);
  out.nrm.push(...g.attributes.normal.array);
  for (const i of g.index.array) out.idx.push(base + i);
  for (let i = 0; i < g.attributes.position.count; i++) out.skin.push(bi, 0, 0, 0), out.wt.push(1, 0, 0, 0);
  g.dispose();
}

/** How thick the stick figure is around each bone (metres). */
const THICK = (name) => (/Hand.+\d/.test(name) ? 0.012 : /^(Hips|Spine)/.test(name) ? 0.13 : /Neck/.test(name) ? 0.07 : /Head/.test(name) ? 0.17 : /Foot|Toe/.test(name) ? 0.07 : /Hand/.test(name) ? 0.05 : 0.07);

/**
 * The motion as a .glb (ArrayBuffer): the standard skeleton, a simple skinned figure on it and
 * one animation. opts: { name, copyright (the credits line), extras (kept as glTF extras) }.
 */
export async function toGLB(motion, { name = 'animation', copyright = '', extras = {} } = {}) {
  const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
  const { clip } = onStandard(motion);
  clip.name = name;
  const { root, bones } = buildSkeleton();
  const list = [...bones.values()];
  const out = { pos: [], nrm: [], idx: [], skin: [], wt: [] };
  const at = (b) => b.getWorldPosition(new THREE.Vector3());
  for (const [bname, b] of bones) {
    const kids = CHILDREN.get(bname);
    const ends = kids ? kids.map((k) => at(bones.get(k))) : END[bname] ? [new THREE.Vector3(...END[bname]).multiplyScalar(0.01).applyMatrix4(b.matrixWorld)] : [];
    const w = THICK(bname);
    for (const end of ends) segment(out, at(b), end, w, w * (bname === 'Head' ? 1.1 : 0.8), list.indexOf(b));
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(out.pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(out.nrm, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(out.skin, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(out.wt, 4));
  geo.setIndex(out.idx);
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0x9aa6b8, roughness: 0.8 }));
  mesh.name = 'Figure';
  root.add(mesh);
  root.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(list));
  root.userData = { ...extras };
  const data = await new GLTFExporter().parseAsync(root, { binary: true, animations: [clip], ...(copyright ? { copyright } : {}) });
  geo.dispose();
  mesh.material.dispose();
  return data;
}

// ---- the game's own file -------------------------------------------------------------------------------

async function streamBytes(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
/** A motion as the clip files store it: encodeMotion, deflated (zlib). */
export const packMotion = (motion) => streamBytes(encodeMotion(motion), new CompressionStream('deflate'));
/** The motion in a packed clip file. */
export const unpackMotion = async (packed) => decodeMotion(await streamBytes(packed, new DecompressionStream('deflate')));

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * The game's own file (JSON text). info: { name, kind, loop, description, tags, mask, source,
 * proc (keys of a procedural clip, imported as keys again), motion (always: what it plays) }.
 */
export async function gameFile({ name, kind = null, loop = true, description = '', tags = [], mask = null, source = null, proc = null, motion }) {
  const packed = await packMotion(motion);
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    name,
    kind,
    loop: !!loop,
    duration: +motion.duration.toFixed(3),
    fps: motion.fps,
    ...(description ? { description } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(mask === 'upper' ? { mask } : {}),
    ...(source ? { source } : {}),
    exported: new Date().toISOString(),
    ...(proc ? { proc } : {}),
    motion: toBase64(packed),
  });
}

/**
 * A game file read back: { file (its fields, without the motion), packed (the motion file, or
 * null for keys) }. bytes: a .anim.json, or a .zip that holds one. Throws if it is neither.
 */
export async function readGameFile(bytes) {
  let text = null;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = await unzipFiles(bytes);
    const hit = files.find((f) => /\.anim\.json$/i.test(f.name)) ?? files.find((f) => /\.json$/i.test(f.name));
    if (!hit) throw new Error('the .zip has no .anim.json file in it');
    text = new TextDecoder().decode(hit.data);
  } else text = new TextDecoder().decode(bytes);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('that is not an animation file of this game (.anim.json)');
  }
  if (json?.format !== FORMAT) throw new Error('that is not an animation file of this game (.anim.json)');
  if (json.version > VERSION) throw new Error('that file is from a newer version of the game');
  const { motion, ...file } = json;
  const packed = file.proc ? null : typeof motion === 'string' ? fromBase64(motion) : null;
  if (!file.proc && !packed) throw new Error('the file holds no motion');
  if (packed) await unpackMotion(packed); // (throws if it is damaged)
  return { file, packed };
}

// ---- credits ----------------------------------------------------------------------------------------

/** The text that goes with exported files. info: { name, duration, loop, source, library, id, mask }. */
export function creditsText({ name, duration, loop, source = null, library = null, id = null, mask = null, files = [] }) {
  const L = [`${name}`, `${'='.repeat(Math.min(60, name.length))}`, '', `Exported from World on ${new Date().toISOString().slice(0, 10)}${id ? ` (clip ${id})` : ''}.`, `${(+duration).toFixed(2)} s, ${loop ? 'loops' : 'plays once'}${mask === 'upper' ? ', upper body only (in the game it plays over the legs\' own animation)' : ''}.`, ''];
  const s = source;
  if (s) {
    L.push('Where the motion comes from:');
    L.push(`  ${s.title ?? '?'}${s.author ? ` by ${s.author}` : ''}`);
    if (s.url) L.push(`  ${s.url}`);
    L.push(`  Licence: ${s.license ?? 'unknown'}${s.license_url ? ` (${s.license_url})` : ''}`);
    if (s.credit) L.push(`  Credit: ${s.credit}`);
    if (s.own_use) L.push('', 'FOR YOUR OWN USE ONLY. Do not share, sell or publish these files.');
    if (s.note) L.push(`  ${s.note}`);
  } else if (library) {
    L.push('Where the motion comes from:');
    L.push(`  ${library.name}${library.author ? ` by ${library.author}` : ''}`);
    if (library.url) L.push(`  ${library.url}`);
    L.push(`  Licence: ${library.license ?? 'unknown'}${library.license_url ? ` (${library.license_url})` : ''}`);
    if (library.credit) L.push(`  ${library.credit}`);
    if (library.license === 'private') L.push('', 'FOR YOUR OWN USE ONLY. Do not share, sell or publish these files.');
  }
  L.push('', 'Files:');
  for (const [f, what] of files) L.push(`  ${f}  ${what}`);
  L.push('', 'Skeleton (BVH and GLB): Mixamo bone names, T-pose, 1.74 m tall, Y up, facing +Z, 30 frames a second.', 'The BVH is in centimetres (in Blender: File > Import > Motion Capture (.bvh), Scale 0.01).', '');
  return L.join('\n');
}

// ---- zip ------------------------------------------------------------------------------------------------

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One .zip (Uint8Array) of [{ name, data: Uint8Array | string }]; compressed where that helps. */
export async function zipFiles(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const data = typeof f.data === 'string' ? enc.encode(f.data) : new Uint8Array(f.data);
    const name = enc.encode(f.name);
    let body = data, method = 0;
    if (typeof CompressionStream !== 'undefined' && data.length > 256) {
      const z = await streamBytes(data, new CompressionStream('deflate-raw'));
      if (z.length < data.length * 0.95) (body = z), (method = 8);
    }
    const crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, method, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, body.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]].forEach(([o, v, n]) => (n === 4 ? head.setUint32(o, v, true) : head.setUint16(o, v, true)));
    const cd = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, method, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, body.length, 4], [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]].forEach(([o, v, n]) => (n === 4 ? cd.setUint32(o, v, true) : cd.setUint16(o, v, true)));
    parts.push(new Uint8Array(head.buffer), name, body);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, files.length, 2], [10, files.length, 2], [12, cdSize, 4], [16, offset, 4], [20, 0, 2]].forEach(([o, v, n]) => (n === 4 ? end.setUint32(o, v, true) : end.setUint16(o, v, true)));
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of all) out.set(p, o), (o += p.length);
  return out;
}

/** The files of a .zip: [{ name, data: Uint8Array }] (stored or deflated entries). */
export async function unzipFiles(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('that .zip is damaged');
  const count = v.getUint16(e + 10, true);
  let p = v.getUint32(e + 16, true);
  const out = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count && p + 46 <= bytes.length; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('that .zip is damaged');
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), local = v.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nl));
    const at = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const body = bytes.subarray(at, at + csize);
    if (method === 0) out.push({ name, data: body });
    else if (method === 8) out.push({ name, data: await streamBytes(body, new DecompressionStream('deflate-raw')) });
    p += 46 + nl + xl + cl;
  }
  return out;
}
