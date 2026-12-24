// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AssetCardAudition } from './AssetCardAudition.js';
import { libraryAudioAudition } from './library-audio-audition.js';
import { ASSET_LIBRARY_CHANGED_EVENT, AssetLibraryPanel } from './AssetLibraryPanel.js';
import type { BrowserAsset } from './control-plane-client.js';
import type * as Desktop from './desktop-client.js';

const read = vi.hoisted(() => vi.fn<typeof Desktop.readDesktopLibraryOriginal>());
vi.mock('./desktop-client.js', async (original) => ({
  ...(await original<typeof Desktop>()),
  readDesktopLibraryOriginal: read,
}));
vi.mock('./LibraryWaveform.js', () => ({
  LibraryWaveform: ({ progress }: { progress?: number }) => <canvas data-progress={progress} />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  read.mockReset();
  vi.unstubAllGlobals();
});

function asset(name: string, digit: string, seconds: number): BrowserAsset {
  const sha256 = digit.repeat(64);
  return {
    id: 'joylib-' + sha256,
    sha256,
    bytes: 4,
    kind: 'audio',
    displayName: name,
    projectId: 'p',
    createdAt: 1,
    cloudBacked: false,
    descriptor: { mimeType: 'audio/wav', durationUs: seconds * 1_000_000 },
  };
}

function fakeMedia() {
  const node = document.createElement('audio');
  let duration = NaN;
  Object.defineProperty(node, 'duration', { get: () => duration });
  const play = vi.fn(async () => {});
  const pause = vi.fn();
  const load = vi.fn();
  Object.assign(node, { play, pause, load });
  return {
    node,
    play,
    pause,
    load,
    metadata(seconds: number) {
      duration = seconds;
      node.dispatchEvent(new Event('loadedmetadata'));
    },
  };
}

function pointer(node: HTMLButtonElement, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 7 },
  });
  node.dispatchEvent(event);
}

function key(node: HTMLElement, value: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    key: value,
    ...options,
  });
  node.dispatchEvent(event);
  return event.defaultPrevented;
}

