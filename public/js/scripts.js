// Scripting, browser half: the host of the script sandbox (docs/scripting.md, docs/script-api.md).
//
// The scripts themselves run in a Web Worker (script-worker.js) that sees no DOM and no network.
// Once per frame this class sends it a tick (the world as scripts may see it) and applies the
// commands that came back, against the engine's modules: physics.js (bodies, rays, capsule moves),
// player.js (teleport, launch, abilities, the seat and camera of something a player controls),
// interact.js / game.js (E on an object, built-in movers, the HUD), fx.js, and a tiny synth.
//
// Authority: a script instance runs on ONE machine: the client of the player who controls its
// entity (entity.control), else the host client the server names. Only that machine's worker runs
// it, so nothing a script writes can disagree between players. What it writes is replicated:
//   - moving objects: { t: 'body', sc: 1, id, p, q } to the others, who follow 150 ms behind;
//   - variables, events, effects, sound, UI, things done to other players: the `script` channel
//     ({ t: 'script', b: [items] }), checked and rate-limited by the server (server/scripts.js);
//   - spawns, environment changes: asked of the server, which applies them as normal world ops.
// A worker that does not answer a tick within TICK_TIMEOUT is terminated and started again; the
// script that hung is found (at once when it hung while starting, else on the second hang, when
// the worker reports each handler before running it), switched off and reported.

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { spawnRing, burst, flash, pillar, beam } from './fx.js';
import { zoneAt } from './zones.js';
import { isTyping } from './controls.js';
import { yawOf } from './pose.js';
import { setMatureContent } from './character.js';
import { resolvePose } from './posing.js';

const TICK_TIMEOUT = 1500; // ms without an answer: the worker is stuck in a script
const SEND_HZ = 15; // poses of moving scripted objects
const NET_HZ = 20; // the script channel
const FOLLOW_DELAY = 150; // ms the followers stay behind the authority
const REST_TIME = 0.5; // s without change before a moving object counts as at rest
const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _box = new THREE.Box3(), _box2 = new THREE.Box3();
const r3 = (n) => Math.round(n * 1000) / 1000;
const r4 = (n) => Math.round(n * 10000) / 10000;

export class Scripts {
  /**
   * scene, camera, entities, controls, env, send(msg), players: Map of the other players
   * (id -> { name }), myId() and myName().
   */
  constructor({ scene, camera, entities, controls, env, send, players, myId, myName }) {
    Object.assign(this, { scene, camera, entities, controls, env, send, players, myId, myName });
    this.defs = {}; // script name -> { source, description, params }
    this.wscripts = [];
    this.vars = { g: {}, p: {}, e: {} };
    this.ctl = {}; // entity id -> { by, o }
    this.host = null;
    this.creator = false;
    this.edit = 'creator';
    this.worker = null;
    this.busy = false; // a tick is out
    this.sentAt = 0;
    this.pendingDt = 0;
    this.inbox = []; // 'out' messages not applied yet
    this.running = new Map(); // instance key -> { script, entity, params (JSON) }
    this.starts = []; // instances to start / stop with the next tick
    this.stops = [];
    this.disabled = new Map(); // script name -> why this machine stopped it
    this.probation = false;
    this.lastMark = null;
    this.kills = 0;
    this.dirty = true;
    this.reconcileIn = 0;
    this.ents = new Map(); // entity id -> what this machine does with it (see #E)
    this.metaSent = new Map();
    this.poseSent = new Map();
    this.boxes = new WeakMap(); // view -> { sig, box }
    this.envSent = '';
    this.events = [];
    this.results = [];
    this.varsIn = [];
    this.outbox = [];
    this.coalesced = new Map(); // key -> item: only the newest value of a variable or UI element goes out
    this.netTimer = 0;
    this.sendTimer = 0;
    this.uses = new Map(); // entity id -> unsubscribe (E on a scripted object)
    this.avatarMotion = new Map(); // player id -> { p, t, v }
    this.pressed = new Set();
    this.buttons = 0;
    this.clicked = 0;
    this.mdx = 0;
    this.mdy = 0;
    this.control = null; // what the local player controls: { id, o, handle }
    this.dying = false;
    this.home = null;
    this.logLocal = []; // the last log lines of scripts running here (debugging, tests)
    this.ms = {}; // script -> ms per tick in the worker (smoothed there)
    this.hostMs = 0; // ms per frame on this thread (smoothed)
    this.roundtrip = 0;
    this.ui = new Ui((id, choice) => {
      this.#net(['menu', id, choice]);
      this.events.push({ k: 'menu', id, choice, player: this.myId() });
    });
    this.synth = new Synth(camera);
    hooks.scripts = this;

    addEventListener('keydown', (e) => this.#keydown(e), true);
    addEventListener('mousedown', (e) => {
      if (document.pointerLockElement) (this.buttons |= e.button === 2 ? 2 : e.button === 0 ? 1 : 0), (this.clicked |= e.button === 2 ? 2 : e.button === 0 ? 1 : 0);
    });
    addEventListener('mouseup', (e) => (this.buttons &= ~(e.button === 2 ? 2 : e.button === 0 ? 1 : 0)));
    addEventListener('mousemove', (e) => {
      if (document.pointerLockElement) (this.mdx += e.movementX), (this.mdy += e.movementY);
    });
    addEventListener('blur', () => (this.buttons = 0));
  }

  // ---- hooks.scripts ---------------------------------------------------------------------------

  /** avatars.js: the seat of the player controlling this scripted entity (in its own frame), or null. */
  seat(id) {
    const c = this.ctl[id], view = this.entities.views.get(id);
    if (!c?.o?.seat || view?.kind !== 'object') return null;
    const s = view.object.scale.x || 1;
    return { object: view.object, point: new THREE.Vector3(c.o.seat[0] / s, c.o.seat[1] / s, c.o.seat[2] / s), yaw: 0 };
  }

  /** Who runs the scripts of this entity: the controlling player, else the host. */
  authorityOf(id) {
    return this.ctl[id]?.by ?? this.host;
  }

  // ---- from the server --------------------------------------------------------------------------

  /** welcome: the world's scripts and variables, who hosts, who controls what. */
  load(world, sc = {}) {
    this.defs = world.scripts ?? {};
    this.wscripts = world.wscripts ?? [];
    this.vars = { g: structuredClone(world.svars?.g ?? {}), p: structuredClone(sc.pvars ?? {}), e: structuredClone(world.svars?.e ?? {}) };
    this.ctl = sc.ctl ?? {};
    this.host = sc.host ?? null;
    this.creator = !!sc.creator;
    this.edit = sc.edit ?? 'creator';
    this.mature = !!(world.mature ?? sc.mature); // mature content (the creator's setting): adult expressions
    this.matureUnavailable = !!sc.matureUnavailable; // a server without WORLD_DEV_ADULT=1 (server/adult.js): no switch for it
    setMatureContent(this.mature);
    this.disabled.clear();
    for (const name of sc.stopped ?? []) this.disabled.set(name, 'stopped on another machine');
    this.ents.clear();
    this.ui.clear();
    if (this.control) this.#dropControl();
    this.#boot(false);
    for (const [id, bag] of Object.entries(this.vars.e)) for (const k of ['#anim', '#face', '#pose']) if (bag[k]) this.#varChanged('e', id, k, bag[k]);
  }

  /** World ops. True when the op was one of ours (main.js then does nothing else with it). */
  applyOp(op) {
    this.dirty = true;
    if (op.kind === 'script') {
      if (op.script) this.defs[op.name] = op.script;
      else delete this.defs[op.name];
      // Hot reload: the new source, and every instance of it running here starts afresh.
      this.disabled.delete(op.name);
      this.worker?.postMessage({ t: 'scripts', defs: { [op.name]: op.script ? op.script.source : null } });
      for (const [key, inst] of this.running) if (inst.script === op.name) (this.running.delete(key), this.stops.push(key));
      return true;
    }
    if (op.kind === 'wscripts') return (this.wscripts = op.list), true;
    if (op.kind === 'access') {
      this.edit = op.edit ?? this.edit;
      if (op.mature !== undefined) setMatureContent((this.mature = !!op.mature));
      return true;
    }
    if (op.kind === 'clear') (this.wscripts = []), (this.vars.g = {}), (this.vars.e = {}), this.ui.clear();
    return false;
  }

  /** { t: 'script', host } or { t: 'script', by, b: [items] }. */
  onMessage(m) {
    if ('host' in m) (this.host = m.host), (this.dirty = true);
    // A sandbox somewhere stopped these scripts (an endless loop, over budget): not run here either, until rewritten.
    for (const name of m.stopped ?? []) if (!this.disabled.has(name)) (this.disabled.set(name, 'stopped on another machine'), (this.dirty = true));
    for (const item of m.b ?? []) {
      const [kind, a, b, c, d] = item;
      switch (kind) {
        case 'var':
          this.#setVar(a, b, c, d);
          this.varsIn.push([a, b, c, d]);
          break;
        case 'ev':
          this.events.push({ k: 'ev', n: a, d: b, player: m.by });
          break;
        case 'key':
          this.events.push({ k: 'key', code: a, player: m.by });
          break;
        case 'menu':
          this.events.push({ k: 'menu', id: a, choice: b, player: m.by });
          break;
        case 'x':
          this.#shown(b);
          break;
        case 'ctl': {
          const mine = this.control?.id === a;
          if (b) this.ctl[a] = { by: b, o: c ?? {} };
          else delete this.ctl[a];
          this.dirty = true;
          if (mine && b !== this.myId()) this.#dropControl();
          if (b === this.myId() && !mine) this.#takeControl(a, c ?? {});
          // Whoever takes over starts from the motion it had.
          const E = this.ents.get(a);
          if (E) (E.samples = null), (E.remoteK = false);
          break;
        }
      }
    }
  }

  /** { t: 'body', sc: 1, id, p, q, k, r }: the pose of a scripted object from its authority. */
  onBody(m) {
    if (!Array.isArray(m.p) || !Array.isArray(m.q) || !this.entities.views.has(m.id)) return;
    const E = this.#E(m.id);
    if (E.mine) return; // this machine moves it itself
    E.samples ??= [];
    E.samples.push({ t: performance.now(), p: new THREE.Vector3().fromArray(m.p), q: new THREE.Quaternion().fromArray(m.q).normalize() });
    if (E.samples.length > 40) E.samples.shift();
    E.remoteK = !!m.k;
    E.rest = !!m.r;
  }

  // ---- the worker -----------------------------------------------------------------------------------

  #boot(probation) {
    this.worker?.terminate();
    this.probation = probation;
    this.probationUntil = performance.now() + 20000;
    this.busy = false;
    this.inbox = [];
    this.lastMark = null;
    this.running.clear();
    this.starts = [];
    this.stops = [];
    this.metaSent.clear();
    this.poseSent.clear();
    this.envSent = '';
    this.dirty = true;
    try {
      this.worker = new Worker('/js/script-worker.js', { name: 'world-scripts' });
    } catch (err) {
      console.warn('[scripts] no worker, scripts are off:', err);
      this.worker = null;
      return;
    }
    const w = this.worker;
    w.onmessage = (e) => w === this.worker && this.#fromWorker(e.data);
    w.onerror = (e) => console.warn('[scripts] worker error', e.message);
    w.postMessage({ t: 'init', me: this.myId(), host: this.host, probation, now: this.#clock(), vars: this.vars });
    w.postMessage({ t: 'scripts', defs: Object.fromEntries(Object.entries(this.defs).filter(([n]) => !this.disabled.has(n)).map(([n, s]) => [n, s.source])) });
  }

  #fromWorker(m) {
    if (m.t === 'mark') this.lastMark = m.key ? m : null;
    else if (m.t === 'out') {
      this.busy = false;
      this.roundtrip = this.roundtrip * 0.9 + (performance.now() - this.sentAt) * 0.1;
      this.inbox.push(m);
    }
  }

  /** The worker did not answer: a script is stuck. Stop it, find out which one, carry on without it. */
  #runaway() {
    this.kills++;
    const mark = this.lastMark;
    if (mark) {
      const why = `stopped: it ran for more than ${TICK_TIMEOUT / 1000} s without returning (${mark.what}); an endless loop?`;
      this.disabled.set(mark.script, why);
      this.#log(mark.script, 'error', `Script ${why}`, true);
      console.warn(`[scripts] ${mark.script} ${why}`);
      this.#boot(false);
    } else {
      // Not known yet: run again with every handler announced, so the next hang names its script.
      this.#log('', 'error', 'A script blocked the sandbox; it was restarted to find out which one.');
      this.#boot(true);
    }
  }

