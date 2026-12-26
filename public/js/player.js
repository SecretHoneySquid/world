// The local player: fly (build) mode, first person or third person, and the player's own
// character. Sets hooks.player (see interact-api.js).
//
//   fly    the free creator camera (controls.js): WASD, Space/C up/down, Shift fast, wheel speed
//   first  eyes at about 1.65 m: WASD walk, Shift run, Space jump, mouse look
//   third  over-the-shoulder camera on a boom that stops at walls; the character turns toward
//          where it walks; wheel zooms (zoom all the way in for first person)
//
// Switching: G fly <-> walk (your last walking view) · P first <-> third person · the
// Fly / 3rd / 1st buttons in the top bar · saying or typing "first person", "third person",
// "fly mode" / "build mode", "walk". "Change my character" (or the Character button) picks
// the character; "next" / "previous" / "done" while the chooser is open.
//
// Movement uses hooks.physics.moveCharacter (Rapier, collisions) once it is ready; until then
// the player follows the ground (entities.ground) and building footprints block the way.
//
// Driving and riding (vehicles.js): drive() / ride() get in, stand() (E) gets out. In a vehicle
// the body sits in its seat (parented to the vehicle, so it tilts with it), the keys go to the
// vehicle (handle.control) and the camera follows it: third person a chase camera that turns
// with the vehicle and settles behind it, first person from the seat (P switches). A craft
// whose view steers it (craft.js, handle.mouseSteer) leaves the camera to the mouse instead.
//
// Player abilities (the world setting env.player_abilities, control-spec.js resolveAbilities):
// fly 'jetpack' (hold Space to rise) or 'free' (hold Space in the air to take off, then
// Space/C up and down), jump height, jumps in a row (double jump), speed and gravity multipliers.

import * as THREE from 'three';
import { hooks } from './interact-api.js';
import { Character, CHARACTERS, characterInfo, CUSTOM } from './avatars.js';
import { resolveAnim, animNames } from './anims.js';
import { characterData, randomCharacter } from './character.js';
import { characterEditor } from './character-panel.js';
import { zoneAt } from './zones.js';
import { resolveAbilities } from './control-spec.js';
import { tidyPose } from './posing.js';

const MODES = ['fly', 'third', 'first'];
const LABEL = { fly: 'Fly', third: '3rd person', first: '1st person' };
const WALK = 2; // m/s (the models' walk clips are made for 1–1.7 m/s; stride.js plays them faster)
const RUN = 6;
const JUMP = 6.5; // m/s up: about a meter high
const GRAVITY = 20;
const SHOULDER = 0.5; // third-person camera to the right of the head
const MIN_ZOOM = 1.2;
const MAX_ZOOM = 9;
const UP = new THREE.Vector3(0, 1, 0);

export class Player {
  constructor({ scene, camera, controls, entities, env, notify = () => {} }) {
    this.scene = scene;
    this.camera = camera;
    this.controls = controls;
    this.entities = entities;
    this.env = env; // env.env.player_abilities: fly, jump, speed, gravity
    this.flying = false; // ability fly 'free': in the air, no gravity
    this.notify = notify;
    this.position = new THREE.Vector3(); // feet
    this.vel = new THREE.Vector3(); // wanted horizontal velocity
    this.vy = 0;
    this.air = new THREE.Vector3(); // horizontal velocity from a launch (game.js), kept while in the air
    this.grounded = true;
    this.heading = 0; // body yaw; the character faces +Z at 0
    this.speed = 0; // measured ground speed (m/s), smoothed
    this.anim = 'idle';
    this.seat = null;
    this.vehicle = null; // vehicles.js handle while driving or riding
    this.spawned = false;
    this.eyeY = 0;
    this.boom = 3.5;
    this.blend = null; // camera blend after a mode switch
    this._mode = 'fly';

    // Your own character (a John / Jane spec, "Customize my character") or one of the walkers.
    this.spec = localStorage.getItem('world.character') === CUSTOM ? readSpec() : null;
    const pick = this.spec ? { asset: CUSTOM, name: 'My character', height: 1.75 } : characterInfo(localStorage.getItem('world.character')) ?? CHARACTERS[Math.floor(Math.random() * CHARACTERS.length)];
    this.character = pick;
    localStorage.setItem('world.character', pick.asset);
    this.body = new Character({ color: '#7fefff' });
    this.body.root.visible = false;
    scene.add(this.body.root);
    if (this.spec) this.#wear(this.spec);
    else this.body.load(pick.asset, pick.height);
    // The first-person body is on layer 1: drawn into the sun's shadow map only.
    env?.sun?.shadow?.camera?.layers.enable(1);

    this.lastWalk = localStorage.getItem('world.walkView') === 'first' ? 'first' : 'third';
    controls.zoom = this.boom;
    controls.onKey = (e) => this.#key(e);
    controls.onWheel = (e) => this.#wheel(e);
    this.#buildUi();
    const asked = new URLSearchParams(location.search).get('mode');
    const saved = localStorage.getItem('world.mode');
    this.setMode(MODES.includes(asked) ? asked : MODES.includes(saved) ? saved : 'fly', { quiet: true, save: false, instant: true });
    hooks.player = this;
    // Names that work in "do the wave" (the registry's short names; "/emote" takes anything).
    this.emoteNames = {};
    this.emoteCount = 0;
    animNames().then((names) => (this.emoteNames = names ?? {}));
  }

  /**
   * Plays an animation of the registry on your own character ("/emote wave", "do the wave"):
   * an id or any words the registry can match. The other players see it (it rides in the pose).
   * It ends when it has played, or when you move; '' or 'stop' ends it now. Resolves true if it plays.
   */
  async emote(name, opts = {}) {
    const text = String(name ?? '').trim();
    if (!text || /^(stop|off|none|end)$/i.test(text)) {
      this.body.stopEmote();
      return false;
    }
    const meta = await resolveAnim(text);
    if (!meta) {
      this.notify(`No animation called "${text}". Ask the assistant to make one, then try again.`);
      return false;
    }
    if (this.vehicle || this.seat) {
      this.notify('Stand up first.');
      return false;
    }
    if (this._mode === 'fly') this.setMode('third', { quiet: true });
    this.emoteCount = (this.emoteCount + 1) % 60000;
    const ok = await this.body.emote(meta.id, opts);
    if (ok && this.body.pose?.mask === 'full') this.body.setPose(null); // an emote takes the body from a whole-body pose
    if (!ok) this.notify(`Your character cannot play "${meta.name}".`);
    else if (!opts.quiet) this.notify(`${meta.name}${meta.loop ? ' (move to stop)' : ''}${this._mode === 'first' ? '. P shows you from outside.' : ''}`);
    return ok;
  }

