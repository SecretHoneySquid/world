// Soft tissue: the bounce and lag of flesh and tight clothing (glutes, thighs, calves, belly,
// chest, upper arms) as the body moves, on any skinned humanoid, without extra bones.
//
// Dev mode only: on for every character on a server started with npm run start:dev (SOFT_ON below;
// ?soft=0 turns it off for a page), never on a normal server.
//
// How it works:
//  - Regions. When a character first comes near the camera, every skinned mesh of it gets a
//    per-vertex weight for each soft region, measured in its bind pose from the mapped rig
//    (anim-core.js mapRig): glutes behind the hip joints between the iliac crest and the gluteal
//    fold (not the perineum and the cleft's lower midline: in a deep squat their bounce read as a
//    lump between the legs), thighs along the femur, calves on the back of the shin, the belly in
//    front of the lower spine, the chest in front of the rib cage at the measured bust height (or
//    the rig's own breast bones where skin follows them), the backs of the upper arms. The chest's
//    strength follows how far the bust stands out (next to nothing on a flat chest). Each weight is
//    the vertex's skin weight to that body part times smooth falloffs in the body's frame, so it
//    follows the body's shape and fades without edges; body and clothes get the same field, so
//    tight clothes move with the skin under them. The four largest weights of a vertex are packed
//    into one vec4 attribute, softW (region index + weight). Files whose inverse bind matrices
//    are empty for unused bones (Character Creator exports) get them from the rest pose. Copies of
//    a library model share the weights (measured once per geometry).
//  - Springs. Each region is a damped spring (natural frequency, damping ratio: the stiffness and
//    damping per unit mass) hung from a point of its bone (the glutes from the pelvis and the
//    thigh), integrated in world space against the point's motion: when the bone accelerates or
//    turns, the flesh lags, overshoots and settles. Stiffness differs by axis in the region's own
//    frame (along a limb it hardly moves). Gravity sags torso regions when the body bends or lies.
//    O(regions) per character per frame, no allocations.
//  - Display. After skinning, the vertex shader moves each vertex by its weights times its
//    regions' spring offsets (mesh space) and tilts the normal the way the moved surface turns
//    (a Gaussian falloff around the region's center). WebGPU: a node material setupPosition hook
//    (and castShadowPositionNode for shadows); classic WebGL: onBeforeCompile.
//  - Budget. Only the nearest SOFT.maxActive characters within SOFT.range meters of the camera are
//    simulated; others fade out. Driven from the skinned meshes' onBeforeRender (once per mixer
//    tick), so crowd walkers (walkers.js bakes its own meshes) never run it.
//  - Age. Glutes and chest only on adults: MakeHuman characters 18 or older (Character.years()),
//    library humanoids whose name does not say child/teen/girl/boy... and whose proportions are
//    an adult's (crown above the shoulders, hip joints against height).

import * as THREE from 'three';
import { GPU } from './gpu.js';
import { mapRig } from './anim-core.js';

const params = new URLSearchParams(globalThis.location?.search ?? '');
const stored = (k) => {
  try {
    return globalThis.localStorage?.getItem(k) ?? null;
  } catch {
    return null;
  }
};
/**
 * Is the feature on for this page? Dev mode only (the user's call, 2026-12-18): on a server started
 * with npm run start:dev (WORLD_DEV_ADULT=1) the page is marked <html data-dev="1"> (server/index.js)
 * and soft tissue is on for every character (the adult checks below still apply); ?soft=0 or
 * localStorage world.soft = '0' turns it off for a page. On a normal server it is never on.
 */
const DEV = globalThis.document?.documentElement?.dataset?.dev === '1';
export const SOFT_ON = DEV && params.get('soft') !== '0' && stored('world.soft') !== '0';

const NODES = SOFT_ON && GPU.on ? await import('three/webgpu') : null;
const TSL = SOFT_ON && GPU.on ? await import('three/tsl') : null;

// ---- tuning ------------------------------------------------------------------------------------

/**
 * All tunables. Per region kind: f natural frequency (Hz) and zeta damping ratio (per unit mass:
 * stiffness (2 pi f)^2, damping 2 zeta (2 pi f)); gain: share of the spring's swing the skin
 * shows; max: largest offset (meters, for a 1.7 m body; softly limited); axes: stiffness factors
 * in the region's frame [side, up (along the bone for limbs), forward]; gravity: share of the
 * sag when the region turns away from upright; adult: only on adults.
 */
export const SOFT = {
  strength: clampStrength(Number(stored('world.soft.strength') ?? 1)),
  range: 28, // meters from the camera
  maxActive: 8, // nearest characters simulated
  fade: 0.4, // seconds to fade in / out
  normals: 1, // how much the normals tilt with the moved surface (0: keep the skinned normals)
  regions: {
    glute: { f: 4.2, zeta: 0.2, gain: 1.0, max: 0.022, axes: [1.5, 1.0, 1.1], gravity: 0.5, adult: true },
    thigh: { f: 5.5, zeta: 0.28, gain: 0.75, max: 0.012, axes: [1.0, 4.0, 1.0], gravity: 0 },
    calf: { f: 7.0, zeta: 0.3, gain: 0.6, max: 0.008, axes: [1.0, 4.0, 1.0], gravity: 0 },
    belly: { f: 4.0, zeta: 0.28, gain: 0.8, max: 0.014, axes: [1.6, 1.0, 1.0], gravity: 0.12 }, // (an arched back stretches it flat: little sag)
    chest: { f: 3.4, zeta: 0.2, gain: 1.0, max: 0.022, axes: [1.4, 1.0, 1.15], gravity: 0.6, adult: true },
    upperArm: { f: 5.0, zeta: 0.25, gain: 0.6, max: 0.009, axes: [1.0, 4.0, 1.0], gravity: 0 },
  },
};

function clampStrength(v) {
  return Number.isFinite(v) ? Math.max(0, Math.min(2, v)) : 1;
}

/** Global strength 0..2 (1: as tuned), kept in localStorage. */
export function setSoftStrength(v) {
  SOFT.strength = clampStrength(v);
  try {
    globalThis.localStorage?.setItem('world.soft.strength', String(SOFT.strength));
  } catch {}
}
export const softStrength = () => SOFT.strength;

// Region slots: index i in the softW attribute and in the softU uniform array (2 vec4 per region).
const REGIONS = [
  ['gluteL', 'glute', 1], ['gluteR', 'glute', -1], ['thighL', 'thigh', 1], ['thighR', 'thigh', -1],
  ['calfL', 'calf', 1], ['calfR', 'calf', -1], ['belly', 'belly', 0], ['chestL', 'chest', 1], ['chestR', 'chest', -1],
  ['upperArmL', 'upperArm', 1], ['upperArmR', 'upperArm', -1],
];
const NR = 12; // slots (one spare)
const PACK = 0.999; // softW: index + weight * PACK

const MINOR = /\b(child|children|kid|kids|minor|minors|underage|teen|teens|teenager|boy|boys|girl|girls|toddler|baby|loli|shota)\b/i;
const G = { hips: 0, spine: 1, legL: 2, legR: 3, shinL: 4, shinR: 5, armL: 6, armR: 7, breastL: 8, breastR: 9, other: 10 };
const NG = 11;

