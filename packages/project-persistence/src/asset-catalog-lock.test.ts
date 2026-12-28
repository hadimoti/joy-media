import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireAssetCatalogLock, createAssetCatalogLockToken } from './asset-catalog-lock.js';

const directories: string[] = [];

async function temporaryLock() {
  const directory = await mkdtemp(join(tmpdir(), 'joy-asset-catalog-lock-'));
  directories.push(directory);
  return join(directory, 'catalog.json.lock');
}

async function ageLock(lockPath: string): Promise<void> {
  const staleTime = new Date(Date.now() - 61_000);
  await utimes(lockPath, staleTime, staleTime);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('shared asset catalog lock', () => {
  it('does not reclaim an aged lock whose known process is alive', async () => {
    const lockPath = await temporaryLock();
    const liveOwnerToken =
      `joy-media-catalog-lock-v1:${process.pid}:` + '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422';
    await writeFile(lockPath, liveOwnerToken);
    await ageLock(lockPath);

    const acquired = await acquireAssetCatalogLock({
      lockPath,
      lockWaitMs: 20,
      ownerToken: createAssetCatalogLockToken(),
      onAcquired: () => undefined,
      writeOwnerToken: async (handle, token) => handle.writeFile(token),
    });

    expect(acquired).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toBe(liveOwnerToken);
  });

  it('reclaims an aged lock after its known owner process is dead', async () => {
    const lockPath = await temporaryLock();
    const deadOwnerToken =
      'joy-media-catalog-lock-v1:987654321:' + '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422';
    await writeFile(lockPath, deadOwnerToken);
    await ageLock(lockPath);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    const ownerToken = createAssetCatalogLockToken();

    expect(
      await acquireAssetCatalogLock({
        lockPath,
        lockWaitMs: 20,
        ownerToken,
        onAcquired: () => undefined,
        writeOwnerToken: async (handle, token) => handle.writeFile(token),
      }),
    ).toBe(true);
    expect(await readFile(lockPath, 'utf8')).toBe(ownerToken);
  });

  it('treats permission errors from the liveness check as a live owner', async () => {
    const lockPath = await temporaryLock();
    const ownerToken =
      'joy-media-catalog-lock-v1:987654321:' + '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422';
    await writeFile(lockPath, ownerToken);
    await ageLock(lockPath);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });

    expect(
      await acquireAssetCatalogLock({
        lockPath,
        lockWaitMs: 20,
        ownerToken: createAssetCatalogLockToken(),
        onAcquired: () => undefined,
        writeOwnerToken: async (handle, token) => handle.writeFile(token),
      }),
    ).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toBe(ownerToken);
  });

  it('keeps age-based recovery for legacy UUID lock tokens', async () => {
    const lockPath = await temporaryLock();
    await writeFile(lockPath, '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422');
    await ageLock(lockPath);
    const ownerToken = createAssetCatalogLockToken();

    expect(
      await acquireAssetCatalogLock({
        lockPath,
        lockWaitMs: 20,
        ownerToken,
        onAcquired: () => undefined,
        writeOwnerToken: async (handle, token) => handle.writeFile(token),
      }),
    ).toBe(true);
    expect(await readFile(lockPath, 'utf8')).toBe(ownerToken);
  });

  it('does not unlink a replaced lock when the owner changes during reclaim', async () => {
    const lockPath = await temporaryLock();
    const deadOwnerToken =
      'joy-media-catalog-lock-v1:987654321:' + '4e1d2ea0-83f6-48d9-94b1-b80f68cdb422';
    const replacementToken = createAssetCatalogLockToken();
    await writeFile(lockPath, deadOwnerToken);
    await ageLock(lockPath);
    let replaced = false;
    vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === 987654321 && !replaced) {
        replaced = true;
        writeFileSync(lockPath, replacementToken);
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return true;
    });

    expect(
      await acquireAssetCatalogLock({
        lockPath,
        lockWaitMs: 20,
        ownerToken: createAssetCatalogLockToken(),
        onAcquired: () => undefined,
        writeOwnerToken: async (handle, token) => handle.writeFile(token),
      }),
    ).toBe(false);
    expect(replaced).toBe(true);
    expect(await readFile(lockPath, 'utf8')).toBe(replacementToken);
  });

  it('treats EBUSY/EPERM/EACCES during lock inspection as retryable contention', async () => {
    const lockPath = await temporaryLock();
    const ownerToken = createAssetCatalogLockToken();
    await writeFile(lockPath, 'external-holder');

    for (const code of ['EBUSY', 'EPERM', 'EACCES'] as const) {
      vi.resetModules();
      vi.doMock('node:fs/promises', async (importOriginal) => {
        const actual = (await importOriginal()) as Record<string, unknown>;
        return {
          ...actual,
          readFile: vi.fn().mockRejectedValue(Object.assign(new Error(code), { code })),
        };
      });
      try {
        const mod = await import('./asset-catalog-lock.js');
        expect(
          await mod.acquireAssetCatalogLock({
            lockPath,
            lockWaitMs: 30,
            ownerToken,
            onAcquired: () => undefined,
            writeOwnerToken: async (handle, token) => handle.writeFile(token),
          }),
        ).toBe(false);
      } finally {
        vi.doUnmock('node:fs/promises');
        vi.resetModules();
      }
    }
  });
});
