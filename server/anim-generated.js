// Animations generated from text on this server (the generate_animation tool), stored as the
// registry library "generated" (server/anims.js serves and searches it like any library):
//
//   data/anims/generated/library.json      written once; "managed" keeps the importer away
//   data/anims/generated/index.json        one entry per clip, as the importer writes them, plus
//                                          prompt, seed, model, created, source, report
//   data/anims/generated/clips/<clip>.anim the motion (public/js/anim-core.js encodeMotion,
//                                          deflated): the same per-clip file as CMU or UAL clips
//   data/anims/generated/src/<clip>.bvh    what the model wrote (77-joint SOMA skeleton, cm),
//                                          kept so a clip can be converted again
//
// A clip is never changed in place (players' browsers cache clip files by id): a new version is
// a new clip "<name>-2", "<name>-3"... Trimming, speed, loops and mirroring are edits like those
// of any recorded clip (edit_animation, the animation editor: server/anims.js createEdit), which
// play a generated clip through public/js/anim-edit.js without copying it.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { describeRig, encodeMotion } from '../public/js/anim-core.js';
import { ANIMS_DIR, CLIP_ID, kindOf, words, resolveAnim } from './anims.js';
import { kimodo, readiness, estimate, KIMODO_MODEL } from './anim-providers/kimodo.js';
import { SKELETONS } from '../tools/anims/skeletons.mjs';
import { loadBvh, fromGenerated } from '../tools/anims/mocap.mjs';
import { DEV_ADULT } from './adult.js';

export const GENERATED_LIB = 'generated';
const DIR = path.join(ANIMS_DIR, GENERATED_LIB);
const CLIPS = path.join(DIR, 'clips');
const SRC = path.join(DIR, 'src');
export const GEN_LIMITS = { prompt: [3, 300], duration: [1, 10], name: 40 };
const STOP = new Set(['a', 'an', 'the', 'person', 'someone', 'man', 'woman', 'character', 'they', 'he', 'she', 'is', 'and', 'with', 'their', 'his', 'her', 'of', 'to', 'in', 'on', 'at', 'then', 'while']);
// Prompts the text encoder's licence (Meta Llama 3 Acceptable Use Policy) or the game's age
// gate do not allow. A dance, twerking included, is ordinary content.
const SEXUAL = /\b(sex|sexual(ly)?|intercourse|orgasm\w*|masturbat\w*|porn\w*|nsfw|blow ?job|fellatio|cunnilingus|hump(s|ing)? (him|her|someone|somebody|them|a person)|fuck\w*|cum(ming|s)?|ejaculat\w*|genital\w*|penetrat\w*)\b/i;
const MINOR = /\b(child|children|kid|kids|minor|minors|underage|teen|teens|teenager|boy|girl|toddler|baby|loli|shota)\b/i;

const LIBRARY = {
  name: kimodo.library.name,
  author: kimodo.library.author,
  license: kimodo.library.license,
  url: kimodo.library.url,
  credit: kimodo.library.credit,
  format: 'bvh',
  skeleton: 'soma',
  priority: 85,
  managed: 'server/anim-generated.js',
  aliases: {},
};

// One writer at a time for index.json.
let writing = Promise.resolve();
const serial = (fn) => {
  const p = writing.then(fn);
  writing = p.catch(() => {});
  return p;
};

function readIndex() {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8'));
    if (Array.isArray(index.clips)) return index;
  } catch {}
  return { library: GENERATED_LIB, clips: [] };
}

async function ensureLibrary() {
  await fsp.mkdir(CLIPS, { recursive: true });
  await fsp.mkdir(SRC, { recursive: true });
  const file = path.join(DIR, 'library.json');
  if (!fs.existsSync(file)) await fsp.writeFile(file, JSON.stringify(LIBRARY, null, 2));
}

/** A clip id for `base` that no clip (in the index or on disk) has yet. */
function freeClip(base, index) {
  const taken = new Set(index.clips.map((c) => c.clip.toLowerCase()));
  for (let i = 1; i < 500; i++) {
    const clip = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(clip.toLowerCase()) && !fs.existsSync(path.join(CLIPS, `${clip}.anim`)) && !fs.existsSync(path.join(SRC, `${clip}.bvh`))) return clip;
  }
  throw new Error('too many versions of this name; pick another name');
}