// ---- shared state ------------------------------------------------------------------------------

const live = new Set(); // characters rendered lately
const byRoot = new WeakMap(); // inst.root -> state (softFor)
const ranked = []; // the same, sorted by distance (reused)
let rankAt = 0;
let buildAt = 0; // last time a character's regions were built (one per 60 ms)
const GRAVITY = new THREE.Vector3(0, -9.81, 0);
const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _m = new THREE.Matrix4(), _n = new THREE.Matrix3();
const sm = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// ---- attach ------------------------------------------------------------------------------------

/**
 * Gives an instance (instantiateCharacter / instantiateModel) soft tissue, if the feature is on
 * (or `force`). Cheap: hooks its skinned meshes; regions are measured when it first comes near
 * the camera. opts: { asset } (library models: its name decides the age gate with the
 * proportions), force. Returns the state (inst.soft) or null.
 */
export function softAttach(inst, { asset = null, force = false } = {}) {
  if ((!SOFT_ON && !force) || !inst?.root || inst.soft) return inst?.soft ?? null;
  if (GPU.on && !TSL) return null; // (forced on a WebGPU page without the flag: no node hooks loaded)
  const S = {
    inst,
    root: inst.root,
    asset,
    character: typeof inst.years === 'function', // MakeHuman (character.js)
    state: 'idle', // 'idle' | 'ready' | 'none' (not a humanoid)
    meshes: new Map(), // mesh -> { U: Float32Array, data }
    regions: [],
    stamp: NaN, // mixer time of the last step
    fade: 0,
    want: 0,
    display: 1, // debug: 0 shows no offset while the springs keep running
    scale: 1, // this character's strength, times the global one (softScale)
    dist: Infinity,
    seenAt: 0,
    scanAt: 0,
    adult: false,
    adultAt: 0,
    nameOk: asset ? null : true, // library: from the asset's name (async)
    unit: 1, // world meters per bind-space unit (measured per frame)
    zeroed: true,
    dirty: false,
  };
  inst.soft = S;
  byRoot.set(inst.root, S);
  if (asset) nameCheck(S, asset);
  // Library models arrive in their rest pose (instantiateModel stops its clips): each bone's local
  // transform now, for bones whose inverse bind matrix the file left empty (see bindMatrices).
  if (!S.character) {
    S.rest = new Map();
    S.root.traverse((o) => !o.isMesh && S.rest.set(o, new THREE.Matrix4().compose(o.position, o.quaternion, o.scale)));
  }
  hookAll(S);
  return S;
}

/** The instance's soft state, or null. */
export const softState = (inst) => inst?.soft ?? null;

/** Tests and tools: the soft state of the character an object belongs to (or is), or null. */
export function softFor(object) {
  for (let o = object; o; o = o.parent) if (byRoot.has(o)) return byRoot.get(o);
  let found = null;
  object?.traverse?.((o) => (found ??= byRoot.get(o) ?? null));
  return found;
}

/** The body changed shape (character.js): regions are measured again. */
export function softInvalidate(inst) {
  if (inst?.soft && inst.soft.state === 'ready') inst.soft.dirty = true;
}

/** Forgets the instance (character.js dispose). */
export function softDispose(inst) {
  const S = inst?.soft;
  if (!S) return;
  live.delete(S);
  for (const [mesh, M] of S.meshes) if (M.owned) for (const m of M.owned) m.dispose();
  S.meshes.clear();
  S.state = 'none';
}

/** Debug and demos: 0..1 of the offset shown, the springs run on (side-by-side renders). */
export function softDisplay(inst, k) {
  if (inst?.soft) inst.soft.display = k;
}

/**
 * One character's strength, 0..2, times the global SOFT.strength (default 1). For scripts and
 * demos; a saved per-entity setting would need an entity field (server schema + entities.js).
 */
export function softScale(inst, k) {
  if (inst?.soft) inst.soft.scale = Math.max(0, Math.min(2, Number(k) || 0));
}

async function nameCheck(S, asset) {
  try {
    const A = await import('./assets.js');
    const m = /^(sf|pp|si|ov):/.test(asset) || !asset.includes(':') ? await A.sketchfabMeta(asset) : null;
    const text = [m?.name, ...(m?.tags ?? []), asset].filter(Boolean).join(' ');
    S.nameOk = !MINOR.test(text);
  } catch {
    S.nameOk = !MINOR.test(asset);
  }
}

function hookAll(S) {
  S.root.traverse((o) => {
    if (!o.isSkinnedMesh || (o.userData.softHook && o.onBeforeRender === o.userData.softHook)) return;
    const prev = o.onBeforeRender;
    const fn = function (renderer, scene, camera, geometry, material, group) {
      prev.call(this, renderer, scene, camera, geometry, material, group);
      softRender(S, this, scene, camera, renderer);
    };
    o.onBeforeRender = fn;
    o.userData.softHook = fn;
  });
}

// ---- per draw ----------------------------------------------------------------------------------

function softRender(S, mesh, scene, camera, renderer) {
  if (S.state === 'none') return;
  const now = performance.now();
  S.frame = renderer?.info?.render?.frame ?? Math.floor(now);
  S.seenAt = now;
  if (!live.has(S)) live.add(S);
  // the main view (not a shadow map or a reflection probe's cube faces) sets the distance
  if (camera?.isPerspectiveCamera && !scene?.overrideMaterial && !camera.parent?.isCubeCamera) {
    const e = S.root.matrixWorld.elements;
    S.dist = Math.hypot(e[12] - camera.matrixWorld.elements[12], e[13] - camera.matrixWorld.elements[13], e[14] - camera.matrixWorld.elements[14]);
  }
  if (now - rankAt > 250) rank(now);
  if (S.state === 'idle') {
    if (!S.want || now - buildAt < 60) return;
    buildAt = now;
    build(S);
    if (S.state !== 'ready') return;
  }
  if (S.dirty && now - buildAt > 60) {
    buildAt = now;
    S.dirty = false;
    rebuild(S);
  }
  if (now - S.scanAt > 1000) scan(S, now);
  const mixer = S.inst.mixer;
  const t = mixer ? mixer.time : NaN;
  if (t !== S.stamp) {
    const dt = t - S.stamp;
    S.stamp = t;
    step(S, Number.isFinite(dt) ? dt : 0);
  }
  const M = S.meshes.get(mesh);
  if (M?.pending && S.frame !== M.pendingFrame) {
    // A character's own material is patched a frame after softW arrived: the classic renderer
    // sets up a program's vertex layout once, and softW must be uploaded by then.
    for (const m of M.pending) patchMaterial(m, mesh);
    M.pending = null;
  }
  if (M && (M.stamp !== S.stamp || M.display !== S.display)) {
    M.stamp = S.stamp;
    M.display = S.display;
    writeUniforms(S, mesh, M);
  }
}

