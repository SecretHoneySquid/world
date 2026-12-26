// Asset standard: every model placed in the world gets a measured profile, so community models
// (Sketchfab, Poly Haven) behave the same way however they were made and named.
//
//   const inst = await instantiateModel(asset, { height });
//   const profile = await standardize(inst, { asset });  // measures once per asset, adds library clips
//   profile.forward      // degrees to turn the model so its front faces +Z
//   profile.clips        // [{ name, role: 'idle' | 'walk' | 'run' | 'other', speed, ... }]
//
// Nothing here trusts names or axes. Each clip is sampled once (stride.js) and judged by what
// its bones do:
//   - walk / run: the feet plant and slide backward under the body at a steady speed (the
//     stance speed, at the model's real height); under WALK_MAX m/s it is a walk.
//   - idle: the feet stay put, the body stays upright and little else moves.
//   - other: everything else (attacks, deaths, emotes, sitting, turning on the spot...). Names
//     are only a weak hint (they tip borderline cases).
// The front of the model comes from several independent signals, voted by 90° sector:
//   stance  planted feet move backward, so the body travels the other way (strongest)
//   root    root motion of the raw clip (the body drifts forward over a cycle)
//   rig     humanoid rigs: left/right limbs and the spine give the facing (anims.js rigInfo)
//   head    head bone vs tail / hips bone (animals)
//   shape   the long axis of the mesh, the head end being the higher one (four-legged animals)
// Static models keep forward 0 unless a signal is confident.
//
// Profiles are cached per asset in memory; the first measurement of an asset is also sent to
// the server (setProfileSink), which keeps them in data/profiles.json and describes assets to
// the assistant from them.

import * as THREE from 'three';
import { sampleClip, analyzeStride, rootDrift, footBones, isActionName, isTransitionName, nameWords, setClipRole, clipRole } from './stride.js';
import { rigInfo, libraryClips } from './anims.js';
import { instantiateModel } from './assets.js';

export const PROFILE_VERSION = 2; // 2: gaits need a steady body; slow shuffles are walks; action names by whole words
/** m/s at the model's real height: measured locomotion faster than this is a run. */
export const WALK_MAX = 2.6;
const APPLY_CONFIDENCE = 0.5; // a facing correction is applied from this confidence on
// What a walk or run may do with the body (measured gaits stay well inside: tilt up to about
// 20° in a dog's gallop, bob up to 0.22 in a bear's run):
const GAIT_TILT = 28; // degrees the torso may swing away from its average direction
const GAIT_BOB = 0.3; // rise and fall of the body's middle / height
const HEAVY_TRIANGLES = 150_000;

// Names as weak hints only.
const NAME_IDLE = /idle|breath|stand|rest|wait|look|calm/i;
const NAME_WALK = /walk|stroll|amble/i;
const NAME_RUN = /run|gallop|sprint|jog|trot|canter|dash/i;
const NAME_ONESHOT = { test: isActionName }; // whole words: "player" is no "lay"
const FOOTLIKE = /foot|toe|paw|hoof|ankle|heel|leg|thigh|calf|shin/i;
const sideName = (n) => /back|strafe|left|right|side|turn/i.test(n) || /[a-z_ ][LR]\d*$/.test(n);
const shortName = (n) => n.split('|').pop().trim();

const profiles = new Map(); // asset -> Promise<profile>
const done = new Map(); // asset -> profile (once measured)

// ---- sharing with the server ------------------------------------------------------------

const known = new Set(); // assets the server already has a current profile of
const pending = new Map(); // asset -> profile not sent yet
let sink = null;
let retry = null;

/** fn(asset, profile) sends a profile to the server and returns true if it went out. */
export function setProfileSink(fn) {
  sink = fn;
  flush();
}

/** Assets the server already has profiles for (from the welcome message): not sent again. */
export function knownProfiles(list) {
  for (const a of list ?? []) {
    known.add(a);
    pending.delete(a);
  }
}

function report(asset, profile) {
  if (!asset || known.has(asset)) return;
  pending.set(asset, profile);
  flush();
}

function flush() {
  if (!sink) return;
  for (const [asset, p] of pending) {
    let sent = false;
    try {
      sent = !!sink(asset, p);
    } catch {}
    if (sent) {
      pending.delete(asset);
      known.add(asset);
    }
  }
  if (pending.size && !retry) retry = setTimeout(() => ((retry = null), flush()), 5000);
}

// ---- public API ---------------------------------------------------------------------------

/** The profile of an asset if it was measured on this page, else null. */
export function cachedProfile(asset) {
  return done.get(asset) ?? null;
}

/**
 * Brings an instance from instantiateModel() up to the standard: measures it (first instance
 * of an asset only; later ones reuse the profile) and adds the shared library's idle / walk /
 * run for the roles a humanoid lacks (to inst.clips). Call it before anything plays and
 * before inst.root gets a parent. Resolves to the profile.
 */
