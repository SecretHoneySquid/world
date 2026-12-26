// Loads library assets served by our server (/assets/...): glTF models and PBR textures.
// Everything is cached, so a model used 500 times is downloaded and parsed once.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { GPU } from './gpu.js';
import { crisp, plausible } from './realism.js';
import { clipRole, isActionName, isTransitionName } from './stride.js';
import { carify, carifyScene, carPlainKey, carPlainMaterial } from './car-paint.js';
import { softAttach } from './soft.js';

// Node materials and TSL, for surfaceMaterial under WebGPU only: the WebGL page never loads them.
const NODES = GPU.on ? await import('three/webgpu') : null;

const gltfLoader = new GLTFLoader();
// The server sends library models optimized (server/optimize.js): meshopt-compressed geometry
// (EXT_meshopt_compression, KHR_mesh_quantization) and WebP textures, both read here in either
// renderer. MODEL_VERSION is in their URLs, so a browser never mixes them up with copies it cached
// before; ?orig=1 in the page URL asks for the original files instead (to compare).
gltfLoader.setMeshoptDecoder(MeshoptDecoder);
const MODEL_VERSION = 'o1';
const MODEL_QUERY = `?v=${MODEL_VERSION}${new URLSearchParams(location.search).get('orig') === '1' ? '&orig=1' : ''}`;

/**
 * Loads a model file. Quantized vertex data (KHR_mesh_quantization: the optimized models, some
 * Poly Pizza files) becomes plain float attributes right away: the game transforms, merges and
 * measures model geometry in many places (merging, wheels, physics hulls, crowds), and a matrix
 * applied to a normalized 16-bit position would clamp it to +-1. Same numbers, same picture; only
 * the download stays small. Skin indices and weights are left as they are.
 */
function loadFile(url, near = null) {
  return fetchModel(url, near)
    .then((data) => gltfLoader.parseAsync(data, THREE.LoaderUtils.extractUrlBase(url)))
    .then((gltf) => {
      if (gltf.parser?.json?.extensionsUsed?.includes('KHR_mesh_quantization')) floatGeometry(gltf.scene);
      fixTexChannels(gltf.scene, url);
      return gltf;
    });
}

/**
 * Maps that read a UV set the model does not really have. A glTF texture can name its UV set
 * (texCoord: three's texture.channel, attribute uv1, uv2...). Some community models point a map
 * at a set their meshes lack, or at one that is all zeros (a Sketchfab export reads its whole
 * roughness/metalness map at one texel that way, while its occlusion reads the same image with the
 * first set). Either way the map is not drawn as made: three samples one texel, and warns
 * ("Vertex attribute uv1 not found"). Such a map reads the first set (uv) instead, which is what
 * these models mean; a mesh without any UV set drops the map. One console note per model file.
 * GLTFLoader gives every texture with texCoord > 0 its own copy, so the channel is changed in place.
 */
function fixTexChannels(root, label) {
  const users = new Map(); // material -> geometries drawn with it
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    for (const m of [o.material].flat()) if (m) (users.get(m) ?? users.set(m, []).get(m)).push(o.geometry);
  });
  const usable = new Map(); // attribute -> has a real spread of coordinates
  const real = (a) => {
    if (!a) return false;
    if (!usable.has(a)) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < a.count; i++) {
        const x = a.getX(i), y = a.getY(i);
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      usable.set(a, x1 - x0 > 1e-6 || y1 - y0 > 1e-6);
    }
    return usable.get(a);
  };
  const notes = new Set();
  for (const [m, geos] of users) {
    for (const slot of MAP_SLOTS) {
      const t = m[slot];
      if (!t?.isTexture || !(t.channel > 0)) continue;
      const set = `uv${t.channel}`;
      if (geos.every((g) => real(g.attributes[set]))) continue;
      const why = geos.some((g) => g.attributes[set]) ? `${set} is empty` : `no ${set}`;
      if (geos.every((g) => real(g.attributes.uv))) {
        t.channel = 0;
        notes.add(`${m.name || m.type} ${slot}: ${why}, reads uv`);
      } else {
        for (const s of MAP_SLOTS) if (m[s] === t) m[s] = null; // (roughness and metalness share one texture)
        notes.add(`${m.name || m.type} ${slot}: ${why} and no uv, map dropped`);
      }
      m.needsUpdate = true;
    }
  }
  const file = label.replace(/\?.*$/, '');
  if (notes.size && !noted.has(file)) noted.add(file), console.info(`[assets] ${file}: texture UV sets fixed (${[...notes].join('; ')})`);
}
const noted = new Set(); // model files fixTexChannels has told about

// ---- download order -------------------------------------------------------------------------
//
// Model files are fetched a few at a time, nearest first: a world of 40 models would otherwise ask
// for all of them at once, in the order they were built, and on a slow connection the one beside
// the player could come last. A load may name where its model will stand (opts.near: a Vector3,
// or a function of the viewpoint giving a distance, e.g. to the nearest of many copies); those are
// ranked by their distance from the viewpoint (the camera, setViewpoint) when a slot frees up.
// Loads without a place (crowds, scatters) rank as if UNPLACED meters away: after the objects
// around the player, before the far ones. A slot is given back when the response starts arriving
// (the browser's own connection limit then keeps that order), or after SLOT_MS at most, so a model
// the server is still downloading from its library never holds the others up.
let viewpoint = null;
/** The point loads are ranked from (main.js passes the camera position, which moves with it). */
export const setViewpoint = (v) => (viewpoint = v);
const MAX_FETCHES = 4;
const UNPLACED = 150;
const SLOT_MS = 2000;
const waiting = [];
let active = 0;
let order = 0;
let pumpSoon = false;

function fetchModel(url, near) {
  return new Promise((resolve, reject) => {
    waiting.push({ url, near, order: order++, resolve, reject });
    // Let every load asked for in this task arrive before choosing (a whole world is built in one).
    if (!pumpSoon) (pumpSoon = true), setTimeout(pump, 0);
  });
}

function pump() {
  pumpSoon = false;
  while (active < MAX_FETCHES && waiting.length) {
    let best = 0, bestRank = Infinity;
    for (let i = 0; i < waiting.length; i++) {
      const w = waiting[i];
      const rank = (w.near && viewpoint ? (typeof w.near === 'function' ? w.near(viewpoint) : w.near.distanceTo(viewpoint)) : UNPLACED) + w.order * 1e-6;
      if (rank < bestRank) (bestRank = rank), (best = i);
    }
    const w = waiting.splice(best, 1)[0];
    active++;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      active--;
      pump();
    };
    const timer = setTimeout(release, SLOT_MS);
    fetch(w.url)
      .then((r) => {
        clearTimeout(timer);
        release();
        if (!r.ok) throw new Error(`${w.url}: ${r.status}`);
        return r.arrayBuffer();
      })
      .then(w.resolve, (err) => {
        clearTimeout(timer);
        release();
        w.reject(err);
      });
  }
}

function floatGeometry(root) {
  const done = new Map(); // attribute -> its float copy (attributes can be shared)
  const toFloat = (a) => {
    if (!a || (a.array instanceof Float32Array && !a.normalized && !a.isInterleavedBufferAttribute)) return a;
    let f = done.get(a);
    if (!f) {
      const n = a.count, k = a.itemSize, out = new Float32Array(n * k);
      for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) out[i * k + c] = a.getComponent(i, c);
      f = new THREE.BufferAttribute(out, k, false);
      f.name = a.name;
      done.set(a, f);
    }
    return f;
  };
  const geometries = new Set();
  root.traverse((o) => o.geometry && geometries.add(o.geometry));
  for (const g of geometries) {
    for (const [name, a] of Object.entries(g.attributes)) if (name !== 'skinIndex' && name !== 'skinWeight') g.setAttribute(name, toFloat(a));
    for (const [name, list] of Object.entries(g.morphAttributes)) g.morphAttributes[name] = list.map(toFloat);
  }
}

// Many older community models use the retired "specular-glossiness" material format,
// which three.js no longer reads (they would render plain white). Convert the basics:
// diffuse color/texture -> base color, glossiness -> roughness, never metallic.
gltfLoader.register((parser) => ({
  name: 'KHR_materials_pbrSpecularGlossiness',
  extendMaterialParams(index, params) {
    const ext = parser.json.materials[index]?.extensions?.KHR_materials_pbrSpecularGlossiness;
    if (!ext) return null;
    params.metalness = 0;
    params.roughness = Math.min(1, Math.max(0.35, 1 - (ext.glossinessFactor ?? 0.4)));
    if (ext.diffuseFactor) {
      params.color = new THREE.Color().setRGB(ext.diffuseFactor[0], ext.diffuseFactor[1], ext.diffuseFactor[2], THREE.LinearSRGBColorSpace);
      params.opacity = ext.diffuseFactor[3];
    }
    return ext.diffuseTexture ? parser.assignTexture(params, 'map', ext.diffuseTexture, THREE.SRGBColorSpace) : null;
  },
}));
const texLoader = new THREE.TextureLoader();
let anisotropy = 4;
export const setAnisotropy = (n) => (anisotropy = n);

