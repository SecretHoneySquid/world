#!/usr/bin/env node
// Builds the asset showroom: the session "showroom" (data/sessions/showroom.json, open /s/showroom)
// with every library asset laid out to walk around and inspect.
//
//   npm run showroom            regenerate the session
//   npm run showroom -- --plan  print the layout and counts, write nothing
//   npm run showroom -- --online  place library models through create_object itself (needs the
//                               network: it asks Poly Haven / Sketchfab about every model)
//
// What is in it:
//   - every entry of the vetted catalogs (server/catalog/*.json, pack-*.json included);
//   - the curated POOLS (server/curated.js);
//   - a row of John / Jane Doe character variants (the `character` field).
// Only models already on this machine are placed (data/assets, data/packs): Sketchfab downloads
// are limited per day, so models not downloaded yet are skipped and listed.
//
// Layout (flat ground, spawn at the south entrance [0, 80], looking north):
//   - a central avenue runs north; aisles cross it, one or more per category, with a sign gate
//     at each. Models stand in two rows per aisle, on both sides of the avenue, sorted by kind,
//     spaced by their footprint (and their label), all facing the aisle;
//   - big things (buildings, ships, cliffs, large trees: over BIG meters wide) stand in a ring
//     around the aisles, facing in;
//   - animated creatures and people stand idle; a few demo ones by the entrance walk in circles.
//
// The world is written with the server's own code: tool calls through runTool (builder.js), so
// every input is validated. Library models that are already downloaded take a local path with
// the same schema check and the same automatic interactions, because create_object would ask
// Poly Haven / Sketchfab about each of them over the network (--online does exactly that).
// A server that already has the showroom open keeps its own copy: restart it after regenerating.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import * as THREE from 'three';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT); // the server modules find data/ from the working directory

const { catalog, POOLS, BLOCKED } = await import('../server/curated.js');
const { isCached } = await import('../server/assets.js');
const { parseAsset, packModelFile, packMeta, safeNode } = await import('../server/packs.js');
const { autoInteract } = await import('../server/interact.js');
const { TOOLS } = await import('../server/tools.js');
const { runTool } = await import('../server/builder.js');
const { getSession } = await import('../server/session.js');
const { measure } = await import('./packs/gltf.mjs');

const args = new Set(process.argv.slice(2));
const PLAN = args.has('--plan');
const ONLINE = args.has('--online');
const SESSION = 'showroom';

// ---- layout numbers (meters) ----------------------------------------------------------
const SPAWN_Z = 80; // the client's default start is [0, 25, 80] looking north (-Z)
const AVENUE = 5; // half width of the central avenue
const WALK = 2.5; // half width of an aisle's walkway
const SEGMENT = 62; // longest row on one side of the avenue
const BIG = 9; // wider or deeper than this: outer ring
const FIRST_Z = 48; // south edge of the first aisle
const LABEL_RANGE = 40;

const GROUPS = [
  ['nature', 'Nature', '#2f6b3a'],
  ['animals', 'Animals', '#8a5a2b'],
  ['people', 'People', '#2b5c8a'],
  ['vehicles', 'Vehicles', '#8a2b2b'],
  ['buildings', 'Buildings', '#6b5a4a'],
  ['props', 'Props', '#5a2b8a'],
  ['stylized', 'Stylized sets', '#8a2b6e'],
  // packs: one group per pack, added below
  ['pools', 'Curated pools', '#2b8a80'],
  ['characters', 'John & Jane Doe', '#3a3f8a'],
];

// ---- collect ------------------------------------------------------------------------

const fileOf = (asset) => {
  const p = parseAsset(asset);
  if (p.src === 'sf') return path.resolve('data', 'assets', 'sf', p.id, 'model.glb');
  if (p.src === 'ph') return path.resolve('data', 'assets', 'ph', 'models', p.id, `${p.id}_1k.gltf`);
  if (p.src === 'pk') return packModelFile(p.pack, p.item);
  return null;
};

