// Solid things that are not objects of their own, or that move by themselves. physics.js makes
// this (Solids) and calls it; everything is read from the views and never written, except the
// instance matrix of a parked city car that got shoved.
//
// Only near the local player (NEAR / FAR), found through a grid or a plain distance test:
//   scatters   forests, rocks (entities.js scatter views, `instances`): one fixed collider per
//              instance. Trees: a capsule the size of the trunk, measured from the model (leaf cards
//              are left out, so one walks under the canopy). Rocks and other solid models: a convex
//              hull. Grass, flowers, bushes, small plants and clouds: nothing.
//   city props street lamps and trees (trunk capsules), benches, bins, hydrants (boxes), standing
//              people (capsules), from the city view's propSets. Manholes and shrubs: nothing.
//   parked     city cars: a body each, fixed until a car driven on this client comes close, then
//   cars       dynamic (heavy, braked by friction), so it can be shoved. While it moves it is drawn
//              from its body (its instance matrix is rewritten), and its pose goes to the others:
//              { t: 'body', c: <city id>, i: <car index>, p, q, r (at rest) }. Once it rests somewhere
//              else it becomes an object of its own there (the server's 'detach', as when someone gets
//              into it), which saves it for everyone.
//   movers     city walkers (capsules) and traffic (boxes), read through view.movers
//              (candidates() / info()): kinematic bodies that follow them.
//   avatars    other players on foot (hooks.avatars.eachOnFoot): kinematic capsules.
//   creatures  objects with a behavior, and animals nobody rides here: a kinematic capsule or box
//              (with collision off, collisionOff(), in the ghost group: only rays and shots find it).
//
// Kinematic things walk into the local player without noticing: pushOut() moves the player's
// capsule out of them (physics.js adds it to the character's move), so a walker, a car another
// player drives or an animal nudges the player aside instead of passing through.

import * as THREE from 'three';
import { hooks } from './interact-api.js';

const NEAR = 60; // m: colliders are made within this distance of the player...
const FAR = 80; // ...and removed beyond this one
const CELL = 20; // m, grid for scatter instances
const BUILD_MS = 3; // per streaming pass
const MOVER_NEAR = 45, MOVER_FAR = 58;
const AVATAR_NEAR = 90;
const CREATURE_NEAR = 70, CREATURE_FAR = 85;
const FOLLOW_DELAY = 150, FOLLOW_TIMEOUT = 1500; // ms, as physics.js
const SEND_HZ = 12;
const NO_SCATTER = new Set(['grass', 'flower', 'cloud', 'bush', 'reed', 'fern']);
const NO_PROP = new Set(['manhole', 'shrub']);
const TRUNK_PROPS = new Set(['lamp', 'tree']);
const builtRev = new WeakMap(); // street prop placement -> its `rev` when its collider was made (destruct-street.js bumps it)

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _s = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _e = new THREE.Euler(), _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * Collision off for an object: its entity's `collide: false`, or a script's `e.collide` (the
 * '#collide' entity variable, which wins while it is set). Its colliders then go in the ghost group
 * (physics.js GROUPS.ghost): nothing bumps into it, rays and shots still find it.
 */
export function collisionOff(e) {
  const v = e?.id ? hooks.scripts?.vars?.e?.[e.id]?.['#collide'] : undefined;
  return typeof v === 'boolean' ? !v : e?.collide === false;
}

export class Solids {
  constructor(physics, { groups }) {
    this.physics = physics;
    this.R = physics.RAPIER;
    this.world = physics.world;
    this.entities = physics.entities;
    this.groups = groups;
    this.scatters = new Map(); // entity id -> { view, list, shape, grid, active: Map(index -> collider) }
    this.cities = new Map(); // entity id -> { view, sets: Map(PropSet -> { shape, active: Map(placement -> collider) }) }
    this.proxies = new Map(); // "<city id>:<index>" -> parked car
    this.movers = new Map(); // "<city id>|<prop>|<index>" -> follower
    this.avatars = new Map(); // player id -> follower
    this.creatures = new Map(); // entity id -> follower
    this.sendTimer = 0;
    this.contact = null;
    this.buildMs = 0;
    this.threats = []; // moving cars simulated here: [{ x, z, r, src }]
    this.carBoxes = new WeakMap(); // PropSet -> model bounds
    this.sizeSigs = new WeakMap(); // creature view -> size seen last (models grow in)
  }

  // ---- called by physics.js ------------------------------------------------------------

  /** Every STREAM_EVERY: colliders near `at` come, far ones go. True if there is more to build. */
  stream(at) {
    const t0 = performance.now();
    const end = t0 + BUILD_MS;
    let more = false;
    try {
      more = this.#streamScatters(at, end) || more;
      more = this.#streamProps(at, end) || more;
      this.#streamProxies(at);
      this.#streamMovers(at);
      this.#streamCreatures(at);
    } catch (err) {
      if (!this.warned) console.warn('[physics] solids', err);
      this.warned = true;
    }
    this.buildMs = performance.now() - t0;
    return more;
  }

  /** Every frame, before the physics steps: the kinematic followers go where their owners are. */
  frame(dt, at) {
    dt = Math.max(1e-3, dt);
    const mine = this.physics.vehicles.mine?.rec.id ?? null;
    for (const [key, f] of this.movers) {
      let info = null;
      try {
        info = f.view.movers?.info(f.prop, f.idx);
      } catch {
        info = null;
      }
      if (!info?.pos) {
        this.#dropFollower(this.movers, key);
        continue;
      }
      _q.setFromAxisAngle(UP, info.heading ?? 0);
      this.#moveFollower(f, info.pos.x, info.pos.y + f.lift, info.pos.z, _q, dt);
    }
    const seen = new Set();
    hooks.avatars?.eachOnFoot?.((id, feet, height) => {
      if ((feet.x - at.x) ** 2 + (feet.z - at.z) ** 2 > AVATAR_NEAR ** 2) return;
      seen.add(id);
      let f = this.avatars.get(id);
      const h = Math.max(1, height || 1.75);
      if (f && Math.abs(f.h - h) > 0.05) f = this.#dropFollower(this.avatars, id);
      if (!f) {
        const r = 0.3, half = Math.max(0.05, h / 2 - r);
        f = this.#follower(this.R.ColliderDesc.capsule(half, r), this.groups.body, { id: null, kind: 'player', key: id }, feet.x, feet.y + h / 2, feet.z, null, 0.9);
        f.h = h;
        f.lift = h / 2;
        this.avatars.set(id, f);
      }
      this.#moveFollower(f, feet.x, feet.y + f.lift, feet.z, null, dt);
    });
    for (const id of [...this.avatars.keys()]) if (!seen.has(id)) this.#dropFollower(this.avatars, id);
    for (const [id, f] of this.creatures) {
      const o = f.view.object;
      if (this.entities.views.get(id) !== f.view || id === mine) {
        this.#dropFollower(this.creatures, id);
        continue;
      }
      _v.copy(f.center).applyQuaternion(o.quaternion).add(o.position);
      this.#moveFollower(f, _v.x, _v.y, _v.z, o.quaternion, dt);
    }
    this.#proxyFrame(dt);
  }

