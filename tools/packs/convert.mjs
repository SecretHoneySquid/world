// FBX / OBJ -> GLB for packs that ship no glTF, in plain Node: three.js' own FBXLoader, OBJLoader
// and GLTFExporter (three is already a dependency, so nothing to install and no binary to trust),
// with the few browser objects they touch stubbed out. Images are never decoded: texture files
// are copied byte for byte into the GLB, and the UVs are flipped to glTF's top-left origin.
//
// Carried over: meshes, node names and transforms, skeletons, animations, vertex colors, base
// color + texture, normal and emissive maps, opacity. Not carried over: lights, cameras, and
// textures in formats a browser cannot show (.tga, .psd, .dds...).

import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

// ---- browser stand-ins ----------------------------------------------------------------------

const blobs = new Map(); // object URL -> Blob (textures embedded in an FBX)
function shim() {
  if (globalThis.__packShim) return;
  globalThis.__packShim = true;
  globalThis.self ??= globalThis;
  globalThis.window ??= globalThis;
  class FakeImage {
    #listeners = { load: [], error: [] };
    #src = '';
    width = 1;
    height = 1;
    addEventListener(type, fn) {
      this.#listeners[type]?.push(fn);
    }
    removeEventListener(type, fn) {
      const l = this.#listeners[type];
      if (l?.includes(fn)) l.splice(l.indexOf(fn), 1);
    }
    get src() {
      return this.#src;
    }
    set src(v) {
      this.#src = String(v);
      queueMicrotask(() => [...this.#listeners.load].forEach((fn) => fn.call(this, { type: 'load' })));
    }
  }
  globalThis.document ??= {
    createElementNS: (_ns, name) => {
      if (name === 'img') return new FakeImage();
      throw new Error(`no <${name}> in Node`);
    },
    createElement: (name) => {
      throw new Error(`no <${name}> in Node`);
    },
  };
  globalThis.FileReader ??= class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((b) => {
        this.result = b;
        this.onloadend?.();
      });
    }
    readAsDataURL(blob) {
      blob.arrayBuffer().then((b) => {
        this.result = `data:${blob.type};base64,${Buffer.from(b).toString('base64')}`;
        this.onloadend?.();
      });
    }
  };
  const make = URL.createObjectURL?.bind(URL);
  let n = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:pack-${++n}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  void make;
}

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/** Bytes and type of the image a loader was pointed at, or null (missing, or not a web format). */
async function imageBytes(src, dir, findFile) {
  if (!src) return null;
  if (src.startsWith('blob:')) {
    const blob = blobs.get(src);
    if (!blob || !Object.values(IMAGE_MIME).includes(blob.type)) return null;
    return { bytes: Buffer.from(await blob.arrayBuffer()), mime: blob.type };
  }
  if (src.startsWith('data:')) {
    const mime = src.slice(5, src.indexOf(';'));
    return Object.values(IMAGE_MIME).includes(mime) ? { bytes: Buffer.from(src.slice(src.indexOf(',') + 1), 'base64'), mime } : null;
  }
  let rel = src;
  try {
    rel = decodeURIComponent(src);
  } catch {}
  rel = rel.replace(/\\/g, '/');
  const mime = IMAGE_MIME[path.extname(rel).toLowerCase()];
  if (!mime) return null;
  // As written (relative to the model), else any file of that name in the pack: FBX files
  // often carry the absolute path the artist's machine had.
  const tries = [path.isAbsolute(rel) ? null : path.resolve(dir, rel), path.resolve(dir, path.basename(rel)), findFile?.(path.basename(rel))];
  for (const p of tries) if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return { bytes: fs.readFileSync(p), mime };
  return null;
}

// ---- conversion -------------------------------------------------------------------------------

/**
 * Converts one .fbx or .obj (with its .mtl) to a self-contained .glb at `out`.
 * findFile(basename) may return the path of a texture kept elsewhere in the pack.
 * Returns { meshes, animations, textures, warnings: [] }.
 */
