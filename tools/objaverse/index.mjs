#!/usr/bin/env node
// Builds the local Objaverse 1.0 search index: data/objaverse/index.sqlite (see server/objaverse.js).
//
//   npm run objaverse:index                 download what is missing, build, then delete the raw files
//   npm run objaverse:index -- --keep-raw   keep the downloaded metadata (about 850 MB) for a later rebuild
//   npm run objaverse:index -- --download-only | --build-only
//   npm run objaverse:index -- --no-captions   skip the Cap3D captions (255 MB)
//   npm run objaverse:index -- --no-sizes      skip the file-size listing (about 850 paced API calls)
//
// Sources, all public files on Hugging Face, fetched anonymously, one at a time with a pause:
//   allenai/objaverse   metadata/000-000..159.json.gz (about 580 MB), lvis-annotations.json.gz,
//                       and the directory listing of glbs/ for the real GLB sizes
//   tiange/Cap3D        Cap3D_automated_Objaverse_full.csv: one-sentence captions (ODC-By)
// Everything is resumable: finished files are kept, so a stopped run continues where it was.
// Only objects licensed CC0 or CC-BY are indexed (no NC, SA or ND).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { OV_DIR, OV_INDEX, OV_SCHEMA, OV_UID, OV_FLAG, terms, ripMatch } from '../../server/objaverse.js';

const args = new Set(process.argv.slice(2));
const RAW = path.join(OV_DIR, 'raw');
const USER_AGENT = 'World-Prototype/0.1';
const HF = 'https://huggingface.co';
const SHARDS = Array.from({ length: 160 }, (_, i) => `000-${String(i).padStart(3, '0')}`);
const LICENSES = { cc0: 0, by: 1 }; // everything else is left out
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

// ---- downloads ------------------------------------------------------------------

async function request(url, tries = 5) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(600_000) });
      if (res.status === 429 || res.status >= 500) {
        const wait = Math.min(300, Number(res.headers.get('retry-after')) || 30 * i);
        await res.body?.cancel();
        if (i >= tries) throw new Error(`${res.status} for ${url}`);
        console.log(`  ${res.status}, waiting ${wait} s`);
        await sleep(wait * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`${res.status} for ${url}`);
      return res;
    } catch (err) {
      if (i >= tries || /^4\d\d for/.test(err.message)) throw err;
      console.log(`  ${err.message}, retrying`);
      await sleep(5000 * i);
    }
  }
}

/** Downloads url to file unless it is there already (written as .part, renamed when complete). */
async function download(url, file, label) {
  if (fs.existsSync(file)) return false;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const res = await request(url);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(`${file}.part`));
  await fsp.rename(`${file}.part`, file);
  console.log(`  ${label} (${mb(fs.statSync(file).size)})`);
  await sleep(400); // paced: a shared public service, and this machine has other things to do
  return true;
}

async function downloadAll() {
  console.log('Downloading Objaverse metadata from Hugging Face (resumable)...');
  await download(`${HF}/datasets/allenai/objaverse/resolve/main/lvis-annotations.json.gz`, path.join(RAW, 'lvis-annotations.json.gz'), 'LVIS categories');
  for (const s of SHARDS) await download(`${HF}/datasets/allenai/objaverse/resolve/main/metadata/${s}.json.gz`, path.join(RAW, 'metadata', `${s}.json.gz`), `metadata ${s}`);
  if (!args.has('--no-captions')) await download(`${HF}/datasets/tiange/Cap3D/resolve/main/Cap3D_automated_Objaverse_full.csv`, path.join(RAW, 'cap3d.csv'), 'Cap3D captions');
  if (!args.has('--no-sizes')) await downloadSizes();
}

/**
 * The real size of every GLB, from the repository's directory listings (the Sketchfab metadata
 * only has the size of Sketchfab's own archive, often ten times larger). The listing API allows
 * anonymous clients 500 calls per 5 minutes: this stays well under it.
 */
async function downloadSizes() {
  for (const s of SHARDS) {
    const file = path.join(RAW, 'sizes', `${s}.json`);
    if (fs.existsSync(file)) continue;
    const sizes = {};
    let url = `${HF}/api/datasets/allenai/objaverse/tree/main/glbs/${s}?limit=1000`;
    while (url) {
      const res = await request(url);
      for (const f of await res.json()) {
        const uid = path.basename(f.path ?? '', '.glb');
        if (f.type === 'file' && OV_UID.test(uid)) sizes[uid] = f.lfs?.size ?? f.size;
      }
      const next = (res.headers.get('link') ?? '').match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
      url = next && next.startsWith(`${HF}/api/datasets/allenai/objaverse/`) ? next : null;
      // "RateLimit: "api";r=<left>;t=<seconds to reset>": wait the window out when it runs low.
      const rl = (res.headers.get('ratelimit') ?? '').match(/r=(\d+);t=(\d+)/);
      await sleep(rl && Number(rl[1]) < 10 ? (Number(rl[2]) + 2) * 1000 : 800);
    }
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(`${file}.part`, JSON.stringify(sizes));
    await fsp.rename(`${file}.part`, file);
    console.log(`  sizes ${s} (${Object.keys(sizes).length} files)`);
  }
}

