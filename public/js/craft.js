// The general controller: anything with interact.control (control-spec.js) that is not a plain
// car or a plain ground mount. One set of rules moves a plane, a helicopter, a boat, a
// submarine, a flying car, a hoverboard, a UFO, a dragon or a magic carpet; what differs is
// only the control settings. vehicles.js owns the records, the seats, the E key and the
// camera handle, and calls in here for records of kind 'craft'.
//
// How it moves (step): kinematic, one step per frame while someone pilots it.
//   - It is always in one medium: 'ground', 'air', 'water' or 'underwater' (space is air
//     without gravity or drag). The medium follows from where it is and what control.medium
//     allows: a flying car on the ground drives, Space lifts it off; a seaplane floats until it
//     takes off; a submarine dives from the surface; a boat stops at the shore.
//     In a medium that is not its own it still moves, slowly: a plane taxis on the ground and
//     on water (half speed), a beached boat or a car in a lake crawls (15 %).
//   - Collisions: physics.moveCapsule with a capsule of its size (free: no steps, no ground
//     snapping, off the ground), so it slides along terrain, buildings, objects, cars and people.
//     Water: entities.waterLevel. A boat rides at the level minus its draft and is refused where
//     the water is too shallow; a submarine stays below the surface.
//   - arcade (default): speed follows the keys; with the pitch axis the craft goes where the
//     view points (mouse); gravity 'on' falls unless it thrusts up, 'off' / hover stays where
//     it is, 'while_idle' sinks gently once let go. hover_height floats over the surface below.
//   - sim (in the air, without hover): thrust and drag, lift from speed (stall below 35 % of
//     top speed: the nose drops and it sinks), A/D bank and the bank turns it, Space/C work the
//     elevator, climbing costs speed.
// Bodies: a vehicle-type craft has a kinematic hull (walls to people and cars); while piloted
//   here the hull ignores the pilot's own capsule. Mount-type craft are posed through
//   view.ridden (entities.js: gait or fly clip) and get their capsule from solids.js.
// Leaving it in mid-air: a craft that holds its altitude (hover, gravity off, hover_height)
//   stays there and is saved there; any other glides down at up to 5 m/s by itself, still
//   simulated by whoever left it, and is saved where it lands. The player steps out beside it,
//   onto dry land when it floats (within 60 m), and simply falls when it is high up (there is
//   no fall damage).
// Sync: the 'body' relay as for cars: { p, q (heading, pitch and roll), d, s }.

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { zoneAt } from './zones.js';
import { resolveControl, controlKeys, controlVerb } from './control-spec.js';

