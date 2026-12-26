// Driving and riding: objects whose interact type is 'vehicle' (cars, vans, trucks, bikes) or
// 'mount' (horses and other animals that walk and run). physics.js makes this (Vehicles, also
// hooks.vehicles) and calls it every frame and physics step; player.js puts the local player
// in and out (hooks.player.drive / ride / stand); interact.js offers it (E · Drive / Ride).
//
// Cars
//   - A Rapier DynamicRayCastVehicleController on a dynamic chassis: a convex hull of the body,
//     clipped above the wheels, with a low center of mass. One raycast wheel per wheel that
//     wheels.js findWheels finds in the model (its center and radius): springs, dampers and tyre
//     grip; the front wheels steer. A model without findable wheels drives on four hidden ones.
//   - The wheel meshes are cut out of the model and spin, steer and ride the suspension.
//   - Parked: a fixed body (a wall to people and thrown things). When a car simulated on this client
//     comes close, it turns dynamic with its brakes on ('coast'), so it can be shoved; whoever
//     shoved it streams and saves its new place like a car they drove. Driven here: dynamic. Driven
//     or shoved by someone else: kinematic, following their poses.
//   - City cars (parked street props and traffic): E detaches one into an object (the server's
//     'detach' message, as focus mode does), then gets in once it is there.
// Mounts
//   - The rider steers (W walk, Shift run, A/D turn, S stop). The animal moves with
//     physics.moveCapsule (a capsule its size) and plays walk or run by speed, its stride
//     matched (entities.js: view.ridden and view.gaitSpeed). With nobody on it, it walks back
//     to its behavior.
// Anything else with interact.control (planes, helicopters, boats, submarines, flying cars,
//   hoverboards, dragons...): kind 'craft', moved by the general controller in craft.js. A plain
//   { type: 'vehicle' } stays a car and a plain { type: 'mount' } a ground mount, as before;
//   control-spec.js controlKind decides.
// Sync, on the 'body' relay (as pickups): whoever drives or rides is the authority and sends
//   { t: 'body', id, p, q, d: 1 (someone in it), s (forward speed m/s), st (steering, rad) }
//   about SEND_HZ times a second (twice a second while standing still); everyone else follows
//   FOLLOW_DELAY behind. Once it rests with nobody in it: { ..., r: 1 }, and a normal 'edit'
//   saves position and rotation_y (animals with a behavior are not saved: they return to their
//   route). The player's own pose carries v: <vehicle id> and vs: <seat>, so other players see
//   their avatar sitting in it (avatars.js).

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { findWheels } from './wheels.js';
import { detachId } from './ids.js';
import { behaviorPose } from './behavior.js';
import { NOSE_BACK } from './city.js';
import { Crafts } from './craft.js';
import { controlKind } from './control-spec.js';
import { CarLights, lampLayout, lensFromParts } from './car-lights.js';
import { CarShadows } from './car-shadow.js';

const D2R = Math.PI / 180;
const G = 9.81;
const SEND_HZ = 18;
const IDLE_HZ = 2; // standing still with someone in it (still occupied)
const FOLLOW_DELAY = 150; // ms behind the authority (smooths network jitter)
const FOLLOW_TIMEOUT = 1500; // ms without poses: the authority is gone
const REST_TIME = 0.6; // s nearly still before the parked pose is saved
const RIG_RANGE = 220; // cars within this distance get their wheels cut out and a body
const PENDING_MS = 20000; // a detached city car to get into, once it arrives
const ONE = new THREE.Vector3(1, 1, 1);
const FX_CARS = 24; // drivable cars with lights and a contact shadow at once (car-lights.js, car-shadow.js)
const FX_RANGE = 260; // m from the camera
const UP = new THREE.Vector3(0, 1, 0);

// Per vehicle class: top speed (m/s), acceleration from standstill (m/s²), mass (kg), seats.
const CLASSES = {
  car: { speed: 33, accel: 6.5, mass: 1350, seats: 4 },
  van: { speed: 28, accel: 4.8, mass: 2300, seats: 2 },
  truck: { speed: 24, accel: 3.2, mass: 7000, seats: 2 },
  bike: { speed: 30, accel: 6.0, mass: 260, seats: 2 },
  bicycle: { speed: 10, accel: 2.5, mass: 95, seats: 1 },
};

// Suspension and tyres (Rapier's raycast vehicle: stiffness and damping are per kg of chassis).
const SUSP = { rest: 0.3, travel: 0.28, stiffness: 34, compression: 2.6, relaxation: 3.4 };
const GRIP = 2.3; // tyre friction (Rapier frictionSlip, about a friction coefficient)
const DRIFT_GRIP = 0.85; // rear tyres with the handbrake on
const BRAKE = 10; // m/s² full braking
const HANDBRAKE = 7;
const COAST = 0.45; // m/s² rolling resistance with no throttle
const REVERSE = 7; // m/s
const STEER = 0.62; // rad at standstill; at speed only as much as the tyres hold (LATERAL)
const LATERAL = 13; // m/s² of cornering the steering allows at speed
const DOWNFORCE = 0.4; // g at top speed

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _q = new THREE.Quaternion(), _m = new THREE.Matrix4();

export class Vehicles {
  /** physics: the Physics (Rapier world, info map, moveCapsule); groups: its collision groups. */
  constructor(physics, { groups, charRadius = 0.3, charHalf = 0.6 }) {
    this.physics = physics;
    this.RAPIER = physics.RAPIER;
    this.world = physics.world;
    this.entities = physics.entities;
    this.groups = groups;
    this.char = { radius: charRadius, half: charHalf };
    this.recs = new Map(); // entity id -> record (cars and mounts)
    this.mine = null; // { rec, seat } the vehicle the local player is in
    this.pending = null; // { id, until } a detached city car to get into
    this.sendTimer = 0;
    this.time = 0;
    this.hud = null;
    hooks.vehicles = this;
    this.crafts = new Crafts(this); // the general controller (control: air, water, space...)
  }

  /** For craft.js. */
  notify(text) {
    this.#notify(text);
  }

  passengerSeat(rec) {
    return this.#passengerSeat(rec);
  }

  // ---- primitives for scripts (interact-api.js: hooks.vehicles) ------------------------
  // They work on objects of kind 'craft' (interact { type: 'vehicle' | 'mount', control: {...} });
  // the local player must be at the controls for the ones that move it. Whoever pilots is the
  // authority: the pose (height included) goes to the others on the 'body' relay as always.

  /** What the local player is in: { id, kind ('car' | 'mount' | 'craft'), seat, medium } or null. */
  controlling() {
    const m = this.mine;
    return m ? { id: m.rec.id, kind: m.rec.kind, seat: m.seat, medium: m.rec.ride?.medium ?? null } : null;
  }

