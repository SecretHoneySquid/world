// Where a city's street props stand, and the seed of every building: plain data from the city entity,
// computed the same way by the browser (city.js draws them) and the server (server/destruct-street.js
// knows every lamp, bin and parked car it may have to break). One function for both, so the two can
// never drift apart. No three.js.
//
// Random streams. The city's shared stream (seed * 7919 + 13) places the manholes, then per block the
// street furniture, the park furniture and one draw per building (its own seed: facade.js draws
// everything else from a stream of that building's, so facades never shift the props). Newspaper
// boxes come from a stream of their own (they were added later; the older props keep their places).
//
// Placements: { kind: [{ x, y (above the city's base), z, ry, s?, extra?, style?, banner? }] } in index
// order (prop_overrides "<kind>:<index>" and damage records "p:<kind>:<index>" use these indices).

import { mulberry32 } from './noise.js';
import { cityLayout, SIDEWALK_W, CURB_H, PARKING_W } from './city-layout.js';
import { lampStyleFor } from './city-styles.js';
import { NOSE_BACK } from './street-cars.js';

export const PROP_LIST = ['lamp', 'bin', 'hydrant', 'bench', 'manhole', 'car', 'shrub', 'tree', 'person', 'newsbox'];

const cache = new WeakMap(); // city entity -> result

/** { props: { kind: [placement] }, seeds: Map(building key -> uint32) } for a city entity. */
export function cityProps(e, L = null) {
  const hit = cache.get(e);
  if (hit) return hit;
  L ??= cityLayout(e);
  const realistic = (e.look ?? 'realistic') === 'realistic';
  const rand = mulberry32((e.seed ?? 7) * 7919 + 13);
  const more = mulberry32((e.seed ?? 7) * 7919 + 977);
  const { bs, rw, z0 } = L;
  const props = Object.fromEntries(PROP_LIST.map((k) => [k, []]));
  const seeds = new Map();
  const streetProps = e.street_props ?? true;

  // Manholes along the north-south roads (the roads loop of city.js).
  for (const rx of L.roadsX) {
    for (let j = 0; j < e.blocks_z; j++) {
      const za = z0 + rw + j * (bs + rw);
      props.manhole.push({ x: rx + 2.2, y: 0.03, z: za + bs * (0.3 + rand() * 0.4), ry: rand() * 6 });
    }
  }

  const streetTrees = !!e.props?.tree?.asset || !realistic;
  const furniture = (bx1, bz1, bx2, bz2, district, park) => {
    const edge = 0.8; // from the curb
    const sides = [
      { ax: bx1, az: bz2 - edge, bxp: bx2, bzp: bz2 - edge, out: [0, 1], roadAlongZ: false },
      { ax: bx1, az: bz1 + edge, bxp: bx2, bzp: bz1 + edge, out: [0, -1], roadAlongZ: false },
      { ax: bx2 - edge, az: bz1, bxp: bx2 - edge, bzp: bz2, out: [1, 0], roadAlongZ: true },
      { ax: bx1 + edge, az: bz1, bxp: bx1 + edge, bzp: bz2, out: [-1, 0], roadAlongZ: true },
    ];
    const y = CURB_H;
    const style = lampStyleFor(e, park ? 'historic' : district);
    for (const s of sides) {
      const len = Math.hypot(s.bxp - s.ax, s.bzp - s.az);
      const dx = (s.bxp - s.ax) / len, dz = (s.bzp - s.az) / len;
      const facing = Math.atan2(s.out[0], s.out[1]);
      const at = (d) => [s.ax + dx * d, s.az + dz * d];
      if (streetProps) {
        for (let d = 12; d < len - 8; d += 30) {
          const [x, z] = at(d);
          props.lamp.push({ x, y, z, ry: facing, style, banner: style === 'ornate' && props.lamp.length % 2 === 0 });
        }
        const [bxx, bzz] = at(len * (0.25 + rand() * 0.5));
        props.bin.push({ x: bxx - s.out[0] * 0.3, y, z: bzz - s.out[1] * 0.3, ry: facing });
        if ((district === 'historic' || district === 'deco' || park) && rand() < 0.35) {
          const [x, z] = at(len * (0.2 + rand() * 0.6));
          props.bench.push({ x: x - s.out[0] * 1.2, y, z: z - s.out[1] * 1.2, ry: facing });
        }
        // Newspaper boxes by the curb, a few meters from a corner (their own stream).
        if (realistic && !park && more() < 0.4) {
          const d = more() < 0.5 ? 5.5 + more() * 2 : len - 5.5 - more() * 2;
          const [x, z] = at(d);
          props.newsbox.push({ x: x - s.out[0] * 0.1, y, z: z - s.out[1] * 0.1, ry: Math.atan2(-s.out[0], -s.out[1]), variant: more() < 0.5 ? 0 : 1 });
        }
      }
      // Street trees between the lamps, in pits near the curb.
      if (streetTrees && !park) {
        for (let d = 27; d < len - 8; d += 30) {
          const [x, z] = at(d);
          props.tree.push({ x: x - s.out[0] * 0.5, y, z: z - s.out[1] * 0.5, ry: rand() * 6, s: 0.8 + rand() * 0.3 });
        }
      }
      // A few people standing on the sidewalk (`extra` ones are left out when there are walkers).
      const standing = Math.floor(rand() * 3);
      for (let k = 0; k < standing; k++) {
        const [x, z] = at(6 + rand() * (len - 12));
        props.person.push({ x: x - s.out[0] * (1.5 + rand() * 1.8), y: y + 0.02, z: z - s.out[1] * (1.5 + rand() * 1.8), ry: facing + (rand() < 0.5 ? Math.PI / 2 : -Math.PI / 2), extra: k > 0 });
      }
      if ((e.parked_cars ?? true) && realistic) {
        const n = Math.floor(rand() * 3.2);
        for (let k = 0; k < n; k++) {
          const [x, z] = at(10 + rand() * (len - 20));
          rand(); // (was a random heading: cars now face their lane's traffic, carHeading())
          props.car.push({ x: x + s.out[0] * (edge + PARKING_W / 2), y: 0.02, z: z + s.out[1] * (edge + PARKING_W / 2), ry: carHeading(e, props.car.length, s.out) });
        }
      }
    }
    if (streetProps) {
      const corner = Math.floor(rand() * 4);
      const hx = corner % 2 ? bx2 - 1.2 : bx1 + 1.2, hz = corner < 2 ? bz1 + 1.2 : bz2 - 1.2;
      props.hydrant.push({ x: hx, y, z: hz, ry: rand() * 6 });
    }
  };

  for (const b of L.blocks) {
    const { x1: bx1, z1: bz1, x2: bx2, z2: bz2, district, park } = b;
    furniture(bx1, bz1, bx2, bz2, district, park);
    const ix1 = bx1 + SIDEWALK_W, iz1 = bz1 + SIDEWALK_W, ix2 = bx2 - SIDEWALK_W, iz2 = bz2 - SIDEWALK_W;
    const y = CURB_H;
    if (park) {
      const nTrees = 4 + Math.floor(rand() * 4);
      for (let k = 0; k < nTrees; k++) props.tree.push({ x: ix1 + 8 + rand() * (ix2 - ix1 - 16), y, z: iz1 + 8 + rand() * (iz2 - iz1 - 16), ry: rand() * 6, s: 0.85 + rand() * 0.35 });
      for (let k = 0; k < (realistic ? 22 : 10); k++) props.shrub.push({ x: ix1 + 3 + rand() * (ix2 - ix1 - 6), y, z: iz1 + 3 + rand() * (iz2 - iz1 - 6), ry: rand() * 6 });
      for (let k = 0; k < 3; k++) props.bench.push({ x: ix1 + 6 + rand() * (ix2 - ix1 - 12), y, z: iz1 + 6 + rand() * (iz2 - iz1 - 12), ry: rand() * 6 });
      for (let k = 0; k < 6; k++) props.person.push({ x: ix1 + 4 + rand() * (ix2 - ix1 - 8), y: y + 0.02, z: iz1 + 4 + rand() * (iz2 - iz1 - 8), ry: rand() * 6 });
      continue;
    }
    for (const bl of b.buildings) seeds.set(bl.key, Math.floor(rand() * 4294967296) >>> 0);
  }
  moreCars(e, L, props, realistic);
  const out = { props, seeds };
  cache.set(e, out);
  return out;
}

