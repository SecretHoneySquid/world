// Physics (Rapier). main.js loads this in the background; the world works without it.
//
// - Static colliders mirror the world, read from entities.views (never written to):
//     terrain: one heightfield from the terrain mesh's own vertices (the same triangles as drawn),
//              plus a floor around the main terrain at the horizon ground (a plane at 0 with no terrain);
//     city:    a road slab, a raised slab per block (the curbs) and a box per building (podium towers:
//              podium + tower), buildings only within NEAR of the local player;
//     objects: a convex hull per mesh, within NEAR. Big static models and library buildings: a
//              triangle mesh (walk in through the doorways the mesh has). Trees, lamp posts and other
//              models that are thin at the foot: a trunk capsule plus a ball for the crown, which stays
//              above head height. Creatures (behavior) get a kinematic capsule from solids.js.
//     scatter instances, city street props, parked city cars, walkers, traffic and other players:
//              solids.js (this.solids), near the player only.
//     water:   not solid; dynamic bodies float.
// - moveCharacter: Rapier's kinematic character controller (steps, slope limits, snap to ground).
// - 'pickup' objects (entity.interact.type === 'pickup'): dynamic bodies, asleep while at rest. A carried
//   one is steered toward a point in front of the player, so it still collides with walls; dropped ones
//   fall, thrown ones fly.
// - Sync: whoever holds, throws or pushes an object is its authority and streams
//   { t: 'body', id, p, q, h (held), r (at rest) } at SEND_HZ; the others follow it as a kinematic body,
//   FOLLOW_DELAY behind. At rest the authority saves the pose with a normal 'edit': position,
//   rotation_y (the heading) and rotation (the full quaternion, pose.js), so a tipped crate stays tipped.
// - obstaclesNear(x, z, r): what walkers and traffic should avoid (players, cars, shoved parked cars).
// - Movers (interact.type 'mover': lifts, platforms, drawbridges, fans; interact.js moves the model
//   parts): each moving group is a kinematic body that follows its parts every frame, so things rest
//   on it and are pushed by it. The local player standing on one is carried along (the motion of the
//   point under the feet is added to the next moveCharacter), and one that slides into the player
//   pushes them aside (solids.pushOut). Parts that do not move stay a fixed body. Doors and levers
//   keep the simpler way: their collider is made again once they stand still.
// - Objects hidden by a rule (state.gone) have no collider.
// - Collision off (entity collide: false, or a script's e.collide; solids.js collisionOff): the
//   object's colliders go in the ghost group, which is in no contact and in no character, car,
//   ground or camera query. Players, characters, cars and thrown things pass through it, and it never
//   pushes or is pushed; plain rays (focus mode, Move, interaction prompts, scripts) and shots still
//   hit it. A pickup with collision off is a fixed body: it stays where it is put. Turned back on
//   with something dynamic inside it, that pair is left as it is until it comes apart (#keepOverlaps).
// - Vehicles and mounts (interact 'vehicle' / 'mount') get no static body here: vehicles.js
//   (this.vehicles) gives cars a chassis on this world, drives them, moves ridden animals with
//   moveCapsule, and syncs both on the same 'body' relay.
//
// hooks.physics (interact-api.js) is this object once Rapier is ready.

import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { hooks } from './interact-api.js';
import { zoneAt } from './zones.js';
import { CURB_H, FLOOR_H, GROUND_FLOOR_H } from './city-layout.js';
import { intactBoxes } from './facade-plan.js';
import { horizonHeight } from './terrain-field.js';
import { Vehicles } from './vehicles.js';
import { Solids, partsOf, trunkOf, collisionOff, localBox } from './solids.js';
import { entityQuaternion, yawOf } from './pose.js';

const FIXED_DT = 1 / 60;
const MAX_SUBSTEPS = 3;
const NEAR = 300; // static colliders are built within this distance of the player...
const FAR = 360; // ...and dropped beyond this one
const STREAM_EVERY = 0.25; // s
const BUILD_BUDGET_MS = 6; // object hulls built per streaming pass
const SEND_HZ = 12;
const FOLLOW_DELAY = 150; // ms the followers stay behind the authority (smooths out network jitter)
const FOLLOW_TIMEOUT = 1500; // ms without updates: the authority left, simulate locally
const REST_TIME = 0.5; // s nearly still before the final pose is saved
const MAX_CARRY_MASS = 60; // kg
const D2R = Math.PI / 180;

// Character capsule: radius + cylinder half height; 1.8 m tall, feet at the bottom.
const CHAR_R = 0.3, CHAR_HALF = 0.6, CHAR_OFFSET = 0.02;
const CHAR_LIFT = CHAR_HALF + CHAR_R + CHAR_OFFSET; // feet -> capsule center
const MAX_CLIMB = 45 * D2R, COS_CLIMB = Math.cos(MAX_CLIMB);

// Collision groups (membership << 16 | filter). The held object ignores its carrier.
// G_BODY: people and animals that move by themselves (walkers, other players, creatures; solids.js).
// G_DEBRIS: flying pieces of broken things (destruction.js): they land on the world and on each other only.
// G_GHOST: things with collision off; their filter is G_RAY, which no collider is a member of, so
// they touch nothing and only queries with every membership bit (shotGroups) or none at all find them.
const G_STATIC = 1, G_CHAR = 2, G_DYN = 4, G_HELD = 8, G_CAR = 16, G_BODY = 32, G_DEBRIS = 64, G_GHOST = 128, G_RAY = 1 << 15;
const groups = (member, filter) => ((member << 16) | filter) >>> 0;
const GROUPS = {
  static: groups(G_STATIC, G_CHAR | G_DYN | G_HELD | G_CAR | G_DEBRIS),
  char: groups(G_CHAR, G_STATIC | G_DYN | G_CAR | G_BODY),
  dyn: groups(G_DYN, G_STATIC | G_CHAR | G_DYN | G_HELD | G_CAR | G_BODY),
  held: groups(G_HELD, G_STATIC | G_DYN | G_CAR | G_BODY),
  car: groups(G_CAR, G_STATIC | G_CHAR | G_DYN | G_HELD | G_CAR | G_BODY), // vehicle chassis (vehicles.js)
  body: groups(G_BODY, G_CHAR | G_DYN | G_HELD | G_CAR),
  craft: groups(G_CAR, G_DYN | G_HELD | G_CAR | G_BODY), // the hull of a craft piloted here: its moveCapsule capsule stands for it against the world (craft.js)
  carQuery: groups(G_CAR, G_STATIC | G_DYN | G_CAR), // its wheel rays
  charQuery: groups(G_CHAR, G_STATIC | G_DYN | G_CAR | G_BODY), // room for a person (getting out)
  ground: groups(G_CHAR, G_STATIC | G_DYN | G_CAR), // what a character stands on
  camera: groups(G_CHAR, G_STATIC | G_CAR), // the driving camera stops at walls and cars
  debris: groups(G_DEBRIS, G_STATIC | G_DEBRIS),
  ghost: groups(G_GHOST, G_RAY), // collision off (solids.js collisionOff)
};
// What focus mode's pass-through Move stands things on (raycast { floors }), besides objects with
// walk-in colliders (library buildings and big models, info.floor). And what never counts as
// something a placed thing is inside (overlapAt): the ground under it.
const FLOOR_KINDS = new Set(['terrain', 'ground', 'road', 'sidewalk', 'park', 'building']);
const GROUND_KINDS = new Set(['terrain', 'ground', 'road', 'sidewalk', 'park', 'debris']);

const PICKUP = { friction: 0.7, restitution: 0.25, linDamp: 0.08, angDamp: 0.35 };
const SELF_MOVING = new Set(['player', 'avatar', 'walker', 'traffic', 'creature']); // collider kinds raycast({ still }) skips

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _push = new THREE.Vector3(), _at = new THREE.Vector3();

/** Loads Rapier and returns the physics, also published as hooks.physics. Throws if Rapier can't load. */
export async function createPhysics(opts) {
  await RAPIER.init();
  const physics = new Physics(opts);
  hooks.physics = physics;
  return physics;
}

export class Physics {
  /**
   * scene, camera, entities (entities.js), send(msg) to the server, myId() -> this player's id.
   * debug: draw the colliders (default: the ?physics=debug link option).
   */
  constructor({ scene, camera, entities, send = () => {}, myId = () => null, debug }) {
    this.ready = true;
    this.RAPIER = RAPIER;
    this.scene = scene;
    this.camera = camera;
    this.entities = entities;
    this.send = send;
    this.myId = myId;
    this.world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    this.world.timestep = FIXED_DT;
    this.recs = new Map(); // entity id -> record (one per view)
    this.info = new Map(); // collider handle -> { id, kind, key }
    this.dynamic = new Set(); // records with a pickup body
    this.authority = new Set(); // records this client simulates for everyone
    this.watching = new Set(); // doors and levers just used: refit each frame until they settle
    this.movers = new Set(); // records with kinematic mover bodies
    this.scripted = new Set(); // records whose body a script asked for (scriptMode)
    this.moverBodies = new Map(); // rigid body handle -> mover body { body, colliders, g, p, q, ... }
    this.carry = new THREE.Vector3(); // how far the mover under the player's feet moved this frame
    this.pendingLaunch = new Map(); // pickup id -> { v, until }: thrown by a rule before its body exists
    this.held = null; // record carried now
    this.floor = [];
    this.floorKey = null;
    this.acc = 0;
    this.streamTimer = STREAM_EVERY;
    this.streamAt = new THREE.Vector3(Infinity, 0, 0);
    this.sendTimer = 0;
    this.lastMove = -Infinity;
    this.charState = { grounded: false };
    this.capsules = new Map(); // moveCapsule: key -> { collider, shape, state, lastMove }
    // Overlaps left as they are (#keepOverlaps): "<handle>|<handle>" -> [collider, collider], not
    // solved while they last; Rapier asks contactHooks about pairs whose colliders are flagged.
    this.kept = new Map();
    this.contactHooks = {
      filterContactPair: (h1, h2) => (this.kept.has(h1 < h2 ? `${h1}|${h2}` : `${h2}|${h1}`) ? null : RAPIER.SolverFlags.COMPUTE_IMPULSE),
      filterIntersectionPair: () => true,
    };
    this.stepMs = 0; // ms per frame, everything in step() (smoothed)
    this.simMs = 0; // ms per frame in Rapier's world.step() alone (smoothed)

    this.controller = this.world.createCharacterController(CHAR_OFFSET);
    this.controller.enableAutostep(0.45, 0.2, false);
    this.controller.enableSnapToGround(0.5);
    this.controller.setMaxSlopeClimbAngle(MAX_CLIMB);
    this.controller.setMinSlopeSlideAngle(50 * D2R);
    this.controller.setApplyImpulsesToDynamicBodies(true);
    this.controller.setCharacterMass(80);
    // Flying, floating and diving capsules (moveCapsule with free: true): no steps, no snapping to the ground.
    this.freeController = this.world.createCharacterController(CHAR_OFFSET);
    this.freeController.setMaxSlopeClimbAngle(60 * D2R);
    this.freeController.setMinSlopeSlideAngle(50 * D2R);
    this.freeController.setApplyImpulsesToDynamicBodies(true);
    this.freeController.setCharacterMass(400);
    // The local player's capsule: a free collider moved by moveCharacter, so thrown things hit the
    // player. Off while nobody walks (fly mode), so it is no invisible obstacle.
    this.charCollider = this.world.createCollider(RAPIER.ColliderDesc.capsule(CHAR_HALF, CHAR_R).setTranslation(0, -1e4, 0).setCollisionGroups(GROUPS.char));
    this.charCollider.setEnabled(false);

    this.#buildFloor();
    this.vehicles = new Vehicles(this, { groups: GROUPS, charRadius: CHAR_R, charHalf: CHAR_HALF });
    this.solids = new Solids(this, { groups: GROUPS });
    this.debug = debug ?? new URLSearchParams(location.search).get('physics') === 'debug';
    if (this.debug) this.#initDebug();
  }

  // ---- public API (interact-api.js) --------------------------------------

