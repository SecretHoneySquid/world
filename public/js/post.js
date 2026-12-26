// Post-processing: ambient occlusion (soft contact shadows in corners and where walls meet
// the ground), bloom (glow around bright lights), multisampled anti-aliasing, the color grade of
// realism.js (white balance, saturation and contrast before the tone mapping; split toning and a
// vignette after it), and a dither at the very end. Exposure is set for the time of day (no auto
// exposure on this renderer).
// Quality: high = all, medium = AA + bloom + grade, low = the grade and a fast anti-aliasing (FXAA)
// on the finished picture, without multisampling, AO or bloom.
//
// Every level draws the scene into the same kind of target (linear colors, tone mapped afterwards),
// so the scene's shaders are the same at every level and switching (Q) compiles nothing. Low had
// drawn straight to the screen, which the classic renderer does with other shaders (tone mapping in
// every material): its first switch compiled them all, for seconds.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { glsl as look, GRADE_GLSL, FINISH_GLSL } from './realism.js';

export const QUALITIES = ['high', 'medium', 'low'];
const AO_SCALE = 0.5; // ambient occlusion resolution, per side

// Color grade, on the linear scene colors just before tone mapping (realism.js; post-gpu.js applies
// the same with nodes). The uniforms are realism.js's own, updated by env.js every frame.
const GradeShader = {
  name: 'GradeShader',
  uniforms: { tDiffuse: { value: null }, lookWb: look.wb, lookSat: look.sat, lookContrast: look.contrast },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    varying vec2 vUv;
    ${GRADE_GLSL}
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      gl_FragColor = vec4(lookGrade(c.rgb), c.a);
    }`,
};

// Dither, added at the end of the output pass, after tone mapping and sRGB encoding: the screen keeps
// 256 levels a channel, and slow dark gradients (a dim red wall fading away from a lamp, a night sky)
// showed as bands a level apart. Noise of about one level (triangular, from two interleaved gradient
// noise values) turns the bands into grain too fine to see. post-gpu.js does the same.
const DITHER = /* glsl */ `
      float ign0 = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      float ign1 = fract(52.9829189 * fract(dot(gl_FragCoord.xy + vec2(47.0, 17.0), vec2(0.06711056, 0.00583715))));
      gl_FragColor.rgb += (ign0 + ign1 - 1.0) / 255.0;
`;

// Fast approximate anti-aliasing at low (on the finished sRGB picture): the short form of FXAA, nine
// reads along the edge direction, no loops (three's FXAAShader searches the edge in a loop, which
// Windows' shader compiler warned about on every load: gradients in a loop, a maybe-unset variable).
const FxaaShader = {
  name: 'FxaaLite',
  uniforms: { tDiffuse: { value: null }, resolution: { value: new THREE.Vector2(1 / 1024, 1 / 512) } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 resolution;
    varying vec2 vUv;
    void main() {
      vec3 L = vec3(0.299, 0.587, 0.114);
      vec4 m = texture2D(tDiffuse, vUv);
      float lNW = dot(texture2D(tDiffuse, vUv + vec2(-1.0, -1.0) * resolution).rgb, L);
      float lNE = dot(texture2D(tDiffuse, vUv + vec2(1.0, -1.0) * resolution).rgb, L);
      float lSW = dot(texture2D(tDiffuse, vUv + vec2(-1.0, 1.0) * resolution).rgb, L);
      float lSE = dot(texture2D(tDiffuse, vUv + vec2(1.0, 1.0) * resolution).rgb, L);
      float lM = dot(m.rgb, L);
      float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
      float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
      vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
      float reduce = max((lNW + lNE + lSW + lSE) * (0.25 / 8.0), 1.0 / 128.0);
      float rcpMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
      dir = clamp(dir * rcpMin, vec2(-8.0), vec2(8.0)) * resolution;
      vec3 a = 0.5 * (texture2D(tDiffuse, vUv - dir * (1.0 / 6.0)).rgb + texture2D(tDiffuse, vUv + dir * (1.0 / 6.0)).rgb);
      vec3 b = a * 0.5 + 0.25 * (texture2D(tDiffuse, vUv - dir * 0.5).rgb + texture2D(tDiffuse, vUv + dir * 0.5).rgb);
      float lB = dot(b, L);
      gl_FragColor = vec4((lB < lMin || lB > lMax) ? a : b, m.a);
    }`,
};

