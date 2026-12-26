// The realistic look of the land (terrain.js, look "realistic"): ground layers, the land map, shores.
//
//   Ground layers  Six aerial photos in one array texture (one binding, any layer picked per pixel):
//                  short grass and moss, pasture with stones, bare soil and tracks, beach sand, stony
//                  dry ground (scree), ploughed soil. Each pixel blends the two that weigh most, along
//                  the photos' own light and dark shapes. Rock cliffs (triplanar) and snow on top.
//   Land map       One texel per mesh vertex, worked out from the heights when the mesh is built:
//                  R forest, G scree and gravel, B bare soil (lots by a city, eroded patches),
//                  A farmland. Forest is drawn as a canopy of tree crowns (procedural), farmland and
//                  lots as parcels (ploughed, green and golden crops, fallow, dirt yards) with hedges.
//   Shores         Water bodies (water.js) tell the land where their surface is: sand and a wet band
//                  along the waterline, and the lake bed under it.
//   Cost          The detail is paid for only where it shows: hex tiling, tree crowns and ground relief
//                 within ~400 m (one plain tap per layer beyond, what the detail averages to there), rock
//                 only on slopes that can carry it, snow only where it may lie (real branches; textures
//                 sampled with explicit gradients taken outside them, as WGSL requires).
// Two implementations of the shading with the same look: TSL nodes (WebGPURenderer, GPU.on) and GLSL
// patched in with onBeforeCompile (WebGLRenderer). Keep them in step.

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { loadTexture } from './assets.js';
import { makeNoise2D, fbm } from './noise.js';
import { smooth } from './terrain-field.js';

const TSL = GPU.on ? await import('three/tsl') : null;

// ---- ground layers ---------------------------------------------------------------------------------

// [Poly Haven id, tile size in meters], in layer order:
// 0 short grass / moss, 1 pasture with stones, 2 bare soil, 3 beach sand, 4 stony ground (scree), 5 ploughed soil.
const LAYER_SETS = {
  grass: [['aerial_grass_rock', 15], ['rocky_terrain_02', 90], ['dirt_aerial_02', 20], ['aerial_beach_01', 30], ['aerial_ground_rock', 20], ['dirt_aerial_03', 25]],
  desert: [['aerial_sand', 15], ['aerial_ground_rock', 20], ['dirt_aerial_03', 25], ['aerial_beach_01', 30], ['aerial_ground_rock', 20], ['dirt_aerial_02', 20]],
  snow: [['snow_field_aerial', 80], ['snow_field_aerial', 80], ['dirt_aerial_02', 20], ['aerial_beach_02', 20], ['aerial_ground_rock', 20], ['dirt_aerial_03', 25]],
  volcanic: [['aerial_ground_rock', 20], ['aerial_ground_rock', 20], ['dirt_aerial_02', 20], ['aerial_beach_02', 20], ['aerial_ground_rock', 20], ['dirt_aerial_03', 25]],
};
const SET_FOR_PALETTE = { alpine: 'grass', grassland: 'grass', tropical: 'grass', autumn: 'grass', alien: 'grass', desert: 'desert', snow: 'snow', volcanic: 'volcanic' };
export const layerSet = (def) => LAYER_SETS[SET_FOR_PALETTE[def.palette] ?? 'grass'];

// What grows where, by palette: forest amount (bias), canopy colors (linear: conifer, broadleaf), farmland.
const GROWTH = {
  alpine: { forest: 0.1, conifer: [0.016, 0.03, 0.016], broad: [0.032, 0.056, 0.02], farm: 0.7 },
  grassland: { forest: -0.08, conifer: [0.018, 0.032, 0.016], broad: [0.036, 0.06, 0.022], farm: 1 },
  tropical: { forest: 0.3, conifer: [0.018, 0.05, 0.016], broad: [0.03, 0.08, 0.02], farm: 0.5 },
  autumn: { forest: 0.12, conifer: [0.02, 0.032, 0.014], broad: [0.16, 0.06, 0.012], farm: 0.8 },
  alien: { forest: 0.1, conifer: [0.06, 0.02, 0.09], broad: [0.02, 0.07, 0.09], farm: 0 },
  desert: { forest: -1, conifer: [0.03, 0.04, 0.02], broad: [0.05, 0.06, 0.03], farm: 0.25 },
  snow: { forest: -0.15, conifer: [0.016, 0.026, 0.018], broad: [0.03, 0.04, 0.03], farm: 0 },
  volcanic: { forest: -1, conifer: [0.02, 0.03, 0.02], broad: [0.03, 0.04, 0.02], farm: 0 },
};
export const growthOf = (def) => GROWTH[def.palette] ?? GROWTH.alpine;

const arrays = new Map(); // key -> Promise<DataArrayTexture | null>
const COLOR_SIZE = 1024, NORMAL_SIZE = 512;

/**
 * The layers of a set as one array texture: color (sRGB) or normal maps. ground0 replaces layer 0's
 * photo (the meadow-green grass of terrain.js). Missing photos become a flat grey / flat normal layer.
 */
export function layerArray(def, kind, ground0 = null) {
  const set = layerSet(def);
  const key = `${kind}|${set.map((l) => l[0]).join(',')}|${ground0 ? 'g' : ''}`;
  if (!arrays.has(key)) {
    const color = kind === 'color';
    const size = color ? COLOR_SIZE : NORMAL_SIZE;
    const loads = set.map(([id], i) => (i === 0 && ground0 ? ground0 : loadTexture(`/assets/ph/tex/${id}/${color ? 'diff' : 'nor_gl'}.jpg`, color)));
    arrays.set(key, Promise.all(loads).then((texs) => {
      if (typeof document === 'undefined') return null;
      const n = texs.length, data = new Uint8Array(size * size * 4 * n);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      let any = false;
      texs.forEach((t, i) => {
        const img = t?.image;
        if (img && (img.width || img.naturalWidth)) {
          // Drawn upside down: the layers then lie the way the photos do as ordinary (flipY) textures,
          // so the normal maps' green channel keeps its direction.
          ctx.setTransform(1, 0, 0, -1, 0, size);
          ctx.drawImage(img, 0, 0, size, size);
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          data.set(ctx.getImageData(0, 0, size, size).data, i * size * size * 4);
          any = true;
        } else {
          const fill = color ? [110, 110, 100, 255] : [128, 128, 255, 255];
          for (let o = i * size * size * 4, e = o + size * size * 4; o < e; o += 4) data.set(fill, o);
        }
      });
      if (!any && color) return null;
      const tex = new THREE.DataArrayTexture(data, size, size, n);
      tex.format = THREE.RGBAFormat;
      tex.type = THREE.UnsignedByteType;
      tex.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      return tex;
    }));
  }
  return arrays.get(key);
}

// ---- the land map ----------------------------------------------------------------------------------

/**
 * Forest, scree, bare soil and farmland at every vertex of the terrain grid (row x row, row-major
 * from the north-west corner like the mesh), from its heights. H: heights (Float32Array), step: cell
 * size, x0/z0: the grid's corner, zones: the city rects ({ cx, cz, hw, hd }), info: { base, maxH, snowLine }.
 * Returns { data: Uint8Array RGBA, treeline }.
 */
