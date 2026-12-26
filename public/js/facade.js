// Buildings assembled from a procedural kit (the modular approach of current city games): every piece
// is real geometry placed by the style's grammar on the building's plan (facade-plan.js: tiers,
// floors, window bays, openings), so the damage grid (destruct-building.js) lies on the same lines.
//
// Pieces. Walls with the window openings cut in, reveals (the window's depth), glass with interior
// mapping, stone bases, piers and pilasters, string courses, spandrels (recessed stone or Deco bronze
// panels), cornices (frieze, bed mould, corona), parapets, storefronts, glass lobbies and canopies, Art
// Deco setbacks and crowns, glass curtain walls (mullion fins, slab spandrels), rooftop plant and water
// towers.
//
// Storefronts: storefront-plan.js decides each shop (trade, invented name, sign kind, blade, awning,
// what is on the glass, open late or shuttered at night); here they get their fascia and sign
// (lightbox, channel letters, halo-lit letters, painted board with lamps, neon), blade signs, awnings
// (plain, striped, lettered valance, metal canopies), bulkheads, painted pilasters, doors (leaves,
// stiles, kick plates, push bars or pulls, sidelights, threshold) and shutter boxes. The glass of a
// shop carries its room (storefront.js shopInteriorTSL / SHOP_GLSL: interior, lettering, neon, decals,
// roller shutter); sign quads go to the 'signs' batch with their own attributes (scol, sbg, sinfo).
// Fine pieces repeated thousands of times (window frames and sashes, sills, hoods, spandrel panels,
// cornice brackets) are not merged: buildBuilding registers them as instances of a few shared shapes
// (c.detail), which city.js draws instanced near the camera only.
//
// Level of detail: near (city.js) the merged pieces plus the instanced detail; middle distance the
// merged pieces; far a box per tier whose shader draws the windows (impostorQuads, impostor material),
// which also casts the building's shadows (an inset box: the detailed pieces cast none).
//
// Weathering is baked per vertex (attribute `wgrime`: x darkening / ambient occlusion, y streak mask,
// z per-building tint) and finished in the wall shader: grime at the foot of walls, dark corners in
// the reveals, rain streaks under sills and ledges, tone variation across walls and buildings.
//
// Random draws: buildBuilding uses c.rand, a stream of its own per building (city.js seeds it from
// one draw of the city's shared stream), so street props never depend on what the facades draw.

import * as THREE from 'three';
import { FLOOR_H, CURB_H } from './city-layout.js';
import { BUILDING_STYLES, TEXTURE_TILE, TEXTURE_TONE, lookOf, paintOf, PAINTS } from './city-styles.js';
import { buildingPlan, planOpenings, isAttic, inBase, hashUnit } from './facade-plan.js';
import { GPU } from './gpu.js';
import { loadTexture } from './assets.js';
import { wet, crisp, ANISOTROPY } from './realism.js';
import { shopFronts, shopFamily, SHOPS, TRADES, NEON_COLORS } from './storefront-plan.js';
import { packShop, packLobby, shopInteriorTSL, SHOP_GLSL, shopUniforms } from './storefront.js';
import { roofPlan } from './roof-plan.js';
import { drawRoofPlan, roofImpostorBoxes, roofTop, roofInfo } from './roof-kit.js';

// WebGPURenderer ignores onBeforeCompile, so under GPU.on the glass, the walls and the signs are node
// materials (TSL) instead. The WebGPU build is only loaded then.
const WEBGPU = GPU.on ? await import('three/webgpu') : null;

// ---- geometry batches (typed, growing) ------------------------------------------------------------

class Grow {
  constructor(Type, n) {
    this.Type = Type;
    this.a = new Type(n);
    this.n = 0;
  }

  room(k) {
    if (this.n + k <= this.a.length) return this.a;
    const b = new this.Type(Math.max(this.a.length * 2, this.n + k));
    b.set(this.a.subarray(0, this.n));
    return (this.a = b);
  }

  get length() {
    return this.n;
  }

  out() {
    return this.a.slice(0, this.n);
  }
}

export class Batch {
  constructor() {
    this.P = new Grow(Float32Array, 3072);
    this.N = new Grow(Float32Array, 3072);
    this.T = new Grow(Float32Array, 2048);
    this.I = new Grow(Uint32Array, 1536);
    this.vc = 0;
  }

  get vertexCount() {
    return this.vc;
  }

  get indexCount() {
    return this.I.n;
  }

  /** (pos.length / 3 and idx.length as the plain-array batches had.) */
  get pos() {
    return { length: this.vc * 3 };
  }

  get idx() {
    return { length: this.I.n };
  }

  /** Quad a-b-c-d (around the edge); winding is fixed to face n. uvs: [[u, v] x 4]. */
  quad(a, b, c, d, n, uvs) {
    const i = this.vc;
    const P = this.P.room(12), N = this.N.room(12), T = this.T.room(8), I = this.I.room(6);
    let o = this.P.n;
    for (const p of [a, b, c, d]) (P[o++] = p[0]), (P[o++] = p[1]), (P[o++] = p[2]);
    o = this.N.n;
    for (let k = 0; k < 4; k++) (N[o++] = n[0]), (N[o++] = n[1]), (N[o++] = n[2]);
    o = this.T.n;
    for (const t of uvs) (T[o++] = t[0]), (T[o++] = t[1]);
    this.P.n += 12;
    this.N.n += 12;
    this.T.n += 8;
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = d[0] - a[0], e2y = d[1] - a[1], e2z = d[2] - a[2];
    const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
    o = this.I.n;
    if (cx * n[0] + cy * n[1] + cz * n[2] >= 0) (I[o] = i), (I[o + 1] = i + 1), (I[o + 2] = i + 2), (I[o + 3] = i), (I[o + 4] = i + 2), (I[o + 5] = i + 3);
    else (I[o] = i), (I[o + 1] = i + 2), (I[o + 2] = i + 1), (I[o + 3] = i), (I[o + 4] = i + 3), (I[o + 5] = i + 2);
    this.I.n += 6;
    this.vc += 4;
    this.extra(a, b, c, d);
    if (this.va) {
      for (const at of this.va.values()) {
        const k = at.value.length, A = at.g.room(4 * k);
        let o = at.g.n;
        for (let v = 0; v < 4; v++) for (let j = 0; j < k; j++) A[o++] = at.value[j];
        at.g.n = o;
      }
    }
  }

  /** Per-vertex attributes of subclasses. */
  extra() {}

  /**
   * A per-vertex attribute of its own (name, values) for the quads added from now on; quads added
   * before it was first set get zeros.
   */
  setAttr(name, value) {
    this.va ??= new Map();
    let at = this.va.get(name);
    if (!at) {
      at = { g: new Grow(Float32Array, Math.max(64, (this.vc + 64) * value.length)), value };
      at.g.room(this.vc * value.length);
      at.g.n = this.vc * value.length;
      this.va.set(name, at);
    }
    at.value = value;
  }

