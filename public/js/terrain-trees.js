// Forests and lone trees of the realistic land (terrain.js): low-poly instanced trees standing on the
// land map's forest (terrain-look.js), conifers and broadleaves in stands the way the canopy shading
// has them, plus the odd tree in the meadows. Square chunks of land, each with a detailed set (near
// the camera, casting shadows) and a few-triangle set (far): only one of the two is drawn.
// Decoration only: no colliders, no records (craters and blasts leave them standing).

import * as THREE from 'three';
import { growthOf } from './terrain-look.js';

const CHUNK = 250; // m
// m from the camera to a chunk's nearest point: its detailed trees (they cast the shadows), by quality.
const NEAR_BY_QUALITY = { ultra: 300, high: 200, medium: 140, low: 0 };
function quality() {
  try {
    return (typeof localStorage !== 'undefined' && (localStorage.getItem('world.quality.gpu') || localStorage.getItem('world.quality'))) || 'high';
  } catch {
    return 'high';
  }
}
const CELL = 7.5; // m between candidate trees in a dense wood
const MAX_TREES = 90000;

// ---- shapes (unit height, foot at the origin) ------------------------------------------------------
// Detailed trees: a dense core (an opaque blob or cone that keeps the tree solid from afar) wrapped in
// alpha-cut cards: drooping branch sprays on a spruce, leaf clusters on a broadleaf. Normals point
// out from the crown's middle, so a tree is lit as one soft volume, not card by card. Cards come in
// pairs (both windings) for the same reason. Far trees: the core alone, a few triangles.
// One texture for all (drawn here on a canvas): branch spray | leaf cluster | bark | dense foliage.

function rand(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Atlas columns (u ranges): branch spray, leaf cluster, bark, dense foliage.
const U_BRANCH = [0, 0.25], U_LEAF = [0.25, 0.5], U_BARK = [0.5, 0.75], U_DENSE = [0.75, 1];

function atlasTexture() {
  if (typeof document === 'undefined') return null;
  const W = 512, H = 256, cw = W / 4;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  const r = rand(5);
  const green = (k) => {
    const l = 150 + 105 * k;
    return `rgb(${Math.round(l * 0.86)},${Math.round(l)},${Math.round(l * 0.8)})`;
  };
  // Branch spray: a stem from the base (bottom) to the tip, side twigs thick with needles.
  g.lineCap = 'round';
  for (let s = 0; s < 3; s++) {
    const x0 = cw / 2 + (s - 1) * 22;
    for (let y = H - 6; y > 14; y -= 5) {
      const t = 1 - y / H; // toward the tip
      const len = (cw * 0.42) * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, t * 1.1))) * (s === 1 ? 1 : 0.6);
      for (const side of [-1, 1]) {
        const ex = x0 + side * len, ey = y - len * 0.55;
        g.strokeStyle = green(0.2 + 0.5 * r());
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(ex, ey);
        g.stroke();
        for (let k = 0; k < 7; k++) {
          const f = k / 7, px = x0 + (ex - x0) * f, py = y + (ey - y) * f;
          g.strokeStyle = green(r());
          g.lineWidth = 1.4;
          for (const ns of [-1, 1]) {
            g.beginPath();
            g.moveTo(px, py);
            g.lineTo(px + ns * 4 + side * 3, py - 5 - 3 * r());
            g.stroke();
          }
        }
      }
    }
  }
  // Leaf cluster: overlapping small leaves inside a lumpy disc.
  for (let i = 0; i < 900; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * (cw * 0.46) * (0.8 + 0.2 * Math.sin(a * 5));
    const x = cw * 1.5 + Math.cos(a) * d, y = H / 2 + Math.sin(a) * d * 1.8;
    g.fillStyle = green(0.15 + 0.85 * r());
    g.beginPath();
    g.ellipse(x, y, 4 + 3 * r(), 2.5 + 1.5 * r(), r() * Math.PI, 0, Math.PI * 2);
    g.fill();
  }
  // Bark: grey-brown with vertical streaks (tinted by the vertex color).
  for (let x = cw * 2; x < cw * 3; x++) {
    const v = Math.round(150 + 80 * r());
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(x, 0, 1, H);
  }
  // Dense foliage: needle / leaf speckle, no holes.
  g.fillStyle = green(0.3);
  g.fillRect(cw * 3, 0, cw, H);
  for (let i = 0; i < 2500; i++) {
    g.fillStyle = green(r());
    g.fillRect(cw * 3 + r() * cw, r() * H, 2 + 2 * r(), 2 + 2 * r());
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 4;
  return t;
}