export async function standardize(inst, { asset = null } = {}) {
  let p = asset ? profiles.get(asset) : null;
  if (!p) {
    p = measureProfile(inst);
    if (asset) {
      profiles.set(asset, p);
      p.catch(() => profiles.delete(asset));
    }
  }
  const profile = await p;
  // (A later copy of the model may come from a reloaded file, with new clip objects.)
  for (const clip of inst.clips ?? []) {
    if (clipRole(clip)) continue;
    const c = profile.clips.find((x) => x.name === clip.name);
    if (c) setClipRole(clip, c.role, profile.best?.[c.role] === c.name);
  }
  if (profile.rigged) {
    const roles = Object.fromEntries(profile.clips.map((c) => [c.name, c.role]));
    const lib = await libraryClips(inst, { roles }).catch(() => []);
    inst.clips = [...inst.clips, ...lib];
    if (!profile.library) {
      profile.library = lib.filter((c) => c.userData?.library).map((c) => c.name);
      profile.issues = issuesOf(profile);
    }
  } else profile.library ??= [];
  if (asset && !done.has(asset)) {
    done.set(asset, profile);
    report(asset, profile);
  }
  return profile;
}

/** Loads a fresh copy of an asset and profiles it (scripts and tests). */
export async function profileAsset(asset, { height = null } = {}) {
  const inst = await instantiateModel(asset, { height });
  return standardize(inst, { asset });
}

/**
 * The role of a clip of an instance (own, library or renamed copy), from its profile:
 * { role, speed, ... } or null.
 */
export function clipInfo(profile, clip) {
  if (!profile || !clip) return null;
  if (clip.userData?.library) return { name: clip.name, role: ['idle', 'walk', 'run'].includes(clip.name) ? clip.name : 'other', speed: null, library: true };
  const name = clip.userData?.aliasOf ?? clip.name;
  return profile.clips.find((c) => c.name === name) ?? null;
}

/** A stand-in from names alone, for a model that could not be measured. */
export function fallbackProfile(clips) {
  const role = (n) => (NAME_IDLE.test(n) ? 'idle' : NAME_RUN.test(n) ? 'run' : NAME_WALK.test(n) ? 'walk' : 'other');
  const list = clips.filter((c) => !c.userData?.library && !c.userData?.aliasOf).map((c) => ({ name: c.name, role: role(shortName(c.name)), speed: null, duration: round(c.duration, 2), loop: true }));
  const first = (r) => list.find((c) => c.role === r)?.name ?? null;
  return { v: 0, fallback: true, height: null, forward: 0, clips: list, best: { idle: first('idle'), walk: first('walk'), run: first('run'), ambient: null }, library: [], issues: [] };
}

// ---- measuring ------------------------------------------------------------------------------

const nextTask = () =>
  globalThis.scheduler?.yield
    ? globalThis.scheduler.yield()
    : new Promise((r) => {
        const c = new MessageChannel();
        c.port1.onmessage = () => r();
        c.port2.postMessage(0);
      });