const measured = new Map(); // file -> measure() result or null
function sizeOf(asset, height) {
  // Footprint in meters at the placed height: { w (left-right), d (front-back), h }, and the bytes a browser fetches.
  const file = fileOf(asset);
  if (!file) return null;
  if (!measured.has(file)) {
    try {
      measured.set(file, measure(file));
    } catch (err) {
      measured.set(file, null);
      broken.push(`${asset}: cannot be read (${err.message.slice(0, 80)})`);
    }
  }
  const m = measured.get(file);
  if (!m) return null;
  const { node } = parseAsset(asset);
  const box = node ? m.top?.find((t) => safeNode(t.name) === node)?.box ?? m.box : m.box;
  const s = box.getSize(new THREE.Vector3());
  if (!(s.y > 0) || ![s.x, s.y, s.z].every(Number.isFinite)) return null;
  const k = height ? height / s.y : 1;
  return { w: s.x * k, d: s.z * k, h: s.y * k, native: s.y, bytes: m.bytes, missing: m.missing ?? [] };
}

const broken = [];
const skipped = [];
const stylizedIds = new Set();
try {
  for (const e of JSON.parse(fs.readFileSync(path.join('server', 'catalog', 'stylized.json'), 'utf8'))) stylizedIds.add(e.asset);
} catch {}

const groups = new Map(GROUPS.map(([id, title, color]) => [id, { id, title, color, items: [] }]));
const packGroups = new Map();
const groupFor = (e) => {
  if (e.asset.startsWith('pk:')) {
    const pack = parseAsset(e.asset).pack;
    if (!packGroups.has(pack)) packGroups.set(pack, { id: `pack_${pack}`, title: `Pack: ${packMeta(pack)?.name ?? pack}`, color: '#8a6a2b', items: [] });
    return packGroups.get(pack);
  }
  if (stylizedIds.has(e.asset)) return groups.get('stylized');
  return groups.get(String(e.category ?? '').toLowerCase()) ?? groups.get('props');
};

let seq = 0;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'x';
const short = (s, n = 30) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function addModel(group, e, { kind = e.kind ?? '', prefix = '' } = {}) {
  if (!isCached(e.asset)) return skipped.push(`${e.asset}  ${e.name} (not downloaded)`);
  const size = sizeOf(e.asset, e.height ?? null);
  if (size?.missing.length) broken.push(`${e.asset} ${e.name}: missing files ${size.missing.slice(0, 3).join(', ')}`);
  const h = e.height ?? size?.h ?? 1.5;
  let w = size?.w ?? h * 0.6, d = size?.d ?? h * 0.6;
  const vehicle = String(e.category).toLowerCase() === 'vehicles';
  const living = !!e.animated;
  // Vehicles are turned nose-forward (align_long); creatures are turned by their measured
  // facing, which may be sideways: give those the larger extent both ways.
  if (vehicle) [w, d] = [Math.min(w, d), Math.max(w, d)];
  else if (living || (e.yaw ?? 0) % 180 !== 0) w = d = Math.max(w, d);
  const input = { id: `sr_${prefix}${slug(e.name)}_${(seq++).toString(36)}`, name: e.name, asset: e.asset, height: e.height };
  if (!input.height) delete input.height;
  if (e.interact) input.interact = structuredClone(e.interact);
  // A static model that the catalog says faces another way; vehicles and animated models are
  // turned by the game itself (nose_back / align_long, measured facing).
  if (e.yaw && !living && !(vehicle && h <= 6)) input.facing_offset = e.yaw;
  group.items.push({ name: e.name, kind, w, d, h, input, asset: e.asset, bytes: size?.bytes ?? 0, entry: e });
}

for (const e of catalog()) addModel(groupFor(e), e);
for (const [pool, list] of Object.entries(POOLS)) {
  for (const c of list) {
    if (BLOCKED.includes(c.asset)) continue;
    const known = catalog().find((e) => e.asset === c.asset);
    addModel(groups.get('pools'), { ...(known ?? {}), asset: c.asset, name: c.name, height: c.height, category: known?.category ?? (pool === 'car' ? 'vehicles' : pool), animated: known?.animated ?? (['walker', 'dog'].includes(pool) ? {} : null), yaw: c.yaw ?? known?.yaw }, { kind: pool, prefix: 'pool_' });
  }
}

