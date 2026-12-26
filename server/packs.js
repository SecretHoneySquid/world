// Local asset packs: free model packs the creator downloaded by hand (Quaternius, KayKit,
// Kenney...), unpacked to data/packs/<pack>/ with a pack.json beside them:
//
//   { "name": "KayKit Adventurers", "author": "Kay Lousberg", "license": "CC0",
//     "url": "https://kaylousberg.itch.io/kaykit-adventurers" }
//
// Asset ids: "pk:<pack>/<item>" where <item> is a model file inside the pack without its
// extension (.glb or .gltf, subfolders allowed), optionally "#<node>" to take one named node
// of a file that holds several models. "ph:<id>#<node>" works the same for Poly Haven sets.
// This file also holds the pattern of every library asset id (ASSET_PATTERN), whatever its source.
// `npm run import:packs` (tools/packs/import.mjs) converts, measures and lists the models in
// server/catalog/pack-<pack>.json. Only CC0 and CC-BY packs are served.

import fs from 'node:fs';
import path from 'node:path';

export const PACKS = path.resolve('data', 'packs');

const NODE = '[A-Za-z0-9_.-]{1,80}';
/** JSON-schema pattern (also a RegExp source) of every library asset id. */
// Remote libraries besides Poly Haven and Sketchfab (server/assets.js): "pp:<id>" Poly Pizza,
// "si:<uuid>" Smithsonian 3D (the 3d_package id of an Open Access object), "ov:<uid>" Objaverse
// (server/objaverse.js; the uid is the model's Sketchfab uid, so "ov:x" and "sf:x" are one model).
// "sc:<slug>" is a photoreal scan imported by hand (server/scans.js; Gaussian splats, not a glTF).
export const PP_ID = /^[A-Za-z0-9_-]{6,24}$/;
export const SI_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const ASSET_PATTERN = `^(?!.*(\\.\\.|//))(ph:[A-Za-z0-9_-]{1,64}(#${NODE})?|sf:[a-f0-9]{32}|ov:[a-f0-9]{32}|pp:[A-Za-z0-9_-]{6,24}|si:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}|pk:[a-z0-9_-]{1,40}/[A-Za-z0-9_][A-Za-z0-9_./-]{0,119}(#${NODE})?|sc:[a-z0-9][a-z0-9_-]{0,63})$`;
export const ASSET_RE = new RegExp(ASSET_PATTERN);
export const PACK_ID = /^[a-z0-9_-]{1,40}$/;
/** An item path inside a pack: safe characters, no "..", no empty or dot-leading segment. */
export const ITEM_RE = /^(?!.*(\.\.|\/\/))[A-Za-z0-9_][A-Za-z0-9_./-]{0,119}$/;
export const validItem = (item) => ITEM_RE.test(item) && !item.endsWith('/') && !item.split('/').some((s) => s.startsWith('.'));

/** The name a glTF node is selected by in "#<node>": its name with unsafe characters as "_". */
export const safeNode = (name) => String(name ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);

/**
 * "ph:chair#leg" -> { src: 'ph', id: 'chair', node: 'leg', base: 'ph:chair' };
 * "pk:kit/props/barrel" -> { src: 'pk', id: 'kit/props/barrel', pack: 'kit', item: 'props/barrel', node: null }.
 */
export function parseAsset(asset) {
  const s = String(asset);
  const hash = s.indexOf('#');
  const base = hash < 0 ? s : s.slice(0, hash);
  const out = { src: base.slice(0, 2), id: base.slice(3), node: hash < 0 ? null : s.slice(hash + 1), base };
  if (out.src === 'pk') {
    const slash = out.id.indexOf('/');
    out.pack = slash < 0 ? out.id : out.id.slice(0, slash);
    out.item = slash < 0 ? '' : out.id.slice(slash + 1);
  }
  return out;
}

/** "CC0" | "CC-BY-4.0"... for licences that allow use and redistribution with at most attribution, else null. */
export function allowedPackLicense(license) {
  const s = String(license ?? '').trim();
  if (!s || /\b(nc|nd|sa|non-?commercial|no-?deriv\w*|share-?alike)\b/i.test(s.replace(/[-_]/g, ' '))) return null;
  if (/^(cc[- ]?0|cc[- ]?zero|creative commons zero|public domain)/i.test(s)) return 'CC0';
  const by = s.match(/^(?:cc[- ]?by|creative commons attribution|cc attribution)[- ]?(\d\.\d)?/i);
  if (by) return `CC-BY-${by[1] ?? '4.0'}`;
  return null;
}

const LICENSE_URL = { CC0: 'https://creativecommons.org/publicdomain/zero/1.0/' };
const licenseUrl = (lic) => LICENSE_URL[lic] ?? `https://creativecommons.org/licenses/by/${lic.split('-').pop()}/`;

const metaCache = new Map(); // pack -> { mtime, meta }
/**
 * Credits of a pack from its pack.json: { pack, name, author, license, license_url, url, hide? },
 * or null when the pack is missing, has no pack.json or its licence is not CC0 / CC-BY.
 */
export function packMeta(pack) {
  if (!PACK_ID.test(String(pack))) return null;
  const file = path.join(PACKS, pack, 'pack.json');
  let mtime;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    metaCache.delete(pack);
    return null;
  }
  const hit = metaCache.get(pack);
  if (hit?.mtime === mtime) return hit.meta;
  let meta = null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const license = allowedPackLicense(j.license);
    const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
    if (license) {
      meta = {
        pack,
        name: text(j.name, 80) || pack,
        author: text(j.author, 80) || 'unknown',
        license,
        license_url: licenseUrl(license),
        url: /^https?:\/\//.test(j.url ?? '') ? text(j.url, 300) : null,
      };
      // "hide": { "<item regex>": "<node name regex>" }: nodes the client leaves out of those models.
      const hide = Object.entries(j.hide && typeof j.hide === 'object' ? j.hide : {}).filter(([k, v]) => typeof v === 'string' && k.length <= 200 && v.length <= 400).slice(0, 50);
      if (hide.length) meta.hide = hide;
    }
  } catch {}
  metaCache.set(pack, { mtime, meta });
  return meta;
}

/** The model file of "pk:<pack>/<item>" (.glb before .gltf), or null. Only inside a licensed pack. */
export function packModelFile(pack, item) {
  if (!packMeta(pack) || !validItem(String(item))) return null;
  const dir = path.join(PACKS, pack);
  const p = path.resolve(dir, item);
  if (!p.startsWith(dir + path.sep)) return null;
  for (const ext of ['.glb', '.gltf']) if (fs.existsSync(p + ext)) return p + ext;
  return null;
}

/** The glTF JSON of a .glb or .gltf file. */
export function readGltfJson(file) {
  const buf = fs.readFileSync(file);
  // .glb: 12-byte header, then a JSON chunk (length, type, data).
  if (buf.length > 20 && buf.readUInt32LE(0) === 0x46546c67) return JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString());
  return JSON.parse(buf.toString());
}
