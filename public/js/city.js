// City generator. Deterministic from the entity, so every client builds the same city.
//
// Layout (roads, blocks, building footprints and styles) comes from city-layout.js, which the server
// shares; where every street prop stands and each building's seed from city-props.js (shared too).
// Buildings are assembled from kit pieces by facade.js on facade-plan.js's plan. Street furniture,
// road markings, curbs and name signs come from street-kit.js.
//
// Drawing and levels of detail:
//   - merged pieces (walls with their openings, reveals, glass, piers, cornices, storefronts...) per
//     chunk of blocks and per material: few draw calls, each chunk frustum-culled on its own; shown
//     while the camera is within LOD_FAR of the chunk. On WebGPU the chunks of a material are one
//     draw (ChunkBatch, a BatchedMesh), still culled chunk by chunk;
//   - fine pieces (window frames and sashes, sills, hoods, spandrel panels, cornice brackets) instanced
//     per shape, drawn only for blocks within DETAIL_RANGE that the camera sees;
//   - far away, one box per tier and chunk whose shader draws the windows (the impostor), which is
//     also what casts the buildings' shadows (an inset box: the detailed pieces cast none);
//   - street props instanced, only the ones near the camera drawn (instcull.js, shadow twins).

import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { surfaceMaterial, loadModelParts } from './assets.js';
import { getPrefab, material as flatMaterial } from './prefabs.js';
import { tween, ease } from './fx.js';
import { cityLayout, SIDEWALK_W, CURB_H } from './city-layout.js';
import { ROAD_SURFACES, SIDEWALK_SURFACES, BUILDING_STYLES, TEXTURE_TONE } from './city-styles.js';
import {
  Batch, ColorBatch, GlassBatch, WallBatch, ImpostorBatch, buildBuilding, buildingImpostor, detailShape, facadeMaterial,
  createFrameMaterial, createGlassMaterial, createImpostorMaterial,
} from './facade.js';
import { cityProps } from './city-props.js';
import { roofMaterial } from './roof-kit.js';
import {
  lampParts, lampHeads, bannerParts, newsboxParts, setStreetKitNight, buildRoadDetails, buildCurbs, buildNameSigns, shopSignAtlas, shopSignMaterial,
} from './street-kit.js';
import { Traffic, NOSE_BACK } from './traffic.js';
import { Walkers } from './walkers.js';
import { CulledInstances, partsSphere, SHADOW_CELL, SHADOW_LAYER } from './instcull.js';
import { wet } from './realism.js';
import { CarShadows } from './car-shadow.js';
import { GPU } from './gpu.js';

export { cityFootprint } from './city-layout.js';
export { NOSE_BACK }; // traffic.js has the list; vehicles.js imports it from here

// Library models that looked broken in use (mirrors server/curated.js BLOCKED).
const BLOCKED = new Set([
  'sf:c0c3aa73cc9945d2a36c01a0d8d6d4bb',
  'sf:4cb87c1d3c3c4b9ea3b4c61ab407500a',
  'sf:414a3970c7674bc0bedbab32350f56b6',
  'sf:cad83751a295463bbb8b823c11a181ea',
  'sf:2be25f4cb1244d6a87030ed883951774',
  'sf:07f308b81bc045c8917104a72ce2ffe4', // Mei: frozen mid-stride
  'sf:a2d6b1e08ba248d0bbab3d7aeecf012a', // Syun: A-pose
  'sf:2dfac98e05984069a46bf3bd6a512e67', // Kana: A-pose
  'sf:f339a62af93d406caa64aad1c7851838', // licensing doubt
  'sf:4983ac47fa674c1e8e9230c8afa4546e', // licensing doubt
  'sf:0c0faaa5ff2f4806aad188a2a069de8e', // licensing doubt
  'sf:2b6ec396e7fe4eaeb784e0e566d72cc0', // licensing doubt
  'sf:98ccac2b0e2845789b6f789978ca06ed', // licensing doubt
]);
const allowed = (m) => m?.asset && !BLOCKED.has(m.asset);

const SURFACES = {
  curb: { ref: 'ph:rough_concrete', tile: 1.23, fallback: '#8f8b85', flat: '#b5afa5' },
  grass: { ref: 'ph:aerial_grass_rock', tile: 15, fallback: '#55703a', flat: '#7fbf5a' },
  roof: { ref: 'ph:tarred_gravel', tile: 2.2, fallback: '#5d5a56', flat: '#8c8784' },
};
const FLAT_WALL_COLORS = ['#c98b6b', '#e3c79a', '#d9d2c3', '#b8735c', '#e8dcc8', '#d7dde2', '#aeb8c2', '#e9e6df'];

const CHUNK = 3; // blocks per chunk side (merged geometry, culling, far LOD)
// m from a block: its instanced window detail is drawn (beyond: the glass shader's bars, facade.js, from 55
// m by the pixel). At 110 it cost about 0.4 ms at 1440p on a downtown street for frames too small to see.
const DETAIL_RANGE = 75;
const DETAIL_MIN_CAP = 256; // instances a window-detail shape has room for at least (DetailSets #fit)
const LOD_FAR = 430; // m from a chunk: drawn as impostor boxes beyond

// Street props. `keep` picks one variant out of multi-variant kits; `parts` are street-kit.js shapes.
// A city can override any kind with e.props[kind] = { asset, height }, and gets street trees / people
// only then.
export const PROP_KINDS = {
  lamp: { asset: null, parts: 'lamp', range: 380, max: 400, label: 'Street lamps' },
  bin: { asset: 'ph:metal_trash_can', keep: '^metal_trash_can(_lid|_handle_left|_handle_right)?$', range: 160, max: 200, label: 'Trash bins' },
  hydrant: { asset: 'ph:fire_hydrant', keep: '^fire_hydrant(?!_aged)', range: 130, max: 60, label: 'Hydrants' },
  bench: { asset: 'ph:painted_wooden_bench', range: 170, max: 150, label: 'Benches' },
  manhole: { asset: 'ph:water_manhole_cover', range: 160, max: 150, label: 'Manholes' },
  car: { asset: 'ph:covered_car', range: 320, max: 160, label: 'Parked cars', load: { alignLong: true, maxTexture: 1024 } },
  shrub: { asset: 'ph:shrub_02', keep: '^shrub_02_b$', scale: 1.4, range: 200, max: 200, label: 'Shrubs' },
  tree: { asset: null, range: 520, max: 110, label: 'Trees', load: { foliage: true, maxTexture: 1024 } },
  person: { asset: null, range: 140, max: 40, label: 'People', load: { maxTexture: 1024 } },
  newsbox: { asset: null, parts: 'newsbox', range: 140, max: 120, label: 'Newspaper boxes' },
};
const FLAT_PROPS = {
  lamp: { prefab: 'lamp_post', scale: 1.6, range: 380, max: 400 },
  tree: { prefab: 'oak_tree', scale: 1, range: 900, max: 300 },
  shrub: { prefab: 'bush', scale: 1.2, range: 250, max: 300 },
  bench: { prefab: 'fence', scale: 0.5, range: 160, max: 100 },
};

