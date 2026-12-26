# Script API v1

The engine API that world scripts are written against. Scripts are JavaScript written by the
assistant (or by hand), stored in the world, and run in a sandbox on the players' machines. This
file is the reference; everything from the first `##` heading on is also put into the assistant's
prompt (`server/scripts.js` `scriptingPrompt`). The model behind it (sandbox, authority,
replication) is in `docs/scripting.md`. Examples: `public/scripts/examples/*.js`.

## What a script is
- A script is the body of a function. It runs once when its instance starts and registers handlers: `onTick(dt => ...)`, `onUse(player => ...)`. Top-level `await` works.
- Attached to an object it gets that object as `entity`; a world script (game modes, rules, cycles) has `entity === null`. Per-instance settings arrive in `params` (plain data; the script's defaults merged with the attachment's).
- In scope: `entity, params, script ({ name }), world, players, physics, input, fx, sound, ui, vars, time, vec, log`, the handler functions below, and plain JavaScript (`Math`, `JSON`, `Map`, `Promise`...). Nothing else exists: no `window`, `document`, `fetch`, storage, `setTimeout`, `import`, three.js. Use `after / every / wait` for time.
- Units: meters, seconds, degrees. Y is up. Headings (yaw): 0 = south (+Z), 90 = east (+X), 180 = north, 270 = west; a model's front is its +Z. Positions and vectors are `{ x, y, z }`; wherever one is expected an array `[x, y, z]`, an entity or a player also works.
- Limits: each handler must return quickly (a script using more than 8 ms a frame for long is suspended; one that never returns is killed and reported). At most 600 commands a tick, 200 handlers and 200 timers per instance. Errors are caught, reported with their line (get_script_log), and the rest of the game carries on.

## Where it runs (authority)
- Each instance runs on ONE machine: the player controlling the entity (`entity.control(player)`), otherwise the host (the creator when present). Everything it writes through this API is replicated to everyone, saved where it says so, and late joiners get the current state. Never write networking code.
- When control changes hands (`control`, `release`, the host leaving) the instance restarts on the new machine: the entity's position, rotation and velocity, `entity.state`, `vars`, `player.vars` carry over; local variables and timers do not. Keep anything that must survive in `entity.state` (e.g. `entity.state.up = true`) and derive the rest from it.
- `input` is the controlling player's keyboard and mouse, so piloted and held things respond at once. For everything else players act through `onUse`, `onTouch`, zones, `onKey` and menus.

## Events and time
- `onTick(dt => {})` every frame (dt in seconds). `onStop(() => {})` when the instance ends (clean up UI).
- `onUse(player => {})` a player pressed E on the entity (this makes it usable; the prompt shows).
- `onTouch(player => {})` a walking player touches or stands on the entity: on contact, then every 0.5 s while it lasts.
- `onEnterZone(zone, player => {})`, `onLeaveZone(zone, player => {})`: zone is a radius around the entity (`3`), or `{ at: entity | id | [x,y,z], radius }`, or `{ at, size: [x, y, z] }` (a box standing on `at`). Arriving by `teleport` does not count as entering.
- `onPlayerJoin(player => {})`, `onPlayerLeave(player => {})`, `onDeath(player => {})` (health reached 0).
- `onBreak(() => {})` the entity broke (destruction: 0 health; it lies in pieces until repaired). `onDestroyed(entity => {})` any object broke.
- `onKey('KeyF', player => {})` any player pressed that key. `onMenu(id, (player, choice) => {})` see `ui.menu`. `onState(state => {})` the entity's built-in interaction changed (a door opened: `{ open: true }`).
- `emit(name, data)` / `on(name, (data, fromPlayer) => {})`: custom events between all scripts, on every machine.
- `after(seconds, fn)`, `every(seconds, fn)` return a cancel function; `await wait(seconds)`.
- `time.now` (seconds on the clock all players share; use it for anything everyone must agree on), `time.dt`, `time.elapsed` (since this instance started).
- Players in fly (build) mode have no body: they set off no touches or zones. Tell the creator to walk (G) to try things.

