// Cities under destruction, browser half (docs/destruction.md). Owns the 'city' kind on the client:
// records and events of buildings (parts starting with "b") are handled here, everything else goes
// to destruct-street.js (street props, parked cars, traffic). A blast goes to both.
//
// Buildings (the damage itself is data: destruct-building.js, shared with the server):
// - An intact building stays in its chunk's merged meshes (city.js), drawn exactly as before.
// - A damaged one is hidden there (its index range made degenerate) and drawn again from its own quads,
//   cut along the panel grid: panels with cells gone are cut again along the cell lines and only their
//   standing cells drawn (a ragged hole: torn jambs, slab edges, the rooms behind), broken panes left
//   out, sections that came down left out (their neighbours open like a doll's house), rubble piles at
//   the foot of the walls, a heap where a section fell. One overlay mesh per chunk and material for all
//   damaged buildings of a chunk (a few draw calls), rebuilt when one of them changes.
// - Live changes: every cell that goes is thrown out as pieces with dust (fractured chunks under the
//   core's physics budget, then cheap animated chunks without bodies, never nothing). What comes down
//   falls as the record says (destruct-building.js chooseFalls: a pattern; fallMotion: how it moves,
//   shared with the server): a pancake drops into its footprint a little slower than free fall,
//   turning a few degrees, its floors crushed one on another at the foot of the growing heap with dust
//   squirting out; every other pattern moves "the body" as one (stepBody): its crushed floors break up
//   on the heap one by one, it tips over and lands (topple, crushTopple, a sheared top: its bands draw
//   apart, a tall one breaks into chunks, each band breaking up where it lands into a field of big
//   pieces of its own walls, colliders while they lie there, under a wave of dust), or comes to rest
//   standing moved (slump, lean, hang: drawn there from then on, baked into the overlay); a façade
//   peel's sheet falls out into the street. Telegraphed first (creaks, cracks, dust, popping glass).
//   Deterministic from the record; late joiners and reloads get the end state.
// - Colliders follow (physics.js buildingShape / refreshBuilding): holes to walk through, rubble, heaps,
//   moved bodies; the passing field of what fell over has fixed colliders of its own while it lies there.
// - Loose debris (a topple's field, the cheap chunks, fractured pieces at rest) sinks away gradually and
//   is gone about DEBRIS_LIFE seconds after it landed; what the record says (heaps, stumps, strips) stays.

import * as THREE from 'three';
import { destruction, debris, puffs, capMaterial, fracture } from './destruction.js';
import { hooks } from './interact-api.js';
import * as street from './destruct-street.js';
import { rng, seedOf, MATERIALS } from './destruct-data.js';
import {
  buildingShape, readState, emptyState, damaged, isDown, openings, rubblePiles, heapsOf, heapHeight, colliderShapes,
  sidePoint, bayOf, floorOf, sectionAt, cellRect, sectionOpen, panelOpen, neighbours, flattened, stripsOf, stripHeight,
  fallMotion, posedOf, posedAt, layerKey, bodyOf, bodyBands, bandOf, MODE, MODE_NAMES, PATTERNS, FALL as FALLING, WALL_T, SLAB_T, CU, CV, CELLS,
} from './destruct-building.js';

/** Seconds loose debris lies about after it landed, at most: it sinks and shrinks away, staggered, before. */
export const DEBRIS_LIFE = 10;

const safe = (what, fn) => {
  try {
    fn();
  } catch (err) {
    console.error(`[destruct-city] ${what} failed:`, err);
  }
};

const isBuilding = (part) => typeof part === 'string' && part.startsWith('b');
/** A point moved by a 4 x 4 matrix (column-major array: a posed body's). */
const mApply = (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];

// ---- per city ----------------------------------------------------------------------------------------

const cities = new Map(); // city id -> { id, view, byKey, buildings: Map(key -> Bld), dirty: Set(group), overlays: Map(group -> [mesh]) }
const stats = { cuts: 0, cutMs: 0, lastCutMs: 0, overlayMs: 0, overlays: 0, lastRecordMs: 0, maxRecordMs: 0, prepareMs: 0, maxUpdateMs: 0, avgUpdateMs: 0, bits: 0, bitsMax: 0, thrown: 0 };

function cityOf(id) {
  const view = destruction.entities?.views.get(id);
  if (!view?.damage?.spans) return null;
  let c = cities.get(id);
  if (c && c.view === view) return c;
  if (c) dropCity(c);
  c = { id, view, byKey: null, buildings: new Map(), dirty: new Set(), overlays: new Map() };
  c.byKey = new Map(view.layout.blocks.flatMap((blk) => blk.buildings.map((b) => [b.key, b])));
  safe('tones', () => sampleCityTones(view));
  view.damage.onDispose = () => dropCity(c);
  cities.set(id, c);
  return c;
}

/** The city view went away (rebuilt or removed): everything drawn for it goes. */
function dropCity(c) {
  if (cities.get(c.id) === c) cities.delete(c.id);
  for (const bd of c.buildings.values()) stopAnim(c, bd);
  for (const list of c.overlays.values()) for (const m of list) (m.removeFromParent(), m.geometry.dispose());
  c.overlays.clear();
  c.buildings.clear();
}

function buildingRecords(changes, { live, ev }) {
  const t0 = performance.now();
  const touched = new Set();
  for (const ch of changes) {
    const c = cityOf(ch.id);
    if (!c) continue;
    applyRecord(c, ch.part.slice(1), ch.rec, live ? ev ?? [] : null);
    touched.add(c);
  }
  // Live changes are drawn by the next frame's update (buildingsUpdate): many ops in one frame (a toppled
  // building's impacts) cut and join each overlay group once, not once per op.
  if (!live) for (const c of touched) flush(c);
  stats.lastRecordMs = performance.now() - t0;
  stats.maxRecordMs = Math.max(stats.maxRecordMs, stats.lastRecordMs);
}

/** A building's record changed (null: repaired). ev: the events behind it when live (effects), else null. */
function applyRecord(c, key, rec, ev) {
  const b = c.byKey.get(key);
  const span = c.view.damage.spans.get(key);
  if (!b || !span) return;
  let bd = c.buildings.get(key);
  const shape = bd?.shape ?? buildingShape(b, c.view.y0);
  const state = rec ? readState(shape, rec.data) : emptyState(shape);
  if (!damaged(state)) return restore(c, key);
  if (!bd) {
    bd = { key, b, shape, span, state: emptyState(shape), saved: {}, hidden: false, cut: null, anim: null, owner: `${c.id}#b${key}`, group: slotFor(c, span.chunk) };
    c.buildings.set(key, bd);
  }
  const before = bd.state;
  bd.state = state;
  // A section came down now (or a slumped / leaning body was let go): its fall starts next frame (spreads
  // the work); until then the building stays drawn as it was.
  const falls = !!ev && (shape.secs.some((sec) => state.down[sec.i] >= 0 && (before.down[sec.i] < 0 || state.down[sec.i] < before.down[sec.i])) || letGo(before, state).length > 0);
  if (falls) {
    if (bd.anim) stopAnim(c, bd);
    bd.pendingFall ??= before;
  } else {
    bd.cut = null;
    c.dirty.add(bd.group);
  }
  let t = performance.now();
  if (ev) safe('effects', () => liveEffects(c, bd, before, state, ev));
  stats.effectsMs = performance.now() - t;
  stats.effectsMax = Math.max(stats.effectsMax ?? 0, stats.effectsMs);
  refreshLater(c.id, key);
}

/** Fall entries of s that were posed (slump, lean, hang) in before and are let go now; and façades peeling off now. */
function letGo(before, s) {
  return (s.falls ?? []).filter((e) => (e.r && before.falls?.some((x) => x.g === e.g && x.f === e.f && x.m === e.r && x.s === e.s)) || (e.m === MODE.peel && !before.falls?.some((x) => x.m === MODE.peel && x.g === e.g && x.f === e.f && x.s === e.s)));
}

/** Back to the intact building of the merged chunk meshes. */
function restore(c, key) {
  const bd = c.buildings.get(key);
  if (!bd) return;
  stopAnim(c, bd);
  if (bd.hidden) for (const [matKey, orig] of Object.entries(bd.saved)) {
    const mesh = c.view.damage.meshes.get(bd.span.chunk)?.get(matKey);
    const at = bd.span.at[matKey]?.[0] ?? 0;
    if (!mesh) continue;
    mesh.geometry.index.array.set(orig, at);
    mesh.geometry.index.needsUpdate = true;
  }
  c.buildings.delete(key);
  c.dirty.add(bd.group);
  c.view.damage.setHidden?.(key, false);
  debris.clear(bd.owner);
  bits.clear(bd.owner);
  field.clear(bd.owner);
  resting.clear(bd.owner);
  refreshLater(c.id, key);
}

/** Keeps a copy of the building's indices in its chunk's merged meshes (its quads, for prepare()). */
function save(c, bd) {
  if (bd.savedAll) return;
  bd.savedAll = true;
  for (const [matKey, [i1]] of Object.entries(bd.span.end)) {
    const i0 = bd.span.at[matKey]?.[0] ?? 0;
    if (i1 <= i0) continue;
    const mesh = c.view.damage.meshes.get(bd.span.chunk)?.get(matKey);
    if (mesh) bd.saved[matKey] = mesh.geometry.index.array.slice(i0, i1);
  }
}

/** Leaves the building out of its chunk's merged meshes (degenerate triangles). */
function hide(c, bd) {
  if (bd.hidden) return;
  save(c, bd);
  bd.hidden = true;
  // city.js: out of the far impostor boxes (and their shadow) and the instanced window detail too.
  c.view.damage.setHidden?.(bd.key, true);
  for (const matKey of Object.keys(bd.saved)) {
    const i0 = bd.span.at[matKey]?.[0] ?? 0, i1 = bd.span.end[matKey][0];
    const mesh = c.view.damage.meshes.get(bd.span.chunk)?.get(matKey);
    if (!mesh) continue;
    const arr = mesh.geometry.index.array;
    arr.fill(arr[i0], i0, i1);
    mesh.geometry.index.needsUpdate = true;
  }
}

// ---- the overlay meshes of a chunk ---------------------------------------------------------------------

/**
 * Our own copy of a city material (walls, trim, facades, glass, frames) for what we draw with it: the
 * overlay of damaged buildings, falling floors, rubble. city.js draws its chunks as one batch per material
 * (WebGPU BatchedMesh); the same material on our plain and instanced meshes could get the batch's shader
 * and fail to build ("Binding doesn't exist"), leaving walls undrawn. A copy compiles on its own; its night
 * glow follows the original's (syncOwn, every frame).
 */
const owned = new WeakMap(), ownedList = [];
function own(material) {
  if (!material) return material;
  let m = owned.get(material);
  if (!m) {
    const t0 = performance.now();
    // (copied with its userData set aside: Material.copy deep-copies that through JSON, which for city
    // materials is slow; the copy shares the original's node graph and textures)
    const ud = material.userData;
    material.userData = {};
    try {
      m = new material.constructor().copy(material);
    } finally {
      material.userData = ud;
    }
    // Its userData shared (not copied), and what facade.js / realism.js hung on it that copy() leaves out
    // (the nodes read them from the material they draw with).
    m.userData = ud;
    for (const k of Object.keys(material)) if (!(k in m)) m[k] = material[k];
    stats.ownMs = (stats.ownMs ?? 0) + (performance.now() - t0);
    stats.ownN = (stats.ownN ?? 0) + 1;
    m.name = `${material.name ?? ''} (damage)`.trim();
    owned.set(material, m);
    ownedList.push([material, m]);
  }
  return m;
}
function syncOwn() {
  for (const [src, m] of ownedList) {
    if (m.emissiveIntensity !== undefined && m.emissiveIntensity !== src.emissiveIntensity) m.emissiveIntensity = src.emissiveIntensity;
    if (m.opacity !== src.opacity) m.opacity = src.opacity;
  }
}

const insideMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, flatShading: true, envMapIntensity: 0.35 });
insideMat.name = 'building damage';

// Damaged buildings drawn together (per material): a change re-uploads at most this many; 4 in a chunk's
// first two groups, 8 past them (a district in ruins: half the draw calls).
const SLOT = [4, 8];

/** The overlay group "<chunk>|<n>" a newly damaged building joins: the first with room. */
function slotFor(c, chunk) {
  const used = new Map();
  for (const bd of c.buildings.values()) used.set(bd.group, (used.get(bd.group) ?? 0) + 1);
  for (let n = 0; ; n++) if ((used.get(`${chunk}|${n}`) ?? 0) < SLOT[n < 2 ? 0 : 1]) return `${chunk}|${n}`;
}

/**
 * Draws the damaged buildings of the changed overlay groups again, a group at a time until `budget` ms
 * are used (the rest next frame: a late join with many damaged buildings is spread over frames).
 * A building leaves the merged chunk meshes here, in the same frame its overlay comes.
 */
function flush(c, budget = 6) {
  if (!c.dirty.size) return;
  const t0 = performance.now();
  let worked = false;
  for (const group of [...c.dirty]) {
    if (worked && performance.now() - t0 > budget) break;
    // Its buildings' quads sorted first (prepare: the slow part, once per building), one or more per call.
    let ready = true;
    for (const bd of c.buildings.values()) {
      if (bd.group !== group || bd.pieces || bd.pendingFall) continue;
      if (worked && performance.now() - t0 > budget) {
        ready = false;
        break;
      }
      prepare(c, bd);
      worked = true;
    }
    if (!ready) break;
    // Its buildings cut (each cut is kept: a group whose cuts do not fit in this frame goes on next frame,
    // drawn as it was until then).
    for (const bd of c.buildings.values()) {
      if (bd.group !== group || bd.cut || (bd.pendingFall && !bd.cut)) continue;
      if (worked && performance.now() - t0 > budget) {
        ready = false;
        break;
      }
      const t = performance.now();
      // (while it is coming down, what moves is the animation's)
      bd.cut = bd.anim ? cutDuring(c, bd, bd.anim.before, bd.anim.band) : cutBuilding(c, bd);
      stats.lastCutMs = performance.now() - t;
      stats.cutMs += stats.lastCutMs;
      stats.cuts++;
      worked = true;
    }
    if (!ready) break;
    worked = true;
    c.dirty.delete(group);
    const chunk = group.slice(0, group.lastIndexOf('|'));
    for (const m of c.overlays.get(group) ?? []) (m.removeFromParent(), m.geometry.dispose());
    c.overlays.delete(group);
    const parts = new Map(); // matKey -> [cut part]
    for (const bd of c.buildings.values()) {
      if (bd.group !== group) continue;
      if (bd.pendingFall && !bd.cut) continue; // still in the chunk meshes until its fall starts
      hide(c, bd);
      for (const [k, part] of bd.cut.keep) {
        if (!parts.has(k)) parts.set(k, []);
        parts.get(k).push(part);
      }
    }
    const list = [];
    const source = c.view.damage.meshes.get(chunk);
    for (const [k, ps] of parts) {
      const geo = joinParts(ps);
      if (!geo) continue;
      const src = source?.get(k);
      const mesh = new THREE.Mesh(geo, k === 'inside' ? insideMat : own(src.material));
      mesh.castShadow = k === 'inside' ? true : src.userData.overlayShadow ?? src.castShadow;
      mesh.receiveShadow = true;
      mesh.renderOrder = k === 'inside' ? 0 : src.renderOrder;
      mesh.userData.buildingDamage = true;
      c.view.damage.group.add(mesh);
      list.push(mesh);
    }
    if (list.length) c.overlays.set(group, list);
  }
  stats.overlayMs = performance.now() - t0;
  stats.overlays = [...cities.values()].reduce((n, x) => n + [...x.overlays.values()].reduce((m, l) => m + l.length, 0), 0);
}

/** One geometry from cut parts of the same material: { names, sizes, data: [Float32Array], index }. */
function joinParts(ps) {
  let nv = 0, ni = 0;
  for (const p of ps) (nv += p.count), (ni += p.index.length);
  if (!ni) return null;
  const first = ps[0];
  const geo = new THREE.BufferGeometry();
  first.names.forEach((name, a) => {
    const size = first.sizes[a];
    const arr = new Float32Array(nv * size);
    let o = 0;
    for (const p of ps) (arr.set(p.data[a], o), (o += p.data[a].length));
    geo.setAttribute(name, new THREE.BufferAttribute(arr, size));
  });
  const index = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let o = 0, base = 0;
  for (const p of ps) {
    for (let i = 0; i < p.index.length; i++) index[o + i] = p.index[i] + base;
    o += p.index.length;
    base += p.count;
  }
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.computeBoundingSphere();
  return geo;
}

// ---- cutting a building along its panel grid ------------------------------------------------------------

const KEEP = 0, DROP = 1, FALL = 2, SPLIT = 3, SPLIT_FALL = 4, POSE = 5, SPLIT_POSE = 6, PEEL = 7, SPLIT_PEEL = 8;

/**
 * Once per damaged building: its own quads (from the chunk meshes) cut where bay and floor lines (and,
 * on the roof, section lines) cross them, each piece tagged with the panel it belongs to.
 * bd.pieces: [{ matKey, names, sizes, data: [Float32Array] (4 corners per piece), flip, g, f, base
 * (panel index of bay 0 on its row, -1: roof or inside), k0, k1 (bays it covers), si (side), sec }].
 * After this a new state only filters pieces, cutting panels with cells gone again (cutBuilding()).
 */
function prepare(c, bd) {
  const t0 = performance.now();
  save(c, bd);
  const { span, shape } = bd;
  const parts = [];
  for (const matKey of Object.keys(bd.saved)) {
    const idx = bd.saved[matKey];
    const [, v0] = span.at[matKey] ?? [0, 0];
    const mesh = c.view.damage.meshes.get(span.chunk)?.get(matKey);
    if (!mesh) continue;
    const geo = mesh.geometry;
    const names = Object.keys(geo.attributes);
    const attrs = names.map((n) => geo.attributes[n]);
    const sizes = attrs.map((a) => a.itemSize);
    const pi = names.indexOf('position');
    const corner = attrs.map((a) => new Float32Array(4 * a.itemSize));
    const data = names.map(() => []);
    const flip = [], G = [], F = [], B = [], K0 = [], K1 = [], SI = [], SEC = [];
    const glass = matKey === 'glass';
    const nq = idx.length / 6;
    const sCuts = [], tCuts = [];
    for (let q = 0; q < nq; q++) {
      const vb = v0 + 4 * q;
      const fl = idx[6 * q + 1] !== vb + 1 ? 1 : 0;
      for (let a = 0; a < attrs.length; a++) {
        const n = sizes[a], arr = attrs[a].array;
        for (let k = 0; k < 4 * n; k++) corner[a][k] = arr[vb * n + k];
      }
      const pos = corner[pi];
      const cx = (pos[0] + pos[3] + pos[6] + pos[9]) / 4, cy = (pos[1] + pos[4] + pos[7] + pos[10]) / 4, cz = (pos[2] + pos[5] + pos[8] + pos[11]) / 4;
      const cls = classify(shape, cx, cy, cz);
      const side = cls.sd && !cls.roof;
      // Cuts in the quad's own parameters (s from corner a to b, t from a to d) where bay and floor lines cross it.
      sCuts.length = tCuts.length = 0;
      sCuts.push(0, 1);
      tCuts.push(0, 1);
      let ua = 0, e1u = 0, e2u = 0;
      const ya = pos[1], e1y = pos[4] - pos[1], e2y = pos[10] - pos[1];
      const span3 = (a, e1, e2) => [Math.min(a, a + e1, a + e2, a + e1 + e2), Math.max(a, a + e1, a + e2, a + e1 + e2)];
      if (side) {
        const sd = cls.sd, seg = cls.seg;
        const uOf = (k) => (pos[k] - sd.ax) * sd.dir[0] + (pos[k + 2] - sd.az) * sd.dir[1];
        ua = uOf(0);
        e1u = uOf(3) - ua;
        e2u = uOf(9) - ua;
        const [uLo, uHi] = span3(ua, e1u, e2u);
        // Panes are left whole (a lobby pane covering two bays goes when either breaks).
        if (!glass) for (let k = 1; k < sd.nb; k++) cutAt(sd.u[k], uLo, uHi, ua, e1u, e2u, sCuts, tCuts);
        const [yLo, yHi] = span3(ya, e1y, e2y);
        if (!glass) for (let f = 1; f <= seg.floors; f++) cutAt(seg.y[f], yLo, yHi, ya, e1y, e2y, sCuts, tCuts);
      } else {
        // The roof (and what stands on it) along the section lines: a section can come down on its own.
        const seg = cls.seg;
        const xa = pos[0], e1x = pos[3] - pos[0], e2x = pos[9] - pos[0], za = pos[2], e1z = pos[5] - pos[2], e2z = pos[11] - pos[2];
        const [xLo, xHi] = span3(xa, e1x, e2x), [zLo, zHi] = span3(za, e1z, e2z);
        for (let m = 1; m < seg.xs.length - 1; m++) cutAt(seg.xs[m], xLo, xHi, xa, e1x, e2x, sCuts, tCuts);
        for (let m = 1; m < seg.zs.length - 1; m++) cutAt(seg.zs[m], zLo, zHi, za, e1z, e2z, sCuts, tCuts);
      }
      sCuts.sort((a, b) => a - b);
      tCuts.sort((a, b) => a - b);
      for (let i = 0; i + 1 < sCuts.length; i++) {
        const s0 = sCuts[i], s1 = sCuts[i + 1];
        if (s1 - s0 < 1e-5) continue;
        for (let j = 0; j + 1 < tCuts.length; j++) {
          const t0 = tCuts[j], t1 = tCuts[j + 1];
          if (t1 - t0 < 1e-5) continue;
          const sm = (s0 + s1) / 2, tm = (t0 + t1) / 2;
          if (side) {
            const sd = cls.sd;
            const f = floorOf(cls.seg, ya + e1y * sm + e2y * tm);
            const ul = Math.min(ua + e1u * s0 + e2u * t0, ua + e1u * s1 + e2u * t1), uh = Math.max(ua + e1u * s0 + e2u * t0, ua + e1u * s1 + e2u * t1);
            let k0 = bayOf(sd, ua + e1u * sm + e2u * tm), k1 = k0;
            if (glass) {
              while (k0 > 0 && sd.u[k0] > ul + 0.05) k0--;
              while (k1 < sd.nb - 1 && sd.u[k1 + 1] < uh - 0.05) k1++;
            }
            F.push(f);
            B.push(sd.first + f * sd.nb);
            K0.push(k0);
            K1.push(k1);
            SI.push(sd.si);
            SEC.push(sd.sec[k0]);
          } else {
            const x = (1 - sm) * (1 - tm) * pos[0] + sm * (1 - tm) * pos[3] + sm * tm * pos[6] + (1 - sm) * tm * pos[9];
            const z = (1 - sm) * (1 - tm) * pos[2] + sm * (1 - tm) * pos[5] + sm * tm * pos[8] + (1 - sm) * tm * pos[11];
            F.push(cls.roof ? cls.seg.floors - 1 : floorOf(cls.seg, cy));
            B.push(-1);
            K0.push(0);
            K1.push(0);
            SI.push(0);
            SEC.push(sectionAt(shape, cls.seg, x, z));
          }
          G.push(cls.seg.g);
          flip.push(fl);
          for (let cn = 0; cn < 4; cn++) {
            const ss = cn === 1 || cn === 2 ? s1 : s0, tt = cn >= 2 ? t1 : t0;
            const wa = (1 - ss) * (1 - tt), wb = ss * (1 - tt), wc = ss * tt, wd = (1 - ss) * tt;
            for (let a = 0; a < attrs.length; a++) {
              const n = sizes[a], cr = corner[a], d = data[a];
              for (let k2 = 0; k2 < n; k2++) d.push(wa * cr[k2] + wb * cr[n + k2] + wc * cr[2 * n + k2] + wd * cr[3 * n + k2]);
            }
          }
        }
      }
    }
    parts.push({
      matKey, names, sizes, glass, facade: matKey.startsWith('f:'), pi, ni: names.indexOf('normal'),
      data: data.map((d) => Float32Array.from(d)),
      flip: Uint8Array.from(flip), g: Uint8Array.from(G), f: Uint16Array.from(F), base: Int32Array.from(B), k0: Uint16Array.from(K0), k1: Uint16Array.from(K1), si: Uint8Array.from(SI), sec: Uint16Array.from(SEC),
      n: flip.length,
    });
  }
  bd.pieces = parts;
  stats.prepareMs = performance.now() - t0;
}

