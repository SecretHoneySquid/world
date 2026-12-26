// City layout as plain data, shared by the browser (rendering) and the server
// (zones, spot finding, describing places to the assistant). Deterministic from
// the entity, so both sides always agree on where every road and building is.

import { mulberry32 } from './noise.js';
import { BUILDING_STYLES, STYLE_FAMILIES, isTowerStyle } from './city-styles.js';

export const SIDEWALK_W = 4.5;
export const CURB_H = 0.15;
export const FLOOR_H = 3.3;
export const GROUND_FLOOR_H = 4.4;
export const PARKING_W = 2.6; // curbside parking lane on each side of every road

/** Footprint of a city entity in meters. */
export function cityFootprint(e) {
  const bs = e.block_size ?? 90, rw = e.road_width ?? 16;
  return { bs, rw, W: e.blocks_x * (bs + rw) + rw, D: e.blocks_z * (bs + rw) + rw };
}

/**
 * {
 *   bs, rw, W, D, x0, z0, cx, cz,
 *   roadsX: [x of each north-south road centerline], roadsZ: [z of each east-west road],
 *   blocks: [{ i, j, x1, z1, x2, z2, district, park, dn,
 *              buildings: [{ key, style, x1, z1, x2, z2, floors, district, exposed, cover (height of the
 *                            neighbour against each side, m above the curb), tower, podium, height,
 *                            ...per-building overrides (windows, ground, balconies, awnings, wall) }] }]
 * }
 * blocks are ordered i-major: index = i * blocks_z + j. Building keys are "<block>-<n>" and
 * stay stable, so e.overrides[key] can restyle one building (focus mode).
 */
