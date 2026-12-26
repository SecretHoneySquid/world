// Interactions, client half: what the crosshair is on, the "E · Open door" prompt, the E key,
// and the animations of doors, switches and lights. Those follow the entity's replicated
// `state`, so a door someone else opens swings open for everyone. Seats go to player.js and
// pickups to physics.js through the hooks in interact-api.js. Server half: server/interact.js.
//
// Keys: E use (open / close, switch, sit / stand up, pick up / drop, drive / ride / get out);
// while carrying, click to throw (hold longer for a harder throw). W/A/S/D or Space also stands
// up from a seat. Vehicles and mounts go to player.js (drive / ride) and vehicles.js; city cars
// (parked street props and traffic) are offered too: E turns one into its own object and gets in.
//
// Doors swing about a vertical hinge at the left or right edge of their bounds. What swings:
//   - the parts listed in interact.parts (part-built objects), else
//   - sub-meshes named like "door" / "gate" inside a bigger library model (a house), else
//   - the whole model (library doors, prefabs, part-built doors).
//
// Movers (interact.type 'mover') are the general case a door is a preset of: interact.motions
// lists parts (or the whole object) that rotate about an axis and pivot, slide by an offset
// and / or scale, between the stops in interact.stops (state.pos), over interact.duration with
// interact.easing; interact.loop 'pingpong' / 'continuous' keeps them going by the shared clock
// (state.on, state.at). physics.js gives the moving parts kinematic bodies through
// hooks.interact.mover(id), so players ride them. Objects a rule listens to ("when a player
// presses E on X", game.js) are usable too, whatever their type.

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { controlRows } from './control-panel.js';

const REACH = 3.5; // meters from the eye to the point looked at
const SCAN = 45; // objects whose origin is farther than this are not considered
const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space']);
const DOOR_NODE = /door|gate|hatch|portcullis/i;
const NOT_DOOR_NODE = /frame|jamb|way|knob|handle|hinge|outdoor|indoor|trim|lintel|sill|mat|bell|step|lock/i;
const LEVER_NODE = /lever|handle|switch|toggle|button|knob|arm|stick/i;
const DURATION = { swing: 1.0, slide: 1.2, lift: 1.6 };
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const EASE = {
  smooth: easeInOut,
  linear: (t) => t,
  ease_in: (t) => t * t * t,
  ease_out: (t) => 1 - (1 - t) ** 3,
  bounce: (t) => 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2,
};
const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const DEFAULT_MOVE = 1.5; // s for a mover's whole way
/** A mover's stops (fractions of its way) and the one it is at. */
export const moverStops = (e) => (e.interact?.stops?.length >= 2 ? e.interact.stops : [0, 1]);
export const moverPos = (e) => Math.min(moverStops(e).length - 1, Math.max(0, e.state?.pos ?? (e.state?.open ? moverStops(e).length - 1 : 0)));
export const moverLoops = (e) => !!e.interact?.loop && e.interact.loop !== 'none';
const moverOn = (e) => e.state?.on ?? e.interact?.on ?? true;
/** What an object is used as: its interact type, or 'use' when only a rule listens to E on it. */
const useType = (e) => (e?.interact && e.interact.type !== 'none' ? e.interact.type : hooks.game?.usable?.(e?.id) ? 'use' : null);
const typing = () => ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;

/** Light and switch: on now (light default on, switch default off). */
export const isOn = (e) => e.state?.on ?? e.interact?.on ?? e.interact?.type !== 'switch';

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _b = new THREE.Box3();
const _hit = new THREE.Vector3();
const _dir = new THREE.Vector3();

