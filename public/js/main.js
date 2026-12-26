import * as THREE from 'three';
import { Environment } from './env.js';
import { Entities } from './entities.js';
import { Controls } from './controls.js';
import { Avatars } from './avatars.js';
import { Player } from './player.js';
import { Hud } from './hud.js';
import { Orb, beam, updateTweens } from './fx.js';
import { setAnisotropy, setViewpoint, sketchfabMeta, packMeta, packOf } from './assets.js';
import { Post } from './post.js';
import { Focus } from './focus.js';
import { setProfileSink, knownProfiles } from './profile.js';
import { Interact } from './interact.js';
import { GPU } from './gpu.js';
import { Game } from './game.js';
import { Scripts } from './scripts.js';
import { Equip } from './equip.js';
import { installAnimHooks } from './anim-api.js';
import { usedAnimLibraries } from './anims.js';
import { Perf } from './perf.js';
import { destruction } from './destruction.js';
import { createLook } from './look.js';
import { guardRenderer, recoverRenderer } from './render-guard.js';
import { GI_ON } from './gi-flag.js';
import { setScanContext, setScanQuality } from './scans.js';

const sessionId = location.pathname.split('/')[2];

// ---- renderer & scene ---------------------------------------------------

// GPU.on (see gpu.js): three's WebGPURenderer, which falls back to its own WebGL2 backend when the
// browser has no WebGPU. Otherwise the classic WebGLRenderer. Both get the same settings.
const renderer = GPU.on ? await createGpuRenderer() : new THREE.WebGLRenderer({ antialias: false }); // anti-aliasing happens in post.js
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
// AgX: a filmic curve with a long shoulder, so lamps, sun glints and bright sky roll off to white
// instead of clipping into flat patches, and colors desaturate toward white as real film does
// (realism.js grades on top of it). Neutral kept colors true but clipped hard; ACES turns hues.
renderer.toneMapping = THREE.AgXToneMapping;
renderer.shadowMap.enabled = true;
// Soft-edged sun shadows: three r187 removed PCFSoftShadowMap on both renderers (each warned and used
// this); PCFShadowMap filters with the shadow's radius, which env.js sets per map.
renderer.shadowMap.type = THREE.PCFShadowMap;
document.getElementById('app').append(renderer.domElement);
setAnisotropy(Math.min(16, GPU.on ? renderer.getMaxAnisotropy() : renderer.capabilities.getMaxAnisotropy()));

async function createGpuRenderer() {
  const { WebGPURenderer } = await import('three/webgpu');
  const r = new WebGPURenderer({ antialias: false });
  r.outputColorSpace = THREE.SRGBColorSpace;
  await r.init(); // the backend (WebGPU, or the WebGL2 fallback) must exist before the first render or PMREM
  guardRenderer(r); // one broken object is skipped, not the frame (render-guard.js)
  return r;
}

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.3, 60000);
camera.position.set(0, 25, 80);
setViewpoint(camera.position); // models near the camera are downloaded first (assets.js)
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  post.setSize(innerWidth, innerHeight);
});

