// Far land beyond the terrain's edge (realistic look, terrain.js): a ring of rolling hills and, farther
// out, layered mountain ranges, from just past the edge to ~16 km. The ranges rise where the land has
// its own mountains (they seem to go on), stay low elsewhere, and leave the horizon open where a sea
// reaches past the edge. The distance haze (realism.js fog) fades each layer more than the one before.
// No colliders: nobody walks there.

import * as THREE from 'three';
import { makeNoise2D, ridged, fbm } from './noise.js';
import { smooth, horizonHeight } from './terrain-field.js';

const SEGS = 640; // around
const RINGS = 56; // outward
const OUTER = 16000; // m from the land's center

/**
 * The backdrop of a terrain: { mesh, refresh(shores) } (shores: [{ rect: [minX, minZ, maxX, maxZ] }]),
 * or null for land without an edge falloff (it has no horizon ring to stand on).
 */
export function buildBackdrop(def, info) {
  if (!(def.edge_falloff ?? true) || def.size < 800) return null;
  const [cx, cz] = def.center ?? [0, 0];
  const half = def.size / 2;
  const seed = def.seed ?? 1;
  const nA = makeNoise2D(seed + 401), nR = makeNoise2D(seed + 409), nW = makeNoise2D(seed + 419), nH = makeNoise2D(seed + 421);
  const y0 = horizonHeight(def) - 0.3;
  // The land's own mountains: which way they are, and how high.
  const peaks = (def.features ?? []).filter((f) => (f.type === 'mountain' || f.type === 'range') && f.height > 0).map((f) => {
    const [x, z] = f.to ? [(f.at[0] + f.to[0]) / 2, (f.at[1] + f.to[1]) / 2] : f.at;
    return { a: Math.atan2(z - cz, x - cx), h: f.height, d: Math.hypot(x - cx, z - cz) };
  });
  const tallest = Math.max(250, ...peaks.map((p) => p.h));
  const Hmax = Math.min(2200, tallest * 1.7 + 300);
  const geo = new THREE.BufferGeometry();
  const nv = (SEGS + 1) * (RINGS + 1);
  const pos = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  const radius = (j) => {
    const t = j / RINGS;
    return half * 0.99 + (OUTER - half) * t * t; // denser near the land
  };
  const idx = [];
  for (let j = 0; j < RINGS; j++) {
    for (let i = 0; i < SEGS; i++) {
      const a = j * (SEGS + 1) + i, b = a + SEGS + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  geo.setIndex(idx);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'far land';
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  mesh.raycast = () => {};
  mesh.userData.backdrop = true;

  const forest = new THREE.Color(0.03, 0.05, 0.025), meadow = new THREE.Color(0.09, 0.12, 0.05), rock = new THREE.Color(0.2, 0.17, 0.14), snow = new THREE.Color(0.85, 0.87, 0.9);
  const c = new THREE.Color();

  function refresh(shores = []) {
    // Open sea: the share of each direction, just past the edge, that lies on water.
    const sea = new Float32Array(SEGS + 1);
    for (let i = 0; i <= SEGS; i++) {
      const th = (i / SEGS) * Math.PI * 2;
      let wet = 0, n = 0;
      for (let r = half * 1.05; r < half * 3.2; r += half * 0.25, n++) {
        const x = cx + Math.cos(th) * r, z = cz + Math.sin(th) * r;
        if (shores.some(({ rect: q }) => x > q[0] && x < q[2] && z > q[1] && z < q[3])) wet++;
      }
      sea[i] = wet / n;
    }
    // Smoothed around, so a coast turns to open sea over ~20 degrees.
    const seaS = new Float32Array(SEGS + 1);
    const k = Math.round(SEGS / 36);
    for (let i = 0; i <= SEGS; i++) {
      let acc = 0;
      for (let d = -k; d <= k; d++) acc += sea[(i + d + SEGS) % SEGS];
      seaS[i] = acc / (2 * k + 1);
    }
    for (let j = 0; j <= RINGS; j++) {
      const r = radius(j);
      const out = (r - half) / (OUTER - half); // 0 at the edge, 1 at the far rim
      for (let i = 0; i <= SEGS; i++) {
        const th = (i / SEGS) * Math.PI * 2;
        const x = cx + Math.cos(th) * r, z = cz + Math.sin(th) * r;
        // How mountainous this direction is: some ranges everywhere, high behind the land's mountains.
        let env = 0.32 + 0.3 * nA(Math.cos(th) * 1.7 + 3, Math.sin(th) * 1.7 - 1);
        for (const p of peaks) {
          let da = Math.abs(th - p.a) % (Math.PI * 2);
          if (da > Math.PI) da = Math.PI * 2 - da;
          env += 0.75 * Math.exp(-((da / 0.6) ** 2)) * Math.min(1.3, p.h / 500);
        }
        env = Math.min(1.2, env) * (1 - smooth(0.25, 0.75, seaS[i]));
        // Rolling hills just past the edge, ranges behind them, the far rim sinking out of sight.
        const wx = x + 900 * nW(x / 3000, z / 3000), wz = z + 900 * nW(x / 3000 + 7, z / 3000 - 3);
        const hills = 90 * (0.5 + 0.5 * fbm(nH, x / 900, z / 900, 4)) * smooth(0, 0.04, out);
        const rng = ridged(nR, wx / 2600, wz / 2600, 4);
        const ranges = Hmax * Math.pow(Math.max(0, rng - 0.22) / 0.78, 1.35) * smooth(0.03, 0.22, out) * (0.55 + 0.45 * smooth(0.1, 0.5, out));
        const fall = 1 - smooth(0.82, 1, out);
        const h = ((hills * (0.4 + 0.6 * env) + ranges * env) * fall) - 4; // flat parts stay under the horizon ground
        const o = (j * (SEGS + 1) + i) * 3;
        pos[o] = x;
        pos[o + 1] = y0 + h;
        pos[o + 2] = z;
        // Colors: forests low down, meadows and rock higher up, snow on the high tops.
        const rel = h / Hmax;
        c.copy(forest).lerp(meadow, smooth(0.15, 0.35, rel) * 0.6).lerp(rock, smooth(0.3, 0.55, rel)).lerp(snow, smooth(0.55, 0.7, rel + 0.08 * nH(x / 400, z / 400)));
        col[o] = c.r;
        col[o + 1] = c.g;
        col[o + 2] = c.b;
      }
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
    geo.computeVertexNormals();
    // Steep faces are rock (normals now known).
    const nrm = geo.attributes.normal;
    for (let v = 0; v < nv; v++) {
      const steep = smooth(0.82, 0.65, nrm.getY(v));
      if (steep <= 0) continue;
      col[v * 3] += (rock.r - col[v * 3]) * steep;
      col[v * 3 + 1] += (rock.g - col[v * 3 + 1]) * steep;
      col[v * 3 + 2] += (rock.b - col[v * 3 + 2]) * steep;
    }
    geo.computeBoundingSphere();
  }
  return { mesh, refresh }; // terrain.js calls refresh with the shores at once
}
