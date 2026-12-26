// Craters in city ground (docs/destruction.md), browser half. destruct-terrain.js loads this;
// server/destruct-terrain.js decides where they go.
//
//   '@pits'   Record "@pits", data.p = [[x, y, z, R, D, kind], ...] (destruct-ground.js): a blast broke
//             through a road, sidewalk, plaza or park. Each pit is:
//             - an opening: a jagged polygon of PIT.sides corners around (x, z), seeded by where it is,
//               kept off building footprints and inside the city;
//             - the hole: the city's ground surfaces (road, sidewalks, curbs, road paint, park grass, flat
//               street props, the flattened terrain under the city) drop their fragments inside the
//               openings: cutHoles() adds a test to their shaders (a uniform list of the nearest MAXP
//               openings and a small texture of their outlines, written only when pits change, so a
//               frame without changes costs nothing here);
//             - the pit under it (crater-patch.js buildPit, built in a worker): the cut face of the
//               surface layer straight down from the opening, a ledge, a rough bowl in the crushed-stone
//               base and the earth, scorched at the bottom. All pits are one mesh; water lies in their
//               bottoms while the weather is wet;
//             - the collider: the city's road and block boxes (physics.js) cut around the pits and a
//               heightfield over each, so players and cars dip in;
//             - rubble (destruct-marks.js, from pitList()): heaved slabs of the surface around the
//               opening, chunks thrown out, gravel in the bottom.
//   'fall'    A toppled building landing (blasts with src 'fall'): every browser that sees it land opens
//             a pit under each impact (pitFor(..., true): wider, shallower, grey with dust, no record)
//             that fills again while the debris sinks away (DEBRIS_LIFE, destruct-city.js) and closes;
//             what lasts is the crushed, patched mark in '@marks'. A reload or a late joiner sees what
//             is left after, as with the debris.
//
// Nothing here runs per frame while nothing changes (a check a second for new city meshes and the
// colliders, the weather's wetness compared). Under a hail of blasts the work is spread: the pits are
// drawn in meshes per 48 m cell (only a changed cell is made again, at most four times a second), the
// colliders follow half a second after the last change.
//
// The ground is only ever cut where a pit is drawn: an opening joins the shaders' list in the same frame
// its pit joins a drawn mesh, and leaves it when it leaves; a pit that cannot be built is not cut at all
// (its mark stays).

import * as THREE from 'three';
import { destruction } from './destruction.js';
import { hooks } from './interact-api.js';
import { pitsOf, pitFor, PIT, PIT_KINDS } from './destruct-ground.js';
import { zoneAt } from './zones.js';
import { CURB_H } from './city-layout.js';
import { rng, seedOf } from './destruct-data.js';
import { buildPit, pitRing, pitDepthAt, PIT_LEDGE } from './crater-patch.js';
import { GPU } from './gpu.js';
import { wet, state as weather } from './realism.js';

const NODES = GPU.on ? await import('three/webgpu') : null;
const TSL = GPU.on ? await import('three/tsl') : null;

const KEY = '@pits';
const K = PIT.sides;
const TAU = Math.PI * 2;
const MAXP = PIT.max; // openings the shaders test (the nearest to the camera when there are more)
const BAND = 8; // m under an opening's top that its cut reaches (deeper than the deepest pit)
const ZONE_KIND = { road: 0, parking: 0, intersection: 0, crosswalk: 0, sidewalk: 1, plaza: 1, building: 1, park: 2 };
const HEAL = { open: 0.45, fill: 0.85, close: 1 }; // a landing's pit: shares of DEBRIS_LIFE
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const r1 = (n) => Math.round(n * 10) / 10;
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

let E = null; // entities.js
let debrisLife = 15; // destruct-city.js DEBRIS_LIFE, once it is loaded
import('./destruct-city.js').then((m) => Number.isFinite(m.DEBRIS_LIFE) && (debrisLife = m.DEBRIS_LIFE)).catch(() => {});

const stats = { pits: 0, temp: 0, holes: 0, verts: 0, patched: 0, colliders: 0, scans: 0, max: {} };
function timed(name, fn) {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    if (!(stats.max[name] >= ms)) stats.max[name] = +ms.toFixed(2);
  }
}

// ---- the hole in the ground's shaders ---------------------------------------------------------------
//
// Opening i: head (x, z, r, top) in a uniform list: inside the circle of radius r, under top and less
// than BAND under it, a fragment is tested against the outline: K corners at the angles 2 pi k / K whose
// radii (shares of r, a byte each) are row i of a small texture, joined by straight edges.

const heads = Array.from({ length: MAXP }, () => new THREE.Vector4(0, 0, 0, -1e9));
const shapeData = new Uint8Array(K * MAXP);
const shapeTex = new THREE.DataTexture(shapeData, K / 4, MAXP, THREE.RGBAFormat, THREE.UnsignedByteType);
shapeTex.magFilter = shapeTex.minFilter = THREE.NearestFilter;
shapeTex.generateMipmaps = false;
shapeTex.needsUpdate = true;
const GLU = { pitHead: { value: heads }, pitCount: { value: 0 }, pitShape: { value: shapeTex } };
const T = TAU.toFixed(7);
const PIT_GLSL = /* glsl */ `
#define PIT_MAX ${MAXP}
#define PIT_K ${K}.0
uniform vec4 pitHead[ PIT_MAX ];
uniform float pitCount;
uniform sampler2D pitShape;
varying vec3 vPitPos;
float pitRadius( int i, float k ) {
  int x = int( k ) / 4;
  vec4 t = texelFetch( pitShape, ivec2( x, i ), 0 );
  float c = k - float( x * 4 );
  return c < 0.5 ? t.x : c < 1.5 ? t.y : c < 2.5 ? t.z : t.w;
}
bool pitCut( vec3 p ) {
  for ( int i = 0; i < PIT_MAX; i ++ ) {
    if ( float( i ) >= pitCount ) break;
    vec4 h = pitHead[ i ];
    vec2 d = p.xz - h.xy;
    float dd = dot( d, d );
    if ( dd >= h.z * h.z || p.y >= h.w || p.y <= h.w - ${BAND.toFixed(1)} ) continue;
    if ( dd < 1e-8 ) return true;
    float a = atan( d.y, d.x );
    if ( a < 0.0 ) a += ${T};
    float k0 = min( floor( a * ( PIT_K / ${T} ) ), PIT_K - 1.0 );
    float k1 = k0 + 1.0 >= PIT_K ? 0.0 : k0 + 1.0;
    float a0 = k0 * ( ${T} / PIT_K );
    float a1 = a0 + ${T} / PIT_K;
    vec2 v0 = vec2( cos( a0 ), sin( a0 ) ) * ( pitRadius( i, k0 ) * h.z );
    vec2 v1 = vec2( cos( a1 ), sin( a1 ) ) * ( pitRadius( i, k1 ) * h.z );
    vec2 e = v1 - v0;
    vec2 q = d - v0;
    if ( e.x * q.y - e.y * q.x >= 0.0 ) return true;
  }
  return false;
}
`;
const PIT_VERT = /* glsl */ `
  vec4 pitP = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    pitP = batchingMatrix * pitP;
  #endif
  #ifdef USE_INSTANCING
    pitP = instanceMatrix * pitP;
  #endif
  vPitPos = ( modelMatrix * pitP ).xyz;`;

