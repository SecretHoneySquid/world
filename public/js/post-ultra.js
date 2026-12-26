// Ultra quality's screen-space reflections and its bounce-light filter (used by post-gpu.js).
//
// Reflections: three's SSRNode marched in steps of a few pixels and stopped at the first step past a
// surface, then box-blurred the half-resolution result in mip levels by roughness alone: saw-tooth
// edges on reflected light strips and walls, dashed thin lines, objects smeared into streaks (its
// depth tolerance was 1.2 m) and rough walls that mirrored like glass. Here, at half resolution:
//   1. rays are marched densest near the surface; the step where one goes behind a surface is
//      searched again in eighths for the first surface it really meets (a thin light strip on a
//      ceiling, not the ceiling behind it), and that crossing refined by bisection;
//   2. each hit reads the reflected color from a mip pyramid of the frame, at the size of the
//      reflection cone there (a sharp core and a wider glow, as a glossy lobe has), with a smooth
//      (cubic B-spline) filter: plain bilinear reads of the small mip levels showed their blocks;
//   3. the result is blurred across the reflecting surface (not across edges) by the same cone:
//      sharp where a thing touches a glossy floor, softer the farther it is and the rougher the
//      floor, and the edge of what the rays found is as soft as the reflection. Seen at a low
//      angle, a rough floor stretches reflections toward the viewer (lamps become streaks), so the
//      blur is narrower across that direction.
// Hits fade toward the screen edges, toward the far end of the rays and on grazing hits; where they
// fade, or the rays find nothing, the material's own reflection shows: the local probe around the
// camera (reflect-probe.js), so a street still mirrors buildings off screen, not the sky.
//
// Bounce filter: SSGI at half resolution with two slices of eight steps is noisy by design (three
// expects a denoiser), and TRAA alone left a grain of white and orange specks on every wall, worst
// near bright lights. The filter keeps a history of the bounce light and AO, reprojected with the
// motion vectors (a pixel whose depth no longer matches starts over), clamps it to the current
// neighborhood, averages up to 16 frames, and then blurs the result across the surface (not across
// edges: depth plane and normal tests), wider where the history is young. Where it has just begun
// (what comes into view as the camera turns) the AO and bounce light fade in over a few frames
// instead of showing one frame's dark blotches.

import * as THREE from 'three';
import { Node, NodeMaterial, QuadMesh, RenderTarget, RendererUtils, NodeUpdateType } from 'three/webgpu';
import {
  Fn, If, Loop, Break, float, int, vec2, vec3, vec4, ivec2, bool, uv, uniform, texture, passTexture, reference, property,
  outputStruct, context, getViewPosition, getScreenPosition, perspectiveDepthToViewZ, isBackgroundDepth,
  interleavedGradientNoise, screenCoordinate, textureSize, max, min, mix, dot, abs, exp, exp2, sqrt, cos, sin, log2,
  floor, clamp, smoothstep, normalize, reflect, luminance,
} from 'three/tsl';

const _quad = /*@__PURE__*/ new QuadMesh();
const _size = /*@__PURE__*/ new THREE.Vector2();
let _state;

const MAX_STEPS = 48; // ray-march steps per pixel at most
const SUBSTEPS = 8; // finer steps through the step that found a hit
const REFINE = 5; // bisection steps after those
const MAX_LOD = 7; // blurriest mip level a reflection reads
const MAX_BLUR = 12; // widest surface blur (pixels of the half-resolution targets)
const TAPS = 12; // surface blur samples

/**
 * Smooth read of mip level `level` (an integer) of a texture: a cubic B-spline over 4x4 texels in
 * four bilinear reads (GPU Gems 2, chapter 20).
 */
