// The ground and nature under destruction, browser half (docs/destruction.md). destruction.js loads
// this file; server/destruct-terrain.js decides what happens, this shows it.
//
//   '@craters'  The crater list (record "@craters", data.c = [[x, z, R, D], ...]) dents the land:
//               - heights: every terrain's height field answers with the craters in (entities.ground,
//                 placement, snapping, water depth, walking in fly mode);
//               - the drawn terrain: the coarse cells a crater touches are cut out of the terrain mesh
//                 (degenerate triangles in its index, only those) and a finer patch mesh fills them,
//                 the old surface plus the dent, with a scorched, dug-up look. Only the patches of
//                 craters that changed are rebuilt, in a worker (crater-worker.js, crater-patch.js);
//               - the collider: the terrain heightfield drops well below every patch (so it never
//                 holds anything up there) and a fine heightfield per patch carries the dent;
//               - water: the depth texture is baked again over the crater (water.js rebakeArea);
//               - scatters: copies on the ground follow the dent; grass, flowers and other small
//                 plants inside a crater are gone (no records: worked out from the craters);
//               - clods of dirt over the rim, flying out of a new crater (destruct-marks.js, which
//                 also draws '@marks', the blast marks where the ground does not dent).
//               City ground does not dent: its pits ('@pits') are destruct-pits.js's, loaded here.
//               What follows a change is spread over frames (BUDGET ms a frame; drain()).
//               Not followed: placed objects already standing there keep their height (pickups wake
//               up and fall in); new ones snap onto the dented ground.
//   'scatter'   Records "<scatter id>#i<n>" (data.k): 'fall' / 'snap' trees fall (a rod tipping over
//               its foot, then a short bounce) and rest as fallen trunks with a collider; 'snap'
//               leaves a stump; 'flat' bushes are squashed, 'gone' ones vanish; rocks 'crack' in two
//               and 'crumble' to pieces. The copy leaves the scatter's instanced set (and its shadow
//               twins, instcull.js) and its collider (solids.js); a "felled" set of instanced meshes
//               with the same parts draws what is left of it. Everything is worked out from the
//               records and the craters, so a reload or a late joiner sees the same.
//
// Hooks into entities.js: entities.placeScatter (wrapped: copies placed on the ground without
// craters, so their indices never change, then moved and flagged), entities.viewHooks (new views),
// view.redraw (scatter views). Flags on a copy: hidden (not drawn by the scatter), gone (no collider).

import * as THREE from 'three';
import { destruction, puffs, capMaterial } from './destruction.js';
import { hooks } from './interact-api.js';
import { placeScatter, onGround, scatterClass, cratersOf, craterDelta, near, CRATER } from './destruct-ground.js';
import { rng, seedOf } from './destruct-data.js';
import { partsOf, trunkOf } from './solids.js';
import { buildPatch } from './crater-patch.js';
import { setCraterRubble, useDrawnGround } from './destruct-marks.js'; // also '@marks': blast marks on paving, parks, floors
import { pitSquares, pitSquaresVersion } from './destruct-pits.js'; // '@pits': craters in city ground

const KEY = '@craters';
const CELL = 32; // m, crater lookup grid
const LOWER = 80; // m the terrain collider drops under a crater patch
const NONE = [];
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _e = new THREE.Euler();
const _p = new THREE.Vector3(), _s = new THREE.Vector3(), _v = new THREE.Vector3();

let E = null; // entities.js
const stats = { patches: 0, patchVerts: 0, felled: 0, waterRebakes: 0, max: {} };
/** Longest run of each piece of work (ms), for tests and tuning. */
function timed(name, fn) {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    if (!(stats.max[name] >= ms)) stats.max[name] = +ms.toFixed(2);
  }
}

// ---- craters: the list and the lookup ----------------------------------------------------------------

let craters = [];
let cellIndex = new Map();
let suspended = 0; // > 0 while scatters are placed: the ground without craters
const ckey = (i, j) => (i + 32768) * 65536 + (j + 32768);

function indexCraters() {
  cellIndex = new Map();
  for (const c of craters) {
    const k = c[2] * CRATER.scorch;
    for (let i = Math.floor((c[0] - k) / CELL); i <= Math.floor((c[0] + k) / CELL); i++) {
      for (let j = Math.floor((c[1] - k) / CELL); j <= Math.floor((c[1] + k) / CELL); j++) {
        const key = ckey(i, j);
        const l = cellIndex.get(key);
        if (l) l.push(c);
        else cellIndex.set(key, [c]);
      }
    }
  }
}

const cratersAt = (x, z) => cellIndex.get(ckey(Math.floor(x / CELL), Math.floor(z / CELL))) ?? NONE;

/** Height change of the ground at (x, z) from craters (0 without). */
export function dentAt(x, z) {
  if (suspended || !craters.length) return 0;
  const l = cratersAt(x, z);
  return l.length ? craterDelta(l, x, z) : 0;
}

const inBowl = (x, z, k = 0.95) => cratersAt(x, z).some((c) => Math.hypot(x - c[0], z - c[1]) < c[2] * k);

/** The terrain's height function answers with the craters in. */
function wrapField(f) {
  if (!f || f.dentBase) return;
  const base = f.heightAt;
  f.dentBase = base;
  f.heightAt = (x, z) => base(x, z) + dentAt(x, z);
}

// ---- terrain: patches over the craters ------------------------------------------------------------------

const terrains = new Map(); // terrain id -> state

function addTerrain(view) {
  wrapField(view.field);
  const e = view.entity, mesh = view.object, geo = mesh?.geometry;
  const res = mesh?.userData?.terrainRes ?? Math.min(256, Math.max(16, e.resolution ?? 128)); // the mesh's own grid (terrain.js)
  const row = res + 1;
  if (!geo?.index || geo.attributes.position?.count !== row * row || !geo.attributes.normal) return;
  const [cx, cz] = e.center ?? [0, 0];
  const T = {
    id: e.id, view, e, mesh, geo, res, row, step: e.size / res, x0: cx - e.size / 2, z0: cz - e.size / 2, cx, cz,
    patches: new Map(), built: new Map(), want: null, queue: [], inflight: 0, gen: 0, hidden: new Set(), H0: null, cellTri: null, idx0: null, phys: { coarse: null, fine: new Map() }, physDirty: false,
  };
  terrains.set(e.id, T);
  refreshTerrain(T);
}

