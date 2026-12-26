# Destruction: interface contract

Shared by the agents building destruction. Engine core and placed objects: `server/destruction.js`,
`public/js/destruction.js`, `public/js/destruct-data.js`, `public/js/fracture-worker.js`. Other kinds
(terrain, city buildings, street props / cars) plug in through the registries below. Keep this file
stable; changes go in "Changes" at the bottom.

## 1. Events

Units: meters, world space, `power` in damage points (same scale as health: pistol 25, sniper 90,
grenade 80 at its center). `seed` is a uint32 the server picks; every client uses it, so breaks look
the same everywhere.

```js
Hit   = { t: 'hit',   id, part?, p: [x,y,z], d: [x,y,z] /* unit, direction of travel */, w /* power */, s /* seed */,
          src: 'shot' | 'melee' | 'script' | 'tool', by? /* player id */ }
Blast = { t: 'blast', p: [x,y,z], r /* radius m, <= 60 */, w /* power at the center */, s /* seed */,
          src: 'item' | 'script' | 'tool' | 'fall' /* a toppled building landing */, by? }
```
`id` is the entity id. `part` is a string naming a piece of a compound entity (a city building, a
street prop), chosen by that kind (see 3). Power at distance d from a blast: `falloff(w, r, d)`
(destruct-data.js): `w * max(0, 1 - d/r)^1.3`, 0 beyond r.

## 2. State, ops and messages

World state (`server/world.js`, saved in `data/sessions/<id>.json` with the rest):
```js
world.damage = {
  on: true,                    // destruction switched on (default). Off: nothing new breaks; old damage stays.
  strength: 50,                // 0-100, how hard things break (the creator's slider; 50 when unset, see 3)
  rec: { [key]: Record },      // damage records
  protect: { [key]: true },    // protected things never take damage
  mat: { [key]: 'wood' },      // material overrides (destruct-data.js MATERIALS)
}
```
Record keys: `"<entity id>"` for a whole entity, `"<entity id>#<part>"` for a piece of a compound
entity (suggested: city building `"<city>#b<building key>"`, street prop `"<city>#p:<prop>:<idx>"`,
scatter instance `"<scatter>#i<n>"`). World-level state not tied to one entity: a key starting with `@`
(e.g. `"@craters"`), owned by the kind that registers that name.
```js
Record = {
  hp?, max?,              // health left / full (core: objects; others may use it)
  mat?,                   // material id used
  hits?: [ { p, d, w, s, k } ],   // marks to replay, oldest dropped past 24. Objects: p and d in the
                          // object's own frame (root-local, unscaled: worldToLocal of its root), k = src
  broken?: true,          // at 0 hp: fractured / wrecked / fallen (how it looks is the client's business)
  at?,                    // ms, last change
  data?,                  // free-form JSON for the kind (craters, collapsed floors...), keep < 16 KB
}
```
Ops (server -> clients inside the usual `{ t: 'op', op }`, applied by `world.apply`, saved):
```js
{ kind: 'damage', set: { [key]: Record | null }, ev?: [Hit | Blast], reset?: true }
//   set: records replaced (null = repaired / gone). reset: every record dropped first (repair all).
//   ev: the events that caused it (live effects only; not saved). Sent even when set is empty.
{ kind: 'destruction', on, strength, protect, mat }   // settings, always the whole four
```
Welcome: `m.world.damage` (the whole state). Records of removed entities are dropped by the server
(key `id` and `id#*`); `clear` drops all records, keeps `on`.

Client -> server (no client sends damage directly; it comes from validated item use, scripts, tools):
- item use (`server/equip.js`, existing `'use'` message). Hits may carry, besides `id` (objects) or
  `pl` / `k`: `e` (entity id of a non-object: city, terrain, scatter) and `part` (string <= 64) from
  the collider's info, e.g. `{ p, n, k: 'building', e: '<city id>', part: 'b12' }`. The client maps
  collider info to them with `partOfCollider(info)` (destruction.js): building `b<key>`, street prop
  `p:<prop kind>:<idx>` (solids.js key), parked car `car:<idx>`, traffic `traffic:<idx>`, scatter
  instance `i<n>`, terrain / road / sidewalk / park: no part. The server (equip.js) checks the entity
  exists and is not an object, then calls `session.destruction.hit({ id: e, part, p, d, w, src }, player)`
  -> your kind's `hit(ctx, entity, hit)`. Grenades / rockets call `session.destruction.blast(...)` ->
  every kind's `blast`. A shot's `w` is the item's damage amount, a blast's its explode amount.