  /** Vertical wall from (x1,z1) to (x2,z2), outward normal n, UVs in texture tiles. */
  wall(x1, z1, x2, z2, y0, h, n, tile, uOff = 0) {
    const len = Math.hypot(x2 - x1, z2 - z1);
    const u0 = uOff, u1 = uOff + len / tile, v0 = 0, v1 = h / tile;
    this.quad([x1, y0, z1], [x2, y0, z2], [x2, y0 + h, z2], [x1, y0 + h, z1], n, [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
  }

  /** Horizontal rectangle at height y facing up (or down), world-space UVs. */
  top(x1, z1, x2, z2, y, tile, down = false) {
    this.quad([x1, y, z1], [x2, y, z1], [x2, y, z2], [x1, y, z2], [0, down ? -1 : 1, 0], [[x1 / tile, z1 / tile], [x2 / tile, z1 / tile], [x2 / tile, z2 / tile], [x1 / tile, z2 / tile]]);
  }

  /** Axis-aligned box without a bottom. */
  box(x1, z1, x2, z2, y0, h, tile) {
    this.top(x1, z1, x2, z2, y0 + h, tile);
    this.wall(x1, z2, x2, z2, y0, h, [0, 0, 1], tile);
    this.wall(x2, z1, x1, z1, y0, h, [0, 0, -1], tile);
    this.wall(x2, z2, x2, z1, y0, h, [1, 0, 0], tile);
    this.wall(x1, z1, x1, z2, y0, h, [-1, 0, 0], tile);
  }

  /** Vertical cylinder side + top cap. */
  cylinder(cx, cz, y0, r, h, segs, tile) {
    for (let k = 0; k < segs; k++) {
      const a0 = (k / segs) * Math.PI * 2, a1 = ((k + 1) / segs) * Math.PI * 2;
      const p0 = [cx + Math.cos(a0) * r, cz + Math.sin(a0) * r], p1 = [cx + Math.cos(a1) * r, cz + Math.sin(a1) * r];
      const am = (a0 + a1) / 2;
      const u0 = (a0 * r) / tile, u1 = (a1 * r) / tile;
      this.quad([p0[0], y0, p0[1]], [p1[0], y0, p1[1]], [p1[0], y0 + h, p1[1]], [p0[0], y0 + h, p0[1]], [Math.cos(am), 0, Math.sin(am)], [[u0, 0], [u1, 0], [u1, h / tile], [u0, h / tile]]);
    }
  }

  /** Cone roof (as thin quads meeting at the apex). */
  cone(cx, cz, y0, r, h, segs, tile) {
    for (let k = 0; k < segs; k++) {
      const a0 = (k / segs) * Math.PI * 2, a1 = ((k + 1) / segs) * Math.PI * 2, am = (a0 + a1) / 2;
      const apex = [cx, y0 + h, cz];
      const n = [Math.cos(am) * h, r, Math.sin(am) * h];
      const l = Math.hypot(...n);
      this.quad([cx + Math.cos(a0) * r, y0, cz + Math.sin(a0) * r], [cx + Math.cos(a1) * r, y0, cz + Math.sin(a1) * r], apex, apex, n.map((v) => v / l), [[0, 0], [r / tile, 0], [r / tile, h / tile], [0, h / tile]]);
    }
  }

  /** Four-sided pyramid over a rectangle (Deco crowns). */
  pyramid(x1, z1, x2, z2, y0, h, tile) {
    const apex = [(x1 + x2) / 2, y0 + h, (z1 + z2) / 2];
    const corners = [[x1, z2], [x2, z2], [x2, z1], [x1, z1]];
    for (let k = 0; k < 4; k++) {
      const [ax, az] = corners[k], [bx, bz] = corners[(k + 1) % 4];
      const mx = (ax + bx) / 2 - apex[0], mz = (az + bz) / 2 - apex[2];
      const ml = Math.hypot(mx, mz) || 1;
      const n = [(mx / ml) * h, ml, (mz / ml) * h];
      const l = Math.hypot(...n);
      const w = Math.hypot(bx - ax, bz - az);
      this.quad([ax, y0, az], [bx, y0, bz], apex, apex, n.map((v) => v / l), [[0, 0], [w / tile, 0], [w / 2 / tile, Math.hypot(ml, h) / tile], [w / 2 / tile, Math.hypot(ml, h) / tile]]);
    }
  }

  attributes(g) {
    g.setAttribute('position', new THREE.BufferAttribute(this.P.out(), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.N.out(), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(this.T.out(), 2));
    for (const [name, at] of this.va ?? []) g.setAttribute(name, new THREE.BufferAttribute(at.g.out(), at.value.length));
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    this.attributes(g);
    g.setIndex(new THREE.BufferAttribute(this.vc > 65535 ? this.I.out() : Uint16Array.from(this.I.a.subarray(0, this.I.n)), 1));
    g.computeBoundingSphere();
    return g;
  }

  get empty() {
    return this.I.n === 0;
  }
}

/** Per-vertex colored quads (awnings, frames, metal). */
export class ColorBatch extends Batch {
  constructor() {
    super();
    this.C = new Grow(Float32Array, 3072);
    this.current = new THREE.Color(1, 1, 1); // color for quads added through generic helpers
  }

  extra() {
    const C = this.C.room(12);
    let o = this.C.n;
    for (let k = 0; k < 4; k++) (C[o++] = this.current.r), (C[o++] = this.current.g), (C[o++] = this.current.b);
    this.C.n += 12;
  }

  cquad(a, b, c, d, n, color) {
    this.current = color;
    this.quad(a, b, c, d, n, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  }

  attributes(g) {
    super.attributes(g);
    g.setAttribute('color', new THREE.BufferAttribute(this.C.out(), 3));
  }
}

/**
 * Textured walls with baked weathering: attribute wgrime (x darkening, y streak mask, z tint).
 * aoY0: the foot of the building (darker toward it); tint: the building's own shade; streak: the
 * streak mask for quads added now, a number or { y0, y1, a0, a1 } (from a0 at y0 to a1 at y1); vao:
 * extra darkening per corner of the next quad (reveals: darker toward the glass).
 */
export class WallBatch extends Batch {
  constructor() {
    super();
    this.G = new Grow(Float32Array, 3072);
    this.aoY0 = -1e9;
    this.tint = 0;
    this.streak = 0;
    this.vao = null;
  }

  extra(a, b, c, d) {
    const G = this.G.room(12);
    let o = this.G.n;
    const s = this.streak, vao = this.vao;
    let k = 0;
    for (const p of [a, b, c, d]) {
      const h = p[1] - this.aoY0;
      let ao = h < 3.4 ? 0.5 * (1 - Math.max(0, h) / 3.4) ** 1.5 : 0;
      if (vao) ao += vao[k];
      const st = typeof s === 'number' ? s : s.a0 + (s.a1 - s.a0) * Math.min(1, Math.max(0, (p[1] - s.y0) / (s.y1 - s.y0 || 1)));
      G[o++] = Math.min(1, ao);
      G[o++] = st;
      G[o++] = this.tint;
      k++;
    }
    this.G.n += 12;
    this.vao = null;
  }

  attributes(g) {
    super.attributes(g);
    g.setAttribute('wgrime', new THREE.BufferAttribute(this.G.out(), 3));
  }
}

/** Window glass quads with the attributes the interior shader needs. */
export class GlassBatch extends Batch {
  constructor() {
    super();
    this.A = new Grow(Float32Array, 16384);
  }

  /**
   * kind: 0 window, 1 shop, 2 lobby, 3 door, 4 rollup door. flags: room type (0 home, 1 office, 2 shop)
   * + 10 when the frame and sash bars are geometry everywhere (curtain walls: no painted bars) +
   * 100 x the far bar pattern (WINDOW_TYPES mull: 1 hung, 2 chicago, 3 cross, 4 slider, 5 ribbon, 6 grid).
   * frame: bar color (curtain walls: the glass tint). room: shop panes, [x0, x1] the shop's room across
   * (m from the pane's left edge), carried in wtan.y and wnorm.y (0 on every other pane).
   */
  pane(f, u0, u1, y0, y1, depth, kind, seed, frame, roomDepth, flags = 0, room = null) {
    this.paneInfo = [u1 - u0, y1 - y0, seed, kind, roomDepth, flags, f.dir[0], f.dir[1], f.n[0], f.n[1], frame.r, frame.g, frame.b, room ? room[0] : 0, room ? room[1] : 0];
    this.quad(f.p(u0, y0, -depth), f.p(u1, y0, -depth), f.p(u1, y1, -depth), f.p(u0, y1, -depth), f.n3, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  }

  extra() {
    // Per vertex: wuv 2, wsize 2, wdata 4, wtan 3, wnorm 3, wframe 3 = 17 floats.
    const A = this.A.room(68);
    let o = this.A.n;
    const [w, h, seed, kind, depth, flags, dx, dz, nx, nz, r, g, b, rx0, rx1] = this.paneInfo;
    const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
    for (let k = 0; k < 4; k++) {
      A[o++] = uvs[k * 2]; A[o++] = uvs[k * 2 + 1];
      A[o++] = w; A[o++] = h;
      A[o++] = seed; A[o++] = kind; A[o++] = depth; A[o++] = flags;
      A[o++] = dx; A[o++] = rx0; A[o++] = dz;
      A[o++] = nx; A[o++] = rx1; A[o++] = nz;
      A[o++] = r; A[o++] = g; A[o++] = b;
    }
    this.A.n += 68;
  }

  attributes(g) {
    super.attributes(g);
    const n = this.vc, A = this.A.a;
    const pick = (off, size) => {
      const out = new Float32Array(n * size);
      for (let v = 0; v < n; v++) for (let k = 0; k < size; k++) out[v * size + k] = A[v * 17 + off + k];
      return new THREE.BufferAttribute(out, size);
    };
    g.setAttribute('wuv', pick(0, 2));
    g.setAttribute('wsize', pick(2, 2));
    g.setAttribute('wdata', pick(4, 4));
    g.setAttribute('wtan', pick(8, 3));
    g.setAttribute('wnorm', pick(11, 3));
    g.setAttribute('wframe', pick(14, 3));
  }
}

/** Far impostor boxes: uv in meters (u along the side from the first window bay, v up), ia, ib (see impostorQuads). */
export class ImpostorBatch extends Batch {
  constructor() {
    super();
    this.X = new Grow(Float32Array, 8192);
    this.info = [0, 0, 0, 0, 0, 0, 0, 0];
  }

  extra() {
    const X = this.X.room(32);
    let o = this.X.n;
    for (let k = 0; k < 4; k++) for (let j = 0; j < 8; j++) X[o++] = this.info[j];
    this.X.n += 32;
  }

  attributes(g) {
    super.attributes(g);
    const n = this.vc, X = this.X.a;
    const ia = new Float32Array(n * 4), ib = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) for (let k = 0; k < 4; k++) (ia[v * 4 + k] = X[v * 8 + k]), (ib[v * 4 + k] = X[v * 8 + 4 + k]);
    g.setAttribute('ia', new THREE.BufferAttribute(ia, 4));
    g.setAttribute('ib', new THREE.BufferAttribute(ib, 4));
  }
}

/** Takes quads and keeps nothing (pieces a pass leaves out). */
export const NO_BATCH = { quad() {}, cquad() {}, pane() {}, wall() {}, top() {}, box() {}, cylinder() {}, cone() {}, pyramid() {}, setAttr() {}, current: new THREE.Color(), streak: 0, vao: null, tint: 0, aoY0: 0 };

// ---- wall frames ----------------------------------------------------------------

/** A wall's local frame: u along the wall, y up, d outward (negative = into the building). */
function wallFrame(ax, az, bx, bz, n) {
  const L = Math.hypot(bx - ax, bz - az);
  const dir = [(bx - ax) / L, (bz - az) / L];
  return {
    L,
    dir,
    n: [n[0], n[2]],
    n3: n,
    p: (u, y, d) => [ax + dir[0] * u + n[0] * d, y, az + dir[1] * u + n[2] * d],
  };
}

/** The frame of a plan side (facade-plan.js). */
const sideFrame = (sd) => wallFrame(sd.ax, sd.az, sd.ax + sd.dir[0] * sd.L, sd.az + sd.dir[1] * sd.L, [sd.nrm[0], 0, sd.nrm[1]]);

function rect(batch, f, u0, u1, y0, y1, tile, uOff, vBase, d = 0) {
  if (u1 - u0 < 0.01 || y1 - y0 < 0.01) return;
  batch.quad(f.p(u0, y0, d), f.p(u1, y0, d), f.p(u1, y1, d), f.p(u0, y1, d), f.n3, [
    [(u0 + uOff) / tile, (y0 - vBase) / tile],
    [(u1 + uOff) / tile, (y0 - vBase) / tile],
    [(u1 + uOff) / tile, (y1 - vBase) / tile],
    [(u0 + uOff) / tile, (y1 - vBase) / tile],
  ]);
}

/** The four inner faces of an opening, darker toward the glass. */
function reveal(batch, f, u0, u1, y0, y1, depth, tile) {
  const up = [0, 1, 0], down = [0, -1, 0];
  const along = [f.dir[0], 0, f.dir[1]], back = [-f.dir[0], 0, -f.dir[1]];
  const t = (a, b) => [a / tile, b / tile];
  const ao = [0.05, 0.4, 0.4, 0.05], aoTop = [0.1, 0.1, 0.5, 0.5];
  batch.vao = ao;
  batch.quad(f.p(u0, y0, 0), f.p(u0, y0, -depth), f.p(u0, y1, -depth), f.p(u0, y1, 0), along, [t(0, y0), t(depth, y0), t(depth, y1), t(0, y1)]);
  batch.vao = ao;
  batch.quad(f.p(u1, y0, 0), f.p(u1, y0, -depth), f.p(u1, y1, -depth), f.p(u1, y1, 0), back, [t(0, y0), t(depth, y0), t(depth, y1), t(0, y1)]);
  batch.vao = aoTop;
  batch.quad(f.p(u0, y1, 0), f.p(u1, y1, 0), f.p(u1, y1, -depth), f.p(u0, y1, -depth), down, [t(u0, 0), t(u1, 0), t(u1, depth), t(u0, depth)]);
  batch.vao = aoTop;
  batch.quad(f.p(u0, y0, 0), f.p(u1, y0, 0), f.p(u1, y0, -depth), f.p(u0, y0, -depth), up, [t(u0, 0), t(u1, 0), t(u1, depth), t(u0, depth)]);
}

/** Box in wall coordinates, protruding from d0 to d1 (no back face). */
function ledge(batch, f, u0, u1, y0, y1, d0, d1, tile, { bottom = true, ends = true } = {}) {
  const t = (a, b) => [a / tile, b / tile];
  batch.quad(f.p(u0, y0, d1), f.p(u1, y0, d1), f.p(u1, y1, d1), f.p(u0, y1, d1), f.n3, [t(u0, y0), t(u1, y0), t(u1, y1), t(u0, y1)]);
  batch.quad(f.p(u0, y1, d0), f.p(u1, y1, d0), f.p(u1, y1, d1), f.p(u0, y1, d1), [0, 1, 0], [t(u0, d0), t(u1, d0), t(u1, d1), t(u0, d1)]);
  if (bottom) batch.quad(f.p(u0, y0, d0), f.p(u1, y0, d0), f.p(u1, y0, d1), f.p(u0, y0, d1), [0, -1, 0], [t(u0, d0), t(u1, d0), t(u1, d1), t(u0, d1)]);
  if (!ends) return;
  batch.quad(f.p(u0, y0, d0), f.p(u0, y0, d1), f.p(u0, y1, d1), f.p(u0, y1, d0), [-f.dir[0], 0, -f.dir[1]], [t(d0, y0), t(d1, y0), t(d1, y1), t(d0, y1)]);
  batch.quad(f.p(u1, y0, d0), f.p(u1, y0, d1), f.p(u1, y1, d1), f.p(u1, y1, d0), [f.dir[0], 0, f.dir[1]], [t(d0, y0), t(d1, y0), t(d1, y1), t(d0, y1)]);
}

/**
 * A wall section [yA, yB] with openings [{ u0, u1, y0, y1 }] all within that height band, filled
 * around the openings. The wall under each opening gets the streak mask (rain runs off the sill).
 */
function wallWithOpenings(batch, f, yA, yB, openings, tile, uOff, vBase) {
  const plain = batch.streak;
  if (!openings.length) return rect(batch, f, 0, f.L, yA, yB, tile, uOff, vBase);
  const lo = Math.min(...openings.map((o) => o.y0)), hi = Math.max(...openings.map((o) => o.y1));
  rect(batch, f, 0, f.L, yA, lo, tile, uOff, vBase);
  rect(batch, f, 0, f.L, hi, yB, tile, uOff, vBase);
  const sorted = [...openings].sort((a, b) => a.u0 - b.u0);
  let u = 0;
  for (const o of sorted) {
    rect(batch, f, u, o.u0, lo, hi, tile, uOff, vBase);
    batch.streak = { y0: lo, y1: o.y0, a0: plain, a1: Math.max(plain, 0.85) };
    rect(batch, f, o.u0, o.u1, lo, o.y0, tile, uOff, vBase);
    batch.streak = plain;
    rect(batch, f, o.u0, o.u1, o.y1, hi, tile, uOff, vBase);
    u = o.u1;
  }
  rect(batch, f, u, f.L, lo, hi, tile, uOff, vBase);
}

// ---- buildings --------------------------------------------------------------------

const SIGN_COLORS = ['#a8322d', '#1f5d8c', '#2f6b3a', '#c9a227', '#6d3b8c', '#1d1d1f', '#b4572a', '#0f6b6b'];
const AWNING_COLORS = ['#8c2f2a', '#2f4f6b', '#3d6b3a', '#b88a2b', '#5a2f5f', '#2e2e30', '#a5562a', '#e5ddcc', '#1f3b2a'];
const MULL = { hung: 1, chicago: 2, cross: 3, slider: 4, ribbon: 5, grid: 6 };
const tileOf = (ref) => TEXTURE_TILE[ref] ?? 2;
const UV4 = [[0, 0], [1, 0], [1, 1], [0, 1]];
const col = (hex) => new THREE.Color(hex);

/**
 * Adds one building to the batches.
 * c = { y0, rand (this building's own stream), wall(ref), trim(ref), metal, frame, glass, roof(), wood(),
 *       steel(), signs, signAtlas, awnings, rails, facade(day, night), detail(kind, spec, x, y, z, ry),
 *       impostor (ImpostorBatch) }
 */
export function buildBuilding(b, c) {
  const plan = buildingPlan(b, c.y0);
  const style = plan.style;
  if (plan.kit.type === 'photo') return photoTower(b, style, c, plan);
  const ctx = {
    b, c, plan, style, kit: plan.kit, rand: c.rand,
    tint: tintOf(b),
    uOff: c.rand() * 10,
    frame: col(style.frame).multiplyScalar(0.9 + c.rand() * 0.2),
    signColor: col(SIGN_COLORS[Math.floor(c.rand() * SIGN_COLORS.length)]),
    awningColor: col(AWNING_COLORS[Math.floor(c.rand() * AWNING_COLORS.length)]),
    awnings: c.rand(),
    family: shopFamily(style),
  };
  ctx.spandrel = ctx.frame.clone().lerp(col('#4a3a2a'), 0.6);
  for (const seg of plan.segs) {
    if (seg.tower) curtainSeg(ctx, seg);
    else if (seg.podium) masonrySeg({ ...ctx, style: BUILDING_STYLES.stone_grid_tower, b: { ...b, wall: undefined } }, seg);
    else masonrySeg(ctx, seg);
  }
  if (plan.crown) crown(ctx, plan.crown);
  roofs(ctx);
  if (c.impostor) impostorQuads(ctx, c.impostor);
}

/** A building's own shade (-0.35..0.35): wall tone, paint and roof (wgrime z). */
export const tintOf = (b) => (hashUnit(b.key, 31) - 0.5) * 0.7;

/** The average color of a wall texture on a building of tint t, as its wall shader shows it (far boxes). */
export function wallTone(ref, t) {
  const look = lookOf(ref);
  const c = col(look.paint ? paintOf(t) : TEXTURE_TONE[ref] ?? '#9a948c');
  if (!look.paint) {
    const l = c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
    c.lerp(new THREE.Color(l, l, l), 1 - look.sat);
  }
  return c.multiplyScalar(0.9 + t * 0.3);
}

/** The batch for a wall texture, set up with this building's weathering. */
function wallBatch(ctx, ref) {
  const w = ctx.c.wall(ref);
  w.aoY0 = ctx.plan.base;
  w.tint = ctx.tint;
  w.streak = 0.12;
  return w;
}

function trimBatch(ctx, ref) {
  const t = ctx.c.trim(ref);
  t.aoY0 = ctx.plan.base;
  t.tint = ctx.tint * 0.6;
  t.streak = 0.25;
  return t;
}

// ---- masonry: punched windows --------------------------------------------------------------------

function masonrySeg(ctx, seg) {
  const { b, c, style, plan } = ctx;
  const kit = seg.kit;
  const wallRef = b.wall ?? style.wall;
  const baseRef = kit.base ?? wallRef;
  const trimRef = style.trim;
  const tW = tileOf(wallRef), tB = tileOf(baseRef), tT = tileOf(trimRef);
  const win = seg.win;
  const top = seg.y[seg.floors];
  const baseTop = seg.upper ? seg.y[0] : seg.y[Math.min(seg.floors, Math.max(1, kit.baseFloors))];
  const isLast = seg === plan.segs[plan.segs.length - 1];
  const pierEvery = kit.piers | 0;
  const pierD = kit.pierD + (kit.spandrel === 'recess' ? 0.1 : 0);
  const deco = kit.spandrel === 'metal';
  const mull = MULL[win.mull] ?? 1;

  for (const sd of seg.sides) {
    const f = sideFrame(sd);
    const exposed = sd.exposed;
    const wall = wallBatch(ctx, wallRef);
    const baseW = wallBatch(ctx, baseRef);
    const trim = trimBatch(ctx, trimRef);

    for (let fl = 0; fl < seg.floors; fl++) {
      const yA = seg.y[fl], yB = seg.y[fl + 1];
      const ops = planOpenings(seg, sd, fl);
      const inB = inBase(seg, fl);
      const W = inB ? baseW : wall;
      const tile = inB ? tB : tW;
      const ground = fl === 0 && !seg.upper;
      W.streak = ground ? 0.05 : 0.12;
      wallWithOpenings(W, f, yA, yB, ops, tile, ctx.uOff, plan.base);
      // The shops of this side's ground floor (storefront-plan.js: trade, name, sign, night...).
      const shops = ground && exposed && seg.ground === 'shops' && ops.length ? shopFronts(b.key, sd.name, ctx.family, ops, seg.awnings) : null;
      ops.forEach((o, oi) => {
        const kind = o.kind ?? 0;
        const shop = shops?.find((sh) => oi >= sh.i0 && oi <= sh.i1) ?? null;
        // Shop doors a little deeper than the windows (a shallow recessed entry).
        const depth = kind === 3 || kind === 4 ? 0.2 : shop && kind === 2 ? 0.55 : kind === 1 || kind === 2 ? 0.32 : win.depth;
        reveal(W, f, o.u0, o.u1, o.y0, o.y1, depth, tile);
        if (shop) shopPanes(ctx, f, ops, oi, depth, shop);
        else {
          const room = kind === 1 ? 2 : kind === 2 ? 1 : style.family === 'historic' && !kit.piers ? 0 : 1;
          const flags = room + 100 * (kind === 0 ? mull : 0);
          if (kind === 1 && o.y1 - o.y0 > 2.6) {
            // Shop window with a transom light over it.
            const ty = o.y1 - 0.6;
            c.glass.pane(f, o.u0, o.u1, o.y0, ty - 0.05, depth, 1, ctx.rand(), ctx.frame, 6, flags);
            c.glass.pane(f, o.u0, o.u1, ty + 0.05, o.y1, depth, 1, ctx.rand(), ctx.frame, 6, flags);
          } else if (kind === 2 && ground && seg.ground === 'lobby') {
            // A lobby (storefront.js): stone walls, lifts, a desk, the room as wide as the front.
            ctx.rand();
            const lb = packLobby(o.y0 - plan.base, seg.y[1] - plan.base - 0.3);
            c.glass.pane(f, o.u0, o.u1, o.y0, o.y1, depth, kind, lb.seed, ctx.frame, 11, lb.flags, [0.6 - o.u0, f.L - 0.6 - o.u0]);
          } else c.glass.pane(f, o.u0, o.u1, o.y0, o.y1, depth, kind, ctx.rand(), ctx.frame, kind === 2 ? 8 : kind === 1 ? 6 : 3 + ctx.rand() * 2.5, flags);
        }
        if (kind === 0 && exposed) windowDetail(ctx, f, sd, seg, fl, o, depth, trimRef, mull, deco);
        if (kind > 0) storefrontFrame(ctx, f, o, depth, kind, shop);
      });
      if (ground && exposed) groundFloor(ctx, f, sd, seg, ops, trimRef, shops);
      // Deco: bronze spandrel panels between the stacked windows, between the piers.
      if (deco && exposed && !inB && fl < seg.floors - 1) {
        const next = planOpenings(seg, sd, fl + 1);
        for (const o of ops) {
          const n = next.find((q) => Math.abs(q.u0 - o.u0) < 0.05);
          if (!n || n.y0 - o.y1 < 0.3) continue;
          c.metal.current = ctx.spandrel;
          rect(c.metal, f, o.u0, o.u1, o.y1, n.y0, 1, 0, 0, 0.02);
        }
      }
      // String courses.
      if (exposed && kit.bands === 'floor' && fl > 0 && !inB) ledge(trim, f, -0.05, f.L + 0.05, yA - 0.09, yA + 0.09, -0.02, 0.09, tT);
      if (exposed && isAttic(seg, fl)) ledge(trim, f, -0.05, f.L + 0.05, yA - 0.05, yA + 0.32, -0.02, 0.14, tT);
    }
    // Over the stone base.
    if (exposed && !seg.upper) {
      trim.streak = { y0: baseTop - 0.6, y1: baseTop, a0: 0.5, a1: 0.2 };
      ledge(trim, f, -0.08, f.L + 0.08, baseTop - 0.22, baseTop + 0.12, -0.02, kit.bands === 'base' || kit.baseFloors ? 0.22 : 0.13, tT);
      trim.streak = 0.25;
    }
    // Piers (pilasters) on the bay lines, from the base to the cornice.
    if (pierEvery && exposed) {
      const y0p = seg.upper ? seg.y[0] : baseTop + 0.12;
      const cType = corniceType(ctx, seg, isLast);
      const y1p = cType === 'deco' ? top + (isLast ? 1.6 : 0.9) : cType === 'heavy' ? top - 1.35 : cType === 'light' ? top - 0.5 : cType === 'setback' ? top - 0.3 : top;
      const at = [];
      for (let k = 1; k < sd.nb; k++) if (k % pierEvery === 0) at.push(sd.u[k]);
      at.push(kit.pierW / 2, f.L - kit.pierW / 2);
      wall.streak = 0.2;
      for (const u of at) pier(wall, f, u, kit.pierW, y0p, y1p, pierD, tW, ctx.uOff, plan.base);
      if (y1p > top + 0.1) for (const u of at) ledge(trim, f, u - kit.pierW / 2 - 0.06, u + kit.pierW / 2 + 0.06, y1p, y1p + 0.18, -0.02, pierD + 0.06, tT);
    }
    // Party walls and alleys: nothing more. Exposed: the cornice or parapet.
    if (!exposed) continue;
    cornice(ctx, f, sd, seg, top, trimRef, isLast);
  }
}

/** A pilaster: front and two sides, from y0 to y1, standing out by depth. */
function pier(batch, f, u, w, y0, y1, depth, tile, uOff, vBase) {
  const u0 = u - w / 2, u1 = u + w / 2;
  rect(batch, f, u0, u1, y0, y1, tile, uOff, vBase, depth);
  const t = (a, b) => [a / tile, (b - vBase) / tile];
  batch.quad(f.p(u0, y0, 0), f.p(u0, y0, depth), f.p(u0, y1, depth), f.p(u0, y1, 0), [-f.dir[0], 0, -f.dir[1]], [t(0, y0), t(depth, y0), t(depth, y1), t(0, y1)]);
  batch.quad(f.p(u1, y0, 0), f.p(u1, y0, depth), f.p(u1, y1, depth), f.p(u1, y1, 0), [f.dir[0], 0, f.dir[1]], [t(0, y0), t(depth, y0), t(depth, y1), t(0, y1)]);
}

/** Frame, sashes, sill and hood of one window: instances of a shared shape (c.detail). */
function windowDetail(ctx, f, sd, seg, fl, o, depth, trimRef, mull, deco) {
  const { c, style } = ctx;
  const kit = seg.kit;
  if (!c.detail) return;
  const w = o.u1 - o.u0, h = o.y1 - o.y0;
  const win = seg.win;
  const attic = isAttic(seg, fl);
  const piers = kit.piers === 1;
  const spec = {
    w: +w.toFixed(2), h: +h.toFixed(2), depth: +depth.toFixed(2),
    mull: attic && mull === 2 ? 1 : mull,
    sill: !deco && (win.sill || piers) && !seg.balconies,
    hood: attic || deco ? null : kit.hood ?? (win.lintel ? 'lintel' : null),
    panel: kit.spandrel === 'recess' && !attic && o.y0 - seg.y[fl] > 0.85,
    rib: deco && fl > 0 && !inBase(seg, fl - 1) ? +(o.y0 - seg.y[fl] + 0.3).toFixed(2) : 0,
    trim: trimRef,
    frame: style.frame,
  };
  const [x, y, z] = f.p((o.u0 + o.u1) / 2, o.y0, 0);
  c.detail('win', spec, x, y, z, Math.atan2(f.n[0], f.n[1]), ctx.b.key);
}

/** Storefront and lobby glazing frames, mullions and transom bars (merged: few per building); shop doors. */
function storefrontFrame(ctx, f, o, depth, kind, shop = null) {
  const m = ctx.c.metal;
  const frame = shop ? col(shop.frame) : ctx.frame;
  m.current = frame;
  const d = -depth + 0.07, fw = 0.08;
  const bar = (u0, u1, y0, y1) => {
    rect(m, f, u0, u1, y0, y1, 1, 0, 0, d);
    if (u1 - u0 < y1 - y0) {
      m.quad(f.p(u0, y0, -depth), f.p(u0, y0, d), f.p(u0, y1, d), f.p(u0, y1, -depth), [-f.dir[0], 0, -f.dir[1]], UV4);
      m.quad(f.p(u1, y0, -depth), f.p(u1, y0, d), f.p(u1, y1, d), f.p(u1, y1, -depth), [f.dir[0], 0, f.dir[1]], UV4);
    } else {
      m.quad(f.p(u0, y1, -depth), f.p(u1, y1, -depth), f.p(u1, y1, d), f.p(u0, y1, d), [0, 1, 0], UV4);
      m.quad(f.p(u0, y0, -depth), f.p(u1, y0, -depth), f.p(u1, y0, d), f.p(u0, y0, d), [0, -1, 0], UV4);
    }
  };
  bar(o.u0, o.u0 + fw, o.y0, o.y1);
  bar(o.u1 - fw, o.u1, o.y0, o.y1);
  bar(o.u0 + fw, o.u1 - fw, o.y1 - fw, o.y1);
  if (kind !== 3 && kind !== 4) bar(o.u0 + fw, o.u1 - fw, o.y0, o.y0 + fw);
  if ((kind === 1 || (shop && kind === 2)) && o.y1 - o.y0 > 2.6) bar(o.u0 + fw, o.u1 - fw, o.y1 - 0.65, o.y1 - 0.55);
  const w = o.u1 - o.u0;
  if (!shop && (kind === 1 || kind === 2)) {
    const n = Math.max(1, Math.round(w / (kind === 2 ? 1.6 : 2.2)));
    for (let k = 1; k < n; k++) bar(o.u0 + (w * k) / n - 0.035, o.u0 + (w * k) / n + 0.035, o.y0 + fw, o.y1 - fw);
  }
  if (shop && kind === 1 && w > 3.4) bar(o.u0 + w / 2 - 0.035, o.u0 + w / 2 + 0.035, o.y0 + fw, o.y1 - 0.65);
  if (!shop && kind === 2 && o.y0 - ctx.plan.base < 0.1 && w > 1.6) {
    // Glass doors: a push bar and the door stiles in the middle.
    bar(o.u0 + w / 2 - 0.9, o.u0 + w / 2 + 0.9, o.y0 + 1.0, o.y0 + 1.05);
  }
  if (shop && kind === 2) shopDoor(ctx, f, o, depth, shop, frame);
  if (shop && !shop.late && shop.shutter) {
    // The roller shutter's box under the head, and its guides.
    m.current = col('#55595c');
    ledge(m, f, o.u0 + 0.02, o.u1 - 0.02, o.y1 - 0.3, o.y1 - 0.02, -depth + 0.02, -0.03, 1, { ends: false });
    for (const u of [o.u0 + 0.02, o.u1 - 0.07]) ledge(m, f, u, u + 0.05, o.y0, o.y1 - 0.3, -0.12, -0.03, 1);
  }
}

/** The glass of a shop's window or door: the shop's room behind it, its lettering, neon, decals. */
function shopPanes(ctx, f, ops, oi, depth, shop) {
  const { c, rand } = ctx;
  const o = ops[oi];
  const split = o.y1 - o.y0 > 2.6;
  // The draws the plain panes took, so the rest of the building keeps its look.
  rand();
  if (o.kind === 1 && split) rand();
  const trade = TRADES[shop.trade];
  const frame = col(shop.frame);
  let firstWindow = -1;
  for (let k = shop.i0; k <= shop.i1; k++) if (ops[k].kind === 1 && firstWindow < 0) firstWindow = k;
  const pack = (part) => packShop({
    interior: trade.interior, state: shop.late ? 0 : shop.shutter ? 2 : 1, part, flicker: shop.flicker,
    lettering: shop.lettering, neon: shop.neon >= 0 && oi === firstWindow,
    gilt: shop.lettering && (ctx.family === 'historic' || ctx.family === 'deco') && shop.shop % 2 === 0,
    shop: shop.shop, neonWord: shop.neon, neonColor: shop.neonColor,
  });
  const room = [shop.u0 - o.u0 - 0.15, shop.u1 - o.u0 + 0.15];
  const ty = o.y1 - 0.6;
  const lower = pack(o.kind === 2 ? 1 : split ? 0 : 3);
  c.glass.pane(f, o.u0, o.u1, o.y0, split ? ty - 0.05 : o.y1, depth, o.kind, lower.seed, frame, trade.depth, lower.flags, room);
  if (split) {
    const up = pack(2);
    c.glass.pane(f, o.u0, o.u1, ty + 0.05, o.y1, depth, o.kind, up.seed, frame, trade.depth, up.flags, room);
  }
}

/** A shop door in its bay: one or two leaves with stiles, rails and a kick plate, handles, sidelights, a threshold. */
function shopDoor(ctx, f, o, depth, shop, frame) {
  const m = ctx.c.metal;
  const fam = ctx.family;
  const w = o.u1 - o.u0, cu = (o.u0 + o.u1) / 2;
  const top = o.y1 - 0.65, y0 = o.y0;
  const gd = -depth, dl = gd + 0.04, df = gd + 0.1;
  const box = (u0, u1, ya, yb, d0, d1, color) => {
    m.current = color;
    ledge(m, f, u0, u1, ya, yb, d0, d1, 1);
  };
  const dbl = w >= 2.3;
  const leafW = dbl ? Math.min(0.95, (w - 0.5) / 2) : Math.min(1.0, w - 0.5);
  const leaves = dbl ? [[cu - leafW, cu - 0.005], [cu + 0.005, cu + leafW]] : [[cu - leafW / 2, cu + leafW / 2]];
  const brass = fam === 'historic' || fam === 'deco';
  const hw = col(brass ? '#b08d4a' : '#a3a6a8');
  const st = fam === 'modern' ? 0.06 : 0.11; // stile width: slim aluminum or wide wood and bronze
  for (const [a, b] of leaves) {
    box(a, a + st, y0, top, dl, df, frame);
    box(b - st, b, y0, top, dl, df, frame);
    box(a + st, b - st, top - st, top, dl, df, frame);
    box(a + st, b - st, y0, y0 + (fam === 'modern' ? 0.12 : 0.3), dl, df, frame);
    if (fam !== 'modern') box(a + st + 0.015, b - st - 0.015, y0 + 0.04, y0 + 0.26, df, df + 0.006, hw); // kick plate
  }
  const lo = leaves[0][0], hi = leaves[leaves.length - 1][1];
  box(lo - 0.07, lo, y0, top, gd, gd + 0.08, frame);
  box(hi, hi + 0.07, y0, top, gd, gd + 0.08, frame);
  if (fam === 'modern' || fam === 'industrial') {
    // Long vertical pulls by the meeting stiles.
    for (const [a, b] of leaves) {
      const u = dbl ? (a < cu ? b - st - 0.07 : a + st + 0.07) : b - st - 0.09;
      box(u - 0.016, u + 0.016, y0 + 0.7, y0 + 1.9, df + 0.055, df + 0.085, hw);
      box(u - 0.01, u + 0.01, y0 + 0.82, y0 + 0.86, df, df + 0.055, hw);
      box(u - 0.01, u + 0.01, y0 + 1.74, y0 + 1.78, df, df + 0.055, hw);
    }
  } else {
    // A push bar across each leaf.
    for (const [a, b] of leaves) {
      box(a + st + 0.03, b - st - 0.03, y0 + 1.0, y0 + 1.04, df + 0.05, df + 0.08, hw);
      box(a + st + 0.05, a + st + 0.07, y0 + 0.99, y0 + 1.05, df, df + 0.05, hw);
      box(b - st - 0.07, b - st - 0.05, y0 + 0.99, y0 + 1.05, df, df + 0.05, hw);
    }
  }
  // Threshold: mosaic, terrazzo or steel.
  m.current = col(fam === 'deco' ? '#1d1e20' : fam === 'historic' ? '#b7ad9a' : '#8f9396');
  m.quad(f.p(o.u0, y0 + 0.008, 0.02), f.p(o.u1, y0 + 0.008, 0.02), f.p(o.u1, y0 + 0.008, gd), f.p(o.u0, y0 + 0.008, gd), [0, 1, 0], UV4);
}

/** Ground floor extras: shop fronts (signs, awnings, blade signs, bulkheads), lobby canopy. */
function groundFloor(ctx, f, sd, seg, ops, trimRef, shops) {
  const { c, rand } = ctx;
  const gTop = seg.y[1];
  if (seg.ground === 'shops' && ops.length) {
    // The draws the old sign bands, awnings and blade signs took (the rest of the building keeps its look).
    for (let i = 0; i < ops.length; i += 3) {
      rand();
      if (c.signs && c.signAtlas) rand();
      if (seg.awnings) rand();
      if (!(rand() < 0.5)) rand();
    }
    if (c.signs && c.signAtlas && rand() < 0.35 && f.L > 8) rand(), rand();
    for (const shop of shops ?? []) shopfront(ctx, f, ops, shop);
  } else if (seg.ground === 'lobby' && f.L > 10) {
    // A canopy over the entrance.
    c.metal.current = ctx.frame.clone().multiplyScalar(0.8);
    ledge(c.metal, f, f.L / 2 - 3.2, f.L / 2 + 3.2, gTop - 0.75, gTop - 0.5, -0.02, 2.3, 1);
    c.metal.current = col('#d8d4c8');
    ledge(c.metal, f, f.L / 2 - 3.0, f.L / 2 + 3.0, gTop - 0.76, gTop - 0.74, 0.2, 2.2, 1, { ends: false });
  }
}

const SIGN_BLACK = col('#151617');
const CREAM = col('#ece3cf');
const WHITE = col('#fff4e0');

/**
 * A sign quad: corners a b c d (counter-clockwise seen from n), uv per corner, and the sign attributes
 * (storefront.js signMaterial: mode, mask channel, glow, flicker).
 */
function signQuad(c, a, b, cc, d, n, uvs, { fg, bg = fg, mode = 0, ch = 0, glow = 1, flicker = 0 }) {
  const s = c.signs;
  s.setAttr('scol', [fg.r, fg.g, fg.b]);
  s.setAttr('sbg', [bg.r, bg.g, bg.b]);
  s.setAttr('sinfo', [mode, ch, glow, flicker]);
  s.quad(a, b, cc, d, n, uvs);
}

/**
 * Lettering flat on the wall plane: the mask `ch` of atlas cell i, centered at (uc, yc), h tall (the
 * cell's height) and at most maxW wide, at d out of the wall. pad: px of the cell kept around the ink.
 * Returns the rectangle it took, for the layers behind it.
 */
function letters(ctx, f, i, ch, uc, yc, h, maxW, pad = 10) {
  const atlas = ctx.c.signAtlas;
  const e = atlas.ext[['r', 'g', 'b'][ch]][i] ?? [0, 512];
  const px0 = Math.max(0, e[0] - pad), px1 = Math.min(512, e[1] + pad);
  let w = (h * (px1 - px0)) / 128;
  if (w > maxW) (h *= maxW / w), (w = maxW);
  const [u0, v0, u1, v1] = atlas.cellUV(i, px0, px1);
  return { u0: uc - w / 2, u1: uc + w / 2, y0: yc - h / 2, y1: yc + h / 2, uvs: [[u0, v0], [u1, v0], [u1, v1], [u0, v1]] };
}

const flat = (ctx, f, r, d, attrs) => signQuad(ctx.c, f.p(r.u0, r.y0, d), f.p(r.u1, r.y0, d), f.p(r.u1, r.y1, d), f.p(r.u0, r.y1, d), f.n3, r.uvs, attrs);

/** One shop's front: bulkheads, pilasters, the fascia and its sign, a blade sign, awnings. */
function shopfront(ctx, f, ops, shop) {
  const { c, plan } = ctx;
  const base = plan.base, fam = ctx.family;
  const s = SHOPS[shop.shop];
  const frame = col(shop.frame);
  const grp = ops.slice(shop.i0, shop.i1 + 1);
  const u0 = shop.u0 - 0.1, u1 = shop.u1 + 0.1, uc = (u0 + u1) / 2, W = u1 - u0;
  const yA = base + 3.38, yB = base + 4.1, yc = (yA + yB) / 2;
  const fg = s ? col(s.fg) : CREAM, bg = s ? col(s.bg) : frame;
  const m = c.metal;
  const signs = !!(c.signs && c.signAtlas && s);
  const flick = shop.flicker ? 0.13 + (shop.shop % 7) * 0.1 : 0;

  // Under the windows: bulkheads; historic fronts get painted pilasters between the bays.
  for (const o of grp) if (o.kind === 1) bulkhead(ctx, f, o, shop.bulkhead, frame);
  if (fam === 'historic') {
    const edges = [[u0, grp[0].u0]];
    for (let k = 1; k < grp.length; k++) edges.push([grp[k - 1].u1, grp[k].u0]);
    edges.push([grp[grp.length - 1].u1, u1]);
    for (const [a, b] of edges) {
      if (b - a < 0.12) continue;
      m.current = frame;
      ledge(m, f, a, b, base + 0.3, yA, -0.02, 0.05, 1);
      m.current = frame.clone().multiplyScalar(0.7);
      ledge(m, f, a - 0.02, b + 0.02, base, base + 0.3, -0.02, 0.07, 1);
      m.current = frame.clone().multiplyScalar(1.15);
      ledge(m, f, a - 0.04, b + 0.04, yA - 0.16, yA, -0.02, 0.1, 1);
    }
  }

  // The fascia (sign band); channel and halo letters on masonry stand right on the wall.
  const onWall = (shop.sign === 'channel' || shop.sign === 'halo') && fam !== 'modern';
  const neonBack = col(['#151515', '#1b2a3a', '#3a1414', '#1d2b22'][shop.shop % 4]);
  const fasciaC = shop.sign === 'painted' ? bg : shop.sign === 'neon' ? neonBack : shop.sign === 'box' || shop.sign === 'channel' || shop.sign === 'halo' ? (fam === 'modern' ? col('#2a2c2f') : frame.clone().multiplyScalar(0.8)) : frame.clone().multiplyScalar(shop.sign === 'none' ? 0.6 : 0.9);
  const front = onWall ? 0.0 : 0.12;
  if (!onWall) {
    m.current = fasciaC;
    ledge(m, f, u0, u1, yA, yB, -0.02, 0.12, 1);
    if (shop.sign === 'painted' || fam === 'historic') {
      // Mouldings above and below the board.
      m.current = shop.sign === 'painted' ? frame.clone().lerp(CREAM, 0.15) : fasciaC.clone().multiplyScalar(1.25);
      ledge(m, f, u0 - 0.05, u1 + 0.05, yB - 0.01, yB + 0.07, -0.02, 0.18, 1);
      ledge(m, f, u0 - 0.03, u1 + 0.03, yA - 0.06, yA + 0.01, -0.02, 0.16, 1);
    }
  }
  if (signs) {
    const maxW = W - 0.5;
    if (shop.sign === 'painted') {
      // Sign-written letters on the board, lit a little by its lamps at night.
      flat(ctx, f, letters(ctx, f, shop.shop, 0, uc, yc, 0.68, maxW), front + 0.012, { fg, mode: 1, glow: 0.18 });
      lamps(ctx, f, u0, u1, yB, W);
    } else if (shop.sign === 'box') {
      // A lightbox cabinet: lit face, dark returns.
      const r = letters(ctx, f, shop.shop, 0, uc, yc, 0.62, Math.min(maxW, 5.5), 28);
      m.current = SIGN_BLACK;
      ledge(m, f, r.u0 - 0.03, r.u1 + 0.03, r.y0 - 0.03, r.y1 + 0.03, front - 0.01, front + 0.2, 1);
      flat(ctx, f, r, front + 0.205, { fg, bg, mode: 0, glow: 1.15 });
    } else if (shop.sign === 'channel') {
      // Channel letters: lit faces on deep returns.
      const r = letters(ctx, f, shop.shop, 0, uc, yc, onWall ? 0.8 : 0.7, maxW);
      const ret = fam === 'modern' || shop.shop % 3 ? SIGN_BLACK : fg.clone().multiplyScalar(0.45);
      for (const dd of [0.035, 0.07]) flat(ctx, f, r, front + dd, { fg: ret, mode: 2 });
      flat(ctx, f, r, front + 0.1, { fg, mode: 1, glow: 1.3 });
    } else if (shop.sign === 'halo') {
      // Reverse channel letters in metal, standing off a backer that glows around them at night.
      const r = letters(ctx, f, shop.shop, 0, uc, yc, onWall ? 0.8 : 0.7, maxW, 40);
      const metal = col(fam === 'deco' ? (shop.shop % 2 ? '#b08d57' : '#6b5232') : shop.shop % 2 ? '#a8acb0' : '#1c1c1e');
      const backer = onWall ? col(fam === 'deco' ? '#1b1b1c' : '#2a2724') : fasciaC;
      flat(ctx, f, r, front + 0.012, { fg: fam === 'deco' ? col('#ffd9a0') : WHITE, bg: backer, mode: 3, glow: 1.6 });
      for (const dd of [0.04, 0.055]) flat(ctx, f, r, front + dd, { fg: metal.clone().multiplyScalar(0.6), mode: 2 });
      flat(ctx, f, r, front + 0.07, { fg: metal, mode: 1, glow: 0 });
    } else if (shop.sign === 'neon') {
      // Neon tubes on a dark backer that takes their glow.
      const neon = col(NEON_COLORS[shop.neonColor]);
      const r = letters(ctx, f, shop.shop, 1, uc, yc, 0.72, maxW, 36);
      flat(ctx, f, r, front + 0.012, { fg: neon, bg: neonBack, mode: 3, ch: 1, glow: 1.4, flicker: flick });
      flat(ctx, f, r, front + 0.06, { fg: neon, mode: 4, ch: 1, glow: 1.6, flicker: flick });
    }
  }
  // A blade sign at the end of the shop away from its neighbour's.
  if (signs && shop.blade) blade(ctx, f, shop, s, fg, bg, flick);
  // Awnings: one along the whole front with the name on its valance, or one per window; or a canopy.
  if (shop.awning === 'canopy') {
    m.current = col('#2a2c2f');
    ledge(m, f, u0 + 0.05, u1 - 0.05, base + 3.3, base + 3.42, -0.02, 1.35, 1);
    if (c.signs) {
      const y = base + 3.295;
      signQuad(c, f.p(u0 + 0.3, y, 1.15), f.p(u1 - 0.3, y, 1.15), f.p(u1 - 0.3, y, 1.22), f.p(u0 + 0.3, y, 1.22), [0, -1, 0], UV4, { fg: WHITE, bg: WHITE, mode: 5, glow: 1.4 });
    }
  } else if (shop.awning) {
    const awC = col(shop.sign === 'awning' && s ? s.bg : AWNING_COLORS[(shop.shop + 3) % AWNING_COLORS.length]);
    const stripe = shop.awning === 'striped' ? (awC.getHSL({}).l > 0.6 ? col('#2f4f6b') : CREAM) : null;
    if (shop.sign === 'awning') {
      awning(c.awnings, f, u0 + 0.05, u1 - 0.05, base + 3.36, awC, stripe);
      if (signs) {
        const vy = base + 3.36 - 0.55 - 0.13;
        const r = letters(ctx, f, shop.shop, 0, uc, vy, 0.24, W - 0.8);
        flat(ctx, f, r, 1.3 + 0.015, { fg: stripe ? (awC.getHSL({}).l > 0.6 ? col('#1d1d1d') : CREAM) : fg, mode: 1, glow: 0 });
      }
    } else for (const o of grp) if (o.kind === 1) awning(c.awnings, f, o.u0 - 0.05, o.u1 + 0.05, base + 3.36, awC, stripe);
  }
}

/** Gooseneck lamps over a painted sign board. */
function lamps(ctx, f, u0, u1, yB, W) {
  const m = ctx.c.metal;
  const n = Math.max(2, Math.round(W / 2.6));
  m.current = col('#1b1c1d');
  for (let k = 0; k < n; k++) {
    const u = u0 + (W * (k + 0.5)) / n;
    ledge(m, f, u - 0.015, u + 0.015, yB + 0.07, yB + 0.11, 0.1, 0.42, 1);
    ledge(m, f, u - 0.07, u + 0.07, yB + 0.0, yB + 0.1, 0.38, 0.5, 1);
    if (ctx.c.signs) signQuad(ctx.c, f.p(u - 0.06, yB - 0.001, 0.39), f.p(u + 0.06, yB - 0.001, 0.39), f.p(u + 0.06, yB - 0.001, 0.49), f.p(u - 0.06, yB - 0.001, 0.49), [0, -1, 0], UV4, { fg: WHITE, bg: WHITE, mode: 5, glow: 2 });
  }
}

/** The panel under a shop window: painted and moulded wood, polished granite, glazed tile or metal. */
function bulkhead(ctx, f, o, kind, frame) {
  if (kind === 'none') return;
  const m = ctx.c.metal;
  const y0 = ctx.plan.base + 0.02, y1 = o.y0;
  const a = o.u0 - 0.04, b = o.u1 + 0.04;
  const color = kind === 'panel' ? frame : kind === 'granite' ? col('#141516') : kind === 'tile' ? col((ctx.b.key.length % 2) ? '#2f5d50' : '#6b2a2a') : col('#8e9499');
  m.current = color;
  ledge(m, f, a, b, y0, y1 - 0.04, -0.02, 0.03, 1, { bottom: false });
  if (kind === 'panel') {
    m.current = frame.clone().multiplyScalar(1.2);
    const i = 0.07, t = 0.025;
    ledge(m, f, a + i, b - i, y0 + i, y0 + i + t, 0.03, 0.045, 1);
    ledge(m, f, a + i, b - i, y1 - 0.04 - i - t, y1 - 0.04 - i, 0.03, 0.045, 1);
    ledge(m, f, a + i, a + i + t, y0 + i + t, y1 - 0.04 - i - t, 0.03, 0.045, 1);
    ledge(m, f, b - i - t, b - i, y0 + i + t, y1 - 0.04 - i - t, 0.03, 0.045, 1);
  }
  // The sill the glass sits on.
  m.current = kind === 'granite' ? col('#202224') : frame.clone().multiplyScalar(0.9);
  ledge(m, f, a - 0.02, b + 0.02, y1 - 0.05, y1 + 0.012, -0.05, 0.07, 1);
}

/**
 * A blade sign standing out from the wall: a double-sided lightbox (name reading upward), a neon blade,
 * or a painted board hanging from an iron bracket.
 */
function blade(ctx, f, shop, s, fg, bg, flick) {
  const { c, plan } = ctx;
  const m = c.metal;
  const base = plan.base;
  const u = hashUnit(ctx.b.key + shop.i0, 41) < 0.5 ? shop.u0 - 0.1 : shop.u1 + 0.1;
  const atlas = c.signAtlas;
  const N = [f.n[0], 0, f.n[1]], D = [f.dir[0], 0, f.dir[1]], mD = [-f.dir[0], 0, -f.dir[1]];
  const P = (uu, y, d) => f.p(uu, y, d);
  if (shop.blade === 'hanging') {
    // An iron bracket at 3.9 m and a board under it, lettered on both faces.
    const y = base + 3.95, d0 = 0.2, d1 = 1.15;
    m.current = col('#151515');
    ledge(m, f, u - 0.02, u + 0.02, y, y + 0.04, 0, d1 + 0.05, 1);
    ledge(m, f, u - 0.015, u + 0.015, y - 0.35, y, 0, 0.05, 1);
    const e = atlas.ext.r[shop.shop];
    const px0 = Math.max(0, e[0] - 16), px1 = Math.min(512, e[1] + 16);
    const hb = Math.min(0.5, (d1 - d0) * (128 / (px1 - px0)));
    const yb1 = y - 0.12, yb0 = yb1 - hb;
    m.current = col('#151515');
    for (const dd of [d0 + 0.08, d1 - 0.08]) ledge(m, f, u - 0.01, u + 0.01, yb1, y, dd, dd + 0.015, 1);
    m.current = bg.clone().multiplyScalar(0.7);
    ledge(m, f, u - 0.03, u + 0.03, yb0 - 0.02, yb1 + 0.02, d0 - 0.02, d1 + 0.02, 1);
    const [a0, b0, a1, b1] = atlas.cellUV(shop.shop, px0, px1);
    // Face toward +u reads from the far end in; the other from the wall out.
    signQuad(c, P(u + 0.032, yb0, d1), P(u + 0.032, yb0, d0), P(u + 0.032, yb1, d0), P(u + 0.032, yb1, d1), D, [[a0, b0], [a1, b0], [a1, b1], [a0, b1]], { fg, bg, mode: 0, glow: 0.25 });
    signQuad(c, P(u - 0.032, yb0, d0), P(u - 0.032, yb0, d1), P(u - 0.032, yb1, d1), P(u - 0.032, yb1, d0), mD, [[a0, b0], [a1, b0], [a1, b1], [a0, b1]], { fg, bg, mode: 0, glow: 0.25 });
    return;
  }
  // Vertical blades: 0.7 m out, as tall as the name needs (reading upward).
  const ch = shop.blade === 'neon' ? 1 : 0;
  const e = atlas.ext[ch ? 'g' : 'r'][shop.shop];
  const px0 = Math.max(0, e[0] - 24), px1 = Math.min(512, e[1] + 24);
  const d0 = 0.3, d1 = 1.0;
  const len = Math.min(3.0, (d1 - d0) * ((px1 - px0) / 128));
  const y0 = base + 4.5, y1 = y0 + len;
  const t = 0.09;
  m.current = SIGN_BLACK;
  ledge(m, f, u - t, u + t, y0 - 0.03, y1 + 0.03, d0 - 0.03, d1 + 0.03, 1);
  ledge(m, f, u - 0.02, u + 0.02, y0 + len * 0.2, y0 + len * 0.2 + 0.05, 0, d0, 1);
  ledge(m, f, u - 0.02, u + 0.02, y1 - len * 0.2, y1 - len * 0.2 + 0.05, 0, d0, 1);
  const [a0, b0, a1, b1] = atlas.cellUV(shop.shop, px0, px1);
  // Text along +y; letter tops away from the wall on the +u face, toward it on the other (never mirrored).
  const uvA = (y, d) => [a0 + ((y - y0) / (y1 - y0)) * (a1 - a0), b0 + ((d - d0) / (d1 - d0)) * (b1 - b0)];
  const uvB = (y, d) => [a0 + ((y - y0) / (y1 - y0)) * (a1 - a0), b0 + ((d1 - d) / (d1 - d0)) * (b1 - b0)];
  const face = (side, uv, attrs) => {
    const uu = u + side * (t + 0.003);
    const pts = side > 0 ? [[y0, d1], [y1, d1], [y1, d0], [y0, d0]] : [[y0, d0], [y1, d0], [y1, d1], [y0, d1]];
    signQuad(c, ...pts.map(([y, d]) => P(uu, y, d)), side > 0 ? D : mD, pts.map(([y, d]) => uv(y, d)), attrs);
  };
  if (ch) {
    const neon = col(NEON_COLORS[shop.neonColor]);
    for (const side of [1, -1]) {
      face(side, side > 0 ? uvA : uvB, { fg: neon, bg: col('#141414'), mode: 3, ch: 1, glow: 1.4, flicker: flick });
      const uu = u + side * (t + 0.05);
      const pts = side > 0 ? [[y0, d1], [y1, d1], [y1, d0], [y0, d0]] : [[y0, d0], [y1, d0], [y1, d1], [y0, d1]];
      signQuad(c, ...pts.map(([y, d]) => P(uu, y, d)), side > 0 ? D : mD, pts.map(([y, d]) => (side > 0 ? uvA : uvB)(y, d)), { fg: neon, mode: 4, ch: 1, glow: 1.6, flicker: flick });
    }
  } else for (const side of [1, -1]) face(side, side > 0 ? uvA : uvB, { fg, bg, mode: 0, glow: 1.1 });
}

function awning(batch, f, u0, u1, y, color, stripe = null) {
  const out = 1.3, drop = 0.55, val = 0.28;
  const n = [f.n[0] * drop, out, f.n[1] * drop];
  const l = Math.hypot(...n);
  const nn = n.map((v) => v / l);
  // The slope and the valance, in stripes when it has them.
  const k = stripe ? Math.max(2, Math.round((u1 - u0) / 0.3)) : 1;
  for (let i = 0; i < k; i++) {
    const a = u0 + ((u1 - u0) * i) / k, b = u0 + ((u1 - u0) * (i + 1)) / k;
    const cc = stripe && i % 2 ? stripe : color;
    batch.cquad(f.p(a, y, 0.02), f.p(b, y, 0.02), f.p(b, y - drop, out), f.p(a, y - drop, out), nn, cc);
    batch.cquad(f.p(a, y - drop, out), f.p(b, y - drop, out), f.p(b, y - drop - val, out), f.p(a, y - drop - val, out), f.n3, cc.clone().multiplyScalar(0.85));
  }
  batch.cquad(f.p(u0, y, 0.02), f.p(u0, y - drop, out), f.p(u0, y - drop - val, out), f.p(u0, y - drop, out), [-f.dir[0], 0, -f.dir[1]], color.clone().multiplyScalar(0.7));
  batch.cquad(f.p(u1, y, 0.02), f.p(u1, y - drop, out), f.p(u1, y - drop - val, out), f.p(u1, y - drop, out), [f.dir[0], 0, f.dir[1]], color.clone().multiplyScalar(0.7));
}

/** Cornice, Deco parapet or plain parapet along the top of a side. */
/** The cornice of a tier: the style's, a setback ledge under a tier above, Deco parapets. */
function corniceType(ctx, seg, isLast) {
  if (ctx.style.cornice === 'deco') return 'deco';
  if (!isLast) return 'setback';
  return ctx.style.cornice ?? 'none';
}

function cornice(ctx, f, sd, seg, top, trimRef, isLast) {
  const { style, c } = ctx;
  const tT = tileOf(trimRef);
  const trim = trimBatch(ctx, trimRef);
  const type = corniceType(ctx, seg, isLast);
  if (type === 'heavy') {
    trim.streak = { y0: top - 1.6, y1: top - 0.75, a0: 0.15, a1: 0.7 };
    ledge(trim, f, -0.06, f.L + 0.06, top - 1.35, top - 0.75, -0.02, 0.05, tT, { bottom: false }); // frieze
    trim.streak = 0.3;
    ledge(trim, f, -0.2, f.L + 0.2, top - 0.75, top - 0.45, -0.02, 0.28, tT); // bed mould
    ledge(trim, f, -0.55, f.L + 0.55, top - 0.45, top - 0.05, -0.02, 0.72, tT); // corona
    ledge(trim, f, -0.6, f.L + 0.6, top - 0.05, top + 0.12, -0.02, 0.8, tT); // cyma
    ledge(trim, f, -0.1, f.L + 0.1, top + 0.12, top + 0.75, -0.3, 0.0, tT, { bottom: false }); // blocking course
    // Brackets under the corona.
    if (c.detail) {
      const n = Math.max(2, Math.floor(f.L / 1.1));
      for (let k = 0; k <= n; k++) {
        const u = 0.25 + ((f.L - 0.5) * k) / n;
        const [x, y, z] = f.p(u, top - 0.75, 0);
        c.detail('bracket', { trim: trimRef }, x, y, z, Math.atan2(f.n[0], f.n[1]), ctx.b.key);
      }
    }
  } else if (type === 'light') {
    trim.streak = 0.35;
    ledge(trim, f, -0.2, f.L + 0.2, top - 0.5, top - 0.15, -0.02, 0.18, tT);
    ledge(trim, f, -0.3, f.L + 0.3, top - 0.15, top + 0.2, -0.02, 0.34, tT);
    ledge(trim, f, -0.05, f.L + 0.05, top + 0.2, top + 0.65, -0.25, 0, tT, { bottom: false });
  } else if (type === 'deco') {
    // Stepped parapet between the piers that rise above the roof.
    const wall = wallBatch(ctx, ctx.b.wall ?? style.wall);
    rect(wall, f, 0, f.L, top, top + (isLast ? 1.2 : 0.7), tileOf(ctx.b.wall ?? style.wall), ctx.uOff, ctx.plan.base);
    ledge(trim, f, -0.05, f.L + 0.05, top - 0.25, top + 0.05, -0.02, 0.12, tT);
    ledge(trim, f, -0.05, f.L + 0.05, top + (isLast ? 1.2 : 0.7), top + (isLast ? 1.38 : 0.85), -0.32, 0.06, tT);
  } else if (type === 'setback') {
    ledge(trim, f, -0.1, f.L + 0.1, top - 0.3, top + 0.05, -0.02, 0.25, tT);
    ledge(trim, f, -0.05, f.L + 0.05, top + 0.05, top + 0.9, -0.3, 0.0, tT, { bottom: false });
  } else {
    // Parapet with a metal or stone coping.
    ledge(trim, f, -0.04, f.L + 0.04, top - 0.1, top + 0.95, -0.3, 0.04, tT, { bottom: false });
    ledge(trim, f, -0.08, f.L + 0.08, top + 0.95, top + 1.05, -0.34, 0.08, tT);
  }
}

// ---- glass curtain walls ---------------------------------------------------------------------------

function curtainSeg(ctx, seg) {
  const { c, kit, style, plan } = ctx;
  const glassTint = col(kit.glass ?? '#1d2a33');
  const mullion = col(kit.mullion ?? '#5a6168');
  const spandrel = col(kit.spandrel ?? '#2b3036');
  const fin = kit.fin ?? 0.12;
  const top = seg.y[seg.floors];
  const lobbyFloors = seg.lobby ? 2 : 0;
  const trimRef = style.trim;
  const trim = trimBatch(ctx, trimRef);
  const tT = tileOf(trimRef);
  for (const sd of seg.sides) {
    const f = sideFrame(sd);
    for (let fl = 0; fl < seg.floors; fl++) {
      const yA = seg.y[fl], yB = seg.y[fl + 1];
      if (fl < lobbyFloors) {
        // Glass lobby, set back behind granite columns on the bay lines.
        for (let k = 0; k < sd.nb; k++) {
          const u0 = sd.u[k] + 0.3, u1 = sd.u[k + 1] - 0.3;
          // A double-height lobby behind the glass (storefront.js), as wide as the side.
          ctx.rand();
          const lb = packLobby(yA + (fl ? 0.1 : 0.05) - seg.y[0], seg.y[lobbyFloors] - 0.4 - seg.y[0]);
          c.glass.pane(f, u0, u1, yA + (fl ? 0.1 : 0.05), yB - (fl ? 0.35 : 0.05), 0.6, 2, lb.seed, ctx.frame, 12, lb.flags, [0.3 - u0, sd.L - 0.3 - u0]);
          storefrontFrame(ctx, f, { u0, u1, y0: yA + (fl ? 0.1 : 0.05), y1: yB - (fl ? 0.35 : 0.05) }, 0.6, fl ? 0 : 2);
        }
        if (fl === lobbyFloors - 1) {
          ledge(trim, f, -0.05, f.L + 0.05, yB - 0.4, yB + 0.15, -0.6, 0.05, tT); // lobby head
          for (let k = 0; k <= sd.nb; k++) pier(trim, f, Math.min(f.L - 0.3, Math.max(0.3, sd.u[k])), 0.6, seg.y[0], yB - 0.4, 0.15, tT, 0, plan.base);
          c.metal.current = mullion.clone().multiplyScalar(0.7);
          ledge(c.metal, f, f.L / 2 - 4, f.L / 2 + 4, seg.y[0] + 3.9, seg.y[0] + 4.15, 0.05, 3.0, 1);
        }
        continue;
      }
      // Vision glass between the slabs, spandrel band at the slab.
      for (let k = 0; k < sd.nb; k++) c.glass.pane(f, sd.u[k], sd.u[k + 1], yA + 0.12, yB - 0.62, 0.06, 0, ctx.rand(), glassTint, 4.5, 1 + 10);
      c.metal.current = spandrel;
      rect(c.metal, f, 0, f.L, yB - 0.62, yB + (fl === seg.floors - 1 ? 0 : 0.12), 1, 0, 0, -0.03);
    }
    // Mullion fins on every bay line, the corners included.
    c.metal.current = mullion;
    const y0 = seg.y[lobbyFloors];
    for (let k = 0; k <= sd.nb; k++) {
      const u = Math.min(f.L - 0.06, Math.max(0.06, sd.u[k]));
      const w = k === 0 || k === sd.nb ? 0.12 : 0.08;
      const u0 = u - w / 2, u1 = u + w / 2;
      c.metal.cquad(f.p(u0, y0, fin), f.p(u1, y0, fin), f.p(u1, top + 1.4, fin), f.p(u0, top + 1.4, fin), f.n3, mullion);
      c.metal.cquad(f.p(u0, y0, 0), f.p(u0, y0, fin), f.p(u0, top + 1.4, fin), f.p(u0, top + 1.4, 0), [-f.dir[0], 0, -f.dir[1]], mullion.clone().multiplyScalar(0.75));
      c.metal.cquad(f.p(u1, y0, 0), f.p(u1, y0, fin), f.p(u1, top + 1.4, fin), f.p(u1, top + 1.4, 0), [f.dir[0], 0, f.dir[1]], mullion.clone().multiplyScalar(0.75));
    }
    // Screen around the roof plant.
    c.metal.current = spandrel.clone().lerp(mullion, 0.35);
    rect(c.metal, f, 0, f.L, top, top + 1.4, 1, 0, 0, -0.02);
    c.metal.current = mullion;
    ledge(c.metal, f, -0.02, f.L + 0.02, top + 1.4, top + 1.5, -0.3, fin + 0.02, 1);
  }
}

// ---- crowns, roofs and what stands on them ----------------------------------------------------------

function crown(ctx, cr) {
  const { c, style, b } = ctx;
  const wallRef = b.wall ?? style.wall, trimRef = style.trim;
  const wall = wallBatch(ctx, wallRef), trim = trimBatch(ctx, trimRef);
  const tW = tileOf(wallRef), tT = tileOf(trimRef);
  const cx = (cr.x1 + cr.x2) / 2, cz = (cr.z1 + cr.z2) / 2;
  const w = cr.x2 - cr.x1, d = cr.z2 - cr.z1;
  const y = cr.y + 1.2;
  if (cr.type === 'stepped') {
    let hw = w / 2 - 2, hd = d / 2 - 2, yy = y;
    for (let k = 0; k < 3 && hw > 2 && hd > 2; k++) {
      const h = 3.3 + (2 - k) * 1.2;
      wall.box(cx - hw, cz - hd, cx + hw, cz + hd, yy, h, tW);
      trim.box(cx - hw - 0.15, cz - hd - 0.15, cx + hw + 0.15, cz + hd + 0.15, yy + h, 0.25, tT);
      yy += h + 0.25;
      hw *= 0.68;
      hd *= 0.68;
    }
    ctx.c.steel().box(cx - 0.08, cz - 0.08, cx + 0.08, cz + 0.08, yy, 7, 1);
  } else if (cr.type === 'lantern') {
    const hw = Math.min(w, d) * 0.22;
    wall.box(cx - hw * 1.4, cz - hw * 1.4, cx + hw * 1.4, cz + hw * 1.4, y, 3.2, tW);
    trim.box(cx - hw * 1.5, cz - hw * 1.5, cx + hw * 1.5, cz + hw * 1.5, y + 3.2, 0.3, tT);
    wall.box(cx - hw, cz - hw, cx + hw, cz + hw, y + 3.5, 6.5, tW);
    // Tall dark lancets on the lantern.
    c.metal.current = col('#1a1c1f');
    const x1 = cx - hw, x2 = cx + hw, z1 = cz - hw, z2 = cz + hw;
    for (const f of [wallFrame(x1, z2, x2, z2, [0, 0, 1]), wallFrame(x2, z1, x1, z1, [0, 0, -1]), wallFrame(x2, z2, x2, z1, [1, 0, 0]), wallFrame(x1, z1, x1, z2, [-1, 0, 0])]) {
      for (let k = 0; k < 3; k++) {
        const u = (f.L * (k + 1)) / 4;
        rect(c.metal, f, u - 0.35, u + 0.35, y + 4.3, y + 9.2, 1, 0, 0, 0.02);
      }
    }
    trim.box(cx - hw - 0.2, cz - hw - 0.2, cx + hw + 0.2, cz + hw + 0.2, y + 10, 0.35, tT);
    c.metal.current = col('#3f6b5c');
    c.metal.pyramid(cx - hw, cz - hw, cx + hw, cz + hw, y + 10.35, hw * 2.4, 1);
  } else {
    // Pyramid roof (copper gone green) on a stepped attic, a finial on top.
    const hw = w / 2 - 1.5, hd = d / 2 - 1.5;
    wall.box(cx - hw, cz - hd, cx + hw, cz + hd, y, 2.6, tW);
    trim.box(cx - hw - 0.25, cz - hd - 0.25, cx + hw + 0.25, cz + hd + 0.25, y + 2.6, 0.35, tT);
    c.metal.current = col('#4f7a68').lerp(col('#6b5a45'), ctx.rand() * 0.4);
    c.metal.pyramid(cx - hw, cz - hd, cx + hw, cz + hd, y + 2.95, Math.min(hw, hd) * 1.1, 1);
    ctx.c.steel().box(cx - 0.12, cz - 0.12, cx + 0.12, cz + 0.12, y + 2.95 + Math.min(hw, hd) * 1.1 - 0.5, 4.5, 1);
  }
}

function roofs(ctx) {
  const { c, plan, style, b } = ctx;
  const rp = roofPlan(plan, b);
  // Bulkheads in the building's own wall (towers: concrete plant rooms).
  const ref = plan.segs[plan.segs.length - 1].tower ? 'ph:concrete' : b.wall ?? style.wall ?? 'ph:concrete';
  drawRoofPlan(rp, { c, trim: trimBatch(ctx, ref), tT: tileOf(ref), tint: ctx.tint });
}

// ---- photo-facade towers (the old look, by name only) -----------------------------------------------

function photoTower(b, style, c, plan) {
  const seg = plan.segs[plan.segs.length - 1];
  if (plan.segs.length > 1) {
    // The podium: stone grid, like the generated ones.
    const ctx = { b, c, plan, style: BUILDING_STYLES.stone_grid_tower, kit: plan.segs[0].kit, rand: c.rand, tint: 0, uOff: 0, frame: col('#1f2124'), signColor: col('#333'), awningColor: col('#333'), awnings: 0 };
    masonrySeg(ctx, plan.segs[0]);
  }
  const { x1, z1, x2, z2 } = seg;
  const ty = seg.y[0];
  const h = seg.floors * FLOOR_H;
  const top = ty + h;
  const facade = c.facade(style.facade, style.night);
  const trim = c.trim(style.trim);
  const frame = new THREE.Color(style.frame);
  const lobbyH = seg.lobby ? 5.5 : 0;
  const vOff = c.rand() * 13;
  for (const sd of seg.sides) {
    const f = sideFrame(sd);
    if (lobbyH) {
      const open = [];
      const span = f.L - 1.2;
      const parts = Math.max(1, Math.ceil(span / 5));
      const pw = (span - (parts - 1) * 0.35) / parts;
      for (let k = 0; k < parts; k++) open.push({ u0: 0.6 + k * (pw + 0.35), u1: 0.6 + k * (pw + 0.35) + pw, y0: ty + 0.1, y1: ty + lobbyH - 0.5 });
      wallWithOpenings(trim, f, ty, ty + lobbyH, open, 4, 0, ty);
      for (const o of open) {
        reveal(trim, f, o.u0, o.u1, o.y0, o.y1, 0.4, 4);
        c.glass.pane(f, o.u0, o.u1, o.y0, o.y1, 0.4, 2, c.rand(), frame, 9, 1);
      }
      ledge(trim, f, -0.1, f.L + 0.1, ty + lobbyH - 0.45, ty + lobbyH, -0.02, 0.35, 4);
    }
    facade.quad(f.p(0, ty + lobbyH, 0), f.p(f.L, ty + lobbyH, 0), f.p(f.L, top, 0), f.p(0, top, 0), f.n3, [
      [0, (lobbyH + vOff) / 13], [f.L / 13, (lobbyH + vOff) / 13], [f.L / 13, (h + vOff) / 13], [0, (h + vOff) / 13],
    ]);
    ledge(trim, f, -0.05, f.L + 0.05, top - 1.4, top, -0.02, 0.2, 4);
  }
  roofTop(c.roof(), x1, z1, x2, z2, top, roofInfo('grey'));
  const mx = (x2 - x1) * 0.32, mz = (z2 - z1) * 0.32;
  trim.box((x1 + x2) / 2 - mx / 2, (z1 + z2) / 2 - mz / 2, (x1 + x2) / 2 + mx / 2, (z1 + z2) / 2 + mz / 2, top, 4.5, 4);
  if (c.impostor) impostorQuads({ b, c, plan, style, kit: plan.kit, tint: 0 }, c.impostor);
}

// ---- far impostors ----------------------------------------------------------------------------------

/** The far boxes of a layout building into an ImpostorBatch (city.js: per chunk, again when one is damaged). */
export function buildingImpostor(b, y0, batch) {
  const plan = buildingPlan(b, y0);
  impostorQuads({ plan, b, style: plan.style, kit: plan.kit }, batch);
}

export const IMPOSTOR_INSET = 0.45; // m inside the walls: the box also casts the building's shadow

/**
 * One box per tier for the far view and for shadows. uv: (u along the side from the first window bay's
 * edge, v up from the tier's foot), ia: (bay spacing, window width, window height, ground floor height),
 * ib: (wall color rgb, type + seed): type 0 punched windows, 1 curtain wall, 2 blank (roofs, party walls).
 */
export function impostorQuads(ctx, batch) {
  const { plan, b, style } = ctx;
  const tint = tintOf(b);
  const tone = ctx.kit.type === 'masonry' ? wallTone(b.wall ?? style.wall, tint) : col(ctx.kit.tone ?? TEXTURE_TONE[b.wall ?? style.wall] ?? '#9a948c');
  const rp = roofPlan(plan, b);
  const roofTone = col(rp.color).multiplyScalar(0.8 + tint * 0.2);
  const seed = ((Math.abs(hash(b.key)) % 997) / 997) * 0.9;
  const e = IMPOSTOR_INSET;
  for (const seg of plan.segs) {
    const x1 = seg.x1 + e, z1 = seg.z1 + e, x2 = seg.x2 - e, z2 = seg.z2 - e;
    const y0 = seg.y[0], y1 = seg.y[seg.floors] + (seg.tower ? 1.4 : 0.8);
    const groundH = seg.upper || seg.tower ? 0 : seg.y[1] - seg.y[0];
    for (const sd of seg.sides) {
      const f = sideFrame(sd);
      const curtain = seg.tower;
      const blank = !sd.exposed && sd.party;
      const win = seg.win;
      const spacing = curtain ? sd.u[1] - sd.u[0] : win.spacing;
      const ww = curtain ? spacing - 0.1 : Math.min(win.w, spacing - 0.4 - (ctx.kit.piers === 1 ? ctx.kit.pierW : 0));
      const wh = curtain ? FLOOR_H - 0.74 : win.h;
      const margin = curtain ? 0 : (sd.L - sd.nb * spacing) / 2;
      batch.info = [spacing, ww, wh, groundH, tone.r, tone.g, tone.b, (blank ? 2 : curtain ? 1 : 0) + seed];
      const a = f.p(0, 0, -e), bb = f.p(f.L, 0, -e);
      batch.quad([a[0], y0, a[2]], [bb[0], y0, bb[2]], [bb[0], y1, bb[2]], [a[0], y1, a[2]], f.n3, [[-margin, 0], [f.L - margin, 0], [f.L - margin, y1 - y0], [-margin, y1 - y0]]);
    }
    batch.info = [1, 0, 0, 0, roofTone.r, roofTone.g, roofTone.b, 2 + seed];
    batch.top(x1, z1, x2, z2, y1, 1);
  }
  // Plant rooms, cooling towers, tanks and helipads stand out of the far boxes (and cast shadows).
  for (const r of roofImpostorBoxes(rp)) {
    const t = col(r.tone);
    batch.info = [1, 0, 0, 0, t.r, t.g, t.b, 2 + seed];
    batch.box(r.x1, r.z1, r.x2, r.z2, r.y, r.h + 0.1, 1);
  }
}

const hash = (s) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7);

// ---- instanced detail shapes ------------------------------------------------------------------------

/** Local quads for detail shapes: x across, y up, z out of the wall. */
class LocalBatch {
  constructor(color = null) {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.col = color ? [] : null;
    this.color = color;
    this.idx = [];
  }

  quad(a, b, c, d, n, tile = 1) {
    const i = this.pos.length / 3;
    for (const p of [a, b, c, d]) this.pos.push(p[0], p[1], p[2]);
    for (let k = 0; k < 4; k++) this.nor.push(n[0], n[1], n[2]);
    // Planar UVs by the face's main axis.
    const ax = Math.abs(n[0]) > 0.5 ? [2, 1] : Math.abs(n[1]) > 0.5 ? [0, 2] : [0, 1];
    for (const p of [a, b, c, d]) this.uv.push(p[ax[0]] / tile, p[ax[1]] / tile);
    if (this.col) for (let k = 0; k < 4; k++) this.col.push(this.color.r, this.color.g, this.color.b);
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
    if (cx * n[0] + cy * n[1] + cz * n[2] >= 0) this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
    else this.idx.push(i, i + 2, i + 1, i, i + 3, i + 2);
  }

  /** Box x0..x1, y0..y1, z0..z1 without its back (z0) face. */
  box(x0, x1, y0, y1, z0, z1, tile = 1, { bottom = true } = {}) {
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], tile);
    this.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], [0, 1, 0], tile);
    if (bottom) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], tile);
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], tile);
    this.quad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], [1, 0, 0], tile);
  }

  geometry() {
    if (!this.idx.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.col) g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/**
 * The shared shape of a detail kind: { frame: geometry (vertex colors, the frame material) | null,
 * stone: geometry (uv, the trim's material) | null }. Origin: the middle of the window's sill line on
 * the wall face; +x along the wall, +z out of it.
 */
export function detailShape(kind, spec) {
  // Stone pieces share the frame's mesh (one instanced mesh per shape): vertex colors in the trim's tone.
  const stoneColor = new THREE.Color(TEXTURE_TONE[spec.trim] ?? '#a19e98').multiplyScalar(0.95);
  if (kind === 'bracket') {
    const s = new LocalBatch(stoneColor);
    // A scroll bracket under the corona: a block tapering to the wall, and its cap.
    s.box(-0.09, 0.09, 0.05, 0.3, 0, 0.62, 2);
    s.box(-0.09, 0.09, -0.2, 0.05, 0, 0.3, 2);
    s.box(-0.12, 0.12, 0.3, 0.36, 0, 0.66, 2, { bottom: false });
    return { frame: s.geometry(), stone: null };
  }
  const { w, h, depth, mull, sill, hood, panel } = spec;
  const fr = new LocalBatch(new THREE.Color(spec.frame));
  const st = fr; // stone after the frame, in its own color (set below)
  const x0 = -w / 2, x1 = w / 2;
  const zg = -depth; // glass plane
  const fw = 0.075, ft = 0.075; // frame width and thickness
  const zf = zg + ft;
  // Frame: the ring's face and its inner lips.
  fr.quad([x0, 0, zf], [x0 + fw, 0, zf], [x0 + fw, h, zf], [x0, h, zf], [0, 0, 1]);
  fr.quad([x1 - fw, 0, zf], [x1, 0, zf], [x1, h, zf], [x1 - fw, h, zf], [0, 0, 1]);
  fr.quad([x0 + fw, 0, zf], [x1 - fw, 0, zf], [x1 - fw, fw, zf], [x0 + fw, fw, zf], [0, 0, 1]);
  fr.quad([x0 + fw, h - fw, zf], [x1 - fw, h - fw, zf], [x1 - fw, h, zf], [x0 + fw, h, zf], [0, 0, 1]);
  fr.quad([x0 + fw, fw, zg], [x0 + fw, fw, zf], [x0 + fw, h - fw, zf], [x0 + fw, h - fw, zg], [1, 0, 0]);
  fr.quad([x1 - fw, fw, zg], [x1 - fw, fw, zf], [x1 - fw, h - fw, zf], [x1 - fw, h - fw, zg], [-1, 0, 0]);
  fr.quad([x0 + fw, h - fw, zg], [x1 - fw, h - fw, zg], [x1 - fw, h - fw, zf], [x0 + fw, h - fw, zf], [0, -1, 0]);
  fr.quad([x0 + fw, fw, zg], [x1 - fw, fw, zg], [x1 - fw, fw, zf], [x0 + fw, fw, zf], [0, 1, 0]);
  // Sashes and mullions.
  const bar = (a0, a1, b0, b1, z = zg + 0.055) => {
    fr.quad([a0, b0, z], [a1, b0, z], [a1, b1, z], [a0, b1, z], [0, 0, 1]);
    if (a1 - a0 < b1 - b0) {
      fr.quad([a0, b0, zg], [a0, b0, z], [a0, b1, z], [a0, b1, zg], [-1, 0, 0]);
      fr.quad([a1, b0, zg], [a1, b0, z], [a1, b1, z], [a1, b1, zg], [1, 0, 0]);
    } else {
      fr.quad([a0, b1, zg], [a1, b1, zg], [a1, b1, z], [a0, b1, z], [0, 1, 0]);
      fr.quad([a0, b0, zg], [a1, b0, zg], [a1, b0, z], [a0, b0, z], [0, -1, 0]);
    }
  };
  const mb = 0.045;
  const ix0 = x0 + fw, ix1 = x1 - fw, iy0 = fw, iy1 = h - fw;
  const vbar = (x) => bar(x - mb / 2, x + mb / 2, iy0, iy1);
  const hbar = (y, a = ix0, b = ix1) => bar(a, b, y - mb / 2, y + mb / 2);
  if (mull === 1) {
    hbar(h * 0.55);
    if (w > 1.35) vbar(0);
  } else if (mull === 2) {
    const a = x0 + w * 0.24, b = x1 - w * 0.24;
    bar(a - 0.06, a + 0.06, iy0, iy1, zg + 0.07);
    bar(b - 0.06, b + 0.06, iy0, iy1, zg + 0.07);
    hbar(h * 0.55, ix0, a - 0.06);
    hbar(h * 0.55, b + 0.06, ix1);
    hbar(h * 0.82, a + 0.06, b - 0.06);
  } else if (mull === 3) {
    vbar(0);
    hbar(h * 0.66);
  } else if (mull === 4) vbar(0);
  else if (mull === 5) for (let k = 1, n = Math.max(2, Math.round(w / 1.2)); k < n; k++) vbar(x0 + (w * k) / n);
  else if (mull === 6) {
    const nx = Math.max(2, Math.round(w / 0.55)), ny = Math.max(2, Math.round(h / 0.5));
    for (let k = 1; k < nx; k++) bar(x0 + (w * k) / nx - 0.02, x0 + (w * k) / nx + 0.02, iy0, iy1);
    for (let k = 1; k < ny; k++) bar(ix0, ix1, (h * k) / ny - 0.02, (h * k) / ny + 0.02);
  }
  // Stone: sill, hood, spandrel panel.
  const frameColor = fr.color;
  fr.color = stoneColor;
  if (sill) {
    st.box(x0 - 0.1, x1 + 0.1, -0.13, 0.0, -0.02, 0.12, 2);
    st.quad([x0, 0, -0.02], [x1, 0, -0.02], [x1, 0, zf], [x0, 0, zf], [0, 1, 0], 2); // sill board into the reveal
  }
  if (hood === 'lintel' || hood === 'keystone') {
    st.box(x0 - 0.15, x1 + 0.15, h, h + 0.24, -0.02, 0.06, 2);
    if (hood === 'keystone') st.box(-0.16, 0.16, h - 0.06, h + 0.36, -0.02, 0.12, 2);
  } else if (hood === 'pediment') {
    st.box(x0 - 0.12, x1 + 0.12, h, h + 0.16, -0.02, 0.08, 2);
    st.box(x0 - 0.22, x1 + 0.22, h + 0.16, h + 0.3, -0.02, 0.2, 2);
    st.box(x0 - 0.18, x1 + 0.18, h + 0.3, h + 0.36, -0.02, 0.15, 2, { bottom: false });
  }
  if (spec.rib) {
    // Deco: a bronze rib across the spandrel panel below.
    fr.color = frameColor;
    const ry = -spec.rib / 2 - 0.15;
    fr.box(x0 + 0.05, x1 - 0.05, ry - 0.035, ry + 0.035, 0.02, 0.06, 1);
    fr.box(x0 + 0.05, x1 - 0.05, ry - 0.2, ry - 0.15, 0.02, 0.045, 1);
    fr.box(-0.12, 0.12, ry - 0.12, ry + 0.12, 0.02, 0.08, 1);
    fr.color = stoneColor;
  }
  if (panel) {
    const py0 = -0.95, py1 = -0.3;
    st.box(x0 + 0.08, x1 - 0.08, py0, py0 + 0.06, -0.02, 0.04, 2);
    st.box(x0 + 0.08, x1 - 0.08, py1 - 0.06, py1, -0.02, 0.04, 2);
    st.box(x0 + 0.08, x0 + 0.14, py0 + 0.06, py1 - 0.06, -0.02, 0.04, 2);
    st.box(x1 - 0.14, x1 - 0.08, py0 + 0.06, py1 - 0.06, -0.02, 0.04, 2);
  }
  return { frame: fr.geometry(), stone: null };
}

// ---- materials ------------------------------------------------------------------

const BLANK = new Map();
/** 1x1 texture of one color (placeholder until a map is in). */
function blank(rgba, srgb) {
  const key = `${rgba}|${srgb}`;
  if (!BLANK.has(key)) {
    const t = new THREE.DataTexture(new Uint8Array(rgba), 1, 1);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.needsUpdate = true;
    BLANK.set(key, t);
  }
  return BLANK.get(key);
}

const MAPS = {
  ph: (id) => ({ map: `/assets/ph/tex/${id}/diff.jpg`, normalMap: `/assets/ph/tex/${id}/nor_gl.jpg`, roughnessMap: `/assets/ph/tex/${id}/rough.jpg` }),
  acg: (id) => ({ map: `/assets/acg/${id}/Color.jpg`, normalMap: `/assets/acg/${id}/NormalGL.jpg`, roughnessMap: `/assets/acg/${id}/Roughness.jpg` }),
};

const facadeMats = new Map();

/**
 * The material of a wall, base or trim texture: its PBR maps with the baked weathering (wgrime) and
 * world-space tone variation and rain streaks on top. Geometry without wgrime (debris, rubble) draws
 * plain. One per texture ref, shared by every chunk.
 */
export function facadeMaterial(ref, { fallback = null } = {}) {
  if (facadeMats.has(ref)) return facadeMats.get(ref);
  const base = new THREE.Color(fallback ?? TEXTURE_TONE[ref] ?? '#9a948c');
  const [source, id] = ref.split(':');
  const urls = MAPS[source]?.(id);
  // Damp in wet weather (realism.js), no puddles on walls.
  const look = lookOf(ref);
  const m = wet(GPU.on ? facadeNodeMaterial(base, look) : facadeGlslMaterial(base, look), { puddles: false, walls: 0.35 });
  m.name = `facade ${ref}`;
  m.userData.facadeRef = ref;
  facadeMats.set(ref, m);
  if (urls) {
    for (const [slot, url] of Object.entries(urls)) {
      // Albedo in 2K where Poly Haven has it (facades are seen close up and at grazing angles), the
      // other maps in 1K (VRAM); all with full anisotropic filtering.
      const hi = slot === 'map' && source === 'ph' ? url.replace(/\.jpg$/, '.2k.jpg') : null;
      (hi ? loadTexture(hi, true).then((t) => t ?? loadTexture(url, true)) : loadTexture(url, slot === 'map')).then((t) => {
        if (!t) return;
        if (t.anisotropy < ANISOTROPY) {
          crisp(t); // (loadTexture's textures have it already; realism.js)
          t.needsUpdate = true;
        }
        m.userData.setMap(slot, t);
        if (slot === 'map') m.color?.set?.('#ffffff');
        m.userData.loaded = (m.userData.loaded ?? 0) + 1;
      });
    }
  }
  return m;
}

// Painted brick's paints (linear) and the scan's mean luminance (its lightness is kept, its blue is not).
const PAINT_LIN = PAINTS.map((h) => new THREE.Color(h));
const PAINT_LUM = 0.314;

function facadeNodeMaterial(base, look = lookOf('')) {
  const T = WEBGPU.TSL;
  const { Fn, attribute, texture, uv, positionWorld, vec2, vec3, vec4, float, uniform, fract, floor, sin, dot, mix, smoothstep, clamp, normalMap, max, select } = T;
  const m = new WEBGPU.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  const mapN = texture(blank([255, 255, 255, 255], true), uv());
  const norN = texture(blank([128, 128, 255, 255], false), uv());
  const rouN = texture(blank([235, 235, 235, 255], false), uv());
  const tone = uniform(base.clone());
  const hasMap = uniform(0);
  let hasNormal = false;
  m.userData.nodes = { mapN, norN, rouN, hasMap };
  m.userData.setMap = (slot, t) => {
    if (slot === 'map') (mapN.value = t), (hasMap.value = 1);
    else if (slot === 'normalMap') {
      norN.value = t;
      if (!hasNormal) {
        hasNormal = true;
        m.normalNode = normalMap(norN, vec2(1.3, 1.3));
        m.needsUpdate = true;
      }
    } else rouN.value = t;
    m.needsUpdate = true;
  };
  const hash = (p) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));
  const noise = (p) => {
    const i = floor(p), f = fract(p);
    const u = f.mul(f).mul(f.mul(-2).add(3));
    const a = hash(i), b = hash(i.add(vec2(1, 0))), c = hash(i.add(vec2(0, 1))), d = hash(i.add(vec2(1, 1)));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  };
  const grime = Fn((builder) => (builder.geometry?.hasAttribute?.('wgrime') ? attribute('wgrime', 'vec3') : vec3(0, 0, 0)));
  const W = positionWorld;
  const h = W.x.add(W.z);
  const sat = uniform(look.sat);
  const paints = PAINT_LIN.map((c) => vec3(c.r, c.g, c.b));
  /** The building's paint (painted brick only: the pick is built into those materials alone). */
  const painted = (g, lum) => {
    const pi = floor(fract(g.z.add(1).mul(13.7)).mul(paints.length));
    let paint = paints[paints.length - 1];
    for (let k = paints.length - 2; k >= 0; k--) paint = select(pi.lessThan(k + 0.5), paints[k], paint);
    return paint.mul(clamp(lum.div(PAINT_LUM), 0.45, 1.35));
  };
  m.colorNode = Fn(() => {
    const g = grime();
    const raw = mix(tone, mapN.rgb, hasMap);
    // Scans are cleaner and brighter than city walls: toned down; painted brick gets its building's paint.
    const lum = dot(raw, vec3(0.2126, 0.7152, 0.0722));
    const tex = look.paint ? painted(g, lum) : mix(vec3(lum), raw, sat);
    // Tone over ~25 m and ~6 m, lighter or darker per building (g.z).
    const n1 = noise(vec2(h.mul(0.04), W.y.mul(0.04)));
    const n2 = noise(vec2(h.mul(0.17).add(13.1), W.y.mul(0.17)));
    const t = float(0.9).add(n1.sub(0.5).mul(0.45)).add(n2.sub(0.5).mul(0.2)).add(g.z.mul(0.3));
    // Rain streaks: long thin vertical noise, where the mask says (under sills and ledges) and faintly everywhere.
    const s1 = noise(vec2(h.mul(5.3), W.y.mul(0.22)));
    const s2 = noise(vec2(h.mul(1.7).add(5.0), W.y.mul(0.09)));
    const streak = smoothstep(0.4, 0.8, s1.mul(0.65).add(s2.mul(0.35))).mul(g.y.mul(0.9).add(0.25));
    // Grimy patches a few meters across.
    const blot = smoothstep(0.55, 0.85, noise(vec2(h.mul(0.09).add(3.1), W.y.mul(0.07)))).mul(0.2);
    const dark = float(1).sub(g.x.mul(0.8)).sub(streak.mul(0.7)).sub(blot);
    // Each building a little warmer or cooler.
    const warm = mix(vec3(0.96, 0.99, 1.04), vec3(1.05, 1.0, 0.92), clamp(g.z.mul(1.4).add(0.5), 0, 1));
    const albedo = tex.mul(t).mul(max(dark, 0.12)).mul(warm);
    return vec4(albedo, 1);
  })();
  m.roughnessNode = Fn(() => {
    const g = grime();
    return clamp(rouN.g.mul(0.95).add(g.y.mul(0.05)), 0.35, 1);
  })();
  return m;
}

