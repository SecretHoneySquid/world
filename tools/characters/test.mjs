#!/usr/bin/env node
// Self-check for data/characters/mh/ (run after `npm run build:characters`):
//
//  1. Applies the John preset the way a runtime would, from the output data only
//     (modifiers.json rules -> target weights -> targets.bin deltas on body.glb).
//  2. Recomputes the same body independently with MakeHuman's own semantics, straight from
//     the source .target files (a port of human.py _set*Vals + humanmodifier.getTargetWeights)
//     on the full hm08 mesh, and compares vertex by vertex.
//  3. Height modifier: taller when it goes up; John's height is plausible.
//  4. Joints: base + sum(weight * delta) equals the joints MakeHuman derives from the moved
//     joint cubes, and the skeleton stays sensible (order of joints along the body).
//  5. Proxies: refit with the exported refs vs MakeHuman's own .mhclo fit on the full mesh.
//  6. Limits: safe ranges inside MakeHuman's, the age rules, the stacking budget.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { parseObj, groupVertices, parseTarget, indexTargets, parseMhclo } from './lib/mh.mjs';
import { TriangleGrid } from './lib/surface.mjs';
import { clampModifiers, applyBudget } from '../../public/js/character-limits.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(ROOT, 'data', 'characters', 'mh');
const SRC = path.join(ROOT, 'data', 'characters', 'src');
const MHDATA = path.join(SRC, 'makehuman', 'makehuman', 'data');

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures++; };
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));

// ---- output data -------------------------------------------------------------------------------

const targetsJson = readJson('targets.json');
const bin = fs.readFileSync(path.join(OUT, 'targets.bin'));
const mods = readJson('modifiers.json');
const joints = readJson('joints.json');
const john = readJson('presets/john.json');
const jane = readJson('presets/jane.json');
const doc = await new NodeIO().read(path.join(OUT, 'body.glb'));
const meshPositions = Object.fromEntries(doc.getRoot().listMeshes().map((m) => [m.getName(), m.listPrimitives()[0].getAttribute('POSITION').getArray()]));
const basePos = meshPositions.body;
const N = targetsJson.vertexCount;
check(basePos.length === N * 3, `body.glb body mesh has vertexCount (${N}) vertices`);

function target(name) {
  const t = targetsJson.targets[name];
  const ab = bin.buffer.slice(bin.byteOffset + t.offset, bin.byteOffset + t.offset + t.count * 10);
  return { idx: new Uint32Array(ab, 0, t.count), d: new Int16Array(ab, t.count * 4, t.count * 3), scale: t.scale };
}

const interp = (pts, x) => {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0 || 1); }
  return pts[pts.length - 1][1];
};
/** Data-driven target weights, as a runtime computes them from modifiers.json. */
function weightsFromData(values) {
  const v = {};
  // MakeHuman's own ranges (rawMin / rawMax): these checks compare against MakeHuman, not the limits.
  for (const m of mods.modifiers) v[m.id] = Math.min(m.rawMax ?? m.max, Math.max(m.id === 'macrodetails/Age' ? m.rawYoungMin ?? m.youngMin ?? m.min : m.rawMin ?? m.min, values[m.id] ?? m.default));
  const eth = mods.macro.ethnic, sum = eth.reduce((s, id) => s + v[id], 0);
  for (const id of eth) v[id] = sum > 0 ? v[id] / sum : 1 / 3;
  const lv = {};
  for (const def of Object.values(mods.macro.variables)) for (const [name, pts] of Object.entries(def.levels)) lv[name] = interp(pts, v[def.modifier]);
  const factor = (f) => lv[f];
  const w = new Map();
  for (const t of mods.macro.targets) w.set(t.target, (w.get(t.target) ?? 0) + t.levels.reduce((p, f) => p * factor(f), 1));
  for (const m of mods.modifiers) {
    for (const t of m.targets) {
      const x = v[m.id];
      const side = t.side === 'incr' ? Math.max(0, x) : t.side === 'decr' ? Math.max(0, -x) : 1 - Math.abs(x);
      w.set(t.target, (w.get(t.target) ?? 0) + side * (t.levels ?? []).reduce((p, f) => p * factor(f), 1));
    }
  }
  return w;
}
function bake(weights) {
  const pos = Float64Array.from(basePos);
  for (const [name, w] of weights) {
    if (!w || !targetsJson.targets[name]) continue;
    const t = target(name);
    const k = w * t.scale;
    for (let i = 0; i < t.idx.length; i++) {
      const g = t.idx[i] * 3;
      pos[g] += k * t.d[i * 3]; pos[g + 1] += k * t.d[i * 3 + 1]; pos[g + 2] += k * t.d[i * 3 + 2];
    }
  }
  return pos;
}
const bodyHeight = (pos) => {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < targetsJson.bodyVertexCount; i++) { lo = Math.min(lo, pos[i * 3 + 1]); hi = Math.max(hi, pos[i * 3 + 1]); }
  return hi - lo;
};
function bakeJoints(weights) {
  const out = {};
  for (const [b, j] of Object.entries(joints.bones)) out[b] = [...j.head, ...j.tail];
  for (const [name, w] of weights) {
    if (!w) continue;
    for (const [b, d] of Object.entries(joints.deltas[name] ?? {})) for (let k = 0; k < 6; k++) out[b][k] += w * d[k];
  }
  return out;
}

