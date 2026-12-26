// GLB writing with @gltf-transform/core: skinned meshes on the game_engine skeleton.
//
// Bones are plain translations (identity rest rotations, axes = model axes), so refitting the
// skeleton to a new shape only moves bone positions: local translation = head - parent head,
// inverse bind matrix = translate(-head). Every GLB (body and proxies) carries the same joint
// list in the same order with the same inverse bind matrices, so a proxy mesh can be bound to
// the body's skeleton directly.

import { Document, NodeIO } from '@gltf-transform/core';

/**
 * meshes: [{ name, positions: Float32Array, normals?, uvs?, joints: Uint16Array (4/vertex),
 *   weights: Float32Array (4/vertex), indices: Uint32Array, material: {...} }]
 * skeleton: { bones: [{ name, parent, head: [x,y,z] }] } (parents before children)
 * material: { name, color: [r,g,b,a] linear, roughness, metallic, texture?: { data, mime },
 *   normalTexture?: { data, mime }, alphaMode?: 'OPAQUE'|'MASK'|'BLEND', alphaCutoff?, doubleSided? }
 */
export async function writeSkinnedGlb({ meshes, skeleton, extras = {} }) {
  const doc = new Document();
  doc.getRoot().getAsset().generator = 'world tools/characters/build.mjs (MakeHuman CC0 assets)';
  const buffer = doc.createBuffer();
  const scene = doc.createScene('character');
  const acc = (type, array, normalized = false) => {
    const a = doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
    if (normalized) a.setNormalized(true);
    return a;
  };

  // Skeleton
  const nodes = new Map();
  for (const b of skeleton.bones) {
    const parent = b.parent ? skeleton.bones.find((p) => p.name === b.parent) : null;
    const t = parent ? b.head.map((v, k) => v - parent.head[k]) : b.head.slice();
    const n = doc.createNode(b.name).setTranslation(t);
    nodes.set(b.name, n);
    if (parent) nodes.get(parent.name).addChild(n);
    else scene.addChild(n);
  }
  const ibm = new Float32Array(skeleton.bones.length * 16);
  skeleton.bones.forEach((b, i) => {
    const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -b.head[0], -b.head[1], -b.head[2], 1];
    ibm.set(m, i * 16);
  });
  const skin = doc.createSkin('game_engine').setInverseBindMatrices(acc('MAT4', ibm));
  for (const b of skeleton.bones) skin.addJoint(nodes.get(b.name));
  skin.setSkeleton(nodes.get(skeleton.bones[0].name));

  const textures = new Map(); // dedupe by data identity
  const texture = (t, name) => {
    if (!t) return null;
    if (!textures.has(t.data)) textures.set(t.data, doc.createTexture(name).setImage(t.data).setMimeType(t.mime));
    return textures.get(t.data);
  };
  const materials = new Map();
  const material = (m) => {
    if (materials.has(m)) return materials.get(m);
    const mat = doc.createMaterial(m.name)
      .setBaseColorFactor(m.color ?? [1, 1, 1, 1])
      .setRoughnessFactor(m.roughness ?? 0.6)
      .setMetallicFactor(m.metallic ?? 0)
      .setAlphaMode(m.alphaMode ?? 'OPAQUE')
      .setDoubleSided(!!m.doubleSided);
    if (m.alphaMode === 'MASK') mat.setAlphaCutoff(m.alphaCutoff ?? 0.5);
    const bt = texture(m.texture, `${m.name}_color`);
    if (bt) mat.setBaseColorTexture(bt);
    const nt = texture(m.normalTexture, `${m.name}_normal`);
    if (nt) mat.setNormalTexture(nt);
    if (m.extras) mat.setExtras(m.extras);
    materials.set(m, mat);
    return mat;
  };

  for (const m of meshes) {
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', acc('VEC3', m.positions))
      .setAttribute('JOINTS_0', acc('VEC4', m.joints))
      .setAttribute('WEIGHTS_0', acc('VEC4', m.weights))
      .setIndices(acc('SCALAR', m.indices))
      .setMaterial(material(m.material));
    if (m.normals) prim.setAttribute('NORMAL', acc('VEC3', m.normals));
    if (m.uvs) prim.setAttribute('TEXCOORD_0', acc('VEC2', m.uvs));
    const mesh = doc.createMesh(m.name).addPrimitive(prim);
    if (m.extras) mesh.setExtras(m.extras);
    scene.addChild(doc.createNode(m.name).setMesh(mesh).setSkin(skin));
  }
  doc.getRoot().setDefaultScene(scene);
  if (Object.keys(extras).length) scene.setExtras(extras);
  return new NodeIO().writeBinary(doc);
}

/** Smooth vertex normals (area weighted); `weld` maps each vertex to its canonical copy so UV seams stay smooth. */
export function vertexNormals(positions, indices, weld = null) {
  const n = positions.length / 3;
  const acc = new Float64Array(n * 3);
  const c = (i) => (weld ? weld[i] : i);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], d = indices[t + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1 = [positions[b * 3] - ax, positions[b * 3 + 1] - ay, positions[b * 3 + 2] - az];
    const e2 = [positions[d * 3] - ax, positions[d * 3 + 1] - ay, positions[d * 3 + 2] - az];
    const nx = e1[1] * e2[2] - e1[2] * e2[1], ny = e1[2] * e2[0] - e1[0] * e2[2], nz = e1[0] * e2[1] - e1[1] * e2[0];
    for (const v of [a, b, d]) { const k = c(v) * 3; acc[k] += nx; acc[k + 1] += ny; acc[k + 2] += nz; }
  }
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const k = c(i) * 3;
    const l = Math.hypot(acc[k], acc[k + 1], acc[k + 2]);
    if (l > 0) { out[i * 3] = acc[k] / l; out[i * 3 + 1] = acc[k + 1] / l; out[i * 3 + 2] = acc[k + 2] / l; }
    else out[i * 3 + 1] = 1; // unreferenced (hidden helper) vertices
  }
  return out;
}