/** Ranks the characters seen lately by distance: the nearest few within range simulate. */
function rank(now) {
  rankAt = now;
  ranked.length = 0;
  for (const S of live) {
    if (now - S.seenAt > 3000) {
      live.delete(S);
      S.want = 0;
      S.fade = 0;
      continue;
    }
    ranked.push(S);
  }
  ranked.sort((a, b) => a.dist - b.dist);
  for (let i = 0; i < ranked.length; i++) {
    const S = ranked[i];
    const want = i < SOFT.maxActive && S.dist < SOFT.range ? 1 : 0;
    if (want && !S.want) S.reset = true;
    S.want = want;
  }
  ranked.length = 0;
}

// ---- measuring the regions ---------------------------------------------------------------------

function skinnedMeshes(root) {
  const out = [];
  root.traverse((o) => {
    if (o.isSkinnedMesh && o.visible && o.skeleton && o.geometry?.attributes?.position && o.geometry.attributes.skinIndex && o.geometry.attributes.skinWeight) out.push(o);
  });
  return out;
}

const sideOf = (name) => {
  const n = name.replace(/^.*mixamorig\d*[:_]?/i, '').replace(/^CC_Base_/i, '');
  if (/(^|[_ .:-])(l|left)([_ .:-]|$)|^left|left$|\.l$/i.test(n)) return 'L';
  if (/(^|[_ .:-])(r|right)([_ .:-]|$)|^right|right$|\.r$/i.test(n)) return 'R';
  return null;
};

function none(S, why) {
  S.state = 'none';
  S.why = why;
}

/**
 * Bone -> inverse bind matrix. Some files leave it empty (identity) for bones no vertex follows
 * (Character Creator exports: thighs and upper arms, whose twist bones carry the skin): those get
 * their parent's bind matrix times their rest-pose local transform, up to a bone that has one.
 */
function bindInverses(S, meshes) {
  const raw = new Map();
  for (const m of meshes) m.skeleton.bones.forEach((b, i) => b && !raw.has(b) && raw.set(b, m.skeleton.boneInverses[i]));
  if (!S.rest) return raw;
  const I = new THREE.Matrix4().elements;
  const ok = (b) => raw.has(b) && raw.get(b).elements.some((v, i) => Math.abs(v - I[i]) > 1e-5);
  const bind = new Map();
  const bindOf = (b) => {
    if (bind.has(b)) return bind.get(b);
    let m = null;
    if (ok(b)) m = raw.get(b).clone().invert();
    else if (b.parent && S.rest.has(b) && S.rest.has(b.parent)) {
      const pb = bindOf(b.parent);
      if (pb) m = pb.clone().multiply(S.rest.get(b));
    }
    bind.set(b, m);
    return m;
  };
  const out = new Map();
  for (const b of raw.keys()) {
    if (ok(b)) out.set(b, raw.get(b));
    else {
      const m = bindOf(b);
      if (m) out.set(b, m.clone().invert());
    }
  }
  return out;
}

/** Measures the rig and the regions of every skinned mesh (first time near the camera). */
function build(S) {
  const t0 = performance.now();
  measure(S);
  S.buildMs = performance.now() - t0;
}