  #log(script, level, text, stopped = false) {
    this.logLocal.push({ script, level, text, at: Date.now() });
    if (this.logLocal.length > 100) this.logLocal.shift();
    const now = performance.now();
    this.logTimes = (this.logTimes ?? []).filter((t) => now - t < 1000);
    if (this.logTimes.length >= 15 || !script) return;
    this.logTimes.push(now);
    this.outbox.push(['log', script, level, text, stopped]);
  }

  // ---- which instances run here ------------------------------------------------------------------------

  #reconcile() {
    this.dirty = false;
    this.reconcileIn = 0.5;
    const me = this.myId();
    const want = new Map();
    const scripted = new Set();
    for (const [id, view] of this.entities.views) {
      const list = view.entity?.scripts;
      if (view.kind !== 'object' || !list?.length) continue;
      scripted.add(id);
      const mine = this.authorityOf(id) === me;
      this.#E(id).mine = mine;
      if (mine) for (const s of list) if (this.defs[s.name] && !this.disabled.has(s.name)) want.set(`${id}|${s.name}`, { script: s.name, entity: id, params: JSON.stringify(s.params ?? {}), by: this.ctl[id]?.by ?? null });
    }
    if (this.host === me) for (const w of this.wscripts) if (this.defs[w.name] && !this.disabled.has(w.name)) want.set(`|${w.name}`, { script: w.name, entity: null, params: JSON.stringify(w.params ?? {}) });
    for (const [id, E] of this.ents) if (!scripted.has(id)) E.mine = this.host === me && !!E.moved; // something a script moved without owning it
    const w = this.worker;
    if (!w) return;
    for (const [key, inst] of this.running) {
      const x = want.get(key);
      if (x && x.params === inst.params && (x.by ?? null) === (inst.by ?? null)) continue; // a change of controller restarts it, like a change of machine
      this.running.delete(key);
      this.stops.push(key);
    }
    // Starts and stops travel inside the next tick, after the world it describes: a script that
    // looks for an entity as it starts finds it.
    for (const [key, x] of want) {
      if (this.running.has(key)) continue;
      this.running.set(key, x);
      this.starts.push({ key, script: x.script, entity: x.entity, params: JSON.parse(x.params) });
    }
    // E on a scripted object reaches its scripts (interact.js shows the prompt; the server checks the reach).
    for (const id of scripted) {
      if (this.uses.has(id) || !hooks.interact?.on) continue;
      this.uses.set(id, hooks.interact.on('use', id, (ev) => this.authorityOf(id) === this.myId() && this.events.push({ k: 'use', id, player: ev.player?.id ?? null })));
    }
    for (const [id, off] of this.uses) if (!scripted.has(id)) (off(), this.uses.delete(id));
    for (const id of [...this.ents.keys()]) if (!this.entities.views.has(id)) (this.ents.delete(id), hooks.physics?.capsules?.delete?.(`script:${id}`));
  }

  #ctlMap() {
    return Object.fromEntries(Object.entries(this.ctl).map(([id, c]) => [id, c.by]));
  }

  #E(id) {
    let E = this.ents.get(id);
    if (!E) this.ents.set(id, (E = { mine: false, mode: null, opts: {}, moved: false, kvel: null, kang: null, pendingVel: null, aim: null, grounded: false, samples: null, remoteK: false, rest: false, still: 0, sentKey: '', lastP: null, vel: new THREE.Vector3() }));
    return E;
  }

  #clock() {
    return this.entities.clock?.() ?? Date.now() / 1000;
  }

  // ---- one frame ------------------------------------------------------------------------------------------

  /** main.js, once per frame, after physics and interactions. */
  update(dt) {
    const t0 = performance.now();
    const me = this.myId();
    if (!me) return;
    this.frameDt = dt;
    this.reconcileIn -= dt;
    if (this.dirty || this.reconcileIn <= 0) this.#reconcile();
    if (this.home === null && hooks.player?.walking && hooks.player.grounded) this.home = hooks.player.position.toArray();

    for (const m of this.inbox.splice(0)) {
      this.ms = m.ms ?? this.ms;
      for (const l of m.logs ?? []) {
        if (l.suspended) this.disabled.set(l.script, l.text);
        this.#log(l.script, l.level, l.text, !!l.suspended);
      }
      for (const c of m.cmds ?? []) {
        try {
          this.#apply(c);
        } catch (err) {
          console.warn('[scripts] command', c[0], err);
        }
      }
    }
    this.#bodies(dt);
    this.#held();
    this.#animate();
    // Seated on something a script moves: the body in its seat and the camera behind it (player.js).
    if (this.control?.handle && hooks.player?.vehicle === this.control.handle) hooks.player.vehicleFrame(dt);

    if (this.worker) {
      this.pendingDt = Math.min(0.1, this.pendingDt + dt);
      if (!this.busy && (this.running.size || this.starts.length || this.stops.length || this.events.length || this.results.length)) this.#tick();
      else if (!this.busy) (this.pendingDt = 0), (this.pressed.size || this.clicked) && this.#clearInput();
      else {
        // Waiting for the worker. Only frames that came on time count: when this thread itself was
        // stalled (loading a model), the answer is simply still in the queue.
        this.waited += Math.min(100, t0 - (this.lastUpdate ?? t0));
        if (this.waited > TICK_TIMEOUT && !document.hidden) this.#runaway();
      }
      if (this.probation && t0 > this.probationUntil) (this.probation = false), this.worker.postMessage({ t: 'init', me, host: this.host, probation: false, now: this.#clock() });
    }
    this.lastUpdate = t0;
    this.#network(dt);
    this.hostMs = this.hostMs * 0.95 + (performance.now() - t0) * 0.05;
  }

  #clearInput() {
    this.pressed.clear();
    this.clicked = 0;
    this.mdx = this.mdy = 0;
  }

  /** Destruction (destruction.js): an object broke. Scripts on this machine hear it (onBreak, onDestroyed). */
  onBroken(id) {
    this.events.push({ k: 'broke', id });
  }

  /** The world as scripts may see it, to the worker. */
  #tick() {
    const views = this.entities.views;
    const meta = {}, ents = {}, gone = [];
    for (const [id, view] of views) {
      const e = view.entity;
      if (!e) continue;
      const isObj = view.kind === 'object';
      const box = isObj ? this.#box(view) : null;
      const dr = isObj ? hooks.destruction?.record?.(id) : null; // destruction (docs/destruction.md)
      const dmg = dr ? { hp: dr.hp ?? null, max: dr.max ?? null, broken: !!dr.broken } : null;
      const mjson = JSON.stringify([e.name, e.tags, box, e.state, !!e.state?.gone || view.object.visible === false, e.scripts?.map((s) => s.name), dmg, e.collide]);
      if (this.metaSent.get(id) !== mjson) {
        this.metaSent.set(id, mjson);
        meta[id] = { name: e.name ?? '', tags: e.tags ?? [], kind: view.kind, box, istate: e.state ?? {}, hidden: !!e.state?.gone, scripts: e.scripts?.map((s) => s.name) ?? [], dmg, collide: e.collide !== false };
      }
      if (!isObj) continue;
      const o = view.object, E = this.ents.get(id);
      const a = [r3(o.position.x), r3(o.position.y), r3(o.position.z), r4(o.quaternion.x), r4(o.quaternion.y), r4(o.quaternion.z), r4(o.quaternion.w)];
      if (E?.mine || E?.samples) {
        const b = E.mine ? hooks.physics?.scriptBody?.(id) : null;
        const v = b && E.mode === 'dynamic' ? b.linvel() : E.vel;
        a.push(r3(v.x), r3(v.y), r3(v.z));
        if (E.mine) {
          const water = this.entities.waterLevel(o.position.x, o.position.z);
          a.push(r3(this.entities.ground(o.position.x, o.position.z)), Number.isFinite(water) ? r3(water) : null, E.grounded ? 1 : 0);
        }
      }
      const key = a.join(',');
      if (this.poseSent.get(id) !== key) (this.poseSent.set(id, key), (ents[id] = a));
    }
    for (const id of this.metaSent.keys()) if (!views.has(id)) (gone.push(id), this.metaSent.delete(id), this.poseSent.delete(id));

    const envJson = JSON.stringify(this.env.env ?? {});
    const m = {
      t: 'tick', dt: this.pendingDt, now: this.#clock(), host: this.host, ctl: this.#ctlMap(), meta, ents, gone,
      players: this.#players(), input: this.#input(),
      vars: this.varsIn.splice(0), events: this.events.splice(0), results: this.results.splice(0),
      stops: this.stops.splice(0), starts: this.starts.splice(0),
    };
    if (envJson !== this.envSent) (this.envSent = envJson), (m.env = this.env.env ?? {});
    this.pendingDt = 0;
    this.#clearInput();
    this.busy = true;
    this.waited = 0;
    this.lastMark = null;
    this.sentAt = performance.now();
    this.worker.postMessage(m);
  }

  /** An object's bounds in its own frame, in meters: [minx, miny, minz, maxx, maxy, maxz]. */
  #box(view) {
    const root = view.object, model = view.model;
    const sig = `${model?.children.length ?? 0}|${root.scale.x.toFixed(3)}`;
    const cached = this.boxes.get(view);
    if (cached?.sig === sig) return cached.box;
    root.updateWorldMatrix(true, true);
    _m.copy(root.matrixWorld).invert();
    _box.makeEmpty();
    root.traverseVisible((o) => {
      if (!o.isMesh || !o.geometry) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      _box.union(_box2.copy(o.geometry.boundingBox).applyMatrix4(_m2.multiplyMatrices(_m, o.matrixWorld)));
    });
    const s = root.scale.x || 1;
    const box = _box.isEmpty() ? [-0.5, 0, -0.5, 0.5, 1, 0.5] : [_box.min.x * s, _box.min.y * s, _box.min.z * s, _box.max.x * s, _box.max.y * s, _box.max.z * s].map(r3);
    // While the model grows in (or is still loading) the box is not kept.
    if (model?.children.length && Math.abs(root.scale.x - (view.entity.scale ?? 1)) < 1e-3) this.boxes.set(view, { sig, box });
    return box;
  }

  #players() {
    const out = [];
    const p = hooks.player, c = this.controls, me = this.myId();
    if (p) {
      const walking = !!p.walking;
      const feet = walking ? p.position : _v.copy(this.camera.position).setY(this.camera.position.y - 1.65);
      const eye = walking ? p.eye() : this.camera.position;
      out.push({
        id: me, name: this.myName() ?? 'me', p: [r3(feet.x), r3(feet.y), r3(feet.z)], eye: [r3(eye.x), r3(eye.y), r3(eye.z)],
        v: walking ? [r3(p.vel.x + p.air.x), r3(p.vy), r3(p.vel.z + p.air.z)] : [0, 0, 0],
        yaw: c.yaw, pitch: c.pitch, mode: walking ? 'walk' : 'fly', grounded: walking && !!p.grounded, vehicle: p.vehicle?.id ?? null,
      });
    }
    const now = performance.now();
    for (const [id, a] of hooks.avatars?.map ?? []) {
      const walking = a.mode !== 'fly';
      const feet = walking ? a.feet : _v.copy(a.target).setY(a.target.y - 1.65);
      // Their velocity, from how their feet moved between poses.
      let mo = this.avatarMotion.get(id);
      if (!mo) this.avatarMotion.set(id, (mo = { p: feet.clone(), t: now, v: [0, 0, 0] }));
      else if (mo.p.distanceToSquared(feet) > 1e-8) {
        const span = Math.max(0.03, (now - mo.t) / 1000);
        mo.v = span < 1 ? [(feet.x - mo.p.x) / span, (feet.y - mo.p.y) / span, (feet.z - mo.p.z) / span].map(r3) : [0, 0, 0];
        mo.p.copy(feet);
        mo.t = now;
      } else if (now - mo.t > 300) mo.v = [0, 0, 0];
      out.push({
        id, name: this.players.get(id)?.name ?? '', p: [r3(feet.x), r3(feet.y), r3(feet.z)], eye: [r3(a.target.x), r3(a.target.y), r3(a.target.z)], v: mo.v,
        yaw: a.yaw ?? 0, pitch: a.pitch ?? 0, mode: walking ? 'walk' : 'fly', grounded: walking && Math.abs(mo.v[1]) < 0.5, vehicle: a.vehicle ?? null,
      });
    }
    for (const id of this.avatarMotion.keys()) if (!hooks.avatars?.map.has(id)) this.avatarMotion.delete(id);
    return out;
  }

  #input() {
    const c = this.controls;
    const on = c.enabled && !isTyping();
    return { keys: on ? [...c.keys] : [], pressed: on ? [...this.pressed] : [], buttons: on ? this.buttons : 0, clicked: on ? this.clicked : 0, dx: this.mdx, dy: this.mdy, yaw: c.yaw, pitch: c.pitch };
  }

  #keydown(e) {
    if (e.repeat || isTyping() || !this.controls.enabled) return;
    this.pressed.add(e.code);
    // E lets go of what a script handed to this player (unless the script said exit: false).
    if (e.code === 'KeyE' && this.control) {
      e.stopImmediatePropagation();
      if (this.control.o.exit !== false) this.#release(this.control.id);
      return;
    }
    if (this.ui.key(e)) return void e.stopImmediatePropagation();
    // Keys some script listens to (onKey), from any player.
    const keys = this.vars.g['#keys'];
    if (Array.isArray(keys) && keys.includes(e.code)) {
      this.#net(['key', e.code]);
      this.events.push({ k: 'key', code: e.code, player: this.myId() });
    }
  }

  // ---- commands from the scripts ------------------------------------------------------------------------------

  #apply(c) {
    const [op, a, b, d] = c;
    const me = this.myId();
    switch (op) {
      case 'pos': case 'rot': case 'vel': case 'angvel': case 'force': case 'impulse': case 'phys': case 'grav': case 'move': case 'aim':
        return this.#entity(c);
      case 'drive':
        if (!hooks.interact?.driveMover?.(a, b)) {
          const st = this.entities.views.get(a)?.entity?.state ?? {};
          const patch = b === 'open' || b === 'close' ? { open: b === 'open' } : b === 'on' || b === 'off' ? { on: b === 'on' } : b === 'toggle' ? ('on' in st ? { on: !st.on } : { open: !st.open }) : typeof b === 'number' ? { pos: b } : null;
          if (patch) hooks.interact?.setState?.(a, patch);
        }
        return;
      case 'hide':
        return void hooks.interact?.setState?.(a, { gone: !!b });
      case 'remove':
        if (this.entities.views.get(a)?.entity?.spawned) this.#net(['remove', a]);
        else hooks.interact?.setState?.(a, { gone: true });
        return;
      case 'spawn': case 'env': case 'traffic':
      case 'boom': case 'dmg': case 'repair': // destruction: the server checks and applies them (destruction.js)
        return this.#net(c);
      case 'ctl':
        return this.#net(['ctl', a, b, d ?? {}], true);
      case 'pl':
        if (a === me) this.#player(b, d);
        else this.#net(['x', a, c]);
        return;
      case 'fx': case 'snd':
        this.#shown(c);
        return this.#net(['x', null, c]);
      case 'ui': {
        // ['ui', to, kind, id, data]
        const kind = b, lasting = kind === 'text' || kind === 'counter' || kind === 'bar' || kind === 'remove';
        if (a === null || a === me) this.ui.apply(kind, d, c[4]);
        if (a === me) return;
        const key = `ui|${a ?? ''}|${kind === 'remove' ? '' : kind}|${d}`;
        if (a === null && lasting) kind === 'remove' ? this.#forgetShared(d) : (this.shared ??= new Map()).set(d, c);
        if (lasting) this.coalesced.set(kind === 'remove' ? `ui|${a ?? ''}||${d}|rm` : key, ['x', a, c]);
        else this.#net(['x', a, c]);
        return;
      }
      case 'var': {
        // ['var', scope, owner, name, value]
        this.#setVar(a, b, d, c[4]);
        this.coalesced.set(`var|${a}|${b}|${d}`, c);
        return;
      }
      case 'emit':
        return this.#net(['ev', a, b]);
      case 'keys': {
        const have = this.vars.g['#keys'] ?? [];
        const next = [...new Set([...have, ...a])].slice(0, 30);
        if (next.length !== have.length) (this.#setVar('g', '', '#keys', next), this.varsIn.push(['g', '', '#keys', next]), this.coalesced.set('var|g||#keys', ['var', 'g', '', '#keys', next]));
        return;
      }
      case 'q':
        return void this.results.push([a, b === 'ray' ? this.#ray(...d) : b === 'ground' ? this.#ground(d[0], d[1]) : null]);
    }
  }

  #forgetShared(id) {
    this.shared?.delete(id);
  }

  /** Commands that move or shape an entity: done here if this machine is its authority, else passed to the one that is. */
  #entity(c) {
    const [op, id, b, d] = c;
    const view = this.entities.views.get(id);
    if (view?.kind !== 'object') return;
    const me = this.myId();
    const E = this.#E(id);
    const scripted = !!view.entity.scripts?.length;
    const owner = scripted ? this.authorityOf(id) : this.host;
    const ph = hooks.physics;
    // Loose things (pickups) are pushed through their own physics, by whoever hits them.
    if (!scripted && view.entity.interact?.type === 'pickup' && (op === 'impulse' || op === 'vel')) {
      if (op === 'vel') return void ph?.setVelocity?.(id, b);
      const m = ph?.massOf?.(id) ?? 1;
      return void ph?.applyImpulse?.(id, [b[0] * m, b[1] * m, b[2] * m]);
    }
    if (owner !== me) {
      if (['pos', 'rot', 'vel', 'impulse', 'force'].includes(op) && owner) this.#net(['x', owner, ['ent', c]]);
      return;
    }
    if (!scripted) (E.moved = true), (E.mine = true);
    const o = view.object;
    const body = ph?.scriptBody?.(id) ?? null;
    const dyn = body && E.mode === 'dynamic';
    switch (op) {
      case 'phys':
        E.mode = b;
        E.opts = d ?? {};
        ph?.scriptMode?.(id, b, E.opts);
        return;
      case 'pos':
        o.position.set(b[0], b[1], b[2]);
        if (dyn) body.setTranslation({ x: b[0], y: b[1], z: b[2] }, true);
        else ph?.scriptPose?.(id, o.position, o.quaternion);
        return;
      case 'rot':
        o.quaternion.set(b[0], b[1], b[2], b[3]).normalize();
        if (dyn) (body.setRotation(o.quaternion, true), body.setAngvel({ x: 0, y: 0, z: 0 }, true));
        else ph?.scriptPose?.(id, o.position, o.quaternion);
        return;
      case 'vel':
        if (dyn) body.setLinvel({ x: b[0], y: b[1], z: b[2] }, true);
        else if (E.mode === 'dynamic') E.pendingVel = b; // its body is not built yet
        else E.kvel = b.some(Boolean) ? b : null;
        return;
      case 'angvel':
        if (dyn) body.setAngvel({ x: b[0], y: b[1], z: b[2] }, true);
        else E.kang = b.some(Boolean) ? b : null;
        return;
      case 'force':
        if (dyn) body.applyImpulse({ x: b[0] * this.frameDt, y: b[1] * this.frameDt, z: b[2] * this.frameDt }, true);
        return;
      case 'impulse':
        if (dyn) {
          const v = body.linvel();
          body.setLinvel({ x: v.x + b[0], y: v.y + b[1], z: v.z + b[2] }, true);
        } else if (E.mode === 'dynamic') E.pendingVel = b;
        return;
      case 'grav':
        if (dyn) body.setGravityScale(b, true);
        else E.opts = { ...E.opts, gravity: b };
        return;
      case 'move': {
        // Collide and slide like a character: a capsule about its size stands in for it.
        const box = this.#box(view);
        const radius = Math.min(1.2, Math.max(0.15, Math.min(box[3] - box[0], box[5] - box[2]) / 2));
        const height = Math.max(radius * 2 + 0.05, box[4] - box[1]);
        const feet = _v.copy(o.position).setY(o.position.y + box[1]);
        let np;
        if (ph?.ready) {
          const r = ph.moveCapsule(`script:${id}`, feet, _v2.set(b[0], d?.stick ? b[1] - 0.05 : b[1], b[2]), this.frameDt, { radius, height, free: !!d?.fly, skip: body });
          np = r.position;
          E.grounded = !!r.grounded;
        } else {
          np = feet.clone().add(_v2.set(b[0], b[1], b[2]));
          const g = this.entities.ground(np.x, np.z);
          if (d?.stick || np.y < g) np.y = g;
          E.grounded = np.y <= g + 0.01;
        }
        o.position.set(np.x, np.y - box[1], np.z);
        ph?.scriptPose?.(id, o.position, o.quaternion);
        return;
      }
      case 'aim':
        (E.aim ??= new Map()).set(b, d ? new THREE.Vector3().fromArray(d) : null);
        if (!d) E.aim.delete(b);
        return;
    }
  }

  /** Scripted bodies each frame: modes kept, kinematic velocities, followers on the stream. */
  #bodies(dt) {
    const ph = hooks.physics;
    const now = performance.now();
    for (const [id, E] of this.ents) {
      const view = this.entities.views.get(id);
      if (view?.kind !== 'object') continue;
      const o = view.object;
      if (E.mine) {
        if (E.mode) ph?.scriptMode?.(id, E.mode, E.opts); // again after its view was rebuilt
        const body = ph?.scriptBody?.(id);
        if (body && E.mode === 'dynamic' && E.pendingVel) (body.setLinvel({ x: E.pendingVel[0], y: E.pendingVel[1], z: E.pendingVel[2] }, true), (E.pendingVel = null));
        if (E.mode !== 'dynamic' && (E.kvel || E.kang)) {
          if (E.kvel) o.position.x += E.kvel[0] * dt, (o.position.y += E.kvel[1] * dt), (o.position.z += E.kvel[2] * dt);
          if (E.kang) o.quaternion.premultiply(_q.setFromAxisAngle(_v.set(E.kang[0], E.kang[1], E.kang[2]).normalize(), Math.hypot(...E.kang) * dt));
          ph?.scriptPose?.(id, o.position, o.quaternion);
        }
      } else if (E.samples?.length) {
        // A follower: the authority's poses, a moment behind.
        const pose = samplePose(E.samples, now - FOLLOW_DELAY);
        if (pose) {
          if (E.remoteK && ph?.scriptMode) {
            ph.scriptMode(id, 'kinematic', {});
            ph.scriptPose(id, pose.p, pose.q);
          }
          if (!ph?.scriptBody?.(id)) (o.position.copy(pose.p), o.quaternion.copy(pose.q));
          const last = E.samples[E.samples.length - 1];
          if (E.rest && now - FOLLOW_DELAY >= last.t) {
            // At rest: remember it as the entity's place (the server keeps the same).
            Object.assign(view.entity, this.#saveFields(view, last.p, last.q));
            E.samples = null;
          }
        }
      }
      // Speed for the scripts (kinematic and followed things; dynamic bodies know their own).
      if (E.lastP) E.vel.copy(o.position).sub(E.lastP).divideScalar(Math.max(dt, 1e-3));
      (E.lastP ??= new THREE.Vector3()).copy(o.position);
    }
  }

  #saveFields(view, p, q) {
    const rot = _q2.copy(q).multiply(_q.setFromAxisAngle(UP, -(view.entity.facing_offset ?? 0) * D2R)).normalize();
    const deg = (((yawOf(rot) / D2R) % 360) + 360) % 360;
    return { position: [r3(p.x), r3(p.y), r3(p.z)], snap_to_ground: false, rotation_y: Math.round(deg * 10) / 10, rotation: [r4(rot.x), r4(rot.y), r4(rot.z), r4(rot.w)] };
  }

  /** The thing the local player holds (entity.control with hold: true) stays in the hand. */
  #held() {
    const ctl = this.control;
    if (!ctl?.o.hold || ctl.releasing) return;
    const view = this.entities.views.get(ctl.id), p = hooks.player;
    if (view?.kind !== 'object' || !p) return;
    const f = p.forward(_v2), eye = p.eye(_v);
    const right = new THREE.Vector3(-f.z, 0, f.x).normalize();
    view.object.position.copy(eye).addScaledVector(f, 0.55).addScaledVector(right, 0.28).addScaledVector(UP, -0.22);
    view.object.quaternion.setFromRotationMatrix(_m.lookAt(_v.set(0, 0, 0), _v2.copy(f).negate(), UP)); // its front (+Z) along the look
    hooks.physics?.scriptPose?.(ctl.id, view.object.position, view.object.quaternion);
  }

  /** Bones a script aims (entity.aim): turned after the animation has posed them. */
  #animate() {
    for (const [id, E] of this.ents) {
      if (!E.aim?.size) continue;
      const view = this.entities.views.get(id);
      if (!view) continue;
      for (const [name, target] of E.aim) {
        let bone = null;
        view.object.traverse((o) => !bone && (o.isBone || o.isObject3D) && o.name && o.name.toLowerCase().includes(name.toLowerCase()) && (bone = o));
        if (!bone?.parent) continue;
        // Its +Y axis (bones point along Y) toward the target, in its parent's frame.
        bone.parent.updateWorldMatrix(true, false);
        const local = bone.parent.worldToLocal(_v.copy(target)).sub(bone.position).normalize();
        bone.quaternion.setFromUnitVectors(_v2.set(0, bone.isBone ? 1 : 0, bone.isBone ? 0 : 1), local);
      }
    }
  }

  // ---- things done to players, shown or played ---------------------------------------------------------------------

  /** ['fx' | 'snd' | 'ui' | 'pl' | 'ent', ...] from an authority (or from a script running here). */
  #shown(c) {
    if (!Array.isArray(c)) return;
    const [op, a, b, d] = c;
    if (op === 'fx') {
      const at = new THREE.Vector3().fromArray(b ?? [0, 0, 0]);
      if (a === 'burst') burst(this.scene, at, d);
      else if (a === 'flash') flash(this.scene, at, d);
      else if (a === 'pillar') pillar(this.scene, at, d);
      else if (a === 'ring') spawnRing(this.scene, at, Number.isFinite(d) ? d : 2);
      else if (a === 'beam' && Array.isArray(d?.to)) beam(this.scene, at, new THREE.Vector3().fromArray(d.to), d.color ?? '#ffe9a8');
    } else if (op === 'snd') this.synth.play(a, b ?? {});
    else if (op === 'ui') {
      if (a === null || a === this.myId()) this.ui.apply(b, d, c[4]);
    } else if (op === 'pl') {
      if (a === this.myId()) this.#player(b, d);
    } else if (op === 'ent' && Array.isArray(a)) this.#entity(a);
  }

  /** Something a script does to the local player. */
  #player(op, arg) {
    const p = hooks.player;
    if (!p) return;
    if (op === 'tp' && Array.isArray(arg)) p.warp ? p.warp(arg) : p.teleport?.(arg, null);
    else if (op === 'launch' && Array.isArray(arg)) p.launch?.(arg);
    else if (op === 'abil') p.setAbilities?.(arg);
    else if (op === 'veh') arg ? hooks.vehicles?.enter?.(arg) : p.stand?.();
  }

  #setVar(scope, owner, name, value) {
    const bag = scope === 'g' ? this.vars.g : (this.vars[scope][owner] ??= {});
    if (value === null || value === undefined) delete bag[name];
    else bag[name] = value;
    this.#varChanged(scope, owner, name, value);
  }

  #varChanged(scope, owner, name, value) {
    if (scope === 'e' && name === '#anim') {
      const view = this.entities.views.get(owner);
      if (view) view.scriptClip = value ?? null;
    }
    if (scope === 'e' && name === '#face') {
      // entity.expression(name, intensity): a character's face (character.js); mature ones only
      // on adults in a mature world (refused here and on the server).
      const view = this.entities.views.get(owner);
      if (view) {
        view.scriptFace = value && typeof value === 'object' ? value : null;
        const r = view.character?.setExpression?.(view.scriptFace?.name ?? view.scriptFace?.units ?? null, { intensity: view.scriptFace?.intensity });
        if (r && !r.ok && value) this.#log('', 'error', `expression on ${owner}: ${r.reason === 'under-age' ? 'mature expressions are only for adult characters (18 or older)' : r.reason === 'mature-off' ? 'mature expressions need the world\'s mature content on' : 'unknown expression'}`);
      }
    }
    if (scope === 'e' && name === '#pose') {
      // entity.pose(...): a held pose (posing.js) over the entity's own, until null.
      const view = this.entities.views.get(owner);
      const pose = value ? resolvePose(value) : null;
      if (view) view.scriptPose = pose;
      if (value && !pose) this.#log('', 'error', `pose on ${owner}: not a pose (a preset name such as 'wave', or { joints, mask })`);
    }
    if (scope === 'p' && owner === this.myId() && name === 'health') {
      const hp = Number.isFinite(value) ? value : 100;
      if (hp < 100) this.ui.apply('bar', '#health', { value: Math.max(0, hp) / 100, label: 'Health', color: '#e5484d' });
      else this.ui.apply('remove', '#health', {});
      // Nobody else brings a dead player back: this machine does, after a moment.
      if (hp <= 0 && !this.dying) {
        this.dying = true;
        this.ui.apply('toast', '', { text: 'You are down.', style: 'lose', seconds: 2 });
        setTimeout(() => {
          this.dying = false;
          if ((this.vars.p[this.myId()]?.health ?? 100) > 0) return; // a script already did
          if (this.home) hooks.player?.warp?.(this.home);
          this.#setVar('p', this.myId(), 'health', 100);
          this.varsIn.push(['p', this.myId(), 'health', 100]);
          this.#net(['var', 'p', this.myId(), 'health', 100]);
        }, 2000);
      }
    }
  }

  // ---- control: a script hands an entity to a player --------------------------------------------------------------

  #takeControl(id, o) {
    if (this.control) this.#dropControl();
    const view = this.entities.views.get(id);
    if (view?.kind !== 'object') return;
    this.control = { id, o, handle: null };
    if (!o.seat || !hooks.player?.boarded) return;
    // Seated: the player's own vehicle slot (player.js), so keys go to the script and the camera follows.
    const self = this;
    const obj = () => this.entities.views.get(id)?.object ?? view.object;
    const handle = {
      kind: 'script', id, seatIndex: 0, speed: 0, mouseSteer: false, camera: o.camera === 'first' ? 'first' : o.camera === 'orbit' ? 'orbit' : 'chase',
      seat: () => self.seat(id),
      exit: () => self.#release(id),
      control: () => {},
      reset: () => {},
      yaw: () => yawOf(obj().quaternion),
      focus: (out) => out.copy(obj().position).setY(obj().position.y + handle.size() * 0.45),
      size: () => {
        const b = self.#box(self.entities.views.get(id) ?? view);
        return Math.max(1.5, Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]));
      },
      clearance: (origin, dir, len) => len,
    };
    Object.defineProperty(handle, 'speed', { get: () => self.ents.get(id)?.vel.length() ?? 0 });
    this.control.handle = handle;
    hooks.player.boarded(handle);
  }

  #dropControl() {
    const ctl = this.control;
    this.control = null;
    if (!ctl?.handle || hooks.player?.vehicle !== ctl.handle) return;
    // Out, beside it, on the ground or on whatever is under there.
    const view = this.entities.views.get(ctl.id), p = hooks.player;
    const o = view?.object;
    const spot = o ? o.position.clone() : p.position.clone();
    if (o) {
      const b = this.#box(view);
      const side = new THREE.Vector3(1, 0, 0).applyQuaternion(o.quaternion).setY(0).normalize();
      spot.addScaledVector(side, Math.max(1, (b[3] - b[0]) / 2 + 0.8));
      const under = hooks.physics?.groundBelow?.(spot.x, spot.y + 1.5, spot.z, 400) ?? this.entities.ground(spot.x, spot.z);
      if (spot.y - under < 3 || spot.y < under) spot.y = under; // high up they step out into the air and fall (no fall damage)
    }
    p.alighted(spot, o ? yawOf(o.quaternion) : p.heading);
  }

  /** The local player lets go of what they control. */
  #release(id) {
    if (this.control?.id !== id) return;
    const view = this.entities.views.get(id);
    if (this.control.o.hold && view && hooks.player) {
      // Put down in front of the feet.
      const p = hooks.player, f = p.forward(_v2).setY(0).normalize();
      const at = p.position.clone().addScaledVector(f, 0.7);
      at.y = (hooks.physics?.groundBelow?.(at.x, at.y + 1.2, at.z, 50) ?? this.entities.ground(at.x, at.z)) + 0.02;
      view.object.position.copy(at);
      view.object.quaternion.setFromAxisAngle(UP, Math.atan2(f.x, f.z));
      this.#sendPose(id, view, true);
    }
    this.control.releasing = true;
    this.#net(['ctl', id, null, {}], true);
  }

  // ---- queries -------------------------------------------------------------------------------------------------------

  #ray(origin, dir, max, ignore = []) {
    const ph = hooks.physics;
    if (!ph?.ready) return null;
    const R = ph.RAPIER, me = this.myId();
    const skipMe = ignore.includes(`p:${me}`);
    const own = new Set();
    for (const [key, cap] of ph.capsules) if (String(key).startsWith('script:')) own.add(cap.collider.handle);
    const hit = ph.world.castRayAndGetNormal(new R.Ray({ x: origin[0], y: origin[1], z: origin[2] }, { x: dir[0], y: dir[1], z: dir[2] }), max, true, R.QueryFilterFlags.EXCLUDE_SENSORS, undefined, undefined, undefined, (col) => {
      if (own.has(col.handle)) return false;
      if (col.handle === ph.charCollider.handle) return !skipMe;
      const info = ph.info.get(col.handle);
      if (info?.id && ignore.includes(info.id)) return false;
      if (info?.kind === 'player' && ignore.includes(`p:${info.key}`)) return false;
      return true;
    });
    if (!hit) return null;
    const info = ph.info.get(hit.collider.handle) ?? {};
    const isMe = hit.collider.handle === ph.charCollider.handle;
    const t = hit.timeOfImpact;
    return {
      point: [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t], normal: [hit.normal.x, hit.normal.y, hit.normal.z], distance: t,
      entity: info.kind === 'object' || this.entities.views.get(info.id)?.kind === 'object' ? info.id : null,
      player: isMe ? me : info.kind === 'player' ? info.key : null,
      kind: isMe ? 'player' : info.kind ?? 'ground',
    };
  }

  #ground(x, z) {
    const water = this.entities.waterLevel(x, z);
    let zone = 'land';
    try {
      zone = zoneAt(this.entities.zoneCtx(), x, z).zone;
    } catch {
      /* no zones here */
    }
    return { y: this.entities.ground(x, z), water: Number.isFinite(water) ? water : null, zone };
  }

  // ---- network ---------------------------------------------------------------------------------------------------------

  #net(item, now = false) {
    this.outbox.push(item);
    if (now) this.#flush();
  }

  #flush() {
    for (const item of this.coalesced.values()) this.outbox.push(item);
    this.coalesced.clear();
    while (this.outbox.length) this.send({ t: 'script', b: this.outbox.splice(0, 100) });
  }

  #sendPose(id, view, rest) {
    const o = view.object;
    const p = [r3(o.position.x), r3(o.position.y), r3(o.position.z)], q = [r4(o.quaternion.x), r4(o.quaternion.y), r4(o.quaternion.z), r4(o.quaternion.w)];
    const sv = rest ? this.#saveFields(view, o.position, o.quaternion) : null;
    if (sv) Object.assign(view.entity, sv);
    this.send({ t: 'body', sc: 1, id, p, q, ...(hooks.physics?.scriptBody?.(id) ? { k: 1 } : {}), ...(rest ? { r: 1, sv: { rotation_y: sv.rotation_y, rotation: sv.rotation } } : {}) });
    return `${p}|${q}`;
  }

  #network(dt) {
    this.netTimer += dt;
    if (this.netTimer >= 1 / NET_HZ && (this.outbox.length || this.coalesced.size)) (this.netTimer = 0), this.#flush();
    // A lasting UI element for everyone also reaches players who join later.
    if (this.shared?.size && this.players.size !== this.playerCount) for (const c of this.shared.values()) this.#net(['x', null, c]);
    this.playerCount = this.players.size;
    this.sendTimer += dt;
    if (this.sendTimer < 1 / SEND_HZ) return;
    const step = this.sendTimer;
    this.sendTimer = 0;
    // Objects this machine moves: their pose to the others while it changes, then once more "at rest".
    for (const [id, E] of this.ents) {
      if (!E.mine) continue;
      const view = this.entities.views.get(id);
      if (view?.kind !== 'object') continue;
      const o = view.object;
      const key = `${r3(o.position.x)},${r3(o.position.y)},${r3(o.position.z)}|${r3(o.quaternion.x)},${r3(o.quaternion.y)},${r3(o.quaternion.z)},${r3(o.quaternion.w)}`;
      if (E.sentKey === '') {
        E.sentKey = key; // where it was when this machine first looked: nothing to tell yet
        continue;
      }
      if (key !== E.sentKey) {
        E.sentKey = key;
        E.still = 0;
        E.moving = true;
        this.#sendPose(id, view, false);
      } else if (E.moving && (E.still += step) >= REST_TIME) {
        E.moving = false;
        this.#sendPose(id, view, true);
      }
    }
  }

  /** Numbers for tests and the debug view. */
  stats() {
    const worker = Object.values(this.ms).reduce((s, n) => s + n, 0);
    return { instances: this.running.size, scripts: Object.keys(this.defs).length, host: this.host, isHost: this.host === this.myId(), hostMs: +this.hostMs.toFixed(3), workerMs: +worker.toFixed(3), perScript: this.ms, roundtripMs: +this.roundtrip.toFixed(1), kills: this.kills, disabled: Object.fromEntries(this.disabled), control: this.control?.id ?? null };
  }
}