function dropTerrain(T) {
  for (const p of [...T.patches.values(), ...T.built.values()]) removePatch(p);
  T.patches.clear();
  T.built.clear();
  const ph = hooks.physics;
  if (ph?.ready) for (const f of T.phys.fine.values()) ph.removeFixed(f.c);
  T.phys.fine.clear();
  terrains.delete(T.id);
}

/** Groups of craters whose patches touch (cell rects, +1 cell all round for the collider). */
function groupsFor(T, list) {
  const lim = T.res - 2;
  const rects = [];
  for (const c of list) {
    const k = c[2] * CRATER.scorch;
    const r = [Math.floor((c[0] - k - T.x0) / T.step), Math.floor((c[1] - k - T.z0) / T.step), Math.floor((c[0] + k - T.x0) / T.step), Math.floor((c[1] + k - T.z0) / T.step)];
    r[0] = Math.max(1, r[0]);
    r[1] = Math.max(1, r[1]);
    r[2] = Math.min(lim, r[2]);
    r[3] = Math.min(lim, r[3]);
    if (r[0] > r[2] || r[1] > r[3]) continue;
    rects.push({ r, list: [c] });
  }
  // Craters whose cells overlap share one patch. (Patches side by side are fine: no crater reaches
  // across their border. Their collider rects may overlap: each carries every crater there.)
  const touch = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  for (let merged = true; merged; ) {
    merged = false;
    outer: for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        if (!touch(rects[i].r, rects[j].r)) continue;
        const a = rects[i], b = rects[j];
        a.r = [Math.min(a.r[0], b.r[0]), Math.min(a.r[1], b.r[1]), Math.max(a.r[2], b.r[2]), Math.max(a.r[3], b.r[3])];
        a.list.push(...b.list);
        rects.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return rects.map(({ r, list: l }) => ({ rect: r, phys: [r[0] - 1, r[1] - 1, r[2] + 1, r[3] + 1], list: l, key: `${r}|${l.map((c) => c.join(',')).sort().join(';')}` }));
}

/**
 * The craters changed: which patches the terrain needs is worked out now; the new ones are built
 * over the next frames (stepTerrain, a few milliseconds a frame) and shown together (commitTerrain),
 * with the stale ones dropped and the cells cut in the same frame. Patches that stay are kept.
 */
function refreshTerrain(T) {
  const size = T.e.size;
  const mine = craters.filter((c) => c[0] > T.x0 && c[0] < T.x0 + size && c[1] > T.z0 && c[1] < T.z0 + size);
  T.want = new Map(groupsFor(T, mine).map((g) => [g.key, g]));
  for (const [key, p] of T.built) {
    if (T.want.has(key)) continue;
    removePatch(p);
    T.built.delete(key);
  }
  T.queue = [...T.want.keys()].filter((k) => !T.patches.has(k) && !T.built.has(k));
  T.gen++;
  T.inflight = 0; // replies for the old list are dropped (gen)
  if (!T.queue.length) commitTerrain(T);
}

/** Starts the terrain's next patch: built in the worker, shown hidden until all of them are there. */
function stepTerrain(T) {
  const key = T.queue.shift();
  const g = T.want?.get(key);
  if (!g) return;
  const job = timed('job', () => patchJob(T, g));
  const gen = T.gen;
  T.inflight++;
  buildOffThread(job).then((r) => {
    if (gen !== T.gen || terrains.get(T.id) !== T) return; // the craters moved on (refreshTerrain starts over)
    T.inflight--;
    if (T.want?.get(key) !== g) return;
    const mesh = timed('upload', () => patchMesh(T, r));
    mesh.visible = false;
    T.mesh.add(mesh);
    T.built.set(key, { ...g, mesh, H: r.H, rows: r.rows, cols: r.cols, physKey: job.physKey });
    if (!T.queue.length && !T.inflight) commitTerrain(T);
  });
}

/** Every patch the craters need is built: in one frame they show, the stale ones go, the cells are cut. */
function commitTerrain(T) {
  if (!T.want) return;
  let changed = false;
  for (const [key, p] of T.patches) {
    if (T.want.has(key)) continue;
    removePatch(p);
    T.patches.delete(key);
    changed = true;
  }
  for (const [key, p] of T.built) {
    p.mesh.visible = true;
    T.patches.set(key, p);
    changed = true;
  }
  T.built.clear();
  T.want = null;
  if (!changed) return;
  timed('hide', () => hideCells(T));
  T.physDirty = true;
  countPatches();
}

function countPatches() {
  stats.patches = 0;
  stats.patchVerts = 0;
  for (const T of terrains.values()) {
    for (const p of T.patches.values()) {
      stats.patches++;
      stats.patchVerts += p.mesh.geometry.attributes.position.count;
    }
  }
}

function removePatch(p) {
  p.mesh.removeFromParent();
  p.mesh.geometry.dispose();
}

/** Cells under patches drop out of the terrain mesh: their two triangles made degenerate in the index. */
function hideCells(T) {
  const want = new Set();
  for (const p of T.patches.values()) {
    const [a, b, c, d] = p.rect;
    for (let iz = b; iz <= d; iz++) for (let ix = a; ix <= c; ix++) want.add(iz * T.res + ix);
  }
  if (!T.cellTri) mapCells(T);
  const idx = T.geo.index, arr = idx.array, o = T.idx0;
  let lo = Infinity, hi = -1;
  const set = (cell, hide) => {
    for (let s = 0; s < 2; s++) {
      const t = T.cellTri[cell * 2 + s];
      if (t < 0) continue;
      arr[t] = o[t];
      arr[t + 1] = hide ? o[t] : o[t + 1];
      arr[t + 2] = hide ? o[t] : o[t + 2];
      lo = Math.min(lo, t);
      hi = Math.max(hi, t + 3);
    }
  };
  for (const cell of T.hidden) if (!want.has(cell)) set(cell, false);
  for (const cell of want) if (!T.hidden.has(cell)) set(cell, true);
  T.hidden = want;
  if (hi > lo) {
    idx.addUpdateRange(lo, hi - lo);
    idx.needsUpdate = true;
  }
}

/** Which triangles of the (possibly trimmed) index belong to which cell. */
function mapCells(T) {
  const arr = T.geo.index.array, row = T.row;
  T.idx0 = arr.slice();
  T.cellTri = new Int32Array(T.res * T.res * 2).fill(-1);
  for (let t = 0; t + 2 < arr.length; t += 3) {
    const a = arr[t], b = arr[t + 1], c = arr[t + 2];
    const ix = Math.min(a % row, b % row, c % row), iz = Math.min((a / row) | 0, (b / row) | 0, (c / row) | 0);
    const cell = iz * T.res + ix;
    if (ix >= T.res || iz >= T.res) continue;
    T.cellTri[cell * 2 + (T.cellTri[cell * 2] < 0 ? 0 : 1)] = t;
  }
}

// A point of the coarse surface: its triangle's three corners and weights (the mesh's own split:
// corners A (ix, iz), B (ix, iz + 1), C (ix + 1, iz + 1), D (ix + 1, iz); triangles ABD and BCD).
const CI = [0, 0, 0], CW = [0, 0, 0];
function corner(T, ix, iz, u, v) {
  const A = iz * T.row + ix, B = A + T.row;
  if (u + v <= 1) {
    CI[0] = A; CI[1] = A + 1; CI[2] = B;
    CW[0] = 1 - u - v; CW[1] = u; CW[2] = v;
  } else {
    CI[0] = B + 1; CI[1] = B; CI[2] = A + 1;
    CW[0] = u + v - 1; CW[1] = 1 - u; CW[2] = 1 - v;
  }
}
const lerp3 = (arr, size, comp) => arr[CI[0] * size + comp] * CW[0] + arr[CI[1] * size + comp] * CW[1] + arr[CI[2] * size + comp] * CW[2];

// Linear colors: dug-up soil and charred ground (the palette look), and the tint over the photo
// textures of the realistic look.
const DIRT = [0.1, 0.06, 0.032], CHAR = [0.022, 0.019, 0.016], TINT = [0.6, 0.47, 0.36];

/**
 * The work for the patch over a group of craters (crater-patch.js): the coarse cells of rect, k times
 * finer, the coarse surface (heights, normals, colors, splat, uv interpolated exactly as drawn, so
 * the edges meet) plus the dent, normals bent by its slope, the ground dug up and scorched; and the
 * collider's heights over the rect and a ring of one cell around it.
 */
function patchJob(T, g) {
  const [ix0, iz0, ix1, iz1] = g.rect, list = g.list;
  const ncx = ix1 - ix0 + 1, ncz = iz1 - iz0 + 1;
  const Rmin = Math.min(...list.map((c) => c[2]));
  let k = Math.max(1, Math.min(48, Math.ceil(T.step / clamp(Rmin / 6, 0.25, 1.2))));
  while (k > 1 && (k * ncx + 1) * (k * ncz + 1) > 60000) k--;
  const [a, b, c, d] = g.phys;
  let kp = Math.max(1, Math.ceil(T.step / 0.45));
  while (kp > 1 && (kp * (c - a + 1) + 1) * (kp * (d - b + 1) + 1) > 60000) kp--;
  // The coarse vertices of the collider rect (it holds the patch's).
  const A = T.geo.attributes, ww = c - a + 2, wh = d - b + 2;
  const take = (attr) => {
    if (!attr) return null;
    const n = attr.itemSize, out = new Float32Array(ww * wh * n), src = attr.array;
    for (let iz = 0; iz < wh; iz++) out.set(src.subarray(((b + iz) * T.row + a) * n, ((b + iz) * T.row + a + ww) * n), iz * ww * n);
    return out;
  };
  const pc = physCraters(T, g);
  return {
    x0: T.x0, z0: T.z0, step: T.step, win: g.phys, rect: g.rect, k, list, kp, plist: pc.list, physKey: pc.key,
    P: take(A.position), N: take(A.normal), C: take(A.color), S: take(A.splat), U: take(A.uv),
  };
}

let craterWorker = null, workerFailed = false, jobSeq = 0;
const jobs = new Map();
/** buildPatch in the worker (crater-worker.js), or here if there is no worker. */
function buildOffThread(job) {
  if (!workerFailed && typeof Worker !== 'undefined') {
    try {
      if (!craterWorker) {
        let url = '/js/crater-worker.js';
        try {
          url = import.meta.resolve('/js/crater-worker.js'); // the page's import map pins it to its content hash
        } catch {
          /* the plain URL */
        }
        craterWorker = new Worker(url, { type: 'module', name: 'world-craters' });
        craterWorker.onmessage = (e) => {
          const j = jobs.get(e.data?.id);
          if (!j) return;
          jobs.delete(e.data.id);
          if (e.data.error) j.resolve(timed('patch', () => buildPatch(j.job)));
          else j.resolve(e.data.result);
        };
        craterWorker.onerror = (e) => {
          console.warn('[destruct-terrain] crater worker failed, building on the main thread', e.message);
          workerFailed = true;
          craterWorker = null;
          for (const j of jobs.values()) j.resolve(buildPatch(j.job));
          jobs.clear();
        };
      }
      return new Promise((resolve) => {
        const id = ++jobSeq;
        jobs.set(id, { job, resolve });
        craterWorker.postMessage({ id, job });
      });
    } catch {
      workerFailed = true;
    }
  }
  return Promise.resolve(timed('patch', () => buildPatch(job)));
}

/** The patch mesh from the worker's arrays (the terrain's own material). */
function patchMesh(T, r) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(r.pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(r.nrm, 3));
  if (r.col) geo.setAttribute('color', new THREE.BufferAttribute(r.col, 3));
  if (r.spl) geo.setAttribute('splat', new THREE.BufferAttribute(r.spl, 4));
  if (r.uv) geo.setAttribute('uv', new THREE.BufferAttribute(r.uv, 2));
  geo.setIndex(new THREE.BufferAttribute(r.index, 1));
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, T.mesh.material);
  mesh.name = 'crater patch';
  mesh.castShadow = T.mesh.castShadow;
  mesh.receiveShadow = T.mesh.receiveShadow;
  mesh.userData.craterPatch = true;
  return mesh;
}