// ---- MakeHuman reference (independent of modifiers.json / targets.bin) --------------------------------

const base = parseObj(fs.readFileSync(path.join(MHDATA, '3dobjs', 'base.obj'), 'utf8'));
const groups = groupVertices(base);
const GROUND = [...groups['joint-ground']].reduce((s, v) => s + base.v[v * 3 + 1], 0) / 8;
const index = indexTargets(path.join(MHDATA, 'targets'));
const byKey = new Map();
for (const t of index) { const k = t.key.join('-'); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(t); }

/** human.py: macro variable values -> xVal factors. */
function humanVals(h) {
  const val = {};
  val.male = h.gender; val.female = 1 - h.gender;
  if (h.age < 0.5) {
    val.old = 0; val.baby = Math.max(0, 1 - h.age * 5.333); val.young = Math.max(0, (h.age - 0.1875) * 3.2); val.child = Math.max(0, Math.min(1, 5.333 * h.age) - val.young);
  } else { val.child = 0; val.baby = 0; val.old = Math.max(0, h.age * 2 - 1); val.young = 1 - val.old; }
  const tri3 = (x, lo, avg, hi, avgRule) => {
    val[hi] = Math.max(0, x * 2 - 1); val[lo] = Math.max(0, 1 - x * 2);
    val[avg] = avgRule ? (val[hi] > val[lo] ? 1 - val[hi] : 1 - val[lo]) : 1 - (val[hi] + val[lo]);
  };
  tri3(h.weight, 'minweight', 'averageweight', 'maxweight');
  tri3(h.muscle, 'minmuscle', 'averagemuscle', 'maxmuscle');
  tri3(h.height, 'minheight', 'averageheight', 'maxheight', true);
  tri3(h.breastSize, 'mincup', 'averagecup', 'maxcup', true);
  tri3(h.breastFirmness, 'minfirmness', 'averagefirmness', 'maxfirmness', true);
  tri3(h.proportions, 'uncommonproportions', 'regularproportions', 'idealproportions', true);
  const s = h.african + h.asian + h.caucasian;
  val.african = h.african / s; val.asian = h.asian / s; val.caucasian = h.caucasian / s;
  return val;
}
/** humanmodifier.py getTargetWeights over modeling_modifiers.json, for a preset's values. */
function mhWeights(values) {
  const g = (id, d) => values[id] ?? d;
  const h = {
    gender: g('macrodetails/Gender', 0.5), age: g('macrodetails/Age', 0.5), muscle: g('macrodetails-universal/Muscle', 0.5), weight: g('macrodetails-universal/Weight', 0.5),
    height: g('macrodetails-height/Height', 0.5), proportions: g('macrodetails-proportions/BodyProportions', 0.5), breastSize: g('breast/BreastSize', 0.5), breastFirmness: g('breast/BreastFirmness', 0.5),
    african: g('macrodetails/African', 1 / 3), asian: g('macrodetails/Asian', 1 / 3), caucasian: g('macrodetails/Caucasian', 1 / 3),
  };
  const val = humanVals(h);
  const defs = JSON.parse(fs.readFileSync(path.join(MHDATA, 'modifiers', 'modeling_modifiers.json'), 'utf8'));
  const w = new Map();
  for (const grp of defs) {
    if (grp.group === 'genitals') continue;
    for (const m of grp.modifiers) {
      if (m.macrovar) {
        for (const t of byKey.get(grp.group) ?? []) w.set(t.name, t.vars.reduce((p, f) => p * val[f], 1)); // factors[groupName] = 1
        continue;
      }
      const tn = `${grp.group}-${m.target}`;
      const id = `${grp.group}/${m.min && m.max ? `${m.target}-${m.min}|${m.max}` : m.target}`;
      const x = values[id] ?? 0;
      const sides = m.min && m.max ? [[`${tn}-${m.min}`, Math.max(0, -x)], [`${tn}-${m.max}`, Math.max(0, x)]] : [[tn, Math.max(0, x)]];
      for (const [key, s] of sides) for (const t of byKey.get(key) ?? []) w.set(t.name, s * t.vars.reduce((p, f) => p * val[f], 1));
    }
  }
  return w;
}
const srcCache = new Map();
function mhBake(weights) {
  const pos = Float64Array.from(base.v);
  for (const [name, w] of weights) {
    if (!w) continue;
    if (!srcCache.has(name)) srcCache.set(name, parseTarget(fs.readFileSync(index.find((t) => t.name === name).file, 'utf8')));
    const { idx, d } = srcCache.get(name);
    for (let k = 0; k < idx.length; k++) { pos[idx[k] * 3] += w * d[k * 3]; pos[idx[k] * 3 + 1] += w * d[k * 3 + 1]; pos[idx[k] * 3 + 2] += w * d[k * 3 + 2]; }
  }
  return pos; // decimeters, MakeHuman space
}
const toGl = (pos, v) => [pos[v * 3] * 0.1, (pos[v * 3 + 1] - GROUND) * 0.1, pos[v * 3 + 2] * 0.1];