it('keeps verified Library play, pointer scrubbing, focus keys and source cleanup on the cards', async () => {
  const left = asset('Left.wav', 'a', 20);
  const right = asset('Right.wav', 'b', 10);
  const primary = 'C:/library-primary';
  const additional = 'C:/library-extra';
  let witness = 'extra-1';
  const invoke = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
    if (channel === 'desktop.asset-library.get-settings')
      return { directory: primary, additionalDirectories: [additional] };
    if (channel === 'desktop.asset-library.get-catalog')
      return payload?.['directory'] === additional
        ? { libraryRoot: additional, libraryWitness: witness, assets: [right] }
        : { libraryRoot: primary, libraryWitness: 'primary-1', assets: [left] };
    return undefined;
  });
  vi.stubGlobal('joyDesktop', { channels: [], invoke });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: vi.fn((blob: File) => `blob:${blob.name}`),
      revokeObjectURL: revoke,
    }),
  );
  read.mockImplementation(async (_witness, item) => new File(['abcd'], item.displayName));
  const created: ReturnType<typeof fakeMedia>[] = [];
  vi.stubGlobal('Audio', function () {
    const media = fakeMedia();
    created.push(media);
    return media.node;
  });

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(<AssetLibraryPanel projectId="p" storage={storage} />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-panel-tab-id="audio"]')?.click();
    });
    expect(container.querySelectorAll('.asset-card')).toHaveLength(2);
    const first = button('Play Left.wav');
    await act(async () => first.click());
    expect(read).toHaveBeenNthCalledWith(1, 'primary-1', left);
    expect(created[0]?.play).toHaveBeenCalledOnce();
    await act(async () => created[0]?.metadata(20));

    const waveform = button('Scrub Right.wav');
    vi.spyOn(waveform, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 30));
    await act(async () => pointer(waveform, 'pointerdown', 200));
    expect(document.activeElement).toBe(waveform);
    expect(read).toHaveBeenNthCalledWith(2, 'extra-1', right);
    expect(created[0]?.pause).toHaveBeenCalledOnce();
    expect(created[0]?.node.hasAttribute('src')).toBe(false);
    expect(revoke).toHaveBeenCalledWith('blob:Left.wav');
    expect(created[1]?.play).not.toHaveBeenCalled();
    await act(async () => pointer(waveform, 'pointermove', 250));
    await act(async () => pointer(waveform, 'pointerup', 250));
    await act(async () => created[1]?.metadata(10));
    expect(created[1]?.node.currentTime).toBe(7.5);
    expect(created[1]?.play).toHaveBeenCalledOnce();
    expect(waveform.querySelector('canvas')?.dataset.progress).toBe('0.75');
    expect(container.querySelectorAll('.asset-card')).toHaveLength(2);
    expect(container.querySelector('.asset-preview')).toBeNull();

    await act(async () => {
      expect(key(waveform, ' ', { isComposing: true })).toBe(false);
      expect(key(waveform, ' ', { repeat: true })).toBe(true);
    });
    expect(created[1]?.pause).not.toHaveBeenCalled();
    const card = waveform.closest('li')!;
    const textarea = document.createElement('textarea');
    card.append(textarea);
    expect(key(textarea, ' ')).toBe(false);
    expect(key(textarea, 'Escape')).toBe(false);
    textarea.remove();
    await act(async () => {
      expect(key(waveform, ' ')).toBe(true);
    });
    expect(created[1]?.pause).toHaveBeenCalledOnce();
    expect(waveform.querySelector('canvas')?.dataset.progress).toBe('0.75');
    await act(async () => {
      expect(key(waveform, 'Escape')).toBe(true);
    });
    expect(created[1]?.node.hasAttribute('src')).toBe(false);
    expect(revoke).toHaveBeenCalledWith('blob:Right.wav');

    await act(async () => button('Play Right.wav').click());
    witness = 'extra-2';
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
    });
    expect(created[2]?.node.hasAttribute('src')).toBe(false);
    await act(async () => button('Play Right.wav').click());
    expect(read).toHaveBeenLastCalledWith('extra-2', right);
    await act(async () => pointer(waveform, 'pointerdown', 180));
    await act(async () => pointer(waveform, 'pointercancel', 180));
    expect(created[3]?.node.hasAttribute('src')).toBe(false);

    await act(async () => button('Play Right.wav').click());
    expect(created[4]?.node.hasAttribute('src')).toBe(true);
    await act(async () => root.render(null));
    expect(created[4]?.node.hasAttribute('src')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
it('lets a waveform click add once while dragging scrubs without adding', async () => {
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const add = vi.fn();
  const seek = vi.spyOn(libraryAudioAudition, 'seek').mockImplementation(() => {});
  const source = { owner: Symbol(), key: 'scrub-test', duration: 10, resolve: vi.fn() };
  try {
    await act(async () =>
      root.render(
        <div onClick={add}>
          <AssetCardAudition source={source} name="A" assetId="a" addLabel="Add A to timeline" />
        </div>,
      ),
    );
    const waveform = node.querySelector<HTMLButtonElement>('[aria-label="Add A to timeline"]')!;
    vi.spyOn(waveform, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 30));
    await act(async () => {
      pointer(waveform, 'pointerdown', 100);
      pointer(waveform, 'pointerup', 100);
      waveform.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    expect(add).toHaveBeenCalledOnce();
    expect(seek).not.toHaveBeenCalled();
    await act(async () => {
      pointer(waveform, 'pointerdown', 100);
      pointer(waveform, 'pointermove', 140);
      pointer(waveform, 'pointerup', 140);
      waveform.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    expect(add).toHaveBeenCalledOnce();
    expect(seek).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.restoreAllMocks();
  }
});
