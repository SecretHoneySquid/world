// City pedestrians ("walkers"): a crowd drawn with instancing and baked animation.
//
// Rendering. Each walker model is baked once (CrowdModel):
//  - its meshes are merged into one geometry per material, with the bone indices of one shared
//    bone list (plain meshes ride on their node as a bone of their own);
//  - its walk cycle and its idle (own clip, else the shared library's, else a calm frame of the
//    walk) are sampled into ONE half-float texture: a row per frame, three texels (a 3x4 matrix)
//    per bone, in meters around the person's feet. Linear filtering blends the frames;
//  - two coarser copies of the geometry (vertex clustering) serve people further away.
// All people of one model are then ONE instanced draw per material and distance tier. Each
// instance carries its place, heading, scale, animation phases and tint; the vertex shader does
// the skinning from the texture. No mixers, no skeletons, no bone uploads per person. It also
// carries the last frame's place, heading and phases: with motion vectors (temporal AA on high and
// ultra) the shader skins that pose too, so the history follows the legs instead of smearing them.
// The shader exists twice: TSL nodes for WebGPU and GLSL (onBeforeCompile) for WebGL. Keep both
// in step.
//
// Tiers by distance: near (full mesh, casts shadows), mid and far (coarser meshes, no shadows,
// culled outside the view); nobody is drawn beyond RANGE.
//
// Behavior is a pure function of the shared clock, so every player sees the same people in the
// same places. A walker's odometer is u = start + speed * now + phase (focus mode changes speed
// and phase together, so nobody jumps). The walker follows a closed tour around one, two or
// four blocks. Where the tour crosses a street it uses the crosswalk: the walker waits at the
// curb for the walk signal (street-signals.js), crosses, and spends what is left of its fixed
// waiting budget standing at a meeting spot on the next block, so its lap always takes the same
// odometer distance. Some walkers also pause at meeting spots by themselves; people who stand
// at one spot face each other.
// The legs follow the distance walked (stride.js measures the stride), so feet never slide.

import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { instantiateModel, findClip, inPlace } from './assets.js';
import { naturalSpeed, calmTime } from './stride.js';
import { libraryClips } from './anims.js';
import { GPU } from './gpu.js';
import { streetSignals, CYCLE, HALF } from './street-signals.js';

const NODES = GPU.on ? await import('three/webgpu') : null;
const TSL = GPU.on ? await import('three/tsl') : null;

const MID_LANE = 2.3; // middle of the 4.5 m sidewalk
const CORNER_R = 1.1; // people round the corners
const CURB_GAP = 0.4; // they wait this far from the roadway
const WAIT_BUDGET = 40; // seconds a crossing may cost (at the curb, the rest at a meeting spot)
const BLEND = 0.45; // seconds between walking and standing
const INST = 20; // floats per drawn person (CrowdModel tiers: wPose, wAnim, wTint, wPrev, wPrevAnim)
const TINTS = [
  [1, 1, 1], [1, 1, 1], [0.86, 0.9, 1.04], [1.04, 0.93, 0.84], [0.78, 0.78, 0.8], [0.9, 1.0, 0.9],
  [1.02, 0.86, 0.86], [0.72, 0.77, 0.92], [1.02, 0.98, 0.86], [0.62, 0.62, 0.64], [0.93, 0.85, 0.98], [0.85, 0.97, 1.0],
];

const mod = (a, n) => ((a % n) + n) % n;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const ramp = (t) => {
  const k = clamp01(t / BLEND);
  return k * k * (3 - 2 * k);
};
const dip = (seconds) => clamp01(seconds / 1.2); // a stop this short is hardly a stop

// ---- baking a model -------------------------------------------------------------------------

/** Does the color map really use its alpha channel? 'opaque' | 'cutout' | 'blend'. */
function alphaUse(material) {
  if (material.opacity < 0.95) return 'blend';
  if (!material.transparent && !(material.alphaTest > 0)) return 'opaque';
  const img = material.map?.image;
  if (!img?.width) return 'opaque';
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, 128, 128);
    const d = g.getImageData(0, 0, 128, 128).data;
    let low = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 200) low++;
    return low < 8 ? 'opaque' : 'cutout';
  } catch {
    return 'cutout';
  }
}

/** Merged crowd geometry of some meshes: bind-space positions and normals, uv, bone indices and weights. */
function mergeSkinned(items) {
  let nv = 0, ni = 0;
  for (const it of items) {
    nv += it.geometry.attributes.position.count;
    ni += it.geometry.index ? it.geometry.index.count : it.geometry.attributes.position.count;
  }
  const out = { position: new Float32Array(nv * 3), normal: new Float32Array(nv * 3), uv: new Float32Array(nv * 2), bones: new Float32Array(nv * 4), weights: new Float32Array(nv * 4), index: new Uint32Array(ni) };
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  let vo = 0, io = 0;
  for (const it of items) {
    const g = it.geometry;
    const pos = g.attributes.position, nor = g.attributes.normal, uv = g.attributes.uv;
    const si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
    nm.getNormalMatrix(it.bind);
    for (let i = 0; i < pos.count; i++) {
      const k = vo + i;
      v.fromBufferAttribute(pos, i).applyMatrix4(it.bind);
      out.position.set([v.x, v.y, v.z], k * 3);
      if (nor) v.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
      else v.set(0, 1, 0);
      out.normal.set([v.x, v.y, v.z], k * 3);
      if (uv) out.uv.set([uv.getX(i), uv.getY(i)], k * 2);
      if (it.map && si && sw) {
        let sum = 0;
        for (let c = 0; c < 4; c++) sum += Math.max(0, sw.getComponent(i, c));
        if (sum > 1e-6) {
          for (let c = 0; c < 4; c++) {
            const w = Math.max(0, sw.getComponent(i, c)) / sum;
            out.bones[k * 4 + c] = w > 0 ? it.map[si.getComponent(i, c)] : 0;
            out.weights[k * 4 + c] = w;
          }
        } else {
          out.bones[k * 4] = it.map[si.getComponent(i, 0)] ?? 0;
          out.weights[k * 4] = 1;
        }
      } else {
        out.bones[k * 4] = it.bone;
        out.weights[k * 4] = 1;
      }
    }
    if (g.index) for (let i = 0; i < g.index.count; i++) out.index[io++] = g.index.getX(i) + vo;
    else for (let i = 0; i < pos.count; i++) out.index[io++] = i + vo;
    vo += pos.count;
  }
  return out;
}

/** Positions of a merged geometry in a baked pose (row `row` of the matrices), in meters. */
function posed(geo, mats, bonesPerRow, row) {
  const n = geo.position.length / 3;
  const out = new Float32Array(n * 3);
  const base = row * bonesPerRow * 12;
  for (let i = 0; i < n; i++) {
    const x = geo.position[i * 3], y = geo.position[i * 3 + 1], z = geo.position[i * 3 + 2];
    let px = 0, py = 0, pz = 0;
    for (let c = 0; c < 4; c++) {
      const w = geo.weights[i * 4 + c];
      if (!w) continue;
      const m = base + geo.bones[i * 4 + c] * 12;
      px += w * (mats[m] * x + mats[m + 1] * y + mats[m + 2] * z + mats[m + 3]);
      py += w * (mats[m + 4] * x + mats[m + 5] * y + mats[m + 6] * z + mats[m + 7]);
      pz += w * (mats[m + 8] * x + mats[m + 9] * y + mats[m + 10] * z + mats[m + 11]);
    }
    out.set([px, py, pz], i * 3);
  }
  return out;
}

