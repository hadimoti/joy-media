import { createHash } from 'node:crypto';
import type * as Fs from 'node:fs';
import {
  appendFileSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readBoundedLookAudioFile } from '../../../apps/cli/src/commands/look-audio-native.js';

const io = vi.hoisted(() => ({
  afterRead: undefined as undefined | (() => void),
  reads: 0,
  closes: 0,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null) {
      io.reads++;
      const count = actual.readSync(fd, buffer, offset, length, position);
      if (count > 0 && io.afterRead !== undefined) {
        const action = io.afterRead;
        io.afterRead = undefined;
        action();
      }
      return count;
    },
    closeSync(fd: number) {
      io.closes++;
      return actual.closeSync(fd);
    },
  };
});
const root = mkdtempSync(join(tmpdir(), 'joy-look-audio-fd-tests-'));
let ordinal = 0;
function fixture(bytes: Buffer = Buffer.from([1, 2, 3, 4])) {
  const path = join(root, String(++ordinal) + '.bin');
  writeFileSync(path, bytes, { flag: 'wx' });
  return path;
}
beforeEach(() => {
  io.afterRead = undefined;
  io.reads = 0;
  io.closes = 0;
});
describe('Look private PCM transport uses one bounded file descriptor', () => {
  it('reads a valid regular file, verifies its digest, and closes its descriptor', () => {
    const bytes = Buffer.from([1, 2, 3, 4]),
      path = fixture(bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(readBoundedLookAudioFile(path, 8, 4, digest)).toEqual(bytes);
    expect(io.closes).toBe(1);
  });
  it('rejects an over-limit private JSON file before reading data', () => {
    const path = fixture();
    truncateSync(path, 8193);
    expect(() => readBoundedLookAudioFile(path, 8192)).toThrow(/byte limit/);
    expect(io.reads).toBe(0);
    expect(io.closes).toBe(1);
  });
  it.each([0, 3, 5])('rejects mismatched expected length %s before reading', (expected) => {
    const path = fixture();
    expect(() => readBoundedLookAudioFile(path, 8, expected)).toThrow(/changed/);
    expect(io.reads).toBe(0);
    expect(io.closes).toBe(1);
  });
  it('rejects an empty file before reading', () => {
    const path = fixture(Buffer.alloc(0));
    expect(() => readBoundedLookAudioFile(path, 8)).toThrow(/byte limit/);
    expect(io.reads).toBe(0);
    expect(io.closes).toBe(1);
  });
  it('rejects a hard-linked private file before reading', () => {
    const path = fixture();
    linkSync(path, path + '.link');
    expect(() => readBoundedLookAudioFile(path, 8)).toThrow(/byte limit/);
    expect(io.reads).toBe(0);
    expect(io.closes).toBe(1);
  });
  it('does not treat a directory as private decode data', () => {
    const path = join(root, 'directory');
    mkdirSync(path);
    expect(() => readBoundedLookAudioFile(path, 8)).toThrow();
    expect(io.reads).toBe(0);
  });
  it('detects growth during the read with a one-byte bounded sentinel', () => {
    const path = fixture();
    io.afterRead = () => appendFileSync(path, Buffer.from([9, 8, 7]));
    expect(() => readBoundedLookAudioFile(path, 8)).toThrow(/changed while/);
    expect(readFileSync(path)).toHaveLength(7);
    expect(io.closes).toBe(1);
  });
  it('detects truncation even after the original bytes have been read', () => {
    const path = fixture();
    io.afterRead = () => truncateSync(path, 2);
    expect(() => readBoundedLookAudioFile(path, 8)).toThrow(/changed while/);
    expect(io.closes).toBe(1);
  });
  it('rejects a same-length content substitution against the expected digest', () => {
    const path = fixture();
    expect(() => readBoundedLookAudioFile(path, 8, 4, '0'.repeat(64))).toThrow(/changed while/);
    expect(io.closes).toBe(1);
  });
  it('keeps one opened identity even if a second descriptor is opened during reading', () => {
    const path = fixture(),
      other = fixture(Buffer.from([7, 7, 7, 7]));
    io.afterRead = () => {
      const fd = openSync(other, 'r');
      closeSync(fd);
    };
    expect(readBoundedLookAudioFile(path, 8)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(io.closes).toBe(2);
  });
});
