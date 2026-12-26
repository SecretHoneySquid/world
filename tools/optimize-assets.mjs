// Optimizes the cached library models (server/optimize.js): a smaller copy beside each original,
// served to browsers instead of it (the original stays, /assets/...?orig=1).
//
//   npm run optimize:assets                    every cached model not optimized yet (resumable)
//   npm run optimize:assets -- --only sf,ph    some sources (sf, ov, pp, si, ph; chars: the wardrobe;
//                                              tex: the surface textures)
//   npm run optimize:assets -- --limit 20      at most 20 models this run
//   npm run optimize:assets -- --gap 2000      pause between models (ms, default 400)
//   npm run optimize:assets -- --force         redo models already done (e.g. after a change)
//   npm run optimize:assets -- --retry         retry models that failed before
//   npm run optimize:assets -- --report        only print the totals of what is done
//   node tools/optimize-assets.mjs --dir <model folder> --asset <id>   one model (the server uses this)
//   node tools/optimize-assets.mjs --proxy <wardrobe .glb>             one wardrobe item (the server too)
//   node tools/optimize-assets.mjs --texture <surface .jpg>            one surface texture (the server too)
//
// After the models, the characters' wardrobe items (data/characters/mh/proxies) get copies with
// only their textures re-encoded, in data/cache/opt/characters (their vertices are fitted by index,
// so the geometry stays exactly as it is), and the surface textures (Poly Haven / ambientCG JPEG
// maps) WebP copies in data/cache/opt/tex, sent to browsers that accept WebP.
//
// One model at a time, at low CPU priority and on one thread, so it can run in the background
// while the machine is used. Stopping it is safe: a model is written only when it is complete,
// and the next run carries on where this one stopped. Each folder gets optimized.glb and
// optimized.json (sizes, texture cap, time; or why it was left as it is).

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { optimizeModel, recodeTextures, recodeImageFile, texCopyPath, charCopyPath, stampOf, textureCapFor, OPT_VERSION, OPT_FILE, OPT_INFO } from '../server/optimize.js';
import { prepareFile } from '../server/http-cache.js';

const ROOT = path.resolve('data', 'assets');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, d = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : d;
};
const quiet = flag('quiet');
const log = (...a) => !quiet && console.log(...a);
const mb = (n) => (n / 1e6).toFixed(1);

try {
  os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
} catch {}

/** Every complete cached model: { asset, dir, file }. */
function cachedModels(only) {
  const out = [];
  for (const src of ['sf', 'ov', 'pp', 'si']) {
    if (only && !only.includes(src)) continue;
    const base = path.join(ROOT, src);
    if (!fs.existsSync(base)) continue;
    for (const id of fs.readdirSync(base).sort()) {
      const dir = path.join(base, id);
      if (!fs.existsSync(path.join(dir, '.complete'))) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        if (meta.file) out.push({ asset: `${src}:${id}`, dir, file: path.join(dir, meta.file) });
      } catch {}
    }
  }
  if (!only || only.includes('ph')) {
    const base = path.join(ROOT, 'ph', 'models');
    for (const id of fs.existsSync(base) ? fs.readdirSync(base).sort() : []) {
      const dir = path.join(base, id);
      if (fs.existsSync(path.join(dir, '.complete'))) out.push({ asset: `ph:${id}`, dir, file: path.join(dir, `${id}_1k.gltf`) });
    }
  }
  return out;
}

const readInfo = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, OPT_INFO), 'utf8'));
  } catch {
    return null;
  }
};

/** Takes the folder's lock (another run or the server may be on it); false if it is busy. */
function lock(dir) {
  const f = path.join(dir, 'optimized.lock');
  try {
    fs.writeFileSync(f, String(process.pid), { flag: 'wx' });
    return () => fs.rmSync(f, { force: true });
  } catch {
    try {
      if (Date.now() - fs.statSync(f).mtimeMs > 20 * 60_000) {
        fs.rmSync(f, { force: true });
        return lock(dir);
      }
    } catch {}
    return null;
  }
}

