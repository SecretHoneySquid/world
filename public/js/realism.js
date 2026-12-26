// The photographic look of every world: exposure, tone and color grade, aerial perspective, wet
// surfaces and skin. env.js feeds it the resolved environment every frame (update()); post-gpu.js
// and post.js put its grade into their output; materials opt in to wetness (wet()) and skin shading
// (skin()).
//
// Exposure. The picture is tone mapped with AgX (main.js), a filmic curve: highlights roll off to
// white instead of clipping into flat patches, and a lamp's hot core goes white while its glow keeps
// its color. Exposure is set for the time of day (EXPOSURE: a dusk street gets more than noon), and
// on medium and up the camera adapts to what it sees within limits (meter(): post-gpu.js measures
// the frame's average brightness a few times a second), so a room lit by lamps at noon is not a cave
// and looking into the sun does not blow out the street.
//
// Grade. The linear colors get a white balance, saturation and contrast (around mid grey, in log
// space) before tone mapping; afterwards cool shadows and warm highlights (split toning) and a slight
// vignette. Each mood is a preset (MOODS); with mood "auto" (the default) they follow the sun and
// the clouds: noon, golden hour, overcast, night, blended as the sun moves. post-gpu.js applies the
// grade with TSL nodes, post.js with GLSL. A LUT (a .cube file) can be blended in after the grade
// (setLut(), WebGPU).
//
// Aerial perspective (WebGPU: fogNode()): distant things fade into the color of the sky behind them,
// sampled from the sky's own light map, so a far tower at dusk turns warm on the sun's side and blue
// opposite, and the land meets the horizon without a seam. Two layers: haze (env.haze: thin, 1200 m
// scale height, shows over hundreds of meters to kilometers) and fog (env.fog_density: an exp2 fog as
// before, thinning above env.fog_height), each integrated along the view ray. The classic WebGL
// renderer keeps exp2 fog with a matching density and color.
//
// Wet surfaces: env.wetness (0-1) and env.puddles (0-1). Materials opt in with wet(material)
// (roads, sidewalks, terrain): their up-facing parts get darker and glossier, with puddles that
// mirror the street around them (from medium up the reflection probe, reflect-probe.js; on ultra
// also the screen-space reflections) and the sky; walls a little.
//
// Skin: skin(material) lets light wrap a little past the shadow line, tinted red, as light scattered
// under the skin does; cheap, and faces stop looking like plastic.

import * as THREE from 'three';
import { GPU } from './gpu.js';

const NODES = GPU.on ? await import('three/webgpu') : null;
const TSL = GPU.on ? await import('three/tsl') : null;

const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, k) => a + (b - a) * k;

// ---- moods --------------------------------------------------------------------------------------
//
// wb: white balance (linear gains, normalized to keep brightness); sat, contrast: before tone
// mapping; shadows / highlights: display-space tints (split toning); vignette: darkening at the
// corners; ev: exposure offset (stops) on top of the time of day's; key: the average brightness the
// auto exposure aims for (a dusk or night scene stays darker than noon).
export const MOODS = {
  // Daylight leans warm (the sky's fill light is blue, and shade had read cold and grey); split toning
  // warms the highlights and cools the shadows. Contrast stays photographic: AgX has its own curve, and
  // at 1.22-1.24 here on top of it (with the old clarity) shade went near black and the picture looked
  // like an over-processed HDR photo.
  neutral: { wb: [1.04, 1, 0.94], sat: 1.1, contrast: 1.14, shadows: [0.96, 0.99, 1.05], highlights: [1.04, 1, 0.94], vignette: 0.15, ev: 0, key: 0.14 },
  noon: { wb: [1.04, 1, 0.95], sat: 1.1, contrast: 1.15, shadows: [0.95, 0.99, 1.06], highlights: [1.04, 1, 0.95], vignette: 0.13, ev: 0, key: 0.15 },
  golden: { wb: [1.07, 1, 0.9], sat: 1.15, contrast: 1.12, shadows: [0.92, 0.98, 1.12], highlights: [1.08, 1, 0.88], vignette: 0.2, ev: 0.1, key: 0.13 },
  overcast: { wb: [1.02, 1, 0.98], sat: 0.95, contrast: 1.16, shadows: [0.96, 0.99, 1.05], highlights: [1.03, 1, 0.96], vignette: 0.18, ev: 0.15, key: 0.12 },
  night: { wb: [0.98, 0.99, 1.04], sat: 1.0, contrast: 1.18, shadows: [0.9, 0.96, 1.16], highlights: [1.12, 1, 0.84], vignette: 0.26, ev: 0, key: 0.06 },
  moody: { wb: [0.97, 0.99, 1.04], sat: 0.82, contrast: 1.26, shadows: [0.9, 0.98, 1.1], highlights: [1.08, 1, 0.88], vignette: 0.3, ev: -0.15, key: 0.09 },
};
export const MOOD_NAMES = ['auto', ...Object.keys(MOODS)];

