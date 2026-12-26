// Destruction of placed objects, client half (docs/destruction.md). The server's record of an object
// (hp, max, mat, hits in the object's own frame, broken) is turned into how it looks, the same way on
// every machine:
//
//   fracture  glass, ceramic, wood, stone, concrete, brick, plastic: the model is cut into Voronoi
//             chunks (fracture-worker.js, seeded by the object and its first hit, crowded around it).
//             Hits knock out the chunks nearest to them (more as health goes down), chunks that lose
//             their hold fall too, and at 0 health everything comes down. Seen live, the pieces fly
//             (debris, Rapier) and settle as rubble; loaded later, they lie where a seeded layout puts them.
//   wreck     metal and things a cut looks wrong on (cars, machines): dents where it was hit, and at 0
//             charred, tipped, smoking (destruction.js wreck()).
//   fall      plants: at 0 they fall over, away from the last hit.
//   tear      soft things: at 0 they sag and tear (squashed, torn fluff).
//
// While a thing is damaged, its remaining chunks and rubble are drawn merged like any still model
// (merge.js; un-merged while it changes, as vehicles.js does), its collider follows what is left
// (physics.js refitObject; rubble is walked over), and a repair puts the original back.

import * as THREE from 'three';
import { destruction, fractureObject, debris, puffs, wreck, solidMeshes, disposeTree } from './destruction.js';
import { MATERIALS, rng, seedOf, breakStyle, materialOf, damageFor } from './destruct-data.js';
import { hooks } from './interact-api.js';

const NEAR = 160; // m: loaded damage is shown within this distance of the camera (farther: when it comes near)
const MAX_RUBBLE = 28; // pieces kept as rubble per object
const READY_DELAY = 0.9; // s after a model appears (it grows in) before it may be cut
const SCAN = 0.3; // s between looks for views that need their damage (re)applied
const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _q = new THREE.Quaternion(), _m = new THREE.Matrix4(), _box = new THREE.Box3();
const UP = new THREE.Vector3(0, 1, 0);

class ObjectDamage {
  constructor() {
    this.states = new Map(); // entity id -> state (see #state)
    this.scanT = 0;
    this.time = 0;
    this.waiting = []; // turns on the main thread: one heavy step (a cut's setup, a build, a merge) per frame
  }

  get entities() {
    return destruction.entities;
  }

  // ---- from the core ------------------------------------------------------------------------------

  records(changes, { live }) {
    for (const c of changes) {
      if (c.part) continue; // objects have no parts
      const st = this.#state(c.id);
      st.target = c.rec;
      st.live = st.live || live;
      st.prevHits = c.prev?.hits ?? st.prevHits ?? [];
      this.#kick(st);
    }
  }

  /** Live hits on objects: a puff of what it is made of, before the record says more. */
  event(ev) {
    if (ev.t !== 'hit') return;
    const view = this.entities?.views.get(ev.id);
    if (view?.kind !== 'object') return;
    const mat = destruction.materialOf(ev.id, destruction.record(ev.id)?.mat ?? guessMaterial(view.entity));
    const at = new THREE.Vector3().fromArray(ev.p);
    hitPuff(at, mat, ev.s, new THREE.Vector3().fromArray(ev.d));
  }

  update(dt) {
    this.time += dt;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = SCAN;
      this.#scan();
    }
    // One heavy step per frame: a cut being set up or built, else one merge.
    let turn = this.waiting.length > 0;
    if (turn) this.waiting.shift()();
    for (const st of this.states.values()) {
      if (!turn && st.mergeAt && this.time >= st.mergeAt && !st.flying) {
        st.mergeAt = 0;
        turn = true;
        if (this.#current(st)) st.view.mergeStill?.();
      }
      if (st.falling) this.#stepFall(st, dt);
    }
  }

  // ---- per object -------------------------------------------------------------------------------------