// gl vertex -> MakeHuman vertex, from targets.json's layout description
const glToMh = new Int32Array(N);
{
  for (let i = 0; i < targetsJson.bodyVertexCount; i++) glToMh[i] = i;
  for (const [g, r] of Object.entries(targetsJson.helpers)) {
    const vs = [...groups[`helper-${g}`]].sort((a, b) => a - b);
    vs.forEach((v, k) => (glToMh[r[0] + k] = v));
  }
  for (const [dup, canon] of targetsJson.seams) glToMh[dup] = glToMh[canon];
}

// ---- 1+2: John vs MakeHuman --------------------------------------------------------------------------

const values = { ...john.modifiers, 'nose/nose-hump-decr|incr': 0.6, 'chin/chin-width-decr|incr': -0.4, 'armslegs/r-upperarm-fat-decr|incr': 0.5 };
const wData = weightsFromData(values);
const wMh = mhWeights(values);
let wErr = 0;
for (const [n, w] of wMh) if (targetsJson.targets[n]) wErr = Math.max(wErr, Math.abs(w - (wData.get(n) ?? 0)));
check(wErr < 1e-9, `target weights from modifiers.json match MakeHuman's getTargetWeights (max diff ${wErr.toExponential(1)})`);
const johnPos = bake(wData);
const mhPos = mhBake(wMh);
let maxErr = 0, sumErr = 0;
for (let g = 0; g < N; g++) {
  const e = toGl(mhPos, glToMh[g]);
  const d = Math.hypot(e[0] - johnPos[g * 3], e[1] - johnPos[g * 3 + 1], e[2] - johnPos[g * 3 + 2]);
  maxErr = Math.max(maxErr, d); sumErr += d;
}
check(maxErr < 2e-4, `John (+ nose/chin/arm sliders) baked from targets.bin matches MakeHuman on all ${N} vertices: max ${(maxErr * 1000).toFixed(3)} mm, mean ${((sumErr / N) * 1000).toFixed(4)} mm`);

