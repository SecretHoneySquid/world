// Contact shadows under cars: a soft dark patch on the ground under each car's footprint, darkest
// under the body and at the four tyres. It grounds a car where the sun's shadow is soft, long or
// missing (dusk, night, overcast, the far end of the shadow box) and adds the dark gap under the
// body that the shadow map is too coarse for by day.
//
// One instanced quad per car, flat on the ground under it, turned with its heading. The quad
// darkens what is already drawn there (blending: dst × (1 − darkness)), so wet roads, their
// reflections and the lamp pools under a car go dark too; drawn after the light pools (renderOrder).
// A car lifted off the ground (thrown, jumping) gets a fainter, wider patch, and none above ~1.6 m.
//
// Users: traffic.js (the city's traffic), city.js (parked cars), vehicles.js (drivable cars). Each
// keeps a CarShadows and calls begin() / add() per car / end() once a frame.

import * as THREE from 'three';

// The texture's footprint: a car of BASE_W × BASE_L meters inside a quad MARGIN wider on each side.
const BASE_W = 1.8, BASE_L = 4.5, MARGIN = 0.5;
const QW = BASE_W + 2 * MARGIN, QL = BASE_L + 2 * MARGIN;
const STRENGTH_DAY = 0.72, STRENGTH_NIGHT = 0.86; // darkness at the core (1 = black)
const LIFT_GONE = 1.6; // m above the ground: no contact shadow
const FAR = 220; // m from the camera: faded out by here

let texture = null;

/** Darkness (0-1) under a car of BASE_W × BASE_L at (x, z) meters from its middle. */
function darkness(x, z) {
  // Rounded-rectangle footprint, soft edges (signed distance, meters outside the body).
  const r = 0.55;
  const qx = Math.abs(x) - (BASE_W / 2 - r), qz = Math.abs(z) - (BASE_L / 2 - r);
  const d = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - r;
  // Full a little inside the body's edge, still dark right at it (seen in the gap under a bumper),
  // gone 0.45 m outside.
  const t = Math.min(1, Math.max(0, (d + 0.25) / 0.7));
  const body = 1 - t * t * (3 - 2 * t);
  // The tyres: where the car touches the road it is darkest.
  let tyres = 0;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const dx = (x - sx * 0.74) / 0.26, dz = (z - sz * 1.38) / 0.36;
    tyres = Math.max(tyres, Math.exp(-(dx * dx + dz * dz)));
  }
  return Math.min(1, 0.86 * body + 0.35 * tyres * (0.4 + 0.6 * body));
}

/** The shared darkness map: rgb = darkness, mipmapped (it is seen at grazing angles). */
function shadowTexture() {
  if (texture) return texture;
  const w = 64, h = 128;
  const data = new Uint8Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const x = ((i + 0.5) / w - 0.5) * QW, z = ((j + 0.5) / h - 0.5) * QL;
      const v = Math.round(255 * darkness(x, z));
      const k = (j * w + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = v;
      data[k + 3] = 255;
    }
  }
  texture = new THREE.DataTexture(data, w, h);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

/** A 1 × 1 quad flat on the ground (normal up), u across (x), v along (z). */
export function groundQuad() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 0, -0.5], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 0, 1, 1, 1, 1, 0], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

/**
 * The matrix of a ground quad at (x, y, z), its length along the unit direction (ax, az), width
 * across it. out: a Float32Array (or array) written at offset o.
 */
export function groundMatrix(out, o, x, y, z, ax, az, width, length) {
  out[o] = az * width; out[o + 1] = 0; out[o + 2] = -ax * width; out[o + 3] = 0;
  out[o + 4] = 0; out[o + 5] = 1; out[o + 6] = 0; out[o + 7] = 0;
  out[o + 8] = ax * length; out[o + 9] = 0; out[o + 10] = az * length; out[o + 11] = 0;
  out[o + 12] = x; out[o + 13] = y; out[o + 14] = z; out[o + 15] = 1;
}

let material = null;
let users = 0;
function shadowMaterial() {
  if (material) return material;
  material = new THREE.MeshBasicMaterial({
    map: shadowTexture(),
    transparent: true,
    depthWrite: false,
    fog: false,
    toneMapped: false,
    // dst × (1 − src): the instance color (darkness × strength) times the map darkens what is there.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.ZeroFactor,
    blendDst: THREE.OneMinusSrcColorFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
  });
  material.name = 'car contact shadow';
  return material;
}

