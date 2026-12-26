// Game rules, client half. The server runs the rules (server/rules.js); this side
//   - tells it when the local walking player steps into or out of a rule's zone, or touches a
//     rule's object: { t: 'event', rule, kind: 'enter' | 'leave' | 'touch' } (the server checks it);
//   - does what the server sends back in { t: 'game', ... }: messages and banners (say), effects
//     (fx), teleports (warp), respawns, launches (the player, or a pickup this client then
//     simulates) and the timers on screen;
//   - shows the small game HUD: counters (score, keys...), the running timer and messages.
// It sets hooks.game: interact.js asks it which objects a rule makes usable with E, and the focus
// panel lists and deletes the rules that mention an object.

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { spawnRing, burst, flash, pillar } from './fx.js';

const CHECK_EVERY = 1 / 15; // s between zone / touch checks
const TOUCH_RANGE = 60; // m: objects farther than this are not checked
const _box = new THREE.Box3();
const _v = new THREE.Vector3();

export class Game {
  /** scene, entities (entities.js), send(msg), speak(text), myName() -> this player's name. */
  constructor({ scene, entities, send, speak = () => {}, myName = () => null }) {
    this.scene = scene;
    this.entities = entities;
    this.send = send;
    this.speak = speak;
    this.myName = myName;
    this.rules = [];
    this.vars = {};
    this.pvars = {};
    this.timers = {};
    this.inside = new Map(); // rule id -> the player is in its zone
    this.touching = new Map(); // rule id -> when the touch was last sent (0 = not touching)
    this.timer = 0;
    this.home = null; // where the player first stood: the respawn point until a checkpoint is set
    this.settle = 0; // s after a warp during which zones are only noted, not reported
    this.usableIds = new Set();
    this.watchers = new Map(); // "<kind>|<id>|<radius>" -> { kind, id, radius, fns, inside, last } (script subscriptions)
    this.counters = new Map(); // HUD counters set by scripts: name -> value

    const el = (id, parent = document.body) => {
      const n = document.createElement('div');
      n.id = id;
      parent.append(n);
      return n;
    };
    this.hudEl = el('game-hud');
    this.timerEl = el('game-timer', this.hudEl);
    this.varsEl = el('game-vars', this.hudEl);
    this.msgEl = el('game-msg');
    this.bannerEl = el('game-banner');
    this.msgTimer = null;
    this.bannerTimer = null;
    hooks.game = this;
  }

  // ---- hooks.game (interact.js, focus panel) ----------------------------------------------

  /** A rule or a subscriber listens to E on this object, so it is usable whatever its type. */
  usable(id) {
    return this.usableIds.has(id) || this.watchers.has(`use|${id}|0`);
  }

  /** A rule (server/rules.js) listens to E on it. */
  ruled(id) {
    return this.usableIds.has(id);
  }

  /** Someone subscribed to this event of this object with on(). */
  watching(kind, id) {
    return this.watchers.has(`${kind}|${id}|0`);
  }

  // ---- events for scripts (exposed through hooks.interact.on) ---------------------------------

  /**
   * Subscribe to an event of an object. kind: 'use' (a player pressed E on it; it becomes usable),
   * 'touch' (a walking player touches or stands on it), 'enter' / 'leave' (a walking player and the
   * sphere of opts.radius meters, default 2.5, around it), 'state' (its replicated state changed).
   * use / touch / enter / leave are seen by the client of the player who did it, checked by the
   * server (distance, rate) and then delivered to every client, so fn runs for everybody:
   * fn({ kind, id, player: { id, name }, local }) with local = it was this client's player.
   * 'state' is delivered where the change arrives: fn({ kind, id, state }). Returns an unsubscribe function.
   */
  on(kind, id, fn, { radius = 2.5 } = {}) {
    const zone = kind === 'enter' || kind === 'leave';
    // enter and leave of the same sphere share one watcher (one inside flag).
    const key = zone ? `zone|${id}|${radius}` : `${kind}|${id}|0`;
    let w = this.watchers.get(key);
    if (!w) this.watchers.set(key, (w = { kind: zone ? 'zone' : kind, id, radius, fns: new Set(), inside: undefined, last: 0 }));
    const entry = { kind, fn };
    w.fns.add(entry);
    return () => {
      w.fns.delete(entry);
      if (!w.fns.size) this.watchers.delete(key);
    };
  }

