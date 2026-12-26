// Parametric human characters: MakeHuman's CC0 body, shaped by sliders ("modifiers").
// Data comes from tools/characters/build.mjs (contract: tools/characters/FORMAT.md), served at
// /assets/characters/mh/.
//
//   const inst = await instantiateCharacter({ base: 'jane', modifiers: { ... }, hair: '...' });
//   scene.add(inst.root);       // feet on y = 0, like instantiateModel()
//   inst.apply(newSpec);        // re-shape in place (slider drags): a few milliseconds
//
// How a shape is made (all on the CPU, no morph targets, so drawing costs nothing extra):
//  1. Modifiers -> target weights (modifiers.json): a regular modifier weights its "neg" target
//     by max(0, -v) and its "pos" one by max(0, v); macro modifiers (gender, age, muscle,
//     weight, height, proportions, ethnic mix, breast) set "factors" (piecewise-linear in the
//     value) and each combination target weighs the product of its factors, as in MakeHuman.
//  2. Body vertices = base + sum(weight * sparse delta). Normals are recomputed with the
//     vertices split along UV seams welded, so seams don't show.
//  3. Skeleton refit: joint = base + sum(weight * joint delta) (joints.json). Bones keep their
//     rest rotations; their rest positions move and the bone inverses are recomputed against
//     the body, so the mesh rests exactly as baked and animations bend it at the new joints.
//  4. Fitted meshes (clothes, hair, brows, lashes, and the eyes, teeth and tongue in body.glb)
//     are refit from their references: each vertex is a weighted point of a body triangle plus
//     an offset scaled with the body's size. Clothes hide the body faces under them, and the
//     parts of lower layers they cover (trousers under a shirt, hair under a hat).
//
// People stay human: character-limits.js clamps every modifier to its safe range, the main
// sliders to what the age allows, and scales down stacked face or body modifiers (a spec with
// unrealistic: true opts out).
//  5. Animations: anims.js retargets the shared library clips onto this skeleton. After a
//     change of shape they are retargeted again (debounced) and written into the same clip
//     objects, so playing actions carry on without a hitch and stride matching re-measures.
//  6. Face expressions (expressions.json / .bin: MakeHuman's face pose units baked into vertex
//     deltas): a change of expression is composed on the CPU into one of two per-vertex slots
//     (A / B, with normal deltas) of the body and of every fitted mesh the face moves (eyes,
//     teeth, tongue, brows, lashes, beards); the GPU adds them before skinning, so the face
//     follows the head's animation, and crossfades by two uniform weights. Blinks and the eyes'
//     "look at" are four more shared streams (base-mesh deltas scaled to the face). Mature
//     expressions are gated by age and the world's setting (character-limits.js expressionGate).

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { inPlace } from './assets.js';
import { libraryClips, registryClip } from './anims.js';
import { forgetStride, naturalSpeed } from './stride.js';
import { clampModifiers, applyBudget, modifierRange, isUnrealistic, expressionGate, ADULT_AGE } from './character-limits.js';
import { hooks } from './interact-api.js';
import { GPU } from './gpu.js';
import { skin, ANISOTROPY } from './realism.js';
import { softAttach, softInvalidate, softDispose } from './soft.js';
import { crotchBody, crotchSkin, crotchFit, crotchHelpers } from './skin-fix.js';
import { clothCover } from './skin-fix-cover.js';

// Face expressions draw through a vertex hook in both renderers (see "face expressions").
const NODES = GPU.on ? await import('three/webgpu') : null;
const TSL = GPU.on ? await import('three/tsl') : null;

/** Where the character data is served (a test page may point it elsewhere before loading). */
export const characterBase = () => globalThis.__CHAR_BASE ?? '/assets/characters/mh/';

/** Library clips every character gets (anims.js LIBRARY.clips names). */
export const CHARACTER_CLIPS = ['idle', 'walk', 'run', 'talk', 'sit'];

const CLIP_DELAY = 250; // ms after the last change of shape before the clips are retargeted
const LOCAL_HOLD = 1200; // ms a local (slider) edit wins over echoes of earlier edits
const HEX = /^#[0-9a-f]{6}$/i;
const loader = new GLTFLoader();

// ---- shared data ------------------------------------------------------------------------------

let dataPromise = null;

/** Everything shared by all characters (loaded once): body, targets, joints, modifiers, skins, presets. */
export function characterData() {
  dataPromise ??= loadData();
  dataPromise.catch(() => (dataPromise = null));
  return dataPromise;
}

async function fetchJson(url, optional = false) {
  const r = await fetch(url).catch((err) => {
    if (optional) return null;
    throw err;
  });
  if (!r?.ok) {
    if (optional) return null;
    throw new Error(`${url}: ${r?.status}`);
  }
  return r.json();
}

async function fetchBin(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.arrayBuffer();
}

/** Sparse targets of one targets.json + .bin into `into`: name -> { idx, d (int16), scale }. */
function readTargets(tj, bin, into) {
  for (const [name, t] of Object.entries(tj.targets ?? {})) {
    const { offset, count, scale } = t;
    const idx = offset % 4 === 0 ? new Uint32Array(bin, offset, count) : new Uint32Array(bin.slice(offset, offset + count * 4));
    const dOff = offset + count * 4;
    const d = dOff % 2 === 0 ? new Int16Array(bin, dOff, count * 3) : new Int16Array(bin.slice(dOff, dOff + count * 6));
    into.set(name, { idx, d, scale });
  }
}

