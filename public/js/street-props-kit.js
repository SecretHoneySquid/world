// Street clutter, generated in code (no assets): bike racks, planters, café sets, sandwich boards,
// trash bags, bollards, bus shelters, parking meters, sidewalk sheds, construction hoardings,
// utility cabinets, mailboxes, cones and barricades, wooden utility poles.
//
//   CLUTTER                          { kind: { variants, label } }
//   clutterGeometry(kind, variant)   one cached BufferGeometry per kind and variant: NON-indexed, exactly
//                                    position, normal, uv, color (Float32, itemSize 3/3/2/3), so every
//                                    kind can go into one THREE.BatchedMesh
//   clutterMaterial()                the one shared material of all of them (MeshStandardMaterial:
//                                    vertex colors × a colour atlas, roughness / metalness from an
//                                    ORM atlas, emissive from a "lit" atlas; emissiveIntensity 0, the
//                                    caller drives it by night)
//   clutterInfo(kind, variant)       { w (along X), d (along Z), h } of its bounds, meters
//   poleWirePoints(variant)          where overhead wires attach to a utility pole (local [x, y, z])
//
// Frame: the foot's centre at the origin on the sidewalk (y = 0), +Y up, +Z toward the road (the
// curb), +X along the curb. Meters. Plain parts take their colour from vertex colours, with UVs on a
// small white "swatch" of the atlases that only sets roughness and metalness; printed parts (posters,
// chalkboards, signs, concrete, wood, plywood, screens) map into textured cells. Vertex colours are
// darker near the ground (grime). Randomness is seeded (noise.js mulberry32). Canvases are drawn in the
// browser only: in Node the material has no maps.

import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './noise.js';

// ---- atlases ---------------------------------------------------------------------------------------

const AW = 2048, AH = 1024; // colour atlas; the ORM atlas is a quarter of it, the lit one half
const INSET = 6; // px kept inside a cell's edge (mip bleed)

// Swatches: 64 px squares in the atlas's top-left 512 x 256, 8 a row. [roughness, metalness, lit]
const SWATCH = {
  paint: [0.55, 0.15], metal: [0.35, 0.85], galv: [0.45, 0.7], rubber: [0.9, 0], plastic: [0.45, 0],
  glass: [0.06, 0.1], fabric: [0.85, 0], foliage: [0.8, 0], glossy: [0.22, 0], matte: [0.92, 0],
  wood: [0.75, 0], lamp: [0.3, 0, 1], reflect: [0.3, 0.25], satin: [0.4, 0.35], chrome: [0.14, 1], soil: [0.97, 0],
  enamel: [0.32, 0.05], rust: [0.82, 0.35],
};
const SW_NAMES = Object.keys(SWATCH);
const swatchCenter = (name) => {
  const k = SW_NAMES.indexOf(name);
  const x = (k % 8) * 64 + 32, y = Math.floor(k / 8) * 64 + 32;
  return [x / AW, 1 - y / AH];
};

// Textured cells [x, y, w, h] in atlas px, with their roughness and metalness.
const CELL = {
  concrete: [512, 0, 256, 256, 0.92, 0],
  wood: [768, 0, 256, 256, 0.78, 0],
  plywood: [1024, 0, 256, 256, 0.86, 0],
  screen: [1280, 0, 256, 256, 0.9, 0],
  sticker: [1536, 0, 256, 256, 0.55, 0.3],
  stripes: [1792, 0, 256, 256, 0.42, 0],
  chalk0: [0, 256, 256, 256, 0.9, 0], chalk1: [256, 256, 256, 256, 0.9, 0], chalk2: [512, 256, 256, 256, 0.9, 0], chalk3: [768, 256, 256, 256, 0.9, 0],
  poster0: [1024, 256, 256, 256, 0.72, 0], poster1: [1280, 256, 256, 256, 0.72, 0], poster2: [1536, 256, 256, 256, 0.72, 0], poster3: [1792, 256, 256, 256, 0.72, 0],
  ad0: [0, 512, 256, 512, 0.12, 0], ad1: [256, 512, 256, 512, 0.12, 0],
  sign: [512, 512, 256, 256, 0.6, 0],
  nobillsG: [768, 512, 512, 128, 0.82, 0], bus: [768, 640, 256, 128, 0.35, 0.4], mail: [1024, 640, 256, 128, 0.4, 0.1],
  nobillsB: [768, 768, 512, 128, 0.82, 0],
  meter: [1280, 512, 256, 128, 0.3, 0.3], kiosk: [1280, 640, 256, 128, 0.1, 0],
};
const LIT_CELLS = new Set(['ad0', 'ad1', 'kiosk']);

/** UV rect [u0, v0, u1, v1] of a cell (flipY texture), inset. */
const cellUV = (c) => {
  const [x, y, w, h] = CELL[c];
  return [(x + INSET) / AW, 1 - (y + h - INSET) / AH, (x + w - INSET) / AW, 1 - (y + INSET) / AH];
};

function makeCanvas(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** Value noise in [0, 1] (seeded), 2D. */
function noise2(seed) {
  const h = (x, y) => {
    let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  return (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = h(xi, yi), b = h(xi + 1, yi), c = h(xi, yi + 1), d = h(xi + 1, yi + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
}

/** Value noise in [0, 1] (seeded), 3D (blob displacement). */
function noise3(seed) {
  const h = (x, y, z) => {
    let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647) + Math.imul(seed, 1442695041)) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const s = (t) => t * t * (3 - 2 * t);
  return (x, y, z) => {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = s(x - xi), fy = s(y - yi), fz = s(z - zi);
    const L = (a, b, t) => a + (b - a) * t;
    const c00 = L(h(xi, yi, zi), h(xi + 1, yi, zi), fx), c10 = L(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), fx);
    const c01 = L(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), fx), c11 = L(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), fx);
    return L(L(c00, c10, fy), L(c01, c11, fy), fz);
  };
}

/** Text squeezed to fit width w. */
function fitText(g, text, x, y, w, size, font) {
  g.font = font(size);
  const tw = g.measureText(text).width;
  const k = tw > w ? w / tw : 1;
  g.save();
  g.translate(x, y);
  g.scale(k, 1);
  g.fillText(text, 0, 0);
  g.restore();
}

/** Grain: per-pixel brightness noise over a rect of a 2D context. */
function grain(g, x, y, w, h, amp, seed, sx = 3, sy = 3) {
  const img = g.getImageData(x, y, w, h), d = img.data;
  const n = noise2(seed), m = noise2(seed + 7);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const q = (j * w + i) * 4;
    const v = ((n(i / sx, j / sy) - 0.5) * 0.7 + (m(i / 1.3, j / 1.3) - 0.5) * 0.3) * amp;
    d[q] = Math.max(0, Math.min(255, d[q] + v));
    d[q + 1] = Math.max(0, Math.min(255, d[q + 1] + v));
    d[q + 2] = Math.max(0, Math.min(255, d[q + 2] + v));
  }
  g.putImageData(img, x, y);
}

/** Draws a cell's content in a sub-rect (px of the colour atlas); aspect: the mapped surface's height / width
 * in meters divided by the cell's h / w, so drawings look right on the stretched surface. */
function inCell(g, name, fn) {
  const [x, y, w, h] = CELL[name];
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.translate(x, y);
  fn(g, w, h);
  g.restore();
}

const CHALK = [
  { lines: [['COFFEE', 34, '#f4f1e8'], ['ESPRESSO  3.50', 17, '#f4f1e8'], ['LATTE  4.50', 17, '#f9c6d4'], ['CAPPUCCINO  4', 17, '#f4f1e8'], ['COLD BREW  5', 17, '#bfe6f5']], doodle: 'cup' },
  { lines: [["TODAY'S", 22, '#ffe58a'], ['SPECIAL', 30, '#f4f1e8'], ['SOUP +', 20, '#f4f1e8'], ['SANDWICH', 20, '#f4f1e8'], ['12', 34, '#f9c6d4']], doodle: 'star' },
  { lines: [['HAPPY', 30, '#bfe6f5'], ['HOUR', 30, '#bfe6f5'], ['4 - 7 PM', 20, '#f4f1e8'], ['BEER 5', 18, '#ffe58a'], ['WINE 7', 18, '#f9c6d4']], doodle: 'glass' },
  { lines: [['OPEN', 40, '#f4f1e8'], ['COME', 22, '#ffe58a'], ['ON IN!', 22, '#ffe58a'], ['FRESH BAKED', 15, '#f4f1e8'], ['DAILY', 15, '#f4f1e8']], doodle: 'heart' },
];

const POSTERS = [
  { bg: ['#1b1440', '#7a1f6e'], acc: '#ffcf3a', fg: '#ffffff', big: 'LIVE', mid: 'FRIDAY', small: 'DOORS 8PM · ALL AGES', shape: 'circle' },
  { bg: ['#0c1a2b', '#26415f'], acc: '#f2e9d8', fg: '#f2e9d8', big: 'NIGHT', mid: 'CITY', small: 'IN THEATERS SOON', shape: 'moon' },
  { bg: ['#f3e7c9', '#e7d5a8'], acc: '#3f7d3a', fg: '#26421f', big: 'FARMERS', mid: 'MARKET', small: 'SATURDAYS 8 - 1', shape: 'leaf' },
  { bg: ['#ffd23f', '#ffb703'], acc: '#111111', fg: '#111111', big: 'COMEDY', mid: 'NIGHT', small: 'WED · 9PM · FREE', shape: 'mic' },
];

const ADS = [
  { bg: ['#ff7a3d', '#ffb347'], acc: '#ffffff', fg: '#3b1300', big: 'FRESH', mid: 'squeezed daily', small: 'ORANGE · LIME · MANGO', shape: 'fruit' },
  { bg: ['#0f4c81', '#69b3e7'], acc: '#ffe9a8', fg: '#ffffff', big: 'VISIT', mid: 'THE LAKE', small: 'WEEKEND TRAINS EVERY HOUR', shape: 'sun' },
];