  /**
   * A face on your own character ("/face happy", "/face sad 50%", "/face" or "/face neutral" ends
   * it): a preset of the expressions (character.js). The others see it (it rides in the pose); it
   * stays while you walk. Mature ones only on an adult body in a world with mature content on.
   */
  face(name, intensity = 1) {
    const text = String(name ?? '').trim().toLowerCase();
    if (this.character.asset !== CUSTOM) {
      this.notify('Faces need your own character: "Customize my character…" in the Character panel.');
      return false;
    }
    if (!text || /^(stop|off|none|neutral|end|normal)$/.test(text)) {
      this.faceName = null;
      this.body.face(null);
      return true;
    }
    const r = this.body.face(text, intensity);
    if (!r.ok) {
      this.body.face(this.faceName, this.faceI);
      const why = r.reason === 'under-age' ? 'that is a mature expression, only for adult characters (18 or older)' : r.reason === 'mature-off' ? 'that is a mature expression, and this world has mature content off' : r.reason === 'unknown' ? 'no such face (try happy, sad, angry, surprised, wink, laugh, thinking...)' : 'your character is still loading';
      this.notify(`/face ${text}: ${why}.`);
      return false;
    }
    this.faceName = text;
    this.faceI = intensity;
    if (this._mode === 'fly') this.setMode('third', { quiet: true });
    return true;
  }

  // ---- hooks.player API (interact-api.js) ------------------------------------------------

  /** 'fly' | 'first' | 'third' */
  get mode() {
    return this._mode;
  }

  get walking() {
    return this._mode !== 'fly' && this.spawned;
  }

  /**
   * Eye position. Fly: the camera. First person: the eyes. Third person: the point of the
   * camera ray level with the character's head, so a ray from eye() along forward() goes
   * through the crosshair but skips whatever is between the camera and the character.
   */
  eye(out = new THREE.Vector3()) {
    if (!this.walking) return out.copy(this.camera.position);
    if (this._mode === 'first') return out.copy(this.camera.position);
    const look = this.forward();
    const head = this.seat || this.vehicle ? this.body.head() : this.#head();
    const cam = this.boomCamera ?? this.camera.position; // not the eased camera right after a switch
    return out.copy(cam).addScaledVector(look, Math.max(0, head.sub(cam).dot(look)));
  }

  /** Look direction (unit vector). */
  forward(out = new THREE.Vector3()) {
    const { yaw, pitch } = this.controls;
    return out.set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
  }