/** Street-kit parts of a "<kind>:<style>[:b<banner>]" key (PropSet spec.parts). */
function kitParts(key) {
  const [kind, style, banner] = key.split(':');
  if (kind === 'newsbox') return newsboxParts(+style || 0);
  const parts = lampParts(style);
  return banner ? [...parts, ...bannerParts(+banner.slice(1) || 0)] : parts;
}

/**
 * Builds a city view: { object, layout, propSets, update(dt, time, camera, night), dispose(), anchor }.
 * groundY is the height the city sits at.
 */
export function buildCity(e, groundY, { animate = true } = {}) {
  const realistic = (e.look ?? 'realistic') === 'realistic';
  const L = cityLayout(e);
  const placed = cityProps(e, L);
  const { bs, rw, W, D, x0, z0 } = L;
  const [cx, cz] = e.center;
  const y0 = groundY;
  const disposables = [];

  // ---- materials (shared across chunks) ----
  const materials = new Map();
  const mat = (key, make) => {
    if (!materials.has(key)) materials.set(key, make());
    return materials.get(key);
  };
  const flat = (color, extra = {}) => flatMaterial({ color, roughness: 0.85, ...extra });
  const surfaceMat = (ref, fallback, flatColor, opts) => (realistic ? surfaceMaterial(ref, { fallback, ...opts }) : flat(flatColor));
  const wallMat = (ref) => (realistic ? facadeMaterial(ref) : flat(FLAT_WALL_COLORS[Math.abs(hash(ref)) % FLAT_WALL_COLORS.length]));
  let { road: roadRef, walk: walkRef } = surfaceRefs(e);
  const glassMat = createGlassMaterial();
  const frameMat = createFrameMaterial();
  const impostorMat = createImpostorMaterial();
  const signAtlas = shopSignAtlas();
  const signMat = shopSignMaterial(signAtlas);
  const awningMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });
  const railMat = new THREE.MeshPhysicalMaterial({ color: '#a9c2cf', roughness: 0.1, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false });
  disposables.push(glassMat, frameMat, impostorMat, awningMat, railMat);

  // ---- chunks (groups of blocks): key -> { batch, material } ----
  const chunks = new Map(); // chunkId -> Map(matKey -> { batch, material, shadow })
  const chunkBatch = (chunkId, matKey, make, BatchType = Batch, shadow = true) => {
    let m = chunks.get(chunkId);
    if (!m) chunks.set(chunkId, (m = new Map()));
    let b = m.get(matKey);
    if (!b) m.set(matKey, (b = { batch: new BatchType(), material: make(), shadow }));
    return b.batch;
  };
  const details = new DetailSets();
  const chunkContext = (chunkId) => ({
    y0,
    rand: null, // set per building
    wall: (ref) => chunkBatch(chunkId, `w:${ref}`, () => mat(`w:${ref}`, () => wallMat(ref)), WallBatch),
    trim: (ref) => chunkBatch(chunkId, `w:${ref}`, () => mat(`w:${ref}`, () => wallMat(ref)), WallBatch),
    facade: (day, night) =>
      chunkBatch(chunkId, `f:${day}`, () => mat(`f:${day}`, () => (realistic ? surfaceMaterial(day, { night, metalness: 0.3, roughness: 0.9 }) : flat('#9fb4c8', { roughness: 0.3, metalness: 0.4 })))),
    // Roof surfaces (roof-kit.js: membranes, gravel, pavers by the quads' rinfo).
    roof: () => chunkBatch(chunkId, 'roof', () => mat('roof', () => (realistic ? roofMaterial() : flat(SURFACES.roof.flat)))),
    wood: () => chunkBatch(chunkId, 'wood', () => mat('wood', () => (realistic ? surfaceMaterial('ph:wood_planks', { fallback: '#6b4a32' }) : flat('#8a6a45')))),
    steel: () => chunkBatch(chunkId, 'steel', () => mat('steel', () => flat('#2f3133', { metalness: 0.6, roughness: 0.5 }))),
    metal: chunkBatch(chunkId, 'metal', () => frameMat, ColorBatch),
    glass: chunkBatch(chunkId, 'glass', () => glassMat, GlassBatch, false),
    signs: chunkBatch(chunkId, 'signs', () => signMat, Batch),
    signAtlas,
    awnings: chunkBatch(chunkId, 'awnings', () => awningMat, ColorBatch),
    rails: chunkBatch(chunkId, 'rails', () => railMat, Batch, false),
    detail: null, // set per block
  });
  // Where each building's quads sit in its chunk's batches (index and vertex counts per material
  // before and after it), so destruct-city.js can hide a damaged one and draw it cut open.
  const spans = new Map(); // building key -> { chunk, at: { matKey: [index, vertex] }, end }
  const counts = (chunkId) => Object.fromEntries([...(chunks.get(chunkId) ?? [])].map(([k, { batch }]) => [k, [batch.indexCount, batch.vertexCount]]));

  // Prop placements (city-props.js), y above the city's base.
  const props = Object.fromEntries(Object.entries(placed.props).map(([k, list]) => [k, list.map((p) => ({ ...p, y: p.y + y0 }))]));
  const tmp = new THREE.Object3D();
  const mat4 = (x, y, z, ry, sx = 1, sy = 1, sz = 1) => {
    tmp.position.set(x, y, z);
    tmp.rotation.set(0, ry, 0);
    tmp.scale.set(sx, sy, sz);
    tmp.updateMatrix();
    return tmp.matrix.clone();
  };

  // ---- roads ----
  // Road and sidewalk tops carry UVs in tiles of their surface, so a new surface rebuilds them.
  const roadGeometry = () => {
    const b = new Batch();
    b.top(x0, z0, x0 + W, z0 + D, y0 + 0.02, ROAD_SURFACES[roadRef][0]);
    return b.geometry();
  };
  const walkRects = new Map(); // chunk id -> sidewalk tops [x1, z1, x2, z2]
  const walkGeometry = (chunkId) => {
    const b = new Batch();
    for (const [x1, z1, x2, z2] of walkRects.get(chunkId)) b.top(x1, z1, x2, z2, y0 + CURB_H, SIDEWALK_SURFACES[walkRef][0]);
    return b.geometry();
  };

  // ---- blocks ----
  // Geometry is merged per chunk of CHUNK x CHUNK blocks and per material: few draw calls (each
  // one costs CPU time per pass, more so under WebGPU), while big cities still cull far chunks.
  const chunkInfo = new Map(); // chunk id -> { box: Box3, buildings: [b] }
  const blockBoxes = []; // block index -> Box3 (detail culling)
  const tBuild = performance.now();
  L.blocks.forEach((b, bi) => {
    const { x1: bx1, z1: bz1, x2: bx2, z2: bz2, park } = b;
    const ci = `${Math.floor(b.i / CHUNK)},${Math.floor(b.j / CHUNK)}`; // chunk id
    let info = chunkInfo.get(ci);
    if (!info) chunkInfo.set(ci, (info = { box: new THREE.Box3(), buildings: [] }));
    const c = chunkContext(ci);
    const walk = chunkBatch(ci, 'walk', () => mat('walk', () => wet(surfaceMat(walkRef, '#a29d95', '#c9c2b6'))));
    walk.top(bx1, bz1, bx2, bz2, y0 + CURB_H, SIDEWALK_SURFACES[walkRef][0]);
    if (!walkRects.has(ci)) walkRects.set(ci, []);
    walkRects.get(ci).push([bx1, bz1, bx2, bz2]);
    let top = y0 + 6;
    const ix1 = bx1 + SIDEWALK_W, iz1 = bz1 + SIDEWALK_W, ix2 = bx2 - SIDEWALK_W, iz2 = bz2 - SIDEWALK_W;
    if (park) {
      const grass = chunkBatch(ci, 'grass', () => mat('grass', () => surfaceMat(SURFACES.grass.ref, SURFACES.grass.fallback, SURFACES.grass.flat)));
      grass.top(ix1, iz1, ix2, iz2, y0 + CURB_H + 0.02, SURFACES.grass.tile);
    } else {
      c.detail = (kind, spec, x, y, z, ry, key) => details.add(kind, spec, x, y, z, ry, key, bi);
      for (const bl of b.buildings) {
        if (bl.hidden) continue; // an empty lot (overrides hidden: a scanned or library building may stand there)
        c.rand = mulberry32(placed.seeds.get(bl.key) ?? hash(bl.key));
        const at = counts(ci);
        buildBuilding(bl, c);
        spans.set(bl.key, { chunk: ci, at, end: counts(ci) });
        info.buildings.push(bl);
        top = Math.max(top, y0 + CURB_H + bl.height + 12);
      }
    }
    const box = new THREE.Box3(new THREE.Vector3(bx1, y0, bz1), new THREE.Vector3(bx2, top, bz2));
    blockBoxes[bi] = box;
    info.box.union(box);
  });
  const buildMs = performance.now() - tBuild;

  // ---- assemble ----
  const root = new THREE.Group();
  const buildings = new THREE.Group();
  root.add(buildings);
  // Wet weather (realism.js: env.wetness, env.puddles) on the road, sidewalks, curbs and road paint.
  const road = new THREE.Mesh(roadGeometry(), wet(surfaceMat(roadRef, '#3b3b3d', '#4a4a50')));
  road.receiveShadow = true;
  root.add(road);
  const walkMeshes = new Map(); // chunk id -> sidewalk mesh (its geometry is replaced on a new surface)
  const chunkMeshes = new Map(); // chunk id -> Map(matKey -> mesh), for destruct-city.js
  const byKey = new Map(); // matKey -> building meshes of the chunks (ChunkBatch)
  for (const [chunkId, m] of chunks) {
    for (const [key, { batch, material }] of m) {
      if (batch.empty) continue;
      const mesh = new THREE.Mesh(batch.geometry(), material);
      mesh.receiveShadow = true;
      // Buildings cast their shadows from the impostor boxes (below); their damaged parts from the
      // overlay destruct-city.js draws (userData.overlayShadow).
      mesh.castShadow = false;
      mesh.userData.overlayShadow = key.startsWith('w:') || key === 'metal' || key === 'roof';
      if (key === 'rails') mesh.renderOrder = 2;
      if (key === 'walk') walkMeshes.set(chunkId, mesh);
      else disposables.push(mesh.geometry);
      (key === 'walk' || key === 'grass' ? root : buildings).add(mesh);
      if (!chunkMeshes.has(chunkId)) chunkMeshes.set(chunkId, new Map());
      chunkMeshes.get(chunkId).set(key, mesh);
      if (key !== 'walk' && key !== 'grass') {
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(mesh);
      }
    }
  }
  // WebGPU: the chunks' building meshes of a material are drawn as ONE batch (ChunkBatch), each
  // chunk still culled on its own for every camera. The chunk meshes stay what destruct-city.js
  // works with (their quads, their indices), out of the scene.
  const chunkBatches = new Map(); // mesh -> { bm, inst } (far LOD hides the chunk's instance)
  const batchList = [];
  if (GPU.on) {
    for (const list of byKey.values()) {
      if (list.length < 2 || !ChunkBatch.compatible(list)) continue;
      const bm = new ChunkBatch(list);
      for (const s of bm.slots) {
        s.mesh.removeFromParent();
        chunkBatches.set(s.mesh, { bm, inst: s.inst });
      }
      buildings.add(bm);
      batchList.push(bm);
    }
  }

  // Far impostors (and the buildings' shadows), one mesh per chunk.
  const hidden = new Set(); // damaged buildings (destruct-city.js): no impostor box, no window detail
  const lods = new Map(); // chunk id -> { box, meshes, imp, far }
  const impostorOf = (info) => {
    const batch = new ImpostorBatch();
    for (const bl of info.buildings) if (!hidden.has(bl.key)) buildingImpostor(bl, y0, batch);
    return batch.empty ? null : batch.geometry();
  };
  for (const [chunkId, info] of chunkInfo) {
    const geo = impostorOf(info);
    let imp = null;
    if (geo) {
      imp = new THREE.Mesh(geo, impostorMat);
      imp.castShadow = true;
      imp.receiveShadow = true;
      imp.layers.set(SHADOW_LAYER);
      imp.userData.impostor = true;
      buildings.add(imp);
    }
    const meshes = [...(chunkMeshes.get(chunkId)?.entries() ?? [])].filter(([k]) => k !== 'walk' && k !== 'grass').map(([, m]) => m);
    lods.set(chunkId, { box: info.box, meshes, imp, far: false, info });
  }
  /** A damaged building leaves (or comes back to) the impostor boxes and the window detail. */
  const setHidden = (key, on) => {
    if (on === hidden.has(key)) return;
    if (on) hidden.add(key);
    else hidden.delete(key);
    details.dirty = true;
    const span = spans.get(key);
    const lod = span && lods.get(span.chunk);
    if (!lod?.imp) return;
    lod.imp.geometry.dispose();
    // (every building of the chunk damaged: no boxes left; an empty geometry drawn with the impostor
    // shader fails to compile on WebGPU, so the mesh is hidden instead)
    const geo = impostorOf(lod.info);
    lod.imp.geometry = geo ?? new THREE.BufferGeometry();
    lod.imp.visible = !!geo;
  };
  details.finish(buildings, (spec) => (realistic ? facadeMaterial(spec.trim) : flat('#d8d2c4')), frameMat, blockBoxes, hidden);

  /** Road and sidewalk surfaces, swapped in place (realistic cities; flat ones show no texture). */
  const setSurfaces = (next) => {
    if (!realistic) return;
    const refs = surfaceRefs(next);
    if (refs.road !== roadRef) {
      roadRef = refs.road;
      road.geometry.dispose();
      road.geometry = roadGeometry();
      road.material = wet(surfaceMat(roadRef, '#3b3b3d', '#4a4a50'));
    }
    if (refs.walk !== walkRef) {
      walkRef = refs.walk;
      const material = wet(surfaceMat(walkRef, '#a29d95', '#c9c2b6'));
      materials.set('walk', material);
      for (const [chunkId, mesh] of walkMeshes) {
        mesh.geometry.dispose();
        mesh.geometry = walkGeometry(chunkId);
        mesh.material = material;
      }
    }
  };

  // Road paint and grime, curbs, street-name signs (street-kit.js).
  const roadDetails = buildRoadDetails({ e, L, y0, parent: root, realistic });
  const curbs = buildCurbs({ L, y0, parent: root, material: wet(surfaceMat(SURFACES.curb.ref, SURFACES.curb.fallback, SURFACES.curb.flat)), tile: SURFACES.curb.tile });
  for (const m of roadDetails?.meshes ?? []) m.material = wet(m.material);
  const nameSigns = realistic ? buildNameSigns(L, y0, root) : null;

  // Street life: props, lamp glow, walkers and traffic. Everything here follows the fields in
  // LIVE_FIELDS and is rebuilt in place by refresh(), so the buildings are kept.
  //
  // Street props: loaded asynchronously, drawn only near the camera.
  // Each placement keeps its index, so one of them can be swapped or removed on its own
  // (e.prop_overrides["<kind>:<index>"] = { asset, height } or { hidden: true }).
  let propSets = [];
  const banner = Math.abs(e.seed ?? 7) % 4; // the city's banner campaign
  const placeProps = (e) => {
    const old = new Map(propSets.map((s) => [s.key, s]));
    const next = [];
    // A set whose kind, model and placements are unchanged is kept as it is.
    const use = (kind, spec, list, tag) => {
      const key = `${kind}|${tag}|${JSON.stringify(spec)}|${list.map((p) => p.idx).join(',')}`;
      let s = old.get(key);
      if (s) old.delete(key);
      else {
        s = new PropSet(kind, spec, list, root);
        s.key = key;
      }
      next.push(s);
    };
    const walkerOn = !!e.props?.walker;
    for (const [kind, raw] of Object.entries(props)) {
      const tag = kind === 'person' ? +walkerOn : '';
      const all = (kind === 'person' && walkerOn ? raw.filter((p) => !p.extra) : raw).map((p, i) => ({ ...p, idx: i }));
      const single = new Map(); // "asset|height" -> placements with their own model
      const list = [];
      for (const p of all) {
        const o = e.prop_overrides?.[`${kind}:${p.idx}`];
        if (o?.hidden) continue;
        if (o?.asset && allowed(o)) {
          const k = `${o.asset}|${o.height ?? ''}`;
          if (!single.has(k)) single.set(k, { model: o, list: [] });
          single.get(k).list.push(p);
        } else list.push(p);
      }
      for (const { model, list: own } of single.values()) {
        use(kind, { ...PROP_KINDS[kind], parts: null, asset: model.asset, keep: null, height: model.height ?? null, scale: 1, max: 40, load: PROP_KINDS[kind].load ?? {} }, own, tag);
      }
      const override = e.props?.[kind];
      const base = realistic ? PROP_KINDS[kind] : FLAT_PROPS[kind];
      if (!list.length || !base) continue;
      if (override?.asset) {
        // The chosen model plus optional variants, spread over the placements for variety.
        const models = [override, ...(override.variants ?? [])].filter(allowed);
        if (!models.length) continue;
        models.forEach((m, k) => {
          const part = list.filter((_, i) => i % models.length === k);
          const spec = { ...PROP_KINDS[kind], parts: null, asset: m.asset, keep: null, height: m.height ?? null, scale: m.scale ?? 1, max: Math.ceil(PROP_KINDS[kind].max / models.length), load: { ...(PROP_KINDS[kind].load ?? {}), yaw: m.yaw ?? 0 } };
          if (part.length) use(kind, spec, part, tag);
        });
        continue;
      }
      if (base.parts) {
        // Kit props, one set per style (lamps by district, with or without banners; news box clusters).
        const groups = new Map();
        for (const p of list) {
          // One set per lamp style (every ornate lamp with the city's banners) and one for the news boxes:
          // each set is a draw per part and per shadow twin.
          const k = kind === 'lamp' ? `lamp:${p.style ?? 'ornate'}${(p.style ?? 'ornate') === 'ornate' ? `:b${banner}` : ''}` : 'newsbox:1';
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(p);
        }
        for (const [k, part] of groups) use(kind, { ...base, parts: k, max: Math.min(base.max, part.length) }, part, tag);
        continue;
      }
      if (!base.asset && !base.prefab) continue;
      use(kind, base, list, tag);
    }
    for (const s of old.values()) s.dispose();
    propSets = next;
    view.propSets = next;
  };

  // People walking around the blocks (walkers.js: an instanced crowd of the models in e.props.walker).
  let walkers = null;
  const placeWalkers = (e) => {
    const spec = e.props?.walker;
    const models = spec?.asset ? [spec, ...(spec.variants ?? [])].filter(allowed) : [];
    if (!models.length) {
      walkers?.dispose();
      walkers = null;
    } else if (walkers) walkers.refresh(models, e.prop_overrides);
    else walkers = new Walkers(L, y0 + CURB_H, models, e.prop_overrides, root, (e.seed ?? 7) * 31 + 5, { allowed });
  };

  // Cars driving in the lanes, with the traffic lights and stop signs (traffic.js; realistic cities
  // with real car models: e.props.traffic, else e.props.car).
  let traffic = null;
  const placeTraffic = (e) => {
    const spec = e.props?.traffic ?? e.props?.car;
    const models = realistic && (e.traffic ?? true) && spec?.asset ? [spec, ...(spec.variants ?? [])].filter(allowed) : [];
    const timing = { speed: e.traffic_speed ?? 1, phase: e.traffic_phase ?? 0, density: e.traffic_density ?? 1, lights: e.traffic_lights ?? true, allowed };
    if (!models.length) {
      traffic?.dispose();
      traffic = null;
    } else if (traffic) traffic.refresh(models, e.prop_overrides, timing);
    else traffic = new Traffic(L, y0 + 0.03, models, e.prop_overrides, root, (e.seed ?? 7) * 53 + 11, timing);
  };
  // Soft contact shadows under the parked cars (car-shadow.js), where they stand now: a shoved car
  // takes its patch along (p.m), a dented or wrecked one keeps it (destruct-street.js draws it there).
  let parked = null;
  const _box = new THREE.Box3();
  const parkedShadows = (night, cam) => {
    let n = 0;
    for (const s of propSets) if (s.kind === 'car' && s.size) n += s.placements.length;
    if (!n) {
      parked?.begin(night, cam);
      return parked?.end();
    }
    if (!parked || parked.capacity < Math.min(n, 600)) {
      parked?.dispose();
      parked = new CarShadows(root, Math.min(n, 600));
    }
    parked.begin(night, cam);
    for (const s of propSets) {
      if (s.kind !== 'car' || !s.size || s.disposed) continue;
      _box.min.set(-s.size.x / 2, 0, -s.size.z / 2);
      _box.max.set(s.size.x / 2, s.size.y, s.size.z / 2);
      for (const p of s.placements) {
        if ((p.pos.x - cam.x) ** 2 + (p.pos.z - cam.z) ** 2 > 220 * 220) continue;
        parked.addBox(p.m, _box, p.pos.y);
      }
    }
    parked.end();
  };

  // Things that move, for focus mode: { candidates(), position(prop, idx), info(prop, idx) }.
  const movers = {
    candidates: () => [...(walkers?.candidates() ?? []), ...(traffic?.candidates() ?? [])],
    position: (prop, idx) => (prop === 'walker' ? walkers : traffic)?.position(idx) ?? null,
    info: (prop, idx) => (prop === 'walker' ? walkers : traffic)?.info(idx) ?? null,
    walkerStats: () => walkers?.stats() ?? null,
    traffic: () => traffic, // the Traffic itself (its .sim is the simulation), for tools and tests
  };

  // Lamp light pools at night (the kit lamps' globes glow by themselves, street-kit.js); stylized
  // cities' prefab lamps get a glowing sphere.
  const glowMat = new THREE.MeshStandardMaterial({ color: '#fff2d0', emissive: '#ffd89a', emissiveIntensity: 0 });
  const poolMat = new THREE.MeshBasicMaterial({ color: '#ffb866', transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 });
  disposables.push(glowMat, poolMat);
  let glow = null, lampPools = null; // (view.lampLights(): destruct-street.js darkens lamps that broke)
  const lampLight = (p) => {
    // Where a lamp's light falls: under the mean of its heads.
    const heads = lampHeads(p.style ?? 'ornate');
    const hx = heads.reduce((s, h) => s + h[0], 0) / heads.length, hz = heads.reduce((s, h) => s + h[2], 0) / heads.length;
    const c = Math.cos(p.ry), s = Math.sin(p.ry);
    return { x: p.x + hx * c + hz * s, z: p.z - hx * s + hz * c, y: heads[0][1], size: heads[0][1] > 6 ? 22 : 15 };
  };
  const placeGlow = (e) => {
    const want = props.lamp.length > 0 && !realistic && !e.props?.lamp?.asset;
    if (want === !!glow) return;
    if (glow) {
      root.remove(glow);
      glow.geometry.dispose();
      glow.dispose();
      glow = null;
      return;
    }
    const headY = 3.85 * FLAT_PROPS.lamp.scale;
    glow = new THREE.InstancedMesh(new THREE.SphereGeometry(0.2, 8, 6), glowMat, props.lamp.length);
    props.lamp.forEach((p, i) => glow.setMatrixAt(i, mat4(p.x, p.y + headY, p.z, 0)));
    glow.computeBoundingSphere();
    root.add(glow);
  };
  if (props.lamp.length) {
    const poolGeo = new THREE.PlaneGeometry(1, 1);
    poolGeo.rotateX(-Math.PI / 2);
    poolMat.map = poolTexture();
    disposables.push(poolGeo, poolMat.map);
    const pools = (lampPools = new THREE.InstancedMesh(poolGeo, poolMat, props.lamp.length));
    props.lamp.forEach((p, i) => {
      const l = realistic ? lampLight(p) : { x: p.x, z: p.z, size: 16 };
      pools.setMatrixAt(i, mat4(l.x, p.y + 0.03, l.z, 0, l.size, 1, l.size));
    });
    pools.computeBoundingSphere();
    pools.renderOrder = 1;
    pools.name = 'lamp pools (city)'; // (street-life.js finds it by its material, which stays unnamed)
    root.add(pools);
  }

  if (animate) {
    // Rise out of the ground (scale around the city's base height, not y=0).
    const grow = (k) => {
      const sY = Math.max(0.001, k);
      buildings.scale.y = sY;
      buildings.position.y = y0 * (1 - sY);
    };
    grow(0);
    tween(2.8, grow, { easing: ease.outCubic });
  }

  const nightMaterials = [...materials].filter(([key]) => key.startsWith('f:')).map(([, m]) => m);
  let cullTimer = 0;
  let current = e;
  const _cam = new THREE.Vector3();
  const _frustum = new THREE.Frustum(), _pm = new THREE.Matrix4();
  const updateLod = (camera) => {
    camera.getWorldPosition(_cam);
    camera.updateMatrixWorld();
    _frustum.setFromProjectionMatrix(_pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
    for (const lod of lods.values()) {
      const far = lod.box.distanceToPoint(_cam) > LOD_FAR;
      if (far === lod.far) continue;
      lod.far = far;
      for (const m of lod.meshes) {
        const b = chunkBatches.get(m);
        if (b) b.bm.setVisibleAt(b.inst, !far);
        else m.visible = !far;
      }
      if (lod.imp) {
        lod.imp.layers.set(SHADOW_LAYER);
        if (far) lod.imp.layers.enable(0);
      }
    }
    details.update(_cam, _frustum);
  };
  const view = {
    object: root,
    layout: L,
    y0,
    propSets,
    movers,
    stats: () => ({ buildMs, detail: details.stats(), far: [...lods.values()].filter((l) => l.far).length, chunks: lods.size }),
    lampLights: () => [glow, lampPools].filter(Boolean), // one instance per lamp index (destruct-street.js)
    // Damaged buildings (destruct-city.js): where each one's quads are, the chunk meshes, the group
    // they draw in; onDispose is set by destruct-city.js; setHidden takes a damaged building out of
    // the impostor boxes and the instanced window detail.
    damage: { spans, meshes: chunkMeshes, group: buildings, onDispose: null, setHidden },
    anchor: new THREE.Vector3(cx, y0 + 20, cz),
    /**
     * Applies a new version of the city entity in place if only its street life or surfaces
     * changed (LIVE_FIELDS): the buildings stay, and walkers and cars keep going. Returns
     * false if the city has to be built again.
     */
    refresh(next) {
      if (!liveOnly(current, next)) return false;
      current = next;
      setSurfaces(next);
      placeProps(next);
      placeGlow(next);
      placeWalkers(next);
      placeTraffic(next);
      cullTimer = 0;
      return true;
    },
    update(dt, time, camera, night, now = Date.now() / 1000) {
      walkers?.update(dt, camera, now);
      traffic?.update(dt, camera.position, now, night);
      parkedShadows(night, camera.position);
      glassMat.userData.setNight(night);
      signMat.userData.setNight?.(night);
      impostorMat.userData.setNight(night);
      setStreetKitNight(night);
      glowMat.emissiveIntensity = night * 6;
      poolMat.opacity = night * 0.55;
      poolMat.visible = night > 0.02;
      for (const m of nightMaterials) if (m.emissiveMap) m.emissiveIntensity = night * 0.9;
      roadDetails?.update?.(dt, camera, night);
      updateLod(camera);
      cullTimer -= dt;
      if (cullTimer <= 0) {
        cullTimer = 0.25;
        for (const s of propSets) s.cull(camera.position);
      }
      for (const s of propSets) s.view(camera); // which of those the camera sees, every frame (instcull.js)
    },
    dispose() {
      for (const d of disposables) d.dispose();
      for (const bm of batchList) (bm.removeFromParent(), bm.dispose());
      road.geometry.dispose();
      for (const mesh of walkMeshes.values()) mesh.geometry.dispose();
      for (const lod of lods.values()) lod.imp?.geometry.dispose();
      details.dispose();
      roadDetails?.dispose?.();
      curbs?.dispose?.();
      nameSigns?.dispose?.();
      glow?.geometry.dispose();
      glow?.dispose();
      for (const s of propSets) s.dispose();
      walkers?.dispose();
      traffic?.dispose();
      parked?.dispose();
      view.damage.onDispose?.();
    },
  };
  placeProps(e);
  placeGlow(e);
  placeWalkers(e);
  placeTraffic(e);
  return view;
}

