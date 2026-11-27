// png-squeeze: losslessly squeeze 1280x720 RGBA screenshots into the smallest PNG.
//
// Strategy (all stdlib, Node 22, deterministic, no clock reads):
//   1. Decode the input PNG (any filter, any colour type the checker accepts).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours? one
//      transparent key colour? From that, build candidate forms:
//        - palette (colour type 3, indices ordered by count or by luminance,
//          transparent entries first so tRNS stays short) when <= 256 colours
//        - grey (0) / grey+alpha (4) when every pixel is grey
//        - RGB (2) when opaque or a single transparent key exists (tRNS)
//        - RGBA (6) otherwise
//   3. For each form, try filter choices per row: every fixed filter, the
//      minimum-sum heuristic, the fewest-distinct-pairs heuristic, and a
//      brute-force choice where each row's five filters are weighed by actually
//      deflating the row after the 32 KiB already written (zlib level 4).
//   4. Compress the winning filtered data with zlib level 9 under a few
//      strategies/memLevels and keep the smallest stream.
//   5. Emit only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8, no interlace.
//
// Run: node /bot/main.ts  (env MAKEFUN_INPUT_DIR, MAKEFUN_OUTPUT_DIR)
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Undo one filtered row into `out` (stride bytes), given the previous raw row.
function unfilterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) { out.set(row); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + a) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (row[i] + ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  // type 4 Paeth
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (row[i] + paeth(a, b, c)) & 0xff;
  }
}

// Apply filter `type` to raw row `cur` (given previous raw row `prev`) into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      out[i] = (cur[i] - a) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
  }
}

// Decode a PNG file into { width, height, rgba } (RGBA, 8 bit). Handles colour
// types 0, 2, 3, 4, 6, bit depths 1/2/4/8 for palette/grey, no interlace.
function decodePng(buf) {
  if (buf.length < 8) throw new Error('short file');
  for (let i = 0; i < 8; i++) if (buf[i] !== SIGNATURE[i]) throw new Error('bad signature');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colourType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('colour type ' + colourType);
  const rgba = new Uint8Array(width * height * 4);
  const stride = width * ch;
  const rowBytes = Math.ceil((width * ch * bitDepth) / 8);
  const prev = new Uint8Array(rowBytes);
  const cur = new Uint8Array(rowBytes);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + rowBytes);
    p += rowBytes;
    // Unfilter at the packed-bit level only for bitDepth 8; palette/grey below
    // 8 bits are expanded after unfiltering on packed bytes.
    unfilterRow(f, row, y === 0 ? null : prev, bitDepth === 8 ? ch : 1, cur);
    prev.set(cur);
    expandRow(cur, y, width, bitDepth, colourType, plte, trns, rgba);
  }
  return { width, height, rgba };
}

// Expand one unfiltered packed row into RGBA.
function expandRow(packed, y, width, bitDepth, colourType, plte, trns, rgba) {
  const base = y * width * 4;
  if (bitDepth === 8) {
    if (colourType === 6) {
      rgba.set(packed.subarray(0, width * 4), base);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = base; x < width; x++, s += 3, d += 4) {
        rgba[d] = packed[s]; rgba[d + 1] = packed[s + 1]; rgba[d + 2] = packed[s + 2]; rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = base; x < width; x++, d += 4) {
        const g = packed[x];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
        rgba[d + 3] = trns && trns.length >= 2 ? (g === trns[1] ? 0 : 255) : 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = base; x < width; x++, s += 2, d += 4) {
        const g = packed[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = packed[s + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0, d = base; x < width; x++, d += 4) {
        const i = packed[x];
        rgba[d] = plte[i * 3]; rgba[d + 1] = plte[i * 3 + 1]; rgba[d + 2] = plte[i * 3 + 2];
        rgba[d + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
    return;
  }
  // Sub-byte depths (palette or grey only).
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  for (let x = 0; x < width; x++) {
    const byte = packed[(x / perByte) | 0];
    const shift = 8 - bitDepth * ((x % perByte) + 1);
    const v = (byte >> shift) & mask;
    const d = base + x * 4;
    if (colourType === 3) {
      rgba[d] = plte[v * 3]; rgba[d + 1] = plte[v * 3 + 1]; rgba[d + 2] = plte[v * 3 + 2];
      rgba[d + 3] = trns && v < trns.length ? trns[v] : 255;
    } else {
      const g = bitDepth === 1 ? v * 255 : bitDepth === 2 ? v * 85 : v * 17;
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = trns && trns.length >= 2 ? (g === trns[1] ? 0 : 255) : 255;
    }
  }
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS: every pixel is
// opaque or that exact value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// 0..4, or 'minsum' / 'pairs' / 'brute' adaptive per row.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- compression
// Screen a candidate's filtered data with one cheap zlib level-6 run; the
// winner is re-compressed at level 9 under several settings below. Screening
// at level 6 (not level 9) keeps the whole set inside the 60 s wall.
function screenZlib(data) {
  return deflateSync(data, { level: 6, memLevel: 8 });
}

// Compress filtered data with zlib level 9 under several settings; keep the
// smallest stream. Returns { bytes, zlib }.
function bestZlib(data) {
  const variants = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_RLE },
    { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
  ];
  let best = null;
  for (const opt of variants) {
    const z = deflateSync(data, opt);
    if (best === null || z.length < best.zlib.length) best = { zlib: z };
  }
  return best;
}

function ihdrOf(width, height, colourType) {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  b[8] = 8; b[9] = colourType; b[10] = 0; b[11] = 0; b[12] = 0;
  return b;
}

function squeezePng(rgba, width, height) {
  // Screen every (form, filter choice) once at zlib level 6; keep the winner.
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length)
      + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = screenZlib(data);
      const bytes = z.length + chunks + 12 + 13 + 12; // IDAT + IHDR + IEND
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  // Re-compress only the winner at level 9 under several settings.
  const { zlib } = bestZlib(best.data);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezePng(image.rgba, image.width, image.height));
}
