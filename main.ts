// png-squeeze: a lossless PNG re-encoder that squeezes 1280x720 screenshots into
// the smallest PNG it can, in one deterministic run over a set of 8 instances.
//
// Pipeline per instance:
//   1. decode the stored RGBA PNG from /input/<id>/image.png,
//   2. analyse the pixels (opaque? grey? at most 256 colours? one transparent key?),
//   3. try every lossless colour form (palette by count / by luminance, grey,
//      grey+alpha, RGB, RGBA, plus a tRNS key where one transparent value fits),
//      each with every filter strategy (fixed 0..4, minimum-sum, per-row brute
//      force weighed by zlib), and keep the smallest by zlib level 6,
//   4. build a banded-filter variant of the winning form (16-row bands, each
//      band its own best filter by zlib level 6 with the 32 KiB before it as
//      dictionary), then compress the best few candidates with a hand-written
//      LZ77 + dynamic Huffman deflate (hash chains, lazy matching,
//      package-merge length-limited codes) and with zlib level 9 (default and
//      filtered strategies), keeping the smallest stream that round-trips,
//   5. write /output/<id>/image.png (IHDR, PLTE/tRNS when used, one IDAT, IEND).
//
// Everything is fixed-work: no wall clock, no randomness, no network, no files
// outside /bot, /input, /output, /tmp, so two executions write identical bytes.
// Node 22, standard library only (node:fs, node:path, node:zlib).
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib), chunk assembly.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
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

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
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
// PNG decoding to RGBA (8-bit, non-interlaced; colour types 0, 2, 3, 4, 6).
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

function unfilterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const n = cur.length;
  if (type === 0) return;
  if (type === 1) {
    for (let i = bpp; i < n; i++) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
  } else if (type === 2) {
    if (prev !== null) for (let i = 0; i < n; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev !== null ? prev[i] : 0;
      cur[i] = (cur[i] + ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev !== null ? prev[i] : 0;
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      cur[i] = (cur[i] + paeth(a, b, c)) & 0xff;
    }
  }
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG (depth/interlace)');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const stream = new Uint8Array(idatLen);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(stream);
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(raw[y * (stride + 1)], row, prev, bpp);
    samples.set(row, y * stride);
    prev = row;
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // colour type 3: palette (+ tRNS)
    if (palette === null) throw new Error('palette PNG without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = palette[idx];
      rgba[d + 1] = palette[idx + 1];
      rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  // tRNS key for grey / RGB inputs (a single transparent sample value).
  if (trns !== null && (colourType === 0 || colourType === 2)) {
    if (colourType === 0) {
      const key = (trns[0] << 8) | trns[1];
      for (let i = 0, d = 0; i < n; i++, d += 4) if (rgba[d] === key) rgba[d + 3] = 0;
    } else {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG filters (forward) and the minimum-sum heuristic.
// ---------------------------------------------------------------------------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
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

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? colours (at most 256)? one transparent key?
// ---------------------------------------------------------------------------
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  key: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [key, count] of counts) {
    colours.push({
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      key,
      count,
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) the image may key by tRNS instead
// of an alpha channel: every non-opaque pixel is alpha 0 of that exact value,
// and no opaque pixel shares the value. -1 when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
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

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  // Filter strategies this form is screened with: fixed types, 'minsum', 'brute'.
  strategies: (number | 'minsum' | 'brute')[];
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key) as number;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    strategies: order === 'count' ? [0] : [0, 'minsum', 'brute'],
  };
}

// Every lossless form the image can take, mirroring the contest's own screen:
// a palette when it holds at most 256 colours (then no RGB/RGBA form, unless
// it is also grey), else grey / grey+alpha / RGB / RGBA, with a tRNS key where
// one transparent value fits.
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    strategies: [0, 1, 2, 4, 'minsum', 'brute'],
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// Filter screening: for one form, build the filtered bytes of every strategy
// (the five filter rows of each row are computed once and shared), weigh each
// with zlib level 1, and keep the smallest. 'brute' picks, per row, the filter
// whose row compresses smallest by zlib level 4 after the 32 KiB before it.
// ---------------------------------------------------------------------------
const BRUTE_CONTEXT = 32768;

interface Screened {
  form: Form;
  data: Uint8Array;
  bytes: number;
}

// Every strategy of one form, weighed with zlib level 6 (the contest's own
// screening level: level 1 misranks strategies against the final compressor),
// smallest first.
function screenForm(form: Form, width: number, height: number): Screened[] {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const wantFixed = form.strategies.filter((s) => typeof s === 'number') as number[];
  const wantMinSum = form.strategies.includes('minsum');
  const wantBrute = form.strategies.includes('brute');

  const bufs = new Map<number | 'minsum' | 'brute', Uint8Array>();
  for (const t of wantFixed) bufs.set(t, new Uint8Array(size));
  if (wantMinSum) bufs.set('minsum', new Uint8Array(size));
  if (wantBrute) bufs.set('brute', new Uint8Array(size));

  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));

  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trials[t]);
    for (const t of wantFixed) {
      const buf = bufs.get(t) as Uint8Array;
      buf[at] = t;
      buf.set(trials[t], at + 1);
    }
    if (wantMinSum) {
      let bestT = 0;
      let bestS = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trials[t]);
        if (s < bestS) {
          bestS = s;
          bestT = t;
        }
      }
      const buf = bufs.get('minsum') as Uint8Array;
      buf[at] = bestT;
      buf.set(trials[bestT], at + 1);
    }
    if (wantBrute) {
      const buf = bufs.get('brute') as Uint8Array;
      const before = buf.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let bestT = 0;
      let bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        const trial = new Uint8Array(rowLen);
        trial[0] = t;
        trial.set(trials[t], 1);
        const len = deflateSync(trial, {
          level: 4,
          memLevel: 9,
          ...(before.length === 0 ? {} : { dictionary: before }),
        }).length;
        if (len < bestLen) {
          bestLen = len;
          bestT = t;
        }
      }
      buf[at] = bestT;
      buf.set(trials[bestT], at + 1);
    }
  }

  const chunks = chunkBytes(form);
  const out: Screened[] = [];
  for (const [strategy, data] of bufs) {
    out.push({ form, data, bytes: deflateSync(data, { level: 6 }).length + chunks });
  }
  out.sort((a, b) => a.bytes - b.bytes);
  return out;
}

