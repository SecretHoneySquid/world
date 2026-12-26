// Game rules, server half: "when <trigger>, do <actions>". A world holds a flat list of rules
// (world.rules) plus counters (world.vars global, world.pvars per player name). The server is the
// only place rules run: it decides every state change and tells clients what to show, as it does
// for the `interact` message. Client half: public/js/game.js (zones, touch, HUD, effects).
//
// Triggers (rule.when.on):
//   use      a player presses E on `target`
//   enter    a walking player steps into `zone`            (detected by that player's client)
//   leave    ... steps out of `zone`                        (same)
//   touch    a walking player touches or stands on `target` (same)
//   timer    `every` N s, `after` N s from the game start, or when the named timer reaches `at` s
//   state    `target` changes state (`is`: open / closed / on / off / a stop number / changed)
//   placed   a pickup comes to rest in `zone` (`item`: only that one)
//   players  the number of players reaches `count`
//   start    the game starts (first player in, or a restart)
//   score    the counter `var` reaches `at`
// Actions (rule.do[].action): set, teleport, launch, spawn, remove, say, effect, environment,
//   score, checkpoint, respawn, timer, restart. See ACTION_HELP below and the schema.
//
// Messages:
//   client -> server  { t: 'event', rule: <id>, kind: 'enter' | 'leave' | 'touch' }
//                     { t: 'rule', remove: <id> }                       (focus panel)
//   server -> client  { t: 'op', op: { kind: 'rules', rules } }          (each rule carries `text`)
//                     { t: 'op', op: { kind: 'vars', vars, pvars } }
//                     { t: 'game', say | fx | warp | launch | timers | respawn }
//
// Guards against runaway rules: MAX_RULES per world, a cooldown per rule (and per player),
// MAX_PER_SECOND firings per world, chains at most MAX_DEPTH deep, rules that would trigger
// themselves are refused when they are added, and spawned things have a budget.

import { zoneOf } from './zones.js';
import { inReach, stateChanges, applyChanges, stateKey, moverStops, moverPos } from './interact.js';

export const MAX_RULES = 60;
const MAX_ACTIONS = 8;
const MAX_DEPTH = 4;
const MAX_PER_SECOND = 30;
const MIN_COOLDOWN = 0.2; // s
const MAX_SPAWNED = 30; // alive at once; the oldest goes when one more is spawned
const MAX_SPAWNS_PER_SECOND = 5;
const MAX_VARS = 24;
const MAX_PLAYERS_VARS = 200;
const EVENT_RATE = 12; // zone / touch events per second per player
const ZONE_SLACK = 6; // m: poses arrive at 12 Hz and lag a little
const TICK_MS = 250;
const PLAYER_TRIGGERS = new Set(['use', 'enter', 'leave', 'touch']);

// ---- schema (server/tools.js: the set_rules tool) -------------------------------------------

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const ref = { type: 'string', pattern: '^[a-z0-9_]{1,64}$' };
const varName = { type: 'string', pattern: '^[a-z][a-z0-9_]{0,23}$' };
const who = { type: 'string', enum: ['player', 'everyone'], description: 'player (default): whoever triggered the rule. everyone: all players.' };

const zone = {
  type: 'object',
  additionalProperties: false,
  description: 'An invisible area. Around an object: {"of":"<id>","radius":3}. A free spot: {"at":[x,y,z],"radius":4} (y = meters above the ground there). A box instead of a sphere: "size":[x,y,z] (it stands on the point).',
  properties: {
    of: { ...ref, description: 'Center it on this object.' },
    at: { ...vec3, description: 'Without "of": the point [x, y above ground, z]. With "of": an offset from the object.' },
    radius: { type: 'number', minimum: 0.3, maximum: 300, description: 'Sphere radius in meters. Default 2.5.' },
    size: { ...vec3, description: 'Box [x,y,z] in meters instead of a sphere, standing on the point.' },
  },
};

const trigger = {
  type: 'object',
  additionalProperties: false,
  properties: {
    on: {
      type: 'string',
      enum: ['use', 'enter', 'leave', 'touch', 'timer', 'state', 'placed', 'players', 'start', 'score'],
      description: 'use: a player presses E on target (any object; it becomes usable). enter / leave: a walking player steps into / out of zone. touch: a walking player touches or stands on target. timer: every N s, after N s from the game start, or when the timer called name reaches at seconds. state: target changes state (is). placed: a pickup comes to rest in zone (item: only that pickup). players: the number of players reaches count. start: the game starts (the first player comes in, or a restart). score: the counter var reaches at.',
    },
    target: { ...ref, description: 'use, touch, state: the object.' },
    zone,
    is: { description: 'state: "open", "closed", "on", "off", a stop number (movers), or "changed" (default: any change).', anyOf: [{ type: 'string', enum: ['open', 'closed', 'on', 'off', 'changed'] }, { type: 'integer', minimum: 0, maximum: 7 }] },
    item: { ...ref, description: 'placed: only this pickup counts (default: any pickup).' },
    every: { type: 'number', minimum: 1, maximum: 3600, description: 'timer: seconds between firings.' },
    after: { type: 'number', minimum: 0, maximum: 36000, description: 'timer: seconds after the game start, once.' },
    name: { ...varName, description: 'timer: with at, the named timer (started by a timer action).' },
    at: { type: 'number', minimum: -1e9, maximum: 1e9, description: 'timer with name: seconds on that timer (a countdown ends at its length). score: the value the counter must reach.' },
    count: { type: 'integer', minimum: 1, maximum: 64, description: 'players: how many.' },
    var: { ...varName, description: 'score: the counter (default "score").' },
    scope: { type: 'string', enum: ['player', 'global'], description: 'score: a player\'s own counter (default) or the shared one.' },
  },
  required: ['on'],
};

const condition = {
  type: 'object',
  additionalProperties: false,
  description: 'Either a counter test {"var":"keys","is":">=","value":3} or a state test {"target":"<id>","state":"open"}.',
  properties: {
    var: varName,
    scope: { type: 'string', enum: ['player', 'global'], description: 'The triggering player\'s counter (default) or the shared one.' },
    is: { type: 'string', enum: ['==', '!=', '>=', '<=', '>', '<'], description: 'Default ">=".' },
    value: { type: 'number' },
    target: ref,
    state: { anyOf: [{ type: 'string', enum: ['open', 'closed', 'on', 'off'] }, { type: 'integer', minimum: 0, maximum: 7 }] },
  },
};

