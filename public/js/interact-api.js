// Contract between the interaction system (interact.js: look-at prompt, E key, doors, switches,
// lights, seats, authoring) and physics/player (physics.js + player.js: Rapier world, colliders,
// character controller, first/third-person/fly modes, pick up / carry / throw, later ride/drive).
// Both sides fill in their half; neither imports the other directly.
//
// Entity field (server schema, create_object/update_entity):
//   interact: {
//     type: 'mover' | 'door' | 'switch' | 'light' | 'pickup' | 'seat' | 'vehicle' | 'mount',
//     ...type-specific fields (e.g. door: hinge side, open angle; switch: targets [ids];
//     pickup: mass kg; seat: seats count)
//   }
//   state: { ... }   // replicated interaction state, e.g. { open: true }, { on: false }, { pos: 2 } (mover stop), { gone: true } (hidden by a rule)
//
// interact.js owns the E key and the on-screen prompt. For 'pickup', 'vehicle' and 'mount' it
// calls into hooks.physics / hooks.player; for 'seat' it calls hooks.player.sit().

export const hooks = {
  /**
   * Set by player.js. The local player.
   * {
   *   mode: 'fly' | 'first' | 'third',
   *   position: THREE.Vector3,          // feet position
   *   eye(): THREE.Vector3,             // camera/eye position
   *   forward(): THREE.Vector3,         // look direction
   *   sit(seat): void,                  // seat = { object: THREE.Object3D, offset?: Vector3 } ; snaps and plays sit
   *   stand(): void,                    // also gets out of a vehicle / off a mount
   *   busy(): boolean,                  // sitting, riding or driving
   *   drive({ object, id }): boolean,   // 'vehicle': get in (driver, or a free passenger seat)
   *   ride({ object, id }): boolean,    // 'mount': get on
   *   vehicle: handle | null,           // the vehicle the player is in (vehicles.js), e.g. { kind: 'car' | 'mount' | 'craft', id, seatIndex }
   *   input(): { forward, turn, vertical, boost, yaw, pitch, keys }, // what the player presses, in any state
   *   setVehicleCamera('chase' | 'orbit' | 'first' | null),          // the camera while in a vehicle or craft
   *   setAbilities({ fly: 'off' | 'jetpack' | 'free', jump, jumps, speed, gravity } | null), // this player only
   * }
   */
  player: null,

  /**
   * Set by physics.js.
   * {
   *   ready: boolean,
   *   raycast(origin, dir, maxDist): { entityId, point, normal, distance } | null,
   *   pickUp(entityId): boolean,        // start carrying a 'pickup' entity
   *   holding(): string | null,         // entity id carried now
   *   drop(): void,
   *   throw(strength): void,
   *   // Character movement with collisions (Rapier kinematic character controller).
   *   // position = feet; move = desired displacement this frame. Returns the corrected result.
   *   moveCharacter(position, move, dt): { position: THREE.Vector3, grounded: boolean },
   *   // Standing on a mover (lift, platform), the player is carried: its motion is added here.
   *   touching(entityId, margin): boolean | null, // the local player's capsule touches the object's colliders
   *   launchBody(entityId, [x, y, z]): boolean,   // throw a pickup (this client becomes its authority)
   *   // The same for another capsule (a ridden animal): key names it, shape { radius, height }.
   *   moveCapsule(key, position, move, dt, shape): { position, grounded },
   *   vehicles,                         // = hooks.vehicles
   *   // For walkers and traffic: what not to run into within r of (x, z). The local player on
   *   // foot ('player'), other players ('avatar'), cars ('car': also hx, hz heading, l, w half
   *   // length / width), shoved parked city cars ('parked'), creatures ('creature').
   *   obstaclesNear(x, z, r): [{ kind, id, x, z, r, vx, vz }],
   *   // Primitives for scripts: dynamic bodies (pickups, cars). Moving a pickup makes this client its authority.
   *   getVelocity(id): [x, y, z] | null,  setVelocity(id, [x, y, z]): boolean,
   *   applyImpulse(id, [x, y, z]): boolean,           // kg·m/s
   *   applyForce(id, [x, y, z], dt): boolean,         // newtons for dt seconds; call every frame
   *   setGravity(id, scale): boolean,                 // 1 normal, 0 weightless
   *   massOf(id): kg | null,  waterLevel(x, z): y | -Infinity,  groundBelow(x, y, z, max): y | null,
   *   moveCapsule(key, position, move, dt, { radius, height, free }), // free: flies / floats (no steps, no ground snap)
   * }
   */
  physics: null,

  /**
   * Set by vehicles.js (made by physics.js). Cars ('vehicle') and ridden animals ('mount').
   * {
   *   enter(id, kind?): boolean,        // the local player gets in / on (player.drive / ride call it)
   *   takeCityCar({ view, prop: 'car' | 'traffic', idx }): boolean, // detach a city car, then get in
   *   occupied(id): boolean,            // someone else drives / rides it
   *   label(id): [key, text],           // the look-at prompt ('Drive', 'Get in', 'Someone is driving it'...)
   *   seat(id, index): { object, point, yaw } | null, // seat in object's local frame (avatars.js)
   *   obstacles(): [{ x, z, hx, hz, r, l }],          // cars traffic must not drive through (city.js)
   *   // Primitives for scripts. They act on 'craft' objects (interact { type: 'vehicle' | 'mount',
   *   // control: {...} }, craft.js); the pilot's client is the authority and streams the pose.
   *   exit(): void,                                   // the local player leaves what they are in
   *   controlling(): { id, kind, seat, medium } | null,
   *   setDriver(id, fn(state, input, dt) | null): boolean, // script movement instead of the built-in rules
   *   state(id?): { pos, heading, pitch, roll, speed, side, vy, medium, grounded } | null, // live, writable
   *   getVelocity(id): [x, y, z] | null,  setVelocity(id, { forward, side, up }): boolean,
   *   move(id, [dx, dy, dz], { free, dt }): { position, grounded } | null, // kinematic, with collisions
   *   hover(id, height, { stiffness, max }): surfaceY | null, // call each frame: floats over ground / water / objects
   *   surface(id): { ground, water, solid, y } | null,
   *   setTilt(id, pitch, roll): boolean,              // how it looks (bank, nose up)
   *   spinParts(id, pattern, { axis, speed, wheels }): count, // propellers, rotors; wheels roll with the speed
   *   wake(id): boolean,                              // a parked car becomes dynamic (for hooks.physics forces)
   * }
   */
  vehicles: null,

  /** Set by avatars.js (the Avatars): eachOnFoot(fn(id, feet, height)) for the other players' capsules. */
  avatars: null,

  /** Set by avatars.js: seat indices other players hold in a vehicle, seatsTaken(id) -> [index]. */
  seatsTaken: null,

  /**
   * Set by interact.js (the Interact). For physics.js:
   *   mover(id): a ready mover's moving groups, or null: { groups: [{ nodes: [Object3D], q, t, sk }], busy }.
   *   q (Quaternion) and t (Vector3) are each group's current turn and shift in the object's own
   *   space (before its scale); sk its scale factor or null. A new object after every re-setup.
   * Primitives for scripts (plain functions; ids are entity ids):
   *   getState(id): object | null                 the replicated state
   *   setState(id, patch): boolean                merge into the replicated state (server-validated edit, saved)
   *   defineMover(id, spec): boolean              make it a mover: { motions, stops, duration, easing, loop, pause, locked }
   *   driveMover(id, to): boolean                 'open' | 'close' | 'toggle' | 'next' | 'prev' | 'on' | 'off' | stop number; replicated
   *   setMoverProgress(id, k | null): boolean     pose a mover at k (0..1) on this client only; null = back to its state
   *   moverProgress(id): number | null
   *   on(kind, id, fn, { radius }): unsubscribe   kind 'use' | 'touch' | 'enter' | 'leave' | 'state'; use/touch/enter/leave are
   *                                               checked by the server and delivered to every client:
   *                                               fn({ kind, id, player: { id, name }, local }); state: fn({ kind, id, state })
   *   prompt(text | null, key = ''): void         a custom prompt under the crosshair
   *   launch([x, y, z]): boolean                  throw the local walking player (m/s)
   *   teleport([x, y, z]): void                   put the local player's feet there
   *   hud.message(text, { style: 'info' | 'announce' | 'win' | 'lose', seconds, speak })
   *   hud.counter(name, value | null)             a counter on the HUD (this client)
   *   hud.timer(name, { running, elapsed, countdown } | null), hud.timerValue(name): seconds
   */
  interact: null,

  /**
   * Set by game.js (the Game: rules, zones, HUD).
   *   usable(id): a rule or subscriber listens to E on this object, so it is usable whatever its type;
   *   rulesFor(id): [{ id, text }] rules that mention the object; removeRule(id);
   *   on / emit / report, message / counter / setTimer / teleport: behind the hooks.interact primitives.
   */
  game: null,

  /**
   * Set by anim-api.js. Animations from the registry (server/anims.js: imported libraries,
   * built-in and assistant-written procedural clips) on any humanoid. Primitives for scripts:
   *   play(target, clipId, { loop, fade, speed }): Promise<boolean>
   *       target: an entity id (a character or humanoid model object), or 'player' (the local
   *       player's own character). clipId: a registry id ("cmu/05_12", "builtin/wave",
   *       "custom/twerk") or a friendly name ("wave", "sit on the ground").
   *       loop false (default for entities): plays once, then the object goes back to what it
   *       was doing; loop true: until stop(). fade: seconds of blend in (default 0.3).
   *       On an entity it plays on this client only (scripts run for every player; for a
   *       lasting, saved animation set the entity's `clip` instead). On 'player' it is an
   *       emote: the other players see it, and it ends when the player moves.
   *   stop(target): void
   *   playing('player'): the emote's clip id or null
   *   resolve(name): Promise<{ id, name, kind, loop, duration } | null>
   *   find(query, { kind, limit }): Promise<[{ id, name, kind, seconds, loop, library }]>
   */
  anims: null,

  /**
   * Set by equip.js (the Equip): held items, use, health and their effects, as plain functions.
   * The full list with signatures is at the top of equip.js. In short:
   *   inventory(), held(), take(id), drop(id?), select(slot | null)
   *   onUse(fn(mode, phase, item)): off     // 'primary' | 'secondary', 'down' | 'up'; return true to take over
   *   aimRay(), muzzle(), cast(origin, dir, range), hitscan({ range, spread, count }), sweep({ range, arc })
   *   launch({ speed, gravity, lifetime, bounce, fuse, size, color, onImpact }): n
   *   push(hit, dir, amount), explode(point, radius, impulse): [{ id, d }]
   *   report(mode, { origin, dir, hits, launch }), reportImpact(mode, itemId, { n, point, normal, hit, near }), reload()
   *   recoil(degrees), aim(on), zoom(factor), health(): { hp, max, dead }
   *   fx.tracer / flash / impact / decal / blast, sound(name, at?)
   *   holdItem(character, entity | null, { dir, raised, lightOn })   // any Character (avatars.js)
   */
  equip: null,

  /**
   * Set by scripts.js (the Scripts): the host of the script sandbox (docs/scripting.md).
   *   seat(id): { object, point, yaw } | null   the seat of the player controlling a scripted entity (avatars.js)
   *   authorityOf(id): player id                who runs that entity's scripts (its controller, else the host)
   *   stats(): { instances, hostMs, workerMs, roundtripMs, kills, disabled, control }
   * physics.js has the bodies scripts ask for: scriptMode(id, 'dynamic' | 'kinematic' | null, opts),
   * scriptBody(id), scriptPose(id, p, q), and moveCapsule(..., { skip: body }).
   */
  scripts: null,
};