// John / Jane Doe variants (server/characters.js; ids from data/characters/mh).
const G = 'macrodetails/', U = 'macrodetails-universal/', H = 'macrodetails-height/Height';
const ethnic = (a, s, c) => ({ [`${G}African`]: a, [`${G}Asian`]: s, [`${G}Caucasian`]: c });
const CHARACTERS = [
  ['John Doe (preset)', { base: 'john' }],
  ['Jane Doe (preset)', { base: 'jane' }],
  ['Marcus: tall, athletic', { base: 'john', modifiers: { [`${U}Muscle`]: 0.8, [H]: 0.7, ...ethnic(1, 0, 0) }, skin: 'young_african_male', eyes: 'brown', hair: 'short02', hair_color: '#15100c', clothes: ['male_casualsuit01', 'shoes06'] }],
  ['Mei: petite', { base: 'jane', modifiers: { [H]: 0.25, [`${U}Weight`]: 0.4, ...ethnic(0, 1, 0) }, skin: 'young_asian_female', eyes: 'brown', hair: 'bob01', hair_color: '#0d0b0b', clothes: ['female_sportsuit01', 'shoes05'] }],
  ['Walter: older, heavier', { base: 'john', modifiers: { [`${G}Age`]: 0.8, [`${U}Weight`]: 0.75, [`${U}Muscle`]: 0.35 }, skin: 'old_caucasian_male', eyes: 'grey', hair: 'short02', hair_color: '#c9c9c9', clothes: ['male_casualsuit06', 'shoes06'] }],
  ['Amara: tall', { base: 'jane', modifiers: { [H]: 0.66, [`${U}Muscle`]: 0.6, ...ethnic(1, 0, 0) }, skin: 'young_african_female', eyes: 'brown', hair: 'ponytail01', hair_color: '#120d0a', clothes: ['female_casualsuit01', 'shoes05'] }],
  ['Kenji: slim', { base: 'john', modifiers: { [`${U}Weight`]: 0.25, [H]: 0.45, ...ethnic(0, 1, 0) }, skin: 'young_asian_male', eyes: 'brown', hair: 'short02', hair_color: '#0b0a0a', clothes: ['male_casualsuit01', 'shoes06'] }],
  ['Ingrid: older', { base: 'jane', modifiers: { [`${G}Age`]: 0.78, [`${U}Weight`]: 0.6 }, skin: 'old_caucasian_female', eyes: 'lightblue', hair: 'bob01', hair_color: '#d8d4cc', clothes: ['female_casualsuit01', 'shoes05'] }],
  ['Diego: stocky', { base: 'john', modifiers: { [H]: 0.3, [`${U}Weight`]: 0.7, [`${U}Muscle`]: 0.7 }, skin: 'tone_tan', eyes: 'brownlight', hair: 'short02', hair_color: '#2a1b10', clothes: ['male_casualsuit06', 'shoes06'] }],
  ['Sofia: redhead runner', { base: 'jane', modifiers: { [`${U}Muscle`]: 0.65, [`${U}Weight`]: 0.4 }, skin: 'tone_fair', eyes: 'green', hair: 'ponytail01', hair_color: '#a5451f', clothes: ['female_sportsuit01', 'shoes05'] }],
  ['Bob: bald, middle-aged', { base: 'john', modifiers: { [`${G}Age`]: 0.68, [`${U}Weight`]: 0.62 }, skin: 'middleage_caucasian_male', eyes: 'blue', hair: 'none', clothes: ['male_casualsuit01', 'shoes06'] }],
];
const haveCharacters = fs.existsSync(path.join('data', 'characters', 'mh', 'modifiers.json'));
if (haveCharacters) {
  for (const [name, character] of CHARACTERS) {
    groups.get('characters').items.push({ name, kind: character.base, w: 0.9, d: 0.9, h: 1.8, input: { id: `sr_char_${slug(name)}`, name, character }, bytes: 0 });
  }
} else skipped.push('John / Jane Doe characters (data/characters/mh is not built: npm run build:characters)');

