// Destruction, client core (docs/destruction.md). The server owns the damage state; this keeps a
// copy, hands every change to the module of that kind of thing (placed objects: destruct-object.js;
// terrain, cities, street props: their own modules) and runs what is local and cosmetic:
//
//   destruction (also hooks.destruction)
//     register(kind, { records(changes, { live, ev }), event(ev), update(dt), impact(hit, action) })
//     recordsOf(entityId) -> [{ key, part, rec }]      on, isProtected(key), materialOf(key, fallback)
//     impact(hit, action)                              equip.js: a shot / swing landed (cosmetic, local)
//     repair(key | null)                               asks the server (builders only)
//   fracture(input) -> Promise<chunks>                 the cut, in a Web Worker (fracture-worker.js)
//   fractureObject(root, opts) -> Promise<pieces>      a three.js object cut into chunk groups
//   debris.add(mesh, opts) / debris.free()             flying pieces under one budget, then rubble or gone
//   puffs.dust(at, opts) / puffs.smoke(at, opts)       dust, smoke and sparks (cosmetic, budgeted)
//   capMaterial(mat)                                   the plain material of cut faces
//   wreck(root, { seed, dir, power, live })            the "wrecked" look for things a cut looks wrong on
//   partOfCollider(info)                               the hit `part` a physics collider stands for

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { MATERIALS, rng, seedOf } from './destruct-data.js';
import { compile, forScene, ready as compileQueueReady, busy as compileBusy } from './compile-queue.js';

/**
 * A stand-in geometry with the vertex layout of `src` (every attribute: name, size, array type,
 * normalization, interleaving) and one degenerate triangle: drawn, it shows nothing, and it builds the
 * pipelines `src` draws with (keep()).
 */
export function standIn(src) {
  const geo = new THREE.BufferGeometry();
  const shared = new Map(); // source InterleavedBuffer -> its copy
  for (const [name, a] of Object.entries(src.attributes)) {
    if (a.isInterleavedBufferAttribute) {
      let ib = shared.get(a.data);
      if (!ib) shared.set(a.data, (ib = new THREE.InterleavedBuffer(new a.data.array.constructor(3 * a.data.stride), a.data.stride)));
      geo.setAttribute(name, new THREE.InterleavedBufferAttribute(ib, a.itemSize, a.offset, a.normalized));
    } else geo.setAttribute(name, new THREE.BufferAttribute(new a.array.constructor(3 * a.itemSize), a.itemSize, a.normalized));
  }
  geo.setIndex([0, 1, 2]);
  return geo;
}

export { MATERIALS, rng, seedOf };

const baseOf = (key) => {
  const i = key.indexOf('#');
  return i < 0 ? key : key.slice(0, i);
};
const partOf = (key) => {
  const i = key.indexOf('#');
  return i < 0 ? null : key.slice(i + 1);
};

// ---- the state and the kinds ---------------------------------------------------------------------

class Destruction {
  #compiling = Promise.resolve(); // warm(): one compileAsync at a time

  constructor() {
    this.handlers = new Map(); // kind -> handler
    this.state = { on: true, strength: 50, rec: {}, protect: {}, mat: {} };
    this.loaded = false;
    this.scene = null;
    this.entities = null;
    this.camera = null;
    this.send = () => {};
    hooks.destruction = this;
  }

  /** main.js: the scene, the entities (views), the camera, the renderer and the server connection. */
  init({ scene, entities, camera, renderer = null, send }) {
    Object.assign(this, { scene, entities, camera, renderer, send });
    debris.scene = scene;
    puffs.scene = scene;
    loadKindModules();
  }

  get on() {
    return this.state.on !== false;
  }

  /** The world's destruction strength, 0 (gentle) to 100 (wild), 50 by default (server/destruction.js strengthPower). */
  get strength() {
    return Number.isFinite(this.state.strength) ? this.state.strength : 50;
  }

  /** Builders: set the strength (the server checks who may) or switch destruction on / off. */
  setStrength(v) {
    this.send({ t: 'destruction', do: 'strength', v: Math.round(Math.min(100, Math.max(0, +v || 0))) });
  }

  setOn(on) {
    this.send({ t: 'destruction', do: on ? 'on' : 'off' });
  }

