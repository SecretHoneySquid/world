// Shared animation library: humanoid characters get the idle / walk / run clips they lack.
//
// Many free characters ship with one clip (often a walk named "mixamo.com" or "Take 001")
// and no idle, so they keep walking in place when they stand still. libraryClips() takes an
// instance from instantiateModel() and returns clips named 'idle', 'walk', 'run' (only the
// ones the model is missing) that play on the model's own skeleton:
//
//   const inst = await instantiateModel(asset, opts);
//   inst.clips = [...inst.clips, ...(await libraryClips(inst))];
//   findClip(inst.clips, 'idle'); // the library idle, unless the model had its own
//
// The clips come from one CC0 rig (Quaternius' Universal Animation Library) and are
// retargeted when a model first needs them (cached per loaded model). Retargeting works in
// world space, so it does not matter how a rig orients its bone axes (Mixamo, Blender/Rigify,
// Renderpeople and other naming schemes): each library bone's change of world rotation away
// from its rest pose is applied to the model's own rest pose, after that rest pose has been
// bent to point its bones the way the library's do (A-pose vs T-pose). The hip joints move
// like the library's, scaled by leg length and measured from the ankles, so the feet stay on
// the ground on any body size. A model whose own unnamed clip is a walk cycle ("mixamo.com",
// recognized by what it does, see profile.js) keeps it, renamed 'walk'.
//
// The same machinery plays ANY clip of the animation registry (server/anims.js: imported
// libraries under data/anims/<library>/, built-in and assistant-written procedural clips):
//
//   const clip = await registryClip(inst, 'cmu/05_12');   // or a friendly name: 'wave', 'twerk'
//
// Each clip is one small file (a rig-independent motion, anim-core.js) fetched when first
// asked for, retargeted once per (rig, clip). The rig maths lives in anim-core.js.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FPS, describeRig, soleHeight, sampleWorld, toMotion, removeDrift, snapshotTarget, retarget, decodeMotion, loopBlend } from './anim-core.js';
import { checkProc, compileProc } from './anim-proc.js';
import { applyEdit } from './anim-edit.js';
import { findClip } from './assets.js';
import { setClipRole } from './stride.js';
import { clipRoles } from './profile.js';

export const LIBRARY = {
  url: '/assets/anims/ual1/ual1.glb', // the whole pack: only fetched when its clips were never imported (npm run import:anims)
  id: 'ual1', // registry library the clips below are in
  credit: 'Universal Animation Library (Standard) by Quaternius, CC0 1.0',
  // our name -> clip in the library file
  clips: {
    idle: 'Idle_Loop',
    walk: 'Walk_Loop',
    run: 'Jog_Fwd_Loop',
    sprint: 'Sprint_Loop',
    talk: 'Idle_Talking_Loop',
    sit: 'Sitting_Idle_Loop',
    dance: 'Dance_Loop',
  },
};

const GENERIC_CLIP = /^(mixamo\.com|take ?\d*|animation|anim|action|clip|default|scene|armature.*|[a-z]*\|?take ?\d*)$/i;

// ---- the library ---------------------------------------------------------------------------

// Ankle height over leg length of the library rig, for targets whose own soles cannot be
// measured (and when the library's rig was never loaded, because its clips come one by one).
const LIBRARY_SOLE = 0.124;

let library = null;
/** The whole pack as one GLB: the fallback for a machine that never ran the importer. */
function loadLibrary() {
  library ??= new GLTFLoader().loadAsync(LIBRARY.url).then((gltf) => {
    const root = gltf.scene;
    const rig = describeRig(root);
    if (!rig.ok) throw new Error(`library rig: ${rig.reason}`);
    rig.sole = soleHeight(root, rig) ?? rig.anchor.y;
    return { root, rig, clips: gltf.animations, samples: new Map() };
  });
  library.catch(() => (library = null));
  return library;
}

/** One clip of the whole-pack GLB as a motion (loops lose any net drift), or null. */
function sampleClip(lib, clipName) {
  if (lib.samples.has(clipName)) return lib.samples.get(clipName);
  const clip = lib.clips.find((c) => c.name === clipName);
  if (!clip) return null;
  const m = removeDrift(toMotion(sampleWorld(lib.root, lib.rig, clip, FPS), lib.rig));
  m.feet = null;
  lib.samples.set(clipName, m);
  return m;
}

// ---- the registry (server/anims.js) -----------------------------------------------------------

const metas = new Map(); // name or id as asked -> Promise<meta | null>
const motions = new Map(); // id -> Promise<motion>
/** Libraries whose clips this page has played: id -> { id, name, author, license, url } (for the credits). */
export const usedAnimLibraries = new Map();

/**
 * Looks an animation up by registry id ("cmu/05_12") or friendly name ("wave", "sit on the
 * ground"): { id, name, kind, loop, duration, url | proc, library } or null. Cached.
 */
