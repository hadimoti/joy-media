import { createHash } from 'node:crypto';
import { readSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSavedSpeechStaging } from './saved-speech-staging.js';

const source = Buffer.from('synthetic saved speech bytes');
const identity = {
  projectId: 'synthetic-project',
  revision: 'saved-revision',
  assetId: 'synthetic-asset',
  bytes: source.length,
  sha256: createHash('sha256').update(source).digest('hex'),
  mimeType: 'audio/wav',
};
const request = { revision: identity.revision, assetId: identity.assetId };
const roots: string[] = [];
const freshRoot = async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'sound01-stage-test-'));
  roots.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});
const copy = async (
  _project: string,
  _request: typeof request,
  signal: AbortSignal,
  write: (bytes: Uint8Array) => Promise<void>,
) => {
  signal.throwIfAborted();
  await write(source.subarray(0, 7));
  await write(source.subarray(7));
  return identity;
};

it('refuses staging before copying, handing out a descriptor, or touching existing files', async () => {
  const root = await freshRoot();
  const marker = join(root, 'replacement.bin');
  await writeFile(marker, 'synthetic replacement');
  let copied = false;
  let consumed = false;
  const stage = createSavedSpeechStaging(async (...args) => {
    copied = true;
    return copy(...args);
  }, root);
  await expect(
    stage(identity.projectId, request, new AbortController().signal, async () => {
      consumed = true;
    }),
  ).rejects.toThrow('Saved speech staging unavailable');
  expect(copied).toBe(false);
  expect(consumed).toBe(false);
  expect(await readdir(root)).toEqual(['replacement.bin']);
  expect(await readFile(marker, 'utf8')).toBe('synthetic replacement');
});

// Retained as specifications for a future verified private staging implementation.
describe.skip('private saved speech staging (security prerequisites pending)', () => {
  it('hands verified bytes through a held descriptor only for the callback lifetime', async () => {
    const root = await freshRoot();
    const stage = createSavedSpeechStaging(copy, root);
    let descriptor = -1;
    const result = await stage(
      identity.projectId,
      request,
      new AbortController().signal,
      async (held) => {
        expect(held).not.toHaveProperty('path');
        expect(held).toMatchObject(identity);
        descriptor = held.sourceFd;
        const read = Buffer.alloc(source.length);
        expect(readSync(descriptor, read, 0, read.length, 0)).toBe(source.length);
        expect(read).toEqual(source);
        return 'consumed';
      },
    );
    expect(result).toBe('consumed');
    expect(() => readSync(descriptor, Buffer.alloc(1), 0, 1, 0)).toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it('discards partial, cancelled, mismatched and oversized transfers without calling the consumer', async () => {
    const root = await freshRoot();
    const cancelled = new AbortController();
    const broken = [
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(source.subarray(0, 3));
        throw new Error('copy failed');
      },
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(source);
        cancelled.abort();
        return identity;
      },
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(source);
        return { ...identity, sha256: '0'.repeat(64) };
      },
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(source.subarray(1));
        return identity;
      },
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(source);
        return { ...identity, revision: 'different' };
      },
      async (
        _p: string,
        _r: typeof request,
        _s: AbortSignal,
        write: (b: Uint8Array) => Promise<void>,
      ) => {
        await write(new Uint8Array(1024 * 1024 + 1));
        return identity;
      },
    ];
    let consumed = false;
    for (let i = 0; i < broken.length; i++) {
      const signal = i === 1 ? cancelled.signal : new AbortController().signal;
      await expect(
        createSavedSpeechStaging(broken[i]!, root)(
          identity.projectId,
          request,
          signal,
          async () => {
            consumed = true;
          },
        ),
      ).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    }
    expect(consumed).toBe(false);
  });

  it('bounds concurrent descriptors and releases capacity after the consumer settles', async () => {
    const root = await freshRoot();
    const stage = createSavedSpeechStaging(copy, root);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = stage(identity.projectId, request, new AbortController().signal, async () => {
      entered();
      await gate;
    });
    await started;
    const others = Array.from({ length: 3 }, () =>
      stage(identity.projectId, request, new AbortController().signal, async () => gate),
    );
    await expect(
      stage(identity.projectId, request, new AbortController().signal, async () => undefined),
    ).rejects.toThrow();
    release();
    await Promise.all([active, ...others]);
    await stage(identity.projectId, request, new AbortController().signal, async () => undefined);
    expect(await readdir(root)).toEqual([]);
  });

  it('fails a cancelled consumer and cleans its owned files', async () => {
    const root = await freshRoot();
    const abort = new AbortController();
    await expect(
      createSavedSpeechStaging(copy, root)(identity.projectId, request, abort.signal, async () => {
        abort.abort();
        return 'ignored';
      }),
    ).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it('leaves unrelated files in the staging directory untouched', async () => {
    const root = await freshRoot();
    let directory = '';
    await expect(
      createSavedSpeechStaging(copy, root)(
        identity.projectId,
        request,
        new AbortController().signal,
        async () => {
          directory = (await readdir(root))[0]!;
          await writeFile(join(root, directory, 'unrelated.txt'), 'synthetic unrelated file');
          throw new Error('consumer failed');
        },
      ),
    ).rejects.toThrow('consumer failed');
    expect(await readdir(join(root, directory))).toEqual(['unrelated.txt']);
  });
});