  /** A kind's client half (docs/destruction.md 4). It gets the records already known at once. */
  register(kind, handler) {
    this.handlers.set(kind, handler);
    if (!this.loaded) return;
    const changes = Object.entries(this.state.rec).map(([key, rec]) => this.#change(key, rec, null)).filter((c) => this.#kindOf(c) === kind);
    if (changes.length) this.#call(handler, 'records', changes, { live: false, ev: [] });
  }

  recordsOf(id) {
    const out = [];
    for (const [key, rec] of Object.entries(this.state.rec)) if (baseOf(key) === id) out.push({ key, part: partOf(key), rec });
    return out;
  }

  record(key) {
    return this.state.rec[key] ?? null;
  }

  isProtected(key) {
    return !!(this.state.protect[key] || this.state.protect[baseOf(key)]);
  }

  materialOf(key, fallback = null) {
    return this.state.mat[key] ?? this.state.mat[baseOf(key)] ?? fallback;
  }

  /**
   * Compiles what `object` draws with before it is shown (renderer.compileAsync), so new materials and
   * vertex layouts (cut chunks, charred looks) do not stall the frame they first appear in. Resolves
   * when done, or after maxMs whatever happens. all: hidden parts too (compile-queue.js).
   */
  warm(object, maxMs = 1500, all = false) {
    const R = this.renderer;
    if (!R?.compileAsync || !this.camera) return Promise.resolve();
    // WebGPU: through the shared compile queue (compile-queue.js), one compile at a time with every
    // other one (overlapping compiles put back each other's stale renderer state and the screen
    // stopped updating), and for the scene pass the scene is drawn in now (compiled for the screen,
    // as before, it served only the low level).
    if (compileQueueReady()) return forScene(object, this.camera, { scene: this.scene, maxMs, all });
    const run = this.#compiling.then(() => R.compileAsync(object, this.camera, this.scene)).catch(() => {});
    this.#compiling = run;
    let timer;
    return Promise.race([run, new Promise((r) => (timer = setTimeout(r, maxMs)))]).finally(() => clearTimeout(timer));
  }

  /**
   * Keeps a warm-up group (stand-ins of what damage will draw: destruct-*.js) so its pipelines stay
   * built. three frees a pipeline with the last thing that drew with it, and the warm-ups had freed
   * their stand-ins right after (geometries disposed, or the group taken out): the first real hole,
   * wreck or crater then built them again in its own frame, 0.1 s to over a second. Kept hidden in the
   * scene (nothing drawn; a new graphics level compiles them with everything else, post-gpu.js), compiled
   * now in the background, then each shadow caster shown for one frame at the camera (#touch): a
   * compile does not reach the shadow maps. Stand-ins are degenerate (standIn) and never raycast.
   * Resolves when compiled.
   */
  keep(object, maxMs = 20000) {
    const scene = this.scene;
    if (!scene) return Promise.resolve();
    if (!this.kept) {
      this.kept = new THREE.Group();
      this.kept.name = 'destruction warm-up (kept)';
      this.kept.visible = false;
    }
    if (this.kept.parent !== scene) scene.add(this.kept);
    const casters = [];
    object.traverse((o) => {
      o.frustumCulled = false;
      o.raycast = () => {};
      if ((o.isMesh || o.isLine) && o.castShadow) casters.push(o);
    });
    this.kept.add(object);
    return this.warm(object, maxMs, true)
      .then(() => this.#warmProbe(object, maxMs))
      .then(() => {
        (this.touchQueue ??= []).push(...casters);
      });
  }

  /**
   * The reflection probes draw the world into faces of their own (reflect-probe.js, the water's probe):
   * a wreck, a crater or a collapse caught by a capture built its pipelines for those in that frame
   * (0.15-0.5 s). Compiled ahead for a 1x1 target with the faces' attachments (half-float color, depth:
   * a pipeline depends on the formats, not the size).
   */
  #warmProbe(object, maxMs) {
    if (!compileQueueReady() || !this.camera || !this.scene) return Promise.resolve();
    this.probeRT ??= new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(1, 1) });
    return compile(object, this.camera, { scene: this.scene, target: this.probeRT, all: true, maxMs });
  }

  /**
   * One or two kept shadow casters a frame, shown at the camera (in the nearest shadow cascade) for
   * that frame and put back: their shadow pipelines are made then (depth only, cheap), not in the
   * frame of the first real break. Waits while background compiles run.
   */
  #touch() {
    if (this.touching) {
      for (const [o, parent] of this.touching) parent.add(o);
      this.touching = null;
      this.touchWait = 2;
      return;
    }
    if (!this.touchQueue?.length || !this.scene || !this.camera || (this.touchWait = (this.touchWait ?? 0) - 1) > 0 || compileBusy()) return;
    if (!this.touchGroup) {
      this.touchGroup = new THREE.Group();
      this.touchGroup.name = 'destruction warm-up (shadows)';
    }
    if (this.touchGroup.parent !== this.scene) this.scene.add(this.touchGroup);
    this.touchGroup.position.copy(this.camera.position);
    this.touching = [];
    while (this.touching.length < 2 && this.touchQueue.length) {
      const o = this.touchQueue.shift();
      if (!o.parent) continue;
      this.touching.push([o, o.parent]);
      this.touchGroup.add(o);
    }
    if (!this.touching.length) this.touching = null;
  }

  /**
   * The materials destruction brings in (cut faces, dust, sparks) compiled once while nothing
   * happens, so the first break does not wait for a shader (kept: keep()). (The chunks themselves keep
   * their model's vertex layout and draw with its compiled shaders.)
   */
  #prewarm() {
    const g = new THREE.Group();
    g.name = 'destruction warm-up';
    const box = standIn(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    for (const mat of Object.keys(MATERIALS)) {
      const m = new THREE.Mesh(box, capMaterial(mat));
      m.castShadow = m.receiveShadow = !m.material.transparent;
      g.add(m);
    }
    for (const [color, add] of [['#bdb5a6', false], ['#ffc46b', true]]) {
      const sp = new THREE.Sprite(puffs._mat(color, add, 0.5));
      sp.scale.setScalar(0);
      g.add(sp);
    }
    this.keep(g);
  }

  /** Builders: put one thing (or with null everything) back as it was. */
  repair(key = null) {
    this.send({ t: 'destruction', do: 'repair', ...(key ? { key } : {}) });
  }

  /** welcome: the whole state. Every kind hears about every record (live false). */
  load(damage) {
    const old = this.state.rec;
    this.state = { on: damage?.on !== false, strength: damage?.strength ?? 50, rec: { ...(damage?.rec ?? {}) }, protect: { ...(damage?.protect ?? {}) }, mat: { ...(damage?.mat ?? {}) } };
    this.loaded = true;
    if (!this.prewarmed) {
      this.prewarmed = true;
      setTimeout(() => this.#prewarm(), 4000);
    }
    const changes = [];
    for (const key of Object.keys(old)) if (!(key in this.state.rec)) changes.push(this.#change(key, null, old[key]));
    for (const [key, rec] of Object.entries(this.state.rec)) changes.push(this.#change(key, rec, old[key] ?? null));
    this.#dispatch(changes, { live: false, ev: [] });
  }

  /** An op from the server: true when it was one of ours. */
  applyOp(op) {
    // Entities removed or the world cleared: their records went on the server too (not ours to
    // handle: false, so entities.js still removes them).
    if (op?.kind === 'remove' || op?.kind === 'clear') {
      const ids = op.kind === 'remove' ? new Set(op.ids ?? []) : null;
      const changes = [];
      for (const [key, rec] of Object.entries(this.state.rec)) {
        if (ids && !ids.has(baseOf(key))) continue;
        delete this.state.rec[key];
        changes.push(this.#change(key, null, rec));
      }
      if (!ids) (this.state.protect = {}), (this.state.mat = {});
      this.#dispatch(changes, { live: false, ev: [] });
      return false;
    }
    if (op?.kind === 'destruction') {
      this.state.on = op.on !== false;
      if (op.strength !== undefined) this.state.strength = op.strength;
      this.state.protect = { ...(op.protect ?? {}) };
      this.state.mat = { ...(op.mat ?? {}) };
      return true;
    }
    if (op?.kind !== 'damage') return false;
    const ev = Array.isArray(op.ev) ? op.ev : [];
    for (const e of ev) {
      // A blast from a script or the assistant: everyone sees the fireball (an item's comes with its 'fx';
      // a toppled building landing, src 'fall', shows its own dust: destruct-city.js).
      if (e.t === 'blast' && e.src !== 'item' && e.src !== 'fall' && Array.isArray(e.p)) hooks.equip?.fx?.blast?.(new THREE.Vector3().fromArray(e.p), e.r);
      for (const h of this.handlers.values()) this.#call(h, 'event', e);
    }
    const changes = [];
    if (op.reset) {
      for (const [key, rec] of Object.entries(this.state.rec)) if (!(key in (op.set ?? {}))) changes.push(this.#change(key, null, rec));
      this.state.rec = {};
    }
    for (const [key, rec] of Object.entries(op.set ?? {})) {
      const prev = this.state.rec[key] ?? null;
      if (rec) this.state.rec[key] = rec;
      else delete this.state.rec[key];
      changes.push(this.#change(key, rec ?? null, prev));
      // Scripts hear about things that broke (onBreak, onDestroyed), on the machine that runs them.
      if (rec?.broken && !prev?.broken && !key.includes('#')) hooks.scripts?.onBroken?.(key);
    }
    this.#dispatch(changes, { live: true, ev });
    return true;
  }

  /** Every frame (main.js): debris, puffs, and the kinds' own update. */
  update(dt) {
    debris.update(dt);
    puffs.update(dt);
    this.#touch();
    for (const h of this.handlers.values()) if (h.update) this.#call(h, 'update', dt);
  }

  /**
   * A shot, swing or projectile landed somewhere (equip.js, on every client that shows it, as it
   * shows): hit { point, normal, kind (collider kind, physics.js), id? }, action (the item's action).
   * Handlers' impact() show what it kicks up. Cosmetic and local: nothing is sent.
   */
  impact(hit, action = null) {
    for (const h of this.handlers.values()) if (h.impact) this.#call(h, 'impact', hit, action);
  }

  #change(key, rec, prev) {
    return { key, id: key.startsWith('@') ? key : baseOf(key), part: partOf(key), rec, prev };
  }

  #kindOf(c) {
    if (c.key.startsWith('@')) return baseOf(c.key);
    return this.entities?.views.get(c.id)?.kind ?? null;
  }

  #dispatch(changes, opts) {
    const by = new Map();
    for (const c of changes) {
      const kind = this.#kindOf(c);
      if (!kind) continue;
      if (!by.has(kind)) by.set(kind, []);
      by.get(kind).push(c);
    }
    for (const [kind, list] of by) {
      const h = this.handlers.get(kind);
      if (h) this.#call(h, 'records', list, opts);
    }
  }

  #call(h, fn, ...args) {
    if (typeof h[fn] !== 'function') return;
    try {
      h[fn](...args);
    } catch (err) {
      console.warn(`[destruction] ${fn} failed`, err);
    }
  }
}

export const destruction = new Destruction();

/** The other kinds' modules (destruct-terrain.js, destruct-city.js, destruct-street.js), when the page has them. */
function loadKindModules() {
  let map = {};
  try {
    map = JSON.parse(document.querySelector('script[type="importmap"]')?.textContent ?? '{}').imports ?? {};
  } catch {
    /* no import map: try them all */
  }
  for (const name of ['destruct-object.js', 'destruct-terrain.js', 'destruct-city.js', 'destruct-street.js']) {
    const url = `/js/${name}`;
    if (Object.keys(map).length && !map[url]) continue;
    import(url).catch((err) => console.warn(`[destruction] ${name} failed to load`, err));
  }
}

/**
 * The `part` of a hit on a physics collider (physics.js / solids.js info: { id, kind, key, of }), and
 * the entity it belongs to: { e, part } or null. Buildings 'b<key>', street props 'p:<prop>:<idx>',
 * parked cars 'car:<idx>', traffic 'traffic:<idx>', scatter instances 'i<n>', terrain no part.
 */
export function partOfCollider(info) {
  if (!info) return null;
  const e = info.id ?? info.of ?? null;
  if (!e) return null;
  switch (info.kind) {
    case 'building':
      return { e, part: `b${info.key}` };
    case 'prop':
      return { e, part: `p:${info.key}` };
    case 'parked':
      return { e, part: `car:${info.key}` };
    case 'traffic':
      return { e, part: `traffic:${info.key}` };
    case 'scatter':
      return { e, part: `i${info.key}` };
    case 'terrain':
    case 'road':
    case 'sidewalk':
    case 'park':
      return { e, part: null };
    default:
      return null;
  }
}

// ---- cut faces ---------------------------------------------------------------------------------------

const capMats = new Map();
/** The plain material that fills cut faces (library models are mostly hollow shells). */
export function capMaterial(mat) {
  let m = capMats.get(mat);
  if (!m) {
    const M = MATERIALS[mat] ?? MATERIALS.wood;
    m = new THREE.MeshStandardMaterial({ color: M.cap, roughness: mat === 'metal' ? 0.45 : mat === 'glass' ? 0.1 : 0.92, metalness: mat === 'metal' ? 0.7 : 0 });
    if (mat === 'glass') Object.assign(m, { transparent: true, opacity: 0.45, depthWrite: false });
    m.name = `cut ${mat}`;
    capMats.set(mat, m);
  }
  return m;
}

// ---- the fracture worker -----------------------------------------------------------------------------

let worker = null;
let jobSeq = 0;
const jobs = new Map();

function fractureWorker() {
  if (worker) return worker;
  // The page's import map pins the file to its content hash (server/http-cache.js), so the
  // browser keeps it; import.meta.resolve finds that URL.
  let url = '/js/fracture-worker.js';
  try {
    url = import.meta.resolve('/js/fracture-worker.js');
  } catch {
    /* an old browser: the plain URL */
  }
  worker = new Worker(url, { name: 'world-fracture' });
  worker.onmessage = (e) => {
    const job = jobs.get(e.data?.id);
    if (!job) return;
    jobs.delete(e.data.id);
    if (e.data.error) job.reject(new Error(e.data.error));
    else job.resolve(e.data.chunks);
  };
  worker.onerror = (e) => {
    console.warn('[destruction] fracture worker failed', e.message);
    for (const job of jobs.values()) job.reject(new Error('fracture worker failed'));
    jobs.clear();
    worker = null;
  };
  return worker;
}

/**
 * Cuts surfaces into Voronoi chunks in the worker (docs/destruction.md 5). input: { surfaces: [{
 * position, normal?, uv?, color?, group }], cells (<= 32), seed, impact?: [x,y,z], bias?: 0..1 (share
 * of cells crowded near the impact), stretch?: [sx,sy,sz] (cells longer along axes scaled down: wood
 * splinters), mat }. Resolves to chunks: [{ center, volume, groups: [{ group, position, normal, uv,
 * color? }], cap: { position, normal, uv } | null, neighbors, hull }], positions in the input's frame.
 */
export function fracture(input) {
  return new Promise((resolve, reject) => {
    const id = ++jobSeq;
    jobs.set(id, { resolve, reject });
    const transfer = [];
    for (const s of input.surfaces ?? []) for (const k of ['position', 'normal', 'uv', 'color']) if (s[k]?.buffer) transfer.push(s[k].buffer);
    try {
      fractureWorker().postMessage({ id, ...input }, transfer);
    } catch (err) {
      jobs.delete(id);
      reject(err);
    }
  });
}

const MAX_FRACTURE_TRIS = 60000;
const _m = new THREE.Matrix4(), _n = new THREE.Matrix3(), _v = new THREE.Vector3(), _w = new THREE.Vector3();

/** The meshes of an object that a cut would use: drawn ones (merged originals count), no instanced, skinned or merged copies. */
export function solidMeshes(root, filter = null) {
  const out = [];
  root.traverseVisible((o) => {
    if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !o.userData.mergedParts && !o.userData.debris && o.geometry?.attributes?.position && (!filter || filter(o))) out.push(o);
  });
  return out;
}

