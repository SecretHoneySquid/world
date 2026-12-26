// Local reflection probe: shiny things mirror the place around them, not only the sky.
//
// The sky's light map (env.js) was the only thing glossy surfaces could reflect: car paint, glass
// towers, shop windows and wet streets all showed the sky, even down a street canyon where they
// face buildings. This probe renders the scene around the camera into a small cube map (one face
// per frame, so no frame does it all), prefilters it like the sky's map (a sharp mirror level and
// blurrier levels for rougher surfaces, also spread over a few frames), and lights glossy surfaces
// with it.
//
// WebGPU (node materials): the probe is the scene's environment node (scene.environmentNode), used
// for reflections only; diffuse light from the environment stays the sky's, so matte things look as
// before. Each capture measures how far the surroundings are along the six directions (the depth of
// each face, upper half for the sides: walls, not the street) and the reflection rays are traced to
// that box before reading the probe (box projection): a car twenty meters down the road mirrors the
// building beside it, not what the camera sees in that direction. Points outside the box use the
// plain direction, and far from the probe (a tower across the city) the sky's map takes over again.
// Two probes are kept and the new one fades in over the old, so refreshes do not pop.
//
// Classic WebGL: the probe becomes scene.environment, without the box; its roughest level is the
// sky's, which is where those materials take their diffuse fill from, so that stays as it was.
//
// What a capture leaves out: people (skinned meshes, and the crowds of walkers.js, which are baked
// meshes: they had been a quarter of a face's draws), particles, sprites, lines, glows, water and
// refractive glass (each reads a copy of the screen, made again for every face), things too small to
// cover a texel of the probe, and small things near the camera (the car you drive, a passer-by): a
// probe at the camera would show them huge and smeared over everything. Instanced street props
// (lamps, trees, parked cars) are in it on ultra only, as far as the camera sees them (instcull.js
// keeps those), culled face by face: they are a third of a face's draws.
//
// When: a capture starts when the camera has moved far enough from the last one, when the sky's
// light changed (time of day: env.js re-captures the sky), and when the world changed (dirty():
// edits, destruction); a camera that stays put reuses its capture. Its steps (six faces, then the
// prefilter) go one every few frames. By quality (PROBE_LEVELS): low none (the sky, as before),
// medium 128 px faces, high and ultra 256 px, ultra with the street props and more often.

import * as THREE from 'three';
import { GPU } from './gpu.js';
import * as compiler from './compile-queue.js';

const W = GPU.on ? await import('three/webgpu') : null;
const T = GPU.on ? await import('three/tsl') : null;

/** The prefiltered probe's last level: its roughest is 8 px a face, as three's PMREM. */
const maxLodOf = (size) => Math.log2(size) - 3;
// The prefiltered probes are this size at every quality (a smaller capture is upsampled into it):
// they are made once and never freed while materials may still read them (switching quality had
// freed them under a frame in flight: "Destroyed texture used in a submit").
const PROBE_SIZE = 256;
const GGX_SAMPLES = 64; // per texel of a rough level (three's PMREM takes 256, all levels at once: a 3-4 ms frame)
const NEAR = 0.2, FAR = 60000; // the sky dome is far out (env.js scales it to 45 km)
const RANGE = 320; // the box reaches this far at most each way (m): open sky, a long avenue
const SAMPLES = 8; // depth samples per side when a face is measured
const NEAR_SIZE = 6; // things smaller than this (bounding radius, m)...
const NEAR_RADIUS = 12; // ...this close to the probe are left out of it
const FADE_FROM = 160, FADE_TO = 420; // m from the probe: its share fades to the sky's over this
// Things that would cover less than this share of a face texel's angle (bounding radius / distance,
// per texel of TINY_TEXEL size) are left out of a capture: they cannot show, and each is a draw.
const TINY = 0.5;
// The capture's materials are compiled ahead (WARM), through the shared compile queue
// (compile-queue.js), for the face target, before the first capture of a quality and after the world
// changed: the first capture had compiled them a face a frame (frames of 30 ms and more). (Compiled
// with renderer.compileAsync directly, the screen had stopped updating: the queue puts the renderer
// back as the frame loop left it.)
const WARM = true;

/**
 * By graphics quality: face size (px), how far the camera may move before a new capture (m), the
 * least time between captures (s), a refresh this often even when nothing changed (s; Infinity:
 * never), frames between the steps of a capture (a face or a prefilter step each), whether
 * instanced street props are in it, and how long a new capture takes to fade in (s). A capture
 * costs the main thread about 1.5-2.5 ms a face (drawing the city a sixth at a time), so it runs
 * only when the camera has moved well away, the light changed or the world did.
 */
export const PROBE_LEVELS = {
  low: null,
  medium: { size: 128, move: 40, gap: 4, every: Infinity, stride: 3, props: false, fade: 0.8 },
  high: { size: 256, move: 22, gap: 1.5, every: Infinity, stride: 2, props: false, fade: 0.6 },
  ultra: { size: 256, move: 14, gap: 1, every: 30, stride: 2, props: true, fade: 0.5 },
};

