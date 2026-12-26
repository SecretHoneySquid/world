// Objaverse 1.0 (https://huggingface.co/datasets/allenai/objaverse): about 800,000 Sketchfab
// models mirrored on Hugging Face as GLB files, no key and no quota. Only the CC0 and CC-BY
// ones are indexed (`npm run objaverse:index`, tools/objaverse/index.mjs), into one SQLite
// file, data/objaverse/index.sqlite, read here with Node's built-in node:sqlite. The file is
// opened on the first search and read page by page: nothing is loaded into memory up front.
//
// Asset ids: "ov:<uid>" (the model's Sketchfab uid). These models are NOT vetted: nobody has
// looked at them, their scale is arbitrary (a height is required) and uploader licence tags
// are sometimes wrong. So every search result passes the filters below:
//   - quality: file size, polygon count, scenes when one object was asked for, untextured scans
//   - server/objaverse-blocklist.json: likely ripped or branded content, NSFW words, takedowns
//   - BLOCKED in curated.js: a blocked "sf:<uid>" or "ov:<uid>" blocks the same model here
// OBJAVERSE_ALLOW_NSFW=1 on the server relaxes the NSFW filter (words and Sketchfab's
// age-restricted flag); the rip / brand blocklist always applies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKED } from './curated.js';

export const OV_DIR = path.resolve('data', 'objaverse');
export const OV_INDEX = path.join(OV_DIR, 'index.sqlite');
export const OV_UID = /^[a-f0-9]{32}$/;
export const OV_SCHEMA = 1;
const BLOCKLIST_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'objaverse-blocklist.json');

// Limits applied at search time (the index keeps everything with an allowed licence).
export const OV_LIMITS = { minFaces: 12, maxFaces: 300_000, minBytes: 8_000, maxBytes: 40e6 };
// rank.flags bits, set by the indexer.
export const OV_FLAG = { age: 1, ripText: 2 };

// ---- text ---------------------------------------------------------------------

/** Lower case, accents removed. */
export const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** " folded words separated by single spaces " (leading and trailing space, for whole-word tests). */
export const spaced = (s) => ` ${fold(s).replace(/[^a-z0-9]+/g, ' ').trim()} `;

const IRREGULAR = {
  buses: 'bus', knives: 'knife', wolves: 'wolf', shelves: 'shelf', leaves: 'leaf', loaves: 'loaf', men: 'man', women: 'woman',
  mice: 'mouse', geese: 'goose', teeth: 'tooth', feet: 'foot', children: 'child', cacti: 'cactus', shoes: 'shoe', toes: 'toe',
  axes: 'axe', dice: 'die', oxen: 'ox', fungi: 'fungus', lenses: 'lens', lens: 'lens', canoes: 'canoe',
};
/** The singular of an English word, roughly: enough for "chairs" = "chair", "boxes" = "box", "cherries" = "cherry". */
export function singular(w) {
  if (IRREGULAR[w]) return IRREGULAR[w];
  if (w.length <= 3) return w;
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (/(ch|sh|x|ss|zz|o)es$/.test(w)) return w.slice(0, -2);
  if (/[^su]s$/.test(w)) return w.slice(0, -1);
  return w;
}
/** The index terms of a text: folded whole words in singular form. The index and the queries both use this. */
export const terms = (s) => fold(s).split(/[^a-z0-9]+/).filter(Boolean).map(singular);

const STOP = new Set(['a', 'an', 'the', 'of', 'with', 'and', 'for', 'in', 'on', 'to', 'some', '3d', 'model', 'object', 'asset']);

// ---- blocklist ----------------------------------------------------------------

let blockCache = { mtime: -1, list: null };
const EMPTY_BLOCKLIST = { rip: null, nsfw: null, patterns: [], allowWith: [], uids: new Set() };

/** A term as a regex source over `spaced()` text: whole words, an optional plural, and the words also written together ("starwars"). */
const termSource = (t) => fold(t).split(/[^a-z0-9]+/).filter(Boolean).join(' ?');
const termsRegex = (list) => {
  const src = [...new Set(list.map(termSource).filter(Boolean))].sort((a, b) => b.length - a.length);
  return src.length ? new RegExp(`(?<= )(${src.join('|')})(?:s|es)?(?= )`) : null;
};

/**
 * The compiled blocklist (re-read when the file changes):
 * { rip: RegExp|null, nsfw: RegExp|null, patterns: RegExp[], allowWith: [term, RegExp][], uids: Set }.
 */
