// The geometry of a crater patch (destruct-terrain.js), as plain arrays: built in a worker
// (crater-worker.js), or here on the main thread when there is none.
//
// job: {
//   x0, z0, step,          the terrain grid (its north-west corner, cell size)
//   win: [a, b, c, d],     cells whose corner vertices are given (the collider rect)
//   P, N, C?, S?, U?,      those vertices' position, normal, color, splat, uv (row by row from (a, b))
//   rect: [ix0, iz0, ix1, iz1], k,  the patch's cells and how many times finer it is
//   list,                  the craters over the patch ([[x, z, R, D], ...])
//   kp, plist,             the collider: subdivisions per cell (0: none) and the craters over win
// }
// Returns { pos, nrm, col, spl, uv, index, H, rows, cols } (H: Rapier heights, column-major).

import { craterDelta, CRATER } from './destruct-ground.js';

// Linear colors: dug-up soil and charred ground (the palette look), and the tint over the photo
// textures of the realistic look.
const DIRT = [0.1, 0.06, 0.032], CHAR = [0.022, 0.019, 0.016], TINT = [0.6, 0.47, 0.36];
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function vnoise(x, z) {
  const i = Math.floor(x), j = Math.floor(z), fx = x - i, fz = z - j;
  const h = (a, b) => {
    let t = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
    t = Math.imul(t ^ (t >>> 13), 1274126177);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
  const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
  return (h(i, j) * (1 - sx) + h(i + 1, j) * sx) * (1 - sz) + (h(i, j + 1) * (1 - sx) + h(i + 1, j + 1) * sx) * sz;
}

const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * How the ground looks at (x, z) around craters, each 0..1: dirt (dug up and thrown out: the bowl and
 * a blotchy ring of soil past the rim), char (the burnt bottom), shade (painted depth: the bowl's
 * walls darken toward the bottom, so it reads as a hole even under flat night light), soot (dark
 * streaks blown out over the ground around it) and lift (the fresh soil of the rim, lighter).
 */
const MARKS = [0, 0, 1, 0, 0];
function marks(list, x, z) {
  let t = Infinity, near = null;
  for (const c of list) {
    const k = c[2] * CRATER.scorch;
    if (Math.abs(x - c[0]) >= k || Math.abs(z - c[1]) >= k) continue;
    const tc = Math.hypot(x - c[0], z - c[1]) / c[2];
    if (tc < t) (t = tc), (near = c);
  }
  if (t >= CRATER.scorch) return ((MARKS[0] = 0), (MARKS[1] = 0), (MARKS[2] = 1), (MARKS[3] = 0), (MARKS[4] = 0), MARKS);
  const n = vnoise(x * 1.1, z * 1.1);
  MARKS[0] = t < 1.05 ? 1 : clamp((1 - (t - 1.05) / 0.75) * (0.55 + 0.9 * n), 0, 1);
  MARKS[1] = clamp((t < 0.4 ? 1 : 1 - (t - 0.4) / 0.5) * (0.65 + 0.6 * vnoise(x * 1.7 + 9, z * 1.7)), 0, 1);
  MARKS[2] = t < 1 ? 0.5 + 0.5 * smooth(0.1, 1.02, t) : 1;
  // Streaks: noise around the crater's middle, stretched along the rays out of it.
  const a = Math.atan2(z - near[1], x - near[0]);
  const ray = vnoise(a * 5.5 + near[0] * 0.13, t * 0.9 + near[1] * 0.07);
  MARKS[3] = t < 0.85 ? 0 : clamp(smooth(0.85, 1.05, t) * (1 - smooth(1.2, CRATER.scorch, t)) * smooth(0.3, 0.7, ray) * 1.15, 0, 1);
  MARKS[4] = t > 0.9 && t < 1.6 ? (1 - Math.abs(t - 1.18) / 0.42) * (0.6 + 0.6 * n) : 0;
  return MARKS;
}

export function buildPatch(job) {
  const { x0, z0, step, win, P, N, C, S, U, rect, k, list } = job;
  const [a0, b0] = win;
  const ww = win[2] - a0 + 2;
  // A point of the coarse surface: its triangle's three corners and weights (the terrain mesh's
  // own split: corners A (ix, iz), B (ix, iz + 1), C (ix + 1, iz + 1), D (ix + 1, iz); ABD and BCD).
  const I = [0, 0, 0], W = [0, 0, 0];
  const corner = (ix, iz, u, v) => {
    const A = (iz - b0) * ww + (ix - a0), B = A + ww;
    if (u + v <= 1) {
      I[0] = A; I[1] = A + 1; I[2] = B;
      W[0] = 1 - u - v; W[1] = u; W[2] = v;
    } else {
      I[0] = B + 1; I[1] = B; I[2] = A + 1;
      W[0] = u + v - 1; W[1] = 1 - u; W[2] = 1 - v;
    }
  };
  const lerp = (arr, size, comp) => arr[I[0] * size + comp] * W[0] + arr[I[1] * size + comp] * W[1] + arr[I[2] * size + comp] * W[2];

  // ---- the patch mesh ----
  const [ix0, iz0, ix1, iz1] = rect;
  const nx = k * (ix1 - ix0 + 1) + 1, nz = k * (iz1 - iz0 + 1) + 1, n = nx * nz;
  const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3);
  const col = C ? new Float32Array(n * 3) : null, spl = S ? new Float32Array(n * 4) : null, uv = U ? new Float32Array(n * 2) : null;
  const realistic = !!S;
  // The dent at every vertex first; its slope then from the neighbours (it is flat at the rect's
  // edge, where no crater reaches).
  const D = new Float32Array(n), h = step / k;
  for (let b = 0; b < nz; b++) {
    const z = z0 + (iz0 + b / k) * step;
    for (let a = 0; a < nx; a++) D[b * nx + a] = craterDelta(list, x0 + (ix0 + a / k) * step, z);
  }
  for (let b = 0; b < nz; b++) {
    const cz = Math.min(iz1, iz0 + Math.floor(b / k)), v = b / k - (cz - iz0);
    for (let a = 0; a < nx; a++) {
      const cx = Math.min(ix1, ix0 + Math.floor(a / k)), u = a / k - (cx - ix0);
      corner(cx, cz, u, v);
      const o = b * nx + a;
      const x = lerp(P, 3, 0), z = lerp(P, 3, 2), d = D[o];
      pos[o * 3] = x;
      pos[o * 3 + 1] = lerp(P, 3, 1) + d;
      pos[o * 3 + 2] = z;
      // Normal: the coarse one (as drawn) tilted by the slope of the dent.
      const gx = a > 0 && a < nx - 1 ? (D[o + 1] - D[o - 1]) / (2 * h) : 0;
      const gz = b > 0 && b < nz - 1 ? (D[o + nx] - D[o - nx]) / (2 * h) : 0;
      const ny = Math.max(0.05, lerp(N, 3, 1));
      const qx = lerp(N, 3, 0) / ny - gx, qz = lerp(N, 3, 2) / ny - gz, l = Math.hypot(qx, 1, qz);
      nrm[o * 3] = qx / l;
      nrm[o * 3 + 1] = 1 / l;
      nrm[o * 3 + 2] = qz / l;
      const [dirt, char, shade, soot, lift] = marks(list, x, z);
      const dark = shade * (1 - 0.6 * soot) * (1 + 0.35 * lift);
      if (col) {
        for (let q = 0; q < 3; q++) {
          let c = lerp(C, 3, q);
          if (realistic) c *= (1 + (TINT[q] - 1) * dirt) * (1 - 0.72 * char) * dark;
          else c = ((c + (DIRT[q] * (1 + 0.5 * lift) - c) * dirt * 0.85) * (1 - char * 0.75) + CHAR[q] * char * 0.75) * dark;
          col[o * 3 + q] = c;
        }
      }
      if (spl) {
        spl[o * 4] = lerp(S, 4, 0) + 0.7 * dirt; // bare ground and rock instead of grass
        spl[o * 4 + 1] = lerp(S, 4, 1) * (1 - dirt); // snow melted
        spl[o * 4 + 2] = lerp(S, 4, 2) - 0.4 * char - 0.3 * soot;
        spl[o * 4 + 3] = lerp(S, 4, 3) + 0.6 * dirt; // what grass is left, dried out
      }
      if (uv) (uv[o * 2] = lerp(U, 2, 0)), (uv[o * 2 + 1] = lerp(U, 2, 1));
    }
  }
  const index = new (n > 65535 ? Uint32Array : Uint16Array)((nx - 1) * (nz - 1) * 6);
  let q = 0;
  for (let b = 0; b < nz - 1; b++) {
    for (let a = 0; a < nx - 1; a++) {
      const o = b * nx + a;
      index[q++] = o; index[q++] = o + nx; index[q++] = o + 1;
      index[q++] = o + nx; index[q++] = o + nx + 1; index[q++] = o + 1;
    }
  }

  // ---- the collider: a heightfield over win, the coarse surface plus every crater there ----
  let H = null, rows = 0, cols = 0;
  if (job.kp > 0) {
    const [a, b, c, d] = win, kp = job.kp;
    cols = kp * (c - a + 1);
    rows = kp * (d - b + 1);
    H = new Float32Array((cols + 1) * (rows + 1));
    for (let cI = 0; cI <= cols; cI++) {
      const cx = Math.min(c, a + Math.floor(cI / kp)), u = cI / kp - (cx - a);
      for (let r = 0; r <= rows; r++) {
        const cz = Math.min(d, b + Math.floor(r / kp)), v = r / kp - (cz - b);
        corner(cx, cz, u, v);
        H[cI * (rows + 1) + r] = lerp(P, 3, 1) + craterDelta(job.plist, lerp(P, 3, 0), lerp(P, 3, 2));
      }
    }
  }
  return { pos, nrm, col, spl, uv, index, H, rows, cols };
}

