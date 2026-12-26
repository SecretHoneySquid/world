// What blasts and shots leave on the ground (docs/destruction.md), browser half. destruct-terrain.js
// loads this; server/destruct-terrain.js decides where marks go.
//
//   '@marks'      Record "@marks", data.m = [[x, y, z, R, kind, owner?], ...] (destruct-ground.js):
//                 where the ground does not dent, a blast leaves a mark. Each is a decal draped over
//                 the surface (scorch, streaks, cracks, the broken middle: one texture per kind,
//                 drawn here on a canvas) and chunks of rubble in and around it. Kinds: 'a' asphalt
//                 (roads), 'p' paving (sidewalks, plazas), 'g' grass (city parks: torn turf and
//                 clods), 'f' a placed object's floor (found by a ray down, the decal kept to the
//                 floor), 'd' bare ground. In capitals ('A', 'P', ...): a building landed there,
//                 crushed, cracked and patched, nothing burnt (no scorch, embers, smoke or sparks).
//                 A mark around a pit (destruct-pits.js: a blast broke through a city surface) has no
//                 painted broken middle (the pit is the middle) and its decals are cut open over it.
//   pits          destruct-pits.js's pits (pitList()): heaved slabs of the broken surface tipped up
//                 around the opening, chunks thrown out, gravel in the bottom; a landing's pit's sink
//                 away as it fills.
//   craters       destruct-terrain.js hands over its crater list (setCraters): clods of dirt thrown
//                 out over each rim.
//   live          A new mark or crater: its rubble flies out of the middle and lands where a
//                 reload or a late joiner sees it (all of it is worked out from the list, seeded by
//                 position), embers glow in it and cool over half a minute (what shows a blast at
//                 night), smoke and dust rise.
//   impact(hit)   A shot or a swing on the ground (equip.js, through destruction.impact): dirt kicked
//                 up from soil and grass, sparks and chips off asphalt and paving, and a small mark
//                 that fades (only while destruction is on). Local and cosmetic: nothing is sent.
//
// Draw calls: one per mark kind in view (merged decals), two for rubble, and while they are there the
// embers, the flying chips and the shot marks. Nothing here has a collider: rubble is walked over.

import * as THREE from 'three';
import { destruction, puffs } from './destruction.js';
import { hooks } from './interact-api.js';
import { marksOf, MARK_KINDS, crushed } from './destruct-ground.js';
import { holeMaterial, pitDent, pitList, pitVersion, pitEdge } from './destruct-pits.js';
import { zoneAt } from './zones.js';
import { rng, seedOf } from './destruct-data.js';

const KEY = '@marks';
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _v = new THREE.Vector3(), _c = new THREE.Color();
const HARD = new Set(['a', 'p', 'f', 'A', 'P', 'F']);
const CITY = new Set(['a', 'p', 'g', 'A', 'P', 'G']); // marks on a city surface (pits may lie under them)
const FLOOR_TOL = 0.22; // m: a floor point further than this from the mark's middle is off the floor

let E = null; // entities.js
const stats = { marks: 0, craters: 0, pieces: 0, decalVerts: 0, impacts: 0, max: {} };
function timed(name, fn) {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    if (!(stats.max[name] >= ms)) stats.max[name] = +ms.toFixed(2);
  }
}

// ---- textures (drawn once per kind, on first use or while idle) -----------------------------------------

// The broken middle shows what lies under the surface (gravel, sand, earth), lighter than the scorch
// around it, and pulverized dust rings it: the mark reads on dark asphalt and at night too.
const PAL = {
  a: { soot: [10, 9, 8], dust: [160, 154, 143], hole: '#5f564b', speck: ['#80776a', '#2b2621', '#9c9384', '#463f37', '#6d655a'], crack: 'rgba(5,5,5,0.95)', hi: 'rgba(190,184,172,0.4)', cracks: 14, holeR: 0.42 },
  p: { soot: [14, 12, 10], dust: [210, 203, 190], hole: '#73614b', speck: ['#8f7d63', '#3a3024', '#ada592', '#5e4e3c'], crack: 'rgba(16,14,12,0.95)', hi: 'rgba(240,235,225,0.4)', cracks: 12, holeR: 0.38, joints: true },
  f: { soot: [14, 13, 12], dust: [196, 190, 180], hole: '#625950', speck: ['#827a70', '#2a2622', '#a39b90'], crack: 'rgba(10,9,8,0.92)', hi: 'rgba(230,225,215,0.35)', cracks: 10, holeR: 0.32 },
  g: { soot: [14, 11, 7], dust: [125, 104, 72], hole: '#4c3825', speck: ['#6e5539', '#22170e', '#85694a', '#4a5a26'], crack: null, cracks: 0, holeR: 0.46, burnt: true },
  d: { soot: [14, 12, 9], dust: [150, 128, 98], hole: '#53402c', speck: ['#735a3e', '#241a10', '#8c7252'], crack: null, cracks: 0, holeR: 0.44 },
};
// A building landing: crushed and patched, no soot. patch: the healed middle (where its pit closed): a
// shade off the surface around it, soft-edged (at 90 % black, many of them read as black holes from above).
const CRUSH = {
  A: { dust: [150, 145, 135], patch: 'rgba(30,30,32,0.34)', seam: 'rgba(110,107,100,0.35)', crack: 'rgba(6,6,6,0.85)', hi: 'rgba(175,170,160,0.3)', cracks: 16 },
  P: { dust: [200, 194, 182], patch: 'rgba(176,170,158,0.28)', seam: 'rgba(60,55,48,0.35)', crack: 'rgba(20,18,15,0.85)', hi: 'rgba(235,230,220,0.3)', cracks: 12, pavers: true },
  G: { dust: [120, 100, 70], patch: 'rgba(92,70,44,0.62)', seam: null, crack: null, cracks: 0, soil: true },
  F: { dust: [190, 184, 174], patch: null, seam: null, crack: 'rgba(12,11,10,0.85)', hi: 'rgba(225,220,210,0.3)', cracks: 12 },
  D: { dust: [150, 128, 98], patch: 'rgba(90,70,48,0.45)', seam: null, crack: null, cracks: 0, soil: true },
};

function canvasOf(n) {
  const c = document.createElement('canvas');
  c.width = c.height = n;
  return c;
}

function texOf(canvas) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function blob(g, x, y, rad, rgba) {
  const grad = g.createRadialGradient(x, y, 0, x, y, rad);
  grad.addColorStop(0, rgba(1));
  grad.addColorStop(1, rgba(0));
  g.fillStyle = grad;
  g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
}

/** A jagged crack out of (x, y) along angle a for len px, width w0 tapering; branches sometimes. Returns its points. */
function crack(g, r, x, y, a, len, w0, color, hi, depth = 0) {
  const pts = [[x, y]];
  let d = 0;
  while (d < len) {
    const seg = 7 + r() * 11;
    a += (r() - 0.5) * 0.7;
    x += Math.cos(a) * seg;
    y += Math.sin(a) * seg;
    d += seg;
    pts.push([x, y]);
  }
  for (const [off, style] of hi ? [[1.2, hi], [0, color]] : [[0, color]]) {
    g.strokeStyle = style;
    for (let i = 1; i < pts.length; i++) {
      g.lineWidth = Math.max(0.6, w0 * (1 - i / pts.length));
      g.beginPath();
      g.moveTo(pts[i - 1][0] + off, pts[i - 1][1] + off);
      g.lineTo(pts[i][0] + off, pts[i][1] + off);
      g.stroke();
    }
  }
  if (depth < 2) {
    const nb = r() < 0.5 ? 1 : r() < 0.4 ? 2 : 0;
    for (let k = 0; k < nb; k++) {
      const at = pts[1 + Math.floor(r() * (pts.length - 2))] ?? pts[0];
      crack(g, r, at[0], at[1], a + (r() < 0.5 ? -1 : 1) * (0.5 + r() * 0.6), len * (0.3 + r() * 0.3), w0 * 0.6, color, hi, depth + 1);
    }
  }
  return pts;
}

/**
 * The decal of a blast mark of one kind (512 x 512): scorch, streaks, the broken middle, cracks; the
 * edge fades out. pit: a pit lies under its middle (no broken middle painted: the hole is real).
 */