export function resolveAnim(name) {
  const key = String(name ?? '').trim().slice(0, 80);
  if (!key) return Promise.resolve(null);
  if (!metas.has(key)) {
    const p = fetch(`/api/anims/resolve?name=${encodeURIComponent(key)}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    metas.set(key, p);
    p.then((m) => {
      if (!m) setTimeout(() => metas.delete(key), 15000); // may exist a little later (just authored)
      else if (m.id !== key && !metas.has(m.id)) metas.set(m.id, p);
    });
  }
  return metas.get(key);
}

async function inflate(buffer) {
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Response(stream).arrayBuffer();
}

/** The motion of a resolved animation (fetched or compiled once per page). */
function loadMotion(meta) {
  if (!motions.has(meta.id)) {
    const p = meta.proc
      ? Promise.resolve().then(() => compileProc(checkProc(meta.proc)))
      : meta.edit
        ? // An edit of another clip (anim-edit.js): that clip's motion, trimmed, retimed, looped, offset.
          resolveAnim(meta.edit.base).then((base) => {
            if (!base || base.edit) throw new Error(`${meta.id}: the clip it edits (${meta.edit.base}) is not there`);
            return loadMotion(base).then((m) => applyEdit(m, meta.edit));
          })
        : fetch(meta.url)
            .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${meta.url}: ${r.status}`))))
            .then(inflate)
            .then(decodeMotion);
    motions.set(meta.id, p);
    p.catch(() => motions.delete(meta.id));
  }
  return motions.get(meta.id);
}

/**
 * A clip of the registry as a motion (anim-core.js), for the animation editor: { meta, motion }
 * or null. The motion is shared: treat it as read-only.
 */
export async function animMotion(name) {
  const meta = await resolveAnim(name);
  if (!meta) return null;
  return { meta, motion: await loadMotion(meta) };
}

/**
 * Forgets what this page knows of the registry's names (a clip was renamed, deleted or saved in
 * the focus panel, anim-lib.js): names are asked for again. `id`: that clip's motion goes too.
 */
export function forgetAnim(id = null) {
  metas.clear();
  names = null;
  if (id) motions.delete(id);
}

/** Whether a clip plays on the whole body or only on the upper body (over the character's own animation). */
export const clipMask = (meta) => (meta?.proc?.mask === 'upper' || meta?.edit?.mask === 'upper' ? 'upper' : 'full');

/**
 * The hips' turn of a motion per frame, for an upper-body clip (pose-layer.js ClipOverlay keeps
 * the upper body upright on the character's own hips with it).
 */
export const hipsTurns = (motion) => ({ q: motion.deltas.hips, n: motion.times.length, duration: motion.duration });

/** The names players can use for emotes: { name: id } (server-made; fetched once). */
let names = null;
export function animNames() {
  names ??= fetch('/api/anims/names')
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ((names = null), {}));
  return names;
}

// ---- public API ---------------------------------------------------------------------------

// Keyed by skeleton.boneInverses, which every copy of a loaded model shares.
const rigOk = new WeakMap(); // -> { ok, reason, sole } (sole: ankle height / leg length)
const targets = new WeakMap(); // -> { tgt, base }: the rig as retarget() needs it, taken in the rest pose
const registryCache = new WeakMap(); // -> Map(id [+ '|loop'] -> clip | null)
const clipCache = new WeakMap(); // -> Map(name -> clip)
const aliasCache = new WeakMap(); // own clip -> renamed copy

function skeletonKey(sceneRoot) {
  let key = null;
  sceneRoot.traverse((o) => {
    if (!key && o.isSkinnedMesh) key = o.skeleton.boneInverses;
  });
  return key;
}

/**
 * How the model's skeleton maps onto the library rig: { ok, family, reason, reference,
 * missing, spine, legLength, sole, bones } where bones lists canonical part -> bone name.
 * For debugging and tests.
 */
export function rigInfo(inst) {
  const sceneRoot = inst.mixer?.getRoot() ?? inst.root.children[0] ?? inst.root;
  const rig = describeRig(sceneRoot);
  const sole = rig.ok ? soleHeight(sceneRoot, rig, true) : null;
  // The way the character faces (from its left/right limbs and the spine), in the frame of
  // inst.root's parent: profile.js uses it to turn models that face sideways.
  let forward = null;
  if (rig.ok) {
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(rig.frame);
    const toFrame = new THREE.Matrix3().setFromMatrix4(inst.root.parent ? inst.root.parent.matrixWorld.clone().invert() : new THREE.Matrix4());
    f.applyMatrix3(toFrame);
    const len = Math.hypot(f.x, f.z);
    if (len > 1e-6) forward = { x: f.x / len, z: f.z / len };
  }
  return {
    ok: rig.ok,
    family: rig.family,
    reason: rig.reason,
    reference: rig.reference,
    missing: rig.missing,
    spine: rig.spineLength,
    legLength: rig.legLength,
    sole,
    forward,
    bones: Object.fromEntries(Object.entries(rig.parts).map(([k, b]) => [k, b.name])),
  };
}