function drawPoster(g, w, h, p, ky) {
  const gr = g.createLinearGradient(0, 0, 0, h);
  gr.addColorStop(0, p.bg[0]);
  gr.addColorStop(1, p.bg[1]);
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h);
  g.save();
  g.scale(1, ky); // drawn for the surface's aspect
  const H = h / ky;
  g.fillStyle = p.acc;
  const cx = w / 2, cy = H * 0.33;
  if (p.shape === 'circle') (g.beginPath(), g.arc(cx, cy, w * 0.28, 0, Math.PI * 2), g.fill());
  else if (p.shape === 'moon') {
    g.beginPath(); g.arc(cx + 20, cy - 10, w * 0.2, 0, Math.PI * 2); g.fill();
    g.fillStyle = p.bg[0]; g.beginPath(); g.arc(cx + 42, cy - 22, w * 0.18, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#0a0f18';
    for (let i = 0; i < 9; i++) g.fillRect(i * (w / 9), cy + 30 - ((i * 37) % 50), w / 9 - 3, H);
  } else if (p.shape === 'leaf') {
    for (let i = 0; i < 3; i++) (g.beginPath(), g.ellipse(cx - 40 + i * 40, cy, 18, 40, (i - 1) * 0.5, 0, Math.PI * 2), g.fill());
  } else if (p.shape === 'mic') {
    g.beginPath(); g.arc(cx, cy - 15, 26, 0, Math.PI * 2); g.fill();
    g.fillRect(cx - 6, cy + 5, 12, 60);
  } else if (p.shape === 'fruit') {
    g.beginPath(); g.arc(cx, cy, w * 0.3, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#ffd08a';
    for (let i = 0; i < 8; i++) (g.beginPath(), g.moveTo(cx, cy), g.arc(cx, cy, w * 0.25, (i * Math.PI) / 4 + 0.08, ((i + 1) * Math.PI) / 4 - 0.08), g.closePath(), g.fill());
    g.fillStyle = '#ffffff'; g.beginPath(); g.arc(cx, cy, 10, 0, Math.PI * 2); g.fill();
  } else if (p.shape === 'sun') {
    g.beginPath(); g.arc(cx, cy + 20, w * 0.22, Math.PI, 0); g.fill();
    g.fillStyle = 'rgba(255,255,255,0.35)';
    for (let i = 0; i < 5; i++) g.fillRect(20, cy + 30 + i * 12, w - 40, 3);
  }
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = p.fg;
  fitText(g, p.big, cx, H * 0.64, w - 24, 52, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
  fitText(g, p.mid, cx, H * 0.76, w - 30, 30, (s) => `bold ${s}px Georgia, serif`);
  g.fillRect(30, H * 0.84, w - 60, 2);
  fitText(g, p.small, cx, H * 0.9, w - 30, 14, (s) => `bold ${s}px Arial, sans-serif`);
  g.restore();
}

let atlas;
/** { map, orm, lit } textures (null in Node). */
function atlases() {
  if (atlas) return atlas;
  const c = makeCanvas(AW, AH);
  if (!c) return (atlas = { map: null, orm: null, lit: null });
  const g = c.getContext('2d', { willReadFrequently: true });
  const o = makeCanvas(AW / 4, AH / 4), go = o.getContext('2d');
  const l = makeCanvas(AW / 2, AH / 2), gl = l.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, AW, AH);
  go.fillStyle = 'rgb(255, 230, 0)';
  go.fillRect(0, 0, AW / 4, AH / 4);
  gl.fillStyle = '#000';
  gl.fillRect(0, 0, AW / 2, AH / 2);
  // Swatches: white, their roughness / metalness in the ORM atlas.
  SW_NAMES.forEach((name, k) => {
    const [r, m, lit] = SWATCH[name];
    const x = (k % 8) * 64, y = Math.floor(k / 8) * 64;
    go.fillStyle = `rgb(255, ${Math.round(r * 255)}, ${Math.round(m * 255)})`;
    go.fillRect(x / 4, y / 4, 16, 16);
    if (lit) {
      gl.fillStyle = '#fff1d6';
      gl.fillRect(x / 2, y / 2, 32, 32);
    }
  });
  for (const [name, [x, y, w, h, r, m]] of Object.entries(CELL)) {
    go.fillStyle = `rgb(255, ${Math.round(r * 255)}, ${Math.round(m * 255)})`;
    go.fillRect(x / 4, y / 4, w / 4, h / 4);
  }
  const r = mulberry32(4242);
  // Concrete: light grey with fine aggregate and a few stains (tinted by vertex colour).
  inCell(g, 'concrete', (g, w, h) => {
    g.fillStyle = '#dcdad5';
    g.fillRect(0, 0, w, h);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = r() < 0.5 ? `rgba(90,88,84,${0.15 + r() * 0.25})` : `rgba(255,255,255,${0.2 + r() * 0.3})`;
      g.fillRect(r() * w, r() * h, 1 + r() * 1.5, 1 + r() * 1.5);
    }
    for (let i = 0; i < 6; i++) {
      const x = r() * w, y = r() * h, rr = 20 + r() * 40;
      const gr = g.createRadialGradient(x, y, 0, x, y, rr);
      gr.addColorStop(0, 'rgba(70,66,60,0.18)');
      gr.addColorStop(1, 'rgba(70,66,60,0)');
      g.fillStyle = gr;
      g.fillRect(x - rr, y - rr, rr * 2, rr * 2);
    }
  });
  grain(g, CELL.concrete[0], CELL.concrete[1], 256, 256, 26, 11);
  // Wood: horizontal planks with grain (tinted).
  inCell(g, 'wood', (g, w, h) => {
    g.fillStyle = '#e9e0d2';
    g.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 2) {
      g.fillStyle = `rgba(120,95,70,${0.05 + 0.12 * Math.abs(Math.sin(y * 0.37 + Math.sin(y * 0.05) * 3))})`;
      g.fillRect(0, y, w, 1);
    }
    for (let y = 0; y < h; y += 42) {
      g.fillStyle = 'rgba(60,45,30,0.55)';
      g.fillRect(0, y, w, 2);
    }
  });
  grain(g, CELL.wood[0], CELL.wood[1], 256, 256, 14, 13, 14, 1.5);
  // Plywood: faint grain and the sheet joints of a 3 m panel (1.22 m sheets).
  inCell(g, 'plywood', (g, w, h) => {
    g.fillStyle = '#eeeae2';
    g.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 3) {
      g.fillStyle = `rgba(140,120,90,${0.03 + 0.05 * Math.abs(Math.sin(y * 0.21))})`;
      g.fillRect(0, y, w, 2);
    }
    g.fillStyle = 'rgba(40,36,30,0.6)';
    for (const x of [104, 208]) g.fillRect(x, 0, 2, h);
    for (let i = 0; i < 30; i++) {
      g.fillStyle = 'rgba(60,55,50,0.5)';
      g.fillRect(r() * w, r() * h, 2, 2);
    }
    // Weathering streaks.
    for (let i = 0; i < 14; i++) {
      const x = r() * w;
      const gr = g.createLinearGradient(0, 0, 0, h);
      gr.addColorStop(0, 'rgba(80,70,60,0.12)');
      gr.addColorStop(1, 'rgba(80,70,60,0)');
      g.fillStyle = gr;
      g.fillRect(x, 0, 3 + r() * 6, h * (0.3 + r() * 0.6));
    }
  });
  grain(g, CELL.plywood[0], CELL.plywood[1], 256, 256, 10, 17, 30, 2);
  // Privacy screen: green woven mesh, grommets on top, a few wrinkles.
  inCell(g, 'screen', (g, w, h) => {
    g.fillStyle = '#2f5a3b';
    g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(0,0,0,0.25)';
    for (let x = 0; x < w; x += 4) g.fillRect(x, 0, 1, h);
    for (let y = 0; y < h; y += 4) g.fillRect(0, y, w, 1);
    for (let i = 0; i < 8; i++) {
      const x = r() * w;
      const gr = g.createLinearGradient(x - 10, 0, x + 10, 0);
      gr.addColorStop(0, 'rgba(255,255,255,0)');
      gr.addColorStop(0.5, 'rgba(255,255,255,0.1)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(x - 10, 0, 20, h);
    }
    g.fillStyle = '#1d2a21';
    g.fillRect(0, 0, w, 10);
    g.fillStyle = '#c9c9c4';
    for (let x = 12; x < w; x += 32) (g.beginPath(), g.arc(x, 5, 3, 0, Math.PI * 2), g.fill());
  });
  // Cabinet: grey enamel with stickers, a tag and scratches (colour included).
  inCell(g, 'sticker', (g, w, h) => {
    g.fillStyle = '#9ea4a7';
    g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.fillRect(w / 2 - 1, 8, 2, h - 16); // the door seam
    g.fillRect(8, 8, w - 16, 2);
    const cols = ['#e63946', '#ffffff', '#f1c40f', '#2a9d8f', '#111111', '#ff8fab'];
    for (let i = 0; i < 9; i++) {
      g.save();
      g.translate(20 + r() * (w - 40), 30 + r() * (h - 60));
      g.rotate((r() - 0.5) * 0.6);
      g.fillStyle = cols[i % cols.length];
      const sw = 14 + r() * 26, sh = 10 + r() * 18;
      g.fillRect(-sw / 2, -sh / 2, sw, sh);
      g.fillStyle = 'rgba(0,0,0,0.6)';
      g.fillRect(-sw / 2 + 3, -2, sw - 6, 3);
      g.restore();
    }
    g.strokeStyle = 'rgba(30,30,40,0.85)';
    g.lineWidth = 5;
    g.lineCap = 'round';
    g.beginPath();
    let x = 40, y = 170;
    g.moveTo(x, y);
    for (let i = 0; i < 14; i++) g.quadraticCurveTo(x + 6 + r() * 6, y - 30 + r() * 60, (x += 12), y + (r() - 0.5) * 20);
    g.stroke();
    g.strokeStyle = 'rgba(255,255,255,0.35)';
    g.lineWidth = 1;
    for (let i = 0; i < 20; i++) {
      const sx = r() * w, sy = r() * h;
      g.beginPath();
      g.moveTo(sx, sy);
      g.lineTo(sx + (r() - 0.5) * 30, sy + (r() - 0.5) * 8);
      g.stroke();
    }
  });
  grain(g, CELL.sticker[0], CELL.sticker[1], 256, 256, 10, 19);
  // Barricade stripes: orange and white at 45°.
  inCell(g, 'stripes', (g, w, h) => {
    g.fillStyle = '#f4f1ea';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#e8601c';
    for (let k = -h; k < w + h; k += 64) {
      g.beginPath();
      g.moveTo(k, 0);
      g.lineTo(k + 32, 0);
      g.lineTo(k + 32 - h, h);
      g.lineTo(k - h, h);
      g.closePath();
      g.fill();
    }
  });
  grain(g, CELL.stripes[0], CELL.stripes[1], 256, 256, 10, 23);
  // Chalkboards (a 0.5 x 0.72 m face: drawn squeezed 0.7 tall so it reads right).
  CHALK.forEach((cb, k) => {
    inCell(g, `chalk${k}`, (g, w, h) => {
      g.fillStyle = '#252b2b';
      g.fillRect(0, 0, w, h);
      for (let i = 0; i < 40; i++) {
        const x = r() * w, y = r() * h, rr = 8 + r() * 30;
        const gr = g.createRadialGradient(x, y, 0, x, y, rr);
        gr.addColorStop(0, 'rgba(220,225,220,0.07)');
        gr.addColorStop(1, 'rgba(220,225,220,0)');
        g.fillStyle = gr;
        g.fillRect(x - rr, y - rr, rr * 2, rr * 2);
      }
      g.save();
      g.scale(1, 0.72);
      const H = h / 0.72;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      let y = 52;
      for (const [text, size, col] of cb.lines) {
        g.fillStyle = col;
        fitText(g, text, w / 2, y, w - 30, size, (s) => (size > 25 ? `bold ${s}px "Segoe Print", "Comic Sans MS", cursive` : `${s}px "Segoe Print", "Comic Sans MS", cursive`));
        y += size * 1.35 + 6;
      }
      g.strokeStyle = '#f4f1e8';
      g.lineWidth = 3;
      g.lineCap = 'round';
      const cx = w / 2, cy = H - 52;
      g.beginPath();
      if (cb.doodle === 'cup') {
        g.moveTo(cx - 22, cy - 12); g.lineTo(cx - 16, cy + 18); g.lineTo(cx + 16, cy + 18); g.lineTo(cx + 22, cy - 12); g.closePath();
        g.moveTo(cx + 22, cy - 4); g.arc(cx + 26, cy + 2, 7, -Math.PI / 2, Math.PI / 2);
        g.moveTo(cx - 6, cy - 22); g.quadraticCurveTo(cx - 12, cy - 30, cx - 4, cy - 38);
        g.moveTo(cx + 6, cy - 22); g.quadraticCurveTo(cx, cy - 30, cx + 8, cy - 38);
      } else if (cb.doodle === 'star') {
        for (let i = 0; i < 10; i++) {
          const a = (i * Math.PI) / 5 - Math.PI / 2, rr = i % 2 ? 10 : 24;
          g.lineTo(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
        }
        g.closePath();
      } else if (cb.doodle === 'glass') {
        g.moveTo(cx - 18, cy - 20); g.lineTo(cx + 18, cy - 20); g.lineTo(cx, cy + 2); g.closePath();
        g.moveTo(cx, cy + 2); g.lineTo(cx, cy + 22); g.moveTo(cx - 12, cy + 22); g.lineTo(cx + 12, cy + 22);
      } else {
        g.moveTo(cx, cy + 18);
        g.bezierCurveTo(cx - 34, cy - 6, cx - 16, cy - 30, cx, cy - 12);
        g.bezierCurveTo(cx + 16, cy - 30, cx + 34, cy - 6, cx, cy + 18);
      }
      g.stroke();
      g.restore();
      // A chalk border.
      g.strokeStyle = 'rgba(240,240,232,0.5)';
      g.lineWidth = 2;
      g.strokeRect(12, 12, w - 24, h - 24);
    });
    grain(g, CELL[`chalk${k}`][0], CELL[`chalk${k}`][1], 256, 256, 12, 29 + k);
  });
  // Posters (0.8 x 1.1 m on hoardings and sheds).
  POSTERS.forEach((p, k) => {
    inCell(g, `poster${k}`, (g, w, h) => drawPoster(g, w, h, p, 1 / 1.38));
    grain(g, CELL[`poster${k}`][0], CELL[`poster${k}`][1], 256, 256, 8, 41 + k);
    // Torn corner and a strip of an old poster.
    inCell(g, `poster${k}`, (g, w, h) => {
      g.fillStyle = 'rgba(235,230,220,0.9)';
      g.beginPath(); g.moveTo(w, 0); g.lineTo(w - 30 - k * 8, 0); g.lineTo(w, 26 + k * 6); g.closePath(); g.fill();
    });
  });
  // Bus shelter adverts (a 1.2 x 1.75 m lightbox face).
  ADS.forEach((p, k) => inCell(g, `ad${k}`, (g, w, h) => drawPoster(g, w, h, p, 0.73)));
  // Construction sign.
  inCell(g, 'sign', (g, w, h) => {
    g.fillStyle = '#f7f5ef';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#d64511';
    g.fillRect(0, 0, w, 70);
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, 'CONSTRUCTION', w / 2, 26, w - 20, 30, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    fitText(g, 'ENTRANCE', w / 2, 52, w - 20, 22, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    g.fillStyle = '#1b1b1b';
    fitText(g, 'HARD HAT AREA', w / 2, 102, w - 20, 26, (s) => `bold ${s}px Arial, sans-serif`);
    fitText(g, 'AUTHORIZED PERSONNEL ONLY', w / 2, 134, w - 20, 15, (s) => `bold ${s}px Arial, sans-serif`);
    g.fillStyle = '#1e5aa8';
    g.beginPath(); g.arc(w / 2, 196, 34, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#ffffff';
    g.beginPath(); g.ellipse(w / 2, 202, 24, 6, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(w / 2, 198, 18, Math.PI, 0); g.fill();
  });
  // "POST NO BILLS" on green and on blue (the colour is in the cell: vertex colour white).
  for (const [name, bg] of [['nobillsG', '#284733'], ['nobillsB', '#2a4f86']]) {
    inCell(g, name, (g, w, h) => {
      g.fillStyle = bg;
      g.fillRect(0, 0, w, h);
      g.fillStyle = 'rgba(245,245,238,0.92)';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      fitText(g, 'POST  NO  BILLS', w * 0.3, h / 2, 250, 40, (s) => `bold ${s}px "Arial Narrow", Arial, sans-serif`);
      // Two small pasted bills anyway, half torn.
      g.fillStyle = '#efe6cf';
      g.fillRect(w * 0.66, 18, 70, 92);
      g.fillStyle = '#d23b2a';
      g.fillRect(w * 0.66 + 6, 26, 58, 30);
      g.fillStyle = '#ffffff';
      g.fillRect(w * 0.82, 30, 60, 80);
      g.fillStyle = '#1f2a44';
      g.fillRect(w * 0.82 + 6, 38, 48, 18);
      g.fillRect(w * 0.82 + 6, 62, 30, 6);
    });
    grain(g, CELL[name][0], CELL[name][1], CELL[name][2], CELL[name][3], 12, 51);
  }
  // Bus stop plate.
  inCell(g, 'bus', (g, w, h) => {
    g.fillStyle = '#f4f6f4';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#c62828';
    g.fillRect(0, 0, w, 24);
    g.fillStyle = '#1d3f7a';
    g.beginPath(); g.roundRect(14, 34, 72, 72, 10); g.fill();
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, '22', 50, 72, 60, 40, (s) => `900 ${s}px Arial, sans-serif`);
    g.fillStyle = '#1b1b1b';
    fitText(g, 'BUS', 168, 58, 140, 44, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    fitText(g, 'STOP', 168, 96, 140, 24, (s) => `bold ${s}px Arial, sans-serif`);
  });
  // Mailbox front: white MAIL on blue.
  inCell(g, 'mail', (g, w, h) => {
    g.fillStyle = '#1f4e9e';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, 'MAIL', w / 2, 52, w - 40, 56, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    fitText(g, 'COLLECTION BOX', w / 2, 100, w - 60, 16, (s) => `bold ${s}px Arial, sans-serif`);
  });
  // Parking meter face: a grey frame, a greenish LCD and a coin slot.
  inCell(g, 'meter', (g, w, h) => {
    g.fillStyle = '#4a4f53';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#9fb59a';
    g.fillRect(40, 18, w - 80, 46);
    g.fillStyle = '#1e2a1e';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, '2:00', w / 2, 42, w - 100, 30, (s) => `bold ${s}px "Courier New", monospace`);
    g.fillStyle = '#1a1a1a';
    g.fillRect(w / 2 - 22, 80, 44, 8);
    g.fillStyle = '#d9d9d9';
    fitText(g, 'PAY BY APP · ZONE 4113', w / 2, 108, w - 30, 12, (s) => `bold ${s}px Arial, sans-serif`);
  });
  // Pay station screen (lit at night).
  const kioskDraw = (g, w, h) => {
    g.fillStyle = '#123a6b';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#2f80d1';
    g.fillRect(0, 0, w, 28);
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, 'PAY HERE', w / 2, 15, w - 20, 18, (s) => `bold ${s}px Arial, sans-serif`);
    fitText(g, 'ENTER PLATE', w / 2, 62, w - 30, 22, (s) => `bold ${s}px Arial, sans-serif`);
    g.fillStyle = '#e9f2fb';
    g.fillRect(40, 84, w - 80, 26);
  };
  inCell(g, 'kiosk', kioskDraw);
  // The lit atlas: lamps (swatch), the adverts and the pay-station screen at half resolution.
  for (const name of LIT_CELLS) {
    const [x, y, w, h] = CELL[name];
    gl.drawImage(c, x, y, w, h, x / 2, y / 2, w / 2, h / 2);
    if (name.startsWith('ad')) {
      // A backlit poster: brighter where the poster is light, never black.
      gl.fillStyle = 'rgba(255,248,235,0.25)';
      gl.fillRect(x / 2, y / 2, w / 2, h / 2);
    }
  }
  const tex = (cv, srgb) => {
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 8;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    return t;
  };
  return (atlas = { map: tex(c, true), orm: tex(o, false), lit: tex(l, true) });
}

let material;
/** The one material of every clutter kind (cached). Its emissiveIntensity is the caller's (0 by day). */
export function clutterMaterial() {
  if (material) return material;
  const a = atlases();
  material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: a.map,
    roughnessMap: a.orm,
    metalnessMap: a.orm,
    roughness: a.orm ? 1 : 0.6,
    metalness: a.orm ? 1 : 0.1,
    emissive: '#ffffff',
    emissiveMap: a.lit,
    emissiveIntensity: 0,
    name: 'street clutter',
  });
  if (!a.lit) material.emissive.set('#000000');
  return material;
}