// Exposure by time of day (multiplier before tone mapping): sun elevation (degrees) -> exposure.
// The sun and sky fall off fast below 10 degrees, and a camera opens up for them.
const EXPOSURE = [[-12, 1.15], [-6, 1.35], [-2, 1.6], [2, 1.55], [6, 1.3], [14, 1.08], [30, 0.98], [90, 0.95]];
const exposureFor = (el) => {
  if (el <= EXPOSURE[0][0]) return EXPOSURE[0][1];
  for (let i = 1; i < EXPOSURE.length; i++) {
    const [e1, v1] = EXPOSURE[i], [e0, v0] = EXPOSURE[i - 1];
    if (el <= e1) return lerp(v0, v1, smooth(e0, e1, el));
  }
  return EXPOSURE[EXPOSURE.length - 1][1];
};
// Auto exposure: the share of the difference to the metered exposure the camera follows (0: fixed,
// 1: every scene mid grey), its limits in stops around the time of day's exposure, how fast it
// adapts (stops per second at most, and the time constant). The average it aims for is the mood's key.
const AE = { follow: 0.5, down: -1.5, up: 1.2, rate: 2.5, tau: 0.6 };
// With the probe lighting on (gi.js: state.gi, 0-1) shaded streets and alleys are darker than the
// flat sky fill had them: the camera opens up for them a little further, as one would in a street
// canyon (open squares meter as before: the same exposure).
const AE_GI = { follow: 0.62, up: 1.7 };

/** The mood weights for a resolved environment (c: env.js resolve()) and the raw env. */
function moodWeights(c, env) {
  const mood = env?.mood && env.mood !== 'auto' && MOODS[env.mood] ? env.mood : null;
  if (mood) return { [mood]: 1 };
  if (c.sky === 'gradient') return { neutral: 1 };
  if (c.sky === 'space') return { night: 0.6, neutral: 0.4 };
  const el = c.elevation;
  // Through twilight (to -6 and the blue hour after it) the grade stays golden, then turns to night.
  const night = 1 - smooth(-11, -3, el);
  const golden = smooth(-6, 1, el) * (1 - smooth(6, 20, el)) * (1 - night);
  const noon = smooth(30, 55, el) * (1 - night);
  const day = Math.max(0, 1 - night - golden - noon);
  const overcast = smooth(0.45, 0.9, c.clouds ?? 0) * (1 - night);
  const k = 1 - overcast;
  return { night, golden: golden * k, noon: noon * k, neutral: day * k, overcast };
}

/** Blended grade parameters for some mood weights. */
function blend(weights) {
  const out = { wb: [0, 0, 0], sat: 0, contrast: 0, shadows: [0, 0, 0], highlights: [0, 0, 0], vignette: 0, ev: 0, key: 0 };
  let total = 0;
  for (const [name, w] of Object.entries(weights)) {
    const p = MOODS[name];
    if (!p || !(w > 0)) continue;
    total += w;
    for (const key of Object.keys(out)) {
      if (Array.isArray(out[key])) for (let i = 0; i < 3; i++) out[key][i] += p[key][i] * w;
      else out[key] += p[key] * w;
    }
  }
  if (total <= 0) return blend({ neutral: 1 });
  for (const key of Object.keys(out)) {
    if (Array.isArray(out[key])) for (let i = 0; i < 3; i++) out[key][i] /= total;
    else out[key] /= total;
  }
  return out;
}

// ---- state shared by both renderers -------------------------------------------------------------

/**
 * The current look, smoothed. exposure: final exposure (without env.exposure, which env.js applies
 * on top). wb, sat, contrast, shadows, highlights, vignette: the grade. haze, fog*: aerial
 * perspective. wetness, puddles: wet surfaces.
 */
export const state = {
  exposure: 1,
  baseExposure: 1,
  metered: null, // average scene luminance (pre-exposure) from the last meter reading, or null
  autoEv: 0, // the auto exposure's current correction, in stops
  autoExposure: true,
  gi: 0, // the probe lighting's share on screen (gi.js sets it; 0 without it)
  wb: [1, 1, 1],
  sat: 1,
  contrast: 1.1,
  shadows: [1, 1, 1],
  highlights: [1, 1, 1],
  vignette: 0.14,
  weights: { neutral: 1 },
  haze: 0.0002, // haze extinction per meter at ground level
  fogDensity: 0.0003, // exp2 fog density (as FogExp2) at ground level
  fogHeight: 400, // scale heights (meters)
  hazeHeight: 1200,
  fogColor: new THREE.Color('#9fb4cc'), // used where the sky is not sampled (gradient, space, a set fog_color)
  fogSky: 1, // 1: fog takes the sky's color (atmosphere sky, automatic fog color)
  fogFloor: new THREE.Color(0, 0, 0), // added to the sampled sky color (night glow)
  wetness: 0,
  puddles: 0,
  scan: { gain: 1, tint: [1, 1, 1] }, // how photoreal scans are lit now (scanLight below; splat.js)
};

/** Uniforms for the GLSL side (post.js, wet() and skin() on the classic renderer). */
export const glsl = {
  wb: { value: new THREE.Vector3(1, 1, 1) },
  sat: { value: 1 },
  contrast: { value: 1.1 },
  shadows: { value: new THREE.Vector3(1, 1, 1) },
  highlights: { value: new THREE.Vector3(1, 1, 1) },
  vignette: { value: 0.14 },
  wetness: { value: 0 },
  puddles: { value: 0 },
  wetNoise: { value: null },
};

// TSL uniforms (WebGPU only).
const U = TSL
  ? {
      wb: TSL.uniform(new THREE.Vector3(1, 1, 1)),
      sat: TSL.uniform(1),
      contrast: TSL.uniform(1.1),
      shadows: TSL.uniform(new THREE.Vector3(1, 1, 1)),
      highlights: TSL.uniform(new THREE.Vector3(1, 1, 1)),
      vignette: TSL.uniform(0.14),
      lutMix: TSL.uniform(0),
      haze: TSL.uniform(0.0002),
      fogDensity: TSL.uniform(0.0003),
      fogHeight: TSL.uniform(400),
      hazeHeight: TSL.uniform(1200),
      fogColor: TSL.uniform(new THREE.Color('#9fb4cc')),
      fogSky: TSL.uniform(1),
      fogFloor: TSL.uniform(new THREE.Color(0, 0, 0)),
      wetness: TSL.uniform(0),
      puddles: TSL.uniform(0),
      clarity: TSL.uniform(0),
      clarityRadius: TSL.uniform(1),
    }
  : null;

