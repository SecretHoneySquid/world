// Held items, server half: who holds what, validated use (shots, swings, throws), health and
// damage, the give_item and set_game tools, and the assistant's instructions for all of it.
// Client half: public/js/equip.js. Shared data (presets, built-in models): public/js/equip-data.js.
//
// A held item is an ordinary object with a `tool` field (and interact.type 'pickup'). While
// someone holds it, it stays in the world's entity list with state.held_by = <player name> and
// state.slot (0-3): hidden on every client, saved with the world, and back in that player's
// hotbar when they return. The assistant edits it like any object (update_entity).
//
// Messages, client -> server:
//   { t: 'equip', do: 'take', id }                 E on an item: into a free hotbar slot
//   { t: 'equip', do: 'drop', id }                 back into the world, at the player's feet
//   { t: 'equip', do: 'select', id | null }        the item in hand (null: hands free)
//   { t: 'use', item, mode: 'primary' | 'secondary', origin, dir,
//       hits: [{ p, n?, id? | pl? | k? }],         raycast / beam / spray / melee: what the client hit
//       launch: { n, v } }                         projectile: its number and start velocity
//   { t: 'use', item, mode, impact: { n, p, nrm?, hit?: { id | pl | k }, near?: [{ id, d }] } }
//   { t: 'use', item, reload: true }
//   pose fields: it (item in hand), ia (bit 1 aiming, bit 2 its light is on)
// Server -> client:
//   { t: 'fx', by, item, mode, o, d, hits, launch?, impact?, ev: [...] }   to everyone
//       ev: { k: 'explode', p, r, imp } | { k: 'dead', id, p, mode } | { k: 'warp', p }
//   { t: 'ammo', item, ammo, reserve, reload?, no? }                      to the holder
//   { t: 'hp', id, hp, max, by?, dead?, respawn?, p? }                     player health, to everyone
//   { t: 'inv', sel }                                                      "this is in your hand now"
//   { t: 'op', op: { kind: 'game', game } }                                world settings (pvp...)
//
// What the server checks before anything happens: the item is in that player's hands; the use
// rate against the action's rate; ammo and reloading; the origin is near the player's last pose
// and the direction near where they look; every hit lies within range and inside the spread (or
// the swing's arc) of that line; a target exists and is about where the hit is. Pushes
// (impulse) are done by the shooter's physics and reach the others through the 'body' relay.

import { zoneOf } from './zones.js';
import { inReach, stateChanges, applyChanges } from './interact.js';
import { PRESETS, PRESET_NAMES, HOLDS, ACTION_TYPES, EFFECTS, SOUNDS, SLOTS, PLAYER_HEALTH, BUILTIN, resolveTool, interval, ammoCost, presetFromName } from '../public/js/equip-data.js';
import { breakable } from '../public/js/destruct-data.js';

const FIRE = new Set(['raycast', 'beam', 'spray', 'melee', 'projectile']);
const STATEFUL = new Set(['door', 'switch', 'light', 'mover']);
const MAX_SPAWNED = 30;
const FALL_SECONDS = 6;
const DEFAULT_GAME = Object.freeze({ pvp: false, player_health: PLAYER_HEALTH, respawn_seconds: 3 });

// ---- schema (server/tools.js) ------------------------------------------------------------------

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const ref = { type: 'string', pattern: '^[a-z0-9_]{1,48}$' };

const effect = {
  type: 'object',
  additionalProperties: false,
  properties: {
    do: {
      type: 'string',
      enum: EFFECTS,
      description: 'damage: takes amount health from what was hit (objects and creatures with health; players only when pvp is on). heal: gives amount health back (who "self": the user, on every use). impulse: pushes loose things (pickups, cars) with strength amount (pistol 20, bat 70). explode: everything within radius takes up to amount damage and is pushed with impulse. paint: leaves a splat of color, radius meters wide. spawn: puts a copy of the object template there. teleport: moves the user to the point hit. trigger: uses the thing hit as if the player pressed E on it (opens doors, flips switches, fires "use" rules).',
    },
    amount: { type: 'number', minimum: 0, maximum: 10000, description: 'damage, heal, explode: health points (players have 100). impulse: push strength.' },
    radius: { type: 'number', minimum: 0.05, maximum: 60, description: 'explode: blast radius in meters. paint: splat size.' },
    impulse: { type: 'number', minimum: 0, maximum: 2000, description: 'explode: push strength at the center (120 throws crates around).' },
    color,
    template: { ...ref, description: 'spawn: id of the object to copy.' },
    who: { type: 'string', enum: ['target', 'self'], description: 'heal: target (default: what was hit) or self (the user).' },
  },
  required: ['do'],
};

