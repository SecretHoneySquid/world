// Player characters: the animated humanoid every walking player has (Character, also used by
// player.js for the local player), and the other players in the world (Avatars).
//
// A walking player (first or third person) shows as their chosen character, playing idle, walk,
// run or sit with the legs matched to the ground speed. A player in fly (build) mode shows as
// the floating figure with a visor. Poses arrive about 12 times a second and are smoothed.
// A player driving or riding (pose v: vehicle id, vs: seat) sits in that vehicle's seat: the
// character becomes a child of the vehicle (hooks.vehicles.seat), so it moves with it exactly.

import * as THREE from 'three';
import { instantiateModel, findClip, inPlace } from './assets.js';
import { libraryClips, registryClip } from './anims.js';
import { naturalSpeed, matchSpeed } from './stride.js';
import { hooks } from './interact-api.js';
import { instantiateCharacter } from './character.js';
import { PoseBlend, ClipOverlay } from './pose-layer.js';
import { resolvePose } from './posing.js';

/** The pose's character id of a player who made their own (a John / Jane spec, sent as `cs`). */
export const CUSTOM = 'mh';

/**
 * Characters players can pick: the animated walkers of server/curated.js POOLS.walker (keep
 * the two in step; the server only accepts these, see server/session.js).
 */
export const CHARACTERS = [
  { asset: 'sf:143a2b1ea5eb4385ae90a73657aca3bc', height: 1.8, name: 'Nathan' },
  { asset: 'sf:b6f6740f883b4749abac47af0045a9dd', height: 1.8, name: 'Business man' },
  { asset: 'sf:f4e1f9f3463141188281b2212d62a76d', height: 1.78, name: 'Casual man' },
  { asset: 'sf:f465652729944a66aed790cd88fa0b0f', height: 1.58, name: 'Kana' },
  { asset: 'sf:76b94edd6770459b8ae144ba11135775', height: 1.72, name: 'Man in white shirt' },
];
export const characterInfo = (asset) => CHARACTERS.find((c) => c.asset === asset) ?? null;

const KINDS = ['idle', 'walk', 'run', 'sit'];
const STATES = new Set(KINDS);
const MODES = new Set(['fly', 'first', 'third']);
const FADE = 0.25;

/**
 * One animated humanoid. `root` stands with its feet at its origin and faces +Z; the caller
 * places and turns it (root.rotation.y = heading). Until the model has loaded (or if it never
 * does) a simple capsule figure stands in.
 */
export class Character {
  constructor({ color = '#7fefff' } = {}) {
    this.root = new THREE.Group();
    this.fallback = fallbackFigure(color);
    this.root.add(this.fallback);
    this.asset = null;
    this.height = 1.75;
    this.model = null; // the loaded instance root (child of this.root)
    this.mixer = null;
    this.clips = {}; // state -> clip
    this.action = null;
    this.state = 'idle';
    this.headBone = null;
    this.token = 0;
    this.ready = Promise.resolve(false);
    this.parametric = null; // the character.js instance when the body is a John / Jane spec
    this.spec = null;
    // A held pose (posing.js, "Pose" in Customize my character): resolved, laid over the
    // animation (pose-layer.js); posePreview is the editor's work in progress (null: none).
    this.pose = null;
    this.posePreview = undefined;
    this.posed = new PoseBlend();
    this.overlay = new ClipOverlay(); // an upper-body emote (mask "upper": anim-proc.js, anim-edit.js)
  }

  /** Holds a pose (posing.js; a raw or resolved one) over the animation, or lets go (null). */
  setPose(pose) {
    this.pose = pose ? resolvePose(pose) : null;
  }

  /** The instance a pose is retargeted onto (the editor's handles read its bones), or null. */
  poseInst() {
    return this.model ? this.parametric ?? { root: this.model, mixer: this.mixer } : null;
  }

