// Semantic zones: what kind of place every point of the world is. Shared by the
// browser (placement, walking) and the server (validating and suggesting positions).
//
//   road         driving lanes                 parking    curbside lane (parked cars)
//   intersection where two roads cross          crosswalk  zebra crossing at a corner
//   sidewalk     raised walkway along blocks    park       green block (grass, trees)
//   plaza        paved open space between buildings inside a block
//   building     inside a building footprint (its roof is the "rooftop" zone)
//   water        on a body of water             underwater below its surface
//   land         natural terrain                void       nothing there (empty space)
//
// ctx = { cities: [{ e, L, y0 }], waters: [entity], ground(x, z) -> terrain height, hasTerrain }

import { SIDEWALK_W, CURB_H, PARKING_W } from './city-layout.js';
import { mulberry32 } from './noise.js';

export const ZONES = ['road', 'parking', 'intersection', 'crosswalk', 'sidewalk', 'park', 'plaza', 'building', 'rooftop', 'water', 'underwater', 'land', 'void'];
export const ROADWAY = new Set(['road', 'parking', 'intersection', 'crosswalk']);

const CROSSWALK_LEN = 4.5;
const deg = (rad) => Math.round((((rad * 180) / Math.PI) % 360 + 360) % 360);

function cityZone(c, x, z) {
  const { L, y0, e } = c;
  if (x < L.x0 || x > L.x0 + L.W || z < L.z0 || z > L.z0 + L.D) return null;
  const p = L.bs + L.rw;
  const i = Math.floor((x - L.x0 - L.rw) / p), j = Math.floor((z - L.z0 - L.rw) / p);
  const u = x - (L.x0 + L.rw + i * p), v = z - (L.z0 + L.rw + j * p); // position inside the block cell
  const inX = i >= 0 && i < e.blocks_x && u >= 0 && u <= L.bs;
  const inZ = j >= 0 && j < e.blocks_z && v >= 0 && v <= L.bs;

  if (inX && inZ) {
    const b = L.blocks[i * e.blocks_z + j];
    const top = y0 + CURB_H;
    const edge = Math.min(u, L.bs - u, v, L.bs - v);
    if (edge < SIDEWALK_W) {
      // Face the nearest road.
      const face = edge === u ? -Math.PI / 2 : edge === L.bs - u ? Math.PI / 2 : edge === v ? Math.PI : 0;
      return { zone: 'sidewalk', id: e.id, y: top, curb_distance: +edge.toFixed(2), faces_road_deg: deg(face), along_deg: deg(face + Math.PI / 2) };
    }
    if (b.park) return { zone: 'park', id: e.id, y: top + 0.02 };
    for (const bl of b.buildings) {
      if (x >= bl.x1 && x <= bl.x2 && z >= bl.z1 && z <= bl.z2) return { zone: 'building', id: e.id, y: top, roof_y: +(top + bl.height).toFixed(2), height: +bl.height.toFixed(1) };
    }
    return { zone: 'plaza', id: e.id, y: top };
  }

  const y = y0 + 0.02;
  if (!inX && !inZ) return { zone: 'intersection', id: e.id, y };
  // On a north-south road (x between blocks) or an east-west road.
  const alongZ = !inX;
  const center = alongZ ? L.roadsX[Math.round((x - L.x0 - L.rw / 2) / p)] : L.roadsZ[Math.round((z - L.z0 - L.rw / 2) / p)];
  const along = alongZ ? v : u; // distance along the road inside this segment
  if (along < CROSSWALK_LEN || along > L.bs - CROSSWALK_LEN) return { zone: 'crosswalk', id: e.id, y };
  const off = (alongZ ? x : z) - center;
  const zone = Math.abs(off) > L.rw / 2 - PARKING_W ? 'parking' : 'road';
  // Right-hand traffic. Angles are rotation_y: 0 = facing +Z (south), 90 = +X (east), 180 = north, 270 = west.
  const heading = alongZ ? (off > 0 ? 0 : Math.PI) : off > 0 ? Math.PI / 2 : -Math.PI / 2;
  return { zone, id: e.id, y, road: alongZ ? 'north-south' : 'east-west', along_deg: alongZ ? 0 : 90, heading_deg: deg(heading) };
}

