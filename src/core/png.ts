import zlib from "node:zlib";
import { VibecodeError, errorMessage } from "./errors.js";
import type { ImageDimensions, RgbaImage } from "./types.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_CHUNK_LEN = 0x7fffffff;
const MAX_PNG_DIMENSION = 32768;
const MAX_PNG_PIXELS = 64 * 1024 * 1024; // 64 MP cap (~256 MB RGBA) to prevent OOM/decompression bombs

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function crc32(buf: Buffer | Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readUInt32(buf: Buffer | Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeUInt32(buf: Buffer | Uint8Array, off: number, value: number): void {
  buf[off] = (value >>> 24) & 0xff;
  buf[off + 1] = (value >>> 16) & 0xff;
  buf[off + 2] = (value >>> 8) & 0xff;
  buf[off + 3] = value & 0xff;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function channelsFor(colorType: number): number {
  switch (colorType) {
    case 0: return 1;
    case 2: return 3;
    case 3: return 1;
    case 4: return 2;
    case 6: return 4;
    default: throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported PNG color type ${colorType}`);
  }
}

export function decodePng(buffer: Buffer | Uint8Array): RgbaImage {
  const buf = toBuffer(buffer);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "Not a PNG file (bad signature)");
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = readUInt32(buf, off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (len > MAX_PNG_CHUNK_LEN || dataEnd + 4 > buf.length) {
      throw new VibecodeError("UNSUPPORTED_FORMAT", "Truncated or oversized PNG chunk");
    }
    const expectedCrc = readUInt32(buf, dataEnd);
    const actualCrc = crc32(buf.subarray(off + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new VibecodeError(
        "UNSUPPORTED_FORMAT",
        `Corrupt PNG chunk CRC in ${type} (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`
      );
    }
    const data = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (data.length !== 13) {
        throw new VibecodeError("UNSUPPORTED_FORMAT", `Invalid PNG IHDR chunk length ${data.length}`);
      }
      sawIhdr = true;
      width = readUInt32(data, 0);
      height = readUInt32(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new VibecodeError(
          "UNSUPPORTED_FORMAT",
          `Unsupported PNG compression/filter method (${compression}/${filterMethod})`
        );
      }
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    off = dataEnd + 4;
  }

  if (!sawIend && off < buf.length) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "Truncated PNG chunk header");
  }
  if (!sawIhdr || !width || !height) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "PNG missing IHDR or has zero dimensions");
  }
  if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width * height > MAX_PNG_PIXELS) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `PNG dimensions ${width}x${height} exceed maximum supported size`);
  }
  if (bitDepth !== 8) throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported PNG bit depth ${bitDepth} (only 8-bit supported)`);
  if (interlace !== 0) throw new VibecodeError("UNSUPPORTED_FORMAT", "Interlaced PNG is not supported; convert to non-interlaced");
  const channels = channelsFor(colorType);
  if (colorType === 3 && !palette) throw new VibecodeError("UNSUPPORTED_FORMAT", "Indexed PNG missing PLTE");
  if (idat.length === 0) throw new VibecodeError("UNSUPPORTED_FORMAT", "PNG missing IDAT chunk");

  const rowLen = width * channels;
  const expected = (rowLen + 1) * height;

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1024 });
  } catch (err: unknown) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", `Failed to inflate PNG data: ${errorMessage(err)}`);
  }

  if (raw.length < expected) throw new VibecodeError("UNSUPPORTED_FORMAT", "PNG pixel data is truncated");

  const pixels = new Uint8Array(height * rowLen);
  let srcOff = 0;
  let prev = new Uint8Array(rowLen);
  for (let y = 0; y < height; y++) {
    const filter = raw[srcOff++];
    const rowStart = y * rowLen;
    for (let i = 0; i < rowLen; i++) {
      const rawByte = raw[srcOff + i];
      const left = i >= channels ? pixels[rowStart + i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      let value: number;
      switch (filter) {
        case 0: value = rawByte; break;
        case 1: value = rawByte + left; break;
        case 2: value = rawByte + up; break;
        case 3: value = rawByte + ((left + up) >> 1); break;
        case 4: value = rawByte + paeth(left, up, upLeft); break;
        default: throw new VibecodeError("UNSUPPORTED_FORMAT", `Unsupported PNG filter ${filter}`);
      }
      pixels[rowStart + i] = value & 0xff;
    }
    prev = pixels.subarray(rowStart, rowStart + rowLen);
    srcOff += rowLen;
  }

  // Convert to RGBA
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++) {
    const s = i * channels;
    if (colorType === 0) {
      const g = pixels[s];
      data[p++] = g; data[p++] = g; data[p++] = g; data[p++] = 255;
    } else if (colorType === 2) {
      data[p++] = pixels[s]; data[p++] = pixels[s + 1]; data[p++] = pixels[s + 2]; data[p++] = 255;
    } else if (colorType === 3 && palette) {
      const idx = pixels[s];
      const pr = palette[idx * 3] ?? 0;
      const pg = palette[idx * 3 + 1] ?? 0;
      const pb = palette[idx * 3 + 2] ?? 0;
      data[p++] = pr; data[p++] = pg; data[p++] = pb; data[p++] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colorType === 4) {
      const g = pixels[s];
      data[p++] = g; data[p++] = g; data[p++] = g; data[p++] = pixels[s + 1];
    } else {
      data[p++] = pixels[s]; data[p++] = pixels[s + 1]; data[p++] = pixels[s + 2]; data[p++] = pixels[s + 3];
    }
  }

  return { width, height, data };
}

