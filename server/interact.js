// Interactions, server half: what happens when a player presses E on a door, switch or light,
// the automatic defaults for newly placed objects, and the sentence tool results add.
// The client half is public/js/interact.js; the entity fields are documented in
// public/js/interact-api.js and the create_object schema (server/tools.js).
//
// Message (client -> server): { t: 'interact', id, action }
//   action: 'toggle' (default) | 'open' | 'close' | 'on' | 'off' | 'next' | 'prev'
// Movers (interact.type 'mover') are the general moving part: stops along a motion (state.pos)
// or a loop (state.on, state.at). Rules (server/rules.js) use stateChanges / applyChanges too.
// The change goes through session.applyOp like every other edit, so it is saved and broadcast
// (an upsert of the entity with a new `state`).

import { zoneOf } from './zones.js';
import { catalog } from './curated.js';
import { PRESETS, describeControl, controlKind } from '../public/js/control-spec.js';

const RATE = 6; // uses per second per player
const REACH = 6; // meters from the player's eye to the edge of the object (poses arrive at ~12 Hz)
const ACTIONS = new Set(['toggle', 'use', 'open', 'close', 'on', 'off', 'next', 'prev']);
const STATEFUL = new Set(['door', 'switch', 'light', 'mover']);

const isOpen = (e) => e.state?.open ?? false;
const isOn = (e) => e.state?.on ?? e.interact?.on ?? e.interact?.type !== 'switch';
const r1 = (n) => Math.round(n * 10) / 10;

// ---- movers (the general moving part; a door is the preset of it) ---------------------------

/** A mover's stops along its travel: fractions 0..1, at least two. */
export const moverStops = (e) => (e.interact?.stops?.length >= 2 ? e.interact.stops : [0, 1]);
/** The stop a mover is at (or going to). */
export const moverPos = (e) => Math.min(moverStops(e).length - 1, Math.max(0, e.state?.pos ?? (e.state?.open ? moverStops(e).length - 1 : 0)));
const looping = (e) => !!e.interact?.loop && e.interact.loop !== 'none';
/** A looping mover is running (default: yes, unless interact.on is false). */
const moverOn = (e) => e.state?.on ?? e.interact?.on ?? true;

/** What rules and change checks compare: the parts of `state` that mean something. */
export const stateKey = (e) => {
  const s = e.state ?? {};
  return `${s.open ?? ''}|${s.on ?? ''}|${s.pos ?? ''}|${s.gone ? 1 : ''}`;
};

/**
 * The state one object gets from an action: 'toggle' | 'use' | 'open' | 'close' | 'on' | 'off' |
 * 'next' | 'prev' | a stop number (movers) | 'hidden' | 'shown' (any object). null = no state.
 * from = [x, z] of the player who did it (doors swing away from them).
 */
function nextState(t, action, from = null) {
  if (action === 'hidden' || action === 'shown') {
    const { gone: _, ...rest } = t.state ?? {};
    return action === 'hidden' ? { ...rest, gone: true } : rest;
  }
  const flip = action === 'toggle' || action === 'use' || action === 'next' || action === 'prev';
  const yes = action === 'open' || action === 'on' || (typeof action === 'number' && action > 0);
  switch (t.interact?.type) {
    case 'door': {
      const open = flip ? !isOpen(t) : yes;
      const { from: _, ...rest } = t.state ?? {};
      return open ? { ...rest, open: true, ...(from ? { from } : {}) } : { ...rest, open: false };
    }
    case 'light':
    case 'switch':
      return { ...t.state, on: flip ? !isOn(t) : yes };
    case 'mover': {
      const { open: _, ...rest } = t.state ?? {};
      if (looping(t)) {
        const on = flip ? !moverOn(t) : yes;
        const { at: _a, ...keep } = rest;
        return on ? { ...keep, on: true, at: Date.now() } : { ...keep, on: false }; // at: when it set off (clients loop from there)
      }
      const n = moverStops(t).length, pos = moverPos(t);
      let to;
      if (typeof action === 'number') to = Math.min(n - 1, Math.max(0, action));
      else if (action === 'next' || action === 'use') to = (pos + 1) % n;
      else if (action === 'prev') to = (pos - 1 + n) % n;
      else if (action === 'toggle') to = pos === 0 ? n - 1 : 0;
      else to = yes ? n - 1 : 0;
      return { ...rest, pos: to };
    }
    default:
      return null;
  }
}

