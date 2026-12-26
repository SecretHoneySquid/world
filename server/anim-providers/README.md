# Animation generation providers

The plug-in point for clips that no library has. `index.js` defines the contract; `kimodo.js`
is the one provider written: NVIDIA Kimodo text-to-motion run locally (installed with
`npm run motion:setup` and `npm run motion:fetch`, see `tools/motion/setup.mjs`), called by the
assistant's `generate_animation` tool through `../anim-generated.js`, whose clips go to the
registry library `generated`. Installed means switched on; `WORLD_MOTION_GEN=0` switches it off.

## Where it sits

```
creator: "make her do a cartwheel into a split"
  assistant -> find_animations("cartwheel split")      server/anims.js
      1. imported libraries + built-ins + custom clips  (always)
      2. generate_animation, when a provider is ready    (this folder)
      3. create_animation                                (procedural keyframes; always works)
```

`find_animations` tells the assistant to generate when a provider is enabled and `ready()`
(`providers.filter((p) => p.enabled() && p.ready?.())`), and flags hand-made keyframe matches
(`hand_made`) for dances, which look better generated.

## Writing one

1. Add `server/anim-providers/<id>.js` that builds the object described at the top of `index.js`
   and calls `registerProvider(...)`. Import it from `index.js`.
2. `enabled()` returns true only when the owner opted in: `optedIn('<id>')` (the
   `ANIM_PROVIDERS` variable in `.env`) and whatever the provider needs (a key, a local path).
3. `generate()` writes a BVH or GLB into `workDir` (or returns a procedural definition) and
   says which skeleton map applies. The import steps of `tools/anims/import.mjs` turn that into
   a per-clip file and an index entry, so the clip plays on every rig like any other.
4. Give the provider's library a licence line that `checkLibrary()` accepts, and a `credit`
   when the provider's terms ask for attribution: the Credits panel shows it.

## Candidates (docs/unlimited-assets.md, section 3)

| Provider | Runs | Output | Notes |
|---|---|---|---|
| Kimodo (NVIDIA) | locally: the 0.3B motion model on the GPU (about 1.2 GB), the 8B text encoder on the CPU (about 16 GB of RAM) | BVH, 77-joint SOMA skeleton (bone map `soma` in `tools/anims/skeletons.mjs`) | written (`kimodo.js`); its text encoder needs the gated Meta-Llama-3-8B-Instruct weights |
| Uthana | hosted GraphQL API | GLB on an uploaded humanoid | paid per second ($5 free credit, attribution until the first purchase); needs a daily cap |

Not allowed as providers: anything that returns Mixamo, ActorCore / Reallusion, MoCap Online
or store-bought clips. Their terms forbid serving the files to players.
