// City traffic as drawn: the cars of the simulation (traffic-sim.js) as instanced meshes with
// spinning wheels, and the traffic lights, stop signs and stop lines at the intersections.
// city.js creates one Traffic per city and offers it to focus mode and driving as `movers`.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { loadModelParts, mergeParts } from './assets.js';
import { findWheels } from './wheels.js';
import { CURB_H } from './city-layout.js';
import { hooks } from './interact-api.js';
import { CROSSWALK_LEN } from './street-signals.js';
import { TrafficSim, DT, EPOCH_STEPS } from './traffic-sim.js';
import { signalPole, pedIconTexture, pedIconGeometry, nameBladeMesh, crossStreetName } from './street-kit.js';
import { CarLights, lampLayout, lensFromParts } from './car-lights.js';
import { CarShadows } from './car-shadow.js';

// Car models whose nose points to -Z once loaded (the others face +Z): street-cars.js (shared with
// city-props.js, which parks cars facing their lane's traffic).
import { NOSE_BACK } from './street-cars.js';
export { NOSE_BACK };

const IDENTITY = new THREE.Matrix4();
const TURN = new THREE.Matrix4().makeRotationY(Math.PI); // a nose-back model's frame -> its nose frame
const BRAKE_HOLD = 0.5; // s the brake lights stay on after the simulation stops braking (no flicker)

/**
 * A car model as drawn by traffic, built once per model: { statics, axles }. statics: the body,
 * merged by material (mergeParts). axles: [{ center, radius, parts }], the wheel pieces that turn
 * together (same axle height, position along the car and radius: both wheels of an axle), merged
 * by material, so all of them spin with one matrix around the car-space x axis through center.
 */
const carCache = new WeakMap();
function carPieces(parts, size) {
  let c = carCache.get(parts);
  if (c) return c;
  const { wheels, drop, rest } = findWheels(parts, size);
  const statics = mergeParts([
    ...parts.filter((_, i) => !drop.has(i)),
    ...rest.map((r) => ({ ...parts[r.partIndex], geometry: r.geometry, matrix: r.matrix })),
  ]);
  const axles = [];
  const near = (a, b) => Math.abs(a - b) < 0.003;
  for (const w of wheels) {
    let a = axles.find((x) => near(x.center.y, w.center.y) && near(x.center.z, w.center.z) && near(x.radius, w.radius));
    if (!a) axles.push((a = { center: w.center.clone(), radius: w.radius, pieces: [] }));
    a.pieces.push({ geometry: w.geometry, material: parts[w.partIndex].material, matrix: w.matrix, name: w.name });
  }
  for (const a of axles) a.parts = mergeParts(a.pieces);
  c = { statics, axles };
  carCache.set(parts, c);
  return c;
}

/**
 * Cars driving through the city: they follow the lanes, go straight or turn at the intersections,
 * keep their distance, and stop for red lights, stop signs, crossing pedestrians, players and
 * player-driven cars (traffic-sim.js). Everyone runs the same fixed-step simulation from the
 * shared clock, so players see the same cars in (nearly) the same places.
 */
export class Traffic {
  static RANGE = 300;
  static MAX = 60; // drawn at once

  /**
   * opts: { speed, phase (the traffic clock: traffic_speed, traffic_phase), density
   * (traffic_density), lights (traffic_lights), allowed(model) -> boolean }.
   */
  constructor(L, y, models, overrides, parent, seed, opts = {}) {
    this.L = L;
    this.y = y;
    this.parent = parent;
    this.seed = seed;
    this.disposed = false;
    this.sim = null;
    this.lights = null;
    this.groups = new Map(); // model key -> { model, back, meshes, size, capacity, near }
    this._o = new THREE.Object3D();
    this._m = new THREE.Matrix4();
    this._spin = new THREE.Matrix4();
    this.timer = 0;
    this.lightTimer = 0;
    this.fade = 0; // cars grow in from nothing (first frames, after a catch-up, at a new epoch)
    this.tau = 0;
    this.alpha = 1;
    // Head, tail and brake lights, and the soft contact shadow under each car (car-lights.js, car-shadow.js).
    this.carLights = new CarLights(parent, Traffic.MAX);
    this.carShadows = new CarShadows(parent, Traffic.MAX);
    this._nose = new THREE.Matrix4();
    this._lamp = { head: 0, brake: 0, fade: 1 };
    this.refresh(models, overrides, opts);
  }