const action = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: {
      type: 'string',
      enum: ACTION_TYPES,
      description: 'raycast: an instant shot along the aim (guns, lasers); count pellets inside spread. projectile: throws or fires a flying thing with speed, gravity, lifetime (grenades, arrows, rockets, snowballs); it acts where it lands, or after fuse seconds. melee: hits what is within range inside arc degrees in front (swords, bats). beam: a continuous ray while the button is held. spray: a continuous short cone while held (water, fire, foam). zoom: narrows the view by zoom while held. light: toggles a spotlight on the item. none: nothing.',
    },
    range: { type: 'number', minimum: 0.5, maximum: 1000, description: 'raycast, beam, spray, melee: reach in meters.' },
    spread: { type: 'number', minimum: 0, maximum: 30, description: 'raycast, spray: random spread in degrees (pistol 1.2, shotgun 6, sniper 0.1).' },
    count: { type: 'integer', minimum: 1, maximum: 16, description: 'raycast, spray: rays per use (shotgun pellets 8).' },
    rate: { type: 'number', minimum: 0.2, maximum: 30, description: 'Uses per second (pistol 4, rifle 9, sniper 0.8). The server enforces it.' },
    auto: { type: 'boolean', description: 'Keeps firing while the button is held (rifles, SMGs). Default false: one use per click. beam and spray are always held.' },
    ammo_per_use: { type: 'integer', minimum: 0, maximum: 50, description: 'Ammo one use takes, when the item has ammo. Default 1 (melee and beam 0).' },
    speed: { type: 'number', minimum: 1, maximum: 200, description: 'projectile: start speed m/s (thrown 17, arrow 46, rocket 42).' },
    gravity: { type: 'number', minimum: 0, maximum: 30, description: 'projectile: m/s² downward (9.8 real, 0 flies straight).' },
    lifetime: { type: 'number', minimum: 0.2, maximum: 20, description: 'projectile: seconds before it vanishes.' },
    bounce: { type: 'number', minimum: 0, maximum: 0.9, description: 'projectile with a fuse: how much speed it keeps when it bounces.' },
    fuse: { type: 'number', minimum: 0, maximum: 10, description: 'projectile: seconds until it goes off by itself (grenade 2.5); until then it bounces. 0 or omitted: it acts on its first hit.' },
    size: { type: 'number', minimum: 0.02, maximum: 2, description: 'projectile: its diameter in meters.' },
    color: { ...color, description: 'Tracer, beam, spray or projectile color.' },
    arc: { type: 'number', minimum: 10, maximum: 180, description: 'melee: width of the swing in degrees.' },
    zoom: { type: 'number', minimum: 1, maximum: 10, description: 'zoom: magnification (pistol 1.35, sniper 5).' },
    recoil: { type: 'number', minimum: 0, maximum: 20, description: 'Camera kick in degrees per use.' },
    sound: { type: 'string', enum: SOUNDS },
    light: {
      type: 'object',
      additionalProperties: false,
      description: 'light: the spotlight.',
      properties: { color, intensity: { type: 'number', minimum: 0, maximum: 2000 }, distance: { type: 'number', minimum: 1, maximum: 300 }, angle: { type: 'number', minimum: 5, maximum: 80 } },
    },
    on_hit: { type: 'array', items: effect, maxItems: 6, description: 'What happens to whatever it hits, in order. Combine freely.' },
  },
};

/** The `tool` field of an object. */
export const toolSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'Makes the object an item players hold and use (E takes it into the hotbar; left click = primary, right click = secondary, R reloads, X drops). Start from a preset and override single fields, or compose both actions yourself.',
  properties: {
    preset: { type: 'string', enum: PRESET_NAMES, description: 'A ready-made item to start from; every other field given here overrides it (actions merge field by field).' },
    hold: { type: 'string', enum: HOLDS, description: 'How it is held: pistol (one hand, pointing), rifle (two hands, stock at the shoulder), shoulder (on the shoulder, both hands: rocket launchers, bazookas), melee (swung; long ones with both hands), throw (one hand, thrown things), carry (just held). Default from the preset, else carry.' },
    primary: action,
    secondary: action,
    ammo: {
      type: 'object',
      additionalProperties: false,
      properties: {
        magazine: { type: 'integer', minimum: 1, maximum: 999, description: 'Uses per reload.' },
        reserve: { type: 'integer', minimum: -1, maximum: 9999, description: 'Spare ammo; -1 = endless.' },
        reload: { type: 'number', minimum: 0, maximum: 20, description: 'Seconds a reload takes.' },
      },
    },
    grip: { ...vec3, description: 'Where the hand holds it: a point in the model\'s own frame, meters at scale 1. Default: estimated from the model (handle at the bottom rear for guns, the thin end for swords and bats).' },
    aim_axis: { type: 'string', enum: ['+x', '-x', '+y', '-y', '+z', '-z'], description: 'The model axis its barrel or blade points along. Default: estimated. Set it when a model is held backwards or sideways.' },
    grip_rotation: { ...vec3, description: 'Extra turn in the hand, Euler degrees [x,y,z].' },
  },
};

/** Fields create_object gains (server/tools.js objectProps). */
export const equipObjectProps = {
  tool: toolSchema,
  health: { type: 'number', minimum: 1, maximum: 100000, description: 'Makes it damageable by held items: its health points (crate 40, barrel 60, door 150, animal 50-200; players have 100). The current value is state.hp.' },
  on_death: { type: 'string', enum: ['destroy', 'fall', 'respawn'], description: 'At 0 health. destroy: it bursts and is removed (default for things). fall: it falls over, then is removed (default for creatures and characters). respawn: it falls over and comes back with full health after respawn_seconds.' },
  respawn_seconds: { type: 'number', minimum: 1, maximum: 3600, description: 'on_death respawn: seconds until it is back. Default 10.' },
  revive: { type: 'object', description: 'Set by the game while it is down. Leave it alone.' },
};

/** Fields the object `state` gains. */
export const equipStateProps = {
  held_by: { type: 'string', maxLength: 24, description: 'Held item: the name of the player who has it in their hotbar (set by give_item and by the game). Remove it to put the item back into the world.' },
  slot: { type: 'integer', minimum: 0, maximum: SLOTS - 1, description: 'Held item: its hotbar slot. Set by the game.' },
  hp: { type: 'number', minimum: 0, maximum: 100000, description: 'Health left (objects with health). Set it to heal or hurt something yourself.' },
  down: { type: 'boolean', description: 'At 0 health and fallen over. Set by the game.' },
};

export const giveItemInput = {
  to: { type: 'string', maxLength: 24, description: '"speaker" (default), "everyone", or a player name.' },
  preset: { type: 'string', enum: PRESET_NAMES, description: 'What kind of item. Without asset or parts it also gets a built-in model, so this alone always works.' },
  name: { type: 'string', maxLength: 80 },
  id: { ...ref, description: 'Id for the new item (default: made up).' },
  item: { ...ref, description: 'Hand over this existing object instead of making a new one (any object: it becomes holdable).' },
  asset: { type: 'string', maxLength: 200, description: 'A model from find_assets for it (pass height too). Default: the built-in model of the preset.' },
  height: { type: 'number', minimum: 0.02, maximum: 5, description: 'Model height in meters, in the pose it lies in the library (a pistol 0.15, a rifle 0.25, a sword standing on its tip 1).' },
  parts: { type: 'array', maxItems: 80, items: { type: 'object' }, description: 'Or build its model from parts, as in create_object (the front is +Z; origin at the bottom).' },
  tool: toolSchema,
  hand: { type: 'boolean', description: 'Put it straight into their hand (default true). false: only into the hotbar.' },
};

