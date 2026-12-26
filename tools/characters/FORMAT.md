# Character format (MakeHuman-based parametric humans)

Contract between the **build pipeline** (`tools/characters/build.mjs`, run with
`npm run build:characters`; self-check `npm run test:characters`) and the **runtime**
(`public/js/character.js`).

Source: MakeHuman data, all CC0 since 2020: base mesh hm08, targets and modifier
definitions (makehuman repo), the "game_engine" skeleton and its weights (MPFB2's JSON
form of MakeHuman's game_engine rig), proxies (clothes, hair, eyebrows, eyelashes,
teeth, tongue, eyes), skins and eye materials (makehuman_system_assets_cc0.zip). The
wardrobe adds MakeHuman's asset packs (community clothes and hair, each pack CC0 or
CC-BY) and anything dropped into `data/characters/inbox/`: see "Wardrobe sources".
`LICENSE.json` in the output records sources, commits and the licence, author and source
of every item.

Tools: `build.mjs` (`--offline`: no downloads; `--fresh`: rebuild cached wardrobe items;
`--expressions`: only re-bake the face expressions into the current output),
`analyze.mjs` (measures the safe modifier ranges into `limits.json`; `--stacks` checks the
limits), `test.mjs` (self-check). The build writes to `data/characters/mh.building` and swaps
it in at the end, so a running game keeps its data meanwhile.

Search this file for **CHANGED:** to find where the output differs from the first
version of this contract.

## Space and units

Meters, Y up, the character faces **+Z**, its left side is **+X** (MakeHuman's axes
scaled by 0.1). The base mesh stands with MakeHuman's ground joint at y = 0. Shapes move
the feet (height scales about the hips), so after baking put the feet back on the
ground (the `Root` bone head is MakeHuman's ground point under the feet; the lowest
vertex is about 1 mm above it).

## Output: `data/characters/mh/` (git-ignored; served at `/assets/characters/mh/...`)

### `body.glb`

Nodes: the skeleton (53 bones, root `Root`) and four skinned meshes on it, all with the
same skin: `body`, `eyes`, `teeth`, `tongue`. **No glTF morph targets.**

- **Bones have identity rest rotations** (their axes are the model axes). A bone's local
  position is `head - parent.head`; its inverse bind matrix is `translate(-head)`. So a
  refit only moves bone positions.
- `body`: UVs (hm08 default UV set, which the skin textures use), normals, skin weights
  (top 4 of MakeHuman's game_engine weights), material `skin` (flat MakeHuman default
  tone, no texture).
- **CHANGED: the body mesh keeps 506 helper vertices.** Vertex layout of `body`:
  - `0 .. 13379`: hm08 body vertices, index = MakeHuman vertex index;
  - `13380 .. 13885`: MakeHuman helper vertices for tongue, eyes and teeth
    (`targets.json.hidden`). No face uses them; they are never drawn. The face targets
    move them, and the eyes, teeth and tongue are fitted to them;
  - `13886 .. 15022`: copies of body vertices split by UV seams (`targets.json.seams`
    lists `[copy, original]`; positions are always identical).

  vertexCount = 15023 = `targets.json.vertexCount`. All other helper geometry (tights,
  skirt, hair and eyelash helpers, joint cubes, genitals) is removed.
- `eyes` (high-poly eyes, brown texture with a transparent cornea: alphaMode MASK),
  `teeth`, `tongue`: MakeHuman proxies, fitted. **Their refs are in
  `proxies/eyes.json`, `proxies/teeth.json`, `proxies/tongue.json`** (`inBody: true`, no
  GLB of their own). The refs point at the hidden helper vertices, so refitting them like
  any proxy follows every face target exactly (eye size, mouth...).

### `targets.bin` + `targets.json`

