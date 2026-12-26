// Turns world entities (plain data from the server) into three.js objects,
// with materialize / dissolve animations.

import * as THREE from 'three';
import { makeHeightField, buildTerrainMesh, horizonHeight, paletteLowColor, realisticGround } from './terrain.js';
import { getPrefab, unitShape, material } from './prefabs.js';
import { placeScatter } from './destruct-ground.js';
import { tween, ease, spawnRing } from './fx.js';
import { buildCity, cityFootprint } from './city.js';
import { loadModelParts, instantiateModel, findClip, inPlace, splitAsset, releaseModel } from './assets.js';
import { instantiateCharacter } from './character.js';
import { registryClip } from './anims.js';
import { naturalSpeed, matchSpeed, calmTime } from './stride.js';
import { standardize, fallbackProfile, clipInfo } from './profile.js';
import { behaviorPose } from './behavior.js';
import { cityLayout } from './city-layout.js';
import { zoneAt, surfaceY } from './zones.js';
import { entityQuaternion, isTilted } from './pose.js';
import { buildWater, makeWaterNormalMap } from './water.js';
import { mergeParts, mergeStill, mergeable, stillModel, fitVertexBuffers } from './merge.js';
import { CulledInstances, partsSphere, SHADOW_CELL } from './instcull.js';
import { PoseBlend, ClipOverlay } from './pose-layer.js';
import { resolvePose } from './posing.js';
import { instantiateScan, isScan } from './scans.js';

const layouts = new WeakMap();

const D2R = Math.PI / 180;
const MAX_DYNAMIC_LIGHTS = 16;

// Worlds with very many models (an asset showroom, a huge build) load object models by distance:
// with more than `min` model objects, a model loads once the camera is within `load` meters
// and is put back to sleep beyond `unload` (a wire box stands in for it, drawn within `show`).
// Smaller worlds load everything at once, as before.
const LAZY = { min: 150, load: 120, unload: 180, parallel: 4, show: 400 };
const modelUsers = new Map(); // model file ("sf:...", "ph:...", "pk:...") -> loaded objects using it
const isModel = (e) => e.kind === 'object' && !!(e.asset || e.character);

