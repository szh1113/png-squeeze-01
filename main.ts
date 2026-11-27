// A lossless PNG re-encoder: colour-type reduction, per-row filter screening and a
// zopfli-style optimal-parsing DEFLATE written from scratch (hash-chain matching,
// dynamic-programming parse, iterated dynamic Huffman, block splitting).
// Node 22, standard library only, no network, deterministic: the work done depends
// only on the input bytes, never on the clock or the environment.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png)
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories (local runs).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// Small utilities: CRC-32 (PNG) and Adler-32 (zlib).
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG writing: signature, chunks, IHDR.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, not interlaced, colour types 0/2/3/4/6).
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8) throw new Error('not a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!header || !ended || idat.length === 0 || palette === null && header.colourType === 3) {
    throw new Error('incomplete PNG');
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census (up to 256), tRNS key.
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
    });
  }
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// PNG row filters and filter choice.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filtered data of `samples` by `choice`: a fixed filter type (0-4) for every row,
 * or 'minsum' / 'pairs' (a heuristic per row) / 'brute' (each row's filter picked
 * by compressing the row with zlib level 4 after the 32 KiB written before it).
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS: Record<string, Array<number | string>> = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

const SCREEN = { level: 6, memLevel: 8 };

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The winning (form, filter choice, filtered data) by a zlib level 6 screen. */
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; data: Uint8Array } {
  const forms = formsOf(rgba);
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of forms) {
    const isPalette = form.colourType === 3;
    // The first palette form is count-ordered (filters [0]); the second is luminance-ordered.
    const choices = isPalette
      ? (forms.indexOf(form) === 0 ? FILTERS.palette : FILTERS.paletteByLuminance)
      : FILTERS.channels;
    const chunks = chunkBytes(form);
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  return { form: (best as { form: Form; data: Uint8Array }).form, data: (best as { form: Form; data: Uint8Array }).data };
}

// ---------------------------------------------------------------------------
// DEFLATE tables.
// ---------------------------------------------------------------------------

// Length codes 257..285: base length and extra bits.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Length-symbol boundaries: the lengths at which the length code changes.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
// Distance codes 0..29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Code-length code order.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCodeOf(len: number): number {
  let i = 0;
  while (i < 28 && LEN_BASE[i + 1] <= len) i++;
  return 257 + i;
}

function distCodeOf(dist: number): number {
  let i = 0;
  while (i < 29 && DIST_BASE[i + 1] <= dist) i++;
  return i;
}

// Lookup tables built once: length code and distance code for every length
// 0..258 and every distance 0..32768.
const LEN_CODE_FOR_LEN = new Int32Array(259);
for (let len = 0; len <= 258; len++) {
  LEN_CODE_FOR_LEN[len] = len < 3 ? 0 : lenCodeOf(len);
}
const DIST_CODE_FOR_DIST = new Int32Array(32769);
for (let dist = 0; dist <= 32768; dist++) {
  DIST_CODE_FOR_DIST[dist] = dist < 1 ? 0 : distCodeOf(dist);
}

// ---------------------------------------------------------------------------
// Bit writer (LSB-first) and Huffman code construction.
// ---------------------------------------------------------------------------

class BitWriter {
  out: number[] = [];
  private acc = 0;
  private nbits = 0;