/** Local contrast in the finish (WebGPU, post-gpu.js sets it by graphics level; 0: off). */
export function setClarity(amount) {
  if (U) U.clarity.value = amount;
}

let first = true;

/**
 * Once a frame from env.js: c is the resolved (tweened) environment, env the raw settings, night 0-1.
 * Returns the exposure to use (env.exposure not included).
 */
export function update(dt, c, env, night) {
  state.weights = moodWeights(c, env);
  const target = blend(state.weights);
  // Grade changes ease in (a mood switch is a second's cross-fade; the sun's own motion is slower).
  const k = first ? 1 : 1 - Math.exp(-dt / 0.8);
  first = false;
  for (const key of ['wb', 'shadows', 'highlights']) for (let i = 0; i < 3; i++) state[key][i] = lerp(state[key][i], target[key][i], k);
  for (const key of ['sat', 'contrast', 'vignette']) state[key] = lerp(state[key], target[key], k);

  // Exposure: the time of day's, the mood's offset, then the camera's adaptation.
  const atmosphere = c.sky === 'atmosphere' || c.sky === 'hdri'; // (a photographed sky is scaled to the physical one's level: env.js)
  const base = (atmosphere ? exposureFor(c.elevation) : c.sky === 'space' ? 1.1 : 1.0) * 2 ** target.ev;
  state.baseExposure = base;
  let ev = 0;
  if (state.autoExposure && state.metered != null) {
    // What would bring the average to the key, followed in part and within limits. At night it
    // opens up less: the dark is the point, and the lamps and windows should pop out of it.
    const want = Math.log2(target.key / Math.max(1e-4, state.metered * base));
    const g = state.gi, follow = lerp(AE.follow, AE_GI.follow, g), up = lerp(AE.up, AE_GI.up, g);
    ev = Math.min(up * (1 - 0.65 * night), Math.max(AE.down, want * follow));
  }
  const maxStep = AE.rate * dt;
  state.autoEv += Math.max(-maxStep, Math.min(maxStep, (ev - state.autoEv) * (1 - Math.exp(-dt / AE.tau))));
  state.exposure = base * 2 ** state.autoEv;

  // Aerial perspective. Haze: thin and high (the boundary layer); fog: env.fog_density as it was (an
  // exp2 fog), now thinning with height above fog_height's scale.
  state.haze = 0.00004 + (c.haze ?? 0.2) ** 1.4 * 0.0016;
  state.fogDensity = c.fogDensity ?? 0.0003;
  state.fogHeight = c.fogHeight ?? 400;
  state.fogColor.copy(c.fog);
  state.fogSky = atmosphere && c.fogAuto ? 1 : 0;
  // A faint glow in the night haze (light from the ground, a city's sky glow).
  state.fogFloor.setRGB(0.004, 0.006, 0.012).multiplyScalar(night);
  state.wetness = c.wetness ?? 0;
  state.puddles = (c.puddles ?? 0.5) * state.wetness;
  scanLight(c, night, atmosphere);
  writeUniforms();
  return state.exposure;
}

// ---- photoreal scans --------------------------------------------------------------------------------
//
// A scan's colors have its capture's light baked in (splat.js makes them linear). Shown as they are
// they look the same at noon and at midnight, and glow at night. Here they get the light an average
// surface of the world gets now, per unit of albedo: the sun on surfaces turned every way (about half
// face it: horizontal ones by the sun's height, upright ones by its angle) plus the sky's fill, over
// pi (Lambert), with the tint of that mix of sun and sky light, half way to white (a scan keeps its own
// white balance). No direction: the scan's own shading stays, so an overcast or matching-time capture
// fits best. SCAN_FILL is the sky's fill light by full day under a clear sky (its light map, measured
// against lit test meshes beside a test scan). At night the "sun" is a weak moon (env.js) that lights
// few of the faces in view (MOON_SHARE) and the fill is the night's hemisphere light: a scan goes about
// as dark as the meshes around it (measured the same way), blue-grey, instead of glowing.
const SCAN_FILL = 1.6, SCAN_KEY = 1.0, MOON_SHARE = 0.06;
const _sunTint = new THREE.Color(), _skyTint = new THREE.Color();
function scanLight(c, night, atmosphere) {
  const el = ((c.elevation ?? 30) * Math.PI) / 180;
  const day = smooth(-4, 14, c.elevation ?? 30);
  const overcast = c.overcast ?? 0;
  const moon = c.elevation <= -1;
  const sun = moon ? (c.sunIntensity ?? 0) * MOON_SHARE : (c.sunIntensity ?? 0) * (0.5 * Math.max(0, Math.sin(el)) + 0.2 * Math.max(0, Math.cos(el)));
  _skyTint.copy(c.ambientColor ?? WHITE_C);
  const ambient = (0.2126 * _skyTint.r + 0.7152 * _skyTint.g + 0.0722 * _skyTint.b) * (c.ambientIntensity ?? 0.7);
  const sky = atmosphere ? SCAN_FILL * day * (1 + 0.3 * overcast) + ambient * (1 - day) : ambient * 0.85;
  const total = sun + sky;
  state.scan.gain = (SCAN_KEY * total) / Math.PI;
  _sunTint.copy(c.sunColor ?? WHITE_C);
  const k = total > 0 ? sun / total : 0;
  const r = _sunTint.r * k + _skyTint.r * (1 - k), g = _sunTint.g * k + _skyTint.g * (1 - k), b = _sunTint.b * k + _skyTint.b * (1 - k);
  const l = Math.max(1e-4, 0.2126 * r + 0.7152 * g + 0.0722 * b);
  const t = state.scan.tint;
  t[0] = lerp(1, r / l, 0.5), t[1] = lerp(1, g / l, 0.5), t[2] = lerp(1, b / l, 0.5);
}
const WHITE_C = new THREE.Color(1, 1, 1);

