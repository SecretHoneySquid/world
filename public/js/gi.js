// Ray-traced probe lighting (WebGPU, high and ultra): indirect light that knows where the walls are.
//
// Without it every surface gets the same fill light from the sky (env.js: the sky's light map, the
// hemisphere light), wherever it is: a narrow alley as much as an open square, the inside of a
// building seen through a blast hole as much as the street. Screen-space AO and bounce light (GTAO,
// ultra's SSGI) only see what is on screen, within a meter or a third of the screen.
//
// Here light probes on grids that follow the camera trace rays through a simple stand-in of the world
// (gi-worker.js: a height map of the terrain, the streets and the city's buildings as solid blocks,
// with what fell down taken out) in a compute shader, a few hundred probes a frame:
//   - which share of the sky each probe sees, by direction (sky visibility),
//   - the light bouncing off what its rays hit (sunlit walls and streets, with the sun's shadow traced
//     too; the hits' own fill light from the probes again, so light bounces more than once over time;
//     lit windows at night).
// Three cascades: 4 m apart around the camera (128 x 64 x 128 m), 16 m (512 m) and 64 m (2 km). A
// probe stuck inside a building moves out to the street if it can, else it is left out of the
// lighting (its weight is 0: the points around it blend the other probes).
//
// The picture takes them in at high and ultra (post-gpu.js, in the composite, once per pixel, from
// the scene pass's depth, normals and base color): where the probes see little sky, the sky's fill
// light the materials drew (the light map and the hemisphere light) is taken down, the bounce light
// is added, and a point inside a building's block (the rooms seen through a hole) keeps little of
// either. Reflections are left as they are (the reflection probe and ultra's screen-space reflections
// see the street already). ?gi=0 in the link leaves all of it out (gi-flag.js); __world.gi.enabled
// switches it in the page for a comparison.

import * as THREE from 'three';
import { StorageBufferAttribute, CubeRenderTarget, RenderTarget, QuadMesh, NodeMaterial } from 'three/webgpu';
import {
  Fn, If, Loop, Break, uniform, storage, texture, cubeTexture, uv, float, int, uint, vec2, vec3, vec4, ivec2, ivec3,
  max, min, abs, dot, floor, clamp, select, mix, smoothstep, normalize, localId, workgroupId, globalId,
  workgroupArray, workgroupBarrier, renderGroup,
} from 'three/tsl';
import { MAP_N, MAP_LEVELS, MAP_CELL, MAP_FLOATS, MAX_MAT, MAT } from './gi-worker.js';

const MAT_FIRST = MAT.first; // material ids of buildings start here (gi-worker.js)
import { destruction } from './destruction.js';
import * as compiler from './compile-queue.js';
import { state as look } from './realism.js';

// ---- layout ---------------------------------------------------------------------------------------

/** The cascades: spacing (m) and probes per side (x, y, z); one after the other in the probe buffer. */
const CASCADES = [
  { sp: 4, dims: [32, 16, 32] },
  { sp: 16, dims: [32, 12, 32] },
  { sp: 64, dims: [32, 6, 32] },
];
let base = 0;
for (const c of CASCADES) {
  c.count = c.dims[0] * c.dims[1] * c.dims[2];
  c.base = base;
  base += c.count;
}
const PROBES = base;
const MAX_LIST = 4096;
const MAX_SHIFT = Math.max(...CASCADES.map((c) => c.count));

/**
 * By quality: rays per probe (32 or 64; a workgroup of 64 does two probes or one) and probes per
 * frame. The share of the round-robin for each cascade (the near one changes most as you move).
 */
export const GI_LEVELS = {
  high: { rays: 64, probes: 1024 },
  ultra: { rays: 64, probes: 2048 },
};
const SHARE = [0.6, 0.25, 0.15];
const ALPHA_MIN = 0.08; // a probe's new rays count for at least this share (about 12 updates of memory)
const RAY_MAX = 1800; // m
const MAP_SNAP = [8, 64]; // m: map centers on this grid
const MAP_MOVE = [48, 400]; // m from its center the camera may go before a map is built again
const DIRTY_FOR = 0.6; // s: probes around a changed building are updated first for this long
const INTERIOR = { ao: 0.08, gi: 0.12 }; // what a point inside a building block keeps of its fill and bounce light
/**
 * The look (console: __world.gi.tune({ ... })), by day and at night (the …Night values; blended by
 * env.night). aoStrength: how much of the sky's fill the probes may take away where they see little
 * sky (1: all of it). By day less: the stand-in has plain walls, and real ones send sky and sunlight
 * down into a street canyon (glass mirrors the sky, ledges and awnings bounce it); at 1 a golden-hour
 * street in the shade had gone near black. At night all of it: dark canyons with lamp pools. aoFloor:
 * the least fill kept (a slot of an alley is dark, not black). bounce: the bounce light's strength
 * (by day the sunlit facades high up light the street below). glow: lit windows' light at night
 * (cd/m2-ish, times the share of lit glass).
 */
export const GI_TUNE = { aoStrength: 0.72, aoStrengthNight: 1, aoFloor: 0.1, aoFloorNight: 0.05, bounce: 2.4, bounceNight: 1.4, glow: 0.35 };

// Weight of the sky by direction for sky visibility (an overcast sky's falloff: the zenith three
// times the horizon; below the horizon the ground's light, as env.js puts it in the light map).
const skyWeight = (y) => (y >= 0 ? (1 + 2 * y) / 3 : 0.25);
// What a probe sees in an open field (the sky above, the ground below), as L1 spherical harmonics
// (E(n) = a + b . n), the same estimate the probes make: (pi / N) sum w + (2 pi / N) sum w dir. The
// fill light is scaled by a probe's own estimate over this one: an open street or square keeps the
// fill it had (its walls see the ground below as much as the light map has them see it), a canyon,
// an alley or a room loses what its walls and ceilings hide of the sky.
const U_SKY = (() => {
  const n = 20000;
  let a = 0, by = 0;
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * i + 1) / n;
    if (y < 0) continue; // the ground: a hit in the field as well
    const w = skyWeight(y);
    a += w;
    by += w * y;
  }
  return [(Math.PI / n) * a, 0, ((2 * Math.PI) / n) * by, 0];
})();
// The ratio's floor on both sides (a share of U's a): toward the ground, where neither sees sky, it
// stays 1 (the light map's ground light is kept).
const RATIO_EPS = 0.08 * U_SKY[0];

/** Irradiance of L1 coefficients (a, b) toward n: a + b . n, not below 0. */
const evalL1 = (v, n) => max(v.x.add(dot(v.yzw, n)), 0);
const lumW = () => vec3(0.2126, 0.7152, 0.0722);

// ---- the probe system -----------------------------------------------------------------------------

