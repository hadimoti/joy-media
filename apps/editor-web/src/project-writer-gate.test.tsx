// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectWriterAcquireResult,
  ProjectWriterHandle,
  ProjectWriterStorage,
} from './project-writer.js';
import { ProjectWriterGate } from './project-writer-gate.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

function fakeWriter(fence: number): {
  readonly writer: ProjectWriterHandle;
  readonly release: ReturnType<typeof vi.fn>;
} {
  const release = vi.fn(async () => undefined);
  return {
    writer: {
      fence,
      assertActive: () => undefined,
      guardStorage: (storage: ProjectWriterStorage) => storage,
      release,
    } as unknown as ProjectWriterHandle,
    release,
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ProjectWriterGate', () => {
  it('does not mount editor children before it owns a writer capability', async () => {
    const pending = deferred<ProjectWriterAcquireResult>();
    const acquire = vi.fn(() => pending.promise);
    const writer = fakeWriter(1);
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <ProjectWriterGate acquire={acquire}>
            {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
          </ProjectWriterGate>,
        );
      });

      expect(acquire).toHaveBeenCalledOnce();
      const pendingStatus = container.querySelector('[role="status"]');
      expect(pendingStatus?.querySelector('h1')?.textContent).toBe('Opening editor');
      expect(pendingStatus?.textContent).toContain(
        'Checking exclusive edit access for this browser.',
      );
      expect(pendingStatus?.closest('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('button')).toBeNull();
      expect(container.querySelector('output')).toBeNull();

      await act(async () => {
        pending.resolve({ kind: 'owned', fence: 1, writer: writer.writer });
        await Promise.resolve();
      });

      expect(container.textContent).toContain('fence 1');
      expect(container.querySelector('output')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      await settle();
      container.remove();
    }
    expect(writer.release).toHaveBeenCalledOnce();
  });

  it('shows a safe unavailable state and acquires again after Retry', async () => {
    vi.useFakeTimers();
    const writer = fakeWriter(2);
    const acquire = vi
      .fn<() => Promise<ProjectWriterAcquireResult>>()
      .mockResolvedValueOnce({ kind: 'busy' })
      .mockResolvedValueOnce({ kind: 'busy' })
      .mockResolvedValueOnce({ kind: 'owned', fence: 2, writer: writer.writer });
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <ProjectWriterGate acquire={acquire}>
            {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
          </ProjectWriterGate>,
        );
      });
      await settle();
      await act(async () => vi.runOnlyPendingTimersAsync());

      expect(container.textContent).toContain('already open in another tab');
      expect(container.querySelector('main [role="status"] h1')?.textContent).toBe(
        'Editor access is unavailable',
      );
      expect(container.querySelector('output')).toBeNull();
      const retry = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Retry editor access"]',
      );
      expect(retry?.textContent).toBe('Retry');

      await act(async () => {
        retry?.click();
      });
      await settle();

      expect(acquire).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain('fence 2');
    } finally {
      await act(async () => root.unmount());
      await settle();
      container.remove();
      vi.useRealTimers();
    }
    expect(writer.release).toHaveBeenCalledOnce();
  });

  it('acquires a lock released by the previous document during reload', async () => {
    vi.useFakeTimers();
    const writer = fakeWriter(8);
    const acquire = vi
      .fn<() => Promise<ProjectWriterAcquireResult>>()
      .mockResolvedValueOnce({ kind: 'busy' })
      .mockResolvedValueOnce({ kind: 'owned', fence: 8, writer: writer.writer });
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <ProjectWriterGate acquire={acquire}>
            {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
          </ProjectWriterGate>,
        );
      });
      await settle();
      expect(acquire).toHaveBeenCalledOnce();
      expect(container.textContent).toContain('Opening editor');
      expect(container.querySelector('output')).toBeNull();

      await act(async () => vi.runOnlyPendingTimersAsync());
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('fence 8');
    } finally {
      await act(async () => root.unmount());
      await settle();
      container.remove();
      vi.useRealTimers();
    }
    expect(writer.release).toHaveBeenCalledOnce();
  });

  it('cancels a scheduled acquisition when the document is hidden for navigation', async () => {
    vi.useFakeTimers();
    const acquire = vi.fn<() => Promise<ProjectWriterAcquireResult>>().mockResolvedValue({
      kind: 'busy',
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <ProjectWriterGate acquire={acquire}>
            {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
          </ProjectWriterGate>,
        );
      });
      await settle();
      expect(acquire).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
        await vi.runOnlyPendingTimersAsync();
      });
      expect(acquire).toHaveBeenCalledOnce();
      expect(container.querySelector('output')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      await settle();
      container.remove();
      vi.useRealTimers();
    }
  });

  it('waits for StrictMode cleanup to release before it asks the origin lock a second time', async () => {
    const firstAttempt = deferred<ProjectWriterAcquireResult>();
    const secondAttempt = deferred<ProjectWriterAcquireResult>();
    const firstWriter = fakeWriter(3);
    const secondWriter = fakeWriter(4);
    const acquire = vi
      .fn<() => Promise<ProjectWriterAcquireResult>>()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockImplementationOnce(() => secondAttempt.promise);
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <ProjectWriterGate acquire={acquire}>
              {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
            </ProjectWriterGate>
          </StrictMode>,
        );
      });
      await settle();
      // The first generation is already disposed, but its Web Lock callback
      // may still be retained. Calling the second `ifAvailable` request now
      // would make one tab report itself as busy forever.
      expect(acquire).toHaveBeenCalledTimes(1);

      await act(async () => {
        firstAttempt.resolve({ kind: 'owned', fence: 3, writer: firstWriter.writer });
        await Promise.resolve();
      });
      await settle();
      expect(firstWriter.release).toHaveBeenCalledOnce();
      expect(container.querySelector('output')).toBeNull();
      expect(container.textContent).toContain('Opening editor');
      expect(acquire).toHaveBeenCalledTimes(2);

      await act(async () => {
        secondAttempt.resolve({ kind: 'owned', fence: 4, writer: secondWriter.writer });
        await Promise.resolve();
      });
      await settle();
      expect(container.textContent).toContain('fence 4');
    } finally {
      await act(async () => root.unmount());
      await settle();
      expect(secondWriter.release).toHaveBeenCalledOnce();
      container.remove();
    }
  });

  it('releases on pagehide and reacquires after a BFCache pageshow', async () => {
    const firstWriter = fakeWriter(5);
    const secondWriter = fakeWriter(6);
    const acquire = vi
      .fn<() => Promise<ProjectWriterAcquireResult>>()
      .mockResolvedValueOnce({ kind: 'owned', fence: 5, writer: firstWriter.writer })
      .mockResolvedValueOnce({ kind: 'owned', fence: 6, writer: secondWriter.writer });
    const container = document.createElement('div');
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => {
        root.render(
          <ProjectWriterGate acquire={acquire}>
            {(ownedWriter) => <output>fence {ownedWriter.fence}</output>}
          </ProjectWriterGate>,
        );
      });
      await settle();
      expect(container.textContent).toContain('fence 5');

      let releaseCallsAtPageHide = 0;
      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
        // Navigation can suspend this document before another microtask runs.
        releaseCallsAtPageHide = firstWriter.release.mock.calls.length;
      });
      await settle();
      expect(firstWriter.release).toHaveBeenCalledOnce();
      expect(container.querySelector('output')).toBeNull();

      await act(async () => {
        window.dispatchEvent(new Event('pageshow'));
      });
      await settle();

      expect(acquire).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('fence 6');
      expect(releaseCallsAtPageHide).toBe(1);
    } finally {
      await act(async () => root.unmount());
      await settle();
      expect(secondWriter.release).toHaveBeenCalledOnce();
      container.remove();
    }
  });
});
