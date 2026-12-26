// Held items ("tools"), the data both halves share: the presets, how an object's `tool` field
// resolves to a full configuration, and built-in part models so "give me a gun" always has a
// model. Pure data and plain functions: the browser (equip.js) and the server (server/equip.js)
// import this file and so agree exactly.
//
// An object is a held item when it has a `tool` field (and interact.type 'pickup'):
//   tool: {
//     preset,            // optional base: one of PRESET_NAMES; every other field overrides it
//     hold,              // 'pistol' | 'rifle' | 'shoulder' | 'melee' | 'throw' | 'carry': how it is held
//     primary, secondary // actions: left click, right click
//     ammo: { magazine, reserve (-1 = endless), reload (s) },
//     grip: [x,y,z], aim_axis: '+z'..., grip_rotation: [deg]   // default: estimated from the model
//   }
//   action: { type: 'raycast' | 'projectile' | 'melee' | 'beam' | 'spray' | 'zoom' | 'light' | 'none',
//             range, spread, count, rate, auto, ammo_per_use, speed, gravity, lifetime, bounce, fuse,
//             size, color, arc, zoom, recoil, sound, light, on_hit: [effect] }
//   effect: { do: 'damage' | 'heal' | 'impulse' | 'explode' | 'paint' | 'spawn' | 'teleport' | 'trigger',
//             amount, radius, impulse, color, template, who }

const dmg = (amount) => ({ do: 'damage', amount });
const push = (amount) => ({ do: 'impulse', amount });

