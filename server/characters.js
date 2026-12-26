// Parametric human characters on the server: validation of the `character` field of objects,
// merging of partial updates, short descriptions, and the assistant's prompt section.
// Reads the pipeline's output (data/characters/mh, see tools/characters/FORMAT.md) when it
// is there; without it, characters still validate (any modifier id is refused only once the
// list exists).

import fs from 'node:fs';
import path from 'node:path';
// The same limits the game applies (safe ranges, age rules, budgets): one module for both.
import { clampModifiers, applyBudget, modifierRange, expressionGate, matureLike, yearsOf, ADULT_AGE } from '../public/js/character-limits.js';
import { DEV_ADULT } from './adult.js';

const DIR = path.resolve('data', 'characters', 'mh');
const HEX = /^#[0-9a-fA-F]{6}$/;

let cache = null; // { mtime, mods, byId, skins, presets, proxies }

/** The character data the server knows (re-read when modifiers.json changes), or null. */
export function characterInfo() {
  let stat;
  try {
    stat = fs.statSync(path.join(DIR, 'modifiers.json'));
  } catch {
    return (cache = null);
  }
  // (expressions.json can be re-baked alone: build.mjs --expressions)
  let exMtime = 0;
  try {
    exMtime = fs.statSync(path.join(DIR, 'expressions.json')).mtimeMs;
  } catch {
    /* no expressions */
  }
  if (cache && cache.mtime === stat.mtimeMs && cache.exMtime === exMtime) return cache;
  const read = (f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    } catch {
      return null;
    }
  };
  const mods = read('modifiers.json') ?? {};
  const list = mods.modifiers ?? [];
  const ex = read('expressions.json');
  const index = read('index.json') ?? read('proxies/index.json');
  let proxies = (Array.isArray(index) ? index : index?.proxies ?? null)?.map((p) => {
    const kind = p.type ?? p.kind ?? 'clothes';
    return { name: p.name, kind, category: p.category ?? kind, slot: p.slot ?? (kind === 'clothes' ? 'accessory' : kind), gender: p.gender ?? 'u', label: p.label ?? p.name, tags: p.tags ?? [], license: p.license ?? null, author: p.author ?? null };
  });
  if (!proxies) {
    try {
      proxies = fs.readdirSync(path.join(DIR, 'proxies')).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => ({ name: f.slice(0, -5) }));
    } catch {
      proxies = [];
    }
  }
  cache = {
    mtime: stat.mtimeMs,
    exMtime,
    groups: mods.groups ?? [],
    list,
    byId: new Map(list.map((m) => [m.id, m])),
    skins: read('skins.json') ?? { tones: [], textures: [], eyes: [] },
    ethnic: mods.macro?.ethnic ?? [],
    limits: mods.limits ?? null,
    presets: { john: read('presets/john.json'), jane: read('presets/jane.json') },
    proxies,
    proxyByName: new Map(proxies.map((p) => [p.name, p])),
    ageYears: mods.macro?.ageYears ?? null,
    // Face expressions (expressions.json): presets and pose unit names, or null without them.
    expr: ex?.presets ? { presets: ex.presets, byName: new Map(ex.presets.map((p) => [p.name, p])), units: new Set((ex.poseUnits ?? []).map((u) => u.name)), minAge: ex.mature?.minAge ?? ADULT_AGE } : null,
  };
  return cache;
}

// One item per slot; a dress or suit ("full") instead of a top and a bottom.
const SINGLE = new Set(['top', 'bottom', 'full', 'shoes', 'socks', 'hat', 'glasses', 'gloves', 'mask', 'beard', 'moustache']);
const clash = (a, b) => SINGLE.has(a) && (a === b || (a === 'full' && (b === 'top' || b === 'bottom')) || (b === 'full' && (a === 'top' || a === 'bottom')));
const clothesId = (c) => (typeof c === 'string' ? c : typeof c?.id === 'string' ? c.id : null);

/** Closest known ids to a wrong one (for the error message). */
function suggest(id, ids) {
  const words = String(id).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return ids
    .map((k) => [k, words.filter((w) => k.toLowerCase().includes(w)).length])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k]) => k);
}