function facadeGlslMaterial(base, look = lookOf('')) {
  const m = new THREE.MeshStandardMaterial({ color: base, roughness: 0.92, metalness: 0 });
  m.userData.setMap = (slot, t) => {
    m[slot] = t;
    m.needsUpdate = true;
  };
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 wgrime;\nvarying vec3 vGrime;\nvarying vec3 vFacW;')
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
        vGrime = wgrime;
        vec4 facW = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          facW = instanceMatrix * facW;
        #endif
        vFacW = ( modelMatrix * facW ).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vGrime;
        varying vec3 vFacW;
        float facHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
        float facNoise( vec2 p ) {
          vec2 i = floor( p ), f = fract( p );
          vec2 u = f * f * ( 3.0 - 2.0 * f );
          return mix( mix( facHash( i ), facHash( i + vec2( 1.0, 0.0 ) ), u.x ), mix( facHash( i + vec2( 0.0, 1.0 ) ), facHash( i + vec2( 1.0 ) ), u.x ), u.y );
        }
        vec3 facPaint( float t ) {
          float k = floor( fract( ( t + 1.0 ) * 13.7 ) * ${PAINT_LIN.length}.0 );
          vec3 c = vec3( ${PAINT_LIN.at(-1).toArray().map((v) => v.toFixed(4)).join(', ')} );
          ${PAINT_LIN.slice(0, -1).map((c, k) => `if ( k < ${k}.5 ) return vec3( ${c.toArray().map((v) => v.toFixed(4)).join(', ')} );`).join('\n          ')}
          return c;
        }`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        {
          float h = vFacW.x + vFacW.z;
          float n1 = facNoise( vec2( h * 0.04, vFacW.y * 0.04 ) );
          float n2 = facNoise( vec2( h * 0.17 + 13.1, vFacW.y * 0.17 ) );
          float lum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          diffuseColor.rgb = mix( vec3( lum ), diffuseColor.rgb, ${look.sat.toFixed(3)} );
          #ifdef FAC_PAINT
            diffuseColor.rgb = facPaint( vGrime.z ) * clamp( lum / ${PAINT_LUM}, 0.45, 1.35 );
          #endif
          float t = 0.9 + ( n1 - 0.5 ) * 0.45 + ( n2 - 0.5 ) * 0.2 + vGrime.z * 0.3;
          float s = smoothstep( 0.4, 0.8, facNoise( vec2( h * 5.3, vFacW.y * 0.22 ) ) * 0.65 + facNoise( vec2( h * 1.7 + 5.0, vFacW.y * 0.09 ) ) * 0.35 ) * ( vGrime.y * 0.9 + 0.25 );
          float blot = smoothstep( 0.55, 0.85, facNoise( vec2( h * 0.09 + 3.1, vFacW.y * 0.07 ) ) ) * 0.2;
          float dark = max( 1.0 - vGrime.x * 0.8 - s * 0.7 - blot, 0.12 );
          vec3 warm = mix( vec3( 0.96, 0.99, 1.04 ), vec3( 1.05, 1.0, 0.92 ), clamp( vGrime.z * 1.4 + 0.5, 0.0, 1.0 ) );
          diffuseColor.rgb *= t * dark * warm;
        }`);
  };
  if (look.paint) m.defines = { ...(m.defines ?? {}), FAC_PAINT: '' };
  m.normalScale.set(1.3, 1.3);
  m.customProgramCacheKey = () => `facade-wall-v2-${look.sat}-${look.paint ? 1 : 0}`;
  return m;
}

