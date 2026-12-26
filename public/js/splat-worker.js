// Photoreal scans off the main thread (splat.js): downloading and reading a scan file
// (splat-format.js), and on the WebGL2 backend, which has no compute shaders, sorting its splats
// back to front for each view (on WebGPU the sort runs on the GPU).
//
// Messages in:  { t: 'load', id, url, keep }   keep: hold the centers here for later sorts
//               { t: 'sort', id, key, m, near, far, out }   m: the scan's model-view matrix (16,
//                 column-major); near, far: the depth range its bounds cover; out: a Uint32Array to
//                 fill (handed back and forth, so no new buffer is made per sort), or null
//               { t: 'free', id }
// Messages out: { t: 'loaded', id, data } | { t: 'sorted', id, key, order } | { t: 'error', id, key?, error }

import { parseScan, transferables } from './splat-format.js';

const sets = new Map(); // id -> { center (vec4 per splat), count, bins }
const BINS = 65536; // finer than the GPU's 4096: the CPU pays nothing more for it
let zstd = null;
const zstdDecoder = () =>
  (zstd ??= import('/vendor/three/examples/jsm/libs/zstddec.module.js').then(async ({ ZSTDDecoder }) => {
    const d = new ZSTDDecoder();
    await d.init();
    return d;
  }));

async function load({ id, url, keep }) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  const data = await parseScan(await res.arrayBuffer(), { zstd: zstdDecoder });
  if (keep) sets.set(id, { center: data.center.slice(), count: data.count, bins: null });
  self.postMessage({ t: 'loaded', id, data }, transferables(data));
}

/** Counting sort of the splats by view depth, far first (as splat.js's GPU sort, with more bins). */
function sort({ id, key, m, near, far, out }) {
  const s = sets.get(id);
  if (!s) throw new Error('not loaded here');
  const n = s.count, c = s.center;
  const order = out instanceof Uint32Array && out.length === n ? out : new Uint32Array(n);
  const bins = (s.bins ??= new Uint16Array(n));
  const counts = new Uint32Array(BINS);
  const m2 = m[2], m6 = m[6], m10 = m[10], m14 = m[14];
  const scale = (BINS - 1) / Math.max(far - near, 1e-4);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const depth = -(m2 * c[o] + m6 * c[o + 1] + m10 * c[o + 2] + m14);
    let b = Math.floor((depth - near) * scale);
    b = b < 0 ? 0 : b > BINS - 1 ? BINS - 1 : b;
    const bin = BINS - 1 - b;
    bins[i] = bin;
    counts[bin]++;
  }
  let sum = 0;
  for (let i = 0; i < BINS; i++) {
    const k = counts[i];
    counts[i] = sum;
    sum += k;
  }
  for (let i = 0; i < n; i++) order[counts[bins[i]]++] = i;
  self.postMessage({ t: 'sorted', id, key, order }, [order.buffer]);
}

self.onmessage = async (e) => {
  const msg = e.data ?? {};
  try {
    if (msg.t === 'load') await load(msg);
    else if (msg.t === 'sort') sort(msg);
    else if (msg.t === 'free') sets.delete(msg.id);
  } catch (err) {
    self.postMessage({ t: 'error', id: msg.id, key: msg.key, error: String(err?.message ?? err) });
  }
};
