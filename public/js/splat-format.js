// Photoreal scans: reading Gaussian splat files into the arrays the renderer uploads (splat.js).
//
// Formats: the 3D Gaussian Splatting PLY (the GraphDECO/INRIA layout: x y z, f_dc_*, f_rest_*,
// opacity, scale_*, rot_*, binary; what SuperSplat's "PLY" download, Postshot, Polycam, Luma and most
// trainers write) and Niantic's SPZ (versions 1-3 gzip, version 4 zstd). Not read: PlayCanvas's
// compressed PLY and SOG, ASCII PLY.
//
// The result is laid out as splat.js keeps it on the GPU, so the page uploads it without another
// pass: per splat one vec4 center, two vec4 of the covariance (upper triangle), one RGBA8 word (the
// base color as trained, in display terms, and the opacity), and the higher spherical harmonics as
// packed bytes ((c * 128 + 128), four to a word, SH_BAND_WORDS words per band).
//
// Pure module (no three.js, no DOM): the browser runs it in splat-worker.js, the inbox import
// (tools/library/scans.mjs) in Node, where it also works out which way is up (suggestUp) and the
// scan's size without stray far splats (scanBounds).
//
// Adapted in part from three.js r187 (MIT License, Copyright 2010-2026 three.js authors,
// https://github.com/mrdoob/three.js/blob/dev/LICENSE): examples/jsm/loaders/GaussianSplatPLYLoader.js,
// examples/jsm/loaders/SPZLoader.js and examples/jsm/utils/GaussianSplatUtils.js (the decoding rules,
// the covariance and the SH packing). Rewritten to run without three.js and to write the GPU layout.

export const SH_C0 = 0.28209479177387814;
/** SH coefficients x 3 channels per band (1-3), and the uint32 words each band takes per splat. */
export const SH_BAND_COMPONENTS = [0, 9, 15, 21];
export const SH_BAND_WORDS = [0, 3, 4, 6];
const REST_FOR_DEGREE = [0, 9, 24, 45]; // PLY f_rest_* count by SH degree
const BAND_FIRST = [0, 0, 3, 8]; // first coefficient of a band among the "rest" coefficients
const SPZ_MAGIC = 0x5053474e;
const SPZ_VECTORS = [0, 3, 8, 15, 24]; // SH coefficients per channel stored, by SPZ degree
export const MAX_SPLATS = 12_000_000;

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** 'ply' | 'spz' | null, from the first bytes (an ArrayBuffer or Uint8Array). */
export function sniff(data) {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data, 0, Math.min(16, data.byteLength));
  if (b.length >= 4 && b[0] === 0x70 && b[1] === 0x6c && b[2] === 0x79 && (b[3] === 0x0a || b[3] === 0x0d)) return 'ply';
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return 'spz'; // gzip: SPZ 1-3 (checked again inside)
  if (b.length >= 8 && u32(b, 0) === SPZ_MAGIC) return 'spz'; // SPZ 4 (zstd streams)
  return null;
}

/**
 * Reads a scan file. data: ArrayBuffer. opts.stats: also gather what suggestUp needs (the flat
 * splats' normals). opts.zstd: () => Promise<{ decode(bytes, size) }> for SPZ version 4.
 * Resolves to { count, degree, center, covA, covB, color, sh: [band1, band2, band3] (null when
 * absent), stats? }.
 */
export async function parseScan(data, opts = {}) {
  const kind = sniff(data);
  if (kind === 'ply') return parsePLY(data, opts);
  if (kind === 'spz') return parseSPZ(data, opts);
  throw new Error('not a Gaussian splat file (expected a binary .ply or a .spz)');
}

// ---- the GPU layout -------------------------------------------------------------------------------

