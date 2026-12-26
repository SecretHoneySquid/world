#!/usr/bin/env node
// Builds the parametric human assets in data/characters/mh/ from MakeHuman's CC0 data.
// Output format: tools/characters/FORMAT.md. Run with `npm run build:characters`.
//
//   node tools/characters/build.mjs            fetch what is missing, then build
//   node tools/characters/build.mjs --offline  build from data/characters/src/ only
//   node tools/characters/build.mjs --fresh    rebuild every wardrobe item (ignore the cache)
//   node tools/characters/build.mjs --expressions  only (re)bake the face expressions into the
//                                              current data/characters/mh/ (seconds; see lib/expressions.mjs)
//
// Sources: MakeHuman's CC0 data (lib/sources.mjs), MakeHuman's asset packs, CC0 and CC-BY
// (lib/packs.mjs), and anything dropped into data/characters/inbox/. Nothing here needs
// Blender or native modules. The plausibility limits come from limits.json (analyze.mjs).

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchMakeHuman, fetchMpfb, fetchSystemAssets, fetchExpressions, MAKEHUMAN, MPFB, SYSTEM_ASSETS, EXPRESSIONS } from './lib/sources.mjs';
import { parseObj, groupVertices, parseTarget, indexTargets, parseMhclo, parseMhmat } from './lib/mh.mjs';
import { readImage, fit, hasAlpha, encodeJpeg, encodePng, averageColor } from './lib/images.mjs';
import { writeSkinnedGlb, vertexNormals } from './lib/glb.mjs';
import { TriangleGrid } from './lib/surface.mjs';
import { ASSET_PACKS, fetchAssetPacks, findMhclo, headerInfo, normalizeLicense } from './lib/packs.mjs';
import { applyLimits } from './lib/limits.mjs';
import { bakeUnits, readMhpose, writeExpressions } from './lib/expressions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.join(ROOT, 'data', 'characters', 'src');
const FINAL = path.join(ROOT, 'data', 'characters', 'mh');
const OUT = `${FINAL}.building`; // swapped in at the end, so a running game keeps its data meanwhile
const INBOX = path.join(ROOT, 'data', 'characters', 'inbox');
const CACHE = path.join(ROOT, 'data', 'characters', 'cache');
const OFFLINE = process.argv.includes('--offline');
const FRESH = process.argv.includes('--fresh');
const ONLY_EXPRESSIONS = process.argv.includes('--expressions'); // re-bake expressions into FINAL, nothing else
const PROXY_VERSION = 3; // bump when the proxy output changes: cached items are rebuilt
const MAX_PROXY_VERTS = 60000;

// ---- what goes in ---------------------------------------------------------------------------

const UNIT = 0.1; // MakeHuman decimeters -> meters
const SKIP_GROUPS = new Set(['genitals']); // modeling_modifiers.json groups left out
// Kept helper geometry (appended after the body vertices, never drawn): the eyes, teeth and
// tongue proxies are fitted to it and face targets move it.
const KEEP_HELPERS = ['helper-tongue', 'helper-l-eye', 'helper-r-eye', 'helper-lower-teeth', 'helper-upper-teeth'];
const YOUNG = new Set(['baby', 'child']); // macro targets for ages under 25 go to the optional young pack

// Wardrobe: every .mhclo of these folders of the system assets pack, of the asset packs in
// lib/packs.mjs and of data/characters/inbox/ (see "8. wardrobe").
const SYSTEM_KINDS = ['clothes', 'hair', 'eyebrows', 'eyelashes'];
// Built into body.glb (with refit refs in proxies/<name>.json, no separate GLB).
const BUILTIN = [
  ['eyes', 'eyes', 'eyes/high-poly/'],
  ['teeth', 'teeth', 'teeth/teeth_base/'],
  ['tongue', 'tongue', 'tongue/tongue01/'],
];
const SKINS = [];
for (const age of ['young', 'middleage', 'old']) for (const eth of ['caucasian', 'african', 'asian']) for (const g of ['male', 'female']) SKINS.push(`${age}_${eth}_${g}`);
const EYE_COLORS = ['brown', 'brownlight', 'blue', 'lightblue', 'deepblue', 'bluegreen', 'green', 'grey', 'ice'];

const TEX = { clothes: 1024, normal: 1024, packNormal: 512, hair: 1024, small: 512, skin: 1024, eye: 512, teeth: 512, tongue: 256, thumb: 128 };

const log = (...a) => console.log('[characters]', ...a);
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const round = (v, d = 5) => Math.round(v * 10 ** d) / 10 ** d;

// ---- 1. sources ---------------------------------------------------------------------------------

const wanted = [
  ...SYSTEM_KINDS.map((k) => `${k}/`),
  ...BUILTIN.map(([, , f]) => f),
  'eyes/materials/',
  ...SKINS.map((s) => `skins/${s}/`),
  'packs/makehuman_system_assets.json',
];
let mh, mpfb, sys;
if (OFFLINE) {
  mh = { dir: path.join(SRC, 'makehuman', 'makehuman', 'data'), commit: 'offline' };
  mpfb = { dir: path.join(SRC, 'mpfb2'), commit: MPFB.commit };
  sys = { dir: path.join(SRC, 'system_assets'), url: SYSTEM_ASSETS.urls[0] };
} else {
  mh = fetchMakeHuman(SRC, log);
  mpfb = ONLY_EXPRESSIONS ? null : await fetchMpfb(SRC, log);
  sys = ONLY_EXPRESSIONS ? null : await fetchSystemAssets(SRC, wanted, log);
}
const expr = await fetchExpressions(SRC, log, { offline: OFFLINE });
const packDirs = ONLY_EXPRESSIONS ? [] : await fetchAssetPacks(SRC, ASSET_PACKS, log, { offline: OFFLINE });
log('sources ready', elapsed());
if (!ONLY_EXPRESSIONS) {
  await fsp.rm(OUT, { recursive: true, force: true });
  for (const d of ['', 'proxies', 'skins', 'eyes', 'presets']) await fsp.mkdir(path.join(OUT, d), { recursive: true });
}

// ---- 2. base mesh and vertex layout -------------------------------------------------------------

const base = parseObj(fs.readFileSync(path.join(mh.dir, '3dobjs', 'base.obj'), 'utf8'));
const groups = groupVertices(base);
const MH_N = base.vertexCount;
const bodyVerts = [...groups.body].sort((a, b) => a - b);
const BODY_N = bodyVerts.length;
if (bodyVerts[BODY_N - 1] !== BODY_N - 1) throw new Error('expected the body to be the first vertices of hm08');

// MakeHuman vertex -> kept vertex index (body first, then the kept helpers), -1 if dropped.
const mhToKept = new Int32Array(MH_N).fill(-1);
let kept = 0;
for (const v of bodyVerts) mhToKept[v] = kept++;
const helperRanges = {};
for (const g of KEEP_HELPERS) {
  const vs = [...groups[g]].sort((a, b) => a - b);
  helperRanges[g] = [kept, vs.length];
  for (const v of vs) mhToKept[v] = kept++;
}
const KEPT_N = kept;
const keptToMh = new Int32Array(KEPT_N);
for (let v = 0; v < MH_N; v++) if (mhToKept[v] >= 0) keptToMh[mhToKept[v]] = v;

// Body faces -> glTF vertices: the canonical copy of each body vertex keeps its MakeHuman
// index; other UV seam copies are appended after the helpers.
const firstVt = new Int32Array(MH_N).fill(-1);
const dupKey = new Map(); // "v/vt" -> gl index
const dups = []; // [glIndex, mhVertex, vt]
const bodyTris = []; // gl indices
const bodyTrisMh = []; // MakeHuman indices (for surface queries)
for (const f of base.faces) {
  if (f.group !== 'body') continue;
  const gl = f.v.map((v, k) => {
    const vt = f.vt[k];
    if (firstVt[v] < 0) firstVt[v] = vt;
    if (firstVt[v] === vt) return mhToKept[v];
    const key = `${v}/${vt}`;
    if (!dupKey.has(key)) {
      dupKey.set(key, KEPT_N + dups.length);
      dups.push([KEPT_N + dups.length, v, vt]);
    }
    return dupKey.get(key);
  });
  for (let k = 1; k + 1 < gl.length; k++) {
    bodyTris.push(gl[0], gl[k], gl[k + 1]);
    bodyTrisMh.push([f.v[0], f.v[k], f.v[k + 1]]);
  }
}
const GL_N = KEPT_N + dups.length;
const glToMh = new Int32Array(GL_N);
for (let i = 0; i < KEPT_N; i++) glToMh[i] = keptToMh[i];
for (const [g, v] of dups) glToMh[g] = v;
const mhToGl = new Map(); // MakeHuman vertex -> all its gl copies
for (let g = 0; g < GL_N; g++) {
  const v = glToMh[g];
  if (!mhToGl.has(v)) mhToGl.set(v, []);
  mhToGl.get(v).push(g);
}
const weld = new Uint32Array(GL_N);
for (let g = 0; g < GL_N; g++) weld[g] = mhToKept[glToMh[g]];