  /**
   * Shows a parametric character (character.js spec) instead of a library model. The same body
   * is re-shaped in place when only the spec changes. Resolves true once it shows.
   */
  loadSpec(spec) {
    const key = JSON.stringify(spec ?? {});
    if (key === this.specKey && this.asset === CUSTOM) return this.ready;
    this.asset = CUSTOM;
    this.specKey = key;
    this.spec = spec;
    if (this.parametric && this.model) {
      const inst = this.parametric;
      this.ready = inst.apply(spec, { local: true }).then(() => {
        if (this.parametric !== inst) return false;
        this.height = inst.size.y || this.height;
        if (this.layer !== undefined) this.setLayer(this.layer);
        return true;
      });
      return this.ready;
    }
    const token = ++this.token;
    this.ready = (async () => {
      const inst = await instantiateCharacter(spec);
      if (token !== this.token) {
        inst.dispose();
        return false;
      }
      this.#unload();
      this.parametric = inst;
      this.height = inst.size.y || 1.75;
      this.#setup(inst, inst.clips);
      if (this.specKey !== key) inst.apply(this.spec, { local: true }); // changed while it loaded
      if (this.faceWanted) inst.setExpression(this.faceWanted.name, { intensity: this.faceWanted.intensity, fade: 0 });
      return true;
    })().catch((err) => {
      console.warn('[character] could not build', err);
      return false;
    });
    return this.ready;
  }

  /** Loads a character model (resolves true once it shows). Loading another one cancels this. */
  load(asset, height = characterInfo(asset)?.height ?? 1.75) {
    if (asset === this.asset) return this.ready;
    const token = ++this.token;
    this.asset = asset;
    this.specKey = null;
    this.height = height;
    this.ready = (async () => {
      const inst = await instantiateModel(asset, { height, maxTexture: 1024, poseClip: 'walk' });
      // Library idle / run / sit (and the walk, if the model has none), measured in the rest
      // pose: before anything plays and before the instance gets a parent. A model whose only
      // sit clips are transitions (sitting_start, sit_to_stand) gets the library's sit too.
      const view = { ...inst, clips: inst.clips.filter((c) => !(/sit/i.test(c.name) && !isSitLoop(c))) };
      const extra = await libraryClips(view, { kinds: KINDS }).catch(() => []);
      inst.mixer ??= view.mixer;
      if (token !== this.token) {
        disposeInstance(inst.root, inst.mixer);
        return false;
      }
      this.#unload();
      this.#setup(inst, [...inst.clips, ...extra]);
      return true;
    })().catch((err) => {
      console.warn('[character] could not load', asset, err);
      return false;
    });
    return this.ready;
  }