/** Builds a non-indexed geometry from triangles with soft normals and atlas uvs. */
function builder() {
  const pos = [], nrm = [], col = [], uv = [];
  return {
    tri(p, n, c, t) {
      for (let i = 0; i < 3; i++) {
        pos.push(...p[i]);
        nrm.push(...n[i]);
        col.push(...c[i]);
        uv.push(...t[i]);
      }
    },
    /** A card a-b-c-d (two triangles), both windings. */
    card(p, n, c, t) {
      this.tri([p[0], p[1], p[2]], [n[0], n[1], n[2]], [c[0], c[1], c[2]], [t[0], t[1], t[2]]);
      this.tri([p[0], p[2], p[3]], [n[0], n[2], n[3]], [c[0], c[2], c[3]], [t[0], t[2], t[3]]);
      this.tri([p[2], p[1], p[0]], [n[2], n[1], n[0]], [c[2], c[1], c[0]], [t[2], t[1], t[0]]);
      this.tri([p[3], p[2], p[0]], [n[3], n[2], n[0]], [c[3], c[2], c[0]], [t[3], t[2], t[0]]);
    },
    done() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.computeBoundingSphere();
      return g;
    },
  };
}
const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const lerpU = (range, f) => range[0] + (range[1] - range[0]) * f;
// Trunks are tinted by the instance's foliage color too: their vertex color is bark over foliage.
const BARK = [1.6, 0.8, 1.2];
const grey = (k) => [k, k, k];
/** Soft normal: out from the crown's axis point at height cy, tilted up a little. */
const soft = (p, cy, up = 0.35) => norm([p[0], p[1] - cy + up * 0.3, p[2]]);

function trunk(b, r, h, sides) {
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2, a1 = ((i + 1) / sides) * Math.PI * 2;
    const p0 = [Math.cos(a0) * r, 0, Math.sin(a0) * r], p1 = [Math.cos(a1) * r, 0, Math.sin(a1) * r];
    const q0 = [p0[0] * 0.5, h, p0[2] * 0.5], q1 = [p1[0] * 0.5, h, p1[2] * 0.5];
    const n0 = norm([p0[0], 0, p0[2]]), n1 = norm([p1[0], 0, p1[2]]);
    const u0 = lerpU(U_BARK, i / sides), u1 = lerpU(U_BARK, (i + 1) / sides);
    b.tri([p0, q0, p1], [n0, n0, n1], [BARK, BARK, BARK], [[u0, 0], [u0, 1], [u1, 0]]);
    b.tri([p1, q0, q1], [n1, n0, n1], [BARK, BARK, BARK], [[u1, 0], [u0, 1], [u1, 1]]);
  }
}

/** A cone core from y0 to the top (opaque dense foliage). */
function core(b, y0, top, rad, sides, cy, shade = 0.55) {
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2, a1 = ((i + 1) / sides) * Math.PI * 2;
    const p0 = [Math.cos(a0) * rad, y0, Math.sin(a0) * rad], p1 = [Math.cos(a1) * rad, y0, Math.sin(a1) * rad], ap = [0, top, 0];
    const u0 = lerpU(U_DENSE, i / sides), u1 = lerpU(U_DENSE, (i + 1) / sides);
    b.tri([p0, ap, p1], [soft(p0, cy), [0, 1, 0], soft(p1, cy)], [grey(shade), grey(shade * 1.2), grey(shade)], [[u0, 0.05], [(u0 + u1) / 2, 0.95], [u1, 0.05]]);
  }
}

