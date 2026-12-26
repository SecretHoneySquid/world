// Free asset libraries, fetched on first use and cached on disk.
//
//   Poly Haven (CC0): ~500 photo-scanned models + PBR textures. https://polyhaven.com
//     Its API terms ask every app to send its own user agent and to show a visible
//     "Powered by Poly Haven" credit (the client shows one).
//   ambientCG (CC0): PBR materials, including photo building facades. https://ambientcg.com
//   Sketchfab (CC0 / CC-BY only): community models. Search is public; downloads need the
//     creator's personal API token (SKETCHFAB_API_TOKEN). Sketchfab's terms require the
//     downloading user to be logged in to Sketchfab (the token), the license and author to be
//     shown wherever the model is used (the client's Credits panel), and a note that the
//     models come from Sketchfab. Models the creator downloaded on sketchfab.com themselves
//     (tools/library/inbox.mjs) sit in the same cache with their credits and need no API.
//   Poly Pizza (CC0 / CC-BY 3.0, needs POLY_PIZZA_API_KEY) and Smithsonian 3D (CC0 Open
//     Access scans, no key): see their sections below.
//   Objaverse 1.0 (CC0 / CC-BY only, no key): about 708,000 unvetted Sketchfab models mirrored
//     on Hugging Face, searched in a local index (objaverse.js); the fallback for anything the
//     other libraries lack. Each model's author, licence and Sketchfab page are credited.
//
// Routes served to the browser:
//   /assets/ph/model/<id>/<file>   glTF model (1k textures), e.g. <id>_1k.gltf
//   /assets/ph/tex/<id>/<map>.jpg  texture map: diff | nor_gl | rough
//   /assets/ph/hdri/<id>/<1k|2k>.hdr  HDRI sky (Radiance HDR)
//   /assets/acg/<id>/<map>.jpg     material map: Color | NormalGL | Roughness | Metalness
//   /assets/sf/<uid>/meta.json     Sketchfab credits + which file to load
//   /assets/sf/<uid>/<file>        Sketchfab model files
//   /assets/pp/<id>/meta.json      Poly Pizza credits + file (model.glb), same shape as Sketchfab's
//   /assets/si/<uuid>/meta.json    Smithsonian 3D credits + file (model.glb)
//   /assets/ov/<uid>/meta.json     Objaverse credits + file (model.glb)
//   /assets/pk/<pack>/meta.json    local pack credits (from its pack.json)
//   /assets/pk/<pack>/<item>       local pack model (data/packs, see packs.js): <item>.glb or
//                                  <item>.gltf, plus the .bin and texture files beside it
//   /assets/sc/<slug>/meta.json    photoreal scan credits, bounds, orientation (scans.js)
//   /assets/sc/<slug>/<file>       the scan itself (scan.ply or scan.spz: Gaussian splats)

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { unzipSync } from 'fflate';
import { sendFile, sendBody, IMMUTABLE, REVALIDATE } from './http-cache.js';
import { optimizedIn, optimizeInfo, charCopy, texCopy, OPT_VERSION } from './optimize.js';
import { curatedFor, catalog as vettedCatalog } from './curated.js';
import { getProfile, summarizeProfile, profileTier } from './profiles.js';
import { PACKS, PACK_ID, PP_ID, SI_ID, parseAsset, packMeta, packModelFile, readGltfJson, safeNode, allowedPackLicense } from './packs.js';
import { OV_UID, objaverseReady, objaverseRecord, objaverseRefusal, objaverseUrl, searchObjaverse, uidBlocked } from './objaverse.js';
import { SCANS, SC_ID, MAX_SCAN_MB, scanMeta, scanSize, searchScans } from './scans.js';

const ROOT = path.resolve('data', 'assets');
const ANIMS = path.resolve('data', 'anims'); // shared animation libraries (CC0), see public/js/anims.js
const CHARACTERS = path.resolve('data', 'characters', 'mh'); // built parametric humans (tools/characters)
const USER_AGENT = 'World-Prototype/0.1';
const PH_API = 'https://api.polyhaven.com';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PH_TEX_MAPS = { diff: 'Diffuse', nor_gl: 'nor_gl', rough: 'Rough' };
const ACG_MAPS = new Set(['Color', 'NormalGL', 'Roughness', 'Metalness']);
// Every player downloads what gets placed, so very large models are not offered.
export const MAX_MODEL_MB = 40;
const MIME = { '.gltf': 'model/gltf+json', '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.ktx2': 'image/ktx2', '.json': 'application/json' };

async function fetchBuffer(url, allowedHosts, headers = {}) {
  const host = new URL(url).hostname;
  const ok = allowedHosts.some((h) => (h instanceof RegExp ? h.test(host) : h === host));
  if (!ok) throw new Error(`refusing to download from ${host}`);
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}
const phApi = async (p) => JSON.parse((await fetchBuffer(`${PH_API}${p}`, ['api.polyhaven.com'])).toString());

const inflight = new Map();
function once(key, fn) {
  if (!inflight.has(key)) inflight.set(key, fn().finally(() => inflight.delete(key)));
  return inflight.get(key);
}

function inside(dir, rel) {
  const p = path.resolve(dir, rel);
  if (!p.startsWith(dir + path.sep)) throw new Error('bad path');
  return p;
}

/** A requested file inside dir, or null if the path would leave it (answered 404). */
function requested(dir, rel) {
  const p = path.resolve(dir, rel);
  return p.startsWith(dir + path.sep) ? p : null;
}

async function writeFileDeep(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, data);
}

// ---- catalog & search -----------------------------------------------------