function samplePose(samples, t) {
  if (!samples.length) return null;
  if (t <= samples[0].t) return samples[0];
  for (let i = samples.length - 1; i >= 0; i--) {
    const a = samples[i];
    if (a.t > t) continue;
    const b = samples[i + 1];
    if (!b) return a;
    const k = (t - a.t) / Math.max(1, b.t - a.t);
    return { p: new THREE.Vector3().lerpVectors(a.p, b.p, k), q: new THREE.Quaternion().slerpQuaternions(a.q, b.q, k) };
  }
  return samples[samples.length - 1];
}

// ---- UI for scripts: text, counters, bars, toasts, prompts, a menu ---------------------------------------------------------

class Ui {
  constructor(onChoice) {
    this.onChoice = onChoice;
    this.items = new Map(); // id -> element
    this.menu = null;
    const style = document.createElement('style');
    style.textContent = `
#script-ui{position:fixed;inset:0;pointer-events:none;z-index:6;font:600 15px system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #000c}
#script-ui .t{position:absolute;transform:translate(-50%,-50%);white-space:nowrap}
#script-ui .col{position:absolute;left:16px;top:132px;display:flex;flex-direction:column;gap:6px;align-items:flex-start}
#script-ui .c{background:#0c1220b3;padding:4px 10px;border-radius:8px}
#script-ui .b{background:#0c1220b3;padding:5px 10px 7px;border-radius:8px;min-width:150px;font-size:12px}
#script-ui .b i{display:block;height:7px;border-radius:4px;background:#ffffff2e;margin-top:3px;overflow:hidden}
#script-ui .b i b{display:block;height:100%;background:#58d68d;border-radius:4px}
#script-ui .toast{position:absolute;left:50%;top:22%;transform:translateX(-50%);background:#0c1220cc;padding:8px 16px;border-radius:10px;font-size:17px}
#script-ui .toast.win{color:#ffe27a;font-size:24px}#script-ui .toast.lose{color:#ff8c8c;font-size:22px}#script-ui .toast.announce{font-size:22px}
#script-ui .prompt{position:absolute;left:50%;top:58%;transform:translateX(-50%);background:#0c122099;padding:4px 12px;border-radius:8px;font-weight:500}
#script-ui .menu{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:#0c1220ee;padding:14px 16px;border-radius:12px;pointer-events:auto;min-width:220px;text-shadow:none}
#script-ui .menu h4{margin:0 0 10px;font-size:16px}
#script-ui .menu button{display:block;width:100%;margin:5px 0;padding:7px 10px;border:0;border-radius:8px;background:#27324d;color:#fff;font:inherit;text-align:left;cursor:pointer}
#script-ui .menu button:hover{background:#3a4a72}`;
    document.head.append(style);
    this.root = Object.assign(document.createElement('div'), { id: 'script-ui' });
    this.col = Object.assign(document.createElement('div'), { className: 'col' });
    this.root.append(this.col);
    document.body.append(this.root);
    this.counters = new Map(); // id -> label on the game HUD
  }