/**
 * Every state change an action on `e` causes: Map(entity id -> new state). A switch also
 * drives its targets (interact.targets): doors, lights, movers and other switches.
 */
export function stateChanges(world, e, action, from = null) {
  const changes = new Map();
  const own = nextState(e, action, from);
  if (!own) return changes;
  changes.set(e.id, own);
  if (e.interact?.type !== 'switch' || action === 'hidden' || action === 'shown') return changes;
  const on = !!own.on;
  const follow = e.interact.action === 'open' || e.interact.action === 'on';
  for (const id of e.interact.targets ?? []) {
    const t = world.entities.get(id);
    if (!t || t.id === e.id || t.kind !== 'object' || changes.has(id)) continue;
    const next = nextState(t, follow ? (on ? 'open' : 'close') : 'toggle', from);
    if (next) changes.set(id, next);
  }
  return changes;
}

/** Applies stateChanges through session.applyOp (saved and broadcast), skipping what is already so. */
export function applyChanges(session, changes) {
  const world = session.world;
  for (const [id, state] of changes) {
    const cur = world.entities.get(id);
    if (!cur || (cur.state && stateKey(cur) === stateKey({ state }))) continue;
    session.applyOp({ kind: 'upsert', entity: { ...cur, state } });
  }
}

/** Handles { t: 'interact', id, action } from a player. */
export function handleInteract(session, player, msg) {
  const now = Date.now();
  player.uses = (player.uses ?? []).filter((t) => now - t < 1000);
  if (player.uses.length >= RATE) return;
  player.uses.push(now);
  if (typeof msg?.id !== 'string' || msg.id.length > 64) return;
  const action = ACTIONS.has(msg.action) ? msg.action : 'toggle';
  const world = session.world;
  const e = world.entities.get(msg.id);
  if (e?.kind !== 'object' || e.template || e.state?.gone) return;
  const type = e.interact?.type;
  // An object some rule listens to ("when a player presses E on it") is usable too (rules.js).
  const ruled = !!session.rules?.usable(e.id);
  if (!STATEFUL.has(type) && !ruled) return;
  if (!inReach(world, e, player)) return tell(player, 'That is too far away to use.');
  const locked = (type === 'door' || type === 'mover') && e.interact.locked;
  if (locked && !ruled) return tell(player, 'It is locked.');

  const from = [r1(player.p[0]), r1(player.p[2])]; // doors swing away from whoever opened them
  const run = () => {
    // E on a mover goes to its next stop (or starts / stops its loop); 'toggle' is the default.
    if (STATEFUL.has(type) && !locked) applyChanges(session, stateChanges(world, e, type === 'mover' && action === 'toggle' ? 'use' : action, from));
    session.rules?.onUse(player, e);
  };
  if (session.rules) session.rules.as(player, run);
  else run();
}

/**
 * The player's eye (last pose) is within reach of the object. Generous: poses lag a little.
 * A mover counts with the distance its parts travel. extra = more meters allowed.
 */
