// Lakes, rivers and sea: a flat surface at the water level, shaded with
//  - depth from the terrain, baked into a small texture over the water rectangle (no depth
//    pre-pass): clear turquoise shallows that show the bed, dark blue-green deep water, a soft
//    shoreline that fades out where the depth reaches 0, wet sand and shore foam;
//  - several scrolling ripple layers at different scales and directions, with a slow patchy
//    "gust" pattern on top, so nothing tiles at distance; calmer on small water;
//  - Fresnel (looking down shows the bed, grazing angles mirror the surroundings), a sharp sun
//    glint from the scene's sun (shadowed, capped so it blooms a little and never at night), and
//    lamp highlights from point lights;
//  - reflections from a local reflection probe: the scene (terrain, mountains, trees, buildings,
//    sky) rendered into a small cube map from the middle of the water, one cube face per frame,
//    only when something changed. No per-frame second scene render.
// Two material paths share all of this: the classic WebGLRenderer (a patched
// MeshPhysicalMaterial) and WebGPURenderer (a TSL node material in water-gpu.js).

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { mulberry32 } from './noise.js';
import { horizonHeight } from './terrain-field.js';
import { tween } from './fx.js';
import { allInstances } from './instcull.js';
import { setShore } from './terrain-look.js';

const gpu = GPU.on ? await import('./water-gpu.js') : null;

const DEEP = 60; // depth used where there is no terrain under the water at all (meters)
const MAX_TEXELS = 65536; // fine depth bake: at most 256 x 256 samples
const COARSE_TEXELS = 3600; // first bake, done at once: about 60 x 60 samples
const BAKE_BUDGET_MS = 2.5; // per frame, for the time-sliced fine bake
const PROBE_SIZE = 256;
const Q = { low: 0, medium: 1, high: 2 };

// ---- ripple texture ----------------------------------------------------------

let normalTex = null;

/**
 * Tiling ripple texture: RG = surface slope (x, z), B = height (used for foam and gust
 * patterns). A sum of directional waves with integer wave numbers (so it tiles), spread
 * around a wind direction, with a natural falloff of amplitude with wave number.
 */