const action = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['set', 'teleport', 'launch', 'spawn', 'remove', 'say', 'effect', 'environment', 'score', 'checkpoint', 'respawn', 'timer', 'restart'],
      description: 'set: put target in a state (to). teleport: move who (or the object target) to a point or object (to). launch: throw who (or the pickup target) with velocity. spawn: copy the object template to a place (at), optionally thrown (velocity). remove: take target away (a spawned copy is deleted; anything else is hidden until the game restarts). say: show text to who (style win / lose / announce for a big banner; speak true reads it aloud). effect: ring, burst, flash or beam at a place. environment: change sky and light (set). score: change a counter (add or value). checkpoint: who respawns here from now on. respawn: send who back to their checkpoint. timer: start, stop or reset a named timer shown on screen. restart: reset counters, timers, hidden and spawned things, and fire the start rules.',
    },
    target: { ...ref, description: 'set, remove: the object. teleport, launch: an object to move instead of a player. effect: play it at this object.' },
    to: {
      description: 'set: "open", "close", "on", "off", "toggle", "next", "prev", "hidden", "shown" or a stop number. teleport and checkpoint: a point [x, y above ground, z] or the id of an object to stand at.',
      anyOf: [{ type: 'string', pattern: '^[a-z0-9_]{1,64}$' }, { type: 'integer', minimum: 0, maximum: 7 }, vec3],
    },
    who,
    velocity: { ...vec3, description: 'launch, spawn: meters per second [x, y up, z] in world axes. A trampoline is about [0,12,0], a jump pad [0,18,0], a cannon [25,12,0]. Up to 60.' },
    template: { ...ref, description: 'spawn: the object to copy (give it template true to keep the original hidden).' },
    at: { ...vec3, description: 'spawn, effect: the point [x, y above ground, z]. Default: where the rule was triggered.' },
    text: { type: 'string', maxLength: 200, description: 'say: the message. {player} is the triggering player\'s name, {time} the main timer, {players} the player count, {<counter>} a counter such as {score}.' },
    style: { type: 'string', enum: ['info', 'announce', 'win', 'lose'], description: 'say: info (default, a small line), announce (a banner), win or lose (a big banner).' },
    speak: { type: 'boolean', description: 'say: also read it aloud.' },
    seconds: { type: 'number', minimum: 0, maximum: 3600, description: 'say: how long it stays (default 4). environment: how long the change takes (default 3). timer start: count down from this many seconds instead of counting up.' },
    effect: { type: 'string', enum: ['ring', 'burst', 'flash', 'beam'], description: 'effect: which one.' },
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'effect: its color.' },
    set: {
      type: 'object',
      additionalProperties: false,
      description: 'environment: the fields to change, as in set_environment (night: {"sun_elevation":-12}; day: {"sun_elevation":40}).',
      properties: {
        sun_elevation: { type: 'number', minimum: -30, maximum: 90 },
        sun_azimuth: { type: 'number', minimum: 0, maximum: 360 },
        haze: { type: 'number', minimum: 0, maximum: 1 },
        clouds: { type: 'number', minimum: 0, maximum: 1 },
        fog_density: { type: 'number', minimum: 0, maximum: 0.05 },
        fog_color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
        exposure: { type: 'number', minimum: 0.3, maximum: 2.5 },
        stars: { type: 'number', minimum: 0, maximum: 1 },
        wetness: { type: 'number', minimum: 0, maximum: 1 },
        puddles: { type: 'number', minimum: 0, maximum: 1 },
        mood: { type: 'string', enum: ['auto', 'neutral', 'noon', 'golden', 'overcast', 'night', 'moody'] },
      },
    },
    var: { ...varName, description: 'score: the counter (default "score"). Any name works: keys, laps, lives.' },
    scope: { type: 'string', enum: ['player', 'global', 'everyone'], description: 'score: the triggering player\'s counter (default), the shared one, or every player\'s.' },
    add: { type: 'number', minimum: -1e6, maximum: 1e6, description: 'score: add this (negative takes away).' },
    value: { type: 'number', minimum: -1e9, maximum: 1e9, description: 'score: set the counter to this.' },
    name: { ...varName, description: 'timer: its name (default "main").' },
    do: { type: 'string', enum: ['start', 'stop', 'reset'], description: 'timer: start (from zero), stop (keeps showing the time) or reset (back to zero and hidden).' },
  },
  required: ['action'],
};

export const ruleSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9_]{1,48}$', description: 'Stable snake_case id. Adding a rule with an existing id replaces it.' },
    when: trigger,
    if: { type: 'array', items: condition, maxItems: 4, description: 'All must hold, or the rule does nothing this time.' },
    do: { type: 'array', items: action, minItems: 1, maxItems: MAX_ACTIONS, description: 'Run in order.' },
    once: { type: 'boolean', description: 'Fire only once per game (until a restart).' },
    cooldown: { type: 'number', minimum: MIN_COOLDOWN, maximum: 3600, description: 'Seconds before it can fire again (per player for use, enter, leave and touch). Default 1 for touch, else 0.3.' },
  },
  required: ['id', 'when', 'do'],
};

export const setRulesInput = {
  add: { type: 'array', items: ruleSchema, maxItems: 20, description: 'Rules to add (or replace, by id).' },
  remove: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9_]{1,48}$' }, maxItems: 60, description: 'Ids of rules to delete.' },
  clear: { type: 'boolean', description: 'Delete every rule first.' },
  restart: { type: 'boolean', description: 'Restart the game afterwards: counters and timers to zero, hidden things back, spawned things gone, start rules fire.' },
};

// ---- plain words -----------------------------------------------------------------------------

