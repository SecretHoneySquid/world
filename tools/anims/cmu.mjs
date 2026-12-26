// The CMU Graphics Lab Motion Capture Database (https://mocap.cs.cmu.edu), in B. Hahne's BVH
// conversion as mirrored at github.com/una-dinosauria/cmu-mocap.
//
// Licence (mocap.cs.cmu.edu/faqs.php): "The motion capture data may be copied, modified, or
// redistributed without permission." The conversion adds no restrictions (its READMEFIRST).
//
// The whole set is 2,500+ takes and several GB of BVH text, so `--fetch-cmu` downloads a
// selection: the takes whose descriptions in CMU's index promise the most useful motions
// (dances, gestures, sports, everyday actions, sitting, climbing, fighting, acrobatics, styles
// of walking), a few per distinct description, the short ones first. Downloads resume.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const REPO = 'una-dinosauria/cmu-mocap';
const RAW = `https://raw.githubusercontent.com/${REPO}/master`;
const AGENT = { 'User-Agent': 'anim-import-tool' };

/** CMU's index text -> [{ clip: "05_12", subject: 5, about: "modern dance", desc: "..." }]. */
export function parseIndex(text) {
  const out = [];
  let subject = null, about = '';
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = line.match(/^Subject #(\d+)\s*\((.*)\)\s*$/))) (subject = +m[1]), (about = m[2].trim());
    else if ((m = line.match(/^(\d+_\d+)\s+(.*\S)\s*$/)) && subject !== null) out.push({ clip: m[1], subject, about, desc: m[2].replace(/[“”]/g, '"').trim() });
  }
  return out;
}

// What to take, most specific first; a take belongs to the first group it matches. `n` is the
// group's share of a 360-take selection.
const GROUPS = [
  ['acrobatics', 30, /cartwheel|flip|handstand|somersault|handspring|acrobat|breakdance|gymnast|backflip|tumbl|\broll/],
  ['dance', 60, /danc|salsa|charleston|ballet|\bjig|moonwalk|pirouette|arabesque|quasi|macarena|cha cha|lambada|bhangra|michael jackson|twist/],
  ['combat', 34, /punch|box(ing)?\b|fight|martial|karate|kung|sword|block|dodge|\bduck|attack|kick/],
  ['sports', 44, /basketball|dribble|shoot|soccer|golf|putt|football|baseball|pitch|\bbat\b|tennis|swim|breast ?stroke|dive|skate|\bski|bowl|frisbee|volleyball|racquet|hopscotch|rope|throw|catch/],
  ['climb', 20, /climb|ladder|\bhang|playground|ledge|step ?stool|stairs/],
  ['sit', 30, /\bsit|stool|chair|\blie|lying|\blay|kneel|squat|crouch|get(ting)? up|stand up|sleep/],
  ['exercise', 20, /stretch|yoga|tai chi|warm ?up|exercise|push ?up|sit ?up|jumping jack|aerobic/],
  ['animal', 20, /chicken|monkey|bear|\bcat\b|\bdog|elephant|dinosaur|penguin|snake|bird|mouse|prairie|squirrel|frog|rooster|tiger|horse|animal|pantomime/],
  ['gesture', 52, /wave|point|\bnod|shrug|clap|salute|\bbow|greet|shake hands|handshake|gestur|conversation|argu|explain|signal|direct traffic|laugh|\bcry|cheer|yawn|think|scratch|phone|drink|\beat|wash|sweep|\bmop|window|paint|hammer|\bsaw|\bdig|shovel|lift|carry|pick up|\bpull|\bpush|\bread|write|look|angry|\bsad|happy|depress|scared|afraid|proud|\bshy|sexy|\bcool|confident|tired|exhaust|joy|macho|childish|elderly|\bold\b|drunk|zombie|nursery|teapot|construction/],
  ['jump', 16, /jump|leap|\bhop|bound/],
  ['walk', 34, /walk|\brun|jog|sprint|march|sneak|limp|stagger|strut|skip|tiptoe|crawl|shuffle|stride|creep|navigate|steps?\b/],
];

/**
 * Picks up to `max` takes. sizes: Map("05_12" -> bytes of its BVH). Takes over maxBytes (long
 * recordings) and takes without a description are left out.
 */
