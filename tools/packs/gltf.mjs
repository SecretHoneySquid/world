// A small glTF 2.0 reader for measuring models in Node (no textures, no GPU): bounds with node
// transforms and skinning applied, triangle count, animation names, skeleton, top-level nodes.
// Used by import.mjs. Compressed geometry (Draco, meshopt) falls back to the accessor bounds.

import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

const READ = { 5120: ['getInt8', 1, 1 / 127], 5121: ['getUint8', 1, 1 / 255], 5122: ['getInt16', 2, 1 / 32767], 5123: ['getUint16', 2, 1 / 65535], 5125: ['getUint32', 4, 1], 5126: ['getFloat32', 4, 1] };
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** { json, buffer(i), bytes } of a .glb or .gltf file; `bytes` counts the files a browser would fetch. */
export function readGltf(file) {
  const data = fs.readFileSync(file);
  const dir = path.dirname(file);
  let json, glbBin = null;
  if (data.length > 20 && data.readUInt32LE(0) === 0x46546c67) {
    const jsonLen = data.readUInt32LE(12);
    json = JSON.parse(data.subarray(20, 20 + jsonLen).toString());
    const at = 20 + jsonLen;
    if (data.length >= at + 8 && data.readUInt32LE(at + 4) === 0x004e4942) glbBin = data.subarray(at + 8, at + 8 + data.readUInt32LE(at));
  } else json = JSON.parse(data.toString());
  let bytes = data.length;
  const missing = [];
  const external = (uri) => {
    if (!uri || uri.startsWith('data:')) return null;
    const p = path.resolve(dir, decodeURIComponent(uri));
    try {
      bytes += fs.statSync(p).size;
      return p;
    } catch {
      missing.push(uri);
      return null;
    }
  };
  const bufferFiles = (json.buffers ?? []).map((b) => external(b.uri));
  for (const img of json.images ?? []) external(img.uri);
  const cache = new Map();
  const buffer = (i) => {
    if (cache.has(i)) return cache.get(i);
    const b = json.buffers?.[i];
    let out = null;
    if (b?.uri?.startsWith('data:')) out = Buffer.from(b.uri.slice(b.uri.indexOf(',') + 1), 'base64');
    else if (b?.uri) out = bufferFiles[i] ? fs.readFileSync(bufferFiles[i]) : null;
    else if (b && i === 0) out = glbBin;
    cache.set(i, out);
    return out;
  };
  return { json, buffer, bytes, missing };
}

/** Reads accessor `i`: { count, width, get(index, component) }, or null if its data cannot be read here. */
function accessor(g, i) {
  const a = g.json.accessors?.[i];
  if (!a || a.bufferView === undefined || a.sparse || !READ[a.componentType]) return null;
  const bv = g.json.bufferViews[a.bufferView];
  if (!bv || bv.extensions?.EXT_meshopt_compression) return null;
  const buf = g.buffer(bv.buffer);
  if (!buf) return null;
  const [fn, size, norm] = READ[a.componentType];
  const width = WIDTH[a.type] ?? 1;
  const stride = bv.byteStride || size * width;
  const base = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
  if (base + (a.count - 1) * stride + size * width > buf.length) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const k = a.normalized ? norm : 1;
  return { count: a.count, width, get: (n, c) => view[fn](base + n * stride + c * size, true) * k };
}

const localMatrix = (n) => {
  const m = new THREE.Matrix4();
  if (n.matrix) return m.fromArray(n.matrix);
  return m.compose(new THREE.Vector3(...(n.translation ?? [0, 0, 0])), new THREE.Quaternion(...(n.rotation ?? [0, 0, 0, 1])), new THREE.Vector3(...(n.scale ?? [1, 1, 1])));
};

/**
 * Measures a model file. Returns {
 *   box: THREE.Box3 (rest pose, world), triangles, clips: [names], skinned, joints: [names],
 *   nodeNames: [every node name], bytes, missing: [files the model refers to that are absent],
 *   top: [{ name, box, triangles }]  the named top-level nodes that hold meshes (below any
 *        single wrapper node), for files that pack several models side by side,
 * }.
 */