// ---- geometry ----------------------------------------------------------------------------------------

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const box = (w, h, d, x = 0, y = 0, z = 0) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const cyl = (rt, rb, h, segs, x = 0, y = 0, z = 0, open = false) => new THREE.CylinderGeometry(rt, rb, h, segs, 1, open).translate(x, y, z);
const lathe = (profile, segs) => new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-4), y)), segs);

/** A cylinder from a to b (open ends for thin rods). */
function rod(a, b, r, segs = 6, open = r < 0.03) {
  const d = new THREE.Vector3().subVectors(b, a);
  const len = d.length();
  const g = new THREE.CylinderGeometry(r, r, len, segs, 1, open).translate(0, len / 2, 0);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V(0, 1, 0), d.normalize()));
  return g.translate(a.x, a.y, a.z);
}

/** A curve through points (straight between them), for tubes. */
class Poly extends THREE.Curve {
  constructor(pts) {
    super();
    this.pts = pts;
    this.acc = [0];
    for (let i = 1; i < pts.length; i++) this.acc.push(this.acc[i - 1] + pts[i].distanceTo(pts[i - 1]));
  }

  getPoint(t, out = new THREE.Vector3()) {
    const L = this.acc[this.acc.length - 1] * Math.min(1, Math.max(0, t));
    let i = 1;
    while (i < this.acc.length - 1 && this.acc[i] < L) i++;
    const k = (L - this.acc[i - 1]) / Math.max(1e-6, this.acc[i] - this.acc[i - 1]);
    return out.copy(this.pts[i - 1]).lerp(this.pts[i], k);
  }
}
const tube = (pts, segs, r, radial = 6) => new THREE.TubeGeometry(new Poly(pts), segs, r, radial, false);

/** A lumpy blob (foliage, bags): a displaced icosphere with smooth normals, scaled. */
function blob(detail, sx, sy, sz, amp, seed, { freq = 1.8, fine = 0.35, flat = -Infinity, warp = null } = {}) {
  let g = new THREE.IcosahedronGeometry(1, detail);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g, 1e-4);
  const n = noise3(seed), m = noise3(seed + 99);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = 1 + amp * ((n(x * freq + 5, y * freq + 5, z * freq + 5) - 0.5) * 2 + fine * (m(x * freq * 3.1, y * freq * 3.1, z * freq * 3.1) - 0.5) * 2);
    p.setXYZ(i, x * k * sx, Math.max(flat, y * k) * sy, z * k * sz);
    if (warp) p.setXYZ(i, ...warp(p.getX(i), p.getY(i), p.getZ(i)));
  }
  g.computeVertexNormals();
  const out = g.toNonIndexed();
  g.dispose();
  return out;
}