/**
 * Cuts the meshes under `root` (all solid ones, or opts.meshes) into chunks. Resolves to
 * [{ group (THREE.Group in root's frame, one mesh per material, positioned at its center), center,
 * volume, neighbors, hull, size, min, max (its bounds) }], or null when there is nothing to cut or it is too heavy to cut.
 * opts: { cells, seed, impact (Vector3 in root's frame), bias, stretch, mat }.
 */
export async function fractureObject(root, { cells = 12, seed = 1, impact = null, bias = 0.5, stretch = null, mat = 'wood', meshes = null, gate = null } = {}) {
  root.updateMatrixWorld(true);
  const list = meshes ?? solidMeshes(root);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  let tris = 0;
  for (const mesh of list) {
    const g = mesh.geometry;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    if (tris > MAX_FRACTURE_TRIS) return null;
  }
  const surfaces = [];
  const sources = []; // per surface: { geometry, material } (the chunk mirrors its vertex layout)
  for (const mesh of list) {
    const g = mesh.geometry;
    const pos = g.attributes.position, nrm = g.attributes.normal;
    const extra = Object.entries(g.attributes).filter(([name]) => name !== 'position' && name !== 'normal' && !/^skin|^morph/.test(name));
    _m.multiplyMatrices(inv, mesh.matrixWorld);
    _n.getNormalMatrix(_m);
    const flip = _m.determinant() < 0;
    const idx = g.index;
    const groups = Array.isArray(mesh.material) && g.groups.length ? g.groups : [{ start: 0, count: idx ? idx.count : pos.count, materialIndex: 0 }];
    for (const grp of groups) {
      const material = Array.isArray(mesh.material) ? mesh.material[grp.materialIndex] : mesh.material;
      if (!material || material.visible === false) continue;
      const start = grp.start, end = Math.min(grp.start + grp.count, idx ? idx.count : pos.count);
      const n = Math.floor((end - start) / 3) * 3;
      if (n <= 0) continue;
      const P = new Float32Array(n * 3), N = nrm ? new Float32Array(n * 3) : null;
      const attrs = {};
      for (const [name, a] of extra) attrs[name] = { array: new Float32Array(n * a.itemSize), size: a.itemSize };
      // Plain float attributes are read straight from their arrays (big models: this runs per vertex).
      const plainOf = (a) => (a && !a.isInterleavedBufferAttribute && !a.normalized && a.array instanceof Float32Array ? a.array : null);
      const PA = plainOf(pos), NA = plainOf(nrm), IA = idx?.array;
      const me = _m.elements, ne = _n.elements;
      const reads = extra.map(([name, a]) => ({ out: attrs[name].array, sz: a.itemSize, arr: plainOf(a), a }));
      for (let k = 0; k < n; k++) {
        // Mirrored meshes: the winding flips with the transform, so the corners go in reverse.
        const kk = flip ? k - (k % 3) + (2 - (k % 3)) : k;
        const vi = idx ? IA[start + kk] : start + kk;
        let x, y, z;
        if (PA) (x = PA[vi * 3]), (y = PA[vi * 3 + 1]), (z = PA[vi * 3 + 2]);
        else (x = pos.getX(vi)), (y = pos.getY(vi)), (z = pos.getZ(vi));
        P[k * 3] = me[0] * x + me[4] * y + me[8] * z + me[12];
        P[k * 3 + 1] = me[1] * x + me[5] * y + me[9] * z + me[13];
        P[k * 3 + 2] = me[2] * x + me[6] * y + me[10] * z + me[14];
        if (N) {
          if (NA) (x = NA[vi * 3]), (y = NA[vi * 3 + 1]), (z = NA[vi * 3 + 2]);
          else (x = nrm.getX(vi)), (y = nrm.getY(vi)), (z = nrm.getZ(vi));
          const nx = ne[0] * x + ne[3] * y + ne[6] * z, ny = ne[1] * x + ne[4] * y + ne[7] * z, nz = ne[2] * x + ne[5] * y + ne[8] * z;
          const l = Math.hypot(nx, ny, nz) || 1;
          N[k * 3] = nx / l; N[k * 3 + 1] = ny / l; N[k * 3 + 2] = nz / l;
        }
        for (const r of reads) {
          if (r.arr) for (let c = 0; c < r.sz; c++) r.out[k * r.sz + c] = r.arr[vi * r.sz + c];
          else for (let c = 0; c < r.sz; c++) r.out[k * r.sz + c] = r.a.getComponent(vi, c);
        }
      }
      // Tangents turn with the mesh (xyz; w is the handedness).
      if (attrs.tangent?.size === 4) {
        const T = attrs.tangent.array;
        for (let k = 0; k < n; k++) {
          _w.set(T[k * 4], T[k * 4 + 1], T[k * 4 + 2]).transformDirection(_m);
          T[k * 4] = _w.x; T[k * 4 + 1] = _w.y; T[k * 4 + 2] = _w.z;
        }
      }
      surfaces.push({ position: P, normal: N, attrs, group: surfaces.length, solid: list.indexOf(mesh) });
      sources.push({ geometry: g, material });
    }
  }
  if (!surfaces.length) return null;
  const chunks = await fracture({ surfaces, cells: Math.max(2, Math.min(32, Math.round(cells))), seed: seed >>> 0, impact: impact ? [impact.x, impact.y, impact.z] : null, bias, stretch, mat });
  if (gate) await gate(); // the caller's turn on the main thread (destruct-object.js spreads builds over frames)
  const cap = capMaterial(mat);
  return chunks.map((c) => {
    const group = new THREE.Group();
    group.position.fromArray(c.center);
    const add = (geo, material) => {
      geo.translate(-c.center[0], -c.center[1], -c.center[2]);
      geo.computeBoundingSphere();
      const m = new THREE.Mesh(geo, material);
      m.castShadow = m.receiveShadow = !material.transparent;
      group.add(m);
    };
    for (const s of c.groups) {
      const src = sources[s.surface ?? s.group];
      add(layoutLike(src.geometry, s), src.material);
    }
    if (c.cap) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(c.cap.position, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(c.cap.normal, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(c.cap.uv, 2));
      add(geo, cap);
    }
    // Hull points relative to the center (for a debris body).
    const hull = new Float32Array(c.hull.length);
    for (let i = 0; i < hull.length; i += 3) (hull[i] = c.hull[i] - c.center[0]), (hull[i + 1] = c.hull[i + 1] - c.center[1]), (hull[i + 2] = c.hull[i + 2] - c.center[2]);
    group.userData.chunk = true;
    return { group, center: new THREE.Vector3().fromArray(c.center), volume: c.volume, neighbors: c.neighbors, hull, size: c.size, min: new THREE.Vector3().fromArray(c.min), max: new THREE.Vector3().fromArray(c.max) };
  });
}

