// What stands on a building's roofs: plain data from its plan (facade-plan.js) and its key, so every
// client puts the same plant on the same roof and the far boxes (facade.js impostorQuads) can show
// the big pieces. No three.js; roof-kit.js draws it.
//
// roofPlan(plan, b) -> {
//   roofs: [{ x1, z1, x2, z2, y, type, g, terrace }]   flat roof areas (the top of every tier not
//            covered by the tier above; type: city-styles.js ROOF_TYPES),
//   items: [{ t, x1, z1, x2, z2, y, h, k (variant 0..1), imp (also a far box) }]
// }
// Item kinds: pent (stair and elevator bulkhead, or a tower's plant room behind louvers), unit
// (packaged rooftop unit with fans), ctower (cooling tower), tank (steel tank on legs), wtank (wooden
// water tower), duct, vent, hatch, sky (skylight), solar (a row of panels), planter, deck, heli
// (helipad), mast (antenna), pad (walkway pads).

import { hashUnit } from './facade-plan.js';
import { ROOF_CHOICES, ROOF_TYPES } from './city-styles.js';
import { mulberry32 } from './noise.js';

const OFFICE = new Set(['chicago_stone', 'brick_office', 'terracotta_office', 'granite_bank', 'stone_grid_tower', 'concrete_grid', 'tile_ribbon', 'deco_limestone', 'deco_brick', 'deco_terracotta']);

/** The flat roof areas of a plan: each tier's top minus the tier above (a ring of up to four strips). */
export function roofAreas(plan) {
  const out = [];
  const segs = plan.segs;
  segs.forEach((seg, g) => {
    const y = seg.y[seg.floors];
    const a = segs[g + 1];
    const add = (x1, z1, x2, z2) => x2 - x1 > 0.05 && z2 - z1 > 0.05 && out.push({ x1, z1, x2, z2, y, g, terrace: !!a });
    if (!a) return add(seg.x1, seg.z1, seg.x2, seg.z2);
    add(seg.x1, seg.z1, seg.x2, a.z1);
    add(seg.x1, a.z2, seg.x2, seg.z2);
    add(seg.x1, a.z1, a.x1, a.z2);
    add(a.x2, a.z1, seg.x2, a.z2);
  });
  return out;
}

