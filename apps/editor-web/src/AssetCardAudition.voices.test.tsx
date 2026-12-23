// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetCardAudition, handleAuditionKey } from './AssetCardAudition.js';
import {
  LibraryAudioAudition,
  libraryAudioAudition,
  type AuditionSource,
} from './library-audio-audition.js';
import { SpeechGenerationPanel } from './SpeechGenerationPanel.js';

vi.mock('./LibraryWaveform.js', () => ({
  LibraryWaveform: ({ progress }: { progress?: number }) => (
    <canvas className="library-waveform" data-progress={progress} data-waveform-state="ready" />
  ),
  ProjectWaveform: ({ progress }: { progress?: number }) => (
    <canvas className="library-waveform" data-progress={progress} data-waveform-state="ready" />
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

function fakeAudioElement() {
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
    emitMetadata(seconds: number) {
      duration = seconds;
      node.dispatchEvent(new Event('loadedmetadata'));
    },
  };
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  libraryAudioAudition.stopAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('1C.2-03: singleton inline audition shared by Media and Voices', () => {
  it('stops Media audition when Voices reference audition starts and revokes released object URLs', async () => {
    const mediaAudio = fakeAudioElement();
    const voicesAudio = fakeAudioElement();
    let created = 0;
    vi.stubGlobal(
      'Audio',
      vi.fn(() => (created++ === 0 ? mediaAudio.node : voicesAudio.node)),
    );

    const mediaRevoke = vi.fn();
    const voicesRevoke = vi.fn();
    const mediaSource: AuditionSource = {
      owner: Symbol('media'),
      key: 'media:track-1',
      duration: 8,
      resolve: async () => ({ url: 'blob:media-1', revoke: mediaRevoke }),
    };
    const voicesSource: AuditionSource = {
      owner: Symbol('voices'),
      key: 'voices:ref-1',
      duration: 6,
      resolve: async () => ({ url: 'blob:voices-1', revoke: voicesRevoke }),
    };

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <div>
          <div data-surface="media">
            <AssetCardAudition name="Media Loop" assetId="m1" source={mediaSource} />
          </div>
          <div data-surface="voices">
            <SpeechGenerationPanel
              modelStatus={[
                { modelId: 'kokoro-82m', state: 'preflight-ready' },
                { modelId: 'chatterbox-en', state: 'preflight-ready' },
                { modelId: 'chatterbox-fa', state: 'preflight-ready' },
              ]}
              referenceAssets={[{ id: 'ref-1', label: 'Narrator Ref' }]}
              onGenerate={async () => ({ availability: 'ready' })}
              onOpenLocalAssets={() => undefined}
              onAuditionReference={(assetId) =>
                assetId === 'ref-1' ? { source: voicesSource } : undefined
              }
            />
          </div>
        </div>,
      );
    });

    // Switch Voices engine to Chatterbox English and select ref-1 so reference audition renders.
    const engineSelect = host.querySelector<HTMLSelectElement>('select[name="engine"]');
    expect(engineSelect).not.toBeNull();
    const setSelect = (el: HTMLSelectElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    await act(async () => {
      setSelect(engineSelect!, 'chatterbox-en');
    });
    const refSelect = host.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]');
    expect(refSelect).not.toBeNull();
    await act(async () => {
      setSelect(refSelect!, 'ref-1');
    });

    const mediaPlayBtn = host.querySelector<HTMLButtonElement>(
      '[data-surface="media"] .asset-card-audition-toggle',
    );
    const voicesPlayBtn = host.querySelector<HTMLButtonElement>(
      '[data-surface="voices"] .asset-card-audition-toggle',
    );
    expect(mediaPlayBtn).not.toBeNull();
    expect(voicesPlayBtn).not.toBeNull();

    // Start Media audition first.
    await act(async () => {
      mediaPlayBtn!.click();
      await Promise.resolve();
      mediaAudio.emitMetadata(8);
    });
    expect(libraryAudioAudition.activeState()?.key).toBe('media:track-1');
    expect(mediaAudio.play).toHaveBeenCalledTimes(1);

    // Start Voices reference audition -> Media audition must stop and revoke its URL!
    await act(async () => {
      voicesPlayBtn!.click();
      await Promise.resolve();
      voicesAudio.emitMetadata(6);
    });
    expect(mediaAudio.pause).toHaveBeenCalled();
    expect(mediaRevoke).toHaveBeenCalledTimes(1);
    expect(libraryAudioAudition.activeState()?.key).toBe('voices:ref-1');
    expect(voicesAudio.play).toHaveBeenCalledTimes(1);

    // stopAll releases Voices audition cleanly on project switch/close.
    await act(async () => {
      libraryAudioAudition.stopAll();
    });
    expect(voicesAudio.pause).toHaveBeenCalled();
    expect(voicesRevoke).toHaveBeenCalledTimes(1);
    expect(libraryAudioAudition.activeState()).toBeUndefined();
  });

  it('keeps Space and Escape isolated inside Voices textarea and IME composition', () => {
    const audio = fakeAudioElement();
    vi.stubGlobal(
      'Audio',
      vi.fn(() => audio.node),
    );
    const source: AuditionSource = {
      owner: Symbol('voices'),
      key: 'voices:ref-2',
      duration: 5,
      resolve: async () => ({ url: 'blob:voices-2', revoke: () => {} }),
    };

    const synthKey = (
      keyValue: string,
      target: EventTarget,
      isComposing = false,
    ): React.KeyboardEvent =>
      ({
        key: keyValue,
        defaultPrevented: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        target,
        nativeEvent: { isComposing },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }) as unknown as React.KeyboardEvent;

    const textarea = document.createElement('textarea');
    document.body.append(textarea);
    const textareaSpace = synthKey(' ', textarea);
    handleAuditionKey(textareaSpace, source);
    expect(textareaSpace.preventDefault).not.toHaveBeenCalled();
    expect(libraryAudioAudition.activeState()).toBeUndefined();

    const card = document.createElement('div');
    const imeSpace = synthKey(' ', card, true);
    handleAuditionKey(imeSpace, source);
    expect(imeSpace.preventDefault).not.toHaveBeenCalled();
    expect(libraryAudioAudition.activeState()).toBeUndefined();

    // Non-editable focused card accepts Space to start and Escape to stop.
    const cardSpace = synthKey(' ', card);
    handleAuditionKey(cardSpace, source);
    expect(cardSpace.preventDefault).toHaveBeenCalledTimes(1);
    expect(libraryAudioAudition.activeState()?.key).toBe('voices:ref-2');

    const cardEsc = synthKey('Escape', card);
    handleAuditionKey(cardEsc, source);
    expect(cardEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(libraryAudioAudition.activeState()).toBeUndefined();

    textarea.remove();
  });

  it('maps pointer scrub position to exact fraction of duration without mutating master mixer', async () => {
    const audio = fakeAudioElement();
    const audition = new LibraryAudioAudition(() => audio.node);
    const source: AuditionSource = {
      owner: Symbol('scrub'),
      key: 'scrub:clip-1',
      duration: 20,
      resolve: async () => ({ url: 'blob:scrub-1', revoke: () => {} }),
    };
    audition.seek(source, 0.25);
    await Promise.resolve();
    audio.emitMetadata(20);
    expect(audio.node.currentTime).toBeCloseTo(5, 3);
    expect(audition.activeState()?.position).toBeCloseTo(5, 3);
    audition.stopAll();
  });

  it('displays < 0:01 instead of 0:00 for sub-second audio assets (V122-08)', async () => {
    const shortSource: AuditionSource = {
      owner: Symbol('sfx'),
      key: 'media:sfx-click',
      duration: 0.35,
      resolve: async () => ({ url: 'blob:sfx-click', revoke: () => {} }),
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    mounted.push({ root, host });
    await act(async () => {
      root.render(<AssetCardAudition name="SFX Click" assetId="sfx-1" source={shortSource} />);
    });
    expect(host.querySelector('.asset-card-audition-time')?.textContent).toBe('< 0:01');
  });
});