// Coordinates: meters, Y up, +Z forward (MakeHuman's axes), the ground under the feet at y = 0.
const cube = (name) => [...groups[name]];
const meanOf = (vs, arr = base.v) => [0, 1, 2].map((d) => vs.reduce((s, v) => s + arr[v * 3 + d], 0) / vs.length);
const GROUND_Y = meanOf(cube('joint-ground'))[1];
const toGl = (p) => [p[0] * UNIT, (p[1] - GROUND_Y) * UNIT, p[2] * UNIT];
const mhPos = (v) => [base.v[v * 3], base.v[v * 3 + 1], base.v[v * 3 + 2]];
const glPosOfMh = (v) => toGl(mhPos(v));

const bodyPositions = new Float32Array(GL_N * 3);
const bodyUvs = new Float32Array(GL_N * 2);
for (let g = 0; g < GL_N; g++) bodyPositions.set(glPosOfMh(glToMh[g]), g * 3);
for (let v = 0; v < BODY_N; v++) {
  const vt = firstVt[v];
  if (vt >= 0) bodyUvs.set([base.vt[vt * 2], 1 - base.vt[vt * 2 + 1]], mhToKept[v] * 2);
}
for (const [g, , vt] of dups) bodyUvs.set([base.vt[vt * 2], 1 - base.vt[vt * 2 + 1]], g * 2);
log(`base mesh: ${MH_N} MakeHuman vertices, ${BODY_N} body + ${KEPT_N - BODY_N} kept helper + ${dups.length} seam copies = ${GL_N}`);

// ---- 2b. face expressions (lib/expressions.mjs): pose units of MakeHuman's default skeleton ------

const EXPR_FILES = {
  skel: path.join(mh.dir, 'rigs', 'default.mhskel'),
  weights: path.join(mh.dir, 'rigs', 'default_weights.mhw'),
  bvh: path.join(mh.dir, 'poseunits', 'face-poseunits.bvh'),
  units: path.join(mh.dir, 'poseunits', 'face-poseunits.json'),
};
const exprSources = [
  { what: 'face pose units (60 BVH frames + names)', from: MAKEHUMAN.repo, commit: mh.commit, paths: ['makehuman/data/poseunits/face-poseunits.bvh', 'makehuman/data/poseunits/face-poseunits.json'], license: 'CC0-1.0 (face-poseunits.json header "CC0"; LICENSE.ASSETS.md of the repo)' },
  { what: 'default skeleton with face bones and its weights (only to bake expressions)', from: MAKEHUMAN.repo, commit: mh.commit, paths: ['makehuman/data/rigs/default.mhskel', 'makehuman/data/rigs/default_weights.mhw'], license: 'CC0-1.0 (both file headers say "CC0")' },
  { what: `MakeHuman 1.1 expressions (${expr.files.length} .mhpose files: pose unit weights)`, from: EXPRESSIONS.base, files: expr.files, license: EXPRESSIONS.license },
  { what: 'presets neutral ... ahegao (pose unit weights)', from: 'tools/characters/lib/expressions.mjs PRESETS', license: 'CC0-1.0 (written for this game)' },
];
async function bakeExpressionsInto(dir) {
  const missing = Object.values(EXPR_FILES).filter((f) => !fs.existsSync(f));
  if (missing.length) return log(`expressions skipped: missing ${missing.map((f) => path.relative(SRC, f)).join(', ')}`), null;
  const { units } = bakeUnits({ base, unit: UNIT, mhToKept, mhToGl, files: EXPR_FILES, log });
  const mhpose = readMhpose(expr.dir, units.map((u) => u.name));
  const out = writeExpressions(dir, { units, mhpose, vertexCount: GL_N, sources: exprSources });
  log(`expressions.bin ${(out.bytes / 1e6).toFixed(2)} MB: ${out.units} pose units, ${out.presets} presets (${mhpose.length} MakeHuman)`);
  return out;
}
if (ONLY_EXPRESSIONS) {
  // Into the data in use: expressions.* replaced, index.json and LICENSE.json told about them.
  if (!fs.existsSync(FINAL)) throw new Error(`${FINAL} does not exist: run a full build first`);
  await bakeExpressionsInto(FINAL);
  const patch = (file, fn) => {
    const p = path.join(FINAL, file);
    if (fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify(fn(JSON.parse(fs.readFileSync(p, 'utf8'))), null, 1));
  };
  patch('index.json', (j) => ({ ...j, expressions: 'expressions.json' }));
  patch('LICENSE.json', (j) => ({ ...j, sources: [...(j.sources ?? []).filter((s) => !exprSources.some((e) => e.what === s.what)), ...exprSources] }));
  log(`done in ${elapsed()}`);
  process.exit(0);
}

// ---- 3. skeleton and weights ----------------------------------------------------------------------

const rig = JSON.parse(fs.readFileSync(path.join(mpfb.dir, 'rig.game_engine.json'), 'utf8'));
const boneOrder = [];
{
  const children = new Map();
  for (const [name, b] of Object.entries(rig)) {
    const p = b.parent || '';
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(name);
  }
  const visit = (n) => {
    boneOrder.push(n);
    for (const c of children.get(n) ?? []) visit(c);
  };
  for (const r of children.get('') ?? []) visit(r);
}
const jointVerts = (end) => {
  if (end.strategy === 'CUBE') {
    if (!groups[end.cube_name]) throw new Error(`no joint group ${end.cube_name} in base.obj`);
    return cube(end.cube_name);
  }
  if (end.strategy === 'MEAN' || end.strategy === 'VERTEX') return end.vertex_indices ?? [end.vertex_index];
  throw new Error(`unknown joint strategy ${end.strategy}`);
};
const bones = boneOrder.map((name) => {
  const b = rig[name];
  return { name, parent: b.parent || null, headVerts: jointVerts(b.head), tailVerts: jointVerts(b.tail) };
});
for (const b of bones) {
  b.head = toGl(meanOf(b.headVerts)).map((v) => round(v, 6));
  b.tail = toGl(meanOf(b.tailVerts)).map((v) => round(v, 6));
}
const boneIndex = new Map(bones.map((b, i) => [b.name, i]));
const skeleton = { bones: bones.map((b) => ({ name: b.name, parent: b.parent, head: b.head })) };

const mpfbWeights = JSON.parse(fs.readFileSync(path.join(mpfb.dir, 'weights.game_engine.json'), 'utf8'));
const mhWeights = Array.from({ length: MH_N }, () => []); // [[boneIndex, w]]
for (const [bone, list] of Object.entries(mpfbWeights.weights)) {
  const bi = boneIndex.get(bone);
  if (bi === undefined) throw new Error(`weights for unknown bone ${bone}`);
  for (const [v, w] of list) if (w > 0) mhWeights[v].push([bi, w]);
}
/** Top-4 normalized influences from a { bone: weight } map. */
function top4(map) {
  const list = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const sum = list.reduce((s, [, w]) => s + w, 0) || 1;
  const j = [0, 0, 0, 0], w = [0, 0, 0, 0];
  list.forEach(([b, x], k) => { j[k] = b; w[k] = x / sum; });
  if (!list.length) { j[0] = boneIndex.get('head'); w[0] = 1; }
  return [j, w];
}
const mhTop4 = mhWeights.map((list) => top4(new Map(list)));
const dominantBone = (v) => mhTop4[v][0][0];

// ---- 4. modifiers (MakeHuman apps/humanmodifier.py semantics, as data) --------------------------------

const allTargets = indexTargets(path.join(mh.dir, 'targets'));
const byKey = new Map();
for (const t of allTargets) {
  const k = t.key.join('-');
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(t);
}
const modDefs = JSON.parse(fs.readFileSync(path.join(mh.dir, 'modifiers', 'modeling_modifiers.json'), 'utf8'));
const sliders = JSON.parse(fs.readFileSync(path.join(mh.dir, 'modifiers', 'modeling_sliders.json'), 'utf8'));
const descs = JSON.parse(fs.readFileSync(path.join(mh.dir, 'modifiers', 'modeling_modifiers_desc.json'), 'utf8'));