async function loadData() {
  const base = characterBase();
  const index = await fetchJson(base + 'index.json', true);
  const file = (k, d) => base + (index?.[k] ?? d);
  const targetsFile = index?.targets ?? 'targets.json';
  const presetFiles = index?.presets ?? ['presets/john.json', 'presets/jane.json'];
  const [gltf, tj, bin, joints, modifiers, skins, presetList, oldIndex] = await Promise.all([
    loader.loadAsync(file('body', 'body.glb')),
    fetchJson(base + targetsFile),
    fetchBin(base + targetsFile.replace(/\.json$/, '.bin')),
    fetchJson(file('joints', 'joints.json')),
    fetchJson(file('modifiers', 'modifiers.json')),
    fetchJson(file('skins', 'skins.json'), true),
    Promise.all(presetFiles.map((p) => fetchJson(base + p, true))),
    index ? null : fetchJson(base + 'proxies/index.json', true),
  ]);
  // Fitting references of the eyes, teeth and tongue inside body.glb; the face expressions.
  const parts = index?.bodyParts ?? [];
  const exprFile = index?.expressions ?? null;
  const [partJson, exprJson, exprBin] = await Promise.all([
    Promise.all(parts.map((p) => fetchJson(base + p.json, true))),
    exprFile ? fetchJson(base + exprFile, true) : null,
    exprFile ? fetchBin(base + exprFile.replace(/\.json$/, '.bin')).catch(() => null) : null,
  ]);

  const targets = new Map();
  readTargets(tj, bin, targets);

  // The body: the skinned mesh whose vertex count the targets were made for.
  const meshes = [];
  gltf.scene.traverse((o) => o.isSkinnedMesh && meshes.push(o));
  for (const m of meshes) deinterleave(m.geometry);
  const body = meshes.find((m) => m.geometry.attributes.position.count === tj.vertexCount) ?? meshes.find((m) => /body/i.test(m.name)) ?? meshes[0];
  if (!body) throw new Error('body.glb has no skinned mesh');
  if (body.geometry.attributes.position.count !== tj.vertexCount) console.warn('[character] body vertex count', body.geometry.attributes.position.count, '!= targets', tj.vertexCount);
  const basePos = Float32Array.from(body.geometry.attributes.position.array);
  // Helper bones that fold the crotch in with the thighs in deep hip flexion (skin-fix.js):
  // each Character appends them (from index crotch.index) and fits their weights to its shape.
  const crotch = crotchBody(body);

  const presets = {};
  presetFiles.forEach((f, i) => presetList[i] && (presets[f.replace(/^.*\//, '').replace(/\.json$/, '')] = presetList[i]));
  presets.john ??= { name: 'John Doe', modifiers: {} };
  presets.jane ??= { name: 'Jane Doe', modifiers: {} };

  const proxies = (index?.proxies ?? oldIndex?.proxies ?? []).map((p) => {
    const kind = p.kind ?? p.type ?? 'clothes';
    return { ...p, kind, category: p.category ?? kind, slot: p.slot ?? (kind === 'clothes' ? 'accessory' : kind), label: p.label ?? proxyLabel(p.name) };
  });
  const weld = weldMap(basePos);
  const triangles = body.geometry.index ? body.geometry.index.array : null;
  return {
    gltf,
    bodyIndex: meshes.indexOf(body),
    basePos,
    weld,
    triangles,
    // Face expressions (expressions.json + .bin), or null without them: see "face expressions" below.
    expr: prepareExpressions(exprJson, exprBin, { basePos, weld, triangles, hidden: tj.hidden ?? null, helpers: tj.helpers ?? {} }),
    hidden: tj.hidden ?? null, // [from, to): helper vertices (no faces), not part of the visible body
    targets,
    youngFile: index?.youngTargets ?? null,
    young: null, // Promise once the child / baby targets are loading
    joints,
    modifiers: prepareModifiers(modifiers),
    skins: normalizeSkins(skins),
    presets,
    proxies,
    proxyByName: new Map(proxies.map((p) => [p.name, p])),
    partRefs: new Map(parts.map((p, i) => [p.name, partJson[i]]).filter(([, j]) => j)),
    crotch,
  };
}

/**
 * skins.json as { list: [{ id, label, texture?, color?, swatch, gender?, age?, ethnicity? }],
 * eyes: [{ id, label, texture, swatch }], default }: photo skins (texture) and flat tones (color).
 */
function normalizeSkins(sk) {
  const list = [...(sk?.skins ?? []), ...(sk?.textures ?? []), ...(sk?.tones ?? [])].map((s) => ({ ...s, swatch: s.swatch ?? s.tone ?? s.color ?? '#c8a088' }));
  const eyes = (sk?.eyes ?? []).map((e) => ({ ...e, swatch: e.swatch ?? e.color ?? '#5a3a22' }));
  return { list, eyes, default: sk?.default ?? null };
}

/** "male_casualsuit06" -> "Casual suit 6", "eyebrow001" -> "Eyebrow 1". */
function proxyLabel(name) {
  const s = String(name).replace(/^(male|female)_/, '').replace(/suit/, ' suit').replace(/([a-z])0*(\d+)$/i, '$1 $2').replace(/[_-]+/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Plain (non-interleaved) attributes and index: the arrays are read and rewritten directly here,
 * and an interleaved attribute's .array is the whole shared buffer.
 */
function deinterleave(geo) {
  for (const [name, a] of Object.entries(geo.attributes)) {
    if (!a.isInterleavedBufferAttribute) continue;
    const src = a.data.array, stride = a.data.stride, n = a.count, k = a.itemSize;
    const out = new src.constructor(n * k);
    for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) out[i * k + c] = src[i * stride + a.offset + c];
    geo.setAttribute(name, new THREE.BufferAttribute(out, k, a.normalized));
  }
  return geo;
}

/** For each vertex, the first vertex at exactly the same place (UV seams split vertices). */
function weldMap(pos) {
  const n = pos.length / 3;
  const canon = new Int32Array(n);
  const seen = new Map();
  for (let i = 0; i < n; i++) {
    const key = `${pos[3 * i]},${pos[3 * i + 1]},${pos[3 * i + 2]}`;
    const j = seen.get(key);
    if (j === undefined) seen.set(key, (canon[i] = i));
    else canon[i] = j;
  }
  return canon;
}

/** Smooth normals of an indexed triangle mesh, welded over `canon`. Writes into `out`. */
function computeNormals(pos, tris, canon, out, acc) {
  acc.fill(0);
  const n = pos.length / 3;
  const count = tris ? tris.length : n;
  for (let t = 0; t < count; t += 3) {
    const a = tris ? tris[t] : t, b = tris ? tris[t + 1] : t + 1, c = tris ? tris[t + 2] : t + 2;
    const ax = pos[3 * a], ay = pos[3 * a + 1], az = pos[3 * a + 2];
    const e1x = pos[3 * b] - ax, e1y = pos[3 * b + 1] - ay, e1z = pos[3 * b + 2] - az;
    const e2x = pos[3 * c] - ax, e2y = pos[3 * c + 1] - ay, e2z = pos[3 * c + 2] - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x; // area weighted
    let v = 3 * canon[a];
    (acc[v] += nx), (acc[v + 1] += ny), (acc[v + 2] += nz);
    v = 3 * canon[b];
    (acc[v] += nx), (acc[v + 1] += ny), (acc[v + 2] += nz);
    v = 3 * canon[c];
    (acc[v] += nx), (acc[v + 1] += ny), (acc[v + 2] += nz);
  }
  for (let i = 0; i < n; i++) {
    const k = 3 * canon[i];
    const x = acc[k], y = acc[k + 1], z = acc[k + 2];
    const l = Math.hypot(x, y, z) || 1;
    out[3 * i] = x / l;
    out[3 * i + 1] = y / l;
    out[3 * i + 2] = z / l;
  }
}

// ---- modifiers -> target weights ----------------------------------------------------------------

function prepareModifiers(m) {
  const list = m?.modifiers ?? [];
  return { ...m, groups: m?.groups ?? [], list, byId: new Map(list.map((x) => [x.id, x])), macro: m?.macro ?? null, limits: m?.limits ?? null };
}

/** The lowest value a modifier takes (age goes below adult once the child targets exist). */
export const modifierMin = (m, unrealistic = false) => modifierRange(m, { unrealistic })[0];
/** The highest value a modifier takes. */
export const modifierMax = (m, unrealistic = false) => modifierRange(m, { unrealistic })[1];

/**
 * Every modifier's value, defaults filled in, clamped to its safe range and to what the age
 * allows (character-limits.js; unrealistic: MakeHuman's raw ranges). The ethnic mix sums to 1:
 * values given stay (scaled down if they add up to more than 1) and the others share the rest
 * equally.
 */
export function modifierValues(mods, values = {}, { unrealistic = false } = {}) {
  const all = {};
  for (const m of mods.list) {
    const v = Number(values[m.id]);
    all[m.id] = values[m.id] != null && Number.isFinite(v) ? v : m.default ?? 0;
  }
  const out = clampModifiers(mods.byId, mods.limits, all, { unrealistic });
  const eth = (mods.macro?.ethnic ?? []).filter((id) => mods.byId.has(id));
  if (eth.length) {
    const given = eth.filter((id) => Number.isFinite(Number(values[id])));
    let sum = given.reduce((s, id) => s + out[id], 0);
    if (given.length === eth.length || sum > 1) {
      if (sum <= 0) for (const id of eth) out[id] = 1 / eth.length;
      else for (const id of given) out[id] /= Math.max(sum, given.length === eth.length ? sum : 1);
      sum = given.reduce((s, id) => s + out[id], 0);
    }
    const rest = eth.filter((id) => !given.includes(id));
    for (const id of rest) out[id] = Math.max(0, 1 - sum) / rest.length;
  }
  return out;
}

/** MakeHuman's age in years for the age modifier's value. */
export function ageYears(mods, v) {
  const pts = mods.macro?.ageYears ?? [[0, 1], [0.1875, 10], [0.5, 25], [1, 90]];
  return piecewise(pts, v);
}

/**
 * Target weights for modifier values: Map(target name -> weight).
 *  regular: weight = side(value) * product(factors), side "neg" = max(0, -v), "pos" = max(0, v),
 *           "mid" = 1 - |v| (also [name, from, to] ramps, for hand-made data)
 *  macro:   weight = product(factors); a factor is a piecewise-linear function of its modifier.
 */
export function targetWeights(mods, values, { unrealistic = false } = {}) {
  const w = new Map();
  const add = (name, x) => {
    if (!(x > 1e-5 || x < -1e-5)) return;
    w.set(name, (w.get(name) ?? 0) + x);
  };
  // What is baked: the values, with stacked face / body modifiers scaled down to their budget.
  const v = applyBudget(mods.list, mods.limits, modifierValues(mods, values, { unrealistic }), { unrealistic }).values;
  const M = mods.macro;
  const level = {};
  // levels: { name: { modifier, points } } ("factors"), or per variable { modifier, levels: { name: points } }
  for (const [name, f] of Object.entries(M?.factors ?? {})) level[name] = piecewise(f.points, v[f.modifier] ?? mods.byId.get(f.modifier)?.default ?? 0.5);
  for (const def of Object.values(M?.variables ?? {})) {
    const x = v[def.modifier] ?? def.default ?? 0.5;
    for (const [name, pts] of Object.entries(def.levels ?? {})) level[name] = piecewise(pts, x);
  }
  const prod = (fs) => {
    let k = 1;
    for (const f of fs ?? []) k *= level[f] ?? 0;
    return k;
  };
  for (const m of mods.list) {
    if (m.macro || !m.targets?.length) continue;
    const x = v[m.id];
    for (const t of m.targets) {
      if (Array.isArray(t)) {
        const [name, from, to] = t;
        if (to !== from) add(name, Math.min(1, Math.max(0, (x - from) / (to - from))));
        continue;
      }
      const sd = t.side ?? t.weight;
      const side = sd === 'decr' || sd === 'neg' ? Math.max(0, -x) : sd === 'incr' || sd === 'pos' ? Math.max(0, x) : sd === 'mid' ? 1 - Math.abs(x) : typeof sd === 'number' ? sd * x : x;
      if (side) add(t.target, side * prod(t.levels ?? t.factors));
    }
  }
  for (const t of M?.targets ?? []) add(t.target, prod(t.levels ?? t.factors));
  for (const t of M?.youngTargets ?? []) add(t.target, prod(t.levels ?? t.factors));
  return w;
}

function piecewise(pts, x) {
  if (!pts?.length) return 0;
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    if (x <= x1) {
      const [x0, y0] = pts[i - 1];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

/** The child / baby targets (a second file, only fetched for characters under 25). */
function loadYoung(data) {
  if (!data.youngFile) return Promise.resolve(false);
  data.young ??= Promise.all([fetchJson(characterBase() + data.youngFile), fetchBin(characterBase() + data.youngFile.replace(/\.json$/, '.bin'))])
    .then(([tj, bin]) => (readTargets(tj, bin, data.targets), true))
    .catch((err) => {
      console.warn('[character] young targets', err);
      data.young = null;
      return false;
    });
  return data.young;
}

// ---- specs -----------------------------------------------------------------------------------

const NONE = (v) => v == null || v === '' || v === 'none';

/** Clothes entries ("name" or { id, color }) as [{ id, color | null }], each item once. */
export function clothesList(list) {
  const out = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    const id = typeof c === 'string' ? c : typeof c?.id === 'string' ? c.id : null;
    if (!id || id === 'none') continue;
    out.set(id, { id, color: typeof c === 'object' && HEX.test(c.color ?? '') ? c.color.toLowerCase() : null });
  }
  return [...out.values()];
}

/**
 * A character spec with the preset's values filled in for everything it leaves out. clothes is
 * the list of names worn, tints their colors ({ name: "#rrggbb" }).
 */
export function resolveSpec(data, spec = {}) {
  const base = spec?.base === 'jane' ? 'jane' : 'john';
  const p = data.presets[base] ?? {};
  const pick = (k) => (spec?.[k] !== undefined ? spec[k] : p[k]);
  const unrealistic = isUnrealistic(spec);
  const worn = clothesList(pick('clothes'));
  return {
    base,
    name: p.name ?? (base === 'jane' ? 'Jane Doe' : 'John Doe'),
    unrealistic,
    modifiers: modifierValues(data.modifiers, { ...(p.modifiers ?? {}), ...(spec?.modifiers ?? {}) }, { unrealistic }),
    skin: pick('skin') ?? data.skins.default?.skin ?? null,
    eyes: pick('eyes') ?? data.skins.default?.eyes ?? null,
    hair: NONE(pick('hair')) ? null : pick('hair'),
    hair_color: pick('hair_color') ?? null,
    eyebrows: NONE(pick('eyebrows')) ? null : pick('eyebrows'),
    eyelashes: NONE(pick('eyelashes')) ? null : pick('eyelashes'),
    clothes: worn.map((c) => c.id),
    tints: Object.fromEntries(worn.filter((c) => c.color).map((c) => [c.id, c.color])),
    always: [...new Set(p.always ?? [])], // worn whatever the spec says (eyelashes)
  };
}

/** Proxies available, by kind: { hair: [{ name, label }], clothes: [...], eyebrows: [...], eyelashes: [...] }. */
export function proxyCatalog(data) {
  const out = {};
  for (const p of data.proxies) (out[p.kind] ??= []).push(p);
  return out;
}

/**
 * The wardrobe by category, in the panel's order: [{ id, label, items: [proxy] }] (tops, bottoms,
 * dresses, outfits, costumes, shoes, hats, glasses, accessories, beards, then hair, eyebrows
 * and eyelashes, which a spec holds in their own fields).
 */
export const WARDROBE_CATEGORIES = [['tops', 'Tops'], ['bottoms', 'Bottoms'], ['dresses', 'Dresses'], ['outfits', 'Outfits'], ['costumes', 'Costumes'], ['shoes', 'Shoes'], ['hats', 'Hats'], ['glasses', 'Glasses'], ['accessories', 'Accessories'], ['beards', 'Beards'], ['hair', 'Hair'], ['eyebrows', 'Eyebrows'], ['eyelashes', 'Eyelashes']];
export function wardrobe(data) {
  const by = new Map(WARDROBE_CATEGORIES.map(([id, label]) => [id, { id, label, items: [] }]));
  for (const p of data.proxies) {
    if (!by.has(p.category)) by.set(p.category, { id: p.category, label: p.category.charAt(0).toUpperCase() + p.category.slice(1), items: [] });
    by.get(p.category).items.push(p);
  }
  return [...by.values()].filter((c) => c.items.length);
}

/** Slots that hold one item: putting on another takes the first off. A full outfit replaces top and bottom. */
const SINGLE = new Set(['top', 'bottom', 'full', 'shoes', 'socks', 'hat', 'glasses', 'gloves', 'mask', 'beard', 'moustache']);

/**
 * The clothes list after putting on (or, when worn, taking off) item `name`: one item per slot,
 * a dress or suit instead of top and bottom. entries: the spec's clothes ("name" or { id, color }).
 */
export function toggleClothes(data, entries, name) {
  const list = clothesList(entries);
  const slotOf = (id) => data.proxyByName.get(id)?.slot ?? 'accessory';
  if (list.some((c) => c.id === name)) return pack(list.filter((c) => c.id !== name));
  const slot = slotOf(name);
  const clash = (s) => SINGLE.has(slot) && (s === slot || (slot === 'full' && (s === 'top' || s === 'bottom')) || (s === 'full' && (slot === 'top' || slot === 'bottom')));
  return pack([...list.filter((c) => !clash(slotOf(c.id))), { id: name, color: null }]);
}
/** [{ id, color }] as the spec stores it: plain names where there is no color. */
const pack = (list) => list.map((c) => (c.color ? { id: c.id, color: c.color } : c.id));
export const packClothes = pack;

/**
 * A coherent random outfit for a body: a dress or a suit, or a top and a bottom, with shoes,
 * now and then glasses or a hat; things made for the other sex and costumes are left out.
 * Returns { clothes: [names], hair, eyebrows } (fields only where the wardrobe has a choice).
 */
export function randomOutfit(data, { male = true, rng = Math.random } = {}) {
  const sex = male ? 'm' : 'f';
  const any = (list) => (list.length ? list[Math.floor(rng() * list.length)] : null);
  const fits = (p) => p.gender === 'u' || p.gender === sex;
  const everyday = (p) => fits(p) && !/costumes|accessories/.test(p.category) && !/swim|bikini|lingerie|underwear|fishnet|hero|mask|xmas|santa|maga|bag_on_head|3d_glasses|doc_ock/.test(p.name);
  const slot = (s, extra = () => true) => data.proxies.filter((p) => p.kind === 'clothes' && p.slot === s && everyday(p) && extra(p));
  const clothes = [];
  const full = slot('full'), tops = slot('top'), bottoms = slot('bottom', (p) => male ? p.gender !== 'f' : true);
  const wantFull = full.length && (!tops.length || !bottoms.length || rng() < (male ? 0.35 : 0.45));
  if (wantFull) clothes.push(any(full).name);
  else if (tops.length && bottoms.length) clothes.push(any(tops).name, any(bottoms).name);
  const shoes = any(slot('shoes'));
  if (shoes) clothes.push(shoes.name);
  if (rng() < 0.18) { const g = any(slot('glasses')); if (g) clothes.push(g.name); }
  if (rng() < 0.12) { const h = any(slot('hat', (p) => !/helmet/.test(p.name))); if (h) clothes.push(h.name); }
  if (male && rng() < 0.2) { const b = any(data.proxies.filter((p) => p.slot === 'beard' || p.slot === 'moustache')); if (b) clothes.push(b.name); }
  const out = { clothes };
  const hair = data.proxies.filter((p) => p.kind === 'hair' && !/green|strawberry|anime|junglebook|wig/.test(p.name));
  // Long styles and buns mostly for women, short ones for men (by MakeHuman's names and tags).
  const longish = (p) => /long|bob|braid|bun|pony|bangs|updo|curl|lady|headband/.test(`${p.name} ${(p.tags ?? []).join(' ')}`);
  const pool = hair.filter((p) => (male ? !longish(p) : longish(p)));
  const h = any(pool.length ? pool : hair);
  if (h) out.hair = h.name;
  const brows = any(data.proxies.filter((p) => p.kind === 'eyebrows'));
  if (brows) out.eyebrows = brows.name;
  return out;
}

/**
 * A plausible random person: who they are (sex from `base`, age, build, ancestry) drawn from
 * ordinary ranges, a few face features moved a little, a fitting skin, hair and outfit.
 * keepIdentity: stay near the given modifiers' age, build and ancestry (the panel's "subtle").
 */
export function randomCharacter(data, { base = 'john', keep = null, rng = Math.random } = {}) {
  const mods = data.modifiers;
  const preset = data.presets[base === 'jane' ? 'jane' : 'john'] ?? {};
  const out = { ...(preset.modifiers ?? {}) };
  const r = (a) => (rng() * 2 - 1) * a;
  const bell = () => (rng() + rng() + rng()) / 1.5 - 1; // about -1..1, mostly near 0
  const pair = new Map(); // a left / right pair gets the same change
  for (const m of mods.list) {
    const start = keep?.[m.id] ?? out[m.id] ?? m.default ?? 0;
    const key = m.id.replace(/(^|\/)[lr]-/, '$1*-');
    if (!pair.has(key)) {
      let d = null;
      if (m.macro) {
        if (/gender/i.test(m.id)) d = null;
        else if (/african|asian|caucasian/i.test(m.id)) d = keep ? null : 'eth';
        else if (/age/i.test(m.id)) d = keep ? r(0.06) : 'age';
        else if (/proportion/i.test(m.id)) d = r(keep ? 0.1 : 0.3);
        else d = bell() * (keep ? 0.08 : /height/i.test(m.id) ? 0.14 : 0.22);
      } else if (rng() < (m.tier === 'main' ? 0.6 : 0.25)) d = bell() * 0.45 * (m.max ?? 1);
      pair.set(key, d);
    }
    const d = pair.get(key);
    if (d === 'age') out[m.id] = 0.42 + rng() * rng() * 0.5; // 20 to 85, mostly younger adults
    else if (d === 'eth') out[m.id] = rng() ** 2;
    else if (d !== null) out[m.id] = start + d;
    else if (keep?.[m.id] !== undefined) out[m.id] = keep[m.id];
  }
  const clean = clampModifiers(mods.byId, mods.limits, out);
  const full = modifierValues(mods, clean);
  for (const id of mods.macro?.ethnic ?? []) clean[id] = full[id];
  const spec = { base: base === 'jane' ? 'jane' : 'john', modifiers: Object.fromEntries(Object.entries(clean).map(([k, v]) => [k, +v.toFixed(2)])) };
  if (keep) return spec;
  // Skin after the ancestry (photo skins follow gender and age by themselves), hair by age.
  const eth = (mods.macro?.ethnic ?? []).map((id) => [id, full[id]]).sort((a, b) => b[1] - a[1])[0];
  const skin = eth && data.skins.list.find((s) => s.texture && s.ethnicity && eth[0].toLowerCase().includes(s.ethnicity));
  if (skin) spec.skin = skin.id;
  const eyes = data.skins.eyes ?? [];
  if (eyes.length) spec.eyes = (skin?.ethnicity === 'caucasian' ? eyes[Math.floor(rng() * eyes.length)] : eyes.find((e) => /brown/.test(e.id)) ?? eyes[0]).id;
  const age = full[findModifier(data, /Age$/)?.id] ?? 0.5;
  const male = (full[findModifier(data, /Gender$/)?.id] ?? (base === 'jane' ? 0 : 1)) >= 0.5;
  Object.assign(spec, randomOutfit(data, { male, rng }));
  const grey = age > 0.72 ? ['#bdbdbd', '#f2f2f2', '#8c8c8c'] : null;
  const natural = skin?.ethnicity === 'caucasian' ? ['#e8d08a', '#b98a4e', '#6b3e26', '#3b2519', '#16110e', '#a33a1d'] : ['#16110e', '#2a1d16', '#3b2519'];
  spec.hair_color = (grey ?? natural)[Math.floor(rng() * (grey ?? natural).length)];
  if (male && age > 0.6 && rng() < 0.3) spec.hair = 'none';
  return spec;
}

/** Wardrobe items of a spec that must be credited (CC-BY): [{ name, label, author, license, source }]. */
export function characterCredits(data, spec) {
  const full = resolveSpec(data, spec);
  const names = [...full.always, full.eyelashes, full.eyebrows, full.hair, ...full.clothes].filter(Boolean);
  return names.map((n) => data.proxyByName.get(n)).filter((p) => p && p.license && !/^CC0/i.test(p.license));
}

/** The modifier whose id matches `re` (e.g. /Gender$/), or null. */
export const findModifier = (data, re) => data.modifiers.list.find((m) => re.test(m.id)) ?? null;

// ---- fitted meshes ---------------------------------------------------------------------------------

/** Fitting data of a mesh: refs as typed arrays, offset scale rule, welded normals, hidden body verts. */
function fitData(json, geo, name) {
  const n = geo.attributes.position.count;
  const rows = json?.refs ?? [];
  const flat = Array.isArray(rows[0]) ? rows.flat() : rows;
  const hasRefs = flat.length >= n * 9;
  if (json && !hasRefs) console.warn('[character]', name, 'has', flat.length / 9, 'refs for', n, 'vertices');
  const ri = new Uint32Array(n * 3), rw = new Float32Array(n * 3), ro = new Float32Array(n * 3);
  if (hasRefs) {
    for (let k = 0; k < n; k++) {
      for (let c = 0; c < 3; c++) {
        ri[3 * k + c] = flat[k * 9 + c];
        rw[3 * k + c] = flat[k * 9 + 3 + c];
        ro[3 * k + c] = flat[k * 9 + 6 + c];
      }
    }
  }
  return {
    name,
    ri, rw, ro,
    hasRefs,
    scale: json?.scale ?? null,
    hide: json?.deleteVerts ?? json?.hideVerts ?? json?.delete_verts ?? null, // body vertices it covers
    hideSet: null, // ... as a Uint8Array mask over the body's vertices (made when first needed)
    weld: weldMap(geo.attributes.position.array),
    tris: geo.index ? geo.index.array : null,
  };
}

const proxyCache = new Map(); // name -> Promise<proxy data>

function loadProxy(data, name) {
  if (!proxyCache.has(name)) {
    const entry = data.proxyByName.get(name);
    const base = characterBase();
    const glb = base + (entry?.glb ?? `proxies/${encodeURIComponent(name)}.glb`);
    const json = base + (entry?.json ?? `proxies/${encodeURIComponent(name)}.json`);
    const p = Promise.all([loader.loadAsync(glb), fetchJson(json)]).then(([gltf, j]) => prepareProxy(data, name, gltf, j, entry));
    p.catch((err) => {
      console.warn('[character] proxy failed', name, err);
      proxyCache.delete(name);
    });
    proxyCache.set(name, p);
  }
  return proxyCache.get(name);
}

function prepareProxy(data, name, gltf, json, entry) {
  let mesh = null;
  gltf.scene.traverse((o) => !mesh && o.isMesh && (mesh = o));
  if (!mesh) throw new Error(`proxy ${name} has no mesh`);
  const geo = deinterleave(mesh.geometry);
  // Bone order of its skin weights -> the body skeleton's order (by name).
  const names = json.bones ?? (mesh.isSkinnedMesh ? mesh.skeleton.bones.map((b) => b.name) : null);
  const bodyBones = bodyBoneNames(data);
  let skinIndex = geo.attributes.skinIndex ?? null;
  if (skinIndex && names && !names.every((n, i) => bodyBones[i] === n)) {
    const map = names.map((b) => Math.max(0, bodyBones.indexOf(b)));
    const a = new Uint16Array(skinIndex.count * 4);
    for (let i = 0; i < a.length; i++) a[i] = map[skinIndex.array[i]] ?? 0;
    skinIndex = new THREE.BufferAttribute(a, 4);
  }
  const kind = json.type ?? entry?.kind ?? null;
  const slot = entry?.slot ?? (kind === 'clothes' ? 'accessory' : kind);
  const zDepth = json.zDepth ?? 50;
  const fit = fitData(json, geo, name);
  // the body it covers, measured (skin-fix-cover.js): on top of the asset's own list
  if (kind === 'clothes') fit.cover = clothCover(data, geo, mesh.material, slot, fit.hide);
  return { name, kind, slot, zDepth, layer: (SLOT_LAYER[slot] ?? 60) * 1000 + zDepth, geo, skinIndex, material: mesh.material, fit };
}

// What is worn over what (MakeHuman's z_depth decides within a slot; most community items leave
// it at its default 50, so the slot orders them first): socks and gloves, shoes, trousers and
// skirts, tops, dresses and suits, then what sits on the head.
const SLOT_LAYER = { eyebrows: 1, eyelashes: 2, beard: 5, moustache: 6, socks: 10, gloves: 12, shoes: 20, bottom: 30, top: 40, full: 50, accessory: 60, mask: 62, hair: 65, glasses: 70, hat: 80 };
/** Slots whose hair color follows hair_color. */
const HAIRY = /^(hair|eyebrows|beard|moustache)$/;

const boneNameCache = new WeakMap();
function bodyBoneNames(data) {
  if (!boneNameCache.has(data)) {
    const meshes = [];
    data.gltf.scene.traverse((o) => o.isSkinnedMesh && meshes.push(o));
    boneNameCache.set(data, meshes[data.bodyIndex].skeleton.bones.map((b) => b.name));
  }
  return boneNameCache.get(data);
}

// ---- textures -----------------------------------------------------------------------------------

const texCache = new Map();
function loadTex(url) {
  if (!texCache.has(url)) {
    texCache.set(url, new THREE.TextureLoader().loadAsync(url).then((t) => {
      t.flipY = false; // glTF UV convention
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = ANISOTROPY;
      return t;
    }).catch(() => null));
  }
  return texCache.get(url);
}

/**
 * A grey copy of a hair texture (same alpha), brightened so a color multiplies into it: hair
 * dyed any color keeps its strands. Cached per texture.
 */
const neutralCache = new WeakMap();
function neutralTexture(tex) {
  if (!tex?.image?.width || typeof document === 'undefined') return null;
  if (neutralCache.has(tex)) return neutralCache.get(tex);
  let out = null;
  try {
    const img = tex.image;
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    const px = d.data;
    let sum = 0, n = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 64) continue;
      sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      n++;
    }
    const k = n ? 200 / (sum / n) : 1; // mean of the strands -> about 200 / 255
    for (let i = 0; i < px.length; i += 4) {
      const l = Math.min(255, (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) * k);
      px[i] = px[i + 1] = px[i + 2] = l;
    }
    ctx.putImageData(d, 0, 0);
    out = new THREE.CanvasTexture(c);
    out.flipY = tex.flipY;
    out.colorSpace = tex.colorSpace;
    out.wrapS = tex.wrapS;
    out.wrapT = tex.wrapT;
    out.anisotropy = tex.anisotropy;
  } catch {
    out = null;
  }
  neutralCache.set(tex, out);
  return out;
}

const linear = (hex) => new THREE.Color(hex); // three.js Color is linear; set() converts from sRGB

// ---- face expressions ----------------------------------------------------------------------------
//
// Why not three's morph targets: three builds a geometry's morph texture once (WebGL: per
// geometry, rebuilt only when the number of targets changes; WebGPU: baked into the node graph),
// so rewriting a composed target would mean a new shader build per change. Instead each face
// mesh gets plain vertex attributes, read by a small vertex hook (GLSL onBeforeCompile for the
// classic renderer, a NodeMaterial setupPosition for WebGPU) before skinning:
//   xA, xB, xnA, xnB  per character (one interleaved buffer, made on the first expression):
//                     two composed expressions and their normal deltas, weights xW.x / xW.y;
//   xbL, xbR, xlL, xlR, xlU, xlD  shared by all characters (one interleaved buffer per mesh type):
//                     blink left / right, eyes left / right / up / down, base-mesh deltas,
//                     weights xW.zw / xL, scaled by the face size xS.
// A change of expression composes ~60 sparse units on the CPU into the free slot (a few ms) and
// uploads it; crossfades, blinks and eye movements only change uniforms.

const STREAMS = ['xbL', 'xbR', 'xlL', 'xlR', 'xlU', 'xlD']; // shared streams, interleaved in this order
// Key in a composed unit map: degrees the eyeballs roll up beyond the eye units (a preset's
// eyePitch x intensity), turned about each eye's center when the slot is composed.
const EYE_PITCH = '@eyePitch';
const FADE_S = 0.35; // default crossfade, seconds
const MAX_INTENSITY = 1.25;
let matureOn = false; // the world's "mature content" setting (setMatureContent)
const liveCharacters = new Set();

/**
 * The world's mature-content setting (world.mature, set by its creator): without it the mature
 * expressions are refused everywhere. Characters showing one go back to their other expression.
 */
export function setMatureContent(on) {
  if (matureOn === !!on) return;
  matureOn = !!on;
  for (const c of liveCharacters) c.refreshExpression();
}
export const matureContent = () => matureOn;

/** expressions.json + .bin, ready to compose: units, presets, the region they move. */
function prepareExpressions(json, bin, { basePos, weld, triangles, hidden, helpers }) {
  if (!json?.poseUnits?.length || !bin) return null;
  const N = basePos.length / 3;
  const units = json.poseUnits.map((u, i) => {
    const { offset, count } = u;
    const idx = offset % 4 === 0 ? new Uint32Array(bin, offset, count) : new Uint32Array(bin.slice(offset, offset + count * 4));
    const dOff = offset + count * 4;
    const d = dOff % 2 === 0 ? new Int16Array(bin, dOff, count * 3) : new Int16Array(bin.slice(dOff, dOff + count * 6));
    return { ...u, i, idx, d };
  });
  const byName = new Map(units.map((u) => [u.name, u]));
  const moved = new Uint8Array(N);
  for (const u of units) for (const v of u.idx) if (v < N) moved[v] = 1;
  const affected = [];
  for (let v = 0; v < N; v++) if (moved[v]) affected.push(v);
  // Normals change on every vertex of a triangle that touches a moved vertex; those need all
  // their triangles (welded over UV seams).
  const ring = new Uint8Array(N), canonMoved = new Uint8Array(N);
  for (const v of affected) canonMoved[weld[v]] = 1;
  const tris = triangles ?? new Uint32Array(0);
  for (let t = 0; t < tris.length; t += 3) {
    if (canonMoved[weld[tris[t]]] || canonMoved[weld[tris[t + 1]]] || canonMoved[weld[tris[t + 2]]]) ring[weld[tris[t]]] = ring[weld[tris[t + 1]]] = ring[weld[tris[t + 2]]] = 1;
  }
  const regionTris = [];
  for (let t = 0; t < tris.length; t += 3) if (ring[weld[tris[t]]] || ring[weld[tris[t + 1]]] || ring[weld[tris[t + 2]]]) regionTris.push(tris[t], tris[t + 1], tris[t + 2]);
  const regionVerts = [], corner = new Uint8Array(N);
  for (const v of regionTris) corner[weld[v]] = 1;
  for (let v = 0; v < N; v++) if (ring[weld[v]]) regionVerts.push(v);
  const regionCanon = [];
  for (let v = 0; v < N; v++) if (corner[v]) regionCanon.push(v);
  // The face's size: the moved skin (not the hidden helpers), to scale the deltas to other faces.
  const [h0, h1] = hidden ?? [N, N];
  const skin = affected.filter((v) => v < h0 || v >= h1);
  const eyeVerts = ['l-eye', 'r-eye'].flatMap((k) => (helpers[k] ? Array.from({ length: helpers[k][1] }, (_, i) => helpers[k][0] + i) : []));
  // Each eyeball's helper vertices [from, count] (a sphere about the eye's pivot), if the units move
  // all of them (only moved vertices have their deltas cleared between compositions).
  const eyes = ['l-eye', 'r-eye'].filter((k) => helpers[k] && Array.from({ length: helpers[k][1] }, (_, i) => helpers[k][0] + i).every((v) => moved[v])).map((k) => helpers[k]);
  const presets = (json.presets ?? []).map((p) => ({ ...p, units: p.units ?? {} }));
  const X = {
    units, byName, affected: Uint32Array.from(affected), moved,
    regionTris: Uint32Array.from(regionTris), regionVerts: Uint32Array.from(regionVerts), regionCanon: Uint32Array.from(regionCanon),
    skin: Uint32Array.from(skin), eyeVerts: Uint32Array.from(eyeVerts), eyes,
    presets, presetByName: new Map(presets.map((p) => [p.name, p])),
    blink: json.blink ?? { left: 'LeftUpperLidClosed', right: 'RightUpperLidClosed', openLeft: 'LeftUpperLidOpen', openRight: 'RightUpperLidOpen' },
    look: json.look ?? { left: [], right: [], up: [], down: [] },
    minAge: json.mature?.minAge ?? ADULT_AGE,
    eyeUnits: new Set(units.filter((u) => u.group === 'eyes').map((u) => u.name)),
    statCache: new Map(), // mesh type -> shared interleaved stream buffer (or null: the face does not move it)
  };
  X.baseBox = faceBox(basePos, X.skin);
  // Degrees the eyes turn at weight 1 of the look units.
  const deg = (names) => Math.max(1, ...names.map((n) => byName.get(n)?.eyeDeg ?? 0)) || 20;
  X.lookDeg = { left: deg(X.look.left), right: deg(X.look.right), up: deg(X.look.up), down: deg(X.look.down) };
  // The body's shared streams: blink and look, as base-mesh deltas.
  X.bodyStat = streamBuffer(N, (s, add) => {
    const unitsOf = [[X.blink.left], [X.blink.right], X.look.left, X.look.right, X.look.up, X.look.down][s];
    for (const n of unitsOf) {
      const u = byName.get(n);
      if (!u) continue;
      for (let c = 0; c < u.idx.length; c++) add(u.idx[c], u.d[3 * c] * u.scale, u.d[3 * c + 1] * u.scale, u.d[3 * c + 2] * u.scale);
    }
  });
  return X;
}

function faceBox(pos, verts) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const v of verts) for (let c = 0; c < 3; c++) {
    const x = pos[3 * v + c];
    if (x < min[c]) min[c] = x;
    if (x > max[c]) max[c] = x;
  }
  return [0, 1, 2].map((c) => Math.max(1e-4, max[c] - min[c]));
}

/**
 * The shared streams of a mesh of n vertices: fill(stream, add(vertex, dx, dy, dz)) per stream.
 * Returns { buffer: InterleavedBuffer, used: [stream names that move something] }. Every face
 * mesh gets all six (zeros where nothing moves): a WebGL attribute the geometry lacks would read
 * whatever generic value another program left at its location.
 */
function streamBuffer(n, fill) {
  const arr = new Float32Array(n * 18);
  const used = [];
  for (let s = 0; s < 6; s++) {
    let any = false;
    fill(s, (v, x, y, z) => {
      const o = v * 18 + s * 3;
      arr[o] += x;
      arr[o + 1] += y;
      arr[o + 2] += z;
      any ||= x !== 0 || y !== 0 || z !== 0;
    });
    if (any) used.push(STREAMS[s]);
  }
  return { buffer: new THREE.InterleavedBuffer(arr, 18), used };
}

/** A fitted mesh's shared streams, through its refs from the body's (linear). Cached per mesh type. */
function fittedStreams(X, key, fit) {
  if (X.statCache.has(key)) return X.statCache.get(key);
  const { ri, rw } = fit;
  const n = rw.length / 3;
  const B = X.bodyStat?.buffer.array;
  const out = streamBuffer(n, (s, add) => {
    if (!B || !fit.hasRefs) return;
    for (let k = 0; k < n; k++) {
      let x = 0, y = 0, z = 0;
      for (let c = 0; c < 3; c++) {
        const w = rw[3 * k + c];
        if (!w) continue;
        const o = ri[3 * k + c] * 18 + s * 3;
        x += w * B[o];
        y += w * B[o + 1];
        z += w * B[o + 2];
      }
      if (x || y || z) add(k, x, y, z);
    }
  });
  X.statCache.set(key, out);
  return out;
}

/** Does the face move this fitted mesh (any of its refs on a moved body vertex)? */
function fitMoved(X, fit) {
  if (fit.exprMoved !== undefined) return fit.exprMoved;
  let any = false;
  if (fit.hasRefs) for (let i = 0; i < fit.ri.length && !any; i++) any = fit.rw[i] !== 0 && X.moved[fit.ri[i]] === 1;
  return (fit.exprMoved = any);
}

// The vertex hook, GLSL: added in object space before skinning (begin_vertex / beginnormal_vertex).
const FACE_GLSL = /* glsl */ `
#ifdef FACE_DYN
attribute vec3 xA;
attribute vec3 xB;
attribute vec3 xnA;
attribute vec3 xnB;
#endif
attribute vec3 xbL;
attribute vec3 xbR;
attribute vec3 xlL;
attribute vec3 xlR;
attribute vec3 xlU;
attribute vec3 xlD;
uniform vec4 xW;
uniform vec4 xL;
uniform vec3 xS;
`;

// ... and TSL: a node material whose setupPosition adds the same before morphs and skinning. The
// weights are material references (faceW, faceL, faceS: the character's vectors), read per draw:
// characters share one node build (same cache key), so uniform nodes would be the first one's.
const FaceNodeMaterial = NODES && class FaceNodeMaterial extends NODES.MeshStandardNodeMaterial {
  setupPosition(builder) {
    const g = builder.geometry;
    if (this.faceW && g?.hasAttribute) {
      const { attribute, positionLocal, positionPrevious, normalLocal, materialReference } = TSL;
      const U = { w: materialReference('faceW', 'vec4'), l: materialReference('faceL', 'vec4'), s: materialReference('faceS', 'vec3') };
      const has = (n) => g.hasAttribute(n);
      const sum = (a, b) => (a ? a.add(b) : b);
      let off = null, nrm = null;
      if (has('xA')) {
        off = attribute('xA', 'vec3').mul(U.w.x).add(attribute('xB', 'vec3').mul(U.w.y));
        nrm = attribute('xnA', 'vec3').mul(U.w.x).add(attribute('xnB', 'vec3').mul(U.w.y));
      }
      const weight = { xbL: U.w.z, xbR: U.w.w, xlL: U.l.x, xlR: U.l.y, xlU: U.l.z, xlD: U.l.w };
      let shared = null;
      for (const s of STREAMS) if (has(s)) shared = sum(shared, attribute(s, 'vec3').mul(weight[s]));
      if (shared) off = sum(off, shared.mul(U.s));
      if (off) {
        positionLocal.addAssign(off);
        if (builder.needsPreviousData()) positionPrevious.addAssign(off); // no motion vectors from a held expression
      }
      if (nrm) normalLocal.addAssign(nrm);
    }
    return super.setupPosition(builder);
  }
};

/**
 * The material of a face mesh with the vertex hook. U: the character's uniforms. owned: src is
 * this character's own copy (patched in place for WebGL; replaced by a node material for WebGPU).
 */
function faceMaterial(src, U, { owned = false } = {}) {
  if (FaceNodeMaterial) {
    const m = nodeCopy(src);
    m.faceW = U.w;
    m.faceL = U.l;
    m.faceS = U.s;
    m.needsUpdate = true;
    if (owned) src.dispose();
    return m;
  }
  const m = owned ? src : src.clone();
  m.onBeforeCompile = (shader) => {
    shader.uniforms.xW = U.glsl.xW;
    shader.uniforms.xL = U.glsl.xL;
    shader.uniforms.xS = U.glsl.xS;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FACE_GLSL}`)
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n#ifdef FACE_DYN\n\tobjectNormal += xnA * xW.x + xnB * xW.y;\n#endif')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n#ifdef FACE_DYN\n\ttransformed += xA * xW.x + xB * xW.y;\n#endif\n\ttransformed += xS * (xbL * xW.z + xbR * xW.w + xlL * xL.x + xlR * xL.y + xlU * xL.z + xlD * xL.w);');
  };
  m.customProgramCacheKey = () => 'character-face-1';
  m.needsUpdate = true;
  return m;
}

/** WebGPU: a node material copy of src (the face hook's class; the hook stays off until faceW is set). */
function nodeCopy(src) {
  const m = new FaceNodeMaterial();
  for (const k in src) if (k !== 'uuid' && k !== 'type' && k !== 'id' && k !== '_listeners' && typeof src[k] !== 'function') m[k] = src[k];
  m.userData = { ...src.userData }; // its own (src may be the shared copy of the data)
  m.needsUpdate = true;
  return m;
}

// ---- clothes in front of what they cover ---------------------------------------------------------
//
// Each layer of clothes is drawn a little in front of the body and of the layers under it, as a
// polygon offset would: lift (its rank among the layers) x (the depth slope + 2 depth units).
// Most garments are drawn from both sides (their inside shows at the neck, sleeves and hems), and
// with a hardware polygon offset the inside's faces got the same pull toward the camera. Where the
// cloth turns away (outlines, armpits, under the bust) those faces are steeper, so they were pulled
// further and came through the outside in single pixels: bright or dark specks along the seams,
// which only TRAA (high and ultra) smoothed away. So two-sided clothes write their depth in the
// shader instead: the outside as the polygon offset had it, the inside pushed back the same way,
// behind the outside wherever the two meet. Shadows keep their plain depth.

const DEPTH_UNIT = 1 / 16777216; // one step of a 24-bit depth buffer
let clothDepthNode = null;
function clothDepth() {
  if (clothDepthNode) return clothDepthNode;
  const { Fn, depth, frontFacing, dFdx, dFdy, max, abs, select, materialReference } = TSL;
  clothDepthNode = Fn((builder) => {
    if (builder.material?.isShadowPassMaterial) return depth;
    const d = depth.toVar();
    const slope = max(abs(dFdx(d)), abs(dFdy(d))).toVar(); // taken before any discard (alpha test)
    const toward = builder.renderer?.reversedDepthBuffer ? -1 : 1; // smaller depth is nearer, unless reversed
    const lift = materialReference('clothLift', 'float');
    const outside = d.sub(lift.mul(slope.add(2 * DEPTH_UNIT)).mul(toward));
    const inside = d.add(slope.mul(2).add(4 * DEPTH_UNIT).mul(toward));
    return select(frontFacing, outside, inside);
  })();
  return clothDepthNode;
}

// The same for the classic renderer: the window depth of the fragment, offset the same way.
const CLOTH_GLSL = /* glsl */ `
{
  float clothZ = gl_FragCoord.z;
  float clothSlope = max( abs( dFdx( clothZ ) ), abs( dFdy( clothZ ) ) );
  gl_FragDepth = gl_FrontFacing ? clothZ - clothLift * ( clothSlope + ${(2 * DEPTH_UNIT).toExponential(8)} ) : clothZ + 2.0 * clothSlope + ${(4 * DEPTH_UNIT).toExponential(8)};
}`;

/** Draws a piece of clothing `lift` layers in front of what it covers (0: no offset). */
function clothOffset(m, lift) {
  const shader = lift > 0 && m.side === THREE.DoubleSide && (m.isNodeMaterial || !GPU.on);
  m.polygonOffset = lift > 0 && !shader;
  m.polygonOffsetFactor = -lift;
  m.polygonOffsetUnits = -lift * 2;
  if (!shader) return;
  m.clothLift = lift;
  if (m.isNodeMaterial) {
    if (m.depthNode !== clothDepth()) (m.depthNode = clothDepth()), (m.needsUpdate = true);
    return;
  }
  if (m.clothUniform) return void (m.clothUniform.value = lift);
  m.clothUniform = { value: lift };
  const prev = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey.bind(m);
  m.onBeforeCompile = (shader, renderer) => {
    prev?.call(m, shader, renderer);
    shader.uniforms.clothLift = m.clothUniform;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <clipping_planes_pars_fragment>', '#include <clipping_planes_pars_fragment>\nuniform float clothLift;')
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${CLOTH_GLSL}`);
  };
  m.customProgramCacheKey = () => `${prevKey()}|cloth-1`;
  m.needsUpdate = true;
}

