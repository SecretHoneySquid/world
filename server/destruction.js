// Destruction, server half (docs/destruction.md). The server owns the damage state: what is
// damaged, how much health is left, what broke. Clients get each event (where, how hard, a seed) and
// break things the same way; flying debris is theirs and never comes back here.
//
// - State: world.damage = { on, strength, rec, protect, mat } (world.js keeps it, saves it, sends it in welcome).
// - Ops: { kind: 'damage', set, ev, reset } and { kind: 'destruction', on, strength, protect, mat }.
// - Strength (0-100, the creator's "Destruction strength" slider): scales every event's power here,
//   before any kind runs (strengthPower); kinds read ctx.strength for their own scaling.
// - Kinds plug in with registerKind(kind, { blast(ctx, entity, blast), hit(ctx, entity, hit) }).
//   This file handles placed objects ('object'); terrain, scatters and cities live in their own
//   modules (destruct-*.js next to this one), imported below when they are there.
// - Entry points on session.destruction: blast(), hit(), repair(), setOn(), setStrength(), protect(), setMaterial(),
//   handle() for the { t: 'destruction' } message, runTool() for the assistant's set_destruction.

import fs from 'node:fs';
import { randomInt } from 'node:crypto';
import { MATERIALS, MATERIAL_IDS, LIMITS, hpFor, damageFor, falloff, seedOf, rng, materialOf, breakable } from '../public/js/destruct-data.js';
import { zoneOf } from './zones.js';
import { getProfile } from './profiles.js';
import { catalog } from './curated.js';
import { canEdit } from './scripts.js';

// ---- kinds ---------------------------------------------------------------------------------------

const kinds = new Map(); // kind (entity kind, or '@name' for world-level state) -> handler

/** A kind's server half: { blast(ctx, entity, blast), hit(ctx, entity, hit) } (docs/destruction.md 3). */
/** Time per kind and step of the last events (ms: n, sum, max), for tests and the perf log. */
export const eventStats = {};
const timed = (what, fn) => {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    const p = (eventStats[what] ??= { n: 0, ms: 0, max: 0 });
    p.n++;
    p.ms += ms;
    p.max = Math.max(p.max, ms);
  }
};

export function registerKind(kind, handler) {
  if (typeof kind !== 'string' || !handler) return;
  kinds.set(kind, handler);
}

// The other kinds' modules (other files of this folder), loaded when they exist.
for (const name of ['destruct-terrain.js', 'destruct-city.js', 'destruct-street.js']) {
  const url = new URL(`./${name}`, import.meta.url);
  if (fs.existsSync(url)) import(url.href).catch((err) => console.error(`[destruction] ${name} failed to load:`, err));
}

// ---- world state (world.js) ----------------------------------------------------------------------

/** Destruction strength when the creator never set it (public/js/destruct-building.js has the same). */
export const STRENGTH_DEFAULT = 50;
const strengthOf = (v) => (Number.isFinite(+v) && v !== null && v !== '' ? Math.round(Math.min(100, Math.max(0, +v))) : STRENGTH_DEFAULT);

/**
 * What the strength does to every event's power: 0 = x0.5 (gentle), 50 = x1 (as tuned), 100 = x2.5
 * (wild). Kinds may scale further with ctx.strength (city buildings: how far blasts reach into walls,
 * when sections come down).
 */
export function strengthPower(strength = STRENGTH_DEFAULT) {
  const s = strengthOf(strength);
  return s <= 50 ? 0.5 + 0.5 * (s / 50) : 1 + 1.5 * ((s - 50) / 50);
}

/** world.damage from saved data (or a fresh one): destruction on at the default strength, nothing damaged. */
export function loadDamage(d) {
  const out = { on: d?.on !== false, strength: strengthOf(d?.strength), rec: {}, protect: {}, mat: {} };
  const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (obj(d?.rec)) for (const [k, v] of Object.entries(d.rec)) if (obj(v)) out.rec[k] = v;
  if (obj(d?.protect)) for (const [k, v] of Object.entries(d.protect)) if (v) out.protect[k] = true;
  if (obj(d?.mat)) for (const [k, v] of Object.entries(d.mat)) if (MATERIALS[v]) out.mat[k] = v;
  return out;
}