export class Interact {
  constructor({ camera, entities, send, notify }) {
    this.camera = camera;
    this.entities = entities;
    this.send = send;
    this.notify = notify ?? (() => {});
    this.recs = new Map(); // entity id -> interaction record (see #newRec)
    this.benches = new Map(); // "<city>:<idx>" -> city bench seat
    this.target = null; // what the crosshair is on
    this.hover = null; // record being highlighted
    this.seated = false;
    this.charge = null; // throw: when the button went down
    this.time = 0;
    this.ray = new THREE.Ray();
    this.tint = new THREE.Color();
    hooks.interact = this;

    this.el = document.createElement('div');
    this.el.id = 'interact-prompt';
    this.keyEl = document.createElement('kbd');
    this.textEl = document.createElement('span');
    this.extraEl = document.createElement('span');
    this.extraEl.className = 'extra';
    this.el.append(this.keyEl, this.textEl, this.extraEl);
    document.body.append(this.el);
    this.shown = '';

    addEventListener('keydown', (e) => {
      if (typing()) return;
      if (e.code === 'KeyE' && !e.repeat) this.use();
      else if (this.seated && MOVE_KEYS.has(e.code)) this.#stand();
    });
    document.addEventListener('mousedown', (e) => {
      if (e.button === 0 && document.pointerLockElement && hooks.physics?.holding?.()) this.charge = performance.now();
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button !== 0 || this.charge === null) return;
      const held = (performance.now() - this.charge) / 1000;
      this.charge = null;
      if (hooks.physics?.holding?.()) hooks.physics.throw?.(Math.min(1, 0.35 + held * 0.65));
    });
  }

  // ---- replicated state ----------------------------------------------------

  /**
   * An upsert that changes only `state` and/or `interact` of an object is applied here, in
   * place (the door swings instead of the object being rebuilt). Returns true when handled;
   * main.js then skips entities.apply.
   */
  applyOp(op) {
    if (op?.kind !== 'upsert' || op.entity?.kind !== 'object') return false;
    const view = this.entities.views.get(op.entity.id);
    if (view?.kind !== 'object' || !view.entity) return false;
    if (stable(strip(view.entity)) !== stable(strip(op.entity))) return false;
    const changed = stable(view.entity.interact) !== stable(op.entity.interact);
    // Becoming or stopping being a pickup (or vehicle / mount) needs physics.js to see a new
    // view, so those changes rebuild the object as usual.
    const PHYSICAL = ['pickup', 'vehicle', 'mount'];
    if (changed && (PHYSICAL.includes(view.entity.interact?.type) || PHYSICAL.includes(op.entity.interact?.type))) return false;
    const prevState = view.entity.state;
    view.entity = op.entity;
    const rec = this.recs.get(op.entity.id);
    view.object.visible = !op.entity.state?.gone; // hidden by a rule ("remove")
    if (stable(prevState) !== stable(op.entity.state)) hooks.game?.emit?.('state', op.entity.id, { state: op.entity.state ?? {} });
    if (rec && changed) this.#drop(rec, true); // re-created from the new fields next frame
    else if (rec?.ready) this.#sync(rec, true);
    return true;
  }

  /**
   * hooks.interact.mover(id): the moving groups of a ready mover, for physics.js, or null.
   * { groups: [{ nodes, q, t, sk }], busy }: q and t are each group's current turn and shift in
   * the object's own space (before its scale), sk its scale factor (null when it does not scale),
   * busy whether it is moving now. A new object is returned whenever the mover is set up again.
   */
  mover(id) {
    const rec = this.recs.get(id);
    return rec && rec.type === 'mover' && rec.ready && rec.groups.length ? rec : null;
  }

  // ---- primitives for scripts (hooks.interact; see interact-api.js) ---------------------------

  /** The replicated state of an object ({} when it has none), or null when there is no such object. */
  getState(id) {
    const e = this.entities.views.get(id)?.entity;
    return e ? e.state ?? {} : null;
  }

  /**
   * Change an object's replicated state: patch is merged into it ({ open: true }, { on: false },
   * { pos: 2 }, { gone: true }). Goes to the server as an edit (validated like update_entity, at
   * most 10 a second), is saved, and arrives at every client, where movers, doors and lights follow it.
   */
  setState(id, patch) {
    const e = this.entities.views.get(id)?.entity;
    if (!e) return false;
    this.send({ t: 'edit', id, set: { state: { ...(e.state ?? {}), ...patch } } });
    return true;
  }

  /**
   * Make an object a mover (or change how it moves): spec = { motions: [{ parts?, node?, rotate?:
   * { axis, angle, pivot }, slide?: [x, y, z], scale? }], stops?, duration?, easing?, loop?, pause?,
   * locked? } as in the interact schema (server/tools.js). Replicated and saved (an edit).
   */
  defineMover(id, spec) {
    if (!this.entities.views.has(id)) return false;
    this.send({ t: 'edit', id, set: { interact: { ...spec, type: 'mover' } } });
    return true;
  }

  /**
   * Send a mover (or door, light, switch) to a state, for everyone: to = 'open' | 'close' | 'toggle' |
   * 'next' | 'prev' | 'on' | 'off' | a stop number. Replicated and saved.
   */
  driveMover(id, to = 'toggle') {
    const e = this.entities.views.get(id)?.entity;
    if (!e) return false;
    const type = e.interact?.type;
    if (type === 'mover') {
      const n = moverStops(e).length, pos = moverPos(e);
      if (moverLoops(e)) {
        const on = to === 'toggle' || to === 'next' || to === 'prev' ? !moverOn(e) : to === 'open' || to === 'on' || (typeof to === 'number' && to > 0);
        return this.setState(id, on ? { on: true, at: Math.round((this.entities.clock?.() ?? Date.now() / 1000) * 1000) } : { on: false });
      }
      const next = typeof to === 'number' ? Math.min(n - 1, Math.max(0, Math.round(to))) : to === 'next' ? (pos + 1) % n : to === 'prev' ? (pos - 1 + n) % n : to === 'toggle' ? (pos === 0 ? n - 1 : 0) : to === 'open' || to === 'on' ? n - 1 : 0;
      return this.setState(id, { pos: next, open: undefined });
    }
    const yes = to === 'open' || to === 'on' || (typeof to === 'number' && to > 0);
    const flip = to === 'toggle' || to === 'next' || to === 'prev';
    if (type === 'door') return this.setState(id, { open: flip ? !e.state?.open : yes });
    if (type === 'light' || type === 'switch') return this.setState(id, { on: flip ? !isOn(e) : yes });
    return false;
  }

  /**
   * Drive a mover by hand on this client only: k = how far along its way it is (0 start .. 1 end;
   * a continuous one may go on past 1). Its colliders follow and carry the player as usual. Not
   * replicated: for motion a script computes every frame on every client (from the shared clock,
   * entities.clock()). k = null gives the mover back to its replicated state.
   */
  setMoverProgress(id, k) {
    const rec = this.recs.get(id);
    if (!rec || rec.type !== 'mover') return false;
    rec.manual = k === null || k === undefined ? null : Number(k);
    if (rec.ready) {
      if (rec.manual === null) this.#sync(rec, true);
      else {
        rec.k = rec.manual;
        rec.anim = null;
        this.#pose(rec);
      }
    }
    return true;
  }

  /** How far along its way a mover is drawn now (0..1), or null. */
  moverProgress(id) {
    const rec = this.recs.get(id);
    return rec?.type === 'mover' && rec.ready ? rec.k : null;
  }

  /**
   * Subscribe to 'use' (E), 'touch', 'enter' / 'leave' (opts.radius around the object) or 'state'
   * of an object: see Game.on (game.js). Returns an unsubscribe function.
   */
  on(kind, id, fn, opts) {
    return hooks.game ? hooks.game.on(kind, id, fn, opts) : () => {};
  }

  /** Show a prompt under the crosshair ("E · Pull the rope"); text null goes back to the normal prompt. */
  prompt(text, key = '') {
    this.custom = text === null || text === undefined ? null : [key, String(text).slice(0, 80), ''];
  }

  /** Throw the local walking player: v = [x, y, z] in m/s. */
  launch(v) {
    return !!hooks.player?.launch?.(v);
  }

  /** Put the local player's feet at p = [x, y, z] (world space). */
  teleport(p) {
    hooks.game?.teleport(p);
  }

  /** The game HUD: hud.message(text, { style, seconds, speak }), hud.counter(name, value), hud.timer(name, spec). */
  get hud() {
    const g = hooks.game;
    return { message: (t, o) => g?.message(t, o), counter: (n, v) => g?.counter(n, v), timer: (n, spec) => g?.setTimer(n, spec), timerValue: (n) => g?.timerValue(n) ?? 0 };
  }

  /** Door open now (as shown), for other modules (physics colliders). */
  isOpen(id) {
    const rec = this.recs.get(id);
    return !!rec && rec.type === 'door' && rec.k > 0.02;
  }

  // ---- per frame -------------------------------------------------------------

  update(dt) {
    this.time += dt;
    const views = this.entities.views;
    for (const [id, rec] of this.recs) {
      const v = views.get(id);
      if (v !== rec.view) this.#drop(rec, false);
      else if (useType(v.entity) !== rec.type || v.entity.state?.held_by) this.#drop(rec, true); // in someone's hotbar (equip.js): not in the world
    }
    for (const v of views.values()) {
      if (v.kind !== 'object') continue;
      if (v.object.visible === !!v.entity?.state?.gone) v.object.visible = !v.entity.state?.gone;
      if (!useType(v.entity)) continue;
      if (!this.recs.has(v.entity.id)) this.recs.set(v.entity.id, this.#newRec(v));
    }
    for (const rec of this.recs.values()) {
      if (!rec.ready) {
        // Library models load asynchronously and then grow in for 0.6 s: measure after that.
        if (rec.view.entity.asset && !rec.view.size) continue;
        rec.settle -= dt;
        if (rec.settle > 0) continue;
        this.#setup(rec);
        rec.ready = true;
        this.#sync(rec, false);
      }
      if (rec.manual !== null && rec.manual !== undefined) {
        // Driven by a script (setMoverProgress).
        if (rec.k !== rec.manual || rec.anim) {
          rec.k = rec.manual;
          rec.anim = null;
          this.#pose(rec);
          rec.busy = true;
        } else rec.busy = false;
        continue;
      }
      if (rec.loop) {
        // A looping mover: where it is follows from the shared clock, the same for everyone.
        rec.k = this.#loopK(rec);
        this.#pose(rec);
      } else if (rec.anim) {
        const a = rec.anim;
        a.t += dt;
        const u = Math.min(1, a.t / a.dur);
        rec.k = a.from + (a.to - a.from) * (a.ease ?? easeInOut)(u);
        if (u >= 1) rec.anim = null;
        this.#pose(rec);
      }
      rec.busy = !!(rec.loop || rec.anim);
    }
    if (this.seated && hooks.player?.busy && !hooks.player.busy()) this.seated = false;

    this.target = this.#look();
    const hoverRec = this.target?.rec ?? null;
    if (hoverRec !== this.hover) {
      const old = this.hover;
      this.hover = hoverRec;
      if (old) this.#paint(old);
    }
    if (this.hover?.ready) this.#paint(this.hover);
    this.#showPrompt();
  }

  // ---- using things ----------------------------------------------------------------

  /** The E key. */
  use() {
    const p = hooks.player, ph = hooks.physics;
    if (this.seated || p?.busy?.()) return this.#stand();
    if (ph?.holding?.()) return ph.drop?.();
    const t = this.target;
    if (!t) return;
    if (t.bench) return this.#sit(t.bench.object, t.bench.box, null);
    if (t.cityCar) return hooks.physics?.vehicles?.takeCityCar?.(t.cityCar);
    const e = t.rec.view.entity;
    // A rule listens to E on it ("when a player presses E on X"): the server hears every use.
    const ruled = !!hooks.game?.ruled?.(e.id);
    // Subscribers (hooks.interact.on('use', id, fn)) hear it through the server too.
    if (hooks.game?.watching?.('use', e.id)) hooks.game.report('use', e.id);
    switch (t.rec.type) {
      case 'mover':
        if (e.interact.locked && !ruled) return this.notify('It is locked.');
        return this.send({ t: 'interact', id: e.id, action: 'toggle' });
      case 'use':
        return ruled ? this.send({ t: 'interact', id: e.id, action: 'use' }) : undefined;
      case 'door':
        if (e.interact.locked && !ruled) return this.notify('It is locked.');
        return this.send({ t: 'interact', id: e.id, action: 'toggle' });
      case 'switch':
      case 'light':
        return this.send({ t: 'interact', id: e.id, action: 'toggle' });
      case 'seat':
        if (ruled) this.send({ t: 'interact', id: e.id, action: 'use' });
        return this.#sit(t.rec.view.object, t.rec.box, e);
      case 'pickup':
        if (ruled) this.send({ t: 'interact', id: e.id, action: 'use' });
        if (e.tool && hooks.equip) return hooks.equip.take(e.id); // a held item goes into the hotbar (equip.js)
        return ph?.pickUp?.(e.id);
      case 'vehicle':
        return p?.drive?.({ object: t.rec.view.object, id: e.id });
      case 'mount':
        return p?.ride?.({ object: t.rec.view.object, id: e.id });
    }
  }

  #stand() {
    hooks.player?.stand?.();
    this.seated = false;
  }

  /**
   * hooks.player.sit({ object, offset, yaw, id }): offset is the seat point in the object's local
   * space (object.localToWorld), yaw the heading to face (player.js: 0 = +Z, PI/2 = +X).
   * The seat slot nearest the player is used.
   */
  #sit(object, box, e) {
    const player = hooks.player;
    if (!player?.sit || !box || box.isEmpty()) return;
    const i = e?.interact ?? {};
    object.updateMatrixWorld(true);
    const s = object.getWorldScale(_v).x || 1;
    const size = box.getSize(new THREE.Vector3());
    const c = box.getCenter(new THREE.Vector3());
    const eye = (player.eye?.() ?? this.camera.position).clone();
    const local = object.worldToLocal(eye);
    const alongX = size.x >= size.z;
    const width = alongX ? size.x : size.z;
    const min = alongX ? box.min.x : box.min.z;
    const n = i.seats ?? (width * s > 1.3 ? THREE.MathUtils.clamp(Math.round((width * s) / 0.65), 1, 6) : 1);
    const slot = THREE.MathUtils.clamp(Math.floor((((alongX ? local.x : local.z) - min) / width) * n), 0, n - 1);
    const along = min + ((slot + 0.5) * width) / n;
    const h = size.y * s;
    const y = i.seat_height ?? (h < 0.75 ? box.max.y : box.min.y + THREE.MathUtils.clamp(0.48 * h, 0.35, 0.6) / s);
    // Face the model's front (+Z, the convention for models) when the seat is modeled that way and
    // has a back; backless seats and seats modeled sideways face the side the player came from.
    const side = alongX && h >= 0.75 ? 1 : Math.sign(alongX ? local.z - c.z : local.x - c.x) || 1;
    const depth = alongX ? size.z : size.x;
    const offset = alongX ? new THREE.Vector3(along, y, c.z + side * depth * 0.08) : new THREE.Vector3(c.x + side * depth * 0.08, y, along);
    const face = (alongX ? new THREE.Vector3(0, 0, side) : new THREE.Vector3(side, 0, 0)).transformDirection(object.matrixWorld);
    player.sit({ object, offset, yaw: Math.atan2(face.x, face.z), id: e?.id ?? null }); // player.js heading: 0 = +Z
    this.seated = player.busy ? !!player.busy() : true;
  }

  // ---- records ------------------------------------------------------------------

  #newRec(view) {
    return { id: view.entity.id, view, type: useType(view.entity), ready: false, settle: view.entity.asset ? 0.9 : 0, k: 0, anim: null };
  }

  /** Measures the model once it is in place: hinges, levers, lights, seat bounds. */
  #setup(rec) {
    const { view } = rec;
    const root = view.object;
    rec.box = localBox(root, [view.model]);
    rec.nodes = [view.model]; // what gets highlighted
    if (rec.type === 'door') {
      rec.leaves = this.#doorLeaves(rec);
      rec.nodes = rec.leaves.flatMap((l) => l.rig.map((r) => r.node));
    } else if (rec.type === 'mover') {
      rec.groups = this.#moverGroups(rec);
      if (rec.groups.length) rec.nodes = rec.groups.flatMap((g) => g.nodes);
    } else if (rec.type === 'switch') rec.lever = this.#lever(rec);
    else if (rec.type === 'light') {
      rec.lights = [];
      view.model.traverse((o) => o.isLight && rec.lights.push({ light: o, base: o.intensity }));
      const own = this.#own(rec);
      const e = view.entity;
      if (e.parts?.length && e.interact.parts?.length) {
        rec.glow = new Set(e.interact.parts.flatMap((k) => materialsOf(view.model.children[k])));
      } else {
        rec.glow = new Set([...own.base].filter(([, b]) => b.emissive && b.intensity > 0 && (b.emissive.r + b.emissive.g + b.emissive.b > 0.01 || b.map)).map(([c]) => c));
      }
    }
  }

  #drop(rec, restore) {
    this.recs.delete(rec.id);
    if (this.hover === rec) this.hover = null;
    const own = rec.view.interactMaterials;
    if (!restore) {
      // The view is gone: its cloned materials go with it (after its dissolve-out animation).
      if (own) setTimeout(() => own.base.forEach((_, c) => c.dispose()), 1500);
      return;
    }
    for (const l of rec.leaves ?? []) resetRig(l.rig);
    for (const g of rec.groups ?? []) resetRig(g.rig);
    if (rec.lever) resetRig(rec.lever.rig);
    for (const l of rec.lights ?? []) l.light.intensity = l.base;
    if (own) for (const [c, b] of own.base) if (b.emissive) (c.emissive.copy(b.emissive), (c.emissiveIntensity = b.intensity));
  }

  /** Reads the entity's state and moves toward it (or jumps there when !animate). */
  #sync(rec, animate) {
    const e = rec.view.entity;
    let to;
    let dur = 0.3;
    let ease = null;
    if (rec.type === 'mover') {
      if (rec.manual !== null && rec.manual !== undefined) return; // a script drives it
      const i = e.interact;
      const full = i.duration ?? DEFAULT_MOVE;
      const wasLoop = rec.loop;
      rec.loop = moverLoops(e) && moverOn(e) ? i.loop : null;
      if (rec.loop) {
        // Set off just now (state.at): a continuous one carries on from where it stood.
        if (!wasLoop) rec.k0 = i.loop === 'continuous' && animate ? rec.k - Math.floor(rec.k) : 0;
        rec.anim = null;
        rec.k = this.#loopK(rec);
        return this.#pose(rec);
      }
      if (moverLoops(e)) {
        // Stopped: a fan stands where it is, a platform goes back to its start.
        if (i.loop === 'continuous') {
          rec.anim = null;
          if (!animate) rec.k = 0;
          return this.#pose(rec);
        }
        to = 0;
      } else to = moverStops(e)[moverPos(e)];
      ease = EASE[i.easing] ?? easeInOut;
      if (!animate) {
        rec.k = to;
        rec.anim = null;
        this.#pose(rec);
      } else if (to !== rec.k || rec.anim) rec.anim = { from: rec.k, to, t: 0, dur: Math.max(0.05, full * Math.abs(to - rec.k)), ease };
      return;
    }
    if (rec.type === 'door') {
      to = e.state?.open ? 1 : 0;
      if (to === 1 && (rec.k < 0.02 || !rec.signs)) rec.signs = this.#doorSigns(rec);
      dur = DURATION[e.interact.motion ?? 'swing'] ?? 1;
    } else if (rec.type === 'switch') to = isOn(e) ? 1 : 0;
    else if (rec.type === 'light') {
      to = isOn(e) ? 1 : 0;
      dur = to ? 0.45 : 0.2;
    } else return;
    if (!animate) {
      rec.k = to;
      rec.anim = null;
      this.#pose(rec);
    } else if (to !== rec.k || rec.anim) rec.anim = { from: rec.k, to, t: 0, dur: dur * Math.max(0.3, Math.abs(to - rec.k)) };
  }

  /** Applies rec.k (0 closed / off .. 1 open / on) to the model. */
  #pose(rec) {
    const e = rec.view.entity;
    if (rec.type === 'mover') {
      for (const g of rec.groups) poseMover(g, rec.k, rec.loop === 'continuous' || e.interact.loop === 'continuous');
    } else if (rec.type === 'door') {
      const angle = (e.interact.angle ?? 95) * D2R;
      rec.leaves.forEach((l, j) => (l.motion === 'swing' ? poseRig(l.rig, (rec.signs?.[j] ?? 1) * angle * rec.k, 0) : poseRig(l.rig, 0, rec.k)));
    } else if (rec.type === 'switch' && rec.lever) {
      poseRig(rec.lever.rig, (rec.k * 2 - 1) * rec.lever.throw, 0);
    } else if (rec.type === 'light') {
      // Switching on flickers briefly, like a real lamp warming up.
      const a = rec.anim;
      const flicker = a && a.to === 1 && a.t < a.dur * 0.8 ? (Math.sin(a.t * 90) > 0.2 ? 1 : 0.25) : 1;
      rec.level = rec.k * flicker;
      for (const l of rec.lights) l.light.intensity = l.base * rec.level;
      this.#paint(rec);
    }
  }

  // ---- doors -------------------------------------------------------------------

  #doorLeaves(rec) {
    const { view } = rec;
    const e = view.entity, i = e.interact, model = view.model, root = view.object;
    let groups = null;
    if (e.parts?.length && i.parts?.length) {
      const nodes = i.parts.map((k) => model.children[k]).filter((o) => o?.isMesh);
      if (nodes.length) groups = [{ nodes, hinge: i.hinge }];
    }
    if (!groups && e.asset) {
      // A door inside a bigger model (a house): sub-meshes or nodes named like "door".
      const named = [];
      model.traverse((o) => {
        if (o !== model && DOOR_NODE.test(o.name) && !NOT_DOOR_NODE.test(o.name) && !named.some((n) => isAncestor(n, o))) named.push(o);
      });
      const total = countMeshes(model);
      if (named.length && named.length <= 8 && named.every((n) => countMeshes(n) < total)) {
        groups = named.map((n) => ({ nodes: [n], hinge: sideOf(n.name) ?? i.hinge }));
      }
    }
    if (!groups && e.asset) {
      // A big library model with no door inside (a whole house marked as a door) never swings.
      const size = rec.box.getSize(new THREE.Vector3()).multiplyScalar(root.scale.x);
      if (size.y > 4.5 || Math.max(size.x, size.z) > 6) return [];
    }
    groups ??= [{ nodes: [model], hinge: i.hinge }];
    return groups.map((g) => this.#leaf(root, g.nodes, g.hinge ?? 'right', i.motion ?? 'swing')).filter(Boolean);
  }

  /**
   * One door leaf: the hinge is the vertical edge at the left or right of its bounds, seen from
   * the front. The front is +Z when the leaf is wider along X (the convention for models), else +X.
   */
  #leaf(root, nodes, hinge, motion) {
    const box = localBox(root, nodes);
    if (box.isEmpty()) return null;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const alongX = size.x >= size.z;
    const right = hinge !== 'left';
    const point = alongX ? new THREE.Vector3(right ? box.max.x : box.min.x, center.y, center.z) : new THREE.Vector3(center.x, center.y, right ? box.min.z : box.max.z);
    const width = alongX ? size.x : size.z;
    let offset = null;
    if (motion === 'slide') offset = alongX ? new THREE.Vector3((right ? 1 : -1) * width * 0.92, 0, 0) : new THREE.Vector3(0, 0, (right ? -1 : 1) * width * 0.92);
    else if (motion === 'lift') offset = new THREE.Vector3(0, size.y * 0.92, 0);
    // A positive turn about +Y moves a right-hinged leaf toward the front, a left-hinged one toward the back.
    return { rig: makeRig(root, nodes, point, UP, offset), alongX, center, outSign: right ? 1 : -1, motion: offset ? motion : 'swing' };
  }

  /** Which way each leaf swings: away from whoever opened it (state.from), or as set. */
  #doorSigns(rec) {
    const e = rec.view.entity;
    const swing = e.interact.swing ?? 'away';
    const from = e.state?.from;
    let local = null;
    if (swing === 'away' && Array.isArray(from)) {
      const root = rec.view.object;
      root.updateMatrixWorld(true);
      local = root.worldToLocal(new THREE.Vector3(from[0], root.position.y, from[1]));
    }
    return rec.leaves.map((l) => {
      let out = swing === 'out';
      if (local) out = (l.alongX ? local.z - l.center.z : local.x - l.center.x) < 0; // opener behind it: swing to the front
      return l.outSign * (out ? 1 : -1);
    });
  }

  // ---- movers ---------------------------------------------------------------------

  /**
   * The groups of a mover, one per interact.motions entry: the nodes that move (listed parts, a
   * named sub-mesh of a library model, else the whole model) and how. Pivot, axis and offset
   * are in the object's own space (as part positions are).
   */
  #moverGroups(rec) {
    const { view } = rec;
    const e = view.entity, model = view.model, root = view.object;
    return (e.interact.motions ?? []).map((m) => {
      let nodes = null;
      if (e.parts?.length && m.parts?.length) nodes = m.parts.map((k) => model.children[k]).filter((o) => o?.isMesh);
      else if (m.node && !e.parts?.length) {
        const want = m.node.toLowerCase();
        const named = [];
        model.traverse((o) => o !== model && o.name && o.name.toLowerCase().includes(want) && !named.some((n) => isAncestor(n, o)) && named.push(o));
        if (named.length && named.length <= 12) nodes = named;
      }
      if (!nodes?.length) nodes = [model];
      const box = localBox(root, nodes);
      if (box.isEmpty()) return null;
      const c = box.getCenter(new THREE.Vector3());
      const pv = m.rotate?.pivot ?? (m.scale !== undefined && !m.rotate ? 'bottom' : undefined); // things grow from their foot
      const pivot = Array.isArray(pv) ? new THREE.Vector3(...pv)
        : pv === 'left' ? new THREE.Vector3(box.min.x, c.y, c.z) : pv === 'right' ? new THREE.Vector3(box.max.x, c.y, c.z)
        : pv === 'front' ? new THREE.Vector3(c.x, c.y, box.max.z) : pv === 'back' ? new THREE.Vector3(c.x, c.y, box.min.z)
        : pv === 'top' ? new THREE.Vector3(c.x, box.max.y, c.z) : pv === 'bottom' ? new THREE.Vector3(c.x, box.min.y, c.z) : c;
      const ax = m.rotate?.axis ?? 'y';
      const axis = new THREE.Vector3(...(Array.isArray(ax) ? ax : AXES[ax] ?? AXES.y));
      if (axis.lengthSq() < 1e-8) axis.set(0, 1, 0);
      axis.normalize();
      const slide = m.slide ? new THREE.Vector3(...m.slide) : null;
      const scale = m.scale === undefined ? null : Array.isArray(m.scale) ? new THREE.Vector3(...m.scale) : new THREE.Vector3(m.scale, m.scale, m.scale);
      return {
        nodes, pivot, axis, slide, scale,
        angle: m.rotate ? (m.rotate.angle ?? 90) * D2R : 0,
        rig: makeRig(root, nodes, pivot, axis, slide),
        q: new THREE.Quaternion(), t: new THREE.Vector3(), sk: scale ? new THREE.Vector3(1, 1, 1) : null,
      };
    }).filter(Boolean);
  }

  /** Where a looping mover is on its way, from the shared clock (0..1 back and forth, or 0.. on and on). */
  #loopK(rec) {
    const e = rec.view.entity, i = e.interact;
    const t = Math.max(0, (this.entities.clock?.() ?? Date.now() / 1000) - (e.state?.at ?? 0) / 1000);
    const dur = Math.max(0.05, i.duration ?? DEFAULT_MOVE);
    if (rec.loop === 'continuous') return (rec.k0 ?? 0) + (t / dur) % 3600;
    const ease = EASE[i.easing] ?? easeInOut;
    const pause = i.pause ?? 0;
    const ph = t % (2 * (dur + pause));
    if (ph < dur) return ease(ph / dur);
    if (ph < dur + pause) return 1;
    if (ph < 2 * dur + pause) return 1 - ease((ph - dur - pause) / dur);
    return 0;
  }

  // ---- switches -------------------------------------------------------------------

  /** The lever arm: listed parts, else every part but the base, else sub-meshes named like "lever"; or the whole thing, tilting less. */
  #lever(rec) {
    const { view } = rec;
    const e = view.entity, i = e.interact, model = view.model;
    let nodes = null;
    if (e.parts?.length) {
      const idx = i.parts?.length ? i.parts : e.parts.length > 1 ? e.parts.map((_, k) => k).slice(1) : [];
      nodes = idx.map((k) => model.children[k]).filter((o) => o?.isMesh);
    } else if (e.asset) {
      const named = [];
      model.traverse((o) => o !== model && LEVER_NODE.test(o.name) && !named.some((n) => isAncestor(n, o)) && named.push(o));
      const total = countMeshes(model);
      if (named.length && named.length <= 6 && named.every((n) => countMeshes(n) < total)) nodes = named;
    }
    const whole = !nodes?.length;
    if (whole) nodes = [model];
    const box = localBox(view.object, nodes);
    if (box.isEmpty()) return null;
    const c = box.getCenter(new THREE.Vector3());
    return { rig: makeRig(view.object, nodes, new THREE.Vector3(c.x, box.min.y, c.z), X_AXIS, null), throw: (whole ? 8 : 28) * D2R };
  }

  // ---- materials: light glow and hover highlight ------------------------------------

  /** Gives the object its own copies of its materials (shared ones would light up every copy). */
  #own(rec) {
    const view = rec.view;
    if (view.interactMaterials) return view.interactMaterials;
    const clones = new Map();
    const base = new Map();
    const one = (m) => {
      let c = clones.get(m);
      if (!c) {
        c = m.clone();
        clones.set(m, c);
        base.set(c, { emissive: c.emissive ? c.emissive.clone() : null, intensity: c.emissiveIntensity ?? 1, map: !!c.emissiveMap });
      }
      return c;
    };
    view.model.traverse((o) => {
      if (o.isMesh && o.material) o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
    });
    view.interactMaterials = { base };
    return view.interactMaterials;
  }

  /** Emissive of the record's materials: light level, plus a soft pulse while looked at. */
  #paint(rec) {
    if (!rec.ready) return;
    const hovered = this.hover === rec;
    if (!rec.paint) {
      if (!hovered && rec.type !== 'light') return;
      const own = this.#own(rec);
      rec.paint = new Set([...rec.nodes.flatMap(materialsOf), ...(rec.glow ?? [])].filter((c) => own.base.has(c)));
    }
    const base = rec.view.interactMaterials.base;
    const level = rec.type === 'light' ? rec.level ?? 1 : 1;
    if (hovered) this.tint.setRGB(0.035, 0.06, 0.08).multiplyScalar(0.7 + 0.3 * Math.sin(this.time * 5));
    for (const c of rec.paint) {
      const b = base.get(c);
      if (!b?.emissive) continue;
      const intensity = b.intensity * (rec.glow?.has(c) ? level : 1);
      if (hovered) {
        c.emissive.copy(b.emissive).multiplyScalar(intensity).add(this.tint);
        c.emissiveIntensity = 1;
      } else {
        c.emissive.copy(b.emissive);
        c.emissiveIntensity = intensity;
      }
    }
  }

  // ---- what the crosshair is on -------------------------------------------------------

  #usable(rec) {
    if (rec.view.entity.state?.gone) return false;
    switch (rec.type) {
      case 'mover':
      case 'use':
        return true;
      case 'door':
        return !rec.ready || rec.leaves.length > 0;
      case 'switch':
      case 'light':
        return true;
      case 'seat':
        return !!hooks.player?.sit && rec.ready;
      case 'pickup':
        // (with collision off it is a fixed thing that stays where it was put: nothing to pick up, unless it is a held item)
        return !!hooks.physics?.ready && !!hooks.physics.pickUp && (!!rec.view.entity.tool || hooks.physics.collides?.(rec.view.entity.id) !== false);
      case 'vehicle':
        return !!hooks.player?.drive;
      case 'mount':
        return !!hooks.player?.ride;
      default:
        return false;
    }
  }

  /**
   * A rec's bounds to aim at. Measuring them walks the whole model (hundreds of meshes for a
   * downloaded car), so they are measured again only when the object moved or moves on its own, and
   * otherwise at most five times a second.
   */
  #lookBox(rec) {
    const o = rec.view.object, now = performance.now();
    const c = (rec.lookBox ??= { box: new THREE.Box3(), at: -Infinity, p: new THREE.Vector3(), q: new THREE.Quaternion(), s: 0, ready: null });
    if (rec.anim || rec.loop || rec.manual != null || c.ready !== rec.ready || now - c.at > 200 || !c.p.equals(o.position) || !c.q.equals(o.quaternion) || c.s !== o.scale.x) {
      c.box.makeEmpty();
      for (const n of rec.ready ? rec.nodes : [o]) c.box.union(_b.setFromObject(n));
      c.at = now;
      c.p.copy(o.position);
      c.q.copy(o.quaternion);
      c.s = o.scale.x;
      c.ready = rec.ready;
    }
    return c.box;
  }

  #look() {
    if (hooks.physics?.holding?.() || this.seated || hooks.player?.vehicle) return null;
    const origin = this.camera.position;
    this.camera.getWorldDirection(_dir);
    this.ray.set(origin, _dir);
    const eye = hooks.player?.eye?.() ?? origin;
    const maxDist = REACH + origin.distanceTo(eye);
    let best = null;
    const consider = (cand, box) => {
      const hit = this.ray.intersectBox(box, _hit);
      if (!hit) return;
      const d = hit.distanceTo(origin);
      if (d > maxDist || hit.distanceTo(eye) > REACH || (best && d >= best.dist)) return;
      best = { ...cand, dist: d };
    };
    for (const rec of this.recs.values()) {
      if (!this.#usable(rec) || rec.view.object.position.distanceToSquared(origin) > SCAN * SCAN) continue;
      const box = this.#lookBox(rec);
      if (!box.isEmpty()) consider({ rec }, box);
    }
    if (hooks.player?.sit) {
      for (const v of this.entities.views.values()) {
        if (v.kind !== 'city') continue;
        for (const ps of v.propSets ?? []) {
          if (ps.kind !== 'bench') continue;
          for (const p of ps.placements) {
            if ((p.pos.x - origin.x) ** 2 + (p.pos.z - origin.z) ** 2 > 81) continue;
            const b = this.#bench(v, ps, p);
            consider({ bench: b }, b.world);
          }
        }
      }
    }
    if (hooks.player?.drive && hooks.physics?.vehicles?.takeCityCar) {
      // City cars: parked ones (street props with a model) and traffic driving past.
      const R2 = (REACH + 8) ** 2;
      for (const v of this.entities.views.values()) {
        if (v.kind !== 'city') continue;
        for (const ps of v.propSets ?? []) {
          if (ps.kind !== 'car' || !ps.size || !ps.spec.asset) continue;
          const s = ps.size;
          for (const p of ps.placements) {
            if ((p.pos.x - origin.x) ** 2 + (p.pos.z - origin.z) ** 2 > R2) continue;
            _m.multiplyMatrices(v.object.matrixWorld, p.m);
            const box = new THREE.Box3(new THREE.Vector3(-s.x / 2, 0, -s.z / 2), new THREE.Vector3(s.x / 2, s.y, s.z / 2)).applyMatrix4(_m);
            consider({ cityCar: { view: v, prop: 'car', idx: p.idx } }, box);
          }
        }
        for (const m of v.movers?.candidates() ?? []) {
          if (m.prop !== 'traffic' || (m.pos.x - origin.x) ** 2 + (m.pos.z - origin.z) ** 2 > R2) continue;
          const half = new THREE.Vector3(m.size.x / 2, 0, m.size.z / 2);
          consider({ cityCar: { view: v, prop: 'traffic', idx: m.idx } }, new THREE.Box3(m.pos.clone().sub(half), m.pos.clone().add(half).setY(m.pos.y + m.size.y)));
        }
      }
    }
    // The physics ray is exact: it picks the object hit, and a different object in front hides ours.
    let ph = null;
    try {
      ph = hooks.physics?.ready ? hooks.physics.raycast(origin, _dir, maxDist) : null;
    } catch {
      ph = null;
    }
    if (ph?.entityId) {
      const rec = this.recs.get(ph.entityId);
      const point = ph.point ? _v.copy(ph.point) : null;
      if (rec && this.#usable(rec) && (!point || point.distanceTo(eye) <= REACH)) best = { rec, dist: ph.distance };
      else if (best && ph.distance < best.dist - 0.3 && best.rec?.id !== ph.entityId) best = null;
    }
    return best;
  }

  /** A city bench as a seat: an Object3D at its transform and its local bounds. */
  #bench(view, ps, p) {
    const key = `${view.entity.id}:${p.idx}`;
    let b = this.benches.get(key);
    if (!b || b.ps !== ps || b.sized !== !!ps.size) {
      const object = new THREE.Object3D();
      view.object.updateMatrixWorld(true);
      _m.multiplyMatrices(view.object.matrixWorld, p.m).decompose(object.position, object.quaternion, object.scale);
      object.updateMatrixWorld(true);
      const s = object.scale.x || 1;
      const size = ps.size ? ps.size.clone() : new THREE.Vector3(1.8 / s, 0.9 / s, 0.6 / s);
      const box = new THREE.Box3(new THREE.Vector3(-size.x / 2, 0, -size.z / 2), new THREE.Vector3(size.x / 2, size.y, size.z / 2));
      b = { object, box, world: box.clone().applyMatrix4(object.matrixWorld), ps, sized: !!ps.size };
      this.benches.set(key, b);
      if (this.benches.size > 400) this.benches.delete(this.benches.keys().next().value);
    }
    return b;
  }

  // ---- prompt ---------------------------------------------------------------------

  #promptFor() {
    if (this.custom) return this.custom;
    const ph = hooks.physics;
    const ride = hooks.player?.vehicle;
    if (ride) return ['E', ride.leave ?? (ride.kind === 'mount' ? 'Get off' : 'Get out'), ride.kind === 'craft' ? ride.hint ?? '' : ride.kind === 'mount' ? 'W · Shift run · A/D turn' : ride.seatIndex ? '' : 'WASD drive · Space handbrake · P view'];
    if (this.seated || hooks.player?.busy?.()) return ['E', 'Stand up', ''];
    if (ph?.holding?.()) return this.charge !== null ? ['', 'Release to throw', ''] : ['E', 'Drop', 'Click · Throw'];
    const t = this.target;
    if (!t) return null;
    if (t.bench) return ['E', 'Sit', ''];
    if (t.cityCar) return ['E', 'Drive', ''];
    const e = t.rec.view.entity;
    switch (t.rec.type) {
      case 'mover':
        if (e.interact.locked && !hooks.game?.usable?.(e.id)) return ['', `${cap(noun(e, 'it'))} is locked`, ''];
        return ['E', moverLoops(e) ? `${moverOn(e) ? 'Stop' : 'Start'} ${noun(e, 'it')}` : `Use ${noun(e, 'it')}`, ''];
      case 'use':
        return ['E', `Use ${noun(e, 'it')}`, ''];
      case 'door':
        if (e.interact.locked) return ['', `${cap(noun(e, 'door'))} is locked`, ''];
        return ['E', `${e.state?.open ? 'Close' : 'Open'} ${noun(e, 'door')}`, ''];
      case 'switch':
        return ['E', `Use ${noun(e, 'switch')}`, ''];
      case 'light':
        return ['E', `Turn ${isOn(e) ? 'off' : 'on'} ${noun(e, 'light')}`, ''];
      case 'seat':
        return ['E', 'Sit', ''];
      case 'pickup':
        return ['E', `Pick up ${noun(e, '')}`.trim(), ''];
      case 'vehicle':
      case 'mount':
        return [...(ph?.vehicles?.label?.(e.id) ?? ['E', t.rec.type === 'mount' ? 'Ride' : 'Drive']), ''];
    }
    return null;
  }

  #showPrompt() {
    const p = this.#promptFor();
    const key = p ? p.join('|') : '';
    if (key === this.shown) return;
    this.shown = key;
    document.getElementById('crosshair')?.classList.toggle('interact', !!this.target);
    this.el.classList.toggle('show', !!p);
    if (!p) return;
    this.keyEl.textContent = p[0];
    this.keyEl.hidden = !p[0];
    this.textEl.textContent = p[1];
    this.extraEl.textContent = p[2];
    this.el.classList.toggle('muted', !p[0]);
  }
}

