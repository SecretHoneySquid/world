// Authoritative world state for one session, and the op format sent to clients.
//
// Ops (server -> client, also what the world applies to itself):
//   { kind: 'env', env, seconds }          partial environment change
//   { kind: 'upsert', entity }             create or replace an entity
//   { kind: 'remove', ids }
//   { kind: 'clear', resetEnv }
//   { kind: 'rules', rules }               the game rules (rules.js); each goes out with its `text`
//   { kind: 'vars', vars, pvars }          counters: shared, and per player name
//   { kind: 'game', game }                 fighting settings: pvp, player_health, respawn_seconds (equip.js)
//   { kind: 'script', name, script }       a script module (scripts.js): { source, description, params } or null = deleted
//   { kind: 'wscripts', list }             the world-level script instances: [{ name, params }]
//   { kind: 'access', edit, mature }       who may build: 'creator' | 'everyone'; mature content (adult
//                                          expressions and models) on or off, set by the creator
//   { kind: 'damage', set, ev, reset }     damage records (destruction.js, docs/destruction.md)
//   { kind: 'destruction', on, protect, mat }  destruction settings

import { citySummary } from './zones.js';
import { describeCharacter, isMatureExpression } from './characters.js';
import { DEV_ADULT } from './adult.js';
import { describeRule, rulesSummary } from './rules.js';
import { equipNote } from './equip.js';
import { scriptsSummary } from './scripts.js';
import { getProfile } from './profiles.js';
import { sizeNote } from './geometry.js';
import { loadDamage, applyDamageOp, forgetDamage, clearedDamage, damageSummary } from './destruction.js';

export const DEFAULT_ENV = Object.freeze({
  sky: 'gradient',
  sun_elevation: 35,
  sun_azimuth: 200,
  haze: 0.2,
  sunset_vividness: 1,
  clouds: 0,
  gradient_top: '#05060f',
  gradient_bottom: '#1a2140',
  stars: 0.6,
  fog_color: null,
  fog_density: 0.0003,
  sun_color: null,
  sun_intensity: null,
  ambient_color: null,
  ambient_intensity: null,
  grid: true,
  exposure: 1,
  glow: 1,
  player_abilities: null, // { fly, jump, jumps, speed, gravity } (set_player_abilities; public/js/control-spec.js)
});

const AUTO_FIELDS = ['fog_color', 'sun_color', 'sun_intensity', 'ambient_color', 'ambient_intensity', 'stars'];

/** An entity as clients get it without WORLD_DEV_ADULT=1 (adult.js): a mature face it kept is left out (neutral). */
function clientEntity(e) {
  if (!e?.character?.expression || !isMatureExpression(e.character.expression)) return e;
  const { expression, ...character } = e.character;
  return { ...e, character };
}

export class World {
  constructor(data) {
    this.env = { ...DEFAULT_ENV, ...(data?.env ?? {}) };
    this.entities = new Map((data?.entities ?? []).map((e) => [e.id, e]));
    this.revision = data?.revision ?? 0;
    this.profile = data?.profile ?? null; // setup-interview answers; null until set
    // Game rules (rules.js): the rules, shared counters, counters per player name, and the
    // once-per-game rules that have fired.
    this.rules = Array.isArray(data?.rules) ? data.rules : [];
    this.vars = data?.vars && typeof data.vars === 'object' ? data.vars : {};
    this.pvars = data?.pvars && typeof data.pvars === 'object' ? data.pvars : {};
    this.done = Array.isArray(data?.done) ? data.done : [];
    this.game = data?.game && typeof data.game === 'object' ? data.game : {}; // fighting settings: pvp, player_health, respawn_seconds (equip.js)
    // Scripting (scripts.js, docs/scripting.md): script modules by name, the world-level instances,
    // replicated script variables (g: shared, e: per entity; per-player ones live in the session),
    // the creator's stable client id and who may build.
    this.scripts = data?.scripts && typeof data.scripts === 'object' ? data.scripts : {};
    this.wscripts = Array.isArray(data?.wscripts) ? data.wscripts : [];
    this.svars = { g: data?.svars?.g ?? {}, e: data?.svars?.e ?? {} };
    this.creator = typeof data?.creator === 'string' ? data.creator : null;
    this.edit = data?.edit === 'everyone' ? 'everyone' : 'creator';
    // Mature content (set_world_access mature, the creator only): adult expressions on adult
    // characters (character-limits.js expressionGate) and adult catalog models. It only counts on a
    // server with WORLD_DEV_ADULT=1 (adult.js, the mature getter), and there it is on unless the
    // creator switched it off. Kept as saved: matureSet marks a choice the creator made (worlds saved
    // before it have only mature: false when nobody chose, which now means no choice).
    this.#mature = data?.matureSet === true ? data.mature === true : data?.mature === true ? true : null;
    // Destruction (destruction.js, docs/destruction.md): on / off, damage records, protected things, materials.
    this.damage = loadDamage(data?.damage);
  }

