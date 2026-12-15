import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProjectWaveformResolver } from './project-waveform-source.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'joy-project-waveform-test-'));
  roots.push(root);
  return root;
}
const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const request = { projectId: 'project', projectAssetId: 'asset', revision: 'r1' };
const token = 'ab'.repeat(24);
function fixture() {
  const folder = {
    openSavedOriginalForWaveform: vi.fn(async () => ({
      kind: 'opened',
      token,
      projectId: request.projectId,
      assetId: request.projectAssetId,
      revision: request.revision,
      sha256,
      bytes: bytes.length,
    })),
    checkSavedOriginalLive: vi.fn(async () => ({ kind: 'current' as const, revision: 'r1' })),
    releaseSavedOriginal: vi.fn(async () => undefined),
    serveSavedOriginal: vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 2));
              controller.enqueue(bytes.subarray(2, 5));
              controller.enqueue(bytes.subarray(5));
              controller.close();
            },
          }),
        ),
    ),
  };
  return folder;
}
function resolver(folder: ReturnType<typeof fixture>, root: string) {
  return createProjectWaveformResolver(
    folder as unknown as Parameters<typeof createProjectWaveformResolver>[0],
    root,
  );
}

describe('project waveform source lease', () => {
  it('passes through typed missing and stale saved-source outcomes without a lease', async () => {
    const root = await directory();
    for (const kind of ['stale', 'missing'] as const) {
      const folder = { ...fixture(), openSavedOriginalForWaveform: vi.fn(async () => ({ kind })) };
      const resolve = createProjectWaveformResolver(folder, root);
      expect(await resolve(request, new AbortController().signal)).toEqual({ kind });
      expect(folder.serveSavedOriginal).not.toHaveBeenCalled();
      expect(folder.releaseSavedOriginal).not.toHaveBeenCalled();
    }
  });

  it('streams verified blocks to a private file and retains the lease until release', async () => {
    const root = await directory();
    const folder = fixture();
    const result = await resolver(folder, root)(request, new AbortController().signal);
    expect(result.kind).toBe('resolved');
    if (result.kind !== 'resolved') throw new Error('Expected resolved source');
    expect(new Uint8Array(await readFile(result.source.path))).toEqual(bytes);
    expect(result.source.witness).toEqual({ sha256, sourceBytes: bytes.length });
    expect(folder.releaseSavedOriginal).not.toHaveBeenCalled();
    expect(await result.source.revalidate()).toBe(true);
    folder.checkSavedOriginalLive.mockResolvedValue({ kind: 'current', revision: 'r2' });
    expect(await result.source.revalidate()).toBe(false);
    if (!result.source.release) throw new Error('Expected project source cleanup');
    await result.source.release();
    await result.source.release();
    expect(folder.releaseSavedOriginal).toHaveBeenCalledExactlyOnceWith('project', token);
    expect(result.source.isCurrent()).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses mismatched content and cleans up the lease and temporary file', async () => {
    const root = await directory();
    const folder = fixture();
    folder.serveSavedOriginal.mockResolvedValue(new Response(Uint8Array.of(6, 5, 4, 3, 2, 1)));
    expect(await resolver(folder, root)(request, new AbortController().signal)).toEqual({
      kind: 'stale',
    });
    expect(folder.releaseSavedOriginal).toHaveBeenCalledExactlyOnceWith('project', token);
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses a revision changed during streaming and cleans up', async () => {
    const root = await directory();
    const folder = fixture();
    folder.checkSavedOriginalLive
      .mockResolvedValueOnce({ kind: 'current', revision: 'r1' })
      .mockResolvedValueOnce({ kind: 'current', revision: 'r2' });
    expect(await resolver(folder, root)(request, new AbortController().signal)).toEqual({
      kind: 'stale',
    });
    expect(folder.releaseSavedOriginal).toHaveBeenCalledExactlyOnceWith('project', token);
    expect(await readdir(root)).toEqual([]);
  });

  it('releases the lease and temporary file when aborted during the stream', async () => {
    const root = await directory();
    const folder = fixture();
    const controller = new AbortController();
    folder.serveSavedOriginal.mockImplementation(async () => {
      controller.abort();
      return new Response(bytes);
    });
    await expect(resolver(folder, root)(request, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(folder.releaseSavedOriginal).toHaveBeenCalledExactlyOnceWith('project', token);
    expect(await readdir(root)).toEqual([]);
  });
});