function allocate(count, degree, stats) {
  if (!(count > 0)) throw new Error('the file has no splats');
  if (count > MAX_SPLATS) throw new Error(`${count} splats is more than this game takes (${MAX_SPLATS})`);
  const sh = [1, 2, 3].map((d) => (d <= degree ? new Uint32Array(count * SH_BAND_WORDS[d]).fill(0x80808080) : null));
  return {
    count,
    degree,
    center: new Float32Array(count * 4),
    covA: new Float32Array(count * 4),
    covB: new Float32Array(count * 4),
    color: new Uint32Array(count),
    sh,
    shBytes: sh.map((a) => (a ? new Uint8Array(a.buffer) : null)),
    stats: stats ? { nn: new Float64Array(9), weight: 0 } : null,
  };
}

const byte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/**
 * One splat: center, scales (linear), rotation quaternion (w, x, y, z, any length), base color
 * (display terms, 0-1) and opacity (0-1).
 */
function put(d, i, x, y, z, sx, sy, sz, qw, qx, qy, qz, r, g, b, a) {
  const o = i * 4;
  d.center[o] = x;
  d.center[o + 1] = y;
  d.center[o + 2] = z;
  const n = Math.hypot(qw, qx, qy, qz) || 1;
  qw /= n, qx /= n, qy /= n, qz /= n;
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  const r00 = 1 - 2 * (yy + zz), r01 = 2 * (xy - wz), r02 = 2 * (xz + wy);
  const r10 = 2 * (xy + wz), r11 = 1 - 2 * (xx + zz), r12 = 2 * (yz - wx);
  const r20 = 2 * (xz - wy), r21 = 2 * (yz + wx), r22 = 1 - 2 * (xx + yy);
  // Covariance = (R S)(R S)^T, its upper triangle.
  const m00 = r00 * sx, m01 = r01 * sy, m02 = r02 * sz;
  const m10 = r10 * sx, m11 = r11 * sy, m12 = r12 * sz;
  const m20 = r20 * sx, m21 = r21 * sy, m22 = r22 * sz;
  d.covA[o] = m00 * m00 + m01 * m01 + m02 * m02;
  d.covA[o + 1] = m00 * m10 + m01 * m11 + m02 * m12;
  d.covA[o + 2] = m00 * m20 + m01 * m21 + m02 * m22;
  d.covA[o + 3] = m10 * m10 + m11 * m11 + m12 * m12;
  d.covB[o] = m10 * m20 + m11 * m21 + m12 * m22;
  d.covB[o + 1] = m20 * m20 + m21 * m21 + m22 * m22;
  d.color[i] = (byte(r * 255) | (byte(g * 255) << 8) | (byte(b * 255) << 16) | (byte(a * 255) << 24)) >>> 0;
  const st = d.stats;
  if (st && a > 0.3) {
    // A flat splat lies on a surface: its thinnest axis is the surface's normal. Floors and the
    // ground make up most of a scan's flat area, which is what suggestUp looks for.
    let nx, ny, nz, lo, mid, hi;
    if (sx <= sy && sx <= sz) (nx = r00), (ny = r10), (nz = r20), (lo = sx), (mid = Math.min(sy, sz)), (hi = Math.max(sy, sz));
    else if (sy <= sz) (nx = r01), (ny = r11), (nz = r21), (lo = sy), (mid = Math.min(sx, sz)), (hi = Math.max(sx, sz));
    else (nx = r02), (ny = r12), (nz = r22), (lo = sz), (mid = Math.min(sx, sy)), (hi = Math.max(sx, sy));
    if (lo < 0.35 * mid) {
      const w = a * mid * hi;
      const m = st.nn;
      m[0] += w * nx * nx, m[1] += w * nx * ny, m[2] += w * nx * nz;
      m[4] += w * ny * ny, m[5] += w * ny * nz, m[8] += w * nz * nz;
      st.weight += w;
    }
  }
}

function finish(d) {
  if (d.stats) {
    const m = d.stats.nn;
    m[3] = m[1], m[6] = m[2], m[7] = m[5];
  }
  delete d.shBytes;
  return d;
}

/** The arrays a result holds (to transfer it between threads without copying). */
export function transferables(d) {
  return [d.center.buffer, d.covA.buffer, d.covB.buffer, d.color.buffer, ...d.sh.filter(Boolean).map((a) => a.buffer)];
}

// ---- PLY ------------------------------------------------------------------------------------------