export const PRESETS = {
  pistol: {
    hold: 'pistol',
    primary: { type: 'raycast', range: 120, spread: 1.2, rate: 4, recoil: 2.2, sound: 'shot', color: '#ffd98a', on_hit: [dmg(25), push(20)] },
    secondary: { type: 'zoom', zoom: 1.35 },
    ammo: { magazine: 12, reserve: 60, reload: 1.2 },
  },
  rifle: {
    hold: 'rifle',
    primary: { type: 'raycast', range: 220, spread: 1.4, rate: 9, auto: true, recoil: 1.3, sound: 'rifle', color: '#ffd98a', on_hit: [dmg(22), push(15)] },
    secondary: { type: 'zoom', zoom: 1.8 },
    ammo: { magazine: 30, reserve: 120, reload: 1.8 },
  },
  smg: {
    hold: 'rifle',
    primary: { type: 'raycast', range: 90, spread: 3, rate: 13, auto: true, recoil: 0.9, sound: 'shot', color: '#ffd98a', on_hit: [dmg(14), push(10)] },
    secondary: { type: 'zoom', zoom: 1.3 },
    ammo: { magazine: 32, reserve: 160, reload: 1.5 },
  },
  shotgun: {
    hold: 'rifle',
    primary: { type: 'raycast', range: 45, spread: 6, count: 8, rate: 1.2, recoil: 6, sound: 'shotgun', color: '#ffc27a', on_hit: [dmg(12), push(10)] },
    secondary: { type: 'zoom', zoom: 1.2 },
    ammo: { magazine: 6, reserve: 36, reload: 2.2 },
  },
  sniper: {
    hold: 'rifle',
    primary: { type: 'raycast', range: 500, spread: 0.1, rate: 0.8, recoil: 5, sound: 'rifle', color: '#ffffff', on_hit: [dmg(90), push(40)] },
    secondary: { type: 'zoom', zoom: 5 },
    ammo: { magazine: 5, reserve: 25, reload: 2.4 },
  },
  rocket_launcher: {
    hold: 'shoulder',
    primary: { type: 'projectile', speed: 42, gravity: 0.6, lifetime: 6, size: 0.14, color: '#ff8a3c', rate: 0.7, recoil: 4, sound: 'whoosh', on_hit: [{ do: 'explode', radius: 6, amount: 90, impulse: 140 }] },
    secondary: { type: 'zoom', zoom: 1.5 },
    ammo: { magazine: 1, reserve: 8, reload: 2.2 },
  },
  grenade: {
    hold: 'throw',
    primary: { type: 'projectile', speed: 17, gravity: 9.8, lifetime: 8, bounce: 0.4, fuse: 2.5, size: 0.1, color: '#3d5a36', rate: 1, sound: 'throw', on_hit: [{ do: 'explode', radius: 5.5, amount: 80, impulse: 120 }] },
    ammo: { magazine: 1, reserve: 5, reload: 0.6 },
  },
  bow: {
    hold: 'rifle',
    primary: { type: 'projectile', speed: 46, gravity: 9.8, lifetime: 6, size: 0.05, color: '#c9a36b', rate: 1.1, sound: 'bow', on_hit: [dmg(45), push(25)] },
    secondary: { type: 'zoom', zoom: 1.4 },
    ammo: { magazine: 1, reserve: 30, reload: 0.7 },
  },
  sword: {
    hold: 'melee',
    primary: { type: 'melee', range: 2.6, arc: 80, rate: 1.8, sound: 'swing', on_hit: [dmg(35), push(25)] },
  },
  bat: {
    hold: 'melee',
    primary: { type: 'melee', range: 2.4, arc: 90, rate: 1.4, sound: 'swing', on_hit: [dmg(20), push(70)] },
  },
  flashlight: {
    hold: 'pistol',
    primary: { type: 'light', sound: 'click', light: { color: '#fff3d6', intensity: 60, distance: 45, angle: 28 } },
  },
  paint_gun: {
    hold: 'pistol',
    primary: { type: 'projectile', speed: 32, gravity: 6, lifetime: 4, size: 0.07, color: '#ff3da5', rate: 6, auto: true, recoil: 0.4, sound: 'pop', on_hit: [{ do: 'paint', color: '#ff3da5', radius: 0.35 }] },
    ammo: { magazine: 40, reserve: -1, reload: 1.5 },
  },
  snowball: {
    hold: 'throw',
    primary: { type: 'projectile', speed: 18, gravity: 9.8, lifetime: 5, size: 0.11, color: '#f4f8ff', rate: 1.5, sound: 'throw', on_hit: [{ do: 'paint', color: '#f4f8ff', radius: 0.25 }, push(8), dmg(2)] },
    ammo: { magazine: 1, reserve: -1, reload: 0.5 },
  },
  water_gun: {
    hold: 'pistol',
    primary: { type: 'spray', range: 11, spread: 4, count: 2, rate: 14, auto: true, sound: 'spray', color: '#6fc8ff', on_hit: [push(3)] },
    ammo: { magazine: 120, reserve: -1, reload: 2 },
  },
  magic_wand: {
    hold: 'pistol',
    primary: { type: 'projectile', speed: 28, gravity: 0, lifetime: 4, size: 0.16, color: '#b98cff', rate: 2, sound: 'magic', on_hit: [{ do: 'explode', radius: 2.5, amount: 30, impulse: 60 }] },
    secondary: { type: 'raycast', range: 60, rate: 0.7, sound: 'magic', color: '#b98cff', ammo_per_use: 0, on_hit: [{ do: 'teleport' }] },
  },
};

export const PRESET_NAMES = Object.keys(PRESETS);
export const HOLDS = ['pistol', 'rifle', 'shoulder', 'melee', 'throw', 'carry'];
export const ACTION_TYPES = ['raycast', 'projectile', 'melee', 'beam', 'spray', 'zoom', 'light', 'none'];
export const EFFECTS = ['damage', 'heal', 'impulse', 'explode', 'paint', 'spawn', 'teleport', 'trigger'];
export const SOUNDS = ['shot', 'rifle', 'shotgun', 'laser', 'whoosh', 'throw', 'bow', 'swing', 'pop', 'spray', 'magic', 'click', 'none'];
export const SLOTS = 4;
export const PLAYER_HEALTH = 100;

/** Defaults an action gets when a field is missing (by type). */
const ACTION_DEFAULTS = {
  raycast: { range: 100, spread: 1, count: 1, rate: 4, recoil: 1.5, sound: 'shot' },
  beam: { range: 60, spread: 0, count: 1, rate: 12, auto: true, sound: 'laser', ammo_per_use: 0 },
  spray: { range: 10, spread: 5, count: 2, rate: 14, auto: true, sound: 'spray' },
  melee: { range: 2.4, arc: 80, rate: 1.6, sound: 'swing', ammo_per_use: 0 },
  projectile: { speed: 25, gravity: 9.8, lifetime: 5, size: 0.1, rate: 1.5, sound: 'throw' },
  zoom: { zoom: 1.5 },
  light: { sound: 'click', light: { color: '#fff3d6', intensity: 60, distance: 45, angle: 28 } },
  none: {},
};