/** world.apply for 'damage' and 'destruction' ops. Returns the op to broadcast. */
export function applyDamageOp(world, op) {
  const D = (world.damage ??= loadDamage(null));
  if (op.kind === 'damage') {
    if (op.reset) D.rec = {};
    for (const [k, v] of Object.entries(op.set ?? {})) {
      if (v) D.rec[k] = v;
      else delete D.rec[k];
    }
    return { kind: 'damage', set: op.set ?? {}, ...(op.reset ? { reset: true } : {}), ...(op.ev?.length ? { ev: op.ev } : {}) };
  }
  if (op.on !== undefined) D.on = op.on !== false;
  if (op.strength !== undefined) D.strength = strengthOf(op.strength);
  for (const [k, v] of Object.entries(op.protect ?? {})) {
    if (v) D.protect[k] = true;
    else delete D.protect[k];
  }
  for (const [k, v] of Object.entries(op.mat ?? {})) {
    if (MATERIALS[v]) D.mat[k] = v;
    else delete D.mat[k];
  }
  return { kind: 'destruction', on: D.on, strength: D.strength ?? STRENGTH_DEFAULT, protect: D.protect, mat: D.mat };
}

/** Entities removed: their records and settings go too (keys id and id#...). */
export function forgetDamage(world, ids) {
  const D = world.damage;
  if (!D) return;
  const gone = new Set(ids);
  for (const map of [D.rec, D.protect, D.mat]) for (const k of Object.keys(map)) if (gone.has(baseOf(k))) delete map[k];
}

/** The world summary's Destruction line: only when it is off, not at the default strength, or something is damaged or protected. */
export function damageSummary(world) {
  const D = world.damage;
  if (!D) return null;
  const recs = Object.entries(D.rec);
  const prot = Object.keys(D.protect);
  const strength = D.strength ?? STRENGTH_DEFAULT;
  if (D.on !== false && strength === STRENGTH_DEFAULT && !recs.length && !prot.length) return null;
  const broken = recs.filter(([, r]) => r.broken).map(([k]) => k);
  const hurt = recs.filter(([, r]) => !r.broken).map(([k]) => k);
  const list = (ids) => ids.slice(0, 12).join(', ') + (ids.length > 12 ? ` and ${ids.length - 12} more` : '');
  return `Destruction: ${D.on === false ? 'off' : 'on'}${strength !== STRENGTH_DEFAULT ? `, strength ${strength}` : ''}${broken.length ? `; broken: ${list(broken)}` : ''}${hurt.length ? `; damaged: ${list(hurt)}` : ''}${prot.length ? `; protected: ${list(prot)}` : ''}.`;
}

/** clear: every record and setting goes; on / off and the strength stay. */
export const clearedDamage = (world) => ({ ...loadDamage(null), on: world.damage?.on !== false, strength: strengthOf(world.damage?.strength) });

const baseOf = (key) => {
  const i = key.indexOf('#');
  return i < 0 ? key : key.slice(0, i);
};
const isProtected = (D, key) => !!(D.protect[key] || D.protect[baseOf(key)]);

// ---- small maths -----------------------------------------------------------------------------------

const D2R = Math.PI / 180;
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const vec = (v, max = 1e5) => (Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n) && Math.abs(n) < max) ? v : null);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (v) => {
  const l = v && len(v);
  return l > 1e-6 ? v.map((n) => n / l) : null;
};
const clamp = (n, lo, hi, dflt) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt);
// Quaternions [x, y, z, w].
const qYaw = (rad) => [0, Math.sin(rad / 2), 0, Math.cos(rad / 2)];
const qMul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
function qRot(q, v) {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1], iy = w * v[1] + z * v[0] - x * v[2], iz = w * v[2] + x * v[1] - y * v[0], iw = -x * v[0] - y * v[1] - z * v[2];
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
}
const qInv = (q) => [-q[0], -q[1], -q[2], q[3]];

// ---- placed objects ----------------------------------------------------------------------------------

