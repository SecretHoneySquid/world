// npm run import:anims [-- <library> ...] [--dry] [--list] [--only <text>]
// npm run import:anims -- --fetch-cmu [--max 360] [--max-mb 5]
//
// Turns animation libraries into the game's per-clip files. A library is a folder
// data/anims/<library>/ holding
//   library.json   { name, author, license, url, format, skeleton, source, aliases, ... }
//   its sources    .glb / .gltf / .fbx files of clips on a humanoid rig, or .bvh mocap takes
//                  (in the folder itself, or wherever "source" points, e.g. "../src/cmu")
// and the import writes
//   clips/<clip>.anim   one small file per clip: a rig-independent motion (anim-core.js),
//                       sampled at 30 fps, quantized and deflated
//   index.json          every clip's name, tags, kind, duration, loop flag and size
// which server/anims.js serves and searches. No server restart is needed.
//
// Dropping in a pack: unzip it into data/anims/<id>/ (for Quaternius' UAL2: the Godot or
// glTF .glb into data/anims/ual2/) and run the import. Known packs (ual1, ual2, cmu) get
// their library.json written for them; for others the first run writes a template to fill in.
// Only CC0, CC-BY and CMU-licensed libraries are imported; Mixamo, ActorCore and other
// store clips are refused (they may not be served to players as files).
//
// library.json fields the import reads:
//   license      "CC0" | "CC-BY" | "CMU"                       (required)
//   source       folder or file (or a list), relative to the library folder. Default "."
//   skeleton     a bone map: a key of skeletons.mjs ("cmu") or { part: boneName }. Default:
//                by bone names (Mixamo, Unreal, Rigify, Quaternius... need none)
//   descriptions a file with what each clip shows: CMU's index text, or JSON { clip: text }
//   travel       mocap only: "auto" (default: long travel is taken out, the game moves
//                characters), "keep", or "remove"
//   tpose_first_frame, fingers (false: the take has no finger data), unit, priority, aliases
//
// What happens to a mocap take (BVH): bone map -> sampled at 30 fps -> T-pose frames trimmed
// off both ends -> turned to face forward over the origin -> ground level found from the
// ankles -> travel removed (or kept) -> loop detected and its seam blended -> planted feet
// marked (the game pins them on every character) -> quantized. Walks and runs also get a
// one-stride "<clip>_loop" variant that stays in place.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { describeRig, soleHeight, sampleWorld, toMotion, removeDrift, markPlants, encodeMotion, FPS } from '../../public/js/anim-core.js';
import { checkLibrary, kindOf, humanize, words, ANIMS_DIR, LIBRARY_ID, CLIP_ID } from '../../server/anims.js';
import { SKELETONS, KNOWN_LIBRARIES } from './skeletons.mjs';
import { looksLooping } from './cleanup.mjs';
import { loadBvh, fromMocap } from './mocap.mjs';
import { parseIndex, fetchCmu } from './cmu.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const DRY = flag('--dry'), LIST = flag('--list');
const ONLY = value('--only', null);
const SOURCE_EXT = new Set(['.glb', '.gltf', '.fbx', '.bvh']);
const GENERIC = /^(mixamo\.com|take ?\d*|animation|anim|action|clip|default|scene|armature.*|[a-z]*\|?take ?\d*)$/i;

// ---- reading sources ----------------------------------------------------------------------------