  toJSON() {
    return { env: this.env, entities: [...this.entities.values()], revision: this.revision, profile: this.profile, rules: this.rules, vars: this.vars, pvars: this.pvars, done: this.done, game: this.game, scripts: this.scripts, wscripts: this.wscripts, svars: this.svars, creator: this.creator, edit: this.edit, mature: this.#mature === true, ...(this.#mature !== null ? { matureSet: true } : {}), damage: this.damage };
  }

  #mature = null; // the creator's mature-content choice as saved (toJSON): true, false, or null (none made)

  /** Mature content, on a server with WORLD_DEV_ADULT=1 only (adult.js): on unless the creator switched it off. Without it the choice is kept but reads off. */
  get mature() {
    return DEV_ADULT && this.#mature !== false;
  }

  /** Whether mature content can be switched on here at all (WORLD_DEV_ADULT=1, adult.js). */
  get matureAllowed() {
    return DEV_ADULT;
  }

  /**
   * What clients get of the world (session.js welcome; view: the welcome's world). Without
   * WORLD_DEV_ADULT=1: mature content off, and a mature face kept from before (a character's
   * expression, a script's entity.expression) taken out, so it shows neutral. Nothing is changed in
   * the world itself.
   */
  forClients(view) {
    if (DEV_ADULT) return view;
    const e = Object.fromEntries(Object.entries(view.svars?.e ?? {}).map(([id, bag]) => [id, bag?.['#face'] && isMatureExpression(bag['#face']) ? Object.fromEntries(Object.entries(bag).filter(([k]) => k !== '#face')) : bag]));
    return { ...view, mature: false, entities: (view.entities ?? []).map(clientEntity), ...(view.svars ? { svars: { ...view.svars, e } } : {}) };
  }

  /** The rules as clients get them: each with its sentence in plain words. */
  rulesOut() {
    return this.rules.map((r) => ({ ...r, text: describeRule(r, this) }));
  }

  /** Applies an op and returns it (normalized) for broadcasting. */
  apply(op) {
    this.revision++;
    switch (op.kind) {
      case 'env': {
        const { transition_seconds, ...rest } = op.env;
        // Lighting colors, fog color and stars follow the sky automatically
        // unless they are set in the same call as a sky or sun change.
        if ('sky' in rest || 'sun_elevation' in rest) {
          for (const k of AUTO_FIELDS) if (!(k in rest)) rest[k] = null;
        }
        for (const [k, v] of Object.entries(rest)) if (v !== undefined) this.env[k] = v;
        return { kind: 'env', env: rest, seconds: transition_seconds ?? 3 };
      }
      case 'upsert':
        this.entities.set(op.entity.id, op.entity);
        return DEV_ADULT ? op : { ...op, entity: clientEntity(op.entity) }; // (forClients)
      case 'remove':
        for (const id of op.ids) this.entities.delete(id);
        forgetDamage(this, op.ids);
        return op;
      case 'profile':
        this.profile = op.replace ? { ...op.profile } : { ...(this.profile ?? {}), ...op.profile };
        return { kind: 'profile', profile: this.profile };
      case 'rules':
        this.rules = op.rules.map(({ text, ...r }) => r);
        this.done = this.done.filter((id) => this.rules.some((r) => r.id === id));
        return { kind: 'rules', rules: this.rulesOut() };
      case 'game':
        this.game = { ...op.game };
        return { kind: 'game', game: this.game };
      case 'vars':
        this.vars = op.vars;
        this.pvars = op.pvars;
        return { kind: 'vars', vars: this.vars, pvars: this.pvars };
      case 'script':
        if (op.script) this.scripts[op.name] = op.script;
        else {
          delete this.scripts[op.name];
          this.wscripts = this.wscripts.filter((w) => w.name !== op.name);
        }
        return op;
      case 'wscripts':
        this.wscripts = op.list;
        return op;
      case 'access':
        if (op.edit !== undefined) this.edit = op.edit === 'everyone' ? 'everyone' : 'creator';
        if (op.mature !== undefined && DEV_ADULT) this.#mature = op.mature === true; // (refused before this without WORLD_DEV_ADULT=1)
        return { kind: 'access', edit: this.edit, mature: this.mature };
      case 'clear':
        this.wscripts = [];
        this.svars = { g: {}, e: {} };
        this.entities.clear();
        this.rules = [];
        this.vars = {};
        this.pvars = {};
        this.done = [];
        this.game = {};
        this.damage = clearedDamage(this);
        if (op.resetEnv) this.env = { ...DEFAULT_ENV };
        return op;
      case 'damage':
      case 'destruction':
        return applyDamageOp(this, op);
      default:
        throw new Error(`unknown op ${op.kind}`);
    }
  }

  /**
   * Compact text the assistant sees at the start of each turn. near: the speaker's position. Small
   * worlds list every object; big ones list the objects nearest the speaker and group the rest by
   * model (with their ids), and only a few characters get their full look: get_entities has the
   * rest. interior: the request is about a room (stricter cost warnings).
   */
  summary({ near = null, interior = false } = {}) {
    // Gradient colors only matter with the gradient sky.
    const env = Object.fromEntries(Object.entries(this.env).filter(([k, v]) => v !== null && !(this.env.sky !== 'gradient' && k.startsWith('gradient_'))));
    const lines = [
      this.profile && !this.profile.skipped
        ? `Style profile: ${JSON.stringify(this.profile)}`
        : 'Style profile: none set (the creator skipped setup); infer the style from requests.',
      `Environment: ${JSON.stringify(env)}`,
    ];
    if (this.entities.size === 0) lines.push('Entities: none (empty void).');
    else {
      lines.push(`Entities (${this.entities.size}):`);
      const objects = [];
      for (const e of this.entities.values()) {
        if (e.kind === 'object') {
          objects.push(e);
          continue;
        }
        lines.push(`- ${describe(e)}`);
        if (e.kind === 'city') lines.push(citySummary(this, e));
      }
      const far = (e) => (near && e.position ? Math.hypot(e.position[0] - near[0], e.position[2] - near[2]) : 0);
      const nearest = [...objects].sort((a, b) => far(a) - far(b));
      const listed = new Set(objects.length <= SUMMARY_ALL_OBJECTS ? objects : nearest.slice(0, SUMMARY_NEAREST_OBJECTS));
      const chars = nearest.filter((e) => e.character);
      const looks = new Set(chars.length <= SUMMARY_CHARACTER_LOOKS ? chars : chars.slice(0, SUMMARY_CHARACTER_LOOKS - 2));
      for (const e of objects) if (listed.has(e)) lines.push(`- ${describe(e, { look: looks.has(e) })}`);
      const rest = nearest.filter((e) => !listed.has(e));
      if (rest.length) {
        lines.push(`Farther objects (${rest.length}), grouped by model (get_entities for details):`);
        const groups = new Map();
        for (const e of rest) {
          const key = e.character ? 'characters' : e.asset ? `asset ${e.asset}` : e.prefab ? `prefab ${e.prefab}` : 'built from parts';
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(e);
        }
        const ids = (list, max) => list.slice(0, max).map((e) => e.id).join(', ') + (list.length > max ? ` and ${list.length - max} more` : '');
        const single = [];
        for (const [key, list] of groups) {
          if (list.length === 1 && key !== 'characters') {
            single.push(list[0]);
            continue;
          }
          const at = list.filter((e) => e.position);
          const cx = at.reduce((n, e) => n + e.position[0], 0) / (at.length || 1);
          const cz = at.reduce((n, e) => n + e.position[2], 0) / (at.length || 1);
          lines.push(`- ${list.length}x ${key}, around [${Math.round(cx)},${Math.round(cz)}]: ${ids(list, 30)}`);
        }
        if (single.length) lines.push(`- ${single.length} single objects, nearest first: ${ids(single, 60)}`);
      }
    }
    lines.push(...rulesSummary(this));
    lines.push(...scriptsSummary(this));
    if (this.game.pvp) lines.push('Game: pvp is on (players can hurt each other).');
    const dmg = damageSummary(this);
    if (dmg) lines.push(dmg);
    if (this.entities.size) lines.push(this.cost({ interior }));
    return lines.join('\n');
  }

  /**
   * A cheap estimate of how heavy the world is to draw, for the assistant: counts, and triangles
   * from the measured model profiles (data/profiles.json) where known, rough figures otherwise.
   * Says so when the world is heavy for its scope (stricter for an interior).
   */
  cost({ interior = false } = {}) {
    let objects = 0, models = 0, characters = 0, parts = 0, instances = 0, lights = 0, tris = 0, unmeasured = 0, ground = 0, cities = 0;
    for (const e of this.entities.values()) {
      if (e.template) continue;
      if (e.kind === 'object') {
        objects++;
        if (e.light) lights++;
        if (e.character) {
          characters++;
          tris += TRIS.character;
        } else if (e.asset) {
          models++;
          const t = getProfile(e.asset)?.tris;
          if (t) tris += t;
          else unmeasured++;
        } else if (e.prefab) tris += TRIS.prefab;
        else {
          parts += e.parts?.length ?? 0;
          tris += (e.parts?.length ?? 0) * TRIS.part;
        }
      } else if (e.kind === 'scatter') {
        instances += e.count ?? 0;
        const t = e.asset ? getProfile(e.asset)?.tris : TRIS.prefab;
        if (t) tris += t * (e.count ?? 0);
        else unmeasured++;
      } else if (e.kind === 'terrain') {
        ground = Math.max(ground, e.size ?? 0);
        tris += 2 * (e.resolution ?? 128) ** 2;
      } else if (e.kind === 'city') cities++;
    }
    const heavy = [];
    if (interior && ground > 250) heavy.push(`ground ${ground} m wide (the view from a room needs about 120 m)`);
    if (interior && instances > 150) heavy.push(`${instances} scattered things (the view from a window needs a few trees at most)`);
    if (interior && lights > 8) heavy.push(`${lights} lights (two or three per room)`);
    if (!interior && lights > 12) heavy.push(`${lights} lights`);
    if (instances > 5000) heavy.push(`${instances} scattered things`);
    if (tris > 3_000_000) heavy.push('very many triangles');
    const mtris = tris >= 1e6 ? `${(tris / 1e6).toFixed(1)}M` : `${Math.max(1, Math.round(tris / 1000))}k`;
    return (
      `Cost: ${objects} objects (${models} models, ${characters} characters, ${parts} parts), ${instances} scattered, ${lights} lights` +
      `${ground ? `, ground ${ground} m` : ''}${cities ? `, ${cities} cities` : ''}; about ${mtris} triangles${unmeasured ? ` plus ${unmeasured} models not measured yet` : ''}.` +
      (heavy.length ? ` Heavy for ${interior ? 'an interior' : 'one world'}: ${heavy.join('; ')}. Add no more of these; offer to thin them out.` : '')
    );
  }
}

// summary(): every object is listed in worlds up to this size; beyond, the nearest ones.
const SUMMARY_ALL_OBJECTS = 40;
const SUMMARY_NEAREST_OBJECTS = 30;
const SUMMARY_CHARACTER_LOOKS = 6; // characters whose whole look (modifiers, clothes) is listed
// cost(): rough triangles where no measured profile is known.
const TRIS = { character: 30_000, prefab: 400, part: 150 };

const r = (n) => Math.round(n * 10) / 10;
const xyz = (p) => (p ? `[${p.map(r).join(',')}]` : '');

function describe(e, { look = true } = {}) {
  const name = e.name ? ` "${e.name}"` : '';
  switch (e.kind) {
    case 'terrain': {
      const feats = (e.features ?? []).map((f) => `${f.type}@${xyz(f.at)}${f.to ? '->' + xyz(f.to) : ''} r${r(f.radius)} h${r(f.height)}`);
      return `${e.id} (terrain${name}) center ${xyz(e.center ?? [0, 0])} size ${e.size} palette ${e.palette ?? 'alpine'} base ${e.base_height ?? 0}; features: ${feats.join('; ') || 'none'}`;
    }
    case 'city': {
      const bs = e.block_size ?? 90, rw = e.road_width ?? 16;
      const w = Math.round(e.blocks_x * (bs + rw) + rw), d = Math.round(e.blocks_z * (bs + rw) + rw);
      return `${e.id} (city${name}) center ${xyz(e.center)}, ${e.blocks_x}x${e.blocks_z} blocks, footprint ${w}x${d} m, floors ${e.floors_min ?? 3}-${e.floors_max ?? 14}, ${e.district ?? 'mixed'}, ${e.look ?? 'realistic'}`;
    }
    case 'water':
      return `${e.id} (water${name}) center ${xyz(e.center)} size ${e.size_x ?? e.size?.[0]}x${e.size_z ?? e.size?.[1]} level ${e.level}`;
    case 'scatter':
      return `${e.id} (scatter${name}) ${e.count}x ${e.asset ?? e.prefab} around ${xyz(e.center)} r${r(e.radius)}${e.altitude !== undefined ? ` at altitude ${e.altitude}` : ''}`;
    case 'object': {
      const what = e.character
        ? look
          ? describeCharacter(e.character)
          : `character (base ${e.character.base ?? 'john'}; look: get_entities)`
        : e.asset
          ? `asset ${e.asset}`
          : e.prefab
            ? `prefab ${e.prefab}`
            : `${e.parts?.length ?? 0} parts`;
      const extra = [e.light ? 'light' : '', e.animation ? `anim ${e.animation.type}` : '', e.interact?.type === 'mover' ? 'mover' : '', e.template ? 'hidden template for spawning' : '', e.spawned ? 'spawned by a rule' : '', e.state?.gone ? 'hidden by a rule' : '', equipNote(e), e.scripts?.length ? `scripts: ${e.scripts.map((x) => x.name).join(', ')}` : ''].filter(Boolean).join(', ');
      const size = e.template ? '' : sizeNote(e); // w x d x h in meters (geometry.js)
      return `${e.id} (object${name}) ${what} at ${xyz(e.position)}${e.rotation_y ? ` turned ${Math.round(e.rotation_y)}` : ''}${e.scale && e.scale !== 1 ? ` scale ${e.scale}` : ''}${size ? ` size ${size}` : ''}${extra ? `; ${extra}` : ''}`;
    }
    default:
      return `${e.id} (${e.kind})`;
  }
}
