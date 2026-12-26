// Wear on a city's streets, as decals: one atlas (colour + roughness, drawn on canvases), one mesh of flat
// quads over the roads and sidewalks (street-kit.js buildRoadDetails adds it to its meshes, so city.js
// makes it wet and destruct-pits.js cuts it at the pits).
//
//   roads      large tone variation (darker fresh and paler dusty asphalt), wheel-path tyre polish and the
//              oil line down every lane (heavier before the stop bars), sealed cracks (transverse ones
//              across the lanes, longitudinal ones along the joints, now and then alligator cracking),
//              saw-cut utility patches, cold-patched potholes, skid marks, manhole and valve covers, storm
//              drain grates at the corners, grit and leaves along the gutters
//   sidewalks  stains, gum, leaves, tree grates under the street trees, tactile warning pads at every
//              crossing, steel cellar doors and vault covers, concrete driveway aprons at loading doors
//
// Everything is seeded (noise.js mulberry32 on e.seed), never the city's shared stream. Browser only for the
// textures (in Node the material has no maps).

import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { CURB_H, PARKING_W, SIDEWALK_W } from './city-layout.js';
import { blockSides } from './city-props.js';
import { buildingPlan, planOpenings } from './facade-plan.js';
import { crisp } from './realism.js';

// ---- decals ---------------------------------------------------------------------------------------

/** Flat quads: position, normal, uv (atlas), color (rgba). */
export class Decals {
  constructor() {
    this.pos = [];
    this.uv = [];
    this.col = [];
    this.n = 0;
  }

  /**
   * A quad centered at (x, z), height y: `l` long along direction A = (ax, az) (the cell's v, "up"
   * of text and arrows) and `w` wide across it (the cell's u runs toward the right of someone
   * moving along A). cell [u0, v0, u1, v1], color [r, g, b, a].
   */
  quad(x, y, z, ax, az, w, l, cell, color) {
    const rx = -az, rz = ax; // the right of travel along A
    const [u0, v0, u1, v1] = cell;
    for (const [s, t, u, v] of [[-1, -1, u0, v0], [1, -1, u1, v0], [1, 1, u1, v1], [-1, 1, u0, v1]]) {
      this.pos.push(x + rx * s * w * 0.5 + ax * t * l * 0.5, y, z + rz * s * w * 0.5 + az * t * l * 0.5);
      this.uv.push(u, v);
      this.col.push(color[0], color[1], color[2], color[3]);
    }
    this.n += 4;
  }

  /** A long strip from (x0, z0) to (x1, z1), w wide, in pieces of at most `piece` m on the cell. */
  strip(x0, z0, x1, z1, y, w, cell, color, piece = 4, rand = null, share = 0.5) {
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 0.05) return;
    const ax = (x1 - x0) / len, az = (z1 - z0) / len;
    const k = Math.max(1, Math.round(len / piece));
    const pl = len / k;
    for (let i = 0; i < k; i++) {
      // A different stretch of the cell each piece, so the wear does not repeat.
      let c = cell;
      if (rand) {
        const f = rand() * (1 - share), dv = cell[3] - cell[1];
        c = [cell[0], cell[1] + dv * f, cell[2], cell[1] + dv * (f + share)];
        if (rand() < 0.5) c = [c[2], c[1], c[0], c[3]];
      }
      this.quad(x0 + ax * pl * (i + 0.5), y, z0 + az * pl * (i + 0.5), ax, az, w, pl, c, color);
    }
  }

  /**
   * A grid of quads over a rectangle (corner (x0, z0), `l` along A = (ax, az), `w` to its right), every
   * vertex coloured by col(x, z) -> [r, g, b, a], all sampling one texel (uv) of the atlas.
   */
  grid(x0, z0, ax, az, l, w, step, y, uv, col) {
    const rx = -az, rz = ax;
    const nu = Math.max(1, Math.round(l / step)), nv = Math.max(1, Math.round(w / step));
    const P = (i, j) => [x0 + ax * (l * i) / nu + rx * (w * j) / nv, z0 + az * (l * i) / nu + rz * (w * j) / nv];
    const C = [];
    for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) C.push(col(...P(i, j)));
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        for (const [di, dj] of [[0, 0], [0, 1], [1, 1], [1, 0]]) {
          const [x, z] = P(i + di, j + dj), c = C[(i + di) * (nv + 1) + j + dj];
          this.pos.push(x, y, z);
          this.uv.push(uv[0], uv[1]);
          this.col.push(c[0], c[1], c[2], c[3]);
        }
        this.n += 4;
      }
    }
  }

  /** Appends another set's quads after these (drawn over them: one mesh draws its quads in order). */
  append(o) {
    for (const k of ['pos', 'uv', 'col']) for (let i = 0; i < o[k].length; i++) this[k].push(o[k][i]);
    this.n += o.n;
    return this;
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(this.n * 3).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 4));
    const q = this.n / 4;
    const idx = this.n > 65535 ? new Uint32Array(q * 6) : new Uint16Array(q * 6);
    for (let i = 0; i < q; i++) idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    return g;
  }
}

// ---- the atlas --------------------------------------------------------------------------------------

const AW = 2048, AH = 2048;
const R = (x0, y0, x1, y1, px = 3) => [(x0 + px) / AW, 1 - (y1 - px) / AH, (x1 - px) / AW, 1 - (y0 + px) / AH];
const small = (c, r) => R(1024 + c * 256, 1024 + r * 256, 1280 + c * 256, 1280 + r * 256);
export const WEAR = {
  patch: [0, 1].map((k) => R(k * 512, 0, k * 512 + 512, 512)),
  coldPatch: R(1024, 0, 1536, 512),
  alligator: [R(1536, 0, 2048, 512), R(0, 512, 512, 1024)],
  blotDark: R(512, 512, 1024, 1024),
  blotLight: R(1024, 512, 1536, 1024),
  blotRing: R(1536, 512, 2048, 1024),
  tyre: R(0, 1024, 128, 2048, 2),
  oil: R(128, 1024, 256, 2048, 2),
  seal: [R(256, 1024, 320, 2048, 2), R(320, 1024, 384, 2048, 2)],
  hair: R(384, 1024, 448, 2048, 2),
  gutter: R(448, 1024, 704, 2048, 2),
  debris: R(704, 1024, 768, 2048, 2),
  trench: R(768, 1024, 960, 2048, 2),
  skid: R(960, 1024, 1024, 2048, 2),
  manhole: small(0, 0),
  manholePatch: small(1, 0),
  drain: small(2, 0),
  vault: small(3, 0),
  oilSpot: [small(0, 1), small(1, 1)],
  pothole: small(2, 1),
  gum: small(3, 1),
  stain: small(0, 2),
  rust: small(1, 2),
  grate: small(2, 2),
  tactile: small(3, 2),
  cellar: small(0, 3),
  slab: small(1, 3),
  leaves: small(2, 3),
  valve: small(3, 3),
  white: [2033 / AW, 1 - 15 / AH],
};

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
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