let catalogIndex = null;
function catalogEntry(asset) {
  if (typeof asset !== 'string') return null;
  if (!catalogIndex) {
    catalogIndex = new Map();
    try {
      for (const c of catalog({ adult: true })) catalogIndex.set(c.asset, c);
    } catch {
      /* no catalog: names only */
    }
    setTimeout(() => (catalogIndex = null), 60_000).unref?.();
  }
  return catalogIndex.get(asset) ?? null;
}

/** What a placed object is made of (best guess; world.damage.mat overrides it). */
export function objectMaterial(e) {
  const c = catalogEntry(e.asset);
  return materialOf({ name: e.name ?? c?.name ?? '', tags: [...(e.tags ?? []), ...(c?.tags ?? [])], category: c?.category ?? '', kind: c?.kind ?? '', asset: e.asset ?? '', prefab: e.prefab ?? '', parts: e.parts ?? null });
}

/** Rough size of an object: its biggest dimension in meters. */
export function sizeOf(e) {
  const s = e.scale ?? 1;
  if (e.parts?.length) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of e.parts) {
      for (let k = 0; k < 3; k++) {
        const half = Math.abs(p.size?.[k] ?? 1) / 2;
        lo[k] = Math.min(lo[k], (p.position?.[k] ?? 0) - half);
        hi[k] = Math.max(hi[k], (p.position?.[k] ?? 0) + half);
      }
    }
    return Math.max(0.05, ...hi.map((h, k) => h - lo[k])) * s;
  }
  const prof = e.asset ? getProfile(e.asset) : null;
  const sz = prof?.size;
  if (sz?.h > 0) {
    const k = (e.height ?? sz.h) / sz.h;
    return Math.max(sz.h, sz.w ?? 0, sz.d ?? 0) * k * s;
  }
  return (e.height ?? (e.prefab ? 2 : 1.5)) * s;
}

function heightOf(e) {
  const s = e.scale ?? 1;
  if (e.parts?.length) return Math.max(0.05, ...e.parts.map((p) => (p.position?.[1] ?? 0) + Math.abs(p.size?.[1] ?? 1) / 2)) * s;
  return (e.height ?? getProfile(e.asset)?.size?.h ?? (e.prefab ? 2 : 1.5)) * s;
}

function groundY(world, x, z) {
  try {
    return zoneOf(world, x, z).y ?? 0;
  } catch {
    return 0;
  }
}

/** World position and orientation of an object's root, as entities.js places it (near enough). */
function rootPose(world, e) {
  const [x, y, z] = e.position;
  const p = [x, (e.snap_to_ground ?? true) ? groundY(world, x, z) + y : y, z];
  const fo = qYaw((e.facing_offset ?? 0) * D2R);
  let q = null;
  const r = e.rotation;
  if (Array.isArray(r) && r.length === 4 && r.every(Number.isFinite)) {
    const l = Math.hypot(...r);
    if (l > 0.7) {
      const t = r.map((n) => n / l);
      const zf = qRot(t, [0, 0, 1]);
      const yaw = Math.hypot(zf[0], zf[2]) > 0.2 ? Math.atan2(zf[0], zf[2]) : (() => { const xf = qRot(t, [1, 0, 0]); return Math.atan2(xf[0], xf[2]) - Math.PI / 2; })();
      const d = Math.abs((((yaw / D2R - (e.rotation_y ?? 0)) % 360) + 540) % 360 - 180);
      if (d < 1.5) q = qMul(t, fo);
    }
  }
  q ??= qYaw(((e.rotation_y ?? 0) + (e.facing_offset ?? 0)) * D2R);
  return { p, q, s: e.scale ?? 1 };
}

/** A world point and direction in the object's own frame (root-local, unscaled). */
export function toLocal(world, e, p, d) {
  const pose = rootPose(world, e);
  const inv = qInv(pose.q);
  const lp = qRot(inv, sub(p, pose.p)).map((n) => r3(n / pose.s));
  const ld = d ? (unit(qRot(inv, d)) ?? [0, -1, 0]).map(r3) : [0, -1, 0];
  return { p: lp, d: ld };
}

/** Objects whose place only their client knows (thrown, pushed, walking). */
const moving = (e) => e.interact?.type === 'pickup' || e.interact?.type === 'vehicle' || e.interact?.type === 'mount' || (e.behavior && e.behavior.type !== 'none');