  #setup(inst, all) {
    this.model = inst.root;
    this.mixer = inst.mixer;
    this.root.add(inst.root);
    this.fallback.visible = false;
    const own = (c) => (c && !c.userData?.library ? inPlace(c, inst.root) : c); // library clips are already in place
    const walk = own(findClip(all, 'walk') ?? (inst.clips.length === 1 ? inst.clips[0] : null));
    const run = own(findClip(all, 'run')) ?? walk;
    let idle = findClip(all, 'idle');
    // No idle: hold the first frame of the walk (a copy, so it gets its own action).
    if (!idle && walk) {
      idle = walk.clone();
      idle.name = 'hold';
      this.hold = idle;
    }
    const sits = all.filter(isSitLoop);
    this.clips = { idle, walk, run, sit: sits.find((c) => c.name === 'sit') ?? sits.find((c) => /idle|loop/i.test(c.name)) ?? sits[0] ?? idle };
    inst.root.traverse((o) => {
      if (!this.headBone && o.isBone && /head(_\d+)?$/i.test(o.name) && !/(top|end|nub)/i.test(o.name)) this.headBone = o;
    });
    if (this.layer !== undefined) this.setLayer(this.layer);
    const state = this.state;
    this.state = null;
    this.action = null;
    this.play(state, this.speed ?? 0);
  }

  #unload() {
    if (!this.model) return;
    this.root.remove(this.model);
    if (this.parametric) this.parametric.dispose();
    else disposeInstance(this.model, this.mixer);
    this.parametric = null;
    this.model = this.mixer = this.action = this.headBone = this.hold = null;
    this.clips = {};
    this.emoting = null;
    this.posed = new PoseBlend(); // (a new body: the pose is retargeted onto it)
    this.overlay = new ClipOverlay();
  }

  /**
   * An emote: any clip of the animation registry (anims.js; an id such as "builtin/wave" or
   * a friendly name), played instead of standing. A clip that loops goes on until
   * stopEmote(), or until the character walks, runs or sits; others play once. Resolves true
   * once it plays. `loop` overrules the clip's own (true: it repeats, eased at the seam).
   */
  emote(name, { loop = null, speed = 1 } = {}) {
    const ask = (this.emoteAsk = { name });
    return this.ready.then(async (ok) => {
      if (!ok || !this.model || this.emoteAsk !== ask) return false;
      const inst = this.parametric ?? { root: this.model, mixer: this.mixer };
      const clip = await registryClip(inst, name, { looped: loop === true }).catch(() => null);
      if (!clip || this.emoteAsk !== ask || !this.mixer || inst !== (this.parametric ?? inst) || inst.root !== this.model) return false;
      // (a parametric body re-fits the clips in its list when its shape changes)
      if (this.parametric && !this.parametric.clips.includes(clip)) this.parametric.clips.push(clip);
      const loops = loop ?? !!clip.userData.loop;
      if (clip.userData.mask === 'upper') {
        // An upper-body clip goes over whatever the legs do (stand, walk, run), until it is
        // stopped (or, played once, at its end): update() lays it on (ClipOverlay).
        const was = this.emoting;
        this.emoting = null;
        if (was && !was.upper) this.play(this.state ?? 'idle', this.speed ?? 0);
        this.emoting = { id: clip.userData.registry, upper: clip, loop: loops, t: 0 };
        return true;
      }
      const action = this.mixer.clipAction(clip);
      action.reset().setLoop(loops ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      action.clampWhenFinished = true;
      action.setEffectiveTimeScale(Math.max(0.05, speed)).setEffectiveWeight(1).fadeIn(this.action ? FADE : 0).play();
      if (this.action !== action) this.action?.fadeOut(FADE);
      this.action = action;
      this.emoting = { id: clip.userData.registry, action, loop: loops };
      return true;
    });
  }

  /**
   * A face on a parametric body ("/face happy"; character.js setExpression): a preset name and
   * intensity, or null for the spec's own. Returns { ok, reason } (mature ones may be refused).
   */
  face(name, intensity = 1) {
    this.faceWanted = name ? { name, intensity } : null;
    return this.parametric?.setExpression(name ?? null, { intensity }) ?? { ok: !!this.parametric || !name, reason: this.parametric ? null : 'no-character' };
  }

  stopEmote() {
    this.emoteAsk = null;
    if (!this.emoting) return;
    this.emoting = null;
    const state = this.state;
    this.state = null;
    this.play(state ?? 'idle', this.speed ?? 0);
  }

  /** 'idle' | 'walk' | 'run' | 'sit'; speed (m/s) sets the leg rate of walk and run. */
  play(state, speed = 0) {
    if (!STATES.has(state)) state = 'idle';
    this.speed = speed;
    if (this.emoting && !this.emoting.upper) {
      // An emote has the body while the character stands; it ends by itself (played once),
      // or when the character walks, runs or sits. (An upper-body one goes on over the legs.)
      const done = !this.emoting.loop && this.emoting.action.paused;
      if (state === 'idle' && !done && this.mixer) return (this.state = state);
      this.emoting = null;
      this.emoteAsk = null;
    }
    if (!this.mixer) return (this.state = state);
    const clip = this.clips[state] ?? this.clips.idle;
    if (!clip) return (this.state = state);
    const action = this.mixer.clipAction(clip);
    if (action !== this.action) {
      action.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).fadeIn(this.action ? FADE : 0).play();
      this.action?.fadeOut(FADE);
      this.action = action;
    }
    this.state = state;
    if (clip === this.hold) action.timeScale = 0;
    else if (state === 'walk' || state === 'run') {
      const natural = naturalSpeed(this.root, this.mixer, clip);
      if (natural) matchSpeed(action, natural, Math.max(0.3, speed), { min: 0.4, max: 2.2 });
      else action.timeScale = Math.max(0.4, speed / (state === 'run' ? 3.5 : 1.4));
    } else action.timeScale = 1;
  }

  update(dt) {
    this.mixer?.update(dt);
    const up = this.emoting?.upper ?? null;
    if (up && !this.emoting.loop && (this.emoting.t += dt) >= up.duration) this.stopEmote();
    if (this.model && (this.emoting?.upper || this.overlay.active)) this.overlay.apply(this.poseInst(), this.emoting?.upper ?? null, null, dt);
    const holding = this.model ? (this.posePreview !== undefined ? this.posePreview : this.pose) : null;
    if (holding || this.posed.active) this.posed.apply(this.poseInst(), holding, dt, this.posePreview !== undefined);
  }

  /**
   * Where the hips are in the sit pose, in root's frame (null without a sit clip). Lets a
   * seat put the hips on the seat whatever the model's proportions.
   */
  sitHips() {
    const clip = this.clips.sit;
    if (!clip || clip === this.clips.idle || !this.mixer) return null;
    const target = this.mixer.getRoot();
    let hips = null;
    target.traverse((o) => {
      if (!hips && o.isBone && /(hips?|pelvis)(_\d+)?$/i.test(o.name)) hips = o;
    });
    if (!hips) {
      const track = clip.tracks.find((t) => t.name.endsWith('.position'));
      hips = track ? THREE.PropertyBinding.findNode(target, THREE.PropertyBinding.parseTrackName(track.name).nodeName) : null;
    }
    if (!hips) return null;
    // Sample the first frame on a temporary mixer (as stride.js does): stopping its only action
    // puts every bone back, and the live mixer is left alone.
    const tmp = new THREE.AnimationMixer(target);
    const action = tmp.clipAction(clip);
    action.play();
    const p = new THREE.Vector3();
    try {
      tmp.update(0);
      this.root.updateWorldMatrix(true, true);
      hips.getWorldPosition(p);
    } finally {
      action.stop();
      tmp.uncacheRoot(target);
      this.root.updateWorldMatrix(true, true);
    }
    return this.root.worldToLocal(p);
  }

  /** World position of the head (the model's head bone, else an estimate). */
  head(out = new THREE.Vector3()) {
    if (this.headBone) return this.headBone.getWorldPosition(out);
    return this.root.localToWorld(out.set(0, this.state === 'sit' ? this.height * 0.62 : this.height * 0.93, 0));
  }

  /**
   * Layer 1: seen only by the sun's shadow camera (player.js enables it there), so the
   * first-person body casts a shadow without filling the view. Layer 0: normal.
   */
  setLayer(layer) {
    this.layer = layer;
    this.root.traverse((o) => o.layers.set(layer));
  }

  /** The renderer only updates skeletons it draws for the camera: keep a shadow-only body posed. */
  updateSkeletons() {
    this.model?.traverse((o) => o.isSkinnedMesh && o.skeleton.update());
  }

  dispose() {
    this.token++;
    this.#unload();
    this.root.removeFromParent();
  }
}