const PLY_TYPES = {
  char: [1, 'getInt8'], int8: [1, 'getInt8'], uchar: [1, 'getUint8'], uint8: [1, 'getUint8'],
  short: [2, 'getInt16'], int16: [2, 'getInt16'], ushort: [2, 'getUint16'], uint16: [2, 'getUint16'],
  int: [4, 'getInt32'], int32: [4, 'getInt32'], uint: [4, 'getUint32'], uint32: [4, 'getUint32'],
  float: [4, 'getFloat32'], float32: [4, 'getFloat32'], double: [8, 'getFloat64'], float64: [8, 'getFloat64'],
};

/** The header of a PLY file: { format, elements: [{ name, count, props: [{ name, type, size, offset }], stride }], dataStart }. */
export function plyHeader(bytes) {
  const max = Math.min(bytes.length, 1 << 20);
  let end = -1;
  for (let i = 0; i < max - 10; i++) {
    if (bytes[i] === 0x65 && bytes[i + 1] === 0x6e && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x5f && String.fromCharCode(...bytes.subarray(i, i + 10)) === 'end_header') {
      end = i + 10;
      break;
    }
  }
  if (end < 0) throw new Error('PLY header not found');
  while (end < bytes.length && bytes[end] !== 0x0a) end++; // the rest of the line (\r\n or \n)
  const text = new TextDecoder().decode(bytes.subarray(0, end));
  const out = { format: null, elements: [], dataStart: end + 1 };
  for (const raw of text.split(/\r?\n/)) {
    const w = raw.trim().split(/\s+/);
    if (w[0] === 'format') out.format = w[1];
    else if (w[0] === 'element') out.elements.push({ name: w[1], count: Number(w[2]), props: [], stride: 0 });
    else if (w[0] === 'property') {
      const el = out.elements[out.elements.length - 1];
      if (!el) throw new Error('PLY property before any element');
      if (w[1] === 'list') {
        el.list = true;
        continue;
      }
      const t = PLY_TYPES[w[1]];
      if (!t) throw new Error(`PLY property type ${w[1]} is not supported`);
      el.props.push({ name: w[2], type: w[1], size: t[0], get: t[1], offset: el.stride });
      el.stride += t[0];
    }
  }
  return out;
}

