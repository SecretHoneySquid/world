// The ground and nature under destruction (docs/destruction.md), the part the browser
// (destruct-terrain.js, entities.js) and the server (server/destruct-terrain.js) share:
//
//   placeScatter(e, ctx)   where a scatter's copies stand. The one list both sides use, so the key
//                          "<scatter id>#i<n>" names the same tree everywhere.
//   scatterClass(e)        'tree' | 'bush' | 'rock' | 'grass' | 'none': how its copies take damage.
//   craters                a blast near the ground dents it: craterFor() (size from power and
//                          radius), addCrater() (merge, cap), craterDelta() (the height change).
//   marks                  a blast on ground that does not dent (city paving, roads, parks, floors,
//                          a world without terrain) scorches and breaks it: markFor(), addMark();
//                          a building landing crushes it (capital kinds: markKind()).
//   pits                   a blast on a city road, sidewalk, plaza or park breaks through and digs a
//                          pit under it: pitFor() (size), addPit() (merge, cap).
//
// Pure maths, no three.js.

import { zoneAt, zoneMatches, surfaceY } from './zones.js';
import { mulberry32 } from './noise.js';

// ---- scatter placement -------------------------------------------------------------------------------

// Where scatters go when no zone is given: natural ground, never roads, sidewalks or buildings.
const DEFAULT_SCATTER_ZONES = new Set(['land', 'park', 'void']);
const waterSize = (w) => w.size ?? [w.size_x, w.size_z];

/** Highest water surface over (x, z), -Infinity where there is none. */
function waterLevel(ctx, x, z) {
  let level = -Infinity;
  for (const w of ctx.waters) {
    const [sx, sz] = waterSize(w);
    if (Math.abs(x - w.center[0]) <= sx / 2 && Math.abs(z - w.center[1]) <= sz / 2) level = Math.max(level, w.level);
  }
  return level;
}

function slope(ctx, x, z) {
  const e = 1.5;
  const g = (a, b) => surfaceY(ctx, a, b);
  return Math.hypot(g(x + e, z) - g(x - e, z), g(x, z + e) - g(x, z - e)) / (2 * e);
}

/**
 * The copies of a scatter entity: [{ x, y, z, s (scale), rot, tilt, delay }], deterministic from its
 * seed. ctx: the zone context (zones.js: { cities, waters, ground, hasTerrain }).
 */
export function placeScatter(e, ctx) {
  const rand = mulberry32(e.seed ?? 1);
  const out = [];
  const sMin = e.scale_min ?? 0.8, sMax = Math.max(sMin, e.scale_max ?? 1.3);
  const avoidWater = e.avoid_water ?? true;
  const tries = e.count * (e.zone ? 30 : 6);
  for (let i = 0; i < tries && out.length < e.count; i++) {
    const a = rand() * Math.PI * 2;
    const r = Math.sqrt(rand()) * e.radius;
    const x = e.center[0] + Math.cos(a) * r;
    const z = e.center[1] + Math.sin(a) * r;
    const s = sMin + (sMax - sMin) * rand();
    const rot = rand() * Math.PI * 2;
    let y;
    if (e.altitude !== undefined) {
      y = e.altitude + (rand() - 0.5) * 40;
    } else if (e.zone && e.zone !== 'land') {
      const f = zoneAt(ctx, x, z);
      if (!zoneMatches(f, e.zone)) continue;
      y = e.zone === 'rooftop' ? f.roof_y : e.zone === 'underwater' ? f.bottom_y + 0.3 + rand() * Math.max(0, f.depth - 0.8) : f.y;
    } else {
      const f = zoneAt(ctx, x, z);
      if (e.zone === 'land' ? f.zone !== 'land' : !DEFAULT_SCATTER_ZONES.has(f.zone)) continue;
      const h = f.y;
      if (e.min_height !== undefined && h < e.min_height) continue;
      if (e.max_height !== undefined && h > e.max_height) continue;
      if (e.max_slope !== undefined && slope(ctx, x, z) > e.max_slope) continue;
      if (avoidWater && h < waterLevel(ctx, x, z) + 0.3) continue;
      y = h - 0.15;
    }
    out.push({ x, y, z, s, rot, tilt: e.altitude !== undefined ? 0 : (rand() - 0.5) * 0.12, delay: r / e.radius + rand() * 0.15 });
  }
  return out;
}