/**
 * The four sidewalk sides of a block, as furniture() walks them: a line `edge` m in from the curb from
 * (ax, az) to (bxp, bzp), out: the unit normal toward the road, len, (dx, dz) along it, at(d) -> [x, z].
 */
export function blockSides(b, edge = 0.8) {
  const { x1: bx1, z1: bz1, x2: bx2, z2: bz2 } = b;
  return [
    { ax: bx1, az: bz2 - edge, bxp: bx2, bzp: bz2 - edge, out: [0, 1], roadAlongZ: false },
    { ax: bx1, az: bz1 + edge, bxp: bx2, bzp: bz1 + edge, out: [0, -1], roadAlongZ: false },
    { ax: bx2 - edge, az: bz1, bxp: bx2 - edge, bzp: bz2, out: [1, 0], roadAlongZ: true },
    { ax: bx1 + edge, az: bz1, bxp: bx1 + edge, bzp: bz2, out: [-1, 0], roadAlongZ: true },
  ].map((s) => {
    const len = Math.hypot(s.bxp - s.ax, s.bzp - s.az);
    const dx = (s.bxp - s.ax) / len, dz = (s.bzp - s.az) / len;
    return { ...s, len, dx, dz, edge, at: (d) => [s.ax + dx * d, s.az + dz * d] };
  });
}