/** Measures one fresh instance (see standardize). Resolves to the profile. */
export async function measureProfile(inst) {
  const started = performance.now();
  const root = inst.root;
  const target = inst.mixer?.getRoot() ?? root.children[0] ?? root;
  root.updateMatrixWorld(true); // (also refreshes skinned meshes' bind inverse, used for vertices)
  let rigged = false;
  target.traverse((o) => o.isSkinnedMesh && (rigged = true));
  const Hm = inst.size?.y ?? new THREE.Box3().setFromObject(root, true).getSize(new THREE.Vector3()).y;
  const rest = restPose(root, target);
  let rig = null;
  if (rigged) {
    try {
      rig = rigInfo(inst);
    } catch (err) {
      console.warn('[profile] rig', err);
    }
  }
  const humanoid = !!rig?.ok;

  // Every clip, sampled once. Long lists are measured a few at a time, between frames.
  const clips = [];
  let slice = performance.now();
  const sampler = inst.mixer ? new THREE.AnimationMixer(target) : null; // bindings resolved once
  let nodeCount = 0;
  target.traverse(() => nodeCount++);
  for (const clip of inst.clips ?? []) {
    try {
      clips.push(analyzeClip(inst, clip, Hm, rest, sampler, nodeCount));
    } catch (err) {
      console.warn('[profile] clip', clip.name, err);
      clips.push({ name: clip.name, role: 'other', speed: null, duration: round(clip.duration, 2), loop: false, m: {} });
    }
    if (performance.now() - slice > 8) {
      await nextTask();
      slice = performance.now();
    }
  }
  sampler?.uncacheRoot(target);

  // Facing: vote by 90° sector.
  const legless = rigged && !humanoid && !clips.some((c) => c.m.feet) && !rest.bones.some((b) => FOOTLIKE.test(b.o.name));
  const signals = facingSignals(clips, rig, rest, root, humanoid, Hm);
  const facing = decideFacing(signals);
  const apply = facing.confidence >= APPLY_CONFIDENCE ? facing.yaw : 0;
  const forward = norm180(-apply);

  // Locomotion that does not go the way the body faces: strafes and backward walks.
  if (facing.confidence >= APPLY_CONFIDENCE) {
    for (const c of clips) {
      if (c.role !== 'loco' || !c.m.dir) continue;
      const off = Math.abs(norm180(yawOf(c.m.dir) - facing.yaw));
      if (off > 50) (c.role = 'other'), (c.note = off > 135 ? 'back' : 'strafe');
    }
  }
  // One-shot locomotion (stand-to-run transitions, a jump forward) is no gait to loop, unless
  // it is all the model has.
  const loops = clips.filter((c) => c.role === 'loco' && c.loop);
  if (loops.length) for (const c of clips) if (c.role === 'loco' && !c.loop) (c.role = 'other'), (c.note = 'oneshot');
  assignGaits(clips);
  for (const c of clips) {
    if (c.role === 'loco') c.role = 'other'; // unclassified leftovers
    if (c.role !== 'walk' && c.role !== 'run') c.speed = null;
  }
  // What legless models (fish, birds in flight, machines) do, or a model's one and only looping
  // animation: played when nothing else fits.
  const moves = (c) => c.role === 'other' && c.loop && (c.m.motion ?? 0) > 0.004 && c.duration >= 0.3 && !['turn', 'pose', 'oneshot', 'strafe', 'back'].includes(c.note);
  const single = clips.length === 1 && !clips.some((c) => ['idle', 'walk', 'run'].includes(c.role));
  for (const c of clips) {
    // A long single take on a legged model is usually several actions in a row (walk, sit,
    // bark...): looping it while standing would walk on the spot.
    if (single && rigged && !legless && !humanoid && c.duration > 6 && c.role === 'other' && !c.note) c.note = 'take';
    else if (moves(c) && (legless || !rigged || single)) c.note = 'ambient';
  }

  const size = inst.size ?? new THREE.Vector3();
  const sideways = Math.abs(Math.abs(forward) - 90) < 1;
  const profile = {
    v: PROFILE_VERSION,
    height: round(Hm, 2),
    size: { h: round(size.y, 2), w: round(sideways ? size.z : size.x, 2), d: round(sideways ? size.x : size.z, 2) },
    rigged,
    humanoid,
    forward, // applied: degrees to turn the model so it faces +Z
    forward_guess: norm180(-facing.yaw), // the best guess, even when too unsure to apply
    forward_confidence: round(facing.confidence, 2),
    signals: [...signals].sort((a, b) => b.w - a.w).slice(0, 8).map((s) => ({ s: s.s, a: Math.round(s.yaw), w: round(s.w, 2) })),
    clips: clips.map(({ m, ...c }) => c),
    best: bestClips(clips),
    ...(globalThis.__profileDebug ? { debug: clips.map(debugOf) } : null),
    library: null, // roles the shared animation library fills (set by standardize)
    ...meshStats(root),
    ms: Math.round(performance.now() - started),
  };
  profile.issues = issuesOf(profile);
  // findClip() (assets.js) and libraryClips() (anims.js) go by these instead of by names.
  for (const clip of inst.clips ?? []) {
    const c = clips.find((x) => x.name === clip.name);
    if (c) setClipRole(clip, c.role, profile.best[c.role] === c.name);
  }
  return profile;
}

/**
 * The measured role of each of an instance's own clips: { name: 'idle' | 'walk' | 'run' |
 * 'other' }. Measures the instance if its clips were not measured yet (same conditions as
 * standardize(): before anything plays, before inst.root gets a parent).
 */
export async function clipRoles(inst) {
  const own = (inst.clips ?? []).filter((c) => !c.userData?.library && !c.userData?.aliasOf);
  if (own.some((c) => !clipRole(c))) await measureProfile(inst);
  return Object.fromEntries(own.map((c) => [c.name, clipRole(c)?.role ?? 'other']));
}

/** The measurements behind a clip's role, as text (tests: set globalThis.__profileDebug). */
function debugOf(c) {
  const st = c.m.stride ?? {};
  const f = (v, n = 2) => (typeof v === 'number' ? +v.toFixed(n) : v ?? null);
  return `${c.name}: ${c.role}${c.note ? '/' + c.note : ''} loop=${c.loop} motion=${f(c.m.motion, 3)} peak=${f(c.m.peak, 3)} posture=${f(c.m.posture)} turn=${f(c.m.turn, 0)} tilt=${f(c.m.tilt, 0)} bob=${f(c.m.bob, 3)} feetRange=${f(c.m.feetRange)} | legs=${st.legs} n=${st.intervals} agree=${f(st.agree)} duty=${f(st.duty)} stride=${f(st.stride, 3)} ground=${f(st.ground, 3)} share=${f(st.share)} v=${f(st.native != null ? st.native * (st.scale ?? 1) : null)} elong=${f(st.elongation, 1)} ${st.reason ?? ''}`;
}

/** Bones in the model's current (rest) pose, in meters in the frame of root's parent. */
function restPose(root, target) {
  const toFrame = root.matrix.clone().multiply(root.matrixWorld.clone().invert());
  const bones = [];
  const v = new THREE.Vector3();
  target.traverse((o) => {
    if (o.isBone) bones.push({ o, p: v.setFromMatrixPosition(o.matrixWorld).applyMatrix4(toFrame).clone() });
  });
  const top = bones.length ? Math.max(...bones.map((b) => b.p.y)) : 0;
  const bottom = bones.length ? Math.min(...bones.map((b) => b.p.y)) : 0;
  return { bones, top, bottom, toFrame };
}