// ---------------------------------------------------------------------------
// Hand-written deflate: LZ77 tokeniser (hash chains, lazy matching) + dynamic
// Huffman blocks (package-merge length-limited codes, canonical assignment).
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSym(len: number): number {
  if (len === 258) return 285;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

function distSym(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Length-limited Huffman code lengths by the package-merge algorithm
// (Larmore & Przytycka): lengths are the counts of each symbol in the final
// packaged list, at most maxLen, and form a complete prefix code.
function huffmanLengths(freqs: number[], maxLen: number): Uint8Array {
  const n = freqs.length;
  const out = new Uint8Array(n);
  const items: { sym: number; f: number }[] = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) items.push({ sym: s, f: freqs[s] });
  if (items.length === 0) return out;
  if (items.length === 1) {
    out[items[0].sym] = 1;
    return out;
  }
  items.sort((a, b) => a.f - b.f || a.sym - b.sym);
  const m = items.length;
  const limit = 2 * m - 2;
  interface Pkg {
    syms: number[];
    f: number;
  }
  const lists: Pkg[][] = [items.map((it) => ({ syms: [it.sym], f: it.f }))];
  for (let lvl = 1; lvl < maxLen; lvl++) {
    const prev = lists[lvl - 1];
    const packaged: Pkg[] = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packaged.push({ syms: prev[j].syms.concat(prev[j + 1].syms), f: prev[j].f + prev[j + 1].f });
    }
    const single = lists[0];
    const merged: Pkg[] = [];
    let i = 0;
    let j = 0;
    while (merged.length < limit && (i < packaged.length || j < single.length)) {
      if (j >= single.length || (i < packaged.length && packaged[i].f <= single[j].f)) merged.push(packaged[i++]);
      else merged.push(single[j++]);
    }
    lists.push(merged);
  }
  for (const pkg of lists[maxLen - 1]) for (const s of pkg.syms) out[s]++;
  return out;
}

// Canonical Huffman codes from lengths: { codes, lens }; codes are stored
// MSB-first as integers and must be bit-reversed when written LSB-first.
function canonicalCodes(lengths: Uint8Array): { codes: Uint32Array; lens: Uint8Array } {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) codes[s] = nextCode[l]++;
  }
  return { codes, lens: lengths };
}

