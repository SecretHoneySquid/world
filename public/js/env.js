// Sky, sun, ambient light, fog, stars and the void grid.
// Every environment change is tweened, so sunsets roll in instead of popping.

import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { tween, ease } from './fx.js';
import { GPU } from './gpu.js';
import { setSun } from './instcull.js';
import * as realism from './realism.js';
import { ReflectionProbe } from './reflect-probe.js';

// Under WebGPU the GLSL sky and gradient shaders are replaced by TSL equivalents (SkyMesh, a node
// material), and the image-based lighting uses the node PMREMGenerator; the sun's shadow gets near
// cascades (sun-shadow.js). Loaded only on that path.
const G = GPU.on
  ? await Promise.all([import('three/webgpu'), import('three/tsl'), import('three/addons/objects/SkyMesh.js'), import('./sun-shadow.js')]).then(([webgpu, tsl, sky, sun]) => ({ ...webgpu, ...tsl, ...sky, ...sun }))
  : null;

const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const col = (hex) => new THREE.Color(hex);
const WHITE = new THREE.Color(1, 1, 1);
const D2R = Math.PI / 180;

// ---- sun shadows ------------------------------------------------------------
//
// The sun's shadow map covers a box SUN_BOX m to each side of the camera. Biases are in texels of
// the map they belong to (meters = texels x texel size), so a finer map gets a finer bias. They had
// been 0.6 m each way (a depth bias of -0.0004 over the box's 1500 m depth): light reached 0.6 m
// under every roof and ceiling, so inside rooms the top of each wall the sun faces caught it in
// rows of saw-tooth steps (the ceiling's depth, one value per 18 cm texel), and shadows stood off
// from what cast them. Surfaces facing the sun are not in the map (the shadow pass draws back
// faces), so small biases are enough; they only keep two-sided leaves and cloth from shadowing
// themselves.
const SUN_BOX = 180;
const SHADOW_NORMAL_BIAS = 1.5; // texels: the lookup moves this far out of the surface
const SHADOW_DEPTH_BIAS = 0.6; // texels (as meters toward the sun)
const SHADOW_SOFT = 0.05; // meters: filter radius where texels are finer than this (1 texel at least)
/** Shadow bias and filter radius for a map whose texels are `texel` meters wide. */
function tuneShadow(shadow, texel) {
  const cam = shadow.camera;
  shadow.normalBias = SHADOW_NORMAL_BIAS * texel;
  shadow.bias = -(SHADOW_DEPTH_BIAS * texel) / (cam.far - cam.near);
  shadow.radius = Math.min(3, Math.max(1, SHADOW_SOFT / texel));
}
// By graphics quality: the size of the sun's own map (the far one), and the near cascades on
// WebGPU (to: meters from the camera; size: texels a side). Each cascade is one more pass over the
// shadow casters in its box (in a city street about 30 draws and 0.5 ms of CPU time; indoors next to
// nothing, as the maps behind a cascade leave out what it holds: sun-shadow.js), so medium and high
// get one to 20 m (texels of about 3 cm; 18 cm in the far map: people and window light had blobby,
// shapeless shadows), and ultra two, to 14 and 50 m (2 and 7 cm). Low keeps the one map. A cascade
// keeps its map size at every level: a map resized on a level switch was freed while the frame still
// used it ("Destroyed texture ShadowDepthTexture used in a submit"). From medium up the distant map
// (DISTANT) carries the buildings' shadows past the sun's map, to 1.2 km each way (sun-shadow.js:
// drawn now and then, from the far boxes only). The classic WebGL renderer has no cascades: its high
// level gets a finer far map instead.
const DISTANT = { range: 1200, size: 2048 };
const SHADOW_GPU = {
  low: { size: 2048, near: [] },
  medium: { size: 2048, near: [{ to: 20, size: 2048 }], distant: DISTANT },
  high: { size: 2048, near: [{ to: 20, size: 2048 }], distant: DISTANT },
  ultra: { size: 2048, near: [{ to: 14, size: 2048 }, { to: 50, size: 2048 }], distant: DISTANT },
};
const SHADOW_GL = { low: { size: 2048 }, medium: { size: 2048 }, high: { size: 4096 } };
const UP = new THREE.Vector3(0, 1, 0), ORIGIN = new THREE.Vector3();
const _ground = new THREE.Color();
const _basis = new THREE.Matrix4(), _ax = new THREE.Vector3(), _ay = new THREE.Vector3(), _center = new THREE.Vector3();

/** Direction toward the sun: azimuth 0 = north (-Z), 90 = east (+X). */
function sunDir(elevation, azimuth, out = new THREE.Vector3()) {
  const el = elevation * D2R, az = azimuth * D2R;
  return out.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
}