/** One clip: its stride, root motion and how much and how it moves. */
function analyzeClip(inst, clip, Hm, rest, sampler, nodeCount) {
  const out = { name: clip.name, role: 'other', speed: null, duration: round(clip.duration, 2), loop: false, m: {} };
  if (!inst.mixer || !(clip.duration > 0.05)) return { ...out, note: 'pose' };
  // About 45 samples a second, 36 to 64 (a running foot touches down for a few hundredths of a
  // second), fewer on very large skeletons (cost ~ nodes x samples).
  const perTime = Math.min(64, Math.max(36, Math.round(clip.duration * 45)));
  const samples = Math.max(16, Math.min(perTime, Math.floor(20000 / Math.max(1, nodeCount))));
  const s = sampleClip(inst.root, inst.mixer, clip, { samples, sampler });
  const st = analyzeStride(s);
  const k = s.scale; // model units -> meters
  const { nodes, px, py, pz, N } = s;
  const bones = nodes.map((o, j) => j).filter((j) => nodes[j].isBone);
  const drift = st.drift ?? rootDrift(s);
  const hx = (j, i) => px[j][i] - (drift.x * i) / N;
  const hz = (j, i) => pz[j][i] - (drift.z * i) / N;
  // The body: bones under the feet's common ancestor (else the hips, else the top bone), as
  // seen from that bone. Rig helpers outside it (IK targets planted in the world) and the
  // clip's root motion do not count as the body moving.
  const f = footBones(s);
  const refNode = (f.feet ? commonAncestor(f.feet.map((j) => nodes[j])) : null) ?? nodes.find((o) => o.isBone && /(hips?|pelvis)$/i.test(o.name.replace(/_\d+$/, ''))) ?? nodes[bones[0]] ?? null;
  const ref = refNode ? nodes.indexOf(refNode) : -1;
  let parts = ref >= 0 ? bones.filter((j) => isAncestor(refNode, nodes[j])) : bones;
  if (parts.length < 3) parts = bones.length ? bones : nodes.map((o, j) => j);
  const rx = (j, i) => px[j][i] - (ref >= 0 ? px[ref][i] : 0);
  const ry = (j, i) => py[j][i] - (ref >= 0 ? py[ref][i] : 0);
  const rz = (j, i) => pz[j][i] - (ref >= 0 ? pz[ref][i] : 0);

  // How much the body moves: per bone, the RMS distance from its average spot.
  const rms = parts.map((j) => {
    let mx = 0, my = 0, mz = 0;
    for (let i = 0; i < N; i++) (mx += rx(j, i)), (my += ry(j, i)), (mz += rz(j, i));
    (mx /= N), (my /= N), (mz /= N);
    let d = 0;
    for (let i = 0; i < N; i++) d += (rx(j, i) - mx) ** 2 + (ry(j, i) - my) ** 2 + (rz(j, i) - mz) ** 2;
    return Math.sqrt(d / N);
  });
  const motion = (quantile(rms, 0.75) * k) / Hm;
  const peak = (Math.max(0, ...rms) * k) / Hm; // the busiest bone (an arm that strikes, casts or waves)
  // Seamless loop: the last pose is (nearly) the first, give or take one sample's motion
  // (exporters often end a cycle one frame before it wraps).
  let gap = 0, step = 0;
  for (const j of parts) {
    gap += (rx(j, N) - rx(j, 0)) ** 2 + (ry(j, N) - ry(j, 0)) ** 2 + (rz(j, N) - rz(j, 0)) ** 2;
    for (let i = 0; i < N; i++) step += (rx(j, i + 1) - rx(j, i)) ** 2 + (ry(j, i + 1) - ry(j, i)) ** 2 + (rz(j, i + 1) - rz(j, i)) ** 2;
  }
  gap = Math.sqrt(gap / parts.length);
  step = Math.sqrt(step / (parts.length * N));
  // (The allowance is one and a half steps at 30 samples a second, whatever the sampling.)
  const loop = (gap * k) / Hm < 0.03 + (1.5 * Math.max(1, N / Math.max(24, clip.duration * 30)) * step * k) / Hm;
  // Turning on the spot: best-fit yaw of the body between the first and the last frame.
  let cx0 = 0, cz0 = 0, cx1 = 0, cz1 = 0;
  for (const j of parts) (cx0 += rx(j, 0)), (cz0 += rz(j, 0)), (cx1 += rx(j, N)), (cz1 += rz(j, N));
  (cx0 /= parts.length), (cz0 /= parts.length), (cx1 /= parts.length), (cz1 /= parts.length);
  let cross = 0, dot = 0;
  for (const j of parts) {
    const ax = rx(j, 0) - cx0, az = rz(j, 0) - cz0, bx = rx(j, N) - cx1, bz = rz(j, N) - cz1;
    (cross += ax * bz - az * bx), (dot += ax * bx + az * bz);
  }
  const turn = Math.abs(Math.atan2(cross, dot) * (180 / Math.PI));
  // Upright: the top of the skeleton compared with the rest pose (sitting and lying are low).
  let top = 0;
  for (let i = 0; i < N; i++) top += Math.max(...parts.map((j) => py[j][i]));
  const posture = rest.top > rest.bottom ? ((top / N) * k - rest.bottom) / (rest.top - rest.bottom) : 1;
  // Feet staying put.
  let feetRange = null;
  if (f.feet) {
    feetRange = 0;
    for (const j of f.feet) {
      let lo = Infinity, hi = -Infinity, lz = Infinity, hz2 = -Infinity;
      for (let i = 0; i <= N; i++) (lo = Math.min(lo, hx(j, i))), (hi = Math.max(hi, hx(j, i))), (lz = Math.min(lz, hz(j, i))), (hz2 = Math.max(hz2, hz(j, i)));
      feetRange = Math.max(feetRange, (Math.hypot(hi - lo, hz2 - lz) * k) / Hm);
    }
  }
  const driftM = Math.hypot(drift.x, drift.z) * k;

  // Torso: the direction from the body's middle to its top bone; how far it swings away from
  // its average (a walking body keeps its attitude, a tumbling or dancing one does not).
  // Bob: how much the middle of the body rises and falls.
  let topJ = parts[0], topY = -Infinity;
  for (const j of parts) {
    let y = 0;
    for (let i = 0; i < N; i++) y += py[j][i];
    if (y > topY) (topY = y), (topJ = j);
  }
  const mid = (i) => {
    let x = 0, y = 0, z = 0;
    for (const j of parts) (x += px[j][i]), (y += py[j][i]), (z += pz[j][i]);
    return [x / parts.length, y / parts.length, z / parts.length];
  };
  const axis = [];
  let ax = 0, ay = 0, az = 0, midLo = Infinity, midHi = -Infinity;
  for (let i = 0; i <= N; i++) {
    const c = mid(i);
    const d = [px[topJ][i] - c[0], py[topJ][i] - c[1], pz[topJ][i] - c[2]];
    const len = Math.hypot(...d) || 1;
    axis.push(d.map((v) => v / len));
    (ax += d[0] / len), (ay += d[1] / len), (az += d[2] / len);
    (midLo = Math.min(midLo, c[1])), (midHi = Math.max(midHi, c[1]));
  }
  const al = Math.hypot(ax, ay, az) || 1;
  let tilt = 0;
  for (const d of axis) tilt = Math.max(tilt, Math.acos(Math.min(1, Math.max(-1, (d[0] * ax + d[1] * ay + d[2] * az) / al))) * (180 / Math.PI));
  const bob = ((midHi - midLo) * k) / Hm;

  const m = { motion, peak, posture, turn, tilt, bob, feetRange, drift: { x: drift.x, z: drift.z }, driftM, feet: !!f.feet, stride: st };
  out.loop = loop;
  out.m = m;
  const name = shortName(clip.name);

  // Locomotion: measurable stance on two or more legs, consistent, on the ground, plausible speed.
  // (Gallops touch down briefly: a low duty factor is fine.)
  const speed = st.native != null ? st.native * k : null;
  const perHeight = (speed ?? 0) / Hm;
  // A slow walk needs a clear, consistent stride; a name that says it is an action (attack,
  // death) needs a longer one.
  const action = NAME_ONESHOT.test(name);
  const strideOk = (st.stride ?? 0) >= (action ? 0.25 : 0.15) || ((st.stride ?? 0) >= 0.08 && st.agree >= 0.9);
  // A gait, not just feet that slide: the body keeps its attitude (a breakdance or a
  // somersault tumbles) and stays at about one height, and both feet take their turn (on two
  // legs; with more, some rigs' extra "feet" never touch down).
  const steady = tilt <= GAIT_TILT && bob <= GAIT_BOB && (st.legs !== 2 || st.duty < 0.3 || st.share >= 0.1);
  // The planted feet agree on the way the body travels. A slow shuffle (a zombie's walk) hardly
  // lifts its feet, so some of its swing counts as ground contact: it passes with less
  // agreement when everything else says it is a calm, looping, two-sided gait.
  const shuffle = st.agree >= 0.55 && loop && !action && tilt <= 15 && bob <= 0.1 && st.share >= 0.6 && (st.stride ?? 0) >= 0.15;
  const loco = speed != null && st.legs >= 2 && st.intervals >= 4 && (st.agree >= 0.65 || shuffle) && st.duty >= 0.05 && strideOk && st.ground <= 0.2 && perHeight >= 0.1 && perHeight <= 12;
  if (loco && (steady || turn > 25)) {
    out.speed = round(speed, 2);
    m.dir = st.forward;
    if (turn > 25) out.note = 'turn';
    else out.role = 'loco';
    return out;
  }
  // Idle: feet put, little motion, upright, not travelling. Names shift the bar a little.
  const bar = action || isTransitionName(name) ? 0.015 : NAME_IDLE.test(name) ? 0.08 : 0.035; // ("StandUp" is no standing)
  const feetPut = feetRange == null || feetRange <= 0.08;
  if (posture < 0.75) out.note = 'low';
  else if (turn > 25) out.note = 'turn';
  // (Standing still cannot tell an idle from a held block, an aim, a sitting pose or a hand
  // that casts a spell: there the name decides.)
  else if (feetPut && driftM / Hm <= 0.1 && motion <= bar && !action && clip.duration >= 0.25) out.role = 'idle';
  return out;
}