  /** Deliver an event to its subscribers. */
  emit(kind, id, detail = {}) {
    for (const w of this.watchers.values()) {
      if (w.id !== id || (w.kind === 'zone' ? (kind !== 'enter' && kind !== 'leave') || (detail.r !== undefined && detail.r !== w.radius) : w.kind !== kind)) continue;
      for (const e of [...w.fns]) {
        if (e.kind !== kind) continue;
        try {
          e.fn({ kind, id, ...detail });
        } catch (err) {
          console.error('[game] event handler', err);
        }
      }
    }
  }

  /** The local player did something a subscriber listens to: ask the server to check and pass it on. */
  report(kind, id, r) {
    this.send({ t: 'event', kind, id, ...(r !== undefined ? { r } : {}) });
  }

  /** Rules that mention the object: [{ id, text }]. */
  rulesFor(id) {
    return this.rules.filter((r) => refs(r).has(id)).map((r) => ({ id: r.id, text: r.text }));
  }

  removeRule(id) {
    this.send({ t: 'rule', remove: id });
  }

  // ---- from the server ---------------------------------------------------------------------

  /** The world as it arrives (welcome): rules and counters. */
  load(world) {
    this.setRules(world.rules ?? []);
    this.setVars(world.vars ?? {}, world.pvars ?? {});
  }

  /** Ops of kind 'rules' and 'vars' (and 'clear'). True when the op was one of ours. */
  applyOp(op) {
    if (op.kind === 'rules') return this.setRules(op.rules), true;
    if (op.kind === 'vars') return this.setVars(op.vars, op.pvars), true;
    if (op.kind === 'clear') {
      this.setRules([]);
      this.setVars({}, {});
      this.timers = {};
    }
    return false;
  }

  setRules(rules) {
    this.rules = rules;
    this.usableIds = new Set(rules.filter((r) => r.when.on === 'use').map((r) => r.when.target));
    const ids = new Set(rules.map((r) => r.id));
    for (const k of [...this.inside.keys()]) if (!ids.has(k)) this.inside.delete(k);
    for (const k of [...this.touching.keys()]) if (!ids.has(k)) this.touching.delete(k);
  }

  setVars(vars, pvars) {
    this.vars = vars ?? {};
    this.pvars = pvars ?? {};
    this.#renderVars();
  }

  /** { t: 'game', ... } */
  onMessage(m) {
    if (m.timers) this.timers = m.timers;
    if (m.ev) this.emit(m.ev.kind, m.ev.id, { player: { id: m.ev.by, name: m.ev.name }, local: m.ev.name === this.myName(), ...(m.ev.r !== undefined ? { r: m.ev.r } : {}) });
    if (m.say) this.#say(m.say);
    if (m.fx) this.#fx(m.fx);
    if (m.warp) this.#warp(m.warp.p);
    if (m.respawn && this.home) this.#warp(this.home.toArray());
    if (m.launch) {
      if (m.launch.id) hooks.physics?.launchBody?.(m.launch.id, m.launch.v);
      else hooks.player?.launch?.(m.launch.v);
    }
  }

  // ---- per frame ----------------------------------------------------------------------------