/** Classic renderer: the test added to the material's shader (on top of whatever patches it has). */
function patchGL(m) {
  if (m.onBeforeCompile?.pits && m.customProgramCacheKey?.pits) return true;
  if (!(m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshBasicMaterial || m.isMeshDepthMaterial)) return false;
  const prev = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey;
  const fn = function (shader, renderer) {
    prev?.call(this, shader, renderer);
    Object.assign(shader.uniforms, GLU);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vPitPos;').replace('#include <project_vertex>', `#include <project_vertex>\n${PIT_VERT}`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${PIT_GLSL}`).replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n  if ( pitCut( vPitPos ) ) discard;');
  };
  fn.pits = true;
  const key = function () {
    return `${prevKey ? prevKey.call(this) : ''}|pits${MAXP}`;
  };
  key.pits = true;
  m.onBeforeCompile = fn;
  m.customProgramCacheKey = key;
  m.needsUpdate = true;
  return true;
}

// WebGPU: the same test as the material's mask (NodeMaterial.maskNode: false discards; the shadow pass
// honours it too). One node for every material.
const U = {};
let maskNode = null;
function holeMask() {
  if (maskNode) return maskNode;
  const { Fn, Loop, If, Break, float, int, ivec2, vec2, bool, uniform, uniformArray, textureLoad, positionWorld, atan, floor, min, cos, sin, dot, select } = TSL;
  U.heads = uniformArray(heads, 'vec4');
  U.count = uniform(0);
  // Every expression here involves a uniform or the fragment's position: Firefox's WGSL validator
  // rejects abstract-typed expressions made of literals only.
  const radius = (i, k) => {
    const x = floor(k.mul(0.25));
    const t = textureLoad(shapeTex, ivec2(int(x), i));
    const c = k.sub(x.mul(4));
    return select(c.lessThan(0.5), t.x, select(c.lessThan(1.5), t.y, select(c.lessThan(2.5), t.z, t.w)));
  };
  maskNode = Fn(() => {
    const p = positionWorld;
    const keep = bool(true).toVar();
    Loop({ start: int(0), end: int(MAXP), type: 'int', condition: '<' }, ({ i }) => {
      If(float(i).greaterThanEqual(U.count), () => {
        Break();
      });
      const h = U.heads.element(i);
      const d = p.xz.sub(h.xy).toVar();
      const dd = dot(d, d);
      If(dd.lessThan(h.z.mul(h.z)).and(p.y.lessThan(h.w)).and(p.y.greaterThan(h.w.sub(BAND))), () => {
        const a0 = atan(d.y, d.x.add(1e-7));
        const a = select(a0.lessThan(0), a0.add(TAU), a0);
        const k0 = min(floor(a.mul(K / TAU)), h.z.mul(0).add(K - 1)).toVar();
        const k1 = select(k0.add(1).greaterThanEqual(K), k0.mul(0), k0.add(1));
        const ang0 = k0.mul(TAU / K), ang1 = ang0.add(TAU / K);
        const v0 = vec2(cos(ang0), sin(ang0)).mul(radius(i, k0).mul(h.z)).toVar();
        const v1 = vec2(cos(ang1), sin(ang1)).mul(radius(i, k1).mul(h.z));
        const e = v1.sub(v0), q = d.sub(v0);
        If(e.x.mul(q.y).sub(e.y.mul(q.x)).greaterThanEqual(0), () => {
          keep.assign(false);
          Break();
        });
      });
    });
    return keep;
  })();
  return maskNode;
}

function patchGPU(m) {
  if (!m.isNodeMaterial) return false;
  const node = holeMask();
  if (m.maskNode === node) return true;
  if (m.maskNode) return false; // someone else's mask: left alone
  m.maskNode = node;
  m.needsUpdate = true;
  return true;
}

/**
 * Makes a material drop its fragments inside the pits' openings (city ground, the decals on it).
 * Safe to call again (a material whose shader patch was replaced since is patched again). False when
 * it cannot (a classic material on WebGPU, an unknown kind).
 */
export function cutHoles(m) {
  if (!m) return false;
  return GPU.on ? patchGPU(m) : patchGL(m);
}

/** A material of the renderer's kind ('standard' | 'basic') with the holes cut, for decals and the like. */
export function holeMaterial(type, params) {
  const C = GPU.on ? (type === 'basic' ? NODES.MeshBasicNodeMaterial : NODES.MeshStandardNodeMaterial) : type === 'basic' ? THREE.MeshBasicMaterial : THREE.MeshStandardMaterial;
  const m = new C(params);
  cutHoles(m);
  return m;
}

// Classic renderer: a mesh that casts shadows (the terrain under a city) casts none from inside the
// openings either.
let depthMat = null;
function depthMaterial() {
  if (!depthMat) {
    depthMat = new THREE.MeshDepthMaterial();
    patchGL(depthMat);
  }
  return depthMat;
}

// ---- what gets cut: the city's ground meshes and the terrain under it --------------------------------

// A view is looked through when it comes, then 1, 2, 4 ... 64 s later (its street props and textures
// arrive over time, a surface swap brings new materials), then every 64 s, and when the permanent pits
// changed (at most every 5 s). A mesh looked at and left out is not measured again.
const scanned = new Map(); // view -> { n (meshes patched), next (s), step (s) }
const notGround = new WeakSet();

/** Patches the ground-level meshes of a city view (and the terrain of a terrain view with a city on it). */
function scan(view) {
  let n = 0;
  const one = (o) => {
    let ok = false;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) ok = cutHoles(m) || ok;
    if (ok && !GPU.on && o.castShadow && !o.customDepthMaterial) o.customDepthMaterial = depthMaterial();
    if (ok) n++;
  };
  if (view.kind === 'terrain') {
    const cities = E.zoneCtx().cities;
    const e = view.entity, half = e.size / 2, [cx, cz] = e.center ?? [0, 0];
    if (cities.some((c) => Math.abs(c.e.center[0] - cx) < half && Math.abs(c.e.center[1] - cz) < half)) view.object.traverse((o) => o.isMesh && one(o));
  } else if (view.kind === 'city') {
    const y0 = view.y0 ?? 0;
    view.object.traverse((o) => {
      if (!o.isMesh || notGround.has(o)) return;
      if (o.isSkinnedMesh || o.userData.noPits || !o.geometry?.attributes?.position) return notGround.add(o);
      const g = o.geometry;
      // Most meshes (walls, rubble, props) are told apart by the sphere the renderer already has.
      const sp = g.boundingSphere;
      if (sp && !o.isInstancedMesh && (sp.center.y - sp.radius > y0 + 0.45 || sp.center.y + sp.radius < y0 - 2)) return notGround.add(o);
      if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox;
      if (bb.isEmpty()) return;
      if (o.isInstancedMesh) {
        // Flat street props (manholes, drains): a thin shape whose copies stand on the ground.
        if (bb.max.y - bb.min.y > 0.35) return notGround.add(o);
        if (!o.count) return;
        if (!(Math.abs(o.instanceMatrix.array[13] - y0) < 0.6)) return notGround.add(o);
      } else if (bb.max.y > y0 + 0.45 || bb.min.y < y0 - 2) return notGround.add(o); // city meshes are built in world space
      one(o);
    });
  }
  const old = scanned.get(view);
  const step = old ? Math.min(64, old.step * 2) : 1;
  scanned.set(view, { n, step, next: now() + step });
  return n;
}

