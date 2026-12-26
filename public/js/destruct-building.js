// City buildings under destruction: the data both halves share (docs/destruction.md). A building is a
// grid of wall panels (segment x side x floor x bay; the bays follow the facade's window bays,
// facade.js) laid over its layout (city-layout.js), each panel split into CU x CV cells (about a
// meter each). A blast or a shot takes cells out (a ragged hole that grows with every hit), and the
// footprint is split into sections (about 10 m across, on bay lines): a section whose walls lost
// enough on one floor comes down from that floor up, weakened neighbours follow it, and when most of
// a segment is down the rest goes too (deterministic: the server decides, clients draw).
// This file says what a blast or a shot does, when sections come down, and the shapes that follow:
// colliders, rubble piles at the foot of the walls, the heaps of what came down.
// Pure data and plain functions: server/destruct-city.js and public/js/destruct-city.js import it.
//
// Record data ("<city id>#b<building key>", docs/destruction.md 2):
//   { v: 2, n: panel count, s: plan signature (facade-plan.js planSig; a record of another plan is
//     dropped), x: cells gone (bitset, base64; cell = panel * CELLS + row * CU + col),
//     g: broken glass (bitset per panel), p: cells hit but standing (packPartial), k?: [per section:
//     the floor it is down from, -1 standing], t?: [per collapse (heap group "g:f"): [g, f, mode
//     (MODE: 0 pancake, 1 topple, 2 crushTopple, 3 slump, 4 lean, 5 shear), direction (degrees,
//     0 = +x east, 90 = +z south), seed, n (floors crushed first), q (slump / lean: tilt, tenths of a
//     degree; shear: slide, dm), y (yaw, tenths of a degree), r (released from: the posed mode)],
//     trailing zeros left off] }
// Version 1 records (whole panels: h holes, c collapse, w sag) are read too.
//
// How a part comes down (chooseFalls, decided by the server, kept in t): a pattern of phases (crush
// floors, tip over a hinge, slide, fall off, stop), chosen by pickPattern from PATTERNS (structure,
// height band, damage, a neighbour in the way, a seeded roll): most come down on themselves (pancake,
// tiltPancake, slump); of slender towers hit on one side half go over (crushTopple, topple, lean, hang,
// shear), of medium ones one in ten, of squat and low ones none (PATTERNS.over). The motion is
// shared (fallMotion): the server times impacts by it, the browser draws it. A part that fell over
// leaves a smaller heap at its foot (with FALL.strip also a low strip of rubble along the fall line:
// stripsOf); the big field of rubble it throws is the browser's and sinks away within seconds
// (destruct-city.js DEBRIS_LIFE). A slump or a lean stays standing where it stopped (posedOf), with
// colliders there, until damage lets it go (releaseBodies).

import { FLOOR_H, CURB_H } from './city-layout.js';
import { BUILDING_STYLES, kitOf } from './city-styles.js';
import { buildingPlan, planOpenings, planSig, TOWER_BAY } from './facade-plan.js';
import { MATERIALS, falloff, damageFor, rng, seedOf } from './destruct-data.js';