const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _box = new THREE.Box3(), _origin = new THREE.Vector3();
let active = null; // the probe the scene uses (one per page)

/** A cube target laid out as three's PMREMGenerator makes them (its mip levels hold the roughness levels). */
function pmremTarget(size) {
  const rt = new W.CubeRenderTarget(size, { minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: false, type: THREE.HalfFloatType, colorSpace: THREE.LinearSRGBColorSpace, depthBuffer: false });
  for (let lod = 0; lod <= maxLodOf(size); lod++) rt.texture.mipmaps.push({ width: size >> lod, height: size >> lod });
  rt.texture.name = 'ReflectionProbe';
  rt.texture.isPMREMTexture = true;
  return rt;
}

/**
 * The scene's environment on WebGPU: EnvironmentNode asks it for radiance (a reflection direction
 * and the roughness) and for irradiance (the normal, roughness 1). Irradiance stays the sky's.
 */
const ProbeEnvironmentNode = W
  ? class extends W.Node {
      static get type() {
        return 'ProbeEnvironmentNode';
      }

      constructor(probe) {
        super('vec3');
        this._probe = probe; // "_": not a child node (cache keys)
      }

      setup(builder) {
        const ctx = builder.context;
        const dir = ctx.getUV ? ctx.getUV(this, builder) : T.normalWorld;
        const level = ctx.getTextureLevel ? ctx.getTextureLevel(this) : null;
        const diffuse = dir === T.normalWorld || !level || (level.isConstNode === true && level.value === 1);
        return this._probe.radiance(dir, level ?? T.float(1), diffuse ? null : T.positionWorld);
      }
    }
  : null;

export class ReflectionProbe {
  /** sky: env.js's sky mesh (its sun disc is turned off while a face renders: no sun hot spot). */
  constructor(scene, renderer, sky = null) {
    this.scene = scene;
    this.renderer = renderer;
    this.sky = sky;
    this.gpu = !!W;
    this.cfg = null;
    this.quality = 'low';
    this.time = 0;
    this.state = 'idle'; // idle | warm | faces | prefilter | wait
    this.needsWarm = true; // compile ahead before the next capture (#warm)
    this.face = 0;
    this.gen = 0; // capture generation (stale read-backs are ignored)
    this.hidden = [];
    this.instanced = []; // { mesh, sphere }: instanced props, culled face by face (#instanceBounds)
    this.trash = []; // { t, at }: targets to free at frame `at`
    this.frames = 0;
    this.stepAt = 0; // the frame of the last capture step
    this.center = new THREE.Vector3(); // where the capture in progress is taken
    this.dist = new Float32Array(6); // its box: -x, +x, -y, +y, -z, +z distances (m)
    this.pending = 0; // face measurements not back yet
    this.lastStart = -Infinity;
    this.skyVersion = -1;
    this.dirtyAt = Infinity;
    this.ready = false; // a capture is in use
    this.strength = 0; // 0..1: the probe's share (fades to 0 at low quality)
    this.stats = { captures: 0, faceMs: 0, prefilterMs: 0, hidden: 0, lastBox: null };
    this.cube = null;
    this.cubeCam = new THREE.CubeCamera(NEAR, FAR, null);
    this.skyTexture = null;
    if (this.gpu) this.#initGpu();
    else this.pmrem = new THREE.PMREMGenerator(renderer);
    active = this;
  }

  // ---- WebGPU: two prefiltered probes, the sky, and the node materials read them through ------

