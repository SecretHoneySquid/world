// The animation registry: every clip a character can play, from every source.
//
//   data/anims/<library>/library.json   who made it and under which licence (see README)
//   data/anims/<library>/index.json     its clips (written by `npm run import:anims`)
//   data/anims/<library>/clips/<clip>.anim   one small file per clip (public/js/anim-core.js)
//   data/anims/custom/<name>.json       procedural clips the assistant wrote (create_animation),
//                                       clips made in the animation editor, and clips players
//                                       saved as their own (server/anim-lib.js: a recorded copy
//                                       keeps its motion in custom/clips/<name>.anim)
//   server/anim-builtins.js             built-in procedural clips (library "builtin")
//
// A clip's id is "<library>/<clip>". Clients ask for one clip at a time
// (/api/anims/resolve?name=...), fetch its file from /assets/anims/..., and retarget it onto
// whatever humanoid plays it (public/js/anims.js registryClip). Only libraries whose licence
// allows serving clips to players are listed: CC0, CC-BY and the CMU mocap terms, plus
// "private" (the server owner's own captures, data/anims/video). Mixamo, ActorCore /
// Reallusion, MoCap Online and store-bought packs do not (docs/unlimited-assets.md) and are
// refused by name.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { checkProc } from '../public/js/anim-proc.js';
import { checkEdit, editDuration, retimeProc } from '../public/js/anim-edit.js';
import { BUILTINS, BUILTIN_LIBRARY } from './anim-builtins.js';
import { providers } from './anim-providers/index.js';

export const ANIMS_DIR = path.resolve('data', 'anims');
export const CUSTOM_DIR = path.join(ANIMS_DIR, 'custom');
// Recorded clips players saved as their own (anim-lib.js), and where deleted custom clips go
// (kept, so a mistake can be undone by moving the file back, and so their ids are never reused:
// browsers cache a clip by its id).
export const CUSTOM_CLIPS = path.join(CUSTOM_DIR, 'clips');
export const DELETED_DIR = path.join(CUSTOM_DIR, '.deleted');
export const LIBRARY_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const CLIP_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const ANIM_ID = /^[a-z0-9][a-z0-9_-]{0,39}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

// ---- licences ---------------------------------------------------------------------------------

