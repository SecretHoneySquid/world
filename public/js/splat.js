// Photoreal scans: 3D Gaussian splats drawn with three's WebGPURenderer (WebGPU, or its WebGL2
// backend). Loaded only on that renderer (scans.js); the classic WebGLRenderer cannot draw them.
//
// Adapted from three.js r187 examples/jsm/objects/GaussianSplat.js and gpgpu/CountingSort.js
// (MIT License, Copyright 2010-2026 three.js authors, https://github.com/mrdoob/three.js/blob/dev/LICENSE):
// the projection of each splat's covariance to a screen-space ellipse, the spherical harmonics, and
// the counting sort that orders the splats back to front. Changed for this game:
//   - Colors. A scan's colors are trained display (sRGB) values; here they are made linear, then lit
//     like the world now (realism.js state.scan: a brightness and a tint from the sun, the sky and
//     the time of day), so a scan sits in the picture's HDR, tone-mapped chain like everything else
//     and goes dim and blue at night instead of glowing. Light stays baked in: it reads best at a
//     time of day like the capture's, or overcast.
//   - Fog. Scans fade into the aerial perspective (realism.js fogNode) like other things; its color
//     and amount are worked out once per splat (in the vertex stage), not per pixel.
//   - Depth and the effects. Splats blend and write no depth, so the scene pass's normals, motion,
//     AO, bounce light and reflections had been those of whatever was behind them, and TRAA smeared
//     them as the camera moved. A second, depth-only draw of each scan (after its color draw) writes
//     depth where one splat covers at least DEPTH_ALPHA, with its own motion (from the splat's
//     center, this frame and the last), a normal facing the camera and the mark -2 in the velocity
//     target's weight (post-gpu.js): no AO, bounce light or reflections, left as drawn. Glass,
//     smoke and decals drawn later meet the scan's depth. Scans draw first among the see-through
//     things (renderOrder -3 and -2; ground decals are -1).
//   - The WebGL2 backend sorts on the CPU in a worker (splat-worker.js), not on the main thread.
//   - First show: compute and draw pipelines are compiled in the background through the shared
//     queue (compile-queue.js), and a scan shows once they are ready (and on WebGL2, once its first
//     sort is in).
//   - Every TSL expression has a uniform, an attribute or a varying in it (Firefox's WGSL validator
//     rejects expressions made only of literals, as the original's clip.assign(vec4(2, 2, 2, 1))).
//   - Spherical harmonics are recomputed when the camera moved relative to the scan (they depend on
//     where it is seen from, not where the camera looks), less often on medium, not at all on low.
//   - No per-splat raycast (picking uses boxes and physics here); no shadows, no reflection probe,
//     no collisions (userData.noCollide).

import * as THREE from 'three';
import { InstancedBufferGeometry, BufferAttribute, Mesh, NodeMaterial, StorageBufferAttribute } from 'three/webgpu';
import {
  Discard, EPSILON, Fn, If, Loop, atan, atomicAdd, atomicLoad, atomicStore, cameraProjectionMatrix, cameraViewport, cos, dot, exp,
  float, highpModelViewMatrix, instanceIndex, log, max, min, mix, normalize, positionGeometry, sin, sqrt, sRGBTransferEOTF, storage,
  uint, uniform, unpackUnorm4x8, varyingProperty, vec2, vec3, vec4, velocity,
} from 'three/tsl';
import * as compiler from './compile-queue.js';
import { state as look } from './realism.js';
import { SH_BAND_COMPONENTS, SH_BAND_WORDS } from './splat-format.js';

const BIN_COUNT = 4096;
const WORKGROUP = 256;
const SORT_DIRECTION = 0.9995; // re-sort once the view turned about 1.8 degrees
const KERNEL_2D = 0.3;
const MAX_SPLAT_PX = 1024;
const CLIP_XY = 1.4;
/** A splat writes depth (and its motion) where it alone covers at least this much of a pixel. */
export const DEPTH_ALPHA = 0.5;
/** The velocity target's weight for scan pixels (post-gpu.js): not a surface, no AO. */
export const SPLAT_MARK = -2;
// Spherical harmonics are recomputed when the camera moved this share of the scan's radius.
const SH_MOVE = { ultra: 0.002, high: 0.002, medium: 0.01, low: Infinity };

// Shared uniforms. ONE keeps literals out of expressions of their own (see the top of the file).
const U = {
  one: uniform(1),
  zero: uniform(0, 'uint'),
  light: uniform(new THREE.Vector3(1, 1, 1)), // linear: brightness x tint (realism.js state.scan)
  depthAlpha: uniform(DEPTH_ALPHA),
};
let quality = 'high';
const scans = new Set();

/** Graphics level (scans.js, from main.js): how often spherical harmonics are recomputed. */
export function setQuality(q) {
  quality = q;
  for (const s of scans) s.shDirty = true;
}

let lightFrame = -1;
function updateLight(frame) {
  if (frame === lightFrame) return;
  lightFrame = frame;
  const s = look.scan;
  if (s) U.light.value.set(s.tint[0] * s.gain, s.tint[1] * s.gain, s.tint[2] * s.gain);
}

