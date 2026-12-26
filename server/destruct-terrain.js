// The ground and nature under destruction, server half (docs/destruction.md). server/destruction.js
// loads this file when it is there.
//
//   '@craters'  a blast near natural ground dents it. The world's crater list ([[x, z, R, D], ...],
//               merged where they overlap, capped) is the data of the record "@craters". No crater
//               over a city (its roads, pavements and parks get pits instead: '@pits'), inside or
//               on a placed building, or from a blast well above the ground.
//   '@marks'    where the ground does not dent, a blast near it leaves a mark instead (scorched,
//               cracked, broken in the middle, rubble around; destruct-ground.js markFor): city
//               roads, sidewalks, plazas and parks, the floor of a placed building or stage, the
//               ground of a world without terrain (or the terrain's outer edge). Not on a city
//               building (destruct-city.js) or water. Record "@marks", data { v: 1, m: [[x, y, z,
//               R, kind, owner?], ...] }. Repairing a terrain, a city or a marked object clears them.
//               A building landing (src 'fall') leaves the capital kinds ('A', 'P', ...): crushed and
//               patched, nothing burnt.
//   '@pits'     craters in city ground: a blast on a road, sidewalk, plaza or park breaks through the
//               surface and digs a pit (destruct-ground.js pitFor; the browser draws it, destruct-pits.js).
//               Record "@pits", data { v: 1, p: [[x, y, z, R, D, kind], ...] }, merged where they overlap,
//               capped. Not from a building landing (those fill again, browser only). Repairing a city
//               fills them in.
//   'scatter'   copies of a scatter, "<scatter id>#i<n>" (n: index in placeScatter's list, which the
//               browser draws the same): trees fall away from a blast (or snap where a shot or a
//               strong blast breaks them), bushes are flattened or torn away, rocks crack and then
//               crumble. Grass and flowers have no records: whatever stands inside a crater is gone,
//               which the browser works out from the craters. Trees within a crater's reach fall.
//
// Record data: '@craters' { v: 1, c: [[x, z, R, D], ...] }; a copy { p: [x, z] where it stood (the
// record is void if the index names another copy now), k?: 'fall' | 'snap' | 'flat' | 'gone' |
// 'crack' | 'crumble', a: azimuth it falls toward (radians, atan2(dz, dx)), h?: snap height (share of
// the tree) }. Broken copies have broken: true ('crack' is a damaged rock, not broken).

import { Worker } from 'node:worker_threads';
import { registerKind, sizeOf, toLocal } from './destruction.js';
import { worldContext } from './zones.js';
import { getProfile } from './profiles.js';
import { zoneAt } from '../public/js/zones.js';
import { placeScatter, scatterClass, scatterHeight, craterFor, addCrater, cratersOf, craterDelta, near, CRATER, markFor, addMark, marksOf, MARK_KINDS, markKind, pitFor, addPit, pitsOf, PIT_KINDS } from '../public/js/destruct-ground.js';
import { hpFor, damageFor, falloff } from '../public/js/destruct-data.js';

export const CRATER_KEY = '@craters';

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ---- where the copies of a scatter stand ---------------------------------------------------------------

const placed = new WeakMap(); // scatter entity -> { sig, list }

/** The entities the ground depends on (terrain, cities, water), in world order. */
function groundSig(world) {
  const sig = [];
  for (const e of world.entities.values()) if (e.kind === 'terrain' || e.kind === 'city' || e.kind === 'water') sig.push(e);
  return sig;
}

const sameSig = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The copies of a scatter, as every browser places them (on the ground without craters). Cached. */
export function instancesOf(world, e) {
  const sig = groundSig(world);
  const hit = placed.get(e);
  if (hit && sameSig(hit.sig, sig)) return hit.list;
  const list = placeScatter(e, worldContext(world));
  placed.set(e, { sig, list });
  return list;
}

// Placing a big forest takes tens of milliseconds: the cache is filled ahead of the first blast, in a
// worker thread, for every open world (every few seconds, only what changed).
const WARM_EVERY = 4000;
let worker = null, jobSeq = 0;
const jobs = new Map(); // job id -> { world, sig, scatters }
const warming = new WeakSet(); // worlds with a job out

function placeWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./destruct-terrain-worker.js', import.meta.url));
  worker.unref();
  worker.on('message', ({ id, lists, error }) => {
    const job = jobs.get(id);
    jobs.delete(id);
    if (!job) return;
    warming.delete(job.world);
    if (error || !sameSig(groundSig(job.world), job.sig)) return;
    job.scatters.forEach((e, k) => {
      const a = lists[k], list = [];
      for (let i = 0; i < a.length; i += 4) list.push({ x: a[i], y: a[i + 1], z: a[i + 2], s: a[i + 3] });
      const hit = placed.get(e);
      if (!hit || !sameSig(hit.sig, job.sig)) placed.set(e, { sig: job.sig, list });
    });
  });
  worker.on('error', (err) => {
    console.warn('[destruct-terrain] placement worker failed:', err?.message ?? err);
    worker = null;
    jobs.clear();
  });
  return worker;
}

async function warm() {
  const { sessionStats, openSession } = await import('./session.js');
  for (const { id } of sessionStats()) {
    const world = openSession(id)?.world;
    if (!world || warming.has(world) || world.damage?.on === false) continue;
    const sig = groundSig(world);
    const todo = [];
    for (const e of world.entities.values()) {
      if (e.kind !== 'scatter' || e.template || !['tree', 'bush', 'rock'].includes(scatterClass(e))) continue;
      const hit = placed.get(e);
      if (!hit || !sameSig(hit.sig, sig)) todo.push(e);
    }
    if (!todo.length) continue;
    const job = ++jobSeq;
    jobs.set(job, { world, sig, scatters: todo });
    warming.add(world);
    placeWorker().postMessage({ id: job, ground: sig, scatters: todo });
  }
}
setInterval(() => warm().catch(() => {}), WARM_EVERY).unref();

// ---- craters -----------------------------------------------------------------------------------------------

const CITY_ZONES = new Set(['road', 'parking', 'intersection', 'crosswalk', 'sidewalk', 'park', 'plaza', 'building', 'rooftop']);
const PREFAB_BOX = { house: [6, 7, 5], tower: [4, 12, 4], tent: [3, 2.5, 3] }; // w, h, d at scale 1
const moving = (e) => e.interact?.type === 'pickup' || e.interact?.type === 'vehicle' || e.interact?.type === 'mount' || (e.behavior && e.behavior.type !== 'none');

/** A placed object's box in its own frame (unscaled meters): { hw, hd, h }, or null when it is too small to stand on. */
function footprint(e) {
  let w, h, d;
  if (e.parts?.length) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y1 = -Infinity;
    for (const p of e.parts) {
      const [sx, sy, sz] = (p.size ?? [1, 1, 1]).map((n) => Math.abs(n ?? 1) / 2);
      const [px, py, pz] = p.position ?? [0, 0, 0];
      x0 = Math.min(x0, px - sx); x1 = Math.max(x1, px + sx);
      z0 = Math.min(z0, pz - sz); z1 = Math.max(z1, pz + sz);
      y1 = Math.max(y1, py + sy);
    }
    w = 2 * Math.max(Math.abs(x0), Math.abs(x1));
    d = 2 * Math.max(Math.abs(z0), Math.abs(z1));
    h = y1;
  } else if (e.asset) {
    const sz = getProfile(e.asset)?.size;
    if (!(sz?.h > 0)) return null;
    const k = (e.height ?? sz.h) / sz.h;
    [w, h, d] = [(sz.w ?? 0) * k, sz.h * k, (sz.d ?? 0) * k];
  } else if (PREFAB_BOX[e.prefab]) [w, h, d] = PREFAB_BOX[e.prefab];
  else return null;
  const s = e.scale ?? 1;
  if (!(w * d * s * s >= 6) || !(h * s >= 1.5)) return null;
  return { hw: w / 2, hd: d / 2, h };
}

/** The placed building or other big structure p is in or on (its floor, not the ground), or null. */
function structureAt(world, p) {
  for (const e of world.entities.values()) {
    if (e.kind !== 'object' || e.template || e.state?.gone || moving(e) || !Array.isArray(e.position)) continue;
    const far = Math.hypot(e.position[0] - p[0], e.position[2] - p[2]);
    if (far > 4 * sizeOf(e) + 2) continue;
    const fp = footprint(e);
    if (!fp) continue;
    const { p: lp } = toLocal(world, e, p, null);
    if (Math.abs(lp[0]) <= fp.hw + 0.3 && Math.abs(lp[2]) <= fp.hd + 0.3 && lp[1] >= -1 && lp[1] <= fp.h + 0.5) return e;
  }
  return null;
}