export const WALL_T = 0.45; // wall thickness: inner faces, hole jambs, wall colliders
export const SLAB_T = 0.3; // floor slab thickness
export { TOWER_BAY }; // panel width on curtain-wall towers (facade-plan.js)
export const CU = 4; // cell columns per panel
export const CV = 4; // cell rows per panel (one floor)
export const CELLS = CU * CV;
export const STRENGTH_DEFAULT = 50; // world.damage.strength when unset
const SECTION_M = 10; // target section size (m)
const HEAP_SLOPE = 0.7; // rise per meter of run of a heap (35 degrees: climbable)
const MAX_PARTIAL = 700; // hit-but-standing cells kept per building (the least damaged go first)

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * How hard buildings take blasts at a destruction strength (0-100, world.damage.strength; the core
 * has already scaled the event's power by it). Low: chips and small holes, sturdy. Default: ragged
 * holes that grow with every hit, a section comes down after real loss. High: wild (whole blast
 * radius, no power compression, early collapses).
 */
export function tuning(strength = STRENGTH_DEFAULT) {
  const s = clamp(Number.isFinite(+strength) ? +strength : STRENGTH_DEFAULT, 0, 100) / 100;
  const at = (lo, mid, hi) => (s < 0.5 ? lo + (mid - lo) * (s / 0.5) : mid + (hi - mid) * ((s - 0.5) / 0.5));
  return {
    comp: at(0.3, 0.3, 1), // power above 80 counts as 80 * (w / 80)^comp against walls
    hp: at(0.6, 1, 1), // cell health (x cellHp): low strength chips a cell or two even with its weak blasts
    reach: at(0.55, 0.65, 1), // share of the blast radius that reaches into walls...
    cap: at(3.2, 4, 80), // ...but no further than this (m, at 80 power; grows with its cube root)
    glass: at(9, 12, 90), // panes shatter out to 1.5 x the radius, at most this far (m)
    fail: at(0.85, 0.72, 0.45), // share of a section's wall cells gone on a floor that brings it down
    cascade: at(0.55, 0.4, 0.22), // ...enough next to a fallen section
    whole: at(0.7, 0.5, 0.34), // share of a segment's sections down that brings the rest down
    side: at(0.95, 0.8, 0.6), // share of one whole side's wall cells gone on a floor that brings what stands on it down
    topple: at(0.7, 1, 2), // how readily a part goes over instead of coming down in place (x those patterns)
    peel: at(1.15, 1, 0.4), // how readily only a façade peels off instead (wild: whole buildings come down)
  };
}

// ---- the panel grid -------------------------------------------------------------------------------

/** What a building's walls are made of (world.damage.mat may say otherwise). */
export function buildingMaterial(b) {
  const style = BUILDING_STYLES[b.style] ?? BUILDING_STYLES.brick_classic;
  if (kitOf(style).type !== 'masonry') return 'concrete';
  const wall = String(b.wall ?? style.wall ?? '');
  if (/brick|red_sandstone/.test(wall)) return 'brick';
  if (/stone|granite|marble/.test(wall)) return 'stone';
  if (/concrete|panel|tile|block/.test(wall)) return 'concrete';
  return style.family === 'modern' ? 'concrete' : 'brick';
}

/** Health of one wall panel (about 3 x 3.3 m). */
export function panelHp(mat) {
  return Math.max(2, Math.round((MATERIALS[mat] ?? MATERIALS.brick).hp * 0.28));
}

/** Health of one cell (about a meter of wall): a grenade at its foot punches the nearest ones out. */
export function cellHp(mat) {
  return panelHp(mat) * 0.75;
}

// Sides, bays, floors and tiers: facade-plan.js (the facade is built on the same plan).

/** n sections along a side: its bay lines nearest to L * j / n (u from 0 to L). */
function sectionLines(us, L, n) {
  const out = [0];
  for (let j = 1; j < n; j++) {
    const want = (L * j) / n;
    let best = null;
    for (let k = 1; k < us.length - 1; k++) {
      const u = us[k];
      if (u > out[out.length - 1] + 0.5 && u < L - 0.5 && (best === null || Math.abs(u - want) < Math.abs(best - want))) best = u;
    }
    if (best !== null) out.push(best);
  }
  out.push(L);
  return out;
}

const indexIn = (lines, v) => {
  let i = 0;
  while (i < lines.length - 2 && v >= lines[i + 1]) i++;
  return i;
};

/**
 * The panel grid of a layout building (cityLayout's buildings) on a city at height y0:
 * { key, b, mat, base, top, n, nsec, secs, segs: [{ tower, x1, z1, x2, z2, floors, y: [floor bottoms..., top],
 *   xs, zs (section lines), sec0, sides: [{ name, ax, az, dir, nrm, L, u: [bay edges], nb, first, sec: [section per bay] }],
 *   first, count }] }. Panel index = side.first + floor * side.nb + bay; cell = panel * CELLS + row * CU + col.
 * Sections: { i, g, ix, iz, x1, z1, x2, z2, ext: { n, s, e, w }, bays: [[side, bay]] }. Podium towers: the podium is segment 0.
 */
export function buildingShape(b, y0 = 0) {
  const plan = buildingPlan(b, y0);
  const base = plan.base;
  const segs = plan.segs;
  let n = 0;
  const secs = [];
  segs.forEach((s, g) => {
    s.g = g;
    s.first = n;
    for (const sd of s.sides) {
      sd.first = n;
      n += sd.nb * s.floors;
    }
    s.count = n - s.first;
    // Sections on the bay lines of the south (x) and west (z) sides; north and east mirror them.
    const S = s.sides[0], Wd = s.sides[3];
    const nx = clamp(Math.round((s.x2 - s.x1) / SECTION_M), 1, S.nb), nz = clamp(Math.round((s.z2 - s.z1) / SECTION_M), 1, Wd.nb);
    s.xs = sectionLines(S.u, S.L, nx).map((u) => s.x1 + u);
    s.zs = sectionLines(Wd.u, Wd.L, nz).map((u) => s.z1 + u);
    s.nsx = s.xs.length - 1;
    s.nsz = s.zs.length - 1;
    s.sec0 = secs.length;
    for (let ix = 0; ix < s.nsx; ix++) {
      for (let iz = 0; iz < s.nsz; iz++) {
        secs.push({ i: secs.length, g, ix, iz, x1: s.xs[ix], x2: s.xs[ix + 1], z1: s.zs[iz], z2: s.zs[iz + 1], ext: { w: ix === 0, e: ix === s.nsx - 1, n: iz === 0, s: iz === s.nsz - 1 }, bays: [] });
      }
    }
    s.sides.forEach((sd, si) => {
      sd.si = si;
      sd.sec = new Int16Array(sd.nb);
      for (let k = 0; k < sd.nb; k++) {
        const [x, , z] = sidePoint(sd, (sd.u[k] + sd.u[k + 1]) / 2, 0, 0);
        const ix = sd.name === 'e' ? s.nsx - 1 : sd.name === 'w' ? 0 : indexIn(s.xs, x);
        const iz = sd.name === 's' ? s.nsz - 1 : sd.name === 'n' ? 0 : indexIn(s.zs, z);
        const sec = s.sec0 + ix * s.nsz + iz;
        sd.sec[k] = sec;
        secs[sec].bays.push([si, k]);
      }
    });
  });
  return { key: b.key, b, plan, sig: planSig(plan), mat: buildingMaterial(b), base, top: segs[segs.length - 1].y[segs[segs.length - 1].floors], n, nsec: secs.length, secs, segs };
}

/** Calls fn(seg, side, f, k, index) for every panel. */
export function eachPanel(shape, fn) {
  for (const seg of shape.segs) for (const sd of seg.sides) for (let f = 0; f < seg.floors; f++) for (let k = 0; k < sd.nb; k++) fn(seg, sd, f, k, sd.first + f * sd.nb + k);
}

/** World point of wall coordinates (u along the side, height y, d out of the wall). */
export function sidePoint(sd, u, y, d = 0) {
  return [sd.ax + sd.dir[0] * u + sd.nrm[0] * d, y, sd.az + sd.dir[1] * u + sd.nrm[1] * d];
}

/** Wall coordinates { u, y, d } of a world point on a side. */
export function sideCoords(sd, p) {
  const x = p[0] - sd.ax, z = p[2] - sd.az;
  return { u: x * sd.dir[0] + z * sd.dir[1], y: p[1], d: x * sd.nrm[0] + z * sd.nrm[1] };
}

/** Bay index of u on a side (clamped). */
export function bayOf(sd, u) {
  let k = 0;
  while (k < sd.nb - 1 && u >= sd.u[k + 1]) k++;
  return k;
}

/** Floor index of height y in a segment (clamped). */
export function floorOf(seg, y) {
  let f = 0;
  while (f < seg.floors - 1 && y >= seg.y[f + 1]) f++;
  return f;
}

/** The section of a segment a point (x, z) lies in (clamped). */
export function sectionAt(shape, seg, x, z) {
  return seg.sec0 + indexIn(seg.xs, x) * seg.nsz + indexIn(seg.zs, z);
}

/** Cell c (0..CELLS-1) of panel (seg, side, floor f, bay k): { u0, u1, y0, y1, col, row }. */
export function cellRect(seg, sd, f, k, c) {
  const col = c % CU, row = (c / CU) | 0;
  const du = (sd.u[k + 1] - sd.u[k]) / CU, dy = (seg.y[f + 1] - seg.y[f]) / CV;
  return { u0: sd.u[k] + du * col, u1: sd.u[k] + du * (col + 1), y0: seg.y[f] + dy * row, y1: seg.y[f] + dy * (row + 1), col, row };
}

/**
 * The window and door openings of one panel row (facade-plan.js, which facade.js builds on): [{ u0, u1,
 * y0, y1, kind }] for floor f of a side. Curtain-wall towers: the whole panel is glass.
 */
export function openings(seg, sd, f) {
  return planOpenings(seg, sd, f);
}

// ---- state ------------------------------------------------------------------------------------------

/** Nothing damaged. holes: panels with every cell gone (derived). down: per section, the floor it is down from (-1 standing). */
export function emptyState(shape) {
  return { cells: new Uint8Array(shape.n * CELLS), holes: new Uint8Array(shape.n), glass: new Uint8Array(shape.n), hp: new Map(), down: new Int16Array(shape.nsec).fill(-1), falls: [], peeled: null };
}

/** The state a record's data describes (an empty one when it does not fit this building any more). */
export function readState(shape, data) {
  const s = emptyState(shape);
  // A record of another plan (the building was redesigned: facade-plan.js planSig) is dropped whole, so
  // a changed building that kept its panel count cannot get misplaced holes. Records from before the
  // signature have no s and are dropped too (their plans predate it).
  if (!data || data.n !== shape.n || data.s !== shape.sig) return s;
  if (data.v === 1) {
    // Whole panels: every cell of a hole gone; a collapse brings its segment down from that floor, and those above.
    const holes = new Uint8Array(shape.n);
    unpackBits(data.h, holes);
    for (let i = 0; i < shape.n; i++) if (holes[i]) s.cells.fill(1, i * CELLS, (i + 1) * CELLS);
    unpackBits(data.g, s.glass);
    const c = data.c;
    if (c && Number.isInteger(c.g) && c.g < shape.segs.length && Number.isInteger(c.f)) {
      for (const sec of shape.secs) if (sec.g >= c.g) s.down[sec.i] = sec.g === c.g ? clamp(c.f, 0, shape.segs[sec.g].floors - 1) : 0;
    }
  } else if (data.v === 2) {
    unpackBits(data.x, s.cells);
    unpackBits(data.g, s.glass);
    unpackPartial(data.p, s.hp, shape.n * CELLS);
    if (Array.isArray(data.k) && data.k.length === shape.nsec) data.k.forEach((f, i) => Number.isInteger(f) && f >= 0 && (s.down[i] = Math.min(f, shape.segs[shape.secs[i].g].floors - 1)));
    if (Array.isArray(data.t)) {
      for (const t of data.t.slice(0, 32)) {
        if (!Array.isArray(t) || !t.slice(0, 5).every(Number.isFinite)) continue;
        const [g, f, m, a, seed] = t;
        if (!Number.isInteger(g) || g < 0 || g >= shape.segs.length || !Number.isInteger(f) || f < 0 || f >= shape.segs[g].floors) continue;
        const int = (v, lo, hi) => (Number.isFinite(v) ? clamp(Math.round(v), lo, hi) : 0);
        const e = { g, f, m: Number.isInteger(m) && m >= 0 && m < MODE_NAMES.length ? m : 0, a: ((Math.round(a) % 360) + 360) % 360, s: seed >>> 0, n: int(t[5], 0, 200), q: int(t[6], -900, 900), y: int(t[7], -900, 900), r: int(t[8], 0, MODE_NAMES.length - 1), k0: int(t[9], 0, 500), k1: int(t[10], 0, 500) };
        if (e.m === MODE.peel) {
          if (e.q < 0 || e.q > 3) continue;
          const sd = shape.segs[g].sides[e.q];
          e.n = clamp(e.n, 1, shape.segs[g].floors - f);
          e.k1 = Math.min(e.k1, sd.nb - 1);
          e.k0 = Math.min(e.k0, e.k1);
        } else e.n = Math.min(e.n, shape.segs[g].floors - f - (shape.segs.length > g + 1 ? 0 : 1));
        s.falls.push(e);
      }
    }
    markPeels(shape, s);
  } else return s;
  for (const ci of s.hp.keys()) if (s.cells[ci]) s.hp.delete(ci);
  refreshHoles(shape, s);
  return s;
}

/** Record data for a state. */
export function writeState(shape, s) {
  let p = [...s.hp].filter(([ci]) => !s.cells[ci]);
  if (p.length > MAX_PARTIAL) p = p.sort((a, b) => a[1] - b[1]).slice(0, MAX_PARTIAL);
  const out = { v: 2, n: shape.n, s: shape.sig, x: packBits(s.cells), g: packBits(s.glass), p: packPartial(p) };
  if (s.down.some((f) => f >= 0)) out.k = [...s.down];
  if (s.falls?.length) out.t = s.falls.map(entryOut);
  return out;
}

/** holes[i]: every cell of panel i gone. */
function refreshHoles(shape, s, list = null) {
  const check = (i) => {
    let all = 1;
    for (let c = 0; c < CELLS; c++) if (!s.cells[i * CELLS + c]) (all = 0), (c = CELLS);
    s.holes[i] = all;
  };
  if (list) for (const i of list) check(i);
  else for (let i = 0; i < shape.n; i++) check(i);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function packBits(arr) {
  const bytes = new Uint8Array(Math.ceil(arr.length / 8));
  let any = false;
  for (let i = 0; i < arr.length; i++) if (arr[i]) (bytes[i >> 3] |= 1 << (i & 7)), (any = true);
  if (!any) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  return out;
}
function unpackBits(str, arr) {
  if (typeof str !== 'string' || !str) return;
  for (let i = 0, byte = 0; i < str.length; i += 4, byte += 3) {
    const n = (B64.indexOf(str[i]) << 18) | (B64.indexOf(str[i + 1]) << 12) | (B64.indexOf(str[i + 2]) << 6) | B64.indexOf(str[i + 3]);
    for (let j = 0; j < 3; j++) {
      const v = (n >> (16 - 8 * j)) & 255;
      for (let b = 0; b < 8; b++) {
        const idx = (byte + j) * 8 + b;
        if (idx < arr.length && v & (1 << b)) arr[idx] = 1;
      }
    }
  }
}

/** Cells hit but standing, as text: per cell (by index) the gap from the last one (base-32 digits, a
 *  continuation bit) and its health in half points (two base-64 digits). */
function packPartial(list) {
  let out = '', last = -1;
  for (const [ci, hp] of list.sort((a, b) => a[0] - b[0])) {
    let gap = ci - last;
    last = ci;
    do {
      const d = gap & 31;
      gap >>= 5;
      out += B64[d | (gap ? 32 : 0)];
    } while (gap);
    const v = clamp(Math.round(hp * 2), 1, 4095);
    out += B64[v >> 6] + B64[v & 63];
  }
  return out;
}
function unpackPartial(str, map, max) {
  if (typeof str !== 'string') return;
  let i = 0, last = -1;
  while (i < str.length) {
    let gap = 0, shift = 0, d;
    do {
      d = B64.indexOf(str[i++]);
      if (d < 0) return;
      gap |= (d & 31) << shift;
      shift += 5;
    } while (d & 32 && i < str.length);
    const a = B64.indexOf(str[i++]), b = B64.indexOf(str[i++]);
    if (a < 0 || b < 0) return;
    last += gap;
    if (last >= 0 && last < max) map.set(last, ((a << 6) | b) / 2);
  }
}

/** Whether floor f of section sec has come down. */
export function isDown(s, sec, f) {
  const d = s.down[sec];
  return d >= 0 && f >= d;
}

/** Whether panel i (bay k of side sd, floor f) is standing at all (not all its cells gone, not come down). */
export function standing(shape, s, sd, f, k, i) {
  return !s.holes[i] && !isDown(s, sd.sec[k], f);
}

/** Any cell of panel i gone. */
export function panelOpen(s, i) {
  for (let c = 0; c < CELLS; c++) if (s.cells[i * CELLS + c]) return true;
  return false;
}

/** Share of a section's wall cells gone on floor f (0 for a section without walls). A peeled façade (only its skin fell) does not count. */
export function sectionLoss(shape, s, sec, f) {
  const seg = shape.segs[sec.g];
  if (!sec.bays.length || f >= seg.floors) return 0;
  let gone = 0, all = 0;
  for (const [si, k] of sec.bays) {
    const sd = seg.sides[si];
    const i = sd.first + f * sd.nb + k;
    if (s.peeled?.[i]) continue;
    for (let c = 0; c < CELLS; c++) gone += s.cells[i * CELLS + c];
    all += CELLS;
  }
  return all ? gone / all : 0;
}

/** Sections next to a section (same segment, sharing an edge). */
export function neighbours(shape, sec) {
  const seg = shape.segs[sec.g];
  const out = [];
  for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    const ix = sec.ix + dx, iz = sec.iz + dz;
    if (ix >= 0 && iz >= 0 && ix < seg.nsx && iz < seg.nsz) out.push(shape.secs[seg.sec0 + ix * seg.nsz + iz]);
  }
  return out;
}

/** Any wall cell of floor f of section sec gone, or a neighbour down there: its rooms are open. */
export function sectionOpen(shape, s, sec, f) {
  if (isDown(s, sec.i, f)) return false;
  const seg = shape.segs[sec.g];
  for (const [si, k] of sec.bays) if (panelOpen(s, seg.sides[si].first + f * seg.sides[si].nb + k)) return true;
  for (const nb of neighbours(shape, sec)) if (isDown(s, nb.i, f)) return true;
  return false;
}

// ---- what blasts and shots do -------------------------------------------------------------------------

/** Distance from wall coordinates c to a wall rect (u0..u1, y0..y1), treating the wall as WALL_T thick. */
function rectDistance(u0, u1, y0, y1, c) {
  const du = Math.max(u0 - c.u, 0, c.u - u1);
  const dy = Math.max(y0 - c.y, 0, c.y - y1);
  const dd = c.d > 0 ? c.d : Math.max(0, -c.d - WALL_T);
  return Math.hypot(du, dy, dd);
}

/**
 * A blast { p, r, w } on a building (w already scaled by the world's strength): cells in reach lose
 * health (gone at 0), glass a little further out shatters, cells left hanging fall. Returns
 * { cells: [cell], holes: [panel], glass: [panel] } of what broke now.
 */
export function blastBuilding(shape, s, blast, mat = shape.mat, strength = STRENGTH_DEFAULT) {
  const T = tuning(strength);
  const { p, r, w } = blast;
  const out = { cells: [], holes: [], glass: [], peels: [] };
  const H = cellHp(mat) * T.hp;
  const bw = w <= 80 ? w : 80 * (w / 80) ** T.comp;
  const bR = Math.min(r * T.reach, T.cap * Math.max(1, bw / 80) ** (1 / 3));
  const rg = Math.min(r * 1.5, T.glass);
  const reach = Math.max(rg, bR);
  const touched = new Set();
  // Posed bodies (slumped, leaning) take it where they stand: the blast in each one's own frame.
  const P = posedOf(shape, s);
  const frames = [{ p, k: -1 }, ...P.list.map((pb, k) => ({ p: M4.apply(pb.Minv, p), k }))];
  for (const fr of frames) for (const seg of shape.segs) {
    for (const sd of seg.sides) {
      const c = sideCoords(sd, fr.p);
      if (rectDistance(0, sd.L, seg.y[0], seg.y[seg.floors], c) >= reach) continue;
      for (let f = 0; f < seg.floors; f++) {
        if (rectDistance(0, sd.L, seg.y[f], seg.y[f + 1], c) >= reach) continue;
        for (let k = 0; k < sd.nb; k++) {
          const sec = sd.sec[k];
          if (isDown(s, sec, f) ? fr.k < 0 || P.from[sec] < 0 || f < P.from[sec] || P.idx[sec] !== fr.k : fr.k >= 0) continue;
          const i = sd.first + f * sd.nb + k;
          const dp = rectDistance(sd.u[k], sd.u[k + 1], seg.y[f], seg.y[f + 1], c);
          if (dp >= reach) continue;
          if (!s.glass[i] && dp < rg && falloff(w, rg, dp) >= 2) {
            s.glass[i] = 1;
            out.glass.push(i);
          }
          // A peeled façade's zone: the frame behind it takes the hit (settlePeels).
          if (s.holes[i] && s.peeled?.[i] && dp < bR && !out.peels.includes(s.peeled[i] - 1)) out.peels.push(s.peeled[i] - 1);
          if (dp >= bR || s.holes[i]) continue;
          for (let cc = 0; cc < CELLS; cc++) {
            const ci = i * CELLS + cc;
            if (s.cells[ci]) continue;
            const q = cellRect(seg, sd, f, k, cc);
            const d = rectDistance(q.u0, q.u1, q.y0, q.y1, c);
            if (d >= bR) continue;
            const dmg = damageFor(mat, falloff(bw, bR, d), 'blast');
            if (dmg < 0.5) continue;
            const hp = (s.hp.get(ci) ?? H) - dmg;
            if (hp <= 0) {
              s.cells[ci] = 1;
              s.hp.delete(ci);
              out.cells.push(ci);
              touched.add(`${seg.g}|${sd.si}|${f}`);
            } else s.hp.set(ci, hp);
          }
        }
      }
    }
  }
  finish(shape, s, out, touched);
  return out;
}

/** After cells went: the ones left hanging fall, panels without glass or cells are counted. */
function finish(shape, s, out, touched) {
  for (const t of touched) {
    const [g, si, f] = t.split('|').map(Number);
    loose(shape, s, shape.segs[g], shape.segs[g].sides[si], f, out.cells);
  }
  const panels = new Set(out.cells.map((ci) => (ci / CELLS) | 0));
  for (const i of panels) {
    if (!s.glass[i]) {
      s.glass[i] = 1;
      out.glass.push(i);
    }
  }
  refreshHoles(shape, s, panels);
  for (const i of panels) if (s.holes[i]) out.holes.push(i);
}

/**
 * Cells of one floor of a side left hanging: a patch of standing cells that touches neither the
 * floor, the slab above nor a corner (cut off all round by gone cells) falls.
 */
function loose(shape, s, seg, sd, f, gone) {
  const n = sd.nb * CU;
  const cellAt = (col, row) => (sd.first + f * sd.nb + Math.floor(col / CU)) * CELLS + row * CU + (col % CU);
  const seen = new Uint8Array(n * CV);
  const stack = [], patch = [];
  for (let start = 0; start < n * CV; start++) {
    const c0 = start % n, r0 = (start / n) | 0;
    if (seen[start] || s.cells[cellAt(c0, r0)]) continue;
    let held = false;
    patch.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const at = stack.pop();
      const col = at % n, row = (at / n) | 0;
      patch.push(at);
      if (row === 0 || row === CV - 1 || col === 0 || col === n - 1) held = true;
      for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const c2 = col + dc, r2 = row + dr;
        if (c2 < 0 || r2 < 0 || c2 >= n || r2 >= CV) continue;
        const j = r2 * n + c2;
        if (seen[j] || s.cells[cellAt(c2, r2)]) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    if (held) continue;
    for (const at of patch) {
      const col = at % n, row = (at / n) | 0;
      if (isDown(s, sd.sec[Math.floor(col / CU)], f)) continue;
      const ci = cellAt(col, row);
      s.cells[ci] = 1;
      s.hp.delete(ci);
      gone.push(ci);
    }
  }
}

/** The panel a point on (or just in front of / behind) the walls belongs to: { seg, sd, f, k, i, c } or null. */
export function panelAtPoint(shape, p, slack = 0.6) {
  let best = null, bestD = Infinity;
  for (const seg of shape.segs) {
    if (p[1] < seg.y[0] - 0.3 || p[1] > seg.y[seg.floors] + 0.5) continue;
    for (const sd of seg.sides) {
      const c = sideCoords(sd, p);
      if (c.u < -0.3 || c.u > sd.L + 0.3) continue;
      const d = c.d >= 0 ? c.d : Math.max(0, -c.d - WALL_T);
      if (d > slack || d >= bestD) continue;
      const f = floorOf(seg, c.y), k = bayOf(sd, c.u);
      best = { seg, sd, f, k, i: sd.first + f * sd.nb + k, c };
      bestD = d;
    }
  }
  return best;
}

/**
 * A hit { p, w, src } on a building: a shot that lands on a window breaks its glass; walls only take
 * a share of small-arms fire, on the cell it hit (explosives bring them down, docs/destruction.md).
 * Returns { cells: [], holes: [], glass: [] } like blastBuilding, or null when it hit no panel.
 */
export function hitBuilding(shape, s, hit, mat = shape.mat) {
  let at = panelAtPoint(shape, hit.p);
  if (!at || isDown(s, at.sd.sec[at.k], at.f)) {
    // A posed body (slumped, leaning): the hit in its own frame.
    for (const pb of posedOf(shape, s).list) {
      const q = panelAtPoint(shape, M4.apply(pb.Minv, hit.p));
      if (q && posedAt(shape, s, q.sd.sec[q.k], q.f) === pb) at = q;
    }
  }
  if (!at) return null;
  const { seg, sd, f, k, i, c } = at;
  const out = { cells: [], holes: [], glass: [] };
  if (s.holes[i] || (isDown(s, sd.sec[k], f) && !posedAt(shape, s, sd.sec[k], f))) return out;
  const onGlass = openings(seg, sd, f).some((o) => c.u > o.u0 - 0.12 && c.u < o.u1 + 0.12 && c.y > o.y0 - 0.12 && c.y < o.y1 + 0.12);
  if (onGlass && !s.glass[i] && hit.w >= 1) {
    s.glass[i] = 1;
    out.glass.push(i);
    return out;
  }
  if (onGlass && !seg.tower) return out;
  const col = clamp(Math.floor(((c.u - sd.u[k]) / (sd.u[k + 1] - sd.u[k])) * CU), 0, CU - 1);
  const row = clamp(Math.floor(((c.y - seg.y[f]) / (seg.y[f + 1] - seg.y[f])) * CV), 0, CV - 1);
  const ci = i * CELLS + row * CU + col;
  if (s.cells[ci]) return out;
  const share = hit.src === 'script' || hit.src === 'tool' ? 1 : hit.src === 'melee' ? 0.3 : 0.1;
  const dmg = damageFor(mat, hit.w, 'shot') * share;
  if (dmg < 0.1) return out;
  const hp = (s.hp.get(ci) ?? cellHp(mat)) - dmg;
  if (hp <= 0) {
    s.cells[ci] = 1;
    s.hp.delete(ci);
    out.cells.push(ci);
    finish(shape, s, out, new Set([`${seg.g}|${sd.si}|${f}`]));
  } else s.hp.set(ci, hp);
  return out;
}

/**
 * The building settles after damage. A section whose walls lost `fail` of their cells on a floor comes
 * down from there up; a neighbour that lost `cascade` there follows it (and a section without walls
 * once two of its neighbours are down); when `whole` of a segment is down, the rest comes down from the
 * highest of those floors; a tower over a fallen podium section comes down with it.
 * Returns the sections that came down (or further down) now, or null.
 */
export function settle(shape, s, strength = STRENGTH_DEFAULT) {
  const T = tuning(strength);
  const newly = new Set();
  const fall = (sec, f) => {
    if (s.down[sec] >= 0 && s.down[sec] <= f) return false;
    s.down[sec] = f;
    newly.add(sec);
    return true;
  };
  const floorsOf = (sec) => shape.segs[sec.g].floors;
  const upTo = (sec) => (s.down[sec.i] >= 0 ? s.down[sec.i] : floorsOf(sec));
  for (const sec of shape.secs) {
    for (let f = 0; f < upTo(sec); f++) {
      if (sectionLoss(shape, s, sec, f) >= T.fail) {
        fall(sec.i, f);
        break;
      }
    }
  }
  // A whole side gone on a floor: what stands on it has lost that side's support (a one-sided
  // failure; chooseFalls tips it that way).
  for (const seg of shape.segs) {
    for (const sd of seg.sides) {
      for (let f = 0; f < seg.floors; f++) {
        let gone = 0, all = 0;
        for (let k = 0; k < sd.nb; k++) {
          if (isDown(s, sd.sec[k], f)) continue;
          const i = sd.first + f * sd.nb + k;
          if (s.peeled?.[i]) continue;
          for (let c = 0; c < CELLS; c++) gone += s.cells[i * CELLS + c];
          all += CELLS;
        }
        if (all < CELLS * 2 || gone < T.side * all) continue;
        for (let k = 0; k < sd.nb; k++) fall(sd.sec[k], f);
        break;
      }
    }
  }
  for (let guard = 0; guard < 64; guard++) {
    let changed = false;
    for (const sec of shape.secs) {
      const nbs = neighbours(shape, sec).filter((x) => s.down[x.i] >= 0);
      if (!nbs.length) continue;
      if (sec.bays.length) {
        const lo = Math.min(...nbs.map((x) => s.down[x.i]));
        for (let f = lo; f < upTo(sec); f++) {
          if (sectionLoss(shape, s, sec, f) >= T.cascade) {
            changed = fall(sec.i, f) || changed;
            break;
          }
        }
      } else if (nbs.length >= 2) {
        const f = nbs.map((x) => s.down[x.i]).sort((a, b) => a - b)[1];
        changed = fall(sec.i, f) || changed;
      }
    }
    for (const seg of shape.segs) {
      const list = shape.secs.filter((x) => x.g === seg.g);
      const downs = list.filter((x) => s.down[x.i] >= 0);
      if (downs.length && downs.length < list.length && downs.length >= T.whole * list.length) {
        const f = Math.max(...downs.map((x) => s.down[x.i]));
        for (const x of list) changed = fall(x.i, f) || changed;
      }
    }
    for (const sec of shape.secs) {
      if (sec.g === 0) continue;
      if (shape.secs.some((x) => x.g === sec.g - 1 && s.down[x.i] >= 0 && overlaps(x, sec))) changed = fall(sec.i, 0) || changed;
    }
    if (!changed) break;
  }
  return newly.size ? [...newly] : null;
}

const overlaps = (a, b) => a.x1 < b.x2 - 0.01 && b.x1 < a.x2 - 0.01 && a.z1 < b.z2 - 0.01 && b.z1 < a.z2 - 0.01;

// ---- how a part comes down: patterns of phases --------------------------------------------------------
//
// What fails comes down in one of a few patterns (record t entries: mode m), each a short run of
// physical motions of "the body" (the part above the failure, as one mass) and the floors under it:
//   0 pancake      everything from the failing floor up drops into its own footprint, floor by floor,
//                  a little slower than free fall (y: a slight twist, tenths of a degree)
//   1 topple       the body tips over its leading base edge toward the damage and lands flat
//   2 crushTopple  the lowest n floors crush (the body sinks into them), a beat, then it tips over
//                  toward the weak side
//   3 slump        soft storey: n floors crush, the body comes down on them and stays standing, tilted
//                  q / 10 degrees toward the weak side and turned y / 10 degrees
//   4 lean         stuck: n floors crush on the weak side, the body leans q / 10 degrees over its
//                  trailing edge and stays (nothing in front of it)
//   5 shear        a failure high up. n = 0: the top slides q / 10 m toward the weak side, tips over the
//                  edge of what stays and falls off it. n > 0: the top tips q / 10 degrees, then drops
//                  through the n floors under it (f is the lowest of them) and pancakes on them
//   6 peel         façade peel: only the skin of what failed falls, outward into the street: bays k0..k1
//                  of side q, floors f..f+n-1 (all their cells go); the floors behind stand, open. A
//                  further hit there brings it down after all (settlePeels; a peel is less likely again)
//   7 hang         crushes n floors like crushTopple, tips over its leading edge and comes to rest
//                  against a neighbour at q / 10 degrees (which takes the impact), where its face meets it
//   8 tiltPancake  a medium building: leans q / 10 degrees (3-8) toward the damage as its base gives way,
//                  then comes straight down (it counts as coming down on itself)
// Only a tall, slender, near-square part (slenderOf: height / its longer side at least PATTERNS.tip, long /
// short side at most PATTERNS.tipAspect) tips over at all: a slab never falls on its long side.
// Slump, lean and hang leave the body standing where it stopped (posed): it is drawn there, has colliders
// there, takes damage there; enough damage to it or under it, or what it hangs on coming down, lets it
// go (r: the posed mode it came from): it topples on from where it stands, or (a slump) pancakes. A hang
// only holds a moment: the server lets it go (FALL.slide) and it slides down the face it hit (a pancake
// from where it leans); its record ends as that heap. Every
// pattern but the pancake and the peel takes the whole segment from the failing floor and what stands on
// it (bodyOf). Old records (5 numbers per entry: modes 0 and 1) read as before.
//
// The motion is shared (fallMotion: the body's matrix at any time), so the server times the impacts of
// what lands by the browser's animation (landingsOf), and a posed body has the same place on both.
// Which pattern: pickPattern, from PATTERNS (frequency tables by height band, structure and damage, rules
// for slenderness, material and neighbours, variety from what came down lately), a seeded roll.

/**
 * topple: slenderness (height / width) and height (m) ranges over which a part becomes able to go
 * over; keep: share of a part that fell over left in the heap at its foot; strip: also a low strip of
 * rubble along the fall line for good (stripsOf; off: only the heap at its foot stays, the field goes
 * with the loose debris); warn: seconds of creaking, cracking and dust before a topple goes (lean:
 * degrees it leans by then); impacts: how what falls over hits what is under it (server/destruct-city.js:
 * blasts where its floor bands land, at this power, scaled by the world's strength like any blast; a
 * hang's crunch at `hang` of it, a peeled façade's at `peel`; one generation of knock-on collapses, at
 * most knockMax of them per world in windowMs).
 */
export const FALL = {
  topple: { slender: [0.6, 1.6], height: [10, 40] },
  keep: 0.15,
  strip: false,
  warn: 1.6,
  lean: 4,
  impact: { power: [110, 230], radius: [5, 9], max: 22, knockMax: 2, windowMs: 60000, generations: 1, hang: 0.55, peel: 0.45 },
  // A hang is not an end state: after hold seconds against what it hit it slides down along its face (let
  // go to a pancake from where it leans: tell s, then falling at about g m/s2, as destruct-city.js plays
  // it); the server's blasts scrape the face it slides down every step m (at most max, scrape x the
  // impact power) and hit the street at its foot (foot x).
  slide: { hold: [0.5, 1.5], tell: 0.4, g: 3.4, step: 7, max: 6, scrape: 0.5, foot: 0.6 },
};

/** Fall modes (record t entries, m). */
export const MODE = { pancake: 0, topple: 1, crushTopple: 2, slump: 3, lean: 4, shear: 5, peel: 6, hang: 7, tiltPancake: 8 };
export const MODE_NAMES = ['pancake', 'topple', 'crushTopple', 'slump', 'lean', 'shear', 'peel', 'hang', 'tiltPancake'];
const BODY = (m) => (m >= 1 && m <= 5) || m === 7; // the part above the failure moves as one (the whole segment from there)
const POSED = (m) => m === 3 || m === 4 || m === 7; // ...and stays where it stops
/** Ends lying on the ground (topple, crushTopple, a top sliding off, a posed body let go to topple). */
const FLAT = (e) => e.m === 1 || e.m === 2 || (e.m === 5 && !e.n);
export const isPosed = (e) => !!e && POSED(e.m);
export const isFlat = (e) => !!e && FLAT(e);
/** Goes over: topple, crushTopple, shear, lean, hang. */
export const goesOver = (e) => !!e && (e.m === 1 || e.m === 2 || e.m === 4 || e.m === 5 || e.m === 7);
/** A body entry owns the segment from its floor (and what stands on it): every pattern but a plain pancake and a peel (a released slump still does). */
const owns = (e) => BODY(e.m) || (e.m === 0 && e.r > 0);

/** A fall entry as stored: [g, f, m, a, seed, n, q, y, r, k0, k1], trailing zeros left off (an old pancake / topple is 5 numbers). */
function entryOut(e) {
  const out = [e.g, e.f, e.m, e.a, e.s, e.n ?? 0, e.q ?? 0, e.y ?? 0, e.r ?? 0, e.k0 ?? 0, e.k1 ?? 0];
  while (out.length > 5 && !out[out.length - 1]) out.pop();
  return out;
}

/**
 * How often what fails comes down which way (research, scratch collapse-research: real collapses from
 * earthquakes, blasts, demolition and fire, weighed with game practice). How many go over is the user's
 * wish (P.over): of tall slender buildings hit on one side half, of medium ones one in ten, of fat ones and
 * low ones none; the tables keep the mix among what goes over and among what stays. Weights in `order` (PC pancake, SS slump,
 * CT crushTopple, TO topple, TS shear, LH lean / hang, FP façade peel), by height band (bands: floors at
 * least), structure (structureOf; tall masonry uses the steel rows) and damage:
 *   side     one-sided base: the loss at the failing floor lies on one side (the commonest rocket case)
 *   corner   ...on a corner (the side row x corner)
 *   even     all round (the side row x even)
 *   high     the failing floor above damage.high of the height (top-down)
 *   partial  only a part gives way (less than damage.partial of the segment's footprint) or it fails
 *            at mid height (damage.mid .. damage.high): mostly a peel or a section's pancake
 * Then the rules (patternWeights): only a slender part tips at all (height / depth along the fall at least
 * tip; a fat one comes down in place, a medium or tall one leaning a little first: tiltPancake), masonry
 * never topples whole, 8-16 floor concrete is the topple window, a neighbour in the way holds a hang or
 * is fallen on, a party wall nearly as tall blocks tipping; then P.over sets the share that goes over
 * (tipFactor and the world's strength, tuning().topple, scale its odds; elsewhere they and calib scale
 * the tipping ones); variety (env.history, the server's: a dramatic pattern seen nearby lately gives way to
 * another, at most one topple in ten collapses, the last eight collapses go over as often as their chances
 * had it); a peel there before: FP x refail.
 */
export const PATTERNS = {
  order: ['pancake', 'slump', 'crushTopple', 'topple', 'shear', 'lean', 'peel', 'tiltPancake'], // (tiltPancake: not in the tables, from pancakes and from what is too fat to tip)
  bands: [['low', 0], ['mid', 8], ['tall', 20]],
  damage: { side: 0.3, high: 0.5, mid: 0.22, partial: 0.25 },
  //                 PC  SS  CT  TO  TS  LH  FP
  side: {
    'low/masonry': [27, 12, 3, 1, 3, 4, 50],
    'low/steel': [35, 15, 7, 2, 3, 5, 33],
    'low/concrete': [27, 25, 12, 4, 3, 7, 22],
    'low/glass': [31, 17, 7, 2, 3, 5, 35],
    'mid/masonry': [31, 13, 6, 1, 4, 6, 39],
    'mid/steel': [36, 12, 12, 2, 5, 6, 27],
    'mid/concrete': [24, 17, 22, 5, 4, 10, 18],
    'mid/glass': [35, 12, 13, 2, 5, 7, 26],
    'tall/steel': [44, 8, 12, 1, 8, 7, 20],
    'tall/concrete': [41, 9, 15, 2, 7, 8, 18],
    'tall/glass': [47, 6, 10, 1, 8, 6, 22],
  },
  corner: [0.8, 0.8, 1.15, 1.1, 1.0, 1.3, 1.3],
  even: [1.7, 1.6, 0.25, 0.1, 0.5, 0.25, 0.5],
  high: {
    low: { masonry: [15, 0, 0, 0, 15, 0, 70], steel: [20, 0, 0, 0, 20, 0, 60], concrete: [15, 0, 0, 0, 20, 0, 65], glass: [15, 0, 0, 0, 20, 0, 65] },
    mid: { masonry: [20, 0, 0, 0, 25, 3, 52], steel: [25, 0, 0, 0, 35, 5, 35], concrete: [18, 0, 0, 0, 35, 5, 42], glass: [25, 0, 0, 0, 35, 4, 36] },
    tall: { steel: [25, 0, 0, 0, 35, 5, 35], concrete: [18, 0, 0, 0, 32, 5, 45], glass: [28, 0, 0, 0, 32, 4, 36] },
  },
  partial: { masonry: [8, 8, 1, 0, 4, 4, 75], steel: [8, 8, 3, 0, 5, 4, 72], concrete: [8, 12, 5, 1, 4, 6, 64], glass: [8, 8, 3, 0, 5, 4, 72] },
  over: { share: { mid: 0.1, tall: 0.49 }, damage: ['side', 'corner', 'partial'] }, // a slender medium / tall part (slenderOf) hit on one side (or only part of it giving way) goes over this share of its rolls (of whole collapses): with every part's roll, 10% / 50% of such buildings over the demo city (the user's wish; docs/destruction.md)
  tipFactor: 1, // x the odds of going over (1 the user's wish)
  calib: 1.6, // x every pattern that goes over (CT, TO, TS, LH) where P.over does not decide: low buildings, all-round, high and partial damage
  refail: 0.3, // FP where a peel was before
  tip: 2.5, // only a part at least this slender (its height / the longer side of its own footprint) tips over at all; fat ones come down in place
  tipAspect: 1.8, // ...and only if its footprint is at most this much longer than wide (a slab comes down in place, not on its long side)
  slenderBoost: [4, 1.2], // ...from this slender on: crushTopple x this
  tiltPancake: { share: { mid: 0.5, tall: 0.35 }, damage: ['side', 'corner'], tilt: [3, 8] }, // a medium or tall building hit on one side (damage): this share of its pancakes lean a little first (degrees), then come straight down
  neighbour: { hang: 0.55, min: 0.5, maxTilt: 40, reach: 1, gap: 3, blocks: 0.7 }, // a hang needs one at least min x the body's height, not masonry, that its leaning face meets by maxTilt
  crush: { low: [1, 2], mid: [2, 3], tall: [2, 4] }, // floors a crushTopple / hang crushes first
  slump: { crush: [1, 2], tilt: [[0.7, 0.5, 2], [0.3, 2, 3]] }, // [share, from, to] degrees: it sits on what is under it
  lean: { tilt: [[1, 4, 10]] }, // a stuck lean: small, on its crushed corner
  shear: { slide: [1.5, 4], slideFloors: 6, slideShare: 0.7, tilt: [5, 25], squatTilt: [3, 8], crush: [2, 6] }, // a slender top of slideFloors or fewer slides off (slideShare of the time), else it tips (a squat one only a little) and drops
  peel: { floors: [3, 8], whole: 8, most: 3 }, // floors a façade peels (a low or masonry one: all of it up to whole); most per building
  rubble: 0.45, // m of rubble per crushed floor under a body that comes down on it
  twist: { pancake: [2, 8], slump: [0.3, 1] }, // degrees of yaw, either way
  variety: { windowMs: 90000, radius: 300, repeat: 0.25, toppleEvery: 10, last: 8, target: 0.38, low: 1.5, high: 0.6 }, // (0: that rule off)
};

/** What a building is built like: 'masonry' (load-bearing walls: historic, industrial), 'steel' (frames: Art Deco), 'concrete' (modern frames and slabs), 'glass' (curtain-wall towers). */
export function structureOf(b) {
  const style = BUILDING_STYLES[b.style] ?? BUILDING_STYLES.brick_classic;
  const kit = kitOf(style);
  if (kit.type === 'curtain') return 'glass';
  if (style.family === 'deco') return 'steel';
  if (style.family === 'historic' || style.family === 'industrial') return 'masonry';
  return 'concrete';
}

/** The height band (PATTERNS.bands) of a building of `floors` floors. */
export function heightBand(floors) {
  let out = PATTERNS.bands[0][0];
  for (const [name, min] of PATTERNS.bands) if (floors >= min) out = name;
  return out;
}

const D2R = Math.PI / 180;
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const ease = smooth;

// 4 x 4 matrices, column-major (THREE.Matrix4.elements).
const M4 = {
  id: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  tr: (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1],
  mul(a, b) {
    const o = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  },
  rot(x, y, z, th) {
    const c = Math.cos(th), s = Math.sin(th), t = 1 - c;
    return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0, t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0, t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0, 0, 0, 0, 1];
  },
  /** Rotation by th about the axis (x, y, z) through point p. */
  about: (p, x, y, z, th) => M4.mul(M4.tr(p[0], p[1], p[2]), M4.mul(M4.rot(x, y, z, th), M4.tr(-p[0], -p[1], -p[2]))),
  apply: (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]],
  /** The inverse of a rotation and translation. */
  inv(m) {
    const o = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
    o[12] = -(o[0] * m[12] + o[4] * m[13] + o[8] * m[14]);
    o[13] = -(o[1] * m[12] + o[5] * m[13] + o[9] * m[14]);
    o[14] = -(o[2] * m[12] + o[6] * m[13] + o[10] * m[14]);
    return o;
  },
};
export { M4 };

