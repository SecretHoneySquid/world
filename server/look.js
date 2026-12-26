// The assistant's eyes: a picture of part of the world, drawn by the creator's own browser.
//
// look asks one connected browser of the world's creator (the speaker, when they are the creator)
// to render a view offscreen with the renderer it already has (public/js/look.js) and send it back
// as a JPEG, in pieces small enough for the socket. The picture goes to the model as an image block
// in the tool result. It is bounded everywhere: a few looks per request and per minute, a timeout,
// a size cap and a JPEG check; with no creator online the tool says so and gives the layout as text.
//
//   server -> browser  { t: 'look', id, view: { mode, center, radius, ids, dir, elev, eye, labels } }
//   browser -> server  { t: 'look_result', id, i, n, data (base64 piece), info? } | { t: 'look_result', id, error }

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isCreator } from './scripts.js';
import { footprint, entityDims, corners, areaLayout, measureAsset, compassOf, roomAround } from './geometry.js';
import { zoneOf } from './zones.js';

export const LOOK = { perRequest: 3, perMinute: 8, timeoutMs: 25_000, maxBytes: 480_000, maxParts: 14, maxPart: 56_000, maxSide: 1600 };
const MODES = new Set(['top', 'perspective', 'player']);
const DIRS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0], 'north-east': [0.7071, -0.7071], 'north-west': [-0.7071, -0.7071], 'south-east': [0.7071, 0.7071], 'south-west': [-0.7071, 0.7071] };

const waiting = new Map(); // id -> { session, player, parts, n, chars, info, resolve, timer, poll }
const recent = new WeakMap(); // session -> [times]

/** The browser that draws: the speaker when they created the world, else any creator's browser that is online. */
function eyesFor(session, speaker) {
  const ok = (p) => p?.ws?.readyState === 1 && isCreator(session, p);
  if (speaker && ok(speaker)) return speaker;
  return [...session.players.values()].find(ok) ?? null;
}

