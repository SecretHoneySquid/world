#!/usr/bin/env node
// Measures which modifier values stop looking human, and writes the safe ranges the build
// puts into modifiers.json (tools/characters/limits.json). Run after a build, then build again:
//
//   node tools/characters/analyze.mjs            measure every modifier, write limits.json
//   node tools/characters/analyze.mjs --stacks   check stacked modifiers and macro combinations
//                                                against the limits (no file written)
//
// How a value is judged (on John and on Jane, against the same person without it):
//  - proportions: head height / stature, head width / height, eye spacing, eye, nose, mouth and
//    ear size against the head, arm, leg, neck, torso, hand and foot lengths, shoulder and hip
//    width. Each may change by a tolerance of about three standard deviations of real people
//    (anthropometric surveys give 4-6 % for lengths and 7-10 % for facial features per SD);
//  - the mesh: triangles whose normal turns over (self-intersection, pinches);
//  - the face: no vertex may move more than 6.5 % of the head's height.
// The safe range of a side is the largest step of 0.1 that passes, at least 0.3.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { applyLimits, partOf, regionOf } from './lib/limits.mjs';
import { clampModifiers, applyBudget } from '../../public/js/character-limits.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..', '..', 'data', 'characters', 'mh');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
const STACKS = process.argv.includes('--stacks');

/** Relative change allowed per measure (fraction of the base value). */
const TOL = {
  head_H: 0.08, headW_headH: 0.1, headD_headH: 0.1, ipd_headW: 0.12, eye_headW: 0.15, eyeY: 0.08,
  noseW_headW: 0.25, noseH_headH: 0.2, noseD_headD: 0.3, mouthW_headW: 0.2, earH_headH: 0.25,
  upperarm: 0.12, forearm: 0.12, thigh: 0.12, calf: 0.12, neck: 0.25, torso_H: 0.07, hand: 0.15, foot: 0.15,
  shoulder_H: 0.15, hip_H: 0.15, leg_H: 0.06, arm_H: 0.07,
};
const MAX_FLIPS = 2, MAX_FOLDS = 14, FACE_DISP = 0.065, FLOOR = 0.3;
const WHOLE = /^(head\/head-(scale|trans)|neck\/neck-(scale|trans)|forehead\/forehead-scale)/; // judged by proportions, not by displacement

// ---- data ------------------------------------------------------------------------------------

const tj = readJson('targets.json');
const mods = readJson('modifiers.json');
const joints = readJson('joints.json');
const presets = { john: readJson('presets/john.json'), jane: readJson('presets/jane.json') };
// Measure against MakeHuman's raw ranges, whatever limits the last build applied.
for (const m of mods.modifiers) {
  if (m.rawMin !== undefined) m.min = m.rawMin;
  if (m.rawMax !== undefined) m.max = m.rawMax;
  if (m.rawYoungMin !== undefined) m.youngMin = m.rawYoungMin;
}
const targets = new Map();
for (const f of ['targets', 'targets-young']) {
  const j = readJson(`${f}.json`), bin = fs.readFileSync(path.join(OUT, `${f}.bin`));
  for (const [name, t] of Object.entries(j.targets)) {
    const ab = bin.buffer.slice(bin.byteOffset + t.offset, bin.byteOffset + t.offset + t.count * 10);
    targets.set(name, { idx: new Uint32Array(ab, 0, t.count), d: new Int16Array(ab, t.count * 4, t.count * 3), scale: t.scale });
  }
}
const doc = await new NodeIO().read(path.join(OUT, 'body.glb'));
const prim = doc.getRoot().listMeshes().find((m) => m.getName() === 'body').listPrimitives()[0];
const basePos = Float64Array.from(prim.getAttribute('POSITION').getArray());
const tris = prim.getIndices().getArray();
const SJ = prim.getAttribute('JOINTS_0').getArray(), SW = prim.getAttribute('WEIGHTS_0').getArray();
const BODY_N = tj.bodyVertexCount;
const boneWeight = (v, bone) => { const b = joints.order.indexOf(bone); let w = 0; for (let k = 0; k < 4; k++) if (SJ[v * 4 + k] === b) w += SW[v * 4 + k]; return w; };