  update(dt) {
    this.#renderTimer();
    const player = hooks.player;
    if (!player?.walking) return;
    if (!this.home && player.grounded) this.home = player.position.clone();
    this.settle = Math.max(0, this.settle - dt);
    this.timer += dt;
    if (this.timer < CHECK_EVERY) return;
    this.timer = 0;
    if ((!this.rules.length && !this.watchers.size) || player.vehicle) return;
    const feet = player.position;
    const now = performance.now();
    for (const w of this.watchers.values()) {
      if (w.kind === 'zone') {
        const c = this.#zoneCenter({ of: w.id });
        if (!c) continue;
        const inside = feet.distanceTo(c) <= w.radius;
        const was = w.inside;
        w.inside = inside;
        if (was === undefined || was === inside || this.settle > 0) continue;
        this.report(inside ? 'enter' : 'leave', w.id, w.radius);
      } else if (w.kind === 'touch') {
        if (!this.#touches(w.id, feet)) w.last = 0;
        else if (!w.last || now - w.last >= 1000) {
          w.last = now;
          this.report('touch', w.id);
        }
      }
    }
    for (const rule of this.rules) {
      const w = rule.when;
      if (w.on === 'enter' || w.on === 'leave') {
        const c = this.#zoneCenter(w.zone);
        if (!c) continue;
        const inside = inZone(w.zone, c, feet);
        const was = this.inside.get(rule.id);
        this.inside.set(rule.id, inside);
        // The first look at a zone, and arriving by teleport, only note where the player is.
        if (was === undefined || was === inside || this.settle > 0) continue;
        if ((w.on === 'enter') === inside) this.send({ t: 'event', rule: rule.id, kind: w.on });
      } else if (w.on === 'touch') {
        const touching = this.#touches(w.target, feet);
        const last = this.touching.get(rule.id) ?? 0;
        if (!touching) {
          if (last) this.touching.set(rule.id, 0);
          continue;
        }
        // On first contact, and again while it lasts (lava keeps burning).
        if (!last || now - last >= Math.max(0.25, rule.cooldown ?? 1) * 1000) {
          this.touching.set(rule.id, now);
          this.send({ t: 'event', rule: rule.id, kind: 'touch' });
        }
      }
    }
  }

  /** Center of a zone in world space (around an object: where it is drawn now). */
  #zoneCenter(z) {
    if (!z) return null;
    if (z.of) {
      const view = this.entities.views.get(z.of);
      if (view?.kind !== 'object') return null;
      const o = z.at ?? [0, 0, 0];
      return _v.copy(view.object.position).add(new THREE.Vector3(o[0], o[1], o[2])).clone();
    }
    const a = z.at ?? [0, 0, 0];
    return new THREE.Vector3(a[0], this.entities.ground(a[0], a[2]) + a[1], a[2]);
  }