// ---- the worker -----------------------------------------------------------------------------------

let worker = null;
const waiting = new Map(); // 'load:<id>' | 'sort:<key>' -> { resolve, reject }
let nextId = 1;
function post(msg, key, transfer = []) {
  if (!worker) {
    let url = '/js/splat-worker.js';
    try {
      url = import.meta.resolve('/js/splat-worker.js'); // the page's import map pins it to its content hash
    } catch {
      /* the plain URL */
    }
    worker = new Worker(url, { type: 'module', name: 'world-splats' });
    worker.onmessage = (e) => {
      const m = e.data ?? {};
      const k = m.t === 'sorted' || (m.t === 'error' && m.key != null) ? `sort:${m.key}` : `load:${m.id}`;
      const w = waiting.get(k);
      if (!w) return;
      waiting.delete(k);
      if (m.t === 'error') w.reject(new Error(m.error));
      else w.resolve(m.t === 'loaded' ? m.data : m.order);
    };
    worker.onerror = (e) => {
      const err = new Error(e.message || 'the splat worker failed');
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
    };
  }
  return new Promise((resolve, reject) => {
    waiting.set(key, { resolve, reject });
    worker.postMessage(msg, transfer);
  });
}

// ---- scan data on the GPU (one per file, shared by every copy placed) ------------------------------

const sources = new Map(); // url -> { id, users, ready: Promise<source>, source }

function acquire(url, webgl) {
  let s = sources.get(url);
  if (!s) {
    const id = nextId++;
    s = { id, users: 0, source: null };
    s.ready = post({ t: 'load', id, url: new URL(url, location.href).href, keep: webgl }, `load:${id}`).then((d) => (s.source = makeSource(d, webgl)));
    s.ready.catch(() => sources.get(url) === s && sources.delete(url));
    sources.set(url, s);
  }
  s.users++;
  return s;
}

function release(url) {
  const s = sources.get(url);
  if (!s || --s.users > 0) return;
  sources.delete(url);
  worker?.postMessage({ t: 'free', id: s.id });
  // Freed a moment later: a frame in flight may still draw with them.
  if (s.source) setTimeout(() => s.source.attrs.forEach((a) => a.dispose?.()), 1500);
}

function makeSource(d, webgl) {
  const n = d.count;
  const attr = (array, size) => new StorageBufferAttribute(array, size);
  const center = attr(d.center, 4), covA = attr(d.covA, 4), covB = attr(d.covB, 4), color = attr(d.color, 1);
  const src = {
    count: n,
    degree: d.degree,
    centers: d.center, // for a sort on the main thread (a one-off view on WebGL2, see sortNow)
    attrs: [center, covA, covB, color],
    centerRead: storage(center, 'vec4', n).toReadOnly(),
    covARead: storage(covA, 'vec4', n).toReadOnly(),
    covBRead: storage(covB, 'vec4', n).toReadOnly(),
    colorRead: storage(color, 'uint', n).toReadOnly(),
    sh: [null, null, null, null],
  };
  for (let band = 1; band <= d.degree; band++) {
    const a = attr(d.sh[band - 1], 1);
    src.attrs.push(a);
    src.sh[band] = { read: storage(a, 'uint', n * SH_BAND_WORDS[band]).toReadOnly(), words: SH_BAND_WORDS[band] };
  }
  if (webgl) {
    // The WebGL2 backend reads storage buffers through textures.
    for (const r of [src.centerRead, src.covARead, src.covBRead, src.colorRead, ...src.sh.filter(Boolean).map((b) => b.read)]) r.setPBO(true);
  }
  return src;
}

// ---- the sort (per copy: each is seen from its own angle) -----------------------------------------

/** Counting sort on the GPU (three's CountingSort, without literal-only expressions); on WebGL2 only its order buffer. */
class Sort {
  constructor(count, webgl) {
    this.count = count;
    const order = new Uint32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    this.orderAttribute = new StorageBufferAttribute(order, 1, Uint32Array);
    this.orderRead = storage(this.orderAttribute, 'uint', count).toReadOnly();
    this.attrs = [this.orderAttribute];
    this.nodes = [];
    if (webgl) {
      this.orderAttribute.setUsage(THREE.DynamicDrawUsage);
      this.orderRead.setPBO(true);
      return;
    }
    const bins = new StorageBufferAttribute(new Uint32Array(count), 1, Uint32Array);
    const histogram = new StorageBufferAttribute(new Uint32Array(BIN_COUNT), 1, Uint32Array);
    const offsets = new StorageBufferAttribute(new Uint32Array(BIN_COUNT), 1, Uint32Array);
    this.attrs.push(bins, histogram, offsets);
    this.orderWrite = storage(this.orderAttribute, 'uint', count);
    this.binRead = storage(bins, 'uint', count).toReadOnly();
    this.binWrite = storage(bins, 'uint', count);
    this.histogram = storage(histogram, 'uint', BIN_COUNT).toAtomic();
    this.offsets = storage(offsets, 'uint', BIN_COUNT).toAtomic();
  }

