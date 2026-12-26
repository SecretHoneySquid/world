// Low-poly prefab models built from primitives. Each prefab is a list of
// { geometry, material } groups (parts with the same material are merged),
// which works both for single objects and for instanced scatters.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './noise.js';

const materialCache = new Map();
export function material({ color = '#cccccc', emissive = null, emissiveIntensity = 1, roughness = 0.85, metalness = 0, opacity = 1 } = {}) {
  const key = [color, emissive, emissiveIntensity, roughness, metalness, opacity].join('|');
  let m = materialCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      color,
      emissive: emissive ?? '#000000',
      emissiveIntensity: emissive ? emissiveIntensity : 0,
      roughness,
      metalness,
      flatShading: true,
      transparent: opacity < 1,
      opacity,
    });
    materialCache.set(key, m);
  }
  return m;
}

// ---- primitive helpers (all return non-indexed geometry, origin at base) ----

const prep = (g) => (g.index ? g.toNonIndexed() : g);
function at(g, x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  g.scale(sx, sy, sz);
  g.rotateX(rx);
  g.rotateY(ry);
  g.rotateZ(rz);
  g.translate(x, y, z);
  return prep(g);
}
const cyl = (rTop, rBot, h, seg = 7) => new THREE.CylinderGeometry(rTop, rBot, h, seg);
const cone = (r, h, seg = 7) => new THREE.ConeGeometry(r, h, seg);
const ico = (r, d = 0) => new THREE.IcosahedronGeometry(r, d);
const dode = (r) => new THREE.DodecahedronGeometry(r, 0);
const box = (x, y, z) => new THREE.BoxGeometry(x, y, z);
const oct = (r) => new THREE.OctahedronGeometry(r, 0);