/** The buffers of a result, for postMessage. */
export const transferables = (r) => [r.pos, r.nrm, r.col, r.spl, r.uv, r.index, r.H, r.wpos, r.windex].filter(Boolean).map((a) => a.buffer);

// ---- pits in city ground (destruct-pits.js) ------------------------------------------------------------
//
// A pit under a broken city surface, seen through the hole the ground's shaders cut (destruct-pits.js):
// the cut face of the surface layer (asphalt, pavers on their sand bed, turf) standing almost straight
// down from the jagged opening, a ledge where the layer broke off the crushed-stone base, then a rough
// bowl dug into the base and the layers of earth under it, lumpy with loose debris, scorched at the
// bottom (a building's landing leaves grey crushed dust instead). The opening is the outline's polygon
// itself, so the cut in the surface and the pit's rim meet exactly; deeper down the bowl rounds off
// (a big crater's jagged edge does not run down its walls in folds).

export const PIT_CUT = 0.03; // m in from the edge: the foot of the cut face
export const PIT_LEDGE = 0.09; // m in from the edge: where the bowl begins
const F0 = 0.92; // share of the radius at the bowl's first ring

/** How round the bowl is at share f of the radius (0: follows the jagged opening, 1: a circle). */
const roundness = (f) => {
  const t = Math.min(1, Math.max(0, (0.95 - f) / 0.55));
  return t * t * (3 - 2 * t);
};