/**
 * A coarser copy: vertices that share a cell (cell meters, in the posed shape) become one.
 * Vertices far apart in the texture or facing opposite ways stay apart, so seams and thin
 * parts keep their look.
 */
function cluster(geo, pose, cell) {
  const n = geo.position.length / 3;
  const cells = new Map();
  const remap = new Uint32Array(n);
  const sum = [];
  for (let i = 0; i < n; i++) {
    const xi = Math.floor(pose[i * 3] / cell) + 512, yi = Math.floor(pose[i * 3 + 1] / cell) + 512, zi = Math.floor(pose[i * 3 + 2] / cell) + 512;
    const oct = (geo.normal[i * 3] > 0 ? 1 : 0) | (geo.normal[i * 3 + 1] > 0 ? 2 : 0) | (geo.normal[i * 3 + 2] > 0 ? 4 : 0);
    const ub = (Math.floor(mod(geo.uv[i * 2], 1) * 6) * 6 + Math.floor(mod(geo.uv[i * 2 + 1], 1) * 6)) | 0;
    const key = ((xi & 1023) + (yi & 1023) * 1024 + (zi & 1023) * 1048576) * 512 + ub * 8 + oct;
    let id = cells.get(key);
    if (id === undefined) {
      id = sum.length;
      cells.set(key, id);
      sum.push({ first: i, n: 0, p: [0, 0, 0], nrm: [0, 0, 0] });
    }
    const s = sum[id];
    s.n++;
    for (let c = 0; c < 3; c++) {
      s.p[c] += geo.position[i * 3 + c];
      s.nrm[c] += geo.normal[i * 3 + c];
    }
    remap[i] = id;
  }
  const m = sum.length;
  const out = { position: new Float32Array(m * 3), normal: new Float32Array(m * 3), uv: new Float32Array(m * 2), bones: new Float32Array(m * 4), weights: new Float32Array(m * 4), index: null };
  sum.forEach((s, k) => {
    const len = Math.hypot(...s.nrm) || 1;
    for (let c = 0; c < 3; c++) {
      out.position[k * 3 + c] = s.p[c] / s.n;
      out.normal[k * 3 + c] = s.nrm[c] / len;
    }
    out.uv.set(geo.uv.subarray(s.first * 2, s.first * 2 + 2), k * 2);
    out.bones.set(geo.bones.subarray(s.first * 4, s.first * 4 + 4), k * 4);
    out.weights.set(geo.weights.subarray(s.first * 4, s.first * 4 + 4), k * 4);
  });
  const idx = [];
  for (let i = 0; i < geo.index.length; i += 3) {
    const a = remap[geo.index[i]], b = remap[geo.index[i + 1]], c = remap[geo.index[i + 2]];
    if (a !== b && b !== c && a !== c) idx.push(a, b, c);
  }
  out.index = new Uint32Array(idx);
  return out;
}

function toBufferGeometry(geo) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(geo.position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(geo.normal, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(geo.uv, 2));
  g.setAttribute('wBones', new THREE.BufferAttribute(geo.bones, 4));
  g.setAttribute('wWeights', new THREE.BufferAttribute(geo.weights, 4));
  const n = geo.position.length / 3;
  g.setIndex(new THREE.BufferAttribute(n > 65535 ? geo.index : Uint16Array.from(geo.index), 1));
  return g;
}

// ---- materials: the same skinning in TSL (WebGPU) and GLSL (WebGL) --------------------------

const MATERIAL_SLOTS = ['color', 'map', 'roughness', 'metalness', 'roughnessMap', 'metalnessMap', 'normalMap', 'normalScale', 'emissive', 'emissiveMap', 'emissiveIntensity', 'envMapIntensity', 'side', 'opacity', 'name'];

/** Clothes take the instance tint; skin tones are left alone (tint: 1 by color, 0 never). */
const tintMode = (material) => (/skin|body|face|head|eye|teeth|tongue|lash|brow|hair/i.test(material.name) && !/cloth|shirt|pant|jacket|dress|suit|coat|shoe/i.test(material.name) ? 0 : 1);

function styleMaterial(m, src) {
  for (const k of MATERIAL_SLOTS) {
    if (src[k] === undefined) continue;
    if (src[k]?.isColor || src[k]?.isVector2) m[k].copy(src[k]);
    else m[k] = src[k];
  }
  // Walker models often come "transparent" without using it: opaque draws once, sorts cheaply
  // and writes depth. Real cut-outs (hair cards) are alpha-tested.
  const use = alphaUse(src);
  m.transparent = use === 'blend';
  m.depthWrite = use !== 'blend';
  m.alphaTest = use === 'cutout' ? 0.5 : 0;
  if (use === 'opaque') m.opacity = 1;
  return m;
}

