// City street props, parked cars and traffic under destruction, browser half (docs/destruction.md).
// public/js/destruct-city.js owns the 'city' kind on the client and hands over everything that is not
// a building: streetRecords() gets those record changes, streetEvent() every hit / blast on a city.
// The server half (server/destruct-street.js) decides what broke; public/js/street-damage.js has the
// keys and numbers both use.
//
// How broken things look, and why it costs nothing while nothing is broken:
//   lamps, bins, hydrants, trees   fall over: the placement's matrix in its PropSet (city.js) is turned
//                                  about the foot, so it stays one instance of the same instanced set
//                                  (scene pass and shadow twin, instcull.js); its collider follows
//                                  (solids.js rebuilds it, p.rev). A lamp that fell goes dark.
//   shrubs                         flattened the same way.
//   benches                        leave the set (p.gone) and are cut into splinters (destruction.js
//                                  fractureObject): flying debris when it happens, rubble on the ground.
//   parked cars                    leave the set once damaged and are drawn on their own (the set's
//                                  geometry, shared): dents where they were hit, cracked glass; wrecked:
//                                  charred, tilted, glass gone (destruction.js wreck()), smoking.
//   traffic                        a wrecked car leaves the simulation at the step it wrecked at
//                                  (traffic-sim.js setWrecks: hazards, a refilled slot) and is drawn
//                                  as a wreck where the server says it came to rest.
// Intact props stay exactly as city.js draws them; the only cost is a `p.gone` test per placement in
// PropSet.cull() (every quarter second).

import * as THREE from 'three';
import { destruction, fractureObject, debris, puffs, wreck, disposeTree, rng, standIn } from './destruction.js';
import { STREET, parseStreetPart, signalPoles, stopSigns } from './street-damage.js';
import { CROSSWALK_LEN } from './street-signals.js';
import { CURB_H } from './city-layout.js';
import { tween, flash } from './fx.js';
import { hooks } from './interact-api.js';

const UP = new THREE.Vector3(0, 1, 0);
const D2R = Math.PI / 180;
const CHECK = 0.5; // s between looks at the views (new prop sets, a rebuilt city, models loaded)
const FAR_CLONES = 320; // m: damaged cars, wrecks and rubble farther than this are not drawn
const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();

const cities = new Map(); // city id -> CityDamage
let pits = null; // destruct-pits.js (pitDent: how far a crater lowers the ground), loaded on its own
import('./destruct-pits.js').then((m) => (pits = m)).catch(() => {});

/** Record changes of street parts: changes [{ key, id, part, rec, prev }], meta { live, ev }. */
export function streetRecords(changes, meta) {
  for (const c of changes) {
    const part = parseStreetPart(c.part);
    if (!part) continue;
    let cd = cities.get(c.id);
    if (!cd) cities.set(c.id, (cd = new CityDamage(c.id)));
    cd.record(c.part, part, c.rec ?? null, !!meta?.live);
  }
}

/** A Hit or Blast on a city as it lands: sparks, splinters, leaves; a burning car going up. */
export function streetEvent(ev) {
  if (ev?.t === 'hit') {
    const part = parseStreetPart(ev.part);
    if (!part || !Array.isArray(ev.p)) return;
    const spec = STREET[part.type === 'prop' ? part.kind : 'car'];
    const at = new THREE.Vector3().fromArray(ev.p);
    const dir = Array.isArray(ev.d) ? new THREE.Vector3().fromArray(ev.d) : null;
    if (spec.mat === 'metal') {
      puffs.sparks(at, { count: 5, seed: ev.s, dir });
      if (part.kind === 'car' || part.type === 'traffic') puffs.dust(at, { color: '#e6eef0', count: 3, spread: 0.3, rise: 0.4, life: 0.6, size: 0.18, seed: ev.s });
    } else if (spec.mat === 'wood') puffs.dust(at, { color: '#9a7650', count: 4, spread: 0.35, rise: 0.5, life: 0.8, size: 0.22, seed: ev.s });
    else puffs.dust(at, { color: '#5f7d3a', count: 5, spread: 0.6, rise: 0.3, life: 1.2, size: 0.3, seed: ev.s });
    return;
  }
  if (ev?.t === 'blast' && Array.isArray(ev.p)) {
    const at = new THREE.Vector3().fromArray(ev.p);
    for (const cd of cities.values()) cd.boom(at);
  }
}

// Every frame (destruct-city.js forwards its update here).
let scan = 0;
export function streetUpdate(dt) {
  // Every city gets looked after (traffic light poles and stop signs have colliders near the player).
  if ((scan -= dt) <= 0) {
    scan = 1;
    for (const v of destruction.entities?.views.values() ?? []) if (v.kind === 'city' && !cities.has(v.entity.id)) cities.set(v.entity.id, new CityDamage(v.entity.id));
    for (const [id, cd] of cities) if (!destruction.entities?.views.has(id) && !cd.recs.size) cd.drop() || cities.delete(id);
  }
  for (const cd of cities.values()) cd.update(dt);
  water.update(dt);
  warmCars(dt);
}

// ---- warm-up ---------------------------------------------------------------------------------------
//
// What a street blast first draws, made before it: every car model's charred and burnt-out copies (a
// wreck, wreckLook) and its cracked glass (crackGlass), on the model's own vertex layouts, and a blast's
// flash (fx.js), as degenerate stand-ins kept hidden in the scene and compiled in the background
// (destruction.keep). Each model as it loads (the parked cars' sets, the traffic's models). The first
// street blast had built all of them in its own frame: over half a second, 4 s with a cold shader cache.