/** Looks through the city and terrain views that are due (all of them with force). */
function scanAll(force = false) {
  if (!E) return;
  const t = now();
  let n = 0, any = false;
  for (const v of E.views.values()) {
    if (v.kind !== 'city' && v.kind !== 'terrain') continue;
    const sc = scanned.get(v);
    if (force || !sc || t >= sc.next) (n += scan(v)), (any = true);
    else n += sc.n;
  }
  for (const v of [...scanned.keys()]) if (E.views.get(v.entity?.id) !== v) scanned.delete(v);
  stats.patched = n;
  if (any) stats.scans++;
}

// ---- outlines -------------------------------------------------------------------------------------------

/** The city a point is in ({ e, L, y0 } of zones.js), or null. */
function cityAt(x, z) {
  for (const c of E.zoneCtx().cities) if (x >= c.L.x0 && x <= c.L.x0 + c.L.W && z >= c.L.z0 && z <= c.L.z0 + c.L.D) return c;
  return null;
}

/** Distance along a ray from (x, z) to where it enters a rectangle, Infinity if it never does; -1 from inside. */
function rayEnter(x, z, ux, uz, r) {
  let t0 = -Infinity, t1 = Infinity;
  for (const [o, u, lo, hi] of [[x, ux, r[0], r[2]], [z, uz, r[1], r[3]]]) {
    if (Math.abs(u) < 1e-9) {
      if (o < lo || o > hi) return Infinity;
      continue;
    }
    let a = (lo - o) / u, b = (hi - o) / u;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
  }
  if (t0 > t1 || t1 < 0) return Infinity;
  return t0 < 0 ? -1 : t0;
}

/**
 * The opening of a pit: { cx, cz, rMax, rAvg, q (K bytes: radius shares), r (K radii, m) }, the same on
 * every machine (seeded by where it is). A broad, uneven round (two or three slow lobes) with a jagged
 * edge whose teeth are about the same in meters whatever the size (a big crater is not a giant star).
 * Corners whose ray meets a building's footprint stop at its wall; all stay inside the city. Null when
 * the middle is inside a building.
 */
function outlineOf(x, z, R, city) {
  const r = rng(seedOf('pit', x, z));
  const J = clamp(0.35 / R, 0.03, 0.14);
  const p1 = r() * TAU, p2 = r() * TAU, a1 = 0.04 + 0.05 * r(), a2 = 0.02 + 0.04 * r();
  const rad = new Float64Array(K);
  for (let k = 0; k < K; k++) {
    const a = (k / K) * TAU;
    let f = 1 + a1 * Math.sin(2 * a + p1) + a2 * Math.sin(3 * a + p2) + (r() - 0.5) * 2 * J;
    if (r() < 0.12) f -= 2 * J; // a notch
    rad[k] = R * Math.max(0.5, f);
  }
  const reach = R * 1.5 + 0.5;
  const rects = [];
  if (city) {
    for (const b of city.L.blocks) {
      if (b.x2 < x - reach || b.x1 > x + reach || b.z2 < z - reach || b.z1 > z + reach) continue;
      for (const bl of b.buildings) if (!bl.hidden && !(bl.x2 < x - reach || bl.x1 > x + reach || bl.z2 < z - reach || bl.z1 > z + reach)) rects.push([bl.x1 - 0.05, bl.z1 - 0.05, bl.x2 + 0.05, bl.z2 + 0.05]);
    }
  }
  for (let k = 0; k < K; k++) {
    const a = (k / K) * TAU, ux = Math.cos(a), uz = Math.sin(a);
    for (const rc of rects) {
      const t = rayEnter(x, z, ux, uz, rc);
      if (t < 0) return null;
      if (t < rad[k]) rad[k] = Math.max(Math.min(0.12 * R, 0.6), t - 0.04);
    }
    if (city) {
      // Inside the city's footprint (beyond it lies the terrain, or nothing).
      const L = city.L;
      const tx = ux > 0 ? (L.x0 + L.W - x) / ux : ux < 0 ? (L.x0 - x) / ux : Infinity;
      const tz = uz > 0 ? (L.z0 + L.D - z) / uz : uz < 0 ? (L.z0 - z) / uz : Infinity;
      rad[k] = Math.min(rad[k], Math.max(0.3, Math.min(tx, tz) - 0.1));
    }
  }
  let rMax = 0;
  for (let k = 0; k < K; k++) rMax = Math.max(rMax, rad[k]);
  const q = new Uint8Array(K), rr = new Float64Array(K);
  let rAvg = 0;
  for (let k = 0; k < K; k++) {
    q[k] = Math.max(1, Math.round((255 * rad[k]) / rMax));
    rr[k] = (q[k] / 255) * rMax; // as the shader reads it
    rAvg += rr[k] / K;
  }
  return { cx: x, cz: z, rMax, rAvg, q, r: rr };
}

/** The opening's radius toward angle a (its polygon edge there). */
function edgeRadius(O, a) {
  a = ((a % TAU) + TAU) % TAU;
  const k0 = Math.min(K - 1, Math.floor((a * K) / TAU)), k1 = (k0 + 1) % K;
  const a0 = (k0 * TAU) / K, a1 = a0 + TAU / K;
  const v0x = Math.cos(a0) * O.r[k0], v0z = Math.sin(a0) * O.r[k0];
  const ex = Math.cos(a1) * O.r[k1] - v0x, ez = Math.sin(a1) * O.r[k1] - v0z;
  const ux = Math.cos(a), uz = Math.sin(a);
  const den = ux * ez - uz * ex;
  return Math.abs(den) < 1e-9 ? O.r[k0] : (v0x * ez - v0z * ex) / den;
}

/** Share of the opening's radius at which (x, z) lies (< 1 inside); s: how far it is open (closing). */
function shareOf(O, x, z, s = 1) {
  const dx = x - O.cx, dz = z - O.cz, d = Math.hypot(dx, dz);
  if (d > O.rMax * s) return Infinity;
  if (d < 1e-6) return 0;
  return d / (edgeRadius(O, Math.atan2(dz, dx)) * s);
}

/** The city surface at (x, z) (roads, block tops, park grass), and what it is. */
function surfaceAt(x, z) {
  const f = zoneAt(E.zoneCtx(), x, z);
  return { y: Number.isFinite(f.y) ? f.y : E.ground(x, z), kind: ZONE_KIND[f.zone] ?? 1, zone: f.zone };
}
const surfaceY = (x, z) => surfaceAt(x, z).y;

// ---- pits -------------------------------------------------------------------------------------------------

