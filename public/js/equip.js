// Held items, client half: the hotbar, the item in the hand (third person: in the hands of any
// humanoid rig by two-bone IK, a rifle's stock in the shoulder, a launcher on it, two-handed
// things in both hands, held the way the body faces and raised toward the aim; first person: a
// viewmodel in front of the camera; other players' items from their pose; a stand-in of its kind
// while an item's own model is not there), primary / secondary use, and the engine primitives
// behind it. Server half: server/equip.js. Shared data: equip-data.js.
//
// Keys: E take (interact.js) · 1-4 hotbar slot · left click primary · right click secondary
// (aim / zoom) · R reload · X drop · Z put away / take out again.
//
// Primitives, on hooks.equip (this object). Built-in items (equip-data.js PRESETS) use only
// these; scripts can call them too. Everything that changes shared state goes through the
// server ('equip' / 'use' messages, validated in server/equip.js).
//   inventory(): [entity | null] x4          the hotbar (objects whose state.held_by is me)
//   held(): entity | null                    the item in hand
//   take(id) / drop(id?) / select(slot | null)
//   onUse(fn(mode, phase, item)): off()      'primary' | 'secondary', 'down' | 'up'; return true to take over
//   aimRay(): { origin, dir }                through the crosshair, from the player's eye
//   muzzle(out?): Vector3                    world position of the held item's front end
//   cast(origin, dir, range): hit | null     physics ray: { point, normal, distance, id, pl, kind, body }
//   hitscan({ range, spread, count, origin?, dir? }): [hit]   rays inside a cone (misses have no id)
//   sweep({ range, arc }): [hit]             what a swing in front reaches (one hit per target)
//   launch({ speed, gravity, lifetime, bounce, fuse, size, color, origin?, dir?, onImpact }): n
//   push(hit, dir, amount)                   impulse on a loose body (this client becomes its authority)
//   explode(point, radius, impulse): [{ id, d }]   pushes loose bodies and the player; returns damageable things in range
//   report(mode, { origin, dir, hits, launch })    the validated use: the server applies the item's on_hit
//   reportImpact(mode, itemId, { n, point, normal, hit, near })
//   reload()
//   recoil(degrees) · aim(on) · zoom(factor)
//   fx.tracer(from, to, color) · fx.flash(at, color, size) · fx.impact(point, normal, color)
//   fx.decal(point, normal, color, radius, entityId?) · fx.blast(point, radius)
//   sound(name, at?, far?)                   synthesized (equip-data.js SOUNDS + 'impact', 'boom', 'empty', 'reload', 'hurt', 'creak', 'crack', 'rumble')
//   health(): { hp, max, dead }              the local player's
//   holdItem(character, entity | null, aim)  shows an item in a Character's hand (avatars.js)

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { rigInfo } from './anims.js';
import { resolveTool, interval, ammoCost, SLOTS, PLAYER_HEALTH, BUILTIN } from './equip-data.js';
import { unitShape, material } from './prefabs.js';
import { partOfCollider } from './destruction.js';
import { breakable } from './destruct-data.js';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const typing = () => ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _d = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _m = new THREE.Matrix4();
const arr = (v) => [Math.round(v.x * 100) / 100, Math.round(v.y * 100) / 100, Math.round(v.z * 100) / 100];
const lookDir = (yaw, pitch, out = new THREE.Vector3()) => out.set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));

export class Equip {
  /**
   * scene, camera, entities, player (player.js), avatars, controls, send(msg), notify(text),
   * me(): this player ({ id, name }) or null, muted(): boolean, sessionId.
   */
  constructor({ scene, camera, entities, player, avatars, controls, send, notify = () => {}, me = () => null, muted = () => false, sessionId = '' }) {
    Object.assign(this, { scene, camera, entities, player, avatars, controls, send, notify, me, muted });
    this.slots = new Array(SLOTS).fill(null); // entity ids
    this.active = -1; // slot in hand
    this.away = false; // Z: put away
    this.key = `world.equip.${sessionId}`;
    this.wantSlot = Number(localStorage.getItem(this.key) ?? -1);
    this.pendingSel = null; // id the server put into the hand before its entity arrived
    this.ammo = new Map(); // item id -> { ammo, reserve, reloadUntil }
    this.lastUse = { primary: 0, secondary: 0 };
    this.down = { primary: false, secondary: false };
    this.listeners = new Set();
    this.aiming = false;
    this.lightOn = false;
    this.zoomTo = 1;
    this.baseFov = camera.fov;
    this.kick = 0; // recoil still to recover (radians)
    this.shotAt = -1e9; // when the item was last used (the arm stays up for a moment)
    this.swingAt = -1e9;
    this.time = 0;
    this.hp = PLAYER_HEALTH;
    this.max = PLAYER_HEALTH;
    this.dead = false;
    this.game = {};
    this.armed = false;
    this.scan = 0;
    this.others = new Map(); // player id -> { it, ia }
    this.holds = new Map(); // Character -> hold record
    this.view = null; // first-person viewmodel record
    this.projectiles = [];
    this.seq = 0;
    this.effects = []; // { t, life, step(k), done() }
    this.decals = [];
    this.downViews = new Map(); // view -> original model quaternion
    this.loadedAt = new WeakMap(); // view -> when its model was first seen loaded (it grows in)
    this.woke = new Map(); // item id -> when its sleeping model was last asked for
    this.spawnPoint = null;
    this.fx = { tracer: (...a) => this.#tracer(...a), flash: (...a) => this.#flash(...a), impact: (...a) => this.#impactFx(...a), decal: (...a) => this.#decal(...a), blast: (...a) => this.#blast(...a) };
    this.#buildHud();
    this.#listen();
    hooks.equip = this;
  }

  // ---- inventory -----------------------------------------------------------------------------

  inventory() {
    return this.slots.map((id) => (id ? this.entities.views.get(id)?.entity ?? null : null));
  }

  /** The item in hand (its entity), or null. */
  held() {
    if (this.away || this.active < 0) return null;
    const id = this.slots[this.active];
    return id ? this.entities.views.get(id)?.entity ?? null : null;
  }

  take(id) {
    this.send({ t: 'equip', do: 'take', id });
    return true;
  }

  drop(id = this.held()?.id) {
    if (id) this.send({ t: 'equip', do: 'drop', id });
  }

  /** Slot 0-3 into the hand, or null: hands free. */
  select(slot) {
    this.away = false;
    this.active = Number.isInteger(slot) && this.slots[slot] ? slot : -1;
    this.wantSlot = this.active;
    localStorage.setItem(this.key, String(this.active));
    this.#selected();
  }

  #selected() {
    this.aim(false);
    this.zoom(1);
    this.lightOn = false;
    this.send({ t: 'equip', do: 'select', id: this.held()?.id ?? null });
    this.#renderHud();
  }