// ---- terrain: the collider --------------------------------------------------------------------------------

/** The craters that reach a patch's collider rect (its ring may hold a neighbour's dent) and a key for them. */
function physCraters(T, p) {
  const [a, b, c, d] = p.phys;
  const bx = T.x0 + a * T.step, bz = T.z0 + b * T.step;
  const list = near(craters, bx, bz, T.x0 + (c + 1) * T.step, T.z0 + (d + 1) * T.step);
  return { list, key: `${p.phys}|${list.map((x) => x.join(',')).sort().join(';')}` };
}

/** The heightfield of a patch's collider rect: the coarse surface plus the dent. */
function fineCollider(T, p, list, R) {
  const [a, b, c, d] = p.phys;
  const ncx = c - a + 1, ncz = d - b + 1;
  let k = Math.max(1, Math.ceil(T.step / 0.45));
  while (k > 1 && (k * ncx + 1) * (k * ncz + 1) > 60000) k--;
  const cols = k * ncx, rows = k * ncz;
  const H = new Float32Array((cols + 1) * (rows + 1));
  const P = T.geo.attributes.position.array;
  for (let col = 0; col <= cols; col++) {
    const cx = Math.min(c, a + Math.floor(col / k)), u = col / k - (cx - a);
    for (let row = 0; row <= rows; row++) {
      const cz = Math.min(d, b + Math.floor(row / k)), v = row / k - (cz - b);
      corner(T, cx, cz, u, v);
      H[col * (rows + 1) + row] = lerp3(P, 3, 1) + craterDelta(list, lerp3(P, 3, 0), lerp3(P, 3, 2));
    }
  }
  return heightfieldDesc(T, p.phys, H, rows, cols, R);
}

