# Unlimited assets and animations on demand

Research done 2026-12-12. Goal: a creator asks for a specific object, character or animation, and it exists in the world within 1–2 minutes, without anyone downloading things by hand.

How to read this:
- A claim with a URL was checked on that page on the research date.
- **Unverified** means it could not be confirmed on a primary page.
- Nothing heavy was installed or run. VRAM and speed figures are published numbers, not measurements on this machine.
- Prices change often; re-check before paying.
- This is not legal advice.

## 1. The short version

| Need | First choice | Cost | Backup |
|---|---|---|---|
| Any **object** | Objaverse 1.0 on Hugging Face: about 725,000 CC-BY / CC0 models, no quota, no key. Prototyped, works | Free | Generate it: fal.ai TRELLIS at $0.02, TRELLIS.2 at $0.25 |
| Any **animation** from text | NVIDIA Kimodo, run locally (under 3 GB VRAM, commercially usable, BVH out). Not yet tested here | Free | Uthana API: about $0.50 per 5 s clip, returned as GLB on our own rig, $5 free credit |
| Any animation from **a video** | Uthana video-to-motion, $0.06 per second | about $0.60 per 10 s | GEM-X locally (same skeleton as Kimodo; installed and tested 2026-12-14: `npm run motion:video`, 3.6 GB VRAM peak) |
| Generated **character** (non-human, creature, stylised) | Meshy API: generate, rig on a standard skeleton, animate | about $0.75–1.00 each, needs the $20/month Pro plan | Tripo API |
| Any **outfit** | Retrieve from the MakeHuman community index (about 3,000 assets, machine-readable), then cut and re-material | Free | Offline garment generation (R&D) |

Three facts shape everything:

1. **The GPU is an RTX 4060 Ti with 8 GB VRAM**, shared with gaming. Text-to-motion fits easily. Local 3D generation with PBR textures does not fit officially; only community forks claim it. So: motion local, 3D models from the library first and a cheap hosted API second.
2. **Tencent's open models (Hunyuan3D 2.x, HY-Motion) are not licensed in the EU, UK or South Korea**, and their outputs may not be used there. Provider pages showed prices in SEK during research, so this probably applies to you. This document treats them as unavailable.
3. **No animation store allows what this game does.** The game sends clips to browsers as plain GLB, which a technical player can save. Mixamo, Reallusion/ActorCore, MoCap Online and the Unity Asset Store all forbid distributing raw or extractable files. Only CC0, CC-BY, CMU-derived data, and clips we generate or author ourselves are safe.

## 2. What the GPU can run

`nvidia-smi`: NVIDIA GeForce RTX 4060 Ti, 8,188 MiB, driver 610.88. Python on the machine is 3.14, which none of these models support; each needs its own Python 3.10 or 3.11 environment (the one-click Windows builds bundle one).

| Workload | Fits 8 GB? | Notes |
|---|---|---|
| Kimodo text-to-motion, text encoder on CPU | Yes, under 3 GB | The 8B text encoder then runs in system RAM; its time on CPU is unverified |
| MediaPipe pose (video to motion, low quality) | Yes, CPU or browser | Apache-2.0 |
| GEM-X video-to-motion | Yes, tested 2026-12-14 | 3.6 GB VRAM peak, about 6 min for 46 s of video on an RTX 4060 Ti |
| Z-Image Turbo text-to-image (FP8 / GGUF) | Yes, reported | Needed before any image-to-3D model |
| TRELLIS v1, fp16 community fork | Claimed by the fork author, unmeasured | MIT |
| TRELLIS.2, community fork at 512³ | Claimed, unmeasured; official need is 24 GB | MIT |
| Hunyuan3D 2.x shape only | Yes | Not licensed in the EU/UK/KR |
| Hunyuan3D 2.1 with PBR (29 GB), Step1X-3D (27 GB), Direct3D-S2 at 1024 (24 GB), HY-Motion official (24–26 GB) | No | |

Because you play games on the same card, any local model should run as a separate worker that loads on request and unloads after a few idle minutes, and that the game can switch off.

## 3. Animation on demand

### 3.1 Motion libraries

The licence question for each: may we serve the clip to players' browsers, where it can be extracted?