/** The age in years of a character spec (its Age modifier, else the preset's). */
export function specYears(spec) {
  const info = characterInfo();
  const preset = info?.presets?.[spec?.base === 'jane' ? 'jane' : 'john']?.modifiers ?? {};
  const id = info?.list.find((m) => /Age$/.test(m.id))?.id ?? 'macrodetails/Age';
  const v = spec?.modifiers?.[id] ?? preset[id] ?? 0.5;
  return yearsOf(v, info?.ageYears ?? undefined);
}

/**
 * An expression as the server keeps it: { name, intensity } (a preset) or { units, intensity },
 * or null for none / neutral. Returns { value } or { error }.
 */
export function cleanExpression(e) {
  const info = characterInfo();
  if (e === null || e === undefined || e === '' || e === 'none' || e === 'neutral' || e?.name === 'neutral') return { value: null };
  const x = info?.expr;
  const raw = typeof e === 'string' ? { name: e } : e;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'character.expression is { "name": preset, "intensity": 0..1 } or { "units": { unit: weight }, "intensity" }.' };
  const intensity = Number.isFinite(raw.intensity) ? Math.round(Math.min(1.25, Math.max(0, raw.intensity)) * 100) / 100 : undefined;
  if (typeof raw.name === 'string') {
    const name = raw.name.toLowerCase().trim();
    if (x && !x.byName.has(name)) {
      const near = suggest(name, [...x.byName.keys()].filter((n) => !x.byName.get(n).mature));
      return { error: `Unknown expression "${raw.name}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} The expressions are listed under Characters in your instructions.` };
    }
    return { value: { name, ...(intensity !== undefined ? { intensity } : {}) } };
  }
  if (raw.units && typeof raw.units === 'object') {
    const units = {};
    for (const [u, w] of Object.entries(raw.units).slice(0, 80)) {
      if (!Number.isFinite(w) || w === 0) continue;
      if (x && !x.units.has(u)) return { error: `Unknown expression unit "${u}". Use a preset name, or units from the list under Characters in your instructions.` };
      units[u] = Math.round(Math.min(1, Math.max(-1, w)) * 1000) / 1000;
    }
    return { value: Object.keys(units).length ? { units, ...(intensity !== undefined ? { intensity } : {}) } : null };
  }
  return { error: 'character.expression needs a "name" (a preset) or "units".' };
}

/**
 * Why an expression may not show on this character spec, as a sentence, or null when it may:
 * mature expressions need the world's mature content on and a character aged 18 or more.
 */
export function expressionRefusal(spec, e, { mature = false } = {}) {
  const x = characterInfo()?.expr;
  const { value, error } = cleanExpression(e);
  if (error) return error;
  if (!value || !x) return null;
  const expr = { name: value.name ?? null, units: value.name ? x.byName.get(value.name)?.units ?? {} : value.units, intensity: value.intensity ?? 1 };
  const years = specYears(spec);
  // Without WORLD_DEV_ADULT=1 (adult.js) no world has mature content on.
  const why = expressionGate(expr, { presets: x.presets, ageYears: years, mature: mature && DEV_ADULT, minAge: x.minAge });
  const what = value.name ? `"${value.name}"` : 'That face (its units match a mature expression)';
  if (why === 'mature-off' && !DEV_ADULT) return `${value.name ? what : 'That face'} is not available on this server.`;
  if (why === 'mature-off') return `${what} is a mature (sexual) expression: it is only available in worlds where the creator has switched mature content on, and only on adult characters.`;
  if (why === 'under-age') return `${what} is a mature (sexual) expression and only allowed on adult characters (${Math.max(ADULT_AGE, x.minAge)} or older); this character is about ${Math.round(years)} years old. It is refused for anyone younger, whatever the settings.`;
  return null;
}

// ---- without the adult switch (adult.js) --------------------------------------------------------

/** Whether an expression is a mature preset or its units come close to one (character-limits.js matureLike). */
export function isMatureExpression(e) {
  const x = characterInfo()?.expr;
  const { value } = cleanExpression(e);
  if (!value || !x) return false;
  return !!matureLike({ name: value.name ?? null, units: value.name ? x.byName.get(value.name)?.units ?? {} : value.units, intensity: value.intensity ?? 1 }, x.presets);
}