  /** binNode: () => Node<uint> in [0, BIN_COUNT) for instanceIndex. */
  setBinNode(binNode) {
    if (!this.histogram) return;
    const reset = Fn(() => {
      atomicStore(this.histogram.element(instanceIndex), U.zero);
      atomicStore(this.offsets.element(instanceIndex), U.zero);
    })().compute(BIN_COUNT, [WORKGROUP]).setName('SplatSortReset');
    const histogram = Fn(() => {
      const bin = binNode().toVar('bin');
      this.binWrite.element(instanceIndex).assign(bin);
      atomicAdd(this.histogram.element(bin), U.zero.add(uint(1)));
    })().compute(this.count, [WORKGROUP]).setName('SplatSortHistogram');
    const prefix = Fn(() => {
      const sum = U.zero.toVar('sum');
      Loop({ start: 0, end: BIN_COUNT, type: 'uint', name: 'bin', condition: '<' }, ({ bin }) => {
        const n = atomicLoad(this.histogram.element(bin)).toVar('count');
        atomicStore(this.offsets.element(bin), sum);
        sum.addAssign(n);
      });
    })().compute(1).setName('SplatSortPrefix');
    const scatter = Fn(() => {
      const bin = this.binRead.element(instanceIndex).toVar('bin');
      const target = atomicAdd(this.offsets.element(bin), U.zero.add(uint(1))).toVar('targetIndex');
      this.orderWrite.element(target).assign(instanceIndex);
    })().compute(this.count, [WORKGROUP]).setName('SplatSortScatter');
    this.nodes = [reset, histogram, prefix, scatter];
  }

  compute(renderer) {
    for (const n of this.nodes) renderer.compute(n);
  }

  /** An order worked out on the CPU (WebGL2). */
  set(order) {
    const a = this.orderAttribute;
    a.array.set(order);
    a.needsUpdate = true;
    if (a.pbo !== undefined) a.pbo.needsUpdate = true;
  }
}

/** The same sort on the main thread (a one-off view on WebGL2: the look tool's picture). */
function sortOnCpu(centers, count, m, near, far) {
  const order = new Uint32Array(count), bins = new Uint16Array(count), counts = new Uint32Array(BIN_COUNT);
  const scale = (BIN_COUNT - 1) / Math.max(far - near, 1e-4);
  for (let i = 0, o = 0; i < count; i++, o += 4) {
    const depth = -(m[2] * centers[o] + m[6] * centers[o + 1] + m[10] * centers[o + 2] + m[14]);
    const b = Math.min(BIN_COUNT - 1, Math.max(0, Math.floor((depth - near) * scale)));
    bins[i] = BIN_COUNT - 1 - b;
    counts[bins[i]]++;
  }
  for (let i = 0, sum = 0; i < BIN_COUNT; i++) {
    const k = counts[i];
    counts[i] = sum;
    sum += k;
  }
  for (let i = 0; i < count; i++) order[counts[bins[i]]++] = i;
  return order;
}

// ---- spherical harmonics --------------------------------------------------------------------------

function shBand(read, words, components, index, name, weights) {
  const c = [];
  let left = components;
  for (let w = 0; w < words && left > 0; w++) {
    const packed = read.element(index.mul(words).add(w)).toVar();
    for (let b = 0; b < Math.min(4, left); b++) c.push(float(packed.shiftRight(b * 8).bitAnd(0xff)).sub(128).div(128));
    left -= Math.min(4, left);
  }
  let sum = null;
  for (let i = 0; i < c.length / 3; i++) {
    const v = vec3(c[i * 3], c[i * 3 + 1], c[i * 3 + 2]).toVar(`${name}${i}`).mul(weights[i]);
    sum = sum ? sum.add(v) : v;
  }
  return sum;
}

/** Adds the view-dependent color (bands 1 to the scan's degree) to rgb, times `scale`. */
function applySH(rgb, center, cameraLocal, index, src, scale) {
  const d = normalize(center.sub(cameraLocal)).toVar('shDir');
  const x = d.x, y = d.y, z = d.z;
  let sum = shBand(src.sh[1].read, src.sh[1].words, SH_BAND_COMPONENTS[1], index, 'sh1_', [y.mul(-0.4886025), z.mul(0.4886025), x.mul(-0.4886025)]);
  if (src.degree >= 2) {
    const xx = x.mul(x).toVar('shXX'), yy = y.mul(y).toVar('shYY'), zz = z.mul(z).toVar('shZZ');
    sum = sum.add(shBand(src.sh[2].read, src.sh[2].words, SH_BAND_COMPONENTS[2], index, 'sh2_', [
      x.mul(y).mul(1.0925484), y.mul(z).mul(-1.0925484), zz.mul(2).sub(xx).sub(yy).mul(0.3153915), x.mul(z).mul(-1.0925484), xx.sub(yy).mul(0.5462742),
    ]));
    if (src.degree >= 3) {
      const xy = x.mul(y).toVar('shXY');
      sum = sum.add(shBand(src.sh[3].read, src.sh[3].words, SH_BAND_COMPONENTS[3], index, 'sh3_', [
        y.mul(xx.mul(3).sub(yy)).mul(-0.5900436), xy.mul(z).mul(2.8906114), y.mul(zz.mul(4).sub(xx).sub(yy)).mul(-0.4570458),
        z.mul(zz.mul(2).sub(xx.mul(3)).sub(yy.mul(3))).mul(0.3731763), x.mul(zz.mul(4).sub(xx).sub(yy)).mul(-0.4570458),
        z.mul(xx.sub(yy)).mul(1.4453057), x.mul(xx.sub(yy.mul(3))).mul(-0.5900436),
      ]));
    }
  }
  rgb.addAssign(sum.mul(scale));
}