/** Optimizes one model folder. Returns its optimized.json content (or null when it was busy). */
async function one({ asset, dir, file }) {
  const unlock = lock(dir);
  if (!unlock) return null;
  try {
    const maxTexture = textureCapFor(asset);
    let info;
    try {
      info = await optimizeModel(file, path.join(dir, OPT_FILE), { maxTexture });
      info.asset = asset;
      info.src = path.basename(file);
      try {
        await prepareFile(path.join(dir, OPT_FILE)); // gzip / brotli copies for the first download
      } catch {}
    } catch (err) {
      info = { v: OPT_VERSION, ok: false, asset, reason: String(err?.message ?? err).slice(0, 300) };
      fs.rmSync(path.join(dir, OPT_FILE), { force: true });
    }
    await fsp.writeFile(path.join(dir, OPT_INFO), JSON.stringify(info));
    return info;
  } finally {
    unlock();
  }
}

function report(list) {
  let n = 0, failed = 0, inB = 0, outB = 0, pending = 0;
  const reasons = {};
  for (const m of list) {
    const info = readInfo(m.dir);
    if (!info || info.v !== OPT_VERSION) {
      pending++;
      continue;
    }
    if (!info.ok) {
      failed++;
      reasons[info.reason] = (reasons[info.reason] ?? 0) + 1;
      continue;
    }
    n++;
    inB += info.bytesIn;
    outB += info.bytesOut;
  }
  return { models: list.length, optimized: n, failed, pending, bytesIn: inB, bytesOut: outB, reasons };
}

// ---- character wardrobe (textures only) -------------------------------------------------------------

const CHARS = path.resolve('data', 'characters', 'mh');

/** Wardrobe item files (clothes, hair...) of the character data. */
function wardrobeFiles() {
  const dir = path.join(CHARS, 'proxies');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.glb')).sort().map((f) => path.join(dir, f)) : [];
}

const charInfo = (file) => {
  try {
    return JSON.parse(fs.readFileSync(charCopyPath(CHARS, file) + '.json', 'utf8'));
  } catch {
    return null;
  }
};
const charDone = (file) => {
  const info = charInfo(file);
  return !!info && info.v === OPT_VERSION && info.src === stampOf(fs.statSync(file));
};

/** A texture-recoded copy of one wardrobe item, in data/cache/opt/characters/. */
async function oneWardrobe(file) {
  const out = charCopyPath(CHARS, file);
  const src = stampOf(fs.statSync(file));
  let info;
  try {
    info = { v: OPT_VERSION, ok: true, src, ...(await recodeTextures(file, out, { maxTexture: 1024 })) };
    try {
      await prepareFile(out);
    } catch {}
  } catch (err) {
    info = { v: OPT_VERSION, ok: false, src, reason: String(err?.message ?? err).slice(0, 200) };
    fs.rmSync(out, { force: true });
  }
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await fsp.writeFile(out + '.json', JSON.stringify(info));
  return info;
}

// ---- surface textures (Poly Haven / ambientCG JPEG maps): WebP copies ------------------------------

/** Surface texture files: data/assets/ph/tex/<id>/<map>.jpg and data/assets/acg/<id>/<map>.jpg. */
function surfaceFiles() {
  const out = [];
  for (const base of [path.join(ROOT, 'ph', 'tex'), path.join(ROOT, 'acg')]) {
    if (!fs.existsSync(base)) continue;
    for (const id of fs.readdirSync(base).sort()) {
      const dir = path.join(base, id);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir).sort()) if (/\.jpe?g$/i.test(f)) out.push(path.join(dir, f));
    }
  }
  return out;
}
const texInfo = (file) => {
  try {
    return JSON.parse(fs.readFileSync(texCopyPath(ROOT, file) + '.json', 'utf8'));
  } catch {
    return null;
  }
};
const texDone = (file) => {
  const info = texInfo(file);
  return !!info && info.v === OPT_VERSION && info.src === stampOf(fs.statSync(file));
};
async function oneTexture(file) {
  const out = texCopyPath(ROOT, file);
  const src = stampOf(fs.statSync(file));
  let info;
  try {
    info = { v: OPT_VERSION, ok: true, src, ...(await recodeImageFile(file, out)) };
  } catch (err) {
    info = { v: OPT_VERSION, ok: false, src, reason: String(err?.message ?? err).slice(0, 200) };
    fs.rmSync(out, { force: true });
  }
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await fsp.writeFile(out + '.json', JSON.stringify(info));
  return info;
}