// ---- build ----------------------------------------------------------------------

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** uid -> caption, from the Cap3D csv (`<uid>,<caption>`, the caption quoted when it holds a comma). */
async function readCaptions() {
  const file = path.join(RAW, 'cap3d.csv');
  const map = new Map();
  if (!fs.existsSync(file)) {
    if (!args.has('--no-captions')) console.warn('  No Cap3D captions in raw/ (cap3d.csv): building without them. Run without --build-only to download them.');
    return map;
  }
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line[32] !== ',' || !OV_UID.test(line.slice(0, 32))) continue;
    let c = line.slice(33).trim();
    if (c.startsWith('"') && c.endsWith('"')) c = c.slice(1, -1).replace(/""/g, '"');
    c = clean(c, 300).replace(/^(a |an |the )?(3d )?(model|rendering|render|image|view) of /i, '');
    if (c) map.set(line.slice(0, 32), c);
  }
  return map;
}

function readLvis() {
  const file = path.join(RAW, 'lvis-annotations.json.gz');
  const map = new Map();
  if (!fs.existsSync(file)) return map;
  for (const [cat, uids] of Object.entries(JSON.parse(zlib.gunzipSync(fs.readFileSync(file))))) for (const uid of uids) map.set(uid, cat);
  return map;
}

async function build() {
  const missing = SHARDS.filter((s) => !fs.existsSync(path.join(RAW, 'metadata', `${s}.json.gz`)));
  if (missing.length) throw new Error(`${missing.length} metadata files are missing in ${RAW}: run without --build-only first`);
  const { DatabaseSync } = await import('node:sqlite');
  console.log('Reading captions and categories...');
  const captions = await readCaptions();
  const lvis = readLvis();
  console.log(`  ${captions.size} captions, ${lvis.size} LVIS objects`);

  const tmp = `${OV_INDEX}.tmp`;
  await fsp.rm(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  db.exec(`
    PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 4096;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
    -- Narrow rows, read for every text match: what ranking and the hard filters need.
    CREATE TABLE rank (id INTEGER PRIMARY KEY, faces INTEGER NOT NULL, bytes INTEGER, tex INTEGER, anims INTEGER NOT NULL, pop REAL NOT NULL, flags INTEGER NOT NULL);
    -- Wide rows, read only for the results shown.
    CREATE TABLE info (id INTEGER PRIMARY KEY, uid TEXT NOT NULL, name TEXT, caption TEXT, tags TEXT, cats TEXT, lvis TEXT, descr TEXT,
      lic INTEGER NOT NULL, author TEXT, user TEXT, slug TEXT, shard INTEGER NOT NULL, verts INTEGER, likes INTEGER, views INTEGER, staff INTEGER);
    -- Contentless full-text index over the terms of server/objaverse.js terms(): whole words, singular.
    CREATE VIRTUAL TABLE fts USING fts5(name, tags, caption, content='', tokenize="unicode61 remove_diacritics 0");
  `);
  const insRank = db.prepare('INSERT INTO rank VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insInfo = db.prepare('INSERT INTO info VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insFts = db.prepare('INSERT INTO fts (rowid, name, tags, caption) VALUES (?, ?, ?, ?)');

  const stats = { seen: 0, kept: 0, cc0: 0, by: 0, skipped_license: 0, captioned: 0, sized: 0, animated: 0, age_restricted: 0, rip_description: 0 };
  const skippedBy = {};
  let id = 0;
  for (const s of SHARDS) {
    const meta = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RAW, 'metadata', `${s}.json.gz`))));
    let sizes = {};
    try {
      sizes = JSON.parse(fs.readFileSync(path.join(RAW, 'sizes', `${s}.json`), 'utf8'));
    } catch {}
    const shard = Number(s.slice(4));
    db.exec('BEGIN');
    for (const m of Object.values(meta)) {
      stats.seen++;
      const lic = LICENSES[m?.license];
      if (lic === undefined || !OV_UID.test(m.uid ?? '')) {
        stats.skipped_license++;
        skippedBy[m?.license ?? 'none'] = (skippedBy[m?.license ?? 'none'] ?? 0) + 1;
        continue;
      }
      const name = clean(m.name, 120);
      const tagList = (m.tags ?? []).map((t) => clean(t?.name ?? t, 40).replace(/\s+/g, '-')).filter(Boolean).slice(0, 24);
      const cats = (m.categories ?? []).map((c) => clean(c?.name ?? c, 40)).filter(Boolean).slice(0, 4);
      const caption = captions.get(m.uid) ?? '';
      const category = lvis.get(m.uid) ?? null;
      const descr = clean(m.description, 4000);
      const glb = m.archives?.glb ?? {};
      const faces = Number(m.faceCount ?? glb.faceCount) || 0;
      const bytes = Number(sizes[m.uid]) || null;
      const likes = Number(m.likeCount) || 0;
      const views = Number(m.viewCount) || 0;
      const anims = Number(m.animationCount) || 0;
      // Popularity, 0 to about 6: likes count most, views a little.
      const pop = Math.round((Math.log10(1 + likes) + 0.3 * Math.log10(1 + views)) * 100) / 100;
      let flags = 0;
      if (m.isAgeRestricted) flags |= OV_FLAG.age;
      // Only the first 1000 characters of a description are stored (and checked at search time, so
      // blocklist changes need no rebuild); the few longer ones are checked whole now.
      if (descr.length > 1000 && ripMatch(descr)) flags |= OV_FLAG.ripText;
      const slug = (m.viewerUrl ?? '').match(/^https:\/\/sketchfab\.com\/3d-models\/([a-z0-9-]{1,120})-[a-f0-9]{32}$/)?.[1] ?? null;
      id++;
      insRank.run(id, faces, bytes, Number.isFinite(glb.textureCount) ? glb.textureCount : null, anims, pop, flags);
      insInfo.run(id, m.uid, name, caption || null, tagList.join(' ') || null, cats.join('|') || null, category, descr.slice(0, 1000) || null,
        lic, clean(m.user?.displayName, 80) || null, clean(m.user?.username, 80) || null, slug, shard, Number(m.vertexCount) || null, likes, views, m.staffpickedAt ? 1 : 0);
      // "lowpoly" is also findable as "low poly".
      const tagTerms = terms(`${tagList.join(' ')} ${cats.join(' ')} ${category ?? ''}`).flatMap((t) => (t === 'lowpoly' ? [t, 'low', 'poly'] : [t]));
      insFts.run(id, terms(name).join(' '), tagTerms.join(' '), terms(caption).join(' '));
      stats.kept++;
      stats[lic === 0 ? 'cc0' : 'by']++;
      if (caption) stats.captioned++;
      if (bytes) stats.sized++;
      if (anims > 0) stats.animated++;
      if (flags & OV_FLAG.age) stats.age_restricted++;
      if (flags & OV_FLAG.ripText) stats.rip_description++;
    }
    db.exec('COMMIT');
    if (shard % 10 === 9) console.log(`  ${s}: ${stats.kept} kept of ${stats.seen}`);
    await sleep(60); // leave the machine some air
  }
  console.log('Finishing the index...');
  db.exec('CREATE UNIQUE INDEX info_uid ON info (uid)');
  db.exec("INSERT INTO fts (fts) VALUES ('optimize')");
  const put = db.prepare('INSERT INTO meta VALUES (?, ?)');
  for (const [k, v] of Object.entries({ schema: OV_SCHEMA, built: new Date().toISOString(), ...stats, skipped_by_license: JSON.stringify(skippedBy) })) put.run(k, String(v));
  db.close();
  try {
    await fsp.rm(OV_INDEX, { force: true });
    await fsp.rename(tmp, OV_INDEX);
  } catch (err) {
    throw new Error(`could not replace ${OV_INDEX} (${err.code}): stop the server and run with --build-only again`);
  }
  console.log('Index built:', stats);
  console.log('Left out by licence:', skippedBy);
  console.log(`index.sqlite: ${mb(fs.statSync(OV_INDEX).size)}`);
}

// ---- main -------------------------------------------------------------------------

await fsp.mkdir(RAW, { recursive: true });
if (!args.has('--build-only')) await downloadAll();
if (!args.has('--download-only')) {
  await build();
  if (!args.has('--keep-raw')) {
    await fsp.rm(RAW, { recursive: true, force: true });
    console.log('Raw downloads deleted (pass --keep-raw to keep them).');
  }
}