export class Entities {
  constructor(scene, env) {
    this.scene = scene;
    this.env = env;
    this.views = new Map(); // id -> view
    this.cityDefs = new Map(); // id -> city entity (cities flatten the terrain under them)
    this.clock = () => Date.now() / 1000; // shared clock in seconds (main.js syncs it to the server)
    this.playerPos = () => null; // id -> Vector3 of a player (for "follow")
    this.onBuilt = null; // (worldPosition) => void, used for build beams
    this.waterNormal = makeWaterNormalMap();
    this.lazy = { ...LAZY, hint: 0, count: null, loading: 0, wake: [], sleep: [] }; // distance loading of object models (the numbers can be tuned here)
    this.placeScatter = placeScatter; // (e, zoneCtx) -> copies (destruct-ground.js); destruct-terrain.js wraps it (craters, felled trees)
    this.viewHooks = new Set(); // fn(view) after a view is built (destruct-terrain.js)

    // Ground that continues the land out to the horizon (a ring around the main terrain).
    this.horizon = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ roughness: 1, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4 }),
    );
    this.horizon.receiveShadow = true;
    this.horizon.visible = false;
    scene.add(this.horizon);
  }

  #updateHorizon() {
    const terrains = [...this.views.values()].filter((v) => v.kind === 'terrain').map((v) => v.entity);
    const main = terrains.sort((a, b) => b.size - a.size)[0];
    this.horizon.visible = !!main && (main.edge_falloff ?? true);
    if (!this.horizon.visible) return;
    const [cx, cz] = main.center ?? [0, 0];
    this.horizon.geometry.dispose();
    const g = new THREE.RingGeometry((main.size / 2) * 0.97, 40000, 96, 1);
    g.rotateX(-Math.PI / 2);
    this.horizon.geometry = g;
    this.horizon.position.set(cx, horizonHeight(main) - 0.3, cz);
    const hm = this.horizon.material;
    hm.color.set(paletteLowColor(main));
    hm.map = null;
    hm.needsUpdate = true;
    if (main.look === 'realistic') {
      // World-space UVs so the ring continues the terrain's photo texture.
      realisticGround(main).then(({ texture, tile }) => {
        if (!texture || this.horizon.geometry !== g) return;
        const p = g.attributes.position, uv = g.attributes.uv;
        for (let i = 0; i < p.count; i++) uv.setXY(i, (p.getX(i) + cx) / tile, (p.getZ(i) + cz) / tile);
        uv.needsUpdate = true;
        hm.map = texture;
        hm.color.set('#ffffff');
        hm.needsUpdate = true;
      });
    }
  }

  /** Zone context for zones.js (cached until the world changes). */
  zoneCtx() {
    if (!this._ctx) {
      const fields = this.fields();
      this._ctx = {
        cities: [...this.cityDefs.values()].map((e) => {
          if (!layouts.has(e)) layouts.set(e, cityLayout(e));
          return { e, L: layouts.get(e), y0: this.#cityBase(e) };
        }),
        waters: [...this.views.values()].filter((v) => v.kind === 'water').map((v) => v.entity),
        ground: (x, z) => this.terrainGround(x, z),
        hasTerrain: fields.length > 0 || this.cityDefs.size > 0,
      };
    }
    return this._ctx;
  }

  /** Areas flattened by cities. */
  #zones() {
    return [...this.cityDefs.values()].map((e) => {
      const { W, D } = cityFootprint(e);
      return { cx: e.center[0], cz: e.center[1], hw: W / 2, hd: D / 2, margin: 70 };
    });
  }

  /** A city sits at the base height of the terrain under its center (or 0). */
  #cityBase(e) {
    for (const v of this.views.values()) if (v.kind === 'terrain' && v.field.contains(e.center[0], e.center[1])) return v.entity.base_height ?? 0;
    return 0;
  }

  /** Rebuild all views of a kind in place (no animation), e.g. terrain after a city changed. */
  #rebuild(kind) {
    for (const v of [...this.views.values()].filter((x) => x.kind === kind)) {
      this.#remove(v.entity.id, false);
      this.#create(v.entity, false);
    }
  }

  // ---- ground queries (used by snapping, scatter and walking) -----------

  fields() {
    return [...this.views.values()].filter((v) => v.kind === 'terrain').map((v) => v.field);
  }

  /** Terrain only (no city surfaces). */
  terrainGround(x, z) {
    let h = -Infinity;
    for (const f of this.fields()) if (f.contains(x, z)) h = Math.max(h, f.heightAt(x, z));
    return h === -Infinity ? 0 : h;
  }

  /** Walkable surface: sidewalks and roads in cities, otherwise terrain. */
  ground(x, z) {
    return surfaceY(this.zoneCtx(), x, z);
  }

  slope(x, z) {
    const e = 1.5;
    return Math.hypot(this.ground(x + e, z) - this.ground(x - e, z), this.ground(x, z + e) - this.ground(x, z - e)) / (2 * e);
  }

  waterLevel(x, z) {
    let level = -Infinity;
    for (const v of this.views.values()) {
      if (v.kind !== 'water') continue;
      const { center } = v.entity;
      const [sx, sz] = waterSize(v.entity);
      if (Math.abs(x - center[0]) <= sx / 2 && Math.abs(z - center[1]) <= sz / 2) level = Math.max(level, v.entity.level);
    }
    return level;
  }

  // ---- ops -------------------------------------------------------------

  loadSnapshot(world) {
    for (const id of [...this.views.keys()]) this.#remove(id, false);
    // Terrain first so everything else can snap onto it.
    this.cityDefs = new Map(world.entities.filter((e) => e.kind === 'city').map((e) => [e.id, e]));
    const order = { terrain: 0, city: 1, water: 2, scatter: 3, object: 4 };
    const list = [...world.entities].sort((a, b) => order[a.kind] - order[b.kind]);
    this.lazy.hint = list.filter(isModel).length; // known before the first object is built
    for (const e of list) this.#create(e, false);
    this.lazy.hint = 0;
    this.#groundChanged();
  }

  apply(op) {
    switch (op.kind) {
      case 'upsert':
        return this.#upsert(op.entity);
      case 'remove': {
        const cities = op.ids.filter((id) => this.cityDefs.delete(id));
        for (const id of op.ids) this.#remove(id, true);
        if (cities.length) this.#rebuild('terrain');
        return this.#groundChanged();
      }
      case 'clear':
        this.cityDefs.clear();
        for (const id of [...this.views.keys()]) this.#remove(id, true);
        return this.#groundChanged();
    }
  }

  #upsert(entity) {
    const old = this.views.get(entity.id);
    if (old && old.kind === 'object' && entity.kind === 'object' && sameExceptTransform(old.entity, entity)) {
      old.entity = entity;
      this.#glideObject(old);
      return;
    }
    // A character whose look changed (sliders, voice): re-shaped in place, same body and pose.
    if (old?.character && entity.kind === 'object' && entity.character && sameExceptTransform({ ...old.entity, character: null }, { ...entity, character: null })) {
      const moved = JSON.stringify([old.entity.position, old.entity.rotation_y, old.entity.scale]) !== JSON.stringify([entity.position, entity.rotation_y, entity.scale]);
      old.entity = entity;
      old.character.apply(entity.character);
      if (moved) this.#glideObject(old);
      return;
    }
    if (old?.kind === 'city' && entity.kind === 'city' && sameFootprint(old.entity, entity)) {
      this.cityDefs.set(entity.id, entity);
      // Street life and surfaces only (focus-mode swaps, speeds, removals): changed in place,
      // the buildings stay and walkers and cars keep going.
      if (old.refresh?.(entity)) {
        old.entity = entity;
        layouts.set(entity, old.layout); // the layout reads none of those fields
        this._ctx = null;
        return;
      }
      this.#remove(entity.id, false);
      this.#create(entity, false);
      return;
    }
    if (old) this.#remove(entity.id, true);
    if (old?.kind === 'city' && entity.kind !== 'city') this.cityDefs.delete(entity.id);
    if (entity.kind === 'city') this.cityDefs.set(entity.id, entity);
    this.#create(entity, true);
    if (entity.kind === 'city') this.#rebuild('terrain'); // flatten the land under the new city
    if (entity.kind === 'terrain') this.#rebuild('city'); // cities sit at the terrain's base height
    if (['terrain', 'water', 'city'].includes(entity.kind)) this.#groundChanged();
  }

  #create(entity, animate) {
    const build = { terrain: this.#terrain, water: this.#water, scatter: this.#scatter, object: this.#object, city: this.#city }[entity.kind];
    if (!build) return;
    this._ctx = null;
    this.lazy.count = null;
    const view = build.call(this, entity, animate);
    view.kind = entity.kind;
    view.entity = entity;
    this.views.set(entity.id, view);
    this.scene.add(view.object);
    for (const fn of this.viewHooks) fn(view);
    if (animate && view.anchor) this.onBuilt?.(view.anchor);
  }

  #remove(id, animate) {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    this._ctx = null;
    this.lazy.count = null;
    const done = () => {
      this.scene.remove(view.object);
      view.dispose?.();
    };
    if (!animate) return done();
    const o = view.object;
    const s0 = o.scale.clone();
    tween(view.kind === 'terrain' ? 0.8 : 0.35, (k) => {
      if (view.kind === 'terrain' || view.kind === 'water') o.scale.set(s0.x, Math.max(0.001, s0.y * (1 - k)), s0.z);
      else o.scale.copy(s0).multiplyScalar(Math.max(0.001, 1 - k));
    }, { easing: ease.inOutCubic, onDone: done });
  }

  /** Re-place everything that sits on the ground after the land changed. */
  #groundChanged() {
    this.env.hasTerrain = this.fields().length > 0 || this.cityDefs.size > 0;
    this.#updateHorizon();
    for (const v of this.views.values()) {
      if (v.kind === 'object') this.#placeObject(v, v.object, v.entity);
      if (v.kind === 'scatter' && !v.animating) v.layout();
    }
  }

  update(dt, time, camera) {
    const night = this.env.night ?? 0;
    const now = this.clock();
    for (const v of this.views.values()) v.update?.(dt, time, camera, night, now);
    this.#lazyStep();
  }

  // ---- distance loading of object models (LAZY) --------------------------

  /** True in worlds with so many model objects that they load by distance. */
  #lazyOn() {
    const L = this.lazy;
    if (L.count === null) {
      L.count = 0;
      for (const v of this.views.values()) if (v.lazy) L.count++;
    }
    const n = Math.max(L.count, L.hint);
    // Denser worlds load a smaller bubble, so the number of live models stays bounded
    // (an asset showroom with hundreds of models side by side would otherwise load ~150 at once).
    if (!L.tuned) {
      const k = Math.min(1, Math.sqrt(L.min / Math.max(n, 1)) * 0.6);
      if (n > L.min) (L.load = Math.max(35, LAZY.load * k)), (L.unload = L.load * 1.5), (L.parallel = 3);
      else (L.load = LAZY.load), (L.unload = LAZY.unload);
    }
    return n > L.min;
  }

  /** Per object and frame: asks for its model when the camera is near, for sleep when it is far. */
  #lazyTick(view, camera) {
    const L = view.lazy, e = view.entity;
    if (!camera || !e || L.state === 'loading' || L.state === 'failed') return;
    const p = view.object.position;
    const d = p.distanceTo(camera.position) - Math.min(60, (e.height ?? 0) * (e.scale ?? 1)); // big things count from their edge, roughly
    if (L.state === 'dormant') {
      const on = this.#lazyOn();
      if (L.box) (L.box.visible = d < this.lazy.show), L.box.position.copy(p);
      if (!on || d < this.lazy.load) this.lazy.wake.push([d, view]);
    } else if (d > this.lazy.unload && !L.busy && this.#lazyOn()) this.lazy.sleep.push(view);
  }

  /** After the views' updates: start the nearest waiting models (a few at a time), put far ones to sleep. */
  #lazyStep() {
    const L = this.lazy;
    if (L.wake.length) {
      L.wake.sort((a, b) => a[0] - b[0]);
      for (const [, view] of L.wake) {
        if (L.loading >= L.parallel) break;
        if (this.views.get(view.entity.id) === view && view.lazy.state === 'dormant') view.lazy.wake();
      }
      L.wake.length = 0;
    }
    if (L.sleep.length) {
      // A sleeping object is a fresh view without its model, so physics, interactions and
      // vehicles (which follow views by identity) drop what they built for the old one.
      for (const view of L.sleep.splice(0, 4)) {
        const e = view.entity;
        if (this.views.get(e.id) !== view) continue;
        const file = view.lazy.file;
        this.#remove(e.id, false);
        L.hint = L.min + 1; // stays dormant even when it is the one object over the limit
        this.#create(e, false);
        L.hint = 0;
        if (file && !modelUsers.get(file)) releaseModel(file);
      }
      L.sleep.length = 0;
    }
  }

  // ---- city ------------------------------------------------------------

  #city(e, animate) {
    return buildCity(e, this.#cityBase(e), { animate });
  }

  // ---- terrain ---------------------------------------------------------

  #terrain(e, animate) {
    const field = makeHeightField(e, () => this.#zones());
    const mesh = buildTerrainMesh(e, field);
    if (animate) {
      mesh.scale.y = 0.001;
      tween(2.4, (k) => (mesh.scale.y = Math.max(0.001, k)), { easing: ease.outCubic });
    }
    const [cx, cz] = e.center ?? [0, 0];
    return {
      object: mesh,
      field,
      anchor: new THREE.Vector3(cx, field.heightAt(cx, cz), cz),
      update: (dt, time, camera) => mesh.userData.update?.(camera), // its forests: near or far trees (terrain-trees.js)
      dispose: () => {
        mesh.geometry.dispose();
        mesh.material.dispose();
      },
    };
  }

  // ---- water -----------------------------------------------------------

  #water(e, animate) {
    // Depth-aware lake / river / sea surface (water.js); re-bakes its depth when the terrain changes.
    return buildWater(e, {
      animate,
      normalMap: this.waterNormal,
      scene: this.scene,
      env: this.env,
      fields: () => this.fields(),
      stamp: () => this.zoneCtx(),
    });
  }

  // ---- scatter (instanced) ---------------------------------------------

  // Foliage of library trees, bushes and grass tufts (alpha-cut leaf cards). Many models ship leaf
  // photos far paler than real leaves (pine needles at ~0.18 albedo, where a pine canopy is ~0.05),
  // so in sunshine whole forests read mint-white against the meadows. Such leaves are darkened
  // toward a natural foliage albedo and made a little richer, keeping their hue: the material's
  // color is set from the average of the leaf photo's opaque texels. One graded copy per material.
  static #foliage = new WeakMap();
  #foliageMaterial(mat) {
    if (Array.isArray(mat)) return mat.map((m) => this.#foliageMaterial(m));
    const img = mat?.map?.image;
    if (!(mat?.alphaTest > 0) || !mat.color || !img?.width || typeof document === 'undefined') return mat;
    let graded = Entities.#foliage.get(mat);
    if (graded) return graded;
    graded = mat;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 64, 64);
      const px = ctx.getImageData(0, 0, 64, 64).data;
      const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 128) continue;
        r += lin(px[i]);
        g += lin(px[i + 1]);
        b += lin(px[i + 2]);
        n++;
      }
      if (n > 40) {
        [r, g, b] = [r / n, g / n, b / n];
        const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const k = Math.min(1, Math.max(0.55, 0.09 / L)); // never brighter, at most about half as bright
        const t = (v) => Math.min(1.3, Math.max(0.2, (Math.max(0, L + (v - L) * 1.25) * k) / Math.max(v, 1e-4)));
        graded = mat.clone();
        graded.color.multiply(new THREE.Color(t(r), t(g), t(b)));
      }
    } catch {
      // an image the canvas cannot read: keep the material as it is
    }
    Entities.#foliage.set(mat, graded);
    return graded;
  }

  #scatter(e, animate) {
    const root = new THREE.Group();
    const meshes = [];
    const view = { object: root, animating: false, instances: [] };
    // Drawn instance by instance where the camera looks; shadows cast by twins inside the sun's
    // shadow box (instcull.js). The twins live in a group of their own (solids.js reads the
    // scatter's own meshes, the direct children).
    const shadowGroup = new THREE.Group();
    root.add(shadowGroup);
    let culler = null;
    const addParts = (parts) => {
      for (const { geometry, material: mat, matrix } of parts) {
        const m = new THREE.InstancedMesh(geometry, e.asset ? this.#foliageMaterial(mat) : mat, e.count);
        m.castShadow = !['grass', 'flower', 'cloud'].includes(e.prefab);
        m.receiveShadow = true;
        m.frustumCulled = false;
        m.count = 0;
        m.userData.partMatrix = matrix ?? null;
        root.add(m);
        meshes.push(m);
      }
      culler = new CulledInstances(meshes, shadowGroup, partsSphere(meshes), { shadows: meshes.some((m) => m.castShadow), shadowCell: SHADOW_CELL / Math.max(1, e.scale_max ?? 1.3) });
    };
    const tmp = new THREE.Object3D();
    const combined = new THREE.Matrix4();

    const writeAll = (growth) => {
      const list = view.instances;
      if (!growth && culler) {
        // Placed for good: the culler draws them from here on.
        culler.setCandidates(list.filter((it) => !it.hidden).map((it) => { // hidden: felled or blown away (destruct-terrain.js)
          tmp.position.set(it.x, it.y, it.z);
          tmp.rotation.set(it.tilt, it.rot, 0);
          tmp.scale.setScalar(Math.max(0.0001, it.s));
          tmp.updateMatrix();
          return { m: tmp.matrix.clone() };
        }));
        return;
      }
      // Growing in: every instance, in the view and in the shadows, while they move.
      const all = [...meshes, ...(culler?.twins ?? [])];
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        const g = growth ? growth(it) : 1;
        tmp.position.set(it.x, it.y, it.z);
        tmp.rotation.set(it.tilt, it.rot, 0);
        tmp.scale.setScalar(Math.max(0.0001, it.hidden ? 0 : it.s * g));
        tmp.updateMatrix();
        for (const m of all) m.setMatrixAt(i, m.userData.partMatrix ? combined.multiplyMatrices(tmp.matrix, m.userData.partMatrix) : tmp.matrix);
      }
      for (const m of all) {
        m.count = list.length;
        m.visible = list.length > 0;
        m.instanceMatrix.needsUpdate = true;
      }
    };

    view.layout = () => {
      view.instances = this.#placeScatter(e);
      writeAll(null);
    };
    view.redraw = () => !view.animating && writeAll(null); // the copies' flags or places changed (destruct-terrain.js)

    let grow = null; // { t } while growing in
    view.update = (dt, time, camera) => {
      if (grow) {
        const spread = 1.8;
        grow.t += dt;
        writeAll((it) => ease.outBack(Math.min(1, Math.max(0, (grow.t - it.delay * spread) / 0.5))));
        if (grow.t > spread + 0.6) {
          grow = null;
          view.animating = false;
          writeAll(null);
        }
        return;
      }
      if (!view.animating) culler?.update(camera);
    };
    const growIn = () => {
      view.animating = true;
      grow = { t: 0 };
    };

    view.instances = this.#placeScatter(e);
    if (e.asset) {
      // Library model: instances appear once it has loaded.
      view.animating = true;
      loadModelParts(e.asset, null, e.height).then(({ merged }) => {
        if (view.disposed) return;
        addParts(merged); // one draw per material, not per mesh of the model
        view.animating = false;
        if (animate) growIn();
        else writeAll(null);
      }).catch((err) => console.warn('[scatter] asset failed', e.asset, err));
    } else {
      addParts(getPrefab(e.prefab, e.color));
      if (animate && view.instances.length) growIn();
      else writeAll(null);
    }

    const c = e.center;
    view.anchor = new THREE.Vector3(c[0], (e.altitude ?? this.ground(c[0], c[1])) + 2, c[1]);
    view.dispose = () => {
      view.disposed = true;
      culler?.dispose();
      meshes.forEach((m) => m.dispose());
    };
    return view;
  }

  #placeScatter(e) {
    // Shared with the server (destruct-ground.js), so "<scatter>#i<n>" names the same copy everywhere.
    return this.placeScatter(e, this.zoneCtx());
  }

  // ---- objects ---------------------------------------------------------

  #object(e, animate) {
    const root = new THREE.Group();
    const model = new THREE.Group(); // animations act on this, transforms on root
    root.add(model);
    const disposables = [];

    let disposed = false;
    const anim = { mixer: null, clips: [], action: null, profile: null, roles: null, natural: new Map() };
    // Models load at once, or by distance in worlds with very many of them (LAZY): then the
    // object starts as 'dormant' and view.update asks for the model when the camera is near.
    const lazy = e.asset || e.character ? { state: 'dormant', file: e.asset ? splitAsset(e.asset).base : null, box: null, wake: null, busy: false } : null;
    const dropBox = () => {
      if (lazy?.box) this.scene.remove(lazy.box), (lazy.box = null);
    };
    if (lazy) {
      // Full copy with skeleton and animations; feet are grounded in the real pose.
      // Characters (character.js) are built from their spec, face +Z and bring the library's
      // clips; view.character.apply(spec) re-shapes them in place.
      lazy.wake = () => {
        lazy.state = 'loading';
        this.lazy.loading++;
        // Photoreal scans ("sc:", scans.js): splats, not a glTF; still, no clips, no collisions.
        (e.character ? instantiateCharacter(e.character) : isScan(e.asset) ? instantiateScan(e.asset, { height: e.height ?? null }) : instantiateModel(e.asset, { height: e.height ?? null, poseClip: e.idle_clip ?? null, near: root.position })).then(async (inst) => {
        if (disposed) return inst.dispose?.();
        // (a character keeps its walk / run speeds current as its legs change: inst.natural)
        if (inst.apply) (view.character = inst), (anim.natural = inst.natural), disposables.push(() => inst.dispose());
        if (inst.scan) (view.scan = inst), disposables.push(() => inst.dispose());
        // A script's entity.expression() (the '#face' variable, scripts.js) shows over the spec's.
        if (inst.setExpression && view.scriptFace) inst.setExpression(view.scriptFace.name ?? view.scriptFace.units ?? null, { intensity: view.scriptFace.intensity, fade: 0 });
        // The asset standard (profile.js): what each clip does (idle / walk / run / other, by
        // measurement), which way the model faces, and for humanoids the shared library's
        // idle / walk / run for the roles they lack. Measured on the bare instance, before
        // anything plays (once per asset).
        const profile = inst.apply || inst.scan ? fallbackProfile(inst.clips) : await standardize(inst, { asset: e.asset }).catch((err) => {
          console.warn('[object] profile failed', e.asset, err);
          return fallbackProfile(inst.clips);
        });
        if (disposed) return;
        if (lazy.file) {
          // Counted per model file, so a file is released only when no loaded object uses it.
          modelUsers.set(lazy.file, (modelUsers.get(lazy.file) ?? 0) + 1);
          disposables.push(() => {
            modelUsers.set(lazy.file, Math.max(0, (modelUsers.get(lazy.file) ?? 1) - 1));
            inst.mixer?.stopAllAction();
            inst.root.traverse((o) => o.isSkinnedMesh && o.skeleton?.dispose());
          });
        }
        lazy.state = 'loaded';
        dropBox();
        // Ground speed each walk / run clip is animated for, at this copy's size (m/s).
        for (const c of inst.clips) {
          const info = clipInfo(profile, c);
          if ((info?.role !== 'walk' && info?.role !== 'run') || c.userData?.aliasOf || inst.apply) continue;
          const v = info.speed && profile.height ? (info.speed * inst.size.y) / profile.height : naturalSpeed(inst.root, inst.mixer, inPlace(c, inst.root));
          if (v) anim.natural.set(c, v);
        }
        // Facing: the measured correction (on top of the entity's facing_offset); vehicles
        // without one turn their long side forward, as the street props and traffic do.
        const turn = new THREE.Group();
        turn.rotation.y = (profile.forward ?? 0) * D2R;
        if (!profile.forward && e.align_long && inst.size && inst.size.x > inst.size.z) turn.rotation.y = Math.PI / 2;
        turn.add(inst.root);
        model.add(turn);
        anim.mixer = inst.mixer;
        anim.clips = inst.clips;
        anim.root = inst.root;
        anim.profile = profile;
        anim.roles = clipRoles(inst.clips, profile);
        view.clipNames = inst.clips.map((c) => c.name);
        view.clipRoles = Object.fromEntries(inst.clips.map((c) => [c.name, clipInfo(profile, c)?.role ?? 'other']));
        view.profile = profile;
        view.size = inst.size;
        // A still model (no clips, skeleton or morphs) draws merged per material (merge.js);
        // vehicles.js undoes it while it cuts a car's wheels out, then merges the rest again.
        if (!inst.apply && !inst.scan) fitVertexBuffers(inst.root); // (WebGPU's limit of 8 vertex buffers, merge.js)
        if (!inst.scan) view.mergeRoot = inst.root; // what destruct-object.js cuts and merge.js merges (the model's own frame)
        if (!inst.scan && mergeable(e) && stillModel(inst)) {
          view.mergeStill = () => {
            view.unmergeStill?.();
            const undo = mergeStill(inst.root, { cacheKey: e.asset });
            view.unmergeStill = undo && (() => (undo(), (view.unmergeStill = null)));
          };
          view.mergeStill();
          disposables.push(() => view.unmergeStill?.());
        }
        inst.root.scale.multiplyScalar(0.001);
        const full = inst.root.scale.x * 1000;
        tween(0.6, (k) => inst.root.scale.setScalar(Math.max(0.001, k) * full), { easing: ease.outBack });
        this.#placeObject(view, root, e);
        // Skinned meshes cache their bounds the first time anything asks (focus mode's
        // highlight and picking). Asked before the next render, three.js would still use the
        // bind matrix from before the model was placed and put those bounds about twice as far
        // from the world origin as the model (seen after a re-create, e.g. a clip change with
        // the focus panel open). Compute them now, with current matrices, and once more in
        // the first animated pose (view.update).
        anim.skinBounds = () => {
          root.updateMatrixWorld(true);
          inst.root.traverse((o) => {
            if (!o.isSkinnedMesh) return;
            o.computeBoundingBox();
            o.boundingSphere = o.boundingBox.getBoundingSphere(new THREE.Sphere());
          });
        };
        anim.skinBounds();
        }).catch((err) => {
          lazy.state = 'failed';
          console.warn('[object] asset failed', e.asset ?? e.character, err);
        }).finally(() => {
          this.lazy.loading--;
          dropBox();
        });
      };
      if (!this.#lazyOn()) lazy.wake();
    } else if (e.prefab) {
      for (const { geometry, material: mat } of getPrefab(e.prefab, e.color)) {
        const m = new THREE.Mesh(geometry, mat);
        m.castShadow = m.receiveShadow = true;
        model.add(m);
      }
    } else {
      for (const p of e.parts ?? []) {
        const m = new THREE.Mesh(unitShape(p.shape), material({
          color: p.color,
          emissive: p.emissive ?? null,
          emissiveIntensity: p.emissive_intensity ?? 1,
          roughness: p.roughness ?? 0.8,
          metalness: p.metalness ?? 0,
          opacity: p.opacity ?? 1,
        }));
        m.scale.set(...p.size.map((v) => Math.max(0.01, v)));
        m.position.set(...p.position);
        if (p.rotation) m.rotation.set(p.rotation[0] * D2R, p.rotation[1] * D2R, p.rotation[2] * D2R);
        m.castShadow = m.receiveShadow = (p.opacity ?? 1) > 0.5;
        if (p.animation) m.userData.anim = { ...p.animation, base: m.position.clone(), baseRot: m.rotation.clone(), baseScale: m.scale.clone() };
        model.add(m);
      }
    }

    if (e.light && this.#lightCount() < MAX_DYNAMIC_LIGHTS) {
      const l = new THREE.PointLight(e.light.color, e.light.intensity ?? 40, e.light.distance ?? 40, 2);
      l.position.set(...(e.light.offset ?? [0, 2, 0]));
      model.add(l);
      disposables.push(() => l.dispose());
    }
    // Part-built: the parts that never move draw merged per material (merge.js).
    let partsUndo = null;
    if (!lazy && !e.prefab && e.parts?.length) {
      partsUndo = mergeParts(model, e);
      disposables.push(() => view.unmergeStill?.());
    }

    const view = {
      object: root,
      model,
      dispose: () => {
        disposed = true;
        disposables.forEach((d) => d());
        dropBox();
      },
    };
    if (!lazy) {
      view.mergeRoot = model;
      if (!e.prefab && e.parts?.length) {
        // As for library models: destruct-object.js un-merges while it cuts, then merges what is left.
        view.unmergeStill = partsUndo && (() => (partsUndo(), (partsUndo = null), (view.unmergeStill = null)));
        view.mergeStill = () => {
          view.unmergeStill?.();
          partsUndo = mergeParts(model, e);
          view.unmergeStill = partsUndo && (() => (partsUndo(), (partsUndo = null), (view.unmergeStill = null)));
        };
      }
    }
    this.#placeObject(view, root, e);
    view.anchor = root.position.clone();
    if (lazy) view.lazy = lazy;
    if (lazy?.state === 'dormant') {
      // Stand-in until the model is asked for: a wire box of about its size (lines, in the
      // scene rather than under the object, so physics and picking never see it).
      const h = Math.max(0.2, (e.height ?? 1.8) * (e.scale ?? 1)), w = Math.min(h, 3);
      lazy.box = new THREE.LineSegments(placeholderGeometry(), placeholderMaterial());
      lazy.box.scale.set(w, h, w);
      lazy.box.position.copy(root.position);
      lazy.box.raycast = () => {};
      lazy.box.visible = false;
      this.scene.add(lazy.box);
    }
    const label = e.label?.text ? makeLabel(this.scene, root, e) : null;
    if (label) disposables.push(label.dispose);

    const animated = [model, ...model.children].filter((o) => o.userData.anim);
    if (e.animation) model.userData.anim = { ...e.animation, base: new THREE.Vector3(), baseRot: new THREE.Euler(), baseScale: new THREE.Vector3(1, 1, 1) };
    // Model animations, chosen by measured role (profile.js), never by name:
    //   moving    an explicit walk/run clip, else the walk or run whose stride best fits the
    //             speed, played at the rate that keeps the feet planted;
    //   standing  an explicit idle, the model's own idle, the shared library's idle
    //             (humanoids), else the calmest frame of its walk, held still. A walk or run
    //             never loops while standing;
    //   "other"   clips (attacks, emotes, deaths...) play only when asked for (e.clip), then
    //             in every state. Legless models (fish, birds) loop their one animation.
    const isLoco = (role) => role === 'walk' || role === 'run';
    const roleOf = (clip) => clipInfo(anim.profile, clip)?.role ?? 'other';
    /** A clip asked for by name: exact name, a renamed copy's original, a role word, a fuzzy name. */
    const resolve = (name, registry = false) => {
      if (!name || !anim.clips.length) return null;
      const R = anim.roles;
      const exact = anim.clips.find((c) => c.name === name);
      if (exact) return exact.userData?.aliasOf ? anim.clips.find((c) => c.name === exact.userData.aliasOf) ?? exact : exact;
      const w = name.toLowerCase();
      if (w === 'idle') return R.idle ?? R.libIdle;
      if (w === 'walk' || w === 'run') return R[w] ?? R.walk ?? R.run;
      // An id of the animation registry ("cmu/05_12") is never a fuzzy match for an own clip.
      return (name.includes('/') ? null : findClip(anim.clips, name)) ?? (registry ? fromRegistry(name, true) : null);
    };
    // Clips of the animation registry (anims.js: imported libraries, built-in and custom
    // procedural clips), by id or friendly name. Fetched and retargeted onto this skeleton
    // when first asked for; until it arrives (and for models that are no humanoids) there is
    // none. looped: a clip that plays once gets a copy that eases back into its start.
    const asked = new Map(); // name [+ '|loop'] -> 'loading' | clip | null
    const fromRegistry = (name, looped) => {
      const key = looped ? `${name}|loop` : name;
      const have = asked.get(key);
      if (have !== undefined) return have === 'loading' ? null : have;
      if (!anim.root) return null;
      asked.set(key, 'loading');
      const inst = view.character ?? { root: anim.root, mixer: anim.mixer };
      registryClip(inst, name, { looped })
        .catch(() => null)
        .then((clip) => {
          if (disposed) return;
          asked.set(key, clip);
          if (!clip) return;
          anim.mixer ??= inst.mixer;
          if (!anim.clips.includes(clip)) anim.clips.push(clip); // (a character keeps the clips in this list fitted to its body)
        });
      return null;
    };
    /**
     * Plays a registry clip now, over whatever the object is doing (scripts: hooks.anims.play).
     * loop false: once, then back to its usual animation. Resolves false if it cannot play it.
     */
    view.playClip = async (name, { loop = false, fade = 0.3, speed = 1 } = {}) => {
      if (!anim.root || !name) return false;
      const token = (anim.onceToken = {});
      const inst = view.character ?? { root: anim.root, mixer: anim.mixer };
      const clip = await registryClip(inst, String(name), { looped: !!loop }).catch(() => null);
      if (disposed || !clip || anim.onceToken !== token) return false;
      anim.mixer ??= inst.mixer;
      // (a copy, so that its play-once action is not the one a looping use of the clip has)
      anim.once = { clip: clip.clone(), loop: !!loop, fade: Math.max(0, +fade || 0), speed: Math.max(0.05, +speed || 1) };
      return true;
    };
    /** Name of the clip that plays now (a registry clip's is its id), or null. */
    view.clipPlaying = () => anim.action?.getClip().name ?? null;
    view.stopClip = () => {
      anim.onceToken = null;
      anim.once = null;
    };
    /** Ground speed a walk / run clip is animated for at this object's size (m/s). */
    const natural = (clip) => {
      const v = anim.natural.get(clip);
      return v ? v * (e.scale ?? 1) : naturalSpeed(root, anim.mixer, inPlace(clip, anim.root));
    };
    /** Ground speed (m/s) its walk or run is animated for, or null (riders pick their gaits from it). */
    view.gaitSpeed = (role) => (anim.roles?.[role] ? natural(anim.roles[role]) : null);
    /** The walk or run that fits `speed` best (own clips first, then the library's). */
    const fitting = (speed) => {
      const key = Math.round(speed * 10);
      anim.fits ??= new Map();
      if (anim.fits.has(key)) return anim.fits.get(key);
      let best = null, bestScore = Infinity;
      for (const c of anim.roles.loco) {
        const v = natural(c);
        if (!v) continue;
        const role = roleOf(c);
        let score = Math.abs(Math.log(Math.max(0.05, speed) / v));
        if (c.userData?.library) score += 0.25;
        if (c !== anim.roles[role]) score += 0.1; // the profile's pick for its gait first
        if (score < bestScore) (best = c), (bestScore = score);
      }
      anim.fits.set(key, best);
      return best;
    };
    const standingIdle = (explicit) => {
      if (explicit && roleOf(explicit) === 'idle') return explicit;
      const own = resolve(e.idle_clip, true);
      if (own && !isLoco(roleOf(own))) return own;
      return anim.roles.idle ?? anim.roles.libIdle ?? null;
    };
    /** { clip, mode: 'loco' | 'hold' | 'loop' | 'raw' } or null (rest pose). */
    const choose = (moving, speed, over = null) => {
      const R = anim.roles;
      // over: a clip the rider's craft asks for ("fly" while a dragon is in the air), if the model has it.
      let explicit = (over && resolve(over)) || resolve(e.clip, true);
      // An upper-body clip (mask "upper": anim-proc.js, anim-edit.js) plays over the usual choice
      // (idle, walk), laid on in view.update (ClipOverlay).
      anim.upper = explicit?.userData?.mask === 'upper' ? explicit : null;
      if (anim.upper) explicit = null;
      const asked = explicit ? roleOf(explicit) : null;
      if (explicit && !isLoco(asked) && asked !== 'idle') return { clip: explicit, mode: moving ? 'loop' : 'raw' };
      if (moving) {
        const walk = explicit && isLoco(asked) ? explicit : fitting(speed);
        if (walk) return { clip: walk, mode: 'loco' };
        if (R.ambient) return { clip: R.ambient, mode: 'loop' };
        const idle = standingIdle(explicit);
        return idle ? { clip: idle, mode: 'raw' } : null;
      }
      const idle = standingIdle(explicit);
      if (idle) return { clip: idle, mode: 'raw' };
      const walk = explicit && isLoco(asked) ? explicit : R.hold;
      if (walk) return { clip: walk, mode: 'hold' };
      return R.ambient ? { clip: R.ambient, mode: 'raw' } : null;
    };
    const play = (moving, speed = 0, over = null) => {
      if (!anim.mixer || !anim.clips.length || !anim.roles) return;
      if (anim.once) {
        // A clip a script asked for (view.playClip): it has the body until it ends or is stopped.
        const o = anim.once;
        if (anim.action?.getClip() !== o.clip) {
          const next = anim.mixer.clipAction(o.clip);
          next.reset().setLoop(o.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
          next.clampWhenFinished = true;
          next.timeScale = o.speed;
          next.fadeIn(anim.action ? o.fade : 0).play();
          anim.action?.fadeOut(o.fade);
          anim.action = next;
          return;
        }
        if (o.loop || !anim.action.paused) return;
        anim.once = null; // played through: back to the usual choice below
      }
      const pick = choose(moving, speed, over);
      if (!pick) {
        anim.action?.fadeOut(0.3);
        anim.action = null;
        return;
      }
      // Walks, held frames and anything played while moving stay in place: the behavior
      // moves the creature, not the animation.
      let use = pick.mode === 'raw' ? pick.clip : inPlace(pick.clip, anim.root);
      let hold = null;
      if (pick.mode === 'hold') {
        anim.holds ??= new Map();
        if (!anim.holds.has(use)) anim.holds.set(use, { clip: use.clone(), time: calmTime(anim.root, anim.mixer, use) });
        hold = anim.holds.get(use);
        use = hold.clip;
      }
      if (anim.action?.getClip() !== use) {
        const next = anim.mixer.clipAction(use);
        next.reset().fadeIn(anim.action ? 0.3 : 0).play();
        if (hold) {
          next.time = hold.time;
          next.timeScale = 0;
        }
        anim.action?.fadeOut(0.3);
        anim.action = next;
      }
      // Legs keep pace with the ground (no gliding): playback rate from the clip's stride.
      if (pick.mode === 'loco') matchSpeed(anim.action, natural(pick.clip), speed, { min: 0.35 });
    };
    // A held pose (posing.js): the entity's pose, else a script's entity.pose(), else nothing;
    // focus mode's editor shows its work in progress here (view.posePreview, null: no pose).
    // Laid over the animation after the mixer, on the parts its mask covers (pose-layer.js).
    const posed = new PoseBlend();
    /** The instance a pose is retargeted onto (the editor's handles read its bones), or null. */
    view.poseInst = () => (anim.root ? view.character ?? { root: anim.root, mixer: anim.mixer } : null);
    /** The pose showing now (resolved), or null. */
    view.posing = () => (view.posePreview !== undefined ? view.posePreview : view.scriptPose ?? resolvePose(view.entity.pose));
    // The animation editor's preview (anim-editor.js sets view.animPreview = { clip, time, mask }:
    // a clip retargeted onto this body, shown at that time; null / undefined: none). A whole-body
    // one has the mixer to itself meanwhile; an upper-body one goes over the usual animation, like
    // a saved upper-body clip (anim.upper). The body stands still while it shows.
    const overlay = new ClipOverlay();
    const previewTick = (pv) => {
      const full = pv && pv.mask !== 'upper' ? pv.clip : null;
      if (anim.pv && anim.pv.clip !== full) {
        anim.pv.action.stop();
        anim.mixer.uncacheAction(anim.pv.clip);
        anim.mixer.uncacheClip(anim.pv.clip);
        if (anim.action === anim.pv.action) anim.action = null;
        anim.pv = null;
      }
      if (full && !anim.pv) {
        anim.mixer.stopAllAction();
        anim.pv = { clip: full, action: anim.mixer.clipAction(full).play() };
        anim.action = anim.pv.action;
      }
      if (anim.pv) {
        anim.pv.action.timeScale = 0;
        anim.pv.action.time = Math.max(0, Math.min(full.duration, pv.time));
      }
    };
    /** The editor's onion skin: its preview at time t on the bones now (the next update puts it back). */
    view.previewPoseAt = (t) => {
      const pv = view.animPreview;
      if (!pv?.clip || !anim.mixer || !anim.root) return false;
      if (pv.mask !== 'upper') {
        previewTick(pv); // (the clip it shows now, even if it changed since the last frame)
        anim.pv.action.time = Math.max(0, Math.min(anim.pv.clip.duration, t));
        anim.mixer.update(0);
      } else overlay.apply(view.poseInst(), pv.clip, t, 0, true);
      root.updateMatrixWorld(true);
      return true;
    };
    let heading = root.rotation.y;
    const follow = { x: e.position[0], z: e.position[2] };
    view.update = (dt, time, camera) => {
      if (lazy) this.#lazyTick(view, camera);
      label?.tick(camera);
      if (model.userData.anim) animate1(model, time);
      for (const o of animated) if (o !== model) animate1(o, time);
      if (anim.mixer && (view.animPreview || anim.pv)) previewTick(view.animPreview);
      anim.mixer?.update(dt);
      const pv = view.animPreview;
      if (anim.root && (pv?.mask === 'upper' || anim.upper || overlay.active)) overlay.apply(view.poseInst(), pv ? (pv.mask === 'upper' ? pv.clip : null) : anim.upper, pv ? pv.time : null, dt, !!pv);
      const holding = anim.root ? view.posing() : null;
      if (holding || posed.active) posed.apply(view.poseInst(), holding, dt, view.posePreview !== undefined);
      if (anim.skinBounds && anim.action) {
        anim.skinBounds(); // the first animated pose is on now (see the load above)
        anim.skinBounds = null;
      }
      // Being placed by hand (focus mode's Move sets view.placing): it stands where focus mode
      // holds it, its behavior waits, and it is never put to sleep meanwhile.
      if (view.placing) {
        if (lazy) lazy.busy = true;
        play(false);
        return;
      }
      // The animation editor's preview: it stands still (an upper-body one over its usual animation).
      if (view.animPreview) {
        if (lazy) lazy.busy = true;
        if (view.animPreview.mask === 'upper') play(false);
        return;
      }
      // Ridden (vehicles.js sets view.ridden for mounts): the rider steers, the gait follows the speed.
      const ridden = view.ridden?.(dt);
      if (lazy) lazy.busy = !!ridden; // someone is riding it: never put to sleep
      if (ridden) {
        root.position.set(ridden.x, ridden.y, ridden.z);
        root.rotation.y = heading = ridden.heading;
        play(ridden.moving, ridden.speed, ridden.clip);
        return;
      }
      // A script chose the clip (scripts.js, entity.play): { clip (a name or 'walk' | 'run' | 'idle'), moving, speed }.
      // The script moves the object; this only animates it.
      if (view.scriptClip) {
        play(!!view.scriptClip.moving, view.scriptClip.speed || 1.4, view.scriptClip.clip);
        return;
      }
      const b = e.behavior;
      const offset = (e.facing_offset ?? 0) * D2R;
      let pose = null;
      if (b?.type === 'follow') {
        const target = this.playerPos(b.target_id);
        if (target) {
          const dx = target.x - follow.x, dz = target.z - follow.z, d = Math.hypot(dx, dz);
          const speed = b.speed ?? 3;
          const moving = d > 3;
          if (moving) {
            const step = Math.min(d - 2.5, speed * dt);
            follow.x += (dx / d) * step;
            follow.z += (dz / d) * step;
          }
          pose = { x: follow.x, z: follow.z, heading: d > 0.5 ? Math.atan2(dx, dz) : heading - offset, moving, speed };
        }
      } else if (b && b.type !== 'none') {
        pose = behaviorPose(e, this.clock() - (e.t0 ?? 0) / 1000, this.zoneCtx());
      }
      if (pose) {
        root.position.set(pose.x, this.ground(pose.x, pose.z) + (e.position[1] ?? 0), pose.z);
        let target = pose.heading + offset;
        while (target - heading > Math.PI) target -= Math.PI * 2;
        while (target - heading < -Math.PI) target += Math.PI * 2;
        heading += (target - heading) * Math.min(1, dt * 6);
        root.rotation.y = heading;
        play(pose.moving, pose.speed ?? 1.4);
      } else {
        play(false);
      }
    };

    if (animate) {
      const target = root.scale.clone();
      root.scale.setScalar(0.001);
      tween(0.75, (k) => root.scale.copy(target).multiplyScalar(Math.max(0.001, k)), { easing: ease.outBack });
      const radius = Math.max(2, (e.scale ?? 1) * boundsRadius(model));
      spawnRing(this.scene, root.position, radius);
    }
    return view;
  }

  #placeObject(view, root, e) {
    const [x, y, z] = e.position;
    const snap = e.snap_to_ground ?? true;
    let surface = 0;
    if (snap) {
      const f = zoneAt(this.zoneCtx(), x, z);
      surface = e.zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : e.zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y;
    }
    root.position.set(x, snap ? surface + y : y, z);
    root.rotation.y = ((e.rotation_y ?? 0) + (e.facing_offset ?? 0)) * D2R;
    // Lying tipped over (physics.js saved the full rotation of a pickup at rest; pose.js).
    if (isTilted(e)) entityQuaternion(e, root.quaternion);
    else if (root.rotation.x || root.rotation.z) root.rotation.set(0, root.rotation.y, 0);
    root.scale.setScalar(e.scale ?? 1);
  }

  #glideObject(view) {
    const root = view.object;
    const from = { p: root.position.clone(), r: root.rotation.y, s: root.scale.x };
    const probe = new THREE.Object3D();
    this.#placeObject(view, probe, view.entity);
    const to = { p: probe.position.clone(), r: probe.rotation.y, s: probe.scale.x };
    // Tipped over before or after: turn the short way between the two full rotations.
    const tilt = isTilted(view.entity) || Math.abs(root.rotation.x) + Math.abs(root.rotation.z) > 1e-4 ? { from: root.quaternion.clone(), to: probe.quaternion.clone() } : null;
    // Upright: the short way round (350° to 10° turns 20°, not 340°).
    to.r = from.r + ((((to.r - from.r + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
    tween(1.2, (k) => {
      root.position.lerpVectors(from.p, to.p, k);
      if (tilt) root.quaternion.slerpQuaternions(tilt.from, tilt.to, k);
      else root.rotation.y = from.r + (to.r - from.r) * k;
      root.scale.setScalar(from.s + (to.s - from.s) * k);
    }, { easing: ease.inOutCubic });
  }

  #lightCount() {
    let n = 0;
    for (const v of this.views.values()) if (v.kind === 'object' && v.entity.light) n++;
    return n;
  }
}

// ---- distance-loading stand-in and name labels ---------------------------------------------

let _phGeo = null, _phMat = null;
function placeholderGeometry() {
  if (!_phGeo) {
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.translate(0, 0.5, 0);
    _phGeo = new THREE.EdgesGeometry(box);
    box.dispose();
  }
  return _phGeo;
}
const placeholderMaterial = () => (_phMat ??= new THREE.LineBasicMaterial({ color: 0x8fa3b8, transparent: true, opacity: 0.45, depthWrite: false }));

/** The text plate of a label as a camera-facing sprite (canvas texture; works on both renderers). */
function labelSprite(spec) {
  const lines = String(spec.text).split('\n').slice(0, 2);
  const LINE = 60, PAD = 22, MAXW = 1024;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const font = (px) => `600 ${px}px system-ui, "Segoe UI", Roboto, Arial, sans-serif`;
  let px = 44;
  ctx.font = font(px);
  let tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
  if (tw > MAXW - PAD * 2) {
    px = Math.max(14, Math.floor((px * (MAXW - PAD * 2)) / tw));
    ctx.font = font(px);
    tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
  }
  canvas.width = Math.ceil(Math.min(MAXW, tw + PAD * 2));
  canvas.height = lines.length * LINE + 12;
  ctx.fillStyle = spec.color ?? '#10151f';
  ctx.globalAlpha = 0.82;
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, 16);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.font = font(px);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  lines.forEach((l, i) => ctx.fillText(l, canvas.width / 2, 6 + LINE * (i + 0.5) + 2));
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false, toneMapped: false, fog: false }));
  const h = (spec.size ?? 0.3) * (canvas.height / LINE);
  sprite.scale.set((h * canvas.width) / canvas.height, h, 1);
  sprite.center.set(0.5, 0);
  sprite.raycast = () => {}; // never picked (and sprites need a raycaster camera)
  // Passes that draw the scene with one material for everything (the WebGL ambient-occlusion
  // normal pass) would draw the plate as a solid quad, off its place: it collapses for those.
  const own = sprite.material, keep = new THREE.Matrix4();
  let collapsed = false;
  sprite.onBeforeRender = (renderer, scene, camera, geometry, material) => {
    if (material === own) return;
    keep.copy(sprite.matrixWorld);
    sprite.matrixWorld.makeScale(0, 0, 0);
    collapsed = true;
  };
  sprite.onAfterRender = () => {
    if (collapsed) sprite.matrixWorld.copy(keep);
    collapsed = false;
  };
  sprite.renderOrder = 5;
  return sprite;
}

