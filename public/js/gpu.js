// Which renderer this page uses: WebGPU (three's WebGPURenderer, which falls back to its own
// WebGL2 backend when the browser has no WebGPU) or the classic WebGLRenderer.
// Decided once, when this module is first imported, before any material is built:
// ?renderer=webgpu|webgl in the URL (remembered), else the saved choice, else WebGPU (the default).
//
// Material factories check GPU.on: true means build node materials (TSL), false means the
// classic materials with onBeforeCompile shader patches.
// Never import this from the shared pure modules (terrain-field, city-layout, zones, city-styles,
// behavior): the server imports those.

const param = new URLSearchParams(location.search).get('renderer');
if (param === 'webgpu' || param === 'webgl') localStorage.setItem('world.renderer', param);

export const GPU = {
  on: (param ?? localStorage.getItem('world.renderer') ?? 'webgpu') === 'webgpu',
};