// ---- textures & materials --------------------------------------------------

const texCache = new Map();
function texture(url, srgb) {
  let p = texCache.get(url);
  if (!p) {
    p = texLoader.loadAsync(url).then((t) => {
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = anisotropy;
      return t;
    }).catch(() => null);
    texCache.set(url, p);
  }
  return p;
}

/** Promise of a repeating texture (null if it failed to load). */
export const loadTexture = (url, srgb = true) => texture(url, srgb);

const SURFACE_MAPS = {
  ph: (id) => ({ map: `/assets/ph/tex/${id}/diff.jpg`, normalMap: `/assets/ph/tex/${id}/nor_gl.jpg`, roughnessMap: `/assets/ph/tex/${id}/rough.jpg` }),
  acg: (id) => ({ map: `/assets/acg/${id}/Color.jpg`, normalMap: `/assets/acg/${id}/NormalGL.jpg`, roughnessMap: `/assets/acg/${id}/Roughness.jpg` }),
};

const materialCache = new Map();

// ---- surface variation: hides the repeating tile on large tiled surfaces ----------
//
// Three variants, picked from the texture id:
//  1 "patches"    irregular textures (asphalt, plaster, concrete, gravel, grass): patches a few
//                 tiles wide show the texture at different random offsets, blended along soft
//                 seams (color, roughness and normal map move together). +1 sample per map.
//  2 "stains"     textures with a regular pattern (bricks, pavers, tiles, panels) that must stay
//                 aligned: only the large stains, which repeat every tile, are swapped for those
//                 of a rotated, enlarged copy. +2 samples of tiny mip levels.
//  3 "facade"     photo facades with windows (and a matching night map): tone variation only.
// All variants add a world-space tone/tint variation (about 40 m and 11 m features), and walls
// get a little grime near their foot.
// Two implementations with the same look: GLSL patched in with onBeforeCompile (WebGLRenderer) and
// TSL node graphs (WebGPURenderer, GPU.on; see surfaceGraph). Keep them in step.

const REGULAR_SURFACE = /brick|paver|pavement|tile|panel|cobble|plank|herringbone|block|sandstone|^concrete$/i;

function surfaceVariant(source, id, night) {
  let h = 2166136261;
  for (const ch of `${source}:${id}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const seed = (h >>> 0) / 4294967296;
  if (night || /^facade/i.test(id)) return { mode: 3, params: new THREE.Vector4(seed, 0.1, 0, 0) };
  // x: seed, y: tone variation, z: tint variation, w: grime at the foot of walls
  const params = new THREE.Vector4(seed, 0.24, 0.7, 0.16);
  return { mode: source === 'acg' || REGULAR_SURFACE.test(id) ? 2 : 1, params };
}

const SURF_VERT = /* glsl */ `
{
  vec4 srfW = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    srfW = batchingMatrix * srfW;
  #endif
  #ifdef USE_INSTANCING
    srfW = instanceMatrix * srfW;
  #endif
  vSrfW = ( modelMatrix * srfW ).xyz;
}`;

// srfTex / srfTexN return once (early returns made Direct3D's shader compiler, under ANGLE, warn
// X4000 "use of potentially uninitialized variable" on every surface shader).
const SURF_FRAG_PARS = /* glsl */ `
varying vec3 vSrfW;
uniform vec4 srfParams;
float srfHash( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.zyx + 31.32 );
  return fract( ( p.x + p.y ) * p.z );
}
float srfNoise( vec3 p ) {
  vec3 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  vec2 e = vec2( 1.0, 0.0 );
  return mix(
    mix( mix( srfHash( i ), srfHash( i + e.xyy ), f.x ), mix( srfHash( i + e.yxy ), srfHash( i + e.xxy ), f.x ), f.y ),
    mix( mix( srfHash( i + e.yyx ), srfHash( i + e.xyx ), f.x ), mix( srfHash( i + e.yxx ), srfHash( i + e.xxx ), f.x ), f.y ),
    f.z );
}
float srfNoise2( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float z = floor( srfParams.x * 97.0 );
  return mix( mix( srfHash( vec3( i, z ) ), srfHash( vec3( i + vec2( 1.0, 0.0 ), z ) ), f.x ),
              mix( srfHash( vec3( i + vec2( 0.0, 1.0 ), z ) ), srfHash( vec3( i + 1.0, z ) ), f.x ), f.y );
}
#if defined( USE_MAP ) && SURF_MODE == 1
  // Patch A and patch B: uv -> rot * uv + offset (explicit gradients, so no seams in the mips).
  vec2 srfOffA, srfOffB, srfDx, srfDy;
  mat2 srfRotA, srfRotB;
  float srfMix;
  vec4 srfA( sampler2D srfS, vec2 srfUv ) { return textureGrad( srfS, srfRotA * srfUv + srfOffA, srfRotA * srfDx, srfRotA * srfDy ); }
  vec4 srfB( sampler2D srfS, vec2 srfUv ) { return textureGrad( srfS, srfRotB * srfUv + srfOffB, srfRotB * srfDx, srfRotB * srfDy ); }
  vec4 srfTex( sampler2D srfS, vec2 srfUv ) {
    vec4 srfR = vec4( 0.0 );
    if ( srfMix <= 0.0 ) srfR = srfA( srfS, srfUv );
    else if ( srfMix >= 1.0 ) srfR = srfB( srfS, srfUv );
    else srfR = mix( srfA( srfS, srfUv ), srfB( srfS, srfUv ), srfMix );
    return srfR;
  }
  // Normal maps: turn the sampled tangent-space normal back by the patch rotation.
  vec4 srfNA( sampler2D srfS, vec2 srfUv ) { vec4 t = srfA( srfS, srfUv ); t.xy = ( ( t.xy * 2.0 - 1.0 ) * srfRotA ) * 0.5 + 0.5; return t; }
  vec4 srfNB( sampler2D srfS, vec2 srfUv ) { vec4 t = srfB( srfS, srfUv ); t.xy = ( ( t.xy * 2.0 - 1.0 ) * srfRotB ) * 0.5 + 0.5; return t; }
  vec4 srfTexN( sampler2D srfS, vec2 srfUv ) {
    vec4 srfR = vec4( 0.0 );
    if ( srfMix <= 0.0 ) srfR = srfNA( srfS, srfUv );
    else if ( srfMix >= 1.0 ) srfR = srfNB( srfS, srfUv );
    else srfR = mix( srfNA( srfS, srfUv ), srfNB( srfS, srfUv ), srfMix );
    return srfR;
  }
#else
  #define srfTex( srfS, srfUv ) texture2D( srfS, srfUv )
  #define srfTexN( srfS, srfUv ) texture2D( srfS, srfUv )
#endif
`;

const SURF_MAP = {
  // Patches with random offsets (and, on floors, random turns so cracks and streaks change
  // direction; walls keep theirs, streaks run down). Seams follow the texture: the brighter
  // sample wins.
  1: /* glsl */ `
  srfDx = dFdx( vMapUv );
  srfDy = dFdy( vMapUv );
  float srfK = ( srfNoise2( vMapUv * 0.17 ) * 0.7 + srfNoise2( vMapUv * 0.53 + 7.1 ) * 0.3 ) * 3.0 + srfParams.x;
  float srfI = floor( srfK ), srfF = fract( srfK );
  srfOffA = fract( vec2( 0.7548777, 0.5698403 ) * srfI );
  srfOffB = fract( vec2( 0.7548777, 0.5698403 ) * ( srfI + 1.0 ) );
  float srfTurn = step( 0.7, abs( srfFn.y ) ) * 6.2831853;
  float srfAa = srfTurn * fract( srfI * 0.618034 + srfParams.x ), srfAb = srfTurn * fract( ( srfI + 1.0 ) * 0.618034 + srfParams.x );
  srfRotA = mat2( cos( srfAa ), sin( srfAa ), -sin( srfAa ), cos( srfAa ) );
  srfRotB = mat2( cos( srfAb ), sin( srfAb ), -sin( srfAb ), cos( srfAb ) );
  vec4 sampledDiffuseColor;
  if ( srfF < 0.15 ) {
    srfMix = 0.0;
    sampledDiffuseColor = srfA( map, vMapUv );
  } else if ( srfF > 0.85 ) {
    srfMix = 1.0;
    sampledDiffuseColor = srfB( map, vMapUv );
  } else {
    vec4 srfCa = srfA( map, vMapUv ), srfCb = srfB( map, vMapUv );
    srfMix = smoothstep( 0.3, 0.7, srfF - clamp( dot( srfCa.rgb - srfCb.rgb, vec3( 0.6 ) ), -0.15, 0.15 ) );
    sampledDiffuseColor = mix( srfCa, srfCb, srfMix );
  }`,
  // Keep the pattern, swap the large stains: multiply by (low-pass of a rotated 0.41x copy) /
  // (low-pass of this sample). The low pass is a mip level with ~11 texels per tile (or coarser).
  2: /* glsl */ `
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  vec2 srfSize = vec2( textureSize( map, 0 ) );
  vec2 srfGx = dFdx( vMapUv ) * srfSize, srfGy = dFdy( vMapUv ) * srfSize;
  float srfLevel = max( log2( srfSize.x ) - 3.5, 0.5 * log2( max( max( dot( srfGx, srfGx ), dot( srfGy, srfGy ) ), 1e-8 ) ) + 1.0 );
  vec2 srfUvB = mat2( 0.799, 0.602, -0.602, 0.799 ) * vMapUv * 0.41 + vec2( 0.37, 0.71 ) + srfParams.x * 5.0;
  vec3 srfLowA = textureLod( map, vMapUv, srfLevel ).rgb;
  vec3 srfLowB = textureLod( map, srfUvB, srfLevel ).rgb;
  sampledDiffuseColor.rgb *= mix( vec3( 1.0 ), clamp( ( srfLowB + 0.03 ) / ( srfLowA + 0.03 ), 0.6, 1.6 ), 0.8 );`,
  3: /* glsl */ `
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );`,
};

const SURF_TONE = /* glsl */ `
  diffuseColor *= sampledDiffuseColor;
  // World-space tone and tint (features of ~37 m, ~11 m and ~3 m): no two stretches of road or
  // wall look the same. A bit stronger on floors, where long roads show it most.
  vec3 srfP = vSrfW + srfParams.x * 97.0;
  float srfN1 = srfNoise( srfP * 0.027 );
  float srfN2 = srfNoise( srfP * 0.09 + 3.7 );
  float srfN3 = srfNoise( srfP * 0.31 + 9.1 );
  float srfTone = clamp( ( srfN1 - 0.5 ) * 1.4 + ( srfN2 - 0.5 ) * 0.6 + ( srfN3 - 0.5 ) * 0.35, -0.6, 0.6 ) * ( 1.0 + 0.35 * step( 0.7, abs( srfFn.y ) ) );
  vec3 srfTint = mix( vec3( 1.04, 1.0, 0.95 ), vec3( 0.96, 1.0, 1.05 ), smoothstep( 0.3, 0.7, srfN1 - srfN2 + 0.5 ) );
  diffuseColor.rgb *= ( 1.0 + srfParams.y * srfTone ) * mix( vec3( 1.0 ), srfTint, srfParams.z );
  #if SURF_MODE != 3
  {
    // Grime at the foot of walls. Wall UVs start v = 0 at the wall's base, so the height
    // above it is v * (meters per tile), and meters per tile comes from screen derivatives.
    vec2 srfGw = vec2( dFdx( vSrfW.y ), dFdy( vSrfW.y ) );
    vec2 srfGv = vec2( dFdx( vMapUv.y ), dFdy( vMapUv.y ) );
    float srfLw = length( srfGw ), srfLv = length( srfGv );
    float srfH = vMapUv.y * srfLw / max( srfLv, 1e-7 );
    float srfUp = step( 0.97 * srfLw * srfLv + 1e-12, dot( srfGw, srfGv ) ); // v runs straight up
    float srfWall = ( 1.0 - smoothstep( 0.2, 0.5, abs( srfFn.y ) ) ) * srfUp * step( -0.05, srfH );
    float srfG = 1.0 - smoothstep( 0.0, 1.2 + 0.8 * srfN2, srfH );
    diffuseColor.rgb *= 1.0 - srfParams.w * srfWall * srfG * srfG * vec3( 0.85, 1.0, 1.2 );
  }
  #endif`;