  /** The craft the local player pilots (id omitted or its id), else null. */
  #piloted(id = null) {
    const m = this.mine;
    return m && m.seat === 0 && m.rec.kind === 'craft' && m.rec.ride && (id === null || m.rec.id === id) ? m.rec : null;
  }

  /**
   * Script movement for a craft: driver(state, input, dt) runs each frame on the pilot's client
   * instead of the built-in rules (null puts them back). state: { pos (Vector3), heading, pitch,
   * roll, speed (forward m/s), side (to the right), vy (up), medium, grounded }: set what you
   * want, the engine moves it with collisions. input: { forward, turn, strafe, vertical (-1..1),
   * boost, yaw, pitch (where the view points), keys (Set of key codes), firstPerson }.
   */
  setDriver(id, driver) {
    const rec = this.recs.get(id);
    if (!rec || rec.kind !== 'craft') return false;
    rec.driver = typeof driver === 'function' ? driver : null;
    return true;
  }

  /** The live movement state of the craft the local player pilots (see setDriver), or null. */
  state(id = null) {
    return this.#piloted(id)?.ride ?? null;
  }

  /** World velocity [x, y, z] (m/s) of a craft piloted here, or of one followed (from its poses), or null. */
  getVelocity(id) {
    const rec = this.recs.get(id);
    const s = rec?.ride;
    if (!s) return null;
    const sh = Math.sin(s.heading), co = Math.cos(s.heading);
    return [sh * s.speed - co * s.side, s.vy, co * s.speed + sh * s.side];
  }

  /** Sets the velocity of the craft piloted here: { forward, side, up } in m/s (omitted ones stay). */
  setVelocity(id, { forward, side, up } = {}) {
    const s = this.#piloted(id)?.ride;
    if (!s) return false;
    if (Number.isFinite(forward)) s.speed = forward;
    if (Number.isFinite(side)) s.side = side;
    if (Number.isFinite(up)) s.vy = up;
    return true;
  }

  /** Kinematic move with collisions: the piloted craft goes by [dx, dy, dz] meters as far as it can. free false = steps and sticks to the ground. Returns { position, grounded } or null. */
  move(id, delta, { free = true, dt = 1 / 60 } = {}) {
    const rec = this.#piloted(id);
    return rec ? this.crafts.move(rec, new THREE.Vector3().fromArray(delta), dt, { free }) : null;
  }

  /** Holds the piloted craft `height` meters above whatever is below it (ground, water, objects) by setting its vertical speed; call it every frame from a driver. Returns the surface height. */
  hover(id, height, opts) {
    const rec = this.#piloted(id);
    return rec ? this.crafts.hover(rec, height, opts) : null;
  }

  /** What is below a craft: { ground, water (level, -Infinity without water), solid, y (the highest) }. "Follow the water level" = keep state.pos.y at surface(id).water minus the draft. */
  surface(id) {
    const rec = this.recs.get(id);
    return rec?.kind === 'craft' && rec.def ? this.crafts.surface(rec) : null;
  }

  /** How the piloted craft looks: nose up by pitch, leaned by roll (radians). */
  setTilt(id, pitch = 0, roll = 0) {
    const s = this.#piloted(id)?.ride;
    if (!s) return false;
    s.pitch = pitch;
    s.roll = roll;
    return true;
  }

  /** Parts of the model, by name pattern, that spin while someone pilots it (speed in turns per second; axis 'x' | 'y' | 'z', default the thin one). wheels true: they roll with the ground speed instead. Returns how many were found. */
  spinParts(id, pattern, opts) {
    const rec = this.recs.get(id);
    return rec?.kind === 'craft' && rec.def ? this.crafts.spinParts(rec, pattern, opts) : 0;
  }

  /** A parked car becomes a dynamic body (brakes on) so forces act on it (hooks.physics.applyImpulse). */
  wake(id) {
    const rec = this.recs.get(id);
    if (rec?.kind !== 'car' || !rec.body) return false;
    if (rec.mode === 'parked') {
      this.#setMode(rec, 'coast');
      rec.still = 0;
    }
    return rec.mode === 'coast' || rec.mode === 'local';
  }

  // ---- hooks.vehicles (interact-api.js) ---------------------------------------------

  /** Someone else drives or rides it now. */
  occupied(id) {
    const rec = this.recs.get(id);
    return !!rec?.remote?.occupied && performance.now() - rec.remote.last < FOLLOW_TIMEOUT;
  }

  /** The look-at prompt for a vehicle or mount: [key, text] (interact.js). */
  label(id) {
    const rec = this.recs.get(id);
    if (!rec) return ['E', 'Drive'];
    if (rec.kind === 'craft') return this.crafts.label(rec);
    if (rec.kind === 'mount') return this.occupied(id) ? ['', 'Someone is riding it'] : ['E', 'Ride'];
    if (!this.occupied(id)) return ['E', 'Drive'];
    return rec.def && this.#passengerSeat(rec) ? ['E', 'Get in'] : ['', 'Someone is driving it'];
  }

  /**
   * Where seat `index` of a vehicle is: { object, point (object's local frame, its units),
   * yaw (local, 0 = +Z) }, the hips go to point. null if unknown (model still loading).
   */
  seat(id, index = 0) {
    const rec = this.recs.get(id);
    const d = rec?.def;
    if (!d) return null;
    const s = d.seats[Math.min(index, d.seats.length - 1)];
    return { object: rec.view.object, point: _v.copy(s).applyAxisAngle(UP, d.fy).divideScalar(d.scale).clone(), yaw: d.fy + (s.yaw ?? 0) };
  }

  /** Cars that traffic must not drive through: [{ x, z, hx, hz (heading), r (half width), l (half length) }]. */
  obstacles() {
    const out = [];
    for (const rec of this.recs.values()) {
      if (rec.kind !== 'car' || !rec.def || !rec.body) continue;
      const t = rec.body.translation(), r = rec.body.rotation();
      const f = _v.set(0, 0, 1).applyQuaternion(_q.set(r.x, r.y, r.z, r.w));
      const n = Math.hypot(f.x, f.z) || 1;
      out.push({ x: t.x, z: t.z, hx: f.x / n, hz: f.z / n, r: rec.def.W / 2, l: rec.def.L / 2 });
    }
    return out;
  }

  /** Get into (kind 'car') or onto ('mount') an object. Returns true if it worked or is under way. */
  enter(id, kind = null) {
    const rec = this.recs.get(id);
    if (!rec || (kind && rec.kind !== kind && rec.kind !== 'craft')) return false;
    if (this.mine) return false;
    if (!rec.def) {
      // Model still loading (or a car just detached from the city): get in once it is ready.
      this.pending = { id, until: performance.now() + PENDING_MS };
      return true;
    }
    return this.#enterRec(rec);
  }

  #enterRec(rec) {
    return rec.kind === 'car' ? this.#enterCar(rec) : rec.kind === 'craft' ? this.#enterCraft(rec) : this.#enterMount(rec);
  }

  /** Takes the controls of a craft (craft.js), or a free passenger seat when someone has them. */
  #enterCraft(rec) {
    let seat = 0;
    if (this.occupied(rec.id)) {
      seat = this.#passengerSeat(rec);
      if (!seat) return this.#notify(rec.type === 'mount' ? 'Someone is riding it.' : 'Someone is at the controls, and there is no free seat.'), false;
    }
    this.mine = { rec, seat };
    if (seat === 0) this.crafts.start(rec);
    hooks.player?.boarded?.(this.#handle(rec, seat));
    this.#notify(seat === 0 ? this.crafts.hint(rec) : 'You are a passenger. E gets out.');
    return true;
  }

  /**
   * A city car (interact.js): { view (the city's), prop: 'car' (parked) | 'traffic', idx }. Turns
   * it into its own object where it is (the server's 'detach') and gets in once it arrives.
   */
  takeCityCar(car) {
    if (this.mine) return false;
    const id = this.detachCityCar(car);
    if (!id) return false;
    this.pending = { id, until: performance.now() + PENDING_MS };
    this.#notify('Getting in…');
    return true;
  }

  /**
   * Turns a city car into an object of its own where it stands now (the server's 'detach'; the
   * city hides its copy). Also used by solids.js for a parked car that was shoved somewhere else.
   * Returns the new object's id, or null.
   */
  detachCityCar({ view, prop, idx }) {
    const e = view?.entity;
    if (e?.kind !== 'city') return null;
    let pos, heading, asset, height, yaw, back;
    if (prop === 'traffic') {
      const info = view.movers?.info('traffic', idx);
      const cand = view.movers?.candidates().find((m) => m.prop === 'traffic' && m.idx === idx);
      if (!info || !cand) return null;
      ({ pos, heading, back } = info);
      ({ asset, height, yaw } = cand);
    } else {
      const ps = (view.propSets ?? []).find((s) => s.kind === 'car' && s.placements.some((p) => p.idx === idx));
      const p = ps?.placements.find((q) => q.idx === idx);
      if (!p || !ps.spec.asset) return null;
      pos = p.pos;
      heading = Math.atan2(p.m.elements[8], p.m.elements[10]); // where the model's +Z points
      asset = ps.spec.asset;
      height = ps.spec.height ?? 1.5;
      yaw = ps.spec.load?.yaw ?? 0;
      back = NOSE_BACK.has(asset);
      if (back) heading += Math.PI; // rotation_y is where the nose points
    }
    const over = e.prop_overrides?.[`${prop}:${idx}`];
    asset = over?.asset ?? asset;
    height = over?.height ?? height ?? 1.5;
    const id = detachId(e.id, prop, idx);
    const fo = (((yaw ?? 0) + (back ? 180 : 0)) % 360 + 360) % 360;
    this.physics.send({
      t: 'detach', city: e.id, prop, idx, id, asset, height, name: 'car',
      position: [+pos.x.toFixed(2), 0, +pos.z.toFixed(2)],
      rotation_y: Math.round((((heading / D2R) % 360) + 360) % 360),
      facing_offset: fo, align_long: true, interact: { type: 'vehicle' },
    });
    return id;
  }

  // ---- per frame (physics.js) ---------------------------------------------------------

  /** Start of the physics frame: follows the entity views, builds wheels and bodies near the player. */
  frame(dt) {
    this.time += dt;
    this.crafts.tick(dt);
    const views = this.entities.views;
    for (const rec of [...this.recs.values()]) {
      const v = views.get(rec.id);
      const type = v?.kind === 'object' ? v.entity.interact?.type : null;
      if (v !== rec.view || type !== rec.type || controlKind(v.entity.interact) !== rec.kind) this.#forget(rec);
      else if (v.entity !== rec.entity) this.#entityChanged(rec);
    }
    for (const [id, v] of views) {
      if (v.kind !== 'object' || this.recs.has(id)) continue;
      const type = v.entity.interact?.type;
      if (type === 'vehicle' || type === 'mount') this.#add(id, v, type);
    }
    const at = this.#playerAt(_v2);
    let budget = 1; // wheel cutting is the slow part: one model per frame
    for (const rec of this.recs.values()) {
      if (!rec.def && budget > 0 && this.#ready(rec)) {
        const near = rec.view.object.position.distanceTo(at) < RIG_RANGE || rec.remote || this.pending?.id === rec.id;
        if (near) {
          budget--;
          try {
            if (rec.kind === 'car') this.#rigCar(rec);
            else if (rec.kind === 'craft') this.crafts.rig(rec);
            else this.#rigMount(rec);
          } catch (err) {
            console.warn('[vehicles] could not set up', rec.id, err);
            rec.failed = true;
          }
        }
      }
      if (rec.kind === 'car' && rec.def && !rec.body) this.#makeBody(rec);
      if (rec.kind === 'craft' && rec.def) {
        if (!rec.body) this.crafts.makeBody(rec);
        if (rec.mode === 'idle') this.crafts.followRoot(rec);
        else if (rec.mode === 'coast') this.crafts.frame(rec, dt); // left in mid-air: glides down
      }
      if (rec.kind === 'car' && rec.mode === 'parked' && rec.body) {
        // A car simulated here is about to hit it: it gives way (dynamic, brakes on) instead of being a wall.
        if (this.#threatened(rec)) {
          const t = rec.body.translation();
          this.#setMode(rec, 'coast');
          rec.woken = new THREE.Vector3(t.x, t.y, t.z);
          rec.still = 0;
        } else this.#followRoot(rec);
      }
    }
    if (this.pending) {
      const rec = this.recs.get(this.pending.id);
      if (performance.now() > this.pending.until) this.pending = null;
      else if (rec?.def && (rec.kind !== 'car' || rec.body) && !this.mine) {
        this.pending = null;
        this.#enterRec(rec);
      }
    }
    this.#showHud();
  }

  /** Before each physics step: drive the local car, move followed ones. */
  beforeStep(dt) {
    const now = performance.now();
    for (const rec of this.recs.values()) {
      if (rec.kind !== 'car' || !rec.body) continue;
      if (rec.mode === 'local' || rec.mode === 'coast') this.#driveStep(rec, dt);
      else if (rec.mode === 'remote') this.#followStep(rec, now);
    }
  }

  /** After each physics step: remember the poses to interpolate between. */
  afterStep() {
    for (const rec of this.recs.values()) {
      if (rec.kind !== 'car' || !rec.body || (rec.mode !== 'local' && rec.mode !== 'coast')) continue;
      const t = rec.body.translation(), r = rec.body.rotation();
      rec.p0.copy(rec.p1);
      rec.q0.copy(rec.q1);
      rec.p1.set(t.x, t.y, t.z);
      rec.q1.set(r.x, r.y, r.z, r.w);
      if (t.y < -2000) this.#reset(rec, true);
    }
  }

  /** After the physics steps: cars and riders where they are, then the local player's camera. */
  render(alpha, dt) {
    const now = performance.now();
    for (const rec of this.recs.values()) {
      if (rec.kind === 'car') this.#renderCar(rec, alpha, dt, now);
      else if (rec.kind === 'craft') this.crafts.render(rec, dt, now);
    }
    if (this.mine) hooks.player?.vehicleFrame?.(dt);
    this.#carFx(dt);
  }

  // ---- cars: lights and contact shadows ---------------------------------------------------

  /** Lamps and the soft shadow under each car, where it is drawn this frame (the camera is final). */
  #carFx(dt) {
    if (!this.fx) {
      let any = false;
      for (const rec of this.recs.values()) if (rec.kind === 'car' && rec.def) any = true;
      if (!any) return;
      this.fx = { lights: new CarLights(this.entities.scene, FX_CARS), shadows: new CarShadows(this.entities.scene, FX_CARS), m: new THREE.Matrix4() };
    }
    const { lights, shadows, m } = this.fx;
    const cam = this.physics.camera?.position ?? _v2.set(0, 0, 0);
    const night = this.entities.env?.night ?? 0;
    lights.begin(cam, night);
    shadows.begin(night, cam);
    let n = 0;
    for (const rec of this.recs.values()) {
      if (rec.kind !== 'car' || !rec.def || n >= FX_CARS) continue;
      const root = rec.view.object, d = rec.def;
      if (!root.visible || !root.parent || root.position.distanceToSquared(cam) > FX_RANGE * FX_RANGE) continue;
      n++;
      // Frame F in the world: +Z the nose, origin at the model's base, meters.
      m.compose(root.position, _q.copy(root.quaternion).multiply(_q2.setFromAxisAngle(UP, d.fy)), ONE);
      const ground = this.#fxGround(rec, dt);
      shadows.addBox(m, d.box, ground);
      const st = this.#lampState(rec, dt, lights.level);
      if (st) lights.add(m, d.lamps, ground, st);
    }
    lights.end();
    shadows.end();
  }

  /** The ground under a car: where it stands while parked, else looked up below it a few times a second. */
  #fxGround(rec, dt) {
    const root = rec.view.object;
    if (rec.mode === 'parked' || !rec.body) return root.position.y;
    rec.fxGroundIn = (rec.fxGroundIn ?? 0) - dt;
    if (rec.fxGroundIn <= 0 || rec.fxGround === undefined) {
      rec.fxGroundIn = 0.08;
      const g = this.#groundBelow(rec, root.position.x, root.position.y + 0.6, root.position.z, 40);
      rec.fxGround = g ?? -1e6; // nothing below: no shadow
    }
    return rec.fxGround;
  }

  /**
   * What a car's lamps show: { head, brake, reverse } (0-1), or null while dark: nobody drives it,
   * or it is wrecked. Head and tail lights come on with the dusk (level) unless the driver switched
   * them (L); brake and reversing lights follow the driver's pedals, or, for a car someone else
   * drives, how it slows down and which way it goes.
   */
  #lampState(rec, dt, level) {
    if (hooks.destruction?.state?.rec?.[rec.id]?.broken) return null;
    const mine = this.mine?.rec === rec && this.mine.seat === 0 && rec.mode === 'local';
    if (!mine && !(rec.mode === 'remote' && rec.remote?.occupied)) {
      rec.fxSpeed = undefined;
      return null;
    }
    const speed = rec.speed ?? 0;
    let brake, reverse;
    if (mine) {
      brake = !!rec.brakeLights;
      reverse = rec.input.throttle < 0 && speed < 0.6;
    } else {
      const slowing = rec.fxSpeed === undefined || dt <= 0 ? 0 : (Math.abs(rec.fxSpeed) - Math.abs(speed)) / dt;
      brake = slowing > 2.5 && Math.abs(speed) > 0.3;
      reverse = speed < -0.3;
    }
    rec.fxSpeed = speed;
    rec.fxHold = brake ? 0.35 : Math.max(0, (rec.fxHold ?? 0) - dt);
    const ease = (x, want) => x + THREE.MathUtils.clamp(want - x, -dt * 6, dt * 14);
    rec.fxBrake = ease(rec.fxBrake ?? 0, rec.fxHold > 0 ? 1 : 0);
    rec.fxRev = ease(rec.fxRev ?? 0, reverse ? 1 : 0);
    const head = rec.lightsMode === 'on' ? 1 : rec.lightsMode === 'off' ? 0 : level;
    return { head, brake: rec.fxBrake, reverse: rec.fxRev };
  }

  /** Poses out to the others, and the parked pose saved once a car comes to rest. */
  network(dt) {
    const now = performance.now();
    for (const rec of this.recs.values()) {
      if (rec.kind === 'car' && (rec.mode === 'local' || rec.mode === 'coast')) this.#sendCar(rec, dt, now);
      else if (rec.kind === 'mount' && rec.mode === 'local') this.#sendMount(rec, dt, now);
      else if (rec.kind === 'craft') this.crafts.send(rec, now);
      if (rec.remote && rec.mode === 'remote' && now - rec.remote.last > FOLLOW_TIMEOUT) this.#lost(rec);
    }
  }

  /** A pose from another player's vehicle or mount (physics.js routes 'body' messages here). */
  onBody(m) {
    const rec = this.recs.get(m.id);
    if (!rec || !Array.isArray(m.p) || !Array.isArray(m.q)) return;
    const now = performance.now();
    if (this.mine?.rec === rec && this.mine.seat > 0) {
      // A passenger: the driver moves it; we only follow.
    } else if (rec.mode === 'local' || rec.mode === 'coast') {
      // The server let someone else take it (we went quiet, or they got into our rolling car).
      if (this.mine?.rec === rec) {
        this.#notify(rec.kind === 'car' ? 'Someone else is driving this car now.' : rec.kind === 'craft' ? 'Someone else has the controls now.' : 'Someone else is riding it now.');
        this.exit(true);
      }
    }
    if (rec.kind === 'car' && rec.mode !== 'remote') this.#setMode(rec, 'remote');
    if (rec.kind === 'mount' && rec.mode !== 'remote') rec.mode = 'remote';
    if (rec.kind === 'craft' && rec.mode !== 'remote') this.crafts.setRemote(rec);
    if (!rec.remote || rec.remote.by !== m.by) rec.remote = { by: m.by, samples: [], last: now };
    const r = rec.remote;
    r.samples.push({ t: now, p: new THREE.Vector3().fromArray(m.p), q: new THREE.Quaternion().fromArray(m.q).normalize(), s: Number(m.s) || 0, st: Number(m.st) || 0 });
    if (r.samples.length > 40) r.samples.shift();
    r.occupied = !!m.d;
    r.rest = !!m.r;
    r.last = now;
  }

  stats() {
    const list = [...this.recs.values()].map((r) => ({ id: r.id, kind: r.kind, mode: r.mode, ...(r.kind === 'craft' ? { medium: r.ride?.medium ?? null } : {}), ready: !!r.def, body: !!r.body, wheels: r.def?.wheels?.length ?? 0, visualWheels: r.def?.pivots?.length ?? 0, cls: r.def?.cls }));
    return { list, mine: this.mine ? { id: this.mine.rec.id, seat: this.mine.seat } : null };
  }

  // ---- the local player in a vehicle (player.js calls these through the handle) -------

  /** Get out / off. kicked: someone else took it over (they are its authority now). */
  exit(kicked = false) {
    const mine = this.mine;
    if (!mine) return;
    const rec = mine.rec;
    const spot = rec.kind === 'car' ? this.#carExit(rec, mine.seat) : rec.kind === 'craft' ? this.crafts.exit(rec, mine.seat, kicked) : this.#mountExit(rec);
    this.mine = null;
    if (rec.kind === 'craft') {
      // craft.js has parked it, or lets it glide down (exit above)
    } else if (rec.kind === 'car') {
      if (mine.seat === 0 && rec.mode === 'local') {
        rec.mode = 'coast'; // rolls to a stop (handbrake on), then saves where it stands
        rec.still = 0;
      }
    } else if (!kicked) this.#dismount(rec);
    else rec.ride = null;
    hooks.player?.alighted?.(spot.position, spot.heading);
  }

  #handle(rec, seat) {
    const self = this;
    return {
      kind: rec.kind,
      id: rec.id,
      seatIndex: seat,
      get speed() {
        return rec.kind === 'mount' ? rec.ride?.actual ?? 0 : rec.speed ?? 0;
      },
      /** Craft: the view steers it now (player.js then leaves the camera to the mouse). */
      get mouseSteer() {
        return rec.kind === 'craft' && seat === 0 && !!rec.ride?.mouse;
      },
      /** Craft: 'chase' | 'first' | 'orbit' (control.camera). */
      camera: rec.kind === 'craft' ? rec.def.cfg.camera : 'chase',
      /** The keys, next to "E · Get out" (interact.js). */
      hint: rec.kind === 'craft' && seat === 0 ? self.crafts.shortHint(rec) : null,
      leave: rec.type === 'mount' ? 'Get off' : 'Get out',
      seat: () => self.seat(rec.id, seat),
      exit: () => self.exit(),
      control: (dt, controls) => self.#control(rec, dt, controls),
      reset: () => (rec.kind === 'craft' ? seat === 0 && self.crafts.reset(rec) : rec.kind === 'car' && seat === 0 && self.#reset(rec, false)),
      /** World heading (radians, 0 = +Z). */
      yaw: () => self.#yaw(rec),
      /** Point the third-person camera looks at, and the vehicle's size for its distance. */
      focus: (out) => self.#focus(rec, out),
      size: () => (rec.kind === 'car' ? rec.def.L : rec.kind === 'craft' ? THREE.MathUtils.clamp(Math.max(rec.def.L, rec.def.W, Math.min(rec.def.H, 8)), 2, 34) : Math.max(rec.def.L, rec.def.H)),
      /** How far the camera can go from origin along dir (stops before walls, not the vehicle itself). */
      clearance: (origin, dir, len) => self.#clearance(rec, origin, dir, len),
    };
  }

  #control(rec, dt, controls) {
    const k = controls.enabled ? controls.keys : new Set();
    const input = {
      throttle: (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0),
      steer: (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0) - (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0),
      handbrake: k.has('Space'),
      run: k.has('ShiftLeft') || k.has('ShiftRight'),
    };
    if (rec.kind === 'craft') {
      if (this.mine?.seat === 0 && rec.mode === 'local') this.crafts.step(rec, dt, this.crafts.input(rec, controls));
    } else if (rec.kind === 'car') {
      if (this.mine?.seat === 0) {
        rec.input = input;
        // L switches the lights on or off (from whatever they are now: on at dusk and night).
        const l = k.has('KeyL');
        if (l && !rec.lKey) {
          const on = rec.lightsMode ? rec.lightsMode === 'on' : (this.fx?.lights.level ?? 0) > 0.5;
          rec.lightsMode = on ? 'off' : 'on';
          this.#notify(on ? 'Lights off.' : 'Lights on.');
        }
        rec.lKey = l;
      }
    } else this.#rideStep(rec, dt, input);
  }

  // ---- records ---------------------------------------------------------------------

  #add(id, view, type) {
    const rec = {
      id, view, entity: view.entity, type, kind: controlKind(view.entity.interact) ?? (type === 'vehicle' ? 'car' : 'mount'),
      def: null, body: null, ctrl: null, mode: 'parked', remote: null, sig: '', sigAt: 0,
      p0: new THREE.Vector3(), p1: new THREE.Vector3(), q0: new THREE.Quaternion(), q1: new THREE.Quaternion(),
      input: { throttle: 0, steer: 0, handbrake: true, run: false }, steer: 0, speed: 0, spin: [], sentAt: 0, still: 0,
    };
    this.recs.set(id, rec);
    if (rec.kind !== 'car') rec.mode = 'idle';
    if (type === 'mount') view.ridden = (dt) => this.#mountPose(rec, dt);
    return rec;
  }

  #forget(rec) {
    this.recs.delete(rec.id);
    if (this.mine?.rec === rec) {
      // The vehicle was removed or rebuilt under the player: out, where it was.
      const spot = rec.kind === 'car' && rec.body ? this.#carExit(rec, this.mine.seat) : { position: hooks.player?.position?.clone() ?? new THREE.Vector3(), heading: 0 };
      this.mine = null;
      hooks.player?.alighted?.(spot.position, spot.heading);
      // The replacement view (same id) takes the player back if it is still a vehicle.
      const v = this.entities.views.get(rec.id);
      if (v && ['vehicle', 'mount'].includes(v.entity.interact?.type)) this.pending = { id: rec.id, until: performance.now() + 8000 };
    }
    this.#dropBody(rec);
    this.#unrig(rec);
    if (rec.view.ridden) rec.view.ridden = null;
  }

  /** Same view, new entity (moved, renamed, its saved pose coming back...). */
  #entityChanged(rec) {
    const prev = rec.entity;
    rec.entity = rec.view.entity;
    if ((prev.scale ?? 1) !== (rec.entity.scale ?? 1) || (prev.facing_offset ?? 0) !== (rec.entity.facing_offset ?? 0)) {
      // Different size or facing: measure again (the body is made again from the new wheels).
      if (this.mine?.rec === rec) return; // after the ride
      this.#dropBody(rec);
      this.#unrig(rec);
    }
  }

  /** The model has loaded and finished growing in (its size held still for a moment). */
  #ready(rec) {
    if (rec.failed) return false;
    const v = rec.view, e = v.entity;
    if (e.asset ? !v.size || !v.model?.children.length : !v.model?.children.length) return false;
    if (rec.type === 'mount' && e.asset && !v.profile) return false;
    const root = v.object;
    if (Math.abs(root.scale.x - (e.scale ?? 1)) > 1e-3) return false;
    const size = new THREE.Box3().setFromObject(v.model).getSize(_v);
    const sig = `${size.x.toFixed(2)},${size.y.toFixed(2)},${size.z.toFixed(2)}`;
    const t = performance.now();
    if (sig !== rec.sig) {
      rec.sig = sig;
      rec.sigAt = t;
      return false;
    }
    return t - rec.sigAt > 400;
  }

  // ---- cars: wheels and body -----------------------------------------------------------

  /**
   * Measures a car in its own frame F (origin at the model's base, +Z = the nose, as rotation_y
   * says; meters): wheels (cut out of the model, they spin and steer), a hull for the chassis,
   * the class (car, van, truck, bike) and the seats.
   */
  #rigCar(rec) {
    const view = rec.view, e = view.entity, root = view.object;
    view.unmergeStill?.(); // drawn merged (merge.js): the wheels are found in the original meshes, then the rest is merged again
    root.updateMatrixWorld(true);
    const scale = root.scale.x || 1;
    let fy = -(e.facing_offset ?? 0) * D2R; // F's turn inside the root
    let { parts, meshes, box } = carParts(view, fy);
    let size = box.getSize(new THREE.Vector3());
    if (size.x > size.z * 1.15) {
      // Modeled sideways and not turned (no align_long): drive along the long side.
      fy += Math.PI / 2;
      ({ parts, meshes, box } = carParts(view, fy));
      size = box.getSize(new THREE.Vector3());
    }
    if (box.isEmpty() || size.z < 0.5) throw new Error('no usable model');
    const found = parts.length ? findWheels(parts, size) : { wheels: [], drop: new Set(), rest: [], count: 0 };
    const cz = (box.min.z + box.max.z) / 2, cx = (box.min.x + box.max.x) / 2;
    const L = size.z, W = size.x, H = size.y;
    // Physical wheels: center and radius of each, from the pieces that turn together.
    const byWheel = new Map();
    for (const w of found.wheels) {
      if (!byWheel.has(w.wheel)) byWheel.set(w.wheel, { center: w.center.clone(), radius: w.radius, pieces: [] });
      byWheel.get(w.wheel).pieces.push(w);
    }
    let visual = [...byWheel.values()].filter((w) => w.radius > 0.08 && Math.abs(w.center.z - cz) < L * 0.6);
    const text = `${e.name ?? ''} ${(e.tags ?? []).join(' ')}`.toLowerCase();
    let cls = /\b(bicycles?|cycle|bmx)\b/.test(text) ? 'bicycle'
      : visual.length === 2 || W < 1.05 || /\b(motorbikes?|motorcycles?|scooters?|moped|bikes?)\b/.test(text) ? 'bike'
        : /\b(bus|buses|trucks?|lorry|tractor)\b/.test(text) || L > 7 ? 'truck'
          : /\b(vans?|minibus)\b/.test(text) || H > 2.05 ? 'van' : 'car';
    if (cls === 'bike' && W >= 1.3) cls = 'car'; // a wide model is no bike, whatever its name
    if (visual.length < 2 || (cls !== 'bike' && cls !== 'bicycle' && visual.length < 3)) visual = [];

    // Raycast wheels: one per visual wheel (two-wheelers get a pair side by side, for balance),
    // or four hidden ones at the corners.
    const wheels = [];
    const add = (x, y, z, radius, front, pivot) => wheels.push({ x, y, z, radius, front, pivot });
    if (visual.length) {
      const zs = visual.map((w) => w.center.z);
      const zFront = Math.max(...zs), zBack = Math.min(...zs);
      visual.forEach((w, i) => {
        const front = zFront - zBack > 0.3 ? w.center.z > (zFront + zBack) / 2 : w.center.z > cz;
        if (cls === 'bike' || cls === 'bicycle') {
          const track = Math.max(0.45, W * 0.7) / 2;
          add(w.center.x - track, w.center.y, w.center.z, w.radius, front, i);
          add(w.center.x + track, w.center.y, w.center.z, w.radius, front, -1);
        } else add(w.center.x, w.center.y, w.center.z, w.radius, front, i);
      });
    } else {
      const r = THREE.MathUtils.clamp(H * 0.22, 0.22, 0.5);
      const hx = Math.max(0.3, W / 2 - r * 0.7), hz = Math.max(0.4, L / 2 - r * 1.8);
      for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) add(cx + sx * hx, r, cz + sz * hz, r, sz > 0, -1);
    }
    // The hull starts a little above the wheel centers: curbs and the step where a city meets
    // the land (about 0.3 m) are taken by the wheels and the suspension, not stopped by the body.
    const minR = Math.min(...wheels.map((w) => w.radius));
    const clearance = THREE.MathUtils.clamp(Math.min(...wheels.map((w) => w.y)) + 0.06, 0.3, Math.max(0.3, H * 0.45));

    // The wheel meshes: drawn by the rig (spinning, steering), the originals hidden.
    const rig = new THREE.Group();
    rig.rotation.y = fy;
    rig.scale.setScalar(1 / scale);
    const owned = [];
    const pivots = [];
    if (visual.length) {
      for (const i of found.drop) meshes[i].visible = false;
      for (const r of found.rest) {
        const m = new THREE.Mesh(r.geometry, parts[r.partIndex].material);
        m.matrixAutoUpdate = false;
        m.matrix.copy(r.matrix);
        m.castShadow = m.receiveShadow = true;
        rig.add(m);
        owned.push(r.geometry);
      }
      for (const w of visual) {
        const pivot = new THREE.Group();
        pivot.rotation.order = 'YXZ';
        pivot.position.copy(w.center);
        for (const p of w.pieces) {
          const m = new THREE.Mesh(p.geometry, parts[p.partIndex].material);
          m.matrixAutoUpdate = false;
          m.matrix.makeTranslation(-w.center.x, -w.center.y, -w.center.z).multiply(p.matrix);
          m.castShadow = m.receiveShadow = true;
          pivot.add(m);
          if (p.split) owned.push(p.geometry);
        }
        rig.add(pivot);
        pivots.push({ group: pivot, center: w.center.clone(), radius: w.radius });
      }
      root.add(rig);
    }

    // Chassis hull: the body without its wheels, clipped above them.
    const pts = [];
    const take = (geometry, matrix, every) => {
      const pos = geometry.attributes.position;
      for (let i = 0; i < pos.count; i += every) {
        _v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
        pts.push(_v.x, Math.max(_v.y, clearance), _v.z);
      }
    };
    const statics = parts.filter((_, i) => !visual.length || !found.drop.has(i)).map((p) => ({ geometry: p.geometry, matrix: p.matrix }));
    if (visual.length) for (const r of found.rest) statics.push({ geometry: r.geometry, matrix: r.matrix });
    const total = statics.reduce((n, p) => n + p.geometry.attributes.position.count, 0);
    const every = Math.max(1, Math.ceil(total / 2500));
    for (const p of statics) take(p.geometry, p.matrix, every);
    // Never lower than the top of the wheels' clearance, and never a sliver.
    const hull = new Float32Array(pts);

    const C = CLASSES[cls];
    // control.speed / control.seats (a car with wheels 'realistic') count like max_speed / seats.
    const ask = e.interact?.control ?? {};
    const maxSpeed = Number(ask.speed ?? e.interact?.max_speed) > 0 ? Math.min(90, Number(ask.speed ?? e.interact.max_speed)) : C.speed;
    const nSeats = THREE.MathUtils.clamp(Math.round(Number(ask.seats ?? e.interact?.seats) || C.seats), 1, 6);
    const two = cls === 'bike' || cls === 'bicycle';
    const seatY = two ? THREE.MathUtils.clamp(H * 0.68, 0.6, 1.1) : THREE.MathUtils.clamp(H * 0.33 + 0.08, 0.45, 1.15);
    const seats = [];
    const sx = two ? 0 : W * 0.2, sz = cz + (two ? -0.12 : cls === 'van' || cls === 'truck' ? 0.12 : -0.05) * L;
    seats.push(new THREE.Vector3(cx + sx, seatY, sz)); // the driver, on the left (+X faces left when +Z is ahead)
    if (nSeats > 1) seats.push(two ? new THREE.Vector3(cx, seatY + 0.03, sz - 0.42) : new THREE.Vector3(cx - sx, seatY, sz));
    if (nSeats > 2 && !two) seats.push(new THREE.Vector3(cx + sx, seatY + 0.02, sz - L * 0.2), new THREE.Vector3(cx - sx, seatY + 0.02, sz - L * 0.2));
    seats.length = Math.min(seats.length, nSeats);

    const mass = C.mass * THREE.MathUtils.clamp((L * W * H) / { car: 11.7, van: 20, truck: 60, bike: 2.2, bicycle: 1.1 }[cls], 0.6, 1.8);
    const wheelY = wheels.reduce((s, w) => s + w.y, 0) / wheels.length;
    // Its lamps (car-lights.js): the lenses car-paint.js tagged on the model, else from the box.
    const lamps = lampLayout(box, lensFromParts(parts, { cx }));
    rec.def = {
      box: box.clone(), lamps,
      fy, scale, cls, L, W, H, cx, cz, clearance, hull, wheels, pivots, rig: visual.length ? rig : null, owned, hidden: visual.length ? [...found.drop].map((i) => meshes[i]) : [],
      seats, maxSpeed, accel: C.accel, mass,
      com: new THREE.Vector3(cx, Math.min(wheelY + 0.05, box.min.y + H * 0.32), cz),
      front: wheels.filter((w) => w.front).length || 2,
      wheelbase: Math.max(0.8, Math.max(...wheels.map((w) => w.z)) - Math.min(...wheels.map((w) => w.z))),
    };
    rec.spin = wheels.map(() => 0);
    view.mergeStill?.();
  }

  #unrig(rec) {
    const d = rec.def;
    if (!d) return;
    if (rec.kind === 'craft') this.crafts.unrig(rec);
    if (rec.kind === 'car') {
      d.rig?.removeFromParent();
      for (const m of d.hidden) m.visible = true;
      for (const g of d.owned) g.dispose();
      if (rec.view?.unmergeStill && this.entities.views.get(rec.id) === rec.view) rec.view.mergeStill(); // the wheels drawn merged with the rest again
    }
    rec.def = null;
    rec.sig = '';
  }

  /** The chassis: fixed while parked (made dynamic to drive, kinematic to follow). */
  #makeBody(rec) {
    const R = this.RAPIER, d = rec.def;
    this.#rootPose(rec, _v, _q);
    const body = this.world.createRigidBody(
      R.RigidBodyDesc.fixed().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCcdEnabled(true).setLinearDamping(0.03).setAngularDamping(0.9).setUserData(rec.id),
    );
    let desc = d.hull.length >= 12 ? R.ColliderDesc.convexHull(d.hull) : null;
    if (!desc) desc = R.ColliderDesc.cuboid(d.W / 2, Math.max(0.1, (d.H - d.clearance) / 2), d.L / 2).setTranslation(d.cx, (d.H + d.clearance) / 2, d.cz);
    const m = d.mass, h = d.H - d.clearance;
    desc.setMassProperties(m, { x: d.com.x, y: d.com.y, z: d.com.z }, { x: (m / 12) * (h * h + d.L * d.L), y: (m / 12) * (d.W * d.W + d.L * d.L), z: (m / 12) * (d.W * d.W + h * h) }, { x: 0, y: 0, z: 0, w: 1 });
    desc.setFriction(0.3).setRestitution(0.05).setCollisionGroups(this.groups.car);
    const c = this.world.createCollider(desc, body);
    this.physics.info.set(c.handle, { id: rec.id, kind: 'object' });
    rec.body = body;
    rec.collider = c;
    rec.p0.copy(_v); rec.p1.copy(_v);
    rec.q0.copy(_q); rec.q1.copy(_q);
    if (rec.remote && rec.mode === 'remote') this.#setMode(rec, 'remote', true);
  }

  #dropBody(rec) {
    if (rec.ctrl) this.world.removeVehicleController(rec.ctrl);
    rec.ctrl = null;
    if (rec.collider) this.physics.info.delete(rec.collider.handle);
    if (rec.body) this.world.removeRigidBody(rec.body);
    rec.body = rec.collider = null;
  }

  /** Where the frame F is now, from the object's root (world position and rotation). */
  #rootPose(rec, outP, outQ) {
    const root = rec.view.object;
    outP.copy(root.position);
    outQ.copy(root.quaternion).multiply(_q2.setFromAxisAngle(UP, rec.def.fy));
  }

  /** A parked car's body stays with its object (moved by the assistant, gliding to a saved pose). */
  #followRoot(rec) {
    this.#rootPose(rec, _v, _q);
    const t = rec.body.translation(), r = rec.body.rotation();
    if (Math.abs(t.x - _v.x) + Math.abs(t.y - _v.y) + Math.abs(t.z - _v.z) < 0.005 && Math.abs(r.x - _q.x) + Math.abs(r.y - _q.y) + Math.abs(r.z - _q.z) + Math.abs(r.w - _q.w) < 0.002) return;
    rec.body.setTranslation({ x: _v.x, y: _v.y, z: _v.z }, false);
    rec.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false);
    rec.p0.copy(_v); rec.p1.copy(_v);
    rec.q0.copy(_q); rec.q1.copy(_q);
  }

  /** A moving car simulated on this client (driven, rolling or shoved; solids.js lists them) is close. */
  #threatened(rec) {
    const threats = this.physics.solids?.threats;
    if (!threats?.length || !rec.def) return false;
    const t = rec.body.translation();
    for (const th of threats) {
      if (th.src !== rec && (th.x - t.x) ** 2 + (th.z - t.z) ** 2 < (th.r + rec.def.L / 2) ** 2) return true;
    }
    return false;
  }

  /** parked (fixed) · local / coast (dynamic, simulated here) · remote (kinematic, following). */
  #setMode(rec, mode, force = false) {
    if (rec.mode === mode && !force) return;
    rec.mode = mode;
    rec.woken = null;
    const b = rec.body;
    if (!b) return;
    const T = this.RAPIER.RigidBodyType;
    if (mode === 'local' || mode === 'coast') {
      if (b.bodyType() !== T.Dynamic) b.setBodyType(T.Dynamic, true);
      if (!rec.ctrl) this.#makeController(rec);
      b.wakeUp();
    } else {
      if (rec.ctrl) this.world.removeVehicleController(rec.ctrl);
      rec.ctrl = null;
      const want = mode === 'remote' ? T.KinematicPositionBased : T.Fixed;
      if (b.bodyType() !== want) b.setBodyType(want, true);
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    }
  }

  #makeController(rec) {
    const d = rec.def;
    const ctrl = this.world.createVehicleController(rec.body);
    ctrl.indexUpAxis = 1;
    ctrl.setIndexForwardAxis = 2; // (sic: Rapier's setter is named so) +Z is ahead
    const n = d.wheels.length;
    const eq = Math.min(SUSP.rest * 0.8, G / (n * SUSP.stiffness)); // spring compression at rest
    d.wheels.forEach((w, i) => {
      w.hy = w.y + SUSP.rest - eq; // hard point: the wheel sits where it is modeled when at rest
      ctrl.addWheel({ x: w.x, y: w.hy, z: w.z }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, SUSP.rest, w.radius);
      ctrl.setWheelSuspensionStiffness(i, SUSP.stiffness);
      ctrl.setWheelSuspensionCompression(i, SUSP.compression);
      ctrl.setWheelSuspensionRelaxation(i, SUSP.relaxation);
      ctrl.setWheelMaxSuspensionTravel(i, SUSP.travel);
      ctrl.setWheelMaxSuspensionForce(i, d.mass * G * 6);
      ctrl.setWheelFrictionSlip(i, GRIP);
      ctrl.setWheelSideFrictionStiffness(i, 1);
    });
    rec.ctrl = ctrl;
  }

  // ---- cars: driving ------------------------------------------------------------------

  #enterCar(rec) {
    let seat = 0;
    if (rec.remote?.occupied && performance.now() - rec.remote.last < FOLLOW_TIMEOUT) {
      seat = this.#passengerSeat(rec);
      if (!seat) return this.#notify('Someone is driving it, and there is no free seat.'), false;
    }
    this.mine = { rec, seat };
    if (seat === 0) {
      this.#setMode(rec, 'local');
      rec.input = { throttle: 0, steer: 0, handbrake: false, run: false };
      rec.sentAt = 0;
      rec.still = 0;
      rec.flip = 0;
    }
    hooks.player?.boarded?.(this.#handle(rec, seat));
    this.#notify(seat === 0
      ? 'Driving: W/S throttle and brake (S again to reverse), A/D steer, Space handbrake, L lights, R puts it back on its wheels, P first/third person, E gets out.'
      : 'You are a passenger. E gets out.');
    return true;
  }

  /** A free passenger seat (1..) in a car someone else drives, else 0. */
  #passengerSeat(rec) {
    const n = rec.def?.seats.length ?? 1;
    const taken = new Set(hooks.seatsTaken?.(rec.id) ?? []);
    for (let i = 1; i < n; i++) if (!taken.has(i)) return i;
    return 0;
  }

  #driveStep(rec, dt) {
    const b = rec.body, ctrl = rec.ctrl, d = rec.def;
    if (!ctrl) return;
    const driven = rec.mode === 'local' && this.mine?.rec === rec && this.mine.seat === 0;
    const inp = driven ? rec.input : { throttle: 0, steer: 0, handbrake: true };
    const v = b.linvel(), r = b.rotation();
    _q.set(r.x, r.y, r.z, r.w);
    const fwd = _v.set(0, 0, 1).applyQuaternion(_q);
    const speed = v.x * fwd.x + v.y * fwd.y + v.z * fwd.z;
    rec.speed = speed;
    const vmax = d.maxSpeed;
    // Steering: at speed only as much lock as the tyres can hold (bicycle model), eased in.
    const lock = Math.min(STEER, Math.atan((d.wheelbase * LATERAL) / Math.max(1, speed * speed)));
    const want = inp.steer * lock;
    const rate = (Math.abs(want) < Math.abs(rec.steer) ? 4 : 2.2) * dt;
    rec.steer += THREE.MathUtils.clamp(want - rec.steer, -rate, rate);
    // Throttle, brake, reverse. Rapier brakes only wheels without engine force.
    const n = d.wheels.length;
    const m = d.mass;
    let force = 0, brake = (m * COAST * dt) / n;
    if (inp.throttle > 0) {
      if (speed < -0.6) brake = (m * BRAKE * dt) / n;
      else force = m * d.accel * Math.max(0, 1 - (Math.max(0, speed) / vmax) ** 2);
    } else if (inp.throttle < 0) {
      if (speed > 0.6) brake = (m * BRAKE * dt) / n;
      else force = -m * d.accel * 0.6 * Math.max(0, 1 - Math.max(0, -speed) / REVERSE);
    }
    if (!driven) brake = (m * BRAKE * dt) / n;
    rec.brakeLights = brake > (m * COAST * dt) / n + 1e-6;
    const rear = d.wheels.filter((w) => !w.front).length || n;
    d.wheels.forEach((w, i) => {
      const hand = inp.handbrake && !w.front;
      ctrl.setWheelEngineForce(i, hand ? 0 : force / n);
      ctrl.setWheelBrake(i, hand ? Math.max(brake, (m * HANDBRAKE * dt) / rear) : brake);
      ctrl.setWheelSteering(i, w.front ? rec.steer : 0);
      ctrl.setWheelFrictionSlip(i, hand && Math.abs(speed) > 3 ? DRIFT_GRIP : GRIP);
    });
    ctrl.updateVehicle(dt, this.RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.carQuery, (c) => c.handle !== this.physics.charCollider.handle);
    // Downforce keeps it planted at speed; air drag on top of the engine's limit.
    const k = Math.min(1.5, (speed / vmax) ** 2);
    const up = _v2.set(0, 1, 0).applyQuaternion(_q);
    const down = m * G * DOWNFORCE * k * dt;
    b.applyImpulse({ x: -up.x * down, y: -up.y * down, z: -up.z * down }, true);
    // Upside down or on its side and stopped: back on its wheels after a moment.
    rec.flip = up.y < 0.35 && Math.abs(speed) < 1.5 ? (rec.flip ?? 0) + dt : 0;
    if (rec.flip > 2.5) this.#reset(rec, false);
    if (driven) b.wakeUp();
  }

  /** Back on its wheels, a little above where it is (R, or stuck upside down). */
  #reset(rec, home) {
    const b = rec.body;
    if (!b) return;
    const t = b.translation(), r = b.rotation();
    const yaw = yawOf(_q.set(r.x, r.y, r.z, r.w));
    let p = new THREE.Vector3(t.x, t.y, t.z);
    if (home) {
      this.#rootPose(rec, p, _q);
      p = p.clone();
    }
    const g = this.#groundBelow(rec, p.x, p.y + 3, p.z, 10);
    if (g !== null) p.y = g + 0.4;
    else p.y += 1;
    b.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
    _q.setFromAxisAngle(UP, yaw);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    b.setLinvel({ x: 0, y: 0, z: 0 }, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    rec.p0.copy(p); rec.p1.copy(p);
    rec.q0.copy(_q); rec.q1.copy(_q);
    rec.flip = 0;
  }

  /** Follower: replays the driver's poses FOLLOW_DELAY behind, as a kinematic body. */
  #followStep(rec, now) {
    const pose = samplePose(rec.remote?.samples ?? [], now - FOLLOW_DELAY);
    if (!pose || !rec.body) return;
    rec.body.setNextKinematicTranslation({ x: pose.p.x, y: pose.p.y, z: pose.p.z });
    rec.body.setNextKinematicRotation({ x: pose.q.x, y: pose.q.y, z: pose.q.z, w: pose.q.w });
  }

  /** The followed driver went quiet (left): it stays where it was last seen. */
  #lost(rec) {
    const r = rec.remote;
    rec.remote = null;
    if (rec.kind === 'car') this.#setMode(rec, 'parked');
    else if (rec.kind === 'craft') this.crafts.lost(rec, r?.samples.at(-1) ?? null);
    else this.#dismount(rec, r?.samples.at(-1) ?? null);
  }

  #renderCar(rec, alpha, dt, now) {
    const d = rec.def;
    const root = rec.view.object;
    let speed = 0, steer = 0;
    if (rec.mode === 'local' || rec.mode === 'coast') {
      if (!rec.body) return;
      _v.lerpVectors(rec.p0, rec.p1, alpha);
      _q.slerpQuaternions(rec.q0, rec.q1, alpha);
      speed = rec.speed;
    } else if (rec.mode === 'remote' && rec.remote) {
      const pose = samplePose(rec.remote.samples, now - FOLLOW_DELAY);
      if (!pose) return;
      _v.copy(pose.p);
      _q.copy(pose.q);
      speed = pose.s;
      steer = pose.st;
      const last = rec.remote.samples.at(-1);
      if (rec.remote.rest && now - FOLLOW_DELAY >= last.t) {
        // Parked where its driver left it; the saved pose follows as an entity update.
        rec.remote = null;
        if (rec.body) {
          rec.body.setTranslation({ x: last.p.x, y: last.p.y, z: last.p.z }, false);
          rec.body.setRotation({ x: last.q.x, y: last.q.y, z: last.q.z, w: last.q.w }, false);
        }
        this.#setMode(rec, 'parked');
      }
    } else return;
    rec.speed = speed;
    if (!d) {
      // Not measured yet (far away): the object follows the stream as it is.
      root.position.copy(_v);
      root.quaternion.copy(_q).multiply(_q2.setFromAxisAngle(UP, (rec.entity.facing_offset ?? 0) * D2R));
      return;
    }
    root.position.copy(_v);
    root.quaternion.copy(_q).multiply(_q2.setFromAxisAngle(UP, -d.fy));
    if (!d.pivots.length) return;
    // Wheels: spin with the ground speed, steer, ride the suspension.
    const ctrl = rec.mode === 'local' || rec.mode === 'coast' ? rec.ctrl : null;
    d.wheels.forEach((w, i) => {
      if (w.pivot < 0) return;
      const p = d.pivots[w.pivot];
      if (!p) return;
      let spin, st, y = w.y;
      if (ctrl) {
        spin = ctrl.wheelRotation(i) ?? 0;
        st = ctrl.wheelSteering(i) ?? 0;
        const len = ctrl.wheelSuspensionLength(i);
        if (len !== null && w.hy !== undefined) y = w.hy - len;
      } else {
        rec.spin[i] = (rec.spin[i] ?? 0) + (speed * dt) / w.radius;
        spin = rec.spin[i];
        st = w.front ? steer : 0;
      }
      p.group.position.set(p.center.x, y, p.center.z);
      p.group.rotation.set(spin % (Math.PI * 2), st, 0);
    });
  }

  #sendCar(rec, dt, now) {
    const b = rec.body;
    if (!b) return;
    const v = b.linvel(), w = b.angvel();
    const occupied = this.mine?.rec === rec;
    const still = Math.hypot(v.x, v.y, v.z) < 0.15 && Math.hypot(w.x, w.y, w.z) < 0.2;
    rec.still = still ? rec.still + dt : 0;
    const t = b.translation(), r = b.rotation();
    if (rec.woken) {
      // Gave way to a car passing close. Not pushed (yet): nothing to tell anyone, and parked
      // again once that car is gone. Pushed: from here on it is streamed and saved like a car left rolling.
      if (rec.woken.distanceTo(t) > 0.12) rec.woken = null;
      else {
        if (rec.still >= REST_TIME && !this.#threatened(rec)) this.#setMode(rec, 'parked');
        return;
      }
    }
    const p = [round(t.x, 1000), round(t.y, 1000), round(t.z, 1000)];
    const q = [round(r.x, 10000), round(r.y, 10000), round(r.z, 10000), round(r.w, 10000)];
    if (!occupied && rec.mode === 'coast' && rec.still >= REST_TIME) {
      // Parked: everyone puts it here, and the pose is saved with the world.
      this.#setMode(rec, 'parked');
      this.physics.send({ t: 'body', id: rec.id, p, q, r: 1 });
      this.#save(rec, _v.fromArray(p), _q.fromArray(q));
      return;
    }
    const hz = still ? IDLE_HZ : SEND_HZ;
    if (now - rec.sentAt < 1000 / hz - 4) return;
    rec.sentAt = now;
    this.physics.send({ t: 'body', id: rec.id, p, q, ...(occupied ? { d: 1 } : {}), s: round(rec.speed, 100), st: round(rec.steer, 1000) });
  }

  /** Saves where a car or animal stands now (position over the ground and heading). */
  #save(rec, p, q) {
    const e = rec.entity;
    const snap = e.snap_to_ground ?? true;
    const ground = snap ? this.entities.ground(p.x, p.z) : 0;
    const rootYaw = yawOf(q) - rec.def.fy;
    const deg = ((((rootYaw / D2R - (e.facing_offset ?? 0)) % 360) + 360) % 360);
    const y = Math.max(0, p.y - ground);
    const set = { position: [round(p.x, 100), round(y < 0.08 ? 0 : y, 100), round(p.z, 100)], rotation_y: round(deg, 10) };
    this.physics.send({ t: 'edit', id: rec.id, set });
  }

  /** Get-out spot for a seat: beside its door, else the other side, front, back, then on top. */
  #carExit(rec, seat) {
    const d = rec.def, b = rec.body;
    const t = b.translation(), r = b.rotation();
    const P = new THREE.Vector3(t.x, t.y, t.z), Q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const s = d.seats[Math.min(seat, d.seats.length - 1)];
    const side = s.x >= d.cx ? 1 : -1;
    const out = d.W / 2 + this.char.radius + 0.25;
    const tries = [[d.cx + side * out, s.z], [d.cx - side * out, s.z], [d.cx, d.cz + d.L / 2 + 0.6], [d.cx, d.cz - d.L / 2 - 0.6]];
    const yaw = yawOf(Q);
    for (const [x, z] of tries) {
      const w = new THREE.Vector3(x, 0, z).applyQuaternion(Q).add(P);
      const g = this.#groundBelow(rec, w.x, w.y + 2, w.z, 6);
      if (g === null) continue;
      w.y = g;
      if (this.#free(rec, w)) return { position: w, heading: yaw };
    }
    return { position: new THREE.Vector3(0, d.H + 0.05, d.cz).applyQuaternion(Q).add(P), heading: yaw };
  }

  /** Static or dynamic ground below a point within `max` meters, ignoring this vehicle. */
  #groundBelow(rec, x, y, z, max) {
    const R = this.RAPIER;
    const hit = this.world.castRay(new R.Ray({ x, y, z }, { x: 1e-5, y: -1, z: 1e-5 }), max, true, R.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.charQuery, this.physics.charCollider, rec.body ?? undefined);
    return hit ? y - hit.timeOfImpact : null;
  }

  /** Room for a standing person with feet at p. */
  #free(rec, p) {
    const R = this.RAPIER;
    const shape = new R.Capsule(this.char.half, this.char.radius);
    const hit = this.world.intersectionWithShape({ x: p.x, y: p.y + this.char.half + this.char.radius + 0.05, z: p.z }, { x: 0, y: 0, z: 0, w: 1 }, shape, R.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.charQuery, this.physics.charCollider, rec.body ?? undefined);
    return !hit;
  }

  #clearance(rec, origin, dir, len) {
    const R = this.RAPIER;
    const ride = rec.kind === 'mount' ? this.physics.capsuleCollider?.('mount') : rec.kind === 'craft' ? this.physics.capsuleCollider?.('craft') : null;
    const hit = this.world.castRay(new R.Ray(origin, dir), len, true, R.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.camera, ride ?? this.physics.charCollider, rec.body ?? undefined);
    return hit ? hit.timeOfImpact : len;
  }

  #yaw(rec) {
    if (rec.kind === 'car') {
      const root = rec.view.object;
      return yawOf(_q.copy(root.quaternion).multiply(_q2.setFromAxisAngle(UP, rec.def?.fy ?? 0)));
    }
    if (rec.kind === 'craft' && !rec.ride) return yawOf(_q.copy(rec.view.object.quaternion).multiply(_q2.setFromAxisAngle(UP, rec.def?.fy ?? 0)));
    return rec.ride ? rec.ride.heading : rec.view.object.rotation.y + (rec.def?.fy ?? 0);
  }

  #focus(rec, out) {
    const d = rec.def, root = rec.view.object;
    if (rec.kind === 'car') {
      out.set(d.cx, d.H + 0.5, d.cz).applyAxisAngle(UP, d.fy).divideScalar(d.scale);
      return root.localToWorld(out);
    }
    if (rec.kind === 'craft') {
      // Over the seats (a ship's masts or a tail fin are not what the camera looks at).
      out.set(d.cx, Math.min(d.minY + d.H, d.seatF.y + 1.6) + 0.4, d.cz).applyAxisAngle(UP, d.fy).divideScalar(d.scale);
      return root.localToWorld(out);
    }
    out.set(d.seatF.x, d.seatF.y + 1.25, d.seatF.z).applyAxisAngle(UP, d.fy).divideScalar(d.scale);
    return root.localToWorld(out);
  }

  // ---- mounts ---------------------------------------------------------------------------

  /** Measures an animal in its own frame (+Z its front): size, the height of its back, the saddle. */
  #rigMount(rec) {
    const view = rec.view, e = view.entity, root = view.object;
    root.updateMatrixWorld(true);
    const scale = root.scale.x || 1;
    const fy = -(e.facing_offset ?? 0) * D2R;
    const F = new THREE.Matrix4().compose(root.position, root.quaternion, ONE).multiply(new THREE.Matrix4().makeRotationY(fy));
    const inv = F.invert();
    const pts = [];
    const meshes = [];
    view.model.traverseVisible((o) => o.isMesh && o.geometry?.attributes?.position && meshes.push(o));
    const total = meshes.reduce((n, m) => n + m.geometry.attributes.position.count, 0);
    const every = Math.max(1, Math.ceil(total / 8000));
    const box = new THREE.Box3();
    for (const mesh of meshes) {
      const pos = mesh.geometry.attributes.position;
      _m.multiplyMatrices(inv, mesh.matrixWorld);
      for (let i = 0; i < pos.count; i += every) {
        _v.fromBufferAttribute(pos, i);
        if (mesh.isSkinnedMesh) mesh.applyBoneTransform(i, _v);
        _v.applyMatrix4(_m);
        box.expandByPoint(_v);
        pts.push(_v.x, _v.y, _v.z);
      }
    }
    if (box.isEmpty()) throw new Error('no model');
    const size = box.getSize(new THREE.Vector3());
    const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
    const L = size.z, W = size.x, H = size.y;
    // The back: the highest point around the middle of the body (the head is further forward).
    const zc = cz + L * 0.03;
    let back = -Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      if (Math.abs(pts[i + 2] - zc) < L * 0.1 && Math.abs(pts[i] - cx) < W * 0.3) back = Math.max(back, pts[i + 1]);
    }
    if (!Number.isFinite(back) || back < H * 0.3) back = H * 0.62;
    const walk = view.gaitSpeed?.('walk') ?? null;
    const run = view.gaitSpeed?.('run') ?? null;
    const asked = Number(e.interact?.max_speed) > 0 ? Math.min(40, Number(e.interact.max_speed)) : null;
    const walkSpeed = THREE.MathUtils.clamp(walk ?? 1.6, 0.6, 3);
    const runSpeed = Math.min(asked ?? 40, Math.max(run ?? walkSpeed * 3.2, walkSpeed * 1.8));
    const radius = THREE.MathUtils.clamp(Math.max(W / 2, L * 0.28), 0.3, 0.9);
    const seatF = new THREE.Vector3(cx, back + 0.07, zc);
    rec.def = {
      fy, scale, L, W, H, cx, cz, back, seatF, seats: [seatF], walk: walkSpeed, run: runSpeed,
      radius, height: THREE.MathUtils.clamp(back + 0.1, radius * 2 + 0.05, 3.5),
    };
  }

  #enterMount(rec) {
    if (rec.remote?.occupied && performance.now() - rec.remote.last < FOLLOW_TIMEOUT) return this.#notify('Someone is riding it.'), false;
    const root = rec.view.object;
    rec.remote = null;
    rec.mode = 'local';
    rec.blend = null;
    rec.ride = { pos: root.position.clone(), heading: root.rotation.y + rec.def.fy, speed: 0, actual: 0, vy: 0, grounded: true };
    rec.sentAt = 0;
    this.mine = { rec, seat: 0 };
    hooks.player?.boarded?.(this.#handle(rec, 0));
    this.#notify(`Riding: W walk, Shift+W run, A/D turn, S stop, P first/third person, E gets off.`);
    return true;
  }

  /** One frame of riding (player.js update, before the animal is drawn). */
  #rideStep(rec, dt, inp) {
    const m = rec.ride, d = rec.def;
    if (!m) return;
    const want = inp.throttle > 0 ? (inp.run ? d.run : d.walk) : 0;
    const acc = want > m.speed ? 2.2 + d.run * 0.12 : inp.throttle < 0 ? 7 : 3.5;
    m.speed += THREE.MathUtils.clamp(want - m.speed, -acc * dt, acc * dt);
    const turn = 2.1 / (1 + m.speed / 5);
    m.heading += inp.steer * turn * dt;
    m.vy = m.grounded ? -1 : Math.max(-40, m.vy - 20 * dt);
    const move = new THREE.Vector3(Math.sin(m.heading) * m.speed * dt, m.vy * dt, Math.cos(m.heading) * m.speed * dt);
    const before = m.pos.clone();
    const physics = this.physics;
    const r = physics.moveCapsule('mount', m.pos, move, dt, { radius: d.radius, height: d.height });
    m.pos.copy(r.position);
    m.grounded = r.grounded;
    const floor = this.entities.ground(m.pos.x, m.pos.z);
    if (m.pos.y < floor - 0.4) (m.pos.y = floor), (m.grounded = true);
    const moved = Math.hypot(m.pos.x - before.x, m.pos.z - before.z) / Math.max(dt, 1e-4);
    m.actual += (Math.min(moved, d.run * 1.3) - m.actual) * (1 - Math.exp(-dt * 8));
    if (moved < m.speed * 0.3 && m.speed > 1) m.speed = Math.max(moved, m.speed - 6 * dt); // walked into a wall
    rec.speed = m.actual;
  }

  /** entities.js asks every frame: the pose of a ridden (or followed, or returning) animal, or null. */
  #mountPose(rec, dt) {
    const d = rec.def;
    if (!d) return null;
    const e = rec.view.entity;
    const fo = (e.facing_offset ?? 0) * D2R;
    if (rec.kind === 'craft') {
      // Flown, floated or followed: craft.js. Otherwise as any animal nobody rides (below).
      const pose = this.crafts.ridden(rec);
      if (pose || rec.mode !== 'idle') return pose;
    } else if (rec.mode === 'local' && rec.ride) {
      const m = rec.ride;
      return { x: m.pos.x, y: m.pos.y, z: m.pos.z, heading: m.heading + fo, moving: m.actual > 0.25, speed: m.actual };
    }
    if (rec.mode === 'remote' && rec.remote) {
      const now = performance.now();
      const pose = samplePose(rec.remote.samples, now - FOLLOW_DELAY);
      if (!pose) return null;
      const last = rec.remote.samples.at(-1);
      if (rec.remote.rest && now - FOLLOW_DELAY >= last.t) {
        rec.remote = null;
        this.#dismount(rec, last);
      }
      return { x: pose.p.x, y: pose.p.y, z: pose.p.z, heading: yawOf(pose.q) + fo, moving: Math.abs(pose.s) > 0.25, speed: Math.abs(pose.s) };
    }
    if (rec.blend) return this.#returning(rec, dt, fo);
    if (rec.hold) {
      // Stays where its rider left it until the saved pose comes back (or a while passes).
      if (performance.now() > rec.hold.until || sameSpot(e, rec.hold)) {
        rec.hold = null;
        return null;
      }
      return { x: rec.hold.p.x, y: rec.hold.p.y, z: rec.hold.p.z, heading: rec.hold.heading + fo, moving: false, speed: 0 };
    }
    return null;
  }

  /**
   * Nobody on it any more (local rider got off, or the followed rider's last pose): an animal
   * with a behavior walks back to its route; one without stays and its pose is saved.
   */
  #dismount(rec, last = null) {
    const root = rec.view.object;
    const e = rec.view.entity;
    const fo = (e.facing_offset ?? 0) * D2R;
    const p = last ? last.p.clone() : rec.ride ? rec.ride.pos.clone() : root.position.clone();
    const heading = last ? yawOf(last.q) : rec.ride ? rec.ride.heading : root.rotation.y - fo;
    const wasLocal = rec.mode === 'local';
    rec.mode = 'idle';
    rec.ride = null;
    rec.speed = 0;
    const moving = e.behavior && e.behavior.type !== 'none' && e.behavior.type !== 'follow';
    if (wasLocal) {
      _q.setFromAxisAngle(UP, heading);
      this.physics.send({ t: 'body', id: rec.id, p: [round(p.x, 1000), round(p.y, 1000), round(p.z, 1000)], q: [0, round(_q.y, 10000), 0, round(_q.w, 10000)], r: 1 });
      if (!moving) this.#save(rec, p, _q.setFromAxisAngle(UP, heading));
    }
    if (moving) rec.blend = { from: p, heading, t: 0, last: p.clone() };
    else rec.hold = { p, heading, until: performance.now() + 8000, position: [p.x, p.z] };
  }

  /** Walks from where the rider left it back onto its behavior's route. */
  #returning(rec, dt, fo) {
    const b = rec.blend, e = rec.view.entity;
    const target = behaviorPose(e, this.entities.clock() - (e.t0 ?? 0) / 1000, this.entities.zoneCtx());
    if (!target) return (rec.blend = null);
    if (b.T === undefined) b.T = THREE.MathUtils.clamp(Math.hypot(target.x - b.from.x, target.z - b.from.z) / 2.2, 0.4, 8);
    b.t += dt;
    const k = Math.min(1, b.t / b.T);
    const s = k * k * (3 - 2 * k);
    const x = b.from.x + (target.x - b.from.x) * s, z = b.from.z + (target.z - b.from.z) * s;
    const dx = x - b.last.x, dz = z - b.last.z;
    const speed = Math.hypot(dx, dz) / Math.max(dt, 1e-4);
    if (speed > 0.05) b.heading = Math.atan2(dx, dz);
    b.last.set(x, 0, z);
    if (k >= 1) rec.blend = null;
    return { x, y: this.entities.ground(x, z) + (e.position[1] ?? 0), z, heading: (k >= 1 ? target.heading : b.heading) + fo, moving: speed > 0.25, speed };
  }

  #mountExit(rec) {
    const d = rec.def, m = rec.ride;
    const P = m ? m.pos.clone() : rec.view.object.position.clone();
    const h = m ? m.heading : this.#yaw(rec);
    const Q = new THREE.Quaternion().setFromAxisAngle(UP, h);
    const out = d.W / 2 + this.char.radius + 0.3;
    for (const [x, z] of [[out, 0], [-out, 0], [0, -d.L / 2 - 0.5], [0, d.L / 2 + 0.5]]) {
      const w = new THREE.Vector3(d.cx + x, 0, d.cz + z).applyQuaternion(Q).add(P);
      const g = this.#groundBelow(rec, w.x, w.y + 2, w.z, 6);
      if (g === null) continue;
      w.y = g;
      if (this.#free(rec, w)) return { position: w, heading: h };
    }
    return { position: P.clone().addScaledVector(new THREE.Vector3(1, 0, 0).applyQuaternion(Q), out), heading: h };
  }

  #sendMount(rec, dt, now) {
    const m = rec.ride;
    if (!m) return;
    const hz = m.actual > 0.05 ? SEND_HZ : IDLE_HZ;
    if (now - rec.sentAt < 1000 / hz - 4) return;
    rec.sentAt = now;
    _q.setFromAxisAngle(UP, m.heading);
    this.physics.send({ t: 'body', id: rec.id, p: [round(m.pos.x, 1000), round(m.pos.y, 1000), round(m.pos.z, 1000)], q: [0, round(_q.y, 10000), 0, round(_q.w, 10000)], d: 1, s: round(m.actual, 100) });
  }

  // ---- helpers ------------------------------------------------------------------------------

  #playerAt(out) {
    const pl = hooks.player;
    return out.copy(pl?.position && pl.mode !== 'fly' ? pl.position : this.physics.camera.position);
  }

  #notify(text) {
    hooks.player?.notify?.(text);
  }

  /** Speed while driving or riding (bottom of the screen). */
  #showHud() {
    const mine = this.mine;
    if (!mine) {
      if (this.hud) this.hud.style.display = 'none';
      return;
    }
    if (!this.hud) {
      this.hud = document.createElement('div');
      this.hud.id = 'drive-hud';
      Object.assign(this.hud.style, { position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)', padding: '4px 12px', borderRadius: '8px', background: 'rgba(8,12,28,0.6)', color: '#e8f4ff', font: '600 15px system-ui, sans-serif', pointerEvents: 'none', zIndex: 4 });
      document.body.append(this.hud);
    }
    const kmh = Math.round(Math.abs(mine.rec.speed ?? 0) * 3.6);
    const text = `${kmh} km/h${mine.rec.kind === 'car' && (mine.rec.speed ?? 0) < -0.3 ? ' · R' : ''}${mine.rec.kind === 'craft' ? mine.rec.hud ?? '' : ''}`;
    if (this.hud.textContent !== text) this.hud.textContent = text;
    this.hud.style.display = '';
  }
}