/** Walk or run for each locomotion clip: by measured speed, then relative speeds and names. */
function assignGaits(clips) {
  const loco = clips.filter((c) => c.role === 'loco');
  for (const c of loco) {
    const n = shortName(c.name);
    c.role = c.speed < WALK_MAX ? 'walk' : 'run';
    // A name that says so tips speeds near the line.
    if (c.role === 'walk' && c.speed >= 1.8 && NAME_RUN.test(n) && !NAME_WALK.test(n)) c.role = 'run';
    if (c.role === 'run' && c.speed <= 3.6 && NAME_WALK.test(n) && !NAME_RUN.test(n)) c.role = 'walk';
  }
  // A short-legged character's run can be slower than a walk usually is: a clip named run that
  // is clearly faster than the model's walk is its run.
  for (const c of loco) {
    const n = shortName(c.name);
    if (c.role === 'walk' && NAME_RUN.test(n) && !NAME_WALK.test(n) && loco.some((o) => o.role === 'walk' && NAME_WALK.test(shortName(o.name)) && o.speed <= 0.6 * c.speed)) c.role = 'run';
  }
  // Several clips for a gait: one whose name says it is something else (a jump on the spot,
  // a death) is not used as that gait.
  for (const role of ['walk', 'run']) {
    const list = loco.filter((c) => c.role === role);
    if (list.some((c) => !NAME_ONESHOT.test(shortName(c.name)))) for (const c of list) if (NAME_ONESHOT.test(shortName(c.name))) (c.role = 'other'), (c.note = 'oneshot');
  }
  // Side steps and turns (by name) when straight clips of that gait exist.
  for (const role of ['walk', 'run']) {
    const list = loco.filter((c) => c.role === role);
    if (list.some((c) => !sideName(shortName(c.name)))) for (const c of list) if (sideName(shortName(c.name))) (c.role = 'other'), (c.note = 'strafe');
  }
  // Only walks, but clearly two gaits (e.g. a small dog's walk and run): the faster ones run.
  const straight = loco.filter((c) => (c.role === 'walk' || c.role === 'run') && !sideName(shortName(c.name)));
  if (straight.length >= 2 && straight.every((c) => c.role === 'walk')) {
    const lo = Math.min(...straight.map((c) => c.speed)), hi = Math.max(...straight.map((c) => c.speed));
    const split = Math.sqrt(lo * hi);
    if (hi / lo >= 1.7) for (const c of straight) if (c.speed >= split && !NAME_WALK.test(shortName(c.name))) c.role = 'run';
  }
}

