// Scripting, server half (docs/scripting.md, docs/script-api.md).
//
// - Storage: world.scripts (name -> { source, description, params }), entity.scripts and
//   world.wscripts (the attachments), world.svars (replicated variables). All saved with the world,
//   sent in welcome and updated live through ops (world.js).
// - The `script` channel: { t: 'script', b: [item, ...] } from clients, validated and rate-limited
//   here, relayed as { t: 'script', by, b: [...] }. Items: variables, custom events, things the
//   authority shows or does to players (effects, sound, UI, teleports), control hand-overs, spawns,
//   environment changes, and the logs and errors of running scripts.
// - Authority: a script instance runs on exactly one machine: the client of the player who controls
//   its entity, else the host client (the creator if present, else whoever has been here longest).
//   The server names the host and arbitrates control; clients run the scripts.
// - The assistant's tools: write_script, attach_script, remove_script, test_script, get_script_log
//   and set_world_access; who may build (the creator, unless the world is open to everyone).

import fs from 'node:fs';
import path from 'node:path';
import { staticCheck, runScriptTest, describeTest } from './script-test.js';
import { expressionRefusal } from './characters.js';
import { DEV_ADULT } from './adult.js';

/** A script's entity.expression() value that may not show on that entity (see characters.js expressionRefusal). */
function scriptFaceRefused(entity, value, world) {
  if (!entity?.character) return true;
  return !!expressionRefusal(entity.character, value, { mature: !!world.mature });
}

export const LIMITS = {
  source: 16_000, // characters per script
  scripts: 60, // scripts per world
  perEntity: 4, // scripts attached to one entity
  world: 12, // world-level instances
  params: 2000, // characters of params JSON
  value: 2000, // characters of one variable's JSON
  globals: 300, // shared variables
  owned: 60, // variables per player / per entity
  spawned: 40, // script-spawned entities alive at once
  messages: 40, // script messages per second per player
  items: 120, // items per message
  log: 60, // log entries kept per script
};
const NAME = /^[a-z0-9_]{1,40}$/;
const VAR = /^[#\w.-]{1,40}$/;
const EXAMPLES_DIR = path.resolve('public', 'scripts', 'examples');
const API_DOC = path.resolve('docs', 'script-api.md');

// ---- starter scripts ---------------------------------------------------------------------------

let examplesCache = null;
/** The example scripts in public/scripts/examples: { name: { source, description, params } }. */
export function examples() {
  if (examplesCache) return examplesCache;
  examplesCache = {};
  let files = [];
  try {
    files = fs.readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith('.js')).sort();
  } catch {
    /* no examples installed */
  }
  for (const f of files) {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, f), 'utf8').replace(/\r\n/g, '\n');
    const head = source.split('\n').filter((l, i, all) => l.startsWith('//') && all.slice(0, i).every((x) => x.startsWith('//')));
    const paramsLine = head.find((l) => /^\/\/\s*params:/.test(l));
    let params = {};
    try {
      if (paramsLine) params = JSON.parse(paramsLine.replace(/^\/\/\s*params:/, ''));
    } catch {
      /* a malformed header: no defaults */
    }
    const description = head.filter((l) => l !== paramsLine).map((l) => l.replace(/^\/\/\s?/, '')).join(' ').trim();
    examplesCache[f.slice(0, -3)] = { source, description, params };
  }
  return examplesCache;
}