- `{ t: 'destruction', do: 'repair', key? }` (creator only; no key = everything),
  `{ t: 'destruction', do: 'on' | 'off' }`, `{ t: 'destruction', do: 'strength', v: 0-100 }`,
  `{ t: 'destruction', do: 'protect' | 'unprotect', key }`.

## 3. Server: plugging in a kind (`server/destruction.js`)

```js
import { registerKind } from './destruction.js';
registerKind('city', {
  // Every validated blast, once per entity of this kind. Find your pieces in reach yourself.
  blast(ctx, entity, blast) {},
  // A validated hit on this entity (hit.part from the client's report, unchecked: check it).
  hit(ctx, entity, hit) {},
});
registerKind('@craters', { blast(ctx, null, blast) {} });   // world-level: called once per blast
```
`ctx`: `world`, `session`, `strength` (0-100), `get(key)`, `set(key, rec | null)` (collected into one op per event),
`isProtected(key)` (the entity id's protection covers its parts), `material(key, fallback)`,
`hpFor(mat, size)`, `damageFor(mat, power, src)` (after resistance), `falloff(w, r, d)`,
`rng()` (seeded from the event), `now`. Handlers are never called while destruction is off.
Entry points (`session.destruction`): `blast({ p, r, w, src, by })`, `hit({ id, part, p, d, w, src, by })`
(both clamp, rate-limit and seed), `repair(key | null, player)`, `setOn(bool)`, `setStrength(n)`,
`protect(key, bool)`, `setMaterial(key, mat | null)`.

Strength: `blast()` and `hit()` multiply the event's power by `strengthPower(strength)` (server/destruction.js:
0 -> x0.5, 50 -> x1, 100 -> x2.5) before any kind runs, so `ev.w` (and what clients get) is already scaled;
kinds that want more than that read `ctx.strength` (city buildings: how far a blast reaches into walls,
how much loss brings a section down, destruct-building.js `tuning()`).

## 4. Client: plugging in a kind (`public/js/destruction.js`, also `hooks.destruction`)

```js
import { destruction } from './destruction.js';
destruction.register('city', {
  // Records of your things changed: snapshot / late join (live false), ops (live true), repair (rec null).
  records(changes, { live, ev }) {},    // changes: [{ key, id, part, rec, prev }]
  event(ev) {},                         // optional: every Hit / Blast as it lands (live), before records
});
destruction.recordsOf(entityId)         // [{ key, part, rec }]: pull these when you (re)build a view
destruction.on                          // switched on for this world
destruction.strength                    // 0-100; destruction.setStrength(n), setOn(bool) send the builder messages
destruction.isProtected(key), destruction.materialOf(key, fallback)
```
Handlers are picked by the entity kind of the key's id (`'object'`, `'city'`, `'terrain'`, `'scatter'`,
`'water'`) or, for `@` keys, by that name. Module loading: the client core imports
`/js/destruct-object.js`, `/js/destruct-terrain.js`, `/js/destruct-city.js`, `/js/destruct-street.js`
when they exist (import map); the server core imports `server/destruct-terrain.js`, `destruct-city.js`,
`destruct-street.js` when they exist. Register at module top level. Nothing else to wire.

## 5. Shared helpers

`public/js/destruct-data.js` (browser and server):
- `MATERIALS[id]`: `{ hp, resist, breaks: 'shatter'|'splinter'|'crumble'|'dent'|'tear'|'fall', cap: '#hex', density }`.
  Ids: `glass, ceramic, wood, stone, concrete, brick, metal, plastic, fabric, plant`.
- `materialOf({ name, tags, category, kind, asset })` best guess, `hpFor(mat, size)`, `damageFor(mat, power, src)`,
  `falloff(w, r, d)`, `seedOf(...values)` (uint32 hash), `rng(seed)` (mulberry32, returns () => [0,1)).

`public/js/destruction.js`:
- `fracture({ surfaces, cells, seed, impact?, bias?, stretch?, mat })` -> Promise of chunks, in a Web Worker
  (`fracture-worker.js`). `surfaces`: `[{ position: Float32Array /* triangle list, 9 floats per tri */,
  normal?, attrs?: { name: { array, size } } (or uv?, color?), group }]` in any one frame. Chunk:
  `{ center, volume, size, min, max, groups: [{ surface, group, position, normal, attrs }], cap: { position,
  normal, uv } | null, neighbors: [chunk index], hull: Float32Array }`. Cut faces are in `cap` (fill them
  with `capMaterial(mat)`). Inner cells are closed too (caps where a Voronoi face lies inside the object).
