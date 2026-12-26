// Model optimization: a smaller copy of each cached library model, made once (glTF-Transform,
// meshoptimizer, wasm-vips; all JavaScript / WebAssembly, nothing native).
//
//   optimizeModel(input, output, { maxTexture }) -> stats
//
// What it does to a copy (the original stays as it is, served with ?orig=1):
//   - textures: larger than maxTexture (1024, or 2048 for hero models: buildings, vehicles,
//     big things, museum scans) are resized; all are re-encoded as WebP (EXT_texture_webp, which
//     three's GLTFLoader reads in both renderers) unless that would not make them smaller;
//     normal maps at a higher quality, alpha kept where it is used;
//   - geometry: vertex cache / fetch order (meshopt reorder), quantized attributes
//     (KHR_mesh_quantization) and EXT_meshopt_compression, decoded in the browser by three's
//     MeshoptDecoder. Positions of skinned meshes stay float: quantizing them moves the
//     dequantization into the inverse bind matrices, which the retargeting code reads as the
//     rest pose (anim-core.js). Animation keyframes that interpolation reproduces are dropped
//     (resample) and the rest is compressed with meshopt's animation filters;
//   - duplicate and unused data (dedup, prune; named things, empty nodes and extras are kept, so
//     "#<node>" picks, wheels found by name and pack "hide" rules still work).
// Nothing is merged, flattened or instanced: the client relies on the node tree and node names.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

// The heavy libraries load only where models are optimized (tools/optimize-assets.mjs), not in
// the game server, which only reads optimizedIn() / optimizeInfo().
let libs = null;
const lib = () =>
  (libs ??= Promise.all([import('@gltf-transform/core'), import('@gltf-transform/extensions'), import('@gltf-transform/functions'), import('meshoptimizer')]).then(
    ([core, ext, fn, mo]) => ({ ...core, ...ext, ...fn, MeshoptEncoder: mo.MeshoptEncoder, MeshoptDecoder: mo.MeshoptDecoder }),
  ));

/** Bumped when the output changes; the client asks for model files with this version. */
export const OPT_VERSION = 1;
export const OPT_FILE = 'optimized.glb';
export const OPT_INFO = 'optimized.json';

let vipsPromise = null;
function vipsLib() {
  vipsPromise ??= import('wasm-vips').then(async ({ default: Vips }) => {
    const vips = await Vips();
    vips.concurrency(1); // one thread: this runs next to a game server, on someone's own computer
    return vips;
  });
  return vipsPromise;
}