function installSurfaceVariation(m, source, id, night) {
  const { mode, params } = surfaceVariant(source, id, night);
  // Lighter patches are a little smoother (worn), so the variation also shows in reflections.
  const roughnessChunk =
    THREE.ShaderChunk.roughnessmap_fragment.replace('texture2D( roughnessMap, vRoughnessMapUv )', 'srfTex( roughnessMap, vRoughnessMapUv )') +
    '\n#ifdef USE_MAP\n  roughnessFactor = clamp( roughnessFactor * ( 1.0 - srfParams.y * 1.2 * srfTone ), 0.0, 1.0 );\n#endif\n';
  const normalChunk = THREE.ShaderChunk.normal_fragment_maps.replaceAll('texture2D( normalMap, vNormalMapUv )', 'srfTexN( normalMap, vNormalMapUv )');
  m.onBeforeCompile = (shader) => {
    shader.uniforms.srfParams = { value: params };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', 'varying vec3 vSrfW;\n#include <common>')
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${SURF_VERT}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#define SURF_MODE ${mode}\n#include <common>\n${SURF_FRAG_PARS}`)
      .replace('#include <map_fragment>', `#ifdef USE_MAP\nvec3 srfFn = normalize( cross( dFdx( vSrfW ), dFdy( vSrfW ) ) );\n${SURF_MAP[mode]}\n${SURF_TONE}\n#endif`)
      .replace('#include <roughnessmap_fragment>', roughnessChunk)
      .replace('#include <normal_fragment_maps>', normalChunk);
  };
  m.customProgramCacheKey = () => `surface-var-v1-${mode}`;
}

// ---- the same variation as TSL node graphs (WebGPURenderer, GPU.on) ----------------------------
//
// A graph reads everything per material from the material being drawn (its maps and
// userData.srfParams), so all materials with the same variant and the same loaded maps share one
// graph and one shader, like the GLSL programs above. Values used by several outputs (patch
// offsets, blend factor, tone) are variables set at the top of the color graph, outside branches.

let surfNoise = null;
function surfaceNoise(T) {
  if (surfNoise) return surfNoise;
  const { Fn, vec2, vec3, fract, floor, dot, mix } = T;
  const hash = Fn(([q]) => {
    const p = fract(q.mul(0.1031)).toVar();
    p.addAssign(dot(p, p.zyx.add(31.32)));
    return fract(p.x.add(p.y).mul(p.z));
  }).setLayout({ name: 'srfHash', type: 'float', inputs: [{ name: 'q', type: 'vec3' }] });
  const smooth = (f) => f.mul(f).mul(f.mul(-2).add(3));
  const noise3 = Fn(([p]) => {
    const i = floor(p).toVar();
    const f = smooth(fract(p)).toVar();
    const h = (x, y, z) => hash(i.add(vec3(x, y, z)));
    return mix(
      mix(mix(h(0, 0, 0), h(1, 0, 0), f.x), mix(h(0, 1, 0), h(1, 1, 0), f.x), f.y),
      mix(mix(h(0, 0, 1), h(1, 0, 1), f.x), mix(h(0, 1, 1), h(1, 1, 1), f.x), f.y),
      f.z,
    );
  }).setLayout({ name: 'srfNoise', type: 'float', inputs: [{ name: 'p', type: 'vec3' }] });
  const noise2 = Fn(([p, z]) => {
    const i = floor(p).toVar();
    const f = smooth(fract(p)).toVar();
    const h = (x, y) => hash(vec3(i.add(vec2(x, y)), z));
    return mix(mix(h(0, 0), h(1, 0), f.x), mix(h(0, 1), h(1, 1), f.x), f.y);
  }).setLayout({ name: 'srfNoise2', type: 'float', inputs: [{ name: 'p', type: 'vec2' }, { name: 'z', type: 'float' }] });
  return (surfNoise = { noise3, noise2 });
}

const surfaceGraphs = new Map(); // "mode:maps" -> { colorNode, roughnessNode, normalNode }