const env = new Environment(scene, renderer, camera);
setScanContext({ renderer, scene, camera }); // photoreal scans (scans.js, splat.js)
// Ray-traced probe lighting (gi.js): WebGPU only (compute shaders), high and ultra; ?gi=0 leaves it out.
const gi = GPU.on && GI_ON && renderer.backend?.isWebGPUBackend ? await import('./gi.js').then((m) => new m.ProbeGI({ renderer, scene, env })).catch((err) => (console.warn('[gi] off:', err), null)) : null;
const post = GPU.on ? new (await import('./post-gpu.js')).PostGPU(renderer, scene, camera, { gi }) : new Post(renderer, scene, camera);
const qualityButton = document.getElementById('quality');
// On WebGPU a level seen for the first time is prepared in the background (post-gpu.js) while the
// old one stays on screen: the button says so, and the sun's shadows and the reflection probe follow
// once the new level shows (post.onShown).
const showQuality = () => {
  const applying = post.shown !== undefined && post.shown !== post.quality;
  qualityButton.textContent = `Graphics: ${post.quality}${applying ? ' (applying…)' : ''} (Q)`;
};
const levelShown = (q) => {
  env.setShadowQuality(q); // sun shadow detail follows the graphics level (env.js)
  env.setReflectionQuality(q); // and the local reflection probe (reflect-probe.js)
  gi?.setQuality(q); // and the probe lighting (gi.js: high and ultra)
  setScanQuality(q); // and how often scans recompute their view-dependent color (splat.js)
  showQuality();
};
const switchQuality = () => {
  post.cycle();
  if (post.shown === undefined) levelShown(post.quality); // classic WebGL: at once
  else showQuality(); // WebGPU: levelShown() once it shows
};
if (post.shown !== undefined) post.onShown = levelShown;
levelShown(post.shown ?? post.quality);
qualityButton.addEventListener('click', () => {
  switchQuality();
  qualityButton.blur();
});
// Renderer switch: reloads the page with ?renderer= (gpu.js remembers the choice).
const rendererButton = document.createElement('button');
rendererButton.id = 'renderer';
rendererButton.textContent = `Renderer: ${GPU.on ? `WebGPU${renderer.backend?.isWebGLBackend ? ' (WebGL2 fallback)' : ''}` : 'WebGL'}`;
rendererButton.classList.toggle('fallback', GPU.on && !!renderer.backend?.isWebGLBackend);
rendererButton.title = GPU.on
  ? `Rendering with three.js WebGPU${renderer.backend?.isWebGLBackend ? ' (this browser has no WebGPU, so it runs on WebGL2)' : ''}. Click to switch to the classic WebGL renderer (reloads the page).`
  : 'Rendering with the classic WebGL renderer. Click to switch to WebGPU (reloads the page).';
rendererButton.addEventListener('click', () => {
  const url = new URL(location.href);
  url.searchParams.set('renderer', GPU.on ? 'webgl' : 'webgpu');
  location.href = url;
});
qualityButton.after(rendererButton);
addEventListener('keydown', (e) => {
  if (e.code === 'KeyQ' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) switchQuality();
});
const entities = new Entities(scene, env);
if (gi) gi.entities = entities;
// Frame timing, the performance overlay (F3 or `, "/perf") and dynamic resolution (perf.js).
const perf = new Perf({ renderer, scene, camera, entities, post, gpu: GPU.on, tick: () => step() });
addEventListener('keydown', (e) => {
  if ((e.code === 'F3' || e.code === 'Backquote') && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
    e.preventDefault();
    perf.toggle();
  }
});
const controls = new Controls(camera, renderer.domElement, (x, z) => entities.ground(x, z));
const avatars = new Avatars(scene);
// The local player: fly / first / third person and its character (player.js; sets hooks.player).
const player = new Player({ scene, camera, controls, entities, env, notify: (text) => hud.addLog({ role: 'system', text }) });
const orb = new Orb(scene);
orb.group.position.set(2, 25, 76);
let orbFor = null; // player id the assistant is working for

entities.onBuilt = (pos) => beam(scene, orb.group.position, pos);

// ---- network ------------------------------------------------------------

let ws = null;
let focusFromLink = false;
let me = null;
const players = new Map();

const hud = new Hud({
  onAsk: (text) => send({ t: 'ask', text, aim: aimPoint() }),
  onChat: (text) => send({ t: 'chat', text }),
  onCommand: (name) => send({ t: 'cmd', name }),
  onAnswer: (id, value) => send({ t: 'answer', id, value }),
  onSkipSetup: () => send({ t: 'answer', skip: true }),
  focusRouter: (text) => routePerf(text) || player.route(text) || routeFocus(text), // "first person", "fly mode", "change my character"…
});

/** "/perf" (overlay on / off), "/perf auto on|off" (dynamic resolution), "/perf measure". */
function routePerf(text) {
  const m = text.trim().match(/^\/perf(?:\s+(.*))?$/i);
  if (!m) return false;
  const arg = (m[1] ?? '').trim().toLowerCase();
  const say = (t) => hud.addLog({ role: 'system', text: t });
  if (!arg) say(`Performance overlay ${perf.toggle() ? 'on (F3 or ` toggles it)' : 'off'}.`);
  else if (/^auto\s+(on|off)$/.test(arg) || /^(dynres|resolution)\s+(on|off)$/.test(arg)) {
    perf.dynres.setEnabled(arg.endsWith('on'));
    say(`Dynamic resolution ${perf.dynres.enabled ? 'on: the render scale drops when the GPU cannot hold about 60 fps' : 'off: full resolution'}.`);
  } else if (arg === 'measure') {
    perf.toggle(true);
    say('Measuring the heaviest things (each is hidden for a moment)…');
    perf.measureEntities().then((r) => r && say(`Measured: ${r.rows.map((x) => `${x.name} ${x.gpuMs ?? '?'} ms GPU / ${x.cpuMs} ms CPU`).join(' · ') || 'nothing heavy in view'}.`));
  } else say('Usage: /perf · /perf auto on|off · /perf measure');
  return true;
}