/**
 * The radius of the bowl's ring at share f (<= F0) toward a direction whose opening is r away, for an
 * opening of mean radius rAvg: the jagged edge near the top, rounding off deeper down, always inside
 * the ledge.
 */
export function pitRing(f, r, rAvg) {
  const w = roundness(f);
  return Math.max(0, Math.min(f * ((1 - w) * r + w * rAvg), (Math.max(0.02, r - PIT_LEDGE - 0.03) * f) / F0));
}

/**
 * Depth of the bowl (below the middle's surface) at share f: D at the middle. A bigger pit (rAvg, m) has
 * a flatter floor and steeper sides, as real craters do; crush (a building's landing): flatter still.
 */
export const pitBowl = (f, D, crush = false, rAvg = 1) => D * (1 - Math.min(1, f) ** ((crush ? 3 : 1.8) + Math.min(1, rAvg / 10)));

/**
 * How far below the surface the pit is at a point e meters in from its edge, on a ring at share f
 * (pitRing): the cut face, the ledge, the bowl (whichever is deeper). Smooth: the collider and resting
 * rubble use it. ys: the surface there, cy: at the middle.
 */
export function pitDepthAt(e, f, D, L, ys, cy, crush = false, rAvg = 1) {
  if (e <= 0) return 0;
  if (e < PIT_CUT) return (L * e) / PIT_CUT;
  const ledge = L + (e < PIT_LEDGE ? 0 : 0.04);
  return Math.max(ledge, ys - (cy - pitBowl(f, D, crush, rAvg)));
}