export function inReach(world, e, player, extra = 0) {
  const [px, py, pz] = player.p;
  const [x, y, z] = e.position;
  const s = e.scale ?? 1;
  let radius, top;
  if (e.parts?.length) {
    radius = Math.max(...e.parts.map((p) => Math.hypot(p.position[0], p.position[2]) + Math.max(p.size[0], p.size[2]) / 2)) * s;
    top = Math.max(...e.parts.map((p) => p.position[1] + p.size[1] / 2)) * s;
  } else {
    top = (e.height ?? 3) * s;
    radius = Math.min(30, top * 0.8);
  }
  let travel = extra, down = 0;
  if (e.interact?.type === 'mover') {
    for (const m of e.interact.motions ?? []) {
      if (!m.slide) continue;
      travel = Math.max(travel, extra + Math.hypot(m.slide[0], m.slide[2]) * s);
      top = Math.max(top, top + m.slide[1] * s);
      down = Math.max(down, -m.slide[1] * s);
    }
  }
  let base = y;
  if (e.snap_to_ground ?? true) {
    try {
      const f = zoneOf(world, x, z);
      base = (e.zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : e.zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y ?? 0) + y;
    } catch {
      base = py;
    }
  }
  const dy = py < base - down ? base - down - py : Math.max(0, py - (base + top));
  return Math.hypot(px - x, pz - z) <= REACH + radius + travel && dy <= REACH + extra;
}

function tell(player, text) {
  if (player.ws?.readyState === 1) player.ws.send(JSON.stringify({ t: 'log', entry: { role: 'system', text, at: Date.now() } }));
}

// ---- automatic defaults ------------------------------------------------------

const DOOR = /\b(doors?|gates?|portcullis|hatch|trapdoor)\b/i;
const NOT_DOOR = /\b(doorways?|door ?frames?|frames?|archways?|doormats?|knobs?|handles?|bells?|gatehouse|stop|stoppers?|latch(es)?|locks?|hinges?|posts?|signs?)\b/i;
const BUILDING = /\b(house|houses|building|cabin|shed|barn|shop|store|church|castle|tower|station|hall|hut|cottage|mansion|temple|garage|wall|car|truck|bus|van|wardrobe|cabinet|fridge|oven)\b/gi;
const SEAT = /\b(bench|benches|chairs?|armchairs?|stools?|sofas?|couch|couches|seats?|throne|pews?|loveseat|recliner|ottoman|deckchair|deck chair|sunlounger)\b/i;
const LIGHT = /\b(lamps?|lanterns?|chandeliers?|sconces?|torch|torches|streetlights?|street lights?|lampposts?|lamp posts?|ceiling lights?|light bulbs?|candles?|candelabra)\b/i;
const SWITCH = /\b(levers?|switch|switches|buttons?|lightswitch|pull ?cord)\b/i;
const SMALL = /\b(balls?|footballs?|basketballs?|bottles?|cups?|mugs?|cans?|apples?|books?|jars?|hammers?|wrench|crates?|boxes|box|cardboard|bucket|vase|pots?|teddy|toys?|hats?|helmets?|bags?|backpacks?|baskets?|pumpkins?|melons?|watermelons?|cones?|bricks?|pebbles?|axe|swords?|shovels?|tools?|suitcases?|kettle|pans?|plates?|bowls?|lanterns?|candles?)\b/i;
const SIZED = /\b(rocks?|stones?|logs?|barrels?|chairs?|stools?)\b/i;

/** Rough size in meters (largest extent), when it can be told from the input. */
function sizeOf(input) {
  const s = input.scale ?? 1;
  if (input.height) return input.height * s;
  if (input.parts?.length) {
    let ext = 0;
    for (const p of input.parts) for (let i = 0; i < 3; i++) ext = Math.max(ext, Math.abs(p.position[i]) * (i === 1 ? 1 : 2) + p.size[i]);
    return ext * s;
  }
  return null;
}