// Cloud features: see makeSky().
const CLOUD_SCALE = 0.0006;
// The physical sky is far brighter than lit surfaces. Dimming its output lets the global
// exposure go up, so sunlit walls read bright and colorful instead of grey.
const SKY_SCALE = 0.42;
// At night the physical sky goes black; a city or the moon still lights the haze a little, brightest
// low over the horizon (skyGlow, set in update()). Without it the sky was a flat black hole.
const NIGHT_GLOW = new THREE.Color(0.0035, 0.0045, 0.008);
// Twilight. The physical sky model goes black a degree or two after sunset, and the sky had turned
// to night with stars by -3 degrees. A real sky keeps its colors through civil twilight (to -6: a
// warm band low where the sun went down, pink and violet above the rest of the horizon, the zenith
// deepening) and stays blue through nautical twilight (to -12, the blue hour). twilightColors()
// gives these by sun elevation; the sky adds them (twilight()) to what the model draws.
const TW_SUNWARD = new THREE.Color(1.0, 0.36, 0.1), TW_HORIZON = new THREE.Color(0.55, 0.32, 0.36), TW_ZENITH = new THREE.Color(0.1, 0.2, 0.55), TW_BLUE = new THREE.Color(0.07, 0.11, 0.3);
/** Twilight colors (linear, in the dimmed sky's units) for a sun elevation: { sunward, horizon, zenith }. */
function twilightColors(el, out) {
  const civil = smooth(-7, -1, el) * (1 - smooth(-1, 4, el)); // strongest just after sunset
  const blue = smooth(-13, -4, el) * (1 - smooth(-3, 2, el)); // the blue hour, into nautical twilight
  const golden = smooth(-1, 2, el) * (1 - smooth(6, 14, el)); // the low sun's gold, before it sets
  out.sunward.copy(TW_SUNWARD).multiplyScalar(0.22 * civil + 0.12 * golden);
  out.horizon.copy(TW_HORIZON).multiplyScalar(0.07 * civil + 0.05 * golden).add(_twc.copy(TW_BLUE).multiplyScalar(0.05 * blue));
  out.zenith.copy(TW_ZENITH).multiplyScalar(0.05 * civil).add(_twc.copy(TW_BLUE).multiplyScalar(0.035 * blue));
  return out;
}
const _twc = new THREE.Color();
const TW_GLSL = `
uniform vec3 twSunward; uniform vec3 twHorizon; uniform vec3 twZenith; uniform vec3 twSunDir;
vec3 twilight( vec3 d ) {
  float band = 1.0 - smoothstep( -0.05, 0.42, d.y );
  float toward = pow( max( dot( normalize( d.xz + vec2( 1e-5 ) ), normalize( twSunDir.xz + vec2( 1e-5 ) ) ), 0.0 ), 3.0 );
  return ( twHorizon + twSunward * toward * ( 1.0 - smoothstep( -0.02, 0.25, d.y ) ) ) * band + twZenith * smoothstep( -0.05, 0.9, d.y );
}
`;
function dimSky(sky) {
  sky.material.uniforms.skyScale = { value: SKY_SCALE };
  sky.material.uniforms.skyGlow = { value: new THREE.Color(0, 0, 0) };
  for (const k of ['twSunward', 'twHorizon', 'twZenith']) sky.material.uniforms[k] = { value: new THREE.Color(0, 0, 0) };
  sky.material.uniforms.twSunDir = { value: new THREE.Vector3(0, 0, -1) };
  sky.material.fragmentShader = sky.material.fragmentShader
    .replace('void main() {', `uniform float skyScale;\nuniform vec3 skyGlow;\n${TW_GLSL}\nvoid main() {`)
    .replace('gl_FragColor = vec4( texColor, 1.0 );', 'gl_FragColor = vec4( texColor * skyScale + skyGlow * smoothstep( 0.5, -0.05, direction.y ) + twilight( direction ), 1.0 );');
  return sky;
}

