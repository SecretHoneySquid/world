// One shared queue for renderer.compileAsync() (three r187, WebGPURenderer): shaders and pipelines
// compiled in the background, one compile at a time, so a new graphics level, a breaking building or
// the reflection probe's first capture does not stall the frame it first appears in.
//
// Why a queue: compileAsync saves the renderer's state when it starts and puts it back each time it
// yields to the frame loop. Two at once put back each other's stale state. And a compile aimed at a
// render target with several outputs (the scene pass of high and ultra) "put back" that target and
// its outputs between frames: the frames then drew into it instead of the screen, which stopped
// updating. Here every compile runs alone, and while it runs, each time it hands the renderer back
// it is set to what it was before the compile (no target, no outputs: the frame loop's state).
//
// What a compile is for matters: the scene pass of each graphics level draws into its own kind of
// target (multisampled at medium; color, normals, motion and base color at high and ultra), and a
// material compiled for one does not serve another. post-gpu.js names the pass the scene is drawn
// in now (setScenePass); forScene() compiles for it, as the next frame will draw.
//
// And a compile must make each pipeline for the target it built the shader for. compileAsync notes
// its target's attachments once, when it starts, in a render context object that every compile and
// clear() with the same kind of target shares, and makes the pipelines item by item, often many
// frames later. By then the target may have been resized or freed (the probe's face target when its
// size changes, a pass when the window or the render scale changes, or when a level is put away),
// or another compile or clear may have pointed that shared object at its own target: pipelines then
// failed ("depthStencil format undefined"), or were made with more color targets than the shader
// has outputs (a cut face's material then drew nothing). Each time compileAsync takes up a work
// item, its render context is pointed at that item's own target again, as it is now.
//
// One bad item must not break the rest. An item whose geometry or material was freed (or whose
// geometry was emptied) before its turn is skipped; an exception in one item (a uniform of a freed
// object read as undefined: "updateVector4 ... reading 'x'") skips that item only. And should
// compileAsync fail anyway, the renderer is unwound (render target, outputs, nesting, draw
// function): it had been left inside the failed item, drawing every later frame into the pass's
// target instead of the screen, which froze.

import { emptyGeometry, reportSkip } from './render-guard.js';

let renderer = null;
let tail = Promise.resolve();
let outer = null; // the renderer's state to hand back while a compile runs ({ rt, face, mip, mrt })
let scenePass = null; // { renderTarget, mrt } of the pass the scene is drawn in now (null: the screen)
let pending = 0;

/** The renderer every compile goes to (main.js, once). Classic WebGL renderers are ignored. */
export function setRenderer(r) {
  if (!r?.compileAsync || !r._finishPreCompile || renderer === r) return;
  renderer = r;
  // compileAsync hands the renderer back through _finishPreCompile (before each yield and at the
  // end): what it puts back is the state it found, which for a compile aimed at a pass's target is
  // that target. Hand back the state from before the compile instead.
  const finish = r._finishPreCompile;
  r._finishPreCompile = function (...args) {
    const out = finish.apply(this, args);
    if (outer) {
      this.setRenderTarget(outer.rt, outer.face, outer.mip);
      this.setMRT(outer.mrt);
    }
    return out;
  };
  // Each work item, as compileAsync takes it up (again after every yield): skipped when what it
  // draws with was freed or emptied meanwhile; otherwise its render context points at its own
  // target's attachments as they are now (see the top of the file).
  const begin = r._beginPreCompile;
  r._beginPreCompile = function (state, ...args) {
    const out = begin.call(this, state, ...args);
    const item = state?.item;
    if (!item) return out;
    if (freed.has(item.material) || freed.has(item.object?.geometry) || emptyGeometry(item.object?.geometry)) item.skip = true;
    const ctx = state.renderContext, rt = state.renderTarget;
    if (!item.skip && ctx && rt && this._textures) {
      try {
        this._textures.updateRenderTarget(rt, state.activeMipmapLevel ?? 0);
        const data = this._textures.get(rt);
        ctx.textures = data.textures;
        ctx.depthTexture = data.depthTexture;
      } catch (err) {
        item.skip = true;
        reportSkip('compile', err, item.object, item.material);
      }
    }
    return out;
  };
  // Items are queued as the compile walks the scene: nothing for empty geometries, and a note of
  // what is freed before the item's turn.
  const create = r._createObjectPipeline;
  r._createObjectPipeline = function (object, material, ...rest) {
    const g = object?.geometry;
    if (emptyGeometry(g)) return;
    g.addEventListener?.('dispose', onFreed);
    material?.addEventListener?.('dispose', onFreed);
    return create.call(this, object, material, ...rest);
  };
  // The steps compileAsync takes for each item: skipped for a skipped item, and an exception in one
  // skips that item (frames drawn meanwhile, with no item in progress, are not touched).
  const step = (obj, name, none) => {
    const fn = obj?.[name];
    if (typeof fn !== 'function') return;
    obj[name] = function (...a) {
      const item = r._precompilationState?.item;
      if (!item) return fn.apply(this, a);
      if (item.skip) return none();
      try {
        return fn.apply(this, a);
      } catch (err) {
        item.skip = true;
        reportSkip('compile', err, item.object, item.material);
        return none();
      }
    };
  };
  const nothing = () => undefined, resolved = () => Promise.resolve(null);
  step(r._nodes, 'getForRenderAsync', resolved);
  step(r._nodes, 'updateBefore', nothing);
  step(r._geometries, 'updateForRender', nothing);
  step(r._nodes, 'updateForRender', nothing);
  step(r._bindings, 'updateForRender', nothing);
  step(r._pipelines, 'getForRender', nothing);
  step(r._nodes, 'updateAfter', nothing);
}

