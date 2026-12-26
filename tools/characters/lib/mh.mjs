// Readers for MakeHuman's text formats (base mesh .obj, .target, .mhclo, .mhmat) and the
// target index MakeHuman builds from target file names (lib/targets.py).

import fs from 'node:fs';
import path from 'node:path';

const words = (line) => line.trim().split(/\s+/);

/** Wavefront OBJ as MakeHuman writes it: v, vt, f (v/vt), g groups. Indices are 0-based. */
export function parseObj(text) {
  const v = [], vt = [], faces = [];
  let group = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    if (key === 'v') {
      const w = words(line);
      v.push(+w[1], +w[2], +w[3]);
    } else if (key === 'vt') {
      const w = words(line);
      vt.push(+w[1], +w[2]);
    } else if (key === 'g') {
      group = line.slice(2).trim();
    } else if (key === 'f') {
      const w = words(line).slice(1);
      faces.push({
        v: w.map((t) => +t.split('/')[0] - 1),
        vt: w.map((t) => (t.split('/')[1] ? +t.split('/')[1] - 1 : -1)),
        group,
      });
    }
  }
  return { v: Float64Array.from(v), vt: Float64Array.from(vt), faces, vertexCount: v.length / 3 };
}

/** Vertex sets of the base mesh's face groups: { name: Set(vertex index) }. */
export function groupVertices(obj) {
  const groups = {};
  for (const f of obj.faces) {
    const s = (groups[f.group] ??= new Set());
    for (const i of f.v) s.add(i);
  }
  return groups;
}

/** A .target file: sparse deltas in MakeHuman units (decimeters). */
export function parseTarget(text) {
  const idx = [], d = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const w = words(line);
    idx.push(+w[0]);
    d.push(+w[1], +w[2], +w[3]);
  }
  return { idx: Int32Array.from(idx), d: Float64Array.from(d) };
}

// ---- target index (MakeHuman lib/targets.py) -------------------------------------------

export const CATEGORIES = [
  ['gender', ['male', 'female']],
  ['age', ['baby', 'child', 'young', 'old']],
  ['race', ['caucasian', 'asian', 'african']],
  ['muscle', ['maxmuscle', 'averagemuscle', 'minmuscle']],
  ['weight', ['minweight', 'averageweight', 'maxweight']],
  ['height', ['minheight', 'averageheight', 'maxheight']],
  ['breastsize', ['mincup', 'averagecup', 'maxcup']],
  ['breastfirmness', ['minfirmness', 'averagefirmness', 'maxfirmness']],
  ['bodyproportions', ['uncommonproportions', 'regularproportions', 'idealproportions']],
];
const VALUE_CAT = new Map(CATEGORIES.flatMap(([cat, values]) => values.map((v) => [v, cat])));

/**
 * Walks data/targets like MakeHuman's TargetsCrawler: every folder and file name is split on
 * '-', '_' and '.', parts that are macro category values ("female", "young", "maxheight"...)
 * become the target's variables, the rest its group key. Returns
 * [{ name: "nose/nose-trans-up", file, key: ["nose","nose","trans","up"], vars: ["female", ...] }].
 */
export function indexTargets(targetsDir) {
  const out = [];
  const walk = (dir, rel, key, data) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const isDir = fs.statSync(p).isDirectory();
      if (!isDir && !name.toLowerCase().endsWith('.target')) continue;
      const k = key.slice();
      const d = { ...data };
      for (const part of name.replace(/_/g, '-').replace(/\./g, '-').split('-')) {
        const cat = VALUE_CAT.get(part);
        if (cat) {
          if (d[cat] && d[cat] !== part) throw new Error(`${p}: ${cat} set twice`);
          d[cat] = part;
        } else if (part !== 'target') k.push(part);
      }
      const r = rel ? `${rel}/${name}` : name;
      if (isDir) walk(p, r, k, d);
      else out.push({ name: r.replace(/\.target$/i, ''), file: p, key: k, vars: CATEGORIES.map(([c]) => d[c]).filter(Boolean) });
    }
  };
  walk(targetsDir, '', [], {});
  return out;
}

// ---- proxies -------------------------------------------------------------------------------

/**
 * A .mhclo proxy definition. refs: per proxy-obj vertex [v0,v1,v2, w0,w1,w2, ox,oy,oz] in base
 * mesh indices and MakeHuman units; scale: { x|y|z: [v1, v2, den] } (offset scale per axis =
 * |p[v1][axis] - p[v2][axis]| / den); deleteVerts: base mesh vertices the proxy hides.
 */
export function parseMhclo(text) {
  const out = { name: null, tags: [], obj: null, material: null, zDepth: 50, scale: {}, shear: false, refs: [], deleteVerts: [], uuid: null };
  let status = null;
  for (const raw of text.split('\n')) {
    const w = words(raw);
    if (!w[0] || w[0].startsWith('#') || w[0].startsWith('//')) continue;
    const key = w[0];
    if (key === 'verts') status = 'verts';
    else if (key === 'delete_verts') status = 'delete';
    else if (key === 'weights') status = 'weights';
    else if (key === 'name') out.name = w.slice(1).join(' ');
    else if (key === 'uuid') out.uuid = w[1];
    else if (key === 'tag') out.tags.push(w.slice(1).join(' ').toLowerCase());
    else if (key === 'obj_file') out.obj = w[1];
    else if (key === 'material') out.material = w[1];
    else if (key === 'z_depth') out.zDepth = +w[1];
    else if (key === 'x_scale' || key === 'y_scale' || key === 'z_scale') out.scale[key[0]] = [+w[1], +w[2], +w[3]];
    else if (/shear/.test(key)) out.shear = true;
    else if (/^[a-z_]+$/i.test(key)) continue; // other settings (basemesh, max_pole, ...)
    else if (status === 'verts') {
      if (w.length === 1) out.refs.push([+w[0], +w[0], +w[0], 1, 0, 0, 0, 0, 0]);
      else out.refs.push([+w[0], +w[1], +w[2], +w[3], +w[4], +w[5], +(w[6] ?? 0), +(w[7] ?? 0), +(w[8] ?? 0)]);
    } else if (status === 'delete') {
      let seq = false, v0 = 0;
      for (const t of w) {
        if (t === '-') { seq = true; continue; }
        const v1 = +t;
        if (seq) for (let v = v0 + 1; v <= v1; v++) out.deleteVerts.push(v);
        else out.deleteVerts.push(v1);
        seq = false;
        v0 = v1;
      }
    }
  }
  return out;
}

/** A .mhmat material: { key: value string } (later keys win), plus raw lines. */
export function parseMhmat(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    out[line.slice(0, sp)] = line.slice(sp + 1).trim();
  }
  return out;
}
