// A session = one shared world + the players in it + its assistant.
// The server is authoritative for the world; clients only render it.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { World } from './world.js';
import { Builder } from './builder.js';
import { runDemo } from './demo.js';
import { Interview } from './interview.js';
import { runTool } from './builder.js';
import { keepAsset } from './library.js';
import { upgradeCity, POOLS } from './curated.js';
import { sketchfabConnected } from './assets.js';
import { detachId } from '../public/js/ids.js';
import { handleInteract } from './interact.js';
import { Rules } from './rules.js';
import { Equip } from './equip.js';
import { Destruction } from './destruction.js';
import { Scripts, canEdit, isCreator } from './scripts.js';
import { submitProfile, profiledAmong } from './profiles.js';
import { checkCharacter, expressionRefusal, cleanExpression } from './characters.js';
import { hasAnim, createAnim, createEdit } from './anims.js';
import { handleAnimLib, ownerTag } from './anim-lib.js';
import { resolvePose, tidyPose, poseDef } from '../public/js/posing.js';
import { lookResult } from './look.js';

const DATA_DIR = path.resolve('data', 'sessions');
const POSE_HZ = 12;
const HEARTBEAT_MS = 20_000; // sockets that miss a ping for this long are dropped
const MAX_LOG = 60;
const PLAYER_COLORS = ['#ff6b6b', '#4dabf7', '#51cf66', '#fcc419', '#cc5de8', '#ff922b', '#20c997', '#f06595'];

const sessions = new Map();

/** An already open session, or null (never creates one). */
export const openSession = (id) => sessions.get(id) ?? null;

export function getSession(id) {
  let s = sessions.get(id);
  if (!s) {
    s = new Session(id);
    sessions.set(id, s);
  }
  return s;
}

export function sessionStats() {
  return [...sessions.values()].map((s) => ({ id: s.id, players: s.players.size, entities: s.world.entities.size }));
}