  /**
   * First collider hit: { entityId, kind, key, point, normal, distance } or null. Ignores the player and what they carry.
   * opts.skip: an entity id whose colliders (and the ones following it) are ignored; opts.still:
   * ignore what moves by itself (players, walkers, traffic, creatures). Focus mode's Move uses both.
   * opts.solid: ignore things with collision off (what one could stand on or bump into).
   * opts.floors: only the ground, roads, city buildings and walk-in structures (FLOOR_KINDS,
   * info.floor), solid ones: what focus mode's pass-through Move stands things on.
   */
  raycast(origin, dir, maxDist = 100, { skip = null, still = false, solid = false, floors = false } = {}) {
    const d = _v.copy(dir).normalize();
    // Rapier's heightfield can miss a ray that runs exactly down a grid line: never quite vertical.
    if (Math.abs(d.x) < 1e-5 && Math.abs(d.z) < 1e-5) d.set(1e-5, Math.sign(d.y) || -1, 1e-5).normalize();
    const filter = skip || still || solid || floors
      ? (c) => {
          const i = this.info.get(c.handle);
          if ((solid || floors) && c.collisionGroups() === GROUPS.ghost) return false;
          if (floors && !(i && (FLOOR_KINDS.has(i.kind) || i.floor))) return false;
          return !i || !((skip && (i.id === skip || i.of === skip)) || (still && SELF_MOVING.has(i.kind)));
        }
      : undefined;
    const hit = this.world.castRayAndGetNormal(
      new RAPIER.Ray({ x: origin.x, y: origin.y, z: origin.z }, { x: d.x, y: d.y, z: d.z }),
      maxDist, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, undefined, this.charCollider, this.held?.body ?? undefined, filter,
    );
    if (!hit) return null;
    const info = this.info.get(hit.collider.handle) ?? {};
    return {
      entityId: info.id ?? null,
      kind: info.kind ?? null,
      key: info.key,
      point: new THREE.Vector3(origin.x, origin.y, origin.z).addScaledVector(d, hit.timeOfImpact),
      normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
      distance: hit.timeOfImpact,
    };
  }

  /** Can this entity be picked up right now (a loaded 'pickup' nobody else carries, light enough)? */
  canPickUp(entityId) {
    const rec = this.recs.get(entityId);
    if (!rec || rec.kind !== 'object' || !rec.pickup || rec.script) return false;
    if (rec.remote?.held && performance.now() - rec.remote.last < FOLLOW_TIMEOUT) return false;
    return (rec.mass ?? 0) <= MAX_CARRY_MASS;
  }

  /** Start carrying a 'pickup' entity. False if it can't be (not a pickup, too heavy, held by someone else, too far). */
  pickUp(entityId) {
    const rec = this.recs.get(entityId);
    if (!rec || rec.kind !== 'object' || !rec.pickup || rec.script) return false;
    if (rec.remote?.held && performance.now() - rec.remote.last < FOLLOW_TIMEOUT) return false;
    if (rec.state !== 'ready') this.#build(rec, true);
    if (rec.state !== 'ready' || !rec.body || rec.mass > MAX_CARRY_MASS) return false;
    const origin = this.#holdOrigin(_v2);
    if (this.#center(rec, _v).distanceTo(origin) > 7) return false;
    if (this.held && this.held !== rec) this.drop();
    const b = rec.body;
    this.#follow(rec, null);
    b.setGravityScale(0, true);
    b.setLinearDamping(0);
    b.setAngularDamping(4);
    for (const c of rec.bodyColliders) c.setCollisionGroups(GROUPS.held);
    b.wakeUp();
    rec.holdDist = Math.min(3.5, Math.max(1.3, rec.radius + 0.9));
    rec.holdYaw = yawOf(rec.q1) - yawOfDir(this.#forward(_v));
    rec.blocked = 0;
    this.held = rec;
    this.#claim(rec);
    return true;
  }

  /** Entity id carried now, or null. */
  holding() {
    return this.held?.id ?? null;
  }

  /** Let go: it falls (keeping a little of the carry motion). */
  drop() {
    const rec = this.held;
    if (!rec) return;
    this.#unhold(rec);
    const v = rec.body.linvel();
    const s = Math.hypot(v.x, v.y, v.z);
    if (s > 5) rec.body.setLinvel({ x: (v.x * 5) / s, y: (v.y * 5) / s, z: (v.z * 5) / s }, true);
  }

  /**
   * Throw what is carried along the look direction. strength 0..1 (default 0.6); light things fly
   * faster than heavy ones (a 2 kg crate at full strength about 25 m/s). Above 1 it is the speed in m/s.
   */
  throw(strength = 0.6) {
    const rec = this.held;
    if (!rec) return;
    this.#unhold(rec);
    const fwd = this.#forward(_v);
    const speed = strength > 1 ? strength : Math.min(30, (6 + 14 * Math.max(0, strength)) * Math.min(1.5, Math.sqrt(4 / Math.max(0.3, rec.mass))));
    rec.body.setLinvel({ x: fwd.x * speed, y: fwd.y * speed + 1.5, z: fwd.z * speed }, true);
    rec.body.setAngvel({ x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 4 }, true);
  }

  /**
   * Move the local player's capsule (1.8 m, radius 0.3) by `move` (meters this frame, gravity included
   * by the caller). position = feet. Returns { position (feet, new Vector3), grounded }.
   */
  moveCharacter(position, move, dt) {
    const c = this.charCollider;
    if (!c.isEnabled()) c.setEnabled(true);
    this.lastMove = performance.now();
    // Standing on a lift or a moving platform: go where the spot under the feet went.
    if (this.carry.lengthSq() > 0) {
      position.add(this.carry);
      this.carry.set(0, 0, 0);
    }
    return this.#slide(c, CHAR_LIFT, this.charState, position, move);
  }

  /**
   * The local player's capsule touches this object (within margin meters of its colliders, the
   * moving parts of a mover included): true or false; null when it has no collider here.
   */
  touching(id, margin = 0.1) {
    const rec = this.recs.get(id);
    const c = this.charCollider;
    if (!rec?.body || !c.isEnabled()) return null;
    for (const col of rec.bodyColliders) if (col.contactCollider(c, margin)) return true;
    for (const mb of rec.moverBodies ?? []) for (const col of mb.colliders) if (col.contactCollider(c, margin)) return true;
    return false;
  }

  /** False when an object's collision is off (its entity's collide: false, or a script's e.collide). */
  collides(id) {
    const rec = this.recs.get(id);
    return rec?.kind === 'object' ? !rec.ghost : !collisionOff(this.entities.views.get(id)?.entity);
  }

  /**
   * What an object would be inside at a pose of its root (focus mode's pass-through Move): the
   * other solid thing (collision on) that its colliders, or else its capsule or its model's bounds,
   * sink into deepest, by more than `depth` m: { entityId, kind, key, of, depth } or null. The
   * ground under it and what moves by itself (players, walkers, traffic, creatures) do not count.
   */
  overlapAt(id, position, quaternion, { depth = 0.03 } = {}) {
    const view = this.entities.views.get(id);
    if (!view) return null;
    const rec = this.recs.get(id);
    const keep = (c) => {
      const i = this.info.get(c.handle);
      return !!i && i.id !== id && i.of !== id && !GROUND_KINDS.has(i.kind) && !SELF_MOVING.has(i.kind) && c.collisionGroups() !== GROUPS.ghost;
    };
    const pos = { x: 0, y: 0, z: 0 }, rot = { x: 0, y: 0, z: 0, w: 1 };
    const p = new THREE.Vector3(), q = new THREE.Quaternion();
    let found = null, deepest = -depth; // (the thing it sinks into deepest: the table, not a ball touching its head)
    for (const part of this.#shapesOf(rec, view)) {
      p.copy(part.p).applyQuaternion(quaternion).add(position);
      q.copy(quaternion).multiply(part.q);
      Object.assign(pos, { x: p.x, y: p.y, z: p.z });
      Object.assign(rot, { x: q.x, y: q.y, z: q.z, w: q.w });
      this.world.intersectionsWithShape(pos, rot, part.shape, (c) => {
        let ct = null;
        try {
          ct = c.contactShape(part.shape, pos, rot, 0);
        } catch {
          ct = null; // (a pair of shapes Rapier has no contact test for)
        }
        if (!ct || ct.distance >= deepest) return true;
        deepest = ct.distance;
        const i = this.info.get(c.handle);
        found = { entityId: i.id ?? null, kind: i.kind, key: i.key ?? null, of: i.of ?? null, depth: -ct.distance };
        return true;
      }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, undefined, this.charCollider, rec?.body ?? undefined, keep);
    }
    return found;
  }

  /**
   * An object's shapes in the frame of its root, for overlapAt: its colliders (walk-in triangle
   * meshes stand in as their bounds), else its creature capsule (solids.js), else its model's bounds
   * a little smaller. Kept until its body is built again.
   */
  #shapesOf(rec, view) {
    const key = rec?.body ?? null;
    if (rec?.shapes && rec.shapes.key === key && rec.shapes.view === view) return rec.shapes.list;
    const list = [];
    const b = rec?.body;
    if (b && !rec.bodyColliders.some((c) => c.shapeType() === RAPIER.ShapeType.TriMesh)) {
      const t = b.translation(), r = b.rotation();
      const inv = new THREE.Quaternion(r.x, r.y, r.z, r.w).invert();
      for (const c of [...rec.bodyColliders, ...(rec.moverBodies ?? []).flatMap((mb) => mb.colliders)]) {
        const ct = c.translation(), cr = c.rotation();
        list.push({ shape: c.shape, p: new THREE.Vector3(ct.x - t.x, ct.y - t.y, ct.z - t.z).applyQuaternion(inv), q: inv.clone().multiply(new THREE.Quaternion(cr.x, cr.y, cr.z, cr.w)) });
      }
    }
    const f = list.length ? null : this.solids.creatures.get(view.entity.id);
    if (f?.view === view) list.push({ shape: f.collider.shape, p: f.center.clone(), q: new THREE.Quaternion() });
    if (!list.length && view.model) {
      const box = localBox(view.object, view.model);
      if (!box.isEmpty()) {
        const h = box.getSize(new THREE.Vector3()).multiplyScalar(0.45); // half extents, a little inside
        list.push({ shape: new RAPIER.Cuboid(Math.max(0.02, h.x), Math.max(0.02, h.y), Math.max(0.02, h.z)), p: box.getCenter(new THREE.Vector3()), q: new THREE.Quaternion() });
      }
    }
    if (rec) rec.shapes = { key, view, list };
    return list;
  }

  /**
   * A rule throws a pickup (game.js: jump pads for things, cannons): this client becomes its
   * authority and gives it the velocity v [x, y, z] in m/s. A pickup whose body is not built yet
   * (just spawned) is thrown as soon as it is.
   */
  launchBody(id, v) {
    const rec = this.recs.get(id);
    if (rec?.pickup && rec.body && rec.state === 'ready') {
      if (this.held === rec) this.#unhold(rec);
      this.#follow(rec, null);
      rec.body.setLinvel({ x: v[0], y: v[1], z: v[2] }, true);
      rec.settle = 0;
      this.#claim(rec);
      return true;
    }
    this.pendingLaunch.set(id, { v, until: performance.now() + 8000 });
    return false;
  }

  /**
   * Moves another capsule the way moveCharacter moves the player (steps, slopes, snap to the
   * ground): a ridden animal (vehicles.js). key names it; shape { radius, height } in meters
   * (feet to top). position = feet. Returns { position (new Vector3), grounded }. A capsule
   * nobody moved for a moment turns itself off. free: true moves it as something that flies, floats
   * or dives (craft.js): it still slides along everything solid, but takes no steps and does not
   * stick to the ground.
   */
  moveCapsule(key, position, move, dt, { radius = 0.5, height = 1.6, free = false, skip = null } = {}) {
    let cap = this.capsules.get(key);
    const r = Math.max(0.1, radius), half = Math.max(0.02, height / 2 - r);
    if (!cap || cap.r !== r || cap.half !== half) {
      if (cap) this.world.removeCollider(cap.collider, false);
      const collider = this.world.createCollider(RAPIER.ColliderDesc.capsule(half, r).setTranslation(position.x, position.y + half + r + CHAR_OFFSET, position.z).setCollisionGroups(GROUPS.char));
      cap = { collider, r, half, state: { grounded: false }, lastMove: 0 };
      this.capsules.set(key, cap);
    }
    if (!cap.collider.isEnabled()) cap.collider.setEnabled(true);
    cap.lastMove = performance.now();
    // skip: a rigid body the capsule ignores (the scripted object it stands for; scripts.js).
    return this.#slide(cap.collider, half + r + CHAR_OFFSET, cap.state, position, move, free, skip);
  }

  /**
   * What walkers and traffic should not run into within r of (x, z): the local player on foot,
   * other players, cars (parked, driven here or by others), parked city cars shoved out of place
   * and creatures. [{ kind: 'player' | 'avatar' | 'car' | 'parked' | 'creature', id, x, z, r, vx, vz }];
   * cars also have hx, hz (heading), l, w (half length and width). See solids.js.
   */
  obstaclesNear(x, z, r = 30) {
    return this.solids.obstaclesNear(x, z, r);
  }

  // ---- primitives for scripts: dynamic bodies (pickups, and cars through vehicles.js) -------
  // Whoever moves a pickup becomes its authority and streams it on the 'body' relay.

  /** The dynamic body of an object this client may push: a pickup (built on demand) or a car. */
  #dynamicBody(id) {
    const rec = this.recs.get(id);
    if (rec?.kind === 'object' && rec.pickup) {
      if (rec.state !== 'ready') this.#build(rec, true);
      if (!rec.body || (rec.remote && performance.now() - rec.remote.last < FOLLOW_TIMEOUT)) return null;
      if (rec.remote) this.#follow(rec, null);
      if (!rec.authority) this.#claim(rec);
      return rec.body;
    }
    return this.vehicles.wake(id) ? this.vehicles.recs.get(id).body : null;
  }