// ---- 3: height -----------------------------------------------------------------------------------------

const hJohn = bodyHeight(johnPos);
check(hJohn > 1.65 && hJohn < 1.95, `John is ${hJohn.toFixed(3)} m tall`);
const hJane = bodyHeight(bake(weightsFromData(jane.modifiers)));
check(hJane > 1.5 && hJane < hJohn, `Jane is ${hJane.toFixed(3)} m tall`);
const heights = [0, 0.25, 0.5, 0.75, 1].map((x) => bodyHeight(bake(weightsFromData({ ...john.modifiers, 'macrodetails-height/Height': x }))));
check(heights.every((h, i) => i === 0 || h > heights[i - 1] + 0.01), `Height modifier 0..1 makes John taller: ${heights.map((h) => h.toFixed(3)).join(' < ')} m`);

// ---- 4: joints -------------------------------------------------------------------------------------------

const rig = JSON.parse(fs.readFileSync(path.join(SRC, 'mpfb2', 'rig.game_engine.json'), 'utf8'));
const endVerts = (e) => (e.strategy === 'CUBE' ? [...groups[e.cube_name]] : e.vertex_indices);
const jJohn = bakeJoints(wData);
let jErr = 0;
for (const [b, r] of Object.entries(rig)) {
  for (const [k, e] of [[0, r.head], [3, r.tail]]) {
    const vs = endVerts(e);
    const m = [0, 1, 2].map((c) => vs.reduce((s, v) => s + toGl(mhPos, v)[c], 0) / vs.length);
    jErr = Math.max(jErr, Math.hypot(m[0] - jJohn[b][k], m[1] - jJohn[b][k + 1], m[2] - jJohn[b][k + 2]));
  }
}
check(jErr < 2e-4, `John's joints from joints.json deltas match MakeHuman's joint cubes: max ${(jErr * 1000).toFixed(3)} mm`);
const y = (b) => jJohn[b][1];
check(y('head') > y('neck_01') && y('neck_01') > y('spine_03') && y('spine_03') > y('spine_02') && y('spine_02') > y('spine_01') && y('spine_01') > y('pelvis'), 'spine joints go up from pelvis to head');
check(['l', 'r'].every((s) => y(`thigh_${s}`) > y(`calf_${s}`) && y(`calf_${s}`) > y(`foot_${s}`) && y(`foot_${s}`) > 0), 'legs: hip > knee > ankle > ground');
check(jJohn.hand_l[0] > jJohn.lowerarm_l[0] && jJohn.lowerarm_l[0] > jJohn.upperarm_l[0] && jJohn.hand_r[0] < 0, 'arms: left arm on +x, joints outward to the hand');
// Every joint lies inside the body: close to its nearest body vertex.
let worst = ['', 0];
for (const b of Object.keys(jJohn)) {
  if (b === 'Root') continue;
  let best = Infinity;
  for (let g = 0; g < targetsJson.bodyVertexCount; g++) best = Math.min(best, Math.hypot(johnPos[g * 3] - jJohn[b][0], johnPos[g * 3 + 1] - jJohn[b][1], johnPos[g * 3 + 2] - jJohn[b][2]));
  if (best > worst[1]) worst = [b, best];
}
check(worst[1] < 0.15, `all joints sit within the body (farthest from the skin: ${worst[0]}, ${(worst[1] * 100).toFixed(1)} cm)`);
const jTall = bakeJoints(weightsFromData({ ...john.modifiers, 'macrodetails-height/Height': 1 }));
const jShort = bakeJoints(weightsFromData({ ...john.modifiers, 'macrodetails-height/Height': 0 }));
const legLen = (j) => j.thigh_l[1] - j.foot_l[1];
check(jTall.head[1] - jTall.Root[1] > jShort.head[1] - jShort.Root[1] + 0.05 && legLen(jTall) > legLen(jShort), `taller John: head ${((jTall.head[1] - jTall.Root[1]) * 100).toFixed(1)} vs ${((jShort.head[1] - jShort.Root[1]) * 100).toFixed(1)} cm above the ground joint, legs ${(legLen(jTall) * 100).toFixed(1)} vs ${(legLen(jShort) * 100).toFixed(1)} cm`);
const groundGap = Math.min(...Array.from({ length: targetsJson.bodyVertexCount }, (_, g) => johnPos[g * 3 + 1])) - jJohn.Root[1];
check(Math.abs(groundGap) < 0.01, `Root (ground joint) stays under the soles after reshaping (gap ${(groundGap * 1000).toFixed(1)} mm)`);

