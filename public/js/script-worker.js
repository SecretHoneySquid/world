// The script sandbox: runs a world's scripts (docs/scripting.md, docs/script-api.md).
//
// One file, two homes:
//   - in the browser it is a dedicated Web Worker (scripts.js starts it; the server sends this file
//     with a Content-Security-Policy that forbids every network request from it);
//   - on the server it is evaluated inside a node:vm context by the headless test harness
//     (server/script-test-worker.js), which passes a `__bridge` function.
// It talks to its host only in JSON messages. Host -> here: init, scripts, start, stop, tick.
// Here -> host: out { cmds, logs, ms } once per tick, and mark { key } before a risky run.
// A tick carries the world as the scripts may see it (entity poses, players, input, variable
// changes, events, query results); the scripts' writes leave as a list of commands that the host
// applies. Nothing else crosses: a script has no DOM, network, storage or timers of its own.
//
// Classic script (no imports), deliberately free of host objects.

(function () {
  'use strict';

  const G = typeof self !== 'undefined' ? self : globalThis;
  let post;
  const perf = typeof performance !== 'undefined' && performance.now ? performance : null;
  const now = perf ? () => perf.now() : () => Date.now();

  // ---- limits ---------------------------------------------------------------------------------
  const TICK_BUDGET_MS = 8; // a script that uses more than this in one tick gets a strike
  const MAX_STRIKES = 30; // strikes in a row-ish (they decay) before the script is suspended
  const MAX_CMDS = 600; // commands per tick, all scripts together
  const MAX_LOGS = 40; // log lines per tick
  const MAX_TIMERS = 200; // per instance
  const MAX_HANDLERS = 200; // per instance
  const LINE_OFFSET = 3; // lines new Function() puts before the source

  // ---- tiny maths -----------------------------------------------------------------------------
  const num = (n, d = 0) => (typeof n === 'number' && isFinite(n) ? n : d);
  /** Anything vector-like -> { x, y, z }. */
  const V = (a, b, c) => {
    if (typeof a === 'number') return { x: num(a), y: num(b), z: num(c) };
    if (Array.isArray(a)) return { x: num(a[0]), y: num(a[1]), z: num(a[2]) };
    if (a && typeof a === 'object') return { x: num(a.x), y: num(a.y), z: num(a.z) };
    return { x: 0, y: 0, z: 0 };
  };
  const arr = (v) => [v.x, v.y, v.z];
  const vec = Object.assign((x, y, z) => V(x, y, z), {
    add: (a, b) => ((a = V(a)), (b = V(b)), { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }),
    sub: (a, b) => ((a = V(a)), (b = V(b)), { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
    scale: (a, s) => ((a = V(a)), { x: a.x * s, y: a.y * s, z: a.z * s }),
    dot: (a, b) => ((a = V(a)), (b = V(b)), a.x * b.x + a.y * b.y + a.z * b.z),
    cross: (a, b) => ((a = V(a)), (b = V(b)), { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }),
    len: (a) => ((a = V(a)), Math.hypot(a.x, a.y, a.z)),
    dist: (a, b) => ((a = V(a)), (b = V(b)), Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)),
    norm: (a) => {
      a = V(a);
      const l = Math.hypot(a.x, a.y, a.z) || 1;
      return { x: a.x / l, y: a.y / l, z: a.z / l };
    },
    lerp: (a, b, t) => ((a = V(a)), (b = V(b)), { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t }),
    /** The horizontal direction of a heading in degrees (0 = +Z south, 90 = +X east). */
    fromYaw: (deg) => ({ x: Math.sin((deg * Math.PI) / 180), y: 0, z: Math.cos((deg * Math.PI) / 180) }),
    yawOf: (a) => ((a = V(a)), (Math.atan2(a.x, a.z) * 180) / Math.PI),
  });
  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
  const D2R = Math.PI / 180;
  const qmul = (a, b) => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
  const qaxis = (x, y, z, rad) => {
    const s = Math.sin(rad / 2);
    return [x * s, y * s, z * s, Math.cos(rad / 2)];
  };
  /** yaw (about up), pitch (nose up), roll (bank right), degrees; the model's front is +Z. */
  const qeuler = (yaw, pitch, roll) => qmul(qmul(qaxis(0, 1, 0, yaw * D2R), qaxis(1, 0, 0, -pitch * D2R)), qaxis(0, 0, 1, roll * D2R));
  const qrot = (q, v) => {
    const [x, y, z, w] = q;
    const ix = w * v.x + y * v.z - z * v.y, iy = w * v.y + z * v.x - x * v.z, iz = w * v.z + x * v.y - y * v.x, iw = -x * v.x - y * v.y - z * v.z;
    return { x: ix * w + iw * -x + iy * -z - iz * -y, y: iy * w + iw * -y + iz * -x - ix * -z, z: iz * w + iw * -z + ix * -y - iy * -x };
  };
  const qinv = (q) => [-q[0], -q[1], -q[2], q[3]];

  // ---- state ----------------------------------------------------------------------------------
  const defs = new Map(); // script name -> { source, fn | null, error | null }
  const instances = new Map(); // key -> instance
  const suspended = new Map(); // script name -> reason
  const ents = new Map(); // entity id -> { id, p, q, v, meta, ground, water }
  const players = new Map(); // player id -> record
  const vars = { g: {}, p: {}, e: {} };
  let ctl = {}; // entity id -> controlling player id
  let env = {};
  let me = null, hostId = null;
  let clock = 0, dtNow = 0, tickNo = 0;
  let input = null;
  let probation = false;
  let cmds = [], logs = [];
  const ms = {}; // script name -> smoothed ms per tick
  const strikes = {};
  const queries = new Map(); // qid -> resolve
  let qid = 0;
  let current = null; // the instance whose code runs now

  const cmd = (...c) => {
    if (cmds.length < MAX_CMDS) cmds.push(c);
    else if (cmds.length === MAX_CMDS) (cmds.push(['noop']), log(current, 'error', 'Too many commands in one tick; the rest were dropped.'));
  };

  function log(inst, level, text) {
    if (logs.length >= MAX_LOGS) return;
    logs.push({ script: inst?.script ?? '', key: inst?.key ?? '', level, text: String(text).slice(0, 500) });
  }

  const show = (x) => {
    if (typeof x === 'string') return x;
    if (x instanceof Error) return x.message;
    try {
      return JSON.stringify(x, (k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : typeof v === 'function' ? '[function]' : v)) ?? String(x);
    } catch {
      return String(x);
    }
  };

  function report(inst, err, where) {
    let text = err && err.message ? `${err.name ?? 'Error'}: ${err.message}` : String(err);
    const m = /script:[^:\s)]+:(\d+):(\d+)/.exec(String(err?.stack ?? ''));
    if (m) text += ` (line ${Math.max(1, m[1] - LINE_OFFSET)})`;
    else if (err instanceof SyntaxError) text += ' (syntax)';
    log(inst, 'error', where ? `${text} in ${where}` : text);
    if (inst) inst.errors++;
  }

  // ---- what scripts see: entities ---------------------------------------------------------------
  const entityApis = new Map(); // id -> api object (one per entity, shared by all scripts)

  const bagOf = (scope, owner) => (scope === 'g' ? vars.g : vars[scope][owner]) ?? {};
  const stateProxy = (scope, owner) =>
    new Proxy({}, {
      get: (_, k) => (typeof k === 'string' ? bagOf(scope, owner)[k] : undefined),
      set: (_, k, v) => (setVar(scope, owner, k, v), true),
      deleteProperty: (_, k) => (setVar(scope, owner, k, null), true),
      has: (_, k) => typeof k === 'string' && bagOf(scope, owner)[k] !== undefined,
      ownKeys: () => Object.keys(bagOf(scope, owner)).filter((k) => k[0] !== '#'),
      getOwnPropertyDescriptor: (_, k) => (bagOf(scope, owner)[k] !== undefined ? { value: bagOf(scope, owner)[k], enumerable: true, configurable: true, writable: true } : undefined),
    });

  function setVar(scope, owner, name, value) {
    if (typeof name !== 'string' || !name || name.length > 40) return;
    let json;
    try {
      json = value === undefined || value === null ? null : JSON.parse(JSON.stringify(value));
    } catch {
      return log(current, 'error', `Variable ${name} must be plain data (numbers, text, lists, objects).`);
    }
    const bag = scope === 'g' ? vars.g : (vars[scope][owner] ??= {});
    const before = bag[name];
    if (json === null) delete bag[name];
    else bag[name] = json;
    if (JSON.stringify(before) === JSON.stringify(json ?? undefined)) return;
    cmd('var', scope, owner ?? '', name, json);
    if (scope === 'p' && name === 'health') healthChanged(owner, before, json);
  }

  function entityApi(id) {
    let api = entityApis.get(id);
    if (api) return api;
    const rec = () => ents.get(id);
    const P = () => rec()?.p ?? [0, 0, 0];
    const Q = () => rec()?.q ?? [0, 0, 0, 1];
    const dir = (x, y, z) => qrot(Q(), { x, y, z });
    api = {
      id,
      get exists() {
        return ents.has(id);
      },
      get name() {
        return rec()?.meta.name ?? '';
      },
      get tags() {
        return rec()?.meta.tags ?? [];
      },
      /** Size of its bounds in meters { x, y, z }. */
      get size() {
        const b = rec()?.meta.box;
        return b ? { x: b[3] - b[0], y: b[4] - b[1], z: b[5] - b[2] } : { x: 1, y: 1, z: 1 };
      },
      get position() {
        const p = P();
        return { x: p[0], y: p[1], z: p[2] };
      },
      set position(p) {
        api.moveTo(p);
      },
      moveTo(p) {
        p = V(p);
        const r = rec();
        if (r) r.p = arr(p);
        cmd('pos', id, arr(p));
      },
      get yaw() {
        const f = dir(0, 0, 1);
        return (Math.atan2(f.x, f.z) / D2R + 360) % 360;
      },
      set yaw(deg) {
        api.setRotation(deg, 0, 0);
      },
      get pitch() {
        return Math.asin(clamp(dir(0, 0, 1).y, -1, 1)) / D2R;
      },
      get roll() {
        return Math.atan2(dir(1, 0, 0).y, dir(0, 1, 0).y) / D2R;
      },
      /** Turn it: yaw (heading, 0 = south +Z, 90 = east +X), pitch (nose up), roll (bank right), in degrees. */
      setRotation(yaw, pitch = 0, roll = 0) {
        const q = qeuler(num(yaw), num(pitch), num(roll));
        const r = rec();
        if (r) r.q = q;
        cmd('rot', id, q);
      },
      lookAt(p) {
        const d = vec.sub(p, api.position);
        api.setRotation(Math.atan2(d.x, d.z) / D2R, Math.atan2(d.y, Math.hypot(d.x, d.z)) / D2R, 0);
      },
      get forward() {
        return dir(0, 0, 1);
      },
      get up() {
        return dir(0, 1, 0);
      },
      get right() {
        return dir(-1, 0, 0);
      },
      get velocity() {
        const v = rec()?.v ?? [0, 0, 0];
        return { x: v[0], y: v[1], z: v[2] };
      },
      set velocity(v) {
        api.setVelocity(v);
      },
      get speed() {
        const v = rec()?.v ?? [0, 0, 0];
        return Math.hypot(v[0], v[1], v[2]);
      },
      setVelocity(v) {
        v = V(v);
        const r = rec();
        if (r) r.v = arr(v);
        cmd('vel', id, arr(v));
      },
      /** Spin in degrees per second about the world axes. */
      setAngularVelocity(v) {
        v = V(v);
        cmd('angvel', id, [v.x * D2R, v.y * D2R, v.z * D2R]);
      },
      /** A force in newtons for this tick (dynamic bodies). */
      addForce(f) {
        cmd('force', id, arr(V(f)));
      },
      /** A sudden push: changes the velocity by v (m/s) whatever the mass. */
      impulse(v) {
        cmd('impulse', id, arr(V(v)));
      },
      /** 'dynamic' (forces, gravity, collisions), 'kinematic' (you move it; it carries and pushes), or 'none'. opts: { mass, gravity (scale), friction, bounce, damping, spin (angular damping) }. */
      physics(mode, opts) {
        cmd('phys', id, mode === 'dynamic' || mode === 'kinematic' ? mode : null, opts && typeof opts === 'object' ? JSON.parse(JSON.stringify(opts)) : {});
      },
      gravity(scale) {
        cmd('grav', id, num(scale, 1));
      },
      /** Walk / slide by delta meters with collisions (like a character): stops at walls, climbs steps, follows the ground with { stick: true }. grounded tells the result next tick. */
      move(delta, opts) {
        cmd('move', id, arr(V(delta)), opts && typeof opts === 'object' ? { stick: !!opts.stick, fly: !!opts.fly } : {});
      },
      get grounded() {
        return !!rec()?.grounded;
      },
      /** Height of the ground / of the water surface (or -Infinity) under it. */
      get ground() {
        return rec()?.ground ?? 0;
      },
      get water() {
        return rec()?.water ?? -Infinity;
      },
      /** Replicated, saved state of this entity: plain data. entity.state.open = true */
      state: stateProxy('e', id),
      /** The state of its built-in interaction (door, light, mover...): { open, on, pos }. Read only; change it with drive(). */
      get interact() {
        return rec()?.meta.istate ?? {};
      },
      /** Built-in interactions: 'open' | 'close' | 'toggle' | 'on' | 'off' | 'next' | 'prev' | a stop number. */
      drive(to) {
        cmd('drive', id, typeof to === 'number' ? to : String(to));
      },
      /** Destruction (docs/destruction.md): take amount health from it (it breaks at 0, as by a shot). */
      damage(amount) {
        cmd('dmg', id, clamp(num(amount, 0), 0, 5000));
      },
      /** Destruction: back to whole (no damage, not broken). */
      repair() {
        cmd('repair', id);
      },
      /** Destruction: { hp, max, broken } once it has been damaged, else null. */
      get damaged() {
        return rec()?.meta.dmg ?? null;
      },
      get broken() {
        return !!rec()?.meta.dmg?.broken;
      },
      /** Play one of the model's animation clips by name or role ('walk', 'run', 'idle'); null = automatic. */
      play(clip, opts) {
        setVar('e', id, '#anim', clip ? { clip: String(clip).slice(0, 80), speed: num(opts?.speed, 0), moving: !!opts?.moving } : null);
      },
      /**
       * A character's face: a preset ('happy', 'sad', 'angry', 'surprised', 'wink'...; 'neutral' or
       * null ends it) or { unit: weight }, at intensity 0..1.25 (default 1). Replicated and saved.
       */
      expression(name, intensity) {
        const k = Math.max(0, Math.min(1.25, num(intensity, 1)));
        if (name === null || name === undefined || name === '' || name === 'neutral') return setVar('e', id, '#face', null);
        if (typeof name === 'object') return setVar('e', id, '#face', { units: name, intensity: k });
        setVar('e', id, '#face', { name: String(name).toLowerCase().slice(0, 40), intensity: k });
      },
      /**
       * Hold a still pose (characters and humanoid models): a preset name ('wave', 'point',
       * 'hands_on_hips', 'arms_raised', 'crossed_arms', 'thinking', 'sit', 'kneel', 't_pose'...)
       * or { joints: { upperArmR: [x, y, z], ... }, mask: 'upper' | 'full' } in the
       * create_animation joint format; mask overrides the pose's. null lets go. Replicated, saved.
       */
      pose(p, mask) {
        if (p === null || p === undefined || p === '') return setVar('e', id, '#pose', null);
        const v = typeof p === 'string' ? { preset: p.toLowerCase().replace(/[\s-]+/g, '_').slice(0, 40) } : JSON.parse(JSON.stringify(p));
        if (mask === 'upper' || mask === 'full') v.mask = mask;
        setVar('e', id, '#pose', v);
      },
      /** Point a bone (name or part of it) at a world position; null lets go. */
      aim(bone, target) {
        cmd('aim', id, String(bone).slice(0, 60), target ? arr(V(target)) : null);
      },
      /**
       * Collision: false = players, characters, cars and thrown things pass through it and nothing
       * pushes it; rays and shots still hit it. Replicated and saved (it wins over the object's own
       * collide field while set).
       */
      get collide() {
        const v = vars.e[id]?.['#collide'];
        return typeof v === 'boolean' ? v : rec()?.meta.collide !== false;
      },
      set collide(on) {
        setVar('e', id, '#collide', !!on);
      },
      hide() {
        cmd('hide', id, true);
      },
      show() {
        cmd('hide', id, false);
      },
      /** Removes a spawned entity; anything else is only hidden. */
      remove() {
        cmd('remove', id);
      },
      distanceTo(x) {
        return vec.dist(api.position, x?.position ?? x);
      },
      /** The player controlling it now, or null. */
      get controller() {
        return ctl[id] ? playerApi(ctl[id]) : null;
      },
      /**
       * Hand control to a player: the script then runs on their machine and `input` is theirs.
       * opts: { seat: [x, y, z] in the entity's own frame (they sit there) | hold: true (carried in
       * the hand, they keep walking), camera: 'third' | 'first' | 'orbit', exit: false (E does not release) }.
       */
      control(player, opts) {
        const pid = typeof player === 'string' ? player : player?.id;
        if (!pid || !players.has(pid)) return false;
        const o = opts && typeof opts === 'object' ? JSON.parse(JSON.stringify(opts)) : {};
        if (o.seat) o.seat = arr(V(o.seat));
        cmd('ctl', id, pid, o);
        return true;
      },
      release() {
        cmd('ctl', id, null, {});
      },
      toString: () => `[entity ${id}]`,
      toJSON: () => ({ id }),
    };
    Object.freeze(api);
    entityApis.set(id, api);
    return api;
  }

  // ---- players -----------------------------------------------------------------------------------
  const playerApis = new Map();
  function playerApi(id) {
    let api = playerApis.get(id);
    if (api) return api;
    const rec = () => players.get(id);
    api = {
      id,
      get exists() {
        return players.has(id);
      },
      get name() {
        return rec()?.name ?? '';
      },
      /** Feet position. */
      get position() {
        const p = rec()?.p ?? [0, 0, 0];
        return { x: p[0], y: p[1], z: p[2] };
      },
      get eye() {
        const p = rec()?.eye ?? rec()?.p ?? [0, 1.65, 0];
        return { x: p[0], y: p[1], z: p[2] };
      },
      /** Unit vector the player looks along. */
      get look() {
        const r = rec(), yaw = r?.yaw ?? 0, pitch = r?.pitch ?? 0;
        return { x: -Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: -Math.cos(yaw) * Math.cos(pitch) };
      },
      get velocity() {
        const v = rec()?.v ?? [0, 0, 0];
        return { x: v[0], y: v[1], z: v[2] };
      },
      /** 'walk' or 'fly' (the build camera: no body, sets off no touches or zones). */
      get mode() {
        return rec()?.mode ?? 'fly';
      },
      get walking() {
        return (rec()?.mode ?? 'fly') === 'walk';
      },
      get grounded() {
        return !!rec()?.grounded;
      },
      /** Id of the vehicle or scripted entity they sit in, or null. */
      get vehicle() {
        return rec()?.vehicle ?? null;
      },
      get isLocal() {
        return id === me;
      },
      get health() {
        return num(vars.p[id]?.health, 100);
      },
      set health(n) {
        setVar('p', id, 'health', clamp(num(n, 100), 0, 1000));
      },
      damage(n) {
        api.health = api.health - Math.abs(num(n));
      },
      heal(n) {
        api.health = Math.min(100, api.health + Math.abs(num(n)));
      },
      /** Replicated per-player variables: player.vars.score = 3 */
      vars: stateProxy('p', id),
      teleport(p) {
        p = V(p);
        const r = rec();
        if (r) (r.p = arr(p)), (r.settle = clock + 0.6);
        cmd('pl', id, 'tp', arr(p));
      },
      /** Throw them: velocity in m/s. */
      launch(v) {
        cmd('pl', id, 'launch', arr(V(v)));
      },
      /** { speed, jump (m), jumps, gravity (scale), fly: 'off' | 'jetpack' | 'free' }; null resets. */
      setAbilities(a) {
        cmd('pl', id, 'abil', a && typeof a === 'object' ? JSON.parse(JSON.stringify(a)) : null);
      },
      /** Put them into a car / onto a mount (built-in vehicles), or out again. */
      enterVehicle(entity) {
        cmd('pl', id, 'veh', typeof entity === 'string' ? entity : entity?.id ?? null);
      },
      exitVehicle() {
        cmd('pl', id, 'veh', null);
      },
      distanceTo(x) {
        return vec.dist(api.position, x?.position ?? x);
      },
      toString: () => `[player ${rec()?.name ?? id}]`,
      toJSON: () => ({ id, name: rec()?.name ?? '' }),
    };
    Object.freeze(api);
    playerApis.set(id, api);
    return api;
  }

  function healthChanged(id, before, after) {
    const was = num(before, 100), is = num(after, 100);
    if (was > 0 && is <= 0 && players.has(id)) fire('death', null, [playerApi(id)]);
  }

  const playersApi = Object.freeze({
    get all() {
      return [...players.keys()].map(playerApi);
    },
    get count() {
      return players.size;
    },
    get: (id) => (players.has(id) ? playerApi(id) : null),
    find: (name) => {
      for (const [id, p] of players) if (p.name.toLowerCase() === String(name).toLowerCase()) return playerApi(id);
      return null;
    },
    /** The nearest walking player to a point (within maxDist), or null. */
    nearest(point, maxDist = Infinity) {
      const at = V(point?.position ?? point);
      let best = null, bd = maxDist;
      for (const [id, p] of players) {
        if (p.mode !== 'walk') continue;
        const d = Math.hypot(p.p[0] - at.x, p.p[1] - at.y, p.p[2] - at.z);
        if (d <= bd) (best = id), (bd = d);
      }
      return best ? playerApi(best) : null;
    },
  });

  // ---- world ------------------------------------------------------------------------------------
  const matches = (rec, q) => {
    if (typeof q === 'function') return !!q(entityApi(rec.id));
    const s = String(q).toLowerCase();
    return rec.id.toLowerCase() === s || (rec.meta.name ?? '').toLowerCase().includes(s) || (rec.meta.tags ?? []).includes(s);
  };
  const query = (kind, args) =>
    new Promise((resolve) => {
      const id = ++qid;
      queries.set(id, resolve);
      cmd('q', id, kind, args);
    });
  let spawnN = 0;
  const worldApi = Object.freeze({
    get: (id) => (ents.has(id) ? entityApi(id) : null),
    /** First entity whose id, name or tag matches the text (or for which fn(entity) is true), or null. */
    find(q) {
      if (typeof q === 'string' && ents.has(q)) return entityApi(q);
      for (const rec of ents.values()) if (matches(rec, q)) return entityApi(rec.id);
      return null;
    },
    findAll(q) {
      const out = [];
      for (const rec of ents.values()) if (q === undefined || matches(rec, q)) out.push(entityApi(rec.id));
      return out;
    },
    /**
     * Make a new object: { prefab | asset | parts, position, rotation_y, scale, name, physics, velocity,
     * scripts: [{ name, params }], lifetime (s) }. Returns its id at once; the entity exists a moment later.
     */
    spawn(spec) {
      const id = `s_${(me ?? 'x').slice(0, 4)}${Math.floor(clock * 10) % 100000}_${++spawnN}`;
      let s;
      try {
        s = JSON.parse(JSON.stringify(spec ?? {}));
      } catch {
        return null;
      }
      for (const k of ['position', 'velocity']) if (s[k] && !Array.isArray(s[k])) s[k] = arr(V(s[k]));
      cmd('spawn', { ...s, id });
      return id;
    },
    /** The environment as set_environment has it (sun_elevation, sun_azimuth, fog_density...). */
    get env() {
      return env;
    },
    setEnv(patch, seconds = 1) {
      if (patch && typeof patch === 'object') (Object.assign(env, patch), cmd('env', JSON.parse(JSON.stringify(patch)), num(seconds, 1)));
    },
    /**
     * A blast at a point (destruction, docs/destruction.md): things within radius meters are damaged
     * and break by what they are made of (power = damage at the center, a grenade is 80), the ground
     * is cratered where it can be, and everyone sees the fireball. At most a few a second.
     */
    explode(at, radius = 4, power = 80) {
      cmd('boom', arr(V(at?.position ?? at)), clamp(num(radius, 4), 0.3, 60), clamp(num(power, 80), 0, 5000));
    },
    /** Destruction: repair one thing (an entity or id) or, with nothing, everything damaged. */
    repair(entity) {
      cmd('repair', entity === undefined || entity === null ? null : typeof entity === 'string' ? entity : entity?.id ?? null);
    },
    /** Speed of all city traffic: 1 = normal, 0 = stopped, 2 = double. */
    traffic(speed) {
      cmd('traffic', clamp(num(speed, 1), 0, 3));
    },
    /** { y: ground height, water: water level or null, zone: 'road' | 'sidewalk' | 'park' | 'building' | 'water' | 'land'... } (await it). */
    groundAt: (x, z) => (typeof x === 'object' ? query('ground', [V(x).x, V(x).z]) : query('ground', [num(x), num(z)])),
  });

  // ---- physics queries -----------------------------------------------------------------------------
  const wrapHit = (h) => (h ? { point: V(h.point), normal: V(h.normal), distance: h.distance, entity: h.entity && ents.has(h.entity) ? entityApi(h.entity) : null, player: h.player && players.has(h.player) ? playerApi(h.player) : null, kind: h.kind ?? null } : null);
  const physicsApi = (inst) => Object.freeze({
    /** First thing a ray hits (await it): { point, normal, distance, entity, player, kind } or null. */
    raycast(origin, direction, maxDistance = 100, opts) {
      const ignore = (opts?.ignore ? [].concat(opts.ignore) : []).map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean);
      if (inst.entity && !ignore.includes(inst.entity)) ignore.push(inst.entity);
      if (inst.entity && ctl[inst.entity]) ignore.push(`p:${ctl[inst.entity]}`); // nor the player at its controls
      return query('ray', [arr(V(origin)), arr(vec.norm(direction)), clamp(num(maxDistance, 100), 0.01, 2000), ignore]).then(wrapHit);
    },
    /** Everything whose center is within radius of a point, right now: { entities: [...], players: [...] }. */
    overlap(center, radius) {
      const c = V(center?.position ?? center), r = num(radius, 1);
      const out = { entities: [], players: [] };
      for (const rec of ents.values()) {
        if (rec.meta.kind !== 'object' || rec.meta.hidden) continue;
        const b = rec.meta.box, reach = b ? Math.min(Math.hypot(b[3] - b[0], b[5] - b[2]) / 2, r) : 0;
        if (Math.hypot(rec.p[0] - c.x, rec.p[1] + (b ? (b[1] + b[4]) / 2 : 0) - c.y, rec.p[2] - c.z) <= r + reach) out.entities.push(entityApi(rec.id));
      }
      for (const [id, p] of players) if (p.mode === 'walk' && Math.hypot(p.p[0] - c.x, p.p[1] + 0.9 - c.y, p.p[2] - c.z) <= r + 0.4) out.players.push(playerApi(id));
      return out;
    },
  });

  // ---- effects, sound, UI --------------------------------------------------------------------------
  const color = (c) => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c : undefined);
  const fxApi = Object.freeze({
    burst: (at, c) => cmd('fx', 'burst', arr(V(at?.position ?? at)), color(c)),
    flash: (at, c) => cmd('fx', 'flash', arr(V(at?.position ?? at)), color(c)),
    pillar: (at, c) => cmd('fx', 'pillar', arr(V(at?.position ?? at)), color(c)),
    ring: (at, radius = 2) => cmd('fx', 'ring', arr(V(at?.position ?? at)), clamp(num(radius, 2), 0.2, 60)),
    /** A brief line of light from a to b (a shot, a laser). */
    beam: (a, b, c) => cmd('fx', 'beam', arr(V(a?.position ?? a)), { to: arr(V(b?.position ?? b)), color: color(c) }),
  });
  const SOUNDS = ['beep', 'shot', 'thud', 'boom', 'jump', 'coin', 'click', 'whoosh', 'win', 'lose', 'engine'];
  const sndOpts = (o) => ({ at: o?.at ? arr(V(o.at.position ?? o.at)) : null, volume: clamp(num(o?.volume, 1), 0, 2), pitch: clamp(num(o?.pitch, 1), 0.1, 8) });
  const soundApi = Object.freeze({
    /** 'beep' | 'shot' | 'thud' | 'boom' | 'jump' | 'coin' | 'click' | 'whoosh' | 'win' | 'lose' | 'engine'; opts { at, volume, pitch }. */
    play: (name, opts) => cmd('snd', SOUNDS.includes(name) ? name : 'beep', sndOpts(opts)),
    /** A plain tone: frequency in Hz, for seconds; opts { type: 'sine' | 'square' | 'sawtooth' | 'triangle', at, volume }. */
    tone: (freq, seconds = 0.2, opts) => cmd('snd', 'tone', { ...sndOpts(opts), freq: clamp(num(freq, 440), 20, 12000), seconds: clamp(num(seconds, 0.2), 0.01, 5), type: ['sine', 'square', 'sawtooth', 'triangle'].includes(opts?.type) ? opts.type : 'sine' }),
  });
  const to = (o) => (o?.to ? (typeof o.to === 'string' ? o.to : o.to.id ?? null) : null);
  const uiId = (id) => String(id).slice(0, 40);
  const text = (t) => String(t ?? '').slice(0, 300);
  const uiApi = Object.freeze({
    /** A line of text on screen. opts: { to: player (default everyone), x, y (0..1 of the screen), size, color }. */
    text: (id, t, opts) => cmd('ui', to(opts), 'text', uiId(id), { text: text(t), x: num(opts?.x, 0.5), y: num(opts?.y, 0.12), size: clamp(num(opts?.size, 20), 8, 80), color: color(opts?.color) }),
    /** A labelled number in the HUD corner. */
    counter: (id, label, value, opts) => cmd('ui', to(opts), 'counter', uiId(id), { label: text(label).slice(0, 40), value: typeof value === 'number' ? Math.round(value * 100) / 100 : text(value).slice(0, 40) }),
    /** A bar from 0 to 1. opts: { to, label, color }. */
    bar: (id, value, opts) => cmd('ui', to(opts), 'bar', uiId(id), { value: clamp(num(value), 0, 1), label: text(opts?.label).slice(0, 40), color: color(opts?.color) }),
    /** A message that fades. opts: { to, seconds, style: 'info' | 'announce' | 'win' | 'lose' }. */
    toast: (t, opts) => cmd('ui', to(opts), 'toast', '', { text: text(t), seconds: clamp(num(opts?.seconds, 3), 0.5, 20), style: ['info', 'announce', 'win', 'lose'].includes(opts?.style) ? opts.style : 'info' }),
    /** A hint under the crosshair, e.g. "Space to jump". null removes it. */
    prompt: (t, opts) => cmd('ui', to(opts), 'prompt', '', { text: t === null ? null : text(t).slice(0, 80) }),
    /** A small menu; the choice arrives in onMenu(id, (player, choice) => ...). */
    menu: (id, title, options, opts) => cmd('ui', to(opts), 'menu', uiId(id), { title: text(title).slice(0, 80), options: (Array.isArray(options) ? options : []).slice(0, 8).map((o) => text(o).slice(0, 40)) }),
    remove: (id, opts) => cmd('ui', to(opts), 'remove', uiId(id), {}),
  });

  // ---- input (of the player controlling the instance's entity, on that player's machine) -----------
  const NO_INPUT = { keys: [], pressed: [], buttons: 0, clicked: 0, dx: 0, dy: 0, yaw: 0, pitch: 0 };
  function inputApi(inst) {
    const src = () => (inst.entity ? (ctl[inst.entity] === me && input ? input : NO_INPUT) : hostId === me && input ? input : NO_INPUT);
    return Object.freeze({
      /** Held now: input.key('KeyW'), input.key('Space'), input.key('ShiftLeft'). */
      key: (code) => src().keys.includes(code),
      /** Went down since the last tick. */
      pressed: (code) => src().pressed.includes(code),
      /** -1, 0 or 1 from two keys: input.axis('KeyS', 'KeyW'). */
      axis: (neg, pos) => (src().keys.includes(pos) ? 1 : 0) - (src().keys.includes(neg) ? 1 : 0),
      get mouse() {
        const s = src();
        return { left: !!(s.buttons & 1), right: !!(s.buttons & 2), clicked: !!(s.clicked & 1), rightClicked: !!(s.clicked & 2), dx: s.dx, dy: s.dy };
      },
      /** Where the controlling player looks: unit vector. */
      get look() {
        const s = src();
        return { x: -Math.sin(s.yaw) * Math.cos(s.pitch), y: Math.sin(s.pitch), z: -Math.cos(s.yaw) * Math.cos(s.pitch) };
      },
      get active() {
        return src() !== NO_INPUT;
      },
    });
  }

  // ---- instances ----------------------------------------------------------------------------------
  const HIDDEN = new Set(['window', 'self', 'globalThis', 'document', 'fetch', 'XMLHttpRequest', 'WebSocket', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'location', 'postMessage', 'importScripts', 'setTimeout', 'setInterval', 'requestAnimationFrame', 'eval', 'Function', 'Worker', 'process', 'require', 'module', 'global', 'top', 'parent', 'caches', 'performance']);
  const SAFE = {};
  for (const k of ['Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Boolean', 'Date', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Symbol', 'Error', 'TypeError', 'RangeError', 'RegExp', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Infinity', 'NaN', 'BigInt', 'Float32Array', 'Float64Array', 'Int32Array', 'Uint8Array', 'Reflect', 'Proxy']) SAFE[k] = G[k];
  SAFE.undefined = undefined;

  function compile(name, source) {
    try {
      // The script is the body of a strict function; free names are looked up in the scope proxy only.
      const fn = new Function('__scope', `with(__scope){return (async function(){"use strict";\n${source}\n})}\n//# sourceURL=script:${name}`);
      return { source, fn, error: null };
    } catch (err) {
      return { source, fn: null, error: err };
    }
  }

  function makeScope(inst) {
    const add = (list, fn, extra) => {
      if (typeof fn !== 'function') throw new TypeError('expected a function');
      if (inst.count++ > MAX_HANDLERS) throw new RangeError('too many handlers');
      const h = { fn, ...extra };
      list.push(h);
      return () => list.splice(list.indexOf(h) >>> 0, 1);
    };
    const H = inst.handlers;
    const timer = (seconds, fn, repeat) => {
      if (typeof fn !== 'function') throw new TypeError('expected a function');
      if (inst.timers.size >= MAX_TIMERS) throw new RangeError('too many timers');
      const t = { at: clock + Math.max(0, num(seconds)), every: repeat ? Math.max(0.02, num(seconds, 1)) : 0, fn };
      inst.timers.add(t);
      return () => inst.timers.delete(t);
    };
    const zone = (z) => {
      if (typeof z === 'number') return { of: inst.entity, radius: z };
      if (!z || typeof z !== 'object') return { of: inst.entity, radius: 2.5 };
      const at = z.at ?? z.of ?? z.entity ?? null;
      const of = typeof at === 'string' ? at : at && at.id && typeof at.moveTo === 'function' ? at.id : at ? null : inst.entity;
      return { of, at: of ? null : V(at), radius: num(z.radius, 2.5), size: z.size ? V(z.size) : null };
    };
    const api = {
      ...SAFE,
      entity: inst.entity ? entityApi(inst.entity) : null,
      params: inst.params,
      script: Object.freeze({ name: inst.script, key: inst.key }),
      world: worldApi,
      players: playersApi,
      physics: physicsApi(inst),
      input: inputApi(inst),
      fx: fxApi,
      sound: soundApi,
      ui: uiApi,
      vec,
      /** Replicated, saved variables shared by the whole world: vars.round = 2 */
      vars: stateProxy('g', ''),
      time: Object.freeze({
        /** Seconds on the clock every player shares. */
        get now() {
          return clock;
        },
        get dt() {
          return dtNow;
        },
        /** Seconds since this script instance started here. */
        get elapsed() {
          return clock - inst.t0;
        },
      }),
      log: (...a) => log(inst, 'log', a.map(show).join(' ')),
      console: Object.freeze({ log: (...a) => log(inst, 'log', a.map(show).join(' ')), warn: (...a) => log(inst, 'log', a.map(show).join(' ')), error: (...a) => log(inst, 'error', a.map(show).join(' ')) }),
      onTick: (fn) => add(H.tick, fn),
      onStop: (fn) => add(H.stop, fn),
      onUse: (fn) => add(H.use, fn),
      onTouch: (fn) => add(H.touch, fn, { in: new Map() }),
      onEnterZone: (z, fn) => add(H.zone, fn, { zone: zone(z), enter: true, in: new Map() }),
      onLeaveZone: (z, fn) => add(H.zone, fn, { zone: zone(z), enter: false, in: new Map() }),
      onPlayerJoin: (fn) => add(H.join, fn),
      onPlayerLeave: (fn) => add(H.leave, fn),
      onDeath: (fn) => add(H.death, fn),
      onState: (fn) => add(H.state, fn),
      /** Destruction: this entity broke (0 health). */
      onBreak: (fn) => add(H.brk, fn),
      /** Destruction: any object broke: fn(entity). */
      onDestroyed: (fn) => add(H.destroyed, fn),
      onKey: (code, fn) => (cmd('keys', [String(code).slice(0, 20)]), add(H.key, fn, { code: String(code) })),
      onMenu: (id, fn) => add(H.menu, fn, { id: String(id) }),
      on: (name, fn) => add(H.custom, fn, { name: String(name) }),
      /** Custom event: every script's on(name) handler hears it, on every machine. */
      emit: (name, data) => {
        let d;
        try {
          d = data === undefined ? null : JSON.parse(JSON.stringify(data));
        } catch {
          d = null;
        }
        cmd('emit', String(name).slice(0, 40), d);
        fire('custom', (h) => h.name === String(name), [d, playerApi(me)]);
      },
      after: (seconds, fn) => timer(seconds, fn, false),
      every: (seconds, fn) => timer(seconds, fn, true),
      wait: (seconds) => new Promise((resolve) => timer(seconds, resolve, false)),
    };
    return new Proxy(api, {
      has: () => true,
      get(t, k) {
        if (k === Symbol.unscopables) return undefined;
        if (k in t) return t[k];
        if (typeof k === 'string' && !HIDDEN.has(k)) throw new ReferenceError(`${k} is not defined`);
        return undefined;
      },
      set(t, k) {
        throw new ReferenceError(`${String(k)} is not defined (declare it with let or const)`);
      },
    });
  }

  function start(key, script, entity, params) {
    stop(key);
    const def = defs.get(script);
    const inst = { key, script, entity: entity ?? null, params: Object.freeze(params && typeof params === 'object' ? params : {}), handlers: { tick: [], stop: [], use: [], touch: [], zone: [], join: [], leave: [], death: [], state: [], brk: [], destroyed: [], key: [], menu: [], custom: [] }, timers: new Set(), count: 0, errors: 0, t0: clock, dead: false, fired: {} };
    instances.set(key, inst);
    if (!def) return log(inst, 'error', `No script named ${script}.`);
    if (suspended.has(script)) return;
    if (def.error) return report(inst, def.error, 'the script (it does not parse)');
    mark(inst, 'start');
    run(inst, () => def.fn(makeScope(inst))(), 'start');
    post({ t: 'mark', key: null }); // it returned
  }

  function stop(key) {
    const inst = instances.get(key);
    if (!inst) return;
    for (const h of [...inst.handlers.stop]) run(inst, h.fn, 'onStop');
    inst.dead = true;
    inst.timers.clear();
    instances.delete(key);
  }

  function mark(inst, what) {
    if (probation || what === 'start') post({ t: 'mark', key: inst.key, script: inst.script, what });
  }

  /** Runs script code: errors are caught and reported, time is charged to the script. */
  function run(inst, fn, where, args = []) {
    if (inst.dead || suspended.has(inst.script)) return;
    const prev = current;
    current = inst;
    if (probation) mark(inst, where);
    const t0 = now();
    inst.fired[where] = (inst.fired[where] ?? 0) + 1;
    try {
      const r = fn(...args);
      if (r && typeof r.then === 'function') r.then(undefined, (err) => report(inst, err, where));
    } catch (err) {
      report(inst, err, where);
    }
    inst.used = (inst.used ?? 0) + (now() - t0);
    current = prev;
    // A script that keeps throwing is stopped: it would only fill the log.
    if (inst.errors > 50 && !suspended.has(inst.script)) suspend(inst.script, 'stopped after 50 errors');
  }

  function suspend(script, reason) {
    suspended.set(script, reason);
    logs.push({ script, key: '', level: 'error', text: `Script ${reason}.`, suspended: true });
    for (const inst of instances.values()) if (inst.script === script) inst.timers.clear();
  }

  /** Calls every instance's handlers of one kind (optionally only for one entity). */
  function fire(kind, filter, args, entity = undefined) {
    for (const inst of [...instances.values()]) {
      if (entity !== undefined && inst.entity !== entity) continue;
      for (const h of [...inst.handlers[kind]]) if (!filter || filter(h)) run(inst, h.fn, `on${kind[0].toUpperCase()}${kind.slice(1)}`, args);
    }
  }

  // ---- touch and zones: worked out here from the snapshot, for every walking player --------------
  function inBox(rec, p) {
    const b = rec.meta.box;
    if (!b) return Math.hypot(p[0] - rec.p[0], p[1] - rec.p[1], p[2] - rec.p[2]) < 1;
    const l = qrot(qinv(rec.q), { x: p[0] - rec.p[0], y: p[1] - rec.p[1], z: p[2] - rec.p[2] });
    return l.x > b[0] - 0.35 && l.x < b[3] + 0.35 && l.z > b[2] - 0.35 && l.z < b[5] + 0.35 && l.y + 1.8 > b[1] - 0.05 && l.y < b[4] + 0.15;
  }
  function inZone(z, p) {
    let c;
    if (z.of) {
      const rec = ents.get(z.of);
      if (!rec) return false;
      c = { x: rec.p[0], y: rec.p[1], z: rec.p[2] };
    } else c = z.at ?? { x: 0, y: 0, z: 0 };
    if (z.size) return Math.abs(p[0] - c.x) <= z.size.x / 2 && Math.abs(p[2] - c.z) <= z.size.z / 2 && p[1] >= c.y - 0.5 && p[1] <= c.y + z.size.y;
    return Math.hypot(p[0] - c.x, p[1] - c.y, p[2] - c.z) <= z.radius;
  }
  function detect() {
    for (const inst of [...instances.values()]) {
      const H = inst.handlers;
      if (!H.touch.length && !H.zone.length) continue;
      const rec = inst.entity ? ents.get(inst.entity) : null;
      for (const h of [...H.touch]) {
        if (!rec || rec.meta.hidden) continue;
        for (const [pid, p] of players) {
          const on = p.mode === 'walk' && p.vehicle !== inst.entity && inBox(rec, p.p);
          const last = h.in.get(pid);
          if (!on) h.in.delete(pid);
          else if (last === undefined || clock - last >= 0.5) {
            h.in.set(pid, clock);
            if (!(p.settle > clock)) run(inst, h.fn, 'onTouch', [playerApi(pid)]);
          }
        }
      }
      for (const h of [...H.zone]) {
        for (const [pid, p] of players) {
          const inside = p.mode === 'walk' && inZone(h.zone, p.p);
          const was = h.in.get(pid);
          h.in.set(pid, inside);
          // The first look at a player, and arriving by teleport, only note where they are.
          if (was === undefined || was === inside || p.settle > clock) continue;
          if (inside === h.enter) run(inst, h.fn, h.enter ? 'onEnterZone' : 'onLeaveZone', [playerApi(pid)]);
        }
      }
    }
  }

  // ---- one tick ------------------------------------------------------------------------------------
  function tick(m) {
    tickNo++;
    dtNow = clamp(num(m.dt, 1 / 60), 0, 0.1);
    clock = num(m.now, clock + dtNow);
    hostId = m.host ?? hostId;
    if (m.ctl) ctl = m.ctl;
    if (m.env) env = m.env;
    input = m.input ?? null;
    for (const id of m.gone ?? []) (ents.delete(id), entityApis.delete(id));
    for (const [id, meta] of Object.entries(m.meta ?? {})) {
      const rec = ents.get(id);
      const before = rec ? JSON.stringify(rec.meta.istate ?? {}) : null;
      if (rec) rec.meta = meta;
      else ents.set(id, { id, p: [0, 0, 0], q: [0, 0, 0, 1], v: [0, 0, 0], meta });
      if (before !== null && before !== JSON.stringify(meta.istate ?? {})) fire('state', null, [meta.istate ?? {}], id);
    }
    for (const [id, a] of Object.entries(m.ents ?? {})) {
      const rec = ents.get(id);
      if (!rec) continue;
      rec.p = [a[0], a[1], a[2]];
      rec.q = [a[3], a[4], a[5], a[6]];
      rec.v = [a[7] ?? 0, a[8] ?? 0, a[9] ?? 0];
      if (a.length > 10) (rec.ground = a[10]), (rec.water = a[11] === null ? -Infinity : a[11]), (rec.grounded = !!a[12]);
    }
    if (m.players) {
      const seen = new Set();
      for (const p of m.players) {
        seen.add(p.id);
        const old = players.get(p.id);
        players.set(p.id, old ? Object.assign(old, p) : p);
        if (!old && tickNo > 1) fire('join', null, [playerApi(p.id)]);
      }
      for (const id of [...players.keys()]) {
        if (seen.has(id)) continue;
        fire('leave', null, [playerApi(id)]);
        players.delete(id);
        playerApis.delete(id);
        delete vars.p[id];
      }
    }
    for (const [scope, owner, name, value] of m.vars ?? []) {
      const bag = scope === 'g' ? vars.g : (vars[scope][owner] ??= {});
      const before = bag[name];
      if (value === null || value === undefined) delete bag[name];
      else bag[name] = value;
      if (scope === 'p' && name === 'health') healthChanged(owner, before, value);
    }
    // Instances to stop and start arrive with the world they should see.
    for (const key of m.stops ?? []) stop(key);
    for (const x of m.starts ?? []) start(x.key, x.script, x.entity, x.params);
    for (const [id, value] of m.results ?? []) {
      const r = queries.get(id);
      queries.delete(id);
      r?.(value);
    }
    for (const ev of m.events ?? []) {
      const pl = ev.player && players.has(ev.player) ? playerApi(ev.player) : null;
      if (ev.k === 'use') fire('use', null, [pl], ev.id);
      else if (ev.k === 'broke') (fire('brk', null, [], ev.id), fire('destroyed', null, [ents.has(ev.id) ? entityApi(ev.id) : null]));
      else if (ev.k === 'ev') fire('custom', (h) => h.name === ev.n, [ev.d ?? null, pl]);
      else if (ev.k === 'key') fire('key', (h) => h.code === ev.code, [pl, ev.code]);
      else if (ev.k === 'menu') fire('menu', (h) => h.id === ev.id, [pl, ev.choice]);
    }
    detect();
    for (const inst of [...instances.values()]) {
      for (const t of [...inst.timers]) {
        if (t.at > clock || !inst.timers.has(t)) continue;
        if (t.every) t.at = Math.max(clock, t.at + t.every);
        else inst.timers.delete(t);
        run(inst, t.fn, t.every ? 'every' : 'after');
      }
      for (const h of [...inst.handlers.tick]) run(inst, h.fn, 'onTick', [dtNow]);
    }
    // The budget: time per script this tick.
    const used = {};
    for (const inst of instances.values()) {
      used[inst.script] = (used[inst.script] ?? 0) + (inst.used ?? 0);
      inst.used = 0;
    }
    for (const [name, t] of Object.entries(used)) {
      ms[name] = (ms[name] ?? t) * 0.95 + t * 0.05;
      strikes[name] = t > TICK_BUDGET_MS ? (strikes[name] ?? 0) + 1 : Math.max(0, (strikes[name] ?? 0) - 0.25);
      if (strikes[name] >= MAX_STRIKES && !suspended.has(name)) suspend(name, `suspended: it used more than its ${TICK_BUDGET_MS} ms per frame for too long (about ${ms[name].toFixed(1)} ms per frame)`);
    }
    // Code waiting on a query or wait() continues in microtasks: send after those.
    Promise.resolve().then(() => Promise.resolve()).then(flush);
  }

  function flush() {
    const out = { t: 'out', n: tickNo, cmds, logs, ms, instances: instances.size };
    cmds = [];
    logs = [];
    post(out);
  }

  function handle(m) {
    switch (m.t) {
      case 'init':
        if (m.probation === false && me !== null) {
          probation = false; // the host found nothing more to watch for
          break;
        }
        me = m.me ?? null;
        hostId = m.host ?? null;
        probation = !!m.probation;
        clock = num(m.now, 0);
        if (m.vars) (vars.g = m.vars.g ?? {}), (vars.p = m.vars.p ?? {}), (vars.e = m.vars.e ?? {});
        break;
      case 'scripts':
        for (const [name, source] of Object.entries(m.defs)) {
          if (source === null) defs.delete(name);
          else defs.set(name, compile(name, String(source)));
          suspended.delete(name);
          strikes[name] = 0;
        }
        break;
      case 'start':
        if (m.ctl) ctl = m.ctl; // who controls what, as of now (the tick that says so comes later)
        start(m.key, m.script, m.entity, m.params);
        break;
      case 'stop':
        stop(m.key);
        break;
      case 'tick':
        tick(m);
        break;
      case 'stats': // the test harness: which handlers ran, per instance
        post({ t: 'stats', fired: Object.fromEntries([...instances.values()].map((i) => [i.key, i.fired])), suspended: Object.fromEntries(suspended) });
        break;
    }
  }

  // ---- the two homes ---------------------------------------------------------------------------------
  if (typeof G.__bridge === 'function') {
    // node:vm (server/script-test-worker.js): strings in, strings out.
    const bridge = G.__bridge;
    delete G.__bridge;
    post = (o) => bridge(JSON.stringify(o));
    G.__rt = (s) => handle(JSON.parse(s));
  } else {
    // Web Worker. Keep the one channel, then take everything else off the global object and its
    // prototypes, so a script that reaches the global (through a constructor) finds nothing to call.
    const send = G.postMessage.bind(G);
    post = (o) => send(o);
    G.onmessage = (e) => handle(e.data);
    const KEEP = new Set(['onmessage', 'Object', 'Function', 'Array', 'Number', 'String', 'Boolean', 'Symbol', 'Date', 'Promise', 'RegExp', 'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError', 'JSON', 'Math', 'Reflect', 'Proxy', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'BigInt', 'ArrayBuffer', 'DataView', 'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Infinity', 'NaN', 'undefined', 'globalThis', 'self', 'escape', 'unescape', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'Intl', 'Atomics', 'FinalizationRegistry', 'Iterator', 'eval', 'constructor']);
    for (let o = G; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Object.getOwnPropertyNames(o)) {
        if (KEEP.has(k)) continue;
        try {
          const d = Object.getOwnPropertyDescriptor(o, k);
          if (d.configurable) delete o[k];
          else if (d.writable) o[k] = undefined;
        } catch {
          /* not removable: the worker's Content-Security-Policy still blocks the network */
        }
      }
    }
    send({ t: 'ready' });
  }
})();