  /**
   * Sit down. seat = { object: THREE.Object3D, offset?: Vector3 | [x, y, z], yaw?: radians }.
   * offset is the seat surface in the object's own frame (default 0.45 m above its origin);
   * the hips go there. The sitter faces the object's +Z (or seat.yaw: 0 = +Z, PI/2 = +X).
   * Movement is blocked until stand() or a move key. From fly mode you get a body first.
   */
  sit(seat) {
    if (!seat?.object) return;
    if (this._mode === 'fly') this.setMode(this.lastWalk, { quiet: true });
    if (!this.spawned) this.spawn();
    const obj = seat.object;
    obj.updateWorldMatrix(true, false);
    let point;
    if (seat.offset) point = obj.localToWorld(Array.isArray(seat.offset) ? new THREE.Vector3(...seat.offset) : seat.offset.clone());
    else point = obj.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 0.45, 0));
    let heading = seat.yaw;
    if (!Number.isFinite(heading)) {
      const f = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()));
      heading = Math.atan2(f.x, f.z);
    }
    this.seat = { ...seat, point, heading };
    this.heading = heading;
    this.body.root.rotation.y = heading;
    this.body.play('sit');
    // Hips (their pivot sits about 0.1 m above the seat surface) onto the seat point.
    const hips = this.body.sitHips() ?? new THREE.Vector3(0, 0.5, -0.1);
    hips.applyAxisAngle(UP, heading);
    this.position.set(point.x - hips.x, point.y + 0.1 - hips.y, point.z - hips.z);
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.speed = 0;
    this.anim = 'sit';
  }

  /** Get up and step off the seat (or get out of the vehicle). */
  stand() {
    if (this.vehicle) return this.vehicle.exit();
    const s = this.seat;
    if (!s) return;
    this.seat = null;
    const f = new THREE.Vector3(Math.sin(s.heading), 0, Math.cos(s.heading));
    const x = s.point.x + f.x * 0.6, z = s.point.z + f.z * 0.6;
    const floor = this.entities.ground(x, z);
    this.position.set(x, Math.max(floor, Math.min(this.position.y, s.point.y)), z);
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.anim = 'idle';
    this.body.play('idle');
  }

  // ---- primitives for scripts ---------------------------------------------------------------

  /**
   * What the player is pressing, whether walking, seated or at the controls of something:
   * { forward, turn (A = 1), vertical (Space = 1, C = -1), boost (Shift), yaw (heading the view
   * points to, 0 = +Z), pitch, keys (Set of key codes) }.
   */
  input() {
    const c = this.controls, k = c.enabled ? c.keys : new Set();
    const on = (...codes) => codes.some((x) => k.has(x));
    return {
      forward: (on('KeyW', 'ArrowUp') ? 1 : 0) - (on('KeyS', 'ArrowDown') ? 1 : 0),
      turn: (on('KeyA', 'ArrowLeft') ? 1 : 0) - (on('KeyD', 'ArrowRight') ? 1 : 0),
      vertical: (on('Space') ? 1 : 0) - (on('KeyC') ? 1 : 0),
      boost: on('ShiftLeft', 'ShiftRight'),
      yaw: c.yaw + Math.PI, pitch: c.pitch, keys: k,
    };
  }

  /** The camera while in a vehicle or craft: 'chase' (settles behind it), 'orbit' (free look), 'first' (from the seat); null = what the craft asks for. */
  setVehicleCamera(mode) {
    this.vehicleCam = ['chase', 'orbit', 'first'].includes(mode) ? mode : null;
    if (this.vehicle && this.vehicleCam === 'first' && this._mode !== 'first') this.setMode('first', { quiet: true, save: false });
    else if (this.vehicle && this.vehicleCam && this.vehicleCam !== 'first' && this._mode === 'first') this.setMode('third', { quiet: true, save: false });
  }

  /** Abilities for this player only, on top of the world's (control-spec.js resolveAbilities): { fly, jump, jumps, speed, gravity }; null clears them. */
  setAbilities(abilities) {
    this.ownAbilities = abilities && typeof abilities === 'object' ? { ...abilities } : null;
  }

  /** Sitting, riding or driving. */
  busy() {
    return !!this.seat || !!this.vehicle;
  }

  // ---- driving and riding (vehicles.js) ---------------------------------------------------

  /** Get into a car ('vehicle' interaction; interact.js passes { object, id }). */
  drive({ id } = {}) {
    return this.#board(id, 'car');
  }

  /** Get onto an animal ('mount' interaction). */
  ride({ id } = {}) {
    return this.#board(id, 'mount');
  }

  #board(id, kind) {
    const v = hooks.physics?.vehicles;
    if (!v) {
      this.notify('Still loading physics. Try again in a moment.');
      return false;
    }
    if (this.vehicle) return false;
    if (this.seat) this.stand();
    return v.enter(id, kind);
  }

  /**
   * vehicles.js: the player is in a vehicle now. handle: { kind ('car' | 'mount'), id,
   * seatIndex, speed, seat(), exit(), control(dt, controls), reset(), yaw(), focus(out), size(),
   * clearance(origin, dir, len) }.
   */
  boarded(handle) {
    if (this._mode === 'fly') this.setMode(this.lastWalk, { quiet: true });
    if (!this.spawned) this.spawn();
    this.vehicle = handle;
    this.vehicleYaw = null;
    this.lookIdle = 0;
    this.hips = null;
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.speed = 0;
    this.anim = 'sit';
    this.body.play('sit');
    this.flying = false;
    // control.camera 'first': from the seat, until getting out.
    this.viewBefore = null;
    if (handle.camera === 'first' && this._mode !== 'first') {
      this.viewBefore = this._mode;
      this.setMode('first', { quiet: true, save: false });
    }
    this.blend = { from: this.camera.position.clone(), t: 0 };
    this.#seatBody();
  }

  /** vehicles.js: out of the vehicle, standing at spot (feet) facing heading. */
  alighted(spot, heading = this.heading) {
    this.vehicle = null;
    const b = this.body.root;
    if (b.parent !== this.scene) this.scene.attach(b);
    b.rotation.set(0, heading, 0);
    b.scale.setScalar(1);
    this.position.copy(spot);
    this.heading = heading;
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.speed = 0;
    this.grounded = true;
    this.anim = 'idle';
    this.body.play('idle');
    this.eyeY = this.position.y + this.#eyeHeight();
    if (this.viewBefore && this._mode === 'first') this.setMode(this.viewBefore, { quiet: true, save: false });
    this.viewBefore = null;
    this.blend = { from: this.camera.position.clone(), t: 0 };
  }

  /** Keeps the body in its seat: a child of the vehicle (again, if its object was rebuilt). */
  #seatBody() {
    const seat = this.vehicle?.seat();
    if (!seat) return false;
    const b = this.body.root;
    const s = seat.object.scale.x || 1;
    if (!this.hips || this.hipsFor !== this.body.model) {
      this.hips = this.body.sitHips() ?? new THREE.Vector3(0, 0.5, -0.1);
      this.hipsFor = this.body.model;
    }
    if (b.parent !== seat.object) seat.object.add(b);
    const hips = this.hips.clone().applyAxisAngle(UP, seat.yaw).divideScalar(s);
    b.position.copy(seat.point).sub(hips);
    b.rotation.set(0, seat.yaw, 0);
    b.scale.setScalar(1 / s);
    return true;
  }

  /** vehicles.js, after the vehicle has moved this frame: the body in its seat and the camera. */
  vehicleFrame(dt) {
    const h = this.vehicle;
    if (!h) return;
    const c = this.controls;
    this.#seatBody();
    const body = this.body;
    body.root.updateWorldMatrix(true, true);
    body.root.getWorldPosition(this.position); // feet: physics streaming and the pose message
    // The view turns with the vehicle (the mouse looks around on top of that).
    const yaw = h.yaw();
    if (this.vehicleYaw !== null && this.camYaw !== undefined) {
      if (Math.abs(c.yaw - this.camYaw) > 1e-6 || Math.abs(c.pitch - this.camPitch) > 1e-6) this.lookIdle = 0;
      else this.lookIdle += dt;
      if (!h.mouseSteer) c.yaw += shortAngle(this.vehicleYaw, yaw);
    }
    this.vehicleYaw = yaw;
    this.heading = yaw;
    if (this._mode === 'first') {
      const head = body.head();
      this.camera.position.copy(head).addScaledVector(new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw)), 0.08);
      body.updateSkeletons();
    } else {
      // Settles behind the vehicle once it moves and the mouse has been still for a moment.
      if (this.lookIdle > 1.5 && Math.abs(h.speed) > 2 && !h.mouseSteer && (this.vehicleCam ?? h.camera) !== 'orbit') {
        const k = 1 - Math.exp(-dt * 1.6);
        c.yaw += shortAngle(c.yaw, yaw + Math.PI) * k;
        c.pitch += (-0.2 - c.pitch) * k;
      }
      const target = h.focus(new THREE.Vector3());
      const look = this.forward();
      const dist = THREE.MathUtils.clamp(h.size() * 0.85 + c.zoom * 0.9, 3, 30);
      const want = target.clone().addScaledVector(look, -dist);
      const dir = want.clone().sub(target);
      const len = dir.length();
      dir.divideScalar(len || 1);
      const free = Math.max(0.3, Math.min(len, h.clearance(target, dir, len) - 0.3));
      this.boom = free < this.boom ? free : this.boom + (free - this.boom) * (1 - Math.exp(-dt * 3));
      this.camera.position.copy(target).addScaledVector(dir, this.boom);
      const g = this.entities.ground(this.camera.position.x, this.camera.position.z) + 0.3;
      if (this.camera.position.y < g) this.camera.position.y = g;
      (this.boomCamera ??= new THREE.Vector3()).copy(this.camera.position);
    }
    this.camYaw = c.yaw;
    this.camPitch = c.pitch;
    this.camera.rotation.set(c.pitch, c.yaw, 0);
    this.#blendCamera(dt);
  }

  // ---- modes -----------------------------------------------------------------------------

  /** Switch to 'fly' | 'first' | 'third'. Remembered in localStorage unless save is false. */
  setMode(mode, { save = true, quiet = false, instant = false } = {}) {
    if (!MODES.includes(mode)) return;
    const prev = this._mode;
    if (save) localStorage.setItem('world.mode', mode);
    if (mode !== 'fly') {
      this.lastWalk = mode;
      localStorage.setItem('world.walkView', mode);
    }
    if (prev !== mode) {
      if (mode === 'fly' && (this.seat || this.vehicle)) this.stand();
      const from = this.camera.position.clone();
      this._mode = mode;
      this.controls.mode = mode;
      this.boomCamera = null;
      // Leaving fly mode: the character lands on the ground below the camera.
      if (prev === 'fly') {
        this.controls.gliding?.();
        this.controls.gliding = null;
        if (this.spawned) this.#land(this.camera.position.x, this.camera.position.z);
      }
      // Into fly mode the camera stays where it is; into a walking view it eases over.
      this.blend = instant || mode === 'fly' ? null : { from, t: 0 };
    }
    this.#showBody();
    this.#renderUi();
    if (!quiet) {
      const tips = {
        fly: 'Fly mode: WASD, Space/C up/down, Shift fast. G to walk.',
        third: 'Third person: WASD walk, Shift run, Space jump, wheel zooms. P first person, G fly.',
        first: 'First person: WASD walk, Shift run, Space jump. P third person, G fly.',
      };
      this.notify(tips[mode]);
    }
  }

  /** Called once the world has loaded: a walking player gets a body on the ground. */
  spawn() {
    if (this.spawned) return;
    this.spawned = true;
    if (this._mode !== 'fly') {
      this.#land(this.camera.position.x, this.camera.position.z);
      this.blend = { from: this.camera.position.clone(), t: 0 };
    }
    this.#showBody();
  }

  /** A rule throws the walking player (game.js: trampolines, jump pads, cannons): v = [x, y, z] in m/s. */
  launch(v) {
    if (!this.walking || this.seat || this.vehicle) return false;
    this.vy = v[1];
    this.air.set(v[0], 0, v[2]);
    this.grounded = false;
    return true;
  }

  /** A rule puts the walking player's feet at p exactly (game.js: teleporters, respawn); flying players glide there. */
  warp(p) {
    if (!this.walking) return this.controls.glideTo(p, null);
    if (this.seat || this.vehicle) this.stand();
    this.position.set(p[0], p[1], p[2]);
    this.vel.set(0, 0, 0);
    this.air.set(0, 0, 0);
    this.vy = 0;
    this.grounded = false;
    this.blend = { from: this.camera.position.clone(), t: 0 };
  }

  /** Assistant teleports: walking players walk there (or fly up for a high viewpoint). */
  teleport(p, lookAt) {
    if (!this.walking) return this.controls.glideTo(p, lookAt);
    if (p[1] - this.entities.ground(p[0], p[2]) > 8) {
      this.setMode('fly', { save: false, quiet: true });
      this.notify('Flying to the viewpoint. Press G to walk again.');
      return this.controls.glideTo(p, lookAt);
    }
    if (this.seat || this.vehicle) this.stand();
    this.#land(p[0], p[2]);
    if (lookAt) {
      const d = new THREE.Vector3(...lookAt).sub(this.position.clone().setY(this.position.y + this.#eyeHeight()));
      this.controls.yaw = Math.atan2(-d.x, -d.z);
      this.controls.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
      this.heading = this.controls.yaw + Math.PI;
    }
    this.blend = { from: this.camera.position.clone(), t: 0 };
  }

  // ---- character -------------------------------------------------------------------------

  /** Shows the spec on the body; the height (camera, name tag) follows once it is built. */
  #wear(spec) {
    this.specSent = 0; // goes out with the next pose
    this.body.loadSpec(spec).then((ok) => {
      if (ok && this.character.asset === CUSTOM) this.character = { asset: CUSTOM, name: 'My character', height: this.body.height };
    });
  }

  /**
   * Your own character: a character.js spec (null: the stored one, or a random plausible
   * person the first time). Kept in localStorage and sent to the other players with the pose.
   */
  setCustom(spec = null, { quiet = false, save = true } = {}) {
    this.spec = spec ?? this.spec ?? readSpec();
    if (!this.spec) return false;
    this.character = { asset: CUSTOM, name: 'My character', height: this.body.asset === CUSTOM ? this.body.height : 1.75 };
    if (save) {
      localStorage.setItem('world.character', CUSTOM);
      localStorage.setItem('world.characterSpec', JSON.stringify(this.spec));
    }
    this.#wear(this.spec);
    if (this._mode === 'fly') this.setMode('third', { quiet: true });
    this.#renderUi();
    if (!quiet) this.notify('You are now your own character.');
    return true;
  }

  /** The spec of your own character while you wear it (for the credits), else null. */
  customSpec() {
    return this.walking && this.character.asset === CUSTOM ? this.spec : null;
  }

  setCharacter(asset, { quiet = false } = {}) {
    if (asset === CUSTOM) return void this.#openEditor(true);
    const info = characterInfo(asset);
    if (!info) return;
    this.character = info;
    localStorage.setItem('world.character', asset);
    this.body.load(info.asset, info.height);
    if (this._mode === 'fly') this.setMode('third', { quiet: true });
    this.#renderUi();
    if (!quiet) this.notify(`You are now ${info.name}.`);
  }

  stepCharacter(dir) {
    const i = CHARACTERS.findIndex((c) => c.asset === this.character.asset);
    this.setCharacter(CHARACTERS[(i + dir + CHARACTERS.length) % CHARACTERS.length].asset);
  }

  /** Character model in use, for the credits (null in fly mode). */
  asset() {
    return this.walking && this.character.asset !== CUSTOM ? this.character.asset : null;
  }

  // ---- network ---------------------------------------------------------------------------

  /** Pose fields for the 'pose' message (yaw and pitch are added by main.js). */
  pose() {
    const r = (n, k = 100) => Math.round(n * k) / k;
    if (!this.walking) return { p: this.camera.position.toArray().map((n) => r(n)), m: 'fly', c: this.character.asset };
    // Your own character's spec rides along when it changed, and again every 20 s (the server
    // passes it on only when it differs, and gives it to players who join later).
    let cs;
    if (this.character.asset === CUSTOM && this.spec && performance.now() - (this.specSent || -1e9) > 20000) {
      this.specSent = performance.now();
      cs = this.spec;
    }
    return {
      ...(cs ? { cs } : {}),
      p: (this.vehicle ? this.body.head() : this.#head()).toArray().map((n) => r(n)),
      m: this._mode,
      a: this.anim,
      c: this.character.asset,
      h: r(Math.atan2(Math.sin(this.heading), Math.cos(this.heading))),
      f: this.position.toArray().map((n) => r(n)),
      sp: r(this.speed, 10),
      // An emote in progress (a registry clip id) and its start counter.
      ...(this.body.emoting ? { e: this.body.emoting.id, en: this.emoteCount } : {}),
      // A face ("/face happy") and its intensity.
      ...(this.faceName && this.character.asset === CUSTOM ? { fx: this.faceName, fi: this.faceI } : {}),
      // A held pose (posing.js), or the pose editor's work in progress: at most 4 changes a second.
      ...this.#poseOut(),
      // In a vehicle: its id and the seat, so the others see the avatar sitting in it.
      ...(this.vehicle ? { v: this.vehicle.id, vs: this.vehicle.seatIndex } : {}),
    };
  }

  /** The pose field of the pose message ({} or { po }), changing at most every 250 ms. */
  #poseOut() {
    const shown = this.body.posePreview !== undefined ? this.body.posePreview : this.body.pose;
    const now = performance.now();
    if (shown !== this.poseShown && now - (this.poseSentAt ?? -1e9) > 250) {
      this.poseShown = shown;
      this.poseSentAt = now;
      this.poseSent = shown ? tidyPose(shown) : null;
    }
    return this.poseSent ? { po: this.poseSent } : {};
  }

  /**
   * Holds a pose on your own character (posing.js; null lets go): "Pose" in the My character
   * panel. A whole-body pose lasts until you move; an upper-body one stays while you walk.
   */
  holdPose(pose) {
    if (pose && (this.vehicle || this.seat)) return void this.notify('Stand up first, then pose.');
    if (pose && this._mode === 'fly') this.setMode('third', { quiet: true });
    if (pose) this.body.stopEmote();
    this.body.setPose(pose);
    if (pose) this.notify(pose.mask === 'upper' ? 'Holding the pose over your walk and idle. "Let go" in the Pose section ends it.' : 'Holding the pose until you move.');
  }

  // ---- voice and typed commands ----------------------------------------------------------

  /** Handles "first person", "fly mode", "change my character"... Returns true if handled. */
  route(text) {
    // "/face happy", "/face sad 50%", "/face surprised 0.6", "/face" (back to normal).
    const fc = String(text).match(/^\s*\/face(?:\s+([a-z][a-z0-9_-]*))?(?:\s+(\d+(?:\.\d+)?)\s*(%)?)?\s*$/i);
    if (fc) {
      const n = fc[2] === undefined ? 1 : fc[3] || +fc[2] > 1.25 ? +fc[2] / 100 : +fc[2];
      this.face(fc[1] ?? '', Math.max(0, Math.min(1.25, n)));
      return true;
    }
    const t = ` ${text.toLowerCase().replace(/^\s*\//, '').replace(/[^\p{L}\p{N}' -]+/gu, ' ')} `.replace(/\s+/g, ' ').trim();
    if (!t || t.split(' ').length > 9) return false;
    // "/emote wave", "emote sit on the ground"; "do the wave", "do a dance" for the names known here.
    const em = t.match(/^emote(?: (.+))?$/);
    if (em) return void this.emote(em[1] ?? '') ?? true;
    const act = t.match(/^(?:please )?(?:do|perform)(?: me)? (?:a |an |the |some )?(.+?)(?: please)?$/);
    if (act && this.emoteNames[act[1]]) return void this.emote(this.emoteNames[act[1]]) ?? true;
    if (this.body.emoting && /^stop( the| that)?( emote| dancing| dance| animation| waving| it)?$/.test(t)) return this.body.stopEmote(), true;
    const open = !this.panel.classList.contains('hidden');
    if (open) {
      if (/^(next|another|other|swap|different)( one| character)?$/.test(t)) return this.stepCharacter(1), true;
      if (/^(previous|back|go back|last one|the one before)$/.test(t)) return this.stepCharacter(-1), true;
      if (/^(done|close|ok(ay)?|keep( it| this| this one)?|this one|that one|perfect|good|nice|great|i like (it|this|this one))$/.test(t)) return this.#openChooser(false), true;
    }
    if (/^(a )?(next|new|another|different|other|random) (character|avatar)$/.test(t)) return t.includes('random') ? this.setCharacter(CHARACTERS[Math.floor(Math.random() * CHARACTERS.length)].asset) : this.stepCharacter(1), true;
    if (/^(?:(?:please|can you|could you|can i|let me|i want to|i'd like to)\s+)?(?:customi[sz]e|edit|design|make|create|build)\s+(?:my\s+|my own\s+)(?:character|avatar|look|body|outfit)(?:\s+please)?$/.test(t)) return this.#openEditor(true), true;
    // Short commands only, so "add a new character walking in the park" still goes to the assistant.
    if (/^(?:(?:please|can you|could you|can i|let me|i want to|i'd like to)\s+)?(?:change|switch|swap|pick|choose|select|customi[sz]e|edit)\s+(?:my\s+|the\s+|a\s+)?(?:character|avatar)s?(?:\s+please)?$/.test(t) || /^(my )?(characters?|avatars?)$/.test(t)) {
      this.#openChooser(true);
      return true;
    }
    // "be Mia", "play as the business man", "switch to Nathan"
    const who = t.match(/^(?:(?:can i|could i|let me|i want to|i wanna|i'd like to|make me|i'll|now)\s+)?(?:be|play as|become|switch to|change to|turn into|character)\s+(?:the\s+|a\s+)?(.+)$/);
    if (who) {
      const c = CHARACTERS.find((x) => x.name.toLowerCase() === who[1] || x.name.toLowerCase().split(' ')[0] === who[1]);
      if (c) return this.setCharacter(c.asset), true;
    }
    if (/^(toggle|switch|change|swap|other) (the )?(view|camera|perspective)$/.test(t)) {
      this.setMode(this._mode === 'first' ? 'third' : 'first');
      return true;
    }
    const core = t.replace(LEAD, '').replace(TRAIL, '');
    for (const [mode, re] of COMMANDS) {
      if (!re.test(core)) continue;
      this.setMode(mode === 'walk' ? this.lastWalk : mode);
      return true;
    }
    return false;
  }

  // ---- per frame -------------------------------------------------------------------------

  update(dt) {
    const c = this.controls;
    if (!this.walking) {
      if (this.body.pose) this.body.setPose(null); // flying off ends a held pose
      c.update(dt); // the fly camera (also while the world is still loading)
      c.jumpQueued = false;
      this.position.copy(this.camera.position).y -= this.#eyeHeight();
      return;
    }
    if (this.vehicle) {
      // Keys go to the vehicle; body and camera follow it after physics (vehicleFrame).
      if (this.body.pose) this.body.setPose(null);
      this.vehicle.control(dt, c);
      c.jumpQueued = false;
      this.speed = 0;
      this.anim = 'sit';
      this.body.play('sit');
      this.body.update(dt);
      return;
    }
    const keys = c.keys;
    const moveKey = ['KeyW', 'KeyA', 'KeyS', 'KeyD'].some((k) => keys.has(k));
    if (this.seat && c.enabled && (moveKey || c.jumpQueued)) {
      this.stand();
      c.jumpQueued = false; // the Space that stands you up does not also jump
    }

    if (!this.seat) this.#walk(dt);
    else {
      this.speed = 0;
      this.anim = 'sit';
    }
    // A whole-body pose is held until you move (an upper-body one rides along on the walk).
    if (this.body.pose && (this.anim === 'sit' || (this.body.pose.mask !== 'upper' && (this.anim !== 'idle' || this.speed > 0.3)))) this.body.setPose(null);
    const body = this.body;
    body.root.position.copy(this.position);
    body.root.rotation.y = this.heading;
    body.play(this.anim, this.speed);
    body.update(dt);

    // Eye height, smoothed over curbs and steps (not while falling or jumping).
    const eye = this.seat ? body.head().y + 0.06 : this.position.y + this.#eyeHeight();
    this.eyeY = Math.abs(eye - this.eyeY) > 1.5 || !this.grounded ? eye : this.eyeY + (eye - this.eyeY) * (1 - Math.exp(-dt * 18));
    if (this._mode === 'first') {
      const h = this.seat ? body.head() : this.position;
      this.camera.position.set(h.x, this.eyeY, h.z);
      body.root.updateMatrixWorld(true);
      body.updateSkeletons();
    } else this.#thirdPersonCamera(dt);
    this.camera.rotation.set(c.pitch, c.yaw, 0);
    this.#blendCamera(dt);
  }

  #walk(dt) {
    const c = this.controls;
    const k = c.keys;
    const yaw = c.yaw;
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const want = new THREE.Vector3();
    if (c.enabled && !c.gliding) {
      if (k.has('KeyW')) want.add(fwd);
      if (k.has('KeyS')) want.sub(fwd);
      if (k.has('KeyD')) want.add(right);
      if (k.has('KeyA')) want.sub(right);
    }
    const run = k.has('ShiftLeft') || k.has('ShiftRight');
    // Abilities the world gives its players: speed, jump height, double jump, gravity, flying.
    const ab = resolveAbilities({ ...(this.env?.env?.player_abilities ?? {}), ...(this.ownAbilities ?? {}) });
    const g = GRAVITY * ab.gravity;
    const space = c.enabled && !c.gliding && k.has('Space');
    if (ab.fly !== 'free') this.flying = false;
    if (want.lengthSq()) want.normalize().multiplyScalar((run ? RUN : WALK) * ab.speed * (this.flying ? 2 : 1));
    const a = 1 - Math.exp(-dt * (this.grounded ? 12 : this.flying || ab.fly !== 'off' ? 6 : 2.5)); // little control in the air
    this.vel.x += (want.x - this.vel.x) * a;
    this.vel.z += (want.z - this.vel.z) * a;
    if (this.grounded) {
      this.jumpsLeft = ab.jumps - 1; // jumps in the air after the first
      this.airSpace = 0;
    }
    if (c.jumpQueued && !this.flying && (this.grounded || this.jumpsLeft > 0)) {
      if (!this.grounded) this.jumpsLeft--;
      this.vy = ab.jump ? Math.sqrt(2 * g * ab.jump) : JUMP;
      this.grounded = false;
    } else if (c.jumpQueued && ab.fly === 'free' && !this.grounded) this.flying = true; // Space again in the air
    c.jumpQueued = false;
    if (!this.grounded && space) this.airSpace = (this.airSpace ?? 0) + dt;
    if (ab.fly === 'free' && !this.flying && this.airSpace > 0.35) this.flying = true; // or Space held
    if (this.flying) {
      const up = ((space ? 1 : 0) - (c.enabled && k.has('KeyC') ? 1 : 0)) * 8 * Math.max(1, ab.speed);
      this.vy += THREE.MathUtils.clamp(up - this.vy, -40 * dt, 40 * dt);
    } else {
      if (ab.fly === 'jetpack' && space && !this.grounded) this.vy = Math.min(Math.max(this.vy, -6) + (g + 24) * dt, 9);
      this.vy = Math.max(-50, this.vy - g * dt);
    }

    const p = this.position;
    const before = p.clone();
    const wasGrounded = this.grounded;
    const move = new THREE.Vector3((this.vel.x + this.air.x) * dt, this.vy * dt, (this.vel.z + this.air.z) * dt);
    const physics = hooks.physics;
    if (physics?.ready) {
      const r = physics.moveCharacter(p.clone(), move, dt);
      if (r?.position) p.copy(r.position);
      this.grounded = !!r?.grounded;
    } else {
      // No physics yet: building footprints block the way (slide along them), keeping the
      // body's radius off the wall. Someone already inside one can walk out.
      const nx = p.x + move.x, nz = p.z + move.z;
      const R = 0.3;
      const ex = Math.sign(move.x) * R, ez = Math.sign(move.z) * R;
      const blocked = (x, z, ox, oz) => this.#solid(x + ox, p.y, z + oz) && !this.#solid(p.x, p.y, p.z);
      if (!blocked(nx, nz, ex, ez)) p.set(nx, p.y, nz);
      else if (!blocked(nx, p.z, ex, 0)) p.x = nx;
      else if (!blocked(p.x, nz, 0, ez)) p.z = nz;
      p.y += move.y;
      this.grounded = false;
    }
    // Never below the walkable surface (roofs count once you are up there).
    const floor = this.#floor(p.x, p.y, p.z);
    // Without physics, walking down slopes and curbs sticks to the ground instead of hopping.
    const stick = physics?.ready ? 0 : wasGrounded ? 0.35 : 0.02;
    // With physics, its collision ground (the drawn terrain mesh) can sit a few cm off the exact
    // height function: only catch real fall-throughs, so the two don't fight (no jitter).
    const slack = physics?.ready ? 0.3 : 0;
    if (p.y <= floor + stick && this.vy <= 0) {
      if (p.y < floor - slack || !physics?.ready) p.y = floor;
      this.grounded = true;
    }
    if (this.grounded && this.vy < 0) this.vy = 0;
    if (this.flying && this.grounded && this.vy <= 0) this.flying = false; // landed
    // A launch carries through the air and is gone soon after landing.
    if (this.air.lengthSq() > 1e-4) this.air.multiplyScalar(Math.exp(-dt * (this.grounded ? 8 : 0.25)));
    else this.air.set(0, 0, 0);

    // Animation from the real ground speed (walking into a wall is standing still).
    const moved = Math.hypot(p.x - before.x, p.z - before.z) / Math.max(dt, 1e-4);
    this.speed += (Math.min(moved, RUN * 1.5 * Math.max(1, ab.speed) * (this.flying ? 2 : 1)) - this.speed) * (1 - Math.exp(-dt * 10));
    if (this.grounded) this.anim = this.speed < 0.3 ? 'idle' : this.speed < (WALK + RUN) / 2 ? 'walk' : 'run';

    // Facing: first person faces the view; third person turns toward where it walks.
    if (this._mode === 'first') this.heading = yaw + Math.PI;
    else if (Math.hypot(this.vel.x, this.vel.z) > 0.3) {
      const target = Math.atan2(this.vel.x, this.vel.z);
      let d = target - this.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.heading += d * (1 - Math.exp(-dt * 10));
    }
  }

  #thirdPersonCamera(dt) {
    const c = this.controls;
    const head = this.seat ? this.body.head().setY(this.eyeY) : this.#head();
    const look = this.forward();
    const right = new THREE.Vector3(Math.cos(c.yaw), 0, -Math.sin(c.yaw));
    const dist = c.zoom;
    const want = head.clone().addScaledVector(right, SHOULDER * Math.min(1, dist / 3)).addScaledVector(look, -dist).add(new THREE.Vector3(0, 0.2, 0));
    const dir = want.clone().sub(head);
    const len = dir.length();
    dir.divideScalar(len);
    const free = this.#clearance(head, dir, len);
    // Pull in at once when something is in the way, ease back out when it is gone.
    this.boom = free < this.boom ? free : this.boom + (free - this.boom) * (1 - Math.exp(-dt * 4));
    this.camera.position.copy(head).addScaledVector(dir, this.boom);
    const g = this.entities.ground(this.camera.position.x, this.camera.position.z) + 0.25;
    if (this.camera.position.y < g) this.camera.position.y = g;
    (this.boomCamera ??= new THREE.Vector3()).copy(this.camera.position);
  }

  /** How far the camera can go from `origin` along `dir` (up to len) before it would enter something. */
  #clearance(origin, dir, len) {
    const MARGIN = 0.35;
    let d = len;
    const physics = hooks.physics;
    if (physics?.ready) {
      // (solid: things with collision off are walked through, so the camera goes through them too)
      let hit = physics.raycast(origin, dir, len, { solid: true });
      // A hit right at the head is the character's own capsule: look again from just outside it.
      if (hit && hit.distance < 0.5) {
        const hit2 = physics.raycast(origin.clone().addScaledVector(dir, 0.5), dir, Math.max(0.01, len - 0.5), { solid: true });
        hit = hit2 ? { ...hit2, distance: hit2.distance + 0.5 } : null;
      }
      if (hit) d = Math.min(d, hit.distance - MARGIN);
    }
    // Building footprints and the ground (also what the physics world may not have).
    const q = new THREE.Vector3();
    for (let s = 0.25; s < d + MARGIN; s += 0.25) {
      q.copy(origin).addScaledVector(dir, s);
      if (this.#solid(q.x, q.y, q.z) || q.y < this.entities.ground(q.x, q.z) + 0.15) {
        d = Math.min(d, s - MARGIN);
        break;
      }
    }
    return Math.max(0.15, d);
  }

  /** Eases the camera from where it was when the mode changed. */
  #blendCamera(dt) {
    const b = this.blend;
    if (!b) return;
    const seconds = THREE.MathUtils.clamp(b.from.distanceTo(this.camera.position) / 60, 0.35, 1.2);
    b.t += dt / seconds;
    if (b.t >= 1) return (this.blend = null);
    const k = b.t * b.t * (3 - 2 * b.t);
    this.camera.position.lerpVectors(b.from, this.camera.position, k);
  }

  // ---- helpers ---------------------------------------------------------------------------

  #eyeHeight() {
    return (this.character?.height ?? 1.78) * 0.925;
  }

  #head() {
    return new THREE.Vector3(this.position.x, this.spawned && this.walking ? this.eyeY : this.position.y + this.#eyeHeight(), this.position.z);
  }

  /** Inside a building (only its footprint is known without physics). */
  #solid(x, y, z) {
    const f = zoneAt(this.entities.zoneCtx(), x, z);
    return f.zone === 'building' && y < f.roof_y - 0.3;
  }

  /** The surface under the feet: the ground, or a roof once you stand on it. */
  #floor(x, y, z) {
    const f = zoneAt(this.entities.zoneCtx(), x, z);
    if (f.zone === 'building' && y >= f.roof_y - 0.3) return f.roof_y;
    return this.entities.ground(x, z);
  }

  /** Puts the feet on open ground at (x, z), or the nearest open ground (not inside a building). */
  #land(x, z) {
    const ctx = this.entities.zoneCtx();
    let spot = null;
    if (zoneAt(ctx, x, z).zone !== 'building') spot = [x, z];
    for (let r = 2; !spot && r <= 60; r += 2) {
      for (let i = 0; i < 24 && !spot; i++) {
        const a = (i / 24) * Math.PI * 2;
        const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
        if (zoneAt(ctx, px, pz).zone !== 'building') spot = [px, pz];
      }
    }
    spot ??= [x, z];
    this.position.set(spot[0], this.#floor(spot[0], -Infinity, spot[1]), spot[1]);
    if (zoneAt(ctx, spot[0], spot[1]).zone === 'building') this.position.y = zoneAt(ctx, spot[0], spot[1]).roof_y; // no open ground anywhere near
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.speed = 0;
    this.grounded = true;
    this.flying = false;
    this.heading = this.controls.yaw + Math.PI;
    this.eyeY = this.position.y + this.#eyeHeight();
    this.anim = 'idle';
  }

  #showBody() {
    const walking = this.walking;
    this.body.root.visible = walking;
    this.body.setLayer(walking && this._mode === 'first' ? 1 : 0);
  }

  #key(e) {
    if (e.code === 'KeyG') this.setMode(this._mode === 'fly' ? this.lastWalk : 'fly');
    else if (e.code === 'KeyP') this.setMode(this._mode === 'fly' ? this.lastWalk : this._mode === 'first' ? 'third' : 'first');
    else if (e.code === 'KeyR' && this.vehicle) this.vehicle.reset(); // back on its wheels (a craft: level and stopped)
  }

  /** Wheel while walking: third person zooms; all the way in is first person, out of first is third. */
  #wheel(e) {
    const c = this.controls;
    if (this._mode === 'first') {
      if (e.deltaY > 0) {
        c.zoom = 2.2;
        this.setMode('third', { quiet: true });
      }
      return;
    }
    if (e.deltaY < 0 && c.zoom <= MIN_ZOOM + 1e-3) return this.setMode('first', { quiet: true });
    c.zoom = THREE.MathUtils.clamp(c.zoom * (e.deltaY > 0 ? 1.12 : 0.89), MIN_ZOOM, MAX_ZOOM);
  }

  // ---- top-bar buttons and the character chooser ----------------------------------------

  #buildUi() {
    const style = document.createElement('style');
    style.textContent = `
      #viewmode { display: inline-flex; }
      #viewmode button { border-radius: 0; margin-left: -1px; }
      #viewmode button:first-child { border-radius: 8px 0 0 8px; margin-left: 0; }
      #viewmode button:last-child { border-radius: 0 8px 8px 0; }
      #viewmode button.on, #character-panel .c-item.on { background: rgba(127, 239, 255, 0.3); border-color: #7fefff; }
      #character-panel { position: fixed; top: 52px; left: 12px; width: min(360px, 92vw); max-height: 70vh; overflow-y: auto; background: rgba(8, 12, 28, 0.92); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 12px; padding: 6px 12px 12px; font-size: 13px; z-index: 5; }
      #character-panel h2 { font-size: 15px; margin: 6px 0 8px; display: flex; justify-content: space-between; align-items: center; }
      #character-panel .c-list { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
      #character-panel .c-item { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px; }
      #character-panel .c-item img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 6px; background: rgba(255, 255, 255, 0.05); }
      #character-panel p { margin: 8px 0 0; color: #8f9bc4; }
      #character-panel .c-custom { width: 100%; margin-bottom: 8px; padding: 8px; }
      #my-character { position: fixed; top: 52px; left: 12px; width: min(380px, 92vw); max-height: calc(100vh - 110px); overflow-y: auto; background: rgba(8, 12, 28, 0.92); border: 1px solid rgba(79, 216, 255, 0.45); border-radius: 12px; padding: 6px 14px 14px; font-size: 13px; z-index: 6; }
      #my-character h2 { font-size: 15px; margin: 6px 0 8px; display: flex; justify-content: space-between; align-items: center; }
    `;
    document.head.append(style);
    const group = document.createElement('span');
    group.id = 'viewmode';
    group.title = 'How you are in the world. G: fly / walk · P: first / third person · or say "first person", "third person", "fly mode".';
    this.modeButtons = {};
    for (const m of MODES) {
      const b = document.createElement('button');
      b.textContent = LABEL[m];
      b.dataset.mode = m;
      b.addEventListener('click', () => {
        b.blur();
        this.setMode(m);
      });
      group.append(b);
      this.modeButtons[m] = b;
    }
    const chooser = document.createElement('button');
    chooser.id = 'character';
    chooser.title = 'Pick your character (or say "change my character")';
    chooser.addEventListener('click', () => {
      chooser.blur();
      this.#openChooser(this.panel.classList.contains('hidden'));
    });
    this.chooserButton = chooser;
    const anchor = document.getElementById('session');
    anchor ? anchor.after(group, chooser) : document.getElementById('topbar')?.append(group, chooser);

    const panel = document.createElement('div');
    panel.id = 'character-panel';
    panel.className = 'hidden';
    const h = document.createElement('h2');
    h.textContent = 'Your character';
    const close = document.createElement('button');
    close.textContent = '✕';
    close.addEventListener('click', () => this.#openChooser(false));
    h.append(close);
    const list = document.createElement('div');
    list.className = 'c-list';
    this.items = new Map();
    for (const c of CHARACTERS) {
      const b = document.createElement('button');
      b.className = 'c-item';
      const img = document.createElement('img');
      img.alt = '';
      const label = document.createElement('span');
      label.textContent = c.name;
      b.append(img, label);
      b.addEventListener('click', () => {
        b.blur(); // or Space (jump) would click it again
        this.setCharacter(c.asset);
      });
      list.append(b);
      this.items.set(c.asset, { button: b, img });
    }
    const hint = document.createElement('p');
    hint.textContent = 'Or say "next", "previous", "be Mia", "customize my character", and "done".';
    const custom = document.createElement('button');
    custom.className = 'c-item c-custom';
    custom.textContent = 'Customize my character…';
    custom.title = 'Make your own: body, face, skin, hair and clothes';
    custom.addEventListener('click', () => {
      custom.blur();
      this.#openEditor(true);
    });
    this.customButton = custom;
    panel.append(h, custom, list, hint);
    document.body.append(panel);
    this.panel = panel;
  }

  /**
   * The editor for your own character (the same one character objects get in focus mode):
   * changes show on you at once, are kept in localStorage and go to the other players.
   */
  async #openEditor(open) {
    if (!open) {
      if (hooks.poser?.busy && hooks.poser.target?.id === 'me') hooks.poser.stop(); // (a pose not applied is dropped)
      return void this.editor?.classList.add('hidden');
    }
    this.#openChooser(false);
    document.exitPointerLock?.();
    const data = await characterData().catch(() => null);
    if (!data) return void this.notify('The character data is not built on this server yet (npm run build:characters).');
    this.spec ??= readSpec() ?? randomCharacter(data, { base: Math.random() < 0.5 ? 'jane' : 'john' });
    this.setCustom(this.spec, { quiet: true });
    if (this._mode !== 'third') this.setMode('third', { quiet: true }); // see yourself
    if (!this.editor) {
      const panel = document.createElement('div');
      panel.id = 'my-character';
      const h = document.createElement('h2');
      h.textContent = 'My character';
      const close = document.createElement('button');
      close.textContent = 'Done';
      close.addEventListener('click', () => this.#openEditor(false));
      h.append(close);
      const host = document.createElement('div');
      panel.append(h, this.#emotePicker(), this.#posePicker(), host);
      // Typing and clicking in the panel is not walking or looking around.
      for (const ev of ['keydown', 'keyup', 'wheel', 'pointerdown', 'mousedown']) panel.addEventListener(ev, (e) => e.stopPropagation());
      document.body.append(panel);
      this.editor = panel;
      this.editorUi = characterEditor(host, {
        data,
        getSpec: () => structuredClone(this.spec ?? {}),
        apply: (spec) => {
          this.spec = spec;
          this.character = { ...this.character, asset: CUSTOM };
          localStorage.setItem('world.character', CUSTOM);
          clearTimeout(this.saveTimer);
          this.saveTimer = setTimeout(() => localStorage.setItem('world.characterSpec', JSON.stringify(this.spec)), 300);
          this.#wear(spec);
        },
        instance: () => this.body.parametric,
        notify: this.notify,
        scroller: panel,
        state: {},
      });
    }
    this.editor.classList.remove('hidden');
    this.editorUi.render();
    this.drawPose?.();
  }

  /**
   * "Pose" in the My character panel: focus mode's pose editor (pose-editor.js) on your own
   * body: handles, sliders, presets, copy / paste. Apply holds the pose (holdPose); the others
   * see it, as they see emotes (it rides in the pose message, po).
   */
  #posePicker() {
    const box = Object.assign(document.createElement('div'), { className: 'f-section' });
    const host = document.createElement('div');
    box.append(Object.assign(document.createElement('div'), { className: 'f-label', textContent: 'Pose' }), host);
    const target = {
      id: 'me',
      name: 'yourself',
      base: () => this.body.pose,
      inst: () => this.body.poseInst(),
      preview: (p) => (this.body.posePreview = p),
      apply: (p) => this.holdPose(p),
    };
    this.drawPose = () => host.replaceChildren(hooks.poser ? hooks.poser.panel(target) : Object.assign(document.createElement('div'), { className: 'f-note f-sub', textContent: 'Posing is not ready yet.' }));
    this.drawPose();
    return box;
  }

  /**
   * "Dance / emote" in the My character panel: the registry's quick picks (server/anims.js
   * animPicks: wave, sit and the dances) played as emotes (this.emote, the same as "/emote"),
   * so the other players see them. Moving or Stop ends one.
   */
  #emotePicker() {
    const box = document.createElement('div');
    box.className = 'f-section';
    const label = Object.assign(document.createElement('div'), { className: 'f-label', textContent: 'Dance / emote' });
    const chips = Object.assign(document.createElement('div'), { className: 'f-chips' });
    const chip = (text, title, fn) => {
      const b = Object.assign(document.createElement('button'), { textContent: text, title });
      b.addEventListener('click', () => (b.blur(), fn()));
      return b;
    };
    box.append(label, chips);
    fetch('/api/anims/picks')
      .then((r) => (r.ok ? r.json() : []))
      .then((list) => {
        const picks = list.filter((p) => p.group === 'dance' || p.label === 'wave' || p.label === 'sit');
        chips.replaceChildren(
          ...picks.map((p) => chip(p.label.charAt(0).toUpperCase() + p.label.slice(1), `${p.name} · ${p.seconds} s${p.loop ? ' · loops until you move' : ''}`, () => this.emote(p.id))),
          chip('■ Stop', 'Back to standing', () => this.body.stopEmote()),
        );
      })
      .catch(() => {});
    return box;
  }

  #openChooser(open) {
    this.panel.classList.toggle('hidden', !open);
    if (open) this.editor?.classList.add('hidden');
    if (!open) return;
    document.exitPointerLock?.();
    if (this._mode === 'fly') this.setMode('third', { quiet: true });
    // Thumbnails from the server's curated list (only once, and only if it answers).
    this.thumbs ??= fetch('/api/alternatives?kind=walker')
      .then((r) => (r.ok ? r.json() : []))
      .then((list) => {
        for (const x of list) if (x.thumb && this.items.has(x.asset)) this.items.get(x.asset).img.src = x.thumb;
      })
      .catch(() => {});
    this.#renderUi();
  }

  #renderUi() {
    if (!this.modeButtons) return;
    for (const [m, b] of Object.entries(this.modeButtons)) b.classList.toggle('on', m === this._mode);
    this.chooserButton.textContent = `Character: ${this.character.name}`;
    for (const [asset, { button }] of this.items) button.classList.toggle('on', asset === this.character.asset);
    this.customButton?.classList.toggle('on', this.character.asset === CUSTOM);
  }
}

