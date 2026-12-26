// Fewer draw calls for things that stand still. Every mesh is a draw call in every pass (the scene,
// its shadow, the ambient-occlusion normals on WebGL), and each costs CPU time whatever its size: a
// part-built bookshelf of 28 boxes is 56 draws or more, a downloaded car model can have 200 meshes.
//
// The meshes of such a thing that never move on their own are drawn as one merged mesh per look
// (userData.mergedParts): meshes whose materials differ only in color share one, the color carried
// per vertex. The originals stay where they were, for everything that reads the model (physics
// hulls, bounds, focus mode, interactions, held items), but go to NO_DRAW, a layer no camera draws:
// the picture is the same, drawn in a few calls.
//
// Left alone: whatever moves or changes by itself (door leaves, levers, a mover's moving parts, parts
// with an animation, skinned and morphing meshes, models with clips), see-through parts (their draw
// order among themselves matters), crafts, mounts and held tools.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const NO_DRAW = 30;

/** Part indices of a part-built thing that move or are handled one by one (interact.js). */
function liveParts(e) {
  const i = e.interact, out = new Set();
  if (!i) return out;
  for (const k of i.parts ?? []) out.add(k);
  for (const m of i.motions ?? []) for (const k of m.parts ?? []) out.add(k);
  // A switch without listed parts throws every part but the first (interact.js #lever).
  if (i.type === 'switch' && !i.parts?.length) for (let k = 1; k < (e.parts?.length ?? 0); k++) out.add(k);
  return out;
}

/** Whether an entity's model may be merged at all. */
export function mergeable(e) {
  const t = e.interact?.type;
  if (e.tool || e.interact?.control || t === 'mount') return false;
  // A library model's door, mover or lever is found by its node names (interact.js): those stay as
  // they are. (A car's wheels are found by vehicles.js, which un-merges it while it cuts them out.)
  if (e.asset && (t === 'door' || t === 'mover' || t === 'switch')) return false;
  return true;
}

// ---- what a mesh draws with ----------------------------------------------------------------

const MAPS = ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'lightMap', 'alphaMap', 'bumpMap', 'displacementMap', 'specularMap', 'specularColorMap', 'specularIntensityMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap'];

/**
 * Vertex attributes of its own a material reads, by what made it: car-paint.js's car materials
 * read pbr (merged untextured parts) and carPos (whole-car textured bodies).
 */
const ownAttributes = (m) => (m.userData?.carRole ? CAR_ATTRIBUTES : null);
const CAR_ATTRIBUTES = ['pbr', 'carPos'];

/**
 * The attributes the material draws with (each is a vertex buffer of its own once merged, and
 * WebGPU allows 8): position, normal, tangent, the uv channels its maps read, color if it uses it,
 * and the material's own (ownAttributes).
 */
function drawnAttributes(g, m) {
  const out = ['position'];
  for (const n of ['normal', 'tangent']) if (g.attributes[n]) out.push(n);
  if (m.vertexColors && g.attributes.color) out.push('color');
  for (const n of ownAttributes(m) ?? []) if (g.attributes[n]) out.push(n);
  for (const k of MAPS) {
    const c = m[k]?.channel;
    if (c === undefined) continue;
    const n = c === 0 ? 'uv' : `uv${c}`;
    if (g.attributes[n] && !out.includes(n)) out.push(n);
  }
  return out;
}
const attrKey = (g, names) => names.map((n) => { const a = g.attributes[n]; return `${n}:${a.array.constructor.name}:${a.itemSize}:${a.normalized}`; }).join(',');
const wholeRange = (g) => g.drawRange.start === 0 && g.drawRange.count >= (g.index ? g.index.count : g.attributes.position.count);

/**
 * A material's look as text: its type and every setting but its name, and but its color when
 * `withoutColor` (vertex colors carry it then). Null for what cannot be compared (node materials).
 */
const looks = new WeakMap();
function lookOf(m, withoutColor) {
  const kind = withoutColor ? 'nc' : 'c';
  const known = looks.get(m);
  if (known && known.version === m.version && known[kind] !== undefined) return known[kind];
  let look = [m.type];
  for (const k of Object.keys(m).sort()) {
    if (k.startsWith('_') || k === 'uuid' || k === 'id' || k === 'name' || k === 'userData' || k === 'version' || (withoutColor && k === 'color')) continue;
    const v = m[k];
    if (v === null || v === undefined) continue;
    if (typeof v !== 'object' && typeof v !== 'function') look.push(`${k}:${v}`);
    else if (v.isColor) look.push(`${k}:${v.r.toFixed(5)},${v.g.toFixed(5)},${v.b.toFixed(5)}`);
    else if (v.isTexture) look.push(`${k}:${v.uuid}`);
    else if (v.isVector2 || v.isVector3 || v.isVector4 || v.isEuler || v.isMatrix3) look.push(`${k}:${v.toArray().join(',')}`);
    else if (Array.isArray(v) && v.every((x) => typeof x !== 'object')) look.push(`${k}:${v.join(',')}`);
    else if (k === 'defines' && Object.values(v).every((x) => typeof x !== 'object')) look.push(`${k}:${JSON.stringify(v)}`);
    else {
      look = null; // shader patches, uniforms, nodes: only the same material object is the same look
      break;
    }
  }
  const value = look && look.join('|');
  const entry = known && known.version === m.version ? known : { version: m.version };
  entry[kind] = value;
  looks.set(m, entry);
  return value;
}
/** Materials whose color may travel per vertex: three.js' own lit or basic materials without vertex colors. */
const tintable = (m) => (m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshBasicMaterial) && !m.vertexColors && !!m.color && !m.isNodeMaterial;