/**
 * The building as its state says: pieces sorted into keep (drawn), fall (coming down now: animated,
 * fallSince = the state before) or dropped (gone cells, broken glass, came down earlier); pieces of a
 * panel with cells gone are cut along the cell lines and only the standing cells kept.
 * Returns { keep: Map(matKey -> part), fall: Map(heap key -> Map(layer "g:f" -> Map(matKey -> part))) };
 * keep has 'inside' (interior, jambs, rubble, heaps).
 */
function cutBuilding(c, bd, { fallSince = null, noHeap = false, band = 1 } = {}) {
  if (!bd.pieces) prepare(c, bd);
  const { shape, state: s } = bd;
  const keep = new Map(), fall = new Map();
  // The heap each falling section lands in (its fall is animated with the others of that heap), and the
  // layer each floor falls in (a body: its crushed floors one by one, itself in bands).
  const heapOfSec = new Map(), bodyOfHeap = new Map();
  if (fallSince) {
    for (const hp of heapsOf(shape, s)) {
      for (const i of hp.fell) heapOfSec.set(i, hp.key);
      if (hp.body) bodyOfHeap.set(hp.key, [hp.body, bodyOf(shape, hp.body).fb]);
    }
  }
  const posed = posedOf(shape, s).list;
  // Peels new since fallSince: their façade falls (the sheet in bands, cells that stood then).
  freshPeels = new Set();
  if (fallSince) s.falls.forEach((e, i) => e.m === MODE.peel && !fallSince.falls?.some((x) => x.m === MODE.peel && x.g === e.g && x.f === e.f && x.s === e.s) && freshPeels.add(i));
  const add = (map, k, part) => map.set(k, map.has(k) && sameLayout(map.get(k), part) ? concatParts(map.get(k), part) : part);
  for (const pt of bd.pieces) {
    const kept = [], subs = []; // pieces kept whole; sub-pieces [j, s0, s1, t0, t1]
    const falls = new Map(); // bucket "heap|layer" -> { whole: [j], subs: [[j, s0, s1, t0, t1]] }
    const poses = new Map(); // posed body -> { whole, subs }
    const bucket = (j) => {
      const hk = heapOfSec.get(pt.sec[j]) ?? '?';
      const [e, fb] = bodyOfHeap.get(hk) ?? [null, 0];
      const key = `${hk}|${layerKey(e, fb, pt.g[j], pt.f[j], band)}`;
      let b = falls.get(key);
      if (!b) falls.set(key, (b = { whole: [], subs: [] }));
      return b;
    };
    const peelBucket = (j) => {
      const e = s.falls[peelIdx];
      const key = `peel:${peelIdx}|${layerKey(e, 0, pt.g[j], pt.f[j], band)}`;
      let b = falls.get(key);
      if (!b) falls.set(key, (b = { whole: [], subs: [] }));
      return b;
    };
    const poseBucket = () => {
      let b = poses.get(posedIdx);
      if (!b) poses.set(posedIdx, (b = { whole: [], subs: [] }));
      return b;
    };
    for (let j = 0; j < pt.n; j++) {
      const w = decide(s, fallSince, shape, pt, j);
      if (w === KEEP) kept.push(j);
      else if (w === FALL) bucket(j).whole.push(j);
      else if (w === POSE) poseBucket().whole.push(j);
      else if (w === SPLIT || w === SPLIT_FALL) splitPiece(shape, s, pt, j, w === SPLIT ? subs : bucket(j).subs);
      else if (w === SPLIT_POSE) splitPiece(shape, s, pt, j, poseBucket().subs);
      else if (w === PEEL) peelBucket(j).whole.push(j);
      else if (w === SPLIT_PEEL) splitPiece(shape, fallSince, pt, j, peelBucket(j).subs);
    }
    if (kept.length + subs.length) keep.set(pt.matKey, emitPart(pt, kept, subs));
    // Slumped and leaning bodies: drawn where they stand (their pose baked into the vertices).
    for (const [k, b] of poses) add(keep, pt.matKey, bake(emitPart(pt, b.whole, b.subs), posed[k].M));
    for (const [key, b] of falls) {
      const [heapKey, layer] = key.split('|');
      if (!fall.has(heapKey)) fall.set(heapKey, new Map());
      const layers = fall.get(heapKey);
      if (!layers.has(layer)) layers.set(layer, new Map());
      layers.get(layer).set(pt.matKey, emitPart(pt, b.whole, b.subs));
    }
  }
  const paint = new Paint();
  paint.chunkKey = chunkKeyOf(bd);
  if (paint.chunkKey) paint.chunks = new TexBatch();
  const bodyPaints = new Map(); // posed body -> Paint (its open rooms, its underside)
  interior(c, bd, paint, (pb) => {
    let p = bodyPaints.get(pb);
    if (!p) bodyPaints.set(pb, (p = new Paint()));
    return p;
  }, fallSince);
  rubble(bd, paint);
  if (!noHeap) for (const hp of heapsOf(shape, s)) heap(bd, paint, hp);
  if (!noHeap) for (const st of stripsOf(shape, s)) strip(c, bd, paint, st);
  if (paint.count) keep.set('inside', paint.done());
  for (const [pb, p] of bodyPaints) if (p.count) add(keep, 'inside', bake(p.done(), pb.M));
  // Wall-textured chunks on the piles and the heaps.
  if (paint.chunks?.count && paint.chunkKey) {
    const mine = keep.get(paint.chunkKey);
    // No wall of its own left (all of it came down): the layout of the wall mesh, so the overlay group
    // can join it with the other buildings' walls.
    const geo = mine ? null : c.view.damage.meshes.get(bd.span.chunk)?.get(paint.chunkKey)?.geometry;
    const ch = paint.chunks.done(mine ?? (geo ? { names: Object.keys(geo.attributes), sizes: Object.values(geo.attributes).map((x) => x.itemSize) } : null));
    keep.set(paint.chunkKey, mine && sameLayout(mine, ch) ? concatParts(mine, ch) : mine ?? ch);
  }
  return { keep, fall };
}

/** Pieces `list` (indices) of pt, plus sub-pieces [j, s0, s1, t0, t1], as one part. */
function emitPart(pt, list, subs) {
  const total = list.length + subs.length;
  const data = pt.sizes.map((n) => new Float32Array(total * 4 * n));
  const index = total * 4 > 65535 ? new Uint32Array(total * 6) : new Uint16Array(total * 6);
  let o = 0;
  const wind = (j) => {
    const b = o * 4, ii = o * 6;
    if (pt.flip[j]) (index[ii] = b), (index[ii + 1] = b + 2), (index[ii + 2] = b + 1), (index[ii + 3] = b), (index[ii + 4] = b + 3), (index[ii + 5] = b + 2);
    else (index[ii] = b), (index[ii + 1] = b + 1), (index[ii + 2] = b + 2), (index[ii + 3] = b), (index[ii + 4] = b + 2), (index[ii + 5] = b + 3);
    o++;
  };
  for (const j of list) {
    for (let a = 0; a < pt.sizes.length; a++) {
      const n = 4 * pt.sizes[a];
      data[a].set(pt.data[a].subarray(j * n, j * n + n), o * n);
    }
    wind(j);
  }
  for (const [j, s0, s1, t0, t1] of subs) {
    for (let a = 0; a < pt.sizes.length; a++) {
      const n = pt.sizes[a], src = pt.data[a], at = j * 4 * n, out = data[a];
      for (let cn = 0; cn < 4; cn++) {
        const ss = cn === 1 || cn === 2 ? s1 : s0, tt = cn >= 2 ? t1 : t0;
        const wa = (1 - ss) * (1 - tt), wb = ss * (1 - tt), wc = ss * tt, wd = (1 - ss) * tt;
        for (let k = 0; k < n; k++) out[(o * 4 + cn) * n + k] = wa * src[at + k] + wb * src[at + n + k] + wc * src[at + 2 * n + k] + wd * src[at + 3 * n + k];
      }
    }
    wind(j);
  }
  return { names: pt.names, sizes: pt.sizes, data, index, count: total * 4 };
}

/** A piece of a panel with cells gone: cut along the cell lines, the sub-pieces of standing cells into `out`. */
function splitPiece(shape, s, pt, j, out) {
  const seg = shape.segs[pt.g[j]], sd = seg.sides[pt.si[j]], f = pt.f[j];
  const P = pt.data[pt.pi], o = j * 12;
  const uOf = (q) => (P[o + q * 3] - sd.ax) * sd.dir[0] + (P[o + q * 3 + 2] - sd.az) * sd.dir[1];
  const ua = uOf(0), e1u = uOf(1) - ua, e2u = uOf(3) - ua;
  const ya = P[o + 1], e1y = P[o + 4] - ya, e2y = P[o + 10] - ya;
  const sCuts = [0, 1], tCuts = [0, 1];
  const uLo = Math.min(ua, ua + e1u, ua + e2u, ua + e1u + e2u), uHi = Math.max(ua, ua + e1u, ua + e2u, ua + e1u + e2u);
  const yLo = Math.min(ya, ya + e1y, ya + e2y, ya + e1y + e2y), yHi = Math.max(ya, ya + e1y, ya + e2y, ya + e1y + e2y);
  for (let k = pt.k0[j]; k <= pt.k1[j]; k++) {
    const du = (sd.u[k + 1] - sd.u[k]) / CU;
    for (let m = 1; m < CU; m++) cutAt(sd.u[k] + du * m, uLo, uHi, ua, e1u, e2u, sCuts, tCuts);
  }
  const dy = (seg.y[f + 1] - seg.y[f]) / CV;
  for (let m = 1; m < CV; m++) cutAt(seg.y[f] + dy * m, yLo, yHi, ya, e1y, e2y, sCuts, tCuts);
  sCuts.sort((a, b) => a - b);
  tCuts.sort((a, b) => a - b);
  for (let a = 0; a + 1 < sCuts.length; a++) {
    const s0 = sCuts[a], s1 = sCuts[a + 1];
    if (s1 - s0 < 1e-5) continue;
    for (let b = 0; b + 1 < tCuts.length; b++) {
      const t0 = tCuts[b], t1 = tCuts[b + 1];
      if (t1 - t0 < 1e-5) continue;
      const sm = (s0 + s1) / 2, tm = (t0 + t1) / 2;
      const u = ua + e1u * sm + e2u * tm, y = ya + e1y * sm + e2y * tm;
      const k = Math.min(pt.k1[j], Math.max(pt.k0[j], bayOf(sd, u)));
      const col = Math.min(CU - 1, Math.max(0, Math.floor(((u - sd.u[k]) / (sd.u[k + 1] - sd.u[k])) * CU)));
      const row = Math.min(CV - 1, Math.max(0, Math.floor(((y - seg.y[f]) / (seg.y[f + 1] - seg.y[f])) * CV)));
      if (s.cells[(sd.first + f * sd.nb + k) * CELLS + row * CU + col]) continue;
      out.push([j, s0, s1, t0, t1]);
    }
  }
}

function cutAt(v, lo, hi, a, e1, e2, sCuts, tCuts) {
  if (!(v > lo + 1e-3 && v < hi - 1e-3)) return;
  if (Math.abs(e2) < 1e-4 && Math.abs(e1) > 1e-4) sCuts.push((v - a) / e1);
  else if (Math.abs(e1) < 1e-4 && Math.abs(e2) > 1e-4) tCuts.push((v - a) / e2);
}

/**
 * Which part of the building a quad belongs to, by its center: a side of a segment (walls, ledges,
 * windows, awnings: up to 1.8 m out, WALL_T in), else a segment's roof (things on top), else the inside.
 */
function classify(shape, x, y, z) {
  let best = null, bestD = Infinity;
  for (const seg of shape.segs) {
    if (y < seg.y[0] - 0.3 || y > seg.y[seg.floors] + 1.6) continue;
    for (const sd of seg.sides) {
      const dx = x - sd.ax, dz = z - sd.az;
      const d = dx * sd.nrm[0] + dz * sd.nrm[1];
      if (d < -WALL_T - 0.2 || d > 1.8) continue;
      const u = dx * sd.dir[0] + dz * sd.dir[1];
      if (u < -1 || u > sd.L + 1) continue;
      const dd = Math.abs(d + 0.1);
      if (dd < bestD) (bestD = dd), (best = { seg, sd, roof: false });
    }
  }
  if (best) return best;
  for (let g = shape.segs.length - 1; g >= 0; g--) {
    const seg = shape.segs[g];
    if (x > seg.x1 - 1 && x < seg.x2 + 1 && z > seg.z1 - 1 && z < seg.z2 + 1 && y >= seg.y[seg.floors] - 0.05) return { seg, sd: null, roof: true };
  }
  for (let g = shape.segs.length - 1; g >= 0; g--) if (y >= shape.segs[g].y[0] - 0.3) return { seg: shape.segs[g], sd: null, roof: false };
  return { seg: shape.segs[0], sd: null, roof: false };
}

/**
 * Keep, drop, fall (moves now), split (cells gone: cut it), split and fall, posed (stands moved: a
 * slump or a lean; posedIdx says which), split and posed: piece j of part pt. With fallSince (the state
 * before), a piece moves when it stood then, or stood posed and is let go now.
 */
let posedIdx = -1, peelIdx = -1, freshPeels = new Set();
function decide(s, fallSince, shape, pt, j) {
  const base = pt.base[j], f = pt.f[j], sec = pt.sec[j];
  let split = false;
  if (base >= 0) {
    const i = base + pt.k0[j];
    if (s.holes[i]) {
      // A façade peeling off now: its sheet falls (what of it stood then).
      if (fallSince && s.peeled?.[i] && freshPeels.has(s.peeled[i] - 1) && !fallSince.holes[i] && !isDown(fallSince, sec, f)) {
        peelIdx = s.peeled[i] - 1;
        return pt.glass ? DROP : panelOpen(fallSince, i) ? SPLIT_PEEL : PEEL;
      }
      return DROP;
    }
    if (pt.glass) {
      for (let k = pt.k0[j]; k <= pt.k1[j]; k++) if (s.glass[base + k] || s.holes[base + k]) return DROP;
    } else if (pt.facade && shape.segs[pt.g[j]].tower && s.glass[i]) return DROP;
    else split = panelOpen(s, i);
  }
  if (isDown(s, sec, f)) {
    const pb = posedAt(shape, s, sec, f);
    if (fallSince) {
      const wasDown = isDown(fallSince, sec, f);
      const was = wasDown ? posedAt(shape, fallSince, sec, f) : null;
      if (!wasDown || (was && !(pb && samePose(pb.e, was.e)))) return split ? SPLIT_FALL : FALL;
    }
    if (!pb) return DROP;
    posedIdx = posedOf(shape, s).list.indexOf(pb);
    return split ? SPLIT_POSE : POSE;
  }
  return split ? SPLIT : KEEP;
}

const samePose = (a, b) => a.g === b.g && a.f === b.f && a.m === b.m && a.s === b.s;

/** A part's positions and normals moved by a 4 x 4 matrix (column-major array). */
function bake(part, m) {
  const pi = part.names.indexOf('position'), ni = part.names.indexOf('normal');
  const P = part.data[pi], N = ni >= 0 ? part.data[ni] : null;
  for (let v = 0; v < P.length; v += 3) {
    const x = P[v], y = P[v + 1], z = P[v + 2];
    P[v] = m[0] * x + m[4] * y + m[8] * z + m[12];
    P[v + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    P[v + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    if (!N) continue;
    const a = N[v], b = N[v + 1], c = N[v + 2];
    N[v] = m[0] * a + m[4] * b + m[8] * c;
    N[v + 1] = m[1] * a + m[5] * b + m[9] * c;
    N[v + 2] = m[2] * a + m[6] * b + m[10] * c;
  }
  return part;
}

const sameLayout = (a, b) => a.names.length === b.names.length && a.names.every((n, i) => n === b.names[i] && a.sizes[i] === b.sizes[i]);
function concatParts(a, b) {
  const count = a.count + b.count;
  const data = a.names.map((_, i) => {
    const arr = new Float32Array(a.data[i].length + b.data[i].length);
    arr.set(a.data[i]);
    arr.set(b.data[i], a.data[i].length);
    return arr;
  });
  const index = count > 65535 ? new Uint32Array(a.index.length + b.index.length) : new Uint16Array(a.index.length + b.index.length);
  index.set(a.index);
  for (let i = 0; i < b.index.length; i++) index[a.index.length + i] = b.index[i] + a.count;
  return { names: a.names, sizes: a.sizes, data, index, count };
}

// ---- painted geometry: interior, jambs, rubble, the heap (one vertex-colored material) ------------------

class Paint {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.col = [];
    this.idx = [];
    this.count = 0;
  }

  /** Quad a-b-c-d, wound to face n (as facade.js Batch.quad). */
  quad(a, b, c, d, n, color) {
    const i = this.count;
    for (const p of [a, b, c, d]) this.pos.push(p[0], p[1], p[2]);
    for (let k = 0; k < 4; k++) this.nor.push(n[0], n[1], n[2]), this.col.push(color.r, color.g, color.b);
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
    if (cx * n[0] + cy * n[1] + cz * n[2] >= 0) this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
    else this.idx.push(i, i + 2, i + 1, i, i + 3, i + 2);
    this.count += 4;
  }

  /** A box (sx, sy, sz) at center, turned by quaternion q, all faces but the bottom unless `bottom`. */
  box(center, sx, sy, sz, q, color, bottom = false) {
    const c = (x, y, z) => _p.set(x * sx / 2, y * sy / 2, z * sz / 2).applyQuaternion(q).add(center).toArray();
    const n = (x, y, z) => _n.set(x, y, z).applyQuaternion(q).toArray();
    const faces = [
      [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1], [0, 0, 1]],
      [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1], [0, 0, -1]],
      [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1], [1, 0, 0]],
      [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, 0, 0]],
      [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1], [0, 1, 0]],
    ];
    if (bottom) faces.push([[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [0, -1, 0]]);
    for (const [a, b, cc, d, nn] of faces) this.quad(c(...a), c(...b), c(...cc), c(...d), n(...nn), color);
  }

  /** A heightfield patch: rows x cols points from at(i, j) -> [x, y, z], shaded with colorAt(i, j). */
  grid(rows, cols, at, colorAt) {
    const base = this.count;
    const pts = [];
    for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) pts.push(at(i, j));
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < cols; j++) {
        const p = pts[i * cols + j];
        const l = pts[i * cols + Math.max(0, j - 1)], r = pts[i * cols + Math.min(cols - 1, j + 1)];
        const u = pts[Math.max(0, i - 1) * cols + j], d = pts[Math.min(rows - 1, i + 1) * cols + j];
        _a.set(r[0] - l[0], r[1] - l[1], r[2] - l[2]);
        _b.set(d[0] - u[0], d[1] - u[1], d[2] - u[2]);
        _n.crossVectors(_b, _a).normalize();
        if (_n.y < 0) _n.negate();
        const col = colorAt(i, j);
        this.pos.push(p[0], p[1], p[2]);
        this.nor.push(_n.x, _n.y, _n.z);
        this.col.push(col.r, col.g, col.b);
      }
    }
    for (let i = 0; i + 1 < rows; i++) {
      for (let j = 0; j + 1 < cols; j++) {
        const a = base + i * cols + j, b = a + 1, c = a + cols, d = c + 1;
        // Up-facing whichever way the grid runs.
        const pa = pts[i * cols + j], pb = pts[i * cols + j + 1], pc = pts[(i + 1) * cols + j];
        const up = (pb[2] - pa[2]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[2] - pa[2]) > 0;
        if (up) this.idx.push(a, b, c, b, d, c);
        else this.idx.push(a, c, b, b, c, d);
      }
    }
    this.count += rows * cols;
  }

  done() {
    return {
      names: ['position', 'normal', 'color'],
      sizes: [3, 3, 3],
      data: [Float32Array.from(this.pos), Float32Array.from(this.nor), Float32Array.from(this.col)],
      index: this.idx,
      count: this.count,
    };
  }
}
const _p = new THREE.Vector3(), _n = new THREE.Vector3(), _a = new THREE.Vector3(), _b = new THREE.Vector3(), _q = new THREE.Quaternion(), _e = new THREE.Euler();

const COL = {
  floor: new THREE.Color('#4a4037'),
  ceiling: new THREE.Color('#8a847a'),
  wall: new THREE.Color('#6b6359'),
  slab: new THREE.Color('#8f8c86'),
  dust: new THREE.Color('#8b857b'),
  dark: new THREE.Color('#2b2a28'),
  rebar: new THREE.Color('#4a3328'),
  mullion: new THREE.Color('#3b3f45'),
};
const PROPS = [
  { s: [1.4, 0.75, 0.7], c: '#6b4f3a' }, // desk
  { s: [0.55, 1.9, 0.9], c: '#7d8288' }, // cabinet
  { s: [2.0, 0.8, 0.9], c: '#5b6b7c' }, // sofa
  { s: [0.8, 0.8, 0.8], c: '#9a7b52' }, // crate
  { s: [1.2, 1.1, 0.5], c: '#3e4a3f' }, // shelf
];

/**
 * Where a section's rooms are open (cells gone, broken panes, a fallen neighbour): the floor and
 * ceiling of that story, the inner faces of its walls (with their window openings), the torn edges
 * of the holes, slab edges, a few props; at a fallen neighbour the broken slabs and wall ends; on top
 * of a section that came down part way, its last slab.
 */