/**
 * At most this many pipelines are handed to the GPU process to compile in the background at a time;
 * the rest wait here. compileAsync asks for all of a level's pipelines at once (hundreds), and the GPU
 * process works through them in turn: a pipeline a frame needed right away (a newly damaged building,
 * a pit, a shadow) then waited behind the whole backlog, and the frame with it, for 0.3 s to several
 * seconds while a new graphics level was being prepared.
 */
const MAX_IN_FLIGHT = 2;
function throttle(device) {
  if (!device || device.__throttled) return;
  device.__throttled = true;
  let inFlight = 0;
  const waiting = [];
  const next = () => {
    while (inFlight < MAX_IN_FLIGHT && waiting.length) {
      const job = waiting.shift();
      inFlight++;
      job().finally(() => {
        inFlight--;
        next();
      });
    }
  };
  // three hands over one descriptor object it reuses and resets right after the call (its top-level
  // fields replaced, `multisample` reset in place): what waits here is a copy as it was.
  const copy = (desc) => {
    const d = { ...desc };
    if (desc.multisample) d.multisample = { ...desc.multisample };
    return d;
  };
  for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
    if (typeof device[name] !== 'function') continue;
    const fn = device[name].bind(device);
    device[name] = (desc) => {
      const d = copy(desc);
      return new Promise((resolve, reject) => {
        waiting.push(() => fn(d).then(resolve, reject));
        next();
      });
    };
  }
}

const freed = new WeakSet(); // geometries and materials freed while a compile had them queued
function onFreed(e) {
  freed.add(e.target);
}

/**
 * After compileAsync failed: the renderer as the frame loop needs it (no work item in progress, its
 * draw function, no compile queue, the target and outputs from before the compile).
 */
function unwind(R, saved) {
  try {
    if (R._precompilationState) R._finishPreCompile();
    R._handleObjectFunction = saved.handle;
    R._currentRenderObjectFunction = saved.objectFn;
    R._compilationPromises = saved.promises;
    R._currentRenderContext = saved.context;
    if (typeof R._callDepth === 'number') R._callDepth = saved.depth;
    R.setRenderTarget(saved.was.rt, saved.was.face, saved.was.mip);
    R.setMRT(saved.was.mrt);
  } catch (err) {
    console.warn('[compile-queue] unwind', err);
  }
}

/** post-gpu.js: the scene pass now on screen ({ renderTarget, mrt }, or null when the scene is drawn straight to the screen). */
export function setScenePass(pass) {
  scenePass = pass;
}

/** How many compiles are queued or running. */
export const busy = () => pending;

/** Whether compiles go through this queue (a WebGPURenderer is set; not on the classic WebGL renderer). */
export const ready = () => !!renderer;

