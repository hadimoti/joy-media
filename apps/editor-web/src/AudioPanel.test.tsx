// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  AudioPanel,
  prepareAudioCommandState,
  selectAudioReasoningProvider,
  selectConnectedAudioWorker,
} from './AudioPanel.js';
import {
  BrowserControlPlaneClient,
  type BrowserReasoningProvider,
  type BrowserWorker,
} from './control-plane-client.js';
import { EMPTY_AUDIO_STATE } from './audio-session.js';
import { applyAudioCommand } from '@joy-media/commands';

describe('Mixer preview meters', () => {
  it('measures stereo peaks, clears on silence, and labels unsupported or unavailable paths', async () => {
    vi.useFakeTimers();
    const reactEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousReactEnv = reactEnv.IS_REACT_ACT_ENVIRONMENT;
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const analyser = (sample: number) =>
      ({
        fftSize: 8,
        getFloatTimeDomainData: (target: Float32Array) => target.fill(sample),
      }) as unknown as AnalyserNode;
    let current:
      | { left: AnalyserNode; right: AnalyserNode; position: 'pre-track' | 'post-master' }
      | null
      | undefined = { left: analyser(0), right: analyser(0.5), position: 'pre-track' };
    const read = vi.fn(() => current);
    const render = async () =>
      act(async () =>
        root.render(
          <AudioPanel
            clipIds={['audio', 'video']}
            clipLabels={{ audio: 'Voice', video: 'Picture' }}
            meterClipIds={['audio']}
            meterScope="project"
            readClipAnalyser={read}
            audioState={EMPTY_AUDIO_STATE}
            onAudioChange={() => undefined}
          />,
        ),
      );
    try {
      await render();
      const mix = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Mix',
      );
      expect(mix).toBeDefined();
      await act(async () => mix!.click());
      let meter = container.querySelector('[role="meter"][aria-label="Preview level Voice"]');
      expect(meter?.getAttribute('aria-valuenow')).toBe('90');
      expect(meter?.getAttribute('title')).toContain('before track and master');
      current = { left: analyser(0), right: analyser(0.5), position: 'post-master' };
      await act(async () => vi.advanceTimersByTime(100));
      expect(meter?.getAttribute('title')).toContain('after master');
      expect(container.textContent).toContain('Preview meter unavailable');
      current = null;
      await act(async () => vi.advanceTimersByTime(100));
      meter = container.querySelector('[role="meter"][aria-label="Preview level Voice"]');
      expect(meter?.getAttribute('aria-valuenow')).toBe('0');
      current = undefined;
      await act(async () => vi.advanceTimersByTime(100));
      expect(
        container.querySelector('[role="meter"][aria-label="Preview level Voice"]'),
      ).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
      if (previousReactEnv === undefined) delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
      else reactEnv.IS_REACT_ACT_ENVIRONMENT = previousReactEnv;
    }
  });
});