function interior(c, bd, paint0, paintFor = null, fallSince = null) {
  const { shape, state: s } = bd;
  bd.tone = toneOf(c, bd);
  const cap = edgeColor(shape.mat, bd.tone);
  const face = bd.tone.clone().multiplyScalar(0.82); // the front of torn wall
  for (const sec of shape.secs) {
    const seg = shape.segs[sec.g];
    const fd = s.down[sec.i];
    if (fd > 0) stumpTop(paint0, seg, sec, fd, cap);
    for (let f = 0; f < seg.floors; f++) {
      // A slumped or leaning body: its rooms go with it (painted apart, moved with it), unless it moves now.
      let paint = paint0;
      if (isDown(s, sec.i, f)) {
        const pb = posedAt(shape, s, sec.i, f);
        if (!pb || !paintFor || movingAt(shape, s, fallSince, sec.i, f)) {
          if (pb) continue;
          break;
        }
        paint = paintFor(pb);
        if (f === posedOf(shape, s).from[sec.i] && sec.g === pb.e.g) {
          // Its underside, where it broke off the floors that were crushed.
          const y = seg.y[f] + 0.02;
          paint.quad([sec.x1, y, sec.z1], [sec.x2, y, sec.z1], [sec.x2, y, sec.z2], [sec.x1, y, sec.z2], [0, -1, 0], COL.slab);
        }
      }
      if (!openAt(shape, s, sec, f)) continue;
      const y0 = seg.y[f] + 0.01, y1 = seg.y[f + 1] - SLAB_T;
      const ix1 = sec.x1 + (sec.ext.w ? WALL_T : 0), iz1 = sec.z1 + (sec.ext.n ? WALL_T : 0), ix2 = sec.x2 - (sec.ext.e ? WALL_T : 0), iz2 = sec.z2 - (sec.ext.s ? WALL_T : 0);
      paint.quad([ix1, y0, iz1], [ix2, y0, iz1], [ix2, y0, iz2], [ix1, y0, iz2], [0, 1, 0], COL.floor);
      paint.quad([ix1, y1, iz1], [ix2, y1, iz1], [ix2, y1, iz2], [ix1, y1, iz2], [0, -1, 0], COL.ceiling);
      for (const [si, k] of sec.bays) {
        const sd = seg.sides[si];
        const i = sd.first + f * sd.nb + k;
        const W = (u, y, d) => sidePoint(sd, u, y, d);
        if (panelOpen(s, i)) cellEdges(paint, shape, s, seg, sd, f, k, i, W, cap, bd, face);
        if (s.holes[i]) continue;
        if (seg.tower) {
          if (s.glass[i]) mullions(paint, s, seg, sd, f, k, i, W);
          continue; // curtain wall: see-through from inside
        }
        wallInside(paint, s, seg, sd, f, k, i, W, y0, y1);
      }
      // A few things standing in the rooms behind open panels.
      for (const [si, k] of sec.bays) {
        const sd = seg.sides[si];
        const i = sd.first + f * sd.nb + k;
        if (!panelOpen(s, i) && !s.glass[i]) continue;
        const r = rng(seedOf(bd.key, i, 'prop'));
        if (r() < 0.45) continue;
        const pr = PROPS[Math.floor(r() * PROPS.length)];
        const depth = Math.min(WALL_T + 1 + r() * 2.5, (sd.name === 's' || sd.name === 'n' ? seg.z2 - seg.z1 : seg.x2 - seg.x1) / 2 - 0.5);
        if (depth < WALL_T + 0.6) continue;
        const u = (sd.u[k] + sd.u[k + 1]) / 2 + (r() - 0.5) * (sd.u[k + 1] - sd.u[k]) * 0.5;
        const at = new THREE.Vector3(...sidePoint(sd, u, seg.y[f] + pr.s[1] / 2 + 0.01, -depth));
        _q.setFromEuler(_e.set(0, Math.atan2(sd.nrm[0], sd.nrm[1]) + (r() - 0.5) * 0.6, 0));
        paint.box(at, pr.s[0], pr.s[1], pr.s[2], _q, new THREE.Color(pr.c));
      }
      // Where a neighbour came down: this section's slabs break off there, its walls end. Where it
      // stands closed: an inner wall (the rooms end there).
      for (const nb of neighbours(shape, sec)) {
        if (isDown(s, nb.i, f) && !posedAt(shape, s, nb.i, f)) brokenEdge(paint, seg, sec, nb, f, cap, bd);
        else if (!openAt(shape, s, nb, f)) partition(paint, sec, nb, y0, y1);
      }
    }
  }
}

/** Broken masonry: the wall's color (else the material's cut color), dulled (the edges of holes, slabs, wall ends). */
function edgeColor(mat, tone = null) {
  return (tone ? tone.clone() : new THREE.Color(MATERIALS[mat]?.cap ?? '#9b9890')).lerp(COL.wall, 0.4).multiplyScalar(0.72);
}

/** The inner face of a wall panel around its openings (and, with cells gone, only where cells stand). */
function wallInside(paint, s, seg, sd, f, k, i, W, y0, y1) {
  const inward = [-sd.nrm[0], 0, -sd.nrm[1]];
  const ua = sd.u[k], ub = sd.u[k + 1];
  const mine = openings(seg, sd, f).filter((o) => o.u1 > ua && o.u0 < ub).map((o) => ({ u0: Math.max(ua, o.u0), u1: Math.min(ub, o.u1), y0: Math.max(y0, o.y0), y1: Math.min(y1, o.y1) })).filter((o) => o.u1 - o.u0 > 0.05 && o.y1 - o.y0 > 0.05);
  const rect = (u0, u1, ya, yb) => u1 - u0 > 0.01 && yb - ya > 0.01 && paint.quad(W(u0, ya, -WALL_T), W(u1, ya, -WALL_T), W(u1, yb, -WALL_T), W(u0, yb, -WALL_T), inward, COL.wall);
  if (panelOpen(s, i)) {
    // Standing cells, each less the openings in it.
    for (let cc = 0; cc < CELLS; cc++) {
      if (s.cells[i * CELLS + cc]) continue;
      const q = cellRect(seg, sd, f, k, cc);
      const qa = Math.max(y0, q.y0), qb = Math.min(y1, q.y1);
      if (qb - qa < 0.01) continue;
      const us = [q.u0, q.u1], ys = [qa, qb];
      for (const o of mine) {
        if (o.u0 > q.u0 && o.u0 < q.u1) us.push(o.u0);
        if (o.u1 > q.u0 && o.u1 < q.u1) us.push(o.u1);
        if (o.y0 > qa && o.y0 < qb) ys.push(o.y0);
        if (o.y1 > qa && o.y1 < qb) ys.push(o.y1);
      }
      us.sort((a, b) => a - b);
      ys.sort((a, b) => a - b);
      for (let a = 0; a + 1 < us.length; a++) {
        for (let b = 0; b + 1 < ys.length; b++) {
          const um = (us[a] + us[a + 1]) / 2, ym = (ys[b] + ys[b + 1]) / 2;
          if (mine.some((o) => um > o.u0 && um < o.u1 && ym > o.y0 && ym < o.y1)) continue;
          rect(us[a], us[a + 1], ys[b], ys[b + 1]);
        }
      }
    }
    return;
  }
  if (!mine.length) return rect(ua, ub, y0, y1);
  const lo = Math.min(...mine.map((o) => o.y0)), hi = Math.max(...mine.map((o) => o.y1));
  rect(ua, ub, y0, lo);
  rect(ua, ub, hi, y1);
  let u = ua;
  for (const o of mine.sort((a, b) => a.u0 - b.u0)) {
    rect(u, o.u0, lo, hi);
    rect(o.u0, o.u1, lo, o.y0);
    rect(o.u0, o.u1, o.y1, hi);
    u = o.u1;
    // Inner reveal, from the pane's depth to the inner face.
    const dd = -0.18;
    const along = [sd.dir[0], 0, sd.dir[1]], back = [-sd.dir[0], 0, -sd.dir[1]];
    paint.quad(W(o.u0, o.y0, dd), W(o.u0, o.y0, -WALL_T), W(o.u0, o.y1, -WALL_T), W(o.u0, o.y1, dd), along, COL.wall);
    paint.quad(W(o.u1, o.y0, dd), W(o.u1, o.y0, -WALL_T), W(o.u1, o.y1, -WALL_T), W(o.u1, o.y1, dd), back, COL.wall);
    paint.quad(W(o.u0, o.y1, dd), W(o.u1, o.y1, dd), W(o.u1, o.y1, -WALL_T), W(o.u0, o.y1, -WALL_T), [0, -1, 0], COL.wall);
    paint.quad(W(o.u0, o.y0, dd), W(o.u1, o.y0, dd), W(o.u1, o.y0, -WALL_T), W(o.u0, o.y0, -WALL_T), [0, 1, 0], COL.wall);
  }
  rect(u, ub, lo, hi);
}

/** A curtain-wall panel whose glass is gone: its mullions and the spandrel at the slab stay (where cells stand). */
function mullions(paint, s, seg, sd, f, k, i, W) {
  const out = [sd.nrm[0], 0, sd.nrm[1]];
  const y0 = seg.y[f], y1 = seg.y[f + 1], d = 0.02;
  const standing = (col, row) => !s.cells[i * CELLS + row * CU + col];
  const dy = (y1 - y0) / CV;
  for (const [u, col] of [[sd.u[k] + 0.07, 0], [sd.u[k + 1] - 0.07, CU - 1]]) {
    for (let row = 0; row < CV; row++) {
      if (!standing(col, row)) continue;
      paint.quad(W(u - 0.07, y0 + dy * row, d), W(u + 0.07, y0 + dy * row, d), W(u + 0.07, y0 + dy * (row + 1), d), W(u - 0.07, y0 + dy * (row + 1), d), out, COL.mullion);
    }
  }
  const du = (sd.u[k + 1] - sd.u[k]) / CU;
  for (let col = 0; col < CU; col++) {
    if (!standing(col, CV - 1)) continue;
    const u0 = sd.u[k] + du * col, u1 = u0 + du;
    paint.quad(W(u0, y1 - 0.55, d), W(u1, y1 - 0.55, d), W(u1, y1, d), W(u0, y1, d), out, COL.mullion);
  }
}

/**
 * The edges of a panel's gone cells: torn jambs (teeth of wall into the hole) where a neighbouring
 * cell stands, the floor slab under the bottom row, the edge of the slab above the top row, a lump of
 * broken wall on the floor now and then.
 */
function cellEdges(paint, shape, s, seg, sd, f, k, i, W, cap, bd, face) {
  const out = [sd.nrm[0], 0, sd.nrm[1]], inn = [-sd.nrm[0], 0, -sd.nrm[1]];
  const along = [sd.dir[0], 0, sd.dir[1]], back = [-sd.dir[0], 0, -sd.dir[1]];
  const top = seg.y[f + 1] - SLAB_T;
  const gone = (kk, col, row) => {
    if (kk < 0 || kk >= sd.nb) return false; // the corner stands
    if (isDown(s, sd.sec[kk], f)) return true;
    return !!s.cells[(sd.first + f * sd.nb + kk) * CELLS + row * CU + col];
  };
  const r = rng(seedOf(bd.key, i, 'jamb'));
  for (let cc = 0; cc < CELLS; cc++) {
    if (!s.cells[i * CELLS + cc]) continue;
    const q = cellRect(seg, sd, f, k, cc);
    const { col, row } = q;
    const ya = q.y0, yb = Math.min(q.y1, top);
    // Floor and slab.
    if (row === 0) paint.quad(W(q.u0, ya + 0.005, 0), W(q.u1, ya + 0.005, 0), W(q.u1, ya + 0.005, -WALL_T - 0.01), W(q.u0, ya + 0.005, -WALL_T - 0.01), [0, 1, 0], COL.slab);
    if (row === CV - 1) {
      paint.quad(W(q.u0, top, 0), W(q.u1, top, 0), W(q.u1, top, -WALL_T - 0.01), W(q.u0, top, -WALL_T - 0.01), [0, -1, 0], COL.slab);
      paint.quad(W(q.u0, top, 0.002), W(q.u1, top, 0.002), W(q.u1, seg.y[f + 1], 0.002), W(q.u0, seg.y[f + 1], 0.002), out, COL.slab);
    }
    // Side jambs: the wall to the left / right goes on.
    const leftK = col > 0 ? k : k - 1, leftCol = col > 0 ? col - 1 : CU - 1;
    const rightK = col < CU - 1 ? k : k + 1, rightCol = col < CU - 1 ? col + 1 : 0;
    if (yb - ya > 0.02) {
      if (!gone(leftK, leftCol, row)) teethV(paint, W, q.u0, 1, ya, yb, along, out, inn, cap, r, face);
      if (!gone(rightK, rightCol, row)) teethV(paint, W, q.u1, -1, ya, yb, back, out, inn, cap, r, face);
    }
    // Wall standing below / above inside this floor.
    if (row > 0 && !s.cells[i * CELLS + (row - 1) * CU + col]) teethH(paint, W, q.u0, q.u1, ya, 1, out, inn, cap, r, along, back, face);
    if (row < CV - 1 && !s.cells[i * CELLS + (row + 1) * CU + col] && q.y1 < top) teethH(paint, W, q.u0, q.u1, q.y1, -1, out, inn, cap, r, along, back, face);
    // A lump of broken wall on the floor.
    if (row === 0 && r() < 0.35) {
      const at = new THREE.Vector3(...W(q.u0 + r() * (q.u1 - q.u0), ya + 0.1, -r() * WALL_T));
      _q.setFromEuler(_e.set(r() * 0.5, r() * 3, r() * 0.5));
      paint.box(at, 0.25 + r() * 0.3, 0.12 + r() * 0.15, 0.2 + r() * 0.25, _q, cap);
    }
  }
}

/** A torn vertical jamb at u, the wall on the -side of it (side 1: teeth reach toward +u). */
function teethV(paint, W, u, side, ya, yb, dirN, out, inn, cap, r, face = cap) {
  const teeth = 2;
  let prev = 0;
  for (let t = 0; t < teeth; t++) {
    const y0 = ya + ((yb - ya) * t) / teeth, y1 = ya + ((yb - ya) * (t + 1)) / teeth;
    const dl = 0.02 + r() * 0.16;
    const ue = u + side * dl;
    const [u0, u1] = side > 0 ? [u, ue] : [ue, u];
    paint.quad(W(u0, y0, 0), W(u1, y0, 0), W(u1, y1, 0), W(u0, y1, 0), out, face);
    paint.quad(W(u0, y0, -WALL_T), W(u1, y0, -WALL_T), W(u1, y1, -WALL_T), W(u0, y1, -WALL_T), inn, COL.wall);
    paint.quad(W(ue, y0, 0), W(ue, y0, -WALL_T), W(ue, y1, -WALL_T), W(ue, y1, 0), dirN, cap);
    const lo = Math.min(prev, dl), hi = Math.max(prev, dl);
    if (t > 0 && hi - lo > 0.01) {
      const sa = u + side * lo, sb = u + side * hi;
      paint.quad(W(Math.min(sa, sb), y0, 0), W(Math.max(sa, sb), y0, 0), W(Math.max(sa, sb), y0, -WALL_T), W(Math.min(sa, sb), y0, -WALL_T), prev < dl ? [0, -1, 0] : [0, 1, 0], cap);
    }
    prev = dl;
  }
}

/** A torn horizontal edge at height y (side 1: wall below, teeth reach up; -1: wall above, teeth hang down). */
function teethH(paint, W, ua, ub, y, side, out, inn, cap, r, along, back, face = cap) {
  const teeth = 2;
  for (let t = 0; t < teeth; t++) {
    const u0 = ua + ((ub - ua) * t) / teeth, u1 = ua + ((ub - ua) * (t + 1)) / teeth;
    const dl = 0.02 + r() * 0.14;
    const ye = y + side * dl;
    const [y0, y1] = side > 0 ? [y, ye] : [ye, y];
    paint.quad(W(u0, y0, 0), W(u1, y0, 0), W(u1, y1, 0), W(u0, y1, 0), out, face);
    paint.quad(W(u0, y0, -WALL_T), W(u1, y0, -WALL_T), W(u1, y1, -WALL_T), W(u0, y1, -WALL_T), inn, COL.wall);
    paint.quad(W(u0, ye, 0), W(u1, ye, 0), W(u1, ye, -WALL_T), W(u0, ye, -WALL_T), side > 0 ? [0, 1, 0] : [0, -1, 0], cap);
    paint.quad(W(u0, y0, 0), W(u0, y0, -WALL_T), W(u0, y1, -WALL_T), W(u0, y1, 0), back, cap);
    paint.quad(W(u1, y0, 0), W(u1, y0, -WALL_T), W(u1, y1, -WALL_T), W(u1, y1, 0), along, cap);
  }
}

/** Floor f of section sec where its neighbour nb came down: the slabs broken off along the line, the walls' torn ends, rebar. */
function brokenEdge(paint, seg, sec, nb, f, cap, bd) {
  const r = rng(seedOf(bd.key, sec.i, nb.i, f, 'edge'));
  // The line between them and the direction toward the fallen one.
  const alongX = nb.ix === sec.ix; // the line runs along x (neighbour north or south)
  const dir = alongX ? [0, 0, nb.iz > sec.iz ? 1 : -1] : [nb.ix > sec.ix ? 1 : -1, 0, 0];
  const at = alongX ? (nb.iz > sec.iz ? sec.z2 : sec.z1) : nb.ix > sec.ix ? sec.x2 : sec.x1;
  const a0 = alongX ? sec.x1 : sec.z1, a1 = alongX ? sec.x2 : sec.z2;
  const P = (a, y, o = 0) => (alongX ? [a, y, at + dir[2] * o] : [at + dir[0] * o, y, a]);
  const n = Math.max(2, Math.round((a1 - a0) / 1.3));
  for (const [yTop, isFloor] of [[seg.y[f + 1], false], [seg.y[f], true]]) {
    if (isFloor && f === 0 && seg.g === 0) continue;
    const yb = yTop - SLAB_T;
    for (let t = 0; t < n; t++) {
      const b0 = a0 + ((a1 - a0) * t) / n, b1 = a0 + ((a1 - a0) * (t + 1)) / n;
      const o = r() * 0.7; // how far this piece of slab still reaches out
      paint.quad(P(b0, yb, o), P(b1, yb, o), P(b1, yTop, o), P(b0, yTop, o), dir, COL.slab);
      if (o > 0.02) {
        paint.quad(P(b0, yTop, 0), P(b1, yTop, 0), P(b1, yTop, o), P(b0, yTop, o), [0, 1, 0], isFloor ? COL.floor : COL.slab);
        paint.quad(P(b0, yb, 0), P(b1, yb, 0), P(b1, yb, o), P(b0, yb, o), [0, -1, 0], isFloor ? COL.ceiling : COL.slab);
        const side = alongX ? [1, 0, 0] : [0, 0, 1];
        paint.quad(P(b0, yb, 0), P(b0, yb, o), P(b0, yTop, o), P(b0, yTop, 0), side.map((v) => -v), COL.slab);
        paint.quad(P(b1, yb, 0), P(b1, yb, o), P(b1, yTop, o), P(b1, yTop, 0), side, COL.slab);
      }
      if (r() < 0.45) {
        _q.setFromEuler(_e.set((r() - 0.5) * 0.8, r() * 6, (r() - 0.5) * 0.8));
        _p.set(...P(b0 + r() * (b1 - b0), yb + SLAB_T / 2, o + 0.3));
        paint.box(_p.clone(), 0.04, 0.04, 0.9 + r() * 0.8, _q, COL.rebar);
      }
    }
  }
  // The section's own outer walls end at the line: their cut ends.
  for (const [dirName, on] of [['n', sec.ext.n], ['s', sec.ext.s], ['w', sec.ext.w], ['e', sec.ext.e]]) {
    if (!on) continue;
    const runsX = dirName === 'n' || dirName === 's';
    if (runsX !== alongX) {
      // A wall perpendicular to the line ends on it.
      const w0 = dirName === 'n' ? sec.z1 : dirName === 's' ? sec.z2 - WALL_T : dirName === 'w' ? sec.x1 : sec.x2 - WALL_T;
      const y0 = seg.y[f], y1 = seg.y[f + 1];
      const o = 0.05 + r() * 0.2;
      paint.quad(P(w0, y0, o), P(w0 + WALL_T, y0, o), P(w0 + WALL_T, y1, o), P(w0, y1, o), dir, cap);
    }
  }
}

/** Whether section sec's rooms on floor f are drawn (as interior() decides; a posed body's too). */
function openAt(shape, s, sec, f) {
  if (isDown(s, sec.i, f)) {
    if (!posedAt(shape, s, sec.i, f)) return false;
  } else if (sectionOpen(shape, s, sec, f)) return true;
  const seg = shape.segs[sec.g];
  for (const [si, k] of sec.bays) {
    const i = seg.sides[si].first + f * seg.sides[si].nb + k;
    if (s.glass[i] || panelOpen(s, i)) return true;
  }
  return false;
}

/** Whether floor f of section sec moves now (it stood in fallSince, or stood posed and is let go). */
function movingAt(shape, s, fallSince, sec, f) {
  if (!fallSince || !isDown(s, sec, f)) return false;
  if (!isDown(fallSince, sec, f)) return true;
  const was = posedAt(shape, fallSince, sec, f), pb = posedAt(shape, s, sec, f);
  return !!was && !(pb && samePose(pb.e, was.e));
}

/** An inner wall on the line between an open section and a closed neighbour, facing the open one. */
function partition(paint, sec, nb, y0, y1) {
  if (nb.ix === sec.ix) {
    const z = nb.iz > sec.iz ? sec.z2 : sec.z1, n = [0, 0, nb.iz > sec.iz ? -1 : 1];
    paint.quad([sec.x1, y0, z], [sec.x2, y0, z], [sec.x2, y1, z], [sec.x1, y1, z], n, COL.wall);
  } else {
    const x = nb.ix > sec.ix ? sec.x2 : sec.x1, n = [nb.ix > sec.ix ? -1 : 1, 0, 0];
    paint.quad([x, y0, sec.z1], [x, y0, sec.z2], [x, y1, sec.z2], [x, y1, sec.z1], n, COL.wall);
  }
}

/** The last slab of a section that came down from floor fd: its top, and the top of its walls. */
function stumpTop(paint, seg, sec, fd, cap) {
  const y = seg.y[fd] + 0.005;
  paint.quad([sec.x1, y, sec.z1], [sec.x2, y, sec.z1], [sec.x2, y, sec.z2], [sec.x1, y, sec.z2], [0, 1, 0], COL.slab);
  for (const [si, k] of sec.bays) {
    const sd = seg.sides[si];
    paint.quad(sidePoint(sd, sd.u[k], y + 0.01, 0), sidePoint(sd, sd.u[k + 1], y + 0.01, 0), sidePoint(sd, sd.u[k + 1], y + 0.01, -WALL_T), sidePoint(sd, sd.u[k], y + 0.01, -WALL_T), [0, 1, 0], cap);
  }
}