  /** Before each physics step: followed parked cars replay the poses of whoever shoves them. */
  beforeStep(now) {
    for (const px of this.proxies.values()) {
      if (!px.remote) continue;
      const pose = samplePose(px.remote.samples, now - FOLLOW_DELAY);
      if (!pose) continue;
      px.body.setNextKinematicTranslation({ x: pose.p.x, y: pose.p.y, z: pose.p.z });
      px.body.setNextKinematicRotation({ x: pose.q.x, y: pose.q.y, z: pose.q.z, w: pose.q.w });
    }
  }

  /** After the physics steps: shoved parked cars are drawn where their bodies are. */
  render() {
    for (const px of this.proxies.values()) {
      if (px.mode === 'fixed') continue;
      const t = px.body.translation(), r = px.body.rotation();
      if (Math.abs(t.x - px.p.pos.x) + Math.abs(t.y - px.p.pos.y) + Math.abs(t.z - px.p.pos.z) < 1e-4 && Math.abs(r.x - px.q.x) + Math.abs(r.y - px.q.y) + Math.abs(r.z - px.q.z) + Math.abs(r.w - px.q.w) < 1e-5) continue;
      px.q.set(r.x, r.y, r.z, r.w);
      this.#writePlacement(px, _v.set(t.x, t.y, t.z), px.q);
      if (!px.moved && (_v.distanceTo(px.home) > 0.05 || Math.abs(px.q.dot(px.homeQ)) < 0.9998)) px.moved = true;
    }
  }

  /** Poses of the parked cars shoved here, to the other players. */
  network(dt) {
    this.sendTimer += dt;
    if (this.sendTimer < 1 / SEND_HZ) return;
    this.sendTimer = 0;
    const now = performance.now();
    for (const px of this.proxies.values()) {
      if (px.remote && now - px.remote.last > FOLLOW_TIMEOUT) this.#setProxy(px, 'fixed'); // whoever shoved it left
      if (px.mode !== 'dynamic' || !px.moved) continue;
      const t = px.body.translation(), r = px.body.rotation();
      const p = [round(t.x, 1000), round(t.y, 1000), round(t.z, 1000)];
      const q = [round(r.x, 10000), round(r.y, 10000), round(r.z, 10000), round(r.w, 10000)];
      const key = `${p}|${q}`;
      if (key === px.sentKey && now - px.sentAt < 500) continue;
      px.sentKey = key;
      px.sentAt = now;
      px.claimed = true;
      this.physics.send({ t: 'body', c: px.city, i: px.idx, p, q });
    }
  }

  /** A relayed pose of a parked city car somebody else shoves ({ c, i, p, q, r, by }). */
  onBody(m) {
    if (!Array.isArray(m.p) || !Array.isArray(m.q)) return;
    const key = `${m.c}:${m.i}`;
    let px = this.proxies.get(key);
    if (!px) {
      const found = this.#findCar(m.c, m.i);
      if (!found) return;
      px = this.#makeProxy(key, found.view, found.set, found.p);
      if (!px) return;
    }
    if (px.mode === 'dynamic' && px.claimed) {
      // Both simulate it (two cars hit it): the lower player id keeps it.
      if (!(m.by < (this.physics.myId() ?? ''))) return;
    }
    const now = performance.now();
    if (!px.remote || px.remote.by !== m.by) px.remote = { by: m.by, samples: [], last: now };
    this.#setProxy(px, 'remote');
    px.remote.samples.push({ t: now, p: new THREE.Vector3().fromArray(m.p), q: new THREE.Quaternion().fromArray(m.q).normalize() });
    if (px.remote.samples.length > 40) px.remote.samples.shift();
    px.remote.last = now;
    px.remote.rest = !!m.r;
    px.moved = true;
  }

  /**
   * How far to move a character capsule so it is no longer inside something kinematic (a walker,
   * a traffic car, another player, an animal, a car someone else drives). Horizontal; null if free.
   */
  pushOut(c, out, extra = null) {
    const t = c.translation();
    let any = false;
    out.set(0, 0, 0);
    const test = (col, reach, vel = null) => {
      if (!col || col === c) return;
      const p = col.translation();
      const dx = t.x - p.x, dz = t.z - p.z;
      if (dx * dx + dz * dz > (reach + 1) ** 2 || Math.abs(t.y - p.y) > reach + 2) return;
      const ct = col.contactCollider(c, 0.15);
      if (!ct) return;
      let nx = ct.normal1.x, nz = ct.normal1.z;
      const h = Math.hypot(nx, nz);
      if (h < 0.35) {
        if (ct.normal1.y > 0) return; // standing on it
        nx = dx; nz = dz; // under it: out sideways
        const d = Math.hypot(nx, nz) || 1;
        nx /= d; nz /= d;
      } else {
        nx /= h; nz /= h;
      }
      const depth = Math.min(0.5, Math.max(0, 0.02 - ct.distance));
      out.x += nx * depth;
      out.z += nz * depth;
      // It keeps coming at the player: step aside, off its path, instead of being pushed along in front of it.
      const sp = vel ? Math.hypot(vel.x, vel.z) : 0;
      if (sp > 0.3 && vel.x * nx + vel.z * nz > 0.2 * sp) {
        const sx = -vel.z / sp, sz = vel.x / sp;
        const side = dx * sx + dz * sz >= 0 ? 1 : -1;
        const step = Math.min(sp, 5) / 60;
        out.x += sx * side * step;
        out.z += sz * side * step;
      } else if (depth <= 0) return;
      any = true;
    };
    for (const f of this.movers.values()) test(f.collider, f.reach, f.vel);
    if (extra) for (const f of extra) test(f.collider, f.reach, f.vel); // moving parts of lifts, platforms, gates (physics.js)
    for (const f of this.avatars.values()) test(f.collider, f.reach);
    for (const f of this.creatures.values()) if (!f.ghost) test(f.collider, f.reach, f.vel); // (collision off: walked through)
    for (const px of this.proxies.values()) if (px.mode === 'remote') test(px.collider, px.reach);
    for (const rec of this.physics.vehicles.recs.values()) if ((rec.kind === 'car' || rec.kind === 'craft') && rec.mode === 'remote' && rec.collider) test(rec.collider, (rec.def?.L ?? 5) / 2 + 0.5);
    if (!any) return null;
    const len = Math.hypot(out.x, out.z);
    if (len > 0.5) out.multiplyScalar(0.5 / len);
    return out;
  }

