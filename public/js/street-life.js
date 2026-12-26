// The lived-in layer of a realistic city's streets (street-kit.js buildRoadDetails builds it):
//
//   clutter   bus shelters, bike racks with bikes, café tables in front of cafés and bars, sandwich
//             boards, planters and bollards at tower lobbies, parking meters and pay stations, trash
//             bags, utility cabinets at signalized corners, mailboxes, sidewalk sheds (some with a
//             construction fence under them), fences round empty lots, work zones of cones and
//             barrels in parking lanes, utility poles with overhead wires on industrial streets.
//             Models: street-props-kit.js. All of it is ONE THREE.BatchedMesh with one material
//             (one draw and one shadow draw); instances out of their range (by kind) are hidden four
//             times a second, the renderer culls the rest per camera. Decoration only: not breakable,
//             but whatever stands in a pit's opening (destruct-pits.js) is taken away.
//   lamps     the street lamps' light at night: the nearest lamps (6 at high, 8 at ultra) are real
//             point lights that light the sidewalk, the road, the people, cars and the lower facades;
//             every other lamp lays a soft pool on the ground and a wash on the facade behind it
//             (additive decals, coloured by lamp style: warm globes, neutral LED, orange sodium). The
//             two cross-fade, so a lamp never pops. Broken lamps (destruct-street.js darkens them in
//             city.js's own pool decals, which this layer replaces) stay dark.
//
// Placements are seeded (noise.js mulberry32 on e.seed), never the city's shared stream; what the
// server must know (parked cars, the bus zones they keep out of) is in city-props.js.

import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { CURB_H, SIDEWALK_W, PARKING_W } from './city-layout.js';
import { blockSides, streetZones } from './city-props.js';
import { buildingPlan, planOpenings } from './facade-plan.js';
import { shopFronts, shopFamily } from './storefront-plan.js';
import { clutterGeometry, clutterMaterial, poleWirePoints } from './street-props-kit.js';

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Drawn within (m) by kind.
// (Small pieces a few pixels tall beyond ~100 m: their ranges were up to half again longer, about 0.2 ms
// of draws and shadow draws on a downtown street at 1440p.)
const RANGE = { bags: 70, aboard: 70, meter: 85, cones: 110, bollard: 85, mailbox: 90, cabinet: 110, bikerack: 95, cafe: 120, planter: 120, shelter: 220, shed: 220, hoarding: 220, pole: 280 };

/** Night factor (0 day .. 1 night, env.js) -> how far the street lamps are on. */
export const lampsOn = (night) => smooth(0.03, 0.3, night ?? 0);

// ---- what stands where -----------------------------------------------------------------------------

/**
 * Every exposed ground floor of a block as seen from its sidewalk sides: [{ k (block side), u0, u1
 * (along the side), ground, shops: [{ u0, u1, trade, door }], district, hidden }].
 */
function frontages(b, sides) {
  const out = [];
  for (const bl of b.buildings) {
    let plan;
    try {
      plan = buildingPlan(bl, 0);
    } catch {
      continue;
    }
    for (const seg of plan.segs) {
    if (seg.upper) continue;
    for (const sd of seg.sides) {
      if (!sd.exposed || !sd.dir) continue;
      const k = sides.findIndex((s) => s.out[0] === sd.nrm[0] && s.out[1] === sd.nrm[1]);
      if (k < 0) continue;
      const s = sides[k];
      const proj = (u) => {
        const wx = sd.ax + sd.dir[0] * u, wz = sd.az + sd.dir[1] * u;
        return [(wx - s.ax) * s.dx + (wz - s.az) * s.dz, (wx - s.ax) * -s.out[0] + (wz - s.az) * -s.out[1]];
      };
      const [ua, v] = proj(0), [ub] = proj(sd.L);
      if (Math.abs(v - SIDEWALK_W) > 0.6) continue; // set back from the sidewalk (a plaza): not a frontage
      const f = { k, u0: Math.min(ua, ub), u1: Math.max(ua, ub), ground: seg.ground, shops: [], district: bl.district, hidden: !!bl.hidden };
      if (!bl.hidden && seg.ground === 'shops' && seg.win) {
        const ops = planOpenings(seg, sd, 0);
        if (ops.length) {
          for (const sh of shopFronts(bl.key, sd.name, shopFamily(plan.style), ops, seg.awnings)) {
            const door = ops.slice(sh.i0, sh.i1 + 1).find((o) => o.kind === 2) ?? ops[sh.i0];
            const [a] = proj(sh.u0), [c] = proj(sh.u1), [d] = proj((door.u0 + door.u1) / 2);
            f.shops.push({ u0: Math.min(a, c), u1: Math.max(a, c), trade: sh.trade, door: d });
          }
        }
      }
      out.push(f);
    }
    }
  }
  return out;
}

