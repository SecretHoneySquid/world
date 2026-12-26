// Street-level kit: what stands and lies in a city's streets, generated in code (no assets).
//
//   lampParts(style), lampHeads(style)   street lamps for city.js PropSets: 'ornate' (cast-iron post,
//                                        two acorn globes), 'modern' (slim pole, LED arm), 'cobra'
//                                        (galvanized pole, davit arm, cobra head)
//   bannerParts(variant)                 a pair of fabric banners hung on a lamp post (4 prints)
//   newsboxParts(variant)                a cluster of newspaper vending boxes
//   signalPole(arm)                      the mast-arm traffic signal of traffic.js StreetControls
//   nameBladeMesh(L, names), crossStreetName(L, lane), pedIconTexture()   (StreetControls too)
//   streetNames(L), buildNameSigns(L, y0, parent)   street-name signs on the corners
//   buildRoadDetails({ e, L, y0, parent, realistic })   worn paint, patches, cracks, oil, gutters
//   buildCurbs({ L, y0, parent, material })             curbs with a rounded edge and a top band
//   shopSignAtlas(), shopSignMaterial(atlas)            shop signs (storefront.js: the sign atlas and material)
//   setStreetKitNight(k)                 lamp globes / lenses, shop signs and shop interiors by night (0..1)
//
// Frames: props stand on their foot at the origin, local +Z toward the road (city.js places them
// with rotation.y = atan2(out.x, out.z)), +X along the curb. Meters, Y up. Parts are
// { geometry, material, matrix: null, glow? } like prefabs.js getPrefab(); geometry and materials
// are cached and shared (never dispose them per set). Textures are drawn on canvases (browser only:
// in Node the materials just have no map). Randomness is seeded (noise.js mulberry32), never the
// city's shared stream.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './noise.js';
import { CURB_H, PARKING_W } from './city-layout.js';
import { CROSSWALK_LEN } from './street-signals.js';
import { GPU } from './gpu.js';
import { crisp } from './realism.js';
import { signAtlas, signMaterial, setStorefrontNight } from './storefront.js';
import { Decals, streetWear, wearMaterial } from './street-wear.js';
import { buildStreetLife } from './street-life.js';
import { cityProps } from './city-props.js';

const WEBGPU = GPU.on ? await import('three/webgpu') : null;

// ---- night ---------------------------------------------------------------------------------------

const glowing = new Set(); // { mat, day, night }: emissiveIntensity = day..night

function glow(mat, day, night) {
  glowing.add({ mat, day, night });
  mat.emissiveIntensity = day;
  return mat;
}

/** Lamp globes and lenses, shop signs: their glow for a night factor k (0 day .. 1 night). */
export function setStreetKitNight(k) {
  for (const g of glowing) g.mat.emissiveIntensity = g.day + (g.night - g.day) * k;
  setStorefrontNight(k);
}

// ---- canvases ------------------------------------------------------------------------------------

function canvas(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function canvasTexture(c, srgb = true) {
  if (!c) return null;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  crisp(t); // full anisotropic filtering (realism.js)
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  return t;
}

/** Value noise in [0, 1] (seeded). */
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

/** Worn paint: alpha of a canvas region eaten by noise (amount 0 fresh .. 1 almost gone). */
function wear(g, x, y, w, h, amount, seed) {
  const img = g.getImageData(x, y, w, h);
  const d = img.data;
  const n = noise2(seed), m = noise2(seed + 17), s = noise2(seed + 41);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = (j * w + i) * 4 + 3;
      if (!d[k]) continue;
      const v = 0.55 * n(i / 22, j / 22) + 0.3 * m(i / 6, j / 6) + 0.15 * s(i / 1.8, j / 1.8);
      // Faded patches, a few bare holes, fine grit everywhere.
      const keep = Math.min(1, Math.max(0, (v - amount * 0.62) * 3.2 + 0.45));
      d[k] = Math.round(d[k] * (keep < 0.18 ? 0 : 0.35 + 0.65 * keep));
    }
  }
  g.putImageData(img, x, y);
}

/** UV rect of a pixel rect on a W x H canvas (flipY textures): [u0, v0, u1, v1], inset by px. */
const uvRect = (W, H, x0, y0, x1, y1, px = 1.5) => [(x0 + px) / W, 1 - (y1 - px) / H, (x1 - px) / W, 1 - (y0 + px) / H];

/** Text squeezed to fit width w (font: '<style> <size>px <family>' built from size). */
function fitText(g, text, x, y, w, size, font, { stretchY = 1 } = {}) {
  g.font = font(size);
  const tw = g.measureText(text).width;
  const k = tw > w ? w / tw : 1;
  g.save();
  g.translate(x, y);
  g.scale(k, stretchY);
  g.fillText(text, 0, 0);
  g.restore();
}

// ---- geometry helpers ----------------------------------------------------------------------------

const ZERO_UV = (n) => new THREE.BufferAttribute(new Float32Array(n * 2), 2);

/** Non-indexed, with exactly position, normal, uv (mergeable). */
function plain(g) {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  for (const k of Object.keys(n.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') n.deleteAttribute(k);
  if (!n.attributes.normal) n.computeVertexNormals();
  if (!n.attributes.uv) n.setAttribute('uv', ZERO_UV(n.attributes.position.count));
  return n;
}

/**
 * Painted: plain() plus a vertex color, darker and a little warmer near the ground (grime, splash),
 * with a slight per-part shade so a casting does not look like one flat color.
 */
function paint(g, color, { grime = 0.4, grimeH = 0.9, shade = 0 } = {}) {
  g = plain(g);
  const c = new THREE.Color(color).multiplyScalar(1 + shade);
  const pos = g.attributes.position;
  const arr = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, 1 - pos.getY(i) / grimeH);
    const k = 1 - grime * t * t;
    arr[i * 3] = c.r * k * (1 + 0.06 * t);
    arr[i * 3 + 1] = c.g * k;
    arr[i * 3 + 2] = c.b * k * (1 - 0.08 * t);
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

function merged(list) {
  const g = mergeGeometries(list, false);
  for (const x of list) x.dispose();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** A lathe (profile [[r, y], ...] around Y), optionally fluted between heights from and to. */
function lathe(profile, segs, { flutes = 0, depth = 0.1, from = -Infinity, to = Infinity } = {}) {
  const g = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-4), y)), segs);
  if (flutes) {
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (y < from || y > to) continue;
      const k = 1 - depth * (0.5 + 0.5 * Math.cos(Math.atan2(x, z) * flutes));
      p.setXYZ(i, x * k, y, z * k);
    }
    g.computeVertexNormals();
  }
  return g;
}

const tube = (pts, segs, r, radial = 6) => new THREE.TubeGeometry(new THREE.CubicBezierCurve3(...pts.map((p) => new THREE.Vector3(...p))), segs, r, radial, false);
const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const cyl = (rt, rb, h, segs, x, y, z) => new THREE.CylinderGeometry(rt, rb, h, segs).translate(x, y, z);

// ---- materials -----------------------------------------------------------------------------------

const mats = new Map();
const kitMat = (key, make) => {
  if (!mats.has(key)) mats.set(key, make());
  return mats.get(key);
};
const ironMat = () => kitMat('iron', () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.52, metalness: 0.45, name: 'cast iron' }));
const steelMat = () => kitMat('steel', () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.7, name: 'steel' }));
const globeMat = () => kitMat('globe', () => glow(new THREE.MeshStandardMaterial({ color: '#efe9dc', roughness: 0.28, metalness: 0, emissive: '#ffcf8a', name: 'lamp globe' }), 0.05, 3.4));
const ledMat = () => kitMat('led', () => glow(new THREE.MeshStandardMaterial({ color: '#e8eef2', roughness: 0.2, metalness: 0, emissive: '#fff1dc', name: 'led lens' }), 0.02, 5));
const sodiumMat = () => kitMat('sodium', () => glow(new THREE.MeshStandardMaterial({ color: '#ece6d6', roughness: 0.22, metalness: 0, emissive: '#ffb45e', name: 'sodium lens' }), 0.02, 5));