// Linear colors of the layers.
const PIT_COL = {
  asphaltTop: [0.035, 0.035, 0.034], asphalt: [0.06, 0.058, 0.055],
  paver: [0.3, 0.285, 0.26], bed: [0.3, 0.25, 0.17],
  sod: [0.05, 0.06, 0.022], turf: [0.075, 0.055, 0.032],
  base: [0.22, 0.2, 0.17], topsoil: [0.13, 0.09, 0.055],
  subsoil: [0.21, 0.15, 0.092], clay: [0.27, 0.21, 0.135], deep: [0.16, 0.118, 0.075],
  fill: [0.23, 0.21, 0.18], char: [0.025, 0.022, 0.02], dust: [0.24, 0.23, 0.205],
};
const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const hash2 = (a, b) => {
  let t = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
  t = Math.imul(t ^ (t >>> 13), 1274126177);
  return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
};
const step01 = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The earth's layers z meters down (n: a little noise so the bands are not ruled lines). */
function strata(z, park, n) {
  const zz = z + 0.15 * n;
  let c = park ? PIT_COL.topsoil : PIT_COL.base;
  c = mix3(c, PIT_COL.subsoil, step01(0.35, 0.6, zz));
  c = mix3(c, PIT_COL.clay, step01(1.3, 1.7, zz));
  c = mix3(c, PIT_COL.deep, step01(2.8, 3.4, zz));
  return c;
}

/**
 * The mesh of one pit, as plain arrays in world space.
 * job: { cx, cy, cz (middle of the opening, cy its surface height), D, crush, fire, rAvg (mean radius),
 *        rim: Float32Array [x, y, z] per point of the opening (its polygon, edges subdivided, in
 *        order of angle), kind: Uint8Array per rim point (0 asphalt, 1 paving, 2 grass),
 *        layer: Float32Array per rim point (thickness of the surface layer) }
 * Returns { pos, nrm, col, uv, index, wpos, windex } (w*: the water in it, when it is deep enough).
 */
