// Photoreal scans: places and objects captured as 3D Gaussian splats, imported by hand
// (npm run import:inbox, tools/library/scans.mjs) into data/assets/sc/<slug>/:
//
//   scan.ply | scan.spz   the file as downloaded (3DGS PLY or Niantic SPZ)
//   meta.json             credits (name, author, author_url, url, license, license_url) and what the
//                         game needs: file, format, splats, sh_degree, bounds (the upright frame, in the
//                         file's units, stray far splats left out), rotation (quaternion that stands the
//                         file's "up" on +Y), up, yaw, scale (meters per unit), size_m, tags, about
//   .complete             written last
//
// Asset id "sc:<slug>"; served as /assets/sc/<slug>/<file> (assets.js), drawn by public/js/splat.js.
// Only CC0, CC BY and CC BY-SA scans are accepted (credits are shown in the Credits panel).

import fs from 'node:fs';
import path from 'node:path';

export const SCANS = path.resolve('data', 'assets', 'sc');
export const SC_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Every player downloads a placed scan whole: larger files are refused (compression comes later). */
export const MAX_SCAN_MB = 250;
/** At most this many scans placed in one world (each draws all its splats, twice). */
export const MAX_SCANS = 6;

const LICENSES = {
  CC0: { label: 'CC0 1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  'CC-BY': { label: 'CC BY', url: 'https://creativecommons.org/licenses/by/' },
  'CC-BY-SA': { label: 'CC BY-SA', url: 'https://creativecommons.org/licenses/by-sa/' },
};

/**
 * { id: 'CC0' | 'CC-BY-<v>' | 'CC-BY-SA-<v>', label, url } for the licences scans may have (CC0, CC
 * BY, CC BY-SA, any version; a creativecommons.org URL works too), else null (NC, ND, unknown).
 */
export function scanLicense(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const t = s.toLowerCase().replace(/https?:\/\/(www\.)?creativecommons\.org\/(licenses|publicdomain)\//, '').replace(/[_/]+/g, ' ').replace(/-/g, ' ').trim();
  if (/\b(nc|nd|non ?commercial|no ?deriv\w*)\b/.test(t)) return null;
  if (/^(cc ?0|cc ?zero|zero|creative commons zero|public ?domain)\b/.test(t)) return { id: 'CC0', ...LICENSES.CC0 };
  const m = t.match(/^(?:cc ?)?(?:by|attribution|creative commons attribution)( ?sa| ?share ?alike)?\s*(\d\.\d)?/);
  if (!m) return null;
  const v = m[2] ?? '4.0';
  const kind = m[1] ? 'CC-BY-SA' : 'CC-BY';
  return { id: `${kind}-${v}`, label: `${LICENSES[kind].label} ${v}`, url: `${LICENSES[kind].url}${v}/` };
}

const metaMemo = new Map(); // slug -> { mtime, meta }
/** meta.json of an imported scan (complete ones only), or null. */
export function scanMeta(slug) {
  if (!SC_ID.test(String(slug ?? ''))) return null;
  const dir = path.join(SCANS, slug);
  try {
    if (!fs.existsSync(path.join(dir, '.complete'))) return null;
    const file = path.join(dir, 'meta.json');
    const mtime = fs.statSync(file).mtimeMs;
    const hit = metaMemo.get(slug);
    if (hit?.mtime === mtime) return hit.meta;
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!scanLicense(meta.license)) return null;
    metaMemo.set(slug, { mtime, meta });
    return meta;
  } catch {
    return null;
  }
}

/** Every imported scan: [{ slug, meta }]. */
export function listScans() {
  let names = [];
  try {
    names = fs.readdirSync(SCANS, { withFileTypes: true }).filter((e) => e.isDirectory() && SC_ID.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
  return names.map((slug) => ({ slug, meta: scanMeta(slug) })).filter((x) => x.meta);
}

/** A scan's size at its natural size, in meters: { w, d, h } (from its bounds and scale), or null. */
export function scanSize(meta) {
  const b = meta?.bounds;
  if (!b?.min || !b?.max) return null;
  const k = meta.scale > 0 ? meta.scale : 1;
  return { w: (b.max[0] - b.min[0]) * k, h: (b.max[1] - b.min[1]) * k, d: (b.max[2] - b.min[2]) * k };
}

/** What the assistant is told about every scan (find_assets "about", create_object's reply). */
// (Kept under 120 characters: find_assets shortens longer descriptions; tools.js says more.)
export const SCAN_NOTE = 'photoreal scan (splats): light baked in, players walk through it, never breaks, big download, not in classic WebGL';

/** Scans matching a search (every word of the query in its name, tags or description; all scans for an empty or "scan" query). */
export function searchScans(query, limit = 8) {
  const stem = (w) => w.replace(/(es|s)$/, '');
  const words = String(query ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !/^(scans?|photo\w*|splats?|gaussian|real\w*)$/.test(w)).map(stem);
  const out = [];
  for (const { slug, meta } of listScans()) {
    const text = [meta.name, meta.kind, meta.about, ...(meta.tags ?? [])].filter(Boolean).join(' ').toLowerCase();
    const hits = words.filter((w) => text.includes(w)).length;
    if (words.length && !hits) continue;
    const size = scanSize(meta);
    out.push({
      hits,
      r: {
        asset: `sc:${slug}`,
        name: meta.name,
        category: meta.kind === 'place' ? 'scanned place' : 'scanned object',
        height_m: size ? Math.round(size.h * 100) / 100 : null,
        download_mb: meta.bytes ? Math.round(meta.bytes / 1e5) / 10 : null,
        about: `${SCAN_NOTE}. ${meta.splats ? `${meta.splats} splats. ` : ''}${meta.about ?? ''}`.trim(),
        license: meta.license,
        source: 'scans',
      },
    });
  }
  out.sort((a, b) => b.hits - a.hits);
  return out.slice(0, limit).map((x) => x.r);
}
