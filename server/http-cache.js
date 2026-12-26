// HTTP caching and compression for files and small generated bodies.
//
//   sendFile(req, res, file, { type, cache })   a file from disk
//   sendBody(req, res, body, { type, cache })   a generated body (index.html, meta.json)
//
// Every response carries an ETag (size + modification time, or a content hash) and Last-Modified,
// and a request whose If-None-Match / If-Modified-Since still matches gets a 304 with no body.
//
// Compression: text, JSON, JavaScript, glTF and binary data (.bin, .anim, .glb...) is sent gzip- or
// brotli-encoded when the browser accepts it (browsers offer brotli on https only, so on plain http
// it is gzip). Encoded copies are made once and kept in data/cache/http/<key>.<gz|br>, named after
// the file and its ETag, so a changed file gets new ones and no request ever compresses twice.
// Small files are gzipped on their first request; bigger ones are sent as they are the first time
// and compressed in the background, one at a time. A copy that would save little is not kept (a
// ".none" marker remembers that: JPEG / PNG / WebP inside a model do not shrink).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const CACHE = path.resolve('data', 'cache', 'http');
const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

/** Cache-Control for URLs whose content never changes (versioned or content-addressed). */
export const IMMUTABLE = 'public, max-age=31536000, immutable';
/** Cache-Control for URLs whose content may change: kept, but asked about (304) every time. */
export const REVALIDATE = 'no-cache';

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|octet-stream|wasm|xml)|model\/gltf|image\/svg)/;
const MIN_SIZE = 600; // bytes: smaller bodies are not worth an encoded copy
const SYNC_GZIP_MAX = 1.5e6; // up to this size a missing gzip copy is made during the request
const KEEP_RATIO = 0.92; // an encoded copy is kept when it is at most this fraction of the original
const BR_RATIO = 0.85; // ... and a brotli copy when it is at most this fraction of the gzip one

const sha = (s) => createHash('sha1').update(s).digest('hex');