  /**
   * The city's car models, the single cars changed in focus mode (prop_overrides["traffic:<index>"]:
   * asset, height, hidden), the traffic clock and the density and lights settings. Applied in
   * place: models still in use keep their meshes, and the cars drive on (a new density or
   * switching the lights starts the simulation over).
   */
  refresh(models, overrides, { speed = 1, phase = 0, density = 1, lights = true, allowed = () => true } = {}) {
    // Traffic clock = speed × shared clock + phase (0 speed: everyone stands still).
    this.mult = speed;
    this.phase = phase;
    if (!this.sim || this.density !== density || this.lightsOn !== lights) {
      this.density = density;
      this.lightsOn = lights;
      this.sim = new TrafficSim(this.L, { seed: this.seed, density, lights, speed, phase });
      this.lights?.dispose();
      this.lights = new StreetControls(this.sim, this.y, this.parent);
      this.fade = 0;
    } else this.sim.setClock(speed, phase);
    const key = (m) => `${m.asset}|${m.height ?? ''}|${m.yaw ?? 0}`;
    const used = new Map(); // model key -> model
    const hidden = new Set();
    this.cars = [];
    for (const c of this.sim.cars) {
      const o = overrides?.[`traffic:${c.idx}`];
      if (o?.hidden) {
        hidden.add(c.idx);
        continue;
      }
      const m = o?.asset && allowed(o) ? o : models[Math.floor(c.pick * models.length)];
      c.key = key(m);
      if (!used.has(c.key)) used.set(c.key, m);
      this.cars.push(c);
    }
    this.sim.setHidden(hidden);
    for (const [k, g] of this.groups) {
      if (used.has(k)) continue;
      this.#drop(g);
      this.groups.delete(k);
    }
    for (const [k, m] of used) if (!this.groups.has(k)) this.groups.set(k, this.#group(m));
    this.timer = 0; // sort the cars into their groups on the next frame
  }

  /** The instanced meshes for one car model (loaded once; empty until then). */
  #group(model) {
    // Room for every car drawn at once: a later refresh may give this model more cars.
    const g = { model, back: NOSE_BACK.has(model.asset), meshes: [], size: null, capacity: Math.min(this.sim.cars.length, Traffic.MAX), near: [], dropped: false };
    loadModelParts(model.asset, null, model.height ?? 1.5, { alignLong: true, maxTexture: 1024, yaw: model.yaw ?? 0 })
      .then(({ parts, size }) => {
        if (this.disposed || g.dropped) return;
        g.size = size;
        // Wheels are drawn as their own pieces so they can spin; the rest is static.
        const { statics, axles } = carPieces(parts, size);
        // Lamps in the nose frame (+Z ahead): the model's lenses where car-paint.js tagged them,
        // else from its box (centered, base at 0).
        g.lamps = lampLayout({ min: { x: -size.x / 2, y: 0, z: -size.z / 2 }, max: { x: size.x / 2, y: size.y, z: size.z / 2 } }, lensFromParts(statics, { back: g.back }));
        const add = (part, wheel = null) => {
          const mesh = new THREE.InstancedMesh(part.geometry, part.material, g.capacity);
          mesh.count = 0;
          mesh.visible = false; // until cars are near
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          mesh.frustumCulled = false;
          mesh.userData.partMatrix = part.matrix && !part.matrix.equals(IDENTITY) ? part.matrix : null;
          mesh.userData.wheel = wheel;
          g.meshes.push(mesh);
          this.parent.add(mesh);
        };
        for (const p of statics) add(p);
        for (const a of axles) for (const p of a.parts) add(p, a);
      })
      .catch((err) => console.warn('[city] traffic model failed to load', model.asset, err));
    return g;
  }