const r1 = (n) => Math.round(n * 10) / 10;
const nameOf = (world, id) => {
  const e = world?.entities.get(id);
  return e?.name ? `${e.name} (${id})` : id;
};
function zoneText(world, z = {}) {
  const shape = z.size ? `a ${z.size.map(r1).join(' x ')} m box` : `${r1(z.radius ?? 2.5)} m`;
  if (z.of) return z.size ? `${shape} at ${nameOf(world, z.of)}` : `within ${shape} of ${nameOf(world, z.of)}`;
  return z.size ? `${shape} at [${(z.at ?? [0, 0, 0]).map(r1).join(', ')}]` : `within ${shape} of [${(z.at ?? [0, 0, 0]).map(r1).join(', ')}]`;
}
function whenText(world, w) {
  switch (w.on) {
    case 'use': return `a player presses E on ${nameOf(world, w.target)}`;
    case 'enter': return `a player comes ${zoneText(world, w.zone)}`;
    case 'leave': return `a player leaves the area ${zoneText(world, w.zone)}`;
    case 'touch': return `a player touches ${nameOf(world, w.target)}`;
    case 'timer': return w.every ? `every ${w.every} s` : w.name ? `the "${w.name}" timer reaches ${w.at ?? 0} s` : `${w.after ?? 0} s after the game starts`;
    case 'state': return `${nameOf(world, w.target)} ${w.is === undefined || w.is === 'changed' ? 'changes state' : typeof w.is === 'number' ? `reaches stop ${w.is}` : `turns ${w.is}`}`;
    case 'placed': return `${w.item ? nameOf(world, w.item) : 'a pickup'} is put ${zoneText(world, w.zone)}`;
    case 'players': return `${w.count} player${w.count === 1 ? ' is' : 's are'} in the world`;
    case 'start': return 'the game starts';
    case 'score': return `${w.scope === 'global' ? 'the shared' : "a player's"} ${w.var ?? 'score'} reaches ${w.at ?? 1}`;
    default: return w.on;
  }
}
const whoText = (a) => (a.who === 'everyone' ? 'everyone' : 'the player');
const toText = (world, to) => (Array.isArray(to) ? `[${to.map(r1).join(', ')}]` : typeof to === 'string' ? nameOf(world, to) : String(to));
function actionText(world, a) {
  switch (a.action) {
    case 'set': return `set ${nameOf(world, a.target)} to ${a.to ?? 'toggle'}`;
    case 'teleport': return `teleport ${a.target ? nameOf(world, a.target) : whoText(a)} to ${toText(world, a.to)}`;
    case 'launch': return `launch ${a.target ? nameOf(world, a.target) : whoText(a)} at [${(a.velocity ?? [0, 12, 0]).map(r1).join(', ')}] m/s`;
    case 'spawn': return `spawn a copy of ${nameOf(world, a.template)}${a.at ? ` at [${a.at.map(r1).join(', ')}]` : ''}${a.velocity ? ', thrown' : ''}`;
    case 'remove': return `remove ${nameOf(world, a.target)}`;
    case 'say': return `${a.style === 'win' || a.style === 'lose' || a.style === 'announce' ? `${a.style === 'announce' ? 'announce' : `show a ${a.style} banner`} to` : 'tell'} ${whoText(a)} "${a.text ?? ''}"`;
    case 'effect': return `play a ${a.effect ?? 'ring'} effect`;
    case 'environment': return `change the sky and light (${Object.entries(a.set ?? {}).map(([k, v]) => `${k} ${v}`).join(', ')})`;
    case 'score': {
      const whose = a.scope === 'global' ? 'the shared' : a.scope === 'everyone' ? "everyone's" : "the player's";
      return a.value !== undefined ? `set ${whose} ${a.var ?? 'score'} to ${a.value}` : `${(a.add ?? 1) >= 0 ? 'add' : 'take'} ${Math.abs(a.add ?? 1)} ${(a.add ?? 1) >= 0 ? 'to' : 'from'} ${whose} ${a.var ?? 'score'}`;
    }
    case 'checkpoint': return `set ${whoText(a)}'s respawn point${a.to !== undefined ? ` to ${toText(world, a.to)}` : ' here'}`;
    case 'respawn': return `send ${whoText(a)} back to their respawn point`;
    case 'timer': return `${a.do ?? 'start'} the "${a.name ?? 'main'}" timer${a.seconds ? ` (counting down from ${a.seconds} s)` : ''}`;
    case 'restart': return 'restart the game';
    default: return a.action;
  }
}
const condText = (world, c) => (c.target ? `${nameOf(world, c.target)} is ${c.state}` : `${c.scope === 'global' ? 'the shared' : "the player's"} ${c.var ?? 'score'} ${c.is ?? '>='} ${c.value ?? 0}`);

/** One rule in plain words. */
export function describeRule(rule, world) {
  const cond = rule.if?.length ? `, if ${rule.if.map((c) => condText(world, c)).join(' and ')}` : '';
  return `When ${whenText(world, rule.when)}${cond}: ${rule.do.map((a) => actionText(world, a)).join('; ')}${rule.once ? ' (once per game)' : ''}.`;
}

