// Cars that read as cars from outside: paint under a clear coat (metallic paints with a fine flake),
// dark reflective glass, mirror chrome, matte rubber and glossy light lenses. assets.js runs every
// model it loads through carify(): a model that is a car (by its part names, or by its shape and its
// four round wheels on the ground) gets the materials below; anything else is left as it was.
//
// Roles. Each material of a car gets one (partRole: names, then its properties; carify adds the
// model's context: the biggest painted surface is the paint, wheel parts are rubber or rims):
//   paint, glass, chrome, rim, rubber, trim (black plastic), headlight, taillight, indicator,
//   reverse, lens (some other lamp), plate, interior, other, and body: a textured material that
//   covers the whole car (one atlas holding paint, windows, tyres and rims, as most downloaded car
//   models have). A body is sorted per pixel: dark, colorless texels above the belt line are
//   glass, those on the wheels are tyres, the rest of a wheel is a rim, very dark texels low on
//   the body are plastic trim, everything else is paint. Its geometry carries the vertex attribute
//   carPos (x: height above the ground, 0 to 1 at the roof; y: along the car, -1 to 1 toward the
//   model's +Z end; z: 1 on the wheels) for that.
//
// What the car lights read (car-lights.js and others; keep these stable):
//   ROLE_CODE, partRole(part | material, name), material.userData.carRole (every material of a car
//   model; 'mixed' for the merged one), part.role (loadModelParts parts), the merged parts' vertex
//   attribute pbr (vec4: roughness, metalness, clear coat, ROLE_CODE / 16) and carPos on bodies.
//
// Merged parts (assets.js mergeParts) keep the draw count: all untextured, opaque parts of a car
// (paint, chrome, rubber, trim, lenses...) are one mesh with one material, the four values above
// per vertex; all its glass is a second one. The look reflects scene.environment (the sky, or the
// street around the camera once there is a probe for it) with the usual intensity. Glass is dark
// and reflective from a few meters, nearly clear from inside (the driver's view out).
//
// Two implementations with the same look: TSL node materials (WebGPU, GPU.on) and GLSL patched in
// with onBeforeCompile (WebGL). Keep them in step. Firefox's WGSL validator rejects expressions
// made of literals only: every node expression below has a uniform, an attribute or a varying in it.

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { findWheels } from './wheels.js';

const NODES = GPU.on ? await import('three/webgpu') : null;

export const ROLE_CODE = { other: 0, paint: 1, glass: 2, chrome: 3, rim: 4, rubber: 5, trim: 6, headlight: 7, taillight: 8, indicator: 9, reverse: 10, lens: 11, plate: 12, interior: 13, body: 14 };

const COAT_ROUGHNESS = 0.07; // the clear coat: a sharp mirror on top of the paint
const FLAKE_DENSITY = 700; // metallic flakes per meter (about 1.4 mm apart)
const GLASS_OPACITY = 0.62; // car glass seen from a few meters (it lets ~40% through; interiors are dark)
const GLASS_NEAR = 0.12; // ... and from inside the car (the driver's view out stays clear)

// ---- roles -------------------------------------------------------------------------------------

/** "Tire_FL.003" -> "tire fl 003", "FrontLights" -> "front lights" (for word-boundary matching). */
function words(s) {
  return ` ${String(s ?? '')
    .replace(/([a-z])(?=[A-Z])/g, '$1 ')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/([A-Za-z])(?=\d)/g, '$1 ')
    .replace(/(\d)(?=[A-Za-z])/g, '$1 ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')} `;
}

// First match wins. Lamps before glass words ("light glass"), interior before body words.
const NAME_RULES = [
  ['headlight', /head ?(light|lamp)|front ?(light|lamp)|\bhl\b|headl/],
  ['taillight', /tail ?(light|lamp)|\btail ?[lr]?\b|\btaill|rear ?(light|lamp)|brake ?(light|lamp)|stop ?(light|lamp)|back ?(light|lamp)/],
  ['indicator', /indicator|blinker|turn ?(signal|light|lamp)|\bturn ?[lr]?f?\b|\bturnr|\bturnl|side ?marker/],
  ['reverse', /\brevers|\brevr|backup ?(light|lamp)/],
  ['glass', /glass|window|wind ?(shield|screen)|glazing|\bvitre|scheibe/],
  ['plate', /plate|licen[cs]e|kennzeichen/],
  ['interior', /interior|\binside\b|\bseats?\b|dashboard|\bdash\b|steer|cabin|carpet|upholster|cockpit|pedal|leather|\bint\b/],
  ['rubber', /\btyres?\b|\btires?\b|rubber|\bgum\b|tread|reifen|pneu/],
  ['rim', /\brims?\b|hub ?caps?|wheel ?caps?|\bhubs?\b|alloy|felge|spokes?\b/],
  ['paint', /paint|\black\b/],
  ['trim', /\btrim|plastic|bumper|grill|\bblack\b|matte|mould|\bmold|wiper|\bseal|gasket|under ?body|\bfloor\b|\brack\b|luggage|\bbox(es)?\b|cargo|mud ?flap|\bskirt/],
  ['paint', /\bbody|chassis|exterior|\bshell\b|coque|karosserie|carross|\bhood\b|bonnet|\bdoors?\b|fender|\broof\b|trunk|tailgate|\bcar\b/],
  ['chrome', /chrom|mirror|handle|exhaust|\bmetal|steel|\balu|silver|nickel/],
  ['lens', /\blights?\b|\blamps?\b|\blens/],
];