class Session {
  constructor(id) {
    this.id = id;
    this.file = path.join(DATA_DIR, `${id}.json`);
    this.world = new World(load(this.file));
    // Older realistic cities get newer street life (walkers) when they are loaded.
    if (sketchfabConnected()) {
      let changed = false;
      for (const e of this.world.entities.values()) if (e.kind === 'city' && upgradeCity(e)) changed = true;
      if (changed) this.#scheduleSave();
    }
    this.players = new Map();
    this.log = [];
    this.builder = new Builder(this);
    this.demoRunning = false;
    this.posesDirty = false;
    this.saveTimer = null;
    this.interview = null; // setup interview in progress
    this.hideQueue = Promise.resolve(); // detach hides, one at a time (see #hideCityProp)
    this.drivers = new Map(); // vehicle / mount id -> { by, at, d } whose 'body' poses are relayed
    this.rules = new Rules(this); // game rules: triggers and actions (rules.js)
    this.equip = new Equip(this); // held items, validated use, health (equip.js)
    this.destruction = new Destruction(this); // damage records, blasts and hits, repair (destruction.js, docs/destruction.md)
    this.scripts = new Scripts(this); // scripting: the script channel, authority, the assistant's script tools (scripts.js)
    this.ticker = setInterval(() => this.#flushPoses(), 1000 / POSE_HZ);
    this.heartbeat = setInterval(() => this.#heartbeat(), HEARTBEAT_MS);
  }

  // ---- players ---------------------------------------------------------

  join(ws, rawName, rawCid, { local = false } = {}) {
    const name = cleanName(rawName) || `guest-${Math.floor(Math.random() * 900 + 100)}`;
    const player = {
      id: randomUUID().slice(0, 8),
      name,
      color: PLAYER_COLORS[this.players.size % PLAYER_COLORS.length],
      ws,
      p: [0, 25, 80],
      yaw: 0,
      pitch: -0.1,
      alive: true, // answered the last heartbeat ping
      send: (msg) => send(ws, msg), // to this player only (rules.js)
      // Stable id of this browser (localStorage): how a world knows its creator again. Never sent to others.
      cid: typeof rawCid === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(rawCid) ? rawCid : null,
      local, // on the machine running the server: counts as the creator (index.js)
    };
    // The first player with an id to enter a world is its creator (docs/scripting.md).
    if (!this.world.creator && player.cid) {
      this.world.creator = player.cid;
      this.#scheduleSave();
    }
    ws.on('pong', () => (player.alive = true));
    this.players.set(player.id, player);
    send(ws, {
      t: 'welcome',
      now: Date.now(), // shared clock for creature movement
      you: publicPlayer(player),
      session: this.id,
      // Hidden templates (spawned from by rules) stay on the server; rules carry their sentence.
      // (forClients: what a server without WORLD_DEV_ADULT=1 leaves out, server/adult.js)
      world: this.world.forClients({ ...this.world.toJSON(), creator: undefined, entities: [...this.world.entities.values()].filter((e) => !e.template), rules: this.world.rulesOut() }),
      scripts: this.scripts.welcome(player), // script variables, who hosts, who controls what, may this player build
      players: [...this.players.values()].filter((p) => p !== player).map(publicPlayer),
      log: this.log,
      busy: this.builder.running || this.demoRunning,
      // Models in this world already profiled: the client does not send those again.
      profiled: profiledAmong([...this.world.entities.values()].map((e) => e.asset).filter(Boolean)),
    });
    this.broadcast({ t: 'join', player: publicPlayer(player) }, player.id);
    this.system(`${name} joined.`);
    this.rules.onJoin(player); // timers on screen, "game start" and "players" rules
    this.equip.onJoin(player); // full health, empty hands
    this.scripts.onJoin(player); // names the host client
    // Someone entering a fresh, empty world gets the setup interview. If they dropped out
    // mid-interview (a reconnect), they carry on where they were.
    const paused = this.pausedInterview;
    const iv = this.interview;
    if (iv && iv.player.name === player.name) {
      // The same person on a new socket before the old one closed (a network blip or a second
      // tab): the interview moves to the new connection, and the old one stops showing it.
      send(iv.player.ws, { t: 'question_done' });
      iv.player = player;
      send(ws, iv.questionMessage());
    } else if (!this.interview && paused && paused.player.name === player.name && Date.now() - paused.at < 10 * 60 * 1000 && !this.world.profile) {
      this.pausedInterview = null;
      this.interview = paused.iv;
      this.interview.player = player;
      send(ws, this.interview.questionMessage());
    } else if (!this.world.profile && this.world.entities.size === 0 && !this.interview) this.#startInterview(player);
    else if (this.interview) send(ws, { t: 'log', entry: { role: 'system', text: `${this.interview.player.name} is setting up this world.`, at: Date.now() } });
    return player;
  }

  leave(player) {
    if (!this.players.delete(player.id)) return;
    this.scripts.onLeave(player);
    for (const [id, o] of this.drivers) if (o.by === player.id) this.drivers.delete(id);
    // An interview already handed to a newer socket of the same person (see join) stays running.
    if (this.interview?.player === player) {
      this.pausedInterview = { player, iv: this.interview, at: Date.now() };
      this.interview = null;
    }
    this.broadcast({ t: 'leave', id: player.id });
    this.system(`${player.name} left.`);
  }

  handle(player, msg) {
    switch (msg?.t) {
      case 'pose': {
        const p = msg.p;
        if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite)) return;
        if (!Number.isFinite(msg.yaw) || !Number.isFinite(msg.pitch)) return;
        player.p = p;
        player.yaw = msg.yaw;
        player.pitch = msg.pitch;
        // Walking players (player.js): mode, animation, character, body heading, feet, speed.
        player.mode = POSE_MODES.has(msg.m) ? msg.m : 'fly';
        player.anim = POSE_ANIMS.has(msg.a) ? msg.a : 'idle';
        player.char = CHARACTER_ASSETS.has(msg.c) || msg.c === CUSTOM_CHARACTER ? msg.c : null;
        // A character of their own (player.js "Customize my character"): the spec arrives with
        // a pose now and then; it is checked like any character and passed on when it changed.
        if (msg.cs !== undefined) {
          const spec = playerSpec(msg.cs, !!this.world.mature);
          const key = spec && JSON.stringify(spec);
          if (spec && key !== player.specKey) {
            player.spec = spec;
            player.specKey = key;
            player.specFresh = true;
          }
        }
        player.h = Number.isFinite(msg.h) ? msg.h : null;
        player.f = Array.isArray(msg.f) && msg.f.length === 3 && msg.f.every(Number.isFinite) ? msg.f : null;
        player.sp = Number.isFinite(msg.sp) ? Math.min(30, Math.max(0, msg.sp)) : 0;
        // Driving or riding (vehicles.js): the vehicle's id and the seat, so the avatar sits in it.
        const ride = typeof msg.v === 'string' ? this.world.entities.get(msg.v) : null;
        player.v = ride?.kind === 'object' && (RIDES.has(ride.interact?.type) || ride.scripts?.length) ? ride.id : null; // a car, a mount, or a scripted thing they control
        player.vs = player.v && Number.isInteger(msg.vs) && msg.vs >= 0 && msg.vs < 12 ? msg.vs : 0;
        // An emote ("/emote wave"): a clip of the animation registry (anims.js), and a counter
        // that changes when the same one is started again.
        player.em = typeof msg.e === 'string' && msg.e.length <= 121 && hasAnim(msg.e) ? msg.e : null;
        player.en = player.em && Number.isInteger(msg.en) ? msg.en & 0xffff : 0;
        // A face ("/face happy"): a preset of expressions.json and its intensity, on their own
        // character only; mature ones only in a mature world and on an adult body (characters.js).
        player.fx = null;
        if (typeof msg.fx === 'string' && msg.fx.length <= 40 && player.char === CUSTOM_CHARACTER) {
          const fi = Number.isFinite(msg.fi) ? Math.round(Math.min(1.25, Math.max(0, msg.fi)) * 100) / 100 : 1;
          const { value } = cleanExpression({ name: msg.fx, intensity: fi });
          if (value && !expressionRefusal(player.spec ?? { base: 'john' }, value, { mature: !!this.world.mature })) (player.fx = value.name), (player.fi = fi);
        }
        // A held pose ("Pose" in Customize my character; public/js/posing.js), checked like an
        // object's pose. It comes with every pose message while it is held, as emotes do.
        player.po = msg.po && player.mode !== 'fly' ? tidyPose(resolvePose(msg.po)) : null;
        this.equip.onPose(player, msg); // ia: aiming, light on (the item in hand is set by 'equip')
        this.posesDirty = true;
        return;
      }
      case 'ask': {
        const text = cleanText(msg.text, 600);
        if (!text) return;
        const aim = Array.isArray(msg.aim) && msg.aim.length === 3 && msg.aim.every(Number.isFinite) ? msg.aim : null;
        this.#addLog({ role: 'player', from: player.name, color: player.color, text, toAssistant: true });
        // Only the creator asks the assistant for things, unless the world is open to everyone (set_world_access).
        if (!canEdit(this, player)) return send(player.ws, { t: 'log', entry: { role: 'assistant', text: 'Only the creator of this world can ask me to build or change things here. You can play everything in it, though.', to: player.name, toId: player.id, at: Date.now() } });
        if (this.demoRunning) return this.system('Wait for the demo build to finish.');
        this.builder.enqueue({ rid: randomUUID().slice(0, 8), player, text, aim });
        return;
      }
      case 'chat': {
        const text = cleanText(msg.text, 600);
        if (text) this.#addLog({ role: 'player', from: player.name, color: player.color, text });
        return;
      }
      case 'answer': {
        const iv = this.interview;
        if (!iv || iv.player !== player) return;
        if (msg.skip) return this.#finishInterview(true);
        const value = cleanText(msg.value, 200);
        if (!value) return;
        if (iv.answer(String(msg.id), value)) this.#finishInterview(false);
        else send(player.ws, iv.questionMessage());
        return;
      }
      case 'edit': {
        // Focus-mode edits: same validation as the assistant's update_entity.
        const now = Date.now();
        player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
        if (player.edits.length >= 10) return;
        player.edits.push(now);
        if (typeof msg.id !== 'string') return;
        // Players who may not build can still move things by playing (a crate comes to rest, a door opens).
        if (!canEdit(this, player) && (msg.remove === true || !msg.set || typeof msg.set !== 'object' || !Object.keys(msg.set).every((k) => PLAY_EDITS.has(k)))) {
          return send(player.ws, { t: 'log', entry: { role: 'system', text: 'Only the creator can edit this world.', error: true, at: Date.now() } });
        }
        if (msg.remove === true) {
          runTool(this, 'remove_entities', { ids: [msg.id] }, player).catch((err) => console.error('[edit]', err));
          return;
        }
        if (!msg.set || typeof msg.set !== 'object') return;
        runTool(this, 'update_entity', { id: msg.id, set: msg.set }, player)
          .then((r) => r.is_error && send(player.ws, { t: 'log', entry: { role: 'system', text: `Could not apply that: ${r.content}`, error: true, at: Date.now() } }))
          .catch((err) => console.error('[edit]', err));
        return;
      }
      case 'detach': {
        // Focus mode: one city walker / car / standing person becomes its own object, so it can
        // get any behavior. The city hides that one.
        const now = Date.now();
        player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
        if (player.edits.length >= 10) return;
        player.edits.push(now);
        const city = this.world.entities.get(msg.city);
        // 'car' is a parked car (a player gets into it: vehicles.js takeCityCar). Street furniture
        // and trees are detached to be moved (focus mode "Move"), which only builders may do.
        const editor = canEdit(this, player);
        const prop = ['walker', 'traffic', 'person', 'car'].includes(msg.prop) || (editor && DETACH_TO_MOVE.has(msg.prop)) ? msg.prop : null;
        if (city?.kind !== 'city' || !prop || !Number.isInteger(msg.idx) || msg.idx < 0 || msg.idx > 1e6) return;
        const input = { id: detachId(city.id, prop, msg.idx) };
        for (const k of ['name', 'asset', 'height', 'scale', 'position', 'rotation_y', 'facing_offset', 'align_long', 'behavior', 'interact', ...(editor ? ['clip'] : [])]) if (msg[k] !== undefined) input[k] = msg[k];
        (async () => {
          const r = await runTool(this, 'create_object', input, player);
          if (r.is_error) return send(player.ws, { t: 'log', entry: { role: 'system', text: `Could not do that: ${r.content}`, error: true, at: Date.now() } });
          await this.#hideCityProp(city.id, `${prop}:${msg.idx}`, player);
        })().catch((err) => console.error('[detach]', err));
        return;
      }
      case 'body': {
        // Physics (physics.js): the player holding or throwing a pickup, or driving a vehicle or
        // riding a mount (vehicles.js), streams its pose while it moves. Relayed to the others
        // only, never saved: at rest that player sends a normal edit.
        const now = Date.now();
        player.bodies = (player.bodies ?? []).filter((t) => now - t < 1000);
        if (player.bodies.length >= 40) return;
        player.bodies.push(now);
        const { p, q } = msg;
        if (typeof msg.c === 'string') {
          // A parked city car somebody shoves with their car (solids.js): c = the city, i = the
          // car's index. Relayed like a pickup; where it comes to rest it is detached (above).
          if (this.world.entities.get(msg.c)?.kind !== 'city' || !Number.isInteger(msg.i) || msg.i < 0 || msg.i > 1e6) return;
          if (!Array.isArray(p) || p.length !== 3 || !p.every((n) => Number.isFinite(n) && Math.abs(n) < 1e5)) return;
          if (!Array.isArray(q) || q.length !== 4 || !q.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.001)) return;
          this.broadcast({ t: 'body', c: msg.c, i: msg.i, by: player.id, p, q, ...(msg.r ? { r: 1 } : {}) }, player.id);
          return;
        }
        const e = typeof msg.id === 'string' ? this.world.entities.get(msg.id) : null;
        if (msg.sc) return e?.kind === 'object' ? this.scripts.onBody(player, e, msg) : undefined; // moved by a script (scripts.js)
        const type = e?.kind === 'object' ? e.interact?.type : null;
        if (type !== 'pickup' && !RIDES.has(type)) return;
        if (!Array.isArray(p) || p.length !== 3 || !p.every((n) => Number.isFinite(n) && Math.abs(n) < 1e5)) return;
        if (!Array.isArray(q) || q.length !== 4 || !q.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.001)) return;
        if (type === 'pickup') {
          this.broadcast({ t: 'body', id: e.id, by: player.id, p, q, ...(msg.h ? { h: 1 } : {}), ...(msg.r ? { r: 1 } : {}) }, player.id);
          return;
        }
        // Vehicles and mounts: one authority at a time. Another player takes over only when the
        // current one went quiet, or by getting into a vehicle nobody is in (still rolling).
        const owner = this.drivers.get(e.id);
        if (owner && owner.by !== player.id && now - owner.at < 1500 && !(msg.d && !owner.d)) return;
        if (msg.r) this.drivers.delete(e.id);
        else this.drivers.set(e.id, { by: player.id, at: now, d: !!msg.d });
        const s = Number.isFinite(msg.s) ? Math.max(-100, Math.min(100, msg.s)) : 0;
        const st = Number.isFinite(msg.st) ? Math.max(-1.5, Math.min(1.5, msg.st)) : 0;
        this.broadcast({ t: 'body', id: e.id, by: player.id, p, q, s, st, ...(msg.d ? { d: 1 } : {}), ...(msg.r ? { r: 1 } : {}) }, player.id);
        return;
      }
      case 'profile': {
        // A model this client measured (public/js/profile.js): checked strictly and stored once
        // per asset in data/profiles.json (see profiles.js). At most 20 a minute per player.
        const now = Date.now();
        player.profiles = (player.profiles ?? []).filter((t) => now - t < 60_000);
        if (player.profiles.length >= 20) return;
        player.profiles.push(now);
        submitProfile(msg.asset, msg.profile)
          .then((r) => !r.ok && r.reason !== 'already known' && console.warn(`[profiles] refused ${String(msg.asset).slice(0, 40)} from ${player.name}: ${r.reason}`))
          .catch((err) => console.error('[profiles]', err));
        return;
      }
      case 'keep':
        if (typeof msg.kind === 'string' && typeof msg.asset === 'string') keepAsset(msg.kind, msg.asset, msg.name, msg.thumb).catch(() => {});
        return;
      case 'pose_preset': {
        // "Save as preset" in the pose editor (public/js/pose-editor.js): the pose becomes a held
        // procedural clip of the registry (custom/pose_<name>, tagged "pose"), for every world and
        // every rig (/api/anims/poses lists them). Builders only.
        const now = Date.now();
        player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
        if (player.edits.length >= 10) return;
        player.edits.push(now);
        const reply = (text, error = false) => send(player.ws, { t: 'log', entry: { role: 'system', text, ...(error ? { error: true } : {}), at: Date.now() } });
        if (!canEdit(this, player)) return reply('Only the creator can save poses in this world.', true);
        const pose = resolvePose(msg.pose);
        const name = cleanText(msg.name, 36).replace(/^pose\s+/i, '');
        if (!pose || !/[a-z]/i.test(name)) return reply('A pose preset needs a pose and a name with letters.', true);
        createAnim({ ...poseDef(pose, `pose ${name}`), description: `a held pose: ${name}`, tags: ['pose', pose.mask === 'upper' ? 'upper body' : 'full body'] })
          .then((e) => reply(`Saved the pose "${name}" (${e.id}): it is in the pose presets now, and plays as clip "${e.id}" too.`))
          .catch((err) => reply(`Could not save the pose: ${err.message}`, true));
        return;
      }
      case 'anim_save': {
        // "Save" in the animation editor (public/js/anim-editor.js): a procedural clip (kind
        // 'proc', anim-proc.js) or an edit of another clip (kind 'edit', anim-edit.js) becomes
        // custom/<name> of the registry, for every world and rig. The clip an edit changes stays
        // as it is. Builders only; the answer goes back to the editor (anim_saved).
        const now = Date.now();
        player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
        if (player.edits.length >= 10) return;
        player.edits.push(now);
        const rid = typeof msg.rid === 'string' ? msg.rid.slice(0, 24) : null;
        const answer = (body) => send(player.ws, { t: 'anim_saved', rid, ...body });
        if (!canEdit(this, player)) return answer({ error: 'Only the creator can save animations in this world.' });
        const def = msg.def && typeof msg.def === 'object' && !Array.isArray(msg.def) ? msg.def : null;
        if (!def || !['proc', 'edit'].includes(msg.kind)) return answer({ error: 'Nothing to save.' });
        const tags = ['editor', ...((def.mask === 'upper') ? ['upper body'] : [])];
        const extra = { owner: ownerTag(player.cid) }; // (who may rename and delete it: anim-lib.js)
        (msg.kind === 'edit' ? createEdit({ ...def, tags }, extra) : createAnim({ ...def, tags }, extra))
          .then((e) => answer({ id: e.id, name: e.name, duration: e.duration, loop: e.loop, kind: e.kind }))
          .catch((err) => answer({ error: err.message }));
        return;
      }
      case 'anim_lib':
        // The creator's own animations (focus panel, public/js/anim-lib.js): list, save a model's
        // or a library's clip as their own, import, rename, delete (server/anim-lib.js). Answers
        // go back as anim_saved { rid, op }.
        return handleAnimLib(player, msg, { edit: canEdit(this, player), creator: isCreator(this, player) });
      case 'equip': // take, drop or select a held item
      case 'use': // a shot, swing, throw, impact or reload, validated in equip.js
        return this.equip.handle(player, msg);
      case 'interact':
        // E on a door, switch or light: rate-limited, reach-checked against the last pose,
        // applied as an upsert of the entity's `state` (saved and broadcast). See interact.js.
        return handleInteract(this, player, msg);
      case 'event':
        // A zone entered or left, or an object touched: seen by the client that owns the player,
        // checked here (distance to the last pose, rate) before any rule runs. See rules.js.
        return this.rules.onEvent(player, msg);
      case 'rule': {
        // Focus panel: delete one rule.
        const now = Date.now();
        player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
        if (player.edits.length >= 10 || typeof msg.remove !== 'string' || !canEdit(this, player)) return;
        player.edits.push(now);
        runTool(this, 'set_rules', { remove: [msg.remove] }, player).catch((err) => console.error('[rule]', err));
        return;
      }
      case 'destruction':
        // Repair, on / off, protect (builders only; destruction.js). Damage itself never comes from a client directly.
        return this.destruction.handle(player, msg);
      case 'script':
        // Scripts: variables, events, effects, control and logs from the machines that run them (scripts.js).
        return this.scripts.handle(player, msg);
      case 'look_result':
        // A picture the assistant asked this browser for (look.js): only answers to a pending request count.
        return lookResult(this, player, msg);
      case 'cmd':
        return this.#command(player, msg.name);
    }
  }

  #command(player, name) {
    if (['clear', 'setup', 'demo'].includes(name) && !canEdit(this, player)) return void send(player.ws, { t: 'log', entry: { role: 'system', text: 'Only the creator can do that in this world.', error: true, at: Date.now() } });
    switch (name) {
      case 'mature-on':
      case 'mature-off':
        // The character panel's "Mature content" switch (the creator only; also set_world_access).
        if (!this.world.matureAllowed) return void send(player.ws, { t: 'log', entry: { role: 'system', text: 'That setting is not available on this server.', error: true, at: Date.now() } }); // WORLD_DEV_ADULT (adult.js)
        if (!isCreator(this, player)) return void send(player.ws, { t: 'log', entry: { role: 'system', text: 'Only the creator of this world can switch mature content.', error: true, at: Date.now() } });
        this.applyOp({ kind: 'access', mature: name === 'mature-on' });
        this.system(`${player.name} switched mature content ${name === 'mature-on' ? 'on' : 'off'}.`);
        return;
      case 'repair':
      case 'destruction-on':
      case 'destruction-off':
        // /repair, /destruction on|off (builders; destruction.js)
        return void this.destruction.handle(player, { do: name === 'repair' ? 'repair' : name.slice(12) });
      case 'stop':
        this.builder.stop();
        this.system(`${player.name} stopped the assistant.`);
        return;
      case 'restart':
        this.rules.restart(player);
        this.system(`${player.name} restarted the game.`);
        return;
      case 'clear':
        this.applyOp({ kind: 'clear', resetEnv: true });
        this.system(`${player.name} cleared the world.`);
        return;
      case 'setup':
        if (this.interview) return this.system(`${this.interview.player.name} is already answering the setup questions.`);
        this.#startInterview(player);
        return;
      case 'demo':
        if (this.builder.running || this.demoRunning) return this.system('The assistant is busy; try /demo again in a moment.');
        this.demoRunning = true;
        runDemo(this, player).finally(() => {
          this.demoRunning = false;
          this.status('idle');
        });
        return;
    }
  }

  /**
   * Hides one city prop after it was detached. Hides run one at a time, each reading the city
   * only once the previous one is applied, so quick detaches never drop each other's flag.
   */
  #hideCityProp(cityId, key, player) {
    const run = this.hideQueue.then(() => {
      const fresh = this.world.entities.get(cityId);
      if (fresh?.kind !== 'city') return;
      return runTool(this, 'update_entity', { id: cityId, set: { prop_overrides: { ...(fresh.prop_overrides ?? {}), [key]: { hidden: true } } } }, player);
    });
    this.hideQueue = run.catch(() => {});
    return run;
  }

  // ---- setup interview --------------------------------------------------

  #startInterview(player) {
    this.interview = new Interview(player);
    send(player.ws, this.interview.questionMessage());
  }

  #finishInterview(skipped) {
    const iv = this.interview;
    this.interview = null;
    send(iv.player.ws, { t: 'question_done' });
    if (skipped) {
      if (!this.world.profile) this.applyOp({ kind: 'profile', profile: { skipped: true }, replace: true });
      return;
    }
    this.applyOp({ kind: 'profile', profile: iv.answers, replace: true });
    this.system(`${iv.player.name} set up the world: ${Object.values(iv.answers).join(' · ')}`);
    this.builder.enqueue({
      rid: randomUUID().slice(0, 8),
      player: iv.player,
      text: 'Build the starting world for this brief (see the style profile). It should look great from where I am standing.',
      aim: null,
    });
  }

  // ---- world -----------------------------------------------------------

  applyOp(op) {
    const prev = op.kind === 'upsert' ? this.world.entities.get(op.entity.id) : null;
    const out = this.world.apply(op);
    // A hidden template is not drawn anywhere: clients only hear that it is gone.
    if (op.kind === 'upsert' && op.entity.template) {
      if (prev && !prev.template) this.broadcast({ t: 'op', op: { kind: 'remove', ids: [op.entity.id] } });
    } else this.broadcast({ t: 'op', op: out });
    this.#scheduleSave();
    this.rules?.afterOp(op, prev); // "when X changes state", "when a pickup is put in a zone"
    this.scripts?.afterOp(op);
  }

  /** A validated tool call from inside the server (scripts.js: spawns, environment changes). */
  runTool(name, input, player = null) {
    return runTool(this, name, input, player);
  }

  /** Something outside the entities changed (rules.js: a once-rule fired): save soon. */
  touch() {
    this.#scheduleSave();
  }

  teleport(playerId, position, lookAt) {
    const msg = { t: 'teleport', p: position, lookAt: lookAt ?? null };
    if (playerId) {
      const p = this.players.get(playerId);
      if (p) send(p.ws, msg);
    } else this.broadcast(msg);
  }

  // ---- assistant output --------------------------------------------------

  status(state, player = null, detail = null) {
    this.broadcast({ t: 'status', state, by: player?.name ?? null, byId: player?.id ?? null, detail });
  }

  assistantDelta(req, text) {
    this.broadcast({ t: 'assistant_delta', rid: req.rid, text });
  }

  assistantDone(req, text, isError = false) {
    this.#addLog({ role: 'assistant', text, to: req.player.name, toId: req.player.id, rid: req.rid, error: isError });
  }

  /** The assistant's opening sentence ("On it: ..."), logged and spoken while it still builds. */
  assistantInterim(req, text) {
    this.#addLog({ role: 'assistant', text, to: req.player.name, toId: req.player.id, rid: req.rid, interim: true });
  }

  system(text) {
    this.#addLog({ role: 'system', text });
  }

  #addLog(entry) {
    entry.at = Date.now();
    this.log.push(entry);
    if (this.log.length > MAX_LOG) this.log.shift();
    this.broadcast({ t: 'log', entry });
  }

  // ---- plumbing --------------------------------------------------------

  broadcast(msg, exceptId = null) {
    const data = JSON.stringify(msg);
    for (const p of this.players.values()) if (p.id !== exceptId) send(p.ws, data);
  }

  #flushPoses() {
    if (!this.posesDirty || this.players.size < 2) return;
    this.posesDirty = false;
    const list = [...this.players.values()].map((p) => ({ id: p.id, ...poseOf(p), ...(p.specFresh && p.spec ? { cs: p.spec } : {}) }));
    for (const p of this.players.values()) p.specFresh = false;
    this.broadcast({ t: 'poses', list });
  }

  /** Drops sockets that stopped answering pings (dead connections never send a close). */
  #heartbeat() {
    for (const p of this.players.values()) {
      if (p.ws.readyState !== 1) continue;
      if (!p.alive) {
        p.ws.terminate(); // its 'close' event calls leave()
        continue;
      }
      p.alive = false;
      p.ws.ping();
    }
  }

  #scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFile(this.file, JSON.stringify(this.world.toJSON()), (err) => err && console.error('[session] save failed', err));
    }, 1000);
  }
}

