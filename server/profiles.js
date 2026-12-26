// Asset profiles: what the first client to load a model measured about it (public/js/profile.js):
// which clips walk, run or idle and how fast, which way the model faces, its size and weight.
// Stored in data/profiles.json, shared by every session, and used to describe assets to the
// assistant truthfully (create_object, find_assets).
//
// Profiles come from browsers, so they are checked strictly: a known asset id that is cached on
// this server, bounded sizes and numbers, clip names that really are in the model file, and
// issue phrases from a fixed list. The first valid profile of an asset (per profile version)
// wins; later ones are ignored.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isCached, modelClipNames } from './assets.js';
import { ASSET_RE as ASSET } from './packs.js';

export const PROFILE_VERSION = 2; // public/js/profile.js PROFILE_VERSION
const FILE = path.resolve('data', 'profiles.json');
const MAX_BYTES = 32_000;
const MAX_CLIPS = 200;
const MAX_STORED = 20_000;
const GLOBAL_PER_MINUTE = 240;

const ROLES = new Set(['idle', 'walk', 'run', 'other']);
const NOTES = new Set(['pose', 'turn', 'low', 'oneshot', 'strafe', 'back', 'ambient', 'take']);
const SIGNALS = new Set(['stance', 'root', 'rig', 'head', 'shape']);
const LIBRARY = new Set(['idle', 'walk', 'run']);
const ISSUES = new Set([
  'no skeleton', 'no clips', 'no walk or run', 'only a run cycle', 'only a walk cycle', 'no idle', 'one long take',
  'faces sideways (fixed)', 'faces backwards (fixed)', 'faces askew (fixed)', 'facing unsure', 'huge texture',
]);
const HEAVY = /^heavy mesh \(\d{1,6}k triangles\)$/;

let profiles = load();
let saveTimer = null;
const waiting = new Map(); // asset -> [resolve]
let recent = []; // submission times (global rate limit)

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(profiles));
      await fsp.rename(tmp, FILE);
    } catch (err) {
      console.error('[profiles] save failed', err.message);
    }
  }, 1000);
}

// The rig mapping (public/js/anim-core.js mapRig) learnt Character Creator rigs ("CC_Base_L_Thigh"...)
// on 2026-12-17: rigged models measured "not humanoid" before that count as unmeasured, so the next
// client to load one measures it again (once; the new profile carries rigmap).
const RIG_MAP = 2;

/** The stored profile of an asset, or null. */
export function getProfile(asset) {
  const p = typeof asset === 'string' ? profiles[asset] : null;
  if (!p || p.v !== PROFILE_VERSION) return null;
  if (p.rigged && !p.humanoid && (p.rigmap ?? 1) < RIG_MAP) return null;
  return p;
}

/** Assets among `assets` that have a current profile (the client skips measuring-and-sending those). */
export function profiledAmong(assets) {
  return [...new Set(assets)].filter((a) => getProfile(a));
}

/** Resolves to the asset's profile once one arrives (or null after `ms`). */
export function waitForProfile(asset, ms) {
  const have = getProfile(asset);
  if (have) return Promise.resolve(have);
  return new Promise((resolve) => {
    const list = waiting.get(asset) ?? [];
    waiting.set(asset, list);
    const done = (p) => {
      clearTimeout(timer);
      resolve(p);
    };
    const timer = setTimeout(() => {
      const l = waiting.get(asset);
      if (l) l.splice(l.indexOf(done), 1);
      resolve(null);
    }, ms);
    list.push(done);
  });
}

/**
 * A profile sent by a client ({t:'profile', asset, profile}). Resolves to { ok, reason }.
 * Per-player rate limits are applied by the session; this adds a global one.
 */
export async function submitProfile(asset, raw) {
  const now = Date.now();
  recent = recent.filter((t) => now - t < 60_000);
  if (recent.length >= GLOBAL_PER_MINUTE) return { ok: false, reason: 'busy' };
  recent.push(now);
  if (typeof asset !== 'string' || !ASSET.test(asset)) return { ok: false, reason: 'bad asset id' };
  if (getProfile(asset)) return { ok: false, reason: 'already known' };
  if (Object.keys(profiles).length >= MAX_STORED) return { ok: false, reason: 'store full' };
  if (!isCached(asset)) return { ok: false, reason: 'asset not cached here' };
  let clean;
  try {
    const names = await modelClipNames(asset);
    clean = validate(raw, new Set(names));
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err).slice(0, 120) };
  }
  if (getProfile(asset)) return { ok: false, reason: 'already known' }; // arrived meanwhile
  profiles[asset] = { ...clean, at: now, rigmap: RIG_MAP };
  scheduleSave();
  for (const resolve of waiting.get(asset) ?? []) resolve(profiles[asset]);
  waiting.delete(asset);
  return { ok: true };
}