const warmedParts = new WeakSet(); // car part meshes with their stand-ins
let warmCheck = 3, flashWarmed = false;
function warmCars(dt) {
  if (!destruction.loaded || !destruction.on || !destruction.scene || (warmCheck -= dt) > 0) return;
  warmCheck = 2;
  const sources = [];
  for (const view of destruction.entities?.views.values() ?? []) {
    if (view.kind !== 'city') continue;
    for (const set of view.propSets ?? []) if (set.kind === 'car' && !set.disposed && set.meshes?.length) sources.push(set.meshes);
    for (const g of view.movers?.traffic?.()?.groups?.values() ?? []) if (g.meshes?.length) sources.push(g.meshes);
  }
  const body = [], glass = [], plain = [];
  for (const parts of sources) {
    for (const inst of parts) {
      if (warmedParts.has(inst) || !inst.geometry?.attributes?.position || !inst.material || Array.isArray(inst.material)) continue;
      warmedParts.add(inst);
      const m = new THREE.Mesh(standIn(inst.geometry), inst.material);
      m.castShadow = m.receiveShadow = true; // (as partMesh)
      (isGlass(inst.material) ? glass : body).push(m);
      // A car that was hit but still stands is drawn as plain meshes with its own materials too (dents).
      if (!isGlass(inst.material)) plain.push(Object.assign(new THREE.Mesh(m.geometry, inst.material), { castShadow: true, receiveShadow: true }));
    }
  }
  const group = (list, name) => {
    const g = new THREE.Group();
    g.name = name;
    for (const m of list) g.add(m);
    return g;
  };
  for (let i = 0; i < body.length; i += 8) {
    const g = group(body.slice(i, i + 8), 'wreck warm-up');
    // The wreck's materials: charred as wreck() makes them, then burnt out (wreckLook).
    wreck(g, { seed: 1, live: false, char: 0.75, tilt: 0 });
    g.traverse((o) => {
      if (o.isMesh) o.material = burntOut(o.material);
    });
    destruction.keep(g);
  }
  for (let i = 0; i < plain.length; i += 8) destruction.keep(group(plain.slice(i, i + 8), 'hit car warm-up'));
  for (let i = 0; i < glass.length; i += 8) {
    const g = group(glass.slice(i, i + 8), 'cracked glass warm-up');
    crackGlass(g);
    destruction.keep(g);
  }
  if (!flashWarmed) {
    flashWarmed = true;
    // fx.js flash(): a new sphere and material each time, freed after; its pipeline stays with this one.
    const m = new THREE.Mesh(standIn(new THREE.SphereGeometry(1, 16, 10)), new THREE.MeshBasicMaterial({ color: '#ffb04a', transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false }));
    destruction.keep(group([m], 'flash warm-up'));
  }
}

// ---- one city -------------------------------------------------------------------------------------

class CityDamage {
  constructor(id) {
    this.id = id;
    this.recs = new Map(); // part -> { part (parsed), rec }
    this.shown = new Map(); // part -> { set?, p?, undo(), ... } what is drawn for a record now
    this.view = null;
    this.sim = null; // the traffic simulation told about the wrecks
    this.lights = []; // the lamp light meshes darkened (view.lampLights())
    this.timer = 0;
    this.poles = null; // { sim, list: [{ kind, idx, x, z }], cols: Map(part -> collider) }
  }

  /** The city went: colliders out. */
  drop() {
    for (const key of [...this.shown.keys()]) this.#hide(key);
    this.#dropPoles();
  }

  get scene() {
    return destruction.scene;
  }

  record(key, part, rec, live) {
    this.#ensureView();
    if (!rec) {
      this.recs.delete(key);
      this.#hide(key);
      if (part.type === 'wreck') this.#tellTraffic();
      return;
    }
    this.recs.set(key, { part, rec });
    if (part.type === 'wreck') {
      // Where the car is drawn now (it skids from there to its resting place), before it leaves the traffic.
      const traffic = this.view?.movers?.traffic?.();
      const info = live ? traffic?.info?.(rec.data?.car) : null;
      this.#tellTraffic();
      this.#show(key, live, info);
      return;
    }
    this.#show(key, live);
  }

  /** A blast where a burning car was about to go up: the fireball (its blast is the server's). */
  boom(at) {
    for (const [key, { rec }] of this.recs) {
      const d = rec.data;
      if (!d?.burn || !Number.isFinite(d.x)) continue;
      if (Math.hypot(d.x - at.x, d.z - at.z) > 2.5) continue;
      const sh = this.shown.get(key);
      const p = sh?.root ? sh.root.getWorldPosition(new THREE.Vector3()) : at.clone();
      fireball(this.scene, p, d.s ?? d.seed ?? 1);
      if (sh) sh.burnt = true;
    }
  }

  update(dt) {
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = CHECK;
    const old = this.view;
    this.#ensureView();
    const view = this.view;
    if (!view) return;
    // Prop sets a city refresh replaced (or still loading): what was shown on the old ones is made again.
    for (const [key, sh] of this.shown) {
      if (sh.set && (sh.set.disposed || !view.propSets?.includes(sh.set))) this.#hide(key);
    }
    const sim = view.movers?.traffic?.()?.sim ?? null;
    if (sim !== this.sim) this.#tellTraffic();
    const lights = view.lampLights?.() ?? [];
    if (lights.length !== this.lights.length || lights.some((m, i) => m !== this.lights[i])) {
      this.lights = lights;
      for (const sh of this.shown.values()) sh.dark?.();
    }
    for (const [key, sh] of this.shown) if (sh.ctl && sh.ctl !== view.movers?.traffic?.()?.lights) this.#hide(key);
    for (const key of this.recs.keys()) if (!this.shown.has(key)) this.#show(key, false);
    this.#streamPoles();
    this.#sink();
    // Far clones are not drawn.
    const cam = destruction.camera?.position;
    if (cam) for (const sh of this.shown.values()) if (sh.root) sh.root.visible = sh.root.position.distanceTo(cam) < FAR_CLONES;
    if (old !== view) this.timer = 0;
  }