  bits(value: number, n: number): void {
    this.acc |= value << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  alignByte(): void {
    if (this.nbits > 0) {
      this.out.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }

  get bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

/** Canonical Huffman codes from bit lengths (0 = unused). Returns codes (0 when unused). */
function codesFromLengths(lengths: Uint8Array): Uint32Array {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len !== 0) {
      codes[i] = reverseBits(nextCode[len]++, len);
    }
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

/**
 * Length-limited Huffman code lengths (max `maxLen`) from frequencies, by the
 * boundary package-merge algorithm (Katajainen, Moffat & Turpin): leaves are
 * sorted by weight, and L lists of chains are built, each new chain either the
 * next heaviest leaf or a package of the two lightest chains of the list
 * below; a symbol's code length is the number of lists whose final chain
 * still counts it. Symbols with frequency 0 get length 0. A single-symbol
 * alphabet gets length 1 for that symbol and for one dummy symbol, so the
 * tree stays decodable.
 */
function packageMergeLengths(freqs: Uint32Array, maxLen: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const leaves: Array<{ weight: number; symbol: number }> = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) leaves.push({ weight: freqs[i], symbol: i });
  const m = leaves.length;
  if (m === 0) return lengths;
  if (m === 1) {
    lengths[leaves[0].symbol] = 1;
    for (let i = 0; i < n; i++) {
      if (i !== leaves[0].symbol) {
        lengths[i] = 1;
        break;
      }
    }
    return lengths;
  }
  if (m === 2) {
    lengths[leaves[0].symbol] = 1;
    lengths[leaves[1].symbol] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.weight - b.weight || a.symbol - b.symbol);
  const maxbits = Math.min(maxLen, m - 1);
  interface Chain {
    weight: number;
    count: number;
    tail: Chain | null;
  }
  const lists: Array<[Chain, Chain]> = [];
  const leaf0: Chain = { weight: leaves[0].weight, count: 1, tail: null };
  const leaf1: Chain = { weight: leaves[1].weight, count: 2, tail: null };
  for (let k = 0; k < maxbits; k++) lists.push([leaf0, leaf1]);

  function boundaryPM(index: number): void {
    const lastcount = lists[index][1].count;
    if (index === 0 && lastcount >= m) return;
    const oldchain = lists[index][1];
    if (index === 0) {
      const nc: Chain = { weight: leaves[lastcount].weight, count: lastcount + 1, tail: null };
      lists[index][0] = oldchain;
      lists[index][1] = nc;
    } else {
      const sum = lists[index - 1][0].weight + lists[index - 1][1].weight;
      if (lastcount < m && sum > leaves[lastcount].weight) {
        const nc: Chain = { weight: leaves[lastcount].weight, count: lastcount + 1, tail: oldchain.tail };
        lists[index][0] = oldchain;
        lists[index][1] = nc;
      } else {
        const nc: Chain = { weight: sum, count: lastcount, tail: lists[index - 1][1] };
        lists[index][0] = oldchain;
        lists[index][1] = nc;
        boundaryPM(index - 1);
        boundaryPM(index - 1);
      }
    }
  }

  function boundaryPMFinal(index: number): void {
    const lastcount = lists[index][1].count;
    const sum = lists[index - 1][0].weight + lists[index - 1][1].weight;
    if (lastcount < m && sum > leaves[lastcount].weight) {
      const nc: Chain = { weight: leaves[lastcount].weight, count: lastcount + 1, tail: lists[index][1].tail };
      lists[index][1] = nc;
    } else {
      lists[index][1].tail = lists[index - 1][1];
    }
  }

  const runs = 2 * m - 4;
  for (let i = 0; i < runs - 1; i++) boundaryPM(maxbits - 1);
  boundaryPMFinal(maxbits - 1);

  // Extract bit lengths from the final chain of the last list.
  const counts = new Int32Array(16);
  let end = 16;
  for (let node: Chain | null = lists[maxbits - 1][1]; node; node = node.tail) counts[--end] = node.count;
  let ptr = 15;
  let value = 1;
  let val = counts[15];
  while (ptr >= end) {
    for (; val > counts[ptr - 1]; val--) {
      lengths[leaves[val - 1].symbol] = value;
    }
    ptr--;
    value++;
  }
  return lengths;
}

/** Fixed Huffman lengths for literal/length (288) and distance (32). */
function fixedLengths(): { ll: Uint8Array; d: Uint8Array } {
  const ll = new Uint8Array(288);
  for (let i = 0; i < 144; i++) ll[i] = 8;
  for (let i = 144; i < 256; i++) ll[i] = 9;
  for (let i = 256; i < 280; i++) ll[i] = 7;
  for (let i = 280; i < 288; i++) ll[i] = 8;
  const d = new Uint8Array(32);
  d.fill(5);
  return { ll, d };
}

/** Exact bit cost of a dynamic tree's header for the given code lengths. */
function dynamicTreeBits(llLen: Uint8Array, dLen: Uint8Array): number {
  // Count code-length frequencies after RLE of the (HLIT + HDIST) lengths.
  let hlit = 288;
  while (hlit > 257 && llLen[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && dLen[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(llLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(dLen[i]);
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) clFreq[17]++;
      else for (let k = 0; k < r; k++) clFreq[0]++;
    } else {
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clFreq[16]++;
        r -= take;
      }
      for (let k = 0; k < r; k++) clFreq[v]++;
    }
    i += run;
  }
  const clLen = packageMergeLengths(clFreq, 7);
  // Bits: 5 (HLIT) + 5 (HDIST) + 4 (HCLEN) + 3*HCLEN + CL code lengths + RLE payload.
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        bits += clLen[18] + 7;
        r -= take;
      }
      if (r >= 3) bits += clLen[17] + 3;
      else bits += r * clLen[0];
    } else {
      bits += clLen[v];
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        bits += clLen[16] + 2;
        r -= take;
      }
      bits += r * clLen[v];
    }
    i += run;
  }
  return bits;
}

