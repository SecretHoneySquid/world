// Focus mode: "focus mode, bench in front of me" (or F) highlights a thing and opens a
// panel to restyle or swap it live. Edits go to the server as update_entity calls, so
// every player sees them and they are saved with the world.
//
// What can be focused: city buildings (restyle: style, walls, windows, ground floor,
// floors, balconies, awnings), city streets (road and sidewalk surfaces), city street
// props (swap the model for every lamp / bench / car... in that city, or just one),
// walking people and moving cars (the highlight follows them), and standalone objects
// and scatters (swap the model, size, rotation).

import * as THREE from 'three';
import { BUILDING_STYLES, WINDOW_TYPES, GROUND_TYPES, WALL_TEXTURES, ROAD_SURFACES, SIDEWALK_SURFACES, textureThumb } from './city-styles.js';
import { CURB_H } from './city-layout.js';
import { PROP_KINDS } from './city.js';
import { zoneAt } from './zones.js';
import { detachId } from './ids.js';
import { sketchfabMeta, instantiateModel } from './assets.js';
import { libraryClips, resolveAnim } from './anims.js';
import { interactPanel } from './interact.js';
import { characterData, resolveSpec } from './character.js';
import { characterEditor } from './character-panel.js';
import { hooks } from './interact-api.js';
import { isTyping } from './controls.js';
import { PlaceMode } from './focus-move.js';
import { PoseEditor } from './pose-editor.js';
import { AnimEditor } from './anim-editor.js';
import { nowBar, ownClipList, myAnimations, libraryRow } from './anim-lib-ui.js';
import { onAnimLibChange } from './anim-lib.js';
import { resolvePose } from './posing.js';
import { tiltOf, yawOf, entityQuaternion, isTilted } from './pose.js';
import { strengthControl } from './destruct-panel.js';
import { SOFT_ON, softStrength, setSoftStrength } from './soft.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};

// Words people use for each kind of thing.
const WORDS = [
  ['traffic', /\b((driving|moving) (cars?|vehicles?)|traffic)\b/i],
  ['walker', /\b((walking|moving) (people|persons?|guys?|man|men|woman|women|pedestrians?|ones?)|walkers?)\b/i],
  ['building', /\b(house|houses|building|buildings|home|shop|store|tower|apartment|facade|office|block)\b/i],
  ['street', /\b(street|streets|road|roads|sidewalk|pavement|asphalt|crosswalk)\b/i],
  ['lamp', /\b(lamps?|streetlights?|street lights?|lights?|lantern)\b/i],
  ['bench', /\b(bench|benches|seat|seats)\b/i],
  ['bin', /\b(bins?|trash|garbage|rubbish|can)\b/i],
  ['hydrant', /\bhydrants?\b/i],
  ['car', /\b(cars?|vehicles?|auto|automobile|taxi)\b/i],
  ['tree', /\btrees?\b/i],
  ['shrub', /\b(bush|bushes|shrubs?|plants?)\b/i],
  ['person', /\b(person|people|man|woman|pedestrians?|guy|girl)\b/i],
  ['manhole', /\bmanholes?\b/i],
];
const SEARCH_FOR = { walker: 'walking person', traffic: 'car', lamp: 'street lamp', bench: 'bench', bin: 'trash bin', hydrant: 'fire hydrant', car: 'car', tree: 'tree', shrub: 'bush', person: 'standing person', manhole: 'manhole' };
const DEFAULT_HEIGHT = { walker: 1.75, traffic: 1.5, lamp: 4.5, bench: 0.9, bin: 1, hydrant: 0.8, car: 1.5, tree: 10, shrub: 1.3, person: 1.75, manhole: 0.08 };

// What a city uses when no surface is set (keep in step with city.js).
const DEFAULT_SURFACE = { road: 'ph:clean_asphalt', sidewalk: 'ph:concrete_pavers' };
// Nudge step of the Place buttons, the arrow keys and PgUp / PgDn (remembered); Shift: the next finer step.
const NUDGE_STEPS = [[0.01, '1 cm'], [0.05, '5 cm'], [0.25, '25 cm'], [1, '1 m']];
const nudgeStep = () => {
  const v = +localStorage.getItem('world.nudgeStep');
  return NUDGE_STEPS.some(([s]) => s === v) ? v : 0.05;
};
const D2R_F = Math.PI / 180;
const finerStep = (s) => NUDGE_STEPS[Math.max(0, NUDGE_STEPS.findIndex(([x]) => x === s) - 1)][0];
const stepLabel = (s) => NUDGE_STEPS.find(([x]) => x === s)?.[1] ?? `${Math.round(s * 100)} cm`;

// Movement presets (the same as the creature panel's).
const MOVES = {
  none: { type: 'none' },
  wander: { type: 'wander', radius: 10, speed: 1.4 },
  run: { type: 'wander', radius: 18, speed: 5.5 },
  follow: { type: 'follow', target: 'speaker', speed: 3.5 },
};

// City props "Move" can turn into objects of their own first (server/session.js 'detach'), and
// what those objects are called. Manholes stay in the street.
const MOVABLE_PROPS = new Set(['lamp', 'bin', 'hydrant', 'bench', 'shrub', 'tree', 'person', 'car', 'walker', 'traffic']);
const STREET_FURNITURE = new Set(['lamp', 'bin', 'hydrant', 'bench', 'shrub', 'tree']); // sized as drawn when detached
const DETACHED_NAME = { walker: 'pedestrian', person: 'pedestrian', traffic: 'parked car', car: 'parked car', lamp: 'street lamp', bin: 'trash bin', hydrant: 'fire hydrant', bench: 'bench', shrub: 'shrub', tree: 'tree' };

// Quick picks of the animation registry (server/anims.js animPicks: idle, walk, wave, sit, dances).
let picks = null;
const animPicks = () => (picks ??= fetch('/api/anims/picks').then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))).catch(() => ((picks = null), [])));
const clipTitle = (p) => `${p.name} · ${p.seconds} s · ${p.loop ? 'loops' : 'plays once'} · ${p.library}`;
onAnimLibChange(() => (picks = null)); // (one's own clips changed: anim-lib.js)

export function kindOfText(text) {
  for (const [k, re] of WORDS) if (re.test(text)) return k;
  return null;
}

// A city walker / car / standing person turned into its own object (ids.js detachId):
// which kind it was, or null.
const detachedProp = (id) => /__(walker|traffic|person)_\d+$/.exec(id ?? '')?.[1] ?? null;

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const modelNames = new Map(); // Sketchfab asset -> the model's real name, once looked up

// Words in model names that say nothing about what the thing is.
const NOISE = /\b(free|animated|animation|anim|rigged|low ?poly|lowpoly|high ?poly|model|models|game ?ready|pbr|3d|scan|scanned|photogrammetry|realistic|stylized|version|v\d+|fbx|glb|gltf|obj|by|the|and|with)\b/gi;

/**
 * Readable words of a library id that carries a name: "ph:wooden_table" -> "wooden table",
 * "pk:kit/props/barrel_small" -> "barrel small", "pk:kit/props#crate" -> "crate"; else null.
 */