// ---- lamps ---------------------------------------------------------------------------------------

const IRON = '#1e2521';

function ornateLamp() {
  const iron = [], glass = [];
  const P = (g, shade = 0) => iron.push(paint(g, IRON, { grime: 0.45, grimeH: 1.1, shade }));
  // Fluted cast base, the fluted shaft, collar, crossarm, scrolls, finial.
  P(lathe([[0.26, 0], [0.26, 0.05], [0.225, 0.085], [0.225, 0.12], [0.19, 0.16], [0.19, 0.21], [0.165, 0.25], [0.15, 0.3], [0.14, 0.95], [0.165, 0.985], [0.165, 1.03], [0.13, 1.08], [0.105, 1.14], [0.09, 1.2]], 24, { flutes: 12, depth: 0.1, from: 0.31, to: 0.94 }));
  P(lathe([[0.088, 1.19], [0.076, 2.5], [0.066, 3.83]], 24, { flutes: 12, depth: 0.12 }), 0.04);
  P(lathe([[0.064, 3.8], [0.095, 3.84], [0.095, 3.9], [0.075, 3.95], [0.06, 3.99], [0.06, 4.02], [0.082, 4.05], [0.082, 4.09], [0.05, 4.12], [0.034, 4.2], [0.046, 4.26], [0.024, 4.32], [0.01, 4.45], [0, 4.5]], 16));
  P(new THREE.CylinderGeometry(0.03, 0.03, 0.94, 10).rotateZ(Math.PI / 2).translate(0, 4.0, 0));
  for (const s of [-1, 1]) {
    P(tube([[s * 0.06, 3.5, 0], [s * 0.13, 3.86, 0], [s * 0.36, 3.74, 0], [s * 0.46, 3.97, 0]], 16, 0.017, 6));
    P(lathe([[0.03, -0.06], [0.055, -0.03], [0.1, 0.03], [0.104, 0.07], [0.084, 0.09]], 16).translate(s * 0.48, 4.0, 0));
    P(lathe([[0.066, 0.5], [0.076, 0.52], [0.046, 0.57], [0.02, 0.64], [0.03, 0.67], [0.01, 0.72], [0, 0.74]], 14).translate(s * 0.48, 4.09, 0));
    glass.push(plain(lathe([[0.08, 0], [0.13, 0.03], [0.195, 0.12], [0.218, 0.22], [0.205, 0.32], [0.165, 0.41], [0.11, 0.47], [0.06, 0.5], [0.03, 0.51]], 18).translate(s * 0.48, 4.09, 0)));
  }
  return [{ geometry: merged(iron), material: ironMat(), matrix: null }, { geometry: merged(glass), material: globeMat(), matrix: null, glow: true }];
}

function modernLamp() {
  const steel = [], lens = [];
  const C = '#3a3f44';
  const P = (g, shade = 0) => steel.push(paint(g, C, { grime: 0.35, grimeH: 0.8, shade }));
  P(box(0.42, 0.03, 0.42, 0, 0.015, 0), -0.1);
  P(cyl(0.15, 0.165, 0.45, 12, 0, 0.255, 0));
  P(cyl(0.06, 0.11, 7.55, 12, 0, 0.48 + 3.775, 0));
  P(cyl(0.075, 0.075, 0.12, 12, 0, 7.9, 0));
  P(box(0.075, 0.075, 2.05, 0, 7.92, 1.05));
  // The luminaire: a slim rounded slab.
  const s = new THREE.Shape();
  const hw = 0.17, hl = 0.4, r = 0.08;
  s.moveTo(-hw + r, -hl);
  s.lineTo(hw - r, -hl);
  s.quadraticCurveTo(hw, -hl, hw, -hl + r);
  s.lineTo(hw, hl - r);
  s.quadraticCurveTo(hw, hl, hw - r, hl);
  s.lineTo(-hw + r, hl);
  s.quadraticCurveTo(-hw, hl, -hw, hl - r);
  s.lineTo(-hw, -hl + r);
  s.quadraticCurveTo(-hw, -hl, -hw + r, -hl);
  P(new THREE.ExtrudeGeometry(s, { depth: 0.05, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.015, bevelSegments: 2, curveSegments: 3 }).rotateX(Math.PI / 2).translate(0, 7.93, 2.05), 0.05);
  lens.push(plain(box(0.27, 0.012, 0.66, 0, 7.857, 2.05)));
  return [{ geometry: merged(steel), material: steelMat(), matrix: null }, { geometry: merged(lens), material: ledMat(), matrix: null, glow: true }];
}

function cobraLamp() {
  const steel = [], lens = [];
  const C = '#8e9498';
  const P = (g, shade = 0) => steel.push(paint(g, C, { grime: 0.3, grimeH: 0.7, shade }));
  P(box(0.46, 0.03, 0.46, 0, 0.015, 0), -0.15);
  P(cyl(0.16, 0.18, 0.5, 12, 0, 0.28, 0), -0.05);
  P(cyl(0.075, 0.125, 7.1, 12, 0, 0.5 + 3.55, 0));
  P(tube([[0, 7.5, 0], [0, 8.6, 0], [0, 8.95, 0.55], [0, 8.9, 1.85]], 20, 0.055, 8));
  // Cobra head: a long half shell, its lens below.
  const head = new THREE.SphereGeometry(1, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2).scale(0.19, 0.12, 0.42).rotateX(-0.06).translate(0, 8.82, 2.16);
  P(head, 0.08);
  P(new THREE.CylinderGeometry(1, 1, 0.035, 14).scale(0.19, 1, 0.42).rotateX(-0.06).translate(0, 8.81, 2.16), -0.1);
  lens.push(plain(new THREE.SphereGeometry(1, 12, 4, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2).scale(0.16, 0.045, 0.36).rotateX(-0.06).translate(0, 8.8, 2.16)));
  return [{ geometry: merged(steel), material: steelMat(), matrix: null }, { geometry: merged(lens), material: sodiumMat(), matrix: null, glow: true }];
}

export const LAMP_STYLES = ['ornate', 'modern', 'cobra'];
const LAMP_HEADS = {
  ornate: [[-0.48, 4.33, 0], [0.48, 4.33, 0]],
  modern: [[0, 7.84, 2.05]],
  cobra: [[0, 8.78, 2.16]],
};
const partsCache = new Map();
const cached = (key, make) => {
  if (!partsCache.has(key)) partsCache.set(key, make());
  return partsCache.get(key);
};

/**
 * A street lamp as PropSet parts (style 'ornate' | 'modern' | 'cobra'; unknown: ornate). The part
 * flagged glow: true is the globe / lens (its material's emissive follows setStreetKitNight()).
 */
export function lampParts(style = 'ornate') {
  const s = LAMP_HEADS[style] ? style : 'ornate';
  return cached(`lamp:${s}`, () => (s === 'modern' ? modernLamp() : s === 'cobra' ? cobraLamp() : ornateLamp()));
}

/** The light sources of a lamp style, local [x, y, z] (scale 1). */
export function lampHeads(style = 'ornate') {
  return (LAMP_HEADS[style] ?? LAMP_HEADS.ornate).map((p) => [...p]);
}

// ---- banners -------------------------------------------------------------------------------------

