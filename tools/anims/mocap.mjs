// Motion capture (BVH) to motions (public/js/anim-core.js): shared by the importer
// (tools/anims/import.mjs) and the server's motion generation (server/anim-generated.js),
// so a generated clip goes through the same steps as a CMU take.

import fs from 'node:fs';
import * as THREE from 'three';
import { describeRig, sampleWorld, toMotion, removeDrift, markPlants, FPS } from '../../public/js/anim-core.js';
import { kindOf } from '../../server/anims.js';
import { sliceMotion, dropParts, trimRest, faceForward, findGround, travelOf, stayInPlace, looksLooping, findCycle, closeLoop, poseDistance, smoothMotion, centreMotion } from './cleanup.mjs';

/**
 * A BVH (file path or its text) as { root, clip } with three's BVHLoader.
 * absolute: the position channels hold the joint's whole position, not an addition to its
 * OFFSET (Kimodo / BONES-SEED files: "Hips" has OFFSET 0 100 0 and Yposition about 100), which
 * three's loader would otherwise add up to twice the height.
 */
export async function loadBvh(fileOrText, { absolute = false } = {}) {
  const { BVHLoader } = await import('three/addons/loaders/BVHLoader.js');
  const text = /^\s*HIERARCHY/.test(fileOrText) ? fileOrText : fs.readFileSync(fileOrText, 'utf8');
  const { skeleton, clip } = new BVHLoader().parse(text);
  if (absolute) {
    const moving = new Set([...text.slice(0, text.indexOf('MOTION')).matchAll(/(?:ROOT|JOINT)\s+(\S+)\s*\{\s*OFFSET[^\n]*\n\s*CHANNELS\s+6/g)].map((m) => m[1]));
    for (const track of clip.tracks) {
      const name = track.name.replace(/\.position$/, '');
      const bone = name !== track.name && moving.has(name) && skeleton.bones.find((b) => b.name === name);
      if (!bone) continue;
      const o = bone.position; // the OFFSET (the loader's rest pose)
      for (let i = 0; i < track.values.length; i += 3) (track.values[i] -= o.x), (track.values[i + 1] -= o.y), (track.values[i + 2] -= o.z);
    }
  }
  const root = new THREE.Group();
  root.add(skeleton.bones[0]);
  root.updateMatrixWorld(true);
  return { root, clip };
}

/**
 * A mocap take, cleaned up: bone map -> sampled at 30 fps -> rest-pose frames trimmed off both
 * ends -> turned to face forward over the origin -> ground level found from the ankles -> travel
 * removed (or kept) -> loop detected and its seam blended -> planted feet marked. Walks and runs
 * also get a one-stride "_loop" variant that stays in place. Returns its variants:
 * [{ suffix, motion, kind, travel?, note? }].
 * meta: a library.json (fingers, tpose_first_frame, travel); about: what the take shows.
 */
export function fromMocap(root, rig, clip, meta, about) {
  let m = toMotion(sampleWorld(root, rig, clip, FPS), rig, { anchor: new THREE.Vector3(), loop: false });
  if (meta.fingers === false) dropParts(m, /^(thumb|index|middle|ring|pinky)[LR]\d$/);
  m = trimRest(m, { first: meta.tpose_first_frame ? 1 : 0 });
  if (m.times.length < 10) return [];
  faceForward(m);
  findGround(m);
  const kind = kindOf(about);
  const out = [];
  if (kind === 'locomotion') {
    const cyc = findCycle(m);
    if (cyc) {
      const c = closeLoop(removeDrift(sliceMotion(m, cyc.a, cyc.b)), 0.2);
      c.feet.plant = null;
      out.push({ suffix: '_loop', motion: c, kind, note: 'one cycle, in place' });
    }
  }
  const mode = meta.travel ?? 'auto';
  const travel = travelOf(m);
  if (mode === 'remove' || (mode === 'auto' && travel.far > 1.3)) stayInPlace(m);
  if (looksLooping(m)) closeLoop(removeDrift(m));
  markPlants(m);
  out.unshift({ suffix: '', motion: m, kind, travel: +travel.far.toFixed(2) });
  return out;
}

/**
 * A generated take (a whole clip of one motion, no rest pose at its ends) as one motion, and
 * what was done to it. loop: true makes it repeat: the best repeating stretch of at least
 * `minLoop` seconds when the motion has one (a dance), else the whole take with its end eased
 * into its start. travel: as in library.json ("auto" takes out travel beyond 1.3 leg lengths).
 * Returns { motion, report }.
 */
export function fromGenerated(root, rig, clip, { loop = false, travel = 'auto', minLoop = 1.2 } = {}) {
  const m = toMotion(sampleWorld(root, rig, clip, FPS), rig, { anchor: new THREE.Vector3(), loop: false });
  const report = { frames: m.times.length, seconds: +m.duration.toFixed(2) };
  faceForward(m);
  report.ground = +findGround(m).toFixed(3);
  const t = travelOf(m);
  report.travel = +t.far.toFixed(2);
  if (travel === 'remove' || (travel === 'auto' && t.far > 1.3)) {
    stayInPlace(m);
    report.travel_removed = true;
  }
  let out = m;
  if (loop) {
    const n = m.times.length;
    const cyc = n / FPS >= 2 * minLoop ? findCycle(m, { min: minLoop, max: Math.max(minLoop + 0.5, m.duration - 0.2), degrees: 14 }) : null;
    // a cycle that keeps most of the clip is worth more than a perfect but tiny one
    if (cyc && (cyc.b - cyc.a) / FPS >= Math.min(2.5, 0.4 * m.duration)) {
      out = closeLoop(removeDrift(sliceMotion(m, cyc.a, cyc.b)), 0.25);
      report.loop = { from: +(cyc.a / FPS).toFixed(2), to: +(cyc.b / FPS).toFixed(2), seam_degrees: +cyc.cost.toFixed(1) };
    } else {
      report.loop = { from: 0, to: +m.duration.toFixed(2), seam_degrees: +poseDistance(m, 0, n - 1).toFixed(1), blended: true };
      out = closeLoop(removeDrift(m), Math.min(0.6, m.duration / 4));
    }
  } else out.loop = false;
  markPlants(out);
  const plant = out.feet.plant;
  let planted = 0;
  for (const p of plant) if (p) planted++;
  report.planted = +(planted / plant.length).toFixed(2);
  report.duration = +out.duration.toFixed(2);
  return { motion: out, report };
}

/**
 * A take captured from a video (tools/motion/video.mjs: GEM-X on the SOMA skeleton, already
 * turned so that the camera is in front of the character), cleaned up: jitter smoothed out
 * (`smooth`: frames of the Savitzky-Golay window, 0 for none), centred over the origin, ground
 * found, travel taken out as in library.json ("auto": beyond 1.3 leg lengths), planted feet marked.
 * loop: the whole take repeats, its end eased into its start. Also its best repeating stretch
 * (a dance phrase) of `phrase` [min, max] seconds, when one repeats within `degrees`; or the
 * stretch `sectionAt` [from, to] (seconds of the take), with the best one's place and seam in
 * its report for comparison.
 * Returns { motion, report, section: { motion, report } | null }.
 */
export function fromVideo(root, rig, clip, { loop = true, travel = 'auto', smooth = 7, phrase = [3, 16], degrees = 12, sectionAt = null } = {}) {
  const m = toMotion(sampleWorld(root, rig, clip, FPS), rig, { anchor: new THREE.Vector3(), loop: false });
  const report = { frames: m.times.length, seconds: +m.duration.toFixed(2) };
  if (smooth) {
    smoothMotion(m, { window: smooth });
    report.smoothed = smooth;
  }
  centreMotion(m);
  report.ground = +findGround(m).toFixed(3);
  const t = travelOf(m);
  report.travel = +t.far.toFixed(2);
  if (travel === 'remove' || (travel === 'auto' && t.far > 1.3)) {
    stayInPlace(m);
    report.travel_removed = true;
  }
  const planted = (mo) => {
    markPlants(mo);
    let c = 0;
    for (const p of mo.feet.plant) if (p) c++;
    return +(c / mo.feet.plant.length).toFixed(2);
  };

  // The best repeating stretch: the longest that closes within `degrees`, from shorter and
  // longer windows (a 4-count step, an 8-count phrase, a whole sequence).
  let section = null;
  if (phrase && m.duration >= 2 * phrase[0]) {
    const bands = [];
    for (let lo = phrase[0]; lo < phrase[1]; lo *= 1.6) bands.push([lo, Math.min(phrase[1], lo * 1.6)]);
    const found = bands.map(([min, max]) => findCycle(m, { min, max, degrees })).filter(Boolean);
    let best = found.sort((a, b) => b.b - b.a - (a.b - a.a))[0];
    let searched = null;
    if (sectionAt) {
      const n = m.times.length;
      const a = Math.max(0, Math.min(n - 2, Math.round(sectionAt[0] * FPS))), b = Math.max(a + 1, Math.min(n - 1, Math.round(sectionAt[1] * FPS)));
      if (best) searched = { from: +(best.a / FPS).toFixed(2), to: +(best.b / FPS).toFixed(2), seam_degrees: +best.cost.toFixed(1) };
      best = { a, b, cost: (poseDistance(m, a, b) + poseDistance(m, Math.min(a + 3, n - 1), Math.min(b + 3, n - 1))) / 2 };
    }
    if (best) {
      const s = closeLoop(removeDrift(sliceMotion(m, best.a, best.b)), 0.25);
      const r = { from: +(best.a / FPS).toFixed(2), to: +(best.b / FPS).toFixed(2), seam_degrees: +best.cost.toFixed(1), duration: +s.duration.toFixed(2) };
      if (sectionAt) r.chosen = true;
      if (searched) r.best_found = searched;
      r.planted = planted(s);
      section = { motion: s, report: r };
    }
  }

  let out = m;
  if (loop) {
    report.loop = { seam_degrees: +poseDistance(m, 0, m.times.length - 1).toFixed(1), blended: true };
    out = closeLoop(removeDrift(sliceMotion(m, 0, m.times.length - 1)), Math.min(0.8, m.duration / 4));
  } else out.loop = false;
  report.planted = planted(out);
  report.duration = +out.duration.toFixed(2);
  return { motion: out, report, section };
}