function nameRole(name) {
  const w = words(name);
  for (const [role, re] of NAME_RULES) if (re.test(w)) return role;
  return null;
}

const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const isRed = (c) => c.r > 0.12 && c.g < c.r * 0.35 && c.b < c.r * 0.4;
const isAmber = (c) => c.r > 0.15 && c.g > c.r * 0.18 && c.g < c.r * 0.8 && c.b < c.r * 0.3;
const sameImage = (a, b) => !!a && !!b && (a === b || (a.source && a.source === b.source));
/** The texture lights the surface like a lamp would, all over: an "unlit" export, not a lamp. */
const albedoGlow = (m) => !!m.emissiveMap && sameImage(m.emissiveMap, m.map);
const seeThrough = (m) => (m.transparent && m.opacity < 0.97) || m.transmission > 0 || m.opacity < 0.97;

/** A role from the material's properties alone (null: could be paint, decided with the model). */
function propRole(m) {
  const c = m.color ?? new THREE.Color(1, 1, 1);
  if (seeThrough(m)) {
    if (isRed(c)) return 'taillight';
    if (isAmber(c)) return 'indicator';
    return lum(c) < 0.3 || m.opacity < 0.75 ? 'glass' : 'lens';
  }
  if (m.emissive && !albedoGlow(m) && lum(m.emissive) * (m.emissiveIntensity ?? 1) > 0.05) {
    const e = m.emissive;
    return isRed(e) ? 'taillight' : isAmber(e) ? 'indicator' : 'lens';
  }
  if (m.map) return null;
  if (m.metalness >= 0.7 && m.roughness <= 0.35 && lum(c) >= 0.12) return 'chrome';
  if (lum(c) < 0.012) return 'trim';
  return null;
}

/**
 * The role of a car part (a part { material, name } or a material, and optionally the part's node
 * name): from the names (material first), then the material's properties. No model context: null
 * where only the model can tell (paint or not). See ROLE_CODE for the names.
 */
export function partRole(x, name = null) {
  const m = x?.isMaterial ? x : [x?.material].flat()[0];
  if (!m) return null;
  if (m.userData?.carRole && m.userData.carRole !== 'mixed') return m.userData.carRole;
  const node = name ?? (x?.isMaterial ? '' : x?.name ?? '');
  return nameRole(m.name) ?? nameRole(String(node).split('/').slice(-2).join(' ')) ?? propRole(m);
}

// ---- is it a car? ------------------------------------------------------------------------------

const CAR_WORDS = [
  /\bwheels?\b/, /\btyres?\b|\btires?\b/, /\brims?\b|hub ?caps?/, /wind ?(shield|screen)/, /head ?(light|lamp)/,
  /tail ?(light|lamp)|\btaill|brake ?(light|lamp)/, /bumper/, /chassis/, /fender|bonnet/, /grill/, /exhaust/,
  /licen[cs]e|number ?plate/, /steer/, /wiper/, /indicator|blinker|turn ?(signal|light)/, /car ?paint/,
  /\bcar\b|vehicle|sedan|taxi|coupe|hatchback|\bsuv\b|\bvan\b|truck|\bbus\b|police|limo/,
];

/** Proportions of a road vehicle (car, van, bus, truck): size in meters or any unit. */
function carShaped(size) {
  const L = Math.max(size.x, size.z), W = Math.min(size.x, size.z), H = size.y;
  if (!(H > 0 && W > 0)) return false;
  return L / H >= 1.3 && L / H <= 5.5 && W / H >= 0.55 && W / H <= 2.2 && L / W >= 1.3 && L / W <= 3.8;
}

const Y90 = new THREE.Matrix4().makeRotationY(Math.PI / 2);

/**
 * Parts as wheels.js wants them: long side along z, about meters (a car file in centimeters is
 * scaled to a plausible car height). Returns { parts, size, toDet } (toDet: car space -> these).
 */
function wheelSpace(parts, size) {
  const toDet = new THREE.Matrix4();
  const H = size.y;
  if (!(H > 0.8 && H < 5)) toDet.makeScale(1.5 / H, 1.5 / H, 1.5 / H);
  if (size.x > size.z) toDet.multiply(Y90);
  const s = size.clone();
  if (size.x > size.z) [s.x, s.z] = [s.z, s.x];
  if (!(H > 0.8 && H < 5)) s.multiplyScalar(1.5 / H);
  const same = toDet.equals(new THREE.Matrix4());
  return { parts: same ? parts.slice() : parts.map((p) => ({ ...p, matrix: toDet.clone().multiply(p.matrix) })), size: s, toDet };
}

// ---- materials -----------------------------------------------------------------------------------

