// Car lights, drawn cheaply for every car: no real light sources, three instanced meshes.
//   glows   a camera-facing glow per lamp (headlights, tail lights, the third brake light, reversing
//           lights), brightest seen head-on, gone from behind; bright enough to bloom
//   beams   the headlights' light on the road ahead: a soft fan, flat on the ground
//   pools   soft blobs on the road: the red glow behind a car (brighter as it brakes), the white one
//           behind a reversing car, and on a wet road each lamp's reflection, a streak running from
//           the lamp toward the viewer as on real wet asphalt
// Headlights and tail lights come on at dusk and stay on through the night (headlightLevel(night),
// the same night signal as street lamps and windows); brake and reversing lights at any hour.
//
// Users: traffic.js (the traffic: brakes from the simulation's speeds), vehicles.js (drivable cars:
// the driver's input). Each keeps a CarLights and calls begin() / add() per car / end() once a frame.
// Lamp places come from the car's box (lampLayout), or the model's lens parts when known.

import * as THREE from 'three';
import { groundQuad, groundMatrix } from './car-shadow.js';
import { state as look } from './realism.js';

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** How far the headlights and tail lights are on (0-1) for the night signal (env.js: 0 day, 1 night). */
export function headlightLevel(night) {
  return smooth(0.015, 0.1, night ?? 0);
}

// Colors × intensity (scene-linear; the bloom picks up what is bright).
const HEAD = [1.0, 0.9, 0.74], HEAD_I = 7;
const TAIL = [1.0, 0.035, 0.018], TAIL_I = 1.8;
const BRAKE_I = 5.5; // tail lamps braking (added to TAIL_I)
const STOP_I = 4.5; // the third brake light
const REV = [0.92, 0.95, 1.0], REV_I = 3.2;
const BEAM = [1.0, 0.86, 0.66], BEAM_I = 0.17;
const POOL_RED_I = 0.1, POOL_BRAKE_I = 0.22, POOL_REV_I = 0.22;
const STREAK_I = 0.11; // reflection streaks on a wet road, times the lamp
const SIZE = { head: 0.8, tail: 0.6, stop: 0.4, rev: 0.5 };
const BEAM_LEN = 20, BEAM_W = 7.5;
const RANGE = 320; // m: lamps farther away are not drawn

// ---- textures (built once) ----------------------------------------------------------------------

// Half float: the faint halos are multiplied by bright lamp intensities, and 8-bit steps showed as rings.
function dataTexture(w, h, fn) {
  const data = new Uint16Array(w * h * 4);
  const one = THREE.DataUtils.toHalfFloat(1);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = (j * w + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = one;
      data[k + 3] = THREE.DataUtils.toHalfFloat(Math.min(1, Math.max(0, fn((i + 0.5) / w, (j + 0.5) / h))));
    }
  }
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

let textures = null;
function lightTextures() {
  if (textures) return textures;
  textures = {
    // A lamp: a hot core about the size of the lens (bright enough to saturate and bloom) and a
    // faint halo, as light scattered in the air and the lens.
    glow: dataTexture(64, 64, (u, v) => {
      const r = Math.hypot(u - 0.5, v - 0.5) * 2;
      return (Math.exp(-((r / 0.17) ** 2)) + 0.024 * Math.exp(-((r / 0.42) ** 2)) + 0.008 * Math.exp(-r / 0.3)) * (1 - smooth(0.75, 1, r));
    }),
    // Low beams on the road, u across (0.5 the car's middle, below 0.5 its right), v ahead (0 at the bumper).
    beam: dataTexture(64, 128, (u, v) => {
      const d = v * BEAM_LEN, x = (u - 0.5) * BEAM_W;
      const along = (1 - Math.exp(-((d / 3) ** 2))) * Math.exp(-d / 6) * 2.3;
      const sigma = 0.5 + 0.14 * d;
      const c = -0.035 * d; // right-hand traffic: the right side lit a little farther
      let across = 0;
      for (const s of [-0.75, 0.75]) across += 0.5 * Math.exp(-(((x - c - s * Math.max(0, 1 - d / 6)) / sigma) ** 2));
      return along * across * (1 - smooth(0.82, 1, v)) * (1 - smooth(0.4, 0.5, Math.abs(u - 0.5)));
    }),
    // A soft round (stretched: oval) pool.
    soft: dataTexture(32, 64, (u, v) => {
      const r = Math.hypot((u - 0.5) * 2, (v - 0.5) * 2);
      return Math.exp(-4.2 * r * r) * (1 - smooth(0.75, 1, r));
    }),
  };
  return textures;
}

