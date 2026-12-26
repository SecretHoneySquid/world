// The animation editor: "Animate" in focus mode, on any humanoid (characters, library people,
// humanoid creatures), for the creator and builders. Hand-animate a short action or gesture, or
// fix any clip of the registry (server/anims.js): procedural, recorded or generated.
//
//   const animator = new AnimEditor({ scene, camera, controls, notify, send });
//   host.append(animator.panel(target)); // the section's content (the editor redraws it itself)
//   animator.update(dt);                 // per frame, before entities.update
//   animator.close();                    // the panel closed: the draft stays for this session
//   animator.onSaved(msg);               // the server's answer to a save (anim_saved)
//
//   target = { id, name, view(), entity(),
//              applyClip({ id, name, kind }),  // play the saved clip on it (everyone sees it)
//              saved(msg) }                    // a clip was saved (the Animation section's lists)
//
// Two kinds of work, one timeline:
//   keys    a procedural clip (anim-proc.js): poses at times, blended (per-key easing: smooth,
//           linear, ease in, ease out, hold). New animations and procedural clips open as keys.
//   edit    a recorded or generated clip (sampled; anim-edit.js): its range (in / out), speed,
//           loop, mirror, and an additive layer of keyed offsets ("raise the arm a bit from 2.0 s
//           to 3.5 s"). The clip itself is never changed: saving makes a new one.
// A key is posed exactly like the pose editor poses a body (pose-editor.js, embedded): handles
// with two-bone IK, sliders, mirror, pins. Changing the pose where there is no key makes one.
// The body shows the work at the playhead (entities.js view.animPreview), and while paused the
// previous and next keys show as thin figures (onion skin). Undo / redo cover everything.
// Saving sends anim_save (server/session.js): the clip becomes custom/<name> of the registry,
// found by find_animations, playable on every humanoid; "Save & play" also sets it as its clip.

import * as THREE from 'three';
import { isTyping } from './controls.js';
import { hooks } from './interact-api.js';
import { PoseEditor } from './pose-editor.js';
import { poseRig } from './pose-layer.js';
import { FPS, retarget } from './anim-core.js';
import { checkProc, compileProc, procPoseAt, PROC_JOINTS, PROC_LIMITS } from './anim-proc.js';
import { trimMotion, finishEdit, motionPose, layerAt, offsetsBetween, addOffsets, keepTwists, EDIT_LIMITS } from './anim-edit.js';
import { animMotion, rigTarget, hipsTurns } from './anims.js';
import { setAnimLibSend, onAnimLibReply, animLibChanged } from './anim-lib.js';
import { mirrorName, mirrorVec, poseKey, resolvePose } from './posing.js';

const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) if (c != null) n.append(c);
  return n;
};

const UNDO_MAX = 120;
const KEY_CLIP = 'world.animKey';
const SNAPS = [['Snap off', 0], ['Snap 1 frame', 1 / FPS], ['Snap 0.05 s', 0.05], ['Snap 0.1 s', 0.1], ['Snap 0.25 s', 0.25], ['Snap 0.5 s', 0.5]];
const RATES = [0.25, 0.5, 1, 2];
const EASES = [['smooth', 'Smooth'], ['linear', 'Linear'], ['in', 'Ease in'], ['out', 'Ease out'], ['hold', 'Hold']];
const PLANTS = [['both', 'Both'], ['left', 'Left'], ['right', 'Right'], ['none', 'None']];
const EPS = 0.5 / FPS; // a key "at" a time
const r1 = (n) => Math.round(n * 10) / 10 || 0;
const r3 = (n) => Math.round(n * 1000) / 1000 || 0;
const fmt = (t) => (Math.round(t * 100) / 100).toFixed(2);
const UP = new THREE.Vector3(0, 1, 0);

/** Joints some key of a procedural definition sets. */
const usedJoints = (def) => new Set(def.keyframes.flatMap((k) => Object.keys(k.pose ?? {})));

/**
 * A checked definition whose keys are whole poses: every joint any key sets is set in every key
 * (with the value it had there), so posing one key never changes another. Hips likewise.
 */
function fillKeys(def) {
  const used = usedJoints(def);
  const hips = def.keyframes.some((k) => k.hips);
  const keyframes = def.keyframes.map((k) => {
    const at = procPoseAt(def, k.t);
    const pose = {};
    for (const j of PROC_JOINTS) if (used.has(j)) pose[j] = k.pose?.[j] ? [...k.pose[j]] : at.pose[j] ?? [0, 0, 0];
    return { t: k.t, pose, ...(hips ? { hips: k.hips ? [...k.hips] : at.hips ?? [0, 0, 0] } : {}), ...(k.easing ? { easing: k.easing } : {}) };
  });
  return { ...def, keyframes };
}