`targets.json`:
```
{ format, units: "meters", vertexCount: 15023, bodyVertexCount: 13380,
  hidden: [13380, 13886],                 // [start, end) of the hidden helper vertices
  helpers: { tongue: [start, count], "l-eye": [...], "r-eye": [...], "lower-teeth": [...], "upper-teeth": [...] },
  seams: [[copy, original], ...],         // UV seam copies (for welding normals)
  targets: { "<target-name>": { offset, count, scale } } }
```
At `offset` (bytes, always a multiple of 4) in `targets.bin`: `count` × uint32 vertex
indices (ascending), then `count` × 3 × int16 deltas; delta in meters = int16 × `scale`.
Several entries may share one block (the same `offset`): targets whose indices and deltas
are byte-identical are stored once (about half of them; `tools/characters/pack-targets.mjs` does
the same to files built before). Read every entry by its own offset and count, and never write
into the arrays. Indices are body-mesh vertex indices (layout above). Seam copies carry the same deltas as
their original, so applying a target needs nothing else. Target names are MakeHuman's
target paths, e.g. `nose/nose-trans-up`,
`macrodetails/height/female-young-averagemuscle-averageweight-maxheight`.

**CHANGED: optional young pack.** `targets.bin` holds every target for ages 25-90
(795 targets, 13.1 MB with shared blocks; 26.4 MB before). The macro targets for ages 1-25
(`baby`/`child` combinations, 224 targets, 5.6 MB; 18.2 MB before) are in `targets-young.bin` + `targets-young.json` (same format,
same vertex layout). Without them the Age slider runs from 0.5 (25 years) to 1
(90 years); a runtime that loads the young pack can lower it to `youngMin` (0) and add
`macro.youngTargets`.

### `joints.json`

```
{ format, rig: "game_engine", order: [bone names, parents first],
  bones: { "<bone>": { parent, head: [x,y,z], tail: [x,y,z] } },
  deltas: { "<target-name>": { "<bone>": [hx,hy,hz, tx,ty,tz] } } }
```
joint = base + Σ weight × delta (same weights as the mesh targets). Bones and targets
without a listed delta don't move (|delta| < 0.01 mm is dropped). Heads and tails are
MakeHuman's joint positions (means of the joint helper cubes, which the targets move);
the tail is informational, since rest rotations are identity.

Bone names (UE4-style): `Root`, `pelvis`, `spine_01..03`, `neck_01`, `head`,
`clavicle_l/r`, `upperarm_l/r`, `lowerarm_l/r`, `hand_l/r`,
`thumb|index|middle|ring|pinky_01..03_l/r`, `thigh_l/r`, `calf_l/r`, `foot_l/r`, `ball_l/r`.
anims.js `rigInfo` maps all of them (family "generic", bind reference, spine 3, fingers
included); `libraryClips` returns idle/walk/run for body.glb.

### `modifiers.json`

```
{ groups: [{ id, label, parent? }],
  modifiers: [{ id, group, label, description?, min, max, default, targets, macro?, symmetric?, youngMin? }],
  macro: { ethnic: [3 ids], variables: {...}, targets: [...], youngTargets: [...], ageYears },
  regular: "<rule text>" }
```
- `id` is MakeHuman's modifier name (as in .mhm files): `group/name`, e.g.
  `nose/nose-trans-down|up`, `macrodetails/Gender`. Groups and labels come from
  MakeHuman's slider definitions (`main`, `gender/breast`, `face/nose-size`, ...).
  `symmetric` names the mirrored left/right modifier.
- **Regular modifiers** (min -1 or 0, max 1, default 0):
  `targets: [{ target, side: "decr" | "incr" }]`;
  weight = `max(0, -v)` for decr, `max(0, v)` for incr (one-sided modifiers have only an
  incr target). A `side: "mid"` (1 - |v|) or `levels` (macro levels multiplied in) are
  allowed by the rule but unused by today's data.
- **Macro modifiers** (`macro: "<variable>"`, `targets: []`, range 0..1, default 0.5,
  ethnic 1/3): Gender, Age, Muscle, Weight, Height, BodyProportions, African, Asian,
  Caucasian, BreastSize, BreastFirmness. They drive levels:
  `macro.variables: { gender: { modifier, default, levels: { male: [[x,y],...], female: ... } }, age: {...}, ... }`
  (piecewise-linear points; MakeHuman human.py `_set*Vals`). Every combination target
  in `macro.targets: [{ target, levels: ["female","young","averagemuscle","averageweight"] }]`
  gets weight = product of its levels' values. The three ethnic values are kept
  normalized (sum 1): setting one rescales the other two proportionally to fill the
  rest (MakeHuman `_setEthnicVals`); the data cannot express that, so the runtime must.
