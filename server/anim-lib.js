// The creator's own animations (the focus panel's Animation section, public/js/anim-lib.js):
// list, save as one's own, import, rename, delete. They are custom clips of the registry
// (server/anims.js), for every world and every humanoid:
//
//   data/anims/custom/<clip>.json          procedural clips and edits (as before), and saved
//                                          recorded clips: { name, description, kind, tags,
//                                          duration, loop, motion: "clips/<clip>.anim", bytes, v,
//                                          created, owner, source }
//   data/anims/custom/clips/<clip>.anim    the motion of a saved recorded clip (anim-core.js
//                                          encodeMotion, deflated), as the importer writes them
//   data/anims/custom/.deleted/            deleted clips, moved there (never erased; move one
//                                          back to restore it)
//
// source says where a saved clip came from, for the credits and the exports:
//   { title, author, author_url, license, license_url, url, asset, clip, library, credit,
//     own_use, note }
// own_use: the licence (or the motion's origin, e.g. a Mixamo clip inside a CC-BY model) does
// not allow sharing it as an animation file: kept for the server owner's own use, and marked.
//
// Messages (server/session.js 'anim_lib' -> handleAnimLib), answered with 'anim_saved' { rid, op }:
//   list                          the clips, each with may (whether this player may rename and
//                                 delete it)
//   chunk { rid, i, n, data }     a piece of an upload (base64; the socket takes 64 KB a message)
//   save_own { upload, name, asset, clip, kind }   a model's own clip, made a motion in the
//                                 browser (sampled on the model's skeleton) and uploaded
//   copy { id, name }             a registry clip copied (library, built-in, generated...)
//   import { upload?, file }      a game file (.anim.json) brought back (anim-export.js)
//   rename { id, name }           a new name (unique among the custom clips); the id stays
//   delete { id }                 moved to custom/.deleted
// Saving needs the right to build in this world (canEdit). Renaming and deleting change clips
// every world shares: the operator (the browser on this machine) may do it for every clip, a
// world's creator only for clips they saved themselves (owner).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { decodeMotion, encodeMotion } from '../public/js/anim-core.js';
import { ANIMS_DIR, CUSTOM_DIR, CUSTOM_CLIPS, DELETED_DIR, CLIP_ID, ANIM_ID, words, kindOf, humanize, createAnim, createEdit, forgetAnims, animEntry, animLibrary, customEntries, customIdUsed } from './anims.js';
import { ASSET_RE, parseAsset, packMeta } from './packs.js';

const ASSETS = path.resolve('data', 'assets');
const CUSTOM_ID = /^custom\/([A-Za-z0-9][A-Za-z0-9_.-]{0,79})$/;
const PART_KEY = /^[a-z][A-Za-z0-9]{1,23}$/;
export const LIB_LIMITS = { bytes: 4 * 1024 * 1024, chunk: 48_000, chunks: 120, seconds: 600, name: 40 };
const GENERIC_CLIP = /^(mixamo\.com|take ?\d*|animation|anim|action|clip|default|scene|armature.*|[a-z]*\|?take ?\d*)$/i;