function drawMark(kind, pit = false) {
  if (CRUSH[kind]) return drawCrush(kind);
  const N = 512, C = N / 2, P = PAL[kind];
  const c = canvasOf(N), g = c.getContext('2d');
  const r = rng(seedOf('mark', kind));
  const soot = (a) => (k) => `rgba(${P.soot.join(',')},${a * k})`;
  // Scorch: dark in the middle, fading out, broken up by blotches.
  const grad = g.createRadialGradient(C, C, 0, C, C, C * 0.95);
  grad.addColorStop(0, `rgba(${P.soot.join(',')},0.97)`);
  grad.addColorStop(0.5, `rgba(${P.soot.join(',')},0.95)`);
  grad.addColorStop(0.8, `rgba(${P.soot.join(',')},0.72)`);
  grad.addColorStop(0.93, `rgba(${P.soot.join(',')},0.3)`);
  grad.addColorStop(1, `rgba(${P.soot.join(',')},0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, N, N);
  for (let i = 0; i < 80; i++) {
    const a = r() * TAU, d = (0.25 + r() * 0.62) * C;
    blob(g, C + Math.cos(a) * d, C + Math.sin(a) * d, (0.06 + r() * 0.16) * C, soot((0.25 + r() * 0.35) * (1 - d / C)));
  }
  if (P.burnt) {
    // Burnt, dried-out grass around the torn turf.
    for (let i = 0; i < 70; i++) {
      const a = r() * TAU, d = (0.42 + r() * 0.5) * C;
      blob(g, C + Math.cos(a) * d, C + Math.sin(a) * d, (0.05 + r() * 0.1) * C, (k) => `rgba(118,92,44,${0.32 * k})`);
    }
  }
  // Streaks thrown out of the middle.
  for (let i = 0; i < 60; i++) {
    const a = r() * TAU, w = 0.012 + r() * 0.035, d0 = 0.22 * C, d1 = (0.55 + r() * 0.43) * C;
    g.fillStyle = `rgba(${P.soot.join(',')},${0.16 + r() * 0.26})`;
    g.beginPath();
    g.moveTo(C + Math.cos(a - w) * d0, C + Math.sin(a - w) * d0);
    g.lineTo(C + Math.cos(a + w) * d0, C + Math.sin(a + w) * d0);
    g.lineTo(C + Math.cos(a) * d1, C + Math.sin(a) * d1);
    g.closePath();
    g.fill();
  }
  // Pulverized surface: a pale, blotchy ring of dust around the broken middle (fainter around a real
  // pit, whose own rubble rings it).
  for (let i = 0; i < 90; i++) {
    const a = r() * TAU, d = (P.holeR * (0.85 + r() * 1.15)) * C;
    blob(g, C + Math.cos(a) * d, C + Math.sin(a) * d, (0.05 + r() * 0.1) * C, (k) => `rgba(${P.dust.join(',')},${(0.3 + r() * 0.35) * k * (pit ? 0.4 : 1)})`);
  }
  if (P.joints) {
    // Paving joints, knocked out of line near the middle.
    g.strokeStyle = 'rgba(0,0,0,0.28)';
    g.lineWidth = 1.5;
    const T = 46;
    for (let i = -6; i <= 6; i++) {
      for (let j = -6; j <= 6; j++) {
        const x = C + i * T, y = C + j * T, d = Math.hypot(x - C, y - C) / C;
        if (d > 0.85 || d < P.holeR * 0.9) continue;
        const sh = (1 - d) * 10;
        g.strokeRect(x + (r() - 0.5) * sh, y + (r() - 0.5) * sh, T, T);
      }
    }
  }
  // The broken middle: an uneven hole of torn-up surface, gravel and earth.
  const hole = [];
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * TAU, rr = P.holeR * C * (0.72 + 0.5 * r());
    hole.push([C + Math.cos(a) * rr, C + Math.sin(a) * rr]);
  }
  const path = () => {
    g.beginPath();
    hole.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
  };
  if (pit) {
    // The real hole is cut in the middle: cracks run out from about its edge.
    g.lineCap = 'round';
    for (let i = 0; i < (P.cracks ? P.cracks + 4 : 0); i++) {
      const [x, y] = hole[Math.floor(r() * hole.length)];
      const a = Math.atan2(y - C, x - C) + (r() - 0.5) * 0.4;
      crack(g, r, x, y, a, (0.3 + r() * 0.36) * C, 2.6 + r() * 2, P.crack, P.hi);
    }
    for (let i = 0; i < (P.cracks ? 0 : 140); i++) {
      // Earth thrown out of the pit: clods and spatters.
      const a = r() * TAU, d = (P.holeR * 1.1 + r() * 0.45) * C, s = 2 + r() * 7;
      g.fillStyle = P.speck[Math.floor(r() * P.speck.length)];
      g.globalAlpha = (0.5 + r() * 0.5) * (1 - d / C);
      g.beginPath();
      g.arc(C + Math.cos(a) * d, C + Math.sin(a) * d, s / 2, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;
    return fadeEdge(g, N, C, c);
  }
  g.save();
  path();
  g.fillStyle = P.hole;
  g.fill();
  g.clip();
  for (let i = 0; i < 1400; i++) {
    const a = r() * TAU, d = Math.sqrt(r()) * P.holeR * C * 1.25, s = 1 + r() * 3.5;
    g.fillStyle = P.speck[Math.floor(r() * P.speck.length)];
    g.globalAlpha = 0.55 + r() * 0.45;
    g.fillRect(C + Math.cos(a) * d - s / 2, C + Math.sin(a) * d - s / 2, s, s);
  }
  g.globalAlpha = 1;
  // Painted depth: darker toward the middle, so it reads as a pit.
  const depth = g.createRadialGradient(C, C, 0, C, C, P.holeR * C * 1.1);
  depth.addColorStop(0, 'rgba(0,0,0,0.6)');
  depth.addColorStop(0.7, 'rgba(0,0,0,0.25)');
  depth.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = depth;
  g.fillRect(0, 0, N, N);
  g.restore();
  // Broken edges catch the light.
  g.strokeStyle = P.hi ?? 'rgba(130,105,70,0.35)';
  g.lineWidth = 3;
  path();
  g.stroke();
  g.lineCap = 'round';
  for (let i = 0; i < P.cracks; i++) {
    const k = Math.floor(r() * hole.length), [x, y] = hole[k];
    const a = Math.atan2(y - C, x - C) + (r() - 0.5) * 0.4;
    crack(g, r, x, y, a, (0.28 + r() * 0.36) * C, 2.5 + r() * 2, P.crack, P.hi);
  }
  if (!P.cracks) {
    // Earth thrown out: clods and spatters around the hole.
    for (let i = 0; i < 120; i++) {
      const a = r() * TAU, d = (P.holeR + r() * 0.5) * C, s = 2 + r() * 7;
      g.fillStyle = P.speck[Math.floor(r() * P.speck.length)];
      g.globalAlpha = (0.5 + r() * 0.5) * (1 - d / C);
      g.beginPath();
      g.arc(C + Math.cos(a) * d, C + Math.sin(a) * d, s / 2, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;
  }
  return fadeEdge(g, N, C, c);
}

/** The square's corners never show: the edge fades out. */
function fadeEdge(g, N, C, c) {
  g.globalCompositeOperation = 'destination-in';
  const fade = g.createRadialGradient(C, C, C * 0.78, C, C, C);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = fade;
  g.fillRect(0, 0, N, N);
  g.globalCompositeOperation = 'source-over';
  return c;
}

/**
 * Where a building landed (capital kinds): no soot. Pulverized dust around, a patch in the middle where
 * the pit it dug filled again (fresh asphalt with its seam, re-laid pavers, raked soil) and cracks
 * running out of it.
 */
function drawCrush(kind) {
  const N = 512, C = N / 2, P = CRUSH[kind];
  const c = canvasOf(N), g = c.getContext('2d');
  const r = rng(seedOf('crush', kind));
  for (let i = 0; i < 110; i++) {
    const a = r() * TAU, d = Math.sqrt(r()) * 0.9 * C;
    blob(g, C + Math.cos(a) * d, C + Math.sin(a) * d, (0.05 + r() * 0.12) * C, (k) => `rgba(${P.dust.join(',')},${(0.18 + r() * 0.3) * k * (1 - (0.6 * d) / C)})`);
  }
  // The patch: an uneven polygon over where the pit was.
  const patch = [];
  for (let k = 0; k < 22; k++) {
    const a = (k / 22) * TAU, rr = C * (0.66 + 0.16 * r());
    patch.push([C + Math.cos(a) * rr, C + Math.sin(a) * rr]);
  }
  const path = () => {
    g.beginPath();
    patch.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
  };
  if (P.patch) {
    g.filter = 'blur(5px)'; // a soft edge
    path();
    g.fillStyle = P.patch;
    g.fill();
    g.filter = 'none';
    g.save();
    path();
    g.clip();
    if (P.pavers) {
      // Re-laid pavers: a cleaner grid, a little off the old one.
      g.strokeStyle = 'rgba(40,36,30,0.3)';
      g.lineWidth = 1.6;
      const Tp = 40;
      for (let x = -Tp; x < N + Tp; x += Tp) for (let y = -Tp; y < N + Tp; y += Tp) g.strokeRect(x + 7 + (r() - 0.5) * 2, y + 11 + (r() - 0.5) * 2, Tp, Tp);
    } else if (P.soil) {
      for (let i = 0; i < 700; i++) {
        const a = r() * TAU, d = Math.sqrt(r()) * C * 0.8, s = 1 + r() * 3;
        g.fillStyle = r() < 0.15 ? 'rgba(70,95,40,0.8)' : `rgba(${60 + r() * 40},${45 + r() * 30},${28 + r() * 20},0.7)`;
        g.fillRect(C + Math.cos(a) * d, C + Math.sin(a) * d, s, s);
      }
    } else {
      // Fresh asphalt: finer, a few lighter specks of its stone.
      for (let i = 0; i < 900; i++) {
        const a = r() * TAU, d = Math.sqrt(r()) * C * 0.82, s = 0.8 + r() * 1.6, v = 40 + r() * 50;
        g.fillStyle = `rgba(${v},${v},${v},0.2)`;
        g.fillRect(C + Math.cos(a) * d, C + Math.sin(a) * d, s, s);
      }
    }
    g.restore();
    if (P.seam) {
      g.strokeStyle = P.seam;
      g.lineWidth = 2.5;
      path();
      g.stroke();
    }
  }
  g.lineCap = 'round';
  for (let i = 0; i < P.cracks; i++) {
    const [x, y] = patch[Math.floor(r() * patch.length)];
    const a = Math.atan2(y - C, x - C) + (r() - 0.5) * 0.5;
    crack(g, r, x, y, a, (0.18 + r() * 0.3) * C, 2 + r() * 2, P.crack, P.hi);
  }
  if (!P.cracks) {
    // Torn turf and earth thrown out.
    for (let i = 0; i < 90; i++) {
      const a = r() * TAU, d = (0.7 + r() * 0.3) * C, s = 2 + r() * 6;
      g.fillStyle = r() < 0.3 ? 'rgba(66,84,36,0.8)' : 'rgba(84,64,40,0.75)';
      g.globalAlpha = 1 - (d / C) * 0.5;
      g.beginPath();
      g.arc(C + Math.cos(a) * d, C + Math.sin(a) * d, s / 2, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;
  }
  return fadeEdge(g, N, C, c);
}

/** Embers: glowing cracks and hot spots on black (drawn additively). */
function drawEmbers() {
  const N = 256, C = N / 2;
  const c = canvasOf(N), g = c.getContext('2d');
  const r = rng(seedOf('embers'));
  g.fillStyle = '#000';
  g.fillRect(0, 0, N, N);
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 26; i++) {
    const a = r() * TAU, d = Math.sqrt(r()) * C * 0.5;
    blob(g, C + Math.cos(a) * d, C + Math.sin(a) * d, (0.05 + r() * 0.12) * C, (k) => `rgba(255,${110 + Math.floor(r() * 60)},30,${0.55 * k})`);
  }
  g.lineCap = 'round';
  for (let i = 0; i < 9; i++) {
    const a = r() * TAU;
    crack(g, r, C + Math.cos(a) * C * 0.22, C + Math.sin(a) * C * 0.22, a, (0.25 + r() * 0.35) * C, 2.4, 'rgba(255,120,30,0.85)', null, 1);
  }
  g.globalCompositeOperation = 'destination-in';
  const fade = g.createRadialGradient(C, C, C * 0.4, C, C, C);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = fade;
  g.fillRect(0, 0, N, N);
  g.globalCompositeOperation = 'source-over';
  // The faded corners went transparent: additive wants black there.
  const out = canvasOf(N), o = out.getContext('2d');
  o.fillStyle = '#000';
  o.fillRect(0, 0, N, N);
  o.drawImage(c, 0, 0);
  return out;
}

/** The small marks of shots, side by side (256 x 128): 'hard' (left) a chipped pit with a few cracks, 'soft' (right) a spatter of dark earth. */
function drawImpacts() {
  const out = document.createElement('canvas');
  out.width = 256;
  out.height = 128;
  const o = out.getContext('2d');
  o.drawImage(drawImpact('hard'), 0, 0);
  o.drawImage(drawImpact('soft'), 128, 0);
  return out;
}

function drawImpact(type) {
  const N = 128, C = N / 2;
  const c = canvasOf(N), g = c.getContext('2d');
  const r = rng(seedOf('impact', type));
  if (type === 'hard') {
    blob(g, C, C, C * 0.85, (k) => `rgba(20,18,16,${0.7 * k})`);
    g.fillStyle = 'rgba(150,145,136,0.3)';
    g.beginPath();
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * TAU, rr = C * (0.32 + 0.14 * r());
      k ? g.lineTo(C + Math.cos(a) * rr, C + Math.sin(a) * rr) : g.moveTo(C + Math.cos(a) * rr, C + Math.sin(a) * rr);
    }
    g.closePath();
    g.fill();
    blob(g, C, C, C * 0.24, (k) => `rgba(8,8,8,${0.95 * k})`);
    g.lineCap = 'round';
    for (let i = 0; i < 6; i++) crack(g, r, C, C, r() * TAU, C * (0.4 + r() * 0.35), 1.6, 'rgba(10,10,10,0.85)', null, 2);
  } else {
    blob(g, C, C, C * 0.85, (k) => `rgba(32,22,12,${0.6 * k})`);
    for (let i = 0; i < 40; i++) {
      const a = r() * TAU, d = Math.sqrt(r()) * C * 0.75, s = 1.5 + r() * 4;
      g.fillStyle = `rgba(${45 + r() * 30},${32 + r() * 20},${18 + r() * 10},${0.6 + r() * 0.4})`;
      g.beginPath();
      g.arc(C + Math.cos(a) * d, C + Math.sin(a) * d, s, 0, TAU);
      g.fill();
    }
    blob(g, C, C, C * 0.3, (k) => `rgba(15,10,6,${0.8 * k})`);
  }
  return c;
}

// ---- materials and shapes -------------------------------------------------------------------------------

// Decals (blast marks of every kind, shot marks) all draw with one shader: a lit, transparent
// texture over vertex colors with alpha (rgba: the alpha fades them, or keeps them off a floor's edge).
// Blast marks and embers lie on the city's surfaces: cut open over pits like them (destruct-pits.js).
// Shot marks are not (they may lie on a pit's floor).
const mats = {};
const decalParams = (map) => ({ map, vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, roughness: 0.96, metalness: 0 });
const decalLike = (map, name) => Object.assign(new THREE.MeshStandardMaterial(decalParams(map)), { name });
/** The decal material of a decal key: a mark kind, with '!' when a pit lies under its middle. */
function decalMaterial(dk) {
  return (mats[`decal:${dk}`] ??= Object.assign(holeMaterial('standard', decalParams(texOf(timed('texture', () => drawMark(dk[0], dk.length > 1))))), { name: `blast mark ${dk}` }));
}

function impactMaterial() {
  return (mats.impacts ??= decalLike(texOf(drawImpacts()), 'shot marks'));
}

function emberMaterial() {
  if (!mats.embers) {
    mats.embers = holeMaterial('basic', { map: texOf(drawEmbers()), vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -6, fog: false }); // fog would add its color where the glow is black
    mats.embers.name = 'blast embers';
  }
  return mats.embers;
}

function rubbleMaterial() {
  if (!mats.rubble) {
    mats.rubble = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.94, metalness: 0 });
    mats.rubble.name = 'rubble';
  }
  return mats.rubble;
}

/**
 * Low-poly chunks with flat faces and darker (scorched) tops: 'slab' (broken paving) and 'clod' (earth);
 * 'plate': a broken-off piece of a surface layer (an uneven flat prism, its top as the surface, its
 * broken sides lighter: the stone in it).
 */
const shapes = {};
function plateShape() {
  const r = rng(seedOf('shape', 'plate')), n = 5, pos = [], col = [];
  const ring = Array.from({ length: n }, (_, k) => {
    const a = (k / n) * TAU + (r() - 0.5) * 0.7, rr = 0.3 + 0.3 * r();
    return [Math.cos(a) * rr, Math.sin(a) * rr];
  });
  const tri = (a, b, c, k) => (pos.push(...a, ...b, ...c), col.push(k, k, k, k, k, k, k, k, k));
  for (let k = 0; k < n; k++) {
    const [x0, z0] = ring[k], [x1, z1] = ring[(k + 1) % n];
    tri([0, 0.5, 0], [x1, 0.5, z1], [x0, 0.5, z0], 1); // top
    tri([0, -0.5, 0], [x0, -0.5, z0], [x1, -0.5, z1], 0.7); // bottom
    tri([x0, 0.5, z0], [x1, 0.5, z1], [x1, -0.5, z1], 1.3); // broken side
    tri([x0, 0.5, z0], [x1, -0.5, z1], [x0, -0.5, z0], 1.3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}
function shape(name) {
  if (shapes[name]) return shapes[name];
  if (name === 'plate') return (shapes.plate = plateShape());
  const geo = name === 'slab' ? new THREE.BoxGeometry(1, 1, 1).toNonIndexed() : new THREE.IcosahedronGeometry(0.5, 0);
  const pos = geo.attributes.position, r = rng(seedOf('shape', name)), jit = new Map();
  for (let i = 0; i < pos.count; i++) {
    const key = `${pos.getX(i).toFixed(3)},${pos.getY(i).toFixed(3)},${pos.getZ(i).toFixed(3)}`;
    if (!jit.has(key)) jit.set(key, [1 + (r() - 0.5) * 0.45, 1 + (r() - 0.5) * 0.35, 1 + (r() - 0.5) * 0.45]);
    const [a, b, c] = jit.get(key);
    pos.setXYZ(i, pos.getX(i) * a, pos.getY(i) * b, pos.getZ(i) * c);
  }
  geo.computeVertexNormals(); // non-indexed: flat faces
  const nrm = geo.attributes.normal, col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) col.fill(nrm.getY(i) > 0.5 ? (name === 'slab' ? 0.5 : 0.78) : 1, i * 3, i * 3 + 3);
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return (shapes[name] = geo);
}

// ---- the scene graph --------------------------------------------------------------------------------------

let root = null;
const decals = new Map(); // kind -> Mesh (all marks of that kind merged)
const sets = {}; // name -> { mesh, cap }: 'slab', 'clod' (rubble), 'chips', 'dirt' (flying bits)

/**
 * Decals are no surface: when the scene is drawn again with one material for all (WebGL's ambient
 * occlusion pass, GTAOPass, draws normals and depth that way), they are left out, or each would
 * darken the ground around its square.
 */
function notInOverride(mesh) {
  mesh.onBeforeRender = (renderer, scene, camera, geometry) => {
    if (!scene.overrideMaterial) return;
    mesh.userData.drawCount = geometry.drawRange.count;
    geometry.drawRange.count = 0;
  };
  mesh.onAfterRender = (renderer, scene, camera, geometry) => {
    if (mesh.userData.drawCount === undefined) return;
    geometry.drawRange.count = mesh.userData.drawCount;
    mesh.userData.drawCount = undefined;
  };
  return mesh;
}

function ensureRoot() {
  const scene = destruction.scene;
  if (!scene) return null;
  if (!root) {
    root = new THREE.Group();
    root.name = 'ground marks';
  }
  if (root.parent !== scene) scene.add(root);
  return root;
}

/** An instanced set, grown (made again) when it needs more than it holds. */
function setOf(name, need) {
  let s = sets[name];
  if (s && s.cap >= need) return s;
  const cap = Math.max(need, s ? s.cap * 2 : name === 'slab' || name === 'clod' || name === 'plate' ? 512 : 64);
  const geo = name === 'slab' || name === 'chips' ? shape('slab') : name === 'plate' ? shape('plate') : shape('clod');
  const mat = rubbleMaterial();
  const mesh = new THREE.InstancedMesh(geo, mat, cap);
  mesh.name = `ground ${name}`;
  mesh.frustumCulled = false; // instances all over the world: the box would be stale
  mesh.count = 0;
  mesh.visible = false;
  mesh.userData.sharedGeometry = true;
  mesh.raycast = () => {};
  mesh.castShadow = name === 'slab' || name === 'clod' || name === 'plate';
  mesh.receiveShadow = true;
  mesh.setColorAt(0, _c.set(1, 1, 1)); // instanceColor there from the start (one shader)
  if (s) {
    // Keep what the old set held.
    for (let i = 0; i < s.mesh.count; i++) {
      s.mesh.getMatrixAt(i, _m);
      mesh.setMatrixAt(i, _m);
      if (s.mesh.instanceColor) {
        s.mesh.getColorAt(i, _c);
        mesh.setColorAt(i, _c);
      }
    }
    mesh.count = s.mesh.count;
    mesh.visible = s.mesh.visible;
    s.mesh.removeFromParent();
    s.mesh.dispose();
  }
  ensureRoot()?.add(mesh);
  return (sets[name] = { mesh, cap });
}

// ---- sources: marks and craters -------------------------------------------------------------------------

// key -> { key, type: 'mark' | 'crater', kind, x, y, z, R, owner, seed, angle, live (s since it appeared, or -1),
//          state: 'wait' | 'ok' | 'off', ground (y of the middle), reach (how far the floor goes, share of R),
//          pieces: [{ shape, p, q, s, color, ... flight }], decal: { pos, nrm, uv, col, index } }
const sources = new Map();
let rubbleDirty = false;
const decalDirty = new Set();
const SURFACE_LIFT = { a: 0.03, p: 0.025, g: 0.025, f: 0.025, d: 0.035 };

function addSource(S) {
  sources.set(S.key, S);
  if (S.type === 'mark') decalDirty.add(S.dk ?? S.kind);
  rubbleDirty = true;
}

function dropSource(S) {
  sources.delete(S.key);
  if (S.type === 'mark') decalDirty.add(S.dk ?? S.kind);
  rubbleDirty = true;
}

// The terrain as drawn (its mesh's triangles plus the craters: destruct-terrain.js), or null off it.
// entities.ground follows the smooth height field, which the coarse mesh only meets at its vertices.
let drawnGround = null;
/** destruct-terrain.js: fn(x, z) -> the terrain's height as drawn, or null off every terrain. */
export function useDrawnGround(fn) {
  drawnGround = fn;
}

/**
 * The surface under (x, z) for a source: city surfaces and terrain as drawn, or a floor (ray down).
 * dent: down into a pit there (rubble; decals stay on the surface, cut open over the pit).
 */
function surfaceAt(S, x, z, dent = false) {
  if (S.base === 'c' || S.base === 'd') return drawnGround?.(x, z) ?? E.ground(x, z);
  if (S.base !== 'f') return E.ground(x, z) + (dent && CITY.has(S.kind) ? pitDent(x, z) : 0);
  const ph = hooks.physics;
  if (!ph?.ready) return null;
  const top = S.y + 0.7;
  const hit = ph.raycast(_p.set(x, top, z), _v.set(0, -1, 0), 0.7 + 1.4 + 0.15 * S.R, { still: true });
  if (!hit || hit.kind === 'debris' || hit.kind === 'scatter') return null;
  return hit.point.y;
}

/**
 * Works out where a mark sits (its middle's height; for a floor, how far the floor reaches) and builds
 * its decal and rubble. False while it cannot be (a floor whose collider is not there yet).
 */
function resolve(S) {
  const g0 = surfaceAt(S, S.x, S.z);
  if (g0 === null) return false;
  S.ground = g0;
  S.reach = 1;
  if (S.kind === 'f') {
    // Keep the mark on the floor: the share of R out to which all of six rays find it.
    let reach = 0.3;
    for (const f of [1, 0.75, 0.55, 0.4]) {
      let ok = true;
      for (let i = 0; i < 6 && ok; i++) {
        const a = S.angle + (i / 6) * TAU;
        const y = surfaceAt(S, S.x + Math.cos(a) * S.R * f, S.z + Math.sin(a) * S.R * f);
        ok = y !== null && Math.abs(y - g0) < FLOOR_TOL;
      }
      if (ok) {
        reach = f;
        break;
      }
    }
    S.reach = reach;
  }
  if (S.type === 'mark') {
    // A pit under its middle (a blast that broke through): the decal without a painted hole.
    S.pit = CITY.has(S.kind) && !crushed(S.kind) ? pitList().find((p) => !p.temp && Math.abs(p.y - S.y) < 0.3 && Math.hypot(p.x - S.x, p.z - S.z) < 0.45 * S.R) ?? null : null;
    const dk = S.kind + (S.pit ? '!' : '');
    if (S.dk && S.dk !== dk) decalDirty.add(S.dk);
    S.dk = dk;
    S.decal = timed('decal', () => buildDecal(S));
  }
  S.pieces = timed('pieces', () => (S.type === 'pit' ? pitPieces(S) : piecesOf(S)));
  S.state = 'ok';
  return true;
}

/** The decal of one mark: a grid draped over the surface, uv turned by its angle (no two look the same). */
function buildDecal(S) {
  const R = S.R * S.reach;
  const n = clamp(Math.ceil((2 * R) / (S.kind === 'f' ? 0.5 : 0.36)) + 1, 7, S.kind === 'f' ? 13 : 27);
  const pos = new Float32Array(n * n * 3), nrm = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), col = new Float32Array(n * n * 4);
  const H = new Float32Array(n * n);
  const ca = Math.cos(S.angle), sa = Math.sin(S.angle), step = (2 * R) / (n - 1);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const o = j * n + i, dx = -R + i * step, dz = -R + j * step;
      let y = surfaceAt(S, S.x + dx, S.z + dz), a = 1;
      if (y === null || (S.kind === 'f' && Math.abs(y - S.ground) > FLOOR_TOL)) (y = S.ground), (a = 0);
      H[o] = y;
      pos[o * 3] = S.x + dx;
      pos[o * 3 + 2] = S.z + dz;
      uv[o * 2] = 0.5 + (ca * dx + sa * dz) / (2 * S.R);
      uv[o * 2 + 1] = 0.5 + (-sa * dx + ca * dz) / (2 * S.R);
      col.set([1, 1, 1, a], o * 4);
    }
  }
  const lift = SURFACE_LIFT[S.base];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const o = j * n + i;
      const gx = (H[j * n + Math.min(n - 1, i + 1)] - H[j * n + Math.max(0, i - 1)]) / ((Math.min(n - 1, i + 1) - Math.max(0, i - 1)) * step);
      const gz = (H[Math.min(n - 1, j + 1) * n + i] - H[Math.max(0, j - 1) * n + i]) / ((Math.min(n - 1, j + 1) - Math.max(0, j - 1)) * step);
      _v.set(-gx, 1, -gz).normalize();
      nrm.set([_v.x, _v.y, _v.z], o * 3);
      pos[o * 3 + 1] = H[o] + lift * _v.y;
    }
  }
  const index = [];
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const o = j * n + i;
      index.push(o, o + n, o + 1, o + n, o + n + 1, o + 1);
    }
  }
  return { pos, nrm, uv, col, index, count: n * n };
}

// Rubble colors (sRGB): sides; the shape darkens the top (scorched).
const RUBBLE = {
  a: ['#736f68', '#67635d', '#7f7a72', '#5a5651'],
  p: ['#7f7b74', '#736f68', '#8b867e', '#68645e'],
  f: ['#827d75', '#76716a', '#8d877f'],
  g: ['#5e4630', '#6b5139', '#523d2a', '#55642f'],
  d: ['#6a533b', '#5a4632', '#7b6449'],
  c: ['#6b543c', '#5a4733', '#7a6249', '#4c3b2a'],
};
// The tops of broken-off surface plates (sRGB): asphalt, pavers, turf.
const PLATE = { a: ['#3a3a3b', '#333334', '#424241', '#2e2e2f'], p: ['#7a756d', '#6f6a63', '#837d74', '#66615a'], g: ['#4d5a2c', '#56603a', '#4a4a2a'] };

/**
 * The rubble of a mark or a crater, the same on every machine (seeded by where it is): broken slabs
 * pushed up around the middle and bits thrown further out; clods of earth for grass, bare ground
 * and craters. Each piece rests on the surface under it; flight is how it gets there when live.
 */
function piecesOf(S) {
  const r = rng(S.seed ^ 0x9e3779b9);
  const out = [];
  const crater = S.type === 'crater';
  const hard = !crater && HARD.has(S.kind);
  const crush = crushed(S.kind);
  const R = S.R;
  // Big pieces (rim and thrown), then fine gravel or crumbs of earth all over. A building's landing
  // leaves less (its own debris lay there and sank away).
  const n = crater ? clamp(Math.round(5 + 6 * R), 8, 44) : clamp(Math.round((crush ? 2 : 6) + (crush ? 2 : 7) * R), crush ? 3 : 8, 48);
  const fine = crater ? clamp(Math.round(6 + 5 * R), 8, 40) : clamp(Math.round(10 + 8 * R), 12, 56);
  const k = clamp(Math.sqrt(R / 2), 0.75, 1.7);
  const colors = RUBBLE[crater ? 'c' : S.base];
  for (let i = 0; i < n + fine; i++) {
    const gravel = i >= n;
    const rim = !gravel && i < n * (crater ? 0.55 : 0.42);
    if (rim && (S.pit || crush)) continue; // the pit's own slabs stand around its opening
    const a = r() * TAU;
    let t;
    if (gravel) t = crater ? 0.9 + r() * 1.0 : 0.25 + Math.sqrt(r()) * 1.15;
    else if (crater) t = rim ? 0.95 + r() * 0.45 : r() < 0.25 ? 0.25 + r() * 0.5 : 1.3 + r() * 0.7;
    else t = rim ? 0.3 + r() * 0.28 : 0.55 + r() * 1.0;
    if (S.base === 'f') t = Math.min(t, 0.95 * S.reach);
    const size = (gravel ? 0.035 + r() * 0.05 : rim ? 0.24 + r() * 0.26 : 0.08 + r() * 0.17) * k;
    const x = S.x + Math.cos(a) * t * R, z = S.z + Math.sin(a) * t * R;
    const g = surfaceAt(S, x, z, true);
    if (g === null || (S.base === 'f' && Math.abs(g - S.ground) > FLOOR_TOL)) continue;
    const isSlab = !gravel && (hard || (S.base === 'g' && r() < 0.25));
    const sc = isSlab ? [size, size * (0.38 + r() * 0.22), size * (0.6 + r() * 0.4)] : [size, size * (0.45 + r() * 0.3), size * (0.7 + r() * 0.3)];
    // Rim slabs stand tipped up and outward; the rest lie about.
    const yaw = r() * TAU;
    const q = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
    if (rim && isSlab) q.premultiply(_q.setFromAxisAngle(_v.set(-Math.sin(a), 0, Math.cos(a)), -(0.35 + r() * 0.6)));
    else q.premultiply(_q.setFromAxisAngle(_v.set(r() - 0.5, 0, r() - 0.5).normalize(), r() * 0.5));
    const y = g + sc[1] * (isSlab ? 0.3 : 0.25) + (rim && isSlab ? size * 0.12 : 0);
    const tint = 0.85 + r() * 0.3;
    _c.set(colors[Math.floor(r() * colors.length)]).multiplyScalar(tint);
    out.push({
      shape: isSlab ? 'slab' : 'clod',
      p: new THREE.Vector3(x, y, z),
      q,
      s: new THREE.Vector3(...sc),
      color: _c.clone(),
      // Flight: how it gets there when the blast is seen.
      delay: r() * (gravel ? 0.15 : 0.08),
      T: 0.45 + 0.35 * t + 0.25 * r(),
      h: (0.6 + 2 * r()) * clamp(R / 2, 0.6, 2.2) * (rim ? 0.7 : gravel ? 0.6 : 1),
      spin: new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).normalize(),
      turns: 1 + r() * 2.5,
    });
  }
  return out;
}


/**
 * The rubble of a pit (destruct-pits.js), the same on every machine: plates of the broken surface
 * heaved up around the opening (their inner edge lifted over it), a few fallen in, chunks thrown out,
 * gravel and lumps on the bottom.
 */
function pitPieces(S) {
  const p = S.pitRef, r = rng(S.seed ^ 0x51ed27), out = [];
  const kk = clamp(Math.sqrt(p.R), 0.7, 2);
  // As many heaved plates as fit round the opening (a big crater: up to 60), and a capped number of the rest.
  const SIDES = clamp(Math.round((TAU * p.O.rAvg) / (0.75 * kk)), 12, 60);
  const zc = E.zoneCtx();
  const kindAt = (x, z) => MARK_KINDS[zoneAt(zc, x, z).zone] ?? null;
  const add = (shape, x, y, z, sc, q, color, t, rim) => out.push({
    shape, p: new THREE.Vector3(x, y, z), q, s: new THREE.Vector3(...sc), color,
    delay: r() * 0.08, T: 0.4 + 0.3 * t + 0.2 * r(), h: (0.4 + 1.6 * r()) * clamp(p.R / 1.5, 0.6, 2.2) * (rim ? 0.45 : 1),
    spin: new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).normalize(), turns: rim ? 0.3 + r() * 0.5 : 1 + r() * 2,
  });
  const tinted = (list) => _c.set(list[Math.floor(r() * list.length)]).multiplyScalar(0.85 + r() * 0.3).clone();
  const lying = () => new THREE.Quaternion().setFromAxisAngle(UP, r() * TAU).premultiply(_q.setFromAxisAngle(_v.set(r() - 0.5, 0, r() - 0.5).normalize(), 0.15 + r() * 0.5));
  // Heaved plates around the opening: shards of asphalt, loose pavers, clods of turf, their inner edge
  // lifted over it.
  const heave = (a, d, w, th, len, kind, k) => {
    const x = p.x + Math.cos(a) * d, z = p.z + Math.sin(a) * d;
    const tilt = 0.15 + 0.55 * r();
    const q = new THREE.Quaternion().setFromAxisAngle(UP, a + (r() - 0.5) * 0.8).premultiply(_q.setFromAxisAngle(_v.set(-Math.sin(a), 0, Math.cos(a)), -tilt));
    add('plate', x, E.ground(x, z) + 0.5 * th + 0.42 * w * Math.sin(tilt), z, [w, th, len], q, tinted(PLATE[kind]), k, true);
  };
  for (let k = 0; k < SIDES; k++) {
    if (r() < 0.25) continue;
    const a = ((k + 0.5 + (r() - 0.5) * 0.6) / SIDES) * TAU, e = pitEdge(p, a);
    const kind = kindAt(p.x + Math.cos(a) * (e + 0.15), p.z + Math.sin(a) * (e + 0.15));
    if (!PLATE[kind]) continue;
    if (kind === 'p') {
      // Pavers: a few loose blocks each.
      for (let j = 0, m = 2 + Math.floor(r() * 3); j < m; j++) heave(a + (r() - 0.5) * 0.25, e + 0.05 + 0.3 * r(), 0.2 + 0.05 * r(), 0.08, 0.11 + 0.1 * r(), kind, e / p.R);
      continue;
    }
    const w = (0.2 + 0.3 * r()) * kk;
    heave(a, e + w * (0.1 + 0.3 * r()), w, (kind === 'a' ? 0.09 : 0.12) * (0.8 + 0.4 * r()), w * (0.6 + 0.5 * r()), kind, e / p.R);
  }
  // A few fallen in.
  for (let i = 0; i < Math.min(12, 2 + Math.round(p.R)); i++) {
    const a = r() * TAU, f = 0.35 + 0.45 * r(), e = pitEdge(p, a);
    const x = p.x + Math.cos(a) * e * f, z = p.z + Math.sin(a) * e * f;
    const kind = kindAt(x, z) ?? p.kind, w = (0.18 + 0.25 * r()) * kk, th = 0.09 * (0.8 + 0.4 * r());
    if (!PLATE[kind]) continue;
    add('plate', x, E.ground(x, z) + pitDent(x, z) + 0.6 * th + 0.15 * w, z, [w, th, w * (0.6 + 0.4 * r())], lying(), tinted(PLATE[kind]), f, false);
  }
  // Chunks thrown out.
  for (let i = 0; i < Math.min(30, 3 + Math.round(2 * p.R)); i++) {
    const a = r() * TAU, t = 1.25 + 1.3 * r(), d = pitEdge(p, a) * t;
    const x = p.x + Math.cos(a) * d, z = p.z + Math.sin(a) * d;
    const kind = kindAt(x, z);
    if (!kind) continue;
    const size = (0.07 + 0.12 * r()) * kk;
    add('slab', x, E.ground(x, z) + pitDent(x, z) + size * 0.2, z, [size, size * (0.4 + 0.2 * r()), size * (0.6 + 0.4 * r())], lying(), tinted(RUBBLE[kind]), t, false);
  }
  // Gravel and lumps on the bottom.
  for (let i = 0; i < Math.min(40, 6 + Math.round(5 * p.R)); i++) {
    const a = r() * TAU, f = Math.sqrt(r()) * 0.8, e = pitEdge(p, a);
    const x = p.x + Math.cos(a) * e * f, z = p.z + Math.sin(a) * e * f;
    const size = (0.05 + 0.09 * r()) * kk;
    add('clod', x, E.ground(x, z) + pitDent(x, z) + size * 0.2, z, [size, size * (0.5 + 0.3 * r()), size * (0.7 + 0.3 * r())], lying(), tinted(p.kind === 'g' ? RUBBLE.g : RUBBLE.c), f, false);
  }
  return out;
}

/** Writes a piece's matrix at time f of its flight (1: at rest). A landing's pit's pieces sink away as it fills. */
function pieceMatrix(S, pc, f, out) {
  if (f >= 1 && S.heal && (S.heal.k < 1 || S.heal.s < 1)) {
    const { k, s } = S.heal;
    _p.set(S.x + (pc.p.x - S.x) * s, pc.p.y - (1 - k) * (0.15 + pc.s.y), S.z + (pc.p.z - S.z) * s);
    return out.compose(_p, pc.q, _s.copy(pc.s).multiplyScalar(Math.max(0.001, Math.min(s, 0.25 + 0.75 * k))));
  }
  if (f >= 1) return out.compose(pc.p, pc.q, pc.s);
  const e = 1 - (1 - f) * (1 - f) * 0.15; // a touch of drag
  _p.set(S.x, S.ground + 0.25, S.z).lerp(pc.p, Math.min(1, f * e));
  _p.y += 4 * pc.h * f * (1 - f);
  _q2.setFromAxisAngle(pc.spin, (1 - f) * pc.turns * TAU);
  _q.copy(pc.q).premultiply(_q2);
  _s.copy(pc.s).multiplyScalar(0.4 + 0.6 * Math.min(1, f * 3));
  return out.compose(_p, _q, _s);
}

const RUBBLE_SETS = ['slab', 'clod', 'plate'];

/** All rubble into the instanced sets (on every change; a few thousand pieces at most). */
function writeRubble() {
  rubbleDirty = false;
  const counts = { slab: 0, clod: 0, plate: 0 };
  for (const S of sources.values()) if (S.state === 'ok') for (const pc of S.pieces) counts[pc.shape]++;
  for (const name of RUBBLE_SETS) {
    if (!counts[name] && !sets[name]) continue;
    const { mesh } = setOf(name, counts[name]);
    let i = 0;
    for (const S of sources.values()) {
      if (S.state !== 'ok') continue;
      for (const pc of S.pieces) {
        if (pc.shape !== name) continue;
        pc.slot = i;
        mesh.setMatrixAt(i, pieceMatrix(S, pc, S.live >= 0 ? flightOf(S, pc) : 1, _m));
        mesh.setColorAt(i, pc.color);
        i++;
      }
    }
    mesh.count = i;
    mesh.visible = i > 0;
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.clearUpdateRanges();
      mesh.instanceColor.needsUpdate = true;
    }
  }
  stats.pieces = counts.slab + counts.clod + counts.plate;
}

const flightOf = (S, pc) => clamp((S.live - pc.delay) / pc.T, 0, 1);

/** The merged decal of one decal key (a kind; '!': with a pit under it), made again from its marks' cached grids. */
function writeDecal(kind) {
  decalDirty.delete(kind);
  const list = [...sources.values()].filter((S) => S.type === 'mark' && S.dk === kind && S.state === 'ok' && S.decal);
  let mesh = decals.get(kind);
  if (!list.length) {
    if (mesh) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      decals.delete(kind);
    }
    stats.decalVerts = [...decals.values()].reduce((n, m) => n + m.geometry.attributes.position.count, 0);
    return;
  }
  const verts = list.reduce((n, S) => n + S.decal.count, 0);
  const pos = new Float32Array(verts * 3), nrm = new Float32Array(verts * 3), uv = new Float32Array(verts * 2), col = new Float32Array(verts * 4);
  const index = new (verts > 65535 ? Uint32Array : Uint16Array)(list.reduce((n, S) => n + S.decal.index.length, 0));
  let v = 0, k = 0;
  for (const S of list) {
    const d = S.decal;
    pos.set(d.pos, v * 3);
    nrm.set(d.nrm, v * 3);
    uv.set(d.uv, v * 2);
    col.set(d.col, v * 4);
    for (const i of d.index) index[k++] = i + v;
    v += d.count;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 4));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.computeBoundingSphere();
  if (!mesh) {
    mesh = notInOverride(new THREE.Mesh(geo, decalMaterial(kind)));
    mesh.name = `blast marks ${kind}`;
    mesh.receiveShadow = true;
    mesh.renderOrder = -1; // on the ground: before water, glass, smoke
    mesh.raycast = () => {};
    decals.set(kind, mesh);
    ensureRoot()?.add(mesh);
  } else {
    mesh.geometry.dispose();
    mesh.geometry = geo;
  }
  stats.decalVerts = [...decals.values()].reduce((n, m) => n + m.geometry.attributes.position.count, 0);
}

// ---- embers (live marks and craters) ----------------------------------------------------------------------
//
// A fresh mark or crater glows: hot cracks and spots, draped over the surface (into a crater's bowl),
// cooling from yellow-orange to a dull red over half a minute. That is what shows a blast at night,
// where the scorch is dark on dark. One mesh for all of them, its colors written every frame.

const EMBER_LIFE = 30; // s
const embers = []; // { S, t (age, s), at (its first vertex in the mesh), grid (emberGrid) }
let emberMesh = null, embersDirty = false;

/** The glow of an ember at age t (s): bright at once, then cooling, gone by EMBER_LIFE. */
const glowAt = (t) => (t < 0.2 ? t / 0.2 : Math.exp(-(t - 0.2) / 7)) * (t > EMBER_LIFE - 4 ? Math.max(0, (EMBER_LIFE - t) / 4) : 1);

/** The draped grid of one ember patch: positions, uvs, and a mask (0 off a floor). */
function emberGrid(S) {
  const crater = S.type === 'crater';
  const R = S.R * S.reach * (crater ? 0.95 : 0.72);
  const n = 11, step = (2 * R) / (n - 1);
  const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), mask = new Float32Array(n * n);
  const lift = crater ? 0.05 : SURFACE_LIFT[S.base] + 0.012;
  const ca = Math.cos(S.angle + 1.3), sa = Math.sin(S.angle + 1.3);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const o = j * n + i, dx = -R + i * step, dz = -R + j * step;
      let y = surfaceAt(S, S.x + dx, S.z + dz), m = 1;
      if (y === null || (S.kind === 'f' && Math.abs(y - S.ground) > FLOOR_TOL)) (y = S.ground), (m = 0);
      pos.set([S.x + dx, y + lift, S.z + dz], o * 3);
      uv.set([0.5 + (ca * dx + sa * dz) / (2 * R), 0.5 + (-sa * dx + ca * dz) / (2 * R)], o * 2);
      mask[o] = m;
    }
  }
  const index = [];
  for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
    const o = j * n + i;
    index.push(o, o + n, o + 1, o + n, o + n + 1, o + 1);
  }
  return { pos, uv, mask, index, count: n * n };
}

function writeEmbers(dt) {
  if (!embers.length && !emberMesh) return;
  for (let i = embers.length - 1; i >= 0; i--) {
    const em = embers[i];
    em.t += dt;
    if (em.t > EMBER_LIFE || sources.get(em.S.key) !== em.S) embers.splice(i, 1), (embersDirty = true);
  }
  if (embersDirty) {
    // The set changed: one geometry again (rare: when a blast lands or an ember dies out).
    embersDirty = false;
    if (emberMesh) {
      emberMesh.removeFromParent();
      emberMesh.geometry.dispose();
      emberMesh = null;
    }
    if (!embers.length) return;
    const verts = embers.reduce((n, em) => n + em.grid.count, 0);
    const pos = new Float32Array(verts * 3), uv = new Float32Array(verts * 2), col = new Float32Array(verts * 3), index = [];
    let v = 0;
    for (const em of embers) {
      em.at = v;
      pos.set(em.grid.pos, v * 3);
      uv.set(em.grid.uv, v * 2);
      for (const i of em.grid.index) index.push(i + v);
      v += em.grid.count;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(index);
    geo.computeBoundingSphere();
    emberMesh = notInOverride(new THREE.Mesh(geo, emberMaterial()));
    emberMesh.name = 'blast embers';
    emberMesh.renderOrder = 1;
    emberMesh.raycast = () => {};
    ensureRoot()?.add(emberMesh);
  }
  if (!emberMesh) return;
  const col = emberMesh.geometry.attributes.color;
  for (const em of embers) {
    const g = glowAt(em.t), heat = Math.min(1, g);
    // Cooling: yellow-orange to a deep red.
    const r = 1.5 * g, gr = g * (0.35 + 0.65 * heat), b = g * (0.2 + 0.8 * heat);
    for (let i = 0; i < em.grid.count; i++) {
      const m = em.grid.mask[i];
      col.array.set([r * m, gr * m, b * m], (em.at + i) * 3);
    }
  }
  col.needsUpdate = true;
}

// ---- live effects ------------------------------------------------------------------------------------

// Puffs (destruction.js) make a material per color and step of fade: two dust colors, the core's
// smoke and sparks, all warmed up (prewarm).
const DUST_GRAY = '#8e8980', DUST_EARTH = '#6b5842', SMOKE = '#3d3a37', SPARK = '#ffc46b';
const DUST = { a: DUST_GRAY, p: DUST_GRAY, f: DUST_GRAY, g: DUST_EARTH, d: DUST_EARTH, c: DUST_EARTH };
let lastSmoke = -Infinity;

/**
 * A new mark or crater seen as it happens: smoke, dust, sparks off hard ground, embers. Where a
 * building landed (capital kinds, a crater it dug) nothing burns: dust only.
 */
function burst(S) {
  if (S.burst || S.type === 'pit') return;
  S.burst = true;
  const R = S.R * S.reach;
  const at = new THREE.Vector3(S.x, S.ground + 0.3, S.z);
  const kind = S.type === 'crater' ? 'c' : S.base;
  if (crushed(S.kind) || S.fire === false) {
    puffs.dust(at, { color: DUST[kind], count: 8, spread: R * 1.4, rise: 1.1 + R * 0.3, life: 2.2, size: 0.6 + R * 0.4, seed: S.seed });
    return;
  }
  // Under a hail of blasts the smoke would hang over the street as a dark pall: a mark adds its smoke
  // at most every 0.8 s, of a size that stops growing past a few meters.
  const t = performance.now();
  puffs.dust(at, { color: DUST[kind], count: 12, spread: R * 1.5, rise: 1.6 + R * 0.45, life: 2.4, size: Math.min(3, 0.6 + R * 0.45), seed: S.seed });
  if (t - lastSmoke > 800) {
    lastSmoke = t;
    puffs.smoke(at, { seconds: 3.5, color: SMOKE, size: Math.min(2.2, 0.7 + R * 0.35), rate: 3.5, seed: S.seed + 1 });
  }
  if (S.type === 'mark' && HARD.has(S.kind)) puffs.sparks(at, { count: 12, seed: S.seed + 2 });
  embers.push({ S, t: 0, at: 0, grid: timed('embers', () => emberGrid(S)) });
  if (embers.length > 12) embers.shift();
  embersDirty = true;
}

// ---- records ---------------------------------------------------------------------------------------------

/** A list of sources ([{ key, ... }]) of one type replaces the old one; live: the new ones are seen happening. */
function setSources(type, list, live) {
  const want = new Map(list.map((S) => [S.key, S]));
  for (const S of [...sources.values()]) if (S.type === type && !want.has(S.key)) dropSource(S);
  for (const S of list) {
    if (sources.has(S.key)) continue;
    S.live = live ? 0 : -1;
    S.bornAt = performance.now();
    addSource(S);
  }
  if (type === 'mark') stats.marks = list.length;
  else if (type === 'crater') stats.craters = list.length;
}

function markSources(list) {
  return list.map((m) => {
    const [x, y, z, R, kind, owner] = m;
    const seed = seedOf('m', x, y, z, kind);
    return { key: `m:${m.join(',')}`, type: 'mark', kind, base: kind.toLowerCase(), x, y, z, R, owner: owner ?? null, seed, angle: (seed % 6283) / 1000, state: 'wait', ground: y, reach: 1, pieces: [], decal: null, retry: 0 };
  });
}

/**
 * The craters of the terrain (destruct-terrain.js, on every change of "@craters"): clods of dirt over
 * each rim, flying out of the new ones when live. fire: false when a building's landing dug them
 * (dust, no smoke or embers).
 */
export function setCraterRubble(list, live, fire = true) {
  setSources('crater', list.map((c) => {
    const seed = seedOf('c', c[0], c[1]);
    return { key: `c:${c.join(',')}`, type: 'crater', kind: 'c', base: 'c', x: c[0], y: 0, z: c[1], R: c[2], owner: null, seed, angle: 0, state: 'wait', ground: 0, reach: 1, pieces: [], decal: null, retry: 0, fire };
  }), live);
  if (!live) rush = true;
}

/**
 * The pits (destruct-pits.js) changed: rubble for the new ones (flying out when they were seen
 * happening), and the marks around them placed again (their decal loses its painted middle, their
 * rubble rests in the pit).
 */
let seenPits = -1;
function syncPits() {
  seenPits = pitVersion();
  const list = pitList();
  const t = performance.now() / 1000;
  const want = new Map(list.map((p) => [`pit:${p.key}:${p.R}:${p.D}`, p]));
  for (const S of [...sources.values()]) if (S.type === 'pit' && !want.has(S.key)) dropSource(S);
  for (const [key, p] of want) {
    if (sources.has(key)) continue;
    const S = { key, type: 'pit', kind: p.kind, base: p.kind, x: p.x, y: p.y, z: p.z, R: p.R, owner: null, seed: seedOf('pr', p.x, p.z), angle: 0, state: 'wait', ground: p.y, reach: 1, pieces: [], decal: null, retry: 0, pitRef: p, heal: p.temp ? p : null };
    S.live = p.live && t - p.born < 2.5 ? 0 : -1;
    S.bornAt = performance.now();
    addSource(S);
  }
  // Only the marks near a pit that came or went are placed again (under a hail of blasts every mark near
  // any pit was, every time).
  const changed = [...list.filter((p) => !seenPitSet.has(p)), ...[...seenPitSet].filter((p) => !list.includes(p))];
  seenPitSet = new Set(list);
  for (const S of sources.values()) {
    if (S.type !== 'mark' || !CITY.has(S.kind) || S.state !== 'ok') continue;
    if (changed.some((p) => Math.hypot(p.x - S.x, p.z - S.z) < S.R * 1.6 + p.R * 1.3)) S.state = 'wait';
  }
  stats.pits = list.length;
}
let seenPitSet = new Set();

// ---- shots on the ground ------------------------------------------------------------------------------

// Collider kinds (physics.js) -> what the ground is made of; others (objects, buildings, props) are not ground.
const SURFACE = { terrain: 'soil', ground: 'soil', park: 'grass', road: 'asphalt', sidewalk: 'paving' };
const FROM_ZONE = { a: 'asphalt', p: 'paving', g: 'grass' };
const IMPACT_LIFE = 22; // s a shot mark stays (the last 3 it fades out)
const MAX_IMPACTS = 96;
const impacts = []; // { p, n, s, yaw, t, hard }
const flying = []; // { set: 'chips' | 'dirt', p, v, q, w, s, color, t, rest, floor }
const MAX_FLYING = 120;
let impactsDirty = false;

/** A shot or swing landed (equip.js): what it kicks up off the ground, and the little mark it leaves. */
function impact(hit, action) {
  if (!E || !hit?.point || action?.type === 'beam' || action?.type === 'spray') return;
  const p = hit.point, n = hit.normal ?? UP;
  let surf = SURFACE[hit.kind];
  if (!surf && (!hit.kind || hit.kind === 'world')) {
    // Someone else's hit without a kind, or no physics: what the zone says, if the point is on it.
    const f = zoneAt(E.zoneCtx(), p.x, p.z);
    if (Math.abs(p.y - (Number.isFinite(f.y) ? f.y : E.ground(p.x, p.z))) < 0.3) surf = FROM_ZONE[MARK_KINDS[f.zone]] ?? (f.zone === 'land' || f.zone === 'void' ? 'soil' : null);
  }
  if (!surf) return;
  timed('impact', () => kick(surf, p, n, action?.type === 'melee'));
}

function kick(surf, p, n, melee) {
  const hard = surf === 'asphalt' || surf === 'paving';
  const at = _p.copy(p).addScaledVector(n, 0.05).clone();
  const seed = (Math.random() * 2 ** 32) >>> 0;
  const big = melee ? 1.8 : 1;
  if (hard) {
    puffs.sparks(at, { count: Math.round(4 * big), seed, dir: n.clone().negate() });
    puffs.dust(at, { color: DUST_GRAY, count: 2, spread: 0.25 * big, rise: 0.5, life: 0.8, size: 0.28 * big, seed: seed + 1 });
  } else {
    puffs.dust(at, { color: DUST_EARTH, count: Math.round(4 * big), spread: 0.35 * big, rise: 1.1, life: 1.1, size: 0.38 * big, seed: seed + 1 });
  }
  // Chips or clods thrown up.
  const r = rng(seed);
  const m = Math.round((hard ? 4 : 5) * big);
  for (let i = 0; i < m && flying.length < MAX_FLYING; i++) {
    const s = (hard ? 0.025 + r() * 0.03 : 0.03 + r() * 0.045) * big;
    const v = n.clone().multiplyScalar(2 + r() * 2.5).add(_v.set((r() - 0.5) * 3, r() * 1.5, (r() - 0.5) * 3));
    const color = new THREE.Color(hard ? (surf === 'asphalt' ? '#4f4c48' : '#a6a096') : surf === 'grass' && r() < 0.4 ? '#4f6a2a' : '#5b4630').multiplyScalar(0.85 + r() * 0.3);
    flying.push({ set: hard ? 'chips' : 'dirt', p: at.clone(), v, q: new THREE.Quaternion().setFromAxisAngle(_v.set(r() - 0.5, r() - 0.5, r() - 0.5).normalize(), r() * TAU), w: new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(18), s: new THREE.Vector3(s, s * (hard ? 0.45 : 0.75), s * 0.8), color, t: 0, rest: false, floor: p.y - 0.4 });
  }
  // The mark (only while things can be damaged).
  if (!destruction.on) return;
  impacts.push({ p: p.clone().addScaledVector(n, 0.015), n: n.clone().normalize(), s: (hard ? 0.13 + r() * 0.05 : 0.2 + r() * 0.08) * big, yaw: r() * TAU, t: 0, hard });
  if (impacts.length > MAX_IMPACTS) impacts.shift();
  impactsDirty = true;
}

// The shot marks: one mesh of up to MAX_IMPACTS squares (the decal shader), written in place.
let impactMesh = null;
function impactGeometry() {
  const geo = new THREE.BufferGeometry();
  const n = MAX_IMPACTS * 4;
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 4), 4));
  const index = new Uint16Array(MAX_IMPACTS * 6);
  for (let i = 0; i < MAX_IMPACTS; i++) index.set([i * 4, i * 4 + 2, i * 4 + 1, i * 4 + 1, i * 4 + 2, i * 4 + 3], i * 6);
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  for (const a of Object.values(geo.attributes)) a.setUsage(THREE.DynamicDrawUsage);
  return geo;
}

const _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3();
function writeImpacts(dt) {
  if (!impacts.length && !impactMesh?.visible) return;
  let changed = impactsDirty, fading = false;
  for (let i = impacts.length - 1; i >= 0; i--) {
    const m = impacts[i];
    m.t += dt;
    if (m.t > IMPACT_LIFE) impacts.splice(i, 1), (changed = true);
    else if (m.t > IMPACT_LIFE - 3) fading = true;
  }
  impactsDirty = false;
  stats.impacts = impacts.length;
  if (!changed && !fading) return;
  if (!impactMesh) {
    impactMesh = notInOverride(new THREE.Mesh(impactGeometry(), impactMaterial()));
    impactMesh.name = 'shot marks';
    impactMesh.frustumCulled = false;
    impactMesh.receiveShadow = true;
    impactMesh.renderOrder = -1;
    impactMesh.raycast = () => {};
    ensureRoot()?.add(impactMesh);
  }
  const A = impactMesh.geometry.attributes;
  impacts.forEach((m, i) => {
    const alpha = m.t > IMPACT_LIFE - 3 ? Math.max(0, (IMPACT_LIFE - m.t) / 3) : 1;
    for (let k = 0; k < 4; k++) A.color.array.set([1, 1, 1, alpha], (i * 4 + k) * 4);
    if (!changed) return;
    // A square on the surface, turned by yaw about its normal.
    _q.setFromUnitVectors(UP, m.n).multiply(_q2.setFromAxisAngle(UP, m.yaw));
    _t1.set(m.s, 0, 0).applyQuaternion(_q);
    _t2.set(0, 0, m.s).applyQuaternion(_q);
    const u0 = m.hard ? 0 : 0.5;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([a, b], k) => {
      const o = i * 4 + k;
      A.position.array.set([m.p.x + _t1.x * a + _t2.x * b, m.p.y + _t1.y * a + _t2.y * b, m.p.z + _t1.z * a + _t2.z * b], o * 3);
      A.normal.array.set([m.n.x, m.n.y, m.n.z], o * 3);
      A.uv.array.set([u0 + (a + 1) * 0.25, (1 - b) * 0.5], o * 2);
    });
  });
  impactMesh.geometry.setDrawRange(0, impacts.length * 6);
  impactMesh.visible = impacts.length > 0;
  A.color.needsUpdate = true;
  if (changed) (A.position.needsUpdate = true), (A.normal.needsUpdate = true), (A.uv.needsUpdate = true);
}

function writeFlying(dt) {
  if (!flying.length && !sets.chips?.mesh.visible && !sets.dirt?.mesh.visible) return;
  for (let i = flying.length - 1; i >= 0; i--) {
    const f = flying[i];
    f.t += dt;
    if (!f.rest) {
      f.v.y -= 9.81 * dt;
      f.p.addScaledVector(f.v, dt);
      f.q.premultiply(_q.setFromAxisAngle(_v.copy(f.w).normalize(), f.w.length() * dt));
      const g = Math.max(f.floor, E.ground(f.p.x, f.p.z)) + f.s.y * 0.5;
      if (f.p.y < g) {
        f.p.y = g;
        if (f.v.y < -1.5) (f.v.y *= -0.3), f.v.x *= 0.5, f.v.z *= 0.5, f.w.multiplyScalar(0.5);
        else f.rest = true;
      }
    }
    if (f.t > 2.4) flying.splice(i, 1);
  }
  for (const name of ['chips', 'dirt']) {
    const list = flying.filter((f) => f.set === name);
    if (!list.length && !sets[name]) continue;
    const { mesh } = setOf(name, Math.max(1, list.length));
    list.forEach((f, i) => {
      const k = f.t > 1.9 ? Math.max(0.01, (2.4 - f.t) / 0.5) : 1;
      mesh.setMatrixAt(i, _m.compose(f.p, f.q, _s.copy(f.s).multiplyScalar(k)));
      mesh.setColorAt(i, f.color);
    });
    mesh.count = list.length;
    mesh.visible = list.length > 0;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
}

// ---- every frame ----------------------------------------------------------------------------------------

const BUDGET = 2.5; // ms a frame for resolving marks and building decals (a reload: all at once)
let rush = false;

function step(dt) {
  if (E !== destruction.entities) E = destruction.entities;
  if (!E || !ensureRoot()) return;
  const end = performance.now() + (rush ? 200 : BUDGET);
  rush = false;
  if (pitVersion() !== seenPits) syncPits();
  // Marks and craters waiting to be placed (floors: once their collider is there, retried now and then).
  let first = true;
  const cam = destruction.camera?.position;
  for (const S of sources.values()) {
    if (S.state !== 'wait' || (!first && performance.now() > end)) continue;
    if (S.base === 'f') {
      S.retry -= dt;
      if (S.retry > 0) continue;
      if (S.owner && !E.views.has(S.owner)) {
        S.retry = 2;
        continue;
      }
      if (cam && Math.hypot(cam.x - S.x, cam.z - S.z) > 160) {
        S.retry = 1.5;
        continue;
      }
    }
    first = false;
    if (!resolve(S)) {
      S.retry = 1;
      continue;
    }
    if (S.type === 'mark') decalDirty.add(S.dk);
    rubbleDirty = true;
    // Seen happening only if it could be placed at once (a floor far away is placed when one comes near).
    if (S.live >= 0 && performance.now() - S.bornAt > 3000) S.live = -1;
    if (S.live >= 0) burst(S);
  }
  for (const kind of [...decalDirty]) {
    if (performance.now() > end && !first) break;
    timed('decals', () => writeDecal(kind));
    first = false;
  }
  if (rubbleDirty) timed('rubble', () => writeRubble());
  // Live rubble in flight: only its own slots are written.
  let moving = false;
  for (const S of sources.values()) {
    if (S.heal && S.state === 'ok' && S.live < 0 && (S.heal.k < 1 || S.heal.s < 1)) {
      // A landing's pit filling: its pieces sink with it.
      for (const pc of S.pieces) {
        const set = sets[pc.shape];
        if (set && pc.slot !== undefined && pc.slot < set.mesh.count) set.mesh.setMatrixAt(pc.slot, pieceMatrix(S, pc, 1, _m));
      }
      moving = true;
    }
    if (S.live < 0 || S.state !== 'ok') continue;
    S.live += dt;
    let done = true;
    for (const pc of S.pieces) {
      const f = flightOf(S, pc);
      if (f < 1 || pc.landed !== true) {
        const set = sets[pc.shape];
        if (set && pc.slot !== undefined && pc.slot < set.mesh.count) set.mesh.setMatrixAt(pc.slot, pieceMatrix(S, pc, f, _m));
        moving = true;
        if (f >= 1) pc.landed = true;
      }
      if (f < 1) done = false;
    }
    if (done) S.live = -1;
  }
  if (moving) for (const name of RUBBLE_SETS) if (sets[name]) sets[name].mesh.instanceMatrix.needsUpdate = true;
  writeEmbers(dt);
  writeImpacts(dt);
  writeFlying(dt);
}

// Shaders made while nothing happens (a few seconds after the world is up, while destruction is
// on), so the first blast does not wait for them. One of each new thing (blast marks and shot marks,
// embers, rubble, the dust and smoke puffs at every step of their fade), as a degenerate shape that
// shows nothing, kept hidden in the scene (destruction.keep): compiled in the background for the scene
// pass on screen (and again with a new graphics level or new lights, post-gpu.js), its shadow casters
// drawn into the shadow maps for one frame.
let warmed = false, upSince = 0, warmNext = 0; // real time (ms): frame times are clamped
const warmQueue = [];
// The warm-up objects are kept (never disposed): WebGPU frees a pipeline with the last thing that drew
// with it, and a mark's mesh is made again on every change.
const warmKept = [];

function degenerate(layout) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  if (layout === 'decal') geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(layout === 'decal' ? 12 : 9), layout === 'decal' ? 4 : 3));
  geo.setIndex([0, 1, 2]);
  return geo;
}

function prewarm() {
  if (warmed) return;
  warmed = true;
  const at = (o) => {
    o.frustumCulled = false;
    o.raycast = () => {};
    return o;
  };
  const group = (...list) => {
    const g = new THREE.Group();
    g.name = 'ground marks warm-up';
    for (const o of list) g.add(at(o));
    return g;
  };
  const decal = (mat) => Object.assign(new THREE.Mesh(degenerate('decal'), mat), { receiveShadow: true, renderOrder: -1 });
  warmQueue.push(
    () => group(decal(decalMaterial('a'))),
    () => group(...['p', 'g', 'f', 'd'].map((k) => decal(decalMaterial(k))), decal(impactMaterial())),
    // Around a pit, and where a building landed (each texture drawn on its own frame).
    ...['a!', 'p!', 'g!', 'A', 'P', 'G', 'F', 'D'].map((k) => () => group(decal(decalMaterial(k)))),
    () => group(Object.assign(new THREE.Mesh(degenerate('embers'), emberMaterial()), { renderOrder: 1 })),
    () => group(...RUBBLE_SETS.map((name) => {
      const m = new THREE.InstancedMesh(shape(name), rubbleMaterial(), 1);
      m.setMatrixAt(0, _m.makeScale(0, 0, 0));
      m.setColorAt(0, _c.set(1, 1, 1));
      m.castShadow = m.receiveShadow = true;
      return m;
    })),
    // Dust and smoke fade from about half opacity (steps 0-5 of 8), sparks from full.
    ...[[DUST_GRAY, false, 6], [DUST_EARTH, false, 6], [SMOKE, false, 6], [SPARK, true, 9]].map(([color, add, steps]) => () => group(...Array.from({ length: steps }, (_, i) => {
      const sp = new THREE.Sprite(puffs._mat(color, add, i / 8));
      sp.scale.setScalar(0);
      return sp;
    }))),
  );
}

/**
 * The next warm-up group, kept hidden in the scene and compiled in the background (destruction.keep;
 * its shadow casters are shown for a frame later, a few at a time); 150 ms between them. Each had been
 * drawn for a frame (its pipelines built in it) right after load, before the city's lamps were lit: a
 * lit material's shader holds the lights, so the first blast built them again in its frame.
 */
let warmBusy = false;
function stepWarm() {
  if (warmBusy || performance.now() < warmNext || !warmQueue.length || !destruction.scene) return;
  const g = warmQueue.shift()();
  warmKept.push(g);
  warmBusy = true;
  stats.warmSteps = (stats.warmSteps ?? 0) + 1;
  destruction.keep(g).finally(() => {
    warmBusy = false;
    warmNext = performance.now() + 150;
  });
}

destruction.register(KEY, {
  records(changes, { live, ev }) {
    if (!E) E = destruction.entities;
    // A building landing (src 'fall') burns nothing, even where a server older than the capital kinds
    // still sends its marks in small letters.
    const fire = !(ev?.length && ev.every((e) => e.src === 'fall'));
    for (const c of changes) {
      if (c.key !== KEY) continue;
      const list = markSources(marksOf(c.rec));
      if (!fire) for (const S of list) S.fire = false;
      setSources('mark', list, live);
      if (!c.rec && impacts.length) (impacts.length = 0), (impactsDirty = true); // repaired: shot marks go too
    }
    if (!live) rush = true;
  },
  update(dt) {
    step(Math.min(0.05, dt));
    if (!warmed && destruction.on && destruction.loaded && performance.now() - (upSince ||= performance.now()) > 4000) prewarm();
    if (warmQueue.length) stepWarm();
  },
  impact,
});

/** For tests and the perf overlay. */
export function marksStats() {
  return { ...stats, sources: sources.size, waiting: [...sources.values()].filter((S) => S.state === 'wait').length, flying: flying.length, embers: embers.length };
}
if (typeof window !== 'undefined') window.__destructMarks = { stats: marksStats, sources, sets, decals };