/** A dimmed physical sky. sky.u holds its uniforms by the GLSL Sky's names on both renderers. */
function makeSky() {
  if (!G) {
    const sky = dimSky(new Sky());
    sky.u = sky.material.uniforms;
    return sky;
  }
  const sky = new G.SkyMesh();
  const glow = G.uniform(new THREE.Color(0, 0, 0));
  const tw = { twSunward: G.uniform(new THREE.Color(0, 0, 0)), twHorizon: G.uniform(new THREE.Color(0, 0, 0)), twZenith: G.uniform(new THREE.Color(0, 0, 0)), twSunDir: G.uniform(new THREE.Vector3(0, 0, -1)) };
  const d = G.normalize(G.positionWorld.sub(G.cameraPosition));
  const up = d.y;
  // twilight(): as TW_GLSL.
  const band = G.smoothstep(-0.05, 0.42, up).oneMinus();
  const toward = G.pow(G.max(G.dot(G.normalize(d.xz.add(1e-5)), G.normalize(tw.twSunDir.xz.add(1e-5))), 0), 3);
  const twilight = tw.twHorizon.add(tw.twSunward.mul(toward).mul(G.smoothstep(-0.02, 0.25, up).oneMinus())).mul(band).add(tw.twZenith.mul(G.smoothstep(-0.05, 0.9, up)));
  sky.material.colorNode = G.vec4(sky.material.colorNode.rgb.mul(SKY_SCALE).add(glow.mul(G.smoothstep(0.5, -0.05, up))).add(twilight), 1);
  // The cloud layer is a plane whose features (at SkyMesh's own scale, 0.0002) are about nine times
  // its height across: straight up a street canyon the clouds were one flat grey-white smear. At
  // CLOUD_SCALE a cumulus overhead has its shape and the clouds near the horizon are small and many.
  sky.cloudScale.value = CLOUD_SCALE;
  sky.u = {
    ...tw,
    skyGlow: glow,
    sunPosition: sky.sunPosition,
    turbidity: sky.turbidity,
    rayleigh: sky.rayleigh,
    mieCoefficient: sky.mieCoefficient,
    mieDirectionalG: sky.mieDirectionalG,
    cloudScale: sky.cloudScale,
    cloudSpeed: sky.cloudSpeed,
    cloudCoverage: sky.cloudCoverage,
    cloudDensity: sky.cloudDensity,
    cloudElevation: sky.cloudElevation,
    showSunDisc: sky.showSunDisc,
    time: { value: 0 }, // SkyMesh animates its clouds with the renderer's own clock
  };
  return sky;
}

/** Two-color sky dome material; .u.top / .u.bottom are its colors (linear). */
function makeGradientMaterial() {
  if (!G) {
    const m = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: { top: { value: new THREE.Color() }, bottom: { value: new THREE.Color() } },
      vertexShader: 'varying vec3 vPos; void main(){ vPos = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'uniform vec3 top; uniform vec3 bottom; varying vec3 vPos; void main(){ float h = smoothstep(-0.15, 0.6, vPos.y); gl_FragColor = vec4(mix(bottom, top, h), 1.0); }',
    });
    m.u = m.uniforms;
    return m;
  }
  const top = G.uniform(new THREE.Color()), bottom = G.uniform(new THREE.Color());
  const m = new G.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  m.colorNode = G.mix(bottom, top, G.smoothstep(-0.15, 0.6, G.positionLocal.normalize().y));
  m.u = { top, bottom };
  return m;
}

/** Stars: 1.6 px dots. WebGPU draws plain Points 1 px wide, so there they are instanced sprites. */
function makeStars(pts) {
  const opts = { color: '#ffffff', size: 1.6, sizeAttenuation: false, transparent: true, fog: false, depthWrite: false };
  if (!G) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.Points(geo, new THREE.PointsMaterial(opts));
  }
  const m = new G.PointsNodeMaterial(opts);
  m.positionNode = G.instancedBufferAttribute(new THREE.InstancedBufferAttribute(new Float32Array(pts), 3));
  const stars = new THREE.Sprite(m);
  stars.count = pts.length / 3;
  stars.frustumCulled = false;
  return stars;
}

// ---- photographed skies (sky "hdri") ----------------------------------------------------------
//
// Poly Haven HDRIs (CC0, "pure sky" versions: no ground objects), fetched through the server's asset
// cache (/assets/ph/hdri/<id>/2k.hdr). The photo is the background and, captured like the physical
// sky, the light map (fill light, reflections, the probes' sky, the haze's color). Its sun is found
// in the photo (the brightest spot): the sun light takes its height and color, and the photo is
// turned so that its sun stands at env.sun_azimuth. Its brightness is scaled to what the physical
// sky gives at that sun height (the exposure and the grade stay as tuned), and the sun disc is
// clamped (the sun light draws the sunlight; a sun in the light map would light everything twice).
// kind: sun (its height from the photo), dusk / night (the sun below the horizon: a fixed height for
// the lights and the grade), overcast (the sun dimmed, soft shadows).
export const HDRI_SKIES = {
  golden_hour: { id: 'qwantani_sunset_puresky', kind: 'sun' },
  clear_sunset: { id: 'syferfontein_6d_clear_puresky', kind: 'sun' },
  dusk: { id: 'qwantani_dusk_2_puresky', kind: 'dusk', el: -3 },
  night: { id: 'qwantani_night_puresky', kind: 'night', el: -16 },
  moonrise: { id: 'qwantani_moonrise_puresky', kind: 'night', el: -14 },
  overcast: { id: 'kloofendal_overcast_puresky', kind: 'overcast' },
  partly_cloudy: { id: 'kloofendal_48d_partly_cloudy_puresky', kind: 'sun' },
  misty_morning: { id: 'kloofendal_misty_morning_puresky', kind: 'overcast' },
};
const hdriInfo = new Map(); // preset name -> { el, az, color, scale } once its photo is in
// The physical sky's average brightness by sun elevation (what a photo is scaled to).
const SKY_LEVEL = [[-16, 0.004], [-8, 0.01], [-3, 0.03], [1, 0.1], [6, 0.2], [15, 0.32], [35, 0.42], [90, 0.45]];
const skyLevel = (el) => {
  if (el <= SKY_LEVEL[0][0]) return SKY_LEVEL[0][1];
  for (let i = 1; i < SKY_LEVEL.length; i++) if (el <= SKY_LEVEL[i][0]) return SKY_LEVEL[i - 1][1] + (SKY_LEVEL[i][1] - SKY_LEVEL[i - 1][1]) * smooth(SKY_LEVEL[i - 1][0], SKY_LEVEL[i][0], el);
  return SKY_LEVEL[SKY_LEVEL.length - 1][1];
};

