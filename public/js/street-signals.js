// Street signals: the tiny contract between traffic (traffic.js) and pedestrians (walkers.js).
// Plain maths on the city layout, no three.js, no imports. One shared instance per city layout:
//
//   import { streetSignals } from './street-signals.js';
//   const sig = streetSignals(L);            // L = cityLayout(e); same L -> same instance
//
// WALKERS (all times are the shared clock in seconds, the `now` that view.update() passes on):
//   const id = sig.crosswalkAt(x, z);        // crosswalk under a point, -1 if none
//   sig.walkSignal(id, now)                  // 'walk'  step off the curb now
//                                            // 'flash' don't start (finish crossing if on it)
//                                            // 'wait'  don't walk (cars have green, or a car is on it)
//   sig.walkLeft(id, now)                    // seconds until cars get green across it (0 = don't walk,
//                                            //   Infinity where there is no light)
//   sig.occupy(id, now)                      // "I am on this crosswalk": call it every update while
//                                            //   crossing, best from ~1 s before stepping off the curb.
//                                            //   It lapses by itself HOLD seconds after the last call.
// CARS:
//   sig.occupied(id, now)                    // is a pedestrian on it? (cars stop before it)
//   sig.claim(id, now)                       // a car is on it or can no longer stop: walkSignal says 'wait'
//   sig.light(node, axis, now)               // 'green' | 'yellow' | 'red' for cars; axis 0 = driving
//                                            //   north/south (along Z), 1 = east/west (along X)
//   sig.control(node)                        // 'signal' | 'stop' | 'free'
//
// Ids. Intersections ("nodes") sit where road i (L.roadsX[i]) meets road j (L.roadsZ[j]):
//   node = i * L.roadsZ.length + j. Arms: 0 north (-Z), 1 east (+X), 2 south (+Z), 3 west (-X).
//   crosswalkId = node * 4 + arm: the zebra across that arm, next to the intersection. People on
//   crosswalks of arms 0 and 2 walk east-west (they cross the north-south road), on 1 and 3 north-south.
//
// Determinism. light(), walkLeft() and control() are pure functions of (layout, configure() values,
// now), so every player agrees on them. walkSignal() is the same plus the local car claims.
// occupy()/claim() are local, short-lived marks (who is on a crosswalk on this screen right now);
// they are not synced.
//
// Until traffic configures it (no traffic in this city), every crosswalk says 'walk'.

export const GREEN = 20; // seconds of green per direction
export const YELLOW = 3;
export const ALL_RED = 2; // everyone red while the intersection clears
export const HALF = GREEN + YELLOW + ALL_RED;
export const CYCLE = 2 * HALF;
export const CROSSWALK_LEN = 4.5; // along the road, from the intersection's edge (as zones.js)
export const WALK_SPEED = 1.3; // m/s assumed for "is there time to cross"
export const HOLD = 1.2; // seconds an occupy() or claim() lasts
export const WAVE_SPEED = 9; // m/s of the green wave (south- and eastbound)

/** Arm directions [dx, dz]: north, east, south, west. */
export const ARMS = [[0, -1], [1, 0], [0, 1], [-1, 0]];

const mod = (a, n) => ((a % n) + n) % n;
const instances = new WeakMap();

/** The signals of one city, shared by everyone who asks with the same layout object. */
export function streetSignals(L) {
  let s = instances.get(L);
  if (!s) instances.set(L, (s = new StreetSignals(L)));
  return s;
}

export class StreetSignals {
  constructor(L) {
    this.L = L;
    this.nx = L.roadsX.length;
    this.nz = L.roadsZ.length;
    this.nodes = this.nx * this.nz;
    this.h = L.rw / 2;
    this.crossTime = L.rw / WALK_SPEED + 1;
    this.active = false; // set by configure(): is there traffic to wait for?
    this.lights = false;
    this.mult = 1;
    this.phase = 0;
    this.offsets = new Float64Array(this.nodes);
    this.occ = new Float64Array(this.nodes * 4).fill(-1e12);
    this.claims = new Float64Array(this.nodes * 4).fill(-1e12);
    this.configure({ active: false });
  }