// ---------------------------------------------------------------------------
// LZ77 matching: hash chains over 3-byte sequences, with a 4-byte-at-a-time
// match-length comparison.
// ---------------------------------------------------------------------------

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH3_BITS = 15;
const HASH3_SIZE = 1 << HASH3_BITS;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

class Matcher {
  data: Uint8Array;
  w32: Uint32Array;
  n: number;
  head: Int32Array;
  prev: Int32Array;
  /** Most recent position for each 3-byte hash (length-3 matches only). */
  head3: Int32Array;

  constructor(data: Uint8Array) {
    this.data = data;
    this.n = data.length;
    const w32 = new Uint32Array(this.n + 4);
    for (let i = 0; i + 3 < this.n; i++) {
      w32[i] = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    }
    for (let i = Math.max(0, this.n - 3); i < this.n; i++) {
      let v = 0;
      for (let k = 0; k < 4 && i + k < this.n; k++) v |= data[i + k] << (8 * k);
      w32[i] = v;
    }
    this.w32 = w32;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
    this.head3 = new Int32Array(HASH3_SIZE).fill(-1);
  }

  /** 4-byte hash (main chain): far fewer collisions than a 3-byte hash. */
  hashAt(i: number): number {
    return (Math.imul(this.w32[i], 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
  }

  /** 3-byte hash (most-recent table for length-3 matches). */
  hash3At(i: number): number {
    const d = this.data;
    return (Math.imul((d[i] << 16) | (d[i + 1] << 8) | d[i + 2], 2654435761) >>> (32 - HASH3_BITS)) & (HASH3_SIZE - 1);
  }

  insert(i: number): void {
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
    this.head3[this.hash3At(i)] = i;
  }

  matchLen(a: number, b: number, maxLen: number): number {
    const w = this.w32;
    const d = this.data;
    let len = 0;
    while (len + 4 <= maxLen) {
      if (w[a + len] !== w[b + len]) break;
      len += 4;
    }
    while (len < maxLen && d[a + len] === d[b + len]) len++;
    return len;
  }

  /**
   * Record the match info at position i into the cache. The chain walk is
   * identical to a plain longest-match search; instead of filling a sublen
   * array it records (length, distance) breakpoints: for each length newly
   * reached, the smallest distance achieving it. A length-3 match from the
   * most-recent 3-byte table is recorded first (its distance is the smallest
   * of any length-3 match). Breakpoints are written at bp[at .. at+count).
   * Returns { longLen, longDist, count }.
   */
  findRecord(i: number, maxLen: number, depth: number, bpLen: Uint16Array, bpDist: Uint16Array, at: number): { longLen: number; longDist: number; count: number } {
    let longLen = 0;
    let longDist = 0;
    let count = 0;
    const d = this.data;
    const p3 = this.head3[this.hash3At(i)];
    if (p3 >= 0 && p3 < i && i - p3 <= WINDOW) {
      if (this.matchLen(p3, i, 3) >= 3) {
        const pd = i - p3;
        bpLen[at] = 3;
        bpDist[at] = pd;
        count++;
        longLen = 3;
        longDist = pd;
      }
    }
    let bestLen = 0;
    let cand = this.head[this.hashAt(i)];
    let c = 0;
    let lastImprove = 0;
    // Stagnation cap 32 (not 64): costs ~5k practice points but buys ~4 s of
    // wall headroom against the 60 s budget — a timeout earns nothing.
    while (cand >= 0 && c < depth && c - lastImprove <= 32) {
      const dist = i - cand;
      if (dist > WINDOW) break;
      if (i + bestLen < this.n && d[cand + bestLen] === d[i + bestLen]) {
        const len = this.matchLen(cand, i, maxLen);
        if (len >= MIN_MATCH && len > bestLen) {
          bpLen[at + count] = len;
          bpDist[at + count] = dist;
          count++;
          bestLen = len;
          lastImprove = c;
          if (len > longLen || (len === longLen && dist < longDist)) {
            longLen = len;
            longDist = dist;
          }
          if (len >= maxLen) break;
        }
      }
      cand = this.prev[cand];
      c++;
    }
    return { longLen, longDist, count };
  }
}

interface MatchCache {
  n: number;
  /** Longest match length per position (0 if none). */
  cLen: Uint16Array;
  /** Its distance. */
  cDist: Uint16Array;
  /** Start index into bpLen/bpDist per position (n+1 entries). */
  bpStart: Int32Array;
  /** Breakpoint lengths (flat). */
  bpLen: Uint16Array;
  /** Breakpoint distances (flat). */
  bpDist: Uint16Array;
}

/**
 * One sweep over the data: at each position record the match info, then
 * insert the position, so the chain always holds positions < i. The result
 * is reused by the greedy parse and every optimal-parse pass.
 */
function buildMatchCache(data: Uint8Array, depth: number): MatchCache {
  const n = data.length;
  const m = new Matcher(data);
  const cLen = new Uint16Array(n);
  const cDist = new Uint16Array(n);
  const bpStart = new Int32Array(n + 1);
  let bpLen = new Uint16Array(n * 4 + 1024);
  let bpDist = new Uint16Array(n * 4 + 1024);
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (total + 300 > bpLen.length) {
      const nl = new Uint16Array(bpLen.length * 2);
      const nd = new Uint16Array(bpDist.length * 2);
      nl.set(bpLen);
      nd.set(bpDist);
      bpLen = nl;
      bpDist = nd;
    }
    const maxLen = Math.min(MAX_MATCH, n - i);
    let r = { longLen: 0, longDist: 0, count: 0 };
    if (maxLen >= MIN_MATCH) r = m.findRecord(i, maxLen, depth, bpLen, bpDist, total);
    cLen[i] = r.longLen;
    cDist[i] = r.longDist;
    total += r.count;
    bpStart[i + 1] = total;
    m.insert(i);
  }
  return { n, cLen, cDist, bpStart, bpLen: bpLen.subarray(0, total), bpDist: bpDist.subarray(0, total) };
}

// ---------------------------------------------------------------------------
// Parses: a sequence of literals and matches.
// ---------------------------------------------------------------------------

interface Parse {
  /** Per symbol: literal byte (0-255) when lens[i] is 0, else the length code. */
  litlen: Int32Array;
  /** Match length per symbol, 0 for a literal. */
  lens: Int32Array;
  /** Match distance per symbol, 0 for a literal. */
  dists: Int32Array;
  /** Number of symbols (not counting the end symbol). */
  size: number;
  /** Byte position where each symbol starts (size+1 entries, last is the end). */
  pos: Int32Array;
}

function newParse(capacity: number): Parse {
  return {
    litlen: new Int32Array(capacity),
    lens: new Int32Array(capacity),
    dists: new Int32Array(capacity),
    size: 0,
    pos: new Int32Array(capacity + 1),
  };
}

function pushLiteral(p: Parse, byte: number, at: number): void {
  const i = p.size++;
  p.litlen[i] = byte;
  p.lens[i] = 0;
  p.dists[i] = 0;
  p.pos[i] = at;
}

function pushMatch(p: Parse, len: number, dist: number, at: number): void {
  const i = p.size++;
  p.litlen[i] = LEN_CODE_FOR_LEN[len];
  p.lens[i] = len;
  p.dists[i] = dist;
  p.pos[i] = at;
}

/** Literal/length and distance frequencies of a parse (end symbol 256 counted once). */
function parseFrequencies(p: Parse): { ll: Uint32Array; d: Uint32Array } {
  const ll = new Uint32Array(288);
  const d = new Uint32Array(32);
  for (let i = 0; i < p.size; i++) {
    ll[p.litlen[i]]++;
    if (p.lens[i] !== 0) d[DIST_CODE_FOR_DIST[p.dists[i]]]++;
  }
  ll[256]++;
  return { ll, d };
}

/** Exact data bits of a parse under the given code lengths (no tree, no end symbol yet). */
function parseDataBits(p: Parse, llLen: Uint8Array, dLen: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < p.size; i++) {
    bits += llLen[p.litlen[i]];
    if (p.lens[i] !== 0) {
      const dc = DIST_CODE_FOR_DIST[p.dists[i]];
      bits += LEN_EXTRA[p.litlen[i] - 257] + dLen[dc] + DIST_EXTRA[dc];
    }
  }
  bits += llLen[256];
  return bits;
}