/** The terrain entity a point is on, or null. Not near its outer edge, where it fades into the horizon ground. */
function terrainAt(world, wctx, x, z) {
  let best = null;
  for (const e of world.entities.values()) {
    if (e.kind !== 'terrain') continue;
    const [cx, cz] = e.center ?? [0, 0];
    const half = e.size / 2;
    if (Math.abs(x - cx) > half || Math.abs(z - cz) > half) continue;
    if ((e.edge_falloff ?? true) && Math.hypot(x - cx, z - cz) > half * 0.68) continue;
    if (Math.max(Math.abs(x - cx), Math.abs(z - cz)) > half - (2 * e.size) / Math.min(256, Math.max(16, e.resolution ?? 128)) - 30) continue; // the patch needs whole cells around it
    if (!best) best = e;
  }
  return best;
}

/**
 * The crater a blast makes, or null; worked out once per event (the scatter handler needs it too,
 * before or after '@craters' runs), from the craters as they were before it.
 */
function craterOf(ctx, b) {
  if ('_crater' in ctx) return ctx._crater;
  let c = null;
  try {
    c = findCrater(ctx, b);
  } finally {
    ctx._crater = c;
  }
  return c;
}

function findCrater(ctx, b) {
  if (ctx.isProtected(CRATER_KEY)) return null;
  const world = ctx.world;
  const wctx = worldContext(world);
  const [x, , z] = b.p;
  const f = zoneAt(wctx, x, z);
  if (CITY_ZONES.has(f.zone) || f.zone === 'void') return null;
  const t = terrainAt(world, wctx, x, z);
  if (!t || ctx.isProtected(t.id)) return null;
  const existing = cratersOf(ctx.get(CRATER_KEY));
  const g0 = f.zone === 'water' ? f.bottom_y : f.y;
  if (!Number.isFinite(g0)) return null;
  const ground = g0 + craterDelta(near(existing, x - 0.1, z - 0.1, x + 0.1, z + 0.1), x, z);
  const c = craterFor(b, ground);
  if (!c || structureAt(world, b.p)) return null;
  return c;
}

registerKind('@craters', {
  // Repairing a terrain (focus mode, the assistant's repair list) fills its craters in too.
  repairs: (key, world) => world.entities.get(key)?.kind === 'terrain',
  blast(ctx, _none, b) {
    const c = craterOf(ctx, b);
    if (!c) return;
    const list = addCrater(cratersOf(ctx.get(CRATER_KEY)), c);
    ctx.set(CRATER_KEY, { data: { v: 1, c: list }, at: ctx.now });
  },
});

// ---- blast marks -------------------------------------------------------------------------------------------

export const MARK_KEY = '@marks';

/** The mark a blast leaves ([x, y, z, R, kind, owner?]) or null: where no crater forms, on a surface that takes one. */
function markOf(ctx, b) {
  if (ctx.isProtected(MARK_KEY)) return null;
  const world = ctx.world;
  const [x, y, z] = b.p;
  // A floor of a placed building (the browser finds its height by a ray down from the blast).
  const s = structureAt(world, b.p);
  if (s) {
    const R = !ctx.isProtected(s.id) && markFor(b, 0);
    return R ? [r1(x), r2(y), r1(z), R, markKind('f', b.src), s.id] : null;
  }
  const wctx = worldContext(world);
  const f = zoneAt(wctx, x, z);
  let kind = MARK_KINDS[f.zone];
  if (kind) {
    if (ctx.isProtected(f.id)) return null;
  } else if (f.zone === 'land' || f.zone === 'void') {
    // Natural ground dents (a crater) where a terrain takes craters; elsewhere it is marked.
    if (craterOf(ctx, b) || terrainAt(world, wctx, x, z)) return null;
    for (const e of world.entities.values()) {
      if (e.kind !== 'terrain' || !ctx.isProtected(e.id)) continue;
      const [cx, cz] = e.center ?? [0, 0];
      if (Math.abs(x - cx) <= e.size / 2 && Math.abs(z - cz) <= e.size / 2) return null;
    }
    kind = 'd';
  } else return null; // water; a city building (destruct-city.js)
  if (!Number.isFinite(f.y)) return null;
  const R = markFor(b, y - f.y);
  return R ? [r1(x), r2(f.y), r1(z), R, markKind(kind, b.src)] : null;
}