  /** Velocity [x, y, z] in m/s of a pickup or car body, or null. */
  getVelocity(id) {
    const b = this.recs.get(id)?.body ?? this.vehicles.recs.get(id)?.body;
    if (!b) return null;
    const v = b.linvel();
    return [v.x, v.y, v.z];
  }

  /** Sets the velocity (m/s) of a pickup or car. False if it has no dynamic body here (or someone else moves it). */
  setVelocity(id, v) {
    const b = this.#dynamicBody(id);
    if (!b) return false;
    b.setLinvel({ x: v[0], y: v[1], z: v[2] }, true);
    return true;
  }

  /** A push: impulse [x, y, z] in kg·m/s (a 10 kg crate gains 1 m/s per 10). */
  applyImpulse(id, j) {
    const b = this.#dynamicBody(id);
    if (!b) return false;
    b.applyImpulse({ x: j[0], y: j[1], z: j[2] }, true);
    return true;
  }

  /** A force [x, y, z] in newtons for dt seconds (call it every frame while it acts). */
  applyForce(id, f, dt = FIXED_DT) {
    return this.applyImpulse(id, [f[0] * dt, f[1] * dt, f[2] * dt]);
  }

  /** Gravity on a pickup or car body: 1 = normal, 0 = weightless, negative = it rises. */
  setGravity(id, scale = 1) {
    const b = this.#dynamicBody(id);
    if (!b) return false;
    b.setGravityScale(scale, true);
    return true;
  }

  /** Mass in kg of a pickup or car body, or null. */
  massOf(id) {
    const b = this.recs.get(id)?.body ?? this.vehicles.recs.get(id)?.body;
    return b ? b.mass() : null;
  }

  /** Water surface height at (x, z), -Infinity where there is no water. */
  waterLevel(x, z) {
    return this.entities.waterLevel(x, z);
  }

  /** Height of whatever is solid below a point within max meters (not the player, nor things with collision off), or null. */
  groundBelow(x, y, z, max = 100) {
    const hit = this.raycast({ x, y, z }, { x: 0, y: -1, z: 0 }, max, { solid: true });
    return hit ? y - hit.distance : null;
  }

  /** A fixed collider of the world (solids.js); info says what a ray hit: { id, kind, key }. */
  addFixed(desc, info) {
    return this.#fixed(desc, info);
  }

  removeFixed(c) {
    this.#removeCollider(c);
  }

  /**
   * A city building changed shape (destruct-city.js sets this.buildingShape(cityId, b, y0), which
   * returns its colliders or null for the plain box): made again now if the player is near it.
   */
  refreshBuilding(cityId, key) {
    const rec = this.recs.get(cityId);
    const list = rec?.buildings?.get(key);
    if (!list) return;
    list.forEach((c) => this.#removeCollider(c));
    rec.buildings.delete(key);
    for (const blk of rec.layout.blocks) for (const b of blk.buildings) if (b.key === key) rec.buildings.set(key, this.#buildBuilding(rec, b));
  }

  #hull(points, info) {
    const desc = RAPIER.ColliderDesc.convexHull(points instanceof Float32Array ? points : new Float32Array(points));
    return desc ? this.#fixed(desc, info) : null;
  }

  /** The collider of a moveCapsule key (to leave it out of ray casts), or null. */
  capsuleCollider(key) {
    return this.capsules.get(key)?.collider ?? null;
  }

  /**
   * A flying piece of something broken (destruction.js debris): a dynamic body with a hull of
   * `points` (Float32Array, local; a small ball without), landing on the world and on other pieces
   * but never on people or cars. Rays still see it (info kind 'debris'). removeDebris(body) when done.
   */
  addDebris({ position, quaternion, points = null, scale = 1, velocity = null, spin = null, mass = 1 }) {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(position.x, position.y, position.z).setRotation({ x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w })
        .setLinearDamping(0.05).setAngularDamping(0.4).setCanSleep(true),
    );
    let pts = points;
    if (pts && scale !== 1) pts = pts.map((v) => v * scale);
    const desc = (pts && pts.length >= 12 ? RAPIER.ColliderDesc.convexHull(pts) : null) ?? RAPIER.ColliderDesc.ball(0.08 * scale);
    desc.setCollisionGroups(GROUPS.debris).setFriction(0.8).setRestitution(0.15);
    const c = this.world.createCollider(desc, body);
    c.setDensity(Math.max(0.01, mass) / Math.max(1e-4, c.volume()));
    this.info.set(c.handle, { id: null, kind: 'debris' });
    if (velocity) body.setLinvel({ x: velocity.x, y: velocity.y, z: velocity.z }, true);
    if (spin) body.setAngvel({ x: spin.x, y: spin.y, z: spin.z }, true);
    return body;
  }

  removeDebris(body) {
    if (!body?.isValid?.()) return;
    for (let i = 0; i < body.numColliders(); i++) this.info.delete(body.collider(i).handle);
    this.world.removeRigidBody(body);
  }

  /** Query groups for shots and thrown things: everything but flying debris (they pass through it). */
  get shotGroups() {
    return groups(0xffff, 0xffff & ~G_DEBRIS);
  }

  /**
   * An object's model changed shape (destruction.js: it broke, or was repaired): its collider is made
   * again from what is drawn now, at once.
   */
  refitObject(id) {
    const rec = this.recs.get(id);
    if (!rec || rec.kind !== 'object' || rec.state === 'skip' || rec.vehicle) return false;
    if (rec.authority || rec.remote || this.held === rec) return false;
    this.#unbuild(rec);
    rec.state = 'pending';
    rec.sig = null;
    this.#build(rec, true);
    return true;
  }

