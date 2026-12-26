// Behaviors for creatures and characters: wander, circle, patrol (and follow, which
// main/entities handle with live player positions). Movement is a pure function of
// shared time, so every player sees the same creature in the same place.

import { mulberry32 } from './noise.js';
import { zoneAt } from './zones.js';

const plans = new WeakMap(); // entity object -> precomputed route

const hashId = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 17);

/** Speed at which a creature looks like it runs rather than walks (m/s). */
export const RUN_SPEED = 3;

function route(e, ctx) {
  let p = plans.get(e);
  if (p) return p;
  const b = e.behavior;
  const [cx, , cz] = e.position;
  const rand = mulberry32(b.seed ?? hashId(e.id));
  let pts;
  if (b.type === 'patrol' && b.points?.length >= 2) {
    pts = b.points.map(([x, z]) => [x, z]);
  } else {
    // Wander between random spots of the same kind of place as the start (a dog in a
    // park stays in the park, a person on a sidewalk stays on sidewalks).
    const r = b.radius ?? 8;
    const home = zoneAt(ctx, cx, cz).zone;
    pts = [];
    for (let tries = 0; pts.length < 12 && tries < 400; tries++) {
      const a = rand() * Math.PI * 2, d = Math.sqrt(rand()) * r;
      const x = cx + Math.cos(a) * d, z = cz + Math.sin(a) * d;
      if (zoneAt(ctx, x, z).zone === home) pts.push([x, z]);
    }
    if (pts.length < 2) pts = [[cx, cz], [cx + 1, cz]];
  }
  const speed = Math.max(0.1, b.speed ?? 1.4);
  const segs = [];
  let t = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], c = pts[(i + 1) % pts.length];
    const dur = Math.hypot(c[0] - a[0], c[1] - a[1]) / speed;
    const pause = b.type === 'patrol' ? b.pause ?? 1 : (b.pause ?? 1.5) * (0.3 + rand() * 1.4);
    segs.push({ a, c, t0: t, dur, pause });
    t += dur + pause;
  }
  p = { segs, total: Math.max(t, 0.001), speed };
  plans.set(e, p);
  return p;
}

/**
 * Pose of an entity with a behavior, t seconds after it was placed:
 * { x, z, heading (rotation_y radians, front = +Z), moving, speed } or null.
 */
export function behaviorPose(e, t, ctx) {
  const b = e.behavior;
  if (!b || b.type === 'none' || b.type === 'follow') return null;
  const [cx, , cz] = e.position;
  if (b.type === 'circle') {
    const r = Math.max(0.5, b.radius ?? 5);
    const speed = b.speed ?? 2;
    const a = (t * speed) / r;
    return { x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r, heading: Math.atan2(-Math.sin(a), Math.cos(a)), moving: true, speed };
  }
  const p = route(e, ctx);
  let tm = ((t % p.total) + p.total) % p.total;
  for (const s of p.segs) {
    if (tm < s.t0 + s.dur + s.pause) {
      const dx = s.c[0] - s.a[0], dz = s.c[1] - s.a[1];
      const heading = Math.atan2(dx, dz);
      if (tm < s.t0 + s.dur) {
        const k = s.dur ? (tm - s.t0) / s.dur : 1;
        return { x: s.a[0] + dx * k, z: s.a[1] + dz * k, heading, moving: true, speed: p.speed };
      }
      return { x: s.c[0], z: s.c[1], heading, moving: false, speed: 0 };
    }
  }
  return { x: cx, z: cz, heading: 0, moving: false, speed: 0 };
}

/** Forget cached routes (after the world around them changed). */
export function resetRoute(e) {
  plans.delete(e);
}
