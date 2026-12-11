import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { ProjectFolderWorkerOutcomeUnknownError } from './project-folder-service.js';
import { createExitObservedProjectFolderWorker } from './project-folder-worker-termination.js';

class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((_message: unknown) => {});
  readonly terminate = vi.fn(async () => 0);
  asWorker(): Worker {
    return this as unknown as Worker;
  }
}

const stagedRequest = JSON.stringify({
  version: 1,
  requestId: 'transport-original',
  projectId: 'synthetic-project',
  operation: 'command.apply',
  payload: {
    projectId: 'synthetic-project',
    requestId: 'command-original',
    expectedRevision: 'original-revision',
    actor: { type: 'human', id: 'synthetic-editor' },
    bindingFence: 'a'.repeat(64),
    command: {
      type: 'timeline.setTrackMuted',
      payload: { compositionId: 'root', trackId: 'track-0', muted: true },
    },
  },
});

describe('private folder worker termination observation', () => {
  it('keeps one worker exit from confirming another worker has stopped', async () => {
    const oldWorker = new FakeWorker();
    const otherWorker = new FakeWorker();
    const old = createExitObservedProjectFolderWorker(oldWorker.asWorker());
    const other = createExitObservedProjectFolderWorker(otherWorker.asWorker());
    let oldTerminated = false;
    const oldObserved = old.exited.then(() => {
      oldTerminated = true;
    });

    otherWorker.emit('exit', 0);
    await other.exited;
    await Promise.resolve();
    expect(oldTerminated).toBe(false);

    oldWorker.emit('exit', 1);
    await oldObserved;
    expect(oldTerminated).toBe(true);
  });

  it('waits for exit after an error leaves a staged command uncertain', async () => {
    const worker = new FakeWorker();
    const { client, exited } = createExitObservedProjectFolderWorker(worker.asWorker());
    const pending = client.requestStagedCommand(stagedRequest);
    const outcome = expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    let terminated = false;
    const observed = exited.then(() => {
      terminated = true;
    });

    worker.emit('error', new Error('synthetic worker error'));
    await outcome;
    await Promise.resolve();
    expect(terminated).toBe(false);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    worker.emit('exit', 1);
    await observed;
    expect(terminated).toBe(true);
    await expect(exited).resolves.toBeUndefined();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('does not treat an invalid reply as worker termination', async () => {
    const worker = new FakeWorker();
    const { client, exited } = createExitObservedProjectFolderWorker(worker.asWorker());
    const pending = client.requestStagedCommand(stagedRequest);
    const outcome = expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    let terminated = false;
    const observed = exited.then(() => {
      terminated = true;
    });

    worker.emit('message', { version: 1, requestId: 'wrong-transport', ok: true, value: {} });
    await outcome;
    await Promise.resolve();
    expect(terminated).toBe(false);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    worker.emit('exit', 1);
    await observed;
    expect(terminated).toBe(true);
  });

  it('does not infer exit from a successful shutdown or terminate call', async () => {
    const worker = new FakeWorker();
    const disposeScratch = vi.fn(async () => {});
    const { client, exited } = createExitObservedProjectFolderWorker(
      worker.asWorker(),
      10_000,
      disposeScratch,
    );
    let terminated = false;
    const observed = exited.then(() => {
      terminated = true;
    });
    const closing = client.shutdown();
    const shutdown = worker.postMessage.mock.calls[0]![0] as { requestId: string };

    worker.emit('message', {
      version: 1,
      requestId: shutdown.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await closing;
    await Promise.resolve();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(disposeScratch).toHaveBeenCalledTimes(1);
    expect(terminated).toBe(false);

    worker.emit('exit', 0);
    await observed;
    expect(terminated).toBe(true);
  });
});