  /**
   * What walkers and traffic should not run into, within r of (x, z):
   * [{ kind: 'player' | 'avatar' | 'car' | 'parked' | 'creature', x, z, r (radius, m), vx, vz (m/s), id }].
   * 'player' is the local player on foot, 'car' any drivable object car (parked, driven here or by
   * someone else; with hx, hz (heading) and l, w (half length, half width)), 'parked' a city parked
   * car that was shoved out of its place.
   */
  obstaclesNear(x, z, r = 30) {
    const out = [];
    const add = (kind, id, px, pz, rad, vx = 0, vz = 0, extra = null) => {
      if ((px - x) ** 2 + (pz - z) ** 2 > (r + rad) ** 2) return;
      out.push({ kind, id, x: px, z: pz, r: rad, vx, vz, ...extra });
    };
    const pl = hooks.player;
    if (pl?.position && pl.mode !== 'fly' && !pl.vehicle) add('player', this.physics.myId(), pl.position.x, pl.position.z, 0.4, pl.vel?.x ?? 0, pl.vel?.z ?? 0);
    for (const [id, f] of this.avatars) {
      const t = f.body.translation(), v = f.vel;
      add('avatar', id, t.x, t.z, 0.4, v.x, v.z);
    }
    for (const rec of this.physics.vehicles.recs.values()) {
      if (rec.kind !== 'car' || !rec.def || !rec.body) continue;
      const t = rec.body.translation(), q = rec.body.rotation();
      const f = _v.set(0, 0, 1).applyQuaternion(_q.set(q.x, q.y, q.z, q.w));
      const n = Math.hypot(f.x, f.z) || 1, s = rec.mode === 'parked' ? 0 : rec.speed ?? 0;
      add('car', rec.id, t.x, t.z, Math.hypot(rec.def.L, rec.def.W) / 2, (f.x / n) * s, (f.z / n) * s, { hx: f.x / n, hz: f.z / n, l: rec.def.L / 2, w: rec.def.W / 2 });
    }
    for (const px of this.proxies.values()) {
      if (!px.moved) continue;
      const t = px.body.translation();
      add('parked', `${px.city}:${px.idx}`, t.x, t.z, px.reach);
    }
    for (const [id, f] of this.creatures) {
      if (f.ghost) continue; // collision off: walkers and cars go through it
      const t = f.body.translation();
      add('creature', id, t.x, t.z, f.reach, f.vel.x, f.vel.z);
    }
    return out;
  }

  stats() {
    let scatter = 0, props = 0;
    for (const s of this.scatters.values()) scatter += s.active.size;
    for (const c of this.cities.values()) for (const r of c.sets.values()) props += r.active.size;
    const px = [...this.proxies.values()];
    return {
      scatter, props, parked: px.length, parkedAwake: px.filter((p) => p.mode !== 'fixed').length,
      walkers: [...this.movers.values()].filter((f) => f.prop === 'walker').length,
      traffic: [...this.movers.values()].filter((f) => f.prop !== 'walker').length,
      avatars: this.avatars.size, creatures: this.creatures.size, buildMs: +this.buildMs.toFixed(2),
    };
  }

  // ---- scatters ------------------------------------------------------------------------