export function makeWaterNormalMap() {
  if (normalTex) return normalTex;
  const N = 256, M = N - 1;
  const SIN = new Float32Array(N), COS = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    SIN[i] = Math.sin((2 * Math.PI * i) / N);
    COS[i] = Math.cos((2 * Math.PI * i) / N);
  }
  const rand = mulberry32(7);
  const waves = [];
  while (waves.length < 72) {
    const k = 2 * Math.pow(14, rand()); // 2..28 waves per tile, log-uniform
    let a = (rand() - 0.5) * 2.4;
    if (rand() < 0.2) a += Math.PI; // some waves run against the wind
    const kx = Math.round(Math.cos(a) * k), ky = Math.round(Math.sin(a) * k);
    if (!kx && !ky) continue;
    waves.push({ kx, ky, ph: Math.floor(rand() * N), amp: Math.pow(Math.hypot(kx, ky), -1.8) * (0.6 + 0.8 * rand()) });
  }
  const sx = new Float32Array(N * N), sy = new Float32Array(N * N), h = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let hh = 0, dx = 0, dy = 0;
      for (const w of waves) {
        const i = (w.kx * x + w.ky * y + w.ph) & M;
        hh += w.amp * SIN[i];
        const c = w.amp * COS[i];
        dx += c * w.kx;
        dy += c * w.ky;
      }
      const o = y * N + x;
      h[o] = hh;
      sx[o] = dx;
      sy[o] = dy;
    }
  }
  let ss = 0, hMin = Infinity, hMax = -Infinity;
  for (let o = 0; o < N * N; o++) {
    ss += sx[o] * sx[o] + sy[o] * sy[o];
    hMin = Math.min(hMin, h[o]);
    hMax = Math.max(hMax, h[o]);
  }
  const rms = Math.sqrt(ss / (2 * N * N));
  const data = new Uint8Array(N * N * 4);
  const enc = (v) => Math.max(0, Math.min(255, Math.round((0.5 + (0.25 * v) / rms) * 255))); // +-2 rms
  for (let o = 0; o < N * N; o++) {
    data[o * 4] = enc(sx[o]);
    data[o * 4 + 1] = enc(sy[o]);
    data[o * 4 + 2] = Math.round(((h[o] - hMin) / (hMax - hMin)) * 255);
    data[o * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  normalTex = tex;
  return tex;
}

// Ripple layers: [tile size m, direction rad, slope at waves=0, slope added at waves=1, speed factor].
// Layer 4 only at high quality, 3 from medium. Directions stay within ~1 rad of a shared wind.
export const LAYERS = [
  [97, 0.2, 0.01, 0.05, 1.0],
  [31, -0.5, 0.013, 0.065, 1.0],
  [9.7, 0.7, 0.016, 0.05, 1.0],
  [2.9, -0.9, 0.018, 0.035, 1.0],
  [0.83, 1.3, 0.016, 0.022, 1.0],
];

// ---- shared per-frame work: quality, time-sliced bakes, probe captures ---------

const live = new Set(); // every water view (their meshes are hidden while a probe renders)
const bakes = []; // pending fine depth bakes
let capture = null; // probe capture in progress: { w, face }
let lastFrame = -1;
let quality = readQuality();
let qualityCheck = 0;

function readQuality() {
  try {
    // WebGPU's post saves its own key (it has an extra 'ultra' level, drawn like high here).
    const q = (GPU.on && localStorage.getItem('world.quality.gpu')) || localStorage.getItem('world.quality');
    return q === 'ultra' ? 'high' : q in Q ? q : 'high';
  } catch {
    return 'high';
  }
}

function frameWork(time, now) {
  if (time === lastFrame) return;
  lastFrame = time;
  if (now > qualityCheck) {
    qualityCheck = now + 1; // the quality key (Q) is saved by post.js; check once a second
    const q = readQuality();
    if (q !== quality) {
      quality = q;
      for (const w of live) w.setQuality(q);
    }
  }
  // Fine depth bakes: a few milliseconds per frame, oldest first.
  const end = performance.now() + BAKE_BUDGET_MS;
  while (bakes.length && performance.now() < end) {
    const job = bakes[0];
    if (job.step(end)) bakes.shift();
  }
  // Reflection probes: one cube face per frame, for one water at a time.
  if (!capture) {
    let best = null;
    for (const w of live) if (w.probeWanted(now) && (!best || w.probeDistance < best.probeDistance)) best = w;
    if (best) capture = { w: best, face: 0 };
  }
  if (capture) {
    const { w } = capture;
    if (!live.has(w)) capture = null;
    else if (w.renderProbeFace(capture.face++) === false || capture.face === 6) {
      if (capture.face === 6) w.probeDone(now);
      capture = null;
    }
  }
}

/** Finishes pending depth bakes at once (tests, loading screens). */
export function flushWaterBakes() {
  while (bakes.length) bakes.shift().step();
}

// ---- depth bake -----------------------------------------------------------------

function gridFor(sx, sz, maxTexels, minTexel) {
  const t = Math.max(minTexel, Math.sqrt((sx * sz) / maxTexels));
  return [Math.max(4, Math.min(512, Math.ceil(sx / t))), Math.max(4, Math.min(512, Math.ceil(sz / t)))];
}

/**
 * Ground height under the water: the highest terrain there, or the horizon ground, or nothing. Past
 * the land's edge (where it has sunk to the horizon ground) a sea gets deep toward the horizon, so open
 * water reads as open water, not a lagoon a hand deep with a hard ring where the land stops.
 */
function groundSampler(fields) {
  const main = [...fields].sort((a, b) => b.def.size - a.def.size)[0];
  const edge = main && (main.def.edge_falloff ?? true);
  const outside = edge ? horizonHeight(main.def) - 0.3 : null;
  const [mx, mz] = main?.def.center ?? [0, 0], half = (main?.def.size ?? 0) / 2;
  const open = (x, z) => {
    const k = (Math.hypot(x - mx, z - mz) / half - 0.86) / 0.5;
    return k <= 0 ? 0 : 30 * Math.min(1, k * k * (3 - 2 * Math.min(1, k)));
  };
  return (x, z) => {
    let h = -Infinity;
    for (const f of fields) if (f.contains(x, z)) h = Math.max(h, f.heightAt(x, z));
    if (h === -Infinity) return edge ? outside - open(x, z) : outside;
    return edge && h <= outside + 0.35 ? h - open(x, z) : h;
  };
}

/** Heights at texel centers, row by row; step(deadline) returns true when done. */
function heightJob(rect, W, H, fields, onDone) {
  const ground = groundSampler(fields);
  const out = new Float32Array(W * H);
  let row = 0;
  const job = {
    cancelled: false,
    step(deadline) {
      while (row < H) {
        const z = rect.z0 + ((row + 0.5) * rect.sz) / H;
        for (let i = 0; i < W; i++) {
          const g = ground(rect.x0 + ((i + 0.5) * rect.sx) / W, z);
          out[row * W + i] = g === null ? NaN : g;
        }
        row++;
        if (deadline !== undefined && performance.now() > deadline) break;
      }
      if (row < H) return false;
      if (!job.cancelled) onDone(out);
      return true;
    },
  };
  return job;
}

/** Bilinear resample of a height grid (coarse first bake -> texture size). */
function resample(src, w0, h0, W, H) {
  const out = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    const fy = Math.min(h0 - 1, Math.max(0, ((j + 0.5) / H) * h0 - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(h0 - 1, y0 + 1), ty = fy - y0;
    for (let i = 0; i < W; i++) {
      const fx = Math.min(w0 - 1, Math.max(0, ((i + 0.5) / W) * w0 - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(w0 - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * w0 + x0] * (1 - tx) + src[y0 * w0 + x1] * tx;
      const b = src[y1 * w0 + x0] * (1 - tx) + src[y1 * w0 + x1] * tx;
      out[j * W + i] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}

/**
 * Heights -> RG half floats: R = water depth in meters (negative on land), G = distance to
 * the shoreline in meters (for foam). Near the shore the depth is the minimum of its
 * neighbours, so the faded edge always reaches the real waterline and no hard line shows.
 */
function encodeDepth(heights, W, H, level, tx, tz, data) {
  const n = W * H;
  const d = new Float32Array(n);
  for (let k = 0; k < n; k++) d[k] = Number.isNaN(heights[k]) ? DEEP : Math.min(DEEP, level - heights[k]);
  const e = new Float32Array(n);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const k = j * W + i;
      let v = d[k];
      if (v < 2.5) {
        for (let b = Math.max(0, j - 1); b <= Math.min(H - 1, j + 1); b++)
          for (let a = Math.max(0, i - 1); a <= Math.min(W - 1, i + 1); a++) v = Math.min(v, d[b * W + a]);
      }
      e[k] = v;
    }
  }
  // Distance to the shoreline: sub-texel seeds next to land, then a two-pass chamfer.
  const BIG = 64;
  const dist = new Float32Array(n).fill(BIG);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const k = j * W + i;
      if (e[k] <= 0) {
        dist[k] = 0;
        continue;
      }
      const seed = (k2, step) => {
        if (e[k2] <= 0) dist[k] = Math.min(dist[k], (step * e[k]) / (e[k] - e[k2]));
      };
      if (i > 0) seed(k - 1, tx);
      if (i < W - 1) seed(k + 1, tx);
      if (j > 0) seed(k - W, tz);
      if (j < H - 1) seed(k + W, tz);
    }
  }
  const diag = Math.hypot(tx, tz);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const k = j * W + i;
      let v = dist[k];
      if (i > 0) v = Math.min(v, dist[k - 1] + tx);
      if (j > 0) {
        v = Math.min(v, dist[k - W] + tz);
        if (i > 0) v = Math.min(v, dist[k - W - 1] + diag);
        if (i < W - 1) v = Math.min(v, dist[k - W + 1] + diag);
      }
      dist[k] = v;
    }
  }
  for (let j = H - 1; j >= 0; j--) {
    for (let i = W - 1; i >= 0; i--) {
      const k = j * W + i;
      let v = dist[k];
      if (i < W - 1) v = Math.min(v, dist[k + 1] + tx);
      if (j < H - 1) {
        v = Math.min(v, dist[k + W] + tz);
        if (i < W - 1) v = Math.min(v, dist[k + W + 1] + diag);
        if (i > 0) v = Math.min(v, dist[k + W - 1] + diag);
      }
      dist[k] = v;
    }
  }
  const half = THREE.DataUtils.toHalfFloat;
  for (let k = 0; k < n; k++) {
    data[k * 2] = half(Math.max(-30, e[k]));
    data[k * 2 + 1] = half(Math.min(BIG, dist[k]));
  }
}

