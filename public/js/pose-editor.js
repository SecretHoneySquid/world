// The pose editor: hold any humanoid in a still pose, by hand. One editor for both places a body
// is posed: a character or humanoid object in focus mode (focus.js, the "Pose" section) and the
// player's own avatar (player.js, "Pose" in Customize my character).
//
//   const poser = new PoseEditor({ scene, camera, controls, notify, send });
//   host.append(poser.panel(target));  // the section's content (the editor redraws it itself)
//   poser.update();                    // per frame, before entities.update: handles follow the bones
//   poser.stop();                      // the panel closed: changes not applied are dropped
//
//   target = { id, name,
//     base(),          // the pose it holds now (posing.js resolved, or null)
//     inst(),          // its body's instance (pose-layer.js poseRig reads the bones), or null
//     preview(pose),   // show this pose here only (undefined: stop showing a preview)
//     live(pose),      // others see a drag move: called at most 4 times a second (and to undo
//                      // a drag nobody applied); may do nothing
//     apply(pose) }    // keep it: ONE edit (null lets go)
//
// Editing ("✋ Pose by hand", or a preset) shows handles on the body; everything shows live on
// the body here, and Apply sends it:
//   hands, feet    drag: two-bone IK (shoulder-elbow-wrist, hip-knee-ankle) to where the mouse
//                  is, in a plane facing the camera; feet slide along the ground (Shift: lift).
//                  Elbows and knees are hinges, bent 0 to 150 degrees and never the wrong way.
//                  Shift-drag a hand: twist and bend the wrist.
//   elbows, knees  pole handles: swing the elbow / knee around the line to the hand / foot.
//   head           turns the head and neck toward the drag (Shift: tilt and nod).
//   hips           moves the body (Shift: leans it); pinned feet stay where they are (IK).
//   empty space    drag to look around the body (in fly mode the camera orbits it), wheel zooms.
// Mouse look waits while posing: the pointer stays free (as with Move), and comes back after.
// Sliders: per body part (and side), degrees, with ranges; "Mirror" sets the other side too.
// Undo / redo (Ctrl+Z / Ctrl+Y), presets (posing.js PRESETS, saved ones), copy / paste between
// bodies (localStorage), save as preset (a held procedural clip in the registry, for builders;
// else kept in this browser).
//
// Embedded (the animation editor, anim-editor.js, poses its keys with an editor of its own): a
// target with embed: true gets the handles and the sliders but no mask, commit or save chips, and
// may take over undo and the feet pins:
//   target.push()            before each change (instead of this editor's own undo)
//   target.undo(), redo()    Ctrl+Z / Ctrl+Y
//   target.pins(), setPins({ L, R })
//   poser.reload()           the target's pose changed from outside (another key, an undo)

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { isTyping } from './controls.js';
import { poseRig } from './pose-layer.js';
import { PRESETS, POSE_PARTS, POSE_LEG_M, resolvePose, tidyPose, poseKey, mirrorName, mirrorVec, mirrorPose, procWorld, armParent, solveLimb, aimHead, eulerQ, jointRange, jointAxes } from './posing.js';

const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) if (c != null) n.append(c);
  return n;
};

const LIVE_MS = 250; // others see a drag at most 4 times a second
const HOLD_MS = 4000; // after Apply / Cancel the preview waits this long for the pose to come back
const PICK_PX = 14;
const UNDO_MAX = 100;
const CLIP_KEY = 'world.poseClipboard';
const SAVED_KEY = 'world.posePresets';
const UP = new THREE.Vector3(0, 1, 0);

// Handles: key, kind, side. Upper-body poses get only the hands, elbows and head.
const HANDLES = [
  ['handL', 'hand', 'L'], ['handR', 'hand', 'R'], ['elbowL', 'elbow', 'L'], ['elbowR', 'elbow', 'R'], ['head', 'head', null],
  ['hips', 'hips', null], ['footL', 'foot', 'L'], ['footR', 'foot', 'R'], ['kneeL', 'knee', 'L'], ['kneeR', 'knee', 'R'],
];
const UPPER_KINDS = new Set(['hand', 'elbow', 'head']);
const COLORS = { hand: '#7fefff', foot: '#7fefff', head: '#ffd27f', hips: '#ffd27f', elbow: '#c99bff', knee: '#c99bff', pinned: '#ff7a7a', hot: '#ffffff' };
const SIZE_PX = { hand: 8, foot: 8, head: 9, hips: 9, elbow: 6, knee: 6 };
const PART_OF = { hand: 'hand', foot: 'foot', elbow: 'lowerArm', knee: 'lowerLeg', head: 'head', hips: 'hips' }; // the sliders a handle selects

const clone = (p) => (p ? { joints: structuredClone(p.joints ?? {}), ...(p.hips ? { hips: [...p.hips] } : {}), mask: p.mask === 'upper' ? 'upper' : 'full', ground: p.ground !== false } : null);
const clampTo = (v, [lo, hi]) => Math.round(Math.min(hi, Math.max(lo, v)) * 10) / 10;
const wp = (bone) => (bone ? bone.getWorldPosition(new THREE.Vector3()) : null);

function describe(p) {
  if (!p) return 'no pose (its animation)';
  const n = Object.keys(p.joints).length;
  return `holding a pose · ${p.mask === 'upper' ? 'upper body, over its animation' : 'whole body'} · ${n} joint${n === 1 ? '' : 's'} set`;
}

function readSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x) => x && typeof x.name === 'string' && resolvePose(x.pose)) : [];
  } catch {
    return [];
  }
}