let bannerTex;
function bannerTexture() {
  if (bannerTex !== undefined) return bannerTex;
  const c = canvas(512, 320);
  if (!c) return (bannerTex = null);
  const g = c.getContext('2d');
  const designs = [
    { bg: '#9c1f2a', fg: '#fff4e0', acc: '#f2b134', top: 'JAZZ', bottom: 'FEST', sub: 'GRANT PARK · AUG' },
    { bg: '#0f6c73', fg: '#f6f1e7', acc: '#f08a4b', top: 'ART', bottom: 'WEEK', sub: 'GALLERIES OPEN LATE' },
    { bg: '#1b2b5a', fg: '#ffffff', acc: '#e94b3c', top: 'CITY', bottom: 'MUSEUM', sub: 'NEW EXHIBITION' },
    { bg: '#e2762b', fg: '#1d1a17', acc: '#fff3d6', top: 'FALL', bottom: 'MARKET', sub: 'SATURDAYS 8–2' },
  ];
  designs.forEach((d, k) => {
    const x = k * 128;
    g.fillStyle = d.bg;
    g.fillRect(x, 0, 128, 320);
    // A bold shape, then the words, then a fine line and the small print.
    g.fillStyle = d.acc;
    if (k === 0) (g.beginPath(), g.arc(x + 64, 118, 46, 0, Math.PI * 2), g.fill());
    else if (k === 1) for (let i = 0; i < 4; i++) g.fillRect(x + 14 + i * 26, 70 + (i % 2) * 22, 18, 70);
    else if (k === 2) (g.beginPath(), g.moveTo(x + 18, 160), g.lineTo(x + 64, 72), g.lineTo(x + 110, 160), g.closePath(), g.fill());
    else (g.beginPath(), g.ellipse(x + 64, 116, 40, 30, 0.5, 0, Math.PI * 2), g.fill());
    g.fillStyle = d.fg;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, d.top, x + 64, 200, 112, 40, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    fitText(g, d.bottom, x + 64, 240, 112, 34, (s) => `900 ${s}px "Arial Black", Arial, sans-serif`);
    g.fillRect(x + 18, 266, 92, 3);
    fitText(g, d.sub, x + 64, 288, 104, 11, (s) => `bold ${s}px Arial, sans-serif`);
    g.fillStyle = 'rgba(0,0,0,0.25)';
    g.fillRect(x, 0, 128, 10);
    g.fillRect(x, 310, 128, 10);
  });
  return (bannerTex = canvasTexture(c));
}

/**
 * A pair of vertical banners (0.6 x 1.5 m, 3.3-4.8 m up) on brackets, one toward the road (+Z) and
 * one toward the buildings, in a lamp's local frame (fits the 'ornate' and 'modern' posts). The
 * prints read from +X (from -X they are mirrored). variant 0..3: the design.
 */
export function bannerParts(variant = 0) {
  const v = ((variant % 4) + 4) % 4;
  return cached(`banner:${v}`, () => {
    const metal = [];
    const P = (g) => metal.push(paint(g, IRON, { grime: 0 }));
    for (const y of [3.27, 4.83]) {
      P(new THREE.CylinderGeometry(0.016, 0.016, 1.56, 6).rotateX(Math.PI / 2).translate(0, y, 0));
      P(box(0.17, 0.06, 0.17, 0, y, 0));
      for (const s of [-1, 1]) P(new THREE.SphereGeometry(0.03, 6, 4).translate(0, y, s * 0.78));
    }
    // Fabric: 6 strips along z, waving a little in x.
    const pos = [], uv = [], nor = [];
    const [u0, , u1] = [v / 4 + 0.004, 0, (v + 1) / 4 - 0.004];
    for (const s of [-1, 1]) {
      const za = s * 0.12, zb = s * 0.72;
      const N = 6;
      const P3 = (t, y) => [0.022 * Math.sin(t * Math.PI * 1.6 + s), y, za + (zb - za) * t];
      for (let i = 0; i < N; i++) {
        const t0 = i / N, t1 = (i + 1) / N;
        // u runs toward -Z for a viewer at +X.
        const ua = s > 0 ? u0 + (u1 - u0) * (1 - t0) : u0 + (u1 - u0) * t0;
        const ub = s > 0 ? u0 + (u1 - u0) * (1 - t1) : u0 + (u1 - u0) * t1;
        const a = P3(t0, 3.3), b = P3(t1, 3.3), c = P3(t1, 4.8), d = P3(t0, 4.8);
        for (const p of [a, b, c, a, c, d]) pos.push(...p);
        uv.push(ua, 0, ub, 0, ub, 1, ua, 0, ub, 1, ua, 1);
        for (let k = 0; k < 6; k++) nor.push(1, 0, 0);
      }
    }
    const fabric = new THREE.BufferGeometry();
    fabric.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    fabric.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    fabric.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    fabric.computeVertexNormals();
    fabric.computeBoundingSphere();
    const fabricMat = kitMat('banner', () => new THREE.MeshStandardMaterial({ map: bannerTexture(), color: bannerTexture() ? '#ffffff' : '#8c2f2a', roughness: 0.85, side: THREE.DoubleSide, name: 'banner' }));
    return [{ geometry: merged(metal), material: ironMat(), matrix: null }, { geometry: fabric, material: fabricMat, matrix: null }];
  });
}

// ---- newspaper boxes -----------------------------------------------------------------------------

let newsTex;
const NEWS_NAMES = ['CITY PRESS', 'FREE WEEKLY', 'HOMES', 'JOBS', 'THE COURIER', 'NEWS', 'APARTMENTS', 'THE READER'];
function newsTexture() {
  if (newsTex !== undefined) return newsTex;
  const c = canvas(512, 512);
  if (!c) return (newsTex = null);
  const g = c.getContext('2d');
  const bgs = ['#f4f1ea', '#1c1c1c', '#ffffff', '#f2c230', '#efeae0', '#0d3b66', '#ffffff', '#202020'];
  const fgs = ['#b3262a', '#f4f1ea', '#1e4f9a', '#1c1c1c', '#1c1c1c', '#ffffff', '#2f6b3a', '#f2c230'];
  NEWS_NAMES.forEach((name, k) => {
    const x = (k % 2) * 256, y = Math.floor(k / 2) * 64;
    g.fillStyle = bgs[k];
    g.fillRect(x, y, 256, 64);
    g.fillStyle = fgs[k];
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, name, x + 128, y + 34, 236, 40, (s) => (k % 3 === 1 ? `bold italic ${s}px Georgia, serif` : `900 ${s}px "Arial Black", Arial, sans-serif`));
  });
  return (newsTex = canvasTexture(c));
}
const NEWS_COLORS = ['#b3262a', '#1e4f9a', '#2f6b3a', '#d9a521', '#e8e6df', '#26282a', '#c4581f', '#4a6fa5'];

/**
 * 2 or 3 newspaper vending boxes side by side along X (about 1.1 m tall), fronts (window, name,
 * coin slot) toward local +Z, origin at the cluster's foot center. To stand them at the curb facing
 * the sidewalk, place them with rotation.y = atan2(-out.x, -out.z) (back to the road).
 */