const surfaceRefs = (e) => ({
  road: e.surfaces?.road && ROAD_SURFACES[e.surfaces.road] ? e.surfaces.road : 'ph:clean_asphalt',
  walk: e.surfaces?.sidewalk && SIDEWALK_SURFACES[e.surfaces.sidewalk] ? e.surfaces.sidewalk : 'ph:concrete_pavers',
});

/** City fields that refresh() applies in place (everything else rebuilds the city). */
export const LIVE_FIELDS = ['props', 'prop_overrides', 'traffic', 'traffic_speed', 'traffic_phase', 'traffic_density', 'traffic_lights', 'surfaces'];

/** JSON with object keys sorted, so the same data always compares equal. */
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/**
 * True if b differs from a only in LIVE_FIELDS, in ways that leave the buildings alone. Street
 * trees are the exception: having them at all changes the random draws the props use.
 */
function liveOnly(a, b) {
  const rest = (e) => stable(Object.fromEntries(Object.entries(e).filter(([k]) => !LIVE_FIELDS.includes(k))));
  return rest(a) === rest(b) && !!a.props?.tree?.asset === !!b.props?.tree?.asset;
}

const hash = (s) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7);
const IDENTITY = new THREE.Matrix4();
const isIdentity = (m) => m.equals(IDENTITY);

