// The "control" capability as plain data, shared by the browser (craft.js, vehicles.js, the
// focus panel) and the server (schema text, automatic defaults, tool results).
//
// Anything a player can take control of (E) is an object with
//   interact: { type: 'vehicle' | 'mount', control: { ... } }
// 'vehicle' = you sit in or on a machine or thing; 'mount' = you ride an animal (its walk, run
// and fly animations play). control says how it moves, as a few independent settings:
//
//   medium   'ground' | 'air' | 'water' | 'underwater' | 'space', or a list: what it rests on
//            and moves through. ['ground','air'] drives and flies; ['water','air'] is a seaplane.
//   axes     which movements exist: 'forward', 'strafe', 'vertical', 'yaw', 'pitch', 'roll'.
//   style    'arcade' (point and go, the default) | 'sim' (lift needs speed, stall, banked turns).
//   gravity  'on' (falls unless it thrusts up) | 'off' (stays where it is) | 'while_idle'
//            (stays up while flown, sinks gently when let go).
//   hover    true: holds its altitude (helicopter, UFO).
//   hover_height  meters it floats above the ground or water below (hoverboard, speeder).
//   speed (m/s), accel (m/s²), turn (deg/s), climb (m/s), boost (x speed while Shift is held)
//   seats, camera ('chase' | 'first' | 'orbit'), seat_height, draft
//   visual   { spin_parts, spin_axis, spin_speed, spin_wheels, bank_in_turns, pitch_with_climb,
//              flap, walk_cycle, bob }
//   wheels   'realistic': a ground-only vehicle uses the Rapier raycast car (vehicles.js).
//
// No control at all is the old meaning: { type: 'vehicle' } = a car on the raycast simulation,
// { type: 'mount' } = a ridden animal on the ground.

export const MEDIA = ['ground', 'air', 'water', 'underwater', 'space'];
export const AXES = ['forward', 'strafe', 'vertical', 'yaw', 'pitch', 'roll'];
export const STYLES = ['arcade', 'sim'];
export const GRAVITY = ['on', 'off', 'while_idle'];
export const CAMERAS = ['chase', 'first', 'orbit'];

/**
 * Starting points by name (server/interact.js picks one from an object's name; the focus panel
 * offers them). Each is only a set of control fields: nothing here is special-cased in the game.
 */
export const PRESETS = {
  plane: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'while_idle', speed: 60, climb: 14, turn: 55, visual: { bank_in_turns: true, pitch_with_climb: true, spin_parts: true } } },
  jet: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'while_idle', speed: 140, accel: 30, climb: 40, turn: 50, boost: 1.8, visual: { bank_in_turns: true, pitch_with_climb: true } } },
  seaplane: { type: 'vehicle', control: { medium: ['water', 'air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'while_idle', speed: 50, climb: 10, turn: 55, visual: { bank_in_turns: true, pitch_with_climb: true, spin_parts: true, bob: true } } },
  helicopter: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'strafe', 'vertical', 'yaw'], hover: true, gravity: 'off', speed: 45, climb: 10, turn: 80, seats: 4, visual: { bank_in_turns: true, pitch_with_climb: true, spin_parts: true } } },
  drone: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'strafe', 'vertical', 'yaw'], hover: true, gravity: 'off', speed: 18, climb: 8, turn: 140, seats: 1, visual: { bank_in_turns: true, spin_parts: true } } },
  balloon: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'vertical', 'yaw'], hover: true, gravity: 'off', speed: 6, accel: 1, climb: 3, turn: 25, seats: 4 } },
  ufo: { type: 'vehicle', control: { medium: ['air', 'space'], axes: ['forward', 'strafe', 'vertical', 'yaw'], hover: true, gravity: 'off', speed: 80, accel: 60, climb: 40, turn: 160, seats: 2 } },
  spaceship: { type: 'vehicle', control: { medium: ['space', 'air'], axes: ['forward', 'strafe', 'vertical', 'yaw', 'pitch', 'roll'], gravity: 'off', speed: 200, accel: 40, climb: 60, turn: 70, boost: 2.5, seats: 2, visual: { bank_in_turns: true, pitch_with_climb: true } } },
  boat: { type: 'vehicle', control: { medium: ['water'], axes: ['forward', 'yaw'], speed: 14, turn: 50, seats: 4, visual: { bob: true, bank_in_turns: true, spin_parts: true } } },
  ship: { type: 'vehicle', control: { medium: ['water'], axes: ['forward', 'yaw'], speed: 9, accel: 1.2, turn: 16, seats: 8, visual: { bob: true } } },
  submarine: { type: 'vehicle', control: { medium: ['underwater', 'water'], axes: ['forward', 'yaw', 'vertical', 'pitch'], gravity: 'off', speed: 10, accel: 2, climb: 4, turn: 30, seats: 4, visual: { pitch_with_climb: true, spin_parts: true } } },
  hoverboard: { type: 'vehicle', control: { medium: ['ground', 'water'], axes: ['forward', 'yaw', 'strafe'], hover_height: 0.5, speed: 16, turn: 120, seats: 1, visual: { bank_in_turns: true, bob: true } } },
  flying_car: { type: 'vehicle', control: { medium: ['ground', 'air'], axes: ['forward', 'yaw', 'vertical'], gravity: 'while_idle', speed: 45, climb: 10, turn: 70, seats: 4, visual: { bank_in_turns: true, pitch_with_climb: true, spin_wheels: true } } },
  broom: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], hover: true, gravity: 'off', speed: 30, climb: 12, turn: 110, seats: 1, visual: { bank_in_turns: true, pitch_with_climb: true, bob: true } } },
  carpet: { type: 'vehicle', control: { medium: ['air'], axes: ['forward', 'strafe', 'yaw', 'vertical'], hover: true, gravity: 'off', speed: 22, climb: 8, turn: 90, seats: 2, visual: { bank_in_turns: true, bob: true } } },
  dragon: { type: 'mount', control: { medium: ['ground', 'air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'while_idle', speed: 35, climb: 12, turn: 75, seats: 2, visual: { flap: true, walk_cycle: true, bank_in_turns: true, pitch_with_climb: true } } },
  bird: { type: 'mount', control: { medium: ['ground', 'air'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'while_idle', speed: 28, climb: 10, turn: 90, seats: 1, visual: { flap: true, walk_cycle: true, bank_in_turns: true, pitch_with_climb: true } } },
  sea_mount: { type: 'mount', control: { medium: ['water', 'underwater'], axes: ['forward', 'yaw', 'pitch', 'vertical'], gravity: 'off', speed: 12, climb: 5, turn: 80, seats: 1, visual: { flap: 'swim', pitch_with_climb: true } } },
};

const num = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Number(v))) : dflt);

