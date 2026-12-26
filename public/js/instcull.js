// Big instanced sets drawn instance by instance where it matters: city street props (city.js
// PropSet) and scatters (entities.js).
//
// Such a set (four hundred street lamps of 30k triangles each, a forest of a thousand trees) used
// to be drawn whole in every pass: the scene pass drew the lamps behind the camera, the shadow pass
// the trees far outside the sun's shadow box. Each set now keeps two lists of its instances: the
// ones whose bounds are in the camera's view, drawn by the set's own meshes (which no longer cast
// shadows), and the ones inside the sun's shadow box, drawn by shadow twins on SHADOW_LAYER, a
// layer only the sun's shadow camera sees. Nothing outside the two lists was ever on screen or in
// a shadow map, so the picture stays the same.

import * as THREE from 'three';

export const SHADOW_LAYER = 1; // seen by the sun's shadow camera only (env.js and player.js enable it there)
const MARGIN = 12; // meters added around the shadow box: the box moves with the camera a frame later
/** Vertices this close (meters) may be welded in the shadow copies: under half a shadow-map texel (env.js: 360 m over 2048). */
export const SHADOW_CELL = 0.05;

let sunShadow = null;
/** env.js: the sun, whose shadow camera decides which instances cast shadows. */
export function setSun(light) {
  sunShadow = light.shadow;
  light.shadow.camera.layers.enable(SHADOW_LAYER);
}

const live = new Set();
let everywhere = 0;

/**
 * Runs fn with every set drawing all its candidates, whatever the camera sees (water.js renders
 * its reflection probe in all directions), then puts them back.
 */
export function allInstances(fn) {
  everywhere++;
  for (const s of live) s.update(null);
  try {
    return fn();
  } finally {
    everywhere--;
    for (const s of live) s.update(null);
  }
}

const _frustum = new THREE.Frustum(), _pm = new THREE.Matrix4(), _sphere = new THREE.Sphere(), _v = new THREE.Vector3(), _m = new THREE.Matrix4();

export class CulledInstances {
  /**
   * meshes: the set's InstancedMeshes (one per part, userData.partMatrix as the set uses it), all
   * drawing the same instances; parent: where they are. sphere: the bounds of one instance in its
   * own space (all parts). shadows: whether the set casts shadows (twins are made for it).
   * shadowCell: how close vertices may be welded for the shadow copies, in the instances' units.
   */
  constructor(meshes, parent, sphere, { shadows = true, shadowCell = 0 } = {}) {
    this.meshes = meshes;
    this.parent = parent;
    this.sphere = sphere;
    this.twins = shadows
      ? meshes.map((m) => {
          // In the shadow map (about 18 cm a texel) a detailed model casts the same shadow as a coarse
          // one: opaque parts cast it from a copy with nearby vertices welded (shadowCell is in the
          // instances' units; the part's matrix may scale its geometry).
          const plainGeo = !m.geometry.attributes.skinIndex && !m.geometry.morphAttributes?.position && !m.geometry.groups?.length;
          const cell = shadowCell / (m.userData.partMatrix ? m.userData.partMatrix.getMaxScaleOnAxis() : 1);
          const geometry = cell > 0 && plainGeo && !m.material.alphaTest && !m.material.transparent && !m.material.alphaMap ? coarse(m.geometry, cell) : m.geometry;
          const t = new THREE.InstancedMesh(geometry, m.material, m.instanceMatrix.count);
          if (geometry !== m.geometry) t.userData.ownGeometry = geometry;
          t.count = 0;
          t.visible = false;
          t.layers.set(SHADOW_LAYER);
          t.castShadow = true;
          t.receiveShadow = false;
          t.frustumCulled = false;
          t.raycast = () => {};
          t.userData.partMatrix = m.userData.partMatrix ?? null;
          t.userData.shadowTwin = true;
          if (m.userData.propSet) t.userData.perfOf = m.userData.propSet;
          parent.add(t);
          return t;
        })
      : [];
    for (const m of meshes) {
      m.castShadow = false;
      m.frustumCulled = false;
    }
    this.list = []; // candidates: { m: Matrix4 } (instance matrices), bounds cached on them
    this.shown = [];
    this.shadowed = [];
    this.camera = null;
    live.add(this);
  }

  /** The instances that may be drawn (in range, nearest first), then placed at once. */
  setCandidates(list, camera = this.camera) {
    this.list = list;
    this.update(camera, true);
  }

  /** An instance moved (its matrix changed: a shoved parked car): bounds and matrices again. */
  moved(entry) {
    entry._c = null;
    this.update(this.camera, true);
  }