// Kraft sum == 1 (complete code) checked in integers: sum 2^(top-len) == 2^top.
function kraftComplete(lengths: Uint8Array, top: number): boolean {
  let sum = 0;
  for (const l of lengths) {
    if (l === 0) continue;
    if (l > top) return false;
    sum += 1 << (top - l);
  }
  return sum === 1 << top;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(64, capacity));
  }
  ensure(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.writeBits(reverseBits(code, len), len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  finish(): Uint8Array {
    this.alignByte();
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// LZ77 tokeniser: hash chains over 3-byte sequences, lazy matching.
// Tokens: parallel arrays; literal = byte 0..255 with dist 0, match = length
// with dist > 0. Fixed work budget (chain walk, nice length), no clock.
// ---------------------------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 8192;
const NICE_LEN = 258;
const MAX_MATCH = 258;
const WINDOW = 32768;
const BLOCK_BYTES = 262144;
const BAND_ROWS = 16;

function hashAt(data: Uint8Array, p: number): number {
  const v = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
  return (Math.imul(v, 2654435761) >>> 17) & 0x7fff;
}

interface Tokens {
  sym: number[]; // literal byte, or match length
  dist: number[]; // 0 for literals
}

function tokenize(data: Uint8Array): Tokens {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const sym: number[] = [];
  const dist: number[] = [];
  const insert = (p: number): void => {
    if (p + 3 > n) return;
    const h = hashAt(data, p);
    prev[p] = head[h];
    head[h] = p;
  };
  const matchLen = (cand: number, pos: number, maxLen: number): number => {
    let len = 0;
    while (len < maxLen && data[cand + len] === data[pos + len]) len++;
    return len;
  };

  let pos = 0;
  let prevLen = 0;
  let prevDist = 0;
  let havePrev = false;
  while (pos < n) {
    let curLen = 0;
    let curDist = 0;
    if (pos + 3 <= n) {
      const h = hashAt(data, pos);
      let cand = head[h];
      let chain = 0;
      let best = 0;
      let bestD = 0;
      const maxLen = Math.min(MAX_MATCH, n - pos);
      while (cand >= 0 && chain < MAX_CHAIN) {
        const d = pos - cand;
        if (d > WINDOW) break;
        if (best === 0 || data[cand + best] === data[pos + best]) {
          const len = matchLen(cand, pos, maxLen);
          if (len > best) {
            best = len;
            bestD = d;
            if (len >= NICE_LEN) break;
          }
        }
        cand = prev[cand];
        chain++;
      }
      curLen = best;
      curDist = bestD;
      prev[pos] = head[h];
      head[h] = pos;
    }
    if (havePrev && prevLen >= 3 && curLen <= prevLen) {
      sym.push(prevLen);
      dist.push(prevDist);
      for (let k = 1; k <= prevLen - 2; k++) insert(pos + k);
      pos += prevLen - 1;
      havePrev = false;
      prevLen = 0;
    } else {
      if (havePrev) {
        sym.push(data[pos - 1]);
        dist.push(0);
      }
      prevLen = curLen;
      prevDist = curDist;
      havePrev = true;
      pos++;
    }
  }
  if (havePrev) {
    sym.push(data[n - 1]);
    dist.push(0);
  }
  return { sym, dist };
}

// Fixed-Huffman code lengths (RFC 1951).
const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let s = 0; s < 288; s++) a[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// RLE-encode a code-length sequence for a dynamic block header.
function rleLengths(lens: number[]): { syms: number[]; extras: number[] } {
  const syms: number[] = [];
  const extras: number[] = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const c = Math.min(r, 138);
        syms.push(18);
        extras.push(c - 11);
        r -= c;
      }
      if (r >= 3) {
        syms.push(17);
        extras.push(r - 3);
        r = 0;
      }
      while (r > 0) {
        syms.push(0);
        extras.push(0);
        r--;
      }
    } else {
      syms.push(v);
      extras.push(0);
      let r = run - 1;
      while (r >= 3) {
        const c = Math.min(r, 6);
        syms.push(16);
        extras.push(c - 3);
        r -= c;
      }
      while (r > 0) {
        syms.push(v);
        extras.push(0);
        r--;
      }
    }
    i += run;
  }
  return { syms, extras };
}

