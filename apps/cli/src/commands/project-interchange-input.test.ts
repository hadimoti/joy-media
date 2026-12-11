import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  openSync: vi.fn(),
  fstatSync: vi.fn(),
  readSync: vi.fn(),
  closeSync: vi.fn(),
}));
vi.mock('node:fs', () => fs);
import { readInterchangeInput } from './project-interchange-input.js';

const limit = 1_048_576;
const invalid = 'Input must be a regular JSON file no larger than 1 MiB.';

beforeEach(() => {
  vi.resetAllMocks();
  fs.openSync.mockReturnValue(42);
  fs.fstatSync.mockReturnValue({ isFile: () => true, size: 0 });
});

describe('bounded interchange input', () => {
  it('reads short chunks from the checked handle and closes it', () => {
    const source = Buffer.from('{"name":"é"}');
    let cursor = 0;
    fs.readSync.mockImplementation(
      (fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
        expect(fd).toBe(42);
        expect(position).toBeNull();
        const count = Math.min(3, length, source.length - cursor);
        source.copy(buffer, offset, cursor, cursor + count);
        cursor += count;
        return count;
      },
    );
    expect(readInterchangeInput('in-memory.json')).toBe(source.toString('utf8'));
    expect(fs.openSync).toHaveBeenCalledWith('in-memory.json', 'r');
    expect(fs.fstatSync).toHaveBeenCalledWith(42);
    expect(fs.closeSync).toHaveBeenCalledOnce();
    expect(fs.closeSync).toHaveBeenCalledWith(42);
  });

  it('accepts exactly 1 MiB after an EOF probe', () => {
    fs.fstatSync.mockReturnValue({ isFile: () => true, size: limit });
    fs.readSync
      .mockImplementationOnce((_fd: number, buffer: Buffer) => {
        buffer.fill(32, 0, limit);
        return limit;
      })
      .mockReturnValueOnce(0);
    expect(readInterchangeInput('in-memory.json').length).toBe(limit);
    expect(fs.readSync).toHaveBeenLastCalledWith(42, expect.any(Buffer), limit, 1, null);
    expect(fs.closeSync).toHaveBeenCalledOnce();
  });

  it('rejects growth beyond the limit without reading beyond one extra byte', () => {
    fs.readSync.mockImplementation(
      (_fd: number, buffer: Buffer, offset: number, length: number) => {
        buffer.fill(32, offset, offset + length);
        return length;
      },
    );
    expect(() => readInterchangeInput('in-memory.json')).toThrow(invalid);
    expect(fs.readSync).toHaveBeenCalledOnce();
    expect(fs.readSync).toHaveBeenCalledWith(42, expect.any(Buffer), 0, limit + 1, null);
    expect(fs.closeSync).toHaveBeenCalledOnce();
  });

  it.each([
    { isFile: () => false, size: 0 },
    { isFile: () => true, size: limit + 1 },
  ])('rejects an invalid opened handle before reading', (info) => {
    fs.fstatSync.mockReturnValue(info);
    expect(() => readInterchangeInput('in-memory.json')).toThrow(invalid);
    expect(fs.readSync).not.toHaveBeenCalled();
    expect(fs.closeSync).toHaveBeenCalledOnce();
  });

  it.each(['fstatSync', 'readSync'] as const)('closes the handle when %s fails', (operation) => {
    fs[operation].mockImplementation(() => {
      throw new Error('synthetic failure');
    });
    expect(() => readInterchangeInput('in-memory.json')).toThrow('synthetic failure');
    expect(fs.closeSync).toHaveBeenCalledOnce();
  });

  it('does not close a handle that failed to open', () => {
    fs.openSync.mockImplementation(() => {
      throw new Error('open failed');
    });
    expect(() => readInterchangeInput('in-memory.json')).toThrow('open failed');
    expect(fs.closeSync).not.toHaveBeenCalled();
  });
});