  /** Kinematic character move of capsule c (lift = feet to its center); state keeps `grounded`. */
  #slide(c, lift, state, position, move, free = false, skip = null) {
    let y = position.y;
    // Feet a little inside the ground (a spawn or a teleport onto the land): stand on it instead.
    const under = this.#ground(position.x, y, position.z, c, skip);
    if (under && under.y > y) y = under.y;
    // Uphill keeps its pace: the step follows the ground's tilt instead of being squashed against it.
    let my = move.y;
    if (!free && state.grounded && my <= 0 && under && under.y > y - 0.15 && under.n.y > COS_CLIMB) {
      const rise = -(under.n.x * move.x + under.n.z * move.z) / under.n.y;
      if (rise > 0) my = rise;
    }
    c.setTranslation({ x: position.x, y: y + lift, z: position.z });
    // Something kinematic walked or drove into the capsule (a walker, another player's car): step out of it.
    const push = this.solids.pushOut(c, _push, this.pushers);
    const mx = move.x + (push?.x ?? 0), mz = move.z + (push?.z ?? 0);
    const ctrl = free ? this.freeController : this.controller;
    ctrl.computeColliderMovement(c, { x: mx, y: my, z: mz }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, GROUPS.char, skip ? (col) => col.parent()?.handle !== skip.handle : undefined);
    const m = ctrl.computedMovement();
    const out = new THREE.Vector3(position.x + m.x, y + m.y, position.z + m.z);
    let grounded = ctrl.computedGrounded();
    if (!free && !grounded && state.grounded && move.y <= 0) {
      // Running down a slope the controller can lift off for a frame: keep the feet on the ground.
      const g = this.#ground(out.x, out.y, out.z, c, skip);
      if (g && out.y - g.y < 0.35 && g.n.y > COS_CLIMB) {
        out.y = Math.max(out.y - 0.35, g.y);
        grounded = true;
      }
    }
    c.setTranslation({ x: out.x, y: out.y + lift, z: out.z });
    state.grounded = grounded;
    return { position: out, grounded };
  }

  /** Static ground under a point (from 1 m above to 0.3 m below): { y, n } or null. */
  #ground(x, y, z, exclude = this.charCollider, skip = null) {
    const hit = this.world.castRayAndGetNormal(new RAPIER.Ray({ x, y: y + 1, z }, { x: 1e-5, y: -1, z: 1e-5 }), 1.3, true, RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC, GROUPS.ground, exclude, skip ?? undefined);
    if (!hit || hit.timeOfImpact <= 0) return null;
    return { y: y + 1 - hit.timeOfImpact, n: hit.normal };
  }

  // ---- scripted bodies (scripts.js; docs/scripting.md) -------------------------------------

  /**
   * A script gives an object a body of its own. mode: 'dynamic' (forces, gravity, collisions),
   * 'kinematic' (the script, or the stream from its authority, poses it; it carries and pushes
   * the player like a mover) or null (back to what its fields say). opts: { mass (kg), gravity
   * (scale), friction, bounce, damping, spin (angular damping) }. Built once the model is there.
   */
  scriptMode(id, mode, opts = {}) {
    const rec = this.recs.get(id);
    if (!rec || rec.kind !== 'object' || rec.vehicle) return false;
    const key = mode ? `${mode}|${JSON.stringify(opts)}` : null;
    if ((rec.script?.key ?? null) === key) return true;
    if (this.held === rec) this.#unhold(rec);
    // The motion carries over a change of mode (control changing hands).
    const b = rec.script && rec.body ? rec.body : null;
    const mv = rec.script?.mb?.vel; // a kinematic one shows no velocity between frames: its measured one
    const keep = b ? { p: b.translation(), q: b.rotation(), v: mv ? { x: mv.x, y: mv.y, z: mv.z } : b.linvel() } : null;
    this.#unbuild(rec);
    rec.script = mode ? { mode, opts, key, keep, target: null, mb: null } : null;
    rec.state = 'pending';
    this.#build(rec, true);
    this.streamTimer = STREAM_EVERY;
    return true;
  }

  /** The Rapier body of a scripted object once it is built, or null. */
  scriptBody(id) {
    const rec = this.recs.get(id);
    return rec?.script && rec.body ? rec.body : null;
  }

  /** Where a kinematic scripted body goes next (p, q: { x, y, z(, w) }; q may be null). What stands on it rides along. */
  scriptPose(id, p, q = null) {
    const rec = this.recs.get(id);
    if (!rec?.script) return false;
    rec.script.target = { p: { x: p.x, y: p.y, z: p.z }, q: q ? { x: q.x, y: q.y, z: q.z, w: q.w } : null };
    return true;
  }

  // ---- frame ---------------------------------------------------------------

  /** Called once per frame from main.js (after entities.update). */
  step(dt) {
    const t0 = performance.now();
    this.#sync();
    const at = this.#playerPos(_at);
    this.solids.frame(dt, at);
    this.vehicles.frame(dt);
    this.streamTimer += dt;
    if (this.streamTimer >= STREAM_EVERY || at.distanceToSquared(this.streamAt) > 15 * 15) {
      this.streamTimer = 0;
      this.#stream(at);
      if (this.solids.stream(at)) this.streamTimer = STREAM_EVERY; // more to build: carry on next frame
    }
    if (this.charCollider.isEnabled() && t0 - this.lastMove > 250) this.charCollider.setEnabled(false);
    for (const cap of this.capsules.values()) if (cap.collider.isEnabled() && t0 - cap.lastMove > 250) cap.collider.setEnabled(false);
    for (const rec of this.watching) {
      if (t0 > rec.watchUntil || this.recs.get(rec.id) !== rec) this.watching.delete(rec);
      else if (rec.state === 'ready') this.#refit(rec);
    }
    this.#moveMovers(dt);

    this.acc += dt;
    let n = 0;
    this.simNow = 0;
    const steps = Math.min(MAX_SUBSTEPS, Math.floor(this.acc / FIXED_DT));
    while (this.acc >= FIXED_DT && n < MAX_SUBSTEPS) {
      this.#stepKinematics(n + 1, steps);
      this.#substep(FIXED_DT);
      this.acc -= FIXED_DT;
      n++;
    }
    if (n === MAX_SUBSTEPS) this.acc = Math.min(this.acc, FIXED_DT);
    // Rapier's character controller also drags a character along with the velocity of the
    // kinematic body under it (velocity x 1/60 s, whatever the frame took). The carry is done here
    // (this.carry, exact for any frame rate), so mover bodies show no velocity between frames.
    if (n) {
      for (const mb of this.moverBodies.values()) {
        if (!mb.byVel || !mb.hasVel) continue;
        mb.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
        mb.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
        mb.hasVel = false;
      }
    }
    this.#writeVisuals(this.acc / FIXED_DT);
    this.vehicles.render(this.acc / FIXED_DT, dt);
    this.solids.render();
    this.#network(dt);
    this.vehicles.network(dt);
    this.solids.network(dt);
    if (this.debug) this.#debugDraw();
    this.stepMs = this.stepMs * 0.95 + (performance.now() - t0) * 0.05;
    this.simMs = this.simMs * 0.95 + this.simNow * 0.05;
  }

  /** A pose from the authority of an object (relayed by the server). */
  onBody(m) {
    if (m.c !== undefined) return this.solids.onBody(m); // a parked city car somebody shoves
    const rec = this.recs.get(m.id);
    if (rec?.vehicle) return this.vehicles.onBody(m);
    if (!rec || rec.kind !== 'object' || !rec.pickup || !Array.isArray(m.p) || !Array.isArray(m.q)) return;
    if (rec.authority) {
      // Two authorities (both grabbed or pushed it): the holder wins, otherwise the lower player id.
      const me = this.myId() ?? '';
      const iHold = this.held === rec;
      const give = iHold ? !!m.h && m.by < me : !!m.h || m.by < me;
      if (!give) return;
      if (iHold) this.#unhold(rec);
      this.#release(rec);
    }
    const now = performance.now();
    if (!rec.remote || rec.remote.by !== m.by) this.#follow(rec, { by: m.by, samples: [], held: false, rest: false, last: now });
    const r = rec.remote;
    r.samples.push({ t: now, p: new THREE.Vector3().fromArray(m.p), q: new THREE.Quaternion().fromArray(m.q).normalize() });
    if (r.samples.length > 40) r.samples.shift();
    r.held = !!m.h;
    r.rest = !!m.r;
    r.last = now;
  }

  /** Counts and timings, for tests and the debug view. */
  stats() {
    let colliders = 0, awake = 0;
    this.world.forEachCollider(() => colliders++);
    this.world.forEachActiveRigidBody(() => awake++);
    let buildings = 0, objects = 0;
    for (const r of this.recs.values()) {
      if (r.kind === 'city') buildings += r.buildings.size;
      if (r.kind === 'object' && r.state === 'ready') objects++;
    }
    return { colliders, awake, buildings, objects, pickups: this.dynamic.size, authority: [...this.authority].map((r) => r.id), held: this.holding(), vehicles: this.vehicles.stats(), solids: this.solids.stats(), stepMs: +this.stepMs.toFixed(3), simMs: +this.simMs.toFixed(3) };
  }

  // ---- world -> colliders ----------------------------------------------------

  /** Follows entities.views: new, removed and replaced views, and transform-only changes. */
  #sync() {
    const views = this.entities.views;
    let ground = false;
    for (const rec of this.recs.values()) {
      if (views.get(rec.id) === rec.view) continue;
      if (rec.kind === 'terrain' || rec.kind === 'city') ground = true;
      this.#forget(rec);
    }
    for (const [id, view] of views) {
      const rec = this.recs.get(id);
      if (!rec) {
        this.#add(id, view);
        if (view.kind === 'terrain' || view.kind === 'city') ground = true;
        continue;
      }
      if (rec.entity !== view.entity) this.#entityChanged(rec);
      // Collision turned off or on (the entity, or a script's e.collide).
      if (rec.kind === 'object' && collisionOff(view.entity) !== rec.ghost) this.#ghostChanged(rec);
    }
    if (ground) this.#groundChanged();
  }

  /**
   * Collision of an object went off or on: its body is built again in or out of the ghost group
   * (a pickup is a fixed body while it is off). Dynamic things lying on or in it wake up, so they
   * fall through it now; turned back on, whatever it overlaps is left in place (#keepOverlaps).
   */
  #ghostChanged(rec) {
    const ghost = (rec.ghost = collisionOff(rec.entity));
    rec.pickup = rec.pickupType && !ghost;
    const at = rec.body ? rec.p1 : rec.view.object.position;
    const reach = (rec.radius ?? 1) + 1;
    for (const d of this.dynamic) {
      if (d === rec || !d.body || d.p1.distanceToSquared(at) > (reach + (d.radius ?? 0.5)) ** 2) continue;
      d.body.wakeUp();
      d.settle = 0;
    }
    if (rec.state === 'skip' || rec.state === 'far') return; // (built with the right groups when it is near)
    this.#unbuild(rec);
    rec.state = 'pending';
    rec.sig = null;
    this.#build(rec, true);
    if (rec.state !== 'ready') this.streamTimer = STREAM_EVERY;
    else if (!ghost) this.#keepOverlaps(rec);
  }

  /**
   * Collision of rec just came back on: each pair of it and something dynamic sunk into each other
   * (a ball inside the table, or this pickup inside something) is left as it is, not pushed apart
   * (which would shoot the ball out), until the two come apart (#releaseKept).
   */
  #keepOverlaps(rec) {
    const keep = (a, b) => {
      const ct = a.contactCollider(b, 0);
      if (!ct || ct.distance > -0.005) return;
      const h1 = Math.min(a.handle, b.handle), h2 = Math.max(a.handle, b.handle);
      this.kept.set(`${h1}|${h2}`, [a, b]);
      a.setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      b.setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
    };
    if (rec.pickup) {
      // This pickup, now dynamic again, inside other things (not the ground it lies on). (Kept
      // after the query: a collider cannot be changed from inside one.)
      const found = [];
      for (const c of rec.bodyColliders) {
        this.world.intersectionsWithShape(c.translation(), c.rotation(), c.shape, (o) => (found.push([c, o]), true), RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, undefined, c, rec.body, (o) => {
          const i = this.info.get(o.handle);
          return !!i && !GROUND_KINDS.has(i.kind) && o.collisionGroups() !== GROUPS.ghost;
        });
      }
      for (const [c, o] of found) keep(c, o);
    }
    // Dynamic things (pickups, scripted bodies) inside it.
    for (const d of [...this.dynamic, ...this.scripted]) {
      if (d === rec || !d.body?.isDynamic() || d.p1.distanceToSquared(rec.p1) > ((rec.radius ?? 1) + (d.radius ?? 0.5) + 0.5) ** 2) continue;
      for (const a of rec.bodyColliders) for (const b of d.bodyColliders) keep(a, b);
    }
  }

  /** Kept pairs that came apart (or whose colliders went) are solved again. */
  #releaseKept() {
    for (const [key, [a, b]] of this.kept) {
      const gone = !a.isValid() || !b.isValid();
      const ct = gone ? null : a.contactCollider(b, 0);
      if (!gone && ct && ct.distance <= -0.002) continue;
      this.kept.delete(key);
      for (const c of [a, b]) {
        if (c.isValid() && ![...this.kept.values()].some((p) => p[0] === c || p[1] === c)) c.setActiveHooks(RAPIER.ActiveHooks.NONE);
      }
    }
  }

  #add(id, view) {
    const rec = { id, view, kind: view.kind, entity: view.entity, colliders: [] };
    this.recs.set(id, rec);
    if (view.kind === 'terrain') this.#buildTerrain(rec);
    else if (view.kind === 'city') {
      this.#buildCity(rec);
      this.streamTimer = STREAM_EVERY; // its buildings near the player in this same frame
    }
    else if (view.kind === 'object') {
      const e = view.entity;
      const moving = (e.behavior && e.behavior.type !== 'none') || e.animation?.type === 'orbit';
      rec.ghost = collisionOff(e); // collision off: the ghost group, and a pickup is a fixed body (#ghostChanged)
      rec.pickupType = !moving && e.interact?.type === 'pickup';
      rec.pickup = rec.pickupType && !rec.ghost;
      rec.mover = !moving && e.interact?.type === 'mover'; // kinematic bodies for its moving parts (#buildMover)
      rec.vehicle = e.interact?.type === 'vehicle' || e.interact?.type === 'mount'; // vehicles.js gives them bodies
      rec.state = moving || rec.vehicle ? 'skip' : 'far';
      rec.body = null;
      rec.bodyColliders = [];
      rec.p0 = new THREE.Vector3(); rec.p1 = new THREE.Vector3();
      rec.q0 = new THREE.Quaternion(); rec.q1 = new THREE.Quaternion();
      this.streamTimer = STREAM_EVERY; // look at it on the next frame
    }
    return rec;
  }

  #forget(rec) {
    this.recs.delete(rec.id);
    this.#unbuild(rec);
    for (const c of rec.colliders) this.#removeCollider(c);
    rec.colliders = [];
    if (rec.buildings) for (const list of rec.buildings.values()) list.forEach((c) => this.#removeCollider(c));
    if (this.held === rec) this.held = null;
    this.authority.delete(rec);
  }

  /** Same view, new entity: a move, turn or scale (entities.js glides it). */
  #entityChanged(rec) {
    const prev = rec.entity;
    const e = (rec.entity = rec.view.entity);
    if (rec.kind !== 'object' || rec.state === 'skip') return;
    // Hidden or shown again by a rule: no collider while it is gone.
    if (!!prev.state?.gone !== !!e.state?.gone) {
      this.#unbuild(rec);
      rec.state = 'pending';
      this.streamTimer = STREAM_EVERY;
      return;
    }
    if (rec.mover !== (e.interact?.type === 'mover')) {
      rec.mover = e.interact?.type === 'mover';
      this.#unbuild(rec);
      rec.state = 'pending';
      return;
    }
    // A door opened or closed, or a lever thrown (interact.js moves the parts): fit the collider
    // to the new pose as soon as the parts stop moving.
    if (!rec.pickup && !rec.mover && (JSON.stringify(prev.state) !== JSON.stringify(e.state) || JSON.stringify(prev.interact) !== JSON.stringify(e.interact))) {
      rec.watchUntil = performance.now() + 5000;
      this.watching.add(rec);
    }
    if ((e.scale ?? 1) !== (prev.scale ?? 1)) {
      this.#unbuild(rec);
      rec.state = 'pending';
      return;
    }
    if (!rec.body || rec.script) return; // a scripted body is where its script has it
    if (rec.pickup) {
      // Our own saved pose coming back (or the one a follower saw saved): the body is already there.
      const x = rec.expect;
      if (x && performance.now() < x.until && sameSave(e, x)) {
        rec.expect = null;
        return;
      }
      if (rec.authority || rec.remote || this.held === rec) return; // in motion: its own save follows
    }
    this.#placeBody(rec);
  }

  /** The land changed (terrain or city built or removed): new floor, and resting things go back onto it. */
  #groundChanged() {
    this.#buildFloor();
    for (const rec of this.recs.values()) {
      if (rec.kind === 'object' && rec.body && !rec.script && !rec.authority && !rec.remote && this.held !== rec) this.#placeBody(rec);
    }
  }

  /** Static: puts the body where entities.js puts the object. Pickups also stop and sleep there. */
  #placeBody(rec) {
    placePose(this.entities, rec.entity, _v, _q);
    const b = rec.body;
    b.setTranslation({ x: _v.x, y: _v.y, z: _v.z }, rec.pickup);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, rec.pickup);
    if (rec.pickup) {
      b.setLinvel({ x: 0, y: 0, z: 0 }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
      rec.settle = 3; // asleep once it has its contacts
      rec.p0.copy(_v); rec.p1.copy(_v);
      rec.q0.copy(_q); rec.q1.copy(_q);
    }
  }

  #removeCollider(c) {
    this.info.delete(c.handle);
    this.world.removeCollider(c, false);
  }

  #fixed(desc, info) {
    const c = this.world.createCollider(desc.setCollisionGroups(GROUPS.static).setFriction(0.8));
    this.info.set(c.handle, info);
    return c;
  }

  /** Axis-aligned static box between two corners. */
  #box(x1, y1, z1, x2, y2, z2, info) {
    const hx = Math.max(0.01, (x2 - x1) / 2), hy = Math.max(0.01, (y2 - y1) / 2), hz = Math.max(0.01, (z2 - z1) / 2);
    return this.#fixed(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2), info);
  }

  #buildTerrain(rec) {
    const e = rec.entity;
    // The mesh's own grid (terrain.js may draw mountains finer than the resolution asked for).
    const res = rec.view.object?.userData?.terrainRes ?? Math.min(256, Math.max(16, e.resolution ?? 128));
    const n = res + 1;
    const [cx, cz] = e.center ?? [0, 0];
    const H = new Float32Array(n * n);
    const pos = rec.view.object.geometry?.attributes?.position;
    // Rapier wants the heights column-major (column = x, row = z); the mesh is row-major from the
    // north-west corner. Its triangles split each cell the same way, so the ground is exactly as drawn.
    if (pos && pos.count === n * n) {
      for (let iz = 0; iz < n; iz++) for (let ix = 0; ix < n; ix++) H[ix * n + iz] = pos.getY(iz * n + ix);
    } else {
      const step = e.size / res, x0 = cx - e.size / 2, z0 = cz - e.size / 2;
      for (let iz = 0; iz < n; iz++) for (let ix = 0; ix < n; ix++) H[ix * n + iz] = rec.view.field.heightAt(x0 + ix * step, z0 + iz * step);
    }
    const desc = RAPIER.ColliderDesc.heightfield(res, res, H, { x: e.size, y: 1, z: e.size }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES).setTranslation(cx, 0, cz);
    rec.colliders.push(this.#fixed(desc, { id: e.id, kind: 'terrain' }));
  }

  /** Beyond the terrain: the horizon ground (or, with no terrain at all, a plane at 0 like the grid). */
  #buildFloor() {
    const terrains = [...this.recs.values()].filter((r) => r.kind === 'terrain').map((r) => r.entity);
    const main = terrains.sort((a, b) => b.size - a.size)[0];
    const key = main ? `${main.id}|${main.size}|${main.center}|${main.base_height}` : 'none';
    if (key === this.floorKey) return;
    this.floorKey = key;
    this.floor.forEach((c) => this.#removeCollider(c));
    this.floor = [];
    const info = { id: null, kind: 'ground' };
    const R = 20000;
    if (!main) {
      this.floor.push(this.#box(-R, -2, -R, R, 0, R, info));
      return;
    }
    // A frame around the terrain square, so lake beds and valleys inside stay open.
    const y = horizonHeight(main) - 0.3, h = main.size / 2;
    const [cx, cz] = main.center ?? [0, 0];
    this.floor.push(
      this.#box(cx - R, y - 2, cz - R, cx + R, y, cz - h, info),
      this.#box(cx - R, y - 2, cz + h, cx + R, y, cz + R, info),
      this.#box(cx - R, y - 2, cz - h, cx - h, y, cz + h, info),
      this.#box(cx + h, y - 2, cz - h, cx + R, y, cz + h, info),
    );
  }

  #buildCity(rec) {
    const L = rec.view.layout;
    const y0 = rec.view.y0 ?? 0;
    rec.layout = L;
    rec.y0 = y0;
    rec.buildings = new Map(); // building key -> colliders, near the player only
    const id = rec.entity.id;
    // Roads over the whole footprint; each block (sidewalks, plazas, parks) raised by the curb.
    rec.colliders.push(this.#box(L.x0, y0 - 1, L.z0, L.x0 + L.W, y0 + 0.02, L.z0 + L.D, { id, kind: 'road' }));
    for (const b of L.blocks) rec.colliders.push(this.#box(b.x1, y0 - 0.5, b.z1, b.x2, y0 + CURB_H, b.z2, { id, kind: b.park ? 'park' : 'sidewalk' }));
  }

  #buildBuilding(rec, b) {
    const base = rec.y0 + CURB_H;
    const info = { id: rec.entity.id, kind: 'building', key: b.key };
    // A damaged building (destruct-city.js): boxes [x1, y1, z1, x2, y2, z2] and { hull } of what stands now.
    const shape = this.buildingShape?.(rec.entity.id, b, rec.y0);
    if (shape) return shape.map((s) => (s.hull ? this.#hull(s.hull, info) : this.#box(...s, info))).filter(Boolean);
    if (b.hidden) return []; // an empty lot (overrides hidden: a library building may stand there)
    // One box per tier (facade-plan.js): a tower on its podium, Art Deco setbacks.
    return intactBoxes(b, rec.y0).map((t) => this.#box(...t, info));
  }

  /** Near the player: city buildings and objects get colliders; far away they lose them. */
  #stream(at) {
    this.streamAt.copy(at);
    const budgetEnd = performance.now() + BUILD_BUDGET_MS;
    for (const rec of this.recs.values()) {
      if (rec.kind === 'city') {
        for (const blk of rec.layout.blocks) {
          for (const b of blk.buildings) {
            const dx = Math.max(Math.abs(at.x - (b.x1 + b.x2) / 2) - (b.x2 - b.x1) / 2, 0);
            const dz = Math.max(Math.abs(at.z - (b.z1 + b.z2) / 2) - (b.z2 - b.z1) / 2, 0);
            const d = Math.hypot(dx, dz);
            const has = rec.buildings.has(b.key);
            if (!has && d < NEAR) rec.buildings.set(b.key, this.#buildBuilding(rec, b));
            else if (has && d > FAR) {
              rec.buildings.get(b.key).forEach((c) => this.#removeCollider(c));
              rec.buildings.delete(b.key);
            }
          }
        }
      } else if (rec.kind === 'object' && rec.state !== 'skip') {
        const [x, , z] = rec.entity.position;
        const p = rec.body ? rec.p1 : null;
        const d = p ? Math.hypot(at.x - p.x, at.z - p.z) : Math.hypot(at.x - x, at.z - z);
        const busy = rec.authority || rec.remote || this.held === rec || !!rec.script;
        if (rec.state === 'far' && (d < NEAR || busy)) rec.state = 'pending';
        if (rec.state !== 'far' && d > FAR && !busy) {
          this.#unbuild(rec);
          rec.state = 'far';
        }
        if (rec.state === 'pending' && performance.now() < budgetEnd) this.#build(rec, false);
        else if (rec.state === 'ready' && !rec.pickup && MOVING_PARTS.has(rec.entity.interact?.type) && !this.watching.has(rec)) this.#refit(rec);
      }
    }
  }

  /**
   * Doors and levers move parts of their model (interact.js): once a door has opened or closed
   * (its parts held still for a moment), its collider is made again from the new pose.
   */
  #refit(rec) {
    const sig = poseSig(rec.view.object);
    if (sig === rec.poseSig) return;
    const now = performance.now();
    if (sig !== rec.nextSig) {
      rec.nextSig = sig;
      rec.nextAt = now;
    } else if (now - rec.nextAt > 150) {
      this.#unbuild(rec);
      this.#build(rec, true);
    }
  }

  #unbuild(rec) {
    if (!rec.body) return;
    for (const mb of rec.moverBodies ?? []) {
      for (const c of mb.colliders) this.info.delete(c.handle);
      this.moverBodies.delete(mb.body.handle);
      this.world.removeRigidBody(mb.body);
    }
    rec.moverBodies = null;
    this.movers.delete(rec);
    if (rec.script?.mb) {
      this.moverBodies.delete(rec.body.handle);
      rec.script.mb = null;
      this.pushers = null; // they name its colliders, and the next moveCharacter comes before the next step
    }
    this.scripted.delete(rec);
    for (const c of rec.bodyColliders) this.info.delete(c.handle);
    this.world.removeRigidBody(rec.body);
    rec.body = null;
    rec.bodyColliders = [];
    this.dynamic.delete(rec);
    this.authority.delete(rec);
    rec.authority = false;
    if (this.held === rec) this.held = null;
  }

  /**
   * Builds an object's body once its model has loaded and finished growing in (its size stays the
   * same for a moment). now = build at once if the model is there (picking it up).
   */
  #build(rec, now) {
    const view = rec.view, e = rec.entity, root = view.object;
    if (e.asset && !view.model?.children.length) return; // still loading
    if (e.state?.gone) return; // hidden by a rule
    if (rec.mover) return this.#buildMover(rec);
    // A pickup waits for the lifts and platforms around it: it may be lying on one.
    if (rec.pickup && !now) {
      for (const m of this.recs.values()) {
        if (m.mover && m.state === 'pending' && !m.entity.state?.gone && Math.hypot(m.entity.position[0] - e.position[0], m.entity.position[2] - e.position[2]) < 40) return;
      }
    }
    let meshes = 0;
    root.traverseVisible((o) => o.isMesh && meshes++);
    if (!meshes) return;
    if (!now) {
      if (Math.abs(root.scale.x - (e.scale ?? 1)) > 1e-3) return; // growing in
      const size = new THREE.Box3().setFromObject(root).getSize(_v);
      let sig = `${meshes}|${size.x.toFixed(2)},${size.y.toFixed(2)},${size.z.toFixed(2)}`;
      if (MOVING_PARTS.has(e.interact?.type)) sig += poseSig(root);
      const t = performance.now();
      if (sig !== rec.sig) {
        rec.sig = sig;
        rec.sigAt = t;
        return;
      }
      if (t - rec.sigAt < 350) return;
    }
    const sc = rec.script; // a body a script asked for (scriptMode)
    const pickup = rec.pickup && !sc;
    const shape = shapeOf(root, !rec.pickup && !sc, e);
    if (!shape) {
      rec.state = 'skip';
      return;
    }
    placePose(this.entities, e, _v, _q);
    if (sc) {
      // Scripted things are where they are drawn (or where their last body was), not where they were saved.
      _v.copy(sc.keep?.p ?? root.position);
      _q.copy(sc.keep?.q ?? root.quaternion);
    }
    const so = sc?.opts ?? {};
    const desc = pickup
      ? RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true).setLinearDamping(PICKUP.linDamp).setAngularDamping(PICKUP.angDamp)
      : sc?.mode === 'dynamic'
        ? RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true).setLinearDamping(Number.isFinite(so.damping) ? Math.max(0, so.damping) : 0.05).setAngularDamping(Number.isFinite(so.spin) ? Math.max(0, so.spin) : 0.5).setGravityScale(Number.isFinite(so.gravity) ? so.gravity : 1)
        : sc?.mode === 'kinematic'
          ? RAPIER.RigidBodyDesc.kinematicVelocityBased() // driven like a mover's parts (#stepKinematics): no double drag on who stands on it
          : RAPIER.RigidBodyDesc.fixed();
    const body = this.world.createRigidBody(desc.setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setUserData(rec.id));
    // (floor: a walk-in structure, a library building or a big model with exact triangles: focus
    // mode's pass-through Move still stands things on it, raycast { floors })
    const info = { id: e.id, kind: 'object', ...(!rec.pickupType && !sc && (shape.trimesh || shape.radius > 4) ? { floor: true } : {}) };
    const colliders = [];
    const add = (cd) => {
      if (!cd) return;
      if (rec.ghost) cd.setCollisionGroups(GROUPS.ghost).setFriction(0.8); // collision off: rays and shots only
      else if (pickup) cd.setCollisionGroups(GROUPS.dyn).setFriction(PICKUP.friction).setRestitution(PICKUP.restitution);
      else if (sc?.mode === 'dynamic') cd.setCollisionGroups(GROUPS.dyn).setFriction(Number.isFinite(so.friction) ? so.friction : 0.7).setRestitution(Number.isFinite(so.bounce) ? Math.min(1, Math.max(0, so.bounce)) : 0.2);
      else cd.setCollisionGroups(GROUPS.static).setFriction(0.8);
      const c = this.world.createCollider(cd, body);
      this.info.set(c.handle, info);
      colliders.push(c);
    };
    if (shape.tree) {
      // Thin at the foot: the trunk, and the crown as a ball that leaves head room under it.
      const { trunk: t, crown: c } = shape.tree;
      add(RAPIER.ColliderDesc.capsule(Math.max(0.01, t.h / 2), t.r).setTranslation(t.x, t.y + t.h / 2, t.z));
      if (c) add(RAPIER.ColliderDesc.ball(c.r).setTranslation(c.x, c.y, c.z));
    } else if (shape.trimesh) add(RAPIER.ColliderDesc.trimesh(shape.trimesh.vertices, shape.trimesh.indices));
    else for (const pts of shape.hulls) add(RAPIER.ColliderDesc.convexHull(pts) ?? boxDesc(pts));
    rec.body = body;
    rec.bodyColliders = colliders;
    rec.state = 'ready';
    rec.poseSig = poseSig(root);
    rec.center = shape.center;
    rec.radius = shape.radius;
    rec.minY = shape.minY;
    rec.points = shape.points;
    rec.p0.copy(_v); rec.p1.copy(_v);
    rec.q0.copy(_q); rec.q1.copy(_q);
    if (sc) {
      const volume = colliders.reduce((s, c) => s + c.volume(), 0) || 1e-3;
      rec.mass = Math.max(0.05, Number.isFinite(so.mass) && so.mass > 0 ? Math.min(1e5, so.mass) : Math.min(5000, volume * 150));
      if (sc.mode === 'dynamic') {
        for (const c of colliders) c.setDensity(rec.mass / volume);
        if (sc.keep?.v) body.setLinvel(sc.keep.v, true);
      } else {
        // Kinematic: registered like a mover's moving group, so the player standing on it is carried.
        const p = _v.clone(), q = _q.clone();
        const mb = { rec, body, colliders, p, q, pPrev: p.clone(), qPrev: q.clone(), vel: new THREE.Vector3(), moving: false, byVel: true, script: true };
        mb.push = colliders.map((collider) => ({ collider, reach: shape.radius + 0.5, vel: mb.vel }));
        this.moverBodies.set(body.handle, mb);
        sc.mb = mb;
      }
      sc.keep = null;
      this.scripted.add(rec);
      return;
    }
    if (rec.pickup) {
      // interact.mass in kg, else from the size (a light, hollow-ish 150 kg/m³).
      const volume = colliders.reduce((s, c) => s + c.volume(), 0) || 1e-3;
      const kg = Number(e.interact?.mass);
      rec.mass = Math.max(0.05, Number.isFinite(kg) && kg > 0 ? kg : Math.min(500, volume * 150));
      for (const c of colliders) c.setDensity(rec.mass / volume);
      // Created awake: a body born asleep gets no contacts and sinks a few cm when it wakes.
      rec.settle = 3;
      this.dynamic.add(rec);
      if (rec.remote) this.#follow(rec, rec.remote); // someone else is moving it already
      const launch = this.pendingLaunch.get(rec.id);
      if (launch) {
        this.pendingLaunch.delete(rec.id);
        if (performance.now() < launch.until && !rec.remote) this.launchBody(rec.id, launch.v);
      }
    }
  }

  // ---- movers ------------------------------------------------------------------

  /**
   * A mover (interact.js sets up its groups and poses them): a fixed body for the parts that stay,
   * and one kinematic body per moving group, its hulls stored in the group's rest pose.
   */
  #buildMover(rec) {
    const view = rec.view, e = rec.entity, root = view.object;
    const mv = hooks.interact?.mover?.(rec.id);
    if (!mv) return; // interact.js has not measured it yet
    if (Math.abs(root.scale.x - (e.scale ?? 1)) > 1e-3) return; // growing in
    const moving = new Map(); // mesh -> group index
    mv.groups.forEach((g, gi) => g.nodes.forEach((n) => n.traverse((o) => o.isMesh && !moving.has(o) && moving.set(o, gi))));
    placePose(this.entities, e, _v, _q);
    const s = root.scale.x || 1;
    const info = { id: e.id, kind: 'object' };
    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setUserData(rec.id));
    const colliders = [];
    const add = (cd, to, list) => {
      if (!cd) return;
      const c = this.world.createCollider(cd.setCollisionGroups(rec.ghost ? GROUPS.ghost : GROUPS.static).setFriction(0.9), to);
      this.info.set(c.handle, info);
      list.push(c);
    };
    const rest = shapeOf(root, true, e, (o) => !moving.has(o));
    if (rest?.trimesh) add(RAPIER.ColliderDesc.trimesh(rest.trimesh.vertices, rest.trimesh.indices), body, colliders);
    else for (const pts of rest?.hulls ?? []) add(RAPIER.ColliderDesc.convexHull(pts) ?? boxDesc(pts), body, colliders);
    rec.moverBodies = mv.groups.map((g, gi) => {
      const shape = shapeOf(root, false, e, (o) => moving.get(o) === gi);
      // The body sits where the group is now (root pose, then the group's own turn and shift);
      // its hull points are the drawn ones taken back into that frame.
      const p = new THREE.Vector3(), q = new THREE.Quaternion();
      moverPose(root, s, g, p, q);
      const kb = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicVelocityBased().setTranslation(p.x, p.y, p.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setUserData(rec.id));
      const list = [];
      let reach = 0.5;
      _q2.copy(g.q).invert();
      for (const pts of shape?.hulls ?? []) {
        const local = new Float32Array(pts.length);
        for (let i = 0; i < pts.length; i += 3) {
          _v2.set(pts[i], pts[i + 1], pts[i + 2]).addScaledVector(g.t, -s).applyQuaternion(_q2);
          local[i] = _v2.x; local[i + 1] = _v2.y; local[i + 2] = _v2.z;
          reach = Math.max(reach, _v2.length());
        }
        add(RAPIER.ColliderDesc.convexHull(local) ?? boxDesc(local), kb, list);
      }
      const mb = { rec, body: kb, colliders: list, g, p, q, pPrev: p.clone(), qPrev: q.clone(), vel: new THREE.Vector3(), moving: false, byVel: true, reach, sk: g.sk ? g.sk.clone() : null };
      mb.push = list.map((collider) => ({ collider, reach: reach + 0.5, vel: mb.vel }));
      this.moverBodies.set(kb.handle, mb);
      return mb;
    });
    rec.moverToken = mv;
    rec.builtAt = performance.now();
    rec.body = body;
    rec.bodyColliders = colliders;
    rec.state = 'ready';
    const all = shapeOf(root, false, e);
    rec.center = all?.center ?? new THREE.Vector3();
    rec.radius = all?.radius ?? 1;
    rec.minY = all?.minY ?? 0;
    rec.points = all?.points ?? new Float32Array(0);
    rec.p0.copy(_v); rec.p1.copy(_v);
    rec.q0.copy(_q); rec.q1.copy(_q);
    this.movers.add(rec);
  }

  /**
   * Every frame: mover bodies follow their parts. The local player standing on one is carried:
   * the point under the feet moves with the body, and that shift goes into this.carry.
   */
  #moveMovers(dt) {
    this.carry.set(0, 0, 0);
    this.pushers = null;
    if (!this.movers.size && !this.scripted.size) return;
    // What the player stands on, before anything moves.
    let support = null;
    const c = this.charCollider;
    if (c.isEnabled()) {
      const t = c.translation();
      const feetY = t.y - CHAR_LIFT;
      const hit = this.world.castRay(new RAPIER.Ray({ x: t.x, y: feetY + 0.35, z: t.z }, { x: 0, y: -1, z: 0 }), 0.8, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, GROUPS.ground, c);
      const mb = hit ? this.moverBodies.get(hit.collider.parent()?.handle) : null;
      if (mb) support = { mb, local: _v3.set(t.x, feetY, t.z).sub(mb.p).applyQuaternion(_q2.copy(mb.q).invert()).clone(), feet: new THREE.Vector3(t.x, feetY, t.z) };
    }
    const nowMs = performance.now();
    for (const rec of [...this.movers]) {
      const mv = hooks.interact?.mover?.(rec.id);
      if (mv !== rec.moverToken || this.recs.get(rec.id) !== rec) {
        // Set up again (its motions were edited) or gone: build it afresh.
        this.#unbuild(rec);
        if (this.recs.get(rec.id) === rec) rec.state = 'pending';
        this.streamTimer = STREAM_EVERY;
        continue;
      }
      const root = rec.view.object;
      const s = root.scale.x || 1;
      let rebuild = false;
      for (const mb of rec.moverBodies) {
        mb.pPrev.copy(mb.p);
        mb.qPrev.copy(mb.q);
        moverPose(root, s, mb.g, mb.p, mb.q);
        const moved = mb.p.distanceToSquared(mb.pPrev) > 1e-10 || Math.abs(mb.q.dot(mb.qPrev)) < 1 - 1e-9;
        if (moved) {
          // The body gets there over this frame's substeps (#stepKinematics).
          mb.vel.copy(mb.p).sub(mb.pPrev).divideScalar(Math.max(dt, 1e-3));
          if (!rec.ghost) (this.pushers ??= []).push(...mb.push); // (collision off: it pushes nobody)
          // Setting off: things resting on it must be awake to be carried, not run into.
          if (!mb.moving) {
            for (const d of this.dynamic) {
              if (d.body && d.p1.distanceToSquared(mb.p) < (mb.reach + 2) ** 2) (d.body.wakeUp(), (d.settle = 0));
            }
          }
        } else mb.vel.set(0, 0, 0);
        mb.moving = moved;
        // A part that grows or shrinks: new hulls every tenth of a second while it does, and when it holds still.
        if (mb.sk && mb.g.sk.distanceToSquared(mb.sk) > 1e-6 && (!mv.busy || nowMs - (rec.builtAt ?? 0) > 100)) rebuild = true;
      }
      if (rebuild) {
        this.#unbuild(rec);
        rec.state = 'pending';
        this.#buildMover(rec);
        if (rec.state !== 'ready') this.streamTimer = STREAM_EVERY;
      }
    }
    // Kinematic scripted bodies go to the pose their script (or its authority's stream) asked for.
    for (const rec of this.scripted) {
      const mb = rec.script?.mb, t = rec.script?.target;
      if (!mb) continue;
      mb.pPrev.copy(mb.p);
      mb.qPrev.copy(mb.q);
      if (t) {
        mb.p.copy(t.p);
        if (t.q) mb.q.copy(t.q).normalize();
        rec.script.target = null;
      }
      const moved = mb.p.distanceToSquared(mb.pPrev) > 1e-10 || Math.abs(mb.q.dot(mb.qPrev)) < 1 - 1e-9;
      if (moved && mb.p.distanceToSquared(mb.pPrev) > 16) {
        // A jump (a teleport): put there, not driven there at a speed that would hurl what it touches.
        mb.body.setTranslation({ x: mb.p.x, y: mb.p.y, z: mb.p.z }, true);
        mb.body.setRotation({ x: mb.q.x, y: mb.q.y, z: mb.q.z, w: mb.q.w }, true);
        mb.pPrev.copy(mb.p);
        mb.vel.set(0, 0, 0);
      } else if (moved) {
        // #stepKinematics takes the body there over this frame's substeps.
        mb.vel.copy(mb.p).sub(mb.pPrev).divideScalar(Math.max(dt, 1e-3));
        if (!rec.ghost) (this.pushers ??= []).push(...mb.push);
      } else mb.vel.set(0, 0, 0);
      mb.moving = moved;
      rec.p0.copy(mb.p); rec.p1.copy(mb.p);
      rec.q0.copy(mb.q); rec.q1.copy(mb.q);
    }
    if (support && this.moverBodies.get(support.mb.body.handle) === support.mb && support.mb.moving) {
      const { mb, local, feet } = support;
      this.carry.copy(local).applyQuaternion(mb.q).add(mb.p).sub(feet);
      if (this.carry.lengthSq() > 4) this.carry.set(0, 0, 0); // it jumped (an edit), it did not carry
    }
  }

  /**
   * Kinematic mover bodies reach this frame's pose over the frame's substeps (i of steps), not in
   * the first one: a body that did a whole slow frame's way in 1/60 s would hand what rests on it
   * several times its real speed (a crate on a lift got thrown off).
   */
  #stepKinematics(i, steps) {
    for (const mb of this.moverBodies.values()) {
      if (mb.byVel) {
        // Velocity-driven (movers): the velocity that covers what is left of the way in the
        // substeps left, from where the body really is, so it arrives exactly.
        const t = mb.body.translation(), r = mb.body.rotation();
        const left = Math.max(1, steps - i + 1) * FIXED_DT;
        _v2.set(mb.p.x - t.x, mb.p.y - t.y, mb.p.z - t.z);
        _q2.set(-r.x, -r.y, -r.z, r.w).premultiply(mb.q); // target * current^-1
        if (_q2.w < 0) _q2.set(-_q2.x, -_q2.y, -_q2.z, -_q2.w);
        const sin = Math.hypot(_q2.x, _q2.y, _q2.z);
        const angle = 2 * Math.atan2(sin, _q2.w);
        if (_v2.lengthSq() < 1e-14 && angle < 1e-7) continue;
        const k = sin > 1e-9 ? angle / sin / left : 0;
        mb.body.setLinvel({ x: _v2.x / left, y: _v2.y / left, z: _v2.z / left }, true);
        mb.body.setAngvel({ x: _q2.x * k, y: _q2.y * k, z: _q2.z * k }, true);
        mb.hasVel = true;
        continue;
      }
      if (!mb.bp) {
        const t = mb.body.translation(), r = mb.body.rotation();
        mb.bp = new THREE.Vector3(t.x, t.y, t.z);
        mb.bq = new THREE.Quaternion(r.x, r.y, r.z, r.w);
      }
      if (mb.bp.distanceToSquared(mb.p) < 1e-12 && Math.abs(mb.bq.dot(mb.q)) > 1 - 1e-10) continue;
      const f = 1 / Math.max(1, steps - i + 1);
      mb.bp.lerp(mb.p, f);
      mb.bq.slerp(mb.q, f);
      mb.body.setNextKinematicTranslation({ x: mb.bp.x, y: mb.bp.y, z: mb.bp.z });
      mb.body.setNextKinematicRotation({ x: mb.bq.x, y: mb.bq.y, z: mb.bq.z, w: mb.bq.w });
    }
  }

  // ---- simulation ------------------------------------------------------------

  #substep(dt) {
    if (this.held) this.#carry(dt);
    this.vehicles.beforeStep(dt);
    const now = performance.now();
    for (const rec of this.dynamic) {
      const b = rec.body;
      if (rec.remote) this.#followStep(rec, now);
      else if (!b.isSleeping() && this.held !== rec) {
        this.#buoyancy(rec, b, dt);
        rolling(b, dt);
      }
    }
    for (const rec of this.scripted) if (rec.script.mode === 'dynamic' && !rec.body.isSleeping() && rec.script.opts.float !== false) this.#buoyancy(rec, rec.body, dt);
    this.solids.beforeStep(now);
    if (this.kept.size) this.#releaseKept();
    const s0 = performance.now();
    // (Rapier only runs contact hooks on a step with an event queue: an empty, self-draining one)
    if (this.kept.size) this.world.step((this.keptEvents ??= new RAPIER.EventQueue(true)), this.contactHooks);
    else this.world.step();
    this.simNow += performance.now() - s0;
    this.vehicles.afterStep();
    for (const rec of this.scripted) {
      if (rec.script.mode !== 'dynamic') continue;
      const t = rec.body.translation(), r = rec.body.rotation();
      rec.p0.copy(rec.p1);
      rec.q0.copy(rec.q1);
      rec.p1.set(t.x, t.y, t.z);
      rec.q1.set(r.x, r.y, r.z, r.w);
    }
    for (const rec of this.dynamic) {
      const b = rec.body;
      rec.p0.copy(rec.p1);
      rec.q0.copy(rec.q1);
      // (Not on a lift or platform: put to sleep by hand next to a kinematic body that is awake, a
      // body keeps falling without colliding. There it falls asleep by itself.)
      if (rec.settle > 0 && --rec.settle === 0 && !rec.authority && !rec.remote && this.held !== rec && !this.#onMover(rec, false)) b.sleep();
      if (b.isSleeping()) continue;
      const t = b.translation(), r = b.rotation();
      rec.p1.set(t.x, t.y, t.z);
      rec.q1.set(r.x, r.y, r.z, r.w);
      if (t.y < -2000) {
        // Fell out of the world: back to its saved place.
        this.#release(rec);
        this.#placeBody(rec);
      }
    }
  }

  /** Steers the carried body toward a point in front of the player; walls still stop it. */
  #carry(dt) {
    const rec = this.held, b = rec.body;
    const fwd = this.#forward(_v2);
    const target = this.#holdOrigin(new THREE.Vector3()).addScaledVector(fwd, rec.holdDist);
    const err = target.sub(this.#center(rec, _v));
    const dist = err.length();
    rec.blocked = dist > 2 ? rec.blocked + dt : 0;
    if (rec.blocked > 0.6 || dist > 8) return this.drop(); // stuck behind something
    const want = err.multiplyScalar(14);
    if (want.length() > 18) want.setLength(18);
    const v = b.linvel();
    const dv = want.sub(_v.set(v.x, v.y, v.z));
    const maxDv = Math.min(400, Math.max(40, 900 / rec.mass)) * dt;
    if (dv.length() > maxDv) dv.setLength(maxDv);
    b.setLinvel({ x: v.x + dv.x, y: v.y + dv.y, z: v.z + dv.z }, true);
    // Upright, turning with the player.
    const goal = _q.setFromAxisAngle(UP, yawOfDir(fwd) + rec.holdYaw);
    const r = b.rotation();
    const cur = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const d = goal.multiply(cur.invert());
    if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w);
    const angle = 2 * Math.acos(Math.min(1, d.w));
    const s = Math.sqrt(Math.max(1e-9, 1 - d.w * d.w));
    const w = Math.min(12, angle * 8);
    b.setAngvel(angle < 1e-3 ? { x: 0, y: 0, z: 0 } : { x: (d.x / s) * w, y: (d.y / s) * w, z: (d.z / s) * w }, true);
  }

  /** Water: floats things up, with drag. */
  #buoyancy(rec, b, dt) {
    const t = b.translation();
    const level = this.entities.waterLevel(t.x, t.z);
    if (level === -Infinity) return;
    const c = this.#center(rec, _v);
    const depth = level - (c.y - rec.radius);
    if (depth <= 0) return;
    const f = Math.min(1, depth / (2 * rec.radius));
    const m = rec.mass, v = b.linvel();
    const k = 1.5 * f * m * dt;
    b.applyImpulse({ x: -v.x * k, y: 9.81 * 1.8 * f * m * dt - v.y * k, z: -v.z * k }, true);
    const w = b.angvel();
    const a = Math.max(0, 1 - 2 * f * dt);
    b.setAngvel({ x: w.x * a, y: w.y * a, z: w.z * a }, true);
  }

  /** Follower: replays the authority's poses FOLLOW_DELAY behind, as a kinematic body. */
  #followStep(rec, now) {
    const r = rec.remote, b = rec.body;
    const pose = samplePose(r.samples, now - FOLLOW_DELAY);
    if (!pose) return;
    b.setNextKinematicTranslation({ x: pose.p.x, y: pose.p.y, z: pose.p.z });
    b.setNextKinematicRotation({ x: pose.q.x, y: pose.q.y, z: pose.q.z, w: pose.q.w });
    const last = r.samples[r.samples.length - 1];
    if (r.rest && now - FOLLOW_DELAY >= last.t) {
      // At rest where the authority left it; it saves this pose (we expect it back as an update).
      this.#follow(rec, null);
      b.setTranslation({ x: last.p.x, y: last.p.y, z: last.p.z }, true);
      b.setRotation({ x: last.q.x, y: last.q.y, z: last.q.z, w: last.q.w }, true);
      b.setLinvel({ x: 0, y: 0, z: 0 }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
      rec.settle = 3;
      rec.p1.copy(last.p);
      rec.q1.copy(last.q);
      // The saved pose comes back as an entity update (unless it already has): keep the body as it lies.
      const save = saveFields(this.entities, rec, last.p, last.q);
      rec.expect = sameSave(rec.entity, save) ? null : { ...save, until: now + 8000 };
    } else if (now - r.last > FOLLOW_TIMEOUT) {
      // The authority went quiet (left): carry on here with the motion it had.
      const s = r.samples, a = s[Math.max(0, s.length - 2)];
      const span = Math.max(0.05, (last.t - a.t) / 1000);
      this.#follow(rec, null);
      b.setLinvel({ x: (last.p.x - a.p.x) / span, y: (last.p.y - a.p.y) / span, z: (last.p.z - a.p.z) / span }, true);
    }
  }

  /** Become (remote = state) or stop being (null) a follower of another player's simulation. */
  #follow(rec, remote) {
    rec.remote = remote;
    const b = rec.body;
    if (!b) return;
    const kin = RAPIER.RigidBodyType.KinematicPositionBased;
    if (remote && b.bodyType() !== kin) b.setBodyType(kin, true);
    if (!remote && b.bodyType() !== RAPIER.RigidBodyType.Dynamic) b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
  }

  #unhold(rec) {
    if (this.held === rec) this.held = null;
    const b = rec.body;
    if (!b) return;
    b.setGravityScale(1, true);
    b.setLinearDamping(PICKUP.linDamp);
    b.setAngularDamping(PICKUP.angDamp);
    for (const c of rec.bodyColliders) c.setCollisionGroups(GROUPS.dyn);
  }

  #claim(rec) {
    rec.authority = true;
    rec.still = 0;
    rec.sentAt = 0;
    this.authority.add(rec);
  }

  #release(rec) {
    rec.authority = false;
    this.authority.delete(rec);
  }

  /** Pickups show their body: interpolated between the last two physics steps. */
  #writeVisuals(alpha) {
    const now = performance.now();
    for (const rec of this.dynamic) {
      if (rec.view.placing) continue; // being moved by hand (focus.js): its body waits for the new place
      const o = rec.view.object;
      o.position.lerpVectors(rec.p0, rec.p1, alpha);
      o.quaternion.slerpQuaternions(rec.q0, rec.q1, alpha);
    }
    for (const rec of this.scripted) {
      const o = rec.view.object;
      o.position.lerpVectors(rec.p0, rec.p1, alpha);
      o.quaternion.slerpQuaternions(rec.q0, rec.q1, alpha);
    }
    // Followed objects without a body yet (model still loading): straight from the stream.
    for (const rec of this.recs.values()) {
      if (!rec.remote || rec.body) continue;
      const pose = samplePose(rec.remote.samples, now - FOLLOW_DELAY);
      if (pose) {
        rec.view.object.position.copy(pose.p);
        rec.view.object.quaternion.copy(pose.q);
      }
      if (now - rec.remote.last > FOLLOW_TIMEOUT) rec.remote = null;
    }
  }

  // ---- network ---------------------------------------------------------------

  #network(dt) {
    this.sendTimer += dt;
    if (this.sendTimer < 1 / SEND_HZ) return;
    const step = this.sendTimer;
    this.sendTimer = 0;
    // Pushed or knocked over here (walked into, hit by something): this client simulates it for all.
    for (const rec of this.dynamic) {
      if (rec.authority || rec.remote || rec.body.isSleeping()) continue;
      const v = rec.body.linvel();
      if (Math.hypot(v.x, v.y, v.z) > 0.3) this.#claim(rec);
    }
    const now = performance.now();
    for (const rec of [...this.authority]) {
      const b = rec.body;
      if (!b) {
        this.#release(rec);
        continue;
      }
      const held = this.held === rec;
      const v = b.linvel(), w = b.angvel();
      // Riding a lift or platform that is moving is not resting: a pose saved now would put the
      // others' copy where the platform no longer is (inside it, and then through it).
      const still = !this.#onMover(rec, true) && (b.isSleeping() || (Math.hypot(v.x, v.y, v.z) < 0.08 && Math.hypot(w.x, w.y, w.z) < 0.15));
      rec.still = held || !still ? 0 : rec.still + step;
      const t = b.translation(), r = b.rotation();
      const p = [round(t.x, 1000), round(t.y, 1000), round(t.z, 1000)];
      const q = [round(r.x, 10000), round(r.y, 10000), round(r.z, 10000), round(r.w, 10000)];
      if (rec.still >= REST_TIME) {
        b.setLinvel({ x: 0, y: 0, z: 0 }, false);
        b.setAngvel({ x: 0, y: 0, z: 0 }, false);
        if (!this.#onMover(rec, false)) b.sleep();
        this.#release(rec);
        this.send({ t: 'body', id: rec.id, p, q, r: 1 });
        const set = saveFields(this.entities, rec, _v.fromArray(p), _q.fromArray(q));
        rec.expect = { ...set, until: now + 8000 };
        this.send({ t: 'edit', id: rec.id, set });
        continue;
      }
      const key = `${p}|${q}|${held}`;
      if (key === rec.sentKey && now - rec.sentAt < 500) continue;
      rec.sentKey = key;
      rec.sentAt = now;
      this.send({ t: 'body', id: rec.id, p, q, ...(held ? { h: 1 } : {}) });
    }
  }

  /** A kinematic part (lift, platform; moving = only one that moves now) is at this pickup: it may rest on it. */
  #onMover(rec, moving) {
    for (const mb of this.moverBodies.values()) {
      if ((mb.moving || !moving) && rec.p1.distanceToSquared(mb.p) < ((mb.reach ?? 3) + (rec.radius ?? 0.5) + 0.5) ** 2) return true;
    }
    return false;
  }

  // ---- helpers -----------------------------------------------------------------

  /** The local player's feet when walking, else the (flying) camera. */
  #playerPos(out) {
    const pl = hooks.player;
    return out.copy(pl?.position && pl.walking !== false && pl.mode !== 'fly' ? pl.position : this.camera.position);
  }

  /** Where carried things are held from: the eyes, or in third person the avatar's chest. */
  #holdOrigin(out) {
    const pl = hooks.player;
    if (pl?.mode === 'third' && pl.position) {
      out.copy(pl.position);
      out.y += 1.4;
      return out;
    }
    return out.copy(pl?.eye?.() ?? this.camera.position);
  }

  #forward(out) {
    const f = hooks.player?.forward?.();
    return f ? out.copy(f).normalize() : this.camera.getWorldDirection(out);
  }

  /** World center of a pickup's bounds. */
  #center(rec, out) {
    return out.copy(rec.center).applyQuaternion(rec.q1).add(rec.p1);
  }

  // ---- debug view (?physics=debug) ------------------------------------------------

  #initDebug() {
    const make = (opacity) => {
      const l = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity }));
      l.frustumCulled = false;
      l.renderOrder = 999;
      this.scene.add(l);
      return l;
    };
    this.debugLines = make(0.9);
    this.debugTerrain = make(0.35); // heightfields: redrawn only when the terrain changes
    this.debugFrame = 0;
  }

  #debugDraw() {
    if (this.debugFrame++ % 6) return;
    const HF = RAPIER.ShapeType.HeightField;
    const fill = (lines, pred) => {
      const { vertices, colors } = this.world.debugRender(undefined, pred);
      const g = lines.geometry;
      g.setAttribute('position', new THREE.BufferAttribute(vertices.slice(), 3));
      g.setAttribute('color', new THREE.BufferAttribute(colors.slice(), 4));
      g.computeBoundingSphere();
    };
    fill(this.debugLines, (c) => c.shapeType() !== HF);
    const key = [...this.recs.values()].filter((r) => r.kind === 'terrain').map((r) => r.colliders[0]?.handle).join();
    if (key !== this.debugTerrainKey) {
      this.debugTerrainKey = key;
      fill(this.debugTerrain, (c) => c.shapeType() === HF);
    }
  }
}