export function parsePLY(buffer, { stats = false } = {}) {
  const bytes = new Uint8Array(buffer);
  const h = plyHeader(bytes);
  if (h.format === 'ascii') throw new Error('ASCII PLY is not supported; export a binary PLY');
  if (h.format !== 'binary_little_endian' && h.format !== 'binary_big_endian') throw new Error(`PLY format ${h.format} is not supported`);
  const little = h.format === 'binary_little_endian';
  let offset = h.dataStart;
  let vertex = null;
  for (const el of h.elements) {
    if (el.name === 'vertex') {
      vertex = el;
      break;
    }
    if (el.list && el.count > 0) throw new Error(`PLY element "${el.name}" before the splats has list properties`);
    offset += el.count * el.stride;
  }
  if (!vertex) throw new Error('PLY has no vertex element');
  if (vertex.list) throw new Error('PLY vertex element has list properties');
  const names = new Map(vertex.props.map((p) => [p.name, p]));
  if (names.has('packed_position')) throw new Error('this is a PlayCanvas compressed PLY: download the plain "PLY" instead');
  const need = ['x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity'];
  const missing = need.filter((n) => !names.has(n));
  if (missing.length) throw new Error(`not a Gaussian splat PLY (no ${missing.slice(0, 4).join(', ')}); a plain point cloud or mesh cannot be shown as a scan`);
  let rest = 0;
  while (names.has(`f_rest_${rest}`)) rest++;
  const degree = REST_FOR_DEGREE.indexOf(rest);
  if (degree < 0) throw new Error(`unexpected number of f_rest_* properties (${rest})`);
  const count = vertex.count;
  if (offset + count * vertex.stride > bytes.length) throw new Error('the PLY file is cut short');
  const d = allocate(count, degree, stats);

  // Fast path: every property a little-endian float (the usual export), read through a Float32Array.
  const allFloat = little && vertex.props.every((p) => p.size === 4 && p.get === 'getFloat32');
  const stride = vertex.stride;
  let F = null, base = 0;
  if (allFloat) {
    if ((bytes.byteOffset + offset) % 4 === 0) F = new Float32Array(bytes.buffer, bytes.byteOffset + offset, (count * stride) / 4);
    else F = new Float32Array(bytes.slice(offset, offset + count * stride).buffer);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const P = need.map((n) => names.get(n));
  const perChannel = rest / 3;
  // For each SH byte of the GPU layout (band by band), the f_rest property it comes from. f_rest is
  // stored channel by channel (all red coefficients, then green, then blue); the GPU layout has red,
  // green and blue of each coefficient side by side.
  const shFrom = [];
  for (let band = 1; band <= degree; band++) {
    for (let j = 0; j < SH_BAND_COMPONENTS[band]; j++) shFrom.push({ band, j, p: names.get(`f_rest_${(j % 3) * perChannel + BAND_FIRST[band] + Math.floor(j / 3)}`) });
  }
  const fo = (p) => p.offset / 4;
  const [oX, oY, oZ, oS0, oS1, oS2, oR0, oR1, oR2, oR3, oC0, oC1, oC2, oA] = P.map(fo);
  const shF = shFrom.map((s) => fo(s.p));
  const shOut = shFrom.map((s) => d.shBytes[s.band - 1]);
  const shAt = shFrom.map((s) => s.j);
  const shWords = shFrom.map((s) => SH_BAND_WORDS[s.band] * 4);
  const fs = stride / 4;
  const vals = new Float64Array(P.length);
  const shVals = new Float64Array(shFrom.length);
  for (let i = 0; i < count; i++) {
    if (allFloat) {
      base = i * fs;
      put(
        d, i,
        F[base + oX], F[base + oY], F[base + oZ],
        Math.exp(F[base + oS0]), Math.exp(F[base + oS1]), Math.exp(F[base + oS2]),
        F[base + oR0], F[base + oR1], F[base + oR2], F[base + oR3], // rot_0 = w
        F[base + oC0] * SH_C0 + 0.5, F[base + oC1] * SH_C0 + 0.5, F[base + oC2] * SH_C0 + 0.5,
        1 / (1 + Math.exp(-F[base + oA])),
      );
      for (let k = 0; k < shF.length; k++) shOut[k][i * shWords[k] + shAt[k]] = byte(F[base + shF[k]] * 128 + 128);
      continue;
    }
    const at = offset + i * stride;
    for (let k = 0; k < P.length; k++) vals[k] = dv[P[k].get](at + P[k].offset, little);
    for (let k = 0; k < shFrom.length; k++) shVals[k] = dv[shFrom[k].p.get](at + shFrom[k].p.offset, little);
    put(
      d, i,
      vals[0], vals[1], vals[2],
      Math.exp(vals[3]), Math.exp(vals[4]), Math.exp(vals[5]),
      vals[6], vals[7], vals[8], vals[9],
      vals[10] * SH_C0 + 0.5, vals[11] * SH_C0 + 0.5, vals[12] * SH_C0 + 0.5,
      1 / (1 + Math.exp(-vals[13])),
    );
    for (let k = 0; k < shFrom.length; k++) shOut[k][i * shWords[k] + shAt[k]] = byte(shVals[k] * 128 + 128);
  }
  return finish(d);
}

// ---- SPZ ------------------------------------------------------------------------------------------

const SCALE_LUT = new Float32Array(256);
const COLOR_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SCALE_LUT[i] = Math.exp(i / 16 - 10);
  COLOR_LUT[i] = (i / 255 - 0.5) * (SH_C0 / 0.15) + 0.5;
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function parseSPZ(buffer, { stats = false, zstd = null } = {}) {
  let bytes = new Uint8Array(buffer);
  if (bytes.length >= 8 && u32(bytes, 0) === SPZ_MAGIC) {
    const version = u32(bytes, 4);
    if (version !== 4) throw new Error(`SPZ version ${version} is not supported`);
    if (!zstd) throw new Error('SPZ version 4 needs a zstd decoder here');
    return spzV4(bytes, await zstd(), stats);
  }
  bytes = await gunzip(bytes);
  if (bytes.length < 16 || u32(bytes, 0) !== SPZ_MAGIC) throw new Error('not an SPZ file');
  const version = u32(bytes, 4), count = u32(bytes, 8), stored = bytes[12], frac = bytes[13], flags = bytes[14];
  if (version < 1 || version > 3) throw new Error(`SPZ version ${version} is not supported`);
  if (stored >= SPZ_VECTORS.length) throw new Error(`SPZ SH degree ${stored} is not supported`);
  const posSize = count * 3 * (version === 1 ? 2 : 3);
  const rotSize = count * (version === 3 ? 4 : 3);
  const shSize = count * SPZ_VECTORS[stored] * 3;
  const lodSize = flags & 0x80 ? count * 6 : 0;
  if (bytes.length !== 16 + posSize + count + count * 3 + count * 3 + rotSize + shSize + lodSize) throw new Error('SPZ file has the wrong length');
  let o = 16;
  const take = (n) => bytes.subarray(o, (o += n));
  return spzDecode({ positions: take(posSize), alphas: take(count), colors: take(count * 3), scales: take(count * 3), rotations: take(rotSize), sh: take(shSize), count, version, frac, stored }, stats);
}

function spzV4(bytes, zstd, stats) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(8, true), stored = bytes[12], frac = bytes[13], streams = bytes[15], toc = dv.getUint32(16, true);
  if (stored >= SPZ_VECTORS.length) throw new Error(`SPZ SH degree ${stored} is not supported`);
  const sizes = [count * 9, count, count * 3, count * 3, count * 4, count * SPZ_VECTORS[stored] * 3];
  const entries = [];
  let at = toc + streams * 16;
  for (let i = 0; i < streams; i++) {
    const size = Number(dv.getBigUint64(toc + i * 16, true));
    entries.push({ at, size });
    at += size;
  }
  const out = [];
  let k = 0;
  for (const size of sizes) {
    if (!size) {
      out.push(new Uint8Array(0));
      continue;
    }
    const e = entries[k++];
    if (!e) throw new Error('SPZ file is missing a stream');
    out.push(zstd.decode(bytes.subarray(e.at, e.at + e.size), size));
  }
  return spzDecode({ positions: out[0], alphas: out[1], colors: out[2], scales: out[3], rotations: out[4], sh: out[5], count, version: 4, frac, stored }, stats);
}