function load(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

const publicPlayer = (p) => ({ id: p.id, name: p.name, color: p.color, ...poseOf(p), ...(p.spec ? { cs: p.spec } : {}) });
// What other players see of someone (avatars.js). m/a/c/h/f/sp are only there while walking.
const poseOf = (p) => (p.mode && p.mode !== 'fly'
  ? { p: p.p, yaw: p.yaw, pitch: p.pitch, m: p.mode, a: p.anim, c: p.char, h: p.h, f: p.f, sp: p.sp, ...(p.v ? { v: p.v, vs: p.vs } : {}), ...(p.em ? { e: p.em, en: p.en } : {}), ...(p.fx ? { fx: p.fx, fi: p.fi } : {}), ...(p.po ? { po: p.po } : {}), ...Equip.pose(p) }
  : { p: p.p, yaw: p.yaw, pitch: p.pitch });
const PLAY_EDITS = new Set(['position', 'rotation_y', 'rotation', 'state', 'snap_to_ground']); // edits that playing makes (physics.js, vehicles.js, interact.js)
const RIDES = new Set(['vehicle', 'mount']); // interact types players drive or ride (vehicles.js)
const DETACH_TO_MOVE = new Set(['lamp', 'bin', 'hydrant', 'bench', 'shrub', 'tree']); // city props focus mode can turn into objects to move
const POSE_MODES = new Set(['fly', 'first', 'third']);
const POSE_ANIMS = new Set(['idle', 'walk', 'run', 'sit']);
// Player characters: the curated animated people (public/js/avatars.js CHARACTERS lists the walkers).
const CHARACTER_ASSETS = new Set([...POOLS.walker, ...POOLS.person].map((c) => c.asset));
const CUSTOM_CHARACTER = 'mh'; // pose c of a player with their own John / Jane spec (pose cs)
/** A player's character spec, checked and clamped like a character object's (null if it is not one). mature: the world's setting. */
function playerSpec(raw, mature = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let spec;
  try {
    const text = JSON.stringify(raw);
    if (text.length > 12000) return null;
    spec = JSON.parse(text);
  } catch {
    return null;
  }
  const out = {};
  if (spec.base === 'jane' || spec.base === 'john') out.base = spec.base;
  if (spec.modifiers && typeof spec.modifiers === 'object' && !Array.isArray(spec.modifiers)) out.modifiers = Object.fromEntries(Object.entries(spec.modifiers).filter(([k, v]) => k.length < 90 && Number.isFinite(v)).slice(0, 300));
  for (const k of ['skin', 'eyes', 'hair', 'hair_color', 'eyebrows', 'eyelashes']) if (typeof spec[k] === 'string' && spec[k].length <= 80) out[k] = spec[k];
  if (Array.isArray(spec.clothes)) out.clothes = spec.clothes.slice(0, 16).filter((c) => typeof c === 'string' || (c && typeof c.id === 'string')).map((c) => (typeof c === 'string' ? c.slice(0, 80) : { id: c.id.slice(0, 80), ...(typeof c.color === 'string' ? { color: c.color } : {}) }));
  if (spec.unrealistic === true) out.unrealistic = true;
  if (spec.expression !== undefined) out.expression = spec.expression; // kept only if allowed (dropRefused)
  return checkCharacter(out, { mature, dropRefused: true }) ? null : out;
}
const cleanName = (s) => (typeof s === 'string' ? s.replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 24) : '');
const cleanText = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
