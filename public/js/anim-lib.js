// The creator's own animations, from the browser's side (the focus panel's Animation section,
// anim-lib-ui.js; the server's side is server/anim-lib.js):
//
//   await listMine()                        { clips, manage, save }: the custom clips, newest first
//   await saveOwnClip({ asset, clip, name, height, idleClip })   a model's own clip as one's own:
//                                           sampled on the model's skeleton into a motion (anim-core.js,
//                                           as the importer does), uploaded, credited to the model
//   await copyToMine(id, name)              a registry clip (library, built-in...) as one's own
//   await renameMine(id, name) · await deleteMine(id)
//   await exportClip(src)                   a .zip download: BVH, GLB, the game's own file, credits
//   await importFile(file)                  a .anim.json (or such a .zip) back into one's own clips
//   onAnimLibChange(fn)                     called when one's own clips change
//
// Requests go over the world's socket ('anim_lib', set up by anim-editor.js), answers come back as
// anim_saved { rid, op } (main.js -> AnimEditor.onSaved -> onAnimLibReply).

import { animMotion, forgetAnim } from './anims.js';
import { instantiateModel, sketchfabMeta } from './assets.js';
import { describeRig, sampleWorld, toMotion, removeDrift, markPlants, FPS } from './anim-core.js';
import { toBVH, toGLB, gameFile, readGameFile, creditsText, zipFiles, packMotion, toBase64 } from './anim-export.js';

let send = null;
/** The socket's send (anim-editor.js sets it up). */
export const setAnimLibSend = (fn) => void (send = fn);

const pending = new Map(); // rid -> { resolve, reject, timer }
const newRid = () => Math.random().toString(36).slice(2, 10);

/** An answer from the server (anim_saved with op). True if it was one of ours. */
export function onAnimLibReply(m) {
  const p = pending.get(m.rid);
  if (!p) return false;
  pending.delete(m.rid);
  clearTimeout(p.timer);
  if (m.error) p.reject(new Error(m.error));
  else p.resolve(m);
  return true;
}

function waitFor(rid, ms) {
  return new Promise((resolve, reject) => {
    pending.set(rid, { resolve, reject, timer: setTimeout(() => (pending.delete(rid), reject(new Error('the server did not answer'))), ms) });
  });
}

function request(op, body = {}, ms = 60000) {
  if (!send) return Promise.reject(new Error('not connected'));
  const rid = newRid();
  const p = waitFor(rid, ms);
  send({ t: 'anim_lib', op, rid, ...body });
  return p;
}

/** Sends bytes in pieces (a socket message is at most 64 KB): the upload's id once all arrived. */
async function upload(bytes) {
  if (!send) throw new Error('not connected');
  const text = toBase64(bytes);
  const size = 45000;
  const n = Math.max(1, Math.ceil(text.length / size));
  if (n > 120) throw new Error('that animation is too long to save (at most about 4 MB)');
  const rid = newRid();
  const done = waitFor(rid, 120000);
  for (let i = 0; i < n; i++) send({ t: 'anim_lib', op: 'chunk', rid, i, n, data: text.slice(i * size, (i + 1) * size) });
  await done;
  return rid;
}

const listeners = new Set();
/** fn() whenever one's own clips change (saved, renamed, deleted, imported). Returns an unsubscribe. */
export function onAnimLibChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
/** Something changed one's own clips: names are looked up again, the lists drawn again. */
export function animLibChanged(id = null) {
  forgetAnim(id);
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.warn('[anim-lib]', err);
    }
  }
}

// ---- requests ---------------------------------------------------------------------------------------

/** { clips: [{ id, name, kind, seconds, loop, type, keys, edit_of, origin, created, source, may }], manage, save }. */
export const listMine = () => request('list');

export async function copyToMine(id, name) {
  const r = await request('copy', { id, name });
  animLibChanged();
  return r.entry;
}
export async function renameMine(id, name) {
  const r = await request('rename', { id, name });
  animLibChanged(id);
  return r.entry;
}
export async function deleteMine(id) {
  const r = await request('delete', { id });
  animLibChanged(id);
  return r.deleted;
}

// ---- a model's own clips ---------------------------------------------------------------------------

