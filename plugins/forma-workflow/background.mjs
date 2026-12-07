// Whether a build's reference views stand on a plain, even background. forma-ref scores the model's outline against
// each view's, found by its difference from the background: a backdrop shaded from top to bottom, or a floor the subject
// stands on, becomes part of the outline, and the scores mean nothing. The check reads the PNGs here (zlib's inflate
// off the main thread, the filters undone in JS): the border of each view should be one colour, and its sides should not
// change from the top to the bottom.
import { lstatSync, readFile } from 'node:fs';
import { join } from 'node:path';
import { inflate } from 'node:zlib';
import { promisify } from 'node:util';

export const BACKGROUND = 'The backgrounds are not plain (shading or a floor): the scores will not be reliable. Use views on a plain, even background.';
const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];      // the views a cycle scores; the concept is a picture, not a view
const MAX_BYTES = 64 * 1024 * 1024, MAX_PIXELS = 40e6;
const TOLERANCE = 24, PLAIN_SHARE = 0.9, DRIFT = 16;                     // a border pixel within 24 of the border's colour; 90 % of them; sides drift less than 16
const unzip = promisify(inflate), read = promisify(readFile);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };                             // grey, RGB, grey and alpha, RGBA (8 bits each); palettes and 16 bits are not read

/** { width, height, channels, data } of an 8-bit, non-interlaced PNG; null for any other (the check then says nothing). */
export async function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  let at = 8, head = null; const parts = [];
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8), body = buf.subarray(at + 8, at + 8 + len);
    if (body.length !== len) return null;
    if (type === 'IHDR') head = body; else if (type === 'IDAT') parts.push(body); else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (!head || head.length < 13 || !parts.length) return null;
  const width = head.readUInt32BE(0), height = head.readUInt32BE(4), channels = CHANNELS[head[9]];
  if (head[8] !== 8 || !channels || head[12] !== 0 || !width || !height || width * height > MAX_PIXELS) return null;
  let raw; try { raw = await unzip(Buffer.concat(parts)); } catch { return null; }
  const stride = width * channels; if (raw.length < (stride + 1) * height) return null;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? data[row + i - channels] : 0, b = y ? data[up + i] : 0, c = y && i >= channels ? data[up + i - channels] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : -1;
      if (pred < 0) return null;
      data[row + i] = (raw[src + i] + pred) & 0xff;
    }
  }
  return { width, height, channels, data };
}

/** The colour at (x, y) as [r, g, b]; a pixel more than half transparent is [-100, -100, -100], a colour of its own. */
function colourAt(p, x, y) {
  const o = (y * p.width + x) * p.channels, d = p.data;
  if ((p.channels === 2 || p.channels === 4) && d[o + p.channels - 1] < 128) return [-100, -100, -100];
  return p.channels <= 2 ? [d[o], d[o], d[o]] : [d[o], d[o + 1], d[o + 2]];
}
const median = (list) => [0, 1, 2].map((k) => { const v = list.map((c) => c[k]).sort((a, b) => a - b); return v[v.length >> 1]; });
const far = (a, b, t) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) > t;

/** Whether a decoded view stands on a plain, even background: its border mostly one colour, and its left and right
 *  edges the same colour at the top as at the bottom (a backdrop shaded downwards, or a floor, is not). */
export function plainBackground(p) {
  const { width: w, height: h } = p, band = Math.max(1, Math.round(Math.min(w, h) * 0.02)), step = Math.max(1, Math.round(Math.max(w, h) / 400));
  const border = [], high = [], low = [];   // the whole border; the sides' top third and bottom third
  for (let x = 0; x < w; x += step) for (let k = 0; k < band; k++) border.push(colourAt(p, x, k), colourAt(p, x, h - 1 - k));
  for (let y = 0; y < h; y += step) for (let k = 0; k < band; k++) { const l = colourAt(p, k, y), r = colourAt(p, w - 1 - k, y); border.push(l, r); (y < h / 3 ? high : y >= (2 * h) / 3 ? low : []).push(l, r); }
  const mid = median(border), even = border.filter((c) => !far(c, mid, TOLERANCE)).length / border.length;
  if (even < PLAIN_SHARE) return false;
  return !(high.length && low.length && far(median(high), median(low), DRIFT));
}

/** BACKGROUND when any reference view in `dir` (front … bottom, plain PNG files) does not stand on a plain background,
 *  else null. A view that is missing, a link or not a readable 8-bit PNG is left out: the check then says nothing of it. */
export async function backgroundWarning(dir) {
  for (const v of VIEWS) {
    const file = join(dir, `${v}.png`);
    try { const s = lstatSync(file); if (!s.isFile() || s.isSymbolicLink() || s.size > MAX_BYTES) continue; } catch { continue; }
    let p = null; try { p = await decodePng(await read(file)); } catch { p = null; }
    if (p && !plainBackground(p)) return BACKGROUND;
  }
  return null;
}