const CLIENT_JSON = ['expressions.json', 'LICENSE.json']; // the character files that name the mature presets
const clientJsonMemo = new Map(); // file name -> { stamp, body }

/**
 * For a server without WORLD_DEV_ADULT=1 (index.js): when an /assets/characters/mh/... URL is
 * expressions.json or LICENSE.json (the file itself is compared, however the URL spells it), that
 * file without the mature presets and without their names; else null (sent as it is).
 */
export function clientCharacterJson(pathname) {
  const parts = String(pathname).split('/').filter(Boolean);
  if (parts[0] !== 'assets' || parts[1] !== 'characters' || parts[2] !== 'mh' || parts.length < 4) return null;
  const file = path.resolve(DIR, parts.slice(3).join('/'));
  if (!file.startsWith(DIR + path.sep)) return null;
  const same = (a, b) => {
    try {
      const sa = fs.statSync(a, { bigint: true }), sb = fs.statSync(b, { bigint: true });
      if (sa.ino && sb.ino) return sa.ino === sb.ino && sa.dev === sb.dev;
      return fs.realpathSync.native(a) === fs.realpathSync.native(b);
    } catch {
      return false;
    }
  };
  const name = CLIENT_JSON.find((n) => same(file, path.join(DIR, n)));
  if (!name) return null;
  const real = path.join(DIR, name);
  const st = fs.statSync(real);
  const stamp = `${st.size}-${st.mtimeMs}`;
  const hit = clientJsonMemo.get(name);
  if (hit?.stamp === stamp) return hit.body;
  const json = JSON.parse(fs.readFileSync(real, 'utf8'));
  const presets = characterInfo()?.expr?.presets ?? json.presets ?? [];
  const mature = presets.filter((p) => p.mature);
  // "presets neutral ... ahegao" in the credits: the last everyday preset from the same source instead.
  const last = presets.filter((p) => !p.mature && p.source === mature[0]?.source).pop()?.name ?? 'neutral';
  const words = mature.length ? new RegExp(`\\b(${mature.map((p) => p.name.replace(/[^\w-]/g, '')).join('|')})\\b`, 'gi') : null;
  const scrub = (v) => (typeof v === 'string' ? (words ? v.replace(words, last) : v) : Array.isArray(v) ? v.map(scrub) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, scrub(w)])) : v);
  if (Array.isArray(json.presets)) json.presets = json.presets.filter((p) => !p.mature);
  delete json.mature;
  if (json.sources) json.sources = scrub(json.sources);
  const body = JSON.stringify(json);
  clientJsonMemo.set(name, { stamp, body });
  return body;
}

/**
 * Checks and tidies a character spec in place: known modifier ids (values clamped to their
 * range), known skin / eye / proxy names (or "#rrggbb" colors), the expression (mature ones only
 * with opts.mature, the world's setting, and on adults). opts.dropRefused: an expression that may
 * not show (kept from before, the age changed) is taken off instead of refusing the whole spec;
 * opts.notes gets a sentence about it. Returns an error text or null.
 */