let catalog = null;
function phModels() {
  catalog ??= (async () => {
    const file = path.join(ROOT, 'polyhaven-models.json');
    try {
      const st = await fsp.stat(file);
      if (Date.now() - st.mtimeMs < 7 * 86400_000) return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {}
    const data = await phApi('/assets?t=models');
    await writeFileDeep(file, JSON.stringify(data));
    return data;
  })().catch((err) => {
    catalog = null;
    throw err;
  });
  return catalog;
}

export async function modelInfo(id) {
  return (await phModels())[id] ?? null;
}

const sizeCache = new Map();
/** Download size (MB) of a model's 1k glTF with all its files. */
export function modelSizeMB(id) {
  if (!sizeCache.has(id)) {
    const p = phApi(`/files/${id}`).then((files) => {
      const g = files?.gltf?.['1k']?.gltf;
      if (!g) return Infinity;
      const bytes = (g.size ?? 0) + Object.values(g.include ?? {}).reduce((n, f) => n + (f.size ?? 0), 0);
      return Math.round((bytes / 1e6) * 10) / 10;
    });
    p.catch(() => sizeCache.delete(id));
    sizeCache.set(id, p);
  }
  return sizeCache.get(id);
}

const describeModel = (id, m) => {
  const [x, y, z] = (m.dimensions ?? [0, 0, 0]).map((v) => Math.round(v / 10) / 100);
  return {
    asset: `ph:${id}`,
    name: m.name,
    categories: (m.categories ?? []).filter((c) => !c.startsWith('collection')),
    size_m: { width: x, depth: y, height: z },
    polycount: m.polycount,
    thumb: m.thumbnail_url ?? null,
    about: (m.description ?? '').replace(/^Free \dK\s+(model\s*(:|-|of)?\s*)?/i, '').slice(0, 140),
  };
};

/** Simple keyword search over the Poly Haven model catalog. */
export async function searchModels(query, limit = 8) {
  const data = await phModels();
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).map((w) => w.replace(/(es|s)$/, ''));
  const scored = [];
  for (const [id, m] of Object.entries(data)) {
    // Match whole words (or word starts), so "tree" does not match "street".
    const norm = (t) => ` ${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    const strong = norm(`${id} ${m.name}`);
    const tags = norm([...(m.tags ?? []), ...(m.categories ?? [])].join(' '));
    const desc = norm(m.description ?? '');
    let score = 0;
    const has = (hay, w) => new RegExp(` ${w}(s|es)? `).test(hay); // whole words, plurals allowed
    for (const w of words) score += has(strong, w) ? 3 : has(tags, w) ? 2 : has(desc, w) ? 1 : 0;
    // With several words, the last one is the thing itself ("street lamp" must be a lamp).
    const head = words.length > 1 ? words[words.length - 1] : null;
    if (head && !has(strong, head) && !has(tags, head)) continue;
    if (score > 0) scored.push([score, m.download_count ?? 0, id, m]);
  }
  scored.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const top = scored.slice(0, limit * 2);
  const sizes = await Promise.all(top.map(([, , id]) => modelSizeMB(id).catch(() => Infinity)));
  return top
    .map(([, , id, m], i) => ({ ...describeModel(id, m), download_mb: sizes[i] }))
    .filter((r) => r.download_mb <= MAX_MODEL_MB)
    .slice(0, limit);
}

// ---- Sketchfab --------------------------------------------------------------

const SF_API = 'https://api.sketchfab.com/v3';
const SF_UID = /^[a-f0-9]{32}$/;
const SF_HOSTS = ['api.sketchfab.com', /\.sketchfab\.com$/, /^sketchfab-prod-media\.s3[.-][a-z0-9.-]*amazonaws\.com$/, /\.amazonaws\.com$/, /\.cloudfront\.net$/];
const sfToken = () => process.env.SKETCHFAB_API_TOKEN?.trim() || null;
export const sketchfabConnected = () => !!sfToken();
// Only licenses that allow use and redistribution with at most attribution.
const allowedLicense = (lic) => ['by', 'cc0'].includes(lic?.slug) || lic?.label === 'CC Attribution' || (lic?.label ?? '').startsWith('CC0');
const sfApi = async (p, auth = false) =>
  JSON.parse((await fetchBuffer(`${SF_API}${p}`, SF_HOSTS, auth ? { Authorization: `Token ${sfToken()}` } : {})).toString());

const sfArchive = (m) => m.archives?.glb ?? m.archives?.gltf ?? null;
const sfSummary = (m) => {
  const archive = sfArchive(m);
  return {
    asset: `sf:${m.uid}`,
    name: m.name,
    author: m.user?.displayName || m.user?.username,
    license: m.license?.label,
    faces: m.faceCount,
    download_mb: archive?.size ? Math.round(archive.size / 1e5) / 10 : null,
    texture_px: archive?.textureMaxResolution ?? null,
    likes: m.likeCount,
    animated: (m.animationCount ?? 0) > 0,
    thumb: [...(m.thumbnails?.images ?? [])].sort((a, b) => Math.abs(a.width - 256) - Math.abs(b.width - 256))[0]?.url ?? null,
    about: (m.description ?? '').replace(/\s+/g, ' ').slice(0, 120),
  };
};

// Online search answers kept a while: the focus panel's alternatives (and the assistant) ask the same
// few questions again and again, and one Sketchfab search is two to four API calls (1-4 s).
// key -> { at, p }. Failed or empty answers are not kept, so they are asked again next time.
const SEARCH_TTL = 30 * 60_000;
const searchMemo = new Map();
function memoSearch(key, run) {
  const hit = searchMemo.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.p;
  const p = run();
  searchMemo.set(key, { at: Date.now(), p });
  p.then((list) => !list?.length && searchMemo.get(key)?.p === p && searchMemo.delete(key), () => searchMemo.get(key)?.p === p && searchMemo.delete(key));
  if (searchMemo.size > 300) searchMemo.delete(searchMemo.keys().next().value);
  return p;
}

async function searchSketchfab(query, limit, animated = false) {
  const run = (text) => Promise.all(
    ['cc0', 'by'].map((lic) => sfApi(`/search?type=models&q=${encodeURIComponent(text)}&downloadable=true&license=${lic}&count=24${animated ? '&animated=true' : ''}`).then((r) => r.results ?? []).catch(() => [])),
  );
  let lists = await run(query);
  // Sketchfab finds little for long phrases; fall back to the main noun (the last word).
  const words = query.trim().split(/\s+/);
  if (lists.flat().length < limit && words.length > 1) {
    const more = await run(words[words.length - 1]);
    lists = lists.map((l, i) => [...l, ...more[i]]);
  }
  // Interleave the two relevance-ordered lists, then keep what is light enough to stream.
  const merged = [];
  const seen = new Set();
  for (let k = 0; k < 48; k++) for (const list of lists) if (list[k] && !seen.has(list[k].uid) && seen.add(list[k].uid)) merged.push(list[k]);
  return merged
    .filter((m) => allowedLicense(m.license) && !m.isAgeRestricted)
    .map(sfSummary)
    .filter((m) => m.download_mb !== null && m.download_mb <= MAX_MODEL_MB && (m.faces ?? 0) <= 400_000)
    .slice(0, limit)
    .map((m) => (keepSfThumb(m.asset.slice(3), m.thumb), m));
}

const sfMetaCache = new Map();
function sfModel(uid) {
  if (!sfMetaCache.has(uid)) {
    const p = sfApi(`/models/${uid}`);
    p.catch(() => sfMetaCache.delete(uid));
    sfMetaCache.set(uid, p);
  }
  return sfMetaCache.get(uid);
}

// Sketchfab thumbnail URLs, kept on disk (data/cache/sf-thumbs.json): the API can take 10-40 s per
// model, and the focus panel's alternatives list the same vetted picks after every server start.
const THUMBS_FILE = path.resolve('data', 'cache', 'sf-thumbs.json');
let sfThumbs = null, thumbsTimer = null;
function sfThumbStore() {
  if (!sfThumbs) {
    try {
      sfThumbs = JSON.parse(fs.readFileSync(THUMBS_FILE, 'utf8'));
    } catch {
      sfThumbs = {};
    }
  }
  return sfThumbs;
}
function keepSfThumb(id, url) {
  const store = sfThumbStore();
  if (!url || store[id] === url) return;
  store[id] = url;
  clearTimeout(thumbsTimer);
  thumbsTimer = setTimeout(() => writeFileDeep(THUMBS_FILE, JSON.stringify(store)).catch(() => {}), 2000);
}

/** Thumbnail URL for a library asset (null if unknown). */
export async function assetThumb(asset) {
  const { src, id } = parseAsset(asset);
  if (src === 'pk') return packEntry(asset)?.thumb ?? null; // a preview image the pack ships, if any
  if (src === 'ph') return (await modelInfo(id))?.thumbnail_url ?? null;
  if (src === 'sf' && SF_UID.test(id)) {
    const known = sfThumbStore()[id] ?? cachedMeta('sf', id)?.thumb;
    if (known) return known;
    const m = await sfModel(id).catch(() => null);
    const url = [...(m?.thumbnails?.images ?? [])].sort((a, b) => Math.abs(a.width - 256) - Math.abs(b.width - 256))[0]?.url ?? null;
    keepSfThumb(id, url);
    return url;
  }
  if (src === 'pp' && PP_ID.test(id)) return cachedMeta('pp', id)?.thumb ?? (polyPizzaConnected() ? ppSummary(await ppModel(id).catch(() => ({}))).thumb : null);
  if (src === 'si' && SI_ID.test(id)) return cachedMeta('si', id)?.thumb ?? (await siInfo(id).catch(() => null))?.thumb ?? null;
  return null;
}

/** The catalog entry of a local pack model (written by tools/packs/import.mjs), or null. */
function packEntry(asset) {
  try {
    return vettedCatalog().find((e) => e.asset === asset) ?? null;
  } catch {
    return null;
  }
}

/** Throws unless the model file has a node selected by "#<node>" (the client takes the first one). */
const nodeCache = new Map(); // file -> { mtime, names: Set }
async function checkNode(asset, file, node) {
  const mtime = (await fsp.stat(file)).mtimeMs;
  let hit = nodeCache.get(file);
  if (hit?.mtime !== mtime) {
    hit = { mtime, names: new Set((readGltfJson(file).nodes ?? []).map((n) => safeNode(n.name)).filter(Boolean)) };
    if (nodeCache.size > 500) nodeCache.clear();
    nodeCache.set(file, hit);
  }
  if (hit.names.has(node)) return;
  const some = [...hit.names].slice(0, 30).join(', ');
  throw new Error(`${asset}: the model has no part named "${node}". Its named parts: ${some || 'none'}${hit.names.size > 30 ? ', ...' : ''}.`);
}

/** { name, tags, polycount, download_mb } for "ph:<id>", "sf:<uid>", "pp:<id>", "si:<uuid>", "ov:<uid>" or "pk:<pack>/<item>" (throws with a clear message on problems). */
export async function assetInfo(asset) {
  const { src, id, node, pack, item } = parseAsset(asset);
  if (src === 'sc') {
    // A photoreal scan (scans.js): only what was imported here, with an allowed licence.
    if (node || !SC_ID.test(id)) return null;
    const meta = scanMeta(id);
    if (!meta) return null;
    const size = scanSize(meta);
    return { name: meta.name, tags: [...(meta.tags ?? []), 'scan'], polycount: null, download_mb: meta.bytes ? Math.round(meta.bytes / 1e5) / 10 : null, height_m: size ? Math.round(size.h * 100) / 100 : null, scan: true, splats: meta.splats ?? null, max_mb: MAX_SCAN_MB };
  }
  if (src === 'pk') {
    const meta = packMeta(pack);
    if (!meta) {
      if (PACK_ID.test(pack) && fs.existsSync(path.join(PACKS, pack))) throw new Error(`Pack "${pack}" has no pack.json with a CC0 or CC-BY license, so its models are not served.`);
      return null;
    }
    const file = packModelFile(pack, item);
    if (!file) return null;
    if (node) await checkNode(asset, file, node);
    const e = packEntry(asset);
    const name = e?.name ?? (node ?? item.split('/').pop()).replace(/[_.-]+/g, ' ').trim();
    const mb = e?.download_mb ?? Math.round((fs.statSync(file).size / 1e6) * 10) / 10;
    return { name, tags: [...(e?.tags ?? []), ...(e?.kind ? [e.kind] : [])], polycount: e?.faces ?? null, download_mb: mb, height_m: e?.height ?? null, pack: meta.name };
  }
  if (src === 'ph') {
    const m = await modelInfo(id);
    if (!m) return null;
    const h = m.dimensions?.[2] > 0 ? Math.round(m.dimensions[2] / 10) / 100 : null; // mm, Z up
    const mb = await modelSizeMB(id);
    if (node) {
      // One named node of a set (rows of variants): its own size is only known once loaded.
      if (mb > MAX_MODEL_MB) return { name: `${m.name} (${node})`, tags: [], polycount: m.polycount, download_mb: mb, height_m: null };
      await checkNode(asset, path.join(await ensurePhModel(id), `${id}_1k.gltf`), node);
      return { name: `${m.name} (${node.replace(/_/g, ' ')})`, tags: [...(m.tags ?? []), ...(m.categories ?? [])], polycount: m.polycount, download_mb: mb, height_m: null };
    }
    return { name: m.name, tags: [...(m.tags ?? []), ...(m.categories ?? [])], polycount: m.polycount, download_mb: mb, height_m: h };
  }
  if (src === 'sf' && SF_UID.test(id)) {
    // A model already in the cache (placed before, or imported by tools/library) carries its own
    // credits, so it works without the token and when the API is down or over its quota.
    const local = cachedMeta('sf', id);
    const m = sketchfabConnected() ? await sfModel(id).catch(() => null) : null;
    if (!m && local) {
      if (!allowedPackLicense(local.license)) throw new Error(`${asset} is licensed "${local.license}", which is not allowed here (only CC0 and CC Attribution).`);
      const e = packEntry(asset);
      return { name: e?.name ?? local.name, tags: [...(e?.tags ?? []), ...(e?.kind ? [e.kind] : [])], polycount: e?.faces ?? null, download_mb: e?.download_mb ?? null };
    }
    if (!sketchfabConnected()) throw new Error('Sketchfab is not connected (no SKETCHFAB_API_TOKEN on the server), and this model is not in the local cache. Use other assets instead.');
    if (!m) return null;
    if (!allowedLicense(m.license)) throw new Error(`${asset} is licensed "${m.license?.label}", which is not allowed here (only CC0 and CC Attribution).`);
    if (m.isDownloadable === false) throw new Error(`${asset} is not downloadable.`);
    // Model details carry no archive sizes; the size limit is enforced again at download time.
    return { name: m.name, tags: (m.tags ?? []).map((t) => t.name ?? t), polycount: m.faceCount, download_mb: null };
  }
  if (src === 'pp' && PP_ID.test(id)) {
    const local = cachedMeta('pp', id);
    if (local) return { name: local.name, tags: [], polycount: null, download_mb: null };
    if (!polyPizzaConnected()) throw new Error('Poly Pizza is not connected (no POLY_PIZZA_API_KEY on the server), and this model is not in the local cache.');
    const m = await ppModel(id).catch(() => null);
    if (!m?.ID) return null;
    if (!allowedPackLicense(m.Licence)) throw new Error(`${asset} is licensed "${m.Licence}", which is not allowed here (only CC0 and CC-BY).`);
    return { name: ppText(m.Title, 80), tags: [...(Array.isArray(m.Tags) ? m.Tags : []), m.Category].filter((t) => typeof t === 'string'), polycount: m['Tri Count'] ?? null, download_mb: null };
  }
  if (src === 'si' && SI_ID.test(id)) {
    const local = cachedMeta('si', id);
    if (local) return { name: local.name, tags: [], polycount: null, download_mb: null, height_m: local.height_m ?? null };
    const info = await siInfo(id).catch(() => null);
    if (!info) return null;
    if (!info.cc0) throw new Error(`${asset} is not marked CC0 (Open Access) by the Smithsonian, so it is not used here.`);
    return { name: info.name, tags: [], polycount: null, download_mb: null, height_m: info.height_m };
  }
  if (src === 'ov' && OV_UID.test(id)) {
    // The index decides (licence, blocklist, takedowns); a model in the cache also works without it.
    const rec = await objaverseRecord(id);
    if (rec) {
      const why = objaverseRefusal(rec);
      if (why) throw new Error(`${asset} is not offered here: ${why}. Pick another model.`);
      return { name: rec.name, tags: [...rec.tags, ...rec.categories, ...(rec.lvis ? [rec.lvis] : [])], polycount: rec.faces, download_mb: rec.bytes ? Math.round(rec.bytes / 1e5) / 10 : null };
    }
    if (uidBlocked(id)) throw new Error(`${asset} is not offered here: it was taken down.`);
    const local = cachedMeta('ov', id);
    if (local) return { name: local.name, tags: [], polycount: null, download_mb: null };
    if (!objaverseReady()) throw new Error('The Objaverse index is not built on this server (npm run objaverse:index), and this model is not in the local cache. Use other assets instead.');
    return null;
  }
  return null;
}

/**
 * Search Poly Haven, the local packs, Smithsonian 3D and (when connected) Sketchfab and Poly Pizza;
 * behind them all, Objaverse (when its index is built): unvetted, marked vetted: false.
 */
// wait: at most this many ms for the online sources (Sketchfab, Poly Pizza); a slower answer is left
// out of this reply, but the search goes on and is kept (memoSearch), so the next ask has it.
export async function searchAssets(query, { source = 'all', limit = 8, animated = false, adult = false, wait = 0 } = {}) {
  const wantPh = (source === 'all' || source === 'polyhaven') && !animated;
  const wantSf = (source === 'all' || source === 'sketchfab') && sketchfabConnected();
  const wantPk = source === 'all' || source === 'packs'; // local packs (data/packs): no download limits
  const wantPp = (source === 'all' || source === 'polypizza') && polyPizzaConnected();
  // Museum scans are heavy and few: a couple at most unless asked for by name, and in a general
  // search only when the query sounds like museum or scan content (the API is slow).
  const wantSi = (source === 'smithsonian' || (source === 'all' && SI_HINT.test(query))) && !animated;
  const wantOv = (source === 'all' || source === 'objaverse') && objaverseReady();
  // Photoreal scans imported here (scans.js): all that match when asked for; in a general search the
  // two best matches, after the vetted picks.
  const scans = source === 'scans' || source === 'all' ? searchScans(query, source === 'scans' ? limit : 2) : [];
  if (source === 'scans' && !scans.length) return [{ note: 'No photoreal scans match (or none are imported on this server: npm run import:inbox with .ply / .spz files).' }];
  if (source === 'scans') return scans;
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r([]), ms))]);
  const capped = (p) => (wait > 0 ? within(p, wait) : p);
  const [ph, sf, pp, si] = await Promise.all([
    wantPh ? searchModels(query, limit).catch(() => []) : [],
    wantSf ? capped(memoSearch(`sf|${query}|${limit}|${animated}`, () => searchSketchfab(query, limit, animated)).catch(() => [])) : [],
    wantPp ? capped(memoSearch(`pp|${query}|${source === 'all' ? Math.min(limit, 5) : limit}|${animated}`, () => searchPolyPizza(query, source === 'all' ? Math.min(limit, 5) : limit, animated)).catch(() => [])) : [],
    wantSi ? within(searchSmithsonianCached(query, source === 'all' ? 2 : Math.min(limit, 5)).catch(() => []), source === 'all' ? 2500 : 30_000) : [],
  ]);
  // Vetted picks first (right size, real animations), then search results.
  const curated = [
    // Vetted picks need Sketchfab only to be downloaded: those already in the cache always count.
    ...(source === 'all' || source === 'sketchfab' ? curatedFor(query, { adult }).filter((c) => wantSf || isCached(c.asset)).map((c) => ({ ...c, source: c.asset.startsWith('ph:') ? 'polyhaven' : 'sketchfab', note: 'vetted pick; use height_m' })) : []),
    ...(wantPk ? curatedFor(query, { packs: true, animated, limit: Math.max(limit, 8), adult }).map((c) => ({ ...c, source: 'pack' })) : []),
  ];
  const seen = new Set(curated.map((c) => c.asset));
  const out = [
    ...curated,
    ...scans,
    ...ph.map((m) => ({ ...m, source: 'polyhaven', license: 'CC0' })),
    ...sf.filter((m) => !seen.has(m.asset)).map((m) => ({ ...m, source: 'sketchfab' })),
    ...pp.map((m) => ({ ...m, source: 'polypizza', note: 'low-poly; pass height' })),
    ...si.map((m) => ({ ...m, source: 'smithsonian' })),
  ];
  if (wantOv) {
    // The unvetted fallback, always last: a few when the library answers well, more when it has little.
    const n = source === 'objaverse' ? limit : curated.length >= 3 ? 3 : Math.min(6, limit);
    const have = new Set(out.map((r) => r.asset.replace(/^sf:/, 'ov:'))); // the same model, already offered from Sketchfab
    const ov = (await searchObjaverse(query, { limit: n + 4, animated }).catch(() => [])).filter((m) => !have.has(m.asset)).slice(0, n);
    out.push(...ov.map((m) => ({ ...m, source: 'objaverse', vetted: false, note: 'unvetted community model: judge it by its caption, pass height' })));
  }
  if (source === 'objaverse' && !objaverseReady()) return [{ note: 'The Objaverse index is not built on this server (npm run objaverse:index).' }];
  if (source === 'sketchfab' && !sketchfabConnected() && !out.length) return [{ note: 'Sketchfab is not connected on this server.' }];
  if (source === 'polypizza' && !polyPizzaConnected()) return [{ note: 'Poly Pizza is not connected on this server (no POLY_PIZZA_API_KEY).' }];
  // Models measured in use (profiles.js) say what they can do, and well-profiled ones rank
  // higher within the vetted picks and within the search results.
  const ranked = out.map((r, i) => {
    const p = getProfile(r.asset);
    return { r: p ? { ...r, profile: summarizeProfile(p) } : r, curated: r.curated ? 1 : 0, unvetted: r.vetted === false ? 1 : 0, tier: profileTier(p, { animated }), i };
  });
  ranked.sort((a, b) => b.curated - a.curated || a.unvetted - b.unvetted || b.tier - a.tier || a.i - b.i);
  return ranked.map((x) => x.r);
}

/** meta.json of a model in the cache (data/assets/<src>/<id>/, complete downloads only), or null. */
function cachedMeta(src, id) {
  const dir = path.join(ROOT, src, id);
  try {
    if (!fs.existsSync(path.join(dir, '.complete'))) return null;
    return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Stores one downloaded GLB with its credits as data/assets/<src>/<id>/ (model.glb, meta.json, .complete). */
async function saveModel(src, id, glb, meta) {
  if (glb.length < 20 || glb.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB file');
  if (glb.length > MAX_MODEL_MB * 1e6) throw new Error('too large');
  const dir = path.join(ROOT, src, id);
  await writeFileDeep(path.join(dir, 'model.glb'), glb);
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, file: 'model.glb' }));
  await fsp.writeFile(path.join(dir, '.complete'), '');
  return dir;
}

// ---- Poly Pizza -----------------------------------------------------------------
// https://poly.pizza: low-poly models (Google Poly, Quaternius, Kenney...), each CC0 or CC-BY 3.0,
// as GLB. Its API (v1.1) needs a free key (POLY_PIZZA_API_KEY, from https://poly.pizza/settings/api).
// The terms allow automated access through the API only, and CC-BY models need their credit shown
// (the Credits panel). Ids: "pp:<model id>".

// A local stand-in for the API (tests only); anything but localhost is ignored.
const PP_TEST = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(process.env.POLY_PIZZA_API_URL ?? '') ? process.env.POLY_PIZZA_API_URL : null;
const PP_API = PP_TEST ?? 'https://api.poly.pizza/v1.1';
const PP_HOSTS = PP_TEST ? ['localhost', '127.0.0.1'] : ['api.poly.pizza', 'static.poly.pizza'];
const ppKey = () => process.env.POLY_PIZZA_API_KEY?.trim() || null;
export const polyPizzaConnected = () => !!ppKey();
const ppGet = (url) => fetchBuffer(url, PP_HOSTS, { 'x-auth-token': ppKey() });
const ppModels = new Map(); // id -> model, from searches and lookups
function ppModel(id) {
  if (!ppModels.has(id)) {
    const p = ppGet(`${PP_API}/model/${encodeURIComponent(id)}`).then((b) => JSON.parse(b.toString()));
    p.catch(() => ppModels.delete(id));
    ppModels.set(id, p);
  }
  return Promise.resolve(ppModels.get(id));
}
const ppText = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const ppSummary = (m) => ({
  asset: `pp:${m.ID}`,
  name: ppText(m.Title, 80),
  author: ppText(m.Creator?.Username, 80) || 'unknown',
  license: allowedPackLicense(m.Licence),
  faces: m['Tri Count'] ?? null,
  download_mb: null, // low-poly GLBs, usually well under 1 MB; the limit is enforced at download
  animated: !!m.Animated,
  thumb: typeof m.Thumbnail === 'string' && m.Thumbnail.startsWith('https://') ? m.Thumbnail : null,
  about: ppText(m.Description, 120),
});

async function searchPolyPizza(query, limit, animated = false) {
  const q = encodeURIComponent(query.trim().slice(0, 80));
  const r = JSON.parse((await ppGet(`${PP_API}/search/${q}?Limit=${Math.min(32, limit * 2)}${animated ? '&Animated=1' : ''}`)).toString());
  const out = [];
  for (const m of r.results ?? []) {
    if (typeof m?.ID !== 'string' || !PP_ID.test(m.ID) || !allowedPackLicense(m.Licence)) continue;
    if (ppModels.size > 2000) ppModels.clear();
    ppModels.set(m.ID, m);
    out.push(ppSummary(m));
  }
  return out.slice(0, limit);
}

function ensurePpModel(id) {
  const dir = path.join(ROOT, 'pp', id);
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`pp:${id}`, async () => {
    if (!polyPizzaConnected()) throw new Error('Poly Pizza is not connected');
    const m = await ppModel(id);
    const license = allowedPackLicense(m?.Licence);
    if (!license) throw new Error(`license not allowed: ${m?.Licence}`);
    if (typeof m.Download !== 'string') throw new Error('no download offered');
    const user = ppText(m.Creator?.Username, 80);
    await saveModel('pp', id, await ppGet(m.Download), {
      id,
      source: 'Poly Pizza',
      name: ppText(m.Title, 120) || id,
      author: user || 'unknown',
      author_url: user ? `https://poly.pizza/u/${encodeURIComponent(user)}` : undefined,
      license: license === 'CC0' ? 'CC0 1.0' : license.replace('CC-BY-', 'CC-BY '),
      license_url: license === 'CC0' ? 'https://creativecommons.org/publicdomain/zero/1.0/' : `https://creativecommons.org/licenses/by/${license.split('-').pop()}/`,
      url: `https://poly.pizza/m/${id}`,
      thumb: ppSummary(m).thumb ?? undefined,
    });
    console.log(`[assets] downloaded Poly Pizza model ${id} "${m.Title}" by ${user} (${license})`);
    queueOptimize(dir, `pp:${id}`);
    return dir;
  });
}