function resolveAction(base, over) {
  if (!base && !over) return null;
  const merged = { ...(base ?? {}), ...(over ?? {}) };
  // A different type than the preset's starts from that type's own defaults.
  const from = over?.type && base?.type && over.type !== base.type ? { ...over } : merged;
  const type = ACTION_TYPES.includes(from.type) ? from.type : 'none';
  return { ...ACTION_DEFAULTS[type], ...from, type };
}

/**
 * The full configuration of a held item: its preset with the object's own fields on top
 * (actions merge field by field; on_hit, ammo and light replace whole). null: not a tool.
 */
export function resolveTool(e) {
  const t = e?.tool;
  if (!t || typeof t !== 'object') return null;
  const base = PRESETS[t.preset] ?? {};
  const out = {
    preset: PRESETS[t.preset] ? t.preset : null,
    hold: HOLDS.includes(t.hold) ? t.hold : base.hold ?? 'carry',
    primary: resolveAction(base.primary, t.primary) ?? { type: 'none' },
    secondary: resolveAction(base.secondary, t.secondary) ?? { type: 'none' },
    ammo: t.ammo || base.ammo ? { magazine: 1, reserve: -1, reload: 1, ...(base.ammo ?? {}), ...(t.ammo ?? {}) } : null,
    grip: t.grip ?? null,
    aim_axis: t.aim_axis ?? null,
    grip_rotation: t.grip_rotation ?? null,
  };
  return out;
}

/** Seconds between two uses of an action. */
export const interval = (a) => 1 / Math.max(0.2, Math.min(30, a?.rate ?? 2));
/** Ammo one use takes (0: none). */
export const ammoCost = (cfg, a) => (cfg.ammo && a.type !== 'zoom' && a.type !== 'light' && a.type !== 'none' ? a.ammo_per_use ?? 1 : 0);

// ---- names -> presets --------------------------------------------------------------------------