export async function convertToGlb(src, out, { findFile = null } = {}) {
  shim();
  const [{ FBXLoader }, { OBJLoader }, { MTLLoader }, { GLTFExporter }] = await Promise.all([
    import('three/addons/loaders/FBXLoader.js'),
    import('three/addons/loaders/OBJLoader.js'),
    import('three/addons/loaders/MTLLoader.js'),
    import('three/addons/exporters/GLTFExporter.js'),
  ]);
  const warnings = [];
  const dir = path.dirname(src);
  const ext = path.extname(src).toLowerCase();
  const data = fs.readFileSync(src);
  const quiet = console.warn;
  console.warn = (...a) => warnings.push(a.join(' ').slice(0, 160));
  let root;
  try {
    if (ext === '.fbx') {
      root = new FBXLoader().parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), '');
    } else if (ext === '.obj') {
      const text = data.toString('utf8');
      const loader = new OBJLoader();
      const lib = text.match(/^mtllib\s+(.+)$/m)?.[1]?.trim();
      const mtl = lib ? [path.resolve(dir, lib), findFile?.(path.basename(lib))].find((p) => p && fs.existsSync(p)) : null;
      if (mtl) {
        const materials = new MTLLoader().parse(fs.readFileSync(mtl, 'utf8'), '');
        materials.preload();
        loader.setMaterials(materials);
      }
      root = loader.parse(text);
    } else throw new Error(`cannot convert ${ext} files`);
    await new Promise((r) => setTimeout(r, 0)); // lets the stand-in images "load"

    // Materials: glTF's metal-rough model, textures set aside to be embedded untouched.
    const images = []; // { bytes, mime }
    const imageIndex = new Map(); // src -> index
    const converted = new Map();
    const flipped = new Set();
    let meshes = 0;
    const embed = async (tex) => {
      const key = tex?.image?.src;
      if (!key) return null;
      if (!imageIndex.has(key)) {
        const img = await imageBytes(key, dir, findFile);
        if (!img) {
          if (!key.startsWith('blob:')) warnings.push(`texture not found or not a web format: ${path.basename(key)}`);
          imageIndex.set(key, null);
        } else imageIndex.set(key, images.push(img) - 1);
      }
      const index = imageIndex.get(key);
      return index === null ? null : { index, repeat: [tex.wrapS === THREE.RepeatWrapping, tex.wrapT === THREE.RepeatWrapping] };
    };
    const convertMaterial = async (m) => {
      if (converted.has(m)) return converted.get(m);
      const std = new THREE.MeshStandardMaterial({
        name: m.name,
        color: m.color?.clone() ?? new THREE.Color(1, 1, 1),
        emissive: m.emissive?.clone() ?? new THREE.Color(0, 0, 0),
        emissiveIntensity: m.emissiveIntensity ?? 1,
        roughness: m.roughness ?? (m.shininess !== undefined ? Math.min(1, Math.max(0.25, 1 - Math.sqrt(m.shininess / 100) * 0.7)) : 0.8),
        metalness: m.metalness ?? 0,
        transparent: !!m.transparent && (m.opacity < 1 || !!m.map),
        opacity: m.opacity ?? 1,
        alphaTest: m.alphaTest ?? 0,
        side: m.side ?? THREE.FrontSide,
        vertexColors: !!m.vertexColors,
      });
      const tex = {};
      for (const [slot, as] of [['map', 'baseColorTexture'], ['normalMap', 'normalTexture'], ['emissiveMap', 'emissiveTexture']]) {
        const t = await embed(m[slot]);
        if (t) tex[as] = t;
      }
      // A texture multiplies the base color: FBX exporters often leave that color grey or black.
      if (tex.baseColorTexture) std.color.setRGB(1, 1, 1);
      if (tex.emissiveTexture && std.emissive.getHex() === 0) std.emissive.setRGB(1, 1, 1);
      if (Object.keys(tex).length) std.userData.packTextures = tex;
      converted.set(m, std);
      return std;
    };
    const todo = [];
    root.traverse((o) => {
      if (o.isLight || o.isCamera) return todo.push(() => o.removeFromParent());
      if (!o.isMesh && !o.isSkinnedMesh) return;
      meshes++;
      const g = o.geometry;
      if (g && !flipped.has(g)) {
        flipped.add(g);
        for (const name of ['uv', 'uv1', 'uv2']) {
          const uv = g.attributes[name];
          if (uv) for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
        }
      }
      todo.push(async () => {
        o.material = Array.isArray(o.material) ? await Promise.all(o.material.map(convertMaterial)) : await convertMaterial(o.material);
      });
    });
    for (const fn of todo) await fn();
    if (!meshes) throw new Error('no meshes in the file');

    const animations = (root.animations ?? []).filter((c) => c.tracks.length);
    const glb = Buffer.from(await new GLTFExporter().parseAsync(root, { binary: true, animations, onlyVisible: false }));
    const done = embedImages(glb, images);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, done);
    return { meshes, animations: animations.length, textures: images.length, warnings: [...new Set(warnings)] };
  } finally {
    console.warn = quiet;
  }
}