export function newsboxParts(variant = 0) {
  const v = Math.abs(Math.floor(variant)) % 8;
  return cached(`news:${v}`, () => {
    const body = [], glass = [], label = [];
    const r = mulberry32(911 + v * 7);
    const n = 2 + (v % 2);
    for (let k = 0; k < n; k++) {
      const x = (k - (n - 1) / 2) * 0.56;
      const col = NEWS_COLORS[(v * 3 + k * 5) % NEWS_COLORS.length];
      const P = (g, c = col, shade = 0) => body.push(paint(g, c, { grime: 0.5, grimeH: 0.5, shade }));
      P(box(0.34, 0.3, 0.3, x, 0.15, 0), '#3a3c3e');
      P(box(0.5, 0.74, 0.44, x, 0.67, 0), col, (r() - 0.5) * 0.1);
      P(new THREE.CylinderGeometry(0.22, 0.22, 0.5, 10, 1, false, 0, Math.PI).rotateZ(Math.PI / 2).scale(1, 0.35, 1).translate(x, 1.04, 0), col, 0.04);
      P(box(0.09, 0.12, 0.04, x + 0.165, 0.975, 0.235), '#9da1a4');
      P(box(0.26, 0.028, 0.035, x, 0.68, 0.237), '#2b2b2b');
      // Window (dark glass) and the name band.
      glass.push(plain(new THREE.PlaneGeometry(0.36, 0.27).translate(x, 0.86, 0.2215)));
      const cell = (v * 3 + k) % NEWS_NAMES.length;
      const [u0, v0, u1, v1] = uvRect(512, 512, (cell % 2) * 256, Math.floor(cell / 2) * 64, (cell % 2) * 256 + 256, Math.floor(cell / 2) * 64 + 64);
      const lg = plain(new THREE.PlaneGeometry(0.44, 0.11).translate(x, 0.55, 0.2215));
      const uv = lg.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + (u1 - u0) * uv.getX(i), v0 + (v1 - v0) * uv.getY(i));
      label.push(lg);
    }
    const bodyMat = kitMat('newsbody', () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.35, name: 'news box' }));
    const glassMat = kitMat('newsglass', () => new THREE.MeshStandardMaterial({ color: '#1a1e22', roughness: 0.08, metalness: 0.2, name: 'news box window' }));
    const labelMat = kitMat('newslabel', () => new THREE.MeshStandardMaterial({ map: newsTexture(), color: newsTexture() ? '#ffffff' : '#dddddd', roughness: 0.55, name: 'news box label' }));
    return [
      { geometry: merged(body), material: bodyMat, matrix: null },
      { geometry: merged(glass), material: glassMat, matrix: null },
      { geometry: merged(label), material: labelMat, matrix: null },
    ];
  });
}

// ---- traffic signal pole (traffic.js StreetControls) -------------------------------------------

/**
 * The mast-arm signal of one approach in StreetControls' pole frame (+Z faces the arriving driver,
 * +X is the driver's right, the arm reaches over the lane toward -X; arm = its length in m).
 * { geometry (position, normal, uv, color: for a vertexColors material), lampAt: [6 Matrix4] (lamp
 * discs, head 0 over the lane then head 1 on the pole, each red, yellow, green from the top; a disc
 * faces +Z), ped: { hand, walk } (Matrix4 of the pedestrian signal's two icon quads, facing -X),
 * blade: Matrix4 (the street-name blade under the arm, a box facing ±Z), bladeSize: [w, h] }.
 */
export function signalPole(arm) {
  const POLE = '#2d3135', HEAD = '#121416', YEL = '#cfa519';
  const parts = [];
  const P = (g, c, grime = 0.35) => parts.push(paint(g, c, { grime, grimeH: 0.7 }));
  // Base plate, anchor nuts, collar, the tapered octagonal pole, its cap.
  P(box(0.62, 0.05, 0.62, 0, 0.025, 0), '#3c3f42');
  for (const [x, z] of [[-0.24, -0.24], [0.24, -0.24], [-0.24, 0.24], [0.24, 0.24]]) P(cyl(0.028, 0.028, 0.09, 6, x, 0.09, z), '#55585b');
  P(cyl(0.21, 0.235, 0.32, 8, 0, 0.21, 0), POLE);
  P(cyl(0.115, 0.17, 6.6, 8, 0, 3.3, 0), POLE);
  P(new THREE.ConeGeometry(0.125, 0.14, 8).translate(0, 6.67, 0), POLE);
  // Mast arm, tapered, rising a little toward its tip; its clamp on the pole; a tie rod.
  const rise = 0.035;
  const armY = (x) => 6.15 - x * rise; // x <= 0 over the road
  const len = arm + 0.35;
  const armGeo = new THREE.CylinderGeometry(0.055, 0.11, len, 8).rotateZ(Math.PI / 2 - rise).translate(-len / 2, 6.15 + (len / 2) * rise, 0);
  P(armGeo, POLE);
  P(cyl(0.165, 0.165, 0.46, 8, 0, 6.15, 0), POLE);
  const tx = -arm * 0.55;
  const tie = new THREE.Vector3(tx, armY(tx) + 0.05, 0).sub(new THREE.Vector3(0, 6.55, 0));
  P(new THREE.CylinderGeometry(0.018, 0.018, tie.length(), 6).rotateZ(Math.atan2(-tie.x, tie.y)).translate(tx / 2, (6.55 + armY(tx) + 0.05) / 2, 0), POLE);
  // Two signal heads: housing, back plate with a yellow border, tunnel visors.
  const heads = [[-arm, 5.3, 0], [0.02, 3.0, 0.3]];
  const visor = new THREE.Shape();
  visor.absarc(0, 0, 0.165, 0, Math.PI, false);
  visor.absarc(0, 0, 0.148, Math.PI, 0, true);
  const lampAt = [];
  heads.forEach(([hx, hy, hz], hi) => {
    P(box(0.38, 1.08, 0.26, hx, hy, hz), HEAD, 0);
    // The back plate: black, its yellow retroreflective border on the front face only. (The border
    // used to be a whole yellow plate behind the black one, so from behind every signal head showed
    // as a big plain mustard box.) A black backing covers it from behind.
    P(box(0.66, 1.3, 0.02, hx, hy, hz - 0.14), HEAD, 0);
    P(box(0.71, 1.35, 0.012, hx, hy, hz - 0.152), YEL, 0);
    P(box(0.714, 1.354, 0.008, hx, hy, hz - 0.164), HEAD, 0);
    for (let k = 0; k < 3; k++) {
      const ly = hy + 0.34 - k * 0.34;
      P(new THREE.ExtrudeGeometry(visor, { depth: 0.22, bevelEnabled: false, curveSegments: 6 }).translate(hx, ly, hz + 0.13), HEAD, 0);
      lampAt.push(new THREE.Matrix4().makeTranslation(hx, ly, hz + 0.134));
    }
    if (hi === 0) {
      const top = hy + 0.54, bottom = armY(hx) - 0.05;
      P(box(0.06, bottom - top + 0.04, 0.06, hx, (top + bottom) / 2, 0), POLE, 0);
    } else for (const dy of [-0.36, 0.36]) P(box(0.07, 0.07, 0.16, hx, hy + dy, 0.1), POLE, 0);
  });
  // Pedestrian signal on the pole, facing across the road (-X), with a hood.
  P(box(0.18, 0.36, 0.3, -0.25, 2.75, 0), HEAD, 0);
  P(box(0.1, 0.06, 0.08, -0.13, 2.75, 0), POLE, 0);
  P(box(0.12, 0.018, 0.32, -0.39, 2.94, 0), HEAD, 0);
  const pedQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
  const ped = {
    hand: new THREE.Matrix4().compose(new THREE.Vector3(-0.343, 2.835, 0), pedQuat, new THREE.Vector3(1, 1, 1)),
    walk: new THREE.Matrix4().compose(new THREE.Vector3(-0.343, 2.665, 0), pedQuat, new THREE.Vector3(1, 1, 1)),
  };
  // Name blade under the arm, two clamps up to it.
  const bx = -arm * 0.42, by = armY(bx) - 0.08 - 0.16;
  for (const dx of [-0.36, 0.36]) P(box(0.035, 0.14, 0.035, bx + dx, by + 0.18, 0), '#6d7174', 0);
  return { geometry: merged(parts), lampAt, ped, blade: new THREE.Matrix4().makeTranslation(bx, by, 0), bladeSize: [1.0, 0.25] };
}