const D2R = Math.PI / 180;
const G = 9.81;
const SEND_HZ = 18;
const IDLE_HZ = 2;
const FOLLOW_DELAY = 150;
const STALL = 0.35; // sim: stall speed as a share of the top speed
const UP = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Z = new THREE.Vector3(0, 0, 1);
const ONE = new THREE.Vector3(1, 1, 1);
const SPIN = /propell|(^|[^a-z])props?([^a-z]|$)|rotor|blade|turbine|airscrew|(^|[^a-z])fan([^a-z]|$)/i;
const WHEEL = /wheel|tyre|tire/i;
const EMPTY = new Set();
const COAST = { throttle: 0, steer: 0, strafe: 0, vert: 0, boost: false, controls: null, third: true, coast: true };
const clamp = THREE.MathUtils.clamp;
const round = (n, f) => Math.round(n * f) / f;
const shortAngle = (from, to) => ((((to - from + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;

const _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _m = new THREE.Matrix4(), _b = new THREE.Box3();

export class Crafts {
  /** host: the Vehicles (its physics, entities, mine, occupied(), notify()). */
  constructor(host) {
    this.host = host;
    this.physics = host.physics;
    this.RAPIER = host.RAPIER;
    this.world = host.world;
    this.entities = host.entities;
    this.groups = host.groups;
    this.char = host.char;
    this.time = 0;
  }

  // ---- measuring ---------------------------------------------------------------------

  /**
   * Measures the model in its own frame F (origin at the object's origin, +Z its front, meters):
   * size, the seats, the capsule that moves it, a hull, and the parts that spin.
   */
  rig(rec) {
    const view = rec.view, e = view.entity, root = view.object;
    root.updateMatrixWorld(true);
    const scale = root.scale.x || 1;
    let fy = -(e.facing_offset ?? 0) * D2R;
    const meshes = [];
    view.model.traverseVisible((o) => o.isMesh && !o.isInstancedMesh && o.geometry?.attributes?.position && meshes.push(o));
    const total = meshes.reduce((n, m) => n + m.geometry.attributes.position.count, 0);
    const every = Math.max(1, Math.ceil(total / 6000));
    let pts = [];
    const box = new THREE.Box3();
    const sample = () => {
      const inv = new THREE.Matrix4().compose(root.position, root.quaternion, ONE).multiply(new THREE.Matrix4().makeRotationY(fy)).invert();
      pts = [];
      box.makeEmpty();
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
    };
    sample();
    if (box.isEmpty()) throw new Error('no model');
    if (rec.type !== 'mount' && !e.align_long && e.facing_offset === undefined) {
      // Which way is the nose? A machine is the same left and right but not front and back: when
      // its points are lopsided along X and balanced along Z, it was modeled sideways (a plane whose
      // wings run along Z). The heavier end (engine, wings, cabin; not the tail) is the front.
      let mx = 0, mz = 0;
      for (let i = 0; i < pts.length; i += 3) (mx += pts[i]), (mz += pts[i + 2]);
      const n = pts.length / 3 || 1;
      const ox = (mx / n - (box.min.x + box.max.x) / 2) / Math.max(0.05, box.max.x - box.min.x);
      const oz = (mz / n - (box.min.z + box.max.z) / 2) / Math.max(0.05, box.max.z - box.min.z);
      if (Math.abs(ox) > 0.03 && Math.abs(ox) > Math.abs(oz) * 2.5) {
        fy += (Math.sign(ox) * Math.PI) / 2;
        sample();
      }
    }
    const size = box.getSize(new THREE.Vector3());
    const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
    const L = Math.max(0.05, size.z), W = Math.max(0.05, size.x), H = Math.max(0.05, size.y);
    const mount = rec.type === 'mount';
    const run = mount ? view.gaitSpeed?.('run') ?? null : null;
    const cfg = resolveControl(e.interact, { gait: run ? clamp(run, 4, 40) : undefined });
    const fluid = cfg.has.air || cfg.has.space;
    // The top around the middle: an animal's back, a carpet's or a board's surface.
    const zc = cz + (mount ? L * 0.03 : 0);
    let back = -Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      if (Math.abs(pts[i + 2] - zc) < L * 0.12 && Math.abs(pts[i] - cx) < W * 0.3) back = Math.max(back, pts[i + 1]);
    }
    if (!Number.isFinite(back)) back = box.max.y;
    if (mount && back < box.min.y + H * 0.3) back = box.min.y + H * 0.62;
    const onTop = mount || H < 1.3;
    const seatY = cfg.seatHeight ?? (onTop ? back + 0.05 : box.min.y + clamp(H * 0.38, 0.45, Math.max(0.45, H - 0.95)));
    const abreast = !mount && W >= 1.7 ? 2 : 1;
    const sx = abreast === 2 ? Math.min(0.45, W * 0.2) : 0;
    const z0 = zc + (mount ? 0 : fluid && !onTop ? L * 0.1 : cfg.seats > abreast ? Math.min(0.5, L * 0.08) : 0);
    const seats = [];
    for (let i = 0; i < cfg.seats; i++) {
      const row = Math.floor(i / abreast), col = i % abreast;
      const z = z0 - row * 0.95;
      if (i && z < box.min.z + 0.3) break;
      seats.push(new THREE.Vector3(cx + (abreast === 2 ? (col ? -sx : sx) : 0), seatY, z));
    }
    const radius = clamp(Math.max(W / 2, L * 0.3), 0.3, Math.max(0.35, Math.min(3, H * 0.6)));
    const step = Math.max(1, Math.ceil(pts.length / 3 / 500)) * 3;
    const hull = [];
    for (let i = 0; i < pts.length; i += step) hull.push(pts[i], pts[i + 1], pts[i + 2]);

    // Parts that turn: propellers and rotors (while someone flies it), wheels (with the ground speed).
    const spinners = [];
    const vis = cfg.visual;
    const all = meshes.length;
    const find = (re, kind) => view.model.traverse((o) => {
      if (o === view.model || o.isBone || o.isSkinnedMesh || spinners.length >= 16 || !re.test(o.name)) return;
      if (spinners.some((s) => isAncestor(s.node, o))) return;
      let n = 0;
      o.traverse((m) => m.isMesh && n++);
      if (!n || (n >= all && all > 0)) return; // not the whole model
      const sp = spinner(o, kind, vis.spin_axis);
      if (sp) spinners.push(sp);
    });
    if (vis.spin_parts) {
      let re = SPIN;
      if (typeof vis.spin_parts === 'string') {
        try {
          re = new RegExp(vis.spin_parts, 'i');
        } catch {
          re = SPIN;
        }
      }
      find(re, 'spin');
    }
    if (vis.spin_wheels) find(WHEEL, 'wheel');

    rec.def = {
      fy, scale, cfg, mount, L, W, H, cx, cz, minY: box.min.y, back, seats, seatF: seats[0], radius,
      height: clamp(H, radius * 2 + 0.05, radius * 2 + 3),
      draft: cfg.draft ?? clamp(Math.min(H, 6) * 0.15, 0.05, 1.2),
      gait: run ? clamp(run, 3, 40) : null, walk: mount ? view.gaitSpeed?.('walk') ?? null : null,
      hull: new Float32Array(hull), spinners,
      spinRate: clamp(Number(vis.spin_speed) || 10, 0.1, 60) * Math.PI * 2,
    };
  }

  unrig(rec) {
    for (const s of rec.def?.spinners ?? []) {
      s.node.position.copy(s.pos);
      s.node.quaternion.copy(s.quat);
    }
  }

  /** The hull of a vehicle-type craft: kinematic, a wall to people and cars. */
  makeBody(rec) {
    const R = this.RAPIER, d = rec.def;
    if (d.mount) return;
    const root = rec.view.object;
    const yaw = this.#rootYaw(rec);
    _q.setFromAxisAngle(UP, yaw);
    const body = this.world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased().setTranslation(root.position.x, root.position.y, root.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setUserData(rec.id),
    );
    let desc = d.hull.length >= 12 ? R.ColliderDesc.convexHull(d.hull) : null;
    if (!desc) desc = R.ColliderDesc.cuboid(d.W / 2, d.H / 2, d.L / 2).setTranslation(d.cx, d.minY + d.H / 2, d.cz);
    desc.setFriction(0.5).setRestitution(0).setCollisionGroups(rec.mode === 'local' || rec.mode === 'coast' ? this.groups.craft : this.groups.car);
    const c = this.world.createCollider(desc, body);
    this.physics.info.set(c.handle, { id: rec.id, kind: 'object' });
    rec.body = body;
    rec.collider = c;
  }

  /** A craft nobody moves: its hull stays with its object (moved by the assistant or a saved pose). */
  followRoot(rec) {
    const b = rec.body;
    if (!b) return;
    const root = rec.view.object;
    _q.setFromAxisAngle(UP, this.#rootYaw(rec));
    const t = b.translation(), r = b.rotation();
    if (Math.abs(t.x - root.position.x) + Math.abs(t.y - root.position.y) + Math.abs(t.z - root.position.z) < 0.005 && Math.abs(r.y - _q.y) + Math.abs(r.w - _q.w) < 0.002) return;
    b.setTranslation({ x: root.position.x, y: root.position.y, z: root.position.z }, false);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false);
  }

  #rootYaw(rec) {
    return yawOf(_q2.copy(rec.view.object.quaternion).multiply(_q.setFromAxisAngle(UP, rec.def?.fy ?? 0)));
  }

  #hullGroups(rec, piloted) {
    rec.collider?.setCollisionGroups(piloted ? this.groups.craft : this.groups.car);
  }

  // ---- taking control ------------------------------------------------------------------

  label(rec) {
    const verb = controlVerb(rec.entity.interact);
    if (!this.host.occupied(rec.id)) return ['E', verb];
    return rec.def && this.host.passengerSeat(rec) ? ['E', 'Get in'] : ['', rec.type === 'mount' ? 'Someone is riding it' : 'Someone is at the controls'];
  }

  /** The on-screen hint when taking control. */
  hint(rec) {
    const cfg = rec.def.cfg;
    return `${controlVerb(rec.entity.interact)}: ${controlKeys(cfg).join(' · ')}.`;
  }

  /** The short version next to "E · Get out". */
  shortHint(rec) {
    return controlKeys(rec.def.cfg).slice(0, -3).join(' · ').replace(/ forward and back| and down| sideways/g, '');
  }

  /** The local player takes the controls (seat 0). */
  start(rec) {
    const root = rec.view.object;
    rec.remote = null;
    rec.blend = rec.hold = null;
    if (rec.mode !== 'coast' || !rec.ride) {
      const heading = this.#rootYaw(rec);
      rec.ride = { pos: root.position.clone(), heading, pitch: 0, roll: 0, bank: 0, speed: 0, side: 0, vy: 0, fall: 0, vel: new THREE.Vector3(), medium: 'ground', grounded: true, actual: 0, mouse: false, air: 0, spin: 0 };
      rec.ride.medium = this.#mediumAt(rec, rec.ride.pos);
    }
    rec.ride.mouse = false;
    rec.mode = 'local';
    rec.sentAt = 0;
    this.#hullGroups(rec, true);
  }

  /** Which medium a craft at p is in (when someone takes control). */
  #mediumAt(rec, p) {
    const d = rec.def, M = d.cfg.has, ent = this.entities;
    const level = ent.waterLevel(p.x, p.z), bed = ent.ground(p.x, p.z);
    if (level > bed + 0.3 && p.y <= level + 0.3) return M.underwater && (!M.water || p.y < level - d.draft - 1) ? 'underwater' : 'water';
    if (d.cfg.hoverHeight > 0) return 'air';
    if (p.y - bed > 0.6 && !this.#groundBelow(rec, p.x, p.y + 0.5, p.z, 1.2)) return 'air';
    return 'ground';
  }

  /** The keys of this frame (player.js update, through the handle). */
  input(rec, controls) {
    const cfg = rec.def.cfg;
    const k = controls.enabled ? controls.keys : EMPTY;
    const on = (...codes) => codes.some((c) => k.has(c));
    const ad = (on('KeyA', 'ArrowLeft') ? 1 : 0) - (on('KeyD', 'ArrowRight') ? 1 : 0);
    const turns = cfg.ax.yaw || (cfg.style === 'sim' && cfg.ax.roll);
    if (rec.driver) return { throttle: (on('KeyW', 'ArrowUp') ? 1 : 0) - (on('KeyS', 'ArrowDown') ? 1 : 0), steer: ad, strafe: (on('KeyX') ? 1 : 0) - (on('KeyZ') ? 1 : 0), vert: (on('Space') ? 1 : 0) - (on('KeyC') ? 1 : 0), boost: on('ShiftLeft', 'ShiftRight'), controls, third: hooks.player?.mode !== 'first', coast: false };
    return {
      throttle: (on('KeyW', 'ArrowUp') ? 1 : 0) - (on('KeyS', 'ArrowDown') ? 1 : 0),
      steer: turns ? ad : 0,
      strafe: cfg.ax.strafe ? (turns ? (on('KeyX') ? 1 : 0) - (on('KeyZ') ? 1 : 0) : -ad) : 0, // +1 = to the right
      vert: (on('Space') ? 1 : 0) - (on('KeyC') ? 1 : 0),
      boost: on('ShiftLeft', 'ShiftRight'),
      controls,
      third: hooks.player?.mode !== 'first',
      coast: false,
    };
  }

  /** R: level, stopped, and a little above where it is if it sits on something. */
  reset(rec) {
    const s = rec.ride;
    if (!s) return;
    s.pitch = s.roll = s.bank = s.speed = s.side = s.vy = s.fall = 0;
    s.vel.set(0, 0, 0);
    if (s.medium === 'ground') s.pos.y += 0.3;
  }

  // ---- one frame of movement -------------------------------------------------------------

  step(rec, dt, inp) {
    const s = rec.ride, d = rec.def;
    if (!s || !d) return;
    if (rec.driver && !inp.coast) return this.#scripted(rec, dt, inp);
    const cfg = d.cfg, M = cfg.has, ax = cfg.ax, ent = this.entities;
    dt = clamp(dt, 1e-4, 0.1);
    const p = s.pos;
    const level = ent.waterLevel(p.x, p.z), bed = ent.ground(p.x, p.z);
    const wet = level > bed + 0.3;
    const floatY = level - d.draft;
    const hoverer = cfg.hoverHeight > 0;
    const canFly = M.air || M.space || hoverer;

    // Which medium it is in.
    let cur = s.medium;
    if (hoverer) cur = 'air';
    else if (cur === 'ground' && wet && p.y <= floatY + 0.05) cur = M.underwater && !M.water ? 'underwater' : 'water';
    else if ((cur === 'water' || cur === 'underwater') && !wet) cur = 'ground';
    const native = hoverer || M[cur] || (cur === 'air' && M.space);
    let vmax = Math.max(1.5, cfg.speed * (native ? 1 : canFly && cur !== 'air' ? 0.5 : 0.15));
    if (d.mount && cur === 'ground' && d.gait) vmax = Math.min(vmax, inp.boost ? d.gait : Math.max(d.walk ?? 0, d.gait * 0.4)); // an animal walks, Shift runs
    const boost = inp.boost && !(d.mount && cur === 'ground' && d.gait) ? cfg.boost : 1;
    const c = inp.controls;
    const sim = cfg.style === 'sim' && cur === 'air' && M.air && !cfg.hover && !hoverer;
    const spacey = cur === 'air' && M.space && !hoverer && (!M.air || p.y - bed > 200);
    const vs = cfg.speed * STALL;

    // The view steers (arcade, pitch axis): heading and climb follow where the camera points.
    const mouse = !!c && cfg.mouse && !sim && !hoverer && (cur === 'air' || cur === 'underwater');
    if (mouse && !s.mouse) {
      c.yaw = s.heading + Math.PI;
      c.pitch = inp.third ? -0.2 : 0;
    }
    s.mouse = mouse;
    let pull = 0;
    if (c && ax.pitch && !sim) {
      pull = clamp(c.pitch + (inp.third ? 0.2 : 0), -1.2, 1.2);
      if (Math.abs(pull) < 0.05) pull = 0;
    }
    const pc = mouse ? pull : 0;

    // Forward and sideways speed.
    if (sim) {
      const target = inp.coast ? vs * 1.2 : inp.throttle > 0 ? cfg.speed * boost : inp.throttle < 0 ? vs * 0.5 : cfg.speed * 0.6;
      s.speed += clamp(target - s.speed, -cfg.accel * dt, cfg.accel * dt);
      s.side = 0;
    } else if (!spacey && (cur !== 'air' || canFly)) {
      const want = ax.forward ? inp.throttle * vmax * (inp.throttle < 0 ? 0.4 : boost) : 0;
      const braking = Math.abs(want) < Math.abs(s.speed) || want * s.speed < 0;
      const acc = cfg.accel * (braking ? 1.8 : boost > 1 ? 1.5 : 1);
      s.speed += clamp(want - s.speed, -acc * dt, acc * dt);
      const ws = ax.strafe ? inp.strafe * vmax * 0.6 : 0;
      s.side += clamp(ws - s.side, -cfg.accel * 1.8 * dt, cfg.accel * 1.8 * dt);
    }

    // Turning.
    const turn = cfg.turn * D2R;
    let yawRate = 0;
    if (sim) {
      const want = ax.roll || ax.yaw ? inp.steer * 1.0 : 0;
      s.bank += clamp(want - s.bank, -1.7 * dt, 1.7 * dt);
      yawRate = (G * Math.tan(s.bank)) / Math.max(s.speed, vs * 0.6);
      s.heading += yawRate * dt;
    } else if (mouse) {
      if (ax.yaw) c.yaw += inp.steer * turn * dt; // A/D swing the view; the craft follows it
      const dh = clamp(shortAngle(s.heading, c.yaw + Math.PI), -turn * 1.5 * dt, turn * 1.5 * dt);
      s.heading += dh;
      yawRate = dh / dt;
    } else if (ax.yaw && (cur !== 'air' || canFly)) {
      const a = Math.abs(s.speed);
      const grip = cur === 'ground' ? clamp(a / 3, 0.35, 1) / (1 + a / 30) : cur === 'water' ? clamp(a / 2, 0.2, 1) : 1;
      yawRate = inp.steer * turn * grip * (cur !== 'air' && s.speed < -0.3 ? -1 : 1);
      s.heading += yawRate * dt;
    }

    // Up and down.
    let tilt = pc; // the angle the flight path makes with the ground
    if (cur === 'ground') {
      s.vy = s.grounded ? -1 : Math.max(-45, s.vy - 20 * dt);
      const up = sim || (cfg.style === 'sim' && M.air && !cfg.hover) ? s.speed >= vs * 0.9 && inp.vert > 0
        : (ax.vertical && inp.vert > 0) || (!M.ground && ax.pitch && pull > 0.12 && s.speed > vmax * 0.5);
      if (canFly && !inp.coast && up && (M.air || M.space)) {
        cur = 'air';
        s.vy = Math.max(3, cfg.climb * 0.6);
        s.pitch = Math.max(s.pitch, 0.12);
        s.fall = 0;
      }
    } else if (cur === 'water') {
      s.vy = 0;
      const up = cfg.style === 'sim' && M.air && !cfg.hover ? s.speed >= vs * 0.9 && inp.vert > 0
        : (ax.vertical && inp.vert > 0) || (ax.pitch && pull > 0.12 && s.speed > vmax * 0.5 && !M.underwater);
      if ((M.air || M.space) && !inp.coast && up) {
        cur = 'air';
        s.vy = Math.max(3, cfg.climb * 0.6);
        p.y = Math.max(p.y, level + 0.05);
        s.fall = 0;
      } else if (M.underwater && inp.vert < 0) {
        cur = 'underwater';
        s.vy = -1;
      }
    } else if (cur === 'underwater') {
      const want = (ax.vertical ? inp.vert * cfg.climb : 0) + s.speed * Math.sin(pc);
      s.vy += clamp(want - s.vy, -cfg.climb * 3 * dt, cfg.climb * 3 * dt);
    } else if (!canFly) {
      s.vy = Math.max(-50, s.vy - 20 * dt); // driven off a cliff: it falls
    } else if (spacey) {
      // Space: thrust adds to the velocity it already has; nothing slows it but a light arcade drag.
      const acc = cfg.accel * (boost > 1 ? 2 : 1);
      const ch = Math.cos(pc), sh = Math.sin(s.heading), co = Math.cos(s.heading);
      if (ax.forward) s.vel.addScaledVector(_v.set(sh * ch, Math.sin(pc), co * ch), inp.throttle * acc * dt);
      if (ax.strafe) s.vel.addScaledVector(_v.set(-co, 0, sh), inp.strafe * acc * dt);
      if (ax.vertical) s.vel.y += inp.vert * acc * dt;
      const idle = !inp.throttle && !inp.strafe && !inp.vert;
      if (idle && cfg.style !== 'sim') s.vel.multiplyScalar(Math.exp(-0.35 * dt));
      const top = cfg.speed * boost;
      if (s.vel.length() > top) s.vel.setLength(top);
      s.speed = s.vel.x * sh + s.vel.z * co;
      s.side = -s.vel.x * co + s.vel.z * sh;
      s.vy = s.vel.y;
      tilt = 0;
    } else if (sim) {
      // Lift needs speed; below the stall speed the nose drops and it sinks. Climbing costs speed.
      s.pitch = clamp(s.pitch + (inp.coast ? -s.pitch : inp.vert * 0.9) * dt, -1.1, 1.1);
      const v = Math.max(0, s.speed);
      const lift = Math.min(1, (v / vs) ** 2) * Math.cos(s.bank);
      if (lift < 0.7) s.pitch -= (0.7 - lift) * 1.2 * dt;
      s.speed -= G * Math.sin(s.pitch) * 0.6 * dt;
      s.fall = clamp(s.fall + G * (1 - lift) * dt - s.fall * lift * 1.5 * dt, 0, 55);
      s.vy = v * Math.sin(s.pitch) - s.fall;
      tilt = s.pitch;
    } else {
      let want = (ax.vertical ? inp.vert * cfg.climb * (boost > 1 ? 1.3 : 1) : 0) + s.speed * Math.sin(pc);
      const gravity = inp.coast && cfg.gravity === 'on' ? 'while_idle' : cfg.gravity;
      if (hoverer) {
        const base = Math.max(bed, wet ? level : -Infinity, this.#groundBelow(rec, p.x, p.y + 1, p.z, cfg.hoverHeight + 4) ?? -Infinity);
        want = clamp((base + cfg.hoverHeight - p.y) * 5, -30, Math.max(8, cfg.speed));
        s.vy += clamp(want - s.vy, -60 * dt, 60 * dt);
      } else if (!cfg.hover && gravity === 'on') {
        if (want > 0) s.vy += clamp(want - s.vy, -40 * dt, 40 * dt);
        else s.vy = Math.max(-45, s.vy - 14 * dt + Math.min(0, want) * dt);
      } else {
        if (!cfg.hover && gravity === 'while_idle') {
          const flown = !inp.coast && (inp.throttle !== 0 || inp.vert > 0 || Math.abs(s.speed) > cfg.speed * 0.3);
          if (!flown && want >= 0) want = -Math.min(5, cfg.climb);
        }
        const a = Math.max(12, cfg.climb * 3);
        s.vy += clamp(want - s.vy, -a * dt, a * dt);
      }
    }

    // Move, sliding along whatever is solid.
    const sh = Math.sin(s.heading), co = Math.cos(s.heading);
    const move = new THREE.Vector3();
    if (spacey) move.copy(s.vel).multiplyScalar(dt);
    else {
      const f = s.speed * Math.cos(tilt) * dt, r = s.side * dt;
      move.set(sh * f - co * r, s.vy * dt, co * f + sh * r);
    }
    const before = p.clone();
    const shape = { radius: d.radius, height: d.height, free: cur !== 'ground' };
    const go = (mv) => this.physics.moveCapsule('craft', before, mv, dt, shape);
    let res;
    if (cur === 'water' || cur === 'underwater') {
      // Only where there is water enough: a boat is not pushed up the beach, a submarine not out of the lake.
      const surface = cur === 'water';
      before.y = surface ? before.y + (floatY - before.y) * Math.min(1, 5 * dt) : before.y;
      if (surface) move.y = 0;
      const fits = (r) => {
        const lv = ent.waterLevel(r.position.x, r.position.z);
        return lv > ent.ground(r.position.x, r.position.z) + 0.3 && (!surface || r.position.y <= lv - d.draft + 0.25);
      };
      res = go(move);
      if (!fits(res)) {
        if (M.ground) cur = 'ground'; // amphibious: up the beach it goes
        else {
          const tries = [new THREE.Vector3(move.x, move.y, 0), new THREE.Vector3(0, move.y, move.z), new THREE.Vector3(0, move.y, 0)];
          res = null;
          for (const t of tries) {
            const r = go(t);
            if (fits(r)) {
              res = r;
              break;
            }
          }
          res ??= { position: before.clone(), grounded: false };
          s.speed *= Math.max(0, 1 - 4 * dt);
        }
      }
    } else res = go(move);
    const np = res.position;
    let grounded = res.grounded;

    if (cur === 'air') {
      const lv = ent.waterLevel(np.x, np.z), g = ent.ground(np.x, np.z);
      const deep = lv > g + 0.3;
      if (deep && !hoverer && np.y <= lv - d.draft && s.vy <= 0) {
        // Down on the water: anything floats (a submarine without a surface mode goes under).
        cur = M.underwater && !M.water ? 'underwater' : 'water';
        if (cur === 'water') np.y = lv - d.draft;
        s.vy = 0;
        s.fall = 0;
        s.vel.y = 0;
      } else if (grounded && s.vy <= 0 && !hoverer) {
        cur = 'ground';
        s.vy = 0;
        s.fall = 0;
        s.vel.set(0, 0, 0);
      }
    } else if (cur === 'ground') {
      s.air = grounded ? 0 : s.air + dt;
      if (s.air > 0.25 && np.y - ent.ground(np.x, np.z) > 0.6) cur = 'air'; // over an edge
    } else if (cur === 'underwater') {
      const lv = ent.waterLevel(np.x, np.z);
      const ceiling = M.water ? lv - d.draft : lv - d.H - 0.3;
      if (np.y >= ceiling) {
        const rising = inp.vert > 0 || pc > 0.1;
        if (M.water && rising) cur = 'water';
        else if (!M.water && (M.air || M.space) && inp.vert > 0) {
          cur = 'air';
          np.y = lv + 0.05;
          s.vy = Math.max(3, cfg.climb * 0.6);
        }
        if (cur !== 'air') {
          np.y = Math.min(np.y, Math.max(ceiling, np.y - 2 * dt)); // eases under when it starts above
          s.vy = Math.min(0, s.vy);
        }
      }
    }
    const g2 = ent.ground(np.x, np.z);
    if (np.y < g2 - 0.4) {
      np.y = g2;
      grounded = true;
      if (cur === 'air') cur = 'ground';
    }
    const top = g2 + (M.space ? 20000 : 3000);
    if (np.y > top) (np.y = top), (s.vy = Math.min(0, s.vy)), (s.vel.y = Math.min(0, s.vel.y));

    // What it really did: flown into a wall, it loses its speed.
    const dx = np.x - before.x, dz = np.z - before.z;
    const moved = Math.hypot(dx, dz) / dt;
    const wanted = Math.hypot(move.x, move.z) / dt;
    if (spacey) {
      if (move.distanceTo(_v.subVectors(np, before)) > 0.02 + move.length() * 0.3) s.vel.copy(_v).divideScalar(dt);
    } else if (wanted > 1 && moved < wanted * 0.3) {
      const k = Math.max(moved, Math.abs(s.speed) - Math.max(6, cfg.accel * 3) * dt) / Math.max(1e-3, Math.abs(s.speed));
      s.speed *= Math.min(1, k);
      s.side *= Math.min(1, k);
    }
    if (cur === 'air' && s.vy > 0.5 && (np.y - before.y) / dt < s.vy * 0.3) s.vy *= 0.5; // a ceiling
    s.actual += (moved - s.actual) * (1 - Math.exp(-dt * 8));
    p.copy(np);
    s.medium = cur;
    s.grounded = grounded;
    rec.speed = spacey ? s.vel.length() : s.speed;

    // How it looks: nose up in a climb, banked in a turn.
    const vis = cfg.visual;
    const fluid = cur === 'air' || cur === 'underwater';
    if (sim) s.roll = -s.bank;
    else {
      const wantPitch = fluid && (vis.pitch_with_climb || mouse) ? clamp(Math.atan2(s.vy, Math.max(Math.abs(s.speed), cfg.speed * 0.25, 4)), -0.7, 0.7) : 0;
      let wantRoll = 0;
      if (vis.bank_in_turns && cur !== 'ground') {
        const lean = clamp(yawRate * 0.5 * Math.min(1, Math.abs(s.speed) / Math.max(1, cfg.speed * 0.3)), -0.7, 0.7);
        wantRoll = (cur === 'water' ? lean * 0.3 : -lean) + clamp((s.side / Math.max(1, vmax)) * 0.35, -0.3, 0.3);
      }
      const k = 1 - Math.exp(-dt * 3.5);
      s.pitch += (wantPitch - s.pitch) * k;
      s.roll += (wantRoll - s.roll) * k;
    }
    const over = Math.max(g2, ent.waterLevel(np.x, np.z));
    rec.hud = cur === 'air' ? ` · ${Math.max(0, Math.round(np.y - over))} m up` : cur === 'underwater' ? ` · ${Math.max(0, Math.round(ent.waterLevel(np.x, np.z) - np.y))} m deep` : '';
  }

  /**
   * Movement written by a script (hooks.vehicles.setDriver): driver(state, input, dt) runs on the
   * pilot's client each frame instead of the rules above and sets what it wants on state:
   * speed (forward, m/s), side (to the right), vy (up), heading (radians, 0 = +Z), pitch and roll
   * (how it looks), medium ('ground' steps and sticks to the ground; anything else moves freely).
   * The engine then moves it by that velocity with collisions and streams the pose as always.
   * A driver that throws is switched off (the built-in rules take over again).
   */
  #scripted(rec, dt, inp) {
    const s = rec.ride, d = rec.def;
    dt = clamp(dt, 1e-4, 0.1);
    try {
      rec.driver(s, publicInput(inp), dt);
    } catch (err) {
      console.warn('[craft] driver of', rec.id, 'failed:', err);
      rec.driver = null;
      return;
    }
    const sh = Math.sin(s.heading), co = Math.cos(s.heading);
    const move = new THREE.Vector3((sh * s.speed - co * s.side) * dt, s.vy * dt, (co * s.speed + sh * s.side) * dt);
    this.move(rec, move, dt, { free: s.medium !== 'ground' });
    rec.speed = s.speed;
  }

  /** Kinematic move with collisions: the craft goes by `move` (meters) as far as nothing solid stops it. */
  move(rec, move, dt, { free = true } = {}) {
    const s = rec.ride, d = rec.def;
    if (!s || !d) return null;
    const before = s.pos.clone();
    const res = this.physics.moveCapsule('craft', before, move, dt, { radius: d.radius, height: d.height, free });
    const g = this.entities.ground(res.position.x, res.position.z);
    if (res.position.y < g - 0.4) (res.position.y = g), (res.grounded = true);
    s.actual += (Math.hypot(res.position.x - before.x, res.position.z - before.z) / Math.max(dt, 1e-4) - s.actual) * (1 - Math.exp(-dt * 8));
    s.pos.copy(res.position);
    s.grounded = res.grounded;
    return res;
  }

  /** What is below a craft: { ground (terrain or city), water (level, -Infinity without), solid (anything solid within 60 m below, or null), y (the highest of them) }. */
  surface(rec, p = rec.ride?.pos ?? rec.view.object.position) {
    const ground = this.entities.ground(p.x, p.z), water = this.entities.waterLevel(p.x, p.z);
    const solid = this.#groundBelow(rec, p.x, p.y + 1, p.z, 60);
    return { ground, water, solid, y: Math.max(ground, water, solid ?? -Infinity) };
  }

  /** Sets vy so that the craft floats `height` meters above the surface below (ground, water or objects). */
  hover(rec, height, { stiffness = 5, max = 30 } = {}) {
    const s = rec.ride;
    if (!s) return null;
    const base = this.surface(rec).y;
    s.vy = clamp((base + height - s.pos.y) * stiffness, -max, max);
    s.medium = 'air';
    return base;
  }

  /** Adds parts that spin (propellers, rotors: by name pattern) to a measured craft. */
  spinParts(rec, pattern, { axis = null, speed = 10, wheels = false } = {}) {
    const d = rec.def;
    if (!d) return 0;
    const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'i');
    let n = 0;
    rec.view.model.traverse((o) => {
      if (o === rec.view.model || o.isBone || o.isSkinnedMesh || d.spinners.length >= 32 || !re.test(o.name)) return;
      if (d.spinners.some((sp) => sp.node === o || isAncestor(sp.node, o))) return;
      const sp = spinner(o, wheels ? 'wheel' : 'spin', axis);
      if (sp) (d.spinners.push(sp), n++);
    });
    if (!wheels) d.spinRate = clamp(speed, 0.1, 60) * Math.PI * 2;
    return n;
  }

  /** Every frame (vehicles.js frame): craft left in mid-air glide down, then rest. */
  frame(rec, dt) {
    if (rec.mode !== 'coast' || !rec.ride) return;
    this.step(rec, dt, COAST);
    const s = rec.ride;
    s.rest = s.medium !== 'air' && s.actual < 0.4 ? (s.rest ?? 0) + dt : 0;
    if (s.rest > 0.4 || this.holds(rec)) this.rest(rec);
  }

  tick(dt) {
    this.time += dt;
  }

  /** It stays where it is with nobody at the controls. */
  holds(rec) {
    const cfg = rec.def.cfg, s = rec.ride;
    if (!s || s.medium !== 'air') return true;
    return cfg.hoverHeight > 0 || cfg.hover || cfg.gravity === 'off' || (cfg.has.space && !cfg.has.air);
  }

  // ---- leaving it ----------------------------------------------------------------------

  /** The local player gets out of seat `seat`. Returns where they stand: { position, heading }. */
  exit(rec, seat, kicked = false) {
    const d = rec.def, s = rec.ride;
    const root = rec.view.object;
    const P = s ? s.pos.clone() : root.position.clone();
    const heading = s ? s.heading : this.#rootYaw(rec);
    const spot = this.#exitSpot(rec, P, heading, seat);
    if (seat === 0 && rec.mode === 'local') {
      if (kicked) {
        rec.ride = null;
        rec.mode = 'idle';
        this.#hullGroups(rec, false);
      } else if (this.holds(rec)) this.rest(rec);
      else {
        rec.mode = 'coast'; // glides down by itself; saved where it lands (frame)
        s.rest = 0;
      }
    }
    return spot;
  }

  #exitSpot(rec, P, heading, seat) {
    const d = rec.def, ent = this.entities;
    const Q = new THREE.Quaternion().setFromAxisAngle(UP, heading);
    const out = Math.min(d.W / 2, d.radius + 2) + this.char.radius + 0.35;
    const side = seat % 2 ? -1 : 1;
    const tries = [[side * out, 0], [-side * out, 0], [0, -Math.min(d.L / 2, 6) - 0.6], [0, Math.min(d.L / 2, 6) + 0.6]];
    let wetSpot = false, any = false;
    for (const [x, z] of tries) {
      const w = new THREE.Vector3(d.cx + x, 0, d.cz + z).applyQuaternion(Q).add(P);
      const g = this.#groundBelow(rec, w.x, w.y + 2, w.z, 8);
      if (g === null) continue;
      any = true;
      if (ent.waterLevel(w.x, w.z) > g + 0.6) {
        wetSpot = true;
        continue;
      }
      w.y = g;
      if (this.#free(rec, w)) return { position: w, heading };
    }
    if (wetSpot) {
      // Floating: step ashore if dry land is near, else stand on it.
      for (let r = 4; r <= 60; r += 4) {
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2;
          const x = P.x + Math.cos(a) * r, z = P.z + Math.sin(a) * r;
          const g = ent.ground(x, z);
          if (ent.waterLevel(x, z) < g - 0.05) return { position: new THREE.Vector3(x, g, z), heading };
        }
      }
      return { position: new THREE.Vector3(d.cx, Math.min(d.back, d.minY + 2.5) + 0.1, d.cz).applyQuaternion(Q).add(P), heading };
    }
    if (any) return { position: new THREE.Vector3(d.cx, d.back + 0.1, d.cz).applyQuaternion(Q).add(P), heading };
    // High up: beside it, and down they go (no fall damage in this game).
    return { position: new THREE.Vector3(d.cx + side * out, 0, d.cz).applyQuaternion(Q).add(P), heading };
  }

  /** Parked where it is: everyone puts it here, and the pose (with its height) is saved. */
  rest(rec) {
    const s = rec.ride;
    if (!s) return;
    const p = s.pos.clone(), heading = s.heading;
    _q.setFromAxisAngle(UP, heading);
    this.physics.send({ t: 'body', id: rec.id, p: [round(p.x, 1000), round(p.y, 1000), round(p.z, 1000)], q: [0, round(_q.y, 10000), 0, round(_q.w, 10000)], r: 1 });
    const e = rec.entity;
    const routed = rec.def.mount && e.behavior && e.behavior.type !== 'none' && e.behavior.type !== 'follow';
    if (!routed) this.save(rec, p, heading);
    rec.mode = 'idle';
    rec.ride = null;
    rec.speed = 0;
    rec.hud = '';
    this.#hullGroups(rec, false);
    this.#settle(rec, p, heading, routed);
  }

  /** Where it stays once nobody moves it: upright, at p. Mounts with a route walk back to it. */
  #settle(rec, p, heading, routed = false) {
    const root = rec.view.object, d = rec.def;
    if (d.mount) {
      root.rotation.set(0, heading - d.fy, 0);
      if (routed) rec.blend = { from: p, heading, t: 0, last: p.clone() };
      else rec.hold = { p, heading, until: performance.now() + 8000, position: [p.x, p.z] };
      return;
    }
    root.position.copy(p);
    root.quaternion.setFromAxisAngle(UP, heading - d.fy);
    this.followRoot(rec);
  }

  /** Saves position and heading. With snap_to_ground the height is kept as the offset over the surface. */
  save(rec, p, heading) {
    const e = rec.entity;
    const snap = e.snap_to_ground ?? true;
    let y = p.y;
    if (snap) {
      const f = zoneAt(this.entities.zoneCtx(), p.x, p.z);
      y -= e.zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : e.zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y ?? 0;
    }
    const deg = ((((heading - rec.def.fy) / D2R - (e.facing_offset ?? 0)) % 360) + 360) % 360;
    this.physics.send({ t: 'edit', id: rec.id, set: { position: [round(p.x, 100), Math.abs(y) < 0.08 ? 0 : round(y, 100), round(p.z, 100)], rotation_y: round(deg, 10) } });
  }

  /** Someone else steers it now (vehicles.js onBody). */
  setRemote(rec) {
    rec.mode = 'remote';
    rec.ride = null;
    rec.hold = rec.blend = null;
    this.#hullGroups(rec, false);
  }

  /** The followed pilot went quiet: it stays where it was last seen. */
  lost(rec, last) {
    rec.mode = 'idle';
    rec.speed = 0;
    if (last) this.#settle(rec, last.p.clone(), yawOf(last.q));
  }

  // ---- drawing -------------------------------------------------------------------------

  /** Where it is now: { p, q (frame F: heading, pitch, roll), heading, speed, active, airborne } or null. */
  #pose(rec, now) {
    const s = rec.ride;
    if ((rec.mode === 'local' || rec.mode === 'coast') && s) {
      _q.setFromAxisAngle(UP, s.heading).multiply(_q2.setFromAxisAngle(X, -s.pitch)).multiply(_q2.setFromAxisAngle(Z, s.roll));
      return { p: s.pos, q: _q.clone(), heading: s.heading, speed: s.speed, moving: s.actual, active: rec.mode === 'local', medium: s.medium };
    }
    if (rec.mode === 'remote' && rec.remote) {
      const pose = samplePose(rec.remote.samples, now - FOLLOW_DELAY);
      if (!pose) return null;
      const last = rec.remote.samples.at(-1);
      const done = rec.remote.rest && now - FOLLOW_DELAY >= last.t;
      const ent = this.entities;
      const over = Math.max(ent.ground(pose.p.x, pose.p.z), ent.waterLevel(pose.p.x, pose.p.z));
      const out = { p: pose.p, q: pose.q, heading: yawOf(pose.q), speed: pose.s, moving: Math.abs(pose.s), active: !!rec.remote.occupied, medium: pose.p.y - over > 0.7 ? 'air' : 'ground', done };
      if (done) {
        rec.remote = null;
        this.lost(rec, last);
      }
      return out;
    }
    return null;
  }

  /** entities.js, for mount-type craft (view.ridden): where the animal is and what it plays. */
  ridden(rec) {
    const d = rec.def;
    if (!d) return null;
    const pose = this.#pose(rec, performance.now());
    if (!pose) return null;
    rec.posed = pose;
    const fo = (rec.view.entity.facing_offset ?? 0) * D2R;
    const vis = d.cfg.visual;
    const flying = pose.medium === 'air' || pose.medium === 'underwater' || pose.medium === 'water';
    const clip = flying && vis.flap ? (typeof vis.flap === 'string' ? vis.flap : pose.medium === 'air' ? 'fly' : 'swim') : null;
    return { x: pose.p.x, y: pose.p.y, z: pose.p.z, heading: pose.heading + fo, moving: flying ? true : pose.moving > 0.25 && vis.walk_cycle !== false, speed: Math.max(0.5, pose.moving), clip };
  }

  /** After the physics steps: the object, its hull and its spinning parts where they are. */
  render(rec, dt, now) {
    const d = rec.def;
    const root = rec.view.object;
    const pose = d?.mount ? rec.posed : this.#pose(rec, now);
    rec.posed = null;
    if (!pose) return;
    if (!d) {
      // Not measured yet (still loading): the object follows the stream as it is.
      root.position.copy(pose.p);
      root.quaternion.copy(pose.q).multiply(_q2.setFromAxisAngle(UP, (rec.entity.facing_offset ?? 0) * D2R));
      return;
    }
    rec.speed = pose.speed;
    const vis = d.cfg.visual;
    const bob = vis.bob && pose.medium !== 'ground' ? Math.sin(this.time * 1.7 + d.L) * Math.min(0.12, 0.03 + d.H * 0.02) : 0;
    if (!d.mount) root.position.copy(pose.p);
    if (bob) root.position.y += bob;
    root.quaternion.copy(pose.q).multiply(_q2.setFromAxisAngle(UP, -d.fy));
    if (bob) root.quaternion.multiply(_q2.setFromAxisAngle(Z, Math.sin(this.time * 1.1 + d.W) * 0.025));
    if (pose.done && !d.mount) root.quaternion.setFromAxisAngle(UP, pose.heading - d.fy);
    if (rec.body) {
      _q.setFromAxisAngle(UP, pose.heading);
      rec.body.setNextKinematicTranslation({ x: pose.p.x, y: pose.p.y, z: pose.p.z });
      rec.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    }
    for (const sp of d.spinners) {
      if (sp.kind === 'wheel') sp.angle += pose.medium === 'ground' ? (pose.speed * dt) / sp.radius : 0;
      else {
        sp.rate += ((pose.active ? d.spinRate : 0) - sp.rate) * (1 - Math.exp(-dt * 1.2));
        sp.angle += sp.rate * dt;
      }
      _q.setFromAxisAngle(sp.axis, sp.angle);
      sp.node.quaternion.copy(sp.quat).multiply(_q);
      sp.node.position.copy(sp.pos).add(_v.copy(sp.center).sub(_v2.copy(sp.center).applyQuaternion(_q)).multiply(sp.node.scale).applyQuaternion(sp.quat));
    }
  }

  // ---- network ---------------------------------------------------------------------------

  send(rec, now) {
    const s = rec.ride;
    if (!s || (rec.mode !== 'local' && rec.mode !== 'coast')) return;
    const hz = s.actual > 0.05 || Math.abs(s.vy) > 0.05 ? SEND_HZ : IDLE_HZ;
    if (now - rec.sentAt < 1000 / hz - 4) return;
    rec.sentAt = now;
    _q.setFromAxisAngle(UP, s.heading).multiply(_q2.setFromAxisAngle(X, -s.pitch)).multiply(_q2.setFromAxisAngle(Z, s.roll));
    const occupied = this.host.mine?.rec === rec;
    this.physics.send({
      t: 'body', id: rec.id, p: [round(s.pos.x, 1000), round(s.pos.y, 1000), round(s.pos.z, 1000)],
      q: [round(_q.x, 10000), round(_q.y, 10000), round(_q.z, 10000), round(_q.w, 10000)], ...(occupied ? { d: 1 } : {}), s: round(clamp(s.speed, -100, 100), 100),
    });
  }

  // ---- helpers ---------------------------------------------------------------------------

  /** Something solid below a point within `max` meters (not this craft, not the player), or null. */
  #groundBelow(rec, x, y, z, max) {
    const R = this.RAPIER;
    const mine = this.physics.capsuleCollider?.('craft');
    const hit = this.world.castRay(new R.Ray({ x, y, z }, { x: 1e-5, y: -1, z: 1e-5 }), max, true, R.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.charQuery, undefined, undefined,
      (c) => c.handle !== this.physics.charCollider.handle && c.handle !== mine?.handle && c.handle !== rec.collider?.handle);
    return hit ? y - hit.timeOfImpact : null;
  }

  /** Room for a standing person with feet at p. */
  #free(rec, p) {
    const R = this.RAPIER;
    const mine = this.physics.capsuleCollider?.('craft');
    const shape = new R.Capsule(this.char.half, this.char.radius);
    const hit = this.world.intersectionWithShape({ x: p.x, y: p.y + this.char.half + this.char.radius + 0.05, z: p.z }, { x: 0, y: 0, z: 0, w: 1 }, shape, R.QueryFilterFlags.EXCLUDE_SENSORS, this.groups.charQuery, undefined, undefined,
      (c) => c.handle !== this.physics.charCollider.handle && c.handle !== mine?.handle && c.handle !== rec.collider?.handle);
    return !hit;
  }
}