// ---- shapes ------------------------------------------------------------------------

const MAX_HULL_POINTS = 1500;
const MOVING_PARTS = new Set(['door', 'switch']); // interact types whose model parts move
const MAX_HULLS = 64;
const MAX_TRIMESH_TRIS = 120000;
const MAX_BUILDING_TRIS = 400000;
const BUILDING = /\b(buildings?|houses?|huts?|cabins?|cottages?|barns?|sheds?|church|chapel|temples?|castles?|forts?|towers?|shops?|stores?|garages?|warehouses?|stations?|mills?|ruins?|bridges?|arch|arches|gates?|gateway|tunnels?|pavilions?|gazebos?|shelters?|stalls?|tents?|interiors?|rooms?)\b/i;

/**
 * Collision shape of an object's model, in the frame of its root (position and rotation, scale
 * baked in): { hulls: [Float32Array points] } or { trimesh } for big static models, plus the
 * bounds center, radius, lowest point (minY) and a point sample (to find the lowest point later).
 */
function shapeOf(root, isStatic, e = null, pick = null) {
  root.updateWorldMatrix(true, true);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  root.matrixWorld.decompose(p, q, s);
  const inv = new THREE.Matrix4().compose(p, q, new THREE.Vector3(1, 1, 1)).invert();
  const meshes = [];
  root.traverseVisible((o) => {
    // (merged meshes, merge.js, only draw what the parts are: the parts give the shape)
    // (rubble of broken things, destruct-object.js, is walked over: userData.noCollide)
    if (o.isMesh && !o.isInstancedMesh && !o.userData.mergedParts && !o.userData.noCollide && o.geometry?.attributes?.position && (!pick || pick(o))) meshes.push(o);
  });
  if (!meshes.length) return null;

  const v = new THREE.Vector3(), M = new THREE.Matrix4();
  const box = new THREE.Box3();
  const sample = (mesh, limit) => {
    const pos = mesh.geometry.attributes.position;
    M.multiplyMatrices(inv, mesh.matrixWorld);
    const stride = Math.max(1, Math.ceil(pos.count / limit));
    const out = new Float32Array(Math.ceil(pos.count / stride) * 3);
    let k = 0;
    for (let i = 0; i < pos.count; i += stride) {
      v.fromBufferAttribute(pos, i);
      if (mesh.isSkinnedMesh) mesh.applyBoneTransform(i, v);
      v.applyMatrix4(M);
      box.expandByPoint(v);
      out[k++] = v.x; out[k++] = v.y; out[k++] = v.z;
    }
    return out.subarray(0, k);
  };

  let hulls;
  if (meshes.length > MAX_HULLS) {
    const per = Math.max(8, Math.floor(MAX_HULL_POINTS / meshes.length));
    const parts = meshes.map((m) => sample(m, per));
    const all = new Float32Array(parts.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of parts) all.set(a, o), (o += a.length);
    hulls = [all];
  } else hulls = meshes.map((m) => sample(m, MAX_HULL_POINTS));

  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const shape = { hulls, center, radius: Math.max(0.05, size.length() / 2), minY: box.min.y, points: hulls.length === 1 ? hulls[0] : concat(hulls) };

  const rigid = isStatic && !meshes.some((m) => m.isSkinnedMesh);
  // Trees, lamp posts, signs: thin at the foot and wide above. A hull around all of it would block
  // the way under the crown, so: the trunk and a ball for the crown.
  if (rigid && !MOVING_PARTS.has(e?.interact?.type) && e?.interact?.type !== 'seat' && e?.interact?.type !== 'mover') {
    const tree = trunkOf(partsOf(meshes, inv), 1);
    if (tree) {
      shape.tree = tree;
      return shape;
    }
  }
  // Big static models (a house, a bridge, an arch) and library buildings of any size: the real
  // triangles, so one can walk in through the doorways and under the arches the mesh has.
  const tris = meshes.reduce((n, m) => n + (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3, 0);
  const building = !!e?.asset && BUILDING.test(`${e.name ?? ''} ${(e.tags ?? []).join(' ')}`);
  if (rigid && (building ? Math.max(size.x, size.y, size.z) > 1.5 && tris <= MAX_BUILDING_TRIS : Math.max(size.x, size.y, size.z) > 4 && tris <= MAX_TRIMESH_TRIS)) {
    const nv = meshes.reduce((n, m) => n + m.geometry.attributes.position.count, 0);
    const vertices = new Float32Array(nv * 3);
    const indices = new Uint32Array(Math.round(tris) * 3);
    let vo = 0, io = 0;
    for (const m of meshes) {
      const pos = m.geometry.attributes.position, idx = m.geometry.index;
      M.multiplyMatrices(inv, m.matrixWorld);
      const base = vo / 3;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(M);
        vertices[vo++] = v.x; vertices[vo++] = v.y; vertices[vo++] = v.z;
      }
      const n = idx ? idx.count : pos.count;
      for (let i = 0; i < n; i++) indices[io++] = base + (idx ? idx.getX(i) : i);
    }
    shape.trimesh = { vertices, indices: indices.subarray(0, io) };
  }
  return shape;
}

