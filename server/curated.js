import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSET_RE, parseAsset, packMeta } from './packs.js';
import { DEV_ADULT } from './adult.js';
// Hand-picked free Sketchfab models (CC-BY / CC0), checked for looks, size and download
// weight. Realistic cities draw a varied mix from these pools; focus mode lists them
// first. Heights are real-world meters (Sketchfab models come in arbitrary units).

// Models that looked broken in use (stilt roots, faceless, garbled textures, tilted scans).
// Cities drop them even if an older world still references them.
// Takedowns go here too: an "sf:<uid>" or "ov:<uid>" entry also blocks that model in the
// Objaverse library (objaverse.js), in search, placing and serving.
export const BLOCKED = [
  'sf:c0c3aa73cc9945d2a36c01a0d8d6d4bb', // Linden: exposed stilt roots
  'sf:4cb87c1d3c3c4b9ea3b4c61ab407500a', // Low Poly Girl: faceless through the hair
  'sf:414a3970c7674bc0bedbab32350f56b6', // Police dog: garbled textures
  'sf:cad83751a295463bbb8b823c11a181ea', // Toyota pickup: tilted scan
  'sf:2be25f4cb1244d6a87030ed883951774', // Modern taxi: no roof, ground slab
  'sf:07f308b81bc045c8917104a72ce2ffe4', // Mei: frozen mid-stride as a standing person
  'sf:a2d6b1e08ba248d0bbab3d7aeecf012a', // Syun: A-pose as a standing person
  'sf:2dfac98e05984069a46bf3bd6a512e67', // Kana: A-pose as a standing person
  'sf:f339a62af93d406caa64aad1c7851838', // Alien Walk: likely ripped from a game (Area 51)
  'sf:4983ac47fa674c1e8e9230c8afa4546e', // Grey Alien: same uploader, provenance doubtful
  'sf:0c0faaa5ff2f4806aad188a2a069de8e', // Rover: Microsoft character
  'sf:2b6ec396e7fe4eaeb784e0e566d72cc0', // Mia: Adobe Fuse/Mixamo character, cannot be relicensed
  'sf:98ccac2b0e2845789b6f789978ca06ed', // Man in dark clothes: Adobe Fuse/Mixamo character
];

export const POOLS = {
  tree: [
    { asset: 'sf:b5e945e7abcc471da6547c04e314774c', height: 10, name: 'Maple' },
    { asset: 'sf:6468dd4d3eb240ef902b9057d9913606', height: 9, name: 'Oak' },
    { asset: 'sf:aa842dffd9654d33b8b91170ce83c172', height: 11, name: 'Birch' },
  ],
  car: [
    { asset: 'sf:ecc42a37c7e2409b9fd05665512843ce', height: 1.42, name: 'BMW E46' },
    { asset: 'sf:d9b608298ef64cc5813286bc63629c8e', height: 1.43, name: 'Audi A4' },
    { asset: 'sf:aec912ed367b4aebacc8676922f42beb', height: 1.44, name: 'Tesla Model S' },
    { asset: 'sf:6e95c7713c1c43b3b9b981d3ccfe5e32', height: 1.36, name: 'Ford Escort 1970' },
    { asset: 'sf:ee2fd85ef1994c00b6de0e93a019901b', height: 1.95, name: 'Chevrolet Caprice wagon' }, // height includes roof luggage
    { asset: 'sf:c14f271c9d414b8e8d25e7cec3bb44f5', height: 1.5, name: 'Station wagon' },
    { asset: 'sf:eabb4ddde5f340bbad4568ce77eedfa9', height: 1.55, name: 'Chevrolet Impala taxi' },
    { asset: 'sf:04355f610a4f4d01a0c85773c6018ab4', height: 1.3, name: 'Renault 5' },
    { asset: 'sf:a350a422d200485ea57778dc42139edc', height: 2.35, name: 'French delivery van' },
    { asset: 'sf:14399c860401445681b88095c6c3abf3', height: 2.25, name: 'European delivery van' },
  ],
  // Animated people with a walk animation, for walkers on the sidewalks.
  walker: [
    { asset: 'sf:143a2b1ea5eb4385ae90a73657aca3bc', height: 1.8, name: 'Nathan (walking)' },
    { asset: 'sf:b6f6740f883b4749abac47af0045a9dd', height: 1.8, name: 'Business man (walking)' },
    { asset: 'sf:f4e1f9f3463141188281b2212d62a76d', height: 1.78, name: 'Casual man (walking)' },
    { asset: 'sf:f465652729944a66aed790cd88fa0b0f', height: 1.58, name: 'Kana (walking)' },
    { asset: 'sf:76b94edd6770459b8ae144ba11135775', height: 1.72, name: 'Man in white shirt (walking)' },
  ],
  // Realistic dogs that can walk AND run (free, CC-BY). Few breeds exist under free licenses.
  dog: [
    { asset: 'sf:742e12767d4c4f588a51ae0a6d0da834', height: 0.62, name: 'Pit bull, brindle' },
    { asset: 'sf:2be37d5b9f754ed4bcc2d8f41b23a1d7', height: 0.65, name: 'Pit bull, black' },
    { asset: 'sf:18d8fbe184c5448283762893b6ea9752', height: 0.75, name: 'German Shepherd (stylized)' },
  ],
  person: [
    { asset: 'sf:8629bada3a2344d8b03214f7dde44693', height: 1.78, name: 'Ken' },
    { asset: 'sf:e211ffd52a96416e89c0cc415a388d61', height: 1.82, name: 'Dennis' },
  ],
};