/** The "Scripting" section of the assistant's prompt: the rule, the API reference and a few examples. */
export function scriptingPrompt() {
  let api = '';
  try {
    api = fs.readFileSync(API_DOC, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return '';
  }
  // The reference is everything from its first "## " heading on (the file's intro is for people).
  const from = api.indexOf('\n## ');
  api = (from >= 0 ? api.slice(from + 1) : api).replace(/^## /gm, '### ').replace(/^# /gm, '## ');
  if (!DEV_ADULT) api = api.replace(/ ?[^.\n]*\bmature\b[^.\n]*\./gi, ''); // no mature content here (adult.js)
  const ex = examples();
  const shown = ['trampoline', 'lift', 'pistol', 'plane'].filter((n) => ex[n]);
  const list = Object.entries(ex).map(([n, e]) => `${n} (${e.description.split('. ')[0]})`).join('; ');
  return `# Scripting
Anything the built-in pieces cannot do, you write as a script: JavaScript that runs in a sandbox on the players' machines against the engine API below. This is how you make anything the creator asks for.
- Never refuse a creative request. Use an existing feature when it fits (movers, rules, control settings, behaviors); otherwise write a script, test it, and say in one sentence what is approximated.
- The loop: write_script (it is checked and smoke-tested at once; read the result) -> test_script with input that exercises it ("hold W for 2 s", "press E", "walk the player onto it") and read the measurements: did it move, did the handlers run, any errors -> fix and write again -> attach_script to the object (or as a world script for game modes and rules). Only say it is done when the test shows it working. attach_script and the next turn also report errors from the players' machines; get_script_log has them any time.
- Starter scripts you can attach as they are (write_script with "example") or copy and change: ${list}.
- Keep scripts short and readable (well under 150 lines). One script per behaviour; parameters (speeds, ids, sizes) go in params so one script serves many objects.
- A script instance runs on ONE machine at a time (its authority): the player controlling the entity (entity.control), otherwise the host. You never write networking: everything you change through the API is replicated. But when control changes hands the script restarts there, so keep what must survive in entity.state, vars or player.vars, not in local variables.

${api}

## Example scripts
${shown.map((n) => `### ${n}.js\n\`\`\`js\n${ex[n].source.trim()}\n\`\`\``).join('\n\n')}`;
}

/** Lines for the world summary the assistant reads every turn. */
export function scriptsSummary(world) {
  const names = Object.keys(world.scripts ?? {});
  const lines = [];
  if (names.length) {
    lines.push(`Scripts (${names.length}):`);
    for (const n of names) {
      const s = world.scripts[n];
      const on = [...world.entities.values()].filter((e) => e.scripts?.some((x) => x.name === n)).map((e) => e.id);
      const w = world.wscripts.filter((x) => x.name === n).length;
      lines.push(`- ${n}: ${s.description || 'no description'}; params ${JSON.stringify(s.params ?? {})}; ${on.length || w ? `attached to ${[...on, ...(w ? ['the world'] : [])].join(', ')}` : 'not attached'}`);
    }
  }
  lines.push(`Building: ${world.edit === 'everyone' ? 'every player may build and change this world' : 'only the creator may build and change this world'}.${DEV_ADULT ? ` Mature content: ${world.mature ? 'on (adult expressions on adult characters, adult models)' : 'off'}.` : ''}`);
  return lines;
}

// ---- who may build ---------------------------------------------------------------------------------

/** The creator (or anyone, in a world open to everyone). Requests from this machine's endpoint have no player and are trusted. */
export function canEdit(session, player) {
  if (!player) return true;
  const w = session.world;
  return w.edit === 'everyone' || !!player.local || (!!player.cid && player.cid === w.creator);
}
export const isCreator = (session, player) => !player || !!player.local || (!!player.cid && player.cid === session.world.creator);

// ---- the assistant's tools -----------------------------------------------------------------------------

const tool = (name, description, properties, required) => ({ name, description, input_schema: { type: 'object', additionalProperties: false, properties, required } });
const scriptName = { type: 'string', pattern: '^[a-z0-9_]{1,40}$', description: 'Script name, snake_case.' };
const paramsSchema = { type: 'object', description: 'Plain data the script reads as `params`.' };
const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const keys = { anyOf: [{ type: 'string', maxLength: 20 }, { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 6 }] };

export const SCRIPT_TOOLS = [
  tool(
    'write_script',
    'Create or replace a script (see Scripting). The source is checked (syntax, forbidden names) and smoke-tested for a second in a headless world; the result tells you what went wrong. Replacing a script restarts its running instances for everyone (hot reload). Give "example" instead of "source" to install a starter script unchanged.',
    {
      name: scriptName,
      description: { type: 'string', maxLength: 300, description: 'One sentence: what it does and how a player uses it.' },
      params: { ...paramsSchema, description: 'Default params: every parameter the script reads, with its default value.' },
      source: { type: 'string', maxLength: LIMITS.source, description: 'The JavaScript source.' },
      example: { type: 'string', maxLength: 40, description: 'Name of a starter script to install as is (instead of source).' },
    },
    ['name'],
  ),
  tool(
    'attach_script',
    'Run a script on an object (it gets that object as `entity`), or with no entity as a world script (game modes, rules, cycles). params override the script\'s defaults for this instance. Attaching again replaces that instance\'s params. The result includes errors reported by the machine that runs it.',
    { script: scriptName, entity: { type: 'string', maxLength: 48, description: 'Object id. Omit for a world script.' }, params: paramsSchema },
    ['script'],
  ),
  tool(
    'remove_script',
    'Detach a script from one object (entity), from the world (world: true), or with neither delete the script and every attachment.',
    { script: scriptName, entity: { type: 'string', maxLength: 48 }, world: { type: 'boolean' } },
    ['script'],
  ),
  tool(
    'test_script',
    'Run a script headlessly for some simulated seconds with scripted input, and get back errors, log() output, which handlers ran, where things went and what was shown. The test world is simple: flat ground at height 0, each object a box, one walking test player ("Tester", who is also the host). Objects of the real world near the entity are included as boxes. Use it before telling the creator something works.',
    {
      script: scriptName,
      entity: { type: 'string', maxLength: 48, description: 'Object the script is attached to in the test (an existing id, or any new id for a 1 m test box). Omit to test it as a world script.' },
      params: paramsSchema,
      seconds: { type: 'number', minimum: 0.2, maximum: 30, description: 'Simulated time. Default 5.' },
      player_position: { ...vec3, description: 'Where the test player starts. Default: 3 m south of the entity.' },
      water_level: { type: 'number', description: 'Height of a water surface everywhere (for boats). Default: none.' },
      extra_entities: {
        type: 'array',
        maxItems: 20,
        description: 'More test boxes: walls, targets, checkpoints.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string', maxLength: 48 }, position: vec3, size: vec3, physics: { type: 'string', enum: ['dynamic', 'kinematic'] }, script: scriptName, params: paramsSchema },
          required: ['id', 'position'],
        },
      },
      steps: {
        type: 'array',
        maxItems: 60,
        description: 'Scripted input, each at a time in seconds. Examples: {"at":0.2,"use":true} (the tester presses E on the entity), {"at":0.5,"hold":"KeyW","for":2}, {"at":3,"press":"Space"}, {"at":1,"click":true}, {"at":1,"look_at":[0,1,-10]}, {"at":1,"player_to":[0,0.5,0]} (put the tester there, e.g. onto a pad), {"at":1,"walk":[0,0,-4],"for":3} (walk at that velocity), {"at":0,"add_player":"Target","position":[0,0,-8]} (a second player), {"at":2,"emit":"start","data":{}}, {"at":2,"menu":"shop","choice":1}.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            at: { type: 'number', minimum: 0, maximum: 30 },
            use: { anyOf: [{ type: 'boolean' }, { type: 'string', maxLength: 48 }] },
            hold: keys,
            press: keys,
            for: { type: 'number', minimum: 0, maximum: 30 },
            click: { anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['left', 'right'] }] },
            look_at: { anyOf: [vec3, { type: 'string', maxLength: 48 }] },
            player_to: { anyOf: [vec3, { type: 'string', maxLength: 48 }] },
            walk: vec3,
            add_player: { anyOf: [{ type: 'boolean' }, { type: 'string', maxLength: 24 }] },
            position: vec3,
            move_player: { anyOf: [vec3, { type: 'string', maxLength: 48 }] },
            remove_player: { type: 'boolean' },
            emit: { type: 'string', maxLength: 40 },
            data: {},
            menu: { type: 'string', maxLength: 40 },
            choice: { type: 'integer', minimum: 0, maximum: 7 },
            key: { type: 'string', maxLength: 20 },
          },
          required: ['at'],
        },
      },
    },
    ['script'],
  ),
  tool('get_script_log', 'Errors and log() output of the scripts as they run on the players\' machines (newest last), and which scripts the sandbox stopped. Omit script for all of them.', { script: scriptName }, []),
  // mature only on a server with WORLD_DEV_ADULT=1 (adult.js); fixed at startup (prompt caching).
  DEV_ADULT
    ? tool('set_world_access', 'World settings only the creator may change. edit: who may build, "creator" (default: only the creator can ask you for things or edit) or "everyone". mature: mature content on or off (on by default on this dev server): adult expressions ("pleasure", "ahegao") on adult characters, and adult models. Only when the creator asks for it in so many words.', { edit: { type: 'string', enum: ['creator', 'everyone'] }, mature: { type: 'boolean', description: 'Mature content: true only when the creator explicitly asks to switch it on.' } }, [])
    : tool('set_world_access', 'World settings only the creator may change. edit: who may build, "creator" (default: only the creator can ask you for things or edit) or "everyone".', { edit: { type: 'string', enum: ['creator', 'everyone'] } }, []),
];
const SCRIPT_TOOL_NAMES = new Set(SCRIPT_TOOLS.map((t) => t.name));
export const isScriptTool = (name) => SCRIPT_TOOL_NAMES.has(name);