  /** Reads the hotbar from the world: the objects whose state.held_by is this player. */
  #syncInventory() {
    const name = this.me()?.name;
    if (!name) return;
    const next = new Array(SLOTS).fill(null);
    for (const v of this.entities.views.values()) {
      const s = v.entity?.state;
      if (v.kind === 'object' && s?.held_by === name && v.entity.tool && Number.isInteger(s.slot) && s.slot >= 0 && s.slot < SLOTS && !next[s.slot]) next[s.slot] = v.entity.id;
    }
    const before = this.announce ? '' : this.slots.join('|');
    this.announce = false;
    const heldBefore = this.held()?.id ?? null;
    this.slots = next;
    if (this.pendingSel) {
      const i = next.indexOf(this.pendingSel);
      if (i >= 0) {
        this.pendingSel = null;
        this.select(i);
        return;
      }
    }
    if (this.active >= 0 && !next[this.active]) this.active = -1;
    // After a reload of the page: back to the slot that was in hand.
    if (this.active < 0 && this.wantSlot >= 0 && next[this.wantSlot] && !this.restored) {
      this.restored = true;
      this.active = this.wantSlot;
    }
    if (next.join('|') !== before || before === '' && next.some(Boolean) || (this.held()?.id ?? null) !== heldBefore) this.#selected();
  }

  // ---- messages --------------------------------------------------------------------------------

  /** Pose fields main.js adds to the 'pose' message. */
  pose() {
    const e = this.held();
    if (!e) return {};
    const ia = (this.aiming || this.time - this.shotAt < 0.8 ? 1 : 0) | (this.lightOn ? 2 : 0);
    return { it: e.id, ...(ia ? { ia } : {}) };
  }

  /** The 'poses' list (main.js): what the others hold. */
  onPoses(list) {
    for (const p of list) this.others.set(p.id, { it: typeof p.it === 'string' ? p.it : null, ia: p.ia | 0 });
  }

  /** World ops that are ours (returns true when handled): the game settings. */
  applyOp(op) {
    if (op?.kind !== 'game') return false;
    this.game = op.game ?? {};
    return true;
  }

  /** Server messages 'welcome', 'fx', 'ammo', 'hp', 'inv', 'leave'. */
  onMessage(m) {
    switch (m.t) {
      case 'welcome':
        this.game = m.world?.game ?? {};
        this.restored = false;
        this.announce = true; // a new connection: the server hears again what is in hand
        break;
      case 'leave':
        this.others.delete(m.id);
        break;
      case 'inv':
        this.pendingSel = m.sel;
        break;
      case 'ammo': {
        const st = this.#ammoOf(m.item);
        st.ammo = m.ammo;
        st.reserve = m.reserve;
        st.reloadUntil = m.reload ? performance.now() + m.reload * 1000 : 0;
        this.rejected = m.no ?? null;
        if (m.no) this.rejects = (this.rejects ?? 0) + 1;
        this.#renderHud();
        break;
      }
      case 'hp':
        this.#onHp(m);
        break;
      case 'fx':
        this.#onFx(m);
        break;
    }
  }

  #onHp(m) {
    if (m.id !== this.me()?.id) return;
    const before = this.hp;
    this.hp = m.hp;
    this.max = m.max ?? this.max;
    if (m.hp < before) {
      this.sound('hurt');
      this.hurtEl.classList.remove('on');
      void this.hurtEl.offsetWidth;
      this.hurtEl.classList.add('on');
    }
    if (m.dead !== undefined && m.hp <= 0) {
      this.dead = true;
      this.controls.enabled = false;
      this.controls.keys.clear();
      this.deadEl.textContent = `You are down. Back in ${Math.round(m.dead)} s…`;
      this.deadEl.classList.add('on');
    }
    if (m.respawn) {
      this.dead = false;
      this.controls.enabled = true;
      this.deadEl.classList.remove('on');
      const p = m.p ?? this.spawnPoint;
      if (p && this.player.walking) this.player.teleport(p, null);
    }
    this.#renderHud();
  }

  #onFx(m) {
    const mine = m.by === this.me()?.id;
    for (const ev of m.ev ?? []) {
      if (ev.k === 'explode' && !mine) this.#blast(new THREE.Vector3(...ev.p), ev.r);
      else if (ev.k === 'dead') this.#blast(new THREE.Vector3(...ev.p), ev.mode === 'destroy' ? 1.2 : 0.5, ev.mode === 'destroy' ? '#ffd9a0' : '#ffffff', true);
      else if (ev.k === 'warp' && mine) this.player.teleport(ev.p, null);
    }
    if (mine || !m.item) return;
    const cfg = resolveTool(this.entities.views.get(m.item)?.entity);
    const a = cfg?.[m.mode];
    if (!a) return;
    const o = m.o ? new THREE.Vector3(...m.o) : null;
    const hold = this.#holdOf(m.by);
    const from = hold?.muzzle ?? o;
    if (hold) hold.shotAt = this.time;
    if (m.launch && o) {
      this.#spawnProjectile({ ...a, origin: from ?? o, velocity: new THREE.Vector3(...m.launch.v), n: m.launch.n, by: m.by });
      this.sound(a.sound, o);
    } else if (o && !m.impact) {
      this.sound(a.sound, o);
      if (a.type === 'melee') hold && (hold.swingAt = this.time);
      else {
        if (from) this.#flash(from, a.color ?? '#ffd98a', 0.25);
        const d = new THREE.Vector3(...m.d);
        if (!m.hits?.length && from) this.#tracer(from, o.clone().addScaledVector(d, Math.min(a.range ?? 100, 120)), a.color, a.type);
      }
    }
    if (m.impact) {
      const i = this.projectiles.findIndex((p) => p.by === m.by && p.n === m.impact.n);
      if (i >= 0) this.#removeProjectile(i);
    }
    for (const h of m.hits ?? []) {
      const p = new THREE.Vector3(...h.p);
      const n = h.n ? new THREE.Vector3(...h.n) : UP;
      if (from && !m.impact && a.type !== 'melee') this.#tracer(from, p, a.color, a.type);
      this.#hitFx(a, { point: p, normal: n, id: h.id ?? null, kind: h.k ?? null });
    }
  }

  // ---- input ---------------------------------------------------------------------------------

  /** fn(mode, phase, item) for every primary / secondary press and release. Returns an unsubscribe. */
  onUse(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #listen() {
    addEventListener('keydown', (e) => {
      if (typing() || e.repeat || !this.controls.enabled) return;
      const digit = /^Digit([1-4])$/.exec(e.code);
      if (digit) {
        const slot = Number(digit[1]) - 1;
        if (this.slots[slot]) this.select(slot === this.active && !this.away ? null : slot);
      } else if (this.player.busy?.()) return; // driving or piloting: X and Z belong to the vehicle
      else if (e.code === 'KeyX') this.drop();
      else if (e.code === 'KeyZ' && this.active >= 0) {
        this.away = !this.away;
        this.#selected();
      } else if (e.code === 'KeyR' && !this.player.vehicle) this.reload();
    });
    document.addEventListener('mousedown', (e) => {
      if (!document.pointerLockElement || (e.button !== 0 && e.button !== 2)) return;
      this.#press(e.button === 0 ? 'primary' : 'secondary', true);
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button === 0 || e.button === 2) this.#press(e.button === 0 ? 'primary' : 'secondary', false);
    });
    document.addEventListener('contextmenu', (e) => document.pointerLockElement && e.preventDefault());
  }

  /** Can the player use an item right now? Not while driving, riding, sitting, carrying or down. */
  canUse() {
    return !!this.held() && !this.dead && !this.player.busy?.() && !hooks.physics?.holding?.();
  }

  #press(mode, down) {
    if (down && !this.canUse()) return;
    if (!down && !this.down[mode]) return;
    this.down[mode] = down;
    const item = this.held();
    for (const fn of this.listeners) if (fn(mode, down ? 'down' : 'up', item) === true) return;
    const a = item && resolveTool(item)?.[mode];
    if (!a) return;
    if (a.type === 'zoom') {
      this.aim(down);
      this.zoom(down ? a.zoom ?? 1.5 : 1);
    } else if (a.type === 'light') {
      if (down) {
        this.lightOn = !this.lightOn;
        this.sound(a.sound ?? 'click');
      }
    } else if (down) this.#fire(mode);
  }

  // ---- primitives ------------------------------------------------------------------------------

  aimRay() {
    return { origin: this.player.eye(), dir: this.player.forward() };
  }

  /** World position of the front end of the item in hand (the eye when there is none). */
  muzzle(out = new THREE.Vector3()) {
    const rec = this.#myHold();
    return rec?.muzzle ? out.copy(rec.muzzle) : this.player.eye(out);
  }

  /**
   * The first thing a ray hits: { point, normal, distance, id (object or creature), pl (player id),
   * kind ('object', 'creature', 'player', 'terrain', 'building', 'walker', 'traffic'...), body }.
   * Ignores the local player and what they carry. Without physics: the ground only.
   */
  cast(origin, dir, range = 100) {
    const ph = hooks.physics;
    const d = _a.copy(dir).normalize();
    if (ph?.ready && ph.world) {
      const R = ph.RAPIER;
      if (Math.abs(d.x) < 1e-5 && Math.abs(d.z) < 1e-5) d.set(1e-5, Math.sign(d.y) || -1, 1e-5).normalize();
      const hit = ph.world.castRayAndGetNormal(new R.Ray({ x: origin.x, y: origin.y, z: origin.z }, { x: d.x, y: d.y, z: d.z }), range, true, R.QueryFilterFlags.EXCLUDE_SENSORS, ph.shotGroups, ph.charCollider, ph.held?.body ?? undefined); // (through flying debris)
      if (hit) {
        const info = ph.info.get(hit.collider.handle) ?? {};
        const kind = info.kind ?? 'world';
        // Things of other kinds that break (docs/destruction.md): the entity and the part hit.
        const owner = kind === 'object' || kind === 'creature' || kind === 'player' ? null : partOfCollider(info);
        return {
          ...(owner ? { e: owner.e, ...(owner.part ? { part: owner.part } : {}) } : {}),
          point: new THREE.Vector3().copy(origin).addScaledVector(d, hit.timeOfImpact),
          normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
          distance: hit.timeOfImpact,
          id: kind === 'object' ? info.id ?? null : kind === 'creature' ? info.of ?? null : null,
          pl: kind === 'player' ? info.key ?? null : null,
          kind,
          body: hit.collider.parent(),
        };
      }
    }
    // The ground beyond (or without) the physics world.
    const p = new THREE.Vector3();
    const max = Math.min(range, 400);
    for (let s = 0.5; s <= max; s += 0.5 + s * 0.02) {
      p.copy(origin).addScaledVector(d, s);
      if (p.y <= this.entities.ground(p.x, p.z)) return { point: p, normal: UP.clone(), distance: s, id: null, pl: null, kind: 'terrain', body: null };
    }
    return null;
  }

  /** count rays inside a cone of spread degrees around the aim. Every ray is returned: misses have kind null. */
  hitscan({ range = 100, spread = 0, count = 1, origin, dir } = {}) {
    const ray = this.aimRay();
    origin ??= ray.origin;
    dir ??= ray.dir;
    const out = [];
    for (let i = 0; i < count; i++) {
      const d = spreadDir(dir, spread);
      const hit = this.cast(origin, d, range);
      out.push(hit ?? { point: origin.clone().addScaledVector(d, range), normal: null, distance: range, id: null, pl: null, kind: null, body: null });
    }
    return out;
  }

  /** What a swing reaches: rays fanned across arc degrees in front, one hit per target. */
  sweep({ range = 2.4, arc = 80 } = {}) {
    const { origin, dir } = this.aimRay();
    const right = _b.crossVectors(dir, UP).normalize().clone();
    const out = [];
    const seen = new Set();
    for (const [u, v] of [[0, 0], [-0.5, 0], [0.5, 0], [-1, 0], [1, 0], [0, -0.35], [0, 0.35]]) {
      const d = dir.clone().applyAxisAngle(UP, (-u * arc * D2R) / 2).applyAxisAngle(right, (v * arc * D2R) / 2);
      const hit = this.cast(origin, d, range);
      if (!hit) continue;
      const key = hit.id ?? hit.pl ?? `${hit.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(hit);
    }
    return out;
  }

  /** Pushes a loose body where a ray hit it. amount ~ pistol 20, bat 70. This client becomes its authority. */
  push(hit, dir, amount) {
    const body = hit?.body;
    if (!body || !body.isDynamic?.() || !(amount > 0)) return false;
    const ph = hooks.physics;
    const rec = hit.id ? ph?.recs.get(hit.id) : null;
    if (rec?.remote && performance.now() - rec.remote.last < 1500) return false; // someone else is moving it
    const m = Math.max(0.5, body.mass());
    const dv = Math.min(25, (amount * 0.6) / Math.sqrt(m));
    const j = _c.copy(dir).normalize().multiplyScalar(dv * m);
    body.applyImpulseAtPoint({ x: j.x, y: j.y + dv * m * 0.15, z: j.z }, { x: hit.point.x, y: hit.point.y, z: hit.point.z }, true);
    this.#claim(rec);
    return true;
  }

  /** A pickup this client pushed is simulated here for everyone (physics.js streams and saves it). */
  #claim(rec) {
    const ph = hooks.physics;
    if (!rec?.pickup || !rec.body || rec.authority || !ph?.authority) return;
    rec.remote = null;
    rec.authority = true;
    rec.still = 0;
    rec.sentAt = 0;
    ph.authority.add(rec);
  }

  /**
   * A blast at point: loose bodies within radius fly outward (strength impulse at the center),
   * the local player is shoved, and a fireball shows. Returns the damageable objects in range
   * as [{ id, d }] for reportImpact.
   */
  explode(point, radius = 5, impulse = 100) {
    this.#blast(point, radius);
    const ph = hooks.physics;
    if (ph?.ready && impulse > 0) {
      for (const rec of ph.dynamic ?? []) {
        const b = rec.body;
        if (!b || rec === ph.held || (rec.remote && performance.now() - rec.remote.last < 1500)) continue;
        const t = b.translation();
        const d = _a.set(t.x - point.x, t.y - point.y + 0.4, t.z - point.z);
        const dist = d.length();
        if (dist > radius) continue;
        const m = Math.max(0.5, b.mass());
        const dv = Math.min(25, (impulse / Math.sqrt(m)) * (1 - dist / radius));
        d.normalize().multiplyScalar(dv * m);
        b.applyImpulse({ x: d.x, y: d.y + dv * m * 0.35, z: d.z }, true);
        this.#claim(rec);
      }
    }
    const p = this.player;
    if (p.walking && !p.busy?.() && impulse > 0) {
      const d = _a.copy(p.position).add(_b.set(0, 0.9, 0)).sub(point);
      const dist = d.length();
      if (dist < radius) {
        const k = Math.min(12, impulse / 12) * (1 - dist / radius);
        d.normalize();
        p.vel.x += d.x * k;
        p.vel.z += d.z * k;
        p.vy += Math.max(2, d.y * k + 3) * (1 - dist / radius);
        p.grounded = false;
      }
    }
    const near = [];
    for (const v of this.entities.views.values()) {
      // (things that break and move, pickups: only this client knows where they are; destruction.js)
      if (v.kind !== 'object' || v.entity.state?.held_by || !(v.entity.health || (breakable(v.entity) && v.entity.interact?.type === 'pickup'))) continue;
      const dist = v.object.position.distanceTo(point);
      if (dist < radius + 2) near.push({ id: v.entity.id, d: Math.round(Math.max(0, dist - 0.5) * 100) / 100 });
    }
    return near.slice(0, 24);
  }

  /**
   * Fires a flying thing from the item's front along the aim: a ball that falls with gravity
   * (m/s²), bounces while it has a fuse, and calls onImpact({ n, point, normal, hit }) on its
   * first hit (or when the fuse runs out). Returns its number n.
   */
  launch({ speed = 25, gravity = 9.8, lifetime = 5, bounce = 0, fuse = 0, size = 0.1, color = '#ffffff', origin, dir, onImpact = null } = {}) {
    const ray = this.aimRay();
    dir ??= ray.dir;
    // From the eye line, a little ahead (the item's front can be inside a wall the player leans on).
    origin ??= ray.origin.clone().addScaledVector(dir, 0.6);
    const velocity = dir.clone().normalize().multiplyScalar(speed);
    const n = ++this.seq;
    this.#spawnProjectile({ gravity, lifetime, bounce, fuse, size, color, origin, velocity, n, by: this.me()?.id ?? null, mine: true, onImpact });
    return n;
  }

  /** Tells the server about a use of the item in hand; it validates and applies the item's on_hit. */
  report(mode, { origin, dir, hits = [], launch = null } = {}) {
    const item = this.held();
    if (!item) return;
    this.send({
      t: 'use', item: item.id, mode, origin: arr(origin), dir: [dir.x, dir.y, dir.z].map((n) => Math.round(n * 1000) / 1000),
      hits: hits.filter((h) => h.kind).map((h) => ({ p: arr(h.point), ...(h.normal ? { n: arr(h.normal) } : {}), ...(h.id ? { id: h.id } : h.pl ? { pl: h.pl } : { k: h.kind, ...(h.e ? { e: h.e, ...(h.part ? { part: h.part } : {}) } : {}) })})),
      ...(launch ? { launch: { n: launch.n, v: arr(launch.velocity) } } : {}),
    });
  }

  reportImpact(mode, itemId, { n, point, normal, hit, near = [] }) {
    this.send({ t: 'use', item: itemId, mode, impact: { n, p: arr(point), ...(normal ? { nrm: arr(normal) } : {}), ...(hit ? { hit: hit.id ? { id: hit.id } : hit.pl ? { pl: hit.pl } : { k: hit.kind ?? 'world', ...(hit.e ? { e: hit.e, ...(hit.part ? { part: hit.part } : {}) } : {}) } } : {}), near } });
  }

  reload() {
    const item = this.held();
    const cfg = item && resolveTool(item);
    if (!cfg?.ammo) return;
    const st = this.#ammoOf(item.id, cfg);
    if (st.reloadUntil > performance.now() || st.ammo >= cfg.ammo.magazine || st.reserve === 0) return;
    st.reloadUntil = performance.now() + cfg.ammo.reload * 1000;
    this.sound('reload');
    this.send({ t: 'use', item: item.id, reload: true });
    this.#renderHud();
  }

  /** Kicks the view up by degrees; it settles back by itself. */
  recoil(degrees) {
    const r = degrees * D2R;
    this.controls.pitch = Math.min(1.5, this.controls.pitch + r);
    this.controls.yaw += (Math.random() - 0.5) * r * 0.4;
    this.kick += r * 0.6;
  }

  /** Raises the item to the aim pose (others see it too). */
  aim(on) {
    this.aiming = !!on;
  }

  /** Narrows the view: 1 = normal, 2 = twice as close. */
  zoom(factor) {
    this.zoomTo = Math.max(1, factor || 1);
  }

  health() {
    return { hp: this.hp, max: this.max, dead: this.dead };
  }

  // ---- the built-in actions (equip-data.js), made of the primitives above ---------------------

  #ammoOf(id, cfg = null) {
    let st = this.ammo.get(id);
    if (!st) {
      cfg ??= resolveTool(this.entities.views.get(id)?.entity);
      st = { ammo: cfg?.ammo?.magazine ?? 0, reserve: cfg?.ammo?.reserve ?? -1, reloadUntil: 0 };
      this.ammo.set(id, st);
    }
    return st;
  }

  #fire(mode) {
    const item = this.held();
    const cfg = item && resolveTool(item);
    const a = cfg?.[mode];
    if (!a || !this.canUse()) return false;
    const now = performance.now();
    if (now - this.lastUse[mode] < interval(a) * 1000) return false;
    const st = this.#ammoOf(item.id, cfg);
    if (st.reloadUntil > now) return false;
    const cost = ammoCost(cfg, a);
    if (cost && st.ammo < cost) {
      this.lastUse[mode] = now;
      this.sound('empty');
      this.reload();
      return false;
    }
    this.lastUse[mode] = now;
    st.ammo -= cost;
    this.shotAt = this.time;
    const { origin, dir } = this.aimRay();
    const from = this.muzzle();
    this.sound(a.sound, null);
    if (a.recoil) this.recoil(a.recoil);
    if (a.type === 'projectile') {
      const n = this.launch({ ...a, onImpact: (im) => this.#landed(mode, item.id, a, im) });
      this.report(mode, { origin, dir, launch: { n, velocity: this.projectiles.at(-1).vel } });
    } else if (a.type === 'melee') {
      this.swingAt = this.time;
      const hits = this.sweep(a);
      for (const h of hits) this.#hitFx(a, h, dir, true);
      this.report(mode, { origin, dir, hits });
    } else {
      const hits = this.hitscan(a);
      this.#flash(from, a.color ?? '#ffd98a', a.type === 'raycast' ? 0.3 : 0.12);
      for (const h of hits) {
        this.#tracer(from, h.point, a.color, a.type);
        if (h.kind) this.#hitFx(a, h, _d.copy(h.point).sub(origin).normalize().clone(), true);
      }
      if (hits.some((h) => h.id || h.pl)) this.#hitMarker();
      this.report(mode, { origin, dir, hits });
    }
    this.#renderHud();
    return true;
  }

  /** What every client shows where an action hit; with `mine`, also what only the user's physics does. */
  #hitFx(a, hit, dir = null, mine = false) {
    let shown = false;
    for (const fx of a.on_hit ?? []) {
      if (fx.do === 'paint') (this.#decal(hit.point, hit.normal, fx.color ?? a.color ?? '#ff3da5', fx.radius ?? 0.3, hit.id), (shown = true));
      else if (fx.do === 'impulse' && mine && dir) this.push(hit, dir, fx.amount ?? 0);
      else if (fx.do === 'explode' && mine && a.type !== 'projectile') this.explode(hit.point, fx.radius ?? 4, fx.impulse ?? 0);
    }
    if (!shown) this.#impactFx(hit.point, hit.normal, a.type === 'spray' || a.type === 'beam' ? a.color : null);
    if (a.type !== 'beam' && a.type !== 'spray') this.sound('impact', hit.point);
    // What it kicks up off the ground (destruct-marks.js): dirt, sparks and chips, a fading mark.
    if (!shown && a.type !== 'beam' && a.type !== 'spray' && !(a.on_hit ?? []).some((fx) => fx.do === 'explode')) hooks.destruction?.impact?.(hit, a);
  }

  /** One of this player's projectiles landed (or its fuse ran out). */
  #landed(mode, itemId, a, im) {
    let near = [];
    const hit = im.hit ?? { point: im.point, normal: im.normal, kind: 'world' };
    for (const fx of a.on_hit ?? []) {
      if (fx.do === 'explode') near = this.explode(im.point, fx.radius ?? 4, fx.impulse ?? 0);
      else if (fx.do === 'impulse' && im.hit) this.push(im.hit, im.dir, fx.amount ?? 0);
      else if (fx.do === 'paint') this.#decal(im.point, im.normal, fx.color ?? a.color, fx.radius ?? 0.3, hit.id);
    }
    if (!(a.on_hit ?? []).some((fx) => fx.do === 'explode' || fx.do === 'paint')) (this.#impactFx(im.point, im.normal), this.sound('impact', im.point), hooks.destruction?.impact?.(hit, a));
    if (im.hit?.id || im.hit?.pl) this.#hitMarker();
    this.reportImpact(mode, itemId, { n: im.n, point: im.point, normal: im.normal, hit: im.hit, near });
  }

  // ---- projectiles -----------------------------------------------------------------------------

  #spawnProjectile({ gravity = 9.8, lifetime = 5, bounce = 0, fuse = 0, size = 0.1, color = '#ffffff', origin, velocity, n, by, mine = false, onImpact = null }) {
    const mesh = this.#fxMesh('ball', color);
    mesh.scale.setScalar(Math.max(0.03, size));
    mesh.position.copy(origin);
    this.projectiles.push({ n, by, mine, mesh, pos: origin.clone(), vel: velocity.clone(), gravity, lifetime, bounce, fuse, age: 0, onImpact, rest: false });
    if (this.projectiles.length > 80) this.#removeProjectile(0);
  }

  #removeProjectile(i) {
    const p = this.projectiles[i];
    this.projectiles.splice(i, 1);
    this.#fxDone(p.mesh);
  }

  #stepProjectiles(dt) {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.age += dt;
      let done = null;
      if (!p.rest) {
        p.vel.y -= p.gravity * dt;
        const speed = p.vel.length();
        const step = speed * dt;
        const dir = _d.copy(p.vel).divideScalar(speed || 1);
        const hit = step > 1e-5 ? this.cast(p.pos, dir, step + 0.02) : null;
        if (hit && (hit.pl !== this.me()?.id || !p.mine)) {
          if (p.fuse > 0) {
            // Bounces until the fuse runs out.
            p.pos.copy(hit.point).addScaledVector(hit.normal, 0.03);
            p.vel.reflect(hit.normal).multiplyScalar(p.bounce);
            if (p.vel.length() < 0.8) (p.rest = true), p.vel.set(0, 0, 0);
          } else done = { n: p.n, point: hit.point, normal: hit.normal, hit, dir: dir.clone() };
        } else p.pos.addScaledVector(p.vel, dt);
      }
      p.mesh.position.copy(p.pos);
      if (!done && p.fuse > 0 && p.age >= p.fuse) done = { n: p.n, point: p.pos.clone(), normal: UP.clone(), hit: null, dir: UP.clone() };
      if (done) {
        const cb = p.mine ? p.onImpact : null;
        // Someone else's: it waits here for their client's word (the 'fx' impact), briefly.
        if (p.mine) this.#removeProjectile(i);
        else (p.rest = true), (p.lifetime = Math.min(p.lifetime, p.age + 1)), (p.fuse = 0);
        cb?.(done);
      } else if (p.age >= p.lifetime) this.#removeProjectile(i);
    }
  }

  // ---- effects ---------------------------------------------------------------------------------

  #effect(life, step, done) {
    this.effects.push({ t: 0, life, step, done });
  }

  /**
   * A mesh for a short effect, from a pool: 'glow' (additive sphere: flashes, fireballs), 'beam'
   * (additive box: tracers), 'ball' (a projectile). Used again and never disposed: WebGPU frees a
   * shader pipeline with the last thing that drew with it, so one material per shot or blast had
   * its pipeline made again every time (a long frame and a GPU stall each).
   */
  #fxMesh(kind, color, opacity = 1) {
    const pool = (this.fxPool ??= { glow: [], beam: [], ball: [] })[kind];
    let m = pool.pop();
    if (!m) {
      const mat = kind === 'ball' ? new THREE.MeshBasicMaterial() : new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
      m = new THREE.Mesh(kind === 'beam' ? boxGeo() : sphereGeo(), mat);
      m.userData.fx = kind;
    }
    m.material.color.set(color);
    m.material.opacity = opacity;
    m.position.set(0, 0, 0);
    m.quaternion.identity();
    m.scale.setScalar(1);
    m.frustumCulled = true;
    this.scene.add(m);
    return m;
  }

  #fxDone(m) {
    this.scene.remove(m);
    const pool = this.fxPool[m.userData.fx];
    if (pool.length < 48) pool.push(m);
    else m.material.dispose();
  }

  #tracer(from, to, color = '#ffd98a', type = 'raycast') {
    const len = from.distanceTo(to);
    if (len < 0.05) return;
    const w = type === 'beam' ? 0.035 : type === 'spray' ? 0.05 : 0.02;
    const m = this.#fxMesh('beam', color ?? '#ffd98a', 0.9), mat = m.material;
    m.position.copy(from).lerp(to, 0.5);
    m.lookAt(to);
    m.scale.set(w, w, len);
    m.frustumCulled = false;
    this.#effect(type === 'raycast' ? 0.09 : 0.07, (k) => (mat.opacity = 0.9 * (1 - k)), () => this.#fxDone(m));
  }

  #flash(at, color = '#ffd98a', size = 0.3) {
    const m = this.#fxMesh('glow', color, 1), mat = m.material;
    m.position.copy(at);
    m.scale.setScalar(size);
    this.#effect(0.06, (k) => (mat.opacity = 1 - k), () => this.#fxDone(m));
  }

  #impactFx(point, normal = UP, color = null) {
    const m = this.#fxMesh('glow', color ?? '#ffe9c4', 1), mat = m.material;
    m.position.copy(point).addScaledVector(normal ?? UP, 0.03);
    this.#effect(0.18, (k) => (m.scale.setScalar(0.08 + 0.3 * k), (mat.opacity = 1 - k)), () => this.#fxDone(m));
  }

  #decal(point, normal = UP, color = '#ff3da5', radius = 0.3, entityId = null) {
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.92, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 });
    const m = new THREE.Mesh(discGeo(), mat);
    m.position.copy(point).addScaledVector(normal ?? UP, 0.012);
    m.quaternion.setFromUnitVectors(_a.set(0, 0, 1), _b.copy(normal ?? UP).normalize());
    m.scale.setScalar(radius * (0.8 + Math.random() * 0.4));
    this.scene.add(m);
    const view = entityId ? this.entities.views.get(entityId) : null;
    if (view?.kind === 'object') view.object.attach(m); // it moves (and goes) with what it is on
    this.decals.push(m);
    if (this.decals.length > 150) {
      const old = this.decals.shift();
      old.removeFromParent();
      old.material.dispose();
    }
  }

  #blast(point, radius = 4, color = '#ffb347', quiet = false) {
    const m = this.#fxMesh('glow', color, 0.95), mat = m.material;
    m.position.copy(point);
    this.#effect(0.45, (k) => (m.scale.setScalar(radius * 2 * (0.15 + 0.85 * (1 - (1 - k) ** 3))), (mat.opacity = 0.95 * (1 - k) ** 2)), () => this.#fxDone(m));
    if (!quiet) this.sound('boom', point);
  }

  #hitMarker() {
    const el = document.getElementById('crosshair');
    if (!el) return;
    el.classList.add('hit');
    clearTimeout(this.hitTimer);
    this.hitTimer = setTimeout(() => el.classList.remove('hit'), 120);
  }

  // ---- sound (synthesized; follows the voice mute) --------------------------------------------

  /**
   * name: equip-data.js SOUNDS, or 'impact', 'boom', 'empty', 'reload', 'hurt', 'creak', 'crack', 'rumble'
   * (buildings coming down). at: where (quieter far away); far: meters at which it is half as loud (big things carry).
   */
  sound(name, at = null, far = 14) {
    if (!name || name === 'none' || this.muted()) return;
    let gain = 1;
    if (at) {
      const d = at.distanceTo(this.camera.position);
      if (d > Math.max(250, far * 12)) return;
      gain = 1 / (1 + (d / far) ** 2);
    }
    try {
      this.audio ??= new (window.AudioContext || window.webkitAudioContext)();
      const ac = this.audio;
      if (ac.state === 'suspended') ac.resume();
      const t = ac.currentTime;
      const out = ac.createGain();
      out.gain.value = 0.5 * gain;
      out.connect(ac.destination);
      const noise = (dur, freq, vol, type = 'lowpass') => {
        const src = ac.createBufferSource();
        src.buffer = (this.noiseBuf ??= noiseBuffer(ac));
        const f = ac.createBiquadFilter();
        f.type = type;
        f.frequency.setValueAtTime(freq, t);
        f.frequency.exponentialRampToValueAtTime(Math.max(60, freq * 0.25), t + dur);
        const g = ac.createGain();
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
        src.connect(f).connect(g).connect(out);
        src.start(t, Math.random() * 0.5, dur + 0.02);
      };
      const tone = (f0, f1, dur, vol, type = 'sine') => {
        const o = ac.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f0, t);
        o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
        const g = ac.createGain();
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
        o.connect(g).connect(out);
        o.start(t);
        o.stop(t + dur + 0.02);
      };
      switch (name) {
        case 'shot': noise(0.16, 3800, 1); tone(190, 50, 0.12, 0.8); break;
        case 'rifle': noise(0.2, 5200, 1); tone(150, 40, 0.14, 0.9); break;
        case 'shotgun': noise(0.38, 2600, 1.2); tone(110, 30, 0.25, 1); break;
        case 'laser': tone(1400, 500, 0.09, 0.25, 'sawtooth'); break;
        case 'whoosh': noise(0.6, 900, 0.8, 'bandpass'); tone(90, 40, 0.4, 0.5); break;
        case 'throw': case 'swing': noise(0.18, 1400, 0.35, 'bandpass'); break;
        case 'bow': tone(320, 110, 0.14, 0.5, 'triangle'); noise(0.08, 2500, 0.2); break;
        case 'pop': tone(520, 160, 0.07, 0.5, 'square'); break;
        case 'spray': noise(0.09, 5000, 0.18, 'highpass'); break;
        case 'magic': tone(500, 1500, 0.28, 0.35, 'triangle'); tone(750, 2200, 0.28, 0.2); break;
        case 'click': case 'empty': tone(1900, 900, 0.03, 0.3, 'square'); break;
        case 'reload': tone(900, 500, 0.05, 0.3, 'square'); noise(0.1, 2000, 0.2); break;
        case 'impact': noise(0.06, 2600, 0.3, 'bandpass'); break;
        case 'boom': noise(0.9, 900, 1.6); tone(80, 24, 0.7, 1.4); break;
        case 'hurt': tone(220, 110, 0.18, 0.5, 'sawtooth'); break;
        case 'creak': tone(62, 38, 1.5, 0.55, 'sawtooth'); tone(93, 70, 1.1, 0.25, 'triangle'); noise(1.3, 420, 0.35, 'bandpass'); break;
        case 'crack': noise(0.32, 3400, 1.3); tone(170, 38, 0.35, 0.7); break;
        case 'rumble': noise(2.6, 260, 1.7); tone(46, 22, 2.4, 1.3); noise(1.2, 900, 0.6); break;
      }
    } catch {
      /* no audio: play on silently */
    }
  }

  // ---- the item in a hand ----------------------------------------------------------------------

  #holdOf(playerId) {
    const a = this.avatars.map?.get(playerId);
    return a ? this.holds.get(a.character) ?? null : null;
  }

  #myHold() {
    return this.player.walking && this.player.mode === 'third' ? this.holds.get(this.player.body) ?? null : this.view;
  }

  /**
   * Whether the item's own model can be held: part-built ones always, library models once loaded
   * and grown in (entities.js scales them up over 0.6 s). A model asleep far away (worlds with
   * very many models load by distance) is asked for, now and then.
   */
  #ready(entity, view) {
    if (!view?.model) return false;
    if (!entity.asset && !entity.character) return true;
    if (!view.size) {
      const L = view.lazy;
      if (L?.state === 'dormant' && L.wake && this.time - (this.woke.get(entity.id) ?? -1e9) > 10) {
        this.woke.set(entity.id, this.time);
        L.wake();
      }
      return false;
    }
    let at = this.loadedAt.get(view);
    if (at === undefined) this.loadedAt.set(view, (at = this.time));
    return this.time - at > 0.8;
  }

  /**
   * The model of an item, ready to hold: its grip at the holder's origin, its front along +Z.
   * Until its own model is there (or when it cannot load) a stand-in of its kind is held: the
   * built-in model of its preset (equip-data.js BUILTIN). rec.real says which.
   */
  #holder(entity) {
    const view = this.entities.views.get(entity.id);
    if (!view) return null;
    const cfg = resolveTool(entity) ?? { hold: 'carry' };
    let real = this.#ready(entity, view);
    let model = null, s = 1, fit = cfg, scaled = null, pts = [];
    if (real) {
      model = view.model.clone(true);
      model.traverse((o) => {
        o.visible = true;
        if (o.isLight) o.intensity = 0;
      });
      s = entity.scale ?? 1;
      scaled = new THREE.Group().add(model);
      scaled.scale.setScalar(s);
      pts = samplePoints(scaled);
      const size = pts.length ? new THREE.Box3().setFromPoints(pts).getSize(_a) : null;
      if (!size || Math.max(size.x, size.y, size.z) < 0.02) real = false;
    }
    if (!real) {
      const b = standIn(cfg);
      model = partsModel(b.parts);
      s = 1;
      fit = { ...cfg, grip: b.grip, aim_axis: b.aim_axis, grip_rotation: null };
      scaled = new THREE.Group().add(model);
      pts = samplePoints(scaled);
    }
    const box = new THREE.Box3().setFromPoints(pts);
    const size = box.getSize(new THREE.Vector3());
    const center = pts.reduce((c, p) => c.add(p), new THREE.Vector3()).divideScalar(pts.length);
    const { axis, grip } = estimateGrip(pts, box, size, center, fit, s);
    const pivot = new THREE.Group();
    if (Math.abs(axis.y) > 0.5) pivot.quaternion.setFromUnitVectors(axis, _a.set(0, 0, 1));
    else pivot.quaternion.setFromAxisAngle(UP, -Math.atan2(axis.x, axis.z));
    if (fit.grip_rotation) pivot.quaternion.premultiply(_q.setFromEuler(new THREE.Euler(fit.grip_rotation[0] * D2R, fit.grip_rotation[1] * D2R, fit.grip_rotation[2] * D2R)));
    pivot.position.copy(grip).applyQuaternion(pivot.quaternion).negate();
    pivot.add(scaled);
    const root = new THREE.Group();
    root.add(pivot);
    root.traverse((o) => {
      if (o.isMesh) o.castShadow = true;
      o.raycast = () => {};
    });
    // Its shape in the holder's frame: how far the front and back ends are from the grip, how
    // wide and tall it is, where its tube or stock runs.
    const shape = shapeOf(pts.map((p) => p.sub(grip).applyQuaternion(pivot.quaternion)));
    // The spotlight of a 'light' action.
    const la = [cfg.primary, cfg.secondary].find((a) => a?.type === 'light');
    let light = null;
    if (la) {
      const L = la.light ?? {};
      light = new THREE.SpotLight(L.color ?? '#fff3d6', 0, L.distance ?? 45, (L.angle ?? 28) * D2R, 0.5, 1.2);
      light.userData.full = (L.intensity ?? 60) * 20;
      light.position.set(0, 0, shape.front);
      light.target.position.set(0, 0, shape.front + 5);
      root.add(light, light.target);
    }
    return { root, ...shape, style: styleOf(cfg.hold, shape), cfg, light, real, key: holderKey(entity), id: entity.id };
  }

  /** A hold record to build again: another item, a changed look, or its own model has arrived. */
  #stale(rec, entity, view) {
    return rec.key !== (entity && view ? holderKey(entity) : null) || (!rec.real && this.#ready(entity, view));
  }

  /**
   * Shows `entity` in the hands of a Character (avatars.js) and poses its arms to hold it, toward
   * `aim` ({ dir, raised, lightOn, swingAt, shotAt }) when raised; entity null takes it away. Lowered,
   * it is held the way the body faces, whatever the camera looks at. Call every frame after the
   * character's own update. Returns the hold record ({ muzzle }) or null.
   */
  holdItem(character, entity, aim = null) {
    let rec = this.holds.get(character);
    const view = entity ? this.entities.views.get(entity.id) : null;
    if (rec && this.#stale(rec, entity, view)) {
      rec.root.removeFromParent();
      rec.light?.dispose();
      this.holds.delete(character);
      rec = null;
    }
    if (!entity || !view || !character.root.visible) {
      if (rec) rec.root.visible = false;
      return null;
    }
    if (!rec) {
      rec = this.#holder(entity);
      if (!rec) return null;
      rec.shotAt = -1e9;
      rec.swingAt = -1e9;
      rec.muzzle = new THREE.Vector3();
      this.scene.add(rec.root);
      this.holds.set(character, rec);
    }
    const shotAt = Math.max(rec.shotAt, aim?.shotAt ?? -1e9);
    // (a flashlight that is on points where its holder looks)
    const raised = !!aim?.raised || this.time - shotAt < 0.8 || (!!aim?.lightOn && rec.style === 'pistol');
    const facing = bodyForward(character, new THREE.Vector3());
    const out = holdBody(character, rec, facing, aim?.dir ?? facing, raised, this.time - Math.max(rec.swingAt, aim?.swingAt ?? -1e9), this.time - shotAt);
    rec.root.visible = !out.hidden;
    rec.root.position.copy(out.at);
    orient(rec.root, out.dir, out.up);
    rec.root.updateMatrixWorld(true);
    rec.muzzle.copy(out.at).addScaledVector(out.dir, rec.front);
    if (rec.light) rec.light.intensity = aim?.lightOn ? rec.light.userData.full : 0;
    return rec;
  }

  /** First person (and fly): the item in front of the camera. */
  #viewmodel(entity, dt) {
    const view = entity ? this.entities.views.get(entity.id) : null;
    if (this.view && this.#stale(this.view, entity, view)) {
      this.view.root.removeFromParent();
      this.view.light?.dispose();
      this.view = null;
    }
    if (!entity || !view) return;
    if (!this.view) {
      this.view = this.#holder(entity);
      if (!this.view) return;
      this.view.muzzle = new THREE.Vector3();
      this.scene.add(this.view.root);
    }
    const rec = this.view;
    const cam = this.camera;
    cam.updateMatrixWorld(true);
    const fwd = cam.getWorldDirection(_a).clone();
    const right = _b.setFromMatrixColumn(cam.matrixWorld, 0).clone();
    const up = _c.setFromMatrixColumn(cam.matrixWorld, 1).clone();
    const style = rec.style;
    const melee = style === 'melee' || style === 'melee2';
    const aimK = (this.aimK = (this.aimK ?? 0) + ((this.aiming ? 1 : 0) - (this.aimK ?? 0)) * (1 - Math.exp(-dt * 14)));
    const kickBack = Math.max(0, 1 - (this.time - this.shotAt) / 0.12) * 0.05;
    // Right of and below the eye; a launcher lies on the shoulder, a bow is in the left hand.
    const [side0, drop0, ahead = 0.5] = VIEW_SPOT[style] ?? VIEW_SPOT.rifle;
    const side = side0 * (1 - aimK * (style === 'shoulder' ? 0.25 : 0.7));
    const drop = drop0 * (1 - aimK * 0.2);
    // The camera's near plane is at 0.3 m: the whole item stays beyond it (a rifle's stock
    // reaches back from the grip), so nothing is cut open in front of the eye.
    rec.root.position.copy(cam.position).addScaledVector(fwd, Math.max(ahead, rec.back + 0.4) - kickBack).addScaledVector(right, side).addScaledVector(up, -drop);
    let item = fwd;
    if (melee) {
      const sw = swing(this.time - this.swingAt);
      item = fwd.clone().applyAxisAngle(right, (55 - 95 * sw) * D2R).applyAxisAngle(up, (10 - 30 * sw) * D2R);
    } else if (kickBack) item = fwd.clone().applyAxisAngle(right, kickBack * 3);
    // A long item points a little inward, so its side shows rather than its back end.
    if (style === 'shoulder' || style === 'rifle') item = item.clone().applyAxisAngle(up, (style === 'shoulder' ? 4 : 3) * (1 - aimK) * D2R);
    orient(rec.root, item, up);
    rec.root.visible = !(style === 'throw' && this.time - this.shotAt < THROWN);
    rec.root.updateMatrixWorld(true);
    rec.muzzle.copy(rec.root.position).addScaledVector(item, rec.front);
    if (rec.light) rec.light.intensity = this.lightOn ? rec.light.userData.full : 0;
  }

  // ---- per frame -------------------------------------------------------------------------------

  /** main.js calls this after player, avatars, entities, physics and interact have updated. */
  update(dt) {
    this.time += dt;
    this.#syncInventory();
    const p = this.player;
    const item = this.held();
    const usable = this.canUse();
    if (p.walking && !this.spawnPoint && p.grounded) this.spawnPoint = p.position.toArray();

    // Held buttons: automatic fire, beams and sprays.
    for (const mode of ['primary', 'secondary']) {
      if (!this.down[mode]) continue;
      const a = item && resolveTool(item)?.[mode];
      if (!usable || !a) this.down[mode] = false;
      else if (a.auto || a.type === 'beam' || a.type === 'spray') this.#fire(mode);
    }
    if (!usable && (this.aiming || this.zoomTo !== 1)) (this.aim(false), this.zoom(1));

    // Recoil settles; zoom eases.
    if (this.kick > 1e-4) {
      const back = this.kick * (1 - Math.exp(-dt * 7));
      this.kick -= back;
      this.controls.pitch -= back;
    }
    const fov = this.baseFov / this.zoomTo;
    if (Math.abs(this.camera.fov - fov) > 0.01) {
      this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-dt * 16));
      this.camera.updateProjectionMatrix();
    }

    // Held items are in nobody's way: hidden, their colliders off.
    this.scan -= dt;
    const fullScan = this.scan <= 0;
    if (fullScan) this.scan = 0.5;
    let armed = false;
    const ph = hooks.physics;
    for (const v of this.entities.views.values()) {
      if (v.kind !== 'object') continue;
      const e = v.entity;
      if (e.tool || e.health) armed = true;
      const heldNow = !!e.state?.held_by;
      if (heldNow || v.equipHidden) {
        v.object.visible = !heldNow;
        v.equipHidden = heldNow;
        const rec = ph?.recs?.get(e.id);
        for (const c of rec?.bodyColliders ?? []) if (c.isEnabled() === heldNow) c.setEnabled(!heldNow);
        if (heldNow && rec?.body && !rec.body.isSleeping()) rec.body.sleep();
      }
      // Down (0 health): tipped over.
      const isDown = !!e.state?.down;
      if (isDown !== this.downViews.has(v)) {
        if (isDown) {
          this.downViews.set(v, v.model.quaternion.clone());
          v.model.quaternion.multiply(_q.setFromAxisAngle(_a.set(1, 0, 0), -Math.PI / 2));
          v.model.position.y += 0.15;
        } else {
          v.model.quaternion.copy(this.downViews.get(v));
          v.model.position.y -= 0.15;
          this.downViews.delete(v);
        }
      }
    }
    if (fullScan) for (const v of this.downViews.keys()) if (this.entities.views.get(v.entity.id) !== v) this.downViews.delete(v);
    if (armed !== this.armed) (this.armed = armed), this.#renderHud();

    // The item in my hand: on the body in third person, in front of the camera otherwise.
    const third = p.walking && p.mode === 'third';
    const shown = item && !p.busy?.() ? item : null;
    if (third && shown) {
      const busyAiming = this.aiming || this.time - this.shotAt < 0.8;
      if (busyAiming && !p.seat) {
        // The body turns to where it aims.
        p.heading = this.controls.yaw + Math.PI;
        p.body.root.rotation.y = p.heading;
      }
      this.holdItem(p.body, shown, { dir: p.forward(), raised: busyAiming, lightOn: this.lightOn, swingAt: this.swingAt, shotAt: this.shotAt });
    } else this.holdItem(p.body, null);
    this.#viewmodel(third ? null : shown, dt);

    // The others' items, from their poses.
    for (const [id, a] of this.avatars.map ?? []) {
      const o = this.others.get(id);
      const e = o?.it && a.mode !== 'fly' && !a.vehicle ? this.entities.views.get(o.it)?.entity : null;
      this.holdItem(a.character, e?.tool ? e : null, e ? { dir: lookDir(a.yaw, a.pitch), raised: !!(o.ia & 1), lightOn: !!(o.ia & 2) } : null);
    }
    for (const [ch, rec] of this.holds) if (!ch.root.parent) (rec.root.removeFromParent(), this.holds.delete(ch));

    this.#stepProjectiles(dt);
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const f = this.effects[i];
      f.t += dt;
      const k = Math.min(1, f.t / f.life);
      f.step(k);
      if (k >= 1) (this.effects.splice(i, 1), f.done?.());
    }
    if (item && this.#ammoOf(item.id).reloadUntil && performance.now() >= this.#ammoOf(item.id).reloadUntil) this.#renderHud();
  }

  // ---- HUD ---------------------------------------------------------------------------------------

  #buildHud() {
    const css = document.createElement('style');
    css.textContent = `
      #equip-bar { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); display: none; gap: 6px; z-index: 6; pointer-events: none; font: 12px system-ui, sans-serif; }
      #equip-bar.on { display: flex; }
      #equip-bar .slot { min-width: 74px; height: 44px; padding: 4px 8px; border-radius: 8px; background: rgba(8,12,28,0.55); border: 1px solid rgba(255,255,255,0.14); color: #c9d4ea; display: flex; flex-direction: column; justify-content: space-between; }
      #equip-bar .slot.sel { border-color: #7fefff; background: rgba(20,40,60,0.75); color: #fff; }
      #equip-bar .slot.empty { opacity: 0.4; }
      #equip-bar .slot b { font-weight: 600; opacity: 0.6; margin-right: 5px; }
      #equip-bar .slot small { font-size: 11px; opacity: 0.85; }
      #equip-hp { position: fixed; left: 18px; bottom: 18px; width: 180px; height: 12px; border-radius: 6px; background: rgba(8,12,28,0.6); border: 1px solid rgba(255,255,255,0.18); overflow: hidden; display: none; z-index: 6; pointer-events: none; }
      #equip-hp.on { display: block; }
      #equip-hp i { display: block; height: 100%; background: linear-gradient(90deg, #ff5d5d, #ffb35d); transition: width 0.15s; }
      #equip-hurt { position: fixed; inset: 0; pointer-events: none; z-index: 5; box-shadow: inset 0 0 120px rgba(255,30,30,0.7); opacity: 0; }
      #equip-hurt.on { animation: equip-hurt 0.5s ease-out; }
      @keyframes equip-hurt { from { opacity: 1; } to { opacity: 0; } }
      #equip-dead { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(40,0,0,0.45); color: #fff; font: 600 26px system-ui, sans-serif; z-index: 7; pointer-events: none; }
      #equip-dead.on { display: flex; }
      #crosshair.hit { box-shadow: 0 0 0 3px rgba(255,80,80,0.9); }
    `;
    document.head.append(css);
    const make = (id) => Object.assign(document.createElement('div'), { id });
    this.barEl = make('equip-bar');
    this.hpEl = make('equip-hp');
    this.hpFill = document.createElement('i');
    this.hpEl.append(this.hpFill);
    this.hurtEl = make('equip-hurt');
    this.deadEl = make('equip-dead');
    document.body.append(this.barEl, this.hpEl, this.hurtEl, this.deadEl);
  }

  #renderHud() {
    const inv = this.inventory();
    this.barEl.classList.toggle('on', inv.some(Boolean));
    this.barEl.replaceChildren(...inv.map((e, i) => {
      const el = document.createElement('div');
      el.className = `slot${e ? '' : ' empty'}${i === this.active && !this.away && e ? ' sel' : ''}`;
      const name = document.createElement('span');
      const key = document.createElement('b');
      key.textContent = String(i + 1);
      name.append(key, e ? (e.name ?? e.id).slice(0, 14) : '');
      const info = document.createElement('small');
      const cfg = e && resolveTool(e);
      if (cfg?.ammo) {
        const st = this.#ammoOf(e.id, cfg);
        info.textContent = st.reloadUntil > performance.now() ? 'reloading…' : `${st.ammo} / ${st.reserve < 0 ? '∞' : st.reserve}`;
      }
      el.append(name, info);
      return el;
    }));
    // The health bar shows once the world has weapons or damageable things, or after a hit.
    this.hpEl.classList.toggle('on', this.armed || this.hp < this.max);
    this.hpFill.style.width = `${Math.max(0, Math.min(100, (this.hp / this.max) * 100))}%`;
  }
}

// ---- helpers ---------------------------------------------------------------------------------------

let _sphere = null, _box = null, _disc = null;
const sphereGeo = () => (_sphere ??= new THREE.SphereGeometry(0.5, 12, 8));
const boxGeo = () => (_box ??= new THREE.BoxGeometry(1, 1, 1));
const discGeo = () => (_disc ??= new THREE.CircleGeometry(1, 14));

function noiseBuffer(ac) {
  const buf = ac.createBuffer(1, ac.sampleRate * 1.5, ac.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

/** A direction within `degrees` of dir (uniform over the cone's disc). */
function spreadDir(dir, degrees) {
  const d = dir.clone().normalize();
  if (!(degrees > 0)) return d;
  const side = new THREE.Vector3().crossVectors(d, Math.abs(d.y) > 0.95 ? new THREE.Vector3(1, 0, 0) : UP).normalize();
  const up = new THREE.Vector3().crossVectors(side, d);
  const r = Math.tan(degrees * D2R) * Math.sqrt(Math.random());
  const t = Math.random() * Math.PI * 2;
  return d.addScaledVector(side, Math.cos(t) * r).addScaledVector(up, Math.sin(t) * r).normalize();
}

/** Rebuilt when the item's look or grip changes. */
const holderKey = (e) => `${e.id}|${JSON.stringify([e.asset, e.height, e.scale, e.parts?.length, e.prefab, e.tool?.preset, e.tool?.hold, e.tool?.grip, e.tool?.aim_axis, e.tool?.grip_rotation, e.tool?.primary?.type, e.tool?.secondary?.type])}`;

/** Sampled vertices of a model, in the frame of `root` (its own scale included). */
function samplePoints(root) {
  root.updateMatrixWorld(true);
  const pts = [];
  root.traverse((o) => {
    const pos = o.isMesh && o.geometry?.attributes?.position;
    if (!pos) return;
    const stepBy = Math.max(1, Math.floor(pos.count / 400));
    for (let i = 0; i < pos.count; i += stepBy) pts.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld));
  });
  return pts;
}

const CARRIED = { parts: [{ shape: 'box', size: [0.2, 0.16, 0.2], position: [0, 0.08, 0], color: '#8a7a62' }], grip: [0, 0.08, 0], aim_axis: '+z' };
const STAND_IN = { pistol: 'pistol', rifle: 'rifle', shoulder: 'rocket_launcher', melee: 'bat', throw: 'grenade' };

/** What is held while an item's own model is not there: the built-in model of its preset or hold. */
const standIn = (cfg) => BUILTIN[cfg.preset] ?? BUILTIN[STAND_IN[cfg.hold]] ?? CARRIED;

/** A model from parts (the create_object part format), as entities.js builds them. */
function partsModel(parts) {
  const group = new THREE.Group();
  for (const p of parts) {
    const m = new THREE.Mesh(unitShape(p.shape), material({ color: p.color, emissive: p.emissive ?? null, emissiveIntensity: p.emissive_intensity ?? 1, roughness: p.roughness ?? 0.8, metalness: p.metalness ?? 0, opacity: p.opacity ?? 1 }));
    m.scale.set(...p.size.map((v) => Math.max(0.01, v)));
    m.position.set(...p.position);
    if (p.rotation) m.rotation.set(p.rotation[0] * D2R, p.rotation[1] * D2R, p.rotation[2] * D2R);
    group.add(m);
  }
  return group;
}

/**
 * An item's measures from its points in the holder's frame (grip at the origin, front +Z, up +Y):
 * front and back (from the grip), length, width, height, axisY (where the bulk runs: a
 * launcher's tube), rearY (the end of a stock), radius (of a tube).
 */
function shapeOf(local) {
  let front = 0, back = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, ySum = 0;
  for (const p of local) {
    front = Math.max(front, p.z);
    back = Math.max(back, -p.z);
    x0 = Math.min(x0, p.x), x1 = Math.max(x1, p.x), y0 = Math.min(y0, p.y), y1 = Math.max(y1, p.y);
    ySum += p.y;
  }
  const rear = local.filter((p) => p.z < -back * 0.6);
  const width = x1 - x0, height = y1 - y0;
  return {
    front, back, length: front + back, width, height,
    axisY: ySum / local.length,
    rearY: rear.length ? rear.reduce((s, p) => s + p.y, 0) / rear.length : 0,
    radius: THREE.MathUtils.clamp(Math.min(width, height) / 2, 0.02, 0.15),
  };
}

/** How it is held, from the hold and the shape: a tall thin "rifle" is a bow, a long melee weapon takes both hands. */
function styleOf(hold, s) {
  if (hold === 'rifle' && s.height > Math.max(0.4, s.length * 1.4)) return 'bow';
  if (hold === 'melee' && s.length > 0.8) return 'melee2';
  return VIEW_SPOT[hold] ? hold : 'carry';
}

const AXES = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };

/**
 * Where the hand goes and which way the item points, in the item's own (scaled) frame.
 * Given (tool.grip, tool.aim_axis) or estimated from the shape: the long side is the barrel or
 * blade. Guns: the handle hangs below the rear, so the grip is where the low points are and the
 * barrel points away from it. Swords, bats and the rest: the hand takes the end farther from the
 * middle of the mass.
 */
function estimateGrip(pts, box, size, center, cfg, scale) {
  const dims = ['x', 'y', 'z'];
  let axis = cfg.aim_axis && AXES[cfg.aim_axis] ? new THREE.Vector3(...AXES[cfg.aim_axis]) : null;
  const gun = cfg.hold === 'pistol' || cfg.hold === 'rifle' || cfg.hold === 'shoulder';
  const long = axis ? dims[[0, 1, 2].find((i) => Math.abs(axis.getComponent(i)) > 0.5)] : dims.reduce((a, b) => (size[b] > size[a] ? b : a));
  const mid = box.getCenter(new THREE.Vector3());
  let lowAlong = null;
  if (gun && long !== 'y') {
    // Mean position along the barrel of the lowest third of the points: the handle.
    const cut = box.min.y + size.y * 0.33;
    const low = pts.filter((p) => p.y <= cut);
    if (low.length) lowAlong = low.reduce((s, p) => s + p[long], 0) / low.length;
  }
  if (!axis) {
    let sign;
    if (lowAlong !== null && Math.abs(lowAlong - mid[long]) > size[long] * 0.04) sign = lowAlong < mid[long] ? 1 : -1;
    else if (long === 'y') sign = 1; // stands on its handle (the way models and parts are built)
    else sign = center[long] >= mid[long] ? 1 : -1;
    axis = new THREE.Vector3().setComponent(dims.indexOf(long), sign);
  }
  if (cfg.grip) return { axis, grip: new THREE.Vector3(...cfg.grip).multiplyScalar(scale) };
  const grip = mid.clone();
  const sign = axis.getComponent(dims.indexOf(long));
  const rear = sign > 0 ? box.min[long] : box.max[long];
  if (cfg.hold === 'throw' || cfg.hold === 'carry') return { axis, grip };
  if (gun && long !== 'y') {
    grip[long] = lowAlong ?? rear + sign * size[long] * 0.2;
    grip.y = box.min.y + size.y * 0.3;
  } else grip[long] = rear + sign * Math.min(size[long] * 0.14, 0.12);
  return { axis, grip };
}

/** Turns an object so its +Z points along dir (its +Y as near to up as that allows). */
function orient(obj, dir, up = UP) {
  const z = _a.copy(dir).normalize();
  const x = _b.crossVectors(up, z);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  x.normalize();
  const y = _c.crossVectors(z, x);
  obj.quaternion.setFromRotationMatrix(_m.makeBasis(x, y, z));
}

/** 0 -> 1 -> 0 over a swing of 0.32 s. */
const swing = (t) => (t < 0 || t > 0.32 ? 0 : Math.sin((t / 0.32) * Math.PI));

const THROWN = 0.45; // s after a throw with the hand empty
const PALM = 0.075; // m from the wrist to the middle of a grip (for a body 1.75 m tall)
/** First person: [right, down, at least ahead] of the eye, per hold style. */
const VIEW_SPOT = { pistol: [0.2, 0.17], rifle: [0.2, 0.17], shoulder: [0.25, 0.14], melee: [0.3, 0.32], melee2: [0.3, 0.32], throw: [0.2, 0.2], carry: [0.2, 0.2], bow: [-0.22, 0.1, 0.8] };

/** The way the body faces: its root's +Z, level. */
function bodyForward(character, out) {
  character.root.updateWorldMatrix(true, false);
  out.set(0, 0, 1).transformDirection(character.root.matrixWorld).setY(0);
  return out.lengthSq() > 1e-8 ? out.normalize() : out.set(0, 0, 1);
}

/** look, kept within maxYaw of the body's facing f and maxPitch of level (a body still turning is not shot through). */
function clampAim(look, f, maxYaw = 75 * D2R, maxPitch = 60 * D2R) {
  const flat = new THREE.Vector3(look.x, 0, look.z);
  let yaw = 0;
  if (flat.lengthSq() > 1e-8) yaw = Math.atan2(f.z * flat.x - f.x * flat.z, f.x * flat.x + f.z * flat.z);
  yaw = THREE.MathUtils.clamp(yaw, -maxYaw, maxYaw);
  const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(look.y, -1, 1)), -maxPitch, maxPitch);
  return f.clone().applyAxisAngle(UP, yaw).multiplyScalar(Math.cos(pitch)).addScaledVector(UP, Math.sin(pitch)).normalize();
}

/** The item's up (+Y) once orient() turns its +Z along dir with `up` as the hint. */
function itemUp(dir, up = UP) {
  const x = new THREE.Vector3().crossVectors(up, dir);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  return new THREE.Vector3().crossVectors(dir, x.normalize()).normalize();
}

/**
 * Where an item goes for its hold style, and the arms that hold it, in this frame's pose of the
 * character: the right hand on the grip (two-bone IK, elbows down and out), the left on the
 * fore-end of two-handed things. A rifle's stock sits in the right shoulder, a launcher's tube
 * on top of it, a bow is held out in the left hand. facing: where the body faces (level);
 * look: where the holder aims, used when raised (aiming or just used). Returns { at (the grip,
 * world), dir (the item's front), up, hidden }.
 */
function holdBody(character, rec, f, look, raised, sinceSwing, sinceShot) {
  const r = new THREE.Vector3().crossVectors(f, UP).normalize(); // the body's right
  const k = THREE.MathUtils.clamp((character.height || 1.75) / 1.75, 0.5, 1.5);
  const aim = clampAim(look, f);
  const b = armBones(character);
  if (!b) {
    // No humanoid rig: beside the body, pointing where it aims or faces.
    const dir = raised ? aim : f;
    const at = character.root.getWorldPosition(new THREE.Vector3()).addScaledVector(UP, (character.height || 1.75) * 0.6).addScaledVector(dir, 0.35).addScaledVector(r, 0.15);
    return { at, dir, up: UP, hidden: false };
  }
  character.root.updateWorldMatrix(true, true);
  const SR = b.upperArmR.getWorldPosition(new THREE.Vector3());
  const SL = b.upperArmL ? b.upperArmL.getWorldPosition(new THREE.Vector3()) : SR.clone().addScaledVector(r, -0.36 * k);
  const palm = PALM * k;
  const reachR = armLength(b, 'R') + palm, reachL = armLength(b, 'L') + palm;
  // A point offset from p in the body's frame: right, up, forward (meters for a 1.75 m body).
  const off = (p, x, y, z) => p.clone().addScaledVector(r, x * k).addScaledVector(UP, y * k).addScaledVector(f, z * k);
  const down = (d) => f.clone().multiplyScalar(Math.cos(d * D2R)).addScaledVector(UP, -Math.sin(d * D2R)).normalize();
  const poleR = new THREE.Vector3().addScaledVector(r, 0.6).addScaledVector(UP, -0.8).addScaledVector(f, -0.15);
  const poleL = new THREE.Vector3().addScaledVector(r, -0.6).addScaledVector(UP, -0.8).addScaledVector(f, -0.15);
  let dir, up = UP, at, hidden = false;
  let support = null; // the left hand along the item: { y (item up), t (along it, from the grip) }
  let bowDraw = null; // the bow: the right hand at the string
  switch (rec.style) {
    case 'pistol': {
      if (raised) (dir = aim), (at = SR.clone().addScaledVector(aim, reachR * 0.95));
      else (dir = down(40)), (at = off(SR, 0.03, -0.42, 0.2));
      break;
    }
    case 'rifle': {
      // The stock in the shoulder; lowered, the muzzle down and a little across the body.
      dir = raised ? aim : down(25).addScaledVector(r, -0.3).normalize();
      const pocket = raised ? off(SR, -0.07, 0.05, 0.06) : off(SR, -0.06, -0.06, 0.06);
      at = pocket.addScaledVector(dir, Math.min(rec.back, 0.45 * k)).addScaledVector(itemUp(dir), -rec.rearY);
      support = { y: -0.015, t: THREE.MathUtils.clamp(rec.front * 0.55, 0.15, 0.42 * k) };
      break;
    }
    case 'shoulder': {
      // The tube lies on top of the right shoulder, the hand on its grip, the left hand under its front.
      dir = raised ? aim : f.clone().addScaledVector(UP, 0.06).normalize();
      const top = off(SR, 0.03, 0.075, 0).addScaledVector(UP, rec.radius);
      at = top.addScaledVector(itemUp(dir), -rec.axisY).addScaledVector(dir, THREE.MathUtils.clamp(rec.back * 0.45, 0.12, 0.3));
      support = { y: rec.axisY - rec.radius * 0.9, t: THREE.MathUtils.clamp(rec.front * 0.45, 0.15, 0.35 * k) };
      break;
    }
    case 'bow': {
      if (raised) {
        dir = aim;
        at = SL.clone().addScaledVector(aim, reachL * 0.95);
        bowDraw = off(SR.clone().lerp(SL, 0.5), 0.03, 0.12, 0.1);
      } else (dir = f.clone()), (at = off(SL, 0, -0.4, 0.2));
      break;
    }
    case 'throw': {
      dir = f.clone().addScaledVector(UP, 0.3).normalize();
      if (sinceShot < THROWN) (hidden = true), (at = off(SR, 0.05, -0.12, 0.5)); // the follow-through, hand empty
      else at = off(SR, 0.02, -0.38, 0.24);
      break;
    }
    case 'melee':
    case 'melee2': {
      // Raised and ready; a swing brings it over and down in front.
      const sw = swing(sinceSwing);
      const pitch = (60 - 105 * sw) * D2R;
      dir = f.clone().multiplyScalar(Math.cos(pitch)).addScaledVector(UP, Math.sin(pitch)).applyAxisAngle(UP, 0.2 - 0.6 * sw).normalize();
      up = r; // the edge leads
      at = off(SR, rec.style === 'melee2' ? -0.08 : 0.04, -0.36 + 0.24 * sw, 0.22 + 0.25 * sw);
      if (rec.style === 'melee2') support = { y: 0, t: -0.11 * k }; // below the right hand on the handle
      break;
    }
    default: // carry
      dir = f.clone();
      at = off(SR, -0.05, -0.32, 0.26);
  }
  const endR = b.handR ?? b.lowerArmR.children.find((c) => c.isBone) ?? b.lowerArmR;
  const endL = b.upperArmL && b.lowerArmL ? b.handL ?? b.lowerArmL.children.find((c) => c.isBone) ?? b.lowerArmL : null;
  if (rec.style === 'bow') {
    // The left hand holds the bow; the item stays in it.
    if (endL) at.copy(reachFor(b.upperArmL, b.lowerArmL, endL, at, poleL, palm));
    if (bowDraw) reachFor(b.upperArmR, b.lowerArmR, endR, bowDraw, poleR.clone().addScaledVector(UP, 0.8), palm);
  } else {
    // The right hand on the grip; the item stays in it even where the arm falls short.
    at.copy(reachFor(b.upperArmR, b.lowerArmR, endR, at, poleR, palm));
    if (support && endL && !hidden) {
      const yU = itemUp(dir, up);
      const target = alongItem(at.clone().addScaledVector(yU, support.y), dir, support.t, SL, reachL * 0.98);
      reachFor(b.upperArmL, b.lowerArmL, endL, target, poleL, palm);
    }
  }
  character.updateSkeletons?.();
  return { at, dir, up, hidden };
}

/** Shoulder to wrist (upper plus lower arm) of one side. */
function armLength(b, side) {
  const upper = b['upperArm' + side], lower = b['lowerArm' + side];
  if (!upper || !lower) return 0.5;
  const end = b['hand' + side] ?? lower.children.find((c) => c.isBone) ?? lower;
  const S = upper.getWorldPosition(new THREE.Vector3()), E = lower.getWorldPosition(new THREE.Vector3());
  return S.distanceTo(E) + E.distanceTo(end.getWorldPosition(new THREE.Vector3()));
}

/** The point at t along the item from p (dir), moved along it as little as needed to be within reach of S. */
function alongItem(p, dir, t, S, reach) {
  const rel = p.clone().sub(S);
  const bq = rel.dot(dir), disc = bq * bq - (rel.lengthSq() - reach * reach);
  const tt = disc < 0 ? -bq : THREE.MathUtils.clamp(t, -bq - Math.sqrt(disc), -bq + Math.sqrt(disc));
  return p.addScaledVector(dir, tt);
}

/**
 * Two-bone IK: turns the upper and lower arm so the middle of the hand (palm meters past the
 * wrist, along the forearm) comes to target, the elbow bending toward pole. The hand keeps its
 * own turn. Returns where the middle of the hand ended up (target, unless out of reach).
 */
function reachFor(upper, lower, end, target, pole, palm) {
  const S = new THREE.Vector3(), E = new THREE.Vector3(), W = new THREE.Vector3();
  for (let pass = 0; pass < 2; pass++) {
    upper.getWorldPosition(S);
    lower.getWorldPosition(E);
    end.getWorldPosition(W);
    const a = S.distanceTo(E), c = E.distanceTo(W);
    if (a < 1e-4 || c < 1e-4) break;
    // The wrist: palm short of the target, back along the forearm (the first pass guesses it
    // along the line from the shoulder).
    const back = pass === 0 ? target.clone().sub(S) : W.clone().sub(E);
    const line = target.clone().addScaledVector(back.normalize(), -palm).sub(S);
    let d = line.length();
    if (d < 1e-5) break;
    line.divideScalar(d);
    d = THREE.MathUtils.clamp(d, Math.abs(a - c) + 1e-3, (a + c) * 0.999);
    const x = (a * a - c * c + d * d) / (2 * d), h = Math.sqrt(Math.max(0, a * a - x * x));
    const bend = pole.clone().addScaledVector(line, -pole.dot(line));
    if (bend.lengthSq() < 1e-8) bend.set(0, -1, 0).addScaledVector(line, line.y);
    bend.normalize();
    const elbow = S.clone().addScaledVector(line, x).addScaledVector(bend, h);
    aimBone(upper, S, E, elbow.sub(S));
    lower.getWorldPosition(E);
    end.getWorldPosition(W);
    aimBone(lower, E, W, S.clone().addScaledVector(line, d).sub(E));
  }
  lower.getWorldPosition(E);
  end.getWorldPosition(W);
  const fore = W.clone().sub(E);
  return fore.lengthSq() > 1e-10 ? W.addScaledVector(fore.normalize(), palm) : target.clone();
}

const rigs = new WeakMap(); // character model -> { upperArmR, lowerArmR, handR, upperArmL, lowerArmL, handL } | null

/** The arm bones of a Character's model, through anims.js rigInfo (any humanoid rig). */
function armBones(character) {
  const model = character.model;
  if (!model) return null;
  if (rigs.has(model)) return rigs.get(model);
  let bones = null;
  try {
    const info = rigInfo({ root: model, mixer: character.mixer });
    const find = (k) => (info.bones?.[k] ? model.getObjectByName(info.bones[k]) : null);
    const b = { upperArmR: find('upperArmR'), lowerArmR: find('lowerArmR'), handR: find('handR'), upperArmL: find('upperArmL'), lowerArmL: find('lowerArmL'), handL: find('handL') };
    if (b.upperArmR && b.lowerArmR) bones = b;
  } catch {
    bones = null;
  }
  rigs.set(model, bones);
  return bones;
}

/** Turns bone (in world space) so that the direction from -> to becomes want. */
function aimBone(bone, from, to, want) {
  const cur = _a.copy(to).sub(from);
  if (cur.lengthSq() < 1e-8) return;
  _q.setFromUnitVectors(cur.normalize(), _b.copy(want).normalize()); // world-space turn
  bone.getWorldQuaternion(_q2).premultiply(_q);
  bone.parent.getWorldQuaternion(_q);
  bone.quaternion.copy(_q.invert().multiply(_q2));
  bone.updateWorldMatrix(false, true);
}