/** Soft radial falloff used for lamp light pools. */
function poolTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.45)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * The building meshes of one material in all chunks as one draw (WebGPU): a BatchedMesh with a
 * geometry and an instance per chunk. Each render object costs the main thread time in every pass,
 * and a street view had over a hundred of these; now it is one per material.
 * Each chunk is still culled on its own against whatever camera draws it (the view, the reflection
 * probe's faces) and sorted as three sorts them; unlike three's own culling, the short list of
 * chunks to draw is sent to the GPU only when it changed (three sends it for every draw).
 * The chunk meshes stay as they were for destruct-city.js, out of the scene: it reads their quads
 * (their attributes are views of the batch's) and writes their indices, which reach the batch
 * before it is drawn (#sync).
 */
class ChunkBatch extends THREE.BatchedMesh {
  /** True if the meshes can share one batch: indexed, same attributes. */
  static compatible(meshes) {
    const sig = (g) => Object.entries(g.attributes).map(([n, a]) => `${n}:${a.itemSize}:${a.normalized}:${a.array.constructor.name}`).sort().join(',');
    const first = sig(meshes[0].geometry);
    return meshes.every((m) => m.geometry.index && !m.geometry.groups.length && sig(m.geometry) === first);
  }

  constructor(meshes) {
    let nv = 0, ni = 0;
    for (const m of meshes) (nv += m.geometry.attributes.position.count), (ni += m.geometry.index.count);
    super(meshes.length, nv, ni, meshes[0].material);
    this.perObjectFrustumCulled = false; // culled and sorted here (_updateDrawParameters)
    this.sortObjects = false;
    this.castShadow = false;
    this.receiveShadow = true;
    this.renderOrder = meshes[0].renderOrder;
    this.name = `city chunks ${meshes[0].material.name ?? ''}`.trim();
    this.slots = meshes.map((mesh) => {
      const g = mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const geo = this.addGeometry(g);
      const inst = this.addInstance(geo);
      const info = this._geometryInfo[geo];
      return { mesh, geo, inst, index: g.index, version: g.index.version, sphere: g.boundingSphere.clone(), vertexStart: info.vertexStart, indexStart: info.indexStart, z: 0 };
    });
    // The chunk meshes read their vertices from the batch's arrays (no second copy in memory).
    for (const s of this.slots) {
      const g = s.mesh.geometry, n = g.attributes.position.count;
      for (const [name, a] of Object.entries(g.attributes)) {
        const all = this.geometry.attributes[name];
        g.setAttribute(name, new THREE.BufferAttribute(all.array.subarray(s.vertexStart * a.itemSize, (s.vertexStart + n) * a.itemSize), a.itemSize, a.normalized));
      }
    }
    this.list = [];
    this._indirectTexture.image.data.fill(0xffffffff); // nothing sent yet: the first list goes up
    this.computeBoundingSphere(); // (from the chunks' spheres; no box: that would walk every vertex)
  }

  /** destruct-city.js changed a chunk mesh's indices (a building hidden or back): the same in the batch. */
  #sync() {
    const dst = this.geometry.index;
    for (const s of this.slots) {
      const idx = s.mesh.geometry.index;
      if (idx === s.index && idx.version === s.version) continue;
      s.index = idx;
      s.version = idx.version;
      if (idx.count !== this._geometryInfo[s.geo].indexCount) {
        this.setGeometryAt(s.geo, s.mesh.geometry); // (not done by destruct-city.js)
        continue;
      }
      const src = idx.array, d = dst.array, base = s.vertexStart, at = s.indexStart;
      let lo = -1, hi = -1;
      for (let i = 0; i < src.length; i++) {
        const v = src[i] + base;
        if (d[at + i] === v) continue;
        d[at + i] = v;
        if (lo < 0) lo = i;
        hi = i;
      }
      if (lo >= 0) {
        dst.addUpdateRange(at + lo, hi - lo + 1);
        dst.needsUpdate = true;
      }
    }
  }

  onBeforeRender(renderer, scene, camera, geometry, material, group) {
    this.#sync();
    super.onBeforeRender(renderer, scene, camera, geometry, material, group);
  }

  /** Per draw (three calls it with the camera drawing): the chunks in view, near first (far first if transparent). */
  _updateDrawParameters(camera, geometry, material, drawFormat = 'multiDraw') {
    if (camera.isArrayCamera) {
      // (XR: three's own way, which uploads the list every draw)
      this.perObjectFrustumCulled = this.sortObjects = true;
      super._updateDrawParameters(camera, geometry, material, drawFormat);
      this.perObjectFrustumCulled = this.sortObjects = false;
      this.list.length = 0;
      this._indirectTexture.image.data.fill(0xffffffff); // the next own list differs: sent again
      return;
    }
    _bm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(this.matrixWorld);
    _bf.setFromProjectionMatrix(_bm, camera.coordinateSystem, camera.reversedDepth);
    _bm.copy(this.matrixWorld).invert();
    _bc.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_bm);
    _bd.set(0, 0, -1).transformDirection(camera.matrixWorld).transformDirection(_bm);
    const list = this.list, info = this._instanceInfo;
    let n = 0;
    for (const s of this.slots) {
      const ii = info[s.inst];
      if (!ii.visible || !ii.active || !_bf.intersectsSphere(s.sphere)) continue;
      s.z = _bt.subVectors(s.sphere.center, _bc).dot(_bd);
      list[n++] = s;
    }
    list.length = n;
    list.sort(material.transparent ? farFirst : nearFirst);
    const index = geometry.getIndex();
    const bpe = index === null ? 1 : index.array.BYTES_PER_ELEMENT;
    const ids = this._indirectTexture.image.data;
    let changed = false;
    for (let k = 0; k < n; k++) {
      const s = list[k], g = this._geometryInfo[s.geo];
      const start = g.start * bpe;
      if (drawFormat === 'merged') {
        this._mergedDrawStarts[k] = start;
        this._mergedDrawCounts[k] = g.count;
        this._mergedDrawInstanceCounts[k] = 1; // (each chunk has a geometry of its own)
      } else {
        this._multiDrawStarts[k] = start;
        this._multiDrawCounts[k] = g.count;
      }
      if (ids[k] !== s.inst) (ids[k] = s.inst), (changed = true);
    }
    if (changed) this._indirectTexture.needsUpdate = true;
    this._multiDrawCount = n;
    this._mergedDrawCount = drawFormat === 'merged' ? n : 0;
    this._multiDrawBytesPerElement = bpe;
    this._visibilityChanged = false;
  }
}
const _bm = new THREE.Matrix4(), _bf = new THREE.Frustum(), _bc = new THREE.Vector3(), _bd = new THREE.Vector3(), _bt = new THREE.Vector3();
const nearFirst = (a, b) => a.z - b.z;
const farFirst = (a, b) => b.z - a.z;

/**
 * The instanced window detail of a city (frames, sashes, sills, hoods, spandrel panels, cornice
 * brackets): one shape per distinct spec (facade.js detailShape), instances grouped by block. Only
 * blocks within DETAIL_RANGE that the camera sees are drawn; their instances are written again when
 * that set (or the damaged buildings) changes.
 */
class DetailSets {
  constructor() {
    this.types = new Map(); // shape key -> { kind, spec, blocks: Map(block -> { m: number[], keys: string[] }), n }
    this.meshes = [];
    this.shownList = null; // block indices detailed now (the first shownCount)
    this.shownCount = -1;
    this.dirty = true;
    this.drawn = 0;
  }

  /**
   * Instance buffers of a shape sized for `need` copies: grown with room to spare, shrunk when far
   * too big (a new buffer of the right size; the old one is freed).
   */
  #fit(t, need) {
    const cap = t.cap;
    if (need <= cap && (need * 4 >= cap || cap <= DETAIL_MIN_CAP)) return;
    t.cap = Math.min(t.n, Math.max(DETAIL_MIN_CAP, Math.ceil(need * 1.5)));
    if (t.cap === cap) return;
    for (const mesh of t.meshes) {
      const old = mesh.instanceMatrix;
      const next = new THREE.InstancedBufferAttribute(new Float32Array(t.cap * 16), 16);
      next.setUsage(old.usage);
      mesh.instanceMatrix = next;
      old.dispose?.();
    }
  }

  add(kind, spec, x, y, z, ry, key, block) {
    const k = `${kind}|${JSON.stringify(spec)}`;
    let t = this.types.get(k);
    if (!t) this.types.set(k, (t = { kind, spec, blocks: new Map(), n: 0 }));
    let l = t.blocks.get(block);
    if (!l) t.blocks.set(block, (l = { m: [], keys: [] }));
    const c = Math.cos(ry), s = Math.sin(ry);
    // Rotation about y by ry, then the translation (column-major, as Matrix4.elements).
    l.m.push(c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1);
    l.keys.push(key);
    t.n++;
  }

  finish(parent, stoneMaterial, frameMaterial, blockBoxes, hidden) {
    this.parent = parent;
    this.blockBoxes = blockBoxes;
    this.hidden = hidden;
    for (const t of this.types.values()) {
      const shape = detailShape(t.kind, t.spec);
      t.meshes = [];
      // Room for what is drawn now, not for every copy in the city (see #fit): with motion vectors
      // (high, ultra) three copies each instanced mesh's whole matrix buffer every frame.
      t.cap = Math.min(t.n, DETAIL_MIN_CAP);
      for (const [geo, material] of [[shape.frame, frameMaterial], [shape.stone, shape.stone ? stoneMaterial(t.spec) : null]]) {
        if (!geo) continue;
        const mesh = new THREE.InstancedMesh(geo, material, t.cap);
        mesh.count = 0;
        mesh.visible = false;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.userData.windowDetail = true;
        t.meshes.push(mesh);
        this.meshes.push(mesh);
        parent.add(mesh);
      }
      for (const l of t.blocks.values()) l.m = Float32Array.from(l.m);
    }
  }

  /** Every frame: the blocks to detail (near and in view); instances written again when they change. */
  update(cam, frustum) {
    if (!this.blockBoxes) return;
    // The blocks near and in view, compared with the last frame's without building a new list.
    const boxes = this.blockBoxes, shown = (this.shownList ??= new Int32Array(boxes.length + 1));
    let nb = 0, same = true;
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi];
      if (!box || box.distanceToPoint(cam) > DETAIL_RANGE || !frustum.intersectsBox(box)) continue;
      if (same && (nb >= this.shownCount || shown[nb] !== bi)) same = false;
      shown[nb++] = bi;
    }
    if (same && nb === this.shownCount && !this.dirty) return;
    this.shownCount = nb;
    this.dirty = false;
    const blocks = shown.subarray(0, nb);
    let drawn = 0;
    for (const t of this.types.values()) {
      if (!t.meshes[0]) continue;
      let need = 0;
      for (const bi of blocks) need += t.blocks.get(bi)?.keys.length ?? 0;
      this.#fit(t, need);
      let n = 0;
      const out = t.meshes[0].instanceMatrix.array;
      for (const bi of blocks) {
        const l = t.blocks.get(bi);
        if (!l) continue;
        if (!this.hidden.size) {
          out.set(l.m, n * 16);
          n += l.keys.length;
          continue;
        }
        for (let i = 0; i < l.keys.length; i++) {
          if (this.hidden.has(l.keys[i])) continue;
          out.set(l.m.subarray(i * 16, i * 16 + 16), n * 16);
          n++;
        }
      }
      for (const mesh of t.meshes) {
        if (mesh.instanceMatrix.array !== out) mesh.instanceMatrix.array.set(out.subarray(0, n * 16));
        mesh.count = n;
        mesh.visible = n > 0;
        mesh.instanceMatrix.clearUpdateRanges();
        mesh.instanceMatrix.addUpdateRange(0, n * 16);
        mesh.instanceMatrix.needsUpdate = true;
      }
      drawn += n;
    }
    this.drawn = drawn;
  }

  stats() {
    return { shapes: this.types.size, meshes: this.meshes.length, drawn: this.drawn, instances: [...this.types.values()].reduce((s, t) => s + t.n, 0) };
  }

  dispose() {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.meshes = [];
  }
}