/** The clip to use for each role when there is a choice (names help only to break ties). */
function bestClips(clips) {
  const pick = (role, score) => {
    const list = clips.filter((c) => (role === 'ambient' ? c.note === 'ambient' : c.role === role));
    if (!list.length) return null;
    return list.reduce((a, b) => (score(b) < score(a) ? b : a)).name;
  };
  // Plain names first; of a root-motion and an in-place version, the in-place one.
  const side = (c) => (sideName(shortName(c.name)) || isTransitionName(shortName(c.name)) ? 1 : 0) + shortName(c.name).length * 0.02 + (/in ?place/.test(nameWords(c.name)) ? -0.4 : 0);
  // The upright, steady one first: a crouched, sneaking or wobbling variant only when there is no other.
  const sane = (c) => 4 * Math.max(0, 0.85 - (c.m.posture ?? 1)) + Math.max(0, (c.m.tilt ?? 0) - 12) / 30 + 4 * Math.max(0, (c.m.stride?.ground ?? 0) - 0.08);
  return {
    idle: pick('idle', (c) => (NAME_IDLE.test(shortName(c.name)) ? 0 : 1) + (NAME_ONESHOT.test(shortName(c.name)) || isTransitionName(shortName(c.name)) ? 2 : 0) + (c.loop ? 0 : 0.5) + 20 * (c.m.motion ?? 0) + (/^idle$/i.test(shortName(c.name)) ? -0.5 : 0) + Math.min(2, 4 * Math.max(0, Math.abs((c.m.posture ?? 1) - 1) - 0.25))), // (standing as in the rest pose: a bear on four legs, not on its hind legs)
    walk: pick('walk', (c) => side(c) + (c.loop ? 0 : 2) + (NAME_WALK.test(shortName(c.name)) ? 0 : 0.5) + Math.abs(Math.log((c.speed || 1) / 1.4)) * 0.3 + sane(c)),
    run: pick('run', (c) => side(c) + (c.loop ? 0 : 2) + (NAME_RUN.test(shortName(c.name)) ? 0 : 0.5) + Math.abs(Math.log((c.speed || 1) / 5)) * 0.3 + sane(c)),
    ambient: pick('ambient', (c) => (/swim|fly|flap|glide|idle|loop/i.test(shortName(c.name)) ? 0 : 1)),
  };
}

// ---- facing ------------------------------------------------------------------------------

