#!/usr/bin/env node
// Local asset packs -> library entries.   npm run import:packs [-- <pack> ...] [--dry] [--list]
//
// Scans data/packs/<pack>/ (free packs downloaded by hand, see RECOMMENDED.md), and for each
// pack with a pack.json under a CC0 or CC-BY licence:
//   1. converts FBX / OBJ models that have no glTF twin to GLB, once (convert.mjs, into converted/);
//   2. renames model files whose path has characters an asset id cannot carry (spaces, brackets);
//   3. measures every .glb / .gltf (gltf.mjs): size, triangles, animations, skeleton;
//   4. writes server/catalog/pack-<pack>.json in the catalog schema (server/curated.js), which
//      find_assets and focus mode read at once, no restart needed.
//
// pack.json:
//   { "name": "KayKit Dungeon", "author": "Kay Lousberg", "license": "CC0", "url": "https://...",
//     "style": "lowpoly",            catalog style (default "lowpoly")
//     "scale": 1, "unit": "m",       model units -> meters ("m", "cm", "mm", "in", "ft"), times scale
//     "scale_from": { "match": "knight", "height": 1.8 },   or: derive the scale from known models
//     "height_rules": [{ "match": "tree", "height": 8 }],   a group's typical (median) height; its
//                                    members keep their relative sizes ("exact": true = each one)
//     "category": "props",           category of models the keyword table cannot place
//     "tags": ["dungeon"],           added to every model
//     "multi": "auto",               files of several models -> one entry per top-level node
//                                    ("auto": when the nodes stand apart; true; false)
//     "hide": { "Characters/Knight$": "^(2H_Sword|.*_Shield)$" },   nodes left out of matching models
//                                    (character files that carry every weapon and shield at once)
//     "include": ["^gltf/"], "exclude": ["collision"],      regexes on the item path
//     "overrides": { "<item>": { "name", "kind", "category", "tags", "height", "interact", "skip" } } }

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure } from './gltf.mjs';
import { PACKS, PACK_ID, validItem, safeNode, allowedPackLicense } from '../../server/packs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CATALOG = path.join(ROOT, 'server', 'catalog');
const MAX_MODEL_MB = 40; // server/assets.js MAX_MODEL_MB
const UNIT = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 };
const MODEL = new Set(['.glb', '.gltf']);
const SOURCE = new Set(['.fbx', '.obj']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp']);

// ---- keyword table ------------------------------------------------------------------------------
// The first word of a file name that matches a row decides kind and category ("chair_desk" is a
// chair, "wall_doorway" a wall: these packs put the thing first, the variant after). Rows marked
// weak only count when nothing else matches ("police" is a car, "police_station" is not).
// [words, kind, category, extra tags, interact, weak]
const SEAT1 = { type: 'seat', seats: 1 };
const ROWS = [
  // nature
  ['tree pine oak birch palm willow spruce fir maple cypress sapling', 'tree', 'nature', ['plant']],
  ['bush shrub hedge', 'bush', 'nature', ['plant']],
  ['rock boulder cliff pebble stone', 'rock', 'nature', []],
  ['flower tulip rose daisy sunflower lily', 'flower', 'nature', ['plant']],
  ['grass fern reed clover weed moss ivy vine plant seaweed coral', 'plant', 'nature', []],
  ['cactus', 'cactus', 'nature', ['plant', 'desert']],
  ['mushroom', 'mushroom', 'nature', []],
  ['log stump trunk branch twig', 'log', 'nature', ['wood']],
  ['crop wheat corn carrot cabbage', 'crop', 'nature', ['farm', 'plant']],
  ['mountain hill island terrain', 'terrain', 'nature', []],
  ['cloud', 'cloud', 'nature', ['sky']],
  // animals
  ['horse pony stallion', 'horse', 'animals', ['animal']],
  ['cow bull ox', 'cow', 'animals', ['animal', 'farm']],
  ['deer stag doe moose elk', 'deer', 'animals', ['animal']],
  ['fox', 'fox', 'animals', ['animal']],
  ['wolf', 'wolf', 'animals', ['animal']],
  ['dog husky shiba shibainu puppy', 'dog', 'animals', ['animal', 'pet']],
  ['cat kitten', 'cat', 'animals', ['animal', 'pet']],
  ['pig sheep goat chicken hen rooster duck alpaca llama donkey rabbit bunny', 'farm animal', 'animals', ['animal', 'farm']],
  ['bird eagle crow owl parrot pigeon seagull', 'bird', 'animals', ['animal']],
  ['fish shark whale dolphin', 'fish', 'animals', ['animal', 'sea']],
  ['bear lion tiger elephant giraffe zebra monkey frog snake spider rat mouse bat crab turtle bee butterfly', 'animal', 'animals', ['animal']],
  // characters and creatures
  ['knight mage wizard rogue barbarian ranger druid engineer adventurer villager king queen soldier guard peasant farmer pirate ninja character human man woman boy girl hero warrior archer cleric monk bard paladin', 'person', 'people', ['character']],
  ['skeleton zombie goblin orc demon ghost golem dragon yeti alien monster slime blob cyclops mimic ogre troll imp bat vampire mummy', 'monster', 'creatures', ['creature', 'enemy']],
  // vehicles (category "vehicles" makes them drivable)
  ['car sedan hatchback suv taxi limousine jeep', 'car', 'vehicles', ['vehicle']],
  ['truck van bus firetruck ambulance tractor pickup', 'truck', 'vehicles', ['vehicle']],
  ['kart motorcycle motorbike scooter bicycle bike', 'bike', 'vehicles', ['vehicle']],
  ['police race delivery garbage', 'car', 'vehicles', ['vehicle'], null, true],
  ['boat ship raft canoe plane airplane helicopter train rocket spaceship cart wagon carriage wheelbarrow', 'transport', 'transport', []],
  ['wheel tire tyre', 'wheel', 'props', ['vehicle part']],
  // buildings and building pieces
  ['house home cottage cabin hut shack', 'house', 'buildings', ['building']],
  ['building tower castle church chapel barn mill windmill watermill temple ruin keep lighthouse skyscraper', 'building', 'buildings', []],
  ['shop store market stall tavern inn blacksmith smithy bakery', 'shop', 'buildings', ['building']],
  ['tent', 'tent', 'buildings', ['camp']],
  ['bridge', 'bridge', 'buildings', []],
  ['well', 'well', 'buildings', ['village']],
  ['dock pier', 'dock', 'buildings', ['harbor']],
  ['wall', 'wall', 'buildings', ['building piece']],
  ['door trapdoor', 'door', 'buildings', ['building piece'], { type: 'door' }],
  ['gate portcullis', 'gate', 'buildings', ['building piece'], { type: 'door' }],
  ['window', 'window', 'buildings', ['building piece']],
  ['roof', 'roof', 'buildings', ['building piece']],
  ['floor ground tile hex road path street pavement foundation', 'floor', 'buildings', ['building piece']],
  ['stair stairs step ladder ramp', 'stairs', 'buildings', ['building piece']],
  ['fence railing', 'fence', 'buildings', ['building piece']],
  ['pillar column arch balcony chimney beam overhang', 'pillar', 'buildings', ['building piece']],
  // furniture and props
  ['chair stool armchair throne seat', 'chair', 'props', ['furniture'], SEAT1],
  ['bench loveseat', 'bench', 'props', ['furniture'], { type: 'seat', seats: 2 }],
  ['sofa couch', 'sofa', 'props', ['furniture'], { type: 'seat', seats: 3 }],
  ['table desk counter workbench', 'table', 'props', ['furniture']],
  ['bed bunk', 'bed', 'props', ['furniture']],
  ['shelf shelves bookcase bookshelf cabinet wardrobe dresser cupboard drawer', 'shelf', 'props', ['furniture']],
  ['barrel keg', 'barrel', 'props', ['container']],
  ['crate box', 'crate', 'props', ['container']],
  ['chest', 'chest', 'props', ['container', 'treasure']],
  ['lamp lantern torch candle chandelier streetlight', 'lamp', 'props', ['light'], { type: 'light' }],
  ['lever switch button', 'switch', 'props', [], { type: 'switch' }],
  ['rug carpet', 'rug', 'props', ['furniture']],
  ['sign signpost banner flag', 'sign', 'props', []],
  ['statue fountain', 'statue', 'props', []],
  ['campfire fire bonfire fireplace', 'campfire', 'props', ['fire']],
  ['toilet bathtub bath sink shower stove oven fridge washer dryer television tv computer radio', 'appliance', 'props', ['furniture']],
  ['sword axe dagger bow arrow staff wand shield hammer spear mace crossbow helmet quiver', 'weapon', 'props', ['equipment'], { type: 'pickup' }],
  ['pickaxe shovel hoe saw rake scythe', 'tool', 'props', ['equipment'], { type: 'pickup' }],
  ['bucket bottle potion mug cup plate bowl book key coin gem jar pot vase bag backpack sack apple bread cheese meat pumpkin', 'item', 'props', [], { type: 'pickup' }],
  ['trash hydrant cone mailbox bollard barrier', 'street prop', 'props', ['street']],
].map(([words, kind, category, tags, interact = null, weak = false]) => ({ words: new Set(words.split(' ')), kind, category, tags, interact, weak }));

const singular = (w) => w.replace(/ies$/, 'y').replace(/(ch|sh|x|ss)es$/, '$1').replace(/([^s])s$/, '$1');
const tokens = (text) => text.replace(/\.gltf$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Za-z])(\d)/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** { kind, category, tags, interact } from a model's file (or node) name. */
function classify(name, pack) {
  const words = tokens(name).filter((w) => !/^\d+$/.test(w));
  const hits = words.map((w) => ROWS.find((r) => r.words.has(w) || r.words.has(singular(w))) ?? null);
  const row = hits.find((r) => r && !r.weak) ?? hits.find(Boolean) ?? null;
  const tags = [...new Set([...(row ? [row.kind, ...row.tags] : []), ...words.filter((w) => w.length > 2), ...(pack.tags ?? [])])].slice(0, 12);
  return { kind: row?.kind ?? words[0] ?? 'model', category: row?.category ?? pack.category ?? 'props', tags, interact: row?.interact ?? null };
}