/**
 * An expression as given (a preset name, { name, intensity }, { units: { unit: weight },
 * intensity } or a plain { unit: weight } map) as { name | null, units: { unit: weight },
 * intensity }, or null for none / neutral / unknown.
 */
export function normalizeExpression(X, e, intensity) {
  if (!X || e == null || e === '' || e === 'none') return null;
  let name = null, units = null, k = intensity;
  if (typeof e === 'string') name = e;
  else if (typeof e === 'object') {
    if (typeof e.name === 'string') name = e.name;
    else if (e.units && typeof e.units === 'object') units = e.units;
    else units = e;
    k ??= e.intensity;
  }
  k = Number.isFinite(+k) && k !== null ? Math.max(0, Math.min(MAX_INTENSITY, +k)) : 1;
  if (name !== null) {
    const p = X.presetByName.get(String(name).toLowerCase().trim());
    if (!p) return null;
    if (p.name === 'neutral') return null;
    return { name: p.name, units: p.units, intensity: k, mature: !!p.mature, ...(p.eyePitch ? { eyePitch: +p.eyePitch } : {}) };
  }
  const clean = {};
  for (const [u, w] of Object.entries(units ?? {})) if (X.byName.has(u) && Number.isFinite(+w) && +w !== 0) clean[u] = Math.max(-1, Math.min(1, +w));
  return Object.keys(clean).length ? { name: null, units: clean, intensity: k } : null;
}

