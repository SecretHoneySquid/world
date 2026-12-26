// Shared by the library tools: the queue of vetted Sketchfab models (queue.json), the one
// import path into the server's cache (data/assets/sf/<uid>/, as server/assets.js
// ensureSfModel lays it out) plus the catalog, and the checklist page.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { allowedPackLicense, readGltfJson } from '../../server/packs.js';
import { measure } from '../packs/gltf.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const QUEUE_FILE = path.join(HERE, 'queue.json');
export const PAGE_FILE = path.join(HERE, 'queue.html');
export const SF_CACHE = path.join(ROOT, 'data', 'assets', 'sf');
export const CATALOG = path.join(ROOT, 'server', 'catalog');
export const INBOX = path.join(ROOT, 'data', 'inbox');
export const MAX_MODEL_MB = 40; // as server/assets.js: every player downloads what gets placed
export const UID = /^[a-f0-9]{32}$/;

/** 'CC0' | 'CC-BY-4.0' for Sketchfab labels ("CC Attribution"), slugs ("by", "cc0") and SPDX-like ids ("CC-BY-4.0 (url)"); else null. */
export function licenseOf(label) {
  const s = String(label ?? '').replace(/\(.*$/, '').trim();
  if (/^by$/i.test(s)) return 'CC-BY-4.0';
  const lic = allowedPackLicense(s);
  return lic === 'CC0' ? 'CC0' : lic ? 'CC-BY-4.0' : null; // Sketchfab's CC Attribution is 4.0
}
const LICENSE = {
  CC0: ['CC0 Public Domain', 'http://creativecommons.org/publicdomain/zero/1.0/'],
  'CC-BY-4.0': ['CC Attribution', 'http://creativecommons.org/licenses/by/4.0/'],
};

export const loadQueue = () => JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
export const isCached = (uid) => fs.existsSync(path.join(SF_CACHE, uid, '.complete'));
export const modelPage = (uid) => `https://sketchfab.com/3d-models/${uid}`;
/** Letters and digits only: "Low-Poly Horse" and "low_poly_horse (1).zip" compare equal. */
export const slug = (s) => String(s ?? '').toLowerCase().replace(/\.(zip|glb|gltf)$/, '').replace(/\s*\(\d+\)$/, '').normalize('NFKD').replace(/[^a-z0-9]+/g, '');

// ---- import ------------------------------------------------------------------

const KEEP = new Set(['.gltf', '.glb', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.ktx2']);

/** { 'scene.gltf': bytes, 'textures/a.png': bytes, ... } of a Sketchfab glTF zip (a single wrapping folder is dropped). */
export function unzipModel(buffer) {
  const raw = unzipSync(new Uint8Array(buffer));
  let names = Object.keys(raw).filter((n) => !n.endsWith('/') && !n.startsWith('__MACOSX/'));
  const top = names[0]?.split('/')[0];
  if (names.length && names.every((n) => n.startsWith(`${top}/`))) {
    for (const n of names) raw[n.slice(top.length + 1)] = raw[n];
    names = names.map((n) => n.slice(top.length + 1));
  }
  const files = {};
  let licenseText = null;
  for (const n of names) {
    if (/(^|\/)license\.txt$/i.test(n)) licenseText = Buffer.from(raw[n]).toString('utf8');
    if (n.split('/').some((s) => s === '..' || s.startsWith('.')) || path.isAbsolute(n) || n.includes('\\') || n.includes(':')) continue;
    if (KEEP.has(path.extname(n).toLowerCase())) files[n] = raw[n];
  }
  return { files, licenseText };
}

/** What a Sketchfab download says about itself: glTF asset.extras, else the zip's license.txt. */
export function embeddedInfo(gltfJson, licenseText = null) {
  const x = gltfJson?.asset?.extras ?? {};
  const line = (key) => licenseText?.match(new RegExp(`^\\*?\\s*${key}:\\s*(.+)$`, 'mi'))?.[1]?.trim() ?? null;
  const source = (typeof x.source === 'string' && x.source) || line('source');
  const author = (typeof x.author === 'string' && x.author) || line('author');
  const license = (typeof x.license === 'string' && x.license) || line('license type');
  const title = (typeof x.title === 'string' && x.title) || line('title');
  const uid = source?.match(/sketchfab\.com\/.*?([a-f0-9]{32})\/?$/)?.[1] ?? null;
  const a = author?.match(/^(.*?)\s*\((https:\/\/sketchfab\.com\/[^)]+)\)\s*$/);
  return {
    uid,
    title: title ?? null,
    author: a ? a[1] : author ?? null,
    author_url: a ? encodeURI(a[2]) : null,
    license: license ?? null, // "CC-BY-4.0 (http://creativecommons.org/licenses/by/4.0/)"
    url: uid ? source : null,
  };
}

const clean = (v, max = 200) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\/[^\s"<>]+$/.test(v) ? v.slice(0, 300) : null);

/**
 * Puts one Sketchfab model into the server's cache and, when it is a queued pick, into the catalog.
 *   uid; data: { glb: Buffer } or { files: { relPath: bytes } } (an unpacked glTF zip);
 *   info: { name, author, author_url, license, license_url, url, thumb } from the API, or null
 *         (then the file's own asset.extras / license.txt and the queue entry are used);
 *   item: its queue.json entry, or null; via: 'manual' | 'api'.
 * Returns { uid, name, license, mb, catalog: '<file>.json' | null, note }. Throws with a clear message.
 */
export function importModel({ uid, data, info = null, item = null, licenseText = null, via }) {
  if (!UID.test(uid)) throw new Error(`bad uid ${uid}`);
  const dir = path.join(SF_CACHE, uid);
  if (isCached(uid)) {
    // Already there (placed in a world or fetched earlier): only the catalog entry may be missing.
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    const cat = item ? addToCatalog(uid, item, meta, path.join(dir, meta.file)) : { file: null, note: '' };
    return { uid, name: meta.name, license: meta.license, mb: null, catalog: cat.file, note: `already cached. ${cat.note}`.trim() };
  }
  const files = data.glb ? { 'model.glb': data.glb } : data.files;
  const names = Object.keys(files);
  const file = data.glb ? 'model.glb' : names.filter((n) => /\.(gltf|glb)$/i.test(n)).sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0];
  if (!file) throw new Error('no .gltf or .glb inside');
  const bytes = names.reduce((n, k) => n + files[k].length, 0);
  if (bytes > MAX_MODEL_MB * 1e6) throw new Error(`too large (${Math.round(bytes / 1e6)} MB; the limit is ${MAX_MODEL_MB} MB)`);

  // Credits: the API's answer, else what the file says about itself, else the queue entry.
  let json;
  try {
    const b = Buffer.from(files[file]);
    json = b.readUInt32LE(0) === 0x46546c67 ? JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString()) : JSON.parse(b.toString());
  } catch {
    throw new Error(`${file} is not a readable glTF`);
  }
  const own = embeddedInfo(json, licenseText);
  if (own.uid && own.uid !== uid) throw new Error(`the file says it is model ${own.uid}, not ${uid}`);
  const label = info?.license ?? own.license ?? item?.license;
  const license = licenseOf(label);
  if (!license) throw new Error(`licence "${label ?? 'unknown'}" is not CC0 or CC Attribution`);
  if (own.license && licenseOf(own.license) !== license && !licenseOf(own.license)) throw new Error(`the file's own licence "${own.license}" is not CC0 or CC Attribution`);
  const author = clean(info?.author ?? own.author ?? item?.author ?? item?.user, 120);
  if (!author) throw new Error('no author on record: credits would be incomplete');
  const meta = {
    uid,
    name: clean(info?.name ?? own.title ?? item?.sfname ?? item?.name, 200) || uid,
    author,
    author_url: httpUrl(info?.author_url) ?? httpUrl(own.author_url) ?? (item?.user ? `https://sketchfab.com/${encodeURIComponent(item.user)}` : undefined),
    license: LICENSE[license][0],
    license_url: httpUrl(info?.license_url) ?? LICENSE[license][1],
    url: httpUrl(info?.url) ?? httpUrl(own.url) ?? modelPage(uid),
    file,
    ...(httpUrl(info?.thumb ?? item?.thumb) ? { thumb: httpUrl(info?.thumb ?? item?.thumb) } : {}),
    via, // 'manual': downloaded by the creator on sketchfab.com; 'api': fetched with their token
  };

  // Write to a temporary folder first, so a failed import never leaves a half model that looks complete.
  const tmp = `${dir}.importing`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    for (const n of names) {
      const p = path.resolve(tmp, n);
      if (!p.startsWith(tmp + path.sep)) throw new Error(`bad path in archive: ${n}`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, files[n]);
    }
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify(meta));
    fs.rmSync(dir, { recursive: true, force: true }); // an incomplete earlier download
    fs.renameSync(tmp, dir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  fs.writeFileSync(path.join(dir, '.complete'), '');
  const cat = item ? addToCatalog(uid, item, meta, path.join(dir, file)) : { file: null, note: 'not a queued pick: cached only (place it with a height)' };
  return { uid, name: meta.name, license, mb: Math.round(bytes / 1e5) / 10, catalog: cat.file, note: cat.note };
}

/** Adds the queued pick to server/catalog/<file>.json unless that asset is listed already. */
function addToCatalog(uid, item, meta, modelFile) {
  const asset = `sf:${uid}`;
  for (const n of fs.readdirSync(CATALOG).filter((f) => f.endsWith('.json') && !f.startsWith('pack-'))) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(CATALOG, n), 'utf8')).some((e) => e.asset === asset)) return { file: null, note: `already listed in ${n}` };
    } catch {}
  }
  let m = null;
  try {
    m = measure(modelFile);
  } catch {}
  const raw = m && !m.box.isEmpty() ? m.box.max.y - m.box.min.y : null;
  // "native": the set is modeled in meters, so the file's own height is the real one.
  const height = item.height ?? (item.native && raw > 0.02 && raw < 200 ? Math.round(raw * 100) / 100 : null);
  if (!height) return { file: null, note: 'no height on record: cached only (place it with a height)' };
  const license = licenseOf(meta.license);
  const notes = [item.notes, m?.skinned && !m.clips.length ? 'Rigged without clips of its own.' : '', 'Picked from its thumbnail and added without an in-engine check: size, facing and animations are measured on first load.'].filter(Boolean).join(' ');
  const entry = {
    asset,
    name: item.name,
    category: item.category ?? item.file,
    kind: item.kind,
    tags: item.tags ?? [],
    style: item.style ?? 'realistic',
    ...(item.set ? { set: item.set } : {}),
    height,
    ...(item.yaw != null ? { yaw: item.yaw } : {}),
    license,
    author: meta.author,
    download_mb: m ? Math.round(m.bytes / 1e5) / 10 : item.mb ?? null,
    faces: m?.triangles || item.faces || null,
    animated: m?.clips.length ? { own_clips: m.clips.slice(0, 24) } : null,
    ...(item.interact ? { interact: item.interact } : {}),
    notes,
    vetted: 'thumbnail',
  };
  const file = path.join(CATALOG, `${item.file}.json`);
  let list = [];
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8'); // read again right before writing: others edit these files
    list = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${item.file}.json is not readable (${err.message}); catalog entry not written`);
  }
  list.push(entry);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(file, (JSON.stringify(list, null, 2) + '\n').replace(/\n/g, eol));
  return { file: `${item.file}.json`, note: '' };
}

/** The first bytes say what a download is: 'zip' | 'glb' | null. */
export const sniff = (buf) => (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50 ? 'zip' : buf.length > 4 && buf.readUInt32LE(0) === 0x46546c67 ? 'glb' : null);

/** { uid, data, licenseText } pieces of a downloaded .zip / .glb for importModel. */
export function readDownload(buf) {
  const kind = sniff(buf);
  if (kind === 'glb') return { data: { glb: buf }, licenseText: null, json: readGlbJson(buf) };
  if (kind !== 'zip') throw new Error('neither a zip nor a glb');
  const { files, licenseText } = unzipModel(buf);
  const names = Object.keys(files);
  const g = names.find((n) => /\.gltf$/i.test(n)) ?? names.find((n) => /\.glb$/i.test(n));
  if (!g) throw new Error('no .gltf or .glb in the zip (download the glTF format, not the original)');
  let json = null;
  try {
    json = /\.glb$/i.test(g) ? readGlbJson(Buffer.from(files[g])) : JSON.parse(Buffer.from(files[g]).toString());
  } catch {}
  return { data: { files }, licenseText, json };
}
const readGlbJson = (b) => JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString());

// ---- checklist page ------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Writes queue.html with the models not downloaded yet; returns how many. */
export function writePage(queue) {
  const todo = queue.filter((i) => !isCached(i.uid) && licenseOf(i.license));
  const groups = [];
  for (const i of todo) (groups.find((g) => g.name === i.group) ?? groups[groups.push({ name: i.group, items: [] }) - 1]).items.push(i);
  const card = (i, n) => {
    const safeThumb = /^https:\/\/media\.sketchfab\.com\/[\w./%-]+$/.test(i.thumb ?? '') ? i.thumb : null;
    return `<li id="m-${i.uid}">
 <a class="t" href="${modelPage(i.uid)}" target="_blank" rel="noopener noreferrer">${safeThumb ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(safeThumb)}" alt="">` : '<span class="noimg">no preview</span>'}</a>
 <div class="d"><label><input type="checkbox" data-uid="${i.uid}"> <b>${n}. ${esc(i.name)}</b></label>
 ${i.sfname && i.sfname !== i.name ? `<div class="s">on Sketchfab: ${esc(i.sfname)}</div>` : ''}
 <div class="s">by ${esc(i.author ?? i.user ?? 'unknown')} · ${i.license === 'CC0' ? 'CC0' : 'CC-BY'}${i.mb ? ` · ${i.mb} MB` : ''}${i.rigged ? ' · animated/rigged' : ''}</div>
 <a class="go" href="${modelPage(i.uid)}" target="_blank" rel="noopener noreferrer">Open model page</a></div></li>`;
  };
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Model download checklist</title>
<style>
 body{font:15px/1.45 system-ui,sans-serif;margin:0;background:#16181c;color:#e6e6e6}
 header{position:sticky;top:0;background:#20242b;padding:12px 20px;border-bottom:1px solid #333;z-index:1}
 h1{font-size:19px;margin:0 0 6px} h2{margin:28px 20px 8px;font-size:17px}
 header p{margin:4px 0;max-width:75em} code{background:#0006;padding:1px 5px;border-radius:4px}
 nav a{color:#8cc4ff;margin-right:14px;white-space:nowrap}
 ul{list-style:none;margin:0;padding:0 20px;display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:10px}
 li{display:flex;gap:10px;background:#22262d;border-radius:8px;padding:8px;min-width:0}
 li.done{opacity:.35}
 .t{flex:0 0 120px;height:90px;display:block;background:#111;border-radius:6px;overflow:hidden}
 .t img{width:100%;height:100%;object-fit:cover;display:block}
 .noimg{display:flex;height:100%;align-items:center;justify-content:center;color:#777;font-size:12px}
 .d{min-width:0;overflow-wrap:anywhere} .s{color:#aab;font-size:13px}
 .go{color:#8cc4ff;font-size:13px} label{cursor:pointer}
 #hide{margin-left:0}
</style></head><body>
<header>
<h1>Model download checklist: <span id="left">${todo.length}</span> of ${todo.length} to go</h1>
<p><b>For each model:</b> open its page (you must be logged in to Sketchfab), click <b>Download 3D Model</b> → <b>glTF</b> (the converted one, not "Original format"), and save the zip into <code>data/inbox/</code> without renaming it. Then run <code>npm run import:inbox</code>. Top of each list = most needed. Only CC0 and CC Attribution models are listed.</p>
<p>The tick boxes are only your own notes (kept in this browser). Models already imported disappear when the page is rebuilt (the import does that).</p>
<nav>${groups.map((g) => `<a href="#g-${esc(g.name)}">${esc(g.name)} (${g.items.length})</a>`).join('')}<label><input type="checkbox" id="hide"> hide ticked</label></nav>
</header>
${groups.map((g) => `<h2 id="g-${esc(g.name)}">${esc(g.name)} <small>(${g.items.length})</small></h2>\n<ul>\n${g.items.map((i, n) => card(i, n + 1)).join('\n')}\n</ul>`).join('\n')}
${todo.length ? '' : '<h2>Nothing left to download.</h2>'}
<p style="margin:30px 20px;color:#889">Thumbnails are loaded from Sketchfab. Generated ${new Date().toISOString().slice(0, 10)} by tools/library/build-queue.mjs.</p>
<script>
 const KEY = 'world-queue-done';
 let done = {};
 try { done = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch {}
 const boxes = [...document.querySelectorAll('input[data-uid]')];
 const hide = document.getElementById('hide');
 function show() {
   let left = 0;
   for (const b of boxes) {
     const li = b.closest('li');
     b.checked = !!done[b.dataset.uid];
     li.classList.toggle('done', b.checked);
     li.style.display = b.checked && hide.checked ? 'none' : '';
     if (!b.checked) left++;
   }
   document.getElementById('left').textContent = left;
 }
 for (const b of boxes) b.addEventListener('change', () => {
   if (b.checked) done[b.dataset.uid] = 1; else delete done[b.dataset.uid];
   try { localStorage.setItem(KEY, JSON.stringify(done)); } catch {}
   show();
 });
 hide.addEventListener('change', show);
 show();
</script>
</body></html>
`;
  fs.writeFileSync(PAGE_FILE, html);
  return todo.length;
}