/** The clutter of a city: [{ kind, v, x, z, ry, sx, sz }] (y on the sidewalk or the road, see `road`). */
function placeClutter(e, L, props) {
  const rand = mulberry32(((e.seed ?? 7) * 3266489917 + 0xc1a7) >>> 0);
  const rr = (a, b) => a + rand() * (b - a);
  const items = [];
  const zones = streetZones(e, L);
  // A few variants of each kind per city (each distinct model in view is a draw of the batch per pass).
  const pal = mulberry32(((e.seed ?? 7) * 40503 + 0x9a1) >>> 0);
  const two = (n) => {
    const a = Math.floor(pal() * n);
    return [a, (a + 1 + Math.floor(pal() * (n - 1))) % n];
  };
  const PAL = {
    bikerack: [1, 3], cafe: two(4), aboard: two(4), bags: two(4), planterShop: pal() < 0.5 ? 1 : 3, planterLobby: pal() < 0.5 ? 0 : 2,
    bollard: pal() < 0.5 ? 0 : 1, bollardOld: pal() < 0.5 ? 2 : 3, shelter: pal() < 0.5 ? 0 : 1, meter: pal() < 0.5 ? 0 : 1,
    shedBlue: pal() < 0.35, hoard: two(4), fence: pal() < 0.5 ? 4 : 5, cabinet: pal() < 0.6 ? 0 : 1,
  };
  const of = (list) => list[Math.floor(rand() * list.length)];
  const parking = L.rw / 2 > PARKING_W + 2;
  const nx = L.roadsX.length, nz = L.roadsZ.length;
  const signalAt = (x, z) => {
    const i = L.roadsX.findIndex((r) => Math.abs(r - x) < L.rw), j = L.roadsZ.findIndex((r) => Math.abs(r - z) < L.rw);
    if (i < 0 || j < 0) return false;
    return (j > 0) + (i < nx - 1) + (j < nz - 1) + (i > 0) >= 3;
  };
  // Existing props, for keeping clear of them: [x, z, radius].
  const solid = [];
  for (const p of props.lamp ?? []) solid.push([p.x, p.z, 0.45]);
  for (const p of props.tree ?? []) solid.push([p.x, p.z, 0.9]);
  for (const p of props.bin ?? []) solid.push([p.x, p.z, 0.45]);
  for (const p of props.hydrant ?? []) solid.push([p.x, p.z, 0.6]);
  for (const p of props.bench ?? []) solid.push([p.x, p.z, 1.1]);
  for (const p of props.newsbox ?? []) solid.push([p.x, p.z, 0.9]);
  const cars = props.car ?? [];

  L.blocks.forEach((b, bi) => {
    const sides = blockSides(b, 0);
    const fronts = b.park ? [] : frontages(b, sides);
    const near = solid.filter(([x, z]) => x > b.x1 - 2 && x < b.x2 + 2 && z > b.z1 - 2 && z < b.z2 + 2);
    sides.forEach((s, k) => {
      const n = [-s.out[0], -s.out[1]];
      const W = (u, v) => [s.ax + s.dx * u + n[0] * v, s.az + s.dz * u + n[1] * v];
      const ry = Math.atan2(s.out[0], s.out[1]);
      // Local +X of a kit item placed with ry runs along +u when sgn > 0.
      const sgn = Math.cos(ry) * s.dx - Math.sin(ry) * s.dz > 0 ? 1 : -1;
      // Occupied rectangles in (u, v): the props already here, then what is placed.
      const occ = [];
      for (const [x, z, r] of near) {
        const u = (x - s.ax) * s.dx + (z - s.az) * s.dz, v = (x - s.ax) * n[0] + (z - s.az) * n[1];
        if (v > -1 && v < SIDEWALK_W + 1 && u > -2 && u < s.len + 2) occ.push([u - r, u + r, v - r, v + r]);
      }
      const free = (u0, u1, v0, v1) => u0 > 0.6 && u1 < s.len - 0.6 && !occ.some((o) => u0 < o[1] && u1 > o[0] && v0 < o[3] && v1 > o[2]);
      const take = (u0, u1, v0, v1) => occ.push([u0, u1, v0, v1]);
      const put = (kind, v, u, vv, extra = {}) => {
        const [x, z] = W(u, vv);
        items.push({ kind, v, x, z, ry: extra.ry ?? ry, sx: extra.sx ?? 1, sz: extra.sz ?? 1, road: !!extra.road });
      };
      /** Tries a few spots in [ua, ub] for a w x (v0..v1) item. Returns u or null. */
      const spot = (w, v0, v1, ua = 1, ub = s.len - 1, tries = 8) => {
        for (let t = 0; t < tries; t++) {
          const u = rr(ua + w / 2, ub - w / 2);
          if (free(u - w / 2, u + w / 2, v0, v1)) return u;
        }
        return null;
      };
      const district = b.district;
      const mine = fronts.filter((f) => f.k === k);

      // Bus shelter (city-props.js streetZones: the parked cars keep clear of it).
      const bus = zones.get(`${bi}:${k}`)?.bus;
      if (bus != null && !b.park) {
        put('shelter', PAL.shelter, bus, 1.95);
        take(bus - 2.8, bus + 2.8, 0.6, 3);
        const [x, z] = W(bus - 3.4, 0.55);
        if (rand() < 0.5) items.push({ kind: 'bags', v: of(PAL.bags), x, z, ry: rand() * 6, sx: 1, sz: 1 });
      }
      if (b.park) return;

      // Sidewalk sheds over part of a building's frontage, between two street trees; often a fence
      // under them along the facade. Runs of 3 m bays: start bay, middle bays, end bay.
      for (const f of mine) {
        if (f.hidden || f.u1 - f.u0 < 12 || rand() > (district === 'historic' ? 0.05 : 0.025)) continue;
        const ua = Math.max(f.u0 + 0.5, 1.5), ub = Math.min(f.u1 - 0.5, s.len - 1.5);
        // The longest stretch of [ua, ub] clear of trees and benches in the shed's band (v 1.5 .. 4.5).
        const cuts = occ.filter((o) => o[3] > 1.5 && o[2] < SIDEWALK_W).map((o) => [o[0] - 0.4, o[1] + 0.4]).sort((p, q) => p[0] - q[0]);
        let best = null, at = ua;
        for (const [c0, c1] of [...cuts, [ub, ub]]) {
          const end = Math.min(c0, ub);
          if (end - at > (best ? best[1] - best[0] : 0)) best = [at, end];
          at = Math.max(at, c1);
        }
        if (!best || best[1] - best[0] < 9) continue;
        const nb = Math.min(6, Math.floor((best[1] - best[0]) / 3));
        const u0 = (best[0] + best[1]) / 2 - (nb * 3) / 2;
        const blue = PAL.shedBlue;
        const depth = SIDEWALK_W - 1.55;
        for (let q = 0; q < nb; q++) {
          // Along +u: the first bay is the run's start if local +X runs along +u, else its end.
          const first = q === 0, last = q === nb - 1;
          const startV = blue ? 5 : 3, endV = blue ? 4 : 2, midV = blue ? 1 : 0;
          const v = first ? (sgn > 0 ? startV : endV) : last ? (sgn > 0 ? endV : startV) : midV;
          put('shed', v, u0 + 1.5 + q * 3, 1.55, { sz: depth / 3.8 });
        }
        take(u0, u0 + nb * 3, 1.4, SIDEWALK_W);
        if (rand() < 0.4) {
          const vh = of(PAL.hoard);
          for (let q = 0; q < nb; q++) put('hoarding', vh, u0 + 1.5 + q * 3, SIDEWALK_W - 1.25);
        }
      }
      // A fence round an empty lot.
      for (const f of mine) {
        if (!f.hidden) continue;
        const vh = PAL.fence;
        for (let u = f.u0 + 1.5; u < f.u1 - 1.4; u += 3) put('hoarding', vh, u, SIDEWALK_W - 0.15);
      }
      // Café tables in front of cafés, bars and restaurants; sandwich boards at some shop doors.
      for (const f of mine) {
        for (const sh of f.shops) {
          const eat = sh.trade === 'cafe' || sh.trade === 'bakery' || sh.trade === 'bar' || sh.trade === 'food';
          if (eat && rand() < 0.62) {
            const n = Math.max(1, Math.min(4, Math.floor((sh.u1 - sh.u0 - 1.2) / 2.2)));
            const v0 = SIDEWALK_W - 1.0;
            for (let q = 0; q < n; q++) {
              const u = sh.u0 + 0.9 + 1.1 + q * 2.2;
              if (Math.abs(u - sh.door) < 1.3 || !free(u - 1, u + 1, v0 - 0.8, v0 + 0.8)) continue;
              put('cafe', of(PAL.cafe), u, v0, { ry: ry + (rand() - 0.5) * 0.3 });
              take(u - 1, u + 1, v0 - 0.8, v0 + 0.8);
            }
          }
          if ((eat || sh.trade === 'salon' || sh.trade === 'books') && rand() < 0.38) {
            const u = sh.door + (rand() < 0.5 ? -1.6 : 1.6);
            if (free(u - 0.4, u + 0.4, SIDEWALK_W - 1.0, SIDEWALK_W - 0.2)) {
              put('aboard', of(PAL.aboard), u, SIDEWALK_W - 0.6, { ry: ry + (rand() - 0.5) * 0.25 });
              take(u - 0.4, u + 0.4, SIDEWALK_W - 1.0, SIDEWALK_W - 0.2);
            }
          }
          if (sh.trade !== 'vacant' && rand() < 0.12) {
            const u = sh.door + (rand() < 0.5 ? -1.4 : 1.4);
            if (free(u - 0.6, u + 0.6, SIDEWALK_W - 1.2, SIDEWALK_W - 0.1)) {
              put('planter', PAL.planterShop, u, SIDEWALK_W - 0.65);
              take(u - 0.6, u + 0.6, SIDEWALK_W - 1.2, SIDEWALK_W - 0.1);
            }
          }
        }
        // Tower lobbies: planters along the glass, now and then a row of bollards.
        if (f.ground === 'lobby' && !f.hidden && f.u1 - f.u0 > 10) {
          if (rand() < 0.55) {
            const v = PAL.planterLobby;
            for (let u = f.u0 + 3; u < f.u1 - 3; u += rr(6, 9)) {
              if (!free(u - 1.3, u + 1.3, SIDEWALK_W - 1.4, SIDEWALK_W - 0.1)) continue;
              put('planter', v, u, SIDEWALK_W - 0.75);
              take(u - 1.3, u + 1.3, SIDEWALK_W - 1.4, SIDEWALK_W - 0.1);
            }
          } else if (rand() < 0.6) {
            const v = f.district === 'modern' ? PAL.bollard : PAL.bollardOld;
            const ua = rr(f.u0 + 2, f.u1 - 12);
            for (let u = ua; u < Math.min(f.u1 - 2, ua + rr(8, 14)); u += 1.6) {
              if (!free(u - 0.2, u + 0.2, 2.6, 3.0)) continue;
              put('bollard', v, u, 2.8);
            }
          }
        }
      }
      // Bike racks in the furniture zone.
      if ((district === 'historic' || district === 'modern' || district === 'deco') && rand() < 0.5) {
        for (let q = rand() < 0.3 ? 2 : 1; q > 0; q--) {
          const u = spot(3.2, 0.45, 2.35);
          if (u == null) break;
          put('bikerack', of(PAL.bikerack), u, 1.4);
          take(u - 1.6, u + 1.6, 0.45, 2.35);
        }
      }
      // Parking meters along the parking lane (historic) or a pay station or two (elsewhere).
      if (parking && rand() < 0.55) {
        if (district === 'historic' || district === 'deco') {
          const dbl = PAL.meter === 1;
          for (let u = rr(8, 12); u < s.len - 8; u += dbl ? 13 : 6.5) {
            if (!free(u - 0.25, u + 0.25, 0.25, 0.7)) continue;
            put('meter', dbl ? 1 : 0, u, 0.45);
            take(u - 0.25, u + 0.25, 0.25, 0.7);
          }
        } else {
          for (let q = rand() < 0.4 ? 2 : 1; q > 0; q--) {
            const u = spot(0.9, 0.3, 1.1, 8, s.len - 8);
            if (u == null) break;
            put('meter', 2, u, 0.65);
            take(u - 0.45, u + 0.45, 0.3, 1.1);
          }
        }
      }
      // A utility cabinet near a signalized corner, a mailbox near a corner.
      for (const [uc, end] of [[0, s.at(0)], [s.len, s.at(s.len)]]) {
        const cx = end[0] + s.out[0] * 6, cz = end[1] + s.out[1] * 6;
        if (signalAt(cx, cz) && rand() < 0.45) {
          const u = uc ? rr(s.len - 9, s.len - 6) : rr(6, 9);
          if (free(u - 0.7, u + 0.7, 0.3, 1.2)) {
            put('cabinet', PAL.cabinet, u, 0.7);
            take(u - 0.7, u + 0.7, 0.3, 1.2);
          }
        }
      }
      if (district !== 'industrial' && rand() < 0.22) {
        const u = rand() < 0.5 ? rr(9, 14) : rr(s.len - 14, s.len - 9);
        if (free(u - 0.4, u + 0.4, 0.3, 1.1)) {
          put('mailbox', 0, u, 0.7);
          take(u - 0.4, u + 0.4, 0.3, 1.1);
        }
      }
      // Trash bags: at the curb by a bin or anywhere for pickup; now and then at a building front.
      const bagsP = district === 'historic' || district === 'industrial' ? 0.45 : 0.25;
      for (let q = 0; q < 2; q++) {
        if (rand() > bagsP) continue;
        const front = rand() < 0.35;
        const u = spot(1.4, front ? SIDEWALK_W - 1.2 : 0.2, front ? SIDEWALK_W - 0.1 : 1.1);
        if (u == null) continue;
        put('bags', of(PAL.bags), u, front ? SIDEWALK_W - 0.6 : 0.6, { ry: rand() * 6 });
        take(u - 0.7, u + 0.7, front ? SIDEWALK_W - 1.2 : 0.2, front ? SIDEWALK_W - 0.1 : 1.1);
      }
      // A work zone in the parking lane: barrels, cones, a barricade (where no car is parked).
      if (parking && rand() < 0.07) {
        const u = rr(14, s.len - 14);
        const [px, pz] = W(u, -PARKING_W / 2 - 0.2);
        if (!cars.some((c) => (c.x - px) ** 2 + (c.z - pz) ** 2 < 49)) {
          for (let q = -3; q <= 3; q += 1.5) {
            const v = q === 0 ? 2 : Math.abs(q) > 2 ? 1 : 0;
            put('cones', v, u + q, -PARKING_W / 2 - 0.2 + rr(-0.3, 0.3), { road: true, ry: v === 2 ? ry + Math.PI / 2 : rand() * 6 });
          }
        }
      }
    });
    // Utility poles on industrial streets (two of a block's sides), wires strung between them.
    if (b.district === 'industrial' && !b.park) {
      [0, 2].forEach((k) => {
        const s = sides[k];
        const n = [-s.out[0], -s.out[1]];
        const ry = Math.atan2(s.out[0], s.out[1]) + Math.PI / 2; // crossarm (local Z) along the curb
        for (let u = 19.5; u < s.len - 6; u += 30) {
          items.push({ kind: 'pole', v: rand() < 0.3 ? 1 : 0, x: s.ax + s.dx * u + n[0] * 0.45, z: s.az + s.dz * u + n[1] * 0.45, ry, sx: 1, sz: 1, wireRun: `${bi}:${k}` });
        }
      });
    }
  });
  return items;
}

