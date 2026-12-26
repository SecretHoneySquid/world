// The ray-tracing proxy for probe lighting (gi.js), built off the main thread.
//
// The world the light rays hit is a height map: for each cell of the ground, the height of the solid
// beneath it (terrain, roads and sidewalks, water, and city buildings as solid blocks with their
// tiers), and what it is made of (a material id: albedo and night glow). City buildings are prisms on
// their footprints, so a height map holds them exactly (no overhangs, but none are needed for light
// that knows where the walls are). Damage changes it: a section that came down leaves its stump (the
// floor it fell from); holes do not change it (behind a hole is the building's inside, which the
// lighting treats as an interior: gi.js).
//
// Two maps follow the camera: a fine one (MAP_N cells of 0.5 m: 256 m across) and a coarse one (4 m
// cells: 2 km). Each has a max pyramid (each level holds the highest of the 2 x 2 cells below it), so
// a ray skips open space in big steps. A map is built when the camera moves on (message 'center'),
// and patched where a building's damage changed ('damage': only the rows it touches are sent back).
//
// Messages in:  { t: 'world', cities: [{ id, e, y0 }], terrains: [def], waters: [entity], damage }
//               { t: 'center', map, cx, cz, seq }   { t: 'damage', changes: { key: data | null } }
// Messages out: { t: 'materials', table }   { t: 'map', map, ox, oz, cs, hgt, ids, seq }
//               { t: 'patch', map, ox, oz, ranges: [[offset, Float32Array]], idRanges, boxes }
//               { t: 'error', message }

import { cityLayout, cityFootprint, CURB_H, SIDEWALK_W } from './city-layout.js';
import { buildingPlan } from './facade-plan.js';
import { BUILDING_STYLES, kitOf } from './city-styles.js';
import { makeHeightField } from './terrain-field.js';

export const MAP_N = 512;
export const MAP_LEVELS = 10; // 512 .. 1
export const MAP_CELL = [0.5, 4]; // m: fine, coarse
/** Floats of one map's levels: sum of (MAP_N >> L)^2. */
export const levelOffset = (L) => (4 * MAP_N * MAP_N - 4 * (MAP_N >> L) * (MAP_N >> L)) / 3;
export const MAP_FLOATS = levelOffset(MAP_LEVELS - 1) + 1; // (the last level is one cell)
export const MAT = { none: 0, road: 1, sidewalk: 2, grass: 3, terrain: 4, water: 5, first: 8 };
export const MAX_MAT = 8192;
const INSET = 0.35; // m inside the walls: the facade (and the glass behind its reveals) stays outside the solid
const BUCKET = 64; // m: the buildings' spatial index

let world = null; // { cities, fields, waters, buildings: [bd], grid: Map, materials }
const maps = [null, null]; // { cs, ox, oz, hgt, ids, ground, gids }
let damage = {}; // 'cityId#bkey' -> data
let shapes = null; // destruct-building.js, loaded when a building is first damaged