// key -> pit: { key, x, y, z, R, D, kind, temp, fire, O, yTop, L (mean layer), rim, rimKind, rimLayer,
//               state 'wait' | 'build' | 'ok' | 'off', geo (buildPit result), born (s, page time), live,
//               k (depth share: healing), s (opening share: closing), cell, mesh, wmesh (a landing's) }
const pits = new Map();
const drawn = new Set(); // pits whose mesh is drawn: the only ones the ground is cut for
let version = 0; // bumped when the drawn pits change (destruct-marks.js follows it)
let holesDirty = true, citySig = '';
const physDirty = new Map(); // city id -> { first, last } (s)
const now = () => performance.now() / 1000;

function makePit(key, P, temp, live) {
  const [x, y, z, R, D, kind] = P;
  return { key, x, y, z, R, D, kind, temp, fire: !temp, O: null, yTop: y + 0.06, L: 0.1, state: 'wait', geo: null, born: now(), live, k: 1, s: 1, cell: null, mesh: null, wmesh: null };
}

function dirtyPhysics(p) {
  const id = p && !p.temp ? cityAt(p.x, p.z)?.e.id : null;
  if (!id) return;
  const t = now(), d = physDirty.get(id);
  if (d) d.last = t;
  else physDirty.set(id, { first: t, last: t });
}

/** Works out the opening and its rim (where the surface is, what it is made of), or false (not drawn). */
function shape(p) {
  const city = cityAt(p.x, p.z);
  const at = surfaceAt(p.x, p.z);
  if (!city || at.zone === 'building' || !(at.zone in ZONE_KIND)) return false;
  const O = outlineOf(p.x, p.z, p.R, city);
  if (!O) return false;
  p.O = O;
  // Points along the edge: about 16 cm apart on a small pit, up to 60 cm on the biggest.
  const S = clamp(Math.ceil((TAU * O.rAvg) / K / clamp(0.16 + 0.02 * O.rAvg, 0.16, 0.6)), 1, 8);
  const M = K * S;
  const rim = new Float32Array(M * 3), rimKind = new Uint8Array(M), rimLayer = new Float32Array(M);
  const h = rng(seedOf('pit-rim', p.x, p.z));
  let top = p.y, sumL = 0;
  for (let k = 0; k < K; k++) {
    const a0 = (k / K) * TAU, a1 = ((k + 1) / K) * TAU, k1 = (k + 1) % K;
    const v0x = p.x + Math.cos(a0) * O.r[k], v0z = p.z + Math.sin(a0) * O.r[k];
    const v1x = p.x + Math.cos(a1) * O.r[k1], v1z = p.z + Math.sin(a1) * O.r[k1];
    for (let s = 0; s < S; s++) {
      const j = k * S + s, t = s / S;
      const x = v0x + (v1x - v0x) * t, z = v0z + (v1z - v0z) * t;
      const f = surfaceAt(x, z);
      rim.set([x, f.y, z], j * 3);
      rimKind[j] = f.kind;
      rimLayer[j] = f.kind === 0 ? 0.08 + 0.06 * h() : f.kind === 1 ? 0.11 + 0.02 * h() : 0.09 + 0.03 * h();
      top = Math.max(top, f.y);
      sumL += rimLayer[j];
    }
  }
  p.rim = rim;
  p.rimKind = rimKind;
  p.rimLayer = rimLayer;
  p.L = sumL / M;
  p.yTop = top + 0.06;
  return true;
}

