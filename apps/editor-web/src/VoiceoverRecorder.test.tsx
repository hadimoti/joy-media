// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceoverRecorder } from './VoiceoverRecorder.js';
import type { TimelinePickerBatch } from './TimelinePanel.js';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { joyDesktop?: unknown }).joyDesktop;
});

it('does not request a microphone when the desktop authorization is refused', async () => {
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  (window as unknown as { joyDesktop: unknown }).joyDesktop = {
    beginVoiceoverMicrophoneAccess: () => {
      throw new Error('Blocked recorder action');
    },
    endVoiceoverMicrophoneAccess: vi.fn(),
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={vi.fn()} />));
  await act(async () => container.querySelector('button')!.click());
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Blocked recorder action');
  await act(async () => root.unmount());
});

it.each(['cancel', 'unmount'] as const)(
  'revokes desktop authorization on %s while acquisition is pending',
  async (action) => {
    const pending = deferred<unknown>();
    const getUserMedia = vi.fn(() => pending.promise);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const begin = vi.fn(() => 'grant-1');
    const end = vi.fn();
    (window as unknown as { joyDesktop: unknown }).joyDesktop = {
      beginVoiceoverMicrophoneAccess: begin,
      endVoiceoverMicrophoneAccess: end,
    };
    const stopped = vi.fn();
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<VoiceoverRecorder beginImport={vi.fn()} />));
    await act(async () => clickButton(container, 'Record voiceover'));
    expect(begin).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    if (action === 'cancel') await act(async () => clickButton(container, 'Cancel voiceover'));
    else await act(async () => root.unmount());
    expect(end).toHaveBeenCalledWith('grant-1');
    await act(async () => pending.resolve({ getTracks: () => [{ stop: stopped }] }));
    expect(stopped).toHaveBeenCalledOnce();
    if (action === 'cancel') await act(async () => root.unmount());
  },
);

it('sends a synthetic microphone take as WAV through the scoped import and placement owner', async () => {
  const stopped = vi.fn();
  const stream = { getTracks: () => [{ stop: stopped }] };
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    'Blob',
    class extends Blob {
      override arrayBuffer() {
        return Promise.resolve(new ArrayBuffer(1));
      }
    },
  );
  class Recorder {
    state = 'inactive';
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob(['synthetic']) });
      this.onstop?.();
    }
  }
  const close = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      decodeAudioData() {
        return Promise.resolve({
          length: 2,
          numberOfChannels: 1,
          sampleRate: 8000,
          getChannelData: () => new Float32Array([0.5, -0.5]),
        });
      }
    },
  );
  const asset = { id: 'synthetic' };
  const importFile = vi.fn().mockResolvedValue(asset);
  const place = vi.fn();
  const finish = vi.fn();
  const beginImport = vi.fn(
    () =>
      ({
        current: () => true,
        importFile,
        place,
        finish,
        cancel: vi.fn(),
      }) as unknown as TimelinePickerBatch,
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => {
    container.querySelector('button')!.click();
  });
  await act(async () => {
    container.querySelector('button')!.click();
  });
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
  const file = importFile.mock.calls[0]![0] as File;
  expect(file.name).toBe('Voiceover.wav');
  expect(file.type).toBe('audio/wav');
  expect(file.size).toBe(48);
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
  expect(new TextDecoder().decode(new Uint8Array(bytes, 0, 4))).toBe('RIFF');
  expect(new DataView(bytes).getInt16(44, true)).toBe(16384);
  expect(place).toHaveBeenCalledWith([asset]);
  expect(finish).toHaveBeenCalledOnce();
  expect(stopped).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});

it('releases a microphone that resolves after the recorder is unmounted', async () => {
  let resolveStream!: (stream: unknown) => void;
  const pending = new Promise((resolve) => {
    resolveStream = resolve;
  });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => pending } });
  const stopped = vi.fn();
  const beginImport = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => {
    container.querySelector('button')!.click();
  });
  await act(async () => root.unmount());
  await act(async () => resolveStream({ getTracks: () => [{ stop: stopped }] }));
  expect(stopped).toHaveBeenCalledOnce();
  expect(beginImport).not.toHaveBeenCalled();
});

it('does not attach a take when microphone permission is denied', async () => {
  const getUserMedia = vi.fn().mockRejectedValue(new Error('Permission denied'));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const beginImport = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => {
    container.querySelector('button')!.click();
  });
  expect(container.textContent).toContain('Permission denied');
  expect(beginImport).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function clickButton(container: HTMLElement, label: string) {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) =>
      candidate.textContent === label || candidate.getAttribute('aria-label') === label,
  );
  expect(button, `missing ${label} button`).toBeDefined();
  button!.click();
}