// ---- Smithsonian 3D ---------------------------------------------------------------
// https://3d.si.edu: photo-scanned museum objects (fossils, spacecraft, furniture, sculpture).
// Only Open Access objects (CC0) are used: the object's record must say so. No key is needed.
// The scans are heavy (100-150k triangles, 8-25 MB), so few are offered per search, and they
// come in real size (the record carries the object's bounds). Ids: "si:<3d package uuid>".

const SI_API = 'https://3d-api.si.edu';
const SI_HOSTS = ['3d-api.si.edu'];
let siChain = Promise.resolve();
/** One request at a time, a moment apart: the API is a shared public service. */
function siGet(url) {
  const p = siChain.then(() => fetchBuffer(url, SI_HOSTS));
  siChain = p.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 300)));
  return p;
}
const siCache = new Map(); // uuid -> Promise<info>
/** { name, author, cc0, url, height_m, thumb } of an object, from its Voyager document. */
function siInfo(id) {
  if (!siCache.has(id)) {
    const base = `${SI_API}/content/document/3d_package:${id}`;
    const p = siGet(`${base}/document.json`).then((b) => {
      const doc = JSON.parse(b.toString());
      let entry = null;
      for (const m of doc.metas ?? []) {
        try {
          entry ??= JSON.parse(m.collection?.edanEntry);
        } catch {}
      }
      const d = entry?.content?.descriptiveNonRepeating ?? {};
      // Open Access = the record and every media item it lists are marked CC0.
      const cc0 = d.metadata_usage?.access === 'CC0' && (d.online_media?.media ?? []).every((x) => !x.usage?.access || x.usage.access === 'CC0');
      const models = doc.models ?? [];
      const box = models.length === 1 ? models[0].boundingBox : null;
      const unit = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048 }[models[0]?.units] ?? null;
      const h = box && unit ? (box.max[1] - box.min[1]) * unit : null;
      const link = [d.record_link, d.guid].find((u) => typeof u === 'string' && /^https?:\/\/[^\s"<>]+$/.test(u));
      const hasThumb = models.some((m) => (m.derivatives ?? []).some((v) => v.usage === 'Image2D' && v.quality === 'Thumb' && v.assets?.[0]?.uri === 'scene-image-thumb.jpg'));
      return {
        name: ppText(entry?.title ?? d.title?.content, 120) || 'Smithsonian object',
        author: ppText(d.data_source, 120) || 'Smithsonian Institution',
        cc0,
        url: link ?? 'https://3d.si.edu/',
        height_m: h > 0.005 && h < 300 ? Math.round(h * 1000) / 1000 : null,
        thumb: hasThumb ? `${base}/scene-image-thumb.jpg` : null,
      };
    });
    p.catch(() => siCache.delete(id));
    if (siCache.size > 500) siCache.clear();
    siCache.set(id, p);
  }
  return siCache.get(id);
}
/** Of an object's files, the plain GLB a browser can load as it is (no Draco), smallest first. */
function siPick(rows) {
  return rows
    .map((r) => r.content ?? {})
    .filter((c) => c.usage === 'Download3D' && c.file_type === 'glb' && c.draco_compressed !== true && typeof c.uri === 'string' && !/draco/i.test(c.uri) && !(c.file_size > MAX_MODEL_MB * 1e6))
    .sort((a, b) => (a.file_size ?? 1e12) - (b.file_size ?? 1e12))[0] ?? null;
}
const siId = (modelUrl) => String(modelUrl ?? '').replace(/^3d_package:/, '');

// Queries worth asking the Smithsonian about in a general search (museum objects, scans).
const SI_HINT = /\b(museum|smithsonian|scan(ned)?|fossils?|dinosaurs?|skeletons?|skulls?|bones?|mammoth|trilobite|meteorites?|specimens?|artifacts?|artefacts?|relics?|antiques?|ancient|historic(al)?|exhibits?|sculptures?|statues?|busts?|figurines?|carvings?|idols?|masks?|totems?|mummy|sarcophagus|vases?|pottery|amphora|urns?|coins?|spacecraft|space ?capsules?|capsules?|rockets?|lunar|apollo|satellites?|telescopes?|astronaut)\b/i;

// Finished searches by query: results for 30 min, "nothing found" for 6 h. A search that outlives
// the caller's timeout still lands here, so the next identical query is answered at once.
const siSearches = new Map(); // "limit|query" -> { at, ttl, p }
function searchSmithsonianCached(query, limit) {
  const key = `${limit}|${query.trim().toLowerCase().slice(0, 80)}`;
  const hit = siSearches.get(key);
  if (hit && (hit.ttl === null || Date.now() - hit.at < hit.ttl)) return hit.p;
  const entry = { at: Date.now(), ttl: null, p: null };
  entry.p = searchSmithsonian(query, limit).then(
    (list) => {
      entry.at = Date.now();
      entry.ttl = list.length ? 30 * 60_000 : 6 * 3600_000;
      return list;
    },
    (err) => {
      siSearches.delete(key); // errors are not remembered
      throw err;
    },
  );
  if (siSearches.size > 1000) siSearches.clear();
  siSearches.set(key, entry);
  return entry.p;
}

async function searchSmithsonian(query, limit) {
  const r = JSON.parse((await siGet(`${SI_API}/api/v1.0/content/file/search?q=${encodeURIComponent(query.trim().slice(0, 80))}&file_type=glb&rows=100`)).toString());
  const groups = new Map();
  for (const row of r.rows ?? []) {
    const id = siId(row.content?.model_url);
    if (SI_ID.test(id)) groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  const out = [];
  for (const [id, rows] of groups) {
    if (out.length >= limit) break;
    const file = siPick(rows);
    if (!file) continue;
    const info = await siInfo(id).catch(() => null);
    if (!info?.cc0) continue;
    out.push({
      asset: `si:${id}`, name: info.name, author: info.author, license: 'CC0', faces: null,
      download_mb: file.file_size ? Math.round(file.file_size / 1e5) / 10 : null, height_m: info.height_m, animated: false, thumb: info.thumb,
      about: 'Museum photo scan in real size (about 100-150k triangles): one hero object, not for repeating.',
    });
  }
  return out;
}

function ensureSiModel(id) {
  const dir = path.join(ROOT, 'si', id);
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`si:${id}`, async () => {
    const info = await siInfo(id);
    if (!info.cc0) throw new Error('not an Open Access (CC0) object');
    const r = JSON.parse((await siGet(`${SI_API}/api/v1.0/content/file/search?model_url=${encodeURIComponent(`3d_package:${id}`)}&file_type=glb&rows=50`)).toString());
    const file = siPick((r.rows ?? []).filter((row) => siId(row.content?.model_url) === id));
    if (!file) throw new Error('no plain GLB small enough to stream');
    await saveModel('si', id, await siGet(file.uri), {
      id, source: 'Smithsonian 3D', name: info.name, author: info.author, license: 'CC0', license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      url: info.url, thumb: info.thumb ?? undefined, height_m: info.height_m ?? undefined,
    });
    console.log(`[assets] downloaded Smithsonian model ${id} "${info.name}" (${info.author}, CC0)`);
    queueOptimize(dir, `si:${id}`);
    return dir;
  });
}

// ---- Objaverse ------------------------------------------------------------------
// GLB files of the allenai/objaverse dataset on Hugging Face, fetched anonymously on first use,
// one at a time. The record in the local index (objaverse.js) gives the file, the size and the
// credits; the blocklist and takedowns are checked again here, before anything is downloaded.

const OV_HOSTS = ['huggingface.co'];
let ovChain = Promise.resolve();
/** Downloads a file of at most maxBytes (checked before and while it arrives). Redirects to the host's CDN are followed. */
async function fetchCapped(url, allowedHosts, maxBytes) {
  if (!allowedHosts.includes(new URL(url).hostname)) throw new Error('refusing to download from that host');
  const token = process.env.HF_TOKEN?.trim(); // optional: a free Hugging Face token raises the anonymous rate limits
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${res.status} for ${url}`);
  }
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel();
    throw new Error('too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('too large'); // leaving the loop cancels the download
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function ensureOvModel(uid) {
  const dir = path.join(ROOT, 'ov', uid);
  if (uidBlocked(uid)) return Promise.reject(Object.assign(new Error('taken down'), { code: 'ENOENT' }));
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`ov:${uid}`, async () => {
    const rec = await objaverseRecord(uid);
    if (!rec) throw new Error(objaverseReady() ? 'not in the Objaverse index (unknown, or not CC0 / CC-BY)' : 'the Objaverse index is not built');
    const why = objaverseRefusal(rec);
    if (why) throw new Error(`refused: ${why}`);
    if (rec.bytes > MAX_MODEL_MB * 1e6) throw new Error('too large');
    const job = ovChain.then(() => fetchCapped(objaverseUrl(rec), OV_HOSTS, MAX_MODEL_MB * 1e6));
    ovChain = job.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 300)));
    await saveModel('ov', uid, await job, {
      uid,
      source: 'Objaverse (Sketchfab)',
      name: rec.name,
      author: rec.author,
      author_url: rec.author_url,
      license: rec.license,
      license_url: rec.license_url,
      url: rec.url,
    });
    console.log(`[assets] downloaded Objaverse model ${uid} "${rec.name}" by ${rec.author} (${rec.license})`);
    queueOptimize(dir, `ov:${uid}`);
    return dir;
  });
}

function ensureSfModel(uid) {
  const dir = path.join(ROOT, 'sf', uid);
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`sf:${uid}`, async () => {
    if (!sketchfabConnected()) throw new Error('Sketchfab is not connected');
    const m = await sfModel(uid);
    if (!allowedLicense(m.license)) throw new Error(`license not allowed: ${m.license?.label}`);
    const dl = await sfApi(`/models/${uid}/download`, true);
    let file;
    if (dl.glb?.url) {
      if (dl.glb.size > MAX_MODEL_MB * 1e6) throw new Error('too large');
      await writeFileDeep(path.join(dir, 'model.glb'), await fetchBuffer(dl.glb.url, SF_HOSTS));
      file = 'model.glb';
    } else if (dl.gltf?.url) {
      if (dl.gltf.size > MAX_MODEL_MB * 1e6) throw new Error('too large');
      const entries = unzipSync(new Uint8Array(await fetchBuffer(dl.gltf.url, SF_HOSTS)));
      for (const [name, data] of Object.entries(entries)) {
        if (name.endsWith('/')) continue;
        await writeFileDeep(inside(dir, name), data);
        if (name.endsWith('.gltf') && !file) file = name;
      }
      if (!file) throw new Error('no .gltf in the archive');
    } else throw new Error('no glTF download offered');
    const meta = {
      uid,
      name: m.name,
      author: m.user?.displayName || m.user?.username,
      author_url: m.user?.profileUrl,
      license: m.license?.label,
      license_url: m.license?.url,
      url: m.viewerUrl,
      file,
    };
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
    await fsp.writeFile(path.join(dir, '.complete'), '');
    console.log(`[assets] downloaded Sketchfab model ${uid} "${m.name}" by ${meta.author} (${meta.license})`);
    queueOptimize(dir, `sf:${uid}`);
    return dir;
  });
}

/** Animation names in a model (downloads it if needed). */
const clipCache = new Map();
export function modelClips(asset) {
  return modelAnimations(asset).then((list) => list.map((a, i) => a.name || `clip ${i + 1}`));
}

/**
 * Animation names exactly as three.js names them when it loads the model (unnamed ones are
 * "animation_<index>"). Only for models already cached here: never downloads.
 */
export async function modelClipNames(asset) {
  if (!isCached(asset)) throw new Error('not cached');
  return (await modelAnimations(asset)).map((a, i) => a.name || `animation_${i}`);
}

/** The main file of a library model (its original, not the optimized copy). Downloads it if needed. */
export async function modelFile(asset) {
  const { src, id, pack, item } = parseAsset(asset);
  if (src === 'sc') throw new Error(`${asset} is a photoreal scan (Gaussian splats), not a model file`);
  if (src === 'pk') {
    const file = packModelFile(pack, item);
    if (!file) throw new Error(`unknown pack model ${asset}`);
    return file;
  }
  if (src === 'sf') {
    const dir = await ensureSfModel(id);
    return path.join(dir, JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')).file);
  }
  if (src === 'pp' || src === 'si' || src === 'ov') return path.join(await (src === 'pp' ? ensurePpModel(id) : src === 'si' ? ensureSiModel(id) : ensureOvModel(id)), 'model.glb');
  return path.join(await ensurePhModel(id), `${id}_1k.gltf`);
}

/** modelFile for a model already downloaded here, else null (never downloads). */
export function cachedModelFile(asset) {
  if (!isCached(asset)) return null;
  const { src, id, pack, item } = parseAsset(asset);
  if (src === 'sc') return null; // a scan has no glTF (scans.js gives its size)
  if (src === 'pk') return packModelFile(pack, item);
  if (src === 'sf') return mainFileOf(path.join(ROOT, 'sf', id));
  if (src === 'pp' || src === 'si' || src === 'ov') return path.join(ROOT, src, id, 'model.glb');
  return path.join(ROOT, 'ph', 'models', id, `${id}_1k.gltf`);
}

function modelAnimations(asset) {
  if (!clipCache.has(asset)) {
    const p = (async () => {
      const json = readGltfJson(await modelFile(asset)); // .glb or .gltf
      return (json.animations ?? []).map((a) => ({ name: typeof a.name === 'string' ? a.name : '' }));
    })();
    p.catch(() => clipCache.delete(asset));
    clipCache.set(asset, p);
  }
  return clipCache.get(asset);
}

/** Whether a library model ("sf:<uid>" / "ph:<id>") is downloaded and complete on this server. */
export function isCached(asset) {
  if (typeof asset !== 'string') return false;
  const { src, id, pack, item } = parseAsset(asset);
  if (src === 'pk') return !!packModelFile(pack, item);
  if (src === 'sf' && SF_UID.test(id)) return fs.existsSync(path.join(ROOT, 'sf', id, '.complete'));
  if ((src === 'pp' && PP_ID.test(id)) || (src === 'si' && SI_ID.test(id)) || (src === 'ov' && OV_UID.test(id))) return fs.existsSync(path.join(ROOT, src, id, '.complete'));
  if (src === 'ph' && ID.test(id)) return fs.existsSync(path.join(ROOT, 'ph', 'models', id, '.complete'));
  if (src === 'sc' && SC_ID.test(id)) return !!scanMeta(id);
  return false;
}

// ---- downloads ----------------------------------------------------------

function ensurePhModel(id) {
  const dir = path.join(ROOT, 'ph', 'models', id);
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`phm:${id}`, async () => {
    if (!(await modelInfo(id))) throw new Error(`unknown model ${id}`);
    if ((await modelSizeMB(id)) > MAX_MODEL_MB) throw new Error(`${id} is too large to stream`);
    const files = await phApi(`/files/${id}`);
    const g = files?.gltf?.['1k']?.gltf;
    if (!g) throw new Error(`no 1k glTF for ${id}`);
    const entries = [[`${id}_1k.gltf`, g.url], ...Object.entries(g.include ?? {}).map(([rel, v]) => [rel, v.url])];
    await Promise.all(entries.map(async ([rel, url]) => writeFileDeep(inside(dir, rel), await fetchBuffer(url, ['dl.polyhaven.org']))));
    await fsp.writeFile(path.join(dir, '.complete'), '');
    console.log(`[assets] downloaded Poly Haven model ${id}`);
    queueOptimize(dir, `ph:${id}`);
    return dir;
  });
}

function ensurePhTexture(id, map, size = '1k') {
  const file = path.join(ROOT, 'ph', 'tex', id, `${map}${size === '1k' ? '' : `.${size}`}.jpg`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  return once(`pht:${id}:${map}:${size}`, async () => {
    const files = await phApi(`/files/${id}`);
    const url = files?.[PH_TEX_MAPS[map]]?.[size]?.jpg?.url;
    if (!url) throw new Error(`no ${map} map for ${id}`);
    await writeFileDeep(file, await fetchBuffer(url, ['dl.polyhaven.org']));
    return file;
  });
}

/** A Poly Haven HDRI sky (set_environment sky "hdri": public/js/env.js), as Radiance .hdr, 1k or 2k. */
function ensurePhHdri(id, size = '2k') {
  const file = path.join(ROOT, 'ph', 'hdri', id, `${size}.hdr`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  return once(`phh:${id}:${size}`, async () => {
    const files = await phApi(`/files/${id}`);
    const url = files?.hdri?.[size]?.hdr?.url;
    if (!url) throw new Error(`no ${size} HDRI for ${id}`);
    await writeFileDeep(file, await fetchBuffer(url, ['dl.polyhaven.org']));
    console.log(`[assets] downloaded Poly Haven HDRI ${id} (${size})`);
    return file;
  });
}

function ensureAcgMaterial(id) {
  const dir = path.join(ROOT, 'acg', id);
  if (fs.existsSync(path.join(dir, '.complete'))) return Promise.resolve(dir);
  return once(`acg:${id}`, async () => {
    const zip = await fetchBuffer(`https://ambientcg.com/get?file=${id}_1K-JPG.zip`, ['ambientcg.com']);
    const entries = unzipSync(new Uint8Array(zip));
    for (const [name, data] of Object.entries(entries)) {
      const m = name.match(/_(Color|NormalGL|Roughness|Metalness)\.jpg$/);
      if (m) await writeFileDeep(path.join(dir, `${m[1]}.jpg`), data);
    }
    await fsp.writeFile(path.join(dir, '.complete'), '');
    console.log(`[assets] downloaded ambientCG material ${id}`);
    return dir;
  });
}