function measure(S) {
  const sceneRoot = S.inst.mixer?.getRoot?.() ?? S.inst.scene ?? S.root.children[0] ?? S.root;
  const meshes = skinnedMeshes(S.root);
  const rig = meshes.length ? mapRig(sceneRoot) : null;
  const P = rig?.parts ?? {};
  const need = ['hips', 'upperLegL', 'upperLegR', 'lowerLegL', 'lowerLegR', 'footL', 'footR', 'upperArmL', 'upperArmR', 'lowerArmL', 'lowerArmR'];
  if (!rig || need.some((k) => !P[k]) || !(P.neck || P.head)) return none(S, 'not a humanoid rig');
  // Bind space: the world as the skin was bound (bone = inverse of its inverse bind matrix).
  const inv = bindInverses(S, meshes);
  if (need.some((k) => !inv.has(P[k]))) return none(S, 'limb bones not skinned');
  const bindPos = (b) => (b && inv.has(b) ? new THREE.Vector3().setFromMatrixPosition(_m.copy(inv.get(b)).invert()) : null);
  const at = Object.fromEntries(Object.entries(P).map(([k, b]) => [k, bindPos(b)]));
  const spine = Object.keys(P).filter((k) => /^spine\d+$/.test(k)).sort((a, b) => +a.slice(5) - +b.slice(5)).map((k) => P[k]).filter((b) => inv.has(b));
  const neck = at.neck ?? at.head;
  const Hm = at.upperLegL.clone().add(at.upperLegR).multiplyScalar(0.5);
  const U = neck.clone().sub(Hm).normalize();
  const L = at.upperLegL.clone().sub(at.upperLegR);
  const hw = L.length();
  L.addScaledVector(U, -L.dot(U)).normalize();
  const F = new THREE.Vector3().crossVectors(L, U);
  const T = neck.distanceTo(Hm);
  if (!(hw > 0) || !(T > 0) || hw > T) return none(S, `odd proportions (hips ${hw}, torso ${T})`);
  // Body part of each bone: its nearest mapped ancestor (twist and helper bones go with it).
  const partOf = new Map(Object.entries(P).map(([k, b]) => [b, k]));
  const breast = new Map(); // bone -> 'L' | 'R'
  for (const b of inv.keys()) {
    if (!/(breast|boob|bust|(^|[_ .:-])pec(toral)?s?([_ .:-]|$))/i.test(b.name)) continue;
    const s = sideOf(b.name);
    if (s) breast.set(b, s);
  }
  const groupOf = (b) => {
    for (let o = b; o; o = o.parent) {
      if (breast.has(o)) return breast.get(o) === 'L' ? G.breastL : G.breastR;
      const k = partOf.get(o);
      if (!k) continue;
      if (k === 'hips') return G.hips;
      if (/^spine\d+$/.test(k) || /^shoulder[LR]$/.test(k)) return G.spine;
      if (k === 'upperLegL') return G.legL;
      if (k === 'upperLegR') return G.legR;
      if (k === 'lowerLegL') return G.shinL;
      if (k === 'lowerLegR') return G.shinR;
      if (k === 'upperArmL') return G.armL;
      if (k === 'upperArmR') return G.armR;
      return G.other;
    }
    return G.other;
  };
  // The body: the mesh with the most vertices (the regions are normalized and measured on it).
  const body = meshes.reduce((a, b) => (b.geometry.attributes.position.count > a.geometry.attributes.position.count ? b : a));
  // Breast bones count only where skin follows them (some rigs carry them unused).
  if (breast.size) {
    const bones = body.skeleton.bones, si = body.geometry.attributes.skinIndex, sw = body.geometry.attributes.skinWeight;
    const used = { L: 0, R: 0 };
    for (let i = 0; i < si.count; i++) {
      for (let k = 0; k < 4; k++) {
        const b = bones[si.getComponent(i, k)];
        if (b && breast.has(b) && sw.getComponent(i, k) > 0.3) used[breast.get(b)]++;
      }
    }
    for (const [b, s] of [...breast]) if (used[s] < 30) breast.delete(b);
  }
  const hasBreast = { L: [...breast.values()].includes('L'), R: [...breast.values()].includes('R') };
  const geo = {
    U, L, F, Hm, hw, T, at, hasBreast,
    Sm: at.upperArmL.clone().add(at.upperArmR).multiplyScalar(0.5),
    chest: null, // filled from the body below
  };
  S.rig = { P, inv, spine, groupOf, geo, body };
  // The chest's measure (sternum and bust front) and the regions' raw weights on the body.
  const bodyRaw = rawWeights(S, body);
  geo.chest = chestMeasure(S, body, bodyRaw);
  chestPass(S, bodyRaw); // (the geometric chest needs the rib cage line just measured)
  // Normalize each region so its core reaches 1; centroid and spread on the body.
  const n = body.geometry.attributes.position.count;
  const scale = new Float32Array(REGIONS.length);
  const stats = [];
  for (let r = 0; r < REGIONS.length; r++) {
    const vals = [];
    for (let i = 0; i < n; i++) {
      const w = bodyRaw.w[i * REGIONS.length + r];
      if (w > 0.02) vals.push(w);
    }
    vals.sort((a, b) => a - b);
    const p = vals.length > 20 ? vals[Math.floor(vals.length * 0.98)] : 0;
    scale[r] = p > 0.05 ? Math.min(4, 1 / p) : 0;
    let sw = 0;
    const c = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const w = Math.min(1, bodyRaw.w[i * REGIONS.length + r] * scale[r]);
      if (w <= 0.02) continue;
      const w2 = w * w;
      sw += w2;
      c.x += w2 * bodyRaw.p[3 * i];
      c.y += w2 * bodyRaw.p[3 * i + 1];
      c.z += w2 * bodyRaw.p[3 * i + 2];
    }
    if (sw <= 0) {
      stats.push(null);
      continue;
    }
    c.divideScalar(sw);
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.min(1, bodyRaw.w[i * REGIONS.length + r] * scale[r]);
      if (w <= 0.02) continue;
      s2 += w * w * ((bodyRaw.p[3 * i] - c.x) ** 2 + (bodyRaw.p[3 * i + 1] - c.y) ** 2 + (bodyRaw.p[3 * i + 2] - c.z) ** 2);
    }
    stats.push({ c, sigma: Math.sqrt(s2 / sw), mass: sw });
  }
  S.rig.scale = scale;
  // Height in bind units (for the size of the offsets) and the adult proportions.
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const y = bodyRaw.p[3 * i] * U.x + bodyRaw.p[3 * i + 1] * U.y + bodyRaw.p[3 * i + 2] * U.z;
    if (y < lo) lo = y;
    if (y > hi) hi = y;
  }
  const H = hi - lo;
  geo.H = H;
  geo.proportions = { crown: (hi - geo.Sm.dot(U)) / H, legs: (Hm.dot(U) - lo) / H };
  // Springs.
  S.regions = [];
  REGIONS.forEach(([key, kind, side], r) => {
    const st = stats[r];
    if (!st || st.mass < 1) return;
    const tune = SOFT.regions[kind];
    const s = side > 0 ? 'L' : 'R';
    let bones, frame;
    if (kind === 'glute') (bones = [[P.hips, 0.6], [P['upperLeg' + s], 0.4]]), (frame = 'torso');
    else if (kind === 'thigh') (bones = [[P['upperLeg' + s], 1]]), (frame = ['upperLeg' + s, 'lowerLeg' + s]);
    else if (kind === 'calf') (bones = [[P['lowerLeg' + s], 1]]), (frame = ['lowerLeg' + s, 'foot' + s]);
    else if (kind === 'upperArm') (bones = [[P['upperArm' + s], 1]]), (frame = ['upperArm' + s, 'lowerArm' + s]);
    else if (kind === 'belly') (bones = spine.length ? [[spine[0], 0.6], [P.hips, 0.4]] : [[P.hips, 1]]), (frame = 'torso');
    else {
      // chest: from the breast bone's parent where the rig has one, else the top of the spine
      const bb = [...breast.entries()].find(([, v]) => v === s)?.[0];
      const host = bb?.parent && inv.has(bb.parent) ? bb.parent : spine[spine.length - 1] ?? P.hips;
      bones = [[host, 1]];
      frame = 'torso';
    }
    const primary = bones[0][0];
    const pInv = inv.get(primary);
    // region frame (bind space) -> primary bone's local directions
    let ex, ey, ez;
    if (frame === 'torso') (ex = L.clone()), (ey = U.clone()), (ez = F.clone());
    else {
      ey = at[frame[1]].clone().sub(at[frame[0]]).normalize();
      ez = F.clone().addScaledVector(ey, -F.dot(ey));
      if (ez.lengthSq() < 1e-8) ez.copy(U).addScaledVector(ey, -U.dot(ey));
      ez.normalize();
      ex = new THREE.Vector3().crossVectors(ey, ez);
    }
    const n3 = new THREE.Matrix3().setFromMatrix4(pInv);
    const toLocalDir = (d) => d.clone().applyMatrix3(n3);
    const R = {
      key, kind, side, slot: r, tune,
      bones: bones.map(([b, w]) => ({ b, w, a: st.c.clone().applyMatrix4(inv.get(b)) })),
      primary,
      ax: [toLocalDir(ex), toLocalDir(ey), toLocalDir(ez)],
      gRest: [-U.dot(ex) * 9.81, -U.dot(ey) * 9.81, -U.dot(ez) * 9.81], // gravity in the region frame at rest
      sigma: st.sigma, // bind units
      gainScale: kind === 'chest' ? geo.chest?.gain ?? 0 : 1,
      adult: !!tune.adult,
      u: new THREE.Vector3(), v: new THREE.Vector3(), P: new THREE.Vector3(), V: new THREE.Vector3(),
      e: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
      D: new THREE.Vector3(), C: new THREE.Vector3(),
      init: false,
    };
    if (R.gainScale <= 0.01) return;
    S.regions.push(R);
  });
  if (!S.regions.length) return none(S, 'no soft regions found');
  S.state = 'ready';
  S.reset = true;
  for (const m of meshes) setupMesh(S, m, m === body ? bodyRaw : null);
  S.scanAt = performance.now();
}

const rawCache = new WeakMap(); // library geometry -> raw weights (copies of a model share both)