/** Many copies of one prop, instanced; only the nearest ones within range are drawn. */
class PropSet {
  /** Distance from a point to the nearest copy (download order, assets.js: props come a little after objects as near). */
  nearestTo(v) {
    let d = Infinity;
    for (const p of this.placements) d = Math.min(d, p.pos.distanceTo(v));
    return d;
  }

  constructor(kind, spec, placements, parent) {
    this.kind = kind;
    this.spec = spec;
    this.placements = placements.map((p) => {
      const o = new THREE.Object3D();
      o.position.set(p.x, p.y, p.z);
      o.rotation.y = p.ry ?? 0;
      o.scale.setScalar((spec.scale ?? 1) * (p.s ?? 1));
      o.updateMatrix();
      return { pos: o.position.clone(), m: o.matrix.clone(), idx: p.idx };
    });
    this.meshes = [];
    this.parent = parent;
    this.disposed = false;
    this.size = null;
    this.rigged = false; // the model has a skeleton (so it could be animated), once loaded
    this.cam = null; // where cull() last looked from
    const capacity = Math.min(this.placements.length, spec.max);
    const kitSize = (parts) => {
      const box = new THREE.Box3();
      for (const p of parts) {
        if (!p.geometry.boundingBox) p.geometry.computeBoundingBox();
        box.union(p.geometry.boundingBox);
      }
      return box.getSize(new THREE.Vector3());
    };
    const ready = spec.asset
      ? loadModelParts(spec.asset, spec.keep, spec.height ?? null, { ...(spec.load ?? {}), near: (v) => this.nearestTo(v) + 40 }).then((m) => ({ parts: m.merged, size: m.size, rigged: m.parts.some((p) => !!p.geometry.attributes.skinIndex) }))
      : spec.parts
        ? Promise.resolve(kitParts(spec.parts)).then((parts) => ({ parts: parts.map((p) => ({ geometry: p.geometry, material: p.material, matrix: null })), size: kitSize(parts), rigged: false }))
        : Promise.resolve({ parts: getPrefab(spec.prefab).map((g) => ({ ...g, matrix: null })), size: null, rigged: false });
    ready.then(({ parts, size, rigged }) => {
      if (this.disposed) return;
      this.size = size;
      this.rigged = rigged;
      for (const part of parts) {
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, capacity);
        mesh.count = 0;
        mesh.visible = false; // until cull() places some
        mesh.castShadow = kind !== 'manhole'; // flat on the ground: its shadow never shows
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.userData.partMatrix = part.matrix && !isIdentity(part.matrix) ? part.matrix : null;
        mesh.userData.propSet = this;
        if (spec.parts) mesh.userData.sharedGeometry = true;
        this.meshes.push(mesh);
        parent.add(mesh);
      }
      // Drawn where the camera looks, shadows cast inside the sun's shadow box (instcull.js).
      this.culler = new CulledInstances(this.meshes, parent, partsSphere(this.meshes), { shadows: kind !== 'manhole', shadowCell: SHADOW_CELL / (spec.scale ?? 1) });
      // Placed right away (a set made by a city refresh replaces one that was on screen).
      if (this.cam) this.cull(this.cam);
    }).catch((err) => console.warn('[city] prop failed to load', spec.asset ?? spec.parts, err));
    this._m = new THREE.Matrix4();
    this.near = []; // placements in range (nearest first, at most spec.max)
    this.culler = null;
  }

  /** Placements drawn now, in instance order of this.meshes (solids.js writes a shoved car there). */
  get visible() {
    return this.culler ? this.culler.shown : this.near;
  }

  /** A placement's matrix changed (a shoved parked car): drawn there. */
  moved(p) {
    this.culler?.moved(p);
  }

  /** Every frame: the placements in range that the camera sees (and, for shadows, the sun). */
  view(camera) {
    this.culler?.update(camera);
  }

  cull(cam) {
    this.cam = cam;
    if (!this.meshes.length) return;
    const range2 = this.spec.range ** 2;
    let near = [];
    for (const p of this.placements) {
      if (p.gone) continue; // broken: destruct-street.js draws what is left of it
      const d2 = (p.pos.x - cam.x) ** 2 + (p.pos.z - cam.z) ** 2;
      if (d2 < range2) near.push([d2, p]);
    }
    if (near.length > this.spec.max) near = near.sort((a, b) => a[0] - b[0]).slice(0, this.spec.max);
    // Unchanged since the last cull (the camera moved little): nothing new to place.
    const same = near.length === this.near.length && near.every(([, p], i) => this.near[i] === p);
    this.near = near.map(([, p]) => p);
    if (!same) this.culler.setCandidates(this.near);
  }

  dispose() {
    this.disposed = true;
    this.culler?.dispose();
    for (const m of this.meshes) {
      this.parent.remove(m);
      m.dispose();
    }
  }
}

export { BUILDING_STYLES, TEXTURE_TONE };