/**
 * One hit (or the share of a blast) on a placed object: health from the record (or the object's
 * own `health`, else from material and size), a mark in its own frame, broken at 0.
 * mark: { p (world), d (world, unit), w (power), s (seed), k (src) }. Returns the new record or null.
 */
export function damageObject(ctx, e, mark) {
  const key = e.id;
  if (ctx.isProtected(key)) return null;
  const old = ctx.get(key);
  if (old?.broken) return null;
  const mat = ctx.material(key, old?.mat ?? objectMaterial(e));
  const max = old?.max ?? (e.health ?? hpFor(mat, sizeOf(e)));
  const hp0 = old?.hp ?? Math.min(max, e.state?.hp ?? max);
  const taken = damageFor(mat, mark.w, mark.k === 'blast' ? 'blast' : 'shot');
  const loc = toLocal(ctx.world, e, mark.p, mark.d);
  const hits = [...(old?.hits ?? []), { p: loc.p, d: loc.d, w: r1(mark.w), s: mark.s >>> 0, k: mark.k }].slice(-LIMITS.hits);
  const hp = Math.max(0, r1(hp0 - taken));
  const rec = { ...(old ?? {}), mat, max, hp, hits, at: ctx.now };
  if (hp <= 0) rec.broken = true;
  ctx.set(key, rec);
  return rec;
}

registerKind('object', {
  blast(ctx, e, b) {
    if (!breakable(e) || ctx.isProtected(e.id) || ctx.get(e.id)?.broken) return;
    const size = sizeOf(e);
    let d, c = null;
    if (moving(e)) {
      if (!ctx.near?.has(e.id)) return; // only the thrower's client knows where it is
      d = Math.max(0, ctx.near.get(e.id));
    } else {
      if (Math.hypot(e.position[0] - b.p[0], e.position[2] - b.p[2]) > b.r + size) return;
      const pose = rootPose(ctx.world, e);
      c = [pose.p[0], pose.p[1] + heightOf(e) / 2, pose.p[2]];
      d = Math.max(0, len(sub(c, b.p)) - size * 0.35);
    }
    const w = falloff(b.w, b.r, d);
    if (w < 1) return;
    const dir = (c && unit(sub(c, b.p))) || [0, 1, 0];
    // The mark goes on the side facing the blast.
    const at = c ? c.map((n, k) => n - dir[k] * Math.min(size * 0.4, len(sub(c, b.p)))) : b.p;
    damageObject(ctx, e, { p: at, d: dir, w, s: seedOf(b.s, e.id), k: 'blast' });
  },
  hit(ctx, e, h) {
    if (!breakable(e)) return;
    damageObject(ctx, e, { p: h.p, d: h.d, w: h.w, s: h.s, k: h.src });
  },
});

// ---- the running game --------------------------------------------------------------------------------

const SOURCES = new Set(['shot', 'melee', 'script', 'tool', 'item', 'blast', 'fall']); // fall: a toppled building landing (destruct-city.js)

export class Destruction {
  constructor(session) {
    this.session = session;
    this.timers = new Set();
    this.recent = { blast: [], hit: [] }; // world-level counts (scripts)
    this.listeners = new Set(); // fn(key, rec, prev): things that broke (scripts.js, rules)
    // Broken things that come back by themselves (on_death 'respawn') get their timers back.
    for (const [key, rec] of Object.entries(this.state.rec)) if (rec.broken) this.#respawnLater(key);
  }

  get world() {
    return this.session.world;
  }

  get state() {
    return (this.world.damage ??= loadDamage(null));
  }

  get on() {
    return this.state.on !== false;
  }

  /** 0-100: how hard things break (the creator's slider; STRENGTH_DEFAULT when unset). */
  get strength() {
    return strengthOf(this.state.strength);
  }

