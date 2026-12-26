// Texture conversion in pure JS: decode PNG/JPEG, box-filter downscale, encode JPEG or PNG.

import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

/** { width, height, data: RGBA Uint8Array } */
export function readImage(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0x89 && buf[1] === 0x50) {
    const p = PNG.sync.read(buf);
    return { width: p.width, height: p.height, data: new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.length) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const j = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return { width: j.width, height: j.height, data: j.data };
  }
  throw new Error(`unknown image format: ${file}`);
}

/** Downscales by an integer box filter until the longest side is <= max (alpha-weighted color). */
export function fit(img, max) {
  let { width, height, data } = img;
  while (Math.max(width, height) > max) {
    const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, a = 0, wsum = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = Math.min(width - 1, x * 2 + dx), sy = Math.min(height - 1, y * 2 + dy);
            const i = (sy * width + sx) * 4;
            const aw = data[i + 3] + 1; // alpha-weighted so transparent texels don't darken edges
            r += data[i] * aw; g += data[i + 1] * aw; b += data[i + 2] * aw; a += data[i + 3]; wsum += aw;
          }
        }
        const o = (y * w + x) * 4;
        out[o] = Math.round(r / wsum); out[o + 1] = Math.round(g / wsum); out[o + 2] = Math.round(b / wsum); out[o + 3] = Math.round(a / 4);
      }
    }
    width = w; height = h; data = out;
  }
  return { width, height, data };
}

export function hasAlpha(img, below = 250) {
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i] < below) return true;
  return false;
}

export function encodeJpeg(img, quality = 85) {
  return jpeg.encode({ width: img.width, height: img.height, data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length) }, quality).data;
}

export function encodePng(img) {
  const p = new PNG({ width: img.width, height: img.height });
  p.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
  return PNG.sync.write(p, { colorType: 6, deflateLevel: 9 });
}

/** Average sRGB color of the opaque texels inside a UV-space mask function (or all). */
export function averageColor(img, mask = null) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      if (img.data[i + 3] < 128) continue;
      if (mask && !mask(x / img.width, y / img.height)) continue;
      r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
    }
  }
  const hex = (v) => Math.round(v / Math.max(n, 1)).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}