export function checkCharacter(spec, opts = {}) {
  if (!spec || typeof spec !== 'object') return 'character must be an object.';
  delete spec.reset;
  if (spec.unrealistic !== true) delete spec.unrealistic;
  const info = characterInfo();
  if (spec.modifiers) {
    const out = {};
    for (const [id, v] of Object.entries(spec.modifiers)) {
      if (!Number.isFinite(v)) continue;
      const m = info?.byId.get(id);
      if (info && info.list.length && !m) {
        const near = suggest(id, [...info.byId.keys()]);
        return `Unknown character modifier "${id}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} The ids are listed under Characters in your instructions.`;
      }
      out[id] = m ? v : Math.min(1, Math.max(-1, v));
    }
    // Safe ranges and the age rules (character-limits.js); the preset supplies the age if the spec has none.
    const preset = info?.presets?.[spec.base === 'jane' ? 'jane' : 'john']?.modifiers ?? {};
    const safe = info?.list.length ? clampModifiers(info.byId, info.limits, out, { unrealistic: spec.unrealistic === true, context: preset }) : out;
    spec.modifiers = Object.fromEntries(Object.entries(safe).map(([k, v]) => [k, +v.toFixed(3)]));
  }
  if (spec.clothes !== undefined) {
    if (!Array.isArray(spec.clothes)) return 'character.clothes must be a list of clothing names or { id, color } entries.';
    // "name" or { id, color }: one entry per item, and one item per slot (the later one wins).
    const list = [];
    for (const c of spec.clothes) {
      const id = clothesId(c);
      if (!id) return 'Each clothes entry is a name or { "id": name, "color": "#rrggbb" }.';
      if (id === 'none') continue;
      const color = typeof c === 'object' && c.color !== undefined ? c.color : null;
      if (color !== null && !HEX.test(color)) return `Clothes color "${color}" must be "#rrggbb".`;
      const slot = info?.proxyByName.get(id)?.slot;
      for (let i = list.length - 1; i >= 0; i--) if (list[i].id === id || (slot && clash(slot, info.proxyByName.get(list[i].id)?.slot))) list.splice(i, 1);
      list.push({ id, color });
    }
    spec.clothes = list.map((c) => (c.color ? { id: c.id, color: c.color.toLowerCase() } : c.id));
  }
  if (spec.expression !== undefined) {
    const { value, error } = cleanExpression(spec.expression);
    if (error) return error;
    if (value) spec.expression = value;
    else delete spec.expression;
    const refused = value ? expressionRefusal(spec, value, { mature: !!opts.mature }) : null;
    if (refused) {
      if (!opts.dropRefused) return refused;
      delete spec.expression;
      opts.notes?.push(`The expression was taken off: ${refused}`);
    }
  }
  if (!info) return null;
  const ids = (list) => new Set((list ?? []).map((x) => x.id ?? x.name));
  const skinIds = new Set([...ids(info.skins.tones), ...ids(info.skins.textures), ...ids(info.skins.skins)]), eyeIds = ids(info.skins.eyes);
  if (spec.skin !== undefined && !HEX.test(spec.skin) && skinIds.size && !skinIds.has(spec.skin)) return `Unknown skin "${spec.skin}". Use one of ${[...skinIds].join(', ')} or a color "#rrggbb".`;
  if (spec.eyes !== undefined && !HEX.test(spec.eyes) && eyeIds.size && !eyeIds.has(spec.eyes)) return `Unknown eyes "${spec.eyes}". Use one of ${[...eyeIds].join(', ')} or a color "#rrggbb".`;
  const proxyNames = new Set(info.proxies.map((p) => p.name));
  if (proxyNames.size) {
    for (const k of ['hair', 'eyebrows', 'eyelashes']) {
      if (spec[k] === undefined || spec[k] === 'none') continue;
      const p = info.proxyByName.get(spec[k]);
      if (!p || p.kind !== k) {
        const near = suggest(spec[k], namesOf(info, k));
        return `Unknown ${k} "${spec[k]}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} The ${k} names are listed under Characters in your instructions; "none" for none.`;
      }
    }
    for (const c of spec.clothes ?? []) {
      const id = clothesId(c);
      const p = info.proxyByName.get(id);
      if (p?.kind === 'clothes') continue;
      const near = suggest(id, namesOf(info, 'clothes'));
      return `Unknown clothes "${id}".${p ? ` That is ${p.kind}: put it in the ${p.kind} field.` : ''}${near.length ? ` Did you mean: ${near.join(', ')}?` : ''} The wardrobe is listed under Characters in your instructions.`;
    }
  }
  return null;
}

/**
 * What the game softens when it bakes a spec: parts whose stacked modifiers are over their
 * plausibility budget, as "nose to 70%" notes (empty when nothing is). For tool results.
 */
export function softened(spec) {
  const info = characterInfo();
  if (!info?.limits?.budgets || spec?.unrealistic === true) return [];
  const preset = info.presets?.[spec?.base === 'jane' ? 'jane' : 'john']?.modifiers ?? {};
  const full = {};
  for (const m of info.list) full[m.id] = spec?.modifiers?.[m.id] ?? preset[m.id] ?? m.default ?? 0;
  const { scale } = applyBudget(info.list, info.limits, full);
  return Object.entries(scale).map(([part, k]) => `${part} to ${Math.round(k * 100)}%`);
}