// ---- 5: proxies ------------------------------------------------------------------------------------------

function refit(p, pos) {
  const s = ['x', 'y', 'z'].map((a, n) => (p.scale[a] ? Math.abs(pos[p.scale[a][0] * 3 + n] - pos[p.scale[a][1] * 3 + n]) / p.scale[a][2] : 1));
  return p.refs.map(([i0, i1, i2, w0, w1, w2, ox, oy, oz]) => [0, 1, 2].map((c) => w0 * pos[i0 * 3 + c] + w1 * pos[i1 * 3 + c] + w2 * pos[i2 * 3 + c] + s[c] * [ox, oy, oz][c]));
}
const sysDir = path.join(SRC, 'system_assets');
// Signed distance to John's skin (outward positive), for the penetration check.
const bodyPrim = doc.getRoot().listMeshes().find((m) => m.getName() === 'body').listPrimitives()[0];
const bIdx = bodyPrim.getIndices().getArray();
const bTris = [];
for (let i = 0; i < bIdx.length; i += 3) bTris.push([bIdx[i], bIdx[i + 1], bIdx[i + 2]]);
const jp = (g) => [johnPos[g * 3], johnPos[g * 3 + 1], johnPos[g * 3 + 2]];
const johnGrid = new TriangleGrid(bTris, jp, 0.03);
function signedDist(q) {
  const hit = johnGrid.nearest(q, null, 0.5);
  if (!hit) return Infinity;
  const [a, b, c] = bTris[hit.tri].map(jp);
  const n = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]), (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
  const side = Math.sign(n[0] * (q[0] - hit.point[0]) + n[1] * (q[1] - hit.point[1]) + n[2] * (q[2] - hit.point[2]));
  return side * hit.dist;
}
const insideShare = (pts) => pts.filter((q) => signedDist(q) < -0.002).length / pts.length;
const idx = readJson('proxies/index.json');
const proxyStats = { n: 0, mean: 0, max: 0, off: [] };
for (const entry of [...idx.proxies, ...idx.bodyParts]) {
  const p = readJson(entry.json);
  // Base fit reproduces the GLB positions.
  const glbPos = entry.glb ? (await new NodeIO().read(path.join(OUT, entry.glb))).getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('POSITION').getArray() : meshPositions[p.name];
  const baseFit = refit(p, basePos);
  let e0 = 0;
  baseFit.forEach((q, i) => (e0 = Math.max(e0, Math.hypot(q[0] - glbPos[i * 3], q[1] - glbPos[i * 3 + 1], q[2] - glbPos[i * 3 + 2]))));
  // John: exported refs vs MakeHuman's .mhclo on the full mesh.
  const src = path.join(ROOT, 'data', 'characters', ...entry.mhclo.split('/'));
  const dir = src.endsWith('.mhclo') ? path.dirname(src) : src;
  const clo = parseMhclo(fs.readFileSync(src.endsWith('.mhclo') ? src : path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.mhclo'))), 'utf8'));
  const M = ['x', 'y', 'z'].map((a, n) => (clo.scale[a] ? Math.abs(mhPos[clo.scale[a][0] * 3 + n] - mhPos[clo.scale[a][1] * 3 + n]) / clo.scale[a][2] : 1));
  const objV = parseObj(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.toLowerCase() === path.basename(clo.obj).toLowerCase())), 'utf8'));
  // gl vertex -> obj vertex: same order as the build (unique v/vt pairs in face order)
  const seen = new Map(), order = [];
  for (const f of objV.faces) f.v.forEach((v, k) => { const key = `${v}/${f.vt[k]}`; if (!seen.has(key)) { seen.set(key, 1); order.push(v); } });
  const fitJohn = refit(p, johnPos);
  let eMax = 0, eSum = 0;
  const mhFit = [];
  order.forEach((v, i) => {
    const [a, b, c, w0, w1, w2, ox, oy, oz] = clo.refs[v];
    const q = [0, 1, 2].map((k) => w0 * mhPos[a * 3 + k] + w1 * mhPos[b * 3 + k] + w2 * mhPos[c * 3 + k] + M[k] * [ox, oy, oz][k]);
    const e = [q[0] * 0.1, (q[1] - GROUND) * 0.1, q[2] * 0.1];
    mhFit.push(e);
    const d = Math.hypot(e[0] - fitJohn[i][0], e[1] - fitJohn[i][1], e[2] - fitJohn[i][2]);
    eMax = Math.max(eMax, d); eSum += d;
  });
  const mean = eSum / order.length;
  // Proxies on kept vertices must match MakeHuman exactly; re-anchored ones (helper refs dropped) closely.
  const exact = !p.refs.some((r, i) => r[0] < 0) && mean < 1e-5;
  let extra = '';
  let ok = e0 < 1e-4 && (exact || (mean < 0.006 && eMax < 0.04));
  const community = entry.pack && entry.pack !== 'makehuman_system_assets';
  if (!community && ['clothes', 'hair'].includes(p.type)) {
    const ours = insideShare(fitJohn), theirs = insideShare(mhFit);
    extra = `; inside John's skin (>2 mm): ${(ours * 100).toFixed(1)}% vs MakeHuman's own fit ${(theirs * 100).toFixed(1)}%`;
    ok &&= ours <= theirs + 0.02;
  }
  // Community items are reported, not failed: some were made on other body shapes.
  if (community) { proxyStats.n++; proxyStats.mean += mean; proxyStats.max = Math.max(proxyStats.max, eMax); if (!ok) proxyStats.off.push(`${p.name} (mean ${(mean * 1000).toFixed(1)} mm, max ${(eMax * 1000).toFixed(0)} mm)`); continue; }
  check(ok, `proxy ${p.name} (${p.type}): base fit ${(e0 * 1000).toFixed(3)} mm; on John vs MakeHuman fit: mean ${(mean * 1000).toFixed(2)} mm, max ${(eMax * 1000).toFixed(1)} mm${extra}`);
}

