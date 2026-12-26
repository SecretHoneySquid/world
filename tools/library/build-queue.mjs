// Collects the curation queues (vetted Sketchfab models that are not downloaded yet) into
// one durable file, tools/library/queue.json, and writes the checklist page queue.html.
//
//   node tools/library/build-queue.mjs <folder with lib-nature, lib-animals, ...>   collect + page
//   npm run library:queue                                                         page only
//
// The curation folders are temporary; queue.json is what the importer (inbox.mjs), the paced
// downloader (fetch.mjs) and the page are built from. Order in queue.json = priority.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HERE, QUEUE_FILE, loadQueue, writePage, licenseOf } from './common.mjs';

const src = process.argv[2];
if (!src) {
  const q = loadQueue();
  const left = writePage(q);
  console.log(`queue.html: ${left} of ${q.length} models still to download`);
  process.exit(0);
}

const S = path.resolve(src);
const J = (f) => JSON.parse(fs.readFileSync(path.join(S, f), 'utf8'));
const UID = /^[a-f0-9]{32}$/;

// ---- everything the search steps recorded about a model: uid -> { name, user, author, lic, thumb, faces, mb, tags }
const known = new Map();
function harvest(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4) return;
  if (!Array.isArray(v) && typeof v.uid === 'string' && UID.test(v.uid) && (v.thumb || v.lic || v.license)) {
    const k = known.get(v.uid) ?? {};
    const mb = typeof v.mb === 'number' ? v.mb : typeof (v.glb ?? v.gltf) === 'number' ? Math.round((v.glb ?? v.gltf) / 1e5) / 10 : null;
    known.set(v.uid, {
      sfname: k.sfname ?? v.name,
      user: k.user ?? v.user ?? null,
      author: k.author ?? v.author ?? v.user ?? null,
      lic: k.lic ?? v.lic ?? v.license ?? null,
      thumb: k.thumb ?? v.thumb ?? null,
      faces: k.faces ?? v.faces ?? null,
      mb: k.mb ?? mb,
      anim: k.anim ?? v.anim ?? v.anims ?? null,
      tags: k.tags ?? (Array.isArray(v.tags) ? v.tags : typeof v.tags === 'string' ? v.tags.split(/\s+/) : null),
    });
    return;
  }
  for (const x of Array.isArray(v) ? v : Object.values(v)) harvest(x, depth + 1);
}
for (const lib of fs.readdirSync(S).filter((n) => n.startsWith('lib-'))) {
  for (const dir of [lib, `${lib}/data`]) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(S, dir));
    } catch {}
    for (const n of names) {
      const f = path.join(S, dir, n);
      if (!n.endsWith('.json') || fs.statSync(f).size > 20e6) continue;
      try {
        harvest(JSON.parse(fs.readFileSync(f, 'utf8')));
      } catch {}
    }
  }
}
const fullUid = (short) => {
  const s = short.replace(/^sf:/, '');
  if (UID.test(s)) return s;
  const hits = [...known.keys()].filter((u) => u.startsWith(s));
  return hits.length === 1 ? hits[0] : null;
};

const STOP = new Set(['a', 'an', 'the', 'of', 'with', 'and', 'in', 'on', 'for', 'to', 'by', 'free', 'model', '3d', 'low', 'poly', 'animated', 'rigged']);
const words = (...texts) => [...new Set(texts.flatMap((t) => String(t ?? '').toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w)))];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Typical heights (m) for picks that were queued without one.
const TYPICAL = [[/castle|fortress|church|windmill|lighthouse|watchtower|tower/i, 14], [/bridge/i, 3], [/gazebo/i, 3.5], [/stall|tent|well\b/i, 2.6], [/garage door/i, 2.3], [/door|gate/i, 2.1], [/stairs/i, 3], [/window/i, 1.4], [/fence/i, 1.2], [/wall/i, 2], [/cliff/i, 6], [/rug|carpet/i, 0.02], [/sedan|car\b/i, 1.45]];
// Models the curation or the server already turned down.
const rejected = new Set();
try {
  for (const k of Object.keys(J('lib-stylized/rejected.json'))) rejected.add(k.replace(/^sf:/, ''));
} catch {}
for (const a of (await import('../../server/curated.js')).BLOCKED) rejected.add(a.replace(/^sf:/, ''));