  #drop(g) {
    g.dropped = true;
    for (const m of g.meshes) {
      this.parent.remove(m);
      m.dispose();
    }
    g.meshes = [];
  }

  /** What the cars must not drive into, on this screen: player cars and people on the road. */
  #obstacles() {
    const list = this.sim.obstacles;
    list.length = 0;
    for (const o of hooks.vehicles?.obstacles?.() ?? []) list.push(o);
    const person = (p) => {
      if (Math.abs(p.y - this.y) < 2.5) list.push({ x: p.x, z: p.z, hx: 0, hz: 1, r: 0.45, l: 0.45 });
    };
    const pl = hooks.player;
    if (pl?.position && pl.mode !== 'fly' && !pl.vehicle) person(pl.position);
    hooks.avatars?.eachOnFoot?.((id, feet) => person(feet));
  }

  /** dt: frame time; cam: camera position; now: the shared clock in seconds; night: env.js night (0 day - 1). */
  update(dt, cam, now, night = 0) {
    const sim = this.sim;
    const tau = (this.tau = now * this.mult + this.phase);
    const due = Math.floor(tau / DT);
    if (due !== sim.n) this.#obstacles();
    const behind = sim.advance(tau, now, 5);
    if (!behind && sim.stale) sim.snap();
    // Cars shrink away just before a new epoch places them anew, and while catching up.
    const show = behind > 5 || EPOCH_STEPS - (due % EPOCH_STEPS) < 3 ? 0 : 1;
    this.fade += Math.min(Math.max(show - this.fade, -dt * 3), dt * 3);
    const alpha = (this.alpha = Math.min(1, Math.max(0, tau / DT - sim.n)));

    this.lightTimer -= dt;
    if (this.lightTimer <= 0) {
      this.lightTimer = 0.2;
      this.lights.update(tau);
    }

    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = 0.5;
      for (const g of this.groups.values()) g.near = [];
      const near = [];
      for (const c of this.cars) {
        if (!c.lane && !c.conn) continue;
        const p = sim.pose(c);
        const d2 = (p.x - cam.x) ** 2 + (p.z - cam.z) ** 2;
        if (d2 < Traffic.RANGE ** 2) near.push([d2, c]);
        else c.near = false;
      }
      near.sort((a, b) => a[0] - b[0]);
      near.forEach(([, c], i) => {
        const was = c.near;
        c.near = i < Traffic.MAX;
        if (!c.near) return;
        if (!was) {
          // Newly in view: its blend starts where it is.
          const p = sim.pose(c);
          c.x0 = c.x1 = p.x;
          c.z0 = c.z1 = p.z;
          c.a0 = c.a1 = Math.atan2(p.hx, p.hz);
          c.d0 = c.d1 = c.dist;
        }
        this.groups.get(c.key)?.near.push(c);
      });
    }

    const fade = this.fade, o = this._o;
    const lights = this.carLights, shadows = this.carShadows;
    lights.begin(cam, night);
    shadows.begin(night, cam);
    for (const g of this.groups.values()) {
      if (!g.meshes.length) continue;
      let i = 0;
      if (fade > 0.01) {
        for (const c of g.near) {
          if (i >= g.capacity) break;
          if (!c.near || (!c.lane && !c.conn)) continue;
          // Between the last two simulation steps (the car is drawn one step behind).
          let da = c.a1 - c.a0;
          if (da > Math.PI) da -= 2 * Math.PI;
          else if (da < -Math.PI) da += 2 * Math.PI;
          o.position.set(c.x0 + (c.x1 - c.x0) * alpha, this.y, c.z0 + (c.z1 - c.z0) * alpha);
          o.rotation.set(0, c.a0 + da * alpha + (g.back ? Math.PI : 0), 0);
          // (a car back in traffic after a wreck, traffic-sim.js #respawn: grows in)
          const scale = c.born ? fade * Math.min(1, (sim.n - c.born + alpha) / 6) : fade;
          o.scale.setScalar(scale);
          o.updateMatrix();
          // Brake lights from the simulation (slowing down, standing or creeping in a queue), held a moment.
          c.brakeHold = c.braking || c.v < 0.5 ? BRAKE_HOLD : Math.max(0, (c.brakeHold ?? 0) - dt);
          const want = c.brakeHold > 0 ? 1 : 0;
          c.brakeLit = (c.brakeLit ?? 0) + Math.max(-dt * 6, Math.min(dt * 14, want - (c.brakeLit ?? 0)));
          if (g.lamps) {
            const nose = g.back ? this._nose.multiplyMatrices(o.matrix, TURN) : o.matrix;
            const s = this._lamp;
            s.head = lights.level;
            s.brake = c.brakeLit;
            s.fade = scale;
            lights.add(nose, g.lamps, this.y, s);
            const h = o.rotation.y; // (the patch is the same either way round)
            shadows.add(o.position.x, this.y, o.position.z, Math.sin(h), Math.cos(h), g.size.x * scale, g.size.z * scale, 0, scale);
          }
          // Wheels roll with the distance driven: T(center) R_x(angle) T(-center). Cars modeled
          // nose-back drive toward their own -Z, so they roll the other way.
          const dir = g.back ? -1 : 1;
          const dist = c.d0 + (c.d1 - c.d0) * alpha;
          for (const mesh of g.meshes) {
            const w = mesh.userData.wheel;
            const part = mesh.userData.partMatrix;
            if (!w) {
              mesh.setMatrixAt(i, part ? this._m.multiplyMatrices(o.matrix, part) : o.matrix);
              continue;
            }
            const a = ((dir * dist) / w.radius) % (Math.PI * 2);
            const co = Math.cos(a), si = Math.sin(a), cy = w.center.y, cz = w.center.z;
            const S = this._spin.makeRotationX(a);
            S.elements[13] = cy - (cy * co - cz * si);
            S.elements[14] = cz - (cy * si + cz * co);
            this._m.multiplyMatrices(o.matrix, S);
            if (part) this._m.multiply(part);
            mesh.setMatrixAt(i, this._m);
          }
          i++;
        }
      }
      for (const mesh of g.meshes) {
        mesh.visible = i > 0;
        mesh.count = i;
        if (!i) continue;
        // Upload only the cars drawn, not the whole capacity.
        mesh.instanceMatrix.clearUpdateRanges();
        mesh.instanceMatrix.addUpdateRange(0, i * 16);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
    lights.end();
    shadows.end();
  }

  /** The cars drawn right now, for focus mode. */
  candidates() {
    const out = [];
    if (this.fade < 0.5) return out;
    for (const g of this.groups.values()) {
      if (!g.meshes.length) continue;
      const size = g.size ? g.size.clone() : new THREE.Vector3(1.9, 1.5, 4.5);
      for (const c of g.near.slice(0, g.capacity)) {
        const pos = this.position(c.idx);
        if (pos) out.push({ prop: 'traffic', idx: c.idx, asset: g.model.asset, height: g.model.height ?? 1.5, yaw: g.model.yaw ?? 0, pos, size: new THREE.Vector3(Math.max(size.x, size.z), size.y, Math.max(size.x, size.z)) });
      }
    }
    return out;
  }

  position(idx) {
    const c = this.sim.cars[idx];
    if (!c || c.hidden || (!c.lane && !c.conn)) return null;
    if (c.near) return new THREE.Vector3(c.x0 + (c.x1 - c.x0) * this.alpha, this.y, c.z0 + (c.z1 - c.z0) * this.alpha);
    const p = this.sim.pose(c);
    return new THREE.Vector3(p.x, this.y, p.z);
  }

  /**
   * Where a car is: { pos, heading, speed (m/s), back (model faces backwards), park: { pos,
   * heading } (the curb spot to pull over to), light ('green' | 'yellow' | 'red' ahead) }.
   */
  info(idx) {
    const pos = this.position(idx);
    if (!pos) return null;
    const c = this.sim.cars[idx];
    const p = this.sim.pose(c);
    const heading = Math.atan2(p.hx, p.hz);
    const park = this.sim.parkSpot(c);
    return {
      pos,
      heading,
      speed: c.v * this.mult,
      back: this.groups.get(c.key)?.back ?? false,
      park: { pos: new THREE.Vector3(park.x, this.y, park.z), heading: Math.atan2(park.hx, park.hz) },
      light: c.lane ? this.sim.lightFor(c.lane, this.tau) : 'green',
    };
  }

  dispose() {
    this.disposed = true;
    for (const g of this.groups.values()) this.#drop(g);
    this.lights?.dispose();
    this.carLights.dispose();
    this.carShadows.dispose();
    this.sim.sig.configure({ active: false });
  }
}