const OTHERS = [[1, 2, 3], [0, 2, 3], [0, 1, 3], [0, 1, 2]];
const QUAT_LUT = new Float64Array(1024);
for (let i = 0; i < 1024; i++) {
  const v = Math.SQRT1_2 * ((i & 511) / 511);
  QUAT_LUT[i] = i & 512 ? -v : v;
}

function spzDecode({ positions, alphas, colors, scales, rotations, sh, count, version, frac, stored }, stats) {
  const degree = Math.min(stored, 3);
  const d = allocate(count, degree, stats);
  const fixed = 1 / (1 << frac);
  const half = (h) => {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
  };
  const int24 = (b, o) => ((b[o] << 8) | (b[o + 1] << 16) | (b[o + 2] << 24)) >> 8;
  const q = [0, 0, 0, 0]; // x, y, z, w
  const shStride = SPZ_VECTORS[stored] * 3;
  for (let i = 0; i < count; i++) {
    let x, y, z;
    if (version === 1) {
      const p = i * 6;
      x = half(positions[p] | (positions[p + 1] << 8));
      y = half(positions[p + 2] | (positions[p + 3] << 8));
      z = half(positions[p + 4] | (positions[p + 5] << 8));
    } else {
      const p = i * 9;
      x = int24(positions, p) * fixed;
      y = int24(positions, p + 3) * fixed;
      z = int24(positions, p + 6) * fixed;
    }
    if (version >= 3) {
      // Smallest three: the largest component's index in the top two bits, the other three as
      // 10-bit sign-magnitude values, the lowest bits for the highest remaining index.
      const packed = u32(rotations, i * 4);
      const largest = packed >>> 30;
      const a = QUAT_LUT[packed & 1023], b = QUAT_LUT[(packed >>> 10) & 1023], c = QUAT_LUT[(packed >>> 20) & 1023];
      const rest = OTHERS[largest];
      q[rest[0]] = c, q[rest[1]] = b, q[rest[2]] = a;
      q[largest] = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
    } else {
      const r = i * 3;
      q[0] = rotations[r] / 127.5 - 1, q[1] = rotations[r + 1] / 127.5 - 1, q[2] = rotations[r + 2] / 127.5 - 1;
      q[3] = Math.sqrt(Math.max(0, 1 - q[0] * q[0] - q[1] * q[1] - q[2] * q[2]));
    }
    const c3 = i * 3;
    put(d, i, x, y, z, SCALE_LUT[scales[c3]], SCALE_LUT[scales[c3 + 1]], SCALE_LUT[scales[c3 + 2]], q[3], q[0], q[1], q[2], COLOR_LUT[colors[c3]], COLOR_LUT[colors[c3 + 1]], COLOR_LUT[colors[c3 + 2]], alphas[i] / 255);
    // SH bytes are stored as the GPU wants them (c * 128 + 128, red, green and blue of each
    // coefficient side by side), band after band; bands past the third are skipped.
    let s = i * shStride;
    for (let band = 1; band <= degree; band++) {
      const out = d.shBytes[band - 1];
      const o = i * SH_BAND_WORDS[band] * 4;
      for (let j = 0; j < SH_BAND_COMPONENTS[band]; j++) out[o + j] = sh[s++];
    }
  }
  return finish(d);
}

