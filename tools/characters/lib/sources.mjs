// Downloads the MakeHuman sources (all CC0 assets) into data/characters/src/.
//
//  - makehuman (GitHub, sparse shallow clone): base mesh hm08, targets, modifier definitions,
//    and for expressions the face pose units (poseunits/face-poseunits.bvh + .json) and the
//    "default" skeleton with face bones (rigs/default.mhskel, default_weights.mhw). MPFB's
//    rig.default.json has the same bones but Blender rolls instead of MakeHuman's bone planes,
//    and the pose units are rotations in MakeHuman's bone frames, so the .mhskel is used.
//  - MakeHuman 1.1's expressions (.mhpose, the 1.1 asset mirror): see EXPRESSIONS.
//  - mpfb2 (GitHub, two raw files at a pinned commit): the "game_engine" skeleton and its
//    weights, in MPFB's JSON form of MakeHuman's game_engine.mhskel / .mhw.
//  - makehuman_system_assets_cc0.zip (static.makehumancommunity.org asset pack): clothes,
//    hair, eyebrows, eyelashes, teeth, tongue, eyes and skins. Only the entries we use are
//    fetched, with HTTP range requests against the zip's central directory (the pack is 280 MB).
//
// Everything is fetched once; later builds reuse data/characters/src/.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const UA = 'World-Prototype/0.1 (character pipeline)';

export const MAKEHUMAN = {
  repo: 'https://github.com/makehumancommunity/makehuman.git',
  // Commit the pipeline was written against (master on 2026-12-12). A newer master is used
  // if the clone gets it; the commit actually used is recorded in LICENSE.json.
  knownCommit: 'a8bc2d54ff0ac92e78ff71431b1023eda42bf482',
  sparse: ['makehuman/data/3dobjs', 'makehuman/data/targets', 'makehuman/data/modifiers', 'makehuman/data/litspheres', 'makehuman/data/poseunits', 'makehuman/data/rigs'],
};
export const MPFB = {
  repo: 'https://github.com/makehumancommunity/mpfb2',
  commit: '3dd4b202ab5c2f1ac47e391d89302e0258ca3803',
  files: ['src/mpfb/data/rigs/standard/rig.game_engine.json', 'src/mpfb/data/rigs/standard/weights.game_engine.json', 'LICENSE.md'],
};
/**
 * MakeHuman 1.1's face expressions (.mhpose: pose unit weights), from the MakeHuman asset
 * mirror (the 1.1 "base" asset repository, frozen since 2016). The files' own header still says
 * "AGPL3" (written before 2020); MakeHuman re-licensed all its assets, "poses and expressions"
 * by name, under CC0 in 2020 (LICENSE.md section C of the makehuman repo; LICENSE.json records both).
 * 32 small JSON files, fetched once, one at a time.
 */
export const EXPRESSIONS = {
  base: 'http://download.tuxfamily.org/makehuman/assets/1.1/base/expressions/',
  files: ['anger01', 'attention01', 'boring01', 'cry01', 'determination01', 'determination02', 'disgust01', 'doubt01', 'effort01', 'effort02', 'effort03',
    'fear01', 'fear02', 'fear03', 'fear04', 'laugh01', 'laugh02', 'sad01', 'sad02', 'sceptical01', 'sleep01', 'smile01', 'smile02', 'smile03', 'smile04',
    'smile05', 'stunned01', 'surprise01', 'surprise02', 'threaten01', 'threaten02', 'vocalize01'],
  license: 'CC0-1.0 (MakeHuman LICENSE.md section C, 2020: "Poses and expressions"; the 2016 file headers say AGPL3)',
};
export const SYSTEM_ASSETS = {
  urls: [
    'https://files.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
    'https://files2.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
  ],
  page: 'https://static.makehumancommunity.org/assets/assetpacks/makehuman_system_assets.html',
};

async function get(url, headers = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(300_000) });
      if (!res.ok && res.status !== 206) throw new Error(`${res.status} ${res.statusText} for ${url}`);
      return res;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
}

/** Sparse shallow clone of the makehuman repo (only the data folders we need). Returns its commit. */
export function fetchMakeHuman(srcDir, log) {
  const dir = path.join(srcDir, 'makehuman');
  const ready = () => MAKEHUMAN.sparse.every((p) => fs.existsSync(path.join(dir, p)));
  if (!fs.existsSync(path.join(dir, '.git'))) {
    log(`cloning ${MAKEHUMAN.repo} (sparse, shallow)`);
    fs.mkdirSync(srcDir, { recursive: true });
    git(['clone', '--depth', '1', '--filter=blob:none', '--sparse', '--no-checkout', '-q', MAKEHUMAN.repo, dir], srcDir);
  }
  if (!ready()) {
    git(['sparse-checkout', 'set', ...MAKEHUMAN.sparse], dir);
    // The partial clone fetches blobs on checkout; GitHub sometimes drops the connection.
    for (let attempt = 0; ; attempt++) {
      try {
        git(['checkout', '-q'], dir);
        if (ready()) break;
      } catch (err) {
        if (attempt >= 3) throw new Error(`git checkout of makehuman data failed: ${err.message}`);
        log(`  checkout interrupted, retrying (${err.message.split('\n')[0]})`);
      }
    }
  }
  const commit = git(['rev-parse', 'HEAD'], dir);
  if (commit !== MAKEHUMAN.knownCommit) log(`  note: makehuman is at ${commit}, the pipeline was written against ${MAKEHUMAN.knownCommit}`);
  return { dir: path.join(dir, 'makehuman', 'data'), root: dir, commit };
}