/**
 * Chunk geometry stored like its source mesh: the same attributes, array types, normalization and
 * interleaving, so it draws with the shaders and pipelines the original already has (a new vertex
 * layout means a shader compile, a stall on the frame it first shows).
 * data: { position, normal, attrs: { name: Float32Array } } from the worker.
 */
function layoutLike(src, data) {
  const geo = new THREE.BufferGeometry();
  const count = data.position.length / 3;
  const values = { position: data.position, normal: data.normal, ...(data.attrs ?? {}) };
  const shared = new Map(); // source InterleavedBuffer -> its copy
  for (const [name, a] of Object.entries(src.attributes)) {
    const v = values[name];
    if (!v) continue;
    let attr;
    if (a.isInterleavedBufferAttribute) {
      let ib = shared.get(a.data);
      if (!ib) shared.set(a.data, (ib = new THREE.InterleavedBuffer(new a.data.array.constructor(count * a.data.stride), a.data.stride)));
      attr = new THREE.InterleavedBufferAttribute(ib, a.itemSize, a.offset, a.normalized);
    } else attr = new THREE.BufferAttribute(new a.array.constructor(count * a.itemSize), a.itemSize, a.normalized);
    if (!a.isInterleavedBufferAttribute && a.array instanceof Float32Array) attr.array.set(v);
    else for (let i = 0; i < count; i++) for (let k = 0; k < a.itemSize; k++) attr.setComponent(i, k, v[i * a.itemSize + k]);
    geo.setAttribute(name, attr);
  }
  if (!geo.attributes.position) geo.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
  if (!geo.attributes.normal && data.normal) geo.setAttribute('normal', new THREE.BufferAttribute(data.normal, 3));
  return geo;
}