/** A .glb / .gltf as { scene, animations }, loaded by three's GLTFLoader without its textures. */
async function loadGltf(file) {
  const data = fs.readFileSync(file);
  let json, bin = null;
  if (data.length > 20 && data.readUInt32LE(0) === 0x46546c67) {
    const jsonLen = data.readUInt32LE(12);
    json = JSON.parse(data.subarray(20, 20 + jsonLen).toString());
    const at = 20 + jsonLen;
    if (data.length >= at + 8) bin = data.subarray(at + 8, at + 8 + data.readUInt32LE(at));
  } else {
    json = JSON.parse(data.toString());
    const uri = json.buffers?.[0]?.uri;
    if (json.buffers?.length > 1) throw new Error('glTF with several buffers: convert it to .glb first');
    if (uri) bin = uri.startsWith('data:') ? Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64') : fs.readFileSync(path.resolve(path.dirname(file), decodeURIComponent(uri)));
    if (json.buffers?.[0]) delete json.buffers[0].uri;
  }
  // Only the skeleton, skin and animations matter: pictures cannot be decoded here.
  delete json.images;
  delete json.textures;
  delete json.samplers;
  delete json.materials;
  for (const m of json.meshes ?? []) for (const p of m.primitives ?? []) delete p.material;
  for (const k of ['extensionsUsed', 'extensionsRequired']) {
    if (json[k]) json[k] = json[k].filter((e) => !/^KHR_(materials|texture)/.test(e));
    if (json[k] && !json[k].length) delete json[k];
  }
  if (json.extensionsRequired?.some((e) => /draco|meshopt/i.test(e))) throw new Error('compressed geometry (Draco / meshopt) is not supported; export without compression');
  const pad = (buf, fill) => (buf.length % 4 ? Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4), fill)]) : buf);
  const j = pad(Buffer.from(JSON.stringify(json)), 0x20);
  const b = bin ? pad(Buffer.from(bin), 0) : null;
  const total = 12 + 8 + j.length + (b ? 8 + b.length : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(j.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  j.copy(out, 20);
  if (b) {
    out.writeUInt32LE(b.length, 20 + j.length);
    out.writeUInt32LE(0x004e4942, 24 + j.length);
    b.copy(out, 28 + j.length);
  }
  globalThis.self ??= globalThis;
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const ab = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  return new Promise((resolve, reject) => new GLTFLoader().parse(ab, '', resolve, reject));
}

function sourceFiles(dir, meta) {
  const roots = [].concat(meta.source ?? '.').map((s) => path.resolve(dir, s));
  const out = [];
  const walk = (p, depth) => {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.isFile()) return void (SOURCE_EXT.has(path.extname(p).toLowerCase()) && out.push(p));
    if (depth > 4) return;
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      if (d.isDirectory() && ['clips', 'converted', 'node_modules'].includes(d.name)) continue;
      walk(path.join(p, d.name), depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  // a model that exists as glTF and FBX: the glTF
  const gltf = new Set(out.filter((f) => /\.(glb|gltf)$/i.test(f)).map((f) => f.replace(/\.[^.]+$/, '').toLowerCase()));
  return out.filter((f) => !/\.fbx$/i.test(f) || !gltf.has(f.replace(/\.[^.]+$/, '').toLowerCase())).sort();
}

function descriptions(dir, meta) {
  const map = new Map();
  if (!meta.descriptions) return map;
  const file = path.resolve(dir, meta.descriptions);
  if (!fs.existsSync(file)) return map;
  const text = fs.readFileSync(file, 'utf8');
  if (/\.json$/i.test(file)) for (const [k, v] of Object.entries(JSON.parse(text))) map.set(k, typeof v === 'string' ? { desc: v, about: '' } : v);
  else for (const e of parseIndex(text)) map.set(e.clip, e);
  return map;
}

// ---- one clip ---------------------------------------------------------------------------------------

const safeClip = (name) => String(name).replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80);

/** Authored clips on a humanoid rig (GLB / FBX): sampled as they are. */
function fromAuthored(root, rig, clip, name) {
  const m = removeDrift(toMotion(sampleWorld(root, rig, clip, FPS), rig));
  m.loop = /loop/i.test(name) || looksLooping(m);
  const kind = kindOf(humanize(name));
  if (kind === 'locomotion') m.feet.plant = null; // cycles on the spot: their feet slide by design
  else markPlants(m);
  return [{ suffix: '', motion: m, kind }];
}

// (Mocap takes: fromMocap in mocap.mjs, shared with the server's motion generation.)

// ---- one library ------------------------------------------------------------------------------------

async function importLibrary(lib) {
  const dir = path.join(ANIMS_DIR, lib);
  const metaFile = path.join(dir, 'library.json');
  if (!fs.existsSync(metaFile)) {
    const known = KNOWN_LIBRARIES[lib];
    const template = known ?? { name: lib, author: '', license: '', url: '', format: 'glb', aliases: {} };
    if (!DRY) {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(metaFile, JSON.stringify(template, null, 2));
    }
    if (!known) {
      console.log(`${lib}: wrote a library.json template. Fill in name, author, license (CC0, CC-BY or CMU) and url, then run again.`);
      return null;
    }
  }
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : KNOWN_LIBRARIES[lib];
  if (meta.managed) {
    console.log(`${lib}: skipped, its clips are written by the server (${meta.managed}), not imported.`);
    return null;
  }
  const lic = checkLibrary(meta);
  if (!lic.ok) {
    console.log(`${lib}: REFUSED. ${lic.reason}`);
    return null;
  }
  const names = typeof meta.skeleton === 'string' ? SKELETONS[meta.skeleton] : meta.skeleton ?? null;
  if (typeof meta.skeleton === 'string' && !names) throw new Error(`${lib}: unknown skeleton "${meta.skeleton}" (see tools/anims/skeletons.mjs)`);
  const files = sourceFiles(dir, meta).filter((f) => !ONLY || f.includes(ONLY));
  const about = descriptions(dir, meta);
  const clipsDir = path.join(dir, 'clips');
  if (!DRY) await fsp.mkdir(clipsDir, { recursive: true });
  const entries = [];
  const used = new Set();
  const skipped = [];
  let bytes = 0, sourceBytes = 0;

  const emit = async (base, variants, info) => {
    for (const v of variants) {
      let clip = safeClip(base + v.suffix);
      for (let i = 2; used.has(clip.toLowerCase()); i++) clip = safeClip(`${base}${v.suffix}_${i}`);
      if (!CLIP_ID.test(clip)) continue;
      used.add(clip.toLowerCase());
      const packed = zlib.deflateSync(encodeMotion(v.motion), { level: 9 });
      if (!DRY) await fsp.writeFile(path.join(clipsDir, `${clip}.anim`), packed);
      bytes += packed.length;
      const name = (info.desc || humanize(base)) + (v.note ? ` (${v.note})` : '');
      const tags = [...new Set([...(info.tags ?? []), v.kind, ...(v.suffix ? ['loop'] : [])])].filter(Boolean);
      entries.push({ clip, name, tags, ...(info.desc ? { desc: info.desc } : {}), kind: v.kind, duration: +v.motion.duration.toFixed(2), loop: !!v.motion.loop, bytes: packed.length, v: createHash('sha1').update(packed).digest('hex').slice(0, 8), ...(v.travel ? { travel: v.travel } : {}) });
      if (LIST) console.log(`  ${lib}/${clip}  ${v.kind}  ${v.motion.duration.toFixed(1)}s${v.motion.loop ? ' loop' : ''}  ${(packed.length / 1024).toFixed(1)} KB  ${name}`);
    }
  };

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    sourceBytes += fs.statSync(file).size;
    try {
      if (ext === '.bvh') {
        const { root, clip } = await loadBvh(file);
        const rig = describeRig(root, { names });
        if (!rig.ok) throw new Error(`not a humanoid skeleton (${rig.reason}); add a bone map ("skeleton" in library.json)`);
        const base = path.basename(file, ext);
        const d = about.get(base);
        const text = d ? `${d.desc}` : humanize(base);
        const variants = fromMocap(root, rig, clip, meta, d ? `${d.desc}` : text);
        if (!variants.length) throw new Error('nothing left after trimming');
        await emit(base, variants, { desc: d?.desc ?? null, tags: d ? [...new Set(words(d.about).filter((w) => w.length > 2 && !['and', 'the', 'subject', 'subjects', 'human', 'various'].includes(w)))] : [] });
      } else {
        let src = file;
        if (ext === '.fbx') {
          const { convertToGlb } = await import('../packs/convert.mjs');
          src = path.join(dir, 'converted', path.basename(file, ext) + '.glb');
          if (!fs.existsSync(src)) {
            await fsp.mkdir(path.dirname(src), { recursive: true });
            await convertToGlb(file, src);
          }
        }
        const gltf = await loadGltf(src);
        const root = gltf.scene;
        if (meta.unit === 'cm') root.scale.multiplyScalar(0.01);
        root.updateMatrixWorld(true);
        const rig = describeRig(root, { names });
        if (!rig.ok) throw new Error(`not a humanoid rig (${rig.reason}); add a bone map ("skeleton" in library.json)`);
        const sole = soleHeight(root, rig);
        console.log(`${lib}: ${path.basename(file)}: ${gltf.animations.length} clips, ${rig.family} rig, reference ${rig.reference}, ankle height / leg length ${sole ? (sole / rig.legLength).toFixed(3) : 'unknown'}`);
        for (const clip of gltf.animations) {
          if (clip.duration < 0.05) {
            skipped.push(`${clip.name}: a still pose`);
            continue;
          }
          const base = gltf.animations.length === 1 && GENERIC.test(clip.name.trim()) ? path.basename(file, ext) : clip.name.replace(/^.*\|/, '');
          const d = about.get(base);
          await emit(base, fromAuthored(root, rig, clip, base), { desc: d?.desc ?? null, tags: words(humanize(base)) });
        }
      }
    } catch (err) {
      skipped.push(`${path.basename(file)}: ${err.message}`);
    }
  }
  if (!DRY && !ONLY) {
    // clip files of an earlier import that are no longer part of the library
    const keep = new Set(entries.map((e) => `${e.clip}.anim`));
    for (const f of fs.readdirSync(clipsDir)) if (f.endsWith('.anim') && !keep.has(f)) await fsp.unlink(path.join(clipsDir, f));
    await fsp.writeFile(path.join(dir, 'index.json'), JSON.stringify({ library: lib, imported: new Date().toISOString(), clips: entries }));
  }
  const kinds = {};
  for (const e of entries) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  console.log(`${lib}: ${entries.length} clips from ${files.length} files (${(sourceBytes / 1e6).toFixed(1)} MB of sources) -> ${(bytes / 1e6).toFixed(2)} MB, ${entries.length ? (bytes / entries.length / 1024).toFixed(1) : 0} KB per clip on average. ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}. Licence ${lic.license}.${DRY || ONLY ? ' (nothing indexed: --dry / --only)' : ''}`);
  if (skipped.length) console.log(`  skipped ${skipped.length}: ${skipped.slice(0, 8).join(' | ')}${skipped.length > 8 ? ' ...' : ''}`);
  return { lib, clips: entries.length, bytes };
}