/**
 * Reads a photo's sun and brightness (RGBA half floats, equirectangular, top row first) and clamps
 * its sun disc in place. Returns { el, az, color, scale } for a preset.
 */
function analyzeHdri(tex, preset) {
  const { width: W, height: H, data } = tex.image;
  const half = data instanceof Uint16Array;
  const f = half ? (i) => THREE.DataUtils.fromHalfFloat(data[i]) : (i) => data[i];
  const lum = (i) => 0.2126 * f(i) + 0.7152 * f(i + 1) + 0.0722 * f(i + 2);
  let best = -1, bi = 0, sum = 0, n = 0;
  for (let y = 0; y < H / 2; y += 4) {
    for (let x = 0; x < W; x += 4) {
      const i = (y * W + x) * 4, l = lum(i);
      sum += l;
      n++;
      if (l > best) (best = l), (bi = i);
    }
  }
  const avg = sum / Math.max(1, n);
  // The peak, refined pixel by pixel around the coarse one.
  let px = (bi / 4) % W, py = Math.floor(bi / 4 / W);
  for (let y = Math.max(0, py - 6); y < Math.min(H, py + 7); y++) for (let x = px - 6; x <= px + 6; x++) {
    const xx = ((x % W) + W) % W, i = (y * W + xx) * 4, l = lum(i);
    if (l > best) (best = l), (bi = i);
  }
  px = (bi / 4) % W;
  py = Math.floor(bi / 4 / W);
  // Direction (three's equirectangular layout: u = atan2(z, x) / 2pi + 0.5, v up), as sunDir().
  const u = (px + 0.5) / W, v = 1 - (py + 0.5) / H;
  const lon = (u - 0.5) * Math.PI * 2, lat = (v - 0.5) * Math.PI;
  const dx = Math.cos(lat) * Math.cos(lon), dz = Math.cos(lat) * Math.sin(lon);
  const photoEl = (lat * 180) / Math.PI;
  const az = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const color = new THREE.Color(f(bi), f(bi + 1), f(bi + 2));
  const m = Math.max(color.r, color.g, color.b, 1e-6);
  color.multiplyScalar(1 / m);
  const el = preset.el ?? Math.max(0.5, photoEl);
  // Clamp the sun disc (a window around it) to a few times the sky's own brightness.
  const cap = avg * 24;
  if (half && best > cap) {
    for (let y = Math.max(0, py - 40); y < Math.min(H, py + 41); y++) for (let x = px - 40; x <= px + 40; x++) {
      const xx = ((x % W) + W) % W, i = (y * W + xx) * 4, l = lum(i);
      if (l <= cap) continue;
      const k = cap / l;
      for (let c = 0; c < 3; c++) data[i + c] = THREE.DataUtils.toHalfFloat(f(i + c) * k);
    }
  }
  return { el, az, color, scale: skyLevel(el) / Math.max(avg, 1e-6) };
}