export class Post {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.quality = QUALITIES.includes(localStorage.getItem('world.quality')) ? localStorage.getItem('world.quality') : 'high';
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, target);
    this.composer.addPass(new RenderPass(scene, camera));
    this.ao = new GTAOPass(scene, camera, size.x, size.y);
    this.ao.updateGtaoMaterial({ radius: 0.9, distanceExponent: 1.6, thickness: 1.2, scale: 1, samples: 16, distanceFallOff: 1 });
    // The normals, the AO and its denoise at a fraction of the screen's pixels (the AO is soft and
    // only blended in at 0.55): most of the frame's GPU time at full size. The denoise radius is in
    // pixels, so it shrinks with them, covering the same part of the picture.
    this.aoScale = AO_SCALE;
    const sizeAo = this.ao.setSize.bind(this.ao);
    this.ao.setSize = (w, h) => sizeAo(Math.max(1, Math.round(w * this.aoScale)), Math.max(1, Math.round(h * this.aoScale)));
    this.ao.setSize(size.x, size.y);
    this.ao.updatePdMaterial({ radius: 8 * AO_SCALE });
    this.ao.blendIntensity = 0.55; // subtle contact shadows, not a dirty grey film
    this.composer.addPass(this.ao);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.25, 0.45, 1.15);
    this.composer.addPass(this.bloom);
    this.grade = new ShaderPass(GradeShader);
    // ShaderPass copies the uniforms: point them back at realism.js's, which env.js updates.
    Object.assign(this.grade.uniforms, { lookWb: look.wb, lookSat: look.sat, lookContrast: look.contrast });
    this.composer.addPass(this.grade);
    const out = new OutputPass();
    // After the tone mapping and sRGB encoding: realism.js's finish (split toning, vignette), then the dither.
    Object.assign(out.material.uniforms, { lookShadows: look.shadows, lookHighlights: look.highlights, lookVignette: look.vignette });
    out.material.fragmentShader = out.material.fragmentShader
      .replace('void main() {', `${FINISH_GLSL}\nvoid main() {`)
      .replace(/}\s*$/, `  gl_FragColor.rgb = lookFinish(gl_FragColor.rgb, vUv);\n${DITHER}}`);
    this.composer.addPass(out);
    // Low: FXAA on the finished (tone mapped, sRGB) picture instead of multisampling.
    this.fxaa = new ShaderPass(FxaaShader);
    this.composer.addPass(this.fxaa);
    this.#fxaaSize();
    this.apply();
  }

  apply() {
    const low = this.quality === 'low';
    this.ao.enabled = this.quality === 'high';
    this.bloom.enabled = !low;
    this.fxaa.enabled = low;
    // Multisampling only above low (a target's samples are fixed when it is made: freed, it is made
    // again at the next frame).
    const samples = low ? 0 : 4;
    for (const rt of [this.composer.renderTarget1, this.composer.renderTarget2]) {
      if (rt.samples === samples) continue;
      rt.samples = samples;
      rt.dispose();
    }
    localStorage.setItem('world.quality', this.quality);
  }

  #fxaaSize() {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.fxaa.material.uniforms.resolution.value.set(1 / Math.max(1, size.x), 1 / Math.max(1, size.y));
  }

  cycle() {
    this.quality = QUALITIES[(QUALITIES.indexOf(this.quality) + 1) % QUALITIES.length];
    this.apply();
    return this.quality;
  }

  setSize(w, h) {
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.#fxaaSize();
  }

  render(night, glow = 1) {
    // Day: only real hot spots glow (sun glints, emissive), never sunlit white clothes or walls.
    // Night: street lamps and lit windows glow. The threshold is in exposed terms (post-gpu.js BLOOM).
    const k = Math.min(1, Math.max(0, night));
    this.bloom.strength = (0.05 + 0.27 * k) * glow;
    this.bloom.threshold = (1.6 - 0.7 * k) / Math.max(0.05, this.renderer.toneMappingExposure);
    this.bloom.enabled = this.quality !== 'low' && glow > 0;
    this.composer.render();
  }
}