function surfaceGraph(mode, maps) {
  const key = `${mode}:${maps.join()}`;
  let g = surfaceGraphs.get(key);
  if (g) return g;
  g = { colorNode: null, roughnessNode: null, normalNode: null };
  surfaceGraphs.set(key, g);
  if (!maps.includes('map')) return g; // like the GLSL: no variation before the color map is in

  const T = NODES.TSL;
  const { Fn, If, float, vec2, vec3, vec4, uv, positionWorld, materialReference, property, texture: textureNode, textureSize, normalMap } = T;
  const { dFdx, dFdy, fract, floor, mix, smoothstep, step, clamp, abs, max, log2, dot, length, cross, normalize, sin, cos } = T;
  const { noise3, noise2 } = surfaceNoise(T);

  const P = materialReference('userData.srfParams', 'vec4'); // x seed, y tone, z tint, w grime
  const seed = P.x;
  const vUv = uv();
  const W = positionWorld;

  // The drawn material's texture in `slot`. look(base) builds the lookup (uv, gradients, level);
  // the material reference keeps base on that material's texture, draw by draw.
  const bases = {};
  const base = (slot) => {
    if (!bases[slot]) {
      bases[slot] = textureNode(new THREE.Texture(), vUv);
      bases[slot].mergeable = false; // one binding per slot, whatever texture is in it
    }
    return bases[slot];
  };
  const tex = (slot, look = (b) => b) => {
    const r = materialReference(slot, 'texture');
    r.node = look(base(slot));
    return r;
  };

  // Values shared by the outputs: assigned in this order at the top of the color graph, before any
  // branch (screen derivatives must be taken in uniform control flow).
  const shared = [];
  const share = (type, name, value) => {
    const p = property(type, name);
    shared.push([p, value]);
    return p;
  };

  // World-space tone (~37 m, ~11 m, ~3 m features), a bit stronger on floors.
  const fnY = share('float', 'srfFnY', abs(normalize(cross(dFdx(W), dFdy(W))).y));
  const Pw = W.add(seed.mul(97));
  const n1 = share('float', 'srfN1', noise3(Pw.mul(0.027)));
  const n2 = share('float', 'srfN2', noise3(Pw.mul(0.09).add(3.7)));
  const n3 = noise3(Pw.mul(0.31).add(9.1));
  const tone = share('float', 'srfTone', clamp(n1.sub(0.5).mul(1.4).add(n2.sub(0.5).mul(0.6)).add(n3.sub(0.5).mul(0.35)), -0.6, 0.6).mul(step(0.7, fnY).mul(0.35).add(1)));

  let sampled; // (inside the color Fn) -> vec4 color sample
  let patchTex = null; // mode 1: (slot, unturn) -> sample blended like the color
  if (mode === 1) {
    // Patch A and patch B: uv -> rot * uv + offset, with explicit gradients (no seams in the mips).
    const dx = share('vec2', 'srfDx', dFdx(vUv));
    const dy = share('vec2', 'srfDy', dFdy(vUv));
    const z = floor(seed.mul(97));
    const k = share('float', 'srfK', noise2(vUv.mul(0.17), z).mul(0.7).add(noise2(vUv.mul(0.53).add(7.1), z).mul(0.3)).mul(3).add(seed));
    const i = share('float', 'srfI', floor(k));
    const f = share('float', 'srfF', fract(k));
    const R = vec2(0.7548777, 0.5698403);
    const offA = share('vec2', 'srfOffA', fract(R.mul(i)));
    const offB = share('vec2', 'srfOffB', fract(R.mul(i.add(1))));
    const turn = step(0.7, fnY).mul(6.2831853); // floors only
    const aA = turn.mul(fract(i.mul(0.618034).add(seed)));
    const aB = turn.mul(fract(i.add(1).mul(0.618034).add(seed)));
    const rotA = share('vec2', 'srfRotA', vec2(cos(aA), sin(aA)));
    const rotB = share('vec2', 'srfRotB', vec2(cos(aB), sin(aB)));
    const mixV = share('float', 'srfMix', float(0)); // blend A -> B, set with the color
    const rot = (c, v) => vec2(c.x.mul(v.x).sub(c.y.mul(v.y)), c.y.mul(v.x).add(c.x.mul(v.y)));
    const unrot = (c, v) => vec2(c.x.mul(v.x).add(c.y.mul(v.y)), c.x.mul(v.y).sub(c.y.mul(v.x)));
    const at = (c, off, slot) => tex(slot, (b) => b.sample(rot(c, vUv).add(off)).grad(rot(c, dx), rot(c, dy)));
    // Normal maps: turn the sampled tangent-space normal back by the patch rotation.
    const unturn = (c, t0) => {
      const t = t0.toVar();
      return vec4(unrot(c, t.xy.mul(2).sub(1)).mul(0.5).add(0.5), t.zw);
    };
    patchTex = (slot, normal = false) => {
      const a = () => (normal ? unturn(rotA, at(rotA, offA, slot)) : at(rotA, offA, slot));
      const b = () => (normal ? unturn(rotB, at(rotB, offB, slot)) : at(rotB, offB, slot));
      const t = vec4(0).toVar();
      If(mixV.lessThanEqual(0), () => {
        t.assign(a());
      })
        .ElseIf(mixV.greaterThanEqual(1), () => {
          t.assign(b());
        })
        .Else(() => {
          t.assign(mix(a(), b(), mixV));
        });
      return t;
    };
    // Seams follow the texture: the brighter sample wins.
    sampled = () => {
      const c = vec4(0).toVar('srfColor');
      If(f.lessThan(0.15), () => {
        c.assign(at(rotA, offA, 'map'));
      })
        .ElseIf(f.greaterThan(0.85), () => {
          mixV.assign(1);
          c.assign(at(rotB, offB, 'map'));
        })
        .Else(() => {
          const ca = at(rotA, offA, 'map').toVar();
          const cb = at(rotB, offB, 'map').toVar();
          mixV.assign(smoothstep(0.3, 0.7, f.sub(clamp(dot(ca.rgb.sub(cb.rgb), vec3(0.6)), -0.15, 0.15))));
          c.assign(mix(ca, cb, mixV));
        });
      return c;
    };
  } else if (mode === 2) {
    // Keep the pattern, swap the large stains: multiply by (low-pass of a rotated 0.41x copy) /
    // (low-pass of this sample). The low pass is a mip level with ~11 texels per tile (or coarser).
    sampled = () => {
      const c = tex('map').toVar('srfColor');
      const size = vec2(textureSize(base('map'), 0));
      const gx = dFdx(vUv).mul(size);
      const gy = dFdy(vUv).mul(size);
      const level = max(log2(size.x).sub(3.5), log2(max(max(dot(gx, gx), dot(gy, gy)), 1e-8)).mul(0.5).add(1)).toVar('srfLevel');
      const uvB = vec2(vUv.x.mul(0.799).sub(vUv.y.mul(0.602)), vUv.x.mul(0.602).add(vUv.y.mul(0.799))).mul(0.41).add(vec2(0.37, 0.71)).add(seed.mul(5));
      const lowA = tex('map', (b) => b.level(level)).rgb;
      const lowB = tex('map', (b) => b.sample(uvB).level(level)).rgb;
      return vec4(c.rgb.mul(mix(vec3(1), clamp(lowB.add(0.03).div(lowA.add(0.03)), 0.6, 1.6), 0.8)), c.a);
    };
  } else {
    sampled = () => tex('map');
  }

  g.colorNode = Fn((builder) => {
    // The shadow pass builds this too (for its alpha) with its own material: opaque, no work.
    if (!builder.material.userData?.srfParams) return vec4(1);
    for (const [p, value] of shared) p.assign(value);
    const s = sampled().toVar('srfSampled');
    const tint = mix(vec3(1.04, 1, 0.95), vec3(0.96, 1, 1.05), smoothstep(0.3, 0.7, n1.sub(n2).add(0.5)));
    let rgb = materialReference('color', 'color').mul(s.rgb).mul(P.y.mul(tone).add(1)).mul(mix(vec3(1), tint, P.z));
    if (mode !== 3) {
      // Grime at the foot of walls. Wall UVs start v = 0 at the wall's base, so the height
      // above it is v * (meters per tile), and meters per tile comes from screen derivatives.
      const gw = vec2(dFdx(W.y), dFdy(W.y));
      const gv = vec2(dFdx(vUv.y), dFdy(vUv.y));
      const lw = length(gw);
      const lv = length(gv);
      const h = vUv.y.mul(lw).div(max(lv, 1e-7));
      const up = step(lw.mul(lv).mul(0.97).add(1e-12), dot(gw, gv)); // v runs straight up
      const wall = float(1).sub(smoothstep(0.2, 0.5, fnY)).mul(up).mul(step(-0.05, h));
      const gr = float(1).sub(smoothstep(0, n2.mul(0.8).add(1.2), h));
      rgb = rgb.mul(vec3(1).sub(vec3(0.85, 1, 1.2).mul(P.w.mul(wall).mul(gr).mul(gr))));
    }
    return vec4(rgb, s.a);
  })();

  // Lighter patches are a little smoother (worn), so the variation also shows in reflections.
  g.roughnessNode = Fn(() => {
    let r = materialReference('roughness', 'float');
    if (maps.includes('roughnessMap')) r = r.mul(patchTex ? patchTex('roughnessMap').g : tex('roughnessMap').g);
    return clamp(r.mul(float(1).sub(P.y.mul(1.2).mul(tone))), 0, 1);
  })();

  if (patchTex && maps.includes('normalMap')) {
    g.normalNode = normalMap(Fn(() => patchTex('normalMap', true))(), materialReference('normalScale', 'vec2'));
  }
  return g;
}