// Each builder returns [{ geos: [...], mat: {...} }, ...]
const BUILDERS = {
  pine_tree: () => [
    { mat: { color: '#5b3a24' }, geos: [at(cyl(0.18, 0.3, 2.6), 0, 1.3, 0)] },
    { mat: { color: '#2f5d34' }, geos: [at(cone(2.6, 4), 0, 3.6, 0), at(cone(2.0, 3.4), 0, 5.4, 0, 0, 0.4), at(cone(1.3, 2.8), 0, 7.0, 0, 0, 0.8)] },
  ],
  oak_tree: () => [
    { mat: { color: '#6b4a2f' }, geos: [at(cyl(0.3, 0.5, 3.6), 0, 1.8, 0)] },
    { mat: { color: '#4f8a3a' }, geos: [at(ico(2.8), 0, 5.6, 0), at(ico(2.1), 1.7, 4.9, 0.6), at(ico(1.9), -1.4, 5.0, -0.9)] },
  ],
  birch_tree: () => [
    { mat: { color: '#e8e4da' }, geos: [at(cyl(0.14, 0.22, 6.5), 0, 3.25, 0)] },
    { mat: { color: '#8dbf4a' }, geos: [at(ico(1.8), 0, 6.8, 0, 0, 0, 0, 1, 1.5, 1), at(ico(1.2), 0.6, 5.2, 0.3)] },
  ],
  palm_tree: () => {
    const trunk = [];
    let x = 0, y = 0, tilt = 0;
    for (let i = 0; i < 6; i++) {
      tilt += 0.07;
      const h = 1.3;
      trunk.push(at(cyl(0.2, 0.26, h, 6), x + Math.sin(tilt) * h * 0.5, y + h / 2, 0, 0, 0, -tilt));
      x += Math.sin(tilt) * h;
      y += Math.cos(tilt) * h * 0.98;
    }
    const fronds = [];
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      const g = box(3.6, 0.08, 0.7);
      g.translate(1.8, 0, 0);
      g.rotateZ(-0.45);
      g.rotateY(a);
      g.translate(x, y, 0);
      fronds.push(prep(g));
    }
    return [
      { mat: { color: '#8a6a45' }, geos: trunk },
      { mat: { color: '#3f9a3f' }, geos: fronds },
      { mat: { color: '#5a3d22' }, geos: [at(ico(0.25), x + 0.3, y - 0.3, 0.2), at(ico(0.25), x - 0.25, y - 0.35, -0.2)] },
    ];
  },
  dead_tree: () => [
    { mat: { color: '#5a4a3a' }, geos: [
      at(cyl(0.12, 0.35, 5), 0, 2.5, 0),
      at(cyl(0.05, 0.12, 2), 0.7, 3.6, 0, 0, 0, -0.9),
      at(cyl(0.05, 0.1, 1.6), -0.5, 4.2, 0.2, 0.2, 0, 0.8),
    ] },
  ],
  bush: () => [{ mat: { color: '#3f7a35' }, geos: [at(ico(1), 0, 0.55, 0, 0, 0, 0, 1.3, 0.8, 1.3), at(ico(0.7), 0.7, 0.45, 0.3)] }],
  rock: () => [{ mat: { color: '#7d7a74', roughness: 0.95 }, geos: [at(dode(1), 0, 0.3, 0, 0.3, 0.5, 0.1, 1.2, 0.7, 1)] }],
  boulder: () => [{ mat: { color: '#8a857d', roughness: 0.95 }, geos: [at(dode(2.5), 0, 1.2, 0, 0.2, 0.3, 0.4, 1.1, 0.8, 1)] }],
  grass: () => [{ mat: { color: '#6fae3f' }, geos: [
    at(cone(0.08, 0.8, 3), 0, 0.4, 0, 0.1, 0, 0.15),
    at(cone(0.07, 0.65, 3), 0.12, 0.32, 0.05, -0.15, 0, -0.2),
    at(cone(0.07, 0.7, 3), -0.1, 0.35, -0.08, 0.2, 0, 0.05),
  ] }],
  flower: (tint) => [
    { mat: { color: '#3f8a35' }, geos: [at(cyl(0.02, 0.03, 0.55, 4), 0, 0.27, 0)] },
    { mat: { color: tint ?? '#ff6b9a', roughness: 0.6 }, geos: [at(ico(0.13), 0, 0.58, 0, 0, 0, 0, 1, 0.6, 1)] },
  ],
  mushroom: (tint) => [
    { mat: { color: '#f1e9d8' }, geos: [at(cyl(0.1, 0.13, 0.4, 6), 0, 0.2, 0)] },
    { mat: { color: tint ?? '#d6332e' }, geos: [at(new THREE.SphereGeometry(0.35, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0.38, 0)] },
  ],
  cactus: () => [{ mat: { color: '#3f8a4a' }, geos: [
    at(cyl(0.32, 0.36, 3.2, 8), 0, 1.6, 0),
    at(cyl(0.18, 0.18, 0.7, 6), 0.55, 1.4, 0, 0, 0, Math.PI / 2),
    at(cyl(0.18, 0.18, 1.0, 6), 0.85, 1.9, 0),
    at(cyl(0.16, 0.16, 0.6, 6), -0.5, 1.9, 0, 0, 0, Math.PI / 2),
    at(cyl(0.16, 0.16, 0.8, 6), -0.75, 2.3, 0),
  ] }],
  crystal: (tint) => [{ mat: { color: tint ?? '#7fe7ff', emissive: tint ?? '#7fe7ff', emissiveIntensity: 1.4, roughness: 0.2, metalness: 0.1 }, geos: [
    at(oct(1), 0, 1.6, 0, 0, 0, 0, 0.5, 2, 0.5),
    at(oct(0.6), 0.6, 0.8, 0.2, 0, 0, -0.5, 0.5, 1.6, 0.5),
    at(oct(0.5), -0.5, 0.6, -0.3, 0.3, 0, 0.6, 0.5, 1.5, 0.5),
  ] }],
  house: (tint) => [
    { mat: { color: tint ?? '#c9a27a' }, geos: [at(box(6, 4, 5), 0, 2, 0)] },
    { mat: { color: '#8a3b2e' }, geos: [at(cone(4.7, 3, 4), 0, 5.5, 0, 0, Math.PI / 4, 0, 1, 1, 0.85), at(box(0.8, 2, 0.8), 1.8, 6, -0.8)] },
    { mat: { color: '#5a3a22' }, geos: [at(box(1.2, 2.2, 0.12), 0, 1.1, 2.52)] },
    { mat: { color: '#ffd27a', emissive: '#ffb44a', emissiveIntensity: 1.2 }, geos: [at(box(1, 1, 0.1), -1.9, 2.4, 2.52), at(box(1, 1, 0.1), 1.9, 2.4, 2.52), at(box(0.1, 1, 1), 3.02, 2.4, 0)] },
  ],
  tower: (tint) => [
    { mat: { color: tint ?? '#9a958c', roughness: 0.95 }, geos: [at(cyl(2.3, 2.6, 14, 10), 0, 7, 0)] },
    { mat: { color: '#5a2e2e' }, geos: [at(cone(3.2, 5, 10), 0, 16.5, 0)] },
    { mat: { color: '#ffd27a', emissive: '#ffb44a', emissiveIntensity: 1.2 }, geos: [at(box(0.8, 1.4, 0.1), 0, 10, 2.45), at(box(0.8, 1.4, 0.1), 0, 5, 2.55)] },
  ],
  lamp_post: (tint) => [
    { mat: { color: '#2b2b2b', metalness: 0.6, roughness: 0.4 }, geos: [at(cyl(0.07, 0.1, 3.6, 6), 0, 1.8, 0), at(cyl(0.18, 0.18, 0.1, 6), 0, 3.6, 0)] },
    { mat: { color: tint ?? '#ffdca0', emissive: tint ?? '#ffdca0', emissiveIntensity: 3 }, geos: [at(ico(0.25, 1), 0, 3.85, 0)] },
  ],
  campfire: () => {
    const logs = [0, 1, 2, 3].map((i) => at(cyl(0.11, 0.11, 1.4, 6), 0, 0.15, 0, Math.PI / 2 - 0.35, (i * Math.PI) / 2, 0));
    const stones = [...Array(8)].map((_, i) => {
      const a = (i / 8) * Math.PI * 2;
      return at(dode(0.18), Math.cos(a) * 0.85, 0.1, Math.sin(a) * 0.85);
    });
    return [
      { mat: { color: '#5b3a24' }, geos: logs },
      { mat: { color: '#6f6a64' }, geos: stones },
      { mat: { color: '#ff7a1a', emissive: '#ff6a00', emissiveIntensity: 4 }, geos: [at(cone(0.35, 1.1, 5), 0, 0.65, 0)] },
      { mat: { color: '#ffd24a', emissive: '#ffcc33', emissiveIntensity: 5 }, geos: [at(cone(0.18, 0.7, 5), 0.05, 0.5, 0.05)] },
    ];
  },
  fence: (tint) => [{ mat: { color: tint ?? '#8a6a45' }, geos: [
    at(box(0.15, 1.2, 0.15), -1.9, 0.6, 0), at(box(0.15, 1.2, 0.15), 1.9, 0.6, 0),
    at(box(4, 0.12, 0.08), 0, 0.9, 0), at(box(4, 0.12, 0.08), 0, 0.45, 0),
  ] }],
  tent: (tint) => [
    { mat: { color: tint ?? '#d9822b' }, geos: [at(cone(2, 2.2, 4), 0, 1.1, 0, 0, Math.PI / 4, 0, 1, 1, 1.3)] },
    { mat: { color: '#3a2a1a' }, geos: [at(box(0.7, 1.1, 0.05), 0, 0.55, 1.42)] },
  ],
  cloud: (tint) => {
    const rand = mulberry32(5);
    const geos = [];
    for (let i = 0; i < 7; i++) {
      geos.push(at(ico(1 + rand() * 0.8, 1), (rand() - 0.5) * 4.5, 0.5 + rand() * 0.6, (rand() - 0.5) * 2, 0, 0, 0, 1, 0.75, 1));
    }
    return [{ mat: { color: tint ?? '#ffffff', emissive: tint ?? '#ffffff', emissiveIntensity: 0.25, roughness: 1 }, geos }];
  },
};