/** Turns an env (with nulls meaning "automatic") into concrete render values. */
function resolve(env) {
  const photo = env.sky === 'hdri' ? hdriInfo.get(env.hdri ?? 'golden_hour') : null;
  const preset = env.sky === 'hdri' ? HDRI_SKIES[env.hdri] ?? HDRI_SKIES.golden_hour : null;
  const el = photo ? photo.el : preset?.el ?? env.sun_elevation;
  const day = smooth(-4, 14, el);
  const warm = 1 - smooth(1, 22, el);
  const night = 1 - smooth(-8, -1, el);
  const atmosphere = env.sky === 'atmosphere' || env.sky === 'hdri'; // (a photographed sky lights the world as the physical one does)
  // Overcast (mood "overcast", or heavy clouds): the clouds take most of the sun's direct light and
  // spread it over the sky, so shadows go soft and faint.
  const overcast = !atmosphere ? 0 : env.mood === 'overcast' || preset?.kind === 'overcast' ? 1 : preset ? 0 : smooth(0.55, 0.95, env.clouds ?? 0);

  // A photographed sky's sun: as warm as the physical one at that height, tinted by the photo. (Its
  // brightest pixel, the sun's core, is near white even at sunset: taken as the color, a golden-hour
  // photo had lit the city pale yellow, flatter than the built-in sky.)
  const sunColor = env.sun_color ? col(env.sun_color) : el > -1 ? col('#fff3e2').lerp(col('#ff8a3d'), warm).lerp(photo?.color ?? WHITE, photo ? 0.3 : 0) : col('#9fb4ff');
  // Clear-day balance: a strong sun and a weaker sky fill (environmentIntensity in update()), so
  // sunlit ground reads warm and colorful and the shade cool, instead of everything one flat haze.
  const sunIntensity = env.sun_intensity ?? (el > -1 ? 3.6 * smooth(-1, 8, el) : 0.7 * smooth(-3, -10, el)) * (1 - 0.7 * overcast);
  const ambientColor = env.ambient_color ? col(env.ambient_color) : col('#25305a').lerp(col('#bcd4ff'), day).lerp(col('#ffb98a'), warm * day * 0.5);
  const ambientIntensity = env.ambient_intensity ?? (atmosphere ? 0.4 + 0.8 * day + 0.35 * warm * day : env.sky === 'space' ? 0.35 : 0.7);

  let fog;
  if (env.fog_color) fog = col(env.fog_color);
  else if (env.sky === 'gradient') fog = col(env.gradient_bottom);
  else if (env.sky === 'space') fog = col('#000000');
  // (Used where the sky is not sampled: the classic WebGL renderer, a set fog color's absence on
  // the other skies. A low sun's haze is a muted warm grey, not salmon.)
  else fog = col('#070b18').lerp(col('#b9a598'), day * warm).lerp(col('#b8cde3'), day * (1 - warm));

  // Stars come out in the blue hour, all of them by the end of nautical twilight.
  const stars = env.stars ?? (env.sky === 'space' ? 1 : atmosphere ? 0.95 * (1 - smooth(-12, -4.5, el)) : 0.6);
  return {
    sky: env.sky,
    hdri: preset ? env.hdri ?? 'golden_hour' : null,
    elevation: el,
    azimuth: env.sun_azimuth,
    // Aerosol haze: modest for a given setting, so a clear day gets a deep blue sky, not a milky one.
    // Toward sunset a little more of it and stronger scattering: the low sky goes gold and rose
    // (it had stayed a cold, deep blue down to the horizon at a 6 degree sun).
    turbidity: 1.8 + env.haze * 8 + 2.2 * warm * day,
    mie: (0.0025 + env.haze * 0.012) * (1 + 0.8 * warm * day),
    rayleigh: env.sunset_vividness * (1 + 0.45 * warm * day),
    clouds: env.sky === 'atmosphere' ? Math.max(env.clouds ?? 0, env.mood === 'overcast' ? 0.85 : 0) : 0,
    overcast,
    gradTop: col(env.gradient_top),
    gradBottom: col(env.gradient_bottom),
    stars,
    fog,
    fogDensity: env.fog_density,
    fogAuto: !env.fog_color && atmosphere,
    fogHeight: env.fog_height ?? 400,
    wetness: env.wetness ?? 0,
    puddles: env.puddles ?? 0.5,
    sunColor,
    sunIntensity,
    ambientColor,
    ambientIntensity,
    grid: env.grid,
  };
}

function lerpResolved(a, b, k) {
  const out = { ...b };
  for (const key of Object.keys(b)) {
    const va = a[key], vb = b[key];
    if (vb instanceof THREE.Color) out[key] = va.clone().lerp(vb, k);
    else if (typeof vb === 'number' && typeof va === 'number') {
      if (key === 'azimuth') {
        const d = ((vb - va + 540) % 360) - 180;
        out[key] = va + d * k;
      } else out[key] = va + (vb - va) * k;
    }
  }
  return out;
}

