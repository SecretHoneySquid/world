// MakeHuman's official asset packs (https://static.makehumancommunity.org/assets/assetpacks.html):
// zip files of checked community assets (.mhclo proxies with textures and rendered thumbnails),
// each pack either all CC0 or all CC-BY. Every pack has a page with a table of its assets:
// name, author, source (asset repo node) and licence. That table is the licence record.
//
// Be kind to the file server: it is run by volunteers and has been hammered by bots. Each
// pack is downloaded ONCE, one after the other with a pause, from the primary mirror
// (files.makehumancommunity.org; the files2 mirror's robots.txt disallows robots), then kept
// unpacked in data/characters/src/packs/<pack>/ for every later build.
//
// Local drops: any folder under data/characters/inbox/ with .mhclo files is imported too
// (see findInbox below and tools/characters/FORMAT.md).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const UA = 'World-Prototype/0.1 (character pipeline; one download per pack, cached)';
const PAGE = (pack) => `https://static.makehumancommunity.org/assets/assetpacks/${pack}.html`;
const PAUSE = 4000; // ms between pack downloads

/**
 * Packs fetched by default. CC0 ones need no credit; CC-BY ones are credited per item (author,
 * source) in LICENSE.json and the game's credits panel. Left out on purpose: underwear and
 * lingerie packs, nails, weapons, tails and horns, and the very large CC-BY dress packs (add
 * any of them here, or unpack them into data/characters/inbox/, to get them).
 */
export const ASSET_PACKS = [
  { pack: 'shirts01', license: 'CC0-1.0' },
  { pack: 'pants01', license: 'CC0-1.0' },
  { pack: 'skirts01', license: 'CC0-1.0' },
  { pack: 'dress01', license: 'CC0-1.0' },
  { pack: 'suits01', license: 'CC0-1.0' },
  { pack: 'suits02', license: 'CC0-1.0' },
  { pack: 'shoes01', license: 'CC0-1.0' },
  { pack: 'underwear04', license: 'CC0-1.0' }, // socks
  { pack: 'hats01', license: 'CC0-1.0' },
  { pack: 'hats02', license: 'CC0-1.0' },
  { pack: 'glasses01', license: 'CC0-1.0' },
  { pack: 'gloves01', license: 'CC0-1.0' },
  { pack: 'masks01', license: 'CC0-1.0' },
  { pack: 'bodyparts05', license: 'CC0-1.0' }, // beards and moustaches
  { pack: 'eyebrows01', license: 'CC0-1.0' },
  { pack: 'eyelashes01', license: 'CC0-1.0' },
  { pack: 'hair01', license: 'CC0-1.0' },
  { pack: 'bodyparts06', license: 'CC-BY-4.0' }, // beards and moustaches
  { pack: 'glasses02', license: 'CC-BY-4.0' },
  { pack: 'hats03', license: 'CC-BY-4.0' },
  { pack: 'hats04', license: 'CC-BY-4.0' },
  { pack: 'masks02', license: 'CC-BY-4.0' },
  { pack: 'suits03', license: 'CC-BY-4.0' }, // EMT uniform, coveralls, racing suit, wizard robe...
  { pack: 'hair03', license: 'CC-BY-4.0' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "CC0", "cc-by 4.0", "CC BY"... -> "CC0-1.0" | "CC-BY-4.0" | null (anything else is not accepted). */
export function normalizeLicense(s) {
  const t = String(s ?? '').toLowerCase().replace(/[\s_]+/g, '-');
  if (/^(cc0|cc-0|cc0-1\.0|public-domain|pd)/.test(t)) return 'CC0-1.0';
  if (/^cc-?by(-?[34]\.0)?$/.test(t) || /^cc-?by-?(3|4)(\.0)?$/.test(t) || t === 'cc-by-4.0-international') return 'CC-BY-4.0';
  return null;
}

/** The asset table of a pack page: [{ type, name, author, source, license }] and the zip urls. */
export function parsePackPage(html) {
  const a = html.indexOf('<article');
  const art = a >= 0 ? html.slice(a, html.indexOf('</article>', a)) : html;
  const text = (s) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').trim();
  const zips = [...art.matchAll(/href="(https?:[^"]*\.zip)"/g)].map((m) => m[1]);
  const rows = [...art.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((c) => c[1]));
  const items = rows.filter((r) => r.length >= 6).map((r) => ({
    type: text(r[0]),
    name: text(r[2]),
    author: text(r[3]),
    source: /href="([^"]+)"/.exec(r[4])?.[1] ?? text(r[4]),
    license: normalizeLicense(text(r[5])),
  }));
  return { zips, items };
}

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(1_800_000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res;
}