// ---- focus mode: interaction section -------------------------------------------------

const TYPES = [['none', 'None'], ['mover', 'Moves'], ['door', 'Door'], ['switch', 'Switch'], ['light', 'Light'], ['seat', 'Seat'], ['pickup', 'Pick up'], ['vehicle', 'Drive'], ['mount', 'Ride']];

/**
 * The "Interaction" section of the focus panel for an object: choose its type, door options,
 * and wire a switch to doors and lights nearby. edit(set) sends an update_entity edit
 * (focus.js #edit); rerender() redraws the panel after the change has arrived.
 */
export function interactPanel(e, { entities, edit, rerender = () => {} }) {
  const el = (tag, props = {}, children = []) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...children);
    return n;
  };
  const pick = (set) => {
    edit(set);
    setTimeout(rerender, 350);
  };
  const chips = (options, isOn, onPick) => el('div', { className: 'f-chips' }, options.map(([k, text]) => el('button', { textContent: text, className: isOn(k) ? 'on' : '', onclick: (ev) => (ev.currentTarget.blur(), onPick(k)) })));
  const row = (title, content) => el('div', { className: 'f-section' }, [el('div', { className: 'f-label', textContent: title }), content]);
  // A typed value beside the chips (Enter or leaving the box applies it): any distance, angle or time.
  const custom = (value, unit, onSet, { step = 'any', min = null, max = null, title = '' } = {}) => {
    const box = el('input', { type: 'number', step, value: String(value), title: title || `Any value in ${unit}`, style: 'width: 64px' });
    box.addEventListener('keydown', (ev) => {
      ev.stopPropagation(); // typing here is not a game key
      if (ev.key === 'Enter') box.blur();
    });
    box.addEventListener('change', () => {
      const v = parseFloat(box.value);
      if (Number.isFinite(v) && v !== 0) onSet(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)));
    });
    return el('span', { style: 'display: inline-flex; align-items: center; gap: 4px' }, [box, el('span', { className: 'f-sub', textContent: unit })]);
  };
  const withCustom = (chipRow, extra) => (chipRow.append(extra), chipRow);
  const i = e.interact ?? { type: 'none' };
  const out = el('div', { className: 'i-panel' });
  out.append(row('Interaction', chips(TYPES, (k) => k === i.type, (k) => k !== i.type && pick({ interact: { type: k, ...(k === 'switch' ? { targets: [] } : k === 'mover' ? { motions: [{ slide: [0, 0.5, 0] }] } : {}) } }))));
  if (i.type === 'mover') {
    // The first motion is edited here (the assistant can give an object several).
    const m = i.motions?.[0] ?? {};
    const setMotion = (next) => pick({ interact: { ...i, motions: [next, ...(i.motions ?? []).slice(1)] } });
    const keep = { ...(m.parts ? { parts: m.parts } : {}), ...(m.node ? { node: m.node } : {}) };
    const kind = m.rotate ? 'rotate' : m.scale !== undefined && !m.slide ? 'scale' : 'slide';
    const axisOf = (v) => (Array.isArray(v) ? ['x', 'y', 'z'][v.map(Math.abs).indexOf(Math.max(...v.map(Math.abs)))] : v ?? 'y');
    const axis = kind === 'rotate' ? axisOf(m.rotate.axis) : kind === 'slide' ? axisOf(m.slide) : 'y';
    const dist = kind === 'slide' ? m.slide[['x', 'y', 'z'].indexOf(axis)] : 0;
    const along = (a, d) => ['x', 'y', 'z'].map((k) => (k === a ? d : 0));
    out.append(row('Motion', chips([['rotate', 'Turns'], ['slide', 'Slides'], ['scale', 'Grows']], (k) => k === kind,
      (k) => k !== kind && setMotion({ ...keep, ...(k === 'rotate' ? { rotate: { axis: 'y', angle: 90 } } : k === 'slide' ? { slide: [0, 0.5, 0] } : { scale: 2 }) }))));
    if (kind !== 'scale') {
      out.append(row(kind === 'rotate' ? 'About axis' : 'Along', chips([['x', 'X (side)'], ['y', 'Y (up)'], ['z', 'Z (front)']], (k) => k === axis,
        (k) => setMotion(kind === 'rotate' ? { ...m, rotate: { ...m.rotate, axis: k } } : { ...m, slide: along(k, dist || 0.5) }))));
    }
    if (kind === 'rotate') {
      out.append(row('Angle', withCustom(
        chips([-180, -90, -45, 45, 90, 180, 360].map((n) => [n, `${n}\u00b0`]), (n) => n === (m.rotate.angle ?? 90), (n) => setMotion({ ...m, rotate: { ...m.rotate, angle: n } })),
        custom(m.rotate.angle ?? 90, '\u00b0', (v) => setMotion({ ...m, rotate: { ...m.rotate, angle: Math.round(v * 10) / 10 } }), { step: '1', min: -36000, max: 36000, title: 'Any angle in degrees, then Enter' }),
      )));
      out.append(row('Pivot', chips(['center', 'left', 'right', 'bottom', 'top', 'front', 'back'].map((k) => [k, cap(k)]), (k) => k === (Array.isArray(m.rotate.pivot) ? '' : m.rotate.pivot ?? 'center'), (k) => setMotion({ ...m, rotate: { ...m.rotate, pivot: k } }))));
    } else if (kind === 'slide') {
      const len = (n) => (Math.abs(n) < 1 ? `${Math.round(n * 100)} cm` : `${n} m`);
      out.append(row('Distance', withCustom(
        chips([-2, -1, -0.5, -0.25, -0.1, 0.1, 0.25, 0.5, 1, 2, 4].map((n) => [n, len(n)]), (n) => n === dist, (n) => setMotion({ ...m, slide: along(axis, n) })),
        custom(dist || 0.5, 'm', (v) => setMotion({ ...m, slide: along(axis, Math.round(v * 1000) / 1000) }), { step: '0.01', title: 'Any distance in meters (minus: the other way), then Enter' }),
      )));
    } else {
      out.append(row('To size', chips([0.25, 0.5, 1.5, 2, 3].map((n) => [n, `${n}x`]), (n) => n === m.scale, (n) => setMotion({ ...m, scale: n }))));
    }
    out.append(row('Loop', chips([['none', 'When used'], ['pingpong', 'Back and forth'], ['continuous', 'Round and round']], (k) => k === (i.loop ?? 'none'), (k) => pick({ interact: { ...i, loop: k }, state: {} }))));
    out.append(row('Time', withCustom(
      chips([0.5, 1.5, 3, 6, 12].map((n) => [n, `${n} s`]), (n) => n === (i.duration ?? DEFAULT_MOVE), (n) => pick({ interact: { ...i, duration: n } })),
      custom(i.duration ?? DEFAULT_MOVE, 's', (v) => pick({ interact: { ...i, duration: Math.round(v * 100) / 100 } }), { step: '0.1', min: 0.05, max: 600, title: 'Any time in seconds, then Enter' }),
    )));
    out.append(row('By hand', chips([['free', 'E works it'], ['locked', 'Locked']], (k) => (k === 'locked') === !!i.locked, (k) => pick({ interact: { ...i, locked: k === 'locked' } }))));
    if (moverLoops(e)) out.append(row('Now', chips([['on', 'Running'], ['off', 'Stopped']], (k) => (k === 'on') === moverOn(e), (k) => pick({ state: { on: k === 'on', ...(k === 'on' ? { at: Date.now() } : {}) } }))));
    else out.append(row('Now', chips(moverStops(e).map((_, n) => [n, n === 0 ? 'Start' : n === moverStops(e).length - 1 ? 'End' : `Stop ${n}`]), (n) => n === moverPos(e), (n) => pick({ state: { pos: n } }))));
    if ((i.motions?.length ?? 0) > 1) out.append(el('div', { className: 'f-note', textContent: `${i.motions.length} motions; the first one is shown here.` }));
  } else if (i.type === 'door') {
    out.append(row('Door', chips([['left', 'Hinge left'], ['right', 'Hinge right'], ['swing', 'Swing'], ['slide', 'Slide'], ['lift', 'Lift'], ['locked', 'Locked']],
      (k) => k === (i.hinge ?? 'right') || k === (i.motion ?? 'swing') || (k === 'locked' && !!i.locked),
      (k) => pick({ interact: { ...i, ...(k === 'locked' ? { locked: !i.locked } : ['left', 'right'].includes(k) ? { hinge: k } : { motion: k }) } }))));
    out.append(row('Now', chips([['open', 'Open'], ['closed', 'Closed']], (k) => (k === 'open') === !!e.state?.open, (k) => pick({ state: { ...(e.state ?? {}), open: k === 'open' } }))));
  } else if (i.type === 'light' || i.type === 'switch') {
    out.append(row('Now', chips([['on', 'On'], ['off', 'Off']], (k) => (k === 'on') === isOn(e), (k) => pick({ state: { ...(e.state ?? {}), on: k === 'on' } }))));
  } else if (i.type === 'seat') {
    out.append(row('Seats', chips([1, 2, 3, 4, 6].map((n) => [n, String(n)]), (n) => n === (i.seats ?? 1), (n) => pick({ interact: { ...i, seats: n } }))));
  }
  if (i.type === 'switch') {
    // Wire it: every door, light and switch within 80 m, nearest first.
    const [x, , z] = e.position;
    const near = [...entities.views.values()]
      .map((v) => v.entity)
      .filter((t) => t?.kind === 'object' && t.id !== e.id && ['door', 'light', 'switch', 'mover'].includes(t.interact?.type) && Math.hypot(t.position[0] - x, t.position[2] - z) < 80)
      .sort((a, b) => Math.hypot(a.position[0] - x, a.position[2] - z) - Math.hypot(b.position[0] - x, b.position[2] - z))
      .slice(0, 16);
    const targets = i.targets ?? [];
    out.append(row('Controls', near.length
      ? chips(near.map((t) => [t.id, `${t.interact.type === 'door' ? '🚪' : t.interact.type === 'light' ? '💡' : t.interact.type === 'mover' ? '↕' : '🔘'} ${t.name ?? t.id}`]), (id) => targets.includes(id),
        (id) => pick({ interact: { ...i, targets: targets.includes(id) ? targets.filter((t) => t !== id) : [...targets, id] } }))
      : el('div', { className: 'f-note', textContent: 'No doors or lights nearby. Give something the Door or Light interaction first.' })));
    out.append(row('Targets', chips([['toggle', 'Each use flips them'], ['open', 'They follow the switch']], (k) => k === (i.action === 'on' ? 'open' : i.action ?? 'toggle'), (k) => pick({ interact: { ...i, action: k } }))));
  }
  // Drive / Ride: how it moves (control-panel.js: ground, air, water... speed, climb).
  if (i.type === 'vehicle' || i.type === 'mount') out.append(...controlRows(e, { el, chips, row, pick }));
  // Game rules that mention this object (game.js), each with a delete button.
  const rules = hooks.game?.rulesFor?.(e.id) ?? [];
  if (rules.length) {
    const list = el('div', { className: 'i-rules' }, rules.map((r) => el('div', { className: 'i-rule' }, [
      el('span', { textContent: r.text ?? r.id, title: r.id }),
      el('button', { textContent: '\u00d7', title: 'Delete this rule', onclick: () => (hooks.game.removeRule(r.id), setTimeout(rerender, 350)) }),
    ])));
    out.append(row('Rules', list));
  }
  return out;
}