  /** fn(key, rec, prev) after every change of a record (rec null = repaired). Returns an unsubscribe. */
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * A blast: { p, r, w, src, near? (Map id -> distance, from the thrower's client) }. player: who set
   * it off (rate-limited), null for the server and the assistant. Returns { set, ev } or null.
   */
  blast(input, player = null) {
    const p = vec(input?.p);
    if (!p) return null;
    const src = SOURCES.has(input.src) ? input.src : 'tool';
    if (!this.#allow(player, src, 'blast')) return null;
    const r = clamp(input.r, 0.3, LIMITS.blastRadius, 4);
    // The world's strength scales the power here, before any kind sees it (and clients get it scaled).
    const w = Math.min(LIMITS.blastPower, clamp(input.w, 0, LIMITS.blastPower, 50) * strengthPower(this.strength));
    const ev = { t: 'blast', p: p.map(r2), r: r2(r), w: r1(w), s: randomInt(0, 2 ** 32 - 1) >>> 0, src, ...(player?.id ? { by: player.id } : {}) };
    const near = input.near instanceof Map ? input.near : null;
    return this.#event(ev, (ctx) => {
      ctx.near = near;
      for (const [kind, h] of kinds) {
        if (typeof h.blast !== 'function') continue;
        if (kind.startsWith('@')) {
          timed(kind, () => this.#safe(kind, () => h.blast(ctx, null, ev)));
          continue;
        }
        timed(kind, () => {
          for (const e of [...this.world.entities.values()]) if (e.kind === kind && !e.template) this.#safe(kind, () => h.blast(ctx, e, ev));
        });
      }
    });
  }

  /** A hit on one entity: { id, part?, p, d, w, src }. Returns { set, ev } or null. */
  hit(input, player = null) {
    const e = typeof input?.id === 'string' ? this.world.entities.get(input.id) : null;
    let p = vec(input?.p);
    if (!p && e?.kind === 'object' && e.position) {
      // A script's entity.damage(): in the middle of it, from above.
      const pose = rootPose(this.world, e);
      p = [pose.p[0], pose.p[1] + heightOf(e) / 2, pose.p[2]];
    }
    if (!e || !p) return null;
    const src = SOURCES.has(input.src) ? input.src : 'tool';
    if (!this.#allow(player, src, 'hit')) return null;
    const d = unit(vec(input.d, 1e3)) ?? [0, -1, 0];
    const part = typeof input.part === 'string' && input.part.length <= 64 ? input.part : null;
    const w = Math.min(LIMITS.hitPower, clamp(input.w, 0, LIMITS.hitPower, 0) * strengthPower(this.strength));
    const ev = { t: 'hit', id: e.id, ...(part ? { part } : {}), p: p.map(r2), d: d.map(r3), w: r1(w), s: randomInt(0, 2 ** 32 - 1) >>> 0, src, ...(player?.id ? { by: player.id } : {}) };
    const h = kinds.get(e.kind);
    return this.#event(ev, (ctx) => typeof h?.hit === 'function' && this.#safe(e.kind, () => h.hit(ctx, e, ev)));
  }

  #safe(kind, fn) {
    try {
      fn();
    } catch (err) {
      console.error(`[destruction] ${kind} handler failed:`, err);
    }
  }

  /** Runs the handlers of one event and sends one op with every record they changed. */
  #event(ev, visit) {
    const D = this.state;
    const set = {};
    const prev = {};
    const ctx = {
      world: this.world,
      session: this.session,
      ev,
      now: Date.now(),
      near: null,
      strength: this.strength, // 0-100 (ev.w is already scaled by it: strengthPower)
      get: (key) => (key in set ? set[key] ?? undefined : D.rec[key]),
      set: (key, rec) => {
        if (typeof key !== 'string' || !key || key.length > 200) return;
        if (!(key in prev)) prev[key] = D.rec[key] ?? null;
        set[key] = rec ? tidy(key, rec) : null;
      },
      isProtected: (key) => isProtected(D, key),
      material: (key, fallback) => D.mat[key] ?? D.mat[baseOf(key)] ?? fallback,
      hpFor,
      damageFor,
      falloff,
      rng: rng(ev.s),
    };
    if (this.on) visit(ctx);
    timed('applyOp', () => this.session.applyOp({ kind: 'damage', set, ev: [ev] }));
    timed('listeners', () => {
      for (const [key, rec] of Object.entries(set)) {
        if (rec?.broken && !prev[key]?.broken) this.#respawnLater(key);
        for (const fn of this.listeners) this.#safe('listener', () => fn(key, rec, prev[key]));
      }
    });
    return { set, ev };
  }

  /** Per player (items) and per world (scripts) rates. The assistant and the server are not limited. */
  #allow(player, src, type) {
    const now = Date.now();
    if (src === 'script') {
      const list = (this.recent[type] = this.recent[type].filter((t) => now - t < 1000));
      if (list.length >= (type === 'blast' ? LIMITS.scriptBlasts : LIMITS.scriptHits)) return false;
      list.push(now);
      return true;
    }
    if (!player) return true;
    const k = type === 'blast' ? 'dmgBlasts' : 'dmgHits';
    const list = (player[k] = (player[k] ?? []).filter((t) => now - t < 1000));
    if (list.length >= (type === 'blast' ? LIMITS.playerBlasts : LIMITS.playerHits)) return false;
    list.push(now);
    return true;
  }