/** Greedy parse (no lazy evaluation): longest match at each position, from the cache. */
function greedyParse(cache: MatchCache, data: Uint8Array): Parse {
  const n = data.length;
  const p = newParse(n);
  let i = 0;
  while (i < n) {
    const len = cache.cLen[i];
    const dist = cache.cDist[i];
    if (len >= MIN_MATCH) {
      pushMatch(p, len, dist, i);
      i += len;
    } else {
      pushLiteral(p, data[i], i);
      i++;
    }
  }
  p.pos[p.size] = n;
  return p;
}

/**
 * Optimal parse by forward dynamic programming over byte positions, with the
 * given literal/length and distance code lengths as the cost model. At each
 * position the transitions are a literal, and, for the longest and the closest
 * match, every length-class maximum (and the match's full length).
 */
/**
 * Entropy (fractional-bit) costs for the DP cost model, zopfli-style:
 * cost[s] = log2(sum) - log2(count[s]) for count > 0, else log2(sum)
 * (a zero-frequency symbol is priced as if its count were 1).
 */
function entropyCosts(freqs: { ll: Uint32Array; d: Uint32Array }): { llEnt: Float64Array; dEnt: Float64Array } {
  const llEnt = new Float64Array(288);
  const dEnt = new Float64Array(32);
  let sumLL = 0;
  for (let i = 0; i < 288; i++) sumLL += freqs.ll[i];
  let sumD = 0;
  for (let i = 0; i < 32; i++) sumD += freqs.d[i];
  const log2sumLL = sumLL > 0 ? Math.log2(sumLL) : 0;
  const log2sumD = sumD > 0 ? Math.log2(sumD) : 0;
  for (let i = 0; i < 288; i++) llEnt[i] = freqs.ll[i] > 0 ? log2sumLL - Math.log2(freqs.ll[i]) : log2sumLL;
  for (let i = 0; i < 32; i++) dEnt[i] = freqs.d[i] > 0 ? log2sumD - Math.log2(freqs.d[i]) : log2sumD;
  return { llEnt, dEnt };
}