function nodeMaterial(src, bake) {
  const { Fn, attribute, texture, vec2, vec3, vec4, float, mix, dot, cos, sin, normalize, smoothstep, max, min, normalLocal, positionGeometry, normalGeometry, positionPrevious, materialColor } = TSL;
  const m = styleMaterial(new NODES.MeshStandardNodeMaterial(), src);
  const { W, H } = bake;
  m.positionNode = Fn((builder) => {
    const pose = attribute('wPose', 'vec4'), anim = attribute('wAnim', 'vec4');
    const bones = attribute('wBones', 'vec4'), weights = attribute('wWeights', 'vec4');
    // The vertex's 3x4 skinning rows for an animation state a (walk phase, idle phase, idle weight).
    const skinRows = (a) => {
      const vWalk = a.x.mul(bake.walkN).add(bake.walkRow + 0.5).div(H);
      const vIdle = a.y.mul(bake.idleN).add(bake.idleRow + 0.5).div(H);
      const row = (bone, r) => {
        const u = bone.mul(3).add(r + 0.5).div(W);
        return mix(texture(bake.texture, vec2(u, vWalk)).level(0), texture(bake.texture, vec2(u, vIdle)).level(0), a.z);
      };
      return [0, 1, 2].map((r) => {
        let sum = null;
        for (const c of ['x', 'y', 'z', 'w']) {
          const part = row(bones[c], r).mul(weights[c]);
          sum = sum ? sum.add(part) : part;
        }
        return sum.toVar();
      });
    };
    const p = vec4(positionGeometry, 1);
    // Skinned, scaled, turned to the heading and moved to the person's place.
    const placed = (rows, heading, at) => {
      const sk = vec3(dot(rows[0], p), dot(rows[1], p), dot(rows[2], p)).mul(anim.w);
      const c = cos(heading), s = sin(heading);
      return vec3(sk.x.mul(c).add(sk.z.mul(s)), sk.y, sk.z.mul(c).sub(sk.x.mul(s))).add(at);
    };
    const rows = skinRows(anim);
    const n = vec3(dot(rows[0].xyz, normalGeometry), dot(rows[1].xyz, normalGeometry), dot(rows[2].xyz, normalGeometry));
    const c = cos(pose.w), s = sin(pose.w);
    normalLocal.assign(normalize(vec3(n.x.mul(c).add(n.z.mul(s)), n.y, n.z.mul(c).sub(n.x.mul(s)))));
    const out = placed(rows, pose.w, pose.xyz).toVar();
    if (builder.needsPreviousData()) {
      // Motion vectors (temporal AA, high and ultra): where this vertex was in the last frame, from
      // the person's previous place, heading and animation state (wPrev, wPrevAnim). With the camera's
      // motion only, the history of moving legs was smeared behind them ("ghost legs").
      const prev = attribute('wPrev', 'vec4'), prevAnim = attribute('wPrevAnim', 'vec4');
      positionPrevious.assign(placed(skinRows(prevAnim), prev.w, prev.xyz));
    }
    return out;
  })();
  if (tintMode(src)) {
    m.colorNode = Fn(() => {
      const mc = vec4(materialColor);
      const tint = attribute('wTint', 'vec4');
      const r = mc.r, g = mc.g, b = mc.b;
      // Skin tones (orange hues of middling saturation) keep their color.
      const chroma = max(r.sub(min(g, b)), 1e-4);
      const sat = chroma.div(max(r, 1e-4));
      const hue = g.sub(b).div(chroma);
      const skin = smoothstep(0.12, 0.3, sat).mul(smoothstep(0.85, 0.65, sat)).mul(smoothstep(0.1, 0.3, hue)).mul(smoothstep(0.9, 0.7, hue)).mul(smoothstep(0.02, 0.08, r));
      return vec4(mc.rgb.mul(mix(tint.rgb, vec3(1), skin)), src.map ? mc.a : float(1));
    })();
  }
  return m;
}

const GLSL_VERTEX = /* glsl */ `
attribute vec4 wPose;
attribute vec4 wAnim;
attribute vec4 wTint;
attribute vec4 wBones;
attribute vec4 wWeights;
uniform sampler2D wTex;
uniform vec4 wInfo;  // 1/W, 1/H, walk row + 0.5, walk frames
uniform vec4 wInfo2; // idle row + 0.5, idle frames
varying vec3 vWTint;
vec4 wRow(float bone, float r, float vWalk, float vIdle) {
  float u = (bone * 3.0 + r + 0.5) * wInfo.x;
  return mix(texture2D(wTex, vec2(u, vWalk)), texture2D(wTex, vec2(u, vIdle)), wAnim.z);
}
void wSkin(inout vec3 p, inout vec3 n) {
  float vWalk = (wInfo.z + wAnim.x * wInfo.w) * wInfo.y;
  float vIdle = (wInfo2.x + wAnim.y * wInfo2.y) * wInfo.y;
  vec4 r0 = vec4(0.0), r1 = vec4(0.0), r2 = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    float w = wWeights[i];
    r0 += w * wRow(wBones[i], 0.0, vWalk, vIdle);
    r1 += w * wRow(wBones[i], 1.0, vWalk, vIdle);
    r2 += w * wRow(wBones[i], 2.0, vWalk, vIdle);
  }
  vec4 q = vec4(p, 1.0);
  vec3 sk = vec3(dot(r0, q), dot(r1, q), dot(r2, q)) * wAnim.w;
  vec3 sn = vec3(dot(r0.xyz, n), dot(r1.xyz, n), dot(r2.xyz, n));
  float c = cos(wPose.w), s = sin(wPose.w);
  p = vec3(sk.x * c + sk.z * s, sk.y, sk.z * c - sk.x * s) + wPose.xyz;
  n = normalize(vec3(sn.x * c + sn.z * s, sn.y, sn.z * c - sn.x * s));
  vWTint = wTint.rgb;
}
`;
const GLSL_TINT = /* glsl */ `
{
  vec3 wc = diffuseColor.rgb;
  float chroma = max(wc.r - min(wc.g, wc.b), 1e-4);
  float sat = chroma / max(wc.r, 1e-4);
  float hue = (wc.g - wc.b) / chroma;
  float skin = smoothstep(0.12, 0.3, sat) * smoothstep(0.85, 0.65, sat) * smoothstep(0.1, 0.3, hue) * smoothstep(0.9, 0.7, hue) * smoothstep(0.02, 0.08, wc.r);
  diffuseColor.rgb *= mix(vWTint, vec3(1.0), skin);
}
`;

function patchGlsl(m, bake, { depth = false, tint = false } = {}) {
  const uniforms = {
    wTex: { value: bake.texture },
    wInfo: { value: new THREE.Vector4(1 / bake.W, 1 / bake.H, bake.walkRow + 0.5, bake.walkN) },
    wInfo2: { value: new THREE.Vector4(bake.idleRow + 0.5, bake.idleN, 0, 0) },
  };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\n${GLSL_VERTEX}`);
    if (depth) {
      shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', 'vec3 transformed = position;\nvec3 wN = vec3(0.0, 1.0, 0.0);\nwSkin(transformed, wN);');
    } else {
      shader.vertexShader = shader.vertexShader
        .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = normal;\nvec3 wP = position;\nwSkin(wP, objectNormal);')
        .replace('#include <begin_vertex>', 'vec3 transformed = wP;');
      if (tint) {
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWTint;')
          .replace('#include <map_fragment>', `#include <map_fragment>\n${GLSL_TINT}`);
      }
    }
  };
  m.customProgramCacheKey = () => `walkers|${depth}|${tint}`;
  return m;
}

function classicMaterials(src, bake) {
  const m = patchGlsl(styleMaterial(new THREE.MeshStandardMaterial(), src), bake, { tint: !!tintMode(src) });
  const d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: m.side });
  if (m.alphaTest > 0) {
    d.map = m.map;
    d.alphaTest = m.alphaTest;
  }
  patchGlsl(d, bake, { depth: true });
  return { material: m, depth: d };
}

/**
 * EXPERIMENT (?crowd=characters in the link, this page only): the crowd as generated John / Jane
 * Does (character.js) instead of the city's walker models. "char:<n>" is person n of the
 * validated randomizer, always the same one.
 */
const CROWD_CHARACTERS = new URLSearchParams(globalThis.location?.search ?? '').get('crowd') === 'characters' ? 10 : 0;
async function generatedCharacter(asset) {
  const C = await import('./character.js');
  const n = Number(asset.slice(5)) || 0;
  const data = await C.characterData();
  const spec = C.randomCharacter(data, { base: n % 2 ? 'jane' : 'john', rng: mulberry32(7001 + n * 977) });
  return C.instantiateCharacter(spec);
}