  /** An object with on_death 'respawn' comes back whole after respawn_seconds. */
  #respawnLater(key) {
    const e = this.world.entities.get(key);
    if (e?.kind !== 'object' || e.on_death !== 'respawn') return;
    const rec = this.state.rec[key];
    const at = (rec?.at ?? Date.now()) + (e.respawn_seconds ?? 10) * 1000;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.state.rec[key]?.broken) this.repair(key);
    }, Math.max(0, at - Date.now()));
    t.unref?.();
    this.timers.add(t);
  }

  // ---- the creator's controls ------------------------------------------------------------------------

  /** Repairs one thing (its key; an entity id repairs its parts too) or, with null, everything. Returns how many records went. */
  repair(key = null) {
    const D = this.state;
    // A world-level record ('@name') goes too when its kind says the key covers it (craters: the terrain).
    const keys = Object.keys(D.rec).filter((k) => key === null || k === key || baseOf(k) === key || (k.startsWith('@') && !!kinds.get(baseOf(k))?.repairs?.(key, this.world)));
    if (!keys.length) return 0;
    const prev = Object.fromEntries(keys.map((k) => [k, D.rec[k]]));
    if (key === null) this.session.applyOp({ kind: 'damage', set: {}, reset: true });
    else this.session.applyOp({ kind: 'damage', set: Object.fromEntries(keys.map((k) => [k, null])) });
    for (const k of keys) for (const fn of this.listeners) this.#safe('listener', () => fn(k, null, prev[k]));
    return keys.length;
  }

  setOn(on) {
    this.session.applyOp({ kind: 'destruction', on: !!on });
  }

  /** The destruction strength, 0 (gentle) to 100 (wild); STRENGTH_DEFAULT is the tuned middle. */
  setStrength(n) {
    this.session.applyOp({ kind: 'destruction', strength: strengthOf(n) });
  }

  protect(key, yes = true) {
    if (typeof key !== 'string' || !key) return;
    this.session.applyOp({ kind: 'destruction', protect: { [key]: !!yes } });
  }

  setMaterial(key, mat) {
    if (typeof key !== 'string' || !key) return;
    this.session.applyOp({ kind: 'destruction', mat: { [key]: MATERIALS[mat] ? mat : null } });
  }

  /** { t: 'destruction', do: 'repair' | 'on' | 'off' | 'strength' | 'protect' | 'unprotect', key?, v? } from a builder. */
  handle(player, msg) {
    const now = Date.now();
    player.edits = (player.edits ?? []).filter((t) => now - t < 1000);
    if (player.edits.length >= 10) return;
    player.edits.push(now);
    const say = (text, error = false) => player.send?.({ t: 'log', entry: { role: 'system', text, ...(error ? { error: true } : {}), at: Date.now() } });
    if (!canEdit(this.session, player)) return say('Only the creator can repair things or change destruction in this world.', true);
    const key = typeof msg.key === 'string' && msg.key.length <= 200 ? msg.key : null;
    switch (msg.do) {
      case 'repair': {
        const n = this.repair(key);
        if (key) say(n ? 'Repaired.' : 'That is not damaged.');
        else this.session.system(`${player.name} repaired ${n ? 'everything that was damaged' : 'the world (nothing was damaged)'}.`);
        return;
      }
      case 'on':
      case 'off':
        this.setOn(msg.do === 'on');
        this.session.system(`${player.name} switched destruction ${msg.do}.`);
        return;
      case 'strength': {
        if (!Number.isFinite(+msg.v)) return say('Destruction strength is a number from 0 (gentle) to 100 (wild).', true);
        const before = this.strength;
        this.setStrength(msg.v);
        if (this.strength !== before) this.session.system(`${player.name} set destruction strength to ${this.strength} (${strengthWord(this.strength)}).`);
        return;
      }
      case 'protect':
      case 'unprotect':
        if (!key) return;
        this.protect(key, msg.do === 'protect');
        return say(msg.do === 'protect' ? 'Protected: it cannot be damaged now.' : 'It can be damaged again.');
    }
  }

  // ---- the assistant's tool -------------------------------------------------------------------------

  /** set_destruction. Returns the result text, or { error }. */
  runTool(input) {
    const D = this.state;
    const out = [];
    const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
    const missing = [...ids(input.protect), ...ids(input.unprotect), ...Object.keys(input.material ?? {}), ...(Array.isArray(input.repair) ? ids(input.repair) : [])].filter((id) => !this.world.entities.has(baseOf(id)) && !(id.startsWith('@') && kinds.has(id)));
    if (missing.length) return { error: `No entity with id ${missing.join(', ')}.` };
    if (typeof input.on === 'boolean') {
      this.setOn(input.on);
      out.push(input.on ? 'Destruction is on: shots and blasts damage and break things.' : 'Destruction is off: nothing breaks any more (what is already broken stays until repaired).');
    }
    if (input.strength !== undefined && Number.isFinite(+input.strength)) {
      this.setStrength(input.strength);
      out.push(`Destruction strength ${this.strength} (${strengthWord(this.strength)}).`);
    }
    const protect = {};
    for (const id of ids(input.protect)) protect[id] = true;
    for (const id of ids(input.unprotect)) protect[id] = false;
    if (Object.keys(protect).length) {
      this.session.applyOp({ kind: 'destruction', protect });
      const on = Object.keys(protect).filter((k) => protect[k]);
      const off = Object.keys(protect).filter((k) => !protect[k]);
      if (on.length) out.push(`Protected (cannot be damaged): ${on.join(', ')}.`);
      if (off.length) out.push(`Damageable again: ${off.join(', ')}.`);
    }
    if (input.material && typeof input.material === 'object') {
      const mat = {};
      for (const [id, m] of Object.entries(input.material)) mat[id] = MATERIALS[m] ? m : null;
      this.session.applyOp({ kind: 'destruction', mat });
      out.push(`Material: ${Object.entries(mat).map(([id, m]) => `${id} ${m ?? 'guessed from its name'}`).join(', ')}.`);
    }
    if (input.repair === 'all' || input.repair === true) out.push(`Repaired ${this.repair(null)} damaged things.`);
    else if (Array.isArray(input.repair)) {
      let n = 0;
      for (const id of ids(input.repair)) n += this.repair(id) ? 1 : 0;
      out.push(`Repaired ${n} of ${ids(input.repair).length}.`);
    }
    if (!out.length) out.push(this.describe());
    return { content: `ok. ${out.join(' ')}` };
  }

  /** One line for the world summary and the tool result. */
  describe() {
    const D = this.state;
    const recs = Object.entries(D.rec);
    const broken = recs.filter(([, r]) => r.broken).length;
    const prot = Object.keys(D.protect);
    return `Destruction: ${D.on ? 'on' : 'off'}, strength ${this.strength} (${strengthWord(this.strength)}); ${recs.length ? `${recs.length} damaged (${broken} broken)` : 'nothing damaged'}${prot.length ? `; protected: ${prot.slice(0, 20).join(', ')}${prot.length > 20 ? '…' : ''}` : ''}.`;
  }
}