export function landMap(def, H, row, step, x0, z0, zones, info) {
  const n = row * row, res = row - 1;
  const seed = def.seed ?? 1;
  const nF = makeNoise2D(seed + 211), nS = makeNoise2D(seed + 223), nD = makeNoise2D(seed + 227), nA = makeNoise2D(seed + 229);
  const g = growthOf(def);
  const { base, maxH, snowLine } = info;
  // Trees reach about three quarters of the way to the snow line (and never above ~1100 m over the base).
  const treeline = Math.min(base + 1100, base + (Math.min(snowLine, maxH + 200) - base) * 0.72);
  const h = (ix, iz) => H[Math.min(res, Math.max(0, iz)) * row + Math.min(res, Math.max(0, ix))];
  const slope = new Float32Array(n), cav = new Float32Array(n);
  for (let iz = 0; iz < row; iz++) {
    for (let ix = 0; ix < row; ix++) {
      const i = iz * row + ix, y = H[i];
      slope[i] = Math.hypot(h(ix + 1, iz) - h(ix - 1, iz), h(ix, iz + 1) - h(ix, iz - 1)) / (2 * step);
      const lap = h(ix + 2, iz) + h(ix - 2, iz) + h(ix, iz + 2) + h(ix, iz - 2) - 4 * y;
      cav[i] = Math.max(-1, Math.min(1, (lap / (4 * step * step)) * 6));
    }
  }
  // Slope around each point (~30 m box), for scree at the foot of cliffs.
  const rad = Math.max(1, Math.round(24 / step));
  const tmp = new Float32Array(n), around = new Float32Array(n);
  for (let iz = 0; iz < row; iz++) {
    let acc = 0;
    for (let k = -rad; k <= rad; k++) acc += slope[iz * row + Math.min(res, Math.max(0, k))];
    for (let ix = 0; ix < row; ix++) {
      tmp[iz * row + ix] = acc / (2 * rad + 1);
      acc += slope[iz * row + Math.min(res, ix + rad + 1)] - slope[iz * row + Math.max(0, ix - rad)];
    }
  }
  for (let ix = 0; ix < row; ix++) {
    let acc = 0;
    for (let k = -rad; k <= rad; k++) acc += tmp[Math.min(res, Math.max(0, k)) * row + ix];
    for (let iz = 0; iz < row; iz++) {
      around[iz * row + ix] = acc / (2 * rad + 1);
      acc += tmp[Math.min(res, iz + rad + 1) * row + ix] - tmp[Math.max(0, iz - rad) * row + ix];
    }
  }
  const cityDist = (x, z) => {
    let d = Infinity;
    for (const zn of zones) d = Math.min(d, Math.hypot(Math.max(Math.abs(x - zn.cx) - zn.hw, 0), Math.max(Math.abs(z - zn.cz) - zn.hd, 0)));
    return d;
  };
  const hasCity = zones.length > 0;
  const data = new Uint8Array(n * 4);
  const fade = (x, z) => 1 - smooth(0.8, 0.95, Math.hypot(x - (x0 + (res * step) / 2), z - (z0 + (res * step) / 2)) / ((res * step) / 2));
  for (let iz = 0; iz < row; iz++) {
    for (let ix = 0; ix < row; ix++) {
      const i = iz * row + ix, x = x0 + ix * step, z = z0 + iz * step, y = H[i], s = slope[i], c = cav[i];
      const above = y - base, dc = hasCity ? cityDist(x, z) : Infinity;
      const land = smooth(base - 1.2, base + 0.8, y); // not on lake beds and the sea floor
      const edge = fade(x, z);
      // Forest: woods on hills and mountain flanks up to the tree line, the odd wood on the plain,
      // none on cliffs; clustered by noise, thicker in gullies, thinner on ridges; clear of the city.
      const fN = fbm(nF, x / 520, z / 520, 4) + 0.45 * nF(x / 110 + 9, z / 110 - 3);
      const tl = treeline + 45 * nF(x / 260 - 4, z / 260 + 7);
      const pot = (1 - smooth(0.5, 0.95, s)) * (1 - smooth(tl - 50, tl + 15, y)) * (0.45 + 0.55 * smooth(2, 40, above));
      let forest = smooth(0, 0.2, pot * 1.15 - 0.62 + fN * 0.95 + 0.12 * c + g.forest);
      if (hasCity) forest *= smooth(180, 380, dc);
      forest *= land * edge;
      // Scree: at the foot of cliffs, on bare slopes above the trees, in high gullies.
      const talus = smooth(0.12, 0.4, around[i] - s) * smooth(0.35, 0.8, around[i]);
      const alp = smooth(tl - 20, tl + 60, y) * smooth(0.25, 0.65, s) * (0.6 + 0.4 * nS(x / 90, z / 90));
      const bed = smooth(0.25, 0.7, c) * smooth(0.15, 0.5, s) * smooth(base + 30, base + 120, y);
      let scree = Math.min(1, talus * 0.9 + alp * 0.8 + bed * 0.6) * land;
      scree *= 1 - forest * 0.7;
      // Bare soil: yards and lots out from the city, eroded patches on dry slopes. Not on the city's own
      // margin (its flattened ground, ~70 m): that stays lawn up to the streets.
      let dirt = 0;
      if (hasCity) dirt = smooth(300, 40, dc) * smooth(45, 95, dc) * smooth(0.12, 0.55, 0.5 + 0.6 * nD(x / 160, z / 160)) * (1 - smooth(0.12, 0.3, s));
      dirt = Math.max(dirt, smooth(0.3, 0.5, s) * smooth(0.25, 0.55, nD(x / 70 + 5, z / 70)) * 0.6 * (1 - forest));
      dirt *= land;
      // Farmland: flat low ground, around a city (beyond its yards) or across wide valley floors.
      const flat = 1 - smooth(0.04, 0.11, s);
      const zoneN = 0.55 + 0.7 * fbm(nA, x / 700, z / 700, 3);
      let farm = flat * smooth(0, 1, zoneN) * (1 - smooth(25, 60, above)) * g.farm;
      farm *= hasCity ? smooth(50, 150, dc) * (1 - smooth(1100, 1700, dc)) : 0.7;
      farm *= land * edge * (1 - forest);
      data[i * 4] = Math.round(255 * forest);
      data[i * 4 + 1] = Math.round(255 * scree);
      data[i * 4 + 2] = Math.round(255 * dirt);
      data[i * 4 + 3] = Math.round(255 * Math.max(0, Math.min(1, farm)));
    }
  }
  return { data, treeline };
}