function writeUniforms() {
  const s = state;
  // White balance keeps brightness: the gains are normalized by their luminance.
  const wl = 0.2126 * s.wb[0] + 0.7152 * s.wb[1] + 0.0722 * s.wb[2];
  glsl.wb.value.set(s.wb[0] / wl, s.wb[1] / wl, s.wb[2] / wl);
  glsl.sat.value = s.sat;
  glsl.contrast.value = s.contrast;
  glsl.shadows.value.fromArray(s.shadows);
  glsl.highlights.value.fromArray(s.highlights);
  glsl.vignette.value = s.vignette;
  glsl.wetness.value = s.wetness;
  glsl.puddles.value = s.puddles;
  if (!U) return;
  U.wb.value.copy(glsl.wb.value);
  U.sat.value = s.sat;
  U.contrast.value = s.contrast;
  U.shadows.value.copy(glsl.shadows.value);
  U.highlights.value.copy(glsl.highlights.value);
  U.vignette.value = s.vignette;
  U.haze.value = s.haze;
  U.fogDensity.value = s.fogDensity;
  U.fogHeight.value = s.fogHeight;
  U.hazeHeight.value = s.hazeHeight;
  U.fogColor.value.copy(s.fogColor);
  U.fogSky.value = s.fogSky;
  U.fogFloor.value.copy(s.fogFloor);
  U.wetness.value = s.wetness;
  U.puddles.value = s.puddles;
}

/**
 * Auto exposure input (post-gpu.js): the frame's average luminance before exposure (a geometric
 * mean, center weighted), or null when there is no measurement (low quality: fixed exposure).
 */
export function meter(luminance) {
  state.metered = luminance;
}

/**
 * The exp2 density the classic WebGL renderer's FogExp2 uses: the fog plus the haze, matched at
 * about 1.5 km (it has no height falloff or sky-colored haze).
 */
export function glFogDensity() {
  return Math.sqrt(state.fogDensity ** 2 + state.haze / 1500); // (matched further out: ranges kilometers away had vanished in it)
}

// ---- grade (WebGPU nodes) -------------------------------------------------------------------------

let lut = null; // { node(color), texture } while a LUT is loaded

/**
 * Linear grade before tone mapping: white balance, saturation, contrast (log space around mid
 * grey). node: vec4 linear color.
 */
export function gradeNode(node) {
  const { Fn, vec3, vec4, max, dot, mix, pow } = TSL;
  return Fn(() => {
    const c = max(node.rgb.mul(U.wb), vec3(0)).toVar();
    const l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c.assign(max(mix(vec3(l), c, U.sat), vec3(0)));
    c.assign(pow(c.div(0.18), vec3(U.contrast)).mul(0.18));
    return vec4(c, node.a);
  })();
}

/**
 * Display-space finish after tone mapping (sRGB-encoded values): split toning (shadows and
 * highlights tinted), the LUT if one is loaded, and the vignette. node: vec4.
 */
export function finishNode(node) {
  const { Fn, vec2, vec3, vec4, dot, mix, smoothstep, screenUV, length } = TSL;
  return Fn(() => {
    const c = node.rgb.toVar();
    const l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c.mulAssign(mix(U.shadows, U.highlights, smoothstep(0.08, 0.75, l)));
    if (lut) c.assign(mix(c, lut.node(vec4(c, 1)).rgb, U.lutMix));
    // Vignette: a soft falloff toward the corners.
    const d = length(screenUV.sub(0.5).mul(vec2(1.25, 1)));
    c.mulAssign(smoothstep(0.35, 0.95, d).mul(U.vignette).oneMinus());
    return vec4(c, node.a);
  })();
}

/**
 * Loads a .cube LUT (WebGPU) and blends it in by `amount` (0-1) after the grade; no url removes it.
 * Resolves true when it is in use. Rebuild the post-processing chain afterwards (post.rebuild()).
 */
export async function setLut(url, amount = 1) {
  if (!GPU.on) return false;
  if (!url) {
    lut = null;
    U.lutMix.value = 0;
    return false;
  }
  const [{ LUTCubeLoader }, { lut3D }] = await Promise.all([import('three/addons/loaders/LUTCubeLoader.js'), import('three/addons/tsl/display/Lut3DNode.js')]);
  const result = await new LUTCubeLoader().loadAsync(url);
  const tex = result.texture3D;
  lut = { texture: tex, node: (input) => lut3D(input, TSL.texture3D(tex), result.size, TSL.float(1)) };
  U.lutMix.value = Math.min(1, Math.max(0, amount));
  return true;
}

// ---- aerial perspective (WebGPU) ------------------------------------------------------------------

