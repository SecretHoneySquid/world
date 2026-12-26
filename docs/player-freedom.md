# Player freedom: the building blocks

**Goal:** a player can be anything and do anything: a bug in a forest, a giant, a cyclist, a pilot, a cat, a dragon.
We don't build each of those by hand. We build a small set of general **blocks**, and every experience is a mix of them.
Each block is plain data the assistant can set, just as `control-spec.js` already does for vehicles: a plane, a boat and a dragon all run on one set of rules with different settings.

**Status key:** ✅ exists · 🟡 partly · ❌ missing

## Examples: how the blocks combine

| The player wants | Body | Size | Movement | Camera | Also needs |
|---|---|---|---|---|---|
| Be a bug in a forest | a bug model | 1–2 cm | insect hover, walk on any surface | close-up, near plane | close-up ground and plant detail, wing buzz |
| Be a Pikachu-style creature | any creature model | 0.4 m | run, big jump | third person | procedural run if the model has no clips |
| Ride a bicycle | own character | normal | ride (bicycle) | chase / first | balance and lean, pedalling legs, hands on the grips |
| Be a giant in the city | any model | 40 m | walk | far chase | footsteps that damage things |
| Be the dragon, not ride it | a dragon model | 15 m | winged flight | chase | the dragon controls applied to your own body |
| Drive a car properly | own character | normal | drive | cockpit | see-through windows, hands on the wheel, engine sound |

## A. Body: what you are

| Block | Status | Notes |
|---|---|---|
| Choose a character | 🟡 | Only a curated list of walkers (`server/curated.js` POOLS.walker) and MakeHuman. |
| Any model as your avatar | ❌ | Humanoids: retarget with `anim-core.js` mapRig. Creatures: their own rig and clips. Unrigged models: procedural motion (hop, roll, slide, float). |
| Size, 1 cm to 50 m | ❌ | Collision capsule, step height, speed, jump, camera and sound all scale with the body. |
| Body plan | 🟡 | Biped, four-legged, six-legged, snake, bird, fish, wheels, legless/hover. Feet stay on the ground on slopes for any number of legs. A gait is made up when the model has no walk clip. `stride.js` already matches clips to speed. |
| Change body mid-game | ❌ | Shapeshift, potions, zones; take over a creature or NPC. |
| Character shaping | ✅ | MakeHuman sliders, wardrobe, faces, soft tissue (dev). |

## B. Movement: how you get around

Each mode is its own controller; a body lists which modes it has.

| Block | Status | Notes |
|---|---|---|
| Walk, run, jump | ✅ | `player.js`, Rapier character controller. |
| Creator flying camera | ✅ | Build mode. |
| Sit | ✅ | On seats marked as seats. |
| Crouch, crawl | ❌ | |
| Climb | ❌ | Ladders, walls, trees, ledges (hang and pull up). |
| Swim and dive | ❌ | Surface swimming, diving, breath. Water exists, but players can't swim. |
| Fly as your own body | ❌ | The bird and dragon controls already exist as mounts (`control-spec.js`); apply them to the player's own body. |
| Insect hover | ❌ | Hover, dart, land anywhere. |
| Walk on any surface | ❌ | Walls and ceilings, gravity per surface (bugs, spiders). |
| Glide, parachute, wingsuit | ❌ | |
| Ropes, swinging, grappling hook | ❌ | |
| Slide, roll, dodge | ❌ | |
| Fall over and get up | ❌ | Ragdoll on big hits or falls. |
| Skates, skis, surfboard, skateboard | ❌ | Mostly settings on an existing controller. |

## C. Vehicles: rides built from parts

| Block | Status | Notes |
|---|---|---|
| General craft (plane, helicopter, boat, submarine, hoverboard, UFO, carpet) | ✅ | `craft.js` + `control-spec.js`. Fighter jet works. |
| Cars on real physics | 🟡 | Rapier raycast car (`vehicles.js`). Basic handling, not tested much. |
| Animals to ride | ✅ | Horses; bird and dragon presets. |
| Bicycle and motorbike | 🟡 | Classes and speeds exist. Missing: leaning into turns, balance (tipping over when slow), pedalling legs, hands on the grips, wheelies. |
| Car interiors | ❌ | Most library cars have dark or solid windows, so you can't see out. Needs: finding the windows and giving them real glass, a first-person cockpit, a steering wheel that turns with hands on it, a speedometer, mirrors. |
| Driving feel | ❌ | Gears, handbrake and drift, grip per surface (wet, gravel, grass), damage to the car. |
| Getting in and out | 🟡 | Seats work. Missing: door animations, multiple passengers properly synced. |
| Rides on rails or paths | 🟡 | Trains, lifts, escalators, cable cars. `mover` objects are the start. |
| Trailers and towing | ❌ | |
| Engine sounds | ❌ | See H. |

## D. Hands: doing things to the world