/**
 * An object's label (entity.label: { text, size, y, range, color }): made when the camera first
 * comes within range, hidden beyond it, and freed a little further out. It lives in the scene,
 * above the object, so the object's own bounds (physics, highlights) stay those of its model.
 */
function makeLabel(scene, root, e) {
  const spec = e.label, range = spec.range ?? 40;
  let sprite = null;
  const free = () => {
    if (!sprite) return;
    scene.remove(sprite);
    sprite.material.map.dispose();
    sprite.material.dispose();
    sprite = null;
  };
  return {
    tick(camera) {
      if (!camera) return;
      const d = root.position.distanceTo(camera.position);
      if (d > range) {
        if (sprite) sprite.visible = false;
        if (d > range * 1.5 + 10) free();
        return;
      }
      if (!sprite) scene.add((sprite = labelSprite(spec)));
      const s = root.scale.y;
      sprite.visible = s > 0.5 * (e.scale ?? 1);
      sprite.position.set(root.position.x, root.position.y + (spec.y ?? (e.height ?? 1.8) + 0.25) * s, root.position.z);
    },
    dispose: free,
  };
}

function animate1(o, time) {
  const a = o.userData.anim;
  const speed = a.speed ?? 0.5;
  const amp = a.amplitude;
  const w = time * speed * Math.PI * 2;
  switch (a.type) {
    case 'spin':
      o.rotation.y = a.baseRot.y + w;
      break;
    case 'bob':
      o.position.y = a.base.y + Math.sin(w) * (amp ?? 0.5);
      break;
    case 'pulse':
      o.scale.copy(a.baseScale).multiplyScalar(1 + Math.sin(w) * (amp ?? 0.1));
      break;
    case 'orbit': {
      const r = amp ?? 3;
      o.position.set(a.base.x + Math.cos(w) * r, a.base.y, a.base.z + Math.sin(w) * r);
      break;
    }
    case 'sway':
      o.rotation.z = a.baseRot.z + Math.sin(w) * (amp ?? 5) * D2R;
      break;
  }
}