/** A spruce. */
function conifer(detail) {
  const b = builder(), r = rand(detail ? 11 : 12);
  if (!detail) {
    core(b, 0.08, 1, 0.23, 6, 0.45, 0.85);
    return b.done();
  }
  trunk(b, 0.02, 0.35, 5);
  core(b, 0.14, 0.98, 0.13, 7, 0.5, 0.42);
  const tiers = 8;
  for (let k = 0; k < tiers; k++) {
    const f = k / (tiers - 1);
    const y = 0.12 + f * 0.8, rad = 0.26 * (1 - f * 0.82) + 0.025;
    const n = k < 5 ? 5 : 4;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + k * 0.9 + r() * 0.4;
      const d = [Math.cos(a), 0, Math.sin(a)], s = [-Math.sin(a), 0, Math.cos(a)];
      const len = rad * (0.85 + 0.3 * r()), w = len * 0.5, droop = len * (0.25 + 0.2 * r()), tilt = (r() - 0.5) * 0.25 * w;
      const base = [d[0] * 0.01, y + 0.02, d[2] * 0.01];
      const tip = [d[0] * len, y - droop, d[2] * len];
      const p = [
        [base[0] - s[0] * w * 0.2, base[1], base[2] - s[2] * w * 0.2],
        [tip[0] - s[0] * w, tip[1] + tilt, tip[2] - s[2] * w],
        [tip[0] + s[0] * w, tip[1] - tilt, tip[2] + s[2] * w],
        [base[0] + s[0] * w * 0.2, base[1], base[2] + s[2] * w * 0.2],
      ];
      const shade = 0.7 + 0.45 * f;
      b.card(p, p.map((q) => soft(q, y + 0.05)), [grey(shade * 0.75), grey(shade), grey(shade), grey(shade * 0.75)], [[lerpU(U_BRANCH, 0.4), 0], [lerpU(U_BRANCH, 0), 1], [lerpU(U_BRANCH, 1), 1], [lerpU(U_BRANCH, 0.6), 0]].map(([u, v]) => [u, 1 - v * 0.96]));
    }
  }
  return b.done();
}