  clear() {
    for (const id of [...this.items.keys()]) this.apply('remove', id, {});
    this.menu?.remove();
    this.menu = null;
  }

  #el(id, cls, parent) {
    let el = this.items.get(id);
    if (el && el.className !== cls) (el.remove(), (el = null));
    if (!el) {
      el = Object.assign(document.createElement('div'), { className: cls });
      el.dataset.id = id;
      parent.append(el);
      this.items.set(id, el);
    }
    return el;
  }

  apply(kind, id, d = {}) {
    switch (kind) {
      case 'text': {
        const el = this.#el(id, 't', this.root);
        el.textContent = d.text;
        el.style.cssText = `left:${(d.x ?? 0.5) * 100}%;top:${(d.y ?? 0.12) * 100}%;font-size:${d.size ?? 20}px;${d.color ? `color:${d.color}` : ''}`;
        return;
      }
      case 'counter': {
        const el = this.#el(id, 'c', this.col);
        el.textContent = `${d.label} ${d.value}`;
        return;
      }
      case 'bar': {
        const el = this.#el(id, 'b', this.col);
        el.innerHTML = '<span></span><i><b></b></i>';
        el.firstChild.textContent = d.label ?? '';
        el.querySelector('b').style.cssText = `width:${Math.round((d.value ?? 0) * 100)}%;${d.color ? `background:${d.color}` : ''}`;
        return;
      }
      case 'toast': {
        // The game's own message banner when it is there (one look for rules and scripts).
        if (hooks.interact?.hud?.message) return void hooks.interact.hud.message(d.text, { style: d.style ?? 'info', seconds: d.seconds ?? 3 });
        const el = Object.assign(document.createElement('div'), { className: `toast ${d.style ?? 'info'}`, textContent: d.text });
        this.root.append(el);
        this.lastToast?.remove();
        this.lastToast = el;
        setTimeout(() => el.remove(), (d.seconds ?? 3) * 1000);
        return;
      }
      case 'prompt':
        if (hooks.interact?.prompt) return void hooks.interact.prompt(d.text ?? null);
        if (d.text === null || d.text === undefined) return void (this.items.get('#prompt')?.remove(), this.items.delete('#prompt'));
        this.#el('#prompt', 'prompt', this.root).textContent = d.text;
        return;
      case 'menu': {
        this.menu?.remove();
        const el = (this.menu = Object.assign(document.createElement('div'), { className: 'menu' }));
        el.dataset.id = id;
        el.append(Object.assign(document.createElement('h4'), { textContent: d.title ?? '' }));
        (d.options ?? []).forEach((text, i) => el.append(Object.assign(document.createElement('button'), { textContent: `${i + 1}. ${text}`, onclick: () => this.choose(i) })));
        this.root.append(el);
        return;
      }
      case 'remove':
        if (this.menu?.dataset.id === id) (this.menu.remove(), (this.menu = null));
        this.items.get(id)?.remove();
        this.items.delete(id);
        return;
    }
  }

  choose(i) {
    const m = this.menu;
    if (!m || i >= m.querySelectorAll('button').length) return false;
    this.menu = null;
    m.remove();
    this.onChoice(m.dataset.id, i);
    return true;
  }

  /** Number keys pick from an open menu. */
  key(e) {
    const n = /^Digit([1-8])$/.exec(e.code);
    return !!(this.menu && n && this.choose(Number(n[1]) - 1));
  }
}