/** The character spec kept in localStorage ("Customize my character"), or null. */
function readSpec() {
  try {
    const s = JSON.parse(localStorage.getItem('world.characterSpec') ?? 'null');
    return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch {
    return null;
  }
}

// Voice / typed mode commands: optional lead-in words, then the mode, then optional "please".
const LEAD = /^(?:(?:ok(?:ay)?|hey|please|so|now|alright|all right|can you|could you|would you|can i|could i|let me|let's|lets|i want to|i wanna|i'd like to|i would like to|go(?: back)?(?: to| into| in)?|switch(?: me)?(?: back)?(?: to| into)?|change(?: back)?(?: to| into)?|put me(?: back)? in(?:to)?|take me(?: back)? to|set(?: it)?(?: to)?|turn on|enable|use|enter|start|back to|the)\s+)+/;
const TRAIL = /(?:\s+(?:please|now|again|instead|thanks|thank you))+$/;
const VIEW = '(?:\\s+(?:mode|view|camera|cam|perspective))?';
const shortAngle = (from, to) => ((((to - from + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
const COMMANDS = [
  ['first', new RegExp(`^(?:(?:first|1st)[ -]?person|fps)${VIEW}$`)],
  ['third', new RegExp(`^(?:(?:third|3rd)[ -]?person|over the shoulder)${VIEW}$`)],
  ['fly', new RegExp(`^(?:fly(?:ing)?|free ?fly(?:ing)?|free ?cam(?:era)?|spectator|noclip)${VIEW}$|^(?:build(?:er|ing)?|creat(?:or|ive)) mode$|^fly around$`)],
  ['walk', new RegExp(`^(?:walk(?:ing)?|on foot)${VIEW}$|^walk around$`)],
];