// ---- optimized copies (server/optimize.js, tools/optimize-assets.mjs) ---------------------------
//
// Each cached model gets a smaller copy (optimized.glb beside the original), made once by
// tools/optimize-assets.mjs: right after a download, or the first time a model downloaded before
// is served, in a separate low-priority process, one model at a time. Set WORLD_OPTIMIZE=0 to
// switch that off (models are then served as they are, unless already optimized).

const OPTIMIZE = process.env.WORLD_OPTIMIZE !== '0';
const optQueue = [];
const optQueued = new Set();
let optRunning = false;

function queueOptimize(dir, asset) {
  queueJob(dir, ['--dir', dir, '--asset', asset]);
}

/** A surface texture (.jpg): a WebP copy (tools/optimize-assets.mjs --texture). */
function queueTexture(file) {
  queueJob(file, ['--texture', file]);
}

/**
 * A Poly Haven / ambientCG surface map: its WebP copy to browsers that accept WebP (image loads
 * say so), else the JPEG. Same URL for both (Vary: Accept); a map whose copy is still to be made
 * is revalidated, so the copy is picked up once it exists.
 */
function serveSurface(req, res, file) {
  const webp = /image\/webp/.test(String(req?.headers?.accept ?? ''));
  const copy = texCopy(ROOT, file);
  if (copy?.pending) queueTexture(file);
  if (webp && copy?.file) return sendFile(req, res, copy.file, { type: 'image/webp', cache: IMMUTABLE, etagTag: 'w', headers: { Vary: 'Accept' } });
  return sendFile(req, res, file, { type: MIME['.jpg'], cache: copy?.pending ? REVALIDATE : IMMUTABLE, headers: { Vary: 'Accept' } });
}