  /**
   * Damaged and wrecked cars drawn on their own (parked ones, traffic wrecks) follow the ground where a
   * crater lowered it (destruct-pits.js pitDent): down by the dent under them, tilted with it.
   */
  #sink() {
    if (!pits?.pitDent) return;
    for (const sh of this.shown.values()) {
      const root = sh.root;
      if (!root?.parent || sh.pieces || (sh.stop && sh.p == null && !sh.collider)) continue; // (a wreck still skidding: later)
      // The pose it had before any crater (taken when the ground first drops under it).
      const q = sh.sinkBase?.q ?? root.quaternion;
      // Its four wheels (about a car: track 1.6 m, wheelbase 2.8 m) in the car's frame.
      const at = (x, z) => {
        _v.set(x, 0, z).applyQuaternion(q).add(root.position);
        return pits.pitDent(_v.x, _v.z);
      };
      // It stands on its wheels: a pit only under its middle is bridged, one under a wheel tips it.
      const fl = at(-0.8, 1.4), fr = at(0.8, 1.4), bl = at(-0.8, -1.4), br = at(0.8, -1.4);
      const dy = (fl + fr + bl + br) / 4;
      if (dy === 0) {
        if (sh.sinkBase) {
          root.position.y = sh.sinkBase.y;
          root.quaternion.copy(sh.sinkBase.q);
          sh.sinkBase = null;
        }
        continue;
      }
      sh.sinkBase ??= { y: root.position.y, q: root.quaternion.clone() };
      const b = sh.sinkBase;
      root.position.y = b.y + dy;
      const pitch = Math.atan2((fl + fr - bl - br) / 2, 2.8), roll = Math.atan2((fr + br - fl - bl) / 2, 1.6);
      _q.setFromEuler(new THREE.Euler(Math.max(-0.5, Math.min(0.5, -pitch)), 0, Math.max(-0.5, Math.min(0.5, roll))));
      root.quaternion.copy(b.q).multiply(_q);
    }
  }

  #ensureView() {
    const v = destruction.entities?.views.get(this.id);
    const view = v?.kind === 'city' ? v : null;
    if (view === this.view) return;
    // A rebuilt city: everything shown on the old one goes, and is shown again on the new one.
    for (const key of [...this.shown.keys()]) this.#hide(key);
    this.#dropPoles();
    this.view = view;
    this.sim = null;
    this.lights = [];
  }

  // ---- traffic light poles and stop signs (traffic.js StreetControls) ---------------------------

  /** Colliders for the poles near the player (so shots hit them); none for fallen ones. */
  #streamPoles() {
    const sim = this.view?.movers?.traffic?.()?.sim ?? null;
    if (this.poles?.sim !== sim) {
      this.#dropPoles();
      if (!sim) return;
      const list = [...signalPoles(sim, CROSSWALK_LEN).map((p) => ({ ...p, kind: 'signal' })), ...stopSigns(sim, CROSSWALK_LEN).map((p) => ({ ...p, kind: 'stop' }))];
      this.poles = { sim, list, cols: new Map() };
    }
    const ph = hooks.physics;
    const at = hooks.player?.position ?? destruction.camera?.position;
    if (!ph?.ready || !ph.addFixed || !at) return;
    const y = (this.view.y0 ?? 0) + CURB_H;
    for (const p of this.poles.list) {
      const key = `p:${p.kind}:${p.idx}`;
      const col = this.poles.cols.get(key);
      const d = Math.hypot(p.x - at.x, p.z - at.z);
      const down = !!this.recs.get(key)?.rec?.broken;
      if (col && (down || d > 80)) {
        ph.removeFixed(col);
        this.poles.cols.delete(key);
      } else if (!col && !down && d < 60) {
        const spec = STREET[p.kind];
        const R = ph.RAPIER;
        const half = spec.h / 2;
        const desc = R.ColliderDesc.capsule(Math.max(0.05, half - 0.15), 0.15).setTranslation(p.x, y + half, p.z);
        this.poles.cols.set(key, ph.addFixed(desc, { id: null, kind: 'prop', of: this.id, key: `${p.kind}:${p.idx}` }));
      }
    }
  }

  #dropPoles() {
    if (!this.poles) return;
    for (const col of this.poles.cols.values()) {
      try {
        hooks.physics?.removeFixed?.(col);
      } catch {
        /* the physics world went */
      }
    }
    this.poles = null;
  }

  /** A traffic light pole (with its lamps) or a stop sign knocked over: its instance turned about its foot. */
  #fallPole(key, kind, idx, rec, live) {
    const ctl = this.view.movers?.traffic?.()?.lights;
    const mesh = kind === 'signal' ? ctl?.poles : ctl?.signs;
    if (!mesh || idx >= mesh.count) return;
    const lamps = kind === 'signal' ? ctl.lamps : null;
    const m0 = new THREE.Matrix4();
    mesh.getMatrixAt(idx, m0);
    const l0 = lamps ? [0, 1, 2, 3, 4, 5].map((k) => lamps.getMatrixAt(idx * 6 + k, new THREE.Matrix4())) : [];
    const d = rec.data ?? {};
    const r = rng((d.s ?? 1) >>> 0);
    const f = new THREE.Vector3(d.f?.[0] ?? 1, 0, d.f?.[1] ?? 0);
    if (f.lengthSq() < 1e-6) f.set(1, 0, 0);
    f.normalize().applyAxisAngle(UP, (r() - 0.5) * 0.5);
    const deg = 78 + r() * 9;
    const pivot = new THREE.Vector3().setFromMatrixPosition(m0);
    const axis = new THREE.Vector3(f.z, 0, -f.x).normalize();
    const F = new THREE.Matrix4();
    const at = (k) => {
      F.makeTranslation(pivot.x, pivot.y, pivot.z).multiply(_m2.makeRotationAxis(axis, deg * D2R * k)).multiply(_m.makeTranslation(-pivot.x, -pivot.y, -pivot.z));
      mesh.setMatrixAt(idx, _m.multiplyMatrices(F, m0));
      mesh.instanceMatrix.needsUpdate = true;
      l0.forEach((l, k2) => lamps.setMatrixAt(idx * 6 + k2, _m.multiplyMatrices(F, l)));
      if (lamps) lamps.instanceMatrix.needsUpdate = true;
    };
    const sh = { ctl, stop: null };
    this.shown.set(key, sh);
    const done = () => {
      at(1);
      mesh.computeBoundingSphere();
      lamps?.computeBoundingSphere();
      if (live) puffs.dust(pivot.clone().addScaledVector(f, STREET[kind].h * 0.8), { count: 6, spread: 1, size: 0.7, seed: d.s });
    };
    if (live) sh.stop = tween(kind === 'signal' ? 1.4 : 0.8, (k) => at(k * k), { easing: (k) => k, onDone: done });
    else done();
    sh.undo = () => {
      sh.stop?.();
      if (!mesh.parent) return;
      mesh.setMatrixAt(idx, m0);
      mesh.instanceMatrix.needsUpdate = true;
      l0.forEach((l, k2) => lamps.setMatrixAt(idx * 6 + k2, l));
      if (lamps) lamps.instanceMatrix.needsUpdate = true;
    };
  }

  /** The traffic simulation learns the wrecks (it takes those cars out at their step, every client alike). */
  #tellTraffic() {
    const sim = this.view?.movers?.traffic?.()?.sim ?? null;
    this.sim = sim;
    if (!sim?.setWrecks) return;
    const list = [];
    for (const [key, { part, rec }] of this.recs) {
      const d = rec.data ?? {};
      if (part.type === 'wreck' && rec.broken && Number.isInteger(d.car)) list.push({ key, idx: d.car, n: d.n ?? part.n, lane: d.lane, s: d.s });
    }
    sim.setWrecks(list);
  }

  /** Finds a prop's set and placement (by index; by place if the index does not match the record). */
  #find(kind, idx, data) {
    const sets = (this.view?.propSets ?? []).filter((s) => s.kind === kind && !s.disposed);
    const near = (p) => !Number.isFinite(data?.x) || Math.hypot(p.pos.x - data.x, p.pos.z - data.z) < 1.5 || (p.m0 && Math.hypot(p.m0.elements[12] - data.x, p.m0.elements[14] - data.z) < 1.5);
    for (const set of sets) {
      const p = set.placements.find((q) => q.idx === idx);
      if (p && near(p)) return { set, p };
    }
    if (!Number.isFinite(data?.x)) return null;
    for (const set of sets) for (const p of set.placements) if (near(p)) return { set, p };
    return null;
  }

  #show(key, live, info = null) {
    const r = this.recs.get(key);
    if (!r || !this.view) return;
    const { part, rec } = r;
    const had = this.shown.get(key);
    if (part.type === 'wreck') {
      if (!had) this.#wreck(key, rec, live, info);
      return;
    }
    if (part.type !== 'prop') return;
    if (part.kind === 'car') return this.#car(key, part.idx, rec, live);
    if (!rec.broken || had) return;
    if (part.kind === 'signal' || part.kind === 'stop') return this.#fallPole(key, part.kind, part.idx, rec, live);
    const found = this.#find(part.kind, part.idx, rec.data);
    if (!found) return; // not there (yet): the next check tries again
    const how = STREET[part.kind].breaks;
    if (how === 'fracture') this.#fracture(key, found, part.kind, rec, live);
    else if (how === 'flatten') this.#flatten(key, found, rec, live);
    else this.#fall(key, found, part.kind, rec, live);
  }

  #hide(key) {
    const sh = this.shown.get(key);
    if (!sh) return;
    this.shown.delete(key);
    try {
      sh.undo?.();
    } catch (err) {
      console.warn('[destruct-street] undo failed', key, err);
    }
  }

  // ---- props that fall over --------------------------------------------------------------------

  /** Turns a placement about its foot toward rec.data.f (animated while live). */
  #fall(key, { set, p }, kind, rec, live) {
    const d = rec.data ?? {};
    const r = rng((d.s ?? 1) >>> 0);
    const f = new THREE.Vector3(d.f?.[0] ?? 1, 0, d.f?.[1] ?? 0);
    if (f.lengthSq() < 1e-6) f.set(1, 0, 0);
    f.normalize().applyAxisAngle(UP, (r() - 0.5) * 0.6);
    const deg = kind === 'lamp' ? 80 + r() * 7 : kind === 'tree' ? 78 + r() * 9 : kind === 'bin' ? 90 : 82 + r() * 8;
    p.m0 ??= p.m.clone();
    const base = new THREE.Vector3().setFromMatrixPosition(p.m0);
    const s = new THREE.Vector3().setFromMatrixScale(p.m0).x;
    const pivot = base.clone().addScaledVector(f, kind === 'bin' || kind === 'hydrant' ? STREET[kind].r * Math.max(0.5, s) : 0);
    const axis = new THREE.Vector3(f.z, 0, -f.x).normalize();
    const at = (k) => {
      _m.makeTranslation(pivot.x, pivot.y, pivot.z);
      _m.multiply(_m2.makeRotationAxis(axis, deg * D2R * k));
      _m.multiply(_m2.makeTranslation(-pivot.x, -pivot.y, -pivot.z));
      p.m.multiplyMatrices(_m, p.m0);
      set.moved(p);
    };
    const sh = { set, p, stop: null };
    this.shown.set(key, sh);
    const lamp = kind === 'lamp' ? this.#darken(p.idx) : null;
    sh.dark = lamp?.again;
    let stopWater = null;
    const done = () => {
      at(1);
      p.rev = (p.rev ?? 0) + 1;
      if (live) {
        const height = STREET[kind].h * s * (kind === 'tree' ? 0.6 : 0.8);
        puffs.dust(pivot.clone().addScaledVector(f, height), { count: kind === 'tree' ? 12 : 6, spread: kind === 'tree' ? 3 : 1, size: kind === 'tree' ? 1.2 : 0.7, color: kind === 'tree' ? '#7a8a5a' : '#bdb5a6', seed: d.s });
      }
    };
    if (live) {
      const T = kind === 'tree' ? 2.1 : kind === 'lamp' ? 1.3 : 0.6;
      sh.stop = tween(T, (k) => at(k * k), { easing: (k) => k, onDone: done });
      if (kind === 'hydrant') stopWater = water.add(base.clone().add(_v.set(0, 0.5, 0)), d.s ?? 1);
    } else done();
    sh.undo = () => {
      sh.stop?.();
      stopWater?.();
      lamp?.undo();
      p.m.copy(p.m0);
      p.rev = (p.rev ?? 0) + 1;
      if (!set.disposed) set.moved(p);
    };
  }

  /** Squashes a placement flat (shrubs). */
  #flatten(key, { set, p }, rec, live) {
    p.m0 ??= p.m.clone();
    const base = new THREE.Vector3().setFromMatrixPosition(p.m0);
    const at = (k) => {
      const sy = 1 - 0.72 * k, sxz = 1 + 0.25 * k;
      _m.makeTranslation(base.x, base.y, base.z).multiply(_m2.makeScale(sxz, sy, sxz)).multiply(_m2.makeTranslation(-base.x, -base.y, -base.z));
      p.m.multiplyMatrices(_m, p.m0);
      set.moved(p);
    };
    const sh = { set, p, stop: null };
    this.shown.set(key, sh);
    if (live) {
      puffs.dust(base.clone().add(_v.set(0, 0.6, 0)), { color: '#5f7d3a', count: 8, spread: 1.2, size: 0.4, seed: rec.data?.s ?? 1 });
      sh.stop = tween(0.35, at);
    } else at(1);
    sh.undo = () => {
      sh.stop?.();
      p.m.copy(p.m0);
      if (!set.disposed) set.moved(p);
    };
  }

  /** The lamp's glow and light pool off (view.lampLights(): one instance per lamp index). */
  #darken(idx) {
    const saved = new Map(); // mesh -> its instance matrix
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    const apply = () => {
      for (const mesh of this.view?.lampLights?.() ?? []) {
        if (saved.has(mesh) || idx >= mesh.count) continue;
        const m = new THREE.Matrix4();
        mesh.getMatrixAt(idx, m);
        saved.set(mesh, m);
        mesh.setMatrixAt(idx, zero);
        mesh.instanceMatrix.needsUpdate = true;
      }
    };
    apply();
    return {
      again: apply,
      undo: () => {
        for (const [mesh, m] of saved) {
          if (!mesh.parent) continue;
          mesh.setMatrixAt(idx, m);
          mesh.instanceMatrix.needsUpdate = true;
        }
      },
    };
  }

  // ---- benches: cut into splinters --------------------------------------------------------------

  #fracture(key, { set, p }, kind, rec, live) {
    if (!set.meshes?.length) return; // model still loading: later
    const d = rec.data ?? {};
    const seed = (d.s ?? 1) >>> 0;
    const sh = { set, p, pieces: [], cancelled: false };
    this.shown.set(key, sh);
    p.m0 ??= p.m.clone();
    p.gone = true;
    p.rev = (p.rev ?? 0) + 1;
    recull(set);
    const root = partsRoot(set, worldMatrix(set, p.m0));
    // Long cells along the bench (wood splinters).
    const box = partsBox(set.meshes);
    const size = box.getSize(new THREE.Vector3());
    const stretch = size.x >= size.z ? [0.45, 1, 1] : [1, 1, 0.45];
    const f = new THREE.Vector3(d.f?.[0] ?? 0, 0, d.f?.[1] ?? 1);
    const groundY = new THREE.Vector3().setFromMatrixPosition(worldMatrix(set, p.m0)).y;
    sh.undo = () => {
      sh.cancelled = true;
      debris.clear(key);
      for (const m of sh.pieces) {
        m.removeFromParent();
        disposeTree(m);
      }
      sh.pieces = [];
      p.gone = false;
      p.rev = (p.rev ?? 0) + 1;
      if (!set.disposed) recull(set);
    };
    fractureObject(root, { cells: 7, seed, bias: 0.3, stretch, mat: STREET[kind].mat })
      .then((pieces) => {
        if (sh.cancelled) return pieces?.forEach((x) => disposeTree(x.group));
        if (!pieces?.length) {
          // Nothing to cut (too detailed, or no surfaces): it falls over instead.
          this.shown.delete(key);
          p.gone = false;
          recull(set);
          return this.#fall(key, { set, p }, 'bin', rec, live);
        }
        const r = rng(seed);
        for (const piece of pieces) {
          const g = piece.group;
          g.applyMatrix4(root.matrix);
          g.userData.owner = key;
          this.scene.add(g);
          sh.pieces.push(g);
          const flying = live && debris.add(g, {
            velocity: [f.x * (1.5 + r() * 2.5) + (r() - 0.5) * 2, 1.5 + r() * 3, f.z * (1.5 + r() * 2.5) + (r() - 0.5) * 2],
            spin: [(r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8],
            hull: piece.hull,
            mass: Math.max(1, piece.volume * 600),
            settle: 'rubble',
            life: 6,
          });
          if (!flying) lay(g, groundY, f, r);
        }
        if (live) puffs.dust(new THREE.Vector3().setFromMatrixPosition(root.matrix).add(_v.set(0, 0.5, 0)), { color: '#9a7650', count: 8, spread: 1.4, size: 0.5, seed });
      })
      .catch((err) => console.warn('[destruct-street] fracture failed', err));
  }

  // ---- parked cars --------------------------------------------------------------------------------

  #car(key, idx, rec, live) {
    let sh = this.shown.get(key);
    if (!sh) {
      const found = this.#find('car', idx, rec.data);
      if (!found || !found.set.meshes?.length) return; // later
      const { set, p } = found;
      p.m0 ??= p.m.clone();
      p.gone = true;
      p.rev = (p.rev ?? 0) + 1;
      recull(set);
      const root = partsRoot(set, p.m);
      set.parent.add(root);
      sh = { set, p, root, cracked: false, wrecked: false, collider: null, stop: null };
      sh.undo = () => {
        sh.stop?.();
        dropCollider(sh);
        root.removeFromParent();
        for (const m of sh.ownGeometry ?? []) m.dispose();
        p.gone = false;
        p.rev = (p.rev ?? 0) + 1;
        if (!set.disposed) recull(set);
      };
      this.shown.set(key, sh);
      sh.collider = carCollider(sh.root, partsBox(set.meshes), { id: null, kind: 'parked', of: this.id, key: p.idx });
    }
    const scale = new THREE.Vector3().setFromMatrixScale(sh.p.m0).x || 1;
    const hits = rec.hits ?? [];
    if (hits.length && !sh.cracked) {
      crackGlass(sh.root);
      sh.cracked = true;
    }
    // Dents for the hits not shown yet (records keep the last 24, each with its own seed).
    sh.seen ??= new Set();
    for (const h of hits) {
      if (!Array.isArray(h.p) || !Array.isArray(h.d) || sh.seen.has(h.s)) continue;
      sh.seen.add(h.s);
      const blast = h.k === 'blast';
      const radius = blast ? 0.9 : 0.22 + Math.min(0.4, h.w / 300);
      const depth = blast ? 0.12 : Math.min(0.14, 0.025 + h.w / 700);
      sh.ownGeometry = dent(sh.root, _v.fromArray(h.p).divideScalar(scale), _w.fromArray(h.d), radius / scale, depth / scale, sh.ownGeometry);
    }
    if (rec.broken && !sh.wrecked) {
      sh.wrecked = true;
      wreckLook(sh.root, rec, live, (rec.data?.s ?? 1) >>> 0);
      dropCollider(sh);
      sh.collider = carCollider(sh.root, partsBox(sh.set.meshes), { id: null, kind: 'parked', of: this.id, key: sh.p.idx });
    }
  }

  // ---- traffic wrecks -----------------------------------------------------------------------------

  #wreck(key, rec, live, info) {
    const d = rec.data ?? {};
    if (!Number.isFinite(d.x) || !Number.isFinite(d.z)) return;
    const traffic = this.view.movers?.traffic?.();
    // Its own model (the same pick the traffic made), else any car model of the city.
    let parts = null, back = false;
    const car = traffic?.sim?.cars?.[d.car];
    const g = (car?.key && traffic.groups.get(car.key)) || [...(traffic?.groups?.values() ?? [])].find((x) => x.meshes.length);
    if (g?.meshes.length) {
      parts = g.meshes;
      back = g.back;
    } else {
      const set = (this.view.propSets ?? []).find((s) => s.kind === 'car' && s.meshes?.length);
      if (set) parts = set.meshes;
      else if (traffic && [...traffic.groups.values()].some((x) => !x.dropped)) return; // still loading: later
    }
    if (!parts) return;
    const root = new THREE.Group();
    for (const m of parts) root.add(partMesh(m));
    const y = Number.isFinite(d.y) ? d.y : (this.view.y0 ?? 0) + 0.03;
    const yaw = (d.a ?? 0) + (back ? Math.PI : 0);
    root.position.set(d.x, y, d.z);
    root.rotation.y = yaw;
    this.view.object.add(root);
    const sh = { root, collider: null, stop: null };
    this.shown.set(key, sh);
    sh.undo = () => {
      sh.stop?.();
      dropCollider(sh);
      root.removeFromParent();
    };
    const seed = (d.seed ?? d.s ?? 1) >>> 0;
    const settle = () => {
      wreckLook(root, rec, live, seed);
      sh.collider = carCollider(root, partsBox(parts), { id: null, kind: 'wreck', of: this.id, key });
    };
    if (live && info?.pos) {
      // It skids from where it was drawn to where it rests.
      const from = info.pos.clone(), to = root.position.clone();
      const a0 = (info.heading ?? 0) + (back ? Math.PI : 0);
      let da = yaw - a0;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      if (from.distanceTo(to) < 40) {
        root.position.copy(from);
        root.rotation.y = a0;
        sh.stop = tween(0.9, (k) => {
          root.position.lerpVectors(from, to, k);
          root.rotation.y = a0 + da * k;
        }, { onDone: settle });
        return;
      }
    }
    settle();
  }
}