const lin = (hex) => {
  const v = parseInt(String(hex).replace('#', ''), 16);
  const c = (x) => {
    x /= 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return [c((v >> 16) & 255), c((v >> 8) & 255), c(v & 255)];
};

function post(msg, transfer = []) {
  self.postMessage(msg, transfer);
}

// ---- the world ------------------------------------------------------------------------------------

function setWorld(msg) {
  const fields = (msg.terrains ?? []).map((def) => {
    try {
      return makeHeightField(def, () => (msg.cities ?? []).map((c) => {
        const { W, D } = cityFootprint(c.e);
        return { cx: c.e.center[0], cz: c.e.center[1], hw: W / 2, hd: D / 2, margin: 70 };
      }));
    } catch {
      return null;
    }
  }).filter(Boolean);
  const table = new Float32Array(MAX_MAT * 8);
  const setMat = (id, top, topE, side, sideE) => table.set([...top, topE, ...side, sideE], id * 8);
  setMat(MAT.none, [0.15, 0.15, 0.15], 0, [0.15, 0.15, 0.15], 0);
  setMat(MAT.road, [0.09, 0.09, 0.095], 0, [0.2, 0.2, 0.2], 0);
  setMat(MAT.sidewalk, [0.24, 0.22, 0.2], 0, [0.24, 0.22, 0.2], 0);
  setMat(MAT.grass, [0.07, 0.11, 0.04], 0, [0.07, 0.11, 0.04], 0);
  setMat(MAT.terrain, [0.11, 0.11, 0.08], 0, [0.12, 0.11, 0.09], 0);
  setMat(MAT.water, [0.02, 0.03, 0.035], 0, [0.02, 0.03, 0.035], 0);
  const roof = lin('#5d5a56');
  const buildings = [];
  const cities = [];
  for (const c of msg.cities ?? []) {
    let L;
    try {
      L = cityLayout(c.e);
    } catch {
      continue;
    }
    cities.push({ id: c.id, e: c.e, y0: c.y0, L });
    for (const blk of L.blocks) {
      for (const b of blk.buildings) {
        if (b.hidden) continue;
        let plan;
        try {
          plan = buildingPlan(b, c.y0);
        } catch {
          continue;
        }
        const style = BUILDING_STYLES[b.style] ?? BUILDING_STYLES.brick_classic;
        const kit = kitOf(style);
        const curtain = kit.type !== 'masonry';
        // The walls' color: the wall tone with its share of glass (dark, but it mirrors the sky and
        // the street: about 0.09 of the light around it back); at night the lit windows glow (their
        // share of the wall times the share lit).
        const tone = lin(kit.tone ?? '#9a948c');
        const glass = curtain ? 0.7 : 0.28;
        const side = tone.map((v) => v * (1 - glass) + 0.09 * glass);
        const id = MAT.first + (buildings.length % (MAX_MAT - MAT.first));
        setMat(id, roof, 0, side, glass * (curtain ? 0.35 : 0.45));
        const bd = { key: `${c.id}#b${b.key}`, b, y0: c.y0, plan, id, x1: b.x1, z1: b.z1, x2: b.x2, z2: b.z2, boxes: null };
        bd.boxes = intactBoxes(bd);
        buildings.push(bd);
      }
    }
  }
  const grid = new Map();
  buildings.forEach((bd, i) => {
    for (let gx = Math.floor(bd.x1 / BUCKET); gx <= Math.floor(bd.x2 / BUCKET); gx++) {
      for (let gz = Math.floor(bd.z1 / BUCKET); gz <= Math.floor(bd.z2 / BUCKET); gz++) {
        const k = `${gx},${gz}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    }
  });
  world = { cities, fields, waters: msg.waters ?? [], buildings, grid, byKey: new Map(buildings.map((bd) => [bd.key, bd])) };
  damage = { ...(msg.damage ?? {}) };
  maps[0] = maps[1] = null; // built again for the new world (gi.js asks once it has the materials)
  post({ t: 'materials', table }, [table.buffer]);
  // Damaged buildings get their shapes (async: destruct-building.js loads on first use).
  const hurt = Object.keys(damage).filter((k) => damage[k] && world.byKey.has(k));
  if (hurt.length) return applyDamage(Object.fromEntries(hurt.map((k) => [k, damage[k]])));
}

/** Boxes of an undamaged building: one per tier, inset from the walls. */
function intactBoxes(bd) {
  return bd.plan.segs.map((s) => [s.x1 + INSET, s.z1 + INSET, s.x2 - INSET, s.z2 - INSET, s.y[s.floors]]);
}

/** Boxes of a damaged building: per section, as high as it still stands; outer walls inset. */
function damagedBoxes(bd, data) {
  const shape = shapes.buildingShape(bd.b, bd.y0);
  const state = shapes.readState(shape, data);
  const out = [];
  for (const sec of shape.secs) {
    const seg = shape.segs[sec.g];
    const down = state.down[sec.i];
    const top = down >= 0 ? seg.y[down] : seg.y[seg.floors];
    if (top <= seg.y[0] + 0.05) continue;
    const e = sec.ext ?? {};
    out.push([sec.x1 + (e.w ? INSET : 0), sec.z1 + (e.n ? INSET : 0), sec.x2 - (e.e ? INSET : 0), sec.z2 - (e.s ? INSET : 0), top]);
  }
  return out;
}

async function applyDamage(changes) {
  const touched = [];
  for (const [key, data] of Object.entries(changes)) {
    if (data) damage[key] = data;
    else delete damage[key];
    const bd = world?.byKey.get(key);
    if (!bd) continue;
    let boxes = intactBoxes(bd);
    if (data) {
      try {
        shapes ??= await import('./destruct-building.js');
        boxes = damagedBoxes(bd, data);
      } catch (err) {
        post({ t: 'error', message: `damage shape ${key}: ${err?.message ?? err}` });
      }
    }
    const before = bd.boxes;
    bd.boxes = boxes;
    if (JSON.stringify(before) !== JSON.stringify(boxes)) touched.push(bd);
  }
  if (!touched.length) return;
  for (let m = 0; m < 2; m++) {
    const map = maps[m];
    if (!map) continue;
    // The building's footprint (with a cell of margin) on this map, rebuilt from the ground up.
    let i0 = MAP_N, j0 = MAP_N, i1 = 0, j1 = 0;
    for (const bd of touched) {
      i0 = Math.min(i0, Math.floor((bd.x1 - map.ox) / map.cs) - 1);
      j0 = Math.min(j0, Math.floor((bd.z1 - map.oz) / map.cs) - 1);
      i1 = Math.max(i1, Math.ceil((bd.x2 - map.ox) / map.cs) + 1);
      j1 = Math.max(j1, Math.ceil((bd.z2 - map.oz) / map.cs) + 1);
    }
    i0 = Math.max(0, i0);
    j0 = Math.max(0, j0);
    i1 = Math.min(MAP_N, i1);
    j1 = Math.min(MAP_N, j1);
    if (i0 >= i1 || j0 >= j1) continue;
    for (let j = j0; j < j1; j++) {
      const r = j * MAP_N;
      map.hgt.set(map.ground.subarray(r + i0, r + i1), r + i0);
      map.ids.set(map.gids.subarray(r + i0, r + i1), r + i0);
    }
    rasterBuildings(map, i0, j0, i1, j1);
    mips(map, i0, j0, i1, j1);
    // Whole rows of each level (contiguous in the buffers).
    const ranges = [];
    for (let L = 0; L < MAP_LEVELS; L++) {
      const n = MAP_N >> L;
      const a = j0 >> L, b = Math.min(n, ((j1 - 1) >> L) + 1);
      const off = levelOffset(L) + a * n;
      ranges.push([off, map.hgt.slice(off, off + (b - a) * n)]);
    }
    const idRanges = [[j0 * MAP_N, map.ids.slice(j0 * MAP_N, j1 * MAP_N)]];
    const boxes = touched.map((bd) => [bd.x1, bd.z1, bd.x2, bd.z2, Math.max(...bd.plan.segs.map((s) => s.y[s.floors]))]);
    post({ t: 'patch', map: m, ox: map.ox, oz: map.oz, ranges, idRanges, boxes, seq: map.seq }, [...ranges.map((r) => r[1].buffer), ...idRanges.map((r) => r[1].buffer)]);
  }
}

// ---- maps -------------------------------------------------------------------------------------------

function terrainAt(x, z) {
  let h = -Infinity;
  for (const f of world.fields) if (f.contains(x, z)) h = Math.max(h, f.heightAt(x, z));
  return h === -Infinity ? 0 : h;
}

/** The ground (no buildings) of a whole map: terrain, water, the cities' roads, sidewalks and parks. */
function groundFill(map) {
  const { cs, ox, oz } = map;
  const g = map.ground, ids = map.gids;
  if (world.fields.length) {
    // The terrain on a lattice about 8 m apart, filled in between (its noise is slow to evaluate).
    const S = Math.max(1, Math.round(8 / cs));
    const n = Math.ceil(MAP_N / S) + 1;
    const lat = new Float32Array(n * n);
    for (let b = 0; b < n; b++) for (let a = 0; a < n; a++) lat[b * n + a] = terrainAt(ox + (a * S + 0.5) * cs, oz + (b * S + 0.5) * cs);
    for (let j = 0; j < MAP_N; j++) {
      const b = Math.floor(j / S), fb = (j - b * S) / S;
      for (let i = 0; i < MAP_N; i++) {
        const a = Math.floor(i / S), fa = (i - a * S) / S;
        const k = b * n + a;
        const h0 = lat[k] + (lat[k + 1] - lat[k]) * fa, h1 = lat[k + n] + (lat[k + n + 1] - lat[k + n]) * fa;
        g[j * MAP_N + i] = h0 + (h1 - h0) * fb;
      }
    }
    ids.fill(MAT.terrain);
  } else {
    g.fill(0);
    ids.fill(world.cities.length ? MAT.terrain : MAT.none);
  }
  const rect = (x1, z1, x2, z2, fn) => {
    const i0 = Math.max(0, Math.ceil((x1 - ox) / cs - 0.5)), i1 = Math.min(MAP_N - 1, Math.floor((x2 - ox) / cs - 0.5));
    const j0 = Math.max(0, Math.ceil((z1 - oz) / cs - 0.5)), j1 = Math.min(MAP_N - 1, Math.floor((z2 - oz) / cs - 0.5));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) fn(j * MAP_N + i);
  };
  for (const w of world.waters) {
    const sx = w.size_x ?? w.size?.[0] ?? 0, sz = w.size_z ?? w.size?.[1] ?? 0;
    rect(w.center[0] - sx / 2, w.center[1] - sz / 2, w.center[0] + sx / 2, w.center[1] + sz / 2, (k) => {
      if (w.level > g[k]) (g[k] = w.level), (ids[k] = MAT.water);
    });
  }
  for (const c of world.cities) {
    const { L, y0 } = c;
    rect(L.x0, L.z0, L.x0 + L.W, L.z0 + L.D, (k) => ((g[k] = y0 + 0.02), (ids[k] = MAT.road)));
    for (const blk of L.blocks) {
      rect(blk.x1, blk.z1, blk.x2, blk.z2, (k) => ((g[k] = y0 + CURB_H), (ids[k] = MAT.sidewalk)));
      if (blk.park) rect(blk.x1 + SIDEWALK_W, blk.z1 + SIDEWALK_W, blk.x2 - SIDEWALK_W, blk.z2 - SIDEWALK_W, (k) => ((g[k] = y0 + CURB_H + 0.02), (ids[k] = MAT.grass)));
    }
  }
}

/** The buildings over the cells [i0, i1) x [j0, j1) (the ground is there already). */
function rasterBuildings(map, i0, j0, i1, j1) {
  const { cs, ox, oz, hgt, ids } = map;
  const x1 = ox + i0 * cs, x2 = ox + i1 * cs, z1 = oz + j0 * cs, z2 = oz + j1 * cs;
  const seen = new Set();
  for (let gx = Math.floor(x1 / BUCKET); gx <= Math.floor(x2 / BUCKET); gx++) {
    for (let gz = Math.floor(z1 / BUCKET); gz <= Math.floor(z2 / BUCKET); gz++) {
      for (const bi of world.grid.get(`${gx},${gz}`) ?? []) {
        if (seen.has(bi)) continue;
        seen.add(bi);
        const bd = world.buildings[bi];
        for (const [bx1, bz1, bx2, bz2, top] of bd.boxes) {
          const a0 = Math.max(i0, Math.ceil((bx1 - ox) / cs - 0.5)), a1 = Math.min(i1 - 1, Math.floor((bx2 - ox) / cs - 0.5));
          const b0 = Math.max(j0, Math.ceil((bz1 - oz) / cs - 0.5)), b1 = Math.min(j1 - 1, Math.floor((bz2 - oz) / cs - 0.5));
          for (let j = b0; j <= b1; j++) {
            for (let i = a0; i <= a1; i++) {
              const k = j * MAP_N + i;
              if (top > hgt[k]) (hgt[k] = top), (ids[k] = bd.id);
            }
          }
        }
      }
    }
  }
}

/** The max pyramid over the cells [i0, i1) x [j0, j1) of level 0. */
function mips(map, i0, j0, i1, j1) {
  const h = map.hgt;
  for (let L = 1; L < MAP_LEVELS; L++) {
    const n = MAP_N >> L, src = levelOffset(L - 1), dst = levelOffset(L), m = n * 2;
    i0 >>= 1;
    j0 >>= 1;
    i1 = Math.min(n, ((i1 - 1) >> 1) + 1);
    j1 = Math.min(n, ((j1 - 1) >> 1) + 1);
    for (let j = j0; j < j1; j++) {
      for (let i = i0; i < i1; i++) {
        const k = src + 2 * j * m + 2 * i;
        h[dst + j * n + i] = Math.max(h[k], h[k + 1], h[k + m], h[k + m + 1]);
      }
    }
  }
}

function buildMap(m, cx, cz, seq) {
  const cs = MAP_CELL[m];
  const half = (MAP_N * cs) / 2;
  const map = { cs, ox: Math.round(cx - half), oz: Math.round(cz - half), seq, hgt: new Float32Array(MAP_FLOATS), ids: new Uint32Array(MAP_N * MAP_N), ground: new Float32Array(MAP_N * MAP_N), gids: new Uint32Array(MAP_N * MAP_N) };
  groundFill(map);
  map.hgt.set(map.ground);
  map.ids.set(map.gids);
  rasterBuildings(map, 0, 0, MAP_N, MAP_N);
  mips(map, 0, 0, MAP_N, MAP_N);
  maps[m] = map;
  const hgt = map.hgt.slice(), ids = map.ids.slice();
  post({ t: 'map', map: m, ox: map.ox, oz: map.oz, cs, hgt, ids, seq }, [hgt.buffer, ids.buffer]);
}

// (gi.js imports the constants above; only the worker listens)
let queue = Promise.resolve();
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) self.onmessage = (ev) => {
  const msg = ev.data;
  queue = queue
    .then(async () => {
      if (msg.t === 'world') await setWorld(msg);
      else if (!world) return;
      else if (msg.t === 'center') buildMap(msg.map, msg.cx, msg.cz, msg.seq);
      else if (msg.t === 'damage') await applyDamage(msg.changes);
    })
    .catch((err) => post({ t: 'error', message: String(err?.stack ?? err) }));
};