const MACRO_VARS = { Gender: 'gender', Age: 'age', African: 'african', Asian: 'asian', Caucasian: 'caucasian', Muscle: 'muscle', Weight: 'weight', Height: 'height', BodyProportions: 'bodyproportions', BreastSize: 'breastsize', BreastFirmness: 'breastfirmness' };
const modifiers = [];
const macroTargets = new Map(); // name -> target entry (from every macro group)
const usedTargets = new Map(); // name -> index entry
for (const g of modDefs) {
  if (SKIP_GROUPS.has(g.group)) continue;
  for (const m of g.modifiers) {
    if (m.macrovar) {
      const id = `${g.group}/${m.macrovar}`;
      const ethnic = m.modifierType === 'EthnicModifier';
      modifiers.push({ id, mhGroup: g.group, min: 0, max: 1, default: ethnic ? 1 / 3 : 0.5, macro: MACRO_VARS[m.macrovar], targets: [] });
      for (const t of byKey.get(g.group) ?? []) { macroTargets.set(t.name, t); usedTargets.set(t.name, t); }
      continue;
    }
    const tname = `${g.group}-${m.target}`;
    const name = m.min && m.max ? `${m.target}-${m.min}|${m.mid ? m.mid + '|' : ''}${m.max}` : m.target;
    const id = `${g.group}/${name}`;
    const sides = m.min && m.max ? [[`${tname}-${m.min}`, 'decr'], [`${tname}-${m.max}`, 'incr'], ...(m.mid ? [[`${tname}-${m.mid}`, 'mid']] : [])] : [[tname, 'incr']];
    const targets = [];
    for (const [key, side] of sides) {
      for (const t of byKey.get(key) ?? []) {
        targets.push({ target: t.name, side, ...(t.vars.length ? { levels: t.vars } : {}) });
        usedTargets.set(t.name, t);
      }
    }
    if (!targets.length) { log(`  modifier ${id} has no targets, skipped`); continue; }
    modifiers.push({ id, mhGroup: g.group, min: m.min && m.max ? -1 : 0, max: 1, default: m.defaultValue ?? 0, targets });
  }
}
// UI groups and labels from modeling_sliders.json (task -> category -> sliders).
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const uiGroups = [];
const modGroup = new Map(), modLabel = new Map(), modOrder = new Map();
const tasks = Object.entries(sliders).sort((a, b) => (a[1].sortOrder ?? 0) - (b[1].sortOrder ?? 0));
let order = 0;
for (const [task, t] of tasks) {
  const tid = task === 'Macro modelling' ? 'main' : slug(task);
  uiGroups.push({ id: tid, label: task === 'Macro modelling' ? 'Main' : task });
  for (const [cat, list] of Object.entries(t.modifiers ?? {})) {
    const cid = tid === 'main' ? 'main' : `${tid}/${slug(cat)}`;
    if (cid !== 'main') uiGroups.push({ id: cid, label: cat[0].toUpperCase() + cat.slice(1), parent: tid });
    for (const s of list) {
      modGroup.set(s.mod, cid);
      if (s.label) modLabel.set(s.mod, s.label);
      modOrder.set(s.mod, order++);
    }
  }
}
const autoLabel = (id) => {
  const name = id.split('/')[1];
  if (/^[A-Z]/.test(name)) return name.replace(/([a-z])([A-Z])/g, '$1 $2');
  const words = name.replace(/\|/g, '/').split('-');
  const s = words.map((w) => ({ l: 'left', r: 'right', trans: 'move', incr: 'more', decr: 'less' }[w] ?? w)).join(' ');
  return s[0].toUpperCase() + s.slice(1);
};
const usedGroups = new Set();
for (const m of modifiers) {
  m.group = modGroup.get(m.id) ?? `other/${m.mhGroup}`;
  if (!modGroup.has(m.id) && !uiGroups.some((g) => g.id === m.group)) {
    if (!uiGroups.some((g) => g.id === 'other')) uiGroups.push({ id: 'other', label: 'Other' });
    uiGroups.push({ id: m.group, label: autoLabel(`x/${m.mhGroup}`), parent: 'other' });
  }
  m.label = modLabel.get(m.id) ?? autoLabel(m.id);
  if (descs[m.id]) m.description = descs[m.id].replace(/<br>/g, ' ');
  const parts = m.id.split('/')[1].split('-');
  if (parts.includes('l') || parts.includes('r')) {
    const opp = `${m.id.split('/')[0]}/${parts.map((p) => (p === 'l' ? 'r' : p === 'r' ? 'l' : p)).join('-')}`;
    if (modifiers.some((o) => o.id === opp)) m.symmetric = opp;
  }
  usedGroups.add(m.group);
  for (let g = uiGroups.find((x) => x.id === m.group); g?.parent; g = uiGroups.find((x) => x.id === g.parent)) usedGroups.add(g.parent);
}
modifiers.sort((a, b) => (modOrder.get(a.id) ?? 1e9) - (modOrder.get(b.id) ?? 1e9));
const groupsOut = uiGroups.filter((g) => usedGroups.has(g.id));
log(`modifiers: ${modifiers.length} (${modifiers.filter((m) => m.macro).length} macro), targets used: ${usedTargets.size}`);

// Macro factors: MakeHuman human.py _set*Vals as piecewise-linear functions of the modifier values.
const tri = (a, b, c) => [[0, a], [0.5, b], [1, c]];
const factors = {
  male: { modifier: 'macrodetails/Gender', points: [[0, 0], [1, 1]] },
  female: { modifier: 'macrodetails/Gender', points: [[0, 1], [1, 0]] },
  baby: { modifier: 'macrodetails/Age', points: [[0, 1], [0.1875, 0], [1, 0]] },
  child: { modifier: 'macrodetails/Age', points: [[0, 0], [0.1875, 1], [0.5, 0], [1, 0]] },
  young: { modifier: 'macrodetails/Age', points: [[0, 0], [0.1875, 0], [0.5, 1], [1, 0]] },
  old: { modifier: 'macrodetails/Age', points: [[0, 0], [0.5, 0], [1, 1]] },
  african: { modifier: 'macrodetails/African', points: [[0, 0], [1, 1]] },
  asian: { modifier: 'macrodetails/Asian', points: [[0, 0], [1, 1]] },
  caucasian: { modifier: 'macrodetails/Caucasian', points: [[0, 0], [1, 1]] },
  minmuscle: { modifier: 'macrodetails-universal/Muscle', points: tri(1, 0, 0) },
  averagemuscle: { modifier: 'macrodetails-universal/Muscle', points: tri(0, 1, 0) },
  maxmuscle: { modifier: 'macrodetails-universal/Muscle', points: tri(0, 0, 1) },
  minweight: { modifier: 'macrodetails-universal/Weight', points: tri(1, 0, 0) },
  averageweight: { modifier: 'macrodetails-universal/Weight', points: tri(0, 1, 0) },
  maxweight: { modifier: 'macrodetails-universal/Weight', points: tri(0, 0, 1) },
  minheight: { modifier: 'macrodetails-height/Height', points: tri(1, 0, 0) },
  averageheight: { modifier: 'macrodetails-height/Height', points: tri(0, 1, 0) },
  maxheight: { modifier: 'macrodetails-height/Height', points: tri(0, 0, 1) },
  mincup: { modifier: 'breast/BreastSize', points: tri(1, 0, 0) },
  averagecup: { modifier: 'breast/BreastSize', points: tri(0, 1, 0) },
  maxcup: { modifier: 'breast/BreastSize', points: tri(0, 0, 1) },
  minfirmness: { modifier: 'breast/BreastFirmness', points: tri(1, 0, 0) },
  averagefirmness: { modifier: 'breast/BreastFirmness', points: tri(0, 1, 0) },
  maxfirmness: { modifier: 'breast/BreastFirmness', points: tri(0, 0, 1) },
  uncommonproportions: { modifier: 'macrodetails-proportions/BodyProportions', points: tri(1, 0, 0) },
  regularproportions: { modifier: 'macrodetails-proportions/BodyProportions', points: tri(0, 1, 0) },
  idealproportions: { modifier: 'macrodetails-proportions/BodyProportions', points: tri(0, 0, 1) },
};
const ETHNIC = new Set(['macrodetails/African', 'macrodetails/Asian', 'macrodetails/Caucasian']);
const macroDefault = (id) => (ETHNIC.has(id) ? 1 / 3 : 0.5);
const interp = (pts, x) => {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0 || 1); }
  return pts[pts.length - 1][1];
};
const macroWeight = (values, vars) => vars.reduce((p, f) => p * interp(factors[f].points, values[factors[f].modifier] ?? macroDefault(factors[f].modifier)), 1);

// Sample body shapes (full MakeHuman vertex space, meters, gl axes) used to anchor proxy vertices
// whose helper refs are dropped. Sample 0 is MakeHuman's default human, where clothes were made.
const G = 'macrodetails/Gender', A = 'macrodetails/Age', MU = 'macrodetails-universal/Muscle', WE = 'macrodetails-universal/Weight', HE = 'macrodetails-height/Height';
const SAMPLES = [{}, { [G]: 0 }, { [G]: 1 }, { [G]: 1, [MU]: 1 }, { [G]: 0, [WE]: 1 }, { [G]: 1, [WE]: 0 }, { [G]: 1, [A]: 1 }, { [G]: 0, [A]: 1, [WE]: 1 },
  { [G]: 0, [HE]: 1 }, { [G]: 1, [HE]: 0 }, { [G]: 0, [MU]: 0, [WE]: 0 }, { [G]: 1, [MU]: 1, [WE]: 1, [HE]: 1 }, { [G]: 0, 'breast/BreastSize': 1 }, { [G]: 1, 'macrodetails/African': 1, 'macrodetails/Asian': 0, 'macrodetails/Caucasian': 0 }];
const SAMPLE_WEIGHT = SAMPLES.map((_, i) => (i === 0 ? 4 : 1));
const shapes = SAMPLES.map(() => { const a = new Float64Array(MH_N * 3); for (let v = 0; v < MH_N; v++) a.set(glPosOfMh(v), v * 3); return a; });

// ---- 5. targets -> sparse int16 deltas + joint deltas -----------------------------------------------