/** The bowl's ring share f at distance d toward a direction whose opening is r away (pitRing inverted). */
function ringShare(d, r, rAvg) {
  let lo = 0, hi = 0.92;
  if (d >= pitRing(hi, r, rAvg)) return hi;
  for (let i = 0; i < 12; i++) {
    const m = (lo + hi) / 2;
    if (pitRing(m, r, rAvg) < d) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}

/** How far a pit lowers the ground at (x, z) (0 or less; smooth, no lumps). ys: the surface there. */
function dentBy(p, x, z, ys) {
  const dx = x - p.x, dz = z - p.z, d = Math.hypot(dx, dz) / p.s;
  if (d > p.O.rMax) return 0;
  const r = edgeRadius(p.O, Math.atan2(dz, dx)), e = r - d;
  if (e <= 0) return 0;
  const f = e < PIT_LEDGE ? 0.92 : ringShare(d, r, p.O.rAvg);
  return -pitDepthAt(e, f, p.D * p.k, p.L * p.k, ys, p.y, p.temp, p.O.rAvg);
}

/** How far the ground is lowered at (x, z) by the drawn pits (0 or less; smooth, no lumps). */
export function pitDent(x, z, { permanent = false } = {}) {
  let d = 0, ys = null;
  for (const p of drawn) {
    if (permanent && p.temp) continue;
    if (Math.abs(x - p.x) > p.O.rMax || Math.abs(z - p.z) > p.O.rMax) continue;
    ys ??= surfaceY(x, z);
    d = Math.min(d, dentBy(p, x, z, ys));
  }
  return d;
}

/** True when (x, z) lies in a drawn pit's opening. */
export function inPit(x, z) {
  for (const p of drawn) if (shareOf(p.O, x, z, p.s) < 1) return true;
  return false;
}

// The squares around the permanent pits' openings (the land's collider is lowered there: destruct-terrain.js).
let squares = [], squaresVersion = 0;
/** [[x0, z0, x1, z1], ...] around every permanent pit drawn. */
export const pitSquares = () => squares;
export const pitSquaresVersion = () => squaresVersion;
function writeSquares() {
  const next = [...drawn].filter((p) => !p.temp).map((p) => [p.x - p.O.rMax - 0.3, p.z - p.O.rMax - 0.3, p.x + p.O.rMax + 0.3, p.z + p.O.rMax + 0.3]);
  if (JSON.stringify(next) === JSON.stringify(squares)) return;
  squares = next;
  squaresVersion++;
}

/** The drawn pits, for their rubble (destruct-marks.js): [{ key, x, y, z, R, D, kind, temp, fire, O, born, live, k, s }]. */
export function pitList() {
  return [...drawn];
}
export const pitVersion = () => version;
/** The radius of a pit's opening toward angle a (m, before closing). */
export const pitEdge = (p, a) => edgeRadius(p.O, a);

// ---- building the meshes ----------------------------------------------------------------------------------

let worker = null, workerFailed = false, jobSeq = 0;
const jobs = new Map();
/** buildPit in the worker (crater-worker.js), or here without one. Resolves null when it cannot be built. */
function build(job) {
  const here = () => {
    try {
      return timed('build', () => buildPit(job));
    } catch (err) {
      console.warn('[destruct-pits] a pit could not be built', err);
      return null;
    }
  };
  if (!workerFailed && typeof Worker !== 'undefined') {
    try {
      if (!worker) {
        let url = '/js/crater-worker.js';
        try {
          url = import.meta.resolve('/js/crater-worker.js'); // the page's import map pins it to its content hash
        } catch {
          /* the plain URL */
        }
        worker = new Worker(url, { type: 'module', name: 'world-pits' });
        worker.onmessage = (e) => {
          const j = jobs.get(e.data?.id);
          if (!j) return;
          jobs.delete(e.data.id);
          j.resolve(e.data.error ? j.here() : e.data.result);
        };
        worker.onerror = (e) => {
          console.warn('[destruct-pits] worker failed, building on the main thread', e.message);
          workerFailed = true;
          worker = null;
          for (const j of jobs.values()) j.resolve(j.here());
          jobs.clear();
        };
      }
      return new Promise((resolve) => {
        const id = ++jobSeq;
        jobs.set(id, { job, resolve, here });
        worker.postMessage({ id, job });
      });
    } catch {
      workerFailed = true;
    }
  }
  return Promise.resolve(here());
}

function startBuild(p) {
  p.state = 'build';
  const gen = (p.gen = (p.gen ?? 0) + 1);
  build({ type: 'pit', cx: p.x, cy: p.y, cz: p.z, D: p.D, crush: p.temp, fire: p.fire, rAvg: p.O.rAvg, rim: p.rim, kind: p.rimKind, layer: p.rimLayer }).then((r) => {
    if (pits.get(p.key) !== p || p.gen !== gen) return;
    if (!r?.pos?.length || !r.index?.length) {
      // Never cut the ground over a pit that is not there: this one stays a mark.
      p.state = 'off';
      if (p.cell) dirtyCell(p);
      return;
    }
    p.geo = r;
    p.state = 'ok';
    if (p.temp) {
      tempMesh(p);
      holesDirty = true;
    } else dirtyCell(p);
  });
}

let pitMat = null, waterMat = null, grit = null;
/** A grey grit texture (gravel and crumbs) the vertex colors are drawn over. */
function gritTexture() {
  if (grit) return grit;
  const N = 256, c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d'), r = rng(seedOf('pit-grit'));
  g.fillStyle = '#c8c8c8';
  g.fillRect(0, 0, N, N);
  for (let i = 0; i < 2600; i++) {
    const s = 1 + r() * r() * 7, v = Math.round(90 + r() * 165);
    g.fillStyle = `rgba(${v},${v},${v},${0.35 + 0.6 * r()})`;
    const x = r() * N, y = r() * N;
    g.beginPath();
    g.ellipse(x, y, s, s * (0.5 + r() * 0.5), r() * TAU, 0, TAU);
    g.fill();
    // Wrap around so it tiles.
    if (x < s || y < s) {
      g.beginPath();
      g.ellipse(x + (x < s ? N : 0), y + (y < s ? N : 0), s, s * 0.7, 0, 0, TAU);
      g.fill();
    }
  }
  grit = new THREE.CanvasTexture(c);
  grit.wrapS = grit.wrapT = THREE.RepeatWrapping;
  grit.colorSpace = THREE.SRGBColorSpace;
  grit.anisotropy = 4;
  return grit;
}

function material() {
  if (!pitMat) {
    const params = { vertexColors: true, map: gritTexture(), roughness: 0.95, metalness: 0 };
    pitMat = wet(GPU.on ? new NODES.MeshStandardNodeMaterial(params) : new THREE.MeshStandardMaterial(params), { puddles: false, walls: 0.7 });
    pitMat.name = 'city pits';
  }
  return pitMat;
}

function waterMaterial() {
  if (!waterMat) {
    const params = { color: '#2a251f', roughness: 0.04, metalness: 0 };
    waterMat = GPU.on ? new NODES.MeshStandardNodeMaterial(params) : new THREE.MeshStandardMaterial(params);
    waterMat.name = 'pit water';
  }
  return waterMat;
}

function geometryOf(r, at = null) {
  const geo = new THREE.BufferGeometry();
  let pos = r.pos;
  if (at) {
    pos = pos.slice();
    for (let i = 0; i < pos.length; i += 3) (pos[i] -= at.x), (pos[i + 1] -= at.y), (pos[i + 2] -= at.z);
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(r.nrm, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(r.col, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(r.uv, 2));
  geo.setIndex(new THREE.BufferAttribute(r.index, 1));
  geo.computeBoundingSphere();
  return geo;
}

function waterGeometryOf(list, at = null) {
  const n = list.reduce((s, r) => s + (r.wpos ? r.wpos.length / 3 : 0), 0);
  if (!n) return null;
  const pos = new Float32Array(n * 3), idx = [];
  let v = 0;
  for (const r of list) {
    if (!r.wpos) continue;
    for (let i = 0; i < r.wpos.length; i += 3) pos.set([r.wpos[i] - (at?.x ?? 0), r.wpos[i + 1] - (at?.y ?? 0), r.wpos[i + 2] - (at?.z ?? 0)], v * 3 + i);
    for (const i of r.windex) idx.push(i + v);
    v += r.wpos.length / 3;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

let root = null;
function ensureRoot() {
  const scene = destruction.scene;
  if (!scene) return null;
  if (!root) {
    root = new THREE.Group();
    root.name = 'city pits';
  }
  if (root.parent !== scene) scene.add(root);
  return root;
}

function meshOf(geo, mat, name) {
  const m = new THREE.Mesh(geo, mat);
  m.name = name;
  m.castShadow = mat === pitMat;
  m.receiveShadow = true;
  m.userData.noPits = true;
  return m;
}

// The permanent pits, drawn in one mesh (and their water in another) per CELL x CELL m cell of where
// their middle is: a new pit makes its cell's mesh again, not all of them; each cell is culled on its own.
const CELL = 48;
const MERGE_EVERY = 0.25; // s between two rounds of making cells again (a hail of blasts)
const cells = new Map(); // "i,j" -> { mesh, water, pits: Set (drawn in it now), dirty }
let lastMerge = -Infinity;

function dirtyCell(p) {
  const key = p.cell ?? `${Math.floor(p.x / CELL)},${Math.floor(p.z / CELL)}`;
  p.cell = key;
  let c = cells.get(key);
  if (!c) cells.set(key, (c = { mesh: null, water: null, pits: new Set(), dirty: false }));
  c.dirty = true;
}

/** The dirty cells' meshes made again from their built pits; the pits in them are the drawn ones. */
function writeCells() {
  lastMerge = now();
  for (const [key, c] of cells) {
    if (!c.dirty) continue;
    c.dirty = false;
    for (const m of [c.mesh, c.water]) if (m) (m.removeFromParent(), m.geometry.dispose());
    c.mesh = c.water = null;
    for (const p of c.pits) drawn.delete(p);
    const list = [...pits.values()].filter((p) => !p.temp && p.cell === key && p.state === 'ok' && p.geo);
    // The colliders follow what is drawn (a pit that came or went).
    for (const p of list) if (!c.pits.has(p)) dirtyPhysics(p);
    for (const p of c.pits) if (!list.includes(p)) dirtyPhysics(p);
    c.pits = new Set(list);
    if (!list.length) {
      cells.delete(key);
      continue;
    }
    if (!ensureRoot()) {
      c.dirty = true;
      continue;
    }
    const nv = list.reduce((s, p) => s + p.geo.pos.length / 3, 0), ni = list.reduce((s, p) => s + p.geo.index.length, 0);
    const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Float32Array(nv * 3), uv = new Float32Array(nv * 2);
    const index = new (nv > 65535 ? Uint32Array : Uint16Array)(ni);
    let v = 0, q = 0;
    for (const { geo: r } of list) {
      pos.set(r.pos, v * 3);
      nrm.set(r.nrm, v * 3);
      col.set(r.col, v * 3);
      uv.set(r.uv, v * 2);
      for (let i = 0; i < r.index.length; i++) index[q++] = r.index[i] + v;
      v += r.pos.length / 3;
    }
    c.mesh = meshOf(geometryOf({ pos, nrm, col, uv, index }), material(), `city pits ${key}`);
    root.add(c.mesh);
    const wg = waterGeometryOf(list.map((p) => p.geo));
    if (wg) {
      c.water = meshOf(wg, waterMaterial(), `pit water ${key}`);
      c.water.visible = wetNow;
      root.add(c.water);
    }
    for (const p of list) drawn.add(p);
  }
  let verts = 0;
  for (const c of cells.values()) verts += c.mesh?.geometry.attributes.position.count ?? 0;
  stats.verts = verts;
  stats.cells = cells.size;
  holesDirty = true;
}

/** A landing's pit: a mesh of its own (it fills and closes), around its middle. */
function tempMesh(p) {
  dropTempMesh(p);
  if (!ensureRoot()) return;
  const at = new THREE.Vector3(p.x, p.y, p.z);
  p.mesh = meshOf(geometryOf(p.geo, at), material(), 'landing pit');
  p.mesh.position.copy(at);
  root.add(p.mesh);
  const wg = waterGeometryOf([p.geo], at);
  if (wg) {
    p.wmesh = meshOf(wg, waterMaterial(), 'landing pit water');
    p.wmesh.position.copy(at);
    p.wmesh.visible = wetNow;
    root.add(p.wmesh);
  }
  healMesh(p);
  drawn.add(p);
}

function dropTempMesh(p) {
  for (const m of [p.mesh, p.wmesh]) if (m) (m.removeFromParent(), m.geometry.dispose());
  p.mesh = p.wmesh = null;
  if (drawn.delete(p)) holesDirty = true;
}

function healMesh(p) {
  for (const m of [p.mesh, p.wmesh]) if (m) m.scale.set(p.s, Math.max(0.001, p.k), p.s);
}

// ---- the openings the shaders test ------------------------------------------------------------------------

const lastCam = new THREE.Vector3(Infinity, 0, 0);
let slots = []; // pits in the shaders' list, in order

/** The drawn pits' openings into the shaders' list (the nearest MAXP when there are more). */
function writeHoles(force) {
  if (!force && drawn.size <= MAXP) return false;
  const cam = destruction.camera?.position;
  if (!force && !(cam && cam.distanceTo(lastCam) > 12)) return false;
  if (cam) lastCam.copy(cam);
  const shown = [...drawn];
  if (shown.length > MAXP && cam) shown.sort((a, b) => Math.hypot(a.x - cam.x, a.z - cam.z) - a.R - (Math.hypot(b.x - cam.x, b.z - cam.z) - b.R));
  slots = shown.slice(0, MAXP);
  slots.forEach((p, i) => {
    heads[i].set(p.x, p.z, p.O.rMax * p.s, p.yTop);
    shapeData.set(p.O.q, i * K);
  });
  for (let i = slots.length; i < MAXP; i++) heads[i].set(0, 0, 0, -1e9);
  shapeTex.needsUpdate = true;
  GLU.pitCount.value = slots.length;
  if (U.count) U.count.value = slots.length;
  stats.holes = slots.length;
  return true;
}

// ---- the collider ---------------------------------------------------------------------------------------------
//
// physics.js gives a city a road box over its whole footprint (colliders[0]) and a box per block
// (colliders[1 + block index]). A box an opening's square overlaps is swapped for the pieces of it
// around the squares; each group of overlapping squares gets a heightfield: the city surface with the
// pits dug in (kept while its pits stay the same). Made again half a second after the last change (at
// most every 1.5 s under a hail of blasts).

const phys = new Map(); // city id -> { rec, swapped: Map(box index -> { b, holes (key), made: [colliders] }), fields: Map(group key -> collider), key }

function boxesOf(city) {
  const { L, y0 } = city;
  const out = [{ i: 0, box: [L.x0, y0 - 1, L.z0, L.x0 + L.W, y0 + 0.02, L.z0 + L.D], kind: 'road' }];
  L.blocks.forEach((b, bi) => out.push({ i: 1 + bi, box: [b.x1, y0 - 0.5, b.z1, b.x2, y0 + CURB_H, b.z2], kind: b.park ? 'park' : 'sidewalk' }));
  return out;
}

/** A rectangle [x1, z1, x2, z2] minus others: the rectangles left (strips along x, merged). */
function subtract(r, holes) {
  const hs = holes.filter((h) => h[0] < r[2] && h[2] > r[0] && h[1] < r[3] && h[3] > r[1]);
  if (!hs.length) return [r];
  const xs = [...new Set([r[0], r[2], ...hs.flatMap((h) => [h[0], h[2]]).filter((x) => x > r[0] && x < r[2])])].sort((a, b) => a - b);
  const out = [];
  let open = new Map(); // "z1,z2" -> rect being grown along x
  for (let i = 0; i + 1 < xs.length; i++) {
    const xa = xs[i], xb = xs[i + 1];
    const cover = hs.filter((h) => h[0] <= xa && h[2] >= xb).map((h) => [Math.max(r[1], h[1]), Math.min(r[3], h[3])]).sort((a, b) => a[0] - b[0]);
    const free = [];
    let z = r[1];
    for (const [a, b] of cover) {
      if (a > z) free.push([z, a]);
      z = Math.max(z, b);
    }
    if (z < r[3]) free.push([z, r[3]]);
    const next = new Map();
    for (const [a, b] of free) {
      const k = `${a},${b}`;
      const cur = open.get(k);
      if (cur) {
        cur[2] = xb;
        next.set(k, cur);
        open.delete(k);
      } else next.set(k, [xa, a, xb, b]);
    }
    for (const rc of open.values()) out.push(rc);
    open = next;
  }
  for (const rc of open.values()) out.push(rc);
  return out.filter((rc) => rc[2] - rc[0] > 0.01 && rc[3] - rc[1] > 0.01);
}

function cuboid(R, [x1, y1, z1, x2, y2, z2]) {
  return R.ColliderDesc.cuboid(Math.max(0.01, (x2 - x1) / 2), Math.max(0.01, (y2 - y1) / 2), Math.max(0.01, (z2 - z1) / 2)).setTranslation((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2);
}

/** The colliders of a city's ground with its pits in. True when done (or nothing to do). */
function syncPhysics(cityId) {
  const ph = hooks.physics;
  if (!ph?.ready || !E) return false;
  const rec = ph.recs?.get(cityId);
  const city = E.zoneCtx().cities.find((c) => c.e.id === cityId);
  if (!rec || rec.kind !== 'city' || !city || !rec.colliders?.length) return false;
  const R = ph.RAPIER;
  let P = phys.get(cityId);
  if (P && P.rec !== rec) P = null; // physics.js made the city again: the old ones went with it
  const list = [...drawn].filter((p) => !p.temp && cityAt(p.x, p.z) === city);
  const key = list.map((p) => p.key).sort().join(';');
  if (P && P.key === key) return true;
  const t0 = performance.now();
  const drop = (c) => {
    const i = rec.colliders.indexOf(c);
    if (i >= 0) rec.colliders.splice(i, 1);
    ph.removeFixed(c);
  };
  const fields = P?.fields ?? new Map(), swapped = P?.swapped ?? new Map();
  P = { rec, swapped: new Map(), fields: new Map(), key };
  phys.set(cityId, P);
  // Squares around the openings, merged where they overlap.
  const groups = list.map((p) => ({ r: [p.x - p.O.rMax - 0.25, p.z - p.O.rMax - 0.25, p.x + p.O.rMax + 0.25, p.z + p.O.rMax + 0.25], ps: [p] }));
  for (let merged = true; merged; ) {
    merged = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i].r, b = groups[j].r;
        if (a[0] > b[2] || b[0] > a[2] || a[1] > b[3] || b[1] > a[3]) continue;
        groups[i] = { r: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])], ps: [...groups[i].ps, ...groups[j].ps] };
        groups.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  const holes = groups.map((g) => g.r);
  // Each box cut around the squares over it: only a box whose squares changed is cut again.
  for (const b of boxesOf(city)) {
    const [x1, y1, z1, x2, y2, z2] = b.box;
    const over = holes.filter((h) => h[0] < x2 && h[2] > x1 && h[1] < z2 && h[3] > z1);
    const hk = over.map((h) => h.join(',')).sort().join(';');
    const was = swapped.get(b.i);
    swapped.delete(b.i);
    if (was && was.holes === hk) {
      P.swapped.set(b.i, was);
      continue;
    }
    if (was) {
      // Its old pieces go (the first one holds the box's slot); with no square over it, the box is back.
      for (const c of was.made.slice(1)) drop(c);
      if (rec.colliders[b.i] === was.made[0]) ph.removeFixed(was.made[0]);
      rec.colliders[b.i] = over.length ? null : ph.addFixed(cuboid(R, b.box), { id: cityId, kind: b.kind });
    }
    if (!over.length) continue;
    const old = rec.colliders[b.i];
    if (old === undefined) continue;
    if (old) ph.removeFixed(old);
    const made = subtract([x1, z1, x2, z2], over).map((rc) => ph.addFixed(cuboid(R, [rc[0], y1, rc[1], rc[2], y2, rc[3]]), { id: cityId, kind: b.kind }));
    // (a box wholly inside a square leaves nothing: a thin stand-in far below keeps the slot)
    if (!made.length) made.push(ph.addFixed(cuboid(R, [x1, y1 - 200, z1, x1 + 0.02, y1 - 199.9, z1 + 0.02]), { id: cityId, kind: b.kind }));
    rec.colliders[b.i] = made[0];
    for (const c of made.slice(1)) rec.colliders.push(c);
    P.swapped.set(b.i, { b, holes: hk, made });
  }
  for (const [i, was] of swapped) {
    // (a box no longer in the city's list: its pieces go)
    for (const c of was.made.slice(1)) drop(c);
    if (rec.colliders[i] === was.made[0]) rec.colliders[i] = ph.addFixed(cuboid(R, was.b.box), { id: cityId, kind: was.b.kind }), ph.removeFixed(was.made[0]);
  }
  for (const g of groups) {
    const gk = `${g.r.join(',')}|${g.ps.map((p) => p.key).sort().join(';')}`;
    let c = fields.get(gk);
    if (c) fields.delete(gk);
    else {
      const [x1, z1, x2, z2] = g.r;
      const w = x2 - x1, d = z2 - z1;
      const cell = Math.max(0.25, Math.max(w, d) / 80);
      const cols = clamp(Math.ceil(w / cell), 4, 120), rows = clamp(Math.ceil(d / cell), 4, 120);
      const H = new Float32Array((cols + 1) * (rows + 1));
      for (let ci = 0; ci <= cols; ci++) {
        const x = x1 + (ci / cols) * w;
        for (let ri = 0; ri <= rows; ri++) {
          const z = z1 + (ri / rows) * d;
          const ys = surfaceY(x, z);
          let dent = 0;
          for (const p of g.ps) dent = Math.min(dent, dentBy(p, x, z, ys));
          H[ci * (rows + 1) + ri] = ys + dent;
        }
      }
      const kind = { a: 'road', p: 'sidewalk', g: 'park' }[g.ps[0].kind] ?? 'road';
      c = ph.addFixed(R.ColliderDesc.heightfield(rows, cols, H, { x: w, y: 1, z: d }, R.HeightFieldFlags.FIX_INTERNAL_EDGES).setTranslation(x1 + w / 2, 0, z1 + d / 2), { id: cityId, kind });
      rec.colliders.push(c);
    }
    P.fields.set(gk, c);
  }
  for (const c of fields.values()) drop(c); // groups that are gone
  stats.colliders = [...phys.values()].reduce((n, x) => n + [...x.swapped.values()].reduce((m, w) => m + w.made.length, 0) + x.fields.size, 0);
  const ms = performance.now() - t0;
  if (!(stats.max.physics >= ms)) stats.max.physics = +ms.toFixed(2);
  // Things resting on the old ground wake up and fall in.
  for (const r of ph.dynamic ?? []) r.body?.wakeUp?.();
  return true;
}

// ---- records and events ---------------------------------------------------------------------------------------

/** A new list of permanent pits (the record): the ones that stay are kept, new ones built. */
function setPits(list, live) {
  const want = new Map(list.map((P) => [`p:${P.join(',')}`, P]));
  for (const p of [...pits.values()]) {
    if (p.temp || want.has(p.key)) continue;
    pits.delete(p.key);
    if (p.cell) dirtyCell(p);
    dirtyPhysics(p);
  }
  for (const [key, P] of want) {
    if (pits.has(key)) continue;
    const p = makePit(key, P, false, live);
    pits.set(key, p);
    dirtyPhysics(p);
  }
  stats.pits = list.length;
}

/** A building landing (src 'fall'): a pit under the impact that fills again. Close to one already open, that one grows. */
function landing(ev) {
  if (!E || !destruction.on || destruction.isProtected(KEY) || destruction.isProtected('@marks')) return;
  const [x, y, z] = ev.p;
  const f = zoneAt(E.zoneCtx(), x, z);
  const kind = PIT_KINDS[f.zone];
  if (!kind || destruction.isProtected(f.id) || !Number.isFinite(f.y)) return;
  const s = pitFor(ev, y - f.y, kind, true);
  if (!s) return;
  const P = [r1(x), f.y, r1(z), s[0], s[1], kind];
  for (const p of pits.values()) {
    if (!p.temp || Math.abs(p.y - P[1]) > 0.3 || Math.hypot(p.x - P[0], p.z - P[2]) > 0.6 * Math.max(p.R, P[3])) continue;
    // Grows where it is (its opening's seed stays), and fills later.
    p.R = Math.min(PIT.maxRadius, Math.max(p.R, P[3]) + 0.2 * Math.min(p.R, P[3]));
    p.D = Math.max(p.D, P[4]);
    p.born = now();
    p.state = 'wait';
    return;
  }
  const key = `t:${seedOf(ev.s, x, z)}`;
  pits.set(key, makePit(key, P, true, true));
}

/** A landing's pit as time goes: open, filling while the debris sinks, closing; gone at the end. */
function heal(p, t) {
  const L = debrisLife;
  const u = t / L;
  if (u >= HEAL.close) return false;
  const k = u < HEAL.open ? 1 : u < HEAL.fill ? 1 - 0.85 * smooth((u - HEAL.open) / (HEAL.fill - HEAL.open)) : 0.15 * (1 - smooth((u - HEAL.fill) / (HEAL.close - HEAL.fill)));
  const s = u < HEAL.fill ? 1 : 1 - smooth((u - HEAL.fill) / (HEAL.close - HEAL.fill));
  if (k !== p.k || s !== p.s) {
    p.k = k;
    p.s = s;
    healMesh(p);
    return 'moved';
  }
  return true;
}

// ---- every frame -------------------------------------------------------------------------------------------------

const BUDGET = 2; // ms a frame for working out openings (a reload: all at once)
let rush = false, nextCheck = 0, wetNow = false, warmT = 0, warmed = false;
const warmKept = [];

function step(dt) {
  if (E !== destruction.entities) install();
  if (!E || !ensureRoot()) return;
  const t = now();
  // Openings to work out and pits to build.
  const end = performance.now() + (rush ? 200 : BUDGET);
  const rushing = rush;
  rush = false;
  let first = true;
  for (const p of pits.values()) {
    if (p.state !== 'wait' || (!first && performance.now() > end)) continue;
    first = false;
    if (!timed('shape', () => shape(p))) {
      p.state = 'off';
      if (p.temp) dropTempMesh(p);
      else if (p.cell) dirtyCell(p);
      continue;
    }
    startBuild(p);
  }
  // Landings' pits heal.
  let moved = false;
  for (const p of [...pits.values()]) {
    if (!p.temp) continue;
    const h = heal(p, t - p.born);
    if (h === false) {
      dropTempMesh(p);
      pits.delete(p.key);
    } else if (h === 'moved' && drawn.has(p)) moved = true;
  }
  // The cells whose pits changed (at most four times a second; a snapshot at once).
  if (rushing || t - lastMerge >= MERGE_EVERY) {
    for (const c of cells.values()) {
      if (!c.dirty) continue;
      timed('merge', () => writeCells());
      break;
    }
  }
  if (holesDirty) {
    holesDirty = false;
    version++;
    timed('holes', () => writeHoles(true));
  } else if (!writeHoles(false) && moved) {
    // Closing openings: only their radii.
    slots.forEach((p, i) => (heads[i].z = p.O.rMax * p.s));
  }
  // Water in the bottoms while it is wet.
  const w = (weather.wetness ?? 0) > 0.3;
  if (w !== wetNow) {
    wetNow = w;
    for (const c of cells.values()) if (c.water) c.water.visible = w;
    for (const p of pits.values()) if (p.wmesh) p.wmesh.visible = w;
  }
  // The colliders, half a second after the last change (1.5 s at most under a hail of blasts).
  if (physDirty.size && hooks.physics?.ready) {
    let synced = false;
    for (const [id, d] of [...physDirty]) {
      if (!rushing && t - d.last < 0.5 && t - d.first < 1.5) continue;
      if (syncPhysics(id) || !E.zoneCtx().cities.some((c) => c.e.id === id)) {
        physDirty.delete(id);
        synced = true;
      }
    }
    if (synced) writeSquares();
  }
  // Now and then: new city meshes to cut, the colliders, the cities themselves.
  if (t >= nextCheck) {
    nextCheck = t + 1;
    const sig = E.zoneCtx().cities.map((c) => `${c.e.id}:${c.y0}:${c.L.W}:${c.L.D}:${c.L.x0}:${c.L.z0}`).join('|');
    if (sig !== citySig) {
      // Cities came, went or moved: every opening again.
      citySig = sig;
      for (const p of pits.values()) {
        if (p.temp) continue;
        p.state = 'wait';
        if (p.cell) dirtyCell(p);
        dirtyPhysics(p);
      }
      for (const id of phys.keys()) physDirty.set(id, { first: t, last: t });
    }
    // Views due for a look (a material that came since is cut too).
    timed('scan', () => scanAll(false));
    for (const [id, P] of phys) if (hooks.physics?.recs?.get(id) !== P.rec && !physDirty.has(id)) physDirty.set(id, { first: t, last: t - 1 });
    stats.temp = 0;
    for (const p of pits.values()) if (p.temp) stats.temp++;
  }
  // The pits' own shaders made while nothing happens (a few seconds after the world is up).
  if (!warmed && destruction.loaded && destruction.on && (warmT += dt) > 5) prewarm();
}

/**
 * A degenerate pit and its water, kept hidden in the scene and compiled in the background
 * (destruction.keep: also with a new graphics level or new lights; their shadow casters drawn into the
 * shadow maps for a frame), so their shaders are made before a blast needs them. (Drawn for one frame
 * right after load, they had been made before the city's lamps were lit: made again by the first blast.)
 */
function prewarm() {
  warmed = true;
  const geo = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2));
    g.setIndex([0, 1, 2]);
    return g;
  };
  const g = new THREE.Group();
  g.name = 'city pits warm-up';
  for (const m of [meshOf(geo(), material(), 'warm'), meshOf(geo(), waterMaterial(), 'warm water')]) {
    m.frustumCulled = false;
    g.add(m);
  }
  warmKept.push(g);
  destruction.keep(g);
}