// ---- focus mode -----------------------------------------------------------

const focus = new Focus({
  scene,
  camera,
  entities,
  controls,
  send: (msg) => send(msg),
  notify: (text) => hud.addLog({ role: 'system', text }),
});

// Interactions: look-at prompt, E key, doors / switches / lights / seats / pickups (interact.js).
const interact = new Interact({ camera, entities, send: (msg) => send(msg), notify: (text) => hud.addLog({ role: 'system', text }) });

// Held items (equip.js; sets hooks.equip): hotbar, the item in the hand, use, health, effects.
const equip = new Equip({ scene, camera, entities, player, avatars, controls, send: (msg) => send(msg), notify: (text) => hud.addLog({ role: 'system', text }), me: () => me, muted: () => hud.muted, sessionId });

// Game rules, client half (game.js): zones and touches reported to the server, the game HUD
// (counters, timer, messages), effects, teleports and launches the rules ask for.
installAnimHooks({ entities, player }); // hooks.anims: registry clips for scripts
const game = new Game({ scene, entities, send: (msg) => send(msg), speak: (text) => hud.speak(text), myName: () => me?.name ?? null });

// Scripts (scripts.js; sets hooks.scripts): the world's scripts run in a sandboxed worker; this is
// their host, applying what they ask for to the engine and to the network (docs/scripting.md).
const scripts = new Scripts({ scene, camera, entities, controls, env, send: (msg) => send(msg), players, myId: () => me?.id ?? null, myName: () => me?.name ?? null });

// Destruction (destruction.js; sets hooks.destruction): damage records from the server, handed to the
// module of each kind of thing; debris, dust and the fracture worker are local (docs/destruction.md).
destruction.init({ scene, entities, camera, renderer, send: (msg) => send(msg) });