let pedTex;
/** Pedestrian signal icons, white on black (tint per instance): the hand on the left half, the walking person on the right. */
export function pedIconTexture() {
  if (pedTex !== undefined) return pedTex;
  const c = canvas(128, 64);
  if (!c) return (pedTex = null);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, 128, 64);
  g.fillStyle = '#fff';
  // Raised hand.
  g.beginPath();
  g.roundRect(18, 26, 26, 28, 7);
  g.fill();
  for (let i = 0; i < 4; i++) {
    g.beginPath();
    g.roundRect(19 + i * 6.4, 10 + (i === 0 || i === 3 ? 5 : 0), 5, 22, 2.5);
    g.fill();
  }
  g.beginPath();
  g.roundRect(40, 30, 13, 6, 3);
  g.fill();
  // Walking person.
  g.beginPath();
  g.arc(96, 12, 5.5, 0, Math.PI * 2);
  g.fill();
  g.lineCap = 'round';
  g.strokeStyle = '#fff';
  g.lineWidth = 7;
  g.beginPath();
  g.moveTo(95, 21);
  g.lineTo(93, 38);
  g.stroke();
  g.lineWidth = 5;
  g.beginPath();
  g.moveTo(93, 38);
  g.lineTo(85, 56);
  g.moveTo(93, 38);
  g.lineTo(103, 55);
  g.moveTo(95, 24);
  g.lineTo(86, 33);
  g.moveTo(95, 24);
  g.lineTo(104, 32);
  g.stroke();
  return (pedTex = canvasTexture(c));
}

/** A quad for one pedestrian icon (half 0: hand, 1: walking person), 0.14 m square, facing +Z. */
export function pedIconGeometry(half) {
  const g = new THREE.PlaneGeometry(0.14, 0.14);
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, half * 0.5 + uv.getX(i) * 0.5);
  return g;
}

// ---- street names --------------------------------------------------------------------------------

const NS_NAMES = ['N Canal St', 'N Clinton St', 'N Jefferson St', 'N Des Plaines St', 'N Franklin St', 'N Wells St', 'N LaSalle St', 'N Clark St', 'N Dearborn St', 'N State St', 'N Wabash Ave', 'N Michigan Ave', 'N Columbus Dr', 'N Lake Shore Dr'];
const EW_NAMES = ['W Kinzie St', 'W Lake St', 'W Randolph St', 'W Washington St', 'W Madison St', 'W Monroe St', 'W Adams St', 'W Jackson Blvd', 'W Van Buren St', 'W Congress Pkwy', 'W Harrison St', 'W Polk St', 'W Taylor St', 'W Roosevelt Rd'];
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/**
 * Names of a layout's roads, deterministic: { x: [per L.roadsX (north-south)], z: [per L.roadsZ
 * (east-west)] }. The middle north-south road is LaSalle, the middle east-west one Washington.
 */
export function streetNames(L) {
  const pick = (list, n, anchor, prefix, kind) => {
    const start = Math.max(0, Math.min(list.length - n, list.indexOf(anchor) - Math.floor(n / 2)));
    return Array.from({ length: n }, (_, k) => list[start + k] ?? `${prefix} ${ordinal(12 + 2 * (start + k - list.length))} ${kind}`);
  };
  return { x: pick(NS_NAMES, L.roadsX.length, 'N LaSalle St', 'N', 'Ave'), z: pick(EW_NAMES, L.roadsZ.length, 'W Washington St', 'W', 'St') };
}

/** The cross street a traffic lane meets at its node (the name on its mast arm). */
export function crossStreetName(L, lane) {
  const names = streetNames(L);
  const nz = L.roadsZ.length;
  const i = Math.floor(lane.node.id / nz), j = lane.node.id % nz;
  return Math.abs(lane.dz) > Math.abs(lane.dx) ? names.z[j] : names.x[i];
}

const nameAtlases = new Map(); // names joined -> { texture, cells: Map(name -> [u0, v0, u1, v1]), post }
function nameAtlas(L) {
  const names = streetNames(L);
  const all = [...new Set([...names.x, ...names.z])];
  const key = all.join('|');
  let a = nameAtlases.get(key);
  if (a) return a;
  const COLS = 4, CW = 256, CH = 64;
  const rows = Math.ceil((all.length + 1) / COLS);
  const H = Math.max(64, 2 ** Math.ceil(Math.log2(rows * CH)));
  const W = COLS * CW;
  const c = canvas(W, H);
  const g = c?.getContext('2d');
  const cells = new Map();
  all.forEach((name, k) => {
    const x = (k % COLS) * CW, y = Math.floor(k / COLS) * CH;
    cells.set(name, uvRect(W, H, x, y, x + CW, y + CH, 2));
    if (!g) return;
    g.fillStyle = '#0f6a3a';
    g.fillRect(x, y, CW, CH);
    g.strokeStyle = '#f1f4ef';
    g.lineWidth = 2.5;
    g.strokeRect(x + 4, y + 4, CW - 8, CH - 8);
    g.fillStyle = '#f4f6f1';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    // "W Washington St": the direction and the suffix smaller, like the real ones.
    const m = /^(\S+) (.*) (\S+)$/.exec(name);
    if (m) {
      g.font = 'bold 34px "Segoe UI", Arial, sans-serif';
      const wMain = g.measureText(m[2]).width;
      g.font = 'bold 20px "Segoe UI", Arial, sans-serif';
      const wPre = g.measureText(m[1]).width, wSuf = g.measureText(m[3]).width;
      const total = wPre + wMain + wSuf + 16;
      const k2 = Math.min(1, (CW - 20) / total);
      g.save();
      g.translate(x + CW / 2, y + CH / 2 + 1);
      g.scale(k2, 1);
      let cx = -total / 2;
      g.textAlign = 'left';
      g.font = 'bold 20px "Segoe UI", Arial, sans-serif';
      g.fillText(m[1], cx, -6);
      cx += wPre + 8;
      g.font = 'bold 34px "Segoe UI", Arial, sans-serif';
      g.fillText(m[2], cx, 0);
      cx += wMain + 8;
      g.font = 'bold 20px "Segoe UI", Arial, sans-serif';
      g.fillText(m[3], cx, -6);
      g.restore();
    } else fitText(g, name, x + CW / 2, y + CH / 2, CW - 20, 34, (s) => `bold ${s}px Arial, sans-serif`);
  });
  // Last cell: plain grey metal (posts).
  const pk = all.length, px = (pk % COLS) * CW, py = Math.floor(pk / COLS) * CH;
  if (g) {
    g.fillStyle = '#7d8184';
    g.fillRect(px, py, CW, CH);
  }
  a = { texture: canvasTexture(c), cells, post: uvRect(W, H, px, py, px + CW, py + CH, 8) };
  nameAtlases.set(key, a);
  return a;
}

/**
 * Street-name blades for StreetControls: an InstancedMesh (one instance per name in `names`, set
 * the matrices yourself; geometry a 1.0 x 0.25 m blade facing ±Z) whose instances each show their
 * own name from the city's name atlas. dispose() frees what it made (not the shared atlas).
 */