/** A character wardrobe item (.glb): a copy with its textures re-encoded (tools/optimize-assets.mjs --proxy). */
function queueWardrobe(file) {
  queueJob(file, ['--proxy', file]);
}

function queueJob(key, args) {
  if (!OPTIMIZE || optQueued.has(key)) return;
  optQueued.add(key);
  optQueue.push({ key, args });
  if (!optRunning) runOptimize();
}

function runOptimize() {
  const job = optQueue.shift();
  if (!job) return void (optRunning = false);
  optRunning = true;
  const child = spawn(process.execPath, [path.resolve('tools', 'optimize-assets.mjs'), ...job.args, '--quiet'], { stdio: 'ignore', windowsHide: true });
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}
  let ended = false;
  const next = () => {
    if (ended) return;
    ended = true;
    optQueued.delete(job.key);
    setTimeout(runOptimize, 500);
  };
  child.on('exit', next);
  child.on('error', next);
}

// ---- character data versions ----------------------------------------------------------------------

const fstamp = (file) => {
  try {
    const st = fs.statSync(file);
    return `${st.size.toString(36)}${Math.floor(st.mtimeMs).toString(36)}`;
  } catch {
    return null;
  }
};

/**
 * What is sent for a character file: { file, version, pending }. Wardrobe items are sent as their
 * copy with smaller textures once it exists (made in the background: pending until then).
 */