// ---- per session -----------------------------------------------------------------------------------------

export class Scripts {
  constructor(session) {
    this.session = session;
    this.pvars = {}; // player id -> { name: value }: per-player variables live as long as the player is here
    this.ctl = new Map(); // entity id -> { by: player id, o: options }
    this.host = null;
    this.logs = new Map(); // script name -> [{ at, level, text, by }]
    this.stopped = new Map(); // script name -> reason (a sandbox stopped it; cleared when it is rewritten)
    this.fresh = []; // errors the assistant has not seen yet
    // Things scripts spawned do not outlive the session that made them.
    const w = session.world;
    for (const e of [...w.entities.values()]) if (e.spawned && e.id.startsWith('s_')) w.entities.delete(e.id);
  }

  get world() {
    return this.session.world;
  }

  // ---- players, host, welcome ---------------------------------------------------------------------------

  /** What a joining player needs: variables, who controls what, who hosts. */
  welcome(player) {
    return { host: this.host, ctl: Object.fromEntries([...this.ctl].map(([id, c]) => [id, c])), pvars: this.pvars, creator: isCreator(this.session, player), edit: this.world.edit, mature: !!this.world.mature, ...(DEV_ADULT ? {} : { matureUnavailable: true }), stopped: [...this.stopped.keys()] };
  }

  onJoin() {
    this.#pickHost();
  }

  onLeave(player) {
    delete this.pvars[player.id];
    for (const [id, c] of this.ctl) {
      if (c.by !== player.id) continue;
      this.ctl.delete(id);
      this.session.broadcast({ t: 'script', b: [['ctl', id, null, {}]] });
    }
    this.#pickHost();
  }