function namesOf(info, kind) {
  return info.proxies.filter((p) => (p.kind ?? 'clothes') === kind || (!p.kind && kind === 'clothes')).map((p) => p.name);
}

/**
 * update_entity on a character: fields given replace the old ones, modifiers are merged key by
 * key (so "taller" only needs the height modifier). reset: true starts over from the preset.
 */
export function mergeCharacter(old, set) {
  if (!old || set?.reset) {
    const { reset, ...rest } = set ?? {};
    return rest;
  }
  return { ...old, ...set, modifiers: { ...(old.modifiers ?? {}), ...(set.modifiers ?? {}) } };
}

/** One line about a character, for tool results and the world summary. */
export function describeCharacter(spec) {
  const info = characterInfo();
  const base = spec?.base === 'jane' ? 'jane' : 'john';
  const preset = info?.presets?.[base] ?? {};
  const name = preset.name ?? (base === 'jane' ? 'Jane Doe' : 'John Doe');
  const mods = Object.entries(spec?.modifiers ?? {}).map(([k, v]) => `${k}=${v}`);
  const pick = (k) => spec?.[k] ?? preset[k];
  const look = [
    pick('skin') && `skin ${pick('skin')}`,
    pick('eyes') && `eyes ${pick('eyes')}`,
    `hair ${pick('hair') ?? 'none'}${spec?.hair_color ? ` (${spec.hair_color})` : ''}`,
    pick('eyebrows') && `eyebrows ${pick('eyebrows')}`,
    `clothes ${(pick('clothes') ?? []).map((c) => (typeof c === 'string' ? c : `${c.id} (${c.color})`)).join(', ') || 'none'}`,
    spec?.expression && (DEV_ADULT || !isMatureExpression(spec.expression)) && `expression ${spec.expression.name ?? `units ${JSON.stringify(spec.expression.units)}`}${spec.expression.intensity !== undefined ? ` at ${spec.expression.intensity}` : ''}`,
  ].filter(Boolean);
  const soft = softened(spec);
  return `character ${name} (base ${base}${spec?.unrealistic === true ? ', unrealistic' : ''}${mods.length ? `; modifiers ${mods.join(' ')}` : '; preset shape'}; ${look.join('; ')}${soft.length ? `; too many strong features at once, so the game scales them down to stay human: ${soft.join(', ')}` : ''})`;
}

// ---- the assistant's instructions ---------------------------------------------------------------

const MACRO_HINTS = [
  [/gender/i, '0 female ... 1 male'],
  [/age/i, '0.1 = 5 years, 0.1875 = 10, 0.34 = 17, 0.5 = 25 (default), 0.75 = 57, 1 = 90 years'],
  [/muscle/i, '0 soft ... 0.5 average ... 1 very muscular'],
  [/weight/i, '0 skinny ... 0.5 average ... 1 heavy'],
  [/height/i, 'short ... 0.5 average ... tall: adults from about 1.45 m (women) / 1.57 m (men) to 1.94 m / 2.08 m'],
  [/proportion/i, '0 unusual ... 1 idealized proportions'],
  [/african|asian|caucasian/i, 'ethnic mix, the three sum to 1'],
];