// ---- materials --------------------------------------------------------------------------------------

const vUv = varyingProperty('vec2', 'vSplatUv');
const vColor = varyingProperty('vec4', 'vSplatColor');
const vVel = varyingProperty('vec2', 'vSplatVel');
const vView = varyingProperty('vec3', 'vSplatView');

/**
 * The vertex stage of a scan's draw: the splat (in sorted order) as a screen-space ellipse.
 * depth: the depth-only draw (no SH; its motion and facing for the effects; splats that cannot
 * reach DEPTH_ALPHA are left out). sh: 'none' | 'precomputed' (WebGPU) | 'inline' (WebGL2).
 */
function splatVertex(src, sort, inst, { depth, sh }) {
  return Fn(() => {
    const index = sort.orderRead.element(instanceIndex).toVar('splatIndex');
    const center = src.centerRead.element(index).xyz.toVar('center');
    const covA = src.covARead.element(index).toVar('covA');
    const covB = src.covBRead.element(index).toVar('covB');
    const color = unpackUnorm4x8(src.colorRead.element(index)).toVar('splatColor');
    const rgb = color.rgb.toVar('splatRgb');
    if (sh === 'precomputed') rgb.addAssign(inst.shRead.element(index).rgb);
    else if (sh === 'inline') applySH(rgb, center, inst.cameraLocal, index, src, inst.shScale);

    const viewCenter4 = highpModelViewMatrix.mul(vec4(center, 1)).toVar('viewCenter4');
    const viewCenter = viewCenter4.xyz.toVar('viewCenter');
    const centerClip = cameraProjectionMatrix.mul(viewCenter4).toVar('centerClip');
    const m = highpModelViewMatrix;
    const r0 = vec3(m[0].x, m[1].x, m[2].x).toVar('r0');
    const r1 = vec3(m[0].y, m[1].y, m[2].y).toVar('r1');
    const r2 = vec3(m[0].z, m[1].z, m[2].z).toVar('r2');
    const cov0 = vec3(covA.x, covA.y, covA.z).toVar('cov0');
    const cov1 = vec3(covA.y, covA.w, covB.x).toVar('cov1');
    const cov2 = vec3(covA.z, covB.x, covB.y).toVar('cov2');
    const vc0 = vec3(dot(r0, cov0), dot(r0, cov1), dot(r0, cov2)).toVar('vc0');
    const vc1 = vec3(dot(r1, cov0), dot(r1, cov1), dot(r1, cov2)).toVar('vc1');
    const vc2 = vec3(dot(r2, cov0), dot(r2, cov1), dot(r2, cov2)).toVar('vc2');
    const c00 = dot(vc0, r0).toVar('c00'), c01 = dot(vc0, r1).toVar('c01'), c02 = dot(vc0, r2).toVar('c02');
    const c11 = dot(vc1, r1).toVar('c11'), c12 = dot(vc1, r2).toVar('c12'), c22 = dot(vc2, r2).toVar('c22');
    const z = min(viewCenter.z, -0.01).toVar('z');
    const invZ = float(1).div(z).toVar('invZ');
    const invZ2 = invZ.mul(invZ).toVar('invZ2');
    const focal = cameraViewport.zw.mul(0.5).mul(vec2(cameraProjectionMatrix[0].x, cameraProjectionMatrix[1].y)).toVar('focal');
    // The projection's Jacobian at the splat's center; an orthographic camera (the look tool's top
    // view) has no perspective terms.
    const persp = inst.ortho.oneMinus();
    const j00 = mix(focal.x, focal.x.negate().mul(invZ), persp).toVar('j00');
    const j11 = mix(focal.y, focal.y.negate().mul(invZ), persp).toVar('j11');
    const j02 = focal.x.mul(viewCenter.x).mul(invZ2).mul(persp).toVar('j02');
    const j12 = focal.y.mul(viewCenter.y).mul(invZ2).mul(persp).toVar('j12');
    const aBase = j00.mul(j00).mul(c00).add(j00.mul(j02).mul(c02).mul(2)).add(j02.mul(j02).mul(c22)).toVar('cov2dABase');
    const b = j00.mul(j11).mul(c01).add(j00.mul(j12).mul(c02)).add(j02.mul(j11).mul(c12)).add(j02.mul(j12).mul(c22)).toVar('cov2dB');
    const cBase = j11.mul(j11).mul(c11).add(j11.mul(j12).mul(c12).mul(2)).add(j12.mul(j12).mul(c22)).toVar('cov2dCBase');
    const a = aBase.add(KERNEL_2D).toVar('cov2dA');
    const c = cBase.add(KERNEL_2D).toVar('cov2dC');
    const detBase = aBase.mul(cBase).sub(b.mul(b)).toVar('detBase');
    const det = a.mul(c).sub(b.mul(b)).toVar('det');
    const alphaScale = sqrt(max(detBase.div(max(det, EPSILON)), 0)).toVar('alphaScale');
    const alpha = color.a.mul(alphaScale).toVar('splatAlpha');
    // The quad's corner (the Gaussian's +-2 sigma). The depth draw shrinks it to where this splat can
    // reach DEPTH_ALPHA at all (exp(-r^2 / 2) alpha >= DEPTH_ALPHA): about a third of the pixels.
    let corner = positionGeometry.xy;
    if (depth) corner = corner.mul(sqrt(max(log(alpha.div(U.depthAlpha)).mul(2), 1e-4)).mul(0.5).min(1));
    corner = corner.toVar('corner');
    vUv.assign(corner);

    if (depth) {
      vColor.assign(vec4(rgb.clamp(0, 1), alpha));
      // Motion of the splat's center since the last frame, as three's VelocityNode measures it
      // (NDC, without TRAA's jitter); the normal faces the camera.
      const prevClip = inst.prevProj.mul(inst.prevModelView).mul(vec4(center, 1)).toVar('prevClip');
      const currClip = inst.currProj.mul(viewCenter4).toVar('currClip');
      vVel.assign(currClip.xy.div(currClip.w).sub(prevClip.xy.div(prevClip.w)));
      vView.assign(normalize(viewCenter.negate()));
    } else {
      // Trained display colors made linear, then lit like the world now.
      vColor.assign(vec4(sRGBTransferEOTF(rgb.clamp(0, 1)).mul(U.light), alpha));
    }

    const halfTrace = a.add(c).mul(0.5).toVar('halfTrace');
    const radius = sqrt(max(a.sub(c).mul(0.5).pow2().add(b.mul(b)), EPSILON)).toVar('radius');
    const lambda1 = max(halfTrace.add(radius), EPSILON).toVar('lambda1');
    const lambda2 = max(halfTrace.sub(radius), EPSILON).toVar('lambda2');
    const axis1 = vec2(U.one, U.one.mul(0)).toVar('axis1');
    If(radius.greaterThan(0.00001), () => {
      const angle = atan(b.mul(2), a.sub(c)).mul(0.5).toVar('angle');
      axis1.assign(vec2(cos(angle), sin(angle)));
    });
    const axis2 = vec2(axis1.y.negate(), axis1.x).toVar('axis2');
    const scale1 = min(sqrt(lambda1), MAX_SPLAT_PX).toVar('scale1');
    const scale2 = min(sqrt(lambda2), MAX_SPLAT_PX).toVar('scale2');
    const offsetPx = axis1.mul(corner.x).mul(scale1).add(axis2.mul(corner.y).mul(scale2)).toVar('offsetPixels');
    const offsetNdc = offsetPx.mul(2).div(cameraViewport.zw).toVar('offsetNdc');
    const clip = centerClip.add(vec4(offsetNdc.mul(centerClip.w), 0, 0)).toVar('clip');
    const limit = centerClip.w.mul(CLIP_XY).toVar('clipLimit');
    let hide = viewCenter.z.greaterThanEqual(-0.01)
      .or(centerClip.z.lessThan(centerClip.w.negate()))
      .or(centerClip.z.greaterThan(centerClip.w))
      .or(centerClip.x.lessThan(limit.negate()))
      .or(centerClip.x.greaterThan(limit))
      .or(centerClip.y.lessThan(limit.negate()))
      .or(centerClip.y.greaterThan(limit));
    if (depth) hide = hide.or(alpha.lessThan(U.depthAlpha));
    If(hide, () => {
      const two = U.one.mul(2);
      clip.assign(vec4(two, two, two, U.one)); // outside the view: nothing drawn
    });
    return clip;
  })();
}