const norm = (text) => words(text).join(' ');
const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : null);
const url = (v) => (typeof v === 'string' && /^https?:\/\/[^\s"<>]{1,300}$/.test(v) ? v : null);

/** Who saved a clip: a hash of their browser id (the id itself is never written or sent). */
export const ownerTag = (cid) => (typeof cid === 'string' && cid ? createHash('sha256').update(`world-anim-owner:${cid}`).digest('hex').slice(0, 16) : null);

/** May this player rename and delete this custom clip: the operator always, a creator their own. */
export const mayManage = (entry, player, { creator = false } = {}) => !!player?.local || (creator && !!entry?.owner && entry.owner === ownerTag(player?.cid));

// ---- names -------------------------------------------------------------------------------------

/** A clip name as the registry keeps it (lowercase words and numbers, at most 40 characters), or ''. */
export const cleanName = (raw) => (String(raw ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ').slice(0, LIB_LIMITS.name).trim();

/** The custom clip that has this name already (other than exceptId), or null. */
export const nameTakenBy = (name, exceptId = null) => customEntries().find((e) => e.id !== exceptId && norm(e.name) === norm(name)) ?? null;

/** `name`, else "name 2", "name 3"... whichever no custom clip has. */
export function uniqueName(name) {
  const base = cleanName(name) || 'my animation';
  if (!nameTakenBy(base)) return base;
  for (let i = 2; i < 500; i++) {
    const n = `${base.slice(0, LIB_LIMITS.name - String(i).length - 1)} ${i}`;
    if (!nameTakenBy(n)) return n;
  }
  throw new Error('too many clips of this name; pick another name');
}

/** A free clip id for a name: not a custom clip now, nor one that was deleted. */
function freeClip(name) {
  const base = words(name).join('_').slice(0, 40) || 'clip';
  for (let i = 1; i < 500; i++) {
    const clip = i === 1 ? base : `${base}-${i}`;
    if (CLIP_ID.test(clip) && !fs.existsSync(path.join(CUSTOM_DIR, `${clip}.json`)) && !customIdUsed(clip)) return clip;
  }
  throw new Error('too many versions of this name; pick another name');
}

// ---- where a motion came from ---------------------------------------------------------------------

/**
 * Licence words -> { license (short), own_use, note }. CC0 and CC-BY allow sharing with credit;
 * NonCommercial / NoDerivs / unknown licences do not allow sharing the motion as a file.
 */
function licenceOf(label) {
  const s = String(label ?? '').trim();
  if (/cc0|public domain/i.test(s)) return { license: 'CC0', own_use: false };
  if (/non-?commercial|\bnc\b|no-?deriv|\bnd\b/i.test(s)) return { license: s, own_use: true, note: `Its licence (${s}) does not allow sharing it as an animation file.` };
  if (/share-?alike|\bsa\b/i.test(s)) return { license: 'CC-BY-SA', own_use: false };
  if (/attribution|cc[- ]?by/i.test(s)) return { license: 'CC-BY', own_use: false };
  return { license: s || 'unknown', own_use: true, note: `Its licence (${s || 'unknown'}) is not one that allows sharing it.` };
}

const MIXAMO_NOTE = 'The clip is named like a Mixamo export: the motion most likely comes from Mixamo (Adobe), whose terms allow using it in your own projects but not sharing it as a standalone animation file.';

/** Credits of a library model (data/assets/<src>/<id>/meta.json, a pack's pack.json), or null. */
function assetCredits(asset) {
  if (typeof asset !== 'string' || !ASSET_RE.test(asset)) return null;
  const { src, id, pack } = parseAsset(asset.split('#')[0]);
  if (src === 'pk') {
    const m = packMeta(pack);
    return m ? { name: m.name, author: m.author, license: m.license, license_url: m.license_url, url: m.url ?? null } : null;
  }
  if (src === 'ph') return { name: id.replace(/_/g, ' '), author: 'Poly Haven', license: 'CC0', license_url: 'https://creativecommons.org/publicdomain/zero/1.0/', url: `https://polyhaven.com/a/${id}` };
  if (!['sf', 'pp', 'si', 'ov'].includes(src)) return null;
  const file = path.join(ASSETS, src, id, 'meta.json');
  if (!file.startsWith(path.join(ASSETS, src) + path.sep)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Where a model's own clip came from (read on the server from the model's credits, never from the client). */
export function modelSource(asset, clip) {
  const m = assetCredits(asset) ?? {};
  const lic = licenceOf(m.license);
  const mixamo = /mixamo/i.test(`${clip} ${m.name ?? ''}`);
  const title = str(m.name, 120) || String(asset);
  return {
    title,
    author: str(m.author, 80) || 'unknown',
    ...(url(m.author_url) ? { author_url: m.author_url } : {}),
    license: lic.license,
    license_url: url(m.license_url),
    url: url(m.url),
    asset,
    clip: str(clip, 120),
    credit: `Animation "${str(clip, 120)}" of the model "${title}" by ${str(m.author, 80) || 'unknown'} (${str(m.license, 60) || lic.license}).`,
    own_use: lic.own_use || mixamo,
    ...(lic.note || mixamo ? { note: [lic.note, mixamo ? MIXAMO_NOTE : null].filter(Boolean).join(' ') } : {}),
  };
}

/** Where a registry clip came from (its library), for a copy of it. */
function librarySource(e) {
  const lib = animLibrary(e.lib);
  if (e.source) return e.source; // a copy of a copy keeps the first credits
  let note = null;
  try {
    note = str(JSON.parse(fs.readFileSync(path.join(ANIMS_DIR, e.lib, 'library.json'), 'utf8')).note, 600);
  } catch {}
  const own = lib?.license === 'private';
  return {
    title: `${e.name} (${lib?.name ?? e.lib})`,
    author: lib?.author ?? 'unknown',
    license: lib?.license ?? 'unknown',
    license_url: lib?.license_url ?? null,
    url: lib?.url ?? null,
    library: e.lib,
    clip: e.id,
    credit: lib?.credit ?? `"${e.name}" from ${lib?.name ?? e.lib} by ${lib?.author ?? 'unknown'} (${lib?.license ?? 'unknown'}).`,
    own_use: own,
    ...(own || note ? { note: note ?? 'Private material of the server owner: not for sharing.' } : {}),
  };
}

/** A source object from an imported file, kept as plain short text. */
function cleanSource(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const out = {};
  for (const k of ['title', 'author', 'license', 'library', 'clip', 'asset']) if (str(s[k], 160)) out[k] = str(s[k], 160);
  for (const k of ['credit', 'note']) if (str(s[k], 600)) out[k] = str(s[k], 600);
  for (const k of ['license_url', 'url', 'author_url']) if (url(s[k])) out[k] = s[k];
  if (s.own_use === true) out.own_use = true;
  return Object.keys(out).length ? out : null;
}

// ---- recorded clips --------------------------------------------------------------------------------

/** A motion file checked: { motion, packed (deflated, re-encoded), v } or throws. */
function checkMotion(packed) {
  if (!(packed instanceof Uint8Array) || packed.length < 16 || packed.length > LIB_LIMITS.bytes) throw new Error('the motion is missing or too big');
  let raw;
  try {
    raw = zlib.inflateSync(packed, { maxOutputLength: 64 * 1024 * 1024 });
  } catch {
    throw new Error('the motion file is damaged');
  }
  let m;
  try {
    m = decodeMotion(raw);
  } catch (err) {
    throw new Error(`the motion file could not be read (${err.message})`);
  }
  const n = m.times.length;
  if (!(m.fps >= 1 && m.fps <= 120) || !(m.duration > 0.05 && m.duration <= LIB_LIMITS.seconds) || n < 2 || n > LIB_LIMITS.seconds * 120 + 1) throw new Error('the motion is too short or too long');
  if (!m.keys.length || m.keys.length > 120 || !m.keys.every((k) => PART_KEY.test(k)) || !m.keys.includes('hips')) throw new Error('the motion has no humanoid parts');
  const finite = (a) => a.every(Number.isFinite);
  if (!m.keys.every((k) => finite(m.deltas[k])) || !finite(m.hips) || (m.feet && !(finite(m.feet.L) && finite(m.feet.R)))) throw new Error('the motion has broken numbers');
  return m;
}

/** Writes a recorded clip as custom/<clip>: its motion file, then its definition. Returns the entry. */
async function saveRecorded(motion, { name, description, kind, tags, source, owner }) {
  if (kind === 'locomotion' && motion.feet) motion.feet.plant = null; // cycles on the spot slide their feet by design
  const packed = zlib.deflateSync(encodeMotion(motion), { level: 9 });
  const clip = freeClip(name);
  await fsp.mkdir(CUSTOM_CLIPS, { recursive: true });
  await fsp.writeFile(path.join(CUSTOM_CLIPS, `${clip}.anim`), packed);
  const def = {
    name,
    description: description || name,
    tags: [...new Set(['saved', ...(tags ?? [])])].slice(0, 12),
    kind,
    duration: +motion.duration.toFixed(2),
    loop: !!motion.loop,
    motion: `clips/${clip}.anim`,
    bytes: packed.length,
    v: createHash('sha1').update(packed).digest('hex').slice(0, 8),
    created: new Date().toISOString(),
    ...(owner ? { owner } : {}),
    ...(source ? { source } : {}),
  };
  await fsp.writeFile(path.join(CUSTOM_DIR, `${clip}.json`), JSON.stringify(def, null, 1));
  forgetAnims();
  return animEntry(`custom/${clip}`);
}

/** A name for a new clip: as asked (it must be free), else a free one from `fallback`. */
function newName(asked, fallback) {
  if (asked !== undefined && asked !== null && asked !== '') {
    const name = cleanName(asked);
    if (!/[a-z]/.test(name)) throw new Error('give it a name with letters');
    const other = nameTakenBy(name);
    if (other) throw new Error(`"${name}" is taken (${other.id}): pick another name`);
    return name;
  }
  return uniqueName(fallback);
}

/** A model's own clip, made a motion in the browser and uploaded: custom/<name>. */
export async function saveOwnClip({ packed, name, asset, clip, owner }) {
  if (typeof asset !== 'string' || !ASSET_RE.test(asset)) throw new Error('which model is that clip from?');
  const motion = checkMotion(packed);
  const source = modelSource(asset, clip);
  const generic = GENERIC_CLIP.test(String(clip ?? '').trim());
  const fallback = generic ? source.title : `${humanize(clip)} ${source.title}`;
  const final = newName(name, fallback);
  const kind = kindOf(`${final} ${generic ? '' : humanize(clip)} ${source.title}`);
  return saveRecorded(motion, { name: final, description: `${final}: saved from ${generic ? 'the animation' : `"${clip}"`} of ${source.title}`, kind, tags: ['saved'], source, owner });
}

/** A registry clip copied into the custom clips under a new name (the clip itself stays). */
export async function copyClip({ id, name, owner }) {
  const e = typeof id === 'string' && ANIM_ID.test(id) ? animEntry(id) : null;
  if (!e) throw new Error(`there is no clip "${id}"`);
  const final = newName(name, e.lib === 'custom' ? `${e.name} copy` : `my ${e.name}`);
  const description = `${final}: a copy of ${e.name}`;
  if (e.proc) {
    const source = e.lib === 'custom' ? e.source ?? null : librarySource(e);
    return createAnim({ ...e.proc, name: final, description, tags: [...new Set(['saved', ...e.tags.filter((t) => t !== 'editor')])] }, { owner, source });
  }
  if (e.edit) return createEdit({ ...e.edit, name: final, description, tags: ['saved'] }, { owner, source: e.source ?? null });
  // A recorded clip: its motion file, checked and stored again.
  const file = path.join(e.lib === 'custom' ? CUSTOM_CLIPS : path.join(ANIMS_DIR, e.lib, 'clips'), `${e.clip}.anim`);
  if (!file.startsWith(ANIMS_DIR + path.sep)) throw new Error('that clip has no motion file');
  let packed;
  try {
    packed = new Uint8Array(await fsp.readFile(file));
  } catch {
    throw new Error('that clip has no motion file');
  }
  const motion = checkMotion(packed);
  return saveRecorded(motion, { name: final, description, kind: e.kind, tags: e.tags.filter((t) => !['saved', 'editor'].includes(t)).slice(0, 8), source: librarySource(e), owner });
}

/**
 * A game file brought back (public/js/anim-export.js gameFile): keys (procedural), or a motion
 * (uploaded). The name gets a number if it is taken.
 */
export async function importClip({ file, packed, owner }) {
  if (!file || typeof file !== 'object') throw new Error('that is not an animation file of this game');
  const name = uniqueName(cleanName(file.name) || 'imported animation');
  const source = cleanSource(file.source);
  const description = str(file.description, 200) || `${name}: imported`;
  const tags = ['imported', ...(Array.isArray(file.tags) ? file.tags.filter((t) => typeof t === 'string' && !['editor', 'saved', 'imported', 'pose'].includes(t)).map((t) => t.toLowerCase().slice(0, 24)) : [])].slice(0, 10);
  if (file.proc) return createAnim({ ...file.proc, name, description, tags }, { owner, source });
  const motion = checkMotion(packed);
  if (typeof file.loop === 'boolean') motion.loop = file.loop;
  const kind = typeof file.kind === 'string' && /^[a-z]{2,12}$/.test(file.kind) ? file.kind : kindOf(`${name} ${description}`);
  return saveRecorded(motion, { name, description, kind, tags, source, owner });
}

// ---- rename and delete -------------------------------------------------------------------------------

/** The file of a custom clip id (custom/<clip>), checked: { clip, file } or throws. */
function customFile(id) {
  const m = typeof id === 'string' ? CUSTOM_ID.exec(id) : null;
  if (!m || !CLIP_ID.test(m[1])) throw new Error('only your own animations (custom/...) can be renamed or deleted');
  const file = path.resolve(CUSTOM_DIR, `${m[1]}.json`);
  if (path.dirname(file) !== CUSTOM_DIR || !fs.existsSync(file)) throw new Error(`there is no clip "${id}"`);
  return { clip: m[1], file };
}

/** A new name for a custom clip (unique among them). The id, and so every use of it, stays. */
export async function renameClip({ id, name }) {
  const { file } = customFile(id);
  const final = cleanName(name);
  if (!/[a-z]/.test(final)) throw new Error('give it a name with letters');
  const other = nameTakenBy(final, id);
  if (other) throw new Error(`"${final}" is taken (${other.id}): pick another name`);
  const def = JSON.parse(await fsp.readFile(file, 'utf8'));
  const st = await fsp.stat(file);
  if (def.name === final) return animEntry(id);
  def.name = final;
  def.created ??= new Date(st.mtimeMs).toISOString(); // (the list tells clips apart by when they were made)
  const kind = kindOf(`${final} ${def.description ?? ''}`);
  if (kind !== 'action' && def.base === undefined) def.kind = kind;
  await fsp.writeFile(file, JSON.stringify(def, null, 1));
  await fsp.utimes(file, st.atime, st.mtime).catch(() => {});
  forgetAnims();
  return animEntry(id);
}

/**
 * Deletes a custom clip: its files move to custom/.deleted (restore one by moving it back).
 * Returns { id, name, edits } where edits are the custom clips that edit it (they stop playing).
 */
export async function deleteClip({ id }) {
  const { clip, file } = customFile(id);
  const e = animEntry(id);
  const def = JSON.parse(await fsp.readFile(file, 'utf8'));
  await fsp.mkdir(path.join(DELETED_DIR, 'clips'), { recursive: true });
  const free = (dir, f, ext) => (fs.existsSync(path.join(dir, `${f}${ext}`)) ? `${f}.${Date.now()}${ext}` : `${f}${ext}`);
  if (def.motion !== undefined) {
    const anim = path.join(CUSTOM_CLIPS, `${clip}.anim`);
    if (fs.existsSync(anim)) await fsp.rename(anim, path.join(DELETED_DIR, 'clips', free(path.join(DELETED_DIR, 'clips'), clip, '.anim')));
  }
  await fsp.rename(file, path.join(DELETED_DIR, free(DELETED_DIR, clip, '.json')));
  const edits = customEntries().filter((x) => x.edit?.base === id).map((x) => x.name);
  forgetAnims();
  return { id, name: e?.name ?? def.name ?? clip, edits };
}

// ---- the list ------------------------------------------------------------------------------------

/** What the panel lists for a custom clip. */
export function clipInfo(e) {
  const tags = e.tags ?? [];
  const origin = tags.includes('pose') ? 'pose' : tags.includes('imported') ? 'imported' : tags.includes('saved') ? 'saved' : tags.includes('editor') ? 'editor' : 'assistant';
  return {
    id: e.id,
    name: e.name,
    kind: e.kind,
    seconds: e.duration,
    loop: e.loop,
    type: e.proc ? 'keys' : e.edit ? 'edit' : 'recorded',
    ...(e.proc ? { keys: e.proc.keyframes.length } : {}),
    ...(e.edit ? { edit_of: e.edit.base } : {}),
    ...(e.proc?.mask === 'upper' || e.edit?.mask === 'upper' ? { upper_body: true } : {}),
    origin,
    created: e.created ?? e.saved ?? null,
    saved: e.saved ?? null,
    ...(e.source ? { source: e.source } : {}),
  };
}

/** The custom clips, newest first, each with may (this player may rename and delete it). */
export function listClips(player, { creator = false } = {}) {
  return customEntries()
    .map((e) => ({ ...clipInfo(e), may: mayManage(e, player, { creator }) }))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || a.name.localeCompare(b.name));
}

// ---- messages ------------------------------------------------------------------------------------------

/**
 * One 'anim_lib' message of a player (server/session.js). rights: { edit (may build here),
 * creator (created this world, or the operator) }. Answers go back as 'anim_saved' { rid, op }.
 */
export function handleAnimLib(player, msg, rights) {
  const rid = typeof msg.rid === 'string' ? msg.rid.slice(0, 24) : null;
  const op = typeof msg.op === 'string' ? msg.op : '';
  const answer = (body) => player.send({ t: 'anim_saved', rid, op, ...body });
  const fail = (err) => answer({ error: String(err?.message ?? err).slice(0, 300) });
  const now = Date.now();
  if (op === 'chunk') {
    // Pieces of an upload: one upload at a time per player, LIB_LIMITS.bytes at most.
    if (!rights.edit) return fail('Only the creator can save animations in this world.');
    const i = Number(msg.i), n = Number(msg.n);
    if (!rid || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > LIB_LIMITS.chunks || i < 0 || i >= n || typeof msg.data !== 'string' || msg.data.length > LIB_LIMITS.chunk || !/^[A-Za-z0-9+/=]*$/.test(msg.data)) {
      player.animUpload = null;
      return fail('that upload is broken');
    }
    let up = player.animUpload;
    if (!up || up.rid !== rid || now - up.at > 120_000) up = player.animUpload = { rid, n, parts: new Array(n), at: now, size: 0 };
    if (up.n !== n) return fail('that upload is broken');
    up.size += msg.data.length;
    if (up.size > (LIB_LIMITS.bytes * 4) / 3 + 1024) {
      player.animUpload = null;
      return fail(`the motion is too big (at most ${LIB_LIMITS.bytes / 1024 / 1024} MB)`);
    }
    up.parts[i] = msg.data;
    if (i === n - 1) answer({ received: n });
    return;
  }
  // (other operations: 10 a second at most, as edits)
  player.libOps = (player.libOps ?? []).filter((t) => now - t < 1000);
  if (player.libOps.length >= 10) return fail('too many requests: wait a moment');
  player.libOps.push(now);
  const owner = ownerTag(player.cid);
  /** The upload a save refers to, as bytes (and gone from the player). */
  const upload = () => {
    const up = player.animUpload;
    player.animUpload = null;
    if (!up || up.rid !== msg.upload || up.parts.some((p) => typeof p !== 'string')) throw new Error('the motion did not arrive: try again');
    return new Uint8Array(Buffer.from(up.parts.join(''), 'base64'));
  };
  const saved = (e) => answer({ entry: e ? clipInfo(e) : null });
  try {
    switch (op) {
      case 'list':
        return answer({ clips: listClips(player, { creator: rights.creator }), manage: !!player.local ? 'all' : rights.creator ? 'own' : 'none', save: !!rights.edit });
      case 'save_own':
        if (!rights.edit) return fail('Only the creator can save animations in this world.');
        return void saveOwnClip({ packed: upload(), name: msg.name, asset: msg.asset, clip: str(msg.clip, 120) ?? '', owner }).then(saved, fail);
      case 'copy':
        if (!rights.edit) return fail('Only the creator can save animations in this world.');
        return void copyClip({ id: msg.id, name: msg.name, owner }).then(saved, fail);
      case 'import': {
        if (!rights.edit) return fail('Only the creator can save animations in this world.');
        const file = msg.file && typeof msg.file === 'object' && !Array.isArray(msg.file) ? msg.file : null;
        return void importClip({ file, packed: file?.proc ? null : upload(), owner }).then(saved, fail);
      }
      case 'rename':
      case 'delete': {
        const e = animEntry(typeof msg.id === 'string' ? msg.id : '');
        if (!e || e.lib !== 'custom') return fail('only your own animations (custom/...) can be renamed or deleted');
        if (!mayManage(e, player, { creator: rights.creator })) return fail(player.cid && rights.creator ? 'You can rename and delete only the animations you saved yourself; the others only on the machine that runs the server.' : 'Only the creator can rename or delete animations.');
        return void (op === 'rename' ? renameClip({ id: e.id, name: msg.name }).then(saved, fail) : deleteClip({ id: e.id }).then((r) => answer({ deleted: r }), fail));
      }
    }
  } catch (err) {
    return fail(err);
  }
  return fail('unknown request');
}