const order = [...GROUPS.slice(0, 7).map(([id]) => groups.get(id)), ...[...packGroups.values()].sort((a, b) => a.title.localeCompare(b.title)), groups.get('pools'), groups.get('characters')].filter((g) => g.items.length);

// ---- lay out --------------------------------------------------------------------------

const labelSize = (h) => Math.min(0.6, Math.max(0.2, 0.17 + 0.03 * h));
/** Width of a label plate (entities.js labelSprite: about 0.37 line heights per character plus padding). */
const labelWidth = (text, size) => (text.length * 0.37 + 0.75) * size;

for (const g of order) {
  for (const it of g.items) {
    it.big = Math.max(it.w, it.d) > BIG;
    it.text = short(it.name, it.big ? 44 : 30);
    it.size = it.big ? Math.min(1.6, Math.max(0.7, 0.4 + 0.035 * it.h)) : labelSize(it.h);
    const gap = Math.min(2.5, Math.max(0.7, it.w * 0.3));
    it.slot = it.big ? it.w + 5 : Math.max(it.w + gap, labelWidth(it.text, it.size) + 0.25, 1.4);
  }
  // By kind, in the order the kinds first appear.
  const kinds = [...new Set(g.items.map((it) => it.kind))];
  g.items.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
}

const placements = []; // { it, x, z, rot, label }
const signs = []; // create_object inputs
const aisles = []; // for the report
let cursor = FIRST_Z;

for (const g of order) {
  const small = g.items.filter((it) => !it.big);
  if (!small.length) continue;
  const total = small.reduce((n, it) => n + it.slot, 0);
  const count = Math.max(1, Math.ceil(total / (SEGMENT * 4)));
  const perAisle = total / count;
  let i = 0;
  for (let a = 0; a < count; a++) {
    // This aisle's share, then half of it west of the avenue and half east.
    const mine = [];
    for (let len = 0; i < small.length && (a === count - 1 || len + small[i].slot / 2 < perAisle); i++) (len += small[i].slot), mine.push(small[i]);
    if (!mine.length) continue;
    const half = mine.reduce((n, it) => n + it.slot, 0) / 2;
    const sides = [[], []];
    for (let len = 0, k = 0; k < mine.length; k++) (sides[len + mine[k].slot / 2 < half ? 0 : 1].push(mine[k])), (len += mine[k].slot);
    // Within a side, each next model goes to the shorter of the two rows (north / south).
    const rows = []; // { side: -1 | 1, north: bool, list: [{ it, at }], len }
    for (const [s, list] of sides.entries()) {
      const pair = [{ side: s ? 1 : -1, north: true, list: [], len: 0 }, { side: s ? 1 : -1, north: false, list: [], len: 0 }];
      for (const it of list) {
        const row = pair[0].len <= pair[1].len ? pair[0] : pair[1];
        row.list.push({ it, at: row.len + it.slot / 2 });
        row.len += it.slot;
      }
      rows.push(...pair);
    }
    const depth = (north) => Math.max(1, ...rows.filter((r) => r.north === north).flatMap((r) => r.list.map(({ it }) => it.d)));
    const zc = cursor - depth(false) - WALK;
    for (const row of rows) {
      for (const [n, { it, at }] of row.list.entries()) {
        const x = row.side * (AVENUE + 1.5 + at);
        const z = row.north ? zc - WALK - it.d / 2 : zc + WALK + it.d / 2;
        // Front (+Z of the model) toward the walkway: the north row looks south (0), the south row north (180).
        placements.push({ it, x, z, rot: row.north ? 0 : 180, lift: n % 2 ? it.size * 1.25 : 0 });
      }
    }
    const title = count > 1 ? `${g.title} ${a + 1}/${count}` : g.title;
    signs.push(gate(`sr_sign_${slug(g.id)}_${a + 1}`, zc - WALK - 0.4, `${title.toUpperCase()}  ·  ${mine.length}`, g.color, 1.1, 5.2));
    aisles.push({ title, z: Math.round(zc), models: mine.length, kinds: [...new Set(mine.map((it) => it.kind))] });
    cursor = zc - WALK - depth(true) - 2.5;
  }
}
const northEdge = cursor;