const CORE = /^(hips|spine\d+|neck|head|upperArm[LR]|lowerArm[LR]|upperLeg[LR]|lowerLeg[LR])$/;
/** As tools/anims/cleanup.mjs looksLooping: it ends about where and how it began. */
function looksLooping(m, degrees = 12) {
  const n = m.times.length;
  if (n <= 8) return false;
  const keys = m.keys.filter((k) => CORE.test(k));
  let sum = 0;
  for (const k of keys) {
    const d = m.deltas[k], a = 0, b = (n - 1) * 4;
    sum += 2 * Math.acos(Math.min(1, Math.abs(d[a] * d[b] + d[a + 1] * d[b + 1] + d[a + 2] * d[b + 2] + d[a + 3] * d[b + 3])));
  }
  const h = m.hips;
  const pose = ((sum / Math.max(1, keys.length)) * 180) / Math.PI + 100 * Math.abs(h[1] - h[(n - 1) * 3 + 1]);
  return pose < degrees && Math.hypot(h[(n - 1) * 3] - h[0], h[(n - 1) * 3 + 2] - h[2]) < 0.25;
}

/**
 * The motion of one of a model's own clips: sampled on a spare copy of the model, the way the
 * importer turns authored clips into the game's clips (tools/anims/import.mjs fromAuthored).
 */
export async function ownClipMotion({ asset, clip, height = null, idleClip = null, locomotion = false }) {
  const inst = await instantiateModel(asset, { height, poseClip: idleClip });
  try {
    const c = inst.clips.find((x) => x.name === clip);
    if (!c) throw new Error(`the model has no clip "${clip}"`);
    const root = inst.mixer?.getRoot() ?? inst.root.children[0];
    const rig = describeRig(root);
    if (!rig.ok) throw new Error(`its skeleton is not a humanoid one (${rig.reason})`);
    const m = removeDrift(toMotion(sampleWorld(root, rig, c, FPS), rig));
    m.loop = /loop/i.test(clip) || looksLooping(m);
    if (locomotion) m.feet.plant = null; // (cycles on the spot: their feet slide by design)
    else markPlants(m);
    return m;
  } finally {
    inst.mixer?.stopAllAction();
    inst.root.traverse((o) => o.isSkinnedMesh && o.skeleton?.dispose());
  }
}

/** A model's own clip saved as one's own: the new clip's info (as listMine lists it). */
export async function saveOwnClip({ asset, clip, name, height = null, idleClip = null, locomotion = false }) {
  const motion = await ownClipMotion({ asset, clip, height, idleClip, locomotion });
  const up = await upload(await packMotion(motion));
  const r = await request('save_own', { upload: up, name, asset, clip });
  animLibChanged();
  return r.entry;
}

// ---- credits ---------------------------------------------------------------------------------------

const MIXAMO = 'The clip is named like a Mixamo export: the motion most likely comes from Mixamo (Adobe), whose terms allow using it in your own projects but not sharing it as a standalone animation file.';

/** Where a model's clip came from, from the model's credits (as server/anim-lib.js modelSource). */
export async function modelCredits(asset, clip) {
  const m = /^(sf|pp|si|ov):/.test(asset ?? '') ? await sketchfabMeta(asset).catch(() => null) : null;
  const label = String(m?.license ?? '');
  const free = /cc0|public domain/i.test(label) || (/attribution|cc[- ]?by/i.test(label) && !/non-?commercial|no-?deriv/i.test(label));
  const mixamo = /mixamo/i.test(`${clip} ${m?.name ?? ''}`);
  return {
    title: m?.name ?? asset,
    author: m?.author ?? 'unknown',
    license: m?.license ?? 'unknown',
    license_url: m?.license_url ?? null,
    url: m?.url ?? null,
    clip,
    credit: `Animation "${clip}" of the model "${m?.name ?? asset}" by ${m?.author ?? 'unknown'} (${m?.license ?? 'unknown licence'}).`,
    own_use: !free || mixamo,
    ...(mixamo ? { note: MIXAMO } : !free ? { note: `Its licence (${label || 'unknown'}) does not allow sharing it as an animation file.` } : {}),
  };
}

// ---- export and import ---------------------------------------------------------------------------------

