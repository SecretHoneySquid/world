// Heightfield terrain: a pure function of the entity definition, so every
// client computes the same land, and objects can be placed on it.

import * as THREE from 'three';
import { makeNoise2D, fbm } from './noise.js';
import { makeHeightField, horizonHeight, smooth, meshResolution } from './terrain-field.js';
import { landMap, landTexture, layerArray, layerSet, growthOf, landNodes, landGLSL, watchShores, SAND_RELIEF } from './terrain-look.js';
import { buildTrees } from './terrain-trees.js';
import { buildBackdrop } from './terrain-backdrop.js';
import { GPU } from './gpu.js';
import { wet } from './realism.js';

export { makeHeightField, horizonHeight };
import { loadTexture } from './assets.js';

// Node materials and TSL, loaded only when the page renders with WebGPURenderer
// (the classic WebGLRenderer path never downloads them).
const [WEBGPU, TSL] = GPU.on ? await Promise.all([import('three/webgpu'), import('three/tsl')]) : [];

// How the ground takes wet weather (realism.js): darker, but no puddles and no glossy film of water
// (grass and meadows do not hold one; with it, wet land around a city read as a lake from the air).
const WET = { puddles: false, walls: 0.6, film: false };

// Photo textures for the realistic look: [Poly Haven id, tile size in meters].
const REAL_SETS = {
  grass: { ground: ['aerial_grass_rock', 15], rock: ['aerial_rocks_02', 50], snow: ['snow_field_aerial', 80] },
  desert: { ground: ['aerial_sand', 15], rock: ['aerial_rocks_04', 80], snow: ['snow_field_aerial', 80] },
  snow: { ground: ['snow_field_aerial', 80], rock: ['aerial_rocks_02', 50], snow: ['snow_field_aerial', 80] },
  volcanic: { ground: ['aerial_ground_rock', 20], rock: ['aerial_rocks_01', 80], snow: ['snow_field_aerial', 80] },
};
const SET_FOR_PALETTE = { alpine: 'grass', grassland: 'grass', tropical: 'grass', autumn: 'grass', alien: 'grass', desert: 'desert', snow: 'snow', volcanic: 'volcanic' };
const realSet = (def) => REAL_SETS[SET_FOR_PALETTE[def.palette] ?? 'grass'];
const phDiffuse = ([id]) => loadTexture(`/assets/ph/tex/${id}/diff.jpg`, true);
const phNormal = ([id]) => loadTexture(`/assets/ph/tex/${id}/nor_gl.jpg`, false);