// ---- main -----------------------------------------------------------------------------------------

if (opt('texture')) {
  const file = path.resolve(opt('texture'));
  const ok = [path.join(ROOT, 'ph', 'tex'), path.join(ROOT, 'acg')].some((b) => file.startsWith(b + path.sep));
  if (!ok || !/\.jpe?g$/i.test(file)) throw new Error('not a surface texture');
  if (!texDone(file)) {
    const info = await oneTexture(file);
    log(info.ok ? `${path.relative(ROOT, file)}: ${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB` : `${path.relative(ROOT, file)}: left as it is (${info.reason})`);
  }
  process.exit(0);
}

if (opt('proxy')) {
  const file = path.resolve(opt('proxy'));
  if (!file.startsWith(path.join(CHARS, 'proxies') + path.sep) || !file.endsWith('.glb')) throw new Error('not a wardrobe item');
  if (!charDone(file)) {
    const info = await oneWardrobe(file);
    log(info.ok ? `${path.basename(file)}: ${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB` : `${path.basename(file)}: left as it is (${info.reason})`);
  }
  process.exit(0);
}

if (opt('dir')) {
  // One folder (the server, right after a download or when it serves a model not done yet).
  const dir = path.resolve(opt('dir'));
  if (!dir.startsWith(ROOT + path.sep)) throw new Error('not a model folder in data/assets');
  const asset = opt('asset') ?? '';
  const m = cachedModels(null).find((x) => x.dir === dir) ?? null;
  if (!m) process.exit(0);
  const info = await one({ ...m, asset: asset || m.asset });
  if (info) log(info.ok ? `${m.asset}: ${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB` : `${m.asset}: left as it is (${info.reason})`);
  process.exit(0);
}

