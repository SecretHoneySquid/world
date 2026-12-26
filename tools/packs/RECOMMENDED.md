# Recommended packs

Free CC0 packs to download by hand for the local pack source (`data/packs/`, see "Local packs" in the README). Pages were checked on 2026-12-12; "verified" means the page (or the file listing) was read, "unverified" means it could not be read and is an expectation.

Download them yourself, in a browser: kenney.nl's `robots.txt` disallows automated access to its asset and download pages, and itch.io downloads need a click ("No thanks, just take me to the downloads" for name-your-price packs). Do not script either.

For every pack: unzip it to `data/packs/<folder>/`, add the `pack.json` shown, run `npm run import:packs -- <folder> --list` and read the report. If the sizes look off, the report says so: set `scale_from` (a model whose real size you know) or `unit`.

All of these are CC0, so `"license": "CC0"`. Only keep the glTF / GLB folder of a pack if you want to save space; with both present the import uses glTF and ignores the FBX / OBJ twins.

## Priority order

1. KayKit Adventurers + Skeletons: animated characters (walk, run, idle and about 70 more clips each).
2. Quaternius Ultimate Animated Animals: animals that walk and run (horse, cow, deer, dogs, fox, wolf).
3. Kenney Furniture Kit, KayKit Dungeon: interiors.
4. Quaternius Medieval Village MegaKit, Kenney Fantasy Town Kit, Castle Kit: villages and castles.
5. Quaternius Stylized Nature MegaKit, KayKit Forest Nature, Kenney Nature Kit: trees, rocks, plants.
6. Kenney Car Kit, City Kits: vehicles (drivable) and city pieces.
7. Quaternius Ultimate Monsters, Kenney Survival Kit, KayKit Medieval Hexagon: creatures, camp props, hex-map pieces.

## Quaternius (https://quaternius.com)

The site says each kit is either CC0 or its own "QAL" licence; all five below show CC0 on their pages. The newer kits have a free "Standard" tier (a subset) and paid Pro / Source tiers.

| Pack | Page | Free download | glTF | Fills | Checked |
|---|---|---|---|---|---|
| Medieval Village MegaKit | https://quaternius.com/packs/medievalvillagemegakit.html, https://quaternius.itch.io/medieval-village-megakit | `Medieval Village MegaKit[Standard].zip`, 153 MB, 170 of 300+ models (itch.io) | The kit lists FBX, OBJ and glTF; that the Standard zip holds glTF is likely but unverified | Modular medieval houses: walls, roofs, doors, windows, props | Licence and tiers verified |
| Stylized Nature MegaKit | https://quaternius.com/packs/stylizednaturemegakit.html, https://quaternius.itch.io/stylized-nature-megakit | `Stylized Nature MegaKit[Standard].zip`, 99 MB, 81 models (itch.io) | Same as above | Trees, bushes, rocks, grass, flowers | Licence and tiers verified |
| Ultimate Animated Animals | https://quaternius.com/packs/ultimateanimatedanimals.html | Whole pack, Google Drive link on the page | Yes: a `glTF/` folder with 12 `.gltf` files (verified in the listing) | 12 animated animals: alpaca, bull, cow, deer, donkey, fox, horse (2), husky, shiba inu, stag, wolf | Verified |
| Ultimate Monsters | https://quaternius.com/packs/ultimatemonsters.html | Whole pack, Google Drive link on the page | Yes: `Big/glTF/` holds 16 `.gltf` files (verified); the `Blob` and `Flying` folders were not opened | 50 animated monsters | Verified (Big folder) |
| Universal Animation Library 2 | https://quaternius.com/packs/universalanimationlibrary2.html, https://quaternius.itch.io/universal-animation-library-2 | `Universal Animation Library 2[Standard].zip`, 17 MB, 42 animations (itch.io) | Lists FBX, GLB, Blend; GLB in the Standard zip is likely but unverified | Animations on a mannequin, not characters. Not a model pack: it would extend the shared animation library (`public/js/anims.js`, which uses UAL 1 today), which needs code, not just an import | Licence and tiers verified |

