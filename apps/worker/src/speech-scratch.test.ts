import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acquireSpeechScratch, settleSpeechScratch } from './speech-scratch.js';

const python = process.env.JOY_MEDIA_TEST_PYTHON;
const enabled =
  python !== undefined && existsSync(python) && ['win32', 'linux'].includes(process.platform);

describe.skipIf(!enabled)('speech scratch boundary', () => {
  it('cleans its private tree after an explicit cleanup request', async () => {
    const scratch = await acquireSpeechScratch(python!, tmpdir());
    writeFileSync(join(scratch.path, 'private.txt'), 'synthetic');
    await scratch.cleanup();
    expect(existsSync(scratch.path)).toBe(false);
  });

  it('preserves its private tree when cleanup is not authorized', async () => {
    const scratch = await acquireSpeechScratch(python!, tmpdir());
    writeFileSync(join(scratch.path, 'private.txt'), 'synthetic');
    await scratch.preserve();
    expect(readdirSync(scratch.path)).toEqual(['private.txt']);
  });
});

it('preserves and settles the guard if derivative removal fails', async () => {
  const scratch = {
    path: 'synthetic',
    cleanup: vi.fn(),
    preserve: vi.fn().mockResolvedValue(undefined),
  };
  await expect(
    settleSpeechScratch(scratch, () => {
      throw new Error('synthetic removal failure');
    }),
  ).rejects.toThrow();
  expect(scratch.preserve).toHaveBeenCalledOnce();
  expect(scratch.cleanup).not.toHaveBeenCalled();
});
