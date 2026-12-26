// City street props, parked cars and traffic under destruction, server half (docs/destruction.md).
// server/destruct-city.js owns the 'city' kind and calls these two: streetHit for every hit on a city
// part that is not a building, streetBlast for every blast. What is shared with the browser (health,
// keys, burning cars) is in public/js/street-damage.js; the browser half is public/js/destruct-street.js.
//
// Where things are. Street props and parked cars are placed from the city's seed by
// public/js/city-props.js, the same function city.js draws them with (the facades draw from streams of
// their own, one draw per building from the shared one), so the server knows every lamp, bench,
// newspaper box and parked car without anyone telling it. Traffic runs on every client from the shared clock
// (traffic-sim.js); trafficOf() runs the same simulation here to know where the cars are at a blast.
//
// Records: "p:<kind>:<idx>" (props and parked cars; data { x, z, f: fall direction, s: seed,
// burn?, boom? }), "t:<idx>:<n>" (a traffic car wrecked at simulation step n; data { car, n, lane, s,
// x, y, z, a, burn?, boom? }). Moving cars keep their damage here (in memory) until they wreck.

import { cityLayout, cityFootprint, CURB_H } from '../public/js/city-layout.js';
import { cityProps, drawnKinds } from '../public/js/city-props.js';
import { mulberry32 } from '../public/js/noise.js';
import { TrafficSim, EPOCH_STEPS } from '../public/js/traffic-sim.js';
import { MATERIALS, LIMITS, seedOf } from '../public/js/destruct-data.js';
import { STREET, TRAFFIC, MAX_WRECKS, BURN, parseStreetPart, propPart, wreckPart, streetDamage, signalPoles, stopSigns } from '../public/js/street-damage.js';
import { CROSSWALK_LEN } from '../public/js/street-signals.js';
import { worldContext } from './zones.js';

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;

// ---- where the street props are ------------------------------------------------------------------

const placementCache = new WeakMap(); // city entity -> { kind: [{ idx, x, y, z, ry, s }] }

/**
 * Every breakable street prop and parked car of a city, as city.js places them: { kind: [{ idx, x,
 * y (above the city's base), z, ry, s }] } (city-props.js, shared with city.js), less hidden ones.
 */
export function placements(e) {
  let out = placementCache.get(e);
  if (out) return out;
  const { props } = cityProps(e, cityLayout(e));
  out = {};
  for (const kind of drawnKinds(e)) out[kind] = props[kind].map((p, idx) => ({ ...p, idx })).filter((p) => !e.prop_overrides?.[`${kind}:${p.idx}`]?.hidden);
  placementCache.set(e, out);
  return out;
}

/** The base height of a city (as entities.js #cityBase). */
const baseOf = (world, e) => worldContext(world).cities.find((c) => c.e.id === e.id)?.y0 ?? 0;

// ---- traffic ---------------------------------------------------------------------------------------

const sims = new Map(); // city id -> { cfg, sim, hp: Map(car idx -> { hp, epoch }) }

/** The city's traffic as every client simulates it, advanced to now; null when it has none. */
function trafficOf(world, e) {
  const spec = e.props?.traffic ?? e.props?.car;
  if ((e.look ?? 'realistic') !== 'realistic' || e.traffic === false || !spec?.asset) {
    sims.delete(e.id);
    return null;
  }
  const cfg = JSON.stringify([e.center, e.blocks_x, e.blocks_z, e.block_size, e.road_width, e.seed, e.traffic_density ?? 1, e.traffic_lights ?? true]);
  let t = sims.get(e.id);
  if (!t || t.cfg !== cfg) {
    const sim = new TrafficSim(cityLayout(e), { seed: (e.seed ?? 7) * 53 + 11, density: e.traffic_density ?? 1, lights: e.traffic_lights ?? true, speed: e.traffic_speed ?? 1, phase: e.traffic_phase ?? 0 });
    sims.set(e.id, (t = { cfg, sim, hp: new Map() }));
  }
  const sim = t.sim;
  sim.setClock(e.traffic_speed ?? 1, e.traffic_phase ?? 0);
  const hidden = new Set();
  for (const [k, o] of Object.entries(e.prop_overrides ?? {})) if (o?.hidden && k.startsWith('traffic:')) hidden.add(+k.slice(8));
  sim.setHidden(hidden);
  sim.setWrecks(wrecksOf(world, e.id));
  sim.advance(((Date.now() / 1000) * (e.traffic_speed ?? 1)) + (e.traffic_phase ?? 0), null, Infinity);
  return t;
}