- `macro.ageYears`: points mapping Age to years (0→1, 0.1875→10, 0.5→25, 1→90).
- Counts: 246 modifiers (11 macro, 235 regular: main 9, gender/breast 8, face 146,
  torso 23, arms and legs 60). Left out: genitals, MakeHuman's "measure" duplicates,
  asymmetry and expression targets.

#### Limits (keeping people human)

**CHANGED (format world-mh-modifiers/2).** MakeHuman lets every slider run to -1..1 and all
of them at once; the result stops looking human long before that. modifiers.json now
carries limits, applied by `public/js/character-limits.js` (one module for the runtime, the
panel and the server):

```
modifier:  { ..., min, max,            // the SAFE range (was MakeHuman's)
             rawMin, rawMax,           // MakeHuman's range
             youngMin, rawYoungMin,    // age only: 0.08 (about 5 years) / 0
             part, region,             // regular modifiers: "nose", "torso", ... / "face" | "body"
             tier }                    // "main" (shown first in the panel) | "detail"
limits:    { macro: { rules: [{ id, by, points: [[x, lo, hi], ...] }] },
             budgets: { part, parts: { "<part>": n }, regions: { face, body } },
             measured: { by, date, tolerances } }
```

1. **Safe ranges** (`min` / `max`), measured by `analyze.mjs` into `limits.json`: each slider is
   baked on John and Jane in steps of 0.1 and its range ends where a proportion leaves what
   people have (head / stature, head shape, eye spacing, eye, nose, mouth and ear size
   against the head, limb, neck, torso, hand and foot lengths, shoulder and hip width: each
   may change by about three standard deviations of real people), where triangles turn over
   (pinches, self-intersection), or where a face vertex moves more than 6.5 % of the head's
   height. Never below ±0.3. Lateral shifts of midline parts (torso, hips, head, neck, nose,
   mouth "trans-in|out") are fixed at ±0.3. 77 of 235 modifiers end up tighter than MakeHuman.
2. **Anthropometric clamp of the main sliders** (`limits.macro.rules`): modifier `id` stays in
   [lo, hi] at value x of modifier `by`, linear between the points. Height, muscle, weight
   and breast size depend on the age (adults: height 0.28..0.74 = women about 1.43 to 1.94 m,
   men 1.57 to 2.08 m, instead of MakeHuman's 1.22 to 2.45 m; children stay near the middle
   of muscle and weight); the least muscle depends on the weight (weight 1 with muscle 0
   folds the belly and fingers). Age starts at 0.08 (about 5 years): the baby end folds this
   mesh. Children, the elderly, tall, short, heavy, thin and muscular people all remain.
3. **Budget for stacked modifiers** (`limits.budgets`): a regular modifier's value counts as
   u = (value - default) / (its safe extreme on that side). Per part, and then per region,
   D = sqrt(sum u^2) with a left / right pair counted once; where D is above the budget the
   part's (region's) values are scaled toward their defaults by budget / D. Parts 1.6
   (head and neck 1.3, forehead 1.2), face 3.2, body 3.0: two features of a part at their
   extreme pass, about ten over the whole face.