export class PoseEditor {
  constructor({ scene, camera, controls, notify = () => {}, send = () => {} }) {
    this.camera = camera;
    this.controls = controls;
    this.notify = notify;
    this.send = send;
    this.states = new Map(); // target id -> what is being edited there (kept between redraws)
    this.active = null; // the state being edited (handles on), or null
    this.target = null; // its target
    this.hold = null; // { target, key, until }: a preview kept until the pose it shows comes back
    this.drag = null;
    this.orbit = null;
    this.hot = null; // the handle under the mouse
    this.saved = readSaved();
    this.raycaster = new THREE.Raycaster();

    this.group = new THREE.Group();
    this.group.visible = false;
    scene.add(this.group);
    const geo = new THREE.SphereGeometry(1, 16, 12);
    this.handles = new Map();
    for (const [key, kind, side] of HANDLES) {
      const mat = new THREE.MeshBasicMaterial({ color: COLORS[kind], transparent: true, opacity: 0.9, depthTest: false, depthWrite: false });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 1000;
      mesh.frustumCulled = false;
      mesh.raycast = () => {}; // never in the way of picking, interactions or the crosshair
      this.group.add(mesh);
      this.handles.set(key, { key, kind, side, mesh, pos: new THREE.Vector3(), shown: false });
    }

    // Capture phase on window, only while posing: before controls.js (a click would lock the
    // pointer for mouse look), equip.js, scripts.js and focus.js.
    addEventListener('mousedown', (e) => this.#down(e), true);
    addEventListener('mousemove', (e) => this.#move(e), true);
    addEventListener('mouseup', (e) => this.#up(e), true);
    addEventListener('click', (e) => this.active && e.target === this.controls.dom && e.stopImmediatePropagation(), true);
    addEventListener('contextmenu', (e) => this.active && e.target === this.controls.dom && e.preventDefault(), true);
    addEventListener('wheel', (e) => this.#wheel(e), { capture: true, passive: false });
    addEventListener('keydown', (e) => this.#key(e), true);
  }

  /** True while a body is being posed here (handles on). */
  get busy() {
    return !!this.active;
  }

  /** The panel content for a target (a new element; the editor keeps it up to date). */
  panel(target) {
    this.box = el('div', { className: 'pose-ed' });
    this.boxTarget = target;
    if (this.target?.id === target.id) this.target = target; // (a fresh target object for the same body)
    this.#draw();
    return this.box;
  }

  // ---- editing --------------------------------------------------------------------------------

  /** Starts posing a target (with a preset's pose, if given). */
  start(target, preset = null) {
    if (this.active && this.target.id !== target.id) this.stop();
    let st = this.states.get(target.id);
    if (!st) this.states.set(target.id, (st = { id: target.id, undo: [], redo: [], part: 'upperArm', side: 'R', mirror: false, pins: { L: true, R: true } }));
    if (!this.active) {
      const base = target.base();
      st.orig = clone(base);
      st.origKey = poseKey(base);
      st.baseKey = st.origKey;
      st.pose = clone(base) ?? { joints: {}, mask: 'full', ground: true };
      st.sent = false;
      st.liveKeys = new Set();
      this.wasLocked = this.controls.locked;
      document.exitPointerLock?.();
    }
    if (this.hold?.target.id === target.id) this.hold = null;
    if (target.pins) st.pins = { ...target.pins() };
    this.active = st;
    this.target = target;
    if (preset) this.#setPose(preset);
    this.#loadSaved();
    this.#changed();
    this.#draw();
    this.#hint();
  }

  /** Stops posing: changes not applied go back (for everyone, if a drag was shown to them). */
  stop() {
    const st = this.active;
    if (!st) return;
    const t = this.target;
    this.drag = this.orbit = null;
    clearTimeout(this.liveTimer);
    if (t.embed) {
      // (the animation editor keeps what was done: its keys)
      this.active = null;
      this.group.visible = false;
      this.controls.dom.style.cursor = '';
      this.#draw();
      return;
    }
    const dirty = poseKey(st.pose) !== st.origKey;
    if (st.sent) t.live?.(tidyPose(st.orig)); // a drag the others saw goes back for them too
    if (dirty && !this.quiet) this.notify('Pose not applied: back to how it was.');
    st.pose = clone(st.orig) ?? { joints: {}, mask: st.pose.mask, ground: true };
    this.hold = { target: t, view: st.orig ? clone(st.orig) : null, key: st.origKey, until: performance.now() + HOLD_MS };
    t.preview(this.hold.view);
    this.active = null;
    this.group.visible = false;
    this.controls.dom.style.cursor = '';
    this.#hint();
    this.#draw();
    if (this.wasLocked) {
      try {
        this.controls.dom.requestPointerLock()?.catch?.(() => {});
      } catch {}
    }
  }

  /** Keeps the pose: one edit (everyone sees it, it is saved). */
  apply() {
    const st = this.active;
    if (!st) return;
    const p = tidyPose(st.pose);
    this.target.apply(p);
    st.orig = clone(st.pose);
    st.origKey = poseKey(p);
    st.sent = false;
    this.#draw();
  }

  /** Lets go of the pose (back to the animation) and stops posing. */
  release(target = this.target) {
    if (!target) return;
    if (this.active && this.target.id === target.id) {
      const st = this.active;
      st.orig = null;
      st.origKey = null;
      st.sent = false;
      this.quiet = true;
      this.stop();
      this.quiet = false;
    }
    target.apply(null);
    this.#draw();
  }

  undo() {
    if (this.active && this.target?.undo) return this.target.undo();
    const st = this.active;
    if (!st?.undo.length) return;
    st.redo.push(JSON.stringify(st.pose));
    st.pose = JSON.parse(st.undo.pop());
    this.#changed({ live: true, flush: true });
    this.#draw();
  }

  redo() {
    if (this.active && this.target?.redo) return this.target.redo();
    const st = this.active;
    if (!st?.redo.length) return;
    st.undo.push(JSON.stringify(st.pose));
    st.pose = JSON.parse(st.redo.pop());
    this.#changed({ live: true, flush: true });
    this.#draw();
  }

  /**
   * Embedded: the target's pose changed from outside (another key, an undo there). Edits that
   * one from now on, without telling the target (it knows).
   */
  reload() {
    const st = this.active;
    if (!st) return;
    const base = this.target.base();
    st.orig = clone(base);
    st.origKey = st.baseKey = poseKey(base);
    st.pose = clone(base) ?? { joints: {}, mask: st.pose.mask, ground: true };
    if (this.target.pins) st.pins = { ...this.target.pins() };
    this.drag = null;
    st.view = clone(st.pose);
    for (const s of this.sliders ?? []) {
      const v = s.get();
      s.input.value = v;
      s.out.textContent = `${Math.round(v)}${s.unit}`;
    }
    this.#draw();
  }

  /** Remembers the pose before a change (for undo). */
  #push() {
    if (this.target?.push) return void this.target.push();
    const st = this.active;
    st.undo.push(JSON.stringify(st.pose));
    if (st.undo.length > UNDO_MAX) st.undo.shift();
    st.redo.length = 0;
  }

  /** Replaces the whole pose (a preset, a paste): undoable. */
  #setPose(p) {
    const r = resolvePose(p);
    if (!r) return false;
    this.#push();
    this.active.pose = clone(r);
    this.#changed();
    return true;
  }

  /** After every change: shown at once here; live (a drag) also goes to the others, throttled. */
  #changed({ live = false, flush = false } = {}) {
    const st = this.active;
    if (!st) return;
    st.view = clone(st.pose); // a new object: the pose layer sees the change
    this.target.preview(st.view);
    for (const s of this.sliders ?? []) {
      const v = s.get();
      s.input.value = v;
      s.out.textContent = `${Math.round(v)}${s.unit}`;
    }
    if (this.statusEl) this.statusEl.textContent = this.#status();
    if (live) this.#live(flush);
  }

  #live(flush = false) {
    const st = this.active;
    const t = this.target;
    if (!st || !t.live) return;
    clearTimeout(this.liveTimer);
    const go = () => {
      if (this.active !== st) return;
      this.liveAt = performance.now();
      const p = tidyPose(st.pose);
      st.sent = true;
      st.liveKeys.add(poseKey(p));
      t.live(p);
    };
    const wait = flush ? 0 : LIVE_MS - (performance.now() - (this.liveAt ?? 0));
    if (wait <= 0) go();
    else this.liveTimer = setTimeout(go, wait);
  }

  #status() {
    const st = this.active;
    if (!st) return '';
    return poseKey(st.pose) === st.origKey ? 'Applied: everyone sees this pose.' : 'Not applied yet: only you see it. Apply keeps it.';
  }