/**
 * The color draw's material: fog per splat (the scene's fog node, realism.js, gives its color and
 * amount as fogParts; they are evaluated in the vertex stage, at the splat's center).
 */
class SplatMaterial extends NodeMaterial {
  setupFog(builder, outputNode) {
    const parts = builder.fogNode?.fogParts;
    if (!parts) return super.setupFog(builder, outputNode);
    const f = vec4(parts.color, parts.factor).toVarying('vSplatFog');
    return vec4(mix(outputNode.rgb, f.rgb, f.a.clamp(0, 1)), outputNode.a);
  }
}

// ---- what each draw writes -------------------------------------------------------------------------
//
// The scene pass of high and ultra draws into four targets (post-gpu.js). A scan's color draw changes
// only the picture (its other outputs are zero, blended away), and its depth draw only depth and the
// other three (its picture output is zero). Blending every splat into all four had cost about twice
// the fill rate (splats overlap many deep). three sets one write mask for all targets, so the scans'
// pipelines get theirs here, as the device makes them (three names each pipeline after its
// material: "renderPipeline_<material name>_<id>"): the color draw writes target 0 only; the depth
// draw writes none of target 0 and the others without blending (it covers them fully).
const COLOR_LABEL = 'renderPipeline_Scan splats_', DEPTH_LABEL = 'renderPipeline_Scan splat depth_';
function tuneTargets(device) {
  if (!device || device.__splatTargets) return;
  device.__splatTargets = true;
  const tune = (d) => {
    const label = d?.label ?? '', targets = d?.fragment?.targets;
    if (!targets || !(label.startsWith(COLOR_LABEL) || label.startsWith(DEPTH_LABEL))) return d;
    const depth = label.startsWith(DEPTH_LABEL);
    const out = targets.map((t, i) => (i === 0 ? (depth ? { ...t, writeMask: 0 } : t) : depth ? { format: t.format, writeMask: 0xf } : { ...t, writeMask: 0 }));
    return { ...d, fragment: { ...d.fragment, targets: out } };
  };
  for (const name of ['createRenderPipeline', 'createRenderPipelineAsync']) {
    if (typeof device[name] !== 'function') continue;
    const fn = device[name].bind(device);
    device[name] = (d) => fn(tune(d));
  }
}