/** The fall entry (of s.falls) owning a fallen section: its segment's sections down from that floor, and what stood on them. */
function toppleOwner(shape, s, sec) {
  for (const e of s.falls ?? []) {
    if (!owns(e)) continue;
    if (sec.g === e.g && s.down[sec.i] === e.f) return e;
    if (sec.g > e.g && s.down[sec.i] === 0) {
      const root = shape.segs[e.g];
      if (sec.x1 >= root.x1 - 0.01 && sec.x2 <= root.x2 + 0.01 && sec.z1 >= root.z1 - 0.01 && sec.z2 <= root.z2 + 0.01 && shape.secs.some((x) => x.g === e.g && s.down[x.i] === e.f)) return e;
    }
  }
  return null;
}

/** The heap group "g:f" of a fallen section: its segment and floor, or (tower over a fallen podium section) the one below; a body that moved as one is one group. */
export function groupOf(shape, s, sec) {
  const tp = toppleOwner(shape, s, sec);
  if (tp) return { g: tp.g, f: tp.f };
  let g = sec.g, f = s.down[sec.i];
  if (sec.g > 0) {
    const below = shape.secs.filter((x) => x.g === sec.g - 1 && s.down[x.i] >= 0 && overlaps(x, sec));
    if (below.length) (g = sec.g - 1), (f = Math.min(...below.map((x) => s.down[x.i])));
  }
  return { g, f };
}