/** Wall-textured quads (chunks of the building's own wall on piles and heaps): position, normal, uv like facade.js Batch. */
class TexBatch {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.idx = [];
    this.count = 0;
  }

  box(center, sx, sy, sz, q, tile = 1.6) {
    const c = (x, y, z) => _p.set((x * sx) / 2, (y * sy) / 2, (z * sz) / 2).applyQuaternion(q).add(center).toArray();
    const faces = [
      [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1], [0, 0, 1], sx, sy],
      [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1], [0, 0, -1], sx, sy],
      [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1], [1, 0, 0], sz, sy],
      [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, 0, 0], sz, sy],
      [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1], [0, 1, 0], sx, sz],
    ];
    const u0 = center.x * 0.37 % 1, v0 = center.z * 0.53 % 1; // a different part of the texture per chunk
    for (const [a, b, cc, d, nn, w, h] of faces) {
      const i = this.count;
      for (const p of [c(...a), c(...b), c(...cc), c(...d)]) this.pos.push(p[0], p[1], p[2]);
      _n.set(...nn).applyQuaternion(q);
      for (let k = 0; k < 4; k++) this.nor.push(_n.x, _n.y, _n.z);
      this.uv.push(u0, v0, u0 + w / tile, v0, u0 + w / tile, v0 + h / tile, u0, v0 + h / tile);
      this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
      this.count += 4;
    }
  }

  /** like: a part whose layout to match (walls with more attributes, e.g. facade.js wgrime: filled in, darker). */
  done(like = null) {
    const out = { names: ['position', 'normal', 'uv'], sizes: [3, 3, 2], data: [Float32Array.from(this.pos), Float32Array.from(this.nor), Float32Array.from(this.uv)], index: Uint32Array.from(this.idx), count: this.count };
    if (!like || sameLayout(like, out)) return out;
    const data = like.names.map((name, a) => {
      const i = out.names.indexOf(name);
      if (i >= 0 && out.sizes[i] === like.sizes[a]) return out.data[i];
      const arr = new Float32Array(this.count * like.sizes[a]);
      if (name === 'wgrime') for (let v = 0; v < this.count; v++) (arr[v * 3] = 0.3), (arr[v * 3 + 1] = 0.4);
      return arr;
    });
    return { names: like.names, sizes: like.sizes, data, index: out.index, count: this.count };
  }
}

/** The chunk mesh key whose material textures rubble chunks: the building's wall (towers: their trim). */
function chunkKeyOf(bd) {
  const keys = Object.keys(bd.saved);
  return keys.find((k) => k.startsWith('w:')) ?? keys.find((k) => k.startsWith('t:')) ?? null;
}

/** Dust and broken masonry colors, tinted by what the wall was (tone: its average color). */
function rubbleColors(mat, tone = null) {
  const cap = tone ?? new THREE.Color(MATERIALS[mat]?.cap ?? '#9b9890');
  return [
    new THREE.Color('#57524b').lerp(cap, 0.4),
    new THREE.Color('#66605a').lerp(cap, 0.3),
    new THREE.Color('#45413c').lerp(cap, 0.15),
    new THREE.Color('#77716a').lerp(cap, 0.3),
    cap.clone().multiplyScalar(0.75),
  ];
}

/** A chunk: wall-textured when the building's wall can be used, else painted. */
function chunk(paint, at, sx, sy, sz, q, color, textured) {
  if (textured && paint.chunks) paint.chunks.box(at, sx, sy, sz, q);
  else paint.box(at, sx, sy, sz, q, color);
}

/** Rubble piles at the foot of the walls (destruct-building.js rubblePiles). */
function rubble(bd, paint) {
  const cols5 = rubbleColors(bd.shape.mat, bd.tone);
  for (const p of rubblePiles(bd.shape, bd.state)) {
    const r = rng(seedOf(bd.key, p.seg, p.sd, p.k, 'pile'));
    const rows = 7, cols = 9;
    const at = (u, d, y) => [p.x + p.along[0] * u + p.out[0] * d, y, p.z + p.along[1] * u + p.out[1] * d];
    const jitter = Array.from({ length: rows * cols }, () => r());
    paint.grid(rows, cols, (i, j) => {
      const dn = i / (rows - 1), un = j / (cols - 1);
      const u = (un - 0.5) * p.w * (1 + 0.3 * dn);
      const d = -0.35 + dn * (p.d + 0.35);
      const edge = j === 0 || j === cols - 1 || i === rows - 1;
      // A low rounded mound against the wall, a little lumpy.
      const hh = edge ? -0.05 : p.h * Math.cos((dn * Math.PI) / 2) ** 1.3 * Math.sin(Math.PI * un) ** 0.6 * (0.82 + 0.36 * jitter[i * cols + j]);
      return at(u, d, p.y + hh);
    }, (i, j) => cols5[Math.floor(jitter[i * cols + j] * 4)]);
    const n = Math.min(12, 2 + Math.floor(p.n * 4));
    for (let k = 0; k < n; k++) {
      const u = (r() - 0.5) * p.w, d = r() * p.d * 0.85;
      const s = 0.2 + r() * 0.45;
      const hh = p.h * Math.max(0, 1 - d / p.d) * 0.75;
      _q.setFromEuler(_e.set(r() * 1.2, r() * 6, r() * 1.2));
      chunk(paint, new THREE.Vector3(...at(u, d, p.y + hh)), s * (1 + r()), s * 0.6, s, _q, cols5[4], r() < 0.6);
    }
  }
}

/** One heap (destruct-building.js heapsOf): a lumpy mound with slabs, chunks and rebar on it. local: y = 0 (animated). */
function heap(bd, paint, hp, { local = false } = {}) {
  const r = rng(seedOf(bd.key, hp.key, hp.secs.join(','), 'heap'));
  const cols5 = rubbleColors(bd.shape.mat, bd.tone);
  const y0 = local ? 0 : hp.y;
  const W = hp.x2 - hp.x1, D = hp.z2 - hp.z1;
  const rows = Math.min(30, Math.max(6, Math.round(D / 1.3) + 1)), cols = Math.min(30, Math.max(6, Math.round(W / 1.3) + 1));
  // Lumps: a few bumps (what fell where), small noise on top.
  const bumps = Array.from({ length: 2 + hp.secs.length * 2 }, () => [hp.x1 + r() * W, hp.z1 + r() * D, 1.5 + r() * 3, (r() - 0.35) * Math.min(1.8, hp.h * 0.3)]);
  const heightAt = (x, z) => {
    const base = heapHeight(hp, x, z);
    if (base <= 0) return -0.15;
    let h = base;
    for (const [bx, bz, br, bh] of bumps) h += bh * Math.max(0, 1 - Math.hypot(x - bx, z - bz) / br) ** 2 * Math.min(1, base / 1.5);
    return Math.max(0.02, h);
  };
  const jitter = Array.from({ length: rows * cols }, () => r());
  paint.grid(rows, cols, (i, j) => {
    const x = hp.x1 + (W * j) / (cols - 1), z = hp.z1 + (D * i) / (rows - 1);
    const h = heightAt(x, z);
    return [x, y0 + (h > 0 ? h + (jitter[i * cols + j] - 0.5) * Math.min(0.6, hp.h * 0.15) : h), z];
  }, (i, j) => cols5[Math.floor(jitter[i * cols + j] * 4)]);
  const area = hp.rects.reduce((a, q) => a + (q.x2 - q.x1) * (q.z2 - q.z1), 0);
  const n = Math.min(110, 10 + Math.round(area / 9));
  for (let k = 0; k < n; k++) {
    const q = hp.rects[Math.floor(r() * hp.rects.length)];
    const x = q.x1 + 0.6 + r() * Math.max(0.1, q.x2 - q.x1 - 1.2), z = q.z1 + 0.6 + r() * Math.max(0.1, q.z2 - q.z1 - 1.2);
    const h = heapHeight(hp, x, z);
    if (h <= 0.05) continue;
    const slab = r() < 0.3;
    const sx = slab ? 1.4 + r() * 2.2 : 0.4 + r() * 1.0, sy = slab ? 0.28 : 0.3 + r() * 0.6, sz = slab ? 1 + r() * 1.8 : 0.35 + r() * 0.8;
    _q.setFromEuler(_e.set((r() - 0.5) * 1.1, r() * 6, (r() - 0.5) * 1.1));
    const at = new THREE.Vector3(x, y0 + h - sy * 0.25, z);
    if (slab) paint.box(at, sx, sy, sz, _q, cols5[3]);
    else chunk(paint, at, sx, sy, sz, _q, cols5[4], r() < 0.65);
    if (r() < 0.2) {
      _q.setFromEuler(_e.set((r() - 0.5) * 1.6, r() * 6, (r() - 0.5) * 1.6));
      paint.box(new THREE.Vector3(x + 0.3, y0 + h + 0.4, z), 0.05, 1.4 + r(), 0.05, _q, COL.rebar);
    }
  }
  return hp;
}

/** On the roadway of a city (not on a block: sidewalks, lots, parks), rubble lies thin: traffic goes on over it. */
function roadCap(L, x, z) {
  if (!L || x < L.x0 || x > L.x0 + L.W || z < L.z0 || z > L.z0 + L.D) return Infinity;
  const p = L.bs + L.rw;
  const i = Math.floor((x - L.x0 - L.rw) / p), j = Math.floor((z - L.z0 - L.rw) / p);
  const nz = Math.round((L.D - L.rw) / p); // blocks are i-major: i * blocks_z + j
  const b = i >= 0 && j >= 0 && j < nz ? L.blocks[i * nz + j] : null;
  return b && x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2 ? Infinity : 0.12;
}

/** Inside another building of the city that still stands (rubble does not go in there). list: the buildings to look at (all). */
function standingAt(c, bd, x, z, list = c.byKey.values()) {
  for (const b of list) {
    if (b.key === bd.key || b.hidden || x < b.x1 || x > b.x2 || z < b.z1 || z > b.z2) continue;
    const o = c.buildings.get(b.key);
    if (o && flattened(o.shape, o.state)) return false;
    return true;
  }
  return false;
}

/** The low strip of rubble along a toppled part's fall line (destruct-building.js stripsOf): a lumpy layer with chunks on it, thin on the roadway. */
function strip(c, bd, paint, st) {
  const r = rng(seedOf(bd.key, st.key, st.seed, 'strip'));
  const cols5 = rubbleColors(bd.shape.mat, bd.tone);
  const L = c.view.layout;
  // On the ground there: roadway, sidewalks, the terrain past the city.
  const ents = destruction.entities;
  const P = (a, cc, h) => {
    const x = st.x + st.dir[0] * a + st.perp[0] * cc, z = st.z + st.dir[1] * a + st.perp[1] * cc;
    return [x, (ents ? ents.ground(x, z) : st.y) + h, z];
  };
  const rows = Math.min(64, Math.max(6, Math.round(st.len / 1.8) + 1)), cols = Math.min(16, Math.max(4, Math.round(st.w / 1.8) + 1));
  // The buildings its box touches (it is tested a thousand times).
  const ends = [P(0, -st.w / 2, 0), P(0, st.w / 2, 0), P(st.len, -st.w / 2, 0), P(st.len, st.w / 2, 0)];
  const bx1 = Math.min(...ends.map((p) => p[0])), bx2 = Math.max(...ends.map((p) => p[0])), bz1 = Math.min(...ends.map((p) => p[2])), bz2 = Math.max(...ends.map((p) => p[2]));
  const around = [...c.byKey.values()].filter((b) => b.x2 >= bx1 && b.x1 <= bx2 && b.z2 >= bz1 && b.z1 <= bz2);
  const blocked = (x, z) => standingAt(c, bd, x, z, around);
  const jitter = Array.from({ length: rows * cols }, () => r());
  paint.grid(rows, cols, (i, j) => {
    const a = (st.len * i) / (rows - 1), cc = -st.w / 2 + (st.w * j) / (cols - 1);
    const [x, , z] = P(a, cc, 0);
    if (blocked(x, z)) return P(a, cc, -0.3);
    const h = stripHeight(st, a, cc, roadCap(L, x, z));
    return P(a, cc, h > 0.02 ? h + (jitter[i * cols + j] - 0.5) * Math.min(0.2, h * 0.5) : -0.08);
  }, (i, j) => cols5[Math.floor(jitter[i * cols + j] * 4)]);
  // Broken slabs and chunks on it, off the roadway.
  const n = Math.min(80, Math.round((st.len * st.w) / 28));
  for (let k = 0; k < n; k++) {
    const a = 2 + r() * (st.len - 7), cc = (r() - 0.5) * (st.w - 3);
    const [x, , z] = P(a, cc, 0);
    const slab = r() < 0.3;
    const sx = slab ? 1.2 + r() * 1.8 : 0.35 + r() * 0.8, sy = slab ? 0.25 : 0.25 + r() * 0.4, sz = slab ? 0.9 + r() * 1.4 : 0.3 + r() * 0.7;
    const tex = r() < 0.6;
    if (roadCap(L, x, z) < 1 || blocked(x, z)) continue;
    const h = stripHeight(st, a, cc);
    if (h < 0.1) continue;
    _q.setFromEuler(_e.set((r() - 0.5) * 0.7, r() * 6, (r() - 0.5) * 0.7));
    const at = new THREE.Vector3(...P(a, cc, h - sy * 0.3));
    if (slab) paint.box(at, sx, sy, sz, _q, cols5[3]);
    else chunk(paint, at, sx, sy, sz, _q, cols5[4], tex);
  }
}

// ---- live: debris, chunks, dust ---------------------------------------------------------------------------

const MAX_PANEL_DEBRIS = 6; // panels per event whose cells are fractured into physics pieces (the rest: cheap chunks)
const DUST = '#a39b8e';

function wallMaterialOf(c, bd) {
  save(c, bd);
  const meshes = c.view.damage.meshes.get(bd.span.chunk);
  for (const k of Object.keys(bd.saved)) if ((k.startsWith('w:') || k.startsWith('f:')) && meshes?.get(k)) return own(meshes.get(k).material);
  return capMaterial(bd.shape.mat);
}

/**
 * The average color of a building's wall (its texture sampled once per material, in idle time when a
 * city is first seen), so broken edges, chunks and rubble look like that wall; the material's cut
 * color until then.
 */
const tones = new WeakMap(); // material -> Color, or null while it is being worked out
function toneOf(c, bd) {
  const material = wallMaterialOf(c, bd);
  const t = tones.get(material);
  if (t) return t;
  if (t === undefined) sampleTone(material);
  return new THREE.Color(MATERIALS[bd.shape.mat]?.cap ?? '#9b9890');
}

function sampleTone(material) {
  const img = material?.map?.image;
  if (!img || !(img.width > 0) || typeof createImageBitmap !== 'function') return;
  tones.set(material, null);
  const idle = window.requestIdleCallback ?? ((f) => setTimeout(f, 50));
  idle(() => {
    createImageBitmap(img, { resizeWidth: 4, resizeHeight: 4, resizeQuality: 'low' })
      .then((bmp) => {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 4;
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.drawImage(bmp, 0, 0);
        bmp.close?.();
        const d = g.getImageData(0, 0, 4, 4).data;
        let r = 0, gg = 0, b = 0;
        for (let i = 0; i < d.length; i += 4) (r += d[i]), (gg += d[i + 1]), (b += d[i + 2]);
        const n = d.length / 4;
        const t = new THREE.Color().setRGB(r / n / 255, gg / n / 255, b / n / 255, THREE.SRGBColorSpace);
        if (material.color) t.multiply(material.color);
        tones.set(material, t);
      })
      .catch(() => tones.set(material, new THREE.Color(0x8f8a82)));
  }, { timeout: 4000 });
}

/** A city seen for the first time: the tones of its wall materials worked out ahead, in idle time. */
function sampleCityTones(view) {
  for (const m of view.damage?.meshes?.values() ?? []) for (const [k, mesh] of m) if ((k.startsWith('w:') || k.startsWith('f:')) && !tones.has(mesh.material)) sampleTone(mesh.material);
}

const near = (p, max) => {
  const cam = destruction.camera?.position;
  return !cam || Math.hypot(cam.x - p[0], cam.y - p[1], cam.z - p[2]) < max;
};

/**
 * Cheap falling chunks (no physics bodies): one instanced mesh, simple ballistics onto the ground,
 * a while at rest, then they sink away. They carry what the physics budget cannot, so no bit of
 * wall ever just vanishes.
 */
const BITS_MAX = 700;
const bits = {
  mesh: null,
  list: [],
  dirty: false,
  ensure() {
    if (this.mesh || !destruction.scene) return !!this.mesh;
    const geo = rubbleShapes().lump.all; // battered lumps (never disposed: shared)
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0, flatShading: true });
    mat.name = 'building chunks';
    const mesh = new THREE.InstancedMesh(geo, mat, BITS_MAX);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.raycast = () => {};
    mesh.userData.noCollide = true;
    mesh.setColorAt(0, new THREE.Color(1, 1, 1));
    mesh.visible = false;
    destruction.scene.add(mesh);
    this.mesh = mesh;
    return true;
  },
  /** A chunk at p (Vector3-ish array) flying with v, size m, color, belonging to owner. */
  add(p, v, size, color, owner, r) {
    if (!this.ensure()) return false;
    if (this.list.length >= BITS_MAX) {
      // Recycle the oldest resting one.
      const i = this.list.findIndex((b) => b.rest > 0);
      if (i < 0) return false;
      this.list.splice(i, 1);
    }
    this.list.push({
      p: new THREE.Vector3(p[0], p[1], p[2]), v: new THREE.Vector3(v[0], v[1], v[2]),
      q: new THREE.Quaternion().setFromEuler(_e.set(r() * 6, r() * 6, r() * 6)), w: new THREE.Vector3((r() - 0.5) * 10, (r() - 0.5) * 10, (r() - 0.5) * 10),
      s: new THREE.Vector3(size * (0.75 + r() * 0.5), size * (0.55 + r() * 0.35), size * (0.65 + r() * 0.5)),
      color: color.clone().multiplyScalar(0.6 + r() * 0.3), owner, ground: null, rest: 0, stay: DEBRIS_LIFE * (0.45 + 0.3 * r()), sink: 0, bounces: 0,
    });
    this.dirty = true;
    stats.thrown++;
    return true;
  },
  update(dt) {
    if (!this.mesh || (!this.list.length && !this.dirty)) return;
    const ents = destruction.entities;
    let moved = this.dirty;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const b = this.list[i];
      if (b.rest > 0) {
        b.rest += dt;
        if (b.rest < b.stay) continue;
        b.sink += dt;
        b.p.y -= dt * 0.25;
        moved = true;
        if (b.sink > 2.5) this.list.splice(i, 1);
        continue;
      }
      moved = true;
      b.v.y -= 9.81 * dt;
      b.p.addScaledVector(b.v, dt);
      if (b.w.lengthSq() > 1e-4) b.q.premultiply(_q.setFromAxisAngle(_a.copy(b.w).normalize(), b.w.length() * dt));
      const r = b.s.y * 0.45;
      if (b.ground === null || b.p.y - r < b.ground + 2) b.ground = ents ? ents.ground(b.p.x, b.p.z) : 0;
      if (b.p.y - r < b.ground) {
        b.p.y = b.ground + r;
        b.v.y = -b.v.y * 0.3;
        b.v.x *= 0.55;
        b.v.z *= 0.55;
        b.w.multiplyScalar(0.5);
        if (++b.bounces > 2 || Math.hypot(b.v.x, b.v.y, b.v.z) < 0.8) b.rest = 1e-6;
      }
      if (b.p.y < -500) this.list.splice(i, 1);
    }
    if (!moved) return;
    this.dirty = false;
    const m = this.mesh;
    for (let i = 0; i < this.list.length; i++) {
      const b = this.list[i];
      const k = b.sink > 0 ? Math.max(0.01, 1 - b.sink / 2.5) : 1;
      _m4.compose(b.p, b.q, _s.copy(b.s).multiplyScalar(k));
      m.setMatrixAt(i, _m4);
      m.setColorAt(i, b.color);
    }
    m.count = this.list.length;
    m.visible = m.count > 0;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    stats.bits = this.list.length;
    stats.bitsMax = Math.max(stats.bitsMax, this.list.length);
  },
  clear(owner) {
    const n = this.list.length;
    this.list = this.list.filter((b) => b.owner !== owner);
    if (this.list.length !== n) this.dirty = true;
  },
};
const _s = new THREE.Vector3();

/**
 * Physics pieces that came to rest: left lying a while, then shrunk away (repair clears them). At most
 * RESTING_MAX lie about (each is a couple of draw calls); past that the oldest go early.
 */
const RESTING_MAX = 40;
const resting = {
  list: [],
  add(mesh, owner) {
    this.list.push({ mesh, owner, t: 0, stay: DEBRIS_LIFE * (0.5 + 0.3 * Math.random()) });
    let over = this.list.filter((e) => e.t < e.stay).length - RESTING_MAX;
    for (const e of this.list) {
      if (over <= 0) break;
      if (e.t < e.stay) (e.t = e.stay), over--;
    }
  },
  update(dt) {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const e = this.list[i];
      e.t += dt;
      if (e.t < e.stay) continue;
      const k = (e.t - e.stay) / 1.5;
      e.mesh.scale.setScalar(Math.max(0.01, 1 - k));
      if (k >= 1) {
        e.mesh.removeFromParent();
        e.mesh.traverse((o) => o.isMesh && o.geometry.dispose());
        this.list.splice(i, 1);
      }
    }
  },
  clear(owner) {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const e = this.list[i];
      if (e.owner !== owner) continue;
      e.mesh.removeFromParent();
      e.mesh.traverse((o) => o.isMesh && o.geometry.dispose());
      this.list.splice(i, 1);
    }
  },
};