/** The look of a role: { color, rough, metal, coat } from the source material. */
function roleLook(role, src) {
  const c = (src.color ?? new THREE.Color(1, 1, 1)).clone();
  const l = lum(c);
  const grey = (v) => new THREE.Color(v, v, v);
  const r = src.roughness ?? 0.5, m = src.metalness ?? 0;
  const scale = (k) => c.multiplyScalar(k);
  switch (role) {
    case 'paint': {
      // No paint is whiter than about 0.82 or blacker than about 0.02 (linear albedo).
      const mx = Math.max(c.r, c.g, c.b);
      if (mx > 0.82) scale(0.82 / mx);
      if (l < 0.02) c.lerp(grey(0.02), 1 - l / 0.02);
      const metallic = m >= 0.3;
      return { color: c, rough: THREE.MathUtils.clamp(r, metallic ? 0.3 : 0.28, 0.5), metal: metallic ? 0.6 : 0, coat: 1 };
    }
    case 'chrome':
      return { color: new THREE.Color(0.6, 0.6, 0.62), rough: 0.07, metal: 1, coat: 0 };
    case 'rim':
      return { color: grey(THREE.MathUtils.clamp(l, 0.3, 0.6)).lerp(c, 0.25), rough: 0.28, metal: 0.9, coat: 0.5 };
    case 'rubber':
      return { color: grey(THREE.MathUtils.clamp(l, 0.025, 0.045)), rough: 0.88, metal: 0, coat: 0 };
    case 'trim':
      if (l > 0.12) scale(0.12 / l);
      return { color: c, rough: THREE.MathUtils.clamp(r, 0.45, 0.7), metal: 0, coat: 0 };
    case 'headlight':
    case 'reverse':
    case 'lens':
      return { color: l > 0.25 ? grey(0.7).lerp(c, 0.3) : c, rough: 0.06, metal: 0.6, coat: 1 };
    case 'taillight':
      return { color: new THREE.Color(Math.max(c.r, 0.3), c.g * 0.25, c.b * 0.25), rough: 0.08, metal: 0, coat: 1 };
    case 'indicator':
      return { color: new THREE.Color(Math.max(c.r, 0.5), Math.max(c.g, 0.12) * 0.6, c.b * 0.2), rough: 0.08, metal: 0, coat: 1 };
    case 'plate':
      return { color: c, rough: 0.45, metal: 0, coat: 0.3 };
    case 'interior':
      return { color: c, rough: Math.max(r, 0.5), metal: Math.min(m, 0.2), coat: 0 };
    default:
      return { color: c, rough: r, metal: m, coat: 0 };
  }
}

const COPY = ['name', 'side', 'shadowSide', 'flatShading', 'vertexColors', 'transparent', 'opacity', 'alphaTest', 'alphaHash', 'depthWrite', 'depthTest', 'fog', 'toneMapped', 'visible', 'wireframe',
  'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits', 'map', 'normalMap', 'normalMapType', 'aoMap', 'aoMapIntensity', 'alphaMap', 'roughnessMap', 'metalnessMap', 'bumpMap', 'bumpScale',
  'envMapIntensity', 'emissiveMap', 'emissiveIntensity', 'lightMap', 'lightMapIntensity', 'roughness', 'metalness'];

/** A physical material (node material under WebGPU) with the source's settings and maps. */
function physicalFrom(src) {
  const m = GPU.on ? new NODES.MeshPhysicalNodeMaterial() : new THREE.MeshPhysicalMaterial();
  for (const k of COPY) if (src[k] !== undefined && k in m) m[k] = src[k];
  if (src.color) m.color.copy(src.color);
  if (src.emissive) m.emissive.copy(src.emissive);
  if (src.normalScale) m.normalScale.copy(src.normalScale);
  if (albedoGlow(src)) {
    // Exported "unlit": the whole texture glows, a car looks like flat plastic at dusk. Lamps are lit by the car lights.
    m.emissive.setRGB(0, 0, 0);
    m.emissiveMap = null;
  }
  m.clearcoatRoughness = COAT_ROUGHNESS;
  return m;
}

/** Keeps the shader patch on copies (destruction.js chars wrecks and cracks glass by cloning). */
function keepOnClone(m) {
  if (GPU.on) return;
  const proto = Object.getPrototypeOf(m);
  m.clone = function () {
    const c = proto.clone.call(this);
    c.onBeforeCompile = this.onBeforeCompile;
    c.customProgramCacheKey = this.customProgramCacheKey;
    c.clone = this.clone;
    return c;
  };
}

// ---- shading: node materials (WebGPU) --------------------------------------------------------------

let T = null; // TSL, once
const tsl = () => (T ??= NODES.TSL);

/** Charring (destruction.js raises a copy's roughness by ~0.25): the coat goes dull. 0 new, 1 wrecked. */
function wearNode(base) {
  const { smoothstep, materialReference, uniform } = tsl();
  return smoothstep(0.08, 0.2, materialReference('roughness', 'float').sub(uniform(base)));
}