## Entities
- Find: `world.get(id)`, `world.find(text | fn)` (id, part of the name, or a tag), `world.findAll(text | fn)`. All may return null / [].
- Read: `e.id, e.name, e.tags, e.exists, e.position, e.yaw, e.pitch, e.roll, e.forward, e.right, e.up` (unit vectors), `e.velocity, e.speed, e.size` (bounds, meters), `e.ground` and `e.water` (height of the ground and of the water surface under it; water is -Infinity where there is none), `e.grounded` (after `move`), `e.controller` (player or null), `e.distanceTo(x)`.
- Move: `e.position = p` / `e.moveTo(p)`, `e.yaw = deg`, `e.setRotation(yaw, pitch, roll)` (pitch: nose up; roll: bank right), `e.lookAt(p)`.
- State: `e.state` is replicated, saved plain data: `e.state.open = true`, `e.state.score = (e.state.score ?? 0) + 1`.
- Built-in interactions (doors, lights, movers): read `e.interact` (`{ open, on, pos }`), change with `e.drive('open' | 'close' | 'toggle' | 'on' | 'off' | 'next' | 'prev' | stopNumber)`.
- `e.hide()`, `e.show()`, `e.remove()` (removes a spawned entity; anything else is only hidden).
- Destruction (on by default; things break by their material): `world.explode(at, radius, power)` (power = damage at the center: a grenade is 80; at most a few a second), `e.damage(amount)`, `e.repair()`, `world.repair()` (everything), `e.damaged` (`{ hp, max, broken }` once hit, else null), `e.broken`. Players are hurt with `p.damage(n)`, not by explode.
- `world.spawn({ parts | prefab | asset (+ height), position, rotation_y, scale, name, scripts: [{ name, params }], lifetime })` returns the new id at once; the entity exists a moment later (give it a script to act on itself). parts are as in create_object: `{ shape, size, position, color }`. At most 40 spawned things live at once; they last `lifetime` seconds (default 120) and are not saved.