// ---- appearance parameters --------------------------------------------------------

const lin = (hex) => new THREE.Color(hex); // three converts hex (sRGB) to linear

/** How rough the water is when the world does not say: calm ponds, livelier big water. */
export function defaultWaves(sx, sz) {
  const L = Math.sqrt(sx * sz);
  return Math.min(0.55, Math.max(0.08, 0.05 + 0.18 * Math.log10(L / 25)));
}

function bodyColors(e) {
  const base = lin(e.color ?? '#2a6878');
  // Deep: the tint itself, darkened. Shallow: lighter and greener, like clear water over sand.
  const deep = base.clone().multiplyScalar(0.13);
  const shallow = base.clone().lerp(lin('#46b8a2'), 0.6).multiplyScalar(0.5);
  return { deep, shallow };
}

/** Visibility in meters from the old "opacity": 1 = muddy, 0.85 = normal lake (4.5 m), 0.2 = crystal clear. */
const visibility = (opacity) => 0.8 + 30 * Math.pow(1 - Math.min(1, Math.max(0.1, opacity)), 1.1);

// ---- WebGL material: MeshPhysicalMaterial with patched shader chunks ---------------------

const GL_PARS = /* glsl */ `
uniform sampler2D uWN;
uniform sampler2D uWD;
uniform vec4 uWRect;    // x0, z0, 1/size_x, 1/size_z
uniform vec4 uWOrigin;  // water center x, z
uniform vec4 uWOff0;    // ripple layer offsets: 0.xy 1.xy
uniform vec4 uWOff1;    // 2.xy 3.xy
uniform vec4 uWOff2;    // 4.xy gust.xy
uniform vec4 uWOff3;    // foam noise xy
uniform vec4 uWParams;  // waves, visibility m, time s, fade
uniform vec4 uWFoam;    // foam width m, foam strength, brightness cap, -
uniform vec4 uWProbe;   // probe center xyz, parallax radius (0 = no probe)
uniform vec3 uWShallow;
uniform vec3 uWDeep;
varying vec3 vWaterWorld;

vec2 wLayer( vec2 p, float L, float th, vec2 off ) {
  float c = cos( th ), s = sin( th );
  vec2 u = vec2( c * p.x - s * p.y, s * p.x + c * p.y ) / L + off;
  vec2 t = ( texture2D( uWN, u ).rg * 2.0 - 1.0 ) * 2.0;
  return vec2( c * t.x + s * t.y, - s * t.x + c * t.y );
}
`;