// A complete prefix code needs at least two symbols: where an alphabet holds
// exactly one, give a second (never emitted) symbol length 1 as well.
function ensureTwoSymbols(lengths: Uint8Array): void {
  let count = 0;
  let firstZero = -1;
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) count++;
    else if (firstZero < 0) firstZero = s;
  }
  if (count === 1 && firstZero >= 0) lengths[firstZero] = 1;
}

interface BlockPlan {
  litLens: Uint8Array;
  distLens: Uint8Array;
  litCodes: Uint32Array;
  distCodes: Uint32Array;
  clLens: Uint8Array;
  clCodes: Uint32Array;
  rleSyms: number[];
  rleExtras: number[];
  hlit: number;
  hdist: number;
  hclen: number;
  dynamicBits: number;
  fixedBits: number;
}

function planBlock(toks: Tokens, from: number, to: number): BlockPlan | null {
  const litFreq = new Array<number>(286).fill(0);
  const distFreq = new Array<number>(30).fill(0);
  let matches = 0;
  for (let i = from; i < to; i++) {
    const d = toks.dist[i];
    if (d === 0) litFreq[toks.sym[i]]++;
    else {
      litFreq[lenSym(toks.sym[i])]++;
      distFreq[distSym(d)]++;
      matches++;
    }
  }
  litFreq[256]++;
  // Fixed-block cost (header 3 bits + data + end block, no extra bits counted
  // separately here: they are added below in both costs the same way).
  let extraBits = 0;
  for (let i = from; i < to; i++) {
    const d = toks.dist[i];
    if (d !== 0) {
      extraBits += LEN_EXTRA[lenSym(toks.sym[i]) - 257] + DIST_EXTRA[distSym(d)];
    }
  }
  let fixedBits = 3 + extraBits;
  for (let s = 0; s < 286; s++) fixedBits += litFreq[s] * FIXED_LIT_LEN[s];
  for (let s = 0; s < 30; s++) fixedBits += distFreq[s] * 5;

  if (matches === 0) {
    return {
      litLens: FIXED_LIT_LEN,
      distLens: FIXED_DIST_LEN,
      litCodes: canonicalCodes(FIXED_LIT_LEN).codes,
      distCodes: canonicalCodes(FIXED_DIST_LEN).codes,
      clLens: new Uint8Array(19),
      clCodes: new Uint32Array(19),
      rleSyms: [],
      rleExtras: [],
      hlit: 0,
      hdist: 0,
      hclen: 0,
      dynamicBits: Infinity,
      fixedBits,
    };
  }

  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  ensureTwoSymbols(litLens);
  ensureTwoSymbols(distLens);
  if (!kraftComplete(litLens, 15) || !kraftComplete(distLens, 15)) return null;

  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens: number[] = [];
  for (let s = 0; s < hlit; s++) allLens.push(litLens[s]);
  for (let s = 0; s < hdist; s++) allLens.push(distLens[s]);
  const { syms: rleSyms, extras: rleExtras } = rleLengths(allLens);
  const clFreq = new Array<number>(19).fill(0);
  for (const s of rleSyms) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  ensureTwoSymbols(clLens);
  if (!kraftComplete(clLens, 7)) return null;
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;

  let dynamicBits = 3 + 5 + 5 + 4 + 3 * hclen + extraBits;
  for (let s = 0; s < rleSyms.length; s++) {
    dynamicBits += clLens[rleSyms[s]] + (rleSyms[s] === 16 ? 2 : rleSyms[s] === 17 ? 3 : rleSyms[s] === 18 ? 7 : 0);
  }
  for (let s = 0; s < 286; s++) dynamicBits += litFreq[s] * litLens[s];
  for (let s = 0; s < 30; s++) dynamicBits += distFreq[s] * distLens[s];

  return {
    litLens,
    distLens,
    litCodes: canonicalCodes(litLens).codes,
    distCodes: canonicalCodes(distLens).codes,
    clLens,
    clCodes: canonicalCodes(clLens).codes,
    rleSyms,
    rleExtras,
    hlit,
    hdist,
    hclen,
    dynamicBits,
    fixedBits,
  };
}