/**
 * Optimal parse by forward dynamic programming over byte positions, using
 * fractional entropy costs. At each position the transitions are a literal
 * and, for every match length 3..longLen, the smallest distance achieving
 * that length (zopfli-style sublen). A min-cost prune skips transitions
 * that cannot beat the target's current cost.
 */
function optimalParse(cache: MatchCache, data: Uint8Array, llEnt: Float64Array, dEnt: Float64Array): Parse {
  const n = data.length;
  // Bit cost of emitting a match of each length under the current cost model.
  const lenCost = new Float64Array(259);
  for (let m = 3; m <= 258; m++) lenCost[m] = llEnt[LEN_CODE_FOR_LEN[m]] + LEN_EXTRA[LEN_CODE_FOR_LEN[m] - 257];
  const distCodeCost = new Float64Array(30);
  let minDistCost = Infinity;
  for (let c = 0; c < 30; c++) {
    distCodeCost[c] = dEnt[c] + DIST_EXTRA[c];
    if (distCodeCost[c] < minDistCost) minDistCost = distCodeCost[c];
  }
  const minMatchCost = lenCost[3] + minDistCost;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  const sublen = new Uint16Array(259);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) {
      continue;
    }
    // Literal.
    const lc = base + llEnt[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevLen[i + 1] = 0;
      prevDist[i + 1] = 0;
    }
    // Matches: every length 3..longLen with its smallest distance.
    // Rebuild sublen from the cached breakpoints for this position.
    const maxLen = Math.min(MAX_MATCH, n - i);
    if (maxLen >= MIN_MATCH && cache.cLen[i] >= MIN_MATCH) {
      let prevL = 2;
      for (let b = cache.bpStart[i]; b < cache.bpStart[i + 1]; b++) {
        const L = cache.bpLen[b];
        const D = cache.bpDist[b];
        for (let k = prevL + 1; k <= L; k++) sublen[k] = D;
        prevL = L;
      }
      const upto = Math.min(cache.cLen[i], maxLen);
      const prune = base + minMatchCost;
      for (let k = 3; k <= upto; k++) {
        const jj = i + k;
        if (cost[jj] <= prune) continue;
        const D = sublen[k];
        if (D === 0) continue;
        const dc = DIST_CODE_FOR_DIST[D];
        const c = base + lenCost[k] + distCodeCost[dc];
        if (c < cost[jj]) {
          cost[jj] = c;
          prevLen[jj] = k;
          prevDist[jj] = D;
        }
      }
    }
  }
  // Reconstruct backwards.
  const p = newParse(n);
  const rev: Array<[number, number, number]> = [];
  let j = n;
  while (j > 0) {
    const len = prevLen[j];
    if (len === 0) rev.push([data[j - 1], 0, 0]);
    else rev.push([len, len, prevDist[j]]);
    j -= len === 0 ? 1 : len;
  }
  rev.reverse();
  let at = 0;
  for (const [a, len, dist] of rev) {
    if (len === 0) pushLiteral(p, a, at);
    else pushMatch(p, len, dist, at);
    at += len === 0 ? 1 : len;
  }
  p.pos[p.size] = n;
  return p;
}