registerKind(MARK_KEY, {
  // Repairing a terrain, a city or an object with a mark on its floor clears the marks (they are one record).
  repairs: (key, world) => {
    const kind = world.entities.get(key)?.kind;
    return kind === 'terrain' || kind === 'city' || marksOf(world.damage?.rec?.[MARK_KEY]).some((m) => m[5] === key);
  },
  blast(ctx, _none, b) {
    const m = markOf(ctx, b);
    if (!m) return;
    ctx.set(MARK_KEY, { data: { v: 1, m: addMark(marksOf(ctx.get(MARK_KEY)), m) }, at: ctx.now });
  },
});

// ---- pits: craters in city ground ----------------------------------------------------------------------------

export const PIT_KEY = '@pits';

/**
 * The pit a blast digs in city ground ([x, y, z, R, D, kind]) or null: on a road, sidewalk, plaza or
 * park, not inside a building (the browser keeps the opening off building footprints), not from a
 * building landing (its pits fill again: only the browsers that see it land show them).
 */
function pitOf(ctx, b) {
  if (b.src === 'fall' || ctx.isProtected(PIT_KEY)) return null;
  const world = ctx.world;
  const [x, y, z] = b.p;
  const f = zoneAt(worldContext(world), x, z);
  const kind = PIT_KINDS[f.zone];
  if (!kind || ctx.isProtected(f.id) || !Number.isFinite(f.y)) return null;
  const s = pitFor(b, y - f.y, kind);
  if (!s || structureAt(world, b.p)) return null;
  return [r1(x), r2(f.y), r1(z), s[0], s[1], kind];
}

registerKind(PIT_KEY, {
  // Repairing a city fills its pits in (they are one record with every city's).
  repairs: (key, world) => world.entities.get(key)?.kind === 'city',
  blast(ctx, _none, b) {
    const p = pitOf(ctx, b);
    if (!p) return;
    ctx.set(PIT_KEY, { data: { v: 1, p: addPit(pitsOf(ctx.get(PIT_KEY)), p) }, at: ctx.now });
  },
});

// ---- scatter copies ------------------------------------------------------------------------------------------

const MAT = { tree: 'plant', bush: 'plant', rock: 'stone' };

/** Is a record's copy (data.p) still the one at this index? */
export const samePlace = (rec, it) => !Array.isArray(rec?.data?.p) || (Math.abs(rec.data.p[0] - it.x) < 0.3 && Math.abs(rec.data.p[1] - it.z) < 0.3);

/** Full health of one copy (h: its height in meters), from its material when the creator set one. */
function healthOf(cls, mat, h) {
  if (mat !== MAT[cls]) return hpFor(mat, h);
  if (cls === 'tree') return Math.round(30 + 8 * h);
  if (cls === 'bush') return Math.round(15 + 12 * h);
  return hpFor('stone', h);
}

/** Damage a copy takes: trees and bushes are pushed over by blasts more than they are hurt. */
function taken(cls, mat, w, src) {
  if (mat !== MAT[cls]) return damageFor(mat, w, src);
  if (cls === 'rock') return damageFor('stone', w, src);
  return w * (src === 'blast' ? (cls === 'bush' ? 2 : 1.5) : 1);
}

/**
 * One blow on a copy: health down, and when it breaks, how. how: { src: 'blast' | 'shot',
 * a (azimuth away from the blow), w (power), inReach (inside a crater's reach), inBowl, snapAt? }.
 */