export function measure(file) {
  const g = readGltf(file);
  const { json } = g;
  const nodes = json.nodes ?? [];
  const parent = new Array(nodes.length).fill(-1);
  nodes.forEach((n, i) => (n.children ?? []).forEach((c) => (parent[c] = i)));
  let roots = json.scenes?.[json.scene ?? 0]?.nodes ?? nodes.map((_, i) => i).filter((i) => parent[i] < 0);
  const world = new Array(nodes.length).fill(null);
  const order = []; // depth-first, as a loader walks the scene
  const walk = (i, pm) => {
    if (world[i] || !nodes[i]) return;
    world[i] = pm.clone().multiply(localMatrix(nodes[i]));
    order.push(i);
    for (const c of nodes[i].children ?? []) walk(c, world[i]);
  };
  for (const r of roots) walk(r, new THREE.Matrix4());

  // Bounds and triangles of each node's own mesh.
  const own = new Map(); // node -> { box, triangles }
  const v = new THREE.Vector3(), t = new THREE.Vector3(), m4 = new THREE.Matrix4();
  for (const i of order) {
    const n = nodes[i];
    const mesh = json.meshes?.[n.mesh];
    if (!mesh) continue;
    const box = new THREE.Box3();
    let triangles = 0;
    const skin = json.skins?.[n.skin];
    let jointMats = null;
    if (skin) {
      const ibm = accessor(g, skin.inverseBindMatrices);
      jointMats = skin.joints.map((j, k) => {
        const m = (world[j] ?? new THREE.Matrix4()).clone();
        if (ibm) m.multiply(m4.fromArray(Array.from({ length: 16 }, (_, c) => ibm.get(k, c))));
        return m;
      });
    }
    for (const prim of mesh.primitives ?? []) {
      const pa = json.accessors?.[prim.attributes?.POSITION];
      if (!pa) continue;
      const mode = prim.mode ?? 4;
      const count = json.accessors?.[prim.indices]?.count ?? pa.count;
      triangles += mode === 4 ? Math.floor(count / 3) : mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0;
      const pos = accessor(g, prim.attributes.POSITION);
      const ji = jointMats ? accessor(g, prim.attributes.JOINTS_0) : null;
      const wi = jointMats ? accessor(g, prim.attributes.WEIGHTS_0) : null;
      if (!pos) {
        // Compressed or missing data: the corners of the declared bounds.
        if (!pa.min || !pa.max) continue;
        for (let c = 0; c < 8; c++) box.expandByPoint(v.set(c & 1 ? pa.max[0] : pa.min[0], c & 2 ? pa.max[1] : pa.min[1], c & 4 ? pa.max[2] : pa.min[2]).applyMatrix4(world[i]));
        continue;
      }
      for (let k = 0; k < pos.count; k++) {
        v.set(pos.get(k, 0), pos.get(k, 1), pos.get(k, 2));
        if (ji && wi) {
          // Skinned vertices follow their joints, not the mesh node.
          let sum = 0, x = 0, y = 0, z = 0;
          for (let c = 0; c < 4; c++) {
            const w = wi.get(k, c);
            const jm = jointMats[ji.get(k, c)];
            if (!(w > 0) || !jm) continue;
            t.copy(v).applyMatrix4(jm);
            x += t.x * w, y += t.y * w, z += t.z * w, sum += w;
          }
          if (sum > 0) {
            box.expandByPoint(t.set(x / sum, y / sum, z / sum));
            continue;
          }
        }
        box.expandByPoint(v.applyMatrix4(world[i]));
      }
    }
    if (!box.isEmpty() || triangles) own.set(i, { box, triangles });
  }

  const subtree = (i) => {
    const box = new THREE.Box3();
    let triangles = 0;
    const add = (k) => {
      const o = own.get(k);
      if (o) {
        if (!o.box.isEmpty()) box.union(o.box);
        triangles += o.triangles;
      }
      for (const c of nodes[k]?.children ?? []) add(c);
    };
    add(i);
    return { box, triangles };
  };

  const box = new THREE.Box3();
  let triangles = 0;
  for (const o of own.values()) {
    if (!o.box.isEmpty()) box.union(o.box);
    triangles += o.triangles;
  }

  // Top-level nodes: step through wrappers (a single root without a mesh of its own).
  roots = roots.filter((i) => nodes[i]);
  for (let depth = 0; depth < 8 && roots.length === 1 && nodes[roots[0]].mesh === undefined && (nodes[roots[0]].children ?? []).length; depth++) roots = nodes[roots[0]].children;
  const top = [];
  for (const i of roots) {
    const name = nodes[i].name;
    if (typeof name !== 'string' || !name) continue;
    const s = subtree(i);
    if (!s.triangles || s.box.isEmpty()) continue;
    top.push({ name, index: i, ...s });
  }

  const skinned = (json.skins ?? []).length > 0 && order.some((i) => nodes[i].skin !== undefined && nodes[i].mesh !== undefined);
  return {
    box,
    triangles,
    clips: (json.animations ?? []).map((a, i) => (typeof a.name === 'string' && a.name ? a.name : `animation_${i}`)),
    skinned,
    joints: [...new Set((json.skins ?? []).flatMap((s) => s.joints ?? []))].map((j) => nodes[j]?.name ?? ''),
    nodeNames: order.map((i) => nodes[i].name ?? ''),
    top,
    bytes: g.bytes,
    missing: g.missing,
    required: json.extensionsRequired ?? [],
  };
}