/** A clipped hedge: a rounded box (half sizes hx, hy, hz, edge radius rad) with a leafy lumpy surface. */
function hedge(hx, hy, hz, rad, seed) {
  let g = new THREE.BoxGeometry(2, 2, 2, Math.max(3, Math.round(hx * 14)), Math.max(3, Math.round(hy * 14)), Math.max(3, Math.round(hz * 14)));
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g, 1e-4);
  const n = noise3(seed), m = noise3(seed + 5);
  const p = g.attributes.position, v = new THREE.Vector3(), c = new THREE.Vector3();
  const inner = [hx - rad, hy - rad, hz - rad];
  for (let i = 0; i < p.count; i++) {
    v.set(p.getX(i) * hx, p.getY(i) * hy, p.getZ(i) * hz);
    c.set(Math.max(-inner[0], Math.min(inner[0], v.x)), Math.max(-inner[1], Math.min(inner[1], v.y)), Math.max(-inner[2], Math.min(inner[2], v.z)));
    const d = v.clone().sub(c);
    if (d.lengthSq() > 1e-9) d.setLength(rad);
    v.copy(c).add(d);
    const k = 1 + 0.06 * (n(v.x * 6, v.y * 6, v.z * 6) - 0.5) * 2 + 0.03 * (m(v.x * 17, v.y * 17, v.z * 17) - 0.5) * 2;
    p.setXYZ(i, v.x * k, v.y * k, v.z * k);
  }
  g.computeVertexNormals();
  const out = g.toNonIndexed();
  g.dispose();
  return out;
}

const _c = new THREE.Color();

/**
 * Collects parts and merges them: each part gets UVs (a swatch, its own UVs in a cell, or a box
 * projection into a cell) and vertex colours (its colour, darker near the ground).
 */
class Kit {
  constructor(seed = 1) {
    this.list = [];
    this.rand = mulberry32(seed);
  }

  /**
   * look: a swatch name ('paint', 'metal', ...), or { cell, mode: 'keep' | 'box', size (m the cell
   * spans, box mode), flipU }. o: { grime (0-1), grimeH (m), shade, vary (per-vertex noise
   * brightness), tint: (x, y, z) => factor }.
   */
  add(geo, color, look = 'paint', o = {}) {
    let g = geo.index ? geo.toNonIndexed() : geo;
    if (g !== geo) geo.dispose();
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
    if (!g.attributes.normal) g.computeVertexNormals();
    const pos = g.attributes.position, nor = g.attributes.normal, n = pos.count;
    const uv = new Float32Array(n * 2);
    if (typeof look === 'string') {
      const [u, v] = swatchCenter(look);
      for (let i = 0; i < n; i++) (uv[i * 2] = u), (uv[i * 2 + 1] = v);
    } else {
      const [u0, v0, u1, v1] = cellUV(look.cell);
      if (look.mode === 'box') {
        g.computeBoundingBox();
        const mn = g.boundingBox.min, s = look.size ?? 1;
        for (let i = 0; i < n; i++) {
          const ax = Math.abs(nor.getX(i)), ay = Math.abs(nor.getY(i)), az = Math.abs(nor.getZ(i));
          const x = pos.getX(i) - mn.x, y = pos.getY(i) - mn.y, z = pos.getZ(i) - mn.z;
          let a, b;
          if (ay >= ax && ay >= az) (a = x), (b = z);
          else if (ax >= az) (a = z), (b = y);
          else (a = x), (b = y);
          const ua = Math.min(1, Math.max(0, a / s)), vb = Math.min(1, Math.max(0, b / s));
          uv[i * 2] = u0 + (u1 - u0) * ua;
          uv[i * 2 + 1] = v0 + (v1 - v0) * vb;
        }
      } else {
        const t = g.attributes.uv;
        for (let i = 0; i < n; i++) {
          const a = t ? t.getX(i) : 0, b = t ? t.getY(i) : 0;
          uv[i * 2] = u0 + (u1 - u0) * (look.flipU ? 1 - a : a);
          uv[i * 2 + 1] = v0 + (v1 - v0) * b;
        }
      }
    }
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    const col = new Float32Array(n * 3);
    _c.set(color).multiplyScalar(1 + (o.shade ?? 0));
    const grime = o.grime ?? 0.3, gh = o.grimeH ?? 0.6, vary = o.vary ?? 0;
    const nz = vary ? noise3(o.seed ?? 3) : null;
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const t = Math.max(0, 1 - y / gh);
      let k = 1 - grime * t * t;
      if (vary) k *= 1 + vary * (nz(x * 4, y * 4, z * 4) - 0.5) * 2;
      if (o.tint) k *= o.tint(x, y, z);
      col[i * 3] = _c.r * k * (1 + 0.05 * t * grime);
      col[i * 3 + 1] = _c.g * k;
      col[i * 3 + 2] = _c.b * k * (1 - 0.07 * t * grime);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.list.push(g);
    return this;
  }