export function nameBladeMesh(L, names) {
  const atlas = nameAtlas(L);
  const geo = new THREE.BoxGeometry(1.0, 0.25, 0.018);
  const cell = new THREE.InstancedBufferAttribute(new Float32Array(names.length * 4), 4);
  names.forEach((n, i) => {
    const [u0, v0, u1, v1] = atlas.cells.get(n) ?? atlas.post;
    cell.setXYZW(i, u0, v0, u1 - u0, v1 - v0);
  });
  let mat;
  if (GPU.on && atlas.texture) {
    const { texture, uv, instancedBufferAttribute } = WEBGPU.TSL;
    mat = new WEBGPU.MeshStandardNodeMaterial({ roughness: 0.45, metalness: 0.05 });
    const c = instancedBufferAttribute(cell, 'vec4');
    mat.colorNode = texture(atlas.texture, c.xy.add(uv().mul(c.zw)));
  } else {
    geo.setAttribute('cell', cell);
    mat = new THREE.MeshStandardMaterial({ map: atlas.texture, color: atlas.texture ? '#ffffff' : '#0f6a3a', roughness: 0.45, metalness: 0.05 });
    if (atlas.texture) {
      mat.onBeforeCompile = (s) => {
        s.vertexShader = s.vertexShader
          .replace('#include <common>', '#include <common>\nattribute vec4 cell;')
          .replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\n  vMapUv = cell.xy + uv * cell.zw;\n#endif');
      };
      mat.customProgramCacheKey = () => 'name-blade-v1';
    }
  }
  mat.name = 'street name blade';
  const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, names.length));
  mesh.count = names.length;
  return {
    mesh,
    dispose() {
      geo.dispose();
      mat.dispose();
      mesh.dispose();
    },
  };
}

/**
 * Street-name signs on the corners: at every intersection with three or more roads, a post on one
 * sidewalk corner with two green blades (the north-south street's name parallel to it, the east-west
 * one's above it). One merged mesh, one draw. Returns { mesh, dispose() }.
 */
export function buildNameSigns(L, y0, parent) {
  const atlas = nameAtlas(L);
  const names = streetNames(L);
  const nx = L.roadsX.length, nz = L.roadsZ.length;
  const bxCount = nx - 1, bzCount = nz - 1;
  const blockAt = new Map(L.blocks.map((b) => [`${b.i},${b.j}`, b]));
  const pos = [], nor = [], uv = [];
  const add = (geo, cell) => {
    const g = geo.index ? geo.toNonIndexed() : geo;
    const p = g.attributes.position, n = g.attributes.normal, t = g.attributes.uv;
    const [u0, v0, u1, v1] = cell;
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
      uv.push(u0 + (u1 - u0) * t.getX(i), v0 + (v1 - v0) * t.getY(i));
    }
    if (g !== geo) g.dispose();
    geo.dispose();
  };
  const top = y0 + CURB_H;
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      const arms = (j > 0) + (i < nx - 1) + (j < nz - 1) + (i > 0);
      if (arms < 3) continue;
      // A corner of one of the four blocks around the node: SE, SW, NE, NW.
      const k = 0.55;
      const options = [[i, j, 'x1', 'z1', 1, 1], [i - 1, j, 'x2', 'z1', -1, 1], [i, j - 1, 'x1', 'z2', 1, -1], [i - 1, j - 1, 'x2', 'z2', -1, -1]];
      const o = options.find(([bi, bj]) => bi >= 0 && bj >= 0 && bi < bxCount && bj < bzCount && blockAt.has(`${bi},${bj}`));
      if (!o) continue;
      const b = blockAt.get(`${o[0]},${o[1]}`);
      const x = b[o[2]] + o[4] * k, z = b[o[3]] + o[5] * k;
      add(new THREE.CylinderGeometry(0.03, 0.035, 3.15, 8).translate(x, top + 1.575, z), atlas.post);
      add(new THREE.CylinderGeometry(0.045, 0.045, 0.1, 8).translate(x, top + 3.18, z), atlas.post);
      // North-south street: blade along Z. East-west street: along X, above it.
      add(new THREE.BoxGeometry(0.95, 0.22, 0.016).rotateY(Math.PI / 2).translate(x, top + 2.95, z + o[5] * 0.36), atlas.cells.get(names.x[i]) ?? atlas.post);
      add(new THREE.BoxGeometry(0.95, 0.22, 0.016).translate(x + o[4] * 0.36, top + 3.2, z), atlas.cells.get(names.z[j]) ?? atlas.post);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.computeBoundingSphere();
  const mat = kitMat('namesign', () => new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.15, name: 'street name sign' }));
  if (atlas.texture && mat.map !== atlas.texture) {
    mat.map = atlas.texture;
    mat.needsUpdate = true;
  }
  if (!atlas.texture) mat.color.set('#0f6a3a');
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.name = 'street name signs';
  parent?.add(mesh);
  return {
    mesh,
    dispose() {
      mesh.removeFromParent();
      geo.dispose();
    },
  };
}

// ---- road paint and grime atlases -----------------------------------------------------------------

const PW = 1024, PH = 1024; // paint atlas
const PAINT = {
  line: uvRect(PW, PH, 0, 0, 64, 1024, 3),
  bar: uvRect(PW, PH, 64, 0, 192, 704, 3),
  only: uvRect(PW, PH, 192, 0, 704, 512, 3),
  stop: uvRect(PW, PH, 192, 512, 704, 1024, 3),
  ahead: uvRect(PW, PH, 704, 0, 864, 512, 3),
  left: uvRect(PW, PH, 864, 0, 1024, 512, 3),
  leftAhead: uvRect(PW, PH, 704, 512, 864, 1024, 3),
  bike: uvRect(PW, PH, 864, 512, 1024, 1024, 3),
};
PAINT.right = [PAINT.left[2], PAINT.left[1], PAINT.left[0], PAINT.left[3]]; // mirrored

let paintTex;
function paintTexture() {
  if (paintTex !== undefined) return paintTex;
  const c = canvas(PW, PH);
  if (!c) return (paintTex = null);
  const g = c.getContext('2d', { willReadFrequently: true });
  const n = noise2(5);
  g.fillStyle = '#fff';
  g.strokeStyle = '#fff';
  // A line (along v) with ragged edges, and a block for bars.
  const ragged = (x0, x1, y0, y1, amp) => {
    g.beginPath();
    for (let y = y0; y <= y1; y += 8) g.lineTo(x0 + amp * n(1, y / 13), y);
    for (let y = y1; y >= y0; y -= 8) g.lineTo(x1 - amp * n(7, y / 13), y);
    g.closePath();
    g.fill();
  };
  ragged(10, 54, 0, 1024, 5);
  ragged(76, 180, 8, 696, 8);
  // ONLY / STOP: letters tall along the lane.
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  fitText(g, 'ONLY', 448, 256 / 2.4, 480, 190, (s) => `bold ${s}px "Arial Narrow", Arial, sans-serif`, { stretchY: 2.4 });
  fitText(g, 'STOP', 448, 768 / 2.4, 480, 190, (s) => `bold ${s}px "Arial Narrow", Arial, sans-serif`, { stretchY: 2.4 });
  // Arrows (pointing up = forward).
  const arrow = (cx, path) => {
    g.save();
    g.translate(cx, 0);
    g.beginPath();
    path();
    g.fill();
    g.restore();
  };
  arrow(784, () => {
    g.moveTo(-16, 500);
    g.lineTo(16, 500);
    g.lineTo(16, 150);
    g.lineTo(52, 150);
    g.lineTo(0, 14);
    g.lineTo(-52, 150);
    g.lineTo(-16, 150);
    g.closePath();
  });
  arrow(944, () => {
    // Left turn: up the shaft, then a bend to the left with the head.
    g.moveTo(14, 500);
    g.lineTo(46, 500);
    g.lineTo(46, 230);
    g.quadraticCurveTo(46, 150, -20, 150);
    g.lineTo(-20, 196);
    g.lineTo(-78, 120);
    g.lineTo(-20, 44);
    g.lineTo(-20, 98);
    g.quadraticCurveTo(14, 98, 14, 160);
    g.closePath();
  });
  arrow(784, () => {
    // Left and ahead (lower cell).
    g.moveTo(10, 1012);
    g.lineTo(38, 1012);
    g.lineTo(38, 690);
    g.lineTo(66, 690);
    g.lineTo(24, 560);
    g.lineTo(-18, 690);
    g.lineTo(10, 690);
    g.lineTo(10, 840);
    g.quadraticCurveTo(-10, 790, -40, 790);
    g.lineTo(-40, 826);
    g.lineTo(-76, 764);
    g.lineTo(-40, 702);
    g.lineTo(-40, 742);
    g.quadraticCurveTo(10, 742, 10, 790);
    g.closePath();
  });
  // Bike with chevrons (shared lane marking).
  g.lineWidth = 9;
  g.lineCap = 'round';
  g.beginPath();
  g.arc(910, 900, 30, 0, Math.PI * 2);
  g.moveTo(1008, 900);
  g.arc(978, 900, 30, 0, Math.PI * 2);
  g.moveTo(910, 900);
  g.lineTo(938, 850);
  g.lineTo(972, 850);
  g.lineTo(978, 900);
  g.moveTo(938, 850);
  g.lineTo(944, 900);
  g.lineTo(972, 850);
  g.moveTo(934, 836);
  g.lineTo(950, 836);
  g.stroke();
  g.lineWidth = 12;
  for (const y of [640, 720]) {
    g.beginPath();
    g.moveTo(896, y + 40);
    g.lineTo(944, y);
    g.lineTo(992, y + 40);
    g.stroke();
  }
  wear(g, 0, 0, PW, PH, 0.42, 23);
  return (paintTex = canvasTexture(c));
}