function charServed(file, orig = false, queue = true) {
  if (!orig && file.endsWith('.glb') && path.dirname(file) === path.join(CHARACTERS, 'proxies')) {
    const copy = charCopy(CHARACTERS, file);
    if (copy?.file) return { file: copy.file, version: `o${fstamp(copy.file)}`, pending: false };
    if (copy?.pending && fs.existsSync(file)) {
      if (queue) queueWardrobe(file); // only items someone asked for
      return { file, version: fstamp(file), pending: true };
    }
  }
  const version = fstamp(file);
  return version ? { file, version, pending: false } : null;
}

/** index.json / skins.json with every file they name as "<path>?v=<version>" (made at most once a second). */
const charJsonMemo = new Map(); // rel -> { at, body }
function versionedCharacterJson(file, rel) {
  const memo = charJsonMemo.get(rel);
  if (memo && Date.now() - memo.at < 1000) return memo.body;
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = (p) => {
    if (typeof p !== 'string' || p.includes('?')) return p;
    const f = requested(CHARACTERS, p);
    const served = f && charServed(f, false, false);
    return served && !served.pending ? `${p}?v=${served.version}` : p;
  };
  if (rel === 'index.json') {
    // targets, youngTargets and expressions stay as they are (the client finds their .bin by name),
    // and so do the presets (named after their file).
    for (const k of ['body', 'joints', 'modifiers', 'skins']) json[k] = v(json[k]);
    for (const p of json.proxies ?? []) for (const k of ['glb', 'json', 'thumb']) p[k] = v(p[k]);
    for (const p of json.bodyParts ?? []) p.json = v(p.json);
  } else {
    for (const list of [json.skins, json.textures, json.tones, json.eyes]) for (const e of Array.isArray(list) ? list : []) e.texture = v(e.texture);
  }
  const body = JSON.stringify(json);
  charJsonMemo.set(rel, { at: Date.now(), body });
  return body;
}