/**
 * The scene's fog node: haze and fog along the view ray, in the sky's color. envTexture: the sky's
 * light map (env.js), sampled just above the horizon in the view direction.
 */
export function fogNode(envTexture) {
  const { Fn, float, vec3, positionWorld, cameraPosition, pmremTexture, fog, exp, max, min, abs, select, mix, normalize, smoothstep } = TSL;
  const factor = Fn(() => {
    const V = positionWorld.sub(cameraPosition).toVar();
    const dist = V.length();
    // The density at the camera's height, times the mean over the ray of how it changes with height
    // ((1 - e^-k) / k for a ray rising k scale heights; looking down, the air gets denser).
    const along = (H) => {
      const k = max(V.y.div(H), -30).toVar();
      const mean = select(abs(k).greaterThan(1e-3), float(1).sub(exp(k.negate())).div(k), float(1).sub(k.mul(0.5)));
      return exp(max(cameraPosition.y, -50).div(H).negate()).mul(mean);
    };
    const haze = U.haze.mul(dist).mul(along(U.hazeHeight));
    const f = U.fogDensity.mul(dist).mul(along(U.fogHeight));
    return float(1).sub(exp(haze.add(f.mul(f)).negate())).clamp(0, 1);
  })();
  const color = Fn(() => {
    if (!envTexture) return U.fogColor;
    const V = positionWorld.sub(cameraPosition).toVar();
    const d = normalize(V);
    const dir = normalize(vec3(d.x, max(d.y, 0.06), d.z));
    // The sky toward the view (its glow around a low sun included) is what distant haze takes on;
    // near things take the light of the whole horizon instead (the haze between them and the camera
    // is lit from all around, and a wall the sun is behind had shown a sun-colored glow), and the
    // sun's glow never more than a few times the horizon's light (a broad yellow veil had covered
    // the ground below a low sun).
    const around = pmremTexture(envTexture, dir, float(1)).rgb.add(pmremTexture(envTexture, vec3(d.x.negate(), 0.15, d.z.negate()), float(1)).rgb).mul(0.5).toVar();
    const toward = min(pmremTexture(envTexture, dir, float(0.18)).rgb, around.mul(2.5).add(1e-3));
    const sky = mix(around, toward, smoothstep(150, 2500, V.length())).add(U.fogFloor);
    return mix(U.fogColor, min(sky, vec3(64)), U.fogSky);
  })();
  // (fogParts: the color and the amount on their own, for what works out its fog elsewhere than per
  // pixel: splat.js, once per splat.)
  return Object.assign(fog(color, factor), { fogParts: { color, factor } });
}

// ---- wet surfaces -----------------------------------------------------------------------------

let noiseTex = null;
/** A tiling 128x128 value-noise texture: r a broad fbm (puddles), g a finer one (their edges). */
function wetNoise() {
  if (noiseTex) return noiseTex;
  const N = 128;
  let seed = 1234567;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296;
  const layer = (cells) => {
    const g = Array.from({ length: cells * cells }, rnd);
    const at = (x, y) => g[(((y % cells) + cells) % cells) * cells + (((x % cells) + cells) % cells)];
    const out = new Float32Array(N * N);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const fx = (x / N) * cells, fy = (y / N) * cells;
        const ix = Math.floor(fx), iy = Math.floor(fy);
        let tx = fx - ix, ty = fy - iy;
        tx = tx * tx * (3 - 2 * tx);
        ty = ty * ty * (3 - 2 * ty);
        out[y * N + x] = lerp(lerp(at(ix, iy), at(ix + 1, iy), tx), lerp(at(ix, iy + 1), at(ix + 1, iy + 1), tx), ty);
      }
    }
    return out;
  };
  const fbm = (octaves) => {
    const ls = octaves.map(([c]) => layer(c));
    const v = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) v[i] = octaves.reduce((s, [, w], j) => s + ls[j][i] * w, 0);
    let lo = Infinity, hi = -Infinity;
    for (const x of v) (lo = Math.min(lo, x)), (hi = Math.max(hi, x));
    for (let i = 0; i < v.length; i++) v[i] = (v[i] - lo) / (hi - lo);
    return v;
  };
  const r = fbm([[4, 0.5], [8, 0.28], [16, 0.14], [32, 0.08]]);
  const g = fbm([[16, 0.6], [32, 0.4]]);
  const data = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    data[i * 4] = Math.round(r[i] * 255);
    data[i * 4 + 1] = Math.round(g[i] * 255);
    data[i * 4 + 3] = 255;
  }
  noiseTex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  noiseTex.wrapS = noiseTex.wrapT = THREE.RepeatWrapping;
  noiseTex.magFilter = THREE.LinearFilter;
  noiseTex.minFilter = THREE.LinearMipmapLinearFilter;
  noiseTex.generateMipmaps = true;
  noiseTex.needsUpdate = true;
  glsl.wetNoise.value = noiseTex;
  return noiseTex;
}

// Puddles: where the broad noise (one tile per PUDDLE_SCALE meters) is above a threshold that drops
// as puddles rise (coverage up to about half the ground), with ragged edges from the fine noise.
const PUDDLE_SCALE = 19;
const WET_GLSL = /* glsl */ `
uniform float wetAmount;
uniform float wetPuddles;
uniform sampler2D wetNoiseMap;
varying vec3 vWetPos;
varying float vWetUp;
float wetPuddle( vec3 p ) {
  float n = texture2D( wetNoiseMap, p.xz / ${PUDDLE_SCALE.toFixed(1)} ).r * 0.8 + texture2D( wetNoiseMap, p.xz / 4.3 + 0.37 ).g * 0.2;
  float t = 1.0 - 0.55 * sqrt( wetPuddles );
  return wetPuddles > 0.001 ? smoothstep( t, t + 0.035, n ) : 0.0;
}
`;