// The ring: big things around the aisles, fronts on a circle, facing its center.
const bigs = order.flatMap((g) => g.items.filter((it) => it.big).map((it) => ({ it, g })));
const center = { x: 0, z: (SPAWN_Z + northEdge) / 2 };
const blockRadius = Math.hypot(AVENUE + 1.5 + SEGMENT + 8, (SPAWN_Z - northEdge) / 2 + 6);
const GAP_DEG = 16; // open toward the entrance (south)
let ringR = 0;
if (bigs.length) {
  const arc = bigs.reduce((n, b) => n + b.it.slot, 0) + 12 * new Set(bigs.map((b) => b.g.id)).size;
  ringR = Math.max(blockRadius + 14, arc / ((2 * Math.PI * (360 - GAP_DEG * 2)) / 360));
  let a = (GAP_DEG * Math.PI) / 180;
  let last = null;
  for (const { it, g } of bigs) {
    if (g !== last) {
      const n = bigs.filter((b) => b.g === g).length;
      a += 6 / ringR;
      signs.push(post(`sr_sign_ring_${slug(g.id)}`, center.x + Math.sin(a) * (ringR - 5), center.z + Math.cos(a) * (ringR - 5), `BIG ${g.title.toUpperCase()}  ·  ${n}`, g.color, 1.3, 6));
      a += 6 / ringR;
      last = g;
    }
    a += it.slot / 2 / ringR;
    const r = ringR + it.d / 2;
    placements.push({ it, x: center.x + Math.sin(a) * r, z: center.z + Math.cos(a) * r, rot: ((a * 180) / Math.PI + 180) % 360, lift: 0, ring: true });
    a += it.slot / 2 / ringR;
  }
}
const outer = ringR + Math.max(0, ...bigs.map((b) => b.it.d)) + 20 || blockRadius + 30;

function gate(id, z, text, color, size, y) {
  // Two posts and a beam across the avenue, the sign above the beam.
  const postPart = (x) => ({ shape: 'box', size: [0.3, y - 0.2, 0.3], position: [x, (y - 0.2) / 2, 0], color: '#3a3f47', roughness: 0.6 });
  return {
    id, name: `Sign: ${text}`, position: [0, 0, Math.round(z * 100) / 100], interact: { type: 'none' },
    parts: [postPart(-AVENUE - 0.4), postPart(AVENUE + 0.4), { shape: 'box', size: [AVENUE * 2 + 1.1, 0.35, 0.35], position: [0, y - 0.2, 0], color, roughness: 0.5 }],
    label: { text, size, y: y + 0.15, range: 220, color },
  };
}
function post(id, x, z, text, color, size, y) {
  return {
    id, name: `Sign: ${text.split('\n')[0]}`, position: [x, 0, z], interact: { type: 'none' },
    parts: [{ shape: 'cylinder', size: [0.22, y, 0.22], position: [0, y / 2, 0], color: '#3a3f47', roughness: 0.6 }, { shape: 'box', size: [1.2, 0.25, 0.25], position: [0, y - 0.1, 0], color, roughness: 0.5 }],
    label: { text, size, y: y + 0.15, range: size > 1 ? 260 : 60, color },
  };
}

// ---- demo walkers by the entrance -----------------------------------------------------

