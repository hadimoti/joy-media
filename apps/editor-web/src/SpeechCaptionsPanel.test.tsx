// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { expect, it, vi } from 'vitest';
vi.mock('./CaptionsPanel.js', () => ({
  CaptionsPanel: (props: { speechModelStatus: readonly { state: string }[] }) => (
    <span>{props.speechModelStatus[0]?.state}</span>
  ),
}));
import { SpeechCaptionsPanel } from './SpeechCaptionsPanel.js';

it('reads once at idle, polls every 4s only while active, resets on project change, and stops on unmount', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const speechStatus = vi
    .fn()
    .mockResolvedValueOnce({ models: [{ modelId: 'kokoro-82m', state: 'preflight-ready' }] })
    .mockResolvedValueOnce({
      models: [{ modelId: 'kokoro-82m', state: 'setup-required', reasonCode: 'DOWNLOADING' }],
    })
    .mockResolvedValueOnce({ models: [{ modelId: 'kokoro-82m', state: 'preflight-ready' }] })
    .mockResolvedValue({
      models: [{ modelId: 'kokoro-82m', state: 'setup-required', reasonCode: 'WARMING_UP' }],
    });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    const props = {
      project: INITIAL_EDITOR_PROJECT,
      playheadUs: 0,
      onSeek: vi.fn(),
      onDispatch: vi.fn(),
      onTranscribe: vi.fn(async () => undefined),
      onProjectChange: vi.fn(),
      transcriptionError: undefined,
      speechStatusSource: { speechStatus },
      speechStatusResetKey: 'one',
    } satisfies React.ComponentProps<typeof SpeechCaptionsPanel>;
    await act(async () => root.render(<div />));
    expect(speechStatus).toHaveBeenCalledTimes(0);
    await act(async () => root.render(<SpeechCaptionsPanel {...props} />));
    expect(speechStatus).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('preflight-ready');
    // Idle status does not poll in the background.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(speechStatus).toHaveBeenCalledTimes(1);
    // Resetting onto an active download enables 4s polling until settled.
    await act(async () =>
      root.render(<SpeechCaptionsPanel {...props} speechStatusResetKey="two" />),
    );
    expect(speechStatus).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('setup-required');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(speechStatus).toHaveBeenCalledTimes(3);
    expect(container.textContent).toBe('preflight-ready');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(speechStatus).toHaveBeenCalledTimes(3);
    // Unmounting stops active polling.
    await act(async () =>
      root.render(<SpeechCaptionsPanel {...props} speechStatusResetKey="three" />),
    );
    expect(speechStatus).toHaveBeenCalledTimes(4);
    await act(async () => root.render(<div />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(speechStatus).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