  #streamScatters(at, end) {
    const views = this.entities.views;
    let more = false;
    for (const [id, rec] of this.scatters) {
      if (views.get(id) === rec.view) continue;
      this.#clearActive(rec);
      this.scatters.delete(id);
    }
    for (const [id, view] of views) {
      if (view.kind !== 'scatter') continue;
      const e = view.entity;
      if (e.altitude !== undefined || NO_SCATTER.has(e.prefab) || (e.zone && e.zone !== 'land' && e.zone !== 'park' && e.zone !== 'plaza' && e.zone !== 'sidewalk')) continue;
      let rec = this.scatters.get(id);
      if (!rec) this.scatters.set(id, (rec = { id, view, list: null, meshes: 0, shape: null, grid: null, active: new Map() }));
      if (view.animating) continue; // still loading or growing in
      const meshes = view.object.children.filter((m) => m.isInstancedMesh);
      if (!meshes.length) continue;
      if (rec.list !== view.instances || rec.meshes !== meshes.length) {
        this.#clearActive(rec);
        rec.list = view.instances;
        rec.meshes = meshes.length;
        rec.shape = scatterShape(meshes, e);
        rec.grid = rec.shape ? gridOf(rec.list) : null;
      }
      if (!rec.shape) continue;
      const list = rec.list;
      for (const [i, c] of rec.active) {
        const it = list[i];
        if ((it.x - at.x) ** 2 + (it.z - at.z) ** 2 > FAR * FAR) {
          this.physics.removeFixed(c);
          rec.active.delete(i);
        }
      }
      if (Math.hypot(at.x - e.center[0], at.z - e.center[1]) > e.radius + NEAR) continue;
      const x0 = Math.floor((at.x - NEAR) / CELL), x1 = Math.floor((at.x + NEAR) / CELL);
      const z0 = Math.floor((at.z - NEAR) / CELL), z1 = Math.floor((at.z + NEAR) / CELL);
      scan: for (let ix = x0; ix <= x1; ix++) {
        for (let iz = z0; iz <= z1; iz++) {
          const cell = rec.grid.get(cellKey(ix, iz));
          if (!cell) continue;
          for (const i of cell) {
            if (rec.active.has(i)) continue;
            const it = list[i];
            if (it.gone) continue; // felled or blown away (destruct-terrain.js gives fallen trunks their own)
            if ((it.x - at.x) ** 2 + (it.z - at.z) ** 2 > NEAR * NEAR) continue;
            if (performance.now() > end) {
              more = true;
              break scan;
            }
            const c = this.#scatterCollider(rec, it, i);
            if (c) rec.active.set(i, c);
          }
        }
      }
    }
    return more;
  }

  #clearActive(rec) {
    for (const c of rec.active.values()) this.physics.removeFixed(c);
    rec.active.clear();
  }

  #scatterCollider(rec, it, i) {
    const R = this.R, sh = rec.shape, s = it.s;
    _q.setFromEuler(_e.set(it.tilt ?? 0, it.rot ?? 0, 0));
    let desc;
    if (sh.trunk) {
      const h = sh.trunk.h * s, r = sh.trunk.r * s;
      _v.set(sh.trunk.x * s, sh.trunk.y * s + h / 2, sh.trunk.z * s).applyQuaternion(_q);
      desc = R.ColliderDesc.capsule(Math.max(0.01, h / 2), r);
    } else {
      const pts = new Float32Array(sh.hull.length);
      for (let k = 0; k < pts.length; k++) pts[k] = sh.hull[k] * s;
      desc = R.ColliderDesc.convexHull(pts) ?? boxOf(R, sh.box, s);
      _v.set(0, 0, 0);
      if (!desc) return null;
    }
    desc.setTranslation(it.x + _v.x, it.y + _v.y, it.z + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    return this.physics.addFixed(desc, { id: null, kind: 'scatter', of: rec.id, key: i });
  }

  // ---- city props ------------------------------------------------------------------------

  #streamProps(at, end) {
    const views = this.entities.views;
    let more = false;
    for (const [id, c] of this.cities) {
      if (views.get(id) === c.view) continue;
      for (const rec of c.sets.values()) this.#clearActive(rec);
      this.cities.delete(id);
    }
    for (const [id, view] of views) {
      if (view.kind !== 'city') continue;
      let c = this.cities.get(id);
      if (!c) this.cities.set(id, (c = { view, sets: new Map() }));
      const sets = view.propSets ?? [];
      for (const [set, rec] of c.sets) {
        if (sets.includes(set) && !set.disposed) continue;
        this.#clearActive(rec);
        c.sets.delete(set);
      }
      for (const set of sets) {
        if (set.kind === 'car' || NO_PROP.has(set.kind) || set.disposed) continue;
        let rec = c.sets.get(set);
        if (!rec) c.sets.set(set, (rec = { id, set, shape: undefined, active: new Map() }));
        if (rec.shape === undefined) {
          if (!set.meshes?.length) continue; // model still loading
          rec.shape = propShape(set);
        }
        if (!rec.shape) continue;
        for (const [p, col] of rec.active) {
          // (also when it broke: gone, or fallen over and made again where it lies; destruct-street.js)
          if (p.gone || (p.rev ?? 0) !== (builtRev.get(p) ?? 0) || (p.pos.x - at.x) ** 2 + (p.pos.z - at.z) ** 2 > FAR * FAR) {
            this.physics.removeFixed(col);
            rec.active.delete(p);
          }
        }
        for (const p of set.placements) {
          if (p.gone || rec.active.has(p) || (p.pos.x - at.x) ** 2 + (p.pos.z - at.z) ** 2 > NEAR * NEAR) continue;
          if (performance.now() > end) {
            more = true;
            break;
          }
          const col = this.#propCollider(rec, p);
          if (col) rec.active.set(p, col);
          builtRev.set(p, p.rev ?? 0);
        }
      }
    }
    return more;
  }

  #propCollider(rec, p) {
    const R = this.R, sh = rec.shape;
    p.m.decompose(_v, _q, _s);
    const s = _s.x;
    let desc;
    if (sh.trunk) {
      const h = sh.trunk.h * s, r = sh.trunk.r * s;
      _v2.set(sh.trunk.x * s, sh.trunk.y * s + h / 2, sh.trunk.z * s);
      desc = R.ColliderDesc.capsule(Math.max(0.01, h / 2), r);
    } else if (sh.capsule) {
      const h = sh.capsule.h * s, r = Math.min(sh.capsule.r * s, h / 2 - 0.01);
      _v2.set(sh.capsule.x * s, sh.capsule.y * s + h / 2, sh.capsule.z * s);
      desc = R.ColliderDesc.capsule(Math.max(0.01, h / 2 - r), r);
    } else {
      sh.box.getCenter(_v2).multiplyScalar(s);
      desc = boxOf(R, sh.box, s, true);
      if (!desc) return null;
    }
    _v2.applyQuaternion(_q).add(_v);
    desc.setTranslation(_v2.x, _v2.y, _v2.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    return this.physics.addFixed(desc, { id: null, kind: 'prop', of: rec.id, key: `${rec.set.kind}:${p.idx}` });
  }

  // ---- parked city cars ----------------------------------------------------------------

  #streamProxies(at) {
    const seen = new Set();
    for (const [id, view] of this.entities.views) {
      if (view.kind !== 'city') continue;
      for (const set of view.propSets ?? []) {
        if (set.kind !== 'car' || set.disposed || !set.meshes?.length) continue;
        for (const p of set.placements) {
          if (p.gone) continue; // damaged or wrecked: destruct-street.js draws it, with a collider of its own
          const key = `${id}:${p.idx}`;
          let px = this.proxies.get(key);
          const d2 = (p.pos.x - at.x) ** 2 + (p.pos.z - at.z) ** 2;
          if (!px) {
            if (d2 > NEAR * NEAR) continue;
            px = this.#makeProxy(key, view, set, p);
            if (!px) continue;
          } else if (px.p !== p) {
            // The city rebuilt its props (another car was taken or swapped): same car, new placement.
            const moved = px.moved;
            px.view = view;
            px.set = set;
            px.p = p;
            if (moved) {
              const t = px.body.translation();
              this.#writePlacement(px, _v.set(t.x, t.y, t.z), px.q);
            }
          }
          if (d2 > FAR * FAR && px.mode === 'fixed') continue; // (not seen: removed below)
          seen.add(key);
        }
      }
    }
    for (const [key, px] of this.proxies) {
      if (seen.has(key)) continue;
      this.physics.info.delete(px.collider.handle);
      this.world.removeRigidBody(px.body);
      this.proxies.delete(key);
    }
  }

  #findCar(cityId, idx) {
    const view = this.entities.views.get(cityId);
    if (view?.kind !== 'city') return null;
    for (const set of view.propSets ?? []) {
      if (set.kind !== 'car' || set.disposed || !set.meshes?.length) continue;
      const p = set.placements.find((q) => q.idx === idx && !q.gone);
      if (p) return { view, set, p };
    }
    return null;
  }

  #makeProxy(key, view, set, p) {
    const R = this.R;
    let box = this.carBoxes.get(set);
    if (!box) this.carBoxes.set(set, (box = partsOf(set.meshes).box));
    if (box.isEmpty()) return null;
    p.m.decompose(_v, _q, _s);
    const s = _s.x;
    const size = box.getSize(new THREE.Vector3()).multiplyScalar(s);
    if (size.y < 0.4 || Math.max(size.x, size.z) < 1) return null;
    const c = box.getCenter(new THREE.Vector3()).multiplyScalar(s);
    const body = this.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setLinearDamping(0.3).setAngularDamping(1.2).setCcdEnabled(true));
    const mass = 1300 * THREE.MathUtils.clamp((size.x * size.y * size.z) / 11.7, 0.5, 2.5);
    const hx = size.x / 2, hy = size.y / 2, hz = size.z / 2;
    const desc = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(c.x, c.y, c.z)
      .setMassProperties(mass, { x: c.x, y: c.y - hy * 0.45, z: c.z }, { x: (mass / 3) * (hy * hy + hz * hz), y: (mass / 3) * (hx * hx + hz * hz), z: (mass / 3) * (hx * hx + hy * hy) }, { x: 0, y: 0, z: 0, w: 1 })
      .setFriction(0.9).setRestitution(0.05).setCollisionGroups(this.groups.car);
    const collider = this.world.createCollider(desc, body);
    this.physics.info.set(collider.handle, { id: null, kind: 'parked', of: view.entity.id, key: p.idx });
    const px = {
      key, city: view.entity.id, idx: p.idx, view, set, p, body, collider, mode: 'fixed', scale: _s.clone(), q: _q.clone(),
      home: _v.clone(), homeQ: _q.clone(), reach: Math.hypot(hx, hz), moved: false, claimed: false, still: 0, remote: null, sentAt: 0, detached: -Infinity,
    };
    this.proxies.set(key, px);
    return px;
  }

  /** fixed (parked) · dynamic (a car driven here is close: it can be shoved) · remote (following another player's shove). */
  #setProxy(px, mode) {
    if (px.mode === mode) return;
    const T = this.R.RigidBodyType;
    px.mode = mode;
    px.still = 0;
    if (mode !== 'remote') px.remote = null;
    if (mode !== 'dynamic') px.claimed = false;
    px.body.setBodyType(mode === 'dynamic' ? T.Dynamic : mode === 'remote' ? T.KinematicPositionBased : T.Fixed, true);
    if (mode !== 'dynamic') {
      px.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
      px.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
    }
  }

  #proxyFrame(dt) {
    // Cars simulated on this client that move: they wake the parked cars in their way
    // (the city's here, object cars in vehicles.js).
    const threats = (this.threats = []);
    for (const rec of this.physics.vehicles.recs.values()) {
      if (rec.kind !== 'car' || !rec.body || (rec.mode !== 'local' && rec.mode !== 'coast')) continue;
      const v = rec.body.linvel(), sp = Math.hypot(v.x, v.y, v.z);
      if (sp < 0.5) continue;
      const t = rec.body.translation();
      threats.push({ x: t.x, z: t.z, r: (rec.def?.L ?? 5) / 2 + 0.8 + sp * 0.35, src: rec });
    }
    for (const px of this.proxies.values()) {
      if (px.mode !== 'dynamic') continue;
      const v = px.body.linvel(), sp = Math.hypot(v.x, v.z);
      if (sp < 0.5) continue;
      const t = px.body.translation();
      threats.push({ x: t.x, z: t.z, r: px.reach + 0.6 + sp * 0.35, src: px });
    }
    const now = performance.now();
    for (const px of this.proxies.values()) {
      if (px.mode === 'remote') {
        const last = px.remote.samples.at(-1);
        if (px.remote.rest && last && now - FOLLOW_DELAY >= last.t) {
          // At rest where the other player left it; their 'detach' turns it into an object there.
          this.#setProxy(px, 'fixed');
          px.body.setTranslation({ x: last.p.x, y: last.p.y, z: last.p.z }, false);
          px.body.setRotation({ x: last.q.x, y: last.q.y, z: last.q.z, w: last.q.w }, false);
          px.q.copy(last.q);
          this.#writePlacement(px, last.p, last.q);
        }
        continue;
      }
      const t = px.body.translation();
      let near = false;
      for (const th of threats) {
        if (th.src === px) continue;
        if ((th.x - t.x) ** 2 + (th.z - t.z) ** 2 < (th.r + px.reach) ** 2) {
          near = true;
          break;
        }
      }
      if (px.mode === 'fixed') {
        if (near) this.#setProxy(px, 'dynamic');
        continue;
      }
      const v = px.body.linvel(), w = px.body.angvel();
      const still = px.body.isSleeping() || (Math.hypot(v.x, v.y, v.z) < 0.08 && Math.hypot(w.x, w.y, w.z) < 0.12);
      px.still = still && !near ? px.still + dt : 0;
      if (t.y < px.home.y - 50) {
        // Fell out of the world: back to its place.
        px.body.setTranslation({ x: px.home.x, y: px.home.y, z: px.home.z }, false);
        px.body.setRotation({ x: px.homeQ.x, y: px.homeQ.y, z: px.homeQ.z, w: px.homeQ.w }, false);
        this.#setProxy(px, 'fixed');
        continue;
      }
      if (px.still < 0.6) continue;
      this.#setProxy(px, 'fixed');
      if (!px.moved) continue;
      const r = px.body.rotation();
      px.q.set(r.x, r.y, r.z, r.w);
      this.#writePlacement(px, _v.set(t.x, t.y, t.z), px.q);
      this.physics.send({ t: 'body', c: px.city, i: px.idx, p: [round(t.x, 1000), round(t.y, 1000), round(t.z, 1000)], q: [round(r.x, 10000), round(r.y, 10000), round(r.z, 10000), round(r.w, 10000)], r: 1 });
      // Parked somewhere else now: an object of its own there, for everyone and saved.
      if (now - px.detached > 4000 && _v.distanceTo(px.home) > 0.15 && px.set.spec?.asset) {
        px.detached = now;
        this.physics.vehicles.detachCityCar?.({ view: px.view, prop: 'car', idx: px.idx });
      }
    }
  }

  /** Draws a parked car where its body is: its placement (the city reads it) and its instance matrices. */
  #writePlacement(px, pos, quat) {
    const p = px.p, set = px.set;
    p.pos.copy(pos);
    p.m.compose(pos, quat, px.scale);
    if (set.moved) return set.moved(p); // city.js: drawn where the camera and the sun see it (instcull.js)
    const i = set.visible?.indexOf(p) ?? -1;
    if (i < 0) return;
    for (const mesh of set.meshes) {
      if (i >= mesh.count) continue;
      const part = mesh.userData.partMatrix;
      mesh.setMatrixAt(i, part ? _m.multiplyMatrices(p.m, part) : p.m);
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- walkers, traffic, creatures: kinematic followers -----------------------------------

  #follower(desc, group, info, x, y, z, quat, friction = 0.6) {
    const R = this.R;
    const bd = R.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y, z);
    if (quat) bd.setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    const body = this.world.createRigidBody(bd);
    const collider = this.world.createCollider(desc.setCollisionGroups(group).setFriction(friction), body);
    this.physics.info.set(collider.handle, info);
    return { body, collider, lift: 0, reach: 1, last: new THREE.Vector3(x, y, z), vel: new THREE.Vector3(), at: performance.now() };
  }

  #dropFollower(map, key) {
    const f = map.get(key);
    if (!f) return null;
    this.physics.info.delete(f.collider.handle);
    this.world.removeRigidBody(f.body);
    map.delete(key);
    return null;
  }

  #moveFollower(f, x, y, z, quat, dt) {
    const now = performance.now();
    const d = Math.hypot(x - f.last.x, y - f.last.y, z - f.last.z);
    f.vel.set((x - f.last.x) / dt, 0, (z - f.last.z) / dt);
    if (d > 4 || now - f.at > 500) {
      // A jump (teleport, a loop starting over): placed at once, never swept through things.
      f.vel.set(0, 0, 0);
      f.body.setTranslation({ x, y, z }, false);
      if (quat) f.body.setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w }, false);
    } else if (d > 1e-5 || quat) {
      f.body.setNextKinematicTranslation({ x, y, z });
      if (quat) f.body.setNextKinematicRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    }
    f.last.set(x, y, z);
    f.at = now;
  }

  #streamMovers(at) {
    const seen = new Set();
    for (const [id, view] of this.entities.views) {
      if (view.kind !== 'city' || !view.movers?.candidates) continue;
      let list = [];
      try {
        list = view.movers.candidates() ?? [];
      } catch {
        list = [];
      }
      for (const m of list) {
        if (!m?.pos) continue;
        const d2 = (m.pos.x - at.x) ** 2 + (m.pos.z - at.z) ** 2;
        if (d2 > MOVER_FAR ** 2) continue;
        const key = `${id}|${m.prop}|${m.idx}`;
        let f = this.movers.get(key);
        if (!f) {
          if (d2 > MOVER_NEAR ** 2) continue;
          const h = THREE.MathUtils.clamp(m.size?.y ?? (m.prop === 'walker' ? 1.75 : 1.5), 0.5, 4);
          if (m.prop === 'walker') {
            const r = 0.3;
            f = this.#follower(this.R.ColliderDesc.capsule(Math.max(0.05, h / 2 - r), r), this.groups.body, { id: null, kind: 'walker', of: id, key: m.idx }, m.pos.x, m.pos.y + h / 2, m.pos.z, null);
            f.lift = h / 2;
            f.reach = 0.6;
          } else {
            // Traffic: a box along its heading. candidates() give the longer side only.
            const len = THREE.MathUtils.clamp(Math.max(m.size?.x ?? 4.5, m.size?.z ?? 4.5), 2, 14);
            const wid = Math.min(len * 0.44, 2.5);
            const clear = 0.25; // the wheels' part: off the curbs
            f = this.#follower(this.R.ColliderDesc.cuboid(wid / 2, (h - clear) / 2, len / 2), this.groups.car, { id: null, kind: 'traffic', of: id, key: m.idx }, m.pos.x, m.pos.y + (h + clear) / 2, m.pos.z, null);
            f.lift = (h + clear) / 2;
            f.reach = Math.hypot(len, wid) / 2;
          }
          f.view = view;
          f.prop = m.prop;
          f.idx = m.idx;
          this.movers.set(key, f);
        } else if (f.view !== view) f.view = view;
        seen.add(key);
      }
    }
    for (const key of [...this.movers.keys()]) if (!seen.has(key)) this.#dropFollower(this.movers, key);
  }

  #streamCreatures(at) {
    const mine = this.physics.vehicles.mine?.rec.id ?? null;
    for (const [id, view] of this.entities.views) {
      if (view.kind !== 'object') continue;
      const e = view.entity;
      const creature = (e.behavior && e.behavior.type !== 'none') || e.interact?.type === 'mount';
      let f = this.creatures.get(id);
      const o = view.object;
      const d2 = (o.position.x - at.x) ** 2 + (o.position.z - at.z) ** 2;
      const ghost = collisionOff(e);
      const sig = `${e.scale ?? 1}|${e.asset ?? ''}|${e.height ?? ''}|${ghost}`;
      if (f && (!creature || f.view !== view || f.sig !== sig || d2 > CREATURE_FAR ** 2 || id === mine)) f = this.#dropFollower(this.creatures, id);
      if (f || !creature || id === mine || d2 > CREATURE_NEAR ** 2) continue;
      if (!view.model?.children.length || Math.abs(o.scale.x - (e.scale ?? 1)) > 1e-3) continue; // loading or growing in
      if ((e.asset || e.character) && !view.size) continue;
      const box = localBox(o, view.model);
      if (box.isEmpty()) continue;
      // Models grow in for a moment after loading: wait until the size holds still.
      const size = box.getSize(new THREE.Vector3());
      const ssig = `${size.x.toFixed(2)},${size.y.toFixed(2)},${size.z.toFixed(2)}`;
      if (this.sizeSigs.get(view) !== ssig) {
        this.sizeSigs.set(view, ssig);
        continue;
      }
      if (size.y < 0.25 || size.y > 30) continue;
      const c = box.getCenter(new THREE.Vector3());
      const wide = Math.min(size.x, size.z), long = Math.max(size.x, size.z);
      const info = { id: null, kind: 'creature', of: id };
      let desc;
      if (long <= wide * 1.8 || long < 0.9) {
        const r = Math.min(THREE.MathUtils.clamp(long * 0.4, 0.12, 1.5), size.y / 2 - 0.01);
        desc = this.R.ColliderDesc.capsule(Math.max(0.01, size.y / 2 - r), r);
      } else desc = this.R.ColliderDesc.cuboid(size.x * 0.42, size.y / 2, size.z * 0.42);
      _v.copy(c).applyQuaternion(o.quaternion).add(o.position);
      // Collision off: the capsule stays for rays and shots (ghost group), nothing bumps into it.
      f = this.#follower(desc, ghost ? this.groups.ghost : this.groups.body, info, _v.x, _v.y, _v.z, o.quaternion);
      f.ghost = ghost;
      f.view = view;
      f.sig = sig;
      f.center = c;
      f.reach = Math.hypot(size.x, size.z) / 2;
      this.creatures.set(id, f);
    }
    for (const id of [...this.creatures.keys()]) if (!this.entities.views.has(id)) this.#dropFollower(this.creatures, id);
  }
}

