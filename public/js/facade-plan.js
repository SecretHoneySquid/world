// Where a building's kit pieces go: tiers (Art Deco setbacks, a tower on its podium), floor lines,
// window bays per side and the openings of every floor. Plain data and functions, shared by the
// browser (facade.js builds the pieces on it) and the server (destruct-building.js lays the damage
// grid over the same bays and floors, so holes and collapses follow the facade). No three.js.
//
// A plan: { style, kit, base, top, segs: [seg], crown }
//   seg = { type: 'masonry' | 'curtain' | 'photo', tower (curtain / photo), upper (no ground floor:
//           a setback tier), lobby (curtain tower with a glass lobby), x1, z1, x2, z2, floors, f0 (the
//           building's floor index of its first floor), y: [floor lines..., top], win, ground,
//           balconies, kit, sides: [side] }
//   side = { name, ax, az, dir, nrm, L, exposed (faces a street, or rises above its neighbours),
//            party (a blank party wall against the neighbour), u: [bay edges], centers, nb }
// Deterministic from the layout building alone (a hash of its key for per-building variation).

import { FLOOR_H, GROUND_FLOOR_H, CURB_H } from './city-layout.js';
import { BUILDING_STYLES, WINDOW_TYPES, kitOf } from './city-styles.js';

export const TOWER_BAY = 3.2; // panel width on curtain-wall towers
export const LOBBY_H = 2 * FLOOR_H; // glass lobby of a curtain tower without a podium: its first two floors
export const PODIUM_FLOORS = 3;
export const PODIUM_INSET = 5;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A number in [0, 1) from a string and a salt (FNV-1a + a mix): per-building variation without random draws. */
export function hashUnit(str, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

// The four sides: u runs from (ax, az) along dir, nrm points out (facade.js frames them the same way).
function sideFrames(x1, z1, x2, z2) {
  return [
    { name: 's', ax: x1, az: z2, dir: [1, 0], nrm: [0, 1], L: x2 - x1 },
    { name: 'n', ax: x2, az: z1, dir: [-1, 0], nrm: [0, -1], L: x2 - x1 },
    { name: 'e', ax: x2, az: z2, dir: [0, -1], nrm: [1, 0], L: z2 - z1 },
    { name: 'w', ax: x1, az: z1, dir: [0, 1], nrm: [-1, 0], L: z2 - z1 },
  ];
}

/** Window bays: n windows `spacing` apart, centered; the end bays take the margins. */
export function windowBays(L, spacing) {
  const n = Math.max(1, Math.floor((L - 1.2) / spacing));
  const margin = (L - n * spacing) / 2;
  const u = [0];
  for (let k = 1; k < n; k++) u.push(margin + spacing * k);
  u.push(L);
  return { u, centers: Array.from({ length: n }, (_, k) => margin + spacing * (k + 0.5)), spacing, margin };
}

// ---- massing: tiers, setbacks, towers on podiums -------------------------------------------------
// Every tier is a box inside the one under it (destruct-building.js brings down what stands on a
// tier), set back from it on some sides: Deco wedding cakes, towers pushed to a corner of their
// podium, stepped glass towers, penthouse floors, rear wings lower than the street front (from the
// air an L or a U), a tower on a wide block. Insets are [w, n, e, s] in m from the tier below.

const SIDES = ['w', 'n', 'e', 's'];
const MIN_TIER = 9; // m: no tier narrower than this

/** The box of a tier inset from (x1, z1, x2, z2) by ins [w, n, e, s] (null when too small). */
function insetBox(box, ins) {
  const out = { x1: box.x1 + ins[0], z1: box.z1 + ins[1], x2: box.x2 - ins[2], z2: box.z2 - ins[3] };
  return out.x2 - out.x1 >= MIN_TIER && out.z2 - out.z1 >= MIN_TIER ? out : null;
}

/** Insets of a stepped tier: all sides, two adjacent ones or one, by about `by` m (varied per side). */
function stepInsets(b, salt, by) {
  const h = hashUnit(b.key, salt), h2 = hashUnit(b.key, salt + 1);
  const r = (k) => Math.round(by * (0.8 + 0.45 * hashUnit(b.key, salt + 2 + k)) * 2) / 2;
  if (h < 0.45) return [r(0), r(1), r(2), r(3)];
  const s0 = Math.floor(h2 * 4);
  if (h < 0.8) return SIDES.map((_, k) => (k === s0 || k === (s0 + 1) % 4 ? r(k) * 1.3 : 0));
  return SIDES.map((_, k) => (k === s0 ? r(k) * 1.8 : k === (s0 + 2) % 4 ? r(k) * 0.5 : 0));
}

/** Masonry tiers from the ground up: [{ box, floors }]. */
function masonryTiers(b, kit) {
  const floors = b.floors;
  const lot = { x1: b.x1, z1: b.z1, x2: b.x2, z2: b.z2 };
  const w = b.x2 - b.x1, d = b.z2 - b.z1, m = Math.min(w, d);
  const one = [{ box: lot, floors }];
  const h1 = hashUnit(b.key, 1), h2 = hashUnit(b.key, 2), h3 = hashUnit(b.key, 3);
  if (kit.setbacks) {
    // Art Deco: wedding-cake setbacks, the street faces stepped evenly, the rear a little deeper.
    if (floors < 12 || m < 22) return one;
    const three = floors >= 22 && m >= 32;
    const k1 = clamp(Math.round(floors * (0.48 + 0.18 * h1)), 6, floors - 4);
    const k2 = three ? clamp(Math.round(floors * (0.78 + 0.1 * h2)), k1 + 3, floors - 2) : floors;
    const i1 = clamp(Math.round(m * 0.16), 4, 7);
    const i2 = clamp(Math.round(m * 0.12), 4, 6);
    const rear = (i) => SIDES.map((s) => (b.exposed?.[s] === false ? i + Math.round(h3 * 3) : i));
    const t1 = insetBox(lot, rear(i1));
    if (!t1) return one;
    const tiers = [{ box: lot, floors: k1 }, { box: t1, floors: k2 - k1 }];
    const t2 = three ? insetBox(t1, rear(i2)) : null;
    if (t2 && t2.x2 - t2.x1 >= 12 && t2.z2 - t2.z1 >= 12) tiers.push({ box: t2, floors: floors - k2 });
    else tiers[1].floors = floors - k1;
    return tiers;
  }
  if (kit.type !== 'masonry') return one;
  // A wide block with a tower on it: a few floors over the whole lot, the rest pushed to one side.
  if (m >= 40 && floors >= 10 && h3 < 0.55) {
    const k = clamp(Math.round(3 + h1 * 4), 2, floors - 4);
    const tw = clamp(w * (0.45 + 0.2 * h2), 16, w - 6), td = clamp(d * (0.45 + 0.2 * hashUnit(b.key, 4)), 16, d - 6);
    const fx = [0.5, 0.15, 0.85, 0.3, 0.7][Math.floor(hashUnit(b.key, 7) * 5)], fz = [0.5, 0.15, 0.85, 0.3, 0.7][Math.floor(hashUnit(b.key, 8) * 5)];
    const ox = clamp((w - tw) * fx, 2.5, w - tw - 2.5), oz = clamp((d - td) * fz, 2.5, d - td - 2.5);
    const top = { x1: b.x1 + ox, z1: b.z1 + oz, x2: b.x1 + ox + tw, z2: b.z1 + oz + td };
    return [{ box: lot, floors: k }, { box: top, floors: floors - k }];
  }
  // A rear wing lower than the street front: the upper floors step back from the sides that face no street.
  const rearSides = SIDES.filter((s) => b.exposed?.[s] === false);
  if (floors >= 5 && rearSides.length && rearSides.length < 4 && m >= 16 && h3 < 0.72) {
    const k = clamp(Math.round(floors * (0.3 + 0.35 * h1)), 2, floors - 2);
    const ins = SIDES.map((s) => (rearSides.includes(s) ? Math.round(((s === 'w' || s === 'e' ? w : d) * (0.3 + 0.2 * h2)) * 2) / 2 : 0));
    const top = insetBox(lot, ins);
    if (top) {
      const tiers = [{ box: lot, floors: k }, { box: top, floors: floors - k }];
      // ...and a penthouse on the front block now and then.
      const pent = floors - k >= 6 && hashUnit(b.key, 9) < 0.4 ? insetBox(top, SIDES.map((s) => (rearSides.includes(s) ? 0 : 2.5))) : null;
      if (pent) (tiers[1].floors -= 2), tiers.push({ box: pent, floors: 2 });
      return tiers;
    }
  }
  // Penthouse floors set back from the street (taller buildings).
  if (floors >= 8 && m >= 16 && h3 < 0.9) {
    const top = insetBox(lot, SIDES.map((s) => (b.exposed?.[s] === false ? 0 : 2.5 + Math.round(h2 * 2))));
    if (top) return [{ box: lot, floors: floors - 2 }, { box: top, floors: 2 }];
  }
  return one;
}

/** Curtain-wall tower tiers on its footprint: [{ box, floors }] (stepped glass towers). */
function towerTiers(b, box, floors) {
  const w = box.x2 - box.x1, d = box.z2 - box.z1, m = Math.min(w, d);
  const h = hashUnit(b.key, 11), h2 = hashUnit(b.key, 12);
  const n = floors >= 24 && m >= 26 ? (h < 0.3 ? 1 : h < 0.72 ? 2 : 3) : floors >= 14 && m >= 20 ? (h < 0.5 ? 1 : 2) : 1;
  if (n === 1) return [{ box, floors }];
  const cuts = n === 2 ? [Math.round(floors * (0.55 + 0.25 * h2))] : [Math.round(floors * (0.4 + 0.15 * h2)), Math.round(floors * (0.72 + 0.14 * hashUnit(b.key, 13)))];
  const tiers = [];
  let at = 0, cur = box;
  for (let i = 0; i <= cuts.length; i++) {
    const end = i < cuts.length ? clamp(cuts[i], at + 3, floors - 3) : floors;
    tiers.push({ box: cur, floors: end - at });
    at = end;
    if (i === cuts.length) break;
    const next = insetBox(cur, stepInsets(b, 20 + i * 7, clamp(m * 0.12, 2.5, 5)));
    if (!next) {
      tiers[tiers.length - 1].floors += floors - at;
      break;
    }
    cur = next;
  }
  return tiers;
}

/** A tower's footprint on its podium: slender, pushed toward a side or a corner of the lot. */
function towerOnPodium(b) {
  const w = b.x2 - b.x1, d = b.z2 - b.z1;
  const tw = clamp(w * (0.5 + 0.28 * hashUnit(b.key, 14)), 16, w - 2 * PODIUM_INSET + 4);
  const td = clamp(d * (0.5 + 0.28 * hashUnit(b.key, 15)), 16, d - 2 * PODIUM_INSET + 4);
  const fx = [0.5, 0.2, 0.8, 0.35, 0.65][Math.floor(hashUnit(b.key, 16) * 5)], fz = [0.5, 0.2, 0.8, 0.35, 0.65][Math.floor(hashUnit(b.key, 17) * 5)];
  const ox = clamp((w - tw) * fx, 3, w - tw - 3), oz = clamp((d - td) * fz, 3, d - td - 3);
  return { x1: b.x1 + ox, z1: b.z1 + oz, x2: b.x1 + ox + tw, z2: b.z1 + oz + td };
}

/**
 * A building's windows: the style's type or one of its alternatives (windowSet). (Sizes stay the
 * type's: every distinct window is an instanced shape of its own, a draw call near the camera.)
 */
function windowsOf(b, style) {
  if (b.windows && WINDOW_TYPES[b.windows]) return WINDOW_TYPES[b.windows];
  const set = style.windowSet ?? [style.windows];
  return WINDOW_TYPES[set[Math.floor(hashUnit(b.key, 5) * set.length)]] ?? WINDOW_TYPES[style.windows] ?? WINDOW_TYPES.classic;
}

function masonrySeg(b, style, kit, x1, z1, x2, z2, y0, floors, { upper = false, f0 = 0, total = floors, exposedAll = false } = {}) {
  const win = windowsOf(b, style);
  const y = [y0];
  for (let f = 1; f <= floors; f++) y.push(y0 + (upper ? 0 : GROUND_FLOOR_H - FLOOR_H) + f * FLOOR_H);
  const exposed = exposedAll ? { s: true, n: true, e: true, w: true } : b.exposed ?? { s: true, n: true, e: true, w: true };
  const partyWalls = b.district === 'historic' || b.district === 'deco';
  const sides = sideFrames(x1, z1, x2, z2).map((sd) => {
    const bays = windowBays(sd.L, win.spacing);
    const ex = !!exposed[sd.name];
    // A party wall is blank as high as its neighbour reaches (cover: m above the curb), windowed above.
    const cover = ex ? 0 : partyWalls ? b.cover?.[sd.name] ?? 1e9 : 0;
    return { ...sd, u: bays.u, centers: bays.centers, nb: bays.u.length - 1, exposed: ex, party: !ex && partyWalls, cover };
  });
  return {
    type: 'masonry', tower: false, upper, lobby: false, x1, z1, x2, z2, floors, f0, total, y, sides, win, kit,
    ground: b.ground ?? style.ground, balconies: !!(b.balconies ?? style.balconies), awnings: !!(b.awnings ?? style.awnings),
  };
}

function towerSeg(b, kit, ty, x1, z1, x2, z2, lobby, floors = b.floors, f0 = 0) {
  const y = [];
  for (let f = 0; f <= floors; f++) y.push(ty + f * FLOOR_H);
  const sides = sideFrames(x1, z1, x2, z2).map((sd) => {
    const n = Math.max(1, Math.round(sd.L / TOWER_BAY));
    const u = Array.from({ length: n + 1 }, (_, k) => (sd.L * k) / n);
    return { ...sd, u, centers: u.slice(0, -1).map((a, k) => (a + u[k + 1]) / 2), nb: n, exposed: true, party: false };
  });
  return { type: kit.type, tower: true, upper: f0 > 0, lobby, x1, z1, x2, z2, floors, f0, total: b.floors, y, sides, kit, win: null, ground: 'lobby', balconies: false, awnings: false };
}

/** The plan of a layout building (cityLayout's buildings) on a city whose ground is at y0. */
export function buildingPlan(b, y0 = 0) {
  const style = BUILDING_STYLES[b.style] ?? BUILDING_STYLES.brick_classic;
  const kit = kitOf(style);
  const base = y0 + CURB_H;
  const segs = [];
  let crown = null;
  if (kit.type === 'curtain' || kit.type === 'photo') {
    let box = { x1: b.x1, z1: b.z1, x2: b.x2, z2: b.z2 };
    let ty = base;
    if (b.podium) {
      const pod = { ...b, windows: 'grid', ground: 'lobby' };
      segs.push(masonrySeg(pod, BUILDING_STYLES.stone_grid_tower, kitOf(BUILDING_STYLES.stone_grid_tower), box.x1, box.z1, box.x2, box.z2, base, PODIUM_FLOORS));
      segs[0].podium = true;
      ty += GROUND_FLOOR_H + (PODIUM_FLOORS - 1) * FLOOR_H;
      box = towerOnPodium(b);
    }
    // Photo towers stay one box (their facade is one picture); curtain walls may step back.
    const tiers = kit.type === 'curtain' ? towerTiers(b, box, b.floors) : [{ box, floors: b.floors }];
    let f0 = 0;
    for (const t of tiers) {
      const s = towerSeg(b, kit, ty + f0 * FLOOR_H, t.box.x1, t.box.z1, t.box.x2, t.box.z2, !b.podium && f0 === 0, t.floors, f0);
      segs.push(s);
      f0 += t.floors;
    }
  } else {
    const tiers = masonryTiers(b, kit);
    let y = base, f0 = 0;
    tiers.forEach((t, i) => {
      const s = masonrySeg(b, style, kit, t.box.x1, t.box.z1, t.box.x2, t.box.z2, y, t.floors, { upper: i > 0, f0, total: b.floors, exposedAll: i > 0 });
      segs.push(s);
      y = s.y[s.floors];
      f0 += t.floors;
    });
    const last = segs[segs.length - 1];
    if (kit.crown && (tiers.length > 1 || b.floors >= 12)) crown = { type: kit.crown, x1: last.x1, z1: last.z1, x2: last.x2, z2: last.z2, y: last.y[last.floors] };
  }
  segs.forEach((s, g) => ((s.g = g), (s.base = base)));
  const last = segs[segs.length - 1];
  return { style, kit, base, top: last.y[last.floors], segs, crown };
}

/** The top floor of a masonry building, treated as an attic (smaller windows under a frieze). */
export const isAttic = (seg, f) => !!seg.kit?.attic && seg.total >= 4 && seg.f0 + f === seg.total - 1;

/** In the stone base: the ground floor, and the mezzanine above it with baseFloors 2. */
export const inBase = (seg, f) => !seg.upper && !seg.tower && f < (seg.kit?.baseFloors ?? 0);

/**
 * The window and door openings of floor f of a side: [{ u0, u1, y0, y1, kind }], kind 0 window,
 * 1 shop window, 2 lobby / glass door, 3 door, 4 rollup door. Curtain walls: the whole panel is glass.
 */
export function planOpenings(seg, sd, f) {
  if (seg.tower) return sd.u.slice(0, -1).map((u0, k) => ({ u0, u1: sd.u[k + 1], y0: seg.y[f], y1: seg.y[f + 1], kind: seg.lobby && f < 2 ? 2 : 0 }));
  const win = seg.win, s = win.spacing, base = seg.y[0];
  const kit = seg.kit ?? {};
  const pier = kit.piers === 1 ? kit.pierW : 0;
  const w = Math.min(win.w, s - 0.4 - pier);
  const out = [];
  if (f === 0 && !seg.upper) {
    if (!sd.exposed) return out;
    const gTop = seg.y[1];
    if (seg.ground === 'shops') {
      const pw = Math.max(0.55, kit.piers ? kit.pierW : 0.55);
      sd.centers.forEach((cu, k) => out.push(k % 3 === 1 && sd.centers.length > 2
        ? { u0: cu - (s - pw) / 2, u1: cu + (s - pw) / 2, y0: base + 0.02, y1: base + 3.3, kind: 2 }
        : { u0: cu - (s - pw) / 2, u1: cu + (s - pw) / 2, y0: base + 0.45, y1: base + 3.3, kind: 1 }));
    } else if (seg.ground === 'lobby') {
      const span = sd.L - 1.6, parts = Math.max(1, Math.ceil(span / 6)), pw = (span - (parts - 1) * 0.4) / parts;
      for (let k = 0; k < parts; k++) out.push({ u0: 0.8 + k * (pw + 0.4), u1: 0.8 + k * (pw + 0.4) + pw, y0: base + 0.15, y1: gTop - 0.7, kind: 2 });
    } else if (seg.ground === 'loading') {
      sd.centers.forEach((cu, k) => out.push(k % 2 === 0 && s > 3.4 ? { u0: cu - 1.6, u1: cu + 1.6, y0: base, y1: base + 3.4, kind: 4 } : { u0: cu - w / 2, u1: cu + w / 2, y0: base + 2.1, y1: base + 3.5, kind: 0 }));
    } else {
      const mid = Math.floor(sd.centers.length / 2);
      sd.centers.forEach((cu, k) => out.push(k === mid ? { u0: cu - 0.75, u1: cu + 0.75, y0: base, y1: base + 2.6, kind: 3 } : { u0: cu - w / 2, u1: cu + w / 2, y0: base + 1.2, y1: base + 1.2 + Math.min(win.h, 2.2), kind: 0 }));
    }
    return out;
  }
  const fy = seg.y[f], fh = seg.y[f + 1] - fy;
  if (!sd.exposed) {
    // Party walls stay blank as high as the neighbour reaches; alleys between free-standing buildings,
    // and party walls above the neighbour, get plain windows.
    if (f < 1 && !seg.upper) return out;
    if (sd.party && seg.y[f + 1] - seg.base <= sd.cover + 0.5) return out;
    for (const cu of sd.centers) out.push({ u0: cu - Math.min(w, 1.2) / 2, u1: cu + Math.min(w, 1.2) / 2, y0: fy + 0.95, y1: fy + 0.95 + Math.min(win.h, 1.5), kind: 0 });
    return out;
  }
  const attic = isAttic(seg, f);
  const door = seg.balconies && !attic;
  const hh = attic ? Math.min(win.h, 1.3) : door ? 2.45 : Math.min(win.h, fh - 0.75);
  const wb = attic ? fy + 0.75 : door ? fy + 0.05 : fy + (fh - hh) * 0.58;
  for (const cu of sd.centers) {
    if (win.pair && !door) {
      out.push({ u0: cu - win.pair / 2 - w, u1: cu - win.pair / 2, y0: wb, y1: wb + hh, kind: 0 });
      out.push({ u0: cu + win.pair / 2, u1: cu + win.pair / 2 + w, y0: wb, y1: wb + hh, kind: 0 });
    } else {
      const ww = win.mull === 'ribbon' ? s - 0.3 : door ? Math.min(w, 1.6) : w;
      out.push({ u0: cu - ww / 2, u1: cu + ww / 2, y0: wb, y1: wb + hh, kind: 0 });
    }
  }
  return out;
}

/**
 * A short signature of a plan's damage grid (tiers, floors, bays): damage records carry it, so a record
 * written for a building whose plan has changed since (new massing, another city version) is dropped
 * rather than laid over the wrong walls. Same on the server and every client.
 */
export function planSig(plan) {
  // (relative to the first tier and the curb: a city moved or set on new ground keeps its damage)
  const r = (v) => Math.round(v * 20);
  const o = plan.segs[0];
  const parts = plan.segs.map((s) => [r(s.x1 - o.x1), r(s.z1 - o.z1), r(s.x2 - o.x1), r(s.z2 - o.z1), r(s.y[0] - plan.base), s.floors, s.tower ? 1 : 0, ...s.sides.map((sd) => sd.u.map(r).join('.'))].join(','));
  return Math.floor(hashUnit(`${PLAN_VERSION}|${parts.join(';')}`, 0) * 2 ** 31).toString(36);
}
const PLAN_VERSION = 2; // bump when the plan grammar changes (records of older plans are dropped)

/** Colliders of the intact building: [x1, y1, z1, x2, y2, z2] per tier (physics.js). */
export function intactBoxes(b, y0 = 0) {
  const plan = buildingPlan(b, y0);
  return plan.segs.map((s, g) => [s.x1, (g ? s.y[0] - 0.1 : s.y[0] - 0.2), s.z1, s.x2, s.y[s.floors], s.z2]);
}