// ---- helpers -------------------------------------------------------------------------------------

/** A prop set picks the placements to draw again (one left it or came back). */
function recull(set) {
  if (set.disposed || !set.cam) return;
  set.near = [];
  set.cull(set.cam);
}

/** A placement matrix in world space (the set's parent may be moved). */
function worldMatrix(set, m) {
  set.parent.updateWorldMatrix(true, false);
  return new THREE.Matrix4().multiplyMatrices(set.parent.matrixWorld, m);
}

/** One plain mesh for an instanced part (shared geometry and material; its part matrix as its own). */
function partMesh(inst) {
  const mesh = new THREE.Mesh(inst.geometry, inst.material);
  if (inst.userData.partMatrix) {
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(inst.userData.partMatrix);
  }
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.sharedGeometry = true;
  return mesh;
}

/** A group drawing one instance of a set's parts, placed by matrix m. */
function partsRoot(set, m) {
  const root = new THREE.Group();
  m.decompose(root.position, root.quaternion, root.scale);
  for (const inst of set.meshes) root.add(partMesh(inst));
  root.updateMatrix();
  return root;
}

/** Bounds of the parts of one instance, in its own frame. */
function partsBox(meshes) {
  const box = new THREE.Box3(), b = new THREE.Box3();
  for (const m of meshes) {
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    b.copy(m.geometry.boundingBox);
    if (m.userData.partMatrix) b.applyMatrix4(m.userData.partMatrix);
    box.union(b);
  }
  return box;
}