// ---- installing ------------------------------------------------------------------------------------------------

function onView(view) {
  if (view.kind === 'city' || view.kind === 'terrain') scan(view);
  if (view.kind === 'city') physDirty.set(view.entity.id, { first: now(), last: now() - 1 });
}

function install() {
  E = destruction.entities;
  if (!E) return false;
  if (!E.viewHooks?.has(onView)) {
    E.viewHooks?.add(onView);
    for (const v of E.views.values()) onView(v);
  }
  return true;
}

install();
destruction.register(KEY, {
  records(changes, { live }) {
    if (!E) install();
    for (const c of changes) if (c.key === KEY) setPits(pitsOf(c.rec), live);
    if (!live) rush = true;
  },
  event(ev) {
    if (ev?.t === 'blast' && ev.src === 'fall' && Array.isArray(ev.p)) landing(ev);
  },
  update(dt) {
    step(Math.min(0.1, dt));
  },
});

/** For tests and the perf overlay. */
export function pitStats() {
  return { ...stats, shown: drawn.size, waiting: [...pits.values()].filter((p) => p.state === 'wait' || p.state === 'build').length, version };
}
if (typeof window !== 'undefined') {
  window.__destructPits = {
    stats: pitStats, pits, drawn, heads, shapeData, pitDent, inPit, scanAll,
    /** Tests: how many openings the shaders test (n), without changing anything else. */
    testHoles(n) {
      GLU.pitCount.value = n;
      if (U.count) U.count.value = n;
    },
    root: () => root,
  };
}