export function cityLayout(e) {
  const rand = mulberry32((e.seed ?? 7) * 104729 + 1);
  const { bs, rw, W, D } = cityFootprint(e);
  const [cx, cz] = e.center;
  const x0 = cx - W / 2, z0 = cz - D / 2;
  const floorsMin = e.floors_min ?? 3;
  const floorsMax = Math.max(floorsMin, e.floors_max ?? 14);
  const downtown = e.downtown ?? 0.6;
  const parkRatio = e.park_ratio ?? 0.1;
  const maxDist = 0.5 * Math.hypot(W, D);
  // Each city uses a few styles per family, for coherence. A seeded shuffle (Fisher-Yates): sorting
  // with a random comparator gives different orders in different engines (Node and the browser, or
  // Chrome and Firefox), and the server and every client must agree on every building.
  const subset = (list, n) => {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, n);
  };
  const palette = { historic: subset(STYLE_FAMILIES.historic, 5), modern: subset(STYLE_FAMILIES.modern, 3), industrial: subset(STYLE_FAMILIES.industrial, 2), tower: subset(STYLE_FAMILIES.tower, 3), deco: subset(STYLE_FAMILIES.deco, 2) };

  const roadsX = [], roadsZ = [];
  for (let i = 0; i <= e.blocks_x; i++) roadsX.push(x0 + rw / 2 + i * (bs + rw));
  for (let j = 0; j <= e.blocks_z; j++) roadsZ.push(z0 + rw / 2 + j * (bs + rw));

  const blocks = [];
  for (let i = 0; i < e.blocks_x; i++) {
    for (let j = 0; j < e.blocks_z; j++) {
      const x1 = x0 + rw + i * (bs + rw), z1 = z0 + rw + j * (bs + rw);
      const x2 = x1 + bs, z2 = z1 + bs;
      const dn = Math.hypot((x1 + x2) / 2 - cx, (z1 + z2) / 2 - cz) / maxDist;
      let district = e.district ?? 'mixed';
      // mixed: towers and Deco downtown, historic stone and brick around, some industrial at the edge.
      // downtown: the Loop (towers, Deco, Chicago-school offices). deco: Deco towers among historic ones.
      if (district === 'mixed') district = dn < 0.3 ? (rand() < 0.55 ? 'modern' : 'historic') : dn < 0.7 ? (rand() < 0.75 ? 'historic' : 'modern') : rand() < 0.3 ? 'industrial' : 'historic';
      else if (district === 'downtown') district = rand() < 0.5 ? 'modern' : 'historic';
      const park = rand() < parkRatio && !(e.blocks_x * e.blocks_z > 1 && dn < 0.12);
      const block = { i, j, x1, z1, x2, z2, district, park, dn, buildings: [] };
      blocks.push(block);
      if (park) continue;

      const ix1 = x1 + SIDEWALK_W, iz1 = z1 + SIDEWALK_W, ix2 = x2 - SIDEWALK_W, iz2 = z2 - SIDEWALK_W;
      // Lots along each side of the block: one wide lot (a whole-block building), two or three of
      // uneven width, or a row of narrow fronts (old districts). No lot under 16 m.
      const SPLITS = district === 'historic' || district === 'deco' ? [0.06, 0.3, 0.4, 0.24] : district === 'industrial' ? [0.25, 0.45, 0.3, 0] : [0.16, 0.46, 0.33, 0.05];
      const splits = (a, b) => {
        const L = b - a, r = rand();
        let n = 1, acc = SPLITS[0];
        while (n < 4 && r > acc) acc += SPLITS[n++];
        n = Math.max(1, Math.min(n, Math.floor(L / 16)));
        const w = Array.from({ length: n }, () => 0.65 + rand() * 0.7);
        const sum = w.reduce((p, q) => p + q, 0);
        const cuts = [a];
        let at = a;
        for (let k = 0; k < n - 1; k++) cuts.push((at += (L * w[k]) / sum));
        cuts.push(b);
        return cuts;
      };
      const xs = splits(ix1, ix2), zs = splits(iz1, iz2);
      for (let a = 0; a < xs.length - 1; a++) {
        for (let c = 0; c < zs.length - 1; c++) {
          const gap = district === 'historic' || district === 'deco' ? 0 : district === 'modern' ? 2.5 : 1.5;
          const bx1 = xs[a] + (a ? gap / 2 : 0), bx2 = xs[a + 1] - (a < xs.length - 2 ? gap / 2 : 0);
          const bz1 = zs[c] + (c ? gap / 2 : 0), bz2 = zs[c + 1] - (c < zs.length - 2 ? gap / 2 : 0);
          if (bx2 - bx1 < 6 || bz2 - bz1 < 6) continue;
          const boost = (1 - dn) ** 2 * downtown;
          // Heights with contrast: now and then a landmark far above its neighbours, or an old low
          // building left between the towers.
          const v = rand();
          let t = Math.min(1, Math.max(0, rand() * 0.55 + boost * 0.8 - 0.1 * dn));
          if (v < 0.14 && boost > 0.25) t = Math.min(1, t + 0.3 + 0.2 * rand());
          else if (v > 0.84 && district !== 'industrial') t *= 0.3;
          let floors = Math.max(1, Math.round(floorsMin + (floorsMax - floorsMin) * t ** 1.4));
          // Tall modern ones are towers; tall historic ones Chicago-school offices or Art Deco.
          const fam = district === 'modern' ? (floors >= 10 ? 'tower' : 'modern') : district === 'deco' ? (floors >= 9 ? 'deco' : 'historic') : district === 'historic' && floors >= 14 && rand() < 0.5 ? 'deco' : district;
          const choices = palette[fam];
          let style = choices[Math.floor(rand() * choices.length)];
          const key = `${blocks.length - 1}-${block.buildings.length}`;
          const ov = e.overrides?.[key] ?? {};
          if (ov.style && BUILDING_STYLES[ov.style]) style = ov.style;
          if (ov.floors) floors = ov.floors;
          const tower = isTowerStyle(BUILDING_STYLES[style]);
          const podium = tower && floors >= 14 && bx2 - bx1 > 26 && bz2 - bz1 > 26;
          const height = tower ? floors * FLOOR_H + (podium ? GROUND_FLOOR_H + 2 * FLOOR_H : 0) : GROUND_FLOOR_H + (floors - 1) * FLOOR_H;
          // Which sides face a street (only those get windows and storefronts).
          const exposed = { s: c === zs.length - 2, n: c === 0, e: a === xs.length - 2, w: a === 0 };
          block.buildings.push({ ...ov, key, style, x1: bx1, z1: bz1, x2: bx2, z2: bz2, floors, district, exposed, tower, podium, height, lot: [a, c] });
        }
      }
      // Sides against a neighbour: how high the neighbour covers them (party walls stay blank up to
      // there, windows above). A side whose neighbour lot stayed empty is covered by nothing.
      const at = new Map(block.buildings.map((b) => [b.lot.join(','), b]));
      for (const b of block.buildings) {
        const [a, c] = b.lot;
        const h = (da, dc) => at.get(`${a + da},${c + dc}`)?.height ?? 0;
        b.cover = { s: h(0, 1), n: h(0, -1), e: h(1, 0), w: h(-1, 0) };
        delete b.lot;
      }
    }
  }
  return { bs, rw, W, D, x0, z0, cx, cz, roadsX, roadsZ, blocks };
}