function additive(map, name) {
  const m = new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, fog: false, toneMapped: false, blending: THREE.AdditiveBlending });
  m.name = name;
  return m;
}

let mats = null;
let users = 0;
function materials() {
  if (mats) return mats;
  const t = lightTextures();
  mats = { glow: additive(t.glow, 'car lamp glow'), beam: additive(t.beam, 'car headlight beam'), soft: additive(t.soft, 'car light pool') };
  for (const m of [mats.beam, mats.soft]) {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -2;
    m.polygonOffsetUnits = -2;
  }
  return mats;
}

// ---- lamp places --------------------------------------------------------------------------------

/**
 * Where a car's lamps are, in its nose frame (+Z the nose, +Y up, +X its left; meters), from its
 * box there (Box3 or { min, max }): { head: [[x, y, z] ×2], tail: [...], stop: [x, y, z], rev:
 * [...], front, rear (z of the bumpers), width }. lens (optional): { head: [[x,y,z]...], tail: [...] }
 * found on the model itself (car-paint.js), used where present.
 */
export function lampLayout(box, lens = null) {
  if (lens) {
    // Lens places that make sense (head lamps in the front half, the others in the back half), else the box's.
    const half = (k, sign) => lens[k]?.length >= 2 && lens[k].every((p) => sign * (p[2] - (box.min.z + box.max.z) / 2) > 0.15 * (box.max.z - box.min.z));
    lens = { head: half('head', 1) ? lens.head : null, tail: half('tail', -1) ? lens.tail : null, rev: half('rev', -1) ? lens.rev : null };
  }
  const { min, max } = box;
  const W = max.x - min.x, H = max.y - min.y, cx = (min.x + max.x) / 2, y0 = min.y;
  const zf = max.z, zr = min.z;
  const pair = (x, y, z) => [[cx + x, y0 + y, z], [cx - x, y0 + y, z]];
  return {
    head: lens?.head?.length >= 2 ? lens.head : pair(0.355 * W, 0.43 * H, zf - 0.14),
    tail: lens?.tail?.length >= 2 ? lens.tail : pair(0.37 * W, 0.57 * H, zr + 0.1),
    stop: [cx, y0 + 0.76 * H, zr + 0.45],
    rev: lens?.rev ?? pair(0.2 * W, 0.5 * H, zr + 0.06),
    front: zf,
    rear: zr,
    width: W,
  };
}

// Lamp roles of car-paint.js: whole parts (part.role, material.userData.carRole) or, in merged
// geometry, per vertex (attribute pbr, w = ROLE_CODE / 16: 7 headlight, 8 taillight, 10 reverse).
const LAMP_ROLES = { headlight: 'head', taillight: 'tail', reverse: 'rev' };
const LAMP_CODES = { 7: 'head', 8: 'tail', 10: 'rev' };
const _lv = new THREE.Vector3();

/**
 * The lenses of a car model from its parts ([{ geometry, material, matrix, role? }]), in its nose
 * frame: { head, tail, rev } each [[x, y, z] left, right] or missing. back: the model faces -Z
 * (turned to the nose frame here); cx: the car's middle across. Each lamp sits at its lens
 * triangles' middle, at the front (head) or back (the others) of the lens. Null if none are tagged.
 */