/** The land map as a texture (one texel per vertex, linear). */
export function landTexture(data, row) {
  const t = new THREE.DataTexture(data, row, row, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

// ---- shores ----------------------------------------------------------------------------------------

// A beach reaches at most about SHORE_BAND m from the waterline (less on steep ground: it ends ~2 m
// above the water). Beach sand's relief (wind ripples) outside the desert palette: SAND_RELIEF of it.
export const SHORE_BAND = 18;
export const SAND_RELIEF = 0.25;
// Up to two water bodies at a time (the two biggest): rect [minX, minZ, maxX, maxZ] and level.
const shoreList = new Map(); // id -> { rect, level }
const shoreU = GPU.on
  ? { a: TSL.uniform(new THREE.Vector4(0, 0, 0, 0)), b: TSL.uniform(new THREE.Vector4(0, 0, 0, 0)), levels: TSL.uniform(new THREE.Vector2(-1e4, -1e4)) }
  : { a: { value: new THREE.Vector4(0, 0, 0, 0) }, b: { value: new THREE.Vector4(0, 0, 0, 0) }, levels: { value: new THREE.Vector2(-1e4, -1e4) } };
function syncShores() {
  const list = [...shoreList.values()].sort((p, q) => (q.rect[2] - q.rect[0]) * (q.rect[3] - q.rect[1]) - (p.rect[2] - p.rect[0]) * (p.rect[3] - p.rect[1]));
  const [p, q] = list;
  shoreU.a.value.set(...(p?.rect ?? [0, 0, 0, 0]));
  shoreU.b.value.set(...(q?.rect ?? [0, 0, 0, 0]));
  shoreU.levels.value.set(p?.level ?? -1e4, q?.level ?? -1e4);
}
const shoreWatchers = new Set();
/** A water body's surface for the shores (water.js); null removes it. */
export function setShore(id, rect, level) {
  if (rect) shoreList.set(id, { rect, level });
  else shoreList.delete(id);
  syncShores();
  for (const fn of shoreWatchers) fn([...shoreList.values()]);
}
/** fn(shores) now and whenever the water changes (the far land opens to the sea); returns the unsubscribe. */
export function watchShores(fn) {
  shoreWatchers.add(fn);
  fn([...shoreList.values()]);
  return () => shoreWatchers.delete(fn);
}

// ---- WebGPU: the shading as TSL nodes --------------------------------------------------------------

/**
 * colorNode and normalNode of the realistic terrain. ground / groundNor: layer arrays; rock, rockNor,
 * snow: textures; land: the land map; u: uniforms { tScale (ground unused, rock, snow), norStrength
 * (rock, ground), landRect (x0, z0, 1 / row, step), heights (base, 1 / span, treeline, snowline),
 * layerScale0 (1 / tile of layers 0-3), layerScale1 (4-5), canopyA, canopyB (crown colors, linear) }.
 */
export function landNodes(maps) {
  const T = TSL;
  const ground = T.texture(maps.ground), groundNor = T.texture(maps.groundNor), rock = T.texture(maps.rock);
  const rockNor = T.texture(maps.rockNor), snow = T.texture(maps.snow), land = maps.land, u = maps.u;
  const { attribute, positionLocal, positionView, normalGeometry, texture, vec2, vec3, vec4, float, int, mix, smoothstep, clamp, dot, abs, select, normalize, cameraViewMatrix, normalView, max, min, sqrt, length, fract, floor, cos, sin, dFdx, dFdy, fwidth, Fn, If } = T;
  const LUM = vec3(0.2126, 0.7152, 0.0722);
  const vSplat = attribute('splat', 'vec4');
  const P = positionLocal; // object space == world space for terrain
  const tN = normalize(normalGeometry);
  const dist = positionView.length();

  // Sharp triplanar blend, so a face shows one clean projection instead of a ghosted mix.
  const a2 = abs(tN).mul(abs(tN));
  const w4 = a2.mul(a2);
  const tW = w4.div(w4.x.add(w4.y).add(w4.z));
  const at = (t, uv) => t.sample(uv).setUpdateMatrix(false);
  // Turns a uv ~37 deg (GLSL mat2(0.8, 0.6, -0.6, 0.8)): coarse copies whose repeats never line up.
  const rot = (v) => vec2(v.x.mul(0.8).sub(v.y.mul(0.6)), v.x.mul(0.6).add(v.y.mul(0.8)));

  // Hex tiling (Mikkelsen 2022) of a layer of an array texture, seen from above.
  const hexHash = (p) => {
    const q0 = fract(vec4(p.x, p.y, p.x, p.y).mul(vec4(0.1031, 0.103, 0.0973, 0.1099)));
    const q = q0.add(dot(q0, q0.wzxy.add(33.33)));
    return fract(q.xxyz.add(q.yzzw).mul(q.zywx));
  };
  const hexCell = (v) => {
    const h = hexHash(v);
    const a = h.x.mul(6.2831853);
    return vec4(cos(a), sin(a), h.z, h.w);
  };
  const hexRot = (cs, v) => vec2(cs.x.mul(v.x).sub(cs.y.mul(v.y)), cs.y.mul(v.x).add(cs.x.mul(v.y)));
  const hexUnrot = (cs, v) => vec2(cs.x.mul(v.x).add(cs.y.mul(v.y)), cs.x.mul(v.y).sub(cs.y.mul(v.x)));
  const hexGrid = (uv, dx, dy) => {
    const p = uv.mul(2);
    const s = vec2(p.x.sub(p.y.mul(0.57735027)), p.y.mul(1.15470054));
    const i = floor(s), f = fract(s);
    const z = f.x.add(f.y).oneMinus();
    const lower = z.greaterThan(0);
    const b = select(lower, vec3(z, f.y, f.x), vec3(z.mul(-1), f.y.oneMinus(), f.x.oneMinus()));
    const b2 = b.mul(b);
    return {
      uv, dx, dy, b6: b2.mul(b2).mul(b2),
      c: [hexCell(select(lower, i, i.add(1))), hexCell(i.add(select(lower, vec2(0, 1), vec2(1, 0)))), hexCell(i.add(select(lower, vec2(1, 0), vec2(0, 1))))],
    };
  };
  const hexTap = (t, g, c, layer) => at(t, hexRot(c.xy, g.uv).add(c.zw)).depth(layer).grad(hexRot(c.xy, g.dx), hexRot(c.xy, g.dy));
  const hexColor = (t, g, layer) => {
    const [s1, s2, s3] = g.c.map((c) => hexTap(t, g, c, layer).rgb);
    const w0 = g.b6.mul(vec3(dot(s1, LUM), dot(s2, LUM), dot(s3, LUM)).add(0.15));
    const w = w0.div(w0.x.add(w0.y).add(w0.z));
    return { color: s1.mul(w.x).add(s2.mul(w.y)).add(s3.mul(w.z)), w };
  };
  const hexNormal = (t, g, w, layer) => {
    const [n1, n2, n3] = g.c.map((c) => {
      const n = hexTap(t, g, c, layer).xyz.mul(2).sub(1);
      return vec3(hexUnrot(c.xy, n.xy), n.z);
    });
    return n1.mul(w.x).add(n2.mul(w.y)).add(n3.mul(w.z));
  };
  const hash21 = (p) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));

  // ---- what lies where --------------------------------------------------------------------------
  const L = texture(land, P.xz.sub(u.landRect.xy).div(u.landRect.w).add(0.5).mul(u.landRect.z)).setUpdateMatrix(false);
  const forestM = L.r, screeM = L.g, dirtM = L.b, farmM = L.a;
  const rel = clamp(P.y.sub(u.heights.x).mul(u.heights.y), 0, 1);
  const tSlope = tN.y.oneMinus().add(vSplat.x);
  const tMh = clamp(vSplat.w, -1, 1);

  // Shores: sand from a little under the water to ~2 m above it, a wet band at the line. Both only
  // near the waterline: the height above the water over the ground's slope is about how far it is
  // across to the water (SHORE_BAND). Flat ground just above the water is not a beach: a city's
  // waterfront is flattened to 0.3 m above the harbor, and the height alone had turned all of it,
  // up to the downtown road, into a beach.
  const tanS = sqrt(max(tN.y.mul(tN.y).oneMinus(), 0)).div(max(tN.y, 0.2));
  const acrossTo = (level) => max(P.y.sub(level), 0).div(max(tanS, 0.003));
  const inRect = (r) => smoothstep(-40, 0, min(min(P.x.sub(r.x), r.z.sub(P.x)), min(P.z.sub(r.y), r.w.sub(P.z))).add(40));
  const shoreN = hash21(floor(P.xz.div(9)));
  const shoreOf = (r, level) => {
    const dy = P.y.sub(level);
    return inRect(r).mul(smoothstep(-4, -1.5, dy)).mul(smoothstep(2.6, 1.2, dy.add(shoreN.mul(0.6)))).mul(smoothstep(SHORE_BAND, SHORE_BAND * 0.45, acrossTo(level).add(shoreN.mul(5))));
  };
  const sandW = max(shoreOf(shoreU.a, shoreU.levels.x), shoreOf(shoreU.b, shoreU.levels.y)).mul(smoothstep(0.35, 0.15, tSlope));
  const wetOf = (r, level) => inRect(r).mul(smoothstep(0.9, 0.1, abs(P.y.sub(level).sub(0.15)))).mul(smoothstep(SHORE_BAND * 0.5, SHORE_BAND * 0.15, acrossTo(level)));
  const wetBand = max(wetOf(shoreU.a, shoreU.levels.x), wetOf(shoreU.b, shoreU.levels.y));

  // Parcels of farmland and lots: blocks of ~480 m, each with its strips along x or along z; strips
  // 55 m deep and 110-320 m long, offset row by row.
  const blk = floor(P.xz.div(480));
  const alongX = hash21(blk.add(vec2(31.7, 4.2))).lessThan(0.5);
  const q = select(alongX, P.xz, P.zx);
  const rowI = floor(q.y.div(55));
  const rowH = hash21(vec2(rowI, blk.x.mul(7).add(blk.y)));
  const colW = mix(float(110), float(320), rowH);
  const colF = q.x.div(colW).add(rowH.mul(13.7));
  const cellId = vec2(floor(colF), rowI).add(blk.mul(101));
  const ph = hash21(cellId), ph2 = hash21(cellId.add(vec2(17.1, 3.9)));
  const edgeD = min(min(fract(colF), fract(colF).oneMinus()).mul(colW), min(fract(q.y.div(55)), fract(q.y.div(55)).oneMinus()).mul(55));
  const isLot = ph2.lessThan(dirtM.mul(1.05)).and(dirtM.greaterThan(0.12));
  const isField = ph2.lessThan(farmM.mul(1.35)).and(farmM.greaterThan(0.06)).and(isLot.not());
  const lotW = select(isLot, smoothstep(0.12, 0.35, dirtM), float(0));
  const fieldW = select(isField, smoothstep(0.06, 0.3, farmM), float(0));
  const ploughed = fieldW.mul(select(ph.lessThan(0.26), float(1), float(0)));
  // Furrows / crop rows along the strip, faded out where they get finer than a pixel.
  const rowPhase = q.y.div(2.4);
  const rowFade = smoothstep(0.6, 0.25, fwidth(rowPhase));
  const furrow = sin(rowPhase.mul(6.2831853)).mul(0.5).add(0.5).mul(rowFade);
  const hedge = smoothstep(2.6, 0.9, edgeD).mul(max(fieldW, lotW.mul(0.5))).mul(select(hash21(cellId.add(vec2(5.5, 1.1))).lessThan(0.55), float(1), float(0.35)));

  // ---- ground layer weights, the two biggest -----------------------------------------------------
  const pasture = clamp(float(0.45).sub(tMh.mul(0.7)).add(rel.mul(1.6)), 0, 1);
  const wts = [
    pasture.oneMinus().mul(0.9).add(0.05),
    pasture,
    max(lotW.mul(1.6), min(dirtM, float(0.4)).mul(select(isLot, float(0), float(0.8)))),
    sandW.mul(2),
    screeM.mul(1.4).add(smoothstep(0.6, 0.9, rel).mul(smoothstep(0.15, 0.3, tSlope)).mul(0.6)),
    ploughed.mul(2),
  ];
  let i1 = int(0), w1 = wts[0], i2 = int(1), w2 = float(0);
  for (let k = 1; k < wts.length; k++) {
    const wk = wts[k];
    const top = wk.greaterThan(w1), second = wk.greaterThan(w2);
    const ni2 = select(top, i1, select(second, int(k), i2));
    const nw2 = select(top, w1, select(second, wk, w2));
    i1 = select(top, int(k), i1);
    w1 = select(top, wk, w1);
    i2 = ni2;
    w2 = nw2;
  }
  const scaleOf = (i) => select(i.equal(0), u.layerScale0.x, select(i.equal(1), u.layerScale0.y, select(i.equal(2), u.layerScale0.z, select(i.equal(3), u.layerScale0.w, select(i.equal(4), u.layerScale1.x, u.layerScale1.y)))));
  const s1 = scaleOf(i1), s2 = scaleOf(i2);
  const k2 = w2.div(w1.add(w2).add(1e-4));
  // Screen derivatives of the ground plane, taken here in uniform control flow (WGSL wants that); the
  // detailed and the plain branches below sample with them (textureSampleGrad), scaled per layer.
  const dPx = dFdx(P.xz), dPy = dFdy(P.xz);
  // Near (< ~320 m): hex-tiled layers, tree crowns, ground relief. Far (> ~420 m): one plain tap per
  // layer and the canopy's average color, which is what the detail averages to there anyway.
  const nearK = smoothstep(420, 320, dist);
  // The forest's edge, broken up crown by crown near, smoothly far.
  const cg = P.xz.div(5.5);
  const crownFade = smoothstep(0.9, 0.35, fwidth(cg.x)); // crowns smaller than ~2 px: their average
  const crownsFar = smoothstep(90, 220, dist);
  // Conifers and broadleaves in stands (a smooth large-scale pattern), conifers higher up.
  const stands = sin(P.x.mul(0.0093).add(sin(P.z.mul(0.0121)).mul(1.9))).mul(sin(P.z.mul(0.0087).add(sin(P.x.mul(0.0143)).mul(1.7))));
  const kindBase = stands.mul(0.6).sub(rel.mul(1.4)).add(0.25);
  // Tree crowns ~6 m apart: [distance from the crown's middle (1 = edge), id, offset] (Voronoi).
  const crowns = () => {
    const ci = floor(cg), cf = fract(cg);
    let best = float(9), bestId = vec2(0), bestOff = vec2(0);
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const o = vec2(i, j);
        const id = ci.add(o);
        const h0 = hash21(id);
        const hp = fract(vec2(h0.mul(13.7), h0.mul(71.3)));
        const r = mix(0.55, 0.85, fract(h0.mul(37.1)));
        const off = o.add(hp.mul(0.8).add(0.1)).sub(cf);
        const d = length(off).div(r);
        const closer = d.lessThan(best);
        best = select(closer, d, best);
        bestId = select(closer, id, bestId);
        bestOff = select(closer, off.div(r), bestOff);
      }
    }
    return { best, bestId, bestOff };
  };
  const nearCrowns = nearK.greaterThan(0.001).and(forestM.greaterThan(0.05)).and(crownFade.greaterThan(0.01));

  // ---- ground color: [ground, forest weight, canopy color] -----------------------------------------
  const groundFn = Fn(() => {
    const I1 = i1.toVar(), I2 = i2.toVar(), S1 = s1.toVar(), S2 = s2.toVar(), K2 = k2.toVar(), W2 = w2.toVar(), NK = nearK.toVar();
    const DX = dPx.toVar(), DY = dPy.toVar(), D = dist.toVar();
    const g = vec3(0).toVar();
    If(NK.greaterThan(0.001), () => {
      const g1 = hexGrid(P.xz.mul(S1), DX.mul(S1), DY.mul(S1)), g2 = hexGrid(P.xz.mul(S2), DX.mul(S2), DY.mul(S2));
      const c1 = hexColor(ground, g1, I1).color, c2 = hexColor(ground, g2, I2).color;
      // The coarse copy of the first layer (mid-distance blotches; weighs more with distance): one
      // plain tap, turned ~37 deg so its repeats never line up with the fine cells.
      const c1c = at(ground, rot(P.xz.mul(S1).mul(0.21)).add(0.37)).depth(I1).grad(rot(DX.mul(S1).mul(0.21)), rot(DY.mul(S1).mul(0.21))).rgb;
      const col1 = mix(c1, c1c, mix(0.3, 0.5, smoothstep(30, 300, D)));
      // Height blend: where the second layer's weight is close, its brighter shapes (stones, sand) win.
      const hb = smoothstep(0.38, 0.62, K2.add(dot(c2, LUM).sub(dot(col1, LUM)).mul(0.6))).mul(smoothstep(0.02, 0.18, W2));
      g.assign(mix(col1, c2, hb));
    });
    If(NK.lessThan(0.999), () => {
      const c1 = at(ground, rot(P.xz.mul(S1).mul(0.21)).add(0.37)).depth(I1).grad(rot(DX.mul(S1).mul(0.21)), rot(DY.mul(S1).mul(0.21))).rgb;
      const c1f = at(ground, P.xz.mul(S1)).depth(I1).grad(DX.mul(S1), DY.mul(S1)).rgb;
      const c2 = at(ground, P.xz.mul(S2)).depth(I2).grad(DX.mul(S2), DY.mul(S2)).rgb;
      const far = mix(mix(c1f, c1, 0.5), c2, smoothstep(0.38, 0.62, K2).mul(smoothstep(0.02, 0.18, W2)));
      g.assign(mix(far, g, NK));
    });
    return g;
  });
  let groundC = groundFn();

  // Crops, fallow and lots: tints over the photos, hedges between parcels.
  const cropType = ph;
  const greenCrop = vec3(0.62, 1.3, 0.42), goldCrop = vec3(1.7, 1.3, 0.55), yellowCrop = vec3(2.1, 1.75, 0.3), fallow = vec3(1.08, 1.02, 0.82);
  const cropTint = select(cropType.lessThan(0.26), mix(vec3(0.7), vec3(1.0), furrow),
    select(cropType.lessThan(0.52), greenCrop.mul(mix(0.82, 1.1, furrow)),
      select(cropType.lessThan(0.7), goldCrop.mul(mix(0.88, 1.06, furrow)), select(cropType.lessThan(0.76), yellowCrop, fallow))));
  groundC = groundC.mul(mix(vec3(1), cropTint, fieldW));
  // Yards and lots: pale gravel and packed dirt.
  groundC = mix(groundC, vec3(dot(groundC, LUM)).mul(vec3(1.5, 1.42, 1.3)), lotW.mul(0.75));
  groundC = mix(groundC, vec3(0.025, 0.04, 0.018), hedge.mul(0.85));
  // Natural variation: broad patches of drier / lusher grass and brighter / darker land.
  groundC = groundC.mul(mix(vec3(1.0), select(tMh.greaterThan(0), vec3(1.1, 1.0, 0.8), vec3(0.8, 0.98, 0.82)), abs(tMh).mul(fieldW.oneMinus()).mul(lotW.oneMinus())));
  // The wet band at the waterline.
  groundC = groundC.mul(mix(float(1), float(0.62), wetBand.mul(tW.y)));

  // ---- forest: crowns near, their average far; a dark forest floor under the trees up close --------
  const forestFn = Fn(() => {
    const out = vec4(0).toVar(); // canopy color, forest weight
    const FM = forestM.toVar(), CF = crownFade.toVar(), KB = kindBase.toVar();
    out.assign(vec4(mix(u.canopyA, u.canopyB, smoothstep(-0.2, 0.2, KB)).mul(0.8), smoothstep(0.3, 0.6, FM)));
    If(nearCrowns, () => {
      const { best, bestId } = crowns();
      const kind = hash21(bestId.add(vec2(11.1, 2.2))).sub(0.5).mul(0.8).add(KB);
      const alb = mix(u.canopyA, u.canopyB, smoothstep(-0.2, 0.2, kind)).mul(mix(0.75, 1.25, hash21(bestId.add(vec2(4.4, 8.8)))));
      const gap = smoothstep(0.85, 1.05, best);
      const c = mix(alb.mul(mix(1, 0.35, gap)), alb.mul(0.8), CF.oneMinus());
      const w = smoothstep(0.3, 0.6, FM.add(hash21(bestId.add(vec2(7.7, 0.3))).sub(0.5).mul(0.35)));
      out.assign(mix(out, vec4(c, w), CF));
    });
    return out;
  });
  const forest = forestFn();
  const forestW = forest.w;
  const canopyC = mix(groundC.mul(vec3(0.42, 0.4, 0.3)), forest.xyz, crownsFar);

  // ---- rock and snow ----------------------------------------------------------------------------
  // Sampled only where they can show: rock where the slope may carry it (below 1 - cos = 0.11 its
  // weight is 0 whatever the photo), snow where it may lie. Explicit gradients, as inside branches.
  const dP3x = dFdx(P), dP3y = dFdy(P);
  const triG = (t, p, dx, dy, W) => at(t, p.zy.add(0.5)).grad(dx.zy, dy.zy).rgb.mul(W.x).add(at(t, p.xz).grad(dx.xz, dy.xz).rgb.mul(W.y)).add(at(t, p.xy.add(0.25)).grad(dx.xy, dy.xy).rgb.mul(W.z));
  const rockFn = Fn(() => {
    const out = vec4(0, 0, 0, 0.5).toVar(); // color, relief (0.5: neutral)
    const TS = tSlope.toVar(), W = tW.toVar(), DX = dP3x.mul(u.tScale.y).toVar(), DY = dP3y.mul(u.tScale.y).toVar();
    If(TS.greaterThan(0.1), () => {
      const p = P.mul(u.tScale.y), q = p.mul(0.31), qx = DX.mul(0.31), qy = DY.mul(0.31);
      const fine = triG(rock, p, DX, DY, W);
      const coarse = at(rock, rot(q.zy).add(0.87)).grad(rot(qx.zy), rot(qy.zy)).rgb.mul(W.x)
        .add(at(rock, rot(q.xz).add(0.37)).grad(rot(qx.xz), rot(qy.xz)).rgb.mul(W.y))
        .add(at(rock, rot(q.xy).add(0.62)).grad(rot(qx.xy), rot(qy.xy)).rgb.mul(W.z));
      const c = mix(fine, coarse, 0.4);
      out.assign(vec4(c, clamp(dot(c, LUM).mul(3), 0, 1)));
    });
    return out;
  });
  const rockOut = rockFn();
  let rockC = rockOut.xyz;
  const snowFn = Fn(() => {
    const out = vec3(0).toVar();
    const SY = vSplat.y.toVar(), W = tW.toVar(), DX = dP3x.mul(u.tScale.z).toVar(), DY = dP3y.mul(u.tScale.z).toVar();
    If(SY.greaterThan(0.001), () => {
      out.assign(triG(snow, P.mul(u.tScale.z), DX, DY, W));
    });
    return out;
  });
  let snowC = snowFn();
  const rockLum = dot(rockC, LUM);
  const rockH = rockOut.w;
  const tRockW = smoothstep(0.35, 0.65, smoothstep(0.11, 0.27, tSlope).add(rockH.sub(0.5).mul(0.6)));
  const tCliff = smoothstep(0.2, 0.36, tSlope);
  rockC = mix(rockC, vec3(rockLum).mul(vec3(1.16, 1.0, 0.82)), tCliff.mul(0.75)).mul(tCliff.mul(0.22).oneMinus());
  snowC = vec3(dot(snowC, LUM)).mul(vec3(1.14, 1.15, 1.16));
  // Snow lies on gentle ground and ledges, fills hollows first, and only the steepest faces stay bare.
  const tSnowW = smoothstep(0.3, 0.7, vSplat.y.mul(smoothstep(0.36, 0.56, tSlope).oneMinus()).add(rockH.sub(0.5).mul(-0.3)));
  rockC = rockC.mul(vec3(0.06, 0, -0.06).mul(tMh).add(1));
  groundC = mix(groundC, canopyC, forestW.mul(tRockW.oneMinus()));
  const tCol = mix(mix(groundC, rockC, tRockW), snowC, tSnowW)
    .mul(clamp(vSplat.z, -1, 1).mul(0.28).mul(tSnowW.mul(0.7).oneMinus()).add(1));

  // ---- normals ----------------------------------------------------------------------------------
  // Rock relief, triplanar with a whiteout blend of each projection onto the surface normal: where rock shows.
  const bare = tSnowW.oneMinus();
  const rockNorFn = Fn(() => {
    const d = vec3(0).toVar();
    const RW = tRockW.toVar(), TN = tN.toVar(), W = tW.toVar(), B = bare.toVar(), DX = dP3x.mul(u.tScale.y).toVar(), DY = dP3y.mul(u.tScale.y).toVar();
    If(RW.mul(B).greaterThan(0.001), () => {
      const tp = P.mul(u.tScale.y);
      const unpack = (uv, dx, dy) => at(rockNor, uv).grad(dx, dy).xyz.mul(2).sub(1);
      const nx0 = unpack(tp.zy.add(0.5), DX.zy, DY.zy), ny0 = unpack(tp.xz, DX.xz, DY.xz), nz0 = unpack(tp.xy.add(0.25), DX.xy, DY.xy);
      const nx = vec3(nx0.xy.add(TN.zy), abs(nx0.z).mul(TN.x));
      const ny = vec3(ny0.xy.add(TN.xz), abs(ny0.z).mul(TN.y));
      const nz = vec3(nz0.xy.add(TN.xy), abs(nz0.z).mul(TN.z));
      const nRock = normalize(nx.zyx.mul(W.x).add(ny.xzy.mul(W.y)).add(nz.mul(W.z)));
      d.assign(nRock.sub(TN).mul(u.norStrength.x.mul(RW).mul(B)));
    });
    return d;
  });
  const groundK = tRockW.oneMinus().mul(bare).mul(tW.y);
  // Ground relief (the first layer's normal map, in the color's cells) and crown domes: near only.
  const reliefFn = Fn(() => {
    const d = vec3(0).toVar();
    const I1 = i1.toVar(), S1 = s1.toVar(), NK = nearK.toVar(), GK = groundK.toVar(), FW = forestW.toVar(), DX = dPx.toVar(), DY = dPy.toVar();
    const CF = crownFade.toVar(), CFar = crownsFar.toVar(), TN = tN.toVar();
    If(NK.greaterThan(0.001), () => {
      const g1 = hexGrid(P.xz.mul(S1), DX.mul(S1), DY.mul(S1));
      const ng = hexNormal(groundNor, g1, g1.b6.div(g1.b6.x.add(g1.b6.y).add(g1.b6.z)), I1);
      const nGround = normalize(vec3(ng.xy.add(TN.xz), abs(ng.z).mul(TN.y)).xzy);
      // Beach sand (layer 3) keeps its wind ripples in the desert only (sandRelief: terrain.js).
      const relief = select(I1.equal(3), u.sandRelief ?? float(SAND_RELIEF), float(1));
      d.assign(nGround.sub(TN).mul(u.norStrength.y.mul(GK).mul(FW.oneMinus()).mul(NK).mul(relief)));
    });
    If(nearCrowns, () => {
      const { best, bestOff } = crowns();
      const crownH = sqrt(clamp(best.mul(best).oneMinus(), 0, 1));
      const nCrown = normalize(vec3(bestOff.x.mul(0.9), crownH.add(0.35), bestOff.y.mul(0.9)));
      d.addAssign(nCrown.sub(TN).mul(smoothstep(0.55, 0.95, FW).mul(GK).mul(CF).mul(CFar).mul(NK).mul(0.8)));
    });
    return d;
  });
  const tDelta = rockNorFn().add(reliefFn());
  const normalNode = normalize(normalView.add(cameraViewMatrix.mul(vec4(tDelta, 0)).xyz));

  return { colorNode: vec4(tCol, 1), normalNode };
}