/**
 * Library clips for a humanoid instance from instantiateModel(): 'idle', 'walk' and 'run',
 * only those the model has no own clip for (by measured role, see profile.js). An own unnamed
 * clip that is a walk (or run) cycle is returned renamed instead of the library one. `kinds` may add
 * 'sprint', 'talk', 'sit' or 'dance'. Returns [] for rigs that are not humanoid (or static
 * models). Call it right after instantiateModel(), before anything plays (the rest pose is
 * measured) and before inst.root gets a new parent. A rigged model without clips gets a
 * mixer here (inst.mixer).
 * `roles` (from profile.js: own clip name -> 'idle' | 'walk' | 'run' | 'other'; measured here
 * when not given): the library fills exactly the roles no own clip has, and own walk/run
 * clips with a meaningless name get their renamed copy.
 */
export async function libraryClips(inst, { kinds = ['idle', 'walk', 'run'], roles = null } = {}) {
  const sceneRoot = inst.mixer?.getRoot() ?? inst.root.children[0];
  const key = sceneRoot && skeletonKey(sceneRoot);
  if (!key) return [];
  let rig = null;
  if (!rigOk.has(key)) {
    rig = describeRig(sceneRoot);
    rigOk.set(key, { ok: rig.ok, reason: rig.reason, sole: rig.ok ? (soleHeight(sceneRoot, rig) ?? NaN) / rig.legLength : NaN });
    // Kept for clips asked for later (registryClip), when the model is no longer in its rest pose.
    if (rig.ok) targets.set(key, targetOf(inst, sceneRoot, rig, rigOk.get(key)));
  }
  const status = rigOk.get(key);
  if (!status.ok) return [];

  const own = inst.clips ?? [];
  const out = [];
  // Without roles from the caller the model's clips are measured here (profile.js): a clip is
  // a walk when it is a real gait (planted feet that agree on a direction, a body that keeps
  // its attitude and height, both feet in turn), and an idle when it stands still, whatever
  // the names say ("BreakdanceStep-StandUp" is no standing idle).
  if (!roles && own.length && inst.mixer) {
    try {
      roles = await clipRoles(inst);
    } catch (err) {
      console.warn('[anims] could not measure the clips', err);
    }
  }
  const has = (k) => (roles ? own.some((c) => roles[c.name] === k) : !!findClip(own, k));
  const want = kinds.filter((k) => LIBRARY.clips[k] && !has(k));
  if (roles) {
    // Measured roles: own walk / run clips with a meaningless name get a renamed copy, so
    // lists of clips (focus mode) say what they are.
    for (const clip of own) {
      const as = roles[clip.name];
      if ((as !== 'walk' && as !== 'run') || !GENERIC_CLIP.test(clip.name.trim()) || own.some((c) => c.name === as) || out.some((c) => c.name === as)) continue;
      if (!aliasCache.has(clip)) {
        const alias = clip.clone();
        alias.name = as;
        alias.userData = { ...clip.userData, aliasOf: clip.name };
        setClipRole(alias, as, true);
        aliasCache.set(clip, alias);
      }
      if (aliasCache.get(clip).name === as) out.push(aliasCache.get(clip));
    }
  }
  if (!clipCache.has(key)) clipCache.set(key, new Map());
  const made = clipCache.get(key);
  const todo = want.filter((k) => !made.has(k));
  if (todo.length) {
    const target = targets.get(key) ?? targetOf(inst, sceneRoot, rig ?? describeRig(sceneRoot), status);
    // One small file per clip (the registry); the whole pack only where it was never imported.
    let lib = null;
    const motionOf = async (name) => {
      const meta = await resolveAnim(`${LIBRARY.id}/${LIBRARY.clips[name]}`);
      if (meta && !meta.proc) {
        try {
          const motion = await loadMotion(meta);
          if (meta.library) usedAnimLibraries.set(meta.library.id, meta.library);
          return { ...motion, feet: null }; // (as the pack's clips always were: hips as animated)
        } catch (err) {
          console.warn('[anims] clip file failed, trying the pack', name, err);
        }
      }
      lib ??= await loadLibrary();
      usedAnimLibraries.set(LIBRARY.id, { id: LIBRARY.id, name: 'Universal Animation Library (Standard)', author: 'Quaternius', license: 'CC0', license_url: 'https://creativecommons.org/publicdomain/zero/1.0/', url: 'https://quaternius.itch.io/universal-animation-library' });
      return sampleClip(lib, LIBRARY.clips[name]);
    };
    for (const name of todo) {
      if (made.has(name)) continue; // made meanwhile by another instance
      try {
        const motion = await motionOf(name);
        if (made.has(name)) continue;
        const clip = motion ? retarget(motion, target.tgt, name, target.base) : null;
        if (clip) clip.userData = { library: LIBRARY.credit, source: LIBRARY.clips[name] };
        made.set(name, clip);
      } catch (err) {
        if (!lib) {
          console.warn('[anims] library unavailable', err); // neither the clip files nor the pack
          return out;
        }
        console.warn('[anims] retarget failed', name, err);
        made.set(name, null);
      }
    }
  }
  for (const k of want) if (made.get(k)) out.push(made.get(k));
  if (out.length && !inst.mixer) inst.mixer = new THREE.AnimationMixer(sceneRoot);
  return out;
}