/** Raw region weights (before normalization) and bind-space positions of a mesh's vertices. */
function rawWeights(S, mesh) {
  const { geo, groupOf } = S.rig;
  const g = mesh.geometry;
  const cached = !S.character && rawCache.get(g);
  if (cached) {
    if (geo.chest) chestPass(S, cached);
    return cached;
  }
  const pos = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
  const n = pos.count;
  const bones = mesh.skeleton.bones;
  const grp = new Int8Array(bones.length).map((_, i) => (bones[i] ? groupOf(bones[i]) : G.other));
  const p = new Float32Array(n * 3);
  const w = new Float32Array(n * REGIONS.length);
  const spineMask = new Float32Array(n); // skin weight on the spine (chestPass)
  // plain arrays where the attributes are plain (most are), else the accessors
  const PA = !pos.isInterleavedBufferAttribute && !pos.normalized && pos.itemSize === 3 ? pos.array : null;
  const SI = !si.isInterleavedBufferAttribute && si.itemSize === 4 ? si.array : null;
  const SW = !sw.isInterleavedBufferAttribute && !sw.normalized && sw.itemSize === 4 ? sw.array : null;
  const bm = mesh.bindMatrix.elements;
  const { U, L, F, Hm, hw, T, at, hasBreast } = geo;
  const gs = new Float32Array(NG);
  const axis = (a, b) => {
    const d = at[b].clone().sub(at[a]);
    const len = d.length();
    return { o: at[a], d: d.divideScalar(len), len };
  };
  const ax = { thighL: axis('upperLegL', 'lowerLegL'), thighR: axis('upperLegR', 'lowerLegR'), calfL: axis('lowerLegL', 'footL'), calfR: axis('lowerLegR', 'footR'), armL: axis('upperArmL', 'lowerArmL'), armR: axis('upperArmR', 'lowerArmR') };
  const limbR = 0.25 * hw; // a limb's radius, about
  const along = (A, x, y, z) => ((x - A.o.x) * A.d.x + (y - A.o.y) * A.d.y + (z - A.o.z) * A.d.z) / A.len;
  // forward offset from the limb's axis at the vertex
  const fwdOff = (A, t, x, y, z) => {
    const cx = A.o.x + A.d.x * t * A.len, cy = A.o.y + A.d.y * t * A.len, cz = A.o.z + A.d.z * t * A.len;
    return (x - cx) * F.x + (y - cy) * F.y + (z - cz) * F.z;
  };
  for (let i = 0; i < n; i++) {
    const x0 = PA ? PA[3 * i] : pos.getX(i), y0 = PA ? PA[3 * i + 1] : pos.getY(i), z0 = PA ? PA[3 * i + 2] : pos.getZ(i);
    const x = bm[0] * x0 + bm[4] * y0 + bm[8] * z0 + bm[12];
    const y = bm[1] * x0 + bm[5] * y0 + bm[9] * z0 + bm[13];
    const z = bm[2] * x0 + bm[6] * y0 + bm[10] * z0 + bm[14];
    p[3 * i] = x;
    p[3 * i + 1] = y;
    p[3 * i + 2] = z;
    gs.fill(0);
    for (let k = 0; k < 4; k++) {
      const wt = SW ? SW[4 * i + k] : sw.getComponent(i, k);
      if (wt > 0) gs[grp[SI ? SI[4 * i + k] : si.getComponent(i, k)] ?? G.other] += wt;
    }
    spineMask[i] = gs[G.spine];
    const torso = gs[G.hips] + gs[G.spine];
    const dx = x - Hm.x, dy = y - Hm.y, dz = z - Hm.z;
    const lx = dx * L.x + dy * L.y + dz * L.z; // left of the midline
    const uy = dx * U.x + dy * U.y + dz * U.z; // above the hip joints
    const fz = dx * F.x + dy * F.y + dz * F.z; // in front of the hip joints
    const o = i * REGIONS.length;
    // glutes: behind the hip joints, from the gluteal fold to below the iliac crest
    const gMask = torso + gs[G.legL] + gs[G.legR];
    if (gMask > 0) {
      const back = sm(0.05 * hw, 0.45 * hw, -fz);
      const vert = sm(-1.05 * hw, -0.6 * hw, uy) * (1 - sm(0.2 * hw, 0.75 * hw, uy));
      // the midline below the hip joints (lower cleft, perineum) stays still; above, the cheeks
      // still meet across it
      const crotch = (1 - sm(0.08 * hw, 0.3 * hw, Math.abs(lx))) * (1 - sm(-0.45 * hw, -0.2 * hw, uy));
      if (back * vert * (1 - crotch) > 0) {
        for (let s = 0; s < 2; s++) {
          const sx = (s ? -1 : 1) * lx;
          w[o + s] = gMask * back * vert * (1 - crotch) * sm(-0.12 * hw, 0.3 * hw, sx) * (1 - sm(0.95 * hw, 1.4 * hw, sx));
        }
      }
    }
    for (let s = 0; s < 2; s++) {
      // thighs: the middle of the femur, all round
      let gi = s ? G.legR : G.legL;
      if (gs[gi]) {
        const A = s ? ax.thighR : ax.thighL;
        const t = along(A, x, y, z);
        w[o + 2 + s] = gs[gi] * sm(0.1, 0.32, t) * (1 - sm(0.68, 0.92, t));
      }
      // calves: the upper back of the shin
      gi = s ? G.shinR : G.shinL;
      if (gs[gi]) {
        const A = s ? ax.calfR : ax.calfL;
        const t = along(A, x, y, z);
        const a = sm(0.08, 0.28, t) * (1 - sm(0.55, 0.8, t));
        if (a > 0) w[o + 4 + s] = gs[gi] * a * (0.3 + 0.7 * sm(-0.15 * limbR, 0.5 * limbR, -fwdOff(A, t, x, y, z)));
      }
    }
    // belly: in front, from above the pubis to the lower ribs
    if (torso > 0) {
      const front = sm(0.15 * hw, 0.55 * hw, fz);
      const vert = sm(0.02 * T, 0.14 * T, uy) * (1 - sm(0.3 * T, 0.44 * T, uy));
      w[o + 6] = torso * front * vert * (1 - sm(0.5 * hw, 0.9 * hw, Math.abs(lx)));
    }
    for (let s = 0; s < 2; s++) {
      // chest: the rig's breast bones (else chestPass, from the front of the rib cage)
      if (hasBreast[s ? 'R' : 'L']) w[o + 7 + s] = gs[s ? G.breastR : G.breastL];
      // upper arms: the back of the arm, mid-bone
      const gi = s ? G.armR : G.armL;
      if (gs[gi]) {
        const A = s ? ax.armR : ax.armL;
        const t = along(A, x, y, z);
        const a = sm(0.15, 0.4, t) * (1 - sm(0.75, 0.95, t));
        if (a > 0) w[o + 9 + s] = gs[gi] * a * (0.4 + 0.6 * sm(-0.3 * limbR, 0.6 * limbR, -fwdOff(A, t, x, y, z)));
      }
    }
  }
  const raw = { p, w, spineMask };
  if (geo.chest) chestPass(S, raw);
  if (!S.character) rawCache.set(g, raw);
  return raw;
}