/** "W/\"…\"" / "\"…\"" -> the opaque part, for comparing. */
const bare = (t) => t.trim().replace(/^W\//, '');

/** True when the browser's copy (If-None-Match, else If-Modified-Since) is still current. */
function notModified(req, etag, mtimeMs) {
  const inm = req?.headers?.['if-none-match'];
  if (inm) return inm.split(',').some((t) => bare(t) === etag);
  const ims = req?.headers?.['if-modified-since'];
  return !!ims && mtimeMs !== null && Date.parse(ims) >= Math.floor(mtimeMs / 1000) * 1000;
}

function accepted(req) {
  const a = String(req?.headers?.['accept-encoding'] ?? '');
  return { br: /\bbr\b/.test(a), gzip: /\bgzip\b/.test(a) };
}

// ---- encoded copies on disk -------------------------------------------------------------------

const known = new Map(); // key -> { gz: path | null, br: path | null, none: bool, nobr: bool } (what is on disk)
const queue = [];
const queued = new Set();
let working = false;

/** Key of one version of one file: changes when the file does. */
const keyOf = (file, stamp) => `${sha(file).slice(0, 24)}-${sha(stamp).slice(0, 10)}`;
/** Size and modification time: what a file version is known by (ETag and cache key). */
const stampOf = (st) => `${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}`;

function onDisk(key) {
  let k = known.get(key);
  if (!k) {
    const p = (ext) => path.join(CACHE, `${key}.${ext}`);
    k = { gz: fs.existsSync(p('gz')) ? p('gz') : null, br: fs.existsSync(p('br')) ? p('br') : null, none: fs.existsSync(p('none')), nobr: fs.existsSync(p('nobr')) };
    if (known.size > 20000) known.clear();
    known.set(key, k);
  }
  return k;
}

async function writeAtomic(file, data) {
  await fsp.mkdir(CACHE, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

/** Makes and stores the encoded copies of one file version (gzip, then brotli). */
async function encode(file, key, { brotliToo = true } = {}) {
  const data = await fsp.readFile(file);
  const k = onDisk(key);
  if (!k.gz && !k.none) {
    const gz = await gzip(data, { level: 9 });
    if (gz.length <= data.length * KEEP_RATIO) {
      await writeAtomic(path.join(CACHE, `${key}.gz`), gz);
      k.gz = path.join(CACHE, `${key}.gz`);
    } else {
      // Not worth it (already compressed data): remember, and do not try brotli either.
      await writeAtomic(path.join(CACHE, `${key}.none`), '');
      k.none = true;
      return;
    }
  }
  if (brotliToo && !k.br && !k.none && !k.nobr) {
    const quality = data.length <= 4e6 ? 11 : 9;
    const br = await brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
    // Kept only where it clearly beats gzip (text, the character targets): for most binary data
    // (models) it saves a few percent more, not worth a second copy on disk.
    const gzSize = k.gz ? fs.statSync(k.gz).size : data.length;
    if (br.length <= data.length * KEEP_RATIO && br.length <= gzSize * BR_RATIO) {
      await writeAtomic(path.join(CACHE, `${key}.br`), br);
      k.br = path.join(CACHE, `${key}.br`);
    } else {
      await writeAtomic(path.join(CACHE, `${key}.nobr`), '');
      k.nobr = true;
    }
  }
  forgetOlder(file, key);
}

/** Removes encoded copies of earlier versions of the same file. */
function forgetOlder(file, key) {
  const prefix = `${sha(file).slice(0, 24)}-`;
  fsp.readdir(CACHE).then((names) => {
    for (const n of names) {
      if (n.startsWith(prefix) && !n.startsWith(key) && !n.endsWith('.tmp')) {
        known.delete(n.replace(/\.(gz|br|none|nobr)$/, ''));
        fsp.unlink(path.join(CACHE, n)).catch(() => {});
      }
    }
  }).catch(() => {});
}

/**
 * Background compression of a file's current version, one file at a time (big files are not
 * compressed during a request). `stamp` defaults to the file's current one.
 */
export function precompress(file, stamp = null) {
  if (!stamp) {
    try {
      stamp = stampOf(fs.statSync(file));
    } catch {
      return;
    }
  }
  const key = keyOf(file, stamp);
  const k = onDisk(key);
  if (k.none || (k.gz && (k.br || k.nobr)) || queued.has(key)) return;
  queued.add(key);
  queue.push({ file, key });
  if (!working) drain();
}

async function drain() {
  working = true;
  while (queue.length) {
    const { file, key } = queue.shift();
    try {
      await encode(file, key);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[http-cache] compress failed', file, err.message);
    }
    queued.delete(key);
    await new Promise((r) => setTimeout(r, 20)); // let requests through between big files
  }
  working = false;
}

// ---- responses -------------------------------------------------------------------------------

function send304(res, headers) {
  res.writeHead(304, headers);
  res.end();
}

function stream(req, res, status, headers, file) {
  res.writeHead(status, headers);
  if (req?.method === 'HEAD') return res.end();
  const s = fs.createReadStream(file);
  s.on('error', () => res.destroy());
  s.pipe(res);
}

/**
 * Sends a file with validators, 304s and (where it helps) compression.
 * opts: type (Content-Type), cache (Cache-Control, default REVALIDATE), headers (extra),
 * compress (default: by type), etagTag (extra text in the ETag, e.g. which variant this is).
 * Answers 404 when the file is missing.
 */
export async function sendFile(req, res, file, { type = 'application/octet-stream', cache = REVALIDATE, headers = {}, compress = null, etagTag = '' } = {}) {
  let st;
  try {
    st = await fsp.stat(file);
    if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  const stamp = stampOf(st);
  const etag = `"${etagTag}${stamp}"`;
  const zip = (compress ?? COMPRESSIBLE.test(type)) && st.size >= MIN_SIZE;
  const base = { 'Cache-Control': cache, ETag: etag, 'Last-Modified': st.mtime.toUTCString(), ...(zip ? { Vary: 'Accept-Encoding' } : {}), ...headers };
  if (notModified(req, etag, st.mtimeMs)) return send304(res, base);
  const head = { ...base, 'Content-Type': type };
  if (zip) {
    const want = accepted(req);
    const key = keyOf(file, stamp);
    const k = onDisk(key);
    // An encoded copy that went missing (cache folder cleaned) is forgotten and the file sent as it is.
    const copy = (enc, p) => {
      try {
        stream(req, res, 200, { ...head, 'Content-Encoding': enc, 'Content-Length': fs.statSync(p).size }, p);
        return true;
      } catch {
        known.delete(key);
        return false;
      }
    };
    if (!k.none && (want.br || want.gzip)) {
      if (want.br && k.br && copy('br', k.br)) return;
      if (want.gzip && k.gz && fs.existsSync(k.gz)) {
        if (want.br) precompress(file, stamp); // brotli may still come
        if (copy('gzip', k.gz)) return;
      }
      if (want.gzip && st.size <= SYNC_GZIP_MAX) {
        // Small enough to gzip now (a few milliseconds); brotli follows in the background.
        try {
          await encode(file, key, { brotliToo: false });
          precompress(file, stamp);
          if (k.gz && copy('gzip', k.gz)) return;
        } catch {}
      } else precompress(file, stamp);
    }
  }
  stream(req, res, 200, { ...head, 'Content-Length': st.size }, file);
}

/** Makes the encoded copies of a file now (tools: e.g. right after a model was optimized). */
export async function prepareFile(file) {
  const st = await fsp.stat(file);
  await encode(file, keyOf(file, stampOf(st)));
}

const bodyCache = new Map(); // etag -> { gz }
/** Sends a generated body (string or Buffer) with a content-hash ETag, 304s and gzip. */
export function sendBody(req, res, body, { type = 'text/plain; charset=utf-8', cache = REVALIDATE, headers = {} } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const etag = `"h${sha(buf).slice(0, 20)}"`;
  const zip = COMPRESSIBLE.test(type) && buf.length >= MIN_SIZE;
  const base = { 'Cache-Control': cache, ETag: etag, ...(zip ? { Vary: 'Accept-Encoding' } : {}), ...headers };
  if (notModified(req, etag, null)) return send304(res, base);
  const head = { ...base, 'Content-Type': type };
  if (zip && accepted(req).gzip) {
    let c = bodyCache.get(etag);
    if (!c) {
      c = { gz: zlib.gzipSync(buf, { level: 9 }) };
      if (bodyCache.size > 500) bodyCache.clear();
      bodyCache.set(etag, c);
    }
    res.writeHead(200, { ...head, 'Content-Encoding': 'gzip', 'Content-Length': c.gz.length });
    return res.end(req?.method === 'HEAD' ? undefined : c.gz);
  }
  res.writeHead(200, { ...head, 'Content-Length': buf.length });
  res.end(req?.method === 'HEAD' ? undefined : buf);
}

/** Short content hash of a file (cached by size and modification time): for versioned URLs. */
const hashes = new Map();
export function fileHash(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = hashes.get(file);
  if (hit?.stamp === stamp) return hit.hash;
  const hash = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
  hashes.set(file, { stamp, hash });
  return hash;
}