  /** The creator if here, else the player who has been here longest. */
  #pickHost() {
    const players = [...this.session.players.values()];
    const next = (players.find((p) => p.cid && p.cid === this.world.creator) ?? players[0])?.id ?? null;
    if (next === this.host) return;
    this.host = next;
    this.session.broadcast({ t: 'script', host: next });
  }

  /** May this player act as a script authority (the host, or someone controlling an entity)? */
  #authority(player, entityId = null) {
    if (entityId !== null) return (this.ctl.get(entityId)?.by ?? this.host) === player.id;
    if (player.id === this.host) return true;
    for (const c of this.ctl.values()) if (c.by === player.id) return true;
    return false;
  }

  // ---- the script channel -----------------------------------------------------------------------------------

  /** { t: 'script', b: [items] } from a client. */
  handle(player, msg) {
    const now = Date.now();
    player.scriptMsgs = (player.scriptMsgs ?? []).filter((t) => now - t < 1000);
    if (player.scriptMsgs.length >= LIMITS.messages) return;
    player.scriptMsgs.push(now);
    if (!Array.isArray(msg.b)) return;
    const out = []; // to everyone else
    const all = []; // to everyone, the sender too
    const direct = new Map(); // player id -> items
    for (const item of msg.b.slice(0, LIMITS.items)) {
      if (!Array.isArray(item)) continue;
      try {
        this.#item(player, item, out, all, direct);
      } catch (err) {
        console.error('[scripts] item', item?.[0], err);
      }
    }
    if (out.length) this.session.broadcast({ t: 'script', by: player.id, b: out }, player.id);
    if (all.length) this.session.broadcast({ t: 'script', by: player.id, b: all });
    for (const [id, items] of direct) this.session.players.get(id)?.send({ t: 'script', by: player.id, b: items });
  }

  #item(player, item, out, all, direct) {
    const [kind, a, b, c, d] = item;
    const session = this.session, world = this.world;
    switch (kind) {
      case 'var': {
        // ['var', scope, owner, name, value]. A player may always write their own variables (respawn).
        if (!['g', 'p', 'e'].includes(a) || typeof c !== 'string' || !VAR.test(c)) return;
        if (!(a === 'p' && b === player.id) && !this.#authority(player)) return;
        const value = d === undefined ? null : d;
        if (value !== null && jsonSize(value) > LIMITS.value) return;
        let bag;
        if (a === 'g') bag = world.svars.g;
        else if (a === 'p') {
          if (!session.players.has(b)) return;
          bag = this.pvars[b] ??= {};
        } else {
          if (!world.entities.has(b)) return;
          bag = world.svars.e[b] ??= {};
        }
        if (value === null) delete bag[c];
        else {
          if (!(c in bag) && Object.keys(bag).length >= (a === 'g' ? LIMITS.globals : LIMITS.owned)) return;
          // entity.expression(): a character's face; mature ones only on adults in a mature world.
          if (a === 'e' && c === '#face' && scriptFaceRefused(world.entities.get(b), value, world)) return;
          bag[c] = value;
        }
        if (a !== 'p') session.touch();
        out.push(['var', a, a === 'g' ? '' : b, c, value]);
        return;
      }
      case 'ev': // ['ev', name, data]: a custom event, to every other machine
        if (typeof a !== 'string' || a.length > 40 || jsonSize(b) > LIMITS.value || !this.#authority(player)) return;
        out.push(['ev', a, b ?? null]);
        return;
      case 'x': {
        // ['x', to | null, cmd]: something the authority shows or does to players (fx, snd, ui, pl).
        if (!Array.isArray(b) || !['fx', 'snd', 'ui', 'pl', 'ent'].includes(b[0]) || jsonSize(b) > LIMITS.value || !this.#authority(player)) return;
        if (a === null || a === undefined) out.push(['x', null, b]);
        else if (typeof a === 'string' && session.players.has(a) && a !== player.id) direct.set(a, [...(direct.get(a) ?? []), ['x', a, b]]);
        return;
      }
      case 'key': // ['key', code]: this player pressed a key some script listens to
        if (typeof a === 'string' && a.length <= 20) out.push(['key', a]);
        return;
      case 'menu': // ['menu', id, choice]
        if (typeof a === 'string' && a.length <= 40 && Number.isInteger(b) && b >= 0 && b < 8) out.push(['menu', a, b]);
        return;
      case 'ctl': {
        // ['ctl', entity, player | null, opts]: the entity's authority hands control over or lets go.
        const e = world.entities.get(a);
        if (e?.kind !== 'object' || !e.scripts?.length || !this.#authority(player, a)) return;
        if (b === null || b === undefined) {
          if (!this.ctl.delete(a)) return;
          all.push(['ctl', a, null, {}]);
          return;
        }
        if (!session.players.has(b) || jsonSize(c) > 400) return;
        // One thing at a time per player.
        for (const [id, x] of this.ctl) if (x.by === b && id !== a) (this.ctl.delete(id), all.push(['ctl', id, null, {}]));
        const o = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
        this.ctl.set(a, { by: b, o });
        all.push(['ctl', a, b, o]);
        return;
      }
      case 'spawn': return void this.#spawn(player, a);
      case 'remove': {
        const e = world.entities.get(a);
        if (!e?.spawned || !String(a).startsWith('s_') || !this.#authority(player)) return;
        delete world.svars.e[a];
        session.applyOp({ kind: 'remove', ids: [a] });
        return;
      }
      case 'env': {
        if (!this.#authority(player) || !a || typeof a !== 'object' || this.#busy(player, 'env', 4)) return;
        const seconds = Number.isFinite(b) ? Math.min(60, Math.max(0, b)) : 1;
        // Only what the sky and light are made of; never the player abilities or the grid.
        const allowed = ['sun_elevation', 'sun_azimuth', 'haze', 'exposure', 'glow', 'sunset_vividness', 'clouds', 'stars', 'fog_density', 'fog_color', 'sun_color', 'sun_intensity', 'ambient_color', 'ambient_intensity', 'mood', 'wetness', 'puddles', 'fog_height'];
        const env = Object.fromEntries(Object.entries(a).filter(([k]) => allowed.includes(k)));
        if (Object.keys(env).length) session.runTool('set_environment', { ...env, transition_seconds: seconds }, null).catch(() => {});
        return;
      }
      case 'boom': // ['boom', [x,y,z], radius, power]: world.explode (destruction.js clamps and rate-limits it too)
        if (!this.#authority(player) || this.#busy(player, 'boom', 4)) return;
        session.destruction?.blast({ p: a, r: b, w: c, src: 'script' }, null);
        return;
      case 'dmg': // ['dmg', id, amount]: entity.damage
        if (typeof a !== 'string' || !Number.isFinite(b) || !this.#authority(player) || this.#busy(player, 'dmg', 30)) return;
        session.destruction?.hit({ id: a, w: b, src: 'script' }, null);
        return;
      case 'repair': // ['repair', id | null]: entity.repair / world.repair
        if (!this.#authority(player) || this.#busy(player, 'repair', 4)) return;
        session.destruction?.repair(typeof a === 'string' ? a : null);
        return;
      case 'traffic': {
        if (!this.#authority(player) || !Number.isFinite(a) || this.#busy(player, 'traffic', 2)) return;
        const speed = Math.min(3, Math.max(0, a));
        for (const e of world.entities.values()) {
          if (e.kind !== 'city' || (e.traffic_speed ?? 1) === speed) continue;
          // Keep the traffic clock continuous across the change (as the focus panel does).
          const t = Date.now() / 1000, prev = e.traffic_speed ?? 1;
          const phase = (e.traffic_phase ?? 0) + (prev - speed) * t;
          session.runTool('update_entity', { id: e.id, set: { traffic_speed: speed, traffic_phase: Math.round(phase * 1000) / 1000 } }, null).catch(() => {});
        }
        return;
      }
      case 'log': {
        // ['log', script, level, text]: what a running script printed or threw, from the machine running it.
        if (typeof a !== 'string' || !NAME.test(a) || typeof c !== 'string') return;
        if (this.#busy(player, 'log', 30)) return;
        this.log(a, b === 'error' ? 'error' : 'log', c.slice(0, 500), player.name, d === true);
        return;
      }
    }
  }

  /** More than `max` of this kind of thing from this player in the last second. */
  #busy(player, what, max) {
    const now = Date.now();
    const list = ((player.scriptRate ??= {})[what] ??= []);
    while (list.length && now - list[0] > 1000) list.shift();
    if (list.length >= max) return true;
    list.push(now);
    return false;
  }

  async #spawn(player, spec) {
    const world = this.world;
    if (!this.#authority(player) || !spec || typeof spec !== 'object' || this.#busy(player, 'spawn', 12)) return;
    if (typeof spec.id !== 'string' || !/^s_[a-z0-9_]{1,40}$/.test(spec.id) || world.entities.has(spec.id)) return;
    const alive = [...world.entities.values()].filter((e) => e.spawned && e.id.startsWith('s_'));
    if (alive.length >= LIMITS.spawned) {
      delete world.svars.e[alive[0].id];
      this.session.applyOp({ kind: 'remove', ids: [alive[0].id] }); // the oldest makes room
    }
    const input = { id: spec.id, snap_to_ground: false, spawned: true };
    for (const k of ['name', 'asset', 'prefab', 'parts', 'position', 'rotation_y', 'scale', 'height', 'color', 'light', 'label', 'snap_to_ground']) if (spec[k] !== undefined) input[k] = spec[k];
    if (!Array.isArray(input.position)) return;
    if (Array.isArray(spec.scripts)) input.scripts = spec.scripts.filter((s) => s && world.scripts[s.name] && jsonSize(s.params ?? {}) <= LIMITS.params).slice(0, LIMITS.perEntity).map((s) => ({ name: s.name, params: s.params ?? {} }));
    const r = await this.session.runTool('create_object', input, null);
    if (r.is_error) return this.log(spec.scripts?.[0]?.name ?? 'spawn', 'error', `spawn refused: ${r.content}`, player.name);
    const life = Number.isFinite(spec.lifetime) ? Math.min(600, Math.max(0.1, spec.lifetime)) : 120;
    setTimeout(() => {
      if (!world.entities.get(spec.id)?.spawned) return;
      delete world.svars.e[spec.id];
      this.session.applyOp({ kind: 'remove', ids: [spec.id] });
    }, life * 1000).unref?.();
  }

  /**
   * { t: 'body', sc: 1, id, p, q, r?, sv? } from the authority of a scripted entity: relayed to the
   * others; the pose is kept (quietly: no op) so players who join later see it where it is.
   */
  onBody(player, e, msg) {
    // Scripted objects have one authority; other things only move when a script of the host (or of a controlling player) moves them.
    if (!(e.scripts?.length ? this.#authority(player, e.id) : this.#authority(player))) return;
    const { p, q } = msg;
    if (!Array.isArray(p) || p.length !== 3 || !p.every((n) => Number.isFinite(n) && Math.abs(n) < 1e5)) return;
    if (!Array.isArray(q) || q.length !== 4 || !q.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.001)) return;
    e.position = p;
    e.snap_to_ground = false;
    const sv = msg.sv;
    if (sv && Number.isFinite(sv.rotation_y) && Array.isArray(sv.rotation) && sv.rotation.length === 4 && sv.rotation.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.001)) {
      e.rotation_y = ((sv.rotation_y % 360) + 360) % 360;
      e.rotation = sv.rotation;
    }
    if (msg.r) this.session.touch();
    this.session.broadcast({ t: 'body', sc: 1, id: e.id, by: player.id, p, q, ...(msg.k ? { k: 1 } : {}), ...(msg.r ? { r: 1 } : {}) }, player.id);
  }

  /** After the world applied an op: variables of removed entities go, removed scripts leave their entities. */
  afterOp(op) {
    if (op.kind === 'remove') for (const id of op.ids) (delete this.world.svars.e[id], this.ctl.delete(id));
    if (op.kind === 'clear') this.ctl.clear();
  }

  // ---- logs ----------------------------------------------------------------------------------------------

  log(script, level, text, by = null, stopped = false) {
    const list = this.logs.get(script) ?? [];
    this.logs.set(script, list);
    const last = list[list.length - 1];
    if (last && last.text === text && last.level === level) {
      last.n = (last.n ?? 1) + 1;
      last.at = Date.now();
    } else {
      list.push({ at: Date.now(), level, text, by });
      if (list.length > LIMITS.log) list.shift();
      if (level === 'error' && this.fresh.length < 20) this.fresh.push(`${script}: ${text}`);
    }
    if (stopped && !this.stopped.has(script)) {
      // A sandbox stopped it (an endless loop, over budget): no other machine should try it either.
      this.stopped.set(script, text);
      this.session.broadcast({ t: 'script', stopped: [script] });
    }
  }

  /** Script errors since the assistant last looked (cleared by reading). */
  takeFresh() {
    return this.fresh.splice(0);
  }

  describeLog(name = null) {
    const names = name ? [name] : [...this.logs.keys()];
    const lines = [];
    for (const n of names) {
      const list = this.logs.get(n) ?? [];
      if (this.stopped.has(n)) lines.push(`${n} was STOPPED by the sandbox: ${this.stopped.get(n)} Rewrite it (write_script) to start it again.`);
      for (const l of list.slice(-25)) lines.push(`${n} [${l.level}${l.n > 1 ? ` x${l.n}` : ''}${l.by ? `, on ${l.by}'s machine` : ''}] ${l.text}`);
    }
    if (!lines.length) return name ? `Nothing logged by ${name}${this.session.players.size ? '' : ' (no player is connected, so no script is running)'}.` : 'No script has logged anything.';
    return lines.join('\n').slice(0, 6000);
  }

  // ---- tools ------------------------------------------------------------------------------------------------

  /** Runs one of SCRIPT_TOOLS. Returns the result text; throws Error(message) for a refusal. */
  async tool(name, input, player) {
    const world = this.world, session = this.session;
    switch (name) {
      case 'write_script': {
        let { source, description, params } = input;
        if (input.example) {
          const ex = examples()[input.example];
          if (!ex) throw new Error(`No starter script "${input.example}". There are: ${Object.keys(examples()).join(', ')}.`);
          source ??= ex.source;
          description ??= ex.description;
          params ??= ex.params;
        }
        if (typeof source !== 'string' || !source.trim()) throw new Error('Give source (or example).');
        if (source.length > LIMITS.source) throw new Error(`The script is too long (${source.length} characters, limit ${LIMITS.source}). Split it or simplify.`);
        if (jsonSize(params ?? {}) > LIMITS.params) throw new Error('params is too large.');
        if (!world.scripts[input.name] && Object.keys(world.scripts).length >= LIMITS.scripts) throw new Error(`This world already has ${LIMITS.scripts} scripts. Remove one first.`);
        const problems = staticCheck(source);
        if (problems.some((p) => p.startsWith('Syntax error'))) throw new Error(`Not saved. ${problems.join(' ')}`);
        const prev = world.scripts[input.name];
        const script = { source, description: description ?? prev?.description ?? '', params: params ?? prev?.params ?? {} };
        session.applyOp({ kind: 'script', name: input.name, script });
        this.stopped.delete(input.name);
        this.logs.delete(input.name);
        this.fresh = this.fresh.filter((t) => !t.startsWith(`${input.name}: `));
        // Smoke test: a second in the fake world, attached to a box (and once as a world script if that fails to start).
        const smoke = await this.#test({ script: input.name, entity: this.#attachedTo(input.name)[0] ?? 'test_box', seconds: 1.5, steps: [] }, !this.#attachedTo(input.name).length && world.wscripts.some((w) => w.name === input.name));
        const running = this.#attachedTo(input.name).length + world.wscripts.filter((w) => w.name === input.name).length;
        return [
          `Saved ${input.name}${prev ? ' (replaced' + (running ? `; its ${running} running instance${running > 1 ? 's' : ''} restarted` : '') + ')' : ''}.`,
          problems.length ? `Check: ${problems.join(' ')}` : '',
          `Smoke test (1.5 s, no input): ${smoke.errors?.length ? `ERRORS:\n${smoke.errors.map((e) => `- ${e}`).join('\n')}` : 'no errors.'}${smoke.logs?.length ? `\nlog(): ${smoke.logs.slice(0, 5).join(' | ')}` : ''}`,
          running ? '' : 'It is not attached to anything yet: test_script it with real input, then attach_script.',
        ].filter(Boolean).join('\n');
      }
      case 'attach_script': {
        const def = world.scripts[input.script];
        if (!def) throw new Error(`No script named ${input.script}. write_script it first (starter scripts: ${Object.keys(examples()).join(', ')}).`);
        if (jsonSize(input.params ?? {}) > LIMITS.params) throw new Error('params is too large.');
        const params = { ...(def.params ?? {}), ...(input.params ?? {}) };
        if (input.entity) {
          const e = world.entities.get(input.entity);
          if (!e) throw new Error(`No entity with id ${input.entity}.`);
          if (e.kind !== 'object') throw new Error(`${input.entity} is a ${e.kind}; scripts attach to objects. Use a world script (no entity) and world.find() instead.`);
          const list = (e.scripts ?? []).filter((s) => s.name !== input.script);
          if (list.length >= LIMITS.perEntity) throw new Error(`${input.entity} already has ${LIMITS.perEntity} scripts.`);
          session.applyOp({ kind: 'upsert', entity: { ...e, scripts: [...list, { name: input.script, params }] } });
        } else {
          const list = world.wscripts.filter((w) => w.name !== input.script);
          if (list.length >= LIMITS.world) throw new Error(`The world already runs ${LIMITS.world} world scripts.`);
          session.applyOp({ kind: 'wscripts', list: [...list, { name: input.script, params }] });
        }
        const where = input.entity ? `to ${input.entity}` : 'as a world script';
        if (!session.players.size) return `Attached ${input.script} ${where}. No player is connected, so it is not running yet.`;
        // Give the machine that runs it a moment to start it and report.
        const before = this.logs.get(input.script)?.length ?? 0;
        await new Promise((r) => setTimeout(r, 1500));
        const fresh = (this.logs.get(input.script) ?? []).slice(before).filter((l) => l.level === 'error');
        this.fresh = this.fresh.filter((t) => !t.startsWith(`${input.script}: `));
        const host = session.players.get(this.host)?.name ?? 'the host';
        return `Attached ${input.script} ${where}; it runs on ${host}'s machine. ${fresh.length ? `It reported ERRORS:\n${fresh.map((l) => `- ${l.text}`).join('\n')}\nFix the script (write_script) before telling the creator it works.` : 'No errors reported so far.'}`;
      }
      case 'remove_script': {
        if (input.entity) {
          const e = world.entities.get(input.entity);
          if (!e?.scripts?.some((s) => s.name === input.script)) throw new Error(`${input.entity} does not have ${input.script}.`);
          const { scripts, ...rest } = e;
          const list = scripts.filter((s) => s.name !== input.script);
          session.applyOp({ kind: 'upsert', entity: list.length ? { ...rest, scripts: list } : rest });
          return `Detached ${input.script} from ${input.entity}.`;
        }
        if (input.world) {
          if (!world.wscripts.some((w) => w.name === input.script)) throw new Error(`${input.script} is not running as a world script.`);
          session.applyOp({ kind: 'wscripts', list: world.wscripts.filter((w) => w.name !== input.script) });
          return `Stopped the world script ${input.script}.`;
        }
        if (!world.scripts[input.script]) throw new Error(`No script named ${input.script}.`);
        for (const id of this.#attachedTo(input.script)) {
          const { scripts, ...rest } = world.entities.get(id);
          const list = scripts.filter((s) => s.name !== input.script);
          session.applyOp({ kind: 'upsert', entity: list.length ? { ...rest, scripts: list } : rest });
        }
        session.applyOp({ kind: 'script', name: input.script, script: null });
        this.logs.delete(input.script);
        this.stopped.delete(input.script);
        return `Deleted ${input.script} and every attachment.`;
      }
      case 'test_script': {
        if (!world.scripts[input.script]) throw new Error(`No script named ${input.script}. write_script it first.`);
        return describeTest(await this.#test(input, !input.entity));
      }
      case 'get_script_log':
        this.takeFresh();
        return this.describeLog(input.script ?? null);
      case 'set_world_access':
        if (!DEV_ADULT && input.mature !== undefined) throw new Error('That setting is not available on this server.'); // WORLD_DEV_ADULT (adult.js)
        if (!isCreator(session, player)) throw new Error(DEV_ADULT ? 'Only the creator of this world can change who may build or mature content.' : 'Only the creator of this world can change who may build.');
        if (input.edit === undefined && input.mature === undefined) throw new Error(DEV_ADULT ? 'Give edit and/or mature.' : 'Give edit.');
        session.applyOp({ kind: 'access', ...(input.edit !== undefined ? { edit: input.edit } : {}), ...(input.mature !== undefined ? { mature: input.mature === true } : {}) });
        return [
          input.edit === undefined ? null : input.edit === 'everyone' ? 'Every player may now build and ask the assistant.' : 'Only the creator may build now.',
          input.mature === undefined ? null : input.mature ? 'Mature content is on: adult expressions on adult characters (18 or older) and adult models.' : 'Mature content is off.',
        ].filter(Boolean).join(' ');
    }
    throw new Error(`Unknown tool ${name}.`);
  }

  #attachedTo(script) {
    return [...this.world.entities.values()].filter((e) => e.scripts?.some((s) => s.name === script)).map((e) => e.id);
  }

  /** Builds the fake world around the entity from the real one and runs the headless test. */
  async #test(input, asWorld) {
    const world = this.world;
    const defs = Object.fromEntries(Object.entries(world.scripts).map(([n, s]) => [n, s.source]));
    const def = world.scripts[input.script];
    const real = input.entity ? world.entities.get(input.entity) : null;
    const origin = real?.position ?? [0, 0, 0];
    // The real objects nearest to the entity come along as boxes, scripts included.
    const near = [...world.entities.values()]
      .filter((e) => e.kind === 'object' && !e.template && e.id !== input.entity && !(input.extra_entities ?? []).some((x) => x.id === e.id))
      .map((e) => ({ e, d: Math.hypot(e.position[0] - origin[0], e.position[2] - origin[2]) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 40)
      .map(({ e }) => fakeEntity(e, world));
    const entities = [...near];
    const instances = [];
    const params = { ...(def.params ?? {}), ...(input.params ?? {}) };
    if (!asWorld) {
      const target = real ? fakeEntity(real, world) : { id: input.entity, name: input.entity, position: [0, 0, 0], size: [1, 1, 1], scripts: [] };
      target.scripts = [...target.scripts.filter((s) => s.name !== input.script), { name: input.script, params: real?.scripts?.find((s) => s.name === input.script && !input.params)?.params ?? params }];
      entities.push(target);
    } else instances.push({ key: `|${input.script}`, script: input.script, entity: null, params: input.params ? params : world.wscripts.find((w) => w.name === input.script)?.params ?? params });
    for (const x of input.extra_entities ?? []) {
      entities.push({ id: x.id, name: x.id, position: x.position, size: x.size ?? [1, 1, 1], physics: x.physics, scripts: x.script && world.scripts[x.script] ? [{ name: x.script, params: { ...(world.scripts[x.script].params ?? {}), ...(x.params ?? {}) } }] : [] });
    }
    for (const e of entities) for (const s of e.scripts ?? []) if (defs[s.name] !== undefined) instances.push({ key: `${e.id}|${s.name}`, script: s.name, entity: e.id, params: s.params ?? {} });
    const at = entities.find((e) => e.id === input.entity)?.position ?? [0, 0, 0];
    return runScriptTest({
      scripts: defs,
      instances,
      entities,
      entity: input.entity ?? null,
      seconds: input.seconds ?? 5,
      steps: input.steps ?? [],
      player: { position: input.player_position ?? [at[0], at[1], at[2] + 3] },
      water_level: input.water_level,
      env: world.env,
    });
  }
}

/** A real object as the test world's box: its position, a guess of its size, its scripts. */
function fakeEntity(e, world) {
  let size = [1, 1, 1];
  if (Array.isArray(e.parts) && e.parts.length) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const p of e.parts) for (let i = 0; i < 3; i++) (min[i] = Math.min(min[i], p.position[i] - p.size[i] / 2)), (max[i] = Math.max(max[i], p.position[i] + p.size[i] / 2));
    size = [max[0] - min[0], Math.max(0.05, max[1]), max[2] - min[2]];
  } else if (Number.isFinite(e.height)) size = [e.height * 0.6, e.height, e.height * 0.6];
  const s = e.scale ?? 1;
  return {
    id: e.id, name: e.name ?? e.id, tags: e.tags ?? [], position: [e.position[0], Math.max(0, e.position[1]), e.position[2]], rotation_y: e.rotation_y ?? 0,
    size: size.map((n) => Math.max(0.05, n * s)), state: e.state ?? {},
    scripts: (e.scripts ?? []).filter((x) => world.scripts[x.name]).map((x) => ({ name: x.name, params: x.params ?? {} })),
  };
}

function jsonSize(v) {
  try {
    return JSON.stringify(v ?? null).length;
  } catch {
    return Infinity;
  }
}
