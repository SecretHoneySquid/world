// Cities under destruction, server half (docs/destruction.md). Owns the 'city' kind:
// - parts starting with "b" are buildings (this file: "<city id>#b<building key>" records);
// - everything else ("p:<kind>:<idx>", parked cars, traffic) goes to destruct-street.js;
// - a blast goes to both.
// server/destruction.js imports this file when it is there.

import { registerKind } from './destruction.js';
import * as street from './destruct-street.js';
import { worldContext } from './zones.js';
import { CURB_H, FLOOR_H } from '../public/js/city-layout.js';
import { seedOf, rng } from '../public/js/destruct-data.js';
import { buildingShape, readState, writeState, blastBuilding, hitBuilding, settle, settlePeels, tally, flattened, chooseFalls, releaseBodies, fallMotion, landingsOf, posedOf, posedAt, sectionAt, structureOf, M4, MODE, FALL } from '../public/js/destruct-building.js';

/** Time spent per step (ms: n, sum, max), for tests and the server log. */
export const perfStats = {};
const timed = (what, fn) => {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    const p = (perfStats[what] ??= { n: 0, ms: 0, max: 0 });
    p.n++;
    p.ms += ms;
    p.max = Math.max(p.max, ms);
  }
};

const safe = (what, fn) => {
  try {
    fn();
  } catch (err) {
    console.error(`[destruct-city] ${what} failed:`, err);
  }
};

registerKind('city', {
  blast(ctx, e, b) {
    safe('buildings blast', () => timed('blast', () => buildingsBlast(ctx, e, b)));
    if (street.streetBlast) safe('street blast', () => street.streetBlast(ctx, e, b));
  },
  hit(ctx, e, h) {
    if (typeof h.part === 'string' && h.part.startsWith('b')) safe('building hit', () => buildingHit(ctx, e, h));
    else if (street.streetHit) safe('street hit', () => street.streetHit(ctx, e, h));
  },
});

// ---- buildings ---------------------------------------------------------------------------------
// The panel grid (cells of about a meter), what blasts and shots do and when sections come down:
// public/js/destruct-building.js (the browser draws from the same data). A record per damaged
// building, "<city id>#b<key>". The world's strength (ctx.strength) sets how far blasts reach into
// walls and how much loss brings a section down; the event's power is already scaled by it.

const cities = new WeakMap(); // city entity -> { y0, list, byKey, shapes }

function cityOf(ctx, e) {
  let c = cities.get(e);
  if (c) return c;
  const wc = worldContext(ctx.world).cities.find((x) => x.e.id === e.id);
  if (!wc) return null;
  const list = wc.L.blocks.flatMap((blk) => blk.buildings).filter((b) => !b.hidden); // (hidden: an empty lot)
  c = { y0: wc.y0, list, byKey: new Map(list.map((b) => [b.key, b])), shapes: new Map() };
  cities.set(e, c);
  return c;
}

function shapeOf(city, b) {
  let s = city.shapes.get(b.key);
  if (!s) city.shapes.set(b.key, (s = buildingShape(b, city.y0)));
  return s;
}

// The state of a neighbour as its record has it, read once per record (a new record is a new object):
// what falls looks at many neighbours many times (chooseFalls' obstacles, where its bands land). Read
// only: damageBuilding reads its own copy to change.
const views = new WeakMap(); // record -> { s, flat }
function viewOf(city, o, rec) {
  if (!rec?.broken) return null;
  let v = views.get(rec);
  if (!v) {
    const shape = shapeOf(city, o);
    const s = readState(shape, rec.data);
    views.set(rec, (v = { s, flat: flattened(shape, s) }));
  }
  return v;
}

