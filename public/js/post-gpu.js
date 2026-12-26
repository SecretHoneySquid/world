// Post-processing for the WebGPU renderer (three's TSL RenderPipeline). Same interface as Post in
// post.js, plus an "ultra" level:
//   low    the scene, then the color grade (as every level) and fast approximate anti-aliasing
//          (FXAA) on the finished picture: the same look as the other levels, without their effects
//   medium bloom (glow around bright lights) + 4x multisampled anti-aliasing + color grade + auto
//          exposure (the frame's brightness is metered a few times a second: realism.js)
//   high   + ambient occlusion (GTAO: soft contact shadows where things meet), with temporal
//          anti-aliasing (TRAA), which also smooths the AO's per-frame noise, then a light
//          contrast-adaptive sharpen (realism.js). Where the scene is drawn below full resolution
//          (screens past about 1440p: upscale(); or dynamic resolution lowering it), temporal
//          upscaling (TAAU) rebuilds the full resolution instead, sharpened more as the scale drops
//   ultra  + screen-space reflections (glossy floors, glass and wet-looking streets mirror what is
//            on screen, sharper than the reflection probe that medium and up have everywhere,
//            reflect-probe.js; water keeps its own reflection probe)
//          + screen-space global illumination (sunlit surfaces bounce light into the shade), with
//            its own temporal and spatial denoiser
//          The reflection rays and the bounce-light filter are in post-ultra.js.
//   high and ultra, where the page has it (gi.js; ?gi=0 leaves it out): ray-traced probe lighting,
//          taken in in the composite: the sky's fill light where little sky is seen (narrow streets,
//          alleys, the rooms behind a blast hole) taken down, light bounced off sunlit walls and
//          streets added. Ultra's screen-space bounce then keeps to what is near.
// Every level is graded (realism.js: white balance, saturation and contrast before the tone
// mapping, split toning and a vignette after it) and dithered just before the 8-bit screen (no
// banding in dark gradients).
//
// Switching levels (Q). Each level's chain of effects is built once and kept: switching back is
// instant. A level seen for the first time is prepared in the background while the current one stays
// on screen: its effects are built and every material in the scene is compiled for how that level
// draws the scene (compile-queue.js), and then it takes over. Each level draws the scene in its own
// way (the scene pass's outputs, multisampling), so its materials need their own shaders; high and
// ultra draw it the same way (one scene pass, the same outputs), so between those two nothing is
// compiled. The chains not on screen give their render targets back (1x1) until used again.