function emitBlock(w: BitWriter, toks: Tokens, from: number, to: number, plan: BlockPlan, last: boolean): void {
  const useDynamic = plan.dynamicBits < plan.fixedBits;
  if (useDynamic) {
    w.writeBits(last ? 1 : 0, 1);
    w.writeBits(2, 2);
    w.writeBits(plan.hlit - 257, 5);
    w.writeBits(plan.hdist - 1, 5);
    w.writeBits(plan.hclen - 4, 4);
    for (let i = 0; i < plan.hclen; i++) w.writeBits(plan.clLens[CL_ORDER[i]], 3);
    for (let i = 0; i < plan.rleSyms.length; i++) {
      const s = plan.rleSyms[i];
      w.writeCode(plan.clCodes[s], plan.clLens[s]);
      if (s === 16) w.writeBits(plan.rleExtras[i], 2);
      else if (s === 17) w.writeBits(plan.rleExtras[i], 3);
      else if (s === 18) w.writeBits(plan.rleExtras[i], 7);
    }
  } else {
    w.writeBits(last ? 1 : 0, 1);
    w.writeBits(1, 2);
  }
  const litCodes = useDynamic ? plan.litCodes : canonicalCodes(FIXED_LIT_LEN).codes;
  const distCodes = useDynamic ? plan.distCodes : canonicalCodes(FIXED_DIST_LEN).codes;
  const litLens = useDynamic ? plan.litLens : FIXED_LIT_LEN;
  const distLens = useDynamic ? plan.distLens : FIXED_DIST_LEN;
  for (let i = from; i < to; i++) {
    const d = toks.dist[i];
    if (d === 0) {
      const s = toks.sym[i];
      w.writeCode(litCodes[s], litLens[s]);
    } else {
      const len = toks.sym[i];
      const ls = lenSym(len);
      w.writeCode(litCodes[ls], litLens[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le) w.writeBits(len - LEN_BASE[ls - 257], le);
      const ds = distSym(d);
      w.writeCode(distCodes[ds], distLens[ds]);
      const de = DIST_EXTRA[ds];
      if (de) w.writeBits(d - DIST_BASE[ds], de);
    }
  }
  w.writeCode(litCodes[256], litLens[256]);
}

// A zlib stream of `data` with the custom deflate, or null when anything
// about the plan is unusable (the caller falls back to zlib level 9).
function deflateCustom(data: Uint8Array): Uint8Array | null {
  if (data.length === 0) return null;
  const toks = tokenize(data);
  // Split tokens into blocks of about BLOCK_BYTES of covered input.
  const bounds: [number, number][] = [];
  let start = 0;
  let covered = 0;
  for (let i = 0; i < toks.sym.length; i++) {
    covered += toks.dist[i] === 0 ? 1 : toks.sym[i];
    if (covered >= BLOCK_BYTES) {
      bounds.push([start, i + 1]);
      start = i + 1;
      covered = 0;
    }
  }
  if (start < toks.sym.length) bounds.push([start, toks.sym.length]);

  const w = new BitWriter(data.length + 1024);
  w.writeBits(0x78, 8);
  w.writeBits(0x9c, 8);
  for (let b = 0; b < bounds.length; b++) {
    const [from, to] = bounds[b];
    const plan = planBlock(toks, from, to);
    if (plan === null) return null;
    emitBlock(w, toks, from, to, plan, b === bounds.length - 1);
  }
  const body = w.finish();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  const view = new DataView(out.buffer);
  view.setUint32(body.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------------------
// Whole-set driver: screen every form, compress the winner (custom deflate
// when it beats zlib level 9 and survives a round-trip check), write the PNG.
// ---------------------------------------------------------------------------
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // Screen every form; keep the best strategy of each, and any other within
  // 3% of the best (level 6 can still misrank against the final compressor).
  const candidates: Screened[] = [];
  for (const form of formsOf(rgba)) candidates.push(...screenForm(form, width, height));
  candidates.sort((a, b) => a.bytes - b.bytes);
  // Banded filters for the winning form only, and only for multi-byte pixels:
  // on palette and grey images the global best is already unfiltered, and
  // banding never wins there. Its regions want different filters, and
  // screening the banded build costs one more pass.
  if (candidates[0].form.bpp >= 3) {
    const bandedData = bandedForm(candidates[0].form, width, height);
    const bandedBytes =
      deflateSync(bandedData, { level: 6 }).length + chunkBytes(candidates[0].form);
    candidates.push({ form: candidates[0].form, data: bandedData, bytes: bandedBytes });
    candidates.sort((a, b) => a.bytes - b.bytes);
  }
  const tried = candidates.filter((c) => c.bytes <= candidates[0].bytes * 1.03);

  let winner: Screened | null = null;
  let stream: Uint8Array | null = null;
  let winnerBytes = Infinity;
  for (let ci = 0; ci < tried.length; ci++) {
    const cand = tried[ci];
    const chunks = chunkBytes(cand.form);
    const zlib0 = deflateSync(cand.data, { level: 9, strategy: 0 });
    const zlib1 = deflateSync(cand.data, { level: 9, strategy: 1 });
    let bestStream: Uint8Array = zlib0.length <= zlib1.length ? zlib0 : zlib1;
    // The custom deflate is the slowest step: run it on the level-6 winner
    // only; the other candidates are weighed by zlib level 9 alone.
    if (ci === 0) {
      const custom = deflateCustom(cand.data);
      if (custom !== null && custom.length < bestStream.length) {
        try {
          const back = inflateSync(custom);
          if (back.length === cand.data.length && Buffer.from(back).equals(Buffer.from(cand.data))) {
            bestStream = custom;
          }
        } catch {
          // Custom stream did not round-trip: keep zlib level 9.
        }
      }
    }
    const total = bestStream.length + chunks;
    if (total < winnerBytes) {
      winnerBytes = total;
      winner = cand;
      stream = bestStream;
    }
  }
  const screened = winner as Screened;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, screened.form.colourType)]];
  if (screened.form.plte !== null) chunks.push(['PLTE', screened.form.plte]);
  if (screened.form.trns !== null) chunks.push(['tRNS', screened.form.trns]);
  chunks.push(['IDAT', stream as Uint8Array]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const file = join(INPUT_DIR, id, 'image.png');
  let fileBytes: Buffer;
  try {
    fileBytes = readFileSync(file);
  } catch {
    continue;
  }
  const { width, height, rgba } = decodePng(new Uint8Array(fileBytes));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(rgba, width, height));
}