/**
 * compileAsync takes what it compiles from the camera's view of the scene, as a frame would draw it:
 * hidden objects and those out of view are left out. They are then compiled in the frame that first
 * draws them, all at once, with the GPU waiting on their shaders: a new graphics level stalled for
 * 0.4-0.8 s (and seconds with a cold shader cache) the moment it showed, and again on turning around
 * (the buildings behind, damaged pieces, pits). With `all`, everything under `object` counts as in
 * view and shown for the moment compileAsync collects its work (it does that before it first yields);
 * each object's own settings are put back right after.
 */
function lifted(object, fn) {
  const hidden = [], culled = [];
  // (A hidden branch with a light in it stays hidden: its light would change every shader compiled.)
  const hasLight = (o) => {
    let found = false;
    o.traverse((x) => (found ||= !!x.isLight));
    return found;
  };
  object.traverse((o) => {
    if (o.visible === false && !o.isLight && !o.isCamera && !hasLight(o)) {
      hidden.push(o);
      o.visible = true;
    }
    if ((o.isMesh || o.isLine || o.isPoints || o.isSprite) && o.frustumCulled) {
      culled.push(o);
      o.frustumCulled = false;
    }
  });
  try {
    return fn();
  } finally {
    for (const o of hidden) o.visible = false;
    for (const o of culled) o.frustumCulled = true;
  }
}

/**
 * Compiles what `object` draws with (a scene, a group or a mesh) for drawing with `camera` into
 * `target` with the outputs `mrt` (null, null: the screen), in turn with every other compile.
 * scene: the scene whose lights and environment it is drawn with (when object is not the scene).
 * all: hidden objects and those out of view too (see lifted()). Resolves when done (never rejects);
 * with maxMs, after that at the latest (the compile goes on).
 */
export function compile(object, camera, { scene = null, target = null, mrt = null, maxMs = 0, all = false } = {}) {
  const R = renderer;
  if (!R || !object || !camera) return Promise.resolve();
  throttle(R.backend?.device);
  pending++;
  let saved = null;
  const run = tail
    .then(() => {
      if (R._isDeviceLost) return;
      const was = { rt: R.getRenderTarget(), face: R.getActiveCubeFace(), mip: R.getActiveMipmapLevel(), mrt: R.getMRT() };
      saved = { was, handle: R._handleObjectFunction, objectFn: R._currentRenderObjectFunction, promises: R._compilationPromises, context: R._currentRenderContext, depth: R._callDepth };
      outer = was;
      R.setRenderTarget(target);
      R.setMRT(mrt);
      let p;
      try {
        p = all ? lifted(object, () => R.compileAsync(object, camera, scene ?? object)) : R.compileAsync(object, camera, scene ?? object);
      } finally {
        // Still inside its first work item (waiting on a microtask), compileAsync needs the target
        // it was given; it hands the renderer back itself (see setRenderer). Otherwise do it here.
        if (R._precompilationState === null) {
          R.setRenderTarget(was.rt, was.face, was.mip);
          R.setMRT(was.mrt);
        }
      }
      return p;
    })
    .catch((err) => {
      console.warn('[compile-queue] a compile failed (the renderer is put back; what it left is compiled when first drawn):', err);
      if (saved) unwind(R, saved);
    })
    .finally(() => {
      outer = null;
      pending--;
    });
  tail = run;
  if (!(maxMs > 0)) return run;
  let timer;
  return Promise.race([run, new Promise((r) => (timer = setTimeout(r, maxMs)))]).finally(() => clearTimeout(timer));
}

/** Compiles `object` for the scene pass on screen now (setScenePass), as the next frame draws it. all: see compile(). */
export function forScene(object, camera, { scene = null, maxMs = 0, all = false } = {}) {
  return compile(object, camera, { scene, target: scenePass?.renderTarget ?? null, mrt: scenePass?.mrt ?? null, maxMs, all });
}

/** Compute shaders (renderer.compileComputeAsync) compiled in turn with the other compiles. Never rejects. */
export function compileCompute(nodes) {
  const R = renderer;
  if (!R?.compileComputeAsync) return Promise.resolve();
  throttle(R.backend?.device);
  pending++;
  const run = tail
    .then(() => (R._isDeviceLost ? undefined : R.compileComputeAsync(nodes)))
    .catch((err) => console.warn('[compile-queue] a compute compile failed (compiled when first used):', err))
    .finally(() => pending--);
  tail = run;
  return run;
}