/**
 * Makes a material take part in wet weather (env.wetness / env.puddles). Its up-facing surfaces
 * darken (porous ones more), turn glossy and get puddles; vertical ones get damp (walls: how much,
 * 0-1). Options: { puddles: true, walls: 0.35, film: true }. film: false for vegetation (grass,
 * meadows, soil under it): it darkens when wet but gets no glossy film of water, which a lawn does
 * not hold (with it, wet meadows and park lawns shone like a lake). Returns the material to use: the
 * same one, except a classic material on WebGPU, which is replaced by a node material copy. Safe to
 * call twice.
 */
export function wet(material, { puddles = true, walls = 0.35, film = true } = {}) {
  if (!material || material.userData.wet) return material;
  if (GPU.on) {
    let m = material;
    if (!m.isNodeMaterial) {
      if (!(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) return material;
      m = new NODES.MeshStandardNodeMaterial();
      for (const k in material) if (k !== 'uuid' && k !== 'type' && k !== 'id' && k !== '_listeners' && k !== 'userData' && typeof material[k] !== 'function' && !k.startsWith('is')) m[k] = material[k];
      m.userData = { ...material.userData };
    } else if (!m.isMeshStandardNodeMaterial) return material;
    m.userData.wet = { puddles, walls, film };
    wetNodes(m, puddles, walls, film);
    m.needsUpdate = true;
    return m;
  }
  if (!material.isMeshStandardMaterial) return material;
  material.userData.wet = { puddles, walls, film };
  wetNoise();
  const prev = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey?.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    prev?.call(material, shader, renderer);
    shader.uniforms.wetAmount = glsl.wetness;
    shader.uniforms.wetPuddles = puddles ? glsl.puddles : { value: 0 };
    shader.uniforms.wetNoiseMap = glsl.wetNoise;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWetPos;\nvarying float vWetUp;')
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
  vec4 wetP = vec4( transformed, 1.0 );
  vec3 wetN = objectNormal;
  #ifdef USE_BATCHING
    wetP = batchingMatrix * wetP;
    wetN = mat3( batchingMatrix ) * wetN;
  #endif
  #ifdef USE_INSTANCING
    wetP = instanceMatrix * wetP;
    wetN = mat3( instanceMatrix ) * wetN;
  #endif
  vWetPos = ( modelMatrix * wetP ).xyz;
  vWetUp = normalize( mat3( modelMatrix ) * wetN ).y;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${WET_GLSL}`)
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
  float wetUpK = smoothstep( 0.5, 0.9, vWetUp );
  float wetPud = wetPuddle( vWetPos ) * wetUpK;
  float wetW = wetAmount * mix( ${walls.toFixed(3)}, 1.0, wetUpK );
  float wetPorous = smoothstep( 0.25, 0.75, roughnessFactor );
  diffuseColor.rgb *= mix( 1.0, 0.5, wetW * wetPorous ) * mix( 1.0, 0.6, wetPud );
  ${film ? 'roughnessFactor = mix( roughnessFactor, min( roughnessFactor, 0.12 + 0.2 * roughnessFactor ), wetW );' : ''}
  roughnessFactor = mix( roughnessFactor, 0.04, wetPud );`,
      )
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n  normal = normalize( mix( normal, nonPerturbedNormal, wetPuddle( vWetPos ) * smoothstep( 0.5, 0.9, vWetUp ) ) );');
  };
  material.customProgramCacheKey = () => `${prevKey ? prevKey() : ''}|wet${puddles ? 'p' : ''}${walls}${film ? '' : 'nf'}`;
  material.needsUpdate = true;
  return material;
}

/**
 * WebGPU: the wet layer on a standard node material, through its setup steps (they survive later
 * changes of colorNode / roughnessNode / normalNode, as surfaceMaterial makes when its maps load).
 */
function wetNodes(m, puddles, walls, film = true) {
  const { float, vec2, vec4, texture, positionWorld, normalWorldGeometry, normalViewGeometry, diffuseColor, roughness, materialRoughness, smoothstep, mix, min, sqrt, select } = TSL;
  const noise = wetNoise();
  const proto = Object.getPrototypeOf(m);
  const upK = () => smoothstep(0.5, 0.9, normalWorldGeometry.y);
  const amount = () => U.wetness.mul(mix(float(walls), float(1), upK()));
  const puddle = () => {
    if (!puddles) return float(0);
    const p = positionWorld.xz;
    const n = texture(noise, p.div(PUDDLE_SCALE)).r.mul(0.8).add(texture(noise, p.div(4.3).add(vec2(0.37))).g.mul(0.2));
    const t = float(1).sub(sqrt(U.puddles).mul(0.55));
    return select(U.puddles.greaterThan(0.001), smoothstep(t, t.add(0.035), n), float(0)).mul(upK());
  };
  m.setupDiffuseColor = function (builder) {
    proto.setupDiffuseColor.call(this, builder);
    // Porous (rough) surfaces darken when wet, glossy ones barely: judged by the dry roughness.
    const porous = smoothstep(0.25, 0.75, this.roughnessNode ? float(this.roughnessNode) : materialRoughness);
    // No puddle terms at all without puddles: mix(1.0, 0.6, 0.0) made of literals only is an abstract-typed
    // expression outside a constant, which Firefox's WGSL validator (naga) rejects, and with it the whole
    // shader (masonry walls then drew nothing there). Chromium accepts it.
    let c = diffuseColor.rgb.mul(mix(float(1), float(0.5), amount().mul(porous)));
    if (puddles) c = c.mul(mix(float(1), float(0.6), puddle()));
    diffuseColor.assign(vec4(c, diffuseColor.a));
  };
  // Wet: a film of water in the pores, glossy but not a mirror (worn asphalt 0.9 -> 0.3); puddles
  // are. Vegetation (film false) has neither: it only darkens (setupDiffuseColor).
  if (film || puddles) {
    m.setupVariants = function (builder) {
      proto.setupVariants.call(this, builder);
      const r = roughness.toVar();
      const wetR = film ? mix(r, min(r, r.mul(0.2).add(0.12)), amount()) : r;
      roughness.assign(puddles ? mix(wetR, float(0.045), puddle()) : wetR);
    };
  }
  m.setupNormal = function (builder) {
    const n = proto.setupNormal.call(this, builder);
    return puddles ? mix(n, normalViewGeometry, puddle()).normalize() : n;
  };
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => `${key()}|wet${puddles ? 'p' : ''}${walls}${film ? '' : 'nf'}`;
}