/** World pose of a mover group's body: the root's pose, then the group's turn (g.q) and shift (g.t, in the root's units). */
function moverPose(root, s, g, outP, outQ) {
  outP.copy(g.t).multiplyScalar(s).applyQuaternion(root.quaternion).add(root.position);
  outQ.copy(root.quaternion).multiply(g.q);
}

/** Where the parts of a model are, relative to its root (changes when a door swings). */
function poseSig(root) {
  root.updateWorldMatrix(true, true);
  const inv = _m4.copy(root.matrixWorld).invert();
  let s = '';
  root.traverseVisible((o) => {
    if (!o.isMesh) return;
    const e = _m4b.multiplyMatrices(inv, o.matrixWorld).elements;
    s += `${e[0].toFixed(2)},${e[2].toFixed(2)},${e[12].toFixed(2)},${e[13].toFixed(2)},${e[14].toFixed(2)};`;
  });
  return s;
}
const _m4 = new THREE.Matrix4(), _m4b = new THREE.Matrix4();

function concat(arrays) {
  const out = new Float32Array(arrays.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrays) out.set(a, o), (o += a.length);
  return out;
}

/** A box around points (when a hull can't be made, e.g. all in one plane). */
function boxDesc(pts) {
  const b = new THREE.Box3();
  for (let i = 0; i < pts.length; i += 3) b.expandByPoint(_v.set(pts[i], pts[i + 1], pts[i + 2]));
  if (b.isEmpty()) return null;
  const c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3());
  return RAPIER.ColliderDesc.cuboid(Math.max(0.02, s.x / 2), Math.max(0.02, s.y / 2), Math.max(0.02, s.z / 2)).setTranslation(c.x, c.y, c.z);
}