/** The file a model folder is loaded from: meta.json "file" (sf, pp, si, ov), cached per folder. */
const mainFiles = new Map();
function mainFileOf(dir) {
  if (!mainFiles.has(dir)) {
    try {
      const f = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).file;
      if (typeof f !== 'string') return null;
      if (mainFiles.size > 5000) mainFiles.clear();
      mainFiles.set(dir, path.resolve(dir, f));
    } catch {
      return null;
    }
  }
  return mainFiles.get(dir);
}

/**
 * A model's main file: its optimized copy (immutable: the client's URL carries the optimizer
 * version), or with ?orig=1 the original. A model not optimized yet is sent as it is, revalidated
 * (the next visit gets the copy once it exists), and its optimization is queued.
 */
function serveModel(req, res, dir, file, asset, params) {
  const type = file.endsWith('.gltf') ? MIME['.gltf'] : MIME['.glb'];
  if (params?.get('orig') === '1') return sendFile(req, res, file, { type, cache: IMMUTABLE, etagTag: 'r' });
  const opt = optimizedIn(dir);
  if (opt) return sendFile(req, res, opt, { type: MIME['.glb'], cache: IMMUTABLE, etagTag: 'o' });
  const info = optimizeInfo(dir);
  if (!info || info.v !== OPT_VERSION) queueOptimize(dir, asset);
  const settled = info?.v === OPT_VERSION && !info.ok; // left as it is for good
  return sendFile(req, res, file, { type, cache: settled ? IMMUTABLE : REVALIDATE, etagTag: 'r' });
}