/** True when a scatter's copies stand on the natural ground (they follow craters). */
export const onGround = (e) => e.altitude === undefined && (!e.zone || e.zone === 'land' || e.zone === 'park');

// ---- what a scatter is ---------------------------------------------------------------------------------

/** Height in meters of a prefab at scale 1 (prefabs.js), for the ones that can take damage. */
export const PREFAB_HEIGHT = {
  pine_tree: 8.4, oak_tree: 8.4, birch_tree: 8.5, palm_tree: 8, dead_tree: 5, cactus: 3.2,
  bush: 1.3, rock: 1, boulder: 3.2, crystal: 3.6, grass: 0.8, flower: 0.65, mushroom: 0.6,
};
const PREFAB_CLASS = {
  pine_tree: 'tree', oak_tree: 'tree', birch_tree: 'tree', palm_tree: 'tree', dead_tree: 'tree',
  bush: 'bush', cactus: 'bush', rock: 'rock', boulder: 'rock', crystal: 'rock',
  grass: 'grass', flower: 'grass', mushroom: 'grass',
};
const WORDS = [
  ['grass', /\b(grass(es)?|tufts?|flowers?|daisy|daisies|tulips?|poppies|poppy|clovers?|weeds?|reeds?|mushrooms?|dandelions?|lavender|wildflowers?|sprouts?|seedlings?|moss)\b/],
  ['bush', /\b(bush(es)?|shrubs?|hedges?|ferns?|cact(us|i)|succulents?|agaves?|plants?|saplings?|undergrowth)\b/],
  ['tree', /\b(trees?|pines?|oaks?|birch(es)?|palms?|spruces?|firs?|maples?|willows?|cypress(es)?|cedars?|conifers?|redwoods?|sequoias?|elms?|beech(es)?|ash|poplars?|larch(es)?|baobabs?|acacias?|eucalyptus|forest|woods?|snags?|stumps?|trunks?)\b/],
  ['rock', /\b(rocks?|stones?|boulders?|cliffs?|pebbles?|crags?|outcrops?|crystals?|menhirs?|cairns?)\b/],
];

/**
 * How a scatter's copies take damage: 'tree' (falls or snaps), 'bush' (flattened, torn), 'rock'
 * (cracks, crumbles), 'grass' (gone inside a crater; no records) or 'none' (clouds, fish, props).
 */
export function scatterClass(e) {
  if (!e || e.altitude !== undefined || e.zone === 'underwater' || e.zone === 'water' || e.zone === 'rooftop') return 'none';
  if (e.prefab) return PREFAB_CLASS[e.prefab] ?? 'none';
  const words = ` ${[e.name, e.asset, ...(Array.isArray(e.tags) ? e.tags : [])].filter((w) => typeof w === 'string').join(' ')} `.toLowerCase().replace(/[_\-:./]+/g, ' ');
  let cls = 'none';
  for (const [c, re] of WORDS) if (re.test(words)) {
    cls = c;
    break;
  }
  // Size settles what the words leave open (a "small pine" is a bush, a "tall shrub" no tree).
  const h = Number.isFinite(e.height) ? e.height : null;
  if (cls === 'none' && h !== null) cls = h < 0.7 ? 'grass' : h < 2.5 ? 'bush' : 'tree';
  if (cls === 'tree' && h !== null && h < 1.8) cls = 'bush';
  return cls;
}

/** Height of one copy at scale 1 (meters), for health and reach. */
export const scatterHeight = (e) => (Number.isFinite(e.height) ? e.height : PREFAB_HEIGHT[e.prefab] ?? 2);

// ---- craters ---------------------------------------------------------------------------------------------