export function lensFromParts(parts, { back = false, cx = 0 } = {}) {
  const acc = {}; // kind -> [side 0, side 1] of { x, y, z, n, ext }
  let any = false;
  for (const part of parts ?? []) {
    const g = part.geometry, pos = g?.attributes?.position;
    if (!pos) continue;
    const whole = LAMP_ROLES[part.role ?? part.material?.userData?.carRole] ?? null;
    const pbr = whole ? null : g.attributes.pbr;
    if (!whole && !pbr) continue;
    const m = part.matrix && !part.matrix.equals?.(IDENTITY4) ? part.matrix : null;
    for (let i = 0; i < pos.count; i++) {
      const kind = whole ?? LAMP_CODES[Math.round(pbr.getW(i) * 16)];
      if (!kind) continue;
      _lv.fromBufferAttribute(pos, i);
      if (m) _lv.applyMatrix4(m);
      if (back) (_lv.x = -_lv.x), (_lv.z = -_lv.z);
      const sides = (acc[kind] ??= [null, null]);
      const s = (sides[_lv.x >= (back ? -cx : cx) ? 0 : 1] ??= { x: 0, y: 0, z: 0, n: 0, ext: kind === 'head' ? -Infinity : Infinity });
      s.x += _lv.x;
      s.y += _lv.y;
      s.z += _lv.z;
      s.n++;
      s.ext = kind === 'head' ? Math.max(s.ext, _lv.z) : Math.min(s.ext, _lv.z);
      any = true;
    }
  }
  if (!any) return null;
  const out = {};
  for (const [kind, sides] of Object.entries(acc)) {
    if (!sides[0] || !sides[1] || sides[0].n < 3 || sides[1].n < 3) continue;
    out[kind] = sides.map((s) => [s.x / s.n, s.y / s.n, s.ext * 0.6 + (s.z / s.n) * 0.4]);
  }
  return out;
}
const IDENTITY4 = new THREE.Matrix4();

// ---- drawing ------------------------------------------------------------------------------------

const _p = new THREE.Vector3(), _f = new THREE.Vector3(), _v = new THREE.Vector3();

export class CarLights {
  /** parent: where they are drawn (world space); capacity: the most cars at once. */
  constructor(parent, capacity) {
    const M = materials();
    users++;
    this.parent = parent;
    this.capacity = capacity;
    const make = (geometry, material, n, order) => {
      const mesh = new THREE.InstancedMesh(geometry, material, n);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.castShadow = mesh.receiveShadow = false;
      mesh.renderOrder = order;
      mesh.raycast = () => {}; // light, not a thing to hit or pick
      mesh.userData.cap = n;
      mesh.userData.n = 0;
      parent.add(mesh);
      return mesh;
    };
    // Ground light first (renderOrder 1, as the street lamps' pools), then the contact shadows
    // (car-shadow.js, 2), then the lamps themselves.
    this.beams = make(groundQuad(), M.beam, capacity, 1);
    this.pools = make(groundQuad(), M.soft, capacity * 7, 1);
    this.glows = make(new THREE.PlaneGeometry(1, 1), M.glow, capacity * 7, 3);
    this.beams.name = 'car headlight beams';
    this.pools.name = 'car light pools';
    this.glows.name = 'car lamp glows';
    this.cam = new THREE.Vector3();
    this.level = 0;
    this.wet = 0;
  }

  /** Start of a frame. cam: camera position; night: env night (0-1), which sets this.level (headlights on, 0-1). */
  begin(cam, night) {
    this.cam.copy(cam);
    this.level = headlightLevel(night);
    // A wet road mirrors the lamps; a dry one only faintly.
    this.wetness = Math.min(1, Math.max(0, look.wetness ?? 0));
    this.wet = 0.12 * this.level + 0.88 * this.wetness;
    // Light on the road shows where it is dark: by day a brake light does not light up the asphalt.
    this.dark = 0.08 + 0.92 * this.level;
    this.beams.userData.n = this.pools.userData.n = this.glows.userData.n = 0;
  }