// ---- WebGL: the same shading in GLSL (a line-for-line port of landNodes: keep the two in step) ------

const GLSL_VERT_PARS = /* glsl */ `
attribute vec4 splat;
varying vec4 vSplat;
varying vec3 vTPos;
varying vec3 vTNrm;
`;
const GLSL_VERT = /* glsl */ `
vSplat = splat;
vTPos = transformed;
vTNrm = objectNormal;
`;
const GLSL_FRAG_PARS = /* glsl */ `
uniform highp sampler2DArray groundArr;
uniform highp sampler2DArray groundNorArr;
uniform sampler2D rockMap;
uniform sampler2D snowMap;
uniform sampler2D rockNor;
uniform sampler2D landMap;
uniform vec3 tScale;
uniform vec2 norStrength;
uniform vec4 landRect;
uniform vec4 heights;
uniform vec4 layerScale0;
uniform vec2 layerScale1;
uniform vec3 canopyA;
uniform vec3 canopyB;
uniform vec4 shoreA;
uniform vec4 shoreB;
uniform vec2 shoreLevels;
uniform float sandRelief;
varying vec4 vSplat;
varying vec3 vTPos;
varying vec3 vTNrm;
const vec3 T_LUM = vec3(0.2126, 0.7152, 0.0722);

vec2 tRot(vec2 v) { return vec2(v.x * 0.8 - v.y * 0.6, v.x * 0.6 + v.y * 0.8); }
vec3 tTriGrad(sampler2D t, vec3 p, vec3 dx, vec3 dy, vec3 w) {
  return textureGrad(t, p.zy + 0.5, dx.zy, dy.zy).rgb * w.x + textureGrad(t, p.xz, dx.xz, dy.xz).rgb * w.y + textureGrad(t, p.xy + 0.25, dx.xy, dy.xy).rgb * w.z;
}
vec4 tHexHash(vec2 p) {
  vec4 q = fract(p.xyxy * vec4(0.1031, 0.1030, 0.0973, 0.1099));
  q += dot(q, q.wzxy + 33.33);
  return fract((q.xxyz + q.yzzw) * q.zywx);
}
vec4 tHexCell(vec2 v) {
  vec4 h = tHexHash(v);
  float a = 6.2831853 * h.x;
  return vec4(cos(a), sin(a), h.zw);
}
vec2 tHexRot(vec2 cs, vec2 v) { return vec2(cs.x * v.x - cs.y * v.y, cs.y * v.x + cs.x * v.y); }
vec2 tHexUnrot(vec2 cs, vec2 v) { return vec2(cs.x * v.x + cs.y * v.y, cs.x * v.y - cs.y * v.x); }
struct THex { vec2 uv; vec2 dx; vec2 dy; vec3 b6; vec4 c1; vec4 c2; vec4 c3; };
THex tHexGrid(vec2 uv, vec2 dx, vec2 dy) {
  THex h;
  h.uv = uv;
  h.dx = dx;
  h.dy = dy;
  vec2 p = uv * 2.0;
  vec2 s = vec2(p.x - 0.57735027 * p.y, 1.15470054 * p.y);
  vec2 i = floor(s), f = fract(s);
  float z = 1.0 - f.x - f.y;
  bool lower = z > 0.0;
  vec3 b = lower ? vec3(z, f.y, f.x) : vec3(-z, 1.0 - f.y, 1.0 - f.x);
  vec3 b2 = b * b;
  h.b6 = b2 * b2 * b2;
  h.c1 = tHexCell(lower ? i : i + 1.0);
  h.c2 = tHexCell(i + (lower ? vec2(0.0, 1.0) : vec2(1.0, 0.0)));
  h.c3 = tHexCell(i + (lower ? vec2(1.0, 0.0) : vec2(0.0, 1.0)));
  return h;
}
vec4 tHexTap(highp sampler2DArray t, THex h, vec4 c, float layer) {
  return textureGrad(t, vec3(tHexRot(c.xy, h.uv) + c.zw, layer), tHexRot(c.xy, h.dx), tHexRot(c.xy, h.dy));
}
vec3 tHexColor(highp sampler2DArray t, THex h, float layer, out vec3 w) {
  vec3 s1 = tHexTap(t, h, h.c1, layer).rgb, s2 = tHexTap(t, h, h.c2, layer).rgb, s3 = tHexTap(t, h, h.c3, layer).rgb;
  vec3 w0 = h.b6 * (vec3(dot(s1, T_LUM), dot(s2, T_LUM), dot(s3, T_LUM)) + 0.15);
  w = w0 / (w0.x + w0.y + w0.z);
  return s1 * w.x + s2 * w.y + s3 * w.z;
}
vec3 tHexNormal(highp sampler2DArray t, THex h, vec3 w, float layer) {
  vec3 n1 = tHexTap(t, h, h.c1, layer).xyz * 2.0 - 1.0;
  vec3 n2 = tHexTap(t, h, h.c2, layer).xyz * 2.0 - 1.0;
  vec3 n3 = tHexTap(t, h, h.c3, layer).xyz * 2.0 - 1.0;
  return vec3(tHexUnrot(h.c1.xy, n1.xy), n1.z) * w.x + vec3(tHexUnrot(h.c2.xy, n2.xy), n2.z) * w.y + vec3(tHexUnrot(h.c3.xy, n3.xy), n3.z) * w.z;
}
float tHash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float tInRect(vec3 P, vec4 r) { return smoothstep(-40.0, 0.0, min(min(P.x - r.x, r.z - P.x), min(P.z - r.y, r.w - P.z)) + 40.0); }
float tAcross(vec3 P, vec3 n, float level) {
  float tanS = sqrt(max(1.0 - n.y * n.y, 0.0)) / max(n.y, 0.2);
  return max(P.y - level, 0.0) / max(tanS, 0.003);
}
float tShoreOf(vec3 P, vec3 n, vec4 r, float level) {
  float dy = P.y - level;
  float sn = tHash21(floor(P.xz / 9.0));
  return tInRect(P, r) * smoothstep(-4.0, -1.5, dy) * smoothstep(2.6, 1.2, dy + sn * 0.6) * smoothstep(${SHORE_BAND.toFixed(1)}, ${(SHORE_BAND * 0.45).toFixed(2)}, tAcross(P, n, level) + sn * 5.0);
}
float tWetOf(vec3 P, vec3 n, vec4 r, float level) {
  return tInRect(P, r) * smoothstep(0.9, 0.1, abs(P.y - level - 0.15)) * smoothstep(${(SHORE_BAND * 0.5).toFixed(2)}, ${(SHORE_BAND * 0.15).toFixed(2)}, tAcross(P, n, level));
}
float tScaleOf(float i) {
  return i < 0.5 ? layerScale0.x : i < 1.5 ? layerScale0.y : i < 2.5 ? layerScale0.z : i < 3.5 ? layerScale0.w : i < 4.5 ? layerScale1.x : layerScale1.y;
}
`;