/** A heightfield over the cells [a, b, c, d]. Rapier: rows along z, columns along x, column-major (as physics.js builds the terrain). */
function heightfieldDesc(T, [a, b, c, d], H, rows, cols, R) {
  const w = (c - a + 1) * T.step, dd = (d - b + 1) * T.step;
  return R.ColliderDesc.heightfield(rows, cols, H, { x: w, y: 1, z: dd }, R.HeightFieldFlags.FIX_INTERNAL_EDGES)
    .setTranslation(T.x0 + a * T.step + w / 2, 0, T.z0 + b * T.step + dd / 2);
}

/** The terrain's collider again: the coarse heightfield lowered under the patches, a fine one per patch. */
function syncPhysics(T, ph) {
  const rec = ph.recs?.get(T.id);
  if (!rec || rec.view !== T.view || !rec.colliders?.length) return false;
  const R = ph.RAPIER;
  const n = T.row;
  if (!T.H0) {
    // The terrain's heights as Rapier wants them (column-major), as physics.js builds them.
    const P = T.geo.attributes.position.array;
    T.H0 = new Float32Array(n * n);
    for (let iz = 0; iz < n; iz++) for (let ix = 0; ix < n; ix++) T.H0[ix * n + iz] = P[(iz * n + ix) * 3 + 1];
  }
  const H = T.H0.slice();
  for (const p of T.patches.values()) {
    const [a, b, c, d] = p.phys;
    for (let ix = a + 1; ix <= c; ix++) for (let iz = b + 1; iz <= d; iz++) H[ix * n + iz] -= LOWER;
  }
  // Under a city's pits (destruct-pits.js) too: the flattened land under the city lies 0.3 m down and
  // would hold up what falls into a deeper pit (its own heightfield carries the dent).
  for (const [x0, z0, x1, z1] of pitSquares()) {
    const a = Math.max(0, Math.floor((x0 - T.x0) / T.step)), c = Math.min(T.res, Math.ceil((x1 - T.x0) / T.step));
    const b = Math.max(0, Math.floor((z0 - T.z0) / T.step)), d = Math.min(T.res, Math.ceil((z1 - T.z0) / T.step));
    for (let ix = a; ix <= c; ix++) for (let iz = b; iz <= d; iz++) if (H[ix * n + iz] > T.H0[ix * n + iz] - LOWER) H[ix * n + iz] -= LOWER;
  }
  const desc = R.ColliderDesc.heightfield(T.res, T.res, H, { x: T.e.size, y: 1, z: T.e.size }, R.HeightFieldFlags.FIX_INTERNAL_EDGES).setTranslation(T.cx, 0, T.cz);
  const coarse = ph.addFixed(desc, { id: T.id, kind: 'terrain' });
  const old = rec.colliders[0];
  rec.colliders[0] = coarse;
  if (old) ph.removeFixed(old);
  // One fine heightfield per patch, made again only when the craters over its rect changed.
  const want = new Map();
  for (const [key, p] of T.patches) want.set(key, { p, ...physCraters(T, p) });
  for (const [key, f] of T.phys.fine) {
    if (want.get(key)?.key === f.key) continue;
    ph.removeFixed(f.c);
    T.phys.fine.delete(key);
  }
  for (const [key, w] of want) {
    if (T.phys.fine.has(key)) continue;
    const p = w.p;
    // The worker made the heights with the patch, unless the craters around it changed since.
    const desc = p.H && p.physKey === w.key ? heightfieldDesc(T, p.phys, p.H, p.rows, p.cols, R) : fineCollider(T, p, w.list, R);
    T.phys.fine.set(key, { key: w.key, c: ph.addFixed(desc, { id: T.id, kind: 'terrain' }) });
  }
  T.phys.coarse = coarse;
  T.physDirty = false;
  // Things asleep on the old ground wake up and fall in.
  for (const r of ph.dynamic ?? []) r.body?.wakeUp?.();
  return true;
}

// ---- scatters ---------------------------------------------------------------------------------------------

const scatters = new Map(); // scatter id -> state

/**
 * The records of a scatter's copies by index. A record keeps where its copy stood (data.p): one
 * whose index names another copy now (the scatter was changed since) is left out.
 */
function recordsByIndex(id, list = E?.views.get(id)?.instances) {
  const m = new Map();
  for (const { part, rec } of destruction.recordsOf(id)) {
    const r = /^i(\d+)$/.exec(part ?? '');
    if (!r) continue;
    const it = list?.[Number(r[1])], p = rec?.data?.p;
    if (it && Array.isArray(p) && (Math.abs(p[0] - it.x) >= 0.3 || Math.abs(p[1] - it.z) >= 0.3)) continue;
    m.set(Number(r[1]), rec);
  }
  return m;
}

