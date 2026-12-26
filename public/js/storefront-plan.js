// What stands in a building's shop fronts: which ground-floor bays make up each shop, what the shop
// is (its trade, its invented name), its sign (lightbox, channel letters, halo-lit letters, painted
// fascia, neon, or only the awning's valance), a blade sign, the awning, what is on the glass (vinyl
// lettering, an OPEN sign, a neon word in the window, FOR LEASE) and whether it closes at night (dark,
// or behind a roller shutter). Plain data from a hash of the building's key and side, so every client
// draws the same street; no three.js (the server may import it). storefront.js draws it.
//
// Shop names are invented and generic: no real brands.

import { hashUnit } from './facade-plan.js';

/** Interior kinds (storefront.js draws a back wall and a furniture card for each); lobby: office tower lobbies. */
export const INTERIORS = ['cafe', 'bar', 'grocery', 'pharmacy', 'fashion', 'books', 'service', 'salon', 'gallery', 'vacant', 'lobby'];

/**
 * Trades: interior (INTERIORS index), light (0 warm 2700 K, 1 neutral, 2 cool), late (chance it is
 * open at night), neon (NEON_WORDS that may hang in its window), depth (m, shop floor depth).
 */
export const TRADES = {
  cafe: { interior: 0, light: 0, late: 0.35, neon: [1, 2, 0], depth: 7 },
  bakery: { interior: 0, light: 0, late: 0.1, neon: [0], depth: 6 },
  bar: { interior: 1, light: 0, late: 0.95, neon: [3, 4, 14, 0], depth: 9 },
  food: { interior: 1, light: 0, late: 0.85, neon: [0, 13, 5], depth: 8 },
  grocery: { interior: 2, light: 2, late: 0.6, neon: [0, 7, 8], depth: 9 },
  pharmacy: { interior: 3, light: 2, late: 0.5, neon: [0, 6], depth: 8 },
  fashion: { interior: 4, light: 1, late: 0.15, neon: [], depth: 8 },
  books: { interior: 5, light: 0, late: 0.2, neon: [0, 10], depth: 8 },
  service: { interior: 6, light: 2, late: 0.05, neon: [0], depth: 6 },
  salon: { interior: 7, light: 1, late: 0.15, neon: [0, 9], depth: 7 },
  gallery: { interior: 8, light: 1, late: 0.3, neon: [], depth: 9 },
  vacant: { interior: 9, light: 1, late: 0, neon: [], depth: 7 },
};

