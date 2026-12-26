// Shop fronts at street level, the browser side of storefront-plan.js:
//
//   signAtlas()        one canvas texture of masks in its color channels, 64 cells of 512 x 128:
//                      red = each shop's name as filled letters (lightboxes, channel letters, painted
//                      fascias, awning valances, lettering on the glass), green = the name in thin
//                      letters (neon tubes), blue = NEON_WORDS (neon in windows). Masks, not colors:
//                      a sign's colors come from its vertices, so one cell serves every kind of sign.
//   interiorAtlas()    what is behind the shop glass: per interior kind (storefront-plan.js
//                      INTERIORS) a back wall (3.2 m wide, 2.4 m high module: counters, shelves,
//                      coolers, bookcases, mirrors...) and a furniture card with alpha (tables and
//                      chairs, mannequins, produce stands, pendant lamps), plus glass decals (opening
//                      hours and card stickers, FOR LEASE). Near-white pixels are lights: they glow.
//   signMaterial()     the material of the sign quads (facade.js: the 'signs' batch with attributes
//                      scol (letter color), sbg (background), sinfo (mode, mask channel, glow,
//                      flicker)): lightbox faces, lit or unlit letters, halo glow on a backer, neon
//                      tubes, plain lit panels. Glows once street lights come on (setStorefrontNight).
//   shopInteriorTSL(), SHOP_GLSL   the shop interior of the glass material (facade.js), WebGPU and
//                      WebGL: a ray through a room as wide as the shop (floor, ceiling with lights,
//                      side walls, the back wall card) with two furniture planes in it, vinyl or gilt
//                      lettering, door decals, a neon sign hanging behind the glass, and a roller
//                      shutter that comes down at night on shops that close.
//   packShop()         how a shop pane's attributes carry all that (GlassBatch: flags, seed, room).
//
// Texture samples in the shaders stay in uniform control flow (select, no branches): WGSL's
// derivative uniformity rule (naga, Firefox) would reject them otherwise.

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { crisp } from './realism.js';
import { mulberry32 } from './noise.js';
import { SHOPS, NEON_WORDS, NEON_COLORS, INTERIORS } from './storefront-plan.js';

const WEBGPU = GPU.on ? await import('three/webgpu') : null;

// ---- shared ----------------------------------------------------------------------------------------

const uNight = { value: 0 }; // GLSL materials
let nodeNight = null; // TSL uniform, made on first use
const nightNode = () => (nodeNight ??= WEBGPU.TSL.uniform(0));
const glslTime = { value: 0 };
const t0 = typeof performance !== 'undefined' ? performance.now() : 0;

/** Street lights coming on (0 day .. 1 night): signs, neon and shop interiors (street-kit.js calls it every frame). */
export function setStorefrontNight(k) {
  uNight.value = k;
  if (nodeNight) nodeNight.value = k;
  glslTime.value = typeof performance !== 'undefined' ? (performance.now() - t0) / 1000 : 0;
}

