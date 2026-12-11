import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_TIMELINE = 1024 * 1024;
const MAX_ENTRIES = 258;
const fail = (): never => {
  throw new Error('Unsupported, incomplete, or invalid OTIOZ archive.');
};
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
const decoder = new TextDecoder('utf-8', { fatal: true });
const string = (data: Uint8Array): string => {
  try {
    return decoder.decode(data);
  } catch {
    return fail();
  }
};
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail();

export interface OtiozBundle {
  /** Cut timeline normalized to integer microsecond times and missing-reference hints. */
  readonly timeline: unknown;
  /** Validated member bytes exactly as read from the archive; never extracted to disk. */
  readonly members: ReadonlyMap<string, Buffer>;
  /** SHA-256 of the exact archive bytes read, binding prepare and apply to one input. */
  readonly archiveSha256: string;
}

/** A small ZIP32 reader: validate all entries in memory; never extract files. */
export function readOtiozBundle(path: string): OtiozBundle {
  const fd = openSync(path, 'r');
  let bytes: Buffer;
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 22 || before.size > MAX_ARCHIVE) return fail();
    bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) return fail();
      offset += n;
    }
    const after = fstatSync(fd);
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      return fail();
  } finally {
    closeSync(fd);
  }
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0 || bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0)
    return fail();
  const count = bytes.readUInt16LE(eocd + 10),
    centralSize = bytes.readUInt32LE(eocd + 12),
    centralStart = bytes.readUInt32LE(eocd + 16);
  if (
    count < 2 ||
    count > MAX_ENTRIES ||
    bytes.readUInt16LE(eocd + 8) !== count ||
    centralStart + centralSize !== eocd
  )
    return fail();
  const members = new Map<string, Buffer>();
  const ranges: Array<[number, number]> = [];
  let pos = centralStart,
    total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > eocd || bytes.readUInt32LE(pos) !== 0x02014b50) return fail();
    const flags = bytes.readUInt16LE(pos + 8),
      method = bytes.readUInt16LE(pos + 10),
      crc = bytes.readUInt32LE(pos + 16);
    const compressed = bytes.readUInt32LE(pos + 20),
      size = bytes.readUInt32LE(pos + 24);
    const nameLength = bytes.readUInt16LE(pos + 28),
      extra = bytes.readUInt16LE(pos + 30),
      comment = bytes.readUInt16LE(pos + 32);
    const local = bytes.readUInt32LE(pos + 42),
      end = pos + 46 + nameLength + extra + comment;
    if (
      end > eocd ||
      !nameLength ||
      flags & ~0x808 ||
      (method !== 0 && method !== 8) ||
      bytes.readUInt16LE(pos + 34) !== 0 ||
      compressed === 0xffffffff ||
      size === 0xffffffff ||
      local === 0xffffffff
    )
      return fail();
    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLength),
      name = string(nameBytes);
    const mode = bytes.readUInt32LE(pos + 38) >>> 16;
    if (
      (mode & 0xf000) === 0xa000 ||
      members.has(name) ||
      !(
        name === 'version.txt' ||
        name === 'content.otio' ||
        name === 'media/' ||
        /^media\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)
      )
    )
      return fail();
    if (
      (name === 'version.txt' && size > 32) ||
      (name === 'content.otio' && size > MAX_TIMELINE) ||
      (name === 'media/' && size !== 0) ||
      (total += size) > MAX_ARCHIVE
    )
      return fail();
    if (
      local + 30 > centralStart ||
      bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt16LE(local + 6) !== flags ||
      bytes.readUInt16LE(local + 8) !== method
    )
      return fail();
    const localName = bytes.readUInt16LE(local + 26),
      localExtra = bytes.readUInt16LE(local + 28);
    const dataStart = local + 30 + localName + localExtra,
      dataEnd = dataStart + compressed;
    if (
      dataEnd > centralStart ||
      localName !== nameLength ||
      !bytes.subarray(local + 30, local + 30 + localName).equals(nameBytes)
    )
      return fail();
    let localEnd = dataEnd;
    if (flags & 8) {
      const localCrc = bytes.readUInt32LE(local + 14),
        localCompressed = bytes.readUInt32LE(local + 18),
        localSize = bytes.readUInt32LE(local + 22);
      if (
        (localCrc !== 0 && localCrc !== crc) ||
        (localCompressed !== 0 && localCompressed !== compressed) ||
        (localSize !== 0 && localSize !== size)
      )
        return fail();
      const signature = dataEnd + 4 <= centralStart && bytes.readUInt32LE(dataEnd) === 0x08074b50;
      const d = dataEnd + (signature ? 4 : 0);
      if (
        d + 12 > centralStart ||
        bytes.readUInt32LE(d) !== crc ||
        bytes.readUInt32LE(d + 4) !== compressed ||
        bytes.readUInt32LE(d + 8) !== size
      )
        return fail();
      localEnd = d + 12;
    } else if (
      bytes.readUInt32LE(local + 14) !== crc ||
      bytes.readUInt32LE(local + 18) !== compressed ||
      bytes.readUInt32LE(local + 22) !== size
    )
      return fail();
    ranges.push([local, localEnd]);
    let data: Buffer;
    try {
      if (method === 0) data = bytes.subarray(dataStart, dataEnd);
      else {
        const inflated = inflateRawSync(bytes.subarray(dataStart, dataEnd), {
          maxOutputLength: Math.max(1, size),
          info: true,
        }) as unknown as { engine: { bytesWritten: number }; buffer: Buffer };
        if (inflated.engine.bytesWritten !== compressed) return fail();
        data = inflated.buffer;
      }
    } catch {
      return fail();
    }
    if (data.length !== size || crc32(data) !== crc) return fail();
    members.set(name, data);
    pos = end;
  }
  if (pos !== eocd) return fail();
  ranges.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start !== cursor || end < start) return fail();
    cursor = end;
  }
  if (cursor !== centralStart || string(members.get('version.txt') ?? fail()) !== '1.0.0')
    return fail();
  let timeline: unknown;
  try {
    timeline = JSON.parse(string(members.get('content.otio') ?? fail()));
  } catch {
    return fail();
  }
  const root = obj(timeline),
    stack = obj(root.tracks);
  if (!Array.isArray(stack.children) || stack.children.length !== 1) return fail();
  const track = obj(stack.children[0]);
  if (!Array.isArray(track.children)) return fail();
  for (const item of track.children) {
    const clip = obj(item);
    if (clip.OTIO_SCHEMA === 'Clip.1') clip.OTIO_SCHEMA = 'Clip.2';
    if (clip.OTIO_SCHEMA !== 'Clip.2') return fail();
    let ref: Record<string, unknown>;
    if (clip.media_references !== undefined) {
      const refs = obj(clip.media_references),
        key = clip.active_media_reference_key;
      if (
        typeof key !== 'string' ||
        Object.keys(refs).length !== 1 ||
        !Object.hasOwn(refs, key) ||
        clip.media_reference !== undefined
      )
        return fail();
      ref = obj(refs[key]);
    } else ref = obj(clip.media_reference);
    if (
      ref.OTIO_SCHEMA !== 'ExternalReference.1' ||
      typeof ref.target_url !== 'string' ||
      Object.keys(ref).some(
        (key) =>
          ![
            'OTIO_SCHEMA',
            'name',
            'target_url',
            'metadata',
            'available_range',
            'available_image_bounds',
          ].includes(key),
      ) ||
      (ref.name !== undefined && typeof ref.name !== 'string') ||
      (ref.metadata !== undefined && Object.keys(obj(ref.metadata)).length !== 0) ||
      (ref.available_range !== undefined && ref.available_range !== null) ||
      (ref.available_image_bounds !== undefined && ref.available_image_bounds !== null)
    )
      return fail();
    const name = ref.target_url.startsWith('./') ? ref.target_url.slice(2) : ref.target_url;
    if (!/^media\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name) || !members.has(name)) return fail();
    const missing = { OTIO_SCHEMA: 'MissingReference.1', name: name.slice(6) };
    if (clip.media_references !== undefined)
      obj(clip.media_references)[clip.active_media_reference_key as string] = missing;
    else clip.media_reference = missing;
    // Convert only exactly representable integer rational times; never round a cut.
    const range = obj(clip.source_range);
    for (const value of [range.start_time, range.duration]) {
      const time = obj(value);
      if (
        time.OTIO_SCHEMA !== 'RationalTime.1' ||
        typeof time.value !== 'number' ||
        typeof time.rate !== 'number' ||
        !Number.isSafeInteger(time.value) ||
        time.value < 0 ||
        !Number.isSafeInteger(time.rate) ||
        time.rate <= 0
      )
        return fail();
      const scaled = BigInt(time.value) * 1_000_000n,
        rate = BigInt(time.rate);
      if (scaled % rate !== 0n || scaled / rate > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
      time.value = Number(scaled / rate);
      time.rate = 1_000_000;
    }
  }
  return { timeline, members, archiveSha256: createHash('sha256').update(bytes).digest('hex') };
}

/** A small ZIP32 preview: validate all entries in memory; never extract files. */
export function readOtiozPreview(path: string): unknown {
  return readOtiozBundle(path).timeline;
}