const interp = (pts, x) => { if (x <= pts[0][0]) return pts[0][1]; for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0 || 1); } return pts[pts.length - 1][1]; };
function fullValues(given) {
  const v = {};
  for (const m of mods.modifiers) v[m.id] = given[m.id] ?? m.default;
  const eth = mods.macro.ethnic, sum = eth.reduce((s, id) => s + v[id], 0);
  for (const id of eth) v[id] = sum > 0 ? v[id] / sum : 1 / 3;
  return v;
}
function weightsOf(v) {
  const lv = {};
  for (const def of Object.values(mods.macro.variables)) for (const [name, pts] of Object.entries(def.levels)) lv[name] = interp(pts, v[def.modifier]);
  const w = new Map();
  const add = (n, x) => { if (Math.abs(x) > 1e-6) w.set(n, (w.get(n) ?? 0) + x); };
  for (const t of [...mods.macro.targets, ...mods.macro.youngTargets]) add(t.target, t.levels.reduce((p, f) => p * lv[f], 1));
  for (const m of mods.modifiers) for (const t of m.targets) { const x = v[m.id]; add(t.target, t.side === 'incr' ? Math.max(0, x) : t.side === 'decr' ? Math.max(0, -x) : 1 - Math.abs(x)); }
  return w;
}
function bake(w) {
  const pos = Float64Array.from(basePos);
  for (const [name, x] of w) { const t = targets.get(name); if (!t) continue; const k = x * t.scale; for (let i = 0; i < t.idx.length; i++) { const g = t.idx[i] * 3; pos[g] += k * t.d[i * 3]; pos[g + 1] += k * t.d[i * 3 + 1]; pos[g + 2] += k * t.d[i * 3 + 2]; } }
  return pos;
}
function bakeJoints(w) {
  const out = {};
  for (const [b, j] of Object.entries(joints.bones)) out[b] = j.head.slice();
  for (const [name, x] of w) for (const [b, d] of Object.entries(joints.deltas[name] ?? {})) for (let k = 0; k < 3; k++) out[b][k] += x * d[k];
  return out;
}
function triNormals(pos) {
  const n = new Float64Array(tris.length);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3;
    const e1x = pos[b] - pos[a], e1y = pos[b + 1] - pos[a + 1], e1z = pos[b + 2] - pos[a + 2], e2x = pos[c] - pos[a], e2y = pos[c + 1] - pos[a + 1], e2z = pos[c + 2] - pos[a + 2];
    n[t] = e1y * e2z - e1z * e2y; n[t + 1] = e1z * e2x - e1x * e2z; n[t + 2] = e1x * e2y - e1y * e2x;
  }
  return n;
}
/** Triangles turned over (more than 90 degrees) and folded (more than 60) against a reference. */
function flips(n, ref) {
  let flip = 0, fold = 0;
  for (let t = 0; t < n.length; t += 3) {
    const d = n[t] * ref[t] + n[t + 1] * ref[t + 1] + n[t + 2] * ref[t + 2];
    const l = Math.hypot(n[t], n[t + 1], n[t + 2]) * Math.hypot(ref[t], ref[t + 1], ref[t + 2]);
    if (l < 1e-16) continue;
    if (d < 0) flip++;
    if (d < 0.5 * l) fold++;
  }
  return { flip, fold };
}
const bbox = (pos, vs) => { const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]; for (const v of vs) for (let c = 0; c < 3; c++) { const x = pos[v * 3 + c]; if (x < lo[c]) lo[c] = x; if (x > hi[c]) hi[c] = x; } return { lo, hi, size: hi.map((h, c) => h - lo[c]) }; };
const range = ([s, n]) => Array.from({ length: n }, (_, i) => s + i);
const cent = (pos, vs) => { const c = [0, 0, 0]; for (const v of vs) for (let k = 0; k < 3; k++) c[k] += pos[v * 3 + k] / vs.length; return c; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** Body vertices a target moves at least `frac` of its largest move. */
function support(name, frac) {
  const t = targets.get(name); const mag = []; let mx = 0;
  for (let i = 0; i < t.idx.length; i++) { mag.push(Math.hypot(t.d[i * 3], t.d[i * 3 + 1], t.d[i * 3 + 2])); if (t.idx[i] < BODY_N) mx = Math.max(mx, mag[i]); }
  const out = []; for (let i = 0; i < t.idx.length; i++) if (t.idx[i] < BODY_N && mag[i] >= frac * mx) out.push(t.idx[i]);
  return out;
}
const earVerts = new Set([...support('ears/l-ear-scale-incr', 0.05), ...support('ears/r-ear-scale-incr', 0.05)]);
const SETS = {
  all: range([0, BODY_N]),
  head: range([0, BODY_N]).filter((v) => boneWeight(v, 'head') >= 0.95 && !earVerts.has(v)),
  nose: support('nose/nose-scale-horiz-incr', 0.3), mouth: support('mouth/mouth-scale-horiz-incr', 0.5), ear: support('ears/l-ear-scale-incr', 0.3),
  lEye: range(tj.helpers['l-eye']), rEye: range(tj.helpers['r-eye']),
};
function measure(given) {
  const w = weightsOf(fullValues(given)), pos = bake(w), j = bakeJoints(w);
  const H = bbox(pos, SETS.all).size[1], head = bbox(pos, SETS.head);
  const le = cent(pos, SETS.lEye), re = cent(pos, SETS.rEye), eye = bbox(pos, SETS.lEye), nose = bbox(pos, SETS.nose), mouth = bbox(pos, SETS.mouth), ear = bbox(pos, SETS.ear);
  const m = {
    H, head_H: head.size[1] / H, headW_headH: head.size[0] / head.size[1], headD_headH: head.size[2] / head.size[1],
    ipd_headW: dist(le, re) / head.size[0], eye_headW: eye.size[0] / head.size[0], eyeY: (le[1] - head.lo[1]) / head.size[1],
    noseW_headW: nose.size[0] / head.size[0], noseH_headH: nose.size[1] / head.size[1], noseD_headD: nose.size[2] / head.size[2],
    mouthW_headW: mouth.size[0] / head.size[0], earH_headH: ear.size[1] / head.size[1],
    upperarm: dist(j.upperarm_l, j.lowerarm_l), forearm: dist(j.lowerarm_l, j.hand_l), thigh: dist(j.thigh_l, j.calf_l), calf: dist(j.calf_l, j.foot_l),
    neck: dist(j.neck_01, j.head), hand: dist(j.hand_l, j.middle_03_l), foot: dist(j.foot_l, j.ball_l),
  };
  m.torso_H = dist(j.pelvis, j.neck_01) / H; m.shoulder_H = dist(j.upperarm_l, j.upperarm_r) / H; m.hip_H = dist(j.thigh_l, j.thigh_r) / H;
  m.leg_H = (m.thigh + m.calf) / H; m.arm_H = (m.upperarm + m.forearm) / H;
  return { m, pos, headH: head.size[1] };
}
function maxDisp(pos, ref) { let mx = 0; for (let v = 0; v < BODY_N; v++) { const d = Math.hypot(pos[v * 3] - ref[v * 3], pos[v * 3 + 1] - ref[v * 3 + 1], pos[v * 3 + 2] - ref[v * 3 + 2]); if (d > mx) mx = d; } return mx; }
/** What a shape breaks against its base: list of "measure +12%" strings (empty = fine). */
function violations(r, base, baseN, { face = false, whole = false, tolScale = 1 } = {}) {
  const out = [];
  for (const [k, tol] of Object.entries(TOL)) {
    const c = r.m[k] / base.m[k] - 1;
    if (Math.abs(c) > tol * tolScale + 1e-9) out.push(`${k} ${c > 0 ? '+' : ''}${(c * 100).toFixed(0)}%`);
  }
  const f = flips(triNormals(r.pos), baseN);
  if (f.flip > MAX_FLIPS * tolScale) out.push(`${f.flip} flipped`);
  else if (f.fold > MAX_FOLDS * tolScale) out.push(`${f.fold} folded`);
  if (face && !whole) { const d = maxDisp(r.pos, base.pos) / base.headH; if (d > FACE_DISP * tolScale) out.push(`moves ${(d * 100).toFixed(1)}% of the head`); }
  return out;
}

// ---- 1. per-modifier safe ranges ------------------------------------------------------------------

const pairs = new Map(); // left / right twins are judged together
for (const m of mods.modifiers) { if (m.macro) continue; const k = m.id.replace(/(^|\/)[lr]-/, '$1*-'); if (!pairs.has(k)) pairs.set(k, []); pairs.get(k).push(m); }
const bases = Object.values(presets).map((p) => { const b = measure(p.modifiers); return { mods: p.modifiers, b, n: triNormals(b.pos) }; });

if (!STACKS) {
  const out = {}, why = {};
  let tight = 0;
  for (const [key, list] of pairs) {
    const face = regionOf(partOf(list[0].id)) === 'face', whole = WHOLE.test(list[0].id);
    const lim = [list[0].min, list[0].max];
    for (const side of [0, 1]) {
      const end = lim[side];
      if (end === 0) continue;
      let ok = FLOOR * Math.sign(end), reason = null;
      for (let step = 10; step >= 3; step--) {
        const v = (end * step) / 10;
        let bad = [];
        for (const base of bases) {
          const g = { ...base.mods };
          for (const m of list) g[m.id] = v;
          bad = violations(measure(g), base.b, base.n, { face, whole });
          if (bad.length) break;
        }
        if (!bad.length) { ok = v; break; }
        reason = `${v}: ${bad.join(', ')}`;
      }
      lim[side] = +ok.toFixed(1);
      if (Math.abs(ok) < Math.abs(end)) { tight++; why[`${key} ${side ? 'max' : 'min'}`] = reason; }
    }
    if (lim[0] !== list[0].min || lim[1] !== list[0].max) for (const m of list) out[m.id] = lim;
  }
  const file = path.join(HERE, 'limits.json');
  fs.writeFileSync(file, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), by: 'tools/characters/analyze.mjs', tolerances: { relative: TOL, maxFlips: MAX_FLIPS, maxFolds: MAX_FOLDS, faceDisplacement: FACE_DISP, floor: FLOOR }, modifiers: out, why }, null, 1));
  console.log(`${pairs.size} sliders measured, ${tight} sides tightened, ${Object.keys(out).length} modifier ranges written to ${path.relative(process.cwd(), file)}`);
  for (const [k, r] of Object.entries(why)) console.log(`  ${k.padEnd(52)} first failing at ${r}`);
  process.exit(0);
}