// ---- road details --------------------------------------------------------------------------------

const WHITE = [0.93, 0.93, 0.9, 1], YELLOW = [0.88, 0.66, 0.14, 1];

/**
 * Markings and wear of every road of a layout (they replace city.js's dashes, edge lines and
 * crosswalk bars): double yellow center lines, white parking edge lines, continental crosswalks at
 * every intersection arm (each bar worn its own way), stop bars where three or more roads meet, ONLY /
 * STOP words and arrows in some lanes, a bike marking now and then; and (realistic) the wear of the
 * roads and sidewalks (street-wear.js: tone, tyre polish, oil, sealed cracks, patches, covers, drains,
 * gutters, stains, gum, tree grates, tactile pads) and the street life over them (street-life.js:
 * clutter, the lamps' light at night). Deterministic from the layout and e.seed.
 * Returns { meshes (the flat decal meshes: city.js makes them wet), update(dt, camera, night), dispose(), life }.
 */
export function buildRoadDetails({ e = {}, L, y0 = 0, parent = null, realistic = true } = {}) {
  const rand = mulberry32(((e.seed ?? 7) * 2654435761 + 0x5eed) >>> 0);
  const paint = new Decals();
  const { bs, rw } = L;
  const h = rw / 2;
  const parking = h > PARKING_W + 2;
  const edge = parking ? h - PARKING_W : h - 0.4; // white line from the center
  const off = parking ? (h - PARKING_W) / 2 : h / 2; // lane middle from the center
  const yP = y0 + 0.026;
  const nx = L.roadsX.length, nz = L.roadsZ.length;
  const arms = (i, j) => (j > 0) + (i < nx - 1) + (j < nz - 1) + (i > 0);
  // Does the approach arriving at node (i, j) from arm `from` (0 N, 1 E, 2 S, 3 W) have to stop (no road straight on)?
  const hasArm = (i, j, a) => (a === 0 ? j > 0 : a === 1 ? i < nx - 1 : a === 2 ? j < nz - 1 : i > 0);
  const tone = (c, k) => [c[0] * k, c[1] * k, c[2] * k, c[3]];
  const worn = (c) => tone(c, 0.82 + rand() * 0.18);
  /** A crosswalk bar: its own stretch of the worn bar cell, wheel paths wearing some bars more. */
  const barCell = () => {
    const [u0, v0, u1, v1] = PAINT.bar, f = rand() * 0.35;
    const c = [u0, v0 + (v1 - v0) * f, u1, v0 + (v1 - v0) * (f + 0.65)];
    return rand() < 0.5 ? [c[2], c[1], c[0], c[3]] : c;
  };

  /**
   * One road segment between two intersections: start point (sx, sz) on the center line at the
   * block edge, direction (ax, az), length bs. Lateral t: positive to the right of travel along A.
   * nodeA: the node behind the start ([i, j], arm of it the segment leaves by), nodeB likewise.
   */
  const segment = (sx, sz, ax, az, nodeA, nodeB) => {
    const rx = -az, rz = ax;
    const P = (s, t) => [sx + ax * s + rx * t, sz + az * s + rz * t];
    // Double yellow, edge lines.
    for (const t of [-0.15, 0.15]) {
      const [x0, z0] = P(5.4, t), [x1, z1] = P(bs - 5.4, t);
      paint.strip(x0, z0, x1, z1, yP, 0.1, PAINT.line, worn(YELLOW), 4, rand);
    }
    for (const t of [-edge, edge]) {
      const [x0, z0] = P(5.4, t), [x1, z1] = P(bs - 5.4, t);
      paint.strip(x0, z0, x1, z1, yP, 0.12, PAINT.line, worn(WHITE), 4, rand);
    }
    // Crosswalk ladders at both ends; the bars in the wheel paths more worn.
    const nBars = Math.max(2, Math.floor((rw - 1.8) / 1.1));
    for (const sc of [2.2, bs - 2.2]) {
      for (let k = 0; k < nBars; k++) {
        const t = -((nBars - 1) * 1.1) / 2 + k * 1.1;
        const [x, z] = P(sc, t);
        const wheel = Math.min(Math.abs(Math.abs(t) - off - 0.85), Math.abs(Math.abs(t) - off + 0.85)) < 0.6;
        const c = worn(WHITE);
        c[3] = realistic ? (wheel ? 0.55 + rand() * 0.25 : 0.8 + rand() * 0.2) : 1;
        paint.quad(x, yP, z, ax, az, 0.55, 3.0, realistic ? barCell() : PAINT.bar, c);
      }
    }
    // Arriving lanes: +A at nodeB (right side, t = +off), -A at nodeA (t = -off).
    for (const [node, dir] of [[nodeB, 1], [nodeA, -1]]) {
      const [ni, nj, fromArm] = node;
      const na = arms(ni, nj);
      const mustStop = !hasArm(ni, nj, (fromArm + 2) % 4); // no road straight on: the road ends here
      if (na < 3 || (na === 3 && !mustStop)) continue; // corners and the through road of a T: no stop line
      const sBar = dir > 0 ? bs - CROSSWALK_LEN - 0.6 : CROSSWALK_LEN + 0.6; // just before the crosswalk
      const ta = 0.3, tb = edge - 0.1;
      const [x, z] = P(sBar, dir * (ta + tb) / 2);
      paint.quad(x, yP, z, rx, rz, 0.45, tb - ta, PAINT.bar, worn(WHITE));
      // Words and arrows, read by the driver moving along dir * A.
      const dax = ax * dir, daz = az * dir;
      const at = (back) => P(sBar - dir * back, dir * off);
      const roll = rand();
      if (mustStop) {
        const [wx, wz] = at(3.0);
        paint.quad(wx, yP, wz, dax, daz, 2.2, 2.6, PAINT.stop, worn(WHITE));
      } else if (roll < 0.34) {
        const kind = ['left', 'right', 'leftAhead', 'ahead'][Math.floor(rand() * 4)];
        const [ax2, az2] = at(kind === 'ahead' ? 6 : 9.5);
        paint.quad(ax2, yP, az2, dax, daz, 1.15, 3.6, PAINT[kind], worn(WHITE));
        if (kind === 'left' || kind === 'right') {
          const [wx, wz] = at(3.2);
          paint.quad(wx, yP, wz, dax, daz, 1.8, 2.6, PAINT.only, worn(WHITE));
        }
      }
    }
    if (rand() < 0.06) {
      const dir = rand() < 0.5 ? 1 : -1;
      const [x, z] = P(bs / 2 + (rand() - 0.5) * 20, dir * (edge - 0.9));
      paint.quad(x, yP, z, ax * dir, az * dir, 1.0, 3.0, PAINT.bike, worn(WHITE));
    }
  };

  const { x0, z0 } = L;
  // North-south roads (along +Z): segment j between nodes (i, j) and (i, j + 1).
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz - 1; j++) {
      const za = z0 + rw + j * (bs + rw);
      segment(L.roadsX[i], za, 0, 1, [i, j, 2], [i, j + 1, 0]);
    }
  }
  // East-west roads (along +X).
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const xa = x0 + rw + i * (bs + rw);
      segment(xa, L.roadsZ[j], 1, 0, [i, j, 1], [i + 1, j, 3]);
    }
  }

  const meshes = [];
  const make = (decals, material, order, name) => {
    if (!decals.n) return;
    material.name = name;
    const mesh = new THREE.Mesh(decals.geometry(), material);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.renderOrder = order;
    mesh.name = name;
    mesh.raycast = () => {};
    parent?.add(mesh);
    meshes.push(mesh);
  };
  const decalMat = (map, order, extra) =>
    new THREE.MeshStandardMaterial({ map, color: '#ffffff', vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 - order, polygonOffsetUnits: -2 - order, ...extra });
  let life = null;
  if (realistic) {
    const placed = cityProps(e, L).props;
    make(streetWear({ e, L, y0, props: placed }), wearMaterial(), 1, 'street wear');
    life = buildStreetLife({ e, L, y0, parent, props: placed, heads: lampHeads });
  }
  make(paint, decalMat(paintTexture(), 2, { roughness: 0.62 }), 2, 'road paint');
  return {
    meshes,
    life,
    update(dt, camera, night) {
      life?.update(dt, camera, night);
    },
    dispose() {
      for (const m of meshes) {
        m.removeFromParent();
        m.geometry.dispose();
        m.material.dispose(); // (the atlas textures are shared and kept)
      }
      meshes.length = 0;
      life?.dispose();
      life = null;
    },
  };
}

