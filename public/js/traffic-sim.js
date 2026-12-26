// The traffic simulation: plain maths, no three.js (traffic.js draws it; Node can run it too).
//
// Road graph. Every intersection ("node", ids as in street-signals.js) has up to four arms. Each
// road segment between two nodes carries one lane per direction (right-hand traffic), and inside
// each intersection a "connector" joins an incoming lane to an outgoing one: straight, a right
// turn (tight arc around the block corner) or a left turn (wide arc). The city's outer roads close
// the grid, so cars never leave: at the edges they turn.
//
// Cars. Each car follows its lane and picks straight / right / left at every intersection (seeded
// by car and by how many intersections it has passed). It keeps a safe gap to the car ahead
// (a Gipps/Krauss "safe speed": never faster than it could stop from if the leader braked),
// accelerates and brakes smoothly, slows for turns, and stops at the stop line unless it holds a
// reservation for its way through the intersection. A reservation needs:
//   1. the light (green; yellow only when too close to stop) or, at stop signs, a full stop first;
//   2. room in the lane it is heading for (so nobody is left standing in the intersection);
//   3. no car in the intersection on a crossing or merging path;
//   4. nobody with right of way about to arrive (left turns yield to oncoming traffic, the stop
//      sign yields to the through road); a left turn that waited clears on yellow;
//   5. nobody on the crosswalks it will drive over (street-signals.js occupied()).
// Cars also stop for local obstacles (players on foot, player-driven cars).
//
// Determinism. The simulation advances in fixed steps of DT seconds of traffic time
// (traffic_speed * shared clock + traffic_phase). Step n of epoch k is the same on every client:
// the state at the start of an epoch (every EPOCH_STEPS steps, 15 minutes) is seeded from the city
// seed and the epoch number, and a client that joins fast-forwards from there. Only local things
// (pedestrians, players, player cars, a car removed mid-epoch) make clients differ; red lights,
// which are pure functions of the clock, pull the cars back together, and the next epoch starts
// everyone from the same state again.

import { mulberry32 } from './noise.js';
import { PARKING_W } from './city-layout.js';
import { streetSignals, ARMS, GREEN, YELLOW, HALF, CYCLE, CROSSWALK_LEN } from './street-signals.js';

export const DT = 0.2; // seconds per step
export const EPOCH_STEPS = 4500; // 15 minutes
export const MAX_CARS = 600;
export const CAR_LEN = 4.8; // every car counts as this long in the simulation
const HL = CAR_LEN / 2;
const HW = 1.0;
const S0 = 2.0; // standstill gap
const UNIT = CAR_LEN + S0;
const ACC = 2.2; // m/s²
const B = 2.6; // comfortable braking
const BMAX = 8; // emergency braking
const TF = 0.9; // headway (s) to a car ahead
const TS = 0.3; // reaction margin to a fixed stop point
const STOP_BACK = CROSSWALK_LEN + 0.6; // stop line, measured back from the intersection's edge
const DIVERGE = 9; // m into the intersection until cars from one lane on different paths are apart
const GAP_T = 5; // s: yield to a car with right of way that arrives within this time
const TURN_P = [0.55, 0.25, 0.2]; // straight, right, left
const V_RIGHT = 3.7, V_LEFT = 5.2;
// Wrecks (destruct-street.js): a wrecked car leaves at its step and its slot is filled again this
// many steps later at the start of some other lane; cars pass a wreck in their lane slowly, swerving.
export const RESPAWN = 150;
const PASS_V = 3.2; // m/s past a wreck
const SWERVE = 1.6; // m to the left around it

const mod = (a, n) => ((a % n) + n) % n;