const packs = { main: [], young: [] };
const jointDeltas = {};
const deltaBuf = new Float64Array(MH_N * 3);
let emptyTargets = 0;
for (const t of [...usedTargets.values()].sort((a, b) => a.name.localeCompare(b.name))) {
  const { idx, d } = parseTarget(fs.readFileSync(t.file, 'utf8'));
  deltaBuf.fill(0);
  for (let k = 0; k < idx.length; k++) {
    const v = idx[k];
    deltaBuf[v * 3] = d[k * 3] * UNIT; deltaBuf[v * 3 + 1] = d[k * 3 + 1] * UNIT; deltaBuf[v * 3 + 2] = d[k * 3 + 2] * UNIT;
  }
  if (macroTargets.has(t.name)) {
    SAMPLES.forEach((vals, s) => {
      const w = macroWeight(vals, t.vars);
      if (!w) return;
      const a = shapes[s];
      for (let k = 0; k < idx.length; k++) { const v = idx[k] * 3; a[v] += w * deltaBuf[v]; a[v + 1] += w * deltaBuf[v + 1]; a[v + 2] += w * deltaBuf[v + 2]; }
    });
  }
  // Mesh deltas on every gl copy of every kept vertex.
  const gl = [];
  for (let k = 0; k < idx.length; k++) {
    const v = idx[k];
    if (mhToKept[v] < 0) continue;
    if (deltaBuf[v * 3] === 0 && deltaBuf[v * 3 + 1] === 0 && deltaBuf[v * 3 + 2] === 0) continue;
    for (const g of mhToGl.get(v)) gl.push(g);
  }
  gl.sort((a, b) => a - b);
  // Joint deltas: the joint cubes (helper geometry) move with the target.
  const jd = {};
  for (const b of bones) {
    const h = [0, 1, 2].map((c) => b.headVerts.reduce((s, v) => s + deltaBuf[v * 3 + c], 0) / b.headVerts.length);
    const tl = [0, 1, 2].map((c) => b.tailVerts.reduce((s, v) => s + deltaBuf[v * 3 + c], 0) / b.tailVerts.length);
    if (Math.max(...h.map(Math.abs), ...tl.map(Math.abs)) > 1e-5) jd[b.name] = [...h, ...tl].map((v) => round(v, 5));
  }
  if (!gl.length && !Object.keys(jd).length) { emptyTargets++; continue; }
  if (Object.keys(jd).length) jointDeltas[t.name] = jd;
  let maxAbs = 0;
  for (const g of gl) { const v = glToMh[g]; for (let c = 0; c < 3; c++) maxAbs = Math.max(maxAbs, Math.abs(deltaBuf[v * 3 + c])); }
  const scale = maxAbs / 32767 || 1e-9;
  const q = new Int16Array(gl.length * 3);
  gl.forEach((g, k) => { const v = glToMh[g]; for (let c = 0; c < 3; c++) q[k * 3 + c] = Math.round(deltaBuf[v * 3 + c] / scale); });
  const pack = t.vars.some((x) => YOUNG.has(x)) ? 'young' : 'main';
  packs[pack].push({ name: t.name, idx: Uint32Array.from(gl), q, scale });
}
log(`targets parsed: main ${packs.main.length}, young ${packs.young.length}, empty ${emptyTargets}`, elapsed());

const seams = dups.map(([g, v]) => [g, mhToKept[v]]);
async function writePack(list, base) {
  const parts = [];
  let offset = 0;
  const index = {};
  // Targets with byte-identical indices and deltas (about half of them: e.g. combinations that
  // MakeHuman ships as copies) share one block: entries may point at the same offset.
  const blocks = new Map(); // hash of idx + q -> offset
  for (const t of list) {
    const idx = Buffer.from(t.idx.buffer, t.idx.byteOffset, t.idx.byteLength), q = Buffer.from(t.q.buffer, t.q.byteOffset, t.q.byteLength);
    const hash = createHash('sha1').update(idx).update(q).digest('hex');
    if (blocks.has(hash)) {
      index[t.name] = { offset: blocks.get(hash), count: t.idx.length, scale: t.scale };
      continue;
    }
    const bytes = t.idx.length * 4 + t.q.length * 2;
    const pad = (4 - (bytes % 4)) % 4;
    index[t.name] = { offset, count: t.idx.length, scale: t.scale };
    blocks.set(hash, offset);
    parts.push(idx, q, Buffer.alloc(pad));
    offset += bytes + pad;
  }
  await fsp.writeFile(path.join(OUT, `${base}.bin`), Buffer.concat(parts));
  const json = {
    format: 'world-mh-targets/1',
    units: 'meters',
    vertexCount: GL_N,
    bodyVertexCount: BODY_N,
    hidden: [BODY_N, KEPT_N],
    helpers: Object.fromEntries(Object.entries(helperRanges).map(([g, r]) => [g.replace('helper-', ''), r])),
    seams,
    targets: index,
  };
  await fsp.writeFile(path.join(OUT, `${base}.json`), JSON.stringify(json));
  return offset;
}
const mainBytes = await writePack(packs.main, 'targets');
const youngBytes = await writePack(packs.young, 'targets-young');
log(`targets.bin ${(mainBytes / 1e6).toFixed(2)} MB (${packs.main.length}), targets-young.bin ${(youngBytes / 1e6).toFixed(2)} MB (${packs.young.length})`);

// ---- 6. modifiers.json (macro rules as data) ---------------------------------------------------------

const inPack = (pack) => new Set(packs[pack].map((t) => t.name));
const mainSet = inPack('main'), youngSet = inPack('young');
const macroList = (set) => [...macroTargets.values()].filter((t) => set.has(t.name)).map((t) => ({ target: t.name, levels: t.vars }));
// Levels grouped by the macro variable (modifier) that drives them.
const variables = {};
for (const [level, f] of Object.entries(factors)) {
  const id = modifiers.find((m) => m.id === f.modifier)?.macro ?? f.modifier;
  variables[id] ??= { modifier: f.modifier, default: macroDefault(f.modifier), levels: {} };
  variables[id].levels[level] = f.points;
}
for (const m of modifiers) m.targets = m.targets.filter((t) => mainSet.has(t.target));
const age = modifiers.find((m) => m.id === 'macrodetails/Age');
age.min = 0.5; // 25 years; ages 1-25 need the optional young pack
age.youngMin = 0;
const limitsFile = path.join(HERE, 'limits.json');
const measuredLimits = fs.existsSync(limitsFile) ? JSON.parse(fs.readFileSync(limitsFile, 'utf8')) : null;
if (!measuredLimits) log('  no tools/characters/limits.json: modifiers keep MakeHuman\'s raw ranges (run analyze.mjs, then build again)');
const { limits, tightened } = applyLimits(modifiers, measuredLimits);
log(`limits: ${tightened} modifiers with a safe range tighter than MakeHuman's, ${modifiers.filter((m) => m.tier === 'main').length} main sliders`);
const modifiersJson = {
  format: 'world-mh-modifiers/2',
  source: 'MakeHuman 1.1 data/modifiers/modeling_modifiers.json + modeling_sliders.json (CC0)',
  groups: groupsOut,
  modifiers: modifiers.map(({ mhGroup, ...m }) => m),
  macro: {
    note: 'weight(target) = product over its levels of level(value of that level\'s modifier); a level is a piecewise-linear function given as [[x, y], ...] points. African/Asian/Caucasian are kept normalized to sum 1: setting one rescales the other two proportionally to fill the rest (MakeHuman human._setEthnicVals).',
    ethnic: ['macrodetails/African', 'macrodetails/Asian', 'macrodetails/Caucasian'],
    variables,
    ageYears: [[0, 1], [0.1875, 10], [0.5, 25], [1, 90]],
    targets: macroList(mainSet),
    youngTargets: macroList(youngSet),
  },
  limits,
  regular: 'weight(target) = side(value) [* product(levels), none use levels today]; side: incr = max(0, v), decr = max(0, -v), mid = 1 - |v|',
};
await fsp.writeFile(path.join(OUT, 'modifiers.json'), JSON.stringify(modifiersJson, null, 1));

// ---- 7. joints.json -----------------------------------------------------------------------------------

await fsp.writeFile(path.join(OUT, 'joints.json'), JSON.stringify({
  format: 'world-mh-joints/1',
  rig: 'game_engine',
  note: 'Bones have identity rest rotations; local position = head - parent head. joint = base + sum(weight * delta).',
  order: bones.map((b) => b.name),
  bones: Object.fromEntries(bones.map((b) => [b.name, { parent: b.parent, head: b.head, tail: b.tail }])),
  deltas: jointDeltas,
}));

// ---- 8. proxies ------------------------------------------------------------------------------------------

const shapePos = (s) => (v) => [shapes[s][v * 3], shapes[s][v * 3 + 1], shapes[s][v * 3 + 2]];
const bodyGrid = new TriangleGrid(bodyTrisMh, shapePos(0), 0.03); // on the default human
const triBoneW = bodyTrisMh.map((t) => {
  const m = new Map();
  for (const v of t) for (const [b, w] of mhWeights[v]) m.set(b, Math.max(m.get(b) ?? 0, w));
  return m;
});

/** Texture for a material: { data, mime } scaled to max px, JPEG unless it needs alpha. */
const texCache = new Map();
function texture(file, max, { alpha = 'auto', quality = 85 } = {}) {
  const key = `${file}@${max}@${alpha}`;
  if (texCache.has(key)) return texCache.get(key);
  const img = fit(readImage(file), max);
  // alpha: true | false | 'auto' (keep it if there is any) | 'kind' (as 'auto', and say which: t.kind)
  const kind = alpha === 'kind' ? alphaKind(img) : null;
  const keepAlpha = alpha === 'auto' ? hasAlpha(img) : alpha === 'kind' ? kind !== 'OPAQUE' : alpha;
  const t = keepAlpha ? { data: new Uint8Array(encodePng(img)), mime: 'image/png', kind } : { data: new Uint8Array(encodeJpeg(img, quality)), mime: 'image/jpeg', kind };
  texCache.set(key, t);
  return t;
}
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** 'OPAQUE' | 'MASK' | 'BLEND' from the alpha channel: cut-outs are mostly 0 or 255, glass and lace are in between. */
function alphaKind(img) {
  let clear = 0, mid = 0;
  const n = img.data.length / 4;
  for (let i = 3; i < img.data.length; i += 4) {
    const al = img.data[i];
    if (al < 250) clear++;
    if (al > 30 && al < 225) mid++;
  }
  if (clear < n * 0.002) return 'OPAQUE';
  return mid > clear * 0.35 ? 'BLEND' : 'MASK';
}