let ioPromise = null;
function io() {
  ioPromise ??= lib().then(async (L) => {
    await Promise.all([L.MeshoptEncoder.ready, L.MeshoptDecoder.ready]);
    return new L.NodeIO().registerExtensions(L.ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': L.MeshoptEncoder, 'meshopt.decoder': L.MeshoptDecoder });
  });
  return ioPromise;
}

const NORMAL_SLOT = /normal/i;
const COLOR_SLOT = /basecolor|diffuse|emissive|sheencolor|specularcolor/i;

/** Decoded image -> 8-bit sRGB-or-gray with or without alpha, as webpsave wants it. */
function eightBit(vips, img) {
  if (img.interpretation === 'cmyk') img = img.colourspace('srgb');
  if (img.format === 'ushort') img = img.linear(1 / 257, 0).cast('uchar');
  else if (img.format !== 'uchar') img = img.cast('uchar');
  return img;
}

/** Re-encodes one texture: smaller and WebP. Returns { before, after, w, h } or null (left as it was). */
function recodeTexture(vips, texture, maxTexture, listTextureSlots) {
  const data = texture.getImage();
  const mime = texture.getMimeType();
  if (!data || !['image/png', 'image/jpeg', 'image/webp'].includes(mime)) return null;
  const slots = listTextureSlots(texture);
  const normal = slots.some((s) => NORMAL_SLOT.test(s));
  const color = slots.some((s) => COLOR_SLOT.test(s));
  let img = vips.Image.newFromBuffer(data);
  const keep = new Set([img]);
  try {
    const w0 = img.width, h0 = img.height;
    const k = Math.min(1, maxTexture / Math.max(w0, h0));
    img = eightBit(vips, img);
    keep.add(img);
    // An alpha channel that is opaque everywhere is dropped (smaller, and nothing reads it).
    if (img.hasAlpha()) {
      const alpha = img.extractBand(img.bands - 1);
      keep.add(alpha);
      if (alpha.min() >= 255) {
        img = img.extractBand(0, { n: img.bands - 1 });
        keep.add(img);
      }
    }
    if (k < 1) {
      img = img.resize(k, { kernel: 'lanczos3' });
      keep.add(img);
    }
    // Normal maps carry directions in their color channels: a higher quality, and sharp RGB->YUV.
    const q = normal ? 92 : color ? 84 : 88;
    const webp = Buffer.from(img.webpsaveBuffer({ Q: q, effort: 4, smart_subsample: true, alpha_q: 100 }));
    if (k === 1 && webp.length > data.length * 0.9) return null; // not resized and WebP saves little: keep it
    texture.setImage(webp).setMimeType('image/webp');
    const uri = texture.getURI();
    if (uri) texture.setURI(uri.replace(/\.(png|jpe?g|webp)$/i, '') + '.webp');
    return { before: data.length, after: webp.length, w: img.width, h: img.height, from: [w0, h0] };
  } finally {
    for (const i of keep) i.delete();
  }
}

/** Accessor bytes and image bytes of a document (for the report). */
function sizes(doc) {
  let geometry = 0, images = 0;
  for (const a of doc.getRoot().listAccessors()) geometry += a.getByteLength();
  for (const t of doc.getRoot().listTextures()) images += t.getImage()?.byteLength ?? 0;
  return { geometry, images };
}

/**
 * Writes an optimized GLB of `input` (.glb, or .gltf with its files) to `output`.
 * Throws when the model cannot be read or uses something this pipeline does not handle.
 */
export async function optimizeModel(input, output, { maxTexture = 1024 } = {}) {
  const started = Date.now();
  const nio = await io();
  const { dedup, prune, quantize, reorder, resample, listTextureSlots, EXTMeshoptCompression, EXTTextureWebP, MeshoptEncoder } = await lib();
  const warnings = [];
  const logger = { debug() {}, info() {}, warn: (m) => warnings.push(String(m)), error: (m) => warnings.push(String(m)) };
  nio.setLogger?.(logger);
  const doc = await nio.read(input);
  doc.setLogger(logger);
  const used = doc.getRoot().listExtensionsUsed().map((e) => e.extensionName);
  if (used.includes('KHR_draco_mesh_compression')) throw new Error('Draco-compressed (left as it is)');
  if (used.includes('EXT_meshopt_compression')) throw new Error('already meshopt-compressed');
  if (used.includes('KHR_mesh_primitive_restart')) throw new Error('primitive restart (not supported by meshopt)');
  const before = sizes(doc);
  const inBytes = await fileBytes(input);

  // 1. Duplicates and unused data. Names, empty nodes (anchors, wheel pivots) and extras stay.
  await doc.transform(
    dedup({ keepUniqueNames: true }),
    prune({ keepLeaves: true, keepAttributes: true, keepIndices: true, keepSolidTextures: true, keepExtras: true }),
  );

  // 2. Animation: drop keyframes that linear / slerp interpolation reproduces.
  if (doc.getRoot().listAnimations().length) await doc.transform(resample({ ready: Promise.resolve(), tolerance: 1e-4 }));

  // 3. Textures.
  const vips = await vipsLib();
  const tex = { count: 0, recoded: 0, before: 0, after: 0, largest: 0 };
  for (const texture of doc.getRoot().listTextures()) {
    tex.count++;
    const r = recodeTexture(vips, texture, maxTexture, listTextureSlots);
    if (!r) continue;
    tex.recoded++;
    tex.before += r.before;
    tex.after += r.after;
    tex.largest = Math.max(tex.largest, r.w, r.h);
  }
  if (doc.getRoot().listTextures().some((t) => t.getMimeType() === 'image/webp')) doc.createExtension(EXTTextureWebP).setRequired(true);

  // 4. Geometry: reorder, quantize, meshopt (as gltf-transform's meshopt() at level "high", but
  //    positions of skinned models stay float; see the top of this file).
  const skinned = doc.getRoot().listSkins().length > 0;
  await doc.transform(
    reorder({ encoder: MeshoptEncoder, target: 'size' }),
    quantize({
      pattern: skinned ? /^(TEXCOORD|JOINTS|WEIGHTS|COLOR)(_\d+)?$/ : /^(POSITION|TEXCOORD|JOINTS|WEIGHTS|COLOR)(_\d+)?$/,
      patternTargets: skinned ? /^(TEXCOORD|JOINTS|WEIGHTS|COLOR|NORMAL|TANGENT)(_\d+)?$/ : /^(POSITION|TEXCOORD|JOINTS|WEIGHTS|COLOR|NORMAL|TANGENT)(_\d+)?$/,
      quantizePosition: 16,
      quantizeTexcoord: 14,
      quantizeNormal: 8,
      quantizeColor: 8,
      quantizeWeight: 8,
      quantizationVolume: 'mesh',
      cleanup: false,
    }),
    prune({ keepLeaves: true, keepAttributes: true, keepIndices: true, keepSolidTextures: true, keepExtras: true }),
  );
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });

  const glb = await nio.writeBinary(doc);
  // A copy that does not load back is never served.
  const check = await nio.readBinary(glb);
  const n = (d, t) => d.getRoot()[t]().length;
  for (const t of ['listMeshes', 'listAnimations', 'listSkins']) {
    if (n(check, t) > n(doc, t)) throw new Error(`check failed (${t})`);
  }
  await fsp.mkdir(path.dirname(output), { recursive: true });
  const tmp = `${output}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, glb);
  await fsp.rename(tmp, output);
  const after = sizes(doc);
  return {
    v: OPT_VERSION,
    ok: true,
    bytesIn: inBytes,
    bytesOut: glb.length,
    maxTexture,
    textures: tex,
    geometryIn: before.geometry,
    imagesIn: before.images,
    imagesOut: after.images,
    skinned,
    ms: Date.now() - started,
    warnings: warnings.slice(0, 5),
  };
}

/**
 * Writes a copy of a GLB with only its textures re-encoded (smaller, WebP; see recodeTexture):
 * vertices, their order and everything else stay as they are. For the characters' wardrobe items,
 * whose vertices are fitted by index (character.js). Throws when nothing would get smaller.
 */
export async function recodeTextures(input, output, { maxTexture = 1024 } = {}) {
  const nio = await io();
  const { listTextureSlots, EXTTextureWebP } = await lib();
  const doc = await nio.read(input);
  const vips = await vipsLib();
  let recoded = 0;
  for (const texture of doc.getRoot().listTextures()) if (recodeTexture(vips, texture, maxTexture, listTextureSlots)) recoded++;
  if (!recoded) throw new Error('no texture to make smaller');
  doc.createExtension(EXTTextureWebP).setRequired(true);
  const glb = await nio.writeBinary(doc);
  const bytesIn = (await fsp.stat(input)).size;
  if (glb.length > bytesIn * 0.95) throw new Error('not smaller');
  await fsp.mkdir(path.dirname(output), { recursive: true });
  const tmp = `${output}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, glb);
  await fsp.rename(tmp, output);
  return { bytesIn, bytesOut: glb.length, recoded };
}