/** Adds the set-aside textures to an exported GLB: image bytes into the binary chunk, materials wired up. */
function embedImages(glb, images) {
  const jsonLen = glb.readUInt32LE(12);
  const json = JSON.parse(glb.subarray(20, 20 + jsonLen).toString());
  const binAt = 20 + jsonLen;
  let bin = glb.length > binAt + 8 ? glb.subarray(binAt + 8, binAt + 8 + glb.readUInt32LE(binAt)) : Buffer.alloc(0);
  let touched = false;
  const textureOf = new Map(); // "image|repeatS|repeatT" -> texture index
  const imageOf = new Map(); // image -> glTF image index
  for (const m of json.materials ?? []) {
    const set = m.extras?.packTextures;
    if (!set) continue;
    touched = true;
    for (const [slot, { index, repeat }] of Object.entries(set)) {
      if (!imageOf.has(index)) {
        const { bytes, mime } = images[index];
        const pad = (4 - (bin.length % 4)) % 4;
        const at = bin.length + pad;
        bin = Buffer.concat([bin, Buffer.alloc(pad), bytes]);
        json.bufferViews ??= [];
        json.images ??= [];
        json.bufferViews.push({ buffer: 0, byteOffset: at, byteLength: bytes.length });
        imageOf.set(index, json.images.push({ bufferView: json.bufferViews.length - 1, mimeType: mime }) - 1);
      }
      const key = `${index}|${repeat}`;
      if (!textureOf.has(key)) {
        json.samplers ??= [];
        json.textures ??= [];
        json.samplers.push({ magFilter: 9729, minFilter: 9987, wrapS: repeat[0] ? 10497 : 33071, wrapT: repeat[1] ? 10497 : 33071 });
        textureOf.set(key, json.textures.push({ sampler: json.samplers.length - 1, source: imageOf.get(index) }) - 1);
      }
      const ref = { index: textureOf.get(key) };
      if (slot === 'baseColorTexture') (m.pbrMetallicRoughness ??= {}).baseColorTexture = ref;
      else m[slot] = ref;
    }
    delete m.extras.packTextures;
    if (!Object.keys(m.extras).length) delete m.extras;
  }
  if (!touched) return glb;
  const pad = (4 - (bin.length % 4)) % 4;
  if (pad) bin = Buffer.concat([bin, Buffer.alloc(pad)]);
  json.buffers ??= [{}];
  json.buffers[0].byteLength = bin.length;
  let text = Buffer.from(JSON.stringify(json));
  if (text.length % 4) text = Buffer.concat([text, Buffer.alloc(4 - (text.length % 4), 0x20)]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + text.length + 8 + bin.length, 8);
  const chunk = (len, type) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  return Buffer.concat([head, chunk(text.length, 0x4e4f534a), text, chunk(bin.length, 0x004e4942), bin]);
}
