// Headless script test (test_script, and the smoke run of write_script): a worker thread that
// runs the real sandbox runtime (public/js/script-worker.js) inside a node:vm context against a
// small fake world, for a few simulated seconds, with scripted input.
//
// The fake world is deliberately simple: flat ground at y = 0 (optional water level), entities as
// boxes, a 60 Hz step, gravity, box collisions good enough to see "it flew", "it stopped at the
// wall", "the player was thrown". It applies the same commands the browser host applies
// (public/js/scripts.js), so API mistakes, exceptions, runaway loops and wrong logic show up here.
// Untrusted code: it only ever runs inside the vm context (no require, no process), each call has
// a timeout, and the parent kills this whole thread if it stops answering (script-test.js).

import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import fs from 'node:fs';

const DT = 1 / 60;
const G = 9.81;
const TICK_TIMEOUT_MS = 250;
const r2 = (n) => Math.round(n * 100) / 100;
const v3 = (a) => [r2(a[0]), r2(a[1]), r2(a[2])];

function runTest(cfg) {
  const out = { errors: [], logs: [], events: {}, entities: {}, players: {}, vars: { g: {}, p: {}, e: {} }, effects: {}, ui: {}, notes: [], ticks: 0, cpu: { avg_ms: 0, max_ms: 0 } };
  const runtime = fs.readFileSync(new URL('../public/js/script-worker.js', import.meta.url), 'utf8');

  // ---- the fake world ---------------------------------------------------------------------------
  const ents = new Map();
  const players = new Map();
  let ctl = {};
  let env = { sun_elevation: 35, sun_azimuth: 200, ...(cfg.env ?? {}) };
  const water = Number.isFinite(cfg.water_level) ? cfg.water_level : null;
  let clock = 1000;
  const dirtyMeta = new Set();
  const gone = [];
  const pendingVars = [];
  const events = [];
  const results = [];
  const running = new Map(); // key -> { script, entity, params }
  let input = { keys: new Set(), pressed: [], buttons: 0, clicked: 0, yaw: Math.PI, pitch: 0 };

  const yawQ = (deg) => [0, Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)];
  function addEntity(e) {
    const size = e.size ?? [1, 1, 1];
    const rec = {
      id: e.id, name: e.name ?? e.id, tags: e.tags ?? [], kind: 'object',
      p: [...(e.position ?? [0, 0, 0])], q: yawQ(e.rotation_y ?? 0), v: [...(e.velocity ?? [0, 0, 0])], w: [0, 0, 0],
      box: e.box ?? [-size[0] / 2, 0, -size[2] / 2, size[0] / 2, size[1], size[2] / 2],
      mode: e.physics === 'dynamic' || e.physics === 'kinematic' ? e.physics : null, opts: {}, gscale: 1, force: [0, 0, 0],
      scripts: e.scripts ?? [], istate: e.state ?? {}, hidden: false, grounded: false, spawned: !!e.spawned, until: e.lifetime ? clock + e.lifetime : Infinity,
      start: [...(e.position ?? [0, 0, 0])], maxY: (e.position ?? [0, 0, 0])[1], maxSpeed: 0, path: 0, hits: 0,
    };
    ents.set(rec.id, rec);
    dirtyMeta.add(rec.id);
    return rec;
  }
  function addPlayer(id, name, position) {
    const p = { id, name, p: [...position], v: [0, 0, 0], yaw: Math.PI, pitch: 0, mode: 'walk', grounded: true, vehicle: null, abilities: null, start: [...position], maxY: position[1], teleports: 0, launches: 0, walk: null };
    players.set(id, p);
    return p;
  }
  for (const e of cfg.entities ?? []) addEntity(e);
  const tester = addPlayer('p1', 'Tester', cfg.player?.position ?? [0, 0, 3]);

  const radius = (rec) => Math.max(0.1, Math.min(rec.box[3] - rec.box[0], rec.box[5] - rec.box[2]) / 2);
  /** Does a sphere at p (radius r) overlap a solid entity other than `self`? */
  function blocked(p, r, self) {
    for (const o of ents.values()) {
      if (o === self || o.hidden || o.mode === 'dynamic') continue;
      const b = o.box;
      const dx = Math.max(o.p[0] + b[0] - p[0], 0, p[0] - (o.p[0] + b[3]));
      const dy = Math.max(o.p[1] + b[1] - p[1], 0, p[1] - (o.p[1] + b[4]));
      const dz = Math.max(o.p[2] + b[2] - p[2], 0, p[2] - (o.p[2] + b[5]));
      if (dx * dx + dy * dy + dz * dz < r * r) return o;
    }
    return null;
  }

  function rayHit(o, d, max, ignore) {
    let best = null;
    const test = (min, maxb, what) => {
      let t0 = 0, t1 = max;
      for (let i = 0; i < 3; i++) {
        if (Math.abs(d[i]) < 1e-9) {
          if (o[i] < min[i] || o[i] > maxb[i]) return;
        } else {
          let a = (min[i] - o[i]) / d[i], b = (maxb[i] - o[i]) / d[i];
          if (a > b) [a, b] = [b, a];
          t0 = Math.max(t0, a);
          t1 = Math.min(t1, b);
          if (t0 > t1) return;
        }
      }
      if (!best || t0 < best.distance) best = { distance: t0, point: [o[0] + d[0] * t0, o[1] + d[1] * t0, o[2] + d[2] * t0], normal: [0, 1, 0], ...what };
    };
    for (const e of ents.values()) {
      if (e.hidden || ignore.includes(e.id)) continue;
      test([e.p[0] + e.box[0], e.p[1] + e.box[1], e.p[2] + e.box[2]], [e.p[0] + e.box[3], e.p[1] + e.box[4], e.p[2] + e.box[5]], { entity: e.id, kind: 'object' });
    }
    for (const p of players.values()) {
      if (p.mode !== 'walk' || p.id === cfg.rayIgnorePlayer) continue;
      // The shooter's own body is not in the way of their ray.
      if (Math.hypot(o[0] - p.p[0], o[2] - p.p[2]) < 0.5 && o[1] >= p.p[1] && o[1] <= p.p[1] + 1.9) continue;
      test([p.p[0] - 0.3, p.p[1], p.p[2] - 0.3], [p.p[0] + 0.3, p.p[1] + 1.8, p.p[2] + 0.3], { player: p.id, kind: 'player' });
    }
    if (d[1] < -1e-6) {
      const t = -o[1] / d[1];
      if (t >= 0 && t <= max && (!best || t < best.distance)) best = { distance: t, point: [o[0] + d[0] * t, 0, o[2] + d[2] * t], normal: [0, 1, 0], kind: 'ground' };
    }
    return best;
  }

  const count = (bag, k) => (bag[k] = (bag[k] ?? 0) + 1);
  function startInstancesOf(rec) {
    for (const s of rec.scripts) if (cfg.scripts[s.name] !== undefined) start(`${rec.id}|${s.name}`, s.name, rec.id, s.params ?? {});
  }

  // ---- commands from the scripts -------------------------------------------------------------------
  function apply(c) {
    const [op, a, b, d] = c;
    const e = typeof a === 'string' ? ents.get(a) : null;
    switch (op) {
      case 'pos': if (e) e.p = [...b]; break;
      case 'rot': if (e) e.q = [...b]; break;
      case 'vel': if (e) e.v = [...b]; break;
      case 'angvel': if (e) e.w = [...b]; break;
      case 'force': if (e) for (let i = 0; i < 3; i++) e.force[i] += b[i]; break;
      case 'impulse': if (e) for (let i = 0; i < 3; i++) e.v[i] += b[i]; break;
      case 'phys': if (e) (e.mode = b), (e.opts = d ?? {}), (e.gscale = Number.isFinite(d?.gravity) ? d.gravity : 1); break;
      case 'grav': if (e) e.gscale = b; break;
      case 'move': {
        if (!e) break;
        const r = radius(e), cy = (e.box[1] + e.box[4]) / 2;
        for (let i = 0; i < 3; i++) {
          const next = [...e.p];
          next[i] += b[i];
          if (blocked([next[0], next[1] + cy, next[2]], Math.min(r, Math.max(0.05, (e.box[4] - e.box[1]) / 2 - 0.02)), e)) e.hits++;
          else e.p = next;
        }
        if (!d?.fly && e.p[1] < 0) e.p[1] = 0;
        if (d?.stick) e.p[1] = 0;
        e.grounded = e.p[1] <= 0.001;
        break;
      }
      case 'anim': case 'aim': count(out.effects, `animation ${op}`); break;
      case 'drive': {
        if (!e) break;
        const s = { ...e.istate };
        if (b === 'open' || b === 'close') s.open = b === 'open';
        else if (b === 'on' || b === 'off') s.on = b === 'on';
        else if (b === 'toggle') 'on' in s ? (s.on = !s.on) : (s.open = !s.open);
        else if (typeof b === 'number') s.pos = b;
        e.istate = s;
        dirtyMeta.add(e.id);
        count(out.effects, `drive ${e.id} ${b}`);
        break;
      }
      case 'hide': if (e) (e.hidden = !!b), dirtyMeta.add(e.id); break;
      case 'remove':
        if (e?.spawned) (removeEntity(e.id), count(out.effects, 'removed a spawned entity'));
        else if (e) (e.hidden = true), dirtyMeta.add(e.id);
        break;
      case 'spawn': {
        if ([...ents.values()].filter((x) => x.spawned).length >= 40) return out.notes.push('spawn refused: 40 spawned entities alive');
        const rec = addEntity({ size: [0.4, 0.4, 0.4], ...a, spawned: true });
        count(out.effects, 'spawned an entity');
        startInstancesOf(rec);
        break;
      }
      case 'ctl': {
        if (!e) break;
        const before = ctl[a] ?? null;
        if (b) ctl = { ...ctl, [a]: b };
        else (ctl = { ...ctl }), delete ctl[a];
        if ((ctl[a] ?? null) === before) break;
        const p = players.get(b ?? before);
        if (p) p.vehicle = b && !d?.hold ? a : null;
        out.notes.push(b ? `t=${r2(clock - 1000)}s: ${players.get(b)?.name} took control of ${a}${d?.seat ? ' (seated)' : d?.hold ? ' (held)' : ''}` : `t=${r2(clock - 1000)}s: ${a} was released`);
        e.held = b && d?.hold ? b : null;
        // Control changes hands: the script restarts on the new authority's machine.
        for (const s of e.scripts) if (running.has(`${e.id}|${s.name}`)) start(`${e.id}|${s.name}`, s.name, e.id, s.params ?? {});
        break;
      }
      case 'pl': {
        const p = players.get(a);
        if (!p) break;
        if (b === 'tp') (p.p = [...d]), (p.v = [0, 0, 0]), p.teleports++;
        else if (b === 'launch') (p.v = [...d]), (p.grounded = false), p.launches++;
        else if (b === 'abil') p.abilities = d;
        else if (b === 'veh') p.vehicle = d;
        break;
      }
      case 'fx': count(out.effects, `fx.${a}`); break;
      case 'snd': count(out.effects, `sound ${a}`); break;
      case 'ui': {
        const key = `${b === 'toast' || b === 'prompt' ? b : `${b === 'remove' ? 'item' : b} ${d}`}${a ? ` (to ${players.get(a)?.name ?? a})` : ''}`;
        const data = c[4] ?? {};
        if (b === 'remove') {
          for (const k of Object.keys(out.ui)) if (k.endsWith(key.slice(4)) && !k.startsWith('toast')) out.ui[k] = `(removed; was: ${String(out.ui[k]).slice(0, 60)})`;
          break;
        }
        out.ui[key] = data.text ?? (data.label !== undefined && data.value !== undefined ? `${data.label} ${data.value}` : data.title ? `${data.title}: ${data.options.join(' / ')}` : JSON.stringify(data));
        break;
      }
      case 'var': {
        const bag = a === 'g' ? out.vars.g : (out.vars[a][b] ??= {});
        if (c[4] === null) delete bag[d];
        else bag[d] = c[4];
        break;
      }
      case 'emit': count(out.effects, `emit ${a}`); break;
      case 'env': Object.assign(env, a); count(out.effects, 'setEnv'); break;
      case 'traffic': count(out.effects, `traffic ${a}`); break;
      case 'boom': count(out.effects, `explode radius ${r2(b)} power ${r2(c[3])}`); break;
      case 'dmg': count(out.effects, `damage ${a} ${r2(b)}`); break;
      case 'repair': count(out.effects, a ? `repair ${a}` : 'repair everything'); break;
      case 'keys': break;
      case 'q':
        if (b === 'ray') results.push([a, rayHit(d[0], d[1], d[2], d[3] ?? [])]);
        else if (b === 'ground') results.push([a, { y: 0, water, zone: water !== null && water > 0 ? 'water' : 'land' }]);
        else results.push([a, null]);
        break;
    }
  }
  function removeEntity(id) {
    const e = ents.get(id);
    if (!e) return;
    finish(e);
    ents.delete(id);
    gone.push(id);
    for (const s of e.scripts) stop(`${id}|${s.name}`);
  }

  // ---- physics of the fake world ---------------------------------------------------------------------
  function qIntegrate(q, w, dt) {
    const [x, y, z, s] = q, hx = w[0] * dt * 0.5, hy = w[1] * dt * 0.5, hz = w[2] * dt * 0.5;
    const n = [x + hx * s + hy * z - hz * y, y + hy * s + hz * x - hx * z, z + hz * s + hx * y - hy * x, s - hx * x - hy * y - hz * z];
    const l = Math.hypot(...n) || 1;
    return n.map((k) => k / l);
  }
  function simulate() {
    for (const e of ents.values()) {
      // Distance and speed count every way of moving (commands since the last step, and this step).
      const last = e.last ?? e.p;
      const before = [...e.p];
      if (e.held) {
        const p = players.get(e.held);
        if (p) e.p = [p.p[0] - Math.sin(p.yaw) * 0.5, p.p[1] + 1.3, p.p[2] - Math.cos(p.yaw) * 0.5];
      } else if (e.mode === 'dynamic') {
        const mass = Math.max(0.05, e.opts.mass ?? 10);
        e.v[1] -= G * e.gscale * DT;
        for (let i = 0; i < 3; i++) e.v[i] += (e.force[i] / mass) * DT;
        const damp = Math.max(0, 1 - (e.opts.damping ?? 0.05) * DT);
        e.v = e.v.map((k) => k * damp);
        if (water !== null && e.p[1] < water) (e.v[1] += G * 1.8 * DT), (e.v = e.v.map((k) => k * (1 - 1.5 * DT)));
        const r = radius(e), cy = (e.box[1] + e.box[4]) / 2;
        for (let i = 0; i < 3; i++) {
          const next = [...e.p];
          next[i] += e.v[i] * DT;
          if (blocked([next[0], next[1] + cy, next[2]], Math.min(r, Math.max(0.05, (e.box[4] - e.box[1]) / 2)), e)) (e.v[i] *= -(e.opts.bounce ?? 0.2)), e.hits++;
          else e.p = next;
        }
        const floor = -e.box[1];
        if (e.p[1] < floor) {
          e.p[1] = floor;
          if (e.v[1] < 0) e.v[1] = Math.abs(e.v[1]) > 1 ? -e.v[1] * (e.opts.bounce ?? 0.2) : 0;
          const f = Math.max(0, 1 - (e.opts.friction ?? 0.7) * 6 * DT);
          e.v[0] *= f;
          e.v[2] *= f;
        }
        e.grounded = e.p[1] <= floor + 0.01;
        if (e.w.some(Boolean)) e.q = qIntegrate(e.q, e.w, DT);
      } else if (e.mode === 'kinematic') {
        for (let i = 0; i < 3; i++) e.p[i] += e.v[i] * DT;
        if (e.w.some(Boolean)) e.q = qIntegrate(e.q, e.w, DT);
      }
      e.force = [0, 0, 0];
      const moved = Math.hypot(e.p[0] - before[0], e.p[1] - before[1], e.p[2] - before[2]);
      const total = Math.hypot(e.p[0] - last[0], e.p[1] - last[1], e.p[2] - last[2]);
      e.last = [...e.p];
      e.path += total;
      if (!e.held) e.maxSpeed = Math.max(e.maxSpeed, total / DT);
      e.maxY = Math.max(e.maxY, e.p[1]);
      // Something kinematic moved under a player standing on it: they ride along.
      if (moved > 0 && e.mode === 'kinematic') {
        for (const p of players.values()) {
          const top = before[1] + e.box[4];
          if (p.grounded && Math.abs(p.p[1] - top) < 0.15 && p.p[0] > before[0] + e.box[0] - 0.3 && p.p[0] < before[0] + e.box[3] + 0.3 && p.p[2] > before[2] + e.box[2] - 0.3 && p.p[2] < before[2] + e.box[5] + 0.3) for (let i = 0; i < 3; i++) p.p[i] += e.p[i] - before[i];
        }
      }
      if (clock > e.until) removeEntity(e.id);
    }
    for (const p of players.values()) {
      if (p.vehicle) {
        const e = ents.get(p.vehicle);
        if (e) p.p = [e.p[0], e.p[1] + 0.5, e.p[2]];
        continue;
      }
      if (p.walk) (p.p[0] += p.walk[0] * DT), (p.p[2] += p.walk[2] * DT);
      // The floor: the ground, or the top of a box under the feet.
      let floor = 0;
      for (const e of ents.values()) {
        if (e.hidden || e.mode === 'dynamic') continue;
        const top = e.p[1] + e.box[4];
        if (p.p[0] > e.p[0] + e.box[0] - 0.2 && p.p[0] < e.p[0] + e.box[3] + 0.2 && p.p[2] > e.p[2] + e.box[2] - 0.2 && p.p[2] < e.p[2] + e.box[5] + 0.2 && top <= p.p[1] + 0.5 && top > floor) floor = top;
      }
      const flying = p.abilities?.fly === 'free';
      if (!flying) p.v[1] -= 20 * (p.abilities?.gravity ?? 1) * DT;
      for (let i = 0; i < 3; i++) p.p[i] += p.v[i] * DT;
      if (p.p[1] <= floor) {
        p.p[1] = floor;
        p.v = [0, 0, 0];
        p.grounded = true;
      } else p.grounded = false;
      p.maxY = Math.max(p.maxY, p.p[1]);
    }
  }
  function finish(e) {
    out.entities[e.id] = {
      from: v3(e.start), to: v3(e.p), moved: r2(Math.hypot(e.p[0] - e.start[0], e.p[1] - e.start[1], e.p[2] - e.start[2])), path: r2(e.path), max_height: r2(e.maxY), max_speed: r2(e.maxSpeed),
      ...(e.hits ? { collisions: e.hits } : {}), ...(e.mode ? { physics: e.mode } : {}), ...(e.hidden ? { hidden: true } : {}), ...(e.spawned ? { spawned: true, ...(ents.has(e.id) ? {} : { removed: true }) } : {}), ...(Object.keys(e.istate).length ? { interact_state: e.istate } : {}),
    };
  }

  // ---- the sandbox --------------------------------------------------------------------------------------
  let lastMark = null;
  let stats = null;
  const sandbox = {
    __bridge: (json) => {
      const m = JSON.parse(json);
      if (m.t === 'mark') lastMark = m;
      else if (m.t === 'stats') stats = m;
      else if (m.t === 'out') {
        for (const l of m.logs) {
          if (l.level === 'error') out.errors.push(`${l.script || 'runtime'}: ${l.text}`);
          else if (out.logs.length < 40) out.logs.push(`${l.script}: ${l.text}`);
        }
        for (const c of m.cmds) apply(c);
        out.ms = m.ms;
      }
    },
  };
  const context = vm.createContext(sandbox, { microtaskMode: 'afterEvaluate', codeGeneration: { strings: true, wasm: false } });
  vm.runInContext(runtime, context, { filename: 'script-worker.js', timeout: 2000 });
  let dead = false;
  let depth = 0;
  const later = [];
  const send = (m) => {
    if (dead) return;
    // Called from inside the sandbox's own output (a spawn or a control change starts instances):
    // wait until that call has returned.
    if (depth > 0) return void later.push(m);
    depth++;
    sendNow(m);
    depth--;
    while (later.length && !dead) send(later.shift());
  };
  const sendNow = (m) => {
    lastMark = null;
    try {
      // The call runs inside the context with a timeout: an endless loop ends here.
      context.__msg = JSON.stringify(m);
      vm.runInContext('__rt(__msg)', context, { timeout: TICK_TIMEOUT_MS });
    } catch (err) {
      dead = true;
      const where = lastMark ? `${lastMark.script} (${lastMark.what})` : 'a script';
      if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') out.errors.push(`${where}: ran for more than ${TICK_TIMEOUT_MS} ms without returning (an endless loop?). In the game the script is stopped and reported.`);
      else out.errors.push(`${where}: ${err?.message ?? err}`);
    }
  };
  function start(key, script, entity, params) {
    running.set(key, { script, entity, params });
    send({ t: 'start', key, script, entity, params, ctl });
  }
  function stop(key) {
    if (running.delete(key)) send({ t: 'stop', key });
  }

  send({ t: 'init', me: 'p1', host: 'p1', probation: true, now: clock });
  send({ t: 'scripts', defs: cfg.scripts });

  // ---- the run ---------------------------------------------------------------------------------------------
  const steps = [...(cfg.steps ?? [])].map((s) => ({ ...s, at: Math.max(0, Number(s.at) || 0) })).sort((a, b) => a.at - b.at);
  const releases = []; // [time, code]
  let started = false;
  const total = Math.round(Math.min(60, Math.max(0.1, cfg.seconds ?? 3)) / DT);
  const lookAt = (target) => {
    const d = [target[0] - tester.p[0], target[1] - (tester.p[1] + 1.65), target[2] - tester.p[2]];
    tester.yaw = Math.atan2(-d[0], -d[2]);
    tester.pitch = Math.atan2(d[1], Math.hypot(d[0], d[2]));
  };
  const point = (x) => (Array.isArray(x) ? x : ents.get(x)?.p ?? null);
  let cpuSum = 0;
  for (let n = 0; n < total && !dead; n++) {
    const t = n * DT;
    clock = 1000 + t;
    input.pressed = [];
    input.clicked = 0;
    while (steps.length && steps[0].at <= t + 1e-9) {
      const s = steps.shift();
      if (s.hold) for (const k of [].concat(s.hold)) (input.keys.add(k), input.pressed.push(k), releases.push([t + (s.for ?? 0.5), k]));
      if (s.press) for (const k of [].concat(s.press)) (input.keys.add(k), input.pressed.push(k), releases.push([t + 0.05, k]));
      if (s.click) (input.clicked |= s.click === 'right' ? 2 : 1), (input.buttons |= s.click === 'right' ? 2 : 1), releases.push([t + (s.for ?? 0.05), s.click === 'right' ? '#mouse2' : '#mouse1']);
      if (s.look_at) { const p = point(s.look_at); if (p) lookAt(Array.isArray(s.look_at) ? p : [p[0], p[1] + 0.9, p[2]]); }
      if (s.player_to) { const p = point(s.player_to); if (p) (tester.p = [...p]), (tester.v = [0, 0, 0]); }
      if (s.walk) (tester.walk = s.walk), releases.push([t + (s.for ?? 1), '#walk']);
      if (s.use) events.push({ k: 'use', id: s.use === true ? cfg.entity : s.use, player: 'p1' });
      if (s.emit) events.push({ k: 'ev', n: s.emit, d: s.data ?? null, player: 'p1' });
      if (s.menu) events.push({ k: 'menu', id: s.menu, choice: s.choice ?? 0, player: 'p1' });
      if (s.key) events.push({ k: 'key', code: s.key, player: 'p1' });
      if (s.add_player && !players.has('p2')) addPlayer('p2', typeof s.add_player === 'string' ? s.add_player : 'Second', s.position ?? [2, 0, 3]);
      if (s.move_player) { const p = players.get('p2'), q = point(s.move_player); if (p && q) p.p = [...q]; }
      if (s.remove_player) players.delete('p2');
    }
    for (let i = releases.length - 1; i >= 0; i--) {
      if (releases[i][0] > t) continue;
      const k = releases[i][1];
      if (k === '#mouse1') input.buttons &= ~1;
      else if (k === '#mouse2') input.buttons &= ~2;
      else if (k === '#walk') tester.walk = null;
      else input.keys.delete(k);
      releases.splice(i, 1);
    }
    simulate();
    if (!started) {
      // First tick: the world arrives, then the instances start.
      started = true;
      tickTo();
      for (const i of cfg.instances ?? []) start(i.key, i.script, i.entity ?? null, i.params ?? {});
      continue;
    }
    const t0 = performance.now();
    tickTo();
    const used = performance.now() - t0;
    cpuSum += used;
    out.cpu.max_ms = Math.max(out.cpu.max_ms, used);
    out.ticks++;
  }
  function tickTo() {
    const meta = {};
    for (const id of dirtyMeta) {
      const e = ents.get(id);
      if (e) meta[id] = { name: e.name, tags: e.tags, kind: 'object', box: e.box, istate: e.istate, hidden: e.hidden, scripts: e.scripts.map((s) => s.name) };
    }
    dirtyMeta.clear();
    const E = {};
    for (const e of ents.values()) E[e.id] = [...e.p, ...e.q, ...e.v, 0, water, e.grounded ? 1 : 0];
    const ev = events.splice(0), res = results.splice(0), g = gone.splice(0), pv = pendingVars.splice(0);
    send({
      t: 'tick', dt: DT, now: clock, host: 'p1', ctl, env, meta, ents: E, gone: g, vars: pv, events: ev, results: res,
      players: [...players.values()].map((p) => ({ id: p.id, name: p.name, p: p.p, eye: [p.p[0], p.p[1] + 1.65, p.p[2]], v: p.v, yaw: p.yaw, pitch: p.pitch, mode: p.mode, grounded: p.grounded, vehicle: p.vehicle })),
      input: { keys: [...input.keys], pressed: input.pressed, buttons: input.buttons, clicked: input.clicked, dx: 0, dy: 0, yaw: tester.yaw, pitch: tester.pitch },
    });
  }
  if (!dead) send({ t: 'stats' });
  for (const e of ents.values()) finish(e);
  for (const p of players.values()) {
    out.players[p.name] = { from: v3(p.start), to: v3(p.p), max_height: r2(p.maxY), health: out.vars.p[p.id]?.health ?? 100, ...(p.teleports ? { teleported: p.teleports } : {}), ...(p.launches ? { launched: p.launches } : {}), ...(p.vehicle ? { controlling: p.vehicle } : {}), ...(p.abilities ? { abilities: p.abilities } : {}) };
  }
  // Variables by readable owner.
  out.vars.p = Object.fromEntries(Object.entries(out.vars.p).map(([id, v]) => [players.get(id)?.name ?? id, v]));
  for (const bag of [out.vars.e]) for (const k of Object.keys(bag)) if (!Object.keys(bag[k]).length) delete bag[k];
  out.events = stats?.fired ?? {};
  out.suspended = stats?.suspended ?? {};
  out.cpu.avg_ms = out.ticks ? Math.round((cpuSum / out.ticks) * 1000) / 1000 : 0;
  out.cpu.max_ms = Math.round(out.cpu.max_ms * 100) / 100;
  out.seconds = r2(out.ticks * DT);
  out.errors = [...new Set(out.errors)].slice(0, 12);
  return out;
}

try {
  parentPort.postMessage({ ok: true, result: runTest(workerData) });
} catch (err) {
  parentPort.postMessage({ ok: false, error: String(err?.stack ?? err) });
}