import * as THREE from 'three';
import { RenderPipeline, BlendMode, NodeMaterial, QuadMesh, RenderTarget, PassNode } from 'three/webgpu';
import {
  pass, mrt, output, normalView, positionViewDirection, velocity, diffuseColor, emissive, roughness, clearcoat, clearcoatRoughness,
  specularColorBlended, specularF90, EnvironmentBRDF, pmremTexture, getViewPosition, luminance,
  uniform, reference, uv, packNormalToRGB, unpackRGBToNormal, sample, Fn, float, vec2, vec3, vec4, mix,
  dot, smoothstep, max, min, rtt, renderOutput, screenCoordinate, interleavedGradientNoise, texture, log2, length,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js';
import { taau } from 'three/addons/tsl/display/TAAUNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import { Reflections, BounceFilter, capLuminance } from './post-ultra.js';
import { envRadiance } from './reflect-probe.js';
import * as realism from './realism.js';
import * as compiler from './compile-queue.js';

export const QUALITIES = ['ultra', 'high', 'medium', 'low'];
const _size = new THREE.Vector2();
const KEY = 'world.quality.gpu'; // own key: the WebGL Post resets an unknown level ('ultra') to 'high'

/**
 * High and ultra: the share of the screen's pixels per side the scene and its effects are drawn at
 * (upscale()); temporal upscaling (TAAU) rebuilds the full-resolution picture from the jittered
 * frames. 'auto': full resolution up to UPSCALE_PIXELS (about 1440p), and on larger screens as much
 * as keeps the scene pass at that many pixels (4K: 0.67 per side, at least UPSCALE_MIN). A number
 * sets it. Measured at 1080p on the downtown demo: at 0.75 the far towers' window grids washed out
 * (TAAU cannot rebuild a pattern finer than its input's pixels), at 0.85 they lost contrast. At full
 * resolution TRAA draws instead of TAAU: as crisp standing still, and sharper while moving. Dynamic
 * resolution (perf.js) lowers the scale further, under the upscaler, when the GPU cannot keep up.
 */
export const UPSCALE = { high: 'auto', ultra: 'auto' };
const UPSCALE_PIXELS = 2560 * 1440, UPSCALE_MIN = 0.67;
/** The render scale at high or ultra before dynamic resolution (0: not an upscaled level). */
export function upscale(quality) {
  const u = UPSCALE[quality];
  if (!u) return 0;
  if (typeof u === 'number') return u;
  const ratio = Math.min(devicePixelRatio, 2);
  const pixels = innerWidth * innerHeight * ratio * ratio;
  return Math.min(1, Math.max(UPSCALE_MIN, Math.sqrt(UPSCALE_PIXELS / Math.max(1, pixels))));
}

// Frames after which the level on screen is compiled in full in the background (#compileRest).
const ALL_AFTER = 240;

const AO_BLEND = 0.55; // subtle contact shadows, not a dirty grey film (as in post.js)

// Bloom: a glow around what is brighter than white once exposed. The threshold is in exposed terms
// (divided by the exposure in render()), so it holds as the camera adapts: by day only the sun's
// glints and lamps glow, never sunlit white walls or clothes; at night lamps, signs and lit windows,
// with a tight, faint halo (a wide strong one had washed whole streets out around light strips).
const BLOOM = { day: { strength: 0.05, threshold: 1.6 }, night: { strength: 0.32, threshold: 0.9 }, radius: 0.35 };
// Auto exposure meter: the frame's log luminance on a small grid, center weighted, read back every
// METER_EVERY frames (realism.js turns it into the exposure).
const METER = [32, 18], METER_EVERY = 4;
// Sharpening (realism.js sharpenNode): at high and ultra after the upscaler, light at full scale and
// stronger as the render scale drops; at low and medium only when dynamic resolution lowers the
// scale (the browser stretches the picture to the screen then).
const SHARPEN = uniform(0);
// Local contrast (realism.js sharpenNode, "clarity") by level: crisper relief. Kept to one surface
// (the scene's depth) and to soft edges, and gentle: at 0.22 across every edge it had drawn halos around
// skylines and given the picture a crunchy, over-processed look. Medium has none (its multisampled
// depth is not read).
const CLARITY = { ultra: 0.14, high: 0.14, medium: 0, low: 0 };
const sharpenFor = (scale) => Math.min(1, 0.35 + Math.max(0, 1 - scale) * 2.2);
// After the upscaler: this much at full resolution (its reconstruction filter is a little softer
// than TRAA's), more as the scale drops (sharpenFor), as much as a stretched picture gets.
const SHARPEN_TAAU = 0.5;
// The upscaler's history: the least share of the current frame (TRAA's minimum; TAAU's own 0.025
// smeared the picture while walking), and the motion (pixels a frame) at which it takes the current
// frame alone (TAAU's own 128: more of the current frame sooner as things move).
const TAAU_WEIGHT = 0.05, TAAU_VELOCITY = 64;

// Ultra's bounce light strength by day and at night. Bounce light is faint next to the sky's fill
// light, so by day it takes 16 to show (warm light under awnings, lighter window recesses, shaded
// walls picking up the sunlit street) without washing out the shade. At night the lamp pools are
// the bright surfaces, and at 16 their light bounced back onto themselves as grain and fireflies.
const BOUNCE_DAY = 16, BOUNCE_NIGHT = 6;
// The brightest a surface may be as a bounce-light source (luminance), by day and at night. A few
// pixels of a lamp, a light strip or a sun glint are far brighter than the walls around them, and
// two slices of eight steps find them only now and then: each find was a bright speck. Capped, they
// still light their surroundings, as the walls do.
const BOUNCE_MAX_DAY = 6, BOUNCE_MAX_NIGHT = 1.5;
// With the probe lighting (gi.js), ultra's screen-space bounce keeps this share of its strength and
// this radius: the probes carry the light across streets, the screen-space pass what is close.
const PROBE_BOUNCE = 0.45, PROBE_RADIUS = 7;
// The brightest a reflected color may be (luminance): a sun glint or a lamp seen in a glossy floor
// stays a highlight, not a blown-out streak that the bloom then spreads.
const REFLECT_MAX = 6;

// Dither, after tone mapping and sRGB encoding: the screen keeps 256 levels a channel, and slow dark
// gradients (a dim red wall fading away from a lamp, a night sky) showed as bands a level apart.
// Noise of about one level (triangular, from two interleaved gradient noise values) turns the bands
// into grain too fine to see. post.js does the same on the WebGL renderer.
const dither = Fn(([color]) => {
  const p = screenCoordinate.xy;
  const n = interleavedGradientNoise(p).add(interleavedGradientNoise(p.add(vec2(47, 17)))).sub(1);
  return vec4(color.rgb.add(n.div(255)), color.a);
});

/**
 * Ultra's reflections: which surfaces mirror the scene. Live uniforms, shared by every material's
 * scene-pass output, so they can be tuned without rebuilding anything: the roughness where
 * screen-space reflections start to fade (glossFrom) and where they are gone (glossTo). Metal and
 * polished floors (up to ~0.45) mirror nearly fully, worn asphalt (~0.55-0.6) a little, rough stone,
 * plaster, grass and soil not at all: those keep just the soft sky light their material already has.
 * (Rougher surfaces had mirrored up to 0.9: walls and ceilings of roughness 0.5 showed whatever the
 * rays found as patches, with the parts they could not see on screen left dark.) How blurry a reflection
 * is follows the roughness too, and the distance to what is reflected (post-ultra.js).
 * bounceMax: see BOUNCE_MAX_DAY / BOUNCE_MAX_NIGHT (set in render()).
 */
export const ULTRA = { glossFrom: uniform(0.4), glossTo: uniform(0.65), bounceMax: uniform(BOUNCE_MAX_DAY), reflectMax: uniform(REFLECT_MAX) };

/**
 * The scene pass's output in the velocity target (high and ultra): (motion x, motion y, weight,
 * roughness). weight = how strongly ultra's screen-space reflections mirror the scene here: the
 * material's own environment BRDF, the same factor its sky reflection gets (Fresnel: about 4%
 * head-on for glass and other non-metals, rising toward grazing angles, as streets seen from eye
 * height; dimmer on rough surfaces), times the gloss fade above. Only lit, physically based
 * materials reflect; Lambert and Phong get bounce light and AO but no reflections, nor does water:
 * its reflection probe shows the scene, and looked cleaner than half-resolution rays over its ripples.
 * weight -1 marks what is not a lit, opaque surface (sky, sprites, lines, glows, and see-through
 * things such as window glass): it neither gives off bounce light (the sky dome is not a wall) nor
 * gets bounce light, AO or reflections; it stays as drawn, as at high. Glass had taken the GI and
 * the mirror rays of an opaque surface (its metalness made it a mirror, its tint a flat blue pane).
 * What writes no depth (smoke and dust puffs, decals, glows) writes nothing here at all, alpha 0 in
 * a target that blends like the material: the surface behind keeps its own values (as the normals
 * do), so a puff's square does not lose the AO, bounce light and reflections behind it.
 * High draws the same outputs as ultra (and leaves weight, roughness and base color unused): the
 * scene's materials then have one set of shaders for both, and switching between them compiles none.
 * Photoreal scans (splat.js) give their own outputs from their depth-only draw (material.splatMRT):
 * the motion of each splat's center, a normal facing the camera and the weight -2 (as -1, and at
 * high no AO either: their light and shadows are baked in).
 */
const LIT = ['isMeshStandardMaterial', 'isMeshStandardNodeMaterial', 'isMeshLambertMaterial', 'isMeshLambertNodeMaterial', 'isMeshPhongMaterial', 'isMeshPhongNodeMaterial', 'isMeshToonMaterial', 'isMeshToonNodeMaterial'];
const sceneVelocity = Fn((builder) => {
  const m = builder.material;
  if (m?.splatMRT) return m.splatMRT.velocity;
  if (m?.transparent === true && m.depthWrite === false) return vec4(0);
  if (m?.transparent === true || !LIT.some((k) => m?.[k])) return vec4(velocity, -1, 1);
  if (!(m.isMeshStandardMaterial || m.isMeshStandardNodeMaterial) || m.envMap || m.envNode || m.waterEdge) return vec4(velocity, 0, 1);
  const cosV = dot(normalView, positionViewDirection).clamp(1e-4, 1);
  const brdf = EnvironmentBRDF({ dotNV: cosV, specularColor: specularColorBlended, specularF90, roughness });
  const gloss = (r) => smoothstep(ULTRA.glossFrom, ULTRA.glossTo, r).oneMinus();
  if (m.useClearcoat) {
    // A clear coat (car paint): its sharp layer mirrors the street over a rougher base. The rays go
    // out at the coat's roughness, with the coat's reflectance (a dielectric, 4% head-on) added.
    const coat = EnvironmentBRDF({ dotNV: cosV, specularColor: vec3(0.04), specularF90: float(1), roughness: clearcoatRoughness });
    const weight = luminance(brdf).mul(gloss(roughness)).add(clearcoat.mul(luminance(coat)).mul(gloss(clearcoatRoughness)));
    return vec4(velocity, weight, min(roughness, clearcoatRoughness));
  }
  return vec4(velocity, luminance(brdf).mul(gloss(roughness)), roughness);
}, 'vec4');
/**
 * The base color target (ultra's bounce light, the probe lighting at high and ultra): as the velocity
 * target, untouched by what writes no depth. Its alpha says how much light an opaque surface gives
 * off itself (1 / (1 + emitted luminance): 1 for none): lit windows, shop interiors, signs and car
 * lights keep it whatever the light around them does (gi.js).
 */
const sceneBaseColor = Fn((builder) => {
  const m = builder.material;
  if (m?.splatMRT) return m.splatMRT.diffuseColor;
  if (m?.transparent === true && m.depthWrite === false) return vec4(0);
  if (m?.transparent === true) return vec4(diffuseColor.rgb, 1);
  return vec4(diffuseColor.rgb, float(1).div(luminance(emissive).max(0).add(1)));
}, 'vec4');
// The normals the effects read (AO, GI, reflections) are the surfaces': what writes no depth
// (smoke and dust puffs, decals, glows, fireballs) leaves the normal behind it as it was. Its
// normal output is zero with zero alpha, and that output blends like the material does (an
// unblended output would take the whole quad of a puff as a surface: a light square behind it).
const surfaceNormal = Fn((builder) => {
  const m = builder.material;
  if (m?.splatMRT) return m.splatMRT.normal;
  return m?.transparent === true && m.depthWrite === false ? vec4(0) : vec4(packNormalToRGB(normalView), 1);
}, 'vec4');

export class PostGPU {
  /** gi: the probe lighting (gi.js) when the page has it (high and ultra take it in, in their composite). */
  constructor(renderer, scene, camera, { gi = null } = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.gi = gi;
    const saved = localStorage.getItem(KEY) ?? localStorage.getItem('world.quality');
    this.quality = QUALITIES.includes(saved) ? saved : 'high';
    this.glow = true;
    this.passes = {}; // the scene passes: low, medium, temporal (high and ultra share it)
    this.chains = new Map(); // `${quality}|${glow}` -> chain
    this.chain = null; // the chain on screen
    this.next = null; // the chain being prepared
    this.dynScale = 1; // dynamic resolution's render scale (perf.js setRenderScale)
    this.UPSCALE = UPSCALE; // (the console and tests can try other scales: __world.post.UPSCALE.high = 1)
    this.sharpenTaau = SHARPEN_TAAU;
    this.meters = new Map(); // meter source texture -> its material
    this.onShown = null; // (quality) => {}: a level is on screen (main.js: shadows, probe, button)
    compiler.setRenderer(renderer);
    this.#show(this.#chainFor(this.#wanted()));
  }

  /** The level on screen (while a new one is prepared, the old one). */
  get shown() {
    return this.chain?.quality ?? this.quality;
  }

  /** Whether a level is being prepared (compiled in the background) to take over. */
  get preparing() {
    return !!this.next;
  }

  /** The current effect nodes (null when the level has none), like Post's passes. */
  get ao() {
    return this.chain?.ao ?? null;
  }

  get bloom() {
    return this.chain?.bloom ?? null;
  }

  /** Whether the render scale is the scene pass's (high and ultra: upscaled) rather than the canvas's. */
  get upscales() {
    return this.chain?.mode === 'up';
  }

  /** The share of the screen's pixels per side the scene is drawn at now. */
  get renderScale() {
    return (upscale(this.shown) || 1) * this.dynScale;
  }

  apply() {
    localStorage.setItem(KEY, this.quality);
    if (this.quality !== 'ultra') localStorage.setItem('world.quality', this.quality);
  }

  cycle() {
    this.quality = QUALITIES[(QUALITIES.indexOf(this.quality) + 1) % QUALITIES.length];
    this.apply();
    return this.quality;
  }

  /** Drops every built chain (after a LUT is set: realism.setLut), rebuilt as they are used. */
  rebuild() {
    for (const c of this.chains.values()) if (c !== this.chain) this.#dispose(c);
    this.chains.clear();
    const was = this.chain;
    this.chain = null;
    this.next = null;
    this.#show(this.#chainFor(this.#wanted()));
    if (was) this.#dispose(was);
  }

  setSize() {
    // The pipeline's passes follow the renderer's drawing-buffer size by themselves.
  }

  /**
   * Dynamic resolution (perf.js): the share of the screen's pixels per side to render. At high and
   * ultra it scales the scene pass under the upscaler (the output stays at full resolution); at low
   * and medium the canvas (the browser stretches it; sharpened then).
   */
  setRenderScale(scale) {
    this.dynScale = Math.min(1, Math.max(0.25, scale));
  }

  render(night, glow = 1) {
    // The effects re-render once per node frame, which three advances from its own
    // requestAnimationFrame loop. When frames are driven by hand (__world.tick() in headless
    // tests, where rAF does not run), advance it here so every render is a fresh frame.
    const nodeFrame = this.renderer._nodes?.nodeFrame;
    if (nodeFrame && nodeFrame.frameId === this.frameId) nodeFrame.update();
    this.frameId = nodeFrame?.frameId;

    this.glow = glow > 0;
    this.#switch();
    const c = this.chain;
    this.#compileRest(c);
    this.#scale(c);
    realism.setClarity(this.clarity === false ? 0 : CLARITY[c.quality] ?? 0); // (post.clarity = false: off, for comparisons)
    // Day: only real hot spots glow (sun glints, emissive), never sunlit white clothes or walls.
    // Night: street lamps and lit windows glow.
    const b = c.bloom;
    if (b) {
      const k = Math.min(1, Math.max(0, night));
      b.strength.value = (BLOOM.day.strength + (BLOOM.night.strength - BLOOM.day.strength) * k) * glow;
      b.threshold.value = (BLOOM.day.threshold + (BLOOM.night.threshold - BLOOM.day.threshold) * k) / Math.max(0.05, this.renderer.toneMappingExposure);
    }
    if (c.gi) {
      // With the probe lighting on (gi.js: world-space sky visibility and bounce light), the
      // screen-space pass keeps to what is near: contact shadows and the bounce between things a
      // few meters apart, at a share of its strength (no light counted twice).
      const probes = this.gi?.u.strength.value ?? 0;
      c.gi.giIntensity.value = (BOUNCE_DAY + (BOUNCE_NIGHT - BOUNCE_DAY) * night) * (1 - (1 - PROBE_BOUNCE) * probes);
      if (!this.renderer.backend?.isWebGLBackend) c.gi.radius.value = 16 + (PROBE_RADIUS - 16) * probes;
      ULTRA.bounceMax.value = BOUNCE_MAX_DAY + (BOUNCE_MAX_NIGHT - BOUNCE_MAX_DAY) * night;
    }
    // The pipeline turns tone mapping off while it draws and back on after; should the frame throw
    // (main.js carries on with the next), it is back on all the same.
    const R = this.renderer, toneMapping = R.toneMapping, colorSpace = R.outputColorSpace;
    try {
      c.pipeline.render();
    } finally {
      R.toneMapping = toneMapping;
      R.outputColorSpace = colorSpace;
    }
    this.#meter();
  }

  // ---- switching ---------------------------------------------------------------------------------

  #wanted() {
    return `${this.quality}|${this.glow}`;
  }

  /** Shows the wanted chain once it is ready; prepares it in the background until then. */
  #switch() {
    const key = this.#wanted();
    if (this.chain?.key === key) {
      this.next = null;
      return;
    }
    const c = this.#chainFor(key);
    if (this.next !== c) {
      this.next = c;
      // Shaders were made since this level was last on screen: what they draw may be new to it.
      if (c.ready && this.#programs() > c.programs) c.ready = false;
      this.#prepare(c);
    }
    // Its scene compiled: its own passes next (effects, composite), drawn off screen until all their
    // pipelines are made, then it takes over.
    if (!c.ready && c.compiled && (this.warmUp === false || this.#warm(c))) c.ready = true;
    if (c.ready) this.#show(c);
  }

  /**
   * A level's own passes (its effects, its composite, its anti-aliasing) made ready in the
   * background: the chain is drawn once a frame before the one on screen, with every pipeline it
   * needs created asynchronously and nothing drawn that lacks one; the scene is not drawn again for
   * it (its scene pass is skipped). True once none is missing. Each of those pipelines had been made
   * the frame the level first showed, all at once: the first switch to ultra froze the screen for up
   * to a second or more (its reflections and bounce light), to high a few hundred ms.
   */
  #warm(c) {
    const R = this.renderer, pipes = R._pipelines, backend = R.backend;
    if (!pipes?.getForRender || !backend?.draw || !backend.get || backend.isWebGLBackend) return true;
    const pending = (c.warmPending ??= new Set());
    if (pending.size) return false; // the last ones are still being made
    const made = [];
    const get = pipes.getForRender, draw = backend.draw;
    const p = c.pass, own = Object.prototype.hasOwnProperty.call(p, 'updateBefore');
    pipes.getForRender = function (ro, promises = null) {
      return get.call(this, ro, promises ?? made);
    };
    backend.draw = function (ro, info) {
      if (!this.get(ro.pipeline)?.pipeline) return; // not made yet
      return draw.call(this, ro, info);
    };
    // Sized as when it draws (what reads its depth copies it whole), not drawn; false: the frame's
    // own scene pass still draws it, if it shares it.
    p.updateBefore = () => {
      R.getDrawingBufferSize(_size);
      p.setSize(_size.width, _size.height);
      return false;
    };
    const tm = R.toneMapping, cs = R.outputColorSpace, target = R.getRenderTarget(), mrt = R.getMRT();
    try {
      c.pipeline.render();
    } catch (err) {
      console.warn('[post] preparing a level failed; it shows when ready all the same:', err);
      made.length = 0;
      c.warmFailed = true;
    } finally {
      pipes.getForRender = get;
      backend.draw = draw;
      if (own) p.updateBefore = PassNode.prototype.updateBefore;
      else delete p.updateBefore;
      R.toneMapping = tm;
      R.outputColorSpace = cs;
      R.setRenderTarget(target);
      R.setMRT(mrt);
    }
    for (const pr of made) {
      pending.add(pr);
      pr.finally(() => pending.delete(pr));
    }
    c.warmFrames = (c.warmFrames ?? 0) + 1;
    return c.warmFailed || (made.length === 0 && c.warmFrames > 1);
  }

  /**
   * The level on screen compiled in full once, in the background, a while after the world is in
   * (ALL_AFTER frames, and again when a world much bigger than then arrived): what the first frames
   * left out (behind the camera, hidden pieces) is then ready before it is first seen.
   */
  #compileRest(c) {
    this.frames = (this.frames ?? 0) + 1;
    // New lights (a city's lamps come in a while after load): every lit shader is made anew for them,
    // the hidden warm-up stand-ins of destruction (destruction.js keep) too: once more in full then.
    // (A shader holds which lights there are: their ids and whether they cast shadows. A change while
    // a full compile runs is taken up once it is done.)
    if (this.frames % 120 === 0) {
      let sig = '';
      this.scene.traverseVisible((o) => {
        if (o.isLight) sig += `${o.id}${o.castShadow ? 's' : ''},`;
      });
      if (this.lightSig != null && sig !== this.lightSig) this.lightsChanged = true;
      this.lightSig = sig;
    }
    if (this.lightsChanged && c && c.allAt !== Infinity) {
      this.lightsChanged = false;
      c.allAt = null;
    }
    if (this.frames < ALL_AFTER || this.preparing || compiler.busy() || !c?.pass?.renderTarget) return;
    if (c.allAt != null && this.#programs() < c.allAt * 1.25 + 20) return;
    c.allAt = Infinity; // (running; the count it leaves is taken when it is done)
    const p = c.pass;
    compiler.compile(this.scene, this.camera, { target: p.renderTarget, mrt: p.getMRT(), all: true }).then(() => (c.allAt = this.#programs()));
  }

  #programs() {
    return this.renderer.info?.memory?.programs ?? 0;
  }

  #chainFor(key) {
    let c = this.chains.get(key);
    if (!c) {
      const [quality, glow] = key.split('|');
      c = this.#make(quality, glow === 'true');
      this.chains.set(key, c);
    }
    return c;
  }

  /**
   * Compiles the scene's materials for the chain's scene pass in the background (compile-queue.js),
   * then marks the chain ready. Again when the level comes back after new shaders were made
   * (#switch): what was added to the world meanwhile is compiled then, the rest is found in the caches.
   */
  #prepare(c) {
    if (c.ready || c.compiling) return;
    c.compiling = true;
    c.compiled = false;
    const R = this.renderer, p = c.pass;
    const rt = p.renderTarget;
    // The target as the pass sets it up when it draws (PassNode.setup / updateBefore), so the
    // pipelines compiled are the ones it will use.
    rt.samples = p.options.samples ?? R.samples;
    rt.texture.type = R.getOutputBufferType();
    // Everything, not only what the camera sees now (compile-queue.js lifted()): what was out of view
    // or hidden had been compiled in the frame the level showed, all at once.
    compiler.compile(this.scene, this.camera, { target: rt, mrt: p.getMRT(), all: true }).then(() => {
      c.compiling = false;
      c.compiled = true; // then its own passes (#warm)
      c.warmFrames = 0;
    });
  }

  #show(c) {
    const was = this.chain;
    if (was && was !== c) was.programs = this.#programs(); // all it draws is compiled for it by now
    this.chain = c;
    this.next = null;
    c.ready = true; // the first chain compiles in its first frame, as the page loads
    compiler.setScenePass({ renderTarget: c.pass.renderTarget, mrt: c.pass.getMRT() });
    if (was && was !== c) this.#park(was);
    if (!was || was.quality !== c.quality) this.onShown?.(c.quality);
  }

  /** A chain no longer on screen gives its render targets back (1x1); its nodes size them again when used. */
  #park(c) {
    if (this.park === false) return;
    this.#shrink([...c.nodes, c.pass].filter((n) => n !== this.chain.pass));
  }

  /** The render targets of these nodes go to 1x1 (each node sizes its own again when it next draws). */
  #shrink(nodes) {
    if (this.park === false) return;
    const seen = new Set();
    const shrink = (rt) => {
      if (!rt?.isRenderTarget || seen.has(rt)) return;
      seen.add(rt);
      if (rt.width > 1 || rt.height > 1) rt.setSize(1, 1);
    };
    for (const n of nodes) {
      for (const v of Object.values(n)) {
        if (v?.isRenderTarget) shrink(v);
        else if (Array.isArray(v)) for (const x of v) shrink(x);
      }
    }
  }

  #dispose(c) {
    for (const n of c.nodes) n.dispose?.();
    for (const p of new Set([c.pipeline, c.native?.pipeline, c.up?.pipeline])) p?.dispose();
  }

  /** The render scale for the chain on screen: the scene pass and its effects, or the canvas. */
  #scale(c) {
    const R = this.renderer;
    const full = Math.min(devicePixelRatio, 2);
    const up = upscale(c.quality);
    const scale = up ? up * this.dynScale : this.dynScale;
    const ratio = up ? full : full * this.dynScale;
    if (Math.abs(R.getPixelRatio() - ratio) > 1e-6) R.setPixelRatio(ratio);
    if (up) {
      // Full resolution: TRAA; below it: the upscaler (#make). Both keep their history targets once
      // made (freed and made again, every change of the render scale cost a frame spike).
      const mode = scale < 0.999 ? 'up' : 'native';
      if (c.mode !== mode) {
        if (mode === 'up') c.up ??= c.makeUp();
        c.pipeline = (mode === 'up' ? c.up : c.native).pipeline;
        c.mode = mode;
      }
      if (c.pass.getResolutionScale() !== scale) c.pass.setResolutionScale(scale);
      if (c.beauty.getResolutionScale() !== scale) c.beauty.setResolutionScale(scale);
      // Effects at a share of the scene pass's resolution follow it (render targets: setResolutionScale).
      for (const [node, base] of c.scaled) {
        if (!node.setResolutionScale) node.resolutionScale = base * scale;
        else if (node.getResolutionScale() !== base * scale) node.setResolutionScale(base * scale);
      }
      c.bloom?.setResolutionScale(0.5 * scale);
      // TRAA at full resolution: the light sharpen it always had; the upscaler: more, as the scale drops.
      SHARPEN.value = mode === 'native' ? sharpenFor(1) : Math.min(1, this.sharpenTaau + Math.max(0, sharpenFor(scale) - 0.35));
    } else {
      SHARPEN.value = this.dynScale < 0.99 ? sharpenFor(this.dynScale) : 0;
    }
  }

  // ---- building ----------------------------------------------------------------------------------

  /** The scene pass of a kind: low (plain), medium (4x multisampled), temporal (high and ultra). */
  #pass(kind) {
    if (this.passes[kind]) return this.passes[kind];
    const { scene, camera } = this;
    if (kind !== 'temporal') return (this.passes[kind] = pass(scene, camera, { samples: kind === 'medium' ? 4 : 0 }));
    // One scene pass writes color, normals, motion vectors (with reflectance and roughness in z and
    // w) and the base color; AO, GI and reflections are computed from those. Four attachments at
    // most: WebGPU devices get 32 bytes per pixel for all of them by default, and count 8 for each of
    // these formats (RGBA half float, and RGBA 8-bit too).
    const p = pass(scene, camera);
    const targets = mrt({ output, normal: surfaceNormal(), velocity: sceneVelocity(), diffuseColor: sceneBaseColor() });
    targets.setBlendMode('normal', new BlendMode(THREE.MaterialBlending));
    targets.setBlendMode('velocity', new BlendMode(THREE.MaterialBlending));
    targets.setBlendMode('diffuseColor', new BlendMode(THREE.MaterialBlending));
    p.setMRT(targets);
    for (const name of ['output', 'normal', 'velocity', 'diffuseColor']) p.getTexture(name);
    p.getTexture('normal').type = THREE.UnsignedByteType;
    p.getTexture('diffuseColor').type = THREE.UnsignedByteType;
    return (this.passes.temporal = p);
  }

  /** Builds a level's chain of effects (nothing is compiled yet). */
  #make(quality, glow) {
    const { scene, camera } = this;
    const c = { key: `${quality}|${glow}`, quality, glow, pipeline: new RenderPipeline(this.renderer), nodes: [], scaled: [], pass: null, beauty: null, bloom: null, ao: null, ssr: null, gi: null, giFilter: null, parts: null, meterSource: null, ready: false, compiling: false };
    const keep = (n) => (c.nodes.push(n), n);
    const addBloom = (color) => {
      if (!glow) return color;
      c.bloom = keep(bloom(color, BLOOM.day.strength, BLOOM.radius, BLOOM.day.threshold));
      return color.add(c.bloom);
    };

    if (quality === 'low' || quality === 'medium') {
      const p = (c.pass = this.#pass(quality));
      c.meterSource = p.getTexture('output');
      // Sharpened only while dynamic resolution lowers the scale (SHARPEN is 0 otherwise).
      const color = realism.sharpenNode(p.getTextureNode('output'), SHARPEN);
      if (quality === 'medium') {
        this.#output(c, addBloom(color));
        return c;
      }
      // Low: the grade, tone mapping, finish and dither into a target, then FXAA on the finished
      // picture (it works on display colors). That picture is what the screen gets (0-1, sRGB), so an
      // 8-bit target holds it (half the memory traffic of half floats), dithered as it is written,
      // as the screen is at the other levels (FXAA leaves flat gradients as they are).
      const R = this.renderer;
      const finished = keep(rtt(dither(realism.finishNode(renderOutput(realism.gradeNode(color), R.toneMapping, R.outputColorSpace))), null, null, { type: THREE.UnsignedByteType }));
      c.pipeline.outputColorTransform = false;
      c.pipeline.outputNode = fxaa(finished);
      c.pipeline.needsUpdate = true;
      return c;
    }

    const ultra = quality === 'ultra';
    const scenePass = (c.pass = this.#pass('temporal'));
    const color = scenePass.getTextureNode('output');
    c.meterSource = scenePass.getTexture('output');
    const depth = scenePass.getTextureNode('depth');
    const motion = scenePass.getTextureNode('velocity');
    const normalTex = scenePass.getTextureNode('normal');
    const normal = sample((uv) => unpackRGBToNormal(normalTex.sample(uv).rgb));

    // The probe lighting (gi.js) where the page has it: the fill light it takes away in the shade and
    // the bounce light it adds, on lit, opaque surfaces (from depth, normals and base color).
    let probe = null;
    if (this.gi) {
      const toWorld = uniform(camera.matrixWorld);
      const vp = getViewPosition(uv(), depth.r, uniform(camera.projectionMatrixInverse));
      const P = toWorld.mul(vec4(vp, 1)).xyz;
      const N = toWorld.mul(vec4(unpackRGBToNormal(normalTex.rgb), 0)).xyz.normalize();
      const baseTex = scenePass.getTextureNode('diffuseColor');
      const glow = float(1).div(baseTex.a.max(1 / 255)).sub(1);
      // Glossy surfaces (glass, polished metal, wet streets: roughness in the motion target's w) show
      // mostly what they reflect, which the probes leave alone: they keep their look.
      const rough = smoothstep(0.22, 0.45, motion.w);
      probe = (rgb) => rgb.add(this.gi.screenNode(P, N, baseTex.rgb, rgb, glow, motion.z.greaterThanEqual(0)).mul(rough)).max(0);
    }
    const withProbe = (rgb) => (probe ? probe(rgb) : rgb);

    let lit;
    if (!ultra) {
      const ao = (c.ao = keep(gtao(depth, normal, camera)));
      // Half the scene pass's resolution per side (c.scaled: follows the render scale): a quarter of
      // the cost, and with the temporal filter and the upscaler the soft AO looks the same.
      Object.assign(ao, { useTemporalFiltering: true, resolutionScale: 0.5 });
      c.scaled.push([ao, 0.5]);
      ao.radius.value = 0.9;
      ao.distanceExponent.value = 1.6;
      ao.thickness.value = 1.2;
      ao.scale.value = 1;
      ao.samples.value = 16;
      ao.distanceFallOff.value = 1;
      const occlusion = ao.getTextureNode().r;
      // Photoreal scans (weight -2, splat.js) stay as drawn: their shading is baked in.
      lit = motion.z.lessThan(-1.5).select(color.rgb, withProbe(color.rgb).mul(mix(float(1), occlusion, AO_BLEND)));
    } else {
      // Bounce light and AO in one pass (half resolution), then filtered over time and across
      // surfaces (BounceFilter), then the upscaler. The radius is in screen terms (16: about a third
      // of the screen's half-width), so sunlit facades and awnings reach the sidewalk and the shaded
      // walls across the street; at 6 only corners and window recesses picked any up. Strength:
      // BOUNCE_DAY / BOUNCE_NIGHT, in render(). Only lit, opaque surfaces give off bounce light (not
      // the sky dome, stars, sprites, glows or glass), and none brighter than ULTRA.bounceMax. The
      // light source is taken at half resolution too: the GI reads it there.
      const surface = (m) => m.z.greaterThanEqual(0);
      const bounceSource = keep(rtt(Fn(() => {
        const s = color.sample(uv());
        return surface(motion.sample(uv())).select(vec4(capLuminance(s.rgb, ULTRA.bounceMax), 1), vec4(0));
      })(), null, null, { resolutionScale: 0.5 }));
      c.scaled.push([bounceSource, 0.5]);
      const gi = (c.gi = c.ao = keep(ssgi(bounceSource, depth, normal, camera)));
      gi.resolutionScale = 0.5;
      c.scaled.push([gi, 0.5]);
      gi.sliceCount.value = 2;
      gi.stepCount.value = 8;
      // On the WebGL2 fallback a radius past ~6 at half resolution leaves bright single-pixel specks
      // on flat ground (WebGPU stays clean), so there bounce light reaches less far.
      gi.radius.value = this.renderer.backend?.isWebGLBackend ? 6 : 16;
      gi.thickness.value = 1.5;
      gi.aoIntensity.value = 1;
      gi.giIntensity.value = BOUNCE_DAY;
      const filtered = (c.giFilter = keep(new BounceFilter({ gi, depth, normal, motion, camera })));
      c.scaled.push([filtered, 0.5]);
      const occlusion = filtered.a;
      const bounce = filtered.rgb;
      const base = scenePass.getTextureNode('diffuseColor');

      // Reflections (post-ultra.js, half resolution): rays refined to where they meet the depth
      // buffer, the color read from a mip pyramid of the frame (capped at ULTRA.reflectMax), blurred
      // by roughness and by the distance to what is reflected. rgb: color, a: confidence.
      const reflectSource = keep(rtt(Fn(() => vec4(capLuminance(color.sample(uv()).rgb, ULTRA.reflectMax), 1))(), null, null, {
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
      }));
      c.scaled.push([reflectSource, 1]);
      const reflected = (c.ssr = keep(new Reflections({ depth, normal, motion, source: reflectSource, camera })));
      c.scaled.push([reflected, 0.5]);
      const weight = motion.z.max(0);
      const reflections = reflected.rgb.mul(weight);

      // Where a ray found something, its reflection replaces the environment's reflection that the
      // scene pass drew there, instead of adding to it (a street mirrors the buildings, not the sky
      // behind them). That reflection is looked up again here, as the material did: the local
      // probe blended with the sky's map (reflect-probe.js) in the reflected direction, bent toward
      // the normal and blurred by roughness, times the same weight the rays got, in the measure of
      // the rays' confidence. (The probe reads the sky's map through a uniform: nothing here needs
      // rebuilding when the sky's map arrives.)
      let own = color.rgb;
      const n = unpackRGBToNormal(normalTex.rgb);
      const vp = getViewPosition(uv(), depth.r, uniform(camera.projectionMatrixInverse));
      const v = vp.normalize().negate();
      const r = motion.w.min(1);
      const toWorld = uniform(camera.matrixWorld);
      const dir = toWorld.mul(vec4(v.negate().reflect(n).mix(n, r.mul(r).mul(r.mul(r))).normalize(), 0)).xyz;
      const P = toWorld.mul(vec4(vp, 1)).xyz;
      const env = envRadiance(dir, r, P) ?? (scene.environment ? pmremTexture(scene.environment, dir, r) : null);
      if (env) {
        const sky = env.mul(reference('environmentIntensity', 'float', scene));
        own = own.sub(sky.mul(reflected.a.mul(weight))).max(0);
      }

      // Bounce light, AO and reflections land on lit surfaces only; the sky and the like stay as drawn.
      own = withProbe(own);
      const bounced = base.rgb.mul(bounce);
      lit = surface(motion).select(own.mul(mix(float(1), occlusion, AO_BLEND)).add(bounced).add(reflections), color.rgb);
      c.parts = { color, own, bounced, reflections, occlusion }; // for debugging views
    }

    // The composite at the scene pass's resolution (c.beauty follows the render scale), then the
    // temporal anti-aliasing, then sharpened. Two ways, picked each frame by the render scale (#scale):
    // at full resolution TRAA (sharpest in motion: it keeps less history than the upscaler, and
    // corrects for sub-pixel motion, so walking does not smear the picture; TAAU there had blurred
    // everything while the camera moved, for no saving), and below it TAAU, which rebuilds the full
    // resolution (made when first needed).
    const composite = addBloom(vec4(lit, color.a));
    const beauty = (c.beauty = keep(rtt(composite, null, null, { resolutionScale: upscale(quality) })));
    const native = keep(traa(beauty, depth, motion, camera));
    this.#output(c, realism.sharpenNode(native.getTextureNode(), SHARPEN, depth));
    c.native = { pipeline: c.pipeline, aa: native };
    c.mode = 'native';
    c.makeUp = () => {
      const up = keep(taau(beauty, depth, motion, camera));
      // As much of the current frame as TRAA keeps (TAAU's default, 0.025, smeared moving shots),
      // and more of it sooner as things move.
      up.currentFrameWeight = TAAU_WEIGHT;
      up.maxVelocityLength = TAAU_VELOCITY;
      const pipeline = new RenderPipeline(this.renderer);
      this.#output(c, realism.sharpenNode(up.getTextureNode(), SHARPEN, depth), pipeline);
      return { pipeline, aa: up };
    };
    return c;
  }

  #output(c, node, pipeline = c.pipeline) {
    // Tone mapping and sRGB output by renderOutput() (with the renderer's settings, which the
    // pipeline passes on when it does not transform the output itself), then the dither.
    pipeline.outputColorTransform = false;
    pipeline.outputNode = dither(realism.finishNode(renderOutput(realism.gradeNode(node))));
    pipeline.needsUpdate = true;
  }

  // ---- auto exposure -----------------------------------------------------------------------------

  /** Auto exposure: meters the frame now and then, and hands the result to realism.js. */
  #meter() {
    const c = this.chain;
    if (!c?.meterSource || !realism.state.autoExposure) return realism.meter(null);
    if (this.metering || (this.meterFrame = (this.meterFrame ?? 0) + 1) % METER_EVERY) return;
    if (!this.meterTarget) {
      this.meterTarget = new RenderTarget(METER[0], METER[1], { type: THREE.FloatType, depthBuffer: false });
      this.meterQuad = new QuadMesh();
    }
    // One material per source (each scene pass), kept: switching levels compiles nothing here.
    let m = this.meters.get(c.meterSource);
    if (!m) {
      const src = c.meterSource;
      m = new NodeMaterial();
      m.name = 'Exposure meter';
      m.fragmentNode = Fn(() => {
        const p = uv();
        const l = log2(max(luminance(texture(src, p).rgb), 1e-4));
        const w = smoothstep(0.15, 0.7, length(p.sub(0.5))).oneMinus().mul(0.75).add(0.25);
        return vec4(l.mul(w), w, 0, 1);
      })();
      this.meters.set(src, m);
    }
    this.meterQuad.material = m;
    const R = this.renderer;
    const prev = R.getRenderTarget();
    R.setRenderTarget(this.meterTarget);
    this.meterQuad.render(R);
    R.setRenderTarget(prev);
    this.metering = true;
    R.readRenderTargetPixelsAsync(this.meterTarget, 0, 0, METER[0], METER[1])
      .then((px) => {
        let sl = 0, sw = 0;
        for (let i = 0; i < px.length; i += 4) (sl += px[i]), (sw += px[i + 1]);
        if (sw > 0 && Number.isFinite(sl)) realism.meter(2 ** (sl / sw));
      })
      .catch(() => {})
      .finally(() => (this.metering = false));
  }
}