function liveEffects(c, bd, before, s, evs) {
  const { shape } = bd;
  const blast = evs.find((e) => e.t === 'blast');
  const hit = evs.find((e) => e.t === 'hit');
  const from = blast?.p ?? null;
  // A toppled building landing on it (src 'fall', a dozen or more impacts in a second or two): lighter
  // (no fractured pieces, fewer chunks and puffs), the falling mass and its dust carry the show.
  const landing = blast?.src === 'fall';
  let panels = 0, shards = 0;
  const wallMat = wallMaterialOf(c, bd);
  const cols5 = rubbleColors(shape.mat, (bd.tone = toneOf(c, bd)));
  for (const seg of shape.segs) {
    for (const sd of seg.sides) {
      for (let f = 0; f < seg.floors; f++) {
        for (let k = 0; k < sd.nb; k++) {
          const i = sd.first + f * sd.nb + k;
          // Came down: the collapse shows it. A slumped or leaning body standing still: from where it stands.
          const pm = isDown(s, sd.sec[k], f) ? posedAt(shape, s, sd.sec[k], f) : null;
          if (isDown(s, sd.sec[k], f) && (!pm || movingAt(shape, s, before, sd.sec[k], f))) continue;
          const SP = pm ? (...a) => mApply(pm.M, sidePoint(...a)) : sidePoint;
          if (s.peeled?.[i] && !before.peeled?.[i]) continue; // a façade peeling off: its fall shows it
          const fresh = [];
          for (let cc = 0; cc < CELLS; cc++) if (s.cells[i * CELLS + cc] && !before.cells[i * CELLS + cc]) fresh.push(cc);
          const newGlass = s.glass[i] && !before.glass[i] && !fresh.length;
          if (!fresh.length && !newGlass) continue;
          const cu = (sd.u[k] + sd.u[k + 1]) / 2, cy = (seg.y[f] + seg.y[f + 1]) / 2;
          const center = SP(sd, cu, cy, -WALL_T / 2);
          if (!near(center, 500)) continue;
          let dir = [sd.nrm[0], 0.2, sd.nrm[1]];
          if (from) {
            const v = [center[0] - from[0], center[1] - from[1], center[2] - from[2]];
            const l = Math.hypot(...v) || 1;
            dir = v.map((x) => x / l);
            // A blast outside throws the wall in; one inside throws it out. Either way a bit outward too, so it is seen.
          } else if (hit?.d) dir = hit.d;
          if (fresh.length) {
            const r = rng(seedOf(bd.key, i, s.cells.length, fresh.join(','), 'bits'));
            // The bounds of the fresh cells.
            let u0 = Infinity, u1 = -Infinity, y0 = Infinity, y1 = -Infinity;
            for (const cc of fresh) {
              const q = cellRect(seg, sd, f, k, cc);
              u0 = Math.min(u0, q.u0); u1 = Math.max(u1, q.u1); y0 = Math.min(y0, q.y0); y1 = Math.max(y1, q.y1);
            }
            if (!landing || panels % 3 === 0) puffs.dust(new THREE.Vector3(...SP(sd, (u0 + u1) / 2, (y0 + y1) / 2, 0.5)), { color: DUST, count: landing ? 2 : Math.min(6, 2 + fresh.length), spread: Math.max(1.2, u1 - u0) * 1.2, size: 1.6 + fresh.length * 0.12, rise: 0.5, life: 2.4, seed: seedOf(bd.key, i, 'dust') });
            const physics = !pm && !landing && panels < MAX_PANEL_DEBRIS && debris.free() > 10 && near(center, 200);
            panels++;
            if (physics) cellDebris(bd, sd, u0, u1, y0, y1, fresh.length, i, dir, wallMat);
            // Cheap chunks for every fresh cell (fewer where physics pieces fly too).
            for (const [ci, cc] of fresh.entries()) {
              const q = cellRect(seg, sd, f, k, cc);
              // (under what fell over: a bigger chunk now and then, not a spray of flakes)
              const n = landing ? (ci % 3 === 0 ? 1 : 0) : physics ? 1 : 2 + (r() < 0.5 ? 1 : 0);
              for (let m = 0; m < n; m++) {
                const p = SP(sd, q.u0 + r() * (q.u1 - q.u0), q.y0 + r() * (q.y1 - q.y0), -r() * WALL_T);
                const speed = 2 + r() * 6;
                const out = Math.max(0.6, 1.2 * (dir[0] * sd.nrm[0] + dir[2] * sd.nrm[1]) + 0.9);
                const v = [dir[0] * speed + sd.nrm[0] * out * 1.5 + (r() - 0.5) * 2.5, Math.max(0, dir[1]) * speed + 0.5 + r() * 2.5, dir[2] * speed + sd.nrm[1] * out * 1.5 + (r() - 0.5) * 2.5];
                bits.add(p, v, landing ? 0.6 + r() * 0.5 : 0.28 + r() * 0.34, cols5[Math.floor(r() * 5)], bd.owner, r);
              }
            }
          } else if (!pm && !landing && shards < 12 && debris.free() > 24 && near(center, 120)) {
            shards += glassShards(bd, seg, sd, f, k, i, dir);
          }
        }
      }
    }
  }
  // Sections that came down (or further down), bodies let go: the collapse plays.
  const fell = shape.secs.filter((sec) => s.down[sec.i] >= 0 && (before.down[sec.i] < 0 || s.down[sec.i] < before.down[sec.i]));
  if (fell.length || letGo(before, s).length) bd.pendingFall ??= before; // (applyRecord has seen it: startCollapse next frame)
}

/**
 * Pieces of the fresh hole in one panel flying away from the blast: a wall slab the size of the hole
 * (its wall face textured, the rest cut faces) cut into Voronoi chunks by the core's fracture worker;
 * cheap chunks if it fails.
 */
function cellDebris(bd, sd, u0, u1, y0, y1, nCells, i, dir, wallMat) {
  const r = rng(seedOf(bd.key, i, u0, y0, 'debris'));
  const bw = u1 - u0, fh = y1 - y0;
  const center = sidePoint(sd, (u0 + u1) / 2, (y0 + y1) / 2, -WALL_T / 2);
  const yaw = Math.atan2(sd.nrm[0], sd.nrm[1]);
  const cells = Math.min(debris.free() - 6, 2 + Math.min(6, Math.ceil(nCells * 0.7)));
  if (cells < 2) return;
  const toss = (obj, size, volume, hull) => {
    const speed = 3 + r() * 6;
    const v = [dir[0] * speed + sd.nrm[0] * 1.5 + (r() - 0.5) * 3, Math.max(0, dir[1]) * speed + 1.2 + r() * 2.5, dir[2] * speed + sd.nrm[1] * 1.5 + (r() - 0.5) * 3];
    obj.userData.owner = bd.owner;
    obj.userData.radius = size / 2;
    return debris.add(obj, { velocity: v, spin: [(r() - 0.5) * 9, (r() - 0.5) * 9, (r() - 0.5) * 9], hull, mass: volume * (MATERIALS[bd.shape.mat]?.density ?? 2000) * 0.6, settle: 'rubble', life: 6, onRest: (mesh) => resting.add(mesh, bd.owner) });
  };
  fracture({ surfaces: slabSurfaces(bw, fh, WALL_T), cells, seed: seedOf(bd.key, i, u0, y0, 'cut'), impact: [0, -fh * 0.2, WALL_T / 2], bias: 0.4, mat: bd.shape.mat })
    .then((chunks) => {
      // Cut faces in the wall's own color (vertex colors on the damage material: no new shader).
      const mats = [wallMat, insideMat];
      const cut = (bd.tone ?? new THREE.Color(MATERIALS[bd.shape.mat]?.cap ?? '#9b9890')).clone().lerp(COL.wall, 0.3).multiplyScalar(0.8);
      for (const ch of chunks) {
        if (debris.free() <= 2) break;
        const piece = new THREE.Group();
        const add = (s, material) => {
          const geo = new THREE.BufferGeometry();
          const pos = Float32Array.from(s.position);
          for (let q = 0; q < pos.length; q += 3) (pos[q] -= ch.center[0]), (pos[q + 1] -= ch.center[1]), (pos[q + 2] -= ch.center[2]);
          geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
          geo.setAttribute('normal', new THREE.BufferAttribute(s.normal, 3));
          if (material === insideMat) {
            const col = new Float32Array(pos.length);
            for (let q = 0; q < col.length; q += 3) (col[q] = cut.r), (col[q + 1] = cut.g), (col[q + 2] = cut.b);
            geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
          } else geo.setAttribute('uv', new THREE.BufferAttribute(s.uv ?? new Float32Array((pos.length / 3) * 2), 2));
          geo.computeBoundingSphere();
          const m = new THREE.Mesh(geo, material);
          m.castShadow = true;
          piece.add(m);
        };
        for (const s of ch.groups) add(s, mats[s.group] ?? mats[1]);
        if (ch.cap) add(ch.cap, mats[1]);
        // Chunk center from the slab's frame (x along the wall, y up, z out) to the world.
        const [lx, ly, lz] = ch.center;
        piece.position.set(center[0] + sd.dir[0] * lx + sd.nrm[0] * lz, center[1] + ly, center[2] + sd.dir[1] * lx + sd.nrm[1] * lz);
        piece.rotation.set(0, yaw, 0);
        const hull = new Float32Array(ch.hull.length);
        for (let q = 0; q < hull.length; q += 3) (hull[q] = ch.hull[q] - lx), (hull[q + 1] = ch.hull[q + 1] - ly), (hull[q + 2] = ch.hull[q + 2] - lz);
        if (!toss(piece, ch.size ?? 0.8, ch.volume ?? 0.2, hull)) {
          piece.traverse((o) => o.isMesh && o.geometry.dispose());
          break;
        }
      }
    })
    .catch(() => {
      // No worker: cheap chunks.
      const cols5 = rubbleColors(bd.shape.mat, bd.tone);
      for (let p = 0; p < cells; p++) bits.add(sidePoint(sd, u0 + r() * bw, y0 + r() * fh, -r() * WALL_T), [dir[0] * 4 + (r() - 0.5) * 3, 1 + r() * 3, dir[2] * 4 + (r() - 0.5) * 3], 0.4 + r() * 0.3, cols5[Math.floor(r() * 5)], bd.owner, r);
    });
}

/** A wall slab w x h x t centered at 0 (x along the wall, y up, z out): its outer face group 0 (wall texture), the rest group 1. */
function slabSurfaces(w, h, t) {
  const x = w / 2, y = h / 2, z = t / 2;
  const faces = [
    [0, [[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]], [0, 0, 1]],
    [1, [[x, -y, -z], [-x, -y, -z], [-x, y, -z], [x, y, -z]], [0, 0, -1]],
    [1, [[x, -y, z], [x, -y, -z], [x, y, -z], [x, y, z]], [1, 0, 0]],
    [1, [[-x, -y, -z], [-x, -y, z], [-x, y, z], [-x, y, -z]], [-1, 0, 0]],
    [1, [[-x, y, z], [x, y, z], [x, y, -z], [-x, y, -z]], [0, 1, 0]],
    [1, [[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]], [0, -1, 0]],
  ];
  const out = [[], []].map(() => ({ position: [], normal: [], uv: [] }));
  for (const [g, [a, b, c, d], n] of faces) {
    const s = out[g];
    for (const p of [a, b, c, a, c, d]) {
      s.position.push(...p);
      s.normal.push(...n);
      s.uv.push((p[0] + x) / 2, (p[1] + y) / 2);
    }
  }
  return out.map((s, g) => ({ position: Float32Array.from(s.position), normal: Float32Array.from(s.normal), uv: Float32Array.from(s.uv), group: g }));
}

/** A few shards of a broken pane. */
function glassShards(bd, seg, sd, f, k, i, dir) {
  const r = rng(seedOf(bd.key, i, 'glass'));
  const ops = openings(seg, sd, f).filter((o) => o.u1 > sd.u[k] && o.u0 < sd.u[k + 1]);
  const o = ops[0] ?? { u0: sd.u[k], u1: sd.u[k + 1], y0: seg.y[f], y1: seg.y[f + 1] };
  const mat = capMaterial('glass');
  let n = 0;
  for (; n < 3; n++) {
    const s = 0.12 + r() * 0.25;
    const geo = new THREE.BoxGeometry(s, s * (0.6 + r()), 0.012);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.fromArray(sidePoint(sd, o.u0 + r() * (o.u1 - o.u0), o.y0 + r() * (o.y1 - o.y0), -0.25));
    mesh.rotation.set(r() * 3, r() * 3, r() * 3);
    mesh.userData.owner = bd.owner;
    mesh.userData.radius = s / 2;
    const out = [sd.nrm[0], sd.nrm[1]];
    const v = [out[0] * (1 + r() * 2) + dir[0] * 1.5, 0.5 + r(), out[1] * (1 + r() * 2) + dir[2] * 1.5];
    if (!debris.add(mesh, { velocity: v, spin: [r() * 6, r() * 6, r() * 6], mass: 0.2, settle: 'fade', life: 2 })) {
      geo.dispose();
      break;
    }
  }
  return n;
}

// ---- live: a section comes down ----------------------------------------------------------------------------

const anims = new Set(); // collapses playing: { c, bd, falls: [...], start, before }
const D2R = Math.PI / 180;
const ease = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const _m4 = new THREE.Matrix4(), _m4b = new THREE.Matrix4(), _m4c = new THREE.Matrix4();
const _hv = new THREE.Vector3(), _up = new THREE.Vector3();

/** A building coming down is heard (equip.js synthesizes it; far: meters at which it is half as loud). */
function sound(name, at, far = 70) {
  try {
    hooks.equip?.sound?.(name, at, far);
  } catch {
    /* no sound */
  }
}

/**
 * What came down now plays, per heap (deterministic from the record: destruct-building.js chooseFalls
 * and fallMotion), telegraphed first (1-3 s: creaks, cracks, dust at the failing floor, popping glass):
 * - a pancake: it gives a little, then drops into its footprint a little slower than free fall, often
 *   turning a few degrees, each floor band crushed where it meets the growing heap, dust squirting out;
 * - a body (topple, crushTopple, slump, lean, shear, hang, or one let go) moves as the shared motion says
 *   while the floors crushed under it break up on the heap one by one: it tips over and lands (its bands
 *   drawing apart, a tall one breaking into chunks, each band breaking up where it lands into a field of
 *   big chunks and slabs), or it comes to rest (a slump settles, a lean or a hang jolts to a stop);
 * - a peel: the façade's sheet leans out from its foot and falls into the street, breaking up as it lands.
 * The end state (heaps, posed bodies, strips in the overlay) takes over when it is done.
 */
function startCollapse(c, bd, before) {
  const t0 = performance.now();
  try {
    startCollapse1(c, bd, before);
  } catch (err) {
    // Never half-animated: whatever was made goes, the end state shows.
    console.error('[destruct-city] collapse failed (the end state is shown):', err);
    if (bd.anim) finishCollapse(bd.anim);
    for (const o of startedObjs) (o.removeFromParent(), o.traverse((m) => m.isMesh && !m.userData.sharedGeometry && m.geometry?.dispose()));
    bd.pendingFall = null;
    bd.cut = null;
    c.dirty.add(bd.group);
  } finally {
    startedObjs.length = 0;
    stats.collapseStartMs = performance.now() - t0;
    stats.startMax = Math.max(stats.startMax ?? 0, stats.collapseStartMs);
  }
}
const startedObjs = []; // what startCollapse1 has put in the scene so far (cleared when it is done)

/** The cut while a collapse plays: what stands, and the heaps that only grow now (drawn at once); what moves is the animation's (cut.fall). */
function cutDuring(c, bd, before, band) {
  const { shape, state: s } = bd;
  const cut = cutBuilding(c, bd, { fallSince: before, noHeap: true, band });
  const growing = new Set(cut.fall.keys());
  const paintStill = new Paint();
  paintStill.chunkKey = chunkKeyOf(bd);
  for (const hp of heapsOf(shape, s)) if (!growing.has(hp.key)) heap(bd, paintStill, hp);
  for (const st of stripsOf(shape, s)) if (!growing.has(st.key)) strip(c, bd, paintStill, st);
  if (paintStill.count) {
    const ins = cut.keep.get('inside');
    const done = paintStill.done();
    cut.keep.set('inside', ins ? concatParts(ins, done) : done);
  }
  return cut;
}

function startCollapse1(c, bd, before) {
  stopAnim(c, bd);
  const { shape, state: s } = bd;
  hide(c, bd);
  // Floors fall in bands (a few groups, each breaking up as it lands): fewer meshes to make at once.
  const band = bandOf(shape);
  const tc = performance.now();
  const cut = cutDuring(c, bd, before, band);
  stats.startCutMax = Math.max(stats.startCutMax ?? 0, performance.now() - tc);
  const heaps = new Map(heapsOf(shape, s).map((hp) => [hp.key, hp]));
  bd.cut = cut;
  bd.pendingFall = null;
  c.dirty.add(bd.group);
  const source = c.view.damage.meshes.get(bd.span.chunk);
  const cols5 = rubbleColors(shape.mat, (bd.tone = toneOf(c, bd)));
  const a = { c, bd, falls: [], start: performance.now(), cols5, before, band, faceMat: rubbleFaceMaterial(bd, source) };
  for (const [heapKey, layers] of cut.fall) {
    if (heapKey.startsWith('peel:')) {
      // A façade peels off: its sheet of wall falls into the street.
      const e = s.falls[+heapKey.slice(5)];
      if (!e || e.m !== MODE.peel || !near(bodyOf(shape, e).lead, 900)) continue;
      const mark = startedObjs.length;
      try {
        const list = fallLayers(c, bd, [], layers, band, source, e);
        if (list.length) a.falls.push(startBody(a, bd, null, [], list, null, e));
      } catch (err) {
        console.error(`[destruct-city] peel ${heapKey} of ${bd.key} failed:`, err);
        for (const o of startedObjs.splice(mark)) (o.removeFromParent(), o.traverse((m) => m.isMesh && !m.userData.sharedGeometry && m.geometry?.dispose()));
        bd.failed = true;
      }
      continue;
    }
    const hp = heaps.get(heapKey);
    if (!hp) continue;
    const e = hp.body;
    const freed = !!e?.r && !!before.falls?.some((x) => x.g === e.g && x.f === e.f && x.m === e.r && x.s === e.s);
    const secs = hp.fell.map((i) => shape.secs[i]).filter((sec) => freed || (s.down[sec.i] >= 0 && (before.down[sec.i] < 0 || s.down[sec.i] < before.down[sec.i])));
    if (!secs.length) continue;
    const box = [Math.min(...secs.map((q) => q.x1)), Math.min(...secs.map((q) => q.z1)), Math.max(...secs.map((q) => q.x2)), Math.max(...secs.map((q) => q.z2))];
    if (!near([(box[0] + box[2]) / 2, hp.y, (box[1] + box[3]) / 2], 900)) continue; // far away: the end state is enough
    const mark = startedObjs.length;
    try {
      const list = fallLayers(c, bd, secs, layers, band, source, e);
      if (!list.length) continue;
      const heapMesh = growingHeap(c, bd, hp, source);
      if (heapMesh) startedObjs.push(heapMesh);
      const r = rng(seedOf(bd.key, heapKey, s.down.join(','), 'fall'));
      // (a pancake's own entry: its twist, a tiltPancake's lean)
      const pe = e ?? s.falls.find((x) => (x.m === MODE.pancake || x.m === MODE.tiltPancake) && `${x.g}:${x.f}` === heapKey) ?? null;
      a.falls.push(!e || e.m === MODE.pancake ? startPancake(a, bd, hp, secs, list, heapMesh, box, r, pe) : startBody(a, bd, hp, secs, list, heapMesh, e));
    } catch (err) {
      // This heap's fall cannot play: its pieces go (the end state draws it), the others play on.
      console.error(`[destruct-city] fall ${heapKey} of ${bd.key} failed:`, err);
      for (const o of startedObjs.splice(mark)) (o.removeFromParent(), o.traverse((m) => m.isMesh && !m.userData.sharedGeometry && m.geometry?.dispose()));
      bd.failed = true;
    }
  }
  if (!a.falls.length || bd.failed) {
    // Nothing to see falling (or a part of it could not play): the end state, heaps included.
    bd.failed = false;
    for (const fl of a.falls) {
      for (const L of fl.layers) dropLayer(L);
      if (fl.heapMesh) (fl.heapMesh.removeFromParent(), fl.heapMesh.traverse((o) => o.isMesh && o.geometry.dispose()));
    }
    bd.cut = null;
    return;
  }
  bd.anim = a;
  anims.add(a);
}

/**
 * One group per layer of what falls (destruct-building.js layerKey: a pancake's floor bands, a body's
 * crushed floors one by one and its bands, a peel's sheet in bands): its facade and roof pieces and the
 * slabs it stands on; lowest first. { obj, key, kind ('p' pancake, 'c' crushed, 'b' body, 'f' façade), g,
 * f, y0, y1, area, secs, box }.
 */
function fallLayers(c, bd, secs, layers, band, source, e = null) {
  const { shape, state: s } = bd;
  const bands = e && e.m !== MODE.pancake ? new Map(bodyBands(shape, e, band).map((b) => [b.key, b])) : e?.r ? new Map(bodyBands(shape, { ...e, m: e.r }, band).map((b) => [b.key, b])) : null;
  const out = [];
  for (const [key, parts] of layers) {
    const kind = key[0];
    const desc = bands?.get(key);
    let g, f, fTop, mine;
    if (desc) (g = desc.g), (f = desc.f0), (fTop = desc.f1), (mine = desc.secs);
    else {
      const [gg, bnd] = key.slice(1).split(':').map(Number);
      g = gg;
      if (!shape.segs[g]) continue;
      fTop = Math.min(shape.segs[g].floors, (bnd + 1) * band);
      const lowest = Math.min(...secs.filter((q) => q.g === g).map((q) => Math.max(0, s.down[q.i])), fTop - 1);
      f = Math.max(bnd * band, lowest);
      mine = secs.filter((q) => q.g === g);
    }
    const seg = shape.segs[g];
    if (!seg || !Number.isFinite(f) || !Number.isFinite(fTop)) continue; // (a layer that fits no segment of this building)
    const obj = new THREE.Group();
    obj.matrixAutoUpdate = false;
    startedObjs.push(obj);
    for (const [k, part] of parts) {
      const geo = joinParts([part]);
      if (!geo) continue;
      const src = source?.get(k);
      const mesh = new THREE.Mesh(geo, k === 'inside' ? insideMat : src ? own(src.material) : insideMat);
      mesh.castShadow = src?.castShadow ?? true;
      mesh.receiveShadow = true;
      mesh.renderOrder = src?.renderOrder ?? 0;
      mesh.frustumCulled = false;
      obj.add(mesh);
    }
    if (kind !== 'f' && mine.length) {
      const slab = new Paint();
      for (let ff = f; ff < fTop; ff++) for (const q of mine) if (kind !== 'p' || s.down[q.i] <= ff) slab.box(new THREE.Vector3((q.x1 + q.x2) / 2, seg.y[ff] - SLAB_T / 2, (q.z1 + q.z2) / 2), q.x2 - q.x1 - 0.2, SLAB_T, q.z2 - q.z1 - 0.2, _q.identity(), COL.slab, true);
      const geo = joinParts([slab.done()]);
      if (geo) {
        const m = new THREE.Mesh(geo, insideMat);
        m.castShadow = true;
        m.frustumCulled = false;
        obj.add(m);
      }
    }
    if (!obj.children.length) continue;
    c.view.damage.group.add(obj);
    const area = mine.reduce((n, q) => n + (q.x2 - q.x1) * (q.z2 - q.z1), 0);
    const box = desc ? [desc.x1, desc.z1, desc.x2, desc.z2] : [Math.min(...mine.map((q) => q.x1)), Math.min(...mine.map((q) => q.z1)), Math.max(...mine.map((q) => q.x2)), Math.max(...mine.map((q) => q.z2))];
    out.push({ obj, key, kind, g, f, y0: seg.y[f], y1: seg.y[fTop], area: Math.max(area, kind === 'f' ? 20 : 0) * (fTop - f), secs: mine.length ? mine : secs, box, broken: false });
  }
  return out.sort((p, q) => p.y0 - q.y0 || p.g - q.g);
}

