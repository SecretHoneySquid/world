// Destruction, the data both halves share (docs/destruction.md): materials, how much health a thing
// has and how much of a hit it takes, blast falloff, seeds. Pure data and plain functions: the
// browser (destruction.js) and the server (server/destruction.js) import this file and so agree.

/**
 * Materials. hp: health of a thing 1 m big (scaled by size^grow); resist: power taken off every
 * hit (metal shrugs off small arms: it dents, and breaks only under heavy force); breaks: how it
 * goes (shatter: many small shards; splinter: long pieces; crumble: chunks and dust; dent: bends,
 * wrecked at 0; tear: soft things sag and tear; fall: plants fall over); cap: the color of cut faces;
 * density kg/m^3 (debris mass); cells: fracture pieces for a thing 1 m big.
 */
export const MATERIALS = {
  glass: { hp: 6, grow: 0.6, resist: 0, breaks: 'shatter', cap: '#cfe3ea', density: 2500, cells: 18 },
  ceramic: { hp: 12, grow: 0.8, resist: 0, breaks: 'shatter', cap: '#ebe4d8', density: 2000, cells: 12 },
  plastic: { hp: 30, grow: 0.9, resist: 2, breaks: 'crumble', cap: '#d9d6cf', density: 950, cells: 6 },
  wood: { hp: 60, grow: 1.1, resist: 4, breaks: 'splinter', cap: '#c79c6b', density: 600, cells: 10 },
  stone: { hp: 220, grow: 1.1, resist: 10, breaks: 'crumble', cap: '#8f8b84', density: 2600, cells: 14 },
  concrete: { hp: 200, grow: 1.1, resist: 10, breaks: 'crumble', cap: '#a9a69f', density: 2400, cells: 14 },
  brick: { hp: 170, grow: 1.1, resist: 8, breaks: 'crumble', cap: '#9b5b45', density: 1900, cells: 14 },
  metal: { hp: 200, grow: 1, resist: 30, breaks: 'dent', cap: '#5f6368', density: 7800, cells: 4 },
  fabric: { hp: 40, grow: 0.9, resist: 0, breaks: 'tear', cap: '#ddd3c3', density: 300, cells: 5 },
  plant: { hp: 25, grow: 0.5, resist: 0, breaks: 'fall', cap: '#7c5d3b', density: 700, cells: 4 },
};
export const MATERIAL_IDS = Object.keys(MATERIALS);

/** Limits the server enforces (and clients may assume). */
export const LIMITS = {
  blastRadius: 60, // m
  blastPower: 5000,
  hitPower: 5000,
  hits: 24, // marks kept per record (oldest dropped)
  dataBytes: 16384, // a record's data, serialized
  playerBlasts: 4, // per second and player
  playerHits: 60, // per second and player
  scriptBlasts: 4, // per second and world
  scriptHits: 30, // per second and world
};

// ---- seeds -------------------------------------------------------------------------------------

