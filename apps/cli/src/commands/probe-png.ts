import { crc32, inflateSync } from 'node:zlib';

export const MAX_PNG_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface PngDescriptor {
  readonly mimeType: 'image/png';
  readonly width: number;
  readonly height: number;
}

export class PngProbeError extends Error {
  constructor(readonly kind: 'invalid' | 'unsupported') {
    super(
      kind === 'invalid'
        ? 'The PNG is incomplete or invalid.'
        : 'Use a non-interlaced 8-bit RGB or RGBA PNG within the supported size limit.',
    );
    this.name = 'PngProbeError';
  }
}

function invalid(): never {
  throw new PngProbeError('invalid');
}

/** Verify a bounded, static RGB/RGBA PNG before storing its original bytes. */
export function probePng(bytes: Buffer): PngDescriptor {
  if (
    bytes.length < 45 ||
    bytes.length > MAX_PNG_INPUT_BYTES ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  )
    invalid();
  const offset = PNG_SIGNATURE.length;
  if (bytes.readUInt32BE(offset) !== 13 || !matchesChunk(bytes, offset, 'IHDR')) invalid();
  const header = bytes.subarray(offset + 8, offset + 21);
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const color = header[9];
  if (width === 0 || height === 0 || header[10] !== 0 || header[11] !== 0) invalid();
  const channels = color === 2 ? 3 : 4;
  const stride = width * channels + 1;
  const decodedLength = stride * height;
  if (
    header[8] !== 8 ||
    (color !== 2 && color !== 6) ||
    header[12] !== 0 ||
    width > 16_384 ||
    height > 16_384 ||
    decodedLength > MAX_DECODED_BYTES
  )
    throw new PngProbeError('unsupported');

  const imageChunks: Buffer[] = [];
  let imageBytes = 0;
  let seenImageData = false;
  let afterImageData = false;
  let remainingChunks = 65_536;
  let palette = false;
  let complete = false;
  for (let position = offset + 25; position + 12 <= bytes.length;) {
    if (--remainingChunks < 0) throw new PngProbeError('unsupported');
    const length = bytes.readUInt32BE(position);
    const next = position + length + 12;
    if (next > bytes.length) invalid();
    const type = bytes.toString('latin1', position + 4, position + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type) || !matchesChunk(bytes, position, type))
      invalid();
    if (type === 'IDAT') {
      if (afterImageData) invalid();
      seenImageData = true;
      if (length > 0) {
        imageChunks.push(bytes.subarray(position + 8, next - 4));
        imageBytes += length;
      }
    } else {
      afterImageData = seenImageData;
      if (type === 'IEND') {
        if (length !== 0 || next !== bytes.length || imageBytes === 0) invalid();
        complete = true;
        break;
      }
      if (type === 'PLTE') {
        if (palette || afterImageData || length === 0 || length > 768 || length % 3 !== 0)
          invalid();
        palette = true;
      } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
        throw new PngProbeError('unsupported');
      } else if (type.charCodeAt(0) <= 90) {
        invalid();
      }
    }
    position = next;
  }
  if (!complete) invalid();

  const compressed = Buffer.concat(imageChunks, imageBytes);
  let decoded: Buffer;
  try {
    // Node returns the compressed bytes consumed alongside the buffer with info enabled.
    const info = inflateSync(compressed, {
      maxOutputLength: decodedLength,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (info.engine.bytesWritten !== compressed.length) invalid();
    decoded = info.buffer;
  } catch {
    return invalid();
  }
  if (decoded.length !== decodedLength) invalid();
  for (let row = 0; row < decoded.length; row += stride) {
    if (decoded[row]! > 4) invalid();
  }
  return { mimeType: 'image/png', width, height };
}

function matchesChunk(bytes: Buffer, start: number, type: string): boolean {
  const crcOffset = start + 8 + bytes.readUInt32BE(start);
  return (
    bytes.toString('latin1', start + 4, start + 8) === type &&
    crc32(bytes.subarray(start + 4, crcOffset)) === bytes.readUInt32BE(crcOffset)
  );
}