/** What to look at: { center: [x, y, z], radius, ids, text } from the input, else what this request built. */
function target(world, input, req, speaker) {
  const at = input.at;
  let ids = [];
  let center = null;
  if (typeof at === 'string') ids = [at];
  else if (Array.isArray(at) && at.length && at.every((x) => typeof x === 'string')) ids = at;
  else if (Array.isArray(at) && (at.length === 2 || at.length === 3) && at.every(Number.isFinite)) center = at.length === 3 ? [at[0], at[2]] : [at[0], at[1]];
  else if (req?.touched?.size) ids = [...req.touched].filter((id) => world.entities.has(id)).slice(-60);
  else if (!req) ids = [...world.entities.values()].filter((e) => e.kind === 'object' && !e.template).map((e) => e.id).slice(0, 60); // the local endpoint: every object
  const missing = ids.filter((id) => !world.entities.has(id));
  if (missing.length) throw new Error(`look: no entity with id ${missing.join(', ')}.`);
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const grow = (x, y, z) => {
    lo = [Math.min(lo[0], x), Math.min(lo[1], y), Math.min(lo[2], z)];
    hi = [Math.max(hi[0], x), Math.max(hi[1], y), Math.max(hi[2], z)];
  };
  for (const id of ids) {
    const e = world.entities.get(id);
    if (e.kind === 'object') {
      const fp = footprint(world, e, entityDims(e));
      if (fp) for (const [x, z] of corners(fp)) grow(x, fp.y0, z), grow(x, fp.y1, z);
      else if (e.position) grow(e.position[0] - 1, e.position[1], e.position[2] - 1), grow(e.position[0] + 1, e.position[1] + 2, e.position[2] + 1);
    } else if (e.kind === 'scatter') grow(e.center[0] - e.radius, 0, e.center[1] - e.radius), grow(e.center[0] + e.radius, 0, e.center[1] + e.radius);
    else if (e.kind === 'city') {
      const W = e.blocks_x * ((e.block_size ?? 90) + (e.road_width ?? 16)), D = e.blocks_z * ((e.block_size ?? 90) + (e.road_width ?? 16));
      grow(e.center[0] - W / 2, 0, e.center[1] - D / 2), grow(e.center[0] + W / 2, 40, e.center[1] + D / 2);
    } else if (e.kind === 'terrain') grow((e.center?.[0] ?? 0) - e.size / 2, 0, (e.center?.[1] ?? 0) - e.size / 2), grow((e.center?.[0] ?? 0) + e.size / 2, 0, (e.center?.[1] ?? 0) + e.size / 2);
    else if (e.kind === 'water') grow(e.center[0] - e.size_x / 2, e.level, e.center[1] - e.size_z / 2), grow(e.center[0] + e.size_x / 2, e.level, e.center[1] + e.size_z / 2);
  }
  let radius = input.radius ?? null;
  let y;
  if (Number.isFinite(lo[0])) {
    center ??= [(lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2];
    radius ??= Math.max(2, 0.5 * Math.hypot(hi[0] - lo[0], hi[2] - lo[2]) * 1.08);
    y = (lo[1] + hi[1]) / 2;
  }
  if (!center) {
    const p = req?.aim ?? speaker?.p ?? [0, 0, 0];
    center = [p[0], p[2]];
  }
  radius = Math.min(Math.max(radius ?? 12, 1.5), 1500);
  y ??= zoneOf(world, center[0], center[1]).y ?? 0;
  // A room (built from parts, with walls) with things in it is looked at from inside, its ceiling
  // cut away from the top view; input.inside false looks at its outside.
  const room = input.inside === false ? null : roomAround(world, center[0], center[1]);
  const inside = (o) => o.kind === 'object' && o.id !== room.id && o.position && !o.template && roomAround(world, o.position[0], o.position[2])?.id === room.id;
  const inRoom = room && (input.inside === true || [...world.entities.values()].some(inside));
  return { center: [center[0], y, center[1]], radius, ids, room: inRoom ? room : null };
}

/** Where the camera looks from (perspective): a unit [x, z] from the center toward the camera. */
function direction(from, center, speaker) {
  if (typeof from === 'string' && DIRS[from]) return DIRS[from];
  if (Array.isArray(from) && from.length >= 2) {
    const p = from.length === 3 ? [from[0], from[2]] : from;
    const d = Math.hypot(p[0] - center[0], p[1] - center[2]);
    if (d > 0.5) return [(p[0] - center[0]) / d, (p[1] - center[2]) / d];
  }
  if (speaker?.p) {
    const d = Math.hypot(speaker.p[0] - center[0], speaker.p[2] - center[2]);
    if (d > 1 && d < 400) return [(speaker.p[0] - center[0]) / d, (speaker.p[2] - center[2]) / d];
  }
  return DIRS['south-east'];
}

const compassFrom = (dir) => compassOf((Math.atan2(dir[0], dir[1]) * 180) / Math.PI);

/** The width and height of a baseline JPEG, or null if it is not one. */
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const mk = buf[i + 1];
    if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

function finish(w, result) {
  if (!waiting.has(w.id)) return;
  waiting.delete(w.id);
  clearTimeout(w.timer);
  clearInterval(w.poll);
  w.resolve(result);
}

/** A piece of a picture (or an error) from a browser: session.js passes { t: 'look_result' } here. */
export function lookResult(session, player, msg) {
  const w = typeof msg?.id === 'string' ? waiting.get(msg.id) : null;
  if (!w || w.session !== session || w.player !== player) return;
  if (msg.error) return finish(w, { error: String(msg.error).slice(0, 200) });
  const { i, n, data } = msg;
  if (typeof data !== 'string' || data.length > LOOK.maxPart || !Number.isInteger(n) || n < 1 || n > LOOK.maxParts || !Number.isInteger(i) || i < 0 || i >= n || (w.n && w.n !== n)) return finish(w, { error: 'the browser sent a broken picture' });
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return finish(w, { error: 'the browser sent a broken picture' });
  w.n = n;
  if (w.parts[i] === undefined) w.chars += data.length;
  w.parts[i] = data;
  if (i === 0 && msg.info && typeof msg.info === 'object') w.info = msg.info;
  if (w.chars > (LOOK.maxBytes * 4) / 3 + 4) return finish(w, { error: 'the picture was too large' });
  if (w.parts.filter((x) => x !== undefined).length < n) return;
  const b64 = w.parts.join('');
  const buf = Buffer.from(b64, 'base64');
  const size = jpegSize(buf);
  if (!size || size.w > LOOK.maxSide || size.h > LOOK.maxSide || buf.length > LOOK.maxBytes) return finish(w, { error: 'the browser sent something that is not a JPEG of the right size' });
  finish(w, { data: b64, w: size.w, h: size.h, bytes: buf.length, info: w.info ?? {} });
}

/** Image tokens of a picture (the API's count: 28 px tiles). */
export const imageTokens = (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28);

const ids = (list, max = 20) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, max).map((x) => x.slice(0, 48)) : []);

/**
 * The look tool. Resolves to tool result content: [text, image] blocks, or a text when no picture
 * can be had. Throws (Error) with a message for the assistant on bad input or rate limits.
 */
