// Server-side view of the world's zones, built from the same shared modules the
// browser uses, so the assistant's notion of "road" or "sidewalk" matches what
// players see.

import { makeHeightField } from '../public/js/terrain-field.js';
import { cityLayout, cityFootprint } from '../public/js/city-layout.js';
import { zoneAt, findSpots, describeArea, ROADWAY } from '../public/js/zones.js';

export { ROADWAY };
const cache = new WeakMap(); // World -> { revision, ctx }

export function worldContext(world) {
  const hit = cache.get(world);
  if (hit && hit.revision === world.revision) return hit.ctx;

  const entities = [...world.entities.values()];
  const cities = entities.filter((e) => e.kind === 'city');
  const flat = cities.map((e) => {
    const { W, D } = cityFootprint(e);
    return { cx: e.center[0], cz: e.center[1], hw: W / 2, hd: D / 2, margin: 70 };
  });
  const fields = entities.filter((e) => e.kind === 'terrain').map((e) => makeHeightField(e, () => flat));
  const ground = (x, z) => {
    let h = -Infinity;
    for (const f of fields) if (f.contains(x, z)) h = Math.max(h, f.heightAt(x, z));
    return h === -Infinity ? 0 : h;
  };
  const cityBase = (e) => {
    const f = fields.find((t) => t.contains(e.center[0], e.center[1]));
    return f ? f.def.base_height ?? 0 : 0;
  };
  const ctx = {
    cities: cities.map((e) => ({ e, L: cityLayout(e), y0: cityBase(e) })),
    waters: entities.filter((e) => e.kind === 'water'),
    ground,
    hasTerrain: fields.length > 0 || cities.length > 0,
  };
  cache.set(world, { revision: world.revision, ctx });
  return ctx;
}

export const zoneOf = (world, x, z) => zoneAt(worldContext(world), x, z);
export const spotsIn = (world, opts) => findSpots(worldContext(world), opts);
export const areaAround = (world, center, radius) => describeArea(worldContext(world), center, radius);

/** One line per city for the world summary: where its roads, parks and tallest buildings are. */
export function citySummary(world, e) {
  const c = worldContext(world).cities.find((x) => x.e.id === e.id);
  if (!c) return '';
  const { L } = c;
  const r = (n) => Math.round(n);
  const parks = L.blocks.filter((b) => b.park).map((b) => `[${r((b.x1 + b.x2) / 2)},${r((b.z1 + b.z2) / 2)}]`);
  const tallest = Math.max(0, ...L.blocks.flatMap((b) => b.buildings.map((bl) => bl.height)));
  return `  roads north-south at x=${L.roadsX.map(r).join(',')}; east-west at z=${L.roadsZ.map(r).join(',')} (road ${L.rw} m wide incl. parking lanes); sidewalks 4.5 m along every block; ground y=${c.y0}; parks at ${parks.join(' ') || 'none'}; tallest building ${r(tallest)} m`;
}