/** A seated loop (not sitting down, getting up or a still pose). */
const isSitLoop = (c) => /sit/i.test(c.name) && c.duration > 0.1 && !/(end|start|enter|exit|stand|get_?up|down|transition|to_)/i.test(c.name.replace(/^.*\|/, ''));

function disposeInstance(root, mixer) {
  mixer?.stopAllAction();
  if (mixer) mixer.uncacheRoot(mixer.getRoot());
  const skeletons = new Set();
  root.traverse((o) => o.isSkinnedMesh && skeletons.add(o.skeleton));
  for (const s of skeletons) s.dispose(); // geometry and materials are shared with the model cache
}

/** Stand-in figure: capsule body and head, feet at the origin, facing +Z. */
function fallbackFigure(color) {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.6 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.26, 0.85, 4, 8), mat);
  body.position.y = 0.95;
  const head = new THREE.Mesh(new THREE.IcosahedronGeometry(0.17, 1), mat);
  head.position.y = 1.6;
  for (const m of [body, head]) m.castShadow = true;
  g.add(body, head);
  return g;
}

// ---- other players -------------------------------------------------------------------

export class Avatars {
  constructor(scene) {
    this.scene = scene;
    this.map = new Map();
    // Seats other players have in a vehicle (vehicles.js picks a free one for passengers).
    hooks.seatsTaken = (id) => [...this.map.values()].filter((a) => a.vehicle === id).map((a) => a.seat);
    hooks.avatars = this;
  }