// ---- 2. stacks: do the limits keep stacked modifiers and macro combinations human? ---------------------

const measured = fs.existsSync(path.join(HERE, 'limits.json')) ? JSON.parse(fs.readFileSync(path.join(HERE, 'limits.json'), 'utf8')) : null;
const safe = structuredClone(mods.modifiers);
const { limits } = applyLimits(safe, measured);
const reg = safe.filter((m) => !m.macro);
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const report = (label, make, n, opts) => {
  for (const mode of ['raw', 'limited']) {
    let bad = 0, flipSum = 0; const kinds = {};
    seed = 777;
    for (let i = 0; i < n; i++) {
      const base = bases[i % bases.length];
      let g = { ...base.mods, ...make(mode === 'raw' ? mods.modifiers : safe, i) };
      if (mode === 'limited') {
        g = { ...g, ...clampModifiers(safe, limits, g) };
        const full = {}; for (const m of safe) full[m.id] = g[m.id] ?? m.default;
        g = applyBudget(safe, limits, full).values;
      }
      const r = measure(g);
      const v = violations(r, base.b, base.n, { face: false, tolScale: opts?.tolScale ?? 1.5 });
      flipSum += flips(triNormals(r.pos), base.n).flip;
      if (v.length) { bad++; for (const s of v) { const k = s.replace(/ [-+]?\d+.*$/, '').replace(/^\d+ /, ''); kinds[k] = (kinds[k] ?? 0) + 1; } }
    }
    console.log(`${label.padEnd(44)} ${mode.padEnd(8)} outside ${(100 * bad / n).toFixed(0).padStart(3)}%  flipped tris avg ${(flipSum / n).toFixed(1).padStart(6)}  ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, c]) => `${k}:${c}`).join(' ')}`);
  }
};
const ends = (list, pick) => { const g = {}; const memo = new Map(); for (const m of list) { if (m.macro) continue; const k = m.id.replace(/(^|\/)[lr]-/, '$1*-'); if (!memo.has(k)) memo.set(k, pick(m)); const s = memo.get(k); if (s !== null) g[m.id] = s > 0 ? m.max * s : -m.min * s; } return g; };
console.log('Share of shapes with a proportion outside 1.5 x the tolerance (John and Jane alternating):');
report('every slider at a random extreme', (l) => ends(l, () => (rnd() < 0.5 ? -1 : 1)), 40);
report('every slider at its upper extreme', (l) => ends(l, () => 1), 2);
report('every slider at its lower extreme', (l) => ends(l, () => -1), 2);
report('every slider uniform random', (l) => ends(l, () => rnd() * 2 - 1), 40);
report('10 random sliders at an extreme', (l) => ends(l, () => (rnd() < 10 / 150 ? (rnd() < 0.5 ? -1 : 1) : null)), 40);
report('all face sliders at a random extreme', (l) => ends(l.filter((m) => regionOf(partOf(m.id)) === 'face'), () => (rnd() < 0.5 ? -1 : 1)), 40);
report('all nose sliders at the upper extreme', (l) => ends(l.filter((m) => partOf(m.id) === 'nose'), () => 1), 2);
report('all leg and arm lengths up', (l) => ends(l.filter((m) => /scale-(vert|horiz)|height/.test(m.id) && /arm|leg/.test(m.id)), () => 1), 2);