/** Lines for the assistant's world summary. */
export function rulesSummary(world) {
  const lines = [];
  if (world.rules.length) {
    lines.push(`Rules (${world.rules.length}):`);
    for (const r of world.rules) lines.push(`- ${r.id}: ${describeRule(r, world)}`);
  }
  const vars = Object.entries(world.vars);
  if (vars.length) lines.push(`Shared counters: ${vars.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return lines;
}

// ---- checks when rules are added -----------------------------------------------------------

/** Every entity id a rule mentions. */
export function ruleRefs(rule) {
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

/** What is wrong with a rule by itself (null = fine). */
function ruleError(rule) {
  const w = rule.when;
  const need = (ok, text) => (ok ? null : `Rule ${rule.id}: ${text}`);
  let err = null;
  if (['use', 'touch', 'state'].includes(w.on)) err = need(w.target, `"${w.on}" needs when.target (an object id).`);
  else if (['enter', 'leave', 'placed'].includes(w.on)) err = need(w.zone && (w.zone.of || w.zone.at), `"${w.on}" needs when.zone with "of" (an object id) or "at" (a point).`);
  else if (w.on === 'timer') err = need(w.every !== undefined || w.after !== undefined || (w.name && w.at !== undefined), '"timer" needs every, after, or name with at.');
  else if (w.on === 'players') err = need(w.count !== undefined, '"players" needs when.count.');
  else if (w.on === 'score') err = need(w.at !== undefined, '"score" needs when.at (the value to reach).');
  if (err) return err;
  for (const c of rule.if ?? []) {
    if (c.target ? c.state === undefined : c.value === undefined) return `Rule ${rule.id}: a condition needs var with value, or target with state.`;
  }
  for (const a of rule.do) {
    const bad = (text) => `Rule ${rule.id}, action ${a.action}: ${text}`;
    switch (a.action) {
      case 'set':
        if (!a.target) return bad('needs target.');
        if (Array.isArray(a.to)) return bad('to must be a state such as "open", "toggle" or a stop number.');
        if (typeof a.to === 'string' && !SET_TO.has(a.to)) return bad(`to must be one of ${[...SET_TO].join(', ')} or a stop number.`);
        break;
      case 'teleport':
        if (a.to === undefined || typeof a.to === 'number') return bad('needs to: a point [x, y, z] or an object id.');
        break;
      case 'launch':
        if (!a.velocity) return bad('needs velocity [x, y, z] in m/s.');
        break;
      case 'spawn':
        if (!a.template) return bad('needs template (the id of the object to copy).');
        break;
      case 'remove':
        if (!a.target) return bad('needs target.');
        break;
      case 'say':
        if (!a.text?.trim()) return bad('needs text.');
        break;
      case 'environment':
        if (!a.set || !Object.keys(a.set).length) return bad('needs set, e.g. {"sun_elevation": -12}.');
        break;
      case 'checkpoint':
        if (typeof a.to === 'number') return bad('to must be a point or an object id.');
        break;
      case 'restart':
        if (w.on === 'start') return bad('a start rule cannot restart the game: that would loop forever.');
        if (w.on === 'timer' && w.every !== undefined && w.every < 5) return bad('restarting more often than every 5 s is refused.');
        break;
    }
    if (a.action === 'score' && w.on === 'score' && (a.var ?? 'score') === (w.var ?? 'score') && a.value === undefined && (a.add ?? 1) > 0 && (a.scope ?? 'player') === (w.scope ?? 'player'))
      return bad(`it would trigger itself: it fires when ${w.var ?? 'score'} reaches ${w.at} and then raises ${w.var ?? 'score'} again. Set the counter to a value instead, or count something else.`);
  }
  return null;
}
const SET_TO = new Set(['open', 'close', 'on', 'off', 'toggle', 'next', 'prev', 'hidden', 'shown']);

/**
 * Loops through state rules: "when A changes, set B" is an edge A -> B (switch targets included).
 * A cycle would flip things back and forth forever. Returns the ids on a cycle, or null.
 */
function stateCycle(rules, world) {
  const edges = new Map();
  const link = (a, b) => (edges.get(a) ?? edges.set(a, new Set()).get(a)).add(b);
  for (const r of rules) {
    if (r.when.on !== 'state') continue;
    for (const a of r.do) if ((a.action === 'set' || a.action === 'remove') && a.target) link(r.when.target, a.target);
  }
  for (const e of world.entities.values()) {
    if (e.kind === 'object' && e.interact?.type === 'switch' && edges.size) for (const t of e.interact.targets ?? []) link(e.id, t);
  }
  const state = new Map(); // 1 = on the stack, 2 = done
  const walk = (n, path) => {
    if (state.get(n) === 1) return [...path.slice(path.indexOf(n)), n];
    if (state.get(n) === 2) return null;
    state.set(n, 1);
    for (const m of edges.get(n) ?? []) {
      const hit = walk(m, [...path, n]);
      if (hit) return hit;
    }
    state.set(n, 2);
    return null;
  };
  for (const n of edges.keys()) {
    const hit = walk(n, []);
    if (hit) return hit;
  }
  return null;
}

/**
 * The set_rules tool. Returns { text } or { error }.
 */
export function applyRulesTool(session, input) {
  const world = session.world;
  let rules = input.clear ? [] : [...world.rules];
  const removed = [];
  const missing = [];
  for (const id of input.remove ?? []) {
    if (rules.some((r) => r.id === id)) (rules = rules.filter((r) => r.id !== id)), removed.push(id);
    else missing.push(id);
  }
  const added = [];
  for (const raw of input.add ?? []) {
    const rule = structuredClone(raw);
    const err = ruleError(rule);
    if (err) return { error: err };
    rules = rules.filter((r) => r.id !== rule.id);
    rules.push(rule);
    added.push(rule);
  }
  if (rules.length > MAX_RULES) return { error: `Too many rules: a world holds at most ${MAX_RULES} (this would make ${rules.length}). Remove some, or do more per rule (a rule can hold ${MAX_ACTIONS} actions).` };
  const cycle = added.length ? stateCycle(rules, world) : null;
  if (cycle) return { error: `Refused: these rules would trigger each other in a loop (${cycle.join(' -> ')}). A state rule may not lead back to the thing that triggered it; use a timer rule ("every": seconds) for things that should repeat.` };

  const changed = !!(input.clear || removed.length || added.length);
  if (changed) session.applyOp({ kind: 'rules', rules });
  if (input.restart) session.rules.restart(null, true);

  const out = [];
  if (!changed && !input.restart) out.push(`No change. ${world.rules.length} rules in the world.`);
  else out.push(`ok: ${world.rules.length} rule${world.rules.length === 1 ? '' : 's'} in the world${input.restart ? '; the game was restarted' : ''}.`);
  for (const r of added) out.push(`${r.id}: ${describeRule(r, world)}`);
  if (removed.length) out.push(`Removed: ${removed.join(', ')}.`);
  if (missing.length) out.push(`No such rule: ${missing.join(', ')}.`);
  const notes = new Set();
  for (const r of added) {
    for (const id of ruleRefs(r)) if (!world.entities.has(id)) notes.add(`${id} does not exist (yet): the rule waits for an object with that id.`);
    const w = r.when;
    const t = w.target && world.entities.get(w.target);
    if (w.on === 'state' && t && !['door', 'switch', 'light', 'mover'].includes(t.interact?.type)) notes.add(`${t.id} has no door, switch, light or mover interaction, so it never changes state: give it one.`);
    if (w.on === 'placed' && w.item && world.entities.get(w.item) && world.entities.get(w.item).interact?.type !== 'pickup') notes.add(`${w.item} is not a pickup: give it interact {"type":"pickup"} so players can carry it there.`);
    for (const a of r.do) {
      const e = a.target && world.entities.get(a.target);
      if (a.action === 'set' && e && !['hidden', 'shown'].includes(a.to) && !['door', 'switch', 'light', 'mover'].includes(e.interact?.type)) notes.add(`${e.id} has no door, switch, light or mover interaction, so "set" does nothing to it: give it one (a mover for anything that should move).`);
      if (a.action === 'launch' && e && e.interact?.type !== 'pickup') notes.add(`${e.id} is not a pickup, so it cannot be launched: give it interact {"type":"pickup"}.`);
      if (a.action === 'spawn' && world.entities.get(a.template) && world.entities.get(a.template).kind !== 'object') notes.add(`${a.template} is not an object and cannot be spawned.`);
    }
  }
  if (notes.size) out.push(`Notes: ${[...notes].join(' ')}`);
  return { text: out.join('\n') };
}

// ---- running rules ---------------------------------------------------------------------------

/** Where an object stands: [x, y, z] in world space (y on the ground when it snaps to it). */
export function entityPoint(world, e) {
  const [x, y, z] = e.position ?? [e.center?.[0] ?? 0, 0, e.center?.[1] ?? 0];
  if (!(e.snap_to_ground ?? true)) return [x, y, z];
  return [x, groundAt(world, x, z, e.zone) + y, z];
}

function groundAt(world, x, z, zoneName = null) {
  try {
    const f = zoneOf(world, x, z);
    return (zoneName === 'rooftop' && f.roof_y !== undefined ? f.roof_y : zoneName === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y) ?? 0;
  } catch {
    return 0;
  }
}

/** Center of a zone in world space, or null when its object is missing. */
function zoneCenter(world, z) {
  if (z.of) {
    const e = world.entities.get(z.of);
    if (!e || e.kind !== 'object') return null;
    const p = entityPoint(world, e);
    const o = z.at ?? [0, 0, 0];
    return [p[0] + o[0], p[1] + o[1], p[2] + o[2]];
  }
  const a = z.at ?? [0, 0, 0];
  return [a[0], groundAt(world, a[0], a[2]) + a[1], a[2]];
}

/** Point p is in the zone, grown by `slack` meters. */
function inZone(world, z, p, slack = 0) {
  const c = zoneCenter(world, z);
  if (!c) return false;
  if (z.size) return Math.abs(p[0] - c[0]) <= z.size[0] / 2 + slack && Math.abs(p[2] - c[2]) <= z.size[2] / 2 + slack && p[1] >= c[1] - 0.5 - slack && p[1] <= c[1] + z.size[1] + slack;
  return Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) <= (z.radius ?? 2.5) + slack;
}

const feetOf = (player) => (player.mode && player.mode !== 'fly' && player.f ? player.f : player.p);
const clampVec = (v, max) => {
  const len = Math.hypot(...v);
  return len > max ? v.map((n) => (n * max) / len) : v.map(Number);
};

export class Rules {
  constructor(session) {
    this.session = session;
    this.last = new Map(); // rule id (| player id) -> when it last fired
    this.recent = []; // firings in the last second
    this.spawns = []; // spawn times in the last second
    this.depth = 0;
    this.actor = null; // the player whose action is being handled
    this.timers = new Map(); // name -> { running, t0 (ms), elapsed (ms), run, countdown (s) }
    this.startAt = Date.now();
    this.everyAt = new Map(); // rule id -> last firing of an "every" timer
    this.doneAfter = new Set(); // "after" timers fired since the start
    this.doneAt = new Set(); // "<rule>|<timer run>" fired
    this.warned = new Map();
    this.lastRestart = 0;
    this.spawnSeq = 0;
    this.interval = setInterval(() => this.#tick(), TICK_MS);
    this.interval.unref?.();
  }

  get world() {
    return this.session.world;
  }

  /** Runs fn with `player` as the one who caused whatever happens in it. */
  as(player, fn) {
    const prev = this.actor;
    this.actor = player;
    try {
      return fn();
    } finally {
      this.actor = prev;
    }
  }

  /** A rule makes this object usable with E. */
  usable(id) {
    return this.world.rules.some((r) => r.when.on === 'use' && r.when.target === id);
  }

  // ---- triggers ---------------------------------------------------------------------------

  fire(on, match, ctx = {}) {
    for (const rule of [...this.world.rules]) {
      if (rule.when.on !== on || (match && !match(rule.when, rule))) continue;
      this.#run(rule, ctx);
    }
  }

  onUse(player, e) {
    this.fire('use', (w) => w.target === e.id, { player, at: entityPoint(this.world, e) });
  }

  /** { t: 'event', rule, kind } from the client that owns the player. */
  onEvent(player, msg) {
    const now = Date.now();
    player.events = (player.events ?? []).filter((t) => now - t < 1000);
    if (player.events.length >= EVENT_RATE) return;
    player.events.push(now);
    if (typeof msg?.id === 'string') return this.#entityEvent(player, msg);
    if (typeof msg?.rule !== 'string' || !['enter', 'leave', 'touch'].includes(msg.kind)) return;
    const rule = this.world.rules.find((r) => r.id === msg.rule);
    if (!rule || rule.when.on !== msg.kind) return;
    if (!player.mode || player.mode === 'fly') return; // only walking players set off zones
    const feet = feetOf(player);
    let at;
    if (msg.kind === 'touch') {
      const e = this.world.entities.get(rule.when.target);
      if (e?.kind !== 'object' || e.template || e.state?.gone || !inReach(this.world, e, player, 3)) return;
      at = entityPoint(this.world, e);
    } else {
      at = zoneCenter(this.world, rule.when.zone);
      if (!at) return;
      // Entering: the last pose must be in or near the zone. Leaving: not deep inside it.
      if (msg.kind === 'enter' ? !inZone(this.world, rule.when.zone, feet, ZONE_SLACK) : inZone(this.world, rule.when.zone, feet, -ZONE_SLACK)) return;
    }
    this.as(player, () => this.#run(rule, { player, at }));
  }

  /**
   * { t: 'event', kind: 'use' | 'touch' | 'enter' | 'leave', id: <entity>, r } for subscribers
   * (hooks.interact.on in the browser): checked against the player's last pose, then passed to
   * every client as { t: 'game', ev: { kind, id, by, name, r } }.
   */
  #entityEvent(player, msg) {
    if (!['use', 'touch', 'enter', 'leave'].includes(msg.kind) || msg.id.length > 64) return;
    const e = this.world.entities.get(msg.id);
    if (e?.kind !== 'object' || e.template || e.state?.gone) return;
    const walking = player.mode && player.mode !== 'fly';
    let r;
    if (msg.kind === 'use') {
      if (!inReach(this.world, e, player)) return;
    } else if (!walking) return;
    else if (msg.kind === 'touch') {
      if (!inReach(this.world, e, player, 3)) return;
    } else {
      r = Number.isFinite(msg.r) ? Math.min(300, Math.max(0.3, msg.r)) : 2.5;
      const c = entityPoint(this.world, e), f = feetOf(player);
      const d = Math.hypot(f[0] - c[0], f[1] - c[1], f[2] - c[2]);
      // Movers carry their zone along, so their travel counts too (inReach knows it).
      if (msg.kind === 'enter' ? d > r + ZONE_SLACK && !inReach(this.world, e, player, r) : d < r - ZONE_SLACK) return;
    }
    this.session.broadcast({ t: 'game', ev: { kind: msg.kind, id: e.id, by: player.id, name: player.name, ...(r !== undefined ? { r } : {}) } });
  }

  /** After the world applied an op (session.applyOp): state and placed triggers. */
  afterOp(op, prev) {
    if (op.kind === 'clear') return this.#forgetRuns();
    if (op.kind !== 'upsert' || op.entity.kind !== 'object' || op.entity.template) return;
    const e = op.entity;
    if (!this.world.rules.length) return;
    if (prev && prev.kind === 'object' && stateKey(prev) !== stateKey(e)) {
      const at = entityPoint(this.world, e);
      this.fire('state', (w) => w.target === e.id && stateIs(e, w.is ?? 'changed', prev), { player: this.actor, at });
    }
    if (e.interact?.type === 'pickup' && !e.state?.gone && (!prev || String(prev.position) !== String(e.position))) {
      const p = entityPoint(this.world, e);
      const was = prev?.kind === 'object' ? entityPoint(this.world, prev) : null;
      this.fire('placed', (w) => (!w.item || w.item === e.id) && w.zone?.of !== e.id && inZone(this.world, w.zone, p, 0.3) && !(was && inZone(this.world, w.zone, was, 0.3)), { player: this.actor ?? this.#nearest(p, 12), at: p, item: e.id });
    }
  }

  onJoin(player) {
    const n = this.session.players.size;
    player.send?.({ t: 'game', timers: this.#timersOut() });
    if (n === 1) this.#start();
    this.fire('players', (w) => w.count === n, { player });
  }

  onLeave() {}

  #start() {
    this.startAt = Date.now();
    this.everyAt.clear();
    this.doneAfter.clear();
    this.fire('start', null, {});
  }

  #forgetRuns() {
    this.last.clear();
    this.everyAt.clear();
    this.doneAfter.clear();
    this.doneAt.clear();
    this.timers.clear();
    this.session.broadcast({ t: 'game', timers: {} });
  }

  #tick() {
    const s = this.session;
    if (!s.players.size || !this.world.rules.length) return;
    const now = Date.now();
    for (const rule of [...this.world.rules]) {
      const w = rule.when;
      if (w.on !== 'timer') continue;
      if (w.every !== undefined) {
        const last = this.everyAt.get(rule.id) ?? this.startAt;
        if (now - last >= w.every * 1000) {
          this.everyAt.set(rule.id, now);
          this.#run(rule, {});
        }
      } else if (w.name) {
        const t = this.timers.get(w.name);
        if (!t) continue;
        const key = `${rule.id}|${t.run}`;
        if (!this.doneAt.has(key) && elapsedOf(t, now) >= (w.at ?? 0) * 1000) {
          this.doneAt.add(key);
          if (this.doneAt.size > 500) this.doneAt.clear();
          this.#run(rule, {});
        }
      } else if (!this.doneAfter.has(rule.id) && now - this.startAt >= (w.after ?? 0) * 1000) {
        this.doneAfter.add(rule.id);
        this.#run(rule, {});
      }
    }
  }

  // ---- running one rule -----------------------------------------------------------------

  #run(rule, ctx) {
    const now = Date.now();
    const world = this.world;
    if (rule.once && world.done.includes(rule.id)) return false;
    const key = ctx.player && PLAYER_TRIGGERS.has(rule.when.on) ? `${rule.id}|${ctx.player.id}` : rule.id;
    const cooldown = Math.max(MIN_COOLDOWN, rule.cooldown ?? (rule.when.on === 'touch' ? 1 : 0.3)) * 1000;
    if (now - (this.last.get(key) ?? 0) < cooldown) return false;
    if (!(rule.if ?? []).every((c) => this.#holds(c, ctx))) return false;
    if (this.depth >= MAX_DEPTH) {
      this.#warn(`Rule "${rule.id}" was stopped: rules kept triggering each other.`);
      return false;
    }
    this.recent = this.recent.filter((t) => now - t < 1000);
    if (this.recent.length >= MAX_PER_SECOND) {
      this.#warn('Rules are firing too fast and were slowed down.');
      return false;
    }
    this.recent.push(now);
    this.last.set(key, now);
    if (this.last.size > 4000) this.last.clear();
    if (rule.once) {
      world.done.push(rule.id);
      this.session.touch();
    }
    this.depth++;
    const prev = this.actor;
    this.actor = ctx.player ?? prev;
    try {
      for (const a of rule.do) this.#act(a, rule, ctx);
    } catch (err) {
      console.error('[rules]', rule.id, err);
    } finally {
      this.actor = prev;
      this.depth--;
    }
    return true;
  }

  #holds(c, ctx) {
    const world = this.world;
    if (c.target) {
      const e = world.entities.get(c.target);
      return !!e && stateIs(e, c.state);
    }
    const v = this.#get(c.var ?? 'score', c.scope ?? 'player', ctx.player);
    const x = c.value ?? 0;
    switch (c.is ?? '>=') {
      case '==': return v === x;
      case '!=': return v !== x;
      case '>': return v > x;
      case '<': return v < x;
      case '<=': return v <= x;
      default: return v >= x;
    }
  }

  #get(name, scope, player) {
    const world = this.world;
    if (scope === 'global') return world.vars[name] ?? 0;
    return (player && world.pvars[player.name]?.[name]) ?? 0;
  }

  /** Players an action is for. */
  #who(a, ctx) {
    if (a.who === 'everyone') return [...this.session.players.values()];
    return ctx.player && this.session.players.has(ctx.player.id) ? [ctx.player] : [];
  }

  /** A point or object id -> world point (null when the object is missing). */
  #point(to, lift = 0) {
    if (Array.isArray(to)) return [to[0], groundAt(this.world, to[0], to[2]) + to[1], to[2]];
    const e = typeof to === 'string' ? this.world.entities.get(to) : null;
    if (!e) return null;
    const p = entityPoint(this.world, e);
    return [p[0], p[1] + lift, p[2]];
  }

  #act(a, rule, ctx) {
    const s = this.session, world = this.world;
    switch (a.action) {
      case 'set': {
        const e = world.entities.get(a.target);
        if (e?.kind !== 'object' || e.template) return;
        const from = ctx.player ? [r1(ctx.player.p[0]), r1(ctx.player.p[2])] : null;
        applyChanges(s, stateChanges(world, e, a.to ?? 'toggle', from));
        return;
      }
      case 'teleport': {
        if (a.target) {
          const e = world.entities.get(a.target);
          if (e?.kind !== 'object') return;
          const p = Array.isArray(a.to) ? a.to : world.entities.get(a.to)?.position;
          if (!p) return;
          const { rotation: _, ...rest } = e;
          s.applyOp({ kind: 'upsert', entity: { ...rest, position: p.map(r1) } });
          return;
        }
        const p = this.#point(a.to, 0.1);
        if (!p) return;
        for (const pl of this.#who(a, ctx)) pl.send?.({ t: 'game', warp: { p: p.map((n) => Math.round(n * 100) / 100) } });
        return;
      }
      case 'launch': {
        const v = clampVec(a.velocity ?? [0, 12, 0], 60);
        if (a.target) {
          const e = world.entities.get(a.target);
          if (e?.interact?.type !== 'pickup') return;
          const to = ctx.player ?? this.#nearest(entityPoint(world, e), 400);
          to?.send?.({ t: 'game', launch: { id: e.id, v } });
          return;
        }
        for (const pl of this.#who(a, ctx)) pl.send?.({ t: 'game', launch: { v } });
        return;
      }
      case 'spawn':
        return this.#spawn(a, ctx);
      case 'remove': {
        const e = world.entities.get(a.target);
        if (e?.kind !== 'object') return;
        if (e.spawned) s.applyOp({ kind: 'remove', ids: [e.id] });
        else applyChanges(s, stateChanges(world, e, 'hidden'));
        return;
      }
      case 'say': {
        const style = a.style ?? 'info';
        for (const pl of a.who === 'everyone' || !ctx.player ? [...s.players.values()] : this.#who(a, ctx)) {
          pl.send?.({ t: 'game', say: { text: this.#text(a.text ?? '', ctx, pl), style, seconds: a.seconds ?? (style === 'info' ? 4 : 6), ...(a.speak ? { speak: 1 } : {}) } });
        }
        return;
      }
      case 'effect': {
        const p = a.at ? this.#point(a.at) : a.target ? this.#point(a.target) : ctx.at ?? (ctx.player ? feetOf(ctx.player) : null);
        if (p) s.broadcast({ t: 'game', fx: { name: a.effect ?? 'ring', p: p.map(r1), ...(a.color ? { color: a.color } : {}) } });
        return;
      }
      case 'environment':
        s.applyOp({ kind: 'env', env: { ...a.set, transition_seconds: Math.min(30, a.seconds ?? 3) } });
        return;
      case 'score': {
        const name = a.var ?? 'score';
        const scope = a.scope ?? 'player';
        const next = (v) => Math.max(-1e9, Math.min(1e9, a.value !== undefined ? a.value : v + (a.add ?? 1)));
        const changed = []; // [scope, player, before, after]
        if (scope === 'global') {
          if (!(name in world.vars) && Object.keys(world.vars).length >= MAX_VARS) return;
          const before = world.vars[name] ?? 0;
          world.vars[name] = next(before);
          changed.push(['global', null, before, world.vars[name]]);
        } else {
          for (const pl of scope === 'everyone' ? [...s.players.values()] : ctx.player ? [ctx.player] : []) {
            if (!world.pvars[pl.name] && Object.keys(world.pvars).length >= MAX_PLAYERS_VARS) delete world.pvars[Object.keys(world.pvars)[0]];
            const mine = (world.pvars[pl.name] ??= {});
            if (!(name in mine) && Object.keys(mine).length >= MAX_VARS) continue;
            const before = mine[name] ?? 0;
            mine[name] = next(before);
            changed.push(['player', pl, before, mine[name]]);
          }
        }
        if (!changed.some(([, , b, n]) => b !== n)) return;
        s.applyOp({ kind: 'vars', vars: world.vars, pvars: world.pvars });
        for (const [sc, pl, before, now] of changed) {
          if (before === now) continue;
          this.fire('score', (w) => (w.var ?? 'score') === name && (w.scope ?? 'player') === sc && before < (w.at ?? 1) && now >= (w.at ?? 1), { player: pl ?? ctx.player, at: ctx.at });
        }
        return;
      }
      case 'checkpoint': {
        for (const pl of this.#who(a, ctx)) {
          const p = a.to !== undefined ? this.#point(a.to, 0.1) : ctx.at ?? feetOf(pl);
          if (p) pl.checkpoint = p.map((n) => Math.round(n * 100) / 100);
        }
        return;
      }
      case 'respawn':
        for (const pl of this.#who(a, ctx)) pl.send?.({ t: 'game', ...(pl.checkpoint ? { warp: { p: pl.checkpoint } } : { respawn: 1 }) });
        return;
      case 'timer': {
        const name = a.name ?? 'main';
        const now = Date.now();
        const t = this.timers.get(name);
        const what = a.do ?? 'start';
        if (what === 'start') {
          if (!t && this.timers.size >= 8) return;
          this.timers.set(name, { running: true, t0: now, elapsed: 0, run: (t?.run ?? 0) + 1, ...(a.seconds ? { countdown: a.seconds } : {}) });
        } else if (what === 'stop') {
          if (!t?.running) return;
          t.elapsed = elapsedOf(t, now);
          t.running = false;
        } else this.timers.delete(name);
        s.broadcast({ t: 'game', timers: this.#timersOut() });
        return;
      }
      case 'restart':
        return this.restart(ctx.player);
    }
  }

  #spawn(a, ctx) {
    const s = this.session, world = this.world;
    const src = world.entities.get(a.template);
    if (src?.kind !== 'object') return;
    const now = Date.now();
    this.spawns = this.spawns.filter((t) => now - t < 1000);
    if (this.spawns.length >= MAX_SPAWNS_PER_SECOND) return this.#warn('Spawning was slowed down (too many things per second).');
    this.spawns.push(now);
    const alive = [...world.entities.values()].filter((e) => e.spawned);
    if (alive.length >= MAX_SPAWNED) s.applyOp({ kind: 'remove', ids: alive.slice(0, alive.length - MAX_SPAWNED + 1).map((e) => e.id) });
    // Where: the given point, else where the rule was triggered (y as a height above the ground).
    let position;
    if (a.at) position = a.at.map(r1);
    else if (ctx.at) position = [r1(ctx.at[0]), (src.snap_to_ground ?? true) ? r1(Math.max(0, ctx.at[1] - groundAt(world, ctx.at[0], ctx.at[2]))) + 0.5 : r1(ctx.at[1] + 0.5), r1(ctx.at[2])];
    else position = src.position;
    let id;
    do id = `${src.id.slice(0, 40)}_s${++this.spawnSeq}`;
    while (world.entities.has(id));
    const { template: _t, state: _s, rotation: _r, ...copy } = src;
    s.applyOp({ kind: 'upsert', entity: { ...structuredClone(copy), id, position, spawned: true } });
    if (a.velocity && src.interact?.type === 'pickup') {
      const to = ctx.player ?? this.#nearest(this.#point(position) ?? position, 400);
      to?.send?.({ t: 'game', launch: { id, v: clampVec(a.velocity, 60) } });
    }
  }

  /**
   * A new game: counters and timers to zero, hidden things back, spawned things gone, then the
   * start rules. At most once every 2 s.
   */
  restart(player = null, force = false) {
    const now = Date.now();
    if (!force && now - this.lastRestart < 2000) return;
    this.lastRestart = now;
    const s = this.session, world = this.world;
    const spawned = [...world.entities.values()].filter((e) => e.spawned).map((e) => e.id);
    if (spawned.length) s.applyOp({ kind: 'remove', ids: spawned });
    for (const e of [...world.entities.values()]) {
      if (e.kind === 'object' && e.state?.gone) {
        const { gone: _, ...state } = e.state;
        s.applyOp({ kind: 'upsert', entity: { ...e, state } });
      }
    }
    world.done = [];
    s.applyOp({ kind: 'vars', vars: {}, pvars: {} });
    for (const p of s.players.values()) p.checkpoint = null;
    this.#forgetRuns();
    this.as(player, () => this.#start());
  }

  // ---- helpers ------------------------------------------------------------------------------

  #nearest(p, within) {
    let best = null, bd = within;
    for (const pl of this.session.players.values()) {
      const f = feetOf(pl);
      const d = Math.hypot(f[0] - p[0], f[1] - p[1], f[2] - p[2]);
      if (d < bd) (best = pl), (bd = d);
    }
    return best;
  }

  #timersOut() {
    return Object.fromEntries([...this.timers].map(([name, t]) => [name, { running: t.running, t0: t.t0, elapsed: t.elapsed, ...(t.countdown ? { countdown: t.countdown } : {}) }]));
  }

  #text(text, ctx, to) {
    const world = this.world;
    const subject = ctx.player ?? to;
    return text.replace(/\{([a-z][a-z0-9_]{0,23})\}/g, (m, k) => {
      if (k === 'player') return ctx.player?.name ?? 'someone';
      if (k === 'players') return String(this.session.players.size);
      if (k === 'time') return clockText(this.timers.get('main') ?? [...this.timers.values()][0]);
      if (this.timers.has(k)) return clockText(this.timers.get(k));
      const mine = world.pvars[subject?.name]?.[k];
      const v = mine ?? world.vars[k];
      return v === undefined ? (k === 'score' ? '0' : m) : String(v);
    }).replace(/[\u0000-\u001f]/g, ' ').slice(0, 240);
  }

  #warn(text) {
    const now = Date.now();
    if (now - (this.warned.get(text) ?? 0) < 15000) return;
    this.warned.set(text, now);
    if (this.warned.size > 50) this.warned.clear();
    this.session.system(text);
  }
}

const elapsedOf = (t, now = Date.now()) => (t.running ? t.elapsed + (now - t.t0) : t.elapsed);
function clockText(t) {
  if (!t) return '0:00';
  let s = elapsedOf(t) / 1000;
  if (t.countdown) s = Math.max(0, t.countdown - s);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

/** An object is in the named state: open / closed / on / off / a stop number / changed. */
function stateIs(e, is, prev = null) {
  if (is === 'changed' || is === undefined) return true;
  const type = e.interact?.type;
  const on = e.state?.on ?? e.interact?.on ?? type !== 'switch';
  if (type === 'mover') {
    const pos = moverPos(e), last = moverStops(e).length - 1;
    const looping = e.interact.loop && e.interact.loop !== 'none';
    if (typeof is === 'number') return pos === is && (!prev || moverPos(prev) !== is);
    if (looping) return is === 'on' || is === 'open' ? on : !on;
    return is === 'open' || is === 'on' ? pos === last : pos === 0;
  }
  if (typeof is === 'number') return false;
  if (type === 'door') return (is === 'open' || is === 'on') === !!e.state?.open;
  return (is === 'on' || is === 'open') === !!on;
}