function boundsRadius(obj) {
  const box = new THREE.Box3().setFromObject(obj);
  const size = new THREE.Vector3();
  box.getSize(size);
  return Math.max(size.x, size.z) * 0.6;
}

// Older saved worlds used size: [x, z].
const waterSize = (e) => e.size ?? [e.size_x, e.size_z];

function sameFootprint(a, b) {
  return ['blocks_x', 'blocks_z', 'block_size', 'road_width'].every((k) => a[k] === b[k]) && a.center[0] === b.center[0] && a.center[1] === b.center[1];
}

function sameExceptTransform(a, b) {
  // (pose: a held pose changes in place, view.update reads view.entity.pose; collide: physics.js
  // and solids.js follow it on the same view)
  const strip = ({ position, rotation_y, rotation, scale, pose, collide, ...rest }) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/**
 * An object's clips by measured role (profile.js): the profile's pick per role among the
 * model's own clips, the shared library's (humanoids), every walk / run to choose from by
 * speed, the walk to hold a still frame of, and the loop of a legless model.
 */
function clipRoles(clips, profile) {
  const own = clips.filter((c) => !c.userData?.library && !c.userData?.aliasOf);
  const lib = clips.filter((c) => c.userData?.library);
  const named = (n) => (n ? own.find((c) => c.name === n) ?? null : null);
  const libNamed = (n) => lib.find((c) => c.name === n) ?? null;
  const best = profile.best ?? {};
  const walk = named(best.walk) ?? libNamed('walk');
  const run = named(best.run) ?? libNamed('run');
  return {
    idle: named(best.idle),
    libIdle: libNamed('idle'),
    walk,
    run,
    loco: [...own.filter((c) => ['walk', 'run'].includes(clipInfo(profile, c)?.role)), ...lib.filter((c) => c.name === 'walk' || c.name === 'run')],
    hold: named(best.walk) ?? named(best.run) ?? walk ?? run,
    ambient: named(best.ambient),
  };
}
