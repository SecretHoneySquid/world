// Finds the wheels of a car model (parts from loadModelParts) so traffic can spin them.
// Wheels are found by name (node path or material: wheel, tire/tyre, rim, hubcap, rad) and
// then checked by shape: round in y/z, plausible size, the tire touching the ground. A mesh
// holding several wheels is cut into one geometry per wheel, so each one spins around its
// own center. Steered (turned) front wheels are turned straight first.
// Models with no usable names (one merged mesh, or garbled names) fall back to shape only:
// separate round pieces touching the ground at four places are cut out of their mesh.

import * as THREE from 'three';

const WORDS = new Set(['wheel', 'wheels', 'tire', 'tires', 'tyre', 'tyres', 'rim', 'rims', 'hubcap', 'hubcaps', 'rad', 'räder', 'raeder']);
// Never spun even when a wheel word is in the name: the steering wheel, a spare on the
// back, and the parts around a wheel that stay still (brakes, fenders, suspension).
const NOT = new Set(['steering', 'steer', 'spare', 'brake', 'brakes', 'caliper', 'calipers', 'fender', 'fenders', 'arch', 'arches', 'mudguard', 'mudguards', 'mudflap', 'mudflaps', 'well', 'wells', 'suspension', 'strut', 'struts', 'knuckle']);

const SPLIT_X = 1.0; // a wheel mesh wider than this (m) holds both sides
const SPLIT_Z = 1.2; // ... longer than this holds both axles
const GAP = 0.1; // triangles further apart than this along z belong to different axles
const MAX_STEER = (40 * Math.PI) / 180;

/** "Tire_FL.003" -> ["tire", "fl", "003"], "steeringWheel" -> ["steering", "wheel"]. */
function words(s) {
  return String(s ?? '')
    .replace(/([a-z])(?=[A-Z])/g, '$1 ')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/([A-Za-z])(?=\d)/g, '$1 ')
    .replace(/(\d)(?=[A-Za-z])/g, '$1 ')
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/)
    .filter(Boolean);
}

/** true: named like a wheel; false: named like a part that must not spin; null: neither. */
function wheelName(part) {
  const w = [...words(part.name), ...[part.material].flat().flatMap((m) => words(m?.name))];
  if (w.some((x) => NOT.has(x))) return false;
  return w.some((x) => WORDS.has(x)) ? true : null;
}

const oneMaterial = (part) => [part.material].flat().length === 1 && !(part.geometry.groups?.length > 1);