const items = [];
const problems = [];
const seen = new Set();
function add(group, file, uidLike, e) {
  const uid = fullUid(String(uidLike));
  if (!uid) return problems.push(`${group}: cannot resolve ${uidLike} (${e.name})`);
  if (seen.has(uid) || rejected.has(uid)) return;
  if (!e.height && !e.native) {
    const h = TYPICAL.find(([re]) => re.test(e.name ?? ''))?.[1];
    if (h) e = { ...e, height: h, notes: [e.notes, 'Height is a guess from the name.'].filter(Boolean).join(' ') };
  }
  const k = known.get(uid) ?? {};
  const license = licenseOf(e.lic ?? k.lic);
  if (!license) return problems.push(`${group}: ${uid} has no CC0 / CC-BY licence on record (${e.lic ?? k.lic ?? 'unknown'}), left out`);
  seen.add(uid);
  const { lic, ...rest } = e;
  items.push({
    uid,
    group,
    file, // server/catalog/<file>.json
    name: e.name ?? k.sfname ?? uid,
    sfname: e.sfname ?? k.sfname ?? null,
    user: e.user ?? k.user ?? null,
    author: e.author ?? k.author ?? k.user ?? null,
    license,
    mb: e.mb ?? k.mb ?? null,
    faces: e.faces ?? k.faces ?? null,
    thumb: k.thumb ?? null,
    rigged: !!(e.rigged ?? k.anim),
    ...rest,
    category: e.category ?? file,
    tags: e.tags?.length ? e.tags : words(e.kind, e.name ?? k.sfname),
  });
}

// ---- nature: picks-pending.mjs (names, kinds, heights, tags, notes), short uids
{
  const { PENDING } = await import(pathToFileURL(path.join(S, 'lib-nature', 'picks-pending.mjs')).href);
  const order = fs.readFileSync(path.join(S, 'lib-nature', 'queue.txt'), 'utf8').split(/\s+/).filter(Boolean);
  const by = new Map(PENDING.map((p) => [p.asset.replace(/^sf:/, ''), p]));
  for (const id of [...order, ...[...by.keys()].filter((k) => !order.includes(k))]) {
    const p = by.get(id);
    if (!p) {
      problems.push(`nature: ${id} is queued without a pick, left out`);
      continue;
    }
    add('Nature', 'nature', id, { name: p.name, kind: p.kind, height: p.height, tags: words(...p.tags), style: p.style ?? 'realistic', notes: p.notes, ...(p.yaw != null ? { yaw: p.yaw } : {}) });
  }
}