const _q2 = new THREE.Quaternion();

/**
 * A car's meshes as parts in its frame F (root position and rotation, turned by fy; meters,
 * root scale left out): [{ geometry, material, matrix, name }], the matching meshes, and bounds.
 */
function carParts(view, fy) {
  const root = view.object;
  const F = new THREE.Matrix4().compose(root.position, root.quaternion, ONE).multiply(new THREE.Matrix4().makeRotationY(fy));
  const inv = F.invert();
  const parts = [], meshes = [];
  const box = new THREE.Box3(), b = new THREE.Box3();
  view.model.traverseVisible((o) => {
    if (!o.isMesh || o.isInstancedMesh || !o.geometry?.attributes?.position) return;
    const matrix = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    box.union(b.copy(o.geometry.boundingBox).applyMatrix4(matrix));
    if (o.isSkinnedMesh) return; // posed by bones: never cut (it stays as it is)
    const names = [];
    for (let n = o; n && n !== view.model; n = n.parent) if (n.name) names.unshift(n.name);
    parts.push({ geometry: o.geometry, material: o.material, matrix, name: names.join('/') });
    meshes.push(o);
  });
  return { parts, meshes, box };
}

/** Heading (radians about +Y, 0 = +Z) of a rotation. */
function yawOf(q) {
  const z = _yv.set(0, 0, 1).applyQuaternion(q);
  if (Math.hypot(z.x, z.z) > 0.2) return Math.atan2(z.x, z.z);
  const x = _yv.set(1, 0, 0).applyQuaternion(q);
  return Math.atan2(x.x, x.z) - Math.PI / 2;
}
const _yv = new THREE.Vector3();

/** Interpolated pose (p, q, s, st) at time t (ms) from timestamped samples; old ones are dropped. */
function samplePose(s, t) {
  if (!s.length) return null;
  while (s.length > 2 && s[1].t <= t) s.shift();
  const a = s[0], b = s[1];
  if (!b || t <= a.t) return a;
  if (t >= b.t) return b;
  const k = (t - a.t) / (b.t - a.t);
  return { p: new THREE.Vector3().lerpVectors(a.p, b.p, k), q: new THREE.Quaternion().slerpQuaternions(a.q, b.q, k), s: a.s + (b.s - a.s) * k, st: a.st + (b.st - a.st) * k };
}

/** The entity has the position of a hold (its saved pose came back). */
function sameSpot(e, hold) {
  const p = e.position ?? [];
  return Math.abs(p[0] - hold.position[0]) < 0.05 && Math.abs(p[2] - hold.position[1]) < 0.05;
}

const round = (n, f) => Math.round(n * f) / f;