/** Voice/typed focus commands. Returns true when the text was handled here. */
function routeFocus(text) {
  const t = text.trim();
  if (/^focus( mode)?\b/i.test(t)) {
    focus.focus(t.replace(/^focus( mode)?[,.:!]?\s*/i, ''));
    return true;
  }
  if (!focus.open) return false;
  if (/^(next|another|swap|change|different|show me another)/i.test(t)) return focus.step(1), true;
  if (/^(previous|back|go back|last one|the one before)/i.test(t)) return focus.step(-1), true;
  if (/^(keep|save|i like (it|this))/i.test(t)) return focus.keep(), true;
  if (/^(done|close|exit|stop|that'?s (good|it|nice)|perfect|ok(ay)?$)/i.test(t)) return focus.close(), true;
  return false;
}

addEventListener('keydown', (e) => {
  if (e.code !== 'KeyF' || ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  if (focus.open) focus.close();
  else focus.focus('');
});

/** This browser's stable id (localStorage): the first one into a world is its creator. */
function clientId() {
  let id = localStorage.getItem('world.cid');
  if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    id = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('world.cid', id);
  }
  return id;
}

function send(msg) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
}

// Measured asset profiles (profile.js) go to the server, which describes assets from them.
setProfileSink((asset, profile) => ws?.readyState === 1 && (send({ t: 'profile', asset, profile }), true));

// The assistant's look tool (server/look.js): views drawn here on request, then our own view again.
const look = createLook({ renderer, scene, entities, env, send, redraw: () => post.render(env.night ?? 0, env.env?.glow ?? 1), hide: [orb.group] });

// Physics (physics.js, Rapier): loads in the background and sets hooks.physics. Without it
// (it failed to load) everything else still works.
let physics = null;
import('./physics.js')
  .then(({ createPhysics }) => createPhysics({ scene, camera, entities, send, myId: () => me?.id ?? null }))
  .then((p) => {
    physics = p;
    perf.physics = p;
    if (window.__world) window.__world.physics = p;
  })
  .catch((err) => console.warn('[physics] not available, playing without it:', err));

function connect(name) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?s=${encodeURIComponent(sessionId)}`);
  ws.onopen = () => {
    hud.setConnection(true);
    send({ t: 'hello', name, cid: clientId() }); // cid: this browser's stable id, how a world knows its creator again
  };
  ws.onclose = () => {
    hud.setConnection(false);
    setTimeout(() => connect(name), 2000);
  };
  ws.onmessage = (ev) => handle(JSON.parse(ev.data));
}

const EQUIP_MESSAGES = new Set(['welcome', 'leave', 'fx', 'ammo', 'hp', 'inv']);

function handle(m) {
  if (EQUIP_MESSAGES.has(m.t)) equip.onMessage(m); // held items and health (equip.js); welcome and leave go on below
  switch (m.t) {
    case 'welcome': {
      me = m.you;
      hud.myId = me.id;
      // Shared clock: creature movement is computed from it, identically for everyone.
      const clockOffset = (m.now ?? Date.now()) - Date.now();
      entities.clock = () => (Date.now() + clockOffset) / 1000;
      entities.playerPos = (id) => (id === me?.id ? player.position : avatars.position(id));
      for (const id of [...players.keys()]) avatars.remove(id);
      players.clear();
      env.setAll(m.world.env);
      knownProfiles(m.profiled); // assets the server has profiles of: not sent again
      entities.loadSnapshot(m.world);
      destruction.load(m.world.damage); // after the views exist: each kind finds its things
      game.load(m.world);
      scripts.load(m.world, m.scripts);
      player.spawn(); // a walking player lands on the loaded ground (first welcome only)
      for (const p of m.players) {
        players.set(p.id, p);
        avatars.add(p);
      }
      hud.log.replaceChildren();
      for (const e of m.log) hud.addLog(e, true);
      hud.status(m.busy ? 'building' : 'idle', '…');
      hud.setSession(m.session, players.size + 1);
      // ?focus=<words> opens focus mode once the world has loaded (handy for links and tests).
      if (params.get('focus') !== null && !focusFromLink) {
        focusFromLink = true;
        setTimeout(() => focus.focus(params.get('focus')), 2500);
      }
      break;
    }
    case 'join':
      players.set(m.player.id, m.player);
      avatars.add(m.player);
      hud.setSession(sessionId, players.size + 1);
      break;
    case 'leave':
      players.delete(m.id);
      avatars.remove(m.id);
      hud.setSession(sessionId, players.size + 1);
      break;
    case 'poses':
      for (const p of m.list) if (p.id !== me?.id) avatars.pose(p.id, p.p, p.yaw, p.pitch, p);
      equip.onPoses(m.list); // what the others hold (equip.js)
      break;
    case 'body': // a moving object from the player who holds or threw it (physics.js)
      if (m.sc) scripts.onBody(m); // moved by a script on its authority's machine
      else physics?.onBody(m);
      break;
    case 'script': // the script channel: variables, events, effects, control (scripts.js)
      scripts.onMessage(m);
      break;
    case 'op':
      look.noteOp(); // a look waits for the world to settle
      env.dirty(); // what shiny things mirror changed too (reflect-probe.js), and the distant shadows (sun-shadow.js)
      if (scripts.applyOp(m.op)) break; // script sources and attachments
      if (destruction.applyOp(m.op)) break; // damage records and destruction settings
      if (m.op.kind === 'env') env.change(m.op.env, m.op.seconds);
      else if (game.applyOp(m.op) || equip.applyOp(m.op)) break; // rules and counters; game settings (pvp)
      else {
        if (m.op.kind === 'clear' && m.op.resetEnv) env.change(defaultsFromServer(), 2);
        if (!interact.applyOp(m.op)) entities.apply(m.op); // a door opening is not a rebuild
      }
      break;
    case 'teleport':
      player.teleport(m.p, m.lookAt);
      break;
    case 'game': // what a rule did: a message, an effect, a teleport, a launch, the timers
      game.onMessage(m);
      break;
    case 'status':
      orb.state = m.state;
      orbFor = m.state === 'idle' ? null : m.byId;
      hud.status(m.state, m.by, m.detail);
      break;
    case 'question': {
      // Speak each setup question once per world: after a reconnect it is only shown again.
      const key = `world.asked.${sessionId}`;
      const asked = new Set(JSON.parse(localStorage.getItem(key) ?? '[]'));
      const muted = hud.muted;
      if (asked.has(m.q.id)) hud.muted = true;
      hud.showQuestion(m.q);
      hud.muted = muted;
      asked.add(m.q.id);
      localStorage.setItem(key, JSON.stringify([...asked]));
      break;
    }
    case 'question_done':
      hud.hideQuestion();
      break;
    case 'assistant_delta':
      hud.delta(m.rid, m.text);
      break;
    case 'log':
      hud.addLog(m.entry);
      break;
    case 'anim_saved': // the animation editor's save came through (anim-editor.js)
      focus.animator.onSaved(m);
      break;
    case 'look': // the assistant wants to see part of the world (look.js)
      look.handle(m);
      break;
  }
}

// The void defaults; mirrors server/world.js DEFAULT_ENV.
const defaultsFromServer = () => ({
  sky: 'gradient', sun_elevation: 35, sun_azimuth: 200, haze: 0.2, sunset_vividness: 1, clouds: 0,
  gradient_top: '#05060f', gradient_bottom: '#1a2140', stars: 0.6, fog_color: null, fog_density: 0.0003,
  sun_color: null, sun_intensity: null, ambient_color: null, ambient_intensity: null, grid: true,
  exposure: 1, glow: 1, mood: 'auto', wetness: 0, puddles: 0.5, fog_height: null, // look (realism.js); not in world.js: unset is the same
});

/** Ground point under the crosshair (ray-marched against the heightfield). */
function aimPoint() {
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const p = camera.position.clone();
  for (let d = 0; d < 3000; d += 2 + d * 0.01) {
    const q = p.clone().addScaledVector(dir, d);
    if (q.y <= entities.ground(q.x, q.z)) return q.toArray().map((n) => Math.round(n * 10) / 10);
  }
  return null;
}

// ---- credits (CC-BY attribution must be visible to everyone in the world) ----

/** Every library model in use: placed objects and scatters, city street props, characters. */
function usedAssets() {
  const out = new Set([player.asset(), ...avatars.assets()]);
  for (const v of entities.views.values()) {
    const e = v.entity;
    out.add(e.asset);
    if (e.kind !== 'city') continue;
    for (const p of Object.values(e.props ?? {})) for (const m of [p, ...(p?.variants ?? [])]) out.add(m?.asset);
    for (const o of Object.values(e.prop_overrides ?? {})) out.add(o?.asset);
  }
  return [...out].filter((a) => typeof a === 'string');
}
const sketchfabAssets = () => usedAssets().filter((a) => a.startsWith('sf:'));
/** Models from the other online libraries: Poly Pizza ("pp:") and Smithsonian 3D ("si:"). */
const otherLibraryAssets = () => usedAssets().filter((a) => /^(pp|si):/.test(a));
/** Objaverse models ("ov:"): Sketchfab community models from the Objaverse dataset, each with its author and licence. */
const objaverseAssets = () => usedAssets().filter((a) => a.startsWith('ov:'));
/** Photoreal scans ("sc:", Gaussian splats imported from data/inbox): each with its author and licence. */
const scanAssets = () => usedAssets().filter((a) => a.startsWith('sc:'));
/** Local packs (data/packs, "pk:" ids) with models in this world. */
const usedPacks = () => [...new Set(usedAssets().map(packOf).filter(Boolean))].sort();

function refreshCredits() {
  document.getElementById('credits-sf').classList.toggle('hidden', sketchfabAssets().length + objaverseAssets().length === 0);
}

async function openCredits() {
  const list = document.getElementById('credits-list');
  list.replaceChildren();
  for (const [assets, title] of [[sketchfabAssets(), '3D models from Sketchfab used in this world:'], [objaverseAssets(), '3D models from Sketchfab (through the Objaverse dataset) used in this world:'], [otherLibraryAssets(), '3D models from Poly Pizza and Smithsonian 3D used in this world:'], [scanAssets(), 'Photoreal scans (Gaussian splats) used in this world:']]) {
    if (!assets.length) continue;
    const p = document.createElement('p');
    p.textContent = title;
    const ul = document.createElement('ul');
    list.append(p, ul);
    for (const a of assets) {
      const li = document.createElement('li');
      ul.append(li);
      try {
        const m = await sketchfabMeta(a);
        const model = Object.assign(document.createElement('a'), { href: m.url, target: '_blank', rel: 'noopener', textContent: m.name });
        const author = Object.assign(document.createElement('a'), { href: m.author_url ?? m.url, target: '_blank', rel: 'noopener', textContent: m.author });
        const lic = Object.assign(document.createElement('a'), { href: m.license_url ?? 'https://creativecommons.org/licenses/', target: '_blank', rel: 'noopener', textContent: m.license });
        li.append('"', model, '" by ', author, ' (', lic, ')');
      } catch {
        li.textContent = `${a} (credits loading failed)`;
      }
    }
  }
  const packs = usedPacks();
  if (packs.length) {
    const p = document.createElement('p');
    p.textContent = 'Model packs used in this world:';
    const ul = document.createElement('ul');
    list.append(p, ul);
    for (const id of packs) {
      const li = document.createElement('li');
      ul.append(li);
      try {
        const m = await packMeta(id);
        const link = (href, textContent) => (href ? Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener', textContent }) : textContent);
        li.append('"', link(m.url, m.name), '" by ', m.author, ' (', link(m.license_url, m.license), ')');
      } catch {
        li.textContent = `${id} (credits loading failed)`;
      }
    }
  }
  // Animation libraries whose clips played on this page (anims.js): the shared idle / walk /
  // run, clips set on characters, emotes.
  if (usedAnimLibraries.size) {
    const ul = document.createElement('ul');
    list.append(Object.assign(document.createElement('p'), { textContent: 'Animations used in this world (retargeted onto each character by this game):' }), ul);
    const link = (href, textContent) => (href ? Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener', textContent }) : textContent);
    for (const l of usedAnimLibraries.values()) {
      const li = document.createElement('li');
      li.append('"', link(l.url, l.name), '" by ', l.author ?? 'unknown', ' (', link(l.license_url, l.license === 'CMU' ? 'free to use, CMU terms' : l.license), ')', l.credit ? `. ${l.credit}` : '');
      ul.append(li);
    }
  }
  // Parametric characters (character.js): MakeHuman's CC0 body, and what they wear. CC-BY
  // wardrobe items are credited by name while a character or a player wears one.
  const specs = [...[...entities.views.values()].map((v) => v.entity.character), player.customSpec?.(), ...(avatars.specs?.() ?? [])].filter(Boolean);
  if (specs.length) {
    const p = document.createElement('p');
    p.append('Characters: body, faces, skins and most clothes and hair from ', Object.assign(document.createElement('a'), { href: 'https://static.makehumancommunity.org/', target: '_blank', rel: 'noopener', textContent: 'MakeHuman' }), ' and its community (CC0).');
    list.append(p);
    try {
      const { characterData, characterCredits } = await import('./character.js');
      const data = await characterData();
      const worn = new Map();
      for (const s of specs) for (const c of characterCredits(data, s)) worn.set(c.name, c);
      if (worn.size) {
        const ul = document.createElement('ul');
        list.append(Object.assign(document.createElement('p'), { textContent: 'Worn by characters in this world (converted and refitted for this game):' }), ul);
        const link = (href, textContent) => (href ? Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener', textContent }) : textContent);
        for (const c of worn.values()) {
          const li = document.createElement('li');
          li.append('"', link(c.source, c.label), '" by ', c.author ?? 'unknown', ' (', link('https://creativecommons.org/licenses/by/4.0/', 'CC BY 4.0'), ')');
          ul.append(li);
        }
      }
    } catch {
      /* the credits of the rest still show */
    }
  }
  document.getElementById('credits-panel').classList.remove('hidden');
}
document.getElementById('credits-open').addEventListener('click', openCredits);
document.getElementById('credits-close').addEventListener('click', () => document.getElementById('credits-panel').classList.add('hidden'));
setInterval(refreshCredits, 2000);

// ---- loop ---------------------------------------------------------------

const timer = new THREE.Timer(); // as THREE.Clock was (deprecated in three r187)
let poseTimer = 0;
let lastPose = '';
const anchor = new THREE.Vector3();

/** One frame: update everything and render. */
function step() {
  perf.begin();
  timer.update();
  const dt = Math.min(0.05, timer.getDelta());
  const t = timer.getElapsed();
  updateTweens(dt);
  focus.update(dt);
  player.update(dt); // walking, or the fly camera (controls.update)
  perf.lap('player');
  avatars.update(dt);
  perf.lap('avatars');
  entities.update(dt, t, camera);
  perf.lap('entities');
  physics?.step(dt); // after entities: carried and thrown objects take their pose from their bodies
  perf.lap('physics');
  interact.update(dt); // what the crosshair is on, the E prompt, doors / switches / lights moving
  perf.lap('interact');
  game.update(dt); // rule zones and touches, the game HUD
  perf.lap('game');
  equip.update(dt); // held items: in the hand, use, projectiles, effects (after the camera is final)
  perf.lap('equip');
  scripts.update(dt); // the scripts' tick: what they asked for is applied, the world goes back to them
  perf.lap('scripts');
  destruction.update(dt); // debris, dust, and what the kinds of breakable things do each frame
  perf.lap('destruction');
  env.update(dt, camera.position);
  perf.lap('env');
  gi?.update(dt, camera); // the probes around the camera: this frame's share traced (gi.js)
  perf.lap('gi');

  // The orb hovers beside whoever it is working for.
  const other = orbFor && orbFor !== me?.id ? avatars.position(orbFor) : null;
  if (other) anchor.copy(other).add(new THREE.Vector3(1.2, 0.8, 0));
  else {
    const right = new THREE.Vector3(Math.cos(controls.yaw), 0, -Math.sin(controls.yaw));
    const fwd = new THREE.Vector3(-Math.sin(controls.yaw), 0, -Math.cos(controls.yaw));
    anchor.copy(camera.position).addScaledVector(right, 3.2).addScaledVector(fwd, 7).add(new THREE.Vector3(0, 1.4, 0));
  }
  orb.update(dt, anchor);

  poseTimer += dt;
  if (me && poseTimer > 1 / 12) {
    poseTimer = 0;
    // p: eyes (the camera when flying); walking adds mode, animation, character, heading, feet, speed.
    const pose = { t: 'pose', ...player.pose(), ...equip.pose(), yaw: +controls.yaw.toFixed(3), pitch: +controls.pitch.toFixed(3) };
    const key = JSON.stringify(pose);
    if (key !== lastPose) {
      lastPose = key;
      send(pose);
    }
  }

  perf.renderStart();
  post.render(env.night ?? 0, env.env?.glow ?? 1);
  // A step of the reflection probe's capture (one cube face, or its prefilter), after the frame:
  // this frame's shadow maps are reused. Spaced out while dynamic resolution is lowering the scale.
  env.afterRender(dt, camera, perf.dynres?.level ?? 0);
  perf.renderEnd();
  perf.end();
}

// A frame that throws must not end the game loop: the error is reported (the first few), the
// renderer is put back to its state between frames (render-guard.js), and the next frame comes.
let frameErrors = 0;
function frame() {
  try {
    step();
  } catch (err) {
    if (frameErrors++ < 5) console.error('[frame] a frame failed; the game goes on:', err);
    recoverRenderer(renderer, { scene, camera, toneMapping: THREE.AgXToneMapping, outputColorSpace: THREE.SRGBColorSpace });
  }
  requestAnimationFrame(frame);
}

// Optional start viewpoint from the link: ?at=x,y,z&look=x,y,z
const params = new URLSearchParams(location.search);
const vec = (s) => (s && s.split(',').map(Number).filter(Number.isFinite).length === 3 ? s.split(',').map(Number) : null);
const startAt = vec(params.get('at'));
if (startAt) {
  camera.position.set(...startAt);
  const look = vec(params.get('look'));
  if (look) {
    const d = new THREE.Vector3(...look).sub(camera.position);
    controls.yaw = Math.atan2(-d.x, -d.z);
    controls.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
  }
}

// Debug handle for the console and automated checks.
// tick: run one frame by hand (headless tests). It must not start another requestAnimationFrame
// loop: every extra loop renders the whole scene again each display frame, and a test that ticks a
// few hundred times would pile up hundreds of loops until the tab stalls.
window.__world = { entities, focus, camera, env, post, renderer, player, avatars, controls, interact, game, equip, scripts, perf, destruction, gi, tick: () => step() };
perf.scripts = scripts;

env.setAll(defaultsFromServer());
requestAnimationFrame(frame);
hud.join().then(connect);