/** One walker model, baked for crowds. `tiers[t]` holds the meshes of distance tier t. */
class CrowdModel {
  static TIERS = 3;
  static CELLS = [0, 0.035, 0.1]; // vertex clustering per tier, meters

  constructor(spec, capacity, parent) {
    this.spec = spec;
    this.capacity = capacity;
    this.parent = parent;
    this.ready = false;
    this.failed = false;
    this.disposed = false;
    this.height = spec.height ?? 1.75;
    this.stride = 1.3; // meters walked per walk cycle
    this.idleT = 1;
    this.tiers = [];
    this.disposables = [];
    this.promise = this.#bake().catch((err) => {
      this.failed = true;
      console.warn('[walkers] model failed to load', spec.asset, err);
    });
  }

  async #bake() {
    const { spec } = this;
    const generated = spec.asset.startsWith('char:');
    const inst = generated ? await generatedCharacter(spec.asset) : await instantiateModel(spec.asset, { height: this.height, maxTexture: 1024, poseClip: 'walk' });
    if (this.disposed) return;
    if (generated) this.height = inst.size.y;
    const height = this.height;
    // An idle for standing: the model's own, else the shared library's (humanoid rigs).
    let idle = findClip(inst.clips, 'idle');
    if (!idle) {
      try {
        idle = (await libraryClips(inst, { kinds: ['idle'] })).find((c) => c.name === 'idle') ?? null;
      } catch {
        idle = null;
      }
      if (this.disposed) return;
    }
    const holder = new THREE.Group();
    const turn = new THREE.Group(); // models not modeled facing +Z
    turn.rotation.y = ((spec.yaw ?? 0) * Math.PI) / 180;
    turn.add(inst.root);
    holder.add(turn);
    holder.updateMatrixWorld(true);
    const src = findClip(inst.clips, 'walk') ?? inst.clips.find((c) => c.duration > 0.2) ?? inst.clips[0] ?? null;
    const walk = src ? inPlace(src, inst.root) : null;
    const mixer = inst.mixer;
    const natural = walk && mixer ? naturalSpeed(holder, mixer, walk) : null; // m/s the feet are animated for
    if (walk) this.stride = (natural ?? 1.3) * walk.duration;

    // One bone list for the whole model, and its meshes by material.
    const bones = []; // { node, inverse }
    const skeletons = []; // { skeleton, map }
    const byMaterial = new Map();
    const boneOf = (node, inverse) => bones.push({ node, inverse }) - 1;
    inst.root.traverse((o) => {
      if (!o.isMesh || !o.visible || !o.geometry?.attributes.position) return;
      const material = Array.isArray(o.material) ? o.material[0] : o.material;
      if (!material) return;
      const item = { geometry: o.geometry, bind: new THREE.Matrix4(), map: null, bone: 0 };
      if (o.isSkinnedMesh && o.skeleton && o.geometry.attributes.skinIndex) {
        const sk = o.skeleton;
        let known = skeletons.find((s) => s.skeleton.bones.length === sk.bones.length && s.skeleton.bones.every((b, i) => b === sk.bones[i]) && s.skeleton.boneInverses.every((m, i) => m.equals(sk.boneInverses[i])));
        if (!known) {
          known = { skeleton: sk, map: sk.bones.map((b, i) => boneOf(b, sk.boneInverses[i])) };
          skeletons.push(known);
        }
        item.map = known.map;
        item.bind.copy(o.bindMatrix);
      } else item.bone = boneOf(o, new THREE.Matrix4());
      if (!byMaterial.has(material)) byMaterial.set(material, []);
      byMaterial.get(material).push(item);
    });
    if (!bones.length) throw new Error('nothing to draw');

    // The animation texture: a block of rows per clip, the last row repeating the first.
    const nb = bones.length;
    const walkN = walk && mixer ? Math.min(64, Math.max(12, Math.round(walk.duration * 30))) : 0;
    const idleClip = idle && mixer ? idle : null;
    const idleN = idleClip ? Math.min(96, Math.max(8, Math.round(idleClip.duration * 10))) : 0;
    const H = walkN + 1 + idleN + 1;
    const W = nb * 3;
    const mats = new Float32Array(H * nb * 12);
    const m4 = new THREE.Matrix4();
    const sample = (row) => {
      holder.updateMatrixWorld(true);
      bones.forEach((b, i) => {
        const e = m4.multiplyMatrices(b.node.matrixWorld, b.inverse).elements;
        mats.set([e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]], (row * nb + i) * 12);
      });
    };
    const play = (clip, n, row0) => {
      mixer.stopAllAction();
      const action = mixer.clipAction(clip);
      action.reset().play();
      for (let f = 0; f <= n; f++) {
        action.time = ((f % n) / n) * clip.duration;
        mixer.update(0);
        sample(row0 + f);
      }
      action.stop();
    };
    if (walkN) play(walk, walkN, 0);
    else sample(0);
    if (idleN) play(idleClip, idleN, walkN + 1);
    else if (walkN) {
      // No idle anywhere: the calmest frame of the walk, held.
      const action = mixer.clipAction(walk);
      action.reset().play();
      action.time = calmTime(holder, mixer, walk);
      mixer.update(0);
      sample(walkN + 1);
      action.stop();
    } else sample(1);
    mixer?.stopAllAction();
    this.idleT = idleClip?.duration ?? 1;

    const half = new Uint16Array(W * H * 4);
    for (let i = 0; i < mats.length; i++) half[i] = THREE.DataUtils.toHalfFloat(mats[i]);
    const texture = new THREE.DataTexture(half, W, H, THREE.RGBAFormat, THREE.HalfFloatType);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    this.disposables.push(texture);
    const bake = { texture, W, H, walkRow: 0, walkN, idleRow: walkN + 1, idleN };
    this.bake = bake;

    // Per tier: instance attributes shared by the tier's meshes (one mesh per material), interleaved in
    // ONE buffer (INST floats per person: wPose, wAnim, wTint, wPrev, wPrevAnim): with the geometry's
    // five that stays within WebGPU's eight vertex buffers.
    for (let t = 0; t < CrowdModel.TIERS; t++) {
      const data = new THREE.InstancedInterleavedBuffer(new Float32Array(this.capacity * INST), INST, 1);
      data.setUsage(THREE.DynamicDrawUsage);
      const at = (offset) => new THREE.InterleavedBufferAttribute(data, 4, offset);
      this.tiers.push({ data, attrs: { wPose: at(0), wAnim: at(4), wTint: at(8), wPrev: at(12), wPrevAnim: at(16) }, count: 0, meshes: [], tris: 0 });
    }
    this.tris = [0, 0, 0];
    for (const [material, items] of byMaterial) {
      const full = mergeSkinned(items);
      const pose = posed(full, mats, nb, 0);
      const made = GPU.on ? { material: nodeMaterial(material, bake), depth: null } : classicMaterials(material, bake);
      this.disposables.push(made.material, ...(made.depth ? [made.depth] : []));
      let prev = full, prevGeo = null;
      for (let t = 0; t < CrowdModel.TIERS; t++) {
        let geo = prev;
        if (t > 0) {
          const coarse = cluster(full, pose, CrowdModel.CELLS[t] * (height / 1.75));
          if (coarse.index.length < prev.index.length * 0.7 && coarse.index.length >= 300) geo = coarse;
        }
        const base = geo === prev && prevGeo ? prevGeo : toBufferGeometry(geo);
        if (base !== prevGeo) this.disposables.push(base);
        const tier = this.tiers[t];
        const g = new THREE.InstancedBufferGeometry();
        for (const [name, a] of Object.entries(base.attributes)) g.setAttribute(name, a);
        g.setIndex(base.index);
        for (const [name, a] of Object.entries(tier.attrs)) if (GPU.on || (name !== 'wPrev' && name !== 'wPrevAnim')) g.setAttribute(name, a);
        g.instanceCount = 0;
        this.disposables.push(g);
        const mesh = new THREE.Mesh(g, made.material);
        if (made.depth) mesh.customDepthMaterial = made.depth;
        mesh.frustumCulled = false; // the people are culled one by one (see Walkers.update)
        mesh.castShadow = t === 0;
        mesh.receiveShadow = true;
        mesh.visible = false;
        mesh.name = `walkers:${spec.asset}:${t}`;
        mesh.userData.noProbe = true; // (reflect-probe.js: people stay out of the reflection probe)
        this.parent.add(mesh);
        tier.meshes.push(mesh);
        this.tris[t] += geo.index.length / 3;
        prev = geo;
        prevGeo = base;
      }
    }
    // The copy used for baking is no longer needed.
    if (generated) inst.dispose();
    mixer?.uncacheRoot(mixer.getRoot());
    const used = new Set();
    inst.root.traverse((o) => o.isSkinnedMesh && used.add(o.skeleton));
    for (const s of used) s.dispose();
    if (this.disposed) return this.dispose();
    this.ready = true;
  }

  /** Before a frame's instances are written. */
  begin() {
    for (const t of this.tiers) t.count = 0;
  }

  /** A person drawn in tier t; prev: [x, z, heading, walk phase, idle phase, idle] of the last frame. */
  add(t, x, y, z, heading, walkPhase, idlePhase, idle, scale, tint, prev) {
    const tier = this.tiers[t];
    if (tier.count >= this.capacity) return;
    const k = tier.count++ * INST;
    const a = tier.data.array;
    a[k] = x;
    a[k + 1] = y;
    a[k + 2] = z;
    a[k + 3] = heading;
    a[k + 4] = walkPhase;
    a[k + 5] = idlePhase;
    a[k + 6] = idle;
    a[k + 7] = scale;
    a[k + 8] = tint[0];
    a[k + 9] = tint[1];
    a[k + 10] = tint[2];
    a[k + 12] = prev[0];
    a[k + 13] = y;
    a[k + 14] = prev[1];
    a[k + 15] = prev[2];
    a[k + 16] = prev[3];
    a[k + 17] = prev[4];
    a[k + 18] = prev[5];
  }

  /** After a frame's instances are written: upload what is used. */
  end() {
    for (const tier of this.tiers) {
      for (const mesh of tier.meshes) {
        mesh.geometry.instanceCount = tier.count;
        mesh.visible = tier.count > 0;
      }
      if (!tier.count) continue;
      tier.data.clearUpdateRanges();
      tier.data.addUpdateRange(0, tier.count * INST);
      tier.data.needsUpdate = true;
    }
  }

  dispose() {
    this.disposed = true;
    this.ready = false;
    for (const tier of this.tiers) for (const mesh of tier.meshes) this.parent.remove(mesh);
    for (const d of this.disposables) d.dispose();
    this.tiers = [];
    this.disposables = [];
  }
}