const GL_SURFACE = /* glsl */ `
vec3 wP = vWaterWorld;
vec3 wEye = cameraPosition - wP;
float wDist = length( wEye );
vec3 wV = wEye / max( wDist, 1e-3 );
vec2 wDS = texture2D( uWD, ( wP.xz - uWRect.xy ) * uWRect.zw ).rg;
float wDepth = wDS.x;
float wShore = wDS.y;
float wWaves = uWParams.x;
vec2 wp = wP.xz - uWOrigin.xy;

// Ripples: slopes of several layers add up. Small ones fade with distance (they would only
// shimmer), a slow gust pattern makes patches of ruffled and glassy water.
#if WATER_Q >= 1
float wGust = smoothstep( 0.3, 0.72, texture2D( uWN, wp / 290.0 + uWOff2.zw ).b );
#else
float wGust = 0.5;
#endif
float wFine = mix( 0.45, 1.35, wGust );
vec2 wS = vec2( 0.0 );
wS += wLayer( wp, 97.0, 0.2, uWOff0.xy ) * ( 0.01 + 0.05 * wWaves );
wS += wLayer( wp, 31.0, -0.5, uWOff0.zw ) * ( 0.013 + 0.065 * wWaves );
wS += wLayer( wp, 9.7, 0.7, uWOff1.xy ) * ( 0.016 + 0.05 * wWaves ) * wFine * ( 1.0 - 0.5 * smoothstep( 250.0, 1200.0, wDist ) );
#if WATER_Q >= 1
wS += wLayer( wp, 2.9, -0.9, uWOff1.zw ) * ( 0.018 + 0.035 * wWaves ) * wFine * ( 1.0 - smoothstep( 30.0, 160.0, wDist ) );
#endif
#if WATER_Q >= 2
wS += wLayer( wp, 0.83, 1.3, uWOff2.xy ) * ( 0.016 + 0.022 * wWaves ) * wFine * ( 1.0 - smoothstep( 6.0, 45.0, wDist ) );
#endif
// Sheltered right at the shore, and flatter at grazing angles (no sparkling noise at the horizon).
wS *= mix( 0.45, 1.0, smoothstep( 0.0, 4.0, wShore ) ) * mix( 0.35, 1.0, smoothstep( 0.02, 0.3, wV.y ) );
vec3 wN = normalize( vec3( - wS.x, 1.0, - wS.y ) );

// Fresnel, and how much of the bed shows through (longer path through water at grazing angles).
float wNV = clamp( dot( wN, wV ), 0.0, 1.0 );
float wF = 0.02 + 0.98 * pow( 1.0 - wNV, 5.0 );
float wCosT = sqrt( 1.0 - ( 1.0 - wNV * wNV ) / 1.777 );
float wD = max( wDepth, 0.0 );
float wBody = 1.0 - exp( - wD * ( 1.0 + 1.0 / wCosT ) / uWParams.y );
vec3 wCol = mix( uWShallow, uWDeep, 1.0 - exp( - wD / ( uWParams.y * 0.8 ) ) );
float wAlpha = wBody + wF * ( 1.0 - wBody );
wAlpha = max( wAlpha, 0.3 * ( 1.0 - smoothstep( 0.0, 0.5, wDepth ) ) ); // wet, darker sand at the waterline

// Shore foam: a broken band at the waterline and swash lines running in toward the shore.
float wFoam = 0.0;
{
  float fw = uWFoam.x;
  float band = 1.0 - smoothstep( 0.0, fw * 0.35, wShore );
  #if WATER_Q >= 1
  float n = texture2D( uWN, wp * 0.29 + uWOff3.xy ).b * 0.6 + texture2D( uWN, wp * 0.071 - uWOff3.xy * 0.3 ).b * 0.4;
  float lines = pow( 0.5 + 0.5 * sin( ( wShore / ( fw * 0.5 ) + uWParams.z * 0.16 ) * 6.2832 ), 3.0 )
    * ( 1.0 - smoothstep( fw * 0.25, fw, wShore ) ) * ( 1.0 - smoothstep( 150.0, 450.0, wDist ) );
  wFoam = smoothstep( 0.5, 0.85, n + band * 0.35 + lines * 0.3 ) * max( band, lines * 0.75 );
  #else
  wFoam = band * 0.35;
  #endif
  wFoam *= uWFoam.y * smoothstep( 0.02, 0.12, wDepth );
}
diffuseColor.rgb = mix( wCol * wBody, vec3( 0.8 ), wFoam ); // premultiplied: body color x its opacity
wAlpha = mix( wAlpha, 1.0, wFoam );
float wEdge = smoothstep( 0.0, 0.22, wDepth ) * uWParams.w;
float wRough = ( 0.055 + 0.035 * wWaves + 0.13 * smoothstep( 30.0, 900.0, wDist ) ) * mix( 0.8, 1.15, wGust );
`;