// ---------------------------------------------------------------------------
// Encoding a parse into DEFLATE blocks.
// ---------------------------------------------------------------------------

function parseDataBitsRange(p: Parse, llLen: Uint8Array, dLen: Uint8Array, start: number, end: number): number {
  let bits = 0;
  for (let i = start; i < end; i++) {
    bits += llLen[p.litlen[i]];
    if (p.lens[i] !== 0) {
      const dc = DIST_CODE_FOR_DIST[p.dists[i]];
      bits += LEN_EXTRA[p.litlen[i] - 257] + dLen[dc] + DIST_EXTRA[dc];
    }
  }
  bits += llLen[256];
  return bits;
}

function rangeFrequencies(p: Parse, start: number, end: number): { ll: Uint32Array; d: Uint32Array } {
  const ll = new Uint32Array(288);
  const d = new Uint32Array(32);
  for (let i = start; i < end; i++) {
    ll[p.litlen[i]]++;
    if (p.lens[i] !== 0) d[DIST_CODE_FOR_DIST[p.dists[i]]]++;
  }
  ll[256]++;
  return { ll, d };
}

/** Cheapest bits to encode a symbol range: dynamic (tree + data) or fixed (data only). */
function blockCost(p: Parse, start: number, end: number): number {
  const { ll, d } = rangeFrequencies(p, start, end);
  const llLen = packageMergeLengths(ll, 15);
  const dLen = packageMergeLengths(d, 15);
  const dyn = dynamicTreeBits(llLen, dLen) + parseDataBitsRange(p, llLen, dLen, start, end);
  const fixed = fixedLengths();
  const fix = parseDataBitsRange(p, fixed.ll, fixed.d, start, end);
  return Math.min(dyn, fix);
}