// Font keys (storefront.js): serif, serifI (italic), didone, sans, light, black, cond, script, slab.
// mark: a small emblem left of the name (cross, cup, scissors, stripes, circle, tri).
export const SHOPS = [
  { t: 'DAYBREAK', sub: 'COFFEE', trade: 'cafe', font: 'cond', bg: '#1f3b33', fg: '#f3e6c4', mark: 'cup' },
  { t: 'Little Bean', trade: 'cafe', font: 'serifI', bg: '#2b1d16', fg: '#f6e7d0', neon: true },
  { t: 'ROAST & CO', trade: 'cafe', font: 'slab', bg: '#efe7d8', fg: '#3a2418' },
  { t: 'Corner Cafe', trade: 'cafe', font: 'script', bg: '#1b1b1d', fg: '#ffd7a0', neon: true },
  { t: 'BAKERY', sub: 'BREAD · PASTRY', trade: 'bakery', font: 'serifI', bg: '#f0d9b5', fg: '#5a3418' },
  { t: 'BAGELS', trade: 'bakery', font: 'serif', bg: '#ede0c8', fg: '#3d2b1f' },
  { t: 'THE LANTERN', trade: 'bar', font: 'didone', bg: '#141414', fg: '#e8b765', neon: true },
  { t: 'BRASS RAIL', sub: 'TAVERN', trade: 'bar', font: 'serif', bg: '#2a1a12', fg: '#e3c27a', neon: true },
  { t: 'OAK & ASH', trade: 'bar', font: 'light', bg: '#1a1c1b', fg: '#e9e4d8' },
  { t: 'TAVERN', sub: 'SINCE 1924', trade: 'bar', font: 'slab', bg: '#4a1717', fg: '#f3e2c0', neon: true },
  { t: 'Trattoria', trade: 'food', font: 'script', bg: '#203a2a', fg: '#f6ecd6', neon: true },
  { t: 'NOODLE HOUSE', trade: 'food', font: 'black', bg: '#f4a259', fg: '#1d1d1d' },
  { t: 'PIZZA', sub: 'BY THE SLICE', trade: 'food', font: 'black', bg: '#2e7d32', fg: '#ffffff', neon: true },
  { t: 'SUSHI BAR', trade: 'food', font: 'sans', bg: '#1c1c1c', fg: '#e63946', mark: 'circle' },
  { t: 'DINER', sub: 'OPEN 24 HRS', trade: 'food', font: 'black', bg: '#c62828', fg: '#fdf0d5', neon: true },
  { t: 'TACOS', trade: 'food', font: 'black', bg: '#ffb703', fg: '#8e2c18', neon: true },
  { t: 'BISTRO 41', trade: 'food', font: 'didone', bg: '#7b1e1e', fg: '#f3e9d2' },
  { t: 'BURGERS', trade: 'food', font: 'black', bg: '#1b1b1b', fg: '#ffc94a', neon: true },
  { t: 'RAMEN', trade: 'food', font: 'sans', bg: '#f6efe4', fg: '#b3261e', neon: true },
  { t: 'CITY MARKET', sub: 'FRESH PRODUCE', trade: 'grocery', font: 'cond', bg: '#386641', fg: '#f2e8cf' },
  { t: 'DELI & GROCERY', trade: 'grocery', font: 'black', bg: '#a8322d', fg: '#fff7e8' },
  { t: 'GREEN GROCER', trade: 'grocery', font: 'serif', bg: '#22412f', fg: '#e8dcbc' },
  { t: 'WINE & SPIRITS', trade: 'grocery', font: 'serif', bg: '#2b193d', fg: '#f1d6a8' },
  { t: 'HARDWARE', trade: 'grocery', font: 'black', bg: '#f2c14e', fg: '#1d1d1d' },
  { t: 'Florist', trade: 'grocery', font: 'script', bg: '#f6e6ea', fg: '#9b2948' },
  { t: 'PHARMACY', trade: 'pharmacy', font: 'sans', bg: '#ffffff', fg: '#c8102e', mark: 'cross' },
  { t: 'CITY DRUG', trade: 'pharmacy', font: 'cond', bg: '#0d4f8b', fg: '#ffffff', mark: 'cross' },
  { t: 'CONVENIENCE', sub: 'OPEN LATE', trade: 'pharmacy', font: 'sans', bg: '#f5f5f2', fg: '#1d4e89', neon: true },
  { t: 'ATELIER NOVA', trade: 'fashion', font: 'light', bg: '#f3efe6', fg: '#1b1b1b', spaced: true },
  { t: 'THREADS', trade: 'fashion', font: 'didone', bg: '#111111', fg: '#f1ece2' },
  { t: 'SHOE GALLERY', trade: 'fashion', font: 'light', bg: '#e9e6e0', fg: '#222222' },
  { t: 'LINEN & WOOL', trade: 'fashion', font: 'serif', bg: '#d9cfbf', fg: '#2f2a24' },
  { t: 'MERIDIAN', trade: 'fashion', font: 'light', bg: '#0f1214', fg: '#d9d4c7', spaced: true },
  { t: 'Vintage', trade: 'fashion', font: 'script', bg: '#3b1f2b', fg: '#f3c6d3', neon: true },
  { t: 'JEWELERS', trade: 'fashion', font: 'didone', bg: '#0e0e10', fg: '#d4af37', spaced: true },
  { t: 'PAPER TRAIL', sub: 'BOOKS', trade: 'books', font: 'serif', bg: '#22412f', fg: '#e8dcbc' },
  { t: 'BOOKS', sub: 'NEW & USED', trade: 'books', font: 'serif', bg: '#5b2333', fg: '#f4e3c3' },
  { t: 'TOY BOX', trade: 'books', font: 'black', bg: '#3a86ff', fg: '#ffbe0b' },
  { t: 'RECORDS', trade: 'books', font: 'slab', bg: '#151515', fg: '#f05a28', neon: true },
  { t: 'SAVINGS BANK', sub: 'SINCE 1891', trade: 'service', font: 'didone', bg: '#0b2a4a', fg: '#e9eef4' },
  { t: 'CLEANERS', sub: 'SAME DAY', trade: 'service', font: 'cond', bg: '#1f6f8b', fg: '#ffffff' },
  { t: 'OPTICIAN', trade: 'service', font: 'sans', bg: '#e9e9e7', fg: '#253746', mark: 'circle' },
  { t: 'TRAVEL', trade: 'service', font: 'light', bg: '#004e64', fg: '#f4f4f4', mark: 'tri' },
  { t: 'PRINT & COPY', trade: 'service', font: 'cond', bg: '#232323', fg: '#ffd400' },
  { t: 'PHONE REPAIR', trade: 'service', font: 'sans', bg: '#101820', fg: '#00d1b2', neon: true },
  { t: 'Tailor', trade: 'service', font: 'serifI', bg: '#2d3142', fg: '#f4f1de' },
  { t: 'BARBER', trade: 'salon', font: 'serif', bg: '#f5f5f5', fg: '#b71c1c', mark: 'stripes', neon: true },
  { t: 'HAIR STUDIO', trade: 'salon', font: 'light', bg: '#1d1d1f', fg: '#f2d5c4' },
  { t: 'Nails & Spa', trade: 'salon', font: 'script', bg: '#f7e1e6', fg: '#a23b5c', neon: true },
  { t: 'GALLERY 9', trade: 'gallery', font: 'light', bg: '#fafafa', fg: '#111111', spaced: true },
  { t: 'NORTHLINE', trade: 'gallery', font: 'sans', bg: '#ffffff', fg: '#1d3557', mark: 'tri' },
  { t: 'ARCADIA', trade: 'gallery', font: 'light', bg: '#264653', fg: '#e9c46a', spaced: true },
];