function bspline(tex, u, level, size) {
  const sz = max(floor(size.div(exp2(level))), vec2(1));
  const p = u.mul(sz).sub(0.5);
  const i = floor(p);
  const f = p.sub(i);
  const f2 = f.mul(f), f3 = f2.mul(f);
  const w0 = f.oneMinus().pow(3).div(6);
  const w1 = f3.mul(3).sub(f2.mul(6)).add(4).div(6);
  const w2 = f3.mul(-3).add(f2.mul(3)).add(f.mul(3)).add(1).div(6);
  const w3 = f3.div(6);
  const g0 = w0.add(w1), g1 = w2.add(w3);
  const a = i.sub(0.5).add(w1.div(g0)).div(sz);
  const b = i.add(1.5).add(w3.div(g1)).div(sz);
  const at = (x, y) => tex.sample(vec2(x, y)).level(level).rgb;
  return at(a.x, a.y).mul(g0.x.mul(g0.y))
    .add(at(b.x, a.y).mul(g1.x.mul(g0.y)))
    .add(at(a.x, b.y).mul(g0.x.mul(g1.y)))
    .add(at(b.x, b.y).mul(g1.x.mul(g1.y)));
}

/** A smooth read at a fractional mip level: two B-spline levels blended. */
function smoothLevel(tex, u, lod, size) {
  const l0 = floor(lod);
  return mix(bspline(tex, u, l0, size), bspline(tex, u, l0.add(1).min(MAX_LOD), size), lod.sub(l0));
}

/** Size of an effect's target for the renderer's current drawing buffer. */
function scaled(renderer, scale) {
  const s = renderer.getDrawingBufferSize(_size);
  return [Math.max(1, Math.round(s.width * scale)), Math.max(1, Math.round(s.height * scale))];
}

/**
 * Screen-space reflections. Output texture (half resolution): rgb = reflected color times its
 * confidence, a = confidence (0 where the rays found nothing). Multiply by the surface's
 * reflectance; where a < 1 the sky's reflection the material drew still shows.
 *   source     mip-mapped texture of the frame's colors (what is reflected)
 *   motion     the scene pass's velocity target: z = reflectance (0: skipped), w = roughness
 */
export class Reflections extends Node {
  static get type() {
    return 'Reflections';
  }

  constructor({ depth, normal, motion, source, camera, resolutionScale = 0.5 }) {
    super('vec4');
    this.updateBeforeType = NodeUpdateType.FRAME;
    this.depthNode = depth;
    this.normalNode = normal;
    this.motionNode = motion;
    this.sourceNode = source;
    this.camera = camera;
    this.resolutionScale = resolutionScale;
    /** How far a ray reaches (world units). A wet street mirrors the buildings across it and down
     * the road, 30 to 80 m along the ray (at 40, fading from 24, those were the probe's blurrier
     * copy). Longer rays cross more of the screen: 80 against 40 costs about 0.2 ms at 1080p, and
     * past it the probe takes over. */
    this.maxDistance = uniform(80);
    /** How thick a surface in the depth buffer counts (world units), plus 2% of its distance. */
    this.thickness = uniform(0.3);
    /** Reflection cone: tan of its half-angle per (roughness²); a little under the GGX lobe's
     * half width, which would leave a light strip on a floor of roughness 0.45 a faint haze. */
    this.spread = uniform(0.35);
    this.resolution = uniform(new THREE.Vector2(1, 1));
    this._frame = uniform(0);
    this._pxScale = uniform(1); // pixels per world unit at one unit's distance (full resolution)
    this._scale = uniform(resolutionScale); // the targets' pixels per full-resolution pixel (post-gpu.js scales them with the render scale)
    this._projection = uniform(camera.projectionMatrix);
    this._projectionInverse = uniform(camera.projectionMatrixInverse);
    this._near = reference('near', 'float', camera);
    this._far = reference('far', 'float', camera);
    const target = (type) => new RenderTarget(1, 1, { depthBuffer: false, type, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this._rays = target(THREE.FloatType); // rg = hit uv, b = distance, a = confidence (float: a half float holds a uv to about a pixel only)
    this._colors = target(THREE.HalfFloatType); // rgb = color * confidence, a = confidence
    this._out = new RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType });
    this._materials = ['march', 'color', 'blur'].map((name) => Object.assign(new NodeMaterial(), { name: `Reflections.${name}` }));
    this._texture = passTexture(this, this._out.texture);
  }