- `fractureObject(root, { cells, seed, impact?, bias?, stretch?, mat, meshes?, gate? })` -> Promise of
  `[{ group, center, volume, neighbors, hull, size, min, max }]`: the meshes under `root` cut, chunk groups
  in root's frame, each sub-mesh stored in its source mesh's exact vertex layout (same attributes, types,
  interleaving), so it draws with already-compiled shaders. `gate`: an async function awaited between the
  worker and building the meshes (spread work over frames). Null past 60k triangles (use `wreck`).
- `destruction.warm(object)` -> Promise: compiles what `object` draws with (renderer.compileAsync) before
  you show it. New materials / vertex layouts otherwise stall the frame they first appear in.
- `debris.add(mesh, { velocity, spin, hull?, mass?, settle: 'rubble' | 'fade', life?, onRest? })`:
  flying debris, local only, under one budget (`debris.free()` slots, 64 bodies). False when over
  budget: put the piece at rest yourself or drop it. Rubble ends static; `onRest(mesh)` hands it back.
- `capMaterial(mat)`: the plain material for cut faces.
- `wreck(root, { seed, dir, power, live, char, tilt, at })` -> `undo()`: the "wrecked" look for things a
  cut looks wrong on (cars, machines): materials charred, tipped and sunk a little, and while `live`
  smoke and sparks. Un-merge first (merge.js) if the thing is drawn merged.
- `puffs.dust(at, { color, count, spread, seed })`, `puffs.sparks(at, { seed })`, `puffs.smoke(at, { seconds })`
  -> stop(): cosmetic particles under one budget. `debris.clear(owner)` drops live pieces whose
  `mesh.userData.owner === owner` (set it on what you add, then repair can clear them).
- `solidMeshes(root)`, `disposeTree(obj)`, `partOfCollider(info)`.
- physics.js (hooks.physics): `addDebris(...)` / `removeDebris(body)` (used by `debris`), `refitObject(id)`
  (an object's collider made again from what is drawn now), `shotGroups` (query groups that skip flying
  debris: item rays use it). Meshes with `userData.noCollide` get no collider (rubble is walked over).
- Scripts (docs/script-api.md): `world.explode(at, radius, power)`, `e.damage(n)`, `e.repair()`,
  `world.repair()`, `e.damaged`, `e.broken`, `onBreak`, `onDestroyed` -> script channel items
  `['boom', p, r, w]`, `['dmg', id, w]`, `['repair', id | null]` -> `session.destruction` (src 'script').
  Blasts with src other than 'item' show the fireball on every client (destruction.js).

## 6. Repair and switching off

- Repair (assistant `set_destruction`, focus-mode Repair button, `/repair`): the records go
  (`set: { key: null }`, or `reset`). Handlers restore the intact look; the client drops rubble and debris
  of those things. Repairing an entity id repairs its parts too.
- Off: hits and blasts still show their flash, but nothing new is damaged and no op changes records.
  Damage already done stays until repaired. Protected keys are skipped the same way.
- Only the creator (`server/scripts.js` `isCreator` / `canEdit`) switches, sets the strength, protects, sets
  materials or repairs. Any player damages things while it is on. UI: the top bar's "Destruction" button
  and `/destruction` (public/js/destruct-panel.js: strength slider, on / off, repair all), focus mode on a
  building or object (the slider row), `/destruction strength <0-100>`, the assistant's `set_destruction`
  `{ strength }`. `clear` keeps `on` and `strength`.

## Changes
- 2026-12-13: first version.
- 2026-12-13: hit routing spelled out (partOfCollider part names, server path); module loading; wreck(),
  puffs, debris.clear, solidMeshes, physics addDebris / refitObject added to the helpers.
- 2026-12-13 (city buildings): city-layout.js picked each city's style palette with
  `sort(() => rand() - 0.5)`, which orders differently in Node and in the browser (and between
  browsers), so server and clients disagreed on buildings (floors, styles, footprints) and on every
  random draw after it. Now a seeded Fisher-Yates shuffle: the same everywhere. Existing cities get new
  building styles once. Anything that replays city.js's random stream on the server (street props)
  now matches the browser. Buildings: `public/js/destruct-building.js` (shared panel grid, record data
  format); physics.js `buildingShape(cityId, b, y0)` / `refreshBuilding(cityId, key)`; city.js
  `view.damage` (`spans`, `meshes`, `group`, `onDispose`). The client dispatcher also forwards
  `streetUpdate(dt)` if destruct-street.js exports it.
- 2026-12-13 (core): fracture() / fractureObject() carry every vertex attribute and rebuild chunks in the
  source mesh's layout (no shader stalls); fractureObject `gate`, `destruction.warm()`, physics `shotGroups`,
  `userData.noCollide`, the script API line. Contract otherwise unchanged.
