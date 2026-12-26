// Fracture, off the main thread (destruction.js fracture()). A classic worker with no imports.
//
// In:  { id, surfaces: [{ position (triangle list), normal?, attrs?: { name: { array, size } }, group }], cells, seed,
//        impact?: [x,y,z], bias?: 0..1, stretch?: [sx,sy,sz] }
// Out: { id, chunks: [{ center, volume, size, min, max, groups: [{ surface, group, position, normal, attrs }],
//        cap: { position, normal, uv } | null, neighbors: [index], hull }] } or { id, error }
//
// Voronoi cells: `cells` sites (a share `bias` of them crowded around the impact, the rest anywhere
// in the bounds), seeded, so every machine cuts the same way. Distances are measured with the axes
// scaled by `stretch` (an axis scaled down makes cells long along it: splinters). Every triangle goes
// to the cell its corners are nearest to; a triangle that spans cells is clipped against each cell's
// planes (Sutherland-Hodgman, corners and attributes interpolated). The cut leaves segments on the
// cell faces. A face's cap is the convex hull (in its plane) of those cut points and of the corners of
// the Voronoi face that lie inside the object (an inside test by ray parity along x on a coarse grid of
// columns; an odd column, as open shells give, counts as solid between its first and last crossing),
// so hollow shells (most library models) still get solid cut faces and inner cells get closed too.

/* eslint-env worker */

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

self.onmessage = (e) => {
  const { id } = e.data;
  try {
    const chunks = cut(e.data);
    const transfer = [];
    for (const c of chunks) {
      for (const g of c.groups) {
        for (const k of ['position', 'normal']) transfer.push(g[k].buffer);
        for (const arr of Object.values(g.attrs ?? {})) if (!transfer.includes(arr.buffer)) transfer.push(arr.buffer);
      }
      if (c.cap) for (const k of ['position', 'normal', 'uv']) transfer.push(c.cap[k].buffer);
      transfer.push(c.hull.buffer);
    }
    self.postMessage({ id, chunks }, transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message ?? err) });
  }
};