export class ProbeGI {
  /** renderer: a WebGPURenderer on WebGPU; env: env.js's Environment (sun, fill lights, the sky's map). */
  constructor({ renderer, scene, env }) {
    this.renderer = renderer;
    this.scene = scene;
    this.env = env;
    this.entities = null; // main.js, once they exist
    this.quality = 'high';
    this._enabled = true;
    this.frame = 0;
    this.time = 0;
    this.strength = 0;
    this.compiled = false;
    this.materials = false; // the material table arrived
    this.mapsIn = [null, null]; // { ox, oz, seq, cx, cz } of the map in use
    this.slots = [0, 0]; // the slot of each map in use
    this.asked = [null, null]; // { cx, cz, seq } of a build in flight
    this.seq = 0;
    this.windows = CASCADES.map(() => null); // [gx, gy, gz] of each cascade's first probe (probe units)
    this.robin = CASCADES.map(() => 0);
    this.fresh = []; // probe indices to update first (new after a scroll)
    this.dirty = []; // { box, until, reset } around changed buildings
    this.dirtyQueue = [];
    this.worldSig = '';
    this.recs = new Map(); // damage record key -> rec (to find what changed)
    this.stats = { probes: 0, rays: 0, maps: 0, patches: 0, shifts: 0, errors: 0 };
    this.#initResources();
    this.#initKernels();
    this.#initWorker();
    compiler.setRenderer(renderer);
    // Compiled ahead, in the background (the first frame with probe lighting does not wait for them).
    compiler.compileCompute([this.kUpdate, this.kShiftOut, this.kShiftIn]).then(() => (this.compiled = true));
    if (this.envQuad.camera) compiler.compile(this.envQuad, this.envQuad.camera, { target: this.envRT });
  }

  /** The console switch: off draws as without probe lighting (the shaders skip it; nothing is traced). */
  get enabled() {
    return this._enabled;
  }

  set enabled(on) {
    this._enabled = !!on;
  }

  /** Whether the probes run now: enabled, a level that uses them (high, ultra), compiled. */
  get running() {
    return this._enabled && !!GI_LEVELS[this.quality] && this.compiled;
  }

  /** The look's settings (GI_TUNE), for trying values in the console. Returns them. */
  tune(values = {}) {
    Object.assign(this.tuneValues, values);
    this.#tuneUniforms();
    return { ...this.tuneValues };
  }

  /** main.js: the graphics level on screen. */
  setQuality(q) {
    this.quality = q;
  }

  // ---- resources -------------------------------------------------------------------------------

  #initResources() {
    this.u = {
      strength: uniform(0),
      lanes: uniform(32, 'int'),
      listCount: uniform(0, 'int'),
      rot: uniform(new THREE.Matrix3()),
      sunDir: uniform(new THREE.Vector3(0, 1, 0)),
      sunColor: uniform(new THREE.Color(0, 0, 0)),
      hemiSky: uniform(new THREE.Color(0, 0, 0)),
      hemiGround: uniform(new THREE.Color(0, 0, 0)),
      envIntensity: uniform(1),
      envLod: uniform(0),
      glow: uniform(new THREE.Color(0, 0, 0)), // lit windows' light at night
      alphaMin: uniform(ALPHA_MIN),
      skyU: uniform(new THREE.Vector4(...U_SKY)),
      cas: CASCADES.map(() => uniform(new THREE.Vector3(0, -10000, 0))),
      mapBase: [uniform(0, 'int'), uniform(0, 'int')],
      mapIdBase: [uniform(0, 'int'), uniform(0, 'int')],
      mapOrigin: [uniform(new THREE.Vector2(0, 0)), uniform(new THREE.Vector2(0, 0))],
      mapReady: [uniform(0), uniform(0)],
      shiftCas: uniform(0, 'int'),
      shiftD: uniform(new THREE.Vector3()),
    };
    // What the materials read: uniforms of their own, shared by every draw of a frame (render group).
    const r = (v) => uniform(v).setGroup(renderGroup);
    this.m = {
      strength: r(0),
      skyU: r(new THREE.Vector4(...U_SKY)),
      cas: CASCADES.map(() => r(new THREE.Vector3(0, -10000, 0))),
      mapOrigin: r(new THREE.Vector2(0, 0)),
      mapBase: uniform(0, 'int').setGroup(renderGroup),
      mapReady: r(0),
      interiorAo: r(INTERIOR.ao),
      interiorGi: r(INTERIOR.gi),
      hemiSky: r(new THREE.Color(0, 0, 0)),
      hemiGround: r(new THREE.Color(0, 0, 0)),
      aoStrength: r(GI_TUNE.aoStrength),
      aoFloor: r(GI_TUNE.aoFloor),
      bounce: r(GI_TUNE.bounce),
    };
    this.tuneValues = { ...GI_TUNE };
    // Height maps: two slots per map (the one in use and the one a new build is written to).
    this.hgtAttr = new StorageBufferAttribute(new Float32Array(MAP_FLOATS * 4), 1);
    this.idsAttr = new StorageBufferAttribute(new Uint32Array(MAP_N * MAP_N * 4), 1);
    this.matAttr = new StorageBufferAttribute(new Float32Array(MAX_MAT * 8), 4);
    this.probeAttr = new StorageBufferAttribute(new Float32Array(PROBES * 12), 4);
    this.tmpAttr = new StorageBufferAttribute(new Float32Array(MAX_SHIFT * 12), 4);
    this.listAttr = new StorageBufferAttribute(new Uint32Array(MAX_LIST), 1);
    this.hgt = storage(this.hgtAttr, 'float', MAP_FLOATS * 4).toReadOnly();
    this.hgtRead = storage(this.hgtAttr, 'float', MAP_FLOATS * 4).toReadOnly();
    this.ids = storage(this.idsAttr, 'uint', MAP_N * MAP_N * 4).toReadOnly();
    this.mats = storage(this.matAttr, 'vec4', MAX_MAT * 2).toReadOnly();
    this.probes = storage(this.probeAttr, 'vec4', PROBES * 3);
    this.tmp = storage(this.tmpAttr, 'vec4', MAX_SHIFT * 3);
    this.list = storage(this.listAttr, 'uint', MAX_LIST).toReadOnly();
    // What the materials read (a storage buffer, not textures: the busiest materials are at WebGPU's
    // limit of 16 samplers a shader). Per probe: sky visibility (L1), bounce color (L0 rgb, L1 x), the
    // rest of the bounce (L1 y, z), the probe's weight and its count of updates.
    this.probesRead = storage(this.probeAttr, 'vec4', PROBES * 3).toReadOnly();
    // The sky's light map (env.js) once it exists; a blank cube until then. A compute shader cannot
    // read it (three's cube texture node asks for a camera), so a tiny pass writes the sky's fill
    // light toward the six faces a ray can hit (0 up, 1 +x, 2 -x, 3 +z, 4 -z, 5 down) to a row of
    // texels the probes read.
    this.blank = new CubeRenderTarget(8, { type: THREE.HalfFloatType });
    this.renderer.initRenderTarget(this.blank);
    this.envTex = cubeTexture(this.blank.texture);
    this.envRT = new RenderTarget(8, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.envRT.texture.name = 'GI.sky';
    const m = new NodeMaterial();
    m.name = 'GI sky fill';
    m.fragmentNode = Fn(() => {
      const i = floor(uv().x.mul(8));
      const dir = select(i.lessThan(0.5), vec3(0, 1, 0), select(i.lessThan(1.5), vec3(1, 0, 0), select(i.lessThan(2.5), vec3(-1, 0, 0), select(i.lessThan(3.5), vec3(0, 0, 1), select(i.lessThan(4.5), vec3(0, 0, -1), vec3(0, -1, 0))))));
      return vec4(this.envTex.sample(dir).level(this.u.envLod).rgb.mul(this.u.envIntensity).mul(Math.PI), 1);
    })();
    this.envQuad = new QuadMesh(m);
    this.envSky = texture(this.envRT.texture);
    this.skyFill = texture(this.envRT.texture); // (the composite's own node)
  }