// ---- a placed scan ---------------------------------------------------------------------------------

const _m = new THREE.Matrix4(), _v = new THREE.Vector3(), _dir = new THREE.Vector3(), _scale = new THREE.Vector3(), _c = new THREE.Vector3();

/**
 * One placed copy of a scan: its color draw (this mesh, transparent, depth tested) and its
 * depth-only draw (this.depthMesh, a child). Hidden until prepare() has its pipelines ready.
 * box: the scan's bounds in the file's frame (Box3; floaters left out).
 */
export class SplatScan extends Mesh {
  constructor(src, { url, renderer, camera, scene, box }) {
    const count = src.count;
    const webgl = !!renderer.backend?.isWebGLBackend;
    if (!webgl) tuneTargets(renderer.backend?.device);
    const geometry = new InstancedBufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([-2, -2, 0, 2, -2, 0, 2, 2, 0, -2, 2, 0]), 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.instanceCount = count;
    // Bounds of the scan, not of the quad: frustum culling, look.js outlines, focus mode's boxes.
    geometry.boundingBox = box.clone();
    geometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const sort = new Sort(count, webgl);
    const inst = {
      cameraLocal: uniform(new THREE.Vector3()),
      shScale: uniform(1),
      ortho: uniform(0), // 1 while drawn for an orthographic camera
      prevModelView: uniform(new THREE.Matrix4()),
      prevProj: uniform(new THREE.Matrix4()),
      currProj: uniform(new THREE.Matrix4()),
      sortMatrix: uniform(new THREE.Matrix4()),
      sortRange: uniform(new THREE.Vector2(0, 1)),
      shRead: null,
      shWrite: null,
      shAttr: null,
    };
    // WebGPU: the view-dependent color once per splat in a compute pass, when the camera moved.
    let shCompute = null;
    if (src.degree > 0 && !webgl) {
      inst.shAttr = new StorageBufferAttribute(new Float32Array(count * 4), 4);
      inst.shRead = storage(inst.shAttr, 'vec4', count).toReadOnly();
      inst.shWrite = storage(inst.shAttr, 'vec4', count);
      shCompute = Fn(() => {
        const center = src.centerRead.element(instanceIndex).xyz.toVar('center');
        const rgb = vec3(U.one.mul(0)).toVar('shContribution');
        applySH(rgb, center, inst.cameraLocal, instanceIndex, src, inst.shScale);
        inst.shWrite.element(instanceIndex).assign(vec4(rgb, U.one.mul(0)));
      })().compute(count, [WORKGROUP]).setName('SplatSH');
    }
    const sh = src.degree === 0 ? 'none' : webgl ? 'inline' : 'precomputed';

    const material = new SplatMaterial();
    material.name = 'Scan splats';
    material.vertexNode = splatVertex(src, sort, inst, { depth: false, sh });
    // positionLocal is the splat's center: the fog (and anything else asking where it is) sees that.
    material.positionNode = Fn(() => src.centerRead.element(sort.orderRead.element(instanceIndex)).xyz)();
    material.colorNode = Fn(() => {
      const r2 = dot(vUv, vUv).toVar('r2');
      If(r2.greaterThan(4), () => Discard());
      return vec4(vColor.rgb, exp(r2.mul(-0.5)).mul(vColor.a));
    })();
    Object.assign(material, { transparent: true, depthWrite: false, depthTest: true, forceSinglePass: true, fog: true });

    super(geometry, material);
    this.isSplatScan = true;
    this.name = 'scan splats';
    this.renderOrder = -3;
    this.castShadow = this.receiveShadow = false;
    this.userData.noProbe = true;
    this.userData.noCollide = true;

    const depthMaterial = new NodeMaterial();
    depthMaterial.name = 'Scan splat depth';
    depthMaterial.vertexNode = splatVertex(src, sort, inst, { depth: true, sh: 'none' });
    depthMaterial.colorNode = Fn(() => {
      const r2 = dot(vUv, vUv);
      const alpha = exp(r2.mul(-0.5)).mul(vColor.a).toVar('alpha');
      If(alpha.lessThan(U.depthAlpha), () => Discard());
      return vec4(vColor.rgb, alpha.mul(0)); // alpha 0: nothing drawn into the picture, only depth
    })();
    // The scene pass's other outputs (post-gpu.js takes these for this material).
    depthMaterial.splatMRT = {
      velocity: vec4(vVel, U.one.mul(SPLAT_MARK), U.one),
      normal: vec4(vView.mul(0.5).add(0.5), U.one),
      diffuseColor: vec4(vColor.rgb, U.one),
    };
    Object.assign(depthMaterial, { transparent: true, depthWrite: true, depthTest: true, forceSinglePass: true, fog: false });
    this.depthMesh = new Mesh(geometry, depthMaterial);
    this.depthMesh.name = 'scan splat depth';
    this.depthMesh.renderOrder = -2;
    this.depthMesh.castShadow = this.depthMesh.receiveShadow = false;
    this.depthMesh.userData.noProbe = true;
    this.depthMesh.userData.noCollide = true;
    this.depthMesh.raycast = () => {};
    this.add(this.depthMesh);

    this.src = src;
    this.url = url;
    this.renderer = renderer;
    this.mainCamera = camera;
    this.scene = scene;
    this.webgl = webgl;
    this.sort = sort;
    this.inst = inst;
    this.shCompute = shCompute;
    this.shDirty = true;
    this.shAt = new THREE.Vector3(Infinity, 0, 0);
    this.radius = geometry.boundingSphere.radius;
    this.ready = false;
    this.lastDir = new THREE.Vector3();
    this.lastSortAt = new THREE.Vector3(Infinity, 0, 0);
    this.sorted = false;
    this.sortBusy = false;
    this.spare = null; // the order buffer handed back and forth with the worker
    this.cams = new WeakMap(); // camera -> matrices of this frame and the last (motion)
    this.visible = false;
    this.frustumCulled = true;

    const sortMatrix = inst.sortMatrix, sortRange = inst.sortRange;
    sort.setBinNode(() => {
      const center = src.centerRead.element(instanceIndex).xyz;
      const depth = sortMatrix.mul(vec4(center, 1)).z.negate().toVar('depth');
      const range = max(sortRange.y.sub(sortRange.x), 0.0001);
      const t = depth.sub(sortRange.x).div(range).clamp(0, 1);
      return uint(BIN_COUNT - 1).sub(uint(t.mul(BIN_COUNT - 1)));
    });
    this.onBeforeRender = (r, s, cam) => this.#before(r, cam);
    scans.add(this);
  }