/** The image file a .mhmat names (next to it; some packs keep another letter case). */
function textureFile(dir, ref) {
  if (!ref) return null;
  const base = path.basename(ref.replace(/\\/g, '/'));
  const p = path.join(dir, base);
  if (fs.existsSync(p)) return p;
  const hit = fs.readdirSync(dir).find((x) => x.toLowerCase() === base.toLowerCase());
  return hit ? path.join(dir, hit) : null;
}

function proxyMaterial(type, name, dir, mat, { small = false, pack = false } = {}) {
  const m = { name, roughness: 0.8, metallic: 0, color: [1, 1, 1, 1] };
  if (mat.diffuseColor) m.color = [...mat.diffuseColor.split(/\s+/).map(Number).map(srgbToLinear), 1];
  const diffuse = textureFile(dir, mat.diffuseTexture);
  const normal = textureFile(dir, mat.normalmapTexture);
  if (diffuse) m.color = [1, 1, 1, 1]; // MakeHuman shows the texture as it is
  if (type === 'clothes') {
    m.roughness = 0.85;
    m.doubleSided = true; // skirts, sleeves and open collars show their inside
    if (diffuse) {
      m.texture = texture(diffuse, small ? TEX.small : TEX.clothes, { alpha: 'kind' });
      const kind = m.texture.kind;
      if (kind === 'MASK') { m.alphaMode = 'MASK'; m.alphaCutoff = 0.4; }
      if (kind === 'BLEND') m.alphaMode = 'BLEND';
    }
    if (normal) m.normalTexture = texture(normal, pack ? TEX.packNormal : TEX.normal, { alpha: false, quality: 88 });
    if (mat.opacity && +mat.opacity < 0.98 && !m.alphaMode) { m.alphaMode = 'BLEND'; m.color[3] = Math.max(0.15, +mat.opacity); }
  } else if (type === 'hair') {
    if (diffuse) m.texture = texture(diffuse, TEX.hair, { alpha: true });
    m.alphaMode = 'MASK'; m.alphaCutoff = 0.35; m.doubleSided = true; m.roughness = 0.55;
  } else if (type === 'eyebrows' || type === 'eyelashes') {
    if (diffuse) m.texture = texture(diffuse, TEX.small, { alpha: true });
    m.alphaMode = 'BLEND'; m.doubleSided = true; m.roughness = 0.7;
  } else if (type === 'eyes') {
    m.texture = texture(diffuse, TEX.eye, { alpha: true });
    m.alphaMode = 'MASK'; m.alphaCutoff = 0.5; m.roughness = 0.15;
  } else if (type === 'teeth') {
    m.texture = texture(diffuse, TEX.teeth, { alpha: false }); m.roughness = 0.35;
  } else if (type === 'tongue') {
    m.texture = texture(diffuse, TEX.tongue, { alpha: false }); m.roughness = 0.45;
  }
  if (mat.backfaceCull === 'False') m.doubleSided = true;
  return m;
}

/**
 * Fits one MakeHuman proxy to the kept vertex space: refs on dropped helpers are re-anchored on
 * the nearest body triangle of MakeHuman's default human (same dominant bone), with offsets fitted
 * by least squares over sample body shapes; skin weights come from the original refs.
 */
function buildProxy(type, name, dir, { mhclo = null, source = null, small = false, pack = false } = {}) {
  const mhcloFile = mhclo ?? path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.mhclo')));
  const clo = parseMhclo(fs.readFileSync(mhcloFile, 'utf8'));
  if (clo.shear) throw new Error('shear offsets are not supported');
  if (clo.refs.length > MAX_PROXY_VERTS) throw new Error(`${clo.refs.length} vertices (more than ${MAX_PROXY_VERTS})`);
  if (clo.refs.some((r) => r.slice(0, 3).some((v) => !(v >= 0 && v < MH_N)))) throw new Error('refers to vertices that are not in the hm08 base mesh');
  const objFile = textureFile(dir, clo.obj ?? `${name}.obj`);
  if (!objFile) throw new Error(`no obj file ${clo.obj}`);
  const obj = parseObj(fs.readFileSync(objFile, 'utf8'));
  if (obj.vertexCount !== clo.refs.length) throw new Error(`${obj.vertexCount} vertices but ${clo.refs.length} refs`);
  if (!obj.faces.length) throw new Error('no faces');
  const matFile = clo.material ? path.resolve(dir, clo.material.replace(/\\/g, '/')) : null;
  const mat = matFile && fs.existsSync(matFile) ? parseMhmat(fs.readFileSync(matFile, 'utf8')) : { diffuseColor: '0.6 0.6 0.6' };

  // Offset scale rule on kept vertices (meters); den recomputed on the base mesh so the base fit is exact.
  const scaleRule = {};
  const sBase = [1, 1, 1];
  const nearestKept = (v) => {
    if (mhToKept[v] >= 0) return v;
    const p = mhPos(v);
    let best = -1, bd = Infinity;
    for (const b of bodyVerts) { const q = mhPos(b); const d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2; if (d < bd) { bd = d; best = b; } }
    return best;
  };
  ['x', 'y', 'z'].forEach((axis, n) => {
    const s = clo.scale[axis];
    if (!s) { scaleRule[axis] = null; return; }
    const [a, b, den] = s;
    if (!(a >= 0 && a < MH_N && b >= 0 && b < MH_N) || !(den > 0)) { scaleRule[axis] = null; return; }
    sBase[n] = Math.abs(base.v[a * 3 + n] - base.v[b * 3 + n]) / den; // MakeHuman's matrix on the base mesh
    const ka = nearestKept(a), kb = nearestKept(b);
    const dist = Math.abs(base.v[ka * 3 + n] - base.v[kb * 3 + n]) * UNIT;
    scaleRule[axis] = [mhToKept[ka], mhToKept[kb], round(dist, 6)];
  });

  let reanchored = 0;
  const vrefs = clo.refs.map((r) => {
    const [v0, v1, v2, w0, w1, w2, ox, oy, oz] = r;
    // MakeHuman position on the base mesh (decimeters), then meters.
    const p = [0, 1, 2].map((c) => w0 * base.v[v0 * 3 + c] + w1 * base.v[v1 * 3 + c] + w2 * base.v[v2 * 3 + c] + sBase[c] * [ox, oy, oz][c]);
    const pos = toGl(p);
    // Skin weights through the original refs (MakeHuman proxy.getVertexWeights).
    const wm = new Map();
    for (const [v, w] of [[v0, w0], [v1, w1], [v2, w2]]) {
      if (!w) continue;
      for (const [b, x] of mhWeights[v]) if (w * x > 1e-4) wm.set(b, (wm.get(b) ?? 0) + w * x);
    }
    const skin = top4(wm);
    const live = [[v0, w0], [v1, w1], [v2, w2]].filter(([, w]) => w !== 0);
    let ref;
    if (live.every(([v]) => mhToKept[v] >= 0)) {
      // Unused (zero-weight) refs may name dropped helpers: point them at a live ref.
      const kv = (v, w) => mhToKept[w !== 0 || mhToKept[v] >= 0 ? v : live[0][0]];
      // Offsets in meters, pre-multiplied by MakeHuman's base scale so the re-measured den gives scale 1 on the base mesh.
      const off = [ox, oy, oz].map((o, c) => o * UNIT * sBase[c]);
      ref = [kv(v0, w0), kv(v1, w1), kv(v2, w2), w0, w1, w2, ...off];
    } else {
      // Where MakeHuman puts this vertex on each sample shape (original refs, file den).
      const T = shapes.map((sh) => {
        const M = [0, 1, 2].map((n) => { const sc = scaleRule['xyz'[n]] && clo.scale['xyz'[n]]; return sc ? Math.abs(sh[sc[0] * 3 + n] - sh[sc[1] * 3 + n]) / (sc[2] * UNIT) : 1; });
        return [0, 1, 2].map((c) => w0 * sh[v0 * 3 + c] + w1 * sh[v1 * 3 + c] + w2 * sh[v2 * 3 + c] + M[c] * [ox, oy, oz][c] * UNIT);
      });
      // Nearest body triangle on the default human (same dominant bone), barycentric there.
      const bone = skin[0][0];
      let hit = bodyGrid.nearest(T[0], (k) => (triBoneW[k].get(bone) ?? 0) >= 0.2, 0.25);
      hit ??= bodyGrid.nearest(T[0], null, 1.0);
      if (!hit) throw new Error('a vertex is more than 1 m from the body');
      const t = bodyTrisMh[hit.tri];
      // Offsets: least squares over the sample shapes, with our scale rule (1 on the base mesh).
      const num = [0, 0, 0], den = [0, 0, 0];
      shapes.forEach((sh, s) => {
        for (let c = 0; c < 3; c++) {
          const sc = scaleRule['xyz'[c]];
          const S = sc ? Math.abs(sh[keptToMh[sc[0]] * 3 + c] - sh[keptToMh[sc[1]] * 3 + c]) / sc[2] : 1;
          const B = hit.bary[0] * sh[t[0] * 3 + c] + hit.bary[1] * sh[t[1] * 3 + c] + hit.bary[2] * sh[t[2] * 3 + c];
          num[c] += SAMPLE_WEIGHT[s] * S * (T[s][c] - B);
          den[c] += SAMPLE_WEIGHT[s] * S * S;
        }
      });
      const off = num.map((x, c) => x / den[c]);
      ref = [mhToKept[t[0]], mhToKept[t[1]], mhToKept[t[2]], ...hit.bary, ...off];
      // The GLB holds the refit on the base mesh (what the runtime gets with no modifiers).
      for (let c = 0; c < 3; c++) pos[c] = hit.bary[0] * glPosOfMh(t[0])[c] + hit.bary[1] * glPosOfMh(t[1])[c] + hit.bary[2] * glPosOfMh(t[2])[c] + off[c];
      reanchored++;
    }
    return { pos, skin, ref: ref.map((x, i) => (i < 3 ? x : round(x, 6))) };
  });

  // glTF vertices: unique (v, vt) pairs.
  const key = new Map();
  const verts = []; // [objVertex, vt]
  const indices = [];
  for (const f of obj.faces) {
    const gl = f.v.map((v, k) => {
      const kk = `${v}/${f.vt[k]}`;
      if (!key.has(kk)) { key.set(kk, verts.length); verts.push([v, f.vt[k]]); }
      return key.get(kk);
    });
    for (let k = 1; k + 1 < gl.length; k++) indices.push(gl[0], gl[k], gl[k + 1]);
  }
  const n = verts.length;
  const positions = new Float32Array(n * 3), uvs = new Float32Array(n * 2), joints = new Uint16Array(n * 4), weights = new Float32Array(n * 4);
  const pweld = new Uint32Array(n);
  const firstCopy = new Map();
  verts.forEach(([v, vt], i) => {
    const r = vrefs[v];
    positions.set(r.pos, i * 3);
    if (vt >= 0) uvs.set([obj.vt[vt * 2], 1 - obj.vt[vt * 2 + 1]], i * 2);
    joints.set(r.skin[0], i * 4);
    weights.set(r.skin[1], i * 4);
    if (!firstCopy.has(v)) firstCopy.set(v, i);
    pweld[i] = firstCopy.get(v);
  });
  const idx = Uint32Array.from(indices);
  const normals = vertexNormals(positions, idx, pweld);

  const hide = new Set();
  for (const v of clo.deleteVerts) for (const g of mhToGl.get(v) ?? []) hide.add(g);
  const json = {
    format: 'world-mh-proxy/1',
    name,
    type,
    kind: type,
    tags: clo.tags,
    zDepth: clo.zDepth,
    vertexCount: n,
    refs: verts.map(([v]) => vrefs[v].ref),
    scale: scaleRule,
    deleteVerts: [...hide].sort((a, b) => a - b),
    weights: 'JOINTS_0/WEIGHTS_0 in the GLB, transferred from the body through the original MakeHuman refs',
    source: { ...(source ?? {}), uuid: clo.uuid },
  };
  const material = proxyMaterial(type, name, matFile ? path.dirname(matFile) : dir, mat, { small, pack });
  const mesh = { name, positions, normals, uvs, joints, weights, indices: idx, material };
  return { json, mesh, reanchored, verts: n, clo };
}