/** A word for a strength: gentle, light, default, strong, wild. */
export function strengthWord(n) {
  return n <= 15 ? 'gentle' : n < 40 ? 'light' : n <= 60 ? 'default' : n < 85 ? 'strong' : 'wild';
}

/** A record as stored: hits capped, data within its size limit. */
function tidy(key, rec) {
  const out = { ...rec };
  if (Array.isArray(out.hits) && out.hits.length > LIMITS.hits) out.hits = out.hits.slice(-LIMITS.hits);
  if (out.data !== undefined) {
    let n = 0;
    try {
      n = JSON.stringify(out.data)?.length ?? 0;
    } catch {
      n = Infinity;
    }
    if (n > LIMITS.dataBytes) {
      console.warn(`[destruction] ${key}: data over ${LIMITS.dataBytes} bytes dropped`);
      delete out.data;
    }
  }
  return out;
}

// ---- the assistant (server/tools.js, builder.js) -----------------------------------------------------

export const setDestructionInput = {
  on: { type: 'boolean', description: 'Destruction for the whole world (on by default): shots, swings and blasts damage and break things.' },
  strength: { type: 'integer', minimum: 0, maximum: 100, description: `How hard things break, 0-100 (${STRENGTH_DEFAULT} by default): 0 gentle (chips and small holes), ${STRENGTH_DEFAULT} ragged holes that grow with every hit and buildings that come down in sections, 100 wild (big blasts flatten buildings).` },
  protect: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 200 }, description: 'Ids of things that must never be damaged.' },
  unprotect: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 200 }, description: 'Ids that can be damaged again.' },
  material: { type: 'object', additionalProperties: { type: 'string', enum: [...MATERIAL_IDS, 'auto'] }, description: `What things are made of, by id (how they break and how much they take): ${MATERIAL_IDS.join(', ')}; "auto" = guessed from the name again.` },
  repair: { description: '"all" repairs everything damaged, or a list of ids.', anyOf: [{ type: 'string', enum: ['all'] }, { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 200 } }] },
};