const LAMP_ON = [[3.2, 0.12, 0.08], [3.0, 1.7, 0.08], [0.1, 2.6, 0.75]]; // red, yellow, green (bright: they bloom)
const LAMP_OFF = [[0.1, 0.012, 0.01], [0.09, 0.06, 0.008], [0.008, 0.07, 0.03]];
const STATE = { red: 0, yellow: 1, green: 2 };
const PED_HAND = new THREE.Color(2.6, 0.95, 0.18), PED_WALK = new THREE.Color(1.9, 2.1, 2.2), PED_OFF = new THREE.Color(0.035, 0.03, 0.028);

/** A geometry painted one color (vertex colors), so different parts merge into one mesh. */
function painted(geometry, color) {
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  if (g !== geometry) geometry.dispose();
  const c = new THREE.Color(color);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/**
 * What stands at the intersections: a traffic light for every approach of a signalled
 * intersection (street-kit.js signalPole: a tapered pole with a mast arm, a head over the lane and
 * one on the pole, back plates and visors; the lamps switch with the simulation's light phases),
 * the pedestrian signal on the pole (hand / walking person, with the lights), the cross street's
 * name blade under the arm, and a stop sign where a road must stop. A few instanced meshes for the
 * whole city. Local frame of a pole: +Z faces the arriving driver, +X is the driver's right. The
 * stop lines are painted with the other road markings (street-kit.js buildRoadDetails).
 */
class StreetControls {
  constructor(sim, y, parent) {
    this.sim = sim;
    this.parent = parent;
    this.meshes = [];
    this.approaches = []; // lanes with a light, in lamp order
    this.state = null;
    const h = sim.h, off = sim.off;
    const back = h + CROSSWALK_LEN + 1.0; // from the intersection's middle to the pole
    const walkY = y - 0.03 + CURB_H;
    const o = new THREE.Object3D();
    const at = (lane, along, side, py) => {
      const n = lane.node;
      o.position.set(n.x - lane.dx * along - lane.dz * side, py, n.z - lane.dz * along + lane.dx * side);
      o.rotation.set(0, Math.atan2(-lane.dx, -lane.dz), 0);
      o.scale.set(1, 1, 1);
      o.updateMatrix();
      return o.matrix;
    };
    const lit = sim.lanes.filter((l) => l.node.control === 'signal');
    const stops = sim.lanes.filter((l) => l.node.control === 'stop' && l.mustStop);
    const add = (mesh, shadow) => {
      mesh.castShadow = shadow;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      this.meshes.push(mesh);
      parent.add(mesh);
      return mesh;
    };
    this.metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 });
    this.lampMat = new THREE.MeshBasicMaterial({ toneMapped: false });
    this.followers = []; // meshes that stand on the poles: { mesh, local } (see #follow)

    if (lit.length) {
      const arm = h + 0.8 - off; // the mast arm reaches the middle of the lane
      const kit = signalPole(arm);
      const poles = new THREE.InstancedMesh(kit.geometry, this.metal, lit.length);
      const lamps = (this.lamps = new THREE.InstancedMesh(new THREE.CircleGeometry(0.125, 16), this.lampMat, lit.length * 6));
      const m = new THREE.Matrix4();
      const dark = new THREE.Color(0, 0, 0);
      lit.forEach((lane, i) => {
        const base = at(lane, back, h + 0.8, walkY);
        poles.setMatrixAt(i, base);
        kit.lampAt.forEach((l, k) => {
          lamps.setMatrixAt(i * 6 + k, m.multiplyMatrices(base, l));
          lamps.setColorAt(i * 6 + k, dark);
        });
      });
      this.poles = add(poles, true); // (destruct-street.js knocks poles over: one instance per lit approach)
      add(lamps, false);
      this.approaches = lit;
      this.state = new Int8Array(lit.length).fill(-1);
      // On the poles: the pedestrian signal's two icons and the cross street's name blade.
      const icons = pedIconTexture();
      if (icons) {
        this.pedMat = new THREE.MeshBasicMaterial({ map: icons, toneMapped: false });
        const ped = (half, local) => {
          const mesh = new THREE.InstancedMesh(pedIconGeometry(half), this.pedMat, lit.length);
          for (let i = 0; i < lit.length; i++) mesh.setColorAt(i, PED_OFF);
          this.followers.push({ mesh, local });
          return mesh;
        };
        this.pedHand = ped(0, kit.ped.hand);
        this.pedWalk = ped(1, kit.ped.walk);
      }
      this.blades = nameBladeMesh(sim.L, lit.map((lane) => crossStreetName(sim.L, lane)));
      this.followers.push({ mesh: this.blades.mesh, local: kit.blade });
      this.poleVersion = -1;
      this.#follow();
      for (const f of this.followers) {
        f.mesh.frustumCulled = false; // small, and they move with a pole that falls
        add(f.mesh, false);
      }
    }

    if (stops.length) {
      const pieces = [
        painted(new THREE.CylinderGeometry(0.035, 0.035, 2.25, 8).translate(0, 1.125, 0), '#8d9296'),
        painted(new THREE.CylinderGeometry(0.42, 0.42, 0.02, 8).rotateY(Math.PI / 8).rotateX(Math.PI / 2).translate(0, 2.3, 0.045), '#f2f0ea'),
        painted(new THREE.CylinderGeometry(0.37, 0.37, 0.02, 8).rotateY(Math.PI / 8).rotateX(Math.PI / 2).translate(0, 2.3, 0.06), '#b5121b'),
      ];
      const geo = mergeGeometries(pieces);
      pieces.forEach((p) => p.dispose());
      const signs = new THREE.InstancedMesh(geo, this.metal, stops.length);
      stops.forEach((lane, i) => signs.setMatrixAt(i, at(lane, back, h + 0.8, walkY)));
      this.signs = add(signs, true); // (and stop signs)
    }
  }

  /** The pedestrian signals and name blades where their poles are (a pole knocked over moves its instance). */
  #follow() {
    const v = this.poles.instanceMatrix.version;
    if (v === this.poleVersion) return;
    this.poleVersion = v;
    const pm = new THREE.Matrix4(), m = new THREE.Matrix4();
    for (const f of this.followers) {
      for (let i = 0; i < this.approaches.length; i++) {
        this.poles.getMatrixAt(i, pm);
        f.mesh.setMatrixAt(i, m.multiplyMatrices(pm, f.local));
      }
      f.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Switch the lamps to the light phases at traffic time tau. */
  update(tau) {
    if (!this.lamps) return;
    this.#follow();
    const c = new THREE.Color();
    let changed = false;
    this.approaches.forEach((lane, i) => {
      const s = STATE[this.sim.lightFor(lane, tau)];
      if (s === this.state[i]) return;
      this.state[i] = s;
      changed = true;
      for (let k = 0; k < 6; k++) {
        const rgb = (k % 3 === s ? LAMP_ON : LAMP_OFF)[k % 3];
        this.lamps.setColorAt(i * 6 + k, c.setRGB(rgb[0], rgb[1], rgb[2]));
      }
      // People cross this road while its cars have red.
      if (this.pedHand) {
        this.pedHand.setColorAt(i, s === 0 ? PED_OFF : PED_HAND);
        this.pedWalk.setColorAt(i, s === 0 ? PED_WALK : PED_OFF);
      }
    });
    if (changed) {
      this.lamps.instanceColor.needsUpdate = true;
      if (this.pedHand) this.pedHand.instanceColor.needsUpdate = this.pedWalk.instanceColor.needsUpdate = true;
    }
  }

  dispose() {
    for (const m of this.meshes) {
      this.parent.remove(m);
      m.geometry.dispose();
      m.dispose();
    }
    this.meshes = [];
    this.metal.dispose();
    this.lampMat.dispose();
    this.pedMat?.dispose();
    this.blades?.mesh.material.dispose();
  }
}
