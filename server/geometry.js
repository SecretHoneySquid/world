// What things measure and where they stand, for the assistant: the size of every model (measured in
// a browser, Poly Haven's catalog, or the bounds stored in the model file), the footprint of every
// placed object, overlaps, the free space around things, sizes that make no sense, and positions
// computed from footprints (create_object / update_entity "place", the arrange tool).
//
// Frames. rotation_y θ (degrees) turns an object's front (+Z) to (sin θ, cos θ) in [x, z] and its
// width axis (+X) to (cos θ, -sin θ): 0 = south, 90 = east, 180 = north, 270 = west. Library models
// stand on the middle of their base (the client re-bases every model: public/js/assets.js), so
// position is the center of the footprint at the bottom. Footprints are rectangles:
// { x, z (center), hw, hd (half width along the object's X, half depth along its Z), yaw (radians), y0, y1 }.

import fs from 'node:fs';
import { getProfile } from './profiles.js';
import { modelFile, cachedModelFile, modelInfo } from './assets.js';
import { parseAsset, safeNode } from './packs.js';
import { scanMeta, scanSize } from './scans.js';
import { zoneOf, ROADWAY } from './zones.js';
import { mulberry32 } from '../public/js/noise.js';

const D2R = Math.PI / 180;
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const m = (n) => (Math.abs(n) >= 10 ? String(Math.round(n)) : String(r1(n))); // meters, short
const deg = (rad) => Math.round((((rad / D2R) % 360) + 360) % 360);

// Prefab sizes [w, d, h, cx, cz, bottom] at scale 1 (public/js/prefabs.js, measured once).
const PREFABS = {
  pine_tree: [5.07, 4.94, 8.4, 0, 0.13, 0], oak_tree: [6.5, 4.9, 7.98, 0.24, -0.06, 0], birch_tree: [3.15, 3.06, 9.1, 0.04, 0, 0],
  palm_tree: [6.35, 6.51, 7.53, 1.96, 0, 0], dead_tree: [2.61, 0.72, 5, 0.21, 0.05, 0], bush: [2.4, 2.21, 1.38, 0.09, 0, -0.15],
  rock: [2.3, 1.84, 1.34, 0, 0, -0.37], boulder: [5.13, 4.64, 4.19, 0, 0, -0.89], grass: [0.33, 0.35, 0.81, 0, 0, 0],
  flower: [0.22, 0.22, 0.65, 0, 0, 0], mushroom: [0.7, 0.7, 0.73, 0, 0, 0], cactus: [1.89, 0.72, 3.2, 0.06, 0, 0],
  crystal: [1.96, 1.04, 4, 0.08, 0, -0.4], house: [6.65, 6.65, 7, 0, 0, 0], tower: [6.09, 6.4, 19, 0, 0, 0],
  lamp_post: [0.5, 0.5, 4.1, 0, 0, 0], campfire: [2.04, 2.04, 1.39, 0, 0, -0.19], fence: [4, 0.15, 1.2, 0, 0, 0],
  tent: [3.68, 3.68, 2.2, 0, 0, 0], cloud: [6.5, 4.13, 2.79, -0.47, 0.14, -0.53],
};

// ---- model sizes ---------------------------------------------------------------------------------

const fileDims = new Map(); // asset -> { w, d, h, skinned } | null, from the model file
const phDims = new Map(); // ph asset -> { w, d, h } in meters (Poly Haven catalog)
const pending = new Map(); // asset -> Promise
let dimsVersion = 0; // bumped whenever a model's size becomes known