// ---- debris ----------------------------------------------------------------------------------------

const MAX_DEBRIS = 64; // live bodies at once, everywhere
const REST_SPEED = 0.25, REST_SPIN = 0.6, REST_TIME = 0.35;
const _q = new THREE.Quaternion();

/**
 * Flying pieces: Rapier bodies (physics.js addDebris) or, without physics, a simple fall onto the
 * ground. When a piece rests (or its life is over) it becomes rubble (left static where it lies,
 * handed to onRest) or shrinks away ('fade'). Never more than MAX_DEBRIS at once.
 */
export const debris = {
  scene: null,
  live: [],
  max: MAX_DEBRIS,

  free() {
    return this.max - this.live.length;
  },

  /**
   * mesh: an Object3D in the scene (world pose). opts: { velocity, spin (Vector3 or [x,y,z]),
   * hull (Float32Array, mesh-local points), mass (kg), settle: 'rubble' | 'fade', life (s, default 6),
   * onRest(mesh) }. False when over budget (nothing was done with the mesh).
   */
  add(mesh, { velocity = null, spin = null, hull = null, mass = 1, settle = 'rubble', life = 6, onRest = null } = {}) {
    if (this.live.length >= this.max) return false;
    if (!mesh.parent) this.scene?.add(mesh);
    mesh.userData.debris = true;
    const v = toVec(velocity), w = toVec(spin);
    const ph = hooks.physics;
    let body = null;
    if (ph?.ready && ph.addDebris) {
      try {
        body = ph.addDebris({ position: mesh.position, quaternion: mesh.quaternion, points: hull, scale: mesh.scale.x, velocity: v, spin: w, mass });
      } catch (err) {
        body = null;
      }
    }
    this.live.push({ mesh, body, v, w, settle, life, age: 0, still: 0, onRest });
    return true;
  },

  update(dt) {
    if (!this.live.length) return;
    const ph = hooks.physics;
    const entities = destruction.entities;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const d = this.live[i];
      d.age += dt;
      let resting = false;
      if (d.body) {
        if (!ph?.ready || !d.body.isValid?.()) {
          d.body = null;
          resting = true;
        } else {
          const t = d.body.translation(), r = d.body.rotation();
          d.mesh.position.set(t.x, t.y, t.z);
          d.mesh.quaternion.set(r.x, r.y, r.z, r.w);
          const lv = d.body.linvel(), av = d.body.angvel();
          const slow = Math.hypot(lv.x, lv.y, lv.z) < REST_SPEED && Math.hypot(av.x, av.y, av.z) < REST_SPIN;
          d.still = slow ? d.still + dt : 0;
          resting = d.body.isSleeping() || d.still > REST_TIME || t.y < -500;
        }
      } else {
        // No physics: fall, bounce once or twice on the ground, slide to a stop.
        d.v.y -= 9.81 * dt;
        d.mesh.position.addScaledVector(d.v, dt);
        _q.setFromAxisAngle(_w.copy(d.w).normalize(), d.w.length() * dt);
        if (d.w.lengthSq() > 1e-6) d.mesh.quaternion.premultiply(_q);
        const g = entities ? entities.ground(d.mesh.position.x, d.mesh.position.z) : 0;
        const r = d.mesh.userData.radius ?? 0.1;
        if (d.mesh.position.y - r < g) {
          d.mesh.position.y = g + r;
          if (d.v.y < 0) d.v.y = -d.v.y * 0.25;
          d.v.x *= 0.6;
          d.v.z *= 0.6;
          d.w.multiplyScalar(0.6);
          if (Math.hypot(d.v.x, d.v.y, d.v.z) < 0.6) resting = true;
        }
      }
      if (!resting && d.age < d.life) continue;
      this.live.splice(i, 1);
      if (d.body) ph?.removeDebris?.(d.body);
      d.body = null;
      if (d.settle === 'fade') fadeOut(d.mesh);
      else {
        d.mesh.userData.debris = false;
        if (d.onRest) d.onRest(d.mesh);
      }
    }
  },

  /** Drops every live piece of an owner (repair): removes them from the scene. */
  clear(owner = null) {
    for (let i = this.live.length - 1; i >= 0; i--) {
      const d = this.live[i];
      if (owner && d.mesh.userData.owner !== owner) continue;
      this.live.splice(i, 1);
      if (d.body) hooks.physics?.removeDebris?.(d.body);
      d.mesh.removeFromParent();
      disposeTree(d.mesh);
    }
  },
};