const hash = (a, b, c) => {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^ Math.imul(c + 0x165667b1, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
};

/** Speed from which a car can still stop behind something `gap` ahead that moves at vl. */
const safe = (gap, vl, T) => (gap <= 0 ? Math.max(0, vl + gap) : -B * T + Math.sqrt(B * B * T * T + vl * vl + 2 * B * gap));

/** Point and heading at distance u along a connector whose entry is (ex, ez), heading (dx, dz). */
function connPose(turn, R, ex, ez, dx, dz, u, out) {
  if (turn === 0) {
    out.x = ex + dx * u;
    out.z = ez + dz * u;
    out.hx = dx;
    out.hz = dz;
    return out;
  }
  // Toward the inside of the turn: right of the heading is (-dz, dx).
  const sx = turn === 1 ? -dz : dz, sz = turn === 1 ? dx : -dx;
  const phi = u / R, co = Math.cos(phi), si = Math.sin(phi);
  out.x = ex + sx * R + R * (-sx * co + dx * si);
  out.z = ez + sz * R + R * (-sz * co + dz * si);
  out.hx = dx * co + sx * si;
  out.hz = dz * co + sz * si;
  return out;
}

/** Which movements through an intersection get in each other's way: [a * 12 + b], a = dir * 3 + turn. */
function conflicts(h, off) {
  const paths = [];
  const p = { x: 0, z: 0, hx: 0, hz: 0 };
  for (let d = 0; d < 4; d++) {
    const [dx, dz] = ARMS[d];
    const ex = -dx * h - dz * off, ez = -dz * h + dx * off;
    for (let t = 0; t < 3; t++) {
      const R = t === 1 ? h - off : h + off;
      const len = t === 0 ? 2 * h : (Math.PI / 2) * R;
      const pts = [];
      for (let u = 0; u <= len + 0.01; u += len / 28) {
        connPose(t, R, ex, ez, dx, dz, u, p);
        pts.push(p.x, p.z);
      }
      paths.push(pts);
    }
  }
  const M = new Uint8Array(144);
  for (let a = 0; a < 12; a++) {
    for (let b = 0; b < 12; b++) {
      if (Math.floor(a / 3) === Math.floor(b / 3)) continue; // from the same lane: they follow each other
      const A = paths[a], Bp = paths[b];
      let hit = false;
      for (let i = 0; i < A.length && !hit; i += 2) {
        for (let j = 0; j < Bp.length; j += 2) {
          if ((A[i] - Bp[j]) ** 2 + (A[i + 1] - Bp[j + 1]) ** 2 < 2.7 * 2.7) {
            hit = true;
            break;
          }
        }
      }
      M[a * 12 + b] = hit ? 1 : 0;
    }
  }
  return M;
}

export class TrafficSim {
  /** L: cityLayout(). seed: the city's. density: cars per lane, 1 = normal. lights: traffic lights at four-way intersections. */
  constructor(L, { seed = 7, density = 1, lights = true, speed = 1, phase = 0 } = {}) {
    this.L = L;
    this.seed = seed | 0;
    this.sig = streetSignals(L);
    this.lights = lights;
    this.setClock(speed, phase);
    const sig = this.sig;
    const h = (this.h = L.rw / 2);
    // Middle of the driving lane, from the road's centerline (the rest is the parking lane).
    const off = (this.off = h > PARKING_W + 2 ? (h - PARKING_W) / 2 : h / 2);
    this.parkOff = h - PARKING_W / 2 - off; // from the lane's middle to the parking lane's
    this.conflict = conflicts(h, off);
    const len = L.bs;
    this.cap = Math.max(1, Math.floor((len - STOP_BACK - 8) / UNIT)) * UNIT;

    this.nodes = [];
    for (let n = 0; n < sig.nodes; n++) {
      this.nodes.push({ id: n, x: L.roadsX[Math.floor(n / sig.nz)], z: L.roadsZ[n % sig.nz], control: sig.control(n), offset: sig.offsets[n], res: [], ins: [] });
    }
    this.lanes = [];
    const byId = new Array(sig.nodes * 4).fill(null);
    for (const a of this.nodes) {
      for (let d = 0; d < 4; d++) {
        if (!sig.hasArm(a.id, d)) continue;
        const [dx, dz] = ARMS[d];
        const to = this.nodes[a.id + (d === 0 ? -1 : d === 2 ? 1 : d === 1 ? sig.nz : -sig.nz)];
        const lane = {
          id: a.id * 4 + d, dir: d, axis: d & 1, dx, dz, len,
          x: a.x + dx * h - dz * off, z: a.z + dz * h + dx * off,
          from: a, node: to, stopS: len - STOP_BACK,
          cwIn: to.id * 4 + ((d + 2) % 4), // the crosswalk before the intersection ahead
          cwStart: a.id * 4 + d, // the one just after the intersection behind
          mustStop: sig.mustStop(to.id, (d + 2) % 4),
          cars: [], load: 0, moves: [null, null, null],
          hazards: [], // wrecks standing in this lane: [{ s }]
        };
        byId[lane.id] = lane;
        this.lanes.push(lane);
        to.ins.push(lane);
      }
    }
    for (const lane of this.lanes) {
      const node = lane.node, d = lane.dir;
      const three = sig.arms(node.id) === 3;
      for (let t = 0; t < 3; t++) {
        const od = t === 0 ? d : t === 1 ? (d + 1) % 4 : (d + 3) % 4;
        if (!sig.hasArm(node.id, od)) continue;
        const R = t === 1 ? h - off : h + off;
        // Right of way: at lights left turns yield; at a T-junction the road that ends yields to
        // everyone and left turns off the through road yield to oncoming cars.
        const rank = node.control === 'signal' ? (t === 2 ? 0 : 1) : node.control === 'stop' && three ? (lane.mustStop ? 0 : t === 2 ? 1 : 2) : 0;
        lane.moves[t] = {
          lane, out: byId[node.id * 4 + od], turn: t, mid: d * 3 + t, node, R, rank,
          len: t === 0 ? 2 * h : (Math.PI / 2) * R,
          vmax: t === 0 ? Infinity : t === 1 ? V_RIGHT : V_LEFT,
          ex: lane.x + lane.dx * len, ez: lane.z + lane.dz * len,
          cwOut: node.id * 4 + od,
        };
      }
    }

    // The city's cars and where they start (slots: lane and place in it).
    const rand = mulberry32(this.seed * 53 + 11);
    this.cars = [];
    this.slots = [];
    for (const lane of this.lanes) {
      const n = Math.min(4, Math.floor(this.cap / UNIT), Math.floor(density * 0.55 + rand()));
      for (let k = 0; k < n && this.cars.length < MAX_CARS; k++) {
        this.slots.push({ lane, k, n });
        this.cars.push({
          idx: this.cars.length, vmax: 7.5 + rand() * 2.5, pick: rand(), hidden: false, near: false,
          lane: null, conn: null, from: null, box: null, s: 0, v: 0, move: 0, mid: 0, res: false, denied: false,
          hops: 0, dist: 0, wait: 0, stamp: -1, braking: false, out: 0, born: 0,
          x0: 0, z0: 0, a0: 0, d0: 0, x1: 0, z1: 0, a1: 0, d1: 0,
        });
      }
    }
    this.laneById = byId;
    this.wrecks = []; // setWrecks(): sorted by step, `done` once applied in this epoch
    this.dueN = Infinity; // step of the next wreck to apply
    this.backN = Infinity; // step of the next wrecked car to come back
    this.obstacles = []; // local things to stop for: [{ x, z, hx, hz, r (half width), l (half length) }]
    this.live = null; // shared-clock time of a live step (null while fast-forwarding)
    this.n = -1;
    this.epoch = null;
    this.stale = true;
    this._p = { x: 0, z: 0, hx: 0, hz: 1 };
  }

  /** The traffic clock changed (traffic_speed, traffic_phase). */
  setClock(speed, phase) {
    this.sig.configure({ active: true, lights: this.lights, speed, phase, seed: this.seed });
  }

  /** Cars left out (removed or turned into their own object in focus mode). */
  setHidden(hidden) {
    let back = false;
    for (const c of this.cars) {
      const h = hidden.has(c.idx);
      if (h === c.hidden) continue;
      c.hidden = h;
      if (h) this.#remove(c);
      else back = true;
    }
    if (back) this.epoch = null; // a car came back: place everyone again (next advance)
  }

  /**
   * Wrecked cars (destruct-street.js): [{ key, idx, n (the step it wrecked at), lane (lane id), s
   * (where the wreck stands on it) }]. At step n the car leaves the traffic, on every client alike;
   * RESPAWN steps later it drives in again at the start of another lane (its slot refilled). The wreck
   * stays a hazard in its lane: cars slow down and swerve past it. Wrecks of earlier epochs are only
   * hazards (every car starts the epoch driving). A wreck that went (repaired) starts the epoch over.
   */
  setWrecks(list) {
    const old = new Map(this.wrecks.map((w) => [w.key, w]));
    const next = list.map((w) => old.get(w.key) ?? { key: w.key, idx: w.idx, n: w.n, lane: w.lane, s: w.s, done: false });
    next.sort((a, b) => a.n - b.n || a.idx - b.idx);
    const gone = this.wrecks.some((w) => w.done && !next.includes(w));
    this.wrecks = next;
    if (gone) {
      this.epoch = null;
      return;
    }
    this.dueN = Math.min(...next.filter((w) => !w.done).map((w) => w.n), Infinity);
    if (this.epoch !== null && this.n >= this.dueN) this.#due();
  }

  /** Applies the wrecks whose step has come: hazards, and cars of this epoch out of the traffic. */
  #due() {
    const start = this.epoch * EPOCH_STEPS;
    let next = Infinity;
    for (const w of this.wrecks) {
      if (w.done) continue;
      if (w.n > this.n) {
        next = Math.min(next, w.n);
        continue;
      }
      w.done = true;
      const lane = this.laneById[w.lane];
      if (lane && Number.isFinite(w.s)) lane.hazards.push(w);
      const c = this.cars[w.idx];
      if (c && w.n >= start && !c.hidden && (c.lane || c.conn)) {
        this.#remove(c);
        c.out = w.n + RESPAWN; // (a wreck heard of late: maybe already due, then on the next step)
        this.backN = Math.min(this.backN, c.out);
      }
    }
    this.dueN = next;
  }

  /** Wrecked cars whose time has come drive in again at the start of a lane with room. */
  #respawn() {
    let next = Infinity;
    const lanes = this.lanes, N = lanes.length;
    for (const c of this.cars) {
      if (!c.out) continue;
      if (c.out > this.n) {
        next = Math.min(next, c.out);
        continue;
      }
      if (c.hidden || c.lane || c.conn) {
        c.out = 0;
        continue;
      }
      const first = Math.floor(hash(this.seed, c.idx, c.out) * N);
      let lane = null;
      for (let k = 0; k < N && !lane; k++) {
        const l = lanes[(first + k) % N];
        const tail = l.cars[l.cars.length - 1];
        if (l.load + UNIT > this.cap || (tail && tail.s < UNIT + 6) || l.hazards.some((h) => h.s < 25)) continue;
        lane = l;
      }
      if (!lane) {
        c.out = this.n + 25; // nowhere free now: a little later
        next = Math.min(next, c.out);
        continue;
      }
      const tail = lane.cars[lane.cars.length - 1];
      c.out = 0;
      c.lane = lane;
      c.conn = c.box = c.from = null;
      c.res = c.denied = c.braking = false;
      c.s = 2;
      c.v = Math.min(c.vmax * 0.6, tail ? tail.v + 1 : Infinity);
      c.hops++;
      c.wait = 0;
      c.stamp = -1;
      c.born = this.n;
      c.move = this.#route(c, lane);
      lane.cars.push(c);
      lane.load += UNIT;
      const p = this.pose(c);
      c.x0 = c.x1 = p.x;
      c.z0 = c.z1 = p.z;
      c.a0 = c.a1 = Math.atan2(p.hx, p.hz);
      c.d0 = c.d1 = c.dist;
    }
    this.backN = next;
  }

  /** Meters to swerve left at distance s along a lane with wrecks (0 when none is near). */
  #swerve(lane, s) {
    let off = 0;
    for (const h of lane.hazards) {
      const t = s - h.s;
      if (t < -14 || t > 10) continue;
      const k = t < -5 ? (t + 14) / 9 : t > 3 ? 1 - (t - 3) / 7 : 1;
      off = Math.max(off, k * k * (3 - 2 * k));
    }
    return off * SWERVE;
  }

  #remove(c) {
    const drop = (list) => {
      const i = list.indexOf(c);
      if (i >= 0) list.splice(i, 1);
    };
    if (c.conn) c.conn.out.load -= UNIT;
    else if (c.lane) {
      drop(c.lane.cars);
      c.lane.load -= UNIT;
      if (c.res) {
        c.lane.moves[c.move].out.load -= UNIT;
        drop(c.lane.node.res);
      }
    }
    if (c.box) drop(c.box.res);
    c.lane = c.conn = c.box = null;
    c.res = false;
  }

  #init(epoch) {
    for (const l of this.lanes) {
      l.cars.length = 0;
      l.load = 0;
      l.hazards.length = 0;
    }
    for (const w of this.wrecks) w.done = false; // applied again from this epoch's start (advance)
    this.dueN = this.wrecks.length ? -Infinity : Infinity;
    this.backN = Infinity;
    for (const c of this.cars) c.out = c.born = 0;
    for (const n of this.nodes) n.res.length = 0;
    const rand = mulberry32((Math.imul(this.seed, 0x9e3779b1) ^ Math.imul(epoch | 0, 0x85ebca6b)) >>> 0);
    // Who starts where changes every epoch.
    const order = this.cars.map((c) => c.idx);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    this.slots.forEach(({ lane, k, n }, q) => {
      const c = this.cars[order[q]];
      const jitter = (rand() - 0.5) * 0.4;
      c.lane = c.conn = c.box = c.from = null;
      c.res = c.denied = c.braking = false;
      if (c.hidden) return;
      c.lane = lane;
      c.s = 12 + (lane.stopS - 22) * ((n - k - 0.5 + jitter) / n);
      c.v = c.vmax * 0.5;
      c.hops = (epoch % 1000) * 64;
      c.dist = c.wait = 0;
      c.stamp = -1;
      c.move = this.#route(c, lane);
      lane.cars.push(c);
      lane.load += UNIT;
    });
    this.epoch = epoch;
    this.stale = true;
  }

  /** Straight, right or left at the end of this lane. */
  #route(c, lane) {
    const m = lane.moves;
    let total = 0;
    for (let t = 0; t < 3; t++) if (m[t]) total += TURN_P[t];
    let r = hash(this.seed, c.idx, c.hops) * total;
    for (let t = 0; t < 3; t++) {
      if (!m[t]) continue;
      r -= TURN_P[t];
      if (r < 0) return t;
    }
    return m[0] ? 0 : m[1] ? 1 : 2;
  }

  /**
   * Catch up with traffic time tau (seconds). now: the shared clock, for the crosswalk marks.
   * Stops after budgetMs and returns how many steps it is still behind (0 = up to date).
   */
  advance(tau, now, budgetMs = 5) {
    const target = Math.floor(tau / DT);
    const epoch = Math.floor(target / EPOCH_STEPS);
    // A clock that steps back a little (a resync) just makes the cars wait; a real jump starts over.
    const back = this.epoch !== null && target < this.n && this.n - target <= 50;
    if (!back && (epoch !== this.epoch || target < this.n)) {
      this.#init(epoch);
      this.n = epoch * EPOCH_STEPS;
      if (this.n >= this.dueN) this.#due(); // wrecks of earlier epochs: hazards from the start
    }
    if (this.n >= target) return 0;
    const t0 = performance.now();
    let count = 0;
    while (this.n < target) {
      const live = target - this.n <= 3;
      if (live && this.stale) this.snap();
      this.step(live ? now : null);
      if (!live && (++count & 31) === 0 && performance.now() - t0 > budgetMs) break;
    }
    return target - this.n;
  }

  /** One step. live: the shared clock (cars mind pedestrians and obstacles and keep poses), or null. */
  step(live = null) {
    this.n++;
    this.tau = this.n * DT;
    this.live = live;
    if (live === null) this.stale = true;
    if (this.n >= this.dueN) this.#due();
    if (this.n >= this.backN) this.#respawn();
    for (const node of this.nodes) {
      const res = node.res;
      for (let i = 0; i < res.length; i++) if (res[i].conn) this.#onConn(res[i]);
    }
    for (const lane of this.lanes) {
      const cars = lane.cars;
      for (let k = 0; k < cars.length; k++) {
        const c = cars[k];
        if (c.stamp !== this.n && this.#onLane(c, lane, k)) k--;
      }
    }
  }

  /** Poses of the near cars start from where they are now (after a jump). */
  snap() {
    for (const c of this.cars) {
      if (!c.near || (!c.lane && !c.conn)) continue;
      const p = this.pose(c);
      c.x0 = c.x1 = p.x;
      c.z0 = c.z1 = p.z;
      c.a0 = c.a1 = Math.atan2(p.hx, p.hz);
      c.d0 = c.d1 = c.dist;
    }
    this.stale = false;
  }

  /** Where a car is: { x, z, hx, hz } (a shared scratch object unless `out` is given). */
  pose(c, out = this._p) {
    const m = c.conn;
    if (m) return connPose(m.turn, m.R, m.ex, m.ez, m.lane.dx, m.lane.dz, c.s, out);
    const l = c.lane;
    out.x = l.x + l.dx * c.s;
    out.z = l.z + l.dz * c.s;
    out.hx = l.dx;
    out.hz = l.dz;
    if (l.hazards.length) {
      // Around a wreck: shifted left (left of the heading is (dz, -dx)), turned along the swerve.
      const off = this.#swerve(l, c.s);
      if (off) {
        const slope = (this.#swerve(l, c.s + 0.5) - this.#swerve(l, c.s - 0.5)) * 0.6;
        out.x += l.dz * off;
        out.z -= l.dx * off;
        const hx = l.dx + l.dz * slope, hz = l.dz - l.dx * slope, n = Math.hypot(hx, hz);
        out.hx = hx / n;
        out.hz = hz / n;
      }
    }
    return out;
  }

  /** The curb spot to pull over to: { x, z, hx, hz }. A car in an intersection parks after it. */
  parkSpot(c, out = {}) {
    const l = c.conn ? c.conn.out : c.lane;
    const s = c.conn ? 7 : Math.min(Math.max(c.s, 7), l.len - 7);
    out.x = l.x + l.dx * s - l.dz * this.parkOff;
    out.z = l.z + l.dz * s + l.dx * this.parkOff;
    out.hx = l.dx;
    out.hz = l.dz;
    return out;
  }

  /** The light a lane faces at its far end, at traffic time tau: 'green' | 'yellow' | 'red'. */
  lightFor(lane, tau = this.tau) {
    if (lane.node.control !== 'signal') return 'green';
    const t = mod(tau - lane.node.offset - lane.axis * HALF, CYCLE);
    return t < GREEN ? 'green' : t < GREEN + YELLOW ? 'yellow' : 'red';
  }

  #reserve(c, lane, dStop) {
    const node = lane.node;
    let force = c.wait > 30; // waited long enough: go at the first safe moment
    if (node.control === 'signal') {
      const t = mod(this.tau - node.offset - lane.axis * HALF, CYCLE);
      if (t >= GREEN) {
        if (t < HALF - 1 && c.move === 2 && c.wait > 0 && dStop < 3) force = true; // a waiting left turn clears
        else if (!(t < GREEN + YELLOW && c.v > 1 && dStop < (c.v * c.v) / (2 * B))) {
          c.denied = false;
          return;
        }
      }
    } else if (lane.mustStop && !(c.v < 0.3 && dStop < 2.5)) return;
    let conn = lane.moves[c.move];
    if (conn.out.load + UNIT > this.cap) {
      // The lane ahead is full. After a while, go another way.
      if (c.wait > 12) {
        for (let t = 0; t < 3; t++) {
          const m = lane.moves[t];
          if (m && m.out.load + UNIT <= this.cap) {
            c.move = t;
            conn = m;
            break;
          }
        }
      }
      if (conn.out.load + UNIT > this.cap) {
        c.denied = true;
        return;
      }
    }
    const row = conn.mid * 12, X = this.conflict;
    for (const c2 of node.res) {
      if (X[row + c2.mid]) {
        c.denied = true;
        return;
      }
    }
    if (!force) {
      for (const l2 of node.ins) {
        if (l2 === lane) continue;
        let c2 = null; // the first car there that has no way through yet
        for (const x of l2.cars) {
          if (!x.res) {
            c2 = x;
            break;
          }
        }
        if (!c2) continue;
        const m2 = l2.moves[c2.move];
        if (m2.rank <= conn.rank || !X[row + m2.mid]) continue;
        if (node.control === 'signal' && mod(this.tau - node.offset - l2.axis * HALF, CYCLE) >= GREEN + (c2.v > 1 ? YELLOW : 0)) continue;
        const d2 = l2.stopS - c2.s - HL;
        if (c2.v > 1 ? d2 / c2.v < GAP_T : d2 < 3 && !c2.denied) {
          c.denied = true;
          return;
        }
      }
    }
    if (this.live !== null && (this.sig.occupied(lane.cwIn, this.live) || this.sig.occupied(conn.cwOut, this.live))) {
      c.denied = true;
      return;
    }
    c.res = true;
    c.denied = false;
    c.mid = conn.mid;
    node.res.push(c);
    conn.out.load += UNIT;
  }

  /** A car on a lane. Returns true if it left the lane (into the intersection). */
  #onLane(c, lane, k) {
    c.stamp = this.n;
    const live = this.live, sig = this.sig;
    if (c.box && c.s - HL > 0.5) {
      const r = c.box.res;
      r.splice(r.indexOf(c), 1);
      c.box = null;
    }
    let vs = Infinity;
    if (k > 0) {
      const lead = lane.cars[k - 1];
      vs = safe(lead.s - c.s - UNIT, lead.v, TF);
    }
    const dEnd = lane.len - c.s, dStop = lane.stopS - c.s - HL;
    // Ask for a way through once the stop line is near (cars behind a car that has one may ask too).
    if (!c.res && (k === 0 || lane.cars[k - 1].res) && dStop < (c.v * c.v) / (2 * B) + c.v * DT * 2 + 4) this.#reserve(c, lane, dStop);
    if (!c.res) vs = Math.min(vs, safe(dStop, 0, TS));
    else {
      const conn = lane.moves[c.move];
      if (conn.turn) vs = Math.min(vs, Math.sqrt(conn.vmax * conn.vmax + 1.6 * B * Math.max(0, dEnd)));
      for (const c2 of lane.node.res) {
        if (c2 !== c && c2.conn && c2.from === lane && (c2.conn === conn || c2.s < DIVERGE)) vs = Math.min(vs, safe(dEnd + c2.s - UNIT, c2.v, TF));
      }
      const out = conn.out.cars, tail = out[out.length - 1];
      if (tail) vs = Math.min(vs, safe(dEnd + conn.len + tail.s - UNIT, tail.v, TF));
      if (live !== null) {
        if (sig.occupied(conn.cwOut, live)) vs = Math.min(vs, safe(dEnd + conn.len - HL - 0.3, 0, TS));
        if (dStop > 0 && sig.occupied(lane.cwIn, live)) vs = Math.min(vs, safe(dStop, 0, TS));
        if (dStop < 8) sig.claim(lane.cwIn, live);
      }
    }
    if (live !== null) {
      if (c.s - HL < CROSSWALK_LEN + 0.5) sig.claim(lane.cwStart, live);
      if (this.obstacles.length) vs = Math.min(vs, this.#obstacle(c, 45));
    }
    // A wreck in the lane: slow down and pass it (pose() swerves around it).
    for (const h of lane.hazards) {
      const ahead = h.s - c.s;
      if (ahead > -HL - 2 && ahead < 30) vs = Math.min(vs, PASS_V + Math.max(0, ahead - 6) * 0.5);
    }
    this.#move(c, vs, c.vmax);
    if (c.s >= lane.len) {
      if (k === 0 && c.res) {
        lane.cars.shift();
        lane.load -= UNIT;
        c.conn = lane.moves[c.move];
        c.from = lane;
        c.box = lane.node;
        c.s -= lane.len;
        c.res = false;
        c.lane = null;
        if (c.near) this.#keep(c);
        return true;
      }
      c.s = lane.len - 0.01; // overshot the line without a way through: stand
      c.v = 0;
    }
    if (c.near) this.#keep(c);
    return false;
  }

  /** A car inside an intersection. */
  #onConn(c) {
    c.stamp = this.n;
    const conn = c.conn, live = this.live;
    const rem = conn.len - c.s;
    let vs = Infinity;
    for (const c2 of conn.node.res) {
      if (c2 !== c && c2.conn && c2.from === c.from && c2.s > c.s && (c2.conn === conn || c2.s < DIVERGE)) vs = Math.min(vs, safe(c2.s - c.s - UNIT, c2.v, TF));
    }
    const out = conn.out.cars, tail = out[out.length - 1];
    if (tail) vs = Math.min(vs, safe(rem + tail.s - UNIT, tail.v, TF));
    if (live !== null) {
      const sig = this.sig;
      const gap = rem - HL - 0.3;
      if (gap > -1 && sig.occupied(conn.cwOut, live)) vs = Math.min(vs, safe(gap, 0, TS));
      sig.claim(conn.cwOut, live);
      if (c.s < HL + 0.5) sig.claim(c.from.cwIn, live);
      if (this.obstacles.length) vs = Math.min(vs, this.#obstacle(c, conn.turn ? 9 : 45));
    }
    this.#move(c, vs, conn.turn ? Math.min(c.vmax, conn.vmax + (rem < 3 ? 1.5 : 0)) : c.vmax);
    if (c.s >= conn.len) {
      c.s -= conn.len;
      c.conn = null;
      c.lane = conn.out;
      conn.out.cars.push(c);
      c.hops++;
      c.move = this.#route(c, conn.out);
      c.denied = false;
    }
    if (c.near) this.#keep(c);
  }

  #move(c, vs, vmax) {
    let v = Math.min(c.v + ACC * (1 - (0.55 * c.v) / c.vmax) * DT, vmax, vs);
    if (v < c.v - BMAX * DT) v = c.v - BMAX * DT;
    if (v < 0.03) v = 0;
    c.braking = v < c.v - 0.12 || (v === 0 && c.v === 0);
    c.s += v * DT;
    c.dist += v * DT;
    c.v = v;
    c.wait = v < 0.3 ? c.wait + DT : 0;
  }

  /** The speed that still stops before the nearest local obstacle in the way (Infinity if none). */
  #obstacle(c, range) {
    const p = this.pose(c);
    let best = Infinity;
    for (const o of this.obstacles) {
      const dx = o.x - p.x, dz = o.z - p.z;
      const f = dx * p.hx + dz * p.hz;
      if (f < -HL * 0.5 || f > range) continue;
      const along = Math.abs(o.hx * p.hx + o.hz * p.hz), across = Math.abs(o.hx * p.hz - o.hz * p.hx);
      if (Math.abs(dx * p.hz - dz * p.hx) > HW + across * o.l + along * o.r + 0.35) continue;
      best = Math.min(best, safe(f - (along * o.l + across * o.r) - HL - 1.2, 0, TS));
    }
    return best;
  }

  /** Remember the last two poses of a car that is drawn (traffic.js blends between them). */
  #keep(c) {
    const p = this.pose(c);
    c.x0 = c.x1;
    c.z0 = c.z1;
    c.a0 = c.a1;
    c.d0 = c.d1;
    c.x1 = p.x;
    c.z1 = p.z;
    c.a1 = Math.atan2(p.hx, p.hz);
    c.d1 = c.dist;
  }
}
