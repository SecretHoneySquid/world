// Shares identical target blocks in already-built targets.bin / targets-young.bin (what build.mjs
// now does while writing them): entries with byte-identical indices and deltas point at one
// block, about half of targets.bin. The JSON keeps every target name; readers use offset/count
// as before. Safe to run again (a packed file stays as it is).
//
//   node tools/characters/pack-targets.mjs [data/characters/mh]

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const OUT = path.resolve(process.argv[2] ?? path.join('data', 'characters', 'mh'));
for (const base of ['targets', 'targets-young']) {
  const jf = path.join(OUT, `${base}.json`), bf = path.join(OUT, `${base}.bin`);
  if (!fs.existsSync(jf) || !fs.existsSync(bf)) continue;
  const json = JSON.parse(fs.readFileSync(jf, 'utf8'));
  const bin = fs.readFileSync(bf);
  const parts = [];
  const blocks = new Map(); // hash -> new offset
  const moved = new Map(); // old offset -> new offset
  let offset = 0;
  for (const t of Object.values(json.targets)) {
    const bytes = t.count * 10;
    const block = bin.subarray(t.offset, t.offset + bytes);
    if (block.length !== bytes) throw new Error(`${base}: a target lies outside the file`);
    const hash = createHash('sha1').update(block).digest('hex');
    let at = blocks.get(hash) ?? moved.get(t.offset);
    if (at === undefined) {
      at = offset;
      const pad = (4 - (bytes % 4)) % 4;
      parts.push(block, Buffer.alloc(pad));
      offset += bytes + pad;
      blocks.set(hash, at);
    }
    moved.set(t.offset, at);
    t.offset = at;
  }
  const out = Buffer.concat(parts);
  if (out.length === bin.length) {
    console.log(`${base}.bin: nothing shared (${(bin.length / 1e6).toFixed(2)} MB)`);
    continue;
  }
  fs.writeFileSync(bf + '.tmp', out);
  fs.writeFileSync(jf + '.tmp', JSON.stringify(json));
  fs.renameSync(bf + '.tmp', bf);
  fs.renameSync(jf + '.tmp', jf);
  console.log(`${base}.bin: ${(bin.length / 1e6).toFixed(2)} -> ${(out.length / 1e6).toFixed(2)} MB (${Object.keys(json.targets).length} targets, ${blocks.size} blocks)`);
}