/**
 * A WebP copy of a surface texture (Poly Haven / ambientCG maps, JPEG): same size, quality by map
 * (normal maps higher). Throws when WebP would not be clearly smaller.
 */
export async function recodeImageFile(input, output) {
  const vips = await vipsLib();
  const data = await fsp.readFile(input);
  const name = path.basename(input).toLowerCase();
  const normal = /nor|normal/.test(name);
  const color = /diff|color|albedo/.test(name);
  let img = vips.Image.newFromBuffer(data);
  const keep = new Set([img]);
  try {
    img = eightBit(vips, img);
    keep.add(img);
    const webp = Buffer.from(img.webpsaveBuffer({ Q: normal ? 92 : color ? 85 : 88, effort: 4, smart_subsample: true }));
    if (webp.length > data.length * 0.9) throw new Error('not smaller');
    await fsp.mkdir(path.dirname(output), { recursive: true });
    const tmp = `${output}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, webp);
    await fsp.rename(tmp, output);
    return { bytesIn: data.length, bytesOut: webp.length };
  } finally {
    for (const i of keep) i.delete();
  }
}

/** Where the WebP copy of a surface texture lives (data/cache/opt/tex/<path under data/assets>.webp). */
export const TEX_OPT = path.resolve('data', 'cache', 'opt', 'tex');
export const texCopyPath = (assetsRoot, file) => path.join(TEX_OPT, path.relative(assetsRoot, file)) + '.webp';

/** The current WebP copy of a surface texture: { file } | { pending: true } | null (settled: none). */
export function texCopy(assetsRoot, file) {
  const out = texCopyPath(assetsRoot, file);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(out + '.json', 'utf8'));
  } catch {}
  if (!info || info.v !== OPT_VERSION || info.src !== stampOf(st)) return { pending: true };
  return info.ok && fs.existsSync(out) ? { file: out } : null;
}

/** Where the texture-recoded copy of a character file lives (data/cache/opt/characters/...). */
export const CHAR_OPT = path.resolve('data', 'cache', 'opt', 'characters');
export const charCopyPath = (charsRoot, file) => path.join(CHAR_OPT, path.relative(charsRoot, file));
/** Size and modification time of a file, as recorded beside its copy. */
export const stampOf = (st) => `${st.size}-${Math.floor(st.mtimeMs)}`;

/**
 * The current copy of a character file, or null. { file } when it can be served; { pending: true }
 * when there is none yet for this version of the original (to be made); null when it is settled
 * that there is none (nothing to gain, or it failed).
 */
export function charCopy(charsRoot, file) {
  const out = charCopyPath(charsRoot, file);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(out + '.json', 'utf8'));
  } catch {}
  if (!info || info.v !== OPT_VERSION || info.src !== stampOf(st)) return { pending: true };
  return info.ok && fs.existsSync(out) ? { file: out } : null;
}

/** Bytes of a model with its files (a .gltf's buffers and images). */
async function fileBytes(file) {
  const st = await fsp.stat(file);
  if (!file.endsWith('.gltf')) return st.size;
  let total = st.size;
  try {
    const json = JSON.parse(await fsp.readFile(file, 'utf8'));
    for (const r of [...(json.buffers ?? []), ...(json.images ?? [])]) {
      if (r.uri && !r.uri.startsWith('data:')) total += (await fsp.stat(path.join(path.dirname(file), decodeURIComponent(r.uri))).catch(() => ({ size: 0 }))).size;
    }
  } catch {}
  return total;
}

// ---- which texture size a model gets -------------------------------------------------------------

const HERO_KIND = /house|cabin|castle|tower|church|temple|building|ruin|bridge|ship|boat|yacht|plane|airplane|jet|helicopter|train|tram|bus|truck|tractor|car|van|jeep|statue|monument|dragon|cliff|mountain|arch|gate|windmill|lighthouse|barn|shop|store|station/i;
let heroIndex = null; // asset -> { category, kind, height }
function catalogInfo(asset) {
  if (!heroIndex) {
    heroIndex = new Map();
    const dir = path.resolve('server', 'catalog');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const list = Array.isArray(j) ? j : j.items ?? j.models ?? Object.values(j);
        for (const e of list) if (e && typeof e.asset === 'string') heroIndex.set(e.asset, { category: e.category, kind: e.kind, height: e.height });
      } catch {}
    }
    try {
      const p = JSON.parse(fs.readFileSync(path.resolve('data', 'profiles.json'), 'utf8'));
      for (const [asset, prof] of Object.entries(p.profiles ?? p)) {
        const s = prof?.size;
        const size = s ? Math.max(s.h ?? 0, s.w ?? 0, s.d ?? 0) : null;
        heroIndex.set(asset, { ...(heroIndex.get(asset) ?? {}), size });
      }
    } catch {}
  }
  return heroIndex.get(asset) ?? null;
}

/**
 * Largest texture side for a model: 2048 for hero models (buildings, vehicles, big things,
 * Smithsonian scans), else 1024.
 */
export function textureCapFor(asset) {
  if (/^si:/.test(asset)) return 2048;
  const c = catalogInfo(asset.replace(/#.*$/, ''));
  if (!c) return 1024;
  if (c.category === 'buildings' || c.category === 'vehicles') return 2048;
  if (c.kind && HERO_KIND.test(c.kind)) return 2048;
  // Big things, except plants and rocks (trees are drawn with 1024 textures in cities anyway).
  if (c.category !== 'nature' && Math.max(c.size ?? 0, c.height ?? 0) >= 6) return 2048;
  return 1024;
}

/** The optimized copy of a cached model folder, if it is current: its path, else null. */
const infoCache = new Map(); // dir -> { mtime, info }
export function optimizedIn(dir) {
  const infoFile = path.join(dir, OPT_INFO);
  let st;
  try {
    st = fs.statSync(infoFile);
  } catch {
    return null;
  }
  let hit = infoCache.get(dir);
  if (hit?.mtime !== st.mtimeMs) {
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    } catch {}
    hit = { mtime: st.mtimeMs, info };
    if (infoCache.size > 5000) infoCache.clear();
    infoCache.set(dir, hit);
  }
  return hit.info?.ok && hit.info.v === OPT_VERSION && fs.existsSync(path.join(dir, OPT_FILE)) ? path.join(dir, OPT_FILE) : null;
}

/** optimized.json of a folder (or null): { v, ok, reason? ... }. */
export function optimizeInfo(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, OPT_INFO), 'utf8'));
  } catch {
    return null;
  }
}