  // ---- shader pieces ----------------------------------------------------------------------------

  /** Height of the solid at (x, z): the fine map where it covers, else the coarse one (-1e6: none). */
  #heightFn() {
    const u = this.u, hgt = this.hgt;
    return Fn(([x, z]) => {
      const out = float(-1e6).toVar();
      for (const m of [1, 0]) {
        const c = vec2(x, z).sub(u.mapOrigin[m]).div(MAP_CELL[m]).toVar();
        const inside = c.x.greaterThanEqual(0).and(c.y.greaterThanEqual(0)).and(c.x.lessThan(MAP_N)).and(c.y.lessThan(MAP_N)).and(u.mapReady[m].greaterThan(0.5));
        If(inside, () => {
          const cell = ivec2(floor(c));
          out.assign(hgt.element(u.mapBase[m].add(cell.y.mul(MAP_N)).add(cell.x)));
        });
      }
      return out;
    }).setLayout({ name: 'giHeight', type: 'float', inputs: [{ name: 'x', type: 'float' }, { name: 'z', type: 'float' }] });
  }

  /**
   * A ray through the height maps (fine first, then the coarse one from where it leaves the fine one):
   * vec4(t, face, material id, hit). face: 0 top, 1 +x, 2 -x, 3 +z, 4 -z, 5 started inside. The max
   * pyramid lets it cross open ground in big steps: a cell of level L is entered only if the ray dips
   * below its highest point.
   */
  #traceFn() {
    const u = this.u, hgt = this.hgt, ids = this.ids;
    const ITER = 128, LMAX = MAP_LEVELS - 1, START = 4;
    return Fn(([o, d, tMax]) => {
      const res = vec4(-1, 0, 0, 0).toVar();
      const tNext = float(0).toVar();
      const traceIn = (m) => {
        const cs = MAP_CELL[m];
        const p0 = o.xz.sub(u.mapOrigin[m]).div(cs).toVar();
        // Never a zero step: a direction along an axis gets a tiny one with its sign.
        const sgn = vec2(select(d.x.greaterThanEqual(0), float(1), float(-1)), select(d.z.greaterThanEqual(0), float(1), float(-1))).toVar();
        const dv = sgn.mul(max(abs(d.xz).div(cs), vec2(1e-7))).toVar();
        const inv = vec2(1).div(dv).toVar();
        const tA = p0.negate().mul(inv), tB = vec2(MAP_N).sub(p0).mul(inv);
        const tn = min(tA, tB), tf = max(tA, tB);
        const t0 = m === 0 ? float(0) : tNext;
        const ts = max(t0, max(tn.x, tn.y)).toVar();
        const te = min(tMax, min(tf.x, tf.y)).toVar();
        if (m === 0) {
          const inside = p0.x.greaterThanEqual(0).and(p0.y.greaterThanEqual(0)).and(p0.x.lessThan(MAP_N)).and(p0.y.lessThan(MAP_N));
          tNext.assign(select(inside, te, float(0)));
        }
        If(ts.lessThan(te), () => {
          const t = ts.toVar();
          const L = int(START).toVar();
          const axis = int(-1).toVar();
          Loop(ITER, () => {
            const q = p0.add(dv.mul(t.add(2e-3)));
            const nL = int(MAP_N).shiftRight(L).toVar();
            const s = float(int(1).shiftLeft(L));
            const cell = clamp(ivec2(floor(q.div(s))), ivec2(0, 0), ivec2(nL.sub(1), nL.sub(1))).toVar();
            const off = int(4 * MAP_N * MAP_N).sub(nL.mul(nL).mul(4)).div(3);
            const h = hgt.element(u.mapBase[m].add(off).add(cell.y.mul(nL)).add(cell.x)).toVar();
            const bx = float(select(sgn.x.greaterThan(0), cell.x.add(1), cell.x)).mul(s);
            const bz = float(select(sgn.y.greaterThan(0), cell.y.add(1), cell.y)).mul(s);
            const tx = bx.sub(p0.x).mul(inv.x).toVar(), tz = bz.sub(p0.y).mul(inv.y).toVar();
            const tExit = min(min(tx, tz), te).toVar();
            const yA = o.y.add(d.y.mul(t)).toVar(), yB = o.y.add(d.y.mul(tExit));
            If(min(yA, yB).lessThan(h), () => {
              If(L.equal(0), () => {
                const id = float(ids.element(u.mapIdBase[m].add(cell.y.mul(MAP_N)).add(cell.x)));
                If(yA.lessThan(h), () => {
                  const face = select(axis.lessThan(0), int(5), select(axis.equal(0), select(d.x.lessThan(0), int(1), int(2)), select(d.z.lessThan(0), int(3), int(4))));
                  res.assign(vec4(t, float(face), id, 1));
                }).Else(() => {
                  res.assign(vec4(o.y.sub(h).div(max(d.y.negate(), 1e-6)), 0, id, 1));
                });
                Break();
              });
              L.subAssign(1);
            }).Else(() => {
              t.assign(tExit);
              axis.assign(select(tx.lessThan(tz), int(0), int(1)));
              If(t.greaterThanEqual(te), () => {
                Break();
              });
              L.assign(min(L.add(1), LMAX));
            });
          });
        });
      };
      If(u.mapReady[0].greaterThan(0.5), () => traceIn(0));
      If(res.w.lessThan(0.5).and(u.mapReady[1].greaterThan(0.5)), () => traceIn(1));
      return res;
    }).setLayout({ name: 'giTrace', type: 'vec4', inputs: [{ name: 'o', type: 'vec3' }, { name: 'd', type: 'vec3' }, { name: 'tMax', type: 'float' }] });
  }

  /** The cascade of a probe index and its grid coordinates. */
  #probeAt(p) {
    const u = this.u;
    const c1 = p.greaterThanEqual(CASCADES[1].base), c2 = p.greaterThanEqual(CASCADES[2].base);
    const pickI = (k) => select(c2, int(CASCADES[2][k]), select(c1, int(CASCADES[1][k]), int(CASCADES[0][k])));
    const baseN = pickI('base');
    const dimY = select(c2, int(CASCADES[2].dims[1]), select(c1, int(CASCADES[1].dims[1]), int(CASCADES[0].dims[1])));
    const local = p.sub(baseN).toVar();
    const ix = local.mod(32), iy = local.div(32).mod(dimY), iz = local.div(dimY.mul(32));
    const sp = select(c2, float(CASCADES[2].sp), select(c1, float(CASCADES[1].sp), float(CASCADES[0].sp)));
    const org = select(c2, u.cas[2], select(c1, u.cas[1], u.cas[0]));
    return { ix, iy, iz, sp, org };
  }

  #initKernels() {
    const u = this.u;
    const height = (this.heightFn = this.#heightFn());
    const trace = (this.traceFn = this.#traceFn());
    const wgS = workgroupArray('vec4', 64), wgA = workgroupArray('vec4', 64), wgB = workgroupArray('vec4', 64);

    // Light reaching a hit point (the sun, traced; its probe's fill: sky visibility and bounce), and
    // what it sends back toward the probe.
    const shade = (X, n, id, face) => {
      const m = this.mats.element(id.mul(2).add(select(face.equal(0), int(0), int(1))));
      const nl = dot(n, u.sunDir).toVar();
      const sun = vec3(0).toVar();
      If(nl.greaterThan(0).and(u.sunColor.r.add(u.sunColor.g).greaterThan(0)), () => {
        const sh = trace(X.add(n.mul(0.05)).add(u.sunDir.mul(0.02)), u.sunDir, float(RAY_MAX));
        If(sh.w.lessThan(0.5), () => {
          sun.assign(u.sunColor.mul(nl));
        });
      });
      // The fill light there: the nearest probe of the finest cascade that holds the point.
      const ao = float(0.7).toVar(), bounce = vec3(0).toVar();
      const found = int(0).toVar();
      CASCADES.forEach((c, ci) => {
        If(found.equal(0), () => {
          const g = floor(X.add(n.mul(c.sp * 0.5)).div(c.sp).sub(u.cas[ci]).add(0.5)).toVar();
          const inside = g.x.greaterThanEqual(0).and(g.y.greaterThanEqual(0)).and(g.z.greaterThanEqual(0)).and(g.x.lessThan(c.dims[0])).and(g.y.lessThan(c.dims[1])).and(g.z.lessThan(c.dims[2]));
          If(inside, () => {
            const idx = int(g.z).mul(c.dims[0] * c.dims[1]).add(int(g.y).mul(c.dims[0])).add(int(g.x)).add(c.base).mul(3).toVar();
            const v0 = this.probes.element(idx), v1 = this.probes.element(idx.add(1)), v2 = this.probes.element(idx.add(2));
            If(v2.z.greaterThan(0.5), () => {
              found.assign(1);
              ao.assign(clamp(evalL1(v0, n).add(RATIO_EPS).div(evalL1(u.skyU, n).add(RATIO_EPS)), 0, 1));
              const lum = max(dot(v1.rgb, lumW()), 1e-5);
              bounce.assign(v1.rgb.mul(max(float(1).add(dot(vec3(v1.w, v2.x, v2.y), n).div(lum)), 0)));
            });
          });
        });
      });
      const sky = this.envSky.load(ivec2(select(face.equal(5), int(5), face), int(0))).rgb;
      const hemi = mix(u.hemiGround, u.hemiSky, n.y.mul(0.5).add(0.5));
      const E = sun.add(sky.add(hemi).mul(ao)).add(bounce);
      const L = m.rgb.mul(E).mul(1 / Math.PI).add(u.glow.mul(m.w).mul(select(face.equal(0), float(0), float(1)))).toVar();
      // No single hit outshines the rest (fireflies).
      const l = dot(L, lumW());
      return L.mul(min(float(1), float(8).div(max(l, 1e-4))));
    };

    this.kUpdate = Fn(() => {
      const lid = int(localId.x).toVar();
      const lanes = u.lanes;
      const slot = lid.div(lanes);
      const r = lid.sub(slot.mul(lanes)).toVar();
      const li = int(workgroupId.x).mul(int(64).div(lanes)).add(slot).toVar();
      const active = li.lessThan(u.listCount).toVar();
      const entry = this.list.element(select(active, li, int(0))).toVar();
      const p = int(entry.bitAnd(uint(0x7fffffff))).toVar();
      const reset = entry.shiftRight(uint(31));
      const P = this.#probeAt(p);
      const pos = P.org.add(vec3(float(P.ix), float(P.iy), float(P.iz))).mul(P.sp).toVar();
      // Out of the solid: up onto a roof just above, or sideways into the street; else not used.
      const valid = int(1).toVar();
      const h0 = height(pos.x, pos.z).toVar();
      If(pos.y.lessThan(h0.add(0.3)), () => {
        valid.assign(0);
        If(h0.add(0.6).sub(pos.y).lessThan(P.sp.mul(0.45)), () => {
          pos.y.assign(h0.add(0.6));
          valid.assign(1);
        });
        const from = pos.toVar();
        for (const rad of [0.25, 0.45]) {
          for (let k = 0; k < 8; k++) {
            const a = (k / 8) * Math.PI * 2;
            If(valid.equal(0), () => {
              const q = from.add(vec3(Math.cos(a), 0, Math.sin(a)).mul(P.sp.mul(rad))).toVar();
              If(height(q.x, q.z).add(0.3).lessThan(from.y), () => {
                pos.assign(q);
                valid.assign(1);
              });
            });
          }
        }
      });
      // This lane's ray: a spherical Fibonacci set, turned at random each frame.
      const fi = float(r).add(0.5).div(float(lanes));
      const y = float(1).sub(fi.mul(2)).toVar();
      const rr = float(1).sub(y.mul(y)).max(0).sqrt();
      const ph = float(r).mul(2.399963229728653).toVar();
      const dir = normalize(u.rot.mul(vec3(ph.cos().mul(rr), y, ph.sin().mul(rr)))).toVar();
      const sS = vec4(0).toVar(), sA = vec4(0).toVar(), sB = vec4(0).toVar();
      If(active.and(valid.equal(1)), () => {
        const hit = trace(pos, dir, float(RAY_MAX)).toVar();
        If(hit.w.greaterThan(0.5), () => {
          const face = int(hit.y).toVar();
          const n = select(face.equal(0), vec3(0, 1, 0), select(face.equal(1), vec3(1, 0, 0), select(face.equal(2), vec3(-1, 0, 0), select(face.equal(3), vec3(0, 0, 1), select(face.equal(4), vec3(0, 0, -1), dir.negate()))))).toVar();
          const X = pos.add(dir.mul(hit.x)).toVar();
          // The ground's own top (street, sidewalk, grass, terrain, water) bounces no light here: the
          // light map already lights everything from below with a sunlit ground. Walls and roofs do.
          const wall = face.notEqual(0).or(int(hit.z).greaterThanEqual(MAT_FIRST));
          If(wall, () => {
            const L = shade(X, n, int(hit.z), face).toVar();
            const l = dot(L, lumW());
            sA.assign(vec4(L, l.mul(dir.x)));
            sB.assign(vec4(l.mul(dir.y), l.mul(dir.z), 0, 0));
          });
        }).Else(() => {
          const w = select(dir.y.greaterThanEqual(0), dir.y.mul(2).add(1).div(3), float(0.25));
          sS.assign(vec4(w, dir.mul(w)));
        });
      });
      wgS.element(lid).assign(sS);
      wgA.element(lid).assign(sA);
      wgB.element(lid).assign(sB);
      workgroupBarrier();
      for (const stride of [32, 16, 8, 4, 2, 1]) {
        If(r.lessThan(stride).and(lanes.greaterThan(stride)), () => {
          wgS.element(lid).addAssign(wgS.element(lid.add(stride)));
          wgA.element(lid).addAssign(wgA.element(lid.add(stride)));
          wgB.element(lid).addAssign(wgB.element(lid.add(stride)));
        });
        workgroupBarrier();
      }
      If(r.equal(0).and(active), () => {
        const k0 = float(Math.PI).div(float(lanes)), k1 = float(2 * Math.PI).div(float(lanes));
        const S = wgS.element(lid), A = wgA.element(lid), B = wgB.element(lid);
        const estS = vec4(S.x.mul(k0), S.yzw.mul(k1));
        const estA = vec4(A.rgb.mul(k0), A.w.mul(k1));
        const estB = B.xy.mul(k1);
        const idx = p.mul(3).toVar();
        const o0 = this.probes.element(idx).toVar(), o1 = this.probes.element(idx.add(1)).toVar(), o2 = this.probes.element(idx.add(2)).toVar();
        const nOld = select(reset.equal(uint(1)), min(o2.w, 2), o2.w).toVar();
        const alpha = max(float(1).div(nOld.add(1)), u.alphaMin);
        const ok = valid.equal(1);
        const w = float(valid);
        const n0 = select(ok, mix(o0, estS, alpha), o0).toVar();
        const n1 = select(ok, mix(o1, estA, alpha), o1).toVar();
        const nb = select(ok, mix(o2.xy, estB, alpha), o2.xy).toVar();
        const n2 = vec4(nb, w, select(ok, min(nOld.add(1), 30), float(0)));
        this.probes.element(idx).assign(n0);
        this.probes.element(idx.add(1)).assign(n1);
        this.probes.element(idx.add(2)).assign(n2);
      });
    })().computeKernel([64]).setName('GI.update');

    // Scrolling a cascade: its probes move with the window (shiftOut copies them to where they go,
    // shiftIn back, with the textures); those that came in start empty (weight 0).
    const shiftParts = () => {
      const ci = u.shiftCas;
      const i = int(globalId.x).toVar();
      const pick = (f) => select(ci.equal(2), int(f(CASCADES[2])), select(ci.equal(1), int(f(CASCADES[1])), int(f(CASCADES[0]))));
      const count = pick((c) => c.count), dimY = pick((c) => c.dims[1]), baseN = pick((c) => c.base);
      return { i, count, dimY, baseN, ix: i.mod(32), iy: i.div(32).mod(dimY), iz: i.div(dimY.mul(32)) };
    };
    this.kShiftOut = Fn(() => {
      const s = shiftParts();
      If(s.i.lessThan(s.count), () => {
        const sx = s.ix.add(int(u.shiftD.x)), sy = s.iy.add(int(u.shiftD.y)), sz = s.iz.add(int(u.shiftD.z));
        const ok = sx.greaterThanEqual(0).and(sy.greaterThanEqual(0)).and(sz.greaterThanEqual(0)).and(sx.lessThan(32)).and(sy.lessThan(s.dimY)).and(sz.lessThan(32)).toVar();
        const src = select(ok, s.baseN.add(sz.mul(s.dimY.mul(32))).add(sy.mul(32)).add(sx).mul(3), int(0)).toVar();
        const dst = s.i.mul(3).toVar();
        for (let k = 0; k < 3; k++) this.tmp.element(dst.add(k)).assign(select(ok, this.probes.element(src.add(k)), vec4(0)));
      });
    })().computeKernel([64]).setName('GI.shiftOut');
    this.kShiftIn = Fn(() => {
      const s = shiftParts();
      If(s.i.lessThan(s.count), () => {
        const dst = s.baseN.add(s.i).mul(3).toVar(), src = s.i.mul(3).toVar();
        const v0 = this.tmp.element(src).toVar(), v1 = this.tmp.element(src.add(1)).toVar(), v2 = this.tmp.element(src.add(2)).toVar();
        this.probes.element(dst).assign(v0);
        this.probes.element(dst.add(1)).assign(v1);
        this.probes.element(dst.add(2)).assign(v2);
      });
    })().computeKernel([64]).setName('GI.shiftIn');
  }

  /**
   * The probe lighting at a point of the picture (post-gpu.js: high and ultra, in their composite,
   * from the scene pass's depth, normals and base color): the light to add, rgb. The material drew
   * the sky's fill (the light map and the hemisphere light) as if all the sky were in view; this takes
   * away the share the probes see hidden and adds their bounce light, both as diffuse light on the
   * base color (radiance = albedo x irradiance / pi). The cascades are blended by how well each covers
   * the point (their edges, the probes around it in walls); what none covers keeps the plain fill.
   * P, N: world position and normal; base: the diffuse color; color: the pixel as drawn; glow: the
   * luminance it gives off itself (emissive); on: whether it is a lit, opaque surface (the sky and
   * glass are left alone). Once per pixel, not per draw.
   */
  screenNode(P, N, base, color, glow, on) {
    const u = this.m;
    return Fn(() => {
      const out = vec3(0).toVar();
      If(u.strength.greaterThan(0).and(on), () => {
        const S = vec4(0).toVar(), A = vec4(0).toVar(), B = vec2(0).toVar();
        const acc = float(0).toVar();
        // Per cascade: the 8 probes around the point, each by its trilinear share, its weight (0: in
        // a wall) and how much it lies in front of the surface (less light leaks through walls).
        CASCADES.forEach((c, ci) => {
          If(acc.lessThan(0.995), () => {
            const g = P.add(N.mul(c.sp * 0.35)).div(c.sp).sub(u.cas[ci]).toVar();
            const hi = vec3(c.dims[0] - 1, c.dims[1] - 1, c.dims[2] - 1);
            const e = min(g, hi.sub(g));
            const fade = smoothstep(0, 1.5, min(e.x, min(e.y, e.z))).toVar();
            If(fade.greaterThan(0), () => {
              const b = clamp(floor(g), vec3(0), hi.sub(1)).toVar();
              const f = clamp(g.sub(b), vec3(0), vec3(1)).toVar();
              const ib = ivec3(b).toVar();
              const cS = vec4(0).toVar(), cA = vec4(0).toVar(), cB = vec2(0).toVar();
              const wsum = float(0).toVar(), tsum = float(0).toVar();
              Loop(8, ({ i }) => {
                const o = ivec3(i.bitAnd(1), i.shiftRight(1).bitAnd(1), i.shiftRight(2));
                const ip = ib.add(o);
                const of = vec3(o);
                const tri = mix(f.oneMinus(), f, of);
                const t = tri.x.mul(tri.y).mul(tri.z);
                const idx = ip.z.mul(c.dims[0] * c.dims[1]).add(ip.y.mul(c.dims[0])).add(ip.x).add(c.base).mul(3).toVar();
                const v2 = this.probesRead.element(idx.add(2)).toVar();
                const wrap = clamp(dot(of.sub(f), N).mul(0.5).add(0.5), 0, 1);
                const wt = t.mul(v2.z).mul(wrap.mul(wrap).add(0.15)).toVar();
                cS.addAssign(this.probesRead.element(idx).mul(wt));
                cA.addAssign(this.probesRead.element(idx.add(1)).mul(wt));
                cB.addAssign(v2.xy.mul(wt));
                wsum.addAssign(wt);
                tsum.addAssign(t.mul(v2.z));
              });
              const a = fade.mul(smoothstep(0.05, 0.5, tsum)).mul(acc.oneMinus()).toVar();
              const k = a.div(max(wsum, 1e-5)).toVar();
              S.addAssign(cS.mul(k));
              A.addAssign(cA.mul(k));
              B.addAssign(cB.mul(k));
              acc.addAssign(a);
            });
          });
        });
        const Uv = evalL1(u.skyU, N).toVar();
        const ao = clamp(S.x.add(dot(S.yzw, N)).max(0).add(acc.oneMinus().mul(Uv)).add(RATIO_EPS).div(Uv.add(RATIO_EPS)), 0, 1).toVar();
        const lum = max(dot(A.rgb, lumW()), 1e-5);
        const gi = A.rgb.mul(max(float(1).add(dot(vec3(A.w, B.x, B.y), N).div(lum)), 0)).toVar();
        // Inside a building's block (the rooms behind a hole): little fill, little bounce; less so
        // near open air (a wall or a section that came down a step or two away lets daylight in).
        const inside = float(0).toVar();
        const Q = P.add(N.mul(0.3)).toVar();
        const c = Q.xz.sub(u.mapOrigin).div(MAP_CELL[0]).toVar();
        If(c.x.greaterThanEqual(0).and(c.y.greaterThanEqual(0)).and(c.x.lessThan(MAP_N)).and(c.y.lessThan(MAP_N)).and(u.mapReady.greaterThan(0.5)), () => {
          const at = (q) => {
            const cc = ivec2(floor(q.xz.sub(u.mapOrigin).div(MAP_CELL[0]))).clamp(ivec2(0, 0), ivec2(MAP_N - 1, MAP_N - 1));
            return this.hgtRead.element(u.mapBase.add(cc.y.mul(MAP_N)).add(cc.x));
          };
          // Inside, and facing more of the inside (a meter along the normal is still in the block): a
          // floor or a wall of a room. A window set into the wall faces the street: not a room.
          const Q2 = P.add(N.mul(1.3));
          If(Q.y.lessThan(at(Q).sub(0.05)).and(Q2.y.lessThan(at(Q2).sub(0.05))), () => {
            const open = float(0).toVar();
            for (const [dx, dz, w] of [[1.5, 0, 1], [-1.5, 0, 1], [0, 1.5, 1], [0, -1.5, 1], [3, 0, 0.5], [-3, 0, 0.5], [0, 3, 0.5], [0, -3, 0.5]]) {
              const cc = ivec2(floor(c.add(vec2(dx / MAP_CELL[0], dz / MAP_CELL[0])))).clamp(ivec2(0, 0), ivec2(MAP_N - 1, MAP_N - 1));
              const hh = this.hgtRead.element(u.mapBase.add(cc.y.mul(MAP_N)).add(cc.x));
              open.addAssign(select(Q.y.greaterThan(hh), float(w), float(0)));
            }
            inside.assign(clamp(float(1).sub(open.div(3)), 0, 1));
          });
        });
        const seen = u.aoFloor.add(u.aoFloor.oneMinus().mul(ao.mul(u.aoStrength).add(u.aoStrength.oneMinus()))).mul(mix(float(1), u.interiorAo, inside));
        // The fill the material drew: the sky's light map (toward the six faces, weighted by the
        // normal: an ambient cube) and the hemisphere light (as three's HemisphereLightNode).
        const n2 = N.mul(N);
        const face = (k) => this.skyFill.load(ivec2(int(k), int(0))).rgb;
        const sky = face(select(N.y.greaterThanEqual(0), int(0), int(5))).mul(n2.y)
          .add(face(select(N.x.greaterThanEqual(0), int(1), int(2))).mul(n2.x))
          .add(face(select(N.z.greaterThanEqual(0), int(3), int(4))).mul(n2.z));
        const hemi = mix(u.hemiGround, u.hemiSky, N.y.mul(0.5).add(0.5));
        const fill = sky.add(hemi);
        const bounce = gi.mul(u.bounce).mul(mix(float(1), u.interiorGi, inside));
        // What is taken away is at most that share of the pixel itself: a decal (a stain, a scorch
        // mark) darkens the pixel but writes no base color, and the full fill of the street under
        // it taken from it had left a black blot.
        // And none of the light a surface gives off itself (lit windows and shop interiors, signs,
        // lamps, car lights: glow, the emitted luminance) is taken away.
        const hidden = seen.oneMinus();
        const lit = color.mul(clamp(float(1).sub(glow.div(max(dot(color, lumW()), 1e-4))), 0, 1));
        const less = min(base.mul(fill).mul(hidden).mul(1 / Math.PI), lit.mul(hidden));
        out.assign(base.mul(bounce).mul(1 / Math.PI).sub(less).mul(u.strength));
      });
      return out;
    })();
  }

  // ---- the proxy (gi-worker.js) -----------------------------------------------------------------

  #initWorker() {
    try {
      this.worker = new Worker(new URL('./gi-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('[gi] no worker, probe lighting off:', err);
      this.worker = null;
      return;
    }
    this.worker.onmessage = (ev) => this.#onWorker(ev.data);
    this.worker.onerror = (ev) => {
      this.stats.errors++;
      if (this.stats.errors < 4) console.warn('[gi] worker', ev.message ?? ev);
    };
  }

  #onWorker(msg) {
    if (msg.t === 'materials') {
      this.matAttr.array.set(msg.table);
      this.matAttr.needsUpdate = true;
      this.materials = true;
      this.mapsIn = [null, null];
      this.asked = [null, null];
      return;
    }
    if (msg.t === 'map') {
      if (this.asked[msg.map]?.seq !== msg.seq) return; // a newer build is on its way
      const t0 = performance.now();
      this.stats.buildMs = Math.round(t0 - this.asked[msg.map].at);
      this.asked[msg.map] = null;
      const m = msg.map;
      const slot = this.mapsIn[m] ? 1 - this.slots[m] : this.slots[m];
      const hOff = (m * 2 + slot) * MAP_FLOATS, iOff = (m * 2 + slot) * MAP_N * MAP_N;
      this.hgtAttr.array.set(msg.hgt, hOff);
      this.hgtAttr.addUpdateRange(hOff, MAP_FLOATS);
      this.hgtAttr.needsUpdate = true;
      this.idsAttr.array.set(msg.ids, iOff);
      this.idsAttr.addUpdateRange(iOff, MAP_N * MAP_N);
      this.idsAttr.needsUpdate = true;
      this.slots[m] = slot;
      this.mapsIn[m] = { ox: msg.ox, oz: msg.oz, seq: msg.seq, cx: msg.ox + (MAP_N * MAP_CELL[m]) / 2, cz: msg.oz + (MAP_N * MAP_CELL[m]) / 2 };
      this.u.mapBase[m].value = hOff;
      this.u.mapIdBase[m].value = iOff;
      this.u.mapOrigin[m].value.set(msg.ox, msg.oz);
      this.u.mapReady[m].value = 1;
      this.stats.maps++;
      this.stats.uploadMs = Math.max(this.stats.uploadMs ?? 0, +(performance.now() - t0).toFixed(2));
      return;
    }
    if (msg.t === 'patch') {
      const cur = this.mapsIn[msg.map];
      if (!cur || cur.seq !== msg.seq) return; // for a map no longer in use (the next build has it)
      const slot = this.slots[msg.map];
      const hOff = (msg.map * 2 + slot) * MAP_FLOATS, iOff = (msg.map * 2 + slot) * MAP_N * MAP_N;
      for (const [off, data] of msg.ranges) {
        this.hgtAttr.array.set(data, hOff + off);
        this.hgtAttr.addUpdateRange(hOff + off, data.length);
      }
      for (const [off, data] of msg.idRanges) {
        this.idsAttr.array.set(data, iOff + off);
        this.idsAttr.addUpdateRange(iOff + off, data.length);
      }
      this.hgtAttr.needsUpdate = true;
      this.idsAttr.needsUpdate = true;
      this.stats.patches++;
      this.stats.patchAt = performance.now();
      if (msg.map === 0) for (const box of msg.boxes) this.dirty.push({ box, until: this.time + DIRTY_FOR, reset: true });
      return;
    }
    if (msg.t === 'error') {
      this.stats.errors++;
      if (this.stats.errors < 6) console.warn('[gi] worker:', msg.message);
    }
  }

  /** The world's terrain, water and cities (to the worker when they change); damage records as they change. */
  #syncWorld() {
    const E = this.entities;
    if (!E || !this.worker) return;
    if (this.frame % 30 === 1) {
      const views = [...E.views.values()].filter((v) => v.kind === 'city' || v.kind === 'terrain' || v.kind === 'water');
      this.serial ??= new WeakMap();
      const sig = views.map((v) => {
        if (!this.serial.has(v)) this.serial.set(v, (this.serialN = (this.serialN ?? 0) + 1));
        return `${v.entity.id}:${this.serial.get(v)}`;
      }).join('|') || 'none';
      if (sig !== this.worldSig) {
        this.worldSig = sig;
        this.cityIds = new Set(views.filter((v) => v.kind === 'city').map((v) => v.entity.id));
        this.recs = new Map();
        const damage = {};
        for (const [key, rec] of Object.entries(destruction.state?.rec ?? {})) {
          if (!this.#isBuildingKey(key)) continue;
          this.recs.set(key, rec);
          if (rec?.data) damage[key] = rec.data;
        }
        try {
          this.worker.postMessage({
            t: 'world',
            cities: views.filter((v) => v.kind === 'city').map((v) => ({ id: v.entity.id, e: v.entity, y0: v.y0 ?? 0 })),
            terrains: views.filter((v) => v.kind === 'terrain').map((v) => v.entity),
            waters: views.filter((v) => v.kind === 'water').map((v) => v.entity),
            damage,
          });
        } catch (err) {
          console.warn('[gi] world', err);
        }
        this.materials = false;
        return;
      }
    }
    if (this.frame % 4 === 0 && this.cityIds?.size) {
      const rec = destruction.state?.rec ?? {};
      let changes = null;
      for (const [key, r] of Object.entries(rec)) {
        if (!this.#isBuildingKey(key) || this.recs.get(key) === r) continue;
        this.recs.set(key, r);
        (changes ??= {})[key] = r?.data ?? null;
      }
      for (const key of this.recs.keys()) {
        if (key in rec) continue;
        this.recs.delete(key);
        (changes ??= {})[key] = null;
      }
      if (changes) {
        this.worker.postMessage({ t: 'damage', changes });
        this.stats.damageAt = performance.now();
      }
    }
  }

  #isBuildingKey(key) {
    const i = key.indexOf('#b');
    return i > 0 && !!this.cityIds?.has(key.slice(0, i));
  }

  /** A map is built again around the camera when the camera has gone far enough from its center. */
  #maps(camera) {
    if (!this.materials) return;
    for (let m = 0; m < 2; m++) {
      if (this.asked[m]) continue;
      const cur = this.mapsIn[m];
      const x = camera.position.x, z = camera.position.z;
      if (cur && Math.max(Math.abs(x - cur.cx), Math.abs(z - cur.cz)) < MAP_MOVE[m]) continue;
      const s = MAP_SNAP[m];
      const ask = { cx: Math.round(x / s) * s, cz: Math.round(z / s) * s, seq: ++this.seq };
      this.asked[m] = { ...ask, at: performance.now() };
      this.worker.postMessage({ t: 'center', map: m, ...ask });
    }
  }

  // ---- per frame ----------------------------------------------------------------------------------

  /** Before the frame is drawn (main.js): follow the camera, trace this frame's probes. Never throws. */
  update(dt, camera) {
    try {
      this.#update(dt, camera);
    } catch (err) {
      this.u.strength.value = this.m.strength.value = look.gi = 0;
      this.failures = (this.failures ?? 0) + 1;
      if (this.failures <= 3) console.warn('[gi] update failed', err);
      if (this.failures >= 10) this._enabled = false; // something is broken: the plain look, not a broken frame
    }
  }

  #update(dt, camera) {
    this.frame++;
    this.time += dt;
    if (!this.worker) return;
    this.#syncWorld();
    if (!this.running || !camera) {
      this.u.strength.value = this.m.strength.value = look.gi = 0;
      return;
    }
    this.#maps(camera);
    const ready = this.u.mapReady[0].value > 0 && this.u.mapReady[1].value > 0 && this.materials && this.env.envTarget;
    if (!ready) {
      this.u.strength.value = this.m.strength.value = look.gi = 0;
      return;
    }
    // The first frames after it got ready do one new thing each (the sky's fill, placing the probe
    // grids, the first rays): none of them waits on another's first use.
    this.readyFrames = (this.readyFrames ?? 0) + 1;
    this.#envUniforms();
    if (this.readyFrames >= 2) this.#cascades(camera);
    if (this.readyFrames >= 3 && !this.debugNoTrace) this.#trace();
    this.strength = Math.min(1, this.strength + dt / 0.5);
    this.u.strength.value = this.strength;
    this.#materialUniforms();
  }

  /** The materials' copies of what they read. */
  #materialUniforms() {
    const u = this.u, m = this.m;
    m.strength.value = this.debugNoPixel ? 0 : u.strength.value;
    look.gi = u.strength.value; // auto exposure opens up a little more for the shade (realism.js)
    m.hemiSky.value.copy(u.hemiSky.value);
    m.hemiGround.value.copy(u.hemiGround.value);
    CASCADES.forEach((c, i) => m.cas[i].value.copy(u.cas[i].value));
    m.mapOrigin.value.copy(u.mapOrigin[0].value);
    m.mapBase.value = u.mapBase[0].value;
    m.mapReady.value = u.mapReady[0].value;
  }

  #envUniforms() {
    const env = this.env, u = this.u;
    const sun = env.sun;
    u.sunDir.value.subVectors(sun.position, sun.target.position).normalize();
    u.sunColor.value.copy(sun.color).multiplyScalar(sun.intensity);
    u.hemiSky.value.copy(env.hemi.color).multiplyScalar(env.hemi.intensity);
    u.hemiGround.value.copy(env.hemi.groundColor).multiplyScalar(env.hemi.intensity);
    u.envIntensity.value = this.scene.environmentIntensity ?? 1;
    const tex = env.envTarget?.texture;
    if (tex && this.envTex.value !== tex) this.envTex.value = tex;
    if (tex) u.envLod.value = Math.max(0, (tex.mipmaps?.length || 1) - 1);
    // The sky's fill toward the six faces, again when the sky was captured again (and now and then).
    if (tex && (this.envSeen !== env.envVersion || this.frame % 30 === 0)) {
      this.envSeen = env.envVersion;
      const R = this.renderer, prev = R.getRenderTarget(), mrt = R.getMRT();
      R.setRenderTarget(this.envRT);
      R.setMRT(null);
      this.envQuad.render(R);
      R.setRenderTarget(prev);
      R.setMRT(mrt);
    }
    // Lit windows: a warm glow at night (the walls' share of lit glass; gi-worker.js).
    u.glow.value.setRGB(1, 0.72, 0.45).multiplyScalar(this.tuneValues.glow * (env.night ?? 0));
    this.#tuneUniforms();
  }

  /** The look's day and night values (GI_TUNE), blended by how dark it is (env.night). */
  #tuneUniforms() {
    const t = this.tuneValues, k = Math.min(1, Math.max(0, this.env?.night ?? 0));
    for (const key of ['aoStrength', 'aoFloor', 'bounce']) this.m[key].value = t[key] + ((t[key + 'Night'] ?? t[key]) - t[key]) * k;
  }

  /** Each cascade's window around the camera; scrolled (shift kernels) when it moved. */
  #cascades(camera) {
    const R = this.renderer, u = this.u;
    const p = camera.position;
    const ground = this.entities ? this.entities.ground(p.x, p.z) : 0;
    CASCADES.forEach((c, ci) => {
      const [dx, dy, dz] = c.dims;
      const gx = Math.floor(p.x / c.sp) - dx / 2, gz = Math.floor(p.z / c.sp) - dz / 2;
      // The near one follows the camera up (rooftops, a climb); the others stay on the ground, where
      // what is seen from above is.
      let gy = ci === 0 ? Math.floor(Math.max(p.y - (dy * c.sp) / 2, ground - c.sp) / c.sp) : Math.floor((ground - c.sp) / c.sp);
      const was = this.windows[ci];
      if (was && ci > 0 && Math.abs(gy - was[1]) < 2) gy = was[1];
      if (was && was[0] === gx && was[1] === gy && was[2] === gz) return;
      const d = was ? [gx - was[0], gy - was[1], gz - was[2]] : [dx, dy, dz];
      u.shiftCas.value = ci;
      u.shiftD.value.set(...d);
      const groups = [Math.ceil(c.count / 64), 1, 1];
      R.compute(this.kShiftOut, groups);
      R.compute(this.kShiftIn, groups);
      this.windows[ci] = [gx, gy, gz];
      u.cas[ci].value.set(gx, gy, gz);
      this.stats.shifts++;
      // The probes that came in are traced first.
      for (let iz = 0; iz < dz; iz++) {
        for (let iy = 0; iy < dy; iy++) {
          for (let ix = 0; ix < dx; ix++) {
            const sx = ix + d[0], sy = iy + d[1], sz = iz + d[2];
            if (sx >= 0 && sy >= 0 && sz >= 0 && sx < dx && sy < dy && sz < dz) continue;
            this.fresh.push(c.base + (iz * dy + iy) * dx + ix);
          }
        }
      }
    });
    if (this.fresh.length > 40000) this.fresh.splice(0, this.fresh.length - 40000);
  }

  /** This frame's probes: new ones first, then those around changed buildings, then each cascade in turn. */
  #trace() {
    const cfg = GI_LEVELS[this.quality];
    const list = this.listAttr.array;
    const budget = Math.min(MAX_LIST, cfg.probes);
    let n = 0;
    while (n < budget && this.fresh.length) list[n++] = this.fresh.pop();
    this.#dirtyProbes();
    const dirtyMax = n + Math.floor((budget - n) * 0.6);
    while (n < dirtyMax && this.dirtyQueue.length) list[n++] = this.dirtyQueue.pop();
    const rest = budget - n;
    CASCADES.forEach((c, ci) => {
      const k = ci === CASCADES.length - 1 ? budget - n : Math.floor(rest * SHARE[ci]);
      for (let j = 0; j < k && n < budget; j++) {
        list[n++] = c.base + ((this.robin[ci] * 7919) % c.count);
        this.robin[ci] = (this.robin[ci] + 1) % c.count;
      }
    });
    if (!n) return;
    this.listAttr.clearUpdateRanges();
    this.listAttr.addUpdateRange(0, n);
    this.listAttr.needsUpdate = true;
    const lanes = cfg.rays;
    this.u.lanes.value = lanes;
    this.u.listCount.value = n;
    this.#rotation();
    this.renderer.compute(this.kUpdate, [Math.ceil(n / (64 / lanes)), 1, 1]);
    this.stats.probes = n;
    this.stats.rays = n * lanes;
    this.stats.dirtyLeft = this.dirtyQueue.length;
  }

  /** Probes in the boxes of buildings that just changed, queued (with a reset of their memory) while those are fresh. */
  #dirtyProbes() {
    if (!this.dirty.length) return;
    this.dirty = this.dirty.filter((d) => d.until > this.time);
    if (this.dirtyQueue.length) return; // the last round is still going
    for (const d of this.dirty) {
      const [x1, z1, x2, z2, top] = d.box;
      const flag = d.reset ? 0x80000000 : 0;
      d.reset = false;
      CASCADES.slice(0, 2).forEach((c, ci) => {
        const w = this.windows[ci];
        if (!w) return;
        const m = c.sp * 1.5;
        const a0 = Math.max(0, Math.floor((x1 - m) / c.sp) - w[0]), a1 = Math.min(c.dims[0] - 1, Math.ceil((x2 + m) / c.sp) - w[0]);
        const c0 = Math.max(0, Math.floor((z1 - m) / c.sp) - w[2]), c1 = Math.min(c.dims[2] - 1, Math.ceil((z2 + m) / c.sp) - w[2]);
        const b1 = Math.min(c.dims[1] - 1, Math.ceil((top + m) / c.sp) - w[1]);
        for (let iz = c0; iz <= c1; iz++) for (let iy = 0; iy <= b1; iy++) for (let ix = a0; ix <= a1; ix++) this.dirtyQueue.push(((c.base + (iz * c.dims[1] + iy) * c.dims[0] + ix) | flag) >>> 0);
      });
    }
    if (this.dirtyQueue.length > 20000) this.dirtyQueue.length = 20000;
  }

  /** A random rotation of the ray set each frame (over time each probe sees every direction). */
  #rotation() {
    const q = (this._q ??= new THREE.Quaternion());
    const u1 = Math.random(), u2 = Math.random() * Math.PI * 2, u3 = Math.random() * Math.PI * 2;
    const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
    q.set(a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3));
    const m4 = (this._m4 ??= new THREE.Matrix4()).makeRotationFromQuaternion(q);
    this.u.rot.value.setFromMatrix4(m4);
  }

  /**
   * Debugging (console, tests): traces rays through the proxy as the probes do. rays: [[ox, oy, oz,
   * dx, dy, dz], ...] (at most 64). Resolves to [[t, face, material id, hit], ...].
   */
  async debugTrace(rays) {
    if (!this.dbg) {
      const inAttr = new StorageBufferAttribute(new Float32Array(64 * 8), 4);
      const outAttr = new StorageBufferAttribute(new Float32Array(64 * 4), 4);
      const ins = storage(inAttr, 'vec4', 128).toReadOnly(), outs = storage(outAttr, 'vec4', 64);
      // (a function of its own: one with a layout is made once, and another shader using it would
      // lack the uniforms it reads)
      const trace = this.#traceFn();
      const k = Fn(() => {
        const i = int(globalId.x);
        const o = ins.element(i.mul(2)), d = ins.element(i.mul(2).add(1));
        outs.element(i).assign(trace(o.xyz, normalize(d.xyz), float(RAY_MAX)));
      })().computeKernel([64]);
      this.dbg = { inAttr, outAttr, k };
    }
    const { inAttr, outAttr, k } = this.dbg;
    inAttr.array.fill(0);
    rays.slice(0, 64).forEach((r, i) => inAttr.array.set([r[0], r[1], r[2], 0, r[3], r[4], r[5], 0], i * 8));
    inAttr.needsUpdate = true;
    this.renderer.compute(k, [1, 1, 1]);
    const out = new Float32Array(await this.renderer.getArrayBufferAsync(outAttr));
    return rays.slice(0, 64).map((_, i) => Array.from(out.slice(i * 4, i * 4 + 4)).map((x) => +x.toFixed(3)));
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    this.blank.dispose();
  }
}