/** The heap of a fall, growing as the floors land (local y: scaled up from flat). */
function growingHeap(c, bd, hp, source) {
  const paint = new Paint();
  paint.chunkKey = chunkKeyOf(bd);
  if (paint.chunkKey) paint.chunks = new TexBatch();
  heap(bd, paint, hp, { local: true });
  if (!paint.count) return null;
  const hm = new THREE.Group();
  hm.add(new THREE.Mesh(joinParts([paint.done()]), insideMat));
  const wallMesh = paint.chunkKey && source?.get(paint.chunkKey);
  if (paint.chunks?.count && wallMesh) hm.add(new THREE.Mesh(joinParts([paint.chunks.done()]), own(wallMesh.material)));
  for (const m of hm.children) m.castShadow = m.receiveShadow = true;
  hm.position.y = hp.y;
  hm.scale.y = 0.02;
  c.view.damage.group.add(hm);
  return hm;
}

/** Panes popping out along a floor: a few bright splinters and a crack (the telegraph). */
function glassPops(a, at, dir, width, r, n = 6) {
  const glass = new THREE.Color('#c9d6dc');
  for (let k = 0; k < n; k++) {
    const c = (r() - 0.5) * width;
    const p = [at[0] + dir[1] * c + dir[0] * 0.3, at[1] + 1 + r() * 2, at[2] - dir[0] * c + dir[1] * 0.3];
    bits.add(p, [dir[0] * (2 + r() * 3) + (r() - 0.5) * 2, 0.5 + r() * 2, dir[1] * (2 + r() * 3) + (r() - 0.5) * 2], 0.12 + r() * 0.12, glass, a.bd.owner, r);
  }
}

// ---- pancake ----------------------------------------------------------------------------------------------

/**
 * A pancake (or a slump let go: from where it stood): it creaks and cracks along the failing floor, gives
 * a little, then comes down floor by floor: about g / 1.65^2 (a crushing column takes 1.5-1.8 times the
 * roof's free fall), slower the wider and heavier it is (its footprint: PANCAKE.heavy), losing speed at
 * every band it crushes on the heap (PANCAKE.stutter); turning a few degrees (e.y, tenths; old records: a
 * small seeded turn). A tiltPancake (e.m 8) first leans q / 10 degrees over its leading edge toward the
 * damage (e.a) as its base gives way, then comes straight down.
 */
const PANCAKE = { g: 9.81 / 1.65 ** 2, heavy: [1.15, 4000, 0.6], stutter: [400, 2400, 0.7], tiltTime: [1.1, 1.6] }; // heavy: g x (a - footprint / b), at least c; stutter: speed kept per crushed band, 1 at a m2 of footprint down to c at b
function startPancake(a, bd, hp, secs, layers, heapMesh, box, r, e = null) {
  const { shape } = bd;
  const [x1, z1, x2, z2] = box;
  // The open side (where the fallen sections face the outside): where the dust rolls out.
  let dx = 0, dz = 0;
  for (const q of secs) (dx += (q.ext.e ? 1 : 0) - (q.ext.w ? 1 : 0)), (dz += (q.ext.s ? 1 : 0) - (q.ext.n ? 1 : 0));
  if (!dx && !dz) (dx = r() - 0.5), (dz = r() - 0.5);
  const l = Math.hypot(dx, dz);
  const dir = [dx / l, dz / l];
  const P0 = e?.r ? fallMotion(shape, { ...e, m: e.r, r: 0 }).final : null;
  const tp = e?.m === MODE.tiltPancake && !P0;
  // A tiltPancake leans over the leading edge of what falls, toward the damage.
  const ta = tp ? (e.a * Math.PI) / 180 : 0;
  const td = tp ? [Math.cos(ta), Math.sin(ta)] : dir;
  const reach = tp ? (Math.abs(td[0]) * (x2 - x1) + Math.abs(td[1]) * (z2 - z1)) / 2 : 0;
  // A wide one (a slab) crumples as it leans: barely, coming down from the start, its floors breaking up
  // as they reach the heap (never a flat wall going over).
  const crumple = tp && Math.max(x2 - x1, z2 - z1) / Math.max(1, Math.min(x2 - x1, z2 - z1)) > PATTERNS.tipAspect;
  const area = secs.reduce((n, q) => n + (q.x2 - q.x1) * (q.z2 - q.z1), 0);
  const [h0, hA, hMin] = PANCAKE.heavy;
  const fall = {
    kind: 'pancake', hp, secs, dir, box, e, tp, crumple,
    // Straight down: about its middle, the barest lean (it reads as falling into itself), a turn; a
    // tiltPancake about its leading edge, a few degrees.
    pivot: new THREE.Vector3((x1 + x2) / 2 + td[0] * reach, hp.y, (z1 + z2) / 2 + td[1] * reach), axis: new THREE.Vector3(td[1], 0, -td[0]),
    tilt: (tp ? Math.min(e.q / 10, crumple ? 4 : 90) : 0.3 + r() * 0.9) * D2R, tiltT: tp ? PANCAKE.tiltTime[0] + r() * (PANCAKE.tiltTime[1] - PANCAKE.tiltTime[0]) : 1.3,
    g: PANCAKE.g * Math.min(1, Math.max(hMin, h0 - area / hA)) * (0.9 + 0.2 * r()), v: 0, fallen: 0, r,
    keep: 1 - (1 - PANCAKE.stutter[2]) * Math.min(1, Math.max(0, (area - PANCAKE.stutter[0]) / (PANCAKE.stutter[1] - PANCAKE.stutter[0]))),
    psi: ((e?.y ? e.y / 10 : (r() - 0.5) * 2) * D2R), tell: P0 ? 0.4 : 1.2 + 0.4 * r(),
    p0: P0 ? new THREE.Matrix4().fromArray(P0) : null,
    layers, heapMesh, landed: 0, total: layers.length, dustAt: 0, lastBreak: 0, events: 0, m: new THREE.Matrix4(),
  };
  stats.patterns = { ...(stats.patterns ?? {}), [tp ? 'tiltPancake' : 'pancake']: (stats.patterns?.[tp ? 'tiltPancake' : 'pancake'] ?? 0) + 1 };
  // Crack: dust bursts all along the failing floor, on every open side.
  const yc = layers[0].y0;
  let n = 0;
  for (const q of secs) {
    const seg = shape.segs[q.g];
    for (const [si, k] of q.bays) {
      if (n >= 18 || (q.bays.length > 6 && r() < 0.4)) continue;
      const sd = seg.sides[si];
      n++;
      puffs.dust(new THREE.Vector3(...sidePoint(sd, (sd.u[k] + sd.u[k + 1]) / 2, yc + 0.6, 0.6)), { color: DUST, count: 2, spread: 2.8, size: 3, rise: 0.4, life: 2.6, seed: seedOf(bd.key, q.i, k, 'crack') });
    }
  }
  sound('creak', fall.pivot.clone().setY(yc), 70);
  return fall;
}

function stepPancake(a, fl, t, dt) {
  let angle = 0, drop = 0, jx = 0, jz = 0, yaw = 0;
  const C = fl.tell;
  const once = (bit, when) => (fl.events & bit ? false : when && ((fl.events |= bit), true));
  if (once(1, t >= C * 0.45)) {
    sound('crack', fl.pivot, 70);
    glassPops(a, [fl.pivot.x + fl.dir[0] * (fl.box[2] - fl.box[0]) * 0.5, fl.layers[0].y0, fl.pivot.z + fl.dir[1] * (fl.box[3] - fl.box[1]) * 0.5], fl.dir, Math.max(fl.box[2] - fl.box[0], fl.box[3] - fl.box[1]), fl.r);
  }
  if (t < C) {
    jx = Math.sin(t * 61) * 0.06 * (t / C);
    jz = Math.cos(t * 47) * 0.06 * (t / C);
    drop = 0.3 * ease(0.6 * C, C, t); // it gives a little first
  } else {
    const tt = t - C;
    // (a tiltPancake leans over first, ever faster, and starts to come down when most of the way over)
    const k = Math.min(1, tt / fl.tiltT);
    angle = fl.tilt * (fl.tp ? k * k : k * k * (3 - 2 * k));
    if (!fl.tp || fl.crumple || tt > fl.tiltT * 0.7) {
      fl.v += fl.g * Math.min(dt, 0.05);
      fl.fallen += fl.v * Math.min(dt, 0.05);
    }
    drop = 0.3 + fl.fallen;
    yaw = fl.psi * ease(0, 2.2, tt);
  }
  fl.m.makeTranslation(fl.pivot.x + jx, fl.pivot.y - drop, fl.pivot.z + jz).multiply(_m4.makeRotationAxis(fl.axis, angle)).multiply(_m4c.makeRotationY(yaw)).multiply(_m4b.makeTranslation(-fl.pivot.x, -fl.pivot.y, -fl.pivot.z));
  if (fl.p0) fl.m.multiply(fl.p0);
  const heapTop = fl.hp.y + fl.hp.h * 0.55 * (fl.landed / fl.total);
  for (const layer of fl.layers) {
    if (layer.broken) continue;
    layer.obj.matrix.copy(fl.m);
    layer.obj.matrixWorldNeedsUpdate = true;
    // (a slump let go stands lower: its bottom is where its pose put it)
    const bottom = fl.p0 ? _hv.set((layer.box[0] + layer.box[2]) / 2, layer.y0, (layer.box[1] + layer.box[3]) / 2).applyMatrix4(fl.m).y : layer.y0 - drop;
    if (t >= C && bottom <= heapTop + 0.2) breakLayer(a, fl, layer, layer.y0 - bottom, t, heapTop);
  }
  // A hang sliding down the face it leaned on breaks up from the top as it goes: its highest band crumbles
  // into chunks that drop near straight down, every third of a second or so (the foot crushes on the heap).
  if (fl.e?.r === MODE.hang && t >= C + 0.3 && t >= (fl.nextCrumble ?? 0)) {
    const standing = fl.layers.filter((L) => !L.broken);
    if (standing.length > 1) crumble(a, fl, standing[standing.length - 1], t);
    fl.nextCrumble = t + 0.28 + fl.r() * 0.25;
  }
  crushStep(fl, t);
  if (fl.heapMesh) {
    const k = fl.landed / fl.total;
    fl.heapMesh.scale.y = Math.max(0.02, Math.min(1, k * (2 - k)));
  }
  // Dust rolling out at the foot while it comes down.
  if (t > C && fl.landed < fl.total) {
    fl.dustAt -= dt;
    if (fl.dustAt <= 0) {
      fl.dustAt = 0.14;
      const q = fl.secs[Math.floor(fl.r() * fl.secs.length)];
      const p = [q.x1 + fl.r() * (q.x2 - q.x1) + fl.dir[0] * 2, fl.hp.y + 0.5 + fl.r() * 2, q.z1 + fl.r() * (q.z2 - q.z1) + fl.dir[1] * 2];
      puffs.dust(new THREE.Vector3(...p), { color: DUST, count: 2, spread: 5, size: 4.5 + fl.r() * 3, rise: 1.1, life: 3.5 + fl.r() * 2, seed: Math.floor(fl.r() * 1e9) });
    }
  }
  return fl.landed < fl.total || t < fl.lastBreak + 1.2;
}

/**
 * One floor band of a pancake (or a body's crushed floor) meets the heap: it is crushed there (squashed
 * into the rubble over CRUSH_T, not gone in a frame), chunks and dust squirt out of the sides, the heap grows.
 */
const CRUSH_T = 0.5;
function breakLayer(a, fl, layer, drop, t, heapTop) {
  layer.broken = true;
  if (!fl.landed) sound('rumble', fl.pivot, 90);
  fl.landed++;
  fl.lastBreak = t;
  layer.crushT = t;
  layer.m0 = layer.obj.matrix.clone();
  (fl.crushing ??= []).push(layer);
  // Each band it crushes takes speed out of what comes down on it: it comes down floor by floor.
  if (fl.kind === 'pancake') fl.v *= fl.keep;
  const r = fl.r;
  const y = layer.y0 - drop;
  // A few big chunks, not a spray of small ones.
  const n = Math.min(14, 3 + Math.round(layer.area / 30));
  for (let k = 0; k < n; k++) {
    const q = layer.secs[Math.floor(r() * layer.secs.length)];
    const p = [q.x1 + r() * (q.x2 - q.x1), y + r() * (layer.y1 - layer.y0), q.z1 + r() * (q.z2 - q.z1)];
    const speed = 1 + r() * 3;
    const v = [fl.dir[0] * speed + (r() - 0.5) * 3, -1 - r() * 2 + r() * 2.5, fl.dir[1] * speed + (r() - 0.5) * 3];
    bits.add(p, v, 0.7 + r() * 0.8, a.cols5[Math.floor(r() * 5)], a.bd.owner, r);
  }
  // Squirts: the crushed floor blows dust out of the open faces, at the height it is crushed.
  const [x1, z1, x2, z2] = layer.box ?? fl.box;
  const ys = Math.max((fl.hp?.y ?? y) + 1, heapTop + 0.5);
  const sides = [[x1 - 1.5, (z1 + z2) / 2, z2 - z1], [x2 + 1.5, (z1 + z2) / 2, z2 - z1], [(x1 + x2) / 2, z1 - 1.5, x2 - x1], [(x1 + x2) / 2, z2 + 1.5, x2 - x1]];
  for (const [x, z, w] of sides) puffs.dust(new THREE.Vector3(x, ys, z), { color: DUST, count: 1 + (fl.landed % 2), spread: Math.min(12, w * 0.6), size: 4 + r() * 2.5, rise: 0.5, life: 3.2 + r(), seed: Math.floor(r() * 1e9) });
  const q = layer.secs[Math.floor(r() * layer.secs.length)];
  puffs.dust(new THREE.Vector3(q.x1 + r() * (q.x2 - q.x1) + fl.dir[0] * 2, (fl.hp?.y ?? y) + 1 + r() * 2, q.z1 + r() * (q.z2 - q.z1) + fl.dir[1] * 2), { color: DUST, count: 3, spread: 6, size: 5 + r() * 3, rise: 1.4, life: 4 + r() * 2, seed: Math.floor(r() * 1e9) });
}

/** A band of a sliding hang breaks up where it is (in the air): crushed in place, its chunks falling from there. */
function crumble(a, fl, L, t) {
  L.broken = true;
  fl.landed++;
  fl.lastBreak = t;
  L.crushT = t;
  L.m0 = L.obj.matrix.clone();
  (fl.crushing ??= []).push(L);
  const r = fl.r;
  const n = Math.min(10, 3 + Math.round(L.area / 40));
  for (let k = 0; k < n; k++) {
    const q = L.secs[Math.floor(r() * L.secs.length)];
    const p = _hv.set(q.x1 + r() * (q.x2 - q.x1), L.y0 + r() * (L.y1 - L.y0), q.z1 + r() * (q.z2 - q.z1)).applyMatrix4(L.obj.matrix);
    bits.add([p.x, p.y, p.z], [(r() - 0.5) * 2.5, -1.5 - r() * 2.5 - fl.v, (r() - 0.5) * 2.5], 0.8 + r() * 0.9, a.cols5[Math.floor(r() * 5)], a.bd.owner, r);
  }
  const q = L.secs[Math.floor(r() * L.secs.length)];
  const c = _hv.set((q.x1 + q.x2) / 2, (L.y0 + L.y1) / 2, (q.z1 + q.z2) / 2).applyMatrix4(L.obj.matrix);
  puffs.dust(c.clone(), { color: DUST, count: 2, spread: 5, size: 4 + r() * 3, rise: -0.3, life: 3.5, seed: Math.floor(r() * 1e9) });
  if (r() < 0.4) sound('crack', c.clone(), 80);
}

/** Bands being crushed on the heap: squashed down to a sliver about their bottom, then gone. */
function crushStep(fl, t) {
  if (!fl.crushing?.length) return;
  for (let i = fl.crushing.length - 1; i >= 0; i--) {
    const L = fl.crushing[i];
    const k = (t - L.crushT) / CRUSH_T;
    if (k >= 1) {
      dropLayer(L);
      fl.crushing.splice(i, 1);
      continue;
    }
    const sy = 1 - 0.9 * k * k, sw = 1 + 0.06 * k;
    const cx = (L.box[0] + L.box[2]) / 2, cz = (L.box[1] + L.box[3]) / 2;
    _m4.makeTranslation(cx, L.y0, cz).multiply(_m4b.makeScale(sw, sy, sw)).multiply(_m4c.makeTranslation(-cx, -L.y0, -cz));
    L.obj.matrix.multiplyMatrices(L.m0, _m4);
    L.obj.matrixWorldNeedsUpdate = true;
  }
}

/** A layer's meshes out of the scene and freed (once). */
function dropLayer(L) {
  if (L.gone) return;
  L.gone = true;
  L.obj.removeFromParent();
  L.obj.traverse((o) => o.isMesh && o.geometry.dispose());
}

// ---- a body: every pattern but the pancake ----------------------------------------------------------------

/**
 * A body (its s.falls entry; destruct-building.js fallMotion says how it moves, the same motion the
 * server lands its impacts by): telegraphed (shaking, cracks along the failing floor, popping glass,
 * creaks), then its crushed floors break up on the heap one by one as it comes down on them, and the
 * body moves: it tips over and lands (topple, crushTopple, a sheared top, one let go; its bands draw apart,
 * a tall one breaks into chunks between 10 and 25 degrees, the lowest crumbling at its foot), or comes to
 * rest (slump, lean, hang: the end state draws it there), or (a sheared top that tips and drops) crushes
 * itself on its heap. A peel: the façade's sheet in bands, falling out from its foot.
 */
function startBody(a, bd, hp, secs, layers, heapMesh, e) {
  const { shape } = bd;
  const mo = fallMotion(shape, e);
  const B = mo.body;
  const r = rng(seedOf(bd.key, e.g, e.f, e.s, e.m, 'body'));
  const ents = destruction.entities;
  const ground = (x, z) => (ents ? ents.ground(x, z) : shape.base);
  const peel = e.m === MODE.peel;
  const crush = layers.filter((L) => L.kind === 'c');
  const body = layers.filter((L) => L.kind !== 'c');
  const box = peel ? body[0]?.box ?? [B.lead[0], B.lead[2], B.lead[0], B.lead[2]] : [B.seg.x1, B.seg.z1, B.seg.x2, B.seg.z2];
  const fl = {
    kind: 'body', e, mo, B, hp, secs, r, dir: B.dir, perp: B.perp, layers, crush, body, heapMesh, box,
    landed: 0, total: layers.length, lastBreak: 0, ground, events: 0, dustAt: 0, firstLand: true, peel,
    // where its warning shows (the failing floor, along the leading edge) and what it turns about now
    pivot: new THREE.Vector3(B.lead[0], peel ? B.y0 : B.y0 ?? B.yb, B.lead[2]), hinge: new THREE.Vector3(...B.lead),
    t: { H: B.H, width: B.width, seed: e.s },
    pieces: Math.round(Math.min(peel ? 30 : 90, Math.max(peel ? 8 : 24, (B.width * B.H) / (peel ? 22 : 40))) * (0.8 + destruction.strength / 250)),
    tall: !peel && mo.flat && (shape.b.floors ?? 0) >= 20, breakAt: (10 + 15 * r()) * D2R, broke: false,
    secsDust: secs.length ? secs : B.rootSecs,
  };
  const bodyH = Math.max(1, B.H);
  body.forEach((L, i) => {
    const [x1, z1, x2, z2] = L.box;
    L.corners = new Float32Array([x1, L.y0, z1, x2, L.y0, z1, x2, L.y0, z2, x1, L.y0, z2, x1, L.y1, z1, x2, L.y1, z1, x2, L.y1, z2, x1, L.y1, z2]);
    L.i = i;
    L.jit = r();
    L.l0 = L.y0 - B.yb;
    L.l1 = L.y1 - B.yb;
    L.share = Math.max(0.06, (L.y1 - L.y0) / bodyH);
    L.m = new THREE.Matrix4();
  });
  fl.chunk = Math.max(1, Math.ceil(body.length / 4)); // a tall one breaks into about four chunks
  for (const L of crush) L.m = new THREE.Matrix4();
  sound(e.m === MODE.topple || e.m === MODE.lean || e.m === MODE.hang || e.r ? 'creak' : 'crack', fl.pivot, 80);
  if (!e.r) crackLine(a, fl, 1);
  stats.topples = (stats.topples ?? 0) + (mo.flat ? 1 : 0);
  stats.patterns = { ...(stats.patterns ?? {}), [MODE_NAMES[e.m]]: (stats.patterns?.[MODE_NAMES[e.m]] ?? 0) + 1 };
  return fl;
}

/** The failing floor cracks open on the side it goes to: dust bursts along it, chunks spalling off. k: how hard. */
function crackLine(a, fl, k) {
  const r = fl.r;
  const n = Math.min(9, Math.max(3, Math.round(fl.t.width / 4)));
  for (let j = 0; j < n; j++) {
    const c = ((j + 0.5) / n - 0.5) * fl.t.width;
    const p = new THREE.Vector3(fl.pivot.x + fl.perp[0] * c + fl.dir[0] * 0.7, fl.pivot.y + 0.4 + r() * 1.2, fl.pivot.z + fl.perp[1] * c + fl.dir[1] * 0.7);
    if (r() < 0.75) puffs.dust(p, { color: DUST, count: k > 1.5 ? 2 : 1, spread: 2 + k, size: 2.5 + k * 1.6, rise: 0.5, life: 2.4 + k * 0.6, seed: Math.floor(r() * 1e9) });
    if (r() < 0.6) bits.add([p.x, p.y + r(), p.z], [fl.dir[0] * (1 + r() * 2) + (r() - 0.5) * 2, 1 + r() * 2, fl.dir[1] * (1 + r() * 2) + (r() - 0.5) * 2], 0.25 + r() * 0.35, a.cols5[Math.floor(r() * 5)], a.bd.owner, r);
  }
}