/** The game_engine rig + weights from MPFB2 (CC0 assets) at a pinned commit. */
export async function fetchMpfb(srcDir, log) {
  const dir = path.join(srcDir, 'mpfb2');
  await fsp.mkdir(dir, { recursive: true });
  for (const f of MPFB.files) {
    const out = path.join(dir, path.basename(f));
    if (fs.existsSync(out)) continue;
    const url = `https://raw.githubusercontent.com/makehumancommunity/mpfb2/${MPFB.commit}/${f}`;
    log(`downloading ${url}`);
    await fsp.writeFile(out, Buffer.from(await (await get(url)).arrayBuffer()));
  }
  return { dir, commit: MPFB.commit };
}

/** MakeHuman 1.1's expression files (EXPRESSIONS) into srcDir/expressions/. Returns { dir, files }. */
export async function fetchExpressions(srcDir, log, { offline = false } = {}) {
  const dir = path.join(srcDir, 'expressions');
  await fsp.mkdir(dir, { recursive: true });
  for (const name of EXPRESSIONS.files) {
    const out = path.join(dir, `${name}.mhpose`);
    if (fs.existsSync(out) || offline) continue;
    try {
      const res = await get(EXPRESSIONS.base + `${name}.mhpose`);
      const text = await res.text();
      JSON.parse(text); // an error page is not an expression
      await fsp.writeFile(out, text);
      await new Promise((r) => setTimeout(r, 300)); // one small request at a time
    } catch (err) {
      log(`  expression ${name}: ${err.message}`);
    }
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.mhpose')).sort();
  if (files.length) log(`expressions: ${files.length} MakeHuman .mhpose files`);
  return { dir, files };
}

// ---- remote zip (range requests) -------------------------------------------------------

async function zipDirectory(url) {
  const head = await get(url, { Range: 'bytes=0-0' });
  const total = Number((head.headers.get('content-range') ?? '').split('/')[1]);
  await head.arrayBuffer();
  if (!total) throw new Error(`no range support at ${url}`);
  const tailLen = Math.min(total, 4 << 20);
  const tail = Buffer.from(await (await get(url, { Range: `bytes=${total - tailLen}-${total - 1}` })).arrayBuffer());
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip end record not found');
  const count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff) throw new Error('zip64 archives are not supported');
  const start = cdOff - (total - tailLen);
  if (start < 0) throw new Error('central directory outside the fetched tail');
  const cd = tail.subarray(start, start + cdSize);
  const entries = new Map();
  for (let p = 0, n = 0; n < count && cd.readUInt32LE(p) === 0x02014b50; n++) {
    const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method: cd.readUInt16LE(p + 10), comp: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { total, entries };
}

async function zipEntry(url, e) {
  // Local header (30 bytes + name + extra) precedes the data; read a little extra to cover it.
  const end = e.offset + 30 + 1024 + e.comp;
  const buf = Buffer.from(await (await get(url, { Range: `bytes=${e.offset}-${end - 1}` })).arrayBuffer());
  if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error('bad local header');
  const dataStart = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
  const data = buf.subarray(dataStart, dataStart + e.comp);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) return zlib.inflateRawSync(data);
  throw new Error(`unsupported zip method ${e.method}`);
}

/**
 * Fetches the given folders (e.g. "hair/short02/") and files out of the system assets pack
 * into srcDir/system_assets/. Returns { dir, url, size }.
 */
export async function fetchSystemAssets(srcDir, wanted, log) {
  const dir = path.join(srcDir, 'system_assets');
  const stamp = path.join(dir, '.fetched.json');
  const done = fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, 'utf8')) : { files: [] };
  const have = new Set(done.files);
  const missing = wanted.filter((w) => !have.has(w));
  if (!missing.length) return { dir, url: done.url, size: done.size };
  let lastErr;
  for (const url of SYSTEM_ASSETS.urls) {
    try {
      log(`reading the zip directory of ${url}`);
      const { total, entries } = await zipDirectory(url);
      for (const w of missing) {
        const names = [...entries.keys()].filter((n) => (w.endsWith('/') ? n.startsWith(w) && !n.endsWith('/') : n === w));
        if (!names.length) throw new Error(`${w} is not in the system assets pack`);
        for (const n of names) {
          const out = path.join(dir, ...n.split('/'));
          if (fs.existsSync(out) && fs.statSync(out).size === entries.get(n).size) continue;
          const data = await zipEntry(url, entries.get(n));
          await new Promise((r) => setTimeout(r, 150)); // one small request at a time: the server is run by volunteers
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await fsp.writeFile(out, data);
        }
        have.add(w);
        log(`  ${w} (${names.length} files)`);
      }
      const record = { url, size: total, files: [...have].sort() };
      await fsp.writeFile(stamp, JSON.stringify(record, null, 1));
      return { dir, url, size: total };
    } catch (err) {
      lastErr = err;
      log(`  ${url} failed: ${err.message}`);
    }
  }
  throw lastErr;
}