// ---------------------------------------------------------------------------
// Banded filter choice: rows in bands of 16 share one strategy, picked per
// band by zlib level 6 with the 32 KiB before the band as dictionary. Regions
// of a screenshot (flat UI, text, gradients, photo patches) want different
// filters, and a band is wide enough that the choice is stable while narrow
// enough to follow the regions. Candidates per band: fixed 0, 1, 2, 4 and
// minimum-sum (per-row inside the band).
// ---------------------------------------------------------------------------

function bandedForm(form: Form, width: number, height: number): Uint8Array {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const out = new Uint8Array(height * rowLen);
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const candNames = [0, 1, 2, 4, 'minsum'] as const;
  for (let b0 = 0; b0 < height; b0 += BAND_ROWS) {
    const b1 = Math.min(height, b0 + BAND_ROWS);
    const nrows = b1 - b0;
    const cands = new Map<number | 'minsum', Uint8Array>();
    for (const name of candNames) cands.set(name, new Uint8Array(nrows * rowLen));
    for (let y = b0; y < b1; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = (y - b0) * rowLen;
      for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trials[t]);
      for (const t of [0, 1, 2, 4]) {
        const b = cands.get(t) as Uint8Array;
        b[at] = t;
        b.set(trials[t], at + 1);
      }
      let bestT = 0;
      let bestS = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trials[t]);
        if (s < bestS) {
          bestS = s;
          bestT = t;
        }
      }
      const bm = cands.get('minsum') as Uint8Array;
      bm[at] = bestT;
      bm.set(trials[bestT], at + 1);
    }
    const dict = out.subarray(Math.max(0, b0 * rowLen - BRUTE_CONTEXT), b0 * rowLen);
    let bestName: number | 'minsum' = 0;
    let bestLen = Infinity;
    for (const [name, data] of cands) {
      const len = deflateSync(data, {
        level: 6,
        ...(dict.length === 0 ? {} : { dictionary: dict }),
      }).length;
      if (len < bestLen) {
        bestLen = len;
        bestName = name;
      }
    }
    out.set(cands.get(bestName) as Uint8Array, b0 * rowLen);
  }
  return out;
}