export function buildPit(job) {
  const { cx, cy, cz, D, rim, kind, layer } = job;
  const crush = !!job.crush, fire = job.fire !== false;
  const M = rim.length / 3;
  let rAvg = job.rAvg;
  if (!(rAvg > 0)) {
    rAvg = 0;
    for (let j = 0; j < M; j++) rAvg += Math.hypot(rim[j * 3] - cx, rim[j * 3 + 2] - cz) / M;
  }
  // Rings: the edge, the foot of the cut face, the ledge, then the bowl (more rings in a bigger pit).
  const nb = Math.max(7, Math.min(28, Math.round(5 + 1.2 * rAvg)));
  const fs = Array.from({ length: nb }, (_, i) => F0 * (1 - (i / nb) ** 1.1));
  const NR = 3 + nb;
  // Columns 0..M (the last one again the first: the texture wraps round the pit without a seam).
  const C1 = M + 1, n = C1 * NR + 1;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), uv = new Float32Array(n * 2);
  const lump = Math.min(0.1 + 0.025 * rAvg, 0.14 * D, 0.6);
  const freq = 2.3 / Math.sqrt(Math.max(1, rAvg / 2));
  const scorch = fire ? Math.min(1, Math.max(0.35, 1.5 / D)) : 0;
  // The grit texture (TILE m) laid flat from above: the bowl's sides are gentle enough for it (a map
  // that also ran with the height streaked the walls; one unrolled round the pit pinched at the middle).
  const TILE = 1.1;
  const put = (o, x, y, z, c) => {
    pos[o * 3] = x; pos[o * 3 + 1] = y; pos[o * 3 + 2] = z;
    col[o * 3] = c[0]; col[o * 3 + 1] = c[1]; col[o * 3 + 2] = c[2];
  };
  for (let jj = 0; jj < C1; jj++) {
    const j = jj % M;
    const rx = rim[j * 3], ry = rim[j * 3 + 1], rz = rim[j * 3 + 2];
    const L = layer[j], k = kind[j];
    const r = Math.max(1e-3, Math.hypot(rx - cx, rz - cz)), ux = (rx - cx) / r, uz = (rz - cz) / r;
    for (let ri = 0; ri < NR; ri++) {
      let x, y, z, c;
      if (ri < 3) {
        const d = Math.max(0, r - [0, PIT_CUT, PIT_LEDGE][ri]);
        x = cx + ux * d;
        z = cz + uz * d;
        if (ri === 0) {
          y = ry;
          c = k === 0 ? PIT_COL.asphaltTop : k === 1 ? PIT_COL.paver : PIT_COL.sod;
        } else if (ri === 1) {
          y = ry - L; // the foot of the cut face: the bottom of the surface layer
          c = k === 0 ? PIT_COL.asphalt : k === 1 ? PIT_COL.bed : PIT_COL.turf;
        } else {
          y = ry - L - 0.03 - 0.03 * vnoise(x * 2.3 + 17, z * 2.3 - 5);
          c = k === 2 ? PIT_COL.topsoil : PIT_COL.base;
        }
      } else {
        const f = fs[ri - 3];
        const d = pitRing(f, r, rAvg);
        x = cx + ux * d;
        z = cz + uz * d;
        const n0 = vnoise(x * freq + 17, z * freq - 5) - 0.5, n1 = vnoise(x * freq * 2.7 + 3, z * freq * 2.7 + 9) - 0.5;
        const jit = hash2(Math.round(x * 50), Math.round(z * 50)) - 0.5;
        const ledge = ry - L - 0.06;
        const w = Math.min(1, (F0 - f) * 3);
        y = Math.min(ledge, cy - pitBowl(f, D, crush, rAvg)) + (2 * n0 + 0.8 * n1 + 0.4 * jit) * lump * w;
        const depth = Math.max(0, ry - y);
        c = strata(depth, k === 2, n1 * 2);
        // The bottom: loose fill, scorched by the blast (less of it in a big crater), or grey with the
        // dust of what came down.
        const bottom = Math.max(0, 1 - f / 0.45) * (0.7 + 0.9 * n0);
        c = mix3(c, PIT_COL.fill, Math.min(1, Math.max(0, bottom)) * 0.6);
        c = mix3(c, fire ? PIT_COL.char : PIT_COL.dust, Math.min(1, Math.max(0, bottom)) * (fire ? 0.85 * scorch : 0.6));
        // Painted depth (it reads as a hole under flat or night light too), and grit.
        const shade = (1 - 0.28 * Math.min(1, depth / Math.max(1, D))) * (0.85 + 0.3 * (jit + 0.5));
        c = [c[0] * shade, c[1] * shade, c[2] * shade];
      }
      const o = jj * NR + ri;
      put(o, x, y, z, c);
      uv[o * 2] = x / TILE;
      uv[o * 2 + 1] = z / TILE;
    }
  }
  // The middle.
  const mid = C1 * NR;
  const nm = vnoise(cx * freq + 17, cz * freq - 5) - 0.5;
  put(mid, cx, cy - D + 2 * nm * lump, cz, fire ? mix3(PIT_COL.fill, PIT_COL.char, 0.85 * scorch) : PIT_COL.dust);
  uv[mid * 2] = cx / TILE;
  uv[mid * 2 + 1] = cz / TILE;
  // Triangles: ring to ring, then a fan to the middle (all facing up out of the pit).
  const index = new (n > 65535 ? Uint32Array : Uint16Array)(M * (NR - 1) * 6 + M * 3);
  let q = 0;
  for (let j = 0; j < M; j++) {
    const j1 = j + 1;
    for (let ri = 0; ri < NR - 1; ri++) {
      const a = j * NR + ri, b = j * NR + ri + 1, c = j1 * NR + ri, d = j1 * NR + ri + 1;
      index[q++] = a; index[q++] = b; index[q++] = c;
      index[q++] = b; index[q++] = d; index[q++] = c;
    }
    index[q++] = j * NR + NR - 1; index[q++] = mid; index[q++] = j1 * NR + NR - 1;
  }
  const nrm = vertexNormals(pos, index);
  // The first and the last column are the same points: one normal for both.
  for (let ri = 0; ri < NR; ri++) {
    const a = ri * 3, b = (M * NR + ri) * 3;
    for (let c = 0; c < 3; c++) nrm[a + c] = nrm[b + c] = (nrm[a + c] + nrm[b + c]) / 2;
    const l = Math.hypot(nrm[a], nrm[a + 1], nrm[a + 2]) || 1;
    for (let c = 0; c < 3; c++) (nrm[a + c] /= l), (nrm[b + c] = nrm[a + c]);
  }

  // Water in the bottom (shown when the weather is wet): a flat polygon a little wider than where the
  // bowl meets its level, so its edge runs under the walls.
  let wpos = null, windex = null;
  if (D >= 0.22) {
    const Dw = Math.min(0.3 + 0.05 * D, 0.32 * D);
    const fw = Math.min(0.85, (Dw / D) ** (1 / ((crush ? 3 : 1.8) + Math.min(1, rAvg / 10))) + 0.06);
    const yw = cy - D + Dw;
    const step = Math.max(1, Math.round(M / 48));
    const m = Math.ceil(M / step);
    wpos = new Float32Array((m + 1) * 3);
    windex = new Uint16Array(m * 3);
    for (let i = 0; i < m; i++) {
      const j = Math.min(M - 1, i * step);
      const r = Math.max(1e-3, Math.hypot(rim[j * 3] - cx, rim[j * 3 + 2] - cz)), d = pitRing(fw, r, rAvg);
      wpos.set([cx + ((rim[j * 3] - cx) / r) * d, yw, cz + ((rim[j * 3 + 2] - cz) / r) * d], i * 3);
      windex.set([i, m, (i + 1) % m], i * 3);
    }
    wpos.set([cx, yw, cz], m * 3);
  }
  return { pos, nrm, col, uv, index, wpos, windex };
}

/** Smooth vertex normals of an indexed triangle list. */
function vertexNormals(pos, index) {
  const nrm = new Float32Array(pos.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const o of [a, b, c]) (nrm[o] += nx), (nrm[o + 1] += ny), (nrm[o + 2] += nz);
  }
  for (let i = 0; i < nrm.length; i += 3) {
    const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]) || 1;
    nrm[i] /= l; nrm[i + 1] /= l; nrm[i + 2] /= l;
  }
  return nrm;
}