/** Rubble that did not fly: laid on the ground near where it was, tipped at random. */
function lay(g, groundY, f, r) {
  g.position.x += f.x * (0.2 + r() * 0.6) + (r() - 0.5) * 0.5;
  g.position.z += f.z * (0.2 + r() * 0.6) + (r() - 0.5) * 0.5;
  g.quaternion.premultiply(_q.setFromEuler(new THREE.Euler((r() - 0.5) * 1.2, r() * Math.PI * 2, (r() - 0.5) * 1.2)));
  g.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(g);
  g.position.y += groundY - box.min.y + 0.01;
  g.updateMatrixWorld(true);
}

/** Glassy materials (car windows): see-through or named so. */
const isGlass = (m) => !!m && (m.transparent || (m.opacity ?? 1) < 0.95 || m.transmission > 0 || /glass|window|windshield|windscreen/i.test(m.name ?? ''));

const cracked = new WeakMap();
/** Car windows shot through: milky, crazed safety glass. */
function crackGlass(root) {
  root.traverse((o) => {
    if (!o.isMesh || !isGlass(o.material)) return;
    let c = cracked.get(o.material);
    if (!c) {
      c = o.material.clone();
      if (c.color) c.color.lerp(new THREE.Color('#d9e0e3'), 0.55);
      c.transparent = true;
      c.opacity = Math.max(0.55, Math.min(0.85, (o.material.opacity ?? 1) + 0.35));
      if ('roughness' in c) c.roughness = 0.85;
      if ('transmission' in c) c.transmission = 0;
      c.name = `${o.material.name || 'glass'} (cracked)`;
      cracked.set(o.material, c);
    }
    o.material = c;
  });
}