describe('AudioPanel Enhance workspace', () => {
  it('skips retired reasoning providers and keeps OpenRouter', () => {
    const providers: readonly BrowserReasoningProvider[] = [
      { providerId: 'joy-hosted', state: 'healthy', models: [], adapterVersion: 'v1' },
      { providerId: 'kilo', state: 'configured', models: [], adapterVersion: 'v1' },
      { providerId: 'openrouter', state: 'healthy', models: [], adapterVersion: 'v1' },
    ];
    expect(selectAudioReasoningProvider(providers)?.providerId).toBe('openrouter');
  });

  it('selects a capable recent Worker instead of depending on API list order', () => {
    const renderWorker: BrowserWorker = {
      id: 'render-worker',
      paired: true,
      revoked: false,
      capabilities: ['render.export'],
      lastSeenAt: 1_000,
    };
    const audioWorker: BrowserWorker = {
      id: 'audio-worker',
      paired: true,
      revoked: false,
      capabilities: ['audio.ml-denoise'],
      lastSeenAt: 1_000,
    };

    expect(selectConnectedAudioWorker([renderWorker, audioWorker], 1_001)?.id).toBe('audio-worker');
    expect(selectConnectedAudioWorker([renderWorker], 1_001)).toBeUndefined();
    expect(selectConnectedAudioWorker([audioWorker], 36_001)).toBeUndefined();
  });

  it('hydrates a newly visible clip before applying a mix command', () => {
    const hydrated = prepareAudioCommandState(EMPTY_AUDIO_STATE, ['voice-1']);
    const { state } = applyAudioCommand(hydrated, {
      type: 'audioClip.setGain',
      payload: { clipId: 'voice-1', gain: 1.25 },
    });

    expect(state.clips['voice-1']).toMatchObject({ gain: 1.25 });
  });

  it('server-renders a scoped, review-before-apply Enhance workspace', () => {
    const markup = renderToStaticMarkup(
      <AudioPanel
        clipIds={['voice-a', 'voice-b']}
        audioState={EMPTY_AUDIO_STATE}
        onAudioChange={() => undefined}
        onRunBrowserDsp={() => undefined}
      />,
    );

    expect(markup.indexOf('Enhance target')).toBeLessThan(markup.indexOf('Choose an enhancement'));
    expect(markup).toContain('Voice Polish');
    // Before a choice there is no processing plan and no review button (T-D15).
    expect(markup).not.toContain('Processing plan');
    expect(markup).not.toContain('3/3 ready');
    expect(markup).not.toContain('aria-label="Review Voice Polish changes"');
    expect(markup).toContain('audio-enhance-heading-icon');
    expect(markup).toContain('audio-enhance-runtime-button');
    expect(markup).toMatch(/audio-enhance-runtime-button[^>]*><svg/);
    expect(markup).not.toContain('icon-button-labeled audio-enhance-primary');
    expect(markup).toContain('audio-workflow-card-icon');
    expect(markup).toContain('audio-workflow-step-icon');
    // The engine status is in an info popover, closed until it is opened (T-D15).
    expect(markup).toContain('aria-label="Engine status"');
    expect(markup).not.toContain('Browser DSP ready');
    expect(markup).not.toContain('Local Worker disconnected');
    expect(markup).not.toContain('<strong>0G</strong>RAM');
    expect(markup).not.toContain('Local device disconnected');
    expect(markup).not.toContain('Worker');
    expect(markup).toContain('Timeline');
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('audio-workflow-icon');
    expect(markup).not.toContain('Capability Library');
  });

  it('keeps the current Enhance, Mix, and Runtime tabs without legacy markers', () => {
    const markup = renderToStaticMarkup(
      <AudioPanel
        clipIds={['voice-a']}
        audioState={EMPTY_AUDIO_STATE}
        onAudioChange={() => undefined}
        onRunBrowserDsp={() => undefined}
      />,
    );

    expect(markup).not.toContain('data-audio-route');
    expect(markup).not.toContain('>Studio</button>');
    expect(markup).not.toContain('>Models</button>');
    expect(markup).toContain('>Enhance</button>');
    expect(markup).toContain('>Mix</button>');
    expect(markup).toContain('>Runtime</button>');
  });

  it('renders real-time DSP pills for DeepFilterNet and Normalization in Enhance and Mix views', () => {
    const markup = renderToStaticMarkup(
      <AudioPanel
        clipIds={['voice-a']}
        audioState={EMPTY_AUDIO_STATE}
        onAudioChange={() => undefined}
        onRunBrowserDsp={() => undefined}
      />,
    );

    expect(markup).toContain('timeline-audio-dsp-pills');
    expect(markup).toContain('audio-dsp-pill dsp-dfn');
    expect(markup).toContain('audio-dsp-pill dsp-norm');
    expect(markup).toContain('Noise reduction');
    expect(markup).toContain('Loudness');
    expect(markup).not.toContain('>DFN<');
    expect(markup).not.toContain('>NORM<');
  });
});