const GL_RADIANCE = /* glsl */ `
#if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_PMREM ) && defined( RE_IndirectSpecular )
{
  vec3 wR = reflect( - wV, wN );
  wR.y = max( wR.y, 0.01 );
  wR = normalize( wR );
  if ( uWProbe.w > 0.0 ) {
    // Parallax: the probe sits in the middle of the water; aim at where the ray meets a
    // sphere around it, so the shore and its trees reflect in the right place.
    vec3 o = wP - uWProbe.xyz;
    float c = dot( o, o ) - uWProbe.w * uWProbe.w;
    if ( c < 0.0 ) {
      float b = dot( o, wR );
      wR = normalize( o + wR * ( - b + sqrt( b * b - c ) ) );
    }
  }
  radiance = textureLod( envMap, envMapRotation * wR, roughnessToMip( material.roughness ) ).rgb * envMapIntensity;
  // Sky only (no probe): darken toward the horizon, where the far shore would be.
  if ( uWProbe.w <= 0.0 ) radiance *= mix( 0.5, 1.0, smoothstep( 0.0, 0.2, wR.y ) );
}
#endif
`;

const GL_OUTPUT = /* glsl */ `
{
  // Premultiplied output: reflections and glints are not dimmed by transparency; the bed
  // behind shows through by (1 - alpha). Fog and premultiplication follow as usual.
  float wA = clamp( wAlpha * wEdge, 0.0, 1.0 );
  vec3 wC = min( outgoingLight, vec3( uWFoam.z ) ) * wEdge;
  gl_FragColor = vec4( wC / max( wA, 1e-4 ), wA );
}
`;