export const setGameInput = {
  pvp: { type: 'boolean', description: 'Players can hurt each other. Default false.' },
  player_health: { type: 'number', minimum: 1, maximum: 10000, description: 'Health each player has. Default 100.' },
  respawn_seconds: { type: 'number', minimum: 0, maximum: 120, description: 'Seconds a player is out before coming back. Default 3.' },
};

// ---- the assistant's instructions --------------------------------------------------------------

export const EQUIP_PROMPT = `# Items players hold and use
"Give me a gun / a sword / a flashlight" = give_item: it makes the item and puts it into the speaker's hand ("to": "everyone" hands one to each player). preset alone always works (${PRESET_NAMES.join(', ')}): the item gets a built-in model. For a better-looking one, find_assets first ("pistol", "rifle", "sword", "baseball bat"; the vetted props have swords, a mace, a shield and a baseball bat) and pass asset and height with the preset. Items lying in the world are ordinary objects with a tool field (create_object with tool; players press E to take them): use those for pickups scattered around a level.
Players: E takes an item, 1-4 choose a hotbar slot, left click uses it (primary), right click is the secondary (aim or zoom on guns), R reloads, X drops it, Z puts it away. Others see it in the player's hand.
An item is composed, never hard-coded. tool = { preset?, hold, primary, secondary, ammo }. An action has a type (raycast, projectile, melee, beam, spray, zoom, light) with its numbers (range, spread, count, rate, auto, speed, gravity, fuse, bounce, recoil, sound, color) and on_hit: a list of effects (damage, heal, impulse, explode, paint, spawn, teleport, trigger). Start from the nearest preset and override fields, or write both actions out. Worked examples:
- Pistol: {"preset":"pistol"}. A faster, weaker one: {"preset":"pistol","primary":{"rate":8,"on_hit":[{"do":"damage","amount":12}]}}.
- Shotgun: {"hold":"rifle","primary":{"type":"raycast","count":8,"spread":6,"range":45,"rate":1.2,"recoil":6,"sound":"shotgun","on_hit":[{"do":"damage","amount":12},{"do":"impulse","amount":10}]},"ammo":{"magazine":6,"reserve":36,"reload":2.2}}.
- Grenade: {"hold":"throw","primary":{"type":"projectile","speed":17,"gravity":9.8,"bounce":0.4,"fuse":2.5,"on_hit":[{"do":"explode","radius":5.5,"amount":80,"impulse":120}]},"ammo":{"magazine":1,"reserve":5,"reload":0.6}}.
- Sword: {"hold":"melee","primary":{"type":"melee","range":2.6,"arc":80,"rate":1.8,"on_hit":[{"do":"damage","amount":35},{"do":"impulse","amount":25}]}}.
- Paint gun: {"hold":"pistol","primary":{"type":"projectile","speed":32,"gravity":6,"rate":6,"auto":true,"color":"#ff3da5","on_hit":[{"do":"paint","color":"#ff3da5","radius":0.35}]}}.
- Gravity gun (pushes, never hurts): {"hold":"rifle","primary":{"type":"beam","range":40,"color":"#7fefff","on_hit":[{"do":"impulse","amount":40}]},"secondary":{"type":"raycast","range":40,"rate":1,"sound":"magic","on_hit":[{"do":"impulse","amount":300}]}}.
- Healing wand: {"hold":"pistol","primary":{"type":"beam","range":25,"color":"#7dff9a","sound":"magic","on_hit":[{"do":"heal","amount":4}]},"secondary":{"type":"none"}}. A medkit heals its user: on_hit [{"do":"heal","who":"self","amount":50}].
- A remote control: on_hit [{"do":"trigger"}] opens the door or flips the switch it is pointed at. A portal gun: on_hit [{"do":"teleport"}]. An egg launcher: a projectile with on_hit [{"do":"spawn","template":"<id of an object>"}].
To change an item someone holds ("make my gun full auto", "bigger explosions"), update_entity on it with set {"tool": {...}} (the whole tool object). A model held backwards or sideways: set tool.aim_axis (and grip).
# Health and damage
- Things break only when they have health: give targets, crates, barrels, enemies and animals health (create_object or update_entity) when the speaker wants to shoot, smash or fight them. on_death: destroy (things), fall (creatures: they fall over and are removed) or respawn (back after respawn_seconds). "Make the zombies killable" = update_entity each with {"health": 60}. state.hp is the health left.
- Players have 100 health; a player at 0 is out for a few seconds and comes back at their respawn point. Players cannot hurt each other until pvp is on: "let's fight each other", "deathmatch", "friendly fire on" = set_game {"pvp": true}; "stop the fighting" = {"pvp": false}. Tell them when you switch it.
- The city's own pedestrians and traffic cannot be hurt; shots stop at them.`;

// ---- helpers -----------------------------------------------------------------------------------

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const vec = (v, max = 1e5) => (Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n) && Math.abs(n) < max) ? v : null);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v) => {
  const l = v && len(v);
  return l > 1e-6 ? v.map((n) => n / l) : null;
};
const lookOf = (p) => [-Math.sin(p.yaw) * Math.cos(p.pitch), Math.sin(p.pitch), -Math.cos(p.yaw) * Math.cos(p.pitch)];
const feetOf = (p) => (p.mode && p.mode !== 'fly' && p.f ? p.f : [p.p[0], p.p[1] - 1.65, p.p[2]]);
const alive = (e) => !!e.character || (e.behavior && e.behavior.type !== 'none') || (e.tags ?? []).some((t) => /animal|person|creature|character|people|human/.test(t));
const moving = (e) => (e.behavior && e.behavior.type !== 'none') || e.interact?.type === 'pickup' || e.interact?.type === 'vehicle' || e.interact?.type === 'mount' || e.interact?.type === 'mover';