check(proxyStats.off.length <= proxyStats.n * 0.1, `${proxyStats.n} community wardrobe items: refit on John vs MakeHuman's own fit, mean ${((proxyStats.mean / Math.max(1, proxyStats.n)) * 1000).toFixed(2)} mm, worst ${(proxyStats.max * 1000).toFixed(0)} mm; ${proxyStats.off.length} outside the tolerance${proxyStats.off.length ? ': ' + proxyStats.off.slice(0, 8).join(', ') : ''}`);

// ---- limits ---------------------------------------------------------------------------------------------

{
  const L = mods.limits;
  check(!!L?.budgets && !!L?.macro?.rules?.length, 'modifiers.json carries the limits (budgets and macro rules)');
  const inside = mods.modifiers.every((m) => m.macro || (m.min >= m.rawMin - 1e-9 && m.max <= m.rawMax + 1e-9 && m.min <= (m.default ?? 0) && m.max >= (m.default ?? 0)));
  check(inside, `every safe range lies inside MakeHuman's and contains the default (${mods.modifiers.filter((m) => !m.macro && (m.min !== m.rawMin || m.max !== m.rawMax)).length} tightened)`);
  const H = 'macrodetails-height/Height', A = 'macrodetails/Age';
  const child = clampModifiers(mods.modifiers, L, { [A]: 0, [H]: 1, 'macrodetails-universal/Muscle': 1 });
  const adult = clampModifiers(mods.modifiers, L, { [A]: 0.5, [H]: 1 });
  const hAdult = bodyHeight(bake(weightsFromData({ ...john.modifiers, ...adult }))), hShort = bodyHeight(bake(weightsFromData({ ...jane.modifiers, ...clampModifiers(mods.modifiers, L, { [H]: 0 }) })));
  check(child[A] >= 0.08 && child[H] <= 0.6 && child['macrodetails-universal/Muscle'] <= 0.55, `youngest, tallest, most muscular child after the clamp: age ${child[A]}, height slider ${child[H]}, muscle ${child['macrodetails-universal/Muscle']}`);
  check(hAdult < 2.12 && hShort > 1.38, `adult statures stay human: tallest John ${hAdult.toFixed(2)} m, shortest Jane ${hShort.toFixed(2)} m`);
  const raw = clampModifiers(mods.modifiers, L, { [H]: 1 }, { unrealistic: true });
  check(raw[H] === 1, 'unrealistic: true keeps MakeHuman\'s raw range');
  const all = {};
  for (const m of mods.modifiers) all[m.id] = m.macro ? m.default : m.max;
  const b = applyBudget(mods.modifiers, L, all);
  const nose = mods.modifiers.filter((m) => m.part === 'nose');
  const D = Math.hypot(...nose.map((m) => b.values[m.id] / m.max));
  check(b.scale.face < 1 && b.scale.nose < 1 && D <= L.budgets.part + 1e-6, `every slider at its extreme is scaled down (nose to ${Math.round(b.scale.nose * 100)}%, then the face to ${Math.round(b.scale.face * 100)}%, nose deviation ${D.toFixed(2)} of budget ${L.budgets.part})`);
  const one = applyBudget(mods.modifiers, L, { ...Object.fromEntries(mods.modifiers.map((m) => [m.id, m.default])), 'nose/nose-hump-decr|incr': 1 });
  check(!Object.keys(one.scale).length, 'one extreme feature alone is left as it is');
}