| Source | Size | Dance? | Formats / rig | Price | Serve in this game? | Bulk access |
|---|---|---|---|---|---|---|
| [Quaternius UAL1](https://quaternius.itch.io/universal-animation-library) (in use) | 120+ | One generic dance loop | GLB, FBX; universal humanoid | Free | **Yes**, CC0 | Zip |
| [Quaternius UAL2](https://quaternius.itch.io/universal-animation-library-2) | 130+ (about 42 in the free version) | No | Same rig | Free; Source $14.99+ | **Yes**, CC0 | Zip |
| [CMU mocap](https://mocap.cs.cmu.edu/) via [rancidmilk's glTF re-release](https://rancidmilk.itch.io/free-character-animations) | 2,000+ (CMU has 2,605 trials) | Some; no twerk found | glTF, FBX on a Quaternius character | Free | **Yes**, as long as clips are not sold as data | One itch.io zip |
| [Mesh2Motion](https://mesh2motion.org/) | 170+ incl. animals | No | GLB; own rigs | Free | **Yes**, CC0 | GitHub |
| [KayKit Character Animations](https://kaylousberg.itch.io/kaykit-character-animations) | Small | No | GLB, FBX | Free | **Yes**, CC0 | Zip |
| [100STYLE](https://www.ianxmason.com/100style/) | 100 walking styles | No | BVH, Xsens | Free | **Yes** with credit (CC BY 4.0 per project page) | Zenodo zip |
| [Mixamo](https://www.mixamo.com) | about 2,450 | Many | FBX; Mixamo rig | Free | **No.** Raw files may not be distributed; no API; scripted download breaks Adobe's terms | None |
| Reallusion / [ActorCore](https://actorcore.reallusion.com) | 2,000–3,000+ | Yes, incl. a ["Twerk (23s)"](https://www.reallusion.com/ContentStore/Pack/mixed-mocap-dances-i) clip | FBX | Per clip or pack ($77.70 for that pack on sale) | **No** without an Enterprise licence: content must be "packaged in proprietary, compiled, or encrypted formats" | None |
| [MoCap Online](https://mocaponline.com/pages/licensing) | Packs | Party dances | FBX | $24.99 dance pack | **No** raw redistribution | None |
| [Rokoko Motion Library](https://www.rokoko.com/pricing) | Unverified | Unverified | FBX via plugin | $3–6 per clip | Unverified | Plugin only |
| [Kevin Iglesias dance pack](https://kevdev.itch.io/human-dance-animations) | 18 dances | Yes; twerk unverified | FBX | $18 | Not addressed; ask the author | itch.io |
| [BONES-SEED](https://huggingface.co/datasets/bones-studio/seed) | 142,220 motions, 11,006 dances | Yes | BVH, SOMA rig | Free, gated | **No** raw redistribution; under $1M revenue only. Ask licensing@bones.studio | Hugging Face |
| [Bandai Namco](https://github.com/BandaiNamcoResearchInc/Bandai-Namco-Research-Motiondataset), [LAFAN1](https://github.com/ubisoft/ubisoft-laforge-animation-dataset), [AMASS](https://amass.is.tue.mpg.de/license.html), Motion-X, Nymeria | Large | Some | BVH / SMPL | Free | **No**, non-commercial | — |
| Truebones | Unverified | Unverified | FBX, BVH | Free and paid | Unverified | Gumroad |
| Sketchfab "twerk" search | 23 CC-BY results | Yes | GLB | Free | **No.** Most are Mixamo's clip on ripped game characters; the uploader cannot grant CC-BY on it | API |

Key licence wording:
- **Mixamo** (Adobe-staff FAQ thread; the official FAQ page returned 403): distributing raw character and animation files is "really the only thing you can't do". Adobe's General Terms add "under no circumstances can you distribute the Content Files on a stand-alone basis" and forbid access "by any means other than the interface we provide". Sources: https://community.adobe.com/t5/mixamo-discussions/mixamo-faq-licensing-royalties-ownership-eula-and-tos/td-p/13234775 , https://www.adobe.com/legal/terms.html
- **CMU**: "You may include this data in commercially-sold products, but you may not resell this data directly, even in converted form." And: "may be copied, modified, or redistributed without permission." https://mocap.cs.cmu.edu/faqs.php
- **Reallusion** EULA 2.1(B): "the underlying Content cannot be accessed, extracted, or used as standalone assets by end-users". https://www.reallusion.com/Content/EULA/EULA.htm

**Conclusion.** A library gives breadth for free (UAL1 + UAL2 + the CMU pack is about 2,300 clips we may serve), but free, clean dance content is thin and **no cleanly licensed twerk clip exists anywhere we looked**. Specific moves must be generated or authored.

### 3.2 Text-to-motion, local

Background that rules out most open models: AMASS and the SMPL body model are non-commercial, and both licences prohibit training networks for commercial use ([AMASS](https://amass.is.tue.mpg.de/license.html), [SMPL](https://smpl.is.tue.mpg.de/modellicense.html)). HumanML3D, KIT-ML and BABEL are built on AMASS. An MIT licence on the code does not clean the weights or the outputs.

| Model | VRAM | Dance? | Code / weights licence | Training data | Output | Usable commercially? |
|---|---|---|---|---|---|---|
| **[Kimodo-SOMA-RP v1.2](https://github.com/nv-tlabs/kimodo)** (NVIDIA, 2026) | about 17 GB all on GPU; **under 3 GB with `TEXT_ENCODER_DEVICE=cpu`** | Model card lists dancing as a strength; twerk untested; clips up to 10 s at 30 fps | Apache-2.0 / [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license) ("commercially usable", no claim on outputs) | 700 h of studio mocap (Bones Rigplay), not AMASS | NPZ, or **BVH with `--bvh`**, 77-joint SOMA skeleton, no SMPL | **Yes** |
| Kimodo-SOMA-SEED v1.1 | Same | Smaller data | Same | BONES-SEED, 288 h | Same | Yes |
| [ARDY](https://github.com/liylo/ardy) (NVIDIA, real-time) | Encoder about 14 GB on GPU | Streaming | Apache-2.0 / NVIDIA Open Model | Bones Rigplay | NPZ | Yes, but Linux only documented |
| [HY-Motion 1.0](https://github.com/Tencent-Hunyuan/HY-Motion-1.0) (Tencent) | 24–26 GB official; community ports claim 4–8 GB (unverified) | Strong general quality | Tencent community licence | about 3,000 h, mostly video-derived | SMPL-H, FBX in ports | **Not in the EU/UK/KR** |
| MDM, MoMask, MLD, T2M-GPT, MotionGPT, MARDM | Small | Little dance in HumanML3D | MIT or Apache code | HumanML3D (AMASS) | Joints, some BVH | **No** (training data) |
| MotionLCM, MoMask++ / SnapMoGen, GVHMR-based | — | — | Non-commercial | — | — | No |
| EDGE, Bailando (music-to-dance) | Unverified | Real dance, driven by music not text | MIT / S-Lab | AIST++ (terms unverified) | SMPL joints | Unverified |

Kimodo caveats, all to test before relying on it:
- Its text encoder is built on the gated `meta-llama/Meta-Llama-3-8B-Instruct`. That needs a Hugging Face account with approved access; some users report rejected requests.
- Windows is listed but described as "should work". It needs Python 3.10 or 3.11.
- Running an 8B encoder on CPU needs RAM (roughly 16 GB+) and its latency is unverified.
- Sources: https://huggingface.co/nvidia/Kimodo-SOMA-RP-v1 , https://research.nvidia.com/labs/sil/projects/kimodo/docs/getting_started/installation.html

### 3.3 Text-to-motion, hosted

| Service | Price | Output | Output licence | Content policy |
|---|---|---|---|---|
| **[Uthana](https://uthana.com/pricing)** (GraphQL API, self-serve) | T2M 3.0: $0.10/s; Mini: $0.075/s; legacy: $0.02–0.03/s. Auto-rig $0.15. **$5 free credit** | **GLB or FBX on your own uploaded humanoid** (under 30 MB), 24/30/60 fps | Paying customers own outputs; games explicitly allowed. Free credit needs attribution until first purchase. Uthana may train on inputs and outputs ([terms](https://uthana.com/terms)) | No adult-content clause in the terms, only "not unlawfully" |
| [Meshy text-to-motion](https://docs.meshy.ai/en/api/text-to-motion) | "swift" 3 credits (BVH), "prime" 10 credits (FBX); Pro plan $20/month for 1,000 credits | Standalone clip; or library clips applied to a Meshy-rigged character | Paid: customer-owned. **"prime" is blocked in the EU/UK/KR** | Prompts are moderated (403); the [policy](https://www.meshy.ai/acceptable-use-policy) bans pornographic material. A twerk prompt is untested |
| [Viggle JST-2](https://docs.viggle.ai/v1/guides/quickstart-text-to-motion.md) | $0.10 per request, 3–60 s | GLB/FBX on Mixamo or MetaHuman skeleton | Unverified | Unverified |
| [fal.ai Hunyuan Motion](https://fal.ai/models/fal-ai/hunyuan-motion/llms.txt) | $0.06–0.08 | FBX or JSON | Tencent territory terms presumably apply | Unverified |
| DeepMotion SayMotion | API "limited to verified partners"; web plans $9–83/month | FBX, BVH | Commercial on paid plans | Unverified |
| Rokoko Create, Krikey, Cartwheel, Kinetix, Motorica | No self-serve API confirmed | — | — | — |

Uthana is the only one verified to return a clip already on our rig with terms that allow shipping it in a game.

### 3.4 Video-to-motion

| Tool | Where | Cost | Licence | Notes |
|---|---|---|---|---|
| **Uthana video-to-motion 3.0** | Hosted | $0.06/s | As above | GLB on our rig |
| **[GEM-X](https://github.com/NVlabs/GEM-X)** (NVIDIA) | Local | Free | Apache-2.0 code, NVIDIA Open Model weights ("ready for commercial use"), no SMPL | Same 77-joint SOMA skeleton as Kimodo; runs on 8 GB (3.6 GB peak). In use: `npm run motion:video` (README) |
| [MediaPipe Pose](https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker) | Browser / CPU | Free | Apache-2.0 | Jittery, landmarks only, needs IK. A zero-cost fallback |
| [SAM 3D Body](https://github.com/facebookresearch/sam-3d-body) (Meta) | Local | Free | SAM License, commercial use not prohibited; MHR rig Apache-2.0 | Single images; video needs our own smoothing |
| [Move.ai](https://docs.move.ai/knowledge/move-one-pricing) | Hosted | Credits per second; plan price unclear | — | API pricing unverified |
| DeepMotion Animate 3D | Hosted | API by request, price unpublished | — | — |
| Rokoko Vision | Hosted | Free 30 s/month | — | No public API |
| GVHMR, TokenHMR | Local | — | **Research / non-profit only** | Do not use |
| WHAM, 4D-Humans, TRAM | Local | — | MIT code, but depend on SMPL (non-commercial) | Do not use commercially |
| Meshcapade MoCapade | — | — | — | Shut down April 2026 |

**Using someone else's video as reference:**
- A generic move (a twerk as such) is generally not protectable. A distinctive choreographed routine can be.
- The recording has its own copyright, and the performer has rights in their performance and likeness.
- TikTok and YouTube terms forbid downloading outside their own features. An automatic "fetch this TikTok and copy the dance" feature breaks those terms whatever the copyright position.
- Safe inputs: the creator films themself, footage that is CC0 or licensed, or an AI video generated under terms that allow commercial use.

### 3.5 Getting motion onto the game_engine rig

`public/js/anims.js` already does the hard part: it maps any humanoid skeleton to canonical parts by bone name, and retargets in world space, so bone axes and A-pose versus T-pose do not matter. It is hard-wired to one library file (`LIBRARY.url`). What needs adding:

1. **A clip registry instead of one file.** Each clip is a small GLB (skeleton plus one animation) under `data/anims/<source>/<id>.glb` with a JSON record: prompt or name, tags, role, loop flag, source, licence, credit.
2. **Converters, server-side, run once per clip:**
   - BVH (Kimodo, CMU, 100STYLE) to GLB with three.js' `BVHLoader` and `GLTFExporter` in Node, the same way `tools/packs/convert.mjs` already converts FBX.
   - A fixed bone-name map per source skeleton. SOMA's 77 joints need one. SMPL-style names need one too, because its `left_hip` is the thigh and `left_shoulder` is the upper arm, which the name patterns in `mapRig` would misread.
   - Uthana needs no converter: upload a Jane Doe GLB once, and clips come back on the game_engine rig.
3. **Clean-up, also once per clip:**
   - **In place:** remove horizontal root travel unless the clip is locomotion.
   - **Looping:** find the two frames whose poses match best, cut there, and cross-blend the last 8–12 frames into the first. Rhythmic moves loop well.
   - **Feet:** mark a foot as planted when it is low and slow (`profile.js` already measures this for walk detection), then pin it with two-bone leg IK. The retargeter already scales hip height by leg length.
   - **Ground:** shift the clip so the lowest sole touches zero.
4. **Profile as usual.** The clip gets a role from `profile.js` and is offered to the assistant by name.

## 4. 3D models on demand

### 4.1 Objaverse: the "no quota" library

**What it is.** [Objaverse 1.0](https://huggingface.co/datasets/allenai/objaverse) is 798,759 Sketchfab models mirrored on Hugging Face by the Allen Institute as individual GLB files. It is not gated: no login, no key, no daily limit.

**Licences.** The dataset as a whole is ODC-By 1.0. Each object keeps its own Creative Commons licence, given in the metadata:

| Licence | Objects | Use here? |
|---|---|---|
| CC-BY 4.0 | 721,000 | Yes, with credit |
| CC0 | 3,500 | Yes |
| CC-BY-SA 4.0 | 16,000 | Skip (share-alike) |
| CC-BY-NC, CC-BY-NC-SA | 77,000 | No |

That is the same CC0 / CC-BY rule the Sketchfab integration already applies, and the same Credits panel covers it: the metadata has author, licence and the Sketchfab page URL for each model.

**Prototype result** (scripts and files in a local scratch folder, not kept in the project):
- `object-paths.json.gz` (19.8 MB) maps every uid to its file, for example `glbs/000-000/<uid>.glb`.
- Metadata is 160 shards of about 3.6 MB each (roughly 580 MB in total), 5,000 objects per shard. Fields include `name`, `tags`, `categories`, `description`, `license`, `faceCount`, `vertexCount`, `animationCount`, `likeCount`, `viewCount`, `user`, `viewerUrl`, `thumbnails`, `isAgeRestricted`.
- In the one shard checked: 4,419 CC-BY, 25 CC0, 556 other; 285 animated; median 20,930 faces.
- A keyword search over that single shard, filtered to CC-BY/CC0 and under 60,000 faces, returned sensible hits for chair, lamp, sword, tree and car.
- Three CC-BY GLBs fetched anonymously, each in about a second:

| Model | Author | Size |
|---|---|---|
| Shaded Desk Lamp (`0002e50309b44e409c96f440202d90b3`) | cemayhan | 1.7 MB |
| Zweihander (`bde0f0351bf443f6bed68aeff84b4129`) | siesta | 2.2 MB |
| Low Poly Coconut game Ready (`0213a71af3314ac0aaae25030d565d44`) | Arthur.Zim | 4.0 MB |

  URL pattern: `https://huggingface.co/datasets/allenai/objaverse/resolve/main/glbs/<shard>/<uid>.glb`

**Searching it.**
- Sketchfab's own name, tags, categories and description, in the metadata.
- [Cap3D](https://huggingface.co/datasets/tiange/Cap3D): one-sentence captions for about a million objects, `Cap3D_automated_Objaverse_full.csv`, 255 MB, public, ODC-By. This describes what the model looks like, which uploader titles often do not.
- LVIS categories: `lvis-annotations.json.gz` (0.9 MB) puts 46,207 objects into 1,156 everyday categories (453 chairs, 137 swords, 79 lamps). Small but clean.
- Recommended index: a one-off build that joins metadata, Cap3D and LVIS, keeps CC0/CC-BY, and writes a SQLite full-text table (roughly 725,000 rows). Later, add text embeddings for "looks like" search.

**Filtering for quality.**
- From the metadata: face count within budget, `isAgeRestricted` false, likes and views as a popularity signal, `staffpickedAt`.
- [Objaverse++](https://arxiv.org/abs/2504.07334) adds machine-predicted quality scores and flags (multi-object scenes, transparency) for the whole set. Its Hugging Face location was not confirmed.
- [MeshFleet](https://arxiv.org/abs/2503.14002) is a curated list of 1,620 good vehicles.
- The existing in-browser profiler then measures what actually loads.

**Risks, plainly.**
- **Laundered content.** Sketchfab uploaders sometimes post ripped game models or branded characters under CC-BY. The licence tag does not make that legitimate. Filter out names and tags matching known game, film and brand titles, prefer staff picks and well-liked originals, and keep a takedown path.
- **Snapshot age.** The set is a 2022 snapshot. A CC licence is not revocable, but an author may since have removed the model. Credit from the stored metadata.
- **Hosting.** Hugging Face may rate-limit heavy anonymous use. Fetch on first use, cache in `data/assets/` as now, and use a free HF token if limits appear.
- **Weight.** Some files are large. Keep the 40 MB cap, and add a compression pass (glTF-Transform: Draco or meshopt, 1K textures).
- **Scale.** Models have arbitrary units, as Sketchfab models do. The existing `height` rule applies.

**Objaverse-XL** (10 million objects) is mostly files scraped from GitHub repositories, plus Thingiverse and others. Licences are per repository and often unclear. Skip it.

### 4.2 Other free sources worth adding

| Source | Size | Licence | Access | Verdict |
|---|---|---|---|---|
| [HF "Object Library"](https://huggingface.co/datasets/cfahlgren1/objects): Google Scanned Objects (1,033) + NVIDIA SimReady (2,677) + USDCraft (10,000) | 13,710 web-ready Draco GLBs, 7.2 GB | CC BY 4.0 / Apache-2.0 per the card | Per-file fetch with thumbnail and `meta.json` | **Use.** A third-party repack, so pin a revision |
| [Amazon Berkeley Objects](https://amazon-berkeley-objects.s3.amazonaws.com/index.html) | 7,900+ furniture and home products, PBR | CC BY 4.0 | Public S3, per-GLB | **Use**, but files are 5–45 MB; compress first |
| [TexVerse](https://huggingface.co/datasets/YiboZhang2001/TexVerse) | 858,669 models, about 705,000 CC-BY/CC0; 69,000 rigged, 54,000 animated | Per model | Hugging Face per-file | **Use later**: newer and higher-resolution than Objaverse, overlapping it |
| [Open Source Avatars](https://github.com/toxsam/open-source-avatars) | 200+ stylised VRM avatars | Mostly CC0 | JSON index on GitHub | **Use** for stylised NPCs |
| [KayKit](https://github.com/KayKit-Game-Assets) | 10 repos | CC0 | Raw GitHub fetch | **Use** |
| [Kenney All-in-1](https://kenney.itch.io/kenney-game-assets) | 60,000+ assets | CC0 | One $19.95 download | **Use**; buy once |
| Quaternius | Dozens of packs | CC0 | Zips, no API | **Use**; one-off download |
| [NASA 3D](https://github.com/nasa/NASA-3D-Resources) | about 380 | Public domain | GitHub | Niche |
| BlenderKit | — | Terms bar serving open-format models from software | — | **Skip** (confirmed again) |
| Fab | — | No public API | — | **Skip** |
| CGTrader free, TurboSquid free | — | No extractable redistribution | — | **Skip** |
| Thingiverse, Printables, Thangs | — | Untextured print files | — | **Skip** |
| HSSD, ShapeNet, 3D-FUTURE, Toys4K | — | Non-commercial or mixed | — | **Skip** |
| Ready Player Me | — | Shut down 31 January 2026 | — | Gone |

### 4.3 Generating models locally

All of these are image-to-3D, so a text-to-image step comes first. [Z-Image Turbo](https://huggingface.co/leejet/Z-Image-Turbo-GGUF) is Apache-2.0 and reported to fit 8 GB.

| Model | Min VRAM | 8 GB? | PBR | Weights licence | Windows |
|---|---|---|---|---|---|
| [TRELLIS.2](https://github.com/microsoft/TRELLIS.2) (4B, Dec 2025) | 24 GB official | Only via [a fork](https://github.com/IgorAherne/TRELLIS.2-stableprojectorz) whose 8 GB claim is unmeasured | Yes | MIT | Fork has a one-click installer |
| [TRELLIS v1](https://github.com/IgorAherne/trellis-stable-projectorz/releases) | Unverified | fp16 fork: claimed | Unconfirmed | MIT | One-click installer |
| Hunyuan3D 2.0 / 2mini / 2.1 | 6 GB shape; 16–29 GB with texture | Shape only | 2.1 only | Tencent: **no EU/UK/KR** | Portable builds exist |
| [SPAR3D](https://huggingface.co/stabilityai/stable-point-aware-3d) | about 7 GB in low-VRAM mode | Yes | Unverified | Stability Community: free under $1M revenue | Experimental |
| TripoSR | about 6 GB | Yes | No | MIT | Works |
| TripoSG, Direct3D-S2, Step1X-3D, Hi3DGen | 8–29 GB | Mostly no | No | Mixed | Unverified |

One licence trap: both TRELLIS versions depend on NVIDIA's nvdiffrast, which has its own licence; from memory it is research and evaluation only, and this was not re-checked. Read it before using a local TRELLIS commercially.

**Verdict:** local 3D generation on this card is an experiment, not a foundation. It is at the VRAM limit, takes an estimated 1–3 minutes per asset, needs a 25–40 GB install (estimate), and would stop a game running at the same time.

### 4.4 Generating models through an API

| Service | Price per textured model | Output | Rig / animate | Output licence |
|---|---|---|---|---|
| **[fal.ai TRELLIS](https://fal.ai/models/fal-ai/trellis)** | **$0.02** | GLB | No | Commercial; MIT model |
| [Replicate firtoz/trellis](https://replicate.com/firtoz/trellis) | about $0.037, about 27 s | GLB | No | MIT model |
| **[fal.ai TRELLIS.2](https://fal.ai/models/fal-ai/trellis-2)** | $0.25 / $0.30 / $0.35 by resolution | GLB with PBR | No | Commercial; MIT model |
| [fal.ai Tripo v2.5](https://fal.ai/models/tripo3d/tripo/v2.5/image-to-3d) | $0.30 (PBR), $0.40 HD; face limit option | GLB, FBX | Via Tripo | Commercial |
| [fal.ai Rodin](https://fal.ai/models/fal-ai/hyper3d/rodin/v2.5) | $0.40 | Unverified | No | Unverified |
| [fal.ai Hunyuan3D v3](https://fal.ai/models/fal-ai/hunyuan3d-v3/text-to-3d) | $0.375, +$0.15 for PBR | GLB (sample was 65 MB) | No | Commercial; territory question open |
| [Meshy](https://docs.meshy.ai/api/pricing) direct | about $0.30 (lite) to $0.60 (2K texture) on Pro, $20/month for 1,000 credits | GLB, FBX, USDZ | Rig 5 credits, animation 3 credits per clip | Paid: customer-owned. Free tier: CC BY 4.0 and no API |
| [Tripo](https://developers.tripo3d.com/en/pricing) direct | about $0.30 (USD rate unverified) | GLB, FBX | Auto-rig and retarget, 7 creature types | Paid: commercial |
| Stability API (Stable Fast 3D) | about $0.10 | GLB | No | You own outputs |
| Rodin direct | $120/month Business plan for API | — | No | — |
| [HF ZeroGPU Spaces](https://huggingface.co/docs/hub/spaces-zerogpu) | $0 | Per Space | No | Per model |
| Luma Genie | Discontinued 1 January 2026 | | | |
| CSM, Sloyd, Kaedim, Masterpiece X | Unverified or sales-led | | | |

- ZeroGPU gives a free account 5 GPU-minutes a day, roughly 5–10 assets. Good for trying models, not a backend.
- Content policies: Meshy runs an automatic NSFW filter. The fal and Replicate policies were not read. None was tested with borderline prompts.
- Generated files are often too heavy. Use the face-limit option where offered, then simplify and compress in Node before serving.

### 4.5 Auto-rigging generated characters

| Tool | Automation | Skeleton | Licence / cost |
|---|---|---|---|
| **[Meshy rigging API](https://docs.meshy.ai/en/api/rigging-and-animation)** | REST | Biped or quadruped; Mixamo, UE5 or Unity naming; returns walk and run | 5 credits (about $0.10), customer-owned |
| [Tripo rig API](https://developers.tripo3d.com/en/models/rig) | REST | Biped, quadruped, bird, snake, fish, insect; Mixamo/Unity/VRM naming | about $0.25 |
| Uthana auto-rig | GraphQL | Humanoid | $0.15 |
| [UniRig](https://github.com/VAST-AI-Research/UniRig) / SkinTokens | Local CLI, 8 GB+ | Predicted, non-standard | MIT per listings (README silent) |
| [Mesh2Motion](https://github.com/Mesh2Motion/mesh2motion-app) | Browser app; headless use unverified | Human, fox, bird, spider, snake templates | MIT code, CC0 rigs and clips |
| MagicArticulate, Puppeteer | Local CLI | Predicted | Apache-2.0 / unverified |
| Mixamo auto-rigger | Web UI only, no API | Mixamo | Cannot be automated within Adobe's terms |
| AccuRIG 2 | Desktop GUI only | ActorCore | Free; no automation |
| RigNet, RigAnything, Make-It-Animatable | — | — | GPL or non-commercial |

A generated character rigged with standard bone names needs nothing new in the game: `anims.js` already retargets the shared library onto any humanoid rig.

## 5. Clothing and character variety

**The wardrobe can grow about tenfold for free.**
- The MakeHuman community site's forum and browsable repository are closed, but the files and the index are still online.
- Index: `https://files.makehumancommunity.org/sites/default/files/assets.json` (about 4 MB). Per asset: title, author, type, category, licence and file names (`mhclo`, `obj`, `mhmat`, textures, thumbnail). An estimated 3,000 entries, mostly clothes; only the first 81 were read.
- Licences seen: CC0, CC-BY, and a few AGPL. Take CC0 and CC-BY only.
- There are also 65 curated asset packs (shirts, pants, dresses, skirts, shoes, hats, hair), as zips split by licence: https://static.makehumancommunity.org/assets/assetpacks.html
- These are `.mhclo` assets, exactly what `npm run build:characters` already ingests from `data/characters/inbox/`. A fetch script can fill the inbox automatically.
- Mirror the files locally soon; a community site that has already closed two services may not stay up.

**Garment generation is not ready for "2 minutes".** GarmentCode (MIT), ChatGarment and AIpparel produce sewing patterns draped on SMPL-like bodies. They would still need refitting to the MakeHuman body through MPFB2's MakeClothes, and none is known to fit 8 GB. Treat as offline R&D.

**The practical path to "sequin crop top and denim shorts":**
1. **Retrieve** the nearest garments from the enlarged wardrobe (a t-shirt, jeans or shorts).
2. **Cut** the silhouette with an alpha mask in UV or body-height space: a t-shirt becomes a crop top, jeans become shorts. The fit data is untouched, so this takes seconds.
3. **Re-material** with fabric sets already served from ambientCG (denim, leather, sequins as high metalness, low roughness and a noisy normal map) plus a tint. For unusual prints, generate a tileable texture.
4. **Cache** under a hash of the outfit description, keeping the base asset's credit.

Hair works the same way: mesh hair with `.mhclo`, more of it in the same index, varied by tint.

Other bodies and outfits: Quaternius' Universal Base Characters and Modular Outfits (CC0) use their own body, so they are separate characters, not wardrobe.

## 6. Recommended architecture

### Direction: "create anything"

The platform direction is that the creator can ask for anything, and the assistant also writes behaviour scripts. Two consequences:

- **Only the world's creator triggers generation.** Players only download results. So paid steps cost per creator request, never per player, and a result is paid for once and then cached for every world. That makes on-demand generation affordable as a normal part of the chain, not an emergency exit.
- **The curated catalog stays first but stops being the limit.** Behind it, Objaverse is the main library, because it has no quota. The Sketchfab queue keeps draining by itself at about 100 a day (459 left) and needs no further work; once the Objaverse index exists, new Sketchfab picks are rarely needed, since Objaverse is largely the same material.

When the library's best hit is only a loose match for a specific request, prefer generating over settling: a $0.02–0.30 model that is what the creator asked for beats a free one that is not. The assistant should say which it did.

### The fallback chain

Each step runs only if the one before found nothing good enough.

| Step | Objects | Animations | Time | Cost |
|---|---|---|---|---|
| 1. Curated catalog | Existing vetted catalogs, packs, Poly Haven | UAL1 (+ UAL2) | Instant | Free |
| 2. Big free library | Objaverse index, then the HF Object Library, ABO, Poly Pizza, Sketchfab | CMU pack, Mesh2Motion, 100STYLE | 2–10 s | Free |
| 3. Local generation | Optional experiment (TRELLIS fork) | **Kimodo** | 10–60 s, to be measured | Free |
| 4. Paid API | fal.ai TRELLIS $0.02, TRELLIS.2 $0.25; Meshy for rigged characters | Uthana, about $0.50 per 5 s | 30–120 s | Per use, with a daily cap |

### How a request flows

1. The assistant calls a new tool, for example `request_animation { description, loop, seconds }` or `request_asset { description, kind, height }`.
2. The server searches steps 1 and 2. A hit is returned at once, as `find_assets` does today.
3. On a miss, the server starts a job and answers "being made". The world shows a placeholder: the existing wire box for an object, or the character holding its idle.
4. A worker produces the file, then post-processes it:
   - models: compress, cap triangles and textures, measure;
   - clips: convert, strip root travel, loop, fix feet.
5. The result is stored with its provenance (source, prompt, licence, credit, cost) and keyed by a hash of the normalised request, so the same request is never paid for twice.
6. The server tells the clients, which swap the placeholder for the result. The browser profiler measures it as usual.

### Rules worth building in

- **A spending cap.** A daily budget in `.env` for paid steps, and a per-session count. The assistant says when something would cost money and the cap is reached.
- **A local worker that yields.** Separate process, loads the model on the first job, unloads after idle minutes, never starts while the user has it switched off. Not on port 8080.
- **Licence gate at ingest.** The same strict rule as packs: only CC0 / CC-BY, or "generated, owned by us", is ever stored.
- **A blocklist for brands and game titles** on library results, and a takedown command that removes an asset from cache and catalogs.

### Build order

1. **Objaverse index and fetcher.** Biggest gain, no cost, no install, already proven.
2. **Clip registry in `anims.js`**, plus UAL2 and the CMU pack. This turns 7 named clips into about 2,300. *Done 2026-12-13: the registry, importer (GLB / FBX / BVH), UAL1 (46 clips) and a 360-take CMU selection (399 clips) are in; procedural clips and `create_animation` cover what no library has; the provider interface is `server/anim-providers/`. See README, "Animation registry".*
3. **Uthana adapter** with the free $5 credit. This proves "any motion from text" end to end with no retargeting work.
4. **Kimodo worker**, tested against the same prompts. If it holds up, it becomes the default and Uthana the fallback.
5. **MakeHuman wardrobe fetcher**, then the cut-and-re-material step.
6. **fal.ai adapter** for generated objects; Meshy for generated characters.

## 7. Worked example: "a twerking girl"

**The character** needs nothing new. Jane Doe on the game_engine rig, with a crop top and shorts from the wardrobe today, or the specific outfit from section 5 once the fetcher exists.

**The animation** is the real question. Where it does not come from:
- UAL1 has only a generic `Dance_Loop`. UAL2, CMU, Mesh2Motion and KayKit have no twerk.
- Mixamo very likely has one, but it cannot be fetched by script or served as a raw file.
- The Sketchfab "CC-BY" twerk models are that Mixamo clip on ripped characters.
- The one properly sold clip (Reallusion, "Twerk (23s)") may not be served in an extractable format.

Where it does come from, in order:

1. **Kimodo, locally, free.**
   - Prompt along the lines of: "a woman squats low with her hands on her knees and shakes her hips up and down quickly, dancing in place".
   - Output: a BVH of up to 10 s on the SOMA skeleton.
   - The server converts it to GLB, removes root travel, finds a loop point, pins the feet, and stores it as `gen:<hash>` with the prompt.
   - `anims.js` retargets it onto Jane Doe like any library clip.
   - Open question: whether Kimodo's result for this move is good. Its training data is studio mocap with dance well represented, but this exact prompt is untested.
2. **Uthana, if Kimodo is missing or poor.** Upload Jane Doe once as a GLB. Ask for the same prompt, 5 seconds. A GLB clip comes back on the game_engine skeleton: no bone map, no retarget. Cost $0.50 on the current model, $0.10–0.15 on the legacy ones; the first ten clips are covered by the free credit.
3. **From a video, if text does not capture it.** The creator films themself, or uses footage they have rights to. Uthana video-to-motion: about $0.60 for 10 seconds. Not a clip pulled from TikTok.
4. **Authored in code, as a last resort that always works.** A twerk is a held pose (deep squat, hands on knees, back arched) plus a fast pelvis tilt of about 3–4 cycles a second with a little spine counter-motion. The assistant can write that as a few keyframes on the canonical parts `anims.js` already knows. It is cruder than mocap, but instant, free and entirely ours.

After the first request the clip is cached, so every later "make her twerk" is instant, in every world.

**Content policy.** A dance is ordinary content. Uthana's terms have no adult-content clause. Meshy moderates prompts and bans pornographic material; a dance prompt should pass but may trip a keyword filter, and that was not tested. Describing the movement ("squats and shakes her hips") is more robust than a slang word with any provider. A local model has no filter, so what a public version allows becomes your own policy decision.

## 8. Costs

**Free:**
- Objaverse, the HF Object Library, ABO, KayKit, Open Source Avatars, the MakeHuman wardrobe.
- UAL1, UAL2 (free version), the CMU pack, Mesh2Motion, 100STYLE.
- Kimodo and GEM-X locally (electricity and disk only).

**One-off, optional:**
- Kenney All-in-1: $19.95.
- Quaternius UAL1 and UAL2 Source: $14.99+ each (more clips, still CC0).

**Per use:**

| Thing | Price |
|---|---|
| Generated prop, fal.ai TRELLIS | $0.02 |
| Generated prop with PBR, TRELLIS.2 or Tripo | $0.25–0.30 |
| Text-to-image step before image-to-3D | Not priced here; typically a cent or less |
| 5 s animation, Uthana | $0.10–0.50 by model |
| 10 s video-to-motion, Uthana | $0.60 |
| Generated, rigged, animated character, Meshy | about $0.75–1.00, on a $20/month plan |

A heavy building session of 20 generated props, 5 new animations and 2 generated characters comes to roughly $5–9, almost all of it avoidable when the library or Kimodo has an answer.

These costs do not grow with the number of players: only the creator's requests generate anything, and each result is cached and reused.

## 9. Licence risks

| Risk | Where | What to do |
|---|---|---|
| Clips are served as extractable files | Every animation store | Use only CC0, CC-BY, CMU-derived, generated or self-authored motion. Do not use Mixamo, ActorCore, MoCap Online or Unity store clips |
| Laundered uploads | Objaverse, TexVerse, Sketchfab | Brand and game-title blocklist, prefer popular originals, takedown path |
| Non-commercial training data | MDM, MoMask, MotionGPT and every HumanML3D model; anything using SMPL | Do not use, even though the code is MIT |
| Territory exclusion | Hunyuan3D 2.x, HY-Motion, Meshy "prime" motion | Do not use in the EU/UK/KR |
| Research-only tools | GVHMR, TokenHMR, RigAnything, MotionLCM | Do not use |
| nvdiffrast licence | Local TRELLIS | Read before commercial use; the hosted route avoids it |
| Gated text encoder | Kimodo (Llama 3) | Needs approved access; read the Llama 3 licence |
| Revenue thresholds | Stability models ($1M), BONES-SEED ($1M) | Fine now; note for later |
| Free-tier outputs | Meshy free is CC BY 4.0; Uthana free credit needs attribution | Credit, or pay |
| Provider trains on your data | Uthana | Acceptable for dance prompts; do not upload private footage |
| Third-party video | Video-to-motion | Own or licensed footage only; no automatic fetching from TikTok or YouTube |
| Site disappearing | MakeHuman community files, third-party HF repacks | Mirror locally, pin revisions |
| Public launch | Sketchfab terms (already noted in the README) | Objaverse avoids the per-user login issue, but credits remain mandatory |

## 10. Decisions for you

1. **Are you, or will players be, in the EU, UK or South Korea?** If yes, the Tencent models stay excluded, as assumed here.
2. **Start with Objaverse?** No cost, no install. About 600 MB of metadata plus a 255 MB caption file on disk, and models cached as they are used.
3. **Install Kimodo?** Free. Needs a Hugging Face account with Llama 3 access approved, a Python 3.10/3.11 environment, and several GB of disk for weights plus the 8B text encoder. Under 3 GB VRAM while it runs. Steps:
   1. Create a Hugging Face account, request access to `meta-llama/Meta-Llama-3-8B-Instruct`, and create a read token.
   2. Install Python 3.11 beside 3.14 and make a virtual environment.
   3. Clone `https://github.com/nv-tlabs/kimodo` and follow its installation page.
   4. Set `TEXT_ENCODER_DEVICE=cpu` and generate one clip with `--bvh`.
   5. Time it, and look at the result for three prompts: a wave, a generic dance, the twerk.
4. **Open an Uthana account?** $5 free credit, then pay per second. Suggested cap: $5 a day.
5. **Open a fal.ai account for generated objects?** Pay per use, from $0.02. Suggested cap: $2 a day.
6. **Meshy Pro at $20/month?** Only if generated non-human characters matter soon. Otherwise wait.
7. **Buy Kenney All-in-1 ($19.95) and the Quaternius Source packs ($14.99+ each)?** Cheap, CC0, permanent.
8. **Try local 3D generation at all?** Recommended: not now. It is at the limit of 8 GB and competes with gaming.
9. **What may a public version generate?** Local generation has no content filter. Decide the rule before others can use it.
