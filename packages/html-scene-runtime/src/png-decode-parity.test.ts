import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodePngBufferToRgba } from './parallel-chromium-driver.js';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'latin1');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethRef(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function buildTestPng(options: {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  rawScanlines: Uint8Array;
  filterForRow: (y: number) => number;
  splitIdat?: boolean;
  palette?: Buffer;
  transparency?: Buffer;
}): Buffer {
  const { width, height, colorType, rawScanlines, filterForRow, splitIdat, palette, transparency } =
    options;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * (stride + 1));

  for (let y = 0; y < height; y += 1) {
    const filter = filterForRow(y);
    const dst = y * (stride + 1);
    const src = y * stride;
    filtered[dst] = filter;
    for (let x = 0; x < stride; x += 1) {
      const byte = rawScanlines[src + x]!;
      const a = x >= bpp ? rawScanlines[src + x - bpp]! : 0;
      const b = y > 0 ? rawScanlines[src - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? rawScanlines[src - stride + x - bpp]! : 0;
      let enc = byte;
      if (filter === 1) enc = (byte - a) & 0xff;
      else if (filter === 2) enc = (byte - b) & 0xff;
      else if (filter === 3) enc = (byte - ((a + b) >> 1)) & 0xff;
      else if (filter === 4) enc = (byte - paethRef(a, b, c)) & 0xff;
      filtered[dst + 1 + x] = enc;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const compressed = deflateSync(filtered);
  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (palette) chunks.push(pngChunk('PLTE', palette));
  if (transparency) chunks.push(pngChunk('tRNS', transparency));
  if (splitIdat && compressed.length > 4) {
    const mid = Math.floor(compressed.length / 2);
    chunks.push(pngChunk('IDAT', compressed.subarray(0, mid)));
    chunks.push(pngChunk('IDAT', compressed.subarray(mid)));
  } else {
    chunks.push(pngChunk('IDAT', compressed));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

describe('decodePngBufferToRgba parity (H-R2b)', () => {
  it.each([0, 1, 2, 3, 4])(
    'decodes RGBA (colorType 6) bit-exactly for PNG filter type %i including row 0',
    (filterType) => {
      const width = 19;
      const height = 13;
      const expected = new Uint8Array(width * height * 4);
      for (let i = 0; i < expected.length; i += 1) {
        expected[i] = (i * 37 + (i >> 2) * 13) & 255;
      }
      const png = buildTestPng({
        width,
        height,
        colorType: 6,
        rawScanlines: expected,
        filterForRow: () => filterType,
      });
      const decoded = decodePngBufferToRgba(png);
      expect(decoded.width).toBe(width);
      expect(decoded.height).toBe(height);
      expect(decoded.rgba).toEqual(expected);
    },
  );

  it('decodes mixed adaptive filters (0..4) across both single-IDAT and multi-IDAT chunks', () => {
    const width = 37;
    const height = 29;
    const expected = new Uint8Array(width * height * 4);
    for (let i = 0; i < expected.length; i += 1) {
      expected[i] = (i * 73 + 19) & 255;
    }
    for (const splitIdat of [false, true]) {
      const png = buildTestPng({
        width,
        height,
        colorType: 6,
        rawScanlines: expected,
        filterForRow: (y) => y % 5,
        splitIdat,
      });
      expect(decodePngBufferToRgba(png).rgba).toEqual(expected);
    }
  });

  it('decodes RGB (2), Grayscale (0), Gray+Alpha (4), and Indexed PLTE+tRNS (3) accurately', () => {
    const width = 8;
    const height = 5;

    // ColorType 2 (RGB)
    const rgb = new Uint8Array(width * height * 3);
    const rgbExpected = new Uint8Array(width * height * 4);
    for (let p = 0; p < width * height; p += 1) {
      rgb[p * 3] = (p * 17) & 255;
      rgb[p * 3 + 1] = (p * 31 + 5) & 255;
      rgb[p * 3 + 2] = (p * 53 + 11) & 255;
      rgbExpected[p * 4] = rgb[p * 3]!;
      rgbExpected[p * 4 + 1] = rgb[p * 3 + 1]!;
      rgbExpected[p * 4 + 2] = rgb[p * 3 + 2]!;
      rgbExpected[p * 4 + 3] = 255;
    }
    expect(
      decodePngBufferToRgba(
        buildTestPng({
          width,
          height,
          colorType: 2,
          rawScanlines: rgb,
          filterForRow: (y) => y % 5,
        }),
      ).rgba,
    ).toEqual(rgbExpected);

    // ColorType 0 (Grayscale)
    const gray = new Uint8Array(width * height);
    const grayExpected = new Uint8Array(width * height * 4);
    for (let p = 0; p < width * height; p += 1) {
      gray[p] = (p * 19) & 255;
      grayExpected[p * 4] = gray[p]!;
      grayExpected[p * 4 + 1] = gray[p]!;
      grayExpected[p * 4 + 2] = gray[p]!;
      grayExpected[p * 4 + 3] = 255;
    }
    expect(
      decodePngBufferToRgba(
        buildTestPng({
          width,
          height,
          colorType: 0,
          rawScanlines: gray,
          filterForRow: (y) => (y + 2) % 5,
        }),
      ).rgba,
    ).toEqual(grayExpected);

    // ColorType 4 (Gray+Alpha)
    const ga = new Uint8Array(width * height * 2);
    const gaExpected = new Uint8Array(width * height * 4);
    for (let p = 0; p < width * height; p += 1) {
      ga[p * 2] = (p * 23) & 255;
      ga[p * 2 + 1] = (p * 41) & 255;
      gaExpected[p * 4] = ga[p * 2]!;
      gaExpected[p * 4 + 1] = ga[p * 2]!;
      gaExpected[p * 4 + 2] = ga[p * 2]!;
      gaExpected[p * 4 + 3] = ga[p * 2 + 1]!;
    }
    expect(
      decodePngBufferToRgba(
        buildTestPng({
          width,
          height,
          colorType: 4,
          rawScanlines: ga,
          filterForRow: (y) => (y + 3) % 5,
        }),
      ).rgba,
    ).toEqual(gaExpected);

    // ColorType 3 (Indexed PLTE + tRNS)
    const palette = Buffer.from([10, 20, 30, 200, 150, 100]);
    const transparency = Buffer.from([128]);
    const idxData = new Uint8Array(width * height);
    const idxExpected = new Uint8Array(width * height * 4);
    for (let p = 0; p < width * height; p += 1) {
      const idx = p & 1;
      idxData[p] = idx;
      idxExpected[p * 4] = palette[idx * 3]!;
      idxExpected[p * 4 + 1] = palette[idx * 3 + 1]!;
      idxExpected[p * 4 + 2] = palette[idx * 3 + 2]!;
      idxExpected[p * 4 + 3] = idx === 0 ? 128 : 255;
    }
    expect(
      decodePngBufferToRgba(
        buildTestPng({
          width,
          height,
          colorType: 3,
          rawScanlines: idxData,
          filterForRow: (y) => (y + 4) % 5,
          palette,
          transparency,
        }),
      ).rgba,
    ).toEqual(idxExpected);
  });

  it('rejects unsupported PNG filter types', () => {
    const raw = new Uint8Array(16);
    const png = buildTestPng({
      width: 2,
      height: 2,
      colorType: 6,
      rawScanlines: raw,
      filterForRow: () => 9,
    });
    expect(() => decodePngBufferToRgba(png)).toThrow('Unsupported PNG filter type 9');
  });
});