/** Signals for the model's front: [{ s, yaw (degrees, model's front vs +Z), w }]. */
function facingSignals(clips, rig, rest, root, humanoid, Hm) {
  const out = [];
  // Stance: every locomotion clip votes; together they weigh at most 1.
  const stance = [];
  for (const c of clips) {
    if (c.role !== 'loco' || !c.m.dir) continue;
    const st = c.m.stride;
    const q = clamp01((st.agree - 0.5) / 0.4) * Math.min(1, Math.max(0.3, st.intervals / 10)) * Math.min(1, Math.max(0.3, (st.elongation ?? 1) / 4));
    const n = shortName(c.name);
    stance.push({ s: 'stance', yaw: yawOf(c.m.dir), w: q * (sideName(n) ? 0.25 : 1) * (NAME_ONESHOT.test(n) ? 0.2 : 1) * (c.loop ? 1 : 0.3) });
  }
  out.push(...capped(stance, 1));
  // Root motion of the raw clips (the body drifts the way it faces); one-shot reactions
  // (deaths, hits) and side steps hardly count.
  const roots = [];
  for (const c of clips) {
    if (!c.m.drift || c.note === 'turn' || c.m.turn > 25) continue;
    const rel = c.m.driftM / Hm;
    if (rel < 0.15 || c.m.driftM / Math.max(0.05, c.duration) < 0.1) continue;
    const n = shortName(c.name);
    const w = (c.role === 'loco' ? 0.8 : 0.25) * (sideName(n) || NAME_ONESHOT.test(n) ? 0.15 : 1);
    roots.push({ s: 'root', yaw: yawOf(c.m.drift), w });
  }
  out.push(...capped(roots, 0.8));
  // Humanoid rig: left and right limbs.
  if (humanoid && rig.forward) out.push({ s: 'rig', yaw: yawOf(rig.forward), w: 0.7 });
  // Head vs tail / hips (animals: the head sits well in front of the hips).
  if (!humanoid && rest.bones.length) {
    const named = (re) => rest.bones.filter((b) => re.test(b.o.name.replace(/_\d+$/, '')) && !/end|top|nub|tip|ik|ctrl|target|pole/i.test(b.o.name)).sort((a, b) => depth(a.o) - depth(b.o))[0];
    const head = named(/head/i);
    const back = named(/tail/i) ?? named(/(hips?|pelvis)$/i);
    const H = rest.top - rest.bottom;
    if (head && back && H > 0) {
      const d = { x: head.p.x - back.p.x, z: head.p.z - back.p.z };
      const len = Math.hypot(d.x, d.z);
      if (len >= 0.2 * H) out.push({ s: 'head', yaw: yawOf(d), w: 0.6 * Math.min(1, len / (0.5 * H)) });
    }
  }
  // Mesh shape: long axis, the head end being the higher one (four-legged animals).
  if (!humanoid && rest.bones.length) {
    const sh = shapeAxis(root, rest.toFrame);
    if (sh) out.push({ s: 'shape', yaw: yawOf(sh.dir), w: 0.35 * sh.q });
  }
  return out;
}

/** Scales a list of votes so they weigh at most `max` together. */
function capped(list, max) {
  const total = list.reduce((n, v) => n + v.w, 0);
  if (total <= max) return list;
  return list.map((v) => ({ ...v, w: (v.w * max) / total }));
}

/**
 * The winning 90° sector: { yaw (degrees the model's front is turned from +Z), confidence }.
 * Votes in the winning sector are averaged; the result snaps to the axis if it is within 20°.
 */
const PRECISE = new Set(['stance', 'root', 'rig']);
function decideFacing(signals) {
  const total = signals.reduce((n, s) => n + s.w, 0);
  if (!(total > 0)) return { yaw: 0, confidence: 0 };
  const sectors = new Map();
  for (const s of signals) {
    const k = ((Math.round(s.yaw / 90) % 4) + 4) % 4;
    sectors.set(k, (sectors.get(k) ?? 0) + s.w);
  }
  const [k, w] = [...sectors].sort((a, b) => b[1] - a[1])[0];
  const center = k * 90;
  // Off-axis only when the precise signals (feet, root motion, rig) say so; head and shape
  // only pick the sector.
  let sx = 0, sz = 0, wp = 0;
  for (const s of signals) {
    if (((Math.round(s.yaw / 90) % 4) + 4) % 4 !== k || !PRECISE.has(s.s)) continue;
    sx += Math.sin((s.yaw * Math.PI) / 180) * s.w;
    sz += Math.cos((s.yaw * Math.PI) / 180) * s.w;
    wp += s.w;
  }
  const mean = (Math.atan2(sx, sz) * 180) / Math.PI;
  const yaw = wp < 0.3 || Math.abs(norm180(mean - center)) <= 20 ? center : Math.round(mean / 5) * 5;
  const confidence = Math.min(1, w / 1.2) * (w / total);
  return { yaw: norm180(yaw), confidence };
}

