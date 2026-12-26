# Scripting layer: the plan (contract for all agents)

Decision (creator, 2026-12-12): the platform must let a creator make *anything*, not pick
from a menu of features. Behaviour is therefore **code written by the AI assistant**, run in
a sandbox against a small engine API. Hand-built systems (city, traffic, characters, cars,
doors...) stay as **library and examples** that scripts call; they are no longer the ceiling.
Only the creator of a world can ask the assistant for things (so only the creator's requests
produce scripts); players run them.

## Shape
- A world has `scripts`: named modules of JavaScript, stored in the world like entities,
  replicated to everyone, saved. An entity can attach scripts (`entity.scripts: [{ name, params }]`)
  and there are world-level scripts (game modes, rules).
- Scripts run in a **sandbox** in each player's browser (and where needed on the server):
  no DOM, no network, no access to the page; only the engine API object passed in; CPU budget
  per frame, with a kill switch and error reporting back to the assistant.
- **Authority and sync:** the scripting agent decides and documents this here. Aim: script
  authors (the AI) write simple code and don't think about networking. Shared state changes
  go through the API and are replicated; per-player input-driven things (a vehicle someone
  pilots, a held tool) run on that player's client as authority and replicate through the
  existing relays.
- The assistant gets tools to write a script, attach it, run it in a headless test with
  simulated input, read errors/logs/measurements, and fix it before the creator sees it.

## Engine API (primitives, to be exposed by the owners of each system)
Entities (get/find/spawn/remove/move, attach/detach, state), physics (forces, velocity,
raycast, overlap, kinematic move, colliders, character move), input (keys, mouse, per-player
"controlling this"), player (position, camera modes, seat, abilities, health, inventory,
hold item in hand), animation (play clip, pose bones), effects and sound, UI (text, bars,
prompts, simple menus), timers and events (use, touch, enter zone, custom events), world
(time of day, environment), variables (per-player and global, replicated), assets (find/place),
plus the existing systems as callable helpers (city traffic control, characters, vehicles).

## What existing work becomes
- vehicles/control, doors/movers, rules, equip/weapons: engine **primitives** plus
  **example scripts** (plane, helicopter, boat, lift, trampoline, teleporter, pistol, grenade,
  checkpoint race, score). Not menus.
- Prompt rule: never refuse; write a script, test it, say what is approximated.

---

# Scripting layer: as built (v1)