/** The rig of an instance as retarget() needs it, and where its hip joints stand (see libraryClips). */
function targetOf(inst, sceneRoot, rig, status) {
  // The hips stand over the instance's origin (instantiateModel centers the model there and
  // puts its feet at y = 0 of inst.root's parent), at ankle height above that floor.
  const sole = (Number.isFinite(status.sole) ? status.sole : library?.rig ? library.rig.sole / library.rig.legLength : LIBRARY_SOLE) * rig.legLength;
  const origin = inst.root.parent ? new THREE.Vector3().setFromMatrixPosition(inst.root.parent.matrixWorld) : new THREE.Vector3();
  return { tgt: snapshotTarget(rig, sceneRoot), base: origin.clone().setY(origin.y + sole) };
}

/**
 * The rig of an instance as the retargeting measured it in its rest pose (libraryClips,
 * registryClip): { key, sceneRoot, tgt, base }, or null if it never was (not loaded yet, not a
 * humanoid, or a character whose new shape is being measured). Held poses (pose-layer.js) are
 * retargeted with it, like every clip.
 */
export function rigTarget(inst) {
  const sceneRoot = inst?.mixer?.getRoot() ?? inst?.root?.children[0] ?? inst?.root;
  const key = sceneRoot && skeletonKey(sceneRoot);
  const t = key && targets.get(key);
  return t ? { key, sceneRoot, tgt: t.tgt, base: t.base } : null;
}

/**
 * Any clip of the animation registry on this instance's skeleton: `name` is a registry id
 * ("ual1/Dance_Loop", "cmu/05_12", "builtin/wave", "custom/twerk") or a friendly name the
 * server resolves ("wave", "sit on the ground"). Resolves to an AnimationClip named by its id
 * (userData: { registry: id, loop, duration, kind }), or null (unknown name, not a humanoid).
 * The clip is fetched and retargeted once per (rig, clip).
 * looped: for a clip that does not loop by itself, a copy whose end eases back into its start.
 * The rig is the one measured when the model loaded (libraryClips, standardize); an instance
 * that never went through those is measured now, so call this before posing it then.
 */
export async function registryClip(inst, name, { looped = false } = {}) {
  const sceneRoot = inst.mixer?.getRoot() ?? inst.root.children[0] ?? inst.root;
  const key = sceneRoot && skeletonKey(sceneRoot);
  if (!key) return null;
  const meta = await resolveAnim(name);
  if (!meta) return null;
  if (!targets.has(key)) {
    if (rigOk.get(key)?.ok === false) return null;
    const rig = describeRig(sceneRoot);
    const status = { ok: rig.ok, reason: rig.reason, sole: NaN };
    if (!rigOk.has(key)) rigOk.set(key, status);
    if (!rig.ok) return null;
    targets.set(key, targetOf(inst, sceneRoot, rig, status));
  }
  const target = targets.get(key);
  if (!registryCache.has(key)) registryCache.set(key, new Map());
  const made = registryCache.get(key);
  const blend = looped && !meta.loop;
  const slot = blend ? `${meta.id}|loop` : meta.id;
  if (!made.has(slot)) {
    try {
      let motion = await loadMotion(meta);
      if (blend) motion = loopBlend(motion);
      if (!made.has(slot)) {
        const clip = retarget(motion, target.tgt, meta.id, target.base);
        const mask = clipMask(meta);
        clip.userData = { registry: meta.id, loop: meta.loop || blend, looped: blend, duration: meta.duration, kind: meta.kind ?? null, mask, ...(mask === 'upper' ? { hips: hipsTurns(motion) } : {}) };
        made.set(slot, clip);
      }
    } catch (err) {
      console.warn('[anims] registry clip failed', meta.id, err);
      return null;
    }
  }
  const clip = made.get(slot);
  if (clip && meta.library) usedAnimLibraries.set(meta.library.id, meta.library);
  if (clip && !inst.mixer) inst.mixer = new THREE.AnimationMixer(sceneRoot);
  return clip;
}