const _p = new THREE.Vector3();

export class CarShadows {
  /** parent: where the quads are drawn (world space); capacity: the most cars at once. */
  constructor(parent, capacity) {
    this.parent = parent;
    this.capacity = capacity;
    this.mesh = new THREE.InstancedMesh(groundQuad(), shadowMaterial(), capacity);
    users++;
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 2; // after the additive light pools (lamps, headlights): they do not reach under a car
    this.mesh.name = 'car contact shadows';
    this.mesh.raycast = () => {}; // a shade on the ground, not a thing to hit or pick
    parent.add(this.mesh);
    this.n = 0;
    this.strength = STRENGTH_DAY;
    this.cam = null;
  }

  /** Start of a frame. night: 0 (day) - 1; cam: the camera position (far ones fade). */
  begin(night = 0, cam = null) {
    this.n = 0;
    this.cam = cam;
    this.strength = STRENGTH_DAY + (STRENGTH_NIGHT - STRENGTH_DAY) * Math.min(1, Math.max(0, night * 2));
  }

  /**
   * A car: its footprint's middle (x, z) on the ground at height `ground`, the unit direction its
   * length points (ax, az), its width and length (m), how far its underside is above the ground
   * (lift, m) and a fade (0-1: cars growing in or shrinking away).
   */
  add(x, ground, z, ax, az, width, length, lift = 0, fade = 1) {
    if (this.n >= this.capacity || lift > LIFT_GONE || fade <= 0.01) return;
    let k = this.strength * fade;
    if (lift > 0.03) k *= Math.max(0, 1 - lift / LIFT_GONE) ** 1.5;
    if (this.cam) {
      const d = Math.hypot(x - this.cam.x, z - this.cam.z);
      if (d > FAR) return;
      k *= Math.min(1, (FAR - d) / 40);
    }
    if (k < 0.01) return;
    const spread = 1 + Math.max(0, lift) * 0.5; // a lifted car's shadow is softer and wider
    const i = this.n++;
    // The texture's footprint stretched over this car's.
    groundMatrix(this.mesh.instanceMatrix.array, i * 16, x, ground + 0.025, z, ax, az, width * spread * (QW / BASE_W), length * spread * (QL / BASE_L));
    const c = this.mesh.instanceColor.array;
    c[i * 3] = c[i * 3 + 1] = c[i * 3 + 2] = k;
  }

  /**
   * A car from its world matrix m (any frame whose +Y is up and whose box is known): box in that
   * frame (Box3: min / max), the ground height under it and a fade. The patch lies under the
   * box's middle, along the box's longer horizontal side.
   */
  addBox(m, box, ground, fade = 1) {
    const e = m.elements;
    _p.set((box.min.x + box.max.x) / 2, box.min.y, (box.min.z + box.max.z) / 2).applyMatrix4(m);
    const sx = Math.hypot(e[0], e[1], e[2]), sz = Math.hypot(e[8], e[9], e[10]);
    const w = (box.max.x - box.min.x) * sx, l = (box.max.z - box.min.z) * sz;
    // The long axis projected on the ground (a car on its side or nose still has a footprint).
    let ax = e[8], az = e[10];
    let n = Math.hypot(ax, az);
    if (n < 1e-3 * sz) (ax = -e[2]), (az = e[0]), (n = Math.hypot(ax, az) || 1);
    ax /= n;
    az /= n;
    // How far the lowest corner of the box is above the ground.
    let low = Infinity;
    for (let c = 0; c < 8; c++) {
      const y = e[1] * (c & 1 ? box.max.x : box.min.x) + e[5] * (c & 2 ? box.max.y : box.min.y) + e[9] * (c & 4 ? box.max.z : box.min.z) + e[13];
      if (y < low) low = y;
    }
    this.add(_p.x, ground, _p.z, ax, az, w, l, low - ground, fade);
  }

  /** End of the frame: upload what was added. */
  end() {
    const m = this.mesh, n = this.n;
    m.count = n;
    m.visible = n > 0;
    if (!n) return;
    m.instanceMatrix.clearUpdateRanges();
    m.instanceMatrix.addUpdateRange(0, n * 16);
    m.instanceMatrix.needsUpdate = true;
    m.instanceColor.clearUpdateRanges();
    m.instanceColor.addUpdateRange(0, n * 3);
    m.instanceColor.needsUpdate = true;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
    if (--users === 0) {
      material?.dispose();
      material = null;
    }
  }
}