- 2026-12-13 (street props, parked cars, traffic): record keys `"<city>#p:<kind>:<idx>"` for lamp, bin,
  hydrant, bench, shrub, tree, car (parked cars; their hits arrive as `car:<idx>`), signal / stop (traffic
  light poles and stop signs, idx as in street-damage.js `signalPoles()` / `stopSigns()`), and
  `"<city>#t:<idx>:<n>"`, a traffic car wrecked at simulation step n (data `{ car, n, lane, s, x, y, z, a }`).
  Shared numbers and keys: `public/js/street-damage.js`. Hooks: city.js PropSet placements may carry `gone`
  (left out of the set; solids.js drops its collider / parked-car proxy) and `rev` (bumped when its matrix
  changed: solids.js makes its collider again), `view.lampLights()`; traffic-sim.js `setWrecks(list)`
  (a wrecked car leaves at its step on every client, the lane gets a hazard cars slow down and swerve for,
  its slot is refilled RESPAWN steps later); traffic.js StreetControls `poles` / `signs`. A thrower's
  client may add `"<city>#traffic:<idx>"` entries to a blast's `near` (distance on its screen); the server
  uses them when present, else its own run of the traffic simulation. A wrecked car may burn and go up a
  moment later (a blast of its own, src 'tool'); chains are capped (street-damage.js `BURN`).