const BY_NAME = [
  ['rocket_launcher', /\b(rocket ?launchers?|bazookas?|rpgs?|missile launchers?)\b/i],
  ['paint_gun', /\b(paint ?(ball)? ?(guns?|markers?)|paintball)\b/i],
  ['water_gun', /\b(water ?(guns?|pistols?)|super ?soakers?|squirt ?guns?|hoses?)\b/i],
  ['magic_wand', /\b(wands?|magic staffs?|sorcerer'?s? staffs?|sceptres?|scepters?)\b/i],
  ['flashlight', /\b(flashlights?|torch ?lights?|hand ?lamps?)\b/i],
  ['shotgun', /\b(shotguns?|pump ?guns?|blunderbuss)\b/i],
  ['sniper', /\b(snipers?( rifles?)?|marksman rifles?|scoped rifles?)\b/i],
  ['smg', /\b(smgs?|sub ?machine ?guns?|uzis?|mp5|machine ?pistols?)\b/i],
  ['rifle', /\b(rifles?|assault rifles?|ak-?47|m4|m16|carbines?|machine ?guns?|muskets?)\b/i],
  ['grenade', /\b(grenades?|bombs?|dynamite)\b/i],
  ['snowball', /\b(snowballs?)\b/i],
  ['bow', /\b(bows?|longbows?|crossbows?)\b/i],
  ['bat', /\b(baseball bats?|bats?|clubs?|maces?|batons?|crowbars?|hammers?)\b/i],
  ['sword', /\b(swords?|sabers?|sabres?|katanas?|blades?|daggers?|kni(fe|ves)|machetes?|axes?|rapiers?|cutlass(es)?|spears?)\b/i],
  ['pistol', /\b(pistols?|guns?|handguns?|revolvers?|firearms?|glocks?|blasters?|lasers? ?guns?|ray ?guns?|weapons?)\b/i],
];
const NOT_ITEM = /\b(shops?|stores?|racks?|stands?|statues?|signs?|towers?|turrets?|cannons?|tanks?|cabinets?|cases?|crates?|boxes|box|ranges?|targets?|holsters?|men|man|soldiers?|guards?|knights?|bow ?ties?|rainbows?|elbows?|bowls?)\b/i;

/** The preset a name suggests ("AK-47" -> rifle, "katana" -> sword), or null. */
export function presetFromName(text) {
  const t = String(text ?? '').replace(/_/g, ' ');
  if (!t || NOT_ITEM.test(t)) return null;
  for (const [name, re] of BY_NAME) if (re.test(t)) return name;
  return null;
}

// ---- built-in models (parts; origin = ground point under the model, front = +Z) ----------------

const box = (size, position, color, more = {}) => ({ shape: 'box', size, position, color, ...more });
const cyl = (size, position, color, more = {}) => ({ shape: 'cylinder', size, position, color, ...more });
const ball = (size, position, color, more = {}) => ({ shape: 'sphere', size, position, color, ...more });
const STEEL = { metalness: 0.7, roughness: 0.35 };
const ALONG_Z = { rotation: [90, 0, 0] };

function gun({ body = '#2b2d31', grip = '#3b2c22', len = 0.5, stock = true, mag = true, scope = false, barrel = 0.022, pump = false, accent = null }) {
  const half = len / 2;
  const parts = [
    box([0.045, 0.06, len], [0, 0.15, 0.05], body, STEEL),
    cyl([barrel, len * 0.6, barrel], [0, 0.16, 0.05 + half + len * 0.3], '#17181a', { ...STEEL, ...ALONG_Z }),
    box([0.035, 0.1, 0.045], [0, 0.075, -0.09], grip, { rotation: [-15, 0, 0] }),
    box([0.012, 0.03, 0.05], [0, 0.105, -0.03], '#17181a'),
  ];
  if (stock) parts.push(box([0.04, 0.09, 0.24], [0, 0.125, -half - 0.05], grip));
  if (mag) parts.push(box([0.03, 0.13, 0.06], [0, 0.065, 0.1], '#1d1e21', { rotation: [10, 0, 0] }));
  if (pump) parts.push(cyl([0.04, 0.16, 0.04], [0, 0.12, 0.05 + half * 0.7], grip, ALONG_Z));
  if (scope) parts.push(cyl([0.04, 0.24, 0.04], [0, 0.215, 0.05], '#101113', { ...STEEL, ...ALONG_Z }), box([0.012, 0.03, 0.02], [0, 0.19, 0.05], '#101113'));
  if (accent) parts.push(box([0.047, 0.02, len * 0.5], [0, 0.15, 0.05], accent));
  return { parts, grip: [0, 0.08, -0.09], aim_axis: '+z' };
}

function handgun({ body = '#2b2d31', grip = '#4a3526', top = null }) {
  const parts = [
    box([0.03, 0.036, 0.19], [0, 0.127, 0.02], body, STEEL),
    box([0.018, 0.018, 0.02], [0, 0.127, 0.123], '#111214', STEEL),
    box([0.028, 0.03, 0.12], [0, 0.096, 0.0], body, STEEL),
    box([0.028, 0.1, 0.045], [0, 0.048, -0.055], grip, { rotation: [-12, 0, 0] }),
    box([0.01, 0.028, 0.045], [0, 0.07, 0.0], '#111214'),
  ];
  if (top) parts.push(top);
  return { parts, grip: [0, 0.06, -0.055], aim_axis: '+z' };
}

export const BUILTIN = {
  pistol: handgun({}),
  rifle: gun({ len: 0.5 }),
  smg: gun({ len: 0.3, stock: false }),
  shotgun: gun({ len: 0.55, mag: false, pump: true, barrel: 0.03, grip: '#5a3b22' }),
  sniper: gun({ len: 0.7, scope: true, barrel: 0.018, body: '#33382f' }),
  rocket_launcher: {
    parts: [
      cyl([0.12, 0.95, 0.12], [0, 0.17, 0.05], '#4b5a3a', ALONG_Z),
      cyl([0.15, 0.1, 0.15], [0, 0.17, 0.55], '#3a4630', ALONG_Z),
      { shape: 'cone', size: [0.16, 0.14, 0.16], position: [0, 0.17, -0.48], rotation: [90, 0, 0], color: '#2d3526' },
      box([0.035, 0.11, 0.045], [0, 0.065, -0.02], '#22241f', { rotation: [-12, 0, 0] }),
      box([0.03, 0.05, 0.08], [0, 0.25, 0.1], '#22241f'),
    ],
    grip: [0, 0.07, -0.02],
    aim_axis: '+z',
  },
  grenade: {
    parts: [ball([0.095, 0.115, 0.095], [0, 0.058, 0], '#3d5a36', { roughness: 0.6 }), cyl([0.035, 0.03, 0.035], [0, 0.125, 0], '#8d8f86', STEEL), box([0.012, 0.07, 0.03], [0.03, 0.1, 0], '#8d8f86', STEEL)],
    grip: [0, 0.058, 0],
    aim_axis: '+z',
  },
  snowball: { parts: [ball([0.12, 0.12, 0.12], [0, 0.06, 0], '#f4f8ff', { roughness: 0.9 })], grip: [0, 0.06, 0], aim_axis: '+z' },
  bow: {
    parts: [
      box([0.03, 0.34, 0.03], [0, 0.5, 0], '#6b4423'),
      box([0.028, 0.34, 0.028], [0, 0.8, -0.07], '#6b4423', { rotation: [-24, 0, 0] }),
      box([0.028, 0.34, 0.028], [0, 0.2, -0.07], '#6b4423', { rotation: [24, 0, 0] }),
      cyl([0.006, 0.94, 0.006], [0, 0.5, -0.14], '#e6dfcf'),
    ],
    grip: [0, 0.5, 0],
    aim_axis: '+z',
  },
  sword: {
    parts: [
      box([0.05, 0.78, 0.012], [0, 0.6, 0], '#cfd6dd', STEEL),
      { shape: 'pyramid', size: [0.05, 0.08, 0.012], position: [0, 1.03, 0], color: '#cfd6dd', ...STEEL },
      box([0.2, 0.03, 0.04], [0, 0.2, 0], '#8a6a2a', STEEL),
      cyl([0.034, 0.16, 0.034], [0, 0.105, 0], '#3b2616'),
      ball([0.05, 0.05, 0.05], [0, 0.025, 0], '#8a6a2a', STEEL),
    ],
    grip: [0, 0.1, 0],
    aim_axis: '+y',
  },
  bat: {
    parts: [cyl([0.07, 0.55, 0.07], [0, 0.6, 0], '#b98a52'), cyl([0.045, 0.34, 0.045], [0, 0.17, 0], '#a87c48'), cyl([0.06, 0.025, 0.06], [0, 0.012, 0], '#8f683a')],
    grip: [0, 0.12, 0],
    aim_axis: '+y',
  },
  flashlight: {
    parts: [
      cyl([0.04, 0.17, 0.04], [0, 0.03, 0], '#24262a', { ...STEEL, ...ALONG_Z }),
      cyl([0.06, 0.05, 0.06], [0, 0.03, 0.105], '#34373d', { ...STEEL, ...ALONG_Z }),
      cyl([0.05, 0.006, 0.05], [0, 0.03, 0.132], '#fff6d8', { ...ALONG_Z, emissive: '#fff0c0', emissive_intensity: 2 }),
    ],
    grip: [0, 0.03, -0.02],
    aim_axis: '+z',
  },
  paint_gun: handgun({ body: '#e8e8ee', grip: '#ff3da5', top: ball([0.07, 0.07, 0.07], [0, 0.18, -0.01], '#ff3da5', { opacity: 0.85 }) }),
  water_gun: handgun({ body: '#27b4e8', grip: '#ff8a1f', top: box([0.045, 0.06, 0.1], [0, 0.175, -0.02], '#9be3ff', { opacity: 0.7 }) }),
  magic_wand: {
    parts: [
      cyl([0.022, 0.34, 0.022], [0, 0.17, 0], '#3a2717'),
      { shape: 'octahedron', size: [0.07, 0.09, 0.07], position: [0, 0.385, 0], color: '#b98cff', emissive: '#a070ff', emissive_intensity: 3 },
    ],
    grip: [0, 0.06, 0],
    aim_axis: '+y',
  },
};