const demos = [];
{
  const all = order.flatMap((g) => g.items);
  const pick = (test) => all.find((it) => it.entry?.animated?.walk && test(it));
  const wanted = [
    pick((it) => it.kind === 'dog'),
    pick((it) => it.kind === 'walker' || (it.entry.category === 'people' && it.entry.style === 'realistic')),
    pick((it) => ['deer', 'elk', 'fox', 'cow', 'moose'].includes(it.kind)),
  ].filter(Boolean);
  const spots = [[-16, 70], [16, 70], [-27, 64], [27, 64]];
  for (const it of wanted) {
    const [x, z] = spots[demos.length];
    const speed = Math.min(2, Math.max(0.5, it.entry.animated.walk_speed ?? 1.2));
    demos.push({ id: `sr_demo_${demos.length + 1}`, name: it.name, asset: it.asset, height: it.input.height, position: [x, 0, z], interact: { type: 'none' }, behavior: { type: 'circle', radius: 3, speed }, label: { text: `${short(it.name, 24)} (walking demo)`, size: 0.24, y: it.h + 0.3, range: 60 } });
  }
  if (haveCharacters) {
    const [x, z] = spots[demos.length];
    demos.push({ id: `sr_demo_${demos.length + 1}`, name: 'Jane Doe', character: { base: 'jane', clothes: ['female_sportsuit01', 'shoes05'] }, position: [x, 0, z], interact: { type: 'none' }, behavior: { type: 'circle', radius: 3, speed: 1.4 }, label: { text: 'Jane Doe (walking demo)', size: 0.24, y: 2.05, range: 60 } });
  }
}

// ---- report so far ----------------------------------------------------------------------

const allItems = order.flatMap((g) => g.items);
const files = new Map(); // model file -> bytes (each file is downloaded once, however often it is placed)
for (const it of [...allItems, ...demos.map((d) => allItems.find((x) => x.asset === d.asset)).filter(Boolean)]) if (it.asset) files.set(fileOf(it.asset), it.bytes);
const modelBytes = [...files.values()].reduce((n, b) => n + b, 0);
const dirBytes = (dir) => {
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (f.isFile()) n += fs.statSync(path.join(f.parentPath ?? f.path, f.name)).size;
  } catch {}
  return n;
};
const characterBytes = haveCharacters ? dirBytes(path.join('data', 'characters', 'mh')) : 0;
const mb = (b) => `${(b / 1e6).toFixed(0)} MB`;

function report(placed) {
  console.log(`\nAsset showroom: /s/${SESSION}`);
  console.log(`  ${allItems.length} exhibits in ${aisles.length} aisles, ${bigs.length} of them in the outer ring (radius ${Math.round(ringR)} m around [${center.x}, ${Math.round(center.z)}]); ${demos.length} walking demos; ${signs.length} signs.`);
  for (const g of order) {
    const kinds = new Map();
    for (const it of g.items) kinds.set(it.kind, (kinds.get(it.kind) ?? 0) + 1);
    console.log(`  ${g.title}: ${g.items.length}${g.items.some((it) => it.big) ? ` (${g.items.filter((it) => it.big).length} big, in the ring)` : ''}  [${[...kinds].map(([k, n]) => (n > 1 ? `${k} ${n}` : k)).join(', ')}]`);
  }
  console.log(`  Aisles, south to north: ${aisles.map((a) => `${a.title} (z ${a.z}, ${a.models})`).join('; ')}`);
  console.log(`  Download if everything were loaded: ${mb(modelBytes)} in ${files.size} model files${characterBytes ? `, plus about ${mb(characterBytes)} of character data` : ''}. Models load within about 120 m and unload beyond 180 m.`);
  if (skipped.length) console.log(`  Skipped (${skipped.length}):\n    ${skipped.join('\n    ')}`);
  if (broken.length) console.log(`  Problems noticed (${broken.length}):\n    ${broken.join('\n    ')}`);
  if (placed) console.log(`  Wrote ${placed.file} (${placed.entities} entities). A running server that has the showroom open must be restarted to see it.`);
}

if (PLAN) {
  report(null);
  process.exit(0);
}

// ---- write the session --------------------------------------------------------------------

const session = getSession(SESSION);
const ajv = new Ajv({ removeAdditional: true, useDefaults: true, strict: false, allErrors: false }); // as builder.js
const checkObject = ajv.compile(TOOLS.find((t) => t.name === 'create_object').input_schema);
const failures = [];