- 2026-12-13 (terrain, nature): `registerKind` handlers of `@` kinds may have `repairs(key, world)`: true
  when repairing `key` should drop that world-level record too (server/destruction.js `repair`; the
  assistant's repair list also accepts a registered `@` key). `@craters` says yes for terrain ids.
  Crater record data `{ v: 1, c: [[x, z, R, D], ...] }`; scatter copy records `"<scatter>#i<n>"` with
  data `{ k: 'fall' | 'snap' | 'flat' | 'gone' | 'crack' | 'crumble', a: azimuth, h?: snap height share }`,
  n the index in `placeScatter` (public/js/destruct-ground.js, shared by entities.js and the server).
  Hooks: entities.js `placeScatter` (replaceable), `viewHooks`, scatter `view.redraw()`; copy flags
  `hidden` (not drawn) / `gone` (no collider, solids.js); water view `rebakeArea(x0, z0, x1, z1)`.
- 2026-12-13 (ground marks): world-level record `"@marks"` (server/destruct-terrain.js, browser
  public/js/destruct-marks.js, maths in destruct-ground.js `markFor` / `addMark` / `marksOf`): where the
  ground does not dent, a blast near it leaves a mark (scorch, cracks, a broken middle, rubble, embers
  while fresh). Data `{ v: 1, m: [[x, y, z, R, kind, owner?], ...] }`, kind `'a'` asphalt (roads,
  parking, crossings), `'p'` paving (sidewalks, plazas), `'g'` grass (city parks: a decal, no dent),
  `'f'` the floor of a placed building or stage (owner: its id; y is the blast's height, the browser
  finds the floor by a ray down), `'d'` bare ground (no terrain there, or the terrain's outer edge).
  Not on city buildings (destruct-city.js) or water; none where a crater forms. At most 96, the oldest
  go; one of a kind on top of another widens it. Repairing a terrain, a city or a marked object clears
  them (`repairs`). Craters got bigger (craterFor: a grenade digs R 2.25 m, D 0.8 m; CRATER.scorch 2.1)
  and throw clods of dirt that stay on the rim. Client core: handlers may have `impact(hit, action)`,
  called by `destruction.impact(hit, action)` from equip.js for every shot, swing or landed projectile
  that does not explode (on the shooter's client at once, on the others from the 'fx' message; hit
  `{ point, normal, kind, id? }`, kind the collider kind): cosmetic and local, nothing is sent. Shots on
  the ground kick up dirt or sparks and chips, and leave a small mark that fades (only while destruction
  is on). destruct-terrain.js gives destruct-marks.js the terrain's drawn height (`useDrawnGround`).
  Puffs (and the marks' decals) are left out of passes that draw the scene with one override material
  (WebGL's GTAOPass), where their squares darkened what was behind them.
- 2026-12-13 (destruction strength, gradual buildings): `world.damage.strength` (0-100, default 50) and the
  settings op `{ kind: 'destruction', on, strength, protect, mat }`; `{ t: 'destruction', do: 'strength', v }`;
  `ctx.strength`; event power scaled centrally by `strengthPower()` (default x1: objects, ground and street
  unchanged at 50). City buildings (destruct-building.js): panels split into 4 x 4 cells; record data
  version 2 `{ v: 2, n, x: cells gone (bitset), g: glass, p: hit cells (packed), k?: [per section: the floor
  it is down from, -1] }` (version 1 records are read: holes become all their cells, a collapse becomes
  its sections down). Blasts take cells within a reach that grows slowly with power (a ragged hole that
  widens with every hit); the footprint is split into sections (~10 m, on bay lines) that come down on
  their own from the floor whose walls failed, neighbours following, the rest of a segment when most of it
  is down; a heap per group of fallen sections. Browser: cut along cell lines, torn jambs, doll's-house
  floors at a fallen neighbour; every cell that goes is thrown out (physics pieces under the debris budget,
  then cheap instanced chunks without bodies); a collapse falls in floor bands that break up into chunks on
  the growing heap. `buildingShape()` gained `secs`, `nsec`, per segment `xs`, `zs`, `sec0`, per side `sec`.
- 2026-12-13 (ground marks, follow-up): WebGPU frees a render pipeline with the last object that drew
  with it, so a material made and disposed per effect has its pipeline built again every time (a long
  frame and a GPU stall each). equip.js now takes its effect meshes (muzzle flash, tracer, impact flash,
  fireball, projectile ball) from pools and never disposes them; destruct-marks.js keeps its warm-up
  objects (out of the scene, not disposed) and starts the warm-up by real time (frame times are
  clamped). post-gpu.js (high, ultra): what writes no depth (puffs, decals, glows) leaves the scene
  pass's normal output as it was (alpha 0 there; that output blends like the material), so smoke and
  dust no longer leave a light square in the ambient occlusion behind them.
- 2026-12-16 (kit buildings, shared placements): city buildings are assembled from kit pieces on a plan
  shared by browser and server, `public/js/facade-plan.js` (`buildingPlan(b, y0)`: tiers, floor lines,
  window bays, `planOpenings(seg, side, f)` with an opening `kind`; `intactBoxes(b, y0)` for the intact
  colliders, one box per tier). `buildingShape()` takes its segments from the plan, so Art Deco setbacks
  are segments like a tower's podium (`seg.upper`: no ground floor) and `openings()` is `planOpenings()`.
  Party walls are blank as high as the neighbour reaches (layout `b.cover = { s, n, e, w }`, m above the
  curb), windowed above. Layout `overrides[key].hidden` leaves a lot empty (no geometry, collider or damage).
  Street props: `public/js/city-props.js` `cityProps(e)` places every prop for city.js and for
  server/destruct-street.js `placements()` (the server no longer runs facade.js): the shared stream draws
  one value per building (its seed; facade.js draws from that building's own stream), newspaper boxes
  (new kind `newsbox`, STREET entry, breaks by falling) come from a stream of their own. city.js
  `view.damage.setHidden(key, on)` (destruct-city.js calls it from hide() / restore()): a damaged building
  leaves the far impostor boxes (which also cast the buildings' shadows: the detailed chunk meshes cast none)
  and the instanced window detail; overlay meshes cast shadows where their source mesh has
  `userData.overlayShadow`. Wall meshes carry a `wgrime` vec3 attribute (weathering; geometry without it, like
  flying debris, draws plain); TexBatch rubble chunks follow the wall's layout.
- 2026-12-17 (buildings fall two ways): city building record data v2 gains `t?: [[g, f, mode, a, seed], ...]`, one
  entry per collapse (heap group "g:f": segment, floor), mode 0 pancake / 1 topple, a the fall direction in
  degrees (0 = +x east, 90 = +z south), seed uint32; older records (no t) are all pancakes. The server decides
  (destruct-building.js `chooseFalls` after `settle`, seeded from the event and the building): pancaking is the
  rule; a tall, slender part failing low down with lopsided damage (one side or a base corner blown out)
  sometimes topples toward the damage (`toppleChance`, chances in `FALL.topple`, scaled by the strength's
  `tuning().topple`); a topple brings the rest of that segment down from that floor with what stands on it.
  `settle` also brings down what stands on a side whose wall is (nearly) all gone on a floor (`tuning().side`).
  A toppled part leaves a smaller heap at its foot (`FALL.keep`; a permanent strip along the fall line exists
  behind `FALL.strip`, off). When it lands the server fires blasts along the fall line, timed to the browser's
  animation (`toppleCurve`), in a few waves, src `'fall'` (new: no fireball; cars it wrecks do not go up), the
  falling building itself left out. Chains: buildings an impact brings down may topple and land in turn, but
  their impacts only knock holes (one generation), and at most `FALL.impact.knockMax` knock-on collapses
  per world in `FALL.impact.windowMs`. Browser (destruct-city.js): a topple creaks, cracks and leans, turns
  over its hinge ever faster, its floor bands parting, and breaks up where it lands into a field of big
  chunks and slabs with fixed colliders (physics `addFixed`, kind 'debris'); loose debris (that field, the
  cheap chunks, fractured pieces at rest) sinks away and is gone `DEBRIS_LIFE` (15 s) after it landed; late
  joiners see the end state. equip.js `sound(name, at, far)` gained 'creak', 'crack', 'rumble' and a range.
  Live building changes now redraw (and remake their colliders) once per frame, not once per op.
- 2026-12-17 (collapse patterns): a collapse is a pattern of phases (crush floors, tip over a hinge, slide,
  fall off, stop), data in `public/js/destruct-building.js` (`PATTERNS`, `fallMotion`), the same motion on the
  server (impact timing) and in the browser. City building record data v2 `t` entries grew to
  `[g, f, m, a, seed, n?, q?, y?, r?, k0?, k1?]` (trailing zeros left off; old 5-number entries read as before):
  m `MODE` 0 pancake, 1 topple, 2 crushTopple (n floors crush, a beat, it tips), 3 slump (n floors crush, it
  stays standing tilted q/10 degrees, turned y/10), 4 lean (stuck: n floors crush on the weak side, it leans q/10
  degrees over its trailing edge and stays), 5 shear (high failure; n = 0: the top slides q/10 m and tips off;
  n > 0: it tips q/10 degrees, then drops through n floors, f the lowest of them), 6 peel (façade peel: bays
  k0..k1 of side q, floors f..f+n-1 lose all their cells and fall into the street; the floors behind stand
  open), 7 hang (crushes n floors, tips over its leading edge and rests on a neighbour at q/10 degrees); y on
  a pancake is its twist; r on a let-go body is the posed mode it came from. Slump, lean and hang are posed:
  `posedOf` gives their matrix, the browser draws them moved, `colliderShapes` moves their colliders,
  `blastBuilding` / `hitBuilding` damage them in their own frame; `releaseBodies` lets one go (its own floors'
  walls gone, its stump failing, or, for a hang, the server's test that its neighbour came down where it rests:
  server `releaseLeaners`): a lean or hang topples on from where it stands, a slump topples or pancakes. A peel
  is not terminal: `settlePeels` brings what stood behind it down when a later blast reaches the peeled zone
  (`blastBuilding` returns `peels`) or breaks cells around it, re-rolled with a peel less likely; peeled
  panels do not count as structural loss in `settle` (`s.peeled`); at most three peels per building.
  Choice (`pickPattern`, seeded, server only): research tables (scratch `collapse-research`) by height band
  (low < 8, mid 8-19, tall 20+ floors), structure (`structureOf`: masonry, steel, concrete, glass) and damage
  (side, corner, even, high, partial), then rules (slenderness along the fall, masonry never topples whole,
  8-16 floor concrete, a neighbour in the way holds a hang or is fallen on, a party wall blocks tipping),
  `PATTERNS.tipFactor` (1 = the user's wish; 0.4 sober realism), `calib`, the strength (`tuning().topple`,
  `tuning().peel`) and variety from the server's per-world history (`env.history`: a dramatic pattern seen
  within 90 s and 300 m x 0.25, at most one topple per ten collapses, the last eight keep the quarter steady).
  Measured offline over the demo city (players' damage mix): 76 % stay in place (pancake 27, slump 12,
  peel 37), 24 % go over (crushTopple 12, hang 5, shear 4, lean 3, topple 0.5). Impacts: blasts (src 'fall')
  where each floor band lands (`landingsOf`, the browser's motion) for everything that goes over, a peel's
  sheet lighter (`FALL.impact.peel`), a hang's crunch on its neighbour (`FALL.impact.hang`); chain caps as
  before. Timing (research): tipping takes 3-10 s (`toppleCurve`: 12 floors about 5 s, 30 floors about 8 s),
  slow at first; a crushTopple pauses 0.3-1 s after its crush; pancakes drop at g / 1.65^2; every collapse is
  telegraphed 1-2 s (creaks, cracks, dust, popping glass). Browser: one stepper for every body pattern, tall
  ones (20+ floors) breaking into chunks between 10 and 25 degrees; the rubble field of what fell over shows
  the building's own wall material on its pieces (instanced per shape and material: slabs, blocks, wedges,
  lumps; broken faces dark), the cheap flying chunks are battered lumps; a collapse that fails to start or step
  ends in the end state (never half-animated).
- 2026-12-17 (city craters): world-level record `"@pits"` (server/destruct-terrain.js, browser
  public/js/destruct-pits.js, maths in destruct-ground.js `pitFor` / `addPit` / `pitsOf`, `PIT`): a blast on a
  city road, sidewalk, plaza or park breaks through the surface and digs a pit under it. Data `{ v: 1, p: [[x, y,
  z, R, D, kind], ...] }`: y the surface at its middle, R the radius of its opening, D its depth, kind `'a'`
  asphalt, `'p'` paving, `'g'` grass. Size from the blast like a crater (about half a soil crater's radius on
  asphalt and paving: a grenade opens 2 m across and 0.4 m deep, a rocket 2.2 m; a park digs like soil), the
  world's strength scaling it through the power; merged where they overlap (deeper, wider), at most `PIT.max`
  (64). Not inside a building or placed structure, not from a building landing. Repairing a city fills them in
  (`repairs`). The mark still forms around it. Browser: the opening is a jagged polygon of `PIT.sides` corners
  seeded by position, kept off building footprints and inside the city; every city ground surface (road,
  sidewalks, curbs, road paint, park grass, flat street props, the flattened terrain under the city) drops its
  fragments inside the openings: destruct-pits.js `cutHoles(material)` adds the test to those materials when
  their view is built (WebGPU: `maskNode`; classic: an `onBeforeCompile` patch, plus a `customDepthMaterial` for
  shadow casters), no change in city.js / realism.js / terrain.js; the nearest 48 openings are tested (a uniform
  list and a small texture, written only when pits change). Under each opening a pit mesh (crater-patch.js
  `buildPit`, in crater-worker.js): the cut face of the surface layer, a ledge, a rough bowl in the crushed-stone
  base and the earth, scorched at the bottom; water in it while the weather is wet. Colliders: the city's road and
  block boxes (physics.js `#buildCity`) a pit's square overlaps are swapped for the pieces around it plus a
  heightfield with the pit dug in, and the land's heightfield under the city is lowered there
  (destruct-terrain.js); players and cars dip in. Rubble (destruct-marks.js): slabs of the broken surface heaved
  up around the opening, loose pavers, turf, chunks thrown out, gravel in the bottom; a mark around a pit has no
  painted broken middle and its decal and embers are cut open over it. A building landing (blast src `'fall'`):
  marks in capital kinds `'A'`, `'P'`, `'G'`, `'F'`, `'D'` (destruct-ground.js `markKind`): crushed, cracked and
  patched, no scorch, embers, smoke or sparks (craters it digs in terrain: dust only); every browser that sees
  the impact land opens a pit under it (`pitFor(b, above, kind, true)`: wider, shallower, grey with dust; no
  record) that fills while the debris sinks away and closes by `DEBRIS_LIFE` (destruct-city.js), its rubble
  sinking with it; a reload or a late joiner sees the patched mark only, as with the debris.
- 2026-12-18 (collapse patterns, after a playtest): new fall mode `m` 8 tiltPancake (a medium building leans
  q/10 = 3-8 degrees toward the damage `a` as its base gives way, then pancakes; a pancake group, no body;
  old clients read it as a pancake). Only a slender part tips over at all (`PATTERNS.tip`: its height / its
  depth along the fall at least 2.5; a tower segment or setback tier can be one); fat parts come down in
  place (medium and tall: tiltPancake, low: pancake), and a share of one-sided pancakes of medium and tall
  buildings lean a little first (`PATTERNS.tiltPancake.share`). Persistent states stay physical: a stuck lean
  at most 10 degrees, a slump at most 3 degrees and 1 degree of twist (it sits on its rubble), a hang only
  where its leaning face meets what stands in front of it (`hangContact`: swept against the neighbours'
  tiers or sections as high as they still stand, `obstacles[].boxes` from the server; else it falls on), a
  squat sheared top tips only 3-8 degrees before it drops. What falls over passes through what stands in its
  way and lands on the ground (browser); the server fires its impacts in two passes: where its bands cross
  buildings (roofs, walls) and where they reach the ground. Pancakes of wide blocks come down slower and floor
  by floor (destruct-city.js `PANCAKE`: g by footprint, speed lost at each crushed band). Debris is chunkier
  (fewer, bigger slabs and wall panels; fewer, bigger flying chunks) and `DEBRIS_LIFE` is 10 s. A floor band
  that reaches the heap is crushed into it over half a second (no longer gone in a frame). destruct-city.js
  draws damaged buildings, falling floors and rubble with its own copies of the city's materials (`own`):
  city.js batches its chunks per material (WebGPU BatchedMesh), and the same material on plain or instanced
  meshes could fail to build its pipeline, leaving damaged walls undrawn.
- 2026-12-18 (collapses under rapid-fire big blasts): at most `ANIM.max` 6 collapses play at once (and
  `ANIM.pieces` 90 falling layers); falls start one per frame, the nearest first, and one that waits longer
  than `ANIM.wait` 0.6 s shows its end state at once, in dust. A damaged building's cut is budgeted within its
  overlay group too (a group whose cuts do not fit goes on next frame, drawn as it was). A chunk's first two
  overlay groups hold 4 buildings, later ones 8 (fewer draw calls in a district in ruins). The warm-up draws
  every building material with the vertex layout the overlay uses (pipelines are no longer built in the
  middle of a fight). `FIELD_MAX` 800. Server: the state of a neighbour is read once per record (where
  falling bands land, chooseFalls' obstacles) and only buildings within reach are looked at; per-step times
  in destruct-city.js `perfStats` and per kind in destruction.js `eventStats`. city.js hides a chunk's
  impostor mesh when all of its buildings are damaged (an empty impostor geometry failed to compile).
- 2026-12-18 (how many fall over, the user's wish): `PATTERNS.over` sets the share of whole collapses
  (peels aside) that go over for a slender part hit on one side or giving way in part: medium 0.06 and tall
  0.49 per roll, which over the demo city makes 10% and 50% of such buildings (each part rolls); fat parts
  (`PATTERNS.tip`) and low buildings stay as they were (none). The world's strength and `tipFactor` scale the
  odds (tall: 40% at strength 0, 60% at 100). The tables still set the mix among what goes over
  (crushTopple first, topple rare, hang only on contact). `calib` now only applies where `over` does not
  decide (low buildings, all-round and high damage). Variety: a pattern seen nearby lately gives way to
  another one that goes over (same share); the rolling correction compares the last eight with their own
  chances (`p` in the server's history, `info.pOver`). Records unchanged.
- 2026-12-18 (slabs, hangs that slide down, after a playtest): a part tips over only if slender both ways
  (`slenderOf`: its height at least `PATTERNS.tip` x the longer side of its own main tier's footprint, and
  that footprint at most `PATTERNS.tipAspect` 1.8 times longer than wide); a slab never falls on its long
  side (it pancakes or leans a little first), a tower on a slab podium is judged by the tower. A posed body
  too fat to tip that is let go pancakes. A wide tiltPancake crumples as it leans (at most 4 degrees, coming
  down from the start). `PATTERNS.over` medium 0.1, tall 0.49. A hang is no longer an end state: it holds
  `FALL.slide.hold` 0.5-1.5 s against what it hit (creaking, dust and bits falling from where it touches),
  then the server lets it go (a hit of no power on it: releaseBodies, a hang always to a pancake, r 7) and
  it slides down the face it leaned on, breaking up from the top (destruct-city.js `crumble`), its foot
  crushing on the heap; the server's blasts scrape that face from the highest place it touched down to the
  street and hit the street at its foot (`FALL.slide`). Its record ends as that heap. A hang no timer is
  waiting for (the server restarted, an old record) slides down the next time the building is damaged.
- 2026-12-18 (city craters, big blasts): `PIT.maxRadius` 20 m (was 8), `PIT.maxDepth` 6 m (was 3; a big pit at
  most 0.2 R + 2 deep), `PIT.sides` 40 (was 20): a 60 m blast at full power digs 40 m across. The opening is a
  broad uneven round with a jagged edge whose teeth stay about the same in meters at any size; deeper down the
  bowl rounds off (crater-patch.js `pitRing`), with a flatter floor in a bigger pit (`pitBowl`), layered earth
  on its walls and more rings as it grows. Browser: the ground is only cut where a pit is drawn (destruct-pits.js:
  the openings the shaders test are the pits in a drawn mesh; one that cannot be built is not cut), drawn in a
  mesh per 48 m cell (a change remakes its cell, at most four times a second), all 64 openings tested; colliders
  half a second after the last change, only the boxes and heightfields whose pits changed. Marks: a new mark over
  two or more overlapping ones joins the nearest instead of stacking (destruct-ground.js `addMark`); a landing's
  patched middle is a soft, light shade (it read as a black polygon); a mark adds its smoke at most every 0.8 s.
- 2026-12-18 (streets): parked cars fill about half of every parking lane (city-props.js `moreCars`, a stream of
  their own appended after every older placement, so older `p:car:<idx>` keys keep their cars) and face their
  lane's traffic; they keep out of the bus zones (`streetZones`, shared with the browser's bus shelters).
  Browser: a damaged or wrecked parked car and a traffic wreck follow the ground a crater lowered under them
  (destruct-street.js `#sink`: down by destruct-pits.js `pitDent`, tilted with it, back when the pit closes).
  The street clutter of street-life.js (shelters, racks, café tables, sheds ...) is decoration: not breakable,
  but whatever stands in a pit's opening is taken away.