  /** The player's body touches (or stands on) the object: its real collider, else its bounds. */
  #touches(id, feet) {
    const view = this.entities.views.get(id);
    if (view?.kind !== 'object' || view.entity?.state?.gone || !view.object.visible) return false;
    if (view.object.position.distanceToSquared(feet) > TOUCH_RANGE * TOUCH_RANGE) return false;
    const hit = hooks.physics?.ready ? hooks.physics.touching?.(id, 0.12) : null;
    if (hit !== null && hit !== undefined) return hit;
    _box.setFromObject(view.object);
    if (_box.isEmpty()) return false;
    return feet.x > _box.min.x - 0.42 && feet.x < _box.max.x + 0.42 && feet.z > _box.min.z - 0.42 && feet.z < _box.max.z + 0.42 && feet.y + 1.8 > _box.min.y - 0.1 && feet.y < _box.max.y + 0.12;
  }

  #warp(p) {
    const player = hooks.player;
    if (!player) return;
    if (player.warp) player.warp(p);
    else player.teleport?.(p, null);
    // Arriving inside a zone is not "entering" it (two teleporters would bounce forever).
    this.settle = 0.4;
    this.inside.clear();
    for (const w of this.watchers.values()) w.inside = undefined;
  }

  // ---- HUD and player primitives for scripts (exposed through hooks.interact) -----------------

  /** A line of text (style 'info'), or a banner (style 'announce' | 'win' | 'lose'), for `seconds`. */
  message(text, { style = 'info', seconds = 4, speak = false } = {}) {
    this.#say({ text: String(text).slice(0, 240), style, seconds, speak });
  }

  /** Show a named counter on the HUD ("score 3"); value null takes it away. Local to this client. */
  counter(name, value) {
    if (value === null || value === undefined) this.counters.delete(name);
    else this.counters.set(name, value);
    this.#renderVars();
  }

  /**
   * Show a timer on the HUD. spec: { running = true, elapsed = 0 (s), countdown (s) } starts it
   * from `elapsed` now; { running: false, elapsed } freezes it; null removes it. Local to this client.
   */
  setTimer(name, spec) {
    if (!spec) delete this.timers[name];
    else this.timers[name] = { running: spec.running ?? true, t0: this.#now(), elapsed: (spec.elapsed ?? 0) * 1000, ...(spec.countdown ? { countdown: spec.countdown } : {}) };
    this.#renderVars();
  }

  /** Seconds on a HUD timer (0 when there is none). */
  timerValue(name) {
    const t = this.timers[name];
    return t ? (t.running ? t.elapsed + (this.#now() - t.t0) : t.elapsed) / 1000 : 0;
  }

  /** Put the local player's feet at p = [x, y, z] (world space). Zones the player lands in do not fire "enter". */
  teleport(p) {
    this.#warp(p);
  }

  // ---- HUD ---------------------------------------------------------------------------------------

  #say({ text, style = 'info', seconds = 4, speak }) {
    const big = style !== 'info';
    const el = big ? this.bannerEl : this.msgEl;
    el.textContent = text;
    el.className = `show ${style}`;
    clearTimeout(big ? this.bannerTimer : this.msgTimer);
    const t = setTimeout(() => (el.className = ''), Math.max(1, seconds) * 1000);
    if (big) this.bannerTimer = t;
    else this.msgTimer = t;
    if (speak) this.speak(text);
  }

  #fx({ name, p, color }) {
    const at = new THREE.Vector3(p[0], p[1], p[2]);
    if (name === 'burst') burst(this.scene, at.setY(at.y + 0.6), color);
    else if (name === 'flash') flash(this.scene, at, color);
    else if (name === 'beam') pillar(this.scene, at, color);
    else spawnRing(this.scene, at, 2.2);
  }

  #renderVars() {
    const mine = this.pvars[this.myName()] ?? {};
    const parts = [...Object.entries(mine), ...Object.entries(this.vars).filter(([k]) => !(k in mine)), ...this.counters].map(([k, v]) => `${k} ${v}`);
    // With several players scoring: a short board, best first.
    const board = Object.entries(this.pvars).filter(([, v]) => v.score !== undefined);
    const others = board.length > 1 ? board.sort((a, b) => b[1].score - a[1].score).slice(0, 5).map(([n, v]) => `${n} ${v.score}`).join(' · ') : '';
    this.varsEl.textContent = parts.join(' · ');
    this.varsEl.title = others;
    this.varsEl.dataset.board = others;
    this.hudEl.classList.toggle('show', parts.length > 0 || Object.keys(this.timers).length > 0);
  }

  #renderTimer() {
    const names = Object.keys(this.timers);
    const name = names.includes('main') ? 'main' : names.find((n) => this.timers[n].running) ?? names[0];
    let text = '';
    if (name) {
      const t = this.timers[name];
      let s = (t.running ? t.elapsed + (this.#now() - t.t0) : t.elapsed) / 1000;
      if (t.countdown) s = Math.max(0, t.countdown - s);
      text = `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
    }
    if (text !== this.timerText) {
      this.timerText = text;
      this.timerEl.textContent = text;
      this.hudEl.classList.toggle('show', !!text || this.varsEl.textContent !== '');
    }
  }

  /** Server time in ms (the shared clock main.js syncs). */
  #now() {
    return (this.entities.clock?.() ?? Date.now() / 1000) * 1000;
  }
}

/** Point p (feet) is in zone z centered at c: a sphere, or a box standing on c. */
function inZone(z, c, p) {
  if (z.size) return Math.abs(p.x - c.x) <= z.size[0] / 2 && Math.abs(p.z - c.z) <= z.size[2] / 2 && p.y >= c.y - 0.5 && p.y <= c.y + z.size[1];
  return p.distanceTo(c) <= (z.radius ?? 2.5);
}

/** Every entity id a rule mentions. */
function refs(rule) {
  const ids = new Set();
  const w = rule.when;
  for (const id of [w.target, w.item, w.zone?.of]) if (id) ids.add(id);
  for (const c of rule.if ?? []) if (c.target) ids.add(c.target);
  for (const a of rule.do) {
    for (const id of [a.target, a.template]) if (id) ids.add(id);
    if (typeof a.to === 'string' && (a.action === 'teleport' || a.action === 'checkpoint')) ids.add(a.to);
  }
  return ids;
}