export function selectTakes(index, sizes, { max = 360, maxBytes = 5_000_000, perDescription = 2 } = {}) {
  const groups = GROUPS.map(([name, n, re]) => ({ name, n, re, byDesc: new Map() }));
  for (const e of index) {
    const size = sizes.get(e.clip);
    if (!size || size > maxBytes || size < 150_000 || /^unknown/i.test(e.desc)) continue;
    const text = `${e.desc} ${e.about}`.toLowerCase();
    const g = groups.find((x) => x.re.test(e.desc.toLowerCase())) ?? groups.find((x) => x.re.test(text));
    if (!g) continue;
    const key = e.desc.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
    if (!g.byDesc.has(key)) g.byDesc.set(key, []);
    g.byDesc.get(key).push({ ...e, size, group: g.name });
  }
  const picked = [];
  const scale = max / GROUPS.reduce((s, g) => s + g[1], 0);
  for (const g of groups) {
    const want = Math.round(g.n * scale);
    const lists = [...g.byDesc.values()].map((l) => l.sort((a, b) => a.size - b.size).slice(0, perDescription));
    // every distinct description once before any gets a second take
    const got = [];
    for (let round = 0; round < perDescription && got.length < want; round++) {
      for (const l of lists) if (l[round] && got.length < want) got.push(l[round]);
    }
    picked.push(...got);
  }
  return picked;
}

async function get(url, as = 'text') {
  const res = await fetch(url, { headers: AGENT });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return as === 'json' ? res.json() : as === 'buffer' ? Buffer.from(await res.arrayBuffer()) : res.text();
}

/**
 * Downloads the index and the selected takes into `dir` (data/anims/src/cmu). Files already
 * there are kept, so an interrupted run continues. Returns { takes, downloaded, bytes }.
 */
export async function fetchCmu(dir, { max = 360, maxBytes = 5_000_000, log = console.log, pauseMs = 150 } = {}) {
  await fsp.mkdir(dir, { recursive: true });
  const indexFile = path.join(dir, 'cmu-mocap-index-text.txt');
  if (!fs.existsSync(indexFile)) await fsp.writeFile(indexFile, await get(`${RAW}/cmu-mocap-index-text.txt`));
  const index = parseIndex(await fsp.readFile(indexFile, 'utf8'));
  const treeFile = path.join(dir, 'tree.json');
  if (!fs.existsSync(treeFile)) {
    const tree = await get(`https://api.github.com/repos/${REPO}/git/trees/master?recursive=1`, 'json');
    await fsp.writeFile(treeFile, JSON.stringify(tree.tree.filter((t) => /\.bvh$/.test(t.path)).map((t) => [t.path, t.size])));
  }
  const tree = JSON.parse(await fsp.readFile(treeFile, 'utf8'));
  const sizes = new Map(), paths = new Map();
  let all = 0;
  for (const [p, size] of tree) {
    const clip = path.basename(p, '.bvh');
    sizes.set(clip, size);
    paths.set(clip, p);
    all += size;
  }
  log(`CMU mirror: ${tree.length} takes, ${(all / 1e9).toFixed(2)} GB of BVH in all; index describes ${index.length}.`);
  const takes = selectTakes(index, sizes, { max, maxBytes });
  await fsp.writeFile(path.join(dir, 'selection.json'), JSON.stringify(takes.map(({ clip, group, desc, about, subject }) => ({ clip, group, desc, about, subject })), null, 1));
  let downloaded = 0, bytes = 0;
  for (const [i, t] of takes.entries()) {
    const file = path.join(dir, `${t.clip}.bvh`);
    if (fs.existsSync(file)) {
      bytes += fs.statSync(file).size;
      continue;
    }
    try {
      const data = await get(`${RAW}/${paths.get(t.clip)}`, 'buffer');
      await fsp.writeFile(file + '.part', data);
      await fsp.rename(file + '.part', file);
      downloaded++;
      bytes += data.length;
      if (downloaded % 20 === 0) log(`  ${i + 1}/${takes.length} (${(bytes / 1e6).toFixed(0)} MB)`);
    } catch (err) {
      log(`  ${t.clip}: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  log(`CMU: ${takes.length} takes selected, ${downloaded} downloaded now, ${(bytes / 1e6).toFixed(0)} MB in ${dir}`);
  return { takes, downloaded, bytes };
}