console.log('\nMain slider combinations (stature, head / stature, flipped triangles against the default adult):');
const G = 'macrodetails/Gender', A = 'macrodetails/Age', MU = 'macrodetails-universal/Muscle', WE = 'macrodetails-universal/Weight', HE = 'macrodetails-height/Height';
const adult = measure({}), adultN = triNormals(adult.pos);
for (const [label, g] of [['child, everything low', { [A]: 0, [MU]: 0, [WE]: 0, [HE]: 0 }], ['child, heavy and muscular, tall', { [A]: 0, [MU]: 1, [WE]: 1, [HE]: 1 }], ['10 years, short, heavy', { [A]: 0.1875, [WE]: 1, [HE]: 0 }],
  ['adult, shortest, heavy', { [WE]: 1, [HE]: 0 }], ['adult, tallest, thin', { [WE]: 0, [HE]: 1 }], ['90 years, shortest, heavy, soft', { [A]: 1, [WE]: 1, [HE]: 0, [MU]: 0 }], ['adult, heavy and muscular', { [WE]: 1, [MU]: 1 }]]) {
  for (const gender of [0, 1]) {
    const raw = measure({ ...g, [G]: gender }), lim = measure(clampModifiers(safe, limits, { ...g, [G]: gender }));
    const fr = flips(triNormals(raw.pos), adultN).flip, fl = flips(triNormals(lim.pos), adultN).flip;
    console.log(`${(label + (gender ? ', man' : ', woman')).padEnd(44)} raw ${raw.m.H.toFixed(2)} m, head 1/${(1 / raw.m.head_H).toFixed(1)}, ${String(fr).padStart(3)} flipped   limited ${lim.m.H.toFixed(2)} m, head 1/${(1 / lim.m.head_H).toFixed(1)}, ${String(fl).padStart(3)} flipped`);
  }
}