/** A uint32 hash of any values (strings, numbers): the same on every machine. */
export function seedOf(...values) {
  let h = 0x811c9dc5;
  const s = values.map((v) => (typeof v === 'number' ? v.toFixed(3) : String(v))).join('|');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Seeded random numbers in [0, 1) (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- health and damage -------------------------------------------------------------------------

/** Full health of a thing of this material, size = its biggest dimension in meters. */
export function hpFor(mat, size = 1) {
  const m = MATERIALS[mat] ?? MATERIALS.wood;
  const s = Math.min(40, Math.max(0.2, Number.isFinite(size) ? size : 1));
  return Math.max(1, Math.round(m.hp * s ** m.grow));
}

/** Health a hit of `power` takes from this material (resistance off; blasts push through half of it). */
export function damageFor(mat, power, src = 'shot') {
  const m = MATERIALS[mat] ?? MATERIALS.wood;
  const resist = src === 'blast' ? m.resist / 2 : m.resist;
  return Math.max(0, (Number(power) || 0) - resist);
}

/** Power of a blast (w at its center, radius r) at distance d. */
export function falloff(w, r, d) {
  if (!(d < r)) return 0;
  return w * Math.max(0, 1 - Math.max(0, d) / r) ** 1.3;
}

// ---- what a thing is made of -------------------------------------------------------------------

// Checked in order; the first that matches names the material. Words of the name, tags, kind.
const RULES = [
  // What it says it is made of comes first ("wooden wall", "glass table", "stone bench").
  ['glass', /\b(glass|crystal glass)\b/],
  ['wood', /\b(wood(en)?|timber|oak|pine|plank)\b/],
  ['metal', /\b(metal(lic)?|steel|iron|chrome|brass|copper|bronze|alumin(i)?um)\b/],
  ['stone', /\b(stone|marble|granite|rock)\b/],
  ['concrete', /\b(concrete|cement)\b/],
  ['brick', /\bbricks?\b/],
  ['plastic', /\bplastic\b/],
  ['ceramic', /\b(ceramic|porcelain|clay|terracotta)\b/],
  ['fabric', /\b(fabric|cloth|leather|velvet|upholstered|plush)\b/],
  ['plant', /\b(trees?|plants?|bush(es)?|shrubs?|flowers?|ferns?|grass|hedges?|palms?|mushrooms?|cact(us|i)|reeds?|vines?|saplings?|leaves|foliage|bamboo|snag)\b/],
  ['glass', /\b(glass|window(pane)?s?|panes?|mirrors?|bottles?|aquarium|fish ?tank|vitrine|display case|chandeliers?|light ?bulbs?|lantern|jar)\b/],
  ['ceramic', /\b(vases?|pots?|pottery|ceramics?|porcelain|bowls?|plates?|cups?|mugs?|teapots?|tea set|jugs?|urns?|amphora|toilets?|sinks?|tiles?|figurines?|planters?)\b/],
  ['metal', /\b(metal|steel|iron|tin|alumin(i)?um|cars?|vehicles?|trucks?|vans?|suvs?|bus|taxis?|ambulance|police car|pickup|tractors?|planes?|aircraft|helicopters?|ships?|boats?|submarines?|tanks?|ufos?|robots?|machines?|machinery|engines?|generators?|fridges?|refrigerators?|stoves?|ovens?|washing machine|safes?|lockers?|anvils?|cannons?|hydrants?|street ?lamps?|lamp ?posts?|signs?|signposts?|mailbox|post ?box|trash ?cans?|bins?|dumpsters?|containers?|pipes?|barrels? of oil|oil drums?|drums?|swords?|shields?|axes?|maces?|hammers?|pans?|kettles?|cans?|jerrycans?|payphones?|radiators?|fans?|bikes?|bicycles?|motorcycles?|scooters?|rails?|girders?|pylons?|antennas?|satellites?|rockets?|spaceships?|guns?|rifles?|pistols?|weapons?|tools?|wrench|crowbar|shovels?|pickaxes?|ladders? of metal|cash register|clock tower)\b/],
  ['stone', /\b(stones?|rocks?|boulders?|cliffs?|statues?|sculptures?|monuments?|pillars?|columns?|obelisks?|fountains?|wells?|ruins?|tombs?|gravestones?|headstones?|marble|granite|altars?|menhirs?|cairns?|castles?|towers?|lighthouses?|pebbles?|crystals?|gems?)\b/],
  ['concrete', /\b(concrete|cement|barriers?|bunkers?|blocks?|slabs?|curbs?|kerbs?|jersey|pavement|planters? of concrete)\b/],
  ['brick', /\b(bricks?|chimneys?|fireplaces?|walls?|ovens? of brick|kilns?)\b/],
  ['fabric', /\b(fabric|cloth|sofas?|couch(es)?|armchairs?|beds?|mattress(es)?|pillows?|cushions?|curtains?|drapes?|rugs?|carpets?|tents?|flags?|banners?|sacks?|bags?|ottomans?|beanbags?|clothes|towels?|blankets?|hammocks?|sleeping bag|teddy|plush|stuffed|trash bags?|sails?|awnings?|umbrellas?|parasols?)\b/],
  ['plastic', /\b(plastic|toys?|balls?|buckets?|laptops?|computers?|monitors?|tvs?|televisions?|screens?|phones?|radios?|keyboards?|consoles?|printers?|appliances?|watering can|cones?|traffic cones?|helmets?|crates? of plastic|chairs? of plastic|cooler)\b/],
  ['wood', /\b(wood(en)?|timber|planks?|logs?|stumps?|crates?|boxe?s?|chests?|barrels?|tables?|chairs?|benches?|stools?|desks?|shelf|shelves|bookshelf|bookcases?|cabinets?|cupboards?|wardrobes?|dressers?|nightstands?|drawers?|doors?|gates?|fences?|ladders?|carts?|wagons?|houses?|cabins?|barns?|sheds?|huts?|cottages?|taverns?|piano|guitars?|instruments?|branches|bats?|brooms?|paintings?|frames?|picnic|signs? of wood|easels?|beams?|posts?|pallets?|baskets?|books?|spellbooks?|clocks?|boats? of wood|rafts?|docks?|piers?|bridges?|stairs?)\b/],
];

const CATEGORY = { nature: 'stone', buildings: 'brick', vehicles: 'metal', scifi: 'metal', props: 'wood', stylized: 'wood' };

/**
 * Best guess of what a thing is made of: its name, tags and kind (catalog kind / category), else
 * the category, else wood. Part-built things also pass their parts: mostly see-through parts make
 * it glass, mostly metallic ones metal (only when the words say nothing).
 */
export function materialOf({ name = '', tags = [], category = '', kind = '', asset = '', prefab = '', parts = null } = {}) {
  // The name says most ("sofa" is fabric even when its tags mention the wooden frame); then the
  // catalog kind; the library's tags last.
  const norm = (list) => ` ${list.filter(Boolean).join(' ')} `.toLowerCase().replace(/[_-]+/g, ' ');
  for (const words of [norm([name, prefab]), norm([kind]), norm(Array.isArray(tags) ? tags : [])]) {
    if (words.trim()) for (const [mat, re] of RULES) if (re.test(words)) return mat;
  }
  if (Array.isArray(parts) && parts.length) {
    const n = parts.length;
    if (parts.filter((p) => (p.opacity ?? 1) < 0.7).length > n / 2) return 'glass';
    if (parts.filter((p) => (p.metalness ?? 0) > 0.6).length > n / 2) return 'metal';
  }
  if (CATEGORY[category]) return CATEGORY[category];
  if (/^(pk|sf|ov|pp|si|ph):/.test(asset) && /rock|stone|cliff/.test(asset)) return 'stone';
  return 'wood';
}

/** Material of one part of a part-built thing: see-through parts are glass, shiny metallic ones metal. */
export function partMaterial(p, fallback) {
  if ((p?.opacity ?? 1) < 0.7) return 'glass';
  if ((p?.metalness ?? 0) > 0.6) return 'metal';
  return fallback;
}

/**
 * Whether a placed object can be damaged by the destruction system at all. Characters, creatures,
 * animals and people keep the health system of server/equip.js; held items, templates and things
 * a rule hid are left alone.
 */
export function breakable(e) {
  if (!e || e.kind !== 'object' || e.template || e.character || e.tool || e.state?.held_by || e.state?.gone) return false;
  if (typeof e.asset === 'string' && e.asset.startsWith('sc:')) return false; // photoreal scans (splat.js) do not break (yet)
  if (e.behavior && e.behavior.type !== 'none') return false;
  if ((e.tags ?? []).some((t) => /animal|person|creature|character|people|human/.test(t))) return false;
  return true;
}

/** How a broken thing looks: 'fracture' (cut into pieces), 'wreck' (cars, machines), 'fall' (plants), 'tear' (soft). */
export function breakStyle(e, mat) {
  const b = MATERIALS[mat]?.breaks;
  const t = e?.interact?.type;
  if (b === 'fall') return 'fall';
  if (b === 'tear') return 'tear';
  if (b === 'dent' || t === 'vehicle' || t === 'mount' || t === 'mover' || e?.interact?.control) return 'wreck';
  return 'fracture';
}