// ---- who walks where ------------------------------------------------------------------------

/**
 * Pedestrians of a city. Where everyone is follows from the shared clock (same for all
 * players); the ones within RANGE of the camera are drawn, at most MAX.
 *   new Walkers(L, y, models, overrides, parent, seed, { allowed })
 *   refresh(models, overrides) · update(dt, camera, now) · candidates() · position(idx) · info(idx) · dispose()
 */
export class Walkers {
  static MAX = 320; // people drawn at once
  static RANGE = 185; // meters
  static NEAR = 26; // full mesh and shadows within this distance
  static MID = 72;
  static PICK = 90; // candidates() for focus mode: people this close
  static SCAN = 0.3; // seconds in which everyone is checked for nearness once (update)

  constructor(L, y, models, overrides, parent, seed, { allowed = (m) => !!m?.asset } = {}) {
    this.L = L;
    this.y = y;
    this.parent = parent;
    this.allowed = allowed;
    this.sig = streetSignals(L);
    this.nz = L.roadsZ.length - 1; // blocks along z; block index = i * nz + j
    this.nx = L.roadsX.length - 1;
    const rand = mulberry32(seed);
    // Everyone the city has (refresh() picks the models and leaves out removed ones).
    // The first people of each block are drawn exactly as before the crowds (same index, model
    // pick and pace), so walkers changed in focus mode stay who they were. More follow.
    this.all = [];
    const person = (block, frac, base, lane, pick) => {
      const idx = this.all.length;
      const own = mulberry32((Math.imul(idx + 1, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0);
      const p = { idx, block, base, lane, pick, speed: base, phase: 0, key: null, m: null, model: null, scale: 0.94 + own() * 0.12, tint: TINTS[Math.floor(own() * TINTS.length)], animOff: own(), dist2: 0 };
      this.#plan(p, own);
      p.start = frac * p.U;
      this.all.push(p);
    };
    L.blocks.forEach((b, i) => {
      const n = 4 + Math.floor(rand() * 5);
      for (let k = 0; k < n; k++) {
        const frac = rand(), dir = rand() < 0.5 ? 1 : -1, base = 1.1 + rand() * 0.5, lane = (rand() - 0.5) * 1.6, pick = rand();
        person(i, frac, base, lane * dir, pick);
      }
    });
    const more = mulberry32((seed * 7919 + 13) >>> 0);
    L.blocks.forEach((b, i) => {
      const n = Math.round((2 * (b.x2 - b.x1 + b.z2 - b.z1)) / 12);
      for (let k = 0; k < n; k++) person(i, more(), 1.05 + more() * 0.55, (more() - 0.5) * 1.7, more());
    });
    this.models = new Map(); // model key -> CrowdModel
    this.people = [];
    this.active = [];
    this.timer = 0;
    this.now = 0;
    this.drawn = [0, 0, 0];
    this.disposed = false;
    this.frustum = new THREE.Frustum();
    this.frame = 0; // frames drawn (people remember the last one they were drawn in)
    this.lastNow = null;
    this.scanAt = 0; // the nearness scan: next person to look at, the near ones found so far
    this.scanNear = [];
    this.refresh(models, overrides);
  }

  /**
   * The tour of one person: a closed path around one, two or four blocks, and where on it the
   * person stops ("groups": a wait of up to Wb odometer meters at path distance d0, then `len`
   * meters of walking (the crossing and on to a meeting spot), then the rest of Wb standing there).
   */
  #plan(p, rnd) {
    const { L } = this;
    const b = L.blocks[p.block];
    const dir = rnd() < 0.5 ? 1 : -1;
    // Which blocks: alone, with a neighbor, or a square of four.
    let i0 = b.i, i1 = b.i, j0 = b.j, j1 = b.j;
    const kind = rnd();
    const growX = () => {
      if (b.i + 1 < this.nx && (b.i === 0 || rnd() < 0.5)) i1++;
      else if (b.i > 0) i0--;
      else return false;
      return true;
    };
    const growZ = () => {
      if (b.j + 1 < this.nz && (b.j === 0 || rnd() < 0.5)) j1++;
      else if (b.j > 0) j0--;
      else return false;
      return true;
    };
    if (kind > 0.72) {
      growX();
      growZ();
    } else if (kind > 0.34) {
      if (rnd() < 0.5) growX() || growZ();
      else growZ() || growX();
    }
    const at = (i, j) => L.blocks[i * this.nz + j];
    const ins = MID_LANE + p.lane;
    const X1 = at(i0, j0).x1 + ins, Z1 = at(i0, j0).z1 + ins, X2 = at(i1, j1).x2 - ins, Z2 = at(i1, j1).z2 - ins;
    const corners = dir > 0 ? [[X1, Z1], [X2, Z1], [X2, Z2], [X1, Z2]] : [[X1, Z1], [X1, Z2], [X2, Z2], [X2, Z1]];
    const r = CORNER_R;
    const pts = [];
    const visits = []; // in walking order: { spot: path distance of the block side's meeting spot, sx, sz, lo, hi } and crossings between them
    const steps = [];
    let cum = 0;
    const push = (x, z) => {
      if (pts.length) cum += Math.hypot(x - pts[pts.length - 2], z - pts[pts.length - 1]);
      pts.push(x, z);
    };
    for (let k = 0; k < 4; k++) {
      const [ax, az] = corners[k], [bx, bz] = corners[(k + 1) % 4], [cx, cz] = corners[(k + 2) % 4];
      const len = Math.hypot(bx - ax, bz - az);
      const dx = (bx - ax) / len, dz = (bz - az) / len;
      const sx = ax + dx * r, sz = az + dz * r;
      push(sx, sz);
      const c0 = cum; // path distance at the start of the straight part
      const alongX = dx !== 0;
      const sgn = alongX ? dx : dz;
      const s0 = alongX ? sx : sz;
      const distAt = (coord) => c0 + (coord - s0) * sgn;
      // The blocks along this side, in walking order.
      const lo = alongX ? i0 : j0, hi = alongX ? i1 : j1;
      const minSide = alongX ? az === Z1 : ax === X1; // the side with the smaller z (or x)
      const other = alongX ? (minSide ? j0 : j1) : minSide ? i0 : i1;
      const side = alongX ? (minSide ? 0 : 2) : minSide ? 3 : 1;
      for (let q = sgn > 0 ? lo : hi; sgn > 0 ? q <= hi : q >= lo; q += sgn) {
        const blk = alongX ? at(q, other) : at(other, q);
        const b1 = alongX ? blk.x1 : blk.z1, b2 = alongX ? blk.x2 : blk.z2;
        // The side's meeting spot: the same place for everyone who walks there.
        const id = (blk.i * this.nz + blk.j) * 4 + side;
        const f = 0.3 + 0.4 * (((Math.imul(id + 11, 0x9e3779b1) >>> 8) & 0xffff) / 0xffff);
        const coord = b1 + (b2 - b1) * f;
        const lat = (alongX ? az : ax) + (minSide ? MID_LANE - ins : ins - MID_LANE);
        steps.push({ visit: true, d: distAt(coord), lo: distAt(sgn > 0 ? b1 : b2) + ins + r + 1, hi: distAt(sgn > 0 ? b2 : b1) - ins - r - 1, sx: alongX ? coord : lat, sz: alongX ? lat : coord });
        const last = sgn > 0 ? q === hi : q === lo;
        if (!last) {
          // Across the street to the next block, on the crosswalk.
          const edge = sgn > 0 ? b2 : b1;
          const mid = edge + (sgn * L.rw) / 2;
          steps.push({ visit: false, d: distAt(edge) - CURB_GAP, X: L.rw + 2 * CURB_GAP, id: alongX ? this.sig.crosswalkAt(mid, az) : this.sig.crosswalkAt(ax, mid) });
        }
      }
      // Up to the corner, then around it (a quarter turn as a curve).
      const ex = bx - dx * r, ez = bz - dz * r;
      push(ex, ez);
      const nl = Math.hypot(cx - bx, cz - bz);
      const fx = bx + ((cx - bx) / nl) * r, fz = bz + ((cz - bz) / nl) * r;
      for (const t of [0.2, 0.4, 0.6, 0.8]) push((1 - t) ** 2 * ex + 2 * t * (1 - t) * bx + t * t * fx, (1 - t) ** 2 * ez + 2 * t * (1 - t) * bz + t * t * fz);
      if (k === 3) push(fx, fz);
    }
    p.pts = Float32Array.from(pts);
    p.cum = new Float32Array(pts.length / 2);
    for (let k = 1; k < p.cum.length; k++) p.cum[k] = p.cum[k - 1] + Math.hypot(pts[k * 2] - pts[k * 2 - 2], pts[k * 2 + 1] - pts[k * 2 - 1]);
    p.P = p.cum[p.cum.length - 1];

    // Stops. After each crossing the walker goes on to the next side's meeting spot.
    const groups = [];
    const jitter = (s) => Math.min(Math.max(s.lo, s.d + (rnd() - 0.5) * 2.8), Math.max(s.lo, s.hi));
    const crossings = steps.filter((s) => !s.visit).length;
    steps.forEach((s, k) => {
      if (s.visit) return;
      const next = steps[k + 1]; // always a visit on the same side
      const d1 = Math.max(jitter(next), s.d + s.X + 2);
      next.used = true;
      groups.push({ d0: s.d, len: d1 - s.d, Wb: WAIT_BUDGET * p.base, id: s.id, X: s.X, pause: false, sx: next.sx, sz: next.sz });
    });
    // Pauses of their own: people who stay around their block stop more often, and a few linger.
    const free = steps.filter((s) => s.visit && !s.used);
    const pauses = crossings === 0 ? 1 + (rnd() < 0.45 ? 1 : 0) : rnd() < 0.35 ? 1 : 0;
    for (let k = 0; k < pauses && free.length; k++) {
      const s = free.splice(Math.floor(rnd() * free.length), 1)[0];
      const seconds = crossings === 0 && rnd() < 0.2 ? 60 + rnd() * 90 : 10 + rnd() * 30;
      const d = jitter(s);
      groups.push({ d0: d, len: 0, Wb: seconds * p.base, id: -1, X: 0, pause: true, sx: s.sx, sz: s.sz });
    }
    groups.sort((a, c) => a.d0 - c.d0);
    p.groups = [];
    let shift = 0, end = 0;
    for (const g of groups) {
      if (g.d0 < end + 2 || g.d0 + g.len > p.P - 1) continue;
      g.u0 = g.d0 + shift;
      shift += g.Wb;
      end = g.d0 + g.len;
      p.groups.push(g);
    }
    p.U = p.P + shift;
  }

  /**
   * Odometer meters the walker stands at the curb of group g on lap n before crossing: until
   * the walk signal comes and leaves time to cross, at most the budget. Timed for the walker's
   * own pace (focus mode's speed changes move the odometer, not this schedule).
   */
  #wait(p, g, n) {
    if (g.pause) return g.Wb;
    const sig = this.sig;
    const node = g.id >> 2;
    if (g.id < 0 || !sig.active || !(sig.mult > 0.05) || sig.control(node) !== 'signal') return 0;
    const ta = (g.u0 + n * p.U - p.start) / p.base; // when the walker reaches the curb
    const need = (g.X / p.base + 1) * sig.mult;
    const tt = mod(sig.clock(ta) - sig.offsets[node] - (g.id & 1) * HALF, CYCLE);
    const close = Math.max(HALF, CYCLE - need);
    const wait = tt >= HALF && tt <= close ? 0 : mod(HALF - tt, CYCLE) / sig.mult;
    return Math.min(wait * p.base, g.Wb);
  }