/**
 * The part that falls from floor f of segment g as one mass, toppling in direction a (degrees):
 * { g, f, a, dir: [dx, dz], perp, hinge: [x, y, z] (the middle of the leading edge at the failed
 * floor), H (height of what falls), depth (along dir) and width (across) of its main body, base (curb) }.
 */
export function toppleOf(shape, e) {
  const seg = shape.segs[e.g];
  const a = e.a * D2R;
  const dir = [Math.cos(a), Math.sin(a)];
  const y = seg.y[e.f];
  // The body: the tier that holds most of the height (a tower on its podium, Deco setbacks).
  let body = seg, best = -1;
  for (const sg of shape.segs) {
    if (sg.g < e.g) continue;
    const hh = sg.y[sg.floors] - Math.max(sg.y[0], y);
    if (hh > best) (best = hh), (body = sg);
  }
  const Wx = body.x2 - body.x1, Wz = body.z2 - body.z1;
  const RX = seg.x2 - seg.x1, RZ = seg.z2 - seg.z1;
  const reachAlong = (Math.abs(dir[0]) * RX + Math.abs(dir[1]) * RZ) / 2;
  const cx = (seg.x1 + seg.x2) / 2, cz = (seg.z1 + seg.z2) / 2;
  return {
    g: e.g, f: e.f, a: e.a, seed: e.s, key: `${e.g}:${e.f}`, dir, perp: [-dir[1], dir[0]],
    hinge: [cx + dir[0] * reachAlong, y, cz + dir[1] * reachAlong],
    H: shape.top - y, depth: Math.abs(dir[0]) * Wx + Math.abs(dir[1]) * Wz, width: Math.abs(dir[1]) * Wx + Math.abs(dir[0]) * Wz,
    base: shape.base, reach: reachAlong, center: [cx, cz],
  };
}

/**
 * How slender the part that would tip is (toppleOf t: its main tier's own footprint, a tower on its
 * podium judged by the tower): { slender (height / the longer side), aspect (longer / shorter side),
 * squat (too fat to tip over at all: less slender than PATTERNS.tip, or longer than PATTERNS.tipAspect
 * times its width: a slab would fall on its long side like a domino) }.
 */
export function slenderOf(t) {
  const long = Math.max(t.depth, t.width), short = Math.max(1, Math.min(t.depth, t.width));
  const slender = t.H / Math.max(4, long), aspect = long / short;
  return { slender, aspect, squat: slender < PATTERNS.tip || aspect > PATTERNS.tipAspect };
}

/**
 * The body of a fall entry: what moves as one (the root segment's sections from floor fb = f + n up,
 * and the sections of the segments standing on it), the floors crushed under it (f .. fb - 1), its
 * hinges (lead: the middle of its leading bottom edge, trail: the trailing one, both at the body's
 * bottom yb) and sizes: H (height), depth (root footprint along dir), width, crushH (crushed height).
 * A peel's "body" is its sheet of façade: hinge at its foot on the outer face, dir out of the wall.
 */
const bodies = new WeakMap(); // shape -> Map(entry key -> body)
export function bodyOf(shape, e) {
  let per = bodies.get(shape);
  if (!per) bodies.set(shape, (per = new Map()));
  const key = `${e.g}|${e.f}|${e.a}|${e.n ?? 0}|${e.m === MODE.peel ? `p${e.q}|${e.k0}|${e.k1}` : ''}`;
  let B = per.get(key);
  if (B) return B;
  const seg = shape.segs[e.g];
  if (e.m === MODE.peel) {
    const sd = seg.sides[e.q];
    const u0 = sd.u[e.k0], u1 = sd.u[e.k1 + 1], y0 = seg.y[e.f], y1 = seg.y[Math.min(seg.floors, e.f + e.n)];
    const um = (u0 + u1) / 2;
    const lead = sidePoint(sd, um, y0, 0);
    B = { g: e.g, f: e.f, n: 0, fb: e.f, seg, sd, u0, u1, y0, yb: y0, H: y1 - y0, crushH: 0, dir: [sd.nrm[0], sd.nrm[1]], perp: [sd.dir[0], sd.dir[1]], lead, trail: sidePoint(sd, um, y0, -WALL_T), center: sidePoint(sd, um, y0, -WALL_T / 2), depth: WALL_T, width: u1 - u0, bodyDepth: WALL_T, base: shape.base, rootSecs: [], upperSecs: [], secs: new Set(), peel: true };
    per.set(key, B);
    return B;
  }
  const n = clamp(e.n | 0, 0, Math.max(0, seg.floors - e.f - (shape.segs.length > e.g + 1 ? 0 : 1)));
  const fb = e.f + n;
  const t = toppleOf(shape, e);
  const yb = seg.y[fb];
  const [cx, cz] = t.center;
  const rootSecs = shape.secs.filter((sec) => sec.g === e.g);
  const upperSecs = shape.secs.filter((sec) => sec.g > e.g && sec.x1 >= seg.x1 - 0.01 && sec.x2 <= seg.x2 + 0.01 && sec.z1 >= seg.z1 - 0.01 && sec.z2 <= seg.z2 + 0.01);
  B = {
    g: e.g, f: e.f, n, fb, seg, y0: seg.y[e.f], yb, H: shape.top - yb, crushH: yb - seg.y[e.f], dir: t.dir, perp: t.perp,
    lead: [t.hinge[0], yb, t.hinge[2]], trail: [cx - t.dir[0] * t.reach, yb, cz - t.dir[1] * t.reach], center: [cx, yb, cz],
    depth: 2 * t.reach, width: t.width, bodyDepth: t.depth, base: shape.base, rootSecs, upperSecs,
    secs: new Set([...rootSecs, ...upperSecs].map((sec) => sec.i)),
  };
  per.set(key, B);
  return B;
}

/**
 * The floor bands a fall entry comes down in (the browser's layers, the server's impacts): [{ key, g, f0,
 * f1, y0, y1, x1, z1, x2, z2, crush, secs }]; crushed floors one each, the body in bands of `band` floors;
 * a peel's sheet in bands of two floors.
 */
export function bodyBands(shape, e, band = bandOf(shape)) {
  const B = bodyOf(shape, e);
  const out = [];
  if (B.peel) {
    for (let f = e.f; f < e.f + e.n; f += 2) {
      const f1 = Math.min(e.f + e.n, f + 2);
      const a = sidePoint(B.sd, B.u0, 0, 0), b = sidePoint(B.sd, B.u1, 0, -WALL_T);
      out.push({ key: layerKey(e, 0, e.g, f, band), g: e.g, f0: f, f1, y0: B.seg.y[f], y1: B.seg.y[f1], x1: Math.min(a[0], b[0]), z1: Math.min(a[2], b[2]), x2: Math.max(a[0], b[0]), z2: Math.max(a[2], b[2]), crush: false, secs: [] });
    }
    return out;
  }
  const add = (secs, g, f0, f1, crush) => {
    if (f1 <= f0 || !secs.length) return;
    const seg = shape.segs[g];
    out.push({ key: layerKey(e, B.fb, g, f0, band), g, f0, f1, y0: seg.y[f0], y1: seg.y[f1], x1: Math.min(...secs.map((q) => q.x1)), z1: Math.min(...secs.map((q) => q.z1)), x2: Math.max(...secs.map((q) => q.x2)), z2: Math.max(...secs.map((q) => q.z2)), crush, secs });
  };
  for (let f = e.f; f < B.fb; f++) add(B.rootSecs, e.g, f, f + 1, true);
  for (let f = B.fb; f < B.seg.floors; f += band) add(B.rootSecs, e.g, f, Math.min(B.seg.floors, f + band), false);
  for (const sg of shape.segs) {
    if (sg.g <= e.g) continue;
    const secs = B.upperSecs.filter((q) => q.g === sg.g);
    for (let f = 0; f < sg.floors; f += band) add(secs, sg.g, f, Math.min(sg.floors, f + band), false);
  }
  return out;
}

/** Floors per band a building falls in (a few groups, each breaking up as it lands). */
export const bandOf = (shape) => Math.max(1, Math.ceil(Math.max(...shape.segs.map((sg) => sg.floors)) / 7));

/** The layer (bodyBands key) floor f of segment g falls in: e a body entry (fb its body's bottom floor) or a peel, or null (a pancake). */
export function layerKey(e, fb, g, f, band) {
  if (e?.m === MODE.peel) return `f${g}:${Math.floor((f - e.f) / 2)}`;
  if (!e || !owns(e)) return `p${g}:${Math.floor(f / band)}`;
  if (g === e.g && f < fb) return `c${g}:${f}`;
  return `b${g}:${Math.floor((g === e.g ? f - fb : f) / band)}`;
}

/**
 * How a fall entry moves (shared: the browser draws it, the server times impacts by it). Seconds from
 * when it starts to go. { body, W (warning: creaks, cracks, it gives a little), T (it lies flat / has
 * stopped), flat (ends lying on the ground), posed (stays where it stops), drop(t) (m the floors under it
 * are crushed by), theta(t) (radians it is tipped by), matrix(t) (the body's pose, column-major 4 x 4),
 * hingeAt(t) (the world point it turns about), final (posed: the matrix it stays at), tc0 / tc1 (the
 * crush), tTilt (it starts to tip), tOff (it leaves its stump), tStop (a lean or a hang stops), pancake
 * (it ends crushing itself on its heap: a top that sheared and drops) }.
 */
const motions = new WeakMap(); // shape -> Map(entry -> motion)
export function fallMotion(shape, e) {
  let per = motions.get(shape);
  if (!per) motions.set(shape, (per = new Map()));
  const key = entryOut(e).join(',');
  let mo = per.get(key);
  if (!mo) per.set(key, (mo = buildMotion(shape, e)));
  return mo;
}