export const CRATER = {
  max: 160, // craters kept per world (the oldest merge away first)
  maxRadius: 14, // m
  maxDepth: 6, // m, one crater
  maxTotal: 12, // m, overlapping craters together
  reach: 1.6, // the ground moves out to this many radii (the rim)
  scorch: 2.1, // the scorched ground reaches this many radii
  minPower: 18, // weaker blasts (small magic) only flash
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;

/**
 * The crater a blast makes, or null. b: { p, r, w }. ground: the ground height under the blast
 * (existing craters included). Size and depth grow with the radius and the power; a blast above
 * the ground digs less, and none from higher than about a quarter of its radius.
 * Returns [x, z, R, D] (center, radius, depth, rounded as stored).
 */
export function craterFor(b, ground) {
  const above = b.p[1] - ground;
  const reach = 0.25 * b.r + 0.6;
  if (!(above < reach)) return null;
  const eff = b.w * (1 - Math.max(0, above) / reach);
  if (eff < CRATER.minPower) return null;
  // A grenade (radius 5.5, power 80) digs a hole 4.5 m across and 0.8 m deep: plain to see from
  // where it was thrown.
  const R = clamp(0.58 * b.r ** 0.8 * (eff / 80) ** 0.3, 0.6, CRATER.maxRadius);
  const D = clamp(0.36 * R * (eff / 80) ** 0.1, 0.15, CRATER.maxDepth);
  return [r1(b.p[0]), r1(b.p[2]), r2(R), r2(D)];
}

/**
 * The crater list with c added: a crater on top of another deepens and widens it instead of
 * stacking (repeatedly, as merges can chain); past CRATER.max the two closest merge.
 */
export function addCrater(list, c) {
  let out = list.map((x) => x.slice());
  let cur = c.slice();
  for (;;) {
    const i = out.findIndex((o) => Math.hypot(o[0] - cur[0], o[1] - cur[1]) < 0.55 * Math.max(o[2], cur[2]));
    if (i < 0) break;
    cur = merge(out[i], cur);
    out.splice(i, 1);
  }
  out.push(cur);
  while (out.length > CRATER.max) {
    // The two closest (relative to their size) become one.
    let best = null;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const d = Math.hypot(out[i][0] - out[j][0], out[i][1] - out[j][1]) / (out[i][2] + out[j][2]);
        if (!best || d < best[0]) best = [d, i, j];
      }
    }
    const m = merge(out[best[1]], out[best[2]]);
    out.splice(best[2], 1);
    out.splice(best[1], 1, m);
  }
  return out;
}

function merge(a, b) {
  const wa = a[2] * a[2], wb = b[2] * b[2];
  const big = a[2] >= b[2] ? a : b, small = big === a ? b : a;
  const R = clamp(big[2] + 0.3 * small[2] + 0.5 * Math.hypot(a[0] - b[0], a[1] - b[1]), 0.5, CRATER.maxRadius);
  const D = clamp(Math.max(a[3], b[3]) + 0.35 * Math.min(a[3], b[3]), 0.12, CRATER.maxDepth);
  return [r1((a[0] * wa + b[0] * wb) / (wa + wb)), r1((a[1] * wa + b[1] * wb) / (wa + wb)), r2(R), r2(D)];
}

/** The craters of a record's data (validated), [[x, z, R, D], ...]. */
export function cratersOf(rec) {
  const c = rec?.data?.c;
  if (!Array.isArray(c)) return [];
  return c.filter((x) => Array.isArray(x) && x.length >= 4 && x.every(Number.isFinite) && x[2] > 0 && x[3] > 0).slice(0, CRATER.max * 2);
}

const bowl = (t, D) => (t < 1 ? -D * (1 - t * t) ** 2 : 0);
const RIM_AT = 1.05, RIM_W = 0.55;
const rim = (t, D) => {
  const u = (t - RIM_AT) / RIM_W;
  return u > -1 && u < 1 ? 0.18 * D * (1 - u * u) ** 2 : 0;
};
const inside = (t) => (t <= 0.7 ? 1 : t >= 1 ? 0 : 1 - ((t - 0.7) / 0.3) ** 2 * (3 - 2 * ((t - 0.7) / 0.3)));