// ---- helpers --------------------------------------------------------------------------

/** Bounds of nodes in root's local space (before root's own transform). */
function localBox(root, nodes) {
  root.updateMatrixWorld(true);
  _inv.copy(root.matrixWorld).invert();
  const box = new THREE.Box3();
  for (const n of nodes) {
    n.traverse((o) => {
      if (!o.isMesh || !o.geometry?.attributes?.position) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      box.union(_b.copy(o.geometry.boundingBox).applyMatrix4(_m.multiplyMatrices(_inv, o.matrixWorld)));
    });
  }
  return box;
}

/**
 * Nodes that turn about an axis through a point, or slide by an offset (both in root's local
 * space), converted once into each node's parent space.
 */
function makeRig(root, nodes, point, axis, offset) {
  root.updateMatrixWorld(true);
  return nodes.map((node) => {
    node.matrixAutoUpdate = true;
    const toParent = new THREE.Matrix4().copy(node.parent.matrixWorld).invert().multiply(root.matrixWorld);
    const P = point.clone().applyMatrix4(toParent);
    return {
      node,
      pos: node.position.clone(),
      quat: node.quaternion.clone(),
      S: node.scale.clone(),
      P,
      A: axis.clone().transformDirection(toParent),
      D: offset ? point.clone().add(offset).applyMatrix4(toParent).sub(P) : null,
    };
  });
}