  raycast() {}

  /**
   * Its buffers on the GPU, one a frame: three makes a storage buffer the first time something binds
   * it, copying all its data at once, and the first compile had made them all in one go (some 100 MB
   * for a million splats: a frame of 60 ms). The scan's file data is shared by its copies: once.
   */
  async #upload() {
    const attrs = this.renderer._attributes;
    if (this.webgl || typeof attrs?.update !== 'function') return;
    for (const a of [...(this.src.uploaded ? [] : this.src.attrs), ...this.sort.attrs, this.inst.shAttr].filter(Boolean)) {
      if (this.disposed) return;
      try {
        attrs.update(a, 3); // AttributeType.STORAGE
      } catch (err) {
        console.warn('[splat] upload', err);
        return;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    this.src.uploaded = true;
  }

  /** Compiles everything it draws with in the background, then shows it. Resolves when shown. */
  async prepare() {
    await this.#upload();
    if (this.disposed) return;
    if (!this.webgl) await compiler.compileCompute([...this.sort.nodes, this.shCompute].filter(Boolean));
    if (this.disposed) return;
    await compiler.forScene(this, this.mainCamera, { scene: this.scene, all: true });
    if (this.disposed) return;
    if (this.webgl) {
      this.updateMatrixWorld(true);
      await this.#sortInWorker(this.mainCamera, true);
    }
    this.ready = true;
    this.visible = true;
  }

  #before(renderer, camera) {
    const frame = renderer._nodes?.nodeFrame?.frameId ?? renderer.info?.render?.frame ?? 0;
    updateLight(frame);
    this.inst.ortho.value = camera.isOrthographicCamera ? 1 : 0;
    this.updateWorldMatrix(true, false);
    this.#motion(camera, frame);
    if (!this.ready) return;
    this.#sh(renderer, camera);
    this.#sort(renderer, camera);
  }