/** Cities marked with this props_version already have the full street life. */
export const PROPS_VERSION = 2;

/**
 * Bring an older realistic city up to date: give it the street-life kinds it is missing
 * (walkers came later) and drop blocked models. Returns true if it changed. The kinds are
 * filled in only once (the city is then marked with props_version), so kinds the user
 * removed later stay removed.
 */
export function upgradeCity(e) {
  if ((e.look ?? 'realistic') !== 'realistic') return false;
  let changed = false;
  if (!(e.props_version >= PROPS_VERSION)) {
    e.props ??= {};
    const fresh = cityProps(e.seed ?? 7);
    for (const kind of ['tree', 'car', 'person', 'walker']) if (!e.props[kind] && fresh[kind]) e.props[kind] = fresh[kind];
    e.props_version = PROPS_VERSION;
    changed = true;
  }
  for (const [kind, p] of Object.entries(e.props ?? {})) {
    const models = [p, ...(p.variants ?? [])].filter((m) => !BLOCKED.includes(m.asset));
    if (models.length === 1 + (p.variants?.length ?? 0)) continue;
    changed = true;
    if (!models.length) delete e.props[kind];
    else e.props[kind] = { ...models[0], variants: models.slice(1) };
  }
  return changed;
}

/** Curated entries for a search: "dog", "walking person", "car"... (shown first). */
const QUERY_POOLS = [
  [/\b(dogs?|puppy|puppies|hound|shepherd|pit ?bull|canine)\b/i, 'dog', { animated: true }],
  [/\b(walk|walking|pedestrian)/i, 'walker', { animated: true }],
  [/\b(cars?|vehicles?|sedan|taxi|van|wagon)\b/i, 'car', {}],
  [/\b(trees?)\b/i, 'tree', {}],
  [/\b(person|people|man|woman|human)\b/i, 'person', {}],
];
/**
 * With { packs: true }: only models of local packs (data/packs, "pk:" ids), which need no
 * download from anywhere; `animated` keeps the ones that ship animations (or get the library's).
 */
export function curatedFor(query, { packs = false, animated = false, limit = 12, adult = false } = {}) {
  if (packs) {
    return catalogFor(query, limit, (e) => e.asset.startsWith('pk:') && (!animated || e.animated), { adult }).map((e) => ({
      asset: e.asset, name: e.name, height_m: e.height, curated: true, category: e.category, kind: e.kind, style: e.style, set: e.set,
      license: e.license, author: e.author, faces: e.faces, download_mb: e.download_mb, thumb: e.thumb ?? null,
      ...(e.animated ? { animated: true, animations: { idle: e.animated.idle, walk: e.animated.walk, run: e.animated.run, ...(e.animated.other ? { others: e.animated.other.length + (e.animated.more ?? 0) } : {}) } } : {}),
      note: `local pack model, sized ${e.height} m (pass height to change it)${e.notes ? `; ${e.notes}` : ''}`,
    }));
  }
  const out = [];
  for (const [re, pool, extra] of QUERY_POOLS) {
    if (re.test(query)) for (const c of POOLS[pool]) out.push({ asset: c.asset, name: c.name, height_m: c.height, curated: true, ...extra });
  }
  const seen = new Set(out.map((c) => c.asset));
  for (const e of catalogFor(query, 12, (c) => !c.asset.startsWith('pk:'), { adult })) {
    if (seen.has(e.asset)) continue;
    seen.add(e.asset);
    out.push({ asset: e.asset, name: e.name, height_m: e.height, curated: true, category: e.category, style: e.style, ...(e.animated ? { animations: e.animated } : {}), ...(e.notes ? { note: e.notes } : {}) });
  }
  return out;
}