/** Seeded unit hash of integers (deterministic on every engine). */
function hashInts(...n) {
  let h = 0x9e3779b9;
  for (const v of n) {
    h = Math.imul(h ^ (v | 0), 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return (h >>> 0) / 4294967296;
}

/**
 * Where a city's street zones are (shared: the parked cars keep out of them, street-life.js draws them):
 * Map("<block index>:<side>" -> { bus: d of a bus shelter's middle along the side, or null }).
 * A shelter stands between a lamp (d = 12 + 30k) and a tree (d = 27 + 30k): d = 19.5 + 15k.
 */
export function streetZones(e, L) {
  const out = new Map();
  const realistic = (e.look ?? 'realistic') === 'realistic';
  L.blocks.forEach((b, bi) => {
    blockSides(b).forEach((s, k) => {
      let bus = null;
      if (realistic && (e.street_props ?? true) && !b.park && hashInts(e.seed ?? 7, b.i, b.j, k, 71) < (b.district === 'industrial' ? 0.06 : 0.16)) {
        const slots = [];
        for (let d = 34.5; d < s.len - 14; d += 15) slots.push(d);
        if (slots.length) bus = slots[Math.floor(hashInts(e.seed ?? 7, b.i, b.j, k, 72) * slots.length)];
      }
      out.set(`${bi}:${k}`, { bus });
    });
  });
  return out;
}

/**
 * The yaw of a car parked at the curb whose road lies toward `out`: facing the traffic of its lane
 * (right-hand traffic: the curb on the driver's right), turned for models whose nose points to -Z.
 * idx: its index among the parked cars (city.js spreads the models over them in turn).
 */
function carHeading(e, idx, out, flip = false) {
  const hx = -out[1], hz = out[0];
  const spec = e.props?.car;
  const models = spec?.asset ? [spec, ...(spec.variants ?? [])] : [];
  const m = models.length ? models[idx % models.length] : null;
  return Math.atan2(hx, hz) + ((m && NOSE_BACK.has(m.asset)) !== flip ? Math.PI : 0);
}

/**
 * The parking lanes filled up: more parked cars per block side (a share by district), from a stream of
 * their own and after every other placement, so the older cars keep their indices (damage records,
 * overrides). They keep out of the corners, the bus zones, the hydrants and the cars already there.
 */
function moreCars(e, L, props, realistic) {
  if (!realistic || !(e.parked_cars ?? true) || !(L.rw / 2 > PARKING_W + 2)) return;
  const rand = mulberry32(((e.seed ?? 7) * 7919 + 4243) >>> 0);
  const zones = streetZones(e, L);
  const old = props.car.slice();
  const lane = 0.8 + PARKING_W / 2; // from the side line out to the parking lane's middle
  const SHARE = { historic: 0.62, deco: 0.58, modern: 0.42, industrial: 0.5 };
  L.blocks.forEach((b, bi) => {
    blockSides(b).forEach((s, k) => {
      const share = b.park ? 0.3 : SHARE[b.district] ?? 0.5;
      // What is on this side already: cars (d along it), the hydrant, the bus zone.
      const taken = [];
      for (const c of old) {
        const rx = c.x - s.ax, rz = c.z - s.az;
        if (Math.abs(rx * s.out[0] + rz * s.out[1] - lane) > 0.8) continue;
        const d = rx * s.dx + rz * s.dz;
        if (d > -6 && d < s.len + 6) taken.push([d - 5.6, d + 5.6]);
      }
      for (const h of props.hydrant) {
        const rx = h.x - s.ax, rz = h.z - s.az;
        if (Math.abs(rx * s.out[0] + rz * s.out[1]) > 1.5) continue;
        const d = rx * s.dx + rz * s.dz;
        taken.push([d - 4.5, d + 4.5]);
      }
      const bus = zones.get(`${bi}:${k}`)?.bus;
      if (bus != null) taken.push([bus - 13, bus + 9]);
      // Walk the curb in car-length steps with gaps of 0.8 to 2.6 m; a share of the spots is taken.
      for (let d = 7.5 + rand() * 3; d < s.len - 7.5; ) {
        const lenCar = 4.6, gap = 0.8 + rand() * 1.8;
        const mid = d + lenCar / 2;
        const free = !taken.some(([a, c]) => mid > a && mid < c);
        if (free && rand() < share) {
          const [x, z] = s.at(mid);
          const t = lane + (rand() - 0.5) * 0.3;
          const idx = props.car.length;
          props.car.push({ x: x + s.out[0] * t, y: 0.02, z: z + s.out[1] * t, ry: carHeading(e, idx, s.out, rand() < 0.04) + (rand() - 0.5) * 0.05 });
          taken.push([mid - 5.2, mid + 5.2]);
        }
        d += lenCar + gap;
      }
    });
  });
}

/** The kinds a city draws (city.js placeProps): realistic ones have trees only with a tree model. */
export function drawnKinds(e) {
  const realistic = (e.look ?? 'realistic') === 'realistic';
  return realistic ? ['lamp', 'bin', 'hydrant', 'bench', 'shrub', 'car', 'newsbox', ...(e.props?.tree?.asset ? ['tree'] : [])] : ['lamp', 'tree', 'shrub', 'bench'];
}