/**
 * Height change of the ground at (x, z) from craters ([[x, z, R, D], ...], the ones near enough;
 * see near()). The bowls add up (to CRATER.maxTotal), each rim shows only outside the other bowls.
 */
const _t = new Float64Array(64), _c = new Array(64);
export function craterDelta(list, x, z) {
  if (!list.length) return 0;
  if (list.length === 1) {
    const c = list[0];
    const t = Math.hypot(x - c[0], z - c[1]) / c[2];
    return t >= CRATER.reach ? 0 : bowl(t, c[3]) + rim(t, c[3]);
  }
  // The craters that reach this point (most of a list never does).
  let n = 0;
  for (let i = 0; i < list.length && n < 64; i++) {
    const c = list[i], k = c[2] * CRATER.reach;
    if (Math.abs(x - c[0]) >= k || Math.abs(z - c[1]) >= k) continue;
    const t = Math.hypot(x - c[0], z - c[1]) / c[2];
    if (t >= CRATER.reach) continue;
    _t[n] = t;
    _c[n++] = c;
  }
  let h = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    sum += bowl(_t[i], _c[i][3]);
    let r = rim(_t[i], _c[i][3]);
    for (let j = 0; j < n && r; j++) if (j !== i) r *= 1 - inside(_t[j]);
    h += r;
  }
  return h + Math.max(-CRATER.maxTotal, sum);
}

/** How scorched the ground is at (x, z), 0..1 (1 at the bottom of a crater). */
export function craterScorch(list, x, z) {
  let s = 0;
  for (const c of list) {
    const t = Math.hypot(x - c[0], z - c[1]) / c[2];
    if (t >= CRATER.scorch) continue;
    s = Math.max(s, t < 0.6 ? 1 : 1 - ((t - 0.6) / (CRATER.scorch - 0.6)) ** 1.5);
  }
  return s;
}

/** The craters whose reach (or scorch, scorch = true) touches the box [x0, z0, x1, z1]. */
export function near(list, x0, z0, x1, z1, scorch = false) {
  const k = scorch ? CRATER.scorch : CRATER.reach;
  return list.filter((c) => c[0] + c[2] * k > x0 && c[0] - c[2] * k < x1 && c[1] + c[2] * k > z0 && c[1] - c[2] * k < z1);
}

// ---- blast marks ------------------------------------------------------------------------------------------
//
// Where the ground does not dent (city roads and paving, city parks, the floor of a placed building,
// a world without terrain) a blast leaves a mark: scorched, cracked, broken in the middle, with rubble
// around it. A mark is [x, y, z, R, kind, owner?]: y the surface under it (for a floor, the blast's
// height: the browser finds the floor by a ray down), R its radius, kind:
//   'a' asphalt (roads, parking, crossings)   'p' paving (sidewalks, plazas)   'g' grass (city parks)
//   'f' a floor (owner: the placed object)    'd' bare ground (no terrain there, or its outer edge)

export const MARK = {
  max: 96, // marks kept per world (the oldest go first)
  maxRadius: 9, // m
  minPower: 12, // weaker blasts only flash
};
export const MARK_KINDS = { road: 'a', parking: 'a', intersection: 'a', crosswalk: 'a', sidewalk: 'p', plaza: 'p', park: 'g' };
// A toppled building landing (src 'fall') leaves the same kinds in capitals: crushed, cracked and
// patched, nothing burnt (no scorch, embers, smoke or sparks). 'A' asphalt, 'P' paving, 'G' grass,
// 'F' a floor, 'D' bare ground.
const KINDS = new Set(['a', 'p', 'g', 'f', 'd', 'A', 'P', 'G', 'F', 'D']);
/** The mark kind a blast leaves on a surface of kind k: in capitals for a building landing (no fire). */
export const markKind = (k, src) => (src === 'fall' ? k.toUpperCase() : k);
/** True for the marks of a building landing (crushed, not burnt). */
export const crushed = (kind) => kind >= 'A' && kind <= 'Z';