/** The JSON part of a .gltf or .glb, reading only the JSON chunk of a .glb. */
function gltfJson(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(20);
    const n = fs.readSync(fd, head, 0, 20, 0);
    if (n === 20 && head.readUInt32LE(0) === 0x46546c67) {
      const len = head.readUInt32LE(12);
      if (len > 64e6) throw new Error('glTF JSON too large');
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 20);
      return JSON.parse(buf.toString('utf8'));
    }
  } finally {
    fs.closeSync(fd);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Column-major local matrix of a glTF node. */
function nodeMatrix(n) {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix;
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return [(1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0, (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0, (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0, tx, ty, tz, 1];
}

function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}

const NORM = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

/**
 * Bounds of a glTF scene (or of one named node in it, as "#node" assets take it) from the
 * POSITION accessors' min / max through the node transforms, without reading any vertex.
 * { w (x), d (z), h (y), skinned } in the file's units, or null.
 */
export function gltfBounds(json, node = null) {
  const nodes = json.nodes ?? [];
  const meshes = json.meshes ?? [];
  const acc = json.accessors ?? [];
  const scene = json.scenes?.[json.scene ?? 0];
  const children = new Set(nodes.flatMap((n) => n.children ?? []));
  const roots = scene?.nodes ?? nodes.map((_, i) => i).filter((i) => !children.has(i));
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let skinned = false;
  let found = node === null;
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const visit = (i, parent, inside, depth) => {
    const n = nodes[i];
    if (!n || depth > 80) return;
    const w = mul(parent, nodeMatrix(n));
    let mine = inside;
    if (!mine && !found && (safeNode(n.name) === node || n.name === node)) mine = found = true;
    if (mine && Number.isInteger(n.mesh) && meshes[n.mesh]) {
      if (Number.isInteger(n.skin)) skinned = true;
      for (const p of meshes[n.mesh].primitives ?? []) {
        const a = acc[p.attributes?.POSITION];
        if (!a?.min || !a?.max || a.min.length < 3) continue;
        let mn = a.min, mx = a.max;
        const k = a.normalized && NORM[a.componentType];
        if (k && Math.max(...mx.map(Math.abs), ...mn.map(Math.abs)) > 1.01) (mn = mn.map((v) => v / k)), (mx = mx.map((v) => v / k));
        for (let c = 0; c < 8; c++) {
          const x = c & 1 ? mx[0] : mn[0], y = c & 2 ? mx[1] : mn[1], z = c & 4 ? mx[2] : mn[2];
          const px = w[0] * x + w[4] * y + w[8] * z + w[12], py = w[1] * x + w[5] * y + w[9] * z + w[13], pz = w[2] * x + w[6] * y + w[10] * z + w[14];
          if (!Number.isFinite(px + py + pz)) continue;
          lo[0] = Math.min(lo[0], px), lo[1] = Math.min(lo[1], py), lo[2] = Math.min(lo[2], pz);
          hi[0] = Math.max(hi[0], px), hi[1] = Math.max(hi[1], py), hi[2] = Math.max(hi[2], pz);
        }
      }
    }
    for (const c of n.children ?? []) visit(c, w, mine, depth + 1);
  };
  for (const i of roots) visit(i, I, node === null, 0);
  if (!(hi[1] > lo[1]) || !(hi[0] >= lo[0]) || !(hi[2] >= lo[2])) return null;
  return { w: hi[0] - lo[0], d: hi[2] - lo[2], h: hi[1] - lo[1], skinned };
}

/**
 * Measures an asset in the background of a tool call: its Poly Haven catalog size, and the bounds
 * in its model file (downloading the model when `download`; the client downloads it next anyway).
 */
export function measureAsset(asset, { download = false } = {}) {
  if (typeof asset !== 'string') return Promise.resolve(null);
  const key = `${asset}|${download}`;
  if (pending.has(key)) return pending.get(key);
  const p = (async () => {
    // Yield first, so pending holds this promise before the body runs: without an await on the way
    // (a model that is not cached and not downloaded), the body ran synchronously, its assetDims()
    // found nothing pending and called measureAsset() again, and so on: "Maximum call stack size
    // exceeded" on every find_assets with uncached results.
    await null;
    const { src, id, node } = parseAsset(asset);
    if (src === 'ph' && !node && !phDims.has(asset)) {
      const info = await modelInfo(id).catch(() => null);
      const [x, y, z] = info?.dimensions ?? [];
      if (z > 0) phDims.set(asset, { w: (x || z) / 1000, d: (y || x || z) / 1000, h: z / 1000 }), dimsVersion++;
    }
    if (!fileDims.has(asset)) {
      const file = cachedModelFile(asset) ?? (download ? await modelFile(asset).catch(() => null) : null);
      if (file) {
        let b = null;
        try {
          b = gltfBounds(gltfJson(file), node);
        } catch {}
        if (fileDims.size > 20000) fileDims.clear();
        fileDims.set(asset, b);
        dimsVersion++;
      }
    }
    return assetDims(asset);
  })().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

/**
 * What is known of an asset's size now: { w (across its front), d (front to back), h, native (its
 * height in meters as it loads without a height, when known), src, facing ('measured' | 'assumed'),
 * skinned }, at its natural size. null when nothing is known yet (measureAsset fills it in).
 */
export function assetDims(asset) {
  if (typeof asset === 'string' && asset.startsWith('sc:')) {
    // A photoreal scan: its bounds (stray far splats left out) times its scale, in meters (scans.js).
    const s = scanSize(scanMeta(asset.slice(3)));
    return s && s.h > 0 ? { w: s.w, d: s.d, h: s.h, native: s.h, src: 'scan', facing: 'assumed' } : null;
  }
  const p = getProfile(asset);
  const ph = phDims.get(asset);
  if (p?.size?.h > 0 && p.size.w > 0) {
    return { w: p.size.w, d: p.size.d, h: p.size.h, native: ph?.h ?? (asset.startsWith('ph:') ? p.height : null), src: 'measured', facing: p.forward || p.forward_confidence >= 0.5 ? 'measured' : 'assumed' };
  }
  if (ph) return { ...ph, native: ph.h, src: 'catalog', facing: 'assumed' };
  const f = fileDims.get(asset);
  if (f) return { w: f.w, d: f.d, h: f.h, native: null, src: 'file', facing: 'assumed', skinned: f.skinned };
  if (!fileDims.has(asset) && !pending.has(`${asset}|false`)) measureAsset(asset).catch(() => {}); // cached models: known by the next call
  return null;
}

// ---- object sizes and footprints -----------------------------------------------------------------

/** 3x3 rotation (row-major) of three.js Euler XYZ angles in degrees. */
function euler(rot) {
  const [a, b, c] = (rot ?? [0, 0, 0]).map((v) => (v ?? 0) * D2R);
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
  return [cb * cc, -cb * sc, sb, ca * sc + sa * sb * cc, ca * cc - sa * sb * sc, -sa * cb, sa * sc - ca * sb * cc, sa * cc + ca * sb * sc, ca * cb];
}

/** Local box of one part, as { x0, x1, y0, y1, z0, z1, ry (degrees, when it only turns about y) }. */
function partBox(p, s = 1) {
  const R = euler(p.rotation);
  const h = p.size.map((v) => Math.max(0.01, v) / 2);
  const e = [0, 1, 2].map((i) => Math.abs(R[i * 3]) * h[0] + Math.abs(R[i * 3 + 1]) * h[1] + Math.abs(R[i * 3 + 2]) * h[2]);
  const [px, py, pz] = p.position;
  const flat = !p.rotation || (Math.abs(p.rotation[0] ?? 0) < 0.5 && Math.abs(p.rotation[2] ?? 0) < 0.5);
  return { x0: (px - e[0]) * s, x1: (px + e[0]) * s, y0: (py - e[1]) * s, y1: (py + e[1]) * s, z0: (pz - e[2]) * s, z1: (pz + e[2]) * s, ry: flat ? p.rotation?.[1] ?? 0 : null, hw: (flat ? h[0] : e[0]) * s, hd: (flat ? h[2] : e[2]) * s, cx: px * s, cz: pz * s };
}

/**
 * An object's size in its own frame, scale included: { w, d, h, cx, cz, by, src, facing } (cx, cz:
 * the middle of its footprint relative to its origin; by: its bottom above the origin), or null.
 */
export function entityDims(e) {
  if (!e || e.kind !== 'object') return null;
  const s = e.scale ?? 1;
  if (e.character) {
    const h = e.character.base === 'jane' ? 1.66 : 1.78;
    return { w: 0.5 * s, d: 0.3 * s, h: h * s, cx: 0, cz: 0, by: 0, src: 'character', facing: 'measured' };
  }
  if (e.asset) {
    const a = assetDims(e.asset);
    if (!a || !(a.h > 0)) return null;
    const H = e.height ?? a.native ?? a.h;
    const k = (H / a.h) * s;
    let w = a.w * k, d = a.d * k;
    if (e.align_long && a.facing !== 'measured' && w > d) [w, d] = [d, w];
    return { w, d, h: H * s, cx: 0, cz: 0, by: 0, src: a.src, facing: a.facing, skinned: a.skinned };
  }
  if (e.prefab && PREFABS[e.prefab]) {
    const [w, d, h, cx, cz, by] = PREFABS[e.prefab];
    return { w: w * s, d: d * s, h: h * s, cx: cx * s, cz: cz * s, by: by * s, src: 'prefab', facing: 'assumed' };
  }
  if (e.parts?.length) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of e.parts) {
      const b = partBox(p, s);
      x0 = Math.min(x0, b.x0), x1 = Math.max(x1, b.x1), y0 = Math.min(y0, b.y0), y1 = Math.max(y1, b.y1), z0 = Math.min(z0, b.z0), z1 = Math.max(z1, b.z1);
    }
    return { w: x1 - x0, d: z1 - z0, h: y1 - y0, cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, by: y0, src: 'parts', facing: 'assumed' };
  }
  return null;
}

/** Async entityDims: measures the model first (downloading it when `download`). */
export async function entityDimsAsync(e, { download = true } = {}) {
  if (e?.asset && !assetDims(e.asset)) await measureAsset(e.asset, { download });
  return entityDims(e);
}

/** Ground height under (x, z) for an object placed there (what the client snaps it to). */
export function surfaceAt(world, x, z, zone = null) {
  const f = zoneOf(world, x, z);
  return zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y;
}

const axes = (yaw) => ({ u: [Math.cos(yaw), -Math.sin(yaw)], v: [Math.sin(yaw), Math.cos(yaw)] });
const geomYaw = (e) => ((e.rotation_y ?? 0) + (e.facing_offset ?? 0)) * D2R;

/** World footprint of an object (see the header), or null when its size is not known. */
export function footprint(world, e, dims = entityDims(e)) {
  if (!dims || !Array.isArray(e.position)) return null;
  const yaw = geomYaw(e);
  const { u, v } = axes(yaw);
  const [px, py, pz] = e.position;
  const base = (e.snap_to_ground ?? true) ? surfaceAt(world, px, pz, e.zone) + py : py;
  const y0 = base + (dims.by ?? 0);
  return { x: px + u[0] * dims.cx + v[0] * dims.cz, z: pz + u[1] * dims.cx + v[1] * dims.cz, hw: dims.w / 2, hd: dims.d / 2, yaw, y0, y1: y0 + dims.h, base };
}

/** Boxes an object occupies: one per part for objects built from parts (rooms are hollow), else its footprint. */
function boxesOf(world, e, fp) {
  if (!fp) return [];
  if (!e.parts?.length || e.parts.length > 80) return [{ ...fp, part: null }];
  const yaw = geomYaw(e);
  const { u, v } = axes(yaw);
  const s = e.scale ?? 1;
  return e.parts.map((p, i) => {
    const b = partBox(p, s);
    const lx = b.ry === null ? (b.x0 + b.x1) / 2 : b.cx, lz = b.ry === null ? (b.z0 + b.z1) / 2 : b.cz;
    return { x: e.position[0] + u[0] * lx + v[0] * lz, z: e.position[2] + u[1] * lx + v[1] * lz, hw: b.hw, hd: b.hd, yaw: yaw + (b.ry ?? 0) * D2R, y0: fp.base + b.y0, y1: fp.base + b.y1, part: i };
  });
}

/** Corners of a footprint, counter-clockwise in [x, z]. */
export function corners(fp) {
  const { u, v } = axes(fp.yaw);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [fp.x + u[0] * a * fp.hw + v[0] * b * fp.hd, fp.z + u[1] * a * fp.hw + v[1] * b * fp.hd]);
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const signedArea = (p) => p.reduce((s, a, i) => s + a[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * a[1], 0) / 2;

/** Area where two footprints overlap (convex clipping), m². */
export function overlapArea(a, b) {
  if (Math.hypot(a.x - b.x, a.z - b.z) > Math.hypot(a.hw, a.hd) + Math.hypot(b.hw, b.hd)) return 0;
  let out = corners(a);
  let clipper = corners(b);
  if (signedArea(clipper) < 0) clipper = clipper.reverse();
  if (signedArea(out) < 0) out = out.reverse();
  for (let i = 0; i < clipper.length && out.length; i++) {
    const A = clipper[i], B = clipper[(i + 1) % clipper.length];
    const input = out;
    out = [];
    for (let j = 0; j < input.length; j++) {
      const P = input[j], Q = input[(j + 1) % input.length];
      const pin = cross(A, B, P) >= 0, qin = cross(A, B, Q) >= 0;
      if (pin) out.push(P);
      if (pin !== qin) {
        const d1 = cross(A, B, P), d2 = cross(A, B, Q);
        const t = d1 / (d1 - d2);
        out.push([P[0] + (Q[0] - P[0]) * t, P[1] + (Q[1] - P[1]) * t]);
      }
    }
  }
  return out.length >= 3 ? Math.abs(signedArea(out)) : 0;
}

/** Distance from a point to a footprint (0 inside). */
export function pointDistance(fp, x, z) {
  const { u, v } = axes(fp.yaw);
  const dx = x - fp.x, dz = z - fp.z;
  const lx = Math.abs(dx * u[0] + dz * u[1]) - fp.hw, lz = Math.abs(dx * v[0] + dz * v[1]) - fp.hd;
  return Math.hypot(Math.max(lx, 0), Math.max(lz, 0));
}

const moving = (e) => e.behavior && e.behavior.type !== 'none';

const boxCache = new WeakMap(); // world -> { key, at, list }

/** Every object's boxes (with their entity) that can be in the way: solid, still, visible. Cached per world revision. */
function allBoxes(world) {
  const key = `${world.revision}|${dimsVersion}`;
  const hit = boxCache.get(world);
  if (hit && hit.key === key && Date.now() - hit.at < 3000) return hit.list;
  const list = [];
  for (const o of world.entities.values()) {
    if (o.kind !== 'object' || o.template || o.collide === false || moving(o) || o.state?.gone) continue;
    const fp = footprint(world, o);
    if (!fp) continue;
    for (const b of boxesOf(world, o, fp)) if (b.y1 - b.y0 >= 0.06) list.push({ e: o, b });
  }
  boxCache.set(world, { key, at: Date.now(), list });
  return list;
}

/** Every other object's boxes that can be in the way (allBoxes less `skip`). */
function obstacles(world, skip = new Set()) {
  return skip.size ? allBoxes(world).filter(({ e }) => !skip.has(e.id)) : allBoxes(world);
}

const verticalOverlap = (a, b) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);

/**
 * Objects a footprint overlaps (in plan and in height): [{ id, name, part, area, share }], biggest
 * first. Rugs and other flat things, pass-through objects and moving creatures never count, and nor
 * do things resting on each other.
 */
export function overlapsOf(world, e, fp, { skip = [], extra = [] } = {}) {
  if (!fp || e.collide === false || moving(e) || fp.y1 - fp.y0 < 0.06) return [];
  // An object built from parts (a room) takes room part by part: what stands inside it overlaps nothing.
  const mine = boxesOf(world, e, fp).filter((b) => b.y1 - b.y0 >= 0.06);
  const hits = new Map();
  for (const { e: o, b } of [...obstacles(world, new Set([e.id, ...skip])), ...extra]) {
    for (const a of mine) {
      if (verticalOverlap(a, b) < 0.12) continue;
      const area = overlapArea(a, b);
      const share = area / Math.max(1e-6, Math.min(a.hw * a.hd * 4, b.hw * b.hd * 4));
      if (area < 0.02 || share < 0.06) continue;
      const prev = hits.get(o.id);
      if (!prev || area > prev.area) hits.set(o.id, { id: o.id, name: o.name ?? null, part: b.part, area: r2(area), share: r2(share) });
    }
  }
  return [...hits.values()].sort((a, b) => b.area - a.area);
}

/** Free space beside each side of an object, in meters up to 12 (rooms' walls count, floors not). */
export function clearance(world, e, fp) {
  if (!fp) return null;
  const obs = obstacles(world, new Set([e.id])).filter(({ b }) => verticalOverlap(fp, b) >= 0.12).map(({ b }) => b);
  const { u, v } = axes(fp.yaw);
  const steps = [];
  for (let d = 0; d <= 12.001; d += d < 2 ? 0.1 : d < 6 ? 0.25 : 0.5) steps.push(d);
  const side = (n, t, extent, len) => {
    let best = 12;
    for (const a of [-0.8, 0, 0.8]) {
      const sx = fp.x + n[0] * extent + t[0] * a * len, sz = fp.z + n[1] * extent + t[1] * a * len;
      for (const d of steps) {
        if (d >= best) break;
        const x = sx + n[0] * (d + 0.02), z = sz + n[1] * (d + 0.02);
        if (obs.some((b) => pointDistance(b, x, z) === 0)) {
          best = d;
          break;
        }
      }
    }
    return best >= 12 ? '12+' : r1(best);
  };
  // left / right as seen from the front (looking at the object)
  return {
    front: side(v, u, fp.hd, fp.hw),
    back: side([-v[0], -v[1]], u, fp.hd, fp.hw),
    left: side([-u[0], -u[1]], v, fp.hw, fp.hd),
    right: side(u, v, fp.hw, fp.hd),
  };
}

const COMPASS = ['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west'];
/** Compass word of a rotation_y in degrees (0 = south, 90 = east). */
export const compassOf = (rot) => COMPASS[Math.round((((rot % 360) + 360) % 360) / 45) % 8];

// ---- what is wrong with a size or a place ----------------------------------------------------------

// Heights (m) of common things the size check in profiles.js does not cover.
const KINDS = [
  [/\b(sofas?|couch(es)?|settees?|armchairs?)\b/i, 'a sofa or armchair', 0.55, 1.3],
  [/\b(beds?|bunk ?beds?)\b/i, 'a bed', 0.3, 2.6],
  [/\b(book ?cases?|book ?shel(f|ves)|shelving)\b/i, 'a bookcase', 0.5, 2.8],
  [/\b(wardrobes?|closets?|armoires?)\b/i, 'a wardrobe', 1.4, 2.8],
  [/\b(sideboards?|cabinets?|dressers?|drawers?|buffets?|cupboards?|credenzas?|nightstands?|bedside)\b/i, 'a cabinet', 0.35, 2.4],
  [/\b(fridges?|refrigerators?)\b/i, 'a fridge', 0.8, 2.2],
  [/\b(pianos?)\b/i, 'a piano', 0.8, 1.7],
  [/\b(fountains?)\b/i, 'a fountain', 0.4, 12],
  [/\b(stalls?|kiosks?|booths?|market stands?)\b/i, 'a market stall', 1.8, 5],
  [/\b(statues?|sculptures?)\b/i, 'a statue', 0.3, 25],
  [/\b(barrels?|crates?)\b/i, 'a barrel or crate', 0.2, 2],
  [/\b(doors?)\b/i, 'a door', 1.8, 4],
  [/\b(toilets?|sinks?|bath ?tubs?)\b/i, 'a bathroom fitting', 0.3, 1.3],
  [/\b(tvs?|televisions?|monitors?)\b/i, 'a screen', 0.2, 2],
  [/\b(lamps?|lanterns?)\b/i, 'a lamp', 0.15, 2.4],
  [/\b(skyscrapers?)\b/i, 'a skyscraper', 40, 600],
  [/\b(buildings?|shops?|stores?|offices?|apartments?|restaurants?|cafes?)\b/i, 'a building', 3, 400],
];
const BUILDINGISH = /\b(buildings?|houses?|cottages?|cabins?|barns?|shops?|stores?|halls?|towers?|castles?|churches?|temples?|stations?|skyscrapers?|apartments?|offices?|warehouses?|factor(y|ies)|bridges?|stadiums?|arenas?|hangars?|ruins?|walls?|fortress|palace)\b/i;
const VEHICLEISH = /\b(cars?|trucks?|bus|buses|vans?|vehicles?|taxi|tram|tractor|jeep|suv|sedan|ambulance|firetruck|forklift|roadblock|traffic cone|barrier|bollards?|boats?)\b/i;

const FURNITURE = /\b(chairs?|armchairs?|stools?|tables?|desks?|sofas?|couch(es)?|benches|bench|beds?|lamps?|shel(f|ves)|cabinets?|sideboards?|dressers?|wardrobes?|crates?|barrels?|boxes|vases?|pots?|bins?|signs?|stalls?|kiosks?|fountains?|statues?|furniture|seating|props?)\b/i;
const CREATURE = /\b(animal|creature|dogs?|cats?|horses?|deer|birds?|fish|person|people|man|woman|human|character|pedestrian|robot|dragon|dinosaur)\b/i;
const PLANT = /\b(trees?|bush(es)?|shrubs?|plants?|flowers?|grass|hedges?|ferns?|palms?)\b/i;

/**
 * The kind of thing: 'building', 'vehicle', 'creature', 'plant' or 'prop'. texts: its name first,
 * then categories and tags; the first text that says anything decides (an armchair in the
 * "office" category is still a prop).
 */
export function kindOf(texts) {
  for (const text of [texts].flat()) {
    if (!text) continue;
    if (FURNITURE.test(text) && !/\b(buildings?|houses?)\b/i.test(text)) return 'prop';
    if (VEHICLEISH.test(text)) return 'vehicle';
    if (CREATURE.test(text)) return 'creature';
    if (PLANT.test(text)) return 'plant';
    if (BUILDINGISH.test(text)) return 'building';
  }
  return 'prop';
}

/** A warning about a height that is implausible for what the names say (beyond profiles.js's list), else null. */
export function heightWarning(texts, height) {
  if (!(height > 0)) return null;
  for (const text of texts) {
    if (!text) continue;
    const k = KINDS.find(([re]) => re.test(text));
    if (!k) continue;
    const [, what, lo, hi] = k;
    if (height < lo / 1.5 || height > hi * 1.5) return `Check the size: ${r2(height)} m tall is ${height < lo ? 'very small' : 'very big'} for ${what} (usually ${lo}-${hi} m).`;
    return null;
  }
  return null;
}

/**
 * Problems with where a footprint lies or how it is shaped, as short sentences: reaching onto roads,
 * into city buildings or water, swallowing most of a city block, a model much wider than tall.
 */
export function placeWarnings(world, e, fp, dims, text = '') {
  if (!fp) return [];
  const out = [];
  const kind = kindOf([e.name, text]);
  const area = fp.hw * fp.hd * 4;
  if (dims && kind !== 'building' && Math.max(fp.hw, fp.hd) * 2 > 60) out.push(`It is ${m(fp.hw * 2)} × ${m(fp.hd * 2)} m across: very big for a single ${kind}.`);
  if (dims && kind === 'prop' && dims.h < 2.5 && Math.max(dims.w, dims.d) > 2.5 && Math.max(dims.w, dims.d) / Math.max(dims.h, 0.05) > 6) out.push(`The model is ${Math.round(Math.max(dims.w, dims.d) / dims.h)} times wider than tall (${m(dims.w)} × ${m(dims.d)} m, ${m(dims.h)} m tall): it may include a base plate, floor or backdrop; check it with look.`);
  if (e.snap_to_ground === false) return out;
  // Where its corners and edges are (cities: roads, buildings; water), unless its zone says it belongs there.
  const okRoad = kind === 'vehicle' || ROADWAY.has(e.zone), okWater = e.zone === 'water' || e.zone === 'underwater', okRoof = e.zone === 'rooftop';
  const pts = corners(fp);
  const named = ['one corner', 'one corner', 'one corner', 'one corner'];
  const { u, v } = axes(fp.yaw);
  for (const [a, b] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) pts.push([fp.x + u[0] * a * fp.hw + v[0] * b * fp.hd, fp.z + u[1] * a * fp.hw + v[1] * b * fp.hd]), named.push('one side');
  const hits = new Map();
  for (let i = 0; i < pts.length; i++) {
    const z = zoneOf(world, pts[i][0], pts[i][1]);
    if (ROADWAY.has(z.zone) && !okRoad) hits.set('road', `it reaches onto the ${z.zone === 'parking' ? 'parking lane' : z.zone} at ${named[i]}`);
    else if (z.zone === 'building' && !okRoof && fp.y0 < (z.roof_y ?? Infinity) - 0.5 && kind !== 'building') hits.set('building', `it reaches into a city building at ${named[i]}`);
    else if (z.zone === 'water' && !okWater && z.depth > 0.3 && !/\b(boats?|ships?|docks?|piers?|jett(y|ies)|bridges?|ducks?|swans?|buoys?|fish)\b/i.test(`${e.name ?? ''} ${text}`)) hits.set('water', `it reaches into water at ${named[i]}`);
  }
  if (hits.size) out.push(`Its ${m(fp.hw * 2)} × ${m(fp.hd * 2)} m footprint does not fit there: ${[...hits.values()].join('; ')}. Move it, turn it or make it smaller.`);
  // A city block (lot) it mostly covers.
  const here = zoneOf(world, fp.x, fp.z);
  if (here.id && ['plaza', 'park', 'sidewalk'].includes(here.zone)) {
    const city = world.entities.get(here.id);
    const bs = city?.block_size ?? 90;
    if (area > 0.5 * bs * bs) out.push(`It covers ${Math.round((100 * area) / (bs * bs))}% of a ${bs} m city block.`);
  }
  return out;
}

// ---- reporting ---------------------------------------------------------------------------------------

/** "1.8 × 0.9 m, 0.8 m tall" for the world summary, or '' when the size is unknown. */
export function sizeNote(e) {
  const d = entityDims(e);
  return d ? `${m(d.w)}x${m(d.d)}x${m(d.h)} m` : '';
}

/** The footprint of a placed object in words: size, extent, height range, facing. */
export function describeFootprint(e, fp, dims) {
  if (!fp || !dims) return 'Its size is not measured yet (the model is still loading).';
  const c = corners(fp);
  const xs = c.map((p) => p[0]), zs = c.map((p) => p[1]);
  const off = Math.hypot(fp.x - e.position[0], fp.z - e.position[2]) > 0.25 ? `, centered at [${r1(fp.x)}, ${r1(fp.z)}]` : '';
  const dir = compassOf(e.rotation_y ?? 0);
  const facing = dims.facing === 'measured' || e.character ? `it faces ${dir}` : e.asset ? `it faces ${dir} (if the model's front is its +Z)` : `its +Z side faces ${dir}`;
  return `Footprint ${m(dims.w)} × ${m(dims.d)} m (x ${r1(Math.min(...xs))} to ${r1(Math.max(...xs))}, z ${r1(Math.min(...zs))} to ${r1(Math.max(...zs))}${off}), ${m(dims.h)} m tall (y ${r1(fp.y0)} to ${r1(fp.y1)}); ${facing}.`;
}

/** Overlaps in words. */
export function describeOverlaps(list) {
  if (!list.length) return '';
  const each = list.slice(0, 5).map((o) => `${o.id}${o.part !== null && o.part !== undefined ? ` (part ${o.part})` : ''} by ${o.area} m² (${Math.round(o.share * 100)}% of the smaller)`);
  return `Overlaps ${each.join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}: move it apart unless it is meant to stand in or tuck under.`;
}

/** get_entities / describe_area: compact footprint fields of an object. */
export function footprintFields(world, e, { clear = false } = {}) {
  const dims = entityDims(e);
  const fp = footprint(world, e, dims);
  if (!fp) return e.kind === 'object' ? { size: 'not measured yet' } : null;
  const out = { center: [r1(fp.x), r1(fp.z)], size: [r2(dims.w), r2(dims.d), r2(dims.h)], y: [r2(fp.y0), r2(fp.y1)], faces: compassOf(e.rotation_y ?? 0) };
  if (clear) out.clear = clearance(world, e, fp);
  const over = overlapsOf(world, e, fp);
  if (over.length) out.overlaps = over.slice(0, 4).map((o) => o.id);
  return out;
}

/** Objects around a point with their footprints, and the largest open spots there (describe_area). */
export function areaLayout(world, center, radius) {
  const [cx, cz] = center;
  const objs = [];
  for (const e of world.entities.values()) {
    if (e.kind !== 'object' || e.template || !e.position) continue;
    const dims = entityDims(e);
    const fp = footprint(world, e, dims);
    const d = fp ? Math.max(0, pointDistance(fp, cx, cz)) : Math.hypot(e.position[0] - cx, e.position[2] - cz);
    if (d > radius) continue;
    objs.push({ e, fp, dims, d });
  }
  objs.sort((a, b) => a.d - b.d);
  const listed = objs.slice(0, 30).map(({ e, fp, dims }) => {
    if (!fp) return { id: e.id, at: [r1(e.position[0]), r1(e.position[2])], size: 'not measured yet' };
    const o = { id: e.id, ...(e.name ? { name: e.name } : {}), center: [r1(fp.x), r1(fp.z)], size: [r1(dims.w), r1(dims.d), r1(dims.h)], faces: compassOf(e.rotation_y ?? 0) };
    if (fp.y0 - fp.base > 0.2) o.y = r1(fp.y0);
    return o;
  });
  // Pairs that overlap.
  const pairs = [];
  for (let i = 0; i < objs.length && pairs.length < 10; i++) {
    const a = objs[i];
    if (!a.fp) continue;
    for (const o of overlapsOf(world, a.e, a.fp)) {
      if (objs.some((x) => x.e.id === o.id) && a.e.id < o.id) pairs.push([a.e.id, o.id]);
    }
  }
  // Open space: the largest circles clear of objects (and of roads and buildings), inside the area.
  // Rooms count by their walls (floors and rugs are open ground).
  const fps = objs.filter((o) => o.fp && o.e.collide !== false && !moving(o.e)).flatMap((o) => boxesOf(world, o.e, o.fp)).filter((b) => b.y1 - b.y0 >= 0.25);
  const n = 24, cand = [];
  for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) {
      const x = cx - radius + ((a + 0.5) * 2 * radius) / n, z = cz - radius + ((b + 0.5) * 2 * radius) / n;
      const edge = radius - Math.hypot(x - cx, z - cz);
      if (edge <= 0.3) continue;
      const zn = zoneOf(world, x, z).zone;
      if (ROADWAY.has(zn) || zn === 'building' || zn === 'water') continue;
      let free = edge;
      for (const fp of fps) free = Math.min(free, pointDistance(fp, x, z));
      if (free > 0.5) cand.push({ x, z, free });
    }
  }
  cand.sort((p, q) => q.free - p.free);
  const open = [];
  for (const c of cand) {
    if (open.length >= 3) break;
    if (open.some((o) => Math.hypot(o.x - c.x, o.z - c.z) < o.free + c.free)) continue;
    open.push(c);
  }
  return { objects: listed, ...(objs.length > 30 ? { more_objects: objs.length - 30 } : {}), ...(pairs.length ? { overlapping: pairs } : {}), open_space: open.map((o) => ({ center: [r1(o.x), r1(o.z)], radius: r1(o.free) })) };
}