const prefabCache = new Map();

/** Returns [{ geometry, material }] for a prefab (cached by name + tint). */
export function getPrefab(name, tint = null) {
  const key = `${name}|${tint ?? ''}`;
  let groups = prefabCache.get(key);
  if (!groups) {
    const build = BUILDERS[name] ?? BUILDERS.rock;
    groups = build(tint).map(({ geos, mat }) => {
      const geometry = mergeGeometries(geos.map(stripUv));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      return { geometry, material: material(mat) };
    });
    prefabCache.set(key, groups);
  }
  return groups;
}

// Merging requires identical attribute sets; prefabs only need position + normal.
function stripUv(g) {
  g.deleteAttribute('uv');
  return g;
}

/** Shape geometry normalized to fill a 1x1x1 box centered at the origin. */
const shapeCache = new Map();
export function unitShape(shape) {
  let g = shapeCache.get(shape);
  if (g) return g;
  switch (shape) {
    case 'sphere': g = new THREE.SphereGeometry(0.5, 16, 12); break;
    case 'cylinder': g = new THREE.CylinderGeometry(0.5, 0.5, 1, 14); break;
    case 'cone': g = new THREE.ConeGeometry(0.5, 1, 14); break;
    case 'pyramid': g = new THREE.ConeGeometry(0.5, 1, 4); g.rotateY(Math.PI / 4); break;
    case 'torus': g = new THREE.TorusGeometry(0.5, 0.15, 10, 24); break;
    case 'capsule': g = new THREE.CapsuleGeometry(0.5, 1, 6, 12); break;
    case 'octahedron': g = new THREE.OctahedronGeometry(0.5, 0); break;
    case 'dodecahedron': g = new THREE.DodecahedronGeometry(0.5, 0); break;
    default: g = new THREE.BoxGeometry(1, 1, 1);
  }
  g.computeBoundingBox();
  const bb = g.boundingBox;
  const size = new THREE.Vector3();
  bb.getSize(size);
  const center = new THREE.Vector3();
  bb.getCenter(center);
  g.translate(-center.x, -center.y, -center.z);
  g.scale(1 / (size.x || 1), 1 / (size.y || 1), 1 / (size.z || 1));
  g.computeVertexNormals();
  shapeCache.set(shape, g);
  return g;
}