/** Vertex positions in car space, and the triangle list. */
function carSpace(part) {
  const g = part.geometry;
  const p = g.attributes.position;
  const e = part.matrix.elements;
  const pos = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    pos[3 * i] = e[0] * x + e[4] * y + e[8] * z + e[12];
    pos[3 * i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    pos[3 * i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  const idx = g.index ? g.index.array : null;
  return { pos, idx, tris: Math.floor((idx ? idx.length : p.count) / 3), count: p.count };
}

const corner = (cs, t, k) => (cs.idx ? cs.idx[3 * t + k] : 3 * t + k);
const allVerts = (cs) => Array.from({ length: cs.count }, (_, v) => v);

function vertsOf(cs, tris) {
  const seen = new Uint8Array(cs.count);
  const out = [];
  for (const t of tris) {
    for (let k = 0; k < 3; k++) {
      const v = corner(cs, t, k);
      if (!seen[v]) (seen[v] = 1), out.push(v);
    }
  }
  return out;
}

/** Box, center and the axle direction (smallest spread in x/z) of some vertices. */
function measure(pos, verts) {
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  let n = 0, sx = 0, sz = 0, sxx = 0, szz = 0, sxz = 0;
  for (const v of verts) {
    const x = pos[3 * v], y = pos[3 * v + 1], z = pos[3 * v + 2];
    min.set(Math.min(min.x, x), Math.min(min.y, y), Math.min(min.z, z));
    max.set(Math.max(max.x, x), Math.max(max.y, y), Math.max(max.z, z));
    n++, (sx += x), (sz += z), (sxx += x * x), (szz += z * z), (sxz += x * z);
  }
  const mx = sx / n, mz = sz / n;
  const cxx = sxx / n - mx * mx, czz = szz / n - mz * mz, cxz = sxz / n - mx * mz;
  const h = Math.hypot((cxx - czz) / 2, cxz);
  const ratio = ((cxx + czz) / 2 + h) / Math.max(1e-12, (cxx + czz) / 2 - h);
  // Major spread = rolling direction; the axle is across it. 0 = straight along x.
  let steer = 0.5 * Math.atan2(2 * cxz, cxx - czz) + Math.PI / 2;
  while (steer > Math.PI / 2) steer -= Math.PI;
  while (steer <= -Math.PI / 2) steer += Math.PI;
  return { min, max, center: min.clone().add(max).multiplyScalar(0.5), steer, ratio, verts };
}

/** Extents of the vertices once turned by `steer` around `c` (straightened). */
function straightExtents(pos, verts, c, steer) {
  const co = Math.cos(steer), si = Math.sin(steer);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const v of verts) {
    const dx = pos[3 * v] - c.x, dz = pos[3 * v + 2] - c.z;
    const x = dx * co + dz * si, z = -dx * si + dz * co;
    x0 = Math.min(x0, x), (x1 = Math.max(x1, x)), (z0 = Math.min(z0, z)), (z1 = Math.max(z1, z));
  }
  return { x: x1 - x0, z: z1 - z0 };
}

/** Triangle lists, one per wheel: by side (sign of x) and by axle (runs along z). */
function splitWheels(cs) {
  const { pos, tris } = cs;
  const lo = new Float32Array(tris), hi = new Float32Array(tris);
  const sides = [[], []];
  for (let t = 0; t < tris; t++) {
    let x = 0, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < 3; k++) {
      const v = corner(cs, t, k);
      x += pos[3 * v];
      z0 = Math.min(z0, pos[3 * v + 2]);
      z1 = Math.max(z1, pos[3 * v + 2]);
    }
    lo[t] = z0;
    hi[t] = z1;
    sides[x >= 0 ? 1 : 0].push(t);
  }
  const groups = [];
  for (const list of sides) {
    list.sort((a, b) => lo[a] - lo[b]);
    let cur = null, end = -Infinity;
    for (const t of list) {
      if (!cur || lo[t] > end + GAP) groups.push((cur = []));
      end = Math.max(end, hi[t]);
      cur.push(t);
    }
  }
  return groups;
}

/** Triangle lists of the connected pieces (vertices at the same spot count as joined). */
function components(cs) {
  const { pos, tris, count } = cs;
  const key = new Map();
  const id = new Int32Array(count);
  for (let v = 0; v < count; v++) {
    const k = `${Math.round(pos[3 * v] * 1e4)},${Math.round(pos[3 * v + 1] * 1e4)},${Math.round(pos[3 * v + 2] * 1e4)}`;
    let i = key.get(k);
    if (i === undefined) key.set(k, (i = key.size));
    id[v] = i;
  }
  const up = Int32Array.from({ length: key.size }, (_, i) => i);
  const root = (a) => {
    while (up[a] !== a) a = up[a] = up[up[a]];
    return a;
  };
  for (let t = 0; t < tris; t++) {
    const a = root(id[corner(cs, t, 0)]);
    for (let k = 1; k < 3; k++) {
      const b = root(id[corner(cs, t, k)]);
      if (a !== b) up[b] = a;
    }
  }
  const groups = new Map();
  for (let t = 0; t < tris; t++) {
    const r = root(id[corner(cs, t, 0)]);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  }
  return [...groups.values()];
}

