// Roofs: their surfaces (membranes, gravel, pavers: roofMaterial, one for the city) and the plant
// that roof-plan.js puts on them, drawn into a building's existing batches (facade.js roofs), so a
// roof full of units, ducts and masts costs no draw calls of its own and comes down with its building
// (destruct-city.js cuts and drops whatever quads the building has).
//
// Roof quads carry rrect (the roof area: x1, z1, x2, z2: dark rims along parapets and walls) and
// rinfo (the surface color and how much gravel texture shows); the shader adds sheet seams, patched
// repairs, ponding stains and dirt.

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { loadTexture } from './assets.js';
import { wet, crisp, ANISOTROPY } from './realism.js';
import { ROOF_TYPES } from './city-styles.js';

const WEBGPU = GPU.on ? await import('three/webgpu') : null;
const col = (hex) => new THREE.Color(hex);
const GRAVEL = 'tarred_gravel';
const GRAVEL_AVG = '#403c36'; // the texture's mean color
export const ROOF_TILE = 2.2;

/** A roof area's quad with its surface attributes. info: { color (THREE.Color), tex } */
export function roofTop(batch, x1, z1, x2, z2, y, info) {
  batch.setAttr?.('rrect', [x1, z1, x2, z2]);
  batch.setAttr?.('rinfo', [info.color.r, info.color.g, info.color.b, info.tex]);
  batch.top(x1, z1, x2, z2, y, ROOF_TILE);
}

export const roofInfo = (type, tint = 0) => {
  const t = ROOF_TYPES[type] ?? ROOF_TYPES.gravel;
  return { color: col(t.color).multiplyScalar(1 + tint * 0.25), tex: t.tex };
};

// ---- the plant ------------------------------------------------------------------------------------

const UNIT_C = ['#aeb2b3', '#c6c0ad', '#d6d7d2', '#9ba39b', '#b9b6ae'].map(col);
const DARK = col('#2a2c2e');
const STEEL = col('#8f9497');
const GALV = col('#b3b7b9');

/** Box with its top, in the metal (vertex-colored) batch. */
function cbox(m, color, x1, z1, x2, z2, y, h) {
  m.current = color;
  m.box(x1, z1, x2, z2, y, h, 1);
}