/** Metallic flake: vec2(random 0-1 per flake, how much it shows), fading out where flakes are sub-pixel. */
function flakeNode(amount) {
  const { Fn, vec2, floor, fract, dot, dFdx, dFdy, smoothstep, positionGeometry } = tsl();
  return Fn(() => {
    const p = positionGeometry.mul(FLAKE_DENSITY);
    const p3 = fract(floor(p).mul(0.1031)).toVar();
    p3.addAssign(dot(p3, p3.zyx.add(31.32)));
    const n = fract(p3.x.add(p3.y).mul(p3.z));
    const foot = dFdx(p).length().add(dFdy(p).length());
    return vec2(n, smoothstep(0.6, 2.5, foot).oneMinus().mul(amount));
  })().toVar('carFlake');
}

/** Paint, chrome, lenses... with their values from uniforms (one material per role). */
function roleNodes(m, look, role) {
  const { float, step, mix, materialColor, materialRoughness, materialMetalness, materialClearcoat } = tsl();
  if (look.coat <= 0) return;
  const wear = wearNode(look.rough).toVar('carWear');
  m.clearcoatNode = materialClearcoat.mul(wear.oneMinus());
  if (role === 'paint' && look.metal > 0.3) {
    const fl = flakeNode(materialMetalness);
    m.colorNode = materialColor.mul(fl.x.sub(0.5).mul(fl.y).mul(0.35).add(1));
    m.roughnessNode = mix(materialRoughness.sub(step(0.88, fl.x).mul(fl.y).mul(0.2)), float(0.9), wear);
  } else m.roughnessNode = mix(materialRoughness, float(0.9), wear);
}

/** The merged car parts: color per vertex, and attribute pbr = (roughness, metalness, coat, role / 16). */
function plainNodes(m) {
  const { attribute, float, step, mix, materialColor } = tsl();
  const pbr = attribute('pbr', 'vec4');
  const wear = wearNode(0.5).toVar('carWear');
  const paint = float(1).sub(step(0.5, pbr.w.mul(16).sub(1).abs()));
  const fl = flakeNode(pbr.y.mul(paint).mul(step(0.3, pbr.y)));
  m.colorNode = materialColor.mul(fl.x.sub(0.5).mul(fl.y).mul(0.35).add(1));
  m.roughnessNode = mix(pbr.x.sub(step(0.88, fl.x).mul(fl.y).mul(0.2)), float(0.9), wear);
  m.metalnessNode = pbr.y.mul(wear.mul(0.5).oneMinus());
  m.clearcoatNode = pbr.z.mul(wear.oneMinus());
}

/**
 * A whole-car texture (atlas): sorted per pixel into glass, trim, tyre, rim and paint (see the top
 * of the file), each with its own roughness, metalness and coat.
 */
function bodyNodes(m, src) {
  const { Fn, attribute, float, vec4, max, min, mix, step, smoothstep, clamp, dot, vec3, materialColor, materialRoughness, materialMetalness } = tsl();
  const cls = Fn(() => {
    const c = materialColor.rgb;
    const l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    const mx = max(c.r, max(c.g, c.b));
    const sat = mx.sub(min(c.r, min(c.g, c.b))).div(max(mx, 1e-4));
    const cp = attribute('carPos', 'vec3');
    const wheel = step(0.5, cp.z);
    const off = wheel.oneMinus();
    const neutral = smoothstep(0.3, 0.55, sat).oneMinus();
    const upper = smoothstep(0.5, 0.6, cp.x);
    const glass = off.mul(smoothstep(0.025, 0.14, l).oneMinus()).mul(neutral).mul(upper);
    const trim = off.mul(smoothstep(0.01, 0.03, l).oneMinus()).mul(upper.oneMinus());
    const tyre = wheel.mul(smoothstep(0.03, 0.09, l).oneMinus()).mul(neutral);
    return vec4(glass, trim, tyre, wheel.sub(tyre));
  })().toVar('carCls');
  const paint = float(1).sub(cls.x).sub(cls.y).sub(cls.z).sub(cls.w).max(0);
  const wear = wearNode(src.roughness ?? 1).toVar('carWear');
  m.colorNode = materialColor.mul(mix(float(1), float(0.6), cls.x));
  // The source's own roughness and metalness (factors times maps) for the paint, kept plausible.
  const srcR = clamp(materialRoughness, 0.3, 0.55);
  const srcM = min(materialMetalness, 0.7);
  const r = srcR.mul(paint).add(cls.x.mul(0.03)).add(cls.y.mul(0.55)).add(cls.z.mul(0.85)).add(cls.w.mul(0.28));
  m.roughnessNode = mix(r, float(0.9), wear);
  m.metalnessNode = srcM.mul(paint).add(cls.w.mul(0.9)).mul(wear.mul(0.5).oneMinus());
  m.clearcoatNode = paint.add(cls.w.mul(0.5)).mul(wear.oneMinus());
}

/** Glass: black, a sharp reflection at full strength, see-through head-on, a mirror at grazing angles. */
function glassNodes(m) {
  const { Fn, float, vec4, mix, smoothstep, positionView, positionViewDirection, normalView, materialOpacity } = tsl();
  m.opacityNode = Fn(() => {
    const far = smoothstep(1.5, 4, positionView.length());
    const f = float(1).sub(normalView.dot(positionViewDirection).abs().clamp()).pow(5);
    return mix(mix(float(GLASS_NEAR), materialOpacity, far), float(1), f.mul(far).mul(0.9));
  })();
  // What the pane shows is its reflection (it has no color of its own): not dimmed by its alpha.
  const proto = Object.getPrototypeOf(m);
  m.setupOutput = function (builder, out) {
    return proto.setupOutput.call(this, builder, vec4(out.rgb.div(out.a.max(0.05)), out.a));
  };
}