const LICENSES = [
  { re: /^cc0|^public domain/i, id: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { re: /^cc[- ]?by(?![- ]?(nc|nd|sa))/i, id: 'CC-BY', url: 'https://creativecommons.org/licenses/by/4.0/' },
  // "may be copied, modified, or redistributed without permission"; not for resale as data
  { re: /^cmu/i, id: 'CMU', url: 'https://mocap.cs.cmu.edu/faqs.php' },
  // The server owner's own material, for their own use: motion captured from a video they
  // supplied (tools/motion/video.mjs). Its library.json says where it came from; it is not for a
  // world that is shared, streamed or published.
  { re: /^private$/i, id: 'private', url: null },
];
const FORBIDDEN = /mixamo|adobe|actorcore|reallusion|iclone|mocap ?online|motus|unity asset store|unreal marketplace|(?<![a-z])fab\.com|rokoko|bandai|lafan|amass|bones[- ]?seed|truebones/i;

/** { ok, license, license_url } or { ok: false, reason } for a library.json. */
export function checkLibrary(meta) {
  const text = [meta?.name, meta?.author, meta?.url, meta?.source].filter(Boolean).join(' ');
  if (FORBIDDEN.test(text)) return { ok: false, reason: `"${text.match(FORBIDDEN)[0]}" clips may not be served to players as files (see docs/unlimited-assets.md); not imported` };
  const lic = LICENSES.find((l) => l.re.test(String(meta?.license ?? '').trim()));
  if (!lic) return { ok: false, reason: `licence "${meta?.license ?? ''}" is not one that allows serving clips to players (use CC0, CC-BY or CMU)` };
  return { ok: true, license: lic.id, license_url: meta.license_url ?? lic.url };
}

// ---- words --------------------------------------------------------------------------------------

/** A word reduced so that "dances", "dancing" and "dance" agree. */
export function stem(word) {
  let w = String(word).toLowerCase();
  if (w.length > 4 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 3 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 3 && /(ch|sh|x|ss)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  if (w.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(w) && !/(ll|ss|ff)$/.test(w)) w = w.slice(0, -1);
  return w;
}
export const words = (text) => String(text ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+|\d+/g) ?? [];
const STOP = new Set(['a', 'an', 'the', 'do', 'to', 'of', 'with', 'and', 'or', 'in', 'at', 'animation', 'anim', 'animations', 'clip', 'make', 'please', 'him', 'her', 'them', 'me', 'my', 'his', 'their', 'some', 'like', 'is', 'it', 'that', 'this', 'for', 'while', 'then', 'emote', 'loop', 'pose', 'motion', 'move']);

// What people ask for -> other words the libraries use for it (whole words or phrases).
const SYNONYMS = {
  dance: ['salsa', 'charleston', 'waltz', 'ballet', 'disco', 'jig', 'twist', 'moonwalk', 'boogie', 'hip hop', 'breakdance', 'cha cha', 'macarena', 'rumba', 'lambada', 'bhangra', 'swing', 'pirouette', 'arabesque', 'groove', 'shuffle', 'quasi'],
  twerk: ['hip shake', 'booty', 'shake hips'],
  wave: ['greet', 'hello', 'goodbye', 'hi', 'bye'],
  greet: ['wave', 'hello', 'handshake', 'shake hands', 'bow'],
  sit: ['seat', 'chair', 'stool', 'sit down', 'seated'],
  jump: ['hop', 'leap', 'jumping jacks', 'bound'],
  punch: ['box', 'jab', 'hook', 'uppercut', 'boxing'],
  fight: ['punch', 'kick', 'box', 'boxing', 'combat', 'martial', 'karate', 'kung fu', 'sword', 'attack', 'spar'],
  kick: ['roundhouse', 'soccer', 'kickball'],
  climb: ['ladder', 'playground', 'scale'],
  swim: ['breaststroke', 'front crawl', 'crawl stroke', 'dive', 'treading water', 'butterfly'],
  cartwheel: ['handspring', 'acrobatics', 'gymnastics'],
  flip: ['backflip', 'somersault', 'salto', 'handspring', 'acrobatics'],
  backflip: ['flip', 'somersault', 'back flip'],
  guitar: ['strum', 'instrument'],
  salute: ['military', 'attention'],
  cry: ['sob', 'weep', 'sad', 'grief', 'mourn', 'despair'],
  sad: ['cry', 'depressed', 'grief', 'slump', 'sob'],
  laugh: ['giggle', 'chuckle'],
  clap: ['applaud', 'applause', 'bravo'],
  cheer: ['celebrate', 'victory', 'hooray', 'applaud', 'clap', 'triumph'],
  celebrate: ['cheer', 'victory', 'triumph', 'hooray'],
  point: ['indicate', 'direct'],
  bow: ['curtsy', 'curtsey'],
  kneel: ['knee', 'crouch'],
  crouch: ['squat', 'duck', 'kneel', 'sneak'],
  crawl: ['creep'],
  lie: ['lay', 'lying', 'prone', 'supine', 'sleep'],
  sleep: ['lie', 'lying', 'nap', 'rest'],
  drink: ['sip', 'bottle', 'soda', 'coffee'],
  eat: ['eating', 'bite', 'food'],
  phone: ['telephone', 'call', 'cell'],
  talk: ['conversation', 'chat', 'explain', 'argue', 'speak', 'gesticulate'],
  walk: ['stroll', 'stride', 'march', 'strut', 'pace'],
  run: ['jog', 'sprint', 'dash'],
  throw: ['toss', 'pitch', 'hurl'],
  catch: ['receive'],
  golf: ['putt', 'swing'],
  basketball: ['dribble', 'layup', 'shoot'],
  soccer: ['football', 'kick ball', 'header'],
  stretch: ['yoga', 'warm up', 'limber'],
  exercise: ['workout', 'jumping jacks', 'push up', 'squat', 'sit up', 'stretch', 'aerobics'],
  pushup: ['push up', 'press up'],
  die: ['death', 'collapse', 'fall'],
  fall: ['trip', 'stumble', 'collapse', 'slip'],
  angry: ['mad', 'furious', 'rage', 'stomp'],
  think: ['ponder', 'scratch head', 'chin'],
  look: ['look around', 'search', 'peer', 'glance'],
  pick: ['pick up', 'lift', 'grab'],
  carry: ['hold', 'lift', 'heavy'],
  sneak: ['tiptoe', 'creep', 'stealth'],
  zombie: ['undead', 'monster', 'shamble'],
  drunk: ['stagger', 'tipsy', 'wobble'],
  limp: ['injured', 'hobble', 'hurt'],
  idle: ['stand', 'wait', 'breathe'],
  wait: ['idle', 'stand', 'impatient'],
  sweep: ['broom', 'mop', 'clean'],
  wash: ['clean', 'scrub', 'wipe'],
  dig: ['shovel'],
  shoot: ['gun', 'rifle', 'pistol', 'aim'],
  sword: ['slash', 'swing', 'fence', 'fencing'],
  spin: ['twirl', 'pirouette', 'turn around'],
  shrug: ['dunno'],
  nod: ['yes', 'agree'],
  pray: ['kneel', 'worship'],
  robot: ['mechanical'],
  chicken: ['animal'],
  skate: ['skateboard', 'ice'],
  balance: ['beam', 'tightrope'],
};

// Kind of a clip from the words in its name and description (first match wins).
const KINDS = [
  ['sit', /\b(sit|sits|sitting|seated|stool|chair|sit ?down|kneel(ing|s)?|lying|lie down|lay(ing)? down|sleep(ing)?)\b/],
  ['dance', /\b(danc\w*|salsa|charleston|waltz|ballet|disco|jig|moonwalk|boogie|hip ?hop|break ?dance|cha ?cha|macarena|rumba|lambada|bhangra|pirouette|arabesque|twerk|groove)\b/],
  ['combat', /\b(punch\w*|kick\w*|box(ing|es)?|fight\w*|combat|sword\w*|attack\w*|block(s|ing)?|karate|kung ?fu|martial|spar(ring)?|shoot\w*|rifle|pistol|gun|slash|hit|death|die|dying|dodge|parry|spell|cast(ing)?|aim(ing)?|reload)\b/],
  ['idle', /\b(idle|stand(s|ing)?( still)?|wait(s|ing)?|breath\w*|rest(ing)?)\b/],
  ['locomotion', /\b(walk\w*|run(s|ning)?|jog\w*|sprint\w*|march\w*|stroll\w*|strut\w*|stride\w*|sneak\w*|crawl\w*|limp\w*|stagger\w*|shuffle\w*|strafe|fwd|bwd|forward|backward|step(s|ping)?|pace|hobble|skip(s|ping)?|locomotion|swim\w*|navigate)\b/],
  ['gesture', /\b(wave|waving|point\w*|nod\w*|shrug\w*|clap\w*|salute|bow(s|ing)?|greet\w*|shake hands|handshake|gesture\w*|talk\w*|conversation|argu\w*|explain\w*|signal\w*|direct(s|ing)? traffic|laugh\w*|cry(ing)?|cheer\w*|yawn\w*|think\w*|scratch\w*|phone|interact\w*|emote)\b/],
];
export function kindOf(text) {
  const t = ` ${words(text).join(' ')} `;
  for (const [kind, re] of KINDS) if (re.test(t)) return kind;
  return 'action';
}

/** "Idle_Talking_Loop" -> "idle talking". */
export const humanize = (clip) => words(String(clip).replace(/_/g, ' ')).filter((w) => w !== 'loop').join(' ');

// ---- loading --------------------------------------------------------------------------------------

const LIB_ORDER = ['custom', 'builtin']; // then the imported libraries, in their own order of priority
let cache = null; // { stamp, libraries: Map, clips: Map(id -> entry), names: Map(normalized -> id), docs }

function stampOf() {
  let s = '';
  try {
    for (const d of fs.readdirSync(ANIMS_DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of ['index.json', 'library.json']) {
        try {
          s += `${d.name}/${f}:${fs.statSync(path.join(ANIMS_DIR, d.name, f)).mtimeMs};`;
        } catch {}
      }
      if (d.name === 'custom') s += `custom:${fs.statSync(CUSTOM_DIR).mtimeMs};`;
    }
  } catch {}
  return s;
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const norm = (text) => words(text).join(' ');

function entry(lib, clip, c) {
  const name = c.name || humanize(clip);
  const tags = (c.tags ?? []).map(String);
  const desc = c.desc ?? c.description ?? '';
  return {
    id: `${lib}/${clip}`,
    lib,
    clip,
    name,
    tags,
    desc,
    kind: c.kind ?? kindOf(`${name} ${tags.join(' ')} ${desc}`),
    duration: +(+c.duration || 0).toFixed(2),
    loop: !!c.loop,
    bytes: c.bytes ?? null,
    v: c.v ?? null,
    proc: c.proc ?? null,
    edit: c.edit ?? null, // an edit of another clip (anim-edit.js): trimmed, sped up, looped, mirrored, offsets
    saved: c.saved ?? null, // custom clips: when the file was written (ms)
    // custom clips saved by players (anim-lib.js): when, by whom (a hash of their browser id),
    // and where the motion came from (a model's clip, a library clip: who made it, its licence)
    created: typeof c.created === 'string' ? Date.parse(c.created) || null : null,
    owner: typeof c.owner === 'string' ? c.owner : null,
    source: c.source && typeof c.source === 'object' ? c.source : null,
    // searchable words, stemmed
    w: { name: words(name).map(stem), tags: tags.flatMap(words).map(stem), desc: words(desc).map(stem) },
  };
}

function load() {
  const stamp = stampOf();
  if (cache?.stamp === stamp) return cache;
  const libraries = new Map();
  const clips = new Map();
  const add = (e) => clips.set(e.id, e);

  libraries.set('builtin', { ...BUILTIN_LIBRARY, license_url: LICENSES[0].url, priority: 90, aliases: {} });
  for (const [key, def] of Object.entries(BUILTINS)) add(entry('builtin', key, { ...def, proc: checkProc(def) }));

  libraries.set('custom', { id: 'custom', name: 'Animations written for this game by its assistant', author: 'this game', license: 'CC0', license_url: LICENSES[0].url, url: null, format: 'procedural', priority: 100, aliases: {} });
  const edits = []; // edits of other clips (anim-edit.js): added once every library is loaded
  try {
    for (const f of fs.readdirSync(CUSTOM_DIR)) {
      if (!f.endsWith('.json')) continue;
      const def = readJson(path.join(CUSTOM_DIR, f));
      const clip = f.slice(0, -5);
      if (!def || !CLIP_ID.test(clip)) continue;
      let saved = null;
      try {
        saved = fs.statSync(path.join(CUSTOM_DIR, f)).mtimeMs;
      } catch {}
      if (def.base !== undefined) {
        edits.push([clip, { ...def, saved }]);
        continue;
      }
      if (def.motion !== undefined) {
        // A recorded clip saved as a player's own (anim-lib.js): its motion is custom/clips/<clip>.anim.
        if (def.motion === `clips/${clip}.anim` && fs.existsSync(path.join(CUSTOM_CLIPS, `${clip}.anim`))) add(entry('custom', clip, { ...def, saved }));
        continue;
      }
      try {
        add(entry('custom', clip, { ...def, saved, proc: checkProc(def) }));
      } catch {}
    }
  } catch {}

  let dirs = [];
  try {
    dirs = fs.readdirSync(ANIMS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && LIBRARY_ID.test(d.name) && !['custom', 'builtin', 'src'].includes(d.name)).map((d) => d.name);
  } catch {}
  for (const lib of dirs) {
    const meta = readJson(path.join(ANIMS_DIR, lib, 'library.json'));
    const index = readJson(path.join(ANIMS_DIR, lib, 'index.json'));
    if (!meta || !Array.isArray(index?.clips)) continue;
    const lic = checkLibrary(meta);
    if (!lic.ok) {
      console.warn(`[anims] library ${lib} skipped: ${lic.reason}`);
      continue;
    }
    libraries.set(lib, { id: lib, name: String(meta.name ?? lib), author: String(meta.author ?? 'unknown'), license: lic.license, license_url: lic.license_url, url: meta.url ?? null, credit: meta.credit ?? null, format: meta.format ?? null, priority: Number(meta.priority) || 50, aliases: meta.aliases ?? {} });
    for (const c of index.clips) if (CLIP_ID.test(c.clip ?? '')) add(entry(lib, c.clip, c));
  }
  // Edits play only while the clip they edit is there (a library taken away takes its edits along).
  for (const [clip, def] of edits) {
    try {
      const edit = checkEdit(def);
      const base = clips.get(edit.base);
      if (!base || base.edit) continue;
      add(entry('custom', clip, { ...def, duration: editDuration(edit, base.duration), loop: edit.loop, kind: def.kind ?? base.kind, edit }));
    } catch {}
  }

  // Friendly names -> id. Libraries by priority; inside one, explicit aliases, then clip names.
  const names = new Map();
  const order = [...libraries.values()].sort((a, b) => b.priority - a.priority);
  for (const lib of order) {
    for (const [alias, clip] of Object.entries(lib.aliases)) {
      const id = `${lib.id}/${clip}`;
      if (clips.has(id) && !names.has(norm(alias))) names.set(norm(alias), id);
    }
  }
  for (const lib of order) {
    for (const e of clips.values()) {
      if (e.lib !== lib.id) continue;
      for (const n of [norm(e.name), norm(e.clip)]) if (n && !names.has(n)) names.set(n, e.id);
    }
  }
  cache = { stamp, libraries, clips, names };
  return cache;
}

// ---- lookups --------------------------------------------------------------------------------------

export const hasAnim = (id) => typeof id === 'string' && ANIM_ID.test(id) && load().clips.has(id);

/** Clips per library: [{ id, name, license, clips }]. */
export function animCounts() {
  const { libraries, clips } = load();
  return [...libraries.values()].map((l) => ({ id: l.id, name: l.name, license: l.license, clips: [...clips.values()].filter((c) => c.lib === l.id).length }));
}

/**
 * Search by words: whole words only ("sit" does not find "position"), endings ignored, with
 * synonyms ("punch" finds boxing). Every word of the query should match; clips matching
 * fewer rank below. Returns entries, best first.
 */
export function findAnims(query, { limit = 8, kind = null } = {}) {
  const { clips, libraries, names } = load();
  const q = words(query).filter((w) => !STOP.has(w));
  if (!q.length) return [];
  const exact = names.get(norm(query)) ?? names.get(q.join(' '));
  const terms = q.map((w) => {
    const syn = (SYNONYMS[w] ?? SYNONYMS[stem(w)] ?? []).map((s) => words(s).map(stem));
    return { word: stem(w), syn };
  });
  const hasPhrase = (list, phrase) => {
    outer: for (let i = 0; i + phrase.length <= list.length; i++) {
      for (let j = 0; j < phrase.length; j++) if (list[i + j] !== phrase[j]) continue outer;
      return true;
    }
    return false;
  };
  const scored = [];
  for (const e of clips.values()) {
    if (kind && e.kind !== kind) continue;
    let matched = 0, score = 0, direct = 0;
    for (const t of terms) {
      let s = 0;
      if (e.w.name.includes(t.word)) s = 10;
      else if (e.w.tags.includes(t.word)) s = 8;
      else if (e.w.desc.includes(t.word)) s = 6;
      else if (t.syn.some((p) => hasPhrase(e.w.name, p))) s = 5;
      else if (t.syn.some((p) => hasPhrase(e.w.tags, p))) s = 4;
      else if (t.syn.some((p) => hasPhrase(e.w.desc, p))) s = 3;
      if (s) matched++;
      if (s >= 6) direct++;
      score += s;
    }
    if (!matched) continue;
    // short, focused names beat long takes that merely mention the word
    score += Math.max(0, 3 - 0.5 * Math.max(0, e.w.name.length - q.length));
    score += (libraries.get(e.lib)?.priority ?? 50) / 50;
    if (e.id === exact) score += 100;
    scored.push({ e, matched, score, direct });
  }
  scored.sort((a, b) => b.matched - a.matched || b.score - a.score || a.e.duration - b.e.duration);
  return scored.slice(0, limit).map((s) => ({ ...s.e, matched: s.matched, of: terms.length, related: s.direct < s.matched }));
}

/** The clip a name means: an id, a friendly name, or a search whose every word matched. Null if none. */
export function resolveAnim(name) {
  const { clips, names } = load();
  const text = String(name ?? '').trim().slice(0, 80);
  if (!text) return null;
  if (clips.has(text)) return clips.get(text);
  const lower = [...clips.keys()].find((id) => id.toLowerCase() === text.toLowerCase());
  if (lower) return clips.get(lower);
  if (text.includes('/')) return null; // an id that does not exist is not a search
  const direct = names.get(norm(text));
  if (direct) return clips.get(direct);
  const q = words(text).filter((w) => !STOP.has(w));
  if (!q.length || q.length > 6) return null;
  const [best] = findAnims(text, { limit: 1 });
  return best && best.matched === best.of ? clips.get(best.id) : null;
}

/**
 * Who to credit for a clip, as the credits list it (main.js): its library, or for a clip a player
 * saved from a model or a library (anim-lib.js) the work it came from. An edit credits the clip
 * it edits: that is the motion it plays.
 */
function creditOf(e) {
  const { libraries, clips } = load();
  const motion = e.edit ? clips.get(e.edit.base) : e;
  const s = motion?.source;
  if (s) return { id: motion.id, name: String(s.title ?? motion.name), author: String(s.author ?? 'unknown'), license: String(s.license ?? 'unknown'), license_url: s.license_url ?? null, url: s.url ?? null, credit: [s.credit, s.own_use ? 'Saved for the server owner\'s own use only.' : null].filter(Boolean).join(' ') || null };
  const lib = libraries.get(motion?.lib ?? e.lib);
  return lib ? { id: lib.id, name: lib.name, author: lib.author, license: lib.license, license_url: lib.license_url, url: lib.url, credit: lib.credit ?? null } : null;
}

/** What a client needs to play a clip. */
export function animMeta(e) {
  return {
    id: e.id,
    name: e.name,
    kind: e.kind,
    loop: e.loop,
    duration: e.duration,
    ...(e.proc ? { proc: e.proc } : e.edit ? { edit: e.edit } : { url: `/assets/anims/${e.lib}/clips/${e.clip}.anim${e.v ? `?v=${e.v}` : ''}`, bytes: e.bytes }),
    library: creditOf(e),
    ...(e.source ? { source: e.source } : {}),
  };
}

/** A search result as the assistant sees it. */
export const animSummary = (e) => ({ id: e.id, name: e.name, kind: e.kind, seconds: e.duration, loop: e.loop, library: e.lib, ...(e.edit ? { edit_of: e.edit.base } : {}), ...(e.lib === 'custom' && !e.proc && !e.edit ? { recorded: true } : {}), ...(e.proc?.mask === 'upper' || e.edit?.mask === 'upper' ? { upper_body: true } : {}), ...(e.desc && e.desc !== e.name ? { about: e.desc.slice(0, 120) } : {}), ...(e.of && e.matched < e.of ? { partial_match: true } : {}), ...(e.related ? { related_words_only: true } : {}) });

/** Names players can say for an emote ("do the wave"): { name: id }. Short, hand-picked or built in. */
export function emoteNames() {
  const { clips, names, libraries } = load();
  const out = {};
  for (const [name, id] of names) {
    const e = clips.get(id);
    const lib = libraries.get(e.lib);
    const aliased = Object.keys(lib.aliases).some((a) => norm(a) === name);
    if (aliased || e.lib === 'builtin' || e.lib === 'custom') out[name] = id;
  }
  return out;
}

/**
 * Quick picks (focus mode's Animation section, the player's emote picker): the basics (idle,
 * walk, wave, sit), then up to 8 dances players can name: library aliases, built-in and written
 * clips. A library imported with an alias of kind dance shows up here by itself.
 * [{ id, name, kind, seconds, loop, library, label, group: 'basic' | 'dance' }]
 */
export function animPicks() {
  const { clips } = load();
  const out = [];
  const seen = new Set();
  const add = (e, label, group) => {
    if (!e || seen.has(e.id)) return false;
    seen.add(e.id);
    out.push({ ...animSummary(e), label, group });
    return true;
  };
  for (const name of ['idle', 'walk', 'wave', 'sit']) add(resolveAnim(name), name, 'basic');
  let dances = 0;
  for (const [name, id] of Object.entries(emoteNames())) {
    if (dances < 8 && clips.get(id)?.kind === 'dance' && add(clips.get(id), name, 'dance')) dances++;
  }
  // Clips made in the animation editor (public/js/anim-editor.js, tagged "editor"), newest first.
  const made = [...clips.values()].filter((e) => e.lib === 'custom' && e.tags.includes('editor')).sort((a, b) => (b.saved ?? 0) - (a.saved ?? 0));
  for (const e of made.slice(0, 12)) add(e, e.name, 'made');
  return out;
}

/**
 * Poses saved with "Save as preset" (public/js/pose-editor.js): custom clips tagged "pose" with
 * one keyframe, as poses again (public/js/posing.js): [{ id, name, pose }].
 */
export function savedPoses() {
  const out = [];
  for (const e of load().clips.values()) {
    if (e.lib !== 'custom' || !e.tags.includes('pose') || e.proc?.keyframes?.length !== 1) continue;
    const k = e.proc.keyframes[0];
    out.push({ id: e.id, name: e.name.replace(/^pose /, ''), pose: { joints: k.pose ?? {}, ...(k.hips ? { hips: k.hips } : {}), mask: e.tags.includes('upper body') ? 'upper' : 'full', ...(e.proc.ground === false ? { ground: false } : {}) } });
  }
  return out;
}

/** The libraries, for the credits: [{ id, name, author, license, license_url, url, clips }]. */
export function animLibraries() {
  const { libraries, clips } = load();
  return [...libraries.values()].map((l) => ({ id: l.id, name: l.name, author: l.author, license: l.license, license_url: l.license_url, url: l.url, credit: l.credit ?? null, clips: [...clips.values()].filter((c) => c.lib === l.id).length }));
}

// ---- procedural clips written by the assistant ----------------------------------------------------

/** The registry has to be read again (a custom clip was saved, renamed or deleted: anim-lib.js). */
export const forgetAnims = () => void (cache = null);

/** A registry entry by id, or null. */
export const animEntry = (id) => load().clips.get(id) ?? null;

/** A library of the registry by id ({ id, name, author, license, ... }), or null. */
export const animLibrary = (id) => load().libraries.get(id) ?? null;

/** Every custom clip (the creator's own: written, made in the editor, saved, imported). */
export const customEntries = () => [...load().clips.values()].filter((e) => e.lib === 'custom');

/**
 * Whether a custom clip id may not be given to a new clip: one that was deleted keeps its id
 * (browsers cache clips by id), and so does a recorded clip's motion file.
 */
export const customIdUsed = (clip) => fs.existsSync(path.join(DELETED_DIR, `${clip}.json`)) || fs.existsSync(path.join(CUSTOM_CLIPS, `${clip}.anim`));

/**
 * Stores a procedural animation (public/js/anim-proc.js format) as "custom/<name>". A name
 * that exists with other content gets a number ("twerk-2"), so clients never play a stale
 * copy. Returns the registry entry. Throws an Error that says what is wrong with the input.
 * extra: fields kept with it (owner: who saved it, source: where it came from; anim-lib.js).
 */
export async function createAnim(raw, extra = {}) {
  const def = checkProc(raw);
  const base = words(raw?.name ?? '').join('_').slice(0, 40);
  if (!base) throw new Error('name must have letters, e.g. "twerk" or "victory dance"');
  def.name = words(raw.name).join(' ');
  if (!def.description) def.description = def.name;
  if (Array.isArray(raw.tags)) def.tags = raw.tags.filter((t) => typeof t === 'string').slice(0, 12).map((t) => t.slice(0, 24));
  def.kind = kindOf(`${def.name} ${def.description}`);
  if (extra.owner) def.owner = extra.owner;
  if (extra.source) def.source = extra.source;
  await fsp.mkdir(CUSTOM_DIR, { recursive: true });
  const text = JSON.stringify(def, null, 1);
  let clip = base;
  for (let i = 2; ; i++) {
    const file = path.join(CUSTOM_DIR, `${clip}.json`);
    let old = null;
    try {
      old = await fsp.readFile(file, 'utf8');
    } catch {}
    if ((old === null && !customIdUsed(clip)) || old === text) {
      if (old === null) await fsp.writeFile(file, text);
      break;
    }
    if (i > 200) throw new Error('too many versions of this name; pick another name');
    clip = `${base}-${i}`;
  }
  cache = null;
  return load().clips.get(`custom/${clip}`);
}

// ---- edits of clips (the animation editor, edit_animation) -----------------------------------------

/**
 * Stores an edit of a clip (public/js/anim-edit.js: a range, a speed, a loop, a mirror, a layer
 * of offsets) as "custom/<name>", next to the procedural clips. The clip it edits is never
 * changed. Names are numbered as in createAnim. Returns the registry entry; throws an Error that
 * says what is wrong with the input.
 */
export async function createEdit(raw, extra = {}) {
  const edit = checkEdit(raw);
  const base = load().clips.get(edit.base);
  if (!base) throw new Error(`there is no clip "${edit.base}" to edit`);
  if (base.edit) throw new Error(`"${edit.base}" is itself an edit: edit its base "${base.edit.base}" instead`);
  if (edit.in > base.duration - 0.05) throw new Error(`in must be before the end of the clip (${base.duration} s)`);
  const out = Math.min(edit.out ?? base.duration, base.duration);
  const seconds = (out - edit.in) / edit.speed;
  if (seconds < 0.1 || seconds > 600) throw new Error(`the edit would last ${seconds.toFixed(2)} s: make it 0.1 to 600 s`);
  const name = words(raw?.name ?? '').join(' ');
  const file = name.replace(/ /g, '_').slice(0, 40);
  if (!file) throw new Error('name must have letters, e.g. "dance arm up"');
  const description = edit.description || `${name} (an edit of ${base.name})`;
  const kind = kindOf(`${name} ${description}`);
  const def = {
    name,
    description,
    ...(edit.tags ? { tags: edit.tags } : {}),
    kind: kind === 'action' ? base.kind : kind,
    base: edit.base,
    in: edit.in,
    out: +out.toFixed(3),
    speed: edit.speed,
    loop: edit.loop,
    in_place: edit.in_place,
    mirror: edit.mirror,
    ...(edit.mask ? { mask: edit.mask } : {}),
    ...(edit.layer ? { layer: edit.layer } : {}),
    ...(extra.owner ? { owner: extra.owner } : {}),
    ...(extra.source ? { source: extra.source } : {}),
  };
  await fsp.mkdir(CUSTOM_DIR, { recursive: true });
  const text = JSON.stringify(def, null, 1);
  let clip = file;
  for (let i = 2; ; i++) {
    const path_ = path.join(CUSTOM_DIR, `${clip}.json`);
    let old = null;
    try {
      old = await fsp.readFile(path_, 'utf8');
    } catch {}
    if ((old === null && !customIdUsed(clip)) || old === text) {
      if (old === null) await fsp.writeFile(path_, text);
      break;
    }
    if (i > 200) throw new Error('too many versions of this name; pick another name');
    clip = `${file}-${i}`;
  }
  cache = null;
  return load().clips.get(`custom/${clip}`);
}

/**
 * The edit_animation tool: a new clip made from another one, which stays as it is.
 *   a recorded or generated clip   a new edit (range, speed, loop, mirror, layer of offsets)
 *   an edit (edit_of)              that edit adjusted: speed multiplies its speed, mirror swaps
 *                                  sides again, the other fields given replace its own
 *   a procedural clip              a new procedural clip: range, speed and mirror applied to
 *                                  its keyframes (its poses change with create_animation)
 * Returns the new registry entry.
 */
export async function editAnimTool(input) {
  const { clips } = load();
  const from = clips.get(input.from) ?? resolveAnim(input.from);
  if (!from) throw new Error(`no clip "${input.from}": find one with find_animations`);
  const name = input.name ?? from.name;
  if (from.proc) {
    if (input.layer) throw new Error(`${from.id} is a procedural clip: change its keyframes with create_animation (read them with find_animations show_keyframes) instead of a layer`);
    const def = retimeProc(from.proc, { in: input.in ?? 0, out: input.out ?? null, speed: input.speed ?? 1, mirror: !!input.mirror });
    if (input.loop !== undefined) def.loop = input.loop;
    if (input.mask !== undefined) def.mask = input.mask;
    return createAnim({ ...def, name, description: input.description ?? from.desc, tags: from.tags });
  }
  const prev = from.edit;
  let layer = input.layer ?? prev?.layer;
  const mirror = !!prev?.mirror !== !!input.mirror;
  if (input.mirror && !input.layer && layer) {
    // The whole result is mirrored: so are the offsets it had.
    const mv = (v) => [v[0], -v[1] || 0, -v[2] || 0];
    const side = (j) => j.replace(/([LR])$/, (s) => (s === 'L' ? 'R' : 'L'));
    layer = { ...layer, keyframes: layer.keyframes.map((k) => ({ ...k, pose: Object.fromEntries(Object.entries(k.pose ?? {}).map(([j, v]) => [side(j), mv(v)])), ...(k.hips ? { hips: [-k.hips[0] || 0, k.hips[1], k.hips[2]] } : {}) })) };
  }
  return createEdit({
    name,
    description: input.description ?? (prev ? from.desc : undefined),
    tags: prev ? from.tags : undefined,
    base: prev?.base ?? from.id,
    in: input.in ?? prev?.in ?? 0,
    out: input.out ?? prev?.out ?? null,
    speed: (prev?.speed ?? 1) * (input.speed ?? 1),
    loop: input.loop ?? prev?.loop ?? from.loop,
    in_place: input.in_place ?? prev?.in_place,
    mirror,
    mask: input.mask ?? prev?.mask,
    layer,
  });
}

// ---- find_animations (assistant tool) ---------------------------------------------------------------

/**
 * The find_animations tool: library clips for a description, best first, plus what to do when
 * nothing fits (write one with create_animation; or, where a generation provider is switched
 * on, ask it). Returns the text for the assistant.
 */
export async function findAnimationsTool({ query, kind = null, limit = 8 }) {
  const found = findAnims(query, { limit: Math.min(12, Math.max(1, limit)), kind });
  const full = found.filter((f) => f.matched === f.of && !f.related);
  // A provider that can generate right now (installed, switched on, weights downloaded).
  const gen = providers.filter((p) => p.enabled() && (p.ready?.() ?? true));
  const lines = [];
  // (hand_made: keyframes written by hand, which a dance should not be when it can be generated)
  if (found.length) lines.push(JSON.stringify(found.map((f) => ({ ...animSummary(f), ...(gen.length && f.proc ? { hand_made: true } : {}) }))));
  if (!full.length) {
    if (gen.length) {
      lines.push(
        `${found.length ? `No clip is exactly "${query}"; the ones above match part of it or related words. If none is what the speaker means, generate` : `No library clip for "${query}". Generate`} it with generate_animation (${gen.map((p) => p.label).join(', ')}: real-looking motion in about half a minute). Write keyframes with create_animation only for a simple gesture or hold, never a dance.`,
      );
    } else {
      lines.push(
        found.length
          ? `No clip is exactly "${query}"; the ones above match part of it or related words. If none is what the speaker means, write it with create_animation and say it is an approximation.`
          : `No library clip for "${query}". Write it with create_animation (a few keyframes; see the built-in examples) and tell the speaker it is an approximation.`,
      );
    }
  } else {
    lines.push('Play one with clip: "<id>" on a character or humanoid model (update_entity / create_object), e.g. clip: "' + full[0].id + '".');
    // Only hand-written keyframes match: a dance or body action looks far better generated.
    if (gen.length && full.every((f) => f.proc) && !['gesture', 'idle', 'sit'].includes(full[0].kind)) lines.push(`Those are hand-made keyframe approximations (hand_made). Unless the speaker asked for that clip, generate the motion with generate_animation instead: it looks real.`);
  }
  return lines.join('\n');
}

// ---- HTTP ------------------------------------------------------------------------------------------

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
};

/** /api/anims/resolve?name= · /api/anims/find?q=&kind=&limit= · /api/anims/names · /api/anims/picks · /api/anims/libraries · /api/anims/poses */
export function handleAnimRequest(res, url) {
  const what = url.pathname.slice('/api/anims/'.length);
  const p = url.searchParams;
  try {
    if (what === 'resolve') {
      const e = resolveAnim(p.get('name') ?? '');
      return e ? json(res, 200, animMeta(e)) : json(res, 404, { error: 'no such animation' });
    }
    if (what === 'find') return json(res, 200, findAnims((p.get('q') ?? '').slice(0, 120), { limit: Math.min(50, Math.max(1, Number(p.get('limit')) || 12)), kind: p.get('kind') || null }).map(animSummary));
    if (what === 'names') return json(res, 200, emoteNames());
    if (what === 'picks') return json(res, 200, animPicks());
    if (what === 'libraries') return json(res, 200, animLibraries());
    if (what === 'poses') return json(res, 200, savedPoses());
  } catch (err) {
    return json(res, 500, { error: String(err.message) });
  }
  return json(res, 404, { error: 'not found' });
}