function buildMotion(shape, e) {
  const B = bodyOf(shape, e);
  const g9 = 9.81;
  const m = e.m;
  const axis = [B.dir[1], 0, -B.dir[0]]; // +theta tips the top toward dir
  const curve = toppleCurve(B.H);
  const rubble = PATTERNS.rubble * B.n;
  const rr = rng(seedOf(e.s, 'motion'));
  // Released: it goes on from where it stood (the posed pose of the mode it came from).
  const P0 = e.r && POSED(e.r) ? fallMotion(shape, { ...e, m: e.r, r: 0 }).final : null;
  const th0 = P0 ? (e.q / 10) * D2R : 0;
  // Telegraphed 1-3 s ahead (dust, popping glass, creaks); a let-go body is already on its way.
  const W = P0 ? 0.6 : m === MODE.peel ? 0.6 : m === MODE.topple ? FALL.warn : m === MODE.lean || m === MODE.hang ? 1.4 : m === MODE.shear ? 1.1 : 1.2;
  const tilt = (e.q ?? 0) / 10; // degrees: slump / lean / hang / a shear that tips and drops
  const thF = POSED(m) ? tilt * D2R : 0;
  const trailing = m === MODE.slump || m === MODE.lean; // turns over its trailing edge (the leading side sinks)
  const tipDrop = m === MODE.shear && B.n > 0; // a sheared top tips, then drops through the floors under it
  // The crush: the floors under the body give way; the body comes down on their rubble (slower than free
  // fall: what it crushes holds it back). Bodies that turn over their trailing edge end with the leading
  // edge lowest, on the rubble above the failing floor.
  const D = P0 ? 0 : Math.max(0, B.crushH - rubble - (trailing ? B.depth * Math.sin(thF) : 0));
  const kc = m === MODE.slump ? 0.4 : m === MODE.crushTopple || m === MODE.hang ? 0.75 : 0.55;
  const give = D > 0 && !tipDrop ? Math.min(0.25, D) : 0;
  const tShear = tipDrop ? 1.2 + 0.04 * tilt : 0; // a sheared top tips before it drops
  const tc0 = W + tShear;
  const tc = D > give ? Math.sqrt((2 * (D - give)) / (g9 * kc)) : 0;
  const tc1 = tc0 + tc;
  const drop = (t) => (D <= 0 ? 0 : t < tc0 ? give * ease(0.45 * W, W, t) : Math.min(D, give + 0.5 * g9 * kc * (t - tc0) ** 2));
  // The slide (a sheared top sliding off).
  const S = m === MODE.shear && !B.n ? (e.q ?? 20) / 10 : 0;
  const ts = 0.6 + 0.15 * S;
  const slide = (t) => (S <= 0 || t <= W ? 0 : S * Math.min(1, ((t - W) / ts) ** 2));
  // The tilt.
  let tTilt = Infinity, tStop = Infinity;
  let theta = () => 0;
  let hingeRest = trailing ? B.trail : B.lead, rides = true; // the hinge rides down with the crush
  if (P0) {
    // Let go: it tips on over its leading edge, at the speed a falling rod has there.
    const c0 = curve.timeOf(th0);
    tTilt = W;
    theta = (t) => (t < W ? th0 : Math.min(Math.PI / 2, curve.theta(c0 + t - W)));
    hingeRest = null;
  } else if (m === MODE.topple) {
    tTilt = W;
    theta = (t) => (t < W ? FALL.lean * D2R * ease(0, W, t) : curve.theta(t - W));
  } else if (m === MODE.crushTopple || m === MODE.hang) {
    // Crushed, a beat (0.3-1 s: it hangs there), then it tips, slowly at first.
    tTilt = tc1 + 0.3 + 0.7 * rr();
    const lean = FALL.lean * D2R;
    if (m === MODE.crushTopple) theta = (t) => (t < tTilt ? lean * ease(tc1 - 0.2, tTilt, t) : curve.theta(t - tTilt));
    else {
      // Until it meets what holds it: a crunch, a small rebound, and it stays.
      const tc = curve.timeOf(thF);
      tStop = tTilt + tc;
      theta = (t) => {
        if (t < tTilt) return Math.min(thF, lean * ease(tc1 - 0.2, tTilt, t));
        if (t < tStop) return Math.min(thF, curve.theta(t - tTilt));
        const v = t - tStop;
        return thF * (1 - 0.025 * Math.sin(v * 12) * Math.exp(-v * 4));
      };
    }
  } else if (m === MODE.shear) {
    rides = false;
    if (tipDrop) {
      // Tips over the edge of the floor that failed, then the floors under it give way.
      tTilt = W;
      const th = tilt * D2R;
      theta = (t) => th * ease(W, W + tShear + 0.3, t);
    } else {
      tTilt = W + 0.45 * ts;
      theta = (t) => (t < tTilt ? 0 : curve.theta(t - tTilt) * ease(0, 0.35, t - tTilt));
    }
  } else if (m === MODE.peel) {
    // The wall pushed out by the blast: it leans out, then falls flat, ever faster.
    const c0 = curve.timeOf(9 * D2R);
    tTilt = W;
    theta = (t) => (t < W ? 2 * D2R * ease(0, W, t) : Math.max(2 * D2R, curve.theta(c0 + (t - W))));
  } else if (m === MODE.slump) {
    tTilt = tc0 + 0.3 * tc;
    tStop = tc1 + 0.5 + 0.8 * rr();
    theta = (t) => {
      const k = ease(tTilt, tStop, t);
      return thF * k + (t > tStop ? thF * 0.06 * Math.sin((t - tStop) * 9) * Math.exp(-(t - tStop) * 4) : 0);
    };
  } else if (m === MODE.lean) {
    // Over its trailing edge, ever faster (a rod falling), until it rests: a jolt, a small rebound.
    tTilt = tc0 + 0.15 * tc;
    const dur = 1.8 + 0.02 * B.H;
    tStop = tTilt + dur;
    theta = (t) => {
      if (t < tTilt) return 0;
      if (t < tStop) return thF * ((t - tTilt) / dur) ** 2;
      const v = t - tStop;
      return thF * (1 - 0.03 * Math.sin(v * 11) * Math.exp(-v * 5));
    };
  }
  const flat = !!P0 || FLAT(e) || m === MODE.peel;
  // Off its stump: a part that broke off higher up (or a sheared top) falls the rest of the way.
  const hingeY = (P0 ? M4.apply(P0, B.lead)[1] : hingeRest[1] - (rides ? D : 0)) - B.base;
  if (flat && hingeY > 0.05 && hingeY <= 2) {
    // Turning over its rubble a little above the ground: it ends tipped a little past flat, its top on the ground.
    const k = 1 + Math.atan(hingeY / Math.max(4, B.H)) / (Math.PI / 2), th1 = theta;
    theta = (t) => {
      const v = th1(t);
      return v > FALL.lean * D2R ? v * (1 + (k - 1) * smooth(0.5, 1.5, v)) : v;
    };
  }
  let tOff = Infinity;
  if (flat && hingeY > 2) {
    const off = (m === MODE.shear ? 28 : 40) * D2R;
    for (let t = tTilt; t < tTilt + 30; t += 0.01) if (theta(t) >= off) {
      tOff = t;
      break;
    }
  }
  const fall = (t) => (t <= tOff ? 0 : Math.min(hingeY, 0.5 * g9 * (t - tOff) ** 2));
  // The twist (slump: its yaw, stored; y in tenths of a degree).
  const psi = m === MODE.slump ? ((e.y ?? 0) / 10) * D2R : 0;
  const yaw = (t) => (psi ? psi * ease(tc0, tc1 + 0.5, t) : 0);
  const hingeAt = (t) => {
    if (P0) {
      const h = M4.apply(P0, B.lead);
      return [h[0], h[1] - fall(t), h[2]];
    }
    return [hingeRest[0], hingeRest[1] - (rides ? drop(t) : 0) - fall(t), hingeRest[2]];
  };
  const matrix = (t) => {
    let M = P0 ? P0.slice() : M4.id();
    const ps = yaw(t);
    if (ps) M = M4.mul(M4.about(B.center, 0, 1, 0, ps), M);
    const sl = slide(t);
    if (sl) M = M4.mul(M4.tr(B.dir[0] * sl, 0, B.dir[1] * sl), M);
    const th = theta(t) - (P0 ? th0 : 0);
    if (th) {
      // (about the hinge where it was: the crush's drop comes after, lowering the hinge with it)
      const H = P0 ? M4.apply(P0, B.lead) : hingeRest;
      M = M4.mul(M4.about(H, axis[0], axis[1], axis[2], th), M);
    }
    // The crush lowers everything (for a top that tipped first: after the tip).
    const dr = (rides || tipDrop ? drop(t) : 0) + fall(t);
    if (dr) M = M4.mul(M4.tr(0, -dr, 0), M);
    return M;
  };
  let T;
  if (flat) T = (P0 ? W + curve.T - curve.timeOf(th0) : m === MODE.peel ? W + curve.T - curve.timeOf(9 * D2R) : tTilt + curve.T) + (tOff < Infinity ? Math.sqrt((2 * hingeY) / g9) * 0.5 : 0);
  else if (POSED(m)) T = Math.max(tc1, tStop) + 0.8;
  else T = tc1 + 0.5;
  return { body: B, entry: e, W, T, flat, posed: POSED(m) && !P0, pancake: tipDrop, drop, theta, slide, matrix, hingeAt, D, tc0, tc1, tTilt, tStop, tOff, axis, final: POSED(m) && !P0 ? matrix(T + 6) : null, from: P0 };
}

/**
 * Where one-sided loss points, how one-sided it is, and the failure's place: { a (degrees, toward the
 * loss, within 15 degrees; 20 on a corner; anywhere when even), asym (0 even .. 1 one-sided), ax, az
 * (the loss's direction, east and south), hs (the failing floor's height share of the building), share
 * (of the segment's footprint down at once), slender (height / depth along the fall), H, damage }.
 */
export function failureOf(shape, s, g, f, roll = Math.random) {
  const seg = shape.segs[g];
  const cx = (seg.x1 + seg.x2) / 2, cz = (seg.z1 + seg.z2) / 2, hx = (seg.x2 - seg.x1) / 2, hz = (seg.z2 - seg.z1) / 2;
  let wx = 0, wz = 0, ww = 0;
  for (const sd of seg.sides) {
    for (let ff = Math.max(0, f - 1); ff <= Math.min(seg.floors - 1, f + 1); ff++) {
      const wf = ff === f ? 1 : 0.4;
      for (let k = 0; k < sd.nb; k++) {
        const i = sd.first + ff * sd.nb + k;
        let gone = 0;
        for (let c = 0; c < CELLS; c++) gone += s.cells[i * CELLS + c];
        if (!gone) continue;
        const [x, , z] = sidePoint(sd, (sd.u[k] + sd.u[k + 1]) / 2, 0, 0);
        const w = (gone / CELLS) * wf * (sd.u[k + 1] - sd.u[k]);
        wx += (w * (x - cx)) / hx;
        wz += (w * (z - cz)) / hz;
        ww += w;
      }
    }
  }
  let sx = 0, sz = 0, sw = 0, all = 0;
  for (const sec of shape.secs) {
    if (sec.g !== g) continue;
    const area = (sec.x2 - sec.x1) * (sec.z2 - sec.z1);
    all += area;
    if (s.down[sec.i] < 0 || s.down[sec.i] > f) continue;
    sx += (area * ((sec.x1 + sec.x2) / 2 - cx)) / hx;
    sz += (area * ((sec.z1 + sec.z2) / 2 - cz)) / hz;
    sw += area;
  }
  const ax = 0.7 * (ww ? wx / ww : 0) + 0.3 * (sw ? sx / sw : 0), az = 0.7 * (ww ? wz / ww : 0) + 0.3 * (sw ? sz / sw : 0);
  const asym = Math.min(1, Math.hypot(ax, az));
  const share = all ? sw / all : 0;
  const hs = (seg.y[f] - shape.base) / Math.max(1, shape.top - shape.base);
  const P = PATTERNS.damage;
  const diag = Math.atan2(Math.abs(az), Math.abs(ax)) / D2R; // 0 (east-west) .. 90 (north-south)
  const damage = hs >= P.high ? 'high' : hs >= P.mid || share < P.partial ? 'partial' : asym < P.side ? 'even' : diag > 25 && diag < 65 ? 'corner' : 'side';
  // Toward the damage (players learn: hit the street side and it falls into the street).
  const jitter = (roll() - 0.5) * 2 * (damage === 'corner' ? 20 : 15);
  const a = asym > 0.08 ? Math.atan2(az, ax) / D2R + jitter : roll() * 360;
  const t = toppleOf(shape, { g, f, a, s: 0 });
  return { a: ((Math.round(a) % 360) + 360) % 360, asym, ax, az, hs, share, ...slenderOf(t), H: t.H, damage };
}

/**
 * The first standing building in the fall path of a body (direction a): obstacles [{ x1, z1, x2, z2,
 * top (m, world), structure? }] (the server's: the city's other buildings that stand). { o, gap (m from
 * the leading face), top } or null.
 */
function inPath(B, obstacles, reach) {
  if (!obstacles?.length) return null;
  const near = obstacles.filter((o) => {
    const dx = Math.max(o.x1 - B.lead[0], 0, B.lead[0] - o.x2), dz = Math.max(o.z1 - B.lead[2], 0, B.lead[2] - o.z2);
    return Math.hypot(dx, dz) < reach + B.width;
  });
  if (!near.length) return null;
  // Something is in the way when the middle of the fall path runs into it, or both its sides do (a corner
  // grazing a building beside it, as a slightly slanted fall does, is not).
  const inside = (x, z) => near.find((o) => x >= o.x1 && x <= o.x2 && z >= o.z1 && z <= o.z2);
  for (let d = 0.2; d <= reach; d += 0.5) {
    const at = (c) => inside(B.lead[0] + B.dir[0] * d + B.perp[0] * c * B.width, B.lead[2] + B.dir[1] * d + B.perp[1] * c * B.width);
    const o = at(0) ?? (at(-0.3) && at(0.3) ? at(-0.3) : null);
    if (o) return { o, gap: d, top: o.top };
  }
  return null;
}

/** Floors a stuck lean of tilt th (radians) needs crushed under it (1..3), or 0 when it cannot. */
function crushFor(B, seg, f, th) {
  for (let n = 1; n <= 3; n++) {
    if (f + n > seg.floors - 1) break;
    const crushH = seg.y[f + n] - seg.y[f];
    if (crushH - PATTERNS.rubble * n >= B.depth * Math.sin(th) + 0.3) return n;
  }
  return 0;
}

/**
 * The tilt (radians) at which a body tipping over its leading edge (on the rubble of the n floors it
 * crushes, as a hang moves) first meets what stands in front of it, so the two visibly touch: its leading
 * face swept down from upright half a degree at a time until a point of it reaches one of boxes ([x1, z1,
 * x2, z2, y0, y1]: what stands around, tier by tier, as high as it still stands). null when nothing is met
 * by PATTERNS.neighbour.maxTilt (then it does not hang).
 */
function hangContact(shape, e, boxes) {
  const B = bodyOf(shape, e);
  const D = Math.max(0, B.crushH - PATTERNS.rubble * B.n);
  const axis = [B.dir[1], 0, -B.dir[0]];
  const pts = [];
  for (let i = 2; i <= 12; i++) for (const c of [-0.5, -0.25, 0, 0.25, 0.5]) pts.push([B.lead[0] + B.perp[0] * c * B.width, B.yb + ((shape.top - B.yb) * i) / 12, B.lead[2] + B.perp[1] * c * B.width]);
  const near = boxes.filter((b) => Math.max(b[0] - B.lead[0], B.lead[0] - b[2], b[1] - B.lead[2], B.lead[2] - b[3]) < B.H + B.width);
  if (!near.length) return null;
  for (let deg = 1; deg <= PATTERNS.neighbour.maxTilt; deg += 0.5) {
    const M = M4.mul(M4.tr(0, -D, 0), M4.about(B.lead, axis[0], axis[1], axis[2], deg * D2R));
    for (const q of pts) {
      const p = M4.apply(M, q);
      for (const b of near) if (p[0] > b[0] - 0.2 && p[0] < b[2] + 0.2 && p[2] > b[1] - 0.2 && p[2] < b[3] + 0.2 && p[1] > b[4] && p[1] < b[5] + 0.2) return Math.max(2, deg) * D2R;
    }
  }
  return null;
}

const [PC, SS, CT, TO, TS, LH, FP, TP] = [0, 1, 2, 3, 4, 5, 6, 7];
const TIP = [CT, TO, TS, LH];

/** The table row (PATTERNS) for a structure, height band and damage. */
function rowOf(st, band, damage) {
  const P = PATTERNS;
  const s2 = band === 'tall' && st === 'masonry' ? 'steel' : st;
  if (damage === 'high') return (P.high[band]?.[s2] ?? P.high.mid[s2]).slice();
  if (damage === 'partial') return P.partial[s2].slice();
  const base = P.side[`${band}/${s2}`] ?? P.side[`mid/${s2}`];
  const mul = damage === 'corner' ? P.corner : damage === 'even' ? P.even : null;
  return mul ? base.map((v, i) => v * mul[i]) : base.slice();
}

/**
 * The weights (PATTERNS.order) for a part coming down from floor f of segment g, and what decides them:
 * { w, info }. env (the server's): { obstacles (standing buildings around), history ([{ at (ms), m, x, z,
 * tilt? }]: what came down in this world lately), now (ms) }; peeled: a peel there before.
 */