// ---- HTTP -----------------------------------------------------------------

const PACK_FILES = new Set(['.glb', '.gltf', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.ktx2']);
const WEEK = 'public, max-age=604800';

/**
 * Handles /assets/... requests. Cache-Control: downloaded library files never change once cached
 * (immutable); credits (meta.json) and animation clips are kept a week; character data and local
 * packs, which are rebuilt in place, are revalidated (ETag, 304). See http-cache.js for compression.
 */
export async function handleAssetRequest(res, pathname, req = null, params = null) {
  const parts = pathname.split('/').filter(Boolean); // ['assets', source, ...]
  try {
    let file;
    let cache = IMMUTABLE;
    let model = null; // { dir, main, asset } for library model folders
    if (parts[1] === 'ph' && parts[2] === 'model' && ID.test(parts[3] ?? '')) {
      const dir = await ensurePhModel(parts[3]);
      file = requested(dir, parts.slice(4).join('/'));
      model = { dir, main: path.join(dir, `${parts[3]}_1k.gltf`), asset: `ph:${parts[3]}` };
    } else if (parts[1] === 'ph' && parts[2] === 'tex' && ID.test(parts[3] ?? '')) {
      // "<map>.jpg" (1k) or "<map>.2k.jpg" (city facades near the camera, city.js / facade.js).
      const name = (parts[4] ?? '').replace(/\.jpg$/, '');
      const [map, size] = name.endsWith('.2k') ? [name.slice(0, -3), '2k'] : [name, '1k'];
      if (!PH_TEX_MAPS[map]) return notFound(res);
      return await serveSurface(req, res, await ensurePhTexture(parts[3], map, size));
    } else if (parts[1] === 'ph' && parts[2] === 'hdri' && ID.test(parts[3] ?? '') && /^(1k|2k)\.hdr$/.test(parts[4] ?? '')) {
      // "/assets/ph/hdri/<id>/2k.hdr": an HDRI sky (set_environment sky "hdri").
      file = await ensurePhHdri(parts[3], parts[4].slice(0, 2));
    } else if (parts[1] === 'sf' && SF_UID.test(parts[2] ?? '')) {
      const dir = await ensureSfModel(parts[2]);
      file = requested(dir, parts.slice(3).join('/'));
      model = { dir, main: mainFileOf(dir), asset: `sf:${parts[2]}` };
    } else if ((parts[1] === 'pp' && PP_ID.test(parts[2] ?? '')) || (parts[1] === 'si' && SI_ID.test(parts[2] ?? '')) || (parts[1] === 'ov' && OV_UID.test(parts[2] ?? ''))) {
      const dir = await (parts[1] === 'pp' ? ensurePpModel(parts[2]) : parts[1] === 'si' ? ensureSiModel(parts[2]) : ensureOvModel(parts[2]));
      file = requested(dir, parts.slice(3).join('/'));
      model = { dir, main: mainFileOf(dir), asset: `${parts[1]}:${parts[2]}` };
    } else if (parts[1] === 'pk' && parts.length > 3) {
      const meta = packMeta(parts[2]); // null unless the pack has a pack.json with a CC0 / CC-BY licence
      if (!meta) return notFound(res);
      const rel = parts.slice(3).join('/');
      if (rel === 'meta.json') return sendBody(req, res, JSON.stringify(meta), { type: 'application/json', cache: REVALIDATE });
      if (parts.slice(3).some((s) => s.startsWith('.'))) return notFound(res);
      file = requested(path.join(PACKS, parts[2]), rel);
      // Model, buffer and texture files only; a model may be asked for without its extension.
      if (file && !(PACK_FILES.has(path.extname(file).toLowerCase()) && fs.existsSync(file))) file = packModelFile(parts[2], rel);
      cache = REVALIDATE; // packs are re-imported in place
    } else if (parts[1] === 'sc' && SC_ID.test(parts[2] ?? '') && parts.length === 4) {
      // A photoreal scan: its meta.json and its file (scans.js), nothing else from its folder.
      const meta = scanMeta(parts[2]);
      if (!meta || (parts[3] !== 'meta.json' && parts[3] !== meta.file)) return notFound(res);
      file = path.join(SCANS, parts[2], parts[3]);
      cache = REVALIDATE; // a scan can be imported again under the same name (its up fix changed)
    } else if (parts[1] === 'acg' && ID.test(parts[2] ?? '')) {
      const map = (parts[3] ?? '').replace(/\.jpg$/, '');
      if (!ACG_MAPS.has(map)) return notFound(res);
      return await serveSurface(req, res, path.join(await ensureAcgMaterial(parts[2]), `${map}.jpg`));
    } else if (parts[1] === 'characters' && parts[2] === 'mh' && parts.length > 3) {
      // Character data is rebuilt now and then (tools/characters). index.json and skins.json are
      // revalidated and name every file they list with ?v=<version>; a file asked for with its
      // current version is immutable, so a reload asks again for the index only (and the targets
      // and expressions, which the client finds by name).
      const rel = parts.slice(3).join('/');
      file = requested(CHARACTERS, rel);
      if (file && (rel === 'index.json' || rel === 'skins.json')) return sendBody(req, res, versionedCharacterJson(file, rel), { type: 'application/json', cache: REVALIDATE });
      const served = file && charServed(file, params?.get('orig') === '1');
      if (served) {
        const v = params?.get('v');
        cache = v && v === served.version && !served.pending ? IMMUTABLE : REVALIDATE;
        if (served.file !== file) return await sendFile(req, res, served.file, { type: MIME['.glb'], cache, etagTag: 'o' });
      } else cache = REVALIDATE;
    } else if (parts[1] === 'anims' && parts.length > 2) {
      file = requested(ANIMS, parts.slice(2).join('/'));
      cache = WEEK;
    } else return notFound(res);
    if (!file) return notFound(res); // the path tried to leave its folder
    if (model && model.main && file === model.main) return await serveModel(req, res, model.dir, file, model.asset, params);
    if (model && path.basename(file) === 'meta.json') cache = WEEK; // credits
    await sendFile(req, res, file, { type: MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', cache });
  } catch (err) {
    if (err.code === 'ENOENT') return notFound(res);
    console.warn('[assets]', pathname, err.message);
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('asset unavailable');
  }
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
}
