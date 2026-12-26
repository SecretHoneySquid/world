// npm run import:inbox [-- --dry]
//
// Imports Sketchfab models the creator downloaded by hand (logged in, "Download 3D Model" ->
// glTF) and saved into data/inbox/: .zip (the glTF archive) or .glb files. Each one goes into
// the server's model cache (data/assets/sf/<uid>/, with its credits in meta.json, so it works
// without the Sketchfab API) and, when it is one of the queued picks (queue.json / queue.html),
// into server/catalog/<category>.json marked "vetted": "thumbnail".
//
// Which model a file is, in this order:
//   1. a 32-character model uid in the file name ("<uid>.zip");
//   2. what the file says itself (Sketchfab writes the model page into every glTF it exports);
//   3. data/inbox/map.json: { "<file name>": "<uid or model page URL>" };
//   4. the file name against the queued models' Sketchfab names, when exactly one fits.
// Files it cannot place stay in the inbox and are added to map.json with an empty value to fill in.
// Imported files move to data/inbox/done/. Only CC0 and CC Attribution models are accepted.
//
// Photoreal scans: .ply (3D Gaussian Splatting) and .spz files go into data/assets/sc/<slug>/ as
// "sc:<slug>" (tools/library/scans.mjs, server/scans.js), with their credits from a side file
// (<file>.json) or map.json: { "<file>": { "title", "author", "author_url", "url", "license", "up",
// "height_m", "kind", "tags" } }. A scan without them stays and gets a template in map.json to fill
// in. Only CC0, CC BY and CC BY-SA scans are accepted.

import fs from 'node:fs';
import path from 'node:path';
import { INBOX, UID, loadQueue, importModel, readDownload, embeddedInfo, slug, writePage, licenseOf } from './common.mjs';
import { SCAN_FILE, CREDIT_TEMPLATE, scanCredits, creditProblems, importScan } from './scans.mjs';

const dry = process.argv.includes('--dry');
fs.mkdirSync(INBOX, { recursive: true });
const queue = loadQueue();
const byUid = new Map(queue.map((i) => [i.uid, i]));
const bySlug = new Map();
for (const i of queue) for (const s of new Set([slug(i.sfname), slug(i.name)])) if (s) bySlug.set(s, [...(bySlug.get(s) ?? []), i.uid]);

const MAP = path.join(INBOX, 'map.json');
let map = {};
try {
  map = JSON.parse(fs.readFileSync(MAP, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') console.log(`map.json is not valid JSON (${err.message}); ignoring it`);
}
const uidIn = (s) => String(s ?? '').toLowerCase().match(/(?<![a-f0-9])[a-f0-9]{32}(?![a-f0-9])/)?.[0] ?? null;

const files = fs.readdirSync(INBOX, { withFileTypes: true }).filter((e) => e.isFile() && /\.(zip|glb|ply|spz)$/i.test(e.name)).map((e) => e.name).sort();
if (!files.length) console.log(`No .zip, .glb, .ply or .spz files in ${INBOX}.`);
let ok = 0;
const unplaced = [];
const scansWaiting = [];
for (const name of files) {
  const file = path.join(INBOX, name);
  if (SCAN_FILE.test(name)) {
    // A photoreal scan (Gaussian splats).
    try {
      const found = scanCredits(INBOX, name, map);
      const problems = found ? creditProblems(found.credits) : ['credits'];
      if (problems.length) {
        if (!found?.side) scansWaiting.push(name);
        console.log(`?    ${name}: scan without complete credits (needs ${problems.join(', ')}). Fill in its entry in data/inbox/map.json (or ${name}.json beside it), then run this again.`);
        continue;
      }
      const r = await importScan(file, found.credits, { dry });
      const m = r.meta;
      const what = `${r.asset} "${m.name}" by ${m.author} (${m.license}), ${m.splats} splats, SH ${m.sh_degree}, ${m.size_m.w} x ${m.size_m.d} m, ${m.size_m.h} m tall, up ${JSON.stringify(m.up)} (detected ${JSON.stringify(r.detected.up)}, ${r.detected.confidence} confidence: ${r.detected.why})`;
      if (dry) {
        console.log(`dry  ${name} -> ${what}`);
        continue;
      }
      fs.mkdirSync(path.join(INBOX, 'done'), { recursive: true });
      fs.renameSync(file, path.join(INBOX, 'done', name));
      if (found.side) fs.renameSync(found.side, path.join(INBOX, 'done', path.basename(found.side)));
      if (name in map) delete map[name];
      ok++;
      console.log(`ok   ${name} -> ${what}${m.bytes > 60e6 ? `  [${Math.round(m.bytes / 1e6)} MB: a big download for every player]` : ''}`);
    } catch (err) {
      console.log(`FAIL ${name}: ${err.message}`);
    }
    continue;
  }
  try {
    if (fs.statSync(file).size > 300e6) throw new Error('over 300 MB');
    const dl = readDownload(fs.readFileSync(file));
    const own = embeddedInfo(dl.json, dl.licenseText);
    const slugHits = [...new Set(bySlug.get(slug(name)) ?? [])];
    const uid = uidIn(name) ?? own.uid ?? uidIn(map[name]) ?? (slugHits.length === 1 ? slugHits[0] : null);
    if (!uid || !UID.test(uid)) {
      unplaced.push(name);
      const why = slugHits.length > 1 ? `${slugHits.length} queued models have that name` : 'not recognised';
      console.log(`?    ${name}: ${why}. Put its model page URL in data/inbox/map.json, or rename the file to <uid>.zip.`);
      continue;
    }
    const item = byUid.get(uid) ?? null;
    if (!item && !own.license) throw new Error(`model ${uid} is not in the queue and the file carries no licence, so its credits are unknown`);
    if (dry) {
      const lic = licenseOf(own.license ?? item?.license);
      console.log(`dry  ${name} -> sf:${uid} "${item?.name ?? own.title ?? '?'}" (${lic ?? `licence not allowed: ${own.license}`})${item ? ` -> ${item.file}.json` : ' (not queued: cache only)'}`);
      continue;
    }
    const r = importModel({ uid, data: dl.data, licenseText: dl.licenseText, item, via: 'manual' });
    fs.mkdirSync(path.join(INBOX, 'done'), { recursive: true });
    fs.renameSync(file, path.join(INBOX, 'done', name));
    if (name in map) delete map[name];
    ok++;
    console.log(`ok   ${name} -> sf:${uid} "${r.name}" (${r.license}${r.mb ? `, ${r.mb} MB` : ''})${r.catalog ? ` -> ${r.catalog}` : ''}${r.note ? `  [${r.note}]` : ''}`);
  } catch (err) {
    console.log(`FAIL ${name}: ${err.message}`);
  }
}
if (!dry) {
  for (const n of unplaced) map[n] ??= '';
  for (const n of scansWaiting) if (!map[n] || typeof map[n] !== 'object') map[n] = { ...CREDIT_TEMPLATE };
  if (Object.keys(map).length) fs.writeFileSync(MAP, JSON.stringify(map, null, 1) + '\n');
  else fs.rmSync(MAP, { force: true });
  const left = writePage(queue);
  console.log(`${ok} imported${unplaced.length ? `, ${unplaced.length} waiting in data/inbox/map.json` : ''}; ${left} of ${queue.length} queued models still to download (tools/library/queue.html rebuilt).`);
}