let atlas; // { map, rough } | null
/** The wear atlas: { map (sRGB, alpha = coverage), rough (G = roughness) }, null without a document. */
export function wearAtlas() {
  if (atlas !== undefined) return atlas;
  if (typeof document === 'undefined') return (atlas = null);
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = AW;
    c.height = AH;
    return c;
  };
  const cc = mk(), rc = mk();
  const g = cc.getContext('2d', { willReadFrequently: true });
  const r2 = rc.getContext('2d', { willReadFrequently: true });
  r2.fillStyle = 'rgb(0,217,0)';
  r2.fillRect(0, 0, AW, AH);
  const rand = mulberry32(4711);
  const n1 = noise2(3), n2 = noise2(17), n3 = noise2(29), n4 = noise2(43);
  const fbm = (x, y) => 0.5 * n1(x, y) + 0.27 * n2(x * 2.03, y * 2.03) + 0.15 * n3(x * 4.1, y * 4.1) + 0.08 * n4(x * 8.3, y * 8.3);
  const rough = (x, y, w, h, v) => {
    r2.fillStyle = `rgb(0,${Math.round(v * 255)},0)`;
    r2.fillRect(x, y, w, h);
  };
  /** Per pixel over a region: fn(i, j) -> [r, g, b, a(0..1)] or null (transparent). */
  const pixels = (x0, y0, w, h, fn) => {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const p = fn(i, j);
        if (!p) continue;
        const k = (j * w + i) * 4;
        d[k] = p[0];
        d[k + 1] = p[1];
        d[k + 2] = p[2];
        d[k + 3] = Math.max(0, Math.min(255, Math.round(p[3] * 255)));
      }
    }
    g.putImageData(img, x0, y0);
  };
  /** Adds grain to what is drawn in a region (alpha kept). */
  const grain = (x0, y0, w, h, amp, scale = 1.6) => {
    const img = g.getImageData(x0, y0, w, h);
    const d = img.data;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const k = (j * w + i) * 4;
        if (!d[k + 3]) continue;
        const v = (n3((x0 + i) / scale, (y0 + j) / scale) - 0.5) * amp + (n1((x0 + i) / 9, (y0 + j) / 9) - 0.5) * amp * 0.8;
        d[k] = Math.max(0, d[k] + v);
        d[k + 1] = Math.max(0, d[k + 1] + v);
        d[k + 2] = Math.max(0, d[k + 2] + v);
      }
    }
    g.putImageData(img, x0, y0);
  };
  /** A sealed crack: a wandering tar band (overband wider and fainter), optional branches. */
  const sealCrack = (pts, w, alpha = 0.9, over = 2.2) => {
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const [lw, a] of [[w * over, alpha * 0.38], [w, alpha]]) {
      g.strokeStyle = `rgba(9,9,10,${a})`;
      g.lineWidth = lw;
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.stroke();
    }
  };
  const walk = (x, y, a, steps, step, turn, bounds) => {
    const pts = [[x, y]];
    for (let s = 0; s < steps; s++) {
      a += (rand() - 0.5) * turn;
      x += Math.cos(a) * step;
      y += Math.sin(a) * step;
      if (bounds) {
        x = Math.min(bounds[2], Math.max(bounds[0], x));
        y = Math.min(bounds[3], Math.max(bounds[1], y));
      }
      pts.push([x, y]);
    }
    return pts;
  };
  const hairline = (pts, w = 1.4, a = 0.75) => {
    g.strokeStyle = `rgba(6,6,6,${a})`;
    g.lineWidth = w;
    g.lineCap = 'round';
    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.stroke();
  };

  // Saw-cut utility patches (512 cells): 0 new, dark and tight; 1 old, greyer, cracked at a joint.
  for (const k of [0, 1]) {
    const x0 = k * 512, y0 = 0;
    const ins = 26 + k * 10;
    const jit = (v) => v + (rand() - 0.5) * 2.2;
    const poly = [[x0 + ins, y0 + ins], [x0 + 512 - ins, y0 + ins + 3], [x0 + 512 - ins - 2, y0 + 512 - ins], [x0 + ins + 1, y0 + 512 - ins - 2]];
    g.beginPath();
    poly.forEach((p, i) => (i ? g.lineTo(jit(p[0]), jit(p[1])) : g.moveTo(p[0], p[1])));
    g.closePath();
    g.fillStyle = k ? 'rgba(78,76,73,0.8)' : 'rgba(30,30,32,0.94)';
    g.fill();
    grain(x0, y0, 512, 512, k ? 34 : 26, 1.3);
    // Aggregate speckle.
    for (let s = 0; s < (k ? 900 : 500); s++) {
      const x = x0 + ins + rand() * (512 - 2 * ins), y = y0 + ins + rand() * (512 - 2 * ins);
      const l = 60 + rand() * (k ? 90 : 50);
      g.fillStyle = `rgba(${l},${l},${l - 3},${0.35 + rand() * 0.4})`;
      g.fillRect(x, y, 1 + rand() * 2, 1 + rand() * 2);
    }
    if (k) {
      for (let c = 0; c < 3; c++) hairline(walk(x0 + ins + rand() * 400, y0 + ins + 20 + rand() * 400, rand() * 6, 30, 6, 0.8, [x0 + ins, y0 + ins, x0 + 512 - ins, y0 + 512 - ins]), 1.6, 0.6);
    }
    // The sealed saw cut all round.
    sealCrack([...poly, poly[0]].map((p) => [jit(p[0]), jit(p[1])]), k ? 5 : 7, k ? 0.75 : 0.92, 2.4);
    rough(x0, y0, 512, 512, k ? 0.86 : 0.74);
  }
  // Cold-patched potholes: lumpy dark blobs.
  {
    const x0 = 1024, y0 = 0;
    const blobs = [[170, 200, 110], [330, 300, 80], [250, 380, 60], [380, 150, 55]];
    pixels(x0, y0, 512, 512, (i, j) => {
      let m = 0;
      for (const [bx, by, br] of blobs) {
        const d = Math.hypot(i - bx, j - by) / br;
        m = Math.max(m, 1 - d + (fbm(i / 40, j / 40) - 0.5) * 0.9);
      }
      if (m <= 0) return null;
      const a = smooth(0, 0.12, m);
      const v = 26 + (n3(i / 2.2, j / 2.2) - 0.5) * 22 + (n2(i / 12, j / 12) - 0.5) * 18 + (m < 0.15 ? 18 : 0);
      return [v, v, v + 2, a * 0.95];
    });
    rough(x0, y0, 512, 512, 0.9);
  }
  // Alligator (fatigue) cracking: a net of short cracks over a darkened, stained area.
  const alligator = (x0, y0, seed) => {
    const nn = noise2(seed);
    pixels(x0, y0, 512, 512, (i, j) => {
      const d = Math.hypot(i - 256, (j - 256) * 1.4) / 220 + (nn(i / 50, j / 50) - 0.5) * 0.6;
      const a = 1 - smooth(0.55, 1, d);
      if (a <= 0) return null;
      const v = 24 + (n3(i / 2, j / 2) - 0.5) * 18;
      return [v, v, v + 1, a * 0.32];
    });
    // Points on a jittered grid inside the mask, each joined to its right and lower neighbours.
    const N = 13, cell = 512 / N, P = [];
    for (let a = 0; a <= N; a++) for (let b = 0; b <= N; b++) P.push([x0 + a * cell + (rand() - 0.5) * cell * 0.8, y0 + b * cell + (rand() - 0.5) * cell * 0.8]);
    const inside = (p) => Math.hypot(p[0] - x0 - 256, (p[1] - y0 - 256) * 1.4) / 220 + (nn((p[0] - x0) / 50, (p[1] - y0) / 50) - 0.5) * 0.6 < 0.82;
    for (let a = 0; a <= N; a++) {
      for (let b = 0; b <= N; b++) {
        const p = P[a * (N + 1) + b];
        if (!inside(p)) continue;
        for (const q of [a < N ? P[(a + 1) * (N + 1) + b] : null, b < N ? P[a * (N + 1) + b + 1] : null]) {
          if (!q || !inside(q) || rand() < 0.12) continue;
          const mid = [(p[0] + q[0]) / 2 + (rand() - 0.5) * 8, (p[1] + q[1]) / 2 + (rand() - 0.5) * 8];
          hairline([p, mid, q], 1.6 + rand() * 1.4, 0.55 + rand() * 0.3);
        }
      }
    }
    rough(x0, y0, 512, 512, 0.9);
  };
  alligator(1536, 0, 51);
  g.fillStyle = '#ffffff';
  g.fillRect(2020, 2, 26, 26);
  rough(2020, 2, 26, 26, 0.9);
  alligator(0, 512, 77);
  // Big soft blots: darker (fresh, oily) and paler (dusty, sun-bleached), and a dried water mark.
  const blot = (x0, y0, seed, col, amax, ring = false) => {
    const nn = noise2(seed), mm = noise2(seed + 5);
    pixels(x0, y0, 512, 512, (i, j) => {
      const r = Math.hypot(i - 256, j - 256) / 250;
      const f = 0.6 * nn(i / 90, j / 90) + 0.4 * mm(i / 30, j / 30);
      let a = smooth(0.35, 0.7, f) * (1 - smooth(0.55, 1, r + (f - 0.5) * 0.3));
      if (ring) a = Math.max(0, 1 - Math.abs(r + (f - 0.5) * 0.35 - 0.62) / 0.07) * 0.8 + a * 0.25;
      if (a <= 0.003) return null;
      const v = (n3(i / 1.8, j / 1.8) - 0.5) * 14;
      return [col[0] + v, col[1] + v, col[2] + v, a * amax];
    });
  };
  blot(512, 512, 11, [16, 16, 18], 1);
  rough(512, 512, 512, 512, 0.62);
  blot(1024, 512, 23, [150, 145, 136], 1);
  rough(1024, 512, 512, 512, 0.95);
  blot(1536, 512, 37, [128, 124, 116], 1, true);
  rough(1536, 512, 512, 512, 0.95);

  // ---- strips (along v, 1024 px tall) ----
  // Tyre polish: a soft dark band with streaks along it.
  pixels(0, 1024, 128, 1024, (i, j) => {
    const u = (i - 64) / 64;
    const a = (1 - smooth(0.35, 1, Math.abs(u))) * (0.55 + 0.45 * n1(i / 3, j / 70)) * (0.7 + 0.3 * n2(i / 20, j / 140));
    if (a <= 0.01) return null;
    return [104, 102, 98, a];
  });
  rough(0, 1024, 128, 1024, 0.5);
  // The oil line down the middle of a lane: drips and smears.
  pixels(128, 1024, 128, 1024, (i, j) => {
    const u = (i - 64) / 64;
    const dens = 0.55 + 0.45 * n2(3, j / 120);
    const drip = smooth(0.52, 0.8, n3(i / 9, j / 14) * 0.7 + n1(i / 4, j / 5) * 0.3) * dens;
    const smear = (1 - smooth(0.2, 1, Math.abs(u))) * 0.45 * (0.5 + 0.5 * n4(i / 15, j / 60));
    const a = Math.max(drip * (1 - smooth(0.5, 1, Math.abs(u))), smear);
    if (a <= 0.01) return null;
    return [10, 10, 12, Math.min(1, a)];
  });
  rough(128, 1024, 128, 1024, 0.42);
  // Sealed cracks (64 wide): a wavy tar band; the second one with short branches.
  for (const k of [0, 1]) {
    const x0 = 256 + k * 64;
    const pts = [];
    for (let y = 1024; y <= 2048; y += 8) pts.push([x0 + 32 + 14 * (n1(k * 7 + 2, y / 70) - 0.5) + 6 * (n2(k, y / 18) - 0.5), y]);
    sealCrack(pts, 10 + k, 0.92, 2.0);
    if (k) {
      for (let b = 0; b < 9; b++) {
        const at = pts[Math.floor(rand() * pts.length)];
        sealCrack(walk(at[0], at[1], (rand() < 0.5 ? 0 : Math.PI) + (rand() - 0.5) * 1.2, 4, 6, 0.6, [x0 + 3, 1024, x0 + 61, 2048]), 4, 0.8, 1.8);
      }
    }
  }
  rough(256, 1024, 128, 1024, 0.38);
  // Hairline crack (unsealed).
  {
    const pts = [];
    for (let y = 1024; y <= 2048; y += 5) pts.push([416 + 16 * (n3(9, y / 50) - 0.5) + 5 * (n4(3, y / 8) - 0.5), y]);
    hairline(pts, 2.2, 0.8);
    for (let b = 0; b < 12; b++) {
      const at = pts[Math.floor(rand() * pts.length)];
      hairline(walk(at[0], at[1], (rand() < 0.5 ? 0.3 : Math.PI - 0.3) + (rand() - 0.5), 4, 5, 0.9, [386, 1024, 446, 2048]), 1.4, 0.65);
    }
  }
  rough(384, 1024, 64, 1024, 0.9);
  // Gutter: concrete pan with joints every 256 px, dirtier toward the curb (u = 0) and its edges.
  pixels(448, 1024, 256, 1024, (i, j) => {
    let v = 132 + (n1(i / 9 + 50, j / 9) - 0.5) * 30 + (n2(i / 2, j / 2) - 0.5) * 20;
    if (j % 256 < 3) v -= 50;
    v *= 0.78 + 0.22 * n3(i / 40 + 9, j / 60);
    v -= (1 - i / 256) ** 3 * 45 + Math.max(0, 1 - i / 30) * 20;
    const a = Math.min(1, Math.min(i, 255 - i) / 6);
    return [v * 0.98, v * 0.96, v * 0.91, a];
  });
  rough(448, 1024, 256, 1024, 0.9);
  // Grit, sand and leaves along a curb (u = 0 at the curb).
  pixels(704, 1024, 64, 1024, (i, j) => {
    const u = i / 64;
    const sand = (1 - smooth(0.1, 0.9, u + (n1(i / 6, j / 20) - 0.5) * 0.5)) * (0.4 + 0.6 * n2(2, j / 50));
    const spk = n3(i / 1.3, j / 1.3) > 0.72 ? 0.8 : 0;
    const a = Math.max(sand * 0.8, spk * (1 - u) * 0.7);
    if (a < 0.02) return null;
    const v = spk ? 40 + n4(i, j) * 60 : 96 + (n4(i / 2, j / 2) - 0.5) * 30;
    return [v * 1.04, v, v * 0.88, a];
  });
  for (let s = 0; s < 70; s++) {
    const y = 1030 + rand() * 1010, x = 706 + rand() * 30 * rand();
    g.save();
    g.translate(x, y);
    g.rotate(rand() * Math.PI);
    g.fillStyle = ['#6b4a26', '#8a5a22', '#5d4a2a', '#a07a3a', '#d8d4c8'][Math.floor(rand() * 5)];
    g.beginPath();
    g.ellipse(0, 0, 2 + rand() * 4, 1.2 + rand() * 2, 0, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }
  rough(704, 1024, 64, 1024, 0.95);
  // Utility trench: a long dark strip, sealed at its saw-cut edges.
  {
    pixels(768, 1024, 192, 1024, (i, j) => {
      const e0 = 14 + 6 * n1(3, j / 30), e1 = 178 - 6 * n2(11, j / 30);
      if (i < e0 || i > e1) return null;
      const v = 30 + (n3(i / 1.6, j / 1.6) - 0.5) * 22 + (n1(i / 10, j / 10) - 0.5) * 14;
      return [v, v, v + 2, 0.9];
    });
    for (const side of [0, 1]) {
      const pts = [];
      for (let y = 1024; y <= 2048; y += 8) pts.push([side ? 178 - 6 * n2(11, (y - 1024) / 30) + 768 : 768 + 14 + 6 * n1(3, (y - 1024) / 30), y]);
      sealCrack(pts, 5, 0.85, 2);
    }
  }
  rough(768, 1024, 192, 1024, 0.8);
  // Skid mark: one tyre's streak, faint at both ends.
  pixels(960, 1024, 64, 1024, (i, j) => {
    const c = 32 + 6 * (n1(2, j / 90) - 0.5);
    const a = (1 - smooth(8, 22, Math.abs(i - c))) * smooth(0, 180, j) * smooth(1024, 600, j) * (0.6 + 0.4 * n3(i / 2, j / 25));
    return a > 0.01 ? [12, 12, 13, a] : null;
  });
  rough(960, 1024, 64, 1024, 0.55);

  // ---- small cells (256) ----
  const cell = (c, r) => [1024 + c * 256, 1024 + r * 256];
  // Cast-iron covers: rim, a raised pattern, worn bright on top, a little rust.
  const cover = (cx, cy, rad, ring = 0) => {
    if (ring) {
      g.fillStyle = 'rgba(28,28,30,0.92)';
      g.beginPath();
      g.roundRect(cx - ring, cy - ring, ring * 2, ring * 2, 22);
      g.fill();
      sealCrack([[cx - ring, cy - ring + 20], [cx - ring, cy + ring - 20], [cx - ring + 20, cy + ring], [cx + ring - 20, cy + ring], [cx + ring, cy + ring - 20], [cx + ring, cy - ring + 20], [cx + ring - 20, cy - ring], [cx - ring + 20, cy - ring], [cx - ring, cy - ring + 20]], 5, 0.8, 2);
    }
    g.fillStyle = '#3a3a3c';
    g.beginPath();
    g.arc(cx, cy, rad + 9, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#2a2a2c';
    g.beginPath();
    g.arc(cx, cy, rad, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = '#4e4d4b';
    g.lineWidth = 2.5;
    for (const k of [0.92, 0.6, 0.28]) {
      g.beginPath();
      g.arc(cx, cy, rad * k, 0, Math.PI * 2);
      g.stroke();
    }
    g.save();
    g.beginPath();
    g.arc(cx, cy, rad * 0.9, 0, Math.PI * 2);
    g.clip();
    g.lineWidth = 3;
    for (let t = -rad; t < rad; t += 11) {
      g.beginPath();
      g.moveTo(cx + t, cy - rad);
      g.lineTo(cx + t + rad, cy + rad);
      g.moveTo(cx + t + rad, cy - rad);
      g.lineTo(cx + t, cy + rad);
      g.stroke();
    }
    g.restore();
    g.fillStyle = 'rgba(120,70,40,0.35)';
    for (let s = 0; s < 6; s++) {
      g.beginPath();
      g.arc(cx + (rand() - 0.5) * rad * 1.6, cy + (rand() - 0.5) * rad * 1.6, 4 + rand() * 10, 0, Math.PI * 2);
      g.fill();
    }
  };
  {
    const [x, y] = cell(0, 0);
    cover(x + 128, y + 128, 108);
    grain(x, y, 256, 256, 20, 1.2);
    rough(x, y, 256, 256, 0.45);
  }
  {
    const [x, y] = cell(1, 0);
    cover(x + 128, y + 128, 70, 118);
    grain(x, y, 256, 256, 18, 1.2);
    rough(x, y, 256, 256, 0.55);
  }
  // Storm drain: a grate in a frame, slots across it (the long side along the curb: v).
  {
    const [x, y] = cell(2, 0);
    g.fillStyle = '#3b3a38';
    g.fillRect(x + 50, y + 16, 156, 224);
    g.fillStyle = '#070707';
    for (let s = 0; s < 13; s++) g.fillRect(x + 64, y + 30 + s * 16, 128, 9);
    g.fillStyle = '#2c2b2a';
    g.fillRect(x + 124, y + 30, 8, 200);
    g.strokeStyle = 'rgba(110,62,30,0.55)';
    g.lineWidth = 6;
    g.strokeRect(x + 52, y + 18, 152, 220);
    grain(x, y, 256, 256, 22, 1.1);
    rough(x, y, 256, 256, 0.6);
  }
  // Square steel vault cover (diamond plate), four bolts.
  const diamond = (x0, y0, w, h, base) => {
    g.fillStyle = base;
    g.fillRect(x0, y0, w, h);
    g.strokeStyle = 'rgba(150,150,150,0.45)';
    g.lineWidth = 2;
    for (let j = 0; j < h; j += 12) {
      for (let i = ((j / 12) % 2) * 6; i < w; i += 12) {
        g.beginPath();
        g.moveTo(x0 + i, y0 + j);
        g.lineTo(x0 + i + 5, y0 + j + 5);
        g.stroke();
      }
    }
  };
  {
    const [x, y] = cell(3, 0);
    g.fillStyle = '#2b2b2b';
    g.fillRect(x + 20, y + 20, 216, 216);
    diamond(x + 30, y + 30, 196, 196, '#4b4b4a');
    g.fillStyle = '#222';
    for (const [a, b] of [[40, 40], [216, 40], [40, 216], [216, 216]]) (g.beginPath(), g.arc(x + a, y + b, 5, 0, Math.PI * 2), g.fill());
    g.fillStyle = 'rgba(130,70,35,0.4)';
    g.fillRect(x + 30, y + 190, 196, 36);
    grain(x, y, 256, 256, 20, 1.2);
    rough(x, y, 256, 256, 0.5);
  }
  // Oil spots.
  for (const k of [0, 1]) {
    const [x, y] = cell(k, 1);
    for (let s = 0; s < 10 + k * 6; s++) {
      const px = x + 128 + (rand() - 0.5) * 120, py = y + 128 + (rand() - 0.5) * (k ? 160 : 100), rr = 18 + rand() * 50;
      const gr = g.createRadialGradient(px, py, 0, px, py, rr);
      gr.addColorStop(0, `rgba(6,6,8,${0.35 + rand() * 0.3})`);
      gr.addColorStop(0.65, 'rgba(10,10,12,0.15)');
      gr.addColorStop(1, 'rgba(12,12,14,0)');
      g.fillStyle = gr;
      g.fillRect(px - rr, py - rr, rr * 2, rr * 2);
    }
    rough(x, y, 256, 256, 0.35);
  }
  // Pothole: a dark broken hole, crumbled paler edge.
  {
    const [x, y] = cell(2, 1);
    pixels(x, y, 256, 256, (i, j) => {
      const d = Math.hypot(i - 128, (j - 128) * 1.25) / 95 + (fbm(i / 25, j / 25) - 0.5) * 0.7;
      if (d > 1.15) return null;
      if (d > 0.9) {
        const a = (1.15 - d) / 0.25;
        const v = 70 + n3(i / 1.5, j / 1.5) * 50;
        return [v, v, v - 4, a * 0.6 * (n3(i / 1.2, j / 1.2) > 0.45 ? 1 : 0.3)];
      }
      const v = 8 + (n3(i / 2, j / 2) - 0.5) * 12 + (0.9 - d) * 6;
      return [v, v, v + 1, 0.96];
    });
    rough(x, y, 256, 256, 0.75);
  }
  // Gum: grey-black spots of many sizes.
  {
    const [x, y] = cell(3, 1);
    for (let s = 0; s < 70; s++) {
      const l = rand() < 0.75 ? 30 + rand() * 40 : 110 + rand() * 50;
      g.fillStyle = `rgba(${l},${l},${l - 2},${0.55 + rand() * 0.4})`;
      g.beginPath();
      g.ellipse(x + 10 + rand() * 236, y + 10 + rand() * 236, 1.8 + rand() * 3.5, 1.6 + rand() * 3, rand() * 3, 0, Math.PI * 2);
      g.fill();
    }
    rough(x, y, 256, 256, 0.75);
  }
  // A spill (darker rim) and a rust / water stain.
  {
    const [x, y] = cell(0, 2);
    pixels(x, y, 256, 256, (i, j) => {
      const d = Math.hypot(i - 128, j - 128) / 105 + (fbm(i / 30 + 4, j / 30) - 0.5) * 0.8;
      if (d > 1) return null;
      const a = 0.35 + 0.45 * smooth(0.75, 0.95, d) - 0.2 * smooth(0.95, 1, d) * 2;
      return [44, 38, 32, Math.max(0, a)];
    });
    rough(x, y, 256, 256, 0.8);
  }
  {
    const [x, y] = cell(1, 2);
    pixels(x, y, 256, 256, (i, j) => {
      const d = Math.hypot(i - 128, (j - 128) * 0.55) / 110 + (n1(i / 14, j / 40) - 0.5) * 0.6;
      const a = (1 - smooth(0.3, 1, d)) * (0.5 + 0.5 * n2(i / 6, j / 30));
      return a > 0.01 ? [112, 64, 34, a * 0.8] : null;
    });
    rough(x, y, 256, 256, 0.85);
  }
  // Tree grate: square cast iron, concentric rings of slots round the opening, soil inside.
  {
    const [x, y] = cell(2, 2), cx = x + 128, cy = y + 128;
    g.fillStyle = '#2d2c2a';
    g.fillRect(x + 6, y + 6, 244, 244);
    g.fillStyle = '#171513';
    for (let ring = 0; ring < 5; ring++) {
      const r0 = 40 + ring * 17;
      const nSlots = 10 + ring * 6;
      for (let s = 0; s < nSlots; s++) {
        const a0 = (s / nSlots) * Math.PI * 2 + ring * 0.2;
        g.beginPath();
        g.arc(cx, cy, r0 + 8, a0, a0 + (Math.PI * 2) / nSlots - 0.09);
        g.arc(cx, cy, r0, a0 + (Math.PI * 2) / nSlots - 0.09, a0, true);
        g.closePath();
        g.fill();
      }
    }
    for (const [a, b] of [[22, 22], [234, 22], [22, 234], [234, 234]]) {
      g.fillRect(x + a - 9, y + b - 2, 18, 4);
      g.fillRect(x + a - 2, y + b - 9, 4, 18);
    }
    // Soil round the trunk, a few leaves.
    pixels(x + 88, y + 88, 80, 80, (i, j) => {
      const d = Math.hypot(i - 40, j - 40);
      if (d > 36) return null;
      const v = 34 + n3(i / 2, j / 2) * 26;
      return [v * 1.2, v, v * 0.75, 1];
    });
    g.strokeStyle = 'rgba(70,60,50,0.6)';
    g.lineWidth = 3;
    g.strokeRect(x + 6, y + 6, 244, 244);
    grain(x, y, 256, 256, 14, 1.2);
    rough(x, y, 256, 256, 0.6);
  }
  // Tactile warning pad: yellow, truncated domes in a grid.
  {
    const [x, y] = cell(3, 2);
    g.fillStyle = '#c79a1c';
    g.fillRect(x + 4, y + 4, 248, 248);
    for (let j = 0; j < 9; j++) {
      for (let i = 0; i < 9; i++) {
        const px = x + 22 + i * 26.5, py = y + 22 + j * 26.5;
        const gr = g.createRadialGradient(px - 3, py - 3, 1, px, py, 10);
        gr.addColorStop(0, '#f3d56a');
        gr.addColorStop(0.7, '#d4a527');
        gr.addColorStop(1, '#8a6612');
        g.fillStyle = gr;
        g.beginPath();
        g.arc(px, py, 9.5, 0, Math.PI * 2);
        g.fill();
      }
    }
    grain(x, y, 256, 256, 26, 2);
    g.fillStyle = 'rgba(40,35,25,0.18)';
    g.fillRect(x + 4, y + 4, 248, 248);
    rough(x, y, 256, 256, 0.62);
  }
  // Steel cellar doors (two leaves of diamond plate in a frame, hinges).
  {
    const [x, y] = cell(0, 3);
    g.fillStyle = '#303030';
    g.fillRect(x + 8, y + 8, 240, 240);
    diamond(x + 16, y + 16, 108, 224, '#55524e');
    diamond(x + 132, y + 16, 108, 224, '#4e4c49');
    g.fillStyle = '#222';
    for (const b of [50, 128, 206]) (g.fillRect(x + 16, y + b, 12, 8), g.fillRect(x + 228, y + b, 12, 8));
    g.fillStyle = 'rgba(125,68,32,0.45)';
    g.fillRect(x + 16, y + 200, 224, 40);
    grain(x, y, 256, 256, 22, 1.2);
    rough(x, y, 256, 256, 0.45);
  }
  // Concrete slab (driveway aprons): paler concrete, broom finish, a joint, stains.
  {
    const [x, y] = cell(1, 3);
    pixels(x, y, 256, 256, (i, j) => {
      let v = 150 + (n1(i / 14, j / 14) - 0.5) * 22 + (n2(i / 1.2, j / 9) - 0.5) * 16;
      if (Math.abs(j - 128) < 2 || i < 3 || i > 252) v -= 55;
      v -= smooth(0.6, 0.9, n4(i / 40, j / 40)) * 30;
      return [v, v * 0.985, v * 0.95, 1];
    });
    rough(x, y, 256, 256, 0.9);
  }
  // Leaves and litter (bits only).
  {
    const [x, y] = cell(2, 3);
    for (let s = 0; s < 60; s++) {
      g.save();
      g.translate(x + 12 + rand() * 232, y + 12 + rand() * 232);
      g.rotate(rand() * Math.PI);
      const k = rand();
      if (k < 0.75) {
        g.fillStyle = ['#7a5526', '#946222', '#5e4524', '#a8812f', '#6c6a2a'][Math.floor(rand() * 5)];
        g.beginPath();
        g.ellipse(0, 0, 5 + rand() * 6, 2.5 + rand() * 3, 0, 0, Math.PI * 2);
        g.fill();
      } else if (k < 0.9) {
        g.fillStyle = '#e8e4d8';
        g.fillRect(-1.5, -5, 3, 10);
        g.fillStyle = '#c87a32';
        g.fillRect(-1.5, 3, 3, 3);
      } else {
        g.fillStyle = ['#e9e6df', '#cfd8dc', '#d8c9a8'][Math.floor(rand() * 3)];
        g.fillRect(-6, -4, 12, 8);
      }
      g.restore();
    }
    rough(x, y, 256, 256, 0.9);
  }
  // Valve box / small round utility cover.
  {
    const [x, y] = cell(3, 3);
    cover(x + 128, y + 128, 50);
    g.fillStyle = '#d8d0b8';
    g.font = 'bold 22px Arial';
    g.textAlign = 'center';
    g.fillText('WATER', x + 128, y + 136);
    grain(x, y, 256, 256, 18, 1.2);
    rough(x, y, 256, 256, 0.5);
  }

  const tex = (c, srgb) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    crisp(t);
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    return t;
  };
  return (atlas = { map: tex(cc, true), rough: tex(rc, false) });
}

/** The material of the wear decals (one draw for all of them). */
export function wearMaterial() {
  const a = wearAtlas();
  const m = new THREE.MeshStandardMaterial({
    map: a?.map ?? null, roughnessMap: a?.rough ?? null, roughness: 1, metalness: 0, color: '#ffffff', vertexColors: true,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  m.name = 'street wear';
  return m;
}

// ---- placement ------------------------------------------------------------------------------------

// The age tone's grid (m): its finest noise is 4.5 m across, so 4 m cells keep its look at a quarter of the
// vertices of the 2 m grid it was (the blots, tracks and patches above it carry the fine wear).
const AGE_STEP = 4;
const W1 = [1, 1, 1, 1];
const A = (a) => [1, 1, 1, a];

/**
 * The wear decals of a realistic city: a Decals in drawing order. extra.trees, extra.lamps: the street
 * trees and lamps (city-props.js placements, y above the base), for grates and stains.
 */
export function streetWear({ e, L, y0, props }) {
  const rand = mulberry32(((e.seed ?? 7) * 2246822519 + 0x77ea5) >>> 0);
  const { bs, rw } = L;
  const h = rw / 2;
  const parking = h > PARKING_W + 2;
  const edge = parking ? h - PARKING_W : h - 0.4;
  const off = parking ? edge / 2 : h / 2;
  const yR = y0 + 0.023, yW = y0 + CURB_H + 0.004;
  const nx = L.roadsX.length, nz = L.roadsZ.length;
  // Layers, drawn in this order.
  const n1 = noise2(101), n2 = noise2(202), n3 = noise2(303);
  /** The age of the asphalt at (x, z): pale dust where it is old, dark where it was repaved. */
  const ageTone = (x, z) => {
    const old = 0.45 * n1(x / 38, z / 38) + 0.3 * n2(x / 13, z / 13) + 0.25 * n3(x / 4.5 + 3, z / 4.5);
    const fresh = n3(x / 55 + 7, z / 55);
    if (fresh > 0.68) return [0.05, 0.05, 0.055, 0.45 * smooth(0.68, 0.8, fresh)];
    return [0.42, 0.41, 0.385, 0.13 + 0.3 * smooth(0.25, 0.85, old)];
  };
  const gutterless = new Decals();
  const tone = new Decals(), gutters = new Decals(), tracks = new Decals(), patches = new Decals(), cracks = new Decals(), covers = new Decals();
  const walkBase = new Decals(), walkDirt = new Decals(), walkTop = new Decals();
  const rr = (a, b) => a + rand() * (b - a);
  const pick = (list) => list[Math.floor(rand() * list.length)];

  /** One road segment between two intersections (as street-kit.js buildRoadDetails walks them). */
  const segment = (sx, sz, ax, az, aStop, bStop) => {
    const rx = -az, rz = ax;
    const P = (s, t) => [sx + ax * s + rx * t, sz + az * s + rz * t];
    const age = rand(); // 0 fresh .. 1 tired road
    // The road's age, smooth over tens of meters: paler, dusty, sun-bleached asphalt and darker fresh stretches.
    const [gx, gz] = P(0, -h);
    gutterless.grid(gx, gz, ax, az, bs, rw, AGE_STEP, yR - 0.0004, WEAR.white, ageTone);
    // Tone: big dark and pale blots over the whole roadway.
    const nb = 8 + Math.floor(rand() * 7);
    for (let k = 0; k < nb; k++) {
      const [x, z] = P(rr(4, bs - 4), rr(-h + 1, h - 1));
      const a = rand() * Math.PI, s = rr(6, 16);
      const dark = rand() < 0.55;
      tone.quad(x, yR, z, Math.sin(a), Math.cos(a), s * rr(0.6, 1), s, dark ? WEAR.blotDark : WEAR.blotLight, A(dark ? rr(0.3, 0.55) : rr(0.25, 0.45 + age * 0.2)));
    }
    if (rand() < 0.35) {
      const [x, z] = P(rr(10, bs - 10), (rand() < 0.5 ? -1 : 1) * (h - rr(1.2, 2.2)));
      tone.quad(x, yR, z, ax, az, rr(2.5, 4), rr(4, 8), WEAR.blotRing, A(rr(0.2, 0.4)));
    }
    // Per direction: tyre polish in the two wheel paths, the oil line between them, heavier before the stop bar.
    for (const dir of [1, -1]) {
      const stops = dir > 0 ? bStop : aStop;
      const t0 = dir * off;
      const s0 = 4, s1 = bs - 4;
      for (const wp of [-0.85, 0.85]) {
        const [x0, z0] = P(s0, t0 + wp), [x1, z1] = P(s1, t0 + wp);
        tracks.strip(x0, z0, x1, z1, yR, 0.75, WEAR.tyre, A(rr(0.22, 0.38)), 7, rand);
      }
      const [ox0, oz0] = P(s0, t0 + rr(-0.15, 0.15)), [ox1, oz1] = P(s1, t0 + rr(-0.15, 0.15));
      tracks.strip(ox0, oz0, ox1, oz1, yR, 0.9, WEAR.oil, A(rr(0.4, 0.65)), 6, rand);
      if (stops) {
        // The last 25 m before the stop bar: more polish, more oil.
        const sa = dir > 0 ? bs - 30 : 6, sb = dir > 0 ? bs - 6 : 30;
        const [qx0, qz0] = P(sa, t0), [qx1, qz1] = P(sb, t0);
        tracks.strip(qx0, qz0, qx1, qz1, yR, 1.4, WEAR.oil, A(rr(0.35, 0.55)), 6, rand);
        for (const wp of [-0.85, 0.85]) {
          const [x0, z0] = P(sa, t0 + wp), [x1, z1] = P(sb, t0 + wp);
          tracks.strip(x0, z0, x1, z1, yR, 0.8, WEAR.tyre, A(rr(0.1, 0.18)), 6, rand);
        }
      }
      // Parking lane: tyre marks by the curb, stained where cars stand.
      if (parking) {
        const tp = dir * (h - PARKING_W / 2);
        const [x0, z0] = P(8, tp + dir * 0.7), [x1, z1] = P(bs - 8, tp + dir * 0.7);
        tracks.strip(x0, z0, x1, z1, yR, 0.6, WEAR.tyre, A(rr(0.12, 0.2)), 7, rand);
        for (let s = 9; s < bs - 9; s += rr(5, 9)) {
          const [x, z] = P(s, tp + rr(-0.4, 0.4));
          tracks.quad(x, yR, z, ax, az, rr(1.2, 2), rr(1.6, 3), pick(WEAR.oilSpot), A(rr(0.25, 0.55)));
        }
      }
      // Grit along the gutter (u = 0 at the curb), with gaps.
      for (let s = 2; s < bs - 2; ) {
        const len = rr(6, 22);
        if (rand() < 0.75) {
          const t = dir * (h - 0.19);
          const [x0, z0] = P(s, t), [x1, z1] = P(Math.min(bs - 2, s + len), t);
          // u runs to the right of travel: on the +t side the curb is on the right (u = 1): flip by direction.
          tracks.strip(dir > 0 ? x1 : x0, dir > 0 ? z1 : z0, dir > 0 ? x0 : x1, dir > 0 ? z0 : z1, yR + 0.0004, 0.34, WEAR.debris, A(rr(0.5, 0.9)), 5, rand);
        }
        s += len + rr(2, 10);
      }
    }
    // Patches and a trench now and then; alligator cracking in a wheel path on tired roads.
    const np = 1 + Math.floor(rand() * (2 + age * 3));
    for (let k = 0; k < np; k++) {
      const [x, z] = P(rr(8, bs - 8), rr(-h + 2, h - 2));
      const along = rand() < 0.6;
      patches.quad(x, yR, z, along ? ax : rx, along ? az : rz, rr(1.4, 3.2), rr(1.8, 5.5), pick(WEAR.patch), A(rr(0.5, 0.8)));
    }
    if (rand() < 0.15 + age * 0.15) {
      const t = (rand() < 0.5 ? -1 : 1) * (off + rr(-0.8, 0.8));
      const s0 = rr(6, bs * 0.4), len = rr(14, 40);
      const [x0, z0] = P(s0, t), [x1, z1] = P(Math.min(bs - 6, s0 + len), t);
      patches.strip(x0, z0, x1, z1, yR, rr(0.8, 1.2), WEAR.trench, W1, 12, rand);
    }
    for (let k = rand() < age * 0.9 ? 1 + Math.floor(rand() * 2) : 0; k > 0; k--) {
      const dir = rand() < 0.5 ? 1 : -1;
      const [x, z] = P(rr(10, bs - 10), dir * (off + pick([-0.85, 0.85])));
      patches.quad(x, yR, z, ax, az, rr(1.6, 2.6), rr(2.5, 5), pick(WEAR.alligator), A(rr(0.75, 1)));
    }
    for (let k = Math.floor(rand() * (1 + age * 3)); k > 0; k--) {
      const [x, z] = P(rr(6, bs - 6), (rand() < 0.5 ? -1 : 1) * (off + pick([-0.85, 0.85])));
      const a = rand() * 3;
      patches.quad(x, yR, z, Math.sin(a), Math.cos(a), rr(0.5, 1.1), rr(0.5, 1.1), rand() < 0.6 ? WEAR.coldPatch : WEAR.pothole, A(rr(0.85, 1)));
    }
    // Sealed cracks: transverse ones across a lane or the road, longitudinal ones on the joints, a few
    // wandering; hairlines on tired roads.
    for (let s = rr(2, 8); s < bs - 4; s += rr(3.5, 11) * (1.25 - age * 0.5)) {
      const full = rand() < 0.4;
      const tA = full ? -h + 0.6 : (rand() < 0.5 ? -edge : 0.1), tB = full ? h - 0.6 : tA + edge - 0.2;
      const skew = rr(-0.6, 0.6);
      const [x0, z0] = P(s - skew, tA), [x1, z1] = P(s + skew, tB);
      cracks.strip(x0, z0, x1, z1, yR, 0.34, pick(WEAR.seal), A(rr(0.7, 0.95)), 3, rand, 0.3);
    }
    for (const t of [-0.45, 0.45, -edge + 0.15, edge - 0.15]) {
      if (rand() > 0.6 + age * 0.35) continue;
      const s0 = rr(3, bs * 0.5), len = rr(15, 60);
      const [x0, z0] = P(s0, t + rr(-0.1, 0.1)), [x1, z1] = P(Math.min(bs - 3, s0 + len), t + rr(-0.2, 0.2));
      cracks.strip(x0, z0, x1, z1, yR, 0.34, pick(WEAR.seal), A(rr(0.65, 0.92)), 5, rand);
    }
    for (let k = 3 + Math.floor(rand() * 6); k > 0; k--) {
      const [x, z] = P(rr(4, bs - 4), rr(-h + 1, h - 1));
      const a = rand() * Math.PI;
      cracks.strip(x, z, x + Math.sin(a) * rr(3, 9), z + Math.cos(a) * rr(3, 9), yR, 0.3, pick(WEAR.seal), A(rr(0.65, 0.9)), 3, rand, 0.3);
    }
    for (let k = 2 + Math.floor(rand() * (2 + age * 8)); k > 0; k--) {
      const [x, z] = P(rr(4, bs - 4), rr(-h + 1, h - 1));
      const a = rand() * Math.PI;
      cracks.strip(x, z, x + Math.sin(a) * rr(2, 6), z + Math.cos(a) * rr(2, 6), yR, 0.2, WEAR.hair, A(rr(0.55, 0.85)), 3, rand, 0.3);
    }
    if (rand() < 0.12) {
      const dir = rand() < 0.5 ? 1 : -1;
      const sa = dir > 0 ? rr(bs - 40, bs - 20) : rr(20, 40), len = rr(8, 16) * dir;
      for (const wp of [-0.78, 0.78]) {
        const [x0, z0] = P(sa, dir * off + wp), [x1, z1] = P(sa + len, dir * off + wp + rr(-0.2, 0.2));
        cracks.strip(x0, z0, x1, z1, yR, 0.3, WEAR.skid, A(rr(0.45, 0.75)), 40);
      }
    }
    // Covers: a manhole or two in the lanes (with a patched ring now and then), valve boxes; storm
    // drains in the gutters near both corners.
    for (let k = rand() < 0.7 ? 1 + Math.floor(rand() * 2) : 0; k > 0; k--) {
      const [x, z] = P(rr(10, bs - 10), (rand() < 0.5 ? -1 : 1) * off * rr(0.4, 1.3));
      const ring = rand() < 0.4;
      covers.quad(x, yR + 0.0006, z, ax, az, ring ? 1.25 : 0.78, ring ? 1.25 : 0.78, ring ? WEAR.manholePatch : WEAR.manhole, W1);
    }
    if (rand() < 0.5) {
      const [x, z] = P(rr(6, bs - 6), rr(-edge, edge));
      covers.quad(x, yR + 0.0006, z, ax, az, 0.5, 0.5, WEAR.valve, A(0.95));
    }
    for (const s of [7.5, bs - 7.5]) {
      for (const dir of [1, -1]) {
        if (rand() < 0.25) continue;
        const [x, z] = P(s + rr(-1, 1), dir * (h - 0.33));
        covers.quad(x, yR + 0.0008, z, ax, az, 0.62, 0.95, WEAR.drain, W1);
      }
    }
  };

  // The road loop (street-kit.js buildRoadDetails): approaches that stop have a stop bar.
  const arms = (i, j) => (j > 0) + (i < nx - 1) + (j < nz - 1) + (i > 0);
  const stopsAt = (i, j) => arms(i, j) >= 3;
  for (let i = 0; i < nx; i++) for (let j = 0; j < nz - 1; j++) segment(L.roadsX[i], L.z0 + rw + j * (bs + rw), 0, 1, stopsAt(i, j), stopsAt(i, j + 1));
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx - 1; i++) segment(L.x0 + rw + i * (bs + rw), L.roadsZ[j], 1, 0, stopsAt(i, j), stopsAt(i + 1, j));
  // Intersections: worn, oily, patched, cracked.
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      const cx = L.roadsX[i], cz = L.roadsZ[j];
      gutterless.grid(cx - h, cz - h, 1, 0, rw, rw, AGE_STEP, yR - 0.0004, WEAR.white, ageTone);
      for (let k = 0; k < 3; k++) {
        const a = rand() * Math.PI, s = rr(5, 11);
        tone.quad(cx + rr(-4, 4), yR, cz + rr(-4, 4), Math.sin(a), Math.cos(a), s, s * rr(0.7, 1), rand() < 0.6 ? WEAR.blotDark : WEAR.blotLight, A(rr(0.15, 0.35)));
      }
      tracks.quad(cx + rr(-2, 2), yR, cz + rr(-2, 2), 1, 0, rr(5, 9), rr(5, 9), pick(WEAR.oilSpot), A(rr(0.3, 0.5)));
      if (rand() < 0.35) patches.quad(cx + rr(-4, 4), yR, cz + rr(-4, 4), 1, 0, rr(2, 4), rr(2, 5), pick(WEAR.patch), A(rr(0.8, 1)));
      for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
        const a = rand() * Math.PI, x = cx + rr(-6, 6), z = cz + rr(-6, 6), len = rr(3, 10);
        cracks.strip(x, z, x + Math.sin(a) * len, z + Math.cos(a) * len, yR, 0.34, pick(WEAR.seal), A(rr(0.7, 0.92)), 3, rand, 0.3);
      }
      if (rand() < 0.5) covers.quad(cx + rr(-3, 3), yR + 0.0006, cz + rr(-3, 3), 1, 0, 0.78, 0.78, WEAR.manhole, W1);
    }
  }

  // Concrete gutter pans along every curb (on the road, 0.45 m wide; u = 0 at the curb).
  for (const b of L.blocks) {
    const gw = 0.45, gk = gw / 2;
    gutters.strip(b.x1, b.z2 + gk, b.x2, b.z2 + gk, yR, gw, WEAR.gutter, W1, 6, rand);
    gutters.strip(b.x2, b.z1 - gk, b.x1, b.z1 - gk, yR, gw, WEAR.gutter, W1, 6, rand);
    gutters.strip(b.x2 + gk, b.z2, b.x2 + gk, b.z1, yR, gw, WEAR.gutter, W1, 6, rand);
    gutters.strip(b.x1 - gk, b.z1, b.x1 - gk, b.z2, yR, gw, WEAR.gutter, W1, 6, rand);
  }

  // ---- sidewalks ----
  const trees = props.tree ?? [];
  const walkStain = (x, z, s, a) => {
    const r = rand() * Math.PI;
    walkDirt.quad(x, yW, z, Math.sin(r), Math.cos(r), s, s * rr(0.7, 1.2), rand() < 0.75 ? WEAR.stain : WEAR.rust, A(a));
  };
  L.blocks.forEach((b) => {
    const sides = blockSides(b, 0);
    sides.forEach((s, k) => {
      // u = along the side from its start corner, v = in from the curb (0) toward the buildings.
      const n = [-s.out[0], -s.out[1]];
      const W = (u, v) => [s.ax + s.dx * u + n[0] * v, s.az + s.dz * u + n[1] * v];
      // Tactile pads where the crosswalks land: both ends of the side, at the curb.
      for (const u of [2.2, s.len - 2.2]) {
        const [x, z] = W(u, 0.45);
        walkTop.quad(x, yW + 0.0004, z, n[0], n[1], 2.6, 0.75, WEAR.tactile, W1);
      }
      if (b.park) return;
      // Stains, gum and leaves, more of them near the corners.
      for (let m = 3 + Math.floor(rand() * 6); m > 0; m--) {
        const [x, z] = W(rr(2, s.len - 2), rr(0.6, SIDEWALK_W - 0.4));
        walkStain(x, z, rr(0.5, 1.8), rr(0.2, 0.5));
      }
      for (let m = 5 + Math.floor(rand() * 8); m > 0; m--) {
        const u = rand() < 0.4 ? (rand() < 0.5 ? rr(1, 8) : s.len - rr(1, 8)) : rr(2, s.len - 2);
        const [x, z] = W(u, rr(0.8, SIDEWALK_W - 0.8));
        const r = rand() * Math.PI;
        walkDirt.quad(x, yW, z, Math.sin(r), Math.cos(r), rr(1.4, 2.4), rr(1.4, 2.4), WEAR.gum, A(rr(0.5, 0.9)));
      }
      for (let m = Math.floor(rand() * 4); m > 0; m--) {
        const [x, z] = W(rr(2, s.len - 2), rr(0.25, 0.9));
        const r = rand() * Math.PI;
        walkDirt.quad(x, yW, z, Math.sin(r), Math.cos(r), rr(0.8, 1.4), rr(0.8, 1.4), WEAR.leaves, W1);
      }
      // Vault covers near the curb, a few.
      for (let m = Math.floor(rand() * 3); m > 0; m--) {
        const [x, z] = W(rr(6, s.len - 6), rr(1.8, 2.6));
        walkTop.quad(x, yW + 0.0003, z, s.dx, s.dz, rr(0.6, 0.9), rr(0.8, 1.2), WEAR.vault, W1);
      }
      // Darker band along the building line (drip, dirt).
      {
        const [x0, z0] = W(0.5, SIDEWALK_W - 0.25), [x1, z1] = W(s.len - 0.5, SIDEWALK_W - 0.25);
        walkBase.strip(x0, z0, x1, z1, yW, 0.5, WEAR.blotDark, A(rr(0.15, 0.25)), 6, rand, 0.3);
      }
    });
    if (b.park) return;
    // At the buildings: cellar doors in front of old ones, concrete aprons at loading doors.
    for (const bl of b.buildings) {
      if (bl.hidden) continue;
      let plan;
      try {
        plan = buildingPlan(bl, 0);
      } catch {
        continue;
      }
      for (const seg of plan.segs) {
      if (seg.upper) continue;
      for (const sd of seg.sides) {
        if (!sd.exposed || !(sd.L > 4)) continue;
        // The side's frame: from (x0, z0) along (dx, dz), its outward normal toward the street.
        const f = sideFrameOf(sd);
        if (!f) continue;
        const toStreet = (u, v) => [f.x0 + f.dx * u + f.nx * v, f.z0 + f.dz * u + f.nz * v];
        // At the sidewalk's inner edge (not set back behind a plaza or a podium).
        const edge = [b.z2 - f.z0, f.z0 - b.z1, b.x2 - f.x0, f.x0 - b.x1][f.nz > 0.5 ? 0 : f.nz < -0.5 ? 1 : f.nx > 0.5 ? 2 : 3];
        if (Math.abs(edge - SIDEWALK_W) > 0.6) continue;
        if (seg.ground === 'loading') {
          const ops = seg.win ? planOpenings(seg, sd, 0) : [];
          for (const o of ops) {
            if (o.kind !== 4) continue;
            const u = (o.u0 + o.u1) / 2;
            const [x, z] = toStreet(u, SIDEWALK_W / 2);
            walkBase.quad(x, yW - 0.0002, z, f.nx, f.nz, o.u1 - o.u0 + 1.2, SIDEWALK_W - 0.05, WEAR.slab, W1);
          }
        } else if ((bl.district === 'historic' || bl.district === 'deco') && rand() < 0.3) {
          const [x, z] = toStreet(rr(2, sd.L - 2), rr(0.9, 1.4));
          walkTop.quad(x, yW + 0.0003, z, f.dx, f.dz, rr(1.6, 2.2), rr(1.1, 1.5), WEAR.cellar, W1);
        }
      }
      }
    }
  });
  // Tree grates under every street tree (not in parks: those stand in the grass).
  for (const t of trees) {
    const p = L.blocks.find((b) => t.x > b.x1 && t.x < b.x2 && t.z > b.z1 && t.z < b.z2);
    if (!p || p.park) continue;
    const near = Math.min(t.x - p.x1, p.x2 - t.x, t.z - p.z1, p.z2 - t.z);
    if (near > 3) continue; // a tree inside a block (a plaza's): no grate
    const alongX = Math.min(t.z - p.z1, p.z2 - t.z) < Math.min(t.x - p.x1, p.x2 - t.x);
    walkTop.quad(t.x, yW + 0.0005, t.z, alongX ? 1 : 0, alongX ? 0 : 1, 1.5, 1.5, WEAR.grate, W1);
    walkDirt.quad(t.x + rr(-0.3, 0.3), yW, t.z + rr(-0.3, 0.3), 1, 0, rr(2, 2.8), rr(2, 2.8), WEAR.leaves, W1);
  }
  return gutterless.append(tone).append(gutters).append(tracks).append(patches).append(cracks).append(covers).append(walkBase).append(walkDirt).append(walkTop);
}

/** A building side's frame (facade-plan.js sideFrames: ax, az, dir, nrm): start corner, along it, outward. */
function sideFrameOf(sd) {
  if (!sd.dir || !sd.nrm) return null;
  return { x0: sd.ax, z0: sd.az, dx: sd.dir[0], dz: sd.dir[1], nx: sd.nrm[0], nz: sd.nrm[1] };
}
