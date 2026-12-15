import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import {
  openMonitorOriginal,
  prepareMonitorProxy,
  resolveRevalidatedPreview,
} from './monitor-proxy-playback.js';
import type { ProjectMediaResolver } from './project-media-resolver.js';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { SavedOriginalTransientError } from './saved-folder-export-original.js';
import { SHIPPED_SAMPLES } from './shipped-samples.js';

const request = vi.hoisted(() => vi.fn());
const openOriginal = vi.hoisted(() => vi.fn());
vi.mock('./folder-proxy-client.js', () => ({ requestFolderProxy: request }));
vi.mock('./saved-folder-export-original.js', () => ({
  openSavedFolderExportOriginal: openOriginal,
  SavedOriginalTransientError: class SavedOriginalTransientError extends Error {},
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  request.mockReset();
  openOriginal.mockReset();
});

/** Execute the actual App decision with all non-authority prerequisites satisfied. */
const appProxyEligible = (() => {
  const source = ts.createSourceFile(
    'App.tsx',
    readFileSync(new URL('./App.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const conditions: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'prepareMonitorProxy'
    ) {
      let owner: ts.Node | undefined = node.parent;
      while (owner !== undefined && !ts.isIfStatement(owner)) owner = owner.parent;
      if (owner !== undefined) conditions.push(owner.expression.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (conditions.length !== 1) throw new Error('Expected one App proxy preparation boundary');
  return new Function(
    'activeOriginal',
    `const play = true, proxyPlaybackRef = { current: true };
     const clip = { reversed: false, playbackRate: 1 }, transition = undefined;
     const revision = 'r', matchesSavedDraft = () => true, sha256 = 'a'.repeat(64);
     return Boolean(${conditions[0]});`,
  ) as (original: Awaited<ReturnType<typeof openMonitorOriginal>>) => boolean;
})();

function setup() {
  const fork = { resolveForExport: vi.fn(async () => ({ url: 'original' })), clear: vi.fn() };
  const element = () => ({ getAttribute: vi.fn(() => null) }) as unknown as HTMLVideoElement;
  const leaseRef: { current: { dispose(): void } | undefined } = { current: undefined };
  let owner = true;
  const options = {
    projectId: 'p',
    revision: 'r',
    assetId: 'a',
    sha256: 'a'.repeat(64),
    fork: fork as unknown as ProjectMediaResolver,
    video: element(),
    audio: element(),
    leaseRef,
    ownerCurrent: () => owner,
    validate: vi.fn(async () => undefined),
    onInvalid: vi.fn(),
  };
  return {
    fork,
    options,
    stopOwner: () => {
      owner = false;
    },
  };
}

it('releases a late result without disturbing a newer operation', async () => {
  let finish!: (value: unknown) => void;
  request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { fork, options, stopOwner } = setup();
  const pending = prepareMonitorProxy(options);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const oldLease = options.leaseRef.current!;
  stopOwner();
  oldLease.dispose();
  const next = { dispose: vi.fn() };
  options.leaseRef.current = next;
  const release = vi.fn();
  finish({ kind: 'ready', url: 'blob:old', dispose: release });
  expect(await pending).toEqual({ kind: 'stale' });
  expect(release).toHaveBeenCalledOnce();
  expect(fork.clear).toHaveBeenCalledOnce();
  expect(options.leaseRef.current).toBe(next);
  expect(next.dispose).not.toHaveBeenCalled();
});

it('reports a live-original change for the active owner', async () => {
  vi.useFakeTimers();
  request.mockResolvedValue({ kind: 'ready', url: 'blob:proxy', dispose: vi.fn() });
  const { options } = setup();
  const result = await prepareMonitorProxy(options);
  expect(result.kind).toBe('ready');
  options.validate.mockRejectedValueOnce(new Error('changed'));
  await vi.advanceTimersByTimeAsync(500);
  expect(options.onInvalid).toHaveBeenCalledOnce();
  options.leaseRef.current?.dispose();
});

it('classifies an active original validation failure as invalid before proxy publication', async () => {
  const { options } = setup();
  options.validate.mockRejectedValueOnce(new Error('original changed'));
  expect(await prepareMonitorProxy(options)).toEqual({ kind: 'invalid' });
  expect(request).not.toHaveBeenCalled();
  expect(options.leaseRef.current).toBeUndefined();
});

it('refuses a cached paused frame after mutation and permits it after original recovery', async () => {
  let changed = true;
  const oldBlob = { url: 'blob:old' };
  const resolve = vi.fn(async () => oldBlob);
  const createFork = () => ({
    resolveForExport: vi.fn(async () => ({})),
    assertLiveOriginalsCurrent: vi.fn(async () => {
      if (changed) throw new Error('changed');
    }),
    clear: vi.fn(),
  });
  const badFork = createFork();
  await expect(
    resolveRevalidatedPreview({
      fork: badFork as unknown as ProjectMediaResolver,
      assetId: 'a',
      resolve,
      current: () => true,
    }),
  ).rejects.toThrow('changed');
  expect(resolve).not.toHaveBeenCalled();
  expect(badFork.clear).toHaveBeenCalledOnce();
  changed = false;
  const goodFork = createFork();
  await expect(
    resolveRevalidatedPreview({
      fork: goodFork as unknown as ProjectMediaResolver,
      assetId: 'a',
      resolve,
      current: () => true,
    }),
  ).resolves.toBe(oldBlob);
  expect(goodFork.assertLiveOriginalsCurrent).toHaveBeenCalledTimes(2);
  expect(goodFork.clear).toHaveBeenCalledOnce();
});

it('retains a verified direct-original lease and fails closed on unavailable live checks', async () => {
  const original = { assertLive: vi.fn(async () => {}), release: vi.fn() };
  const asset = { id: 'a', kind: 'video' } as AssetRecordV1;
  openOriginal.mockResolvedValueOnce(original);
  const lease = await openMonitorOriginal('p', 'r', 'a', asset);
  expect(appProxyEligible(lease)).toBe(true);
  await lease?.check();
  expect(original.assertLive).toHaveBeenCalledTimes(2);
  lease?.dispose();
  expect(original.release).toHaveBeenCalledOnce();
  openOriginal.mockResolvedValueOnce({
    assertLive: vi.fn().mockRejectedValue(new SavedOriginalTransientError()),
    release: original.release,
  });
  await expect(openMonitorOriginal('p', 'r', 'a', asset)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
  expect(original.release).toHaveBeenCalledTimes(2);
  openOriginal.mockRejectedValueOnce(new SavedOriginalTransientError());
  await expect(openMonitorOriginal('p', 'r', 'a', asset)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
  openOriginal.mockResolvedValueOnce(undefined);
  await expect(openMonitorOriginal('p', 'r', 'a', asset)).rejects.toThrow(/unavailable/i);
});

it('allows preview resolution for an unbound sample named by the packaged manifest', async () => {
  const { bytes, sha256 } = SHIPPED_SAMPLES.get('asset-intro')!;
  const sample: AssetRecordV1 = {
    id: 'asset-intro',
    kind: 'video',
    displayName: 'Intro',
    bytes,
    sha256,
  };
  openOriginal.mockResolvedValue(undefined);
  await expect(openMonitorOriginal('p', 'r', sample.id, sample)).resolves.toBeUndefined();
  const nonReferenceRecords: AssetRecordV1[] = [
    { ...sample, id: 'folder-import-d4f20d79bf39c6d44cf004a7e7061765' },
    { ...sample, sha256: 'a'.repeat(64) },
    { ...sample, bytes: bytes - 1 },
    { ...sample, originalIdentity: { state: 'unresolved-import' } },
  ];
  for (const asset of nonReferenceRecords)
    await expect(openMonitorOriginal('p', 'r', asset.id, asset)).rejects.toThrow(/unavailable/i);
  await expect(openMonitorOriginal('p', 'r', 'another-asset', sample)).rejects.toThrow(
    /unavailable/i,
  );
  openOriginal.mockRejectedValueOnce(new SavedOriginalTransientError());
  await expect(openMonitorOriginal('p', 'r', sample.id, sample)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
});

it('keeps an unbound sharp sample outside the folder-proxy preparation boundary', async () => {
  const { bytes, sha256, mimeType } = SHIPPED_SAMPLES.get('asset-product-sharp')!;
  const sample: AssetRecordV1 = {
    id: 'asset-product-sharp',
    kind: 'video',
    displayName: 'Product',
    bytes,
    sha256,
    descriptor: { mimeType },
  };
  openOriginal.mockResolvedValueOnce(undefined);
  const original = await openMonitorOriginal(
    'timeline-elements-showcase-v3',
    'r',
    sample.id,
    sample,
  );
  expect(original).toBeUndefined();
  expect(appProxyEligible(original)).toBe(false);
  expect(request).not.toHaveBeenCalled();
});

it('allows pinned local playback only when an explicitly unbound project remains unbound', async () => {
  const projectId = 'legacy-native-project';
  const asset: AssetRecordV1 = {
    id: 'joylib-' + 'b'.repeat(64),
    kind: 'video',
    displayName: 'Imported',
    bytes: 42,
    sha256: 'b'.repeat(64),
  };
  const inspect = vi.fn().mockResolvedValueOnce({ kind: 'unbound' }).mockResolvedValueOnce({
    kind: 'ready',
    revision: 'new-folder-revision',
  });
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: {
      channels: [
        'desktop.media.project.folder.preview',
        'desktop.media.project.folder.preview.release',
        'desktop.media.project.folder.import-stream',
      ],
      invoke: inspect,
    },
  });
  const pinned = vi.fn(async () => {});
  openOriginal.mockResolvedValueOnce(undefined);
  const lease = await openMonitorOriginal(projectId, 'r', asset.id, asset, pinned);
  expect(pinned).toHaveBeenCalledWith(false);
  expect(inspect).toHaveBeenCalledWith('desktop.media.project.folder.import-stream', {
    version: 1,
    projectId,
    request: { action: 'inspect' },
  });
  expect(appProxyEligible(lease)).toBe(false);

  openOriginal.mockResolvedValueOnce(undefined);
  await expect(openMonitorOriginal(projectId, 'r', asset.id, asset, pinned)).rejects.toThrow(
    'The saved project folder binding changed or is unavailable.',
  );
  openOriginal.mockRejectedValueOnce(new SavedOriginalTransientError());
  await expect(openMonitorOriginal(projectId, 'r', asset.id, asset, pinned)).rejects.toBeInstanceOf(
    SavedOriginalTransientError,
  );
  expect(pinned).toHaveBeenCalledTimes(2);
  expect(request).not.toHaveBeenCalled();
});

it('times out a hung native open and releases a late successful handle', async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  openOriginal.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = openMonitorOriginal('p', 'r', 'a', { id: 'a', kind: 'video' } as AssetRecordV1);
  const rejection = expect(pending).rejects.toThrow(/timed out/i);
  await vi.advanceTimersByTimeAsync(30_000);
  await rejection;
  const release = vi.fn();
  finish({ release });
  await Promise.resolve();
  expect(release).toHaveBeenCalledOnce();
});

it('falls back after a producer rejection only when original authority still verifies', async () => {
  request.mockRejectedValue(new Error('producer failed'));
  const good = setup();
  expect(await prepareMonitorProxy(good.options)).toEqual({ kind: 'unavailable' });
  expect(good.options.validate).toHaveBeenCalledTimes(3);
  const changed = setup();
  changed.options.validate
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('original changed'));
  expect(await prepareMonitorProxy(changed.options)).toEqual({ kind: 'invalid' });
  const stale = setup();
  request.mockImplementationOnce(async () => {
    stale.stopOwner();
    throw new Error('producer failed');
  });
  expect(await prepareMonitorProxy(stale.options)).toEqual({ kind: 'stale' });
  expect(stale.options.onInvalid).not.toHaveBeenCalled();
});