/** A clean copy of a client profile, or throws. Unknown fields are dropped. */
export function validate(raw, fileClips) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  if (JSON.stringify(raw).length > MAX_BYTES) throw new Error('too large');
  const fail = (what) => {
    throw new Error(`bad ${what}`);
  };
  const num = (v, lo, hi, what, digits = 2) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 10 ** digits) / 10 ** digits : fail(what));
  const int = (v, lo, hi, what) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fail(what));
  const bool = (v, what) => (typeof v === 'boolean' ? v : fail(what));
  const obj = (v, what) => (v && typeof v === 'object' && !Array.isArray(v) ? v : fail(what));
  const arr = (v, max, what) => (Array.isArray(v) && v.length <= max ? v : fail(what));

  if (raw.v !== PROFILE_VERSION) fail('version');
  const size = obj(raw.size, 'size');
  const clips = arr(raw.clips, MAX_CLIPS, 'clips').map((c) => {
    obj(c, 'clip');
    if (typeof c.name !== 'string' || c.name.length > 160 || !fileClips.has(c.name)) fail('clip name');
    const out = {
      name: c.name,
      role: ROLES.has(c.role) ? c.role : fail('clip role'),
      speed: c.speed === null ? null : num(c.speed, 0, 40, 'clip speed'),
      duration: num(c.duration, 0, 36_000, 'clip duration'),
      loop: bool(c.loop, 'clip loop'),
    };
    if ((out.role === 'walk' || out.role === 'run') !== (out.speed !== null)) fail('clip speed');
    if (c.note !== undefined) out.note = NOTES.has(c.note) ? c.note : fail('clip note');
    return out;
  });
  const best = obj(raw.best, 'best');
  const pick = (role, test) => {
    const n = best[role];
    if (n === null || n === undefined) return null;
    const c = clips.find((x) => x.name === n);
    return c && test(c) ? n : fail(`best ${role}`);
  };
  const tex = obj(raw.textures, 'textures');
  const library = arr(raw.library ?? [], 3, 'library').map((r) => (LIBRARY.has(r) ? r : fail('library')));
  const issues = arr(raw.issues, 12, 'issues').map((i) => (typeof i === 'string' && (ISSUES.has(i) || HEAVY.test(i)) ? i : fail('issue')));
  return {
    v: PROFILE_VERSION,
    height: num(raw.height, 0.005, 2000, 'height'),
    size: { h: num(size.h, 0, 10_000, 'size'), w: num(size.w, 0, 10_000, 'size'), d: num(size.d, 0, 10_000, 'size') },
    rigged: bool(raw.rigged, 'rigged'),
    humanoid: bool(raw.humanoid, 'humanoid'),
    forward: num(raw.forward, -180, 180, 'forward', 0),
    forward_guess: num(raw.forward_guess ?? raw.forward, -180, 180, 'forward', 0),
    forward_confidence: num(raw.forward_confidence, 0, 1, 'confidence'),
    signals: arr(raw.signals ?? [], 8, 'signals').map((s) => ({ s: SIGNALS.has(s?.s) ? s.s : fail('signal'), a: num(s.a, -180, 180, 'signal', 0), w: num(s.w, 0, 2, 'signal') })),
    clips,
    best: {
      idle: pick('idle', (c) => c.role === 'idle'),
      walk: pick('walk', (c) => c.role === 'walk'),
      run: pick('run', (c) => c.role === 'run'),
      ambient: pick('ambient', (c) => c.note === 'ambient'),
    },
    library: [...new Set(library)],
    tris: int(raw.tris, 0, 1e8, 'tris'),
    textures: { count: int(tex.count, 0, 10_000, 'textures'), max_px: int(tex.max_px, 0, 65_536, 'textures'), shrunk: int(tex.shrunk, 0, 10_000, 'textures'), mb: int(tex.mb, 0, 1e6, 'textures') },
    issues: [...new Set(issues)],
  };
}

// ---- describing ------------------------------------------------------------------------------

const ms = (v) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
const list = (names, max = 10) => (names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', '));