Notes:
- "LowPoly Animated Animals" on itch.io (https://quaternius.itch.io/lowpoly-animated-animals) is an older, different pack: FBX, OBJ and Blend only, 6 farm animals. Prefer Ultimate Animated Animals from quaternius.com. (The FBX would convert, but the glTF pack is the safer route.)
- Quaternius glTF files usually come with a shared texture atlas beside them; keep it in the folder.

```json
{ "name": "Ultimate Animated Animals", "author": "Quaternius", "license": "CC0",
  "url": "https://quaternius.com/packs/ultimateanimatedanimals.html",
  "category": "animals", "scale_from": { "match": "Horse$", "height": 1.9 } }
```
Folders: `quaternius-animals`, `quaternius-monsters` (`"category": "creatures"`), `quaternius-village` (`"category": "buildings"`), `quaternius-nature` (`"category": "nature"`, e.g. `"height_rules": [{ "match": "tree", "height": 7 }]` if the trees come out small).

## KayKit (Kay Lousberg, https://kaylousberg.itch.io)

Each itch.io page says "Creative Commons Zero v1.0 Universal" and "Free for personal and commercial use, no attribution required." The free tier is on itch.io (name your own price, 0 allowed); Extra and Source tiers are paid.

| Pack | Page | Free download | glTF | Fills | Checked |
|---|---|---|---|---|---|
| Adventurers | https://kaylousberg.itch.io/kaykit-adventurers | "Free 2.0", 12 MB: 5 rigged, animated characters, 25+ weapons and accessories | Yes (".FBX, .GLTF") | Knight, mage, rogue, barbarian; swords, shields, bows | Verified |
| Skeletons | https://kaylousberg.itch.io/kaykit-skeletons | "Free 1.1", 7.7 MB: 4 rigged, animated skeletons | Yes (".FBX, .GLTF") | Skeleton enemies | Verified |
| Dungeon Remastered | https://kaylousberg.itch.io/kaykit-dungeon-remastered | "Free 1.1", 31 MB: 200 assets | Yes (".FBX, .GLTF, and .OBJ") | Dungeon walls, floors, doors, chests, barrels, torches | Verified |
| Medieval Hexagon | https://kaylousberg.itch.io/kaykit-medieval-hexagon | Free, 33 MB: 200+ models | Yes (".FBX, .GLTF, .OBJ") | Hex tiles, small buildings in 4 colours, nature props (a board-game scale set) | Verified |
| Forest Nature | https://kaylousberg.itch.io/kaykit-forest | Free, 6.1 MB: 100+ models | Yes ("FBX, GLTF, and OBJ") | Trees, rocks, bushes, grass | Verified |

Notes:
- The 1.0 versions of Adventurers, Skeletons, Dungeon and Medieval Hexagon are also on GitHub, CC0 in each `LICENSE.txt`: https://github.com/KayKit-Game-Assets (the glTF files are under `addons/<pack>/.../gltf/`). `data/packs/kaykit-adventurers` on this machine was fetched from there to test the import (Characters and Assets folders of the 1.0 repo).
- Adventurers 1.0 characters carry their animations in the `.glb` (76 clips). The itch.io page says 2.0 was made "compatible with the KayKit Character Animations" (https://kaylousberg.itch.io/kaykit-character-animations, free, CC0); whether 2.0 files still embed animations is unverified. If they do not, use the 1.0 files from GitHub.
- A KayKit character file holds every weapon and shield at once. `hide` leaves out the ones you do not want:

```json
{ "name": "KayKit Adventurers", "author": "Kay Lousberg", "license": "CC0",
  "url": "https://kaylousberg.itch.io/kaykit-adventurers", "tags": ["fantasy"],
  "scale_from": { "match": "Characters/(Knight|Mage|Rogue)$", "height": 1.75 },
  "hide": {
    "Characters/Knight$": "^(1H_Sword_Offhand|Badge_Shield|Rectangle_Shield|Spike_Shield|2H_Sword)$",
    "Characters/Barbarian$": "^(1H_Axe_Offhand|Barbarian_Round_Shield|1H_Axe|Mug)$",
    "Characters/Mage$": "^(Spellbook|Spellbook_open|1H_Wand)$",
    "Characters/Rogue": "^(Knife_Offhand|1H_Crossbow|2H_Crossbow|Throwable)$" } }
```
Folders: `kaykit-adventurers`, `kaykit-skeletons`, `kaykit-dungeon` (`"category": "buildings"`), `kaykit-hexagon`, `kaykit-forest` (`"category": "nature"`). Use the same `scale_from` idea for the skeletons; for the dungeon, a door of about 2.2 m is a good reference (`"scale_from": { "match": "door", "height": 2.2 }`), to be checked against the report.

## Kenney (https://kenney.nl/assets)

Every asset page shows "CC0 License"; https://kenney.nl/support says "all game assets on the asset pages are public domain licensed (CC0)". The download button asks for a donation, with "Continue without donating". Kenney's own notes say glTF ships as GLB in the kits (read from a search snippet; unverified by direct read), and the itch.io mirrors list "OBJ, FBX, and glTF".

| Pack | Page | Size | glTF | Fills | Checked |
|---|---|---|---|---|---|
| Furniture Kit | https://kenney.nl/assets/furniture-kit | 140 models | Expected, unverified | Chairs, tables, beds, sofas, kitchen, bathroom | Licence and count verified |
| Castle Kit | https://kenney.nl/assets/castle-kit (mirror https://kenney-assets.itch.io/castle-kit) | 75 models, 2.1 MB | Yes ("OBJ, FBX, and glTF") | Castle walls, towers, gates, siege props | Verified |
| Nature Kit | https://kenney.nl/assets/nature-kit | 330 models | Expected, unverified | Trees, rocks, plants, tents, paths, cliffs | Licence and count verified |
| Car Kit | https://kenney.nl/assets/car-kit (mirror https://kenney-assets.itch.io/car-kit) | 45 models, 3.4 MB | Yes ("OBJ, FBX, and glTF") | Cars, trucks, vans, wheels | Verified |
| Fantasy Town Kit | https://kenney.nl/assets/fantasy-town-kit | 160 models | Expected, unverified | Modular town houses, stalls, fences, fountains | Licence and count verified |
| Survival Kit | https://kenney.nl/assets/survival-kit (mirror https://kenney-assets.itch.io/survival-kit) | 80 models, 1.8 MB | Yes ("OBJ, FBX, and glTF") | Camp and survival props, tools, crates | Verified |
| City Kit (Commercial) | https://kenney.nl/assets/city-kit-commercial | 50 models | Expected, unverified | Shops, offices, skyscrapers | Licence and count verified |
| City Kit (Suburban) | https://kenney.nl/assets/city-kit-suburban | 40 models | Expected, unverified | Houses, fences, driveways | Licence and count verified |
| City Kit (Roads) | https://kenney.nl/assets/city-kit-roads | 90 models | Yes on the (older) itch.io mirror | Road pieces, bridges, signs | Licence and count verified |
| City Kit (Industrial) | https://kenney.nl/assets/city-kit-industrial | 40 models | Expected, unverified | Factories, warehouses, chimneys | Licence and count verified |

Notes:
- There is no single "City Kit": it is the four above.
- Kenney kits are small-scale (a chair is a fraction of a unit) and the exact unit is not documented: set `scale_from` from a model you know, e.g. a door or a chair, and check the report.
- If a kit has a folder of per-model preview images (`Previews`, `Isometric`), leave it in: the import uses them as thumbnails in focus mode. Whether a given kit has one is unverified.
- Car Kit: cars are placed as drivable vehicles (category `vehicles`). Its wheels and debris are listed as props.

```json
{ "name": "Furniture Kit", "author": "Kenney", "license": "CC0",
  "url": "https://kenney.nl/assets/furniture-kit", "category": "props",
  "scale_from": { "match": "chair$", "height": 0.9 } }
```
Folders: `kenney-furniture`, `kenney-castle` (`"category": "buildings"`), `kenney-nature` (`"category": "nature"`), `kenney-cars` (`"scale_from": { "match": "sedan$", "height": 1.45 }`; do not set `"category": "vehicles"` for the whole kit, or its cones and debris become drivable), `kenney-fantasy-town` (`"category": "buildings"`), `kenney-survival`, `kenney-city-commercial`, `kenney-city-suburban`, `kenney-city-roads`, `kenney-city-industrial` (`"category": "buildings"`).

## Other places to download by hand

None of these can be fetched automatically (no API, or their terms forbid scripts). Check the licence on each page: only CC0 and CC-BY packs import.

| Source | What | Licence | How |
|---|---|---|---|
| Sketchfab picks | The vetted queue in `tools/library/queue.html` | CC0 / CC-BY per model | Download glTF into `data/inbox/`, `npm run import:inbox` (README, "Model library queue") |
| OpenGameArt (https://opengameart.org) | Mixed game art; filter 3D + CC0 | Per item: take CC0, CC-BY, OGA-BY only (skip SA, GPL) | Mostly .blend / OBJ / FBX zips: unzip as a pack (OBJ and FBX convert) |
| ambientCG 3D models (https://ambientcg.com, type "3D Model") | 34 photo-scanned props (food, rocks, small objects) | CC0 | OBJ + textures in a zip: unzip as a pack, `"author": "ambientCG"` |
| NASA 3D Resources (https://github.com/nasa/NASA-3D-Resources) | About 250 GLBs: spacecraft, rovers, asteroids | Not copyrighted; NASA media guidelines apply (no endorsement, no NASA logo use): free to use but neither CC0 nor CC-BY, so the import does not accept it as it stands | Listed for reference only |
| Khronos glTF-Sample-Assets (https://github.com/KhronosGroup/glTF-Sample-Assets) | 150 test models | Per model (README in each folder): mostly CC0 / CC-BY 4.0, some with trademark limits | Hand-pick; one pack per licence |
| Fab (https://www.fab.com), CC-BY listings only | Former Sketchfab store content | Only listings marked CC-BY. The Fab Standard Licence (incl. Megascans) does not allow files players can extract, so not for this game | Download by hand |

Not usable: BlenderKit (its free licence forbids extractable files; .blend only), Thingiverse / Printables (untextured print meshes, mixed licences).

## After importing

- `npm run import:packs -- <folder> --list` prints every model with its kind, category, height and suggested interaction. Wrong ones can be fixed in `pack.json` `overrides`, or left out with `exclude`.
- Models that are pieces of a modular kit (walls, floors, roofs) only make sense together: the assistant is told to stay within one `set` when it builds from pieces.
- FBX-only or OBJ-only packs convert automatically, but look them over in the game: materials come across as base colour and texture only, and most FBX packs need `"unit": "cm"`.