  getTextureNode() {
    return this._texture;
  }

  updateBefore(frame) {
    const { renderer } = frame;
    _state = RendererUtils.resetRendererState(renderer, _state);
    const [w, h] = scaled(renderer, this.resolutionScale);
    if (this._out.width !== w || this._out.height !== h) for (const t of [this._rays, this._colors, this._out]) t.setSize(w, h);
    this.resolution.value.set(w, h);
    this._frame.value = (this._frame.value + 1) % 1024;
    this._pxScale.value = renderer.getDrawingBufferSize(_size).height * 0.5 * this.camera.projectionMatrix.elements[5];
    this._scale.value = h / _size.height;
    renderer.setClearColor(0x000000, 0); // nothing found
    const targets = [this._rays, this._colors, this._out];
    for (let i = 0; i < 3; i++) {
      renderer.setRenderTarget(targets[i]);
      _quad.material = this._materials[i];
      _quad.name = this._materials[i].name;
      _quad.render(renderer);
    }
    RendererUtils.restoreRendererState(renderer, _state);
  }

  setup(builder) {
    const { depthNode, normalNode, motionNode, sourceNode } = this;
    const near = this._near, far = this._far;
    const depthSize = vec2(textureSize(depthNode));
    const res = this.resolution;
    const fullTexel = (u) => ivec2(u.mul(depthSize).min(depthSize.sub(1)));
    const depthAt = (u) => depthNode.load(fullTexel(u)).r;
    const viewZ = (d) => perspectiveDepthToViewZ(d, near, far);
    // A half-resolution pixel reads the full-resolution texel at its center.
    const surfaceUv = (u) => vec2(fullTexel(u)).add(0.5).div(depthSize);
    const rays = texture(this._rays.texture);
    const sourceSize = vec2(textureSize(sourceNode));
    const colors = texture(this._colors.texture);
    // Footprint of the reflection cone (in full-resolution pixels) for a ray of length `distance`
    // from a surface `eye` units away with roughness r.
    const conePx = (distance, eye, r) => distance.mul(r.mul(r).mul(this.spread)).mul(2).mul(this._pxScale).div(eye.add(distance));

    // 1. March. How far a ray point is behind the surface seen at its screen position is measured
    // along that surface's normal (in view depth, a ray just past a ceiling seen at a low angle is
    // metres "behind" it, and such hits were lost in bands).
    const march = Fn(() => {
      const out = vec4(0).toVar();
      const uv0 = surfaceUv(uv()).toVar();
      const d0 = depthAt(uv0).toVar();
      const weight = motionNode.load(fullTexel(uv0)).z;
      If(isBackgroundDepth(d0).not().and(weight.greaterThan(0.002)), () => {
        const P = getViewPosition(uv0, d0, this._projectionInverse).toVar();
        const N = normalNode.sample(uv0).xyz.normalize().toVar();
        const R = reflect(normalize(P), N).normalize().toVar();
        // The ray's far end, kept in front of the near plane.
        const end = P.add(R.mul(this.maxDistance)).toVar();
        If(end.z.greaterThan(near.negate()), () => {
          end.assign(P.add(R.mul(near.negate().sub(P.z).div(R.z.max(1e-5)).mul(0.98))));
        });
        const uv1 = getScreenPosition(end, this._projection).toVar();
        // Clip the screen-space segment to the screen. Along it, 1/z and (x/z, y/z) are linear.
        const dUV = uv1.sub(uv0).toVar();
        const tx = dUV.x.greaterThanEqual(0).select(float(1).sub(uv0.x), uv0.x).div(abs(dUV.x).max(1e-6));
        const ty = dUV.y.greaterThanEqual(0).select(float(1).sub(uv0.y), uv0.y).div(abs(dUV.y).max(1e-6));
        const sEnd = min(min(tx, ty), 1).toConst();
        uv1.assign(uv0.add(dUV.mul(sEnd)));
        const iz0 = float(1).div(P.z).toConst();
        const iz1 = mix(iz0, float(1).div(end.z), sEnd).toConst();
        const q0 = P.div(P.z).toConst();
        const q1 = mix(q0, end.div(end.z), sEnd).toConst();
        const px = uv1.sub(uv0).mul(res);
        const lenPx = max(abs(px.x), abs(px.y)).max(1).toConst();
        const steps = min(lenPx, float(MAX_STEPS)).toConst();
        // Each pixel starts its steps a fraction of a step along (interleaved gradient noise, turned
        // each frame): the stair-steps of a coarse march become fine noise that TRAA averages out.
        const jitter = interleavedGradientNoise(screenCoordinate.add(this._frame.mul(7.137))).toConst();
        const zAt = (s) => float(1).div(mix(iz0, iz1, s));
        const uvAt = (s) => mix(uv0, uv1, s);
        const pointAt = (s) => mix(q0, q1, s).mul(zAt(s));
        // How far the ray point at s is behind the surface seen there, along its normal (< 0: in
        // front). Grazing normals count at least a tenth, so a ray far behind a silhouette is not
        // taken for a hit.
        const behindAt = (s, d) => {
          const u = uvAt(s);
          const Ps = getViewPosition(u, d, this._projectionInverse);
          const facing = dot(normalize(Ps), normalNode.sample(u).xyz.normalize()).negate().max(0.1);
          return pointAt(s).length().sub(Ps.length()).mul(facing);
        };
        const epsilon = P.z.abs().mul(0.001).add(0.002).toConst(); // not the surface the ray starts from
        const found = bool(false).toVar();
        const hidden = bool(false).toVar(); // went behind something thicker than a surface
        const sLo = float(0).toVar();
        const sHi = float(0).toVar();
        // Steps grow with the square of the distance along the ray (dense near the surface, where
        // contact reflections are), and are never shorter than a pixel. A step that ends behind a
        // surface by less than the surface's thickness plus how far the step moved toward it
        // brackets a hit.
        Loop({ start: int(1), end: int(MAX_STEPS + 1) }, ({ i }) => {
          const k = float(i);
          If(k.greaterThan(steps), () => {
            Break();
          });
          const kj = k.sub(jitter);
          const t = kj.div(steps);
          const s = max(t.mul(t), kj.div(lenPx)).min(1).toVar();
          const d = depthAt(uvAt(s)).toVar();
          const behind = behindAt(s, d).toVar();
          const moved = pointAt(s).sub(pointAt(sLo)).length();
          If(isBackgroundDepth(d).not().and(behind.greaterThan(epsilon)).and(behind.lessThan(this.thickness.add(moved))), () => {
            found.assign(true);
            sHi.assign(s);
            Break();
          });
          hidden.assign(hidden.or(isBackgroundDepth(d).not().and(behind.greaterThan(this.thickness.add(moved)))));
          sLo.assign(s);
        });
        // The coarse step only brackets a crossing: the first finer step inside it that is behind a
        // surface by less than its thickness is the hit (none: the ray went behind something
        // thicker, a miss), and bisection finds where it crosses.
        const hit = bool(false).toVar();
        If(found, () => {
          const s0 = sLo.toConst();
          const s1 = sHi.toConst();
          const fine = pointAt(s1).sub(pointAt(s0)).length().div(SUBSTEPS).toConst();
          Loop(SUBSTEPS, ({ i }) => {
            const s = mix(s0, s1, float(i).add(1).div(SUBSTEPS)).toVar();
            const behind = behindAt(s, depthAt(uvAt(s))).toVar();
            If(behind.greaterThan(0).and(behind.lessThan(this.thickness.add(fine))), () => {
              hit.assign(true);
              sHi.assign(s);
              Break();
            });
            sLo.assign(s);
          });
        });
        If(hit, () => {
          Loop(REFINE, () => {
            const s = sLo.add(sHi).mul(0.5);
            If(viewZ(depthAt(uvAt(s))).greaterThan(zAt(s)), () => {
              sHi.assign(s);
            }).Else(() => {
              sLo.assign(s);
            });
          });
          const uvHit = uvAt(sHi).toVar();
          const dHit = depthAt(uvHit).toVar();
          const hitP = getViewPosition(uvHit, dHit, this._projectionInverse);
          const facing = dot(normalNode.sample(uvHit).xyz.normalize(), R).negate();
          const distance = hitP.sub(P).length().toVar();
          const edge = min(min(uvHit.x, uvHit.y), min(float(1).sub(uvHit.x), float(1).sub(uvHit.y)));
          const confidence = smoothstep(0, 0.1, edge)
            .mul(smoothstep(0.75, 1, distance.div(this.maxDistance)).oneMinus())
            .mul(smoothstep(0, 0.1, facing))
            .mul(behindAt(sHi, dHit).lessThan(this.thickness.mul(1.5)).select(1, 0))
            .mul(isBackgroundDepth(dHit).select(0, 1));
          out.assign(vec4(uvHit, distance, confidence));
        });
        // No hit, but the ray passed behind something (the reflected surface is hidden on screen,
        // e.g. behind a small thing close to the camera): unknown, filled in by the blur from the
        // rays around it, instead of a dark hole the shape of that thing.
        If(hit.not().and(hidden), () => {
          out.assign(vec4(0, 0, 0, -1));
        });
      });
      return out;
    });

    // How much a reflection here is squeezed across the viewing direction (1: not at all, seen
    // head-on; down to 0.4 at grazing angles).
    const squeeze = (P, N) => dot(N, normalize(P).negate()).clamp(0.4, 1);

    // 2. Color: the reflected color at the hit, prefiltered to half the cone's narrow width (the
    // blur does the rest), as a sharp core plus a glow two levels wider.
    const color = Fn(() => {
      const ray = rays.sample(uv()).toVar();
      const out = vec4(0, 0, 0, min(ray.w, 0)).toVar(); // a = -1: unknown
      If(ray.w.greaterThan(0), () => {
        const uv0 = surfaceUv(uv());
        const P = getViewPosition(uv0, depthAt(uv0), this._projectionInverse);
        const r = motionNode.load(fullTexel(uv0)).w.min(1);
        const narrow = conePx(ray.z, P.length(), r).mul(squeeze(P, normalNode.sample(uv0).xyz.normalize()));
        const lod = log2(narrow.mul(0.5).max(1)).min(MAX_LOD - 2).toVar();
        const c = smoothLevel(sourceNode, ray.xy, lod, sourceSize).add(smoothLevel(sourceNode, ray.xy, lod.add(2), sourceSize)).mul(0.5);
        out.assign(vec4(c.mul(ray.w), ray.w));
      });
      return out;
    });

    // 3. Blur across the reflecting surface by the cone's footprint (a pixel whose ray found nothing
    // takes the footprint of a 4 m ray, so the edge of a reflection is soft too; an unknown one at
    // least 6 pixels, to be filled in from the known samples around it; to a known pixel an unknown
    // sample is a miss). Samples count if they reflect at all and lie on this pixel's surface
    // (plane distance and normal).
    const blur = Fn(() => {
      const center = colors.sample(uv()).toVar();
      const known = center.a.greaterThanEqual(0).select(1, 0).toVar();
      const out = center.mul(known).toVar();
      const uv0 = surfaceUv(uv()).toVar();
      const m = motionNode.load(fullTexel(uv0)).toVar();
      const d0 = depthAt(uv0);
      If(m.z.greaterThan(0.002).and(isBackgroundDepth(d0).not()), () => {
        const P = getViewPosition(uv0, d0, this._projectionInverse).toVar();
        const N = normalNode.sample(uv0).xyz.normalize().toVar();
        const ray = rays.sample(uv());
        const distance = ray.w.greaterThan(0).select(ray.z, float(4));
        const radius = conePx(distance, P.length(), m.w.min(1)).mul(0.5).mul(this._scale).min(MAX_BLUR).max(known.oneMinus().mul(6)).toVar();
        If(radius.greaterThan(0.75), () => {
          const turn = interleavedGradientNoise(screenCoordinate.add(this._frame.mul(5.588238))).mul(6.2831853).toVar();
          const tolerance = P.z.abs().mul(0.02).add(0.03);
          // The long axis: the surface normal's direction on screen; the short one across it.
          const along = getScreenPosition(P.add(N.mul(P.z.abs().mul(0.05))), this._projection).sub(uv0).mul(res).toVar();
          const axis = along.div(along.length().max(1e-6)).toVar();
          const across = vec2(axis.y.negate(), axis.x).mul(squeeze(P, N)).toVar();
          const sum = center.mul(known).toVar();
          const total = known.add(1e-4).toVar();
          for (let k = 0; k < TAPS; k++) {
            const a = turn.add(k * 2.39996323);
            const disk = vec2(cos(a), sin(a)).mul(radius.mul(Math.sqrt((k + 0.5) / TAPS)));
            const u = uv().add(axis.mul(disk.y).add(across.mul(disk.x)).div(res));
            const us = surfaceUv(u);
            const plane = dot(getViewPosition(us, depthAt(us), this._projectionInverse).sub(P), N).div(tolerance);
            const tap = colors.sample(u).toVar();
            const w = exp(plane.mul(plane).negate())
              .mul(max(dot(N, normalNode.sample(us).xyz.normalize()), 0).pow(8))
              .mul(motionNode.load(fullTexel(us)).z.greaterThan(0.002).and(tap.a.greaterThanEqual(0).or(known.greaterThan(0))).select(1, 0));
            sum.addAssign(tap.max(0).mul(w));
            total.addAssign(w);
          }
          out.assign(sum.div(total));
        });
      });
      return out;
    });

    const nodes = [march, color, blur];
    this._materials.forEach((m, i) => {
      m.contextNode = context(builder.getSharedContext());
      m.fragmentNode = nodes[i]();
      m.needsUpdate = true;
    });
    return this._texture;
  }