export function patternWeights(shape, s, g, f, strength = STRENGTH_DEFAULT, roll = Math.random, env = null, peeled = false) {
  const T = tuning(strength);
  const fo = failureOf(shape, s, g, f, roll);
  const st = structureOf(shape.b), hb = heightBand(shape.b.floors ?? 0);
  const P = PATTERNS;
  const w = rowOf(st, hb, fo.damage);
  w.push(0); // TP (tiltPancake)
  const seg = shape.segs[g];
  const upperFloors = shape.segs.filter((sg) => sg.g > g).reduce((n, sg) => n + sg.floors, 0);
  const above = seg.floors - f + upperFloors; // floors from the failure up
  const B = bodyOf(shape, { g, f, a: fo.a, n: 1 });
  const move = (from, to) => ((w[to] += w[from]), (w[from] = 0));
  const info = { ...fo, structure: st, band: hb, contact: null, hit: null, peel: null };
  // What the shape allows.
  if (fo.H < 8 || above < 3) for (const i of TIP) move(i, PC);
  if (above < 4 || f + 1 > seg.floors - 1) move(CT, TO);
  if (fo.hs > 0.35 || above < 3 || f + 1 > seg.floors - 1) move(SS, PC);
  if (fo.hs < 0.3) move(TS, CT);
  const slideOff = above <= P.shear.slideFloors;
  if (!slideOff && f < 2) move(TS, PC);
  info.peel = peelOf(shape, s, g, f, fo);
  if (!info.peel) move(FP, PC);
  // Only a tall, slender part tips over (slenderOf: its height at least P.tip x its longer side, and near
  // square: a tower, a setback tier, a tower on its podium); a fat one or a slab never does as a whole: it comes down in place, a medium or tall one leaning a
  // little first (tiltPancake), a low one straight down. A medium or tall one hit on one side often leans
  // a little before it pancakes too.
  if (info.squat) for (const i of [CT, TO, LH]) move(i, hb === 'low' ? PC : TP);
  const tps = P.tiltPancake.share[hb] ?? 0;
  if (tps && P.tiltPancake.damage.includes(fo.damage)) (w[TP] += w[PC] * tps), (w[PC] *= 1 - tps);
  if (fo.slender >= P.slenderBoost[0]) w[CT] *= P.slenderBoost[1];
  if (st === 'masonry') w[TO] *= 0.1; // masonry never tips whole: it falls apart
  if (st === 'concrete' && shape.b.floors >= 8 && shape.b.floors <= 16) (w[CT] *= 1.3), (w[TO] *= 1.3);
  if (fo.asym > 0.75 && (fo.damage === 'side' || fo.damage === 'corner')) (w[CT] *= 1.3), (w[LH] *= 1.3);
  // A neighbour in the way. Right against one nearly as tall (a party wall): nothing tips past it, it
  // comes down on itself. Across a gap: one at least half as tall (not masonry) holds a hang (often), a
  // lower one is fallen on; nothing in reach: a lean is a stuck lean.
  const hit = env?.obstacles ? inPath(B, env.obstacles, Math.max(6, B.H * P.neighbour.reach)) : null;
  info.hit = hit;
  const rel = hit ? (hit.top - seg.y[f]) / Math.max(1, B.H) : 0;
  if (hit && hit.gap < P.neighbour.gap) {
    if (rel >= P.neighbour.blocks) (move(LH, SS), move(TO, PC), move(CT, PC), move(TS, PC));
    else move(LH, CT);
  } else if (hit && rel >= P.neighbour.min && hit.o.structure !== 'masonry' && !info.squat) {
    const n = crushFloors(hb, seg, f, () => 0.5);
    const boxes = env.obstacles.flatMap((o) => o.boxes ?? [[o.x1, o.z1, o.x2, o.z2, -Infinity, o.top]]);
    const th = hangContact(shape, { g, f, a: fo.a, n, m: MODE.hang }, boxes);
    if (th) {
      info.contact = th;
      // Most of what would tip over hangs there; a lean picked hangs too.
      const over = (w[CT] + w[TO]) * P.neighbour.hang;
      w[CT] *= 1 - P.neighbour.hang;
      w[TO] *= 1 - P.neighbour.hang;
      w[LH] += over;
    } else move(LH, CT);
  } else if (hit) move(LH, CT); // a lower one (or masonry): it is fallen on
  else if (!crushFor(B, seg, f, 5 * D2R)) move(LH, PC);
  // How many go over. A slender medium or tall part hit on one side, or only part of it giving way
  // (P.over.damage), goes over P.over.share
  // of the time, of what comes down whole (peels aside), at the default strength; the world's strength
  // (tuning().topple) and tipFactor scale those odds; the tables keep the mix among what goes over (and
  // among what stays). Low buildings and other damage: the tables x calib.
  const target = P.over.share[hb];
  const overW = TIP.reduce((a, i) => a + w[i], 0), placeW = w[PC] + w[SS] + w[TP];
  const aimed = target !== undefined && P.over.damage.includes(fo.damage) && !info.squat && overW > 0 && placeW > 0;
  if (aimed) {
    const odds = (target / (1 - target)) * T.topple * P.tipFactor;
    for (const i of TIP) w[i] *= (odds * placeW) / overW;
  } else {
    for (const i of [CT, TO, LH]) w[i] *= P.tipFactor;
    for (const i of TIP) w[i] *= P.calib * T.topple;
  }
  w[FP] *= T.peel;
  if (peeled) w[FP] *= P.refail;
  // (the chance it goes over, of what comes down whole, before variety: what the server's history keeps
  // for the rolling correction below)
  const whole = w.reduce((a, x, i) => a + (i === FP ? 0 : x), 0);
  info.pOver = whole > 0 ? TIP.reduce((a, i) => a + w[i], 0) / whole : 0;
  // Variety: what came down lately (the server's history).
  const V = P.variety, H = env?.history;
  if (H?.length) {
    const now = env.now ?? Date.now();
    const at = B.center;
    const mi = { 1: TO, 2: CT, 5: TS, 4: LH, 7: LH };
    const overBefore = TIP.reduce((a, i) => a + w[i], 0);
    for (const h of H) {
      const i = mi[h.m];
      if (i === undefined || now - h.at > V.windowMs || Math.hypot(h.x - at[0], h.z - at[2]) > V.radius) continue;
      if (i !== LH || (h.tilt ?? 0) >= 15) w[i] *= V.repeat;
    }
    const came = H.filter((h) => h.m !== MODE.peel);
    if (V.toppleEvery > 0 && came.slice(-V.toppleEvery).some((h) => h.m === MODE.topple)) w[TO] = 0;
    // (where P.over decides, a pattern seen lately gives way to another one that goes over: as many go over)
    const overAfter = TIP.reduce((a, i) => a + w[i], 0);
    if (aimed && overAfter > 0 && overBefore > overAfter) for (const i of TIP) w[i] *= overBefore / overAfter;
    // The last few whole collapses went over more (or less) often than their chances (h.p, each one's
    // pOver; V.target for an old entry): the next one a little less (or more) likely to.
    const last = V.last > 0 ? came.slice(-V.last) : [];
    if (last.length >= 4) {
      const share = last.filter((h) => goesOver(h)).length / last.length;
      const want = last.reduce((a, h) => a + (Number.isFinite(h.p) ? h.p : V.target), 0) / last.length;
      const k2 = share < want - 0.1 ? V.low : share > want + 0.1 ? V.high : 1;
      for (const i of TIP) w[i] *= k2;
    }
  }
  return { w, info };
}

/** Floors a crushTopple / hang crushes first: by height band (PATTERNS.crush), within what the segment has. */
function crushFloors(band, seg, f, r) {
  const [lo, hi] = PATTERNS.crush[band] ?? PATTERNS.crush.mid;
  return clamp(lo + Math.floor(r() * (hi - lo + 1)), 1, Math.max(1, seg.floors - f - 2));
}

/** The façade a peel takes for a part failing from floor f of segment g: { q (side), k0, k1, n } or null (no outside wall there). */
function peelOf(shape, s, g, f, fo) {
  const seg = shape.segs[g];
  const failing = new Set(shape.secs.filter((sec) => sec.g === g && s.down[sec.i] >= 0 && s.down[sec.i] <= f).map((sec) => sec.i));
  let best = null;
  for (const sd of seg.sides) {
    let k0 = Infinity, k1 = -1, gone = 0;
    for (let k = 0; k < sd.nb; k++) {
      if (!failing.has(sd.sec[k])) continue;
      k0 = Math.min(k0, k), k1 = Math.max(k1, k);
      for (let ff = f; ff <= Math.min(seg.floors - 1, f + 1); ff++) {
        const i = sd.first + ff * sd.nb + k;
        for (let c = 0; c < CELLS; c++) gone += s.cells[i * CELLS + c];
      }
    }
    if (k1 < 0) continue;
    if (!best || gone > best.gone) best = { q: sd.si, k0, k1, gone };
  }
  if (!best || best.gone < CELLS) return null;
  // At most PATTERNS.peel.most peels per building; a new one takes façade not peeled yet (from the first
  // floor up from f where those bays still have their skin).
  if ((s.falls ?? []).filter((e) => e.m === MODE.peel).length >= PATTERNS.peel.most) return null;
  const sd = seg.sides[best.q];
  let f0 = f;
  const skinned = (ff) => {
    for (let k = best.k0; k <= best.k1; k++) if (!s.peeled?.[sd.first + ff * sd.nb + k]) return true;
    return false;
  };
  while (f0 < seg.floors && !skinned(f0)) f0++;
  if (f0 >= seg.floors) return null;
  return { q: best.q, k0: best.k0, k1: best.k1, f: f0 };
}

/**
 * The pattern a part coming down from floor f of segment g falls in, and its parameters: a fall entry
 * without its seed { g, f, m, a, n, q, y, k0, k1 }. env: { obstacles, history, now } (the server's).
 */
export function pickPattern(shape, s, g, f, strength = STRENGTH_DEFAULT, r = Math.random, env = null, peeled = false) {
  const { w, info } = patternWeights(shape, s, g, f, strength, r, env, peeled);
  if (env?.noPeel) w[FP] = 0;
  const sum = w.reduce((a, b) => a + b, 0);
  let x = r() * sum, k = 0;
  while (k < w.length - 1 && x >= w[k]) (x -= w[k]), k++;
  if (!(sum > 0)) k = PC; // nothing left (every pattern ruled out): it comes down in place
  const seg = shape.segs[g];
  const P = PATTERNS;
  const between = ([lo, hi]) => lo + r() * (hi - lo);
  const sign = r() < 0.5 ? -1 : 1;
  const tiers = (list) => {
    let u = r();
    for (const [share, lo, hi] of list) if ((u -= share) <= 0) return lo + r() * (hi - lo);
    return list[list.length - 1][2];
  };
  const e = { g, f, m: MODE.pancake, a: info.a, n: 0, q: 0, y: 0, r: 0, k0: 0, k1: 0 };
  const maxN = seg.floors - f - 1;
  if (k === TP) {
    // Leans a little toward the damage as its base gives way, then comes straight down.
    e.m = MODE.tiltPancake;
    e.q = Math.round(between(P.tiltPancake.tilt) * 10);
    e.y = Math.round(sign * between(P.twist.slump) * 10);
  } else if (k === CT || k === TO) {
    e.m = k === CT ? MODE.crushTopple : MODE.topple;
    if (k === CT) e.n = crushFloors(info.band, seg, f, r);
  } else if (k === SS) {
    e.m = MODE.slump;
    e.n = clamp(Math.round(between(P.slump.crush)), 1, Math.max(1, maxN - 2));
    const B = bodyOf(shape, { ...e });
    // Its tilt within what the crushed floors leave room for (even damage: barely).
    const room = Math.asin(clamp((B.crushH - P.rubble * e.n - 0.3) / B.depth, 0, 1)) / D2R;
    const want = info.damage === 'even' ? 1 + r() * 2 : tiers(P.slump.tilt);
    e.q = Math.round(Math.min(room, want) * 10);
    e.y = Math.round(sign * between(P.twist.slump) * 10);
  } else if (k === LH) {
    if (info.contact) {
      // Hangs on the neighbour in front of it.
      e.m = MODE.hang;
      e.n = crushFloors(info.band, seg, f, () => 0.5);
      e.q = Math.round((info.contact / D2R) * 10);
    } else {
      const B = bodyOf(shape, { ...e, n: 1 });
      let th = tiers(P.lean.tilt) * D2R;
      let n = crushFor(B, seg, f, th);
      if (!n) {
        // Not that far: as far as two floors' crush allows.
        const c2 = Math.min(2, maxN);
        th = Math.asin(clamp((seg.y[f + c2] - seg.y[f] - P.rubble * c2 - 0.3) / B.depth, 0, 1));
        n = th >= 4 * D2R ? c2 : 0;
      }
      if (n) Object.assign(e, { m: MODE.lean, n, q: Math.round((th / D2R) * 10) });
    }
  } else if (k === TS) {
    e.m = MODE.shear;
    const above = seg.floors - f + shape.segs.filter((sg) => sg.g > g).reduce((a, sg) => a + sg.floors, 0);
    if (!info.squat && above <= P.shear.slideFloors && (f < 2 || r() < P.shear.slideShare)) e.q = Math.round(between(P.shear.slide) * 10);
    else if (f >= 1) {
      // Tips (a squat top only a little), then drops through the floors under it (f: the lowest of them).
      const n = clamp(Math.round(between(P.shear.crush)), 1, f);
      e.f = f - n;
      e.n = n;
      e.q = Math.round(between(info.squat ? P.shear.squatTilt : P.shear.tilt) * 10);
    } else e.m = MODE.pancake;
  } else if (k === FP && info.peel) {
    e.m = MODE.peel;
    const sd = seg.sides[info.peel.q];
    e.f = info.peel.f;
    e.q = info.peel.q;
    e.a = ((Math.round(Math.atan2(sd.nrm[1], sd.nrm[0]) / D2R) % 360) + 360) % 360;
    // Widen it by a bay each way; up the façade: the whole of a low or masonry one, else 3-8 floors.
    e.k0 = Math.max(0, info.peel.k0 - (r() < 0.6 ? 1 : 0));
    e.k1 = Math.min(sd.nb - 1, info.peel.k1 + (r() < 0.6 ? 1 : 0));
    const rest = seg.floors - e.f;
    e.n = info.band === 'low' || info.structure === 'masonry' ? Math.min(rest, P.peel.whole) : Math.min(rest, Math.round(between(P.peel.floors)));
  }
  if (e.m === MODE.pancake) e.y = Math.round(sign * between(P.twist.pancake) * 10);
  Object.defineProperty(e, 'info', { value: { ...info, picked: P.order[k] }, enumerable: false, configurable: true });
  return e;
}

/** Marks the panels of the peels of a state (s.peeled: panel -> 1 + the peel's index in s.falls). */
function markPeels(shape, s) {
  s.peeled = null;
  (s.falls ?? []).forEach((e, idx) => {
    if (e.m !== MODE.peel) return;
    s.peeled ??= new Uint16Array(shape.n);
    const sd = shape.segs[e.g].sides[e.q];
    for (let f = e.f; f < e.f + e.n; f++) for (let k = e.k0; k <= e.k1; k++) s.peeled[sd.first + f * sd.nb + k] = idx + 1;
  });
}

/** A peel's cells go (all of its panels: their skin falls away). Returns the panels it took. */
function applyPeel(shape, s, e) {
  const sd = shape.segs[e.g].sides[e.q];
  const panels = [];
  for (let f = e.f; f < e.f + e.n; f++) {
    for (let k = e.k0; k <= e.k1; k++) {
      const i = sd.first + f * sd.nb + k;
      for (let c = 0; c < CELLS; c++) (s.cells[i * CELLS + c] = 1), s.hp.delete(i * CELLS + c);
      s.glass[i] = 1;
      panels.push(i);
    }
  }
  refreshHoles(shape, s, panels);
  markPeels(shape, s);
  return panels;
}

/**
 * A further hit where a façade peeled (cells gone now around it, cells: their indices; or a blast that
 * reached into the peeled zone itself, peels: the indices in s.falls of those peels, blastBuilding's
 * out.peels): what stood behind it gives way after all (the sections of the peeled bays, down from its
 * floor), so chooseFalls picks again (a peel less likely: PATTERNS.refail). Returns those sections, or null.
 */
export function settlePeels(shape, s, cells, peels = null) {
  if ((!cells?.length && !peels?.length) || !(s.falls ?? []).some((e) => e.m === MODE.peel)) return null;
  const out = [];
  for (const [idx, e] of s.falls.entries()) {
    if (e.m !== MODE.peel) continue;
    const seg = shape.segs[e.g], sd = seg.sides[e.q];
    const secs = new Set();
    for (let k = e.k0; k <= e.k1; k++) secs.add(sd.sec[k]);
    if ([...secs].every((i) => s.down[i] >= 0 && s.down[i] <= e.f)) continue;
    // A blast into the peeled zone, or a fresh cell on that segment around the peeled floors, near the
    // peeled bays (any side of those sections).
    const near = peels?.includes(idx) || (cells ?? []).some((ci) => {
      const panel = (ci / CELLS) | 0;
      if (panel < seg.first || panel >= seg.first + seg.count) return false;
      for (const s2 of seg.sides) {
        if (panel < s2.first || panel >= s2.first + s2.nb * seg.floors) continue;
        const f = Math.floor((panel - s2.first) / s2.nb), k = (panel - s2.first) % s2.nb;
        return f >= e.f - 1 && f <= e.f + e.n && secs.has(s2.sec[k]);
      }
      return false;
    });
    if (!near) continue;
    for (const i of secs) if (s.down[i] < 0 || s.down[i] > e.f) (s.down[i] = e.f), out.push(i);
  }
  if (out.length) invalidate(s);
  return out.length ? out : null;
}