// ---- a tiny synth: beeps, shots, thuds ---------------------------------------------------------------------------------

class Synth {
  constructor(camera) {
    this.camera = camera;
    this.ctx = null;
    this.count = 0;
  }

  #ready() {
    if (!this.ctx) {
      const AC = window.AudioContext ?? window.webkitAudioContext;
      if (!AC) return null;
      try {
        this.ctx = new AC();
        this.out = this.ctx.createGain();
        this.out.gain.value = 0.5;
        this.out.connect(this.ctx.destination);
        const n = this.ctx.sampleRate;
        this.noise = this.ctx.createBuffer(1, n, n);
        const data = this.noise.getChannelData(0);
        for (let i = 0; i < n; i++) data[i] = Math.random() * 2 - 1;
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx.state === 'running' ? this.ctx : null;
  }

  /** name: one of the built-in sounds or 'tone'; o: { at, volume, pitch, freq, seconds, type }. */
  play(name, o = {}) {
    const ctx = this.#ready();
    this.count++;
    if (!ctx) return;
    // Quieter with distance from the camera; silent beyond about 80 m.
    let vol = Math.min(2, Math.max(0, o.volume ?? 1));
    if (Array.isArray(o.at)) vol *= Math.max(0, 1 - Math.hypot(o.at[0] - this.camera.position.x, o.at[1] - this.camera.position.y, o.at[2] - this.camera.position.z) / 80) ** 2;
    if (vol < 0.005) return;
    const t = ctx.currentTime, k = o.pitch ?? 1;
    const tone = (type, f0, f1, dur, gain, delay = 0) => {
      const osc = ctx.createOscillator(), g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f0 * k, t + delay);
      if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1 * k), t + delay + dur);
      g.gain.setValueAtTime(0.0001, t + delay);
      g.gain.exponentialRampToValueAtTime(gain * vol, t + delay + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + delay + dur);
      osc.connect(g).connect(this.out);
      osc.start(t + delay);
      osc.stop(t + delay + dur + 0.02);
    };
    const noise = (dur, gain, freq, q = 0.7, type = 'lowpass') => {
      const src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
      src.buffer = this.noise;
      f.type = type;
      f.frequency.value = freq * k;
      f.Q.value = q;
      g.gain.setValueAtTime(gain * vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f).connect(g).connect(this.out);
      src.start(t, Math.random() * 0.5, dur + 0.02);
    };
    switch (name) {
      case 'tone': return tone(o.type ?? 'sine', o.freq ?? 440, o.freq ?? 440, o.seconds ?? 0.2, 0.4);
      case 'beep': return tone('square', 880, 880, 0.12, 0.25);
      case 'click': return tone('square', 1500, 900, 0.04, 0.3);
      case 'coin': return tone('square', 988, 988, 0.08, 0.25), tone('square', 1319, 1319, 0.25, 0.25, 0.08);
      case 'jump': return tone('sine', 300, 720, 0.22, 0.4);
      case 'shot': return noise(0.16, 0.9, 2400), tone('square', 220, 60, 0.1, 0.35);
      case 'thud': return tone('sine', 130, 45, 0.2, 0.8), noise(0.08, 0.3, 500);
      case 'boom': return noise(0.9, 1.2, 700), tone('sine', 90, 30, 0.7, 1);
      case 'whoosh': return noise(0.4, 0.5, 1200, 2, 'bandpass');
      case 'win': return [523, 659, 784, 1047].forEach((f, i) => tone('triangle', f, f, 0.22, 0.4, i * 0.12));
      case 'lose': return [392, 330, 262].forEach((f, i) => tone('triangle', f, f, 0.3, 0.4, i * 0.18));
      case 'engine': return tone('sawtooth', 70, 80, 0.45, 0.25), noise(0.45, 0.12, 300);
      default: return tone('square', 880, 880, 0.12, 0.25);
    }
  }
}