/** Words in neon tubes that hang in shop windows (storefront.js atlas, blue channel). */
export const NEON_WORDS = ['OPEN', 'COFFEE', 'ESPRESSO', 'COCKTAILS', 'BEER', 'PIZZA', 'OPEN 24 HRS', 'ATM', 'DELI', 'WALK-INS', 'VINYL', 'HOT FOOD', 'LIQUOR', 'NOODLES', 'LIVE MUSIC', 'SUSHI'];

/** Neon tube colors (light), by index. */
export const NEON_COLORS = ['#ff2d55', '#ff8a1f', '#35e0ff', '#ff3df2', '#7dff6a', '#fff1c9', '#4d7bff'];

/** Sign kinds by style family: weights for box, channel, halo, painted, neon, awning (name on the valance). */
const SIGN_WEIGHTS = {
  historic: { box: 1.5, channel: 1, halo: 0.6, painted: 3, neon: 1.6, awning: 1.4 },
  deco: { box: 1, channel: 2, halo: 3, painted: 0.8, neon: 1.4, awning: 0.4 },
  modern: { box: 2.6, channel: 3, halo: 1.6, painted: 0.2, neon: 0.8, awning: 0.3 },
  industrial: { box: 2, channel: 1.2, halo: 0.6, painted: 2.2, neon: 2, awning: 0.6 },
};

/** Storefront frame colors by family (painted wood, bronze, anodized aluminum, black steel). */
const FRAMES = {
  historic: ['#1f3a2e', '#4a1c1c', '#141516', '#1b2a3a', '#2e2a24', '#5c4630', '#d8cfb8'],
  deco: ['#3d2f1f', '#5a4428', '#141516', '#2a2622'],
  modern: ['#8e9499', '#1a1b1d', '#3a3d41', '#b9bec2'],
  industrial: ['#1c1d1e', '#2b2d2f', '#3b2a1e'],
};