// ---- shading: GLSL (WebGL) ----------------------------------------------------------------------

const GLSL_COMMON = /* glsl */ `
varying vec3 vCarObj;
uniform float carRoughBase;
float carHash( vec3 p ) {
  vec3 p3 = fract( p * 0.1031 );
  p3 += dot( p3, p3.zyx + 31.32 );
  return fract( ( p3.x + p3.y ) * p3.z );
}
`;

/** onBeforeCompile for the kinds: 'role' (paint, chrome... values in uniforms), 'plain' (merged, per vertex), 'body', 'glass'. */
function glslPatch(kind, opts = {}) {
  return function (shader) {
    shader.uniforms.carRoughBase = { value: this.userData.car?.roughBase ?? 0.5 };
    let vs = shader.vertexShader.replace('#include <common>', `#include <common>\nvarying vec3 vCarObj;\n${kind === 'plain' ? 'attribute vec4 pbr;\nvarying vec4 vCarPbr;' : ''}${kind === 'body' ? 'attribute vec3 carPos;\nvarying vec3 vCarPos;' : ''}`);
    vs = vs.replace('#include <begin_vertex>', `#include <begin_vertex>\nvCarObj = position;${kind === 'plain' ? '\nvCarPbr = pbr;' : ''}${kind === 'body' ? '\nvCarPos = carPos;' : ''}`);
    shader.vertexShader = vs;
    let fs = shader.fragmentShader.replace('#include <common>', `#include <common>\n${GLSL_COMMON}${kind === 'plain' ? 'varying vec4 vCarPbr;\n' : ''}${kind === 'body' ? 'varying vec3 vCarPos;\n' : ''}`);
    const flake = opts.flake || kind === 'plain';
    let color = `float carWear = smoothstep( 0.08, 0.2, roughness - carRoughBase );\n`;
    let rough = '', metal = '', coat = '';
    if (kind === 'plain') {
      color += 'float carFlakeAmount = vCarPbr.y * step( 0.3, vCarPbr.y ) * ( 1.0 - step( 0.5, abs( vCarPbr.w * 16.0 - 1.0 ) ) );\n';
      rough = 'roughnessFactor = vCarPbr.x;';
      metal = 'metalnessFactor = vCarPbr.y * ( 1.0 - 0.5 * carWear );';
      coat = 'material.clearcoat *= vCarPbr.z * ( 1.0 - carWear );';
    } else if (kind === 'role') {
      color += 'float carFlakeAmount = metalness;\n';
      coat = 'material.clearcoat *= 1.0 - carWear;';
    } else if (kind === 'body') {
      color += `float carL = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
float carMx = max( diffuseColor.r, max( diffuseColor.g, diffuseColor.b ) );
float carSat = ( carMx - min( diffuseColor.r, min( diffuseColor.g, diffuseColor.b ) ) ) / max( carMx, 1e-4 );
float carWheel = step( 0.5, vCarPos.z );
float carNeutral = 1.0 - smoothstep( 0.3, 0.55, carSat );
float carUpper = smoothstep( 0.5, 0.6, vCarPos.x );
vec4 carCls;
carCls.x = ( 1.0 - carWheel ) * ( 1.0 - smoothstep( 0.025, 0.14, carL ) ) * carNeutral * carUpper;
carCls.y = ( 1.0 - carWheel ) * ( 1.0 - smoothstep( 0.01, 0.03, carL ) ) * ( 1.0 - carUpper );
carCls.z = carWheel * ( 1.0 - smoothstep( 0.03, 0.09, carL ) ) * carNeutral;
carCls.w = carWheel - carCls.z;
float carPaint = max( 0.0, 1.0 - carCls.x - carCls.y - carCls.z - carCls.w );
diffuseColor.rgb *= mix( 1.0, 0.6, carCls.x );
`;
      rough = 'roughnessFactor = clamp( roughnessFactor, 0.3, 0.55 ) * carPaint + 0.03 * carCls.x + 0.55 * carCls.y + 0.85 * carCls.z + 0.28 * carCls.w;';
      metal = 'metalnessFactor = ( min( metalnessFactor, 0.7 ) * carPaint + 0.9 * carCls.w ) * ( 1.0 - 0.5 * carWear );';
      coat = 'material.clearcoat *= ( carPaint + 0.5 * carCls.w ) * ( 1.0 - carWear );';
    }
    if (flake) {
      color += `vec3 carFp = vCarObj * ${FLAKE_DENSITY.toFixed(1)};
float carN = carHash( floor( carFp ) );
float carFlake = ( 1.0 - smoothstep( 0.6, 2.5, length( dFdx( carFp ) ) + length( dFdy( carFp ) ) ) ) * carFlakeAmount;
diffuseColor.rgb *= 1.0 + ( carN - 0.5 ) * 0.35 * carFlake;
`;
      rough += '\nroughnessFactor -= 0.2 * step( 0.88, carN ) * carFlake;';
    }
    if (kind !== 'glass') rough += '\nroughnessFactor = mix( roughnessFactor, 0.9, carWear );';
    fs = fs
      .replace('#include <color_fragment>', `#include <color_fragment>\n${kind === 'glass' ? '' : color}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${rough}`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>\n${metal}`)
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>\n#ifdef USE_CLEARCOAT\n${coat}\n#endif`);
    if (kind === 'glass') {
      fs = fs.replace(
        '#include <opaque_fragment>',
        `{
  float carFar = smoothstep( 1.5, 4.0, length( vViewPosition ) );
  float carF = pow( 1.0 - clamp( abs( dot( normal, normalize( vViewPosition ) ) ), 0.0, 1.0 ), 5.0 );
  diffuseColor.a = mix( mix( ${GLASS_NEAR.toFixed(3)}, diffuseColor.a, carFar ), 1.0, carF * carFar * 0.9 );
  outgoingLight /= max( diffuseColor.a, 0.05 );
}
#include <opaque_fragment>`,
      );
    }
    shader.fragmentShader = fs;
  };
}