/** Overhead wires between consecutive poles of a run: one merged mesh of thin sagging tubes. */
function wireMesh(items, y) {
  const runs = new Map();
  for (const it of items) if (it.kind === 'pole') (runs.get(it.wireRun) ?? runs.set(it.wireRun, []).get(it.wireRun)).push(it);
  const pos = [], idx = [];
  const tube = (a, b, sag, r) => {
    const SEG = 12, RAD = 3;
    const base = pos.length / 3;
    const dir = new THREE.Vector3().subVectors(b, a);
    const side = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const c = new THREE.Vector3().lerpVectors(a, b, t);
      c.y -= sag * 4 * t * (1 - t);
      for (let j = 0; j < RAD; j++) {
        const ang = (j / RAD) * Math.PI * 2;
        pos.push(c.x + (side.x * Math.cos(ang)) * r, c.y + up.y * Math.sin(ang) * r, c.z + (side.z * Math.cos(ang)) * r);
      }
    }
    for (let i = 0; i < SEG; i++) {
      for (let j = 0; j < RAD; j++) {
        const a0 = base + i * RAD + j, a1 = base + i * RAD + ((j + 1) % RAD), b0 = a0 + RAD, b1 = a1 + RAD;
        idx.push(a0, b0, a1, a1, b0, b1);
      }
    }
  };
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
  for (const list of runs.values()) {
    for (let i = 0; i + 1 < list.length; i++) {
      const A = list[i], B = list[i + 1];
      const pa = poleWirePoints(A.v), pb = poleWirePoints(B.v);
      pa.forEach((p, k) => {
        const a = new THREE.Vector3(...p).applyMatrix4(m.compose(new THREE.Vector3(A.x, y, A.z), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), A.ry), one));
        const b = new THREE.Vector3(...pb[k]).applyMatrix4(m.compose(new THREE.Vector3(B.x, y, B.z), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), B.ry), one));
        tube(a, b, 0.55 + k * 0.08, k === 4 ? 0.022 : 0.012);
      });
    }
  }
  if (!pos.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: '#1c1d1e', roughness: 0.6, metalness: 0.2, name: 'overhead wires' }));
  mesh.name = 'overhead wires';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.userData.noPits = true;
  mesh.raycast = () => {};
  return mesh;
}