// ---- shapes from models ------------------------------------------------------------------

const isFoliage = (mat) => {
  const m = Array.isArray(mat) ? mat[0] : mat;
  return !!m && (m.alphaTest > 0 || !!m.alphaMap || (m.transparent && !!m.map));
};

/** Points of instanced or plain meshes in their model's frame: { pts, solid (flags), box, solidBox, nSolid, nLeaf }. */
export function partsOf(meshes, inv = null, limit = 8000) {
  const total = meshes.reduce((n, m) => n + (m.geometry?.attributes?.position?.count ?? 0), 0);
  const every = Math.max(1, Math.ceil(total / limit));
  const pts = [], solid = [];
  const box = new THREE.Box3(), solidBox = new THREE.Box3();
  const v = new THREE.Vector3(), M = new THREE.Matrix4();
  let nSolid = 0, nLeaf = 0;
  for (const mesh of meshes) {
    const pos = mesh.geometry?.attributes?.position;
    if (!pos) continue;
    const leaf = isFoliage(mesh.material);
    const part = mesh.isInstancedMesh ? mesh.userData.partMatrix ?? null : inv ? M.multiplyMatrices(inv, mesh.matrixWorld) : null;
    for (let i = 0; i < pos.count; i += every) {
      v.fromBufferAttribute(pos, i);
      if (part) v.applyMatrix4(part);
      if (!Number.isFinite(v.x + v.y + v.z)) continue;
      pts.push(v.x, v.y, v.z);
      solid.push(leaf ? 0 : 1);
      box.expandByPoint(v);
      if (leaf) nLeaf++;
      else {
        nSolid++;
        solidBox.expandByPoint(v);
      }
    }
  }
  return { pts, solid, box, solidBox, nSolid, nLeaf };
}