export class Environment {
  /** camera: the view the sun's near shadow cascades are fitted to (WebGPU). */
  constructor(scene, renderer, camera = null) {
    this.scene = scene;
    this.renderer = renderer;

    this.sky = makeSky();
    this.sky.scale.setScalar(45000);
    scene.add(this.sky);

    this.gradient = new THREE.Mesh(new THREE.SphereGeometry(40000, 32, 16), makeGradientMaterial());
    scene.add(this.gradient);

    const pts = [];
    for (let i = 0; i < 4000; i++) {
      const v = new THREE.Vector3().randomDirection();
      if (v.y < -0.1) v.y = -v.y;
      pts.push(v.x * 30000, v.y * 30000, v.z * 30000);
    }
    this.stars = makeStars(pts);
    scene.add(this.stars);

    this.sun = new THREE.DirectionalLight('#ffffff', 3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -SUN_BOX;
    sc.right = sc.top = SUN_BOX;
    sc.near = 1;
    sc.far = 1500;
    scene.add(this.sun, this.sun.target);
    setSun(this.sun); // instanced sets cast shadows inside its shadow box (instcull.js; its camera also sees layer 1)
    // WebGPU: near cascades in front of the sun's own map (sun-shadow.js); setShadowQuality() turns them on.
    this.sunShadow = G && camera ? new G.SunShadowNode(this.sun, camera) : null;
    if (this.sunShadow) this.sun.shadow.shadowNode = this.sunShadow;
    this.setShadowQuality('high');

    this.hemi = new THREE.HemisphereLight('#bcd4ff', '#4a3f35', 1);
    scene.add(this.hemi);

    scene.fog = new THREE.FogExp2('#000000', 0.001);
    // WebGPU: aerial perspective (realism.js), in the sky's color once the sky map exists (#captureSky).
    if (G) scene.fogNode = realism.fogNode(null);

    this.grid = new THREE.GridHelper(4000, 200, '#3b5bdb', '#22305e');
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.35;
    this.grid.material.depthWrite = false;
    scene.add(this.grid);

    // Image-based lighting: the sky itself lights the world, giving soft
    // sky-colored fill in the shade and reflections on water.
    this.pmrem = G ? new G.PMREMGenerator(renderer) : new THREE.PMREMGenerator(renderer);
    this.envScene = new THREE.Scene();
    this.envSky = makeSky();
    this.envSky.scale.setScalar(50);
    this.envGradient = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), this.gradient.material);
    // Below the horizon the light map holds the ground (lit by the sun and the sky), not the sky's
    // horizon color carried down: things are lit darker and warmer from below than from above, and
    // glossy floors and car bodies mirror ground there, not sky.
    this.envGround = new THREE.Mesh(new THREE.SphereGeometry(20, 32, 8, 0, Math.PI * 2, Math.PI / 2 + 0.004, Math.PI / 2 - 0.004), new THREE.MeshBasicMaterial({ side: THREE.BackSide, fog: false }));
    this.envScene.add(this.envSky, this.envGradient, this.envGround);
    this.envTarget = null;
    this.envVersion = 0; // counts sky captures (WebGPU re-renders into the same target, so its texture stays the same object)
    this.envRefreshUntil = 0;
    this.envNextRefresh = 0;
    this.envFinalPending = true;
    // Glossy surfaces reflect the place around the camera, not only the sky (reflect-probe.js). On
    // WebGPU it is the scene's environment node (reflections from the probe, diffuse fill from the
    // sky's map); on the classic renderer it sets scene.environment (setSky()).
    this.reflections = new ReflectionProbe(scene, renderer, this.sky);
    if (G) scene.environmentNode = this.reflections.node;