it('warns about the take limit and reports an automatic stop', async () => {
  vi.useFakeTimers();
  try {
    const { recorders } = stubCapture();
    const owner = {
      current: () => true,
      importFile: vi.fn().mockResolvedValue({ id: 'take' }),
      place: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <VoiceoverRecorder beginImport={() => owner as unknown as TimelinePickerBatch} />,
      ),
    );
    await act(async () => clickButton(container, 'Record voiceover'));
    expect(container.textContent).toContain('Maximum take: 60 seconds');
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(recorders[0]!.stop).toHaveBeenCalledOnce();
    await act(async () => recorders[0]!.emitStop());
    expect(owner.place).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('reached the 60-second limit');
    await act(async () => root.unmount());
  } finally {
    vi.useRealTimers();
  }
});

function stubCapture(decodeAudioData = vi.fn().mockResolvedValue(decodedAudio)) {
  const stopped = vi.fn();
  const getUserMedia = vi
    .fn()
    .mockImplementation(() => Promise.resolve({ getTracks: () => [{ stop: stopped }] }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    'Blob',
    class extends Blob {
      override arrayBuffer() {
        return Promise.resolve(new ArrayBuffer(1));
      }
    },
  );
  const recorders: Recorder[] = [];
  class Recorder {
    state = 'inactive';
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    stop = vi.fn(() => {
      this.state = 'inactive';
    });
    constructor() {
      recorders.push(this);
    }
    start() {
      this.state = 'recording';
    }
    emitStop() {
      this.ondataavailable?.({ data: new Blob(['synthetic']) });
      this.onstop?.();
    }
  }
  const close = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      decodeAudioData = decodeAudioData;
    },
  );
  return { recorders, stopped, close };
}

const decodedAudio = {
  length: 2,
  numberOfChannels: 1,
  sampleRate: 8000,
  getChannelData: () => new Float32Array([0.5, -0.5]),
};

it.each(['grant', 'deny'] as const)(
  'ignores a canceled permission request that later resolves as %s while another request is active',
  async (outcome) => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const getUserMedia = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const beginImport = vi.fn();
    const stopped = vi.fn();
    const lateStream = { getTracks: () => [{ stop: stopped }] };
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
    await act(async () => clickButton(container, 'Record voiceover'));
    await act(async () => clickButton(container, 'Cancel voiceover'));
    expect(container.querySelector('[role="status"]')?.textContent).toContain('canceled');
    await act(async () => clickButton(container, 'Record voiceover'));
    await act(async () => {
      if (outcome === 'grant') first.resolve(lateStream);
      else first.reject(new Error('Stale denial'));
    });
    expect(stopped).toHaveBeenCalledTimes(outcome === 'grant' ? 1 : 0);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Requesting');
    expect(container.textContent).not.toContain('Stale denial');
    expect(beginImport).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    await act(async () => second.resolve(lateStream));
    expect(stopped).toHaveBeenCalledTimes(outcome === 'grant' ? 2 : 1);
  },
);

it.each(['recording', 'stopping'] as const)(
  'cancels while %s and ignores queued samples and stop events',
  async (stage) => {
    const { recorders, stopped } = stubCapture();
    const beginImport = vi.fn();
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
    await act(async () => clickButton(container, 'Record voiceover'));
    const recorder = recorders[0]!;
    recorder.ondataavailable?.({ data: new Blob(['first sample']) });
    if (stage === 'stopping') await act(async () => clickButton(container, 'Stop voiceover'));
    await act(async () => clickButton(container, 'Cancel voiceover'));
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('canceled');
    await act(async () => clickButton(container, 'Record voiceover'));
    await act(async () => recorder.emitStop());
    expect(beginImport).not.toHaveBeenCalled();
    expect(stopped).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Recording');
    await act(async () => clickButton(container, 'Cancel voiceover'));
    expect(recorders[1]!.stop).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
  },
);

it.each(['resolve', 'reject'] as const)(
  'cancels a pending decode without importing or showing its late %s',
  async (outcome) => {
    const decoding = deferred<typeof decodedAudio>();
    const { recorders, close } = stubCapture(vi.fn().mockReturnValue(decoding.promise));
    const beginImport = vi.fn();
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
    await act(async () => clickButton(container, 'Record voiceover'));
    await act(async () => clickButton(container, 'Stop voiceover'));
    await act(async () => recorders[0]!.emitStop());
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Saving');
    await act(async () => clickButton(container, 'Cancel voiceover'));
    expect(close).toHaveBeenCalledOnce();
    await act(async () => {
      if (outcome === 'resolve') decoding.resolve(decodedAudio);
      else decoding.reject(new Error('Stale decode error'));
    });
    expect(beginImport).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('canceled');
    expect(container.textContent).not.toContain('Stale decode error');
    await act(async () => root.unmount());
  },
);