export function blocklist() {
  let mtime;
  try {
    mtime = fs.statSync(BLOCKLIST_FILE).mtimeMs;
  } catch {
    return EMPTY_BLOCKLIST;
  }
  if (blockCache.mtime === mtime) return blockCache.list;
  let list = EMPTY_BLOCKLIST;
  try {
    const j = JSON.parse(fs.readFileSync(BLOCKLIST_FILE, 'utf8'));
    const off = new Set(Array.isArray(j.disabled) ? j.disabled : []);
    const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s.trim()) : []);
    const rip = Object.entries(j.blocked ?? {}).filter(([k]) => !off.has(k)).flatMap(([, v]) => strings(v));
    list = {
      rip: termsRegex(rip),
      nsfw: termsRegex(strings(j.nsfw)),
      patterns: strings(j.patterns).map((p) => new RegExp(p)),
      allowWith: Object.entries(j.allow_with ?? {}).map(([t, words]) => [termSource(t), termsRegex(strings(words))]).filter(([, re]) => re),
      uids: new Set(strings(j.uids).map((u) => u.replace(/^(ov|sf):/, '').toLowerCase())),
    };
  } catch (err) {
    console.warn('[objaverse] blocklist not read:', err.message);
  }
  blockCache = { mtime, list };
  return list;
}

/** The blocklist word or pattern a text trips over ("pokemon", "ripped from"...), or null. `text` is free text. */
export function ripMatch(text, list = blocklist()) {
  const t = spaced(text);
  for (const re of list.patterns) {
    const m = t.match(re);
    if (m) return m[0].trim();
  }
  if (!list.rip) return null;
  // Every hit counts, except a word excused by its company ("rip" on a gravestone).
  const re = new RegExp(list.rip.source, 'g');
  for (const m of t.matchAll(re)) {
    const excuse = list.allowWith.find(([term]) => new RegExp(`^${term}(?:s|es)?$`).test(m[0]));
    if (!excuse || !excuse[1].test(t)) return m[0];
  }
  return null;
}
export const nsfwMatch = (text, list = blocklist()) => (list.nsfw ? spaced(text).match(list.nsfw)?.[0] ?? null : null);

/** Whether the NSFW filter is on (the default). OBJAVERSE_ALLOW_NSFW=1 on the server turns it off. */
export const nsfwFiltered = () => !/^(1|true|yes|on)$/i.test(process.env.OBJAVERSE_ALLOW_NSFW ?? '');

/** Taken down by uid: in BLOCKED (curated.js, as "ov:<uid>" or "sf:<uid>") or in the blocklist file's "uids". */
export const uidBlocked = (uid, list = blocklist()) => BLOCKED.includes(`ov:${uid}`) || BLOCKED.includes(`sf:${uid}`) || list.uids.has(uid);

// ---- index ----------------------------------------------------------------------

export const objaverseReady = () => fs.existsSync(OV_INDEX);

let dbPromise = null;
let statements = null;
/** The open index (read-only), or null when it has not been built. */
function open() {
  if (!objaverseReady()) return Promise.resolve(null);
  dbPromise ??= (async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(OV_INDEX, { readOnly: true });
    db.exec('PRAGMA cache_size = -12000; PRAGMA mmap_size = 0; PRAGMA query_only = 1;'); // at most ~12 MB of pages in memory
    const schema = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value);
    if (schema !== OV_SCHEMA) {
      db.close();
      throw new Error(`index.sqlite has schema ${schema}, this server reads ${OV_SCHEMA}: run "npm run objaverse:index" again`);
    }
    const where = `fts MATCH ? AND r.faces BETWEEN ${OV_LIMITS.minFaces} AND ${OV_LIMITS.maxFaces} AND (r.bytes IS NULL OR r.bytes BETWEEN ${OV_LIMITS.minBytes} AND ${OV_LIMITS.maxBytes}) AND (r.flags & ?) = 0`;
    const select = (extra) => db.prepare(
      `SELECT i.*, x.bm, r.faces, r.bytes, r.tex, r.anims, r.pop, r.flags FROM (
         SELECT r.id AS id, bm25(fts, 10.0, 5.0, 3.0) AS bm FROM fts JOIN rank r ON r.id = fts.rowid
         WHERE ${where}${extra} ORDER BY bm * (1.0 + 0.15 * r.pop) LIMIT ?
       ) x JOIN rank r ON r.id = x.id JOIN info i ON i.id = x.id`,
    );
    statements = {
      search: select(''),
      searchAnimated: select(' AND r.anims > 0'),
      byUid: db.prepare('SELECT i.*, r.faces, r.bytes, r.tex, r.anims, r.pop, r.flags FROM info i JOIN rank r ON r.id = i.id WHERE i.uid = ?'),
      meta: db.prepare('SELECT key, value FROM meta'),
    };
    return db;
  })().catch((err) => {
    console.warn('[objaverse]', err.message);
    dbPromise = null;
    return null;
  });
  return dbPromise;
}