Reference for script authors: `docs/script-api.md` (also the "Scripting" section of the
assistant's prompt). Examples and starter scripts: `public/scripts/examples/*.js`.

## Pieces
| File | Role |
| --- | --- |
| `public/js/script-worker.js` | The sandbox runtime: instances, handlers, timers, touch and zone detection, the API objects. Runs as a Web Worker in the browser and inside `node:vm` in the test harness. |
| `public/js/scripts.js` | Browser host (`hooks.scripts`): starts and watches the worker, sends ticks, applies commands to physics / player / interact / fx, the script UI and synth, the network side. |
| `server/scripts.js` | Storage limits, the `script` channel (validation, rate limits, relay), host and control arbitration, logs, the assistant's tools, the prompt section, who may build. |
| `server/script-test.js`, `server/script-test-worker.js` | Static checks and the headless test world (`test_script`, the smoke run of `write_script`). |

Storage: `world.scripts` (name -> `{ source, description, params }`), `entity.scripts`
(`[{ name, params }]`), `world.wscripts` (world-level instances), `world.svars` (`g` shared and
`e` per-entity variables; per-player variables live in the session while the player is
connected). Ops: `script`, `wscripts`, `access` (and `upsert` for attachments). Limits
(`server/scripts.js` `LIMITS`): 16 000 characters per script, 60 scripts, 4 per entity, 12 world
instances, 2000 characters per variable, 40 spawned entities.

## Sandbox: a Web Worker, batched per frame
One dedicated worker per page runs every script instance that page is the authority for.
- **Why a worker, not a same-thread realm:** a script stuck in a loop cannot freeze the game
  (the page keeps rendering and terminates the worker), there is no DOM to reach, and the browser
  itself blocks the network: the server sends `script-worker.js` with
  `Content-Security-Policy: default-src 'none'; script-src 'unsafe-eval'; connect-src 'none'`,
  and a worker loaded from a URL takes its policy from its own response. A hardened same-thread
  realm would give a synchronous API, but its isolation rests on freezing intrinsics for the
  whole page and it cannot interrupt `while (true)`.
- **Cost of that choice:** the API is batched. Each frame the host sends one `tick` (poses of
  changed entities, players, the controlling player's input, variable changes, events, query
  results) and gets back one list of commands. Reads are synchronous against that snapshot;
  writes take effect on the host a frame later; the two queries that need the real colliders or
  terrain (`physics.raycast`, `world.groundAt`) are `await`ed (answered with the next tick).
- **Inside the worker** scripts are compiled with `new Function` as the body of a strict async
  function inside a `with` scope proxy: free names resolve to the API or throw a ReferenceError;
  `window`, `fetch` and friends read as undefined. Everything except plain JavaScript is deleted
  from the worker's global object and prototypes, so reaching the global through a constructor
  finds nothing to call. Scripts in one world share the worker: they are isolated from the page
  and the network, not from each other.
- **CPU budget:** time is measured per script per tick; more than 8 ms in a tick is a strike,
  30 strikes (they decay) suspend the script with an error. 50 errors stop a script.
- **Runaway:** the host sends the next tick only when the last was answered. No answer for 1.5 s:
  the worker is terminated and restarted. A script that hung while starting is known at once
  (the worker announces every start); otherwise the worker restarts in "probation", announcing
  each handler before running it, so the second hang names the script. That script is switched
  off for every machine until it is rewritten, and reported (`get_script_log`).
- **Errors and `log()`** are collected per script in the worker, sent to the server (rate
  limited) and kept per script (`Scripts.logs`); errors also go into the assistant's next turn.

## Authority and sync
- **One machine per instance.** An instance runs on the client of the player who controls its
  entity (`entity.control(player, ...)`), otherwise on the **host**: the creator if connected,
  else the player who has been in the session longest. The server names the host
  (`{ t: 'script', host }`) and arbitrates control (`ctl` items); when either changes, the
  instance stops on the old machine and starts on the new one. World scripts run on the host.
  With nobody connected nothing runs.
- **Because only one machine runs it, a naive script is consistent:** there is no second copy
  to disagree with. What it writes reaches the others through:
  - `{ t: 'body', sc: 1, id, p, q, k, r }` on the body relay for anything it moves (15 Hz while
    it changes, then once "at rest" with the fields to save). Followers replay it 150 ms behind,
    as a kinematic body when the authority's has one (`k`). The server keeps the last pose on the
    entity (quietly), so late joiners get it in `welcome`.
  - the `script` channel, `{ t: 'script', b: [items] }`, 20 Hz, newest value per variable / UI
    element: `var` (stored on the server: late joiners get them), `ev` (custom events), `x`
    (effects, sound, UI, things done to a player: applied by the target's client; entity commands
    forwarded to that entity's authority), `ctl`, `key`, `menu`, `spawn`, `remove`, `env`,
    `traffic`, `log`. The server checks shapes, sizes and rates (40 messages a second per
    player), and that the sender is an authority (the host, or a player controlling something)
    for everything that changes shared state. A player may always write their own variables.
  - E on a scripted object goes through `hooks.interact.on('use', ...)`: reported by the player's
    client, reach-checked by the server, delivered to all; the authority's worker runs `onUse`.
  - touches and zones are worked out in the authority's worker from the player positions it
    has (local player exactly, others from their 12 Hz poses).
- **Restart on hand-over:** local variables and timers of the instance are lost; the entity's
  pose and velocity, `entity.state`, `vars`, `player.vars` carry over. Scripts keep what matters
  in state (see `lift.js`).
- **Things done to a player** (teleport, launch, abilities, seat, camera, UI to them) are applied
  by that player's own client, which owns the player. Health is the replicated variable
  `health`; a player at 0 is brought back by their own client after 2 s.

## Who may build
`world.creator` is the stable client id (localStorage `world.cid`, sent in `hello`, never sent
to other players) of the first player to enter the world. `world.edit` is `'creator'` (default)
or `'everyone'` (`set_world_access`, creator only). While it is `'creator'`, other players'
assistant requests are answered with a polite refusal, their focus-mode edits, rule deletions
and `/clear`, `/setup`, `/demo` are refused, and the script tools refuse them; edits that playing
makes (a crate's resting place, a door's state) stay allowed. The local build endpoint counts as
the creator's machine.

## The assistant's loop
`write_script` (static check, saved, hot-reloaded, smoke-tested for 1.5 s) -> `test_script`
(headless: the real runtime in `node:vm` against a flat fake world with one test player,
scripted input; returns errors, logs, which handlers ran, where things went, UI, effects, CPU)
-> `attach_script` (waits 1.5 s for errors from the machine that runs it) ->
`get_script_log`. Errors that scripts report later are put into the assistant's next turn
(`<script_errors>`).

## Weak spots (v1)
- The test world is flat boxes: it finds exceptions and logic mistakes, not everything real
  colliders and terrain do. A script can pass and still misbehave on a slope.
- Trust is in the clients: the server checks that a sender is *an* authority, sizes and rates,
  not what the script meant. A modified client that is host can write any variable.
- Touches and zones for other players lag by their pose rate (about 100-200 ms).
- Instances restart on hand-over; long timers do not survive it.
- Scripts in a world share one worker and can disturb each other.
- Script health (`player.health`) and the held-item health of `equip.js` are two separate
  numbers for now.
- With no player connected nothing runs (no server-side simulation).