/** The clutter as one BatchedMesh; instances shown within their kind's range. */
class ClutterBatch {
  constructor(items, y0, parent) {
    // Instances sorted by geometry, so the renderer draws each geometry's visible run at once.
    const keyOf = (it) => `${it.kind}:${it.v}`;
    items.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
    const geos = new Map();
    let nv = 0;
    for (const it of items) {
      const k = keyOf(it);
      if (geos.has(k)) continue;
      const g = clutterGeometry(it.kind, it.v);
      geos.set(k, { g, id: -1 });
      nv += g.attributes.position.count;
    }
    const mesh = (this.mesh = new THREE.BatchedMesh(items.length, nv, 0, clutterMaterial()));
    for (const rec of geos.values()) rec.id = mesh.addGeometry(rec.g);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    this.items = items;
    for (const it of items) {
      const id = mesh.addInstance(geos.get(keyOf(it)).id);
      p.set(it.x, y0 + (it.road ? 0.022 : CURB_H), it.z);
      q.setFromAxisAngle(Y, it.ry);
      sc.set(it.sx ?? 1, 1, it.sz ?? 1);
      mesh.setMatrixAt(id, m.compose(p, q, sc));
      mesh.setVisibleAt(id, false);
      it.id = id;
      it.r2 = (RANGE[it.kind] ?? 150) ** 2;
      it.on = false;
      it.gone = false;
    }
    // In range (cull(), a few times a second) and in view of the camera drawing (the renderer, per pass).
    mesh.perObjectFrustumCulled = true;
    mesh.sortObjects = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = 'street clutter';
    mesh.raycast = () => {};
    parent.add(mesh);
  }

