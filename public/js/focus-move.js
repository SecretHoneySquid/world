// Focus mode "Move": the focused object follows the crosshair until it is placed.
//
// The object itself is the preview, drawn see-through (and in focus mode's highlight). While it
// moves, entities.js leaves it where it is put (view.placing: no behavior, never put to sleep)
// and physics.js stops drawing a pickup from its body. It stands on whatever the crosshair is on
// (a physics raycast that skips the object itself and what moves by itself; the zone ground
// without physics); aimed at a wall it stands in front of it.
//
//   wheel or Q / E   turn it (15° steps; Shift: 1°)
//   N                pass-through on / off: the crosshair goes through other objects, and it
//                    stands on the floor or ground under it (also inside or under a table)
//   PgUp / PgDn      raise / lower it (5 cm; Shift: 1 cm), over whatever it stands on
//   click or Enter   place it: ONE edit, position (with snap_to_ground the height above the
//                    surface there, as entities.js #placeObject reads it) and rotation_y
//   Esc, right click put it back where it was
//
// Placed freely (pass-through on, or raised / lowered) INTO something solid, its collision goes off
// in the same edit (collide: false, with a note), so nothing can ever push it out (physics.js:
// a pickup becomes a fixed thing, people walk through it); and a creature that moves by itself
// stops (behavior none), so it stays exactly there. Pass-through off, Move is as it always was.
//
// Q (graphics quality), E (use), F (focus), Enter (chat), N, PgUp / PgDn and the wheel (speed /
// zoom) are taken only while something is being moved. After placing, the object is held where it
// was put until the edit comes back, so it does not jump; entities.js then glides it there for
// everyone else.

import * as THREE from 'three';
import { zoneAt } from './zones.js';
import { hooks } from './interact-api.js';
import { isTyping } from './controls.js';

const D2R = Math.PI / 180;
const STEP = 15; // degrees per wheel notch or Q / E press
const FINE = 1; // with Shift
const REACH = 90; // m: farther than this it stays where it was
const HOLD_MS = 4000; // waiting for the placing edit to come back
const LIFT = 0.05, LIFT_FINE = 0.01; // m per PgUp / PgDn (Shift: fine)
const INSIDE_MS = 250; // how often the hint looks at what it would be inside
const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const r2 = (v) => Math.round(v * 100) / 100;

/** The surface an object of entity e snaps onto at x, z (entities.js #placeObject, physics.js placePose). */
export function surfaceUnder(entities, e, x, z) {
  const f = zoneAt(entities.zoneCtx(), x, z);
  return e.zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : e.zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y;
}