  /** Resolves on a frame of its own (update): heavy main-thread steps never pile up in one frame. */
  #slot() {
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  #state(id) {
    let st = this.states.get(id);
    if (!st) {
      st = {
        id, view: null, target: undefined, applied: null, live: false, busy: false, prevHits: [],
        mode: null, mat: null, chunks: null, container: null, chunkRoot: null, hidden: [], removed: new Set(),
        rubble: [], undo: [], dents: [], flying: 0, mergeAt: 0, readyAt: 0, falling: null, lights: [], gen: 0,
      };
      this.states.set(id, st);
    }
    return st;
  }

  /** The view is still the one this state was applied to. */
  #current(st) {
    return !!st.view && this.entities?.views.get(st.id) === st.view;
  }

  /** Every SCAN: views rebuilt or newly loaded get their damage again; far ones wait. */
  #scan() {
    const E = this.entities;
    if (!E) return;
    for (const [key, rec] of Object.entries(destruction.state.rec)) {
      if (key.includes('#') || key.startsWith('@')) continue;
      const view = E.views.get(key);
      if (view?.kind !== 'object') continue;
      const st = this.#state(key);
      if (st.target === undefined) st.target = rec;
      if (st.view !== view && !st.busy) {
        // A new view (rebuilt by an edit, woken from sleep): what was built on the old one went with it.
        this.#forgetView(st);
        st.applied = null;
        st.view = view;
        st.readyAt = 0;
      }
      if (!st.busy && st.applied !== st.target) this.#kick(st);
      // A broken pickup that was in someone's hands or flying when it broke: its body goes once free.
      if (st.applied?.broken && st.mode === 'fracture' && hooks.physics?.recs?.get(key)?.body && !st.refitTried) st.refitTried = hooks.physics.refitObject?.(key);
    }
    for (const [id, st] of this.states) {
      if (destruction.state.rec[id] || st.busy || st.flying || st.falling) continue;
      if (st.applied === null && st.target == null) this.states.delete(id);
    }
  }

  #kick(st) {
    if (st.busy) return;
    const view = this.entities?.views.get(st.id);
    if (view?.kind !== 'object') return;
    if (st.view !== view) {
      this.#forgetView(st);
      st.applied = null;
      st.view = view;
      st.readyAt = 0;
    }
    if (st.applied === st.target) return;
    const root = view.mergeRoot;
    if (!root) return; // the model is not there yet (#scan looks again)
    if (!st.readyAt) st.readyAt = this.time + (st.live ? 0 : READY_DELAY);
    if (this.time < st.readyAt && !st.live) return;
    const cam = destruction.camera;
    if (!st.live && cam && st.target && view.object.position.distanceTo(cam.position) > NEAR) return; // shown when near
    st.busy = true;
    const gen = ++st.gen;
    this.#apply(st, st.target, st.live)
      .catch((err) => console.warn('[destruction] object', st.id, err))
      .finally(() => {
        if (st.gen !== gen) return;
        st.busy = false;
        st.live = false;
        if (st.applied !== st.target && this.#current(st)) this.#kick(st);
      });
  }

  /** Brings the object's look to `rec` (null: whole again). */
  async #apply(st, rec, live) {
    const view = st.view, e = view.entity;
    if (!rec) {
      this.#repair(st);
      st.applied = rec;
      return;
    }
    await this.#slot();
    if (!this.#current(st)) return;
    const mat = destruction.materialOf(st.id, rec.mat ?? guessMaterial(e));
    let mode = breakStyle(e, mat);
    if (st.mode && st.mode !== mode) {
      // The material was changed: start over from the whole object.
      this.#repair(st);
    }
    st.mat = mat;
    st.container = view.mergeRoot;
    const newHits = newMarks(rec.hits ?? [], st.applied?.hits ?? (live ? st.prevHits : []));
    if (mode === 'fracture') {
      const ok = await this.#fracture(st, rec, live, newHits);
      if (ok === false) mode = 'wreck'; // too heavy to cut, or nothing to cut
    }
    if (!this.#current(st)) return;
    st.mode = mode;
    if (mode === 'wreck') this.#wreck(st, rec, live, newHits);
    else if (mode === 'fall') this.#fall(st, rec, live);
    else if (mode === 'tear') this.#tear(st, rec, live);
    st.applied = rec;
    this.#lightsOff(st, !!rec.broken);
  }

  // ---- fracture ---------------------------------------------------------------------------------------

  /** Cuts the model once (seeded by its first hit), then shows the chunks the record leaves. */
  async #fracture(st, rec, live, newHits) {
    const view = st.view, root = view.object;
    const hits = rec.hits ?? [];
    if (!hits.length && !rec.broken) return true;
    if (!st.chunks) {
      const container = st.container;
      const first = hits[0];
      // Marks are in the root's frame (unscaled); the cut is made in the container's frame.
      root.updateMatrixWorld(true);
      const impact = first ? container.worldToLocal(root.localToWorld(_v.fromArray(first.p))).clone() : null;
      // (merged originals are still there, on a layer no camera draws: they are what is cut)
      const meshes = solidMeshes(container, (o) => !o.userData.chunk && !o.userData.rubble);
      const box = new THREE.Box3();
      container.updateMatrixWorld(true);
      const inv = _m.copy(container.matrixWorld).invert();
      for (const m of meshes) {
        m.geometry.computeBoundingBox();
        box.union(m.geometry.boundingBox.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld)));
      }
      const size = box.getSize(new THREE.Vector3());
      const worldSize = size.clone().multiply(container.getWorldScale(_w));
      const big = Math.max(worldSize.x, worldSize.y, worldSize.z);
      const M = MATERIALS[st.mat] ?? MATERIALS.wood;
      const cells = Math.max(4, Math.min(32, Math.round(M.cells * Math.min(4, Math.max(0.5, big)) ** 0.6)));
      // Wood splinters along its longest side; glass shatters from where it was hit.
      let stretch = null;
      if (M.breaks === 'splinter') {
        const k = size.x >= size.y && size.x >= size.z ? 0 : size.y >= size.z ? 1 : 2;
        stretch = [1, 1, 1];
        stretch[k] = 0.35;
      }
      const seed = seedOf(st.id, first?.s ?? 1);
      let pieces = null;
      try {
        pieces = meshes.length ? await fractureObject(container, { cells, seed, impact, bias: M.breaks === 'shatter' ? 0.8 : 0.45, stretch, mat: st.mat, meshes, gate: () => this.#slot() }) : null;
      } catch (err) {
        console.warn('[destruction] cut failed', st.id, err);
        pieces = null;
      }
      if (!this.#current(st) || st.container !== view.mergeRoot) {
        if (pieces) for (const p of pieces) disposeTree(p.group);
        return true;
      }
      if (!pieces?.length) return false;
      // Their shaders are compiled before they are shown (no stall on the frame they appear).
      const warmGroup = new THREE.Group();
      for (const p of pieces) warmGroup.add(p.group);
      await destruction.warm(warmGroup);
      for (const p of pieces) warmGroup.remove(p.group);
      if (!this.#current(st) || st.container !== view.mergeRoot) {
        for (const p of pieces) disposeTree(p.group);
        return true;
      }
      // The chunks stand in for the model from now on.
      view.unmergeStill?.();
      st.hidden = meshes.filter((m) => m.visible);
      for (const m of st.hidden) m.visible = false;
      st.chunkRoot = new THREE.Group();
      st.chunkRoot.name = 'chunks';
      st.chunkRoot.userData.chunk = true;
      container.add(st.chunkRoot);
      const minY = box.min.y, height = Math.max(1e-3, size.y);
      st.chunks = pieces.map((p, i) => {
        p.group.userData.owner = st.id;
        p.index = i;
        p.grounded = p.min.y <= minY + height * 0.04;
        st.chunkRoot.add(p.group);
        return p;
      });
      st.total = st.chunks.reduce((s, p) => s + p.volume, 0) || 1;
      st.removed = new Set();
    }
    const want = this.#removedBy(st, rec);
    const fresh = [...want].filter((i) => !st.removed.has(i));
    if (!fresh.length && !rec.broken) {
      this.#mergeSoon(st);
      return true;
    }
    view.unmergeStill?.();
    if (live) this.#burst(st, fresh, rec, newHits);
    else for (const i of fresh) this.#toRubble(st, st.chunks[i], i);
    for (const i of fresh) st.removed.add(i);
    hooks.physics?.refitObject?.(st.id);
    this.#mergeSoon(st);
    return true;
  }

  /**
   * The chunks a record leaves out, the same on every machine: each hit takes the chunks nearest to
   * it until the share of the volume gone matches the damage so far (up to about half before it
   * breaks); chunks no longer held by the ground through their neighbours fall; broken = all.
   */
  #removedBy(st, rec) {
    const out = new Set();
    const chunks = st.chunks;
    if (rec.broken) {
      chunks.forEach((_, i) => out.add(i));
      return out;
    }
    const view = st.view, root = view.object, container = st.container;
    root.updateMatrixWorld(true);
    let dealt = 0, gone = 0;
    const max = rec.max || 1;
    for (const h of rec.hits ?? []) {
      dealt += damageFor(st.mat, h.w, h.k === 'blast' ? 'blast' : 'shot');
      const target = Math.min(0.5, (dealt / max) * 0.65) * st.total;
      if (gone >= target) continue;
      const at = container.worldToLocal(root.localToWorld(_v.fromArray(h.p))).clone();
      const order = chunks.map((c, i) => [c.center.distanceToSquared(at), i]).filter(([, i]) => !out.has(i)).sort((a, b) => a[0] - b[0]);
      for (const [, i] of order) {
        if (gone >= target) break;
        out.add(i);
        gone += chunks[i].volume;
      }
    }
    // Hold: flood from the grounded chunks through their neighbours.
    const held = new Set();
    const queue = [];
    chunks.forEach((c, i) => !out.has(i) && c.grounded && (held.add(i), queue.push(i)));
    while (queue.length) {
      const i = queue.pop();
      for (const j of chunks[i].neighbors) if (!out.has(j) && !held.has(j)) (held.add(j), queue.push(j));
    }
    if (held.size) chunks.forEach((_, i) => !out.has(i) && !held.has(i) && out.add(i));
    return out;
  }

  /** Live: the chunks fly off (what does not fit the debris budget goes straight to rubble). */
  #burst(st, list, rec, newHits) {
    const view = st.view, root = view.object, container = st.container;
    root.updateMatrixWorld(true);
    const M = MATERIALS[st.mat] ?? MATERIALS.wood;
    const scale = container.getWorldScale(_w).x;
    const center = _box.setFromObject(st.chunkRoot.children.length ? st.chunkRoot : container).getCenter(new THREE.Vector3());
    const last = newHits.at(-1) ?? (rec.hits ?? []).at(-1);
    const hitAt = last ? root.localToWorld(new THREE.Vector3().fromArray(last.p)) : center.clone();
    const hitDir = last ? new THREE.Vector3().fromArray(last.d).transformDirection(root.matrixWorld) : UP.clone();
    const power = last?.w ?? 40;
    const blast = last?.k === 'blast';
    const r = rng(seedOf(st.id, last?.s ?? 7, st.removed.size));
    const order = [...list].sort((a, b) => st.chunks[b].volume - st.chunks[a].volume);
    let dust = 0;
    for (const i of order) {
      const c = st.chunks[i];
      const g = c.group;
      const wp = g.getWorldPosition(new THREE.Vector3());
      const volume = c.volume * scale ** 3;
      const fade = M.breaks === 'shatter' || volume < 0.0006;
      if (debris.free() <= 0) {
        if (fade) {
          g.removeFromParent();
          disposeTree(g);
        } else this.#toRubble(st, c, i);
        continue;
      }
      this.#scene().attach(g);
      // Out along the shot, or away from the blast, with some up and a tumble.
      const away = blast ? wp.clone().sub(hitAt).normalize() : hitDir.clone();
      if (blast && away.lengthSq() < 1e-6) away.set(r() - 0.5, 1, r() - 0.5).normalize();
      const near = Math.max(0, 1 - wp.distanceTo(hitAt) / Math.max(0.5, c.size * scale * 3 + 0.5));
      const speed = Math.min(16, (blast ? 2 + power / 12 : 0.6 + power / 25) * (0.4 + 0.6 * near)) * (0.6 + r() * 0.8);
      const v = away.multiplyScalar(speed).add(new THREE.Vector3((r() - 0.5) * speed * 0.5, (0.3 + r()) * speed * 0.35, (r() - 0.5) * speed * 0.5));
      const spin = new THREE.Vector3((r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8);
      st.flying++;
      const gen = st.gen;
      debris.add(g, {
        velocity: v,
        spin,
        hull: c.hull,
        mass: Math.max(0.05, Math.min(400, volume * M.density)),
        settle: fade ? 'fade' : 'rubble',
        life: fade ? 2.5 : 7,
        onRest: (mesh) => {
          st.flying = Math.max(0, st.flying - 1);
          if (!this.#current(st) || st.gen < gen || !destruction.state.rec[st.id]) {
            mesh.removeFromParent();
            disposeTree(mesh);
            return;
          }
          this.#keepRubble(st, mesh);
        },
      });
      // (fade pieces never call onRest)
      if (fade) st.flying--;
      if (dust < 3 && M.breaks !== 'shatter') {
        dust++;
        puffs.dust(wp, { color: M.cap, count: 4, spread: Math.min(2, 0.3 + c.size * scale), seed: seedOf(st.id, i) });
      }
    }
    st.flying = Math.max(0, st.flying);
    if (rec.broken && M.breaks === 'shatter') puffs.sparks(center, { count: 8, seed: seedOf(st.id, 3) });
  }

  /** A removed chunk put down as rubble where a seeded layout puts it (loaded damage, over budget). */
  #toRubble(st, c, i) {
    const g = c.group;
    const M = MATERIALS[st.mat] ?? MATERIALS.wood;
    const container = st.container;
    const scale = container.getWorldScale(_w).x;
    if (M.breaks === 'shatter' || c.volume * scale ** 3 < 0.0006) {
      g.removeFromParent();
      disposeTree(g);
      return;
    }
    const r = rng(seedOf(st.id, i, 'rubble'));
    const view = st.view;
    view.object.updateMatrixWorld(true);
    const base = view.object.getWorldPosition(new THREE.Vector3());
    const wp = g.getWorldPosition(new THREE.Vector3());
    const out = new THREE.Vector3(wp.x - base.x, 0, wp.z - base.z);
    if (out.lengthSq() < 1e-4) out.set(r() - 0.5, 0, r() - 0.5);
    out.normalize().multiplyScalar((0.2 + r() * 0.6) * Math.max(0.3, c.size * scale));
    const x = wp.x + out.x, z = wp.z + out.z;
    g.removeFromParent();
    this.#scene().add(g);
    g.position.set(x, wp.y, z);
    g.quaternion.setFromEuler(new THREE.Euler((r() - 0.5) * Math.PI, r() * Math.PI * 2, (r() - 0.5) * Math.PI));
    g.scale.setScalar(scale);
    // Down onto whatever is below (not the object itself), resting on its lowest point.
    let lowest = Infinity;
    for (let k = 0; k < c.hull.length; k += 3) {
      _v.set(c.hull[k], c.hull[k + 1], c.hull[k + 2]).multiplyScalar(scale).applyQuaternion(g.quaternion);
      lowest = Math.min(lowest, _v.y);
    }
    const ground = groundBelow(x, wp.y + 0.5, z, st.id);
    g.position.y = ground - (Number.isFinite(lowest) ? lowest : 0) - 0.01;
    this.#keepRubble(st, g);
  }

  /** A piece at rest stays as rubble: under the object (it goes with it), walked over, drawn merged. */
  #keepRubble(st, mesh) {
    const M = MATERIALS[st.mat] ?? MATERIALS.wood;
    if (st.rubble.length >= MAX_RUBBLE || M.breaks === 'shatter') {
      mesh.removeFromParent();
      disposeTree(mesh);
      return;
    }
    st.view.unmergeStill?.();
    st.container.attach(mesh);
    mesh.userData.rubble = true;
    mesh.userData.debris = false;
    mesh.traverse((o) => {
      if (!o.isMesh) return;
      o.userData.noCollide = true;
      o.userData.rubble = true;
    });
    st.rubble.push(mesh);
    this.#mergeSoon(st);
  }

  #mergeSoon(st) {
    st.mergeAt = this.time + 0.6;
  }

  #scene() {
    return destruction.scene;
  }

  // ---- wreck, fall, tear --------------------------------------------------------------------------

  /** Metal and complex things: dents where hit; at 0 the wrecked look. */
  #wreck(st, rec, live, newHits) {
    const view = st.view, root = view.object, container = st.container;
    const fresh = newHits.length ? newHits : st.dentsDone ? [] : rec.hits ?? [];
    st.dentsDone = true;
    if (fresh.length) {
      view.unmergeStill?.();
      root.updateMatrixWorld(true);
      for (const h of fresh) this.#dent(st, h);
      if (live) for (const h of fresh) puffs.sparks(root.localToWorld(new THREE.Vector3().fromArray(h.p)), { count: 5, seed: h.s, dir: new THREE.Vector3().fromArray(h.d).transformDirection(root.matrixWorld) });
      this.#mergeSoon(st);
    }
    if (rec.broken && !st.wrecked) {
      view.unmergeStill?.();
      const last = (rec.hits ?? []).at(-1);
      const dir = last ? new THREE.Vector3().fromArray(last.d) : null;
      st.wrecked = true;
      st.undo.push(wreck(container, { seed: seedOf(st.id, last?.s ?? 1), dir, power: last?.w ?? 50, live, tilt: view.entity.interact?.type === 'vehicle' ? 3 : 7 }));
      if (live) puffs.dust(root.getWorldPosition(new THREE.Vector3()), { color: '#5a5550', count: 10, spread: 2, seed: last?.s ?? 1 });
      hooks.physics?.refitObject?.(st.id);
      this.#mergeSoon(st);
    }
  }

  /** Pushes the surface in around a hit (geometry copied first: models share theirs). */
  #dent(st, h) {
    const container = st.container, root = st.view.object;
    const worldScale = container.getWorldScale(_w).x || 1;
    const at = root.localToWorld(new THREE.Vector3().fromArray(h.p));
    const dir = new THREE.Vector3().fromArray(h.d).transformDirection(root.matrixWorld);
    const radius = Math.min(0.7, 0.08 + h.w / 300); // m
    const depth = Math.min(0.18, 0.012 + h.w / 900); // m
    for (const mesh of solidMeshes(container, (o) => !o.userData.rubble)) {
      const g = mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const sphere = g.boundingSphere.clone().applyMatrix4(mesh.matrixWorld);
      if (sphere.distanceToPoint(at) > radius) continue;
      if (g.attributes.position.count > 40000) continue;
      if (!mesh.userData.dentOrig) {
        st.dents.push({ mesh, geometry: g });
        mesh.userData.dentOrig = true;
        mesh.geometry = g.clone();
        // Plain float positions (the loader's quantized ones are converted already; interleaved are not).
        const p = mesh.geometry.attributes.position;
        if (p.isInterleavedBufferAttribute || p.normalized || !(p.array instanceof Float32Array)) {
          const arr = new Float32Array(p.count * 3);
          for (let i = 0; i < p.count; i++) (arr[i * 3] = p.getX(i)), (arr[i * 3 + 1] = p.getY(i)), (arr[i * 3 + 2] = p.getZ(i));
          mesh.geometry.setAttribute('position', new THREE.BufferAttribute(arr, 3));
        }
      }
      const pos = mesh.geometry.attributes.position;
      const inv = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
      const localAt = at.clone().applyMatrix4(inv);
      const localDir = dir.clone().transformDirection(inv);
      const s = mesh.getWorldScale(new THREE.Vector3()).x || worldScale;
      const R = radius / s, D = depth / s;
      let moved = false;
      for (let i = 0; i < pos.count; i++) {
        _v.fromBufferAttribute(pos, i);
        const d = _v.distanceTo(localAt);
        if (d >= R) continue;
        const k = (1 - (d / R) ** 2) ** 2;
        _v.addScaledVector(localDir, D * k);
        pos.setXYZ(i, _v.x, _v.y, _v.z);
        moved = true;
      }
      if (moved) {
        pos.needsUpdate = true;
        mesh.geometry.computeVertexNormals();
        mesh.geometry.computeBoundingSphere();
      }
    }
  }

  /** Plants: at 0 they fall over, away from the last hit, about their foot. */
  #fall(st, rec, live) {
    const view = st.view;
    if (!rec.broken || st.fallen) {
      if (live && (rec.hits ?? []).length) this.#shake(st);
      return;
    }
    st.fallen = true;
    const last = (rec.hits ?? []).at(-1);
    const r = rng(seedOf(st.id, last?.s ?? 1, 'fall'));
    const d = last ? new THREE.Vector3().fromArray(last.d) : new THREE.Vector3(r() - 0.5, 0, r() - 0.5);
    d.y = 0;
    if (d.lengthSq() < 1e-6) d.set(1, 0, 0);
    d.normalize();
    const axis = new THREE.Vector3().crossVectors(UP, d).normalize();
    const angle = (78 + r() * 10) * (Math.PI / 180);
    const model = view.model;
    const q0 = model.quaternion.clone();
    const target = new THREE.Quaternion().setFromAxisAngle(axis, angle).multiply(q0);
    st.undo.push(() => {
      model.quaternion.copy(q0);
      st.falling = null;
      st.fallen = false;
    });
    if (live) st.falling = { model, q0, target, t: 0, seconds: 1.4 + r() * 0.5 };
    else {
      model.quaternion.copy(target);
      hooks.physics?.refitObject?.(st.id);
    }
  }

  #stepFall(st, dt) {
    const f = st.falling;
    f.t += dt;
    const k = Math.min(1, f.t / f.seconds);
    f.model.quaternion.slerpQuaternions(f.q0, f.target, k * k); // speeding up as it goes
    if (k < 1) return;
    st.falling = null;
    if (!this.#current(st)) return;
    const p = st.view.object.getWorldPosition(new THREE.Vector3());
    puffs.dust(p, { color: '#8a7a5f', count: 8, spread: 3, seed: seedOf(st.id, 'land') });
    hooks.physics?.refitObject?.(st.id);
  }

  #shake(st) {
    const model = st.view.model;
    const q0 = model.quaternion.clone();
    const r = rng(seedOf(st.id, this.time));
    const axis = new THREE.Vector3(r() - 0.5, 0, r() - 0.5).normalize();
    let t = 0;
    const tick = () => {
      t += 1 / 60;
      if (t >= 0.5 || !this.#current(st) || st.fallen) return void (st.fallen || model.quaternion.copy(q0));
      model.quaternion.copy(q0).multiply(_q.setFromAxisAngle(axis, Math.sin(t * 40) * 0.04 * (1 - t / 0.5)));
      requestAnimationFrame(tick);
    };
    tick();
  }

  /** Soft things: at 0 they sag (squashed, a little tipped) and lose some fluff. */
  #tear(st, rec, live) {
    if (!rec.broken || st.torn) return;
    st.torn = true;
    const model = st.view.model;
    const s0 = model.scale.clone(), q0 = model.quaternion.clone();
    const r = rng(seedOf(st.id, 'tear'));
    model.scale.set(s0.x * (1.04 + r() * 0.04), s0.y * (0.62 + r() * 0.1), s0.z * (1.04 + r() * 0.04));
    model.quaternion.multiply(_q.setFromAxisAngle(new THREE.Vector3(r() - 0.5, 0, r() - 0.5).normalize(), (3 + r() * 5) * (Math.PI / 180)));
    st.undo.push(() => {
      model.scale.copy(s0);
      model.quaternion.copy(q0);
      st.torn = false;
    });
    if (live) puffs.dust(st.view.object.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 0.5, 0)), { color: '#efe9df', count: 14, spread: 1.6, rise: 0.4, seed: seedOf(st.id, 'fluff') });
    hooks.physics?.refitObject?.(st.id);
  }

  /** A broken lamp goes dark. */
  #lightsOff(st, off) {
    if (off && !st.lights.length) {
      st.view.model.traverse((o) => o.isLight && o.visible && (st.lights.push(o), (o.visible = false)));
    } else if (!off && st.lights.length) {
      for (const l of st.lights) l.visible = true;
      st.lights = [];
    }
  }

  // ---- repair -----------------------------------------------------------------------------------------

  /** Back to the whole model: chunks and rubble go, hidden meshes come back, looks undone. */
  #repair(st) {
    debris.clear(st.id);
    this.#forgetView(st, true);
  }

  /** Drops what was built for a view; `restore`: the view stays, so its original look comes back. */
  #forgetView(st, restore = false) {
    const view = st.view;
    const live = restore && this.#current(st);
    if (live) view.unmergeStill?.();
    st.falling = null;
    if (live) for (const u of st.undo.reverse()) u();
    st.undo = [];
    for (const d of st.dents) {
      if (live) {
        d.mesh.geometry.dispose();
        d.mesh.geometry = d.geometry;
      }
      d.mesh.userData.dentOrig = false;
    }
    st.dents = [];
    if (st.chunkRoot) {
      st.chunkRoot.removeFromParent();
      disposeTree(st.chunkRoot);
    }
    for (const r of st.rubble) {
      r.removeFromParent();
      disposeTree(r);
    }
    if (live) for (const m of st.hidden) m.visible = true;
    if (live) for (const l of st.lights) l.visible = true;
    st.lights = [];
    st.hidden = [];
    st.rubble = [];
    st.chunks = null;
    st.chunkRoot = null;
    st.removed = new Set();
    st.mode = null;
    st.wrecked = false;
    st.dentsDone = false;
    st.refitTried = false;
    st.fallen = false;
    st.torn = false;
    st.flying = 0;
    st.gen++;
    if (live) {
      view.mergeStill?.();
      hooks.physics?.refitObject?.(st.id);
    }
  }
}