export const DESTRUCTION_GUIDE = `# Destruction
- Every world has destruction on by default: shots, swings and blasts (grenades, rockets, scripts) damage placed objects, and they break by what they are made of: glass shatters, wood splinters, stone, concrete and brick crumble, metal dents and breaks only under heavy force (then it is wrecked), soft things tear, plants fall over. Broken things leave rubble. Damage is saved with the world until it is repaired. Characters, creatures and held items are not part of it (they use health, read_guide "items").
- set_destruction: {"strength": 0-100} sets how hard things break for the whole world (${STRENGTH_DEFAULT} by default): lower for "buildings fall apart too fast" / "less destruction" (0: grenades chip walls and leave small holes), higher for "more destruction" / "make it wild" (100: big blasts flatten buildings). The creator also has a "Destruction strength" slider (/destruction in chat, or focus mode on a building). {"on": false} switches it off for the world ("make everything indestructible"); {"protect": [ids]} keeps single things whole ("don't let them break the statue"), {"unprotect": [ids]} undoes it; {"material": {"<id>": "glass"}} when a guess is wrong ("that table is glass") or to make something tougher (stone) or weaker (glass); {"repair": "all"} or {"repair": [ids]} puts things back as they were ("fix everything", "repair the window").
- How much a thing takes comes from its material and size; an object's own health field (read_guide "items") overrides it. A thing with on_death "respawn" comes back whole after respawn_seconds.
- City buildings: a blast blows a ragged hole in the wall that grows with every hit (bigger explosives, bigger holes, but never a whole wall at once at the default strength); once most of a section's wall is gone on a floor, that section comes down from there up (its neighbours may follow). How a building fails depends on how it is built, how tall it is and where it was hit: most stay in place (only the blown façade peels off into the street, leaving the floors open; or it pancakes into its own footprint; or a soft lower storey crushes and it slumps a floor or two and stays, tilted a little), while tall slender towers hit on one side go over about half the time, medium ones about one in ten, squat and low ones not at all, toward the damaged side (it crushes a few floors and then tips over, a tall one breaking up as it falls; it leans and stays leaning, or comes to rest against a taller neighbour across the street until that one comes down; or, hit high up, its top slides off). What falls over crushes what it lands on (its loose rubble sinks away in seconds). Windows shatter easily. Repair puts them back.
- The world summary has a Destruction line (on or off, the strength when it is not the default, how many things are damaged or broken). The creator can also repair one thing in focus mode (Repair) or everything with /repair.
- Scripts: world.explode(position, radius, power) and entity.damage(amount) (read_guide "scripting"); damage rules and items keep working as before.`;