// The aerial grass photo is mostly olive moss (hue ~50-60deg), which reads yellow-grey from the air.
// For the green palettes (all that use it but autumn) its vegetation is turned toward a fresh
// meadow green (~85deg), keeping every pixel's brightness; bare soil and stones (less saturated,
// more orange) keep their color. Done once per photo on the CPU (a 1K photo takes ~0.15 s), so
// the terrain and the horizon ring share the same texture on both renderers.
const meadowCache = new Map();
const sstep = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
function meadowTexture(src) {
  const img = src?.image;
  const w = img?.naturalWidth || img?.width, h0 = img?.naturalHeight || img?.height;
  if (!w || !h0 || typeof document === 'undefined') return src;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h0;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = data.data;
  // sRGB <-> linear lookup tables (12-bit on the continuous side).
  const N = 4095;
  const toLin = new Float32Array(N + 1).map((_, i) => ((i /= N) <= 0.04045 ? i / 12.92 : ((i + 0.055) / 1.055) ** 2.4));
  const toSrgb = new Uint8ClampedArray(N + 1).map((_, i) => 255 * ((i /= N) <= 0.0031308 ? i * 12.92 : 1.055 * i ** (1 / 2.4) - 0.055));
  const lin = (v) => toLin[Math.round(v * N)];
  const enc = (v) => toSrgb[Math.min(N, Math.round(v * N))];
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
    const mx = Math.max(r, g, b), c = mx - Math.min(r, g, b);
    if (c < 1e-4) continue;
    let h = mx === r ? 60 * (((g - b) / c) % 6) : mx === g ? 60 * ((b - r) / c + 2) : 60 * ((r - g) / c + 4);
    if (h < 0) h += 360;
    const s = c / mx;
    // How much of a plant this pixel is: olive to yellow-green hues, fairly saturated.
    const k = sstep(28, 52, h) * sstep(0.2, 0.5, s) * (1 - sstep(80, 110, h));
    if (k <= 0) continue;
    // New hue (in 60deg sectors, 0.5..2.3 here) and a slightly calmer saturation, same brightness (HSV).
    const h2 = (h + 32 * k) / 60, s2 = Math.min(1, s * (1 - 0.12 * k));
    const cc = mx * s2, x = cc * (1 - Math.abs((h2 % 2) - 1)) + mx - cc, top = mx, low = mx - cc;
    const lr = lin(h2 < 1 ? top : h2 < 2 ? x : low), lg = lin(h2 < 1 ? x : top), lb = lin(h2 < 2 ? low : x);
    // Then back to the pixel's own luminance.
    const L1 = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    const f = L1 > 1e-6 ? (0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)) / L1 : 1;
    px[i] = enc(lr * f);
    px[i + 1] = enc(lg * f);
    px[i + 2] = enc(lb * f);
  }
  ctx.putImageData(data, 0, 0);
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = src.wrapS;
  t.wrapT = src.wrapT;
  t.colorSpace = src.colorSpace;
  t.anisotropy = src.anisotropy;
  return t;
}
/** The ground photo for a terrain: the meadow-green version for the green palettes. */
function groundDiffuse(def) {
  const set = realSet(def);
  const p = phDiffuse(set.ground);
  if (set !== REAL_SETS.grass || def.palette === 'autumn') return p;
  const id = set.ground[0];
  if (!meadowCache.has(id)) meadowCache.set(id, p.then((t) => (t ? meadowTexture(t) : t)));
  return meadowCache.get(id);
}

/** For the horizon ring: the realistic ground texture and its tile size. */
export async function realisticGround(def) {
  const set = realSet(def);
  return { texture: await groundDiffuse(def), tile: set.ground[1] };
}

const PALETTES = {
  alpine:    { low: '#5b8c3a', mid: '#3f6e2c', high: '#6b6255', rock: '#7a7268', snow: '#f4f6fa', bed: '#a59c7a', snowAt: 0.62 },
  grassland: { low: '#7fb24a', mid: '#5f9a3a', high: '#8a9a5b', rock: '#8b8272', snow: '#eef2f5', bed: '#b6a77a', snowAt: 0.95 },
  desert:    { low: '#e3c07f', mid: '#d9a35f', high: '#b9733f', rock: '#a0583a', snow: null,      bed: '#c9a46a', snowAt: 2 },
  volcanic:  { low: '#3b3633', mid: '#2a2624', high: '#1d1a19', rock: '#4a3f3a', snow: '#8a8580', bed: '#2b2b2b', snowAt: 0.9 },
  snow:      { low: '#e8eef5', mid: '#dfe7f0', high: '#cfd8e3', rock: '#8d96a3', snow: '#ffffff', bed: '#b8c6d6', snowAt: 0.3 },
  tropical:  { low: '#3fa34d', mid: '#2f8a3e', high: '#4e7d3a', rock: '#6f6a5c', snow: null,      bed: '#e8d9a8', snowAt: 2 },
  alien:     { low: '#6a3fa0', mid: '#3f8fa0', high: '#a03f8f', rock: '#2b2350', snow: '#7fffd4', bed: '#1e1440', snowAt: 0.75 },
  autumn:    { low: '#c98b2b', mid: '#b5562b', high: '#7d4a2b', rock: '#6e655c', snow: '#f2f2f2', bed: '#9c8a6a', snowAt: 0.85 },
};

/** Base color of a terrain's palette (used for the horizon ground). */
export const paletteLowColor = (def) => (PALETTES[def.palette] ?? PALETTES.alpine).low;

// ---- realistic look: photo layers, the land map, forests (terrain-look.js, terrain-trees.js) ----------
// Positions and normals are the mesh's own (object space == world space for terrain), so the textures
// stay glued to the land while it rises in, and cliffs get an unstretched side projection.
// splat: x = rock bias (shifts the slope threshold), y = snow by altitude,
//        z = macro brightness, w = macro dryness (both roughly -1..1).

