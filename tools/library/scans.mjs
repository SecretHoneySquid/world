// Photoreal scans for the library (server/scans.js): .ply (3D Gaussian Splatting) and .spz files
// the creator downloaded by hand into data/inbox/, imported by `npm run import:inbox` into
// data/assets/sc/<slug>/ with their credits. Only CC0, CC BY and CC BY-SA are accepted.
//
// Credits come from a side file beside the scan (data/inbox/<file>.json or <name>.json) or from
// data/inbox/map.json ({ "<file>": { ... } }):
//   { "title": "Park Bench", "author": "someone", "author_url": "https://...", "url": "<the scan's page>",
//     "license": "CC BY 4.0",                       CC0 / CC BY / CC BY-SA, any version, or its URL
//     "up": "auto",                                 or "+y" "-y" "+z" "-z" "+x" "-x" or [x, y, z]: which way is
//                                                   up in the file (auto: worked out from the splats)
//     "yaw": 0,                                     degrees to turn it about up after that
//     "height_m": null,                             its real height, when the file's units are not meters
//     "kind": "object" | "place", "tags": ["bench", "park"], "about": "a short description",
//     "slug": "park-bench" }                        the asset id becomes "sc:<slug>" (default: from the title)
//
// Re-orienting or resizing an imported scan (bounds are worked out again from its file):
//   node tools/library/scans.mjs <slug> [--up=-y|auto] [--yaw=90] [--height=2.4]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseScan, sniff, suggestUp, uprightQuat, scanBounds } from '../../public/js/splat-format.js';
import { SCANS, SC_ID, MAX_SCAN_MB, scanLicense } from '../../server/scans.js';

export const SCAN_FILE = /\.(ply|spz)$/i;
export const CREDIT_TEMPLATE = { title: '', author: '', author_url: '', url: '', license: '', up: 'auto', yaw: 0, height_m: null, kind: 'object', tags: [] };
const UP = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const clean = (v, max = 200) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\/[^\s"<>]+$/.test(v.trim()) ? v.trim().slice(0, 300) : null);
export const slugify = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || null;

/** The credits for a scan file in the inbox (side file first, then map.json), or null. */
export function scanCredits(inbox, name, map) {
  const base = name.replace(SCAN_FILE, '');
  for (const side of [`${name}.json`, `${base}.json`]) {
    const p = path.join(inbox, side);
    if (fs.existsSync(p)) {
      try {
        return { credits: JSON.parse(fs.readFileSync(p, 'utf8')), side: p };
      } catch (err) {
        throw new Error(`${side} is not valid JSON (${err.message})`);
      }
    }
  }
  const m = map[name];
  return m && typeof m === 'object' && !Array.isArray(m) ? { credits: m, side: null } : null;
}

/** What is missing from a scan's credits (an empty list when they are complete and allowed). */
export function creditProblems(c) {
  const out = [];
  if (!clean(c?.title)) out.push('title');
  if (!clean(c?.author)) out.push('author');
  const lic = scanLicense(c?.license);
  if (!lic) out.push(c?.license ? `an allowed licence (CC0, CC BY or CC BY-SA; "${c.license}" is not)` : 'license');
  if (lic && lic.id !== 'CC0' && !httpUrl(c?.url)) out.push('url (the scan\'s page: attribution links to it)');
  return out;
}

const zstd = async () => {
  const { ZSTDDecoder } = await import('three/examples/jsm/libs/zstddec.module.js');
  const d = new ZSTDDecoder();
  await d.init();
  return d;
};

/** Reads a scan file and works out its orientation and bounds: { kind, data, detected, up, yaw, rotation, bounds }. */
async function measure(file, { up = 'auto', yaw = 0 } = {}) {
  const buf = fs.readFileSync(file);
  const kind = sniff(buf);
  if (!kind) throw new Error('not a Gaussian splat file (a binary .ply with scale_* / rot_* / f_dc_*, or a .spz)');
  const data = await parseScan(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), { stats: true, zstd });
  // 3DGS PLY files are usually upside down (the COLMAP frame); SPZ is usually y up.
  const detected = suggestUp(data, kind === 'ply' ? [0, -1, 0] : [0, 1, 0]);
  const chosen = up == null || up === 'auto' ? detected.up : Array.isArray(up) && up.length === 3 ? up.map(Number) : UP[String(up).toLowerCase()];
  if (!chosen || chosen.some((v) => !Number.isFinite(v)) || !chosen.some((v) => v)) throw new Error(`up "${up}" is not auto, one of +x -x +y -y +z -z, or [x, y, z]`);
  const rotation = uprightQuat(chosen, Number(yaw) || 0);
  const bounds = scanBounds(data, rotation);
  return { kind, data, detected, up: chosen, yaw: Number(yaw) || 0, rotation, bounds };
}

const r4 = (v) => Math.round(v * 1e4) / 1e4;
const sizeOf = (b, scale) => ({ w: r4((b.max[0] - b.min[0]) * scale), d: r4((b.max[2] - b.min[2]) * scale), h: r4((b.max[1] - b.min[1]) * scale) });

/**
 * Imports one scan file with its credits into data/assets/sc/<slug>/. Throws with a clear message.
 * Returns { asset, meta, detected }.
 */
