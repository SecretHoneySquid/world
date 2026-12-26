// Which body vertices a MakeHuman garment covers (character.js hides the body's faces there, so
// skin cannot show through the cloth when the two bend a little differently, as in deep squats).
//
// MakeHuman assets list the body vertices they cover (delete_verts), but some community ones list
// none (the tube top), and alpha-tested garments (cut-out outlines, like the jeans shorts) were not
// allowed to hide anything, so their list went unused. Measured on the base body once per garment
// (shared data):
//  - alpha-tested garments: the asset's list, where the cloth over a listed vertex is opaque (its
//    alpha map sampled across the nearest triangles);
//  - every garment: a body vertex is covered when the garment's surface runs just outside it
//    (within MAX_GAP, on its normal's side), that cloth is opaque, and it is at least MARGIN from
//    any hem or opening; the result is worn ERODE rings in from its edge (folded or jagged hems
//    have no open boundary where they look like an edge), so skin stays at the edges and no gap
//    shows there.
// A face goes only when all three of its corners are covered (character.js). Vertex for vertex the
// body keeps its anatomy when reshaped, and the clothes are refitted to it, so the mask holds for
// every shape. ?skincover=0: only the assets' own lists as before (for comparisons).

import * as THREE from 'three';

const MAX_GAP = 0.035; // metres from the skin to the cloth
const MARGIN = 0.02; // metres of skin kept inside each hem / opening
const ERODE = 2; // rings of body vertices kept inside the edge of what is covered
const CELL = 0.03;
const ON = !/[?&]skincover=0(&|$)/.test(globalThis.location?.search ?? '');
/** Garment slots that cover the body (not hats, glasses, masks or accessories). */
const SLOTS = new Set(['top', 'bottom', 'full', 'socks', 'gloves', 'shoes']);

/**
 * The body vertices garment `geo` (positions on the base body) covers, as a Uint8Array over the
 * body's vertices, or null. data: the character data (basePos, triangles, weld, hidden); hide:
 * the asset's own list (used here only for alpha-tested garments, where the cloth over a listed
 * vertex is opaque; character.js takes it as it is for opaque ones).
 */