/** Entries of a zip file on disk: Map(name -> { method, comp, size, offset }). */
function zipEntries(fd, total) {
  const tailLen = Math.min(total, 8 << 20);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, total - tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip end record not found');
  const count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff) throw new Error('zip64 archives are not supported');
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOff);
  const entries = new Map();
  for (let p = 0, n = 0; n < count && cd.readUInt32LE(p) === 0x02014b50; n++) {
    const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method: cd.readUInt16LE(p + 10), comp: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Unpacks a zip file into dir (paths are checked: nothing leaves dir). Returns the file count. */
export function unzip(file, dir) {
  const fd = fs.openSync(file, 'r');
  let n = 0;
  try {
    const total = fs.fstatSync(fd).size;
    const root = path.resolve(dir);
    for (const [name, e] of zipEntries(fd, total)) {
      if (name.endsWith('/')) continue;
      const out = path.resolve(root, ...name.split('/'));
      if (!out.startsWith(root + path.sep)) continue;
      const head = Buffer.alloc(30);
      fs.readSync(fd, head, 0, 30, e.offset);
      if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
      const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
      const data = Buffer.alloc(e.comp);
      fs.readSync(fd, data, 0, e.comp, start);
      const raw = e.method === 0 ? data : e.method === 8 ? zlib.inflateRawSync(data) : null;
      if (!raw) throw new Error(`unsupported zip method ${e.method} for ${name}`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, raw);
      n++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return n;
}

/**
 * Makes sure every pack in `packs` is unpacked in srcDir/packs/<pack>/ with a pack.json
 * ({ pack, license, page, url, items: [{ type, name, author, source, license }] }).
 * A pack that fails to download is reported and skipped (the build goes on without it).
 * Returns the folders that are there.
 */
export async function fetchAssetPacks(srcDir, packs, log, { offline = false } = {}) {
  const root = path.join(srcDir, 'packs');
  const ready = [];
  let downloaded = 0;
  for (const p of packs) {
    const dir = path.join(root, p.pack);
    const meta = path.join(dir, 'pack.json');
    if (fs.existsSync(meta)) { ready.push(dir); continue; }
    if (offline) { log(`  pack ${p.pack}: not downloaded (offline), skipped`); continue; }
    try {
      if (downloaded++) await sleep(PAUSE);
      const page = parsePackPage(await (await get(PAGE(p.pack))).text());
      const url = page.zips.find((u) => /\/\/files\.makehumancommunity\.org\//.test(u));
      if (!url) throw new Error('no download link on the pack page');
      const bad = page.items.filter((i) => i.license !== p.license);
      if (bad.length) throw new Error(`the page lists ${bad.length} assets that are not ${p.license} (${bad[0].name})`);
      log(`downloading ${url}`);
      const zip = path.join(root, `${p.pack}.zip.part`);
      await fsp.mkdir(root, { recursive: true });
      const res = await get(url);
      const file = fs.createWriteStream(zip);
      for await (const chunk of res.body) if (!file.write(chunk)) await new Promise((r) => file.once('drain', r));
      await new Promise((r, j) => file.end((err) => (err ? j(err) : r())));
      const size = fs.statSync(zip).size;
      await fsp.rm(dir, { recursive: true, force: true });
      const n = unzip(zip, dir);
      await fsp.rm(zip);
      await fsp.writeFile(meta, JSON.stringify({ pack: p.pack, license: p.license, page: PAGE(p.pack), url, bytes: size, fetched: new Date().toISOString().slice(0, 10), items: page.items }, null, 1));
      log(`  pack ${p.pack}: ${(size / 1e6).toFixed(0)} MB, ${n} files, ${page.items.length} assets (${p.license})`);
      ready.push(dir);
    } catch (err) {
      log(`  pack ${p.pack} failed (${err.message}); skipped`);
    }
  }
  return ready;
}

/** Every .mhclo under dir (recursive): [{ file, dir, name }]. */
export function findMhclo(dir) {
  const out = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d).sort()) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (f.toLowerCase().endsWith('.mhclo')) out.push({ file: p, dir: d, name: f.slice(0, -6) });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/** Author and licence from a .mhclo's header comments ("# author x", "# license CC0", "license cc-by"). */
export function headerInfo(text) {
  const head = text.slice(0, 6000);
  const pick = (re) => re.exec(head)?.[1]?.trim() ?? null;
  let license = normalizeLicense(pick(/^#?\s*licen[sc]e:?\s+(.+)$/im));
  if (!license && /released as CC0|CC0 1\.0|Creative Commons Zero/i.test(head)) license = 'CC0-1.0';
  return { author: pick(/^#?\s*author:?\s+(.+)$/im), license, homepage: pick(/^#?\s*homepage:?\s+(.+)$/im) };
}