export async function importScan(file, credits, { dry = false } = {}) {
  const size = fs.statSync(file).size;
  if (size > MAX_SCAN_MB * 1e6) throw new Error(`too large (${Math.round(size / 1e6)} MB; the limit is ${MAX_SCAN_MB} MB)`);
  const problems = creditProblems(credits);
  if (problems.length) throw new Error(`credits incomplete: needs ${problems.join(', ')}`);
  const lic = scanLicense(credits.license);
  const slug = clean(credits.slug, 64) || slugify(credits.title);
  if (!slug || !SC_ID.test(slug)) throw new Error(`"${credits.slug ?? credits.title}" does not make a usable slug (a-z, 0-9, - and _)`);
  const m = await measure(file, { up: credits.up, yaw: credits.yaw });
  const h = m.bounds.max[1] - m.bounds.min[1];
  const scale = Number(credits.height_m) > 0 && h > 0 ? Number(credits.height_m) / h : Number(credits.scale) > 0 ? Number(credits.scale) : 1;
  const ext = m.kind === 'ply' ? '.ply' : '.spz';
  const meta = {
    slug,
    name: clean(credits.title, 200),
    author: clean(credits.author, 120),
    ...(httpUrl(credits.author_url) ? { author_url: httpUrl(credits.author_url) } : {}),
    url: httpUrl(credits.url) ?? httpUrl(credits.author_url) ?? lic.url,
    license: lic.label,
    license_url: lic.url,
    source: 'scan',
    file: `scan${ext}`,
    format: m.kind,
    bytes: size,
    splats: m.data.count,
    sh_degree: m.data.degree,
    up: m.up.map(r4),
    yaw: m.yaw,
    rotation: m.rotation.map((v) => Math.round(v * 1e6) / 1e6),
    up_detected: { up: m.detected.up.map(r4), confidence: m.detected.confidence, why: m.detected.why },
    scale: Math.round(scale * 1e6) / 1e6,
    bounds: { min: m.bounds.min.map(r4), max: m.bounds.max.map(r4) },
    size_m: sizeOf(m.bounds, scale),
    kind: credits.kind === 'place' ? 'place' : 'object',
    tags: (Array.isArray(credits.tags) ? credits.tags : []).map((t) => clean(String(t), 40).toLowerCase()).filter(Boolean).slice(0, 12),
    ...(clean(credits.about, 300) ? { about: clean(credits.about, 300) } : {}),
    imported: new Date().toISOString().slice(0, 10),
  };
  if (dry) return { asset: `sc:${slug}`, meta, detected: m.detected };
  // Into a temporary folder first, so a failed import never leaves a half scan that looks complete.
  const dir = path.join(SCANS, slug), tmp = `${dir}.importing`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    fs.mkdirSync(tmp, { recursive: true });
    fs.copyFileSync(file, path.join(tmp, meta.file));
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify(meta, null, 1) + '\n');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  fs.writeFileSync(path.join(dir, '.complete'), '');
  return { asset: `sc:${slug}`, meta, detected: m.detected };
}

/** Re-orients or resizes an imported scan (its bounds are worked out again from its file). */
export async function reorient(slug, { up, yaw, height } = {}) {
  const dir = path.join(SCANS, slug);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const m = await measure(path.join(dir, meta.file), { up: up ?? meta.up, yaw: yaw ?? meta.yaw });
  const h = m.bounds.max[1] - m.bounds.min[1];
  const scale = height > 0 && h > 0 ? height / h : meta.scale > 0 ? meta.scale : 1;
  Object.assign(meta, {
    up: m.up.map(r4),
    yaw: m.yaw,
    rotation: m.rotation.map((v) => Math.round(v * 1e6) / 1e6),
    up_detected: { up: m.detected.up.map(r4), confidence: m.detected.confidence, why: m.detected.why },
    scale: Math.round(scale * 1e6) / 1e6,
    bounds: { min: m.bounds.min.map(r4), max: m.bounds.max.map(r4) },
    size_m: sizeOf(m.bounds, scale),
  });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1) + '\n');
  return meta;
}

// node tools/library/scans.mjs <slug> [--up=...] [--yaw=...] [--height=...]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [slug, ...args] = process.argv.slice(2);
  const opt = Object.fromEntries(args.map((a) => a.replace(/^--/, '').split('=')));
  if (!slug || !SC_ID.test(slug)) {
    console.log('usage: node tools/library/scans.mjs <slug> [--up=auto|+y|-y|+z|-z|+x|-x] [--yaw=<degrees>] [--height=<meters>]');
    process.exit(1);
  }
  const meta = await reorient(slug, { up: opt.up, yaw: opt.yaw != null ? Number(opt.yaw) : undefined, height: opt.height != null ? Number(opt.height) : undefined });
  console.log(`sc:${slug}: up ${JSON.stringify(meta.up)}, yaw ${meta.yaw}, ${meta.size_m.w} x ${meta.size_m.d} m, ${meta.size_m.h} m tall (detected up ${JSON.stringify(meta.up_detected.up)}, ${meta.up_detected.confidence} confidence)`);
}
