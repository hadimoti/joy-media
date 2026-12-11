import type * as NativeFs from 'node:fs';
import type * as Persistence from '@joy-media/project-persistence/desktop';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { CommandFailure, errorMessage, reportFailure } from '../utils/project-loader.js';
import { verifyColorLutOriginal, type OriginalResolver } from './appearance-lut.js';

const io = vi.hoisted(() => ({
  resolve: vi.fn(),
  open: vi.fn(),
  stat: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof NativeFs>()),
  openSync: io.open,
  fstatSync: io.stat,
  readSync: io.read,
  closeSync: io.close,
}));
vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => ({
  ...(await importOriginal<typeof Persistence>()),
  resolveNativeProjectOriginal: io.resolve,
}));

const privatePath = String.raw`C:\Users\PrivateOwner\PrivateProject\original-secret.cube`;
const validCube = Buffer.from(
  'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
);

function original(bytes = validCube, resolver?: OriginalResolver) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { visual } = createEmptyEditorProject({
    projectId: 'lut-error-boundary',
    title: 'LUT read failure',
    now: '2026-11-28T00:00:00.000Z',
    width: 64,
    height: 64,
    fps: 30,
    durationUs: 1_000_000,
  });
  const project = {
    ...visual,
    assets: { cube: { id: 'cube', kind: 'lut' as const, displayName: 'Grade', sha256 } },
  };
  io.resolve.mockReturnValue({ status: 'ready', path: privatePath, bytes: bytes.length, sha256 });
  io.open.mockReturnValue(77);
  io.stat.mockReturnValue({
    isFile: () => true,
    dev: 1,
    ino: 2,
    size: bytes.length,
    mtimeMs: 1,
    ctimeMs: 1,
  });
  let position = 0;
  io.read.mockImplementation((_fd: number, target: Buffer, offset: number, length: number) => {
    const count = Math.min(length, bytes.length - position);
    bytes.copy(target, offset, position, position + count);
    position += count;
    return count;
  });
  io.close.mockReturnValue(undefined);
  return () =>
    verifyColorLutOriginal('private.sqlite3', project, { assetId: 'cube', sha256 }, resolver);
}
function caught(action: () => void): CommandFailure {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CommandFailure);
    return error as CommandFailure;
  }
  throw new Error('Expected a typed LUT refusal');
}
function expectSafe(error: CommandFailure): void {
  expect(error.code).toBe('EDIT_COLOR_LUT_INVALID');
  expect(error.exitCode).toBe(2);
  expect(error.message).toMatch(/LUT|\.cube/u);
  expect(errorMessage(error)).not.toContain(privatePath);
  expect(errorMessage(error)).not.toMatch(/PrivateOwner|PrivateProject|original-secret/u);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    expect(reportFailure(error, false, 'appearance')).toBe(2);
    expect(reportFailure(error, true, 'appearance')).toBe(2);
    const printed = [...stdout.mock.calls, ...stderr.mock.calls]
      .map((call) => String(call[0]))
      .join('\n');
    expect(printed).not.toMatch(/PrivateOwner|PrivateProject|original-secret/u);
    const document = stdout.mock.calls.map((call) => String(call[0])).join('');
    expect(JSON.parse(document)).toMatchObject({
      type: 'error',
      code: 'EDIT_COLOR_LUT_INVALID',
    });
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('native LUT failures keep local paths private in every message consumer', () => {
  it.each(['open', 'stat', 'read', 'close'] as const)(
    'redacts a native %s failure after the original was resolved',
    (step) => {
      const action = original();
      io[step].mockImplementation(() => {
        throw Object.assign(new Error("EACCES: permission denied, '" + privatePath + "'"), {
          code: 'EACCES',
          path: privatePath,
        });
      });
      expectSafe(caught(action));
      expect(io.resolve).toHaveBeenCalledOnce();
      expect(io.close).toHaveBeenCalledTimes(step === 'open' ? 0 : 1);
    },
  );
  it('does not echo a path-shaped malformed LUT row from the shared parser', () => {
    expectSafe(caught(original(Buffer.from('LUT_3D_SIZE 2\n' + privatePath + '\n'))));
    expect(io.close).toHaveBeenCalledOnce();
  });
  it('retains the integrity-changed code and closes the verified descriptor', () => {
    const action = original();
    io.stat.mockReturnValue({
      isFile: () => true,
      dev: 1,
      ino: 2,
      size: validCube.length + 1,
      mtimeMs: 1,
      ctimeMs: 1,
    });
    expect(caught(action).code).toBe('EDIT_COLOR_LUT_CHANGED');
    expect(io.close).toHaveBeenCalledOnce();
  });
  it('uses the supplied verified resolver without reopening the native catalog', () => {
    const sha256 = createHash('sha256').update(validCube).digest('hex');
    const resolver: OriginalResolver = vi.fn(() => ({
      status: 'ready' as const,
      path: privatePath,
      bytes: validCube.length,
      sha256,
    }));
    const action = original(validCube, resolver);
    io.resolve.mockImplementation(() => {
      throw new Error('native resolver must not run');
    });
    expect(action).not.toThrow();
    expect(resolver).toHaveBeenCalledOnce();
    expect(io.resolve).not.toHaveBeenCalled();
    expect(io.close).toHaveBeenCalledWith(77);
  });
  it('still accepts an exact valid 3D cube and closes its descriptor', () => {
    expect(original()).not.toThrow();
    expect(io.close).toHaveBeenCalledWith(77);
  });
});