/** What the profile says the model can do: { moves, stands, other, speeds }. */
function abilities(p, height) {
  const k = height && p.height ? height / p.height : 1; // speeds scale with the size it is placed at
  const best = (role) => p.clips.find((c) => c.name === p.best?.[role]) ?? null;
  const lib = p.library ?? [];
  const moves = [];
  const speeds = [];
  for (const role of ['walk', 'run']) {
    const c = best(role);
    const more = p.clips.filter((x) => x.role === role).length - 1;
    if (c) {
      const all = p.clips.filter((x) => x.role === role).map((x) => x.speed * k);
      const lo = Math.min(...all), hi = Math.max(...all);
      moves.push(more > 0 && hi > lo * 1.1 ? `${role} ${ms(lo)}-${ms(hi)} m/s (${more + 1} clips)` : `${role} ${ms(c.speed * k)} m/s`);
      speeds.push(...all);
    } else if (lib.includes(role)) moves.push(`${role} (shared library)`);
  }
  const ambient = best('ambient');
  let stands, standsShort;
  if (best('idle')) (stands = `its own idle (${best('idle').name})`), (standsShort = 'own idle');
  else if (lib.includes('idle')) (stands = "the shared library's idle"), (standsShort = 'library idle');
  else if (best('walk') || best('run')) (stands = 'a held pose (a still frame of its walk; it has no idle)'), (standsShort = 'a held pose');
  else if (ambient) (stands = `its looping animation (${ambient.name})`), (standsShort = 'its loop');
  else (stands = 'its rest pose (no idle animation)'), (standsShort = 'rest pose');
  const other = p.clips.filter((c) => c.role === 'other' && c.name !== ambient?.name && c.note !== 'pose').map((c) => c.name);
  return { moves, stands, standsShort, other, speeds, ambient };
}

/**
 * create_object's description of a placed asset, from its profile. `opts`: height (m) it is
 * placed at, behavior (the entity's), clip (an explicit clip it was given), alive (it is a
 * creature by name or tags).
 */
export function describeProfile(p, { height = null, behavior = null, clip = null, alive = false } = {}) {
  const out = [];
  const { moves, stands, other, speeds, ambient } = abilities(p, height);
  const named = [...p.clips.filter((c) => c.role !== 'other').map((c) => `${c.name} = ${c.role}`), ...p.clips.filter((c) => c.role === 'other').map((c) => c.name)];
  if (!p.clips.length && !(p.library ?? []).length) {
    out.push(p.rigged ? 'Rigged, but it has no animations.' : 'This model has no animations (static).');
    if (!p.rigged && (alive || behavior)) out.push('It has no skeleton, so it cannot animate: with a behavior it glides.');
  } else {
    if (p.clips.length) out.push(`Animations (measured): ${list(named, 12)}.`);
    if (moves.length) out.push(`Moves: ${moves.join(', ')}; stands with ${stands}.`);
    else if (ambient) out.push(`It cannot walk or run; its animation ${ambient.name} loops all the time (also while a behavior moves it).`);
    else out.push(`It cannot walk or run (no locomotion animation): with a behavior it would slide. Stands with ${stands}.${alive ? ' For an animal that should move, find_assets again with animated: true.' : ''}`);
    if (other.length) out.push(`Other animations play only when set as clip: ${list(other, 8)}.`);
    if (moves.length) out.push('Give it a behavior to make it move: walk, run and idle are picked automatically, so do not set clip for that.');
    const v = behavior?.speed;
    if (v && speeds.length && behavior.type !== 'none') {
      const lo = Math.min(...speeds), hi = Math.max(...speeds);
      if (v > hi * 2.2 || v < lo / 2.2) out.push(`Its gaits suit about ${ms(lo)}${hi > lo * 1.1 ? `-${ms(hi)}` : ''} m/s; at ${v} m/s its feet cannot keep up.`);
    }
    if (clip && p.clips.some((c) => c.name === clip && (c.role === 'walk' || c.role === 'run'))) out.push(`(${clip} is used as its ${p.clips.find((c) => c.name === clip).role}; it still stands still when it stops.)`);
  }
  if (p.forward) out.push(`Facing auto-corrected (it faced ${Math.abs(p.forward) === 180 ? 'backwards' : Math.abs(p.forward) === 90 ? 'sideways' : 'askew'}); facing_offset is not needed.`);
  if (p.issues.includes('huge texture')) out.push('Note: very large textures (shrunk on load).');
  const heavy = p.issues.find((i) => i.startsWith('heavy mesh'));
  if (heavy) out.push(`Note: ${heavy}; avoid many copies.`);
  if (p.issues.includes('one long take')) out.push('Its only animation is one long take of several actions.');
  return out.join(' ');
}