// ---- poses --------------------------------------------------------------------------

/** Where entities.js puts an object (its #placeObject): snapped onto the surface, turned by rotation_y. */
function placePose(entities, e, outP, outQ) {
  const [x, y, z] = e.position;
  const snap = e.snap_to_ground ?? true;
  outP.set(x, snap ? surfaceFor(entities, e, x, z) + y : y, z);
  entityQuaternion(e, outQ);
}

function surfaceFor(entities, e, x, z) {
  const f = zoneAt(entities.zoneCtx(), x, z);
  return e.zone === 'rooftop' && f.roof_y !== undefined ? f.roof_y : e.zone === 'underwater' && f.bottom_y !== undefined ? f.bottom_y : f.y;
}

/**
 * The entity fields that put an object back where its body rests: position (y over the surface when
 * it snaps), rotation (the full quaternion, without the model's facing_offset) and rotation_y, the
 * heading of that rotation (pose.js). A tipped-over object comes back tipped over.
 */
function saveFields(entities, rec, p, q) {
  const e = rec.entity;
  const snap = e.snap_to_ground ?? true;
  const y = snap ? p.y - surfaceFor(entities, e, p.x, p.z) : p.y;
  const rot = _q2.copy(q).multiply(_q3.setFromAxisAngle(UP, -(e.facing_offset ?? 0) * D2R)).normalize();
  const deg = (((yawOf(rot) / D2R) % 360) + 360) % 360;
  return { position: [round(p.x, 100), round(y, 100), round(p.z, 100)], rotation_y: round(deg, 10), rotation: [round(rot.x, 10000), round(rot.y, 10000), round(rot.z, 10000), round(rot.w, 10000)] };
}
const _q3 = new THREE.Quaternion();