const humanize = (name) => {
  const s = name.replace(/\.gltf$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** Idle / walk / run clips by name, as the catalog lists them (the game measures the real thing on load). */
function animations(m) {
  if (!m.clips.length) {
    const bones = m.joints.join(' ').toLowerCase();
    const humanoid = m.skinned && /hips|pelvis/.test(bones) && /spine/.test(bones) && /head/.test(bones) && /(leg|thigh)/.test(bones) && /arm/.test(bones);
    return humanoid ? { idle: 'library:idle', walk: 'library:walk', run: 'library:run', rig: 'humanoid' } : null;
  }
  const odd = /(lying|lie|sit|death|dead|hit|jump|attack|eat|sneak|crouch|strafe|back|left|right|turn|carry|hold|aim|shoot|block|swim|climb|crawl)/i;
  const pick = (re) => m.clips.filter((c) => re.test(c)).sort((a, b) => odd.test(a) - odd.test(b) || a.length - b.length)[0] ?? null;
  const idle = pick(/idle|breath|stand/i), walk = pick(/walk|stroll/i), run = pick(/run|gallop|sprint|jog/i);
  const other = m.clips.filter((c) => ![idle, walk, run].includes(c));
  return { idle, walk, run, ...(other.length ? { other: other.slice(0, 16), ...(other.length > 16 ? { more: other.length - 16 } : {}) } : {}) };
}

// ---- files ---------------------------------------------------------------------------------------

function walk(dir, base = dir, out = []) {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith('.') || d.name === '__MACOSX') continue;
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, base, out);
    else if (d.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

const stem = (rel) => rel.slice(0, rel.length - path.extname(rel).length);
const baseKey = (rel) => path.basename(stem(rel)).replace(/\.gltf$/i, '').toLowerCase();
const safeSegment = (s) => s.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[._]+/, '') || '_';

/** Renames folders and model files on the way to models until their paths fit an asset id. */
function makeSafe(dir, log) {
  for (let round = 0; round < 500; round++) {
    const bad = walk(dir).filter((f) => MODEL.has(path.extname(f).toLowerCase()) && !validItem(stem(f)));
    let renamed = false;
    for (const f of bad) {
      const segs = stem(f).split('/');
      const i = segs.findIndex((s) => safeSegment(s) !== s);
      if (i < 0) continue; // too long, or otherwise beyond repair: skipped with a warning later
      const last = i === segs.length - 1;
      const from = path.join(dir, ...segs.slice(0, i), last ? path.basename(f) : segs[i]);
      const to = path.join(dir, ...segs.slice(0, i), safeSegment(segs[i]) + (last ? path.extname(f) : ''));
      if (fs.existsSync(to)) continue;
      fs.renameSync(from, to);
      log(`  renamed ${path.relative(dir, from)} -> ${path.relative(dir, to)}`);
      renamed = true;
      break; // paths changed: look again
    }
    if (!renamed) return;
  }
}

/** Preview images a pack ships, by model name: files in folders called Previews, Isometric, Icons... */
function previews(files) {
  const map = new Map(); // base key -> [rank, rel]
  for (const f of files) {
    if (!IMAGE.has(path.extname(f).toLowerCase())) continue;
    if (!/(^|\/)[^/]*(preview|thumb|icon|isometric|render|screenshot)[^/]*\//i.test(f)) continue;
    const m = path.basename(stem(f)).match(/^(.*?)(?:[_-](NE|SE|SW|NW|N|E|S|W|preview|thumb|icon))?$/i);
    const key = m[1].toLowerCase();
    const rank = !m[2] ? 0 : /^(ne|preview|thumb|icon)$/i.test(m[2]) ? 1 : /^se$/i.test(m[2]) ? 2 : 3;
    if (!map.has(key) || map.get(key)[0] > rank) map.set(key, [rank, f]);
  }
  return (key) => map.get(key)?.[1] ?? null;
}

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};
const round = (n, digits = 4) => (n === 0 ? 0 : Number(n.toPrecision(digits)));
const regex = (src) => {
  try {
    return new RegExp(src, 'i');
  } catch {
    return null;
  }
};

/** True when the boxes stand apart on the ground (a row or grid of models, not one model in pieces). */
function standApart(top) {
  for (let i = 0; i < top.length; i++) {
    for (let j = i + 1; j < top.length; j++) {
      const a = top[i].box, b = top[j].box;
      const ox = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
      const oz = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
      if (ox <= 0 || oz <= 0) continue;
      const small = Math.min((a.max.x - a.min.x) * (a.max.z - a.min.z), (b.max.x - b.min.x) * (b.max.z - b.min.z));
      if (ox * oz > small * 0.1) return false;
    }
  }
  return true;
}

// ---- one pack ------------------------------------------------------------------------------------

const TEMPLATE = { name: '', author: '', license: '', url: '', scale: 1, unit: 'm' };

async function importPack(id, { dry, log }) {
  const dir = path.join(PACKS, id);
  const out = path.join(CATALOG, `pack-${id}.json`);
  const refuse = (why) => {
    log(`x ${id}: ${why}`);
    if (!dry && fs.existsSync(out)) fs.rmSync(out);
    return null;
  };
  if (!PACK_ID.test(id)) return refuse('folder name must be lowercase letters, digits, "-" or "_" (at most 40): rename it');
  const metaFile = path.join(dir, 'pack.json');
  if (!fs.existsSync(metaFile)) {
    if (!dry) fs.writeFileSync(metaFile, JSON.stringify({ ...TEMPLATE, name: humanize(id) }, null, 2) + '\n');
    return refuse(`no pack.json. ${dry ? 'Create' : 'Wrote a template:'} ${path.relative(ROOT, metaFile)} - fill in name, author, license ("CC0" or "CC-BY-4.0") and url, then run this again`);
  }
  let pack;
  try {
    pack = JSON.parse(fs.readFileSync(metaFile, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    return refuse(`pack.json is not valid JSON (${err.message})`);
  }
  const license = allowedPackLicense(pack.license);
  if (!license) return refuse(`license ${JSON.stringify(pack.license ?? '')} is not CC0 or CC-BY: this pack is not imported or served. Set "license" in pack.json only to what the pack's own page says`);
  if (license !== 'CC0' && !pack.author) return refuse('a CC-BY pack needs "author" in pack.json (it is shown in the credits)');
  log(`- ${id}: "${pack.name ?? id}" by ${pack.author ?? 'unknown'} (${license})`);

  // 1. Convert FBX / OBJ models that have no glTF twin.
  let files = walk(dir);
  const native = files.filter((f) => MODEL.has(path.extname(f).toLowerCase()) && !f.startsWith('converted/'));
  const nativeKeys = new Set(native.map(baseKey));
  const sources = files.filter((f) => SOURCE.has(path.extname(f).toLowerCase()));
  const fbxKeys = new Set(sources.filter((f) => /\.fbx$/i.test(f)).map(baseKey));
  const toConvert = sources.filter((f) => !nativeKeys.has(baseKey(f)) && (/\.fbx$/i.test(f) || !fbxKeys.has(baseKey(f))));
  const convertedItems = new Set();
  if (toConvert.length) {
    const byName = new Map(files.map((f) => [path.basename(f).toLowerCase(), path.join(dir, f)]));
    const findFile = (name) => byName.get(String(name).toLowerCase()) ?? null;
    let made = 0, kept = 0, failed = 0;
    let convertToGlb = null;
    for (const f of toConvert) {
      const rel = `converted/${stem(f).split('/').map(safeSegment).join('/')}`;
      convertedItems.add(rel);
      const target = path.join(dir, `${rel}.glb`);
      if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= fs.statSync(path.join(dir, f)).mtimeMs) {
        kept++;
        continue;
      }
      if (dry) {
        made++;
        continue;
      }
      try {
        convertToGlb ??= (await import('./convert.mjs')).convertToGlb;
        const r = await convertToGlb(path.join(dir, f), target, { findFile });
        made++;
        for (const w of r.warnings.slice(0, 3)) log(`  ! ${f}: ${w}`);
      } catch (err) {
        failed++;
        convertedItems.delete(rel);
        log(`  ! could not convert ${f}: ${err.message}`);
      }
    }
    log(`  converted ${made} FBX/OBJ model${made === 1 ? '' : 's'} to GLB${dry ? ' (dry run: not written)' : ''}${kept ? `, ${kept} already done` : ''}${failed ? `, ${failed} failed` : ''}`);
  }

  // 2. Paths an asset id can carry.
  if (!dry) makeSafe(dir, log);
  files = walk(dir);

  // 3. The models: .glb wins over a .gltf of the same name; stale conversions are left out.
  const include = (pack.include ?? []).map(regex).filter(Boolean);
  const exclude = (pack.exclude ?? []).map(regex).filter(Boolean);
  const glbKeys = new Set(files.filter((f) => /\.glb$/i.test(f) && !f.startsWith('converted/')).map(baseKey));
  const models = new Map(); // item -> rel file
  let unsafe = 0;
  for (const f of files.sort()) {
    const ext = path.extname(f).toLowerCase();
    if (!MODEL.has(ext)) continue;
    const item = stem(f);
    if (f.startsWith('converted/') && !convertedItems.has(item)) continue;
    if (ext === '.gltf' && glbKeys.has(baseKey(f))) continue;
    if (include.length && !include.some((r) => r.test(item))) continue;
    if (exclude.some((r) => r.test(item))) continue;
    if (!validItem(item)) {
      unsafe++;
      continue;
    }
    if (ext === '.glb' || !models.has(item)) models.set(item, f);
  }
  if (unsafe) log(`  ! ${unsafe} model file${unsafe === 1 ? '' : 's'} skipped: path too long or not usable as an id (max 120 characters; letters, digits, _ . - /)`);

  // 4. Measure.
  const thumbOf = previews(files);
  const found = []; // { asset, label, native: {w,h,d}, m, file, sub }
  let tooBig = 0, broken = 0, sheets = 0;
  for (const [item, f] of models) {
    let m;
    try {
      m = measure(path.join(dir, f));
    } catch (err) {
      broken++;
      log(`  ! ${f}: cannot read (${err.message})`);
      continue;
    }
    if (m.box.isEmpty() || !m.triangles) continue; // animation-only or empty files
    if (m.bytes > MAX_MODEL_MB * 1e6) {
      tooBig++;
      continue;
    }
    if (m.missing.length) log(`  ! ${f}: missing ${m.missing.slice(0, 3).join(', ')}`);
    const size = (box) => ({ w: box.max.x - box.min.x, h: box.max.y - box.min.y, d: box.max.z - box.min.z });
    // Files of several models: one entry per named top-level node, by "#<node>".
    const first = new Map(); // safe name -> the first node a loader meets under it
    m.nodeNames.forEach((n) => n && !first.has(safeNode(n)) && first.set(safeNode(n), n));
    const parts = m.top.filter((t) => first.get(safeNode(t.name)) === t.name && m.nodeNames.indexOf(t.name) === m.nodeNames.lastIndexOf(t.name));
    const multi = pack.multi ?? 'auto';
    const split = !m.skinned && multi !== false && parts.length === m.top.length && parts.length <= 400 && (multi === true ? parts.length >= 2 : parts.length >= 3 && standApart(parts));
    if (split) {
      sheets++;
      for (const t of parts) found.push({ asset: `pk:${id}/${item}#${safeNode(t.name)}`, label: t.name, native: size(t.box), triangles: t.triangles, m: { ...m, clips: [] }, file: f, item, sub: true });
    } else found.push({ asset: `pk:${id}/${item}`, label: path.basename(item), native: size(m.box), triangles: m.triangles, m, file: f, item, sub: false });
  }

  // 5. Heights: model units -> meters, by the pack's rule; relative sizes stay.
  let factor = (Number(pack.scale) > 0 ? Number(pack.scale) : 1) * (UNIT[pack.unit] ?? 1);
  if (pack.scale_from?.match && pack.scale_from.height > 0) {
    const re = regex(pack.scale_from.match);
    const hs = found.filter((e) => re?.test(e.asset.slice(3))).map((e) => e.native.h).filter((h) => h > 0);
    if (hs.length) factor = pack.scale_from.height / median(hs);
    else log(`  ! scale_from: nothing matches "${pack.scale_from.match}"; using scale ${factor}`);
  }
  const rules = (pack.height_rules ?? []).map((r) => ({ ...r, re: regex(r.match), members: [] })).filter((r) => r.re && r.height > 0);
  for (const e of found) {
    e.rule = rules.find((r) => r.re.test(e.asset.slice(3))) ?? null;
    if (e.rule && e.native.h > 0) e.rule.members.push(e.native.h);
  }
  for (const r of rules) r.factor = r.members.length ? r.height / median(r.members) : factor;

  // 6. Entries.
  const entries = [];
  for (const e of found) {
    const o = pack.overrides?.[e.asset.slice(4 + id.length)] ?? {};
    if (o.skip) continue;
    const k = e.rule ? e.rule.factor : factor;
    let height = o.height ?? (e.rule?.exact ? e.rule.height : e.native.h * k);
    const shape = height > 0 && e.native.h > 0 ? height / e.native.h : k;
    height = Math.min(300, Math.max(0.02, height));
    const c = classify(e.label, pack);
    const animated = e.sub ? null : animations(e.m);
    let interact = o.interact !== undefined ? o.interact : c.interact;
    if (interact?.type === 'pickup' && height > 1.3) interact = null;
    if (interact?.type === 'seat' && height > 3) interact = null;
    const preview = thumbOf(baseKey(e.sub ? e.label : e.file)) ?? (e.sub ? null : null);
    const dims = [e.native.w * shape, height, e.native.d * shape].map((n) => round(n, 3));
    const notes = [
      `${pack.name ?? id}: ${dims[0]} x ${dims[1]} x ${dims[2]} m (w x h x d).`,
      e.sub ? `One of several models in ${path.basename(e.file)}.` : '',
      e.m.skinned ? `Rigged${e.m.clips.length ? `, ${e.m.clips.length} animation${e.m.clips.length === 1 ? '' : 's'}` : ', no animations of its own'}.` : e.m.clips.length ? `${e.m.clips.length} animation${e.m.clips.length === 1 ? '' : 's'}, no skeleton.` : '',
      e.file.startsWith('converted/') ? 'Converted from FBX/OBJ.' : '',
    ].filter(Boolean).join(' ');
    entries.push({
      asset: e.asset,
      name: o.name ?? humanize(e.label),
      category: o.category ?? c.category,
      kind: o.kind ?? c.kind,
      tags: o.tags ?? c.tags,
      style: pack.style ?? 'lowpoly',
      set: id,
      height: round(height),
      yaw: 0,
      license,
      author: pack.author ?? 'unknown',
      download_mb: Math.max(0.1, Math.round(e.m.bytes / 1e5) / 10),
      faces: e.triangles,
      animated,
      interact,
      ...(preview ? { thumb: `/assets/pk/${id}/${preview.split('/').map(encodeURIComponent).join('/')}` } : {}),
      notes,
    });
  }
  entries.sort((a, b) => a.asset.localeCompare(b.asset));

  // 7. Report and write.
  const heights = entries.map((e) => e.height);
  const by = {};
  for (const e of entries) by[e.category] = (by[e.category] ?? 0) + 1;
  log(`  ${entries.length} models (${Object.entries(by).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'})${sheets ? `; ${sheets} file${sheets === 1 ? '' : 's'} of several models split by node` : ''}${tooBig ? `; ${tooBig} over ${MAX_MODEL_MB} MB skipped` : ''}${broken ? `; ${broken} unreadable` : ''}`);
  if (entries.length) {
    const med = median(heights);
    log(`  heights ${round(Math.min(...heights), 3)} - ${round(Math.max(...heights), 3)} m, typical ${round(med, 3)} m; ${entries.filter((e) => e.animated).length} animated; ${entries.filter((e) => e.thumb).length} with a preview image`);
    const people = entries.filter((e) => e.category === 'people').map((e) => e.height);
    if (people.length && (median(people) > 2.6 || median(people) < 1.2)) log(`  ! characters come out ${round(median(people), 3)} m tall: set "scale_from": { "match": "<a character's name>", "height": 1.75 } (or "scale") in pack.json`);
    else if (med > 60 || med < 0.03) log(`  ! sizes look off (typical ${round(med, 3)} m): set "unit" ("cm" for most FBX packs) or "scale" in pack.json`);
  }
  if (!entries.length) return refuse('no usable .glb / .gltf / .fbx / .obj models found');
  if (!dry) {
    fs.mkdirSync(CATALOG, { recursive: true });
    fs.writeFileSync(out, JSON.stringify(entries, null, 1) + '\n');
    log(`  wrote ${path.relative(ROOT, out)}`);
  }
  return entries;
}

// ---- main ----------------------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const list = args.includes('--list');
  const only = args.filter((a) => !a.startsWith('--'));
  const log = (s) => console.log(s);
  if (!fs.existsSync(PACKS)) {
    fs.mkdirSync(PACKS, { recursive: true });
    log(`Created ${path.relative(ROOT, PACKS)}. Unzip packs into it (one folder per pack), see tools/packs/RECOMMENDED.md.`);
  }
  const dirs = fs.readdirSync(PACKS, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).filter((n) => !only.length || only.includes(n));
  for (const n of only) if (!dirs.includes(n)) log(`x ${n}: no such folder in ${path.relative(ROOT, PACKS)}`);
  if (!dirs.length && !only.length) log(`No packs in ${path.relative(ROOT, PACKS)} yet. See tools/packs/RECOMMENDED.md for what to download.`);
  let total = 0;
  for (const id of dirs.sort()) {
    const entries = await importPack(id, { dry, log });
    total += entries?.length ?? 0;
    if (list && entries) for (const e of entries) log(`    ${e.asset}  "${e.name}"  ${e.kind}/${e.category}  ${e.height} m${e.animated ? '  animated' : ''}${e.interact ? `  ${e.interact.type}` : ''}`);
  }
  // Catalogs of packs that are gone.
  if (!only.length && fs.existsSync(CATALOG)) {
    for (const f of fs.readdirSync(CATALOG)) {
      const m = f.match(/^pack-(.+)\.json$/);
      if (m && !fs.existsSync(path.join(PACKS, m[1]))) {
        log(`- ${m[1]}: folder is gone, removing ${f}`);
        if (!dry) fs.rmSync(path.join(CATALOG, f));
      }
    }
  }
  log(`${total} pack model${total === 1 ? '' : 's'} in the library${dry ? ' (dry run: nothing written)' : ''}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