function toVec(v) {
  if (!v) return new THREE.Vector3();
  return v.isVector3 ? v.clone() : new THREE.Vector3(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
}

const fading = [];
function fadeOut(mesh, seconds = 0.7) {
  fading.push({ mesh, t: 0, seconds, s0: mesh.scale.clone() });
}

/** Frees the geometry of an object made here (chunk geometry is never shared). Materials are shared: kept. */
export function disposeTree(o) {
  o.traverse((x) => x.isMesh && !x.userData.sharedGeometry && x.geometry?.dispose());
}

// ---- dust, smoke, sparks -------------------------------------------------------------------------

const MAX_PUFFS = 160;
let puffTexture = null;
function softTexture() {
  if (puffTexture) return puffTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.35)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  puffTexture = new THREE.CanvasTexture(c);
  puffTexture.colorSpace = THREE.SRGBColorSpace;
  return puffTexture;
}

// A puff is no surface: when the scene is drawn again with one material for all (WebGL's ambient
// occlusion pass, GTAOPass, draws normals and depth that way), it is left out, or its square would
// shade what is behind it.
function skipInOverride(renderer, scene, camera, geometry) {
  if (!scene.overrideMaterial) return;
  this.userData.drawCount = geometry.drawRange.count;
  geometry.drawRange.count = 0;
}
function restoreAfterOverride(renderer, scene, camera, geometry) {
  if (this.userData.drawCount === undefined) return;
  geometry.drawRange.count = this.userData.drawCount;
  this.userData.drawCount = undefined;
}

