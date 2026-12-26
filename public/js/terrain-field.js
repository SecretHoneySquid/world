// Terrain height math with no rendering dependencies, shared by the browser
// (meshes, placement) and the server (zones, spot finding).

import { makeNoise2D, fbm, ridged } from './noise.js';

export const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

function segmentParam(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const len2 = dx * dx + dz * dz || 1;
  const u = Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / len2));
  const cx = ax + u * dx, cz = az + u * dz;
  return { u, d: Math.hypot(px - cx, pz - cz), len: Math.sqrt(len2) };
}

// Integer hash of a grid cell (deterministic, platform independent).
function cellHash(ix, iz, seed) {
  let h = (Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iz, 0x165667b1) ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// One octave of gully noise ("phacelle" noise, after Rune Skovbo Johansen): cosine stripes splatted on
// a jittered grid, all running down the slope, blended as phase vectors and normalized, so the stripes
// stay clean and continuous (no pinnacles where cells overlap) and fork where the phases disagree, as
// gullies branch. (kx, kz) is the across-slope wave vector in cells (its length sets the stripe count
// per cell). Writes [cos phase, sin phase, strength 0..1 (low at the forks)] to out.
function gullyOctave(px, pz, kx, kz, seed, out) {
  const ix = Math.floor(px), iz = Math.floor(pz), fx = px - ix, fz = pz - iz;
  let c = 0, s = 0, wt = 0;
  for (let i = -2; i <= 1; i++) {
    for (let j = -2; j <= 1; j++) {
      const h = cellHash(ix - i, iz - j, seed);
      const ox = fx + i - (h & 0xffff) / 131072, oz = fz + j - (h >>> 16) / 131072;
      // Gaussian falloff, shifted to reach exactly 0 at d^2 = 2.4 so far cells can be skipped.
      const w = Math.exp(-2 * (ox * ox + oz * oz)) - 0.00823;
      if (w <= 0) continue;
      const m = 2 * Math.PI * (ox * kx + oz * kz);
      c += Math.cos(m) * w;
      s += Math.sin(m) * w;
      wt += w;
    }
  }
  c /= wt;
  s /= wt;
  const mag = Math.hypot(c, s) || 1e-9;
  out[0] = c / mag;
  out[1] = s / mag;
  out[2] = smooth(0.08, 0.5, mag);
}

/** Height of the ground plane that continues the land to the horizon. */
export const horizonHeight = (def) => (def.base_height ?? 0) - 1;

/** Grid cells per side of a terrain's mesh (and of its collider, which uses the mesh's vertices). */
export const terrainResolution = (def) => Math.min(256, Math.max(16, def.resolution ?? 128));

/**
 * Cells per side the mesh is drawn with: the realistic look draws land with mountains finer than the
 * resolution asked for (their erosion detail needs ~8 m cells), up to 512.
 */
export function meshResolution(def) {
  const res = terrainResolution(def);
  if (def.look !== 'realistic' || !(def.features ?? []).some((f) => f.type === 'mountain' || f.type === 'range')) return res;
  return Math.max(res, Math.min(512, Math.round(def.size / 8)));
}

/** Builds the height function for a terrain entity. */
/** zones(): areas to flatten to just below base height (cities), [{ cx, cz, hw, hd, margin }]. */
export function makeHeightField(def, zones = () => []) {
  const seed = def.seed ?? 1;
  const [cx, cz] = def.center ?? [0, 0];
  const half = def.size / 2;
  const base = def.base_height ?? 0;
  const noiseH = def.noise_height ?? 6;
  const rough = def.roughness ?? 0.3;
  const edge = def.edge_falloff ?? true;
  const ground = makeNoise2D(seed);
  const detail = makeNoise2D(seed + 101);
  const features = (def.features ?? []).map((f, i) => {
    const R = f.radius ?? 100;
    const massif = f.type === 'mountain' || f.type === 'range';
    // Gully spacing of the first erosion octave grows with the mountain; each next octave halves it,
    // down to ~25 m.
    const gcell = Math.min(240, Math.max(50, R * 0.34));
    // Lower summits around a mountain (or along a range), placed from its seed.
    const sats = [];
    if (massif) {
      let r = Math.imul((f.seed ?? seed * 31 + i * 7) + 71, 0x9e3779b1) >>> 0;
      const rnd = () => ((r = (Math.imul(r ^ (r >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 4294967296);
      const n = f.to ? 2 : 3;
      const a0 = rnd() * Math.PI * 2;
      for (let k = 0; k < n; k++) {
        const a = a0 + (k * Math.PI * 2) / n + (rnd() - 0.5) * 1.3;
        const d = R * (0.5 + 0.3 * rnd());
        const [ox, oz] = f.to ? [f.at[0] + (f.to[0] - f.at[0]) * (k + 0.5) / n, f.at[1] + (f.to[1] - f.at[1]) * (k + 0.5) / n] : f.at;
        sats.push({ x: ox + Math.cos(a) * d, z: oz + Math.sin(a) * d, r: R * (0.42 + 0.16 * rnd()), h: 0.38 + 0.22 * rnd() });
      }
    }
    return {
      sats,
      ...f,
      sharp: f.sharpness ?? 1,
      n: makeNoise2D((f.seed ?? seed * 31 + i * 7) + 13),
      gseed: Math.imul((f.seed ?? seed * 31 + i * 7) + 29, 0x9e3779b1) >>> 0,
      gcell,
      goct: Math.max(1, Math.min(4, Math.floor(Math.log2(gcell / 25)) + 1)),
      // How far out the feature reaches, in radii: massifs have long foothills.
      reach: massif ? 1.7 : 1.25,
      // Widths of the summit and the shoulders, in radii: a mountain much taller than wide gets broader
      // ones, so its faces stay climbable-steep (~50 deg) instead of needles.
      s1: Math.max(0.34, (0.36 * Math.abs(f.height ?? 0)) / R),
      s2: Math.max(0.85, (0.72 * Math.abs(f.height ?? 0)) / R),
    };
  });
  const gully = [0, 0, 0];

  // ---- mountains and ranges: a massif, then an erosion filter --------------------------------------
  // The massif is smooth and lobed: a peaked summit with concave flanks that run out in long foothills,
  // spurs and secondary summits from a domain-warped, low-frequency ridged noise. The erosion filter
  // then cuts gullies that run straight down its slopes and branch (each finer octave follows the
  // slope the coarser ones left), with knife-edge crests between them: radial ridges and valleys, as
  // water and frost carve real mountains, instead of noise spikes.

  function massifProfile(f, t) {
    // Broad shoulders carrying a summit pyramid, concave lower flanks and a long foothill tail.
    const p = (0.42 * Math.exp(-((t / f.s1) ** 2)) + 0.58 * Math.exp(-((t / f.s2) ** 2))) * (1 - smooth(1.15, f.reach, t));
    return f.sharp === 1 ? p : Math.pow(p, f.sharp);
  }

  // Polynomial smooth maximum: where two summits' slopes meet, a saddle instead of a crease.
  const smax = (a, b, k) => {
    const d = Math.max(k - Math.abs(a - b), 0);
    return Math.max(a, b) + (d * d) / (4 * k);
  };

  function massifBase(f, x, z) {
    const R = f.radius, q = 1 / (R * 1.15);
    // Lobes and spurs: the plane warped at the massif's own scale.
    const wx = x + 0.3 * R * f.n(x * q + 3.1, z * q - 7.7), wz = z + 0.3 * R * f.n(x * q - 5.3, z * q + 1.9);
    let t, along = 1;
    if (f.to) {
      const s = segmentParam(wx, wz, f.at[0], f.at[1], f.to[0], f.to[1]);
      t = s.d / R;
      // Peaks and saddles along the crest; the ends a little lower.
      along = (0.74 + 0.3 * f.n((s.u * s.len) / (R * 1.4), 3.7)) * (1 - 0.18 * smooth(0.25, 0, Math.min(s.u, 1 - s.u) * (s.len / R)));
    } else {
      t = Math.hypot(wx - f.at[0], wz - f.at[1]) / R;
    }
    t *= 1 + 0.12 * f.n(x / (R * 0.45) + 11.3, z / (R * 0.45) - 4.1);
    let p = t < f.reach ? massifProfile(f, t) * along : 0;
    // A mountain is a massif, not a lone cone: lower summits stand on its shoulders.
    for (const sat of f.sats) {
      const ts = Math.hypot(wx - sat.x, wz - sat.z) / sat.r;
      if (ts >= f.reach) continue;
      const ps = sat.h * massifProfile(f, ts);
      p = smax(p, ps, 0.3 * Math.min(p, ps) + 1e-9);
    }
    if (p <= 0) return 0;
    // Shoulders and saddles from a large-scale ridged noise, strongest up high (never spiky: it is
    // far coarser than the gullies).
    const rel = ridged(f.n, wx / (R * 0.62) + 17.7, wz / (R * 0.62) - 9.9, 2);
    return f.height * p * (1 + 0.36 * (rel - 0.5) * smooth(0.05, 0.5, p));
  }

  function massifHeight(f, x, z) {
    const h = massifBase(f, x, z);
    if (h <= 0 || f.height <= 0) return h;
    const e = Math.min(12, f.gcell * 0.2);
    const h1 = massifBase(f, x + e, z), h2 = massifBase(f, x, z + e);
    let sx = (h1 - h) / e, sz = (h2 - h) / e;
    const rel = Math.min(1, h / f.height);
    // Summits keep their shape (a little), the foot of the slopes fades into the plain.
    const mask = smooth(0.0, 0.12, rel) * (1 - 0.3 * smooth(0.8, 1, rel));
    if (mask <= 0) return h;
    let carve = 0, cell = f.gcell;
    let amp = Math.min(cell * 0.36, f.height * 0.2);
    for (let o = 0; o < f.goct; o++) {
      const slope = Math.hypot(sx, sz);
      if (slope < 1e-3) break;
      const str = smooth(0.04, 0.5, slope) * mask;
      if (str <= 0) break;
      // Across the slope, ~0.9 stripes per cell.
      const k = 0.9 / slope, kx = -sz * k, kz = sx * k;
      gullyOctave(x / cell, z / cell, kx, kz, f.gseed + o * 101, gully);
      const C = gully[0], S = gully[1];
      // Stripe profile: the coarsest octave has knife-edge crests (arêtes) between rounded gully
      // floors, 1 - 2|sin(phase / 2)|; the finer ones are rounder, so ridgelines are not serrated.
      const sharpK = o === 0 ? 0.7 : o === 1 ? 0.3 : 0;
      const v = sharpK * (1 - Math.sqrt(2 * Math.max(0, 1 - C))) + (1 - sharpK) * C;
      const dv = sharpK * (S < 0 ? 1 : -1) * Math.sqrt(Math.max(0, (1 + C) / 2)) - (1 - sharpK) * S; // per radian of phase
      const a = amp * str * gully[2];
      carve += a * (v - 1) * 0.5;
      // The next octave follows the slope this one left (its gullies branch off the walls).
      const g = (a * 0.5 * dv * 2 * Math.PI) / cell;
      sx += g * kx;
      sz += g * kz;
      amp *= 0.4;
      cell *= 0.5;
    }
    return h + carve;
  }

  function shapeHeight(f, x, z) {
    let t, u = 0, len = 0;
    if (f.to) {
      const s = segmentParam(x, z, f.at[0], f.at[1], f.to[0], f.to[1]);
      t = s.d / f.radius;
      u = s.u;
      len = s.len;
    } else {
      t = Math.hypot(x - f.at[0], z - f.at[1]) / f.radius;
    }
    // Wobble the outline so features never look like perfect circles.
    t *= 1 + 0.22 * f.n(x / (f.radius * 0.6), z / (f.radius * 0.6));
    if (t >= 1.25) return 0;
    switch (f.type) {
      case 'hill': {
        if (t >= 1) return 0;
        const s = 1 - t * t;
        return f.height * Math.pow(s * s, f.sharp);
      }
      case 'plateau':
        return f.height * (1 - smooth(0.7, 1, t));
      case 'crater': {
        const rim = Math.exp(-(((t - 0.8) / 0.16) ** 2));
        return f.height * (rim - 0.7 * (1 - smooth(0, 0.8, t)));
      }
      case 'valley': {
        if (t >= 1) return 0;
        const s = 1 - t * t;
        return f.height * Math.pow(s * s, 1 / f.sharp);
      }
      default:
        void u, len;
        return 0;
    }
  }

  // Quick reject: a point farther than reach radii from a feature's center or segment.
  function near(f, x, z) {
    const r = f.radius * (f.type === 'mountain' || f.type === 'range' ? f.reach * 1.35 : 1.6);
    if (f.to) return segmentParam(x, z, f.at[0], f.at[1], f.to[0], f.to[1]).d < r;
    const dx = x - f.at[0], dz = z - f.at[1];
    return dx * dx + dz * dz < r * r;
  }

  function featureHeight(f, x, z) {
    if (!near(f, x, z)) return 0;
    return f.type === 'mountain' || f.type === 'range' ? massifHeight(f, x, z) : shapeHeight(f, x, z);
  }

  function heightAt(x, z) {
    let h = base;
    h += noiseH * fbm(ground, x / 220, z / 220, 4);
    h += noiseH * rough * 0.6 * detail(x / 25, z / 25);
    for (const f of features) h += featureHeight(f, x, z);
    if (edge) {
      // Round, wobbly falloff down to the horizon ground, so no square edge shows.
      const d = Math.hypot(x - cx, z - cz) / half + 0.06 * ground(x / 300 + 40, z / 300 - 40);
      const k = smooth(0.7, 0.93, d);
      if (k > 0) h = h * (1 - k) + horizonHeight(def) * k;
    }
    // Cities: flat ground under the footprint, blending back to the land over a margin.
    for (const zn of zones()) {
      const dx = Math.max(Math.abs(x - zn.cx) - zn.hw, 0), dz = Math.max(Math.abs(z - zn.cz) - zn.hd, 0);
      const d = Math.hypot(dx, dz);
      if (d < zn.margin) {
        const w = 1 - smooth(0, zn.margin, d);
        h = h * (1 - w) + (base - 0.3) * w;
      }
    }
    return h;
  }

  const contains = (x, z) => Math.abs(x - cx) <= half && Math.abs(z - cz) <= half;
  return { heightAt, contains, def, zones };
}