  /** This frame's and the last frame's matrices for the depth draw's motion (per camera). */
  #motion(camera, frame) {
    const proj = velocity.projectionMatrix ?? camera.projectionMatrix; // TRAA's unjittered one while it runs
    let c = this.cams.get(camera);
    if (!c) {
      c = { frame, view: camera.matrixWorldInverse.clone(), model: this.matrixWorld.clone(), proj: proj.clone() };
      Object.assign(c, { pView: c.view.clone(), pModel: c.model.clone(), pProj: c.proj.clone() });
      this.cams.set(camera, c);
    } else if (c.frame !== frame) {
      c.frame = frame;
      c.pView.copy(c.view), c.pModel.copy(c.model), c.pProj.copy(c.proj);
      c.view.copy(camera.matrixWorldInverse), c.model.copy(this.matrixWorld), c.proj.copy(proj);
    }
    this.inst.prevModelView.value.multiplyMatrices(c.pView, c.pModel);
    this.inst.prevProj.value.copy(c.pProj);
    this.inst.currProj.value.copy(proj);
  }

  #sh(renderer, camera) {
    if (this.src.degree === 0) return;
    const local = _v.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_m.copy(this.matrixWorld).invert());
    const low = quality === 'low';
    this.inst.shScale.value = low ? 0 : 1;
    const moved = local.distanceTo(this.shAt) > this.radius * SH_MOVE[quality];
    if (!moved && !this.shDirty) return;
    this.shDirty = false;
    this.shAt.copy(local);
    this.inst.cameraLocal.value.copy(local);
    if (this.shCompute) renderer.compute(this.shCompute);
  }

  #sortNeeded(camera) {
    _m.multiplyMatrices(camera.matrixWorldInverse, this.matrixWorld);
    const e = _m.elements;
    _dir.set(e[2], e[6], e[10]).normalize();
    const pos = _c.setFromMatrixPosition(camera.matrixWorld);
    const moved = pos.distanceTo(this.lastSortAt) > Math.max(0.5, this.radius * 0.1);
    return !this.sorted || moved || _dir.dot(this.lastDir) < SORT_DIRECTION;
  }

  /** The depth range the scan's bounds cover in this view (the sort's bins span it). */
  #range(camera, out) {
    this.inst.sortMatrix.value.multiplyMatrices(camera.matrixWorldInverse, this.matrixWorld);
    const sphere = this.geometry.boundingSphere;
    _v.copy(sphere.center).applyMatrix4(this.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
    _scale.setFromMatrixScale(this.matrixWorld);
    const r = sphere.radius * Math.max(_scale.x, _scale.y, _scale.z);
    const near = Math.max(camera.near ?? 0.01, -_v.z - r);
    out.set(near, Math.max(near + 0.0001, -_v.z + r));
    return out;
  }

  #sort(renderer, camera) {
    if (!this.#sortNeeded(camera)) return;
    const dir = _dir.clone(), at = _c.clone();
    if (!this.webgl) {
      this.#range(camera, this.inst.sortRange.value);
      this.sort.compute(renderer);
    } else if (camera === this.mainCamera) {
      // WebGL2: in the worker; the last order serves until the new one is in.
      if (!this.sortBusy) this.#sortInWorker(camera);
      return;
    } else if (camera.parent?.isCubeCamera) {
      return; // a reflection probe's face (water.js, now and then): the current order serves
    } else {
      this.#sortNow(camera); // a one-off view (the look tool's picture): at once
      return;
    }
    this.sorted = true;
    this.lastDir.copy(dir);
    this.lastSortAt.copy(at);
  }

  #sortNow(camera) {
    const range = this.#range(camera, new THREE.Vector2());
    this.sort.set(sortOnCpu(this.src.centers, this.src.count, this.inst.sortMatrix.value.elements, range.x, range.y));
    this.sorted = false; // the main view sorts again next frame
  }

  #sortInWorker(camera) {
    this.sortBusy = true;
    this.#sortNeeded(camera); // (sets _dir and _c for this view)
    const dir = _dir.clone(), at = _c.clone();
    const range = this.#range(camera, new THREE.Vector2());
    const key = `${this.id}:${nextId++}`;
    const out = this.spare;
    this.spare = null;
    const s = sources.get(this.url);
    return post({ t: 'sort', id: s?.id, key, m: [...this.inst.sortMatrix.value.elements], near: range.x, far: range.y, out }, `sort:${key}`, out ? [out.buffer] : [])
      .then((order) => {
        if (this.disposed) return;
        this.sort.set(order);
        this.spare = order;
        this.sorted = true;
        this.lastDir.copy(dir);
        this.lastSortAt.copy(at);
      })
      .catch((err) => console.warn('[splat] sort failed', err))
      .finally(() => (this.sortBusy = false));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    scans.delete(this);
    this.removeFromParent();
    this.material.dispose();
    this.depthMesh.material.dispose();
    this.geometry.dispose();
    const own = [...this.sort.attrs, this.inst.shAttr].filter(Boolean);
    setTimeout(() => own.forEach((a) => a.dispose?.()), 1500);
    release(this.url);
  }
}

/**
 * A placed copy of the scan at `url` (its file loads once, however many copies there are).
 * box: its bounds in the file's frame (Box3). Resolves once its data is on hand; the scan shows
 * itself when its pipelines are compiled (prepare).
 */
export async function createScan(url, { renderer, camera, scene, box }) {
  const webgl = !!renderer.backend?.isWebGLBackend;
  const s = acquire(url, webgl);
  let src;
  try {
    src = await s.ready;
  } catch (err) {
    release(url);
    throw err;
  }
  const scan = new SplatScan(src, { url, renderer, camera, scene, box });
  scan.prepare().catch((err) => {
    console.warn('[splat] preparing a scan failed; it shows when first drawn:', err);
    scan.ready = scan.visible = true;
  });
  return scan;
}