/** Writes the motion as clip `clip` and adds (or replaces) its index entry. */
async function saveClip(clip, motion, fields) {
  const packed = zlib.deflateSync(encodeMotion(motion), { level: 9 });
  await fsp.writeFile(path.join(CLIPS, `${clip}.anim`), packed);
  const index = readIndex();
  const entry = { clip, ...fields, duration: +motion.duration.toFixed(2), loop: !!motion.loop, bytes: packed.length, v: createHash('sha1').update(packed).digest('hex').slice(0, 8) };
  index.clips = [...index.clips.filter((c) => c.clip !== clip), entry];
  index.updated = new Date().toISOString();
  const tmp = path.join(DIR, `index.json.${process.pid}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(index));
  await fsp.rename(tmp, path.join(DIR, 'index.json'));
  return entry;
}

/** "A person twerks." -> "twerks"; a short searchable name from a prompt. */
export function nameFromPrompt(prompt) {
  return words(prompt).filter((w) => !STOP.has(w)).slice(0, 4).join(' ') || 'motion';
}

/** The input checked: { prompt, text (what the model reads), duration, loop, name, tags } or throws. */
export function checkGenerateInput(raw, { mature = false } = {}) {
  const prompt = String(raw?.prompt ?? '').replace(/\s+/g, ' ').trim();
  if (prompt.length < GEN_LIMITS.prompt[0] || prompt.length > GEN_LIMITS.prompt[1]) throw new Error(`prompt must be ${GEN_LIMITS.prompt[0]} to ${GEN_LIMITS.prompt[1]} characters`);
  if (!/[a-z]{3}/i.test(prompt)) throw new Error('prompt must describe a motion in words');
  // Without WORLD_DEV_ADULT=1 (adult.js) no world has mature content on.
  if (SEXUAL.test(prompt) && (MINOR.test(prompt) || !mature || !DEV_ADULT)) {
    throw new Error(MINOR.test(prompt) || !DEV_ADULT ? 'that motion cannot be generated' : 'sexual motions are only generated in worlds where the creator has switched mature content on');
  }
  const duration = raw?.duration == null ? null : Number(raw.duration);
  if (duration != null && !(duration >= GEN_LIMITS.duration[0] && duration <= GEN_LIMITS.duration[1])) throw new Error(`duration must be ${GEN_LIMITS.duration[0]} to ${GEN_LIMITS.duration[1]} seconds`);
  const name = words(raw?.name ?? '').join(' ').slice(0, GEN_LIMITS.name) || nameFromPrompt(prompt);
  // The model was trained on sentences about "a person"; a bare verb ("twerk") reads like one.
  const text = /^(a|the|one) (person|man|woman|dancer|character)\b|^(someone|somebody|they|he|she)\b/i.test(prompt) ? prompt : `A person ${prompt.replace(/^(to )/i, '')}`;
  const kind = kindOf(`${name} ${prompt}`);
  const loop = raw?.loop == null ? ['dance', 'idle'].includes(kind) : !!raw.loop;
  const tags = [...new Set([...(Array.isArray(raw?.tags) ? raw.tags.filter((t) => typeof t === 'string').map((t) => t.toLowerCase().slice(0, 24)) : []), ...words(name), kind, 'generated'])].slice(0, 12);
  return { prompt, text, duration: duration ?? (loop ? 8 : 5), loop, name, kind, tags, seed: Number.isInteger(raw?.seed) ? raw.seed : null };
}

/** Seconds the next job will take, as the speaker hears it. */
export const generateEstimate = (seconds) => estimate({ seconds }).seconds;

/**
 * generate_animation: text -> BVH (Kimodo) -> motion (as a mocap take) -> clip "generated/<name>".
 * onStart(seconds) is called once the job is accepted, with the expected time.
 * Resolves to { entry (the registry entry), report, timing }; throws an Error that says what
 * went wrong (its .code is 'not_ready', 'busy', 'bad_input' or 'failed').
 */
export async function generateAnimation(raw, { mature = false, onStart = null } = {}) {
  let input;
  try {
    input = checkGenerateInput(raw, { mature });
  } catch (err) {
    throw Object.assign(err, { code: 'bad_input' });
  }
  const ready = readiness();
  if (!ready.ok) throw Object.assign(new Error(ready.reason), { code: 'not_ready' });
  await ensureLibrary();
  const base = words(input.name).join('_').slice(0, 40) || 'motion';
  // Reserve the id now: two jobs for the same name get different ids.
  const clip = await serial(async () => {
    const c = freeClip(base, readIndex());
    await fsp.writeFile(path.join(SRC, `${c}.bvh`), '');
    return c;
  });
  const bvhFile = path.join(SRC, `${clip}.bvh`);
  const t0 = performance.now();
  try {
    onStart?.(generateEstimate(input.duration));
    const seed = input.seed ?? Math.floor(Math.random() * 1e6);
    const gen = await kimodo.generate({ description: input.text, seconds: input.duration, seed }, { workDir: SRC, name: clip });
    const { root, clip: track } = await loadBvh(gen.file, { absolute: true });
    const rig = describeRig(root, { names: SKELETONS.soma });
    if (!rig.ok) throw new Error(`the generated skeleton was not understood (${rig.reason})`);
    const { motion, report } = fromGenerated(root, rig, track, { loop: input.loop });
    const entry = await serial(() =>
      saveClip(clip, motion, {
        name: input.name,
        tags: input.tags,
        desc: input.prompt,
        kind: input.kind,
        prompt: input.prompt,
        text: gen.result.text,
        seed,
        model: KIMODO_MODEL,
        created: new Date().toISOString(),
        source: `src/${clip}.bvh`,
        report,
      }),
    );
    const timing = { ...gen.result.seconds, wall: +((performance.now() - t0) / 1000).toFixed(1), memory: gen.result.memory };
    console.log(`[motion] generated/${clip} "${input.prompt.slice(0, 60)}" ${input.duration}s${input.loop ? ' loop' : ''}: ${timing.wall}s (${JSON.stringify(gen.result.seconds)}), ${JSON.stringify(report)}`);
    return { entry: resolveAnim(`${GENERATED_LIB}/${clip}`), stored: entry, report, timing };
  } catch (err) {
    await fsp.rm(bvhFile, { force: true }).catch(() => {});
    throw Object.assign(err, { code: err.code ?? 'failed' });
  }
}

/** Generated clips, newest first: [{ id, name, prompt, duration, loop, created }]. */
export function generatedClips() {
  return readIndex()
    .clips.filter((c) => CLIP_ID.test(c.clip))
    .map((c) => ({ id: `${GENERATED_LIB}/${c.clip}`, name: c.name, prompt: c.prompt, duration: c.duration, loop: c.loop, created: c.created }))
    .reverse();
}