function shade(m, kind, look = null, role = null, src = null) {
  m.userData.car = { kind, roughBase: kind === 'plain' ? 0.5 : kind === 'body' ? src?.roughness ?? 1 : look?.rough ?? 0.5 };
  if (GPU.on) {
    if (kind === 'plain') plainNodes(m);
    else if (kind === 'body') bodyNodes(m, src);
    else if (kind === 'glass') glassNodes(m);
    else roleNodes(m, look, role);
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => `${key()}|car-${kind}`;
  } else {
    const flake = kind === 'role' && role === 'paint' && look?.metal > 0.3;
    m.onBeforeCompile = glslPatch(kind, { flake });
    m.customProgramCacheKey = () => `car-${kind}${flake ? '-flake' : ''}-v1`;
    keepOnClone(m);
  }
  m.needsUpdate = true;
  return m;
}

// Materials made, per source material and role (a source used by several cars of one load shares).
const made = new WeakMap(); // source material -> Map(role -> material)

/** The material drawn for a source material in a role. */
export function carMaterial(src, role) {
  let byRole = made.get(src);
  if (!byRole) made.set(src, (byRole = new Map()));
  let m = byRole.get(role);
  if (m) return m;
  if (role === 'glass') m = glassMaterial(src.side);
  else if (role === 'body') {
    m = physicalFrom(src);
    m.clearcoat = 1;
    shade(m, 'body', null, role, src);
  } else {
    const look = roleLook(role, src);
    m = physicalFrom(src);
    m.color.copy(look.color);
    m.roughness = look.rough;
    m.metalness = look.metal;
    m.clearcoat = look.coat;
    if (!['headlight', 'taillight', 'indicator', 'reverse', 'lens'].includes(role) && !albedoGlow(src)) m.emissive.setRGB(0, 0, 0);
    if (role === 'chrome' || role === 'rubber' || role === 'trim') m.map = null; // their own color, not a texture's
    if (role === 'rim' || role === 'paint') m.metalnessMap = m.roughnessMap = null;
    shade(m, 'role', look, role, src);
    m.userData.carPbr = [look.rough, look.metal, look.coat, ROLE_CODE[role] / 16];
    m.userData.carColor = [look.color.r, look.color.g, look.color.b];
  }
  m.userData.carRole = role;
  byRole.set(role, m);
  return m;
}

const glasses = new Map(); // side -> the car glass material
function glassMaterial(side = THREE.FrontSide) {
  let m = glasses.get(side);
  if (m) return m;
  m = GPU.on ? new NODES.MeshPhysicalNodeMaterial() : new THREE.MeshPhysicalMaterial();
  m.name = 'car glass';
  m.color.setRGB(0, 0, 0);
  m.roughness = 0.02;
  m.metalness = 0;
  m.transparent = true;
  m.opacity = GLASS_OPACITY;
  m.side = side;
  m.forceSinglePass = true; // one draw, not back faces then front faces
  shade(m, 'glass');
  m.userData.carRole = 'glass';
  glasses.set(side, m);
  return m;
}

const plains = new Map(); // key -> the merged car material
/** The material of a car's merged untextured parts (assets.js mergeParts): everything per vertex. */
export function carPlainMaterial(key, like) {
  let m = plains.get(key);
  if (m) return m;
  m = GPU.on ? new NODES.MeshPhysicalNodeMaterial() : new THREE.MeshPhysicalMaterial();
  m.name = 'car (merged)';
  m.vertexColors = true;
  m.side = like.side;
  m.shadowSide = like.shadowSide;
  m.flatShading = like.flatShading;
  m.fog = like.fog;
  m.toneMapped = like.toneMapped;
  m.roughness = 0.5; // the reference charring is measured from (the values are per vertex)
  m.metalness = 0;
  m.clearcoat = 1;
  m.clearcoatRoughness = COAT_ROUGHNESS;
  shade(m, 'plain');
  m.userData.carRole = 'mixed';
  plains.set(key, m);
  return m;
}