/** Bulkheads (the panel under the shop window) by family. */
const BULKHEADS = { historic: ['panel', 'panel', 'tile', 'granite'], deco: ['granite', 'granite', 'panel'], modern: ['metal', 'granite', 'none'], industrial: ['none', 'metal', 'panel'] };

const pick = (list, u) => list[Math.min(list.length - 1, Math.floor(u * list.length))];
function weighted(weights, u) {
  const entries = Object.entries(weights);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  for (const [k, w] of entries) if (u * total < (acc += w)) return k;
  return entries[entries.length - 1][0];
}

/** The family whose storefront look a building style gets. */
export const shopFamily = (style) => (style?.family === 'deco' ? 'deco' : style?.family === 'modern' || style?.family === 'tower' ? 'modern' : style?.family === 'industrial' ? 'industrial' : 'historic');

/**
 * The shops of one side's ground floor. ops: the floor's openings (facade-plan.js planOpenings), in
 * groups of up to three bays (a door in the middle one). Returns, per group, { i0, i1 (opening
 * indices, inclusive), u0, u1 (m along the side), shop (SHOPS index, -1 vacant), trade, sign (box,
 * channel, halo, painted, neon, awning, none), blade (null, 'box', 'neon', 'hanging'), awning (null,
 * 'fabric', 'striped', 'canopy'), lettering (name in vinyl or gilt on the glass), neon (NEON_WORDS
 * index in the window or -1), neonColor, late (open at night), shutter (closed behind a roller
 * shutter at night), frame (color), bulkhead, flicker (its neon flickers now and then) }.
 */
export function shopFronts(key, side, family, ops, awnings) {
  const out = [];
  let prev = -1;
  for (let i = 0, g = 0; i < ops.length; i += 3, g++) {
    const grp = ops.slice(i, i + 3);
    const h = (salt) => hashUnit(`${key}|${side}|${g}`, salt);
    const vacant = h(1) < 0.07;
    let shop = -1;
    if (!vacant) {
      shop = Math.floor(h(2) * SHOPS.length);
      if (shop === prev) shop = (shop + 1 + Math.floor(h(3) * 5)) % SHOPS.length;
      prev = shop;
    }
    const s = SHOPS[shop];
    const tradeName = vacant ? 'vacant' : s.trade;
    const trade = TRADES[tradeName];
    let sign = vacant ? 'none' : weighted(SIGN_WEIGHTS[family], h(4));
    if (sign === 'neon' && !s.neon) sign = family === 'historic' ? 'painted' : 'box';
    if (sign === 'awning' && !awnings) sign = 'painted';
    const awningKind = vacant ? null : sign === 'awning' ? (h(5) < 0.4 ? 'striped' : 'fabric')
      : awnings && h(6) < 0.55 ? (h(5) < 0.3 ? 'striped' : 'fabric')
      : family === 'modern' && h(6) < 0.3 ? 'canopy' : null;
    const bladeU = h(7);
    const blade = vacant ? null : bladeU < (family === 'historic' ? 0.3 : 0.18) ? (s.neon && h(8) < 0.5 ? 'neon' : family === 'historic' && h(8) < 0.75 ? 'hanging' : 'box') : null;
    const late = !vacant && h(9) < trade.late;
    const words = trade.neon;
    const neonU = h(10);
    const neon = vacant || !words.length ? -1 : neonU < (late ? 0.65 : 0.3) ? words[Math.floor(h(11) * words.length)] : -1;
    out.push({
      i0: i, i1: i + grp.length - 1, u0: grp[0].u0, u1: grp[grp.length - 1].u1,
      shop, trade: tradeName, sign, blade, awning: awningKind,
      lettering: !vacant && (sign === 'awning' || sign === 'none' || h(12) < (family === 'historic' ? 0.45 : 0.25)),
      neon, neonColor: Math.floor(h(13) * NEON_COLORS.length),
      late, shutter: !late && h(14) < (family === 'industrial' ? 0.75 : family === 'historic' ? 0.45 : 0.3),
      frame: pick(FRAMES[family], h(15)), bulkhead: pick(BULKHEADS[family], h(16)),
      flicker: h(17) < 0.2,
    });
  }
  return out;
}