/** A short capability line for find_assets results. */
export function summarizeProfile(p) {
  const { moves, standsShort } = abilities(p, null);
  const bits = [];
  if (moves.length) bits.push(moves.map((m) => m.replace(/ \(\d+ clips\)/, '')).join(', '));
  else if (p.clips.length || p.rigged) bits.push(p.best?.ambient ? `loops ${p.best.ambient}, cannot walk` : 'cannot walk');
  else bits.push('static');
  if (moves.length) bits.push(`stands with ${standsShort}`);
  if (moves.length) bits.push(`at ${p.height} m tall`);
  if (p.forward) bits.push('facing auto-fixed');
  for (const i of p.issues) if (i === 'huge texture' || i.startsWith('heavy mesh')) bits.push(i);
  return `measured: ${bits.join('; ')}`;
}

/**
 * Ranking tier for search results: 3 well profiled (moves and stands, or a clean static model),
 * 2 not profiled yet, 1 profiled with problems (cannot move when animation was asked for,
 * heavy or huge textures).
 */
export function profileTier(p, { animated = false } = {}) {
  if (!p) return 2;
  const heavy = p.issues.some((i) => i === 'huge texture' || i.startsWith('heavy mesh'));
  const moves = p.clips.some((c) => c.role === 'walk' || c.role === 'run') || (p.library ?? []).some((r) => r === 'walk' || r === 'run');
  if (animated && !moves) return 1;
  if (heavy) return 1;
  return 3;
}

// ---- size sanity -----------------------------------------------------------------------------

// Plausible real heights (m) of common kinds of things, for warnings only.
const KINDS = [
  [/\b(trees?|oaks?|pines?|birch(es)?|maples?|palms?|spruces?|firs?|willows?)\b/i, 'a tree', 2, 45],
  [/\b(bush(es)?|shrubs?|hedges?)\b/i, 'a bush', 0.3, 5],
  [/\b(grass|flowers?|tulips?|ferns?)\b/i, 'a small plant', 0.03, 2],
  [/\b(cars?|sedans?|taxis?|hatchbacks?|coupes?|suvs?)\b/i, 'a car', 1, 2.4],
  [/\b(trucks?|bus|buses|vans?|lorr(y|ies))\b/i, 'a truck, bus or van', 1.8, 4.6],
  [/\b(person|people|man|men|woman|women|human|pedestrians?|girl|boy|soldiers?)\b/i, 'a person', 0.9, 2.3],
  [/\b(dogs?|pupp(y|ies)|wol(f|ves)|fox(es)?|cats?)\b/i, 'a dog-sized animal', 0.15, 1.2],
  [/\b(horses?|donkeys?|deer|does?|elks?|cows?|moose)\b/i, 'a large animal', 0.8, 2.8],
  [/\b(bench(es)?)\b/i, 'a bench', 0.35, 1.3],
  [/\b(chairs?|stools?)\b/i, 'a chair', 0.4, 1.4],
  [/\b(tables?|desks?)\b/i, 'a table', 0.4, 1.3],
  [/\b(lamp ?posts?|street ?lights?|street ?lamps?)\b/i, 'a street lamp', 2.5, 14],
  [/\b(houses?|cottages?|cabins?)\b/i, 'a house', 2.5, 25],
  [/\b(birds?|eagles?|ducks?|pigeons?|crows?|gulls?|seagulls?)\b/i, 'a bird', 0.08, 1.5],
  [/\b(fish|koi|trout|salmon)\b/i, 'a fish', 0.03, 2.5],
];

/** A warning when `height` is implausible for what the texts say it is, else null. */
export function sizeWarning(texts, height) {
  if (!(height > 0)) return null;
  for (const text of texts) {
    if (!text) continue;
    const kind = KINDS.find(([re]) => re.test(text));
    if (!kind) continue;
    const [, what, lo, hi] = kind;
    if (height < lo / 1.5 || height > hi * 1.5) return `Check the size: ${height} m is ${height < lo ? 'very small' : 'very big'} for ${what} (usually ${lo}-${hi} m).`;
    return null;
  }
  return null;
}

/** Creature-like words (an asset with no skeleton is then worth a warning). */
export const ALIVE = /\b(animal|creature|monster|dogs?|cats?|horses?|deer|elks?|wol(f|ves)|fox|birds?|fish|person|people|man|woman|human|character|pedestrian|alien|zombie|robot|dragon|dinosaur)\b/i;