export function clothCover(data, geo, material, slot, hide = null) {
  if (!ON || !SLOTS.has(slot) || !geo.index || !data.triangles) return null;
  const cp = geo.attributes.position.array, ci = geo.index.array, uv = geo.attributes.uv?.array ?? null;
  const nC = cp.length / 3;
  // weld the cloth's vertices (UV seams split them) to find its real hems and openings
  const key = (i) => `${Math.round(cp[3 * i] * 2e4)},${Math.round(cp[3 * i + 1] * 2e4)},${Math.round(cp[3 * i + 2] * 2e4)}`;
  const weld = new Int32Array(nC), seen = new Map();
  for (let i = 0; i < nC; i++) {
    const k = key(i);
    if (!seen.has(k)) seen.set(k, i);
    weld[i] = seen.get(k);
  }
  const edges = new Map();
  for (let t = 0; t < ci.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = weld[ci[t + e]], b = weld[ci[t + ((e + 1) % 3)]];
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      edges.set(k, (edges.get(k) ?? 0) + 1);
    }
  }
  const rim = new Set();
  for (const [k, n] of edges) if (n === 1) for (const v of k.split('_')) rim.add(+v);
  const rimList = [...rim];
  // distance of every (welded) cloth vertex to the nearest hem
  const hem = new Float32Array(nC).fill(Infinity);
  for (let i = 0; i < nC; i++) {
    if (weld[i] !== i) continue;
    let best = Infinity;
    for (const r of rimList) {
      const d = (cp[3 * i] - cp[3 * r]) ** 2 + (cp[3 * i + 1] - cp[3 * r + 1]) ** 2 + (cp[3 * i + 2] - cp[3 * r + 2]) ** 2;
      if (d < best) best = d;
    }
    hem[i] = Math.sqrt(best);
  }
  for (let i = 0; i < nC; i++) hem[i] = hem[weld[i]];
  // opaque triangles (alpha-tested garments: their alpha map sampled across each triangle)
  const alpha = alphaReader(material);
  const tris = [];
  for (let t = 0; t < ci.length; t += 3) {
    if (alpha && uv && !opaqueTri(alpha, uv, ci[t], ci[t + 1], ci[t + 2])) continue;
    tris.push(t);
  }
  if (!tris.length) return null;
  // a grid of the triangles
  const box = new THREE.Box3().setFromBufferAttribute(geo.attributes.position);
  box.expandByScalar(MAX_GAP + CELL);
  const dims = [0, 1, 2].map((k) => Math.max(1, Math.ceil((box.max.getComponent(k) - box.min.getComponent(k)) / CELL)));
  const cellOf = (x, k) => Math.max(0, Math.min(dims[k] - 1, Math.floor((x - box.min.getComponent(k)) / CELL)));
  const grid = new Map();
  for (const t of tris) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let e = 0; e < 3; e++) for (let k = 0; k < 3; k++) { const x = cp[3 * ci[t + e] + k]; lo[k] = Math.min(lo[k], x); hi[k] = Math.max(hi[k], x); }
    for (let x = cellOf(lo[0], 0); x <= cellOf(hi[0], 0); x++) for (let y = cellOf(lo[1], 1); y <= cellOf(hi[1], 1); y++) for (let z = cellOf(lo[2], 2); z <= cellOf(hi[2], 2); z++) {
      const k = (x * dims[1] + y) * dims[2] + z;
      (grid.get(k) ?? grid.set(k, []).get(k)).push(t);
    }
  }
  // the body: normals of the base mesh (welded over UV seams)
  const bp = data.basePos, bt = data.triangles, bw = data.weld, nB = bp.length / 3;
  const nrm = new Float32Array(nB * 3);
  for (let t = 0; t < bt.length; t += 3) {
    const a = bw[bt[t]], b = bw[bt[t + 1]], c = bw[bt[t + 2]];
    const ux = bp[3 * b] - bp[3 * a], uy = bp[3 * b + 1] - bp[3 * a + 1], uz = bp[3 * b + 2] - bp[3 * a + 2];
    const vx = bp[3 * c] - bp[3 * a], vy = bp[3 * c + 1] - bp[3 * a + 1], vz = bp[3 * c + 2] - bp[3 * a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) (nrm[3 * v] += nx), (nrm[3 * v + 1] += ny), (nrm[3 * v + 2] += nz);
  }
  const [h0, h1] = data.hidden ?? [nB, nB];
  const out = new Uint8Array(nB);
  const listed = new Uint8Array(nB);
  if (alpha && hide) for (const v of hide) listed[v] = 1;
  const vetted = new Uint8Array(nB); // listed, and opaque cloth over it
  const P = new THREE.Vector3(), Q = new THREE.Vector3(), A = new THREE.Vector3(), Bv = new THREE.Vector3(), Cv = new THREE.Vector3(), tri = new THREE.Triangle();
  for (let i = 0; i < nB; i++) {
    if (i >= h0 && i < h1) continue;
    P.fromArray(bp, 3 * i);
    if (!box.containsPoint(P) && !listed[i]) continue;
    const gx = cellOf(P.x, 0), gy = cellOf(P.y, 1), gz = cellOf(P.z, 2);
    let best = Infinity, bt0 = -1;
    const near = new THREE.Vector3();
    for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 1; y <= gy + 1; y++) for (let z = gz - 1; z <= gz + 1; z++) {
      if (x < 0 || y < 0 || z < 0 || x >= dims[0] || y >= dims[1] || z >= dims[2]) continue;
      const list = grid.get((x * dims[1] + y) * dims[2] + z);
      if (!list) continue;
      for (const t of list) {
        tri.set(A.fromArray(cp, 3 * ci[t]), Bv.fromArray(cp, 3 * ci[t + 1]), Cv.fromArray(cp, 3 * ci[t + 2]));
        tri.closestPointToPoint(P, Q);
        const d = Q.distanceToSquared(P);
        if (d < best) (best = d), (bt0 = t), near.copy(Q);
      }
    }
    if (bt0 < 0) continue;
    if (listed[i] && best <= 4 * MAX_GAP * MAX_GAP) vetted[i] = 1;
    if (best > MAX_GAP * MAX_GAP) continue;
    // at least MARGIN from the hems (the triangle's corners), and on the outside of the skin
    if (Math.min(hem[ci[bt0]], hem[ci[bt0 + 1]], hem[ci[bt0 + 2]]) < MARGIN) continue;
    const w = bw[i];
    const out_ = (near.x - P.x) * nrm[3 * w] + (near.y - P.y) * nrm[3 * w + 1] + (near.z - P.z) * nrm[3 * w + 2];
    const nl = Math.hypot(nrm[3 * w], nrm[3 * w + 1], nrm[3 * w + 2]) || 1;
    if (out_ / nl < -0.004) continue;
    out[i] = 1;
  }
  // ... and kept ERODE rings of body vertices away from the edge of what is covered (folded or
  // jagged hems have no open boundary where they look like an edge; skin covers them there)
  for (let r = 0; r < ERODE; r++) {
    const keep = out.slice();
    for (let t = 0; t < bt.length; t += 3) {
      const a = bt[t], b = bt[t + 1], c = bt[t + 2];
      if (out[bw[a]] && out[bw[b]] && out[bw[c]]) continue;
      keep[a] = keep[b] = keep[c] = 0;
      keep[bw[a]] = keep[bw[b]] = keep[bw[c]] = 0;
    }
    out.set(keep);
  }
  for (let i = 0; i < nB; i++) if (out[bw[i]] === 0) out[i] = 0;
  for (let i = 0; i < nB; i++) if (vetted[i]) out[i] = 1;
  return out.some((x) => x) ? out : null;
}

/** The alpha of an alpha-tested garment's color map, as a sampler (u, v) -> 0..1, or null. */
function alphaReader(material) {
  const map = material?.map, img = map?.image;
  if (!(material?.alphaTest > 0) || !img?.width || typeof document === 'undefined') return null;
  try {
    const S = 256;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, S, S);
    const d = g.getImageData(0, 0, S, S).data;
    const flip = map.flipY;
    return (u, v) => {
      u -= Math.floor(u);
      v -= Math.floor(v);
      const x = Math.min(S - 1, Math.floor(u * S)), y = Math.min(S - 1, Math.floor((flip ? 1 - v : v) * S));
      return d[(y * S + x) * 4 + 3] / 255;
    };
  } catch {
    return null;
  }
}

/** Opaque all across (alpha sampled at the corners, edge midpoints, centre and between)? */
function opaqueTri(alpha, uv, a, b, c) {
  for (const [wa, wb] of [[1, 0], [0, 1], [0, 0], [0.5, 0.5], [0.5, 0], [0, 0.5], [1 / 3, 1 / 3], [2 / 3, 1 / 6], [1 / 6, 2 / 3], [1 / 6, 1 / 6]]) {
    const wc = 1 - wa - wb;
    const u = wa * uv[2 * a] + wb * uv[2 * b] + wc * uv[2 * c], v = wa * uv[2 * a + 1] + wb * uv[2 * b + 1] + wc * uv[2 * c + 1];
    if (alpha(u, v) < 0.5) return false;
  }
  return true;
}