Layers 1 and 2 clamp the stored values (the server does it on every create / update, the
panel's sliders end there). Layer 3 only changes what is baked, so sliders stay where they
were put; the panel and the assistant's tool results say when it is scaling something.
Measured with `analyze.mjs --stacks` (share of shapes with a proportion outside 1.5 x the
tolerance, or flipped triangles): every slider at a random extreme 100 % raw, 5 % limited
(526 flipped triangles on average raw, 0 limited); ten random sliders at an extreme 93 % raw,
25 % limited.

A spec with `"unrealistic": true` skips all three (raw ranges, no budget): orcs and giants.

### `proxies/`

- `proxies/index.json`: `{ proxies: [entry], bodyParts: [{ name, kind, json, inBody: true }] }`.
  **CHANGED:** an entry is `{ name, kind, category, slot, gender, label, tags, zDepth, glb,
  json, thumb?, license, author, source, pack, bytes, mhclo }`.
  - `kind`: `clothes`, `hair`, `eyebrows`, `eyelashes` (+ body parts `eyes`, `teeth`, `tongue`).
    Everything worn through the spec's `clothes` list is kind `clothes`: beards, glasses and
    hats too.
  - `category` (the panel's tabs): `tops`, `bottoms`, `dresses`, `outfits`, `costumes`,
    `shoes`, `hats`, `glasses`, `accessories`, `beards`, `hair`, `eyebrows`, `eyelashes`.
  - `slot`: `top`, `bottom`, `full` (dress, suit, costume: instead of top and bottom),
    `shoes`, `socks`, `gloves`, `hat`, `glasses`, `mask`, `beard`, `moustache`, `accessory`,
    `hair`, `eyebrows`, `eyelashes`. One item per slot is worn (several accessories may be).
  - `gender`: `f`, `m` or `u`, from the item's name (for the randomizer and the prompt).
  - `thumb`: `proxies/thumbs/<name>.png`, MakeHuman's rendered thumbnail (128 px).
  - `license` (`CC0-1.0` or `CC-BY-4.0`), `author`, `source` (the asset's page), `pack`.
  Category, slot and gender come from the pack and the item's name (`classify` in build.mjs);
  an inbox `pack.json` can set them per item.
- `proxies/<name>.glb`: one skinned mesh, positions = the fit on the base body, with
  **the same joints, joint order and inverse bind matrices as body.glb**, so it can be
  bound straight to the body's skeleton (`mesh.bind(body.skeleton, ...)`). Textures are
  embedded. Hair is alphaMode MASK (double-sided), eyebrows and eyelashes BLEND.
- `proxies/<name>.json`:
  ```
  { name, type, kind, tags, zDepth, vertexCount,
    refs: [[i0,i1,i2, w0,w1,w2, ox,oy,oz], ...],   // one per GLB vertex, same order
    scale: { x: [a, b, den], y: [...], z: [...] },   // or null per axis
    deleteVerts: [body vertex indices], source: {...}, inBody? }
  ```
  position = w0·P[i0] + w1·P[i1] + w2·P[i2] + (sx·ox, sy·oy, sz·oz), with P the baked
  body vertices and s_axis = |P[a][axis] − P[b][axis]| / den (den is that distance on
  the base mesh, so s = 1 there; meters). `deleteVerts` (MakeHuman `delete_verts`, seam
  copies included) are body vertices the proxy covers: hide body faces whose vertices
  are all listed, to stop skin poking through. `zDepth` is MakeHuman's layering hint.
  Skin weights are in the GLB (JOINTS_0/WEIGHTS_0), transferred from the body through
  MakeHuman's original refs.
- **CHANGED: re-anchored refs.** MakeHuman fits clothes and most hair to helper
  geometry (tights, hair and eyelash helpers) that the pipeline drops. Those vertices are
  re-anchored on the nearest body triangle of MakeHuman's default human (same dominant
  bone), with offsets solved by least squares over 14 sample body shapes. Against
  MakeHuman's own fit on John: about 2.4 mm mean difference for clothes (max 19 mm), 2 mm
  for hair, 0.3 mm for eyelashes; no more vertices inside the skin than MakeHuman's fit
  (checked by `npm run test:characters`). Eyebrows, short02, eyes, teeth and tongue keep
  their exact MakeHuman refs.
- **Layering** (runtime): a layer is `slot order * 1000 + zDepth` (eyebrows, eyelashes,
  beards, socks, gloves, shoes, bottoms, tops, full outfits, accessories, masks, hair,
  glasses, hats). MakeHuman's `z_depth` only orders items of one slot, because most
  community items leave it at its default 50. An opaque item hides (a) the body faces whose
  vertices are all in its `deleteVerts`, and (b) the faces of lower layers whose vertices
  hang only on body vertices it deletes (the waistband under a shirt, boot shafts under
  trousers). Higher layers also get a polygon offset so they draw in front where two
  touch. Hair triangles above a hat's lower edge are hidden (few hats list delete verts).
  Items with see-through textures (lace, lenses) hide nothing.
- **Tint**: a clothes entry `{ id, color }` multiplies a grey copy of the item's texture by
  the color (folds and seams stay); `hair_color` does the same for hair, eyebrows, beards.
- Materials: clothes are double-sided; a texture with cut-outs becomes alphaMode MASK, one
  with soft transparency (lenses, lace) BLEND. Textures: 1024 px for clothes and hair, 512
  for small things (hats, glasses, gloves, beards) and for the normal maps of pack items.
- Wardrobe built now: 292 items (see the build log or `LICENSE.json.wardrobe`). Items are
  cached per .mhclo in `data/characters/cache/proxies/`, so only new ones are converted.
  Skipped, with the reason in `LICENSE.json.skippedItems`: `shear` offsets (3 items) and
  meshes over 60 000 vertices (2 items).

### Wardrobe sources

1. `makehuman_system_assets_cc0.zip`: every clothes / hair / eyebrows / eyelashes item (CC0).
2. MakeHuman's asset packs (https://static.makehumancommunity.org/assets/assetpacks.html),
   listed in `lib/packs.mjs` `ASSET_PACKS`: the pack's page has a table of its assets with
   author, source and licence, which the build keeps as `src/packs/<pack>/pack.json`; an
   item that is not in that table is not built. Each zip is downloaded once, one after the
   other with a pause, from the primary mirror, and kept unpacked (the server is run by
   volunteers and the mirror's robots.txt disallows robots: do not loop over it).
   Left out on purpose: underwear and lingerie, nails, weapons, tails and horns, and the
   large CC-BY packs (dress02/03, shirts02/03, pants02/03, shoes02/03, skirts02, hair02).
   Add a line to `ASSET_PACKS` to get one.
3. **The inbox**: any folder under `data/characters/inbox/` with `.mhclo` files anywhere
   below it (with their .obj, .mhmat and textures next to them, as MakeHuman unpacks them;
   a `clothes/`, `hair/`, `eyebrows/` or `eyelashes/` folder in the path sets the kind).
   Licence and author: an optional `pack.json` in that folder,
   `{ "license": "CC0" | "CC-BY", "author", "source", "items": { "<mhclo name>": { "license",
   "author", "source", "category", "slot", "kind", "label" } } }`, else the .mhclo's header
   (`# license CC0`, `# author ...`). Only CC0 and CC-BY are taken; CC-BY needs an author.
   What is refused is listed in the build log. Then `npm run build:characters`.

Credits: CC-BY items are listed in `LICENSE.json.attribution` and, while a character or a
player wears one, in the game's Credits panel (title, author, licence, source).

### `skins.json` + `skins/*.jpg`, `eyes/*.png`

```
{ default: { skin, eyes },
  skins: [ { id, label, texture: "skins/<id>.jpg", color: "#ffffff", swatch, gender, age, ethnicity },  // 18 textured (young/middleage/old × caucasian/african/asian × male/female), 1024 px
           { id: "tone_<name>", label, color, swatch } ],                                              // 9 flat tones, no texture
  eyes: [ { id, label, texture: "eyes/<id>.png", swatch } ],                                          // 9 colors, 512 px
  auto: { colors: { caucasian, african, asian } } }                                                    // MakeHuman's ethnic skin blend
```
Skin textures use the body UVs (flipY false, sRGB). `color` multiplies the texture
(white for textured skins). Eye textures replace the `eyes` mesh's texture; don't tint
them (`swatch` is the iris color, for UI only). **CHANGED:** no litspheres (MakeHuman's
matcap skin shading doesn't react to scene lights); tones and textures instead.

### `expressions.bin` + `expressions.json` (face expressions)

**CHANGED: new.** MakeHuman makes faces with 59 "pose units": rotations of the face bones of its
`default` skeleton (163 bones: jaw, lips `oris*`, lids `orbicularis*`, brows `oculi*`, cheeks
`risorius*` / `levator*`, `temporalis*`, tongue `tongue00..07`, eyes `eye.L/R`), one frame each of
`poseunits/face-poseunits.bvh` (names in `face-poseunits.json`). Our rig (game_engine) has no face
bones, so `lib/expressions.mjs` bakes each unit into vertex deltas: the default skeleton
(`rigs/default.mhskel`, joints = means of the joint cubes on the base mesh) is posed with the
unit's rotations (the BVH is Z-up; its rotations are world-aligned and pivot at each bone's head,
as MakeHuman's `Skeleton.setPose` turns them, so bone rolls cancel out), the base mesh is skinned
with linear blend skinning (`rigs/default_weights.mhw`), and delta = posed - rest on every kept
vertex: the body, and the hidden eye, teeth and tongue helpers the body parts are fitted to.
`node tools/characters/build.mjs --expressions` re-bakes only these two files into the data in
use (a fraction of a second); a full build makes them too.

`expressions.bin`: per unit, at `offset`, `count` x uint32 body vertex indices (seam copies
included), then `count` x 3 x int16; delta in meters = int16 x `scale` (as `targets.bin`). 0.45 MB.

`expressions.json`:
```
{ format: "world-mh-expressions/1", units: "meters", vertexCount: 15023,
  poseUnits: [{ name, group, side, label, offset, count, scale, maxMm, eyeDeg? }],  // 59
  presets: [{ name, label, group: "basic" | "mature" | "makehuman", mature?, tags, units: { unit: weight }, eyePitch?, source }],
  blink: { left, right, openLeft, openRight },        // unit names
  look: { left: [units], right, up, down },           // eye direction units, both eyes
  mature: { minAge: 18, presets: [] }, sources }
```
- Groups (the panel's "More detail"): `brows`, `eyelids`, `eyes` (direction), `cheeks`, `nose`,
  `mouth` (corners, kiss), `lips`, `jaw` (and chin), `tongue`. `side`: `l` / `r` = the character's
  left / right (+X / -X). `eyeDeg`: how far the eye turns at weight 1.
- Presets: 32 written for this game (`basic`: neutral, happy, smile, grin, laugh, smirk, sad, cry,
  angry, furious, surprised, scared, disgusted, thinking, skeptical, confused, worried,
  determined, pain, bored,  pleasure, ahegao, asleep, wink, bliss, kiss, pout, puffed, tongue, shout, ooh;
  `mature`: sleepy), then MakeHuman 1.1's 32 (`makehuman`: anger01 ... vocalize01).
- A face = sum over units of weight x intensity x delta (intensity 0..1.25). The runtime scales
  the deltas per axis by the size of the moved skin against the base mesh, so they fit small and
  large faces.
- `eyePitch` (degrees, optional, our presets only): how much further up the eyeballs roll than the
  eye units take them (~20 degrees at weight 1; linear deltas, so not pushed past that), times the
  intensity. The runtime turns each eye's helper vertices about the eye's center (the eye meshes
  follow through their refs) and leaves eye contact off meanwhile. `ahegao` uses 8.
- Mature presets show only when the world has mature content on (`world.mature`, the creator's
  setting) and the character's age is 18 or more (the Age modifier through `macro.ageYears`).
  Unit weights pointing the same way as a mature preset (cosine >= 0.9, at least half its
  strength) count as that preset. One function decides: `character-limits.js expressionGate`.
- Licences: the pose units, the default skeleton and its weights are CC0 (their headers and the
  makehuman repo's LICENSE.ASSETS.md). MakeHuman 1.1's `.mhpose` files come from the 1.1 asset
  mirror (download.tuxfamily.org); their 2016 headers still say "AGPL3", but MakeHuman re-licensed
  all its assets, "poses and expressions" by name, under CC0 in 2020 (LICENSE.md section C);
  LICENSE.json records both. Our own presets are CC0.

Entity field: `character.expression: { name, intensity } | { units: { unit: weight }, intensity }`
("neutral" or no field = none). Player poses carry `fx` / `fi` (a preset and its intensity, from
"/face"); scripts set the entity variable `#face` (`entity.expression(name, intensity)`).

Runtime (`character.js`): `instance.setExpression(name | units | null, { intensity, fade })`
(over the spec's; returns `{ ok, reason }`), `instance.expression()`, `instance.lookAt('camera' |
point | null)`, `instance.blinking = false`, `setMatureContent(on)` (the world's setting),
`expressionPresets(data, { years, mature })`, `expressionUnits(data)`. How it draws: each face mesh
(the body, eyes, teeth, tongue, and any proxy whose refs touch a moved vertex: brows, lashes,
beards, collars) gets per-vertex attributes added before skinning by a small vertex hook (GLSL
`onBeforeCompile` for WebGL, a `MeshStandardNodeMaterial` `setupPosition` for WebGPU):
`xA, xB, xnA, xnB` (two composed expressions and their normal deltas, one interleaved buffer per
character, made with the first expression) crossfaded by two uniforms, and `xbL, xbR, xlL, xlR,
xlU, xlD` (blink and eye direction, base-mesh deltas shared by all characters, scaled to the face).
Fitted meshes get their deltas through their refs (linear). Not three's morph targets: three
builds a geometry's morph texture once (WebGL) or into the node graph (WebGPU), so rewriting a
composed target would mean a new shader build per change.

### `presets/john.json`, `presets/jane.json`

`{ name, modifiers: { id: value }, skin, eyes, hair, eyebrows, eyelashes, always: [proxy names], clothes: [...] }`
(clothes entries: `"name"` or `{ id, color }`).
**CHANGED:** added `eyelashes` and `always` (proxies every instance wears; today the
eyelashes). John: male, ~32 years (Age 0.55), muscle 0.55, height 0.55 → 1.80 m, short02,
white tee, jeans, blue sneakers. Jane: female, ~32 years, height 0.5 → 1.59 m, ponytail01,
tee, jeans, white sneakers.

### Also written

`index.json` (all files), `LICENSE.json` (sources, commits, CC0 statement),
`LICENSE-CC0.txt`.

## Entity field (server schema)

`create_object` / `update_entity` accept `character` instead of `asset`:
`{ base: "john" | "jane", modifiers: { "<modifier id>": number }, skin, eyes, hair, hair_color,
   eyebrows, eyelashes, clothes: ["<proxy name>" | { id: "<proxy name>", color: "#rrggbb" }],
   unrealistic: true, expression: { name, intensity } | { units, intensity } }`.
**CHANGED:** `expression` is new (see "expressions.bin"): the server checks the name or units,
clamps the intensity to 0..1.25, refuses mature presets unless the world has mature content on and
the character is 18 or older, and takes off an expression kept from before that the new age no
longer allows (with a note in the tool result).
Omitted fields come from the preset. Height comes from the modifiers, not `height`.
**CHANGED:** clothes entries may carry a tint; `eyelashes` and `unrealistic` are new; the
server clamps modifiers to the limits above and keeps one clothes item per slot (the later
one wins; a `full` item replaces top and bottom). Plain name lists keep working.

The same spec is a player's own character: player.js keeps it in localStorage
(`world.characterSpec`, with `world.character` = `"mh"`) and sends it with the pose
(`c: "mh"`, `cs: <spec>` when it changed and every 20 s); server/session.js checks it like
an entity's and passes it to the other players (in `welcome` / `join`, and in `poses` when
it changed).

## Runtime API (`public/js/character.js`)

Also exported: `wardrobe(data)` (items by category), `toggleClothes`, `randomOutfit`,
`randomCharacter` (a plausible random person: never outside the limits),
`characterCredits(data, spec)` (CC-BY items worn). The editor UI is
`public/js/character-panel.js` (used by focus.js and player.js).

`instantiateCharacter(spec)` → `{ root, mixer, clips, size, apply(spec), setExpression, expression,
lookAt, years }`, the same shape as `instantiateModel` in assets.js. Clips come from the shared animation
library (anims.js `libraryClips`; the game_engine rig must be detected as humanoid).
`apply(spec)` re-bakes the shape, refits the skeleton and proxies, and updates
materials in place, so slider drags are live without rebuilding the entity. A change of the
expression alone bakes nothing: it composes the new face (about 2 ms) and crossfades.