// ---- curbs ----------------------------------------------------------------------------------------

/**
 * Curbs around every block: a battered face from the road surface up, a rounded arris and a 0.3 m
 * top band just above the sidewalk (they replace city.js's flat curb walls). Mitred at the corners.
 * UVs in meters / tile for `material` (city.js SURFACES.curb: tile 1.23). One mesh.
 * Returns { mesh, dispose() }.
 */
export function buildCurbs({ L, y0 = 0, parent = null, material, tile = 1.23 } = {}) {
  // Profile: [outward offset from the block edge, height above y0].
  const prof = [[0.03, 0.02], [0.012, CURB_H - 0.035], [0.003, CURB_H - 0.014], [-0.012, CURB_H - 0.002], [-0.03, CURB_H + 0.003], [-0.3, CURB_H + 0.003]];
  const vs = [0];
  for (let k = 1; k < prof.length; k++) vs.push(vs[k - 1] + Math.hypot(prof[k][0] - prof[k - 1][0], prof[k][1] - prof[k - 1][1]));
  // Smooth normals on the rounded part, flat on the face and the top.
  const nrm = prof.map((_, k) => {
    const a = prof[Math.max(0, k - 1)], b = prof[Math.min(prof.length - 1, k + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    return [dy / l, -dx / l]; // (out, up): the outward side of a profile running out-and-down -> up-and-in
  });
  nrm[nrm.length - 1] = [0, 1];
  nrm[nrm.length - 2] = [0, 1];
  const pos = [], nor = [], uv = [], idx = [];
  let base = 0;
  const side = (ax, az, bx, bz, ox, oz) => {
    // Edge from a to b (block corners), outward normal (ox, oz); mitred ends: points shift by the offset along the edge too.
    const len = Math.hypot(bx - ax, bz - az), dx = (bx - ax) / len, dz = (bz - az) / len;
    for (let k = 0; k < prof.length; k++) {
      const [o, y] = prof[k];
      const [no, ny] = nrm[k];
      for (const end of [0, 1]) {
        const ex = end ? bx + dx * o : ax - dx * o, ez = end ? bz + dz * o : az - dz * o;
        pos.push(ex + ox * o, y0 + y, ez + oz * o);
        // The profile's normal: `no` outward (along the block's outward normal), `ny` up.
        const nl = Math.hypot(no, ny) || 1;
        nor.push((ox * no) / nl, ny / nl, (oz * no) / nl);
        uv.push((end ? len + o : -o) / tile, vs[k] / tile);
      }
    }
    for (let k = 0; k < prof.length - 1; k++) {
      const a = base + k * 2, b = a + 1, c = a + 3, d = a + 2;
      idx.push(a, b, c, a, c, d);
    }
    base += prof.length * 2;
  };
  for (const b of L.blocks) {
    side(b.x1, b.z2, b.x2, b.z2, 0, 1);
    side(b.x2, b.z1, b.x1, b.z1, 0, -1);
    side(b.x2, b.z2, b.x2, b.z1, 1, 0);
    side(b.x1, b.z1, b.x1, b.z2, -1, 0);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  // Wind every quad to face its normal.
  {
    const p = geo.attributes.position, n = geo.attributes.normal, I = geo.index.array;
    const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), N = new THREE.Vector3();
    for (let t = 0; t < I.length; t += 3) {
      A.fromBufferAttribute(p, I[t]);
      B.fromBufferAttribute(p, I[t + 1]);
      C.fromBufferAttribute(p, I[t + 2]);
      N.fromBufferAttribute(n, I[t]).add(C.clone().fromBufferAttribute(n, I[t + 2]));
      if (B.sub(A).cross(C.sub(A)).dot(N) < 0) [I[t + 1], I[t + 2]] = [I[t + 2], I[t + 1]];
    }
  }
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, material ?? new THREE.MeshStandardMaterial({ color: '#9a958c', roughness: 0.9 }));
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.name = 'curbs';
  parent?.add(mesh);
  return {
    mesh,
    dispose() {
      mesh.removeFromParent();
      geo.dispose();
    },
  };
}

// ---- shop signs -------------------------------------------------------------------------------------

/**
 * The storefront sign atlas (storefront.js signAtlas: shop names as masks, neon words), which facade.js
 * letters every kind of shop sign from.
 */
export function shopSignAtlas() {
  return signAtlas();
}

/** The material of the sign quads (storefront.js signMaterial): lit by night through setStreetKitNight(). */
export function shopSignMaterial() {
  const m = signMaterial();
  m.userData.setNight ??= (k) => setStorefrontNight(k);
  return m;
}

// ---- for checks -----------------------------------------------------------------------------------

/** Triangle count of parts (tools and tests). */
export function partsTriangles(parts) {
  return parts.reduce((n, p) => n + (p.geometry.index ? p.geometry.index.count : p.geometry.attributes.position.count) / 3, 0);
}