/**
 * Dents: vertices within radius of p (root frame) pushed along dir. Geometry is copied the first time
 * a part is dented (the rest stays shared with the city's set). Returns the list of copies.
 */
function dent(root, p, dir, radius, depth, own = []) {
  const list = own ?? [];
  root.updateMatrix();
  for (const mesh of root.children) {
    if (!mesh.isMesh || isGlass(mesh.material)) continue;
    const g = mesh.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    const inv = _m.copy(mesh.matrix).invert();
    const lp = _s.copy(p).applyMatrix4(inv);
    const sc = mesh.matrix.getMaxScaleOnAxis() || 1;
    const R = radius / sc;
    if (g.boundingBox.distanceToPoint(lp) > R) continue;
    if (!list.includes(g)) {
      mesh.geometry = g.clone();
      mesh.userData.sharedGeometry = false;
      list.push(mesh.geometry);
    }
    const geo = mesh.geometry;
    const ld = dir.clone().transformDirection(inv);
    const amount = depth / sc;
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) - lp.x, y = pos.getY(i) - lp.y, z = pos.getZ(i) - lp.z;
      const dd = x * x + y * y + z * z;
      if (dd >= R * R) continue;
      const k = (1 - Math.sqrt(dd) / R) ** 2 * amount;
      pos.setXYZ(i, pos.getX(i) + ld.x * k, pos.getY(i) + ld.y * k, pos.getZ(i) + ld.z * k);
    }
    pos.needsUpdate = true;
    geo.computeBoundingSphere();
  }
  return list;
}