// ---- placing from footprints ---------------------------------------------------------------------------

const unit = (x, z) => {
  const l = Math.hypot(x, z) || 1;
  return [x / l, z / l];
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const rotOf = (dir) => ((Math.atan2(dir[0], dir[1]) / D2R) % 360 + 360) % 360; // rotation_y that faces dir
/** Half extent of a footprint (half sizes hw, hd at geometry yaw) along a direction. */
const extent = (hw, hd, yaw, dir) => {
  const { u, v } = axes(yaw);
  return hw * Math.abs(dot(u, dir)) + hd * Math.abs(dot(v, dir));
};

const SIDE_DIR = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };

/** Local side of a part-built room nearest a world direction: ['x'|'z', ±1]. */
function localSide(fpT, n) {
  const { u, v } = axes(fpT.yaw);
  const a = dot(n, u), b = dot(n, v);
  return Math.abs(a) > Math.abs(b) ? ['x', Math.sign(a) || 1] : ['z', Math.sign(b) || 1];
}

/**
 * The inside of an object built from parts (a room): its walls' inner faces and its floor top, in
 * its own frame: { x0, x1, z0, z1, floor } (relative to its origin, scale included). Walls are tall,
 * thin parts along the outer edges; a side without one uses the outer edge less 0.1 m.
 */