// A flat normal map, for a photo that failed to load.

let flatNormal = null;
function flatNormalTexture() {
  if (!flatNormal) {
    flatNormal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    flatNormal.wrapS = flatNormal.wrapT = THREE.RepeatWrapping;
    // Linear, like the photos: a nearest-filtered placeholder would compile to unfiltered
    // texel loads (textureLoad), which the real normal maps would then inherit.
    flatNormal.magFilter = flatNormal.minFilter = THREE.LinearFilter;
    flatNormal.needsUpdate = true;
  }
  return flatNormal;
}

/** Builds the terrain mesh (vertex-colored, low-poly). */
export function buildTerrainMesh(def, field) {
  // Mountains in the realistic look are drawn finer than the resolution asked for (terrain-field.js);
  // the collider (physics.js) and crater patches (destruct-terrain.js) follow the mesh's own grid.
  const res = meshResolution(def);
  const geo = new THREE.PlaneGeometry(def.size, def.size, res, res);
  geo.rotateX(-Math.PI / 2);
  const [cx, cz] = def.center ?? [0, 0];
  const pos = geo.attributes.position;
  const base = def.base_height ?? 0;
  let maxH = base + 1;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + cx, z = pos.getZ(i) + cz;
    const h = field.heightAt(x, z);
    pos.setXYZ(i, x, h, z);
    if (h > maxH) maxH = h;
  }

  const pal = PALETTES[def.palette] ?? PALETTES.alpine;
  const C = Object.fromEntries(Object.entries(pal).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, new THREE.Color(v)]));
  const snowLine = def.snow_line ?? base + (maxH - base) * pal.snowAt;
  const jitter = makeNoise2D((def.seed ?? 1) + 7);
  const colors = new Float32Array(pos.count * 3);
  const realistic = def.look === 'realistic';
  const splat = realistic ? new Float32Array(pos.count * 4) : null;
  const macroB = makeNoise2D((def.seed ?? 1) + 19), macroH = makeNoise2D((def.seed ?? 1) + 23);
  const white = new THREE.Color(1, 1, 1);
  const bedTint = new THREE.Color(0.72, 0.66, 0.56);
  const c = new THREE.Color();
  const step = def.size / res;
  const row = res + 1;
  const hAt = (ix, iy) => pos.getY(Math.min(res, Math.max(0, iy)) * row + Math.min(res, Math.max(0, ix)));
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), h = pos.getY(i), z = pos.getZ(i);
    const ix = i % row, iy = Math.floor(i / row);
    const slope = Math.hypot(hAt(ix + 1, iy) - hAt(ix - 1, iy), hAt(ix, iy + 1) - hAt(ix, iy - 1)) / (2 * step);
    const a = (h - base) / (maxH - base || 1);
    const j = jitter(x / 40, z / 40) * 0.08;
    if (a < 0.35) c.copy(C.low).lerp(C.mid, smooth(0, 0.35, a + j));
    else c.copy(C.mid).lerp(C.high, smooth(0.35, 0.75, a + j));
    c.lerp(C.rock, smooth(0.55, 1.1, slope + j));
    if (h < base - 2) c.lerp(C.bed, smooth(base - 2, base - 6, h));
    if (C.snow && h > snowLine + j * 60 && slope < 1.3) c.lerp(C.snow, smooth(snowLine, snowLine + 25, h + j * 60));
    if (realistic) {
      // Photo textures carry the detail; the shader picks layers by the surface normal
      // (slope) and these per-vertex hints. Macro variation fades out toward the edge,
      // where the plain horizon ground takes over.
      const fade = 1 - smooth(0.72, 0.92, Math.hypot(x - cx, z - cz) / (def.size / 2));
      // Curvature (> 0 in gullies and hollows, < 0 on ridges and spurs), over two cell widths.
      const lap1 = hAt(ix + 1, iy) + hAt(ix - 1, iy) + hAt(ix, iy + 1) + hAt(ix, iy - 1) - 4 * h;
      const lap2 = hAt(ix + 2, iy) + hAt(ix - 2, iy) + hAt(ix, iy + 2) + hAt(ix, iy - 2) - 4 * h;
      const cav = Math.max(-1, Math.min(1, ((lap1 + lap2 / 4) / (2 * step * step)) * 5));
      // Ridges are bare rock and stay free of snow; gullies hold soil, grass and snow.
      splat[i * 4] = j + 0.06 * smooth(0.45, 0.9, a) - 0.05 * cav;
      splat[i * 4 + 1] = C.snow ? smooth(snowLine, snowLine + 25, h + j * 60 + 35 * cav) : 0;
      splat[i * 4 + 2] = fade * 1.5 * fbm(macroB, x / 650, z / 650, 3);
      splat[i * 4 + 3] = fade * 1.6 * fbm(macroH, x / 380 + 17, z / 380 - 5, 3);
      // Cavity shading (gullies darker, crests a touch brighter) and mid-scale patchiness.
      const patch = 0.12 * fade * macroB(x / 110 + 31, z / 110 - 7);
      c.copy(white).multiplyScalar((1 - 0.35 * Math.max(0, cav) + 0.12 * Math.max(0, -cav)) * (1 + patch));
      if (h < base - 2) c.lerp(bedTint, smooth(base - 2, base - 6, h));
      if (def.palette === 'autumn') c.multiply(new THREE.Color(1.15, 0.9, 0.65));
    }
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  // What lies where (forest, scree, bare soil, farmland): terrain-look.js.
  let land = null;
  if (realistic) {
    const H = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) H[i] = pos.getY(i);
    const x0 = cx - def.size / 2, z0 = cz - def.size / 2;
    land = { ...landMap(def, H, row, step, x0, z0, field.zones?.() ?? [], { base, maxH, snowLine }), row, step, x0, z0, H };
  }
  if (def.edge_falloff ?? true) {
    // Drop the square's corners; the horizon ground ring takes over from there.
    const limit = (def.size / 2) * 0.985;
    const idx = geo.index.array;
    const keep = [];
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i], b = idx[i + 1], c2 = idx[i + 2];
      const mx = (pos.getX(a) + pos.getX(b) + pos.getX(c2)) / 3 - cx;
      const mz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c2)) / 3 - cz;
      if (Math.hypot(mx, mz) <= limit) keep.push(a, b, c2);
    }
    geo.setIndex(keep);
  }
  geo.computeVertexNormals();
  geo.computeBoundingSphere();

  const Material = GPU.on ? WEBGPU.MeshStandardNodeMaterial : THREE.MeshStandardMaterial;
  const mat = new Material({ vertexColors: true, roughness: 0.95, metalness: 0 });
  if (realistic && GPU.on) {
    const set = realSet(def);
    geo.setAttribute('splat', new THREE.BufferAttribute(splat, 4));
    mat.color.set(pal.low); // until the photos arrive
    const layers = layerSet(def), grow = growthOf(def);
    const landTex = landTexture(land.data, row);
    mat.addEventListener('dispose', () => landTex.dispose());
    const u = {
      tScale: TSL.uniform(new THREE.Vector3(1 / set.ground[1], 1 / set.rock[1], 1 / set.snow[1])),
      norStrength: TSL.uniform(new THREE.Vector2(0, 0)), // rock, ground (0 until the normal maps arrive)
      landRect: TSL.uniform(new THREE.Vector4(land.x0, land.z0, 1 / row, step)),
      heights: TSL.uniform(new THREE.Vector4(base, 1 / Math.max(1, maxH - base), land.treeline, snowLine)),
      layerScale0: TSL.uniform(new THREE.Vector4(...layers.slice(0, 4).map((l) => 1 / l[1]))),
      layerScale1: TSL.uniform(new THREE.Vector2(1 / layers[4][1], 1 / layers[5][1])),
      canopyA: TSL.uniform(new THREE.Vector3(...grow.conifer)),
      canopyB: TSL.uniform(new THREE.Vector3(...grow.broad)),
      sandRelief: TSL.uniform(def.palette === 'desert' ? 1 : SAND_RELIEF), // beach ripples: the desert's only
    };
    const green = set === REAL_SETS.grass;
    Promise.all([layerArray(def, 'color', green ? groundDiffuse(def) : null), layerArray(def, 'normal'), phDiffuse(set.rock), phDiffuse(set.snow), phNormal(set.rock)]).then(([ground, groundNor, rock, snow, rockNor]) => {
      if (!ground) return;
      const { colorNode, normalNode } = landNodes({ ground, groundNor, rock: rock ?? flatNormalTexture(), rockNor: rockNor ?? flatNormalTexture(), snow: snow ?? rock ?? flatNormalTexture(), land: landTex, u });
      u.norStrength.value.set(rockNor ? 1 : 0, groundNor ? 0.6 : 0);
      mat.color.set('#ffffff');
      mat.roughness = 1;
      mat.colorNode = colorNode;
      mat.normalNode = normalNode;
      mat.needsUpdate = true;
    });
  } else if (realistic) {
    const set = realSet(def);
    geo.setAttribute('splat', new THREE.BufferAttribute(splat, 4));
    mat.color.set(pal.low); // until the photos arrive
    const layers = layerSet(def), grow = growthOf(def);
    const landTex = landTexture(land.data, row);
    mat.addEventListener('dispose', () => landTex.dispose());
    const u = {
      tScale: { value: new THREE.Vector3(1 / set.ground[1], 1 / set.rock[1], 1 / set.snow[1]) },
      norStrength: { value: new THREE.Vector2(0, 0) },
      landRect: { value: new THREE.Vector4(land.x0, land.z0, 1 / row, step) },
      heights: { value: new THREE.Vector4(base, 1 / Math.max(1, maxH - base), land.treeline, snowLine) },
      layerScale0: { value: new THREE.Vector4(...layers.slice(0, 4).map((l) => 1 / l[1])) },
      layerScale1: { value: new THREE.Vector2(1 / layers[4][1], 1 / layers[5][1]) },
      canopyA: { value: new THREE.Vector3(...grow.conifer) },
      canopyB: { value: new THREE.Vector3(...grow.broad) },
      sandRelief: { value: def.palette === 'desert' ? 1 : SAND_RELIEF },
    };
    const green = set === REAL_SETS.grass;
    Promise.all([layerArray(def, 'color', green ? groundDiffuse(def) : null), layerArray(def, 'normal'), phDiffuse(set.rock), phDiffuse(set.snow), phNormal(set.rock)]).then(([ground, groundNor, rock, snow, rockNor]) => {
      if (!ground) return;
      landGLSL(mat, { ground, groundNor, rock: rock ?? flatNormalTexture(), rockNor: rockNor ?? flatNormalTexture(), snow: snow ?? rock ?? flatNormalTexture(), land: landTex }, u);
      u.norStrength.value.set(rockNor ? 1 : 0, groundNor ? 0.6 : 0);
      mat.color.set('#ffffff');
      mat.roughness = 1;
      delete mat.userData.wet;
      wet(mat, WET);
      mat.needsUpdate = true;
    });
  }
  // Wet weather (realism.js: env.wetness) darkens the ground (WET: no puddles, no glossy film on
  // grass and rock). The classic renderer's photo shader replaces onBeforeCompile when its maps arrive
  // and wets it again then.
  const mesh = new THREE.Mesh(geo, wet(mat, WET));
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  mesh.userData.terrainRes = res;
  if (land) {
    mesh.userData.land = land;
    // Forests and lone trees (terrain-trees.js), near or far versions by the camera (entities.js calls
    // update); planted again when a water surface above the land's base comes or goes (none under it).
    let trees = null, wetKey = null;
    const plant = (shores) => {
      const key = shores.filter((w) => w.level > base - 1).map((w) => `${w.rect}|${w.level}`).sort().join(';');
      if (key === wetKey) return;
      wetKey = key;
      trees?.dispose();
      trees = buildTrees(def, land, { base, maxH, shores });
      if (trees) mesh.add(trees.group);
    };
    mesh.userData.update = (camera) => trees?.update(camera);
    // The far land beyond the edge (terrain-backdrop.js), open where a sea reaches past it.
    const far = buildBackdrop(def, { base, maxH });
    if (far) mesh.add(far.mesh);
    const off = watchShores((shores) => {
      plant(shores);
      far?.refresh(shores);
    });
    mat.addEventListener('dispose', () => {
      off();
      trees?.dispose();
      if (far) {
        far.mesh.geometry.dispose();
        far.mesh.material.dispose();
      }
    });
  }
  return mesh;
}