/**
 * After settle(): how each part that came down now falls (s.falls gets an entry per new heap group,
 * deterministic from seed: the server's event seed and the building). A body pattern brings the whole
 * segment down from that floor and what stands on it. Under a posed body (slump, lean, hang) only
 * pancakes (its stump giving way lets it go: releaseBodies). A peel takes back the collapse of this event
 * (only the façade falls), and what still fails without it is chosen again. down0: s.down before
 * settle(). env: { obstacles, history, now } (the server's). Returns the new entries.
 */
export function chooseFalls(shape, s, down0, seed, strength = STRENGTH_DEFAULT, env = null) {
  s.falls ??= [];
  const len0 = s.falls.length;
  let out = [];
  for (let pass = 0; pass < 3; pass++) {
    invalidate(s);
    const known = new Set(s.falls.filter((e) => e.m !== MODE.peel).map((e) => `${e.g}:${e.f}`));
    const fresh = (sec) => s.down[sec.i] >= 0 && (down0[sec.i] < 0 || s.down[sec.i] < down0[sec.i]);
    const groups = new Map();
    for (const sec of shape.secs) {
      if (!fresh(sec)) continue;
      const { g, f } = groupOf(shape, s, sec);
      const key = `${g}:${f}`;
      if (!known.has(key) && !groups.has(key)) groups.set(key, { g, f });
    }
    let again = false;
    for (const [key, { g, f }] of [...groups].sort((p, q) => p[1].g - q[1].g || p[1].f - q[1].f)) {
      // Taken into an earlier body of this call: nothing of its own left.
      if (!shape.secs.some((sec) => fresh(sec) && groupOf(shape, s, sec).g === g && groupOf(shape, s, sec).f === f)) continue;
      const r = rng(seedOf(seed >>> 0, key, 'fall', pass));
      const under = s.falls.some((e) => isPosed(e) && e.g === g && f < e.f);
      const peeled = s.falls.some((e) => e.m === MODE.peel && e.g === g && f >= e.f - 1 && f <= e.f + e.n);
      const pick = under ? { g, f, m: MODE.pancake, a: failureOf(shape, s, g, f, r).a, n: 0, q: 0, y: 0, r: 0 } : pickPattern(shape, s, g, f, strength, r, pass === 2 ? { ...env, noPeel: true } : env, peeled);
      const e = { g: pick.g, f: pick.f, m: pick.m, a: pick.a, s: Math.floor(r() * 4294967296) >>> 0, n: pick.n, q: pick.q, y: pick.y, r: 0, k0: pick.k0 ?? 0, k1: pick.k1 ?? 0 };
      if (pick.info) Object.defineProperty(e, 'info', { value: pick.info, enumerable: false });
      if (e.m === MODE.peel) {
        // Only the skin falls: this event's collapse is taken back (the peels of this call stay), the façade
        // goes, and what still fails without it comes down as chosen again.
        const peels = out.filter((x) => x.m === MODE.peel);
        s.down.set(down0);
        s.falls.length = len0;
        s.falls.push(...peels, e);
        out = [...peels, e];
        applyPeel(shape, s, e);
        settle(shape, s, strength);
        again = true;
        break;
      }
      if (BODY(e.m)) {
        // The part above the failure goes as one: the rest of the segment from there, and what stands on it.
        const root = shape.segs[g];
        for (const sec of shape.secs) {
          if (sec.g === g) {
            if (s.down[sec.i] < 0 || s.down[sec.i] > e.f) s.down[sec.i] = e.f;
          } else if (sec.g > g && sec.x1 >= root.x1 - 0.01 && sec.x2 <= root.x2 + 0.01 && sec.z1 >= root.z1 - 0.01 && sec.z2 <= root.z2 + 0.01) s.down[sec.i] = 0;
        }
      }
      s.falls.push(e);
      known.add(`${e.g}:${e.f}`);
      out.push(e);
      invalidate(s);
    }
    if (!again) break;
  }
  invalidate(s);
  return out;
}

/**
 * Posed bodies (slump, lean, hang) let go: enough of a body's own walls gone on a floor (tuning().fail),
 * its stump giving way under it (a section of its segment down from lower than its floor), or (gone(e):
 * the server's) what it hangs on coming down. A lean or a hang topples on from where it stands; a slump
 * hit on its low side often does too (its table's CT and TO x 3 against PC), else it pancakes the rest of
 * the way (entry m changes, r = the posed mode). Returns the entries let go.
 */
export function releaseBodies(shape, s, strength = STRENGTH_DEFAULT, gone = null) {
  const T = tuning(strength);
  const out = [];
  for (const e of s.falls ?? []) {
    if (!POSED(e.m)) continue;
    const B = bodyOf(shape, e);
    let why = null;
    for (const sec of B.rootSecs) if (s.down[sec.i] >= 0 && s.down[sec.i] < e.f) why = 'stump';
    if (!why) {
      for (const sec of [...B.rootSecs, ...B.upperSecs]) {
        const seg = shape.segs[sec.g];
        for (let f = sec.g === e.g ? B.fb : 0; f < seg.floors && !why; f++) if (sectionLoss(shape, s, sec, f) >= T.fail) why = 'body';
        if (why) break;
      }
    }
    if (!why && gone?.(e, B)) why = 'support';
    if (!why) continue;
    let m = MODE.topple;
    // A hang slides down along what it leans on; one too fat to tip over (a slab) comes down in place.
    if (e.m === MODE.hang || slenderOf(toppleOf(shape, e)).squat) m = MODE.pancake;
    else if (e.m === MODE.slump) {
      const row = rowOf(structureOf(shape.b), heightBand(shape.b.floors ?? 0), 'side');
      const over = (row[CT] + row[TO] * (structureOf(shape.b) === 'masonry' ? 0.1 : 1)) * 3 * PATTERNS.tipFactor;
      m = rng(seedOf(e.s, 'release'))() * (over + row[PC]) < over ? MODE.topple : MODE.pancake;
    }
    e.r = e.m;
    e.m = m;
    Object.defineProperty(e, 'why', { value: why, enumerable: false, configurable: true });
    out.push(e);
  }
  if (out.length) invalidate(s);
  return out;
}

/** Derived shapes of a state (heaps, strips, posed bodies) made again on next use. */
function invalidate(s) {
  s.heaps = s.strips = s.posed = null;
}

/**
 * The posed bodies of a state (slumps, leans and hangs standing where they stopped): { list: [{ e, body,
 * M (its matrix), Minv, plane: [a, b, c] (its bottom: y = a + b x + c z) }], from: per section the floor
 * from which it is posed (-1), idx: per section its body }.
 */