  /** The other players on foot, for their capsules (solids.js): fn(id, feet, height) for each. */
  eachOnFoot(fn) {
    for (const [id, a] of this.map) {
      if (a.mode !== 'fly' && !a.vehicle && a.placed) fn(id, a.character.root.position, a.character.height || 1.75);
    }
  }

  add(p) {
    if (this.map.has(p.id)) return;
    // root: at the player's eyes (fly mode) or above the character's head (walking).
    const root = new THREE.Group();
    const flyBody = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: p.color, roughness: 0.5, flatShading: true });
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.3, 0.8, 4, 8), mat);
    body.position.y = -0.9;
    const head = new THREE.Mesh(new THREE.IcosahedronGeometry(0.28, 1), mat);
    const visor = new THREE.Mesh(
      new THREE.BoxGeometry(0.36, 0.1, 0.12),
      new THREE.MeshStandardMaterial({ color: '#111', emissive: '#7fefff', emissiveIntensity: 2 }),
    );
    visor.position.set(0, 0.02, -0.24);
    const headPivot = new THREE.Group();
    headPivot.add(head, visor);
    flyBody.add(body, headPivot);
    const tag = nameTag(p.name, p.color);
    tag.position.y = 0.75;
    root.add(flyBody, tag);
    this.scene.add(root);
    const character = new Character({ color: p.color });
    character.root.visible = false;
    this.scene.add(character.root);
    const entry = {
      root, flyBody, headPivot, tag, character, name: p.name,
      target: new THREE.Vector3(...p.p), yaw: p.yaw, pitch: p.pitch,
      mode: 'fly', anim: 'idle', speed: 0, heading: 0, feet: new THREE.Vector3(), placed: false,
    };
    root.position.copy(entry.target);
    this.map.set(p.id, entry);
    this.pose(p.id, p.p, p.yaw, p.pitch, p);
  }

  remove(id) {
    const a = this.map.get(id);
    if (!a) return;
    this.scene.remove(a.root);
    a.character.dispose();
    this.map.delete(id);
  }

  /** p: eye position; extra: the rest of the pose (m mode, a animation, c character, h heading, f feet, sp speed). */
  pose(id, p, yaw, pitch, extra = {}) {
    const a = this.map.get(id);
    if (!a) return;
    a.target.set(...p);
    a.yaw = yaw;
    a.pitch = pitch;
    a.mode = MODES.has(extra.m) ? extra.m : 'fly';
    a.anim = STATES.has(extra.a) ? extra.a : 'idle';
    a.speed = Number.isFinite(extra.sp) ? extra.sp : 0;
    a.heading = Number.isFinite(extra.h) ? extra.h : yaw + Math.PI;
    if (Array.isArray(extra.f) && extra.f.length === 3) a.feet.set(...extra.f);
    else a.feet.set(p[0], p[1] - 1.65, p[2]);
    a.vehicle = a.mode !== 'fly' && typeof extra.v === 'string' ? extra.v : null;
    a.seat = Number.isInteger(extra.vs) ? extra.vs : 0;
    // An emote (a registry clip id the server checked) and its start counter.
    a.emote = a.mode !== 'fly' && typeof extra.e === 'string' ? `${extra.e}#${extra.en | 0}` : null;
    // A face ("/face happy", a preset the server checked) and its intensity.
    a.face = typeof extra.fx === 'string' ? `${extra.fx}@${Number.isFinite(extra.fi) ? extra.fi : 1}` : null;
    // A held pose (posing.js, checked by the server): it comes with every pose while it is held.
    const po = a.mode !== 'fly' && extra.po && typeof extra.po === 'object' ? JSON.stringify(extra.po) : null;
    if (po !== a.poseKey) {
      a.poseKey = po;
      a.character.setPose(po ? extra.po : null);
    }
    // A character of their own: the spec comes with the first pose and whenever it changes.
    if (extra.cs && typeof extra.cs === 'object') a.spec = extra.cs;
    if (a.mode === 'fly') return;
    if (extra.c === CUSTOM) {
      if (a.spec) a.character.loadSpec(a.spec);
    } else if (typeof extra.c === 'string' && extra.c !== a.character.asset) a.character.load(extra.c);
  }

  /** Specs of the parametric characters other players wear (for the credits). */
  specs() {
    return [...this.map.values()].filter((a) => a.mode !== 'fly' && a.character.asset === CUSTOM && a.spec).map((a) => a.spec);
  }

  /** Where a player is (eyes or head), for the orb and "follow". */
  position(id) {
    return this.map.get(id)?.root.position ?? null;
  }

  /** Character models in use (for the credits). */
  assets() {
    return [...this.map.values()].filter((a) => a.mode !== 'fly' && a.character.asset && a.character.asset !== CUSTOM).map((a) => a.character.asset);
  }

  update(dt) {
    const k = 1 - Math.exp(-dt * 10);
    for (const a of this.map.values()) {
      const walking = a.mode !== 'fly';
      const ch = a.character;
      a.flyBody.visible = !walking;
      ch.root.visible = walking;
      const seat = walking && a.vehicle ? hooks.vehicles?.seat?.(a.vehicle, a.seat) ?? hooks.scripts?.seat?.(a.vehicle) ?? null : null; // a car or mount, or a scripted thing they control
      if (seat) {
        // In a vehicle: sitting in its seat, carried along by it.
        if (a.hipsFor !== ch.model) {
          a.hips = ch.sitHips() ?? new THREE.Vector3(0, 0.5, -0.1);
          a.hipsFor = ch.model;
        }
        const s = seat.object.scale.x || 1;
        if (ch.root.parent !== seat.object) seat.object.add(ch.root);
        ch.root.position.copy(seat.point).sub(a.hips.clone().applyAxisAngle(UP, seat.yaw).divideScalar(s));
        ch.root.rotation.set(0, seat.yaw, 0);
        ch.root.scale.setScalar(1 / s);
        ch.play('sit', 0);
        ch.update(dt);
        const head = ch.head(new THREE.Vector3());
        a.root.position.set(head.x, head.y + 0.45, head.z);
        a.placed = false;
        continue;
      }
      if (ch.root.parent !== this.scene) {
        // Out of the vehicle: back into the world where it was.
        this.scene.attach(ch.root);
        ch.root.rotation.set(0, ch.root.rotation.y, 0);
        ch.root.scale.setScalar(1);
        a.placed = false;
      }
      if (walking) {
        // Snap on the first pose and after a jump (teleport), otherwise smooth.
        if (!a.placed || ch.root.position.distanceToSquared(a.feet) > 15 * 15) {
          ch.root.position.copy(a.feet);
          ch.root.rotation.y = a.heading;
          a.placed = true;
        } else {
          ch.root.position.lerp(a.feet, k);
          ch.root.rotation.y += shortAngle(ch.root.rotation.y, a.heading) * k;
        }
        if (a.emote !== a.emoteOn) {
          a.emoteOn = a.emote;
          if (a.emote) ch.emote(a.emote.slice(0, a.emote.lastIndexOf('#')));
          else ch.stopEmote();
        }
        if (a.face !== a.faceOn) {
          a.faceOn = a.face;
          const at = a.face?.lastIndexOf('@') ?? -1;
          ch.face(a.face ? a.face.slice(0, at) : null, a.face ? +a.face.slice(at + 1) : 1);
        }
        ch.play(a.anim, a.speed);
        ch.update(dt);
        const top = ch.root.position.y + (a.anim === 'sit' ? ch.height * 0.7 : ch.height) + 0.35;
        a.root.position.set(ch.root.position.x, top - 0.75, ch.root.position.z);
      } else {
        a.placed = false;
        a.root.position.lerp(a.target, k);
        a.root.rotation.y += shortAngle(a.root.rotation.y, a.yaw) * k;
        a.headPivot.rotation.x += (a.pitch - a.headPivot.rotation.x) * k;
      }
    }
  }
}

const UP = new THREE.Vector3(0, 1, 0);
const shortAngle = (from, to) => ((((to - from + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;

function nameTag(name, color) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.font = '600 30px system-ui, sans-serif';
  const w = Math.min(248, ctx.measureText(name).width + 28);
  ctx.fillStyle = 'rgba(8,12,28,0.7)';
  ctx.beginPath();
  ctx.roundRect((256 - w) / 2, 8, w, 48, 24);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, 128, 33);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthWrite: false, transparent: true }));
  sprite.scale.set(2, 0.5, 1);
  return sprite;
}
