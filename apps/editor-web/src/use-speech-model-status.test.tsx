// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeechModelStatus } from './SpeechGenerationPanel.js';
import { useSpeechModelStatus, type SpeechStatusSource } from './use-speech-model-status.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SETUP: readonly SpeechModelStatus[] = [
  { modelId: 'kokoro-82m', state: 'setup-required', reasonCode: 'SETUP_REQUIRED' },
];
const ACTIVE_DOWNLOAD: readonly SpeechModelStatus[] = [
  { modelId: 'kokoro-82m', state: 'setup-required', reasonCode: 'DOWNLOADING' },
];
const READY: readonly SpeechModelStatus[] = [{ modelId: 'kokoro-82m', state: 'preflight-ready' }];

describe('useSpeechModelStatus', () => {
  let container: HTMLDivElement;
  let root: Root;
  let seen: readonly SpeechModelStatus[] = [];

  function Probe({ source, resetKey }: { source: SpeechStatusSource; resetKey: string }) {
    seen = useSpeechModelStatus(source, resetKey, 1_000);
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    root = createRoot(container);
    seen = [];
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('does not poll in the background once settled on live worker statuses', async () => {
    for (const [index, settled] of [
      READY,
      SETUP,
      [
        {
          modelId: 'kokoro-82m' as const,
          state: 'incompatible' as const,
          reasonCode: 'INCOMPATIBLE_ENGINE',
        },
      ],
    ].entries()) {
      const speechStatus = vi
        .fn<SpeechStatusSource['speechStatus']>()
        .mockResolvedValue({ models: settled });
      await act(async () =>
        root.render(<Probe source={{ speechStatus }} resetKey={`idle-${index}`} />),
      );
      expect(seen).toEqual(settled);
      expect(speechStatus).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(speechStatus).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps polling on cold-boot worker unavailability or last-observed status until live hello settles', async () => {
    const coldBootStates: readonly (readonly SpeechModelStatus[])[] = [
      [{ modelId: 'kokoro-82m', state: 'unavailable', reasonCode: 'WORKER_UNAVAILABLE' }],
      [
        {
          modelId: 'kokoro-82m',
          state: 'unavailable',
          reasonCode: 'CURRENT_WORKER_HELLO_NOT_CONFIRMED',
        },
      ],
      [
        {
          modelId: 'kokoro-82m',
          state: 'last-observed',
          reasonCode: 'WORKER_NOT_LIVE',
          lastObservedState: 'preflight-ready',
          lastObservedAt: '2026-01-01',
        },
      ],
      [
        {
          modelId: 'kokoro-82m',
          state: 'last-observed',
          reasonCode: 'WORKER_LIVENESS_UNKNOWN',
          lastObservedState: 'preflight-ready',
          lastObservedAt: '2026-01-01',
        },
      ],
    ];
    for (const [index, pending] of coldBootStates.entries()) {
      const speechStatus = vi
        .fn<SpeechStatusSource['speechStatus']>()
        .mockResolvedValueOnce({ models: pending })
        .mockResolvedValue({ models: READY });
      await act(async () =>
        root.render(<Probe source={{ speechStatus }} resetKey={`cold-${index}`} />),
      );
      expect(seen).toEqual(pending);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(seen).toEqual(READY);
      expect(speechStatus).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(speechStatus).toHaveBeenCalledTimes(2);
    }
  });

  it('polls while active work is running and stops once the engine settles to ready', async () => {
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockResolvedValueOnce({ models: ACTIVE_DOWNLOAD })
      .mockResolvedValue({ models: READY });
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    expect(seen).toEqual(ACTIVE_DOWNLOAD);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(seen).toEqual(READY);
    expect(speechStatus).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(speechStatus).toHaveBeenCalledTimes(2);
  });

  it('retains identical ordered results and updates each changed field or empty result', async () => {
    const base: SpeechModelStatus = {
      modelId: 'kokoro-82m',
      state: 'last-observed',
      reasonCode: 'installing',
      lastObservedState: 'preflight-ready',
      lastObservedAt: '2026-01-01',
    };
    const activeResponses: SpeechModelStatus[][] = [
      [base],
      [{ ...base }],
      [{ ...base, reasonCode: 'downloading' }],
      [{ ...base, reasonCode: 'downloading', lastObservedAt: '2026-01-02' }],
      [{ ...base, reasonCode: 'downloading', lastObservedState: 'setup-required' }],
    ];
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockImplementation(async () => ({ models: activeResponses.shift()! }));
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    const initial = seen;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(seen).toBe(initial);
    for (let index = 0; index < 3; index += 1) {
      const previous = seen;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(seen).not.toBe(previous);
    }
    const settledResponses: SpeechModelStatus[][] = [
      [{ modelId: base.modelId, state: 'preflight-ready' }],
      [],
      [base],
    ];
    speechStatus.mockImplementation(async () => ({ models: settledResponses.shift()! }));
    for (let index = 0; index < 3; index += 1) {
      const previous = seen;
      await act(async () => {
        root.render(<Probe source={{ speechStatus }} resetKey={`reset-${index}`} />);
      });
      expect(seen).not.toBe(previous);
    }
    expect(seen).toEqual([base]);
  });

  it('updates when model identity or order changes during active polling', async () => {
    const first: SpeechModelStatus = {
      modelId: 'kokoro-82m',
      state: 'setup-required',
      reasonCode: 'warming-up',
    };
    const second: SpeechModelStatus = {
      modelId: 'faster-whisper-large-v3-turbo',
      state: 'setup-required',
      reasonCode: 'warming-up',
    };
    const results = [[first], [second], [first, second], [second, first]];
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockImplementation(async () => ({ models: results.shift()! }));
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    for (const expected of [[second], [first, second], [second, first]]) {
      const previous = seen;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(seen).not.toBe(previous);
      expect(seen).toEqual(expected);
    }
  });

  it('keeps the last known state when a read fails instead of flashing back to setup required', async () => {
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockResolvedValueOnce({ models: ACTIVE_DOWNLOAD })
      .mockRejectedValue(new Error('bridge unavailable'));
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    expect(seen).toEqual(ACTIVE_DOWNLOAD);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(seen).toEqual(ACTIVE_DOWNLOAD);
  });

  it('does not let a slow earlier read overwrite a newer one', async () => {
    const resolvers: Array<(value: { models: readonly SpeechModelStatus[] }) => void> = [];
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockImplementationOnce(async () => ({ models: ACTIVE_DOWNLOAD }))
      .mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    // Read 1 (active poll) is still in flight when the next tick starts read 2.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(resolvers).toHaveLength(2);
    // The newer read answers first: ready. Then the older read answers late: setup required.
    await act(async () => resolvers[1]!({ models: READY }));
    expect(seen).toEqual(READY);
    await act(async () => resolvers[0]!({ models: SETUP }));
    expect(seen).toEqual(READY);
  });

  it('stops polling and ignores a late answer after unmount', async () => {
    let resolveRead: (value: { models: readonly SpeechModelStatus[] }) => void = () => {};
    const speechStatus = vi
      .fn<SpeechStatusSource['speechStatus']>()
      .mockImplementation(() => new Promise((resolve) => (resolveRead = resolve)));
    await act(async () => root.render(<Probe source={{ speechStatus }} resetKey="p1" />));
    const callsBefore = speechStatus.mock.calls.length;
    act(() => root.unmount());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(speechStatus.mock.calls.length).toBe(callsBefore);
    resolveRead({ models: READY });
    root = createRoot(container);
  });
});