export function interior(e) {
  const s = e.scale ?? 1;
  const boxes = (e.parts ?? []).map((p) => partBox(p, s));
  if (!boxes.length) return null;
  const X0 = Math.min(...boxes.map((b) => b.x0)), X1 = Math.max(...boxes.map((b) => b.x1));
  const Z0 = Math.min(...boxes.map((b) => b.z0)), Z1 = Math.max(...boxes.map((b) => b.z1));
  const Y0 = Math.min(...boxes.map((b) => b.y0));
  const W = X1 - X0, D = Z1 - Z0;
  let walls = 0, wallTop = Y0;
  const wall = (axis, sign) => {
    const [lo, hi, len, other0, other1] = axis === 'x' ? ['x0', 'x1', D, 'z0', 'z1'] : ['z0', 'z1', W, 'x0', 'x1'];
    const mid = axis === 'x' ? (X0 + X1) / 2 : (Z0 + Z1) / 2;
    const ext = axis === 'x' ? W : D;
    const cands = boxes.filter((b) => b[hi] - b[lo] < 0.8 && b[other1] - b[other0] >= 0.3 * len && b.y1 - b.y0 >= 1 && sign * ((b[lo] + b[hi]) / 2 - mid) > 0.25 * ext);
    if (!cands.length) return sign > 0 ? (axis === 'x' ? X1 : Z1) - 0.1 : (axis === 'x' ? X0 : Z0) + 0.1;
    walls++;
    wallTop = Math.max(wallTop, ...cands.map((b) => b.y1));
    return sign > 0 ? Math.min(...cands.map((b) => b[lo])) : Math.max(...cands.map((b) => b[hi]));
  };
  const slab = (b) => b.y1 - b.y0 < 0.4 && (b.x1 - b.x0) * (b.z1 - b.z0) >= 0.4 * W * D;
  const floors = boxes.filter((b) => slab(b) && b.y0 <= Y0 + 0.3);
  const floor = floors.length ? Math.max(...floors.map((b) => b.y1)) : 0;
  const x0 = wall('x', -1), x1 = wall('x', 1), z0 = wall('z', -1), z1 = wall('z', 1);
  const ceilings = boxes.filter((b) => slab(b) && b.y0 > floor + 1.5);
  return { x0, x1, z0, z1, floor, walls, wallTop, ceiling: ceilings.length ? Math.min(...ceilings.map((b) => b.y0)) : null };
}