/** GPU.on: points the material's color / roughness / normal at the graph for its loaded maps. */
function applySurfaceNodes(m) {
  const g = surfaceGraph(m.userData.srfMode, ['map', 'roughnessMap', 'normalMap'].filter((s) => m[s]));
  m.colorNode = g.colorNode;
  m.roughnessNode = g.roughnessNode;
  m.normalNode = g.normalNode;
}

/**
 * A tiling PBR material from a library texture, e.g. "ph:red_brick_03" or "acg:Facade021A".
 * Starts as a plain color and gains its maps as they arrive. Geometry UVs should be in
 * texture tiles (meters / tile size). The shader breaks up the visible tile repetition and
 * adds large-scale tone variation once the color map is in (see surfaceVariant).
 * opts.night: "acg:<id>" whose color map becomes the emissive map (lit windows at night).
 */
export function surfaceMaterial(ref, { fallback = '#9a948c', metalness = 0, night = null, roughness = 1 } = {}) {
  const key = `${GPU.on ? 'node|' : ''}${ref}|${night}|${metalness}|${roughness}`;
  let m = materialCache.get(key);
  if (m) return m;
  const params = { color: fallback, roughness, metalness };
  m = GPU.on ? new NODES.MeshStandardNodeMaterial(params) : new THREE.MeshStandardMaterial(params);
  materialCache.set(key, m);
  const [source, id] = ref.split(':');
  const urls = SURFACE_MAPS[source]?.(id);
  if (!urls) return m;
  if (GPU.on) {
    const { mode, params: srfParams } = surfaceVariant(source, id, night);
    m.userData.srfMode = mode;
    m.userData.srfParams = srfParams;
  } else installSurfaceVariation(m, source, id, night);
  for (const [slot, url] of Object.entries(urls)) {
    texture(url, slot === 'map').then((t) => {
      if (!t) return;
      m[slot] = t;
      if (slot === 'map') m.color.set('#ffffff');
      if (GPU.on) applySurfaceNodes(m);
      m.needsUpdate = true;
    });
  }
  if (night) {
    const [, nid] = night.split(':');
    texture(`/assets/acg/${nid}/Color.jpg`, true).then((t) => {
      if (!t) return;
      m.emissiveMap = t;
      m.emissive.set('#ffffff');
      m.emissiveIntensity = 0;
      m.needsUpdate = true;
    });
  }
  return m;
}

// ---- models -----------------------------------------------------------------

const modelCache = new Map();
const metaCache = new Map();

/**
 * Credits for a Sketchfab asset: { name, author, author_url, license, url, file }. Poly Pizza
 * ("pp:"), Smithsonian ("si:") and Objaverse ("ov:") models are cached the same way and answer
 * alike, with `source`; so do photoreal scans ("sc:", scans.js).
 */
export function sketchfabMeta(asset) {
  const uid = /^(pp|si|ov|sc):/.test(asset) ? `${asset.slice(0, 2)}/${asset.slice(3)}` : `sf/${asset.replace(/^sf:/, '')}`;
  if (!metaCache.has(uid)) {
    const p = fetch(`/assets/${uid}/meta.json`).then((r) => {
      if (!r.ok) throw new Error(`meta ${r.status}`);
      return r.json();
    });
    p.catch(() => metaCache.delete(uid));
    metaCache.set(uid, p);
  }
  return metaCache.get(uid);
}

/**
 * "pk:kit/props#barrel" -> { base: 'pk:kit/props', node: 'barrel' }. A "#<node>" ending selects
 * one named node of a file that holds several models (local packs and Poly Haven sets).
 */
export function splitAsset(asset) {
  const i = asset.indexOf('#');
  return i < 0 ? { base: asset, node: null } : { base: asset.slice(0, i), node: asset.slice(i + 1) };
}

/** The pack id of a local pack asset ("pk:<pack>/<item>"), else null. */
export const packOf = (asset) => (asset?.startsWith('pk:') ? asset.slice(3).split('/')[0] : null);

/** Credits of a local pack (its pack.json): { pack, name, author, license, license_url, url }. */
const packMetaCache = new Map();
export function packMeta(pack) {
  if (!packMetaCache.has(pack)) {
    const p = fetch(`/assets/pk/${pack}/meta.json`).then((r) => {
      if (!r.ok) throw new Error(`pack meta ${r.status}`);
      return r.json();
    });
    p.catch(() => packMetaCache.delete(pack));
    packMetaCache.set(pack, p);
  }
  return packMetaCache.get(pack);
}

async function modelUrl(asset) {
  const { base } = splitAsset(asset);
  if (/^(sf|pp|si|ov):/.test(base)) return `/assets/${base.slice(0, 2)}/${base.slice(3)}/${(await sketchfabMeta(base)).file}${MODEL_QUERY}`;
  // Local pack: the server finds <item>.glb or <item>.gltf; files beside it resolve as usual.
  if (base.startsWith('pk:')) return `/assets/pk/${base.slice(3)}`;
  const id = base.replace(/^ph:/, '');
  return `/assets/ph/model/${id}/${id}_1k.gltf${MODEL_QUERY}`;
}

/** The name "#<node>" matches: the node's name in the file, unsafe characters as "_" (server/packs.js safeNode). */
const safeNode = (name) => String(name ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);

/** The first node of `scene` selected by "#<node>" (GLTFLoader keeps a node's original name in userData.name). */
function findNode(scene, node) {
  let found = null;
  scene.traverse((o) => {
    if (!found && o !== scene && (safeNode(o.userData?.name ?? o.name) === node || o.name === node)) found = o;
  });
  return found;
}

/**
 * Makes `node` (somewhere inside `scene`) the only content of a new root, keeping the turn and
 * scale its parents gave it; where it stood in the file does not matter, models are re-based.
 */
function isolateNode(scene, node, copy = false) {
  scene.updateMatrixWorld(true);
  const m = node.matrixWorld.clone();
  if (copy) node = node.clone(true); // shares geometries and materials (static models only)
  else node.removeFromParent();
  m.decompose(node.position, node.quaternion, node.scale);
  const root = new THREE.Group();
  root.name = scene.name;
  root.add(node);
  return root;
}

/**
 * Removes the nodes a pack hides in this model (pack.json "hide": { "<item regex>": "<node name
 * regex>" }): character files that carry every weapon and shield at once keep one set.
 */
async function hidePackNodes(asset, gltf) {
  const pack = packOf(asset);
  if (!pack) return gltf;
  const rules = (await packMeta(pack).catch(() => null))?.hide ?? [];
  const item = splitAsset(asset).base.slice(4 + pack.length);
  for (const [match, nodes] of rules) {
    try {
      if (!new RegExp(match).test(item)) continue;
      const re = new RegExp(nodes);
      const gone = [];
      gltf.scene.traverse((o) => o !== gltf.scene && re.test(o.userData?.name ?? o.name) && gone.push(o));
      for (const o of gone) o.removeFromParent();
    } catch {}
  }
  return gltf;
}

/** Files of several models are fetched and parsed once, however many of their nodes are used. */
const kitCache = new Map(); // url -> Promise<gltf>
function loadKit(url, asset, near = null) {
  if (!kitCache.has(url)) {
    const p = loadFile(url, near).then((gltf) => hidePackNodes(asset, gltf));
    p.catch(() => kitCache.delete(url));
    kitCache.set(url, p);
  }
  return kitCache.get(url);
}

/**
 * Loads a library model ("ph:<id>", "sf:<uid>" or "pk:<pack>/<item>", optionally "#<node>" for
 * one named node of a file with several models) and flattens it into parts:
 * [{ geometry, material, matrix, name }], re-based so the model stands on y=0 centered on x/z.
 * Resolves to { parts, size, merged }: `merged` holds the same model as one part per material
 * (mergeParts), which is what should be drawn; `parts` keeps every mesh (e.g. to find wheels).
 * `keep` optionally filters root nodes by name (asset kits with several variants side by
 * side). `height` scales the model to that many meters tall.
 * opts: alignLong (turn the longest horizontal side along Z, e.g. cars along a road),
 *       maxTexture (shrink bigger textures, many community models ship 8K maps),
 *       near (where it will stand: a Vector3, or viewpoint => distance; nearer models download first),
 *       foliage (cut-out leaves instead of sorted transparency).
 */