/** entities.placeScatter: placed on the ground without craters (the same list as the server's), then moved and flagged. */
function placeWithDamage(e, ctx) {
  suspended++;
  let list;
  try {
    list = placeScatter(e, ctx);
  } finally {
    suspended--;
  }
  if (onGround(e)) for (const it of list) it.y0 = it.y;
  flagCopies(e, list);
  const S = scatters.get(e.id);
  if (S) S.dirty = true;
  return list;
}

/** Each copy's height (craters) and flags (records, craters). True if anything changed. */
function flagCopies(e, list, recs = recordsByIndex(e.id, list)) {
  const grass = scatterClass(e) === 'grass';
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const y = it.y0 !== undefined ? it.y0 + dentAt(it.x, it.z) : it.y;
    const rec = recs.get(i);
    let hidden = !!(rec && (rec.broken || rec.data?.k === 'crack'));
    let gone = !!rec?.broken;
    if (grass && !hidden && craters.length && inBowl(it.x, it.z)) hidden = gone = true;
    if (y !== it.y || hidden !== !!it.hidden || gone !== !!it.gone) {
      it.y = y;
      it.hidden = hidden;
      it.gone = gone;
      changed = true;
    }
  }
  return changed;
}

function scatterState(view) {
  const e = view.entity;
  let S = scatters.get(e.id);
  if (S && S.view !== view) {
    dropFelled(S);
    S = null;
  }
  if (!S) {
    S = { id: e.id, view, e, cls: scatterClass(e), items: new Map(), set: null, stumps: null, colliders: new Map(), dirty: true, live: new Map(), kids: -1, info: null };
    scatters.set(e.id, S);
  }
  return S;
}

/** Copies flagged again and, if that changed anything, drawn again (the culled set, solids.js colliders). */
function refreshCopies(S) {
  const view = S.view;
  if (!view.instances?.length || !flagCopies(S.e, view.instances)) return;
  view.instances = view.instances.slice(); // a new list: solids.js builds the colliders again
  view.redraw?.();
}

/** Model facts for the felled set: height, trunk, bark material, from the scatter's parts. */
function modelInfo(S, parts) {
  const box = new THREE.Box3(), b = new THREE.Box3();
  for (const m of parts) {
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    b.copy(m.geometry.boundingBox);
    if (m.userData.partMatrix) b.applyMatrix4(m.userData.partMatrix);
    box.union(b);
  }
  const size = box.getSize(new THREE.Vector3());
  const H = Math.max(0.2, box.max.y);
  const e = S.e;
  const scale = ((e.scale_min ?? 0.8) + Math.max(e.scale_min ?? 0.8, e.scale_max ?? 1.3)) / 2;
  let trunk = null;
  if (S.cls === 'tree') {
    try {
      trunk = trunkOf(partsOf(parts), scale)?.trunk ?? null;
    } catch {
      trunk = null;
    }
  }
  const solid = parts.find((m) => {
    const mat = [m.material].flat()[0];
    return mat && !(mat.alphaTest > 0) && !mat.transparent;
  });
  return {
    H,
    radius: Math.max(0.1, Math.max(size.x, size.z) / 2),
    trunkR: clamp(trunk?.r ?? H * 0.035, 0.05, H * 0.15),
    trunkH: clamp(trunk?.h ?? H * 0.6, 0.5, H),
    bark: solid ? [solid.material].flat()[0] : null,
  };
}

/** What a felled copy looks like at rest (deterministic: from its record and the ground). */
function poseItem(S, item) {
  const { it, rec, k } = item;
  const I = S.info, s = it.s;
  const a = rec.data?.a ?? 0;
  item.dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
  item.axis = new THREE.Vector3(item.dir.z, 0, -item.dir.x);
  item.base = new THREE.Vector3(it.x, it.y, it.z);
  item.q0 = new THREE.Quaternion().setFromEuler(_e.set(it.tilt, it.rot, 0));
  const ground = (x, z) => E.ground(x, z) - 0.15;
  if (k === 'fall' || k === 'snap') {
    const L = I.H * s;
    item.L = L;
    item.hs = k === 'snap' ? clamp(rec.data?.h ?? 0.3, 0.05, 0.7) * L : 0;
    item.pivot = item.base.clone().addScaledVector(item.dir, k === 'snap' ? I.trunkR * s * 1.2 : 0);
    item.pivot.y += item.hs;
    // At rest the point 70% up the tree lies on the ground (the crown holds it up a little).
    const reach = 0.7 * L;
    const g = ground(item.pivot.x + item.dir.x * reach, item.pivot.z + item.dir.z * reach);
    item.rest = Math.acos(clamp((g + 0.12 * L - item.pivot.y) / reach, -0.6, 0.75));
  } else if (k === 'crack' || k === 'crumble') {
    const r = rng(seedOf(S.id, it.x, it.z, k));
    const R0 = I.radius * s;
    item.pieces = [];
    const n = k === 'crack' ? 2 : 5;
    for (let j = 0; j < n; j++) {
      let off, ps, q;
      if (k === 'crack') {
        const side = j ? 1 : -1;
        off = _v.copy(item.axis).multiplyScalar(side * 0.3 * R0).addScaledVector(item.dir, (r() - 0.5) * 0.1 * R0).clone();
        ps = 0.74;
        q = new THREE.Quaternion().setFromAxisAngle(item.dir, side * (0.18 + 0.1 * r())).multiply(_q.setFromAxisAngle(UP, side * 0.35)).multiply(item.q0);
      } else {
        const ang = (j / n) * Math.PI * 2 + r() * 0.9, dist = (0.35 + 0.6 * r()) * R0 + 0.2;
        off = new THREE.Vector3(Math.cos(ang) * dist, 0, Math.sin(ang) * dist);
        ps = 0.3 + 0.18 * r();
        q = new THREE.Quaternion().setFromEuler(_e.set(r() * 6.28, r() * 6.28, r() * 6.28));
      }
      const at = item.base.clone().add(off);
      at.y = ground(at.x, at.z) + (k === 'crack' ? 0 : 0.1 * ps * I.H * s);
      item.pieces.push({ at, q, s: ps * s });
    }
  }
}