  /**
   * Called by traffic. active: cars are driving; lights: four-way intersections have traffic
   * lights (else they are all-way stops); speed, phase: the traffic clock (signal time =
   * speed * now + phase, so stopped traffic freezes the lights too); seed: varies the offsets.
   */
  configure({ active = true, lights = true, speed = 1, phase = 0, seed = 7 } = {}) {
    this.active = active;
    this.lights = active && lights;
    this.mult = speed;
    this.phase = phase;
    // Green wave: each intersection runs later by the driving time from its neighbor, so cars
    // heading south or east at WAVE_SPEED meet green after green. A seeded second or two on top.
    const step = (this.L.bs + this.L.rw) / WAVE_SPEED;
    for (let i = 0; i < this.nx; i++) {
      for (let j = 0; j < this.nz; j++) {
        const n = i * this.nz + j;
        let k = (Math.imul(n + 1, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0;
        k = Math.imul(k ^ (k >>> 15), 0x2c1b3c6d) >>> 0;
        this.offsets[n] = (i + j) * step + ((k >>> 8) / 0xffffff) * 3 - 1.5;
      }
    }
  }

  /** Signal time for a shared-clock time. */
  clock(now) {
    return now * this.mult + this.phase;
  }

  node(i, j) {
    return i * this.nz + j;
  }

  /** Does intersection `node` have a road on that arm? (The city's outer roads have no outward arm.) */
  hasArm(node, arm) {
    const i = Math.floor(node / this.nz), j = node % this.nz;
    return arm === 0 ? j > 0 : arm === 1 ? i < this.nx - 1 : arm === 2 ? j < this.nz - 1 : i > 0;
  }

  arms(node) {
    let n = 0;
    for (let a = 0; a < 4; a++) n += this.hasArm(node, a) ? 1 : 0;
    return n;
  }

  /**
   * 'signal': traffic lights. 'stop': a T-junction where the road that ends has a stop sign (see
   * mustStop), or a four-way all-way stop when lights are off. 'free': a corner, just a bend.
   */
  control(node) {
    const n = this.arms(node);
    return n <= 2 ? 'free' : n === 4 && this.lights ? 'signal' : 'stop';
  }

  /** At a 'stop' intersection: do cars arriving on this arm have to stop first? */
  mustStop(node, arm) {
    if (this.control(node) !== 'stop') return false;
    if (this.arms(node) === 4) return true;
    return !this.hasArm(node, (arm + 2) % 4); // the arm with no road opposite is the one that ends
  }

  /** Light for cars driving along axis (0 = north/south, 1 = east/west) into `node`. */
  light(node, axis, now) {
    if (this.control(node) !== 'signal') return 'green';
    const t = mod(this.clock(now) - this.offsets[node] - axis * HALF, CYCLE);
    return t < GREEN ? 'green' : t < GREEN + YELLOW ? 'yellow' : 'red';
  }

  /** Seconds (shared clock) a pedestrian still has before cars get green across this crosswalk. */
  walkLeft(id, now) {
    const node = id >> 2;
    if (id < 0 || this.control(node) !== 'signal') return Infinity;
    // Arms 0 and 2 are crossed by north/south traffic (axis 0), arms 1 and 3 by axis 1.
    const t = mod(this.clock(now) - this.offsets[node] - (id & 1) * HALF, CYCLE);
    if (t < HALF) return 0; // their green, yellow, and the moment the intersection clears
    return this.mult > 0 ? (CYCLE - t) / this.mult : Infinity;
  }

  /** 'walk' | 'flash' | 'wait' for people at this crosswalk. */
  walkSignal(id, now) {
    if (id < 0 || !this.active) return 'walk';
    if (Math.abs(now - this.claims[id]) < HOLD) return 'wait';
    const left = this.walkLeft(id, now);
    return left <= 0 ? 'wait' : left * (this.mult || 1) >= this.crossTime ? 'walk' : 'flash';
  }

  occupy(id, now) {
    if (id >= 0) this.occ[id] = now;
  }

  occupied(id, now) {
    return id >= 0 && Math.abs(now - this.occ[id]) < HOLD;
  }

  claim(id, now) {
    if (id >= 0) this.claims[id] = now;
  }

  claimed(id, now) {
    return id >= 0 && Math.abs(now - this.claims[id]) < HOLD;
  }

  crosswalkId(node, arm) {
    return node * 4 + arm;
  }

  /** The crosswalk under (x, z), or -1. */
  crosswalkAt(x, z) {
    const { L, h } = this;
    const p = L.bs + L.rw;
    const i = Math.round((x - L.x0 - h) / p), j = Math.round((z - L.z0 - h) / p);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    const dx = x - L.roadsX[i], dz = z - L.roadsZ[j];
    const ax = Math.abs(dx), az = Math.abs(dz);
    let arm = -1;
    if (ax <= h && az > h && az <= h + CROSSWALK_LEN) arm = dz < 0 ? 0 : 2;
    else if (az <= h && ax > h && ax <= h + CROSSWALK_LEN) arm = dx > 0 ? 1 : 3;
    const node = i * this.nz + j;
    return arm >= 0 && this.hasArm(node, arm) ? node * 4 + arm : -1;
  }

  /**
   * Where a crosswalk is: { node, arm, x, z (its middle), ax, az, bx, bz (the two curbs it joins),
   * alongX (people on it walk along X) }.
   */
  crosswalk(id) {
    const node = id >> 2, arm = id & 3;
    const { L, h } = this;
    const cx = L.roadsX[Math.floor(node / this.nz)], cz = L.roadsZ[node % this.nz];
    const [dx, dz] = ARMS[arm];
    const x = cx + dx * (h + CROSSWALK_LEN / 2), z = cz + dz * (h + CROSSWALK_LEN / 2);
    return { node, arm, x, z, ax: x - dz * h, az: z - dx * h, bx: x + dz * h, bz: z + dx * h, alongX: dx === 0 };
  }
}