// Vehicles players can drive and animals they can ride (public/js/vehicles.js).
const VEHICLE = /\b(cars?|automobiles?|sedans?|hatchbacks?|coupes?|convertibles?|wagons?|taxis?|cabs?|jeeps?|suvs?|pickups? trucks?|pick-?ups?|trucks?|lorry|lorries|vans?|minivans?|minibus|bus|buses|ambulances?|fire ?trucks?|police cars?|tractors?|go-?karts?|buggy|buggies|motorbikes?|motorcycles?|scooters?|mopeds?|bicycles?|bikes?|quad ?bikes?|atv|limo(usine)?s?|roadsters?|racecars?|race cars?|sports cars?)\b/i;
const NOT_VEHICLE = /\b(showrooms?|dealers?(hip)?|factory|depot|repair|service|shops?|stores?|houses?|buildings?|bridges?|road|roads|tunnel|toys?|models? of|miniatures?|statues?|signs?|seats?|stops?|stations?|parks?|parking|garages?|wash|ports?|wheels?|tyres?|tires?|doors?|keys?|wrecks?|wrecked|burnt|burned|rusty hulk|chassis|engines?|parts?|lifts?|jacks?|shelters?|racks?|charger|carousel|trailers?|cart|carts|carriages?|wagon wheel|stroller|pram|wheelchair)\b/i;
const MOUNT = /\b(horses?|pony|ponies|stallions?|mares?|foals?|donkeys?|mules?|camels?|dromedar(y|ies)|elephants?|zebras?|unicorns?|reindeer|yaks?|llamas?|ostrich(es)?|ox|oxen|bison|buffalo(es)?|moose|elk|deer|stag|camelids?)\b/i;
const NOT_MOUNT = /\b(toys?|rocking|playground|wooden|spring|statues?|carousel|skeletons?|figurines?|plush|stuffed|heads?|skulls?|busts?|shoes?|horseshoes?|chess|knight|weathervane|cart|carriage|wagon|signs?|fly|flies|radish|seahorses?|sea horses?)\b/i;