export function posedOf(shape, s) {
  if (s.posed) return s.posed;
  const from = new Int16Array(shape.nsec).fill(-1), idx = new Int16Array(shape.nsec).fill(-1);
  const list = [];
  for (const e of s.falls ?? []) {
    if (!POSED(e.m)) continue;
    const mo = fallMotion(shape, e);
    const B = mo.body;
    const M = mo.final;
    const p = [[B.seg.x1, B.yb, B.seg.z1], [B.seg.x2, B.yb, B.seg.z1], [B.seg.x1, B.yb, B.seg.z2]].map((q) => M4.apply(M, q));
    // The plane through the three moved corners of its bottom.
    const ux = p[1][0] - p[0][0], uy = p[1][1] - p[0][1], uz = p[1][2] - p[0][2], vx = p[2][0] - p[0][0], vy = p[2][1] - p[0][1], vz = p[2][2] - p[0][2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const b = -nx / ny, c = -nz / ny, a = p[0][1] - b * p[0][0] - c * p[0][2];
    const k = list.length;
    list.push({ e, body: B, M, Minv: M4.inv(M), plane: [a, b, c] });
    for (const sec of B.rootSecs) if (s.down[sec.i] === e.f) (from[sec.i] = B.fb), (idx[sec.i] = k);
    for (const sec of B.upperSecs) if (s.down[sec.i] === 0) (from[sec.i] = 0), (idx[sec.i] = k);
  }
  s.posed = { list, from, idx };
  return s.posed;
}

/** The posed body floor f of section index sec stands in (moved), or null. */
export function posedAt(shape, s, sec, f) {
  const P = posedOf(shape, s);
  const f0 = P.from[sec];
  return f0 >= 0 && f >= f0 ? P.list[P.idx[sec]] : null;
}

/**
 * Where the floor bands of a part that falls over land (the server's impacts; the browser breaks them
 * up by the same test): [{ t (s from when it starts to go), key, g, f0, f1, h0, h1 (m along the fall
 * line from its hinge then), c0, c1 (across), hinge, y (lowest corner) }]. surfaceAt(x, z): the
 * ground, or the roof of what stands there.
 */
export function landingsOf(shape, e, surfaceAt, band = bandOf(shape)) {
  const mo = fallMotion(shape, e);
  if (!mo.flat) return [];
  const B = mo.body;
  const bands = bodyBands(shape, e, band).filter((b) => !b.crush);
  const corners = bands.map((b) => [[b.x1, b.y0, b.z1], [b.x2, b.y0, b.z1], [b.x2, b.y0, b.z2], [b.x1, b.y0, b.z2], [b.x1, b.y1, b.z1], [b.x2, b.y1, b.z1], [b.x2, b.y1, b.z2], [b.x1, b.y1, b.z2]]);
  const out = [];
  const left = new Set(bands.map((_, i) => i));
  const end = mo.T + 1.5;
  const near = B.peel ? 0.3 : 2; // corners nearer the hinge turn on it
  const record = (i, t, M, H) => {
    let h0 = Infinity, h1 = -Infinity, c0 = Infinity, c1 = -Infinity, y = Infinity;
    for (const q of corners[i]) {
      const p = M4.apply(M, q);
      const dx = p[0] - H[0], dz = p[2] - H[2];
      const hd = dx * B.dir[0] + dz * B.dir[1], cc = dx * B.perp[0] + dz * B.perp[1];
      h0 = Math.min(h0, hd), h1 = Math.max(h1, hd), c0 = Math.min(c0, cc), c1 = Math.max(c1, cc), y = Math.min(y, p[1]);
    }
    out.push({ t, key: bands[i].key, g: bands[i].g, f0: bands[i].f0, f1: bands[i].f1, h0, h1, c0, c1, hinge: H, y });
    left.delete(i);
  };
  for (let t = mo.tTilt; t <= end && left.size; t += 1 / 30) {
    const M = mo.matrix(t), H = mo.hingeAt(t);
    // Turning on rubble a little above the ground: it lies there when it is down to the hinge.
    const low = H[1] - B.base < 2.5 ? H[1] + 0.35 : -Infinity;
    for (const i of [...left]) {
      for (const q of corners[i]) {
        const p = M4.apply(M, q);
        if ((p[0] - H[0]) * B.dir[0] + (p[2] - H[2]) * B.dir[1] < near) continue;
        if (p[1] < Math.max(surfaceAt(p[0], p[2]) + 0.3, low)) {
          record(i, t, M, H);
          break;
        }
      }
    }
  }
  for (const i of [...left]) record(i, end, mo.matrix(end), mo.hingeAt(end));
  return out.sort((a, b) => a.t - b.t);
}

/**
 * How a part turns over its foot (seconds from when it starts to tip): a rod tipping over, slow at first
 * and ever faster (about three quarters of the time in the first 45 degrees), flat after T (longer for
 * taller ones: 12 floors about 5 s, 30 floors about 8 s). { T, theta(t) -> radians (FALL.lean at 0, 90
 * degrees at T), timeOf(theta) }. The server times the impacts with it.
 */
const curves = new Map();
export function toppleCurve(H) {
  const key = Math.round(clamp(H, 5, 400));
  let c = curves.get(key);
  if (c) return c;
  const T = clamp(2.2 + key / 16, 3, 10);
  const th0 = FALL.lean * D2R;
  const pts = [[0, th0]];
  let th = th0, w = 0, t = 0;
  const dt = 0.002;
  while (th < Math.PI / 2 && t < 60) {
    w += Math.sin(th) * dt;
    th += w * dt;
    t += dt;
    pts.push([t, Math.min(th, Math.PI / 2)]);
  }
  // The shape of that motion (k = 1) stretched to last T.
  const N = 96, table = new Float64Array(N + 1);
  for (let i = 0, j = 0; i <= N; i++) {
    const tt = (i / N) * t;
    while (j < pts.length - 2 && pts[j + 1][0] < tt) j++;
    const [t0, a0] = pts[j], [t1, a1] = pts[j + 1] ?? pts[j];
    table[i] = a0 + (t1 > t0 ? ((a1 - a0) * (tt - t0)) / (t1 - t0) : 0);
  }
  c = {
    T,
    theta(tt) {
      const x = clamp(tt / T, 0, 1) * N, i = Math.min(N - 1, Math.floor(x));
      return table[i] + (table[i + 1] - table[i]) * (x - i);
    },
    timeOf(theta) {
      if (theta <= table[0]) return 0;
      for (let i = 0; i < N; i++) if (table[i + 1] >= theta) return ((i + (theta - table[i]) / Math.max(1e-9, table[i + 1] - table[i])) / N) * T;
      return T;
    },
  };
  curves.set(key, c);
  return c;
}

/**
 * The low strips of rubble a toppled part leaves along its fall line, for good: [{ key, x, z (start,
 * at the hinge), y (the city's ground), dir, perp, len, w, h, seed }]. stripHeight(st, a, c, cap) gives
 * its height above the ground there, a along and c across (cap: lower, e.g. on the roadway).
 */
export function stripsOf(shape, s) {
  if (s.strips) return s.strips;
  const out = [];
  if (!FALL.strip) return (s.strips = out);
  for (const e of s.falls ?? []) {
    if (!FLAT(e)) continue;
    const t = toppleOf(shape, e);
    out.push({
      key: t.key, x: t.hinge[0] + t.dir[0] * 1.5, z: t.hinge[2] + t.dir[1] * 1.5, y: shape.base - CURB_H, dir: t.dir, perp: t.perp,
      len: Math.max(6, t.H * 0.85), w: Math.max(5, t.width * 0.75), h: clamp(0.3 + t.H / 250, 0.35, 0.7), seed: e.s,
    });
  }
  s.strips = out;
  return out;
}

/** A strip's height above the ground, a meters along and c across (0 outside); cap: the most it may be there. */
export function stripHeight(st, a, c, cap = Infinity) {
  const ends = Math.min(1, a / 3, (st.len - a) / 6);
  const side = Math.min(1, (st.w / 2 - Math.abs(c)) / 2.2);
  if (ends <= 0 || side <= 0) return 0;
  return Math.min(cap, st.h) * Math.min(ends, side) ** 0.7;
}

/**
 * Hull points of a strip, piece by piece (about 6 m long): [[x, y, z, ...]]. capAt(x, z): the most it may
 * rise there (roadway); groundAt(x, z): the ground under it (sidewalks, the terrain past the city).
 */
export function stripHulls(st, capAt = null, groundAt = null) {
  const out = [];
  const n = Math.max(1, Math.ceil(st.len / 6));
  const P = (a, c, h) => {
    const x = st.x + st.dir[0] * a + st.perp[0] * c, z = st.z + st.dir[1] * a + st.perp[1] * c;
    return [x, (groundAt ? groundAt(x, z) : st.y + CURB_H) + h, z];
  };
  for (let i = 0; i < n; i++) {
    const a0 = (st.len * i) / n, a1 = (st.len * (i + 1)) / n;
    const pts = [];
    for (const a of [a0, a1]) for (const c of [-st.w / 2, st.w / 2]) pts.push(...P(a, c, -0.25));
    for (const a of [a0 + 0.01, (a0 + a1) / 2, a1 - 0.01]) {
      for (const c of [-(st.w / 2 - 2.2), 0, st.w / 2 - 2.2]) {
        const [x, , z] = P(a, c, 0);
        pts.push(...P(a, c, Math.max(0.05, stripHeight(st, a, c, capAt ? capAt(x, z) : Infinity) - 0.05)));
      }
    }
    out.push(pts);
  }
  return out;
}

/** Counts for the record: cells standing / all, panels with broken glass. */
export function tally(shape, s) {
  let up = 0, glass = 0;
  eachPanel(shape, (seg, sd, f, k, i) => {
    if (s.glass[i]) glass++;
    if (isDown(s, sd.sec[k], f) && !posedAt(shape, s, sd.sec[k], f)) return;
    for (let c = 0; c < CELLS; c++) if (!s.cells[i * CELLS + c]) up++;
  });
  return { up, glass, all: shape.n * CELLS };
}

/** Anything to show at all (a record whose state is all intact draws the plain building). */
export function damaged(s) {
  return s.down.some((f) => f >= 0) || s.cells.some((v) => v) || s.glass.some((v) => v);
}

/** Whether every section of the ground segment is down from the ground: only a heap is left (not a slumped or leaning body standing on it). */
export function flattened(shape, s) {
  return shape.secs.every((sec) => sec.g > 0 || s.down[sec.i] === 0) && !(s.falls ?? []).some((e) => POSED(e.m));
}

// ---- shapes that follow: rubble piles, heaps, colliders --------------------------------------------------

/**
 * Rubble at the foot of the walls under the cells that went, one pile per bay column:
 * [{ seg, sd, k, x, z, y, along: [dx, dz], out: [nx, nz], w, d, h, n }] (h tall, d out from the wall,
 * n: how many panels' worth of wall it holds).
 */
export function rubblePiles(shape, s) {
  const out = [];
  for (const seg of shape.segs) {
    for (const sd of seg.sides) {
      for (let k = 0; k < sd.nb; k++) {
        let area = 0;
        const bw = sd.u[k + 1] - sd.u[k];
        for (let f = 0; f < seg.floors; f++) {
          if (isDown(s, sd.sec[k], f)) break;
          const i = sd.first + f * sd.nb + k;
          let gone = 0;
          for (let c = 0; c < CELLS; c++) gone += s.cells[i * CELLS + c];
          if (gone) area += (gone / CELLS) * bw * (seg.y[f + 1] - seg.y[f]) * (f === 0 ? 1 : 0.85);
        }
        if (area < 0.3) continue;
        const n = area / (bw * FLOOR_H);
        const volume = area * WALL_T * 0.9;
        const w = bw * 1.05, d = Math.min(4.5, 1.1 + 0.5 * n);
        const h = Math.min(2.6, (2 * volume) / (w * d));
        const [x, , z] = sidePoint(sd, (sd.u[k] + sd.u[k + 1]) / 2, 0, 0);
        out.push({ seg: seg.g, sd: sd.name, k, x, z, y: seg.y[0], along: sd.dir, out: sd.nrm, w, d, h, n });
      }
    }
  }
  return out;
}

/**
 * The heaps of what came down: sections down from the same floor of a segment share one (tower
 * sections over a fallen podium section land in the podium's). [{ key, y, ground, secs: [section], fell: [section] (with those towers),
 * rects: [{ x1, z1, x2, z2, ext: { n, s, e, w } (sides that slope: open to the outside) }], h (cap),
 * x1, z1, x2, z2 (bounds) }]. heapHeight(heap, x, z) gives its surface (height above y).
 */
export function heapsOf(shape, s) {
  if (s.heaps) return s.heaps;
  const groups = new Map();
  for (const sec of shape.secs) {
    const f = s.down[sec.i];
    if (f < 0) continue;
    const { g, f: ff } = groupOf(shape, s, sec);
    const key = `${g}:${ff}`;
    if (!groups.has(key)) groups.set(key, { key, g, f: ff, secs: [], extra: [] });
    if (g === sec.g) groups.get(key).secs.push(sec);
    else groups.get(key).extra.push(sec);
  }
  const out = [];
  for (const grp of groups.values()) {
    if (!grp.secs.length) {
      grp.secs = grp.extra.splice(0);
      grp.g = grp.secs[0].g;
    }
    const seg = shape.segs[grp.g];
    const y = seg.y[grp.f];
    const ground = grp.g === 0 && grp.f === 0;
    // A body that moved as one: what fell over leaves only a share of its rubble at its foot, spilt
    // toward where it fell (with all of the floors crushed under it); a posed one (slump, lean) only the
    // floors crushed under it, filling the wedge under its bottom.
    const own = s.falls?.find((e) => owns(e) && e.g === grp.g && e.f === grp.f) ?? null;
    const tp = own && FLAT(own) ? own : null;
    const posed = own && POSED(own.m) ? posedOf(shape, s).list.find((pb) => pb.e === own) ?? null : null;
    const tdir = tp ? [Math.cos((tp.a * Math.PI) / 180), Math.sin((tp.a * Math.PI) / 180)] : null;
    const spill = ground ? 3 : 0;
    const spillOf = (side) => (!tdir ? spill : spill * (side === 'e' ? 0.4 + Math.max(0, tdir[0]) * 1.2 : side === 'w' ? 0.4 + Math.max(0, -tdir[0]) * 1.2 : side === 's' ? 0.4 + Math.max(0, tdir[1]) * 1.2 : 0.4 + Math.max(0, -tdir[1]) * 1.2));
    let volume = 0;
    const top = (sec) => shape.segs[sec.g].y[shape.segs[sec.g].floors];
    for (const sec of grp.secs) volume += (sec.x2 - sec.x1) * (sec.z2 - sec.z1) * (top(sec) - y) * 0.16;
    for (const sec of grp.extra) volume += (sec.x2 - sec.x1) * (sec.z2 - sec.z1) * (top(sec) - shape.segs[sec.g].y[0]) * 0.16;
    if (own && (tp || posed)) {
      const B = bodyOf(shape, own);
      let crush = 0;
      for (const sec of grp.secs) if (sec.g === own.g) crush += (sec.x2 - sec.x1) * (sec.z2 - sec.z1) * (B.yb - y) * 0.16;
      volume = posed ? crush : crush + (volume - crush) * FALL.keep;
    }
    const inGroup = new Set(grp.secs.map((x) => x.i));
    const rects = [], edges = [];
    for (const sec of grp.secs) {
      const r = { x1: sec.x1 - (sec.ext.w ? spillOf('w') : 0), x2: sec.x2 + (sec.ext.e ? spillOf('e') : 0), z1: sec.z1 - (sec.ext.n ? spillOf('n') : 0), z2: sec.z2 + (sec.ext.s ? spillOf('s') : 0) };
      rects.push(r);
      // Open edges: the outside (the rubble runs out at HEAP_SLOPE) and what still stands (it leans on it, steeper).
      const segG = shape.segs[sec.g];
      for (const [dir, dx, dz, a, b] of [['w', -1, 0, [r.x1, r.z1], [r.x1, r.z2]], ['e', 1, 0, [r.x2, r.z1], [r.x2, r.z2]], ['n', 0, -1, [r.x1, r.z1], [r.x2, r.z1]], ['s', 0, 1, [r.x1, r.z2], [r.x2, r.z2]]]) {
        if (sec.ext[dir]) edges.push({ a, b, k: 1 });
        else if (!inGroup.has(segG.sec0 + (sec.ix + dx) * segG.nsz + (sec.iz + dz))) edges.push({ a, b, k: 2.2 });
      }
    }
    const hp = {
      key: grp.key, y, ground, topple: tp, body: own, secs: grp.secs.map((x) => x.i), fell: [...grp.secs, ...grp.extra].map((x) => x.i), rects, edges, h: 16,
      x1: Math.min(...rects.map((r) => r.x1)), z1: Math.min(...rects.map((r) => r.z1)), x2: Math.max(...rects.map((r) => r.x2)), z2: Math.max(...rects.map((r) => r.z2)),
    };
    if (posed && (own.m === MODE.slump || own.m === MODE.lean)) {
      // Up to the body's bottom under it (a wedge under a lean), a low spill of rubble round it.
      const sg = shape.segs[grp.g];
      hp.plane = posed.plane;
      hp.foot = { x1: sg.x1, z1: sg.z1, x2: sg.x2, z2: sg.z2 };
      hp.h = Math.max(0.6, ...[[sg.x1, sg.z1], [sg.x2, sg.z1], [sg.x1, sg.z2], [sg.x2, sg.z2]].map(([x, z]) => posed.plane[0] + posed.plane[1] * x + posed.plane[2] * z - y));
      out.push(hp);
      continue;
    }
    // The cap height that holds the volume (on a coarse grid; what does not fit under the slopes is lost in the dust).
    const N = 16, W = hp.x2 - hp.x1, D = hp.z2 - hp.z1, cellA = (W / N) * (D / N);
    const free = [];
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) free.push(heapHeight(hp, hp.x1 + (W * (j + 0.5)) / N, hp.z1 + (D * (i + 0.5)) / N));
    const vol = (h) => free.reduce((v, x) => v + Math.min(h, x), 0) * cellA;
    let lo = 0, hi = 16;
    for (let it = 0; it < 18; it++) {
      const m = (lo + hi) / 2;
      if (vol(m) < volume) lo = m;
      else hi = m;
    }
    hp.h = Math.max(0.6, Math.min(lo, 16));
    out.push(hp);
  }
  s.heaps = out;
  return out;
}

/** A heap's surface above its y at (x, z) (0 outside it): up from its open edges at HEAP_SLOPE (steeper against what stands), flat at h. */
export function heapHeight(hp, x, z) {
  if (!hp.rects.some((r) => x >= r.x1 && x <= r.x2 && z >= r.z1 && z <= r.z2)) return 0;
  let e = Infinity;
  for (const { a, b, k } of hp.edges) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1), 0, 1);
    e = Math.min(e, Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t) * k);
  }
  const h = Math.min(hp.h, (e + 0.15) * HEAP_SLOPE);
  if (!hp.plane) return h;
  const f = hp.foot;
  if (x >= f.x1 && x <= f.x2 && z >= f.z1 && z <= f.z2) return Math.max(0.05, Math.min(h, hp.plane[0] + hp.plane[1] * x + hp.plane[2] * z - hp.y - 0.04));
  return Math.min(h, 2);
}

/** Rubble pile wedge as hull points (wall foot to d out, h tall at the wall). */
export function pileHull(p) {
  const pts = [];
  const at = (u, d, y) => pts.push(p.x + p.along[0] * u + p.out[0] * d, y, p.z + p.along[1] * u + p.out[1] * d);
  for (const u of [-p.w / 2, p.w / 2]) {
    at(u, -0.4, p.y);
    at(u, -0.4, p.y + p.h);
    at(u, 0.15, p.y + p.h);
    at(u, p.d, p.y);
  }
  return pts;
}

/** Hull points of a heap over one of its rects (its surface sampled on a 4 x 4 grid). */
export function heapHull(hp, r) {
  const pts = [];
  for (const [x, z] of [[r.x1, r.z1], [r.x2, r.z1], [r.x2, r.z2], [r.x1, r.z2]]) pts.push(x, hp.y - 0.2, z);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const x = r.x1 + ((r.x2 - r.x1) * j) / 3, z = r.z1 + ((r.z2 - r.z1) * i) / 3;
      pts.push(x, hp.y + Math.max(0.05, heapHeight(hp, Math.min(r.x2 - 0.01, Math.max(r.x1 + 0.01, x)), Math.min(r.z2 - 0.01, Math.max(r.z1 + 0.01, z)))), z);
    }
  }
  return pts;
}

/**
 * Colliders of a damaged building (physics.js): boxes [x1, y1, z1, x2, y2, z2] and { hull: [x, y, z, ...] }.
 * Per section: floors whose walls are open (cells gone, or a fallen neighbour) are hollow (slab, walls
 * with gaps where cells are gone, walk in); the others stay solid blocks; what came down is a heap;
 * piles lie at the foot of the walls; a toppled part's strip of rubble along its fall line (capAt(x, z):
 * the most it may rise there, the roadway; groundAt(x, z): the ground under it). null: the plain box of an
 * intact building will do.
 */
export function colliderShapes(shape, s, { capAt = null, groundAt = null } = {}) {
  if (!s.down.some((f) => f >= 0) && !s.cells.some((v) => v)) return null;
  const out = [];
  const box = (a, b) => out.push([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])]);
  for (const sec of shape.secs) {
    const seg = shape.segs[sec.g];
    const ground = (f) => (f === 0 && seg.g === 0 ? 0.2 : 0);
    let solidFrom = -1;
    const flush = (to) => {
      if (solidFrom < 0) return;
      box([sec.x1, seg.y[solidFrom] - ground(solidFrom), sec.z1], [sec.x2, seg.y[to], sec.z2]);
      solidFrom = -1;
    };
    let f = 0;
    for (; f < seg.floors; f++) {
      if (isDown(s, sec.i, f)) break;
      if (!sectionOpen(shape, s, sec, f)) {
        if (solidFrom < 0) solidFrom = f;
        continue;
      }
      flush(f);
      const y0 = seg.y[f], y1 = seg.y[f + 1];
      box([sec.x1, y0 - (ground(f) || SLAB_T), sec.z1], [sec.x2, y0, sec.z2]);
      const up = f + 1 < seg.floors && !isDown(s, sec.i, f + 1);
      if (!up || sectionOpen(shape, s, sec, f + 1)) {
        if (!(f + 1 < seg.floors && isDown(s, sec.i, f + 1))) box([sec.x1, y1 - SLAB_T, sec.z1], [sec.x2, y1, sec.z2]);
      }
      // Walls: per cell column, the runs of standing rows; neighbouring columns with the same runs merged.
      for (const [si, k] of sec.bays) {
        const sd = seg.sides[si];
        const i = sd.first + f * sd.nb + k;
        let prev = null, from = 0;
        const emit = (runs, u0, u1) => {
          for (const [ra, rb] of runs) box(sidePoint(sd, u0, y0 + ((y1 - y0) * ra) / CV, 0), sidePoint(sd, u1, y0 + ((y1 - y0) * rb) / CV, -WALL_T));
        };
        for (let col = 0; col <= CU; col++) {
          let runs = null;
          if (col < CU) {
            runs = [];
            let r0 = -1;
            for (let row = 0; row <= CV; row++) {
              const up = row < CV && !s.cells[i * CELLS + row * CU + col];
              if (up && r0 < 0) r0 = row;
              if (!up && r0 >= 0) runs.push([r0, row]), (r0 = -1);
            }
          }
          const key = runs && runs.map((r) => r.join('-')).join(',');
          if (prev !== null && key !== prev.key) {
            const du = (sd.u[k + 1] - sd.u[k]) / CU;
            emit(prev.runs, sd.u[k] + du * from, sd.u[k] + du * col);
            prev = null;
          }
          if (runs && !prev) (prev = { key, runs }), (from = col);
        }
      }
    }
    flush(f);
    // A body standing where it slumped or leans: one solid block per section, moved with it.
    const pb = f < seg.floors ? posedAt(shape, s, sec.i, Math.max(f, posedOf(shape, s).from[sec.i])) : null;
    if (pb) {
      const f0 = Math.max(f, posedOf(shape, s).from[sec.i]), y0 = seg.y[f0], y1 = seg.y[seg.floors];
      const hull = [];
      for (const x of [sec.x1, sec.x2]) for (const y of [y0, y1]) for (const z of [sec.z1, sec.z2]) hull.push(...M4.apply(pb.M, [x, y, z]));
      out.push({ hull });
    }
  }
  for (const hp of heapsOf(shape, s)) for (const r of hp.rects) out.push({ hull: heapHull(hp, r) });
  for (const p of rubblePiles(shape, s)) if (p.h > 0.25) out.push({ hull: pileHull(p) });
  for (const st of stripsOf(shape, s)) for (const hull of stripHulls(st, capAt, groundAt)) out.push({ hull });
  return out;
}