  dispose() {
    super.dispose();
    for (const t of [this._rays, this._colors, this._out]) t.dispose();
    for (const m of this._materials) m.dispose();
  }
}

/**
 * Temporal and spatial filter for SSGINode's bounce light and AO. Output texture (the GI's half
 * resolution): rgb = bounce light, a = AO.
 */
export class BounceFilter extends Node {
  static get type() {
    return 'BounceFilter';
  }

  constructor({ gi, depth, normal, motion, camera, resolutionScale = 0.5 }) {
    super('vec4');
    this.updateBeforeType = NodeUpdateType.FRAME;
    this.giNode = gi.getGINode();
    this.aoNode = gi.getAONode();
    this.depthNode = depth;
    this.normalNode = normal;
    this.motionNode = motion;
    this.camera = camera;
    this.resolutionScale = resolutionScale;
    /** Frames averaged at most while the history holds. */
    this.maxFrames = uniform(16);
    /** Blur radius in pixels of the filter's resolution (wider while a pixel's history is short). */
    this.radius = uniform(3);
    this.resolution = uniform(new THREE.Vector2(1, 1));
    this._frame = uniform(0);
    this._reset = uniform(1);
    this._cameraWorld = uniform(new THREE.Matrix4());
    this._previousView = uniform(new THREE.Matrix4());
    this._projection = uniform(camera.projectionMatrix);
    this._projectionInverse = uniform(camera.projectionMatrixInverse);
    const target = (count) => new RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType, count });
    this._now = target(2); // [0] bounce rgb + AO, [1] r = view z (0: sky), g = frames in the history
    this._history = target(2);
    this._out = target(1);
    this._temporal = new NodeMaterial();
    this._temporal.name = 'BounceFilter.temporal';
    this._spatial = new NodeMaterial();
    this._spatial.name = 'BounceFilter.spatial';
    this._texture = passTexture(this, this._out.texture);
  }

  getTextureNode() {
    return this._texture;
  }

  updateBefore(frame) {
    const { renderer } = frame;
    _state = RendererUtils.resetRendererState(renderer, _state);
    const [w, h] = scaled(renderer, this.resolutionScale);
    if (this._out.width !== w || this._out.height !== h) {
      for (const t of [this._now, this._history, this._out]) t.setSize(w, h);
      this._reset.value = 1;
    }
    this.resolution.value.set(w, h);
    this._frame.value = (this._frame.value + 1) % 1024;
    this._cameraWorld.value.copy(this.camera.matrixWorld);

    renderer.setRenderTarget(this._now);
    _quad.material = this._temporal;
    _quad.name = 'Bounce filter (temporal)';
    _quad.render(renderer);
    for (let i = 0; i < 2; i++) renderer.copyTextureToTexture(this._now.textures[i], this._history.textures[i]);
    renderer.setRenderTarget(this._out);
    _quad.material = this._spatial;
    _quad.name = 'Bounce filter (spatial)';
    _quad.render(renderer);

    this._previousView.value.copy(this.camera.matrixWorldInverse);
    this._reset.value = 0;
    RendererUtils.restoreRendererState(renderer, _state);
  }

  setup(builder) {
    const { giNode, aoNode, depthNode, normalNode, motionNode } = this;
    const res = this.resolution;
    const history = texture(this._history.textures[0]);
    const historyZ = texture(this._history.textures[1]);
    const now = texture(this._now.textures[0]);
    const nowZ = texture(this._now.textures[1]);

    // The temporal pass writes two targets.
    const giField = property('vec4');
    const zField = property('vec4');
    const temporal = Fn(() => {
      const uvC = uv();
      // The nearest of the four depth samples under this pixel, as SSGI takes it.
      const g = depthNode.gather().sample(uvC);
      const d = min(min(g.x, g.y), min(g.z, g.w)).toVar();
      giField.assign(vec4(0, 0, 0, 1));
      zField.assign(vec4(0));
      If(isBackgroundDepth(d).not(), () => {
        const P = getViewPosition(uvC, d, this._projectionInverse).toVar();
        const current = vec4(giNode.sample(uvC).rgb, aoNode.sample(uvC).r).toVar();
        const previousUv = uvC.sub(motionNode.sample(uvC).xy.mul(vec2(0.5, -0.5))).toVar();
        const old = history.sample(previousUv).toVar();
        const oldZ = historyZ.sample(previousUv).toVar();
        // Where this point was in the previous view: the history holds if the depth seen there matches.
        const expectedZ = this._previousView.mul(this._cameraWorld.mul(vec4(P, 1))).z;
        const inside = previousUv.greaterThanEqual(vec2(0)).all().and(previousUv.lessThanEqual(vec2(1)).all());
        const holds = inside
          .and(this._reset.lessThan(0.5))
          .and(oldZ.y.greaterThan(0))
          .and(abs(oldZ.x.sub(expectedZ)).lessThan(abs(expectedZ).mul(0.05).add(0.05)));
        const frames = holds.select(oldZ.y.add(1).min(this.maxFrames), float(1)).toVar();
        // Clamp the history to the current 3x3 neighborhood (mean +- 2 sigma): light that changed
        // (a lamp switched off, a door opened) does not linger.
        const texel = ivec2(uvC.mul(res));
        const m1 = vec3(0).toVar();
        const m2 = vec3(0).toVar();
        for (let y = -1; y <= 1; y++) {
          for (let x = -1; x <= 1; x++) {
            const c = giNode.load(clamp(texel.add(ivec2(x, y)), ivec2(0), ivec2(res.sub(1)))).rgb;
            m1.addAssign(c);
            m2.addAssign(c.mul(c));
          }
        }
        const mean = m1.div(9);
        const sigma = sqrt(m2.div(9).sub(mean.mul(mean)).max(0)).mul(2).add(0.002);
        const kept = vec4(clamp(old.rgb, mean.sub(sigma).max(0), mean.add(sigma)), old.a);
        giField.assign(mix(kept, current, float(1).div(frames)));
        zField.assign(vec4(P.z, frames, 0, 0));
      });
      return vec4(0);
    });
    this._temporal.contextNode = context(builder.getSharedContext());
    this._temporal.colorNode = temporal();
    this._temporal.outputNode = outputStruct(giField, zField);
    this._temporal.needsUpdate = true;

    // Spatial: 12 samples on a disk turned per pixel and frame, kept to this pixel's surface.
    const p00 = this._projection.element(0).element(0);
    const p11 = this._projection.element(1).element(1);
    const viewAt = (u, z) => vec3(u.x.mul(2).sub(1).mul(z.negate()).div(p00), u.y.oneMinus().mul(2).sub(1).mul(z.negate()).div(p11), z);
    const spatial = Fn(() => {
      const uvC = uv();
      const center = now.sample(uvC).toVar();
      const zn = nowZ.sample(uvC).toVar();
      const out = center.toVar();
      If(zn.x.lessThan(0), () => {
        const z = zn.x;
        const P = viewAt(uvC, z).toVar();
        const N = normalNode.sample(uvC).xyz.normalize().toVar();
        const radius = this.radius.mul(mix(float(2.5), float(1), smoothstep(1, 6, zn.y))).toVar();
        const turn = interleavedGradientNoise(screenCoordinate.add(this._frame.mul(5.588238))).mul(6.2831853).toVar();
        const tolerance = abs(z).mul(0.02).add(0.02);
        const sum = center.toVar();
        const total = float(1).toVar();
        for (let k = 0; k < 12; k++) {
          const a = turn.add(k * 2.39996323);
          const r = radius.mul(Math.sqrt((k + 0.5) / 12));
          const u = uvC.add(vec2(cos(a), sin(a)).mul(r).div(res));
          const zs = nowZ.sample(u).x;
          const plane = dot(viewAt(u, zs).sub(P), N).div(tolerance);
          const w = exp(plane.mul(plane).negate())
            .mul(max(dot(N, normalNode.sample(u).xyz.normalize()), 0).pow(8))
            .mul(zs.lessThan(0).select(1, 0));
          sum.addAssign(now.sample(u).mul(w));
          total.addAssign(w);
        }
        // A young history fades in: no AO and less bounce light for its first frames.
        out.assign(mix(vec4(0, 0, 0, 1), sum.div(total), smoothstep(1, 4, zn.y)));
      });
      return out;
    });
    this._spatial.contextNode = context(builder.getSharedContext());
    this._spatial.fragmentNode = spatial();
    this._spatial.needsUpdate = true;
    return this._texture;
  }

  dispose() {
    super.dispose();
    for (const t of [this._now, this._history, this._out]) t.dispose();
    this._temporal.dispose();
    this._spatial.dispose();
  }
}

/** Scales a color down so its luminance is at most `limit` (keeps the hue). */
export const capLuminance = (c, limit) => c.mul(limit.div(max(luminance(c), limit)));