export class PlaceMode {
  constructor({ camera, entities, controls, notify = () => {} }) {
    this.camera = camera;
    this.entities = entities;
    this.controls = controls;
    this.notify = notify;
    // { id, view, from: { p, q }, yaw0, yaw, radius, point, swaps, name, label, onPlace, onEnd,
    //   through (pass-through on), lift (m over what it stands on), inside (what it would be in) }
    this.active = null;
    this.holding = null; // placed, waiting for the edit: { id, view, entity, until, from }
    this.eatUntil = 0; // swallow the mouseup / click of the press that placed or cancelled
    this.wheelAt = 0;
    // Capture phase on window: before main.js (Q, F), interact.js (E), hud.js (Enter), scripts.js,
    // controls.js (wheel) and equip.js (clicks). Only while moving.
    addEventListener('keydown', (e) => this.#key(e), true);
    addEventListener('mousedown', (e) => this.#mouse(e), true);
    for (const type of ['mouseup', 'click']) addEventListener(type, (e) => this.#eat(e), true);
    addEventListener('contextmenu', (e) => this.active && e.preventDefault(), true);
    addEventListener('wheel', (e) => this.#wheel(e), { capture: true, passive: false });
  }

  /**
   * Starts moving an object view. name: what the hint calls it; label(id): another object's name
   * (for "inside the table"). onPlace(set) sends the edit; onEnd(placed) after either.
   */
  start(view, { name = 'it', label = () => null, onPlace, onEnd = () => {} }) {
    if (this.active) this.cancel();
    this.#release();
    if (isTyping()) document.activeElement.blur(); // its keys are for moving now
    const root = view.object;
    const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
    const e = view.entity;
    this.active = {
      id: e.id, view, name, label, onPlace, onEnd,
      through: false, lift: 0, inside: null, insideAt: 0,
      // (Euler angles as they were: a pure turn of more than 90° read back from a quaternion
      // comes out as x = z = 180°, which the plain rotation.y writes elsewhere would get wrong.)
      from: { p: root.position.clone(), q: root.quaternion.clone(), r: root.rotation.clone(), upright: Math.abs(root.rotation.x) + Math.abs(root.rotation.z) < 1e-4 },
      yaw0: e.rotation_y ?? 0, yaw: e.rotation_y ?? 0,
      radius: Math.max(0.1, Math.max(size.x, size.z) / 2),
      point: root.position.clone(),
      swaps: ghostLook(root),
      locked: null,
    };
    view.placing = true;
    this.#hint();
  }

  /** Turns the object being moved: dir +1 left (counter-clockwise from above), -1 right. */
  turn(dir, fine = false) {
    const a = this.active;
    if (!a) return;
    if (fine) a.yaw += dir * FINE;
    else a.yaw = Math.round((a.yaw + dir * STEP) / STEP) * STEP;
  }

  /** Pass-through on or off (N): the crosshair goes through other objects to the floor under it. */
  setThrough(on = !this.active?.through) {
    const a = this.active;
    if (!a) return;
    a.through = !!on;
    a.insideAt = 0;
    this.#hint();
  }

  /** Raises (+) or lowers (-) it by dy m over what it stands on (PgUp / PgDn). */
  nudge(dy) {
    const a = this.active;
    if (!a) return;
    a.lift = Math.round((a.lift + dy) * 100) / 100;
    a.insideAt = 0;
    this.#hint();
  }

  /** Puts it down where it is now: one edit. */
  place() {
    const a = this.active;
    if (!a) return;
    const e = a.view.entity;
    const p = this.#spot(a);
    const snap = e.snap_to_ground ?? true;
    const y = snap ? p.y - surfaceUnder(this.entities, e, p.x, p.z) : p.y;
    const turned = Math.abs(a.yaw - a.yaw0) > 1e-6;
    const set = { position: [r2(p.x), Math.abs(y) < 0.03 ? 0 : r2(y), r2(p.z)], rotation_y: turned ? Math.round((((a.yaw % 360) + 360) % 360) * 10) / 10 : e.rotation_y ?? 0 };
    const notes = [];
    if (a.through || a.lift) {
      // Placed freely: into something solid, its collision goes off (nothing can push it out then,
      // and nothing bumps into it); a pickup pressed down into what it lies on, too. Something that
      // moves by itself stops, so it stays exactly here.
      const ph = hooks.physics;
      const root = a.view.object;
      const inside = ph?.overlapAt?.(a.id, root.position, root.quaternion) ?? null;
      const pressed = !inside && a.lift < 0 && e.interact?.type === 'pickup';
      if ((inside || pressed) && ph?.collides?.(a.id) !== false) {
        set.collide = false;
        notes.push(`Collision turned off so it can stay ${inside ? `inside ${this.#nameOf(a, inside)}` : 'sunk in there'}.`);
      }
      if (e.behavior && e.behavior.type !== 'none') {
        set.behavior = { type: 'none' };
        notes.push('It stopped moving around, so it stays right there.');
      }
    }
    if (turned && Array.isArray(e.rotation) && e.rotation.length === 4 && e.rotation.every(Number.isFinite)) {
      // Lying tipped over (a pickup at rest, pose.js): the full rotation turns with it.
      const q = new THREE.Quaternion().setFromAxisAngle(UP, (a.yaw - a.yaw0) * D2R).multiply(new THREE.Quaternion(...e.rotation)).normalize();
      set.rotation = [q.x, q.y, q.z, q.w].map((v) => Math.round(v * 10000) / 10000);
    } else if (a.from.upright) {
      // Held at the heading the edit will give it (not a full turn away), so the glide that
      // follows the edit has nothing left to turn here.
      a.view.object.rotation.set(0, (set.rotation_y + (e.facing_offset ?? 0)) * D2R, 0);
    }
    this.#finish(true);
    this.holding = { id: a.id, view: a.view, entity: e, until: performance.now() + HOLD_MS, from: a.from };
    a.onPlace(set);
    if (notes.length) this.notify(notes.join(' '));
    a.onEnd(true);
  }

  /** Puts it back where it was. */
  cancel() {
    const a = this.active;
    if (!a) return;
    this.#finish(false);
    a.onEnd(false);
  }

  /** Per frame (before entities.update): the object follows the crosshair; a placed one waits for its edit. */
  update() {
    const h = this.holding;
    if (h) {
      const v = this.entities.views.get(h.id);
      if (v !== h.view || v.entity !== h.entity) this.#release(); // the edit is back (or the object was rebuilt)
      else if (performance.now() > h.until) {
        // Refused or lost: back to where it was.
        h.view.object.position.copy(h.from.p);
        h.view.object.rotation.copy(h.from.r);
        this.#release();
      }
    }
    const a = this.active;
    if (!a) return;
    if (this.entities.views.get(a.id) !== a.view) {
      // Removed or rebuilt meanwhile (someone else changed it): nothing to put back.
      a.view.placing = false;
      unghost(a.swaps);
      this.active = null;
      this.#hint();
      a.onEnd(false);
      return;
    }
    const p = this.#aim(a);
    if (p) a.point.copy(p);
    const root = a.view.object;
    root.position.copy(this.#spot(a));
    if (a.from.upright) root.rotation.set(0, a.from.r.y + (a.yaw - a.yaw0) * D2R, 0);
    else root.quaternion.setFromAxisAngle(UP, (a.yaw - a.yaw0) * D2R).multiply(a.from.q);
    let redo = a.locked !== this.controls.locked;
    // Placed freely: the hint says what it is inside now (its collision goes off when placed there).
    const now = performance.now();
    if ((a.through || a.lift) && now > a.insideAt) {
      a.insideAt = now + INSIDE_MS;
      root.updateMatrixWorld(true);
      const hit = hooks.physics?.overlapAt?.(a.id, root.position, root.quaternion) ?? null;
      const was = a.inside;
      a.inside = hit;
      if ((hit?.entityId ?? hit?.kind ?? null) !== (was?.entityId ?? was?.kind ?? null)) redo = true;
    } else if (!a.through && !a.lift && a.inside) (a.inside = null), (redo = true);
    if (redo) this.#hint();
  }

  // ---- internals ----------------------------------------------------------------------------

  /** Where it goes now: the aimed spot, raised or lowered by the height keys. */
  #spot(a) {
    return a.point.clone().setY(a.point.y + a.lift);
  }

  /** "the table": what a hit of physics.overlapAt is, for the hint and the note. */
  #nameOf(a, hit) {
    if (hit.entityId) {
      const e = this.entities.views.get(hit.entityId)?.entity;
      const name = a.label(hit.entityId) ?? e?.name ?? 'object';
      return e?.character ? name : `the ${name.toLowerCase()}`; // (people keep their names: "inside John Doe")
    }
    return { building: 'the building', prop: 'the street prop', scatter: 'the tree or rock', parked: 'the parked car', wreck: 'the wreck', signal: 'the traffic light', stop: 'the sign' }[hit.kind] ?? 'something solid';
  }

  #finish(placed) {
    const a = this.active;
    this.active = null;
    unghost(a.swaps);
    this.eatUntil = performance.now() + 800;
    if (!placed) {
      a.view.placing = false;
      a.view.object.position.copy(a.from.p);
      a.view.object.rotation.copy(a.from.r);
    }
    this.#hint();
  }

  #release() {
    if (this.holding) this.holding.view.placing = false;
    this.holding = null;
  }

  /**
   * Where the crosshair puts it: on what it hits, in front of a wall, or on the ground. Null: keep
   * it where it is. With pass-through the ray goes through objects to the floor (raycast { floors }:
   * the ground, roads, city buildings and walk-in structures), so it can go inside or under a table.
   */
  #aim(a) {
    const origin = this.camera.getWorldPosition(new THREE.Vector3());
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    const e = a.view.entity;
    const ph = hooks.physics;
    if (ph?.raycast) {
      const opts = { skip: a.id, still: true, ...(a.through ? { floors: true } : {}) };
      const hit = ph.raycast(origin, dir, REACH, opts);
      if (hit) {
        const p = hit.point.clone();
        if (hit.normal.y < 0.6) {
          // A wall, a steep face or an underside: it stands in front of it, on what is below.
          const n = new THREE.Vector3(hit.normal.x, 0, hit.normal.z);
          if (n.lengthSq() > 1e-6) p.addScaledVector(n.normalize(), a.radius + 0.05);
          else p.addScaledVector(dir, -(a.radius + 0.05));
          const down = ph.raycast(new THREE.Vector3(p.x, p.y + 0.2, p.z), DOWN, 80, opts);
          p.y = down && down.normal.y > 0.3 ? down.point.y : surfaceUnder(this.entities, e, p.x, p.z);
        }
        return p;
      }
    }
    // No physics (or nothing hit): march along the ray to the ground.
    const q = new THREE.Vector3();
    for (let d = 0.5; d < REACH; d += 0.25 + d * 0.02) {
      q.copy(origin).addScaledVector(dir, d);
      const g = surfaceUnder(this.entities, e, q.x, q.z);
      if (q.y <= g) return q.setY(g);
    }
    return null;
  }

  #key(e) {
    if (!this.active || isTyping()) return;
    switch (e.code) {
      case 'KeyQ':
        this.turn(1, e.shiftKey);
        break;
      case 'KeyE':
        this.turn(-1, e.shiftKey);
        break;
      case 'KeyN':
        if (!e.repeat) this.setThrough();
        break;
      case 'PageUp':
      case 'PageDown':
        this.nudge((e.code === 'PageUp' ? 1 : -1) * (e.shiftKey ? LIFT_FINE : LIFT));
        break;
      case 'Enter':
      case 'NumpadEnter':
        if (!e.repeat) this.place();
        break;
      case 'Escape':
      case 'KeyF':
        this.cancel();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  #mouse(e) {
    if (!this.active) return;
    const locked = this.controls.locked;
    if (!locked && e.target !== this.controls.dom) return; // the top bar and other UI
    if (e.button === 0 && !locked) return; // this click captures the mouse to aim (controls.js)
    if (e.button === 0) this.place();
    else if (e.button === 2) this.cancel();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  #eat(e) {
    if (performance.now() > this.eatUntil) return;
    if (e.type === 'click') this.eatUntil = 0;
    e.stopImmediatePropagation();
  }

  #wheel(e) {
    if (!this.active) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const d = e.deltaY || e.deltaX; // (Shift turns the wheel sideways on some systems)
    const now = performance.now();
    if (!d || now - this.wheelAt < 45) return;
    this.wheelAt = now;
    this.turn(d < 0 ? 1 : -1, e.shiftKey);
  }

  #hint() {
    let el = document.getElementById('move-hint');
    const a = this.active;
    if (!a) return void el?.classList.add('hidden');
    if (!el) {
      el = Object.assign(document.createElement('div'), { id: 'move-hint' });
      document.body.append(el);
    }
    a.locked = this.controls.locked;
    const span = (textContent, className = '') => Object.assign(document.createElement('span'), { textContent, className });
    const lift = a.lift ? ` (${a.lift > 0 ? '+' : ''}${a.lift.toFixed(2)} m)` : '';
    const free = document.createElement('div');
    free.append(
      a.through ? span('N pass-through ON: aims through objects at the floor', 'mh-on') : span('N pass-through: off'),
      ' · ',
      span(`PgUp / PgDn height${lift} (Shift: fine)`, lift ? 'mh-on' : ''),
    );
    const inside = (a.through || a.lift) && a.inside && hooks.physics?.collides?.(a.id) !== false
      ? Object.assign(document.createElement('div'), { className: 'mh-warn', textContent: `Inside ${this.#nameOf(a, a.inside)}: its collision turns off when you place it here.` })
      : '';
    el.replaceChildren(
      Object.assign(document.createElement('b'), { textContent: `Moving ${a.name}` }),
      a.locked ? ' · aim where it goes' : ' · click the view to aim with the mouse',
      Object.assign(document.createElement('div'), { textContent: 'Wheel or Q / E turn (Shift: fine) · Click or Enter place · Esc or right-click put it back' }),
      free,
      inside,
    );
    el.classList.remove('hidden');
  }
}

// ---- the see-through look -----------------------------------------------------------------------

/**
 * Draws an object see-through: its meshes get transparent copies of their materials (copies,
 * because loaded models share materials between copies). Returns what to put back.
 */
function ghostLook(root) {
  const swaps = [];
  const see = (m) => {
    if (!m || typeof m.clone !== 'function') return m;
    const g = m.clone();
    // Shader patches (the WebGL versions of custom looks) are own properties clone() leaves out.
    for (const k of ['onBeforeCompile', 'customProgramCacheKey']) if (Object.hasOwn(m, k)) g[k] = m[k];
    g.transparent = true;
    g.opacity = (m.opacity ?? 1) * 0.5;
    g.depthWrite = false;
    return g;
  };
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    try {
      const was = o.material;
      o.material = Array.isArray(was) ? was.map(see) : see(was);
      swaps.push([o, was]);
    } catch (err) {
      console.warn('[move] could not make it see-through', err);
    }
  });
  return swaps;
}

function unghost(swaps) {
  for (const [o, was] of swaps) {
    const ghost = o.material;
    o.material = was;
    const keep = new Set([].concat(was));
    for (const m of [].concat(ghost)) if (m && !keep.has(m)) m.dispose?.();
  }
}