function poseRig(rig, angle, k) {
  for (const r of rig) {
    if (r.D) {
      r.node.position.copy(r.pos).addScaledVector(r.D, k);
      continue;
    }
    _q.setFromAxisAngle(r.A, angle);
    r.node.quaternion.copy(_q).multiply(r.quat);
    r.node.position.copy(r.pos).sub(r.P).applyQuaternion(_q).add(r.P);
  }
}

function resetRig(rig) {
  for (const r of rig) {
    r.node.position.copy(r.pos);
    r.node.quaternion.copy(r.quat);
    if (r.S) r.node.scale.copy(r.S);
  }
}

/**
 * A mover group at k of its way (0 start .. 1 end; a continuous one keeps counting): turned by
 * angle * k about its pivot, shifted by slide * k, scaled toward its factor. Also writes the
 * same turn and shift in the object's own space to g.q / g.t (and the scale to g.sk) for physics.
 */
function poseMover(g, k, continuous) {
  const kk = continuous ? k - Math.floor(k) : k; // slides and scales start over each cycle
  const angle = continuous ? (g.angle * k) % (Math.PI * 2) : g.angle * k;
  if (g.sk) g.sk.set(1 + (g.scale.x - 1) * kk, 1 + (g.scale.y - 1) * kk, 1 + (g.scale.z - 1) * kk);
  for (const r of g.rig) {
    _q.setFromAxisAngle(r.A, angle);
    r.node.quaternion.copy(_q).multiply(r.quat);
    _v.copy(r.pos).sub(r.P);
    if (g.sk) _v.multiply(g.sk);
    r.node.position.copy(_v.applyQuaternion(_q)).add(r.P);
    if (r.D) r.node.position.addScaledVector(r.D, kk);
    if (g.sk) r.node.scale.copy(r.S).multiply(g.sk);
  }
  g.q.setFromAxisAngle(g.axis, angle);
  g.t.copy(g.pivot).applyQuaternion(g.q).negate().add(g.pivot);
  if (g.slide) g.t.addScaledVector(g.slide, kk);
}

function materialsOf(node) {
  const out = [];
  node?.traverse((o) => {
    if (o.isMesh && o.material) out.push(...(Array.isArray(o.material) ? o.material : [o.material]));
  });
  return out;
}

function countMeshes(node) {
  let n = 0;
  node.traverse((o) => o.isMesh && n++);
  return n;
}

function isAncestor(a, b) {
  for (let p = b.parent; p; p = p.parent) if (p === a) return true;
  return false;
}

/** "Door_L", "door.left", "LeftGate" -> 'left'. */
function sideOf(name) {
  if (/left|(^|[^a-z])l(\d*)$/i.test(name)) return 'left';
  if (/right|(^|[^a-z])r(\d*)$/i.test(name)) return 'right';
  return null;
}

const noun = (e, fallback) => {
  const n = e.name?.trim();
  return n && n.length <= 24 ? n.toLowerCase() : fallback;
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const strip = (e) => {
  const { state, interact, ...rest } = e;
  return rest;
};

/** JSON with sorted keys (entities from the server may list fields in another order). */
function stable(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}