export function loadModelParts(asset, keep = null, height = null, opts = {}) {
  const { alignLong = false, maxTexture = 2048, foliage = false, yaw = 0, near = null } = opts;
  const key = `${asset}|${keep ?? ''}|${height ?? ''}|${alignLong}|${maxTexture}|${foliage}|${yaw}`;
  let p = modelCache.get(key);
  if (p) return p;
  const { node } = splitAsset(asset);
  p = modelUrl(asset).then((url) => (node ? loadKit(url, asset, near) : loadFile(url, near).then((gltf) => hidePackNodes(asset, gltf)))).then((gltf) => {
    let root = gltf.scene;
    if (node) {
      // One model out of a file of several: "pk:kit/props#barrel", "ph:shrub_02#shrub_02_b".
      const sub = findNode(root, node);
      if (!sub) throw new Error(`${asset}: no node named "${node}"`);
      root = isolateNode(root, sub, true);
    }
    if (keep) {
      const re = new RegExp(keep);
      for (const child of [...root.children]) if (!re.test(child.name)) root.remove(child);
    }
    root.rotation.y += (yaw * Math.PI) / 180;
    root.updateMatrixWorld(true);
    // Precise (per-vertex) bounds: tilted scan roots inflate the quick box and shrink the model.
    let box = new THREE.Box3().setFromObject(root, true);
    if (alignLong) {
      const s = box.getSize(new THREE.Vector3());
      if (s.x > s.z) {
        root.rotation.y += Math.PI / 2;
        root.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(root, true);
      }
    }
    root.traverse((o) => {
      if (!o.isMesh) return;
      for (const m of [o.material].flat()) {
        for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) if (m[slot]) shrinkTexture(m[slot], maxTexture);
        if (foliage && (m.transparent || m.alphaTest > 0) && m.map) {
          m.transparent = false;
          m.alphaTest = Math.max(m.alphaTest, 0.45);
          m.depthWrite = true;
          m.side = THREE.DoubleSide;
        }
      }
    });
    const center = box.getCenter(new THREE.Vector3());
    const size0 = box.getSize(new THREE.Vector3());
    const k = height && size0.y > 0 ? height / size0.y : 1;
    const rebase = new THREE.Matrix4().makeScale(k, k, k).multiply(new THREE.Matrix4().makeTranslation(-center.x, -box.min.y, -center.z));
    const parts = [];
    root.traverse((o) => {
      if (!o.isMesh) return;
      for (const mat of [o.material].flat()) plausible(crisp(mat)); // every map at full anisotropic filtering; no metallic glass (realism.js)
      // Node path below the root, e.g. "wheel_front_ply_131/Object_191" (finds wheels by name).
      const names = [];
      for (let n = o; n && n !== root; n = n.parent) if (n.name) names.unshift(n.name);
      parts.push({ geometry: o.geometry, material: o.material, matrix: rebase.clone().multiply(o.matrixWorld), name: names.join('/') });
    });
    // Cars get car paint, glass, chrome and rubber (car-paint.js; anything else is left alone).
    carify(parts, size0.clone().multiplyScalar(k));
    let merged = null;
    return {
      parts,
      size: size0.multiplyScalar(k),
      /** The parts merged by material (see mergeParts): far fewer draw calls. Built on first use. */
      get merged() {
        return (merged ??= mergeParts(parts));
      },
    };
  });
  p.catch(() => modelCache.delete(key));
  modelCache.set(key, p);
  return p;
}

// ---- merging model parts ------------------------------------------------------
//
// Library models often hold 20-100 meshes, and every mesh is a draw call per instanced set and per
// pass (shadow, scene), each with its own per-object renderer work. Parts that share a material are
// merged into one geometry with their matrices baked in. Only the vertex attributes the material
// reads are kept: models often carry unused uv2/uv3/texcoord_4 sets, and under WebGPU more than 8
// vertex buffers push an InstancedMesh onto a slower path (instance matrices in a uniform buffer,
// re-uploaded for every draw, and a shader of its own per mesh).

const MAP_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'lightMap', 'bumpMap', 'displacementMap', 'specularMap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap',
  'specularIntensityMap', 'specularColorMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

/** Names of the vertex attributes `material` reads from `geometry` (position first). */
function usedAttributes(geometry, material) {
  const a = geometry.attributes;
  const out = ['position'];
  if (a.normal) out.push('normal');
  const channels = new Set();
  for (const slot of MAP_SLOTS) if (material[slot]?.isTexture) channels.add(material[slot].channel ?? 0);
  for (const c of [...channels].sort()) {
    const name = c === 0 ? 'uv' : `uv${c}`;
    if (a[name]) out.push(name);
  }
  if (a.tangent && (material.normalMap || material.clearcoatNormalMap || material.anisotropy > 0)) out.push('tangent');
  if (a.color && material.vertexColors) out.push('color');
  if (a.carPos && material.userData?.carRole === 'body') out.push('carPos'); // (car-paint.js sorts a car's texture by it)
  return out;
}

const IDENTITY = new THREE.Matrix4();

/**
 * Plain materials: opaque MeshStandardMaterials without any texture, which differ only in color,
 * roughness and metalness (car paint, chrome, rubber, lenses...). Parts using different plain
 * materials with the same key are drawn as one, the three values moved into the vertices.
 * Returns the key, or null if the material is not plain.
 */
function plainKey(m) {
  if (m.userData?.carPbr) return carPlainKey(m); // a car's paint, chrome, rubber, lenses... (car-paint.js)
  if (m.type !== 'MeshStandardMaterial' || m.transparent || m.opacity !== 1 || m.alphaTest !== 0 || m.alphaHash || !m.visible || m.wireframe) return null;
  if (m.blending !== THREE.NormalBlending || !m.depthTest || !m.depthWrite || !m.colorWrite || m.polygonOffset || m.clippingPlanes?.length || m.envMap || m.stencilWrite) return null;
  if (Object.hasOwn(m, 'onBeforeCompile') || Object.keys(m.defines ?? {}).some((d) => d !== 'STANDARD')) return null;
  for (const slot of MAP_SLOTS) if (m[slot]) return null;
  return [m.side, m.shadowSide, m.flatShading, m.emissive.getHexString(THREE.LinearSRGBColorSpace), m.emissiveIntensity, m.envMapIntensity, m.fog, m.toneMapped, m.dithering].join('|');
}

/** The shared material of a plain group: vertex colors, roughness and metalness from attribute `pbr`. */
const plainMaterials = new Map();
function plainMaterial(key, like) {
  if (key.startsWith('car|')) return carPlainMaterial(key, like); // roughness, metalness, clear coat and role per vertex
  let m = plainMaterials.get(key);
  if (m) return m;
  const params = {
    vertexColors: true, side: like.side, shadowSide: like.shadowSide, flatShading: like.flatShading, emissive: like.emissive,
    emissiveIntensity: like.emissiveIntensity, envMapIntensity: like.envMapIntensity, fog: like.fog, toneMapped: like.toneMapped, dithering: like.dithering,
  };
  if (GPU.on) {
    m = new NODES.MeshStandardNodeMaterial(params);
    const pbr = NODES.TSL.attribute('pbr', 'vec2');
    m.roughnessNode = pbr.x;
    m.metalnessNode = pbr.y;
  } else {
    m = new THREE.MeshStandardMaterial(params);
    m.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 pbr;\nvarying vec2 vPbr;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPbr = pbr;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vPbr;')
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vPbr.x;')
        .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vPbr.y;');
    };
    m.customProgramCacheKey = () => 'vertex-pbr-v1';
  }
  m.name = 'merged plain';
  plainMaterials.set(key, m);
  return m;
}

/**
 * Merges parts [{ geometry, material, matrix, name }] by material: one part per material (and
 * vertex layout) with the matrices baked into the geometry (matrix: identity). Plain materials
 * (plainKey) that differ only in color, roughness and metalness share one draw. A material used
 * by a single part keeps that part's geometry and matrix, without the attributes it never reads.
 * Multi-material parts are split by their geometry groups first.
 */