function stepBody(a, fl, t, dt) {
  const { mo, B } = fl;
  const once = (bit, when) => (fl.events & bit ? false : when && ((fl.events |= bit), true));
  // The telegraph: it shakes, cracks open, panes pop, dust at the foot; then it goes.
  let jx = 0, jz = 0;
  if (t < mo.W) {
    const k = t / mo.W, amp = 0.012 + 0.05 * k;
    jx = Math.sin(t * 57) * amp;
    jz = Math.cos(t * 43) * amp;
  }
  if (!fl.e.r) {
    if (once(1, t >= mo.W * 0.35)) (crackLine(a, fl, 1.6), sound('crack', fl.pivot, 70), glassPops(a, [fl.pivot.x, fl.pivot.y, fl.pivot.z], fl.dir, fl.t.width, fl.r));
    if (once(2, t >= mo.W * 0.75)) {
      crackLine(a, fl, 2.4);
      sound(fl.peel ? 'crack' : 'creak', fl.pivot, 70);
      for (let j = 0; j < 4; j++) {
        const c = (fl.r() - 0.5) * fl.t.width;
        puffs.dust(new THREE.Vector3(fl.pivot.x + fl.perp[0] * c + fl.dir[0] * 2, fl.pivot.y + 0.5, fl.pivot.z + fl.perp[1] * c + fl.dir[1] * 2), { color: DUST, count: 2, spread: 4, size: 4, rise: 0.8, life: 3.5, seed: Math.floor(fl.r() * 1e9) });
      }
    }
  }
  if (once(4, t >= mo.W)) sound(fl.peel ? 'crack' : 'rumble', fl.pivot, 90);
  // The body's pose now (the shared motion), and its hinge.
  _m4.fromArray(mo.matrix(t));
  if (jx || jz) _m4.premultiply(_m4b.makeTranslation(jx, 0, jz));
  const H = mo.hingeAt(t);
  fl.hinge.set(H[0], H[1], H[2]);
  const th = mo.theta(t), dr = mo.drop(t);
  const omega = (mo.theta(t + 0.02) - th) / 0.02;
  // Its crushed floors: down with the crush, each breaking up on the heap as it gets there.
  const rub = PATTERNS.rubble * Math.max(1, fl.crush.length);
  const heapTop = (fl.hp?.y ?? B.y0) + rub * (fl.crush.length ? fl.crush.filter((L) => L.broken).length / fl.crush.length : 1);
  for (const L of fl.crush) {
    if (L.broken) continue;
    L.m.makeTranslation(jx, -dr, jz);
    L.obj.matrix.copy(L.m);
    L.obj.matrixWorldNeedsUpdate = true;
    if (t >= mo.tc0 && L.y0 - dr <= heapTop + 0.15) breakLayer(a, fl, L, dr, t, heapTop);
  }
  if (mo.tc0 <= t && t < mo.tc1 && fl.crush.length) {
    fl.dustAt -= dt;
    if (fl.dustAt <= 0) {
      fl.dustAt = 0.16;
      const q = fl.secsDust[Math.floor(fl.r() * fl.secsDust.length)];
      puffs.dust(new THREE.Vector3(q.x1 + fl.r() * (q.x2 - q.x1) + fl.dir[0] * 2, B.y0 + 0.6 + fl.r() * 1.5, q.z1 + fl.r() * (q.z2 - q.z1) + fl.dir[1] * 2), { color: DUST, count: 2, spread: 5, size: 4.5 + fl.r() * 3, rise: 1.1, life: 3.5 + fl.r() * 2, seed: Math.floor(fl.r() * 1e9) });
    }
  }
  // A tall one does not turn over like a tree: between 10 and 25 degrees it breaks into chunks, the
  // lowest crumbling at its foot, the others going on apart.
  if (fl.tall && !fl.broke && th >= fl.breakAt) {
    // (the chunks come apart; every one of them falls on to the ground and breaks up there)
    fl.broke = true;
    sound('crack', fl.hinge, 90);
    shedChunks(a, fl, omega, false);
  }
  // The body: tipping over (its bands drawing apart, landing one by one), resting, or crushing itself.
  const x = Math.min(1, th / (Math.PI / 2));
  const apart = mo.flat ? ease(0.22, 0.65, x) * (1 - ease(0.86, 1, x)) * (fl.broke ? 2.6 : 1) : 0;
  _up.set(0, 1, 0).transformDirection(_m4);
  const low = H[1] - B.base < 2.5 ? H[1] + 0.35 : -Infinity;
  const near = fl.peel ? 0.3 : 2;
  const drop2 = mo.pancake && t > mo.tc1 ? 0.5 * 4 * (t - mo.tc1) ** 2 : 0; // a sheared top crushing itself after its drop
  for (const L of fl.body) {
    if (L.broken) continue;
    const chunkIdx = fl.tall ? Math.floor(L.i / fl.chunk) : L.i;
    const lag = chunkIdx * apart * (0.5 + L.jit) * 1.3 * D2R;
    const off = chunkIdx * apart * (0.4 + 0.5 * L.jit);
    L.m.copy(_m4);
    if (lag) L.m.premultiply(_m4b.makeTranslation(-H[0], -H[1], -H[2])).premultiply(_m4c.makeRotationAxis(_hv.set(...mo.axis), -lag)).premultiply(_m4b.makeTranslation(H[0], H[1], H[2]));
    if (off) L.m.premultiply(_m4b.makeTranslation(_up.x * off, _up.y * off, _up.z * off));
    if (drop2) L.m.premultiply(_m4b.makeTranslation(0, -drop2, 0));
    L.obj.matrix.copy(L.m);
    L.obj.matrixWorldNeedsUpdate = true;
    if (mo.pancake) {
      if (t > mo.tc1 && L.y0 - mo.D - drop2 <= heapTop + 0.2) breakLayer(a, fl, L, mo.D + drop2, t, heapTop);
    } else if (mo.flat && t >= mo.tTilt && (landed(fl, L, low, near) || t > mo.T + 1.5)) breakBand(a, fl, L, t, omega);
  }
  // Chunks shearing off the turning body (at a few angles), dust crushed out at the hinge.
  crushStep(fl, t);
  if (mo.flat && !fl.peel) for (const [bit, deg] of [[8, 16], [16, 32], [32, 50], [64, 68]]) if (once(bit, th >= deg * D2R)) shedChunks(a, fl, omega, bit === 16);
  if (mo.flat && t > mo.tTilt && fl.body.some((L) => !L.broken)) {
    fl.dustAt -= dt;
    if (fl.dustAt <= 0) {
      fl.dustAt = 0.35;
      const c = (fl.r() - 0.5) * fl.t.width;
      puffs.dust(new THREE.Vector3(H[0] + fl.perp[0] * c, H[1] + 0.6, H[2] + fl.perp[1] * c), { color: DUST, count: 1, spread: 4, size: 4 + fl.r() * 2, rise: 0.9, life: 3, seed: Math.floor(fl.r() * 1e9) });
    }
  }
  // A lean or a hang comes to rest (a jolt; a hang crunches into what holds it), a slump settles.
  if (mo.posed && once(128, t >= mo.tStop)) {
    const top = _hv.set(B.lead[0], B.yb + B.H * (fl.e.m === MODE.hang ? 0.97 : 0.05), B.lead[2]).applyMatrix4(_m4).clone();
    sound(fl.e.m === MODE.hang ? 'crack' : 'creak', top, 90);
    if (fl.e.m === MODE.hang) sound('rumble', top, 110);
    for (let j = 0; j < (fl.e.m === MODE.hang ? 6 : 3); j++) puffs.dust(top.clone().add(_hv.set(fl.perp[0] * (fl.r() - 0.5) * fl.t.width, (fl.r() - 0.5) * 3, fl.perp[1] * (fl.r() - 0.5) * fl.t.width)), { color: DUST, count: 2, spread: 5, size: 5 + fl.r() * 3, rise: 0.6, life: 4, seed: Math.floor(fl.r() * 1e9) });
  }
  // A hang holds against what it hit a moment (creaking, dust and bits falling from where it touches)
  // before it slides down (the server lets it go: a pancake from where it leans, along the neighbour's face).
  if (fl.e.m === MODE.hang && t > mo.tStop) {
    const top = _hv.set(B.lead[0], B.yb + B.H * 0.97, B.lead[2]).applyMatrix4(_m4).clone();
    if (once(256, t >= mo.tStop + 0.5)) sound('creak', top, 90);
    fl.holdAt = (fl.holdAt ?? 0) - dt;
    if (fl.holdAt <= 0) {
      fl.holdAt = 0.2;
      const c = (fl.r() - 0.5) * fl.t.width;
      const p = top.clone().add(_hv.set(fl.perp[0] * c, -1 - fl.r() * 2, fl.perp[1] * c));
      puffs.dust(p, { color: DUST, count: 1, spread: 2, size: 2.5 + fl.r() * 2, rise: -0.6, life: 2.5, seed: Math.floor(fl.r() * 1e9) });
      for (let j = 0; j < 2; j++) bits.add([p.x, p.y, p.z], [(fl.r() - 0.5) * 2, -fl.r() * 2, (fl.r() - 0.5) * 2], 0.5 + fl.r() * 0.6, a.cols5[Math.floor(fl.r() * 5)], a.bd.owner, fl.r);
    }
  }
  if (fl.heapMesh) {
    const kc = fl.crush.length ? fl.crush.filter((L) => L.broken).length / fl.crush.length : 1;
    const k = mo.flat ? Math.max(0.5 * kc, ease(0, 1, (t - mo.tTilt) / (mo.T - mo.tTilt + 0.8))) : mo.pancake ? fl.landed / fl.total : kc;
    fl.heapMesh.scale.y = Math.max(0.02, Math.min(1, k * (2 - k)));
  }
  if (mo.flat) return fl.body.some((L) => !L.broken) || t < fl.lastBreak + 1.6;
  if (mo.pancake) return fl.landed < fl.total || t < fl.lastBreak + 1.2;
  return t < mo.T + 0.3 + (fl.e.m === MODE.hang ? FALLING.slide.hold[1] + 0.5 : 0) || fl.crush.some((L) => !L.broken);
}

/**
 * A band meets the ground, or (turning on rubble) lies there: corners past the hinge only, the foot turns
 * on it. What stands in the way does not stop it: it passes through (the server's impacts smash it) and
 * lands on the ground beyond, nothing of it vanishing in the air.
 */
function landed(fl, L, low, near) {
  for (let k = 0; k < 8; k++) {
    _p.fromArray(L.corners, k * 3).applyMatrix4(L.m);
    const hd = (_p.x - fl.hinge.x) * fl.dir[0] + (_p.z - fl.hinge.z) * fl.dir[1];
    if (hd < near) continue;
    if (_p.y < Math.max(fl.ground(_p.x, _p.z) + 0.3, low)) return true;
  }
  return false;
}

/** Chunks torn off the upper bands as the body turns, flying with it. */
function shedChunks(a, fl, omega, loud) {
  const r = fl.r;
  let n = 0;
  for (const L of fl.body) {
    if (L.broken || L.i === 0) continue;
    for (let k = 0; k < 2 && n < 12; k++, n++) {
      const q = L.corners;
      const u = r(), w = r();
      _p.set(q[12] + (q[18] - q[12]) * u, q[13] - r() * (q[13] - q[1]) * 0.4, q[14] + (q[20] - q[14]) * w).applyMatrix4(L.m);
      // Its velocity with the body (omega about the hinge), capped, plus a kick.
      _a.set(_p.x - fl.hinge.x, _p.y - fl.hinge.y, _p.z - fl.hinge.z);
      _b.crossVectors(_hv.set(...fl.mo.axis), _a).multiplyScalar(Math.min(1, 14 / Math.max(1e-3, omega * _a.length())) * omega);
      bits.add([_p.x, _p.y, _p.z], [_b.x + (r() - 0.5) * 3, _b.y + r() * 2, _b.z + (r() - 0.5) * 3], 0.7 + r() * 0.8, a.cols5[Math.floor(r() * 5)], a.bd.owner, r);
    }
    if (r() < 0.3) puffs.dust(_p.clone(), { color: DUST, count: 1, spread: 3, size: 4, rise: 0.2, life: 2.5, seed: Math.floor(r() * 1e9) });
  }
  if (loud) sound('crack', fl.hinge, 80);
}

/** A band lands: big chunks and slabs of the building's own walls where it lies (the field), chunks flying on, a wave of dust. */
function breakBand(a, fl, L, t, omega) {
  L.broken = true;
  fl.landed++;
  fl.lastBreak = t;
  const P = fl.hinge;
  // Where it lies now, along (from the hinge) and across the fall line.
  let h0 = Infinity, h1 = -Infinity, c0 = Infinity, c1 = -Infinity;
  for (let k = 0; k < 8; k++) {
    _p.fromArray(L.corners, k * 3).applyMatrix4(L.m);
    const dx = _p.x - P.x, dz = _p.z - P.z;
    const hd = dx * fl.dir[0] + dz * fl.dir[1], cc = dx * fl.perp[0] + dz * fl.perp[1];
    h0 = Math.min(h0, hd), h1 = Math.max(h1, hd), c0 = Math.min(c0, cc), c1 = Math.max(c1, cc);
  }
  dropLayer(L);
  const r = fl.r;
  h0 = Math.max(fl.peel ? 0.3 : 1.2, h0);
  h1 = Math.max(h0 + (fl.peel ? 1.5 : 3), h1);
  if (fl.peel) (c0 -= 0.6), (c1 += 0.6);
  const at = (hd, cc) => [P.x + fl.dir[0] * hd + fl.perp[0] * cc, P.z + fl.dir[1] * hd + fl.perp[1] * cc];
  const share = L.share;
  const speed = Math.min(12, omega * ((L.l0 + L.l1) / 2) * 0.12);
  const now = performance.now() / 1000;
  const n = Math.round(fl.pieces * share);
  const heading = Math.atan2(fl.dir[0], fl.dir[1]);
  for (let k = 0; k < n; k++) {
    const hd = h0 + r() * (h1 - h0) + r() * r() * (fl.peel ? 2.5 : 7);
    const cc = (c0 + r() * (c1 - c0)) * 1.12;
    const [x, z] = at(hd, cc);
    const gy = fl.ground(x, z);
    const kind = r(), tilt = r(), yaw = r(), col = r(), u = r(), hgt = r(), sp = r(), w2 = r();
    // Big pieces, not confetti: a façade breaks into wall panels; a body into floor-slab sections (2-6 m),
    // wall panels (their outer face in the wall's own material, the broken faces dark), wedges and blocks.
    const shape = fl.peel ? (kind < 0.6 ? 'block' : kind < 0.85 ? 'wedge' : 'lump') : kind < 0.3 ? 'slab' : kind < 0.6 ? 'block' : kind < 0.78 ? 'wedge' : 'lump';
    const big = r() < 0.8;
    const s = shape === 'slab'
      ? new THREE.Vector3(2.2 + sp * 3.8, 0.35 + tilt * 0.15, 1.8 + u * 2.4)
      : shape === 'lump'
        ? new THREE.Vector3(1 + sp * 1.5, 0.8 + tilt * 1.1, 0.9 + u * 1.4)
        : big ? new THREE.Vector3(2 + sp * 4, 1.4 + tilt * 2.2, 0.45 + w2 * 0.4 + (shape === 'wedge' ? 0.9 : 0)) : new THREE.Vector3(1.1 + sp * 1.2, 0.9 + tilt * 0.9, 0.4 + w2 * 0.35);
    const q = new THREE.Quaternion().setFromEuler(_e.set((tilt - 0.5) * (shape === 'slab' ? 0.35 : 1.1), heading + (yaw - 0.5) * 2.2, (col - 0.5) * (shape === 'slab' ? 0.3 : 1)));
    // A piece of wall (wide, tall, wall-thick; its outer face +z) mostly lies flat, that face up or down.
    if ((shape === 'block' || shape === 'wedge') && r() < 0.65) q.multiply(_q2.setFromAxisAngle(_X, r() < 0.75 ? -Math.PI / 2 : Math.PI / 2));
    const color = shape === 'slab' ? COL.slab.clone().lerp(a.cols5[1], 0.35 * col) : a.cols5[Math.floor(col * 5)].clone().lerp(COL.dark, 0.25 + 0.3 * hgt);
    field.add({
      shape, mat: shape === 'slab' ? null : a.faceMat,
      p: new THREE.Vector3(x - fl.dir[0] * speed * 0.2, gy + 0.5 + hgt * 2.2, z - fl.dir[1] * speed * 0.2),
      v: new THREE.Vector3(fl.dir[0] * speed * (0.3 + 0.7 * sp) + (yaw - 0.5) * 3, 0.5 + u * 2.5, fl.dir[1] * speed * (0.3 + 0.7 * sp) + (tilt - 0.5) * 3),
      w: new THREE.Vector3((u - 0.5) * (shape === 'slab' ? 1 : 4), (yaw - 0.5) * 2, (sp - 0.5) * (shape === 'slab' ? 1 : 4)),
      q, s, color, owner: a.bd.owner, collide: Math.max(s.x, s.y, s.z) > 1.4,
      // It lies a while, then sinks away: small ones first, the big ones last, all gone DEBRIS_LIFE after it landed.
      out: now + DEBRIS_LIFE * (0.3 + 0.42 * (big ? u ** 0.6 : u ** 1.6)), sink: DEBRIS_LIFE * (0.17 + 0.08 * sp),
    });
  }
  // A few chunks flying on, and the dust wave rolling out where it hit.
  const m = (fl.peel ? 2 : 4) + Math.round(share * (fl.peel ? 5 : 12));
  for (let k = 0; k < m; k++) {
    const [x, z] = at(h0 + r() * (h1 - h0), c0 + r() * (c1 - c0));
    const gy = fl.ground(x, z);
    bits.add([x, gy + 0.6 + r() * 2.5, z], [fl.dir[0] * speed * (0.6 + r()) + (r() - 0.5) * 4, 1.5 + r() * 3.5, fl.dir[1] * speed * (0.6 + r()) + (r() - 0.5) * 4], 0.7 + r() * 0.9, a.cols5[Math.floor(r() * 5)], a.bd.owner, r);
  }
  const nd = Math.min(4, Math.max(fl.peel ? 1 : 2, Math.round((h1 - h0) / 10)));
  for (let j = 0; j < nd; j++) {
    const [x, z] = at(h0 + ((j + 0.5) / nd) * (h1 - h0), (c0 + c1) / 2 + (r() - 0.5) * (c1 - c0) * 0.5);
    puffs.dust(new THREE.Vector3(x, fl.ground(x, z) + 2, z), { color: DUST, count: 1, spread: fl.peel ? 8 : 14, size: (fl.peel ? 8 : 13) + r() * 6, rise: 1.8, life: 6 + r() * 2.5, seed: Math.floor(r() * 1e9) });
  }
  if (fl.firstLand) {
    fl.firstLand = false;
    const [x, z] = at(h1, (c0 + c1) / 2);
    const p = new THREE.Vector3(x, fl.ground(x, z) + 2, z);
    sound('rumble', p, fl.peel ? 80 : 120);
    sound('crack', p, 90);
    puffs.dust(p, { color: DUST, count: fl.peel ? 3 : 5, spread: fl.peel ? 10 : 18, size: fl.peel ? 9 : 14, rise: 2.2, life: 7.5, seed: Math.floor(r() * 1e9) });
  }
}

// ---- the field what fell over leaves ----------------------------------------------------------------------

/**
 * Big chunks and slabs where a body or a façade landed: instanced meshes per shape and wall material
 * (a piece of wall shows its outer face in the building's own material, its broken faces dark; slabs
 * and lumps plain), each piece flying a moment, then lying still with a fixed collider (big ones: the
 * field can be climbed) until its time comes (staggered, all gone DEBRIS_LIFE after it landed), then
 * sinking into the ground, its collider gone. Local and cosmetic: late joiners and reloads see the heap.
 */
const FIELD_MAX = 800, GROUP_MAX = 500;
const SHAPE_KINDS = ['slab', 'block', 'wedge', 'lump'];
let shapeGeos = null;

/** Unit rubble shapes: { kind: { face (the outer wall face, uv over about 1.6 m tiles), rest (broken faces), all } }. */
function rubbleShapes() {
  if (shapeGeos) return shapeGeos;
  const build = (tris, faceOf, uvScale = 1.5) => {
    // tris: [[a, b, c] of [x, y, z]], wound outward; faceOf(n): whether a face with normal n is the wall's outer face.
    const out = { face: [], rest: [], all: [] };
    for (const [a, b, c] of tris) {
      _a.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      _b.set(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
      const n = new THREE.Vector3().crossVectors(_a, _b).normalize();
      const list = faceOf(n) ? out.face : out.rest;
      for (const p of [a, b, c]) for (const L of [list, out.all]) L.push({ p, n, uv: [(p[0] + 0.5) * uvScale, (p[1] + 0.5) * uvScale] });
    }
    const geo = (verts) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(verts.flatMap((v) => v.p)), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(verts.flatMap((v) => [v.n.x, v.n.y, v.n.z])), 3));
      g.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(verts.flatMap((v) => v.uv)), 2));
      g.computeBoundingSphere();
      return g;
    };
    return { face: out.face.length ? geo(out.face) : null, rest: geo(out.rest), all: geo(out.all) };
  };
  const quad = (a, b, c, d) => [[a, b, c], [a, c, d]];
  const h = 0.5;
  const box = [
    ...quad([-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]), ...quad([h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h]),
    ...quad([h, -h, h], [h, -h, -h], [h, h, -h], [h, h, h]), ...quad([-h, -h, -h], [-h, -h, h], [-h, h, h], [-h, h, -h]),
    ...quad([-h, h, h], [h, h, h], [h, h, -h], [-h, h, -h]), ...quad([-h, -h, -h], [h, -h, -h], [h, -h, h], [-h, -h, h]),
  ];
  // A wedge: a block broken off at a slant (its outer face the big front).
  const wedge = [
    ...quad([-h, -h, h], [h, -h, h], [h, h * 0.2, h], [-h, h, h]), ...quad([h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h * 0.2, -h]),
    ...quad([h, -h, h], [h, -h, -h], [h, h * 0.2, -h], [h, h * 0.2, h]), ...quad([-h, -h, -h], [-h, -h, h], [-h, h, h], [-h, h, -h]),
    ...quad([-h, h, h], [h, h * 0.2, h], [h, h * 0.2, -h], [-h, h, -h]), ...quad([-h, -h, -h], [h, -h, -h], [h, -h, h], [-h, -h, h]),
  ];
  // A lump: a battered polyhedron (fixed, so every client has the same).
  const r = rng(seedOf('rubble lump'));
  const ico = new THREE.IcosahedronGeometry(0.62, 0);
  const pos = ico.attributes.position;
  const jit = new Map();
  const lump = [];
  for (let i = 0; i < pos.count; i += 3) {
    const tri = [];
    for (let k = 0; k < 3; k++) {
      const key = `${pos.getX(i + k).toFixed(3)},${pos.getY(i + k).toFixed(3)},${pos.getZ(i + k).toFixed(3)}`;
      if (!jit.has(key)) jit.set(key, 0.72 + r() * 0.5);
      const s = jit.get(key);
      tri.push([pos.getX(i + k) * s, pos.getY(i + k) * s * 0.8, pos.getZ(i + k) * s]);
    }
    lump.push(tri);
  }
  ico.dispose();
  shapeGeos = {
    slab: build(box, () => false),
    block: build(box, (n) => n.z > 0.9),
    wedge: build(wedge, (n) => n.z > 0.9),
    lump: build(lump, (n) => n.z > 0.75, 1.2),
  };
  return shapeGeos;
}

/** The material the outer faces of rubble show: the building's wall (towers: their trim), as its heap chunks. */
function rubbleFaceMaterial(bd, source) {
  const k = chunkKeyOf(bd);
  const m = k && source?.get(k)?.material;
  return m ? own(m) : null;
}

