import { crc32, deflateSync, inflateSync } from 'node:zlib';

export const MAX_PNG_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PNG_PIXELS = 16_777_216;
const MAX_INFLATED_BYTES = 64 * 1024 * 1024 + 65_536;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return out;
}

/** Encode an RGBA byte buffer deterministically as an 8-bit RGBA PNG without external deps. */
export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError(`Invalid PNG dimensions ${width}x${height}.`);
  }
  if (rgba.byteLength < width * height * 4) {
    throw new RangeError('RGBA buffer is smaller than width * height * 4.');
  }
  const header = Buffer.allocUnsafe(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit depth
  header[9] = 6; // RGBA
  header[10] = 0; // deflate
  header[11] = 0; // standard filter
  header[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // Filter None
    const src = y * stride;
    raw.set(rgba.subarray(src, src + stride), dst + 1);
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', header),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a local 8-bit non-interlaced PNG to RGBA completely offline.
 * Enforces `maxInputPixels` directly from IHDR BEFORE allocating decoded pixel buffers.
 */
export function decodePngToRgbaBounded(
  input: Uint8Array,
  maxInputPixels: number,
): DecodedPngRgba {
  const bytes = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (
    bytes.length < 45 ||
    bytes.length > MAX_PNG_INPUT_BYTES ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new RangeError('Invalid or oversize PNG header.');
  }
  const ihdrOffset = PNG_SIGNATURE.length;
  if (
    bytes.readUInt32BE(ihdrOffset) !== 13 ||
    bytes.toString('ascii', ihdrOffset + 4, ihdrOffset + 8) !== 'IHDR'
  ) {
    throw new RangeError('PNG IHDR chunk is missing or malformed.');
  }
  const ihdrCrcOffset = ihdrOffset + 8 + 13;
  if ((crc32(bytes.subarray(ihdrOffset + 4, ihdrCrcOffset)) >>> 0) !== bytes.readUInt32BE(ihdrCrcOffset)) {
    throw new RangeError('PNG IHDR CRC mismatch.');
  }

  const header = bytes.subarray(ihdrOffset + 8, ihdrOffset + 21);
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitDepth = header[8];
  const colorType = header[9];
  const compression = header[10];
  const filterMethod = header[11];
  const interlace = header[12];

  if (width === 0 || height === 0 || width > 16_384 || height > 16_384) {
    throw new RangeError(`Unsupported PNG dimensions ${width}x${height}.`);
  }
  const pixelCap = Math.min(maxInputPixels, MAX_PNG_PIXELS);
  if (width * height > pixelCap) {
    throw new RangeError(
      `PNG pixel count ${width * height} exceeds maxInputPixels (${maxInputPixels}).`,
    );
  }
  if (
    bitDepth !== 8 ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6)
  ) {
    throw new RangeError(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}).`);
  }

  const samplesPerPixel =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * samplesPerPixel + 1;
  const expectedInflatedLength = stride * height;
  if (expectedInflatedLength > MAX_INFLATED_BYTES) {
    throw new RangeError('PNG decoded scanline size exceeds safety limit.');
  }

  const idatChunks: Buffer[] = [];
  let idatTotal = 0;
  let plte: Buffer | undefined;
  let trns: Buffer | undefined;
  let complete = false;
  let seenIdat = false;
  let afterIdat = false;

  for (let pos = ihdrOffset + 25; pos + 12 <= bytes.length;) {
    const len = bytes.readUInt32BE(pos);
    const next = pos + len + 12;
    if (next > bytes.length || len > MAX_PNG_INPUT_BYTES) {
      throw new RangeError('Truncated PNG chunk.');
    }
    const type = bytes.toString('latin1', pos + 4, pos + 8);
    const crcOff = pos + 8 + len;
    if ((crc32(bytes.subarray(pos + 4, crcOff)) >>> 0) !== bytes.readUInt32BE(crcOff)) {
      throw new RangeError(`PNG ${type} chunk CRC mismatch.`);
    }
    const payload = bytes.subarray(pos + 8, crcOff);
    if (type === 'IDAT') {
      if (afterIdat) throw new RangeError('Non-contiguous PNG IDAT chunks.');
      seenIdat = true;
      idatTotal += len;
      if (idatTotal > MAX_PNG_INPUT_BYTES) throw new RangeError('PNG IDAT exceeds size cap.');
      idatChunks.push(payload);
    } else {
      afterIdat = seenIdat;
      if (type === 'IEND') {
        if (len !== 0 || next !== bytes.length || idatTotal === 0) {
          throw new RangeError('Malformed PNG IEND chunk.');
        }
        complete = true;
        break;
      }
      if (type === 'PLTE') {
        if (plte !== undefined || afterIdat || len === 0 || len > 768 || len % 3 !== 0) {
          throw new RangeError('Malformed PNG PLTE chunk.');
        }
        plte = payload;
      } else if (type === 'tRNS') {
        if (afterIdat) throw new RangeError('Invalid PNG tRNS placement.');
        trns = payload;
      } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
        throw new RangeError('Animated PNGs are unsupported.');
      } else if (type.charCodeAt(0) <= 90) {
        throw new RangeError(`Unsupported critical PNG chunk "${type}".`);
      }
    }
    pos = next;
  }

  if (!complete) throw new RangeError('PNG missing IEND terminator.');
  if (colorType === 3 && plte === undefined) {
    throw new RangeError('Indexed PNG missing PLTE palette.');
  }

  const inflated = inflateSync(Buffer.concat(idatChunks, idatTotal), {
    maxOutputLength: expectedInflatedLength,
  });
  if (inflated.length !== expectedInflatedLength) {
    throw new RangeError('PNG inflated byte length mismatch.');
  }

  const bpp = samplesPerPixel;
  const rowBytes = width * bpp;
  const unfiltered = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * stride]!;
    const srcRow = y * stride + 1;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;
    if (filter === 0) {
      unfiltered.set(inflated.subarray(srcRow, srcRow + rowBytes), dstRow);
    } else if (filter === 1) {
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= bpp ? unfiltered[dstRow + i - bpp]! : 0;
        unfiltered[dstRow + i] = (inflated[srcRow + i]! + left) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < rowBytes; i += 1) {
        const up = y > 0 ? unfiltered[prevRow + i]! : 0;
        unfiltered[dstRow + i] = (inflated[srcRow + i]! + up) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= bpp ? unfiltered[dstRow + i - bpp]! : 0;
        const up = y > 0 ? unfiltered[prevRow + i]! : 0;
        unfiltered[dstRow + i] = (inflated[srcRow + i]! + ((left + up) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= bpp ? unfiltered[dstRow + i - bpp]! : 0;
        const up = y > 0 ? unfiltered[prevRow + i]! : 0;
        const upLeft = y > 0 && i >= bpp ? unfiltered[prevRow + i - bpp]! : 0;
        unfiltered[dstRow + i] =
          (inflated[srcRow + i]! + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new RangeError(`Invalid PNG scanline filter type ${filter}.`);
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(unfiltered);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < width * height; i += 1, j += 3) {
      const o = i * 4;
      rgba[o] = unfiltered[j]!;
      rgba[o + 1] = unfiltered[j + 1]!;
      rgba[o + 2] = unfiltered[j + 2]!;
      rgba[o + 3] = 255;
    }
  } else if (colorType === 0) {
    const trnsGray = trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
    for (let i = 0; i < width * height; i += 1) {
      const g = unfiltered[i]!;
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = g === trnsGray ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < width * height; i += 1, j += 2) {
      const g = unfiltered[j]!;
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = unfiltered[j + 1]!;
    }
  } else {
    const paletteEntries = plte!.length / 3;
    for (let i = 0; i < width * height; i += 1) {
      const idx = unfiltered[i]!;
      if (idx >= paletteEntries) throw new RangeError('PNG palette index out of bounds.');
      const o = i * 4;
      rgba[o] = plte![idx * 3]!;
      rgba[o + 1] = plte![idx * 3 + 1]!;
      rgba[o + 2] = plte![idx * 3 + 2]!;
      rgba[o + 3] = trns !== undefined && idx < trns.length ? trns[idx]! : 255;
    }
  }

  return { width, height, rgba };
}