/** Wrecked: charred, tilted, sunk on flat tyres, glass gone (destruction.js wreck()); smoke while live. */
function wreckLook(root, rec, live, seed) {
  const d = rec.data ?? {};
  root.traverse((o) => {
    if (o.isMesh && isGlass(o.material)) o.visible = false;
  });
  const dir = d.f ? new THREE.Vector3(d.f[0], 0, d.f[1]).applyQuaternion(root.quaternion.clone().invert()) : null;
  wreck(root, { seed, dir, power: 1, live: false, char: 0.75, tilt: 10 });
  // Many car models carry their paint in an emissive map (scanned / generated ones): burnt out, it does not glow.
  root.traverse((o) => {
    if (o.isMesh && o.visible) o.material = Array.isArray(o.material) ? o.material.map(burntOut) : burntOut(o.material);
  });
  if (live) {
    root.updateMatrixWorld(true);
    const at = new THREE.Box3().setFromObject(root).getCenter(new THREE.Vector3());
    puffs.smoke(at, { seconds: d.burn ? 60 : 30, seed, color: d.burn ? '#262321' : '#3d3a37', size: d.burn ? 1.8 : 1.4, rate: d.burn ? 4 : 2.5 });
    puffs.sparks(at, { count: 12, seed });
    puffs.dust(at, { color: '#6d655c', count: 10, spread: 2, size: 0.9, seed });
  }
}