/** The traffic light poles and stop signs (traffic.js StreetControls), as placements. */
function polesOf(t) {
  t.poles ??= {
    signal: signalPoles(t.sim, CROSSWALK_LEN).map((p) => ({ ...p, y: CURB_H })),
    stop: stopSigns(t.sim, CROSSWALK_LEN).map((p) => ({ ...p, y: CURB_H })),
  };
  return t.poles;
}

/** The traffic wrecks of a city from its records: [{ key, idx, n, lane, s }]. */
function wrecksOf(world, cityId, extra = null) {
  const out = [];
  const prefix = `${cityId}#t:`;
  const add = (key, rec) => {
    if (!rec?.broken || !key.startsWith(prefix)) return;
    const d = rec.data ?? {};
    if (Number.isInteger(d.car) && Number.isInteger(d.n)) out.push({ key, idx: d.car, n: d.n, lane: d.lane, s: d.s });
  };
  for (const [key, rec] of Object.entries(world.damage?.rec ?? {})) if (!extra || !(key in extra)) add(key, rec);
  if (extra) for (const [key, rec] of Object.entries(extra)) add(key, rec);
  return out;
}

/**
 * Where a traffic car that wrecked comes to rest: on its lane (a car turning in an intersection skids
 * on into the lane it was heading for), at the hit if that is on the lane, pushed half into the parking
 * lane and skewed. { lane, s, x, z, a }.
 */
function restingPlace(sim, c, at, rand) {
  let lane = c.lane, s = c.s;
  if (!lane) {
    lane = c.conn.out;
    s = 7;
  } else s += Math.min(6, c.v * 0.7);
  if (at) {
    const along = (at[0] - lane.x) * lane.dx + (at[2] - lane.z) * lane.dz;
    const across = (at[0] - lane.x) * -lane.dz + (at[2] - lane.z) * lane.dx;
    if (Math.abs(across) < 5 && along > 0 && along < lane.len) s = along;
  }
  s = Math.min(Math.max(s, 7), lane.len - 7);
  const side = sim.parkOff * (0.45 + rand() * 0.2);
  return {
    lane, s,
    x: lane.x + lane.dx * s - lane.dz * side,
    z: lane.z + lane.dz * s + lane.dx * side,
    a: Math.atan2(lane.dx, lane.dz) + (rand() - 0.35) * 0.5,
  };
}

// ---- damage ----------------------------------------------------------------------------------------

/** Car hits in the car's own frame (root-local: placement position and yaw), as records keep them. */
function carLocal(place, base, p, d) {
  const co = Math.cos(place.ry ?? 0), si = Math.sin(place.ry ?? 0);
  const x = p[0] - place.x, y = p[1] - (base + place.y), z = p[2] - place.z;
  return {
    p: [r3(x * co - z * si), r3(y), r3(x * si + z * co)],
    d: [r3(d[0] * co - d[2] * si), r3(d[1]), r3(d[0] * si + d[2] * co)],
  };
}

const flat = (v) => {
  const l = Math.hypot(v[0], v[2]);
  return l > 1e-6 ? [v[0] / l, 0, v[2] / l] : null;
};

/**
 * Damage to one street prop or parked car. power: as the event carries it (blasts: after falloff).
 * at: the point hit (world); dir: the direction of travel (world). Returns the new record or null.
 */
function damageProp(ctx, e, base, place, kind, power, blast, at, dir, src) {
  const key = `${e.id}#${propPart(kind, place.idx)}`;
  if (ctx.isProtected(key)) return null;
  const old = ctx.get(key);
  if (old?.broken) return null;
  const spec = STREET[kind];
  const over = ctx.material(key, null);
  const resist = over && MATERIALS[over] ? MATERIALS[over].resist : spec.resist;
  const taken = streetDamage(spec, power, blast, resist);
  if (taken < 0.5) return null;
  const max = old?.max ?? Math.round(spec.hp * (kind === 'tree' ? place.s ?? 1 : 1));
  const hp = Math.max(0, r1((old?.hp ?? max) - taken));
  const seed = old?.data?.s ?? seedOf(ctx.ev.s, key);
  const rec = { ...(old ?? {}), mat: over ?? spec.mat, max, hp, at: ctx.now, data: { ...(old?.data ?? {}), x: r2(place.x), z: r2(place.z), s: seed } };
  if (kind === 'car') {
    const m = carLocal(place, base, at, dir);
    rec.hits = [...(old?.hits ?? []), { ...m, w: r1(power), s: seedOf(ctx.ev.s, key, rec.hits?.length ?? 0), k: blast ? 'blast' : src }].slice(-LIMITS.hits);
  }
  if (hp <= 0) {
    rec.broken = true;
    const f = flat(dir) ?? [Math.cos(seed), 0, Math.sin(seed)];
    rec.data.f = [r3(f[0]), r3(f[2])];
    if (kind === 'car') burn(ctx, rec, [place.x, base + place.y, place.z], blast);
  }
  ctx.set(key, rec);
  return rec;
}