const GLSL_MAP = /* glsl */ `
  vec3 P = vTPos;
  vec3 tN = normalize(vTNrm);
  float tDist = length(vViewPosition);
  vec3 tA2 = abs(tN) * abs(tN);
  vec3 tW4 = tA2 * tA2;
  vec3 tW = tW4 / (tW4.x + tW4.y + tW4.z);
  // ---- what lies where
  vec4 L = texture2D(landMap, ((P.xz - landRect.xy) / landRect.w + 0.5) * landRect.z);
  float forestM = L.r, screeM = L.g, dirtM = L.b, farmM = L.a;
  float rel = clamp((P.y - heights.x) * heights.y, 0.0, 1.0);
  float tSlope = 1.0 - tN.y + vSplat.x;
  float tMh = clamp(vSplat.w, -1.0, 1.0);
  float sandW = max(tShoreOf(P, tN, shoreA, shoreLevels.x), tShoreOf(P, tN, shoreB, shoreLevels.y)) * smoothstep(0.35, 0.15, tSlope);
  float wetBand = max(tWetOf(P, tN, shoreA, shoreLevels.x), tWetOf(P, tN, shoreB, shoreLevels.y));
  // parcels of farmland and lots
  vec2 blk = floor(P.xz / 480.0);
  bool alongX = tHash21(blk + vec2(31.7, 4.2)) < 0.5;
  vec2 q = alongX ? P.xz : P.zx;
  float rowI = floor(q.y / 55.0);
  float rowH = tHash21(vec2(rowI, blk.x * 7.0 + blk.y));
  float colW = mix(110.0, 320.0, rowH);
  float colF = q.x / colW + rowH * 13.7;
  vec2 cellId = vec2(floor(colF), rowI) + blk * 101.0;
  float ph = tHash21(cellId), ph2 = tHash21(cellId + vec2(17.1, 3.9));
  float edgeD = min(min(fract(colF), 1.0 - fract(colF)) * colW, min(fract(q.y / 55.0), 1.0 - fract(q.y / 55.0)) * 55.0);
  bool isLot = ph2 < dirtM * 1.05 && dirtM > 0.12;
  bool isField = ph2 < farmM * 1.35 && farmM > 0.06 && !isLot;
  float lotW = isLot ? smoothstep(0.12, 0.35, dirtM) : 0.0;
  float fieldW = isField ? smoothstep(0.06, 0.3, farmM) : 0.0;
  float ploughed = fieldW * (ph < 0.26 ? 1.0 : 0.0);
  float rowPhase = q.y / 2.4;
  float rowFade = smoothstep(0.6, 0.25, fwidth(rowPhase));
  float furrow = (sin(rowPhase * 6.2831853) * 0.5 + 0.5) * rowFade;
  float hedge = smoothstep(2.6, 0.9, edgeD) * max(fieldW, lotW * 0.5) * (tHash21(cellId + vec2(5.5, 1.1)) < 0.55 ? 1.0 : 0.35);
  // ground layer weights, the two biggest
  float pasture = clamp(0.45 - tMh * 0.7 + rel * 1.6, 0.0, 1.0);
  float wts[6];
  wts[0] = (1.0 - pasture) * 0.9 + 0.05;
  wts[1] = pasture;
  wts[2] = max(lotW * 1.6, min(dirtM, 0.4) * (isLot ? 0.0 : 0.8));
  wts[3] = sandW * 2.0;
  wts[4] = screeM * 1.4 + smoothstep(0.6, 0.9, rel) * smoothstep(0.15, 0.3, tSlope) * 0.6;
  wts[5] = ploughed * 2.0;
  float i1 = 0.0, w1 = wts[0], i2 = 1.0, w2 = 0.0;
  for (int k = 1; k < 6; k++) {
    float wk = wts[k];
    if (wk > w1) { i2 = i1; w2 = w1; i1 = float(k); w1 = wk; }
    else if (wk > w2) { i2 = float(k); w2 = wk; }
  }
  float s1 = tScaleOf(i1), s2 = tScaleOf(i2);
  float k2 = w2 / (w1 + w2 + 1e-4);
  vec2 dPx = dFdx(P.xz), dPy = dFdy(P.xz);
  float nearK = smoothstep(420.0, 320.0, tDist);
  vec2 cg = P.xz / 5.5;
  float crownFade = smoothstep(0.9, 0.35, fwidth(cg.x));
  float crownsFar = smoothstep(90.0, 220.0, tDist);
  float stands = sin(P.x * 0.0093 + sin(P.z * 0.0121) * 1.9) * sin(P.z * 0.0087 + sin(P.x * 0.0143) * 1.7);
  float kindBase = stands * 0.6 - rel * 1.4 + 0.25;
  bool nearCrowns = nearK > 0.001 && forestM > 0.05 && crownFade > 0.01;
  vec3 groundC = vec3(0.0);
  THex g1;
  if (nearK > 0.001) {
    g1 = tHexGrid(P.xz * s1, dPx * s1, dPy * s1);
    THex g2 = tHexGrid(P.xz * s2, dPx * s2, dPy * s2);
    vec3 c1w, c2w;
    vec3 c1 = tHexColor(groundArr, g1, i1, c1w), c2 = tHexColor(groundArr, g2, i2, c2w);
    vec3 c1c = textureGrad(groundArr, vec3(tRot(P.xz * s1 * 0.21) + 0.37, i1), tRot(dPx * s1 * 0.21), tRot(dPy * s1 * 0.21)).rgb;
    vec3 col1 = mix(c1, c1c, mix(0.3, 0.5, smoothstep(30.0, 300.0, tDist)));
    float hb = smoothstep(0.38, 0.62, k2 + (dot(c2, T_LUM) - dot(col1, T_LUM)) * 0.6) * smoothstep(0.02, 0.18, w2);
    groundC = mix(col1, c2, hb);
  }
  if (nearK < 0.999) {
    vec3 c1 = textureGrad(groundArr, vec3(tRot(P.xz * s1 * 0.21) + 0.37, i1), tRot(dPx * s1 * 0.21), tRot(dPy * s1 * 0.21)).rgb;
    vec3 c1f = textureGrad(groundArr, vec3(P.xz * s1, i1), dPx * s1, dPy * s1).rgb;
    vec3 c2 = textureGrad(groundArr, vec3(P.xz * s2, i2), dPx * s2, dPy * s2).rgb;
    vec3 far = mix(mix(c1f, c1, 0.5), c2, smoothstep(0.38, 0.62, k2) * smoothstep(0.02, 0.18, w2));
    groundC = mix(far, groundC, nearK);
  }
  // crops, fallow and lots
  vec3 cropTint = ph < 0.26 ? mix(vec3(0.7), vec3(1.0), furrow)
    : ph < 0.52 ? vec3(0.62, 1.3, 0.42) * mix(0.82, 1.1, furrow)
    : ph < 0.7 ? vec3(1.7, 1.3, 0.55) * mix(0.88, 1.06, furrow)
    : ph < 0.76 ? vec3(2.1, 1.75, 0.3) : vec3(1.08, 1.02, 0.82);
  groundC *= mix(vec3(1.0), cropTint, fieldW);
  groundC = mix(groundC, vec3(dot(groundC, T_LUM)) * vec3(1.5, 1.42, 1.3), lotW * 0.75);
  groundC = mix(groundC, vec3(0.025, 0.04, 0.018), hedge * 0.85);
  groundC *= mix(vec3(1.0), tMh > 0.0 ? vec3(1.1, 1.0, 0.8) : vec3(0.8, 0.98, 0.82), abs(tMh) * (1.0 - fieldW) * (1.0 - lotW));
  groundC *= mix(1.0, 0.62, wetBand * tW.y);
  // forest: crowns near, their average far; a dark forest floor under the trees up close
  vec3 floorC = groundC * vec3(0.42, 0.4, 0.3);
  vec3 canopyC = mix(floorC, mix(canopyA, canopyB, smoothstep(-0.2, 0.2, kindBase)) * 0.8, crownsFar);
  float forestW = smoothstep(0.3, 0.6, forestM);
  float best = 9.0;
  vec2 bestId = vec2(0.0), bestOff = vec2(0.0);
  if (nearCrowns) {
    vec2 ci = floor(cg), cf = fract(cg);
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 o = vec2(float(i), float(j));
        vec2 id = ci + o;
        float h0 = tHash21(id);
        vec2 hp = fract(vec2(h0 * 13.7, h0 * 71.3));
        float r = mix(0.55, 0.85, fract(h0 * 37.1));
        vec2 off = o + hp * 0.8 + 0.1 - cf;
        float d = length(off) / r;
        if (d < best) { best = d; bestId = id; bestOff = off / r; }
      }
    }
    float kind = (tHash21(bestId + vec2(11.1, 2.2)) - 0.5) * 0.8 + kindBase;
    vec3 alb = mix(canopyA, canopyB, smoothstep(-0.2, 0.2, kind)) * mix(0.75, 1.25, tHash21(bestId + vec2(4.4, 8.8)));
    float gap = smoothstep(0.85, 1.05, best);
    vec3 c = mix(floorC, mix(alb * mix(1.0, 0.35, gap), alb * 0.8, 1.0 - crownFade), crownsFar);
    float w = smoothstep(0.3, 0.6, forestM + (tHash21(bestId + vec2(7.7, 0.3)) - 0.5) * 0.35);
    canopyC = mix(canopyC, c, crownFade);
    forestW = mix(forestW, w, crownFade);
  }
  // rock and snow, sampled only where they can show
  vec3 dP3x = dFdx(P), dP3y = dFdy(P);
  vec3 rockC = vec3(0.0);
  float rockH = 0.5;
  if (tSlope > 0.1) {
    vec3 rp = P * tScale.y, rdx = dP3x * tScale.y, rdy = dP3y * tScale.y;
    vec3 fine = tTriGrad(rockMap, rp, rdx, rdy, tW);
    vec3 q3 = rp * 0.31, qx = rdx * 0.31, qy = rdy * 0.31;
    vec3 coarse = textureGrad(rockMap, tRot(q3.zy) + 0.87, tRot(qx.zy), tRot(qy.zy)).rgb * tW.x
                + textureGrad(rockMap, tRot(q3.xz) + 0.37, tRot(qx.xz), tRot(qy.xz)).rgb * tW.y
                + textureGrad(rockMap, tRot(q3.xy) + 0.62, tRot(qx.xy), tRot(qy.xy)).rgb * tW.z;
    rockC = mix(fine, coarse, 0.4);
    rockH = clamp(dot(rockC, T_LUM) * 3.0, 0.0, 1.0);
  }
  vec3 snowC = vec3(0.0);
  if (vSplat.y > 0.001) snowC = tTriGrad(snowMap, P * tScale.z, dP3x * tScale.z, dP3y * tScale.z, tW);
  float rockLum = dot(rockC, T_LUM);
  float tRockW = smoothstep(0.35, 0.65, smoothstep(0.11, 0.27, tSlope) + (rockH - 0.5) * 0.6);
  float tCliff = smoothstep(0.2, 0.36, tSlope);
  rockC = mix(rockC, vec3(rockLum) * vec3(1.16, 1.0, 0.82), tCliff * 0.75) * (1.0 - 0.22 * tCliff);
  snowC = vec3(dot(snowC, T_LUM)) * vec3(1.14, 1.15, 1.16);
  float tSnowW = smoothstep(0.3, 0.7, vSplat.y * (1.0 - smoothstep(0.36, 0.56, tSlope)) - (rockH - 0.5) * 0.3);
  rockC *= 1.0 + vec3(0.06, 0.0, -0.06) * tMh;
  groundC = mix(groundC, canopyC, forestW * (1.0 - tRockW));
  vec3 tCol = mix(mix(groundC, rockC, tRockW), snowC, tSnowW) * (1.0 + 0.28 * clamp(vSplat.z, -1.0, 1.0) * (1.0 - 0.7 * tSnowW));
  diffuseColor.rgb *= tCol;
`;