  #initGpu() {
    // Until there is something to show, every texture the materials read is this black one.
    this.blank = pmremTarget(8);
    this.renderer.initRenderTarget(this.blank);
    const slot = () => ({
      rt: null,
      tex: T.cubeTexture(this.blank.texture),
      center: T.uniform(new THREE.Vector3()),
      lo: T.uniform(new THREE.Vector3(-1, -1, -1)),
      hi: T.uniform(new THREE.Vector3(1, 1, 1)),
      share: T.uniform(0),
      used: false,
    });
    this.slots = [slot(), slot()];
    this.current = 0; // the slot shown (the other one takes the next capture)
    this.fading = null; // { t } while the other slot fades in
    this.skyTex = T.cubeTexture(this.blank.texture); // the sky's map once env.js has one
    this.lod = T.uniform(0); // the probes' last level (#slotTargets)
    this.skyLod = T.uniform(0); // the sky map's (setSky)
    this.fadeFrom = T.uniform(FADE_FROM);
    this.fadeTo = T.uniform(FADE_TO);
    this.#initPrefilter();
    this.node = new ProbeEnvironmentNode(this);
    // Face measurement (see #measure): the face camera's world matrix and inverse projection.
    this.mWorld = T.uniform(new THREE.Matrix4());
    this.mProjInv = T.uniform(new THREE.Matrix4());
    this.mCut = T.uniform(0);
    this.mStep = T.uniform(1 / SAMPLES);
    this.measureRT = new W.RenderTarget(1, 1, { type: THREE.FloatType, depthBuffer: false });
  }

  /**
   * The prefilter: each level of a probe is the capture convolved with the GGX lobe of its
   * roughness (level 0 a mirror copy), as three's PMREMGenerator does, but with 64 samples a texel
   * instead of 256. Each sample reads the capture's mip level that matches its share of the lobe
   * (filtered importance sampling), so few samples stay smooth.
   */
  #initPrefilter() {
    this.preSrc = T.cubeTexture(this.blank.texture); // the capture (a cube with mips) once there is one
    this.preRough = T.uniform(0);
    this.preBias = T.uniform(0);
    // Hammersley points.
    const pts = [];
    for (let i = 0; i < GGX_SAMPLES; i++) {
      let b = i;
      b = ((b << 16) | (b >>> 16)) >>> 0;
      b = (((b & 0x55555555) << 1) | ((b & 0xaaaaaaaa) >>> 1)) >>> 0;
      b = (((b & 0x33333333) << 2) | ((b & 0xcccccccc) >>> 2)) >>> 0;
      b = (((b & 0x0f0f0f0f) << 4) | ((b & 0xf0f0f0f0) >>> 4)) >>> 0;
      b = (((b & 0x00ff00ff) << 8) | ((b & 0xff00ff00) >>> 8)) >>> 0;
      pts.push(new THREE.Vector2(i / GGX_SAMPLES, b / 4294967296));
    }
    const XI = T.uniformArray(pts, 'vec2');
    const src = this.preSrc, rough = this.preRough, bias = this.preBias;
    const m = new W.NodeMaterial();
    m.name = 'ReflectionProbe.prefilter';
    m.side = THREE.BackSide;
    m.blending = THREE.NoBlending;
    m.depthTest = m.depthWrite = false;
    m.fragmentNode = T.Fn(() => {
      const N = T.positionWorldDirection.normalize().toVar();
      const color = T.vec3(0).toVar();
      T.If(rough.lessThan(0.001), () => {
        color.assign(src.sample(N).level(0).rgb);
      }).Else(() => {
        const alpha = rough.mul(rough).toConst();
        const alpha2 = alpha.mul(alpha).toConst();
        const up = T.select(N.z.abs().lessThan(0.999), T.vec3(0, 0, 1), T.vec3(1, 0, 0));
        const tangent = T.normalize(T.cross(up, N)).toVar();
        const bitangent = T.cross(N, tangent).toVar();
        const total = T.float(0).toVar();
        T.Loop(GGX_SAMPLES, ({ i }) => {
          const xi = XI.element(i);
          const invQ = T.float(1).div(xi.x.oneMinus().add(alpha2.mul(xi.x))).toConst();
          const NdotL = xi.x.oneMinus().sub(alpha2.mul(xi.x)).mul(invQ).toConst();
          T.If(NdotL.greaterThan(0), () => {
            const phi = xi.y.mul(2 * Math.PI);
            const sinTheta = alpha.mul(2).mul(T.sqrt(xi.x.mul(xi.x.oneMinus()))).mul(invQ);
            const L = N.mul(NdotL).add(tangent.mul(T.cos(phi)).add(bitangent.mul(T.sin(phi))).mul(sinTheta));
            const lod = T.max(T.log2(alpha2.mul(invQ)).add(bias), 0);
            color.addAssign(src.sample(L).level(lod).rgb.mul(NdotL));
            total.addAssign(NdotL);
          });
        });
        color.divAssign(total.max(1e-6));
      });
      return T.vec4(color, 1);
    })();
    this.preMesh = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), m);
    this.preCam = new THREE.CubeCamera(1, 10, null);
  }

  /** The probes' targets (both slots: they fade into each other), made at the first capture. */
  #slotTargets() {
    if (this.slots[0].rt) return;
    for (const s of this.slots) {
      s.rt = pmremTarget(PROBE_SIZE);
      this.renderer.initRenderTarget(s.rt);
      s.tex.value = s.rt.texture;
    }
    this.lod.value = maxLodOf(PROBE_SIZE);
  }

  /**
   * One step of the prefilter into the slot being filled; true when it is done. Level 0 is the
   * capture itself (one copy of all six faces), then one GGX level a frame (the two roughest
   * together): each level is six passes, and a pass costs the CPU about as much whatever its size.
   */
  #prefilterStep() {
    const s = this.slots[1 - this.current];
    const max = maxLodOf(s.rt.width);
    let from = this.preLevel;
    if (from === 0) {
      if (this.#copyLevel0(s)) from = 1;
      this.#prefilterLevels(s, from, 1);
      this.preLevel = 2;
    } else {
      const to = from >= max - 1 ? max : from;
      this.#prefilterLevels(s, from, to);
      this.preLevel = to + 1;
    }
    return this.preLevel > max;
  }

  /** Level 0 (the mirror) straight from the capture: one copy of the six faces (WebGPU only). */
  #copyLevel0(s) {
    const R = this.renderer;
    if (R.backend?.isWebGLBackend || this.cube.width !== s.rt.width) return false;
    try {
      _box.min.set(0, 0, 0);
      _box.max.set(this.cube.width, this.cube.width, 6);
      R.copyTextureToTexture(this.cube.texture, s.rt.texture, _box, _origin, 0, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** Prefilters the capture into slot `s`'s levels from..to (see #initPrefilter). */
  #prefilterLevels(s, from, to) {
    const R = this.renderer;
    const size = this.cube.width;
    const max = maxLodOf(s.rt.width);
    this.preSrc.value = this.cube.texture;
    const cam = this.preCam;
    cam.renderTarget = s.rt;
    const autoClear = R.autoClear;
    R.autoClear = true;
    try {
      for (let lod = from; lod <= to; lod++) {
        const r = 1 - Math.sqrt(1 - lod / max); // three's lodToRoughness: the inverse of the mip a roughness reads
        this.preRough.value = r;
        // A sample whose lobe share is pdf covers 1 / (samples * pdf) of the sphere: read the capture's
        // mip whose texels are about that big (three's lodBias, for this sample count and size).
        this.preBias.value = r > 0 ? Math.log2(size) + 0.5 * Math.log2(6 / (GGX_SAMPLES * r ** 4)) + 0.5 : 0;
        cam.activeMipmapLevel = lod;
        cam.update(R, this.preMesh);
      }
    } finally {
      R.autoClear = autoClear;
    }
  }

  /**
   * The environment's light toward `dir` (world) at roughness `level` for a surface at `P` (world;
   * null: irradiance, the sky's): the sky's map, with each probe blended in by its share and by how
   * near P is, read along the direction box projection gives.
   */
  radiance(dir, level, P) {
    const r = T.float(level).clamp(0, 1);
    const k = r.mul(T.float(2).sub(r)); // three's roughnessToMip, times each map's last level
    const sky = this.skyTex.sample(dir).level(k.mul(this.skyLod)).rgb;
    // The probe never quite as a mirror: its texels (a third of a degree) showed as blocks in a
    // puddle at your feet; a little of the next level smooths them.
    const mip = k.mul(this.lod).max(0.6);
    if (!P) return sky;
    // Each probe only where it shows (its share is a uniform: the whole frame takes the same
    // branch): one probe read most of the time, two while one fades into the other, none at low.
    return T.Fn(() => {
      const out = sky.toVar();
      // Never divide by zero: |R| at least 1e-4, with its sign (a zero component counts as positive).
      const Rs = dir.abs().max(1e-4).mul(dir.sign().add(0.5).sign()).toVar();
      for (const s of this.slots) {
        T.If(s.share.greaterThan(0), () => {
          const tf = T.max(s.hi.sub(P).div(Rs), s.lo.sub(P).div(Rs));
          const t = T.min(tf.x, T.min(tf.y, tf.z)).max(0);
          const toBox = P.add(dir.mul(t)).sub(s.center);
          const outside = T.max(s.lo.sub(P), P.sub(s.hi)).max(0).length();
          const D = T.mix(toBox.normalize(), dir, T.smoothstep(0, 6, outside)).normalize();
          const w = s.share.mul(T.smoothstep(this.fadeFrom, this.fadeTo, P.sub(s.center).length()).oneMinus());
          out.addAssign(s.tex.sample(D).level(mip).rgb.sub(sky).mul(w));
        });
      }
      return out;
    })();
  }

  // ---- settings and inputs -------------------------------------------------------------------

  /** Graphics quality (main.js): low leaves the sky alone, medium and up capture (PROBE_LEVELS). */
  setQuality(quality) {
    const cfg = PROBE_LEVELS[quality] ?? null;
    const was = this.cfg;
    this.quality = quality;
    this.cfg = cfg;
    if (cfg?.props !== was?.props) this.needsWarm = true; // the street props come in or go
    if (!cfg) {
      this.#abort();
      if (!this.gpu) this.#applyClassic();
      return;
    }
    // Turned on again, or a new face size: a new capture at once (the last one, if any, shows meanwhile).
    if (!was || (this.cube && this.cube.width !== cfg.size)) {
      this.#abort();
      this.lastStart = -Infinity;
      this.dirtyAt = 0;
    }
  }

  /** env.js: the sky's prefiltered map (after each sky capture). */
  setSky(texture) {
    this.skyTexture = texture;
    if (this.gpu) {
      this.skyTex.value = texture;
      this.skyLod.value = Math.max(0, (texture.mipmaps?.length || 1) - 1);
    } else {
      // The diffuse fill follows the sky at once (six tiny passes), not at the next capture.
      if (this.glTarget) this.#skyIrradiance(this.glTarget);
      this.#applyClassic();
    }
  }

  /** The world changed (built, edited, destroyed): capture again soon. */
  dirty(delay = 0.4) {
    this.dirtyAt = Math.min(this.dirtyAt, this.time + delay);
    this.needsWarm = true; // new things may draw with new materials
  }

  // ---- per frame -----------------------------------------------------------------------------

  /**
   * After the frame is drawn (main.js): fades, and at most one step of a capture: one face, or a
   * step of the prefilter. skyVersion: env.js's count of sky captures. load: how far dynamic resolution has
   * lowered the render scale (0: not at all), which spaces captures out.
   */
  frame(dt, camera, skyVersion = 0, load = 0) {
    this.time += dt;
    this.frames++;
    while (this.trash.length && this.trash[0].at <= this.frames) this.trash.shift().t.dispose();
    this.#fade(dt);
    if (!this.cfg || !camera) return;
    // A step every `stride` frames: the frames in between draw nothing extra.
    if (this.state !== 'idle' && (this.frames - this.stepAt) < this.cfg.stride) return;
    if (this.state !== 'idle') this.stepAt = this.frames;
    switch (this.state) {
      case 'idle':
        if (this.#due(camera, skyVersion, load)) this.#begin(camera, skyVersion);
        break;
      case 'warm': // its materials compiling (#warm)
        break;
      case 'faces':
        this.#renderFace(this.face++);
        if (this.face === 6) this.state = 'prefilter';
        break;
      case 'prefilter':
        if (this.gpu && this.fading) break; // the slot to write is still fading out
        this.#prefilter();
        break;
      case 'wait':
        if (this.pending <= 0) this.#commit();
        break;
    }
  }

  #due(camera, skyVersion, load) {
    const c = this.cfg;
    const gap = c.gap * (1 + 0.5 * Math.min(4, load));
    const since = this.time - this.lastStart;
    if (since < gap) return false;
    if (!this.ready || this.time >= this.dirtyAt || skyVersion !== this.skyVersion) return true;
    if (camera.position.distanceTo(this.center) > c.move) return true;
    return since > c.every;
  }

  #begin(camera, skyVersion) {
    this.#targets(this.cfg.size);
    if (this.gpu) this.#slotTargets();
    this.preLevel = 0;
    this.center.copy(camera.position);
    this.skyVersion = skyVersion;
    this.dirtyAt = Infinity;
    this.lastStart = this.time;
    this.gen++;
    const cam = this.cubeCam;
    if (cam.coordinateSystem !== this.renderer.coordinateSystem) {
      cam.coordinateSystem = this.renderer.coordinateSystem;
      cam.updateCoordinateSystem();
    }
    cam.position.copy(this.center);
    cam.updateMatrixWorld(true);
    const t0 = performance.now();
    this.hidden = this.#collectHidden();
    if (this.cfg.props) this.#instanceBounds();
    else this.instanced = [];
    this.stats.collectMs = +(performance.now() - t0).toFixed(2);
    this.stats.hidden = this.hidden.length;
    this.dist.fill(RANGE);
    this.pending = this.gpu ? 6 : 0;
    this.face = 0;
    this.state = 'faces';
    this.stepAt = this.frames;
    if (WARM && this.gpu && this.needsWarm && compiler.ready()) this.#warm();
  }

  /**
   * Compiles what the faces will draw, for the face target, in the background (WARM); the capture
   * waits for it. One compile per face camera (each sees only its sixth of the world); after the
   * first, everything is found in the caches and only what is new is compiled.
   */
  #warm() {
    this.needsWarm = false;
    this.state = 'warm';
    const gen = this.gen;
    const t0 = performance.now();
    // Compiled for a small target of its own with the face target's attachments (same pipelines): the
    // face target is freed when the face size changes, maybe while this still compiles.
    this.warmRT ??= new W.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(1, 1) });
    Promise.all(this.cubeCam.children.map((cam) => compiler.compile(this.scene, cam, { target: this.warmRT }))).then(() => {
      this.stats.warmMs = +(performance.now() - t0).toFixed(0);
      if (gen !== this.gen || this.state !== 'warm') return;
      this.state = 'faces';
      this.stepAt = this.frames;
    });
  }

  /**
   * Instanced street props (instcull.js) are drawn with frustum culling off: the set picks the
   * instances the camera sees. In the probe each would be drawn in all six faces, wherever it is,
   * and that doubled a face's cost. For a capture each gets the bounds of the instances it draws
   * and is culled face by face like any mesh.
   */
  #instanceBounds() {
    const list = (this.instanced = []);
    // Bounds from the instances' positions and largest scale (three's computeBoundingSphere
    // transforms a sphere per instance: 7 ms for a downtown's props; this is a few hundredths).
    const measure = () => {
      this.scene.traverseVisible((m) => {
        if (!m.isInstancedMesh || m.frustumCulled || !m.geometry || m.userData.noProbe) return;
        if (!(m.count > 0)) return void list.push({ mesh: m, sphere: null });
        const g = m.geometry;
        if (!g.boundingSphere) g.computeBoundingSphere();
        const a = m.instanceMatrix.array;
        let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, s2 = 0;
        for (let i = 0, o = 0; i < m.count; i++, o += 16) {
          const x = a[o + 12], y = a[o + 13], z = a[o + 14];
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (z < z0) z0 = z;
          if (z > z1) z1 = z;
          s2 = Math.max(s2, a[o] * a[o] + a[o + 1] * a[o + 1] + a[o + 2] * a[o + 2], a[o + 4] * a[o + 4] + a[o + 5] * a[o + 5] + a[o + 6] * a[o + 6], a[o + 8] * a[o + 8] + a[o + 9] * a[o + 9] + a[o + 10] * a[o + 10]);
        }
        const reach = (g.boundingSphere.center.length() + g.boundingSphere.radius) * Math.sqrt(s2);
        const sphere = new THREE.Sphere(new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), 0.5 * Math.hypot(x1 - x0, y1 - y0, z1 - z0) + reach);
        list.push({ mesh: m, sphere });
      });
    };
    measure();
  }

  /** What a capture leaves out (see the top of the file). */
  #collectHidden() {
    const out = [];
    const c = this.center;
    const props = this.cfg.props;
    const tiny = (TINY * Math.PI) / 2 / this.cfg.size; // a texel's angle, times TINY
    this.scene.traverseVisible((o) => {
      if (o.userData.noProbe || o.isSkinnedMesh || o.isPoints || o.isSprite || o.isLine || o.name?.startsWith('walkers:')) return void out.push(o);
      if (!o.isMesh || o === this.sky) return;
      const m = o.material;
      const one = m && !Array.isArray(m) ? m : null;
      // Glows and decals; water (its own probe shows the scene) and refractive glass: each reads a
      // copy of the screen, made again for every face they are drawn in.
      if (one && ((one.transparent && !one.depthWrite) || one.waterEdge || one.transmission > 0 || (one.envMap && one.envMap !== this.scene.environment))) return void out.push(o);
      if (o.isInstancedMesh) {
        if (!props && !o.frustumCulled) out.push(o); // street props (instcull.js)
        return;
      }
      const g = o.geometry;
      if (!g) return;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const r = g.boundingSphere.radius * o.matrixWorld.getMaxScaleOnAxis();
      const d = _v.copy(g.boundingSphere.center).applyMatrix4(o.matrixWorld).distanceTo(c);
      if (o.frustumCulled !== false && r < (d - r) * tiny) return void out.push(o); // too small to show
      if (r < NEAR_SIZE && d < NEAR_RADIUS + r) out.push(o);
    });
    return out;
  }

  /** The cube the faces go into, and (WebGPU) the face target they are drawn and measured in. */
  #targets(size) {
    if (this.cube?.width === size) return;
    // Freed a few frames later: a frame in flight may still read them.
    for (const t of [this.cube, this.faceRT]) if (t) this.trash.push({ t, at: this.frames + 4 });
    if (!this.gpu) {
      this.cube = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false });
      return;
    }
    // With mips: the prefilter reads coarser levels for wider lobes (made once the sixth face is in).
    this.cube = new W.CubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, depthBuffer: false });
    this.cube.texture.mipmapsAutoUpdate = false;
    this.faceRT = new W.RenderTarget(size, size, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(size, size) });
    // The copy and measure materials are made once: a new size only points their textures at the
    // new face target (new materials compiled in the frame they first drew, ~320 ms).
    if (this.copyQuad) {
      this.copyTex.value = this.faceRT.texture;
      this.measureDepth.value = this.faceRT.depthTexture;
      return;
    }
    this.copyTex = T.texture(this.faceRT.texture);
    this.measureDepth = T.texture(this.faceRT.depthTexture);
    // Copy of a drawn face into its cube face.
    const copy = new W.NodeMaterial();
    copy.name = 'ReflectionProbe.copy';
    copy.fragmentNode = this.copyTex.sample(T.uv());
    copy.depthTest = copy.depthWrite = false;
    this.copyQuad = new W.QuadMesh(copy);
    // Measure: how far the face's surroundings are along its axis (log-average of the depth at
    // SAMPLES x SAMPLES points; sides count only what is at or above eye level, the walls).
    const depth = this.measureDepth;
    const measure = new W.NodeMaterial();
    measure.name = 'ReflectionProbe.measure';
    measure.fragmentNode = T.Fn(() => {
      const size = T.vec2(T.textureSize(depth));
      const sum = T.float(0).toVar();
      const count = T.float(0).toVar();
      for (let j = 0; j < SAMPLES; j++) {
        for (let i = 0; i < SAMPLES; i++) {
          const u = T.vec2(i + 0.5, j + 0.5).mul(this.mStep); // a uniform in it: never a literal-only expression (naga)
          const d = depth.load(T.ivec2(u.mul(size))).r;
          const p = T.getViewPosition(u, d, this.mProjInv);
          const up = this.mWorld.mul(T.vec4(p, 0)).xyz.normalize().y;
          const w = up.greaterThanEqual(this.mCut).select(1, 0);
          sum.addAssign(p.z.negate().clamp(0.3, RANGE).log().mul(w));
          count.addAssign(w);
        }
      }
      return T.vec4(sum, count, 0, 1);
    })();
    this.measureQuad = new W.QuadMesh(measure);
  }

  /** Lights whose shadow maps would otherwise be drawn again for the probe's camera. */
  #shadowLights() {
    return this.scene.children.filter((o) => o.isLight && o.castShadow && o.shadow?.autoUpdate);
  }

  #renderFace(k) {
    const R = this.renderer, scene = this.scene, cam = this.cubeCam.children[k];
    const t0 = performance.now();
    const hid = [];
    for (const o of this.hidden) {
      if (o.visible) {
        o.visible = false;
        hid.push(o);
      }
    }
    const culled = [];
    for (const e of this.cfg.props ? this.instanced : []) {
      const m = e.mesh;
      if (m.frustumCulled) continue;
      if (!e.sphere) {
        if (m.visible) (m.visible = false), hid.push(m); // nothing to draw
        continue;
      }
      culled.push([m, m.boundingSphere]);
      m.boundingSphere = e.sphere;
      m.frustumCulled = true;
    }
    const disc = this.sky?.u?.showSunDisc;
    const discWas = disc?.value;
    if (disc) disc.value = 0;
    const lights = this.#shadowLights();
    for (const l of lights) l.shadow.autoUpdate = false;
    const sm = R.shadowMap;
    const smAuto = sm?.autoUpdate;
    if (sm && smAuto !== undefined) sm.autoUpdate = false;
    const matrices = scene.matrixWorldAutoUpdate;
    scene.matrixWorldAutoUpdate = false; // the frame just drawn brought every matrix up to date
    const prev = R.getRenderTarget(), prevFace = R.getActiveCubeFace(), prevMip = R.getActiveMipmapLevel();
    const autoClear = R.autoClear;
    const xr = R.xr?.enabled;
    if (R.xr) R.xr.enabled = false;
    R.autoClear = true;
    try {
      const draw = () => {
        if (this.gpu) R.setRenderTarget(this.faceRT);
        else R.setRenderTarget(this.cube, k);
        R.render(scene, cam);
      };
      const t1 = performance.now();
      draw();
      const t2 = performance.now();
      if (this.gpu) {
        this.cube.texture.mipmapsAutoUpdate = k === 5; // the mips once all six faces are in
        R.setRenderTarget(this.cube, k);
        this.copyQuad.render(R);
        this.cube.texture.mipmapsAutoUpdate = false;
        this.#measure(cam);
      }
      this.stats.parts = { setup: +(t1 - t0).toFixed(2), scene: +(t2 - t1).toFixed(2), copyMeasure: +(performance.now() - t2).toFixed(2) };
    } finally {
      R.setRenderTarget(prev, prevFace, prevMip);
      R.autoClear = autoClear;
      if (R.xr) R.xr.enabled = xr;
      scene.matrixWorldAutoUpdate = matrices;
      if (sm && smAuto !== undefined) sm.autoUpdate = smAuto;
      for (const l of lights) l.shadow.autoUpdate = true;
      if (disc) disc.value = discWas;
      for (const o of hid) o.visible = true;
      for (const [m, sphere] of culled) {
        m.boundingSphere = sphere;
        m.frustumCulled = false;
      }
    }
    this.stats.faceMs = +(performance.now() - t0).toFixed(2);
  }

  /** How far the surroundings are along face camera `cam`'s axis (read back a frame or two later). */
  #measure(cam) {
    const R = this.renderer;
    cam.getWorldDirection(_d);
    const a = Math.abs(_d.x) > Math.abs(_d.y) ? (Math.abs(_d.x) > Math.abs(_d.z) ? 0 : 2) : Math.abs(_d.y) > Math.abs(_d.z) ? 1 : 2;
    const slot = a * 2 + (_d.getComponent(a) > 0 ? 1 : 0);
    this.mWorld.value.copy(cam.matrixWorld);
    this.mProjInv.value.copy(cam.projectionMatrixInverse);
    this.mCut.value = a === 1 ? -2 : -0.02; // up and down: all of it; sides: the walls (not the street)
    R.setRenderTarget(this.measureRT);
    this.measureQuad.render(R);
    const gen = this.gen;
    R.readRenderTargetPixelsAsync(this.measureRT, 0, 0, 1, 1)
      .then((px) => {
        if (gen !== this.gen) return;
        const d = px[1] > 0.5 ? Math.exp(px[0] / px[1]) : RANGE;
        this.dist[slot] = Number.isFinite(d) ? Math.min(RANGE, Math.max(0.5, d)) : RANGE;
      })
      .catch(() => {})
      .finally(() => {
        if (gen === this.gen) this.pending--;
      });
  }

  /** A step of the prefilter (WebGPU: #prefilterStep; classic: three's PMREM at once). */
  #prefilter() {
    const t0 = performance.now();
    let done = true;
    if (this.gpu) done = this.#prefilterStep();
    else {
      this.glTarget = this.pmrem.fromCubemap(this.cube.texture, this.glTarget ?? null);
      this.#skyIrradiance(this.glTarget);
    }
    this.stats.prefilterMs = +(performance.now() - t0).toFixed(2);
    if (done) this.state = 'wait';
  }

  #commit() {
    this.state = 'idle';
    this.stats.captures++;
    this.ready = true;
    if (!this.gpu) return this.#applyClassic();
    const s = this.slots[1 - this.current];
    const c = this.center, d = this.dist;
    s.center.value.copy(c);
    s.lo.value.set(c.x - d[0], c.y - d[2], c.z - d[4]);
    s.hi.value.set(c.x + d[1], c.y + d[3], c.z + d[5]);
    s.used = true;
    this.stats.lastBox = [...d].map((x) => +x.toFixed(1));
    this.fading = { t: 0 };
  }

  #abort() {
    if (this.state !== 'idle') this.gen++;
    this.state = 'idle';
    this.pending = 0;
  }

  /** Shares of the two probes: the new one fades in over the old; everything fades out at low. */
  #fade(dt) {
    if (!this.gpu) return;
    const want = this.cfg && this.ready ? 1 : 0;
    const rate = dt / (this.cfg?.fade ?? 0.6);
    this.strength = want > this.strength ? Math.min(want, this.strength + rate) : Math.max(want, this.strength - rate);
    const [cur, next] = [this.slots[this.current], this.slots[1 - this.current]];
    if (this.fading) {
      const f = this.fading;
      f.t = Math.min(1, f.t + rate);
      // Smoothstep: no kink where it starts and ends.
      const k = f.t * f.t * (3 - 2 * f.t);
      next.share.value = k * this.strength;
      cur.share.value = cur.used ? (1 - k) * this.strength : 0;
      if (f.t >= 1) {
        this.fading = null;
        this.current = 1 - this.current;
      }
    } else {
      cur.share.value = cur.used ? this.strength : 0;
      next.share.value = 0;
    }
  }

  // ---- classic WebGL: the probe is scene.environment ------------------------------------------

  /**
   * The probe's last level (roughness 1) becomes the sky's: classic materials take their diffuse
   * fill from exactly that level (ENVMAP_MAX_LOD), so it stays the sky's, as on WebGPU. With the
   * probe's, every street and park went darker (a canyon's walls instead of the open sky).
   */
  #skyIrradiance(target) {
    const sky = this.skyTexture;
    if (!sky?.isCubeTexture) return;
    if (!this.glCopy) {
      const m = new THREE.ShaderMaterial({
        uniforms: { sky: { value: null }, lod: { value: 0 } },
        vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }',
        fragmentShader: 'uniform samplerCube sky; uniform float lod; varying vec3 vDir; void main() { gl_FragColor = vec4( textureLod( sky, normalize( vDir ), lod ).rgb, 1.0 ); }',
        side: THREE.BackSide,
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
      });
      this.glCopy = { mesh: new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), m), cam: new THREE.CubeCamera(0.1, 10, target) };
    }
    const { mesh, cam } = this.glCopy;
    const lod = target.texture.mipmaps.length - 1;
    mesh.material.uniforms.sky.value = sky;
    mesh.material.uniforms.lod.value = Math.max(0, (sky.mipmaps?.length || 1) - 1);
    cam.renderTarget = target;
    cam.activeMipmapLevel = lod;
    const autoClear = this.renderer.autoClear;
    this.renderer.autoClear = true;
    try {
      cam.update(this.renderer, mesh);
    } finally {
      this.renderer.autoClear = autoClear;
    }
  }

  #applyClassic() {
    const use = this.cfg && this.ready && this.glTarget ? this.glTarget.texture : this.skyTexture;
    if (use && this.scene.environment !== use) this.scene.environment = use;
  }

  dispose() {
    this.#abort();
    this.cube?.dispose();
    this.faceRT?.dispose();
    this.copyQuad?.material.dispose();
    this.measureQuad?.material.dispose();
    this.measureRT?.dispose();
    this.warmRT?.dispose();
    this.glTarget?.dispose();
    for (const s of this.slots ?? []) s.rt?.dispose();
    this.blank?.dispose();
    this.preMesh?.geometry.dispose();
    this.preMesh?.material.dispose();
    this.pmrem?.dispose();
    if (active === this) active = null;
  }
}

/**
 * The environment's reflection as the scene's materials see it (WebGPU), for effects that work it
 * out again (post-gpu.js: ultra's reflections replace it where their rays find something).
 * dir: world direction, roughness, P: world position. Null without a probe.
 */
export function envRadiance(dir, roughness, P) {
  return active?.gpu ? active.radiance(dir, roughness, P) : null;
}