/**
 * Is this model a tree (or a pole): thin near the ground, wide above? Then its trunk
 * { x, y, z (foot of the trunk), r, h (trunk collider height), top (where it widens) } and the
 * crown { x, y, z, r } (a ball that stays above head height), in model units; `scale` says how big
 * the model is drawn (for the limits in meters). null if it is not.
 */
export function trunkOf(parts, scale = 1) {
  const { pts, solid, box, nSolid, nLeaf } = parts;
  if (box.isEmpty()) return null;
  const y0 = box.min.y, H = box.max.y - y0;
  const R = Math.max(box.max.x - box.min.x, box.max.z - box.min.z) / 2;
  if (H * scale < 1.8 || R <= 0) return null;
  const bark = nLeaf > 0 && nSolid >= 12; // leaf cards aside, the bark shows the trunk
  const N = 14;
  const bands = Array.from({ length: N }, () => ({ n: 0, x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity }));
  for (let i = 0, k = 0; i < pts.length; i += 3, k++) {
    if (bark && !solid[k]) continue;
    const b = bands[Math.min(N - 1, Math.max(0, Math.floor(((pts[i + 1] - y0) / H) * N)))];
    b.n++;
    b.x0 = Math.min(b.x0, pts[i]); b.x1 = Math.max(b.x1, pts[i]);
    b.z0 = Math.min(b.z0, pts[i + 2]); b.z1 = Math.max(b.z1, pts[i + 2]);
  }
  const half = (b) => Math.max(b.x1 - b.x0, b.z1 - b.z0) / 2;
  // From the ground up: the thinnest slice before the model widens (roots may flare at the foot).
  const widens = (r) => Math.max(r * 2.6, r + 0.25 / scale);
  let best = -1, r = Infinity, top = N;
  for (let b = 0; b < N; b++) {
    if (bands[b].n < 3) continue;
    const h = half(bands[b]);
    if (best >= 0 && h > widens(r)) {
      top = b;
      break;
    }
    if (h < r && b < N * 0.45) {
      r = h;
      best = b;
    }
  }
  if (best < 0 || r > R * 0.34 || r * scale > 1.3) return null;
  const topY = (top / N) * H;
  if (topY * scale < 0.7 && !bark) return null; // widens right above the ground: a bush or a rock
  const tb = bands[best];
  const trunk = { x: (tb.x0 + tb.x1) / 2, y: y0, z: (tb.z0 + tb.z1) / 2, r: Math.max(r, 0.05 / scale), top: topY };
  trunk.h = Math.min(H, Math.max(topY, Math.min(H * 0.9, 2.6 / scale)));
  // The crown: everything above the trunk, as a ball that never comes below head height.
  const cb = new THREE.Box3();
  const v = new THREE.Vector3();
  let n = 0;
  for (let i = 0; i < pts.length; i += 3) {
    if (pts[i + 1] - y0 < topY) continue;
    cb.expandByPoint(v.set(pts[i], pts[i + 1], pts[i + 2]));
    n++;
  }
  let crown = null;
  if (n >= 8) {
    const c = cb.getCenter(new THREE.Vector3()), s = cb.getSize(new THREE.Vector3());
    let cr = Math.min(((s.x + s.z) / 4) * 0.8, s.y / 2);
    const floor = y0 + 2.7 / scale;
    if (c.y - cr < floor) cr = c.y - floor;
    if (cr * scale > 0.5 && cr > trunk.r * 1.5) crown = { x: c.x, y: c.y, z: c.z, r: cr };
  }
  return { trunk, crown };
}