const GLSL_NORMAL = /* glsl */ `
#include <normal_fragment_maps>
{
  float bare = 1.0 - tSnowW;
  float groundK = (1.0 - tRockW) * bare * tW.y;
  vec3 tDelta = vec3(0.0);
  if (tRockW * bare > 0.001) {
    vec3 tp = P * tScale.y, ndx = dP3x * tScale.y, ndy = dP3y * tScale.y;
    vec3 nx = textureGrad(rockNor, tp.zy + 0.5, ndx.zy, ndy.zy).xyz * 2.0 - 1.0;
    vec3 ny = textureGrad(rockNor, tp.xz, ndx.xz, ndy.xz).xyz * 2.0 - 1.0;
    vec3 nz = textureGrad(rockNor, tp.xy + 0.25, ndx.xy, ndy.xy).xyz * 2.0 - 1.0;
    nx = vec3(nx.xy + tN.zy, abs(nx.z) * tN.x);
    ny = vec3(ny.xy + tN.xz, abs(ny.z) * tN.y);
    nz = vec3(nz.xy + tN.xy, abs(nz.z) * tN.z);
    vec3 nRock = normalize(nx.zyx * tW.x + ny.xzy * tW.y + nz.xyz * tW.z);
    tDelta += (nRock - tN) * (norStrength.x * tRockW * bare);
  }
  if (nearK > 0.001) {
    vec3 ng = tHexNormal(groundNorArr, g1, g1.b6 / (g1.b6.x + g1.b6.y + g1.b6.z), i1);
    vec3 nGround = normalize(vec3(ng.xy + tN.xz, abs(ng.z) * tN.y).xzy);
    tDelta += (nGround - tN) * (norStrength.y * groundK * (1.0 - forestW) * nearK * (abs(i1 - 3.0) < 0.5 ? sandRelief : 1.0));
  }
  if (nearCrowns) {
    float crownH = sqrt(clamp(1.0 - best * best, 0.0, 1.0));
    vec3 nCrown = normalize(vec3(bestOff.x * 0.9, crownH + 0.35, bestOff.y * 0.9));
    tDelta += (nCrown - tN) * (smoothstep(0.55, 0.95, forestW) * groundK * crownFade * crownsFar * nearK * 0.8);
  }
  normal = normalize(normal + mat3(viewMatrix) * tDelta);
}
`;