const only = opt('only')?.split(',') ?? null;
const all = cachedModels(only);
const wardrobe = !only || only.includes('chars') ? wardrobeFiles() : [];
const surfaces = !only || only.includes('tex') ? surfaceFiles() : [];
function surfaceReport() {
  let n = 0, inB = 0, outB = 0, pending = 0;
  for (const f of surfaces) {
    const info = texInfo(f);
    if (!info || info.v !== OPT_VERSION) pending++;
    else if (info.ok) (n++, (inB += info.bytesIn), (outB += info.bytesOut));
  }
  return `Surface textures: ${n}/${surfaces.length} as WebP (${mb(inB)} -> ${mb(outB)} MB), ${pending} to do.`;
}
function wardrobeReport() {
  let n = 0, inB = 0, outB = 0, pending = 0;
  for (const f of wardrobe) {
    const info = charInfo(f);
    if (!info || info.v !== OPT_VERSION) pending++;
    else if (info.ok) (n++, (inB += info.bytesIn), (outB += info.bytesOut));
  }
  return `Wardrobe: ${n}/${wardrobe.length} items recoded (${mb(inB)} -> ${mb(outB)} MB), ${pending} to do.`;
}
if (flag('report')) {
  if (wardrobe.length) console.log(wardrobeReport());
  if (surfaces.length) console.log(surfaceReport());
  const r = report(all);
  console.log(`${r.models} models: ${r.optimized} optimized (${mb(r.bytesIn)} -> ${mb(r.bytesOut)} MB, ${r.bytesIn ? Math.round((1 - r.bytesOut / r.bytesIn) * 100) : 0}% smaller), ${r.failed} left as they are, ${r.pending} to do`);
  for (const [why, k] of Object.entries(r.reasons)) console.log(`  ${k} x ${why}`);
  process.exit(0);
}
const force = flag('force'), retry = flag('retry');
const todo = all.filter((m) => {
  const info = readInfo(m.dir);
  if (force || !info || info.v !== OPT_VERSION) return true;
  if (info.ok && info.maxTexture !== textureCapFor(m.asset)) return true; // its texture size rule changed
  return retry && !info.ok;
});
const limit = Number(opt('limit', Infinity));
const gap = Number(opt('gap', 400));
log(`${all.length} cached models, ${todo.length} to optimize${limit < todo.length ? ` (this run: ${limit})` : ''}.`);
let done = 0, inB = 0, outB = 0;
const t0 = Date.now();
let stop = false;
process.on('SIGINT', () => {
  if (stop) process.exit(1);
  stop = true;
  log('\nstopping after this model (Ctrl+C again to stop now)');
});
// WebAssembly memory only grows: past this, the run carries on in a fresh process (it skips what is done).
const RESTART_RSS = 1.2e9;
let handedOver = false;
function handOver() {
  log(`(memory ${mb(process.memoryUsage().rss)} MB: continuing in a fresh process)`);
  const left = Number.isFinite(limit) ? ['--limit', String(Math.max(0, limit - done))] : [];
  const rest = args.filter((a, i) => a !== '--limit' && args[i - 1] !== '--limit' && a !== '--force');
  spawnSync(process.execPath, [process.argv[1], ...rest, ...left], { stdio: 'inherit' });
  handedOver = true;
}
for (const m of todo.slice(0, limit)) {
  if (stop) break;
  if (process.memoryUsage().rss > RESTART_RSS) {
    handOver();
    break;
  }
  const info = await one(m);
  done++;
  if (info?.ok) {
    inB += info.bytesIn;
    outB += info.bytesOut;
    log(`[${done}/${Math.min(limit, todo.length)}] ${m.asset}: ${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB (textures ${info.textures.recoded}/${info.textures.count} to ${info.maxTexture}px${info.skinned ? ', skinned' : ''}) ${(info.ms / 1000).toFixed(1)} s`);
  } else if (info) log(`[${done}/${Math.min(limit, todo.length)}] ${m.asset}: left as it is: ${info.reason}`);
  else log(`[${done}/${Math.min(limit, todo.length)}] ${m.asset}: busy (another run has it)`);
  if (gap > 0) await new Promise((r) => setTimeout(r, gap));
}
// Then the characters' wardrobe items: textures only.
for (const file of wardrobe) {
  if (stop || handedOver || done >= limit) break;
  if (process.memoryUsage().rss > RESTART_RSS) {
    handOver();
    break;
  }
  if (!force && charDone(file)) continue;
  const info = await oneWardrobe(file);
  done++;
  if (info.ok) (inB += info.bytesIn), (outB += info.bytesOut);
  log(`[wardrobe] ${path.basename(file)}: ${info.ok ? `${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB` : `left as it is: ${info.reason}`}`);
  if (gap > 0) await new Promise((r) => setTimeout(r, gap));
}
// Then the surface textures: WebP copies.
for (const file of surfaces) {
  if (stop || handedOver || done >= limit) break;
  if (!force && texDone(file)) continue;
  const info = await oneTexture(file);
  done++;
  log(`[texture] ${path.relative(ROOT, file)}: ${info.ok ? `${mb(info.bytesIn)} -> ${mb(info.bytesOut)} MB` : `left as it is: ${info.reason}`}`);
  if (gap > 0) await new Promise((r) => setTimeout(r, Math.min(gap, 100)));
}
if (handedOver) process.exit(0); // the fresh process reported
if (wardrobe.length) log(wardrobeReport());
if (surfaces.length) log(surfaceReport());
const r = report(all);
log(`\nThis run: ${done} files in ${((Date.now() - t0) / 60000).toFixed(1)} min, ${mb(inB)} -> ${mb(outB)} MB.`);
log(`Models: ${r.optimized}/${r.models} optimized (${mb(r.bytesIn)} -> ${mb(r.bytesOut)} MB, ${r.bytesIn ? Math.round((1 - r.bytesOut / r.bytesIn) * 100) : 0}% smaller), ${r.failed} left as they are, ${r.pending} to do.`);
await fsp.mkdir(path.resolve('data', 'cache'), { recursive: true });
await fsp.writeFile(path.resolve('data', 'cache', 'optimize-report.json'), JSON.stringify({ at: new Date().toISOString(), ...r }, null, 1));
process.exit(0);