/**
 * The room (an object built from parts with walls) around a point: { id, x, z, hw, hd, yaw (its
 * inside), floor, ceiling (world y; null if open) }, or null.
 */
export function roomAround(world, x, z) {
  for (const e of world.entities.values()) {
    if (e.kind !== 'object' || !(e.parts?.length >= 3) || e.template || !e.position) continue;
    const fp = footprint(world, e);
    if (!fp || pointDistance(fp, x, z) > 0) continue;
    const inn = interior(e);
    if (inn.walls < 2) continue;
    const { u, v } = axes(fp.yaw);
    const dx = x - e.position[0], dz = z - e.position[2];
    const lx = dx * u[0] + dz * u[1], lz = dx * v[0] + dz * v[1];
    if (lx < inn.x0 || lx > inn.x1 || lz < inn.z0 || lz > inn.z1) continue;
    const cx = (inn.x0 + inn.x1) / 2, cz = (inn.z0 + inn.z1) / 2;
    return { id: e.id, x: e.position[0] + u[0] * cx + v[0] * cz, z: e.position[2] + u[1] * cx + v[1] * cz, hw: (inn.x1 - inn.x0) / 2, hd: (inn.z1 - inn.z0) / 2, yaw: fp.yaw, floor: fp.base + inn.floor, ceiling: inn.ceiling === null ? null : fp.base + inn.ceiling, wallTop: fp.base + inn.wallTop };
  }
  return null;
}