/** Rough radius of an object around its position (meters). */
function extentOf(e) {
  const s = e.scale ?? 1;
  if (e.parts?.length) return Math.max(...e.parts.map((p) => Math.hypot(...p.position) + Math.max(...p.size) / 2)) * s;
  return Math.min(40, (e.height ?? 3) * s);
}

function groundY(world, x, z) {
  try {
    return zoneOf(world, x, z).y ?? 0;
  } catch {
    return 0;
  }
}

/** World position of an object's origin (position y is above the ground when it snaps). */
function worldPos(world, e) {
  const [x, y, z] = e.position;
  return [x, (e.snap_to_ground ?? true) ? groundY(world, x, z) + y : y, z];
}

export const gameOf = (world) => ({ ...DEFAULT_GAME, ...(world.game ?? {}) });

/** For the world summary (world.js): what the assistant should know about an object. */
export function equipNote(e) {
  const out = [];
  if (e.tool) out.push(`held item${e.tool.preset ? ` (${e.tool.preset})` : ''}${e.state?.held_by ? ` in ${e.state.held_by}'s hotbar` : ' lying in the world'}`);
  if (e.health) out.push(`health ${e.state?.hp ?? e.health}/${e.health}${e.state?.down ? ' (down)' : ''}`);
  return out.join(', ');
}

/** One sentence about an object's tool and health for tool results. */
export function describeEquip(e, auto = false) {
  const cfg = resolveTool(e);
  const out = [];
  if (cfg) {
    const act = (a) => (a.type === 'none' ? null : `${a.type}${a.on_hit?.length ? ` (${a.on_hit.map((x) => x.do).join(', ')})` : ''}`);
    const parts = [act(cfg.primary) && `left click ${act(cfg.primary)}`, act(cfg.secondary) && `right click ${act(cfg.secondary)}`].filter(Boolean);
    out.push(`${auto ? 'Made it a held item automatically' : 'Held item'}${cfg.preset ? ` (${cfg.preset})` : ''}: players press E to take it${parts.length ? `; ${parts.join(', ')}` : ''}${cfg.ammo ? `; ${cfg.ammo.magazine} per magazine` : ''}.${auto ? ' Pass tool {} with interact {"type":"none"} if it is only decoration.' : ''}`);
  }
  if (e.health) out.push(`It has ${e.health} health (${e.on_death ?? (alive(e) ? 'fall' : 'destroy')} at 0).`);
  return out.join(' ');
}

/**
 * A fitting tool for a newly placed small object, from its name ("pistol", "katana", "AK-47"):
 * { preset } or null. Used by create_object when no tool was given.
 */
export function autoTool(input, info = null) {
  if (input.tool || input.character || (input.behavior && input.behavior.type !== 'none')) return null;
  if (input.interact && input.interact.type !== 'pickup') return null;
  if ((info?.tags ?? []).some((t) => /animal|creature|building|vehicle/i.test(t))) return null;
  const size = input.height ? input.height * (input.scale ?? 1) : null;
  if (size !== null && size > 2.2) return null;
  const preset = presetFromName([input.name, info?.name].filter(Boolean).join(' '));
  return preset ? { preset } : null;
}

// ---- tools: give_item, set_game ----------------------------------------------------------------

function freeSlot(world, name) {
  const used = new Set([...world.entities.values()].filter((e) => e.state?.held_by === name).map((e) => e.state.slot));
  for (let i = 0; i < SLOTS; i++) if (!used.has(i)) return i;
  return -1;
}

/** give_item: makes (or takes) an item and puts it into players' hands. Returns the result text. */
export async function giveItem(session, input, player, runTool) {
  const world = session.world;
  const to = (input.to ?? 'speaker').toLowerCase();
  const all = [...session.players.values()];
  const targets = to === 'everyone' ? all : to === 'speaker' || to === 'me' ? (player ? [player] : all.slice(0, 1)) : all.filter((p) => p.name.toLowerCase() === to);
  if (!targets.length) return { error: to === 'everyone' || to === 'speaker' ? 'Nobody is in the world to give it to.' : `No player called ${input.to} is here. Players: ${all.map((p) => p.name).join(', ') || 'none'}.` };
  if (input.item && targets.length > 1) return { error: 'One existing object can go to one player only. Leave item out to make one for each.' };
  const given = [];
  const notes = [];
  for (const q of targets.slice(0, 16)) {
    const slot = freeSlot(world, q.name);
    const held = slot >= 0 ? { held_by: q.name, slot } : null;
    if (!held) notes.push(`${q.name}'s hotbar is full, so it lies at their feet (E takes it once a slot is free; X drops one).`);
    const feet = feetOf(q);
    let id;
    let r;
    if (input.item) {
      const e = world.entities.get(input.item);
      if (e?.kind !== 'object') return { error: `No object with id ${input.item}.` };
      if (e.state?.held_by && held) await Promise.resolve(); // it changes hands
      id = e.id;
      const tool = { ...(e.tool ?? {}), ...(input.tool ?? {}), ...(input.preset ? { preset: input.preset } : {}) };
      const { held_by: _h, slot: _s, ...rest } = e.state ?? {};
      r = await runTool(session, 'update_entity', { id, set: { interact: { type: 'pickup', ...(e.interact?.type === 'pickup' && e.interact.mass ? { mass: e.interact.mass } : {}) }, tool, state: { ...rest, ...(held ?? {}) }, ...(held ? {} : { position: [r2(feet[0]), e.snap_to_ground === false ? r2(feet[1] + 0.05) : 0.05, r2(feet[2])] }) } }, player);
    } else {
      const preset = input.preset ?? input.tool?.preset ?? (input.tool?.primary?.type ? null : presetFromName(input.name)) ?? null; // a composed item is not a preset by its name
      const builtin = !input.asset && !input.parts?.length ? BUILTIN[preset] ?? (input.tool?.hold === 'melee' ? BUILTIN.sword : input.tool?.hold === 'rifle' ? BUILTIN.rifle : input.tool?.hold === 'shoulder' ? BUILTIN.rocket_launcher : input.tool?.hold === 'throw' ? BUILTIN.snowball : BUILTIN.pistol) : null;
      const tool = { ...(preset ? { preset } : {}), ...(input.tool ?? {}) };
      if (builtin) {
        tool.grip ??= builtin.grip;
        tool.aim_axis ??= builtin.aim_axis;
      }
      const base = input.id ?? `${preset ?? 'item'}_${q.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'player'}`.slice(0, 40);
      id = base;
      if (targets.length > 1 && input.id) id = `${base}_${given.length + 1}`.slice(0, 48);
      for (let n = 2; world.entities.has(id) && !(input.id && targets.length === 1); n++) id = `${base}_${n}`.slice(0, 48);
      r = await runTool(session, 'create_object', {
        id,
        name: input.name ?? (preset ? preset.replace(/_/g, ' ') : 'item'),
        ...(builtin ? { parts: builtin.parts } : input.asset ? { asset: input.asset, ...(input.height ? { height: input.height } : {}) } : { parts: input.parts }),
        position: [r2(feet[0]), r2(feet[1] + 0.05), r2(feet[2])],
        snap_to_ground: false,
        interact: { type: 'pickup' },
        tool,
        ...(held ? { state: held } : {}),
      }, player);
    }
    if (r.is_error) return { error: r.content };
    if (held && input.hand !== false) {
      q.it = id;
      q.send?.({ t: 'inv', sel: id });
      session.posesDirty = true;
    }
    given.push(`${id} to ${q.name}`);
  }
  const e = world.entities.get(given.at(-1).split(' ')[0]);
  return { content: `ok: gave ${given.join('; ')}. ${describeEquip(e)}${notes.length ? ` ${notes.join(' ')}` : ''} They use it with left and right click, R reloads, X drops it, 1-4 switch items.` };
}

/** set_game: world settings for fighting. */
export function setGame(session, input) {
  const game = { ...(session.world.game ?? {}), ...input };
  session.applyOp({ kind: 'game', game });
  const g = gameOf(session.world);
  for (const p of session.players.values()) if ((p.hp ?? g.player_health) > g.player_health) p.hp = g.player_health;
  return `ok. Players ${g.pvp ? 'can' : 'cannot'} hurt each other (pvp ${g.pvp ? 'on' : 'off'}); each has ${g.player_health} health and is back ${g.respawn_seconds} s after going down.`;
}

// ---- the running game --------------------------------------------------------------------------

export class Equip {
  constructor(session) {
    this.session = session;
    this.rt = new Map(); // item id -> { key, ammo, reserve, last: { primary, secondary }, reloadUntil, proj: Map(n -> { at, o }) }
    this.ev = null; // events of the use being handled
    this.spawnSeq = 0;
    this.timers = new Set();
    // Things that were down when the server stopped get their timers back.
    for (const e of session.world.entities.values()) if (e.revive) this.#schedule(e.id, e.revive.at);
  }

  get world() {
    return this.session.world;
  }

  /** Pose fields other players get about what someone holds. */
  static pose(p) {
    return p.it ? { it: p.it, ...(p.ia ? { ia: p.ia } : {}) } : {};
  }

  onPose(player, msg) {
    player.ia = Number.isInteger(msg.ia) ? msg.ia & 7 : 0;
    if (player.it) {
      const e = this.world.entities.get(player.it);
      if (e?.state?.held_by !== player.name) player.it = null;
    }
  }

  onJoin(player) {
    const g = gameOf(this.world);
    player.hp = g.player_health;
    player.dead = false;
    player.it = null;
    player.send?.({ t: 'hp', id: player.id, hp: player.hp, max: g.player_health });
  }

  handle(player, msg) {
    if (msg.t === 'equip') {
      if (!this.#limit(player, 'equips', 8)) return;
      if (msg.do === 'take') return this.#take(player, msg.id);
      if (msg.do === 'drop') return this.#drop(player, msg.id);
      if (msg.do === 'select') return this.#select(player, msg.id);
      return;
    }
    if (msg.t === 'use') {
      if (!this.#limit(player, 'useMsgs', 70)) return;
      const ev = (this.ev = []);
      try {
        const run = () => this.#use(player, msg);
        if (this.session.rules) this.session.rules.as(player, run);
        else run();
      } finally {
        this.ev = null;
      }
      if (ev.length && !ev.sent) this.session.broadcast({ t: 'fx', by: player.id, ev });
    }
  }

  #limit(player, key, perSecond) {
    const now = Date.now();
    const list = (player[key] = (player[key] ?? []).filter((t) => now - t < 1000));
    if (list.length >= perSecond) return false;
    list.push(now);
    return true;
  }

  #tell(player, text) {
    player.send?.({ t: 'log', entry: { role: 'system', text, at: Date.now() } });
  }

  // ---- hotbar ----------------------------------------------------------------------------

  #mine(player, id) {
    const e = typeof id === 'string' ? this.world.entities.get(id) : null;
    return e?.kind === 'object' && e.state?.held_by === player.name ? e : null;
  }

  #take(player, id) {
    const world = this.world;
    const e = typeof id === 'string' ? world.entities.get(id) : null;
    if (e?.kind !== 'object' || e.template || e.state?.gone || e.state?.held_by || !e.tool) return;
    if (!inReach(world, e, player, 3)) return this.#tell(player, 'That is too far away to take.');
    const slot = freeSlot(world, player.name);
    if (slot < 0) return this.#tell(player, 'Your hotbar is full. Press X to drop the item in your hand first.');
    this.session.applyOp({ kind: 'upsert', entity: { ...e, state: { ...(e.state ?? {}), held_by: player.name, slot } } });
    player.it = e.id;
    player.send?.({ t: 'inv', sel: e.id });
    this.session.posesDirty = true;
  }

  #drop(player, id) {
    const e = this.#mine(player, id);
    if (!e) return;
    const { held_by: _h, slot: _s, ...rest } = e.state;
    const feet = feetOf(player);
    const x = feet[0] - Math.sin(player.yaw) * 0.9, z = feet[2] - Math.cos(player.yaw) * 0.9;
    const snap = e.snap_to_ground ?? true;
    const y = snap ? Math.max(0, feet[1] - groundY(this.world, x, z)) + 0.05 : feet[1] + 0.05;
    const entity = { ...e, position: [r2(x), r2(y), r2(z)], rotation_y: Math.round((((player.yaw * 180) / Math.PI + 180) % 360 + 360) % 360), state: rest };
    delete entity.rotation;
    if (!Object.keys(rest).length) delete entity.state;
    if (player.it === e.id) player.it = null;
    this.session.applyOp({ kind: 'upsert', entity });
    this.session.posesDirty = true;
  }

  #select(player, id) {
    player.it = id === null || id === undefined ? null : this.#mine(player, id)?.id ?? null;
    this.session.posesDirty = true;
  }

  // ---- using ---------------------------------------------------------------------------------

  #runtime(e, cfg) {
    const key = JSON.stringify(e.tool);
    let rt = this.rt.get(e.id);
    if (!rt || rt.key !== key) {
      rt = { key, ammo: cfg.ammo?.magazine ?? 0, reserve: cfg.ammo?.reserve ?? -1, last: {}, reloadUntil: 0, proj: new Map() };
      this.rt.set(e.id, rt);
      if (this.rt.size > 2000) this.rt.delete(this.rt.keys().next().value);
    }
    return rt;
  }

  #ammo(player, e, cfg, rt, extra = {}) {
    if (cfg.ammo || extra.no) player.send?.({ t: 'ammo', item: e.id, ammo: rt.ammo, reserve: rt.reserve, ...extra });
  }

  #finishReload(cfg, rt) {
    rt.reloadUntil = 0;
    const want = cfg.ammo.magazine - rt.ammo;
    const take = rt.reserve < 0 ? want : Math.min(want, rt.reserve);
    rt.ammo += take;
    if (rt.reserve >= 0) rt.reserve -= take;
  }

  #use(player, msg) {
    if (player.dead) return;
    const e = this.#mine(player, msg.item);
    const cfg = e && resolveTool(e);
    if (!cfg) return;
    const rt = this.#runtime(e, cfg);
    const now = Date.now();
    if (rt.reloadUntil && now >= rt.reloadUntil) this.#finishReload(cfg, rt);
    if (msg.reload) {
      if (!cfg.ammo || rt.reloadUntil || rt.ammo >= cfg.ammo.magazine || rt.reserve === 0) return this.#ammo(player, e, cfg, rt);
      rt.reloadUntil = now + cfg.ammo.reload * 1000;
      const t = setTimeout(() => {
        this.timers.delete(t);
        if (rt.reloadUntil && this.rt.get(e.id) === rt) {
          this.#finishReload(cfg, rt);
          this.#ammo(player, e, cfg, rt);
        }
      }, cfg.ammo.reload * 1000 + 20);
      t.unref?.();
      this.timers.add(t);
      return this.#ammo(player, e, cfg, rt, { reload: cfg.ammo.reload });
    }
    if (player.v) return; // driving or riding: no item use
    const mode = msg.mode === 'secondary' ? 'secondary' : 'primary';
    const a = cfg[mode];
    if (!FIRE.has(a.type)) return;
    if (msg.impact) return this.#impact(player, e, cfg, a, rt, msg.impact, mode, now);

    const no = (why) => this.#ammo(player, e, cfg, rt, { no: why });
    if (now - (rt.last[mode] ?? 0) < interval(a) * 1000 * 0.8 - 25) return no('rate');
    if (rt.reloadUntil) return no('reloading');
    const cost = ammoCost(cfg, a);
    if (cost && rt.ammo < cost) return no('empty');
    const o = vec(msg.origin), d = unit(vec(msg.dir, 2));
    if (!o || !d) return;
    if (len(sub(o, player.p)) > 6) return no('origin');
    if (dot(d, lookOf(player)) < 0.45) return no('aim');
    rt.last[mode] = now;
    rt.ammo -= cost;

    const out = { t: 'fx', by: player.id, item: e.id, mode, o: o.map(r2), d: d.map((n) => Math.round(n * 1000) / 1000), hits: [] };
    if (a.type === 'projectile') {
      const v = vec(msg.launch?.v, 400);
      const n = msg.launch?.n;
      if (!v || !Number.isInteger(n) || len(v) > (a.speed ?? 25) * 1.2 + 1) return no('launch');
      rt.proj.set(n, { at: now, o });
      if (rt.proj.size > 60) rt.proj.delete(rt.proj.keys().next().value);
      out.launch = { n, v: v.map(r2) };
    } else {
      const melee = a.type === 'melee';
      const cone = ((melee ? (a.arc ?? 80) / 2 + 20 : (a.spread ?? 0) + 5) * Math.PI) / 180;
      const max = melee ? 6 : a.count ?? 1;
      for (const h of Array.isArray(msg.hits) ? msg.hits.slice(0, max) : []) {
        const p = vec(h?.p);
        if (!p) continue;
        const to = sub(p, o);
        const dist = len(to);
        if (dist > (a.range ?? 100) * 1.05 + 1.5) continue;
        if (dist > 0.8 && Math.acos(Math.min(1, Math.max(-1, dot(to, d) / dist))) > cone) continue;
        const hit = this.#target(player, h, p);
        if (!hit) continue;
        const n = unit(vec(h.n, 2));
        out.hits.push({ p: p.map(r2), ...(n ? { n: n.map(r2) } : {}), ...(hit.e ? { id: hit.e.id } : hit.q ? { pl: hit.q.id } : hit.k ? { k: hit.k } : {}) });
        this.#effects(player, a, hit, p, null, a.type === 'melee' ? 'melee' : 'shot', unit(sub(p, o)) ?? d);
      }
    }
    this.#selfEffects(player, a);
    out.ev = this.ev;
    this.ev.sent = true;
    this.session.broadcast(out);
    this.#ammo(player, e, cfg, rt);
  }

  /** A projectile of this player landed or went off. */
  #impact(player, e, cfg, a, rt, im, mode, now) {
    if (a.type !== 'projectile' || !im || typeof im !== 'object') return;
    const pr = rt.proj.get(im.n);
    const p = vec(im.p);
    if (!pr || !p) return;
    rt.proj.delete(im.n);
    const age = (now - pr.at) / 1000;
    if (age > (a.lifetime ?? 5) + 2 || len(sub(p, pr.o)) > (a.speed ?? 25) * (age + 0.3) * 1.3 + 6) return;
    const hit = this.#target(player, im.hit ?? {}, p) ?? { k: 'world' };
    const near = Array.isArray(im.near) ? im.near.slice(0, 24).filter((x) => typeof x?.id === 'string' && Number.isFinite(x.d)) : [];
    this.#effects(player, a, hit, p, near, 'shot', unit(sub(p, pr.o)));
    const n = unit(vec(im.nrm, 2));
    this.ev.sent = true;
    this.session.broadcast({ t: 'fx', by: player.id, item: e.id, mode, impact: { n: im.n, p: p.map(r2), ...(n ? { nrm: n.map(r2) } : {}) }, hits: [{ p: p.map(r2), ...(n ? { n: n.map(r2) } : {}), ...(hit.e ? { id: hit.e.id } : hit.q ? { pl: hit.q.id } : { k: hit.k ?? 'world' }) }], ev: this.ev });
  }

  /** What a reported hit is: { e } an object, { q } a player, { k } the world; null when it cannot be. */
  #target(player, h, p) {
    const world = this.world;
    if (typeof h.id === 'string') {
      const e = world.entities.get(h.id);
      if (!e) return null;
      if (e.kind !== 'object') return { k: e.kind }; // terrain, a city building
      if (e.template || e.state?.gone || e.state?.held_by) return null;
      // Things that move by themselves or get pushed are where their client last saw them.
      if (!moving(e) && len(sub(p, worldPos(world, e))) > extentOf(e) * 1.5 + 4) return null;
      if (moving(e) && e.interact?.type === 'pickup' && len(sub(p, worldPos(world, e))) > 150) return null;
      return { e };
    }
    if (typeof h.pl === 'string') {
      const q = this.session.players.get(h.pl);
      if (!q || q === player) return null;
      if (len(sub(p, q.p)) > 4) return null;
      return { q };
    }
    // A thing of another kind (a city's building or street prop, the terrain): its entity and part,
    // for destruction (docs/destruction.md); the kind's handler checks the part and the point.
    if (typeof h.e === 'string') {
      const x = world.entities.get(h.e);
      if (x && x.kind !== 'object') return { k: typeof h.k === 'string' ? h.k.slice(0, 12) : x.kind, x, part: typeof h.part === 'string' && h.part.length <= 64 ? h.part : null };
    }
    return { k: typeof h.k === 'string' ? h.k.slice(0, 12) : 'world' };
  }

  #effects(player, a, hit, p, near, src = 'shot', dir = null) {
    for (const fx of a.on_hit ?? []) {
      const amount = fx.amount ?? 0;
      switch (fx.do) {
        case 'damage':
          if (hit.e) {
            const e = this.world.entities.get(hit.e.id);
            if (!this.#breaks(player, e, null, p, amount, src, dir)) this.#damage(e, amount, player, p);
          } else if (hit.x) this.#breaks(player, hit.x, hit.part, p, amount, src, dir);
          else if (hit.q) this.#hurt(hit.q, amount, player);
          break;
        case 'heal':
          if (fx.who === 'self') break; // on every use (see #selfEffects)
          if (hit.e) this.#damage(this.world.entities.get(hit.e.id), -amount, player, p);
          else if (hit.q) this.#hurt(hit.q, -amount, player);
          break;
        case 'explode':
          this.#explode(player, p, fx, near ?? []);
          break;
        case 'spawn':
          this.#spawn(fx.template, p);
          break;
        case 'teleport':
          player.send?.({ t: 'fx', by: player.id, ev: [{ k: 'warp', p: p.map(r2) }] });
          break;
        case 'trigger':
          if (hit.e) this.#trigger(player, this.world.entities.get(hit.e.id));
          break;
        // impulse: the shooter's physics pushes it (public/js/equip.js); paint: drawn by every client.
      }
    }
  }

  #selfEffects(player, a) {
    for (const fx of a.on_hit ?? []) if (fx.do === 'heal' && fx.who === 'self') this.#hurt(player, -(fx.amount ?? 0), player);
  }

  /**
   * Damage to something that breaks (destruction.js): placed objects that are no creature, and things
   * of other kinds (part: a building, a street prop). False when it is not for destruction (it is
   * off, or the object is alive): then health works as before.
   */
  #breaks(player, e, part, p, amount, src, dir) {
    const D = this.session.destruction;
    if (!D?.on || !e || (e.kind === 'object' && !breakable(e))) return false;
    if (amount > 0) D.hit({ id: e.id, part, p, d: dir ?? [0, -1, 0], w: amount, src }, player);
    return true;
  }

  #explode(player, p, fx, near) {
    const r = Math.min(60, Math.max(0.5, fx.radius ?? 4));
    this.ev.push({ k: 'explode', p: p.map(r2), r, imp: fx.impulse ?? 0 });
    const amount = fx.amount ?? 0;
    if (!(amount > 0)) return;
    const world = this.world;
    const seen = new Map(near.map((x) => [x.id, x.d]));
    // Breakable things (destruction.js): objects that are no creature, buildings, the ground...
    const D = this.session.destruction;
    if (D?.on) D.blast({ p, r, w: amount, src: 'item', near: seen }, player);
    for (const e of [...world.entities.values()]) {
      if (e.kind !== 'object' || !e.health || e.state?.down || e.state?.held_by || e.template || e.state?.gone) continue;
      if (D?.on && breakable(e)) continue; // broken by destruction (above)
      let d;
      if (moving(e)) {
        if (!seen.has(e.id)) continue; // only its client knows where it is
        d = Math.max(0, seen.get(e.id));
      } else d = Math.max(0, len(sub(p, worldPos(world, e))) - extentOf(e) * 0.5);
      if (d < r) this.#damage(e, amount * Math.max(0.2, 1 - d / r), player, p);
    }
    for (const q of this.session.players.values()) {
      const d = len(sub(p, [q.p[0], q.p[1] - 0.8, q.p[2]]));
      if (d < r) this.#hurt(q, amount * Math.max(0.2, 1 - d / r), player);
    }
  }

  /** The thing hit is used as if the player pressed E on it. */
  #trigger(player, e) {
    if (e?.kind !== 'object') return;
    const type = e.interact?.type;
    if (STATEFUL.has(type)) applyChanges(this.session, stateChanges(this.world, e, type === 'mover' ? 'use' : 'toggle', [r1(player.p[0]), r1(player.p[2])]));
    this.session.rules?.onUse(player, e);
  }

  #spawn(templateId, p) {
    const world = this.world;
    const t = world.entities.get(templateId);
    if (t?.kind !== 'object') return;
    const mine = [...world.entities.values()].filter((e) => e.spawned);
    if (mine.length >= MAX_SPAWNED) this.session.applyOp({ kind: 'remove', ids: [mine[0].id] });
    const copy = structuredClone(t);
    delete copy.template;
    delete copy.revive;
    if (copy.state) {
      const { held_by: _h, slot: _s, down: _d, hp: _hp, gone: _g, ...rest } = copy.state;
      copy.state = rest;
      if (!Object.keys(rest).length) delete copy.state;
    }
    let id;
    do id = `${templateId.slice(0, 36)}_s${++this.spawnSeq}`;
    while (world.entities.has(id));
    const snap = copy.snap_to_ground ?? true;
    const entity = { ...copy, id, position: [r2(p[0]), snap ? r2(Math.max(0, p[1] - groundY(world, p[0], p[2]))) : r2(p[1]), r2(p[2])], spawned: true };
    if (entity.behavior && entity.behavior.type !== 'none') entity.t0 = Date.now();
    this.session.applyOp({ kind: 'upsert', entity });
  }

  // ---- health --------------------------------------------------------------------------------

  /** Takes health from an object (negative amount heals). */
  #damage(e, amount, by, at) {
    if (!e || !e.health || e.state?.down || !amount) return;
    const cur = e.state?.hp ?? e.health;
    const hp = Math.min(e.health, Math.max(0, r1(cur - amount)));
    if (hp === cur) return;
    if (hp > 0) return this.session.applyOp({ kind: 'upsert', entity: { ...e, state: { ...(e.state ?? {}), hp } } });
    this.#kill(e, at);
  }

  #kill(e, at) {
    const mode = e.on_death ?? (alive(e) ? 'fall' : 'destroy');
    (this.ev ?? []).push({ k: 'dead', id: e.id, p: (at ?? worldPos(this.world, e)).map(r2), mode });
    if (mode === 'destroy') {
      this.rt.delete(e.id);
      return this.session.applyOp({ kind: 'remove', ids: [e.id] });
    }
    const walks = e.behavior && e.behavior.type !== 'none';
    const until = Date.now() + (mode === 'respawn' ? e.respawn_seconds ?? 10 : FALL_SECONDS) * 1000;
    const entity = { ...e, state: { ...(e.state ?? {}), hp: 0, down: true }, revive: { mode, at: until, position: e.position, ...(walks ? { behavior: e.behavior } : {}) } };
    if (walks) {
      // It stops where it was shot (its route is computed from a clock; the hit says where it was).
      entity.behavior = { type: 'none' };
      if (at) entity.position = [r2(at[0]), e.position[1], r2(at[2])];
    }
    this.session.applyOp({ kind: 'upsert', entity });
    this.#schedule(e.id, until);
  }

  #schedule(id, at) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.#wake(id);
    }, Math.max(0, at - Date.now()));
    t.unref?.();
    this.timers.add(t);
  }

  #wake(id) {
    const e = this.world.entities.get(id);
    if (!e?.revive) return;
    if (Date.now() < e.revive.at - 50) return; // downed again since: its own timer follows
    if (e.revive.mode !== 'respawn') return this.session.applyOp({ kind: 'remove', ids: [id] });
    const { revive, ...rest } = e;
    const { hp: _hp, down: _d, ...state } = e.state ?? {};
    const entity = { ...rest, position: revive.position ?? e.position, state };
    if (!Object.keys(state).length) delete entity.state;
    if (revive.behavior) {
      entity.behavior = revive.behavior;
      entity.t0 = Date.now();
    }
    this.session.applyOp({ kind: 'upsert', entity });
  }

  /** Takes health from a player (negative amount heals). Hurting needs pvp. */
  #hurt(q, amount, by) {
    const g = gameOf(this.world);
    if (q.dead || !amount) return;
    if (amount > 0 && !g.pvp) return;
    const cur = q.hp ?? g.player_health;
    const hp = Math.min(g.player_health, Math.max(0, r1(cur - amount)));
    if (hp === cur) return;
    q.hp = hp;
    if (hp > 0) return this.session.broadcast({ t: 'hp', id: q.id, hp, max: g.player_health, ...(by && amount > 0 ? { by: by.id } : {}) });
    q.dead = true;
    this.session.broadcast({ t: 'hp', id: q.id, hp: 0, max: g.player_health, dead: g.respawn_seconds, ...(by ? { by: by.id } : {}) });
    this.session.system(by && by !== q ? `${by.name} took out ${q.name}.` : `${q.name} is down.`);
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.session.players.has(q.id)) return;
      q.dead = false;
      q.hp = gameOf(this.world).player_health;
      this.session.broadcast({ t: 'hp', id: q.id, hp: q.hp, max: q.hp, respawn: 1, p: q.checkpoint ?? null });
    }, g.respawn_seconds * 1000);
    t.unref?.();
    this.timers.add(t);
  }
}