// ---- main -------------------------------------------------------------------------------------------

if (flag('--fetch-cmu')) {
  const dir = path.join(ANIMS_DIR, 'src', 'cmu');
  await fetchCmu(dir, { max: Number(value('--max', 360)), maxBytes: Number(value('--max-mb', 5)) * 1e6 });
  if (!fs.existsSync(path.join(ANIMS_DIR, 'cmu', 'library.json'))) {
    await fsp.mkdir(path.join(ANIMS_DIR, 'cmu'), { recursive: true });
    await fsp.writeFile(path.join(ANIMS_DIR, 'cmu', 'library.json'), JSON.stringify(KNOWN_LIBRARIES.cmu, null, 2));
  }
  console.log('Now run: npm run import:anims -- cmu');
} else {
  const skipNext = new Set(['--only', '--max', '--max-mb']);
  const asked = args.filter((a, i) => !a.startsWith('--') && !skipNext.has(args[i - 1]));
  let libs = asked;
  if (!libs.length) {
    try {
      libs = fs.readdirSync(ANIMS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !['src', 'custom', 'builtin'].includes(d.name)).map((d) => d.name);
    } catch {
      libs = [];
    }
  }
  if (!libs.length) console.log('No libraries in data/anims/. See the top of tools/anims/import.mjs.');
  for (const lib of libs) {
    if (!LIBRARY_ID.test(lib)) {
      console.log(`${lib}: folder names are lowercase letters, digits, - and _`);
      continue;
    }
    await importLibrary(lib);
  }
}