/** A few points that span a model's convex hull (its farthest points in 42 directions). */
export function hullPoints(pts) {
  const dirs = [[0, 1, 0], [0, -1, 0]];
  for (const el of [-60, -30, 0, 30, 60]) {
    for (let a = 0; a < 8; a++) {
      const az = (a / 8) * Math.PI * 2 + el * 0.01, c = Math.cos(el * (Math.PI / 180));
      dirs.push([Math.cos(az) * c, Math.sin(el * (Math.PI / 180)), Math.sin(az) * c]);
    }
  }
  const picked = new Set();
  for (const [dx, dy, dz] of dirs) {
    let bi = -1, bd = -Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      const d = pts[i] * dx + pts[i + 1] * dy + pts[i + 2] * dz;
      if (d > bd) {
        bd = d;
        bi = i;
      }
    }
    if (bi >= 0) picked.add(bi);
  }
  const out = new Float32Array(picked.size * 3);
  let k = 0;
  for (const i of picked) {
    out[k++] = pts[i]; out[k++] = pts[i + 1]; out[k++] = pts[i + 2];
  }
  return out;
}

/** What a scatter's instances collide as: { trunk } or { hull, box }, or null for none (in model units). */
function scatterShape(meshes, e) {
  const parts = partsOf(meshes);
  if (parts.box.isEmpty()) return null;
  const scale = ((e.scale_min ?? 0.8) + Math.max(e.scale_min ?? 0.8, e.scale_max ?? 1.3)) / 2;
  const size = parts.box.getSize(new THREE.Vector3()).multiplyScalar(scale);
  if (size.y < 0.45 && Math.max(size.x, size.z) < 0.9) return null; // grass, flowers, pebbles
  const t = trunkOf(parts, scale);
  if (t) return { trunk: t.trunk };
  if (parts.nLeaf >= parts.nSolid) return null; // leaves without a trunk: bushes, ferns, tufts
  if (size.y < 0.3) return null;
  // Rocks, stumps, logs: the solid part.
  const solidPts = parts.nLeaf ? parts.pts.filter((_, i) => parts.solid[Math.floor(i / 3)]) : parts.pts;
  const hull = hullPoints(solidPts);
  return hull.length >= 12 ? { hull, box: parts.nLeaf ? parts.solidBox : parts.box } : null;
}