// ---- vetted catalog ---------------------------------------------------------------
// One JSON array per category in server/catalog/ (nature.json, animals.json, ...), written
// by library curation. Entry: { asset, name, category, kind, tags[], style, height, yaw?,
// license, author, download_mb, faces, animated: {idle, walk, run}|null, notes }.
// Files are re-read when they change, so new entries show up without a restart.
// pack-<pack>.json files list local packs ("pk:" ids, written by tools/packs/import.mjs); their
// entries count only while data/packs/<pack>/pack.json is there with a CC0 / CC-BY licence.
const CATALOG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalog');
let catalogCache = { key: '', list: [] };

export function catalog({ adult = false } = {}) {
  const list = catalogAll();
  return adult && DEV_ADULT ? list : list.filter((e) => !e.adult); // adult entries only with WORLD_DEV_ADULT=1 (adult.js)
}

function catalogAll() {
  let files = [];
  try {
    files = fs.readdirSync(CATALOG_DIR).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const packOk = new Map(); // pack -> served or not (packMeta is itself cached by pack.json's date)
  const served = (pack) => (packOk.has(pack) ? packOk.get(pack) : packOk.set(pack, !!packMeta(pack)).get(pack));
  const packsOf = files.filter((n) => n.startsWith('pack-')).map((n) => n.slice(5, -5));
  const key = files.map((n) => `${n}:${fs.statSync(path.join(CATALOG_DIR, n)).mtimeMs}`).join('|') + `|${packsOf.map((p) => +served(p)).join('')}`;
  if (key === catalogCache.key) return catalogCache.list;
  const list = [];
  for (const n of files) {
    try {
      const entries = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, n), 'utf8'));
      for (const e of Array.isArray(entries) ? entries : []) {
        if (typeof e?.asset !== 'string' || !ASSET_RE.test(e.asset) || BLOCKED.includes(e.asset)) continue;
        if (e.asset.startsWith('pk:') && !served(parseAsset(e.asset).pack)) continue;
        list.push({ ...e, category: e.category ?? n.replace(/\.json$/, '') });
      }
    } catch (err) {
      console.warn('[catalog]', n, err.message);
    }
  }
  catalogCache = { key, list };
  return list;
}

/** Catalog entries matching a search, best first (whole words, plurals tolerated). */
/**
 * Adult catalog entries ("adult": true, e.g. server/catalog/adult.json) are never offered, searched
 * or placeable unless the world has mature content switched on by its creator.
 */
// Any spelling of an adult model counts: "#<node>" variants, other cases or extensions, the "ov:" /
// "sf:" twin of a uid, and every item of an adult pack (adultAssetPath).
export const isAdultAsset = (asset) => !!asset && (catalogAll().some((e) => e.adult && e.asset === asset) || (ASSET_RE.test(asset) && adultAssetPath(assetUrl(asset))));

// Adult models are placeable only in mature worlds (builder.js), and without WORLD_DEV_ADULT=1
// (adult.js) never served or placed: their files answer 404 (index.js), and so does the
// private-adult pack as a whole (data/packs/private-adult), as well as any pack that holds adult
// catalog entries only. One rule for serving and placing.
const ADULT_PACKS = ['private-adult'];
let adultMemo = { at: 0, adult: [], packs: new Set() };
function adultModels() {
  if (Date.now() - adultMemo.at < 1000) return adultMemo;
  const all = catalogAll();
  const adult = all.filter((e) => e.adult).map((e) => parseAsset(e.asset));
  const packs = new Set(ADULT_PACKS);
  for (const a of adult) if (a.src === 'pk' && !all.some((e) => !e.adult && e.asset.startsWith(`pk:${a.pack}/`))) packs.add(a.pack);
  return (adultMemo = { at: Date.now(), adult, packs });
}