it('does not decode or import a canceled take when its sample read resolves late', async () => {
  const reading = deferred<ArrayBuffer>();
  const decode = vi.fn().mockResolvedValue(decodedAudio);
  const { recorders } = stubCapture(decode);
  vi.stubGlobal(
    'Blob',
    class extends Blob {
      override arrayBuffer() {
        return reading.promise;
      }
    },
  );
  const beginImport = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => clickButton(container, 'Record voiceover'));
  await act(async () => clickButton(container, 'Stop voiceover'));
  await act(async () => recorders[0]!.emitStop());
  await act(async () => clickButton(container, 'Cancel voiceover'));
  await act(async () => reading.resolve(new ArrayBuffer(1)));
  expect(decode).not.toHaveBeenCalled();
  expect(beginImport).not.toHaveBeenCalled();
  expect(container.querySelector('[role="status"]')?.textContent).toContain('canceled');
  await act(async () => root.unmount());
});

it('releases the microphone on unmount even if stopping the recorder throws', async () => {
  const { recorders, stopped } = stubCapture();
  const beginImport = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => clickButton(container, 'Record voiceover'));
  recorders[0]!.stop.mockImplementation(() => {
    throw new Error('Recorder already stopped');
  });
  await act(async () => root.unmount());
  expect(stopped).toHaveBeenCalledOnce();
  expect(recorders[0]!.stop).toHaveBeenCalledOnce();
  expect(beginImport).not.toHaveBeenCalled();
});

it('cancels an import without allowing its late result to affect a newer take', async () => {
  const { recorders, close } = stubCapture();
  const first = deferred<{ id: string }>();
  const second = deferred<{ id: string }>();
  const closing = deferred<void>();
  close.mockResolvedValueOnce(undefined).mockReturnValueOnce(closing.promise);
  const owners = [first, second].map((pending) => ({
    current: () => true,
    importFile: vi.fn().mockReturnValue(pending.promise),
    place: vi.fn(),
    cancel: vi.fn(),
    finish: vi.fn(),
  }));
  const beginImport = vi
    .fn()
    .mockReturnValueOnce(owners[0] as unknown as TimelinePickerBatch)
    .mockReturnValueOnce(owners[1] as unknown as TimelinePickerBatch);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => clickButton(container, 'Record voiceover'));
  await act(async () => clickButton(container, 'Stop voiceover'));
  await act(async () => recorders[0]!.emitStop());
  expect(owners[0]!.importFile).toHaveBeenCalledOnce();
  await act(async () => clickButton(container, 'Cancel voiceover'));
  expect(owners[0]!.cancel).toHaveBeenCalledOnce();
  expect(owners[0]!.finish).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();

  await act(async () => clickButton(container, 'Record voiceover'));
  await act(async () => clickButton(container, 'Stop voiceover'));
  await act(async () => recorders[1]!.emitStop());
  expect(owners[1]!.importFile).toHaveBeenCalledOnce();
  await act(async () => first.resolve({ id: 'old' }));
  expect(owners[0]!.place).not.toHaveBeenCalled();
  expect(owners[0]!.finish).toHaveBeenCalledOnce();
  expect(owners[1]!.finish).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Saving');
  await act(async () => second.resolve({ id: 'new' }));
  expect(owners[1]!.place).toHaveBeenCalledWith([{ id: 'new' }]);
  expect(owners[1]!.finish).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain('Cancel voiceover');
  expect(container.textContent).toContain('Voiceover added');
  await act(async () => closing.resolve(undefined));
  await act(async () => root.unmount());
});

it('cancels and finishes an in-flight import on unmount without placing its late result', async () => {
  const { recorders } = stubCapture();
  const pending = deferred<{ id: string }>();
  const owner = {
    current: () => true,
    importFile: vi.fn().mockReturnValue(pending.promise),
    place: vi.fn(),
    cancel: vi.fn(),
    finish: vi.fn(),
  };
  const beginImport = vi.fn(() => owner as unknown as TimelinePickerBatch);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<VoiceoverRecorder beginImport={beginImport} />));
  await act(async () => clickButton(container, 'Record voiceover'));
  await act(async () => clickButton(container, 'Stop voiceover'));
  await act(async () => recorders[0]!.emitStop());
  await act(async () => root.unmount());
  expect(owner.cancel).toHaveBeenCalledOnce();
  expect(owner.finish).toHaveBeenCalledOnce();
  await act(async () => pending.resolve({ id: 'old' }));
  expect(owner.place).not.toHaveBeenCalled();
  expect(owner.finish).toHaveBeenCalledOnce();
});
