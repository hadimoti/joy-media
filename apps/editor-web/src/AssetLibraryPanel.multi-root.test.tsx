// @vitest-environment jsdom
// @vitest-environment-options {"url":"joy-media-app://renderer/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';
import type { BrowserAsset } from './control-plane-client.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const primaryRoot = 'C:/library-primary';
const smallRoot = 'C:/library-small';
const largeRoot = 'C:/library-large';
const smallBytes = new TextEncoder().encode('abc');
const smallSha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function libraryAsset(sha256: string, bytes: number): BrowserAsset {
  return {
    id: `joylib-${sha256}`,
    projectId: '',
    kind: 'video',
    displayName: 'clip.mp4',
    sha256,
    bytes,
    descriptor: { mimeType: 'video/mp4' },
    createdAt: 1,
    cloudBacked: false,
  };
}

const smallAsset = libraryAsset(smallSha256, smallBytes.byteLength);
const largeAsset = libraryAsset('b'.repeat(64), 33 * 1024 * 1024);
const storage = {
  getItem: (): string | null => null,
  setItem: (): void => undefined,
  removeItem: (): void => undefined,
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let restoreBridge: (() => void) | undefined;
let restoreFetch: (() => void) | undefined;

function installBridge() {
  const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  const invoke = vi.fn(
    async (channel: string, payload?: Record<string, unknown>): Promise<unknown> => {
      if (channel === 'desktop.asset-library.get-settings')
        return { directory: primaryRoot, additionalDirectories: [smallRoot, largeRoot] };
      if (channel === 'desktop.asset-library.get-catalog') {
        const directory = payload?.['directory'];
        if (directory === undefined || directory === primaryRoot)
          return { libraryRoot: primaryRoot, libraryWitness: 'primary-witness', assets: [] };
        if (directory === smallRoot)
          return { libraryRoot: smallRoot, libraryWitness: 'small-witness', assets: [smallAsset] };
        if (directory === largeRoot)
          return { libraryRoot: largeRoot, libraryWitness: 'large-witness', assets: [largeAsset] };
      }
      return undefined;
    },
  );
  Object.defineProperty(window, 'joyDesktop', {
    value: { channels: ['desktop.asset-library.read-original'], invoke },
    configurable: true,
    writable: true,
  });
  restoreBridge = () => {
    if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
    else Object.defineProperty(window, 'joyDesktop', priorBridge);
    restoreBridge = undefined;
  };
  return invoke;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function renderPanel(props: {
  readonly onImportFilesToTimeline: (files: readonly File[]) => void | Promise<void>;
  readonly onImportLibraryToTimeline: (
    witness: string,
    asset: BrowserAsset,
  ) => void | Promise<void>;
}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AssetLibraryPanel projectId="project-1" storage={storage} {...props} />);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AssetLibraryPanel multiple library roots', () => {
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    restoreBridge?.();
    restoreFetch?.();
  });

  it('keeps same-name assets root-bound and streams large originals from their witness root', async () => {
    const invoke = installBridge();
    const fetchMock = vi.fn(async () => {
      throw new Error('No derivatives in the fixture.');
    });
    const priorFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };
    const importSmall = vi.fn(async (_files: readonly File[]) => undefined);
    const importLarge = vi.fn(async (_witness: string, _asset: BrowserAsset) => undefined);

    await renderPanel({
      onImportFilesToTimeline: importSmall,
      onImportLibraryToTimeline: importLarge,
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flush();
    });

    expect(container?.querySelectorAll('.asset-card-name')).toHaveLength(2);
    expect(
      [...container!.querySelectorAll('.asset-card-name')].map((node) => node.textContent),
    ).toEqual(['clip.mp4', 'clip.mp4']);
    const smallButton = container?.querySelector<HTMLButtonElement>(
      `[aria-label="Add clip.mp4 from ${smallRoot} to timeline"]`,
    );
    const largeButton = container?.querySelector<HTMLButtonElement>(
      `[aria-label="Add clip.mp4 from ${largeRoot} to timeline"]`,
    );
    expect(smallButton).not.toBeNull();
    expect(largeButton).not.toBeNull();

    expect(invoke).not.toHaveBeenCalledWith(
      'desktop.asset-library.read-original',
      expect.anything(),
    );
    expect(importSmall).not.toHaveBeenCalled();

    await act(async () => {
      largeButton?.click();
      await flush();
    });
    expect(importLarge).toHaveBeenCalledWith('large-witness', largeAsset);
  });
});