// ---- skin ---------------------------------------------------------------------------------------

const SKIN_WRAP = 0.35; // how far past the shadow line (in cosine) light still reaches
const SKIN_SCATTER = [1.0, 0.36, 0.22]; // its tint: red light travels farthest under the skin

let SkinModel = null;
function skinModel() {
  if (SkinModel) return SkinModel;
  const { normalView, diffuseContribution, BRDF_Lambert, vec3 } = TSL;
  SkinModel = class SkinLightingModel extends NODES.PhysicalLightingModel {
    direct(input, builder) {
      super.direct(input, builder);
      const { lightDirection, lightColor, reflectedLight } = input;
      const nl = normalView.dot(lightDirection);
      const extra = nl.add(SKIN_WRAP).div(1 + SKIN_WRAP).clamp().sub(nl.clamp()).max(0);
      reflectedLight.directDiffuse.addAssign(extra.mul(lightColor).mul(BRDF_Lambert({ diffuseColor: diffuseContribution })).mul(vec3(...SKIN_SCATTER)));
    }
  };
  return SkinModel;
}

/**
 * Skin shading for a character's skin material (character.js): wrapped, reddened diffuse light at
 * the shadow line, and a soft, non-metallic surface. Changes the material in place and returns it.
 */
export function skin(material) {
  if (!material || material.userData.skin) return material;
  material.userData.skin = true;
  if ('metalness' in material) material.metalness = 0;
  if ('roughness' in material) material.roughness = Math.max(material.roughness ?? 0.5, 0.55);
  if (GPU.on && material.isMeshStandardNodeMaterial) {
    const Model = skinModel();
    material.setupLightingModel = () => new Model();
    const key = material.customProgramCacheKey.bind(material);
    material.customProgramCacheKey = () => `${key()}|skin`;
    material.needsUpdate = true;
    return material;
  }
  if (!material.isMeshStandardMaterial) return material;
  const prev = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey?.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    prev?.call(material, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_physical_pars_fragment>',
      `#include <lights_physical_pars_fragment>
void RE_Direct_Skin( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  float nl = dot( geometryNormal, directLight.direction );
  float extra = max( 0.0, saturate( ( nl + ${SKIN_WRAP.toFixed(3)} ) / ${(1 + SKIN_WRAP).toFixed(3)} ) - saturate( nl ) );
  reflectedLight.directDiffuse += extra * directLight.color * BRDF_Lambert( material.diffuseColor ) * vec3( ${SKIN_SCATTER.map((v) => v.toFixed(3)).join(', ')} );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Skin`,
    );
  };
  material.customProgramCacheKey = () => `${prevKey ? prevKey() : ''}|skin`;
  material.needsUpdate = true;
  return material;
}

// ---- crisp textures and sharpening ----------------------------------------------------------------

/**
 * Anisotropic filtering for every color, normal and roughness texture (the renderers clamp it to
 * what the GPU offers; 16 on desktop GPUs). Facades and roads seen at a grazing angle down a street
 * stay sharp instead of melting into blurry, blocky mips. Set when a texture is made: changing it
 * later needs a re-upload.
 */
export const ANISOTROPY = 16;
const TEXTURE_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'bumpMap', 'specularMap', 'alphaMap', 'clearcoatNormalMap'];

/** Gives a texture (or every texture of a material) full anisotropic filtering. Returns its argument. */
export function crisp(x) {
  if (!x) return x;
  if (x.isTexture) x.anisotropy = Math.max(x.anisotropy ?? 1, ANISOTROPY);
  else for (const slot of TEXTURE_SLOTS) if (x[slot]?.isTexture) x[slot].anisotropy = Math.max(x[slot].anisotropy ?? 1, ANISOTROPY);
  return x;
}

/**
 * Physically plausible library materials (assets.js, at load). Measured over the test worlds' models,
 * almost all are sane (metal and roughness from their maps); the one recurring mistake is see-through
 * glass marked fully metallic without a metal map, which renders as a tinted chrome mirror. Glass is
 * a dielectric: it gets metalness 0 (about 4% reflection head-on, more at grazing angles).
 */
export function plausible(m) {
  if (!m || !('metalness' in m)) return m;
  if ((m.transparent || m.transmission > 0 || /glass|window|windshield/i.test(m.name ?? '')) && m.opacity < 0.99 && m.metalness > 0.5 && !m.metalnessMap) m.metalness = 0;
  return m;
}