| Block | Status | Notes |
|---|---|---|
| Doors, switches, movers | ✅ | `interact.js`. |
| Pick up, carry, throw | ✅ | Objects marked as pickups only. |
| Held items, weapons | ✅ | `equip.js`, hands placed by IK. |
| Grab anything | ❌ | Push, pull and drag heavy things by physics. |
| Sit or lie anywhere | ❌ | On any surface: a bench, a wall, the grass, a car roof. |
| Climb onto things | ❌ | |
| Tools | ❌ | Paint, hammer, shovel (dig into terrain: craters already exist). |
| Containers and a bigger inventory | ❌ | Today: 4 hotbar slots. |
| Combine and craft items | ❌ | |
| Players building | ❌ | Today only the creator builds, through the assistant. |
| Give and trade items | ❌ | |
| Carry another player, hold hands, high-five | ❌ | Friendly contact only. |

## E. Camera and senses

| Block | Status | Notes |
|---|---|---|
| First and third person, chase, orbit, cockpit | ✅ | |
| Camera that follows your size | ❌ | Bug view: close near plane, shallow focus, slower motion feel. Giant view: far camera. |
| Close-up detail | ❌ | Grass blades, leaves and ground detail when you are tiny. Otherwise a bug sees blurry flat textures. |
| Photo mode | ❌ | Free camera, focus, filters, hide the HUD. |
| Watch others, cinematic camera | ❌ | |

## F. Abilities: powers as add-ons

None exist as general blocks yet. Each one can be given by a rule, an item, a zone or the creator:

- speed and jump height, double jump, dash;
- fly, glide;
- shrink and grow;
- invisibility, teleport, telekinesis;
- breathe underwater, night vision, wall-walk.

## G. Expression and social

| Block | Status | Notes |
|---|---|---|
| Faces, emotes, dances, animation library | ✅ | Including save, export and delete for your own animations. |
| Chat, speech to text | ✅ | `whisper.js`, runs locally. |
| Emote wheel | ❌ | |
| Dancing together in sync | ❌ | |
| Pointing and gestures toward things | ❌ | |
| Name tags, profiles, friends, parties | ❌ | |

## H. Sound

Today there is only weapon and script sound (`equip.js`, `scripts.js`). Needed:

- footsteps by surface and body size;
- engines, tyres, wind while flying, wings buzzing;
- forest, city and water ambience;
- other players' sounds placed in 3D;
- music zones.

## I. The world reacting to you

| Block | Status | Notes |
|---|---|---|
| Destruction | ✅ | Buildings, props, craters. |
| Plants that bend as you pass | ❌ | Matters most at bug size. |
| Splashes, footprints, tyre marks | ❌ | |
| Creatures and NPCs react to you | 🟡 | `behavior.js` does wander, follow and patrol. Missing: flee, chase, notice you, talk (AI dialogue). |

## J. Game layer

| Block | Status | Notes |
|---|---|---|
| Rules, counters, timers, teleports, health, damage | ✅ | `server/rules.js`, `game.js`. |
| Quests and objectives | 🟡 | Rules can already chain "go here, pick this up, then that" with counters and messages. Missing: a task list on screen, a marker pointing to the next goal, and NPCs that hand out tasks. |
| Races and checkpoints | 🟡 | Zones, timers and the `checkpoint` action exist. Missing: lap counting, positions, ghosts and a best-times board. |
| Teams and spawn points | ❌ | |
| NPC conversations through the assistant | ❌ | |
| Progress saved per player | ❌ | Inventory, unlocked bodies and abilities. |

## K. Foundations: what everything above stands on

- **Measure every model once.** Its colliders, seats, wheels, windows, hand grips, front and size, then cache the result. `profiles.js` already does this for some of it.
- **Network sync.** Vehicles and physics objects shared smoothly between players, with prediction.
- **Speed budget per player.** Detail levels for bodies, so 50 players don't cost 50 full characters.
- **Safety.** Age gates follow every body and every ability, with the same strictness as today.
- **Licensing.** Any model works technically. On a public platform, trademarked characters (Pikachu and the like) are a licensing question; for private testing it doesn't matter.

## Suggested order

Each step is a self-contained job; steps that don't touch the same files can run in parallel.

1. **Body: any model as your avatar, plus size.** Unlocks creatures, characters like Pikachu, giants and bugs. Files: `avatars.js`, `player.js`, `character.js`, `server/curated.js`, `session.js`.
2. **Movement modes for that body.** Own-body flight (reusing the bird and dragon controls), insect hover, swim, climb, crouch, glide. Together with step 1, the bug in the forest works. Files: `player.js`, `physics.js`.
3. **Vehicles pass.** Bicycle and motorbike (lean, balance, pedalling, hands on the grips); car interiors and cockpit; driving feel; getting in and out. Files: `vehicles.js`, `craft.js`, `wheels.js`. Can run alongside 1 and 2.
4. **Sound.** New files, so it can run alongside everything.
5. **Hands.** Grab anything; sit or lie anywhere; carry.
6. **Close-up detail and a camera that follows your size.** Needs step 1 first.
7. **Abilities, then the game layer.** Quests, races, teams, NPC conversations.