/**
 * The WebGL shading: patches a MeshStandardMaterial (onBeforeCompile). maps: ground / groundNor (layer
 * arrays), rock, rockNor, snow, land (textures); u: the same values as landNodes' uniforms, as { value }.
 */
export function landGLSL(mat, maps, u) {
  const uniforms = {
    groundArr: { value: maps.ground }, groundNorArr: { value: maps.groundNor }, rockMap: { value: maps.rock }, snowMap: { value: maps.snow },
    rockNor: { value: maps.rockNor }, landMap: { value: maps.land },
    tScale: u.tScale, norStrength: u.norStrength, landRect: u.landRect, heights: u.heights, layerScale0: u.layerScale0, layerScale1: u.layerScale1,
    canopyA: u.canopyA, canopyB: u.canopyB, shoreA: shoreU.a, shoreB: shoreU.b, shoreLevels: shoreU.levels, sandRelief: u.sandRelief ?? { value: SAND_RELIEF },
  };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `${GLSL_VERT_PARS}\n#include <common>`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${GLSL_VERT}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `${GLSL_FRAG_PARS}\n#include <common>`)
      .replace('#include <map_fragment>', GLSL_MAP)
      .replace('#include <normal_fragment_maps>', GLSL_NORMAL);
  };
  mat.customProgramCacheKey = () => 'terrain-land-v3';
}