  /** Where the person is on the tour at `now`: fills `out` { s, lap, walk (1 walking .. 0 standing), spot, cross }. */
  #state(p, now, out) {
    const u = p.start + p.speed * now + p.phase;
    const U = p.U;
    const n = Math.floor(u / U);
    const ul = u - n * U;
    const sp = p.speed;
    const G = p.groups;
    let g = null, shift = 0, i = 0;
    for (; i < G.length; i++) {
      const q = G[i];
      if (ul < q.u0) break;
      if (ul < q.u0 + q.Wb + q.len) {
        g = q;
        break;
      }
      shift += q.Wb;
    }
    let s, walk = 1;
    out.spot = null;
    out.cross = -1;
    if (g) {
      const rel = ul - g.u0;
      const w = this.#wait(p, g, n);
      const d1 = dip(w / sp), d2 = dip((g.Wb - w) / sp);
      if (rel < w) {
        s = g.d0;
        walk = 1 - d1;
        if (g.pause) out.spot = g;
      } else if (rel < w + g.len) {
        s = g.d0 + rel - w;
        walk = 1 - Math.max(d1 * (1 - ramp((rel - w) / sp)), d2 * (1 - ramp((w + g.len - rel) / sp)));
        if (d2 > 0 && walk < 1 && rel - w > g.len / 2) out.spot = g;
      } else {
        s = g.d0 + g.len;
        walk = 1 - d2;
        out.spot = g;
      }
      if (g.id >= 0 && rel > w - sp && rel < w + g.X) out.cross = g.id;
    } else {
      s = ul - shift;
      const reach = BLEND * sp;
      if (G.length) {
        // Slowing into the next stop, or getting going after the last one.
        const next = i < G.length ? G[i] : G[0];
        const du = (i < G.length ? next.u0 : next.u0 + U) - ul;
        if (du < reach) {
          const w = this.#wait(p, next, i < G.length ? n : n + 1);
          const stop = dip((next.pause || w > 0 ? w : next.len > 0 ? 0 : next.Wb) / sp);
          walk = Math.min(walk, 1 - stop * (1 - ramp(du / sp)));
          if (next.pause) out.spot = next;
          if (next.id >= 0 && w < sp) out.cross = next.id;
        }
        const prev = i > 0 ? G[i - 1] : G[G.length - 1];
        const dv = ul - (i > 0 ? prev.u0 + prev.Wb + prev.len : prev.u0 + prev.Wb + prev.len - U);
        if (dv < reach) {
          const w = this.#wait(p, prev, i > 0 ? n : n - 1);
          walk = Math.min(walk, 1 - dip((prev.Wb - w) / sp) * (1 - ramp(dv / sp)));
        }
      }
    }
    out.s = s;
    out.lap = n;
    out.walk = walk;
    return out;
  }

  /** The point at path distance s: fills out.x, out.z. */
  #point(p, s, out) {
    const { cum, pts, P } = p;
    s = s < 0 ? s + P : s >= P ? s - P : s;
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (cum[m] <= s) lo = m;
      else hi = m;
    }
    const seg = cum[hi] - cum[lo];
    const t = seg > 0 ? (s - cum[lo]) / seg : 0;
    out.x = pts[lo * 2] + (pts[hi * 2] - pts[lo * 2]) * t;
    out.z = pts[lo * 2 + 1] + (pts[hi * 2 + 1] - pts[lo * 2 + 1]) * t;
    return out;
  }

  /** Place, heading and animation of a person at `now`: fills `out`. */
  #pose(p, now, out) {
    const st = this.#state(p, now, _st);
    this.#point(p, st.s, out);
    const a = this.#point(p, st.s - 0.35, _a), b = this.#point(p, st.s + 0.35, _b);
    let heading = Math.atan2(b.x - a.x, b.z - a.z);
    if (st.spot && st.walk < 1) {
      // Standing at a meeting spot: turned to the others there.
      const dx = st.spot.sx - out.x, dz = st.spot.sz - out.z;
      let face = Math.hypot(dx, dz) > 0.45 ? Math.atan2(dx, dz) : heading + 1.2;
      while (face - heading > Math.PI) face -= Math.PI * 2;
      while (face - heading < -Math.PI) face += Math.PI * 2;
      const k = 1 - st.walk;
      heading += (face - heading) * k * k * (3 - 2 * k);
    }
    out.heading = heading;
    out.walk = st.walk;
    out.cross = st.cross;
    out.dist = st.lap * p.P + st.s; // meters walked
    return out;
  }

  /**
   * The city's models and the single people changed in focus mode (prop_overrides["walker:<index>"]:
   * asset, height, hidden, speed, phase). Applied in place: nobody else moves.
   */
  refresh(models, overrides) {
    const key = (m) => `${m.asset}|${m.height ?? ''}|${m.yaw ?? 0}`;
    if (CROWD_CHARACTERS) models = Array.from({ length: CROWD_CHARACTERS }, (_, n) => ({ asset: `char:${n}` }));
    const used = new Map(); // model key -> model
    this.people = [];
    for (const p of this.all) {
      const o = overrides?.[`walker:${p.idx}`];
      if (o?.hidden) {
        p.key = null;
        continue;
      }
      p.m = o?.asset && this.allowed(o) ? o : models[Math.floor(p.pick * models.length)];
      p.key = key(p.m);
      used.set(p.key, p.m);
      p.speed = o?.speed ? Math.min(4, Math.max(0.3, o.speed)) : p.base;
      // Odometer = start + speed * clock + phase: focus mode sets the phase with a new speed,
      // so the person walks on from where they are.
      p.phase = o?.phase ?? 0;
      this.people.push(p);
    }
    this.byIdx = new Map(this.people.map((p) => [p.idx, p]));
    for (const [k, model] of this.models) {
      if (used.has(k)) continue;
      model.dispose();
      this.models.delete(k);
    }
    for (const [k, m] of used) if (!this.models.has(k)) this.models.set(k, new CrowdModel(m, Walkers.MAX, this.parent));
    for (const p of this.people) p.model = this.models.get(p.key);
    this.timer = 0; // choose who is drawn on the next frame
  }

  /** camera: the camera (people out of view are skipped), or just a position. */
  update(dt, camera, now) {
    this.now = now;
    const before = this.lastNow ?? now; // the shared clock at the last frame (motion vectors)
    this.lastNow = now;
    const frame = ++this.frame;
    const cam = camera.isCamera ? _cam.setFromMatrixPosition(camera.matrixWorld) : _cam.copy(camera);
    this.parent.updateWorldMatrix(true, false);
    const local = !this.parent.matrixWorld.equals(_identity);
    if (local) cam.applyMatrix4(_inv.copy(this.parent.matrixWorld).invert());
    // Who is near the camera: everyone is looked at once every SCAN seconds, a slice of the crowd
    // each frame (all at once after a refresh), so no single frame pays for thousands of people.
    const all = this.people, R2 = Walkers.RANGE ** 2;
    let todo;
    if (this.timer <= 0) {
      this.timer = Infinity; // (refresh() sets it to 0)
      this.scanAt = 0;
      this.scanNear = [];
      todo = all.length;
    } else todo = Math.max(1, Math.ceil((all.length * dt) / Walkers.SCAN));
    const end = Math.min(all.length, this.scanAt + todo);
    for (let k = this.scanAt; k < end; k++) {
      const p = all[k];
      const st = this.#state(p, now, _st);
      this.#point(p, st.s, _a);
      p.dist2 = (_a.x - cam.x) ** 2 + (_a.z - cam.z) ** 2;
      if (p.dist2 < R2) this.scanNear.push(p);
    }
    this.scanAt = end;
    if (end >= all.length) {
      const near = this.scanNear;
      if (near.length > Walkers.MAX) {
        near.sort((a, b) => a.dist2 - b.dist2);
        near.length = Walkers.MAX;
      }
      this.active = near;
      this.scanNear = [];
      this.scanAt = 0;
    }
    let cull = false;
    if (camera.isCamera) {
      cull = true;
      _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      if (local) _m.multiply(this.parent.matrixWorld);
      this.frustum.setFromProjectionMatrix(_m, camera.coordinateSystem, camera.reversedDepth);
    }
    for (const model of this.models.values()) if (model.ready) model.begin();
    const near2 = Walkers.NEAR ** 2, mid2 = Walkers.MID ** 2;
    const drawn = this.drawn;
    drawn[0] = drawn[1] = drawn[2] = 0;
    for (const p of this.active) {
      const model = p.model;
      const o = this.#pose(p, now, _pose);
      if (o.cross >= 0) this.sig.occupy(o.cross, now);
      if (!model?.ready) continue;
      const d2 = (o.x - cam.x) ** 2 + (o.z - cam.z) ** 2;
      p.dist2 = d2;
      const t = d2 < near2 ? 0 : d2 < mid2 ? 1 : 2;
      if (t > 0 && cull) {
        // Near people stay in for their shadows; the others only when in view.
        _sphere.center.set(o.x, this.y + model.height * 0.5, o.z);
        _sphere.radius = model.height * 0.75;
        if (!this.frustum.intersectsSphere(_sphere)) continue;
      }
      const stride = model.stride * p.scale;
      const walkPhase = mod(o.dist / stride + p.animOff, 1);
      const idlePhase = mod(now / model.idleT + p.animOff * 7, 1);
      // Last frame's place and pose (the motion vectors of high and ultra): kept from the last frame,
      // or, for someone not drawn then, where the shared clock had them.
      const q = (p.last ??= new Float32Array(6));
      if (p.lastFrame !== frame - 1) {
        const b = this.#pose(p, before, _prev);
        q[0] = b.x;
        q[1] = b.z;
        q[2] = b.heading;
        q[3] = mod(b.dist / stride + p.animOff, 1);
        q[4] = mod(before / model.idleT + p.animOff * 7, 1);
        q[5] = 1 - b.walk;
      }
      model.add(t, o.x, this.y, o.z, o.heading, walkPhase, idlePhase, 1 - o.walk, p.scale, p.tint, q);
      q[0] = o.x;
      q[1] = o.z;
      q[2] = o.heading;
      q[3] = walkPhase;
      q[4] = idlePhase;
      q[5] = 1 - o.walk;
      p.lastFrame = frame;
      drawn[t]++;
    }
    for (const model of this.models.values()) if (model.ready) model.end();
  }

  /** The people close by, for focus mode. */
  candidates() {
    const out = [];
    const R2 = Walkers.PICK ** 2;
    for (const p of this.active) {
      if (p.dist2 > R2 || !p.model?.ready) continue;
      const m = p.m;
      const o = this.#pose(p, this.now, _pose);
      const h = (m.height ?? 1.75) * p.scale;
      out.push({ prop: 'walker', idx: p.idx, asset: m.asset, height: m.height ?? 1.75, yaw: m.yaw ?? 0, pos: new THREE.Vector3(o.x, this.y, o.z), size: new THREE.Vector3(0.8, h, 0.8) });
    }
    return out;
  }

  position(idx) {
    return this.info(idx)?.pos ?? null;
  }

  info(idx) {
    const p = this.byIdx.get(idx);
    if (!p) return null;
    const o = this.#pose(p, this.now, _pose);
    return { pos: new THREE.Vector3(o.x, this.y, o.z), heading: o.heading, speed: p.speed, standing: o.walk < 0.5 };
  }

  /** Numbers for tests and tuning. */
  stats() {
    const models = [...this.models.values()];
    return { people: this.people.length, near: this.active.length, drawn: [...this.drawn], models: models.length, ready: models.filter((m) => m.ready).length, tris: models.map((m) => m.tris), meshes: models.reduce((n, m) => n + m.tiers.reduce((k, t) => k + t.meshes.length, 0), 0) };
  }

  dispose() {
    this.disposed = true;
    for (const model of this.models.values()) model.dispose();
    this.models.clear();
    this.active = [];
  }
}

const _st = { s: 0, lap: 0, walk: 1, spot: null, cross: -1 };
const _a = { x: 0, z: 0 }, _b = { x: 0, z: 0 };
const _pose = { x: 0, z: 0, heading: 0, walk: 1, cross: -1, dist: 0 }, _prev = { x: 0, z: 0, heading: 0, walk: 1, cross: -1, dist: 0 };
const _cam = new THREE.Vector3();
const _m = new THREE.Matrix4(), _inv = new THREE.Matrix4(), _identity = new THREE.Matrix4();
const _sphere = new THREE.Sphere();