/** The presets for a picker: [{ name, label, group, tags, mature }], the mature ones only if allowed (world setting, and years: the character's age, 18 or more). */
export function expressionPresets(data, { years = 0, mature = matureOn } = {}) {
  const X = data?.expr;
  if (!X) return [];
  return X.presets.filter((p) => !p.mature || (mature && years >= X.minAge)).map(({ name, label, group, tags, mature: m }) => ({ name, label, group, tags, mature: !!m }));
}

/** The pose units for "more detail" sliders: [{ name, label, group, side }]. */
export const expressionUnits = (data) => (data?.expr?.units ?? []).map(({ name, label, group, side }) => ({ name, label, group, side }));

// ---- one character ---------------------------------------------------------------------------

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _m2 = new THREE.Matrix4();
const _v2 = new THREE.Vector3();
let _acc = null; // normal accumulator for regionNormals

/**
 * Normal deltas of the face region for body positions pos + D: written into the slot buffer A
 * (stride 12) at offset no, as (normal with the expression) - (normal without).
 */
function regionNormals(pos, D, X, weld, nor, A, no) {
  if (!_acc || _acc.length < pos.length) _acc = new Float32Array(pos.length);
  const acc = _acc;
  for (const v of X.regionCanon) acc[3 * v] = acc[3 * v + 1] = acc[3 * v + 2] = 0;
  const T = X.regionTris;
  const p = (i, c) => pos[3 * i + c] + D[3 * i + c];
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t], b = T[t + 1], c = T[t + 2];
    const ax = p(a, 0), ay = p(a, 1), az = p(a, 2);
    const e1x = p(b, 0) - ax, e1y = p(b, 1) - ay, e1z = p(b, 2) - az;
    const e2x = p(c, 0) - ax, e2y = p(c, 1) - ay, e2z = p(c, 2) - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    for (const i of [weld[a], weld[b], weld[c]]) (acc[3 * i] += nx), (acc[3 * i + 1] += ny), (acc[3 * i + 2] += nz);
  }
  for (const v of X.regionVerts) {
    const k = 3 * weld[v];
    const x = acc[k], y = acc[k + 1], z = acc[k + 2];
    const l = Math.hypot(x, y, z) || 1;
    A[12 * v + no] = x / l - nor[3 * v];
    A[12 * v + no + 1] = y / l - nor[3 * v + 1];
    A[12 * v + no + 2] = z / l - nor[3 * v + 2];
  }
}