  /** Shows the instances in range of the camera (a few times a second). */
  cull(cam) {
    const mesh = this.mesh;
    for (const it of this.items) {
      const on = !it.gone && (it.x - cam.x) ** 2 + (it.z - cam.z) ** 2 < it.r2;
      if (on !== it.on) {
        it.on = on;
        mesh.setVisibleAt(it.id, on);
      }
    }
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.dispose(); // (the kit's geometries and material are shared and kept)
  }
}

// ---- lamp light ---------------------------------------------------------------------------------------

// Per lamp style: light colour (linear), point light intensity (cd), its reach (m), and how much of its
// light reaches up the facade (cut-off heads light little above themselves).
const LAMP_LIGHT = {
  ornate: { color: [1.0, 0.74, 0.5], I: 34, reach: 26, wall: 1 },
  modern: { color: [1.0, 0.9, 0.78], I: 75, reach: 34, wall: 0.55 },
  cobra: { color: [1.0, 0.6, 0.27], I: 80, reach: 36, wall: 0.5 },
};
const ALBEDO = 0.3; // the decals' stand-in for what they light (a pool is light, not a lit surface)

let poolTex = null, washTex = null;
function falloffTexture(fn) {
  const N = 128;
  const data = new Uint16Array(N * N * 4);
  const one = THREE.DataUtils.toHalfFloat(1);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const v = Math.max(0, fn((i + 0.5) / N, (j + 0.5) / N));
      const k = (j * N + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = THREE.DataUtils.toHalfFloat(v);
      data[k + 3] = one;
    }
  }
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.HalfFloatType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
// Ground under a lamp h high, over a disc of radius 3h: E(r) / E(0) = (1 + (r/h)^2)^-1.5, to 0 at the rim.
const poolTexture = () =>
  (poolTex ??= falloffTexture((u, v) => {
    const r = Math.hypot(u - 0.5, v - 0.5) * 6; // in h
    const e = (1 + r * r) ** -1.5, rim = (1 + 9) ** -1.5;
    return r >= 3 ? 0 : (e - rim) / (1 - rim);
  }));