/** The media of an interact, as a list (old objects without control: ['ground']). */
export function mediaOf(interact) {
  const m = interact?.control?.medium;
  const list = (Array.isArray(m) ? m : m ? [m] : ['ground']).filter((x) => MEDIA.includes(x));
  return list.length ? [...new Set(list)] : ['ground'];
}

/**
 * How vehicles.js moves an object: 'car' (the Rapier raycast car), 'mount' (the ridden ground
 * animal) or 'craft' (the general controller, craft.js). Old objects without control stay
 * 'car' / 'mount'; a ground-only vehicle with wheels 'realistic' is a 'car' too.
 */
export function controlKind(interact) {
  const type = interact?.type;
  if (type !== 'vehicle' && type !== 'mount') return null;
  const c = interact.control;
  if (!c || typeof c !== 'object') return type === 'vehicle' ? 'car' : 'mount';
  const media = mediaOf(interact);
  if (type === 'vehicle' && c.wheels === 'realistic' && media.length === 1 && media[0] === 'ground' && !(c.hover_height > 0)) return 'car';
  return 'craft';
}

/**
 * Every control setting filled in: { media, has: { ground, air... }, ax: { forward, ... }, style,
 * gravity, hover, hoverHeight, speed, accel, turn, climb, boost, seats, camera, visual, mouse }.
 * hints: { gait (m/s, a mount's run speed) }.
 */
export function resolveControl(interact, hints = {}) {
  const c = interact?.control ?? {};
  const mount = interact?.type === 'mount';
  const media = mediaOf(interact);
  const has = Object.fromEntries(MEDIA.map((m) => [m, media.includes(m)]));
  const fluid = has.air || has.space || has.underwater;
  let axes = Array.isArray(c.axes) ? c.axes.filter((a) => AXES.includes(a)) : null;
  if (!axes?.length) axes = fluid ? ['forward', 'yaw', 'pitch', 'vertical'] : ['forward', 'yaw'];
  const ax = Object.fromEntries(AXES.map((a) => [a, axes.includes(a)]));
  const hoverHeight = num(c.hover_height, 0, 50, 0);
  const hover = c.hover === true;
  const gravity = GRAVITY.includes(c.gravity) ? c.gravity : hover || (has.space && !has.air) || !has.air ? 'off' : 'while_idle';
  const base = has.space ? 80 : has.air ? 40 : has.ground ? (mount ? hints.gait ?? 9 : 15) : has.water ? 12 : 8;
  const speed = num(c.speed ?? interact?.max_speed, 0.5, 400, base);
  const style = STYLES.includes(c.style) ? c.style : 'arcade';
  const camera = CAMERAS.includes(c.camera) ? c.camera : 'chase';
  const visual = { ...(c.visual && typeof c.visual === 'object' ? c.visual : {}) };
  if (mount && visual.walk_cycle === undefined) visual.walk_cycle = true;
  return {
    media, has, axes, ax, style, gravity, hover, hoverHeight, speed,
    accel: num(c.accel, 0.3, 200, Math.max(2, speed / 4)),
    turn: num(c.turn, 5, 360, has.ground && !fluid ? 85 : 65),
    climb: num(c.climb, 0.3, 100, Math.min(20, Math.max(4, speed * 0.25))),
    boost: num(c.boost, 1, 5, 1.5),
    seats: Math.round(num(c.seats ?? interact?.seats, 1, 8, mount ? 1 : 2)),
    seatHeight: num(c.seat_height, 0, 20, null),
    draft: num(c.draft, 0, 10, null),
    camera, visual, mount,
    // Arcade flight and diving: the craft goes where the view points.
    mouse: style === 'arcade' && camera !== 'orbit' && ax.pitch,
  };
}