// ---- 8b. wardrobe: every .mhclo of the system assets, the asset packs and the inbox ---------------------

const cleanName = (n) => n.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
const KIND_FOLDERS = new Set(SYSTEM_KINDS);
/** kind of a .mhclo from the folders above it (MakeHuman's data layout), default clothes. */
const kindOf = (file, root) => path.relative(root, file).split(path.sep).find((p) => KIND_FOLDERS.has(p.toLowerCase()))?.toLowerCase() ?? 'clothes';

/**
 * Where an item goes: category (the panel's tab), slot (one item per slot is worn, except
 * "accessory"; the randomizer picks per slot) and who it was made for ("f", "m" or "u").
 */
function classify(kind, name, pack, tags = []) {
  const n = name.toLowerCase();
  // Who it was cut for, from the name only (the tags of community items are unreliable).
  const gender = /hero-heroine|unisex/.test(n) ? 'u' : /female|heroine|ladies|lady|_f_|girl|woman|women/.test(n) ? 'f' : /(^|_)male|hero(_|$)|_m_|(^|_)men(_|$)|_man(_|$)/.test(n) ? 'm' : 'u';
  if (kind !== 'clothes') return { category: kind, slot: kind, gender: 'u' };
  const p = pack ?? '';
  const out = (category, slot, g = gender) => ({ category, slot, gender: g });
  if (/beard/.test(n)) return out('beards', 'beard', 'm');
  if (/moustache|mustache/.test(n)) return out('beards', 'moustache', 'm');
  if (/^bodyparts0[56]/.test(p)) return out('beards', 'beard', 'm');
  if (/glasses|goggles|sunglass/.test(n) || /^glasses/.test(p)) return out('glasses', 'glasses');
  if (/robe/.test(n)) return out('costumes', 'full');
  if (/^masks/.test(p) || /(^|_)mask/.test(n)) return out('accessories', /hood/.test(n) ? 'hat' : 'mask');
  if (/^hats/.test(p) || /helmet|(^|_)hat(_|$)|(^|_)cap(_|$)|fedora|bonnet|beanie|(^|_)veil|visor|_hood$/.test(n)) return out('hats', 'hat');
  if (/glove|armsleeve/.test(n) || /^gloves/.test(p)) return out('accessories', 'gloves');
  if (/sock|stocking|pantyhose/.test(n)) return out('accessories', 'socks');
  if (/boot|shoe|sneaker|sandal|(^|_)flats|t-bar|flip_flop|slipper/.test(n) || /^shoes/.test(p)) return out('shoes', 'shoes');
  const costume = /^suits0[23]/.test(p) || /worksuit|uniform|armor|robe|costume|hero|ninja|wizard|pirate|viking/.test(n);
  if (/^suits01/.test(p)) return out('outfits', 'full');
  if (/skirt/.test(n) && !/dress/.test(n)) return out('bottoms', 'bottom', 'f');
  if (/^dress/.test(p) || /dress|gown|kimono|qipao/.test(n)) return out(costume ? 'costumes' : 'dresses', 'full', gender === 'm' ? 'm' : 'f');
  if (/pants|trouser|jeans|shorts|leggings/.test(n) && !/suit/.test(n)) return out(costume ? 'costumes' : 'bottoms', 'bottom');
  if (/^shirts/.test(p) || /shirt|(^|_)top(_|$)|sweater|tunic|jacket|blouse|tank|cardigan|hoodie|vest/.test(n)) return out(costume ? 'costumes' : 'tops', 'top');
  if (/suit|robe|uniform|armor|coverall|overall/.test(n) || /^suits/.test(p)) return out(costume ? 'costumes' : 'outfits', 'full');
  return out('accessories', 'accessory');
}

/** "elvs_emt_uniform_jacket_male" -> "Emt uniform jacket male"; "male_casualsuit06" -> "Casual suit 6 (male)". */
function prettyLabel(name, author) {
  let s = name;
  const first = s.split('_')[0];
  if (author && s.includes('_') && cleanName(author).replace(/[^a-z0-9]/g, '').startsWith(first.replace(/[^a-z0-9]/g, '').slice(0, 4))) s = s.slice(first.length + 1);
  else if (/^(elvs|toigo|joepal|wdg|ews|mc|o4saken|kwnet_at)_/.test(s)) s = s.replace(/^(kwnet_at|[a-z0-9]+)_/, '');
  const sex = /^(male|female)_/.exec(s)?.[1];
  if (sex) s = s.slice(sex.length + 1);
  s = s.replace(/(casual|elegant|sport|work)suit/, '$1 suit').replace(/([a-z])0*(\d+)$/i, '$1 $2').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1) + (sex ? ` (${sex})` : '');
}