  /**
   * One car. m: its nose frame in the world (+Z the nose, origin on the ground; may carry a scale
   * as cars grow in); L: its lampLayout; ground: the road's height under it; s: { head (headlights
   * and tail lights, 0-1: this.level for cars that switch them on at dusk), brake (0-1), reverse
   * (0-1), fade (0-1) }.
   */
  add(m, L, ground, s) {
    const fade = s.fade ?? 1;
    const head = (s.head ?? this.level) * fade, tail = head;
    const brake = (s.brake ?? 0) * fade, rev = (s.reverse ?? 0) * fade;
    if (head < 0.01 && brake < 0.01 && rev < 0.01) return;
    const e = m.elements, cam = this.cam;
    if ((e[12] - cam.x) ** 2 + (e[14] - cam.z) ** 2 > RANGE * RANGE) return;
    const scale = Math.hypot(e[8], e[9], e[10]) || 1;
    _f.set(e[8], e[9], e[10]).divideScalar(scale); // the nose's direction
    let ax = _f.x, az = _f.z;
    const an = Math.hypot(ax, az);
    const flat = an > 0.3; // on its wheels, more or less (no beams or pools from a car on its side)
    if (flat) (ax /= an), (az /= an);
    const groundOk = flat && e[13] - ground < 1.2;

    // Headlights: glows, beam on the road, reflections.
    if (head > 0.01) {
      for (const p of L.head) this.#lamp(m, p, 1, HEAD, HEAD_I * head, SIZE.head, 1, ground, groundOk);
      if (groundOk) {
        const zc = L.front - 0.5 + BEAM_LEN / 2;
        _p.set(0, 0, zc).applyMatrix4(m);
        // (a wet road scatters less of it back: it mirrors it away)
        this.#ground(this.beams, _p.x, ground + 0.035, _p.z, ax, az, BEAM_W * scale, BEAM_LEN * scale, BEAM, BEAM_I * head * (1 - 0.4 * this.wetness));
      }
    }
    // Tail lights and brake lights (the same lamps, brighter), the third brake light.
    // (brake lights a little brighter by day, where they must stand out against sunlit paint)
    const red = TAIL_I * tail + BRAKE_I * brake * (1.6 - 0.6 * this.level);
    if (red > 0.02) {
      for (const p of L.tail) this.#lamp(m, p, -1, TAIL, red, SIZE.tail * (1 + 0.25 * brake), 1.2, ground, groundOk);
      if (brake > 0.02) this.#lamp(m, L.stop, -1, TAIL, STOP_I * brake, SIZE.stop, 0, ground, false);
      if (groundOk) {
        // (behind the bumper only: under the car the body would hide that light)
        _p.set(0, 0, L.rear - 1.55).applyMatrix4(m);
        this.#ground(this.pools, _p.x, ground + 0.03, _p.z, ax, az, (L.width + 0.6) * scale, 3.1 * scale, TAIL, (POOL_RED_I * tail + POOL_BRAKE_I * brake) * this.dark);
      }
    }
    // Reversing lights.
    if (rev > 0.02) {
      for (const p of L.rev) this.#lamp(m, p, -1, REV, REV_I * rev, SIZE.rev, 1, ground, groundOk);
      if (groundOk) {
        _p.set(0, 0, L.rear - 2.2).applyMatrix4(m);
        this.#ground(this.pools, _p.x, ground + 0.03, _p.z, ax, az, 3.4 * scale, 5 * scale, REV, POOL_REV_I * rev * this.dark);
      }
    }
  }