export class AnimEditor {
  constructor({ scene, camera, controls, notify = () => {}, send = () => {} }) {
    this.camera = camera;
    this.controls = controls;
    this.notify = notify;
    this.send = send;
    setAnimLibSend(send); // (one's own animations, anim-lib.js: their answers come back through onSaved)
    this.docs = new Map(); // entity id -> its draft (kept while the page is open)
    this.doc = null; // the draft being edited, or null
    this.target = null;
    this.time = 0; // the playhead, seconds of the clip being made
    this.playing = false;
    this.loopPlay = true;
    this.rate = 1;
    this.snap = 1 / FPS;
    this.version = 0; // every change counts up; the preview is made again when it moved
    this.built = { version: -1, rig: null, view: null, at: 0, ms: 0 };
    this.clip = null;
    this.pre = null; // edit: { key, motion } the trimmed base (anim-edit.js trimMotion)
    this.ghosts = this.#ghostLines();
    for (const g of this.ghosts) scene.add(g);
    // The key poser: handles, IK and sliders of the pose editor, on the key at the playhead.
    this.keyPoser = new PoseEditor({ scene, camera, controls, notify, send });
    this.keyTarget = {
      id: 'animate',
      embed: true,
      name: '',
      base: () => this.#headPose(),
      inst: () => this.target?.view()?.poseInst?.() ?? null,
      preview: (p) => this.#posed(p),
      push: () => this.#beginPose(),
      undo: () => this.undo(),
      redo: () => this.redo(),
      pins: () => this.#pins(),
      setPins: (p) => this.#setPins(p),
    };
    addEventListener('keydown', (e) => this.#key(e), true);
    // While playing (no handles) the mouse still orbits the body instead of grabbing mouse look.
    addEventListener('mousedown', (e) => this.#down(e), true);
    addEventListener('mousemove', (e) => this.#move(e), true);
    addEventListener('mouseup', () => (this.orbit = null), true);
    addEventListener('click', (e) => this.doc && e.target === this.controls.dom && e.stopImmediatePropagation(), true);
    addEventListener('resize', () => this.#drawTimeline());
    addEventListener('pointerdown', () => (this.pointerDown = true), true);
    addEventListener('pointerup', () => (this.pointerDown = false), true);
  }

  /** True while a clip is being edited here. */
  get busy() {
    return !!this.doc;
  }

  // ---- the panel ------------------------------------------------------------------------------------

  /** The section content for a target (a new element; the editor keeps it up to date). */
  panel(target) {
    this.box = el('div', { className: 'anim-ed' });
    this.boxTarget = target;
    if (this.target?.id === target.id) this.target = target; // (a fresh target object for the same body)
    this.#draw();
    return this.box;
  }

  #draw() {
    const box = this.box;
    const t = this.boxTarget;
    if (!box || !t) return;
    const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
    const chip = (text, title, fn, { on = false, cls = '', disabled = false } = {}) => {
      const b = el('button', { textContent: text, title, className: `${on ? 'on' : ''} ${cls}`.trim(), disabled });
      b.addEventListener('click', (ev) => (b.blur(), fn(ev)));
      return b;
    };
    const editing = this.doc && this.target?.id === t.id;
    if (!editing) return this.#drawClosed(box, t, sub, chip);
    const d = this.doc;
    const proc = d.kind === 'proc';
    const S = proc ? d.def : d.edit;
    const full = S.mask !== 'upper';
    // (a change from the panel: the key poser takes the pose there again, e.g. a new mask)
    const mut = (fn) => () => (this.#snapshot(), fn(), this.#changed(), this.keyPoser.reload(), this.#draw());
    const num = (value, { min, max, step, width = 64, title = '' }, onSet) => {
      const input = el('input', { type: 'number', value, min, max, step, title, className: 'anim-num' });
      input.style.width = `${width}px`;
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') input.blur();
      });
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (Number.isFinite(v)) onSet(Math.min(max, Math.max(min, v)));
        this.#draw();
      });
      return input;
    };
    const parts = [];
    // What is being made
    parts.push(el('div', { className: 'f-anim-now' }, [
      el('b', { textContent: 'Animating: ' }),
      el('span', { textContent: proc ? `${d.src ? `keys of "${d.src.name}"` : 'new hand-made animation'}` : `an edit of "${d.base.meta.name}" (it stays as it is)` }),
      el('span', { className: 'anim-dirty', textContent: this.#dirty() ? ' · not saved' : d.savedAs ? ` · saved as ${d.savedAs}` : '' }),
    ]));
    parts.push(el('div', { className: 'f-chips' }, [
      chip('Whole body', 'The clip moves the whole body', mut(() => delete S.mask), { on: full }),
      chip('Upper body', 'Only the spine, arms and head: over whatever the legs do (idle, walk)', mut(() => (S.mask = 'upper')), { on: !full }),
      chip(`${S.loop ? '✓' : '✗'} Loop`, 'Loops: the end eases back into the start', mut(() => {
        S.loop = !S.loop;
        if (!proc) S.in_place = S.loop;
        this.loopPlay = S.loop;
      }), { on: S.loop }),
    ]));
    if (proc) {
      const D = S.duration;
      parts.push(el('div', { className: 'anim-row' }, [
        el('span', { textContent: 'Length' }),
        num(D, { min: PROC_LIMITS.duration[0], max: PROC_LIMITS.duration[1], step: 0.1, title: 'Seconds. Keys keep their times; keys past the end move to it.' }, (v) => {
          this.#snapshot();
          S.duration = r3(v);
          for (const k of S.keyframes) k.t = Math.min(k.t, S.duration);
          this.time = Math.min(this.time, S.duration);
          this.#changed();
        }),
        el('span', { textContent: 's · speed' }),
        ...[[2, '×2'], [1.25, '×1.25'], [0.8, '×0.8'], [0.5, '×½']].map(([f, label]) => chip(label, `${f > 1 ? 'Faster' : 'Slower'}: every key and the length scaled`, mut(() => {
          const nd = Math.min(PROC_LIMITS.duration[1], Math.max(PROC_LIMITS.duration[0], S.duration / f));
          const k = nd / S.duration;
          S.duration = r3(nd);
          for (const key of S.keyframes) key.t = r3(key.t * k);
          this.time *= k;
        }))),
      ]));
      parts.push(el('div', { className: 'anim-row' }, [
        el('span', { textContent: 'Planted feet', title: 'Feet that stay put while the hips move (a bounce bends the knees)' }),
        ...PLANTS.map(([k, label]) => chip(label, k === 'none' ? 'No foot stays put: the hips stay in place instead (kicks, jumps)' : `${label} stay where they are`, mut(() => (S.plant = k)), { on: S.plant === k })),
        chip(`${S.ground ? '✓' : '✗'} Ground`, 'The body height follows the legs: bend the knees and it squats', mut(() => (S.ground = !S.ground)), { on: S.ground }),
      ]));
    } else {
      const B = d.base.meta.duration;
      parts.push(el('div', { className: 'anim-row' }, [
        el('span', { textContent: 'Part' }),
        num(S.in, { min: 0, max: B, step: 0.05, title: 'Start, seconds of the original clip' }, (v) => this.#setRange(v, null)),
        el('span', { textContent: 'to' }),
        num(S.out ?? B, { min: 0, max: B, step: 0.05, title: 'End, seconds of the original clip' }, (v) => this.#setRange(null, v)),
        el('span', { textContent: `s of ${fmt(B)}` }),
        chip('Whole', 'The whole clip', () => this.#setRange(0, B)),
      ]));
      parts.push(el('div', { className: 'anim-row' }, [
        el('span', { textContent: 'Speed' }),
        num(S.speed, { min: EDIT_LIMITS.speed[0], max: EDIT_LIMITS.speed[1], step: 0.05, title: '1 = as recorded, 2 = twice as fast' }, (v) => this.#setSpeed(v)),
        ...[[0.5, '½'], [0.75, '¾'], [1, '1'], [1.25, '1¼'], [1.5, '1½'], [2, '2']].map(([v, label]) => chip(`${label}×`, `Speed ${v}`, () => this.#setSpeed(v), { on: Math.abs(S.speed - v) < 1e-3 })),
      ]));
      parts.push(el('div', { className: 'f-chips' }, [
        chip('⇋ Mirror', 'Left and right swapped', mut(() => (S.mirror = !S.mirror)), { on: S.mirror }),
        chip('In place', 'No net travel over the part (a loop stays where it is)', mut(() => (S.in_place = !S.in_place)), { on: S.in_place }),
      ]));
    }
    // The key at the playhead
    const keys = this.#keys();
    const ki = this.#keyIndexAt(this.time);
    if (ki >= 0) {
      const k = keys[ki];
      const ease = k.easing ?? (proc ? S.easing : S.layer?.easing ?? 'smooth');
      parts.push(sub(proc ? `Key ${ki + 1} of ${keys.length} at ${fmt(this.time)} s` : `Offset key ${ki + 1} of ${keys.length} at ${fmt(this.time)} s (${fmt(k.t)} s of the original)`));
      parts.push(el('div', { className: 'anim-row' }, [
        el('span', { textContent: 'Arrive', title: 'How the motion reaches this key from the one before' }),
        ...EASES.map(([e, label]) => chip(label, e === 'hold' ? 'The pose before holds, then this one comes at once' : `${label} into this key`, mut(() => (k.easing = e)), { on: ease === e })),
      ]));
      parts.push(el('div', { className: 'f-chips' }, [
        chip('⧉ Duplicate', 'A copy of this key a little later (Ctrl+D)', () => this.duplicateKey()),
        chip('✕ Delete', 'Delete this key (Del)', () => this.deleteKey(), { disabled: proc && keys.length < 2 }),
        chip('⇋ Mirror key', 'This key with left and right swapped', () => this.mirrorKey()),
        chip('Copy key', 'Copy this pose (Ctrl+C)', () => this.copyKey()),
        chip('Paste key', 'The copied pose here (Ctrl+V)', () => this.pasteKey(), { disabled: !localStorage.getItem(KEY_CLIP) }),
        ...(!proc ? [chip('No offset', 'This key adds nothing (where a change starts or ends)', mut(() => ((k.pose = {}), delete k.hips)))] : []),
      ]));
    } else if (!this.playing) {
      parts.push(sub(proc ? `No key at ${fmt(this.time)} s: posing the body here makes one (or + Key, K).` : `No offset key at ${fmt(this.time)} s: posing the body here adds one. Offsets hold before the first and after the last key, so give a change keys with no offset where it starts and ends.`));
      parts.push(el('div', { className: 'f-chips' }, [
        chip('＋ Key here', 'A key at the playhead with the pose there now (K)', () => this.addKey()),
        chip('Paste key', 'The copied pose here, as a new key (Ctrl+V)', () => this.pasteKey(), { disabled: !localStorage.getItem(KEY_CLIP) }),
      ]));
    }
    // The poser (only while paused: handles on the body)
    this.poserBox = this.keyPoser.panel(this.keyTarget);
    parts.push(this.poserBox);
    // Save
    const name = el('input', { type: 'text', value: d.name, maxLength: 40, placeholder: 'Name, e.g. "bounce"' });
    name.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') this.save(true);
    });
    name.addEventListener('input', () => (d.name = name.value));
    this.nameInput = name;
    parts.push(sub('Save as a clip: every humanoid can play it, and the assistant can find and change it'));
    parts.push(el('div', { className: 'f-search anim-save' }, [name]));
    parts.push(el('div', { className: 'f-chips pose-commit' }, [
      chip('💾 Save & play', 'Save, play it on this body (everyone sees it) and close the editor', () => this.save(true), { cls: 'f-move' }),
      chip('Save', 'Save and keep editing', () => this.save(false)),
      chip('Close', 'Stop editing (the draft is kept until you reload the page)', () => this.close()),
      chip('Discard', 'Throw this draft away', () => this.close(true)),
    ]));
    this.statusEl = el('div', { className: 'f-note f-sub', textContent: this.status ?? '' });
    parts.push(this.statusEl);
    box.replaceChildren(...parts);
  }

  /** Not editing: new, edit what it plays, a draft, or open any clip. */
  #drawClosed(box, t, sub, chip) {
    const e = t.entity();
    const clip = typeof e?.clip === 'string' && e.clip ? e.clip : null;
    const v = t.view();
    const own = clip && v?.clipNames?.includes(clip) && !clip.includes('/');
    const draft = this.docs.get(t.id);
    const results = el('div', { className: 'f-anims' });
    const input = el('input', { type: 'search', placeholder: 'Open a clip to fix: dance, wave, twerk…', value: this.query ?? '' });
    let timer = null;
    const run = () => {
      const q = input.value.trim();
      this.query = q;
      if (!q) return void results.replaceChildren();
      fetch(`/api/anims/find?q=${encodeURIComponent(q)}&limit=12`)
        .then((r) => (r.ok ? r.json() : []))
        .then((list) => {
          if (this.query !== q) return;
          results.replaceChildren(...(list.length
            ? list.map((p) => el('button', { className: 'f-anim', title: `Edit ${p.name} (${p.id})`, onclick: () => this.open(t, { from: p.id }) }, [
                el('span', { textContent: p.name }),
                el('span', { className: 'f-anim-meta', textContent: `${p.seconds} s · ${p.edit_of ? 'edit' : !p.recorded && (p.library === 'custom' || p.library === 'builtin') ? 'keys' : 'recorded'}` }),
              ]))
            : [sub(`Nothing in the library for "${q}".`)]));
        })
        .catch(() => {});
    };
    input.addEventListener('input', () => (clearTimeout(timer), (timer = setTimeout(run, 300))));
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') clearTimeout(timer), run();
    });
    if (this.query) setTimeout(run, 0);
    box.replaceChildren(
      sub('Make an animation by hand (poses at times on a timeline), or fix any clip: trim, speed, loop, mirror, adjust moments of it.'),
      el('div', { className: 'f-chips' }, [
        chip('✎ New animation', 'Start from its pose now: pose keys along a timeline', () => this.open(t, {}), { cls: 'f-move' }),
        ...(clip && !own ? [chip('✎ Edit what it plays', `Open ${clip} in the editor (the clip stays as it is; saving makes a new one)`, () => this.open(t, { from: clip }))] : []),
        ...(draft ? [chip('↺ Back to the draft', `${draft.name}: not saved yet`, () => this.open(t, { draft }))] : []),
      ]),
      el('div', { className: 'f-search' }, [input]),
      results,
    );
  }

  #status(text) {
    this.status = text;
    if (this.statusEl) this.statusEl.textContent = text;
  }

  // ---- opening and closing ----------------------------------------------------------------------------

  /**
   * Starts editing on a target: { from: a registry id or name } opens that clip, { draft } goes
   * back to a draft, {} starts a new animation from the body's pose now.
   */
  async open(target, { from = null, draft = null } = {}) {
    if (this.doc && this.target?.id !== target.id) this.close();
    if (hooks.poser?.busy) hooks.poser.stop(); // (one editor on the body at a time)
    const token = (this.opening = {});
    let doc = draft;
    if (!doc && from) {
      this.#status('Loading the clip…');
      const got = await animMotion(from).catch(() => null);
      if (this.opening !== token) return;
      if (!got) return void this.notify(`Could not load "${from}".`);
      doc = await this.#docOf(got);
      if (!doc || this.opening !== token) return;
    }
    if (!doc) doc = this.#newDoc(target);
    this.keyPoser.stop();
    this.target = target;
    this.boxTarget = target;
    this.doc = doc;
    this.docs.set(target.id, doc);
    this.time = Math.min(doc.time ?? 0, this.#dur());
    // (a clip opened as it is counts as unchanged until something changes)
    if (doc.src && doc.savedState === undefined) doc.savedState = this.#state().replace(/,"time":[^,}]*\}$/, '}');
    this.posedAt = null;
    this.playing = false;
    this.loopPlay = (doc.kind === 'proc' ? doc.def.loop : doc.edit.loop) !== false;
    this.pre = null;
    this.clip = null;
    this.built = { version: -1, rig: null, view: null, at: 0, ms: 0 };
    this.#status('');
    document.exitPointerLock?.();
    document.body.classList.add('animating');
    this.#timelineOn();
    this.#changed();
    this.#draw();
    // (on a character the panel is long: the editor comes into view)
    this.box?.closest('.f-section')?.scrollIntoView({ block: 'start' });
  }

  /** A draft from a clip of the registry ({ meta, motion }). */
  async #docOf({ meta, motion }) {
    const shortName = (s) => s.replace(/\s*\(.*$/, '').slice(0, 34);
    if (meta.proc) {
      let def;
      try {
        def = fillKeys(checkProc(meta.proc));
      } catch (err) {
        this.notify(`That clip does not open: ${err.message}`);
        return null;
      }
      return { kind: 'proc', name: meta.id.startsWith('custom/') ? meta.name : `${shortName(meta.name)} 2`, src: { id: meta.id, name: meta.name }, def, undo: [], redo: [] };
    }
    if (meta.edit) {
      // An edit: its own base, with the edit's settings and layer.
      const got = await animMotion(meta.edit.base).catch(() => null);
      if (!got) {
        this.notify(`The clip it edits (${meta.edit.base}) is not there.`);
        return null;
      }
      return { kind: 'edit', name: meta.name, src: { id: meta.id, name: meta.name }, base: got, edit: { layer: { easing: 'smooth', keyframes: [] }, ...structuredClone(meta.edit) }, undo: [], redo: [] };
    }
    const edit = { base: meta.id, in: 0, out: +meta.duration.toFixed(3), speed: 1, loop: !!meta.loop, in_place: !!meta.loop, mirror: false, layer: { easing: 'smooth', keyframes: [] } };
    return { kind: 'edit', name: `${shortName(meta.name)} edit`, src: { id: meta.id, name: meta.name }, base: { meta, motion }, edit, undo: [], redo: [] };
  }

  /** A new animation: two seconds, looping, one key with the pose it holds now (or standing). */
  #newDoc(target) {
    const held = resolvePose(target.entity()?.pose);
    const pose = { ...(held?.joints ?? {}) };
    const def = { duration: 2, loop: true, easing: 'smooth', plant: 'both', ground: true, ...(held?.mask === 'upper' ? { mask: 'upper' } : {}), keyframes: [{ t: 0, pose, ...(held?.hips ? { hips: [...held.hips] } : {}) }] };
    return { kind: 'proc', name: 'my animation', src: null, def, undo: [], redo: [] };
  }

  /** Stops editing: the body goes back to what it plays. discard: the draft goes too. */
  close(discard = false) {
    const d = this.doc;
    if (!d) return;
    d.time = this.time;
    if (discard) this.docs.delete(this.target.id);
    else if (this.#dirty()) this.notify(`"${d.name}" is not saved: Animate → Back to the draft continues it (until you reload).`);
    this.keyPoser.stop();
    const v = this.target?.view();
    if (v) {
      v.animPreview = null;
      if (v.posePreview === null) v.posePreview = undefined;
    }
    this.doc = null;
    this.playing = false;
    this.opening = null;
    this.orbit = null;
    for (const g of this.ghosts) g.visible = false;
    document.body.classList.remove('animating');
    this.tl?.remove();
    this.tl = null;
    this.#draw();
  }

  // ---- the document ------------------------------------------------------------------------------------

  /** Length of the clip being made (s). */
  #dur() {
    const d = this.doc;
    if (!d) return 1;
    if (d.kind === 'proc') return d.def.duration;
    const e = d.edit, B = d.base.meta.duration;
    return Math.max(1 / FPS, (Math.min(e.out ?? B, B) - Math.min(e.in, B)) / e.speed);
  }

  /** The keys, each with its time on the timeline: [{ ...key, time }] (live objects for procedural keys). */
  #keys() {
    const d = this.doc;
    if (!d) return [];
    if (d.kind === 'proc') return d.def.keyframes.map((k) => Object.assign(k, { time: k.t }));
    return (d.edit.layer?.keyframes ?? []).map((k) => Object.assign(k, { time: (k.t - d.edit.in) / d.edit.speed }));
  }

  #keyIndexAt(t) {
    return this.#keys().findIndex((k) => Math.abs(k.time - t) < EPS);
  }