/** Window frames, mullions and painted metal: vertex (or instance) colors. */
export function createFrameMaterial() {
  const params = { vertexColors: true, roughness: 0.62, metalness: 0.12 };
  const m = GPU.on ? new WEBGPU.MeshStandardNodeMaterial(params) : new THREE.MeshStandardMaterial(params);
  m.name = 'facade frames';
  return m;
}

// The interior behind a window: a box room seen through the glass (interior mapping), with its
// type (home: warm light, curtains and blinds; office: ceiling light panels, desks, whole floors lit
// late; shop: bright, shelves), lit or dark by night. Frame and sash bars are painted on the glass
// only far away (near the camera they are geometry: detailShape).
const INTERIOR = /* glsl */ `
{
  float seed = vWdata.x;
  float kind = vWdata.y;          // 0 window, 1 shop, 2 lobby, 3 door, 4 rollup
  float depthM = vWdata.z;
  float flags = vWdata.w;
  float pattern = floor( flags / 100.0 + 0.01 );
  float rest = flags - pattern * 100.0;
  float noBars = step( 9.5, rest );
  float room = rest - noBars * 10.0;  // 0 home, 1 office, 2 shop
  vec2 uv = vWuv;
  vec3 V = normalize(vWPos - cameraPosition);
  vec3 T = normalize(vec3(vWtan.x, 0.0, vWtan.z)), N = normalize(vec3(vWnorm.x, 0.0, vWnorm.z)), Bv = vec3(0.0, 1.0, 0.0);
  vec3 d = vec3(dot(V, T) / vWsize.x, dot(V, Bv) / vWsize.y, -dot(V, N) / depthM);
  d = sign(d) * max(abs(d), vec3(1e-5));
  vec3 o = vec3(uv, 0.0);
  vec3 tp = (step(0.0, d) - o) / d;
  float t = min(min(tp.x, tp.y), tp.z);
  vec3 hit = o + d * t;
  vec3 base = roomTint(seed, kind);
  float fl = floor( vWPos.y / 3.3 );
  // A ~37 m cell's own random value (a mix of the cell numbers had repeated: cells 5 across and 2 along
  // got nearly the same one, so whole buildings showed the same lit floors in rows across the city).
  float bl = fract( sin( dot( floor( vWPos.xz / 37.0 ), vec2( 127.1, 311.7 ) ) ) * 43758.5453 ) * 97.0;
  float floorLit = step( fract( sin( fl * 12.9898 + bl * 78.233 ) * 43758.5453 ), 0.5 );
  float lit = room > 0.5 && room < 1.5 ? mix( step( fract( seed * 91.7 ), 0.1 ), step( fract( seed * 91.7 ), 0.88 ), floorLit ) : step( fract( seed * 91.7 ), kind > 0.5 ? 0.85 : 0.42 );
  vec3 col;
  if (tp.z <= tp.x && tp.z <= tp.y) {
    col = base * 0.9 * mix(0.5, 1.0, step(0.32, hit.y));
    col = mix(col, vec3(0.92, 0.9, 0.85), 0.35 * step(0.55, hit.y) * step(abs(hit.x - 0.5), 0.18) * step(hit.y, 0.85) * step(0.5, fract(seed * 7.3)) * step(room, 0.5));
    col = mix(col, vec3(0.55, 0.5, 0.42) * base, step(room, 2.5) * step(1.5, room) * step(0.15, fract(hit.y * 4.0)) * 0.6);
  } else if (tp.y <= tp.x) {
    if (d.y > 0.0) {
      col = vec3(0.82, 0.81, 0.78);
      float panel = step(0.3, fract(hit.x * 2.0)) * step(fract(hit.x * 2.0), 0.7) * step(0.35, fract(hit.z * 3.0)) * step(fract(hit.z * 3.0), 0.65);
      col += vec3(2.2, 2.25, 2.3) * panel * step(0.5, room) * step(room, 1.5) * lit * uNight;
      col += vec3(1.6, 1.2, 0.8) * smoothstep(0.35, 0.0, length(hit.xz - vec2(0.5, 0.5))) * step(room, 0.5) * lit * uNight;
    } else col = mix(vec3(0.24, 0.16, 0.1), mix(base * 0.4, vec3(0.32, 0.34, 0.38), step(0.5, room)), 0.5);
  } else {
    col = base * 0.7;
  }
  col *= 1.0 - 0.4 * hit.z;
  float level = mix(kind > 0.5 ? 0.14 : mix(0.05, 0.014, noBars), mix(0.025, kind > 0.5 ? 1.05 : (room > 0.5 ? 1.25 : 1.05), lit), uNight);
  float cosV = clamp(abs(dot(V, N)), 0.0, 1.0);
  float f0 = mix(0.04, 0.12, noBars);
  float through = 1.0 - (f0 + (1.0 - f0) * pow(1.0 - cosV, 5.0));
  vec3 lamp = mix(vec3(1.0), room > 0.5 && room < 1.5 ? vec3(0.95, 0.97, 1.0) : vec3(1.0, 0.78, 0.52), uNight);
  vec3 interior = col * lamp * level;
  if (d.z <= 0.0) interior = vec3(0.0);
  // Homes: curtains at the sides, blinds part way down. Offices: blinds now and then.
  float curtain = step(room, 0.5) * step(0.35, fract(seed * 4.3)) * (step(uv.x, 0.16) + step(0.84, uv.x));
  vec3 cloth = mix(vec3(0.7, 0.62, 0.5), vec3(0.5, 0.18, 0.15), step(0.7, fract(seed * 2.9))) * mix(0.3, mix(0.05, 1.1, lit), uNight);
  interior = mix(interior, cloth * (0.85 + 0.15 * sin(uv.x * 90.0)), clamp(curtain, 0.0, 1.0));
  float cellH = fract(sin(bl * 3.17 + fl * 0.013 + 91.3) * 43758.5453);
  float cellB = fract(sin(bl * 7.31 + 17.9) * 43758.5453);
  float isOff = step(0.5, room) * step(room, 1.5);
  float drop = mix(fract(seed * 13.1) * 0.75, fract(cellB * 7.3) * 0.55 + fract(seed * 13.1) * 0.12, isOff * 0.75);
  float blind = kind < 0.5 ? drop * step(fract(seed * 7.9), mix(0.12, 0.8, cellB)) : 0.0;
  vec3 blindC = cellH < 0.45 ? vec3(0.6, 0.58, 0.53) : cellH < 0.8 ? vec3(0.38, 0.39, 0.4) : vec3(0.15, 0.15, 0.16);
  if (uv.y > 1.0 - blind) interior = blindC * (0.8 + 0.2 * step(0.5, fract(uv.y * vWsize.y * 18.0))) * mix(0.22, mix(0.04, 1.3, lit), uNight);
  if (kind > 2.5) {
    interior = kind > 3.5
      ? vec3(0.45, 0.47, 0.5) * (0.75 + 0.25 * step(0.5, fract(uv.y * vWsize.y * 4.0))) * 0.25
      : vec3(0.2, 0.12, 0.07) * 0.35;
  }
  // Bars painted on the glass, far away only (near: geometry).
  float farK = smoothstep(55.0, 80.0, length(vWPos - cameraPosition)); // (city.js DETAIL_RANGE: geometry bars nearer)
  vec2 m = uv * vWsize;
  vec2 aw = max(fwidth(m) * 0.75, vec2(1e-4));
  #define UNDER(v, e, w) (1.0 - smoothstep((e) - (w), (e) + (w), (v)))
  float fw = kind > 0.5 ? 0.08 : 0.07;
  float bars = UNDER(m.x, fw, aw.x) + UNDER(vWsize.x - m.x, fw, aw.x) + UNDER(m.y, fw, aw.y) + UNDER(vWsize.y - m.y, fw, aw.y);
  if (kind < 0.5) {
    bars += UNDER(abs(uv.y - 0.55) * vWsize.y, 0.03, aw.y) * step(0.5, pattern) * step(pattern, 1.5);
    bars += UNDER(abs(uv.x - 0.5) * vWsize.x, 0.03, aw.x) * (step(0.5, pattern) * step(pattern, 1.5) * step(1.35, vWsize.x) + step(2.5, pattern) * step(pattern, 4.5));
    bars += (UNDER(abs(uv.x - 0.24) * vWsize.x, 0.05, aw.x) + UNDER(abs(uv.x - 0.76) * vWsize.x, 0.05, aw.x)) * step(1.5, pattern) * step(pattern, 2.5);
    bars += (smoothstep(0.255 - aw.x, 0.255 + aw.x, abs(fract(m.x / 0.55) - 0.5) * 0.55) + smoothstep(0.23 - aw.y, 0.23 + aw.y, abs(fract(m.y / 0.5) - 0.5) * 0.5)) * step(5.5, pattern);
  } else if (kind < 2.5) {
    bars += smoothstep(0.825 - aw.x, 0.825 + aw.x, abs(fract(m.x / 1.7) - 0.5) * 1.7);
  }
  bars = clamp(bars, 0.0, 1.0) * farK * (1.0 - noBars);
  if (kind > 2.5) bars = 0.0;
  // Shops (storefront.js): the shop's room, its lettering, neon and decals, the roller shutter.
  bool shopPane = room > 1.5 && kind > 0.5 && kind < 2.5;
  vec3 shopC = vec3(0.012, 0.014, 0.016);
  float shopR = roughnessFactor;
  if (shopPane) shopInterior(vWuv, vWsize, seed, depthM, pattern, vWtan.y, vWnorm.y, V, T, N, uNight, shopC, roughnessFactor, interior, shopC, shopR);
  totalEmissiveRadiance += interior * (shopPane ? 1.0 : through) * (1.0 - bars);
  vec3 tint = shopPane ? shopC : noBars > 0.5 ? vWframe * 0.25 : vec3(0.012, 0.014, 0.016);
  diffuseColor.rgb = mix(kind > 2.5 ? vec3(0.0) : tint, vWframe, bars);
  roughnessFactor = mix(kind > 2.5 ? 0.7 : shopPane ? shopR : roughnessFactor + fract(seed * 3.7) * 0.06, 0.55, bars);
}
`;