function sameSave(e, x) {
  const p = e.position ?? [];
  const dy = Math.abs(((e.rotation_y ?? 0) - x.rotation_y + 540) % 360 - 180);
  const r = e.rotation, xr = x.rotation;
  const tilt = !xr || (Array.isArray(r) && r.length === 4 && Math.abs(r[0] * xr[0] + r[1] * xr[1] + r[2] * xr[2] + r[3] * xr[3]) > 0.9998);
  return Math.abs(p[0] - x.position[0]) < 0.02 && Math.abs(p[1] - x.position[1]) < 0.02 && Math.abs(p[2] - x.position[2]) < 0.02 && dy < 0.2 && tilt;
}

const yawOfDir = (d) => Math.atan2(d.x, d.z);

/**
 * Rolling and sliding resistance (Rapier has no rolling friction, so a ball would roll forever):
 * slow things moving along the ground lose speed steadily and come to rest.
 */
function rolling(b, dt) {
  const v = b.linvel();
  const h = Math.hypot(v.x, v.z);
  if (Math.abs(v.y) > 0.6 || h > 4) return;
  const k = h > 1e-4 ? Math.max(0, h - 1.2 * dt) / h : 0;
  b.setLinvel({ x: v.x * k, y: v.y, z: v.z * k }, false);
  const w = b.angvel();
  const a = Math.max(0, 1 - 1.5 * dt);
  b.setAngvel({ x: w.x * a, y: w.y * a, z: w.z * a }, false);
}

/** Interpolated pose at time t (ms) from timestamped samples; old samples are dropped. */
function samplePose(s, t) {
  if (!s.length) return null;
  while (s.length > 2 && s[1].t <= t) s.shift();
  const a = s[0], b = s[1];
  if (!b || t <= a.t) return a;
  if (t >= b.t) return b;
  const k = (t - a.t) / (b.t - a.t);
  return { p: new THREE.Vector3().lerpVectors(a.p, b.p, k), q: new THREE.Quaternion().slerpQuaternions(a.q, b.q, k) };
}

const round = (n, f) => Math.round(n * f) / f;
