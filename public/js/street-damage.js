// Street props, parked cars and traffic under destruction: what both halves agree on. The server
// (server/destruct-street.js) decides what breaks and writes the records; the browser
// (destruct-street.js) shows them. Pure data and functions, no three.js (Node imports this file).
//
// Record keys (docs/destruction.md), all under the city's id:
//   "<city>#p:<kind>:<idx>"   a street prop (lamp, bin, hydrant, bench, shrub, tree, newsbox) or a parked car
//                             (kind "car"), idx = its placement index in city.js (as prop_overrides)
//   "<city>#t:<idx>:<n>"      a traffic car (traffic-sim.js car idx) wrecked at simulation step n:
//                             a parked wreck there for good, data { car, n, lane, s, x, y, z, a }
// Hit parts reported by clients (destruction.js partOfCollider): "p:<kind>:<idx>", "car:<idx>"
// (a parked car), "traffic:<idx>" (a moving one).

/**
 * Per kind of street prop: material (for the look of the impact), health, resistance (power taken
 * off every hit, half for blasts), size for blast reach (r: radius, h: height, m), how it breaks
 * (fall: topples over; fracture: cut into pieces; flatten: squashed; wreck: cars) and blast: how
 * much more a blast does than its power (cars burn and buckle in a blast; bullets mostly pass).
 */
export const STREET = {
  lamp: { mat: 'metal', hp: 160, resist: 10, r: 0.25, h: 6.5, breaks: 'fall', blast: 1.6 }, // ornate 4.8 m, modern / cobra 8-9 m
  newsbox: { mat: 'metal', hp: 50, resist: 3, r: 0.7, h: 1.15, breaks: 'fall', blast: 1.5 },
  bin: { mat: 'metal', hp: 45, resist: 3, r: 0.35, h: 1.0, breaks: 'fall', blast: 1.5 },
  hydrant: { mat: 'metal', hp: 110, resist: 12, r: 0.3, h: 0.9, breaks: 'fall', blast: 1.5 },
  bench: { mat: 'wood', hp: 60, resist: 3, r: 1.0, h: 0.9, breaks: 'fracture', blast: 1.5 },
  shrub: { mat: 'plant', hp: 18, resist: 0, r: 0.8, h: 1.2, breaks: 'flatten', blast: 1.5 },
  tree: { mat: 'plant', hp: 140, resist: 2, r: 0.45, h: 9, breaks: 'fall', blast: 1.3 },
  car: { mat: 'metal', hp: 220, resist: 6, r: 2.2, h: 1.5, breaks: 'wreck', blast: 2.5 },
  // At the intersections (traffic.js StreetControls; cities with traffic): idx = the pole's place in
  // signalPoles() / stopSigns().
  signal: { mat: 'metal', hp: 200, resist: 12, r: 0.2, h: 6.4, breaks: 'fall', blast: 1.6 },
  stop: { mat: 'metal', hp: 70, resist: 5, r: 0.15, h: 2.4, breaks: 'fall', blast: 1.6 },
};

/**
 * Where the traffic light poles and stop signs of a city stand, as traffic.js StreetControls puts
 * them: [{ idx, x, z, ry }] each. sim: the city's TrafficSim (traffic-sim.js); crosswalk: CROSSWALK_LEN.
 */
export function signalPoles(sim, crosswalk) {
  return polesOf(sim, crosswalk, sim.lanes.filter((l) => l.node.control === 'signal'));
}
export function stopSigns(sim, crosswalk) {
  return polesOf(sim, crosswalk, sim.lanes.filter((l) => l.node.control === 'stop' && l.mustStop));
}
function polesOf(sim, crosswalk, lanes) {
  const back = sim.h + crosswalk + 1.0, side = sim.h + 0.8;
  return lanes.map((lane, idx) => {
    const n = lane.node;
    return { idx, x: n.x - lane.dx * back - lane.dz * side, z: n.z - lane.dz * back + lane.dx * side, ry: Math.atan2(-lane.dx, -lane.dz) };
  });
}

/** Traffic cars take damage like parked ones. */
export const TRAFFIC = STREET.car;

/** At most this many traffic wrecks per city (more blasts leave moving cars whole). */
export const MAX_WRECKS = 60;

/**
 * Burning cars: a car wrecked by enough force may go up a moment later (a blast of its own).
 * Chains are capped: a car set off by another car's explosion can set off one more generation at
 * most, and only `perWindow` car explosions happen per world in `windowMs`.
 */
export const BURN = { chance: 0.45, depth: 2, perWindow: 4, windowMs: 10000, delay: [1200, 3200], radius: 7, power: 95 };

/** A street part as reported or as a record key part: { type, kind?, idx, n? } or null. */
export function parseStreetPart(part) {
  if (typeof part !== 'string' || part.length > 64) return null;
  let m = /^p:([a-z]{2,12}):(\d{1,6})$/.exec(part);
  if (m) return STREET[m[1]] ? { type: 'prop', kind: m[1], idx: +m[2] } : null;
  if ((m = /^car:(\d{1,6})$/.exec(part))) return { type: 'prop', kind: 'car', idx: +m[1] };
  if ((m = /^traffic:(\d{1,4})$/.exec(part))) return { type: 'traffic', idx: +m[1] };
  if ((m = /^t:(\d{1,4}):(\d{1,12})$/.exec(part))) return { type: 'wreck', idx: +m[1], n: +m[2] };
  return null;
}

export const propPart = (kind, idx) => `p:${kind}:${idx}`;
export const wreckPart = (idx, n) => `t:${idx}:${n}`;

/** Health a hit or blast of `power` takes from a street thing (kind's own numbers; a material override uses its resistance). */
export function streetDamage(spec, power, blast, resist = spec.resist) {
  const w = blast ? power * (spec.blast ?? 1) : power;
  return Math.max(0, w - (blast ? resist / 2 : resist));
}