// The candidates: { kind, name, dir, mhclo, pack, license, author, source }.
const candidates = [];
const skipped = []; // [name, reason]
for (const kind of SYSTEM_KINDS) {
  const root = path.join(sys.dir, kind);
  for (const m of findMhclo(root)) candidates.push({ kind, name: cleanName(m.name), dir: m.dir, mhclo: m.file, pack: 'makehuman_system_assets', license: 'CC0-1.0', author: 'MakeHuman team', source: SYSTEM_ASSETS.page, system: true });
}
for (const dir of packDirs) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
  const byName = new Map(meta.items.map((i) => [cleanName(i.name), i]));
  for (const m of findMhclo(dir)) {
    // The pack page lists every asset by its folder name: that table is the licence record.
    const folder = cleanName(path.basename(m.dir));
    const item = byName.get(folder) ?? byName.get(cleanName(m.name));
    if (!item?.license) { skipped.push([folder, `not in the asset table of ${meta.page}`]); continue; }
    candidates.push({ kind: kindOf(m.file, dir), name: folder, dir: m.dir, mhclo: m.file, pack: meta.pack, license: item.license, author: item.author, source: item.source || meta.page, page: meta.page });
  }
}
// Inbox: data/characters/inbox/<any folder>/ with .mhclo files anywhere below. Licence and
// author come from an optional pack.json next to them ({ license, author, source, items:
// { "<name>": { license, author, source, category, slot } } }), else from the .mhclo header
// ("# license CC0", "# author ..."). Only CC0 and CC-BY are taken.
if (fs.existsSync(INBOX)) {
  for (const entry of fs.readdirSync(INBOX).sort()) {
    const dir = path.join(INBOX, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8')); } catch { /* no pack.json */ }
    for (const m of findMhclo(dir)) {
      const name = cleanName(m.name);
      const own = meta.items?.[m.name] ?? meta.items?.[name] ?? {};
      const head = headerInfo(fs.readFileSync(m.file, 'utf8'));
      const license = normalizeLicense(own.license) ?? head.license ?? normalizeLicense(meta.license);
      if (!license) { skipped.push([name, `inbox/${entry}: no CC0 or CC-BY licence in pack.json or the .mhclo header`]); continue; }
      const author = own.author ?? head.author ?? meta.author ?? null;
      if (license !== 'CC0-1.0' && !author) { skipped.push([name, `inbox/${entry}: CC-BY needs an author to credit`]); continue; }
      candidates.push({ kind: own.kind ?? kindOf(m.file, dir), name, dir: m.dir, mhclo: m.file, pack: `inbox/${entry}`, license, author, source: own.source ?? meta.source ?? head.homepage ?? null, category: own.category, slot: own.slot, label: own.label });
    }
  }
}

await fsp.mkdir(path.join(CACHE, 'proxies'), { recursive: true });
await fsp.mkdir(path.join(OUT, 'proxies', 'thumbs'), { recursive: true });
const proxyIndex = [];
const taken = new Set(BUILTIN.map(([, n]) => n));
let cachedCount = 0;
for (const c of candidates) {
  if (taken.has(c.name)) { skipped.push([c.name, `a second item of that name (${c.pack})`]); continue; }
  const st = fs.statSync(c.mhclo);
  const key = `${PROXY_VERSION}|${c.mhclo}|${st.size}|${Math.round(st.mtimeMs)}`;
  const cf = (ext) => path.join(CACHE, 'proxies', `${c.name}.${ext}`);
  let entry = null;
  if (!FRESH && fs.existsSync(cf('entry.json'))) {
    try {
      const e = JSON.parse(fs.readFileSync(cf('entry.json'), 'utf8'));
      if (e.key === key && (e.skip || (fs.existsSync(cf('glb')) && fs.existsSync(cf('json'))))) entry = e;
    } catch { /* rebuilt below */ }
  }
  if (entry) cachedCount++;
  else {
    try {
      const small = ['hat', 'glasses', 'mask', 'gloves', 'socks', 'beard', 'moustache', 'accessory'].includes(classify(c.kind, c.name, c.pack).slot);
      const p = buildProxy(c.kind, c.name, c.dir, { mhclo: c.mhclo, small, pack: !c.system, source: { pack: c.pack, license: c.license, author: c.author, url: c.source } });
      const glb = await writeSkinnedGlb({ meshes: [p.mesh], skeleton, extras: { proxy: c.name, type: c.kind, license: c.license, author: c.author ?? undefined } });
      await fsp.writeFile(cf('glb'), glb);
      await fsp.writeFile(cf('json'), JSON.stringify(p.json));
      // MakeHuman's rendered thumbnail (a PNG named .thumb), if the item has one.
      const thumb = fs.readdirSync(c.dir).find((x) => x.toLowerCase().endsWith('.thumb'));
      let hasThumb = false;
      if (thumb) {
        try { await fsp.writeFile(cf('png'), encodePng(fit(readImage(path.join(c.dir, thumb)), TEX.thumb))); hasThumb = true; } catch { /* not an image */ }
      }
      entry = { key, tags: p.json.tags, zDepth: p.json.zDepth, verts: p.verts, bytes: glb.length, thumb: hasThumb, hides: p.json.deleteVerts.length, alpha: p.mesh.material.alphaMode ?? 'OPAQUE' };
      log(`proxy ${c.kind}/${c.name}: ${p.verts} vertices, ${p.reanchored} re-anchored, glb ${(glb.length / 1e6).toFixed(2)} MB`);
    } catch (err) {
      entry = { key, skip: err.message };
    }
    texCache.clear();
    await fsp.writeFile(cf('entry.json'), JSON.stringify(entry));
  }
  if (entry.skip) { skipped.push([c.name, entry.skip]); continue; }
  taken.add(c.name);
  await fsp.copyFile(cf('glb'), path.join(OUT, 'proxies', `${c.name}.glb`));
  await fsp.copyFile(cf('json'), path.join(OUT, 'proxies', `${c.name}.json`));
  if (entry.thumb) await fsp.copyFile(cf('png'), path.join(OUT, 'proxies', 'thumbs', `${c.name}.png`));
  const cls = classify(c.kind, c.name, c.pack, entry.tags);
  proxyIndex.push({
    name: c.name, kind: c.kind, category: c.category ?? cls.category, slot: c.slot ?? cls.slot, gender: cls.gender,
    label: c.label ?? prettyLabel(c.name, c.system ? null : c.author), tags: entry.tags, zDepth: entry.zDepth,
    glb: `proxies/${c.name}.glb`, json: `proxies/${c.name}.json`, ...(entry.thumb ? { thumb: `proxies/thumbs/${c.name}.png` } : {}),
    license: c.license, author: c.author ?? null, source: c.source ?? null, pack: c.pack, bytes: entry.bytes,
    mhclo: path.relative(path.join(ROOT, 'data', 'characters'), c.mhclo).split(path.sep).join('/'), // where it was built from (test.mjs)
  });
}
{
  const count = {};
  for (const p of proxyIndex) count[p.category] = (count[p.category] ?? 0) + 1;
  log(`wardrobe: ${proxyIndex.length} items (${cachedCount} from the cache): ${Object.entries(count).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  for (const [n, why] of skipped) log(`  skipped ${n}: ${why}`);
}
const builtin = [];
for (const [type, name, folder] of BUILTIN) {
  const p = buildProxy(type, name, path.join(sys.dir, ...folder.split('/').filter(Boolean)), { source: { pack: 'makehuman_system_assets', license: 'CC0-1.0' } });
  p.json.inBody = true;
  await fsp.writeFile(path.join(OUT, 'proxies', `${name}.json`), JSON.stringify(p.json));
  builtin.push(p);
  log(`body part ${name}: ${p.verts} vertices${p.reanchored ? `, ${p.reanchored} re-anchored` : ''}`);
}

// ---- 9. body.glb ------------------------------------------------------------------------------------------

const bodyJoints = new Uint16Array(GL_N * 4), bodyWeights = new Float32Array(GL_N * 4);
for (let g = 0; g < GL_N; g++) {
  const [j, w] = mhTop4[glToMh[g]];
  bodyJoints.set(j, g * 4);
  bodyWeights.set(w, g * 4);
}
const AUTO_SKIN = { caucasian: [0.843, 0.639, 0.517], african: [0.207, 0.113, 0.066], asian: [0.721, 0.568, 0.431] }; // MakeHuman autoskinblender.py
const mixTone = (w) => [0, 1, 2].map((c) => w.caucasian * AUTO_SKIN.caucasian[c] + w.african * AUTO_SKIN.african[c] + w.asian * AUTO_SKIN.asian[c]);
const defaultTone = mixTone({ caucasian: 1 / 3, african: 1 / 3, asian: 1 / 3 });
const bodyIdx = Uint32Array.from(bodyTris);
const bodyMesh = {
  name: 'body',
  positions: bodyPositions,
  normals: vertexNormals(bodyPositions, bodyIdx, weld),
  uvs: bodyUvs,
  joints: bodyJoints,
  weights: bodyWeights,
  indices: bodyIdx,
  material: { name: 'skin', color: [...defaultTone.map(srgbToLinear), 1], roughness: 0.55, metallic: 0 },
  extras: { vertexCount: GL_N, hidden: [BODY_N, KEPT_N], note: 'vertices hidden[0]..hidden[1]-1 are MakeHuman helper vertices (eyes, teeth, tongue anchors); no face uses them' },
};
const bodyGlb = await writeSkinnedGlb({ meshes: [bodyMesh, ...builtin.map((p) => p.mesh)], skeleton, extras: { rig: 'game_engine', source: 'MakeHuman hm08 (CC0)' } });
await fsp.writeFile(path.join(OUT, 'body.glb'), bodyGlb);
log(`body.glb ${(bodyGlb.length / 1e6).toFixed(2)} MB`, elapsed());

// ---- 10. skins and eyes ---------------------------------------------------------------------------------

const skinsOut = [];
for (const s of SKINS) {
  const dir = path.join(sys.dir, 'skins', s);
  const mat = parseMhmat(fs.readFileSync(path.join(dir, `${s}.mhmat`), 'utf8'));
  const img = fit(readImage(path.join(dir, path.basename(mat.diffuseTexture))), TEX.skin);
  await fsp.writeFile(path.join(OUT, 'skins', `${s}.jpg`), encodeJpeg(img, 88));
  const [ageName, eth, gender] = s.split('_');
  // Tone: average of the torso/face area of the texture (upper half of the hm08 UV layout).
  skinsOut.push({ id: s, label: `${ageName === 'middleage' ? 'Middle-aged' : ageName[0].toUpperCase() + ageName.slice(1)} ${eth} ${gender}`, texture: `skins/${s}.jpg`, color: '#ffffff', swatch: averageColor(img), gender, age: ageName, ethnicity: eth, source: `skins/${s} (makehuman_system_assets, CC0)` });
}
const eyesOut = [];
for (const e of EYE_COLORS) {
  const mat = parseMhmat(fs.readFileSync(path.join(sys.dir, 'eyes', 'materials', `${e}.mhmat`), 'utf8'));
  const img = fit(readImage(path.join(sys.dir, 'eyes', 'materials', path.basename(mat.diffuseTexture))), TEX.eye);
  await fsp.writeFile(path.join(OUT, 'eyes', `${e}.png`), encodePng(img));
  // Iris color: the ring around the pupil of the first eye in the texture.
  const iris = averageColor(img, (u, v) => { const d = Math.hypot(u - 0.293, v - 0.703); return d > 0.05 && d < 0.1; });
  eyesOut.push({ id: e, label: e === 'brownlight' ? 'Light brown' : e === 'lightblue' ? 'Light blue' : e === 'deepblue' ? 'Deep blue' : e === 'bluegreen' ? 'Blue-green' : e[0].toUpperCase() + e.slice(1), texture: `eyes/${e}.png`, swatch: iris });
}
const hex = (c) => '#' + c.map((x) => Math.round(Math.min(1, x) * 255).toString(16).padStart(2, '0')).join('');
const tones = [
  ['porcelain', [0.95, 0.80, 0.72]], ['fair', [0.90, 0.72, 0.60]], ['light', mixTone({ caucasian: 1, african: 0, asian: 0 })],
  ['medium', mixTone({ caucasian: 0, african: 0, asian: 1 })], ['olive', [0.64, 0.48, 0.34]], ['tan', [0.55, 0.38, 0.25]],
  ['brown', [0.42, 0.27, 0.17]], ['dark', [0.30, 0.18, 0.11]], ['deep', mixTone({ caucasian: 0, african: 1, asian: 0 })],
].map(([id, c]) => ({ id, label: id[0].toUpperCase() + id.slice(1), color: hex(c), swatch: hex(c) }));
await fsp.writeFile(path.join(OUT, 'skins.json'), JSON.stringify({
  format: 'world-mh-skins/1',
  note: 'skins: textured entries (texture on the body UVs, color = tint, #ffffff) and flat tones (color only, no texture). swatch = a representative color for UI. eyes: texture for the "eyes" mesh in body.glb (do not tint it; swatch is the iris color for UI).',
  default: { skin: 'young_caucasian_male', eyes: 'brown' },
  auto: { note: 'MakeHuman autoskinblender.py: tone = sum(ethnic weight * color)', colors: Object.fromEntries(Object.entries(AUTO_SKIN).map(([k, c]) => [k, hex(c)])) },
  skins: [...skinsOut, ...tones.map((t) => ({ ...t, id: `tone_${t.id}` }))],
  eyes: eyesOut,
}, null, 1));
log(`skins: ${skinsOut.length} textures, ${tones.length} tones, ${eyesOut.length} eye colors`, elapsed());

// ---- 11. presets ---------------------------------------------------------------------------------------

const presets = {
  john: {
    name: 'John Doe',
    modifiers: { 'macrodetails/Gender': 1, 'macrodetails/Age': 0.55, 'macrodetails-universal/Muscle': 0.55, 'macrodetails-universal/Weight': 0.5, 'macrodetails-height/Height': 0.55, 'macrodetails-proportions/BodyProportions': 0.5 },
    skin: 'young_caucasian_male', eyes: 'brown', hair: 'short02', eyebrows: 'eyebrow001', eyelashes: 'eyelashes01', always: ['eyelashes01'],
    clothes: ['male_casualsuit06', 'shoes06'],
  },
  jane: {
    name: 'Jane Doe',
    modifiers: { 'macrodetails/Gender': 0, 'macrodetails/Age': 0.55, 'macrodetails-universal/Muscle': 0.5, 'macrodetails-universal/Weight': 0.5, 'macrodetails-height/Height': 0.5, 'macrodetails-proportions/BodyProportions': 0.5, 'breast/BreastSize': 0.5, 'breast/BreastFirmness': 0.5 },
    skin: 'young_caucasian_female', eyes: 'bluegreen', hair: 'ponytail01', eyebrows: 'eyebrow010', eyelashes: 'eyelashes02', always: ['eyelashes02'],
    clothes: ['female_casualsuit01', 'shoes05'],
  },
};
for (const [id, p] of Object.entries(presets)) await fsp.writeFile(path.join(OUT, 'presets', `${id}.json`), JSON.stringify(p, null, 1));

// ---- 11b. face expressions -----------------------------------------------------------------------------------

const exprOut = await bakeExpressionsInto(OUT);

// ---- 12. index + license record ---------------------------------------------------------------------------

await fsp.writeFile(path.join(OUT, 'proxies', 'index.json'), JSON.stringify({ proxies: proxyIndex, bodyParts: builtin.map((p) => ({ name: p.json.name, kind: p.json.type, json: `proxies/${p.json.name}.json`, inBody: true, mhclo: `src/system_assets/${BUILTIN.find((b) => b[1] === p.json.name)[2]}` })) }, null, 1));
await fsp.writeFile(path.join(OUT, 'index.json'), JSON.stringify({
  format: 'world-mh/1',
  body: 'body.glb',
  targets: 'targets.json',
  youngTargets: 'targets-young.json',
  joints: 'joints.json',
  modifiers: 'modifiers.json',
  skins: 'skins.json',
  ...(exprOut ? { expressions: 'expressions.json' } : {}),
  presets: Object.keys(presets).map((p) => `presets/${p}.json`),
  proxies: proxyIndex,
  bodyParts: builtin.map((p) => ({ name: p.json.name, type: p.json.type, json: `proxies/${p.json.name}.json` })),
}, null, 1));
const licenseText = fs.existsSync(path.join(SRC, 'makehuman', 'LICENSE.ASSETS.md')) ? fs.readFileSync(path.join(SRC, 'makehuman', 'LICENSE.ASSETS.md'), 'utf8') : '';
const credited = proxyIndex.filter((p) => p.license !== 'CC0-1.0');
await fsp.writeFile(path.join(OUT, 'LICENSE.json'), JSON.stringify({
  license: credited.length ? 'CC0-1.0 AND CC-BY-4.0' : 'CC0-1.0',
  statement: 'The body, targets, skeleton, skins and every wardrobe item marked CC0-1.0 are derived from MakeHuman data released under CC0 1.0 Universal (public domain dedication): no attribution is required; credit to the MakeHuman team is appreciated. Wardrobe items marked CC-BY-4.0 are by the authors listed under "attribution" and must be credited wherever they are used: the game lists them in its Credits panel while a character wears one. They were converted to glTF and refitted to this pipeline\'s body (changes were made).',
  attribution: credited.map((p) => ({ item: p.name, title: p.label, author: p.author, license: p.license, licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', source: p.source, pack: p.pack })),
  wardrobe: proxyIndex.map((p) => ({ item: p.name, kind: p.kind, category: p.category, license: p.license, author: p.author, source: p.source, pack: p.pack })),
  skippedItems: skipped.map(([item, reason]) => ({ item, reason })),
  licenseInfo: 'https://static.makehumancommunity.org/about/license.html',
  sources: [
    { what: 'base mesh hm08, targets, modifier definitions', from: MAKEHUMAN.repo, commit: mh.commit, paths: MAKEHUMAN.sparse, license: 'CC0-1.0 (LICENSE.ASSETS.md in the repo)' },
    { what: 'game_engine skeleton and weights (MPFB JSON form of MakeHuman game_engine.mhskel / weights)', from: MPFB.repo, commit: MPFB.commit, paths: MPFB.files.slice(0, 2), license: 'CC0-1.0 (MPFB LICENSE.md, section C: bundled assets incl. rigs)' },
    { what: 'clothes, hair, eyebrows, eyelashes, eyes, teeth, tongue, skins', from: sys.url, page: SYSTEM_ASSETS.page, entries: wanted, license: 'CC0-1.0 (every listed asset is CC0 on the pack page)' },
    ...packDirs.map((d) => { const m = JSON.parse(fs.readFileSync(path.join(d, 'pack.json'), 'utf8')); return { what: `asset pack ${m.pack} (${m.items.length} assets)`, from: m.url, page: m.page, fetched: m.fetched, license: `${m.license} (per asset on the pack page)` }; }),
    ...(fs.existsSync(INBOX) ? [{ what: 'local drops', from: 'data/characters/inbox/', license: 'per item: pack.json or the .mhclo header (CC0 or CC-BY only)' }] : []),
    ...(exprOut ? exprSources : []),
  ],
  builtBy: 'tools/characters/build.mjs',
}, null, 1));
if (licenseText) await fsp.writeFile(path.join(OUT, 'LICENSE-CC0.txt'), licenseText);

// ---- summary ------------------------------------------------------------------------------------------------

let total = 0;
const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else total += fs.statSync(p).size; } };
walk(OUT);
await fsp.rm(`${FINAL}.old`, { recursive: true, force: true });
if (fs.existsSync(FINAL)) await fsp.rename(FINAL, `${FINAL}.old`);
await fsp.rename(OUT, FINAL);
await fsp.rm(`${FINAL}.old`, { recursive: true, force: true }).catch(() => {});
log(`done in ${elapsed()}: ${modifiers.length} modifiers, ${packs.main.length} + ${packs.young.length} targets, ${proxyIndex.length} wardrobe items, output ${(total / 1e6).toFixed(1)} MB in ${path.relative(ROOT, FINAL)}`);