// ---- 7. face expressions (expressions.json / .bin, lib/expressions.mjs) ----------------------------------
if (fs.existsSync(path.join(OUT, 'expressions.json'))) {
  const ex = JSON.parse(fs.readFileSync(path.join(OUT, 'expressions.json'), 'utf8'));
  const bin = fs.readFileSync(path.join(OUT, 'expressions.bin'));
  const tjson = JSON.parse(fs.readFileSync(path.join(OUT, 'targets.json'), 'utf8'));
  const unit = (name) => {
    const u = ex.poseUnits.find((x) => x.name === name);
    const idx = new Uint32Array(bin.buffer.slice(bin.byteOffset + u.offset, bin.byteOffset + u.offset + u.count * 4));
    const q = new Int16Array(bin.buffer.slice(bin.byteOffset + u.offset + u.count * 4, bin.byteOffset + u.offset + u.count * 10));
    const d = new Map();
    idx.forEach((v, k) => d.set(v, [q[3 * k] * u.scale, q[3 * k + 1] * u.scale, q[3 * k + 2] * u.scale]));
    return d;
  };
  check(ex.poseUnits.length === 59 && ex.vertexCount === tjson.vertexCount, `${ex.poseUnits.length} pose units on the body's ${ex.vertexCount} vertices`);
  check(ex.poseUnits.every((u) => u.count > 0 && u.offset + u.count * 10 <= bin.length), 'every unit moves something and lies inside expressions.bin');
  const mean = (d, c, filter = () => true) => { let s = 0, n = 0; for (const [v, x] of d) if (filter(v)) (s += x[c]), n++; return n ? s / n : 0; };
  const tongue = tjson.helpers.tongue;
  check(mean(unit('LeftUpperLidClosed'), 1) < -0.001 && mean(unit('LeftUpperLidOpen'), 1) > 0.0005, 'lids: "closed" moves the upper lid down, "open" up');
  check(mean(unit('TongueOut'), 2, (v) => v >= tongue[0] && v < tongue[0] + tongue[1]) > 0.02, 'TongueOut moves the tongue helper forward (+Z) by centimeters');
  check(mean(unit('JawDrop'), 1) < -0.002, 'JawDrop moves the chin down');
  const l = unit('LeftBrowDown'), r = unit('RightBrowDown');
  check(mean(l, 0) * mean(r, 0) < 0 && Math.abs(mean(l, 1) - mean(r, 1)) < 1e-4, 'left / right units mirror each other (opposite x, same y)');
  const seamOk = tjson.seams.every(([copy, orig]) => { const d = unit('JawDropStretched'); const a = d.get(copy), b = d.get(orig); return (!a && !b) || (a && b && a.every((x, c) => Math.abs(x - b[c]) < 1e-9)); });
  check(seamOk, 'seam copies carry the same deltas as their originals');
  const names = new Set(ex.poseUnits.map((u) => u.name));
  check(ex.presets.every((p) => Object.keys(p.units).every((u) => names.has(u))), `${ex.presets.length} presets, all made of known units`);
  const { expressionGate, yearsOf } = await import('../../public/js/character-limits.js');
  const byName = Object.fromEntries(ex.presets.map((p) => [p.name, p]));
  const gate = (name, years, mature, units = null) => expressionGate(units ? { units } : { name, units: byName[name].units }, { presets: ex.presets, ageYears: years, mature });
  check(ex.mature.presets.join() === 'pleasure,ahegao' && gate('ahegao', 30, true) === null && gate('ahegao', 30, false) === 'mature-off' && gate('pleasure', 17, true) === 'under-age' && gate('ahegao', yearsOf(0.15), true) === 'under-age', 'mature presets: only on adults (18+) in a mature world');
  check(gate(null, 10, true, byName.ahegao.units) === 'under-age' && gate('bliss', 8, false) === null && gate('tongue', 8, false) === null, 'their units alone are gated too; everyday faces (bliss, tongue out) are not');
  // The server's adult switch (server/adult.js, read at startup): without WORLD_DEV_ADULT=1 a world
  // saved with mature content on reads as off (the saved flag kept), mature faces are refused and
  // left out of the face data browsers get; with it, as before.
  const { execFileSync } = await import('node:child_process');
  const probe = (on) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { World } = await import('./server/world.js');
    const { expressionRefusal, clientCharacterJson } = await import('./server/characters.js');
    const w = new World({ mature: true });
    const sent = JSON.parse(clientCharacterJson('/assets/characters/mh/expressions.json'));
    console.log(JSON.stringify({ mature: w.mature, saved: w.toJSON().mature, refused: !!expressionRefusal({ base: 'jane' }, { name: 'ahegao' }, { mature: w.mature }), young: !!expressionRefusal({ base: 'jane', modifiers: { 'macrodetails/Age': 0.3 } }, { name: 'ahegao' }, { mature: w.mature }), sent: sent.presets.some((p) => p.mature) || /ahegao|pleasure/.test(JSON.stringify(sent)) }));
    process.exit(0);`], { cwd: ROOT, env: { ...process.env, WORLD_DEV_ADULT: on ? '1' : '' }, encoding: 'utf8' }).trim().split('\n').pop());
  const off = probe(false), on = probe(true);
  check(!off.mature && off.saved && off.refused && off.young && !off.sent, 'adult switch off (default): a mature world reads as off but keeps its saved flag, mature faces are refused and not sent to browsers');
  check(on.mature && on.saved && !on.refused && on.young, 'adult switch on (WORLD_DEV_ADULT=1): mature faces on adults in a mature world, never under 18');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