// A wall D from the lamp, over 6D x 6D, the lamp at (0.5, 0.4): E / E(0) = (1 + (x^2 + y^2)/D^2)^-1.5.
const washTexture = () =>
  (washTex ??= falloffTexture((u, v) => {
    const x = (u - 0.5) * 6, y = (v - 0.4) * 6;
    const r2 = x * x + y * y;
    const e = (1 + r2) ** -1.5, rim = (1 + 9) ** -1.5;
    return Math.max(0, (e - rim) / (1 - rim)) * smooth(0, 0.08, Math.min(u, 1 - u, 1 - v));
  }));

class LampLight {
  constructor({ lamps, heads, y0, parent, fronts, count }) {
    this.parent = parent;
    this.lamps = lamps.map((p, idx) => {
      const style = LAMP_LIGHT[p.style] ? p.style : 'ornate';
      const hs = heads(style);
      const hx = hs.reduce((s, h) => s + h[0], 0) / hs.length, hy = hs[0][1], hz = hs.reduce((s, h) => s + h[2], 0) / hs.length;
      const c = Math.cos(p.ry), s = Math.sin(p.ry);
      const x = p.x + hx * c + hz * s, z = p.z - hx * s + hz * c;
      return { idx, style, x, z, y: y0 + CURB_H + hy + (style === 'ornate' ? 0.2 : -0.12), h: hy + (style === 'ornate' ? 0.2 : -0.1), p, w: 0, slot: -1, broken: false };
    });
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mk = (map, name) => {
      const m = new THREE.MeshBasicMaterial({ map, color: '#ffffff', transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, toneMapped: true, fog: true });
      m.name = name;
      return m;
    };
    // Ground pools.
    this.poolMat = mk(poolTexture(), 'lamp pools');
    this.pools = new THREE.InstancedMesh(geo, this.poolMat, Math.max(1, this.lamps.length));
    const tmp = new THREE.Object3D();
    this.lamps.forEach((l, i) => {
      const r = 3 * l.h;
      tmp.position.set(l.x, y0 + CURB_H + 0.02, l.z);
      tmp.rotation.set(0, 0, 0);
      tmp.scale.set(2 * r, 1, 2 * r);
      tmp.updateMatrix();
      this.pools.setMatrixAt(i, tmp.matrix);
      this.pools.setColorAt(i, new THREE.Color(0, 0, 0));
    });
    // Facade washes, where a facade stands behind the lamp: [lamp, matrix].
    const washes = [];
    for (const l of this.lamps) {
      const f = fronts(l.p.x, l.p.z);
      if (!f) continue;
      const D = f.dist + Math.max(0, (l.x - l.p.x) * f.n[0] + (l.z - l.p.z) * f.n[1]);
      const size = 6 * D;
      tmp.position.set(f.x, l.y + 0.1 * size, f.z); // the lamp at 40% of the quad's height
      tmp.rotation.set(0, Math.atan2(f.n[0], f.n[1]), 0); // facing the street
      tmp.scale.set(size, size, 1);
      tmp.updateMatrix();
      washes.push([l, tmp.matrix.clone(), D]);
    }
    this.washMat = mk(washTexture(), 'lamp washes');
    this.washMat.polygonOffsetFactor = -2;
    this.washMat.polygonOffsetUnits = -8;
    this.washes = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), this.washMat, Math.max(1, washes.length));
    this.washOf = washes.map(([l, m, D], i) => {
      this.washes.setMatrixAt(i, m);
      this.washes.setColorAt(i, new THREE.Color(0, 0, 0));
      l.wash = i;
      l.D = D;
      return l;
    });
    this.washes.count = washes.length;
    for (const m of [this.pools, this.washes]) {
      m.renderOrder = 3;
      m.frustumCulled = false;
      m.castShadow = m.receiveShadow = false;
      m.raycast = () => {};
      m.userData.noPits = true;
      m.computeBoundingSphere();
      parent.add(m);
    }
    this.pools.name = 'lamp pools';
    this.washes.name = 'lamp washes';
    // The real lights: a fixed number (their count is part of every material's shader).
    this.lights = [];
    for (let i = 0; i < count; i++) {
      const L = new THREE.PointLight('#ffffff', 0, 30, 2);
      L.castShadow = false;
      L.userData.lamp = null;
      parent.add(L);
      this.lights.push(L);
    }
    this.timer = 0;
    this.on = -1;
    this.cityPools = undefined; // city.js's own pool decals (found once): hidden, read for broken lamps
  }

  /** city.js's pools (one instance per lamp, additive): destruct-street.js zeroes a broken lamp's. */
  #cityPools() {
    if (this.cityPools !== undefined && this.cityPools?.parent) return this.cityPools;
    this.cityPools = this.parent.children.find((o) => o.isInstancedMesh && o !== this.pools && o.count === this.lamps.length && o.material?.blending === THREE.AdditiveBlending && !o.material?.name) ?? null;
    if (this.cityPools) this.cityPools.visible = false;
    return this.cityPools;
  }

  update(dt, camera, night) {
    const k = lampsOn(night);
    const cam = camera.position;
    this.timer -= dt;
    const pools = this.#cityPools();
    if (k <= 0.002) {
      if (this.on !== 0) {
        this.on = 0;
        this.pools.visible = this.washes.visible = false;
        for (const L of this.lights) (L.intensity = 0), (L.userData.lamp = null);
        for (const l of this.lamps) (l.w = 0), (l.slot = -1), (l.left = -1);
      }
      return;
    }
    this.on = 1;
    this.pools.visible = this.washes.visible = true;
    // Broken lamps (city.js's pool instance zeroed), a few times a second.
    if (this.timer <= 0) {
      this.timer = 0.25;
      if (pools) {
        const a = pools.instanceMatrix.array;
        for (const l of this.lamps) l.broken = a[l.idx * 16] === 0 && a[l.idx * 16 + 5] === 0;
      }
      // Which lamps get a real light: the nearest, those ahead of the camera first.
      camera.getWorldDirection(_dir);
      const want = [];
      for (const l of this.lamps) {
        if (l.broken) continue;
        const dx = l.x - cam.x, dz = l.z - cam.z, d = Math.hypot(dx, dz);
        if (d > 110) continue;
        const ahead = (dx * _dir.x + dz * _dir.z) / (d || 1);
        want.push([d * (ahead > -0.2 ? 1 : 1.8), l]);
      }
      want.sort((a, b) => a[0] - b[0]);
      this.want = new Set(want.slice(0, this.lights.length).map((x) => x[1]));
    }
    // Fade toward the wanted set; a lamp takes a light while its weight is above 0.
    const rate = dt * 2.5;
    for (const L of this.lights) {
      const l = L.userData.lamp;
      if (!l) continue;
      l.w = this.want?.has(l) && !l.broken ? Math.min(1, l.w + rate) : Math.max(0, l.w - rate);
      if (l.w <= 0) {
        l.slot = -1;
        L.userData.lamp = null;
      }
    }
    if (this.want) {
      for (const l of this.want) {
        if (l.slot >= 0) continue;
        const free = this.lights.find((L) => !L.userData.lamp);
        if (!free) break;
        free.userData.lamp = l;
        l.slot = this.lights.indexOf(free);
        l.w = 0;
      }
    }
    for (const L of this.lights) {
      const l = L.userData.lamp;
      if (!l) {
        L.intensity = 0;
        continue;
      }
      const s = LAMP_LIGHT[l.style];
      L.position.set(l.x, l.y, l.z);
      L.color.setRGB(...s.color);
      L.distance = s.reach;
      L.intensity = s.I * k * smooth(0, 1, l.w);
    }
    // Decals: what the real light does not (written again only for lamps whose share changed).
    const c = _c;
    let dirty = false;
    for (const l of this.lamps) {
      const s = LAMP_LIGHT[l.style];
      const left = l.broken ? 0 : k * (1 - smooth(0, 1, l.w));
      if (left === l.left) continue;
      l.left = left;
      dirty = true;
      const g = (ALBEDO * s.I) / (Math.PI * l.h * l.h) * left;
      this.pools.setColorAt(l.idx, c.setRGB(s.color[0] * g, s.color[1] * g, s.color[2] * g));
      if (l.wash != null) {
        const gw = (0.3 * s.I * s.wall) / (Math.PI * l.D * l.D) * left;
        this.washes.setColorAt(l.wash, c.setRGB(s.color[0] * gw, s.color[1] * gw, s.color[2] * gw));
      }
    }
    if (dirty) {
      this.pools.instanceColor.needsUpdate = true;
      if (this.washes.instanceColor) this.washes.instanceColor.needsUpdate = true;
    }
  }

  dispose() {
    for (const m of [this.pools, this.washes]) {
      m.removeFromParent();
      m.geometry.dispose();
      m.material.dispose();
      m.dispose();
    }
    for (const L of this.lights) (L.removeFromParent(), L.dispose());
    if (this.cityPools?.parent) this.cityPools.visible = true;
  }
}
const _dir = new THREE.Vector3(), _c = new THREE.Color();