/** Key of a car part's material for merging (assets.js plainKey), or null if it does not merge so. */
export function carPlainKey(m) {
  const pbr = m.userData?.carPbr;
  if (!pbr || m.transparent || m.opacity !== 1 || m.alphaTest !== 0 || m.map || m.normalMap || m.aoMap || m.emissiveMap || !m.visible || m.wireframe) return null;
  return `car|${m.side}|${m.shadowSide}|${m.flatShading}|${m.fog}|${m.toneMapped}`;
}

// ---- the whole model -------------------------------------------------------------------------------

/** Area of each material's triangles (in the space of `parts`' matrices). */
function areas(parts) {
  const out = new Map();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (const p of parts) {
    const pos = p.geometry?.attributes?.position;
    if (!pos) continue;
    const idx = p.geometry.index;
    const mats = [p.material].flat();
    const groups = Array.isArray(p.material) && p.geometry.groups.length ? p.geometry.groups : [{ start: 0, count: idx ? idx.count : pos.count, materialIndex: 0 }];
    for (const g of groups) {
      const m = mats[g.materialIndex ?? 0];
      if (!m) continue;
      let s = 0;
      const end = Math.min(g.start + g.count, idx ? idx.count : pos.count);
      for (let k = g.start; k + 2 < end; k += 3) {
        const i0 = idx ? idx.getX(k) : k, i1 = idx ? idx.getX(k + 1) : k + 1, i2 = idx ? idx.getX(k + 2) : k + 2;
        a.fromBufferAttribute(pos, i0).applyMatrix4(p.matrix);
        b.fromBufferAttribute(pos, i1).applyMatrix4(p.matrix);
        c.fromBufferAttribute(pos, i2).applyMatrix4(p.matrix);
        s += b.sub(a).cross(c.sub(a)).length() / 2;
      }
      out.set(m, (out.get(m) ?? 0) + s);
    }
  }
  return out;
}

/**
 * carPos on a body's geometry: height (0 ground, 1 roof), place along the car (-1..1 along z, or x
 * when the car is modelled sideways) and 1 on the wheels. Geometry shared by parts gets it once.
 */
function addCarPos(part, size, sideways, wheels, toDet) {
  const g = part.geometry;
  if (g.attributes.carPos) return;
  const pos = g.attributes.position;
  const out = new Float32Array(pos.count * 3);
  const v = new THREE.Vector3(), d = new THREE.Vector3();
  const half = Math.max(size.x, size.z) / 2 || 1;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(part.matrix);
    out[3 * i] = THREE.MathUtils.clamp(v.y / (size.y || 1), 0, 1);
    out[3 * i + 1] = THREE.MathUtils.clamp((sideways ? v.x : v.z) / half, -1, 1);
    if (wheels.length) {
      d.copy(v).applyMatrix4(toDet);
      for (const w of wheels) {
        if (Math.abs(d.x - w.center.x) < 0.2 && Math.hypot(d.y - w.center.y, d.z - w.center.z) < w.radius * 1.03) {
          out[3 * i + 2] = 1;
          break;
        }
      }
    }
  }
  g.setAttribute('carPos', new THREE.BufferAttribute(out, 3));
}

/**
 * Gives a loaded model car materials if it is a car. parts: [{ geometry, material, matrix, name }]
 * in car space (standing on y = 0, centered on x/z; any unit), size: its extent. Each part's
 * material is replaced by the car material for its role (part.role tells it); bodies get carPos.
 * Returns null for models that are not cars, else { roles: Map(source material -> role) }.
 */