/** The chest without breast bones: the front of the rib cage around the measured bust height. */
function chestPass(S, raw) {
  const { U, L, F, Sm, Hm, T, hasBreast, chest: ch } = S.rig.geo;
  if (!ch || (hasBreast.L && hasBreast.R)) return;
  const n = raw.spineMask.length, R = REGIONS.length;
  for (let i = 0; i < n; i++) {
    const m = raw.spineMask[i];
    if (!(m > 0)) continue;
    const x = raw.p[3 * i], y = raw.p[3 * i + 1], z = raw.p[3 * i + 2];
    const ys = (x - Sm.x) * U.x + (y - Sm.y) * U.y + (z - Sm.z) * U.z;
    const vert = sm(ch.yb - 0.28 * T, ch.yb - 0.1 * T, ys) * (1 - sm(ch.yb + 0.12 * T, ch.yb + 0.3 * T, ys));
    if (!(vert > 0)) continue;
    const zs = (x - Sm.x) * F.x + (y - Sm.y) * F.y + (z - Sm.z) * F.z;
    const front = sm(ch.wall - 0.03 * T, ch.wall + 0.05 * T, zs);
    if (!(front > 0)) continue;
    const lx = (x - Hm.x) * L.x + (y - Hm.y) * L.y + (z - Hm.z) * L.z;
    for (let s = 0; s < 2; s++) {
      if (hasBreast[s ? 'R' : 'L']) continue;
      const sx = (s ? -1 : 1) * lx;
      raw.w[i * R + 7 + s] = m * vert * front * sm(0, 0.1 * T, sx) * (1 - sm(0.3 * T, 0.42 * T, sx));
    }
  }
}

/**
 * The chest's measure on the body, from the front of the torso slab by slab (height under the
 * shoulder joints): the bust's height (the most forward slab between 15 and 55 % of the torso
 * under the shoulders), the rib cage under it (the least forward slab below), and how far the bust
 * stands out from it: gain 0 for a flat chest (up to about 1.5 cm), 1 from about 5 cm on a 1.7 m
 * body. Tight tops that bridge the cleavage do not change it.
 */
function chestMeasure(S, body, raw) {
  const { geo } = S.rig;
  const { U, L, F, Sm, T, hasBreast } = geo;
  const n = raw.p.length / 3;
  const N = 22, step = (0.88 * T) / N; // slabs from the shoulder joints down to 0.88 T below
  const slabs = Array.from({ length: N }, () => []);
  for (let i = 0; i < n; i++) {
    const x = raw.p[3 * i] - Sm.x, y = raw.p[3 * i + 1] - Sm.y, z = raw.p[3 * i + 2] - Sm.z;
    const ys = x * U.x + y * U.y + z * U.z, lx = Math.abs(x * L.x + y * L.y + z * L.z);
    const k = Math.floor(-ys / step);
    if (k < 0 || k >= N || lx < 0.05 * T || lx > 0.3 * T) continue;
    if (hasBreast.L || hasBreast.R) {
      // with breast bones: the bust is where they hold the skin
      const bw = raw.w[i * REGIONS.length + 7] + raw.w[i * REGIONS.length + 8];
      if (-ys < 0.6 * T && bw < 0.3 && -ys > 0.1 * T && -ys < 0.55 * T) continue;
    }
    slabs[k].push(x * F.x + y * F.y + z * F.z);
  }
  const front = slabs.map((a) => (a.length >= 4 ? (a.sort((p, q) => p - q), a[Math.min(a.length - 1, Math.floor(a.length * 0.97))]) : NaN));
  let kb = -1;
  for (let k = 0; k < N; k++) if ((k + 0.5) * step >= 0.15 * T && (k + 0.5) * step <= 0.55 * T && Number.isFinite(front[k]) && (kb < 0 || front[k] > front[kb])) kb = k;
  if (kb < 0) return null;
  let ku = -1;
  for (let k = kb + 1; k < N && (k - kb) * step <= 0.4 * T; k++) if (Number.isFinite(front[k]) && (ku < 0 || front[k] < front[ku])) ku = k;
  if (ku < 0) return null;
  const prot = Math.max(0, front[kb] - front[ku]);
  S.rig.chestDbg = { bust: +((kb + 0.5) * step / T).toFixed(2), under: +((ku + 0.5) * step / T).toFixed(2), prot: +(prot / T).toFixed(3) };
  return { yb: -(kb + 0.5) * step, wall: front[ku], front: front[kb], prot, gain: sm(0.025 * T, 0.09 * T, prot) };
}

/** Packs a mesh's weights (top four regions per vertex) into its softW attribute; hooks its material. */
function setupMesh(S, mesh, raw = null) {
  if (S.meshes.has(mesh)) return;
  raw ??= rawWeights(S, mesh);
  const { scale } = S.rig;
  const n = mesh.geometry.attributes.position.count;
  const packed = new Float32Array(n * 4);
  const active = new Uint8Array(REGIONS.length);
  for (const R of S.regions) active[R.slot] = 1;
  let any = false;
  const top = [0, 0, 0, 0], idx = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    top.fill(0);
    for (let r = 0; r < REGIONS.length; r++) {
      if (!active[r]) continue;
      const w = Math.min(1, raw.w[i * REGIONS.length + r] * scale[r]);
      if (w < 0.004 || w <= top[3]) continue;
      let k = 3;
      while (k > 0 && top[k - 1] < w) (top[k] = top[k - 1]), (idx[k] = idx[k - 1]), k--;
      top[k] = w;
      idx[k] = r;
    }
    for (let k = 0; k < 4; k++) packed[4 * i + k] = top[k] > 0 ? idx[k] + top[k] * PACK : 0;
    any ||= top[0] > 0.02;
  }
  if (!any) return S.meshes.set(mesh, { skip: true });
  if (!setAttribute(mesh.geometry, packed)) return S.meshes.set(mesh, { skip: true });
  const U = (mesh.softU = new Float32Array(NR * 8));
  const M = { U, stamp: NaN, owned: null, skip: false };
  // Characters (character.js) own their body and clothes materials: patched in place. Library
  // models share theirs between copies: this copy gets its own.
  const mats = [mesh.material].flat();
  const out = mats.map((m) => {
    if (S.character) {
      if (GPU.on && !m.isNodeMaterial) return null; // (hair under WebGPU: a plain copy; left as it is)
      return m; // patched in place on a later frame (softRender)
    }
    const c = GPU.on ? nodeCopy(m) : m.clone();
    patchMaterial(c, mesh);
    return c;
  });
  if (out.some((m) => !m)) {
    if (!S.character) out.forEach((m) => m?.dispose());
    return S.meshes.set(mesh, { skip: true });
  }
  if (!S.character) {
    mesh.material = Array.isArray(mesh.material) ? out : out[0];
    M.owned = out;
  } else {
    M.pending = out;
    M.pendingFrame = S.frame;
  }
  S.meshes.set(mesh, M);
}