// ---- helpers ------------------------------------------------------------------------------------------

/** Marks in `hits` that are not in `before` (by seed). */
function newMarks(hits, before) {
  const seen = new Set((before ?? []).map((h) => h.s));
  return hits.filter((h) => !seen.has(h.s));
}

function guessMaterial(e) {
  return materialOf({ name: e?.name ?? '', tags: e?.tags ?? [], asset: e?.asset ?? '', prefab: e?.prefab ?? '', parts: e?.parts ?? null });
}

/** What a hit throws up: dust and chips of the material, sparks off metal, glitter off glass. */
function hitPuff(at, mat, seed, dir) {
  const M = MATERIALS[mat] ?? MATERIALS.wood;
  if (M.breaks === 'dent') return puffs.sparks(at, { count: 5, seed, dir });
  if (M.breaks === 'shatter') return puffs.sparks(at, { count: 3, seed, dir });
  puffs.dust(at, { color: M.breaks === 'fall' ? '#6f8a4a' : M.cap, count: M.breaks === 'crumble' ? 5 : 3, spread: 0.35, rise: 0.4, size: 0.35, life: 1.1, seed });
}

/** Height of what is below a point, leaving out one object's own colliders. */
function groundBelow(x, y, z, skip) {
  const ph = hooks.physics;
  if (ph?.ready) {
    const hit = ph.raycast({ x, y, z }, { x: 0, y: -1, z: 0 }, 60, { skip, still: true });
    if (hit) return y - hit.distance;
  }
  return destruction.entities ? destruction.entities.ground(x, z) : 0;
}

destruction.register('object', new ObjectDamage());