/** A moving car takes damage (kept here until it wrecks); at 0 it becomes a wreck record. */
function damageTraffic(ctx, e, t, c, power, blast, at, dir, base) {
  if (ctx.isProtected(`${e.id}#traffic:${c.idx}`)) return null;
  const sim = t.sim;
  const epoch = Math.floor(sim.n / EPOCH_STEPS);
  let st = t.hp.get(c.idx);
  if (!st || st.epoch !== epoch) t.hp.set(c.idx, (st = { hp: TRAFFIC.hp, epoch }));
  const over = ctx.material(e.id, null);
  const taken = streetDamage(TRAFFIC, power, blast, over && MATERIALS[over] ? MATERIALS[over].resist : TRAFFIC.resist);
  if (taken < 0.5) return null;
  st.hp -= taken;
  if (st.hp > 0) return null;
  t.hp.delete(c.idx);
  const D = ctx.world.damage?.rec ?? {};
  let count = 0;
  for (const k of Object.keys(D)) if (k.startsWith(`${e.id}#t:`)) count++;
  if (count >= MAX_WRECKS) return null;
  const key = `${e.id}#${wreckPart(c.idx, sim.n)}`;
  if (ctx.get(key)) return null;
  const rand = mulberry32(seedOf(ctx.ev.s, key));
  const rest = restingPlace(sim, c, blast ? null : at, rand);
  const f = flat(dir) ?? [0, 0, 1];
  const rec = {
    mat: 'metal', max: TRAFFIC.hp, hp: 0, broken: true, at: ctx.now,
    data: { car: c.idx, n: sim.n, lane: rest.lane.id, s: r2(rest.s), x: r2(rest.x), y: r2(base + 0.03), z: r2(rest.z), a: r3(rest.a), f: [r3(f[0]), r3(f[2])], seed: seedOf(ctx.ev.s, key) },
  };
  burn(ctx, rec, [rest.x, base + 0.03, rest.z], blast);
  ctx.set(key, rec);
  // Out of the traffic here at once (the same step the clients take it out at).
  sim.setWrecks(wrecksOf(ctx.world, e.id, { [key]: rec }));
  return rec;
}

// ---- burning cars ----------------------------------------------------------------------------------

let depth = 0; // > 0 while a burning car's own blast is being handled (its generation)
const burnTimes = new WeakMap(); // session -> recent car explosions (ms)

/** A wrecked car may go up a moment later: its own blast, capped (BURN). Marks the record. */
function burn(ctx, rec, at, blast) {
  const session = ctx.session;
  if (!session?.destruction || depth >= BURN.depth) return;
  // Crushed under a toppled building (src 'fall'): wrecked, not set off (no chain past the impact caps).
  if (ctx.ev?.src === 'fall') return;
  if (ctx.rng() > (blast ? BURN.chance : BURN.chance * 0.6)) return;
  const now = Date.now();
  const list = (burnTimes.get(session) ?? []).filter((t) => now - t < BURN.windowMs);
  burnTimes.set(session, list);
  if (list.length >= BURN.perWindow) return;
  list.push(now);
  const delay = Math.round(BURN.delay[0] + ctx.rng() * (BURN.delay[1] - BURN.delay[0]));
  rec.data.burn = 1;
  rec.data.boom = now + delay;
  const generation = depth + 1;
  const t = setTimeout(() => {
    const D = session.world.damage;
    if (!D?.on) return;
    // Repaired in the meantime: nothing goes up.
    const still = Object.values(D.rec).some((r) => r?.data?.boom === rec.data.boom && r.broken);
    if (!still) return;
    depth = generation;
    try {
      session.destruction.blast({ p: [r2(at[0]), r2(at[1] + 0.8), r2(at[2])], r: BURN.radius, w: BURN.power, src: 'tool' }, null);
    } catch (err) {
      console.error('[destruct-street] car explosion failed:', err);
    } finally {
      depth = 0;
    }
  }, delay);
  t.unref?.();
}

// ---- the two entry points ------------------------------------------------------------------------

/** Distance from p to the segment a-b. */
function segDist(p, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const l2 = abx * abx + aby * aby + abz * abz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - abx * t, p[1] - a[1] - aby * t, p[2] - a[2] - abz * t);
}

