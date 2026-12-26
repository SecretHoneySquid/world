// Photoreal scans in the world: objects whose asset is "sc:<slug>" (server/assets.js serves
// /assets/sc/<slug>/meta.json and the scan file; tools/library/scans.mjs imports them).
//
// A scan is a cloud of 3D Gaussian splats (splat.js), drawn only by the WebGPU renderer (WebGPU or
// its WebGL2 backend). Under the classic WebGL renderer (?renderer=webgl) it is a faint box of its
// size, so the world still shows where it stands. Like a library model, an instance stands on the
// middle of its base, sized to `height` (meters) or to its real size (meta.json: bounds in the file's
// units, times `scale` meters per unit), upright (meta.json `rotation`: the turn that stands the
// file's "up" on +Y, worked out at import). It never collides, breaks or casts shadows (yet).

import * as THREE from 'three';
import { GPU } from './gpu.js';

const ctx = { renderer: null, scene: null, camera: null, quality: 'high' };
let splats = null; // import('./splat.js'), WebGPU only

/** The renderer, scene and camera scans are drawn with (main.js, once). */
export function setScanContext({ renderer, scene, camera }) {
  Object.assign(ctx, { renderer, scene, camera });
}

/** Graphics level (main.js levelShown). */
export function setScanQuality(q) {
  ctx.quality = q;
  splats?.then((m) => m.setQuality(q)).catch(() => {});
}

export const isScan = (asset) => typeof asset === 'string' && asset.startsWith('sc:');
const slugOf = (asset) => asset.slice(3).replace(/#.*$/, '');

const metaCache = new Map();
/** meta.json of a scan: { name, author, license, ..., file, bounds, rotation, scale, splats }. */
export function scanMeta(asset) {
  const slug = slugOf(asset);
  if (!metaCache.has(slug)) {
    const p = fetch(`/assets/sc/${encodeURIComponent(slug)}/meta.json`).then((r) => {
      if (!r.ok) throw new Error(`scan meta ${r.status}`);
      return r.json();
    });
    p.catch(() => metaCache.delete(slug));
    metaCache.set(slug, p);
  }
  return metaCache.get(slug);
}

/** Whether this page can draw scans (the WebGPU renderer, on WebGPU or its WebGL2 backend). */
export const scansDrawn = () => !!(GPU.on && ctx.renderer?.isWebGPURenderer);

/**
 * A placed copy of a scan, as instantiateModel gives a model (assets.js): { root, mixer, clips,
 * size, scan: true, dispose }. root stands on the middle of the scan's base at y = 0.
 */
export async function instantiateScan(asset, { height = null } = {}) {
  const meta = await scanMeta(asset);
  const b = meta.bounds;
  if (!b?.min || !b?.max) throw new Error(`${asset}: its meta.json has no bounds`);
  const min = new THREE.Vector3().fromArray(b.min), max = new THREE.Vector3().fromArray(b.max);
  const span = max.clone().sub(min);
  const unit = meta.scale > 0 ? meta.scale : 1; // meters per file unit
  const k = height > 0 && span.y > 0 ? height / (span.y * unit) : 1;
  const root = new THREE.Group();
  root.name = `scan ${asset}`;
  root.scale.setScalar(unit * k);
  // Upright (rotation), then moved so the middle of its base is at the origin.
  const orient = new THREE.Group();
  orient.quaternion.fromArray(Array.isArray(meta.rotation) && meta.rotation.length === 4 ? meta.rotation : [0, 0, 0, 1]);
  orient.position.set(-(min.x + max.x) / 2, -min.y, -(min.z + max.z) / 2);
  root.add(orient);
  const size = span.clone().multiplyScalar(unit * k);
  // The bounds in the file's own frame (they are kept upright in meta.json).
  const inv = orient.quaternion.clone().invert();
  const fileBox = new THREE.Box3();
  for (let i = 0; i < 8; i++) fileBox.expandByPoint(new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).applyQuaternion(inv));

  if (!scansDrawn()) {
    // Classic WebGL: no splats; a faint box where the scan stands.
    const box = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(span.x, span.y, span.z)), new THREE.LineBasicMaterial({ color: '#9fc0ff', transparent: true, opacity: 0.35, depthWrite: false }));
    box.position.set((min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2).applyQuaternion(inv);
    box.quaternion.copy(inv);
    box.raycast = () => {};
    box.userData.noCollide = true;
    orient.add(box);
    return { root, mixer: null, clips: [], size, scan: true, dispose: () => (box.geometry.dispose(), box.material.dispose()) };
  }
  const m = await (splats ??= import('./splat.js').then((mod) => (mod.setQuality(ctx.quality), mod)));
  const url = `/assets/sc/${encodeURIComponent(slugOf(asset))}/${encodeURIComponent(meta.file)}`;
  const scan = await m.createScan(url, { renderer: ctx.renderer, camera: ctx.camera, scene: ctx.scene, box: fileBox });
  orient.add(scan);
  return { root, mixer: null, clips: [], size, scan: true, splat: scan, dispose: () => scan.dispose() };
}