/** Cosmetic particles: dust clouds when things crumble, smoke over wrecks, sparks off metal. */
export const puffs = {
  scene: null,
  list: [],
  emitters: [],

  /** A burst of dust at `at` (Vector3): count puffs of color, spread meters wide. */
  dust(at, { color = '#bdb5a6', count = 8, spread = 1, rise = 0.6, life = 1.6, size = 0.8, seed = 1 } = {}) {
    const r = rng(seed);
    for (let i = 0; i < count && this.list.length < MAX_PUFFS; i++) {
      const p = new THREE.Vector3(at.x + (r() - 0.5) * spread, at.y + r() * spread * 0.4, at.z + (r() - 0.5) * spread);
      const v = new THREE.Vector3((r() - 0.5) * spread, rise * (0.5 + r()), (r() - 0.5) * spread);
      this._spawn(p, v, color, size * (0.6 + r() * 0.8), life * (0.7 + r() * 0.6), 0.55);
    }
  },

  /** Sparks: small bright points that fly off and drop. */
  sparks(at, { count = 6, seed = 1, dir = null } = {}) {
    const r = rng(seed);
    for (let i = 0; i < count && this.list.length < MAX_PUFFS; i++) {
      const v = new THREE.Vector3((r() - 0.5) * 6, r() * 4, (r() - 0.5) * 6);
      if (dir) v.addScaledVector(dir, -3);
      this._spawn(at.clone(), v, '#ffc46b', 0.07, 0.35 + r() * 0.3, 1, true);
    }
  },

  /** Smoke rising from `at` for `seconds` (a wreck, a fire). Returns a stop function. */
  smoke(at, { seconds = 20, color = '#3d3a37', size = 1.4, rate = 3, seed = 1 } = {}) {
    const e = { at: at.clone(), until: seconds, t: 0, acc: 0, color, size, rate, r: rng(seed) };
    this.emitters.push(e);
    return () => (e.until = 0);
  },

  // Materials are shared (per color, blending and one of 8 opacity steps): a new material per puff
  // would be a material build each, and they come by the dozen.
  mats: new Map(),
  _mat(color, additive, opacity) {
    const level = Math.max(0, Math.min(8, Math.round(opacity * 8)));
    const key = `${color}|${additive}|${level}`;
    let m = this.mats.get(key);
    if (!m) this.mats.set(key, (m = new THREE.SpriteMaterial({ map: softTexture(), color, transparent: true, opacity: level / 8, depthWrite: false, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending, fog: true })));
    return m;
  },

  _spawn(p, v, color, size, life, alpha, additive = false) {
    const s = new THREE.Sprite(this._mat(color, additive, alpha));
    s.position.copy(p);
    s.scale.setScalar(size);
    s.raycast = () => {};
    s.onBeforeRender = skipInOverride;
    s.onAfterRender = restoreAfterOverride;
    this.scene?.add(s);
    this.list.push({ s, v, life, t: 0, size, alpha, color, additive, grav: additive ? 9.8 : -0.15 });
  },

  update(dt) {
    for (let i = this.emitters.length - 1; i >= 0; i--) {
      const e = this.emitters[i];
      e.t += dt;
      if (e.t > e.until) {
        this.emitters.splice(i, 1);
        continue;
      }
      e.acc += dt * e.rate;
      while (e.acc >= 1 && this.list.length < MAX_PUFFS) {
        e.acc -= 1;
        const r = e.r;
        this._spawn(new THREE.Vector3(e.at.x + (r() - 0.5) * 0.5, e.at.y, e.at.z + (r() - 0.5) * 0.5), new THREE.Vector3((r() - 0.5) * 0.3, 1 + r() * 0.6, (r() - 0.5) * 0.3), e.color, e.size * (0.7 + r() * 0.5), 3.5 + r() * 1.5, 0.45);
      }
      e.acc = Math.min(e.acc, 2);
    }
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.list[i];
      p.t += dt;
      const k = p.t / p.life;
      if (k >= 1) {
        p.s.removeFromParent();
        this.list.splice(i, 1);
        continue;
      }
      p.v.y -= p.grav * dt;
      p.v.multiplyScalar(1 - Math.min(0.9, dt * 0.8));
      p.s.position.addScaledVector(p.v, dt);
      p.s.scale.setScalar(p.size * (1 + k * 1.6));
      p.s.material = this._mat(p.color, p.additive, p.alpha * (1 - k) * Math.min(1, p.t * 8));
    }
    for (let i = fading.length - 1; i >= 0; i--) {
      const f = fading[i];
      f.t += dt;
      const k = Math.min(1, f.t / f.seconds);
      f.mesh.scale.copy(f.s0).multiplyScalar(Math.max(0.001, 1 - k));
      if (k >= 1) {
        fading.splice(i, 1);
        f.mesh.removeFromParent();
        disposeTree(f.mesh);
      }
    }
  },
};