/** Runs act(shape, state, mat) on one building and stores what changed (one record, settled). */
function damageBuilding(ctx, e, city, b, act) {
  const key = `${e.id}#b${b.key}`;
  if (ctx.isProtected(key)) return;
  const shape = shapeOf(city, b);
  const old = ctx.get(key);
  const s = timed('read', () => readState(shape, old?.data));
  if (flattened(shape, s)) return; // a heap already
  const mat = ctx.material(key, old?.mat ?? shape.mat);
  const before = JSON.stringify(old?.data ? writeState(shape, s) : null);
  // A hang slides down now (its time came: slideLater), or one nothing is timing any more (the server
  // started again since, an old record): let go to a pancake from where it leans.
  const due = slides.get(key) ?? new Set();
  for (const fe of s.falls ?? []) if (fe.m === MODE.hang && !sliding.has(`${key}|${fe.s}`)) due.add(fe.s);
  const slid = due.size ? releaseBodies(shape, s, ctx.strength, (fe) => fe.m === MODE.hang && due.has(fe.s)) : [];
  for (const r of slid) note({ what: 'slide', key, why: r.why, gen: impact?.gen ?? 0 });
  const res = timed('act', () => act(shape, s, mat)) ?? (slid.length ? { cells: [], holes: [], glass: [] } : null);
  if (!res) return;
  // How what came down falls (destruct-building.js chooseFalls: a pattern from the damage, the building
  // and its neighbours). Under an impact, only as many knock-on collapses as the caps allow; past them it
  // only takes holes. A slumped or leaning body let go by more damage comes down the rest of the way.
  let falls = null, released = null;
  if ((res.cells.length || res.peels?.length) && mayCollapse(ctx)) {
    const down0 = Int16Array.from(s.down);
    // (a further hit where a façade peeled: what stood behind it may give way after all)
    const peeled = timed('settle', () => settlePeels(shape, s, res.cells, res.peels));
    if (timed('settle', () => settle(shape, s, ctx.strength)) || peeled) {
      const hist = historyOf(ctx.session);
      falls = timed('choose', () => chooseFalls(shape, s, down0, seedOf(ctx.ev?.s ?? 1, key), ctx.strength, { get obstacles() { return timed('obstacles', () => obstaclesOf(ctx, e, city, b)); }, history: hist, now: Date.now() }));
      if (impact && falls.some((x) => x.m !== MODE.peel)) (knocked(ctx.session), note({ what: 'knock-on', key, gen: impact.gen, by: impact.exclude }));
      for (const x of falls) {
        hist.push({ at: Date.now(), m: x.m, x: (b.x1 + b.x2) / 2, z: (b.z1 + b.z2) / 2, tilt: x.q / 10, p: x.info?.pOver });
        note({ what: 'pattern', key, mode: x.m, g: x.g, f: x.f, n: x.n, q: x.q, damage: x.info?.damage, structure: x.info?.structure, band: x.info?.band });
      }
      if (hist.length > 64) hist.splice(0, hist.length - 64);
    }
    released = releaseBodies(shape, s, ctx.strength);
    for (const r of released) note({ what: 'release', key, why: r.why, mode: r.m, gen: impact?.gen ?? 0 });
  }
  timed('store', () => store(ctx, key, shape, s, mat, before));
  for (const fall of [...(falls ?? []), ...(released ?? [])]) if (fall.m !== MODE.pancake) safe('fall impact', () => timed('impact', () => scheduleImpact(ctx, e, city, b, shape, fall, s)));
  // What hangs on this one loses its support when it comes down.
  if (falls?.some((x) => x.m !== MODE.peel)) safe('leaners', () => timed('leaners', () => releaseLeaners(ctx, e, city, b, shape, s)));
}

/** Writes a building's record when its state changed (before: the old data as JSON). */
function store(ctx, key, shape, s, mat, before) {
  const data = writeState(shape, s);
  if (JSON.stringify(data) === before) return false;
  const t = tally(shape, s);
  const rec = { mat, hp: t.up, max: t.all, at: ctx.now, data };
  if (s.down.some((f) => f >= 0)) rec.broken = true; // (part of) it came down
  ctx.set(key, rec);
  return true;
}

/**
 * The city's other buildings that stand near b (what its falls may rest on, or land on): [{ key, x1, z1,
 * x2, z2, top, structure, boxes: [[x1, z1, x2, z2, y0, y1]] (tier by tier, or section by section as high
 * as each still stands when it is damaged) }].
 */
function obstaclesOf(ctx, e, city, b) {
  const base = city.y0 + CURB_H;
  const reach = b.height + 40;
  const out = [];
  for (const o of city.list) {
    if (o === b || Math.max(o.x1 - b.x2, b.x1 - o.x2, o.z1 - b.z2, b.z1 - o.z2) > reach) continue;
    const v = viewOf(city, o, ctx.get(`${e.id}#b${o.key}`));
    if (v?.flat) continue;
    const shape = shapeOf(city, o);
    const st = v?.s ?? null;
    const boxes = st
      ? shape.secs.flatMap((sec) => {
          const sg = shape.segs[sec.g], d = st.down[sec.i];
          const top = d >= 0 ? sg.y[d] : sg.y[sg.floors];
          return top > sg.y[0] + 0.5 && !posedAt(shape, st, sec.i, sg.floors - 1) ? [[sec.x1, sec.z1, sec.x2, sec.z2, sg.y[0] - 1, top]] : [];
        })
      : shape.segs.map((sg) => [sg.x1, sg.z1, sg.x2, sg.z2, sg.y[0] - 1, sg.y[sg.floors]]);
    out.push({ key: o.key, x1: o.x1, z1: o.z1, x2: o.x2, z2: o.z2, top: base + o.height, structure: structureOf(o), boxes });
  }
  return out;
}