export function carify(parts, size) {
  if (!parts?.length || !size) return null;
  const mats = new Map(); // source material -> { parts: [the parts drawn with it] }
  for (const p of parts) {
    for (const m of [p.material].flat()) {
      if (!m || !('roughness' in m)) continue; // standard / physical materials only
      if (m.userData?.car?.kind) return null; // one of ours: this model went through here already
      let e = mats.get(m);
      if (!e) mats.set(m, (e = { parts: [] }));
      e.parts.push(p);
    }
  }
  if (!mats.size) return null;
  if (parts.some((p) => p.geometry?.attributes?.skinIndex)) return null;

  // A car by its names (three of the CAR_WORDS), or by its shape and four wheels.
  const text = words([...mats.keys()].map((m) => m.name).join(' ') + ' ' + parts.map((p) => String(p.name ?? '').split('/').slice(-2).join(' ')).join(' '));
  const score = CAR_WORDS.filter((re) => re.test(text)).length;
  const shaped = carShaped(size);
  let wheels = null;
  let det = null;
  const wheelsOf = () => {
    if (wheels) return wheels;
    det = wheelSpace(parts, size);
    try {
      wheels = findWheels(det.parts, det.size).wheels;
    } catch {
      wheels = [];
    }
    return wheels;
  };
  if (!(score >= 3 || (shaped && score >= 1) || (shaped && wheelsOf().length >= 4))) return null;

  // Roles: names, properties; then the model decides the paint.
  const area = areas(parts);
  const total = [...area.values()].reduce((s, a) => s + a, 0) || 1;
  const roles = new Map();
  for (const [m, e] of mats) {
    let role = nameRole(m.name);
    if (!role) {
      const votes = new Map();
      for (const p of e.parts) {
        const r = nameRole(String(p.name ?? '').split('/').slice(-2).join(' '));
        if (r) votes.set(r, (votes.get(r) ?? 0) + 1);
      }
      role = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    }
    roles.set(m, role ?? propRole(m));
    if (!role && roles.get(m) === 'chrome') e.guessed = true; // shiny metal by its values: chrome, or silver paint
  }
  // Wheel parts nobody named: dark ones are tyres, the rest rims.
  const wheelParts = new Set();
  if (wheels?.length || [...roles.values()].some((r) => r === null)) {
    for (const w of wheelsOf()) if (!w.split) wheelParts.add(det.parts[w.partIndex].geometry);
  }
  for (const [m, e] of mats) {
    if (roles.get(m) !== null || m.map) continue;
    if (e.parts.every((p) => wheelParts.has(p.geometry))) roles.set(m, lum(m.color) < 0.05 ? 'rubber' : 'rim');
  }
  // The paint: what is named so, else the biggest undecided surface (a textured one is a body).
  const open = [...roles].filter(([m, r]) => r === null && !seeThrough(m)).sort((a, b) => (area.get(b[0]) ?? 0) - (area.get(a[0]) ?? 0));
  let paint = [...roles].find(([, r]) => r === 'paint')?.[0] ?? null;
  // Metallic silver paint looks like chrome by its values; a quarter of the car's surface is no trim.
  const silver = [...roles].filter(([m, r]) => r === 'chrome' && mats.get(m).guessed && (area.get(m) ?? 0) / total > 0.25).sort((a, b) => (area.get(b[0]) ?? 0) - (area.get(a[0]) ?? 0))[0]?.[0];
  if (!paint && silver && (!open.length || (area.get(silver) ?? 0) > (area.get(open[0][0]) ?? 0))) {
    paint = silver;
    roles.set(silver, 'paint');
  }
  if (!paint && open.length) {
    paint = open[0][0];
    roles.set(paint, paint.map ? 'body' : 'paint');
  }
  for (const [m, r] of roles) {
    if (r !== null) continue;
    const share = (area.get(m) ?? 0) / total;
    if (m.map) roles.set(m, share >= 0.12 ? 'body' : 'keep');
    else if (paint && !paint.map && paint.color && m.color && Math.max(Math.abs(m.color.r - paint.color.r), Math.abs(m.color.g - paint.color.g), Math.abs(m.color.b - paint.color.b)) < 0.04) roles.set(m, 'paint');
    else roles.set(m, 'other');
  }
  // Textured accessories (a roof box, seats, a plate) keep their own look; a textured paint (a
  // livery, decals) becomes a uniform paint over its texture, a textured rim or lens keeps its map.
  for (const [m, r] of roles) if (m.map && (r === 'trim' || r === 'interior' || r === 'plate' || r === 'other')) roles.set(m, 'keep');

  // Bodies need carPos (and the wheels, to tell tyres from glass).
  const bodies = [...roles].filter(([, r]) => r === 'body').map(([m]) => m);
  if (bodies.length) {
    const w = wheelsOf();
    const sideways = size.x > size.z;
    for (const m of bodies) for (const p of mats.get(m).parts) addCarPos(p, size, sideways, w, det.toDet);
  }

  // Replace the materials.
  for (const p of parts) {
    const swap = (m) => {
      const r = roles.get(m);
      if (!r) return m;
      if (r === 'keep') {
        if (albedoGlow(m)) (m.emissiveMap = null), m.emissive.setRGB(0, 0, 0);
        m.userData.carRole = 'other';
        return m;
      }
      return carMaterial(m, r);
    };
    p.material = Array.isArray(p.material) ? p.material.map(swap) : swap(p.material);
    p.role = [p.material].flat()[0]?.userData?.carRole ?? null;
  }
  return { roles };
}

/**
 * The same for a whole glTF scene (instantiateModel copies it): its meshes' materials are replaced
 * in place. Meshes sharing a body material may be merged by merge.js, which keeps the car
 * attributes (pbr, carPos) of materials with a carRole: a placed car draws in a few calls.
 */
export function carifyScene(scene) {
  let skinned = false;
  scene.traverse((o) => o.isSkinnedMesh && (skinned = true));
  if (skinned) return null;
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(scene, true);
  if (box.isEmpty()) return null;
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const rebase = new THREE.Matrix4().makeTranslation(-center.x, -box.min.y, -center.z);
  const meshes = [];
  scene.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const names = [];
    for (let n = o; n && n !== scene; n = n.parent) if (n.name) names.unshift(n.name);
    meshes.push({ mesh: o, part: { geometry: o.geometry, material: o.material, matrix: rebase.clone().multiply(o.matrixWorld), name: names.join('/') } });
  });
  const parts = meshes.map((x) => x.part);
  const res = carify(parts, size);
  if (!res) return null;
  for (const { mesh, part } of meshes) mesh.material = part.material;
  return res;
}