/** What the E prompt says: 'Fly', 'Sail', 'Dive', 'Ride' or 'Drive'. */
export function controlVerb(interact) {
  if (interact?.type === 'mount') return 'Ride';
  const m = mediaOf(interact);
  if (!interact?.control) return 'Drive';
  if (m.includes('air') || m.includes('space')) return m.includes('ground') && m[0] === 'ground' ? 'Drive' : 'Fly';
  if (m.includes('underwater') && !m.includes('water')) return 'Dive';
  if (m.includes('water') && !m.includes('ground')) return 'Sail';
  return (interact.control.hover_height ?? 0) > 0 ? 'Ride' : 'Drive';
}

/**
 * The keys of a control, as the on-screen hint: they follow from the axes and the media.
 *   W/S forward and back · A/D turn (or slide sideways when it cannot turn) · Z/X slide sideways
 *   when it can do both · Space/C up and down · the mouse steers in the air, in space and under
 *   water (arcade, with the pitch axis) · Shift boost · R level out and stop · P view · E leave.
 */
export function controlKeys(cfg) {
  const out = [];
  const { ax, has } = cfg;
  const fluid = has.air || has.space || has.underwater;
  if (ax.forward) out.push('W/S forward and back');
  if (ax.yaw || (cfg.style === 'sim' && ax.roll)) out.push(cfg.style === 'sim' && has.air && !cfg.hover ? 'A/D bank and turn' : 'A/D turn');
  if (ax.strafe) out.push(ax.yaw ? 'Z/X slide sideways' : 'A/D slide sideways');
  if (fluid && !cfg.hoverHeight) {
    if (cfg.style === 'sim' && has.air && !cfg.hover) out.push('Space/C nose up and down');
    else if (ax.vertical) out.push(has.air || has.space ? 'Space/C up and down' : 'Space/C rise and dive');
    if (cfg.mouse) out.push('mouse steers');
  }
  if (cfg.boost > 1) out.push('Shift boost');
  out.push('R level out', 'P view', 'E leave');
  return out;
}

/** A sentence about how it moves, for tool results and the panel. */
export function describeControl(interact) {
  const cfg = resolveControl(interact);
  const where = cfg.media.map((m) => ({ ground: 'on the ground', air: 'through the air', water: 'on water', underwater: 'under water', space: 'in space' })[m]).join(' and ');
  const bits = [`moves ${where}`, `${cfg.style}`, `top speed ${cfg.speed} m/s`];
  if (cfg.has.air || cfg.has.space || cfg.has.underwater) bits.push(`climb ${cfg.climb} m/s`);
  if (cfg.hoverHeight) bits.push(`floats ${cfg.hoverHeight} m above the surface`);
  else if (cfg.hover) bits.push('holds its altitude');
  else if (cfg.has.air) bits.push(cfg.gravity === 'on' ? 'falls unless it thrusts up' : cfg.gravity === 'off' ? 'no gravity' : 'sinks gently when let go');
  if (cfg.seats > 1) bits.push(`${cfg.seats} seats`);
  return `${bits.join(', ')}. Keys: ${controlKeys(cfg).join(', ')}`;
}

/**
 * Player abilities (the world setting env.player_abilities, set by the assistant's
 * set_player_abilities): how every player on foot moves. All optional.
 *   fly      'off' | 'jetpack' (hold Space to rise, falls when released) | 'free' (hold Space in
 *            the air to take off; then Space/C up and down, no falling; land to walk again)
 *   jump     jump height in meters (default about 1)
 *   jumps    jumps in a row before landing (2 = double jump)
 *   speed    walk and run speed multiplier
 *   gravity  gravity multiplier (0.2 = moon-like)
 */
export function resolveAbilities(a) {
  const o = a && typeof a === 'object' ? a : {};
  return {
    fly: o.fly === 'jetpack' || o.fly === 'free' ? o.fly : 'off',
    jump: num(o.jump, 0.2, 200, null),
    jumps: Math.round(num(o.jumps, 1, 10, 1)),
    speed: num(o.speed, 0.2, 20, 1),
    gravity: num(o.gravity, 0.02, 5, 1),
  };
}