/** Long horizontal axis of the mesh and which end is the head (higher): { dir, q } or null. */
function shapeAxis(root, toFrame) {
  const pts = [];
  const v = new THREE.Vector3();
  const meshes = [];
  root.traverse((o) => o.isMesh && o.geometry?.attributes?.position && meshes.push(o));
  const total = meshes.reduce((n, o) => n + o.geometry.attributes.position.count, 0);
  const step = Math.max(1, Math.ceil(total / 3000));
  for (const o of meshes) {
    const count = o.geometry.attributes.position.count;
    for (let i = 0; i < count; i += step) {
      o.getVertexPosition(i, v);
      v.applyMatrix4(o.matrixWorld).applyMatrix4(toFrame);
      pts.push([v.x, v.y, v.z]);
    }
  }
  if (pts.length < 50) return null;
  let mx = 0, mz = 0;
  for (const p of pts) (mx += p[0]), (mz += p[2]);
  (mx /= pts.length), (mz /= pts.length);
  let sxx = 0, sxz = 0, szz = 0;
  for (const p of pts) {
    const a = p[0] - mx, c = p[2] - mz;
    (sxx += a * a), (sxz += a * c), (szz += c * c);
  }
  const ang = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  const ax = Math.cos(ang), az = Math.sin(ang);
  const tr = sxx + szz, det = sxx * szz - sxz * sxz;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const elong = (tr / 2 + disc) / Math.max(1e-12, tr / 2 - disc);
  if (elong < 2) return null;
  const proj = pts.map((p) => [(p[0] - mx) * ax + (p[2] - mz) * az, p[1]]);
  const sorted = proj.map((p) => p[0]).sort((a, b) => a - b);
  const lo = sorted[Math.floor(sorted.length * 0.2)], hi = sorted[Math.floor(sorted.length * 0.8)];
  const ys = proj.map((p) => p[1]);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const endTop = (test) => Math.max(...proj.filter((p) => test(p[0])).map((p) => p[1]));
  const a = endTop((x) => x >= hi), b = endTop((x) => x <= lo);
  const diff = (a - b) / Math.max(1e-6, maxY - minY);
  if (Math.abs(diff) < 0.08) return null;
  const sgn = Math.sign(diff);
  return { dir: { x: ax * sgn, z: az * sgn }, q: Math.min(1, (elong - 1.5) / 2) * Math.min(1, Math.abs(diff) / 0.25) };
}

// ---- mesh and texture weight -----------------------------------------------------------------

const TEX_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'specularMap', 'bumpMap'];
function meshStats(root) {
  let tris = 0;
  const images = new Set();
  let shrunk = 0, maxPx = 0, bytes = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    tris += Math.round((g.index ? g.index.count : g.attributes.position?.count ?? 0) / 3);
    for (const mat of [o.material].flat()) {
      for (const slot of TEX_SLOTS) {
        const img = mat?.[slot]?.image;
        if (!img || images.has(img)) continue;
        images.add(img);
        const w = img.width ?? 0, h = img.height ?? 0;
        maxPx = Math.max(maxPx, w, h);
        bytes += w * h * 4 * 1.33;
        // assets.js redraws textures over its limit on a canvas: those came bigger.
        if (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) shrunk++;
      }
    }
  });
  return { tris, textures: { count: images.size, max_px: maxPx, shrunk, mb: Math.round(bytes / 1e6) } };
}

// ---- issues ---------------------------------------------------------------------------------

/** Short, fixed phrases (the server accepts only these). */
function issuesOf(p) {
  const out = [];
  const has = (role) => p.clips.some((c) => c.role === role);
  const lib = p.library ?? [];
  if (!p.rigged) out.push('no skeleton');
  else if (!p.clips.length) out.push('no clips');
  const idle = has('idle') || lib.includes('idle');
  const walk = has('walk') || lib.includes('walk');
  const run = has('run') || lib.includes('run');
  if (p.clips.length || lib.length) {
    if (!walk && !run) {
      if (p.rigged && !p.clips.some((c) => c.note === 'ambient')) out.push('no walk or run');
    } else if (!idle) out.push(run && !walk ? 'only a run cycle' : !run && p.clips.filter((c) => c.role === 'walk').length === 1 && !lib.length ? 'only a walk cycle' : 'no idle');
  }
  if (p.clips.length === 1 && p.clips[0].note === 'take') out.push('one long take');
  if (p.forward) out.push(Math.abs(p.forward) === 180 ? 'faces backwards (fixed)' : Math.abs(p.forward) === 90 ? 'faces sideways (fixed)' : 'faces askew (fixed)');
  else if (p.forward_guess && p.forward_confidence >= 0.25) out.push('facing unsure');
  if (p.textures?.shrunk || p.textures?.mb > 150) out.push('huge texture');
  if (p.tris > HEAVY_TRIANGLES) out.push(`heavy mesh (${Math.round(p.tris / 1000)}k triangles)`);
  return out;
}

// ---- small helpers --------------------------------------------------------------------------

const yawOf = (d) => (Math.atan2(d.x, d.z) * 180) / Math.PI; // 0 = +Z, 90 = +X
const norm180 = (a) => {
  let x = ((a % 360) + 360) % 360;
  if (x > 180) x -= 360;
  return Object.is(x, -0) ? 0 : x;
};
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const round = (x, n) => (Number.isFinite(x) ? Math.round(x * 10 ** n) / 10 ** n : null);
function quantile(list, q) {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
function isAncestor(a, o) {
  for (; o; o = o.parent) if (o === a) return true;
  return false;
}
function commonAncestor(objs) {
  for (let c = objs[0]; c; c = c.parent) if (objs.every((o) => isAncestor(c, o))) return c;
  return null;
}
function depth(o) {
  let d = 0;
  for (let p = o.parent; p; p = p.parent) d++;
  return d;
}