/** A new geometry with only these triangles (same local space, all attributes kept). */
function subset(geometry, cs, tris) {
  const remap = new Int32Array(cs.count).fill(-1);
  const order = [];
  const index = new Uint32Array(tris.length * 3);
  tris.forEach((t, j) => {
    for (let k = 0; k < 3; k++) {
      const v = corner(cs, t, k);
      if (remap[v] < 0) (remap[v] = order.length), order.push(v);
      index[3 * j + k] = remap[v];
    }
  });
  const out = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(geometry.attributes)) {
    const k = a.itemSize;
    const src = a.isInterleavedBufferAttribute ? a.data.array : a.array;
    const stride = a.isInterleavedBufferAttribute ? a.data.stride : k;
    const offset = a.isInterleavedBufferAttribute ? a.offset : 0;
    const arr = new src.constructor(order.length * k);
    order.forEach((v, j) => {
      for (let c = 0; c < k; c++) arr[j * k + c] = src[v * stride + offset + c];
    });
    out.setAttribute(name, new THREE.BufferAttribute(arr, k, a.normalized));
  }
  out.setIndex(new THREE.BufferAttribute(order.length > 65535 ? index : new Uint16Array(index), 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/** A tire (or whole wheel): round in y/z once straightened, wheel-sized, on the ground. */
function isTire(p, spaces, height) {
  const { m } = p;
  const d = m.max.y - m.min.y;
  const r = d / 2;
  if (r < 0.15 || r > 0.8 || m.min.y > Math.max(0.1, 0.3 * r, 0.05 * height)) return false;
  const steer = m.ratio > 3 && Math.abs(m.steer) > (2 * Math.PI) / 180 && Math.abs(m.steer) < MAX_STEER ? m.steer : 0;
  const s = straightExtents(spaces.get(p.partIndex).pos, m.verts, m.center, steer);
  p.steer = steer;
  p.thick = s.x;
  return Math.abs(d - s.z) <= 0.2 * Math.max(d, s.z) && s.x < d;
}

/** Whether a piece sits centered inside wheel w (a rim, hubcap, or the other tire of a pair). */
function fits(p, w, loose, spaces) {
  const { m } = p;
  const d = m.max.y - m.min.y;
  if (Math.abs(m.center.y - w.center.y) > 0.2 * w.radius || Math.abs(m.center.z - w.center.z) > 0.2 * w.radius) return false;
  if (d / 2 > w.radius * 1.06 || Math.abs(m.center.x - w.center.x) > w.half + 0.1) return false;
  const s = straightExtents(spaces.get(p.partIndex).pos, m.verts, m.center, w.steer);
  return Math.abs(d - s.z) <= (loose ? 0.3 : 0.2) * Math.max(d, s.z);
}

/** Groups pieces into wheels: each tire starts one, centered pieces join it. */
function gather(pieces, spaces, height) {
  const sets = [];
  const used = new Set();
  const size = (p) => p.m.max.y - p.m.min.y;
  const tires = pieces.filter((p) => isTire(p, spaces, height)).sort((a, b) => size(b) - size(a));
  for (const p of tires) {
    const w = sets.find((w) => fits(p, w, false, spaces));
    if (w) w.members.push(p);
    else sets.push({ center: p.m.center.clone(), radius: size(p) / 2, half: p.thick / 2, steer: p.steer, members: [p] });
    used.add(p);
  }
  for (const p of pieces) {
    if (used.has(p)) continue;
    const w = sets.find((w) => fits(p, w, true, spaces));
    if (w) w.members.push(p), used.add(p);
  }
  return { sets, used };
}

const cache = new WeakMap();

/**
 * The wheels of a car model, ready to spin around the car-space x axis.
 * Returns { wheels, drop, rest, count }:
 *  - wheels: [{ partIndex, geometry, matrix, center, radius, axis: 'x', wheel, split, steer, name }]
 *    One entry per mesh that turns: draw `geometry` with parts[partIndex].material and
 *    `matrix` (car space, already straightened if the model had its front wheels turned).
 *    `center` (car space) and `radius` (m) are shared by all meshes of one wheel (tire,
 *    rim, hubcap); `wheel` numbers the physical wheels, `count` is how many there are.
 *  - drop: Set of part indices replaced by `wheels` (whole or cut up): do not draw them.
 *  - rest: [{ partIndex, geometry, matrix }] what is left of a dropped part once its wheels
 *    were cut out (a car modelled as one mesh): draw these as static parts instead.
 * Models without recognizable wheels return { wheels: [], drop: empty, rest: [], count: 0 }.
 */
export function findWheels(parts, size) {
  if (cache.has(parts)) return cache.get(parts);
  const height = size?.y ?? 1.5;
  const spaces = new Map();
  const space = (i) => {
    if (!spaces.has(i)) spaces.set(i, carSpace(parts[i]));
    return spaces.get(i);
  };

  // 1. By name. A mesh holding several wheels is cut per side and axle.
  const named = [];
  parts.forEach((part, i) => {
    if (wheelName(part) !== true || !oneMaterial(part)) return;
    const cs = space(i);
    const all = measure(cs.pos, allVerts(cs));
    if (all.max.x - all.min.x > SPLIT_X || all.max.z - all.min.z > SPLIT_Z) {
      const groups = splitWheels(cs);
      if (groups.length < 2) return;
      for (const tris of groups) named.push({ partIndex: i, tris, m: measure(cs.pos, vertsOf(cs, tris)) });
    } else named.push({ partIndex: i, tris: null, m: all });
  });
  // A cut-up mesh counts only if every piece found its wheel; otherwise it stays static.
  let sets = [];
  const excluded = new Set();
  for (let pass = 0; pass < 8; pass++) {
    const live = named.filter((p) => !excluded.has(p.partIndex));
    const g = gather(live, spaces, height);
    sets = g.sets;
    const bad = live.filter((p) => p.tris && !g.used.has(p));
    if (!bad.length) break;
    for (const p of bad) excluded.add(p.partIndex);
  }
  // Unnamed parts centered inside a wheel and round (hubcaps, nuts, brake discs) turn
  // with it; parts off the axle (calipers, fenders) never pass this.
  if (sets.length) {
    const taken = new Set(sets.flatMap((w) => w.members.map((p) => p.partIndex)));
    const box = new THREE.Box3();
    const c = new THREE.Vector3();
    parts.forEach((part, i) => {
      if (taken.has(i) || wheelName(part) === false || !oneMaterial(part)) return;
      if (!part.geometry.boundingBox) part.geometry.computeBoundingBox();
      box.copy(part.geometry.boundingBox).applyMatrix4(part.matrix).getCenter(c);
      const near = (w) => Math.abs(c.y - w.center.y) < 0.2 * w.radius && Math.abs(c.z - w.center.z) < 0.2 * w.radius && box.max.y - box.min.y < 2.1 * w.radius && Math.abs(c.x - w.center.x) < w.half + 0.1;
      const w = sets.find(near);
      if (!w) return;
      const p = { partIndex: i, tris: null, m: measure(space(i).pos, allVerts(space(i))) };
      if (fits(p, w, true, spaces)) w.members.push(p);
    });
  }

  // 2. By shape only, when no name helped: connected pieces of every mesh, cut out.
  if (!sets.length) {
    const pieces = [];
    parts.forEach((part, i) => {
      if (wheelName(part) === false || !oneMaterial(part)) return;
      const cs = space(i);
      const comps = components(cs);
      if (comps.length > 4000) return; // a scan or a mesh of crumbs, not a car part
      for (const tris of comps) pieces.push({ partIndex: i, tris, m: measure(cs.pos, vertsOf(cs, tris)) });
    });
    const g = gather(pieces, spaces, height);
    if (g.sets.length >= 4) sets = g.sets; // a car has four wheels; fewer is a coincidence
  }

  // One geometry per wheel and part; what is left of a cut part stays static.
  const wheels = [];
  const drop = new Set();
  const usedTris = new Map(); // part index -> triangles taken by wheels
  const turn = new THREE.Matrix4();
  sets.forEach((w, k) => {
    const c = w.center;
    // Straighten turned wheels: rotate around the vertical through the wheel center.
    if (w.steer) turn.makeTranslation(c.x, c.y, c.z).multiply(new THREE.Matrix4().makeRotationY(w.steer)).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z));
    const byPart = new Map();
    for (const p of w.members) {
      if (!byPart.has(p.partIndex)) byPart.set(p.partIndex, []);
      byPart.get(p.partIndex).push(p);
    }
    for (const [i, ps] of byPart) {
      const part = parts[i];
      const whole = ps.some((p) => !p.tris);
      const tris = whole ? null : ps.flatMap((p) => p.tris);
      if (tris) {
        if (!usedTris.has(i)) usedTris.set(i, new Uint8Array(space(i).tris));
        for (const t of tris) usedTris.get(i)[t] = 1;
      }
      wheels.push({
        partIndex: i,
        geometry: tris ? subset(part.geometry, space(i), tris) : part.geometry,
        matrix: w.steer ? turn.clone().multiply(part.matrix) : part.matrix,
        center: c.clone(),
        radius: w.radius,
        axis: 'x',
        wheel: k,
        split: !!tris,
        steer: (w.steer * 180) / Math.PI,
        name: part.name,
      });
      drop.add(i);
    }
  });
  const rest = [];
  for (const [i, used] of usedTris) {
    const left = [];
    for (let t = 0; t < used.length; t++) if (!used[t]) left.push(t);
    if (left.length) rest.push({ partIndex: i, geometry: subset(parts[i].geometry, space(i), left), matrix: parts[i].matrix });
  }
  const out = { wheels, drop, rest, count: sets.length };
  cache.set(parts, out);
  return out;
}