/** A flat disc (fans, tank lids, the helipad's circle) as a fan of quads, y up. */
function disc(m, color, cx, cz, y, r, segs = 10, r0 = 0) {
  m.current = color;
  for (let k = 0; k < segs; k++) {
    const a0 = (k / segs) * Math.PI * 2, a1 = ((k + 1) / segs) * Math.PI * 2;
    const p = (a, rr) => [cx + Math.cos(a) * rr, y, cz + Math.sin(a) * rr];
    m.quad(p(a0, r0), p(a0, r), p(a1, r), p(a1, r0), [0, 1, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
  }
}

function cyl(m, color, cx, cz, y, r, h, segs = 12) {
  m.current = color;
  m.cylinder(cx, cz, y, r, h, segs, 1);
}

/**
 * Draws a roof plan (roof-plan.js) into a building's batches.
 * k = { c (the city context: metal, steel(), wood(), roof()), trim (a WallBatch of the trim texture),
 *       tT (its tile), tint }
 */
export function drawRoofPlan(rp, k) {
  const { c, trim, tT } = k;
  const m = c.metal;
  const roof = c.roof();
  for (const r of rp.roofs) roofTop(roof, r.x1, r.z1, r.x2, r.z2, r.y, roofInfo(r.type, k.tint));
  for (const it of rp.items) {
    const { x1, z1, x2, z2, y, h } = it;
    const w = x2 - x1, d = z2 - z1, cx = (x1 + x2) / 2, cz = (z1 + z2) / 2;
    switch (it.t) {
      case 'pent': {
        // Masonry or concrete walls, a coping, a door; plant rooms get louver bands.
        trim.streak = { y0: y, y1: y + h, a0: 0.2, a1: 0.6 };
        trim.box(x1, z1, x2, z2, y, h, tT);
        trim.streak = 0.25;
        roofTop(roof, x1 + 0.2, z1 + 0.2, x2 - 0.2, z2 - 0.2, y + h + 0.32, roofInfo(rp.type, k.tint));
        cbox(m, col('#8b8c88'), x1 - 0.08, z1 - 0.08, x2 + 0.08, z2 + 0.08, y + h, 0.3);
        if (it.big) {
          const lc = col(it.k < 0.5 ? '#6b7073' : '#8d8a80');
          const y0 = y + h * 0.35, y1 = y + h - 0.5;
          for (let s = 0; s < 4; s++) {
            const [ax, az, bx, bz, nx, nz] = [[x1, z2, x2, z2, 0, 1], [x2, z1, x1, z1, 0, -1], [x2, z2, x2, z1, 1, 0], [x1, z1, x1, z2, -1, 0]][s];
            const L = Math.hypot(bx - ax, bz - az), ux = (bx - ax) / L, uz = (bz - az) / L;
            const a = 0.6, b = L - 0.6;
            if (b - a < 1) continue;
            m.current = DARK;
            const P = (u, yy, dd) => [ax + ux * u + nx * dd, yy, az + uz * u + nz * dd];
            m.quad(P(a, y0, 0.02), P(b, y0, 0.02), P(b, y1, 0.02), P(a, y1, 0.02), [nx, 0, nz], [[0, 0], [1, 0], [1, 1], [0, 1]]);
            m.current = lc;
            for (let yy = y0 + 0.12; yy < y1 - 0.05; yy += 0.22) {
              m.quad(P(a, yy, 0.12), P(b, yy, 0.12), P(b, yy + 0.12, 0.04), P(a, yy + 0.12, 0.04), [nx * 0.6, 0.8, nz * 0.6], [[0, 0], [1, 0], [1, 1], [0, 1]]);
            }
          }
        } else {
          // A steel door on the longer side.
          m.current = col('#4a4e52');
          const along = w >= d;
          const u = along ? cx : cz;
          if (along) m.quad([u - 0.5, y, z2 + 0.02], [u + 0.5, y, z2 + 0.02], [u + 0.5, y + 2.1, z2 + 0.02], [u - 0.5, y + 2.1, z2 + 0.02], [0, 0, 1], [[0, 0], [1, 0], [1, 1], [0, 1]]);
          else m.quad([x2 + 0.02, y, u + 0.5], [x2 + 0.02, y, u - 0.5], [x2 + 0.02, y + 2.1, u - 0.5], [x2 + 0.02, y + 2.1, u + 0.5], [1, 0, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
        }
        break;
      }
      case 'unit': {
        const uc = UNIT_C[Math.floor(it.k * UNIT_C.length)];
        cbox(m, uc.clone().multiplyScalar(0.55), x1 + 0.1, z1 + 0.1, x2 - 0.1, z2 - 0.1, y, 0.18); // curb
        cbox(m, uc, x1, z1, x2, z2, y + 0.18, h - 0.18);
        const along = w >= d;
        const n = it.fans ?? 1, rf = Math.min(along ? d : w, (along ? w : d) / n) * 0.36;
        for (let f = 0; f < n; f++) {
          const t = (f + 0.5) / n;
          const fx = along ? x1 + w * t : cx, fz = along ? cz : z1 + d * t;
          disc(m, DARK, fx, fz, y + h + 0.01, rf, 10);
          disc(m, uc.clone().multiplyScalar(0.8), fx, fz, y + h + 0.02, rf * 0.25, 6);
        }
        // Coil grille along one side.
        m.current = uc.clone().multiplyScalar(0.62);
        if (along) m.quad([x1 + 0.15, y + 0.3, z2 + 0.01], [x2 - 0.15, y + 0.3, z2 + 0.01], [x2 - 0.15, y + h - 0.15, z2 + 0.01], [x1 + 0.15, y + h - 0.15, z2 + 0.01], [0, 0, 1], [[0, 0], [1, 0], [1, 1], [0, 1]]);
        else m.quad([x2 + 0.01, y + 0.3, z2 - 0.15], [x2 + 0.01, y + 0.3, z1 + 0.15], [x2 + 0.01, y + h - 0.15, z1 + 0.15], [x2 + 0.01, y + h - 0.15, z2 - 0.15], [1, 0, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
        break;
      }
      case 'ctower': {
        const body = col(it.k < 0.5 ? '#b9b4a6' : '#a7adb0');
        cbox(m, body.clone().multiplyScalar(0.5), x1, z1, x2, z2, y, 0.5);
        cbox(m, body, x1, z1, x2, z2, y + 0.5, h - 0.5);
        m.current = body.clone().multiplyScalar(0.7);
        // Louvered intake bands near the base.
        for (const [a, b2, n] of [[[x1, z2 + 0.01], [x2, z2 + 0.01], [0, 0, 1]], [[x2, z1 - 0.01], [x1, z1 - 0.01], [0, 0, -1]]]) {
          m.quad([a[0], y + 0.6, a[1]], [b2[0], y + 0.6, b2[1]], [b2[0], y + 0.6 + h * 0.35, b2[1]], [a[0], y + 0.6 + h * 0.35, a[1]], n, [[0, 0], [1, 0], [1, 1], [0, 1]]);
        }
        const along = w >= d, n = along ? Math.max(1, Math.round(w / d)) : Math.max(1, Math.round(d / w));
        const rf = Math.min(along ? d : w, (along ? w : d) / n) * 0.4;
        for (let f = 0; f < n; f++) {
          const t = (f + 0.5) / n;
          const fx = along ? x1 + w * t : cx, fz = along ? cz : z1 + d * t;
          cyl(m, body.clone().multiplyScalar(0.85), fx, fz, y + h, rf, 0.7, 12);
          disc(m, DARK, fx, fz, y + h + 0.55, rf * 0.97, 12);
        }
        break;
      }
      case 'tank': {
        const r = Math.min(w, d) / 2;
        const steel = c.steel();
        for (const [ox, oz] of [[-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]]) steel.box(cx + ox * r - 0.08, cz + oz * r - 0.08, cx + ox * r + 0.08, cz + oz * r + 0.08, y, 1.6, 1);
        cyl(m, it.k < 0.5 ? GALV : col('#c9c7bd'), cx, cz, y + 1.6, r, h - 1.6, 14);
        disc(m, STEEL, cx, cz, y + h, r, 14);
        break;
      }
      case 'wtank': {
        const steel = c.steel(), wood = c.wood();
        const tx = cx, tz = cz;
        for (const [ox, oz] of [[-1.2, -1.2], [1.2, -1.2], [-1.2, 1.2], [1.2, 1.2]]) steel.box(tx + ox - 0.12, tz + oz - 0.12, tx + ox + 0.12, tz + oz + 0.12, y, 3.2, 1);
        steel.box(tx - 1.7, tz - 1.7, tx + 1.7, tz + 1.7, y + 3.0, 0.2, 1);
        wood.cylinder(tx, tz, y + 3.2, 1.75, 3.6, 14, 1.5);
        wood.cone(tx, tz, y + 6.8, 1.95, 1.4, 14, 1.5);
        for (const hy of [3.6, 4.8, 6.0]) steel.cylinder(tx, tz, y + hy, 1.78, 0.06, 14, 1);
        break;
      }
      case 'duct':
        cbox(m, GALV, x1, z1, x2, z2, y, h);
        break;
      case 'vent':
        cbox(m, col(it.k < 0.5 ? '#5c5f61' : '#9a9d9e'), x1 + 0.08, z1 + 0.08, x2 - 0.08, z2 - 0.08, y, h);
        cbox(m, col('#47494b'), x1, z1, x2, z2, y + h, 0.08);
        break;
      case 'hatch':
        cbox(m, col('#7d8285'), x1, z1, x2, z2, y, h);
        break;
      case 'sky': {
        cbox(m, col('#8a8f92'), x1, z1, x2, z2, y, 0.25);
        m.current = col('#2b3a46');
        if (it.pyramid) m.pyramid(x1 + 0.05, z1 + 0.05, x2 - 0.05, z2 - 0.05, y + 0.25, h, 1);
        else m.box(x1 + 0.06, z1 + 0.06, x2 - 0.06, z2 - 0.06, y + 0.25, h * 0.4, 1);
        break;
      }
      case 'solar': {
        // A row of panels tilted toward the south (+z), on rails.
        m.current = col('#16202c');
        const along = w >= d;
        const lo = y + 0.3, hi = y + h;
        if (along) m.quad([x1, lo, z2], [x2, lo, z2], [x2, hi, z1], [x1, hi, z1], [0, 0.82, 0.57], [[0, 0], [1, 0], [1, 1], [0, 1]]);
        else m.quad([x1, lo, z1], [x1, lo, z2], [x1 + w, hi, z2], [x1 + w, hi, z1], [-0.57, 0.82, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
        cbox(m, col('#8f969b'), x1, along ? z1 : z1, along ? x2 : x1 + 0.1, along ? z1 + 0.1 : z2, y, h);
        break;
      }
      case 'deck':
        c.wood().top(x1, z1, x2, z2, y + h, 1.5);
        cbox(m, col('#5d4a38'), x1, z1, x2, z2, y, h - 0.01);
        break;
      case 'planter': {
        cbox(m, col(it.k < 0.5 ? '#4f4c48' : '#8b8580'), x1, z1, x2, z2, y, h);
        const g = col(['#4a6230', '#5a6e34', '#3e5a2c', '#6b7a3a'][Math.floor(it.k * 4)]);
        m.current = g;
        // Shrubs: a few lumps of green over the bed.
        const n = Math.max(1, Math.round(Math.max(w, d) / 0.9));
        for (let s = 0; s < n; s++) {
          const t = (s + 0.5) / n;
          const px = w >= d ? x1 + w * t : cx, pz = w >= d ? cz : z1 + d * t;
          const rr = Math.min(w, d) * (0.45 + 0.15 * ((s * 7 + it.k * 10) % 1));
          m.current = g.clone().multiplyScalar(0.85 + 0.3 * ((s * 0.37 + it.k) % 1));
          const hh = 0.5 + 0.7 * ((s * 0.61 + it.k) % 1);
          m.box(px - rr * 0.8, pz - rr * 0.8, px + rr * 0.8, pz + rr * 0.8, y + h, hh * 0.35, 1);
          m.pyramid(px - rr, pz - rr, px + rr, pz + rr, y + h + hh * 0.3, hh, 1);
        }
        break;
      }
      case 'heli': {
        // A raised deck with the markings: a white circle, an H, a yellow edge.
        cbox(m, col('#3f4245'), x1, z1, x2, z2, y, h);
        const yt = y + h + 0.01;
        disc(m, col('#e9e9e4'), cx, cz, yt, w * 0.36, 28, w * 0.36 - 0.45);
        m.current = col('#e9e9e4');
        const s = w * 0.12, t = w * 0.035;
        m.box(cx - s, cz - s * 1.5, cx - s + 2 * t, cz + s * 1.5, yt - 0.01, 0.02, 1);
        m.box(cx + s - 2 * t, cz - s * 1.5, cx + s, cz + s * 1.5, yt - 0.01, 0.02, 1);
        m.box(cx - s, cz - t, cx + s, cz + t, yt - 0.01, 0.02, 1);
        m.current = col('#d9b830');
        for (const [a, b2, e, f] of [[x1, z1, x2, z1 + 0.3], [x1, z2 - 0.3, x2, z2], [x1, z1, x1 + 0.3, z2], [x2 - 0.3, z1, x2, z2]]) m.box(a, b2, e, f, yt - 0.01, 0.02, 1);
        break;
      }
      case 'mast': {
        const steel = c.steel();
        if (it.big) {
          // A tapered lattice mast in three stages, red and white, with dishes.
          let s = Math.min(w, d) / 2, yy = y;
          for (let k2 = 0; k2 < 3; k2++) {
            const hh = h / 3;
            cbox(m, k2 % 2 ? col('#e6e2da') : col('#b23a2e'), cx - s, cz - s, cx + s, cz + s, yy, hh);
            yy += hh;
            s *= 0.6;
          }
          steel.box(cx - 0.05, cz - 0.05, cx + 0.05, cz + 0.05, yy, h * 0.25, 1);
          cbox(m, col('#d8d8d2'), cx + 0.3, cz - 0.4, cx + 0.45, cz + 0.4, y + h * 0.45, 0.8);
        } else {
          steel.box(cx - 0.07, cz - 0.07, cx + 0.07, cz + 0.07, y, h, 1);
          steel.box(cx - 0.4, cz - 0.03, cx + 0.4, cz + 0.03, y + h * 0.7, 0.05, 1);
          steel.box(cx - 0.3, cz - 0.03, cx + 0.3, cz + 0.03, y + h * 0.85, 0.05, 1);
        }
        break;
      }
      case 'pad': {
        m.current = col('#a9aaa6');
        for (let u = x1; u < x2 - 0.5; u += 0.9) m.box(u, z1, Math.min(x2, u + 0.8), z2, y, 0.03, 1);
        break;
      }
      default:
        break;
    }
  }
}

/** Far boxes of a roof plan's big pieces (facade.js impostorQuads). */
export function roofImpostorBoxes(rp) {
  const out = [];
  for (const it of rp.items) {
    if (!it.imp) continue;
    const tone = it.t === 'pent' ? '#8e8b84' : it.t === 'ctower' ? '#aaa79d' : it.t === 'wtank' ? '#5a4535' : it.t === 'heli' ? '#3f4245' : '#a7abad';
    const x1 = it.x1, z1 = it.z1, x2 = it.x2, z2 = it.z2;
    const sh = it.t === 'wtank' ? 1.0 : it.t === 'tank' ? (x2 - x1) * 0.15 : 0;
    out.push({ x1: x1 + sh, z1: z1 + sh, x2: x2 - sh, z2: z2 - sh, y: it.y, h: it.t === 'pent' ? it.h + 0.3 : it.h, tone });
  }
  return out;
}

// ---- the roof surface material ---------------------------------------------------------------------

let roofMat = null;

/** The roof surface material (one for the city): gravel, membranes and pavers by rinfo, rims by rrect. */
export function roofMaterial() {
  if (roofMat) return roofMat;
  const m = wet(GPU.on ? roofNodeMaterial() : roofGlslMaterial(), { puddles: false, walls: 0.35 });
  m.name = 'roofs';
  roofMat = m;
  const urls = { map: `/assets/ph/tex/${GRAVEL}/diff.jpg`, normalMap: `/assets/ph/tex/${GRAVEL}/nor_gl.jpg`, roughnessMap: `/assets/ph/tex/${GRAVEL}/rough.jpg` };
  for (const [slot, url] of Object.entries(urls)) {
    loadTexture(url, slot === 'map').then((t) => {
      if (!t) return;
      if (t.anisotropy < ANISOTROPY) (crisp(t), (t.needsUpdate = true));
      m.userData.setMap(slot, t);
    });
  }
  return m;
}

function blank(rgba, srgb) {
  const t = new THREE.DataTexture(new Uint8Array(rgba), 1, 1);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

function roofNodeMaterial() {
  const T = WEBGPU.TSL;
  const { Fn, attribute, texture, uv, positionWorld, vec2, vec3, vec4, float, fract, floor, sin, dot, mix, smoothstep, clamp, normalMap, min, max, abs, uniform } = T;
  const m = new WEBGPU.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0 });
  const mapN = texture(blank([96, 92, 86, 255], true), uv());
  const norN = texture(blank([128, 128, 255, 255], false), uv());
  const rouN = texture(blank([220, 220, 220, 255], false), uv());
  const texAvg = uniform(new THREE.Color(GRAVEL_AVG));
  let hasNormal = false;
  const info = Fn((builder) => (builder.geometry?.hasAttribute?.('rinfo') ? attribute('rinfo', 'vec4') : vec4(texAvg, 1)));
  const rect = Fn((builder) => (builder.geometry?.hasAttribute?.('rrect') ? attribute('rrect', 'vec4') : vec4(positionWorld.x.sub(9), positionWorld.z.sub(9), positionWorld.x.add(9), positionWorld.z.add(9))));
  m.userData.setMap = (slot, t) => {
    if (slot === 'map') mapN.value = t;
    else if (slot === 'normalMap') {
      norN.value = t;
      if (!hasNormal) {
        hasNormal = true;
        m.normalNode = normalMap(norN, vec2(info().w.mul(0.8).add(0.15)));
      }
    } else rouN.value = t;
    m.needsUpdate = true;
  };
  const hash = (p) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));
  const noise = (p) => {
    const i = floor(p), f = fract(p);
    const u = f.mul(f).mul(f.mul(-2).add(3));
    return mix(mix(hash(i), hash(i.add(vec2(1, 0))), u.x), mix(hash(i.add(vec2(0, 1))), hash(i.add(vec2(1, 1))), u.x), u.y);
  };
  const W = positionWorld;
  const surface = Fn(() => {
    const ri = info(), rr = rect();
    const tex = mapN.rgb;
    const lum = dot(tex, vec3(0.3, 0.59, 0.11));
    const avgL = dot(texAvg, vec3(0.3, 0.59, 0.11));
    // Gravel: the texture scaled to the roof's color; membranes: its color with a little grain.
    const gravel = tex.div(texAvg).mul(ri.rgb);
    const sheet = ri.rgb.mul(lum.div(avgL).sub(1).mul(0.18).add(1));
    const base = mix(sheet, gravel, ri.w);
    const seed = hash(rr.xy.mul(0.137));
    // Membrane sheets ~3 m wide (along x or z per roof) with lapped seams.
    const along = mix(W.x, W.z, smoothstep(0.45, 0.55, seed));
    const sd = abs(fract(along.div(3.05).add(seed)).sub(0.5)).mul(3.05);
    const seam = smoothstep(1.43, 1.5, sd).mul(float(1).sub(ri.w)).mul(0.12);
    // Patched repairs and ponding stains, large-scale dirt.
    const p = W.xz;
    const patch = smoothstep(0.73, 0.76, noise(p.mul(0.16).add(seed.mul(41))));
    const pond = smoothstep(0.55, 0.85, noise(p.mul(0.33).add(seed.mul(17)))).mul(0.22);
    const dirt = noise(p.mul(0.06).add(seed.mul(7))).sub(0.5).mul(0.3).add(noise(p.mul(0.5)).sub(0.5).mul(0.08));
    // Rims: dirt and shade along parapets and walls.
    const e = min(min(W.x.sub(rr.x), rr.z.sub(W.x)), min(W.z.sub(rr.y), rr.w.sub(W.z)));
    const rim = float(1).sub(smoothstep(0, 1.8, e)).mul(0.38);
    const shade = float(1).sub(seam).sub(pond).sub(rim).add(dirt).mul(mix(float(1), float(0.82), patch));
    return vec4(base.mul(max(shade, 0.2)), patch);
  });
  const s = surface();
  m.colorNode = vec4(s.rgb, 1);
  m.roughnessNode = clamp(mix(float(0.62), rouN.g, info().w).add(s.w.mul(0.08)), 0.35, 1);
  return m;
}

function roofGlslMaterial() {
  const m = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85, metalness: 0 });
  m.userData.setMap = (slot, t) => {
    m[slot] = t;
    m.needsUpdate = true;
  };
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 rinfo;\nattribute vec4 rrect;\nvarying vec4 vRinfo;\nvarying vec4 vRrect;\nvarying vec3 vRw;')
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
        vRinfo = rinfo; vRrect = rrect;
        vRw = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vRinfo; varying vec4 vRrect; varying vec3 vRw;
        float rfHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
        float rfNoise( vec2 p ) {
          vec2 i = floor( p ), f = fract( p );
          vec2 u = f * f * ( 3.0 - 2.0 * f );
          return mix( mix( rfHash( i ), rfHash( i + vec2( 1.0, 0.0 ) ), u.x ), mix( rfHash( i + vec2( 0.0, 1.0 ) ), rfHash( i + vec2( 1.0 ) ), u.x ), u.y );
        }`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        {
          vec3 avg = vec3( 0.051, 0.045, 0.036 );
          vec3 tex = diffuseColor.rgb;
          float lum = dot( tex, vec3( 0.3, 0.59, 0.11 ) ), avgL = dot( avg, vec3( 0.3, 0.59, 0.11 ) );
          vec3 base = mix( vRinfo.rgb * ( 1.0 + ( lum / avgL - 1.0 ) * 0.18 ), tex / avg * vRinfo.rgb, vRinfo.w );
          float seed = rfHash( vRrect.xy * 0.137 );
          float along = mix( vRw.x, vRw.z, smoothstep( 0.45, 0.55, seed ) );
          float sd = abs( fract( along / 3.05 + seed ) - 0.5 ) * 3.05;
          float seam = smoothstep( 1.43, 1.5, sd ) * ( 1.0 - vRinfo.w ) * 0.12;
          vec2 p = vRw.xz;
          float rPatch = smoothstep( 0.73, 0.76, rfNoise( p * 0.16 + seed * 41.0 ) );
          float pond = smoothstep( 0.55, 0.85, rfNoise( p * 0.33 + seed * 17.0 ) ) * 0.22;
          float dirt = ( rfNoise( p * 0.06 + seed * 7.0 ) - 0.5 ) * 0.3 + ( rfNoise( p * 0.5 ) - 0.5 ) * 0.08;
          float e = min( min( vRw.x - vRrect.x, vRrect.z - vRw.x ), min( vRw.z - vRrect.y, vRrect.w - vRw.z ) );
          float rim = ( 1.0 - smoothstep( 0.0, 1.8, e ) ) * 0.38;
          diffuseColor.rgb = base * max( ( 1.0 - seam - pond - rim + dirt ) * mix( 1.0, 0.82, rPatch ), 0.2 );
        }`);
  };
  m.customProgramCacheKey = () => 'roof-surface-v2';
  return m;
}