/** rotation_y for a `face` option. dirToTarget: unit [x, z] from the object toward the reference. */
function faceRot(face, { dirToTarget = null, targetRot = 0, fallback = 0 } = {}) {
  if (typeof face === 'number') return ((face % 360) + 360) % 360;
  if (face === 'same') return targetRot;
  if (face === 'opposite') return (targetRot + 180) % 360;
  if (face === 'target' || face === 'center' || face === 'in') return dirToTarget ? rotOf(dirToTarget) : fallback;
  if (face === 'away' || face === 'out') return dirToTarget ? rotOf([-dirToTarget[0], -dirToTarget[1]]) : fallback;
  if (SIDE_DIR[face]) return rotOf(SIDE_DIR[face]);
  return fallback;
}

/**
 * Where an object goes for a `place` spec relative to a target object:
 *   { target, side: front|back|left|right|north|south|east|west|top|center, inside, gap, along, face }
 * left / right are as seen from the front of the target (standing in front of it, looking at it);
 * `inside` puts it inside the target (a room) against the inner face of the wall on that side;
 * `along` slides it along that side (+ = to the right as seen facing that side). Returns
 * { position: [x, y, z], rotation_y, note } or throws with a message for the assistant.
 */
export function placeRelative(world, obj, dims, place) {
  const T = world.entities.get(place.target);
  if (!T) throw new Error(`place: no entity with id ${place.target}.`);
  if (T.kind !== 'object') throw new Error(`place: ${place.target} is a ${T.kind}; place works relative to objects. Use find_spots or arrange for places in a city or on land.`);
  const dT = entityDims(T);
  const fT = footprint(world, T, dT);
  if (!fT) throw new Error(`place: the size of ${place.target} is not known yet; give a position instead.`);
  if (!dims) throw new Error('place: the size of this model is not known yet; give a position instead.');
  const side = place.side ?? (place.inside ? 'center' : 'front');
  const tRot = T.rotation_y ?? 0;
  const { u: uT, v: vT } = axes(fT.yaw);
  const tFront = axes(tRot * D2R).v; // the target's front (its facing, not its geometry turn)
  const tLeftSeen = [-axes(tRot * D2R).u[0], -axes(tRot * D2R).u[1]]; // left as seen from its front
  const along = place.along ?? 0;
  const off = (obj.facing_offset ?? 0) * D2R;
  const local = (rot, cx, cz, x, z) => {
    const { u, v } = axes(rot * D2R + off);
    return [x - (u[0] * cx + v[0] * cz), z - (u[1] * cx + v[1] * cz)];
  };
  const hw = dims.w / 2, hd = dims.d / 2;
  let x, z, rot, y = obj.position?.[1] ?? 0, note = '';

  if (side === 'top' || side === 'center') {
    const inn = side === 'center' && T.parts?.length ? interior(T) : null;
    let cx = fT.x, cz = fT.z;
    if (inn) {
      const lx = (inn.x0 + inn.x1) / 2, lz = (inn.z0 + inn.z1) / 2;
      cx = T.position[0] + uT[0] * lx + vT[0] * lz;
      cz = T.position[2] + uT[1] * lx + vT[1] * lz;
    }
    const right = [-tLeftSeen[0], -tLeftSeen[1]];
    cx += right[0] * along, cz += right[1] * along;
    rot = faceRot(place.face ?? 'same', { targetRot: tRot, fallback: tRot });
    [x, z] = local(rot, dims.cx ?? 0, dims.cz ?? 0, cx, cz);
    if (side === 'top') {
      y = obj.snap_to_ground === false ? fT.y1 : fT.y1 - surfaceAt(world, x, z, obj.zone);
      const fits = extent(hw, hd, rot * D2R + off, uT) <= fT.hw + 0.02 && extent(hw, hd, rot * D2R + off, vT) <= fT.hd + 0.02;
      if (!fits) note = `It is wider than the top of ${T.id} (${m(fT.hw * 2)} × ${m(fT.hd * 2)} m).`;
    } else if (inn) y = fT.base + inn.floor - surfaceAt(world, x, z, obj.zone);
    return { position: [r2(x), r2(y), r2(z)], rotation_y: Math.round(rot), note };
  }

  const n = SIDE_DIR[side] ?? (side === 'front' ? tFront : side === 'back' ? [-tFront[0], -tFront[1]] : side === 'left' ? tLeftSeen : side === 'right' ? [-tLeftSeen[0], -tLeftSeen[1]] : null);
  if (!n) throw new Error(`place: unknown side ${side}.`);
  if (place.inside) {
    if (!T.parts?.length) {
      // A library model taken as a room: its footprint less 0.15 m.
      const gap = place.gap ?? 0.05;
      const t = [-n[1], n[0]]; // to the right, facing that wall from inside
      rot = faceRot(place.face ?? 'target', { dirToTarget: [-n[0], -n[1]], targetRot: tRot });
      const eo = extent(hw, hd, rot * D2R + off, n);
      const inner = extent(fT.hw, fT.hd, fT.yaw, n) - 0.15;
      const cx = fT.x + n[0] * (inner - gap - eo) + t[0] * along, cz = fT.z + n[1] * (inner - gap - eo) + t[1] * along;
      [x, z] = local(rot, dims.cx ?? 0, dims.cz ?? 0, cx, cz);
      return { position: [r2(x), r2(y), r2(z)], rotation_y: Math.round(rot), note: `${T.id} is a library model: its walls were taken as its footprint less 0.15 m.` };
    }
    // A room built from parts: against the inner face of its wall on that side, on its floor.
    const inn = interior(T);
    const [ax, sg] = localSide(fT, n);
    const wn = ax === 'x' ? [uT[0] * sg, uT[1] * sg] : [vT[0] * sg, vT[1] * sg]; // the wall's outward normal, snapped to the room
    const t = [-wn[1], wn[0]];
    rot = faceRot(place.face ?? 'target', { dirToTarget: [-wn[0], -wn[1]], targetRot: tRot });
    const gap = place.gap ?? 0.05;
    const eo = extent(hw, hd, rot * D2R + off, wn), et = extent(hw, hd, rot * D2R + off, t);
    // Local coordinates: the wall plane, and the span along it.
    const wallLocal = ax === 'x' ? (sg > 0 ? inn.x1 : inn.x0) : sg > 0 ? inn.z1 : inn.z0;
    const nLocal = wallLocal - sg * (gap + eo);
    const [s0, s1] = ax === 'x' ? [inn.z0, inn.z1] : [inn.x0, inn.x1];
    // along runs to the right facing the wall: in local terms, t is ±(the other axis).
    const tl = ax === 'x' ? [0, dot(t, vT)] : [dot(t, uT), 0];
    const tSign = ax === 'x' ? Math.sign(tl[1]) || 1 : Math.sign(tl[0]) || 1;
    let mid = (s0 + s1) / 2 + tSign * along;
    const lim0 = s0 + et + 0.02, lim1 = s1 - et - 0.02;
    if (lim0 > lim1) note = `It is wider than the inside of ${T.id} along that wall.`;
    else if (mid < lim0 || mid > lim1) {
      mid = Math.min(lim1, Math.max(lim0, mid));
      note = 'along was cut short so it stays inside the walls.';
    }
    if (eo > 1.5 * et && eo > 0.6 && dims.facing !== 'measured') note += `${note ? ' ' : ''}It sticks out ${m(2 * eo)} m from the wall and spans only ${m(2 * et)} m along it: if its long side should be against the wall, the model faces sideways; give it facing_offset 90 (or 270) and place it again.`;
    const lx = ax === 'x' ? nLocal : mid, lz = ax === 'x' ? mid : nLocal;
    const cx = T.position[0] + uT[0] * lx + vT[0] * lz, cz = T.position[2] + uT[1] * lx + vT[1] * lz;
    [x, z] = local(rot, dims.cx ?? 0, dims.cz ?? 0, cx, cz);
    y = fT.base + inn.floor - surfaceAt(world, x, z, obj.zone) + (obj.position?.[1] ?? 0);
    return { position: [r2(x), r2(y), r2(z)], rotation_y: Math.round(rot), note };
  }
  // Outside, next to that side.
  const t = [n[1], -n[0]]; // to the right, facing that side from outside
  const defFace = side === 'left' || side === 'right' ? 'same' : 'target';
  rot = faceRot(place.face ?? defFace, { dirToTarget: [-n[0], -n[1]], targetRot: tRot });
  const gap = place.gap ?? 0.1;
  const eT = extent(fT.hw, fT.hd, fT.yaw, n), eo = extent(hw, hd, rot * D2R + off, n);
  const cx = fT.x + n[0] * (eT + gap + eo) + t[0] * along, cz = fT.z + n[1] * (eT + gap + eo) + t[1] * along;
  [x, z] = local(rot, dims.cx ?? 0, dims.cz ?? 0, cx, cz);
  return { position: [r2(x), r2(y), r2(z)], rotation_y: Math.round(rot), note };
}