  geometry() {
    for (const g of this.list) {
      for (const k of ['position', 'normal']) {
        const a = g.attributes[k];
        if (!(a.array instanceof Float32Array)) g.setAttribute(k, new THREE.BufferAttribute(Float32Array.from(a.array), a.itemSize));
      }
    }
    const g = mergeGeometries(this.list, false);
    for (const x of this.list) x.dispose();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

// ---- 1 bike racks ---------------------------------------------------------------------------------------

const GALV = '#a3a9ab';
const BIKE_COLORS = ['#b3262a', '#1f5f7a', '#1b1c1e', '#e8e4da', '#d9a521', '#2b3f6b', '#5c7a3a', '#8a8f94'];

/** A bicycle in the YZ plane at x, front toward +Z (s = -1: toward -Z). */
function bike(K, x, s, color, lean = 0) {
  const R = 0.335;
  const P = (z, y) => V(x + y * lean, y, z * s);
  const rubber = '#18191a';
  for (const wz of [-0.52, 0.53]) {
    K.add(new THREE.TorusGeometry(R, 0.02, 4, 16).rotateY(Math.PI / 2).translate(x + R * lean, R, wz * s), rubber, 'rubber', { grime: 0 });
    K.add(new THREE.TorusGeometry(R - 0.03, 0.006, 3, 14).rotateY(Math.PI / 2).translate(x + R * lean, R, wz * s), '#b9bcbe', 'metal', { grime: 0 });
    K.add(cyl(0.018, 0.018, 0.09, 5).rotateZ(Math.PI / 2).translate(x + R * lean, R, wz * s), '#9a9da0', 'metal', { grime: 0 });
    for (let k = 0; k < 3; k++) K.add(box(0.003, 2 * (R - 0.03), 0.003).rotateX((k * Math.PI) / 3).translate(x + R * lean, R, wz * s), '#aeb1b3', 'metal', { grime: 0 });
  }
  const r = 0.016, F = (a, b, rr = r) => K.add(rod(P(...a), P(...b), rr, 5), color, 'enamel', { grime: 0.1 });
  const rear = [-0.52, R], front = [0.53, R], bb = [-0.08, 0.29], seat = [-0.2, 0.8], headT = [0.37, 0.84], headB = [0.41, 0.7];
  F(seat, headT);
  F(bb, headB, 0.019);
  F(bb, seat);
  F(bb, rear, 0.012);
  F([-0.19, 0.77], rear, 0.011);
  F(headB, headT, 0.022);
  K.add(rod(P(...headB), P(...front), 0.012, 5), '#2a2b2d', 'metal', { grime: 0 });
  // Seat post and saddle, stem and handlebar, crank and chainring.
  K.add(rod(P(...seat), P(-0.235, 0.93), 0.012, 5), '#9da0a3', 'metal', { grime: 0 });
  K.add(box(0.13, 0.04, 0.24).translate(x + 0.93 * lean, 0.95, -0.24 * s), '#1c1c1d', 'plastic', { grime: 0 });
  K.add(rod(P(...headT), P(0.34, 0.97), 0.012, 5), '#2a2b2d', 'metal', { grime: 0 });
  K.add(rod(V(x - 0.27 + 0.97 * lean, 0.97, 0.34 * s), V(x + 0.27 + 0.97 * lean, 0.97, 0.34 * s), 0.011, 5), '#2a2b2d', 'metal', { grime: 0 });
  for (const sx of [-1, 1]) K.add(cyl(0.017, 0.017, 0.1, 4).rotateZ(Math.PI / 2).translate(x + sx * 0.24 + 0.97 * lean, 0.97, 0.34 * s), '#151515', 'rubber', { grime: 0 });
  K.add(cyl(0.09, 0.09, 0.012, 9).rotateZ(Math.PI / 2).translate(x + 0.05 + 0.29 * lean, 0.29, -0.08 * s), '#7d8083', 'metal', { grime: 0 });
  K.add(box(0.012, 0.012, 0.32).rotateX(0.7).translate(x + 0.07 + 0.29 * lean, 0.29, -0.08 * s), '#3a3b3d', 'metal', { grime: 0 });
}

function bikerack(v) {
  const K = new Kit(101 + v);
  const pts = [V(0, -0.02, -0.36), V(0, 0.5, -0.36)];
  for (let k = 1; k < 8; k++) {
    const a = Math.PI - (k / 8) * Math.PI;
    pts.push(V(0, 0.5 + 0.36 * Math.sin(a), 0.36 * Math.cos(a)));
  }
  pts.push(V(0, 0.5, 0.36), V(0, -0.02, 0.36));
  for (const x of [-0.9, 0, 0.9]) {
    K.add(tube(pts, 16, 0.024, 6).translate(x, 0, 0), GALV, 'galv', { grime: 0.35, grimeH: 0.5 });
    for (const z of [-0.36, 0.36]) K.add(cyl(0.06, 0.06, 0.012, 8, x, 0.006, z), '#8d9294', 'galv', { grime: 0.5 });
  }
  const r = mulberry32(7 + v * 13);
  const spots = [[-0.9, -1], [0, 1], [0.9, -1], [-0.9, 1]];
  for (let k = 0; k < v; k++) {
    const [rx, side] = spots[(k + v) % spots.length];
    bike(K, rx + side * 0.17, r() < 0.5 ? 1 : -1, BIKE_COLORS[Math.floor(r() * BIKE_COLORS.length)], side * 0.04);
  }
  return K.geometry();
}

// ---- 2 planters -----------------------------------------------------------------------------------------

const LEAF = ['#3f6b2c', '#4d7a33', '#355e26', '#5b8a3c'];
const leafTint = (seed, dark = 0.55) => {
  const n = noise3(seed);
  return (x, y, z) => (0.75 + 0.5 * n(x * 5, y * 5, z * 5)) * Math.min(1, dark + y * 0.6);
};

function planter(v) {
  const K = new Kit(200 + v);
  const r = mulberry32(31 + v);
  if (v === 0) {
    // Square concrete planter, a chamfered rim, soil and a shrub mound.
    K.add(box(1.2, 0.55, 1.2, 0, 0.275, 0), '#b9b4ab', { cell: 'concrete', mode: 'box', size: 1.25 }, { grime: 0.35, grimeH: 0.4 });
    K.add(box(1.26, 0.06, 1.26, 0, 0.58, 0), '#c4bfb6', { cell: 'concrete', mode: 'box', size: 1.3 }, { grime: 0 });
    K.add(box(1.02, 0.02, 1.02, 0, 0.6, 0), '#3b2c20', 'soil', { grime: 0 });
    K.add(blob(2, 0.48, 0.42, 0.46, 0.18, 5).translate(0, 0.78, 0), LEAF[0], 'foliage', { grime: 0, tint: leafTint(5) });
    K.add(blob(1, 0.3, 0.26, 0.3, 0.2, 6).translate(0.28, 0.72, -0.22), LEAF[1], 'foliage', { grime: 0, tint: leafTint(6) });
    K.add(blob(1, 0.28, 0.24, 0.28, 0.2, 7).translate(-0.3, 0.7, 0.25), LEAF[3], 'foliage', { grime: 0, tint: leafTint(7) });
  } else if (v === 1) {
    // Round fibreglass pot with ornamental grass.
    K.add(lathe([[0.4, 0], [0.42, 0.04], [0.5, 0.62], [0.52, 0.66], [0.5, 0.68], [0.46, 0.66]], 20), '#2e3133', 'satin', { grime: 0.25, grimeH: 0.35 });
    K.add(cyl(0.47, 0.47, 0.01, 20, 0, 0.63, 0), '#35281d', 'soil', { grime: 0 });
    for (let k = 0; k < 44; k++) {
      const a = r() * Math.PI * 2, rr = r() * 0.3, h = 0.55 + r() * 0.45, lean = 0.15 + r() * 0.35;
      const x0 = Math.cos(a) * rr, z0 = Math.sin(a) * rr, dx = Math.cos(a), dz = Math.sin(a);
      const w = 0.018;
      const pos = [], nor = [];
      const P = (t) => [x0 + dx * lean * t * t * h, 0.63 + h * t - lean * 0.3 * t * t * t * h, z0 + dz * lean * t * t * h];
      for (let s = 0; s < 3; s++) {
        const t0 = s / 3, t1 = (s + 1) / 3;
        const a0 = P(t0), a1 = P(t1), wa = w * (1 - t0), wb = w * (1 - t1);
        const px = -dz, pz = dx;
        const q = [[a0[0] - px * wa, a0[1], a0[2] - pz * wa], [a0[0] + px * wa, a0[1], a0[2] + pz * wa], [a1[0] + px * wb, a1[1], a1[2] + pz * wb], [a1[0] - px * wb, a1[1], a1[2] - pz * wb]];
        for (const f of [[0, 1, 2, 0, 2, 3], [0, 2, 1, 0, 3, 2]]) for (const i of f) pos.push(...q[i]);
        for (let i = 0; i < 6; i++) nor.push(dx * 0.5, 0.6, dz * 0.5);
        for (let i = 0; i < 6; i++) nor.push(-dx * 0.5, 0.6, -dz * 0.5);
      }
      const bg = new THREE.BufferGeometry();
      bg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      bg.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      const straw = r() < 0.35;
      K.add(bg, straw ? '#b8a46a' : '#6f8a4a', 'foliage', { grime: 0, tint: (x, y) => 0.55 + 0.6 * Math.min(1, (y - 0.63) / 0.8) });
    }
  } else if (v === 2) {
    // Long trough (weathering steel) with a boxwood hedge.
    K.add(box(2.4, 0.55, 0.7, 0, 0.275, 0), '#6e4128', 'rust', { grime: 0.2, grimeH: 0.3, vary: 0.15, seed: 21 });
    K.add(box(2.44, 0.03, 0.74, 0, 0.565, 0), '#5f3823', 'rust', { grime: 0 });
    K.add(box(2.3, 0.02, 0.6, 0, 0.56, 0), '#33261b', 'soil', { grime: 0 });
    K.add(hedge(1.12, 0.26, 0.3, 0.14, 30).translate(0, 0.8, 0), LEAF[2], 'foliage', { grime: 0, tint: leafTint(30, 0.45) });
  } else {
    // Wooden box with flowers.
    K.add(box(1.0, 0.5, 0.6, 0, 0.25, 0), '#7a5638', { cell: 'wood', mode: 'box', size: 1.05 }, { grime: 0.3, grimeH: 0.3 });
    for (const [x, z] of [[-0.48, -0.28], [0.48, -0.28], [-0.48, 0.28], [0.48, 0.28]]) K.add(box(0.06, 0.54, 0.06, x, 0.27, z), '#5e4029', 'wood', { grime: 0.3 });
    K.add(box(0.92, 0.02, 0.52, 0, 0.5, 0), '#34271c', 'soil', { grime: 0 });
    K.add(blob(2, 0.46, 0.2, 0.26, 0.2, 41).translate(0, 0.58, 0), LEAF[1], 'foliage', { grime: 0, tint: leafTint(41) });
    const FL = ['#d63a5a', '#f2c94c', '#f29bb5', '#ffffff', '#b7356e', '#f08a3e'];
    for (let k = 0; k < 18; k++) {
      K.add(blob(0, 0.045, 0.035, 0.045, 0.2, 50 + k).translate((r() - 0.5) * 0.8, 0.68 + r() * 0.08, (r() - 0.5) * 0.4), FL[k % FL.length], 'fabric', { grime: 0 });
    }
  }
  return K.geometry();
}

// ---- 3 café sets ----------------------------------------------------------------------------------------

/** A bistro chair at (x, z) facing angle a (its front toward the table). */
function chair(K, x, z, a, frame, seatCol) {
  const T = (g) => g.rotateY(a).translate(x, 0, z);
  K.add(T(cyl(0.2, 0.19, 0.035, 14, 0, 0.455, 0)), seatCol, 'fabric', { grime: 0, vary: 0.12, seed: 7 });
  K.add(T(new THREE.TorusGeometry(0.195, 0.012, 4, 16).rotateX(Math.PI / 2).translate(0, 0.44, 0)), frame, 'satin', { grime: 0 });
  for (const [lx, lz] of [[-0.15, 0.13], [0.15, 0.13], [-0.14, -0.14], [0.14, -0.14]]) {
    K.add(T(rod(V(lx, 0.44, lz), V(lx * 1.25, 0, lz * 1.25), 0.011, 4)), frame, 'satin', { grime: 0.3, grimeH: 0.3 });
  }
  // Back: two posts up from the rear legs, a curved top rail and slats.
  for (const lx of [-0.14, 0.14]) K.add(T(rod(V(lx, 0.44, -0.15), V(lx * 1.1, 0.86, -0.2), 0.011, 4)), frame, 'satin', { grime: 0 });
  const arc = [];
  for (let k = 0; k <= 8; k++) {
    const t = (k / 8) * Math.PI;
    arc.push(V(-Math.cos(t) * 0.155, 0.86, -0.2 + Math.sin(t) * 0.035 - 0.02));
  }
  K.add(T(tube(arc, 10, 0.014, 4)), frame, 'satin', { grime: 0 });
  for (let k = 0; k < 3; k++) K.add(T(box(0.035, 0.3, 0.012, -0.07 + k * 0.07, 0.68, -0.185)), seatCol, 'fabric', { grime: 0 });
}

function cafe(v) {
  const K = new Kit(300 + v);
  const r = mulberry32(61 + v);
  const frames = ['#1d1f1e', '#203a2e', '#2b2b2f', '#3b2a1e'];
  const seats = ['#b08a5a', '#8c2f2a', '#d8cfb8', '#2f4f6b'];
  const frame = frames[v % 4], seat = seats[(v * 3 + 1) % 4];
  const metal = '#202224';
  if (v === 2) {
    K.add(box(0.62, 0.03, 0.62, 0, 0.745, 0), '#d9d5cc', { cell: 'concrete', mode: 'box', size: 0.65 }, { grime: 0 });
  } else {
    K.add(cyl(0.3, 0.3, 0.025, 18, 0, 0.745, 0), v === 3 ? '#e8e4dc' : '#2a2b2d', v === 3 ? 'enamel' : 'satin', { grime: 0 });
  }
  K.add(cyl(0.025, 0.03, 0.72, 8, 0, 0.37, 0), metal, 'satin', { grime: 0.3 });
  K.add(box(0.5, 0.025, 0.05, 0, 0.012, 0), metal, 'satin', { grime: 0.4 });
  K.add(box(0.05, 0.025, 0.5, 0, 0.012, 0), metal, 'satin', { grime: 0.4 });
  const n = v === 1 ? 3 : 2;
  for (let k = 0; k < n; k++) {
    const a = (n === 2 ? Math.PI / 2 + k * Math.PI : (k * Math.PI * 2) / 3 + 0.3) + (r() - 0.5) * 0.5;
    const d = 0.55 + r() * 0.1;
    // The chair's front (+Z of its frame) faces the table.
    chair(K, Math.sin(a) * d, Math.cos(a) * d, a + Math.PI, frame, seat);
  }
  if (v >= 2) {
    const fabric = v === 2 ? '#ece3cf' : ['#7b1e1e', '#22412f', '#e9e1cc'][Math.floor(r() * 3)];
    K.add(cyl(0.02, 0.02, v === 2 ? 2.1 : 2.35, 6, 0, v === 2 ? 1.05 : 1.175, 0), '#8d8f91', 'metal', { grime: 0 });
    if (v === 2) {
      // Closed: a slim furled cone with its tie.
      K.add(lathe([[0.02, 1.15], [0.11, 1.35], [0.13, 1.75], [0.09, 2.1], [0.03, 2.2], [0.01, 2.25]], 10), fabric, 'fabric', { grime: 0, vary: 0.1, seed: 3 });
      K.add(cyl(0.125, 0.125, 0.03, 10, 0, 1.6, 0), '#6b4a2f', 'fabric', { grime: 0 });
    } else {
      // Open: an octagonal canopy, its underside, ribs, a valance.
      const R = 1.1, y0 = 2.0, y1 = 2.42;
      K.add(lathe([[0, y1], [R * 0.5, y1 - 0.15], [R, y0]], 8).rotateY(Math.PI / 8), fabric, 'fabric', { grime: 0, vary: 0.08, seed: 4 });
      K.add(lathe([[R, y0 - 0.004], [R * 0.5, y1 - 0.154], [0, y1 - 0.004]], 8).rotateY(Math.PI / 8), fabric, 'fabric', { grime: 0, shade: -0.25 });
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const ox = Math.sin(a), oz = Math.cos(a);
        K.add(rod(V(ox * 0.05, 1.7, oz * 0.05), V(ox * R * 0.48, y1 - 0.17, oz * R * 0.48), 0.008, 3), '#d0d0d0', 'metal', { grime: 0 });
      }
      K.add(cyl(R * 0.98, R * 0.98, 0.16, 8, 0, y0 - 0.08, 0, true).rotateY(Math.PI / 8), fabric, 'fabric', { grime: 0, shade: -0.1 });
    }
  }
  return K.geometry();
}

// ---- 4 sandwich boards ----------------------------------------------------------------------------------

function aboard(v) {
  const K = new Kit(400 + v);
  const L = 1.02, spread = 0.2, tilt = Math.atan2(spread, L);
  const wood = ['#3b2a1e', '#1f1f20', '#5e4029', '#2a3b2e'][v % 4];
  for (const s of [-1, 1]) {
    // A board leaning toward the hinge at the top; its chalk face looks out (±X).
    const T = (g) => g.rotateZ(-s * tilt).translate(s * spread * 0.5, 0, 0);
    const F = (w, h, d, x, y, z) => K.add(T(box(w, h, d, x, y, z)), wood, 'wood', { grime: 0.35, grimeH: 0.25 });
    F(0.025, 0.05, 0.6, 0, L - 0.025, 0);
    F(0.025, 0.07, 0.6, 0, 0.24, 0);
    F(0.025, L, 0.05, 0, L / 2, -0.275);
    F(0.025, L, 0.05, 0, L / 2, 0.275);
    K.add(T(box(0.012, L - 0.32, 0.5, 0, 0.24 + 0.035 + (L - 0.32) / 2 - 0.01, 0)), '#202424', 'matte', { grime: 0 });
    const face = new THREE.PlaneGeometry(0.5, 0.7).rotateY(s * Math.PI / 2).translate(s * 0.0135, 0.27 + 0.35 + 0.02, 0);
    K.add(T(face), '#ffffff', { cell: `chalk${v % 4}`, mode: 'keep', flipU: false }, { grime: 0 });
  }
  // Hinges and the spreader chains.
  K.add(cyl(0.012, 0.012, 0.56, 6).rotateX(Math.PI / 2).translate(0, L + 0.005, 0), '#5d5f61', 'metal', { grime: 0 });
  for (const z of [-0.24, 0.24]) K.add(rod(V(-spread * 0.78, 0.45, z), V(spread * 0.78, 0.45, z), 0.004, 3), '#8a8c8e', 'metal', { grime: 0 });
  return K.geometry();
}

// ---- 5 trash bags ---------------------------------------------------------------------------------------

function bags(v) {
  const K = new Kit(500 + v);
  const r = mulberry32(71 + v * 5);
  const n = [4, 6, 3, 5][v];
  const placed = [];
  for (let k = 0; k < n; k++) {
    const big = k < 4;
    const sx = 0.24 + r() * 0.06, sy = 0.27 + r() * 0.08, sz = 0.22 + r() * 0.06;
    let x = 0, z = 0, y = 0;
    if (k === 0) (x = 0), (z = 0);
    else if (k < 4) {
      const a = k * 2.1 + r();
      x = Math.cos(a) * 0.42;
      z = Math.sin(a) * 0.32;
    } else {
      const base = placed[Math.floor(r() * placed.length)];
      x = base[0] + (r() - 0.5) * 0.2;
      z = base[1] + (r() - 0.5) * 0.2;
      y = base[2] * 0.55;
    }
    const kind = r();
    const color = kind < 0.6 ? '#141516' : kind < 0.82 ? '#e9e7e1' : '#5b8fb8';
    const look = kind < 0.6 ? 'glossy' : 'plastic';
    // A sagging bag: wide at the bottom, gathered toward the knot.
    const warp = (px, py, pz) => {
      const yy = py / sy; // -0.72 .. ~1
      const pinch = yy > 0.3 ? 1 - 0.55 * Math.min(1, (yy - 0.3) / 0.7) ** 1.5 : 1 + 0.12 * (0.3 - yy);
      return [px * pinch, py, pz * pinch];
    };
    const g = blob(big ? 2 : 1, sx, sy, sz, 0.13, 80 + k + v * 10, { freq: 2.6, fine: 0.6, flat: -0.72, warp });
    const tiltX = (r() - 0.5) * 0.5, tiltZ = (r() - 0.5) * 0.5;
    const top = sy;
    g.rotateX(tiltX).rotateZ(tiltZ).translate(x, y + 0.72 * sy, z);
    K.add(g, color, look, { grime: 0.15, grimeH: 0.2 });
    // The knot and its two ears.
    const kn = V(0, top * 1.0, 0).applyEuler(new THREE.Euler(tiltX, 0, tiltZ)).add(V(x, y + 0.72 * sy, z));
    K.add(blob(0, 0.05, 0.06, 0.05, 0.2, 90 + k).translate(kn.x, kn.y + 0.03, kn.z), color, look, { grime: 0 });
    for (const s of [-1, 1]) K.add(blob(0, 0.05, 0.02, 0.035, 0.3, 95 + k).rotateZ(s * 0.6).translate(kn.x + s * 0.05, kn.y + 0.07, kn.z), color, look, { grime: 0 });
    placed.push([x, z, sy * 1.7]);
  }
  return K.geometry();
}

// ---- 6 bollards -----------------------------------------------------------------------------------------

function bollard(v) {
  const K = new Kit(600 + v);
  if (v === 0) {
    K.add(lathe([[0.1, 0], [0.09, 0.02], [0.085, 0.04], [0.085, 0.86], [0.08, 0.9], [0.06, 0.94], [0.03, 0.96], [0, 0.965]], 16), '#1b1d1e', 'satin', { grime: 0.4, grimeH: 0.4 });
    K.add(cyl(0.087, 0.087, 0.06, 16, 0, 0.78, 0, true), '#e9eef0', 'reflect', { grime: 0 });
    K.add(cyl(0.087, 0.087, 0.03, 16, 0, 0.68, 0, true), '#e9eef0', 'reflect', { grime: 0 });
  } else if (v === 1) {
    K.add(lathe([[0.075, 0], [0.07, 0.01], [0.07, 0.88], [0.065, 0.9], [0.04, 0.905], [0, 0.905]], 16), '#c9cdd0', 'chrome', { grime: 0.15, grimeH: 0.3 });
    K.add(cyl(0.072, 0.072, 0.02, 16, 0, 0.82, 0, true), '#3a3d40', 'metal', { grime: 0 });
  } else if (v === 2) {
    K.add(lathe([[0.18, 0], [0.18, 0.66], [0.16, 0.7], [0.12, 0.72], [0, 0.72]], 16), '#bdb8af', { cell: 'concrete', mode: 'box', size: 0.75 }, { grime: 0.4, grimeH: 0.4 });
  } else {
    K.add(lathe([[0.15, 0], [0.15, 0.42], [0.155, 0.44], [0.12, 0.44]], 16), '#b5b0a7', { cell: 'concrete', mode: 'box', size: 0.6 }, { grime: 0.4, grimeH: 0.35 });
    K.add(new THREE.SphereGeometry(0.19, 16, 8).translate(0, 0.58, 0), '#c2bdb4', { cell: 'concrete', mode: 'box', size: 0.6 }, { grime: 0 });
  }
  return K.geometry();
}

// ---- 7 bus shelters -------------------------------------------------------------------------------------

function shelter(v) {
  const K = new Kit(700 + v);
  const frame = v === 0 ? '#2a2d30' : '#a7adb1';
  const look = v === 0 ? 'satin' : 'galv';
  const glass = '#62777f';
  const zb = -0.7, zf = 0.62, top = 2.42;
  const F = (g) => K.add(g, frame, look, { grime: 0.3, grimeH: 0.5 });
  // Posts: four at the back, two at the front corners.
  for (const x of [-1.95, -0.65, 0.65, 1.95]) F(box(0.08, top, 0.08, x, top / 2, zb));
  for (const x of [-1.95, 1.95]) F(box(0.07, top, 0.07, x, top / 2, zf));
  // Roof: a slim slab sloping to the back, its fascia band, gutter.
  F(box(4.2, 0.07, 1.62, 0, top + 0.04, (zb + zf) / 2).rotateX(0));
  K.add(box(4.22, 0.14, 0.03, 0, top + 0.02, zf + 0.12), v === 0 ? '#c62828' : '#1d3f7a', 'enamel', { grime: 0 });
  K.add(box(4.18, 0.03, 1.56, 0, top - 0.01, (zb + zf) / 2), '#d8d8d4', 'matte', { grime: 0 }); // ceiling panel
  K.add(box(1.0, 0.03, 0.18, 0, top - 0.03, (zb + zf) / 2), '#fff6e0', 'lamp', { grime: 0 }); // the light
  // Rails top and bottom of the glass.
  F(box(3.98, 0.05, 0.06, 0, 2.28, zb));
  F(box(3.98, 0.05, 0.06, 0, 0.2, zb));
  // Glass: back panes, one end, the advert lightbox at the other end.
  for (const [x0, x1] of [[-1.92, -0.68], [-0.62, 0.62], [0.68, 1.92]]) K.add(box(x1 - x0, 2.03, 0.014, (x0 + x1) / 2, 1.24, zb), glass, 'glass', { grime: 0 });
  K.add(box(0.014, 2.03, 0.9, -1.95, 1.24, zb + 0.5), glass, 'glass', { grime: 0 });
  F(box(0.05, 2.06, 0.05, -1.95, 1.23, zb + 0.97));
  // Lightbox: a frame and two poster faces (±X).
  const ad = `ad${v % 2}`;
  F(box(0.16, 1.98, 1.32, 1.95, 1.18, (zb + zf) / 2 - 0.05));
  for (const s of [-1, 1]) {
    const face = new THREE.PlaneGeometry(1.18, 1.75).rotateY(s * Math.PI / 2).translate(1.95 + s * 0.082, 1.2, (zb + zf) / 2 - 0.05);
    K.add(face, '#ffffff', { cell: ad, mode: 'keep', flipU: false }, { grime: 0 });
  }
  // Bench: a perforated steel seat on two brackets.
  K.add(box(2.2, 0.035, 0.36, -0.55, 0.47, zb + 0.25), '#5d6266', 'galv', { grime: 0.1 });
  for (const x of [-1.5, 0.4]) F(box(0.05, 0.45, 0.3, x, 0.235, zb + 0.22));
  // Route sign pole at the curb.
  K.add(cyl(0.035, 0.04, 2.95, 8, 2.3, 1.475, 0.9), '#8e9498', 'galv', { grime: 0.3 });
  K.add(box(0.03, 0.34, 0.5, 2.3, 2.7, 0.9), '#e8e8e4', 'paint', { grime: 0 });
  for (const s of [-1, 1]) {
    const plate = new THREE.PlaneGeometry(0.48, 0.32).rotateY(s * Math.PI / 2).translate(2.3 + s * 0.016, 2.7, 0.9);
    K.add(plate, '#ffffff', { cell: 'bus', mode: 'keep' }, { grime: 0 });
  }
  // Timetable case on the pole.
  K.add(box(0.06, 0.4, 0.26, 2.3, 1.55, 0.9), '#2b2e31', 'satin', { grime: 0 });
  K.add(box(0.065, 0.34, 0.2, 2.3, 1.55, 0.9), '#e9e6dc', 'glass', { grime: 0 });
  // A trash can by the shelter.
  K.add(cyl(0.22, 0.2, 0.85, 14, -2.35, 0.425, 0.2), frame, look, { grime: 0.4, grimeH: 0.4 });
  K.add(cyl(0.235, 0.235, 0.05, 14, -2.35, 0.86, 0.2), '#1d1f21', 'satin', { grime: 0 });
  return K.geometry();
}

// ---- 8 parking meters -----------------------------------------------------------------------------------

function meterHead(K, x, y, color) {
  K.add(box(0.2, 0.3, 0.15, x, y, 0), color, 'enamel', { grime: 0 });
  K.add(new THREE.CylinderGeometry(0.1, 0.1, 0.15, 12).rotateX(Math.PI / 2).translate(x, y + 0.15, 0), color, 'enamel', { grime: 0 });
  for (const s of [-1, 1]) {
    const face = new THREE.PlaneGeometry(0.17, 0.11).rotateY(s < 0 ? Math.PI : 0).translate(x, y + 0.02, s * 0.0765);
    K.add(face, '#ffffff', { cell: 'meter', mode: 'keep' }, { grime: 0 });
  }
  K.add(box(0.21, 0.04, 0.16, x, y - 0.16, 0), '#2a2c2e', 'satin', { grime: 0 });
}

function meter(v) {
  const K = new Kit(800 + v);
  if (v < 2) {
    K.add(cyl(0.035, 0.04, 1.12, 8, 0, 0.56, 0), '#4b5054', 'satin', { grime: 0.45, grimeH: 0.5 });
    K.add(cyl(0.07, 0.08, 0.04, 8, 0, 0.02, 0), '#3a3e41', 'satin', { grime: 0.5 });
    const color = v === 0 ? '#3e4a55' : '#585d60';
    if (v === 0) meterHead(K, 0, 1.3, color);
    else {
      K.add(box(0.36, 0.06, 0.08, 0, 1.13, 0), '#3a3e41', 'satin', { grime: 0 });
      meterHead(K, -0.12, 1.32, color);
      meterHead(K, 0.12, 1.32, color);
    }
  } else {
    // Pay station: a plinth, the cabinet with a sloped hood, screen and keypad on the sidewalk side (−Z).
    K.add(box(0.5, 0.08, 0.36, 0, 0.04, 0), '#9a968f', { cell: 'concrete', mode: 'box', size: 0.6 }, { grime: 0.4 });
    K.add(box(0.44, 1.32, 0.3, 0, 0.74, 0), '#2d4f7a', 'enamel', { grime: 0.35, grimeH: 0.5 });
    K.add(box(0.48, 0.05, 0.36, 0, 1.42, -0.02).rotateX(0), '#1c2a3a', 'enamel', { grime: 0 });
    K.add(box(0.46, 0.2, 0.06, 0, 1.3, -0.17), '#1c2a3a', 'enamel', { grime: 0 });
    const screen = new THREE.PlaneGeometry(0.26, 0.13).rotateY(Math.PI).translate(0, 1.26, -0.2015);
    K.add(screen, '#ffffff', { cell: 'kiosk', mode: 'keep' }, { grime: 0 });
    K.add(box(0.2, 0.16, 0.02, 0, 1.0, -0.16), '#1a1a1a', 'plastic', { grime: 0 });
    for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) K.add(box(0.04, 0.025, 0.008, -0.05 + i * 0.05, 0.94 + j * 0.035, -0.172), '#c9cdd0', 'metal', { grime: 0 });
    K.add(box(0.08, 0.02, 0.02, 0.13, 1.04, -0.16), '#111', 'plastic', { grime: 0 });
    // The "P" plate and a small solar panel on a stalk.
    K.add(cyl(0.015, 0.015, 0.45, 6, 0.12, 1.67, 0.05), '#7d8285', 'metal', { grime: 0 });
    K.add(box(0.34, 0.015, 0.26, 0.12, 1.9, 0.05).rotateX(0), '#1b2333', 'glass', { grime: 0 });
    K.add(box(0.36, 0.01, 0.28, 0.12, 1.895, 0.05), '#9a9fa3', 'metal', { grime: 0 });
    K.add(box(0.22, 0.22, 0.02, 0, 1.58, -0.12), '#ffffff', 'enamel', { grime: 0 });
    K.add(box(0.16, 0.16, 0.022, 0, 1.58, -0.12), '#1d4f9e', 'enamel', { grime: 0 });
  }
  return K.geometry();
}