/** Build facts of the index ({ kept, by, cc0, built, ... }), or null without one. */
export async function objaverseStats() {
  if (!(await open())) return null;
  return Object.fromEntries(statements.meta.all().map((r) => [r.key, r.value]));
}

const LICENSES = [
  { license: 'CC0 1.0', license_url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { license: 'CC-BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/' },
];

/** An index row as a record: text fields, numbers, and its credits. */
function record(row) {
  const lic = LICENSES[row.lic];
  if (!lic) return null; // only CC0 and CC-BY are ever indexed; anything else is not served
  const user = row.user || null;
  return {
    uid: row.uid,
    name: row.name || 'Untitled',
    caption: row.caption || null,
    tags: row.tags ? row.tags.split(' ') : [],
    categories: row.cats ? row.cats.split('|') : [],
    lvis: row.lvis || null,
    description: row.descr || '',
    author: row.author || user || 'unknown',
    author_url: user && /^[A-Za-z0-9._-]+$/.test(user) ? `https://sketchfab.com/${user}` : undefined,
    ...lic,
    // The model's Sketchfab page, as the metadata gives it.
    url: `https://sketchfab.com/3d-models/${row.slug ? `${row.slug}-` : ''}${row.uid}`,
    shard: row.shard,
    faces: row.faces,
    vertices: row.verts ?? null,
    bytes: row.bytes ?? null,
    textures: row.tex,
    animations: row.anims,
    likes: row.likes,
    views: row.views,
    staffpick: !!row.staff,
    flags: row.flags,
    pop: row.pop,
    bm: row.bm,
  };
}

/** The record of one object by uid, or null (not indexed: unknown, or its licence is not CC0 / CC-BY). */
export async function objaverseRecord(uid) {
  if (!OV_UID.test(String(uid)) || !(await open())) return null;
  const row = statements.byUid.get(uid);
  return row ? record(row) : null;
}

/** Why a record is not served ("blocked: ..."), or null when it is fine. Used by search and again before any download. */
export function objaverseRefusal(rec, list = blocklist()) {
  if (uidBlocked(rec.uid, list)) return 'it was taken down here';
  const text = `${rec.name} | ${rec.tags.join(' ')} | ${rec.categories.join(' ')} | ${rec.caption ?? ''} | ${rec.description}`;
  const rip = rec.flags & OV_FLAG.ripText ? 'its description' : ripMatch(text, list);
  if (rip) return `it looks like ripped or branded content (${rip})`;
  if (nsfwFiltered()) {
    if (rec.flags & OV_FLAG.age) return 'it is age-restricted';
    if (nsfwMatch(text, list)) return 'it looks like adult content';
  }
  return null;
}

// Several things rather than one: skipped unless the query itself asks for such a thing.
const SCENE = /(?<= )(scenes?|dioramas?|rooms?|interiors?|environments?|landscapes?|villages?|towns?|city|cities|citys|streets?|levels?|maps?|worlds?|islands?|collections?|packs?|kits?|bundles?|sets?|assets|props|various|multiple|several|different|assortment|many|group of|bunch of|pile of|row of|lots? of|kitchens?|bedrooms?|bathrooms?|offices?|apartments?|houses?|buildings?|shops?|stores?|restaurants?|cafes?|gardens?|parks?|farms?|dungeons?|caves?|forests?|playgrounds?)(?= )/g;
// In a caption, what follows these words is beside or on the main thing, not the thing itself.
const BESIDE = new Set(['with', 'and', 'on', 'in', 'near', 'beside', 'holding', 'wearing', 'riding', 'carrying', 'featuring', 'under', 'behind', 'inside', 'next', 'has', 'at', 'by', 'from', 'against', 'surrounded', 'atop']);
const SEVERAL = /(?<= )(two|three|four|five|six|pair of|pairs of|couple of|trio of|set of|stack of|both)(?= )/;
const SCAN = /(?<= )(scans?|scanned|photogrammetry|photoscan|photoscans|photoscanned|lidar|realitycapture|metashape|agisoft|polycam|scaniverse|qlone|trnio|kinect|pointcloud|point cloud|3d scan)(?= )/;

/**
 * Searches the index. Whole words, plurals folded; every word must match, and when that finds
 * little, the main noun (the last word) alone. Best first: text match (name over tags over
 * caption), then popularity; filtered for quality, rips, brands and NSFW.
 * -> [{ asset, name, caption, author, license, faces, download_mb, animated, likes, ... }]
 */
export async function searchObjaverse(query, { limit = 6, animated = false } = {}) {
  if (!(await open())) return [];
  const all = [...new Set(terms(query))];
  const words = all.filter((w) => !STOP.has(w) && w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const list = blocklist();
  // A query that asks for a blocked thing by name ("pikachu", "star wars ship") gets nothing from here.
  if (ripMatch(query, list) || (nsfwFiltered() && nsfwMatch(query, list))) return [];
  const head = words[words.length - 1];
  const asked = new Set(words);
  // Asked for in the plural ("chairs"): then several are welcome.
  const plural = fold(query).split(/[^a-z0-9]+/).some((w) => w !== head && singular(w) === head);
  const flagMask = OV_FLAG.ripText | (nsfwFiltered() ? OV_FLAG.age : 0);
  const stmt = animated ? statements.searchAnimated : statements.search;
  const quote = (w) => `"${w}"`;
  const run = (match, n) => {
    try {
      return stmt.all(match, flagMask, n);
    } catch (err) {
      console.warn('[objaverse] search failed:', err.message);
      return [];
    }
  };
  // The main noun must be in the name or the tags when it stands alone: captions mention a lot in passing.
  const passes = [words.map(quote).join(' ')];
  if (words.length > 1) passes.push(`{name tags} : ${quote(head)}`);

  const out = [];
  const seen = new Set();
  const perAuthor = new Map();
  for (let pass = 0; pass < passes.length && out.length < limit; pass++) {
    const scored = [];
    for (const row of run(passes[pass], 240)) {
      if (seen.has(row.uid)) continue;
      const rec = record(row);
      if (!rec || objaverseRefusal(rec, list)) continue;
      const name = terms(rec.name);
      const cap = terms(rec.caption ?? '');
      const tagText = spaced(`${rec.tags.join(' ')} ${rec.categories.join(' ')}`);
      const text = spaced(`${rec.name} ${rec.caption ?? ''}`);
      // Scenes, sets and rooms, when one thing was asked for.
      const scene = [...`${text}${tagText}`.matchAll(SCENE)].some((m) => !terms(m[0]).some((w) => asked.has(w)));
      if (scene) continue;
      // Scans without a texture are grey lumps.
      if (rec.textures === 0 && (rec.faces > 100_000 || SCAN.test(`${text}${tagText}`))) continue;
      let score = -row.bm * (1 + 0.15 * row.pop);
      const inName = name.includes(head);
      const at = cap.indexOf(head);
      if (inName && name[name.length - 1] === head) score *= 1.5; // "Wooden Chair": the thing itself; "Dragon katana" is a katana
      // "Traffic cones", "two cats": several of them, when one was asked for.
      const rawName = fold(rec.name).split(/[^a-z0-9]+/);
      if (!plural && rawName.some((w) => w !== head && singular(w) === head) && !rawName.includes(head)) score *= 0.6;
      if (!plural && SEVERAL.test(spaced(rec.caption ?? ''))) score *= 0.6;
      // The caption says what the model looks like: a title it does not bear out is doubtful.
      if (rec.caption && at < 0 && !words.some((w) => cap.includes(w))) score *= 0.65;
      if (rec.lvis && terms(rec.lvis).includes(head)) score *= 1.5; // hand-checked category
      if (!inName && at >= 0 && cap.slice(0, at).some((w) => BESIDE.has(w))) score *= 0.45; // "a man holding a sword"
      if (!inName && at < 0 && !terms(tagText).includes(head)) score *= 0.6;
      if (rec.staffpick) score *= 1.25;
      if (rec.textures === 0) score *= 0.8;
      if (rec.faces > 100_000) score *= 0.75;
      if (rec.bytes > 15e6) score *= 0.75;
      if (name.length > 7) score *= 0.85;
      if (pass > 0) score *= 0.5;
      scored.push([score, rec]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    for (const [, rec] of scored) {
      if (out.length >= limit) break;
      const n = perAuthor.get(rec.author) ?? 0;
      if (n >= 2) continue; // variety: not six variants by one uploader
      perAuthor.set(rec.author, n + 1);
      seen.add(rec.uid);
      out.push(summary(rec));
    }
  }
  return out;
}

const summary = (rec) => ({
  asset: `ov:${rec.uid}`,
  name: rec.name.slice(0, 80),
  caption: rec.caption ?? (rec.description ? rec.description.slice(0, 140) : null),
  ...(rec.lvis ? { kind: rec.lvis.replace(/_/g, ' ') } : {}),
  author: rec.author,
  license: rec.license,
  faces: rec.faces,
  download_mb: rec.bytes ? Math.round(rec.bytes / 1e5) / 10 : null,
  animated: rec.animations > 0,
  likes: rec.likes,
  ...(rec.staffpick ? { staffpick: true } : {}),
  thumb: null,
});

/** Where the GLB of a record lives on Hugging Face. */
export const objaverseUrl = (rec) => `https://huggingface.co/datasets/allenai/objaverse/resolve/main/glbs/000-${String(rec.shard).padStart(3, '0')}/${rec.uid}.glb`;