class Character {
  constructor(data) {
    this.data = data;
    this.scene = cloneSkinned(data.gltf.scene);
    this.root = new THREE.Group();
    this.root.name = 'character';
    this.root.add(this.scene);
    this.mixer = new THREE.AnimationMixer(this.scene);
    this.clips = [];
    this.natural = new Map(); // walk / run clip -> ground speed (m/s at scale 1), kept current
    this.size = new THREE.Vector3();
    this.spec = null; // the spec last applied (as given)
    this.full = null; // ... resolved with the preset
    this.keys = {};
    this.proxies = new Map(); // name -> fitted entry (see #addProxy)
    this.disposed = false;

    const meshes = [];
    this.scene.traverse((o) => o.isSkinnedMesh && meshes.push(o));
    this.body = meshes[data.bodyIndex];
    this.skeleton = this.body.skeleton;
    this.bones = this.skeleton.bones;
    this.boneIndex = new Map(this.bones.map((b, i) => [b.name, i]));

    // Per-instance shape: own position / normal arrays, everything else shared.
    const src = this.body.geometry;
    const g = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(src.attributes)) if (k !== 'position' && k !== 'normal') g.setAttribute(k, a);
    this.pos = Float32Array.from(data.basePos);
    this.nor = new Float32Array(this.pos.length);
    this.acc = new Float32Array(this.pos.length);
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor, 3));
    if (src.index) g.setIndex(src.index);
    g.groups = src.groups;
    this.body.geometry = g;
    this.fullIndex = src.index;

    // Rest pose as loaded: rotations and scales stay; positions are refit. Frames of the nodes
    // that never move (armature, meshes) relative to the glTF scene, measured once.
    this.scene.updateMatrixWorld(true);
    this.rest = this.bones.map((b) => ({ p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() }));
    const sceneInv = this.scene.matrixWorld.clone().invert();
    this.frames = new Map();
    this.scene.traverse((o) => !o.isBone && this.frames.set(o, sceneInv.clone().multiply(o.matrixWorld)));
    this.bodyS = this.#sceneSpace(this.body);
    this.bodySInv = this.bodyS.clone().invert();
    // The crotch helpers (skin-fix.js) after the body's bones: on the pelvis, with its inverse bind.
    this.crotch = null;
    if (data.crotch && data.crotch.index === this.bones.length) {
      const B = (n) => this.bones[this.boneIndex.get(n)];
      const helpers = crotchHelpers(this.bones[data.crotch.pelvis], B('thigh_l'), B('thigh_r'), B('neck_01') ?? B('spine_03'));
      const pelvisInv = this.skeleton.boneInverses[data.crotch.pelvis];
      this.skeleton = new THREE.Skeleton([...this.bones, ...helpers], [...this.skeleton.boneInverses, ...helpers.map(() => pelvisInv.clone())]);
      this.crotch = { helpers, pelvis: data.crotch.pelvis };
      crotchSkin(this.body); // its own weights for the fix, fitted to each shape (#crotchFit)
    }
    this.body.bind(this.skeleton, new THREE.Matrix4()); // bone inverses are made relative to the body

    // Every other mesh of body.glb (eyes, teeth, tongue) uses the body's skeleton and is refit
    // from its references (or, without them, follows the body around it).
    this.parts = [];
    this.followers = [];
    for (const m of meshes) {
      // Eyes, teeth and tongue sit inside the head's outline: their shadow is the head's, and each
      // would be one more draw in every shadow map (the sun's near cascades too, sun-shadow.js).
      m.castShadow = m === this.body;
      m.receiveShadow = true;
      m.frustumCulled = false;
      if (m === this.body) continue;
      this.#adopt(m, m.skeleton.bones.map((b) => b.name));
      const refs = data.partRefs.get(m.name);
      if (refs) this.parts.push(this.#fitted(m, fitData(refs, m.geometry, m.name)));
      else this.followers.push(this.#follower(m));
    }
    this.body.material = this.body.material.clone();
    this.skinMaterial = this.body.material;
    this.baseSkinColor = this.skinMaterial.color.clone();
    this.eyeMaterials = meshes.filter((m) => m !== this.body && /eye/i.test(`${m.name} ${m.material?.name ?? ''}`)).map((m) => (m.material = m.material.clone()));

    this.heads = new Float32Array(this.bones.length * 3);
    this.order = [...this.bones.keys()].sort((a, b) => depth(this.bones[a]) - depth(this.bones[b]));
    this.hasJoint = this.bones.map((b) => !!data.joints.bones?.[b.name]);
    this.hips = this.bones.findIndex((b) => /(hips?|pelvis)$/i.test(b.name));
    this.#faceInit();
    skin(this.skinMaterial); // light wraps softly past the shadow line, reddened (realism.js)
  }

  // ---- face expressions (see "face expressions" above) ----

  /** Face state, the uniforms of the vertex hook, and the body and body parts the face moves. */
  #faceInit() {
    const X = this.data.expr;
    this.face = null;
    if (!X) return;
    const w = new THREE.Vector4(0, 0, 0, 0), l = new THREE.Vector4(), s = new THREE.Vector3(1, 1, 1);
    const U = { w, l, s, glsl: { xW: { value: w }, xL: { value: l }, xS: { value: s } } };
    this.face = {
      U,
      meshes: new Map(), // mesh -> { mesh, body, fit, pos, nor, dyn }
      spec: null, // the expression of the spec (apply)
      override: null, // setExpression: scripts, "/face", the panel's preview
      shown: null, // what is wanted now (normalized), and its key
      key: '',
      slots: [null, null], // the unit weights each slot holds ({ unit: weight } with intensity in)
      to: 0, // the slot faded to
      fade: null, // { t0, dur, from: [a, b] }
      weights: [0, 0],
      scale: [1, 1, 1],
      D: null, // body delta scratch (made with the first expression)
      blink: { on: true, next: performance.now() + 1200 + Math.random() * 3000, t0: -1 },
      look: { target: 'camera', h: 0, v: 0, idleAt: 0, idleH: 0, idleV: 0 },
      eye: new THREE.Vector3(), // between the eyes, body frame
      tickAt: 0,
      refused: null, // why the last wanted expression is not shown ('mature-off' | 'under-age')
    };
    this.faceTick = () => this.#faceTick();
    // The body and the eyes, teeth and tongue: their own material copy with the vertex hook.
    this.body.material = this.skinMaterial = faceMaterial(this.skinMaterial, U, { owned: true });
    this.#faceAdd(this.body, null, X.bodyStat);
    this.partMaterials = [];
    for (const p of this.parts) {
      if (!fitMoved(X, p.fit)) continue;
      const old = p.mesh.material;
      const owned = this.eyeMaterials.includes(old);
      p.mesh.material = faceMaterial(old, U, { owned });
      if (owned) this.eyeMaterials[this.eyeMaterials.indexOf(old)] = p.mesh.material;
      else this.partMaterials.push(p.mesh.material);
      this.#faceAdd(p.mesh, p, fittedStreams(X, `part:${p.fit.name}`, p.fit));
    }
    liveCharacters.add(this);
  }

  /** Registers a mesh the face moves; attaches the shared streams it uses. */
  #faceAdd(mesh, fitted, stat) {
    const geo = mesh.geometry;
    for (const name of STREAMS) geo.setAttribute(name, new THREE.InterleavedBufferAttribute(stat.buffer, 3, STREAMS.indexOf(name) * 3));
    const e = { mesh, body: !fitted, fit: fitted?.fit ?? null, entry: fitted, dyn: null };
    this.face.meshes.set(mesh, e);
    mesh.onBeforeRender = this.faceTick;
    // A body part or proxy that arrives while an expression shows gets it at once.
    if (this.face.D && (this.face.slots[0] || this.face.slots[1])) for (let i = 0; i < 2; i++) this.#faceCompose(i, this.face.slots[i], [e]);
    return e;
  }

  #faceRemove(mesh) {
    if (!this.face?.meshes.delete(mesh)) return;
    mesh.onBeforeRender = () => {};
  }

  /** The age in years this character's body has now. */
  years() {
    const age = findModifierIn(this.data.modifiers, /Age$/);
    return age && this.full ? ageYears(this.data.modifiers, this.full.modifiers[age.id]) : 30;
  }

  /**
   * Shows an expression on top of the spec's (scripts, "/face", previews): a preset name, a
   * { unit: weight } map, { name | units, intensity }, or null to go back to the spec's.
   * intensity 0..1.25 scales it; fade (seconds) crossfades. Returns { ok, reason } (reason:
   * 'unknown', or for a mature expression 'mature-off' / 'under-age').
   */
  setExpression(expr, { intensity, fade = FADE_S } = {}) {
    if (!this.face) return { ok: false, reason: 'no-data' };
    const n = normalizeExpression(this.data.expr, expr, intensity);
    if (expr != null && expr !== '' && expr !== 'neutral' && expr !== 'none' && !n) return { ok: false, reason: 'unknown' };
    const reason = n ? this.#gate(n) : null;
    if (reason) return { ok: false, reason };
    this.face.override = n;
    this.#faceShow(fade);
    return { ok: true, reason: null };
  }

  /** The expression showing: { name, units, intensity } or null (neutral). */
  expression() {
    return this.face?.shown ?? null;
  }

  /** Eyes: 'camera' (look at the viewer when near and in front, the default), a point (world), or null (ahead). */
  lookAt(target = 'camera') {
    if (this.face) this.face.look.target = target;
  }

  set blinking(on) {
    if (this.face) this.face.blink.on = !!on;
  }

  /** Re-checks what shows (the world's mature setting changed, or the age). */
  refreshExpression() {
    if (this.face) this.#faceShow(FADE_S);
  }

  #gate(n) {
    return expressionGate(n, { presets: this.data.expr.presets, ageYears: this.years(), mature: matureOn, minAge: this.data.expr.minAge });
  }

  /** Fades to what should show now: the override, else the spec's; mature ones only where allowed. */
  #faceShow(fade) {
    const F = this.face;
    let want = F.override ?? F.spec;
    F.refused = want ? this.#gate(want) : null;
    if (F.refused) {
      if (want === F.override) F.override = null;
      want = F.spec && !this.#gate(F.spec) ? F.spec : null;
    }
    const units = want ? Object.fromEntries(Object.entries(want.units).map(([u, w]) => [u, w * want.intensity])) : null;
    if (units && want.eyePitch) units[EYE_PITCH] = want.eyePitch * want.intensity;
    const key = units ? JSON.stringify(units) : '';
    F.shown = want;
    if (key === F.key) return;
    F.key = key;
    if (!F.tickAt) fade = 0; // never drawn yet: no fade from neutral
    const now = performance.now();
    const wts = this.#faceWeights(now);
    const a = F.to, b = 1 - a;
    if (fade <= 0) {
      this.#faceCompose(a, units);
      this.#faceCompose(b, null);
      F.fade = null;
      F.weights[a] = 1;
      F.weights[b] = 0;
      F.U.w.x = F.weights[0];
      F.U.w.y = F.weights[1];
    } else if (wts[a] > 0.999) {
      // The free slot gets the new face, then the weights move over.
      this.#faceCompose(b, units);
      F.to = b;
      F.fade = { t0: now, dur: fade * 1000, from: wts.slice() };
    } else {
      // Mid-fade: what shows now (a mix of both) goes into one slot, the new face into the other.
      const mix = {};
      for (const i of [0, 1]) for (const [u, w] of Object.entries(F.slots[i] ?? {})) mix[u] = (mix[u] ?? 0) + w * wts[i];
      this.#faceCompose(a, Object.keys(mix).length ? mix : null);
      this.#faceCompose(b, units);
      F.to = b;
      F.fade = { t0: now, dur: fade * 1000, from: a === 0 ? [1, 0] : [0, 1] };
    }
  }

  /** The slots' weights at time now (smoothstep fade). */
  #faceWeights(now) {
    const F = this.face;
    if (F.fade) {
      const k = Math.min(1, (now - F.fade.t0) / F.fade.dur);
      const e = k * k * (3 - 2 * k);
      const target = F.to === 0 ? [1, 0] : [0, 1];
      F.weights[0] = F.fade.from[0] + (target[0] - F.fade.from[0]) * e;
      F.weights[1] = F.fade.from[1] + (target[1] - F.fade.from[1]) * e;
      if (k >= 1) F.fade = null;
    } else {
      F.weights[F.to] = 1;
      F.weights[1 - F.to] = 0;
    }
    return F.weights;
  }

  /**
   * Composes unit weights (null: none) into slot i of every face mesh (or of `only`): body deltas
   * scaled to this face, their normal deltas, and through the refs those of the fitted meshes.
   */
  #faceCompose(i, units, only = null) {
    const F = this.face, X = this.data.expr;
    F.slots[i] = units;
    const list = only ?? [...F.meshes.values()];
    if (!units && !list.some((e) => e.dyn)) return; // nothing was ever written
    const N = this.pos.length / 3;
    F.D ??= new Float32Array(N * 3);
    const D = F.D;
    for (const v of X.affected) D[3 * v] = D[3 * v + 1] = D[3 * v + 2] = 0;
    if (units) {
      for (const [name, w] of Object.entries(units)) {
        const u = X.byName.get(name);
        if (!u || !w) continue;
        const k = w * u.scale, idx = u.idx, d = u.d;
        for (let c = 0, o = 0; c < idx.length; c++, o += 3) {
          const j = 3 * idx[c];
          D[j] += k * d[o];
          D[j + 1] += k * d[o + 1];
          D[j + 2] += k * d[o + 2];
        }
      }
      const [sx, sy, sz] = F.scale;
      for (const v of X.affected) (D[3 * v] *= sx), (D[3 * v + 1] *= sy), (D[3 * v + 2] *= sz);
      if (units[EYE_PITCH]) this.#eyeRoll(D, units[EYE_PITCH]);
    }
    for (const e of list) {
      if (!e.dyn && !units) continue;
      const n = e.mesh.geometry.attributes.position.count;
      if (!e.dyn) {
        // First expression on this mesh: its slot buffer (A, B, normal A, normal B per vertex).
        const buffer = new THREE.InterleavedBuffer(new Float32Array(n * 12), 12).setUsage(THREE.DynamicDrawUsage);
        e.dyn = buffer;
        const g = e.mesh.geometry;
        ['xA', 'xB', 'xnA', 'xnB'].forEach((name, k) => g.setAttribute(name, new THREE.InterleavedBufferAttribute(buffer, 3, k * 3)));
        const m = e.mesh.material;
        if (!NODES) m.defines = { ...(m.defines ?? {}), FACE_DYN: '' }; // WebGL: the program with the slots
        m.needsUpdate = true; // WebGPU: new attributes, a new node build
      }
      const A = e.dyn.array;
      const po = 3 * i, no = 6 + 3 * i;
      if (e.body) {
        // Positions on the moved vertices, normals over the region around them.
        if (!units) {
          for (const v of X.regionVerts) for (let c = 0; c < 3; c++) A[12 * v + po + c] = A[12 * v + no + c] = 0;
        } else {
          for (const v of X.affected) for (let c = 0; c < 3; c++) A[12 * v + po + c] = D[3 * v + c];
          regionNormals(this.pos, D, X, this.data.weld, this.nor, A, no);
        }
      } else {
        const { ri, rw } = e.fit;
        const P = e.entry.pos, Nn = e.entry.nor;
        const moved = new Float32Array(P.length);
        for (let k = 0; k < n; k++) {
          let x = 0, y = 0, z = 0;
          if (units) for (let c = 0; c < 3; c++) {
            const w = rw[3 * k + c];
            if (!w) continue;
            const j = 3 * ri[3 * k + c];
            x += w * D[j];
            y += w * D[j + 1];
            z += w * D[j + 2];
          }
          A[12 * k + po] = x;
          A[12 * k + po + 1] = y;
          A[12 * k + po + 2] = z;
          moved[3 * k] = P[3 * k] + x;
          moved[3 * k + 1] = P[3 * k + 1] + y;
          moved[3 * k + 2] = P[3 * k + 2] + z;
        }
        if (units) {
          const out = new Float32Array(P.length);
          computeNormals(moved, e.fit.tris, e.fit.weld, out, new Float32Array(P.length));
          for (let j = 0; j < n; j++) for (let c = 0; c < 3; c++) A[12 * j + no + c] = out[3 * j + c] - Nn[3 * j + c];
        } else for (let j = 0; j < n; j++) for (let c = 0; c < 3; c++) A[12 * j + no + c] = 0;
      }
      e.dyn.needsUpdate = true;
    }
  }

  /**
   * Rolls the eyeballs up by deg on top of the body deltas D: a true rotation of each eye's helper
   * vertices about its center (the eye bone's pivot), which the eye meshes follow through their
   * refs. The eye units are linear deltas, exact only up to their own ~20 degrees.
   */
  #eyeRoll(D, deg) {
    const P = this.pos, a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    for (const [from, n] of this.data.expr.eyes) {
      let cy = 0, cz = 0;
      for (let v = from; v < from + n; v++) (cy += P[3 * v + 1]), (cz += P[3 * v + 2]);
      (cy /= n), (cz /= n);
      for (let v = from; v < from + n; v++) {
        const y = P[3 * v + 1] + D[3 * v + 1] - cy, z = P[3 * v + 2] + D[3 * v + 2] - cz;
        D[3 * v + 1] = cy + y * c + z * s - P[3 * v + 1]; // front (+z) toward up (+y)
        D[3 * v + 2] = cz - y * s + z * c - P[3 * v + 2];
      }
    }
  }

  /** After a change of shape: the face's size, the eyes' place, and both slots again. */
  #faceShape() {
    const F = this.face, X = this.data.expr;
    if (!F) return;
    const now = faceBox(this.pos, X.skin);
    F.scale = now.map((x, c) => x / X.baseBox[c]);
    F.U.s.set(...F.scale);
    if (X.eyeVerts.length) {
      F.eye.set(0, 0, 0);
      for (const v of X.eyeVerts) F.eye.x += this.pos[3 * v], (F.eye.y += this.pos[3 * v + 1]), (F.eye.z += this.pos[3 * v + 2]);
      F.eye.divideScalar(X.eyeVerts.length);
    }
    if (F.D) for (const i of [0, 1]) this.#faceCompose(i, F.slots[i]);
    this.#faceShow(FADE_S); // the age may have changed what is allowed
  }

  /** Every frame the face is drawn: crossfade, blinks and the eyes, as uniforms. */
  #faceTick() {
    const F = this.face;
    const now = performance.now();
    if (now - F.tickAt < 2) return; // once per frame (shadow passes draw it again)
    const dt = Math.min(0.1, (now - F.tickAt) / 1000);
    F.tickAt = now;
    const X = this.data.expr;
    const [wa, wb] = this.#faceWeights(now);
    // How closed / opened the lids already are, and how much the eyes are already turned.
    const unit = (name) => (F.slots[0]?.[name] ?? 0) * wa + (F.slots[1]?.[name] ?? 0) * wb;
    let eyesBusy = 0;
    for (const i of [0, 1]) for (const [u, w] of Object.entries(F.slots[i] ?? {})) if (X.eyeUnits.has(u) || u === EYE_PITCH) eyesBusy = Math.max(eyesBusy, (u === EYE_PITCH ? 1 : Math.abs(w)) * F.weights[i]);
    // Blink: about every 2-6 s (now and then twice), 0.24 s; only what the lids have left to close.
    const B = F.blink;
    let b = 0;
    if (B.on) {
      if (B.t0 < 0 && now >= B.next) B.t0 = now;
      if (B.t0 >= 0) {
        const t = (now - B.t0) / 1000;
        b = t < 0.07 ? t / 0.07 : t < 0.1 ? 1 : t < 0.24 ? 1 - ((t - 0.1) / 0.14) ** 0.8 : 0;
        if (t >= 0.24) {
          B.t0 = -1;
          B.next = now + (Math.random() < 0.12 ? 180 : 2000 + Math.random() * 4000);
        }
      }
    }
    const left = Math.max(0, Math.min(1.5, 1 - unit(X.blink.left) + 0.5 * unit(X.blink.openLeft)));
    const right = Math.max(0, Math.min(1.5, 1 - unit(X.blink.right) + 0.5 * unit(X.blink.openRight)));
    F.U.w.set(wa, wb, b * left, b * right);
    // Eyes: toward the viewer when near and in front of the face, else small idle glances.
    const L = F.look;
    let th = 0, tv = 0, found = false;
    const head = this.headIndex ??= this.boneIndex.get('head') ?? -1;
    const cam = L.target === 'camera' ? hooks.player?.eye?.() : L.target?.isVector3 ? L.target : null;
    if (cam && head >= 0) {
      const M = _m.multiplyMatrices(this.bones[head].matrixWorld, this.skeleton.boneInverses[head]);
      const eye = _v.copy(F.eye).applyMatrix4(M);
      const dist = eye.distanceTo(cam);
      const dir = _v2.subVectors(cam, eye).transformDirection(_m2.copy(M).invert());
      const yaw = (Math.atan2(dir.x, dir.z) * 180) / Math.PI, pitch = (Math.atan2(dir.y, Math.hypot(dir.x, dir.z)) * 180) / Math.PI;
      if (dist > 0.35 && dist < 7 && Math.abs(yaw) < 70 && pitch > -45 && pitch < 40) {
        th = Math.max(-X.lookDeg.right, Math.min(X.lookDeg.left, yaw));
        tv = Math.max(-X.lookDeg.down, Math.min(X.lookDeg.up, pitch));
        found = true;
      }
    }
    if (!found && L.target) {
      if (now > L.idleAt) {
        L.idleAt = now + 1200 + Math.random() * 2800;
        L.idleH = Math.random() < 0.5 ? 0 : (Math.random() - 0.5) * 12;
        L.idleV = (Math.random() - 0.5) * 5;
      }
      (th = L.idleH), (tv = L.idleV);
    }
    const k = 1 - Math.exp(-dt * 22); // quick, like a saccade
    L.h += (th - L.h) * k;
    L.v += (tv - L.v) * k;
    const free = 1 - Math.min(1, eyesBusy * 1.5);
    const r = (x, d) => Math.max(0, Math.min(1, x / d)) * free;
    F.U.l.set(r(L.h, X.lookDeg.left), r(-L.h, X.lookDeg.right), r(L.v, X.lookDeg.up), r(-L.v, X.lookDeg.down));
  }

  /** Matrix from a (non-bone) node's frame to the glTF scene's frame, as loaded. */
  #sceneSpace(o) {
    return this.frames.get(o) ?? new THREE.Matrix4();
  }

  /** Binds mesh `m` (skin weights for `names`) to the body's skeleton. */
  #adopt(m, names) {
    const map = names.map((n) => this.boneIndex.get(n) ?? 0);
    if (!map.every((v, i) => v === i) && m.geometry.attributes.skinIndex) {
      const g = m.geometry.clone();
      const a = g.attributes.skinIndex;
      for (let i = 0; i < a.array.length; i++) a.array[i] = map[a.array[i]] ?? 0;
      m.geometry = g;
    }
    // Relative bind: the mesh's rest frame in the body's frame (identity when they are siblings).
    m.bind(this.skeleton, this.bodySInv.clone().multiply(this.#sceneSpace(m)));
  }

  /** A fitted mesh entry: own position / normal arrays, the rest shared. */
  #fitted(mesh, fit) {
    const src = mesh.geometry;
    const geo = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(src.attributes)) if (k !== 'position' && k !== 'normal') geo.setAttribute(k, a);
    const pos = Float32Array.from(src.attributes.position.array);
    const nor = Float32Array.from(src.attributes.normal?.array ?? new Float32Array(pos.length));
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (src.index) geo.setIndex(src.index);
    mesh.geometry = geo;
    return { mesh, fit, pos, nor, acc: new Float32Array(pos.length) };
  }

  /** A mesh without fitting refs: per connected part, the body vertices nearest to it at rest. */
  #follower(m) {
    const geo = m.geometry.clone();
    m.geometry = geo;
    const pos = geo.attributes.position.array;
    const base = Float32Array.from(pos);
    const rel = this.bodySInv.clone().multiply(this.#sceneSpace(m)); // mesh -> body frame
    const n = pos.length / 3;
    const parent = new Int32Array(n).map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const idx = geo.index?.array;
    if (idx) for (let t = 0; t < idx.length; t += 3) for (const k of [1, 2]) parent[find(idx[t + k])] = find(idx[t]);
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(i);
    }
    const bp = this.data.basePos;
    const anchors = [];
    for (const verts of groups.values()) {
      const c = new THREE.Vector3();
      for (const i of verts) c.add(_v.fromArray(base, 3 * i));
      c.divideScalar(verts.length).applyMatrix4(rel);
      const best = [];
      for (let i = 0; i < bp.length / 3; i++) {
        const d = (bp[3 * i] - c.x) ** 2 + (bp[3 * i + 1] - c.y) ** 2 + (bp[3 * i + 2] - c.z) ** 2;
        if (best.length < 16 || d < best[best.length - 1][0]) {
          best.push([d, i]);
          best.sort((a, b) => a[0] - b[0]);
          if (best.length > 16) best.pop();
        }
      }
      anchors.push({ verts: Int32Array.from(verts), near: Int32Array.from(best.map((b) => b[1])) });
    }
    return { mesh: m, base, anchors, relInv: rel.clone().invert() };
  }

  // ---- applying a spec ----

  /**
   * Shape, skeleton, fitted meshes and materials from `spec` (a character entity field). Shape
   * and materials change at once; new clothes or hair load first. Resolves when all is done.
   * local: an edit made here (a slider): echoes of earlier edits are held back for a moment.
   */
  apply(spec = {}, { local = false } = {}) {
    if (this.disposed) return Promise.resolve(this);
    const now = performance.now();
    if (local) this.localUntil = now + LOCAL_HOLD;
    else if (now < (this.localUntil ?? 0)) {
      // An echo of an earlier slider position: apply the latest one once the drag settles.
      this.deferred = spec;
      clearTimeout(this.deferTimer);
      this.deferTimer = setTimeout(() => {
        const d = this.deferred;
        this.deferred = null;
        if (d) this.apply(d);
      }, this.localUntil - now + 20);
      return this.ready ?? Promise.resolve(this);
    }
    this.spec = spec;
    const full = resolveSpec(this.data, spec);
    this.full = full;
    // The expression is not part of the shape: an expression-only change bakes nothing below.
    if (this.face) {
      const e = spec?.expression;
      this.face.spec = normalizeExpression(this.data.expr, e, e?.intensity);
    }
    const known = this.data.proxyByName;
    const wanted = [...new Set([...full.always, full.eyelashes, full.eyebrows, full.hair, ...full.clothes].filter((n) => n && (!known.size || known.has(n))))];
    const missing = wanted.filter((n) => !this.proxies.has(n));
    // Shape now with what is loaded; what arrives later is fitted then.
    this.#setProxies(wanted.filter((n) => this.proxies.has(n)));
    const youngWanted = this.#shape(full);
    this.#materials(full);
    if (this.face) this.#faceShow(spec?.expression?.fade ?? FADE_S);
    const waits = missing.map((n) => loadProxy(this.data, n).catch(() => null));
    if (youngWanted) waits.push(loadYoung(this.data));
    if (!waits.length) return (this.ready = Promise.resolve(this));
    const token = (this.token = {});
    this.ready = Promise.all(waits).then((list) => {
      if (this.disposed || this.token !== token) return this;
      list.forEach((p) => p?.fit && this.#addProxy(p));
      this.#setProxies(wanted.filter((n) => this.proxies.has(n)));
      this.keys.shape = null; // refit everything, with the new meshes
      this.#shape(this.full);
      this.keys.mat = null;
      this.#materials(this.full);
      return this;
    });
    return this.ready;
  }

  /** Bakes the shape. Returns true if it wants targets that are not loaded yet (children). */
  #shape(full) {
    const weights = targetWeights(this.data.modifiers, full.modifiers, { unrealistic: full.unrealistic });
    const targets = this.data.targets;
    const list = [];
    let missing = false;
    for (const [n, w] of weights) {
      if (targets.has(n)) list.push([n, w]);
      else if (this.data.youngFile && /(child|baby)/.test(n)) missing = true;
    }
    list.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const key = list.map(([n, w]) => `${n}:${w.toFixed(5)}`).join('|') + '#' + [...this.proxies.keys()].join(',');
    if (key === this.keys.shape) return missing;
    this.keys.shape = key;
    const t0 = performance.now();
    // 1. body vertices
    const pos = this.pos;
    pos.set(this.data.basePos);
    for (const [name, w] of list) {
      const { idx, d, scale } = targets.get(name);
      const k = w * scale;
      for (let c = 0, o = 0; c < idx.length; c++, o += 3) {
        const i = idx[c] * 3;
        pos[i] += k * d[o];
        pos[i + 1] += k * d[o + 1];
        pos[i + 2] += k * d[o + 2];
      }
    }
    computeNormals(pos, this.data.triangles, this.data.weld, this.nor, this.acc);
    const g = this.body.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.normal.needsUpdate = true;
    // 2. skeleton
    this.#refitSkeleton(weights);
    // 3. fitted meshes
    for (const p of this.parts) this.#refit(p);
    for (const p of this.proxies.values()) this.#refit(p);
    for (const f of this.followers) this.#refitFollower(f);
    this.#underHat();
    this.#crotchFit();
    // 4. bounds, feet on the ground
    this.#ground();
    this.body.boundingBox = this.body.boundingSphere = null;
    // 5. the face: its size, and the expression showing recomposed on the new shape
    this.#faceShape();
    softInvalidate(this); // soft tissue regions measured again on the new shape (soft.js)
    this.timing = performance.now() - t0;
    this.#scheduleClips();
    return missing;
  }

  #refitSkeleton(weights) {
    const J = this.data.joints;
    const heads = this.heads;
    for (let i = 0; i < this.bones.length; i++) {
      const h = J.bones?.[this.bones[i].name]?.head;
      if (h) (heads[3 * i] = h[0]), (heads[3 * i + 1] = h[1]), (heads[3 * i + 2] = h[2]);
    }
    for (const [target, w] of weights) {
      const d = J.deltas?.[target];
      if (!d) continue;
      for (const name in d) {
        const i = this.boneIndex.get(name);
        if (i === undefined) continue;
        const v = d[name];
        heads[3 * i] += w * v[0];
        heads[3 * i + 1] += w * v[1];
        heads[3 * i + 2] += w * v[2];
      }
    }
    // Rest matrices top-down (scene frame): parent * T(local) * R(rest) * S(rest).
    const S = (this.S ??= this.bones.map(() => new THREE.Matrix4()));
    const inv = new THREE.Matrix4();
    const boneInverses = this.bones.map(() => new THREE.Matrix4());
    for (const i of this.order) {
      const b = this.bones[i];
      const pi = b.parent?.isBone ? this.boneIndex.get(b.parent.name) : undefined;
      const parentS = pi !== undefined ? S[pi] : b.parent ? this.#sceneSpace(b.parent) : new THREE.Matrix4();
      const r = this.rest[i];
      const p = this.restPos?.[i] ?? (this.restPos ??= this.bones.map(() => new THREE.Vector3()))[i];
      if (this.hasJoint[i]) p.set(heads[3 * i], heads[3 * i + 1], heads[3 * i + 2]).applyMatrix4(inv.copy(parentS).invert());
      else p.copy(r.p);
      if (i !== this.hips || !this.playing()) b.position.copy(p); // the playing hips track owns its position
      S[i].copy(parentS).multiply(_m.compose(p, r.q, r.s));
      // inverse bind relative to the body mesh: (body^-1 * bone)^-1 = bone^-1 * body
      boneInverses[i].copy(S[i]).invert().multiply(this.bodyS);
    }
    for (let k = 0; k < (this.crotch?.helpers.length ?? 0); k++) boneInverses.push(boneInverses[this.crotch.pelvis].clone()); // crotch helpers: the pelvis' (skin-fix.js)
    // A new array: anims.js caches retargeted clips per boneInverses array, so this one gets
    // its own clips (see refreshClips).
    this.skeleton.boneInverses = boneInverses;
  }

  /** The crotch fix's weights measured on this shape and these clothes (skin-fix.js). */
  #crotchFit() {
    if (!this.crotch) return;
    const C = this.data.crotch;
    const head = (i) => new THREE.Vector3(this.heads[3 * i], this.heads[3 * i + 1], this.heads[3 * i + 2]).applyMatrix4(this.bodySInv);
    crotchFit(C, this.body, this.pos, [head(C.legL), head(C.legR), head(C.top)], [...this.proxies.values()]);
  }

  /** True while the mixer plays something (the hips position comes from the clip then). */
  playing() {
    return this.mixer._nActiveActions > 0;
  }

  /** Refits a fitted mesh from its references to the current body. */
  #refit(p) {
    const { ri, rw, ro, scale: sc, hasRefs } = p.fit;
    const V = this.pos;
    const out = p.pos;
    if (hasRefs) {
      let sx = 1, sy = 1, sz = 1;
      if (sc) {
        // offsets scale with the body's size along each axis: now / when the proxy was made
        const f = (r, axis) => {
          if (!r) return 1;
          const [a, b, den] = r;
          return den > 0 ? Math.abs(V[3 * a + axis] - V[3 * b + axis]) / den : 1;
        };
        sx = f(sc.x, 0);
        sy = f(sc.y, 1);
        sz = f(sc.z, 2);
      }
      const n = out.length / 3;
      for (let k = 0; k < n; k++) {
        const a = 3 * ri[3 * k], b = 3 * ri[3 * k + 1], c = 3 * ri[3 * k + 2];
        const wa = rw[3 * k], wb = rw[3 * k + 1], wc = rw[3 * k + 2];
        out[3 * k] = wa * V[a] + wb * V[b] + wc * V[c] + ro[3 * k] * sx;
        out[3 * k + 1] = wa * V[a + 1] + wb * V[b + 1] + wc * V[c + 1] + ro[3 * k + 1] * sy;
        out[3 * k + 2] = wa * V[a + 2] + wb * V[b + 2] + wc * V[c + 2] + ro[3 * k + 2] * sz;
      }
    }
    computeNormals(out, p.fit.tris, p.fit.weld, p.nor, p.acc);
    const g = p.mesh.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.normal.needsUpdate = true;
    p.mesh.boundingBox = p.mesh.boundingSphere = null;
  }

  /**
   * Hair under a hat: most community hats name no skin to hide, so hair would poke through the
   * crown. Hair triangles above the hat's lower edge go; what hangs below it stays.
   */
  #underHat() {
    const hats = [...this.proxies.values()].filter((p) => p.data.slot === 'hat' && !p.material.transparent);
    for (const h of this.proxies.values()) {
      if (h.data.kind !== 'hair' || !h.fullIndex) continue;
      const src = (h.layerIndex ?? h.fullIndex).array;
      let index = h.layerIndex ?? h.fullIndex;
      if (hats.length) {
        let edge = Infinity;
        for (const hat of hats) for (let i = 1; i < hat.pos.length; i += 3) if (hat.pos[i] < edge) edge = hat.pos[i];
        edge += 0.012;
        const y = h.pos;
        const out = new (src.constructor)(src.length);
        let n = 0;
        for (let t = 0; t < src.length; t += 3) {
          if (y[3 * src[t] + 1] > edge && y[3 * src[t + 1] + 1] > edge && y[3 * src[t + 2] + 1] > edge) continue;
          (out[n++] = src[t]), (out[n++] = src[t + 1]), (out[n++] = src[t + 2]);
        }
        if (n !== src.length) index = new THREE.BufferAttribute(out.slice(0, n), 1);
      }
      if (h.mesh.geometry.index !== index) h.mesh.geometry.setIndex(index);
    }
  }

  #refitFollower(f) {
    const pos = f.mesh.geometry.attributes.position.array;
    const B = this.data.basePos, V = this.pos;
    for (const a of f.anchors) {
      let dx = 0, dy = 0, dz = 0;
      for (const i of a.near) {
        dx += V[3 * i] - B[3 * i];
        dy += V[3 * i + 1] - B[3 * i + 1];
        dz += V[3 * i + 2] - B[3 * i + 2];
      }
      const k = 1 / a.near.length;
      _v.set(dx * k, dy * k, dz * k).transformDirection(_m.copy(f.relInv)).multiplyScalar(Math.hypot(dx * k, dy * k, dz * k));
      for (const i of a.verts) {
        pos[3 * i] = f.base[3 * i] + _v.x;
        pos[3 * i + 1] = f.base[3 * i + 1] + _v.y;
        pos[3 * i + 2] = f.base[3 * i + 2] + _v.z;
      }
    }
    f.mesh.geometry.attributes.position.needsUpdate = true;
    f.mesh.boundingBox = f.mesh.boundingSphere = null;
  }

  /** Feet on y = 0 (rest pose, shoes included), pelvis over the origin; updates size. */
  #ground() {
    const box = new THREE.Box3();
    const [h0, h1] = this.data.hidden ?? [Infinity, Infinity];
    const add = (arr, skipHidden) => {
      for (let i = 0; i < arr.length; i += 3) {
        if (skipHidden && i >= 3 * h0 && i < 3 * h1) continue;
        box.expandByPoint(_v.set(arr[i], arr[i + 1], arr[i + 2]));
      }
    };
    add(this.pos, true);
    for (const p of this.proxies.values()) add(p.pos, false);
    box.applyMatrix4(this.bodyS); // body frame -> scene frame (the scene node itself only moves)
    box.getSize(this.size);
    const c = this.hips >= 0 && this.hasJoint[this.hips] ? new THREE.Vector3(this.heads[3 * this.hips], 0, this.heads[3 * this.hips + 2]) : box.getCenter(new THREE.Vector3());
    this.scene.position.set(-c.x, -box.min.y, -c.z);
  }

  // ---- proxies ----

  #addProxy(data) {
    if (this.proxies.has(data.name)) return;
    const geo = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(data.geo.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'skinIndex') geo.setAttribute(k, a);
    if (data.skinIndex) geo.setAttribute('skinIndex', data.skinIndex);
    const pos = Float32Array.from(data.geo.attributes.position.array);
    const nor = new Float32Array(pos.length);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (data.geo.index) geo.setIndex(data.geo.index);
    const X = this.data.expr;
    const faced = !!(this.face && fitMoved(X, data.fit)); // brows, lashes, beards...: the face moves them
    // (clothes: a node material under WebGPU, for their depth; see clothOffset)
    const material = faced ? faceMaterial(data.material, this.face.U) : FaceNodeMaterial && data.kind === 'clothes' ? nodeCopy(data.material) : data.material.clone();
    const mesh = new THREE.SkinnedMesh(geo, material);
    mesh.name = data.name;
    mesh.castShadow = !material.transparent;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = material.transparent ? 2 : 0; // brows, lashes and lenses after the skin
    // a sibling of the body with the same frame: bind matrix identity
    this.body.parent.add(mesh);
    mesh.position.copy(this.body.position);
    mesh.quaternion.copy(this.body.quaternion);
    mesh.scale.copy(this.body.scale);
    mesh.bind(this.skeleton, new THREE.Matrix4());
    if (this.crotch && data.fit?.hasRefs) crotchSkin(mesh); // (weights fitted with the body's, #crotchFit)
    const entry = { data, fit: data.fit, mesh, pos, nor, acc: new Float32Array(pos.length), material, baseMap: material.map, baseColor: material.color.clone(), fullIndex: geo.index };
    this.proxies.set(data.name, entry);
    if (faced) this.#faceAdd(mesh, entry, fittedStreams(X, `proxy:${data.name}`, data.fit));
  }

  /** Keeps exactly the proxies `names` (loaded ones); hides body faces under the clothes. */
  #setProxies(names) {
    const keep = new Set(names);
    let changed = false;
    // Dropped ones go (their shared data stays cached, so switching back is quick).
    for (const [name, p] of [...this.proxies]) {
      if (keep.has(name)) continue;
      this.#faceRemove(p.mesh);
      p.mesh.removeFromParent();
      p.mesh.geometry.dispose();
      p.material.dispose();
      this.proxies.delete(name);
      changed = true;
    }
    // Only what you cannot see through hides what is under it (not lace, lenses or hair): the
    // asset's own list on opaque garments, and the cover measured where the cloth is opaque.
    const opaque = (p) => !p.material.transparent && !(p.material.alphaTest > 0);
    const hiders = [...this.proxies.values()].filter((p) => (p.fit.hide?.length && opaque(p)) || p.fit.cover);
    const key = [...this.proxies.values()].map((p) => p.data.name).sort().join(',');
    if (key !== this.keys.hidden) {
      this.keys.hidden = key;
      const nBody = this.pos.length / 3;
      const mask = (p) => {
        if (!p.fit.hideSet) {
          p.fit.hideSet = new Uint8Array(nBody);
          if (opaque(p)) for (const v of p.fit.hide ?? []) p.fit.hideSet[v] = 1;
          if (p.fit.cover) for (let v = 0; v < nBody; v++) if (p.fit.cover[v]) p.fit.hideSet[v] = 1;
        }
        return p.fit.hideSet;
      };
      // a face goes when all its corners are covered (no holes at the edges)
      const cut = (src, gone) => {
        const out = new (src.constructor)(src.length);
        let n = 0;
        for (let t = 0; t < src.length; t += 3) {
          if (gone[src[t]] && gone[src[t + 1]] && gone[src[t + 2]]) continue;
          (out[n++] = src[t]), (out[n++] = src[t + 1]), (out[n++] = src[t + 2]);
        }
        return n === src.length ? null : new THREE.BufferAttribute(out.slice(0, n), 1);
      };
      // The body under the clothes.
      if (!hiders.length || !this.fullIndex) this.body.geometry.setIndex(this.fullIndex);
      else {
        const gone = new Uint8Array(nBody);
        for (const p of hiders) { const s = mask(p); for (let v = 0; v < nBody; v++) if (s[v]) gone[v] = 1; }
        this.body.geometry.setIndex(cut(this.fullIndex.array, gone) ?? this.fullIndex);
      }
      // Layers: what a higher layer covers of a lower one goes too (the waistband under a
      // shirt, boot shafts under trousers, hair under a hat). A vertex is covered when every
      // body vertex it hangs on is. Higher layers also draw in front where two touch.
      const order = [...this.proxies.values()].sort((a, b) => a.data.layer - b.data.layer);
      order.forEach((p, rank) => {
        clothOffset(p.material, p.data.kind === 'clothes' ? rank + 1 : 0);
        if (!p.fullIndex) return;
        const above = hiders.filter((q) => q !== p && q.data.layer > p.data.layer);
        p.layerIndex = p.fullIndex;
        if (!above.length || !p.fit.hasRefs) return void p.mesh.geometry.setIndex(p.fullIndex);
        const gone = new Uint8Array(nBody);
        for (const q of above) { const s = mask(q); for (let v = 0; v < nBody; v++) if (s[v]) gone[v] = 1; }
        const { ri, rw } = p.fit;
        const n = p.pos.length / 3;
        const covered = new Uint8Array(n);
        for (let k = 0; k < n; k++) {
          let all = 1;
          for (let c = 0; c < 3; c++) if (rw[3 * k + c] > 0.02 && !gone[ri[3 * k + c]]) { all = 0; break; }
          covered[k] = all;
        }
        p.layerIndex = cut(p.fullIndex.array, covered) ?? p.fullIndex;
        p.mesh.geometry.setIndex(p.layerIndex);
      });
    }
    if (changed) this.keys.shape = null;
  }

  // ---- materials ----

  /**
   * Skin: a texture id (its ethnicity, in the variant for the body's gender and age, so an older
   * face gets an older skin), or a tone id / "#rrggbb" (the closest-toned texture for that gender
   * and age, tinted to the tone). Eyes: an id or "#rrggbb" (nearest eye color). Hair color: the
   * hair and brows recolored from a grey copy of their texture.
   */
  #materials(full) {
    const S = this.data.skins;
    const mods = this.data.modifiers;
    const gender = findModifierIn(mods, /Gender$/);
    const age = findModifierIn(mods, /Age$/);
    const male = gender ? full.modifiers[gender.id] >= 0.5 : this.full.base === 'john';
    const years = age ? ageYears(mods, full.modifiers[age.id]) : 25;
    const ageBucket = years < 40 ? 'young' : years < 62 ? 'middleage' : 'old';
    const key = `${full.skin}|${male}|${ageBucket}|${full.eyes}|${full.hair_color}|${[...this.proxies.keys()].join(',')}|${JSON.stringify(full.tints ?? {})}`;
    if (key === this.keys.mat) return;
    this.keys.mat = key;
    const textures = S.list.filter((t) => t.texture);
    const sex = male ? 'male' : 'female';
    let tex = null, tint = null;
    const chosen = S.list.find((t) => t.id === full.skin);
    if (chosen?.texture) {
      tex = textures.find((t) => t.ethnicity && t.ethnicity === chosen.ethnicity && t.gender === sex && t.age === ageBucket) ?? chosen;
      if (tex.color && tex.color.toLowerCase() !== '#ffffff') tint = linear(tex.color);
    } else {
      const tone = chosen?.color ?? chosen?.swatch ?? (HEX.test(full.skin ?? '') ? full.skin : null);
      if (tone) {
        // the photo skin closest in tone (for this gender and age), tinted the rest of the way
        const want = linear(tone);
        const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        const pool = textures.filter((t) => t.gender === sex && t.age === ageBucket);
        tex = (pool.length ? pool : textures).reduce((best, t) => (!best || Math.abs(lum(linear(t.swatch)) - lum(want)) < Math.abs(lum(linear(best.swatch)) - lum(want)) ? t : best), null);
        tint = tex ? ((c) => new THREE.Color(want.r / Math.max(0.005, c.r), want.g / Math.max(0.005, c.g), want.b / Math.max(0.005, c.b)))(linear(tex.swatch)) : want;
      }
    }
    const m = this.skinMaterial;
    if (tex?.texture) {
      loadTex(characterBase() + tex.texture).then((t) => {
        if (!t || this.disposed || this.keys.mat !== key) return;
        if (m.map !== t) (m.map = t), (m.needsUpdate = true);
        m.color.copy(tint ?? new THREE.Color(1, 1, 1));
      });
    } else if (!tex) {
      if (m.map) (m.map = null), (m.needsUpdate = true);
      m.color.copy(tint ?? this.baseSkinColor);
    }
    // Eyes
    const eyes = S.eyes ?? [];
    let eye = eyes.find((e) => e.id === full.eyes);
    if (!eye && HEX.test(full.eyes ?? '')) {
      const w = linear(full.eyes);
      const d = (e) => ((c) => (c.r - w.r) ** 2 + (c.g - w.g) ** 2 + (c.b - w.b) ** 2)(linear(e.swatch));
      eye = eyes.reduce((b, e) => (!b || d(e) < d(b) ? e : b), null);
    }
    if (eye?.texture) {
      loadTex(characterBase() + eye.texture).then((t) => {
        if (!t || this.disposed || this.keys.mat !== key) return;
        for (const em of this.eyeMaterials) if (em.map !== t) (em.map = t), (em.needsUpdate = true);
      });
    }
    // Hair color (hair, brows, beards) and the tint of each piece of clothing: the color
    // multiplies a grey copy of the texture, so folds, seams and strands stay.
    for (const p of this.proxies.values()) {
      const tint = HAIRY.test(p.data.slot ?? p.data.kind ?? '') ? full.hair_color : p.data.kind === 'clothes' ? full.tints?.[p.data.name] : null;
      const mat = p.material;
      const neutral = tint && p.baseMap ? neutralTexture(p.baseMap) : null;
      const map = neutral ?? p.baseMap;
      if (mat.map !== map) (mat.map = map), (mat.needsUpdate = true);
      if (tint && (neutral || !p.baseMap)) mat.color.set(tint);
      else mat.color.copy(p.baseColor);
    }
  }

  // ---- animations ----

  #scheduleClips() {
    if (!this.clipsReady) return; // the first set is made by instantiateCharacter
    clearTimeout(this.clipTimer);
    this.clipTimer = setTimeout(() => this.refreshClips(), CLIP_DELAY);
  }

  /**
   * Retargets the library clips onto the current skeleton (measured in the rest pose, the root
   * detached and unscaled, as anims.js expects). The first call fills `clips`; later calls
   * write the new keys into the same clip objects (and their in-place copies), so playing
   * actions just carry on, and forget their measured strides.
   */
  async refreshClips() {
    if (this.disposed) return this.clips;
    const root = this.root;
    const parent = root.parent;
    const saved = { p: root.position.clone(), q: root.quaternion.clone(), s: root.scale.clone() };
    const pose = this.bones.map((b) => [b.position.clone(), b.quaternion.clone(), b.scale.clone()]);
    const token = (this.clipToken = {});
    let fresh = [];
    try {
      parent?.remove(root);
      root.position.set(0, 0, 0);
      root.quaternion.identity();
      root.scale.setScalar(1);
      this.bones.forEach((b, i) => {
        b.position.copy(this.restPos?.[i] ?? this.rest[i].p);
        b.quaternion.copy(this.rest[i].q);
        b.scale.copy(this.rest[i].s);
      });
      root.updateMatrixWorld(true);
      this.skeleton.boneInverses = this.skeleton.boneInverses.map((m) => m.clone()); // fresh cache key
      fresh = await libraryClips({ root, mixer: this.mixer, clips: [] }, { kinds: CHARACTER_CLIPS });
      // Ground speed of the walk and run on this body (legs changed, stride changed): measured
      // here, unscaled; entities.js reads it (anim.natural) to keep the feet planted.
      for (const n of fresh) if (n.name === 'walk' || n.name === 'run') n.userData.natural = naturalSpeed(root, this.mixer, inPlace(n, root));
    } catch (err) {
      console.warn('[character] clips', err);
    } finally {
      root.position.copy(saved.p);
      root.quaternion.copy(saved.q);
      root.scale.copy(saved.s);
      this.bones.forEach((b, i) => {
        b.position.copy(i === this.hips ? pose[i][0] : this.restPos?.[i] ?? pose[i][0]);
        b.quaternion.copy(pose[i][1]);
        b.scale.copy(pose[i][2]);
      });
      if (parent && !this.disposed) parent.add(root);
    }
    if (token !== this.clipToken || this.disposed) return this.clips;
    if (!this.clipsReady) {
      this.clips.push(...fresh);
      this.clipsReady = true;
      for (const n of fresh) if (n.userData.natural) this.natural.set(n, n.userData.natural);
      return this.clips;
    }
    // Registry clips someone put on this body (emotes, clip: "cmu/..."): fitted to the new shape too.
    for (const s of this.clips.filter((c) => c.userData?.registry)) {
      const n = await registryClip({ root, mixer: this.mixer }, s.userData.registry, { looped: !!s.userData.looped }).catch(() => null);
      if (n && n !== s && !this.disposed) copyKeys(s, n);
    }
    if (token !== this.clipToken || this.disposed) return this.clips;
    for (const n of fresh) {
      const s = this.clips.find((c) => c.name === n.name);
      if (!s) {
        this.clips.push(n);
        continue;
      }
      if (n.userData.natural) this.natural.set(s, n.userData.natural);
      copyKeys(s, n);
      copyKeys(inPlace(s, root), inPlace(n, root));
      forgetStride(s);
      forgetStride(inPlace(s, root));
    }
    return this.clips;
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.clipTimer);
    clearTimeout(this.deferTimer);
    this.mixer.stopAllAction();
    this.body.geometry.dispose();
    this.skinMaterial.dispose();
    for (const p of [...this.proxies.values(), ...this.parts]) {
      p.mesh.geometry.dispose();
      if (p.material) p.material.dispose();
    }
    for (const f of this.followers) f.mesh.geometry.dispose();
    this.eyeMaterials.forEach((m) => m.dispose());
    this.partMaterials?.forEach((m) => m.dispose());
    liveCharacters.delete(this);
    softDispose(this);
  }
}

const findModifierIn = (mods, re) => mods.list.find((m) => re.test(m.id)) ?? null;

function copyKeys(dst, src) {
  if (dst.tracks.length !== src.tracks.length) return;
  dst.tracks.forEach((t, i) => {
    const s = src.tracks[i];
    if (t.name !== s.name || t.values.length !== s.values.length || t.times.length !== s.times.length) return;
    t.values.set(s.values);
    t.times.set(s.times);
  });
}

const depth = (o) => {
  let d = 0;
  for (let p = o.parent; p; p = p.parent) d++;
  return d;
};

/**
 * A character from a spec { base: 'john' | 'jane', modifiers, skin, eyes, hair, hair_color,
 * eyebrows, clothes: ["name" | { id, color }], unrealistic } (omitted fields come from the preset). Resolves to { root, mixer, clips,
 * size, apply(spec), dispose(), timing } like instantiateModel(): root stands on y = 0 at the
 * origin, clips are the library's idle / walk / run / talk / sit on this body.
 */
export async function instantiateCharacter(spec = {}) {
  const data = await characterData();
  const c = new Character(data);
  await c.apply(spec);
  await c.refreshClips();
  softAttach(c); // soft tissue (soft.js; dev mode only)
  return c;
}