// ---- 9 sidewalk sheds -----------------------------------------------------------------------------------

/** Variants: 0 green, 1 blue (middle bays: posts at x = −1.5 only), 2 green end (+ posts and bracing at
 * x = +1.5), 3 green start (bracing at x = −1.5), 4 blue end, 5 blue start. */
function shed(v) {
  const K = new Kit(900 + v);
  const blue = v === 1 || v === 4 || v === 5;
  const paint = blue ? '#2a4f86' : '#2c4a33';
  const end = v === 2 || v === 4, start = v === 3 || v === 5;
  const D = 3.8, H = 3.2;
  const F = (g, grime = 0.4) => K.add(g, paint, 'paint', { grime, grimeH: 0.8 });
  const posts = [-1.5, ...(end ? [1.5] : [])];
  for (const x of posts) {
    for (const z of [0, -D]) {
      F(box(0.12, H, 0.12, x, H / 2, z));
      F(box(0.26, 0.02, 0.26, x, 0.01, z), 0.6);
    }
  }
  // Headers along the curb and the building, joists across, the deck.
  F(box(3.0, 0.28, 0.12, 0, H + 0.02, 0), 0);
  F(box(3.0, 0.28, 0.12, 0, H + 0.02, -D), 0);
  for (const x of [-1.0, 0, 1.0]) F(box(0.08, 0.2, D, x, H + 0.06, -D / 2), 0);
  K.add(box(3.0, 0.04, D + 0.2, 0, H + 0.18, -D / 2), '#c9c0ad', { cell: 'plywood', mode: 'box', size: 4.2 }, { grime: 0 });
  // Knee braces at the curb-side post (and the building side).
  for (const x of posts) {
    for (const z of [0, -D]) {
      for (const s of x < 0 ? [1] : [-1]) F(rod(V(x, H - 0.75, z), V(x + s * 0.65, H - 0.1, z), 0.025, 4), 0);
    }
  }
  // End bracing: an X across the depth at the bay's end.
  const xe = end ? 1.5 : start ? -1.5 : null;
  if (xe !== null) {
    F(rod(V(xe, 0.4, 0), V(xe, H - 0.2, -D), 0.03, 4), 0);
    F(rod(V(xe, 0.4, -D), V(xe, H - 0.2, 0), 0.03, 4), 0);
    K.add(box(0.03, 1.0, D, xe, H + 0.7, -D / 2), paint, { cell: 'plywood', mode: 'box', size: 4.2 }, { grime: 0 });
  }
  // Parapet: painted plywood on the curb side with the stencil and bills; a top cap.
  const pg = new THREE.PlaneGeometry(3.0, 1.0).translate(0, H + 0.7, 0.07);
  K.add(pg, '#ffffff', { cell: blue ? 'nobillsB' : 'nobillsG', mode: 'keep' }, { grime: 0 });
  F(box(3.0, 1.0, 0.04, 0, H + 0.7, 0.04), 0);
  F(box(3.0, 0.06, 0.12, 0, H + 1.22, 0.02), 0);
  // Building-side parapet (plain) so it reads as a box from across the street.
  F(box(3.0, 0.6, 0.04, 0, H + 0.5, -D), 0);
  // The light under the deck: a caged fixture (lit at night).
  K.add(box(0.36, 0.06, 0.14, 0, H - 0.09, -D * 0.45), '#3a3c3e', 'metal', { grime: 0 });
  K.add(box(0.3, 0.03, 0.1, 0, H - 0.13, -D * 0.45), '#fff4de', 'lamp', { grime: 0 });
  // Electric conduit along the header.
  K.add(cyl(0.015, 0.015, 3.0, 5).rotateZ(Math.PI / 2).translate(0, H - 0.08, -0.1), '#8a8d8f', 'metal', { grime: 0 });
  return K.geometry();
}