// ---- which way is up, and how big -----------------------------------------------------------------

/** Quaternion [x, y, z, w] times a vector. */
export function rotate(q, x, y, z) {
  const [qx, qy, qz, qw] = q;
  const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
  return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
}

const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/**
 * The rotation [x, y, z, w] that stands a scan upright: its `up` (a direction in the file's frame)
 * becomes +Y, then it turns `yaw` degrees about +Y. Upside down (up = -Y, the usual 3DGS / COLMAP
 * frame) is a half turn about X.
 */
export function uprightQuat(up, yaw = 0) {
  let [x, y, z] = up;
  const n = Math.hypot(x, y, z) || 1;
  x /= n, y /= n, z /= n;
  let q;
  if (y > 0.999999) q = [0, 0, 0, 1];
  else if (y < -0.999999) q = [1, 0, 0, 0];
  else {
    // The shortest turn from up to +Y: about up x Y.
    const ax = -z, az = x; // (x, y, z) x (0, 1, 0)
    const s = Math.hypot(ax, az), angle = Math.acos(Math.max(-1, Math.min(1, y)));
    const k = Math.sin(angle / 2) / s;
    q = [ax * k, 0, az * k, Math.cos(angle / 2)];
  }
  const h = ((yaw || 0) * Math.PI) / 360;
  return qmul([0, Math.sin(h), 0, Math.cos(h)], q);
}

/** Up to n splat indices spread over the file (every k-th), opaque enough to count. */
function sample(d, n, minAlpha) {
  const step = Math.max(1, Math.floor(d.count / n));
  const out = [];
  const a = Math.round(minAlpha * 255);
  for (let i = 0; i < d.count; i += step) if (d.color[i] >>> 24 >= a) out.push(i);
  return out;
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];

/**
 * Which way is up in the file's frame, worked out from the splats themselves:
 *   the axis: the main direction of the flat splats' normals (floors and the ground are most of a
 *     scan's flat area; walls spread over two directions), snapped to a file axis when close;
 *   the sign: a scan's content gathers on its floor side (furniture on a floor, a statue on its
 *     patch of ground, the ground under trees and sky), so the side where most splats are, along
 *     that axis, is down. When that is not clear the file format's usual frame decides (`prior`:
 *     -Y for 3DGS PLY, +Y for SPZ).
 * Returns { up: [x, y, z], confidence: 'high' | 'low', why }.
 */