## Physics
- `e.physics('dynamic', { mass, gravity, friction, bounce, damping, spin })`: a real body: gravity, collisions, forces. `gravity` is a scale (0 = weightless), `damping` / `spin` slow its motion / rotation. Then `e.setVelocity(v)` / `e.velocity = v`, `e.impulse(v)` (adds v m/s), `e.addForce(f)` (newtons, call every tick), `e.setAngularVelocity(v)` (deg/s), `e.gravity(scale)`. Setting the velocity every tick is the simple way to steer something that still collides (see plane.js).
- `e.physics('kinematic')`: you move it (`moveTo`, `setRotation`, `setVelocity` for steady motion), it is solid, pushes things and carries whoever stands on it (lifts, platforms, boats).
- `e.move(delta, { stick, fly })`: walk or slide by `delta` meters with collisions like a character: stops at walls, climbs steps; `stick: true` follows the ground, `fly: true` for things that float or fly. `e.grounded` tells afterwards. Best with `physics('kinematic')` (NPCs, boats).
- Without `physics()` an object moved by a script is only drawn in its new place.
- `e.collide = false`: collision off. Players, characters, cars and thrown things pass through it and nothing pushes it (a ghost wall, a person standing inside a table); rays and shots still hit it. Replicated and saved; `e.collide = true` makes it solid again, `e.collide` reads it (also the object's own `collide` field).
- `await physics.raycast(origin, direction, maxDistance, { ignore: [entity] })` -> `{ point, normal, distance, entity, player, kind }` or null. The entity itself and its controller are never hit.
- `physics.overlap(center, radius)` -> `{ entities: [...], players: [...] }` within reach, immediately.
- `await world.groundAt(x, z)` -> `{ y, water, zone }` (zone: road, sidewalk, park, building, water, land...).

## Players
- `players.all`, `players.count`, `players.get(id)`, `players.find(name)`, `players.nearest(point, maxDistance)` (walking players only).
- Read: `p.id, p.name, p.position` (feet), `p.eye, p.look` (unit vector), `p.velocity, p.walking, p.grounded, p.vehicle, p.health` (0..100), `p.distanceTo(x)`.
- `p.vars`: replicated per-player variables for as long as they are connected: `p.vars.score = (p.vars.score ?? 0) + 1`.
- `p.teleport(point)`, `p.launch(velocity)` (throw them: m/s), `p.damage(n)`, `p.heal(n)`, `p.health = n`. A player at 0 health is put back where they started with full health after 2 s, unless a script sets their health first.
- `p.setAbilities({ speed, jump, jumps, gravity, fly: 'off' | 'jetpack' | 'free' })` for that player; `null` resets. `p.enterVehicle(entity)`, `p.exitVehicle()` for built-in cars and mounts.
- Control: `e.control(player, { seat: [x, y, z], camera: 'third' | 'first' | 'orbit' })` seats the player on the entity (seat in the entity's own frame) and hands them the script; `e.control(player, { hold: true })` puts the entity in their hand while they walk on. E lets go again (pass `exit: false` to prevent it), or call `e.release()`. One thing per player at a time.

## Input (of the controlling player)
- `input.key('KeyW')` held, `input.pressed('Space')` went down this tick, `input.axis('KeyS', 'KeyW')` -> -1 | 0 | 1. Key codes: KeyA..KeyZ, Digit0..9, Space, ShiftLeft, ControlLeft, ArrowUp/Down/Left/Right. E is the release key; G, P, Q, V, H, F, M and Enter belong to the game.
- `input.mouse` -> `{ left, right, clicked, rightClicked, dx, dy }`, `input.look` (unit vector the player looks along), `input.active` (somebody is at the controls).

## Effects, sound, animation
- `fx.burst(at, color)`, `fx.flash(at, color)`, `fx.pillar(at, color)`, `fx.ring(at, radius)`, `fx.beam(from, to, color)`. Colors are '#rrggbb'. Everyone sees them.
- `sound.play(name, { at, volume, pitch })`: beep, click, coin, jump, shot, thud, boom, whoosh, win, lose, engine. With `at` it is quieter with distance. `sound.tone(hz, seconds, { type: 'sine' | 'square' | 'sawtooth' | 'triangle', at, volume })`.
- `e.play(clip, { speed, moving })`: a clip of the model by name or role ('idle', 'walk', 'run'); `moving: true` with the ground `speed` keeps the legs in step; `e.play(null)` back to automatic. `e.aim(boneName, point)` points a bone at something, `e.aim(boneName, null)` lets go.
- `e.pose(preset or pose, mask)` on a character or humanoid model: holds a still pose (replicated, saved) until `e.pose(null)`. A preset ('wave', 'point', 'hands_on_hips', 'arms_raised', 'crossed_arms', 'thinking', 'sit', 'kneel', 'relaxed', 't_pose', 'a_pose') or `{ joints: { upperArmR: [0, 0, -170] }, mask: 'upper' }` (the create_animation joint format, one keyframe). mask 'upper' keeps the legs walking / idling under it, 'full' holds the whole body.
- `e.expression(name, intensity)` on a character (John / Jane): its face, crossfading in and kept (replicated, saved) until changed: 'happy', 'smile', 'laugh', 'sad', 'cry', 'angry', 'surprised', 'scared', 'disgusted', 'thinking', 'wink', 'bliss', 'asleep'... (the Expressions list under Characters), intensity 0..1.25 (default 1); `e.expression(null)` back to the character's own. Mature expressions only show on adult characters in worlds with mature content on.

## UI
All take `{ to: player }`; without it every player sees it. Elements with an id stay until removed.
- `ui.text(id, text, { to, x, y, size, color })` (x, y from 0 to 1 of the screen; default top center).
- `ui.counter(id, label, value)`, `ui.bar(id, value0to1, { label, color })` in the HUD column.
- `ui.toast(text, { to, seconds, style: 'info' | 'announce' | 'win' | 'lose' })` a message that fades.
- `ui.prompt(text | null, { to })` a hint under the crosshair.
- `ui.menu(id, title, ['Option A', 'Option B'], { to })`; the pick arrives in `onMenu(id, (player, choice) => {})` (choice = index).
- `ui.remove(id, { to })`.

## Variables and the world
- `vars`: replicated, saved variables of the whole world: `vars.round = 2`. `player.vars` per player, `entity.state` per entity. Plain data only (numbers, text, lists, objects), each up to 2000 characters of JSON.
- `world.env` (as set_environment: `sun_elevation`, `sun_azimuth`, `haze`, `fog_density`, `mood`, `wetness`...), `world.setEnv({ sun_elevation: -10 }, seconds)` for time of day and weather (`{ wetness: 1, puddles: 0.6, clouds: 0.8 }` after rain).
- `world.traffic(speed)`: all city traffic, 1 = normal, 0 = stopped.
- `log(...)` goes to get_script_log (use it to debug; remove noisy logs afterwards).

## Patterns
- Something a player pilots: `physics(...)`, `onUse(p => !e.controller && e.control(p, { seat }))`, `onTick` reading `input` when `e.controller` is set. See plane.js, helicopter.js, boat.js.
- Something held and fired: `e.control(p, { hold: true })`, `input.mouse.clicked`, `await physics.raycast(holder.eye, input.look, range)`. See pistol.js, grenade.js (spawns a copy with `params.live`).
- A game mode: a world script with zones, `player.vars`, `vars`, `ui`. See race.js, lava.js.
- Anything every player must see the same: derive it from `time.now` or keep it in `entity.state` / `vars`. See lift.js, daynight.js.
