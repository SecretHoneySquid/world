// Keeps rendering going when one thing in the scene is broken (WebGPURenderer, three r187).
//
// An exception thrown while one object is drawn used to end the whole frame, and with it the game
// loop: the next frame was never asked for, and the screen froze. Seen under heavy destruction: a
// uniform of a freed object read as undefined ("updateVector4 ... reading 'x'"), and a mesh left
// with an empty geometry (no attributes at all) whose material then compiled against inputs that
// were not there (a shader dividing 0 by 0, rejected). Now:
//   - an object whose geometry is empty (no index, no position) is not drawn: it could not draw
//     anything, and its material is not compiled for nothing;
//   - an exception while drawing one object skips that object (reported once per material) and the
//     frame goes on;
//   - recoverRenderer() puts the renderer's frame-level state back after a frame that threw anyway
//     (main.js), so the next frame draws to the screen as usual.

const reported = new WeakSet();
let reports = 0;

/** True when a geometry has nothing to draw (no index and no position: an emptied BufferGeometry). */
export const emptyGeometry = (g) => !g || (!g.index && !g.attributes?.position);

/** Reports a skipped draw or compile once per material (and at most 20 in all). */
export function reportSkip(what, err, object, material) {
  if (material && reported.has(material)) return;
  if (material) reported.add(material);
  if (reports++ >= 20) return;
  console.warn(`[render-guard] ${what} skipped for "${object?.name || object?.type || '?'}" (${material?.name || material?.type || '?'}):`, err);
}

/** Installs the per-object guard on a WebGPURenderer (once). */
export function guardRenderer(R) {
  if (!R || R.__guarded || typeof R._renderObjectDirect !== 'function') return;
  R.__guarded = true;
  const direct = R._renderObjectDirect;
  // _renderScene sets _handleObjectFunction = this._renderObjectDirect for every render, so the
  // instance property takes effect at once (shadow passes draw through it too).
  R._renderObjectDirect = function (object, material, ...rest) {
    if (emptyGeometry(object.geometry)) return;
    try {
      return direct.call(this, object, material, ...rest);
    } catch (err) {
      reportSkip('draw', err, object, material);
    }
  };
  if (R._handleObjectFunction === direct) R._handleObjectFunction = R._renderObjectDirect;
}

/**
 * After a frame that threw: the renderer's frame-level state as a frame starts (no target, no MRT,
 * nothing nested, the default draw function), tone mapping as it was before the post-processing
 * switched it off, the camera without a leftover jitter offset, the scene without an override.
 */
export function recoverRenderer(R, { scene = null, camera = null, toneMapping, outputColorSpace } = {}) {
  if (!R) return;
  try {
    if (R._precompilationState && typeof R._finishPreCompile === 'function') R._finishPreCompile();
    if (typeof R._callDepth === 'number') R._callDepth = -1;
    if (R._renderObjectDirect) R._handleObjectFunction = R._renderObjectDirect;
    if ('_compilationPromises' in R) R._compilationPromises = null;
    R.setRenderObjectFunction?.(null);
    R.setRenderTarget?.(null);
    R.setMRT?.(null);
    if (toneMapping !== undefined) R.toneMapping = toneMapping;
    if (outputColorSpace !== undefined) R.outputColorSpace = outputColorSpace;
    if (scene) scene.overrideMaterial = null;
    camera?.clearViewOffset?.();
  } catch (err) {
    console.warn('[render-guard] recover', err);
  }
}