/** The white, vertex-colored twin of a material (shared per look). */
const vcMaterials = new Map();
function vcMaterial(m, look) {
  let vc = vcMaterials.get(look);
  if (!vc) {
    vc = m.clone();
    vc.color.setRGB(1, 1, 1);
    vc.vertexColors = true;
    vc.name = `${m.name || m.type} (merged)`;
    vcMaterials.set(look, vc);
  }
  return vc;
}

// ---- merging --------------------------------------------------------------------------------

const shared = new Map(); // cacheKey|layout -> { key, geometries: Map(group key -> geometry), users }

/**
 * Merges the still meshes under `container` by look, into meshes added to `container`. `skip`
 * (direct children of container) are left alone. Returns a function that undoes it (originals
 * drawn again, merged geometry freed), or null when there was nothing worth merging. Copies of one
 * library model (same cacheKey, same layout) share their merged geometry.
 */
export function mergeStill(container, { skip = null, cacheKey = null } = {}) {
  container.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(container.matrixWorld).invert();
  const groups = new Map();
  const M = new THREE.Matrix4();
  const visit = (o) => {
    if (!o.visible) return;
    if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !o.isBatchedMesh && o.layers.isEnabled(0) && !o.userData.mergedParts && !o.userData.anim && o.geometry?.attributes?.position && !o.geometry.morphAttributes?.position?.length && wholeRange(o.geometry)) {
      const m = o.material;
      if (m && !Array.isArray(m) && !m.transparent && m.visible !== false) {
        const tint = tintable(m);
        const look = lookOf(m, tint) ?? m.uuid;
        const key = `${tint ? 'vc|' : ''}${look}|${o.castShadow}|${o.receiveShadow}|${o.renderOrder}|${!!o.geometry.index}|${attrKey(o.geometry, drawnAttributes(o.geometry, m))}`;
        let list = groups.get(key);
        if (!list) groups.set(key, (list = []));
        list.push(o);
      }
    }
    for (const c of o.children) visit(c);
  };
  for (const c of container.children) if (!skip?.has(c)) visit(c);

  const worth = [...groups].filter(([, list]) => list.length >= 2);
  if (!worth.length) return null;
  let entry = null;
  if (cacheKey) {
    const layout = worth.map(([k, list]) => `${k}:${list.map((o) => `${o.geometry.uuid}@${M.multiplyMatrices(inv, o.matrixWorld).elements.map((x) => x.toFixed(4)).join(',')}`).join('/')}`).join(';');
    const key = `${cacheKey}|${layout}`;
    entry = shared.get(key);
    if (!entry) shared.set(key, (entry = { key, geometries: new Map(), users: 0 }));
    entry.users++;
  }
  const made = [];
  for (const [groupKey, list] of worth) {
    // Vertex colors only where the colors differ.
    const first = list[0];
    const tint = groupKey.startsWith('vc|') && list.some((o) => !o.material.color.equals(first.material.color));
    let geometry = entry?.geometries.get(groupKey) ?? null;
    if (!geometry) {
      geometry = build(list, inv, M, tint);
      if (!geometry) continue;
      entry?.geometries.set(groupKey, geometry);
    }
    const mesh = new THREE.Mesh(geometry, tint ? vcMaterial(first.material, groupKey) : first.material);
    mesh.name = 'merged';
    mesh.castShadow = first.castShadow;
    mesh.receiveShadow = first.receiveShadow;
    mesh.renderOrder = first.renderOrder;
    mesh.userData.mergedParts = true; // (a flag: userData is copied as JSON when a model is cloned)
    mesh.matrixAutoUpdate = false;
    container.add(mesh);
    // The originals are not drawn and do not move: their own matrices need no update every frame.
    const auto = list.map((o) => o.matrixAutoUpdate);
    for (const o of list) {
      o.layers.set(NO_DRAW);
      o.updateMatrix();
      o.matrixAutoUpdate = false;
    }
    made.push({ mesh, list, auto });
  }
  if (!made.length) {
    release(entry);
    return null;
  }
  return () => {
    for (const { mesh, list, auto } of made) {
      list.forEach((o, i) => {
        o.layers.set(0);
        o.matrixAutoUpdate = auto[i];
      });
      mesh.removeFromParent();
      if (!entry) mesh.geometry.dispose();
    }
    made.length = 0;
    release(entry);
    entry = null;
  };
}