export function mergeParts(parts) {
  // Split multi-material parts by group.
  const items = [];
  for (const p of parts) {
    if (!p.geometry?.attributes?.position) continue;
    if (Array.isArray(p.material)) {
      for (const grp of p.geometry.groups) {
        const m = p.material[grp.materialIndex];
        if (m) items.push({ geometry: p.geometry, material: m, matrix: p.matrix, range: { start: grp.start, count: grp.count }, name: p.name });
      }
    } else items.push({ geometry: p.geometry, material: p.material, matrix: p.matrix, range: null, name: p.name });
  }
  // Plain materials worth sharing: keys used by two materials or more.
  const plainOf = new Map(); // material -> key
  const byKey = new Map(); // key -> Set of materials
  for (const { material: m } of items) {
    if (plainOf.has(m)) continue;
    const k = plainKey(m);
    plainOf.set(m, k);
    if (k !== null) byKey.set(k, (byKey.get(k) ?? new Set()).add(m));
  }
  const groups = new Map(); // key -> { material, layout: [{ name, size }], items, label }
  for (const it of items) {
    const { geometry, material: m } = it;
    const pk = plainOf.get(m);
    if (pk !== null && byKey.get(pk).size > 1) {
      const hasNormal = !!geometry.attributes.normal;
      const key = `plain|${pk}|${hasNormal}`;
      let g = groups.get(key);
      if (!g) {
        const car = pk.startsWith('car|');
        const layout = [{ name: 'position', size: 3 }, ...(hasNormal ? [{ name: 'normal', size: 3 }] : []), { name: 'color', size: 3 }, { name: 'pbr', size: car ? 4 : 2 }];
        groups.set(key, (g = { material: plainMaterial(pk, m), layout, items: [], label: it.name, plain: true }));
      }
      const c = m.color;
      const car = m.userData?.carPbr; // car parts: their role's look (car-paint.js)
      g.items.push({ ...it, consts: { color: car ? m.userData.carColor : [c.r, c.g, c.b], pbr: car ?? [m.roughness, m.metalness] }, vertexColors: m.vertexColors && !!geometry.attributes.color });
      continue;
    }
    const names = usedAttributes(geometry, m);
    const key = `${m.uuid}|${names.map((n) => `${n}${geometry.attributes[n].itemSize}`).join()}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { material: m, layout: names.map((n) => ({ name: n, size: geometry.attributes[n].itemSize })), items: [], label: it.name }));
    g.items.push(it);
  }
  const out = [];
  for (const g of groups.values()) {
    const [only] = g.items;
    if (!g.plain && g.items.length === 1 && !only.range && only.matrix.determinant() >= 0) {
      // Nothing to merge: share the attributes, drop the unused ones.
      const src = only.geometry;
      let geometry = src;
      if (Object.keys(src.attributes).length !== g.layout.length || Object.keys(src.morphAttributes).length) {
        geometry = new THREE.BufferGeometry();
        for (const { name } of g.layout) geometry.setAttribute(name, src.attributes[name]);
        if (src.index) geometry.setIndex(src.index);
        geometry.setDrawRange(src.drawRange.start, src.drawRange.count);
        if (!src.boundingSphere) src.computeBoundingSphere();
        geometry.boundingSphere = src.boundingSphere;
        geometry.boundingBox = src.boundingBox;
      }
      out.push({ geometry, material: g.material, matrix: only.matrix, name: g.label });
      continue;
    }
    out.push({ geometry: bake(g.items, g.layout), material: g.material, matrix: IDENTITY.clone(), name: g.label });
  }
  return out;
}

/**
 * One geometry from several items { geometry, matrix, range, consts?, vertexColors? }, matrices
 * applied. layout: [{ name, size }]. Attributes in item.consts are the same for all its vertices
 * (a color is multiplied by the item's own vertex colors when it has them).
 */
function bake(items, layout) {
  // Vertices each item uses (all of them, or those its index range touches).
  const plan = items.map((it) => {
    const { geometry, matrix, range } = it;
    const n = geometry.attributes.position.count;
    const index = geometry.index;
    const start = Math.max(range ? range.start : 0, geometry.drawRange.start);
    const end = Math.min(range ? range.start + range.count : Infinity, index ? index.count : n, geometry.drawRange.start + geometry.drawRange.count);
    let verts = null; // null: all, in order
    let remap = null;
    if (range || start > 0 || (index ? end < index.count : end < n)) {
      remap = new Int32Array(n).fill(-1);
      verts = [];
      for (let k = start; k < end; k++) {
        const v = index ? index.getX(k) : k;
        if (remap[v] < 0) (remap[v] = verts.length), verts.push(v);
      }
    }
    const tris = Math.floor((end - start) / 3) * 3;
    return { ...it, start, end: start + tris, verts, remap, count: verts ? verts.length : n, flip: matrix.determinant() < 0 };
  });
  const vertexCount = plan.reduce((s, p) => s + p.count, 0);
  const indexCount = plan.reduce((s, p) => s + (p.end - p.start), 0);
  const arrays = Object.fromEntries(layout.map(({ name, size }) => [name, new Float32Array(vertexCount * size)]));
  const index = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  const v3 = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  let vBase = 0, iBase = 0;
  for (const p of plan) {
    const src = p.geometry.attributes;
    nm.getNormalMatrix(p.matrix);
    for (const { name, size } of layout) {
      const a = src[name];
      const dst = arrays[name];
      const k = p.consts?.[name];
      for (let j = 0; j < p.count; j++) {
        const v = p.verts ? p.verts[j] : j;
        const o = (vBase + j) * size;
        if (k) {
          for (let c = 0; c < size; c++) dst[o + c] = k[c] * (name === 'color' && p.vertexColors ? a.getComponent(v, c) : 1);
        } else if (name === 'position') {
          v3.fromBufferAttribute(a, v).applyMatrix4(p.matrix);
          dst[o] = v3.x, dst[o + 1] = v3.y, dst[o + 2] = v3.z;
        } else if (name === 'normal') {
          v3.fromBufferAttribute(a, v).applyMatrix3(nm).normalize();
          dst[o] = v3.x, dst[o + 1] = v3.y, dst[o + 2] = v3.z;
        } else if (name === 'tangent') {
          v3.fromBufferAttribute(a, v).transformDirection(p.matrix);
          dst[o] = v3.x, dst[o + 1] = v3.y, dst[o + 2] = v3.z;
          dst[o + 3] = (size > 3 ? a.getW(v) : 1) * (p.flip ? -1 : 1);
        } else {
          for (let c = 0; c < size; c++) dst[o + c] = a.getComponent(v, c);
        }
      }
    }
    // Triangles; a mirrored part (negative determinant) turns its winding so its faces stay front.
    const idx = p.geometry.index;
    for (let k = p.start; k < p.end; k += 3) {
      for (let c = 0; c < 3; c++) {
        const v = idx ? idx.getX(k + c) : k + c;
        index[iBase + (p.flip && c ? 3 - c : c)] = vBase + (p.remap ? p.remap[v] : v);
      }
      iBase += 3;
    }
    vBase += p.count;
  }
  const geometry = new THREE.BufferGeometry();
  for (const { name, size } of layout) geometry.setAttribute(name, new THREE.BufferAttribute(arrays[name], size));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/** Redraws a texture at most max x max pixels (saves a lot of GPU memory). */
const shrunkImages = new WeakMap(); // one image can back several textures; shrink it once
function shrinkTexture(tex, max) {
  const img = tex.image;
  if (!img || !img.width) return;
  if (shrunkImages.has(img)) {
    tex.image = shrunkImages.get(img);
    tex.needsUpdate = true;
    return;
  }
  if (img.width <= max && img.height <= max) return;
  const k = max / Math.max(img.width, img.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * k);
  canvas.height = Math.round(img.height * k);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  shrunkImages.set(img, canvas);
  tex.image = canvas;
  tex.needsUpdate = true;
}

// ---- animated / rigged models ---------------------------------------------------

const gltfCache = new Map();
function loadGltf(asset, maxTexture, near = null) {
  const key = `${asset}|${maxTexture}`;
  if (!gltfCache.has(key)) {
    const p = modelUrl(asset)
      .then((url) => loadFile(url, near))
      .then((gltf) => hidePackNodes(asset, gltf))
      .then((gltf) => {
        gltf.scene.traverse((o) => {
          if (!o.isMesh) return;
          o.castShadow = o.receiveShadow = true;
          o.frustumCulled = !o.isSkinnedMesh; // skinned bounds move with the animation
          for (const m of [o.material].flat()) for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) if (m[slot]) shrinkTexture(m[slot], maxTexture);
        });
        carifyScene(gltf.scene); // car paint, glass, chrome and rubber for cars (car-paint.js)
        return gltf;
      });
    p.catch(() => gltfCache.delete(key));
    gltfCache.set(key, p);
  }
  return gltfCache.get(key);
}

/**
 * Forgets a model file loaded for instantiateModel and frees its GPU buffers and textures
 * (entities.js calls this when the last far-away object using it was put to sleep). Copies still
 * in the scene keep working: three.js uploads their data again when they are next drawn.
 */
export function releaseModel(asset, maxTexture = 2048) {
  const key = `${splitAsset(asset).base}|${maxTexture}`;
  const p = gltfCache.get(key);
  if (!p) return;
  gltfCache.delete(key);
  p.then((gltf) => {
    const seen = new Set();
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry?.dispose();
      for (const m of [o.material].flat()) {
        for (const v of Object.values(m ?? {})) if (v?.isTexture && !seen.has(v)) seen.add(v), v.dispose();
      }
    });
  }).catch(() => {});
}

/**
 * Finds a clip by name, or by what it does: 'idle' | 'walk' | 'run'. For those three, clips
 * that profile.js has measured go by their measured role, and names that say a clip is an
 * action or a transition ("BreakdanceStep-StandUp") never count. `loose`: by names only and
 * rather an odd clip than none, the same answer before and after a model is measured (for the
 * pose a model is sized in).
 */
export function findClip(clips, want, { loose = false } = {}) {
  if (!clips.length || !want) return null;
  const w = want.toLowerCase();
  const kinds = {
    idle: ['idle', 'breath', 'stand', 'rest', 'wait'],
    walk: ['walk', 'stroll'],
    run: ['run', 'gallop', 'sprint', 'jog', 'trot'],
  };
  const words = kinds[w] ?? [w];
  const role = !!kinds[w] && !loose;
  // A clip named exactly so, unless it was measured to be something else (a "Walk" that is
  // broken or a crouch, next to a good "WalkSlow").
  const other = (c) => role && clipRole(c) && clipRole(c).role !== w;
  const named = clips.filter((c) => c.name.toLowerCase() === w);
  const exact = named.find((c) => !other(c));
  if (exact) return exact;
  if (role) {
    // Clips that profile.js has measured go by what they do, not by their names: the
    // profile's pick for the role first.
    const fit = clips.filter((c) => clipRole(c)?.role === w);
    if (fit.length) return fit.find((c) => clipRole(c).best) ?? fit[0];
  }
  if (named.length) return named[0];
  // Avoid clips that are not the plain action: lying idles, deaths, hits, turns, transitions.
  const bad = /(lying|lie|lay|sit|death|dead|hit|jump|trans|turn|attack|eating|sneak|slow|strafe|root|[_ ]?[lr]\d*$)/i;
  let best = null, bestScore = Infinity;
  clips.forEach((c) => {
    const n = c.name.toLowerCase();
    const rank = words.findIndex((k) => n.includes(k));
    if (rank < 0) return;
    // An idle, walk or run is never a clip measured as something else, nor one whose name says
    // it is an action or a transition ("BreakdanceStep-StandUp", "Attack_Run", "Idle_to_Walk").
    if (role && (clipRole(c) || isActionName(c.name) || isTransitionName(c.name))) return;
    // Still poses (0-second clips) and odd variants rank last.
    const score = rank * 100 + n.length + (bad.test(c.name) ? 1000 : 0) + (c.duration < 0.1 ? 2000 : 0) - (w === 'idle' && n.includes('stand') ? 50 : 0);
    if (score < bestScore) (best = c), (bestScore = score);
  });
  return best;
}

/**
 * The clip without forward root motion: the hips stay over the model's origin, so the
 * movement code (not the animation) decides where the character goes. Cached per clip.
 */
const inPlaceCache = new WeakMap();
export function inPlace(clip, root = null) {
  if (!clip) return clip;
  if (inPlaceCache.has(clip)) return inPlaceCache.get(clip);
  const c = clip.clone();
  root?.updateMatrixWorld(true);
  const up = new THREE.Vector3();
  const toLocal = new THREE.Matrix3();
  for (const t of c.tracks) {
    if (!t.name.endsWith('.position') || !/(hips|pelvis|root|armature)/i.test(t.name)) continue;
    // "Up" in the node's parent frame: Blender rigs exported Z-up keep the height in local Z
    // (or -Z), so flattening local X/Z would remove the bob and keep the forward drift.
    up.set(0, 1, 0);
    const node = root ? THREE.PropertyBinding.findNode(root, THREE.PropertyBinding.parseTrackName(t.name).nodeName) : null;
    if (node?.parent) up.applyMatrix3(toLocal.setFromMatrix4(node.parent.matrixWorld).invert()).normalize();
    const v = t.values;
    const [x0, y0, z0] = [v[0], v[1], v[2]];
    const h0 = up.x * x0 + up.y * y0 + up.z * z0;
    for (let i = 0; i < v.length; i += 3) {
      const h = up.x * v[i] + up.y * v[i + 1] + up.z * v[i + 2] - h0; // height change only
      v[i] = x0 + up.x * h;
      v[i + 1] = y0 + up.y * h;
      v[i + 2] = z0 + up.z * h;
    }
  }
  inPlaceCache.set(clip, c);
  return c;
}

/**
 * A full copy of a model with its skeleton and animations (for creatures and characters).
 * Returns { root, mixer, clips } where root stands with its feet on y=0 (measured in the
 * actual pose, not the raw bind pose), centered on x/z and scaled to `height` meters.
 */
export async function instantiateModel(asset, { height = null, maxTexture = 2048, poseClip = null, near = null } = {}) {
  const gltf = await loadGltf(splitAsset(asset).base, maxTexture, near);
  let scene = cloneSkinned(gltf.scene);
  let clips = gltf.animations ?? [];
  const { node } = splitAsset(asset);
  if (node) {
    // One model out of a file of several: keep that node, and the clips that move it.
    const sub = findNode(scene, node);
    if (!sub) throw new Error(`${asset}: no node named "${node}"`);
    scene = isolateNode(scene, sub);
    clips = clipsFor(gltf, node, scene);
  }
  const mixer = clips.length ? new THREE.AnimationMixer(scene) : null;
  // Pose the model the way it will usually look before measuring it.
  const first = findClip(clips, poseClip, { loose: true }) ?? findClip(clips, 'idle', { loose: true }) ?? clips[0];
  if (mixer && first) {
    mixer.clipAction(first).play();
    mixer.update(0);
  }
  scene.updateMatrixWorld(true);
  scene.traverse((o) => o.isSkinnedMesh && o.skeleton.update());
  const box = new THREE.Box3().setFromObject(scene, true);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const k = height && size.y > 0 ? height / size.y : 1;
  const fit = new THREE.Group();
  fit.scale.setScalar(k);
  fit.position.set(-center.x * k, -box.min.y * k, -center.z * k);
  fit.add(scene);
  if (mixer) mixer.stopAllAction();
  const inst = { root: fit, mixer, clips, size: size.multiplyScalar(k) };
  // Soft tissue for rigged humanoids (soft.js; only with ?soft=1 for now): hooks only, the rest
  // when it is first drawn near the camera (crowd walkers bake their own meshes and never are).
  let skinned = false;
  scene.traverse((o) => (skinned ||= !!o.isSkinnedMesh));
  if (skinned) softAttach(inst, { asset });
  return inst;
}

/** The clips of a file with only the tracks that find their node under `scene` (cached per file and node). */
const nodeClips = new WeakMap(); // gltf -> Map(node -> clips)
function clipsFor(gltf, node, scene) {
  let byNode = nodeClips.get(gltf);
  if (!byNode) nodeClips.set(gltf, (byNode = new Map()));
  if (!byNode.has(node)) {
    const out = [];
    for (const clip of gltf.animations ?? []) {
      const tracks = clip.tracks.filter((t) => THREE.PropertyBinding.findNode(scene, THREE.PropertyBinding.parseTrackName(t.name).nodeName));
      if (tracks.length === clip.tracks.length) out.push(clip);
      else if (tracks.length) out.push(new THREE.AnimationClip(clip.name, clip.duration, tracks, clip.blendMode));
    }
    byNode.set(node, out);
  }
  return byNode.get(node);
}

/** A regular (non-instanced) group for one placed model. */
export async function modelGroup(asset, height = null) {
  const { merged } = await loadModelParts(asset, null, height);
  const g = new THREE.Group();
  for (const part of merged) {
    const mesh = new THREE.Mesh(part.geometry, part.material);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(part.matrix);
    mesh.castShadow = mesh.receiveShadow = true;
    g.add(mesh);
  }
  return g;
}