const burnt = new WeakMap();
const SOOT = new THREE.Color('#141312');
/** A charred material without its glow (emissive off), darker still. Shared per material. */
function burntOut(m) {
  if (!m) return m;
  let b = burnt.get(m);
  if (!b) {
    b = m.clone();
    b.emissive?.setRGB(0, 0, 0);
    b.emissiveMap = null;
    if (b.color) b.color.lerp(SOOT, 0.9); // the paint's hue mostly gone
    if ('envMapIntensity' in b) b.envMapIntensity = 0.3; // no shine left
    if ('specularIntensity' in b) b.specularIntensity = 0.2;
    if ('sheen' in b) b.sheen = 0;
    if ('roughness' in b) b.roughness = 1;
    if ('metalness' in b) b.metalness = Math.min(b.metalness ?? 0, 0.15);
    if ('clearcoat' in b) b.clearcoat = 0;
    b.name = `${m.name} (burnt out)`;
    burnt.set(m, b);
  }
  return b;
}

/** A burning car going up. */
function fireball(scene, at, seed) {
  if (!scene) return;
  flash(scene, at, '#ffb04a');
  puffs.dust(at.clone().add(_v.set(0, 0.8, 0)), { color: '#ff8a2a', count: 12, spread: 2.6, rise: 2.2, life: 0.9, size: 1.6, seed });
  puffs.sparks(at.clone().add(_v.set(0, 1, 0)), { count: 16, seed: seed + 1 });
  puffs.smoke(at.clone().add(_v.set(0, 1, 0)), { seconds: 45, seed, color: '#1f1c1a', size: 2.2, rate: 4 });
}

/** A fixed box collider around a car (shot at, walked into). */
function carCollider(root, box, info) {
  const ph = hooks.physics;
  if (!ph?.ready || !ph.addFixed || box.isEmpty()) return null;
  const R = ph.RAPIER;
  root.updateMatrixWorld(true);
  const s = new THREE.Vector3().setFromMatrixScale(root.matrixWorld);
  const size = box.getSize(new THREE.Vector3()).multiply(s);
  const c = box.getCenter(new THREE.Vector3()).applyMatrix4(root.matrixWorld);
  const q = new THREE.Quaternion().setFromRotationMatrix(_m.extractRotation(root.matrixWorld));
  try {
    const desc = R.ColliderDesc.cuboid(Math.max(0.05, size.x / 2), Math.max(0.05, size.y / 2), Math.max(0.05, size.z / 2)).setTranslation(c.x, c.y, c.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
    return ph.addFixed(desc, info);
  } catch (err) {
    return null;
  }
}

function dropCollider(sh) {
  if (!sh.collider) return;
  try {
    hooks.physics?.removeFixed?.(sh.collider);
  } catch {
    /* the physics world went */
  }
  sh.collider = null;
}

// ---- water from broken hydrants ------------------------------------------------------------------

const water = {
  list: [],
  /** A plume over `at` for a while (live only). Returns stop(). */
  add(at, seed) {
    const w = { at, t: 0, acc: 0, seed: seed >>> 0, until: 14 };
    this.list.push(w);
    return () => (w.until = 0);
  },
  update(dt) {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const w = this.list[i];
      w.t += dt;
      if (w.t > w.until) {
        this.list.splice(i, 1);
        continue;
      }
      w.acc += dt;
      if (w.acc < 0.08) continue;
      w.acc = 0;
      const fade = Math.min(1, (w.until - w.t) / 4);
      puffs.dust(w.at, { color: '#d4e9fb', count: 2, spread: 0.25, rise: 3.5 * fade + 0.5, life: 1.3, size: 0.4, seed: w.seed + Math.floor(w.t * 50) });
    }
  },
};

/** For tests and the console: what is shown per city. */
export const streetDebug = { cities };

/**
 * Traffic cars near a blast as this client draws them: [{ id: "<city>#traffic:<idx>", d }] for a
 * blast's `near` list (items.js / equip.js explode()); the server then wrecks the cars this player saw
 * there, not the ones its own run of the traffic has there (they differ a little per client).
 */
export function streetNear(point, radius) {
  const out = [];
  for (const [id, cd] of cities) {
    const traffic = cd.view?.movers?.traffic?.();
    if (!traffic) continue;
    for (const c of traffic.sim.cars) {
      if (c.hidden || (!c.lane && !c.conn)) continue;
      const pos = traffic.position(c.idx);
      const d = pos ? Math.hypot(pos.x - point.x, pos.z - point.z) - 1.5 : Infinity;
      if (d < radius + 2) out.push({ id: `${id}#traffic:${c.idx}`, d: Math.round(Math.max(0, d) * 100) / 100 });
    }
  }
  return out.sort((a, b) => a.d - b.d).slice(0, 8);
}