/** Points on the leading face of a leaning body where it stopped (3 across, 12 up): where it may rest on what is in front of it. */
function faceOf(shape, pb) {
  const B = pb.body;
  const out = [];
  for (let i = 1; i <= 12; i++) {
    const y = B.yb + ((shape.top - B.yb) * i) / 12 - 0.3;
    for (const c of [-0.35, 0, 0.35]) out.push(M4.apply(pb.M, [B.lead[0] + B.perp[0] * c * B.width, y, B.lead[2] + B.perp[1] * c * B.width]));
  }
  return out;
}

/** Buildings leaning on b (it came down under where they rest) let go: they topple on. */
function releaseLeaners(ctx, e, city, b, bShape, bState) {
  // How high b still stands at (x, z) (a slumped or leaning part of it: where it stands now).
  const standing = (x, z) => {
    let top = bShape.base;
    for (const sg of bShape.segs) {
      if (x < sg.x1 - 0.5 || x > sg.x2 + 0.5 || z < sg.z1 - 0.5 || z > sg.z2 + 0.5) continue;
      const sec = sectionAt(bShape, sg, Math.min(sg.x2 - 0.01, Math.max(sg.x1 + 0.01, x)), Math.min(sg.z2 - 0.01, Math.max(sg.z1 + 0.01, z)));
      const d = bState.down[sec];
      const pb = d >= 0 ? posedAt(bShape, bState, sec, sg.floors - 1) : null;
      top = Math.max(top, pb ? M4.apply(pb.M, [x, sg.y[sg.floors], z])[1] : d >= 0 ? sg.y[d] : sg.y[sg.floors]);
      if (d >= 0 && !pb) break; // nothing above it stands
    }
    return top;
  };
  // A lean resting on b: the lowest point of its face over b's lot is where it touches; gone when b no longer stands that high there.
  const gone = (pts) => {
    const over = pts.filter(([x, , z]) => x >= b.x1 - 0.5 && x <= b.x2 + 0.5 && z >= b.z1 - 0.5 && z <= b.z2 + 0.5);
    if (!over.length) return false;
    const p = over.reduce((a, q) => (q[1] < a[1] ? q : a));
    return flattened(bShape, bState) || standing(p[0], p[2]) < p[1] - 1.5;
  };
  for (const o of city.list) {
    if (o === b || Math.max(o.x1 - b.x2, b.x1 - o.x2, o.z1 - b.z2, b.z1 - o.z2) > 120) continue;
    const key = `${e.id}#b${o.key}`;
    const old = ctx.get(key);
    if (!old?.data?.t?.some((x) => x[2] === MODE.hang)) continue;
    const shape = shapeOf(city, o);
    const s = readState(shape, old.data);
    const before = JSON.stringify(writeState(shape, s));
    const leans = new Map(posedOf(shape, s).list.map((pb) => [pb.e, pb]));
    const rel = releaseBodies(shape, s, ctx.strength, (fe) => {
      const pb = leans.get(fe);
      return !!pb && fe.m === MODE.hang && gone(faceOf(shape, pb));
    });
    if (!rel.length) continue;
    store(ctx, key, shape, s, old.mat ?? shape.mat, before);
    for (const r of rel) {
      note({ what: 'release', key, why: r.why, gen: impact?.gen ?? 0, by: b.key });
      safe('fall impact', () => scheduleImpact(ctx, e, city, o, shape, r, s));
    }
  }
}

// ---- what falls over lands ----------------------------------------------------------------------------
// A part that goes over (topple, crushTopple, shear, a lean let go) hits what is in its way (neighbours,
// street props, parked and moving cars) as its floor bands land: blasts where each band lands through
// session.destruction.blast (src 'fall': no fireball, the world's strength scales them like any blast),
// timed by the browser's own motion (destruct-building.js fallMotion / landingsOf). A lean that comes to
// rest on a neighbour smashes in where it touches; when that neighbour comes down, the lean lets go and
// topples on (releaseLeaners). Chains are capped: a building brought down by an impact may fall and land
// in turn, but its own impact only damages (one generation of knock-on collapses), and at most
// FALL.impact.knockMax knock-on collapses happen per world in FALL.impact.windowMs; past that impacts
// only knock holes.