const _v2 = new THREE.Vector3();

/** What a driver script sees of the pilot's keys and view. */
function publicInput(inp) {
  const c = inp.controls;
  return { forward: inp.throttle, turn: inp.steer, strafe: inp.strafe, vertical: inp.vert, boost: !!inp.boost, yaw: c ? c.yaw + Math.PI : 0, pitch: c?.pitch ?? 0, keys: c?.enabled ? c.keys : EMPTY, firstPerson: !inp.third };
}

/** A part that turns about the axis its shape is thinnest along (a propeller disc, a wheel), through its middle. */
function spinner(node, kind, asked) {
  node.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(node.matrixWorld).invert();
  const box = new THREE.Box3();
  node.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    box.union(_b.copy(o.geometry.boundingBox).applyMatrix4(_m.multiplyMatrices(inv, o.matrixWorld)));
  });
  if (box.isEmpty()) return null;
  const size = box.getSize(new THREE.Vector3());
  let axis = ['x', 'y', 'z'].includes(asked) && kind === 'spin' ? asked : null;
  if (!axis) axis = size.x <= size.y && size.x <= size.z ? 'x' : size.y <= size.z ? 'y' : 'z';
  const world = node.getWorldScale(new THREE.Vector3());
  const r = (Math.max(size.x * world.x, size.y * world.y, size.z * world.z) || 0.7) / 2;
  node.matrixAutoUpdate = true;
  return { node, kind, axis: new THREE.Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0), center: box.getCenter(new THREE.Vector3()), pos: node.position.clone(), quat: node.quaternion.clone(), angle: 0, rate: 0, radius: Math.max(0.1, r) };
}

function isAncestor(a, b) {
  for (let p = b.parent; p; p = p.parent) if (p === a) return true;
  return false;
}

/** Heading (radians about +Y, 0 = +Z) of a rotation. */
function yawOf(q) {
  const z = _yv.set(0, 0, 1).applyQuaternion(q);
  if (Math.hypot(z.x, z.z) > 0.2) return Math.atan2(z.x, z.z);
  const x = _yv.set(1, 0, 0).applyQuaternion(q);
  return Math.atan2(x.x, x.z) - Math.PI / 2;
}
const _yv = new THREE.Vector3();

/** Interpolated pose (p, q, s) at time t (ms) from timestamped samples; old ones are dropped. */
function samplePose(s, t) {
  if (!s.length) return null;
  while (s.length > 2 && s[1].t <= t) s.shift();
  const a = s[0], b = s[1];
  if (!b || t <= a.t) return a;
  if (t >= b.t) return b;
  const k = (t - a.t) / (b.t - a.t);
  return { p: new THREE.Vector3().lerpVectors(a.p, b.p, k), q: new THREE.Quaternion().slerpQuaternions(a.q, b.q, k), s: a.s + (b.s - a.s) * k };
}