function buildChunk(type: string, data: Buffer | Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const dataBuf = toBuffer(data);
  const out = Buffer.alloc(12 + dataBuf.length);
  writeUInt32(out, 0, dataBuf.length);
  typeBuf.copy(out, 4);
  dataBuf.copy(out, 8);
  const crc = crc32(Buffer.concat([typeBuf, dataBuf]));
  writeUInt32(out, 8 + dataBuf.length, crc);
  return out;
}

export function encodePng({ width, height, data }: RgbaImage): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "encodePng requires positive integer width/height");
  }
  if (!data || data.length < width * height * 4) {
    throw new VibecodeError("UNSUPPORTED_FORMAT", "encodePng requires RGBA data of width*height*4 bytes");
  }
  const rowLen = width * 4;
  const raw = Buffer.alloc((rowLen + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (rowLen + 1)] = 0;
    raw.set(data.subarray(y * rowLen, y * rowLen + rowLen), y * (rowLen + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  writeUInt32(ihdr, 0, width);
  writeUInt32(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIG,
    buildChunk("IHDR", ihdr),
    buildChunk("IDAT", compressed),
    buildChunk("IEND", Buffer.alloc(0))
  ]);
}

export function readImageDimensions(buffer: Buffer | Uint8Array): ImageDimensions | null {
  const buf = toBuffer(buffer);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    if (buf.length < 24) return null;
    if (buf.toString("ascii", 12, 16) !== "IHDR" || readUInt32(buf, 8) < 13) return null;
    const width = readUInt32(buf, 16);
    const height = readUInt32(buf, 20);
    if (!width || !height) return null;
    return { format: "png", width, height };
  }
  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      let marker = buf[off + 1];
      while (marker === 0xff && off + 2 < buf.length) { off++; marker = buf[off + 1]; }
      if (marker === 0xff) break;
      if (marker === 0xd8 || marker === 0xd9) { off += 2; continue; }
      if (marker >= 0xd0 && marker <= 0xd7) { off += 2; continue; }
      if (off + 4 > buf.length) break;
      const len = buf.readUInt16BE(off + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (off + 9 > buf.length) break;
        const height = buf.readUInt16BE(off + 5);
        const width = buf.readUInt16BE(off + 7);
        return { format: "jpeg", width, height };
      }
      off += 2 + len;
    }
    return null;
  }
  // WebP
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: "webp", width, height };
    }
    if (kind === "VP8 ") {
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { format: "webp", width, height };
    }
    if (kind === "VP8L") {
      if (buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { format: "webp", width, height };
    }
    return null;
  }
  return null;
}

export { PNG_SIG, crc32 };