/** Instance matrices of an item now (anim) into out.main / out.stumps. */
function itemMatrices(S, item, out) {
  const s = item.it.s, an = item.anim;
  const k = item.k;
  if (k === 'fall' || k === 'snap') {
    const th = an && !an.done ? an.th : item.rest;
    const f = item.rest > 0 ? clamp(th / item.rest, 0, 1) : 1;
    // The snapped top slides onto its stump as it goes over (no jump at the start).
    _p.copy(item.pivot);
    _p.y -= item.hs * (1 - f);
    _q.setFromAxisAngle(item.axis, th).multiply(item.q0);
    out.main.push(new THREE.Matrix4().compose(_p, _q, _s.setScalar(s)));
    if (k === 'snap') out.stumps.push(new THREE.Matrix4().compose(item.base, _q2.setFromAxisAngle(UP, item.it.rot), _s.set(S.info.trunkR * s * 1.05, item.hs, S.info.trunkR * s * 1.05)));
  } else if (k === 'flat') {
    const f = an && !an.done ? clamp(an.t / an.dur, 0, 1) : 1;
    _q.setFromAxisAngle(item.axis, 0.2 * f).multiply(item.q0);
    out.main.push(new THREE.Matrix4().compose(item.base, _q, _s.set(s * (1 + 0.25 * f), s * (1 - 0.72 * f), s * (1 + 0.25 * f))));
  } else if (item.pieces) {
    const f = an && !an.done ? clamp(an.t / an.dur, 0, 1) : 1;
    for (const pc of item.pieces) {
      if (f < 1) {
        // From the rock's middle out to where it lands, in a hop.
        _p.lerpVectors(item.base, pc.at, f);
        _p.y += (k === 'crumble' ? 1.2 : 0.15) * S.info.H * s * 4 * f * (1 - f) + (1 - f) * 0.3 * S.info.H * s;
        out.main.push(new THREE.Matrix4().compose(_p, _q2.slerpQuaternions(item.q0, pc.q, f), _s.setScalar(s + (pc.s - s) * f)));
      } else out.main.push(new THREE.Matrix4().compose(pc.at, pc.q, _s.setScalar(pc.s)));
    }
  }
}

function startAnim(S, item, ev) {
  const blast = ev?.t === 'blast';
  if (item.k === 'fall' || item.k === 'snap') return { th: 0.02, w: blast ? 0.5 + Math.min(1.2, (ev.w ?? 80) / 160) : 0.12, bounces: 0, done: false, t: 0 };
  return { t: 0, dur: item.k === 'flat' ? 0.3 : item.k === 'crack' ? 0.25 : 0.55, done: false };
}

/** The felled set (and stumps) for a scatter, made again from its records. */
function rebuildFelled(S) {
  const view = S.view;
  const parts = view.object.children.filter((m) => m.isInstancedMesh);
  if (!parts.length) {
    S.kids = view.object.children.length; // its model is still loading: again when it is there
    return;
  }
  S.dirty = false;
  S.kids = -1;
  if (!S.info || S.info.parts !== parts.length) S.info = { ...timed('modelInfo', () => modelInfo(S, parts)), parts: parts.length };
  const list = view.instances ?? [];
  const recs = recordsByIndex(S.id, list);
  const items = new Map();
  for (const [i, rec] of recs) {
    const it = list[i], k = rec.data?.k;
    if (!it || !k || k === 'gone' || !(rec.broken || k === 'crack')) continue;
    const item = { i, rec, k, it, anim: null };
    const old = S.items.get(i);
    if (old?.rec === rec && old.it === it) item.anim = old.anim;
    poseItem(S, item);
    if (S.live.has(i)) item.anim = startAnim(S, item, S.live.get(i));
    items.set(i, item);
  }
  // Effects for live changes (dust, leaves).
  for (const [i, ev] of S.live) {
    const it = list[i], rec = recs.get(i);
    if (!it || !rec?.data?.k) continue;
    const k = rec.data.k, at = new THREE.Vector3(it.x, it.y + 0.4, it.z);
    const seed = seedOf(S.id, i);
    if (k === 'flat' || k === 'gone') puffs.dust(at, { color: '#5d7a3a', count: 6, spread: 1.4 * it.s, rise: 0.8, size: 0.5, seed });
    else if (k === 'crack' || k === 'crumble') puffs.dust(at, { color: '#9b958b', count: k === 'crumble' ? 10 : 5, spread: S.info.radius * it.s * 2, rise: 0.6, size: 0.6 + S.info.radius * it.s * 0.4, seed });
    void ev;
  }
  S.live.clear();
  S.items = items;
  writeFelled(S, parts);
  syncTrunks(S);
  stats.felled = [...scatters.values()].reduce((n, x) => n + x.items.size, 0);
}

function writeFelled(S, parts = S.view.object.children.filter((m) => m.isInstancedMesh)) {
  const out = { main: [], stumps: [] };
  for (const item of S.items.values()) itemMatrices(S, item, out);
  if (!out.main.length && !out.stumps.length && !S.set) return;
  if (!S.set || S.set.meshes.length !== parts.length || S.set.cap < out.main.length) {
    dropSet(S);
    const group = new THREE.Group();
    group.name = 'felled';
    const cap = Math.max(8, out.main.length * 2);
    const shadows = !['grass', 'flower', 'cloud'].includes(S.e.prefab);
    const meshes = parts.map((p) => {
      const m = new THREE.InstancedMesh(p.geometry, p.material, cap);
      m.userData.partMatrix = p.userData.partMatrix ?? null;
      m.castShadow = shadows;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.count = 0;
      group.add(m);
      return m;
    });
    S.view.object.add(group);
    S.set = { group, meshes, cap };
  }
  for (const m of S.set.meshes) {
    const part = m.userData.partMatrix;
    for (let i = 0; i < out.main.length; i++) m.setMatrixAt(i, part ? _m.multiplyMatrices(out.main[i], part) : out.main[i]);
    m.count = out.main.length;
    m.visible = out.main.length > 0;
    m.instanceMatrix.needsUpdate = true;
  }
  if (out.stumps.length || S.stumps) {
    if (!S.stumps || S.stumps.instanceMatrix.count < out.stumps.length) {
      S.stumps?.removeFromParent();
      S.stumps?.dispose();
      const bark = S.info.bark ?? capMaterial('wood');
      const m = new THREE.InstancedMesh(stumpGeometry(), [bark, capMaterial('wood'), bark], Math.max(4, out.stumps.length * 2));
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      m.userData.sharedGeometry = true;
      S.set.group.add(m);
      S.stumps = m;
    }
    for (let i = 0; i < out.stumps.length; i++) S.stumps.setMatrixAt(i, out.stumps[i]);
    S.stumps.count = out.stumps.length;
    S.stumps.visible = out.stumps.length > 0;
    S.stumps.instanceMatrix.needsUpdate = true;
  }
}