/** What is at (x, z)? Returns { zone, id, y (surface height), ...details }. */
export function zoneAt(ctx, x, z) {
  for (const c of ctx.cities) {
    const r = cityZone(c, x, z);
    if (r) return r;
  }
  for (const w of ctx.waters) {
    const sx = w.size_x ?? w.size?.[0], sz = w.size_z ?? w.size?.[1];
    if (Math.abs(x - w.center[0]) > sx / 2 || Math.abs(z - w.center[1]) > sz / 2) continue;
    const g = ctx.ground(x, z);
    if (g < w.level - 0.05) return { zone: 'water', id: w.id, y: w.level, depth: +(w.level - g).toFixed(2), bottom_y: +g.toFixed(2) };
  }
  if (!ctx.hasTerrain) return { zone: 'void', y: 0 };
  return { zone: 'land', y: ctx.ground(x, z) };
}

/** Surface height for walking and snapping: sidewalks, roads, water surfaces or terrain. */
export function surfaceY(ctx, x, z) {
  for (const c of ctx.cities) {
    const r = cityZone(c, x, z);
    if (r) return r.y;
  }
  return ctx.hasTerrain ? ctx.ground(x, z) : 0;
}

export const zoneMatches = (found, wanted) => found.zone === wanted || (wanted === 'rooftop' && found.zone === 'building') || (wanted === 'underwater' && found.zone === 'water' && found.depth > 0.8);

/**
 * Up to `count` positions of a zone kind within `radius` of `near`, at least `spacing` apart.
 * Each spot: { position: [x, y, z], zone, rotation_y (degrees: along the road or curb), ... }.
 */
export function findSpots(ctx, { zone, near, radius = 60, count = 10, spacing = 3, seed = 1 }) {
  const rand = mulberry32(seed * 9973 + 7);
  const out = [];
  const tries = count * 80;
  for (let k = 0; k < tries && out.length < count; k++) {
    const a = rand() * Math.PI * 2, r = Math.sqrt(rand()) * radius;
    const x = near[0] + Math.cos(a) * r, z = near[1] + Math.sin(a) * r;
    const f = zoneAt(ctx, x, z);
    if (!zoneMatches(f, zone)) continue;
    if (zone === 'sidewalk' && (f.curb_distance < 0.6 || f.curb_distance > SIDEWALK_W - 0.8)) continue; // keep clear of curb and walls
    if (out.some((o) => (o.position[0] - x) ** 2 + (o.position[2] - z) ** 2 < spacing * spacing)) continue;
    let y = f.y;
    if (zone === 'rooftop') y = f.roof_y;
    if (zone === 'underwater') y = f.bottom_y + 0.3 + rand() * (f.depth - 0.8);
    const spot = { position: [+x.toFixed(2), +y.toFixed(2), +z.toFixed(2)], zone, rotation_y: f.along_deg ?? Math.round(rand() * 360) };
    if (f.faces_road_deg !== undefined) spot.faces_road_deg = f.faces_road_deg;
    if (f.heading_deg !== undefined) spot.heading_deg = f.heading_deg;
    out.push(spot);
  }
  return out;
}

/** Share of each zone around a point, with the nearest point of each kind. */
export function describeArea(ctx, center, radius) {
  const n = 28;
  const stats = new Map();
  let tallest = 0;
  for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) {
      const x = center[0] - radius + ((a + 0.5) * 2 * radius) / n, z = center[1] - radius + ((b + 0.5) * 2 * radius) / n;
      const d = Math.hypot(x - center[0], z - center[1]);
      if (d > radius) continue;
      const f = zoneAt(ctx, x, z);
      const s = stats.get(f.zone) ?? { count: 0, nearest: null, nd: Infinity, ids: new Set() };
      s.count++;
      if (f.id) s.ids.add(f.id);
      if (d < s.nd) {
        s.nd = d;
        s.nearest = [+x.toFixed(1), +f.y.toFixed(1), +z.toFixed(1)];
      }
      if (f.height) tallest = Math.max(tallest, f.height);
      stats.set(f.zone, s);
    }
  }
  const total = [...stats.values()].reduce((t, s) => t + s.count, 0);
  const zones = [...stats].sort((p, q) => q[1].count - p[1].count).map(([zone, s]) => ({
    zone,
    share: `${Math.round((100 * s.count) / total)}%`,
    nearest: s.nearest,
    distance: Math.round(s.nd),
    entities: [...s.ids],
  }));
  return { center, radius, here: zoneAt(ctx, center[0], center[1]).zone, zones, tallest_building_m: tallest || undefined };
}