/** The /assets/ URL folder an asset's files are served from (assets.js). */
function assetUrl(asset) {
  const a = parseAsset(asset);
  if (a.src === 'pk') return `/assets/pk/${a.pack}/${a.item}`;
  return a.src === 'ph' ? `/assets/ph/model/${a.id}/` : `/assets/${a.src}/${a.id}/`;
}

/**
 * True for an /assets/... URL (decoded) of an adult model's files: the adult packs as a whole, an
 * adult item of a mixed pack (its model and the files named like it), and the folder of an adult
 * library model (sf / ov: one uid). What a server without WORLD_DEV_ADULT=1 answers 404 (index.js).
 */
export function adultAssetPath(pathname) {
  const parts = String(pathname).split('/').filter(Boolean); // ['assets', source, ...]
  if (parts[0] !== 'assets' || parts.length < 3) return false;
  const { adult, packs } = adultModels();
  const src = parts[1], low = (s) => String(s ?? '').toLowerCase();
  if (src === 'pk') {
    if (packs.has(low(parts[2]))) return true;
    const stem = path.posix.normalize('/' + low(parts.slice(3).join('/'))).slice(1).replace(/\.[^./]*$/, '');
    return adult.some((a) => a.src === 'pk' && a.pack === low(parts[2]) && low(a.item) === stem);
  }
  const id = low(src === 'ph' ? (parts[2] === 'model' ? parts[3] : null) : parts[2]);
  const uid = (s) => (s === 'ov' ? 'sf' : s); // "ov:x" and "sf:x" are one model
  return !!id && adult.some((a) => a.src !== 'pk' && uid(a.src) === uid(src) && low(a.id) === id);
}

/** Whether a value (a tool input, update_entity's set) names an adult model anywhere. */
export function adultAssetIn(value) {
  for (const m of JSON.stringify(value ?? null).matchAll(/"((?:ph|sf|ov|pp|si|pk):[^"\\]{1,200})"/g)) if (isAdultAsset(m[1])) return true;
  return false;
}

/** Without WORLD_DEV_ADULT=1: whether a tool call's input names an adult model anywhere (builder.js refuses it). */
export const adultInput = (input) => !DEV_ADULT && adultAssetIn(input);

export function catalogFor(query, limit = 12, filter = null, { adult = false } = {}) {
  const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).map((w) => w.replace(/(ies)$/, 'y').replace(/(es|s)$/, ''));
  if (!words.length) return [];
  const stem = (w) => String(w).toLowerCase().replace(/(ies)$/, 'y').replace(/(es|s)$/, '');
  const scored = [];
  for (const e of catalog({ adult })) {
    if (filter && !filter(e)) continue;
    const kind = stem(e.kind ?? '');
    const tags = new Set((e.tags ?? []).map(stem));
    const name = new Set(String(e.name ?? '').toLowerCase().split(/[^a-z0-9]+/).map(stem));
    let score = 0;
    for (const w of words) {
      if (w === kind) score += 5;
      else if (tags.has(w)) score += 3;
      else if (name.has(w)) score += 2;
      else if (w === stem(e.category ?? '')) score += 1;
    }
    if (score > 0) scored.push([score, e]);
  }
  return scored.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, e]) => e);
}

/** A varied, deterministic selection for one city: a few trees, cars and people. */
export function cityProps(seed = 7) {
  let s = (seed * 2654435761) >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = (list, n) => [...list].sort(() => rand() - 0.5).slice(0, n).map(({ asset, height, yaw }) => ({ asset, height, ...(yaw ? { yaw } : {}) }));
  const group = ([first, ...rest]) => ({ ...first, variants: rest });
  const props = { tree: group(pick(POOLS.tree, 3)), car: group(pick(POOLS.car, 7)), person: group(pick(POOLS.person, 2)) };
  if (POOLS.walker.length) props.walker = group(pick(POOLS.walker, 6));
  return props;
}