/** A broadleaf tree. */
function broadleaf(detail) {
  const b = builder(), r = rand(detail ? 21 : 22);
  const cy = 0.62, R = detail ? 0.3 : 0.34;
  if (detail) trunk(b, 0.03, 0.5, 5);
  // The core: a lumpy icosahedron, darker inside the crown.
  const ico = new THREE.IcosahedronGeometry(1, detail ? 1 : 0); // non-indexed
  const p = ico.attributes.position, jit = new Map();
  const key = (x, y, z) => `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
  const coreR = detail ? R * 0.82 : R;
  for (let i = 0; i < p.count; i += 3) {
    const v = [0, 1, 2].map((k) => {
      const x = p.getX(i + k), y = p.getY(i + k), z = p.getZ(i + k), id = key(x, y, z);
      if (!jit.has(id)) jit.set(id, 0.85 + 0.3 * r());
      const s = jit.get(id);
      return [x * coreR * s * 1.1, cy + y * coreR * s * 0.85, z * coreR * s * 1.1];
    });
    const shade = v.map((q) => grey((detail ? 0.45 : 0.7) + 0.35 * Math.min(1, Math.max(0, (q[1] - cy + R) / (2 * R)))));
    const uvs = v.map((q, k) => [lerpU(U_DENSE, 0.1 + 0.8 * ((k * 0.37 + q[0] * 3) % 1 + 1) % 1), 0.1 + 0.8 * ((q[1] * 3) % 1)]);
    b.tri(v, v.map((q) => soft(q, cy, 0.5)), shade, uvs);
  }
  ico.dispose();
  if (detail) {
    // Leaf clusters on the crown's surface, facing out (with some scatter).
    for (let i = 0; i < 16; i++) {
      const u = r() * 2 - 1, a = r() * Math.PI * 2, sq = Math.sqrt(1 - u * u);
      const nrm = [sq * Math.cos(a), u * 0.85 + 0.15, sq * Math.sin(a)];
      const c = [nrm[0] * R * 1.0, cy + nrm[1] * R * 0.85, nrm[2] * R * 1.0];
      // Two axes across the card, perpendicular to its normal (randomly turned).
      const t0 = norm(Math.abs(nrm[1]) < 0.9 ? [nrm[2], 0, -nrm[0]] : [1, 0, 0]);
      const t1 = norm([nrm[1] * t0[2] - nrm[2] * t0[1], nrm[2] * t0[0] - nrm[0] * t0[2], nrm[0] * t0[1] - nrm[1] * t0[0]]);
      const sz = R * (0.5 + 0.25 * r()), rot = r() * Math.PI;
      const ax = t0.map((q, k) => (q * Math.cos(rot) + t1[k] * Math.sin(rot)) * sz), ay = t1.map((q, k) => (q * Math.cos(rot) - t0[k] * Math.sin(rot)) * sz);
      const pts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => [c[0] + ax[0] * sx + ay[0] * sy, c[1] + ax[1] * sx + ay[1] * sy, c[2] + ax[2] * sx + ay[2] * sy]);
      const shade = 0.75 + 0.4 * Math.max(0, nrm[1]);
      b.card(pts, pts.map((q) => soft(q, cy, 0.5)), pts.map(() => grey(shade)), [[U_LEAF[0], 0], [U_LEAF[1], 0], [U_LEAF[1], 1], [U_LEAF[0], 1]]);
    }
  }
  return b.done();
}

let shapes = null;
function treeShapes() {
  if (!shapes) {
    const map = atlasTexture();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, map, alphaTest: map ? 0.5 : 0 });
    shapes = {
      mat,
      near: [conifer(true), broadleaf(true)],
      far: [conifer(false), broadleaf(false)],
    };
  }
  return shapes;
}

// ---- placement -------------------------------------------------------------------------------------

function cellHash(ix, iz, seed) {
  let h = (Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iz, 0x165667b1) ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * The trees of a terrain. land: terrain.js's land map ({ data, row, step, x0, z0, H, treeline }),
 * info: { base, maxH, shores } (shores: water surfaces, [{ rect, level }]: no trees under them).
 * Returns { group, update(camera), dispose() } or null (nothing grows).
 */
export function buildTrees(def, land, info) {
  const wet = (info.shores ?? []).filter((w) => w.level > info.base - 1);
  const underWater = (x, y, z) => wet.some(({ rect: q, level }) => y < level + 0.6 && x > q[0] && x < q[2] && z > q[1] && z < q[3]);
  const g = growthOf(def);
  if (g.forest <= -1) return null;
  const { data, row, step, x0, z0, H } = land;
  const res = row - 1, size = res * step;
  const seed = Math.imul((def.seed ?? 1) + 977, 0x9e3779b1) >>> 0;
  const span = Math.max(1, info.maxH - info.base);
  const sample = (arr, stride, ch, x, z) => {
    const fx = Math.min(res - 1e-6, Math.max(0, (x - x0) / step)), fz = Math.min(res - 1e-6, Math.max(0, (z - z0) / step));
    const ix = Math.floor(fx), iz = Math.floor(fz), u = fx - ix, v = fz - iz;
    const at = (i, j) => arr[((iz + j) * row + ix + i) * stride + ch];
    return at(0, 0) * (1 - u) * (1 - v) + at(1, 0) * u * (1 - v) + at(0, 1) * (1 - u) * v + at(1, 1) * u * v;
  };
  // The ground as drawn (the mesh's own triangles: corners A, A+1, B / B+1, B, A+1).
  const ground = (x, z) => {
    const fx = Math.min(res - 1e-6, Math.max(0, (x - x0) / step)), fz = Math.min(res - 1e-6, Math.max(0, (z - z0) / step));
    const ix = Math.floor(fx), iz = Math.floor(fz), u = fx - ix, v = fz - iz;
    const A = iz * row + ix, B = A + row;
    return u + v <= 1 ? H[A] * (1 - u - v) + H[A + 1] * u + H[B] * v : H[B + 1] * (u + v - 1) + H[B] * (1 - u) + H[A + 1] * (1 - v);
  };
  const nChunks = Math.ceil(size / CHUNK);
  const chunks = new Map();
  const conA = new THREE.Color(...g.conifer), broA = new THREE.Color(...g.broad);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const cells = Math.floor(size / CELL);
  let total = 0;
  for (let iz = 0; iz < cells && total < MAX_TREES; iz++) {
    for (let ix = 0; ix < cells; ix++) {
      const h = cellHash(ix, iz, seed);
      const x = x0 + (ix + (h & 0xffff) / 65536) * CELL, z = z0 + (iz + (h >>> 16) / 65536) * CELL;
      const forest = sample(data, 4, 0, x, z) / 255;
      const h2 = cellHash(ix, iz, seed + 1) / 4294967296;
      let lone = false;
      if (forest < 0.3) {
        // A lone tree now and then, in open grassland (not in fields, yards or scree).
        if (h2 > 0.0035 || sample(data, 4, 1, x, z) > 40 || sample(data, 4, 2, x, z) > 40 || sample(data, 4, 3, x, z) > 30) continue;
        lone = true;
      } else if (h2 > Math.min(0.92, (forest - 0.25) * 1.6)) continue;
      const y = ground(x, z);
      if (y < info.base + 0.5 || (wet.length && underWater(x, y, z))) continue;
      // Too steep for a tree: compare the ground a few meters around.
      const sl = Math.hypot(ground(x + 3, z) - ground(x - 3, z), ground(x, z + 3) - ground(x, z - 3)) / 6;
      if (sl > 0.85 || (lone && sl > 0.35)) continue;
      const rel = (y - info.base) / span;
      const stands = Math.sin(x * 0.0093 + Math.sin(z * 0.0121) * 1.9) * Math.sin(z * 0.0087 + Math.sin(x * 0.0143) * 1.7);
      const h3 = cellHash(ix, iz, seed + 2) / 4294967296, h4 = cellHash(ix, iz, seed + 3) / 4294967296;
      const broad = lone || (h3 - 0.5) * 0.8 + stands * 0.6 - rel * 1.4 + 0.25 > 0;
      const edge = lone ? 1 : 0.65 + 0.35 * Math.min(1, (forest - 0.3) / 0.4);
      const height = (broad ? 9 + 8 * h4 : 13 + 13 * h4) * edge * (lone ? 1.15 : 1);
      const width = height * (broad ? 0.95 + 0.3 * h3 : 0.8 + 0.25 * h3);
      q.setFromAxisAngle(up, h3 * Math.PI * 2);
      s.set(width, height, width);
      p.set(x, y - 0.4, z);
      m.compose(p, q, s);
      const key = Math.min(nChunks - 1, Math.floor((x - x0) / CHUNK)) * 1000 + Math.min(nChunks - 1, Math.floor((z - z0) / CHUNK));
      let c = chunks.get(key);
      if (!c) chunks.set(key, (c = { list: [[], []], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }));
      const color = (broad ? broA : conA).clone().multiplyScalar((0.7 + (0.55 * cellHash(ix, iz, seed + 4)) / 4294967296) * 1.9); // over the atlas' ~0.5
      if (def.palette === 'autumn' && broad) color.lerp(new THREE.Color(0.2, 0.09, 0.015), cellHash(ix, iz, seed + 5) / 4294967296);
      c.list[broad ? 1 : 0].push(m.clone(), color);
      c.min = [Math.min(c.min[0], x), Math.min(c.min[1], y), Math.min(c.min[2], z)];
      c.max = [Math.max(c.max[0], x), Math.max(c.max[1], y + height), Math.max(c.max[2], z)];
      total++;
    }
  }
  if (!total) return null;
  const NEAR = NEAR_BY_QUALITY[quality()] ?? 230;
  const sh = treeShapes();
  const group = new THREE.Group();
  group.name = 'forest';
  const mk = (geo, n, near) => {
    const im = new THREE.InstancedMesh(geo, sh.mat, Math.max(1, n));
    im.castShadow = near;
    im.receiveShadow = true;
    im.visible = false;
    im.raycast = () => {}; // decoration: never in the way of picking and snapping
    im.userData.forest = true;
    group.add(im);
    return im;
  };
  // Near: one detailed set per chunk (shown when the camera is close). Far: one set per tree kind for
  // the whole land (a draw call each), written again without the near chunks whenever those change.
  const sets = [], all = [[], []];
  for (const c of chunks.values()) {
    const set = { min: c.min, max: c.max, near: [], ranges: [null, null], isNear: false };
    for (let k = 0; k < 2; k++) {
      const list = c.list[k];
      const n = list.length / 2;
      if (!n) continue;
      const im = mk(sh.near[k], n, true);
      for (let i = 0; i < n; i++) {
        im.setMatrixAt(i, list[i * 2]);
        im.setColorAt(i, list[i * 2 + 1]);
      }
      im.computeBoundingSphere();
      set.near.push(im);
      set.ranges[k] = [all[k].length / 2, all[k].length / 2 + n];
      all[k].push(...list);
    }
    sets.push(set);
  }
  // Every tree's matrix and color once, for the far sets to copy from.
  const src = all.map((list) => {
    const n = list.length / 2, m = new Float32Array(n * 16), col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      list[i * 2].toArray(m, i * 16);
      list[i * 2 + 1].toArray(col, i * 3);
    }
    return { n, m, col };
  });
  const far = src.map((s, k) => {
    const im = mk(sh.far[k], s.n, false);
    im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, s.n) * 3), 3);
    return im;
  });
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const st of sets) for (let i = 0; i < 3; i++) (lo[i] = Math.min(lo[i], st.min[i])), (hi[i] = Math.max(hi[i], st.max[i]));
  const bounds = new THREE.Box3(new THREE.Vector3(...lo), new THREE.Vector3(...hi)).getBoundingSphere(new THREE.Sphere());
  function writeFar() {
    for (let k = 0; k < 2; k++) {
      const im = far[k], s = src[k];
      let n = 0;
      for (const st of sets) {
        const r = st.ranges[k];
        if (!r || st.isNear) continue;
        im.instanceMatrix.array.set(s.m.subarray(r[0] * 16, r[1] * 16), n * 16);
        im.instanceColor.array.set(s.col.subarray(r[0] * 3, r[1] * 3), n * 3);
        n += r[1] - r[0];
      }
      im.count = n;
      im.visible = n > 0;
      im.instanceMatrix.needsUpdate = true;
      im.instanceColor.needsUpdate = true;
      im.boundingSphere = bounds; // all the land's trees, whichever are written
    }
  }
  const last = new THREE.Vector3(Infinity, 0, 0);
  const cam = new THREE.Vector3();
  let first = true;
  function update(camera) {
    if (!camera) return;
    camera.getWorldPosition(cam);
    if (cam.distanceToSquared(last) < 15 * 15) return;
    last.copy(cam);
    let changed = first;
    first = false;
    for (const st of sets) {
      const dx = Math.max(st.min[0] - cam.x, 0, cam.x - st.max[0]);
      const dy = Math.max(st.min[1] - cam.y, 0, cam.y - st.max[1]);
      const dz = Math.max(st.min[2] - cam.z, 0, cam.z - st.max[2]);
      const isNear = Math.hypot(dx, dy, dz) < NEAR;
      if (isNear !== st.isNear) changed = true;
      st.isNear = isNear;
      for (const im of st.near) im.visible = isNear;
    }
    if (changed) writeFar();
  }
  function dispose() {
    for (const im of group.children) im.dispose();
    group.removeFromParent();
  }
  return { group, update, dispose, count: total };
}