// ---- 10 construction hoardings --------------------------------------------------------------------------

function hoarding(v) {
  const K = new Kit(1000 + v);
  const r = mulberry32(111 + v);
  const H = 2.4;
  if (v < 4) {
    const paint = ['#2a4f86', '#2c4a33', '#1d1e20', '#e9e6df'][v];
    // Plywood skin (both faces), its frame, the braces behind (−Z).
    K.add(box(3.0, H, 0.02, 0, H / 2 + 0.05, 0), paint, { cell: 'plywood', mode: 'box', size: 3.05 }, { grime: 0.4, grimeH: 0.5 });
    K.add(box(3.0, 0.09, 0.05, 0, H + 0.08, -0.03), paint, 'paint', { grime: 0 });
    for (const x of [-1.47, 1.47]) {
      K.add(box(0.09, H + 0.1, 0.09, x, (H + 0.1) / 2, -0.06), '#8a6d4c', 'wood', { grime: 0.4 });
      K.add(rod(V(x, H * 0.75, -0.1), V(x, 0.0, -1.15), 0.035, 4), '#8a6d4c', 'wood', { grime: 0.3 });
      K.add(box(0.3, 0.12, 0.3, x, 0.06, -1.15), '#9d9a93', { cell: 'concrete', mode: 'box', size: 0.35 }, { grime: 0.3 });
    }
    // On the street face: posters or the construction sign.
    if (v % 2 === 0) {
      const sign = new THREE.PlaneGeometry(1.0, 1.0).translate(0.6, 1.55, 0.0115);
      K.add(sign, '#ffffff', { cell: 'sign', mode: 'keep' }, { grime: 0 });
      const p = new THREE.PlaneGeometry(0.75, 1.03).translate(-0.8, 1.3, 0.0115);
      K.add(p, '#ffffff', { cell: `poster${Math.floor(r() * 4)}`, mode: 'keep' }, { grime: 0 });
    } else {
      for (let k = 0; k < 3; k++) {
        const p = new THREE.PlaneGeometry(0.75, 1.03).rotateZ((r() - 0.5) * 0.03).translate(-0.95 + k * 0.92, 1.35 + (r() - 0.5) * 0.08, 0.0115 + k * 0.0005);
        K.add(p, '#ffffff', { cell: `poster${(k + v) % 4}`, mode: 'keep' }, { grime: 0 });
      }
    }
  } else {
    // Temporary chain-link panel on two feet, a green privacy screen tied on.
    for (const x of [-1.5, 1.5]) {
      K.add(cyl(0.022, 0.022, 2.05, 6, x, 1.1, 0), '#a8adaf', 'galv', { grime: 0.2 });
      K.add(box(0.18, 0.12, 0.62, x, 0.06, 0), v === 4 ? '#2d2f31' : '#b04a1f', v === 4 ? 'rubber' : 'plastic', { grime: 0.3 });
    }
    K.add(cyl(0.02, 0.02, 3.0, 6).rotateZ(Math.PI / 2).translate(0, 2.1, 0), '#a8adaf', 'galv', { grime: 0 });
    K.add(cyl(0.02, 0.02, 3.0, 6).rotateZ(Math.PI / 2).translate(0, 0.15, 0), '#a8adaf', 'galv', { grime: 0 });
    const scr = box(2.96, 1.85, 0.008, 0, 1.12, 0.025);
    K.add(scr, v === 4 ? '#ffffff' : '#9fb3a2', { cell: 'screen', mode: 'box', size: 3.0 }, { grime: 0 });
    if (v === 5) {
      const sign = new THREE.PlaneGeometry(0.7, 0.7).translate(0.7, 1.3, 0.031);
      K.add(sign, '#ffffff', { cell: 'sign', mode: 'keep' }, { grime: 0 });
    }
  }
  return K.geometry();
}

// ---- 11 cabinets ----------------------------------------------------------------------------------------