/** softW on a geometry (in place when it has one); within WebGPU's 8 vertex buffers and 16 attributes. */
function setAttribute(g, packed) {
  const cur = g.attributes.softW;
  if (cur && cur.count * 4 === packed.length) {
    if (cur.isInterleavedBufferAttribute) {
      const a = cur.data.array, st = cur.data.stride, off = cur.offset;
      for (let i = 0; i < cur.count; i++) for (let k = 0; k < 4; k++) a[i * st + off + k] = packed[4 * i + k];
      cur.data.needsUpdate = true;
    } else {
      cur.array.set(packed);
      cur.needsUpdate = true;
    }
    return true;
  }
  const attrs = Object.entries(g.attributes);
  if (attrs.length >= 16) return false;
  const buffers = new Set(attrs.map(([, a]) => (a.isInterleavedBufferAttribute ? a.data : a)));
  if (buffers.size < 8) {
    g.setAttribute('softW', new THREE.BufferAttribute(packed, 4));
    return true;
  }
  // share a buffer with another float attribute (same data, one buffer fewer)
  const host = attrs.find(([k, a]) => k !== 'position' && !a.isInterleavedBufferAttribute && a.array instanceof Float32Array && !a.normalized && a.itemSize <= 4);
  if (!host) return false;
  const [name, a] = host;
  const st = a.itemSize + 4, n = a.count;
  const arr = new Float32Array(n * st);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < a.itemSize; k++) arr[i * st + k] = a.array[i * a.itemSize + k];
    for (let k = 0; k < 4; k++) arr[i * st + a.itemSize + k] = packed[4 * i + k];
  }
  const ib = new THREE.InterleavedBuffer(arr, st);
  g.setAttribute(name, new THREE.InterleavedBufferAttribute(ib, a.itemSize, 0, false));
  g.setAttribute('softW', new THREE.InterleavedBufferAttribute(ib, 4, a.itemSize, false));
  return true;
}

/** Meshes added or removed since (clothes put on): new ones are measured and hooked. */
function scan(S, now) {
  S.scanAt = now;
  if (S.state !== 'ready') return;
  hookAll(S);
  const seen = new Set();
  for (const m of skinnedMeshes(S.root)) {
    seen.add(m);
    if (!S.meshes.has(m)) setupMesh(S, m);
  }
  for (const m of [...S.meshes.keys()]) if (!seen.has(m)) S.meshes.delete(m);
}

/** The body changed shape: weights and regions measured again, the springs kept. */
function rebuild(S) {
  const old = S.regions;
  const meshes = [...S.meshes.keys()];
  S.meshes.clear();
  S.state = 'idle';
  build(S);
  if (S.state !== 'ready') return;
  for (const R of S.regions) {
    const o = old.find((x) => x.key === R.key);
    if (o) R.u.copy(o.u), R.v.copy(o.v);
  }
  for (const m of meshes) if (!S.meshes.has(m)) setupMesh(S, m);
}

// ---- the springs -------------------------------------------------------------------------------

function adultNow(S, now) {
  if (now - S.adultAt < 1000) return S.adult;
  S.adultAt = now;
  if (S.character) {
    S.adult = S.inst.years() >= 18;
    return S.adult;
  }
  const pr = S.rig?.geo.proportions;
  // An adult's hip joints stand at about half the height (a child's legs are shorter: 0.45 at
  // six) and the crown about a fifth above the shoulder joints (hair included; a child's head is
  // bigger). Teenagers look like adults: their names have to say it.
  S.adult = S.nameOk === true && !!pr && pr.crown < 0.27 && pr.legs > 0.47;
  return S.adult;
}

const _p = new THREE.Vector3(), _a = new THREE.Vector3(), _g = new THREE.Vector3();
function step(S, dt) {
  const now = performance.now();
  const target = S.want;
  if (S.reset) {
    S.reset = false;
    for (const R of S.regions) R.init = false;
  }
  if (dt > 0 && dt < 0.5) S.fade = target > S.fade ? Math.min(target, S.fade + dt / SOFT.fade) : Math.max(target, S.fade - dt / SOFT.fade);
  else if (!(dt > 0)) S.fade = target ? S.fade : 0;
  const k0 = SOFT.strength * S.scale * S.fade;
  if (S.fade <= 0 || SOFT.strength <= 0 || S.scale <= 0) {
    if (!S.zeroed) {
      for (const R of S.regions) R.D.set(0, 0, 0), (R.init = false);
      S.zeroed = true;
    }
    return;
  }
  S.zeroed = false;
  const adult = adultNow(S, now);
  // world meters per bind unit: the hip joints' distance now against at rest
  const P = S.rig.P;
  const eL = P.upperLegL.matrixWorld.elements, eR = P.upperLegR.matrixWorld.elements;
  S.unit = Math.hypot(eL[12] - eR[12], eL[13] - eR[13], eL[14] - eR[14]) / S.rig.geo.hw || S.unit;
  const height = S.rig.geo.H * S.unit;
  const big = !(dt > 0) || dt > 0.25; // a jump in time (or none): start at rest
  const n = big ? 0 : Math.min(16, Math.ceil(dt / (1 / 240)));
  const h = big ? 0 : dt / n;
  for (const R of S.regions) {
    // the anchor point now (a blend of bones' points)
    _p.set(0, 0, 0);
    for (const B of R.bones) _p.addScaledVector(_a.copy(B.a).applyMatrix4(B.b.matrixWorld), B.w);
    for (let j = 0; j < 3; j++) R.e[j].copy(R.ax[j]).transformDirection(R.primary.matrixWorld);
    const tune = R.tune;
    if (!R.init || big || _p.distanceToSquared(R.P) > 1) {
      R.P.copy(_p);
      R.V.set(0, 0, 0);
      R.u.set(0, 0, 0);
      R.v.set(0, 0, 0);
      R.init = true;
      R.fresh = true;
    } else {
      // the anchor's change of velocity kicks the flesh the other way (not on the first step
      // after a reset: its velocity was not known)
      _a.copy(_p).sub(R.P).divideScalar(dt);
      if (!R.fresh) R.v.sub(_w.copy(_a).sub(R.V));
      R.fresh = false;
      R.V.copy(_a);
      R.P.copy(_p);
      // gravity against the rest pose's (torso regions sag as the body bends)
      _g.set(0, 0, 0);
      if (tune.gravity) {
        _g.copy(GRAVITY);
        for (let j = 0; j < 3; j++) _g.addScaledVector(R.e[j], -R.gRest[j]);
        _g.multiplyScalar(tune.gravity);
      }
      const w0 = 2 * Math.PI * tune.f;
      for (let j = 0; j < 3; j++) {
        const e = R.e[j];
        let u = R.u.dot(e), v = R.v.dot(e);
        const u0 = u, v0 = v;
        const wj = w0 * Math.sqrt(tune.axes[j]);
        const kk = wj * wj, cc = 2 * tune.zeta * wj, ag = _g.dot(e);
        for (let s = 0; s < n; s++) {
          v += (ag - kk * u - cc * v) * h;
          u += v * h;
        }
        R.u.addScaledVector(e, u - u0);
        R.v.addScaledVector(e, v - v0);
      }
    }
    // shown: limited softly, scaled to the body and the settings
    const max = tune.max * (height / 1.7);
    const mag = R.u.length();
    if (mag > 4 * max) R.u.multiplyScalar((4 * max) / mag), R.v.multiplyScalar(0.5);
    const lim = mag > 1e-9 ? (max * Math.tanh(mag / max)) / mag : 0;
    const gate = R.adult && !adult ? 0 : 1;
    R.D.copy(R.u).multiplyScalar(lim * tune.gain * R.gainScale * k0 * gate);
    R.C.copy(_p);
    R.invS2 = 1 / Math.max(1e-6, (R.sigma * S.unit) ** 2);
  }
}