export function roofPlan(plan, b) {
  const style = plan.style;
  const fam = style.family ?? 'historic';
  const rand = mulberry32(Math.floor(hashUnit(b.key, 77) * 2 ** 31));
  const choices = ROOF_CHOICES[fam] ?? ROOF_CHOICES.historic;
  const mainType = choices[Math.floor(hashUnit(b.key, 78) * choices.length)];
  const roofs = roofAreas(plan).map((r) => ({ ...r, type: r.terrace && rand() < 0.55 ? 'tan' : mainType }));
  const items = [];
  const top = plan.segs[plan.segs.length - 1];
  const floors = b.floors;
  const tower = !!top.tower;
  const office = tower || OFFICE.has(b.style);
  const low = floors <= 8;

  // Placing: a rectangle of w x d somewhere on a roof area, clear of the parapet and of what is there.
  const placed = [];
  const free = (x1, z1, x2, z2, gap) => placed.every((p) => x2 + gap <= p.x1 || x1 - gap >= p.x2 || z2 + gap <= p.z1 || z1 - gap >= p.z2);
  const put = (r, w, d, { edge = 1.1, gap = 0.9, tries = 14, at = null } = {}) => {
    const W = r.x2 - r.x1 - 2 * edge, D = r.z2 - r.z1 - 2 * edge;
    if (W < w || D < d) {
      if (W >= d && D >= w) [w, d] = [d, w];
      else return null;
    }
    for (let i = 0; i < tries; i++) {
      const fx = at ? Math.min(1, Math.max(0, at[0] + (rand() - 0.5) * 0.2 * (i > 0))) : rand();
      const fz = at ? Math.min(1, Math.max(0, at[1] + (rand() - 0.5) * 0.2 * (i > 0))) : rand();
      const x1 = r.x1 + edge + fx * (W - w), z1 = r.z1 + edge + fz * (D - d);
      if (free(x1, z1, x1 + w, z1 + d, gap)) {
        const p = { x1, z1, x2: x1 + w, z2: z1 + d };
        placed.push(p);
        return p;
      }
    }
    return null;
  };
  const item = (t, p, y, h, extra = {}) => p && items.push({ t, ...p, y, h, k: rand(), imp: false, ...extra });

  // The top roof (a crown takes it: Art Deco tops get nothing more).
  const main = roofs.find((r) => !r.terrace && r.g === top.g);
  if (main && !plan.crown) {
    const r = main, y = r.y;
    const w = r.x2 - r.x1, d = r.z2 - r.z1, A = w * d;
    // A helipad on some of the tallest towers: the middle of the roof, nothing else there.
    if (tower && floors >= 34 && Math.min(w, d) >= 22 && hashUnit(b.key, 79) < 0.55) {
      const s = Math.min(18, Math.min(w, d) - 4);
      item('heli', put(r, s, s, { at: [0.5, 0.5], gap: 1.5 }), y, 1.2, { imp: true });
    }
    // Stair and elevator bulkheads; on towers and big offices a plant room behind louvers.
    const big = tower || (office && A > 900);
    const pw = big ? Math.min(w * (0.32 + rand() * 0.18), 16) : 3.8 + rand() * 3, pd = big ? Math.min(d * (0.28 + rand() * 0.18), 13) : 3.2 + rand() * 2.4;
    const pent = put(r, pw, pd, { at: [0.25 + rand() * 0.5, 0.25 + rand() * 0.5], gap: 1.6 });
    item('pent', pent, y, big ? 4.6 + rand() * 1.8 : 3.0 + rand() * 1.2, { imp: true, big });
    if (A > 700 && rand() < 0.5) item('pent', put(r, 3.4 + rand() * 2, 3 + rand() * 1.5), y, 3 + rand(), { imp: true, big: false });
    // Cooling towers on offices.
    if (office && floors >= 8 && A > 450) for (let k = 0, n = A > 1400 ? 2 : 1; k < n; k++) item('ctower', put(r, 4 + rand() * 2.5, 3.4 + rand() * 1.6, { gap: 1.4 }), y, 2.8 + rand() * 1.2, { imp: true });
    // Packaged units, in a row or a cluster.
    const dens = office ? 1.7 : fam === 'industrial' ? 1.4 : fam === 'modern' ? 1.3 : 0.9;
    const nu = Math.min(22, Math.round((A / 130) * dens * (0.6 + rand() * 0.8)));
    const rowAt = [rand(), rand()];
    for (let k = 0; k < nu; k++) {
      const uw = 2.2 + rand() * 1.4, ud = 1.3 + rand() * 0.8;
      const p = put(r, uw, ud, { at: k < nu * 0.6 ? [Math.min(1, rowAt[0] + k * 0.08), rowAt[1]] : null, gap: 0.8 });
      item('unit', p, y, 1.0 + rand() * 0.6, { fans: uw > 2.8 ? 2 : 1 });
      // A duct from the unit toward the plant room.
      if (p && pent && rand() < 0.45) {
        const cx = (p.x1 + p.x2) / 2, cz = (p.z1 + p.z2) / 2, px = Math.min(pent.x2, Math.max(pent.x1, cx)), pz = Math.min(pent.z2, Math.max(pent.z1, cz));
        const s = 0.28;
        if (Math.abs(px - cx) > 1.5) items.push({ t: 'duct', x1: Math.min(cx, px), x2: Math.max(cx, px), z1: cz - s, z2: cz + s, y: y + 0.35, h: 2 * s, k: rand(), imp: false });
        if (Math.abs(pz - cz) > 1.5) items.push({ t: 'duct', x1: px - s, x2: px + s, z1: Math.min(cz, pz), z2: Math.max(cz, pz), y: y + 0.35, h: 2 * s, k: rand(), imp: false });
      }
    }
    // Tanks: a wooden water tower on old roofs (by the style), steel tanks on others.
    if (!tower && floors >= 4 && rand() < (style.waterTower ?? 0) * 1.4) item('wtank', put(r, 4.2, 4.2, { gap: 1.2 }), y, 8.2, { imp: true });
    else if ((fam === 'industrial' || fam === 'modern') && rand() < 0.35) item('tank', put(r, 3.2, 3.2), y, 3.5 + rand() * 1.5, { imp: true });
    // Skylights on old and low roofs, solar rows and gardens on low modern ones.
    if ((fam === 'historic' || fam === 'industrial') && floors <= 10) for (let k = 0, n = 1 + Math.floor(rand() * (fam === 'industrial' ? 6 : 3)); k < n; k++) item('sky', put(r, 1.6 + rand() * 2.8, 1.4 + rand() * 1.8), y, 0.5 + rand() * 0.4, { pyramid: fam === 'historic' && rand() < 0.5 });
    if ((fam === 'modern' || fam === 'industrial') && low && rand() < 0.5) {
      const sw = Math.min(w - 4, 6 + rand() * 10);
      for (let k = 0, n = 2 + Math.floor(rand() * 4); k < n; k++) item('solar', put(r, sw, 1.8, { gap: 0.7 }), y, 0.9);
    }
    if ((fam === 'modern' && floors <= 14 && rand() < 0.4) || (fam === 'historic' && low && rand() < 0.18)) garden(r, y, 1);
    // Small things: exhaust vents, a roof hatch.
    for (let k = 0, n = Math.min(12, Math.round(A / 90)); k < n; k++) item('vent', put(r, 0.45 + rand() * 0.4, 0.45 + rand() * 0.4, { gap: 0.4, edge: 0.9 }), y, 0.5 + rand() * 0.8);
    if (!tower) item('hatch', put(r, 1.1, 1.1, { gap: 0.4 }), y, 0.45);
    // Antennas and masts on tall roofs.
    const masts = tower && floors >= 20 ? 1 + Math.floor(rand() * 3) : floors >= 14 && rand() < 0.35 ? 1 : 0;
    for (let k = 0; k < masts; k++) {
      const big = k === 0 && floors >= 30 && rand() < 0.5;
      item('mast', put(r, big ? 1.2 : 0.5, big ? 1.2 : 0.5, { gap: 0.6 }), y, big ? 14 + rand() * 12 : 4 + rand() * 6, { big });
    }
    // Walkway pads from the bulkhead's door.
    if (pent && (roofs[0].type === 'white' || roofs[0].type === 'grey' || roofs[0].type === 'dark')) {
      const cz = (pent.z1 + pent.z2) / 2;
      const ex = rand() < 0.5 ? r.x1 + 1.3 : r.x2 - 1.3;
      if (Math.abs(ex - (ex < pent.x1 ? pent.x1 : pent.x2)) > 2) items.push({ t: 'pad', x1: Math.min(ex, pent.x1), x2: Math.max(ex, pent.x2), z1: cz - 0.45, z2: cz + 0.45, y, h: 0.03, k: rand(), imp: false });
    }
  }
  // Terraces of setbacks: gardens and decks on some, plant and vents on others.
  for (const r of roofs) {
    if (!r.terrace) continue;
    const w = r.x2 - r.x1, d = r.z2 - r.z1;
    if (Math.min(w, d) < 3.2) continue;
    if (rand() < 0.45) garden(r, r.y, 0.7);
    else for (let k = 0, n = Math.round((w * d) / 60); k < n && k < 6; k++) item(rand() < 0.6 ? 'unit' : 'vent', put(r, 1.8 + rand(), 1.2 + rand() * 0.6, { edge: 1, gap: 0.8 }), r.y, 0.9 + rand() * 0.5, { fans: 1 });
  }

  /** Planter beds along a deck. */
  function garden(r, y, edge) {
    const w = r.x2 - r.x1, d = r.z2 - r.z1;
    const dw = Math.min(w - 2 * edge, 4 + rand() * 9), dd = Math.min(d - 2 * edge, 3 + rand() * 6);
    const deck = put(r, dw, dd, { edge, gap: 0.6 });
    if (!deck) return;
    item('deck', deck, y, 0.15);
    const along = deck.x2 - deck.x1 > deck.z2 - deck.z1;
    for (let k = 0, n = 2 + Math.floor(rand() * 3); k < n; k++) {
      const s = 0.9 + rand() * 0.5;
      const t = (k + 0.5) / n;
      const p = along ? { x1: deck.x1 + t * (deck.x2 - deck.x1) - s, x2: deck.x1 + t * (deck.x2 - deck.x1) + s, z1: deck.z1 + 0.1, z2: deck.z1 + 0.1 + 0.9 } : { x1: deck.x1 + 0.1, x2: deck.x1 + 1.0, z1: deck.z1 + t * (deck.z2 - deck.z1) - s, z2: deck.z1 + t * (deck.z2 - deck.z1) + s };
      items.push({ t: 'planter', ...p, y: y + 0.15, h: 0.55, k: rand(), imp: false });
    }
  }
  return { roofs, items, type: mainType, color: ROOF_TYPES[mainType].color };
}
