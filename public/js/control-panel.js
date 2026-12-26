// Focus panel rows for the "control" capability (control-spec.js): turn any object into
// something a player can drive, sail, dive or fly, by hand. interact.js interactPanel appends
// these rows for objects whose interaction is Drive ('vehicle') or Ride ('mount').

import { MEDIA, PRESETS, resolveControl, mediaOf, controlKind, controlKeys } from './control-spec.js';

const MEDIUM_LABEL = { ground: 'Ground', air: 'Air', water: 'Water', underwater: 'Underwater', space: 'Space' };
const QUICK = [['car', 'Car'], ['plane', 'Plane'], ['helicopter', 'Helicopter'], ['flying_car', 'Flying car'], ['boat', 'Boat'], ['submarine', 'Submarine'], ['hoverboard', 'Hoverboard'], ['ufo', 'UFO'], ['spaceship', 'Spaceship'], ['carpet', 'Carpet'], ['dragon', 'Dragon']];

/**
 * Rows for an object e with interact.type 'vehicle' or 'mount'. ui: { el, chips, row, pick }
 * from interactPanel (pick(set) sends the edit and redraws).
 */
export function controlRows(e, { el, chips, row, pick }) {
  const i = e.interact;
  const c = i.control ?? {};
  const cfg = resolveControl(i);
  const media = mediaOf(i);
  const set = (patch) => {
    const control = { ...c, ...patch };
    for (const k of Object.keys(control)) if (control[k] === undefined) delete control[k];
    pick({ interact: { ...i, control } });
  };
  const rows = [];
  // A starting point: every one is just a set of the settings below.
  rows.push(row('Moves like', chips(QUICK, () => false, (k) => {
    if (k === 'car') return pick({ interact: { type: 'vehicle' } });
    const p = PRESETS[k];
    pick({ interact: { type: i.type === 'mount' || p.type === 'mount' ? 'mount' : 'vehicle', control: structuredClone(p.control) } });
  })));
  rows.push(row('Moves in', chips(MEDIA.map((m) => [m, MEDIUM_LABEL[m]]), (m) => !!i.control && media.includes(m), (m) => {
    const next = i.control && media.includes(m) ? media.filter((x) => x !== m) : [...(i.control ? media : []), m];
    if (!next.length) return;
    const flies = next.some((x) => x === 'air' || x === 'space' || x === 'underwater');
    // Flying and diving need the up/down and pitch movements; drop a stale axes list so the defaults fit.
    set({ medium: next, axes: flies === (cfg.has.air || cfg.has.space || cfg.has.underwater) ? c.axes : undefined });
  })));
  if (!i.control) {
    rows.push(el('div', { className: 'f-note', textContent: i.type === 'mount' ? 'A ground animal: W walk, Shift run. Pick Air to make it fly.' : 'A car on wheels. Pick Air, Water or a "Moves like" to make it fly, float or dive.' }));
    return rows;
  }
  const fluid = cfg.has.air || cfg.has.space || cfg.has.underwater;
  rows.push(row('Handling', chips([['arcade', 'Arcade (easy)'], ['sim', 'Sim (lift, stall)']], (k) => k === cfg.style, (k) => set({ style: k }))));
  rows.push(row('Top speed', chips([5, 10, 20, 40, 80, 150].map((n) => [n, `${Math.round(n * 3.6)} km/h`]), (n) => n === cfg.speed, (n) => set({ speed: n }))));
  if (fluid) {
    rows.push(row('Climb', chips([3, 6, 12, 25, 50].map((n) => [n, `${n} m/s`]), (n) => n === cfg.climb, (n) => set({ climb: n }))));
    rows.push(row('In the air', chips([['hover', 'Holds its height'], ['while_idle', 'Sinks when let go'], ['on', 'Falls (jetpack)']],
      (k) => (k === 'hover' ? cfg.hover || cfg.gravity === 'off' : !cfg.hover && cfg.gravity === k),
      (k) => set(k === 'hover' ? { hover: true, gravity: 'off' } : { hover: undefined, gravity: k }))));
  }
  rows.push(row('Floats above the surface', chips([[0, 'No'], [0.5, '0.5 m'], [1.5, '1.5 m'], [4, '4 m']], (n) => n === cfg.hoverHeight, (n) => set({ hover_height: n || undefined }))));
  rows.push(row('Seats', chips([1, 2, 4, 6, 8].map((n) => [n, String(n)]), (n) => n === cfg.seats, (n) => set({ seats: n }))));
  if (controlKind(i) === 'car' || (media.length === 1 && media[0] === 'ground' && i.type === 'vehicle')) {
    rows.push(row('Wheels', chips([['realistic', 'Realistic (suspension, grip)'], ['simple', 'Simple']], (k) => (k === 'realistic') === (c.wheels === 'realistic'), (k) => set({ wheels: k === 'realistic' ? 'realistic' : undefined }))));
  }
  rows.push(el('div', { className: 'f-note', textContent: `Keys: ${controlKeys(cfg).join(' · ')}` }));
  return rows;
}