/** The window glass material (one for the whole city). */
export function createGlassMaterial() {
  if (GPU.on) return glassNodeMaterial();
  const m = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.04, metalness: 0, ior: 1.5, specularIntensity: 1 });
  const uniforms = { uNight: { value: 0 } };
  m.userData.setNight = (k) => (uniforms.uNight.value = k);
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uniforms.uNight;
    Object.assign(shader.uniforms, shopUniforms());
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec2 wuv; attribute vec2 wsize; attribute vec4 wdata; attribute vec3 wtan; attribute vec3 wnorm; attribute vec3 wframe;
        varying vec2 vWuv; varying vec2 vWsize; varying vec4 vWdata; varying vec3 vWtan; varying vec3 vWnorm; varying vec3 vWframe; varying vec3 vWPos;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vWuv = wuv; vWsize = wsize; vWdata = wdata; vWtan = wtan; vWnorm = wnorm; vWframe = wframe;
        vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uNight;
        varying vec2 vWuv; varying vec2 vWsize; varying vec4 vWdata; varying vec3 vWtan; varying vec3 vWnorm; varying vec3 vWframe; varying vec3 vWPos;
        vec3 roomTint(float s, float kind) {
          vec3 a = vec3(0.86, 0.8, 0.7), b = vec3(0.7, 0.76, 0.8), c = vec3(0.82, 0.72, 0.62), d = vec3(0.62, 0.68, 0.6);
          float k = fract(s * 5.17);
          vec3 t = k < 0.25 ? a : k < 0.5 ? b : k < 0.75 ? c : d;
          if (kind > 0.5 && kind < 1.5) t = mix(t, vec3(fract(s * 3.3), fract(s * 7.7), fract(s * 1.9)), 0.6) * 0.8;
          return t;
        }
        ${SHOP_GLSL}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${INTERIOR}`);
  };
  m.customProgramCacheKey = () => 'interior-glass-v5';
  return m;
}

/** createGlassMaterial for WebGPURenderer: the same interior mapping (INTERIOR above) in TSL. */
function glassNodeMaterial() {
  const T = WEBGPU.TSL;
  const { attribute, uniform, positionWorld, cameraPosition, materialRoughness, vec2, vec3, float, select, step, fract, floor, sin, min, mix, clamp, smoothstep, length, fwidth } = T;
  const m = new WEBGPU.MeshPhysicalNodeMaterial({ color: '#ffffff', roughness: 0.05, metalness: 0, ior: 1.5, specularIntensity: 0.8 });
  const uNight = uniform(0);
  m.userData.setNight = (k) => (uNight.value = k);

  const wuv = attribute('wuv', 'vec2'), wsize = attribute('wsize', 'vec2'), wdata = attribute('wdata', 'vec4');
  const wtan = attribute('wtan', 'vec3'), wnorm = attribute('wnorm', 'vec3'), wframe = attribute('wframe', 'vec3');
  const seed = wdata.x, kind = wdata.y, depthM = wdata.z, flags = wdata.w;
  const pattern = floor(flags.div(100).add(0.01));
  const rest = flags.sub(pattern.mul(100));
  const noBars = step(9.5, rest);
  const room = rest.sub(noBars.mul(10)); // 0 home, 1 office, 2 shop
  const isHome = step(room, 0.5), isOffice = step(0.5, room).mul(step(room, 1.5)), isShopRoom = step(1.5, room);
  const hash = (k) => fract(seed.mul(k));
  const notWindow = kind.greaterThan(0.5);
  const opaque = kind.greaterThan(2.5); // doors

  // Ray through a box room behind the glass: x across, y up, z into the room (all 0..1).
  const W = positionWorld;
  const V = W.sub(cameraPosition).normalize();
  // (wtan.y and wnorm.y carry a shop's room extent: the directions are their xz.)
  const tanXZ = vec3(wtan.x, 0, wtan.z).normalize(), nrmXZ = vec3(wnorm.x, 0, wnorm.z).normalize();
  const dRaw = vec3(V.dot(tanXZ).div(wsize.x), V.y.div(wsize.y), V.dot(nrmXZ).negate().div(depthM));
  const d = dRaw.sign().mul(dRaw.abs().max(vec3(1e-5)));
  const o = vec3(wuv, 0);
  const tp = step(vec3(0), d).sub(o).div(d);
  const hit = o.add(d.mul(min(min(tp.x, tp.y), tp.z)));

  // Lit or dark: offices by whole floors (late workers), homes and shops one by one.
  const fl = floor(W.y.div(3.3));
  // A ~37 m cell's own random value (a mix of the cell numbers had repeated: cells 5 across and 2 along
  // got nearly the same one, so whole buildings showed the same lit floors in rows across the city).
  const bl = fract(sin(floor(W.xz.div(37)).dot(vec2(127.1, 311.7))).mul(43758.5453)).mul(97);
  const floorLit = step(fract(sin(fl.mul(12.9898).add(bl.mul(78.233))).mul(43758.5453)), 0.5);
  const litOne = step(hash(91.7), select(notWindow, 0.85, 0.42));
  const litOffice = mix(step(hash(91.7), 0.1), step(hash(91.7), 0.88), floorLit);
  const lit = mix(litOne, litOffice, isOffice);

  // Room color per window (shops get a tint of their own).
  const k = hash(5.17);
  const tint0 = select(k.lessThan(0.25), vec3(0.86, 0.8, 0.7), select(k.lessThan(0.5), vec3(0.7, 0.76, 0.8), select(k.lessThan(0.75), vec3(0.82, 0.72, 0.62), vec3(0.62, 0.68, 0.6))));
  const tint = select(notWindow.and(kind.lessThan(1.5)), mix(tint0, vec3(hash(3.3), hash(7.7), hash(1.9)), 0.6).mul(0.8), tint0);

  // Back wall (furniture below, a picture in homes, shelves in shops), floor / ceiling (office light
  // panels, a home's lamp glow), side walls.
  const picture = float(0.35).mul(step(0.55, hit.y)).mul(step(hit.x.sub(0.5).abs(), 0.18)).mul(step(hit.y, 0.85)).mul(step(0.5, hash(7.3))).mul(isHome);
  const shelves = isShopRoom.mul(step(0.15, fract(hit.y.mul(4)))).mul(0.6);
  const backWall = mix(mix(tint.mul(0.9).mul(mix(0.5, 1.0, step(0.32, hit.y))), vec3(0.92, 0.9, 0.85), picture), vec3(0.55, 0.5, 0.42).mul(tint), shelves);
  const px = fract(hit.x.mul(2)), pz = fract(hit.z.mul(3));
  const panel = step(0.3, px).mul(step(px, 0.7)).mul(step(0.35, pz)).mul(step(pz, 0.65));
  const glow = smoothstep(0.35, 0.0, length(hit.xz.sub(vec2(0.5, 0.5))));
  const ceiling = vec3(0.82, 0.81, 0.78).add(vec3(2.2, 2.25, 2.3).mul(panel.mul(isOffice).mul(lit).mul(uNight))).add(vec3(1.6, 1.2, 0.8).mul(glow.mul(isHome).mul(lit).mul(uNight)));
  const floorC = mix(vec3(0.24, 0.16, 0.1), mix(tint.mul(0.4), vec3(0.32, 0.34, 0.38), step(0.5, room)), 0.5);
  const floorCeiling = select(d.y.greaterThan(0), ceiling, floorC);
  const surface = select(tp.z.lessThanEqual(tp.x).and(tp.z.lessThanEqual(tp.y)), backWall, select(tp.y.lessThanEqual(tp.x), floorCeiling, tint.mul(0.7)));
  const colNear = surface.mul(hit.z.mul(0.4).oneMinus());

  // Pixel footprint on the pane (meters per pixel), for filtering what is drawn on it.
  const mm = wuv.mul(wsize);
  const mpx = fwidth(mm.x).max(1e-5), mpy = fwidth(mm.y).max(1e-5);
  const wx = mpx.mul(0.75).max(1e-4), wy = mpy.mul(0.75).max(1e-4);
  const under = (v, e, w) => float(1).sub(smoothstep(e.sub ? e.sub(w) : float(e).sub(w), e.add ? e.add(w) : float(e).add(w), v)); // v < e
  // A far window is a few pixels: its room (ceiling panels, shelves, the corners between back wall,
  // sides, ceiling and floor, all moving with the view) aliased, and temporal AA with its sharpening
  // made lit windows shimmer on a still screen. Below ~20 px across, the room fades to its average
  // as seen from this direction (how much back wall, side wall and ceiling or floor the pane shows).
  const detail = smoothstep(7, 20, min(wsize.x.div(mpx), wsize.y.div(mpy)));
  const ax = d.x.div(d.z).abs(), ay = d.y.div(d.z).abs();
  const fBack = clamp(ax.oneMinus(), 0, 1).mul(clamp(ay.oneMinus(), 0, 1));
  const fSide = fBack.oneMinus().mul(ax.div(ax.add(ay).max(1e-4)));
  const fFlat = fBack.oneMinus().sub(fSide);
  const backAvg = mix(tint.mul(0.756), vec3(0.55, 0.5, 0.42).mul(tint), isShopRoom.mul(0.51)); // (the lower third darker; shelves)
  const ceilAvg = vec3(0.82, 0.81, 0.78).add(vec3(2.2, 2.25, 2.3).mul(isOffice.mul(lit).mul(uNight).mul(0.12))).add(vec3(1.6, 1.2, 0.8).mul(isHome.mul(lit).mul(uNight).mul(0.115)));
  const colAvg = backAvg.mul(fBack.mul(0.6)).add(tint.mul(0.7).mul(fSide.mul(0.8))).add(select(d.y.greaterThan(0), ceilAvg, floorC).mul(fFlat.mul(0.8)));
  const col = mix(colAvg, colNear, detail);

  const level = mix(select(notWindow, 0.14, mix(float(0.05), float(0.014), noBars)), mix(0.025, select(notWindow, 1.05, mix(1.05, 1.25, step(0.5, room))), lit), uNight);
  const lamp = mix(vec3(1), mix(vec3(1, 0.78, 0.52), vec3(0.95, 0.97, 1), isOffice), uNight);
  // Transmitted share (Schlick, F0 of the coated curtain-wall glass or of clear glass).
  const cosV = V.dot(nrmXZ).abs().clamp(0, 1);
  const f0 = mix(float(0.04), float(0.12), noBars);
  const fres = f0.add(f0.oneMinus().mul(cosV.oneMinus().pow(5)));
  // (tinted curtain glass darkens the room by day; lit offices still read at night)
  const through = mix(vec3(1), wframe.mul(4).clamp(0.15, 1), noBars.mul(0.7).mul(uNight.mul(0.6).oneMinus())).mul(fres.oneMinus());
  const roomC = select(d.z.lessThanEqual(0), vec3(0), col.mul(lamp).mul(level));
  // Homes: curtains at the sides, blinds part way down (edges filtered, folds and slats fade out
  // once finer than a pixel or two).
  const ux = fwidth(wuv.x).mul(0.75).max(1e-5), uy = fwidth(wuv.y).mul(0.75).max(1e-5);
  const curtain = clamp(isHome.mul(step(0.35, hash(4.3))).mul(under(wuv.x, 0.16, ux).add(float(1).sub(under(wuv.x, 0.84, ux)))), 0, 1);
  const folds = float(1).sub(smoothstep(0.5, 1.5, ux.mul(120))); // 90 rad per pane width: a fold every ~0.07
  const cloth = mix(vec3(0.7, 0.62, 0.5), vec3(0.5, 0.18, 0.15), step(0.7, hash(2.9))).mul(mix(0.3, mix(0.05, 1.1, lit), uNight)).mul(sin(wuv.x.mul(90)).mul(folds.mul(0.15)).add(0.85));
  const withCurtain = mix(roomC, cloth, curtain);
  // Blinds: how many windows have them, how far down and their color go by building (a ~37 m cell:
  // offices drop theirs to about the same height), one window at a time within that.
  const cellH = fract(sin(bl.mul(3.17).add(fl.mul(0.013)).add(91.3)).mul(43758.5453));
  const cellB = fract(sin(bl.mul(7.31).add(17.9)).mul(43758.5453));
  const share = mix(0.12, 0.8, cellB);
  const drop = mix(hash(13.1).mul(0.75), fract(cellB.mul(7.3)).mul(0.55).add(hash(13.1).mul(0.12)), isOffice.mul(0.75));
  const blind = select(kind.lessThan(0.5), drop.mul(step(hash(7.9), share)), float(0));
  const blindC = select(cellH.lessThan(0.45), vec3(0.6, 0.58, 0.53), select(cellH.lessThan(0.8), vec3(0.38, 0.39, 0.4), vec3(0.15, 0.15, 0.16)));
  const slatK = float(1).sub(smoothstep(0.25, 0.6, mpy.mul(18))); // 18 slats a meter
  const slats = mix(float(0.9), step(0.5, fract(wuv.y.mul(wsize.y).mul(18))).mul(0.2).add(0.8), slatK);
  const blindK = smoothstep(blind.oneMinus().sub(uy), blind.oneMinus().add(uy), wuv.y).mul(step(1e-3, blind));
  const behind = mix(withCurtain, blindC.mul(slats).mul(mix(0.22, mix(0.04, 1.3, lit), uNight)), blindK);
  // Opaque doors.
  const rollK = float(1).sub(smoothstep(0.25, 0.6, mpy.mul(4)));
  const rollup = vec3(0.45, 0.47, 0.5).mul(mix(float(0.875), step(0.5, fract(wuv.y.mul(wsize.y).mul(4))).mul(0.25).add(0.75), rollK)).mul(0.25);
  const interior = select(opaque, select(kind.greaterThan(3.5), rollup, vec3(0.2, 0.12, 0.07).mul(0.35)), behind);

  // Frame and sash bars painted on the glass, far away only (near the camera they are geometry).
  const far = smoothstep(55, 80, length(W.sub(cameraPosition))); // (city.js DETAIL_RANGE: geometry bars nearer)
  // Bars with filtered edges (fwidth: about a pixel wide, wx / wy above), so far windows do not
  // shimmer or turn blocky.
  const fw = select(notWindow, 0.08, 0.07);
  const frame = under(mm.x, fw, wx).add(under(wsize.x.sub(mm.x), fw, wx)).add(under(mm.y, fw, wy)).add(under(wsize.y.sub(mm.y), fw, wy));
  const p1 = step(0.5, pattern).mul(step(pattern, 1.5)), p2 = step(1.5, pattern).mul(step(pattern, 2.5)), p34 = step(2.5, pattern).mul(step(pattern, 4.5)), p6 = step(5.5, pattern);
  const across = (c, w) => under(wuv.x.sub(c).abs().mul(wsize.x), w, wx);
  const gridX = fract(mm.x.div(0.55)).sub(0.5).abs().mul(0.55), gridY = fract(mm.y.div(0.5)).sub(0.5).abs().mul(0.5);
  const windowBars = under(wuv.y.sub(0.55).abs().mul(wsize.y), 0.03, wy).mul(p1)
    .add(across(0.5, 0.03).mul(p1.mul(step(1.35, wsize.x)).add(p34)))
    .add(across(0.24, 0.05).add(across(0.76, 0.05)).mul(p2))
    .add(smoothstep(float(0.255).sub(wx), float(0.255).add(wx), gridX).add(smoothstep(float(0.23).sub(wy), float(0.23).add(wy), gridY)).mul(p6));
  const shopBars = smoothstep(float(0.825).sub(wx), float(0.825).add(wx), fract(mm.x.div(1.7)).sub(0.5).abs().mul(1.7));
  const bars = select(opaque, float(0), clamp(frame.add(select(kind.lessThan(0.5), windowBars, select(kind.lessThan(2.5), shopBars, float(0)))), 0, 1).mul(far).mul(noBars.oneMinus()));

  const glassTint = select(noBars.greaterThan(0.5), wframe.mul(0.25), vec3(0.012, 0.014, 0.016));
  const glassRough = materialRoughness.add(hash(3.7).mul(0.05)).add(noBars.mul(0.015));
  // Shops (storefront.js): the shop's room, its lettering, neon and decals, the roller shutter.
  const isShop = isShopRoom.greaterThan(0.5).and(notWindow).and(kind.lessThan(2.5));
  const shop = shopInteriorTSL(T, { W, V, uv: wuv, size: wsize, seed, depth: depthM, code: pattern, x0: wtan.y, x1: wnorm.y, tan: tanXZ, nrm: nrmXZ, glassTint: vec3(0.012, 0.014, 0.016), rough: glassRough });
  m.colorNode = mix(select(opaque, vec3(0), select(isShop, shop.color, glassTint)), wframe, bars);
  m.emissiveNode = select(isShop, shop.emissive, interior.mul(through)).mul(bars.oneMinus());
  m.roughnessNode = mix(select(opaque, float(0.7), select(isShop, shop.rough, glassRough)), 0.55, bars);
  m.metalnessNode = select(isShop, shop.metal, float(0)).mul(bars.oneMinus());
  m.specularIntensityNode = mix(float(0.8), float(1), noBars);
  m.specularColorNode = mix(vec3(1), mix(vec3(1), wframe.mul(4).clamp(0.3, 1), 0.35).mul(3), noBars);
  return m;
}

/** Vertex-colored material whose colors also glow at night (sign bands). */
export function createSignMaterial() {
  if (GPU.on) {
    const { uniform, vertexColor } = WEBGPU.TSL;
    const m = new WEBGPU.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.6 });
    const uNight = uniform(0);
    m.userData.setNight = (k) => (uNight.value = k);
    m.emissiveNode = vertexColor().rgb.mul(uNight).mul(1.4);
    return m;
  }
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 });
  const uniforms = { uNight: { value: 0 } };
  m.userData.setNight = (k) => (uniforms.uNight.value = k);
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uniforms.uNight;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vColor.rgb * uNight * 1.4;');
  };
  m.customProgramCacheKey = () => 'sign-glow-v1';
  return m;
}

/**
 * The far impostor: walls in their tone with the windows drawn by the shader (glass reflects like
 * glass: low roughness, the env map and SSR do the rest), lit windows at night.
 */
export function createImpostorMaterial() {
  if (GPU.on) {
    const T = WEBGPU.TSL;
    const { attribute, uniform, uv, vec3, float, select, step, fract, floor, sin, mix, abs, clamp, smoothstep, fwidth, max } = T;
    const m = new WEBGPU.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
    const uNight = uniform(0);
    m.userData.setNight = (k) => (uNight.value = k);
    const ia = attribute('ia', 'vec4'), ib = attribute('ib', 'vec4');
    const p = uv();
    const spacing = ia.x, ww = ia.y, wh = ia.z, gh = ia.w;
    const type = floor(ib.w), seed = fract(ib.w);
    const curtain = step(0.5, type).mul(step(type, 1.5));
    const blank = step(1.5, type);
    const vv = p.y.sub(gh);
    const fl = floor(vv.div(FLOOR_H));
    const yy = vv.sub(fl.mul(FLOOR_H));
    const cell = floor(p.x.div(spacing));
    const xx = p.x.sub(cell.mul(spacing)).sub(spacing.mul(0.5)).abs();
    const wb = select(curtain.greaterThan(0.5), float(0.12), float(FLOOR_H).sub(wh).mul(0.58));
    // Window edges filtered over about a pixel; once a window is only a few pixels, its average.
    const wx = max(fwidth(p.x).mul(0.6), 1e-3), wy = max(fwidth(p.y).mul(0.6), 1e-3);
    const over = (e, w, v) => smoothstep(e.sub(w), e.add(w), v);
    const inX = float(1).sub(over(ww.mul(0.5), wx, xx));
    const inY = over(wb, wy, yy).mul(float(1).sub(over(wb.add(wh), wy, yy)));
    const inWin = inX.mul(inY).mul(step(0, vv));
    const shop = step(vv, 0).mul(over(float(0.45), wy, p.y)).mul(float(1).sub(over(float(3.3), wy, p.y))).mul(float(1).sub(over(spacing.mul(0.5).sub(0.3), wx, xx))).mul(step(0.5, gh));
    const avg = ww.div(spacing).mul(wh.div(FLOOR_H));
    const small = smoothstep(0.2, 0.7, max(wx.mul(2).div(spacing), wy.mul(2).div(FLOOR_H)));
    const sharp = clamp(inWin.add(shop), 0, 1);
    const win = mix(sharp, avg, small).mul(blank.oneMinus());
    const h = fract(sin(cell.mul(12.9898).add(fl.mul(78.233)).add(seed.mul(311.7))).mul(43758.5453));
    const lit = mix(step(h, 0.45), 0.45, small);
    // Walls: grime at the foot, a line at each floor (masonry), long faint streaks; glass a little
    // different window to window (blinds, reflections).
    const foot = smoothstep(0, 4.5, p.y).mul(0.24).add(0.76);
    const floorLine = mix(float(1), smoothstep(0, 0.25, yy).mul(0.1).add(0.9), blank.oneMinus().mul(curtain.oneMinus()).mul(step(0, vv)));
    const streaks = sin(p.x.mul(1.37).add(seed.mul(40))).mul(sin(p.y.mul(0.11).add(seed.mul(13)))).mul(0.06).add(0.97);
    const wall = vec3(ib.x, ib.y, ib.z).mul(foot.mul(floorLine).mul(streaks));
    const gv = mix(fract(h.mul(7.13)).mul(0.9).add(0.6), float(1), small);
    const glass = select(curtain.greaterThan(0.5), vec3(ib.x, ib.y, ib.z).mul(0.5).mul(gv.mul(0.4).add(0.6)), vec3(0.03, 0.035, 0.04).mul(gv));
    m.colorNode = mix(wall, glass, win);
    m.roughnessNode = mix(float(0.9), fract(h.mul(3.1)).mul(0.12).add(0.08), win);
    m.emissiveNode = vec3(1.0, 0.82, 0.58).mul(win.mul(lit).mul(uNight).mul(0.9)).add(vec3(0.5, 0.45, 0.4).mul(win.mul(0.04)));
    return m;
  }
  const m = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0 });
  const uniforms = { uNight: { value: 0 } };
  m.userData.setNight = (k) => (uniforms.uNight.value = k);
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uniforms.uNight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 ia;\nattribute vec4 ib;\nvarying vec4 vIa;\nvarying vec4 vIb;\nvarying vec2 vImp;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvIa = ia; vIb = ib; vImp = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying vec4 vIa;\nvarying vec4 vIb;\nvarying vec2 vImp;')
      .replace('#include <map_fragment>', `#include <map_fragment>
        float iType = floor(vIb.w), iSeed = fract(vIb.w);
        float iCurtain = step(0.5, iType) * step(iType, 1.5), iBlank = step(1.5, iType);
        float vv = vImp.y - vIa.w;
        float fl = floor(vv / ${FLOOR_H.toFixed(2)});
        float yy = vv - fl * ${FLOOR_H.toFixed(2)};
        float cell = floor(vImp.x / vIa.x);
        float xx = abs(vImp.x - cell * vIa.x - vIa.x * 0.5);
        float wb = iCurtain > 0.5 ? 0.12 : (${FLOOR_H.toFixed(2)} - vIa.z) * 0.58;
        vec2 iw = max(fwidth(vImp) * 0.6, vec2(1e-3));
        float inWin = (1.0 - smoothstep(vIa.y * 0.5 - iw.x, vIa.y * 0.5 + iw.x, xx)) * smoothstep(wb - iw.y, wb + iw.y, yy) * (1.0 - smoothstep(wb + vIa.z - iw.y, wb + vIa.z + iw.y, yy)) * step(0.0, vv);
        float shop = step(vv, 0.0) * smoothstep(0.45 - iw.y, 0.45 + iw.y, vImp.y) * (1.0 - smoothstep(3.3 - iw.y, 3.3 + iw.y, vImp.y)) * (1.0 - smoothstep(vIa.x * 0.5 - 0.3 - iw.x, vIa.x * 0.5 - 0.3 + iw.x, xx)) * step(0.5, vIa.w);
        float iSmall = smoothstep(0.2, 0.7, max(iw.x * 2.0 / vIa.x, iw.y * 2.0 / ${FLOOR_H.toFixed(2)}));
        float iWin = mix(clamp(inWin + shop, 0.0, 1.0), vIa.y / vIa.x * vIa.z / ${FLOOR_H.toFixed(2)}, iSmall) * (1.0 - iBlank);
        float iLit = mix(step(fract(sin(cell * 12.9898 + fl * 78.233 + iSeed * 311.7) * 43758.5453), 0.45), 0.45, iSmall);
        float iH = fract(sin(cell * 12.9898 + fl * 78.233 + iSeed * 311.7) * 43758.5453);
        float iGv = mix(fract(iH * 7.13) * 0.9 + 0.6, 1.0, iSmall);
        vec3 iGlass = iCurtain > 0.5 ? vIb.rgb * 0.5 * (iGv * 0.4 + 0.6) : vec3(0.03, 0.035, 0.04) * iGv;
        float iFoot = smoothstep(0.0, 4.5, vImp.y) * 0.24 + 0.76;
        float iLine = (iCurtain < 0.5 && iBlank < 0.5 && vv >= 0.0) ? smoothstep(0.0, 0.25, yy) * 0.1 + 0.9 : 1.0;
        float iStreak = sin(vImp.x * 1.37 + iSeed * 40.0) * sin(vImp.y * 0.11 + iSeed * 13.0) * 0.06 + 0.97;
        diffuseColor.rgb = mix(vIb.rgb * iFoot * iLine * iStreak, iGlass, iWin);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(0.9, 0.12, iWin);')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.82, 0.58) * iWin * iLit * uNight * 0.9 + vec3(0.5, 0.45, 0.4) * iWin * 0.04;');
  };
  m.customProgramCacheKey = () => 'facade-impostor-v2';
  return m;
}

export { CURB_H };