let stumpGeo = null;
function stumpGeometry() {
  if (!stumpGeo) {
    stumpGeo = new THREE.CylinderGeometry(0.85, 1, 1, 9, 1);
    stumpGeo.translate(0, 0.5, 0);
    // A ragged top: the rim's vertices at random heights.
    const p = stumpGeo.attributes.position, r = rng(7);
    for (let i = 0; i < p.count; i++) if (p.getY(i) > 0.99) p.setY(i, 1 + (r() - 0.3) * 0.25);
    stumpGeo.computeVertexNormals();
  }
  return stumpGeo;
}

function dropSet(S) {
  if (!S.set) return;
  S.set.group.removeFromParent();
  for (const m of S.set.meshes) m.dispose();
  S.set = null;
  S.stumps?.dispose();
  S.stumps = null;
}

function dropFelled(S) {
  dropSet(S);
  const ph = hooks.physics;
  if (ph?.ready) for (const c of S.colliders.values()) ph.removeFixed(c);
  S.colliders.clear();
  S.items.clear();
}

/** Fallen trunks are solid (a capsule along the trunk), once they lie still. */
function syncTrunks(S) {
  const ph = hooks.physics;
  if (!ph?.ready) {
    S.trunksPending = true;
    return;
  }
  S.trunksPending = false;
  const want = new Set();
  for (const item of S.items.values()) {
    if ((item.k !== 'fall' && item.k !== 'snap') || (item.anim && !item.anim.done)) continue;
    want.add(item.i);
    if (S.colliders.has(item.i)) continue;
    const s = item.it.s, r = Math.max(0.08, S.info.trunkR * s), L = Math.max(2 * r + 0.1, S.info.trunkH * s);
    const u = new THREE.Vector3(0, 1, 0).applyQuaternion(_q.setFromAxisAngle(item.axis, item.rest));
    const c = item.pivot.clone().addScaledVector(u, L / 2);
    c.y = Math.max(c.y, E.ground(c.x, c.z) - 0.15 + r * 0.6);
    _q2.setFromUnitVectors(UP, u);
    const desc = ph.RAPIER.ColliderDesc.capsule(Math.max(0.01, L / 2 - r), r).setTranslation(c.x, c.y, c.z).setRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w });
    S.colliders.set(item.i, ph.addFixed(desc, { id: null, kind: 'scatter', of: S.id, key: item.i }));
  }
  for (const [i, c] of S.colliders) {
    if (want.has(i)) continue;
    ph.removeFixed(c);
    S.colliders.delete(i);
  }
}

function animate(S, dt) {
  let moving = false, landed = false;
  for (const item of S.items.values()) {
    const an = item.anim;
    if (!an || an.done) continue;
    moving = true;
    an.t += dt;
    if (item.k === 'fall' || item.k === 'snap') {
      // A rod tipping over its foot: th'' = 3g / 2L sin th; a short bounce where it lands.
      const steps = 4, h = dt / steps;
      for (let j = 0; j < steps && !an.done; j++) {
        an.w += ((3 * 9.81) / (2 * Math.max(1, item.L))) * Math.sin(Math.max(0.02, an.th)) * h;
        an.th += an.w * h;
        if (an.th >= item.rest) {
          an.th = item.rest;
          if (an.bounces < 2 && an.w > 0.8) {
            an.w = -0.18 * an.w;
            an.bounces++;
            if (an.bounces === 1) {
              const tip = item.pivot.clone().addScaledVector(item.dir, 0.75 * item.L);
              tip.y = E.ground(tip.x, tip.z) + 0.3;
              puffs.dust(tip, { color: '#8a8070', count: 6, spread: 0.25 * item.L, rise: 0.5, size: 0.4 + 0.08 * item.L, seed: seedOf(S.id, item.i) });
            }
          } else an.done = landed = true;
        }
      }
      if (an.t > 8) an.done = landed = true;
    } else if (an.t >= an.dur) an.done = true;
  }
  if (moving) writeFelled(S);
  if (landed) syncTrunks(S);
}

// ---- views ------------------------------------------------------------------------------------------------

function onView(view) {
  if (view.kind === 'terrain') {
    const old = terrains.get(view.entity.id);
    if (old) dropTerrain(old);
    addTerrain(view);
  } else if (view.kind === 'scatter') {
    const S = scatterState(view);
    if (view.instances?.length && onGround(view.entity) && view.instances[0].y0 === undefined) for (const it of view.instances) it.y0 = it.y;
    refreshCopies(S);
    S.dirty = true;
  }
}

/** Hooks entities.js (once): placement, new views, and the views already there. */
function install() {
  E = destruction.entities;
  if (!E || E.placeScatter === placeWithDamage) return !!E;
  if (E.placeScatter) E.placeScatter = placeWithDamage;
  E.viewHooks?.add(onView);
  for (const v of E.views.values()) onView(v);
  return true;
}

// ---- records ----------------------------------------------------------------------------------------------

// Work after a change, spread over frames (BUDGET ms each; at least one piece a frame): patches,
// scatters (their copies flagged and moved, then the felled set), water depth.
const BUDGET = 3;
const pending = { scatters: new Set(), water: [], rush: false };
let seenPitSquares = 0;

