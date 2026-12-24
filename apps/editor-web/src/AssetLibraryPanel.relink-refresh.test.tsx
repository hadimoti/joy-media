// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import type { RelinkCache } from './media-relink.js';
import type * as OriginalCacheModule from './opfs-original-asset-cache.js';
import { createMissingMediaHost } from './missing-media-host.js';
import { missingLibraryMediaCache } from './missing-library-media-cache.js';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';

const state = vi.hoisted(() => ({ cache: undefined as unknown }));
vi.mock('./opfs-original-asset-cache.js', async (load) => ({
  ...(await load<typeof OriginalCacheModule>()),
  openOpfsOriginalAssetCache: async () => state.cache,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  missingLibraryMediaCache.clearAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('refreshes an unavailable media card after real exact recovery, but not on failure or cancel', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => 'blob:recovered'),
      revokeObjectURL: vi.fn(),
    }),
  );
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const bytes = Buffer.from('matching synthetic video');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const id = `joylib-${sha256}`;
  const record = {
    id,
    kind: 'video' as const,
    displayName: 'green.mp4',
    sha256,
    bytes: bytes.length,
    descriptor: { mimeType: 'video/mp4' },
  };
  const asset = {
    ...record,
    projectId: 'project-1',
    createdAt: 1,
    cloudBacked: false,
    relativePath: `video/${id}`,
  };
  let saved: Blob | undefined;
  const cache: RelinkCache = {
    get: async () => saved,
    put: async (_descriptor, file) => {
      saved = file;
    },
    putIfAbsent: async (_descriptor, file, guard) => {
      if (saved || guard?.stillWanted?.() === false) return false;
      saved = file;
      return true;
    },
    supportsGuardedWrite: () => true,
  };
  state.cache = cache;
  const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
    makeVideoClip('clip', 0, SECOND_US, { assetId: id }),
  ]);
  const session = {
    visualProject: { id: 'visual', assets: { [id]: record } } as unknown as JoyProjectV1,
    timelineProject: timeline,
    historyEntries: [],
    historyCursorSequence: 0,
    dispatchCompound: vi.fn(),
  };
  const host = createMissingMediaHost(session, async () => cache);
  vi.stubGlobal('joyDesktop', undefined);
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: [],
      invoke: async (channel: string) =>
        channel === 'desktop.asset-library.get-catalog'
          ? { assets: [asset] }
          : channel === 'desktop.asset-library.get-settings'
            ? { directory: 'C:/library' }
            : undefined,
    },
  });
  const changed = vi.fn();
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AssetLibraryPanel
          projectId="project-1"
          storage={storage}
          missingMedia={{ host, revision: 'r1', onChanged: changed }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    const card = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Preview green.mp4"]')!;
    expect(card().dataset.source).toBe('library');
    await act(async () => {
      card().querySelector('video')?.dispatchEvent(new Event('error'));
    });
    expect(card().dataset.source).toBe('none');
    const review = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Review',
    )!;
    await act(async () => {
      review.click();
    });
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Relink green.mp4"]')!;
    input.focus();
    const choose = async (files: unknown[]) => {
      Object.defineProperty(input, 'files', { configurable: true, value: files });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await choose([]);
    await choose([new NodeBlob(['not the right content'], { type: 'video/mp4' })]);
    expect(changed).not.toHaveBeenCalled();
    expect(card().dataset.source).toBe('none');
    expect(document.activeElement).toBe(input);
    await choose([new NodeBlob([bytes], { type: 'video/mp4' })]);
    expect(changed).toHaveBeenCalledOnce();
    expect(card().dataset.source).toBe('opfs');
    expect(card().querySelector('video')?.getAttribute('src')).toBe('blob:recovered');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'joyDesktop');
  }
});