/**
 * The radius of the mark a blast { r, w } leaves on a surface `above` meters under it, or null (too
 * high or too weak). It reaches a little higher than a crater: a blast against a wall still scorches
 * the pavement at its foot.
 */
export function markFor(b, above) {
  const reach = 0.3 * b.r + 0.8;
  if (!(above < reach) || above < -1.5) return null;
  const eff = b.w * (1 - Math.max(0, above) / reach);
  if (eff < MARK.minPower) return null;
  return r2(clamp(0.55 * b.r ** 0.8 * (eff / 80) ** 0.3, 0.6, MARK.maxRadius));
}

/**
 * The mark list with m added: on top of one of its kind (same surface) it widens that one; where two or
 * more marks already overlap it (any kind, the same surface), it joins the nearest of them instead of
 * stacking a third layer of soot (blasts in quick succession blackened whole streets); past MARK.max
 * the oldest go.
 */
export function addMark(list, m) {
  const out = list.map((x) => x.slice());
  let cur = m.slice();
  const same = (o) => (o[5] ?? null) === (cur[5] ?? null) && Math.abs(o[1] - cur[1]) < 1;
  const under = out.filter((o) => same(o) && Math.hypot(o[0] - cur[0], o[2] - cur[2]) < 0.75 * Math.max(o[3], cur[3]));
  if (under.length >= 2) {
    const o = under.reduce((a, b) => (Math.hypot(a[0] - cur[0], a[2] - cur[2]) <= Math.hypot(b[0] - cur[0], b[2] - cur[2]) ? a : b));
    cur[4] = o[4]; // it becomes that one, widened
  }
  for (;;) {
    const i = out.findIndex((o) => o[4] === cur[4] && same(o) && Math.hypot(o[0] - cur[0], o[2] - cur[2]) < (under.length >= 2 ? 0.75 : 0.5) * Math.max(o[3], cur[3]));
    if (i < 0) break;
    const o = out[i];
    const big = o[3] >= cur[3] ? o : cur, small = big === o ? cur : o;
    const wa = o[3] * o[3], wb = cur[3] * cur[3];
    const R = clamp(big[3] + 0.25 * small[3] + 0.4 * Math.hypot(o[0] - cur[0], o[2] - cur[2]), 0.6, MARK.maxRadius);
    cur = [r1((o[0] * wa + cur[0] * wb) / (wa + wb)), big[1], r1((o[2] * wa + cur[2] * wb) / (wa + wb)), r2(R), cur[4], ...(cur[5] ? [cur[5]] : [])];
    out.splice(i, 1);
  }
  out.push(cur);
  return out.length > MARK.max ? out.slice(out.length - MARK.max) : out;
}

/** The marks of a record's data (validated), [[x, y, z, R, kind, owner?], ...]. */
export function marksOf(rec) {
  const m = rec?.data?.m;
  if (!Array.isArray(m)) return [];
  return m.filter((x) => Array.isArray(x) && x.length >= 5 && x.slice(0, 4).every(Number.isFinite) && x[3] > 0 && KINDS.has(x[4]) && (x[5] === undefined || typeof x[5] === 'string')).slice(-MARK.max);
}

// ---- pits: craters in city ground ----------------------------------------------------------------------
//
// City roads, sidewalks, plazas and parks are slabs, not a height field: a blast there breaks through
// the surface and digs a pit under it (record "@pits", server/destruct-terrain.js; browser
// destruct-pits.js). A pit is [x, y, z, R, D, kind]: y the surface at its middle, R the radius of its
// opening (the browser draws a jagged outline of PIT.sides corners around it, kept off building
// footprints), D its depth, kind 'a' asphalt (roads), 'p' paving (sidewalks, plazas), 'g' grass (parks).
// A building landing (src 'fall') digs no lasting pit: the browsers that see it land open one that fills
// again as the debris goes (pitFor(..., true)); what lasts is its mark (capital kind: crushed, patched).

