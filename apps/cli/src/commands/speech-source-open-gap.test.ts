import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type * as FilePromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ beforeOpen: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof FilePromises>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      gate.beforeOpen?.();
      return original.open(...args);
    },
  };
});

import { retainSpeechSource } from './speech-files.js';

function fixture() {
  // Preserve this private fixture: no recursive cleanup touches external paths.
  const root = mkdtempSync(join(tmpdir(), 'joy-speech-open-gap-'));
  const path = join(root, 'original.bin');
  const data = Buffer.from('synthetic source');
  writeFileSync(path, data, { flag: 'wx' });
  return { root, path, data, sha256: createHash('sha256').update(data).digest('hex') };
}

afterEach(() => {
  gate.beforeOpen = undefined;
});

describe('speech source acquisition open gap', () => {
  it('classifies disappearance after preflight as SOURCE_CHANGED', async () => {
    const { root, path, data, sha256 } = fixture();
    const moved = join(root, 'original-moved.bin');
    gate.beforeOpen = () => renameSync(path, moved);
    await expect(
      retainSpeechSource({ path, bytes: data.length, sha256 }, root),
    ).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
    });
    expect(readFileSync(moved)).toEqual(data);
  });

  it('keeps an absent original and an access denial SOURCE_UNAVAILABLE', async () => {
    const { root, path, data, sha256 } = fixture();
    await expect(
      retainSpeechSource({ path: join(root, 'absent.bin'), bytes: data.length, sha256 }, root),
    ).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
    gate.beforeOpen = () => {
      throw Object.assign(new Error('synthetic access denied'), { code: 'EACCES' });
    };
    await expect(
      retainSpeechSource({ path, bytes: data.length, sha256 }, root),
    ).rejects.toMatchObject({
      code: 'SOURCE_UNAVAILABLE',
    });
    expect(readFileSync(path)).toEqual(data);
  });

  it.each(['ENOTDIR', 'ELOOP'] as const)(
    'classifies %s after preflight as SOURCE_CHANGED',
    async (code) => {
      const { root, path, data, sha256 } = fixture();
      gate.beforeOpen = () => {
        throw Object.assign(new Error('synthetic path replacement'), { code });
      };
      await expect(
        retainSpeechSource({ path, bytes: data.length, sha256 }, root),
      ).rejects.toMatchObject({
        code: 'SOURCE_CHANGED',
      });
      expect(readFileSync(path)).toEqual(data);
    },
  );

  it('keeps cancellation priority when a disappearance coincides with cancellation', async () => {
    const { root, path, data, sha256 } = fixture();
    const controller = new AbortController();
    gate.beforeOpen = () => {
      controller.abort();
      throw Object.assign(new Error('synthetic disappearance'), { code: 'ENOENT' });
    };
    await expect(
      retainSpeechSource({ path, bytes: data.length, sha256 }, root, controller.signal),
    ).rejects.toMatchObject({ code: 'CANCELED' });
    expect(readFileSync(path)).toEqual(data);
  });
});