/**
 * Contrast-adaptive sharpening (after AMD's CAS) of a texture node, for the end of the high and ultra
 * chains (post-gpu.js): temporal anti-aliasing and a lowered render scale soften the picture, and
 * window grids on distant facades went mushy. Each pixel is sharpened by how much contrast its
 * neighborhood has room for, so edges do not ring and noise is not amplified. Works on the HDR
 * colors through a perceptual mapping (x / (1 + x)). amount: a uniform, 0 (off) to 1 (strong).
 */
export function sharpenNode(tex, amount, depthTex = null) {
  const { Fn, If, vec2, vec3, vec4, uv, textureSize, min, max, clamp, sqrt, mix, dot, log2, exp2, float, abs, smoothstep } = TSL;
  return Fn(() => {
    const p = uv();
    const c = tex.sample(p).toVar();
    // Local contrast ("clarity", high and ultra: post-gpu.js CLARITY): the picture's brightness
    // against the average of the same surface around it (eight reads on a ring about a hundredth of
    // the screen out) is pushed apart a little, in stops: a facade's relief and its window reveals
    // read crisper. Only neighbors at about the same distance (depthTex: the scene's depth) and
    // within about two stops count: across a silhouette (a tower or a ridge against the sky) or a hard
    // light edge (sun and shade, a lamp) nothing is pushed, so no bright rim or dark fringe grows
    // there. Without that it had drawn halos around every skyline and a crunchy, over-processed look.
    If(U.clarity.greaterThan(0.001), () => {
      const r = vec2(0.0085, 0.015).mul(U.clarityRadius);
      const LUMW = vec3(0.2126, 0.7152, 0.0722);
      const l = log2(max(dot(c.rgb, LUMW), 1e-4)).toVar();
      // log2 of the distance, up to a constant: 1 - depth is about near / distance (standard depth).
      const zOf = (q) => log2(max(float(1).sub(depthTex.sample(q).r), 1e-7));
      const z0 = depthTex ? zOf(p).toVar() : null;
      const sum = float(0).toVar(), wsum = float(0).toVar();
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const q = p.add(r.mul(vec2(Math.cos(a), Math.sin(a))));
        const lk = log2(max(dot(tex.sample(q).rgb, LUMW), 1e-4));
        let w = smoothstep(2.5, 1, abs(lk.sub(l)));
        if (depthTex) w = w.mul(smoothstep(0.5, 0.15, abs(zOf(q).sub(z0))));
        sum.addAssign(lk.mul(w));
        wsum.addAssign(w);
      }
      // Fewer than about three neighbors on the same surface: less of it (thin things, edges).
      const sure = smoothstep(1, 3, wsum);
      const boost = clamp(l.sub(sum.div(wsum.max(1e-3))).mul(U.clarity), -0.3, 0.3).mul(sure);
      c.assign(vec4(c.rgb.mul(exp2(boost)), c.a));
    });
    // Off (amount 0: low and medium at full scale): the one read, no neighbors.
    If(amount.greaterThan(0.001), () => {
      const px = vec2(1).div(vec2(textureSize(tex, 0)));
      const T = (x) => x.div(x.add(1));
      const tc = T(max(c.rgb, vec3(0)));
      const tn = T(max(tex.sample(p.add(vec2(0, px.y))).rgb, vec3(0)));
      const ts = T(max(tex.sample(p.sub(vec2(0, px.y))).rgb, vec3(0)));
      const te = T(max(tex.sample(p.add(vec2(px.x, 0))).rgb, vec3(0)));
      const tw = T(max(tex.sample(p.sub(vec2(px.x, 0))).rgb, vec3(0)));
      const mn = min(tc, min(min(tn, ts), min(te, tw)));
      const mx = max(tc, max(max(tn, ts), max(te, tw)));
      const amp = sqrt(clamp(min(mn, vec3(1).sub(mx)).div(max(mx, vec3(1e-4))), 0, 1));
      const w = amp.mul(mix(-0.125, -0.2, amount));
      const t = clamp(tc.add(tn.add(ts).add(te).add(tw).mul(w)).div(w.mul(4).add(1)), 0, 0.9995);
      c.assign(vec4(t.div(t.oneMinus()), c.a));
    });
    return c;
  })();
}

// ---- GLSL grade (post.js) --------------------------------------------------------------------------

/** The grade's uniforms and function for the classic renderer's grade pass (linear, before tone mapping). */
export const GRADE_GLSL = /* glsl */ `
uniform vec3 lookWb;
uniform float lookSat;
uniform float lookContrast;
vec3 lookGrade( vec3 c ) {
  c = max( c * lookWb, 0.0 );
  float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c = max( mix( vec3( l ), c, lookSat ), 0.0 );
  return 0.18 * pow( c / 0.18, vec3( lookContrast ) );
}`;
/** The finish for the classic renderer's output pass (after tone mapping and sRGB encoding). */
export const FINISH_GLSL = /* glsl */ `
uniform vec3 lookShadows;
uniform vec3 lookHighlights;
uniform float lookVignette;
vec3 lookFinish( vec3 c, vec2 uv ) {
  float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c *= mix( lookShadows, lookHighlights, smoothstep( 0.08, 0.75, l ) );
  float d = length( ( uv - 0.5 ) * vec2( 1.25, 1.0 ) );
  return c * ( 1.0 - lookVignette * smoothstep( 0.35, 0.95, d ) );
}`;