function glMaterial(U, q) {
  const mat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.08,
    metalness: 0,
    ior: 1.333,
    specularIntensity: 1,
    transparent: true,
    premultipliedAlpha: true,
  });
  mat.defines = { WATER_Q: q };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, U);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWaterWorld;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWaterWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <clipping_planes_pars_fragment>', `#include <clipping_planes_pars_fragment>\n${GL_PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${GL_SURFACE}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = wRough;')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize( ( viewMatrix * vec4( wN, 0.0 ) ).xyz );')
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${GL_RADIANCE}`)
      .replace('#include <opaque_fragment>', GL_OUTPUT);
  };
  mat.customProgramCacheKey = () => `water-${mat.defines.WATER_Q}`;
  return mat;
}

// ---- the water view ------------------------------------------------------------------

/**
 * e: water entity. ctx: { animate, normalMap, scene, env, fields() -> terrain height fields,
 * stamp() -> object that changes whenever the world's entities change }.
 */
export function buildWater(e, ctx) {
  const [sx, sz] = e.size ?? [e.size_x, e.size_z]; // older saved worlds used size: [x, z]
  const [cx, cz] = e.center;
  const level = e.level;
  const rect = { x0: cx - sx / 2, z0: cz - sz / 2, sx, sz };
  const waves = Math.min(1, Math.max(0, e.waves ?? defaultWaves(sx, sz)));
  const vis = visibility(e.opacity ?? 0.85);
  const { deep, shallow } = bodyColors(e);
  // The land draws its beaches and wet band from this surface (terrain-look.js).
  const shoreKey = {}; // this view's own (a rebuilt water may come before the old one goes)
  setShore(shoreKey, [rect.x0, rect.z0, rect.x0 + sx, rect.z0 + sz], level);

  // Depth texture: fixed size per water; a coarse bake now, the fine one over the next frames.
  const [W, H] = gridFor(sx, sz, MAX_TEXELS, 0.75);
  const depthData = new Uint16Array(W * H * 2);
  const depthTex = new THREE.DataTexture(depthData, W, H, THREE.RGFormat, THREE.HalfFloatType);
  depthTex.magFilter = depthTex.minFilter = THREE.LinearFilter;
  depthTex.wrapS = depthTex.wrapT = THREE.ClampToEdgeWrapping;
  depthTex.colorSpace = THREE.NoColorSpace;
  const writeDepth = (heights) => {
    encodeDepth(heights, W, H, level, sx / W, sz / H, depthData);
    depthTex.needsUpdate = true;
  };
  let fields = ctx.fields();
  {
    const [w0, h0] = gridFor(sx, sz, COARSE_TEXELS, 2);
    heightJob(rect, w0, h0, fields, (hs) => writeDepth(w0 === W && h0 === H ? hs : resample(hs, w0, h0, W, H))).step();
  }
  let job = null;
  let fine = null; // the last full-resolution heights
  const changedAreas = []; // boxes whose ground changed while a bake was running
  const rebake = () => {
    if (job) {
      job.cancelled = true;
      const k = bakes.indexOf(job);
      if (k >= 0) bakes.splice(k, 1); // not run to the end for nothing
    }
    job = heightJob(rect, W, H, fields, (hs) => {
      job = null;
      fine = hs;
      for (const b of changedAreas.splice(0)) sampleArea(...b);
      writeDepth(hs);
    });
    bakes.push(job);
  };
  rebake();
  /** The heights of the texels inside a box again (into `fine`): the rows [j0, j1], or null when the box misses the water. */
  const sampleArea = (x0, z0, x1, z1) => {
    const i0 = Math.max(0, Math.floor(((x0 - rect.x0) / sx) * W)), i1 = Math.min(W - 1, Math.ceil(((x1 - rect.x0) / sx) * W));
    const j0 = Math.max(0, Math.floor(((z0 - rect.z0) / sz) * H)), j1 = Math.min(H - 1, Math.ceil(((z1 - rect.z0) / sz) * H));
    if (i0 > i1 || j0 > j1) return null;
    const ground = groundSampler(fields);
    for (let j = j0; j <= j1; j++) {
      const z = rect.z0 + ((j + 0.5) * sz) / H;
      for (let i = i0; i <= i1; i++) {
        const g = ground(rect.x0 + ((i + 0.5) * sx) / W, z);
        fine[j * W + i] = g === null ? NaN : g;
      }
    }
    return [j0, j1];
  };
  // Only the rows near a change are encoded again: the shore distance reaches 64 m at most, so the
  // rows within 64 m of the change can differ, and a window 64 m wider still encodes them the same.
  const writeRows = ([j0, j1]) => {
    const M = Math.ceil(64 / (sz / H)) + 2;
    const r0 = Math.max(0, j0 - 2 * M), r1 = Math.min(H - 1, j1 + 2 * M);
    if (r1 - r0 + 1 >= H * 0.7) return writeDepth(fine);
    const tmp = new Uint16Array(W * (r1 - r0 + 1) * 2);
    encodeDepth(fine.subarray(r0 * W, (r1 + 1) * W), W, r1 - r0 + 1, level, sx / W, sz / H, tmp);
    const w0 = Math.max(0, j0 - M), w1 = Math.min(H - 1, j1 + M);
    depthData.set(tmp.subarray((w0 - r0) * W * 2, (w1 - r0 + 1) * W * 2), w0 * W * 2);
    depthTex.needsUpdate = true;
  };
  // The ground changed inside a box (a crater, destruct-terrain.js): those texels again, at once
  // (or, while the fine bake still runs, as soon as it is done).
  const rebakeArea = (x0, z0, x1, z1) => {
    if (!fine || job) return void changedAreas.push([x0, z0, x1, z1]);
    const rows = sampleArea(x0, z0, x1, z1);
    if (rows) writeRows(rows);
  };

  // Uniform values, shared by both material paths (mutated in place every frame).
  const U = {
    uWN: { value: ctx.normalMap ?? makeWaterNormalMap() },
    uWD: { value: depthTex },
    uWRect: { value: new THREE.Vector4(rect.x0, rect.z0, 1 / sx, 1 / sz) },
    uWOrigin: { value: new THREE.Vector4(cx, cz, 0, 0) },
    uWOff0: { value: new THREE.Vector4() },
    uWOff1: { value: new THREE.Vector4() },
    uWOff2: { value: new THREE.Vector4() },
    uWOff3: { value: new THREE.Vector4() },
    uWParams: { value: new THREE.Vector4(waves, vis, 0, ctx.animate ? 0 : 1) },
    uWFoam: { value: new THREE.Vector4(0.8 + 5 * waves, 0.25 + 0.75 * waves, 16, 0) },
    uWProbe: { value: new THREE.Vector4(0, 0, 0, 0) }, // w = parallax radius, 0 = no probe yet
    uWShallow: { value: new THREE.Vector3(shallow.r, shallow.g, shallow.b) },
    uWDeep: { value: new THREE.Vector3(deep.r, deep.g, deep.b) },
  };

  const makeMaterial = (q) => (gpu ? gpu.waterMaterial(U, Q[q]) : glMaterial(U, Q[q]));
  let q = quality;
  // WebGPU: one material per level, made once (a new one each switch compiled in the frame it first drew).
  const mats = gpu ? Object.fromEntries(Object.keys(Q).map((k) => [k, makeMaterial(k)])) : null;
  let mat = mats ? mats[q] : makeMaterial(q);
  const geo = new THREE.PlaneGeometry(sx, sz);
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(cx, level, cz);
  mesh.receiveShadow = true;
  // The other levels' materials ride along hidden: preparing a level (post-gpu.js, compile-queue.js
  // `all`) compiles them too. They never draw or take hits; their shadow flags match the water's
  // (shadow receiving is part of the shader, so a mismatch compiled a variant never drawn).
  if (mats) for (const k of Object.keys(Q)) {
    const s = new THREE.Mesh(geo, mats[k]);
    s.visible = false;
    s.receiveShadow = mesh.receiveShadow;
    s.castShadow = mesh.castShadow;
    s.raycast = () => {};
    mesh.add(s);
  }
  if (ctx.animate) {
    mesh.position.y = level - 6;
    tween(1.6, (k) => {
      mesh.position.y = level - 6 * (1 - k);
      U.uWParams.value.w = k;
    });
  }

  // Ripple motion: each layer drifts along its own direction; rivers (long and thin) also flow.
  const speed = 0.25 + 0.6 * waves;
  const flow = sx > 4 * sz ? [0.45, 0] : sz > 4 * sx ? [0, 0.45] : [0, 0];
  const offs = LAYERS.map(() => [Math.random(), Math.random()]);
  const gust = [0, 0], foamOff = [0, 0];
  const wrap = (v) => v - Math.floor(v);
  const advance = (dt) => {
    LAYERS.forEach(([L, th, , , f], i) => {
      const c = Math.cos(th), s = Math.sin(th);
      const v = (speed * f * Math.sqrt(L)) / 3; // bigger ripples travel faster
      // Pattern moves along its rotated +x, plus the flow (rotated into the layer's frame).
      const fx = c * flow[0] - s * flow[1], fz = s * flow[0] + c * flow[1];
      offs[i][0] = wrap(offs[i][0] - ((v + fx) * dt) / L);
      offs[i][1] = wrap(offs[i][1] - (fz * dt) / L + (0.07 * v * dt) / L);
    });
    gust[0] = wrap(gust[0] - (dt * (1.5 + flow[0])) / 290);
    gust[1] = wrap(gust[1] - (dt * (0.4 + flow[1])) / 290);
    foamOff[0] = wrap(foamOff[0] + dt * 0.011);
    foamOff[1] = wrap(foamOff[1] + dt * 0.007);
    U.uWOff0.value.set(offs[0][0], offs[0][1], offs[1][0], offs[1][1]);
    U.uWOff1.value.set(offs[2][0], offs[2][1], offs[3][0], offs[3][1]);
    U.uWOff2.value.set(offs[4][0], offs[4][1], gust[0], gust[1]);
    U.uWOff3.value.set(foamOff[0], foamOff[1], 0, 0);
  };
  advance(0);

  // Reflection probe: the world seen from the middle of the water (or, on big water, from the
  // nearest point to the camera), re-rendered one face per frame only after changes.
  const big = Math.max(sx, sz) > 700;
  const probe = {
    rt: null,
    cam: null,
    center: new THREE.Vector3(cx, level + 1.5, cz),
    radius: big ? 600 : 0.75 * Math.hypot(sx, sz) + 120, // past the shore: distant mountains keep their size
    ready: false,
    due: [0.3, 3, 10].map((s) => performance.now() / 1000 + s), // early recaptures pick up loaded textures
    dirtyAt: Infinity,
    dirtySince: Infinity,
    last: -Infinity,
    env: undefined,
  };
  const camXZ = new THREE.Vector2();
  let lastStamp = ctx.stamp();

  const view = {
    object: mesh,
    anchor: new THREE.Vector3(cx, level, cz),
    uniforms: U, // for debugging
    rebakeArea, // (x0, z0, x1, z1): the ground changed there (destruct-terrain.js)
    probeDistance: 0,
    setQuality(nq) {
      if (nq === q) return;
      q = nq;
      if (gpu) {
        mat = mats[q];
        mesh.material = mat;
      } else {
        mat.defines.WATER_Q = Q[q];
        mat.needsUpdate = true;
      }
      useProbe(q !== 'low' && probe.ready);
    },
    probeWanted(now) {
      if (q === 'low' || !ctx.env?.renderer) return false;
      if (view.probeDistance > 2500 + Math.max(sx, sz)) return false;
      if (probe.due.length && now > probe.due[0]) return true;
      if (!probe.ready) return false;
      if (now > probe.dirtyAt && now - probe.last > 1) return true;
      if (big && now - probe.last > 1.5) {
        const p = probeSpot();
        if (Math.hypot(p.x - probe.center.x, p.z - probe.center.z) > 150) return true;
      }
      return false;
    },
    renderProbeFace(i) {
      const renderer = ctx.env?.renderer;
      if (!renderer) return false;
      if (!probe.rt) {
        probe.rt = gpu ? gpu.cubeTarget(PROBE_SIZE) : new THREE.WebGLCubeRenderTarget(PROBE_SIZE, { type: THREE.HalfFloatType, generateMipmaps: false });
        probe.cam = new THREE.CubeCamera(0.5, 60000, probe.rt);
      }
      const cam = probe.cam;
      if (i === 0) {
        if (big) probe.center.copy(probeSpot());
        cam.position.copy(probe.center);
        cam.updateMatrixWorld(true);
      }
      if (cam.coordinateSystem !== renderer.coordinateSystem) {
        cam.coordinateSystem = renderer.coordinateSystem;
        cam.updateCoordinateSystem();
        cam.updateMatrixWorld(true);
      }
      allInstances(() => renderFace(renderer, ctx.scene, probe.rt, cam.children[i], i)); // every instance, not just the ones in view (instcull.js)
      return true;
    },
    probeDone(now) {
      probe.last = now;
      probe.dirtyAt = probe.dirtySince = Infinity;
      while (probe.due.length && probe.due[0] < now + 0.5) probe.due.shift();
      probe.rt.texture.needsPMREMUpdate = true;
      probe.ready = true;
      U.uWProbe.value.set(probe.center.x, probe.center.y, probe.center.z, probe.radius);
      useProbe(q !== 'low');
    },
    update(dt, time, camera, night) {
      const now = performance.now() / 1000;
      if (camera) {
        camXZ.set(camera.position.x, camera.position.z);
        const dx = Math.max(0, Math.abs(camXZ.x - cx) - sx / 2), dz = Math.max(0, Math.abs(camXZ.y - cz) - sz / 2);
        view.probeDistance = Math.hypot(dx, dz);
      }
      frameWork(time, now);
      advance(dt);
      const P = U.uWParams.value;
      P.z = (P.z + dt) % 1000;
      // Sun glint cap: bright sparkles that bloom a little by day, only soft highlights at night.
      const sun = ctx.env?.sun?.intensity ?? 3;
      U.uWFoam.value.z = 1.2 + 15 * Math.min(1, sun / 3.2) * (1 - (night ?? 0));
      mat.envMapIntensity = ctx.scene.environmentIntensity ?? 1;

      // World changed: re-bake when the terrain did, refresh the reflections either way.
      const stamp = ctx.stamp();
      if (stamp !== lastStamp) {
        lastStamp = stamp;
        const fs = ctx.fields();
        if (fs.length !== fields.length || fs.some((f, k) => f !== fields[k])) {
          fields = fs;
          rebake();
        }
        if (probe.dirtySince === Infinity) probe.dirtySince = now;
        probe.dirtyAt = Math.min(now + 2.5, probe.dirtySince + 8); // wait for a build burst to settle
      }
      // Sky or sun changed: env.js re-captured the sky. (Under WebGPU it re-renders into the same
      // texture, so the texture alone would never tell: the night lake kept mirroring the day.)
      const sky = ctx.env?.envVersion ?? ctx.scene.environment;
      if (sky !== probe.env) {
        probe.env = sky;
        if (probe.ready) probe.dirtyAt = Math.min(probe.dirtyAt, now + 0.5);
      }
    },
    dispose() {
      live.delete(view);
      setShore(shoreKey, null);
      if (job) job.cancelled = true;
      const k = bakes.indexOf(job);
      if (k >= 0) bakes.splice(k, 1);
      geo.dispose();
      for (const m of mats ? Object.values(mats) : [mat]) m.dispose();
      depthTex.dispose();
      probe.rt?.dispose();
    },
  };

  function probeSpot() {
    const hx = Math.max(0, sx / 2 - 20), hz = Math.max(0, sz / 2 - 20);
    return new THREE.Vector3(Math.min(cx + hx, Math.max(cx - hx, camXZ.x)), level + 1.5, Math.min(cz + hz, Math.max(cz - hz, camXZ.y)));
  }

  function useProbe(on) {
    const want = on && probe.ready ? probe.rt.texture : null;
    if (!want) U.uWProbe.value.w = 0;
    else U.uWProbe.value.set(probe.center.x, probe.center.y, probe.center.z, probe.radius);
    // Each level's material gets the probe it will draw with (low has none), so the hidden copies
    // compile as they will be used.
    const tex = probe.ready ? probe.rt.texture : null;
    for (const [k, m] of mats ? Object.entries(mats) : [[q, mat]]) {
      const w = m === mat ? want : k !== 'low' ? tex : null;
      if (m.envMap !== w) {
        m.envMap = w;
        m.needsUpdate = true;
      }
    }
  }

  live.add(view);
  return view;
}

// ---- probe face rendering ----------------------------------------------------------------

function renderFace(renderer, scene, rt, camera, face) {
  const hidden = [];
  for (const w of live) {
    if (w.object.visible) {
      w.object.visible = false;
      hidden.push(w.object);
    }
  }
  // Reuse the current shadow maps instead of re-rendering them for the probe camera.
  const lights = scene.children.filter((o) => o.isLight && o.castShadow && o.shadow?.autoUpdate);
  for (const l of lights) l.shadow.autoUpdate = false;
  const sm = renderer.shadowMap;
  const smAuto = sm?.autoUpdate;
  if (sm && smAuto !== undefined) sm.autoUpdate = false;
  const prev = renderer.getRenderTarget(), prevFace = renderer.getActiveCubeFace(), prevMip = renderer.getActiveMipmapLevel();
  const autoClear = renderer.autoClear;
  const xr = renderer.xr?.enabled;
  if (renderer.xr) renderer.xr.enabled = false;
  renderer.autoClear = true;
  try {
    renderer.setRenderTarget(rt, face);
    renderer.render(scene, camera);
  } finally {
    renderer.setRenderTarget(prev, prevFace, prevMip);
    renderer.autoClear = autoClear;
    if (renderer.xr) renderer.xr.enabled = xr;
    if (sm && smAuto !== undefined) sm.autoUpdate = smAuto;
    for (const l of lights) l.shadow.autoUpdate = true;
    for (const o of hidden) o.visible = true;
  }
}