  /**
   * A lamp at p (nose frame) facing dir (+1 ahead, -1 behind): its glow toward the camera and, on
   * the road, its reflection (k: how strongly the lamp's light shows there).
   */
  #lamp(m, p, dir, rgb, I, size, k, ground, reflect) {
    const g = this.glows;
    if (g.userData.n >= g.userData.cap) return;
    _p.set(p[0], p[1], p[2]).applyMatrix4(m);
    const cam = this.cam;
    _v.subVectors(cam, _p);
    const d = _v.length() || 1;
    _v.divideScalar(d);
    // Seen from in front of the lamp only, brightest head-on.
    const facing = dir * _f.dot(_v);
    const vis = smooth(-0.12, 0.42, facing);
    if (vis <= 0.002) return;
    const on = I * vis * (dir > 0 ? 0.22 + 0.78 * Math.max(0, facing) ** 3 : 0.45 + 0.55 * Math.max(0, facing) ** 2);
    // At least a few pixels wide far away (brightness spread over the larger quad).
    const s = Math.max(size, d * 0.0125);
    const bright = on * (size / s) ** 0.7;
    // Just in front of the lamp, toward the camera (clear of the body it is set in).
    const off = Math.min(0.32, d * 0.5);
    const x = _p.x + _v.x * off, y = _p.y + _v.y * off, z = _p.z + _v.z * off;
    // Facing the camera: z axis toward it, x level.
    let xx = _v.z, xz = -_v.x;
    const xn = Math.hypot(xx, xz);
    if (xn < 1e-4) (xx = 1), (xz = 0);
    else (xx /= xn), (xz /= xn);
    // y = z × x
    const yx = _v.y * xz, yy = _v.z * xx - _v.x * xz, yz = -_v.y * xx;
    const i = g.userData.n++, a = g.instanceMatrix.array, o = i * 16;
    a[o] = xx * s; a[o + 1] = 0; a[o + 2] = xz * s; a[o + 3] = 0;
    a[o + 4] = yx * s; a[o + 5] = yy * s; a[o + 6] = yz * s; a[o + 7] = 0;
    a[o + 8] = _v.x * s; a[o + 9] = _v.y * s; a[o + 10] = _v.z * s; a[o + 11] = 0;
    a[o + 12] = x; a[o + 13] = y; a[o + 14] = z; a[o + 15] = 1;
    const c = g.instanceColor.array;
    c[i * 3] = rgb[0] * bright;
    c[i * 3 + 1] = rgb[1] * bright;
    c[i * 3 + 2] = rgb[2] * bright;

    // Its reflection on the road: where the line from the camera to the lamp's mirror image meets
    // the ground, stretched toward the camera (more the flatter the view: a long streak at street
    // level, a short blob from above). About as narrow as the lamp, and on screen about five times
    // as long as wide.
    if (!reflect || !k || this.wet < 0.05) return;
    const hc = cam.y - ground, hl = _p.y - ground;
    if (hc < 0.2 || hl < 0.05) return;
    const dx = _p.x - cam.x, dz = _p.z - cam.z;
    const D = Math.hypot(dx, dz);
    if (D < 1) return;
    const t = hc / (hc + hl);
    const rx = cam.x + dx * t, rz = cam.z + dz * t;
    const dR = D * t;
    const sin = hc / Math.hypot(hc, dR);
    const wid = Math.max(0.24 * size / 0.6, d * 0.003);
    const len = Math.min(45, D * 0.9, Math.max(0.8, (5 * wid) / Math.max(sin, 0.01)));
    const strength = on * STREAK_I * k * this.wet * (0.45 + 0.55 * (1 - sin)) * (size / s) ** 0.5;
    this.#ground(this.pools, rx, ground + 0.03, rz, dx / D, dz / D, wid, len, rgb, strength);
  }

  /** A quad of light flat on the ground. */
  #ground(mesh, x, y, z, ax, az, width, length, rgb, I) {
    if (I < 0.003 || mesh.userData.n >= mesh.userData.cap) return;
    const i = mesh.userData.n++;
    groundMatrix(mesh.instanceMatrix.array, i * 16, x, y, z, ax, az, width, length);
    const c = mesh.instanceColor.array;
    c[i * 3] = rgb[0] * I;
    c[i * 3 + 1] = rgb[1] * I;
    c[i * 3 + 2] = rgb[2] * I;
  }

  /** End of the frame: upload what was added. */
  end() {
    for (const mesh of [this.beams, this.pools, this.glows]) {
      const n = mesh.userData.n;
      mesh.count = n;
      mesh.visible = n > 0;
      if (!n) continue;
      mesh.instanceMatrix.clearUpdateRanges();
      mesh.instanceMatrix.addUpdateRange(0, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor.clearUpdateRanges();
      mesh.instanceColor.addUpdateRange(0, n * 3);
      mesh.instanceColor.needsUpdate = true;
    }
  }

  dispose() {
    for (const mesh of [this.beams, this.pools, this.glows]) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.dispose();
    }
    if (--users === 0) {
      for (const m of Object.values(mats ?? {})) m.dispose();
      mats = null;
    }
  }
}