function cut({ surfaces, cells = 12, seed = 1, impact = null, bias = 0.5, stretch = null }) {
  const S = Array.isArray(stretch) && stretch.length === 3 ? stretch.map((v) => (v > 0.05 ? v : 0.05)) : [1, 1, 1];
  // Bounds (metric space: every coordinate times S).
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const s of surfaces) {
    const P = s.position;
    for (let i = 0; i < P.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = P[i + k] * S[k];
        if (v < lo[k]) lo[k] = v;
        if (v > hi[k]) hi[k] = v;
      }
    }
  }
  if (!(lo[0] < Infinity)) return [];
  const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const diag = Math.hypot(size[0], size[1], size[2]) || 1;
  const eps = diag * 1e-6;

  // Sites.
  const N = Math.max(2, Math.min(32, Math.round(cells)));
  const R = mulberry32(seed);
  const near = impact ? Math.round(N * Math.min(1, Math.max(0, bias))) : 0;
  const I = impact ? [impact[0] * S[0], impact[1] * S[1], impact[2] * S[2]] : null;
  const sites = [];
  for (let i = 0; i < N; i++) {
    let p;
    if (i < near) {
      // Around the impact: most close, a few farther out (smaller pieces where it was hit).
      const r = diag * (0.03 + 0.32 * R() ** 1.6);
      const u = R() * 2 - 1, a = R() * Math.PI * 2, q = Math.sqrt(1 - u * u);
      p = [I[0] + Math.cos(a) * q * r, I[1] + u * r, I[2] + Math.sin(a) * q * r];
      for (let k = 0; k < 3; k++) p[k] = Math.min(hi[k], Math.max(lo[k], p[k]));
    } else p = [lo[0] + R() * size[0], lo[1] + R() * size[1], lo[2] + R() * size[2]];
    // Two sites on top of each other give no plane between them.
    if (sites.some((s) => Math.abs(s[0] - p[0]) + Math.abs(s[1] - p[1]) + Math.abs(s[2] - p[2]) < diag * 1e-4)) p = p.map((v, k) => v + (R() - 0.5) * size[k] * 0.02 + diag * 1e-3);
    sites.push(p);
  }
  // Bisector planes: cell c is where n.x <= d for every j (n = s_j - s_c, d = n . midpoint).
  const PN = new Float64Array(N * N * 3), PD = new Float64Array(N * N);
  for (let c = 0; c < N; c++) {
    for (let j = 0; j < N; j++) {
      if (j === c) continue;
      const a = sites[c], b = sites[j], o = (c * N + j) * 3;
      PN[o] = b[0] - a[0]; PN[o + 1] = b[1] - a[1]; PN[o + 2] = b[2] - a[2];
      PD[c * N + j] = PN[o] * (a[0] + b[0]) / 2 + PN[o + 1] * (a[1] + b[1]) / 2 + PN[o + 2] * (a[2] + b[2]) / 2;
    }
  }
  const nearestSite = (x, y, z) => {
    let best = 0, bd = Infinity;
    for (let c = 0; c < N; c++) {
      const s = sites[c];
      const d = (x - s[0]) ** 2 + (y - s[1]) ** 2 + (z - s[2]) ** 2;
      if (d < bd) (bd = d), (best = c);
    }
    return best;
  };

  // Output, per cell: triangles per surface (each keeps its own attributes), cut segments per face.
  // Surface attributes besides position and normal (uv, uv1, tangent, color...) are interpolated as
  // they are: s.attrs = { name: { array, size } } (older callers: s.uv, s.color).
  const specs = surfaces.map((s) => {
    const attrs = s.attrs ? Object.entries(s.attrs).map(([name, a]) => ({ name, array: a.array, size: a.size })) : [];
    if (!s.attrs && s.uv) attrs.push({ name: 'uv', array: s.uv, size: 2 });
    if (!s.attrs && s.color) attrs.push({ name: 'color', array: s.color, size: 3 });
    return { attrs, width: attrs.reduce((n, a) => n + a.size, 0) };
  });
  // Solids: the surfaces of one mesh (s.solid) are closed together; each mesh gets caps of its own, so
  // a cut through two parts (a chair's leg and seat, a room's two walls) never bridges the gap between.
  const solidIds = [...new Set(surfaces.map((s) => s.solid ?? 0))];
  const solids = solidIds.length <= 48 ? solidIds : [0];
  const solidOf = surfaces.map((s) => (solids.length === 1 ? 0 : solids.indexOf(s.solid ?? 0)));
  const out = Array.from({ length: N }, () => ({ groups: new Map(), segs: new Map() }));
  const bucket = (c, si) => {
    let b = out[c].groups.get(si);
    if (!b) out[c].groups.set(si, (b = { p: [], n: [], a: [] }));
    return b;
  };
  const pushVert = (b, v) => {
    b.p.push(v.p[0] / S[0], v.p[1] / S[1], v.p[2] / S[2]);
    const l = Math.hypot(v.n[0], v.n[1], v.n[2]) || 1;
    b.n.push(v.n[0] / l, v.n[1] / l, v.n[2] / l);
    for (let k = 0; k < v.a.length; k++) b.a.push(v.a[k]);
  };
  const lerpV = (a, b, t, mask) => {
    const av = new Array(a.a.length);
    for (let k = 0; k < av.length; k++) av[k] = a.a[k] + (b.a[k] - a.a[k]) * t;
    return {
      p: [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t, a.p[2] + (b.p[2] - a.p[2]) * t],
      n: [a.n[0] + (b.n[0] - a.n[0]) * t, a.n[1] + (b.n[1] - a.n[1]) * t, a.n[2] + (b.n[2] - a.n[2]) * t],
      a: av,
      m: mask,
    };
  };

  /** The part of a convex polygon inside cell c (empty array: none). Vertices carry plane masks. */
  const clip = (c, poly) => {
    for (let j = 0; j < N && poly.length >= 3; j++) {
      if (j === c) continue;
      const o = (c * N + j) * 3, nx = PN[o], ny = PN[o + 1], nz = PN[o + 2], d = PD[c * N + j];
      const tol = eps * Math.hypot(nx, ny, nz);
      let inside = 0;
      const f = poly.map((v) => {
        const x = v.p[0] * nx + v.p[1] * ny + v.p[2] * nz - d;
        if (x <= tol) inside++;
        return x;
      });
      if (inside === poly.length) continue;
      if (inside === 0) return [];
      const next = [];
      const bit = 1 << j;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length], fa = f[i], fb = f[(i + 1) % poly.length];
        const ain = fa <= tol, bin = fb <= tol;
        if (ain) next.push(Math.abs(fa) <= tol ? { ...a, m: a.m | bit } : a);
        if (ain !== bin && Math.abs(fa - fb) > 1e-12) {
          const t = fa / (fa - fb);
          if (t > 1e-9 && t < 1 - 1e-9) next.push(lerpV(a, b, t, (a.m & b.m) | bit));
        }
      }
      poly = next;
    }
    return poly.length >= 3 ? poly : [];
  };

  surfaces.forEach((s, si) => {
    const P = s.position, Nn = s.normal, A = specs[si].attrs;
    const tris = Math.floor(P.length / 9);
    const attrsOf = (i) => {
      const out2 = [];
      for (const at of A) for (let k = 0; k < at.size; k++) out2.push(at.array[i * at.size + k]);
      return out2;
    };
    const vert = (i) => ({
      p: [P[i * 3] * S[0], P[i * 3 + 1] * S[1], P[i * 3 + 2] * S[2]],
      n: Nn ? [Nn[i * 3], Nn[i * 3 + 1], Nn[i * 3 + 2]] : [0, 1, 0],
      a: attrsOf(i),
      m: 0,
    });
    // Flat normals where none were given.
    let flat = null;
    for (let t = 0; t < tris; t++) {
      const i0 = t * 3, i1 = i0 + 1, i2 = i0 + 2;
      const x0 = P[i0 * 3] * S[0], y0 = P[i0 * 3 + 1] * S[1], z0 = P[i0 * 3 + 2] * S[2];
      const x1 = P[i1 * 3] * S[0], y1 = P[i1 * 3 + 1] * S[1], z1 = P[i1 * 3 + 2] * S[2];
      const x2 = P[i2 * 3] * S[0], y2 = P[i2 * 3 + 1] * S[1], z2 = P[i2 * 3 + 2] * S[2];
      const c0 = nearestSite(x0, y0, z0), c1 = nearestSite(x1, y1, z1), c2 = nearestSite(x2, y2, z2);
      if (!Nn) {
        const ax = P[i1 * 3] - P[i0 * 3], ay = P[i1 * 3 + 1] - P[i0 * 3 + 1], az = P[i1 * 3 + 2] - P[i0 * 3 + 2];
        const bx = P[i2 * 3] - P[i0 * 3], by = P[i2 * 3 + 1] - P[i0 * 3 + 1], bz = P[i2 * 3 + 2] - P[i0 * 3 + 2];
        flat = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      }
      if (c0 === c1 && c1 === c2) {
        // Wholly inside one cell (cells are convex): copied as it is.
        const b = bucket(c0, si);
        for (const i of [i0, i1, i2]) {
          b.p.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
          if (Nn) b.n.push(Nn[i * 3], Nn[i * 3 + 1], Nn[i * 3 + 2]);
          else {
            const l = Math.hypot(flat[0], flat[1], flat[2]) || 1;
            b.n.push(flat[0] / l, flat[1] / l, flat[2] / l);
          }
          for (const at of A) for (let k = 0; k < at.size; k++) b.a.push(at.array[i * at.size + k]);
        }
        continue;
      }
      const tri = [vert(i0), vert(i1), vert(i2)];
      if (!Nn) for (const v of tri) v.n = flat;
      // Cells that can own a point of this triangle (see the header): clip it against each.
      const cx = (x0 + x1 + x2) / 3, cy = (y0 + y1 + y2) / 3, cz = (z0 + z1 + z2) / 3;
      const rad = Math.sqrt(Math.max((x0 - cx) ** 2 + (y0 - cy) ** 2 + (z0 - cz) ** 2, (x1 - cx) ** 2 + (y1 - cy) ** 2 + (z1 - cz) ** 2, (x2 - cx) ** 2 + (y2 - cy) ** 2 + (z2 - cz) ** 2));
      let dmin = Infinity;
      const dist = sites.map((p) => Math.hypot(cx - p[0], cy - p[1], cz - p[2]));
      for (const d of dist) if (d < dmin) dmin = d;
      for (let c = 0; c < N; c++) {
        if (dist[c] > dmin + 2 * rad + eps) continue;
        const poly = clip(c, tri);
        if (!poly.length) continue;
        const b = bucket(c, si);
        for (let k = 1; k + 1 < poly.length; k++) (pushVert(b, poly[0]), pushVert(b, poly[k]), pushVert(b, poly[k + 1]));
        // Edges lying on a cell face are cut lines on that face.
        for (let k = 0; k < poly.length; k++) {
          const a = poly[k], q = poly[(k + 1) % poly.length];
          let common = a.m & q.m;
          while (common) {
            const j = 31 - Math.clz32(common);
            common &= ~(1 << j);
            let byFace = out[c].segs.get(j);
            if (!byFace) out[c].segs.set(j, (byFace = new Map()));
            let list = byFace.get(solidOf[si]);
            if (!list) byFace.set(solidOf[si], (list = []));
            list.push(a.p, q.p);
          }
        }
      }
    }
  });

  // Inside test, per solid: columns along x on a grid over (y, z); crossings sorted per column.
  const G = solids.length > 8 ? 24 : 40;
  const cy0 = lo[1], cz0 = lo[2], cdy = (size[1] || 1e-6) / G, cdz = (size[2] || 1e-6) / G;
  const colsOf = solids.map(() => Array.from({ length: G * G }, () => []));
  surfaces.forEach((s, si) => {
    const cols = colsOf[solidOf[si]];
    const P = s.position;
    for (let i = 0; i + 8 < P.length; i += 9) {
      const ax = P[i] * S[0], ay = P[i + 1] * S[1], az = P[i + 2] * S[2];
      const bx = P[i + 3] * S[0], by = P[i + 4] * S[1], bz = P[i + 5] * S[2];
      const qx = P[i + 6] * S[0], qy = P[i + 7] * S[1], qz = P[i + 8] * S[2];
      const det = (by - ay) * (qz - az) - (qy - ay) * (bz - az);
      if (Math.abs(det) < 1e-18) continue;
      const y1 = Math.max(0, Math.ceil((Math.min(ay, by, qy) - cy0) / cdy - 0.5)), y2 = Math.min(G - 1, Math.floor((Math.max(ay, by, qy) - cy0) / cdy - 0.5));
      const z1 = Math.max(0, Math.ceil((Math.min(az, bz, qz) - cz0) / cdz - 0.5)), z2 = Math.min(G - 1, Math.floor((Math.max(az, bz, qz) - cz0) / cdz - 0.5));
      for (let iy = y1; iy <= y2; iy++) {
        const y = cy0 + (iy + 0.5) * cdy;
        for (let iz = z1; iz <= z2; iz++) {
          const z = cz0 + (iz + 0.5) * cdz;
          const u = ((y - ay) * (qz - az) - (qy - ay) * (z - az)) / det;
          const v = ((by - ay) * (z - az) - (y - ay) * (bz - az)) / det;
          if (u < 0 || v < 0 || u + v > 1) continue;
          cols[iy * G + iz].push(ax + (bx - ax) * u + (qx - ax) * v);
        }
      }
    }
  });
  for (const cols of colsOf) for (const c of cols) c.sort((a, b) => a - b);
  const inside = (p, solid) => {
    const iy = Math.floor((p[1] - cy0) / cdy), iz = Math.floor((p[2] - cz0) / cdz);
    if (iy < 0 || iz < 0 || iy >= G || iz >= G) return false;
    const c = colsOf[solid][iy * G + iz];
    if (c.length < 2) return false;
    if (c.length % 2) return p[0] >= c[0] && p[0] <= c[c.length - 1];
    for (let k = 0; k + 1 < c.length; k += 2) if (p[0] >= c[k] && p[0] <= c[k + 1]) return true;
    return false;
  };
  // A cell's face on plane (c, j): a big square on the plane, clipped by c's other planes and the bounds.
  const pad = diag * 0.02;
  const bounds = [[1, 0, 0, hi[0] + pad], [-1, 0, 0, -lo[0] + pad], [0, 1, 0, hi[1] + pad], [0, -1, 0, -lo[1] + pad], [0, 0, 1, hi[2] + pad], [0, 0, -1, -lo[2] + pad]];
  const clipPts = (poly, nx, ny, nz, d) => {
    const out2 = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const fa = a[0] * nx + a[1] * ny + a[2] * nz - d, fb = b[0] * nx + b[1] * ny + b[2] * nz - d;
      if (fa <= 0) out2.push(a);
      if ((fa <= 0) !== (fb <= 0)) {
        const t = fa / (fa - fb);
        out2.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
      }
    }
    return out2;
  };
  const faceOf = (c, j, n, bu, bv) => {
    const o = (c * N + j) * 3;
    const nl = Math.hypot(PN[o], PN[o + 1], PN[o + 2]) || 1;
    const dd = PD[c * N + j] / nl;
    const m = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
    const off = dot(m, n) - dd;
    const q = [m[0] - n[0] * off, m[1] - n[1] * off, m[2] - n[2] * off];
    const R2 = diag * 2;
    let poly = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [q[0] + (bu[0] * a + bv[0] * b) * R2, q[1] + (bu[1] * a + bv[1] * b) * R2, q[2] + (bu[2] * a + bv[2] * b) * R2]);
    for (let k = 0; k < N && poly.length >= 3; k++) if (k !== c && k !== j) poly = clipPts(poly, PN[(c * N + k) * 3], PN[(c * N + k) * 3 + 1], PN[(c * N + k) * 3 + 2], PD[c * N + k]);
    for (const [bx, by, bz, bd] of bounds) if (poly.length >= 3) poly = clipPts(poly, bx, by, bz, bd);
    return poly.length >= 3 ? poly : null;
  };

  // Caps: per cell face, the cut points and the inside corners of the face, closed by their hull.
  const chunks = [];
  const index = new Array(N).fill(-1);
  const capData = [];
  for (let c = 0; c < N; c++) {
    const cap = { p: [], n: [], u: [] };
    const nb = new Set();
    for (let j = 0; j < N; j++) {
      if (j === c) continue;
      const byFace = out[c].segs.get(j);
      const o = (c * N + j) * 3;
      const nl = Math.hypot(PN[o], PN[o + 1], PN[o + 2]) || 1;
      const n = [PN[o] / nl, PN[o + 1] / nl, PN[o + 2] / nl];
      const ax = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      const bu = norm(cross(n, ax)), bv = cross(n, bu);
      const face = faceOf(c, j, n, bu, bv);
      if (!face) continue;
      // Outward normal in the input's frame: S times the metric normal.
      const on = norm([n[0] * S[0], n[1] * S[1], n[2] * S[2]]);
      const ub = norm([bu[0] / S[0], bu[1] / S[1], bu[2] / S[2]]), vb = norm(cross(on, ub));
      for (let solid = 0; solid < solids.length; solid++) {
      const pts = byFace?.get(solid) ?? [];
      const corners = face.filter((p) => inside(p, solid));
      if (!pts.length && !corners.length) continue;
      // Connected pieces of the cut lines (union-find over snapped endpoints); corners join one piece.
      const keyOf = (p) => `${Math.round(p[0] / (eps * 50))},${Math.round(p[1] / (eps * 50))},${Math.round(p[2] / (eps * 50))}`;
      const ids = new Map(), parent = [], pos = [];
      const idOf = (p) => {
        const k = keyOf(p);
        let i = ids.get(k);
        if (i === undefined) ids.set(k, (i = parent.push(parent.length) - 1)), pos.push(p);
        return i;
      };
      const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      for (let k = 0; k < pts.length; k += 2) {
        const a = find(idOf(pts[k])), b = find(idOf(pts[k + 1]));
        if (a !== b) parent[a] = b;
      }
      for (const p of corners) {
        const a = find(idOf(p));
        if (parent.length > 1) {
          const b = find(0);
          if (a !== b) parent[a] = b;
        }
      }
      const comps = new Map();
      for (let i = 0; i < parent.length; i++) {
        const r = find(i);
        if (!comps.has(r)) comps.set(r, []);
        comps.get(r).push(pos[i]);
      }
      for (const list of comps.values()) {
        if (list.length < 3) continue;
        const hull = hull2(list.map((p) => [dot(p, bu), dot(p, bv), p]));
        if (hull.length < 3) continue;
        let area = 0;
        for (let k = 1; k + 1 < hull.length; k++) area += Math.abs((hull[k][0] - hull[0][0]) * (hull[k + 1][1] - hull[0][1]) - (hull[k + 1][0] - hull[0][0]) * (hull[k][1] - hull[0][1])) / 2;
        if (area < diag * diag * 1e-6) continue;
        nb.add(j);
        const P3 = hull.map((h) => [h[2][0] / S[0], h[2][1] / S[1], h[2][2] / S[2]]);
        for (let k = 1; k + 1 < P3.length; k++) {
          let a = P3[0], b = P3[k], q = P3[k + 1];
          const tn = cross(sub(b, a), sub(q, a));
          if (dot(tn, on) < 0) [b, q] = [q, b];
          for (const p of [a, b, q]) {
            cap.p.push(p[0], p[1], p[2]);
            cap.n.push(on[0], on[1], on[2]);
            cap.u.push(dot(p, ub), dot(p, vb));
          }
        }
      }
      }
    }
    const tris = [...out[c].groups.values()].reduce((s, b) => s + b.p.length, 0) + cap.p.length;
    if (!tris) continue;
    index[c] = chunks.length;
    chunks.push(null);
    capData.push({ c, cap, nb });
  }

  // Chunks: center (area-weighted), volume (closed-surface estimate, bounded by the box), hull points.
  for (const { c, cap, nb } of capData) {
    const groups = [];
    let ax = 0, ay = 0, az = 0, aw = 0, vol = 0;
    const blo = [Infinity, Infinity, Infinity], bhi = [-Infinity, -Infinity, -Infinity];
    const all = [];
    const take = (p) => {
      for (let i = 0; i < p.length; i += 9) {
        const a = [p[i], p[i + 1], p[i + 2]], b = [p[i + 3], p[i + 4], p[i + 5]], q = [p[i + 6], p[i + 7], p[i + 8]];
        const cr = cross(sub(b, a), sub(q, a));
        const w = Math.hypot(cr[0], cr[1], cr[2]) / 2;
        ax += (a[0] + b[0] + q[0]) / 3 * w; ay += (a[1] + b[1] + q[1]) / 3 * w; az += (a[2] + b[2] + q[2]) / 3 * w; aw += w;
        vol += dot(a, cross(b, q)) / 6;
      }
      for (let i = 0; i < p.length; i += 3) {
        for (let k = 0; k < 3; k++) (blo[k] = Math.min(blo[k], p[i + k])), (bhi[k] = Math.max(bhi[k], p[i + k]));
      }
      all.push(p);
    };
    for (const [si, b] of out[c].groups) {
      take(b.p);
      const { attrs, width } = specs[si];
      const count = b.p.length / 3;
      const named = {};
      let off = 0;
      for (const at of attrs) {
        const arr = new Float32Array(count * at.size);
        for (let i = 0; i < count; i++) for (let k = 0; k < at.size; k++) arr[i * at.size + k] = b.a[i * width + off + k];
        named[at.name] = arr;
        off += at.size;
      }
      groups.push({ surface: si, group: surfaces[si].group ?? 0, position: new Float32Array(b.p), normal: new Float32Array(b.n), attrs: named, ...(named.uv ? { uv: named.uv } : {}), ...(named.color ? { color: named.color } : {}) });
    }
    if (cap.p.length) take(cap.p);
    const box = (bhi[0] - blo[0]) * (bhi[1] - blo[1]) * (bhi[2] - blo[2]);
    const center = aw > 0 ? [ax / aw, ay / aw, az / aw] : [(blo[0] + bhi[0]) / 2, (blo[1] + bhi[1]) / 2, (blo[2] + bhi[2]) / 2];
    const volume = Math.min(box, Math.max(Math.abs(vol), box * 0.15));
    // Hull: up to 48 points spread over the chunk.
    const count = all.reduce((s, p) => s + p.length / 3, 0);
    const stride = Math.max(1, Math.ceil(count / 48));
    const hp = [];
    let k = 0;
    for (const p of all) for (let i = 0; i < p.length; i += 3, k++) if (k % stride === 0) hp.push(p[i], p[i + 1], p[i + 2]);
    chunks[index[c]] = {
      center,
      volume,
      size: Math.hypot(bhi[0] - blo[0], bhi[1] - blo[1], bhi[2] - blo[2]),
      min: blo,
      max: bhi,
      groups,
      cap: cap.p.length ? { position: new Float32Array(cap.p), normal: new Float32Array(cap.n), uv: new Float32Array(cap.u) } : null,
      neighbors: [...nb].map((j) => index[j]).filter((i) => i >= 0),
      hull: new Float32Array(hp),
    };
  }
  return chunks;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Convex hull of [x, y, payload] points (monotone chain), counter-clockwise. */
function hull2(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const crossZ = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && crossZ(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && crossZ(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}
