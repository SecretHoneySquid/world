// The water surface as a TSL node material, for WebGPURenderer (loaded by water.js only when
// GPU.on). Same shading as the WebGL path in water.js, from the same uniform values:
// depth color and transparency, ripple layers, Fresnel, sun glint, shore foam, soft edge.
// Reflections come from the probe (material.envMap) through the node lighting's own IBL.

import * as THREE from 'three/webgpu';
import { uniform, texture, vec2, vec3, vec4, float, positionWorld, cameraPosition, cameraViewMatrix, mix, smoothstep, exp, sqrt, max, min, clamp, pow, dot, normalize, length, sin } from 'three/tsl';

export const cubeTarget = (size) => new THREE.CubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false });

/** Premultiplied output: reflections and glints are not dimmed by transparency. */
class WaterNodeMaterial extends THREE.MeshPhysicalNodeMaterial {
  setupOutput(builder, outputNode) {
    if (!this.waterAlpha) return super.setupOutput(builder, outputNode); // e.g. a bare clone
    const a = clamp(this.waterAlpha.mul(this.waterEdge), 0, 1);
    const rgb = min(outputNode.rgb, this.waterCap).mul(this.waterEdge);
    // Straight color for the fog, which premultiplyAlpha (premultipliedAlpha: true) undoes.
    return super.setupOutput(builder, vec4(rgb.div(max(a, 1e-4)), a));
  }
}

/** U: the uniform values from water.js ({ value } objects, mutated in place). q: 0 low, 1 medium, 2 high. */
export function waterMaterial(U, q) {
  const rect = uniform(U.uWRect.value);
  const origin = uniform(U.uWOrigin.value);
  const off0 = uniform(U.uWOff0.value), off1 = uniform(U.uWOff1.value), off2 = uniform(U.uWOff2.value), off3 = uniform(U.uWOff3.value);
  const params = uniform(U.uWParams.value); // waves, visibility, time, fade
  const foamU = uniform(U.uWFoam.value); // width, strength, cap
  const shallow = uniform(U.uWShallow.value), deep = uniform(U.uWDeep.value);
  const nTex = U.uWN.value;

  const P = positionWorld;
  const eye = cameraPosition.sub(P);
  const dist = length(eye);
  const V = eye.div(max(dist, 1e-3));
  const ds = texture(U.uWD.value, P.xz.sub(rect.xy).mul(rect.zw));
  const depth = ds.x, shore = ds.y;
  const waves = params.x;
  const wp = P.xz.sub(origin.xy);

  // Ripple layers (see LAYERS in water.js): slopes add up; small ones fade with distance.
  const layer = (L, th, off) => {
    const c = Math.cos(th), s = Math.sin(th);
    const u = vec2(wp.x.mul(c).sub(wp.y.mul(s)), wp.x.mul(s).add(wp.y.mul(c))).div(L).add(off);
    const t = texture(nTex, u).rg.mul(2).sub(1).mul(2);
    return vec2(t.x.mul(c).add(t.y.mul(s)), t.x.mul(-s).add(t.y.mul(c)));
  };
  const gust = q >= 1 ? smoothstep(0.3, 0.72, texture(nTex, wp.div(290).add(off2.zw)).b) : float(0.5);
  const fine = mix(0.45, 1.35, gust);
  let slope = layer(97, 0.2, off0.xy).mul(waves.mul(0.05).add(0.01));
  slope = slope.add(layer(31, -0.5, off0.zw).mul(waves.mul(0.065).add(0.013)));
  slope = slope.add(layer(9.7, 0.7, off1.xy).mul(waves.mul(0.05).add(0.016)).mul(fine).mul(smoothstep(250, 1200, dist).mul(-0.5).add(1)));
  if (q >= 1) slope = slope.add(layer(2.9, -0.9, off1.zw).mul(waves.mul(0.035).add(0.018)).mul(fine).mul(smoothstep(30, 160, dist).oneMinus()));
  if (q >= 2) slope = slope.add(layer(0.83, 1.3, off2.xy).mul(waves.mul(0.022).add(0.016)).mul(fine).mul(smoothstep(6, 45, dist).oneMinus()));
  slope = slope.mul(mix(0.45, 1, smoothstep(0, 4, shore))).mul(mix(0.35, 1, smoothstep(0.02, 0.3, V.y)));
  const nW = normalize(vec3(slope.x.negate(), 1, slope.y.negate()));

  // Fresnel and depth: the bed shows through shallow water, deep water is dark and opaque.
  const NV = clamp(dot(nW, V), 0, 1);
  const F = pow(NV.oneMinus(), 5).mul(0.98).add(0.02);
  const cosT = sqrt(NV.mul(NV).oneMinus().div(1.777).oneMinus());
  const d = max(depth, 0);
  const body = exp(d.mul(float(1).add(float(1).div(cosT))).div(params.y).negate()).oneMinus();
  const col = mix(shallow, deep, exp(d.div(params.y.mul(0.8)).negate()).oneMinus());
  let alpha = body.add(F.mul(body.oneMinus()));
  alpha = max(alpha, smoothstep(0, 0.5, depth).oneMinus().mul(0.3)); // wet sand at the waterline

  // Shore foam.
  const fw = foamU.x;
  const band = smoothstep(0, fw.mul(0.35), shore).oneMinus();
  let foam;
  if (q >= 1) {
    const n = texture(nTex, wp.mul(0.29).add(off3.xy)).b.mul(0.6).add(texture(nTex, wp.mul(0.071).sub(off3.xy.mul(0.3))).b.mul(0.4));
    const lines = pow(sin(shore.div(fw.mul(0.5)).add(params.z.mul(0.16)).mul(6.2832)).mul(0.5).add(0.5), 3)
      .mul(smoothstep(fw.mul(0.25), fw, shore).oneMinus())
      .mul(smoothstep(150, 450, dist).oneMinus());
    foam = smoothstep(0.5, 0.85, n.add(band.mul(0.35)).add(lines.mul(0.3))).mul(max(band, lines.mul(0.75)));
  } else foam = band.mul(0.35);
  foam = foam.mul(foamU.y).mul(smoothstep(0.02, 0.12, depth));

  const mat = new WaterNodeMaterial({ transparent: true, premultipliedAlpha: true, metalness: 0, ior: 1.333, specularIntensity: 1 });
  mat.colorNode = mix(col.mul(body), vec3(0.8), foam); // premultiplied body color
  mat.normalNode = cameraViewMatrix.mul(vec4(nW, 0)).xyz.normalize(); // view space
  mat.roughnessNode = float(0.055).add(waves.mul(0.035)).add(smoothstep(30, 900, dist).mul(0.13)).mul(mix(0.8, 1.15, gust));
  mat.metalnessNode = float(0);
  mat.waterAlpha = mix(alpha, 1, foam);
  mat.waterEdge = smoothstep(0, 0.22, depth).mul(params.w);
  mat.waterCap = foamU.z;
  return mat;
}