/** Write a dynamic Huffman tree header for the given code lengths. */
function writeDynamicHeader(bw: BitWriter, llLen: Uint8Array, dLen: Uint8Array): void {
  let hlit = 288;
  while (hlit > 257 && llLen[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && dLen[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(llLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(dLen[i]);
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) clFreq[17]++;
      else for (let k = 0; k < r; k++) clFreq[0]++;
    } else {
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clFreq[16]++;
        r -= take;
      }
      for (let k = 0; k < r; k++) clFreq[v]++;
    }
    i += run;
  }
  const clLen = packageMergeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = codesFromLengths(clLen);
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLen[CL_ORDER[k]], 3);
  i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        bw.bits(clCodes[18], clLen[18]);
        bw.bits(take - 11, 7);
        r -= take;
      }
      if (r >= 3) {
        bw.bits(clCodes[17], clLen[17]);
        bw.bits(r - 3, 3);
      } else {
        for (let k = 0; k < r; k++) bw.bits(clCodes[0], clLen[0]);
      }
    } else {
      bw.bits(clCodes[v], clLen[v]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        bw.bits(clCodes[16], clLen[16]);
        bw.bits(take - 3, 2);
        r -= take;
      }
      for (let k = 0; k < r; k++) bw.bits(clCodes[v], clLen[v]);
    }
    i += run;
  }
}