  /** May this player build here (presets are saved on the server then)? */
  #canBuild() {
    const s = hooks.scripts;
    return !s || !!s.creator || s.edit === 'everyone';
  }

  // ---- presets, copy and paste ---------------------------------------------------------------------

  #loadSaved() {
    if (this.savedAt && performance.now() - this.savedAt < 5000) return;
    this.savedAt = performance.now();
    fetch('/api/anims/poses')
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => [])
      .then((list) => {
        const local = readSaved();
        this.saved = [...list.filter((x) => resolvePose(x.pose)), ...local.filter((l) => !list.some((x) => x.name === l.name))];
        if (!this.drag) this.#draw();
      });
  }

  #save(name) {
    const st = this.active;
    name = String(name ?? '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 36);
    if (!st || !/\p{L}/u.test(name)) return this.notify('A pose preset needs a name with letters.');
    const pose = tidyPose(st.pose);
    if (this.#canBuild()) {
      this.send({ t: 'pose_preset', name, pose });
      setTimeout(() => ((this.savedAt = 0), this.#loadSaved()), 800);
    } else {
      const list = readSaved().filter((x) => x.name !== name);
      list.push({ name, pose });
      localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(-40)));
      this.saved = [...this.saved.filter((x) => x.name !== name), { name, pose }];
      this.notify(`Saved the pose "${name}" in this browser.`);
    }
    this.naming = false;
    this.#draw();
  }

  copy(target = this.target) {
    const p = this.active && this.target?.id === target?.id ? this.active.pose : target?.base();
    if (!p) return this.notify('No pose to copy.');
    localStorage.setItem(CLIP_KEY, JSON.stringify(tidyPose(p)));
    this.notify('Pose copied. Focus another character (any rig) and Paste pose.');
    this.#draw();
  }

  paste(target = this.boxTarget) {
    let p = null;
    try {
      p = resolvePose(JSON.parse(localStorage.getItem(CLIP_KEY) ?? 'null'));
    } catch {}
    if (!p) return this.notify('Nothing to paste: Copy pose on a character first.');
    if (!this.active || this.target.id !== target.id) this.start(target);
    this.#setPose(p);
    this.#draw();
  }

  // ---- the panel ----------------------------------------------------------------------------------

  #draw() {
    const box = this.box;
    const t = this.boxTarget;
    if (!box || !t) return;
    const editing = !!this.active && this.target?.id === t.id;
    const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
    const chip = (text, title, fn, { on = false, cls = '' } = {}) => {
      const b = el('button', { textContent: text, title, className: `${on ? 'on' : ''} ${cls}`.trim() });
      b.addEventListener('click', (ev) => (b.blur(), fn(ev)));
      return b;
    };
    const hasClip = !!localStorage.getItem(CLIP_KEY);
    const presets = (onPick) => [
      ...Object.entries(PRESETS).map(([k, p]) => chip(p.label, `${p.label} (${p.mask === 'upper' ? 'upper body, over the animation' : 'whole body'})`, () => onPick({ preset: k }))),
      ...this.saved.map((s) => chip(`★ ${s.name}`, s.id ? `Saved pose (${s.id})` : 'Saved in this browser', () => onPick(s.pose))),
    ];
    this.sliders = [];
    this.statusEl = null;
    if (t.embed) return this.#drawEmbedded(editing, sub, chip, presets);
    if (!editing) {
      this.#loadSaved(); // the server's saved presets (at most one fetch per 5 s; redraws when it lands)
      const base = t.base();
      this.drawnKey = poseKey(base); // (redrawn when the pose changes: update)
      box.replaceChildren(
        el('div', { className: 'f-anim-now' }, [el('b', { textContent: 'Now: ' }), el('span', { textContent: describe(base) })]),
        el('div', { className: 'f-chips' }, [
          chip('✋ Pose by hand', 'Handles on the hands, feet, head and hips (drag them), and sliders per body part. Apply keeps the pose.', () => this.start(t), { cls: 'f-move' }),
          ...(base ? [chip('■ Let go', 'Back to its animation', () => this.release(t))] : []),
          ...(base ? [chip('Copy pose', 'Copy this pose, to paste it on another character', () => this.copy(t))] : []),
          ...(hasClip ? [chip('Paste pose', 'The copied pose, on this body', () => this.paste(t))] : []),
        ]),
        sub('Presets (shown here first; Apply keeps one)'),
        el('div', { className: 'f-chips' }, presets((p) => this.start(t, p))),
      );
      return;
    }
    const st = this.active;
    const full = st.pose.mask !== 'upper';
    this.#hint(); // (a preset may have changed the mask)
    const { part, rows } = this.#partSliders(st);
    this.statusEl = el('div', { className: 'f-note f-sub', textContent: this.#status() });
    const naming = this.naming
      ? (() => {
          const input = el('input', { type: 'text', placeholder: 'Name, e.g. "victory"', maxLength: 36 });
          input.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Enter') this.#save(input.value);
            if (ev.key === 'Escape') (this.naming = false), this.#draw();
          });
          setTimeout(() => input.focus(), 0);
          return el('div', { className: 'f-search pose-name' }, [input, chip('Save', 'Save this pose as a preset', () => this.#save(input.value))]);
        })()
      : null;
    box.replaceChildren(
      sub(full
        ? 'Drag the handles: hands and feet (Shift: twist the hand, lift the foot), elbows and knees swing the limb, head turns (Shift: tilt), hips move the body (Shift: lean). Drag empty space to look around, wheel to zoom.'
        : 'Upper body over its animation: drag the hands (Shift: twist), elbows and head (Shift: tilt). Drag empty space to look around, wheel to zoom.'),
      el('div', { className: 'f-chips' }, [
        chip('Whole body', 'The pose replaces the animation (sitting, kneeling, a statue)', () => this.#mask('full'), { on: full }),
        chip('Upper body', 'Arms, spine and head over the animation: it walks or idles with the pose', () => this.#mask('upper'), { on: !full }),
      ]),
      sub('Presets'),
      el('div', { className: 'f-chips' }, [...presets((p) => (this.#setPose(p), this.#draw())), chip('Reset', 'Stand straight: every joint back to 0', () => this.#setPose({ joints: {}, mask: st.pose.mask }) && this.#draw())]),
      ...this.#partChips(st, part, chip, sub),
      el('div', { className: 'pose-sliders' }, rows),
      ...(full ? [this.#pinChips(st, chip)] : []),
      el('div', { className: 'f-chips' }, [
        chip('↶ Undo', 'Ctrl+Z', () => this.undo()),
        chip('↷ Redo', 'Ctrl+Y', () => this.redo()),
        chip('Copy pose', 'Copy this pose, to paste it on another character (any rig)', () => this.copy()),
        ...(hasClip ? [chip('Paste pose', 'The copied pose, on this body', () => this.paste(t))] : []),
        chip('Save as preset…', this.#canBuild() ? 'Name it: it joins the presets for every world (and plays as a clip too)' : 'Name it: it joins your presets in this browser', () => ((this.naming = !this.naming), this.#draw()), { on: !!this.naming }),
      ]),
      ...(naming ? [naming] : []),
      el('div', { className: 'f-chips pose-commit' }, [
        chip('✓ Apply', 'Keep this pose: it is saved and everyone sees it', () => this.apply(), { cls: 'f-move' }),
        chip('Cancel', 'Back to the pose it had, and stop posing', () => this.stop()),
        chip('■ Let go', 'No pose: back to its animation', () => this.release()),
      ]),
      this.statusEl,
    );
  }

  /** The animation editor's key poser: handles, body part, sliders, pins (no mask, commit or save). */
  #drawEmbedded(editing, sub, chip, presets) {
    if (!editing) return void this.box.replaceChildren();
    const st = this.active;
    const full = st.pose.mask !== 'upper';
    const { part, rows } = this.#partSliders(st);
    this.box.replaceChildren(
      sub(full
        ? 'Drag the handles: hands and feet (Shift: twist the hand, lift the foot), elbows and knees, head (Shift: tilt), hips move the body (Shift: lean); pinned feet stay planted.'
        : 'Upper body: drag the hands (Shift: twist), elbows and head (Shift: tilt).'),
      ...this.#partChips(st, part, chip, sub),
      el('div', { className: 'pose-sliders' }, rows),
      ...(full ? [this.#pinChips(st, chip)] : []),
      el('details', { className: 'f-group' }, [el('summary', { textContent: 'Presets for this key' }), el('div', { className: 'f-chips' }, [...presets((p) => (this.#setPose(p), this.#draw())), chip('Reset', 'Stand straight: every joint back to 0', () => this.#setPose({ joints: {}, mask: st.pose.mask }) && this.#draw())])]),
    );
  }

  /** Body part chips, then side, mirror and flip. */
  #partChips(st, part, chip, sub) {
    return [
      sub('Body part'),
      el('div', { className: 'f-chips' }, POSE_PARTS.map(([k, label]) => chip(label, `Sliders for the ${label.toLowerCase()}`, () => ((st.part = k), this.#draw()), { on: st.part === k }))),
      el('div', { className: 'f-chips pose-side' }, [
        ...(part[2] ? [chip('Left', "The character's left", () => ((st.side = 'L'), this.#draw()), { on: st.side === 'L' }), chip('Right', "The character's right", () => ((st.side = 'R'), this.#draw()), { on: st.side === 'R' })] : []),
        chip('Mirror left/right', 'A change to one side sets the other side too (sliders and handles)', () => ((st.mirror = !st.mirror), this.#draw()), { on: st.mirror }),
        chip('⇋ Flip', 'Swap the left and right side of the pose', () => (this.#setPose(mirrorPose(st.pose)), this.#draw())),
      ]),
    ];
  }

  /** Feet pins: a pinned foot stays where it is when the hips are dragged. */
  #pinChips(st, chip) {
    return el('div', { className: 'f-chips' }, ['L', 'R'].map((s) => chip(`📌 ${s === 'L' ? 'Left' : 'Right'} foot`, 'A pinned foot stays where it is when the hips are dragged', () => {
      st.pins[s] = !st.pins[s];
      this.target?.setPins?.({ ...st.pins });
      this.#draw();
    }, { on: st.pins[s] })));
  }

  /** The sliders of the selected body part (and side): { part, rows }. */
  #partSliders(st) {
    const J = st.pose.joints;
    const part = POSE_PARTS.find((p) => p[0] === st.part) ?? POSE_PARTS[0];
    const j = part[2] ? part[0] + st.side : part[0];
    const rows = [];
    const slider = (label, range, get, set, unit = '°') => {
      const v = get();
      const input = el('input', { type: 'range', min: Math.min(range[0], Math.floor(v)), max: Math.max(range[1], Math.ceil(v)), step: unit === '°' ? 1 : 1, value: v });
      const out = el('span', { className: 'f-value', textContent: `${Math.round(v)}${unit}` });
      let busy = false;
      input.addEventListener('input', () => {
        if (!busy) this.#push(), (busy = true);
        set(+input.value);
        this.#changed();
      });
      input.addEventListener('change', () => (busy = false));
      input.addEventListener('keydown', (ev) => ev.stopPropagation());
      this.sliders.push({ input, out, get, unit });
      rows.push(el('label', { className: 'f-cslider' }, [el('span', { textContent: label }), input, out]));
    };
    const setAxis = (jj, i, v) => {
      const cur = J[jj] ? [...J[jj]] : [0, 0, 0];
      cur[i] = v;
      J[jj] = cur;
      if (st.mirror && mirrorName(jj) !== jj) J[mirrorName(jj)] = mirrorVec(cur);
    };
    const axes = jointAxes(j);
    const ranges = jointRange(j);
    for (let i = 0; i < 3; i++) slider(axes[i], ranges[i], () => st.pose.joints[j]?.[i] ?? 0, (v) => setAxis(j, i, v));
    if (part[0] === 'hips') {
      ['Move left', 'Move up', 'Move forward'].forEach((label, i) => slider(label, [-100, 100], () => Math.round((st.pose.hips?.[i] ?? 0) * 100), (v) => {
        const h = st.pose.hips ? [...st.pose.hips] : [0, 0, 0];
        h[i] = v / 100;
        st.pose.hips = h;
      }, ' cm'));
    }
    return { part, rows };
  }

  #mask(mask) {
    const st = this.active;
    if (!st || st.pose.mask === mask) return;
    this.#push();
    st.pose.mask = mask;
    this.#changed();
    this.#draw();
    this.#hint();
  }

  // ---- per frame --------------------------------------------------------------------------------

  update() {
    const h = this.hold;
    if (h && (!this.active || this.target.id !== h.target.id)) {
      // After Apply or Cancel: the preview stays until the body holds that pose (no flicker).
      if (poseKey(h.target.base()) === h.key || performance.now() > h.until) {
        h.target.preview(undefined);
        this.hold = null;
      } else h.target.preview(h.view);
    }
    const st = this.active;
    const t = this.target;
    if (!st) {
      // The panel's "Now:" follows the body (a pose that ended by walking, the assistant's).
      if (this.box?.isConnected && this.boxTarget && poseKey(this.boxTarget.base()) !== this.drawnKey) this.#draw();
      return void (this.group.visible = false);
    }
    // Someone else changed the pose meanwhile (the assistant, another builder): taken over when
    // nothing here is unapplied; our own drags coming back are not news. (Embedded: the animation
    // editor calls reload() when its key changes.)
    const bk = t.embed ? st.baseKey : poseKey(t.base());
    if (bk !== st.baseKey) {
      st.baseKey = bk;
      if (!st.liveKeys.has(bk) && poseKey(st.pose) === st.origKey && !this.drag) {
        st.orig = clone(t.base());
        st.origKey = bk;
        st.pose = clone(st.orig) ?? { joints: {}, mask: st.pose.mask, ground: true };
        this.#changed();
        this.#draw();
      } else if (poseKey(st.pose) === bk) {
        st.origKey = st.liveKeys.has(bk) ? st.origKey : bk;
      }
    }
    if (!t.embed) t.preview(st.view); // (a body rebuilt meanwhile gets it too)
    const rig = this.#rig(t);
    if (!rig) return void (this.group.visible = false);
    this.group.visible = true;
    const P = rig.parts;
    const full = st.pose.mask !== 'upper';
    const legW = this.#legLength(rig);
    const frame = rig.frame();
    const spots = {
      handL: wp(P.handL), handR: wp(P.handR), elbowL: wp(P.lowerArmL), elbowR: wp(P.lowerArmR),
      footL: wp(P.footL), footR: wp(P.footR), kneeL: wp(P.lowerLegL), kneeR: wp(P.lowerLegR),
      head: P.head ? wp(P.head).addScaledVector(UP.clone().applyQuaternion(rig.poseFrame(st.pose)), 0.24 * legW) : null,
      hips: P.upperLegL && P.upperLegR ? wp(P.upperLegL).add(wp(P.upperLegR)).multiplyScalar(0.5) : null,
    };
    const camPos = this.camera.getWorldPosition(new THREE.Vector3());
    const perPx = (2 * Math.tan((this.camera.fov * Math.PI) / 360)) / Math.max(1, this.controls.dom.clientHeight || innerHeight);
    for (const hd of this.handles.values()) {
      const pos = spots[hd.key];
      hd.shown = !!pos && (full || UPPER_KINDS.has(hd.kind));
      hd.mesh.visible = hd.shown;
      if (!hd.shown) continue;
      hd.pos.copy(pos);
      hd.mesh.position.copy(pos);
      const hot = this.hot === hd.key || this.drag?.h.key === hd.key;
      hd.mesh.scale.setScalar(pos.distanceTo(camPos) * perPx * SIZE_PX[hd.kind] * (hot ? 1.4 : 1));
      hd.mesh.material.color.set(hot ? COLORS.hot : hd.kind === 'foot' && st.pins[hd.side] ? COLORS.pinned : COLORS[hd.kind]);
    }
    this.frame = frame;
  }

  /** The body's rig (cached while its skeleton stays the same). */
  #rig(t) {
    const inst = t.inst();
    if (!inst) return null;
    const root = inst.mixer?.getRoot() ?? inst.root?.children[0] ?? inst.root;
    let key = null;
    root?.traverse((o) => !key && o.isSkinnedMesh && (key = o.skeleton.boneInverses));
    if (!this.rigCache || this.rigCache.key !== key || this.rigCache.root !== root) this.rigCache = { key, root, rig: key ? poseRig(inst) : null };
    return this.rigCache.rig;
  }

  #legLength(rig) {
    const P = rig.parts;
    const leg = (s) => (P['upperLeg' + s] && P['lowerLeg' + s] && P['foot' + s] ? wp(P['upperLeg' + s]).distanceTo(wp(P['lowerLeg' + s])) + wp(P['lowerLeg' + s]).distanceTo(wp(P['foot' + s])) : 0);
    return Math.max(0.1, (leg('L') + leg('R')) / 2 || 0.85);
  }

  // ---- the mouse ----------------------------------------------------------------------------------

  #xy(e) {
    const r = this.controls.dom.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width || 1, h: r.height || 1 };
  }

  /** The handle under the mouse (screen distance), or null. */
  #pick(e) {
    const m = this.#xy(e);
    let best = null, bestD = Infinity;
    const v = new THREE.Vector3();
    for (const hd of this.handles.values()) {
      if (!hd.shown) continue;
      v.copy(hd.pos).project(this.camera);
      if (v.z > 1 || v.z < -1) continue;
      const d = Math.hypot((v.x + 1) * 0.5 * m.w - m.x, (1 - v.y) * 0.5 * m.h - m.y);
      const reach = PICK_PX + (hd.kind === 'elbow' || hd.kind === 'knee' ? -3 : 0);
      if (d < reach && d < bestD) (best = hd), (bestD = d);
    }
    return best;
  }

  /** Where the mouse ray meets a plane (world), or null. */
  #hit(e, plane) {
    const m = this.#xy(e);
    this.raycaster.setFromCamera(new THREE.Vector2((m.x / m.w) * 2 - 1, -(m.y / m.h) * 2 + 1), this.camera);
    return this.raycaster.ray.intersectPlane(plane, new THREE.Vector3());
  }

  #down(e) {
    if (!this.active || e.target !== this.controls.dom || this.controls.locked) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const hd = e.button === 0 ? this.#pick(e) : null;
    if (hd) this.#begin(hd, e);
    else this.orbit = { x: e.clientX, y: e.clientY };
  }

  #move(e) {
    if (!this.active) return;
    if (this.drag) return this.#dragTo(e);
    if (this.orbit) {
      this.#orbit(e.clientX - this.orbit.x, e.clientY - this.orbit.y);
      this.orbit = { x: e.clientX, y: e.clientY };
      return;
    }
    if (e.target !== this.controls.dom) return;
    const hd = this.#pick(e);
    this.hot = hd?.key ?? null;
    this.controls.dom.style.cursor = hd ? 'grab' : '';
  }

  #up(e) {
    if (this.orbit) this.orbit = null;
    if (!this.drag) return;
    e.stopImmediatePropagation();
    const d = this.drag;
    this.drag = null;
    this.controls.dom.style.cursor = '';
    this.active.part = PART_OF[d.h.kind];
    if (d.h.side) this.active.side = d.h.side;
    this.#changed({ live: true, flush: true }); // where it ended, for the others
    this.#draw();
  }

  #wheel(e) {
    if (!this.active || e.target !== this.controls.dom || this.controls.mode !== 'fly') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const c = this.#center();
    if (!c) return;
    const cam = this.camera.position;
    const off = cam.clone().sub(c);
    const r = Math.min(25, Math.max(0.7, off.length() * (e.deltaY > 0 ? 1.12 : 0.89)));
    cam.copy(c).addScaledVector(off.normalize(), r);
  }

  #key(e) {
    if (!this.active || isTyping()) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.code === 'KeyZ') e.shiftKey ? this.redo() : this.undo();
    else if (mod && e.code === 'KeyY') this.redo();
    else if (e.code === 'Escape' && this.drag) {
      this.active.pose = clone(this.drag.pose0);
      this.active.undo.pop();
      this.drag = null;
      this.#changed({ live: true, flush: true });
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  /** The middle of the body (the camera orbits it in fly mode). */
  #center() {
    const h = this.handles.get('hips');
    if (h.shown || h.pos.lengthSq()) return h.pos.clone();
    return this.handles.get('head').pos.clone().addScaledVector(UP, -0.6);
  }

  /** Dragging empty space: in fly mode the camera orbits the body; walking, it looks around (the third-person camera orbits you). */
  #orbit(dx, dy) {
    const c = this.controls;
    if (c.mode !== 'fly') {
      c.yaw -= dx * 0.005;
      c.pitch = Math.min(1.4, Math.max(-1.4, c.pitch - dy * 0.005));
      return;
    }
    const center = this.#center();
    if (!center) return;
    const cam = this.camera.position;
    const off = cam.clone().sub(center);
    const r = off.length() || 2;
    const yaw = Math.atan2(off.x, off.z) - dx * 0.006;
    const pitch = Math.min(1.35, Math.max(-1.2, Math.asin(Math.min(1, Math.max(-1, off.y / r))) + dy * 0.006));
    cam.set(center.x + r * Math.cos(pitch) * Math.sin(yaw), center.y + r * Math.sin(pitch), center.z + r * Math.cos(pitch) * Math.cos(yaw));
    const d = center.clone().sub(cam);
    c.yaw = Math.atan2(-d.x, -d.z);
    c.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
    this.camera.rotation.set(c.pitch, c.yaw, 0);
  }

  // ---- dragging a handle ----------------------------------------------------------------------------

  #begin(hd, e) {
    const st = this.active;
    const rig = this.#rig(this.target);
    if (!rig) return;
    this.#push();
    const P = rig.parts;
    const plane = new THREE.Plane();
    const pos = hd.pos.clone();
    if (hd.kind === 'foot' && !e.shiftKey) plane.setFromNormalAndCoplanarPoint(UP, pos);
    else plane.setFromNormalAndCoplanarPoint(this.camera.getWorldDirection(new THREE.Vector3()), pos);
    const hit = this.#hit(e, plane) ?? pos.clone();
    const d = { h: hd, plane, offset: pos.clone().sub(hit), pos0: pos, x0: e.clientX, y0: e.clientY, shift: e.shiftKey, pose0: clone(st.pose), rig };
    const J = st.pose.joints;
    // The screen's sideways direction against the character's right: drags to the right tilt and lean to the right on screen.
    const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
    if (hd.kind === 'hand' || hd.kind === 'elbow' || hd.kind === 'foot' || hd.kind === 'knee') {
      const arm = hd.kind === 'hand' || hd.kind === 'elbow';
      const s = hd.side;
      const S = wp(P[(arm ? 'upperArm' : 'upperLeg') + s]);
      const E = wp(P[(arm ? 'lowerArm' : 'lowerLeg') + s]);
      const W = wp(P[(arm ? 'hand' : 'foot') + s]);
      if (!S || !E || !W) return;
      d.end0 = W;
      d.side = this.#bendSide(arm ? rig.poseFrame(st.pose) : rig.frame(), S, E, W);
      d.wrist0 = J['hand' + s] ? [...J['hand' + s]] : [0, 0, 0];
    } else if (hd.kind === 'head') {
      const F = rig.poseFrame(st.pose);
      d.Finv = F.clone().invert();
      d.face0 = new THREE.Vector3(0, 0, 1).applyQuaternion(procWorld(J).head);
      d.neck0 = J.neck ? [...J.neck] : null;
      d.head0 = J.head ? [...J.head] : [0, 0, 0];
      d.sign = Math.sign(camRight.dot(new THREE.Vector3(-1, 0, 0).applyQuaternion(F))) || 1;
    } else if (hd.kind === 'hips') {
      const F = rig.frame();
      d.F0 = F;
      d.Finv = F.clone().invert();
      d.hips0 = J.hips ? [...J.hips] : [0, 0, 0];
      d.off0 = st.pose.hips ? [...st.pose.hips] : [0, 0, 0];
      d.legW = this.#legLength(rig);
      d.sign = Math.sign(camRight.dot(new THREE.Vector3(-1, 0, 0).applyQuaternion(F))) || 1;
      d.legs = {};
      for (const s of ['L', 'R']) {
        const H = wp(P['upperLeg' + s]), K = wp(P['lowerLeg' + s]), A = wp(P['foot' + s]);
        if (H && K && A) d.legs[s] = { hip: H, ankle: A, side: this.#bendSide(F, H, K, A) };
      }
    }
    this.drag = d;
    this.controls.dom.style.cursor = 'grabbing';
  }

  /** Which way an elbow / knee sticks out from the line root - end (character frame), or null. */
  #bendSide(F, S, E, W) {
    const inv = F.clone().invert();
    const e1 = E.clone().sub(S).applyQuaternion(inv);
    const x = W.clone().sub(S).applyQuaternion(inv).normalize();
    const side = e1.addScaledVector(x, -e1.dot(x));
    return side.lengthSq() > 1e-8 ? side.normalize() : null;
  }

  #dragTo(e) {
    const d = this.drag;
    const st = this.active;
    const J = st.pose.joints;
    const hit = this.#hit(e, d.plane);
    if (!hit) return;
    const p = hit.add(d.offset);
    const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    const k = d.h.kind, s = d.h.side;
    if (k === 'hand' && d.shift) {
      // Twist (left-right) and bend (up-down) the wrist.
      const r = jointRange('hand' + s);
      J['hand' + s] = [clampTo(d.wrist0[0] + dy * 0.5, r[0]), clampTo(d.wrist0[1] + dx * 0.5, r[1]), d.wrist0[2]];
      if (st.mirror) J[mirrorName('hand' + s)] = mirrorVec(J['hand' + s]);
    } else if (k === 'hand') this.#reach('arm', s, p, null, d.side);
    else if (k === 'foot') this.#reach('leg', s, p, null, d.side);
    else if (k === 'elbow') this.#reach('arm', s, d.end0, p, null);
    else if (k === 'knee') this.#reach('leg', s, d.end0, p, null);
    else if (k === 'head' && d.shift) {
      const r = jointRange('head');
      J.head = [clampTo(d.head0[0] + dy * 0.4, r[0]), d.head0[1], clampTo(d.head0[2] + dx * 0.4 * d.sign, r[2])];
    } else if (k === 'head') {
      // Look toward the drag: the face turns after the handle (a 0.5 m look ahead, 1.5x the drag).
      const move = p.clone().sub(d.pos0).applyQuaternion(d.Finv);
      const dir = d.face0.clone().multiplyScalar(0.5).addScaledVector(move, 1.5);
      const from = { ...J, head: d.head0 };
      if (d.neck0) from.neck = d.neck0;
      else delete from.neck;
      const r = aimHead(from, dir);
      J.neck = r.neck;
      J.head = r.head;
    } else if (k === 'hips') this.#hips(d, p, dx, dy);
    this.#changed({ live: true });
  }

  /**
   * Two-bone IK of one arm or leg toward a world point (pole: a world point the elbow / knee
   * turns toward, else it keeps the side it bends to now). root: a world position for the
   * shoulder / hip joint instead of where it is now (the hips are being dragged).
   */
  #reach(limb, s, target, pole, side, root = null) {
    const st = this.active;
    const rig = this.drag?.rig ?? this.#rig(this.target);
    const P = rig.parts;
    const arm = limb === 'arm';
    const uj = (arm ? 'upperArm' : 'upperLeg') + s, lj = (arm ? 'lowerArm' : 'lowerLeg') + s;
    const S0 = wp(P[uj]), E = wp(P[lj]), W = wp(P[(arm ? 'hand' : 'foot') + s]);
    if (!S0 || !E || !W) return null;
    const a = S0.distanceTo(E), b = E.distanceTo(W);
    const S = root ?? S0;
    const F = arm ? rig.poseFrame(st.pose) : rig.frame();
    const inv = F.clone().invert();
    const local = (q) => q.clone().sub(S).applyQuaternion(inv);
    const J = st.pose.joints;
    const W_ = procWorld(J);
    const t = local(target);
    const r = solveLimb({
      limb, side: s, a, b, root: new THREE.Vector3(), target: t,
      parent: arm ? W_[armParent(J, s)] : W_.hips,
      pole: pole ? local(pole) : side ? t.clone().multiplyScalar(0.5).add(side) : null,
      lower: J[lj] ?? null,
    });
    J[uj] = r.upper;
    J[lj] = r.lower;
    if (st.mirror) {
      J[mirrorName(uj)] = mirrorVec(r.upper);
      J[mirrorName(lj)] = mirrorVec(r.lower);
    }
    return r;
  }

  /** Dragging the hips: move the body (Shift: lean it); pinned feet stay where they are. */
  #hips(d, p, dx, dy) {
    const st = this.active;
    const J = st.pose.joints;
    const pinned = ['L', 'R'].filter((s) => st.pins[s] && d.legs[s]);
    let roots;
    if (d.shift) {
      const r = jointRange('hips');
      J.hips = [clampTo(d.hips0[0] + dy * 0.3, r[0]), d.hips0[1], clampTo(d.hips0[2] + dx * 0.3 * d.sign, r[2])];
      // The hip joints turn about the pelvis with it.
      const turn = d.F0.clone().multiply(eulerQ(J.hips)).multiply(eulerQ(d.hips0).invert()).multiply(d.Finv);
      roots = Object.fromEntries(pinned.map((s) => [s, d.legs[s].hip.clone().sub(d.pos0).applyQuaternion(turn).add(d.pos0)]));
    } else {
      const D = p.clone().sub(d.pos0);
      const c = D.clone().applyQuaternion(d.Finv).multiplyScalar(POSE_LEG_M / d.legW); // metres of the 1.75 m figure
      // With a pinned foot the height comes from the legs (they bend), else the body lifts.
      st.pose.hips = [d.off0[0] + c.x, pinned.length ? d.off0[1] : d.off0[1] + c.y, d.off0[2] + c.z].map((n) => Math.round(n * 1000) / 1000);
      roots = Object.fromEntries(pinned.map((s) => [s, d.legs[s].hip.clone().add(D)]));
    }
    for (const s of pinned) {
      const mirror = st.mirror;
      st.mirror = false; // (each pinned leg has its own foot)
      this.#reach('leg', s, d.legs[s].ankle, null, d.legs[s].side, roots[s]);
      st.mirror = mirror;
    }
  }

  #hint() {
    if (this.target?.embed) return; // (the animation editor has its own)
    let el2 = document.getElementById('pose-hint');
    if (!this.active) return void el2?.classList.add('hidden');
    if (!el2) {
      el2 = Object.assign(document.createElement('div'), { id: 'pose-hint' });
      document.body.append(el2);
    }
    const full = this.active.pose.mask !== 'upper';
    el2.replaceChildren(
      Object.assign(document.createElement('b'), { textContent: `Posing ${this.target.name}` }),
      ` · ${full ? 'whole body' : 'upper body, over its animation'}`,
      Object.assign(document.createElement('div'), { textContent: `Drag the handles${full ? ' (Shift: twist / lift / tilt / lean)' : ' (Shift: twist / tilt)'} · drag empty space to look around · Ctrl+Z undo · Apply keeps it` }),
    );
    el2.classList.remove('hidden');
  }
}