/**
 * Poses for a group of copies (the arrange tool). dims: the size of one copy. Returns
 * { poses: [{ position, rotation_y }], notes: [] } or throws with a message for the assistant.
 */
export function arrangePoses(world, input, dims, { speaker = null } = {}) {
  const notes = [];
  const pattern = input.pattern;
  const off = (input.object?.facing_offset ?? 0) * D2R;
  const hw = dims.w / 2, hd = dims.d / 2;
  const T = input.target ? world.entities.get(input.target) : null;
  if (input.target && !T) throw new Error(`arrange: no entity with id ${input.target}.`);
  const fT = T?.kind === 'object' ? footprint(world, T) : null;
  if (T && T.kind === 'object' && !fT) throw new Error(`arrange: the size of ${T.id} is not known yet.`);
  let center = input.at ? [input.at[0], input.at[1]] : fT ? [fT.x, fT.z] : null;
  if (!center && !(input.from && input.to)) throw new Error('arrange: give at (a point [x, z]) or target (an object id).');
  const y0 = input.y ?? 0;
  const local = (rot, cx, cz) => {
    const { u, v } = axes(rot * D2R + off);
    return [r2(cx - (u[0] * (dims.cx ?? 0) + v[0] * (dims.cz ?? 0))), r2(cz - (u[1] * (dims.cx ?? 0) + v[1] * (dims.cz ?? 0)))];
  };
  const pose = (rot, cx, cz, y = y0) => {
    const [x, z] = local(rot, cx, cz);
    return { position: [x, r2(y), z], rotation_y: Math.round(((rot % 360) + 360) % 360) };
  };
  const gapDefault = { row: 0.4, grid: 0.6, ring: 0.4, around: 0.05, fill: 0.5 }[pattern];
  const gap = input.gap ?? gapDefault;
  const face = input.face;
  let count = input.count;

  if (pattern === 'around') {
    if (!fT) throw new Error('arrange around: give target, the object to put them around (a table, a fountain...).');
    count ??= 4;
    const tRot = T.rotation_y ?? 0;
    const { u, v } = axes(fT.yaw);
    const round = Math.abs(fT.hw - fT.hd) / Math.max(fT.hw, fT.hd) < 0.12 && count !== 4;
    if (round) {
      const R = Math.max(fT.hw, fT.hd) + gap + hd;
      const need = (dims.w + 0.05) / (2 * Math.sin(Math.PI / count));
      const radius = Math.max(R, need);
      if (need > R + 0.05) notes.push(`${count} of them need a circle of ${m(radius)} m, so they stand a bit away from it.`);
      return { poses: Array.from({ length: count }, (_, i) => {
        const a = (i / count) * 2 * Math.PI + (fT.yaw ?? 0);
        const dir = [Math.sin(a), Math.cos(a)];
        return pose(faceRot(face ?? 'target', { dirToTarget: [-dir[0], -dir[1]], targetRot: tRot }), fT.x + dir[0] * radius, fT.z + dir[1] * radius);
      }), notes };
    }
    // A rectangle: long sides first, an end each from six on (the head of the table).
    const long = fT.hw >= fT.hd ? 'x' : 'z';
    const L = long === 'x' ? fT.hw * 2 : fT.hd * 2, S = long === 'x' ? fT.hd * 2 : fT.hw * 2;
    const cap = (len) => Math.max(0, Math.floor((len + 0.05) / (dims.w + 0.05)));
    const capL = cap(L), capS = cap(S);
    let ends = count >= 5 ? (count % 2 ? 1 : 2) : 0;
    ends = Math.min(ends, 2 * capS);
    let rest = count - ends;
    let longA = Math.min(capL, Math.ceil(rest / 2)), longB = Math.min(capL, rest - longA);
    if (longA + longB < rest) {
      const more = rest - longA - longB;
      ends = Math.min(2 * capS, ends + more);
    }
    const endA = Math.ceil(ends / 2), endB = ends - endA;
    const placed = longA + longB + endA + endB;
    if (placed < count) notes.push(`Only ${placed} fit around ${T.id} with ${m(dims.w)} m each; placed ${placed}.`);
    const axis = long === 'x' ? u : v, cross2 = long === 'x' ? v : u; // along the long side; across it
    const sides = [
      [cross2, longA, L, axis], [[-cross2[0], -cross2[1]], longB, L, axis],
      [axis, endA, S, cross2], [[-axis[0], -axis[1]], endB, S, cross2],
    ];
    const poses = [];
    const tight = sides.filter(([, k, len]) => k > 1 && len / k - dims.w < 0.15);
    if (tight.length) {
      const [, k, len] = tight[0];
      notes.push(`They stand close together (${Math.max(0, Math.round((len / k - dims.w) * 100))} cm apart along a ${m(len)} m side): ${T.id} is small for ${count}. Something about ${m(k * (dims.w + 0.3))} m long seats them comfortably (or use fewer).`);
    }
    for (const [n, k, len, t] of sides) {
      for (let i = 0; i < k; i++) {
        const a = ((i + 0.5) / k - 0.5) * len;
        const rot = faceRot(face ?? 'target', { dirToTarget: [-n[0], -n[1]], targetRot: tRot });
        const eT = extent(fT.hw, fT.hd, fT.yaw, n), eo = extent(hw, hd, rot * D2R + off, n);
        poses.push(pose(rot, fT.x + n[0] * (eT + gap + eo) + t[0] * a, fT.z + n[1] * (eT + gap + eo) + t[1] * a));
      }
    }
    return { poses, notes };
  }

  if (pattern === 'ring') {
    count ??= 6;
    const base = fT ? Math.hypot(fT.hw, fT.hd) + gap + hd : 0;
    const need = (Math.max(dims.w, dims.d) + gap) / (2 * Math.sin(Math.PI / Math.max(count, 2)));
    let radius = input.radius ?? Math.max(base, need, 1);
    if (input.radius && input.radius < need) notes.push(`At radius ${m(input.radius)} m they touch; ${m(need)} m keeps a gap of ${m(gap)} m.`);
    const start = ((input.heading ?? 0) * D2R);
    return { poses: Array.from({ length: count }, (_, i) => {
      const a = start + (i / count) * 2 * Math.PI;
      const dir = [Math.sin(a), Math.cos(a)];
      const rot = faceRot(face ?? 'center', { dirToTarget: [-dir[0], -dir[1]], targetRot: T?.rotation_y ?? 0 });
      return pose(rot, center[0] + dir[0] * radius, center[1] + dir[1] * radius);
    }), notes };
  }

  // Facing toward the speaker side unless told: the perpendicular of `dir` that points at them.
  const towardSpeaker = (dir, c) => {
    const p1 = [dir[1], -dir[0]], p2 = [-dir[1], dir[0]];
    if (!speaker) return p1;
    const to = [speaker[0] - c[0], speaker[2] - c[1]];
    return dot(p1, to) >= dot(p2, to) ? p1 : p2;
  };

  if (pattern === 'row') {
    count ??= 5;
    let dir, len = null, roadRot = null, street = null;
    if (input.from && input.to) {
      dir = unit(input.to[0] - input.from[0], input.to[1] - input.from[1]);
      len = Math.hypot(input.to[0] - input.from[0], input.to[1] - input.from[1]);
      center = [(input.from[0] + input.to[0]) / 2, (input.from[1] + input.to[1]) / 2];
    } else if (input.along_street) {
      const f = zoneOf(world, center[0], center[1]);
      if (f.zone !== 'sidewalk') throw new Error(`arrange along_street: [${center.map(Math.round).join(', ')}] is ${f.zone}, not a sidewalk. Use find_spots with zone "sidewalk" for a point on one.`);
      street = f;
      const a = f.along_deg * D2R;
      dir = [Math.sin(a), Math.cos(a)];
      roadRot = f.faces_road_deg;
    } else {
      const h = (input.heading ?? 90) * D2R;
      dir = [Math.sin(h), Math.cos(h)];
    }
    const perp = roadRot !== null ? axes(roadRot * D2R).v : towardSpeaker(dir, center);
    const rot = face === 'road' ? roadRot ?? rotOf(perp) : face === 'away' ? (roadRot !== null ? (roadRot + 180) % 360 : rotOf([-perp[0], -perp[1]])) : face === 'along' ? rotOf(dir) : face === undefined ? rotOf(perp) : faceRot(face, { fallback: rotOf(perp) });
    const e = extent(hw, hd, rot * D2R + off, dir);
    if (street) {
      // Set back from the curb so the whole footprint is on the sidewalk, 0.5 m from the curb.
      const roadDir = axes(street.faces_road_deg * D2R).v;
      const depth = extent(hw, hd, rot * D2R + off, roadDir);
      const want = 0.5 + depth;
      if (2 * depth + 0.5 > 4.3) notes.push(`They are ${m(2 * depth)} m deep: more than the sidewalk (4.5 m) holds, so they reach into the plaza or block behind it.`);
      const shift = street.curb_distance - want;
      center = [center[0] + roadDir[0] * shift, center[1] + roadDir[1] * shift];
    }
    let step = 2 * e + gap;
    if (street) {
      // Keep the row on this stretch of sidewalk: how far it runs each way from the spot.
      const reach = (sign) => {
        let d = 0;
        while (d < 400) {
          const x = center[0] + dir[0] * sign * (d + 0.5), z = center[1] + dir[1] * sign * (d + 0.5);
          if (zoneOf(world, x, z).zone !== 'sidewalk') break;
          d += 0.5;
        }
        return d;
      };
      const back = reach(-1), ahead = reach(1);
      const fits = Math.max(1, Math.floor((back + ahead - 2 * e - 0.6) / step) + 1);
      if (fits < count) {
        notes.push(`This stretch of sidewalk (${m(back + ahead)} m between corners) holds ${fits}; placed ${fits}. Put the rest on another stretch (find_spots), or use a smaller gap.`);
        count = fits;
      }
      const L = (count - 1) * step + 2 * e;
      const shift = Math.min(Math.max(0, -back + 0.3 + L / 2), ahead - 0.3 - L / 2);
      center = [center[0] + dir[0] * shift, center[1] + dir[1] * shift];
    }
    if (len !== null && count > 1) {
      const even = len / (count - 1);
      if (even + 1e-6 < 2 * e) notes.push(`${count} of them do not fit between from and to without touching (${m(len)} m for ${m(count * 2 * e)} m of them); spaced at ${m(step)} m instead, centered there.`);
      else step = even;
    }
    return { poses: Array.from({ length: count }, (_, i) => {
      const a = (i - (count - 1) / 2) * step;
      return pose(rot, center[0] + dir[0] * a, center[1] + dir[1] * a);
    }), notes, span: r1((count - 1) * step + 2 * e) };
  }

  if (pattern === 'grid') {
    const h = (input.heading ?? 90) * D2R;
    const dir = [Math.sin(h), Math.cos(h)];
    const perp = towardSpeaker(dir, center);
    const rot = face === undefined ? rotOf(perp) : face === 'along' ? rotOf(dir) : faceRot(face, { fallback: rotOf(perp) });
    const ec = extent(hw, hd, rot * D2R + off, dir), er = extent(hw, hd, rot * D2R + off, perp);
    const sc = 2 * ec + gap, sr = 2 * er + gap;
    let cols = input.columns, rows = input.rows;
    if (input.size && !count && !cols && !rows) {
      cols = Math.max(1, Math.floor((input.size[0] + gap) / sc));
      rows = Math.max(1, Math.floor((input.size[1] + gap) / sr));
      count = Math.min(cols * rows, 60);
    }
    count ??= (cols && rows ? cols * rows : 9);
    cols ??= rows ? Math.ceil(count / rows) : Math.ceil(Math.sqrt(count));
    rows ??= Math.ceil(count / cols);
    const poses = [];
    for (let r = 0; r < rows && poses.length < count; r++) {
      for (let c = 0; c < cols && poses.length < count; c++) {
        const a = (c - (cols - 1) / 2) * sc, b = (r - (rows - 1) / 2) * sr;
        poses.push(pose(rot, center[0] + dir[0] * a - perp[0] * b, center[1] + dir[1] * a - perp[1] * b));
      }
    }
    return { poses, notes, span: [r1((cols - 1) * sc + 2 * ec), r1((rows - 1) * sr + 2 * er)] };
  }

  if (pattern === 'fill') {
    // Random spots inside an area, none overlapping each other or anything already there.
    count ??= 10;
    const rand = mulberry32((input.seed ?? 1) * 7919 + 13);
    let area;
    if (input.size) {
      const h = (input.heading ?? 0) * D2R;
      area = { x: center[0], z: center[1], hw: input.size[0] / 2, hd: input.size[1] / 2, yaw: h };
    } else if (fT && !input.radius) {
      if (T.parts?.length) {
        const inn = interior(T);
        const { u, v } = axes(fT.yaw);
        const lx = (inn.x0 + inn.x1) / 2, lz = (inn.z0 + inn.z1) / 2;
        area = { x: T.position[0] + u[0] * lx + v[0] * lz, z: T.position[2] + u[1] * lx + v[1] * lz, hw: (inn.x1 - inn.x0) / 2, hd: (inn.z1 - inn.z0) / 2, yaw: fT.yaw };
      } else area = { ...fT };
    } else area = { x: center[0], z: center[1], r: input.radius ?? 10 };
    const skip = new Set(T ? [T.id] : []);
    const obs = obstacles(world, skip).map(({ b }) => b).filter((b) => b.y1 - b.y0 > 0.12 && b.y0 < (fT?.base ?? 0) + 2.5);
    const placed = [];
    const tries = count * 300;
    for (let k = 0; k < tries && placed.length < count; k++) {
      let x, z;
      if (area.r !== undefined) {
        const a = rand() * 2 * Math.PI, rr = Math.sqrt(rand()) * area.r;
        x = area.x + Math.sin(a) * rr, z = area.z + Math.cos(a) * rr;
      } else {
        const { u, v } = axes(area.yaw);
        const a = (rand() * 2 - 1) * area.hw, b = (rand() * 2 - 1) * area.hd;
        x = area.x + u[0] * a + v[0] * b, z = area.z + u[1] * a + v[1] * b;
      }
      const rot = face === undefined || face === 'random' ? Math.round(rand() * 360) : faceRot(face, { dirToTarget: unit((fT?.x ?? center[0]) - x, (fT?.z ?? center[1]) - z), targetRot: T?.rotation_y ?? 0, fallback: 0 });
      const fp = { x, z, hw: hw + gap / 2, hd: hd + gap / 2, yaw: rot * D2R + off };
      // Inside the area entirely.
      if (area.r !== undefined ? corners(fp).some(([px, pz]) => Math.hypot(px - area.x, pz - area.z) > area.r) : corners(fp).some(([px, pz]) => pointDistance(area, px, pz) > 1e-6)) continue;
      if (placed.some((p) => overlapArea(p, fp) > 0)) continue;
      const tight = { ...fp, hw, hd };
      if (obs.some((b) => overlapArea(b, tight) > 0.005)) continue;
      const zn = zoneOf(world, x, z).zone;
      if (!input.object?.zone && (ROADWAY.has(zn) || zn === 'building' || zn === 'water') && kindOf([input.object?.name]) !== 'vehicle') continue;
      placed.push(fp);
    }
    if (placed.length < count) notes.push(`Only ${placed.length} of ${count} fit there without overlapping.`);
    let floorY = y0;
    if (T?.parts?.length && fT) floorY = y0 + interior(T).floor + (T.position[1] ?? 0);
    return { poses: placed.map((fp) => pose((fp.yaw - off) / D2R, fp.x, fp.z, floorY)), notes };
  }
  throw new Error(`arrange: unknown pattern ${pattern}.`);
}