let impact = null; // while an impact blast is handled: { gen, exclude (building key), collapse }
/** The last impacts and knock-on collapses (for tests and the server log): { at, what, key, gen, ... }. */
export const impactLog = [];
const note = (entry) => (impactLog.push({ at: Date.now(), ...entry }), impactLog.length > 200 && impactLog.splice(0, 50));
const knocks = new WeakMap(); // session -> times (ms) of recent knock-on collapses
const slides = new Map(); // building record key -> seeds of its hangs that slide down in this event
const sliding = new Set(); // "<record key>|<seed>" of the hangs whose slide is timed (slideLater)

/**
 * A hang lets go after FALL.slide.hold (from t s after its record, when it has come to rest): an event
 * on the building (a hit of no power) in which damageBuilding releases it to a pancake from where it leans.
 */
function slideLater(ctx, e, b, key, fall, t, base) {
  const session = ctx.session;
  const id = `${key}|${fall.s}`;
  sliding.add(id);
  const tm = setTimeout(() => {
    sliding.delete(id);
    const D = session.world.damage;
    if (!D?.on || !D.rec[key]?.data?.t?.some((x) => x[0] === fall.g && x[1] === fall.f && x[2] === MODE.hang && x[4] === fall.s)) return;
    slides.set(key, new Set([fall.s]));
    try {
      session.destruction.hit({ id: e.id, part: `b${b.key}`, p: [(b.x1 + b.x2) / 2, base + 1, (b.z1 + b.z2) / 2], d: [0, -1, 0], w: 0, src: 'fall' }, null);
    } catch (err) {
      console.error('[destruct-city] hang slide failed:', err);
    } finally {
      slides.delete(key);
    }
  }, Math.max(0, t * 1000));
  tm.unref?.();
}
const histories = new WeakMap(); // session -> what came down lately [{ at, m, x, z, tilt, p (its chance to go over) }] (pattern variety: destruct-building.js patternWeights)
const historyOf = (session) => {
  let h = histories.get(session);
  if (!h) histories.set(session, (h = []));
  return h;
};

function recentKnocks(session) {
  const now = Date.now();
  const list = (knocks.get(session) ?? []).filter((t) => now - t < FALL.impact.windowMs);
  knocks.set(session, list);
  return list;
}

const mayCollapse = (ctx) => !impact || (impact.collapse && recentKnocks(ctx.session).length < FALL.impact.knockMax);
const knocked = (session) => recentKnocks(session).push(Date.now());

/**
 * The impacts of a part that falls over (topple, crushTopple, shear, a lean let go) or leans on a
 * neighbour: blasts where its floor bands land (destruct-building.js landingsOf: the browser's own
 * motion, so each lands when it is seen to), or where a lean comes to rest against what holds it.
 */