/** The "Characters" section of the system prompt, with the modifier ids from modifiers.json. */
export function characterPrompt() {
  const info = characterInfo();
  const lines = [];
  if (info?.list.length) {
    const groups = new Map(info.groups.map((g) => [g.id, g]));
    const title = (gid) => {
      const g = groups.get(gid);
      if (!g) return gid;
      const p = g.parent && groups.get(g.parent);
      return p ? `${p.label ?? p.id} / ${g.label ?? g.id}` : g.label ?? g.id;
    };
    const byGroup = new Map();
    for (const m of info.list) {
      if (!byGroup.has(m.group)) byGroup.set(m.group, []);
      byGroup.get(m.group).push(m);
    }
    lines.push('Modifier ids by group (value range in brackets; the others are -1..1 with 0 = average: in "x-decr|incr" or "x-down|up" a negative value means the first word, a positive one the second). l-/r- ids come in left/right pairs: change both for a symmetric request ("bigger ears" = l-ear-scale and r-ear-scale). The ranges are the human ones: values outside are clamped, and the end of a range is already an extreme feature.');
    for (const [gid, list] of byGroup) {
      const items = list.map((m) => {
        const [lo, hi] = modifierRange(m);
        const hint = m.macro ? MACRO_HINTS.find(([re]) => re.test(m.id))?.[1] : null;
        const range = lo === -1 && hi === 1 ? '' : ` [${lo}..${hi}${hint ? `: ${hint}` : ''}]`;
        return `${m.id}${m.label && !m.id.toLowerCase().includes(m.label.toLowerCase()) ? ` (${m.label})` : ''}${range}`;
      });
      lines.push(`- ${title(gid)}: ${items.join(', ')}`);
    }
    const names = (list) => (list ?? []).map((x) => x.id ?? x.name).join(', ');
    const S = info.skins;
    const skins = [...(S.skins ?? []), ...(S.textures ?? []), ...(S.tones ?? [])];
    const tones = skins.filter((x) => !x.texture);
    const photo = [...new Set(skins.filter((x) => x.texture && x.ethnicity).map((x) => x.ethnicity))].map((e) => (skins.find((x) => x.texture && x.ethnicity === e && x.age === 'young') ?? skins.find((x) => x.ethnicity === e)).id);
    if (skins.length) lines.push(`Skin: a tone, light to dark: ${names(tones)} (or any "#rrggbb"); or a photo skin: ${photo.join(', ')} (the game uses the variant for the body's gender and age by itself). Eyes: ${names(S.eyes) || '"#rrggbb"'}.`);
    // The wardrobe by category. Names say what the thing is; (f) / (m) = cut for women / men.
    const cats = new Map();
    for (const p of info.proxies) {
      const k = p.kind === 'clothes' ? p.category : p.kind;
      if (!cats.has(k)) cats.set(k, []);
      cats.get(k).push(`${p.name}${p.kind === 'clothes' && p.gender !== 'u' && !new RegExp(p.gender === 'f' ? 'female|heroine|ladies' : '(^|_)male|hero(_|$)').test(p.name) ? ` (${p.gender})` : ''}`);
    }
    const order = ['tops', 'bottoms', 'dresses', 'outfits', 'costumes', 'shoes', 'hats', 'glasses', 'accessories', 'beards'];
    lines.push(`Wardrobe (${info.proxies.filter((p) => p.kind === 'clothes').length} items for the clothes list, by category):`);
    for (const k of [...order.filter((c) => cats.has(c)), ...[...cats.keys()].filter((c) => !order.includes(c) && !['hair', 'eyebrows', 'eyelashes'].includes(c))]) lines.push(`- ${k}: ${cats.get(k).join(', ')}`);
    for (const k of ['hair', 'eyebrows', 'eyelashes']) if (cats.has(k)) lines.push(`${k[0].toUpperCase() + k.slice(1)} (the ${k} field): ${cats.get(k).join(', ')}.`);
    if (info.expr) {
      const x = info.expr;
      const basic = x.presets.filter((p) => p.group === 'basic');
      const mh = x.presets.filter((p) => p.group === 'makehuman');
      lines.push(`Expressions (the expression field): ${basic.map((p) => `${p.name}${p.tags?.length ? ` (${p.tags.slice(0, 3).join(', ')})` : ''}`).join(', ')}; MakeHuman's own: ${mh.map((p) => p.name).join(', ')}. Pose units for { "units": {...} } (0..1 each): ${[...x.units].join(', ')}.`);
    }
    const preset = (b) => info.presets[b] && `${info.presets[b].name}: ${JSON.stringify({ ...info.presets[b], name: undefined })}`;
    lines.push(`Presets (what an unchanged character has): ${[preset('john'), preset('jane')].filter(Boolean).join('; ')}`);
  } else {
    lines.push('(The character data is not built yet on this server: create characters with base and look fields; modifiers are checked once the data exists.)');
  }
  return lines.join('\n');
}
