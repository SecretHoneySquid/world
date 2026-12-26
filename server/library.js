// Assets players chose to keep in focus mode, per kind ("bench", "car", "tree"...).
// Saved in data/library.json, so the lists grow over time.

import fs from 'node:fs/promises';
import path from 'node:path';
import { ASSET_RE } from './packs.js';

const FILE = path.resolve('data', 'library.json');
let cache = null;

async function load() {
  if (!cache) {
    try {
      cache = JSON.parse(await fs.readFile(FILE, 'utf8'));
    } catch {
      cache = {};
    }
  }
  return cache;
}

export async function libraryFor(kind) {
  return (await load())[kind] ?? [];
}

export async function keepAsset(kind, asset, name, thumb) {
  if (!ASSET_RE.test(asset) || !/^[a-z_ ]{1,40}$/.test(kind)) return;
  const lib = await load();
  const list = (lib[kind] ??= []);
  if (list.some((x) => x.asset === asset)) return;
  list.unshift({ asset, name: String(name ?? asset).slice(0, 80), thumb: typeof thumb === 'string' && (/^https:\/\//.test(thumb) || /^\/assets\/pk\/[A-Za-z0-9_.\/%-]{1,300}$/.test(thumb)) ? thumb : null });
  if (list.length > 60) list.length = 60;
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(lib, null, 1));
}
