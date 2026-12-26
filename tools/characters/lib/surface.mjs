// Closest-point queries on the body surface, used to re-anchor proxy vertices whose MakeHuman
// fitting refs point at helper geometry the pipeline drops (tights, hair and eyelash helpers).

/** Closest point on triangle abc to p; returns barycentric [u,v,w] (p' = u*a + v*b + w*c). */
export function closestOnTriangle(p, a, b, c) {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0];
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return [1 - v, v, 0]; }
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return [1 - w, 0, w]; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return [0, 1 - w, w]; }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  return [1 - v - w, v, w];
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Uniform grid over triangles for nearest-triangle queries. pos(i) -> [x,y,z]. */
export class TriangleGrid {
  constructor(tris, pos, cell = 0.03) {
    this.tris = tris; // [[a,b,c], ...]
    this.pos = pos;
    this.cell = cell;
    this.map = new Map();
    tris.forEach((t, k) => {
      const ps = t.map(pos);
      const lo = [0, 1, 2].map((d) => Math.floor(Math.min(ps[0][d], ps[1][d], ps[2][d]) / cell));
      const hi = [0, 1, 2].map((d) => Math.floor(Math.max(ps[0][d], ps[1][d], ps[2][d]) / cell));
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
        const key = `${x},${y},${z}`;
        if (!this.map.has(key)) this.map.set(key, []);
        this.map.get(key).push(k);
      }
    });
  }

  /** Nearest accepted triangle within maxDist: { tri, bary, point, dist } or null. */
  nearest(p, accept = null, maxDist = 0.3) {
    const c = p.map((v) => Math.floor(v / this.cell));
    let best = null;
    const seen = new Set();
    for (let r = 0; r * this.cell <= maxDist + this.cell; r++) {
      // Shell of cells at Chebyshev distance r
      for (let x = c[0] - r; x <= c[0] + r; x++) for (let y = c[1] - r; y <= c[1] + r; y++) for (let z = c[2] - r; z <= c[2] + r; z++) {
        if (Math.max(Math.abs(x - c[0]), Math.abs(y - c[1]), Math.abs(z - c[2])) !== r) continue;
        for (const k of this.map.get(`${x},${y},${z}`) ?? []) {
          if (seen.has(k)) continue;
          seen.add(k);
          if (accept && !accept(k)) continue;
          const t = this.tris[k];
          const [a, b, d] = t.map(this.pos);
          const bary = closestOnTriangle(p, a, b, d);
          const q = [0, 1, 2].map((i) => bary[0] * a[i] + bary[1] * b[i] + bary[2] * d[i]);
          const dist = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
          if (!best || dist < best.dist) best = { tri: k, bary, point: q, dist };
        }
      }
      // Anything in a farther shell is at least r*cell away.
      if (best && best.dist <= r * this.cell) break;
    }
    return best && best.dist <= maxDist ? best : null;
  }
}