function writeSymbols(bw: BitWriter, p: Parse, start: number, end: number, llCodes: Uint32Array, llLen: Uint8Array, dCodes: Uint32Array, dLen: Uint8Array): void {
  for (let i = start; i < end; i++) {
    bw.bits(llCodes[p.litlen[i]], llLen[p.litlen[i]]);
    if (p.lens[i] !== 0) {
      const lc = p.litlen[i] - 257;
      bw.bits(p.lens[i] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE_FOR_DIST[p.dists[i]];
      bw.bits(dCodes[dc], dLen[dc]);
      bw.bits(p.dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.bits(llCodes[256], llLen[256]);
}

/** Encode one symbol range as a single DEFLATE block (dynamic or fixed, whichever is smaller). */
function encodeBlock(bw: BitWriter, p: Parse, start: number, end: number, isFinal: boolean): void {
  const { ll, d } = rangeFrequencies(p, start, end);
  const llLen = packageMergeLengths(ll, 15);
  const dLen = packageMergeLengths(d, 15);
  const dyn = dynamicTreeBits(llLen, dLen) + parseDataBitsRange(p, llLen, dLen, start, end);
  const fixed = fixedLengths();
  const fix = parseDataBitsRange(p, fixed.ll, fixed.d, start, end);
  if (fix <= dyn) {
    bw.bits(isFinal ? 1 : 0, 1);
    bw.bits(1, 2);
    const llCodes = codesFromLengths(fixed.ll);
    const dCodes = codesFromLengths(fixed.d);
    writeSymbols(bw, p, start, end, llCodes, fixed.ll, dCodes, fixed.d);
  } else {
    bw.bits(isFinal ? 1 : 0, 1);
    bw.bits(2, 2);
    writeDynamicHeader(bw, llLen, dLen);
    const llCodes = codesFromLengths(llLen);
    const dCodes = codesFromLengths(dLen);
    writeSymbols(bw, p, start, end, llCodes, llLen, dCodes, dLen);
  }
}

/**
 * Split a parse's symbol range into sub-blocks at row-aligned boundaries
 * (~128 KiB of input each), greedily merging neighbours when one tree for both
 * is cheaper than two. Returns symbol-index ranges.
 */
function chooseSplits(p: Parse, rowBytes: number): Array<[number, number]> {
  const rowsPerSplit = Math.max(1, Math.round(131072 / rowBytes));
  const step = rowsPerSplit * rowBytes;
  const n = p.pos[p.size];
  const bounds: number[] = [];
  for (let b = step; b < n; b += step) bounds.push(b);
  const symBounds: number[] = [];
  let s = 0;
  for (const b of bounds) {
    while (s < p.size && p.pos[s] < b) s++;
    if (s > 0 && s < p.size) symBounds.push(s);
  }
  const blocks: Array<[number, number]> = [];
  let prev = 0;
  for (const b of symBounds) {
    if (b > prev) blocks.push([prev, b]);
    prev = b;
  }
  if (prev < p.size) blocks.push([prev, p.size]);
  if (blocks.length === 0) blocks.push([0, p.size]);
  let i = 0;
  while (i + 1 < blocks.length) {
    const [s1, e1] = blocks[i];
    const [s2, e2] = blocks[i + 1];
    if (blockCost(p, s1, e2) <= blockCost(p, s1, e1) + blockCost(p, s2, e2)) {
      blocks.splice(i, 2, [s1, e2]);
    } else {
      i++;
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Top-level DEFLATE: master blocks of at most 1 MiB, optimal parsing with
// iterated trees, block splitting, zlib wrapper.
// ---------------------------------------------------------------------------

const MASTER_BLOCK = 1000000;

const DEBUG = false;

function deflateRaw(data: Uint8Array, rowBytes: number, depth: number, iterations: number): Uint8Array {
  const bw = new BitWriter();
  const rowsPerMaster = Math.max(1, Math.floor(MASTER_BLOCK / rowBytes));
  const masterBytes = rowsPerMaster * rowBytes;
  const masters: Array<[number, number]> = [];
  for (let at = 0; at < data.length; at += masterBytes) {
    masters.push([at, Math.min(data.length, at + masterBytes)]);
  }
  for (let mi = 0; mi < masters.length; mi++) {
    const [from, to] = masters[mi];
    const block = data.subarray(from, to);
    const cache = buildMatchCache(block, depth);
    // Pass 0: greedy parse for initial frequencies.
    const greedy = greedyParse(cache, block);
    let freqs = parseFrequencies(greedy);
    let llLen = packageMergeLengths(freqs.ll, 15);
    let dLen = packageMergeLengths(freqs.d, 15);
    let best = greedy;
    let bestCost = parseDataBits(greedy, llLen, dLen) + dynamicTreeBits(llLen, dLen);
    if (DEBUG) {
      const db = parseDataBits(greedy, llLen, dLen);
      const tb = dynamicTreeBits(llLen, dLen);
      let mx = 0;
      let top = '';
      const order = [...freqs.ll].map((f, s) => [f, s] as [number, number]).sort((a, b) => b[0] - a[0]).slice(0, 5);
      for (const [f, s] of order) top += ` sym${s}:f${f}/len${llLen[s]}`;
      console.error(`master ${mi} n=${block.length} greedy syms=${greedy.size} dataBits=${db} treeBits=${tb} maxLL=${Math.max(...llLen)} top:${top}`);
    }
    let ent = entropyCosts(freqs);
    for (let it = 0; it < iterations; it++) {
      const parsed = optimalParse(cache, block, ent.llEnt, ent.dEnt);
      freqs = parseFrequencies(parsed);
      const ll2 = packageMergeLengths(freqs.ll, 15);
      const d2 = packageMergeLengths(freqs.d, 15);
      const cost = parseDataBits(parsed, ll2, d2) + dynamicTreeBits(ll2, d2);
      if (DEBUG) console.error(`master ${mi} iter ${it} syms=${parsed.size} cost=${Math.round(cost / 8)}B (best ${Math.round(bestCost / 8)}B)`);
      if (cost < bestCost) {
        best = parsed;
        bestCost = cost;
        llLen = ll2;
        dLen = d2;
        ent = entropyCosts(freqs);
      } else {
        break;
      }
    }
    const splits = chooseSplits(best, rowBytes);
    if (DEBUG) console.error(`master ${mi} splits=${splits.length} bestCost=${Math.round(bestCost / 8)}B`);
    for (let si = 0; si < splits.length; si++) {
      const [s, e] = splits[si];
      const isFinal = mi === masters.length - 1 && si === splits.length - 1;
      encodeBlock(bw, best, s, e, isFinal);
    }
  }
  bw.alignByte();
  return bw.bytes;
}

function zlibWrap(raw: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------------------
// Whole image: screen forms/filters, deflate, keep the smallest stream.
// ---------------------------------------------------------------------------

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const { form, data } = screen(rgba, width, height);
  const rowBytes = width * form.bpp + 1;
  const depth = 512;
  const iterations = 2;
  const mine = zlibWrap(deflateRaw(data, rowBytes, depth, iterations), data);
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  const z6 = deflateSync(data, SCREEN);
  let best = mine;
  if (DEBUG) console.error(`streams: mine=${mine.length} z9=${z9.length} z6=${z6.length}`);
  if (z9.length < best.length) best = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  if (z6.length < best.length) best = new Uint8Array(z6.buffer, z6.byteOffset, z6.length);
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', best]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(`${id}: not ${WIDTH}x${HEIGHT}`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