export async function look(session, input, player, req = null) {
  const world = session.world;
  const mode = MODES.has(input.mode) ? input.mode : 'perspective';
  if (req) {
    req.looks = (req.looks ?? 0) + 1;
    if (req.looks > LOOK.perRequest) throw new Error(`look: at most ${LOOK.perRequest} looks per request. Finish with what you saw.`);
  }
  const now = Date.now();
  const times = (recent.get(session) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= LOOK.perMinute) throw new Error('look: too many looks in the last minute. Finish with what you have.');
  const speaker = player ?? req?.player ?? null;
  const t = target(world, input, req, speaker);
  // Models placed in this request may not be measured yet: footprints for the labels and the text.
  await Promise.all([...new Set(t.ids.map((id) => world.entities.get(id)?.asset).filter(Boolean))].map((a) => measureAsset(a).catch(() => null)));
  const dir = direction(input.from, t.center, speaker);
  const where = `[${Math.round(t.center[0])}, ${Math.round(t.center[2])}]`;
  const eyes = eyesFor(session, speaker);
  if (!eyes) {
    const layout = areaLayout(world, [t.center[0], t.center[2]], t.radius);
    return `No browser of the world's creator is connected, so no picture can be drawn. The layout within ${Math.round(t.radius)} m of ${where} in numbers instead: ${JSON.stringify(layout)}`;
  }
  times.push(now);
  recent.set(session, times);
  const view = {
    mode,
    center: t.center.map((v) => Math.round(v * 100) / 100),
    radius: Math.round(t.radius * 100) / 100,
    ids: t.ids.slice(0, 60),
    dir,
    elev: mode === 'top' ? 90 : Math.min(80, Math.max(5, input.elevation ?? 35)),
    labels: input.labels ?? true,
    room: t.room ? { x: t.room.x, z: t.room.z, hw: t.room.hw, hd: t.room.hd, yaw: t.room.yaw, floor: t.room.floor, cut: t.room.ceiling !== null ? t.room.ceiling - 0.03 : null } : null,
    eye: mode === 'player' && speaker?.p ? { p: speaker.p, yaw: speaker.yaw ?? 0, pitch: speaker.pitch ?? 0 } : null,
  };
  if (mode === 'player' && !view.eye) throw new Error('look: mode "player" needs a speaker.');
  const id = randomUUID().slice(0, 12);
  const t0 = performance.now();
  if (req) session.status('building', speaker, `taking a look · step ${req.steps ?? 1}`);
  const result = await new Promise((resolve) => {
    const w = { id, session, player: eyes, parts: [], n: 0, chars: 0, info: null, resolve };
    w.timer = setTimeout(() => finish(w, { error: 'the browser did not answer in time' }), LOOK.timeoutMs);
    w.poll = setInterval(() => !session.players.has(eyes.id) && finish(w, { error: 'the browser left' }), 1000);
    waiting.set(id, w);
    eyes.send({ t: 'look', id, view });
  });
  const ms = Math.round(performance.now() - t0);
  if (result.error) {
    const layout = areaLayout(world, [t.center[0], t.center[2]], t.radius);
    return `No picture: ${result.error}. The layout within ${Math.round(t.radius)} m of ${where} in numbers instead: ${JSON.stringify(layout)}`;
  }
  const info = result.info ?? {};
  const tokens = imageTokens(result.w, result.h);
  if (req?.metrics) (req.metrics.looks = (req.metrics.looks ?? 0) + 1), (req.metrics.lookTokens = (req.metrics.lookTokens ?? 0) + tokens);
  console.log(`[look] ${session.id} ${mode} ${where} r${Math.round(t.radius)}: ${result.w}x${result.h}, ${Math.round(result.bytes / 1024)} KB, ~${tokens} image tokens, ${ms} ms (${String(info.renderer ?? '?').slice(0, 20)})`);
  // WORLD_LOOK_DIR=<folder>: keep a copy of every picture the assistant took (for checking its work).
  if (process.env.WORLD_LOOK_DIR) fs.promises.writeFile(path.join(process.env.WORLD_LOOK_DIR, `${session.id}-${Date.now()}-${mode}.jpg`), Buffer.from(result.data, 'base64')).catch((err) => console.warn('[look] not saved:', err.message));
  const how =
    mode === 'top'
      ? `Top-down view of ${where}, ${Math.round(t.radius * 2)} m across: north is up, east is right${Number.isFinite(info.grid) ? `, grid lines every ${info.grid} m` : ''}${view.room?.cut ? ` (cut below the ceiling of ${t.room.id})` : ''}.`
      : mode === 'player'
        ? "The speaker's own view."
        : view.room
          ? `Inside ${t.room.id}, from its ${compassFrom(dir)} corner, looking across the room.`
          : `View of ${where} from the ${compassFrom(dir)}, ${view.elev} degrees above it.`;
  // (only ids of this world: the browser's list is not trusted text)
  const shown = ids(info.in_view, 40).filter((id) => world.entities.has(id));
  const loading = ids(info.loading).filter((id) => world.entities.has(id));
  const text = [
    how,
    view.labels ? 'Outlines and id labels mark the objects.' : '',
    shown.length ? `In view: ${shown.join(', ')}${(info.in_view?.length ?? 0) > shown.length ? ' and more' : ''}.` : '',
    loading.length ? `Still loading (not drawn): ${loading.join(', ')}.` : '',
    'Compare it with the request: sizes, spacing, overlaps, facing, things floating or sunk. Fix what is wrong with update_entity (or arrange again), then finish.',
  ].filter(Boolean).join(' ');
  return [
    { type: 'text', text },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: result.data } },
  ];
}