async function call(name, input) {
  const r = await runTool(session, name, input, null);
  if (r.is_error) failures.push(`${name} ${input.id ?? ''}: ${r.content}`);
  return !r.is_error;
}

/**
 * Places an object. Parts, characters and pack models go through create_object. Downloaded
 * Poly Haven / Sketchfab models are applied here with the same schema check, tags and automatic
 * interaction, without create_object's network lookups (unless --online).
 */
async function place(rawInput, entry = null) {
  if (ONLINE || !rawInput.asset || rawInput.asset.startsWith('pk:')) return call('create_object', rawInput);
  const input = structuredClone(rawInput);
  if (!checkObject(input)) return failures.push(`${input.id}: ${ajv.errorsText(checkObject.errors)}`), false;
  if (input.asset.startsWith('sf:') && !input.height) return failures.push(`${input.id}: Sketchfab models need a height`), false;
  const tags = [...new Set([...(entry?.tags ?? []), entry?.kind].filter(Boolean).map((t) => String(t).toLowerCase()))].slice(0, 12);
  input.tags = tags;
  if (input.behavior && input.behavior.type !== 'none') input.t0 = Date.now();
  const auto = autoInteract(input, { name: entry?.name ?? input.name, tags });
  if (auto) input.interact = auto;
  session.applyOp({ kind: 'upsert', entity: { ...input, kind: 'object' } });
  return true;
}

await call('clear_world', { reset_environment: true });
await call('set_profile', { what: 'Asset showroom: every library model laid out to inspect', style: 'mixed (the library as it is)', notes: 'Generated by tools/showroom.mjs (npm run showroom); regenerating replaces everything here.' });
await call('set_environment', { sky: 'atmosphere', sun_elevation: 48, sun_azimuth: 150, haze: 0.15, clouds: 0.15, fog_density: 0.00015, grid: false, transition_seconds: 0 });
const landSize = Math.min(4000, Math.max(500, Math.ceil((outer * 2 + 260) / 50) * 50));
await call('create_terrain', { id: 'sr_ground', name: 'Showroom floor', center: [center.x, Math.round(center.z)], size: landSize, resolution: 16, base_height: 0, roughness: 0, noise_height: 0, palette: 'grassland', look: 'stylized', edge_falloff: true, seed: 1, features: [] });

// Entrance: a gate over the avenue and an info post beside the spawn point.
await place(gate('sr_sign_entrance', SPAWN_Z - 18, `ASSET SHOWROOM\n${allItems.length} models · aisles ahead · big things in the ring`, '#1f2a44', 1.5, 6.5));
await place(post('sr_sign_info', 4.5, SPAWN_Z - 6, 'E: sit, open, pick up, drive, ride\nModels and labels appear as you come near', '#1f2a44', 0.3, 2.2));
for (const s of signs) await place(s);

for (const p of placements) {
  const { it } = p;
  const input = {
    ...it.input,
    position: [Math.round(p.x * 100) / 100, 0, Math.round(p.z * 100) / 100],
    rotation_y: Math.round(p.rot * 10) / 10,
    label: { text: it.text, size: Math.round(it.size * 100) / 100, y: Math.round((it.h + 0.25 + p.lift) * 100) / 100, range: p.ring ? 140 : LABEL_RANGE },
  };
  await place(input, it.entry);
}
for (const d of demos) await place(d, allItems.find((x) => x.asset === d.asset)?.entry);

// Saved here as well as by the session's own (delayed) save, then the session's timers are left behind.
fs.mkdirSync(path.dirname(session.file), { recursive: true });
fs.writeFileSync(session.file, JSON.stringify(session.world.toJSON()));
report({ file: path.relative(ROOT, session.file), entities: session.world.entities.size });
if (failures.length) console.log(`  Refused (${failures.length}):\n    ${failures.slice(0, 40).join('\n    ')}`);
process.exit(failures.length ? 1 : 0);
