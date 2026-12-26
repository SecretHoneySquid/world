// npm run library:fetch [-- --max 100] [--gap 20] [--dry] [--retry-failed]
//
// Downloads the queued Sketchfab picks (queue.json, in priority order) with the creator's own
// API token (SKETCHFAB_API_TOKEN in .env, read by node --env-file-if-exists), one at a time:
//   - at most --max downloads per calendar day (default 100), counted across runs in
//     data/library-fetch.json, with --gap seconds between them (default 20);
//   - it STOPS at the first 429 (quota) or 401/403 (token) and never retries anything: run it
//     again another day and it carries on where it stopped;
//   - a model that fails for its own reasons (removed, no longer downloadable, licence changed,
//     too large) is noted in data/library-fetch.json and skipped from then on.
// Models land through the same import as `npm run import:inbox` (common.mjs importModel).

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadQueue, isCached, importModel, readDownload, writePage, licenseOf, MAX_MODEL_MB } from './common.mjs';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? Number(process.argv[i + 1]) : dflt;
};
const max = Math.max(0, Math.min(arg('max', 100), 110)); // Sketchfab allows about 120 a day; leave room for the game itself
const gap = Math.max(5, arg('gap', 20)) * 1000;
const dry = process.argv.includes('--dry');
const token = process.env.SKETCHFAB_API_TOKEN?.trim();
// A local stand-in for the API (tests only); anything but localhost is ignored.
const API = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(process.env.LIBRARY_SF_API ?? '') ? process.env.LIBRARY_SF_API : 'https://api.sketchfab.com/v3';
const HOSTS = [/^api\.sketchfab\.com$/, /\.sketchfab\.com$/, /\.amazonaws\.com$/, /\.cloudfront\.net$/, ...(API.startsWith('http://') ? [/^(localhost|127\.0\.0\.1)$/] : [])];
const UA = 'World-Prototype/0.1';

const STATE = path.join(ROOT, 'data', 'library-fetch.json');
let state = { day: '', count: 0, failed: {} };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) };
} catch {}
const d = new Date();
const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
if (state.day !== today) Object.assign(state, { day: today, count: 0 });
if (process.argv.includes('--retry-failed')) state.failed = {};
const save = () => {
  if (dry) return;
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(state, null, 1) + '\n');
};

class Stop extends Error {}
/** One request, never repeated. 429 / 401 / 403 from the API end the whole run. */
async function get(url, { auth = false, api = false } = {}) {
  const host = new URL(url).hostname;
  if (!HOSTS.some((h) => h.test(host))) throw new Error(`refusing to download from ${host}`);
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...(auth ? { Authorization: `Token ${token}` } : {}) }, signal: AbortSignal.timeout(180_000) });
  if (res.status === 429) throw new Stop('Sketchfab answered 429 (the daily download quota is used up)');
  if (api && auth && (res.status === 401 || res.status === 403)) throw new Stop(`Sketchfab answered ${res.status} (check SKETCHFAB_API_TOKEN)`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const queue = loadQueue();
const todo = queue.filter((i) => !isCached(i.uid) && !state.failed[i.uid]);
const room = Math.max(0, max - state.count);
console.log(`${todo.length} queued models to fetch; ${state.count} downloaded today, room for ${room} more (max ${max} a day).`);
if (dry) {
  for (const i of todo.slice(0, room)) console.log(`dry  sf:${i.uid} ${i.group}: ${i.name}`);
  process.exit(0);
}
if (!token) {
  console.log('SKETCHFAB_API_TOKEN is not set (put it in .env). Nothing downloaded.');
  process.exit(1);
}

let got = 0;
let stopped = null;
for (const item of todo) {
  if (got >= room) break;
  if (got) await sleep(gap);
  const { uid } = item;
  try {
    const m = JSON.parse((await get(`${API}/models/${uid}`, { api: true })).toString());
    const label = m.license?.label ?? m.license?.slug;
    if (!licenseOf(label)) throw new Error(`licence is now "${label ?? 'unknown'}"`);
    if (m.isDownloadable === false) throw new Error('no longer downloadable');
    const dl = JSON.parse((await get(`${API}/models/${uid}/download`, { auth: true, api: true })).toString());
    state.count++; // a download link counts against the quota even if the file then fails
    save();
    const archive = dl.glb?.url ? dl.glb : dl.gltf?.url ? dl.gltf : null;
    if (!archive) throw new Error('no glTF download offered');
    if (archive.size > MAX_MODEL_MB * 1e6) throw new Error(`too large (${Math.round(archive.size / 1e6)} MB)`);
    const got1 = readDownload(await get(archive.url));
    const thumb = [...(m.thumbnails?.images ?? [])].sort((a, b) => Math.abs(a.width - 256) - Math.abs(b.width - 256))[0]?.url;
    const r = importModel({
      uid, data: got1.data, licenseText: got1.licenseText, item, via: 'api',
      info: { name: m.name, author: m.user?.displayName || m.user?.username, author_url: m.user?.profileUrl, license: label, license_url: m.license?.url, url: m.viewerUrl, thumb },
    });
    got++;
    console.log(`ok   sf:${uid} "${r.name}" (${r.license}, ${r.mb} MB)${r.catalog ? ` -> ${r.catalog}` : ''}${r.note ? `  [${r.note}]` : ''}`);
  } catch (err) {
    if (err instanceof Stop) {
      stopped = err.message;
      break;
    }
    // Network trouble is not the model's fault: stop as well, rather than burn through the list.
    if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.cause?.code || /^HTTP 5\d\d/.test(err.message)) {
      stopped = `network or server problem (${err.cause?.code ?? err.message ?? err.name})`;
      break;
    }
    state.failed[uid] = String(err.message).slice(0, 200);
    save();
    console.log(`skip sf:${uid} "${item.name}": ${err.message}`);
  }
}
save();
const left = writePage(queue);
if (stopped) console.log(`Stopped: ${stopped}. Nothing is retried; run this again tomorrow.`);
console.log(`${got} downloaded this run, ${state.count} today; ${left} queued models left${Object.keys(state.failed).length ? ` (${Object.keys(state.failed).length} skipped for good, see data/library-fetch.json)` : ''}.`);