// ---- the wrecked look -----------------------------------------------------------------------------

const charred = new WeakMap(); // material -> its charred copy
function charMaterial(m, amount) {
  let c = charred.get(m);
  if (c?.amount === amount) return c.mat;
  const mat = m.clone();
  if (mat.color) mat.color.lerp(new THREE.Color('#1c1a18'), amount);
  if ('roughness' in mat) mat.roughness = Math.min(1, (mat.roughness ?? 0.5) + 0.35 * amount);
  if ('metalness' in mat) mat.metalness = (mat.metalness ?? 0) * (1 - 0.5 * amount);
  if (mat.emissive) mat.emissive.multiplyScalar(1 - amount);
  mat.name = `${m.name || m.type} (charred)`;
  charred.set(m, { amount, mat });
  return mat;
}

/**
 * The wrecked look, for things a cut looks wrong on (cars, machines, metal): the materials charred,
 * the whole thing tipped and sunk a little, and while `live` some smoke and sparks. Deterministic
 * from seed. dir: where the hit came from (Vector3 in root's frame, optional). Returns undo().
 * The caller un-merges first and merges again after (merge.js) if the thing is drawn merged.
 */
export function wreck(root, { seed = 1, dir = null, power = 1, live = false, char = 0.7, tilt = 6, at = null } = {}) {
  const r = rng(seed);
  const swaps = [];
  root.traverse((o) => {
    if (!o.isMesh || o.userData.mergedParts) return;
    const was = o.material;
    o.material = Array.isArray(was) ? was.map((m) => charMaterial(m, char)) : charMaterial(was, char);
    swaps.push([o, was]);
  });
  const q0 = root.quaternion.clone(), p0 = root.position.clone();
  const axis = new THREE.Vector3(dir ? dir.z : r() - 0.5, 0, dir ? -dir.x : r() - 0.5);
  if (axis.lengthSq() < 1e-6) axis.set(1, 0, 0);
  axis.normalize();
  root.quaternion.multiply(_q.setFromAxisAngle(axis, ((tilt * (0.5 + r() * 0.5)) * Math.PI) / 180));
  root.position.y -= 0.05 + 0.08 * r();
  let stop = null;
  if (live) {
    root.updateMatrixWorld(true);
    const p = at ?? new THREE.Box3().setFromObject(root).getCenter(new THREE.Vector3());
    stop = puffs.smoke(p, { seconds: 25, seed });
    puffs.sparks(p, { count: 10, seed });
  }
  return () => {
    for (const [o, was] of swaps) o.material = was;
    root.quaternion.copy(q0);
    root.position.copy(p0);
    stop?.();
  };
}