// Things that fly, float or dive: the name picks a starting set of control settings
// (public/js/control-spec.js PRESETS; the first match wins). Nothing else depends on the name.
const CRAFT = [
  ['flying_car', /\b(flying|hover) ?cars?\b|\bair ?cars?\b/i],
  ['seaplane', /\b(sea ?planes?|float ?planes?|flying boats?)\b/i],
  ['helicopter', /\b(helicopters?|choppers?|gyrocopters?|autogyros?)\b/i],
  ['drone', /\b(drones?|quadcopters?|multicopters?)\b/i],
  ['jet', /\b(jets?|jet ?planes?|fighter jets?|jet fighters?|bombers?)\b/i],
  ['plane', /\b(planes?|air ?planes?|aero ?planes?|aircraft|biplanes?|triplanes?|monoplanes?|gliders?|airliners?)\b/i],
  ['submarine', /\b(submarines?|u-?boats?|bathyscaphes?|submersibles?)\b/i],
  ['ufo', /\b(ufos?|flying saucers?|saucers?)\b/i],
  ['spaceship', /\b(space ?ships?|space ?crafts?|star ?ships?|star ?fighters?|rockets?|space shuttles?)\b/i],
  ['ship', /\b(ships?|galleons?|frigates?|ferry|ferries|tankers?|freighters?|yachts?|schooners?|caravels?|longships?|steamers?|trawlers?)\b/i],
  ['boat', /\b(boats?|canoes?|kayaks?|rafts?|dinghy|dinghies|row ?boats?|speed ?boats?|motor ?boats?|sail ?boats?|jet ?skis?|gondolas?|barges?|tug ?boats?|skiffs?|life ?boats?|catamarans?|pedalos?)\b/i],
  ['hoverboard', /\b(hover ?boards?|hover ?crafts?|hover ?bikes?|land ?speeders?|speeders?)\b/i],
  ['broom', /\b(broomsticks?|(witch(es|'s)?|wizard'?s?|magic|flying) brooms?)\b/i],
  ['carpet', /\b(magic|flying) (carpets?|rugs?)\b/i],
  ['balloon', /\b(hot[- ]?air balloons?|airships?|blimps?|zeppelins?|dirigibles?)\b/i],
];
const NOT_CRAFT = /\b(docks?|piers?|harbou?rs?|hangars?|airports?|runways?|landing pads?|helipads?|launch ?pads?|shipwrecks?|sunken|anchors?|sails?|masts?|propellers?|wings?|paper|kites?|bottles?|paintings?|posters?|launchers?)\b/i;
const FLYING_MOUNT = /\b(dragons?|wyverns?|griffins?|gryphons?|griffons?|pegasus|pegasi|hippogriffs?|phoenix(es)?|pterodactyls?|pteranodons?|pterosaurs?|thunderbirds?|giant (eagles?|birds?|owls?|bats?|hawks?|ravens?|crows?))\b/i;
const NOT_FLYING_MOUNT = /\b(eggs?|fruits?|nests?|scales?|boats?|komodo|bearded)\b/i;
const LONG_FIRST = new Set(['flying_car', 'boat', 'ship', 'submarine', 'broom']); // their long side points forward

/** The vetted catalog entry for an asset (server/catalog/*.json), or null. */
function catalogEntry(asset) {
  if (typeof asset !== 'string') return null;
  try {
    return catalog().find((c) => c.asset === asset) ?? null;
  } catch {
    return null;
  }
}

/**
 * Vehicles and mounts, from the vetted catalog first (category / kind), else from the names (not
 * the library tags: a gas station is tagged "car"). Under 0.6 m it is a toy, over 6 m tall no
 * vehicle. A vehicle also gets
 * align_long (unless set) and, for catalog models whose nose points backwards (nose_back), a
 * facing_offset of 180 (unless set), so it drives nose first.
 * Planes, helicopters, boats, ships, submarines, UFOs, spaceships, hoverboards, flying mounts
 * and the like get the same types with a control (CRAFT above), whatever their size.
 */
function rideable(input, info) {
  const entry = catalogEntry(input.asset);
  const words = [input.name, input.prefab, info?.name, entry?.name, entry?.kind].filter(Boolean).join(' ').replace(/_/g, ' ');
  const size = sizeOf(input);
  const cat = String(entry?.category ?? '').toLowerCase();
  const craft = NOT_VEHICLE.test(words) || NOT_CRAFT.test(words) ? null : CRAFT.find(([, re]) => re.test(words))?.[0];
  if (craft && !(size !== null && size < (craft === 'drone' ? 0.25 : 0.6)) && !/animal/.test(cat)) {
    if (input.align_long === undefined && LONG_FIRST.has(craft)) input.align_long = true;
    if (input.facing_offset === undefined && entry?.nose_back) input.facing_offset = 180;
    return structuredClone({ type: PRESETS[craft].type, control: PRESETS[craft].control });
  }
  if (FLYING_MOUNT.test(words) && !NOT_MOUNT.test(words) && !NOT_FLYING_MOUNT.test(words) && !(size !== null && size < 1)) {
    const kind = /\b(dragons?|wyverns?|pter)/i.test(words) ? 'dragon' : 'bird';
    return structuredClone({ type: 'mount', control: PRESETS[kind].control });
  }
  const vehicleWords = VEHICLE.test(words) && !NOT_VEHICLE.test(words);
  if ((cat === 'vehicles' || cat === 'vehicle' || (vehicleWords && !/animal/.test(cat))) && !(size !== null && (size < 0.6 || size > 6))) {
    if (input.align_long === undefined) input.align_long = true;
    if (input.facing_offset === undefined && entry?.nose_back) input.facing_offset = 180;
    return { type: 'vehicle' };
  }
  const animated = entry ? !!(entry.animated?.walk || entry.animated?.run) : true;
  if (MOUNT.test(words) && !NOT_MOUNT.test(words) && animated && !(size !== null && size < 1)) return { type: 'mount' };
  return null;
}

/**
 * A fitting interaction for a newly placed object, guessed from its name (null = none).
 * The assistant is asked to set interact itself; this catches the obvious cases it forgets.
 * Vehicles and rideable animals (with or without a behavior) get 'vehicle' and 'mount'.
 */
export function autoInteract(input, info = null) {
  if (input.interact) return null;
  const ride = rideable(input, info);
  if (ride) return ride;
  if (input.behavior && input.behavior.type !== 'none') return null;
  const text = [input.name, input.prefab, info?.name].filter(Boolean).join(' ').replace(/_/g, ' ');
  if (!text) return null;
  const doors = [...text.matchAll(new RegExp(DOOR.source, 'gi'))];
  if (doors.length && !NOT_DOOR.test(text)) {
    // "Barn door" is a door; "door of the house" is a house.
    const last = doors.at(-1).index;
    const after = [...text.matchAll(BUILDING)].some((m) => m.index > last) || /\bwith\b/i.test(text.slice(0, last));
    if (!after) {
      const motion = /\b(garage|portcullis|roller|shutter)\b/i.test(text) ? 'lift' : /\b(sliding|slide)\b/i.test(text) ? 'slide' : null;
      return { type: 'door', ...(motion ? { motion } : {}) };
    }
  }
  if (SWITCH.test(text)) return { type: 'switch', targets: [] };
  const size = sizeOf(input);
  if (SEAT.test(text) && !(size !== null && size > 3)) {
    const seats = /\b(pews?)\b/i.test(text) ? 4 : /\b(sofas?|couch|couches)\b/i.test(text) ? 3 : /\b(bench|benches|loveseat)\b/i.test(text) ? 2 : 1;
    return { type: 'seat', seats };
  }
  if (LIGHT.test(text) && !/\b(lighthouse|traffic lights?)\b/i.test(text)) return { type: 'light' };
  if ((SMALL.test(text) && (size === null || size <= 1.3)) || (SIZED.test(text) && size !== null && size <= 1)) return { type: 'pickup' };
  return null;
}

// ---- tool-result text --------------------------------------------------------

/** One sentence about an object's interaction for tool results ('' when it has none). */
export function describeInteract(e, world, auto = false) {
  const i = e.interact;
  if (!i) return '';
  const lead = auto ? 'Added an interaction automatically: ' : 'Interaction: ';
  const tail = auto ? ' Pass interact {"type":"none"} if it should not have one.' : '';
  switch (i.type) {
    case 'none':
      return 'No interaction (players cannot use it).';
    case 'door': {
      const how = i.motion === 'slide' ? 'slides open' : i.motion === 'lift' ? 'lifts open' : `swings open on its ${i.hinge ?? 'right'} hinge`;
      const lock = i.locked ? ' It is locked: only a switch wired to it opens it.' : ' Players press E to open and close it.';
      return `${lead}door, ${how}${e.state?.open ? ' (open now)' : ''}.${lock}${tail}`;
    }
    case 'mover': {
      const whole = (m) => (m.parts?.length ? `part${m.parts.length > 1 ? 's' : ''} ${m.parts.join(', ')}` : m.node ? `"${m.node}"` : 'the whole object');
      const one = (m) => [
        m.rotate ? `turns ${m.rotate.angle ?? 90} degrees about ${Array.isArray(m.rotate.axis) ? `[${m.rotate.axis.join(',')}]` : m.rotate.axis ?? 'y'}${m.rotate.pivot ? ` at ${Array.isArray(m.rotate.pivot) ? `[${m.rotate.pivot.join(',')}]` : `its ${m.rotate.pivot}`}` : ''}` : '',
        m.slide ? `slides by [${m.slide.join(', ')}] m` : '',
        m.scale !== undefined ? `scales to ${Array.isArray(m.scale) ? `[${m.scale.join(', ')}]` : m.scale}x` : '',
      ].filter(Boolean).join(' and ') || 'does not move (give it rotate, slide or scale)';
      const motions = i.motions?.length ? i.motions.map((m) => `${whole(m)} ${one(m)}`).join('; ') : 'no motions yet: set interact.motions';
      const dur = i.duration ?? 1.5;
      let how;
      if (looping(e)) how = `It loops ${i.loop === 'continuous' ? `round and round, ${dur} s per cycle` : `back and forth, ${dur} s each way`}${i.pause ? ` with ${i.pause} s rests` : ''} (${moverOn(e) ? 'running' : 'stopped'} now); players standing on it are carried.`;
      else {
        const n = moverStops(e).length;
        how = `${n} stops${n > 2 ? ` at ${moverStops(e).join(', ')} of the way` : ' (start and end)'}, ${dur} s for the whole way; it is at stop ${moverPos(e)} now. Players standing on it are carried.`;
      }
      const use = i.locked ? ' Locked: only switches and rules move it.' : looping(e) ? ' Players press E on it to stop and start it.' : ' Players press E on it to send it to the next stop.';
      return `${lead}mover: ${motions}. ${how}${use} Rules and switches drive it with "open" (last stop), "close" (first), "next", "toggle" or a stop number.${tail}`;
    }
    case 'switch': {
      const ids = i.targets ?? [];
      const missing = ids.filter((id) => !world.entities.has(id));
      const plain = ids.filter((id) => world.entities.has(id) && !STATEFUL.has(world.entities.get(id).interact?.type));
      const mode = i.action === 'open' || i.action === 'on' ? 'its targets follow it (on = open/lit, off = closed/dark)' : 'each use flips every target';
      let s = ids.length ? `${lead}switch controlling ${ids.join(', ')}; ${mode}.` : `${lead}switch with no targets yet: set interact.targets to the ids of the doors and lights it should control.`;
      if (missing.length) s += ` Not found (yet): ${missing.join(', ')}.`;
      if (plain.length) s += ` ${plain.join(', ')} ${plain.length > 1 ? 'have' : 'has'} no door, light or switch interaction, so ${plain.length > 1 ? 'they' : 'it'} will not react: give ${plain.length > 1 ? 'them' : 'it'} one.`;
      return s + tail;
    }
    case 'light':
      return `${lead}light; players press E to turn it on and off (${isOn(e) ? 'on' : 'off'} now).${e.light ? '' : ' It has no light of its own, so only its glowing parts change: add a light for real light.'}${tail}`;
    case 'seat':
      return `${lead}seat for ${i.seats ?? 1}; players press E to sit.${tail}`;
    case 'pickup':
      return `${lead}pickup${i.mass ? ` (${i.mass} kg)` : ''}; players press E to carry it, E to drop it, click to throw it.${tail}`;
    case 'vehicle':
    case 'mount':
      if (i.control && controlKind(i) === 'craft') {
        return `${lead}${i.type} with control: it ${describeControl(i)}. Players look at it and press E to take control, E again to leave.${i.type === 'mount' && e.behavior && e.behavior.type !== 'none' ? ' With nobody on it, it keeps its behavior.' : ''} Change how it moves with update_entity (interact replaces the whole object, so repeat the control fields you keep).${tail}`;
      }
      if (i.type === 'mount') return `${lead}mount; players press E to ride it (W walk, Shift run, A/D turn), E again to get off${i.max_speed ? `; top speed ${i.max_speed} m/s` : ''}.${e.behavior && e.behavior.type !== 'none' ? ' With nobody on it, it keeps its behavior.' : ''} Add interact.control to make it fly or swim.${tail}`;
      return `${lead}vehicle; players press E to drive it (WASD, Space handbrake), E again to get out${i.seats > 1 ? `; ${i.seats} seats, so others can ride along` : ''}${i.max_speed ? `; top speed ${i.max_speed} m/s` : ''}. It is a wheeled car; add interact.control (medium air, water...) to make it fly, float or dive.${tail}`;
    default:
      return '';
  }
}