export const PIT = {
  max: 64, // pits kept per world (the two closest merge past it); the browser's shaders test as many
  maxRadius: 20, // m, the opening (a 60 m blast of full power: 40 m across)
  maxDepth: 6, // m
  minPower: { a: 45, p: 40, g: 24 }, // weaker blasts only mark the surface
  size: { a: 0.45, p: 0.45, g: 0.72 }, // share of the radius of a crater the same blast digs in soil
  sides: 40, // corners of the opening's outline (a multiple of 4)
};
export const PIT_KINDS = MARK_KINDS;
const PITK = new Set(['a', 'p', 'g']);

/**
 * The pit a blast { r, w } digs in a city surface of kind 'a' | 'p' | 'g' that lies `above` meters
 * under it: [R, D] (rounded as stored), or null (too high, too weak). Asphalt and paving give way less
 * than soil (about half the radius of a terrain crater: a grenade opens a hole 2 m across and 0.4 m
 * deep, a rocket 2.3 m); a park digs like soil. fall: a building landing (wider, shallower: crushed).
 */
export function pitFor(b, above, kind, fall = false) {
  if (!PITK.has(kind)) return null;
  const reach = 0.25 * b.r + 0.9;
  if (!(above < reach) || above < -1.5) return null;
  const eff = b.w * (1 - Math.max(0, above) / reach);
  if (eff < PIT.minPower[kind] * (fall ? 1.2 : 1)) return null;
  const R = clamp(PIT.size[kind] * (fall ? 1.25 : 1) * 0.58 * b.r ** 0.8 * (eff / 80) ** 0.3, 0.45, PIT.maxRadius);
  // Deep as a third of its radius or so (a big one: shallower for its size, as real craters are).
  const D = clamp((fall ? 0.22 : 0.38) * R * (eff / 80) ** 0.1, 0.12, Math.min(PIT.maxDepth, 0.2 * R + 2));
  return [r2(R), r2(D)];
}

/**
 * The pit list with p added: a pit on top of another (same surface height) deepens and widens it
 * instead of stacking; past PIT.max the two closest merge.
 */
export function addPit(list, p) {
  const out = list.map((x) => x.slice());
  const near = (a, b) => Math.abs(a[1] - b[1]) < 0.3 && Math.hypot(a[0] - b[0], a[2] - b[2]) < 0.55 * Math.max(a[3], b[3]);
  let cur = p.slice();
  for (;;) {
    const i = out.findIndex((o) => near(o, cur));
    if (i < 0) break;
    cur = mergePits(out[i], cur);
    out.splice(i, 1);
  }
  out.push(cur);
  while (out.length > PIT.max) {
    let best = null;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const d = Math.hypot(out[i][0] - out[j][0], out[i][2] - out[j][2]) / (out[i][3] + out[j][3]);
        if (!best || d < best[0]) best = [d, i, j];
      }
    }
    const m = mergePits(out[best[1]], out[best[2]]);
    out.splice(best[2], 1);
    out.splice(best[1], 1, m);
  }
  return out;
}

function mergePits(a, b) {
  const wa = a[3] * a[3], wb = b[3] * b[3];
  const big = a[3] >= b[3] ? a : b, small = big === a ? b : a;
  const R = clamp(big[3] + 0.3 * small[3] + 0.5 * Math.hypot(a[0] - b[0], a[2] - b[2]), 0.45, PIT.maxRadius);
  const D = clamp(Math.max(a[4], b[4]) + 0.35 * Math.min(a[4], b[4]), 0.12, PIT.maxDepth);
  return [r1((a[0] * wa + b[0] * wb) / (wa + wb)), big[1], r1((a[2] * wa + b[2] * wb) / (wa + wb)), r2(R), r2(D), big[5]];
}

/** The pits of a record's data (validated), [[x, y, z, R, D, kind], ...]. */
export function pitsOf(rec) {
  const p = rec?.data?.p;
  if (!Array.isArray(p)) return [];
  return p.filter((x) => Array.isArray(x) && x.length >= 6 && x.slice(0, 5).every(Number.isFinite) && x[3] > 0 && x[4] > 0 && PITK.has(x[5])).slice(-PIT.max);
}