function assetWords(asset) {
  if (!asset || !/^(ph|pk):/.test(asset)) return null;
  const [base, node] = asset.slice(3).split('#');
  return (node ?? base.split('/').pop()).replace(/\.gltf$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').trim().toLowerCase();
}

/** A search query from a model name ("Alien Animal - Animated, Free" -> "alien animal"), else its tags. */
function searchWords(name, tags = []) {
  const words = (name ?? '')
    .replace(/^(ph|sf):/, '')
    .replace(/[^\p{L}]+/gu, ' ')
    .replace(NOISE, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .slice(0, 4);
  if (words.length) return words.join(' ');
  return tags.slice(0, 3).join(' ') || 'object';
}

export class Focus {
  constructor({ scene, camera, entities, send, notify, controls }) {
    this.scene = scene;
    this.camera = camera;
    this.entities = entities;
    this.send = send;
    this.notify = notify;
    this.controls = controls;
    this.target = null;
    this.scope = 'one';
    this.choices = [];
    this.choiceIndex = 0;
    this.time = 0;
    this.pending = null; // a detach under way: { id, source (the target it came from), until }
    this.renders = 0; // render counter: an older panel render still waiting gives up
    this.aliases = new Map(); // asset -> Promise<Map(alias clip name -> clip it copies)>
    this.paused = new Map(); // entity id -> the behavior an animation stopped (Stop brings it back)
    this.nudged = null; // arrow / height nudges not echoed yet: { id, pos, at }
    // "Move": the object follows the crosshair (focus-move.js). Its keys are taken before ours.
    this.place = new PlaceMode({ camera, entities, controls, notify });
    // "Pose" (pose-editor.js): handles and sliders on a humanoid. Shared with player.js (your
    // own avatar's Pose) through hooks.poser.
    this.poser = hooks.poser = new PoseEditor({ scene, camera, controls, notify, send });
    // "Animate" (anim-editor.js): a timeline of keys posed like Pose, or a clip trimmed, retimed,
    // looped, mirrored and adjusted. Made before the key listeners below: its keys come first.
    this.animator = new AnimEditor({ scene, camera, controls, notify, send });

    this.box = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: '#7fefff', transparent: true, depthTest: false }),
    );
    this.box.renderOrder = 10;
    this.box.visible = false;
    scene.add(this.box);

    $('f-close').addEventListener('click', () => this.close());
    $('f-done').addEventListener('click', () => this.close());
    $('f-prev').addEventListener('click', () => this.step(-1));
    $('f-next').addEventListener('click', () => this.step(1));
    $('f-keep').addEventListener('click', () => this.keep());
    for (const b of document.querySelectorAll('#focus button')) b.addEventListener('click', () => b.blur());
    // Arrow keys and PgUp / PgDn nudge a focused object (before the walking keys see them).
    addEventListener('keydown', (e) => this.#nudgeKey(e), true);
    addEventListener('keydown', (e) => {
      if (!this.target || ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      if (e.code === 'Escape') this.close();
      else if (e.code === 'ArrowRight') this.step(1);
      else if (e.code === 'ArrowLeft') this.step(-1);
    });
  }

  get open() {
    return !!this.target;
  }

  // ---- picking -----------------------------------------------------------

  /** Focus what is under the crosshair, or the nearest thing of a kind in front of the player. */
  focus(words = '') {
    if (this.place.active) this.place.cancel();
    if (this.poser.busy && this.poser.target?.id !== 'me') this.poser.stop();
    if (this.animator.busy) this.animator.close();
    this.pending = null; // a new focus wins over a detached one still on its way
    // Voice transcripts come with punctuation ("Focus mode. Alien."): keep only words.
    words = words.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
    const kind = kindOfText(words);
    const label = words.replace(/\b(in front of me|in front|here|there|this|that|the|a|an|please)\b/gi, '').trim();
    const t = this.#pick(kind, label);
    if (!t) {
      this.notify(kind ? `I can't see a ${kind} in front of you.` : 'Nothing to focus there. Look at something and press F.');
      return;
    }
    this.target = t;
    this.scope = 'one';
    this.choicesFor = null;
    this.originalStyle = t.type === 'building' ? this.#building()?.style : null;
    document.exitPointerLock?.();
    this.#render();
    $('focus').classList.remove('hidden');
  }

  close() {
    const moving = !!this.place.active;
    if (this.poser.busy && this.poser.target?.id !== 'me') this.poser.stop(); // (changes not applied are dropped)
    if (this.animator.busy) this.animator.close(); // (the draft is kept for this page)
    this.target = null;
    if (moving) this.place.cancel(); // (with no target its end leaves the panel closed)
    this.pending = null;
    this.box.visible = false;
    $('focus').classList.add('hidden');
  }

  /** May this player build here: the creator, or anyone in a world open to everyone (scripts.js has the flags). */
  #canEdit() {
    const s = hooks.scripts;
    return !s || !!s.creator || s.edit === 'everyone';
  }

  #pick(kind, label) {
    const cam = this.camera.position;
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    const ray = new THREE.Ray(cam.clone(), dir);
    const hitPoint = new THREE.Vector3();
    const cands = [];
    const add = (c) => {
      const center = c.box.getCenter(new THREE.Vector3());
      const hit = ray.intersectBox(c.pickBox ?? c.box, hitPoint);
      c.dist = hit ? hit.distanceTo(cam) : null;
      const to = center.clone().sub(cam);
      c.range = to.length();
      c.angle = to.normalize().angleTo(dir);
      cands.push(c);
    };

    for (const v of this.entities.views.values()) {
      if (v.kind === 'city' && v.layout) {
        for (const blk of v.layout.blocks) {
          for (const b of blk.buildings) {
            const top = v.y0 + CURB_H + b.height + (b.tower ? 4.5 : 1);
            add({ type: 'building', view: v, key: b.key, kind: 'building', label: BUILDING_STYLES[b.style].label, box: new THREE.Box3(new THREE.Vector3(b.x1, v.y0, b.z1), new THREE.Vector3(b.x2, top, b.z2)) });
          }
        }
        for (const ps of v.propSets ?? []) {
          // Placements come from the layout, so props can be focused even before their model loads.
          const h = DEFAULT_HEIGHT[ps.kind] ?? 2;
          const size = ps.size ? ps.size.clone().multiplyScalar(ps.spec.scale ?? 1) : new THREE.Vector3(h * 0.4, h, h * 0.4);
          const near = ps.placements.filter((p) => (p.pos.x - cam.x) ** 2 + (p.pos.z - cam.z) ** 2 < 170 ** 2);
          for (const p of near.slice(0, 300)) {
            const half = new THREE.Vector3(Math.max(size.x, size.z) / 2 + 0.2, 0, Math.max(size.x, size.z) / 2 + 0.2);
            add({ type: 'city_prop', view: v, kind: ps.kind, prop: ps.kind, idx: p.idx, asset: ps.spec.asset, height: ps.spec.height ?? DEFAULT_HEIGHT[ps.kind], drawn: ps.size ? +size.y.toFixed(2) : null, heading:Math.atan2(p.m.elements[8], p.m.elements[10]), yaw: ps.spec.load?.yaw ?? 0, label: PROP_KINDS[ps.kind]?.label ?? ps.kind, propSet: ps, box: new THREE.Box3(p.pos.clone().sub(half), p.pos.clone().add(half).setY(p.pos.y + size.y + 0.1)) });
          }
        }
        // Walking people and driving cars: where they are right now.
        for (const m of v.movers?.candidates() ?? []) {
          const half = new THREE.Vector3(m.size.x / 2 + 0.15, 0, m.size.z / 2 + 0.15);
          const walker = m.prop === 'walker';
          add({ type: 'city_prop', moving: true, view: v, kind: walker ? 'person' : 'car', prop: m.prop, idx: m.idx, asset: m.asset, height: m.height, yaw: m.yaw ?? 0, pickBox: new THREE.Box3(m.pos.clone().sub(half).addScalar(-0.5), m.pos.clone().add(half).addScalar(0.5).setY(m.pos.y + m.size.y + 0.3)), label: walker ? 'Walking person' : 'Moving car', box: new THREE.Box3(m.pos.clone().sub(half), m.pos.clone().add(half).setY(m.pos.y + m.size.y + 0.1)) });
        }
      } else if (v.kind === 'object') {
        const box = new THREE.Box3().setFromObject(v.object);
        const words = `${this.#entityLabel(v.entity)} ${(v.entity.tags ?? []).join(' ')}`;
        // Moving creatures are hard to aim at: a roomier box for the crosshair.
        const moving = v.entity.behavior && v.entity.behavior.type !== 'none';
        if (!box.isEmpty()) add({ type: 'object', view: v, kind: kindOfText(words) ?? 'object', label: this.#entityLabel(v.entity), words: words.toLowerCase(), box, ...(moving ? { pickBox: box.clone().expandByVector(new THREE.Vector3(0.8, 0.4, 0.8)) } : {}) });
      } else if (v.kind === 'scatter' && !v.entity.altitude) {
        for (const it of (v.instances ?? []).slice(0, 3000)) {
          const r = 1.5 * it.s;
          if ((it.x - cam.x) ** 2 + (it.z - cam.z) ** 2 > 160 ** 2) continue;
          add({ type: 'scatter', view: v, kind: kindOfText(this.#entityLabel(v.entity)) ?? 'scatter', label: this.#entityLabel(v.entity), box: new THREE.Box3(new THREE.Vector3(it.x - r, it.y, it.z - r), new THREE.Vector3(it.x + r, it.y + 4 * it.s, it.z + r)) });
        }
      }
    }

    if (kind === 'street') return this.#street(ray);
    if (!kind && label) {
      // A word we have no category for ("dog", "elk", "statue"): match names and library
      // tags; otherwise take the nearest thing in front of the player.
      const terms = label.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const loose = cands.filter((c) => c.type === 'object' || c.type === 'scatter');
      const named = loose.filter((c) => terms.some((w) => (c.words ?? c.label.toLowerCase()).includes(w)));
      const pool = (named.length ? named : loose).filter((c) => c.range < (named.length ? 160 : 120) && (c.dist !== null || c.angle < (named.length ? 1.2 : 0.7)));
      pool.sort((a, b) => (a.dist ?? a.range + a.angle * 40) - (b.dist ?? b.range + b.angle * 40));
      if (pool.length) return pool[0];
    }
    if (!kind) {
      // Exactly what is under the crosshair.
      const hits = cands.filter((c) => c.dist !== null).sort((a, b) => a.dist - b.dist);
      if (hits.length) return hits[0];
      return this.#street(ray);
    }
    const wanted = cands.filter((c) => c.kind === kind || c.prop === kind || (c.type !== 'building' && c.type !== 'city_prop' && label && c.label.toLowerCase().includes(label.toLowerCase())));
    const visible = wanted.filter((c) => c.range < 180 && (c.dist !== null || c.angle < 0.6));
    visible.sort((a, b) => (a.dist ?? a.range + a.angle * 60) - (b.dist ?? b.range + b.angle * 60));
    return visible[0] ?? null;
  }

  #street(ray) {
    const ctx = this.entities.zoneCtx();
    for (let d = 1; d < 400; d += 1 + d * 0.02) {
      const p = ray.at(d, new THREE.Vector3());
      const f = zoneAt(ctx, p.x, p.z);
      if (p.y > f.y + 0.05) continue;
      const v = f.id && this.entities.views.get(f.id);
      if (v?.kind !== 'city') return null;
      const part = f.zone === 'sidewalk' || f.zone === 'plaza' ? 'sidewalk' : 'road';
      return { type: 'street', view: v, kind: 'street', part, label: part === 'road' ? 'Streets' : 'Sidewalks', box: new THREE.Box3(new THREE.Vector3(p.x - 4, f.y, p.z - 4), new THREE.Vector3(p.x + 4, f.y + 0.3, p.z + 4)) };
    }
    return null;
  }

  /** A readable name: never a raw library id (the panel looks up a model's real name). */
  #entityLabel(e) {
    if (e.name) return e.name;
    if (e.character) return e.character.base === 'jane' ? 'Jane Doe' : 'John Doe';
    if (e.asset) return modelNames.get(e.asset) ?? (assetWords(e.asset) ? capitalize(assetWords(e.asset)) : 'Model');
    return e.prefab ?? e.id;
  }

  // ---- current state -------------------------------------------------------

  #entity() {
    return this.entities.views.get(this.target.view.entity.id)?.entity ?? this.target.view.entity;
  }

  #building() {
    const v = this.entities.views.get(this.target.view.entity.id);
    for (const blk of v?.layout?.blocks ?? []) for (const b of blk.buildings) if (b.key === this.target.key) return b;
    return null;
  }

  // ---- edits -------------------------------------------------------------

  #edit(set) {
    this.send({ t: 'edit', id: this.target.view.entity.id, set });
  }

  /** Change fields of the focused building (or every building of the same style). */
  #editBuilding(fields) {
    const e = this.#entity();
    const v = this.entities.views.get(e.id);
    const keys = [];
    for (const blk of v.layout.blocks) for (const b of blk.buildings) if (b.key === this.target.key || (this.scope === 'all' && b.style === this.originalStyle)) keys.push(b.key);
    const overrides = { ...(e.overrides ?? {}) };
    for (const k of keys) {
      const prev = fields.style ? {} : overrides[k] ?? {}; // a new style starts from its own defaults
      overrides[k] = { ...prev, ...(fields.style && overrides[k]?.floors ? { floors: overrides[k].floors } : {}), ...fields };
    }
    this.#edit({ overrides });
  }

  step(delta) {
    if (!this.target) return;
    const t = this.target;
    if (t.type === 'building') {
      const ids = Object.keys(BUILDING_STYLES);
      const cur = this.#building()?.style;
      this.#editBuilding({ style: ids[(ids.indexOf(cur) + delta + ids.length) % ids.length] });
    } else if (t.type === 'street') {
      const list = Object.keys(t.part === 'road' ? ROAD_SURFACES : SIDEWALK_SURFACES);
      const e = this.#entity();
      const cur = e.surfaces?.[t.part] ?? DEFAULT_SURFACE[t.part];
      this.#edit({ surfaces: { ...(e.surfaces ?? {}), [t.part]: list[(list.indexOf(cur) + delta + list.length) % list.length] } });
    } else if (this.choices.length) {
      this.choiceIndex = (this.choiceIndex + delta + this.choices.length) % this.choices.length;
      this.#choose(this.choices[this.choiceIndex]);
    }
    setTimeout(() => this.#render(), 350);
  }

  /** Swap the focused prop/object/scatter to a library model. */
  #choose(c) {
    const t = this.target;
    const e = this.#entity();
    const measured = t.box.getSize(new THREE.Vector3()).y;
    // Models in their own units or an arbitrary scale (Sketchfab, local packs, Poly Pizza, Objaverse,
    // Smithsonian scans) are sized in meters: the server refuses most of them without a height.
    const height = /^(sf|pk|pp|ov|si):/.test(c.asset) ? +(t.type === 'city_prop' ? c.height ?? c.height_m ?? DEFAULT_HEIGHT[t.prop] ?? DEFAULT_HEIGHT[t.kind] ?? measured : measured).toFixed(2) : undefined;
    this.chosen = c;
    if (t.type === 'city_prop' && this.scope === 'one') {
      // Just this one: a per-placement override (a walker keeps its speed and phase).
      const overrides = { ...(e.prop_overrides ?? {}) };
      const key = `${t.prop}:${t.idx}`;
      const { asset: _asset, height: _height, ...rest } = overrides[key] ?? {};
      if (c.asset !== 'default') overrides[key] = { ...rest, asset: c.asset, ...(height ? { height } : {}) };
      else if (Object.keys(rest).length) overrides[key] = rest;
      else delete overrides[key];
      this.#edit({ prop_overrides: overrides });
    } else if (t.type === 'city_prop') {
      this.#edit(this.#replaceAll(e, t, c, height));
    } else {
      this.#edit({ asset: c.asset, ...(height ? { height } : {}) });
    }
  }

  /**
   * "All like it": every one in the city showing the same model as the focused one gets model c.
   * Kinds with variants (walkers, cars...) keep their other models, so the mix stays. Single
   * swaps to that model change too; removals, speeds and other single swaps stay.
   */
  #replaceAll(e, t, c, height) {
    const kind = t.prop;
    const from = e.prop_overrides?.[`${kind}:${t.idx}`]?.asset ?? t.asset; // what this one shows
    const props = { ...(e.props ?? {}) };
    const overrides = { ...(e.prop_overrides ?? {}) };
    if (c.asset === 'default') {
      // Back to the built-in model (it has its own scale and parts, so it is not a variant).
      // Parked cars also set the driving ones; those keep the models they have.
      if (kind === 'car' && props.car && !props.traffic && (e.traffic ?? true)) props.traffic = props.car;
      delete props[kind];
      for (const [k, o] of Object.entries(overrides)) {
        if (!k.startsWith(`${kind}:`) || !o.asset) continue;
        const { asset: _asset, height: _height, ...rest } = o; // single swaps go, removals stay
        if (Object.keys(rest).length) overrides[k] = rest;
        else delete overrides[k];
      }
      return { props, prop_overrides: overrides };
    }
    const next = { asset: c.asset, ...(height ? { height } : {}) };
    // Driving cars use props.car's models unless traffic has its own.
    const own = props[kind] ?? (kind === 'traffic' ? props.car : null);
    let hit = false;
    let models = own?.asset ? [own, ...(own.variants ?? [])].map(({ variants, ...m }) => (m.asset === from ? ((hit = true), next) : m)) : [];
    for (const [k, o] of Object.entries(overrides)) {
      if (!k.startsWith(`${kind}:`) || o.asset !== from) continue;
      overrides[k] = { ...o, ...next };
      if (!height) delete overrides[k].height;
      hit = true;
    }
    if (!hit) models = [next]; // nothing matched (e.g. the built-in model): the whole kind
    if (models.length) {
      const seen = new Set();
      models = models.filter((m) => !seen.has(`${m.asset}|${m.height ?? ''}`) && seen.add(`${m.asset}|${m.height ?? ''}`));
      props[kind] = models.length > 1 ? { ...models[0], variants: models.slice(1) } : models[0];
    }
    return { props, prop_overrides: overrides };
  }

  keep() {
    const c = this.chosen;
    if (!c || c.asset === 'default') return this.notify('Pick a model first, then keep it.');
    const kind = this.#libKind(this.target);
    this.send({ t: 'keep', kind, asset: c.asset, name: c.name, thumb: c.thumb });
    this.notify(`Kept "${c.name}" in your ${kind} library.`);
  }

  /** Which library a target's models come from (moving cars share the car library). */
  #libKind(t) {
    if (t.type === 'object') {
      // Walkers, cars and people turned into objects: people move now, so animated ones.
      const d = detachedProp(t.view.entity.id);
      if (d) return d === 'traffic' ? 'car' : 'walker';
    }
    return t.prop === 'traffic' ? 'car' : t.prop ?? t.kind;
  }

  // ---- panel ---------------------------------------------------------------

  async #render() {
    const t = this.target;
    if (!t) return;
    const render = ++this.renders;
    const isChar = t.type === 'object' && !!this.#entity().character;
    $('f-kind').textContent = t.type === 'city_prop' ? (this.scope === 'one' ? `${t.label} · this one` : `${t.label} · whole city`) : t.type === 'street' ? 'Street surface · whole city' : isChar ? 'character' : t.type;
    const body = $('f-body');
    const scroll = this.renderedTarget === t ? $('focus').scrollTop : 0; // a re-render keeps the place
    this.renderedTarget = t;
    body.replaceChildren();
    document.querySelector('#focus .f-carousel')?.classList.toggle('hidden', isChar);
    $('f-scope').classList.toggle('hidden', t.type !== 'building' && t.type !== 'city_prop');
    if (t.type === 'city_prop') {
      // Move: street props are drawn all together, so this one becomes an object of its own first.
      const movable = this.#canEdit() && MOVABLE_PROPS.has(t.prop) && !!(this.#entity().prop_overrides?.[`${t.prop}:${t.idx}`]?.asset ?? t.asset);
      $('f-scope').replaceChildren(
        ...[['one', 'This one'], ['all', 'All like it']].map(([k, text]) =>
          el('button', { textContent: text, className: this.scope === k ? 'on' : '', onclick: () => ((this.scope = k), this.#render()) })),
        el('button', { textContent: 'Remove this one', onclick: () => this.#removeOne() }),
        ...(movable ? [el('button', { textContent: '✥ Move this one', title: 'Makes it an object of its own, then it follows where you aim (click or Enter places it)', onclick: () => this.#moveProp() })] : []),
      );
    }
    $('f-keep').classList.toggle('hidden', t.type === 'building' || t.type === 'street' || isChar);

    if (isChar) return this.#renderCharacter(body, render, scroll);
    if (t.type === 'building') return this.#renderBuilding(body);
    if (t.type === 'street') return this.#renderStreet(body);
    await this.#renderModels(body, render);
  }

  #renderBuilding(body) {
    const b = this.#building();
    if (!b) return;
    const style = BUILDING_STYLES[b.style];
    $('f-title').textContent = `${style.label} · ${b.floors} floors`;
    this.#current(textureThumb(b.wall ?? style.wall ?? style.facade), style.label);
    const scope = $('f-scope');
    scope.replaceChildren(
      ...[['one', 'This building'], ['all', 'All like it']].map(([k, text]) =>
        el('button', { textContent: text, className: this.scope === k ? 'on' : '', onclick: () => ((this.scope = k), this.#render()) })),
    );

    body.append(this.#section('Style', this.#grid(Object.entries(BUILDING_STYLES).map(([id, s]) => ({ id, label: s.label, thumb: textureThumb(s.wall ?? s.facade), on: id === b.style })), (id) => this.#editBuilding({ style: id }))));
    if (style.family === 'tower') {
      body.append(this.#section('Floors', this.#slider(b.floors, 6, 80, (n) => this.#editBuilding({ floors: n }))));
      this.#renderDestruction(body, `${this.target.view.entity.id}#b${b.key}`);
      return;
    }
    body.append(this.#section('Walls', this.#grid(Object.keys(WALL_TEXTURES).map((ref) => ({ id: ref, label: ref.slice(3).replace(/_/g, ' '), thumb: textureThumb(ref), on: ref === (b.wall ?? style.wall) })), (ref) => this.#editBuilding({ wall: ref }))));
    body.append(this.#section('Windows', this.#chips(Object.entries(WINDOW_TYPES).map(([k, w]) => [k, w.label]), b.windows ?? style.windows, (k) => this.#editBuilding({ windows: k }))));
    body.append(this.#section('Ground floor', this.#chips(Object.entries(GROUND_TYPES), b.ground ?? style.ground, (k) => this.#editBuilding({ ground: k }))));
    body.append(this.#section('Floors', this.#slider(b.floors, 1, 30, (n) => this.#editBuilding({ floors: n }))));
    body.append(this.#section('Details', this.#chips([['balconies', 'Balconies'], ['awnings', 'Awnings']], null, (k) => this.#editBuilding({ [k]: !(b[k] ?? style[k]) }), (k) => !!(b[k] ?? style[k]))));
    this.#renderDestruction(body, `${this.target.view.entity.id}#b${b.key}`);
  }

  /**
   * Destruction (builders): the world's strength slider (destruct-panel.js) and, for a city building,
   * Repair and Protect for this one (objects have theirs next to Remove).
   */
  #renderDestruction(body, key = null) {
    const D = hooks.destruction;
    if (!D || !this.#canEdit()) return;
    const chips = [];
    if (key) {
      if (D.record(key)) chips.push(el('button', { textContent: '🔧 Repair', title: 'Put this building back as it was', onclick: () => (D.repair(key), setTimeout(() => this.target && this.#render(), 600)) }));
      const prot = D.isProtected(key);
      chips.push(el('button', { textContent: prot ? '🛡 Protected' : 'Protect', className: prot ? 'on' : '', title: prot ? 'It cannot be damaged. Click to make it breakable again.' : 'Make this building unbreakable', onclick: () => (this.send({ t: 'destruction', do: prot ? 'unprotect' : 'protect', key }), setTimeout(() => this.target && this.#render(), 500)) }));
    }
    const box = el('div', {}, [strengthControl()]);
    if (chips.length) box.append(el('div', { className: 'f-chips', style: 'margin-top: 8px' }, chips));
    body.append(this.#section('Destruction strength (whole world)', box));
  }

  #renderStreet(body) {
    const t = this.target;
    const e = this.#entity();
    const list = t.part === 'road' ? ROAD_SURFACES : SIDEWALK_SURFACES;
    const cur = e.surfaces?.[t.part] ?? DEFAULT_SURFACE[t.part];
    $('f-title').textContent = list[cur][1];
    this.#current(textureThumb(cur), list[cur][1]);
    body.append(this.#section(t.part === 'road' ? 'Road surface' : 'Sidewalk surface', this.#grid(Object.entries(list).map(([ref, [, label]]) => ({ id: ref, label, thumb: textureThumb(ref), on: ref === cur })), (ref) => {
      this.#edit({ surfaces: { ...(e.surfaces ?? {}), [t.part]: ref } });
      setTimeout(() => this.#render(), 350);
    })));
  }

  async #renderModels(body, render) {
    const t = this.target;
    const e = this.#entity();
    const stale = () => render !== this.renders || this.target !== t; // a newer render (or focus) took over
    const one = t.type === 'city_prop' && this.scope === 'one' ? e.prop_overrides?.[`${t.prop}:${t.idx}`]?.asset ?? t.asset : null;
    const current = t.type === 'city_prop' ? one ?? e.props?.[t.prop]?.asset ?? (t.prop === 'traffic' ? e.props?.car?.asset : null) ?? PROP_KINDS[t.prop]?.asset : e.asset ?? e.prefab;
    // Library models are named by their id: show (and search for) their real name.
    const [meta, aliases] = await Promise.all([
      current?.startsWith('sf:') ? sketchfabMeta(current).catch(() => null) : null,
      t.type === 'object' ? this.#clipAliases(e) : null,
    ]);
    if (stale()) return;
    if (meta?.name) modelNames.set(current, meta.name);
    let title = t.label, query;
    if (t.type === 'city_prop') query = SEARCH_FOR[t.prop] ?? SEARCH_FOR[t.kind] ?? t.kind;
    else {
      if (!e.name && meta?.name) title = meta.name;
      const d = detachedProp(e.id);
      const moving = e.behavior && e.behavior.type !== 'none';
      query = d ? SEARCH_FOR[d === 'person' && !moving ? 'person' : d] : searchWords(e.name ?? meta?.name ?? assetWords(e.asset) ?? e.prefab, e.tags);
    }
    $('f-title').textContent = title;
    this.#current(null, meta?.name ?? (assetWords(current) ? capitalize(assetWords(current)) : current ? title : 'built-in model'));
    // The search box and the model grid go in their own slot: the rest of the panel does not depend on
    // the alternatives, so it is drawn at once and only the slot waits for the list (an online search).
    const slot = el('div');
    const loading = !this.choicesFor || (this.choicesFor !== query && !this.choicesFor.startsWith('search:'));
    if (loading) slot.append(el('div', { className: 'f-note', textContent: 'Finding alternatives…' }));
    else this.#fillModels(slot, t, current);
    body.append(slot);
    if (loading) {
      (async () => {
        let found = [];
        try {
          const r = await fetch(`/api/alternatives?q=${encodeURIComponent(query)}&kind=${encodeURIComponent(this.#libKind(t))}&s=${encodeURIComponent(location.pathname.split('/')[2] ?? '')}`);
          if (r.ok) found = (await r.json()).filter((c) => c.asset);
        } catch {}
        if (stale()) return; // focus moved on while the list loaded
        this.choices = found;
        if (t.type === 'city_prop' && PROP_KINDS[t.prop]?.asset) this.choices.unshift({ asset: 'default', name: 'Default model', thumb: null });
        this.choicesFor = query;
        this.choiceIndex = Math.max(0, this.choices.findIndex((c) => c.asset === current));
        slot.replaceChildren();
        this.#fillModels(slot, t, current);
      })();
    }
    if (t.type === 'city_prop' && ['walker', 'traffic', 'person'].includes(t.prop)) this.#renderPropMovement(body, e, t);
    if (t.type === 'object') {
      body.append(el('div', { className: 'f-chips' }, [el('button', { textContent: 'Remove this one', onclick: () => this.#removeOne() }), ...this.#damageChips(e)]));
      this.#renderPlace(body, e);
      this.#renderAnimation(body, e, aliases);
      this.#renderPose(body, e);
      this.#renderAnimate(body, e);
      body.append(this.#section('Size', this.#slider(Math.round((e.scale ?? 1) * 100), 20, 300, (n) => this.#edit({ scale: n / 100 }), '%')));
      body.append(this.#section('Rotation', this.#slider(Math.round(e.rotation_y ?? 0), 0, 359, (n) => this.#turnTo(n), '°')));
      this.#renderDestruction(body);
      body.append(interactPanel(e, { entities: this.entities, edit: (set) => this.#edit(set), rerender: () => this.#render() }));
    }
  }

  /** The search box and the grid of alternatives (this.choices) into slot; current: the model in use. */
  #fillModels(slot, t, current) {
    const cur = this.choices.find((c) => c.asset === current);
    if (cur) this.#current(cur.thumb, cur.name);
    slot.append(this.#search(t));
    if (this.choices.length) {
      slot.append(this.#section('Models', this.#grid(this.choices.map((c) => ({ id: c.asset, label: `${c.kept ? '★ ' : ''}${c.name}`, thumb: c.thumb, on: c.asset === current, title: c.author ? `${c.name} by ${c.author} (${c.license})` : c.name })), (id) => {
        this.choiceIndex = this.choices.findIndex((c) => c.asset === id);
        this.#choose(this.choices[this.choiceIndex]);
        setTimeout(() => this.#render(), 400);
      })));
    } else slot.append(el('div', { className: 'f-note', textContent: 'No alternatives found. Try another search.' }));
  }

  /**
   * Clips that anims.js added as renamed copies of the model's own (an unnamed walk cycle
   * "mixamo.com" also listed as "walk"): alias name -> name of the clip it copies. Found on a
   * spare copy of the model, which gets the same clips as the placed one.
   */
  #clipAliases(e) {
    if (!e.asset) return Promise.resolve(new Map());
    if (!this.aliases.has(e.asset)) {
      const found = instantiateModel(e.asset, { height: e.height ?? null, poseClip: e.idle_clip ?? null })
        .then((inst) => libraryClips(inst))
        .then((clips) => new Map(clips.filter((c) => c.userData?.aliasOf).map((c) => [c.name, c.userData.aliasOf])))
        .catch(() => new Map());
      this.aliases.set(e.asset, found);
    }
    return this.aliases.get(e.asset);
  }

  /** Search box: find other models from the libraries, right in the panel. */
  #search(t) {
    const input = el('input', { type: 'search', placeholder: 'Search models (e.g. "red sports car", "labrador")', value: this.lastQuery ?? '' });
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key !== 'Enter') return;
      const q = input.value.trim();
      if (!q) return;
      this.lastQuery = q;
      this.choicesFor = `search:${q}`;
      fetch(`/api/alternatives?q=${encodeURIComponent(q)}&kind=${encodeURIComponent(this.#libKind(t))}&s=${encodeURIComponent(location.pathname.split('/')[2] ?? '')}`)
        .then((r) => r.json())
        .then((list) => {
          this.choices = list.filter((c) => c.asset);
          this.choiceIndex = 0;
          this.#render();
        })
        .catch(() => this.notify('Search failed.'));
    });
    return el('div', { className: 'f-search' }, [input]);
  }

  /**
   * Destruction (destruction.js), builders only: Repair when the thing is damaged or broken, and
   * whether it can be damaged at all (Protect).
   */
  #damageChips(e) {
    const D = hooks.destruction;
    if (!D || !this.#canEdit()) return [];
    const out = [];
    if (D.recordsOf(e.id).length) out.push(el('button', { textContent: '🔧 Repair', title: 'Put it back as it was before it was damaged', onclick: () => (D.repair(e.id), setTimeout(() => this.target && this.#render(), 500)) }));
    const prot = D.isProtected(e.id);
    out.push(el('button', { textContent: prot ? '🛡 Protected' : 'Protect', className: prot ? 'on' : '', title: prot ? 'It cannot be damaged. Click to make it breakable again.' : 'Make it unbreakable (shots and blasts leave it whole)', onclick: () => (this.send({ t: 'destruction', do: prot ? 'unprotect' : 'protect', key: e.id }), setTimeout(() => this.target && this.#render(), 500)) }));
    return out;
  }

  /** Remove the focused thing (a single street prop, or a placed object). */
  #removeOne() {
    const t = this.target;
    const e = this.#entity();
    if (t.type === 'city_prop') {
      this.#edit({ prop_overrides: { ...(e.prop_overrides ?? {}), [`${t.prop}:${t.idx}`]: { hidden: true } } });
    } else if (t.type === 'object' || t.type === 'scatter') {
      this.send({ t: 'edit', id: e.id, remove: true });
    }
    this.close();
  }

  /**
   * Movement for street life. Walkers can change speed on their loop; anything else (stand,
   * wander, follow, park a car) turns that one into its own object with the full creature panel.
   */
  #renderPropMovement(body, e, t) {
    const key = `${t.prop}:${t.idx}`;
    const v = this.entities.views.get(e.id);
    if (t.prop === 'walker') {
      const moves = [['block', 'Walk the block'], ['none', 'Stay here'], ['wander', 'Wander'], ['run', 'Run around'], ['follow', 'Follow me']];
      body.append(this.#section('Movement', this.#chips(moves, 'block', (k) => k !== 'block' && this.#detach(MOVES[k]))));
      const speed = e.prop_overrides?.[key]?.speed ?? v?.movers?.info('walker', t.idx)?.speed ?? 1.3;
      body.append(this.#section('Walking speed', this.#slider(Math.round(speed * 3.6), 2, 10, (n) => this.#walkerSpeed(t, n / 3.6), ' km/h')));
      if (this.#canEdit()) this.#renderPropAnimation(body, (clip) => this.#detach(MOVES.none, { clip }));
    } else if (t.prop === 'person') {
      // A model without a skeleton cannot walk (it would glide like a statue): such a person
      // starts walking as one of the city's walkers, at the same spot. No walkers: stays put.
      const spec = e.props?.walker;
      const walkerModels = spec?.asset ? [spec, ...(spec.variants ?? [])] : [];
      const model = this.#propSetOf(t)?.rigged ? null : walkerModels[t.idx % Math.max(1, walkerModels.length)];
      if (model === undefined) {
        body.append(this.#section('Movement', el('div', { className: 'f-note', textContent: 'This model has no skeleton, so it can only stand. Pick an animated one to make it walk.' })));
      } else {
        const moves = [['stand', 'Stand here'], ['wander', 'Wander'], ['follow', 'Follow me']];
        body.append(this.#section('Movement', this.#chips(moves, 'stand', (k) => k !== 'stand' && this.#detach(MOVES[k], { model }))));
        if (this.#canEdit()) this.#renderPropAnimation(body, (clip) => this.#detach(MOVES.none, { model, clip }));
      }
    } else if (t.prop === 'traffic') {
      const speed = e.traffic_speed ?? 1;
      body.append(this.#section('This car', this.#chips([['drive', 'Keep driving'], ['park', 'Pull over and park']], 'drive', (k) => k === 'park' && this.#detach(null, { park: true }))));
      body.append(this.#section('All traffic', this.#chips([['go', 'Driving'], ['stop', 'Stopped']], speed > 0 ? 'go' : 'stop', (k) => this.#trafficSpeed(k === 'stop' ? 0 : this.lastTrafficSpeed ?? 1))));
      if (speed > 0) body.append(this.#section('Traffic speed', this.#slider(Math.round(speed * 100), 30, 250, (n) => this.#trafficSpeed(n / 100), '%')));
    }
  }

  /** The street prop set drawing the focused one now (the city may have rebuilt its sets). */
  #propSetOf(t) {
    const sets = this.entities.views.get(t.view.entity.id)?.propSets ?? [];
    return sets.find((s) => s.kind === t.prop && s.placements.some((p) => p.idx === t.idx)) ?? t.propSet ?? null;
  }

  /**
   * One walker's speed (m/s). A walker is at start + dir * (speed * clock + phase), so the phase
   * changes with the speed to keep it where it is now (as the traffic clock does).
   */
  #walkerSpeed(t, mps) {
    const e = this.#entity();
    const key = `walker:${t.idx}`;
    const all = e.prop_overrides ?? {};
    const own = all[key] ?? {};
    const was = this.entities.views.get(e.id)?.movers?.info('walker', t.idx)?.speed ?? own.speed;
    if (!was) return;
    const speed = +mps.toFixed(2);
    const phase = (own.phase ?? 0) + (was - speed) * this.entities.clock();
    this.#edit({ prop_overrides: { ...all, [key]: { ...own, speed, phase: +phase.toFixed(3) } } });
  }

  /** Traffic speed for the whole city. The traffic clock stays continuous, so cars don't jump. */
  #trafficSpeed(next) {
    const e = this.#entity();
    const prev = e.traffic_speed ?? 1;
    if (prev > 0) this.lastTrafficSpeed = prev;
    const phase = (e.traffic_phase ?? 0) + (prev - next) * this.entities.clock();
    this.#edit({ traffic_speed: next, traffic_phase: +phase.toFixed(3) });
  }

  /**
   * Animation for a city walker or standing person: the crowd is baked (walkers.js), so a pick
   * makes this one a person of its own where it is (play(clipId) detaches it with that clip).
   */
  #renderPropAnimation(body, play) {
    const box = el('div', { className: 'f-chips' }, [el('span', { className: 'f-note f-sub', textContent: 'Loading animations…' })]);
    animPicks().then((list) => box.replaceChildren(...list.filter((p) => p.group === 'dance' || p.label === 'wave' || p.label === 'sit').map((p) =>
      el('button', { textContent: capitalize(p.label), title: clipTitle(p), onclick: () => play(p.id) }))));
    body.append(this.#section('Animation', el('div', {}, [box, el('div', { className: 'f-note f-sub', textContent: 'The crowd is drawn all at once: this one stays here as a person of its own and plays it (then the full animation panel opens, with the library search).' })])));
  }

  /**
   * Turn the focused walker / car / standing person (or, to move it, a lamp, bench, tree...)
   * into its own object (then focus that). park: a car pulls over to the curb. model: use this
   * model instead of its own (a standing person that cannot walk becomes one of the city's
   * walkers). clip: it plays this animation. then 'move': Move starts once it is there.
   */
  #detach(behavior, { park = false, model = null, clip = null, then = null } = {}) {
    const t = this.target;
    const e = this.#entity();
    const v = this.entities.views.get(e.id);
    const info = t.moving ? v?.movers?.info(t.prop, t.idx) : { pos: t.box.getCenter(new THREE.Vector3()), heading: t.heading ?? 0 };
    if (!info) return this.notify('Lost track of that one. Try again.');
    const over = e.prop_overrides?.[`${t.prop}:${t.idx}`];
    const asset = model?.asset ?? over?.asset ?? t.asset;
    if (!asset) return this.notify('That one has no model to work with.');
    const spot = park && info.park ? info.park : info; // a turning car parks after the corner
    const { x, z } = spot.pos;
    const id = detachId(e.id, t.prop, t.idx);
    const facing = (((model ? model.yaw : t.yaw) ?? 0) + (info.back ? 180 : 0)) % 360;
    // Street furniture keeps the size it is drawn at (its model scaled by the city).
    const drawn = !t.moving && STREET_FURNITURE.has(t.prop) ? t.drawn : null;
    this.send({
      t: 'detach', city: e.id, prop: t.prop, idx: t.idx, id, asset,
      height: model ? model.height ?? DEFAULT_HEIGHT.walker : drawn ?? over?.height ?? t.height ?? DEFAULT_HEIGHT[t.prop],
      name: DETACHED_NAME[t.prop] ?? t.prop,
      position: [+x.toFixed(2), 0, +z.toFixed(2)],
      rotation_y: Math.round((spot.heading * 180) / Math.PI),
      ...(facing ? { facing_offset: facing } : {}),
      ...(t.prop === 'traffic' ? { align_long: true } : {}),
      ...(behavior ? { behavior } : {}),
      ...(clip ? { clip } : {}),
    });
    // Switch the panel to the new object once it is there, if the panel is still on this one.
    this.pending = { id, source: t, until: this.time + 25, then };
    this.notify(then === 'move' ? 'Making that one an object of its own, to move it…' : park ? 'Pulling that car over…' : clip ? 'That one stays here to play it…' : 'Giving that one a mind of its own…');
  }

  /** "Move this one" on a city prop: it becomes an object of its own (parked cars stay drivable), then Move starts. */
  #moveProp() {
    const t = this.target;
    if (t.prop === 'car' || t.prop === 'traffic') {
      const id = hooks.vehicles?.detachCityCar?.({ view: this.entities.views.get(t.view.entity.id), prop: t.prop, idx: t.idx });
      if (!id) return this.notify('Lost track of that car. Try again.');
      this.pending = { id, source: t, until: this.time + 25, then: 'move' };
      return this.notify('Making that car an object of its own, to move it…');
    }
    this.#detach(t.prop === 'walker' || t.prop === 'person' ? MOVES.none : null, { then: 'move' });
  }

  // ---- Move (focus-move.js), height and arrow nudges ----

  /** The Place section: Move, raise / lower, back onto the ground, collision on / off. Builders only. */
  #renderPlace(body, e) {
    if (!this.#canEdit()) return;
    const y = e.position?.[1] ?? 0;
    const step = (fine) => (fine ? finerStep(nudgeStep()) : nudgeStep());
    // Up / down, and left / right / away / closer along the world axis nearest the view (as the arrow keys).
    const move = (key) => (fine) => {
      const s = step(fine);
      if (key === 'up' || key === 'down') return this.#nudge(0, key === 'up' ? s : -s, 0);
      const [a, b] = this.#viewAxis(key);
      this.#nudge(a * s, 0, b * s);
    };
    const pad = el('div', { className: 'f-chips' }, [
      this.#holdButton('← Left', 'Move it left, as you look (Shift: finer) · ←', move('left')),
      this.#holdButton('→ Right', 'Move it right, as you look (Shift: finer) · →', move('right')),
      this.#holdButton('↑ Away', 'Move it away from you (Shift: finer) · ↑', move('away')),
      this.#holdButton('↓ Closer', 'Move it toward you (Shift: finer) · ↓', move('closer')),
      this.#holdButton('▲ Up', 'Raise it (Shift: finer) · PgUp', move('up')),
      this.#holdButton('▼ Down', 'Lower it (Shift: finer) · PgDn', move('down')),
    ]);
    const steps = el('div', { className: 'f-chips' }, [
      el('span', { className: 'f-sub', textContent: 'Step', style: 'align-self: center; margin-right: 4px' }),
      ...NUDGE_STEPS.map(([s, label]) => el('button', {
        textContent: label,
        className: s === nudgeStep() ? 'on' : '',
        title: `Each press or arrow key moves it ${label} (Shift: finer). Hold a button to keep moving.`,
        onclick: (ev) => {
          localStorage.setItem('world.nudgeStep', String(s));
          for (const b of ev.currentTarget.parentElement.querySelectorAll('button')) b.classList.toggle('on', b === ev.currentTarget);
          if (this.placeNote) this.placeNote.textContent = this.#heightText(this.#entity());
        },
      })),
    ]);
    // Tilt: tip it away / toward you (about the view's left-right axis) or roll it sideways, so a
    // standing thing can lie down; Stand upright undoes it. Its lowest point stays where it was.
    const tiltStep = () => {
      const v = +localStorage.getItem('world.tiltStep');
      return [1, 15, 45, 90].includes(v) ? v : 15;
    };
    const tip = (axis, sign) => (fine) => this.#tilt(axis, sign * (fine ? 1 : tiltStep()));
    const tilts = el('div', { className: 'f-chips' }, [
      this.#holdButton('⤼ Tip away', 'Tip the top away from you (Shift: 1°)', tip('tip', -1)),
      this.#holdButton('⤽ Tip toward', 'Tip the top toward you (Shift: 1°)', tip('tip', 1)),
      this.#holdButton('⟲ Roll left', 'Roll it over to the left, as you look (Shift: 1°)', tip('roll', -1)),
      this.#holdButton('⟳ Roll right', 'Roll it over to the right, as you look (Shift: 1°)', tip('roll', 1)),
      ...(isTilted(e) ? [el('button', { textContent: 'Stand upright', title: 'Back upright, keeping the way it faces', onclick: () => this.#tilt('upright', 0) })] : []),
    ]);
    const tiltSteps = el('div', { className: 'f-chips' }, [
      el('span', { className: 'f-sub', textContent: 'Tilt step', style: 'align-self: center; margin-right: 4px' }),
      ...[1, 15, 45, 90].map((d) => el('button', {
        textContent: `${d}°`,
        className: d === tiltStep() ? 'on' : '',
        title: d === 90 ? 'One press lays it down (or stands it on its side)' : `Each press tilts it ${d}°`,
        onclick: (ev) => {
          localStorage.setItem('world.tiltStep', String(d));
          for (const b of ev.currentTarget.parentElement.querySelectorAll('button')) b.classList.toggle('on', b === ev.currentTarget);
        },
      })),
    ]);
    // The exact height: typed in meters (above the ground when it snaps to it).
    const snaps = e.snap_to_ground ?? true;
    const yNow = () => (this.nudged?.id === e.id ? this.nudged.pos[1] : this.#entity()?.position?.[1] ?? 0);
    const height = el('input', { type: 'number', step: '0.01', value: y.toFixed(2), title: 'Type a height in meters and press Enter', style: 'width: 74px' });
    height.addEventListener('keydown', (ev) => {
      ev.stopPropagation(); // typing here is not a game key
      if (ev.key === 'Enter') height.blur();
    });
    height.addEventListener('change', () => {
      const v = parseFloat(height.value);
      if (Number.isFinite(v)) this.#nudge(0, Math.round(v * 100) / 100 - yNow(), 0);
    });
    this.heightInput = height;
    // Collision (physics.js ghost group): off, players, characters, cars and thrown things pass through it.
    const solid = e.collide !== false;
    const collision = el('button', {
      textContent: `Collision: ${solid ? 'on' : 'off'}`,
      className: solid ? '' : 'on',
      title: solid
        ? 'Players, characters and things bump into it. Click to turn collision off: they pass through it (shots and blasts still hit it).'
        : 'Collision off: players, characters, cars and thrown things pass through it, and nothing pushes it. Shots and blasts still hit it. Click to make it solid again.',
      onclick: () => {
        this.#edit({ collide: !solid });
        this.notify(solid ? 'Collision off: people and things pass through it now.' : 'Collision on: it is solid again.');
        setTimeout(() => this.target && this.#render(), 450);
      },
    });
    this.placeNote = el('div', { className: 'f-note f-sub', textContent: this.#heightText(e) });
    body.append(this.#section('Place', el('div', {}, [
      el('div', { className: 'f-chips' }, [
        el('button', { className: 'f-move', textContent: '✥ Move', title: 'It follows where you aim. Wheel or Q / E turn it (Shift: fine), N passes through other objects to the floor, PgUp / PgDn raise and lower it, click or Enter places it, Esc or right-click puts it back.', onclick: () => this.#startMove() }),
        collision,
      ]),
      pad,
      steps,
      el('div', { className: 'f-chips' }, [
        el('span', { className: 'f-sub', textContent: snaps ? 'Height above ground' : 'Height', style: 'align-self: center; margin-right: 4px' }),
        height,
        el('span', { className: 'f-sub', textContent: 'm', style: 'align-self: center' }),
        ...(snaps ? [el('button', { textContent: 'Onto the ground', title: 'Back down onto the surface below it', onclick: () => this.#nudge(0, -yNow(), 0) })] : []),
      ]),
      tilts,
      tiltSteps,
      this.placeNote,
    ])));
  }

  #heightText(e) {
    const y = this.nudged?.id === e.id ? this.nudged.pos[1] : e.position?.[1] ?? 0;
    const where = (e.snap_to_ground ?? true) ? (Math.abs(y) < 0.01 ? 'On the ground' : `${y.toFixed(2)} m ${y > 0 ? 'above' : 'below'} the ground`) : `At ${y.toFixed(2)} m`;
    const s = nudgeStep();
    return `${where}. Arrow keys move it ${stepLabel(s)} (Shift: ${stepLabel(finerStep(s))}), PgUp / PgDn raise and lower it. Hold a button to keep going.`;
  }

  /** A button that acts once on press and keeps acting while held (act(fine): fine = Shift was down). */
  #holdButton(label, title, act) {
    const b = el('button', { textContent: label, title });
    let timer = null;
    const stop = () => {
      clearTimeout(timer);
      timer = null;
    };
    b.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const fine = ev.shiftKey;
      stop();
      act(fine);
      const again = (ms) => (timer = setTimeout(() => {
        if (!b.isConnected) return stop(); // the panel was drawn again meanwhile
        act(fine);
        again(80);
      }, ms));
      again(400);
    });
    for (const t of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(t, stop);
    b.addEventListener('click', (ev) => ev.detail === 0 && act(ev.shiftKey)); // Enter / Space on the button
    return b;
  }

  /** [x, z] along the world axis nearest the view: 'away', 'closer', 'left' or 'right' (as the arrow keys). */
  #viewAxis(key) {
    const f = this.camera.getWorldDirection(new THREE.Vector3());
    const [fx, fz] = Math.abs(f.x) > Math.abs(f.z) ? [Math.sign(f.x), 0] : [0, Math.sign(f.z) || -1];
    const [rx, rz] = [-fz, fx]; // to the right of the view
    return { away: [fx, fz], closer: [-fx, -fz], right: [rx, rz], left: [-rx, -rz] }[key] ?? [0, 0];
  }

  /**
   * Tilts the focused object by deg: 'tip' about the view's left-right axis (negative: the top goes
   * away), 'roll' about the view direction (positive: the top goes right), 'upright' stands it up
   * facing the same way. Sends the full rotation (pose.js: rotation_y stays its heading) and keeps its
   * lowest point at the same height, so a thing laid down lies on the floor instead of half in it.
   */
  #tilt(axis, deg) {
    if (this.target?.type !== 'object' || !this.#canEdit() || this.place.active) return;
    const e = this.#entity();
    const now = performance.now();
    const pend = this.tilted?.id === e.id && now - this.tilted.at < 2500 ? this.tilted : null;
    const up = new THREE.Vector3(0, 1, 0);
    const q0 = pend ? pend.q.clone() : tiltOf(e) ?? new THREE.Quaternion().setFromAxisAngle(up, (e.rotation_y ?? 0) * D2R_F);
    let q;
    if (axis === 'upright') q = new THREE.Quaternion().setFromAxisAngle(up, yawOf(q0));
    else {
      const [a, b] = this.#viewAxis(axis === 'tip' ? 'right' : 'away');
      q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(a, 0, b), deg * D2R_F).multiply(q0).normalize();
    }
    const yaw = Math.round((((yawOf(q) / D2R_F) % 360) + 360) % 360 * 100) / 100;
    const set = { rotation: [q.x, q.y, q.z, q.w].map((n) => Math.round(n * 1e5) / 1e5), rotation_y: yaw };
    // Its lowest point before and after, measured on the object itself in both orientations.
    const base = this.nudged?.id === e.id && now - this.nudged.at < 2500 ? this.nudged.pos : e.position;
    const root = this.entities.views.get(e.id)?.object;
    let pos = base;
    if (root) {
      const keep = root.quaternion.clone();
      const lowest = (ent) => {
        entityQuaternion(ent, root.quaternion);
        root.updateMatrixWorld(true);
        return new THREE.Box3().setFromObject(root, true).min.y; // precise: the posed vertices, not the rough rest-pose boxes
      };
      const before = lowest({ ...e, rotation: [q0.x, q0.y, q0.z, q0.w], rotation_y: Math.round((((yawOf(q0) / D2R_F) % 360) + 360) % 360 * 100) / 100 });
      const after = lowest({ ...e, ...set });
      root.quaternion.copy(keep);
      root.updateMatrixWorld(true);
      if (Number.isFinite(before) && Number.isFinite(after)) pos = [base[0], Math.round((base[1] + before - after) * 100) / 100, base[2]];
    }
    this.tilted = { id: e.id, q, at: now };
    this.nudged = { id: e.id, pos, at: now };
    clearTimeout(this.tiltTimer);
    const send = () => {
      this.tiltSentAt = performance.now();
      this.send({ t: 'edit', id: e.id, set: { ...set, position: pos } });
      if (axis === 'upright' || deg === 0) setTimeout(() => this.target && this.#render(), 450);
    };
    const wait = 200 - (now - (this.tiltSentAt ?? 0));
    if (wait <= 0) send();
    else this.tiltTimer = setTimeout(send, wait);
    if (!pend && isTilted({ ...e, ...set }) !== isTilted(e)) setTimeout(() => this.target && this.#render(), 600); // Stand upright appears / goes
  }

  /** Turns the focused object to a heading (degrees), keeping a tilt it has. */
  #turnTo(deg) {
    const e = this.#entity();
    const q0 = isTilted(e) ? tiltOf(e) : null;
    if (!q0) return this.#edit({ rotation_y: deg });
    const dq = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (deg - (e.rotation_y ?? 0)) * D2R_F);
    const q = dq.multiply(q0).normalize();
    this.#edit({ rotation: [q.x, q.y, q.z, q.w].map((n) => Math.round(n * 1e5) / 1e5), rotation_y: deg });
  }

  /** Starts Move on the focused object: the panel steps aside while it follows the crosshair. */
  #startMove() {
    if (this.target?.type !== 'object') return;
    if (!this.#canEdit()) return this.notify('Only the creator can move things in this world.');
    const e = this.#entity();
    const v = this.entities.views.get(e.id);
    if (!v?.object) return;
    if (hooks.physics?.holding?.() === e.id) return this.notify('Put it down first (X), then move it.');
    if (hooks.player?.vehicle?.id === e.id || hooks.vehicles?.occupied?.(e.id)) return this.notify('Someone is in it. Move it once it is empty.');
    clearTimeout(this.nudgeTimer);
    this.nudged = null;
    if (this.poser.busy) this.poser.stop();
    if (this.animator.busy) this.animator.close();
    $('focus').classList.add('hidden');
    try {
      this.controls.dom.requestPointerLock()?.catch?.(() => {}); // aim with the mouse (needs this click)
    } catch {}
    const t = this.target;
    this.place.start(v, {
      name: this.#entityLabel(e).toLowerCase(),
      label: (id) => {
        const o = this.entities.views.get(id)?.entity;
        return o ? this.#entityLabel(o) : null;
      },
      onPlace: (set) => this.send({ t: 'edit', id: e.id, set }),
      onEnd: () => {
        if (this.target !== t) return; // closed or moved on meanwhile
        document.exitPointerLock?.();
        $('focus').classList.remove('hidden');
        setTimeout(() => this.target === t && this.#render(), 450);
      },
    });
  }

  /**
   * Moves the focused object by (dx, dy, dz) m: shown by the glide when the edit comes back.
   * Quick presses add up; the edits go out at most 5 times a second, the last one always.
   */
  #nudge(dx, dy, dz) {
    if (this.target?.type !== 'object' || !this.#canEdit() || this.place.active) return;
    const e = this.#entity();
    const now = performance.now();
    const base = this.nudged?.id === e.id && now - this.nudged.at < 2500 ? this.nudged.pos : e.position;
    const pos = [base[0] + dx, base[1] + dy, base[2] + dz].map((n) => Math.round(n * 100) / 100);
    this.nudged = { id: e.id, pos, at: now };
    if (this.placeNote) this.placeNote.textContent = this.#heightText(e);
    if (this.heightInput?.isConnected && document.activeElement !== this.heightInput) this.heightInput.value = pos[1].toFixed(2);
    clearTimeout(this.nudgeTimer);
    const send = () => {
      this.nudgeSentAt = performance.now();
      if (this.nudged?.id === e.id) this.send({ t: 'edit', id: e.id, set: { position: this.nudged.pos } });
    };
    const wait = 200 - (now - (this.nudgeSentAt ?? 0));
    if (wait <= 0) send();
    else this.nudgeTimer = setTimeout(send, wait);
  }

  /** Arrow keys (along the world axis nearest to the view) and PgUp / PgDn, while an object's panel is open. */
  #nudgeKey(ev) {
    const t = this.target;
    if (t?.type !== 'object' || this.place.active || this.animator.busy || isTyping() || $('focus').classList.contains('hidden') || !this.#canEdit()) return;
    const step = ev.shiftKey ? finerStep(nudgeStep()) : nudgeStep(); // (the Place section's Step; Shift: finer)
    if (ev.code === 'PageUp' || ev.code === 'PageDown') this.#nudge(0, ev.code === 'PageUp' ? step : -step, 0);
    else if (ev.code.startsWith('Arrow')) {
      const [a, b] = this.#viewAxis({ ArrowUp: 'away', ArrowDown: 'closer', ArrowRight: 'right', ArrowLeft: 'left' }[ev.code]);
      if (!a && !b) return;
      this.#nudge(a * step, 0, b * step);
    } else return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }

  /**
   * Animation, movement and facing for animated models and characters. Animation is one
   * section: what plays now (and Stop), the model's own clips, then for humanoids the shared
   * library (server/anims.js): quick picks (idle, walk, wave, sit, dances) and a search. A pick
   * sets the entity's clip (entities.js plays registry ids too), so it is saved and everyone
   * sees it. A library clip other than a walk makes a creature that moves around stand still
   * for it (behavior none); Stop brings its movement back.
   */
  #renderAnimation(body, e, aliases = null) {
    const v = this.entities.views.get(e.id);
    // A clip and its renamed copy are one animation: one chip, the copy's (it says what it is,
    // e.g. "walk" for "mixamo.com", and plays in place).
    const copied = new Set(aliases?.values() ?? []); // clips that have a renamed copy
    const shown = (v?.clipNames ?? []).filter((c) => !copied.has(c));
    const clip = [...(aliases ?? [])].find(([, of]) => of === e.clip)?.[0] ?? e.clip ?? ''; // a copied clip shows as its copy
    // Characters are always humanoid; models say so once measured (profile.js). null: not known yet.
    const prof = v?.profile;
    const rigged = e.character ? true : !e.asset ? false : prof ? !!prof.rigged : null;
    const humanoid = e.character ? true : !e.asset ? false : prof ? !!prof.humanoid : null;
    if (shown.length || clip || rigged !== false) {
      const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
      const own = !!clip && shown.includes(clip);
      const now = el('span', { textContent: !clip ? 'automatic (idle, walk and run by its speed)' : own ? `${clip} (its own clip)` : clip });
      if (clip && !own) resolveAnim(e.clip).then((m) => m && (now.textContent = `${m.name.length > 48 ? `${m.name.slice(0, 46)}…` : m.name} · ${m.duration} s · ${m.loop ? 'loop' : 'once, looped'}`));
      const parts = [el('div', { className: 'f-anim-now' }, [el('b', { textContent: 'Now: ' }), now])];
      if (!this.#canEdit()) parts.push(sub('Only the creator of this world can change what it plays.'));
      else {
        // Saving, downloading, renaming and deleting clips (anim-lib-ui.js): what it needs to know.
        const lib = {
          entity: e,
          aliases,
          library: prof?.library ?? [],
          roles: v?.clipRoles ?? {},
          current: clip,
          title: modelNames.get(e.asset) ?? e.name ?? null,
          play: (p) => (this.#applyClip(p), setTimeout(() => this.#render(), 350)),
          stop: () => this.#stopClip(),
          notify: (text) => this.notify(text),
        };
        if (clip) parts.push(this.#chips([['stop', '■ Stop / back to automatic']], null, () => this.#stopClip(), () => false), nowBar(lib));
        if (shown.length) parts.push(sub('Its own clips'), ownClipList(shown, lib));
        if (humanoid === false) parts.push(sub('Library animations need a humanoid body (arms and legs): this one plays its own clips.'));
        else parts.push(...this.#libraryPicker(clip, lib));
        const paused = this.paused.get(e.id);
        if (humanoid !== false && e.behavior && e.behavior.type !== 'none') parts.push(sub('It moves around: a library animation other than a walk makes it stand still to play it (Movement: Stay). Stop lets it move again.'));
        else if (paused && clip) parts.push(sub(`Standing still for the animation. Stop brings back its movement (${paused.type}).`));
      }
      body.append(this.#section('Animation', el('div', {}, parts)));
      // soft.js prototype (?soft=1): how much flesh and tight clothes bounce, on this device, for every character
      if (SOFT_ON && humanoid !== false) body.append(this.#section('Soft tissue', this.#slider(Math.round(softStrength() * 100), 0, 200, (n) => setSoftStrength(n / 100), '%')));
    }
    const b = e.behavior?.type ?? 'none';
    const moves = [
      ['none', 'Stay', { type: 'none' }],
      ['wander', 'Wander', { type: 'wander', radius: 10, speed: 1.4 }],
      ['run', 'Run around', { type: 'wander', radius: 18, speed: 5.5 }],
      ['circle', 'Circle', { type: 'circle', radius: 6, speed: 3 }],
      ['follow', 'Follow me', { type: 'follow', target: 'speaker', speed: 3.5 }],
    ];
    const current = b === 'wander' && (e.behavior.speed ?? 1.4) >= 3 ? 'run' : b;
    body.append(this.#section('Movement', this.#chips(moves.map(([k, label]) => [k, label]), current, (k) => this.#edit({ behavior: moves.find((m) => m[0] === k)[2] }))));
    if (b !== 'none') {
      body.append(this.#section('Speed', this.#slider(Math.round((e.behavior.speed ?? 1.4) * 10) / 10, 0.5, 12, (n) => this.#edit({ behavior: { ...e.behavior, target_id: undefined, speed: n } }), ' m/s')));
    }
    body.append(this.#section('Facing', this.#chips([['turn', 'Turn around 180°'], ['left', 'Turn 90°']], null, (k) => this.#edit({ facing_offset: ((e.facing_offset ?? 0) + (k === 'turn' ? 180 : 90)) % 360 }), () => false)));
  }

  /**
   * The animation library: quick picks, one's own animations (anim-lib-ui.js: made in the editor,
   * saved, imported; rename, download, delete) and a search (/api/anims/find; save, download).
   * Clicking one applies it. lib: the context of anim-lib-ui.js. Returns elements.
   */
  #libraryPicker(current, lib) {
    const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
    const apply = (p) => (this.#applyClip(p), setTimeout(() => this.#render(), 350));
    const basic = el('div', { className: 'f-chips' }, [sub('Loading…')]);
    const dances = el('div', { className: 'f-chips' });
    animPicks().then((list) => {
      const chip = (p) => el('button', { textContent: capitalize(p.label), className: p.id === current ? 'on' : '', title: clipTitle(p), onclick: () => apply(p) });
      basic.replaceChildren(...list.filter((p) => p.group === 'basic').map(chip));
      dances.replaceChildren(...list.filter((p) => p.group === 'dance').map(chip));
    });
    const results = el('div', { className: 'f-anims' });
    const fill = (q, list) => results.replaceChildren(...(list.length ? list.map((p) => libraryRow(p, lib)) : [sub(`Nothing in the library for "${q}".`)]));
    const input = el('input', { type: 'search', placeholder: 'Search the library: dance, wave, cartwheel…', value: this.animQuery ?? '' });
    let timer = null;
    const run = () => {
      const q = input.value.trim();
      this.animQuery = q;
      if (!q) return void ((this.animFound = null), results.replaceChildren());
      fetch(`/api/anims/find?q=${encodeURIComponent(q)}&limit=20`)
        .then((r) => (r.ok ? r.json() : []))
        .then((list) => {
          if (this.animQuery !== q) return;
          this.animFound = { q, list };
          fill(q, list);
        })
        .catch(() => {});
    };
    input.addEventListener('input', () => (clearTimeout(timer), (timer = setTimeout(run, 300))));
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') clearTimeout(timer), run();
    });
    if (this.animFound && this.animFound.q === this.animQuery) fill(this.animFound.q, this.animFound.list);
    return [sub('Quick'), basic, sub('Dances'), dances, myAnimations(lib), el('div', { className: 'f-search' }, [input]), results];
  }

  /**
   * Plays an animation on the focused object: { id (an own clip name or a registry id), own,
   * kind, label | name }. Saved as its clip, so everyone sees it.
   */
  #applyClip(p) {
    const e = this.#entity();
    const set = { clip: p.id };
    if (!p.own && e.behavior && e.behavior.type !== 'none' && p.kind !== 'locomotion') {
      // Dancing while wandering would glide: it stands still for it, where it is now and facing
      // the way it faces (not back at its home spot), and Stop brings the movement back.
      this.paused.set(e.id, e.behavior);
      set.behavior = { type: 'none' };
      const root = this.entities.views.get(e.id)?.object;
      if (root) {
        set.position = [Math.round(root.position.x * 100) / 100, e.position?.[1] ?? 0, Math.round(root.position.z * 100) / 100];
        set.rotation_y = Math.round(((((root.rotation.y * 180) / Math.PI - (e.facing_offset ?? 0)) % 360) + 360) % 360);
      }
      this.notify(`${capitalize(p.label ?? p.name)}: it stands still for it. Stop lets it move again.`);
    }
    this.#edit(set);
  }

  /** Back to the automatic animation (and the movement an animation stopped, if it is still standing). */
  #stopClip() {
    const e = this.#entity();
    const paused = this.paused.get(e.id);
    this.paused.delete(e.id);
    const set = { clip: '' };
    if (paused && (e.behavior?.type ?? 'none') === 'none') {
      const { target_id: _target, ...behavior } = paused;
      set.behavior = behavior;
    }
    this.#edit(set);
  }

  // ---- Pose (pose-editor.js) ----

  /**
   * Pose: hold a humanoid (characters, library people, humanoid creatures) in a still pose by
   * hand: handles on the body and sliders per part, presets, copy / paste. Apply sends ONE edit
   * (the entity's pose, posing.js), drags show to the others about 4 times a second. Builders
   * only; hidden for bodies whose rig is no humanoid (anims.js rigInfo, measured by profile.js).
   */
  #renderPose(body, e) {
    if (!this.#canEdit()) return;
    const v = this.entities.views.get(e.id);
    if (!e.character && !v?.profile?.humanoid) return;
    body.append(this.#section('Pose', this.poser.panel(this.#poseTarget(e))));
  }

  /** The focused body for the pose editor (pose-editor.js target). */
  #poseTarget(e) {
    const id = e.id;
    const view = () => this.entities.views.get(id);
    const edit = (set) => this.send({ t: 'edit', id, set });
    return {
      id,
      name: this.#entityLabel(e),
      base: () => resolvePose(view()?.entity.pose),
      inst: () => view()?.poseInst?.() ?? null,
      preview: (p) => {
        const v = view();
        if (v) v.posePreview = p;
      },
      live: (p) => edit({ pose: p }),
      apply: (p) => {
        const now = view()?.entity ?? e;
        const set = { pose: p };
        if (p?.mask === 'full' && now.behavior && now.behavior.type !== 'none') {
          // A whole-body pose would glide along: it stands still where it is for it (as for an
          // animation), and letting go brings its movement back.
          this.paused.set(id, now.behavior);
          set.behavior = { type: 'none' };
          const root = view()?.object;
          if (root) {
            set.position = [Math.round(root.position.x * 100) / 100, now.position?.[1] ?? 0, Math.round(root.position.z * 100) / 100];
            set.rotation_y = Math.round(((((root.rotation.y * 180) / Math.PI - (now.facing_offset ?? 0)) % 360) + 360) % 360);
          }
          this.notify('It stands still for the pose. Let go brings its movement back.');
        } else if (!p && this.paused.has(id) && (now.behavior?.type ?? 'none') === 'none' && !now.clip) {
          const { target_id: _target, ...behavior } = this.paused.get(id);
          this.paused.delete(id);
          set.behavior = behavior;
        }
        edit(set);
      },
    };
  }

  // ---- Animate (anim-editor.js) ----

  /**
   * Animate: make an animation by hand on a timeline (keys posed like Pose), or fix any clip of
   * the library (trim, speed, loop, mirror, offsets at moments). Saving makes a clip of the
   * registry that every humanoid can play. Builders only; humanoids only (like Pose).
   */
  #renderAnimate(body, e) {
    if (!this.#canEdit()) return;
    const v = this.entities.views.get(e.id);
    if (!e.character && !v?.profile?.humanoid) return;
    body.append(this.#section('Animate', this.animator.panel(this.#animTarget(e))));
  }

  /** The focused body for the animation editor (anim-editor.js target). */
  #animTarget(e) {
    const id = e.id;
    const view = () => this.entities.views.get(id);
    return {
      id,
      name: this.#entityLabel(e),
      view,
      entity: () => view()?.entity ?? e,
      applyClip: (m) => {
        if (this.target?.view?.entity?.id !== id) return;
        this.#applyClip({ id: m.id, kind: m.kind, label: m.name });
        setTimeout(() => this.target && this.#render(), 400);
      },
      saved: () => (picks = null), // (the Animation section lists the new clip)
    };
  }

  // ---- characters (character.js): the shared editor of character-panel.js ----
  //
  // Sliders re-shape the character here at once (view.character.apply) and send the whole spec
  // as an update_entity a few times a second, so everyone else sees it follow the drag.

  async #renderCharacter(body, render, scroll = 0) {
    const t = this.target;
    const e = this.#entity();
    const data = await characterData().catch(() => null);
    if (render !== this.renders || this.target !== t) return;
    if (!data) {
      body.append(el('div', { className: 'f-note', textContent: 'The character data is not built on this server yet (npm run build:characters).' }));
      return;
    }
    this.renderedEntity = e;
    $('f-title').textContent = e.name ?? resolveSpec(data, this.#charSpec(e)).name;
    this.#current(null, '');
    this.#renderPlace(body, e);
    const host = el('div');
    body.append(host);
    characterEditor(host, {
      data,
      getSpec: () => structuredClone(this.#charSpec(this.#entity())),
      apply: (spec, { now = false } = {}) => this.#charEdit((s) => {
        for (const k of Object.keys(s)) delete s[k];
        Object.assign(s, spec);
      }, { now }),
      instance: () => this.entities.views.get(e.id)?.character,
      notify: this.notify,
      scroller: $('focus'),
      state: (this.charState ??= {}),
      onDrag: (d) => (this.dragging = d),
    }).render();

    // Like any creature: animation, movement, facing, a pose; and the usual object controls.
    this.#renderAnimation(body, e);
    this.#renderPose(body, e);
    this.#renderAnimate(body, e);
    body.append(this.#section('Rotation', this.#slider(Math.round(e.rotation_y ?? 0), 0, 359, (n) => this.#turnTo(n), '°')));
    body.append(el('div', { className: 'f-chips' }, [el('button', { textContent: 'Remove this one', onclick: () => this.#removeOne() })]));
    $('focus').scrollTop = scroll;
  }

  /** The character spec being edited: the local one while edits are on their way, else the entity's. */
  #charSpec(e) {
    if (this.charLocal?.id === e.id && performance.now() - this.charLocal.at < 2500) return this.charLocal.spec;
    return structuredClone(e.character ?? {});
  }

  /** Changes the focused character: live here, then sent (at most ~3 times a second, last one always). */
  #charEdit(fn, { now = false } = {}) {
    const e = this.#entity();
    const spec = this.#charSpec(e);
    fn(spec);
    for (const k of Object.keys(spec)) if (spec[k] === undefined) delete spec[k];
    this.charLocal = { id: e.id, spec, at: performance.now() };
    this.entities.views.get(e.id)?.character?.apply(spec, { local: true });
    clearTimeout(this.charTimer);
    const send = () => {
      this.charSentAt = performance.now();
      this.#edit({ character: { ...spec, reset: true } });
    };
    const wait = now ? 0 : 300 - (performance.now() - (this.charSentAt ?? 0));
    if (wait <= 0) send();
    else this.charTimer = setTimeout(send, wait);
  }

  // ---- widgets ----

  #current(thumb, label) {
    const img = $('f-current-img');
    img.src = thumb ?? '';
    img.classList.toggle('hidden', !thumb);
    $('f-current-label').textContent = label;
  }

  #section(title, content) {
    return el('div', { className: 'f-section' }, [el('div', { className: 'f-label', textContent: title }), content]);
  }

  #grid(items, onPick) {
    return el('div', { className: 'f-grid' }, items.map((it) =>
      el('button', { className: `f-tile${it.on ? ' on' : ''}`, title: it.title ?? it.label, onclick: () => onPick(it.id) }, [
        it.thumb ? el('img', { src: it.thumb, loading: 'lazy', alt: '' }) : el('div', { className: 'f-noimg', textContent: '◆' }),
        el('span', { textContent: it.label }),
      ])));
  }

  #chips(options, current, onPick, isOn = (k) => k === current) {
    return el('div', { className: 'f-chips' }, options.map(([k, text]) => el('button', { textContent: text, className: isOn(k) ? 'on' : '', onclick: () => (onPick(k), setTimeout(() => this.#render(), 350)) })));
  }

  #slider(value, min, max, onChange, unit = '') {
    const out = el('span', { className: 'f-value', textContent: `${value}${unit}` });
    let timer = null;
    const input = el('input', { type: 'range', min, max, value });
    input.addEventListener('input', () => {
      out.textContent = `${input.value}${unit}`;
      clearTimeout(timer);
      timer = setTimeout(() => (onChange(+input.value), setTimeout(() => this.#render(), 350)), 250);
    });
    input.addEventListener('keydown', (ev) => ev.stopPropagation());
    return el('div', { className: 'f-slider' }, [input, out]);
  }

  // ---- per frame ----

  update(dt) {
    this.time += dt;
    this.place.update(); // Move: the object follows the crosshair (before entities.update)
    this.poser.update(); // Pose: the handles follow the bones, the preview shows
    this.animator.update(dt); // Animate: playback, the preview on the body, the key's handles
    if (this.pending && this.target !== this.pending.source) this.pending = null; // the panel moved on
    if (this.pending) {
      // A detached walker/car: switch the panel to the new object once it is there.
      const v = this.entities.views.get(this.pending.id);
      const box = v?.object ? new THREE.Box3().setFromObject(v.object) : null;
      if (box && !box.isEmpty()) {
        const then = this.pending.then;
        this.pending = null;
        const words = `${this.#entityLabel(v.entity)} ${(v.entity.tags ?? []).join(' ')}`;
        this.target = { type: 'object', view: v, kind: kindOfText(words) ?? 'object', label: this.#entityLabel(v.entity), words: words.toLowerCase(), box };
        this.scope = 'one';
        this.choicesFor = null;
        this.#render();
        if (then === 'move') this.#startMove(); // "Move this one" on a street prop
      } else if (this.time > this.pending.until) this.pending = null;
    }
    if (!this.target) return;
    // The height line of the Place section follows edits from anywhere.
    if (this.placeNote?.isConnected && this.target.type === 'object') {
      const text = this.#heightText(this.#entity());
      if (this.placeNote.textContent !== text) this.placeNote.textContent = text;
    }
    // Keep the highlight on the (possibly rebuilt) target.
    if (this.target.type === 'building') {
      const b = this.#building();
      const v = this.entities.views.get(this.target.view.entity.id);
      if (b && v) this.target.box.set(new THREE.Vector3(b.x1, v.y0, b.z1), new THREE.Vector3(b.x2, v.y0 + CURB_H + b.height + (b.tower ? 4.5 : 1), b.z2));
    }
    if (this.target.moving) {
      // Walking people and driving cars: follow them.
      const v = this.entities.views.get(this.target.view.entity.id);
      const p = v?.movers?.position(this.target.prop, this.target.idx);
      if (p) {
        const size = this.target.box.getSize(new THREE.Vector3());
        this.target.box.setFromCenterAndSize(new THREE.Vector3(p.x, p.y + size.y / 2, p.z), size);
      }
    }
    if (this.target.type === 'object') {
      // Creatures move: follow them.
      const v = this.entities.views.get(this.target.view.entity.id);
      if (v) this.target.box.setFromObject(v.object);
      // A character changed by someone else (or the assistant): show its new values, unless
      // a slider is being dragged here.
      if (v?.entity.character && this.renderedEntity && v.entity !== this.renderedEntity && !this.dragging && !this.poser.busy && !this.animator.busy && !this.rerenderSoon && performance.now() - (this.charLocal?.at ?? 0) > 2500) {
        this.rerenderSoon = true;
        setTimeout(() => {
          this.rerenderSoon = false;
          if (this.target) this.#render();
        }, 200);
      }
    }
    const box = this.target.box;
    const size = box.getSize(new THREE.Vector3()).addScalar(0.15);
    box.getCenter(this.box.position);
    this.box.scale.copy(size);
    this.box.visible = true;
    this.box.material.color.set(this.place.active ? '#ffd27f' : '#7fefff'); // amber while it is being moved
    this.box.material.opacity = 0.55 + 0.45 * Math.sin(this.time * 4);
  }
}
