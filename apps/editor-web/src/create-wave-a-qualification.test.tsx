// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplatesPanel } from './TemplatesPanel.js';
import { SpeechGenerationPanel } from './SpeechGenerationPanel.js';
import { createWaveformUiLeaseManager } from './audio/waveform-lease.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Wave A Track 2 Create Hub mounted qualification (1B-08, 1C.2-02, 1C.2-05, 1C.2-08)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('1B-08: TemplatesPanel supports direct one-click insertion without blocking confirmation', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onApplyTemplate = vi.fn();
    const showToast = vi.fn();
    const storage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    };

    await act(async () => {
      root!.render(
        <TemplatesPanel
          directInsert
          onApplyTemplate={onApplyTemplate}
          showToast={showToast}
          storage={storage}
        />,
      );
    });

    const firstCard = container.querySelector<HTMLElement>('.template-card')!;
    expect(firstCard).not.toBeNull();
    await act(async () => firstCard.click());
    expect(onApplyTemplate).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('applied'), 'success');
  });

  it('1C.2-05 & 1C.2-08: SpeechGenerationPanel compactRuntimeStatus replaces install prose with concise Settings link', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onOpenRuntimeSettings = vi.fn();
    await act(async () => {
      root!.render(
        <SpeechGenerationPanel
          compactRuntimeStatus
          onOpenRuntimeSettings={onOpenRuntimeSettings}
          modelStatus={[
            {
              modelId: 'kokoro-82m',
              state: 'setup-required',
              reasonCode: 'not-installed',
            },
          ]}
          referenceAssets={[]}
          onGenerate={vi.fn(async () => ({ availability: 'setup-required' as const }))}
          onOpenLocalAssets={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="speech-compact-runtime"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Find Faster Whisper in Local assets');
    expect(container.textContent).not.toContain('restart JOY Media');

    const setupBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="speech-open-runtime-settings"]',
    )!;
    await act(async () => setupBtn.click());
    expect(onOpenRuntimeSettings).toHaveBeenCalledOnce();
  });

  it('1C.2-02: audio/waveform-lease shares bounded waveform cache and retires cleanly on scope switch', async () => {
    const lease = createWaveformUiLeaseManager({ maxEntries: 8 });
    const data = await lease.acquire('voice-card', 'root-a:wav-1', async () => ({
      key: 'root-a:wav-1',
      peaks: [0.25, 0.75, 0.5],
      durationSec: 1.5,
      sampleRate: 48000,
    }));
    expect(data?.peaks).toEqual([0.25, 0.75, 0.5]);
    expect(lease.getCached('root-a:wav-1')?.durationSec).toBe(1.5);
    lease.retireScope();
    expect(lease.snapshot().cachedEntries).toBe(0);
  });
});