/** A validated blast, once per city entity: props, parked cars and moving cars in reach. */
export function streetBlast(ctx, e, b) {
  // Nowhere near this city: nothing to do (and its traffic is not run).
  const { W, D } = cityFootprint(e);
  if (Math.abs(b.p[0] - e.center[0]) > W / 2 + b.r + 3 || Math.abs(b.p[2] - e.center[1]) > D / 2 + b.r + 3) return;
  const base = baseOf(ctx.world, e);
  const t = trafficOf(ctx.world, e);
  const all = { ...placements(e), ...(t ? polesOf(t) : {}) };
  const reach = b.r + 3;
  for (const [kind, list] of Object.entries(all)) {
    const spec = STREET[kind];
    if (!spec) continue;
    for (const p of list) {
      if (Math.abs(p.x - b.p[0]) > reach || Math.abs(p.z - b.p[2]) > reach) continue;
      const y = base + p.y;
      let d;
      if (kind === 'car') {
        const hx = Math.sin(p.ry) * 1.9, hz = Math.cos(p.ry) * 1.9;
        d = segDist(b.p, [p.x - hx, y + 0.7, p.z - hz], [p.x + hx, y + 0.7, p.z + hz]) - 0.9;
      } else d = segDist(b.p, [p.x, y, p.z], [p.x, y + spec.h * (p.s ?? 1), p.z]) - spec.r;
      const w = ctx.falloff(b.w, b.r, Math.max(0, d));
      if (w < 1) continue;
      const c = [p.x, y + Math.min(1, spec.h / 2), p.z];
      const dir = [c[0] - b.p[0], c[1] - b.p[1], c[2] - b.p[2]];
      const l = Math.hypot(...dir) || 1;
      damageProp(ctx, e, base, p, kind, w, true, c, dir.map((n) => n / l), 'blast');
    }
  }
  if (!t) return;
  const near = ctx.near instanceof Map ? ctx.near : null;
  const pose = { x: 0, z: 0, hx: 0, hz: 1 };
  for (const c of t.sim.cars) {
    if (c.hidden || (!c.lane && !c.conn)) continue;
    // The thrower's client may say how far a car was on its screen (traffic differs a little per client).
    const told = near?.get(`${e.id}#traffic:${c.idx}`);
    let d;
    t.sim.pose(c, pose);
    if (Number.isFinite(told)) d = Math.max(0, told);
    else {
      if (Math.abs(pose.x - b.p[0]) > reach || Math.abs(pose.z - b.p[2]) > reach) continue;
      d = segDist(b.p, [pose.x - pose.hx * 1.9, base + 0.7, pose.z - pose.hz * 1.9], [pose.x + pose.hx * 1.9, base + 0.7, pose.z + pose.hz * 1.9]) - 0.9;
    }
    const w = ctx.falloff(b.w, b.r, Math.max(0, d));
    if (w < 1) continue;
    const dir = flat([pose.x - b.p[0], 0, pose.z - b.p[2]]) ?? [0, 0, 1];
    damageTraffic(ctx, e, t, c, w, true, Number.isFinite(told) ? b.p : null, dir, base);
  }
}

/** A validated hit on a non-building part of a city (hit.part from the client: checked here). */
export function streetHit(ctx, e, hit) {
  const part = parseStreetPart(hit.part);
  if (!part || part.type === 'wreck') return;
  const base = baseOf(ctx.world, e);
  const src = hit.src === 'melee' ? 'melee' : hit.src === 'shot' ? 'shot' : hit.src;
  if (part.type === 'prop') {
    const signs = part.kind === 'signal' || part.kind === 'stop';
    const t = signs ? trafficOf(ctx.world, e) : null;
    const p = (signs ? (t ? polesOf(t) : {}) : placements(e))[part.kind]?.find((q) => q.idx === part.idx);
    if (!p) return;
    // The hit has to be on (or right at) that prop.
    const spec = STREET[part.kind];
    const y = base + p.y;
    const d = part.kind === 'car'
      ? Math.hypot(hit.p[0] - p.x, hit.p[2] - p.z) - 3
      : segDist(hit.p, [p.x, y, p.z], [p.x, y + spec.h * (p.s ?? 1) * 1.6 + 1, p.z]) - spec.r - 1.5;
    if (d > 0.5) return;
    damageProp(ctx, e, base, p, part.kind, hit.w, false, hit.p, hit.d, src);
    return;
  }
  const t = trafficOf(ctx.world, e);
  const c = t?.sim.cars[part.idx];
  if (!c || c.hidden || (!c.lane && !c.conn)) return;
  // Each client's traffic runs a little apart from this one (people on crosswalks, players in the
  // way): the hit only has to be near where the car is here.
  const pose = t.sim.pose(c, {});
  if (Math.hypot(pose.x - hit.p[0], pose.z - hit.p[2]) > 60) return;
  damageTraffic(ctx, e, t, c, hit.w, false, hit.p, hit.d, base);
}