  /** A timeline time as the time stored on a key (procedural: the same; edit: seconds of the original). */
  #keyTime(t) {
    const d = this.doc;
    return d.kind === 'proc' ? r3(t) : r3(d.edit.in + t * d.edit.speed);
  }

  #keyList() {
    const d = this.doc;
    if (d.kind === 'proc') return d.def.keyframes;
    d.edit.layer ??= { easing: 'smooth', keyframes: [] };
    return d.edit.layer.keyframes;
  }

  #sortKeys() {
    this.#keyList().sort((a, b) => a.t - b.t);
  }

  /** What the undo history keeps. */
  #state() {
    const d = this.doc;
    const strip = (keys) => keys.map(({ time, ...k }) => k);
    if (d.kind === 'proc') return JSON.stringify({ def: { ...d.def, keyframes: strip(d.def.keyframes) }, time: this.time });
    return JSON.stringify({ edit: { ...d.edit, layer: d.edit.layer ? { ...d.edit.layer, keyframes: strip(d.edit.layer.keyframes) } : undefined }, time: this.time });
  }

  /** Remembers the state before a change. */
  #snapshot() {
    const d = this.doc;
    if (!d) return;
    d.undo.push(this.#state());
    if (d.undo.length > UNDO_MAX) d.undo.shift();
    d.redo.length = 0;
  }

  #restore(text) {
    const d = this.doc;
    const s = JSON.parse(text);
    if (s.def) d.def = s.def;
    if (s.edit) d.edit = s.edit;
    this.time = Math.min(s.time ?? this.time, this.#dur());
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  undo() {
    const d = this.doc;
    if (!d?.undo.length) return;
    d.redo.push(this.#state());
    this.#restore(d.undo.pop());
  }

  redo() {
    const d = this.doc;
    if (!d?.redo.length) return;
    d.undo.push(this.#state());
    this.#restore(d.redo.pop());
  }

  /** After every change of the document. */
  #changed() {
    this.version++;
    this.head = null;
    this.ghostAt = null;
    this.#drawTimeline();
    if (this.statusEl) {
      const dirty = this.box?.querySelector('.anim-dirty');
      if (dirty) dirty.textContent = this.#dirty() ? ' · not saved' : this.doc?.savedAs ? ` · saved as ${this.doc.savedAs}` : '';
    }
  }

  #dirty() {
    const d = this.doc;
    return !!d && (d.savedState === undefined || d.savedState !== this.#state().replace(/,"time":[^,}]*\}$/, '}'));
  }

  #setRange(tin, tout) {
    const d = this.doc;
    const e = d.edit, B = d.base.meta.duration;
    this.#snapshot();
    const a = tin ?? e.in, b = tout ?? e.out ?? B;
    e.in = r3(Math.max(0, Math.min(B - 0.1, a)));
    e.out = r3(Math.max(e.in + 0.1, Math.min(B, b)));
    this.time = Math.min(this.time, this.#dur());
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  #setSpeed(v) {
    const e = this.doc.edit;
    this.#snapshot();
    const t0 = e.in + this.time * e.speed; // the same moment of the clip stays under the playhead
    e.speed = +Math.min(EDIT_LIMITS.speed[1], Math.max(EDIT_LIMITS.speed[0], v)).toFixed(3);
    this.time = Math.max(0, Math.min(this.#dur(), (t0 - e.in) / e.speed));
    this.#changed();
    this.#draw();
  }

  // ---- keys -----------------------------------------------------------------------------------------------

  /** The pose at the playhead, as the pose editor edits it (cached until something changes). */
  #headPose() {
    const d = this.doc;
    if (!d) return null;
    if (this.head && this.head.time === this.time) return this.head.pose;
    let pose;
    if (d.kind === 'proc') {
      const at = procPoseAt(checkedProc(d.def), this.time);
      pose = { joints: at.pose, hips: at.hips ?? [0, 0, 0], mask: d.def.mask === 'upper' ? 'upper' : 'full', ground: d.def.ground !== false };
    } else {
      const pre = this.#pre();
      pose = { ...addOffsets(motionPose(pre, this.time), layerAt(d.edit, this.time)), mask: d.edit.mask === 'upper' ? 'upper' : 'full', ground: true };
    }
    this.head = { time: this.time, pose };
    return pose;
  }

  /** The trimmed base of an edit (anim-edit.js trimMotion), made again when range, speed or mirror change. */
  #pre() {
    const e = this.doc.edit;
    const key = JSON.stringify([e.in, e.out, e.speed, e.mirror]);
    if (this.pre?.key !== key || this.pre.of !== this.doc) this.pre = { key, of: this.doc, motion: trimMotion(this.doc.base.motion, e) };
    return this.pre.motion;
  }

  /** The key at the playhead, made from what is there now if there is none. */
  #keyHere() {
    const i = this.#keyIndexAt(this.time);
    if (i >= 0) return this.#keys()[i];
    return this.#insertKey(this.time);
  }

  /** A new key at time t with the pose (procedural) or offsets (edit) there now. */
  #insertKey(t) {
    const d = this.doc;
    const list = this.#keyList();
    if (list.length >= (d.kind === 'proc' ? PROC_LIMITS.keyframes : EDIT_LIMITS.keyframes)) {
      this.notify('That is as many keys as a clip can have.');
      return null;
    }
    let k;
    if (d.kind === 'proc') {
      const at = procPoseAt(checkedProc(d.def), t);
      k = { t: r3(t), pose: at.pose, ...(at.hips ? { hips: at.hips } : {}) };
    } else {
      const off = layerAt(d.edit, t);
      k = { t: this.#keyTime(t), pose: off.joints, ...(off.hips ? { hips: off.hips } : {}) };
    }
    list.push(k);
    this.#sortKeys();
    return k;
  }

  /** The pose editor starts a change: remember the state, and make a key here if there is none. */
  #beginPose() {
    if (!this.doc) return;
    this.#snapshot();
    if (this.#keyIndexAt(this.time) < 0) {
      this.#insertKey(this.time);
      this.#changed();
      this.redrawSoon = true; // (not now: a slider being dragged would be replaced under the mouse)
    }
  }

  /** The pose editor changed the pose at the playhead: into its key. */
  #posed(p) {
    const d = this.doc;
    if (!d || this.playing || !p) return;
    const before = this.#headPose();
    const raw = poseKey({ ...p, mask: before.mask });
    if (raw === poseKey(before)) return;
    // (the pose editor sends the pose once more when the drag ends: kept as it was made)
    if (!this.keyPoser.drag && raw === this.ikRaw) return;
    this.ikRaw = null;
    const k = this.#keyHere();
    if (!k) return;
    if (d.kind === 'proc') {
      const used = usedJoints(d.def);
      for (const j of Object.keys(p.joints ?? {})) {
        if (used.has(j)) continue;
        // A joint no key set before: the other keys hold it straight (as it was there).
        used.add(j);
        for (const o of d.def.keyframes) if (o !== k) o.pose[j] ??= [0, 0, 0];
      }
      k.pose = {};
      for (const j of PROC_JOINTS) if (used.has(j)) k.pose[j] = (p.joints[j] ?? [0, 0, 0]).map(r1);
      // With planted feet the legs already hold where the hips went sideways and forward (the
      // pose editor bent them to keep the feet): the clip puts the hips there from the legs
      // (anim-proc.js plant), so only the height stays an offset. Without, the hips carry the body.
      const h = p.hips ? [...p.hips] : [0, 0, 0];
      if (d.def.plant !== 'none') h[0] = h[2] = 0;
      const hips = h.some((v) => Math.abs(v) >= 0.0005);
      if (hips || d.def.keyframes.some((o) => o.hips)) {
        for (const o of d.def.keyframes) o.hips ??= [0, 0, 0];
        k.hips = h.map(r3);
      }
    } else {
      // A handle drag (two-bone IK) keeps the recorded twist of each limb: only where it points changes.
      const dr = this.keyPoser.drag;
      if (dr && !dr.shift && ['hand', 'elbow', 'foot', 'knee', 'hips'].includes(dr.h.kind)) {
        this.ikRaw = raw;
        p = keepTwists(before, p);
      }
      const off = offsetsBetween(motionPose(this.#pre(), this.time), p);
      k.pose = off.joints;
      if (off.hips) k.hips = off.hips;
      else delete k.hips;
    }
    this.#changed();
    this.head = { time: this.time, pose: { ...p, joints: { ...p.joints } } };
  }

  #pins() {
    const d = this.doc;
    if (d?.kind !== 'proc') return this.editPins ?? { L: true, R: true };
    const p = d.def.plant;
    return { L: p === 'both' || p === 'left', R: p === 'both' || p === 'right' };
  }

  #setPins(p) {
    const d = this.doc;
    if (d?.kind !== 'proc') return void (this.editPins = { ...p });
    this.#snapshot();
    d.def.plant = p.L && p.R ? 'both' : p.L ? 'left' : p.R ? 'right' : 'none';
    this.#changed();
    this.#draw();
  }

  /** A key at the playhead now (K). */
  addKey() {
    if (!this.doc || this.#keyIndexAt(this.time) >= 0) return;
    this.#snapshot();
    this.#insertKey(this.time);
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  deleteKey() {
    const d = this.doc;
    const i = this.#keyIndexAt(this.time);
    if (!d || i < 0) return;
    if (d.kind === 'proc' && d.def.keyframes.length < 2) return void this.notify('A clip keeps at least one key.');
    this.#snapshot();
    this.#keyList().splice(i, 1);
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  /** A copy of the key at the playhead, a little later (the playhead goes with it). */
  duplicateKey() {
    const keys = this.#keys();
    const i = this.#keyIndexAt(this.time);
    if (i < 0) return;
    const D = this.#dur();
    const step = Math.max(this.snap || 0, 0.25);
    let t = Math.min(D, keys[i].time + step);
    if (keys[i + 1] && t >= keys[i + 1].time - EPS) t = (keys[i].time + keys[i + 1].time) / 2;
    if (Math.abs(t - keys[i].time) < 2 * EPS) return void this.notify('No room for a copy right after this key.');
    this.#snapshot();
    const { time, ...copy } = structuredClone(keys[i]);
    copy.t = this.#keyTime(t);
    this.#keyList().push(copy);
    this.#sortKeys();
    this.time = t;
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  /** The key at the playhead with left and right swapped (its offsets, for an edit). */
  mirrorKey() {
    const i = this.#keyIndexAt(this.time);
    if (i < 0) return;
    this.#snapshot();
    const k = this.#keys()[i];
    const pose = {};
    for (const [j, v] of Object.entries(k.pose ?? {})) pose[mirrorName(j)] = mirrorVec(v);
    k.pose = pose;
    if (k.hips) k.hips = [-k.hips[0] || 0, k.hips[1], k.hips[2]];
    this.#changed();
    this.keyPoser.reload();
    this.#draw();
  }

  /** Copies the pose at the playhead (and, in an edit, its offsets). */
  copyKey() {
    const d = this.doc;
    if (!d) return;
    const pose = this.#headPose();
    const clip = { pose: { joints: pose.joints, hips: pose.hips }, ...(d.kind === 'edit' ? { offsets: layerAt(d.edit, this.time) } : {}) };
    localStorage.setItem(KEY_CLIP, JSON.stringify(clip));
    this.notify('Key copied: move the playhead and Paste key.');
    this.#draw();
  }

  /** Pastes a copied key at the playhead: an edit's offsets go on as offsets, else the pose. */
  pasteKey() {
    const d = this.doc;
    let c = null;
    try {
      c = JSON.parse(localStorage.getItem(KEY_CLIP) ?? 'null');
    } catch {}
    if (!d || !c?.pose) return void this.notify('Nothing to paste: Copy key first.');
    this.#snapshot();
    const k = this.#keyHere();
    if (!k) return;
    if (d.kind === 'edit') {
      const off = c.offsets ?? offsetsBetween(motionPose(this.#pre(), this.time), c.pose);
      k.pose = structuredClone(off.joints ?? {});
      if (off.hips) k.hips = [...off.hips];
      else delete k.hips;
      this.#changed();
    } else {
      this.head = null;
      this.#posed({ joints: c.pose.joints, hips: c.pose.hips, mask: d.def.mask === 'upper' ? 'upper' : 'full' });
    }
    this.keyPoser.reload();
    this.#draw();
  }

  /** Moves the key that was at time `from` to time `to` (a drag on the timeline). */
  #retime(k, to) {
    const D = this.#dur();
    to = Math.max(0, Math.min(D, to));
    // (two keys never share a time)
    if (this.#keys().some((o) => o !== k && Math.abs(o.time - to) < EPS)) return false;
    k.t = this.#keyTime(to);
    k.time = to;
    this.#sortKeys();
    this.time = to;
    this.#changed();
    return true;
  }

  // ---- saving ---------------------------------------------------------------------------------------------

  /** The definition to save: a procedural clip (joints no key moves left out), or the edit. */
  #out() {
    const d = this.doc;
    const strip = (k) => {
      const { time, ...rest } = k;
      return rest;
    };
    if (d.kind === 'proc') {
      const def = structuredClone({ ...d.def, keyframes: d.def.keyframes.map(strip) });
      const moving = new Set();
      for (const k of def.keyframes) for (const [j, v] of Object.entries(k.pose ?? {})) if (v.some((x) => Math.abs(x) >= 0.05)) moving.add(j);
      for (const k of def.keyframes) {
        for (const j of Object.keys(k.pose ?? {})) if (!moving.has(j)) delete k.pose[j];
        else k.pose[j] = k.pose[j].map(r1);
      }
      if (def.keyframes.every((k) => !k.hips || k.hips.every((v) => Math.abs(v) < 0.0005))) for (const k of def.keyframes) delete k.hips;
      return def;
    }
    const e = structuredClone({ ...d.edit, layer: d.edit.layer ? { ...d.edit.layer, keyframes: (d.edit.layer.keyframes ?? []).map(strip) } : undefined });
    if (!e.layer?.keyframes?.length) delete e.layer;
    return e;
  }

  /** Sends the clip to the server (anim_save); play: then it plays on the body and the editor closes. */
  save(play = false) {
    const d = this.doc;
    if (!d) return;
    const name = String(this.nameInput?.value ?? d.name).trim();
    if (!/\p{L}/u.test(name)) return void this.#status('Give it a name with letters first.');
    d.name = name;
    const rid = Math.random().toString(36).slice(2, 10);
    const def = this.#out();
    const kind = d.kind === 'proc' ? 'proc' : 'edit';
    if (kind === 'proc') {
      try {
        checkProc(def);
      } catch (err) {
        return void this.#status(`Not saved: ${err.message}`);
      }
    }
    this.pending = { rid, play, state: this.#state().replace(/,"time":[^,}]*\}$/, '}'), doc: d };
    this.send({ t: 'anim_save', rid, kind, def: { ...def, name, description: d.src ? `${name}: made from ${d.src.name} in the animation editor` : `${name}: made by hand in the animation editor` } });
    this.#status('Saving…');
  }

  /** The server's answer to a save (main.js: anim_saved); answers to anim-lib.js requests carry an op. */
  onSaved(m) {
    if (m.op) return void onAnimLibReply(m);
    const p = this.pending;
    if (!p || m.rid !== p.rid) return;
    this.pending = null;
    if (m.error) {
      this.#status(`Not saved: ${m.error}`);
      return void this.notify(`Animation not saved: ${m.error}`);
    }
    p.doc.savedAs = m.id;
    p.doc.savedState = p.state;
    this.boxTarget?.saved?.(m);
    animLibChanged(); // (My animations lists it)
    if (p.play && this.doc === p.doc) {
      const t = this.target;
      this.close();
      t?.applyClip(m);
      this.notify(`Saved "${m.name}" (${m.id}) and playing it. Everyone sees it; any humanoid can play it, and the assistant finds it by name.`);
    } else {
      this.#status(`Saved as ${m.id}.`);
      this.notify(`Saved "${m.name}" as ${m.id}. Play it from the Animation section, or ask the assistant for it by name.`);
      this.#changed();
    }
  }

  // ---- per frame -------------------------------------------------------------------------------------------

  update(dt) {
    const d = this.doc;
    if (!d) return;
    const t = this.target;
    const v = t?.view();
    if (!v) return void this.close(); // (removed)
    if (hooks.poser?.busy) return void this.close(); // the pose editor took the body
    // Playback
    if (this.playing) {
      const D = this.#dur();
      this.time += dt * this.rate;
      if (this.time >= D) {
        if (this.loopPlay) this.time %= D;
        else {
          this.time = D;
          this.playing = false;
          this.#draw();
        }
      }
      this.head = null;
      this.#drawTimeline();
    }
    // The preview: made again after a change (while a handle is dragged, at most every few frames
    // for a long clip) and when the body was rebuilt.
    const inst = v.poseInst?.();
    const rig = inst ? rigTarget(inst) : null;
    if (rig) {
      const b = this.built;
      const stale = b.version !== this.version || b.rig !== rig.key || b.view !== v;
      const gap = this.keyPoser.drag || this.dragKey || this.dragSrc || this.pointerDown ? Math.min(250, Math.max(30, b.ms * 3)) : 0;
      if (stale && (b.rig !== rig.key || b.view !== v || performance.now() - b.at >= gap)) this.#build(rig, v);
    }
    if (this.clip) {
      v.animPreview ??= {};
      Object.assign(v.animPreview, { clip: this.clip, time: Math.min(this.time, this.clip.duration), mask: this.clipMask });
      if (v.posePreview === undefined) v.posePreview = null; // (no held pose over the preview)
    }
    // Handles on the key while paused
    const want = !this.playing && !this.scrubbing && !!this.clip;
    if (want && !this.keyPoser.busy) this.keyPoser.start(this.keyTarget);
    else if (!want && this.keyPoser.busy) this.keyPoser.stop();
    if (this.keyPoser.busy && this.posedAt !== this.time) {
      this.posedAt = this.time;
      this.keyPoser.reload();
    }
    if (this.redrawSoon && !this.pointerDown) {
      this.redrawSoon = false;
      this.#draw();
    }
    this.#ghostsUpdate(v);
    this.keyPoser.update();
  }

  /** The preview clip on this body's rig. */
  #build(rig, v) {
    const d = this.doc;
    const t0 = performance.now();
    let motion;
    try {
      motion = d.kind === 'proc' ? compileProc(checkedProc(d.def)) : finishEdit(this.#pre(), d.edit);
    } catch (err) {
      this.#status(`Cannot play this: ${err.message}`);
      this.built.version = this.version;
      return;
    }
    const clip = retarget(motion, rig.tgt, 'animate', rig.base);
    const mask = (d.kind === 'proc' ? d.def.mask : d.edit.mask) === 'upper' ? 'upper' : 'full';
    clip.userData = { mask, ...(mask === 'upper' ? { hips: hipsTurns(motion) } : {}) };
    this.clip = clip;
    this.clipMask = mask;
    this.ghostAt = null;
    this.built = { version: this.version, rig: rig.key, view: v, at: performance.now(), ms: performance.now() - t0 };
  }

  // ---- onion skin -------------------------------------------------------------------------------------------

  #ghostLines() {
    return ['#5fb4ff', '#ffb35f'].map((color) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
      const line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false }));
      line.renderOrder = 999;
      line.frustumCulled = false;
      line.visible = false;
      line.raycast = () => {};
      return line;
    });
  }

  /** The keys before and after the playhead as stick figures (while paused). */
  #ghostsUpdate(v) {
    const [prevG, nextG] = this.ghosts;
    if (this.playing || !this.clip || this.built.view !== v) {
      prevG.visible = nextG.visible = false;
      return;
    }
    const key = `${this.version}|${this.time}|${this.built.at}`;
    if (this.ghostAt === key) return;
    const keys = this.#keys();
    const before = [...keys].reverse().find((k) => k.time < this.time - EPS && k.time >= -EPS);
    const after = keys.find((k) => k.time > this.time + EPS && k.time <= this.#dur() + EPS);
    const inst = v.poseInst?.();
    const rig = inst && poseRig(inst);
    if (!rig || !v.previewPoseAt) return;
    let ok = true;
    for (const [g, k] of [[prevG, before], [nextG, after]]) {
      g.visible = false;
      if (!k) continue;
      if (!v.previewPoseAt(k.time)) {
        ok = false;
        break;
      }
      this.#stick(g, rig.parts);
      g.visible = true;
    }
    v.previewPoseAt(this.time); // (the body as it is at the playhead again, for the handles)
    if (ok) this.ghostAt = key;
  }

  /** Fills a line set with the skeleton of the parts now. */
  #stick(g, P) {
    const spine = Object.keys(P).filter((k) => /^spine\d+$/.test(k)).sort((a, b) => +a.slice(5) - +b.slice(5));
    const top = spine.length ? spine[spine.length - 1] : 'hips';
    const chains = [['hips', ...spine, 'neck', 'head']];
    for (const s of ['L', 'R']) chains.push([top, 'shoulder' + s, 'upperArm' + s, 'lowerArm' + s, 'hand' + s], ['hips', 'upperLeg' + s, 'lowerLeg' + s, 'foot' + s, 'toe' + s]);
    const pos = g.geometry.attributes.position;
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    let n = 0;
    for (const chain of chains) {
      const bones = chain.map((k) => P[k]).filter(Boolean);
      for (let i = 0; i < bones.length - 1 && n < 31; i++) {
        bones[i].getWorldPosition(a);
        bones[i + 1].getWorldPosition(b);
        pos.setXYZ(n * 2, a.x, a.y, a.z);
        pos.setXYZ(n * 2 + 1, b.x, b.y, b.z);
        n++;
      }
    }
    if (P.head) {
      // a short stroke above the head, so the head's tilt shows
      P.head.getWorldPosition(a);
      const up = UP.clone().applyQuaternion(P.head.getWorldQuaternion(new THREE.Quaternion()));
      b.copy(a).addScaledVector(up, 0.18);
      pos.setXYZ(n * 2, a.x, a.y, a.z);
      pos.setXYZ(n * 2 + 1, b.x, b.y, b.z);
      n++;
    }
    pos.needsUpdate = true;
    g.geometry.setDrawRange(0, n * 2);
  }

  // ---- the timeline ---------------------------------------------------------------------------------------------

  #timelineOn() {
    this.tl?.remove();
    const btn = (text, title, fn, cls = '') => {
      const b = el('button', { textContent: text, title, className: cls });
      b.addEventListener('click', () => (b.blur(), fn()));
      return b;
    };
    this.playBtn = btn('▶', 'Play / pause (Space)', () => this.togglePlay(), 'atl-play');
    this.loopBtn = btn('⟲', 'Loop the playback', () => ((this.loopPlay = !this.loopPlay), this.#tlButtons()));
    this.rateBtns = RATES.map((r) => btn(`${r}×`, `Play at ${r}× speed (preview only)`, () => ((this.rate = r), this.#tlButtons())));
    this.timeEl = el('span', { className: 'atl-time' });
    const snap = el('select', { title: 'Keys and the playhead snap to this step' }, SNAPS.map(([label, s]) => el('option', { value: String(s), textContent: label, selected: Math.abs(s - this.snap) < 1e-6 })));
    snap.addEventListener('change', () => ((this.snap = Number(snap.value)), snap.blur()));
    snap.addEventListener('keydown', (ev) => ev.stopPropagation());
    this.canvas = el('canvas', { className: 'atl-canvas' });
    this.tl = el('div', { id: 'anim-tl' }, [
      el('div', { className: 'atl-bar' }, [
        btn('⏮', 'To the start (Home)', () => this.seek(0)),
        btn('◆◀', 'Previous key ([)', () => this.stepKey(-1)),
        this.playBtn,
        btn('▶◆', 'Next key (])', () => this.stepKey(1)),
        this.loopBtn,
        ...this.rateBtns,
        this.timeEl,
        snap,
        btn('＋ Key', 'A key at the playhead, with the pose there (K)', () => this.addKey()),
        btn('⧉', 'Duplicate the key at the playhead (Ctrl+D)', () => this.duplicateKey()),
        btn('✕', 'Delete the key at the playhead (Del)', () => this.deleteKey()),
        btn('↶', 'Undo (Ctrl+Z)', () => this.undo()),
        btn('↷', 'Redo (Ctrl+Y)', () => this.redo()),
      ]),
      this.canvas,
      el('div', { className: 'atl-help', textContent: 'Click or drag the ruler to scrub · drag a key to move it · double-click the track for a key · drag the handles on the body to pose the key at the playhead · Space play · , . step a frame' }),
    ]);
    document.body.append(this.tl);
    this.canvas.addEventListener('pointerdown', (e) => this.#tlDown(e));
    this.canvas.addEventListener('pointermove', (e) => this.#tlMove(e));
    this.canvas.addEventListener('pointerup', (e) => this.#tlUp(e));
    this.canvas.addEventListener('dblclick', (e) => this.#tlDouble(e));
    this.#tlButtons();
    this.#drawTimeline();
  }

  #tlButtons() {
    if (!this.tl) return;
    this.playBtn.textContent = this.playing ? '⏸' : '▶';
    this.loopBtn.classList.toggle('on', this.loopPlay);
    this.rateBtns.forEach((b, i) => b.classList.toggle('on', RATES[i] === this.rate));
  }

  /** Layout of the canvas rows (css pixels). */
  #rows() {
    const edit = this.doc?.kind === 'edit';
    const pad = 12;
    const W = this.canvas.clientWidth || 600;
    return { W, pad, x0: pad, x1: W - pad, ruler: [0, 18], src: edit ? [20, 34] : null, track: edit ? [36, 66] : [20, 50], H: edit ? 70 : 54 };
  }

  #x(t) {
    const R = this.#rows();
    return R.x0 + (t / this.#dur()) * (R.x1 - R.x0);
  }

  #t(x) {
    const R = this.#rows();
    return Math.max(0, Math.min(this.#dur(), ((x - R.x0) / (R.x1 - R.x0)) * this.#dur()));
  }

  #snapT(t) {
    return this.snap ? Math.max(0, Math.min(this.#dur(), Math.round(t / this.snap) * this.snap)) : t;
  }

  #drawTimeline() {
    const c = this.canvas;
    if (!c || !this.doc || !this.tl) return;
    const R = this.#rows();
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (c.width !== Math.round(R.W * dpr) || c.height !== Math.round(R.H * dpr)) {
      c.width = Math.round(R.W * dpr);
      c.height = Math.round(R.H * dpr);
      c.style.height = `${R.H}px`;
    }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, R.W, R.H);
    const D = this.#dur();
    // Ruler: a tick every step that leaves room for labels
    const pxs = (R.x1 - R.x0) / D;
    const major = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60].find((s) => s * pxs >= 46) ?? 60;
    const minor = major / (major >= 1 ? 4 : 5);
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'top';
    for (let t = 0; t <= D + 1e-6; t += minor) {
      const x = this.#x(t);
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      g.fillStyle = isMajor ? 'rgba(200,208,239,0.8)' : 'rgba(200,208,239,0.3)';
      g.fillRect(Math.round(x), isMajor ? 9 : 13, 1, isMajor ? 9 : 5);
      if (isMajor) g.fillText(`${+t.toFixed(2)}`, x + 3, 0);
    }
    // Source strip (edit): the whole original clip, the part that plays, the playhead in it
    if (R.src) {
      const e = this.doc.edit, B = this.doc.base.meta.duration;
      const sx = (s) => R.x0 + (s / B) * (R.x1 - R.x0);
      const [y0, y1] = R.src;
      g.fillStyle = 'rgba(255,255,255,0.06)';
      g.fillRect(R.x0, y0, R.x1 - R.x0, y1 - y0);
      const a = sx(e.in), b = sx(e.out ?? B);
      g.fillStyle = 'rgba(127,239,255,0.22)';
      g.fillRect(a, y0, b - a, y1 - y0);
      g.fillStyle = '#7fefff';
      g.fillRect(a - 2, y0 - 1, 4, y1 - y0 + 2);
      g.fillRect(b - 2, y0 - 1, 4, y1 - y0 + 2);
      g.fillStyle = 'rgba(232,236,255,0.75)';
      g.fillText(`original ${fmt(B)} s: part ${fmt(e.in)}–${fmt(e.out ?? B)} s${e.speed !== 1 ? ` at ${e.speed}×` : ''}${e.mirror ? ', mirrored' : ''}`, Math.min(a + 6, R.x1 - 220), y0 + 2);
      const st = e.in + this.time * e.speed;
      g.fillStyle = '#ff6b6b';
      g.fillRect(sx(st) - 0.5, y0, 1, y1 - y0);
    }
    // Key track: segments shaped by how each key is reached, then the keys
    const [k0, k1] = R.track;
    const mid = (k0 + k1) / 2;
    g.fillStyle = 'rgba(255,255,255,0.05)';
    g.fillRect(R.x0, k0, R.x1 - R.x0, k1 - k0);
    const keys = this.#keys();
    const proc = this.doc.kind === 'proc';
    const defEase = proc ? this.doc.def.easing : this.doc.edit.layer?.easing ?? 'smooth';
    const f = { smooth: (u) => u * u * (3 - 2 * u), linear: (u) => u, in: (u) => u * u, out: (u) => 1 - (1 - u) * (1 - u), hold: (u) => (u < 1 ? 0 : 1) };
    g.strokeStyle = 'rgba(127,239,255,0.55)';
    g.lineWidth = 1.5;
    for (let i = 0; i + 1 < keys.length; i++) {
      const a = this.#x(keys[i].time), b = this.#x(keys[i + 1].time);
      const ease = f[keys[i + 1].easing ?? defEase] ?? f.smooth;
      g.beginPath();
      for (let s = 0; s <= 16; s++) {
        const u = s / 16;
        const x = a + (b - a) * u, y = k1 - 6 - ease(u) * (k1 - k0 - 12);
        if (s) g.lineTo(x, y);
        else g.moveTo(x, y);
      }
      g.stroke();
    }
    const at = this.#keyIndexAt(this.time);
    keys.forEach((k, i) => {
      if (k.time < -EPS || k.time > D + EPS) return;
      const x = this.#x(k.time);
      const sel = i === at;
      g.fillStyle = sel ? '#7fefff' : this.hoverKey === k ? '#ffffff' : 'rgba(200,208,239,0.85)';
      g.beginPath();
      g.moveTo(x, mid - 7);
      g.lineTo(x + 6, mid);
      g.lineTo(x, mid + 7);
      g.lineTo(x - 6, mid);
      g.closePath();
      g.fill();
      if ((k.easing ?? defEase) === 'hold') {
        g.fillStyle = '#ffd27f';
        g.fillRect(x - 6, mid + 9, 12, 2);
      }
    });
    if (!keys.length) {
      g.fillStyle = 'rgba(200,208,239,0.6)';
      g.fillText(proc ? 'no keys' : 'no offset keys: drag the handles on the body to add one here', R.x0 + 6, mid - 5);
    }
    // Playhead
    const px = this.#x(Math.min(this.time, D));
    g.fillStyle = '#ff6b6b';
    g.fillRect(px - 0.75, 0, 1.5, R.H);
    g.beginPath();
    g.moveTo(px - 5, 0);
    g.lineTo(px + 5, 0);
    g.lineTo(px, 7);
    g.closePath();
    g.fill();
    if (this.timeEl) this.timeEl.textContent = `${fmt(this.time)} / ${fmt(D)} s`;
  }

  #tlPos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  #keyUnder(x, y) {
    const R = this.#rows();
    if (y < R.track[0] - 2 || y > R.track[1] + 2) return null;
    let best = null, bd = 8;
    for (const k of this.#keys()) {
      const d = Math.abs(this.#x(k.time) - x);
      if (d < bd) (best = k), (bd = d);
    }
    return best;
  }

  #tlDown(e) {
    if (!this.doc) return;
    e.preventDefault();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {}
    const { x, y } = this.#tlPos(e);
    const R = this.#rows();
    this.playing = false;
    this.#tlButtons();
    if (R.src && y >= R.src[0] - 2 && y <= R.src[1] + 2) {
      // The part of the original: drag its start or end
      const E = this.doc.edit, B = this.doc.base.meta.duration;
      const sx = (s) => R.x0 + (s / B) * (R.x1 - R.x0);
      const which = Math.abs(x - sx(E.in)) <= Math.abs(x - sx(E.out ?? B)) ? 'in' : 'out';
      if (Math.abs(x - sx(which === 'in' ? E.in : E.out ?? B)) < 10) {
        this.#snapshot();
        this.dragSrc = { which, B };
        this.scrubbing = true;
      }
      return;
    }
    const k = this.#keyUnder(x, y);
    if (k) {
      this.dragKey = { k, x0: x, moved: false };
      this.seek(k.time);
      return;
    }
    this.scrubbing = true;
    this.seek(this.#snapT(this.#t(x)));
  }

  #tlMove(e) {
    if (!this.doc) return;
    const { x, y } = this.#tlPos(e);
    if (this.dragSrc) {
      const R = this.#rows();
      const s = Math.max(0, Math.min(this.dragSrc.B, ((x - R.x0) / (R.x1 - R.x0)) * this.dragSrc.B));
      const E = this.doc.edit;
      const snapped = this.snap ? Math.round(s / this.snap) * this.snap : s;
      if (this.dragSrc.which === 'in') E.in = r3(Math.min(snapped, (E.out ?? this.dragSrc.B) - 0.1));
      else E.out = r3(Math.max(snapped, E.in + 0.1));
      this.time = Math.min(this.time, this.#dur());
      this.#changed();
      return;
    }
    if (this.dragKey) {
      const dk = this.dragKey;
      if (!dk.moved && Math.abs(x - dk.x0) < 4) return;
      if (!dk.moved) {
        this.#snapshot();
        dk.moved = true;
        this.scrubbing = true;
      }
      this.#retime(dk.k, this.#snapT(this.#t(x)));
      return;
    }
    if (this.scrubbing) return void this.seek(this.#snapT(this.#t(x)));
    const k = this.#keyUnder(x, y);
    if (k !== this.hoverKey) {
      this.hoverKey = k;
      this.canvas.style.cursor = k ? 'ew-resize' : '';
      this.#drawTimeline();
    }
  }

  #tlUp(e) {
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {}
    const changed = this.dragSrc || this.dragKey?.moved;
    this.dragSrc = null;
    this.dragKey = null;
    this.scrubbing = false;
    if (changed) {
      this.keyPoser.reload();
      this.#draw();
    }
  }

  #tlDouble(e) {
    const { x, y } = this.#tlPos(e);
    const R = this.#rows();
    if (y < R.track[0] || y > R.track[1] || this.#keyUnder(x, y)) return;
    this.seek(this.#snapT(this.#t(x)));
    this.addKey();
  }

  // ---- transport ------------------------------------------------------------------------------------------------

  togglePlay() {
    if (!this.doc) return;
    this.playing = !this.playing;
    if (this.playing && this.time >= this.#dur() - 1e-3 && !this.loopPlay) this.time = 0;
    if (!this.playing) this.seek(this.time); // (onto a key if it stopped next to one)
    this.#tlButtons();
    this.#draw();
  }

  /** Moves the playhead (and the handles to the pose there). */
  seek(t) {
    if (!this.doc) return;
    const was = this.#keyIndexAt(this.time);
    this.time = Math.max(0, Math.min(this.#dur(), t));
    // (on a key when that close to it: its pose is the one edited, exactly)
    const k = this.#keys().find((x) => Math.abs(x.time - this.time) < EPS);
    if (k && !this.playing) this.time = Math.max(0, Math.min(this.#dur(), k.time));
    this.head = null;
    this.#drawTimeline();
    // (the panel shows the key at the playhead: drawn again when that is another key)
    if (was !== this.#keyIndexAt(this.time) || !this.scrubbing) this.#draw();
  }

  /** To the previous (-1) or next (+1) key. */
  stepKey(dir) {
    const keys = this.#keys().map((k) => k.time).filter((t) => t >= -EPS && t <= this.#dur() + EPS);
    const t = dir < 0 ? [...keys].reverse().find((x) => x < this.time - EPS) : keys.find((x) => x > this.time + EPS);
    if (t !== undefined) {
      this.playing = false;
      this.#tlButtons();
      this.seek(t);
    }
  }

  #key(e) {
    if (!this.doc || isTyping() || e.target?.tagName === 'SELECT') return;
    const mod = e.ctrlKey || e.metaKey;
    const frame = 1 / FPS;
    if (mod && e.code === 'KeyZ') e.shiftKey ? this.redo() : this.undo();
    else if (mod && e.code === 'KeyY') this.redo();
    else if (mod && e.code === 'KeyC') this.copyKey();
    else if (mod && e.code === 'KeyV') this.pasteKey();
    else if (mod && e.code === 'KeyD') this.duplicateKey();
    else if (mod) return;
    else if (e.code === 'Space') this.togglePlay();
    else if (e.code === 'KeyK') this.addKey();
    else if (e.code === 'Delete' || e.code === 'Backspace') this.deleteKey();
    else if (e.code === 'Home') this.seek(0);
    else if (e.code === 'End') this.seek(this.#dur());
    else if (e.code === 'Comma' || e.code === 'ArrowLeft') (this.playing = false), this.#tlButtons(), this.seek(this.time - frame);
    else if (e.code === 'Period' || e.code === 'ArrowRight') (this.playing = false), this.#tlButtons(), this.seek(this.time + frame);
    else if (e.code === 'BracketLeft') this.stepKey(-1);
    else if (e.code === 'BracketRight') this.stepKey(1);
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // ---- the mouse on the world while playing (no handles): orbit, never mouse look ------------------------------

  #down(e) {
    if (!this.doc || this.keyPoser.busy || e.target !== this.controls.dom || this.controls.locked) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.orbit = { x: e.clientX, y: e.clientY };
  }

  #move(e) {
    if (!this.orbit || !this.doc) return;
    const dx = e.clientX - this.orbit.x, dy = e.clientY - this.orbit.y;
    this.orbit = { x: e.clientX, y: e.clientY };
    const c = this.controls;
    if (c.mode !== 'fly') {
      c.yaw -= dx * 0.005;
      c.pitch = Math.min(1.4, Math.max(-1.4, c.pitch - dy * 0.005));
      return;
    }
    const inst = this.target?.view()?.poseInst?.();
    const rig = inst && poseRig(inst);
    const center = rig?.parts.hips?.getWorldPosition(new THREE.Vector3());
    if (!center) return;
    const cam = this.camera.position;
    const off = cam.clone().sub(center);
    const r = off.length() || 2;
    const yaw = Math.atan2(off.x, off.z) - dx * 0.006;
    const pitch = Math.min(1.35, Math.max(-1.2, Math.asin(Math.min(1, Math.max(-1, off.y / r))) + dy * 0.006));
    cam.set(center.x + r * Math.cos(pitch) * Math.sin(yaw), center.y + r * Math.sin(pitch), center.z + r * Math.cos(pitch) * Math.cos(yaw));
    const dd = center.clone().sub(cam);
    c.yaw = Math.atan2(-dd.x, -dd.z);
    c.pitch = Math.atan2(dd.y, Math.hypot(dd.x, dd.z));
    this.camera.rotation.set(c.pitch, c.yaw, 0);
  }
}

/** A procedural definition as anim-proc.js reads it (checked once per object, cached). */
const checked = new WeakMap();
function checkedProc(def) {
  // (the editor's definitions change in place: checked again when they did)
  const key = JSON.stringify(def, (k, v) => (k === 'time' ? undefined : v));
  const hit = checked.get(def);
  if (hit?.key === key) return hit.def;
  const out = checkProc(def);
  checked.set(def, { key, def: out });
  return out;
}