/**
 * Real lamp lights by quality: ultra 4, high 2, below none (the decals alone: pools and facade washes
 * light the rest). Their count is part of every lit material's shader, so each light costs on every
 * lit pixel all day, also while the lamps are off (at 8 on ultra and 6 on high, about 0.1 ms each at
 * 1440p); the nearest lamps ahead get them, which is where a real light's shading shows.
 */
function lightCount() {
  try {
    const own = localStorage.getItem('world.streetLights'); // (dev: a fixed count, for measuring)
    if (own != null && own !== '' && Number.isFinite(+own)) return Math.max(0, Math.min(16, Math.round(+own)));
    const q = localStorage.getItem('world.quality.gpu') || localStorage.getItem('world.quality') || 'high';
    return q === 'ultra' ? 4 : q === 'high' ? 2 : 0;
  } catch {
    return 6;
  }
}

// ---- the layer ----------------------------------------------------------------------------------------

/**
 * The street life of a realistic city: { update(dt, camera, night), dispose(), stats() }.
 * props: city-props.js placements (y above the base); heads(style): street-kit.js lampHeads.
 */
export function buildStreetLife({ e, L, y0, parent, props, heads }) {
  const t0 = performance.now();
  const items = (e.street_props ?? true) ? placeClutter(e, L, props) : [];
  const batch = items.length ? new ClutterBatch(items, y0, parent) : null;
  const wires = wireMesh(items, y0 + CURB_H);
  if (wires) parent.add(wires);
  // Facades behind the lamps: the nearest frontage of the lamp's block side.
  const blockFronts = new Map();
  const frontAt = (x, z) => {
    const b = L.blocks.find((bb) => x > bb.x1 - 0.5 && x < bb.x2 + 0.5 && z > bb.z1 - 0.5 && z < bb.z2 + 0.5);
    if (!b || b.park) return null;
    const sides = blockSides(b, 0);
    if (!blockFronts.has(b)) blockFronts.set(b, frontages(b, sides));
    let best = null;
    sides.forEach((s, k) => {
      const n = [-s.out[0], -s.out[1]];
      const u = (x - s.ax) * s.dx + (z - s.az) * s.dz, v = (x - s.ax) * n[0] + (z - s.az) * n[1];
      if (v < -0.5 || v > 2.5 || u < 0 || u > s.len) return;
      const f = blockFronts.get(b).find((ff) => ff.k === k && !ff.hidden && u > ff.u0 + 1 && u < ff.u1 - 1);
      if (!f) return;
      const fx = s.ax + s.dx * u + n[0] * SIDEWALK_W, fz = s.az + s.dz * u + n[1] * SIDEWALK_W;
      if (!best || v < best.v) best = { x: fx - n[0] * 0.03, z: fz - n[1] * 0.03, n: s.out, dist: SIDEWALK_W - v, v };
    });
    return best;
  };
  const lamps = (e.street_props ?? true) ? props.lamp ?? [] : [];
  const light = lamps.length ? new LampLight({ lamps, heads, y0, parent, fronts: frontAt, count: lightCount() }) : null;
  const buildMs = performance.now() - t0;
  let cullT = 0, pitT = 0, pitV = -1, pits = null;
  import('./destruct-pits.js').then((m) => (pits = m)).catch(() => {});
  const mat = clutterMaterial();
  return {
    update(dt, camera, night) {
      const cam = camera.position;
      light?.update(dt, camera, night);
      mat.emissiveIntensity = 2.2 * lampsOn(night);
      if (!batch) return;
      // What stands in a pit's opening is gone.
      if (pits && (pitT -= dt) <= 0) {
        pitT = 1;
        const v = pits.pitVersion();
        if (v !== pitV) {
          pitV = v;
          const list = pits.pitList();
          for (const it of batch.items) {
            it.gone = list.some((p) => Math.abs(it.x - p.x) < p.O.rMax + 1 && Math.abs(it.z - p.z) < p.O.rMax + 1) && pits.inPit(it.x, it.z);
          }
          cullT = 0;
        }
      }
      if ((cullT -= dt) <= 0) {
        cullT = 0.25;
        batch.cull(cam);
      }
    },
    stats: () => ({ clutter: items.length, kinds: items.reduce((o, it) => ((o[it.kind] = (o[it.kind] ?? 0) + 1), o), {}), lamps: lamps.length, lights: light?.lights.length ?? 0, washes: light?.washOf.length ?? 0, buildMs }),
    dispose() {
      batch?.dispose();
      if (wires) {
        wires.removeFromParent();
        wires.geometry.dispose();
        wires.material.dispose();
      }
      light?.dispose();
    },
  };
}