const field = {
  groups: new Map(), // "shape|material id" -> { key, face (wall material) | null, rest (dark broken faces), items: [piece] }
  list: [],
  dirty: false,
  ensure() {
    if (!destruction.scene || !bits.ensure()) return false;
    rubbleShapes();
    return true;
  },
  group(shape, mat) {
    const key = `${shape}|${mat?.uuid ?? '-'}`;
    let G = this.groups.get(key);
    if (G) return G;
    const geos = rubbleShapes()[shape];
    const mk = (geo, material) => {
      const mesh = new THREE.InstancedMesh(geo, material, GROUP_MAX);
      mesh.name = 'building rubble field';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.raycast = () => {};
      mesh.userData.noCollide = true;
      mesh.userData.sharedGeometry = true;
      mesh.visible = false;
      destruction.scene.add(mesh);
      return mesh;
    };
    // With no wall material, the whole piece in the broken color.
    const rest = mk(mat && geos.face ? geos.rest : geos.all, bits.mesh.material);
    rest.setColorAt(0, new THREE.Color(1, 1, 1));
    const face = mat && geos.face ? mk(geos.face, mat) : null;
    if (face) face.instanceMatrix = rest.instanceMatrix; // one set of matrices, two draws
    G = { key, face, rest, items: [], dirty: false };
    this.groups.set(key, G);
    return G;
  },
  /** piece: { shape, mat, p, v, w (spin), q, s (size), color, owner, collide, out (s, performance time), sink (s) }. */
  add(piece) {
    if (!this.ensure()) return false;
    if (this.list.length >= FIELD_MAX) {
      // The one that would go first makes room.
      let at = -1;
      for (let i = 0; i < this.list.length; i++) if (!this.list[i].flying && (at < 0 || this.list[i].out < this.list[at].out)) at = i;
      if (at < 0) return false;
      this.remove(this.list[at]);
    }
    const G = this.group(piece.shape, piece.mat);
    if (G.items.length >= GROUP_MAX) return false;
    Object.assign(piece, { flying: true, bounces: 0, col: null, sinking: false, k: 1, G, slot: G.items.length, li: this.list.length });
    G.items.push(piece);
    this.list.push(piece);
    this.write(piece);
    G.rest.setColorAt(piece.slot, piece.color);
    stats.field = this.list.length;
    stats.fieldMax = Math.max(stats.fieldMax ?? 0, this.list.length);
    return true;
  },
  write(f) {
    _m4.compose(f.p, f.q, _s.copy(f.s).multiplyScalar(f.k));
    f.G.rest.setMatrixAt(f.slot, _m4);
    f.G.dirty = this.dirty = true;
  },
  remove(f) {
    dropCollider(f);
    const G = f.G;
    const last = G.items.pop();
    if (last !== f) {
      G.items[f.slot] = last;
      last.slot = f.slot;
      this.write(last);
      G.rest.setColorAt(last.slot, last.color);
    }
    G.dirty = this.dirty = true;
    const l2 = this.list.pop();
    if (l2 !== f) (this.list[f.li] = l2), (l2.li = f.li);
    stats.field = this.list.length;
  },
  update(dt) {
    if (!this.list.length && !this.dirty) return;
    const now = performance.now() / 1000;
    const ents = destruction.entities;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      if (f.flying) {
        f.v.y -= 9.81 * dt;
        f.p.addScaledVector(f.v, dt);
        if (f.w.lengthSq() > 1e-4) f.q.premultiply(_q.setFromAxisAngle(_a.copy(f.w).normalize(), f.w.length() * dt));
        const rest = (ents ? ents.ground(f.p.x, f.p.z) : 0) + halfHeight(f) * 0.85;
        if (f.p.y < rest) {
          f.p.y = rest;
          f.v.set(f.v.x * 0.45, -f.v.y * 0.2, f.v.z * 0.45);
          f.w.multiplyScalar(0.35);
          if (++f.bounces > 1 || f.v.length() < 1.2) {
            f.flying = false;
            if (f.collide) f.col = fieldCollider(f);
          }
        }
        this.write(f);
        continue;
      }
      if (now < f.out) continue;
      if (!f.sinking) {
        // It goes: its collider first, then it sinks into the ground, shrinking.
        f.sinking = true;
        f.y0 = f.p.y;
        f.hh = halfHeight(f);
        dropCollider(f);
      }
      const k = (now - f.out) / f.sink;
      if (k >= 1) {
        this.remove(f);
        continue;
      }
      f.p.y = f.y0 - k * (f.hh * 1.8 + 0.3);
      f.k = 1 - 0.6 * k * k;
      this.write(f);
    }
    if (!this.dirty) return;
    this.dirty = false;
    for (const G of this.groups.values()) {
      if (!G.dirty) continue;
      G.dirty = false;
      for (const m of [G.rest, G.face]) {
        if (!m) continue;
        m.count = G.items.length;
        m.visible = m.count > 0;
      }
      G.rest.instanceMatrix.needsUpdate = true;
      if (G.rest.instanceColor) G.rest.instanceColor.needsUpdate = true;
    }
    stats.fieldColliders = this.list.reduce((n, f) => n + (f.col ? 1 : 0), 0);
  },
  clear(owner) {
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i]?.owner === owner) this.remove(this.list[i]);
  },
};

const _q2 = new THREE.Quaternion(), _X = new THREE.Vector3(1, 0, 0), _m3 = new THREE.Matrix3();
/** Half the height a field piece takes up as it is turned now. */
function halfHeight(f) {
  const e = _m3.setFromMatrix4(_m4b.makeRotationFromQuaternion(f.q)).elements; // column-major: row 1 is e[1], e[4], e[7]
  return 0.5 * (Math.abs(e[1]) * f.s.x + Math.abs(e[4]) * f.s.y + Math.abs(e[7]) * f.s.z);
}

/** A fixed box collider for a field piece lying still (physics.js addFixed; rays see it as debris). */
function fieldCollider(f) {
  const ph = hooks.physics;
  if (!ph?.ready || !ph.addFixed || !ph.RAPIER) return null;
  try {
    const desc = ph.RAPIER.ColliderDesc.cuboid(f.s.x / 2, f.s.y / 2, f.s.z / 2).setTranslation(f.p.x, f.p.y, f.p.z).setRotation({ x: f.q.x, y: f.q.y, z: f.q.z, w: f.q.w });
    return { ph, c: ph.addFixed(desc, { id: null, kind: 'debris' }) };
  } catch {
    return null;
  }
}

function dropCollider(f) {
  if (!f?.col) return;
  try {
    if (f.col.ph === hooks.physics && f.col.ph.ready) f.col.ph.removeFixed(f.col.c);
  } catch {
    /* the physics world went */
  }
  f.col = null;
}

// ---- stepping and ending ----------------------------------------------------------------------------------

function stepCollapse(a, dt) {
  // Wall-clock time: a tab that was in the background catches up (or just ends) when it comes back.
  const t = (performance.now() - a.start) / 1000;
  let busy = false;
  for (const fl of a.falls) busy = (fl.kind === 'body' ? stepBody(a, fl, t, dt) : stepPancake(a, fl, t, dt)) || busy;
  if (!busy || t > 40) {
    finishCollapse(a);
    for (const fl of a.falls) {
      if (fl.kind === 'body' && fl.mo.flat) {
        // Dust settling over the field.
        const L = fl.peel ? fl.B.H * 0.5 : fl.B.H;
        for (const k of fl.peel ? [0.5] : [0.3, 0.65]) puffs.smoke(new THREE.Vector3(fl.hinge.x + fl.dir[0] * L * k, fl.ground(fl.hinge.x, fl.hinge.z) + 1.5, fl.hinge.z + fl.dir[1] * L * k), { seconds: 7, color: '#a49d91', size: fl.peel ? 5 : 7, rate: 2, seed: (fl.t.seed ^ (k * 1e6)) >>> 0 });
        continue;
      }
      const q = fl.secs[0] ?? fl.B?.rootSecs?.[0];
      if (q) puffs.smoke(new THREE.Vector3((q.x1 + q.x2) / 2, (fl.hp?.y ?? 0) + (fl.hp?.h ?? 1) * 0.6, (q.z1 + q.z2) / 2), { seconds: 6, color: '#a49d91', size: 6, rate: 2.5, seed: fl.hp?.secs[0] ?? 1 });
    }
  }
}

function finishCollapse(a) {
  anims.delete(a);
  for (const fl of a.falls) {
    for (const layer of fl.layers) dropLayer(layer);
    if (fl.heapMesh) (fl.heapMesh.removeFromParent(), fl.heapMesh.traverse((o) => o.isMesh && o.geometry.dispose()));
  }
  if (a.bd.anim === a) {
    const t0 = performance.now();
    a.bd.anim = null;
    a.bd.cut = null; // the end state, heaps (and posed bodies) included
    a.c.dirty.add(a.bd.group);
    flush(a.c);
    stats.collapseEndMs = performance.now() - t0;
    stats.endMax = Math.max(stats.endMax ?? 0, stats.collapseEndMs);
  }
}

function stopAnim(c, bd) {
  if (bd.anim) finishCollapse(bd.anim);
}

/**
 * Collapses that play at once, at most (max), and their falling pieces (layers: each a few meshes, drawn
 * twice with shadows); a fall that waits for its turn longer than wait seconds shows its end state.
 */
const ANIM = { max: 6, pieces: 90, wait: 0.6 };
const animPieces = () => {
  let n = 0;
  for (const a of anims) for (const fl of a.falls) n += fl.layers.length;
  return n;
};

/** A fall that does not play: the building drawn as it ends up (heaps included), in dust when it is seen. */
function endState(c, bd, dust) {
  bd.pendingFall = null;
  bd.pendingAt = null;
  bd.cut = null;
  c.dirty.add(bd.group);
  stats.skipped = (stats.skipped ?? 0) + 1;
  if (!dust || !near([(bd.b.x1 + bd.b.x2) / 2, bd.shape.base, (bd.b.z1 + bd.b.z2) / 2], 900)) return;
  const W = Math.max(bd.b.x2 - bd.b.x1, bd.b.z2 - bd.b.z1);
  const y = bd.shape.base + Math.min(12, (bd.shape.top - bd.shape.base) * 0.25);
  puffs.smoke(new THREE.Vector3((bd.b.x1 + bd.b.x2) / 2, y, (bd.b.z1 + bd.b.z2) / 2), { seconds: 8, color: '#a49d91', size: Math.min(14, 5 + W * 0.25), rate: 3, seed: seedOf(bd.key, 'dust') >>> 0 });
}

// ---- every frame ------------------------------------------------------------------------------------------

let toneCheck = 1;

// Warm-up: each material / vertex layout a hole or a collapse draws with (the damage material, the
// cheap chunks, wall-textured rubble, glass shards, dust), as degenerate stand-ins compiled in the
// background and kept (destruction.keep: three frees a pipeline with the last thing drawn with it, and
// the stand-ins had been freed right after their one frame, so a fresh building's first hole built them
// all again in its frame). Every city as it is built, every layout once; a city built anew again.
let warmedGlobal = false, upFor = 0, warmWait = 0, warmBusy = false, warmCheck = 0;
const warmQueue = [];
const warmedViews = new WeakSet();
const warmedLayouts = new Set(); // "material uuid|attributes" with a stand-in
const warmedMats = new Set(); // wall / trim materials with their rubble stand-ins

/** A triangle with the vertex layout of geometry src (every attribute, as the overlay draws it: floats). */
function triLike(src) {
  const geo = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(src.attributes)) geo.setAttribute(name, new THREE.BufferAttribute(new Float32Array(3 * a.itemSize), a.itemSize));
  geo.setIndex([0, 1, 2]);
  return geo;
}

function tri(names) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  if (names.includes('uv')) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2));
  if (names.includes('color')) geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(0.5), 3));
  geo.setIndex([0, 1, 2]);
  return geo;
}

function prewarm(ents) {
  const mesh = (geo, mat) => Object.assign(new THREE.Mesh(geo, mat), { castShadow: true, receiveShadow: true, frustumCulled: false, raycast: () => {} });
  const group = (list) => {
    const g = new THREE.Group();
    g.name = 'building damage warm-up';
    for (const o of list) g.add(o);
    return g;
  };
  if (!warmedGlobal) {
    warmedGlobal = true;
    // (Falling pieces and slabs cast shadows but take none: a shader of their own.)
    warmQueue.push(() => group([mesh(tri(['color']), insideMat), Object.assign(mesh(tri(['color']), insideMat), { receiveShadow: false }), mesh(tri(['uv']), capMaterial('glass'))]));
    warmQueue.push(() => {
      if (!bits.ensure()) return group([]);
      field.ensure(); // a topple's field: made now, not in the frame it lands in
      const m = new THREE.InstancedMesh(bits.mesh.geometry, bits.mesh.material, 1);
      m.setMatrixAt(0, _m4.makeScale(0, 0, 0));
      m.setColorAt(0, new THREE.Color(1, 1, 1));
      Object.assign(m, { castShadow: true, receiveShadow: true, frustumCulled: false, raycast: () => {} });
      m.userData.sharedGeometry = true;
      return group([m]);
    });
    // Dust: the color, at the opacity steps it fades through.
    for (const color of [DUST, '#a49d91']) {
      warmQueue.push(() => group(Array.from({ length: 6 }, (_, i) => {
        const sp = new THREE.Sprite(puffs._mat(color, false, i / 8));
        sp.scale.setScalar(0);
        sp.raycast = () => {};
        return sp;
      })));
    }
  }
  // Every material of each city's buildings with the vertex layout the overlay draws it with (a damaged
  // building's walls, roofs, glass, signs...: all of them; 64 layouts and 48 materials had left a
  // downtown's later ones out, 1.2 s on a tower's first hit); the wall and trim ones also with the
  // layout of rubble chunks and flying pieces (position, normal, uv), and instanced as fallen rubble.
  for (const view of ents.views.values()) {
    if (view.kind !== 'city' || !view.damage?.meshes?.size || warmedViews.has(view)) continue;
    warmedViews.add(view);
    const real = [], mats = [];
    for (const m of view.damage.meshes.values()) {
      for (const [k, ms] of m) {
        if (k === 'walk' || k === 'grass' || !ms?.geometry) continue;
        const mat = own(ms.material);
        const lay = `${mat.uuid}|${Object.keys(ms.geometry.attributes).join(',')}|${ms.userData.overlayShadow ?? ms.castShadow}`;
        if (!warmedLayouts.has(lay)) (warmedLayouts.add(lay), real.push([mat, ms]));
        if (/^[wtf]:/.test(k) && !warmedMats.has(mat)) (warmedMats.add(mat), mats.push(mat));
      }
    }
    for (let i = 0; i < real.length; i += 6) warmQueue.push(() => group(real.slice(i, i + 6).map(([mat, ms]) => Object.assign(mesh(triLike(ms.geometry), mat), { renderOrder: ms.renderOrder, castShadow: ms.userData.overlayShadow ?? ms.castShadow }))));
    for (let i = 0; i < mats.length; i += 8) warmQueue.push(() => group(mats.slice(i, i + 8).map((mat) => mesh(tri(['uv']), mat))));
    // ...as the falling chunks of a cut wall draw them (casting shadows, taking none).
    for (let i = 0; i < mats.length; i += 8) warmQueue.push(() => group(mats.slice(i, i + 8).map((mat) => Object.assign(mesh(tri(['uv']), mat), { receiveShadow: false }))));
    for (let i = 0; i < mats.length; i += 8) {
      warmQueue.push(() => group(mats.slice(i, i + 8).map((mat) => {
        const m = new THREE.InstancedMesh(rubbleShapes().block.face, mat, 1);
        m.setMatrixAt(0, _m4.makeScale(0, 0, 0));
        Object.assign(m, { castShadow: true, receiveShadow: true, frustumCulled: false, raycast: () => {} });
        m.userData.sharedGeometry = true;
        return m;
      })));
    }
  }
}

/**
 * The next warm-up group: kept and compiled in the background (destruction.keep: the shared compile
 * queue; its shadow casters are shown for a frame later, a few at a time), a quarter second between
 * groups. (Each had been drawn straight away: 0.1-1.3 s frames about a minute after load.)
 */
function stepWarm(dt) {
  if (warmBusy || (warmWait -= dt) > 0 || !warmQueue.length || !destruction.scene) return;
  const g = warmQueue.shift()();
  warmBusy = true;
  destruction.keep(g).finally(() => {
    warmBusy = false;
    warmWait = 0.25;
  });
}

function buildingsUpdate(dt) {
  const ents = destruction.entities;
  if (!ents) return;
  syncOwn();
  // The materials and vertex layouts damage brings in, compiled and kept ahead (warm-up above): a few
  // seconds after load, then every two seconds for a city that was built since.
  if (destruction.loaded && (upFor += dt) > 6.5 && (warmCheck -= dt) <= 0) {
    warmCheck = 2;
    prewarm(ents);
  }
  if (warmQueue.length) stepWarm(dt);
  // Wall tones worked out ahead (idle time), now and then while textures load.
  if ((toneCheck -= dt) <= 0) {
    toneCheck = 2;
    for (const view of ents.views.values()) if (view.kind === 'city' && view.damage?.meshes) safe('tones', () => sampleCityTones(view));
  }
  // A city built again (or new): its records drawn on the new view.
  for (const [id, view] of ents.views) {
    if (view.kind !== 'city' || !view.damage?.spans) continue;
    const c = cities.get(id);
    if (c?.view === view) continue;
    const recs = destruction.recordsOf(id).filter((r) => isBuilding(r.part));
    if (!recs.length && !c) continue;
    const nc = cityOf(id);
    if (!nc) continue;
    for (const r of recs) applyRecord(nc, r.part.slice(1), r.rec, null);
    flush(nc);
  }
  for (const [id, c] of cities) if (ents.views.get(id) !== c.view) dropCity(c);
  // Colliders: physics.js asks us for the shape of damaged buildings.
  const ph = hooks.physics;
  if (ph?.ready && ph.buildingShape !== physicsShape) {
    ph.buildingShape = physicsShape;
    for (const c of cities.values()) for (const key of c.buildings.keys()) ph.refreshBuilding?.(c.id, key);
  }
  // Falls that came in start now: one per frame, the nearest first, while fewer than ANIM.max collapses
  // play and their pieces stay under ANIM.pieces. One that waits longer than ANIM.wait for its turn (a
  // nuke flattening a district) shows its end state at once, in dust; so does one far away.
  const now = performance.now();
  const cam = destruction.camera?.position;
  let next = null, best = Infinity;
  for (const c of cities.values()) {
    for (const bd of c.buildings.values()) {
      if (!bd.pendingFall) continue;
      bd.pendingAt ??= now;
      const d = cam ? Math.hypot(cam.x - (bd.b.x1 + bd.b.x2) / 2, cam.z - (bd.b.z1 + bd.b.z2) / 2) : 0;
      if (d < best) (best = d), (next = [c, bd]);
    }
  }
  if (next && anims.size < ANIM.max && animPieces() < ANIM.pieces) {
    const [c, bd] = next;
    const before = bd.pendingFall;
    safe('collapse', () => startCollapse(c, bd, before));
    if (bd.pendingFall) endState(c, bd, false); // nothing to animate (far away)
    bd.pendingAt = null;
  }
  for (const c of cities.values()) for (const bd of c.buildings.values()) if (bd.pendingFall && now - bd.pendingAt > ANIM.wait * 1000) endState(c, bd, true);
  const tA = performance.now();
  for (const a of [...anims]) {
    try {
      stepCollapse(a, Math.min(dt, 0.1));
    } catch (err) {
      // A collapse that cannot go on ends: the end state shows (never stuck half way).
      console.error('[destruct-city] collapse step failed (the end state is shown):', err);
      finishCollapse(a);
    }
  }
  stats.stepMax = Math.max(stats.stepMax ?? 0, performance.now() - tA);
  const tB = performance.now();
  bits.update(Math.min(dt, 0.05));
  field.update(Math.min(dt, 0.05));
  resting.update(dt);
  stats.debrisMax = Math.max(stats.debrisMax ?? 0, performance.now() - tB);
  const tC = performance.now();
  for (const c of cities.values()) flush(c);
  stats.flushMax = Math.max(stats.flushMax ?? 0, performance.now() - tC);
  // Colliders of the buildings that changed, once a frame each.
  if (refreshing.size) {
    const t = performance.now();
    for (const k of refreshing) refreshCollider(k.slice(0, k.lastIndexOf('|')), k.slice(k.lastIndexOf('|') + 1));
    refreshing.clear();
    stats.colliderMs = performance.now() - t;
  }
}

const refreshing = new Set(); // 'city|building key' whose colliders are made again this frame
const refreshLater = (cityId, key) => refreshing.add(`${cityId}|${key}`);

function physicsShape(cityId, b) {
  const c = cities.get(cityId);
  const bd = c?.buildings.get(b.key);
  // Strips of rubble lie thin on the roadway (as drawn: strip()).
  const ents = destruction.entities;
  return bd ? colliderShapes(bd.shape, bd.state, { capAt: (x, z) => roadCap(c.view.layout, x, z), groundAt: ents ? (x, z) => ents.ground(x, z) : null }) : null;
}

function refreshCollider(cityId, key) {
  const ph = hooks.physics;
  if (ph?.ready && ph.buildingShape === physicsShape) ph.refreshBuilding?.(cityId, key);
}

/** For tests and the perf overlay: damaged buildings, overlay meshes, cut times, cheap chunks. */
export function cityDamageStats() {
  let buildings = 0;
  for (const c of cities.values()) buildings += c.buildings.size;
  return { buildings, anims: anims.size, ...stats };
}
destruction.cityDamage = { stats: cityDamageStats };

// Registered last: register() hands over the records already known at once.
destruction.register('city', {
  records(changes, meta) {
    const mine = [], other = [];
    for (const c of changes) (isBuilding(c.part) ? mine : other).push(c);
    if (mine.length) safe('building records', () => buildingRecords(mine, meta));
    if (other.length && street.streetRecords) safe('street records', () => street.streetRecords(other, meta));
  },
  event(ev) {
    if (ev.t === 'hit' && isBuilding(ev.part)) return;
    if (street.streetEvent) safe('street event', () => street.streetEvent(ev));
  },
  update(dt) {
    const t0 = performance.now();
    safe('buildings update', () => buildingsUpdate(dt));
    const ms = performance.now() - t0;
    stats.maxUpdateMs = Math.max(stats.maxUpdateMs, ms);
    stats.updN = (stats.updN ?? 0) + 1;
    stats.updSum = (stats.updSum ?? 0) + ms;
    if (ms > 30) stats.upd30 = (stats.upd30 ?? 0) + 1;
    if (ms > 60) stats.upd60 = (stats.upd60 ?? 0) + 1;
    stats.avgUpdateMs = stats.avgUpdateMs * 0.98 + ms * 0.02;
    if (street.streetUpdate) safe('street update', () => street.streetUpdate(dt));
  },
});