/** What a street prop collides as: { trunk } | { capsule } | { box } (model units), or null. */
function propShape(set) {
  const parts = partsOf(set.meshes);
  if (parts.box.isEmpty()) return null;
  const scale = set.spec?.scale ?? 1;
  const size = parts.box.getSize(new THREE.Vector3());
  const c = parts.box.getCenter(new THREE.Vector3());
  if (size.y * scale < 0.25) return null;
  if (TRUNK_PROPS.has(set.kind)) {
    const t = trunkOf(parts, scale);
    if (t) return { trunk: t.trunk };
    // A pole or tree the measurement could not read: a post as wide as its narrow side, at most 0.5 m.
    const r = Math.min(Math.min(size.x, size.z) / 2, 0.25 / scale);
    return { trunk: { x: c.x, y: parts.box.min.y, z: c.z, r, h: size.y } };
  }
  if (set.kind === 'person') return { capsule: { x: c.x, y: parts.box.min.y, z: c.z, r: THREE.MathUtils.clamp(Math.min(size.x, size.z) / 2, 0.2 / scale, 0.35 / scale), h: size.y } };
  return { box: parts.nLeaf && parts.nSolid >= 12 ? parts.solidBox : parts.box };
}

function boxOf(R, box, s, centered = false) {
  if (box.isEmpty()) return null;
  const size = box.getSize(new THREE.Vector3()).multiplyScalar(s), c = box.getCenter(new THREE.Vector3()).multiplyScalar(s);
  const d = R.ColliderDesc.cuboid(Math.max(0.02, size.x / 2), Math.max(0.02, size.y / 2), Math.max(0.02, size.z / 2));
  return centered ? d : d.setTranslation(c.x, c.y, c.z);
}

const cellKey = (ix, iz) => (ix + 32768) * 65536 + (iz + 32768);

function gridOf(list) {
  const grid = new Map();
  for (let i = 0; i < list.length; i++) {
    const key = cellKey(Math.floor(list[i].x / CELL), Math.floor(list[i].z / CELL));
    const cell = grid.get(key);
    if (cell) cell.push(i);
    else grid.set(key, [i]);
  }
  return grid;
}

/** Bounds of `obj` in the frame of `root` without its scale removed (meters), from its meshes' own boxes. */
export function localBox(root, obj) {
  root.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().compose(root.getWorldPosition(new THREE.Vector3()), root.getWorldQuaternion(new THREE.Quaternion()), new THREE.Vector3(1, 1, 1)).invert();
  const box = new THREE.Box3(), b = new THREE.Box3(), M = new THREE.Matrix4();
  obj.traverseVisible((o) => {
    if (!o.isMesh || !o.geometry) return;
    if (o.isSkinnedMesh) {
      if (!o.boundingBox) o.computeBoundingBox();
      b.copy(o.boundingBox).applyMatrix4(M.multiplyMatrices(inv, o.matrixWorld));
    } else {
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      b.copy(o.geometry.boundingBox).applyMatrix4(M.multiplyMatrices(inv, o.matrixWorld));
    }
    if (Number.isFinite(b.min.x + b.max.x + b.min.y + b.max.y + b.min.z + b.max.z)) box.union(b);
  });
  return box;
}

/** Interpolated pose at time t (ms) from timestamped samples; old samples are dropped. */
function samplePose(s, t) {
  if (!s.length) return null;
  while (s.length > 2 && s[1].t <= t) s.shift();
  const a = s[0], b = s[1];
  if (!b || t <= a.t) return a;
  if (t >= b.t) return b;
  const k = (t - a.t) / (b.t - a.t);
  return { p: new THREE.Vector3().lerpVectors(a.p, b.p, k), q: new THREE.Quaternion().slerpQuaternions(a.q, b.q, k) };
}

const round = (n, f) => Math.round(n * f) / f;