    this.hdri = { name: null, tex: null, loading: null }; // the photographed sky in use (sky "hdri")
    this.env = null;
    this.current = null;
    this.hasTerrain = false;
    this.cancel = null;
    this.time = 0;
    this._dir = new THREE.Vector3();
  }

  /** Sun shadow detail for a graphics quality (main.js sets it with the quality). */
  setShadowQuality(quality) {
    const cfg = (this.sunShadow ? SHADOW_GPU : SHADOW_GL)[quality] ?? SHADOW_GL.high;
    const s = this.sun.shadow;
    if (s.mapSize.x !== cfg.size) {
      s.mapSize.set(cfg.size, cfg.size);
      // The classic renderer makes its map once: drop it to get one of the new size (WebGPU resizes it).
      if (!G && s.map) {
        s.map.dispose();
        s.map = null;
      }
    }
    tuneShadow(s, (s.camera.right - s.camera.left) / cfg.size);
    this.sunShadow?.configure(cfg.near ?? [], tuneShadow, cfg.distant ?? null);
  }

  /** The world changed (built, edited, destroyed): the reflection probe and the distant shadows follow. */
  dirty() {
    this.reflections.dirty();
    this.sunShadow?.dirty();
  }

  /** Local reflections for a graphics quality (main.js sets it with the quality; reflect-probe.js). */
  setReflectionQuality(quality) {
    this.reflections.setQuality(quality);
  }

  /**
   * After the frame is drawn (main.js): a step of the reflection probe's capture, if one is due.
   * load: how far dynamic resolution has lowered the render scale (captures are spaced out then).
   */
  afterRender(dt, camera, load = 0) {
    this.reflections.frame(dt, camera, this.envVersion, load);
  }

  /** Full env object (from the welcome snapshot). */
  setAll(env) {
    this.env = { ...env };
    this.current = resolve(this.env);
    this.envFinalPending = true;
  }

  /** Partial change with a transition. */
  change(partial, seconds = 3) {
    const from = this.current;
    this.env = { ...this.env, ...partial };
    const to = resolve(this.env);
    this.cancel?.();
    this.envRefreshUntil = this.time + seconds;
    this.envFinalPending = true;
    if (!from || seconds <= 0) {
      this.current = to;
      return;
    }
    this.current = { ...from, sky: to.sky, grid: to.grid };
    this.cancel = tween(seconds, (k) => (this.current = lerpResolved(from, to, k)), { easing: ease.inOutCubic });
  }

  update(dt, focus) {
    const c = this.current;
    if (!c) return;
    this.time += dt;
    const dir = sunDir(c.elevation, c.azimuth, this._dir);

    const atmosphere = c.sky === 'atmosphere' || c.sky === 'hdri';
    // 0 = full daylight, 1 = night: drives lit windows and street lamps.
    this.night = atmosphere ? 1 - smooth(-5, 4, c.elevation) : c.sky === 'space' ? 1 : 0.7;
    // A photographed sky: the physical one shows until the photo is in.
    const photo = c.sky === 'hdri' ? this.#hdri(c.hdri) : null;
    this.sky.visible = c.sky === 'atmosphere' || (c.sky === 'hdri' && !photo);
    this.gradient.visible = c.sky === 'gradient';
    if (photo) {
      if (this.scene.background !== photo.tex) this.scene.background = photo.tex;
      this.scene.backgroundIntensity = photo.info.scale;
      this.scene.backgroundRotation.set(0, ((photo.info.az - c.azimuth) * Math.PI) / 180, 0);
    } else this.scene.background = c.sky === 'space' ? (this._black ??= new THREE.Color('#000000')) : null;
    const u = this.sky.u;
    u.sunPosition.value.copy(dir);
    u.turbidity.value = c.turbidity;
    u.rayleigh.value = c.rayleigh;
    u.mieCoefficient.value = c.mie;
    u.mieDirectionalG.value = 0.8;
    u.skyGlow.value.copy(NIGHT_GLOW).multiplyScalar(this.night);
    if (u.twSunward) {
      twilightColors(c.elevation, { sunward: u.twSunward.value, horizon: u.twHorizon.value, zenith: u.twZenith.value });
      u.twSunDir.value.set(dir.x, 0, dir.z);
    }
    if (u.cloudCoverage) {
      u.cloudCoverage.value = c.clouds;
      u.cloudDensity.value = c.clouds > 0 ? 0.55 : 0;
      u.time.value = this.time;
    }
    this.gradient.material.u.top.value.copy(c.gradTop);
    this.gradient.material.u.bottom.value.copy(c.gradBottom);
    this.stars.material.opacity = c.stars;
    this.stars.visible = c.stars > 0.01;
    this.stars.position.copy(focus);
    this.sky.position.copy(focus);
    this.gradient.position.copy(focus);

    // Below the horizon the "sun" light becomes moonlight from the opposite side.
    const lightDir = c.elevation > -1 ? dir : sunDir(40, (c.azimuth + 180) % 360);
    this.sun.color.copy(c.sunColor);
    this.sun.intensity = c.sunIntensity;
    // The shadow box follows the camera in whole texels of its map (across the light; along it does
    // not matter): moved by fractions of a texel, every shadow edge would crawl as the camera moves.
    const sc = this.sun.shadow.camera;
    const texel = (sc.right - sc.left) / this.sun.shadow.mapSize.x;
    _basis.lookAt(lightDir, ORIGIN, UP); // the shadow camera's axes (it looks from the sun at the camera)
    _ax.setFromMatrixColumn(_basis, 0);
    _ay.setFromMatrixColumn(_basis, 1);
    const fx = focus.dot(_ax), fy = focus.dot(_ay);
    _center.copy(focus).addScaledVector(_ax, Math.round(fx / texel) * texel - fx).addScaledVector(_ay, Math.round(fy / texel) * texel - fy);
    this.sun.position.copy(_center).addScaledVector(lightDir, 600);
    this.sun.target.position.copy(_center);
    this.hemi.color.copy(c.ambientColor);
    this.hemi.groundColor.copy(c.ambientColor).multiplyScalar(0.35);
    // Under the physical sky by day the sky's light map is the fill light (it has direction: bright
    // from above, ground-colored from below); the flat hemisphere fill is kept small then, and takes
    // over at night and under the other skies.
    this.hemi.intensity = c.ambientIntensity * (atmosphere ? 0.12 + 0.88 * this.night : 0.35 + 0.65 * this.night) * (photo ? 0.5 : 1);
    this.scene.environmentIntensity = atmosphere ? 1 + 0.3 * (c.overcast ?? 0) : 0.5;

    // Exposure, grade, aerial perspective and wetness (realism.js); env.exposure on top.
    this.renderer.toneMappingExposure = realism.update(dt, c, this.env, this.night) * (this.env?.exposure ?? 1);
    this.scene.fog.color.copy(c.fog);
    this.scene.fog.density = G ? c.fogDensity : realism.glFogDensity();

    this.grid.visible = c.grid && !this.hasTerrain;

    // Re-capture the sky for lighting a few times a second during transitions, and once after.
    const transitioning = this.time < this.envRefreshUntil;
    if ((transitioning && this.time >= this.envNextRefresh) || (!transitioning && this.envFinalPending)) {
      this.envNextRefresh = this.time + 0.25;
      if (!transitioning) this.envFinalPending = false;
      this.#captureSky(c);
    }
  }

  /**
   * The photographed sky of a preset: { tex, info } once loaded (null meanwhile; the load starts on
   * the first ask). The light map is captured again when it arrives.
   */
  #hdri(name) {
    const preset = HDRI_SKIES[name] ?? HDRI_SKIES.golden_hour;
    const h = this.hdri;
    if (h.name === name && h.tex) return { tex: h.tex, info: hdriInfo.get(name) };
    if (h.loading === name) return null;
    h.loading = name;
    import('three/addons/loaders/HDRLoader.js')
      .then(({ HDRLoader }) => new HDRLoader().setDataType(THREE.HalfFloatType).loadAsync(`/assets/ph/hdri/${preset.id}/2k.hdr`))
      .then((tex) => {
        if (h.loading !== name) return tex.dispose();
        tex.mapping = THREE.EquirectangularReflectionMapping;
        tex.colorSpace = THREE.LinearSRGBColorSpace;
        hdriInfo.set(name, analyzeHdri(tex, preset));
        tex.needsUpdate = true;
        h.tex?.dispose();
        Object.assign(h, { name, tex, loading: null });
        // The sun's height and color come from the photo now (eased in); the light map follows.
        if (this.env?.sky === 'hdri') this.change({}, 1.2);
        this.envFinalPending = true;
      })
      .catch((err) => {
        console.warn('[env] photographed sky unavailable, the physical sky stays:', err);
        if (h.loading === name) h.loading = `failed:${name}`;
      });
    return null;
  }

  #captureSky(c) {
    const src = this.sky.u, dst = this.envSky.u;
    for (const k of Object.keys(src)) {
      const v = src[k].value;
      if (v?.isVector3) dst[k].value.copy(v);
      else dst[k].value = v;
    }
    if (dst.showSunDisc) dst.showSunDisc.value = 0; // a sun hot spot makes lighting blotchy
    // The ground below the horizon: albedo 0.15 under the sun and the sky (the sky's share estimated
    // from the fill light's color), in the light map's units (it is scaled by environmentIntensity).
    const day = smooth(-4, 14, c.elevation);
    const sunUp = Math.max(0, Math.sin(c.elevation * D2R)) * c.sunIntensity;
    this.envGround.material.color.copy(c.sunColor).multiplyScalar(sunUp).add(_ground.copy(c.ambientColor).multiplyScalar(0.05 + 0.7 * day)).multiplyScalar(0.15 / Math.PI / (1 + 0.3 * (c.overcast ?? 0)));
    const photo = c.sky === 'hdri' ? this.#hdri(c.hdri) : null;
    this.envGround.visible = c.sky === 'atmosphere' || c.sky === 'hdri';
    this.envSky.visible = c.sky === 'atmosphere' || (c.sky === 'hdri' && !photo);
    this.envGradient.visible = c.sky === 'gradient';
    this.envScene.background = photo ? photo.tex : c.sky === 'space' ? new THREE.Color('#05060a') : null;
    if (photo) {
      this.envScene.backgroundIntensity = photo.info.scale;
      this.envScene.backgroundRotation.set(0, ((photo.info.az - c.azimuth) * Math.PI) / 180, 0);
    }
    this.envVersion++;
    if (G && this.envTarget) {
      // WebGPU: re-render into the same target, so materials keep their environment texture.
      this.pmrem.fromScene(this.envScene, 0.02, 0.1, 200, { renderTarget: this.envTarget });
      return;
    }
    const rt = this.pmrem.fromScene(this.envScene, 0.02, 0.1, 200);
    this.envTarget?.dispose();
    this.envTarget = rt;
    // WebGPU: materials read the sky through the probe's node; scene.environment stays the sky's
    // map for what samples it itself (post-gpu.js). Classic: the probe decides scene.environment.
    if (G) this.scene.environment = rt.texture;
    this.reflections.setSky(rt.texture);
    if (G) this.scene.fogNode = realism.fogNode(rt.texture); // WebGPU keeps this target from now on
  }
}