function release(entry) {
  if (!entry || --entry.users > 0) return;
  for (const g of entry.geometries.values()) g.dispose();
  shared.delete(entry.key);
}

/** One merged geometry, in the frame of inv's object (indexed if the meshes are). */
function build(list, inv, M, tint) {
  const geos = list.map((o) => {
    // Own copies of what draws: the attributes the material uses and the index, without groups.
    const src = o.geometry;
    const g = new THREE.BufferGeometry();
    for (const name of drawnAttributes(src, o.material)) g.setAttribute(name, plain(src.attributes[name]));
    if (src.index) g.setIndex(src.index.clone());
    if (tint) {
      // The material's color (linear, as the shader multiplies it) on every vertex.
      const c = o.material.color, n = src.attributes.position.count, rgb = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) (rgb[i * 3] = c.r), (rgb[i * 3 + 1] = c.g), (rgb[i * 3 + 2] = c.b);
      g.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
    }
    M.multiplyMatrices(inv, o.matrixWorld);
    g.applyMatrix4(M);
    if (M.determinant() < 0) flipWinding(g); // mirrored: its faces keep facing out without the mirroring transform
    return g;
  });
  const geometry = mergeGeometries(geos);
  for (const g of geos) g.dispose();
  geometry?.computeBoundingSphere();
  return geometry;
}

/** Reverses the winding of every triangle. */
function flipWinding(g) {
  if (g.index) {
    const a = g.index.array;
    for (let i = 0; i + 2 < a.length; i += 3) {
      const t = a[i + 1];
      a[i + 1] = a[i + 2];
      a[i + 2] = t;
    }
    return;
  }
  for (const attr of Object.values(g.attributes)) {
    const a = attr.array, s = attr.itemSize;
    for (let i = 0; i + 3 * s <= a.length; i += 3 * s) {
      for (let k = 0; k < s; k++) {
        const t = a[i + s + k];
        a[i + s + k] = a[i + 2 * s + k];
        a[i + 2 * s + k] = t;
      }
    }
  }
}

/** A copy of an attribute, not interleaved. */
function plain(a) {
  if (!a.isInterleavedBufferAttribute) return a.clone();
  const out = new a.array.constructor(a.count * a.itemSize);
  for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
  return new THREE.BufferAttribute(out, a.itemSize, a.normalized);
}

/**
 * A part-built object (entities.js #object): its parts are the model's first children, in the
 * order of e.parts. The ones that move or glow on their own stay separate.
 */
export function mergeParts(model, e) {
  // (a part-built vehicle has its wheels found among its parts by vehicles.js: left as it is)
  if (!mergeable(e) || !e.parts?.length || e.interact?.type === 'vehicle') return null;
  const live = liveParts(e);
  const skip = new Set();
  model.children.forEach((c, k) => live.has(k) && skip.add(c));
  return mergeStill(model, { skip });
}

/** Whether a loaded library model is still: no clips, skeletons or morphs. */
export function stillModel(inst) {
  if (inst.clips?.length || inst.apply || inst.mixer) return false;
  let rigged = false;
  inst.root.traverse((o) => (o.isSkinnedMesh || o.isBone || o.morphTargetInfluences?.length) && (rigged = true));
  return !rigged;
}

/**
 * WebGPU allows 8 vertex buffers per draw, one per attribute unless attributes share an interleaved
 * buffer. Some downloaded models carry more (several uv channels, tangents, skinning): their
 * pipeline was refused, and with it the whole frame's scene pass. Their float attributes other than
 * position are packed into one interleaved buffer (same data, same attributes, fewer buffers).
 */
export function fitVertexBuffers(root) {
  const done = new WeakSet();
  root.traverse((o) => {
    const g = o.geometry;
    if (!o.isMesh || !g?.attributes || done.has(g)) return;
    done.add(g);
    const attrs = Object.entries(g.attributes);
    const buffers = new Set(attrs.map(([, a]) => (a.isInterleavedBufferAttribute ? a.data : a)));
    if (buffers.size <= 8) return;
    const pack = attrs.filter(([n, a]) => n !== 'position' && !a.isInterleavedBufferAttribute && a.array instanceof Float32Array && !a.normalized && a.itemSize <= 4);
    if (pack.length < 2) return;
    const count = g.attributes.position.count;
    const stride = pack.reduce((s, [, a]) => s + a.itemSize, 0);
    const data = new Float32Array(count * stride);
    let offset = 0;
    const ib = new THREE.InterleavedBuffer(data, stride);
    for (const [name, a] of pack) {
      for (let i = 0; i < count; i++) for (let k = 0; k < a.itemSize; k++) data[i * stride + offset + k] = a.array[i * a.itemSize + k];
      g.setAttribute(name, new THREE.InterleavedBufferAttribute(ib, a.itemSize, offset, false));
      offset += a.itemSize;
    }
  });
}