function scheduleImpact(ctx, e, city, b, shape, fall, state = null) {
  const session = ctx.session;
  if (!session?.destruction) return;
  const key = `${e.id}#b${b.key}`;
  const gen = (impact?.gen ?? 0) + 1;
  const mo = fallMotion(shape, fall);
  const B = mo.body;
  const r = rng(seedOf(fall.s, 'impact', fall.m));
  const I = FALL.impact;
  const base = city.y0 + CURB_H;
  // A peeled façade is a thin sheet: it lands lighter, over a narrower strip.
  const thin = fall.m === MODE.peel;
  const power = Math.min(I.power[1], I.power[0] + B.H * 0.6) * Math.min(1.2, Math.max(0.6, B.width / 24)) * (thin ? I.peel : 1);
  const radius = thin ? Math.max(3, Math.min(5, B.H * 0.2)) : Math.min(I.radius[1], Math.max(I.radius[0], B.width * 0.32));
  // What stands in the way: other buildings of the city whose lot it lands on, and how high (above the
  // curb) they stand (only those within its reach are looked at; a heap is no obstacle).
  const reach = B.H + 20;
  const near = city.list.filter((o) => o !== b && Math.max(o.x1 - b.x2, b.x1 - o.x2, o.z1 - b.z2, b.z1 - o.z2) <= reach);
  const obstacle = (x, z) => {
    for (const o of near) {
      if (x < o.x1 - 1 || x > o.x2 + 1 || z < o.z1 - 1 || z > o.z2 + 1) continue;
      return viewOf(city, o, ctx.get(`${e.id}#b${o.key}`))?.flat ? null : o;
    }
    return null;
  };
  const shots = [];
  if (mo.flat) {
    // On the ground the mass covers its whole width (two lanes when it is wide: parked cars, lamps and
    // benches under its edges); on a roof the middle of it does the crushing.
    const lanes = B.width > 14 ? [-B.width / 4, B.width / 4] : [0];
    const groundR = thin ? radius : Math.max(radius, Math.min(12, B.width * (lanes.length > 1 ? 0.36 : 0.6)));
    const step = thin ? Math.max(4, B.H / 4) : Math.max(7, radius * 1.3, B.H / 9);
    const surfaceAt = (x, z) => {
      const o = obstacle(x, z);
      return o ? base + o.height : base;
    };
    // Two passes: where its bands cross what stands in the way (they pass through it, smashing its roof
    // and walls), then where they come down on the ground (cars, lamps and benches under them), each when
    // the browser shows it there. Every band falls on to the ground (the browser lets it pass through).
    const passes = [[landingsOf(shape, fall, surfaceAt), true], [landingsOf(shape, fall, () => base), false]];
    for (const [list, onBuildings] of passes) for (const L of list) {
      const h0 = Math.max(1.2, L.h0), h1 = Math.max(h0 + 1, L.h1);
      for (let d = h0 + Math.min(step * 0.5, (h1 - h0) / 2); d <= h1 && shots.length < I.max; d += step) {
        const onRoof = !!obstacle(L.hinge[0] + B.dir[0] * d, L.hinge[2] + B.dir[1] * d);
        if (onRoof !== onBuildings) continue;
        for (const c of onRoof ? [0] : lanes) {
          const x = L.hinge[0] + B.dir[0] * d + B.perp[0] * (c + (r() - 0.5) * 2), z = L.hinge[2] + B.dir[1] * d + B.perp[1] * (c + (r() - 0.5) * 2);
          const o = onBuildings ? obstacle(x, z) : null;
          if (!onBuildings && obstacle(x, z)) continue;
          // (the band comes down from the hinge outward over a quarter second)
          const when = mo.W > 0 ? L.t + (0.25 * (d - h0)) / Math.max(1, B.H) : L.t;
          if (o) {
            // Onto a roof, or into the wall of one that stands taller: it crushes the floors there, and those below a little.
            const at = Math.min(base + o.height, Math.max(L.y + 1, base + 1.2)) - 1.6;
            shots.push({ when, p: [x, Math.max(base + 1.2, at), z], r: radius, w: power });
            if (at - base > 3 * FLOOR_H) shots.push({ when: when + 0.25, p: [x, Math.max(base + 1.2, at - 2 * FLOOR_H), z], r: radius * 0.8, w: power * 0.7 });
          } else shots.push({ when, p: [x, base + 1.1, z], r: groundR, w: power });
          if (shots.length >= I.max) break;
        }
      }
    }
  } else if (fall.m === MODE.hang) {
    // A hang comes to rest on what stands in front of it: it smashes in where its face touches.
    const pb = posedOf(shape, state ?? readState(shape, ctx.get(key)?.data)).list.find((x) => x.e.g === fall.g && x.e.f === fall.f);
    if (!pb) return;
    // Where its face is over the neighbour's lot, lowest: its top corner against a taller one's wall, or
    // the roof edge of a lower one (the face passes over the roof there).
    const hits = new Map();
    for (const p of faceOf(shape, pb)) {
      const o = obstacle(p[0], p[2]);
      if (!o) continue;
      const k = Math.round((B.perp[0] * p[0] + B.perp[1] * p[2]) / 4); // one per place across the face
      const q = [p[0], Math.min(p[1], base + o.height), p[2]];
      if (!hits.has(k) || hits.get(k)[1] > q[1]) hits.set(k, q);
    }
    const touch = [...hits.values()].slice(0, 3);
    for (const p of touch) shots.push({ when: mo.tStop + 0.05, p: [p[0] - B.dir[0] * 0.5, Math.max(base + 1.2, p[1] - 0.8), p[2] - B.dir[1] * 0.5], r: Math.max(4, radius * 0.7), w: power * I.hang });
    // Then it slides down along that face (FALL.slide): it scrapes it from the highest place it touches
    // down to the street, and comes down at its foot.
    const S = FALL.slide;
    const tRel = mo.tStop + S.hold[0] + r() * (S.hold[1] - S.hold[0]);
    let mid = null;
    for (const p of faceOf(shape, pb)) {
      const o = obstacle(p[0], p[2]);
      const y = o ? Math.min(p[1], base + o.height) : -Infinity;
      if (o && (!mid || y > mid[1])) mid = [p[0], y, p[2]];
    }
    if (mid) {
      const top = Math.max(base + 1.2, mid[1] - 0.8);
      const step = Math.max(S.step, (top - base) / S.max);
      const at = (y) => tRel + S.tell + Math.sqrt((2 * Math.max(0, top - y)) / S.g);
      for (let y = top - step; y > base + 1.5; y -= step) shots.push({ when: at(y), p: [mid[0] - B.dir[0] * 0.5, y, mid[2] - B.dir[1] * 0.5], r: Math.max(3, radius * 0.5), w: power * S.scrape, slide: true });
      shots.push({ when: at(base), p: [mid[0] - B.dir[0] * 2.5, base + 1.1, mid[2] - B.dir[1] * 2.5], r: radius * 0.8, w: power * S.foot, slide: true });
    }
    slideLater(ctx, e, b, key, fall, tRel, base);
  }
  if (!shots.length) return;
  // Knock-on collapses only for the first generation, and only while the world's window allows.
  const collapse = gen <= I.generations;
  note({ what: fall.r ? 'released' : 'fall', mode: fall.m, key, gen, collapse, a: fall.a, H: Math.round(B.H), shots: shots.length, last: Math.round(Math.max(...shots.map((x) => x.when)) * 10) / 10 });
  // In a few waves (what lands within WAVE s of each other goes together): each wave's blasts reach the
  // browsers back to back and redraw what they hit once, not once per blast.
  const WAVE = 0.3;
  const waves = new Map();
  for (const shot of shots) {
    const at = Math.round(shot.when / WAVE) * WAVE;
    if (!waves.has(at)) waves.set(at, []);
    waves.get(at).push(shot);
  }
  const startAt = Date.now();
  for (const [at, list] of waves) {
    const tm = setTimeout(() => {
      const D = session.world.damage;
      if (!D?.on) return;
      // Repaired (or rebuilt, or let go again) in the meantime: nothing lands.
      const rec = D.rec[key];
      if (!rec?.data?.t?.some((x) => x[0] === fall.g && x[1] === fall.f && x[4] === fall.s && (x[2] === fall.m || (fall.m === MODE.hang && x[2] === MODE.pancake && x[8] === MODE.hang)))) return;
      const prev = impact;
      impact = { gen, exclude: b.key, collapse };
      if (!shots.noted && (!collapse || recentKnocks(session).length >= I.knockMax)) ((shots.noted = true), note({ what: 'capped', key, gen, why: collapse ? 'window' : 'generation' }));
      try {
        for (const shot of list) session.destruction.blast({ p: shot.p.map((v) => Math.round(v * 100) / 100), r: shot.r, w: shot.w, src: 'fall' }, null);
      } catch (err) {
        console.error('[destruct-city] fall impact failed:', err);
      } finally {
        impact = prev;
      }
    }, Math.max(0, startAt + at * 1000 - Date.now()));
    tm.unref?.();
  }
}

function buildingsBlast(ctx, e, blast) {
  const city = cityOf(ctx, e);
  if (!city) return;
  const [px, py, pz] = blast.p;
  const reach = blast.r * 1.5;
  const base = city.y0 + CURB_H;
  for (const b of city.list) {
    if (impact && b.key === impact.exclude) continue; // a toppled tower does not land on itself
    const dx = Math.max(b.x1 - px, 0, px - b.x2), dz = Math.max(b.z1 - pz, 0, pz - b.z2);
    const dy = Math.max(base - py, 0, py - (base + b.height + 1));
    if (Math.hypot(dx, dy, dz) >= reach) continue;
    damageBuilding(ctx, e, city, b, (shape, s, mat) => blastBuilding(shape, s, blast, mat, ctx.strength));
  }
}

function buildingHit(ctx, e, hit) {
  const city = cityOf(ctx, e);
  const b = city?.byKey.get(hit.part.slice(1));
  if (!b) return;
  damageBuilding(ctx, e, city, b, (shape, s, mat) => hitBuilding(shape, s, hit, mat));
}