/** One frame's share of the work: the collider first (it follows a shown patch at once), then patches, scatters, water. */
function drain(ms, ph) {
  const end = performance.now() + ms;
  let first = true;
  const more = () => first || performance.now() < end;
  const done = () => (first = false);
  if (ph?.ready) {
    for (const T of terrains.values()) {
      const swapped = T.phys.coarse && ph.recs?.get(T.id)?.colliders?.[0] !== T.phys.coarse;
      if ((T.physDirty || swapped) && more() && timed('physics', () => syncPhysics(T, ph))) done();
    }
  }
  for (const T of terrains.values()) {
    if (T.queue.length && !T.cellTri && more()) {
      timed('cells', () => mapCells(T)); // once per terrain mesh, on its own frame
      done();
    }
    while (T.queue.length && more()) {
      stepTerrain(T);
      done();
    }
  }
  for (const S of pending.scatters) {
    if (!more()) break;
    pending.scatters.delete(S);
    if (scatters.get(S.id) !== S) continue;
    // Flagged and felled in the same frame: a tree never shows twice, nor not at all.
    timed('copies', () => refreshCopies(S));
    S.dirty = true;
    if (S.kids < 0 || S.kids !== S.view.object.children.length) timed('felled', () => rebuildFelled(S));
    done();
  }
  for (const S of scatters.values()) {
    if (!S.dirty || pending.scatters.has(S) || (S.kids >= 0 && S.kids === S.view.object.children.length) || !more()) continue;
    timed('felled', () => rebuildFelled(S));
    done();
  }
  while (pending.water.length && more()) {
    const [v, b] = pending.water.shift();
    if (E.views.get(v.entity.id) !== v) continue;
    timed('water', () => v.rebakeArea(...b));
    stats.waterRebakes++;
    done();
  }
}

/** A new crater list: terrain patches, the copies on the ground, water depth, effects (fire: false for a building's landing). */
function setCraters(list, live, fire = true) {
  const before = new Set(craters.map((c) => c.join(',')));
  const after = new Set(list.map((c) => c.join(',')));
  const changed = [...craters.filter((c) => !after.has(c.join(','))), ...list.filter((c) => !before.has(c.join(',')))];
  if (!changed.length) return;
  craters = list;
  indexCraters();
  for (const T of terrains.values()) refreshTerrain(T);
  // Boxes the ground changed in.
  const boxes = changed.map((c) => {
    const k = c[2] * CRATER.scorch + 1;
    return [c[0] - k, c[1] - k, c[0] + k, c[1] + k];
  });
  const hits = (x0, z0, x1, z1) => boxes.some((b) => b[0] < x1 && b[2] > x0 && b[1] < z1 && b[3] > z0);
  for (const S of scatters.values()) {
    const e = S.e;
    if (!Array.isArray(e.center) || !hits(e.center[0] - e.radius, e.center[1] - e.radius, e.center[0] + e.radius, e.center[1] + e.radius)) continue;
    pending.scatters.add(S);
  }
  for (const v of E?.views.values() ?? []) {
    if (v.kind !== 'water' || !v.rebakeArea) continue;
    const w = v.entity, [sx, sz] = w.size ?? [w.size_x, w.size_z];
    const x0 = w.center[0] - sx / 2, x1 = w.center[0] + sx / 2, z0 = w.center[1] - sz / 2, z1 = w.center[1] + sz / 2;
    for (const b of boxes) if (b[0] < x1 && b[2] > x0 && b[1] < z1 && b[3] > z0) pending.water.push([v, b]);
  }
  if (!live) pending.rush = true; // a snapshot (reload, late join): all of it on the next frame
  // Clods of dirt over the rims (destruct-marks.js); the new ones fly out with dust and smoke.
  setCraterRubble(list, live, fire);
}

/** The ground as drawn: the terrain mesh's own triangles plus the craters (null off every terrain). */
function drawnHeight(x, z) {
  for (const T of terrains.values()) {
    const fx = (x - T.x0) / T.step, fz = (z - T.z0) / T.step;
    if (!(fx >= 0 && fz >= 0 && fx < T.res && fz < T.res)) continue;
    const ix = Math.floor(fx), iz = Math.floor(fz);
    corner(T, ix, iz, fx - ix, fz - iz);
    return lerp3(T.geo.attributes.position.array, 3, 1) + dentAt(x, z);
  }
  return null;
}

install();
useDrawnGround(drawnHeight);
{
  destruction.register(KEY, {
    records(changes, { live, ev }) {
      if (!E) install();
      // A crater a toppled building dug (src 'fall') throws up dust, nothing burns.
      const fire = !(ev?.length && ev.every((e) => e.src === 'fall'));
      for (const c of changes) if (c.key === KEY) timed('craters', () => setCraters(cratersOf(c.rec), live, fire));
    },
    update(dt) {
      if (E !== destruction.entities) install();
      if (!E) return;
      dt = Math.min(0.05, dt);
      for (const [id, T] of terrains) {
        const v = E.views.get(id);
        if (v === T.view) continue;
        dropTerrain(T);
        if (v?.kind === 'terrain') addTerrain(v);
      }
      const ph = hooks.physics;
      for (const [id, S] of scatters) {
        if (E.views.get(id) === S.view) continue;
        dropFelled(S);
        scatters.delete(id);
        pending.scatters.delete(S);
      }
      if (pitSquaresVersion() !== seenPitSquares) {
        // The city's pits changed: the land's collider is lowered under them.
        seenPitSquares = pitSquaresVersion();
        for (const T of terrains.values()) T.physDirty = true;
      }
      drain(pending.rush ? 200 : BUDGET, ph);
      pending.rush = false;
      for (const S of scatters.values()) {
        if (S.items.size) animate(S, dt);
        if (S.trunksPending && ph?.ready) syncTrunks(S);
      }
    },
  });

  destruction.register('scatter', {
    records(changes, { live, ev }) {
      if (!E && !install()) return;
      const by = new Map();
      for (const c of changes) {
        const view = E.views.get(c.id);
        if (view?.kind !== 'scatter') continue;
        const S = scatterState(view);
        by.set(S, true);
        const r = /^i(\d+)$/.exec(c.part ?? '');
        const k = c.rec?.data?.k;
        if (live && r && k && (c.rec.broken || k === 'crack') && !(c.prev?.broken || c.prev?.data?.k === k)) S.live.set(Number(r[1]), ev?.[0] ?? null);
      }
      for (const S of by.keys()) {
        pending.scatters.add(S);
        S.kids = -1;
      }
      if (!live) pending.rush = true;
    },
  });
}

/** For tests and the perf overlay: crater and patch counts, timings. */
export function terrainDamageStats() {
  return { craters: craters.length, ...stats };
}
if (typeof window !== 'undefined') window.__destructTerrain = { stats: terrainDamageStats, dentAt, terrains, scatters };