export function suggestUp(d, prior = [0, -1, 0]) {
  const m = d.stats?.nn;
  let axis = prior.slice();
  let flat = 0;
  if (m && d.stats.weight > 0) {
    // Power iteration for the largest eigenvector (started from the prior).
    let v = prior.map((x) => x + 0.01);
    for (let k = 0; k < 64; k++) {
      const w = [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
      const n = Math.hypot(...w) || 1;
      v = w.map((x) => x / n);
    }
    const trace = m[0] + m[4] + m[8];
    const lambda = v[0] * (m[0] * v[0] + m[1] * v[1] + m[2] * v[2]) + v[1] * (m[3] * v[0] + m[4] * v[1] + m[5] * v[2]) + v[2] * (m[6] * v[0] + m[7] * v[1] + m[8] * v[2]);
    flat = trace > 0 ? lambda / trace : 0; // 1/3: no direction stands out; 1: all one plane
    axis = v;
  }
  // Snap to the nearest file axis within about 12 degrees (most exports are axis-aligned).
  const big = axis.map(Math.abs);
  const i = big.indexOf(Math.max(...big));
  if (big[i] > 0.978) axis = [0, 1, 2].map((k) => (k === i ? Math.sign(axis[i]) : 0));
  // The sign: which end of the axis the content gathers at.
  const pick = sample(d, 200_000, 0.2);
  const t = new Float32Array(pick.length);
  pick.forEach((k, j) => (t[j] = d.center[k * 4] * axis[0] + d.center[k * 4 + 1] * axis[1] + d.center[k * 4 + 2] * axis[2]));
  t.sort();
  let sign = 0, lean = 0;
  if (t.length > 10) {
    const lo = percentile(t, 0.02), mid = percentile(t, 0.5), hi = percentile(t, 0.98);
    lean = (hi - mid - (mid - lo)) / Math.max(1e-9, hi - lo); // > 0: gathered toward the low end
    sign = Math.abs(lean) > 0.06 ? Math.sign(lean) : 0;
  }
  const priorSign = Math.sign(axis[0] * prior[0] + axis[1] * prior[1] + axis[2] * prior[2]) || 1;
  const s = sign || priorSign;
  const up = axis.map((x) => x * s || 0);
  const confident = flat > 0.45 && sign !== 0;
  const why = `flat splats ${Math.round(flat * 100)}% along that axis; content ${sign ? (s === priorSign ? 'gathers on the same side the format suggests' : 'gathers on the side opposite to what the format suggests') : 'spread evenly, so the format\'s usual frame decided'}`;
  return { up, confidence: confident ? 'high' : 'low', why, flat: Math.round(flat * 100) / 100, lean: Math.round(lean * 100) / 100 };
}

/**
 * The scan's bounds in its upright frame (q: uprightQuat), from the splats opaque enough to see,
 * with stray far splats ("floaters") left out: the `lo` and `hi` percentiles per axis, plus a small
 * margin. { min: [x, y, z], max: [x, y, z] } in the file's units.
 */
export function scanBounds(d, q, { lo = 0.01, hi = 0.99, minAlpha = 0.15 } = {}) {
  let pick = sample(d, 400_000, minAlpha);
  if (pick.length < 16) pick = sample(d, 400_000, 0);
  const xs = new Float32Array(pick.length), ys = new Float32Array(pick.length), zs = new Float32Array(pick.length);
  pick.forEach((k, j) => {
    const p = rotate(q, d.center[k * 4], d.center[k * 4 + 1], d.center[k * 4 + 2]);
    xs[j] = p[0], ys[j] = p[1], zs[j] = p[2];
  });
  const min = [], max = [];
  for (const a of [xs, ys, zs]) {
    a.sort();
    const l = percentile(a, lo), h = percentile(a, hi), m = (h - l) * 0.02;
    min.push(l - m), max.push(h + m);
  }
  return { min, max };
}