function canvas(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function texture(c, srgb = true) {
  if (!c) return null;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  crisp(t);
  return t;
}

// ---- the sign atlas --------------------------------------------------------------------------------

export const SA = { W: 2048, H: 2048, CW: 512, CH: 128, COLS: 4 };

const FONTS = {
  serif: 'bold %px Georgia, "Times New Roman", serif',
  serifI: 'italic bold %px Georgia, "Times New Roman", serif',
  didone: '%px "Bodoni MT", Didot, "Times New Roman", serif',
  sans: '600 %px "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  light: '300 %px "Segoe UI Light", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  black: '900 %px "Arial Black", "Segoe UI Black", Arial, sans-serif',
  cond: 'bold %px Bahnschrift, "Arial Narrow", "Roboto Condensed", sans-serif',
  script: 'bold %px "Segoe Script", "Brush Script MT", "Lucida Handwriting", cursive',
  slab: 'bold %px Rockwell, "Roboto Slab", Georgia, serif',
};
// Thin letters for neon tubes.
const NEON_FONTS = {
  script: '%px "Segoe Script", "Brush Script MT", "Lucida Handwriting", cursive',
  serif: '%px Georgia, "Times New Roman", serif',
  sans: '300 %px "Segoe UI Light", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
};
const neonFontOf = (key) => (key === 'script' || key === 'serifI' ? NEON_FONTS.script : key === 'serif' || key === 'didone' || key === 'slab' ? NEON_FONTS.serif : NEON_FONTS.sans);

/** Fits text into maxW at up to size px (shrinks); returns the drawn width. */
function fitText(g, text, x, y, maxW, size, font, spacing = 0, stroke = false) {
  let s = size;
  g.font = font.replace('%', s);
  if ('letterSpacing' in g) g.letterSpacing = `${spacing * s}px`;
  let w = g.measureText(text).width;
  if (w > maxW) {
    s = Math.max(8, Math.floor((s * maxW) / w));
    g.font = font.replace('%', s);
    if ('letterSpacing' in g) g.letterSpacing = `${spacing * s}px`;
    w = g.measureText(text).width;
  }
  // letterSpacing adds a gap after the last letter too: center the inked part.
  const off = 'letterSpacing' in g ? (spacing * s) / 2 : 0;
  if (stroke) g.strokeText(text, x + off, y);
  else g.fillText(text, x + off, y);
  if ('letterSpacing' in g) g.letterSpacing = '0px';
  return w - off * 2;
}

function mark(g, kind, x, y, s) {
  g.save();
  if (kind === 'cross') {
    g.fillRect(x - s * 0.18, y - s * 0.5, s * 0.36, s);
    g.fillRect(x - s * 0.5, y - s * 0.18, s, s * 0.36);
  } else if (kind === 'circle') {
    g.lineWidth = s * 0.12;
    g.beginPath();
    g.arc(x, y, s * 0.45, 0, Math.PI * 2);
    g.stroke();
    g.beginPath();
    g.arc(x, y, s * 0.18, 0, Math.PI * 2);
    g.fill();
  } else if (kind === 'tri') {
    g.beginPath();
    g.moveTo(x - s * 0.5, y + s * 0.42);
    g.lineTo(x, y - s * 0.46);
    g.lineTo(x + s * 0.5, y + s * 0.42);
    g.closePath();
    g.fill();
  } else if (kind === 'stripes') {
    for (let i = 0; i < 4; i++) g.fillRect(x - s * 0.45 + i * s * 0.26, y - s * 0.5, s * 0.14, s);
  } else if (kind === 'cup') {
    g.fillRect(x - s * 0.36, y - s * 0.2, s * 0.56, s * 0.55);
    g.lineWidth = s * 0.1;
    g.beginPath();
    g.arc(x + s * 0.24, y + 0.05 * s, s * 0.17, -Math.PI / 2, Math.PI / 2);
    g.stroke();
    for (const dx of [-0.2, 0, 0.2]) g.fillRect(x - s * 0.1 + dx * s * 0.8, y - s * 0.5, s * 0.06, s * 0.2);
  }
  g.restore();
}

let signAtlasCache;
/**
 * { texture, cellUV(i, px0, px1) -> [u0, v0, u1, v1] of the pixel columns px0..px1 of cell i (full cell
 * height), ext: { r: [[x0, x1]], g: [...], b: [...] } the inked columns of each cell's mask (px in the cell) }.
 */
export function signAtlas() {
  if (signAtlasCache) return signAtlasCache;
  const { W, H, CW, CH, COLS } = SA;
  const c = canvas(W, H);
  const g = c?.getContext('2d');
  const ext = { r: [], g: [], b: [] };
  const at = (i) => [(i % COLS) * CW, Math.floor(i / COLS) * CH];
  if (g) {
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = 'lighter';
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    SHOPS.forEach((s, i) => {
      const [x, y] = at(i);
      // Red: filled letters (caps about 62% of the cell), the sub line under them, the emblem left.
      g.fillStyle = g.strokeStyle = '#ff0000';
      const main = s.sub ? 70 : 92;
      const cx = x + CW / 2;
      const markW = s.mark ? 86 : 0;
      const textMax = CW - 36 - markW;
      g.font = FONTS[s.font].replace('%', main);
      const w = fitText(g, s.t, cx + markW / 2, y + (s.sub ? 74 : 96), textMax, main, FONTS[s.font], s.spaced ? 0.18 : 0);
      let wSub = 0;
      if (s.sub) wSub = fitText(g, s.sub, cx + markW / 2, y + 112, textMax * 0.85, 22, 'bold %px "Segoe UI", Arial, sans-serif', 0.12);
      const inkW = Math.max(w, wSub);
      if (s.mark) mark(g, s.mark, cx + markW / 2 - inkW / 2 - 50, y + 62, 60);
      ext.r[i] = [Math.max(4, CW / 2 + markW / 2 - inkW / 2 - (s.mark ? 86 : 0)), Math.min(CW - 4, CW / 2 + markW / 2 + inkW / 2)];
      // Green: thin letters for neon tubes (names that may be in neon only).
      if (s.neon) {
        g.fillStyle = '#00ff00';
        const nf = neonFontOf(s.font);
        const wn = fitText(g, s.font === 'script' ? s.t : s.t.toUpperCase(), cx, y + 90, CW - 60, 84, nf, s.font === 'script' ? 0 : 0.08);
        ext.g[i] = [CW / 2 - wn / 2, CW / 2 + wn / 2];
      } else ext.g[i] = [CW / 2, CW / 2];
    });
    // Blue: neon words (OPEN in a tube border, others in thin letters, a script now and then).
    NEON_WORDS.forEach((word, i) => {
      const [x, y] = at(i);
      g.fillStyle = g.strokeStyle = '#0000ff';
      const script = ['COFFEE', 'COCKTAILS', 'VINYL', 'SUSHI', 'NOODLES'].includes(word);
      const font = script ? NEON_FONTS.script : NEON_FONTS.sans;
      const label = script ? word[0] + word.slice(1).toLowerCase() : word;
      const w = fitText(g, label, x + CW / 2, y + 86, CW - 90, script ? 80 : 70, font, script ? 0 : 0.1);
      if (word.startsWith('OPEN')) {
        g.lineWidth = 5;
        g.beginPath();
        g.roundRect(x + CW / 2 - w / 2 - 26, y + 18, w + 52, 92, 26);
        g.stroke();
        ext.b[i] = [CW / 2 - w / 2 - 30, CW / 2 + w / 2 + 30];
      } else ext.b[i] = [CW / 2 - w / 2, CW / 2 + w / 2];
    });
  }
  const tex = texture(c, false);
  signAtlasCache = {
    texture: tex,
    ext,
    /** uv rect of pixel columns px0..px1 of cell i (inset half a pixel). */
    cellUV(i, px0 = 0, px1 = CW) {
      const [x, y] = at(i);
      return [(x + px0 + 0.5) / W, 1 - (y + CH - 1) / H, (x + px1 - 0.5) / W, 1 - (y + 1) / H];
    },
    /** Inked width / cell height of a mask (the aspect of a quad that shows just the lettering). */
    aspect(ch, i, pad = 0) {
      const e = ext[ch][i] ?? [0, CW];
      return (e[1] - e[0] + 2 * pad) / CH;
    },
  };
  return signAtlasCache;
}

// ---- the interior atlas ----------------------------------------------------------------------------

export const IA = { W: 2048, H: 2432, CW: 512, CH: 384, COLS: 4, M: 160, DECAL_Y: 2304, DECAL_H: 128 };

const PRODUCT = ['#c0392b', '#e67e22', '#d4ac0d', '#27ae60', '#2471a3', '#8e44ad', '#c8ccce', '#d35400', '#16a085', '#b03a2e', '#e84393', '#2d3436', '#f0b27a', '#5dade2', '#1e8449', '#a04000'];
const GARMENT = ['#2f3e46', '#84a59d', '#e3b5ac', '#c9ada7', '#22223b', '#9a8c98', '#b5838d', '#6d6875', '#3d405b', '#e07a5f', '#d8cbb5', '#1b1b1b', '#7f5539'];
const SPINE = ['#7b2d26', '#2d4a6b', '#c9a227', '#3b5d3a', '#cfc6b4', '#5a3a5a', '#8c5a2b', '#1d1d1f', '#a33b2b', '#2e6f73', '#b8a46a'];

function drawInteriors(g) {
  const { CW, CH, COLS, M } = IA;
  const cellXY = (c) => [(c % COLS) * CW, Math.floor(c / COLS) * CH];
  const card = (c, draw, clear) => {
    const [ox, oy] = cellXY(c);
    g.save();
    g.beginPath();
    g.rect(ox, oy, CW, CH);
    g.clip();
    if (clear) g.clearRect(ox, oy, CW, CH);
    const rng = mulberry32(1000 + c * 77);
    // Meters: x from the left, y up from the floor.
    const X = (m) => ox + m * M, Y = (m) => oy + CH - m * M;
    const box = (x0, y0, x1, y1, color) => {
      g.fillStyle = color;
      g.fillRect(X(x0), Y(y1), (x1 - x0) * M, (y1 - y0) * M);
    };
    const oval = (x, y, rx, ry, color) => {
      g.fillStyle = color;
      g.beginPath();
      g.ellipse(X(x), Y(y), rx * M, ry * M, 0, 0, Math.PI * 2);
      g.fill();
    };
    const line = (x0, y0, x1, y1, w, color) => {
      g.strokeStyle = color;
      g.lineWidth = w * M;
      g.beginPath();
      g.moveTo(X(x0), Y(y0));
      g.lineTo(X(x1), Y(y1));
      g.stroke();
    };
    const pick = (list) => list[Math.floor(rng() * list.length)];
    const shade = (y0, y1, a = 0.25) => {
      // A soft darkening toward the floor (ambient occlusion of the room).
      const gr = g.createLinearGradient(0, Y(y1), 0, Y(y0));
      gr.addColorStop(0, 'rgba(0,0,0,0)');
      gr.addColorStop(1, `rgba(0,0,0,${a})`);
      g.fillStyle = gr;
      g.fillRect(ox, Y(y1), CW, (y1 - y0) * M);
    };
    /** Goods standing on a shelf from x0 to x1 at height y, up to h tall. */
    const stock = (x0, x1, y, h, palette, wMin = 0.05, wMax = 0.13) => {
      let x = x0 + 0.015;
      while (x < x1 - wMin) {
        const w = Math.min(wMin + rng() * (wMax - wMin), x1 - x);
        const hh = h * (0.55 + rng() * 0.45);
        const col = pick(palette);
        box(x, y, x + w - 0.008, y + hh, col);
        box(x, y + hh - 0.02, x + w - 0.008, y + hh, 'rgba(255,255,255,0.18)');
        if (rng() < 0.5) box(x + 0.01, y + hh * 0.35, x + w - 0.018, y + hh * 0.55, 'rgba(255,255,255,0.22)');
        x += w;
      }
    };
    const person = (x, seated, top, coat) => {
      const y0 = seated ? 0.45 : 0;
      if (!seated) {
        box(x - 0.13, 0, x - 0.02, 0.85, '#1c1d22');
        box(x + 0.02, 0, x + 0.13, 0.85, '#1c1d22');
      }
      g.fillStyle = coat;
      g.beginPath();
      g.moveTo(X(x - 0.2), Y(y0 + (seated ? 0.05 : 0.8)));
      g.lineTo(X(x - 0.17), Y(top - 0.28));
      g.quadraticCurveTo(X(x), Y(top - 0.18), X(x + 0.17), Y(top - 0.28));
      g.lineTo(X(x + 0.2), Y(y0 + (seated ? 0.05 : 0.8)));
      g.closePath();
      g.fill();
      oval(x, top - 0.1, 0.09, 0.115, '#2a201b');
    };
    draw({ box, oval, line, stock, shade, person, pick, rng, X, Y });
    g.restore();
  };
  const wallTop = (box, color) => box(0, 2.25, 3.2, 2.4, color); // the top row repeats up to the ceiling

  // 0 cafe
  card(0, ({ box, line, stock, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#5a3f2e');
    for (let x = 0; x < 3.2; x += 0.1) box(x, 1.05, x + 0.004, 1.55, 'rgba(0,0,0,0.25)'); // tiles behind the counter
    for (let y = 1.05; y < 1.55; y += 0.075) box(0, y, 3.2, y + 0.004, 'rgba(0,0,0,0.25)');
    for (const [a, b] of [[0.15, 0.95], [1.15, 2.05], [2.25, 3.05]]) {
      box(a, 1.72, b, 2.28, '#161616');
      for (let y = 2.18; y > 1.8; y -= 0.07) for (let x = a + 0.08; x < b - 0.15; x += 0.2 + rng() * 0.15) box(x, y, x + 0.1 + rng() * 0.12, y + 0.018, '#c9c3b5');
    }
    box(0, 1.5, 3.2, 1.53, '#2d1f15');
    stock(0.1, 1.0, 1.53, 0.14, ['#cbc4b8', '#b8b0a2', '#a0703c'], 0.05, 0.08);
    stock(2.2, 3.1, 1.53, 0.16, ['#7a4a22', '#a0703c', '#c8b48a', '#5b3a20'], 0.08, 0.12);
    box(0, 0, 3.2, 0.98, '#2b2019');
    for (let x = 0.05; x < 3.2; x += 0.14) box(x, 0.06, x + 0.012, 0.95, 'rgba(0,0,0,0.35)');
    box(0, 0.98, 3.2, 1.05, '#b9b2a6');
    box(0.35, 1.05, 1.05, 1.42, '#8f989c');
    box(0.35, 1.36, 1.05, 1.42, '#6e1c1c');
    for (const x of [0.5, 0.7, 0.9]) box(x - 0.03, 1.12, x + 0.03, 1.2, '#1d1d1d');
    box(1.5, 1.05, 2.45, 1.45, '#3a3330');
    box(1.5, 1.42, 2.45, 1.45, '#fffaf0');
    for (const y of [1.1, 1.26]) for (let x = 1.56; x < 2.38; x += 0.12) box(x, y, x + 0.09, y + 0.07, ['#c98a4b', '#e3c08d', '#8b4a2b', '#d9b48f', '#b0413e'][Math.floor(rng() * 5)]);
    line(1.5, 1.05, 1.5, 1.45, 0.012, '#c9c4bb');
    line(2.45, 1.05, 2.45, 1.45, 0.012, '#c9c4bb');
    box(2.7, 1.05, 3.0, 1.22, '#1b1b1b');
    shade(0, 0.5, 0.35);
    wallTop(box, '#4e3627');
  });
  card(1, ({ box, oval, line, person, rng, X, Y }) => {
    const table = (x, top) => {
      box(x - 0.025, 0.02, x + 0.025, 0.72, '#1c1c1c');
      oval(x, 0.02, 0.2, 0.025, '#1c1c1c');
      box(x - 0.32, 0.72, x + 0.32, 0.76, top);
    };
    const chair = (x, dir) => {
      box(x - 0.2, 0.44, x + 0.2, 0.48, '#2a1d15');
      line(x - 0.17, 0, x - 0.15, 0.44, 0.025, '#2a1d15');
      line(x + 0.17, 0, x + 0.15, 0.44, 0.025, '#2a1d15');
      line(x + 0.18 * dir, 0.48, x + 0.2 * dir, 0.9, 0.03, '#2a1d15');
    };
    table(0.75, '#cfc9bd');
    chair(0.32, -1);
    chair(1.18, 1);
    table(2.35, '#3b2b20');
    chair(1.92, -1);
    person(2.78, true, 1.32, '#3a4a5a');
    for (const x of [0.75, 1.6, 2.35]) {
      line(x, 2.4, x, 1.98, 0.008, '#111');
      g.fillStyle = rng() < 0.5 ? '#2b2b2b' : '#7a5a2a';
      g.beginPath();
      g.moveTo(X(x - 0.05), Y(1.98));
      g.lineTo(X(x + 0.05), Y(1.98));
      g.lineTo(X(x + 0.15), Y(1.86));
      g.lineTo(X(x - 0.15), Y(1.86));
      g.closePath();
      g.fill();
      oval(x, 1.855, 0.11, 0.022, '#fffaf0');
    }
  }, true);

  // 1 bar / restaurant
  card(2, ({ box, line, rng }) => {
    box(0, 0, 3.2, 2.4, '#1d1613');
    box(0.05, 1.08, 3.15, 2.25, '#2d3338');
    for (const y of [1.2, 1.55, 1.9]) {
      box(0.05, y - 0.02, 3.15, y, '#fffaf0');
      let x = 0.1;
      while (x < 3.05) {
        const w = 0.06 + rng() * 0.04, h = 0.2 + rng() * 0.12;
        const col = ['#a8621c', '#2f5d34', '#9aa5a0', '#3b1d10', '#2a4a7a', '#c9a227', '#7a2e2e'][Math.floor(rng() * 7)];
        box(x, y, x + w, y + h * 0.7, col);
        box(x + w * 0.3, y + h * 0.7, x + w * 0.7, y + h, col);
        box(x + w * 0.15, y + 0.02, x + w * 0.35, y + h * 0.6, 'rgba(255,255,255,0.18)');
        x += w + 0.015 + (rng() < 0.1 ? 0.15 : 0);
      }
    }
    box(0, 0, 3.2, 1.06, '#3b2516');
    for (let x = 0.1; x < 3.2; x += 0.53) box(x, 0.12, x + 0.45, 0.95, '#432a19');
    box(0, 1.06, 3.2, 1.11, '#120c0a');
    line(0, 0.2, 3.2, 0.2, 0.03, '#b08d4a');
    for (const x of [0.8, 0.9, 1.0, 2.2, 2.3]) box(x - 0.012, 1.11, x + 0.012, 1.36, '#a0a4a6');
    wallTop(box, '#18120f');
  });
  card(3, ({ box, oval, line, person }) => {
    const stool = (x) => {
      line(x - 0.12, 0, x - 0.06, 0.74, 0.025, '#8f9396');
      line(x + 0.12, 0, x + 0.06, 0.74, 0.025, '#8f9396');
      line(x - 0.1, 0.28, x + 0.1, 0.28, 0.02, '#8f9396');
      oval(x, 0.76, 0.17, 0.045, '#4a2c1a');
    };
    stool(0.5);
    stool(1.35);
    person(2.25, false, 1.72, '#25262b');
    stool(2.95);
    const table = (x) => {
      box(x - 0.03, 0, x + 0.03, 0.74, '#151515');
      box(x - 0.34, 0.74, x + 0.34, 0.78, '#e8e2d6');
      box(x - 0.34, 0.6, x + 0.34, 0.74, '#d8d2c6');
      oval(x, 0.82, 0.02, 0.04, '#fffaf0');
    };
    table(1.75);
    for (const x of [0.9, 2.6]) {
      line(x, 2.4, x, 2.05, 0.008, '#0d0d0d');
      oval(x, 1.98, 0.07, 0.08, '#fffaf0');
      box(x - 0.08, 2.02, x + 0.08, 2.08, '#3a2a1a');
    }
  }, true);

  // 2 grocery / market
  card(4, ({ box, stock, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#c4c0b8');
    box(0, 2.14, 3.2, 2.3, '#2f6b3a');
    // Drinks cooler: lit glass doors.
    box(0, 0.05, 1.25, 2.08, '#3a3f44');
    for (const [a, b] of [[0.04, 0.6], [0.65, 1.21]]) {
      box(a, 0.12, b, 2.02, '#f4fbff');
      for (const y of [0.18, 0.55, 0.92, 1.29, 1.66]) {
        box(a, y - 0.012, b, y, '#9aa0a4');
        let x = a + 0.01;
        while (x < b - 0.05) {
          const w = 0.05 + rng() * 0.03;
          const col = ['#c0392b', '#1e8449', '#2471a3', '#d4ac0d', '#2d3436', '#e67e22'][Math.floor(rng() * 6)];
          box(x, y, x + w - 0.01, y + 0.22 + rng() * 0.06, col);
          x += w;
        }
      }
      box((a + b) / 2 - 0.01, 0.12, (a + b) / 2 + 0.01, 2.02, '#3a3f44');
    }
    // Shelving.
    for (const x of [1.3, 2.25, 3.18]) box(x, 0, x + 0.03, 2.1, '#8d9397');
    for (const y of [0.08, 0.44, 0.8, 1.16, 1.52, 1.88]) {
      box(1.3, y - 0.03, 3.2, y, '#b4b8ba');
      box(1.3, y - 0.055, 3.2, y - 0.03, '#e3cc4a');
      stock(1.33, 3.17, y, 0.3, PRODUCT);
    }
    shade(0, 0.4, 0.3);
    box(0, 2.3, 3.2, 2.4, '#bdb9b1');
  });
  card(5, ({ box, oval, stock, rng }) => {
    // Produce stand: tilted crates with fruit, and a shelf end cap.
    box(0.15, 0, 1.55, 0.42, '#5b3a20');
    for (const [a, b, y] of [[0.18, 0.62, 0.42], [0.64, 1.08, 0.42], [1.1, 1.52, 0.42], [0.3, 0.85, 0.72], [0.9, 1.4, 0.72]]) {
      box(a, y - 0.3, b, y, '#7a5230');
      box(a + 0.02, y - 0.26, b - 0.02, y - 0.2, '#5e3c22');
      const col = ['#3d8b37', '#c0392b', '#e67e22', '#d4ac0d', '#7b241c', '#9acd32'][Math.floor(rng() * 6)];
      for (let x = a + 0.05; x < b - 0.03; x += 0.075) oval(x, y + 0.02 + rng() * 0.02, 0.04, 0.035, col);
    }
    box(1.95, 0, 3.05, 1.5, '#c8ccce');
    for (const y of [0.05, 0.4, 0.75, 1.1]) {
      box(2.0, y - 0.025, 3.0, y, '#9aa0a4');
      stock(2.0, 3.0, y, 0.28, PRODUCT);
    }
    box(1.95, 1.5, 3.05, 1.64, '#c62828');
  }, true);

  // 3 pharmacy / convenience
  card(6, ({ box, stock, shade }) => {
    box(0, 0, 3.2, 2.4, '#d5d8da');
    box(0, 2.1, 3.2, 2.28, '#1d6fb8');
    for (const x of [0, 1.06, 2.13, 3.17]) box(x, 0, x + 0.03, 2.05, '#b9bdc0');
    for (const y of [0.1, 0.42, 0.74, 1.06, 1.38, 1.7]) {
      box(0, y - 0.025, 3.2, y, '#c3c7ca');
      stock(0.02, 3.18, y, 0.24, ['#a8c8e8', '#f2b8c6', '#cfe8d8', '#e8d8a8', '#8ab4d8', '#d4d6d8', '#5a8fc8', '#e06060', '#ffffff'].map((c) => (c === '#ffffff' ? '#d8dadc' : c)), 0.04, 0.09);
    }
    shade(0, 0.35, 0.25);
    box(0, 2.28, 3.2, 2.4, '#cfd2d4');
  });
  card(7, ({ box, stock }) => {
    box(0.25, 0, 2.95, 1.45, '#d0d3d5');
    for (const y of [0.06, 0.4, 0.74, 1.08]) {
      box(0.28, y - 0.02, 2.92, y, '#b4b8ba');
      stock(0.3, 2.9, y, 0.26, ['#a8c8e8', '#f2b8c6', '#cfe8d8', '#e8d8a8', '#5a8fc8', '#e06060', '#d8dadc'], 0.04, 0.09);
    }
    box(0.25, 1.45, 2.95, 1.5, '#1d6fb8');
  }, true);

  // 4 fashion / shoes
  card(8, ({ box, line, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#cfc7bc');
    for (let x = 0.2; x < 3.2; x += 0.8) box(x - 0.25, 1.9, x + 0.25, 2.4, 'rgba(255,240,215,0.25)');
    line(0.08, 1.68, 1.6, 1.68, 0.02, '#a8acae');
    let x = 0.12;
    while (x < 1.55) {
      const w = 0.07 + rng() * 0.05;
      const col = GARMENT[Math.floor(rng() * GARMENT.length)];
      const lo = 0.85 + rng() * 0.25;
      box(x, lo, x + w, 1.64, col);
      box(x, lo, x + 0.012, 1.64, 'rgba(0,0,0,0.25)');
      x += w * 0.75;
    }
    for (const y of [0.85, 1.25, 1.65]) {
      box(1.8, y - 0.03, 3.1, y, '#d6d0c6');
      let xx = 1.84;
      while (xx < 3.05) {
        const w = 0.22 + rng() * 0.08;
        const col = GARMENT[Math.floor(rng() * GARMENT.length)];
        for (let k = 0; k < 4; k++) box(xx, y + k * 0.045, xx + w - 0.03, y + k * 0.045 + 0.04, col);
        xx += w;
      }
    }
    box(1.8, 0.05, 3.1, 0.35, '#2b2b2b');
    for (let xx = 1.9; xx < 3.0; xx += 0.25) box(xx, 0.35, xx + 0.16, 0.42, ['#6b3a1f', '#1b1b1b', '#c9ada7', '#3d405b'][Math.floor(rng() * 4)]);
    shade(0, 0.4, 0.3);
    wallTop(box, '#c3bbb0');
  });
  card(9, ({ box, oval, line, rng }) => {
    const mannequin = (x, col) => {
      box(x - 0.012, 0.04, x + 0.012, 0.8, '#1a1a1a');
      oval(x, 0.03, 0.15, 0.025, '#1a1a1a');
      box(x - 0.17, 0.75, x + 0.17, 1.5, col);
      box(x - 0.22, 1.05, x - 0.17, 1.45, col);
      box(x + 0.17, 1.05, x + 0.22, 1.45, col);
      box(x - 0.15, 0.55, x + 0.15, 0.78, GARMENT[Math.floor(rng() * GARMENT.length)]);
      box(x - 0.035, 1.5, x + 0.035, 1.58, '#c8bfb4');
      oval(x, 1.68, 0.085, 0.11, '#c8bfb4');
    };
    mannequin(0.6, '#7f5539');
    mannequin(2.65, '#2f3e46');
    line(1.2, 0.02, 1.2, 1.5, 0.025, '#9a9ea2');
    line(2.05, 0.02, 2.05, 1.5, 0.025, '#9a9ea2');
    line(1.2, 1.5, 2.05, 1.5, 0.025, '#9a9ea2');
    let x = 1.25;
    while (x < 2.0) {
      const w = 0.06 + rng() * 0.05;
      box(x, 0.75 + rng() * 0.2, x + w, 1.47, GARMENT[Math.floor(rng() * GARMENT.length)]);
      x += w * 0.8;
    }
  }, true);

  // 5 books / gifts / records
  card(10, ({ box, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#3b2a20');
    box(0.05, 0, 3.15, 2.3, '#4a3222');
    for (let y = 0.08; y < 2.2; y += 0.34) {
      box(0.08, y - 0.03, 3.12, y, '#5a3d28');
      let x = 0.1;
      while (x < 3.08) {
        const w = 0.022 + rng() * 0.03;
        const h = 0.2 + rng() * 0.1;
        box(x, y, x + w, y + h, SPINE[Math.floor(rng() * SPINE.length)]);
        if (rng() < 0.4) box(x, y + h * 0.75, x + w, y + h * 0.8, 'rgba(255,230,160,0.35)');
        x += w + 0.002 + (rng() < 0.04 ? 0.12 : 0);
      }
    }
    for (const x of [0.05, 1.07, 2.1, 3.12]) box(x, 0, x + 0.04, 2.3, '#2c1d13');
    shade(0, 0.4, 0.3);
    wallTop(box, '#33241b');
  });
  card(11, ({ box, rng }) => {
    box(0.5, 0.7, 2.5, 0.76, '#5a3c26');
    for (const x of [0.55, 2.42]) box(x, 0, x + 0.05, 0.7, '#3b2818');
    for (let x = 0.6; x < 2.4; x += 0.26) {
      let y = 0.76;
      const n = 2 + Math.floor(rng() * 5);
      for (let k = 0; k < n; k++) {
        const h = 0.03 + rng() * 0.03;
        box(x + rng() * 0.03, y, x + 0.2, y + h, SPINE[Math.floor(rng() * SPINE.length)]);
        y += h;
      }
      if (rng() < 0.4) box(x + 0.03, y, x + 0.17, y + 0.24, SPINE[Math.floor(rng() * SPINE.length)]);
    }
  }, true);

  // 6 services: bank, cleaners, optician, travel
  card(12, ({ box, oval, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#d6d1c7');
    box(0, 0, 3.2, 0.9, '#6b4a32');
    for (let x = 0.05; x < 3.2; x += 0.4) box(x, 0.08, x + 0.34, 0.84, '#75523a');
    for (const [a, b] of [[0.3, 1.1], [1.6, 2.6]]) {
      box(a - 0.04, 1.26, b + 0.04, 2.04, '#1d1d1d');
      const top = ['#4a7fb0', '#d98c4a', '#5a9a6a', '#b04a5a'][Math.floor(rng() * 4)];
      box(a, 1.3, b, 2.0, top);
      box(a, 1.3, b, 1.55, '#3a4a3a');
      box(a, 1.55, b, 1.62, 'rgba(255,255,255,0.25)');
    }
    box(0, 0.9, 3.2, 0.96, '#c9c4ba');
    box(1.2, 0.96, 1.55, 1.24, '#151515');
    box(1.22, 0.99, 1.53, 1.22, '#2a4058');
    box(2.85, 0.96, 3.05, 1.1, '#5a3a24');
    for (let k = 0; k < 9; k++) oval(2.95 + (rng() - 0.5) * 0.3, 1.2 + rng() * 0.4, 0.1, 0.05, k % 2 ? '#2f6b3a' : '#3d7a45');
    shade(0, 0.3, 0.25);
    wallTop(box, '#cec9bf');
  });
  card(13, ({ box, oval, line }) => {
    for (const x of [0.8, 2.4]) {
      box(x - 0.55, 0.72, x + 0.55, 0.76, '#c8b8a0');
      box(x - 0.52, 0, x - 0.48, 0.72, '#7a7e82');
      box(x + 0.48, 0, x + 0.52, 0.72, '#7a7e82');
      box(x - 0.18, 0.76, x + 0.18, 1.02, '#121212');
      box(x - 0.16, 0.78, x + 0.16, 1.0, '#2c4a66');
      line(x, 0, x, 0.45, 0.03, '#1d1d1d');
      box(x - 0.2, 0.45, x + 0.2, 0.52, '#1d1d1d');
      box(x - 0.18, 0.52, x + 0.18, 0.95, '#26282c');
    }
    box(1.48, 0, 1.72, 0.32, '#5a3a24');
    oval(1.6, 0.6, 0.2, 0.3, '#2f6b3a');
  }, true);

  // 7 salon / barber
  card(14, ({ box, oval, stock }) => {
    box(0, 0, 3.2, 2.4, '#cdbfb2');
    for (const [a, b] of [[0.2, 0.9], [1.25, 1.95], [2.3, 3.0]]) {
      box(a - 0.04, 0.96, b + 0.04, 2.14, '#1d1d1d');
      box(a, 1.0, b, 2.1, '#7d8a92');
      box(a + 0.05, 1.05, a + 0.2, 2.05, 'rgba(255,255,255,0.12)');
      for (let y = 1.1; y < 2.05; y += 0.19) {
        oval(a - 0.02, y, 0.025, 0.025, '#fffaf0');
        oval(b + 0.02, y, 0.025, 0.025, '#fffaf0');
      }
    }
    box(0, 0.82, 3.2, 0.88, '#2b2b2b');
    box(0, 0, 3.2, 0.82, '#3a3a3c');
    stock(0.2, 3.0, 0.88, 0.12, ['#c9a227', '#2d3436', '#e3b5ac', '#5dade2', '#d8dadc'], 0.03, 0.05);
    wallTop(box, '#c2b4a7');
  });
  card(15, ({ box, oval, line }) => {
    for (const x of [0.55, 1.6, 2.65]) {
      oval(x, 0.03, 0.26, 0.03, '#9a9ea2');
      box(x - 0.04, 0.03, x + 0.04, 0.36, '#9a9ea2');
      box(x - 0.26, 0.36, x + 0.26, 0.5, '#1d1d1f');
      box(x - 0.24, 0.5, x + 0.24, 1.2, '#232325');
      box(x - 0.29, 0.52, x - 0.24, 0.78, '#1d1d1f');
      box(x + 0.24, 0.52, x + 0.29, 0.78, '#1d1d1f');
      box(x - 0.11, 1.2, x + 0.11, 1.36, '#232325');
      line(x - 0.2, 0.2, x + 0.2, 0.2, 0.02, '#9a9ea2');
    }
  }, true);

  // 8 gallery / showroom
  card(16, ({ box, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#d9d6d1');
    box(0, 0, 3.2, 0.1, '#3a3a3a');
    const pal = [['#1f3b5a', '#c9a227', '#d9d6d1'], ['#8b2f2f', '#1d1d1d', '#e0c9a6'], ['#2e6f73', '#e8a33d', '#1d1d1d']][Math.floor(rng() * 3)];
    box(0.85, 0.95, 2.35, 2.0, '#151515');
    box(0.88, 0.98, 2.32, 1.97, pal[0]);
    box(0.88, 0.98, 1.5, 1.6, pal[1]);
    box(1.7, 1.3, 2.32, 1.97, pal[2]);
    box(0.1, 1.1, 0.55, 1.7, '#2b2b2b');
    box(0.13, 1.13, 0.52, 1.67, '#b0413e');
    box(2.65, 1.2, 3.05, 1.75, '#2b2b2b');
    box(2.68, 1.23, 3.02, 1.72, '#3d5a80');
    box(1.4, 2.12, 1.8, 2.16, '#fffaf0');
    shade(0, 0.3, 0.15);
    wallTop(box, '#d4d1cc');
  });
  card(17, ({ box, oval }) => {
    box(0.6, 0, 1.05, 0.9, '#cfcdc9');
    box(0.6, 0.86, 1.05, 0.9, '#bdbab5');
    oval(0.82, 1.15, 0.12, 0.25, '#4a3526');
    oval(0.82, 1.38, 0.07, 0.08, '#4a3526');
    box(2.0, 0.4, 2.9, 0.46, '#3b2b20');
    box(2.05, 0, 2.1, 0.4, '#1d1d1d');
    box(2.8, 0, 2.85, 0.4, '#1d1d1d');
  }, true);

  // 9 vacant
  card(18, ({ box, shade, rng }) => {
    box(0, 0, 3.2, 2.4, '#b9b4aa');
    for (let x = 0.6; x < 3.2; x += 1.2) box(x - 0.04, 0, x + 0.04, 2.4, '#c9c4ba');
    for (let k = 0; k < 6; k++) {
      const x = rng() * 2.8, y = rng() * 2;
      box(x, y, x + 0.2 + rng() * 0.3, y + 0.15 + rng() * 0.2, '#a7a297');
    }
    box(2.5, 1.1, 2.85, 1.65, '#7f8487');
    box(2.66, 1.65, 2.69, 2.4, '#3a3a3a');
    box(0, 0, 3.2, 0.08, '#8a857b');
    shade(0, 0.5, 0.3);
    wallTop(box, '#b4afa5');
  });
  card(19, ({ box, line }) => {
    line(1.0, 0, 1.25, 1.6, 0.035, '#9aa0a4');
    line(1.5, 0, 1.25, 1.6, 0.035, '#9aa0a4');
    for (let y = 0.3; y < 1.5; y += 0.3) line(1.05 + y * 0.15, y, 1.45 - y * 0.15, y, 0.025, '#9aa0a4');
    box(2.2, 0, 2.7, 0.42, '#a67c52');
    box(2.35, 0.42, 2.8, 0.7, '#b58a5e');
    box(2.2, 0.2, 2.7, 0.23, '#8a6440');
    box(0.3, 0, 0.55, 0.32, '#c8c8c6');
  }, true);

  // 10 office lobby: stone wall with lift doors; a reception desk, planters, people.
  card(20, ({ box, oval, shade, rng }) => {
    const dark = rng() < 0.5;
    box(0, 0, 3.2, 2.4, dark ? '#2b2a29' : '#b8ab95');
    for (let k = 0; k < 14; k++) {
      const y = rng() * 2.4;
      box(0, y, 3.2, y + 0.006, dark ? 'rgba(255,255,255,0.05)' : 'rgba(90,70,50,0.12)');
    }
    for (let x = 0; x < 3.2; x += 0.8) box(x, 0, x + 0.006, 2.4, 'rgba(0,0,0,0.12)');
    box(1.85, 0, 3.05, 2.3, '#4e5357');
    box(1.93, 0, 2.97, 2.2, '#8a8f93');
    box(2.445, 0, 2.455, 2.2, '#3a3e41');
    box(2.0, 0.1, 2.35, 2.1, 'rgba(255,255,255,0.08)');
    box(2.3, 2.24, 2.6, 2.28, '#fffaf0');
    box(1.62, 1.0, 1.74, 1.3, '#6e7276');
    oval(1.68, 1.2, 0.02, 0.02, '#fffaf0');
    shade(0, 0.3, 0.2);
    box(0, 2.3, 3.2, 2.4, dark ? '#2e2d2c' : '#b3a690');
  });
  card(21, ({ box, oval, person, rng }) => {
    box(0.4, 0, 2.3, 1.08, rng() < 0.5 ? '#3a2a1e' : '#cfc6b6');
    box(0.38, 1.08, 2.32, 1.13, '#d8d4cc');
    box(0.45, 1.0, 2.25, 1.04, '#fffaf0');
    box(1.2, 1.13, 1.5, 1.35, '#141414');
    box(1.22, 1.16, 1.48, 1.33, '#2c4a66');
    person(1.85, false, 1.62, '#1d2633');
    box(2.75, 0, 3.1, 0.5, '#3a3a3a');
    oval(2.925, 0.95, 0.28, 0.45, '#2f6b3a');
    oval(2.85, 1.2, 0.18, 0.25, '#3d7a45');
    box(2.91, 0.5, 2.94, 0.7, '#4a3526');
    person(0.15, false, 1.75, '#3b3b44');
  }, true);

  // Decals for the glass (row at DECAL_Y): hours and card stickers, FOR LEASE, SALE, OPEN placard.
  const dy = IA.DECAL_Y;
  g.clearRect(0, dy, IA.W, IA.DECAL_H);
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillStyle = '#f2f2ee';
  g.font = 'bold 26px "Segoe UI", Arial, sans-serif';
  g.fillText('HOURS', 14, dy + 20);
  g.font = '600 19px "Segoe UI", Arial, sans-serif';
  ['MON–FRI  7 – 8', 'SAT  8 – 6', 'SUN  9 – 4'].forEach((t, k) => g.fillText(t, 14, dy + 50 + k * 25));
  const stick = [['#1a4fa0', '#f4f4f4'], ['#d62828', '#ffb703'], ['#1d1d1d', '#e9c46a'], ['#2a9d8f', '#f4f4f4']];
  stick.forEach(([bg, fg], k) => {
    const x = 270 + (k % 2) * 115, y = dy + 14 + Math.floor(k / 2) * 56;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect(x, y, 100, 46, 8);
    g.fill();
    g.fillStyle = fg;
    g.fillRect(x + 12, y + 18, 50, 9);
  });
  g.fillStyle = '#c62828';
  g.fillRect(512 + 6, dy + 8, 500, 112);
  g.fillStyle = '#f7f4ee';
  g.fillRect(512 + 16, dy + 18, 480, 92);
  g.fillStyle = '#c62828';
  g.textAlign = 'center';
  g.font = '900 54px "Arial Black", Arial, sans-serif';
  g.fillText('FOR LEASE', 768, dy + 54);
  g.font = 'bold 24px "Segoe UI", Arial, sans-serif';
  g.fillText('RETAIL  ·  555-0142', 768, dy + 94);
  g.fillStyle = '#d62828';
  g.font = '900 92px "Arial Black", Arial, sans-serif';
  g.fillText('SALE', 1280, dy + 66);
  g.fillStyle = '#fafafa';
  g.beginPath();
  g.roundRect(1536 + 96, dy + 14, 320, 100, 14);
  g.fill();
  g.fillStyle = '#c62828';
  g.font = '900 62px "Arial Black", Arial, sans-serif';
  g.fillText('OPEN', 1792, dy + 66);
}

let interiorCache;
/** { texture } (null texture in Node). */
export function interiorAtlas() {
  if (interiorCache) return interiorCache;
  const c = canvas(IA.W, IA.H);
  const g = c?.getContext('2d');
  if (g) drawInteriors(g);
  interiorCache = { texture: texture(c) };
  return interiorCache;
}

// ---- packing a shop pane's data into the glass attributes -------------------------------------------

/**
 * A shop pane: flags (GlassBatch, room 2 + 100 x code) and seed. code: interior (0..15) + 16 x state
 * (0 open late, 1 closes: dark, 2 closes: roller shutter) + 64 x part (0 window under a transom, 1 door,
 * 2 transom, 3 window) + 256 x decal (bit 0 lettering on the glass, bit 1 neon in the window, bit 2
 * gilt lettering) + 2048 x flicker. seed: the shop's name + 64 x neon word + 1024 x neon color.
 */
export function packShop({ interior, state, part, lettering, neon, gilt, flicker, shop, neonWord, neonColor }) {
  const decal = (lettering ? 1 : 0) + (neon ? 2 : 0) + (gilt ? 4 : 0);
  const code = interior + 16 * state + 64 * part + 256 * decal + 2048 * (flicker ? 1 : 0);
  const packed = Math.max(0, shop) + 64 * Math.max(0, neonWord) + 1024 * neonColor;
  return { flags: 2 + 100 * code, seed: (packed + 0.5) / 8192 };
}

/**
 * A lobby pane (office towers, banks): interior 10, open; seed: the pane's foot above the lobby floor
 * (5 cm steps) + 128 x the ceiling height (15 cm steps).
 */
export function packLobby(floorOff, ceiling) {
  const packed = Math.min(127, Math.round(floorOff / 0.05)) + 128 * Math.min(63, Math.round(ceiling / 0.15));
  return { flags: 2 + 100 * INTERIORS.indexOf('lobby'), seed: (packed + 0.5) / 8192 };
}

// The light of an interior kind: 0 warm, 1 neutral, 2 cool (storefront-plan.js TRADES order is per trade;
// by interior kind here, for the shader): bitmasks over INTERIORS indices.
const bits = (names) => names.reduce((m, n) => m + 2 ** INTERIORS.indexOf(n), 0);
const WARM = bits(['cafe', 'bar', 'books']);
const COOL = bits(['grocery', 'pharmacy', 'service']);
const SIDE_SHELVES = bits(['grocery', 'pharmacy', 'fashion', 'books', 'salon', 'gallery']);
const WOOD_FLOOR = bits(['cafe', 'bar', 'fashion', 'books', 'salon']);
const DARK_CEILING = bits(['cafe', 'bar', 'fashion']);
const STRIP_LIGHTS = bits(['grocery', 'pharmacy', 'service', 'vacant']);
const hexRGB = (h) => new THREE.Color(h).toArray().map((v) => +v.toFixed(4));
const NEON_RGB = NEON_COLORS.map(hexRGB);

// ---- the shop interior: TSL ------------------------------------------------------------------------

/**
 * The shop interior of a glass fragment. a: { W (world position), V (view direction, normalized), uv
 * (wuv), size (wsize), seed, depth (room depth m), code (shop code), x0, x1 (the room's extent across,
 * m from the pane's left edge), tan, nrm (the wall's tangent and outward normal, xz), glassTint, rough }.
 * Returns { emissive, color, rough } for the glass material.
 */
export function shopInteriorTSL(T, a) {
  const { texture: tex, vec2, vec3, float, floor, fract, min, max, step, smoothstep, mix, select, exp, abs, clamp, sin, exp2, time } = T;
  const night = nightNode();
  const ia = interiorAtlas().texture, sa = signAtlas().texture;
  const md = (v, n) => v.sub(floor(v.div(n)).mul(n)); // v mod n, v >= 0
  const bit = (mask, i) => md(floor(float(mask).div(exp2(i))), 2);
  const code = a.code;
  const itype = md(code, 16), state = md(floor(code.div(16)), 4), part = md(floor(code.div(64)), 4);
  const decal = md(floor(code.div(256)), 8), flick = step(0.5, floor(code.div(2048)));
  const packed = floor(a.seed.mul(8192));
  const nameI = md(packed, 64), neonI = md(floor(packed.div(64)), 16), neonC = floor(packed.div(1024));
  const w = a.size.x, h = a.size.y;
  const isDoor = abs(part.sub(1)).lessThan(0.5), isTransom = abs(part.sub(2)).lessThan(0.5);
  const isWindow = isDoor.not().and(isTransom.not());
  const isLobby = abs(itype.sub(10)).lessThan(0.5);
  const floorOff = select(isLobby, md(packed, 128).mul(0.05), select(isDoor, w.mul(0), select(isTransom, w.mul(0).add(2.73), w.mul(0).add(0.43))));
  const ceilH = select(isLobby, floor(packed.div(128)).mul(0.15), w.mul(0).add(3.6));

  // The ray through the room: x across (m from the pane's left), y up (m from the pane's foot), z in.
  const d0 = vec3(a.V.dot(a.tan), a.V.y, a.V.dot(a.nrm).negate());
  const d = d0.sign().mul(d0.abs().max(vec3(1e-4)));
  const px = a.uv.x.mul(w), py = a.uv.y.mul(h);
  const o = vec3(px, py, 0);
  const yF = floorOff.negate(), yC = ceilH.sub(floorOff);
  const tX = select(d.x.greaterThan(0), a.x1, a.x0).sub(px).div(d.x);
  const tY = select(d.y.greaterThan(0), yC, yF).sub(py).div(d.y);
  const tZ = a.depth.div(d.z);
  const t = min(min(tX, tY), tZ);
  const p = o.add(d.mul(t));
  const hx = p.x.sub(a.x0), hy = p.y.add(floorOff), hz = p.z;
  const roomW = a.x1.sub(a.x0);
  const onBack = tZ.lessThanEqual(tX).and(tZ.lessThanEqual(tY));
  const onFlat = onBack.not().and(tY.lessThan(tX));
  const onSide = onBack.not().and(onFlat.not());
  const ceil = d.y.greaterThan(0);

  // Atlas cells: (column, row) of the card c, (fu, fv) in it (fv 0 at the floor).
  const cardUV = (c, fu, fv) => {
    const col = md(c, 4), row = floor(c.div(4));
    const u = col.add(clamp(fu, 0.004, 0.996)).mul(IA.CW / IA.W);
    const v = float(1).sub(row.add(clamp(fv, 0.004, 0.996).oneMinus()).mul(IA.CH / IA.H));
    return vec2(u, v);
  };
  const back = itype.mul(2), mid = back.add(1);
  const sideOn = bit(SIDE_SHELVES, itype);
  // The room's left edge in the world: the same for every pane of it (both floors of a lobby).
  const org = vec2(a.W.x, a.W.z).sub(vec2(a.tan.x, a.tan.z).mul(px.sub(a.x0)));
  const roomSeed = fract(org.x.mul(0.1307).add(org.y.mul(0.2173)));
  const modK = floor(select(onBack, hx.div(3.2), hz.div(3.2).add(0.5)).add(nameI.mul(0.37)));
  const modH = fract(sin(modK.mul(91.17).add(roomSeed.mul(17))).mul(43758.5453));
  const fu0 = fract(select(onBack, hx.div(3.2), hz.div(3.2).add(0.5)).add(nameI.mul(0.37)));
  const faceU = select(isLobby.and(modH.greaterThan(0.3)), fu0.mul(0.45), fu0);
  const faceV = select(onBack.or(sideOn.greaterThan(0.5)), hy.div(2.4), hy.mul(0).add(0.99));
  const wallS = tex(ia, cardUV(back, faceU, faceV));

  // Light: warm, neutral or cool lamps; scallops of downlights on the walls, pools on the floor.
  const warm = bit(WARM, itype), cool = bit(COOL, itype);
  const lampC = mix(mix(vec3(1.0, 0.88, 0.74), vec3(1.0, 0.74, 0.48), warm), vec3(0.88, 0.95, 1.0), cool);
  const sx = fract(hx.div(1.6)).sub(0.5).mul(1.6);
  const scallop = exp(sx.mul(sx).mul(-6));
  const wallLight = mix(float(0.5), float(1.25), scallop.mul(smoothstep(0.4, 2.7, hy))).mul(select(onSide, float(0.75), float(1)));
  const gz = fract(hz.div(2.2).add(0.25)).sub(0.5).mul(2.2);
  const pool = exp(sx.mul(sx).add(gz.mul(gz)).mul(-2.2));
  // Floor: wood planks, tiles or polished concrete.
  const wood = bit(WOOD_FLOOR, itype);
  const plank = floor(hz.div(0.16));
  const pTone = fract(sin(plank.mul(12.9898).add(floor(hx.div(1.3).add(plank.mul(0.41))).mul(78.233))).mul(43758.5453));
  const woodC = vec3(0.36, 0.23, 0.14).mul(pTone.mul(0.3).add(0.8)).mul(step(0.06, fract(hz.div(0.16))).mul(0.25).add(0.75));
  const ts = select(isLobby, float(1.2), float(0.6));
  const tx = fract(hx.div(ts)), tz = fract(hz.div(ts));
  const grout = step(0.03, tx).mul(step(0.03, tz));
  const tileC = mix(vec3(0.42, 0.42, 0.4), select(isLobby, vec3(0.62, 0.6, 0.56), vec3(0.66, 0.65, 0.62)), grout).mul(md(floor(hx.div(ts)).add(floor(hz.div(ts))), 2).mul(0.06).add(0.94));
  const concrete = vec3(0.46, 0.46, 0.45).mul(sin(hx.mul(1.7).add(hz.mul(2.3))).mul(0.04).add(1));
  const floorC = select(wood.greaterThan(0.5), woodC, select(cool.greaterThan(0.5).or(isLobby), tileC, concrete)).mul(pool.mul(0.9).add(0.55));
  // Ceiling: dark or white, round downlights or long strips.
  const ceilBase = select(bit(DARK_CEILING, itype).greaterThan(0.5), vec3(0.08, 0.08, 0.085), vec3(0.62, 0.62, 0.6)).mul(0.45);
  const disc = smoothstep(0.11, 0.07, sx.mul(sx).add(gz.mul(gz)).sqrt());
  const strip = step(abs(fract(hz.div(1.8)).sub(0.5)).mul(1.8), 0.07).mul(step(0.3, fract(hx.div(2.4))));
  const fixture = select(bit(STRIP_LIGHTS, itype).greaterThan(0.5), strip, disc);

  const wallC = wallS.rgb.mul(wallLight);
  const room = select(onFlat, select(ceil, ceilBase, floorC), wallC).mul(float(1).sub(hz.div(a.depth).mul(0.3)));
  const selfLit = (s) => smoothstep(0.86, 0.97, min(min(s.r, s.g), s.b));
  let glowAmt = select(onFlat, select(ceil, fixture, float(0)), selfLit(wallS.rgb));

  // Two furniture planes, the near one in front.
  const plane = (z, off, dim) => {
    const tm = z.div(d.z);
    const q = o.add(d.mul(tm));
    const qy = q.y.add(floorOff), qx = q.x.sub(a.x0);
    const mu = qx.div(3.2).add(nameI.mul(0.21)).add(off);
    const keep = select(isLobby, step(fract(sin(floor(mu).mul(57.31).add(z).add(roomSeed.mul(17))).mul(43758.5453)), 0.25), float(1));
    const inside = step(tm, t).mul(step(0, qy)).mul(step(qy, 2.4)).mul(step(0, qx)).mul(step(qx, roomW)).mul(keep);
    const s = tex(ia, cardUV(mid, fract(mu), qy.div(2.4)));
    return { c: s.rgb.mul(dim).mul(mix(float(0.7), float(1.05), smoothstep(0.0, 1.6, qy))), a: s.a.mul(inside), glow: selfLit(s.rgb) };
  };
  const far = plane(a.depth.mul(0.58), 0.5, 0.85);
  const near = plane(a.depth.mul(0.27), 0, 1);
  let col = mix(mix(room, far.c, far.a), near.c, near.a);
  glowAmt = mix(mix(glowAmt, far.glow, far.a), near.glow, near.a);

  // Open, or closed for the night (dim security lights and an exit sign).
  const closes = step(0.5, state);
  const closedK = smoothstep(0.45, 0.85, night).mul(closes);
  // Shop lights are on all day: by day they read dim against the street (the glass reflects more), by dusk bright.
  const level = mix(mix(float(0.3), float(1.1), smoothstep(0, 0.3, night)), float(0.07), closedK);
  const exitSign = step(abs(hx.sub(roomW.mul(0.5))), 0.16).mul(step(2.5, hy)).mul(step(hy, 2.64)).mul(select(onBack, float(1), float(0)));
  let emissive = col.mul(lampC).mul(level).add(lampC.mul(glowAmt.mul(mix(float(2.6), float(0.02), closedK))));
  emissive = emissive.add(vec3(0.1, 1.4, 0.35).mul(exitSign));
  emissive = select(d.z.lessThanEqual(0), vec3(0), emissive);

  // A neon word hanging 22 cm behind the glass, by the door.
  const nz = float(0.22).div(d.z);
  const nq = o.add(d.mul(nz));
  const nw = min(w.mul(0.55), float(1.15)), nh = nw.mul(0.25);
  const ncx = select(a.x1.greaterThan(w.add(0.2)), w.sub(nw.mul(0.5)).sub(0.22), nw.mul(0.5).add(0.22));
  const ncy = float(1.95).sub(floorOff);
  const nu = nq.x.sub(ncx.sub(nw.mul(0.5))).div(nw), nv = nq.y.sub(ncy.sub(nh.mul(0.5))).div(nh);
  const inN = step(0, nu).mul(step(nu, 1)).mul(step(0, nv)).mul(step(nv, 1)).mul(md(floor(decal.div(2)), 2)).mul(select(isWindow, float(1), float(0)));
  const saUV = (i, fu, fv) => {
    const col = md(i, SA.COLS), row = floor(i.div(SA.COLS));
    return vec2(col.add(clamp(fu, 0.01, 0.99)).mul(SA.CW / SA.W), float(1).sub(row.add(clamp(fv, 0.02, 0.98).oneMinus()).mul(SA.CH / SA.H)));
  };
  const nUV = saUV(neonI, nu, nv);
  const tube = smoothstep(0.25, 0.6, tex(sa, nUV).b);
  const halo = tex(sa, nUV).level(2.5).b;
  let neonRGB = vec3(...NEON_RGB[0]);
  NEON_RGB.forEach((c, k) => k && (neonRGB = select(abs(neonC.sub(k)).lessThan(0.5), vec3(...c), neonRGB)));
  const blink = mix(float(1), step(0.1, fract(sin(floor(time.mul(7).add(nameI.mul(3.1))).mul(12.9898)).mul(43758.5453))).mul(0.75).add(0.25), flick);
  const neonOn = float(1).sub(closedK).mul(blink);
  emissive = emissive.add(neonRGB.mul(tube.mul(5).add(halo.mul(1.6))).mul(inN).mul(neonOn));

  // On the glass: the shop's name (vinyl or gilt) on its windows, hours and stickers on the door,
  // FOR LEASE on an empty shop.
  const lw = min(w.mul(0.8), float(2.6)), lh = lw.mul(0.25);
  const lu = px.sub(w.sub(lw).mul(0.5)).div(lw), lv = py.sub(float(1.62).sub(floorOff).sub(lh.mul(0.5))).div(lh);
  const inL = step(0, lu).mul(step(lu, 1)).mul(step(0, lv)).mul(step(lv, 1)).mul(md(decal, 2)).mul(select(isWindow, float(1), float(0)));
  const letters = smoothstep(0.3, 0.62, tex(sa, saUV(nameI, lu, lv)).r).mul(inL);
  const gilt = step(0.5, floor(decal.div(4)));
  const letterC = select(gilt.greaterThan(0.5), vec3(0.78, 0.56, 0.24), vec3(0.86, 0.86, 0.84));
  const vacant = abs(itype.sub(9)).lessThan(0.5);
  const isDoorD = isDoor.and(isLobby.not());
  const dcell = select(isDoorD, w.mul(0), w.mul(0).add(1));
  const dw = select(isDoorD, float(0.44), float(1.3)), dh = dw.mul(0.25);
  const dx0 = select(isDoorD, w.mul(0.5).add(0.12), w.sub(dw).mul(0.5)), dy0 = select(isDoorD, float(1.22), float(1.1)).sub(floorOff);
  const du = px.sub(dx0).div(dw), dv = py.sub(dy0).div(dh);
  const inD = step(0, du).mul(step(du, 1)).mul(step(0, dv)).mul(step(dv, 1)).mul(select(isDoorD.or(vacant.and(isWindow)), float(1), float(0)));
  const dUV = vec2(dcell.add(clamp(du, 0.005, 0.995)).mul(IA.CW / IA.W), float(1).sub(float(IA.DECAL_Y).add(clamp(dv, 0.01, 0.99).oneMinus().mul(IA.DECAL_H)).div(IA.H)));
  const ds = tex(ia, dUV);
  const decA = ds.a.mul(inD);

  // A roller shutter, down at night on shops that close behind one.
  const shutK = smoothstep(0.45, 0.85, night).mul(step(1.5, state)).mul(step(state, 2.5));
  const hp = py.add(floorOff);
  const shut = step(float(3.32).sub(shutK.mul(3.32)), hp).mul(step(0.02, shutK));
  const slat = fract(hp.div(0.085));
  const groove = smoothstep(0, 0.15, slat).mul(smoothstep(1, 0.8, slat));
  const painted = step(0.6, fract(nameI.mul(0.618)));
  const shutterC = mix(vec3(0.4, 0.42, 0.44), vec3(0.16, 0.24, 0.2), painted).mul(groove.mul(0.35).add(0.6));

  const cover = max(letters, decA);
  const decalC = mix(letterC, ds.rgb, step(letters, decA));
  const color = select(shut.greaterThan(0.5), shutterC, mix(a.glassTint, decalC, cover));
  const rough = select(shut.greaterThan(0.5), float(0.55), mix(a.rough, select(gilt.greaterThan(0.5), float(0.3), float(0.6)), cover));
  const em = select(shut.greaterThan(0.5), vec3(0), emissive.mul(cover.oneMinus()));
  return { emissive: em, color, rough, metal: select(shut.greaterThan(0.5), float(0.35), gilt.mul(letters)) };
}

// ---- the shop interior: GLSL (classic WebGL) ------------------------------------------------------

/** Uniforms the GLSL glass material needs for SHOP_GLSL (set on the shader in onBeforeCompile). */
export function shopUniforms() {
  return { uShopIA: { value: interiorAtlas().texture }, uShopSA: { value: signAtlas().texture }, uShopTime: glslTime };
}

const f = (v) => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const v3 = (c) => `vec3(${c.map(f).join(', ')})`;

/** Declarations and shopInterior(): the same as shopInteriorTSL for the classic renderer. */
export const SHOP_GLSL = /* glsl */ `
uniform sampler2D uShopIA;
uniform sampler2D uShopSA;
uniform float uShopTime;
float shMod(float v, float n) { return v - floor(v / n) * n; }
float shBit(float mask, float i) { return shMod(floor(mask / exp2(i)), 2.0); }
vec2 shCard(float c, float fu, float fv) {
  float col = shMod(c, 4.0), row = floor(c / 4.0);
  return vec2((col + clamp(fu, 0.004, 0.996)) * ${f(IA.CW / IA.W)}, 1.0 - (row + 1.0 - clamp(fv, 0.004, 0.996)) * ${f(IA.CH / IA.H)});
}
vec2 shSign(float i, float fu, float fv) {
  float col = shMod(i, ${f(SA.COLS)}), row = floor(i / ${f(SA.COLS)});
  return vec2((col + clamp(fu, 0.01, 0.99)) * ${f(SA.CW / SA.W)}, 1.0 - (row + 1.0 - clamp(fv, 0.02, 0.98)) * ${f(SA.CH / SA.H)});
}
float shSelfLit(vec3 s) { return smoothstep(0.86, 0.97, min(min(s.r, s.g), s.b)); }
void shopInterior(vec2 uv, vec2 size, float seed, float depthM, float code, float x0, float x1, vec3 V, vec3 T, vec3 N, float night, vec3 glassTint, float roughIn,
    out vec3 emis, out vec3 colOut, out float roughOut) {
  float itype = shMod(code, 16.0), state = shMod(floor(code / 16.0), 4.0), part = shMod(floor(code / 64.0), 4.0);
  float decal = shMod(floor(code / 256.0), 8.0), flick = step(0.5, floor(code / 2048.0));
  float packed = floor(seed * 8192.0);
  float nameI = shMod(packed, 64.0), neonI = shMod(floor(packed / 64.0), 16.0), neonC = floor(packed / 1024.0);
  float w = size.x, h = size.y;
  bool isDoor = abs(part - 1.0) < 0.5, isTransom = abs(part - 2.0) < 0.5, isWindow = !isDoor && !isTransom;
  bool isLobby = abs(itype - 10.0) < 0.5;
  float floorOff = isLobby ? shMod(packed, 128.0) * 0.05 : isDoor ? 0.0 : isTransom ? 2.73 : 0.43;
  float ceilH = isLobby ? floor(packed / 128.0) * 0.15 : 3.6;
  vec3 d = vec3(dot(V, T), V.y, -dot(V, N));
  d = sign(d) * max(abs(d), vec3(1e-4));
  float px = uv.x * w, py = uv.y * h;
  vec3 o = vec3(px, py, 0.0);
  float yF = -floorOff, yC = ceilH - floorOff;
  float tX = ((d.x > 0.0 ? x1 : x0) - px) / d.x, tY = ((d.y > 0.0 ? yC : yF) - py) / d.y, tZ = depthM / d.z;
  float t = min(min(tX, tY), tZ);
  vec3 p = o + d * t;
  float hx = p.x - x0, hy = p.y + floorOff, hz = p.z, roomW = x1 - x0;
  bool onBack = tZ <= tX && tZ <= tY, onFlat = !onBack && tY < tX, onSide = !onBack && !onFlat, up = d.y > 0.0;
  float back = itype * 2.0, mid = back + 1.0;
  float sideOn = shBit(${f(SIDE_SHELVES)}, itype);
  vec2 org = vWPos.xz - T.xz * (px - x0);
  float roomSeed = fract(org.x * 0.1307 + org.y * 0.2173);
  float fuRaw = (onBack ? hx / 3.2 : hz / 3.2 + 0.5) + nameI * 0.37;
  float modH = fract(sin(floor(fuRaw) * 91.17 + roomSeed * 17.0) * 43758.5453);
  float faceU = (isLobby && modH > 0.3) ? fract(fuRaw) * 0.45 : fract(fuRaw);
  float faceV = (onBack || sideOn > 0.5) ? hy / 2.4 : 0.99;
  vec3 wallS = texture2D(uShopIA, shCard(back, faceU, faceV)).rgb;
  float warm = shBit(${f(WARM)}, itype), cool = shBit(${f(COOL)}, itype);
  vec3 lampC = mix(mix(vec3(1.0, 0.88, 0.74), vec3(1.0, 0.74, 0.48), warm), vec3(0.88, 0.95, 1.0), cool);
  float sx = (fract(hx / 1.6) - 0.5) * 1.6;
  float scallop = exp(-6.0 * sx * sx);
  float wallLight = mix(0.5, 1.25, scallop * smoothstep(0.4, 2.7, hy)) * (onSide ? 0.75 : 1.0);
  float gz = (fract(hz / 2.2 + 0.25) - 0.5) * 2.2;
  float pool = exp(-2.2 * (sx * sx + gz * gz));
  float plank = floor(hz / 0.16);
  float pTone = fract(sin(plank * 12.9898 + floor(hx / 1.3 + plank * 0.41) * 78.233) * 43758.5453);
  vec3 woodC = vec3(0.36, 0.23, 0.14) * (0.8 + 0.3 * pTone) * (0.75 + 0.25 * step(0.06, fract(hz / 0.16)));
  float ts = isLobby ? 1.2 : 0.6;
  float grout = step(0.03, fract(hx / ts)) * step(0.03, fract(hz / ts));
  vec3 tileC = mix(vec3(0.42, 0.42, 0.4), isLobby ? vec3(0.62, 0.6, 0.56) : vec3(0.66, 0.65, 0.62), grout) * (0.94 + 0.06 * shMod(floor(hx / ts) + floor(hz / ts), 2.0));
  vec3 concrete = vec3(0.46, 0.46, 0.45) * (1.0 + 0.04 * sin(hx * 1.7 + hz * 2.3));
  vec3 floorC = (shBit(${f(WOOD_FLOOR)}, itype) > 0.5 ? woodC : (cool > 0.5 || isLobby) ? tileC : concrete) * (0.55 + 0.9 * pool);
  vec3 ceilBase = (shBit(${f(DARK_CEILING)}, itype) > 0.5 ? vec3(0.08, 0.08, 0.085) : vec3(0.62, 0.62, 0.6)) * 0.45;
  float disc = smoothstep(0.11, 0.07, sqrt(sx * sx + gz * gz));
  float strip = step(abs(fract(hz / 1.8) - 0.5) * 1.8, 0.07) * step(0.3, fract(hx / 2.4));
  float fixture = shBit(${f(STRIP_LIGHTS)}, itype) > 0.5 ? strip : disc;
  vec3 room = (onFlat ? (up ? ceilBase : floorC) : wallS * wallLight) * (1.0 - 0.3 * hz / depthM);
  float glowAmt = onFlat ? (up ? fixture : 0.0) : shSelfLit(wallS);
  vec3 col = room;
  for (int k = 0; k < 2; k++) {
    float z = depthM * (k == 0 ? 0.58 : 0.27);
    float tm = z / d.z;
    vec3 q = o + d * tm;
    float qy = q.y + floorOff, qx = q.x - x0;
    float mu = qx / 3.2 + nameI * 0.21 + (k == 0 ? 0.5 : 0.0);
    float keep = isLobby ? step(fract(sin(floor(mu) * 57.31 + z + roomSeed * 17.0) * 43758.5453), 0.25) : 1.0;
    float inside = step(tm, t) * step(0.0, qy) * step(qy, 2.4) * step(0.0, qx) * step(qx, roomW) * keep;
    vec4 s = texture2D(uShopIA, shCard(mid, fract(mu), qy / 2.4));
    float al = s.a * inside;
    col = mix(col, s.rgb * (k == 0 ? 0.85 : 1.0) * mix(0.7, 1.05, smoothstep(0.0, 1.6, qy)), al);
    glowAmt = mix(glowAmt, shSelfLit(s.rgb), al);
  }
  float closedK = smoothstep(0.45, 0.85, night) * step(0.5, state);
  float level = mix(mix(0.3, 1.1, smoothstep(0.0, 0.3, night)), 0.07, closedK);
  float exitSign = step(abs(hx - roomW * 0.5), 0.16) * step(2.5, hy) * step(hy, 2.64) * (onBack ? 1.0 : 0.0);
  vec3 e = col * lampC * level + lampC * glowAmt * mix(2.6, 0.02, closedK) + vec3(0.1, 1.4, 0.35) * exitSign;
  if (d.z <= 0.0) e = vec3(0.0);
  float nz = 0.22 / d.z;
  vec3 nq = o + d * nz;
  float nw = min(w * 0.55, 1.15), nh = nw * 0.25;
  float ncx = x1 > w + 0.2 ? w - nw * 0.5 - 0.22 : nw * 0.5 + 0.22;
  float ncy = 1.95 - floorOff;
  float nu = (nq.x - (ncx - nw * 0.5)) / nw, nv = (nq.y - (ncy - nh * 0.5)) / nh;
  float inN = step(0.0, nu) * step(nu, 1.0) * step(0.0, nv) * step(nv, 1.0) * shMod(floor(decal / 2.0), 2.0) * (isWindow ? 1.0 : 0.0);
  vec2 nUV = shSign(neonI, nu, nv);
  float tube = smoothstep(0.25, 0.6, texture2D(uShopSA, nUV).b);
  float halo = textureLod(uShopSA, nUV, 2.5).b;
  vec3 neonRGB = ${v3(NEON_RGB[0])};
  ${NEON_RGB.map((c, k) => (k ? `if (abs(neonC - ${f(k)}) < 0.5) neonRGB = ${v3(c)};` : '')).join(' ')}
  float blink = mix(1.0, 0.25 + 0.75 * step(0.1, fract(sin(floor(uShopTime * 7.0 + nameI * 3.1) * 12.9898) * 43758.5453)), flick);
  e += neonRGB * (tube * 5.0 + halo * 1.6) * inN * (1.0 - closedK) * blink;
  float lw = min(w * 0.8, 2.6), lh = lw * 0.25;
  float lu = (px - (w - lw) * 0.5) / lw, lv = (py - (1.62 - floorOff - lh * 0.5)) / lh;
  float inL = step(0.0, lu) * step(lu, 1.0) * step(0.0, lv) * step(lv, 1.0) * shMod(decal, 2.0) * (isWindow ? 1.0 : 0.0);
  float letters = smoothstep(0.3, 0.62, texture2D(uShopSA, shSign(nameI, lu, lv)).r) * inL;
  float gilt = step(0.5, floor(decal / 4.0));
  vec3 letterC = gilt > 0.5 ? vec3(0.78, 0.56, 0.24) : vec3(0.86, 0.86, 0.84);
  bool vacant = abs(itype - 9.0) < 0.5;
  bool isDoorD = isDoor && !isLobby;
  float dcell = isDoorD ? 0.0 : 1.0;
  float dw = isDoorD ? 0.44 : 1.3, dh = dw * 0.25;
  float dx0 = isDoorD ? w * 0.5 + 0.12 : (w - dw) * 0.5, dy0 = (isDoorD ? 1.22 : 1.1) - floorOff;
  float du = (px - dx0) / dw, dv = (py - dy0) / dh;
  float inD = step(0.0, du) * step(du, 1.0) * step(0.0, dv) * step(dv, 1.0) * ((isDoorD || (vacant && isWindow)) ? 1.0 : 0.0);
  vec4 ds = texture2D(uShopIA, vec2((dcell + clamp(du, 0.005, 0.995)) * ${f(IA.CW / IA.W)}, 1.0 - (${f(IA.DECAL_Y)} + (1.0 - clamp(dv, 0.01, 0.99)) * ${f(IA.DECAL_H)}) / ${f(IA.H)}));
  float decA = ds.a * inD;
  float shutK = smoothstep(0.45, 0.85, night) * step(1.5, state) * step(state, 2.5);
  float hp = py + floorOff;
  float shut = step(3.32 - shutK * 3.32, hp) * step(0.02, shutK);
  float slat = fract(hp / 0.085);
  float groove = smoothstep(0.0, 0.15, slat) * smoothstep(1.0, 0.8, slat);
  vec3 shutterC = mix(vec3(0.4, 0.42, 0.44), vec3(0.16, 0.24, 0.2), step(0.6, fract(nameI * 0.618))) * (0.6 + 0.35 * groove);
  float cover = max(letters, decA);
  vec3 decalC = letters > decA ? letterC : ds.rgb;
  colOut = shut > 0.5 ? shutterC : mix(glassTint, decalC, cover);
  roughOut = shut > 0.5 ? 0.55 : mix(roughIn, gilt > 0.5 ? 0.3 : 0.6, cover);
  emis = shut > 0.5 ? vec3(0.0) : e * (1.0 - cover);
}
`;

// ---- the sign material -----------------------------------------------------------------------------

/**
 * Sign quads (facade.js storefronts): uv into signAtlas(), attributes scol (letter color), sbg
 * (background), sinfo (mode, channel 0 r / 1 g / 2 b, glow, flicker). Modes: 0 lightbox or painted face
 * (background with letters), 1 letters (cut out, lit faces by glow), 2 letter returns (cut out, unlit),
 * 3 halo backer (background; at night the letters' glow around them), 4 neon tubes (cut out), 5 lit
 * panel (background, glowing).
 */
let signMat;
export function signMaterial() {
  if (signMat) return signMat;
  const atlas = signAtlas();
  if (GPU.on) {
    const T = WEBGPU.TSL;
    const { attribute, texture: tex, uv, vec3, float, select, step, smoothstep, mix, abs, fract, sin, floor, dot, time, max } = T;
    const m = new WEBGPU.MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0.05 });
    m.name = 'shop signs';
    m.alphaTest = 0.5;
    m.alphaToCoverage = true; // smooth letter edges under MSAA
    const fg = attribute('scol', 'vec3'), bg = attribute('sbg', 'vec3'), info = attribute('sinfo', 'vec4');
    const mode = info.x, chan = info.y, glow = info.z, flick = info.w;
    const is = (k) => abs(mode.sub(k)).lessThan(0.5);
    const pickCh = (s) => select(chan.lessThan(0.5), s.r, select(chan.lessThan(1.5), s.g, s.b));
    const sharp = pickCh(tex(atlas.texture, uv()));
    const blurH = pickCh(tex(atlas.texture, uv()).bias(3.5));
    const blurN = pickCh(tex(atlas.texture, uv()).level(2.5));
    const m0 = smoothstep(0.32, 0.62, sharp);
    const k = smoothstep(0.03, 0.14, nightNode());
    const cut = is(1).or(is(2)).or(is(4));
    const bgLum = dot(bg, vec3(0.3, 0.55, 0.15));
    const blink = mix(float(1), step(0.12, fract(sin(floor(time.mul(6).add(flick.mul(91))).mul(12.9898)).mul(43758.5453))).mul(0.8).add(0.2), step(0.01, flick));
    m.colorNode = select(is(0), mix(bg, fg, m0), select(is(3).or(is(5)), bg, select(is(4), mix(fg, vec3(1, 1, 1), 0.55).mul(0.55), fg)));
    m.opacityNode = select(cut, m0, float(1));
    m.roughnessNode = select(is(0), float(0.32), select(is(4), float(0.15), float(0.55)));
    m.metalnessNode = select(is(1).or(is(2)), float(0.3), float(0.04));
    const face = mix(bg.mul(mix(float(0.1), float(0.85), smoothstep(0.35, 0.7, bgLum))), fg, m0);
    const neonK = mix(float(0.45), float(1), k);
    m.emissiveNode = select(is(0), face.mul(k),
      select(is(1), fg.mul(k),
        select(is(3), fg.mul(select(chan.greaterThan(0.5), blurN.mul(blurN).mul(0.8), smoothstep(0.02, 0.35, blurH).mul(max(blurH, sharp.mul(0.3))))).mul(k).mul(blink),
          select(is(4), fg.mul(neonK).mul(blink).mul(2.2),
            select(is(5), bg.mul(k), vec3(0, 0, 0)))))).mul(glow);
    signMat = m;
    return m;
  }
  const m = new THREE.MeshStandardMaterial({ map: atlas.texture, roughness: 0.5, metalness: 0.05, alphaTest: 0.5, name: 'shop signs' });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uNight;
    shader.uniforms.uShopTime = glslTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 scol;\nattribute vec3 sbg;\nattribute vec4 sinfo;\nvarying vec3 vScol;\nvarying vec3 vSbg;\nvarying vec4 vSinfo;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvScol = scol; vSbg = sbg; vSinfo = sinfo;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nuniform float uShopTime;\nvarying vec3 vScol;\nvarying vec3 vSbg;\nvarying vec4 vSinfo;\nvec3 sEmis;\nfloat sRough;')
      .replace('#include <map_fragment>', `
        {
          float mode = vSinfo.x, chan = vSinfo.y;
          vec3 s = texture2D(map, vMapUv).rgb, sb = chan > 0.5 ? textureLod(map, vMapUv, 2.5).rgb : texture2D(map, vMapUv, 3.5).rgb;
          float sharp = chan < 0.5 ? s.r : chan < 1.5 ? s.g : s.b;
          float blur = chan < 0.5 ? sb.r : chan < 1.5 ? sb.g : sb.b;
          float m0 = smoothstep(0.32, 0.62, sharp);
          float k = smoothstep(0.03, 0.14, uNight);
          bool cut = abs(mode - 1.0) < 0.5 || abs(mode - 2.0) < 0.5 || abs(mode - 4.0) < 0.5;
          float blink = vSinfo.w > 0.01 ? 0.2 + 0.8 * step(0.12, fract(sin(floor(uShopTime * 6.0 + vSinfo.w * 91.0) * 12.9898) * 43758.5453)) : 1.0;
          float bgLum = dot(vSbg, vec3(0.3, 0.55, 0.15));
          vec3 c = abs(mode) < 0.5 ? mix(vSbg, vScol, m0) : (abs(mode - 3.0) < 0.5 || abs(mode - 5.0) < 0.5) ? vSbg : abs(mode - 4.0) < 0.5 ? mix(vScol, vec3(1.0), 0.55) * 0.55 : vScol;
          diffuseColor.rgb = c;
          diffuseColor.a = cut ? m0 : 1.0;
          vec3 face = mix(vSbg * mix(0.1, 0.85, smoothstep(0.35, 0.7, bgLum)), vScol, m0);
          sEmis = abs(mode) < 0.5 ? face * k : abs(mode - 1.0) < 0.5 ? vScol * k : abs(mode - 3.0) < 0.5 ? vScol * (chan > 0.5 ? blur * blur * 0.8 : smoothstep(0.02, 0.35, blur) * max(blur, sharp * 0.3)) * k * blink
            : abs(mode - 4.0) < 0.5 ? vScol * mix(0.45, 1.0, k) * blink * 2.2 : abs(mode - 5.0) < 0.5 ? vSbg * k : vec3(0.0);
          sEmis *= vSinfo.z;
          sRough = abs(mode) < 0.5 ? 0.32 : abs(mode - 4.0) < 0.5 ? 0.15 : 0.55;
        }`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = sRough;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += sEmis;');
  };
  m.customProgramCacheKey = () => 'shop-signs-v2';
  signMat = m;
  return m;
}