function damageCopy(ctx, e, cls, i, it, how) {
  const key = `${e.id}#i${i}`;
  if (ctx.isProtected(key)) return;
  // A record names its copy by index and keeps where that copy stood (p): after the scatter was
  // changed (another seed, count, ground) the index may name another copy, and the old record is void.
  const p = [r1(it.x), r1(it.z)];
  let old = ctx.get(key);
  if (old && !samePlace(old, it)) old = null;
  if (old?.broken) return;
  const h = scatterHeight(e) * it.s;
  const mat = ctx.material(key, old?.mat ?? MAT[cls]);
  const max = old?.max ?? healthOf(cls, mat, h);
  let hp = old?.hp ?? max;
  hp = Math.max(0, Math.round((hp - taken(cls, mat, how.w, how.src)) * 10) / 10);
  const rec = { mat, max, hp, at: ctx.now, data: { p } };
  const a = r2(how.a);
  if (cls === 'tree') {
    if (how.inReach) hp = 0; // the ground under it went: down it comes
    if (hp <= 0) {
      const snap = how.snapAt ?? (how.src === 'blast' && !how.inReach && how.w > 2 * max && ctx.rng() < 0.4 ? 0.18 + 0.2 * ctx.rng() : null);
      rec.data = snap ? { k: 'snap', a, h: r2(snap), p } : { k: 'fall', a, p };
    }
  } else if (cls === 'bush') {
    if (how.inBowl) rec.data = { k: 'gone', a, p };
    else if (how.inReach) hp = 0;
    if (hp <= 0 && !rec.data.k) rec.data = { k: 'flat', a, p };
    if (rec.data.k) hp = 0;
  } else if (cls === 'rock') {
    if (hp <= 0) rec.data = { k: 'crumble', a, p };
    else if (hp <= max / 2) rec.data = { k: 'crack', a: old?.data?.a ?? a, p };
  }
  rec.hp = hp;
  if (hp <= 0) rec.broken = true;
  ctx.set(key, rec);
}

registerKind('scatter', {
  blast(ctx, e, b) {
    const cls = scatterClass(e);
    if (cls === 'none' || cls === 'grass' || ctx.isProtected(e.id) || !Array.isArray(e.center)) return;
    const H = scatterHeight(e) * Math.max(e.scale_min ?? 0.8, e.scale_max ?? 1.3);
    const crater = craterOf(ctx, b);
    const reach = Math.max(b.r + H, crater ? crater[2] * CRATER.reach : 0);
    if (Math.hypot(e.center[0] - b.p[0], e.center[1] - b.p[2]) > e.radius + reach + 1) return;
    const list = instancesOf(ctx.world, e);
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      const dx = it.x - b.p[0], dz = it.z - b.p[2];
      if (Math.abs(dx) > reach || Math.abs(dz) > reach) continue;
      const flat = Math.hypot(dx, dz);
      const h = scatterHeight(e) * it.s;
      // Nearest point of the copy: its trunk (a post from the ground up) or its middle.
      const yc = cls === 'tree' ? clamp(b.p[1], it.y, it.y + h) : it.y + h * 0.4;
      const d = Math.max(0, Math.hypot(flat, yc - b.p[1]) - (cls === 'tree' ? 0.3 * it.s : h * 0.5));
      const tc = crater ? Math.hypot(it.x - crater[0], it.z - crater[1]) / crater[2] : Infinity;
      const inReach = tc < CRATER.reach * 0.92, inBowl = tc < 0.95;
      const w = falloff(b.w, b.r, d);
      if (w < 1 && !inReach) continue;
      const a = flat > 0.05 ? Math.atan2(dz, dx) + (ctx.rng() - 0.5) * 0.5 : ctx.rng() * Math.PI * 2;
      damageCopy(ctx, e, cls, i, it, { src: 'blast', a, w, inReach, inBowl });
    }
  },

  hit(ctx, e, hit) {
    const cls = scatterClass(e);
    if (cls === 'none' || cls === 'grass' || ctx.isProtected(e.id)) return;
    const m = /^i(\d{1,5})$/.exec(hit.part ?? '');
    if (!m) return;
    const i = Number(m[1]);
    const it = instancesOf(ctx.world, e)[i];
    if (!it) return;
    const h = scatterHeight(e) * it.s;
    // The hit has to be on that copy (the client names it; the server checks it is near).
    if (Math.hypot(hit.p[0] - it.x, hit.p[2] - it.z) > 2.5 + h * 0.6 || hit.p[1] < it.y - 2 || hit.p[1] > it.y + h + 2) return;
    const a = Math.hypot(hit.d[0], hit.d[2]) > 0.05 ? Math.atan2(hit.d[2], hit.d[0]) : ctx.rng() * Math.PI * 2;
    const snapAt = cls === 'tree' ? clamp((hit.p[1] - it.y) / Math.max(0.5, h), 0.06, 0.6) : null;
    damageCopy(ctx, e, cls, i, it, { src: hit.src === 'blast' ? 'blast' : 'shot', a, w: hit.w, inReach: false, inBowl: false, snapAt });
  },
});