/** A file name from a clip name. */
export const fileName = (name) => String(name ?? '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim().replace(/\s+/g, '_').slice(0, 60) || 'animation';

/** Saves bytes as a download (to the browser's downloads folder). */
export function download(name, bytes, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * The files of a clip: { name, zip (Uint8Array), files: [names] }. src: { id } a clip of the
 * registry, or { asset, clip, height, idleClip, name } a model's own clip.
 */
export async function exportFiles(src) {
  let motion, info;
  if (src.id) {
    const got = await animMotion(src.id);
    if (!got) throw new Error(`there is no clip "${src.id}"`);
    const { meta } = got;
    motion = got.motion;
    info = { name: src.name ?? meta.name, id: meta.id, kind: meta.kind, loop: meta.loop, mask: meta.proc?.mask ?? meta.edit?.mask ?? null, proc: meta.proc ? (({ name, description, ...keys }) => keys)(meta.proc) : null, source: meta.source ?? null, library: meta.source ? null : meta.library, description: meta.proc?.description ?? '' };
  } else {
    motion = await ownClipMotion(src);
    const source = await modelCredits(src.asset, src.clip);
    info = { name: src.name ?? `${source.title} ${src.clip}`, id: null, kind: null, loop: motion.loop, mask: null, proc: null, source, library: null, description: '' };
  }
  const base = fileName(info.name);
  const credit = info.source ? info.source.credit ?? `${info.source.title} by ${info.source.author} (${info.source.license})` : info.library ? `"${info.library.name}" by ${info.library.author} (${info.library.license})${info.library.credit ? `. ${info.library.credit}` : ''}` : '';
  const ownUse = !!info.source?.own_use || info.library?.license === 'private';
  const files = [
    [`${base}.bvh`, 'BVH motion capture: Blender, MotionBuilder, Unreal and Unity (through a BVH importer)'],
    [`${base}.glb`, 'glTF: the skeleton, a simple figure and the animation (Blender, three.js, game engines)'],
    [`${base}.anim.json`, "this game's own file: Import it in the focus panel (Animation > My animations > Import)"],
    ['CREDITS.txt', 'this file'],
  ];
  const out = [
    { name: files[0][0], data: toBVH(motion) },
    { name: files[1][0], data: new Uint8Array(await toGLB(motion, { name: info.name, copyright: `${credit}${ownUse ? ' For your own use only.' : ''}`.trim(), extras: { exported_from: 'World', clip: info.id, source: info.source ?? info.library ?? null, own_use: ownUse } })) },
    { name: files[2][0], data: await gameFile({ name: info.name, kind: info.kind, loop: info.loop ?? motion.loop, description: info.description, mask: info.mask, source: info.source ?? (info.library ? { title: info.library.name, author: info.library.author, license: info.library.license, license_url: info.library.license_url, url: info.library.url, credit: info.library.credit ?? undefined, library: info.library.id, ...(info.library.license === 'private' ? { own_use: true } : {}) } : null), proc: info.proc, motion }) },
    { name: 'CREDITS.txt', data: creditsText({ name: info.name, duration: motion.duration, loop: info.loop ?? motion.loop, source: info.source, library: info.library, id: info.id, mask: info.mask, files }) },
  ];
  return { name: `${base}.zip`, zip: await zipFiles(out), files: out.map((f) => f.name) };
}

/** exportFiles, then the .zip goes to the downloads. Resolves to its file name. */
export async function exportClip(src) {
  const { name, zip } = await exportFiles(src);
  download(name, zip, 'application/zip');
  return name;
}

/** A game file (File or bytes) brought back as one's own clip: the new clip's info. */
export async function importFile(file) {
  const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) throw new Error('that file is too big');
  const { file: info, packed } = await readGameFile(bytes);
  // (only what the server keeps: the keys or the motion, and its words)
  const meta = { name: info.name, kind: info.kind, loop: info.loop, description: info.description, tags: info.tags, source: info.source, ...(info.mask ? { mask: info.mask } : {}), ...(info.proc ? { proc: { ...info.proc, ...(info.mask ? { mask: info.mask } : {}) } } : {}) };
  const up = info.proc ? null : await upload(packed);
  const r = await request('import', { file: meta, ...(up ? { upload: up } : {}) });
  animLibChanged();
  return r.entry;
}