  /** Per frame: which candidates the camera sees and which are in the sun's shadow box. */
  update(camera, force = false) {
    if (camera) this.camera = camera;
    const cam = this.camera;
    this.parent.updateWorldMatrix(true, false);
    const pw = this.parent.matrixWorld;
    let frustum = null;
    if (cam && !everywhere) {
      cam.updateMatrixWorld();
      frustum = _frustum.setFromProjectionMatrix(_pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse), cam.coordinateSystem, cam.reversedDepth);
    }
    const sc = sunShadow?.camera;
    const box = this.twins.length && sc ? { inv: sc.matrixWorldInverse, x: Math.max(Math.abs(sc.left), Math.abs(sc.right)) + MARGIN, y: Math.max(Math.abs(sc.top), Math.abs(sc.bottom)) + MARGIN } : null;
    const shown = [], shadowed = [];
    for (const e of this.list) {
      if (!e._c || e._pw !== pw.elements[12] + pw.elements[13] * 7 + pw.elements[14] * 13) {
        e._c = (e._c ?? new THREE.Vector3()).copy(this.sphere.center).applyMatrix4(_m.multiplyMatrices(pw, e.m));
        e._r = this.sphere.radius * _m.getMaxScaleOnAxis();
        e._pw = pw.elements[12] + pw.elements[13] * 7 + pw.elements[14] * 13;
      }
      if (!frustum || frustum.intersectsSphere(_sphere.set(e._c, e._r))) shown.push(e);
      if (this.twins.length) {
        if (!box) shadowed.push(e);
        else {
          _v.copy(e._c).applyMatrix4(box.inv);
          if (Math.abs(_v.x) <= box.x + e._r && Math.abs(_v.y) <= box.y + e._r) shadowed.push(e);
        }
      }
    }
    if (force || !same(shown, this.shown)) write(this.meshes, (this.shown = shown));
    if (this.twins.length && (force || !same(shadowed, this.shadowed))) write(this.twins, (this.shadowed = shadowed));
  }

  dispose() {
    live.delete(this);
    for (const t of this.twins) {
      t.removeFromParent();
      t.dispose();
      t.userData.ownGeometry?.dispose();
    }
    this.twins = [];
  }
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function write(meshes, list) {
  for (const mesh of meshes) {
    const part = mesh.userData.partMatrix;
    const n = Math.min(list.length, mesh.instanceMatrix.count);
    for (let i = 0; i < n; i++) mesh.setMatrixAt(i, part ? _m.multiplyMatrices(list[i].m, part) : list[i].m);
    mesh.count = n;
    mesh.visible = n > 0;
    mesh.instanceMatrix.needsUpdate = true;
  }
}

/** The bounds of one instance of parts (geometry with userData.partMatrix) in its own space. */
export function partsSphere(meshes) {
  const box = new THREE.Box3(), b = new THREE.Box3();
  for (const m of meshes) {
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    b.copy(m.geometry.boundingBox);
    if (m.userData.partMatrix) b.applyMatrix4(m.userData.partMatrix);
    box.union(b);
  }
  return box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 1) : box.getBoundingSphere(new THREE.Sphere());
}

/**
 * A coarser copy of a geometry for shadows: vertices within `cell` of each other (a grid) welded
 * into one at their average, the triangles that collapse dropped. Attributes other than the position
 * come from the first vertex of each cell. Shared per geometry and cell size.
 */
const coarseCache = new WeakMap();
function coarse(geo, cell) {
  let byCell = coarseCache.get(geo);
  if (!byCell) coarseCache.set(geo, (byCell = new Map()));
  if (byCell.has(cell)) return byCell.get(cell);
  const pos = geo.attributes.position, n = pos.count;
  const map = new Int32Array(n), first = [], sum = [];
  const cells = new Map();
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    let j = cells.get(k);
    if (j === undefined) {
      j = first.length;
      cells.set(k, j);
      first.push(i);
      sum.push(0, 0, 0, 0);
    }
    map[i] = j;
    sum[j * 4] += x;
    sum[j * 4 + 1] += y;
    sum[j * 4 + 2] += z;
    sum[j * 4 + 3]++;
  }
  const src = geo.index ? geo.index.array : null, T = src ? src.length : n;
  const tris = [];
  const seen = new Set();
  for (let t = 0; t + 2 < T; t += 3) {
    const a = map[src ? src[t] : t], b = map[src ? src[t + 1] : t + 1], c = map[src ? src[t + 2] : t + 2];
    if (a === b || b === c || a === c) continue;
    const key = a < b ? (a < c ? `${a},${b},${c}` : `${c},${a},${b}`) : b < c ? `${b},${c},${a}` : `${c},${a},${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tris.push(a, b, c);
  }
  // Not worth it (little to weld): the original.
  if (tris.length > T * 0.7) {
    byCell.set(cell, geo);
    return geo;
  }
  const out = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(geo.attributes)) {
    const arr = new Float32Array(first.length * a.itemSize);
    first.forEach((i, j) => {
      for (let k = 0; k < a.itemSize; k++) arr[j * a.itemSize + k] = name === 'position' ? sum[j * 4 + k] / sum[j * 4 + 3] : a.getComponent(i, k);
    });
    out.setAttribute(name, new THREE.BufferAttribute(arr, a.itemSize, name === 'position' ? false : a.normalized && false));
  }
  out.setIndex(tris);
  out.computeBoundingSphere();
  byCell.set(cell, out);
  return out;
}