function cabinet(v) {
  const K = new Kit(1100 + v);
  const [w, d, h, col] = v === 0 ? [1.1, 0.6, 1.5, '#8f9599'] : [0.62, 0.38, 1.0, '#6d786a'];
  K.add(box(w + 0.24, 0.1, d + 0.24, 0, 0.05, 0), '#a7a39b', { cell: 'concrete', mode: 'box', size: w + 0.3 }, { grime: 0.3, grimeH: 0.2 });
  K.add(box(w, h, d, 0, 0.1 + h / 2, 0), col, 'enamel', { grime: 0.45, grimeH: 0.5 });
  K.add(box(w + 0.06, 0.04, d + 0.06, 0, 0.12 + h, 0), col, 'enamel', { grime: 0, shade: -0.06 });
  // The street face (+Z) carries stickers, a seam, the tag; the other face a lock and louvres.
  const face = new THREE.PlaneGeometry(w - 0.04, h - 0.06).translate(0, 0.1 + h / 2, d / 2 + 0.002);
  K.add(face, v === 0 ? '#ffffff' : '#a7b2a4', { cell: 'sticker', mode: 'keep' }, { grime: 0.3, grimeH: 0.6 });
  for (let k = 0; k < 4; k++) K.add(box(w * 0.5, 0.012, 0.02, 0, 0.35 + k * 0.05, -d / 2 - 0.006), col, 'enamel', { grime: 0, shade: -0.25 });
  K.add(box(0.03, 0.1, 0.03, w * 0.38, 0.1 + h * 0.55, -d / 2 - 0.01), '#2a2b2c', 'metal', { grime: 0 });
  return K.geometry();
}

// ---- 12 mailbox -----------------------------------------------------------------------------------------

function mailbox() {
  const K = new Kit(1200);
  const col = '#1f4e9e';
  for (const [x, z] of [[-0.19, -0.2], [0.19, -0.2], [-0.19, 0.2], [0.19, 0.2]]) K.add(box(0.05, 0.32, 0.05, x, 0.16, z), '#183f80', 'enamel', { grime: 0.5, grimeH: 0.35 });
  K.add(box(0.46, 0.72, 0.5, 0, 0.66, 0), col, 'enamel', { grime: 0.2, grimeH: 0.6 });
  // The rounded top: a half cylinder along Z.
  K.add(new THREE.CylinderGeometry(0.23, 0.23, 0.5, 16, 1, false, -Math.PI / 2, Math.PI).rotateX(Math.PI / 2).translate(0, 1.02, 0), col, 'enamel', { grime: 0 });
  // The pull-down chute on the sidewalk side (−Z) and the labels on both faces.
  K.add(box(0.3, 0.12, 0.06, 0, 1.0, -0.27).rotateX(0), '#2a5bb0', 'enamel', { grime: 0 });
  K.add(box(0.12, 0.03, 0.03, 0, 1.06, -0.31), '#c9ccd0', 'metal', { grime: 0 });
  for (const s of [-1, 1]) {
    const lab = new THREE.PlaneGeometry(0.38, 0.19).rotateY(s < 0 ? Math.PI : 0).translate(0, 0.66, s * 0.2515);
    K.add(lab, '#ffffff', { cell: 'mail', mode: 'keep' }, { grime: 0 });
  }
  return K.geometry();
}

// ---- 13 cones, barrels, barricades ----------------------------------------------------------------------

const ORANGE = '#e8601c';

function cone(K, x, z, ry = 0, lying = false) {
  const T = (g) => (lying ? g.rotateZ(Math.PI / 2).translate(0.17, 0.17, 0) : g).rotateY(ry).translate(x, 0, z);
  K.add(T(box(0.36, 0.035, 0.36, 0, 0.0175, 0)), '#1b1b1c', 'rubber', { grime: 0.2, grimeH: 0.1 });
  K.add(T(lathe([[0.13, 0.035], [0.035, 0.7], [0.02, 0.71], [0, 0.71]], 12)), ORANGE, 'plastic', { grime: 0.3, grimeH: 0.3 });
  for (const [y0, y1] of [[0.42, 0.5], [0.56, 0.61]]) {
    const r0 = 0.13 - (0.095 * (y0 - 0.035)) / 0.665, r1 = 0.13 - (0.095 * (y1 - 0.035)) / 0.665;
    K.add(T(lathe([[r0 + 0.002, y0], [r1 + 0.002, y1]], 12)), '#f2f2ee', 'reflect', { grime: 0 });
  }
}

function cones(v) {
  const K = new Kit(1300 + v);
  const r = mulberry32(131 + v);
  if (v === 0) {
    const n = 3 + Math.floor(r() * 3);
    for (let k = 0; k < n; k++) cone(K, -0.9 + k * 0.6 + (r() - 0.5) * 0.15, (r() - 0.5) * 0.35, r() * 6, k === n - 1 && r() < 0.6);
  } else if (v === 1) {
    // Drum: ribbed, four bands, a black base ring.
    const prof = [];
    for (let k = 0; k <= 10; k++) {
      const y = 0.08 + k * 0.09;
      prof.push([0.28 - 0.02 * (k / 10) + (k % 2 ? 0.008 : 0), y]);
    }
    K.add(lathe([...prof, [0.12, 1.0], [0.1, 1.02], [0, 1.02]], 16), ORANGE, 'plastic', { grime: 0.3, grimeH: 0.4 });
    for (const y of [0.3, 0.55, 0.8]) K.add(lathe([[0.285, y], [0.28, y + 0.1]], 16), '#f4f4f0', 'reflect', { grime: 0 });
    K.add(lathe([[0.4, 0], [0.4, 0.08], [0.27, 0.1], [0.25, 0.1]], 16), '#1c1c1d', 'rubber', { grime: 0.4 });
  } else {
    // A-frame barricade: two striped boards on plastic legs.
    for (const s of [-1, 1]) {
      K.add(rod(V(s * 0.55, 0, -0.32), V(s * 0.55, 1.0, 0), 0.025, 5), '#f2efe8', 'plastic', { grime: 0.4, grimeH: 0.4 });
      K.add(rod(V(s * 0.55, 0, 0.32), V(s * 0.55, 1.0, 0), 0.025, 5), '#f2efe8', 'plastic', { grime: 0.4, grimeH: 0.4 });
    }
    for (const y of [0.92, 0.6]) {
      const b = box(1.22, 0.2, 0.025, 0, y, 0.045 * (1 - (y - 0.6) / 0.4) + 0.02);
      K.add(b, '#ffffff', { cell: 'stripes', mode: 'box', size: 1.25 }, { grime: 0 });
    }
    K.add(cyl(0.05, 0.05, 0.06, 10, 0.5, 1.03, 0), '#ffb000', 'lamp', { grime: 0 });
  }
  return K.geometry();
}

// ---- 14 utility poles -----------------------------------------------------------------------------------

const POLE_WIRES = [[0, 9.66, -1.05], [0, 9.66, -0.4], [0, 9.66, 0.4], [0, 9.66, 1.05], [0.18, 7.2, 0.0]];

/** Where overhead wires attach to a utility pole (local [x, y, z]): four on the crossarm, one lower cable. */
export function poleWirePoints(variant = 0) {
  void variant;
  return POLE_WIRES.map((p) => [...p]);
}

function pole(v) {
  const K = new Kit(1400 + v);
  K.add(lathe([[0.165, 0], [0.16, 2], [0.12, 10.5], [0.1, 10.52], [0, 10.55]], 10), '#5a4a3a', 'wood', { grime: 0.4, grimeH: 1.2, vary: 0.12, seed: 77 });
  K.add(box(0.11, 0.11, 2.5, 0, 9.5, 0), '#6a5844', 'wood', { grime: 0 });
  for (const s of [-1, 1]) K.add(rod(V(0, 8.9, 0), V(0, 9.45, s * 0.75), 0.018, 4), '#55585a', 'metal', { grime: 0 });
  for (const [, y, z] of POLE_WIRES.slice(0, 4)) {
    K.add(lathe([[0.012, y - 0.11], [0.045, y - 0.09], [0.03, y - 0.06], [0.045, y - 0.04], [0.025, y - 0.01], [0.015, y]], 8).translate(0, 0, z), '#7f9a86', 'glass', { grime: 0 });
  }
  // Lower telecom cable bracket, ground wire, step bolts.
  K.add(box(0.2, 0.06, 0.06, 0.1, 7.2, 0), '#55585a', 'metal', { grime: 0 });
  K.add(cyl(0.008, 0.008, 9.4, 3, 0.15, 4.7, 0.05, true), '#3d3f40', 'metal', { grime: 0 });
  for (let k = 0; k < 8; k++) K.add(box(0.2, 0.02, 0.02, 0, 2.6 + k * 0.42, (k % 2 ? 1 : -1) * 0.06).rotateY(k % 2 ? 0 : Math.PI / 2).translate(0, 0, 0), '#8a8d8f', 'metal', { grime: 0 });
  if (v === 1) {
    // Transformer can on the road side, its bushings and a lead to the arm.
    K.add(cyl(0.24, 0.24, 0.95, 14, 0, 7.95, 0.42), '#8c9497', 'galv', { grime: 0 });
    K.add(cyl(0.25, 0.25, 0.04, 14, 0, 8.44, 0.42), '#7b8386', 'galv', { grime: 0 });
    K.add(box(0.08, 0.5, 0.14, 0, 7.9, 0.2), '#6d7477', 'metal', { grime: 0 });
    for (const x of [-0.08, 0.08]) K.add(lathe([[0.025, 0], [0.03, 0.06], [0.02, 0.12], [0.01, 0.14]], 6).translate(x, 8.46, 0.42), '#6f7d75', 'glass', { grime: 0 });
    K.add(rod(V(0, 8.6, 0.42), V(0, 9.55, 0.4), 0.008, 3), '#2b2c2d', 'metal', { grime: 0 });
  }
  return K.geometry();
}

// ---- kinds ----------------------------------------------------------------------------------------------

export const CLUTTER = {
  bikerack: { variants: 4, label: 'Bike racks (0-3 bikes)' },
  planter: { variants: 4, label: 'Planters' },
  cafe: { variants: 4, label: 'Café tables and chairs' },
  aboard: { variants: 4, label: 'Sandwich boards' },
  bags: { variants: 4, label: 'Trash bags' },
  bollard: { variants: 4, label: 'Bollards' },
  shelter: { variants: 2, label: 'Bus shelters' },
  meter: { variants: 3, label: 'Parking meters and pay stations' },
  shed: { variants: 6, label: 'Sidewalk sheds (scaffolding)' },
  hoarding: { variants: 6, label: 'Construction fences' },
  cabinet: { variants: 2, label: 'Utility cabinets' },
  mailbox: { variants: 1, label: 'Mailboxes' },
  cones: { variants: 3, label: 'Cones, barrels, barricades' },
  pole: { variants: 2, label: 'Utility poles' },
};

const BUILD = { bikerack, planter, cafe, aboard, bags, bollard, shelter, meter, shed, hoarding, cabinet, mailbox, cones, pole };
const geos = new Map();

/** The geometry of a kind's variant (cached; never dispose it). Unknown kinds throw. */
export function clutterGeometry(kind, variant = 0) {
  const spec = CLUTTER[kind];
  if (!spec) throw new Error(`unknown clutter kind ${kind}`);
  const v = ((Math.floor(variant) % spec.variants) + spec.variants) % spec.variants;
  const key = `${kind}:${v}`;
  let g = geos.get(key);
  if (!g) geos.set(key, (g = BUILD[kind](v)));
  return g;
}

/** { w (X), d (Z), h } of a kind's variant, meters (its bounding box). */
export function clutterInfo(kind, variant = 0) {
  const b = clutterGeometry(kind, variant).boundingBox;
  return { w: b.max.x - b.min.x, d: b.max.z - b.min.z, h: b.max.y };
}