/** The regions' offsets and centers in this mesh's space after skinning (its matrixWorld inverse). */
function writeUniforms(S, mesh, M) {
  const U = M.U;
  if (!U) return;
  if (S.zeroed || !S.display) {
    if (!M.zero) U.fill(0), (M.zero = true);
    return;
  }
  M.zero = false;
  _m.copy(mesh.matrixWorld).invert();
  _n.setFromMatrix4(_m);
  const e = _m.elements;
  const s2 = e[0] * e[0] + e[1] * e[1] + e[2] * e[2]; // (local units per meter)^2
  for (const R of S.regions) {
    const o = R.slot * 8;
    _v.copy(R.D).multiplyScalar(S.display).applyMatrix3(_n);
    U[o] = _v.x;
    U[o + 1] = _v.y;
    U[o + 2] = _v.z;
    _v.copy(R.C).applyMatrix4(_m);
    U[o + 4] = _v.x;
    U[o + 5] = _v.y;
    U[o + 6] = _v.z;
    U[o + 7] = (R.invS2 / s2) * SOFT.normals;
  }
}

// ---- the vertex hook ---------------------------------------------------------------------------

// Classic WebGL: after skinning (skinning_vertex), the offset; the normal tilted as the moved
// surface turns (vNormal is written again from it).
const GLSL_PARS = /* glsl */ `
attribute vec4 softW;
uniform vec4 softU[ ${2 * NR} ];
`;
const glslBody = (normals) => /* glsl */ `
#ifdef USE_SKINNING
{
  vec3 softD = vec3( 0.0 );
  vec3 softC = vec3( 0.0 );
  for ( int k = 0; k < 4; k ++ ) {
    float s = softW[ k ];
    int i = int( s ) * 2;
    float w = fract( s ) * ${(1 / PACK).toFixed(6)};
    vec4 D = softU[ i ];
    vec4 C = softU[ i + 1 ];
    softD += w * D.xyz;
    ${normals ? 'softC += ( w * dot( D.xyz, objectNormal ) * C.w ) * ( transformed - C.xyz );' : ''}
  }
  transformed += softD;
  ${normals ? `#ifndef FLAT_SHADED
  vec3 softN = normalMatrix * normalize( objectNormal + softC );
  #ifdef FLIP_SIDED
  softN = - softN;
  #endif
  vNormal = normalize( softN );
  #endif` : ''}
}
#endif
`;

// WebGPU: the same nodes for every material; the offsets are read from the mesh drawn
// (object.softU), so copies that share a build each get their own.
let nodes = null;
function softNodes() {
  if (nodes) return nodes;
  const { attribute, referenceBuffer, positionLocal, normalLocal, int, dot } = TSL;
  const W = attribute('softW', 'vec4');
  const U = referenceBuffer('softU', 'vec4', 2 * NR);
  let disp = null, corr = null;
  for (const c of ['x', 'y', 'z', 'w']) {
    const s = W[c];
    const i = int(s).mul(2);
    const w = s.fract().mul(1 / PACK);
    const D = U.element(i), C = U.element(i.add(1));
    const d = D.xyz.mul(w);
    const k = positionLocal.sub(C.xyz).mul(w.mul(dot(D.xyz, normalLocal)).mul(C.w));
    disp = disp ? disp.add(d) : d;
    corr = corr ? corr.add(k) : k;
  }
  nodes = { disp, corr, shadow: positionLocal.add(disp) };
  return nodes;
}

function patchMaterial(m, mesh) {
  if (m.userData.softPatched) {
    if (m.userData.softUniform) m.userData.softUniform.value = mesh.softU;
    return;
  }
  m.userData.softPatched = true;
  if (m.isNodeMaterial) {
    const base = m.setupPosition;
    m.setupPosition = function (builder) {
      const out = base.call(this, builder);
      if (builder.object?.isSkinnedMesh && builder.geometry?.hasAttribute?.('softW') && builder.object.softU) {
        const { positionLocal, normalLocal, positionPrevious } = TSL;
        const N = softNodes();
        if (builder.hasGeometryAttribute('normal')) normalLocal.assign(normalLocal.add(N.corr).normalize());
        positionLocal.addAssign(N.disp);
        if (builder.needsPreviousData()) positionPrevious.addAssign(N.disp); // the offset is no motion (TRAA)
      }
      return out;
    };
    m.castShadowPositionNode = softNodes().shadow;
  } else {
    const uni = (m.userData.softUniform = { value: mesh.softU });
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev?.call(m, shader, renderer);
      if (!shader.vertexShader.includes('#include <skinning_vertex>')) return;
      const normals = shader.vertexShader.includes('#include <normal_vertex>') && shader.vertexShader.includes('#include <beginnormal_vertex>');
      shader.uniforms.softU = uni;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${GLSL_PARS}`)
        .replace('#include <skinning_vertex>', `#include <skinning_vertex>\n${glslBody(normals)}`);
    };
  }
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => `${key()}|soft-1`;
  m.needsUpdate = true;
}

/** WebGPU: a node material copy of a plain material (as the renderer would make), for the hook. */
function nodeCopy(src) {
  if (src.isNodeMaterial) return src.clone();
  const Cls = NODES[src.type.replace(/Material$/, 'NodeMaterial')] ?? NODES.MeshStandardNodeMaterial;
  const m = new Cls();
  for (const k in src) if (k !== 'uuid' && k !== 'type' && k !== 'id' && k !== '_listeners' && typeof src[k] !== 'function') m[k] = src[k];
  m.userData = { ...src.userData };
  m.needsUpdate = true;
  return m;
}

/** Numbers for tests and the report: regions, their anchors and sizes, the rig's proportions. */
export function softInfo(inst) {
  const S = inst?.soft;
  if (!S) return null;
  return {
    state: S.state,
    why: S.why ?? null,
    want: S.want,
    fade: +S.fade.toFixed(2),
    scale: S.scale,
    dist: +S.dist.toFixed(1),
    adult: S.adult,
    nameOk: S.nameOk,
    meshes: [...S.meshes.entries()].map(([m, M]) => ({ name: m.name, verts: m.geometry.attributes.position.count, soft: !M.skip })),
    proportions: S.rig?.geo.proportions ? Object.fromEntries(Object.entries(S.rig.geo.proportions).map(([k, v]) => [k, +v.toFixed(3)])) : null,
    chest: S.rig?.geo.chest ? { prot: +(S.rig.geo.chest.prot / S.rig.geo.T).toFixed(3), gain: +S.rig.geo.chest.gain.toFixed(2) } : null,
    breastBones: S.rig ? S.rig.geo.hasBreast : null,
    chestProfile: S.rig?.chestDbg ?? null,
    buildMs: S.buildMs != null ? +S.buildMs.toFixed(1) : null,
    regions: S.regions.map((R) => ({ key: R.key, bone: R.primary.name, gain: +R.gainScale.toFixed(2), sigma_m: +(R.sigma * S.unit).toFixed(3), D_mm: +(R.D.length() * 1000).toFixed(1) })),
  };
}