// ---- animals: "uid height kind | name | author | license | MB | clips"
for (const line of fs.readFileSync(path.join(S, 'lib-animals', 'queue.txt'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([a-f0-9]{32})\s+([\d.]+)\s+([^|]+?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*([\d.]+)\s*\|\s*(.*)$/);
  if (!m) continue;
  const [, uid, h, kind, sfname, author, lic, mb, clips] = m;
  const n = +(clips.match(/A(\d+)/)?.[1] ?? 0);
  add('Animals', 'animals', uid, {
    name: new RegExp(`\\b${kind}\\b`, 'i').test(sfname) ? sfname : `${cap(kind)}: ${sfname}`,
    sfname, kind, height: +h, author, lic: /^CC-?BY/i.test(lic) ? 'CC Attribution' : lic, mb: +mb, rigged: n > 0,
    tags: words(kind, 'animal', sfname), style: /low.?poly|stylized|cartoon|toon/i.test(sfname) ? 'lowpoly' : 'realistic',
    notes: `${n ? `${n} animation clip${n > 1 ? 's' : ''} listed on Sketchfab.` : 'No animations listed.'} Height is the bounding box in the default pose.`,
  });
}

// ---- people
for (const p of J('lib-people/data/queue.json')) {
  const kind = /zombie/i.test(p.name) ? 'zombie' : /\b(child|kid|boy|girl|toddler|schoolgirl)\b/i.test(p.name) ? 'child' : 'person';
  add('People', 'people', p.asset, {
    name: p.name, sfname: p.sfname, user: p.user, author: p.author, lic: p.lic, mb: p.mb, faces: p.faces, rigged: !!p.anim,
    kind, height: p.height, tags: words(p.name, 'person', kind, /\b(wo)?man|girl|boy\b/i.test(p.name) ? '' : 'character'),
    style: /low-?poly|cartoon|chibi|psx|stylized|puppet/i.test(p.name) ? 'lowpoly' : 'realistic',
    notes: p.anim ? 'Has its own animation clips.' : 'No own clips; a humanoid rig gets idle, walk and run from the shared library.',
  });
}

// ---- vehicles: no heights in the queue, typical ones per type
const VEH = {
  bus: [3.1, 'bus'], schoolbus: [3.1, 'bus'], motorcycle: [1.15, 'motorcycle'], scooter: [1.15, 'scooter'], bicycle: [1.05, 'bicycle'], kickscooter: [1.1, 'scooter'],
  helicopter: [3.6, 'helicopter'], train: [4.2, 'train'], subway: [3.8, 'train'], tram: [3.6, 'tram'], tractor: [2.8, 'tractor'], excavator: [3.2, 'excavator'],
  bulldozer: [3.2, 'bulldozer'], cart: [1.3, 'cart'], wagon: [2.2, 'wagon'], carriage: [2.4, 'carriage'], sailboat: [9, 'boat'], motorboat: [1.8, 'boat'],
  rowboat: [0.7, 'boat'], canoe: [0.5, 'boat'], fishingboat: [5, 'boat'], yacht: [6, 'boat'], jetski: [1.1, 'boat'], ship: [25, 'ship'], airliner: [11.5, 'plane'],
  plane: [3, 'plane'], balloon: [22, 'balloon'], truck: [3.2, 'truck'], semi: [3.9, 'truck'], dumptruck: [3.4, 'truck'], towtruck: [2.8, 'truck'], mixer: [3.8, 'truck'],
  garbage: [3.5, 'truck'], firetruck: [3.3, 'fire truck'], forklift: [2.2, 'forklift'], jeep: [1.8, 'suv'], suv: [1.75, 'suv'], golfcart: [1.85, 'car'], quad: [1.2, 'quad'],
  rv: [3.1, 'van'], limousine: [1.5, 'car'], gokart: [0.65, 'car'], snowmobile: [1.3, 'snowmobile'], tuktuk: [1.75, 'car'], muscle: [1.35, 'car'], sports: [1.25, 'car'],
  hatchback: [1.45, 'car'], vintage: [1.6, 'car'], taxi: [1.55, 'taxi'], police: [1.6, 'police car'], ambulance: [2.6, 'ambulance'], pickup: [1.85, 'pickup'],
  van: [2.2, 'van'], sedan: [1.45, 'car'],
};
for (const v of J('lib-vehicles/queue.json')) {
  const [height, kind] = VEH[v.type] ?? [1.5, 'vehicle'];
  add('Vehicles', 'vehicles', v.uid, {
    name: v.name || v.label, sfname: v.name, author: v.author, lic: v.license, mb: v.mb, faces: v.faces, kind, height,
    tags: words(v.type, kind, 'vehicle', v.name), style: /low.?poly|cartoon|stylized|toon/i.test(v.name) ? 'lowpoly' : 'realistic',
    notes: `Height is a typical one for this kind of vehicle (${v.type}), not measured. Nose direction and wheels unchecked.`,
  });
}

// ---- props and buildings: entries-sf.mjs has the curated fields
{
  const { SF_BUILDINGS = [], SF_PROPS = [] } = await import(pathToFileURL(path.join(S, 'lib-props', 'scripts', 'entries-sf.mjs')).href);
  const by = new Map([...SF_BUILDINGS.map((e) => [e.uid, { ...e, file: 'buildings' }]), ...SF_PROPS.map((e) => [e.uid, { ...e, file: 'props' }])]);
  for (const { asset } of J('lib-props/data/sf-list-core3.json')) {
    const uid = asset.replace(/^sf:/, '');
    const e = by.get(uid);
    if (!e) {
      const k = known.get(uid);
      if (!k) {
        problems.push(`props: ${uid} has no metadata, left out`);
        continue;
      }
      add('Props', 'props', uid, { name: k.sfname, kind: 'prop', height: null, style: 'realistic', notes: '' });
      continue;
    }
    const { uid: _u, file, ...rest } = e;
    add(file === 'buildings' ? 'Buildings' : 'Props', file, uid, { ...rest, tags: words(...(e.tags ?? [])), notes: e.notes ?? '' });
  }
}

// ---- stylized: list*.json (order) + the picks in picks-src.mjs (curated fields)
{
  const text = fs.readFileSync(path.join(S, 'lib-stylized', 'picks-src.mjs'), 'utf8');
  let P = [];
  try {
    const a = text.indexOf('const AV');
    const b = text.indexOf('\n];', a);
    P = new Function(`${text.slice(a, b + 3)}\nreturn P;`)();
  } catch (err) {
    problems.push(`stylized: picks-src.mjs not readable (${err.message})`);
  }
  const by = new Map(P.map((p) => [p.asset, p]));
  const GUESS = [[/castle|fortress|tower|windmill|lighthouse|church/i, 14, 'building', 'buildings'], [/house|cottage|hut|cabin|tavern|shop|barn|mill|temple|building/i, 7, 'house', 'buildings'], [/tree|oak|pine|birch|palm/i, 6, 'tree', 'nature'], [/dragon/i, 4, 'dragon', 'animals'], [/ship|boat/i, 6, 'boat', 'vehicles'], [/car|truck|bus|tank|mech|spaceship|ship/i, 2, 'vehicle', 'vehicles'], [/dog|cat|wolf|fox|deer|horse|cow|pig|sheep|bird|chicken/i, 0.8, 'animal', 'animals']];
  for (const f of fs.readdirSync(path.join(S, 'lib-stylized')).filter((n) => /^list.*\.json$/.test(n)).sort()) {
    for (const l of J(`lib-stylized/${f}`)) {
      const p = by.get(l.asset);
      const sfname = l.name.replace(/\s*\([^)]*\)\s*$/, '');
      if (p) {
        const { asset, rigAnim, ...rest } = p;
        const raw = p.height === 'raw';
        add('Stylized', 'stylized', asset, { ...rest, height: raw ? null : p.height, ...(raw ? { native: true } : {}), rigged: !!(l.rig || rigAnim), tags: words(...p.tags), mb: l.mb, faces: l.faces });
        continue;
      }
      const g = GUESS.find(([re]) => re.test(sfname));
      const height = l.height ?? (l.rig ? 1.8 : g?.[1] ?? null);
      add('Stylized', 'stylized', l.asset, {
        name: sfname, kind: l.rig ? 'character' : g?.[2] ?? 'prop', category: l.rig ? 'people' : g?.[3] ?? 'props', height, rigged: !!l.rig, mb: l.mb, faces: l.faces,
        tags: words(sfname, 'lowpoly', 'stylized'), style: 'lowpoly', notes: l.height ? '' : height ? 'Height is a guess from the name.' : '',
      });
    }
  }
}

fs.writeFileSync(QUEUE_FILE, JSON.stringify(items, null, 1) + '\n');
const count = {};
for (const i of items) count[i.group] = (count[i.group] ?? 0) + 1;
console.log(`${items.length} models in ${path.relative(process.cwd(), QUEUE_FILE)}`, JSON.stringify(count));
console.log(`without thumbnail: ${items.filter((i) => !i.thumb).length}; without Sketchfab name: ${items.filter((i) => !i.sfname).length}; without height: ${items.filter((i) => !i.height && !i.native).length}`);
if (problems.length) console.log(`PROBLEMS\n${problems.join('\n')}`);
console.log(`queue.html: ${writePage(items)} still to download`);
