import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  ProjectFolderWorkerClient,
  ProjectFolderWorkerOutcomeUnknownError,
} from './project-folder-service.js';

class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((_message: unknown) => {});
  readonly terminate = vi.fn(async () => 0);
  asWorker(): Worker {
    return this as unknown as Worker;
  }
}

function stagedRequest(
  requestId = 'transport-original',
  projectId = 'synthetic-project',
  operation: 'command.apply' | 'command.undo' | 'command.redo' = 'command.apply',
) {
  return {
    version: 1,
    requestId,
    projectId,
    operation,
    payload: {
      projectId,
      requestId: 'command-original',
      expectedRevision: 'original-revision',
      actor: { type: 'human', id: 'synthetic-editor' },
      bindingFence: 'a'.repeat(64),
      ...(operation === 'command.apply'
        ? {
            command: {
              type: 'timeline.setTrackMuted',
              payload: { compositionId: 'root', trackId: 'track-0', muted: true },
            },
          }
        : {}),
    },
  };
}

function receipt(requestId: string, projectId = 'synthetic-project') {
  return {
    version: 1,
    requestId,
    ok: true,
    value: {
      kind: 'bound',
      value: {
        projectId,
        baseRevision: 'original-revision',
        resultingRevision: 'new-revision',
      },
    },
  };
}

describe('private staged command transport', () => {
  it.each(['command.apply', 'command.undo', 'command.redo'] as const)(
    'sends the exact staged %s envelope and returns the correlated reply',
    async (operation) => {
      const worker = new FakeWorker();
      const client = new ProjectFolderWorkerClient(worker.asWorker());
      const serialized = JSON.stringify(
        stagedRequest('transport-original', 'synthetic-project', operation),
      );

      const pending = client.requestStagedCommand(serialized);
      expect(worker.postMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(worker.postMessage.mock.calls[0]![0])).toBe(serialized);
      worker.emit('message', receipt('transport-original'));
      await expect(pending).resolves.toEqual(receipt('transport-original'));
    },
  );

  it('matches concurrent staged requests by transport ID even when replies arrive in reverse order', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const first = client.requestStagedCommand(
      JSON.stringify(stagedRequest('transport-first', 'synthetic-first')),
    );
    const second = client.requestStagedCommand(
      JSON.stringify(stagedRequest('transport-second', 'synthetic-second', 'command.undo')),
    );

    worker.emit('message', receipt('transport-second', 'synthetic-second'));
    worker.emit('message', receipt('transport-first', 'synthetic-first'));
    await expect(first).resolves.toEqual(receipt('transport-first', 'synthetic-first'));
    await expect(second).resolves.toEqual(receipt('transport-second', 'synthetic-second'));
  });

  it('refuses a reused staged transport ID both while pending and after its response', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const serialized = JSON.stringify(stagedRequest());
    const first = client.requestStagedCommand(serialized);

    await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
      'transport ID already used',
    );
    await expect(
      client.requestStagedCommand(
        JSON.stringify(stagedRequest('transport-original', 'synthetic-other')),
      ),
    ).rejects.toThrow('transport ID already used');
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    worker.emit('message', receipt('transport-original'));
    await first;
    await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
      'transport ID already used',
    );
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('does not let a staged ID replace a normal request, even after the normal request finishes', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const normal = client.request('synthetic-project', 'head.read', {});
    const sent = worker.postMessage.mock.calls[0]![0] as { requestId: string };
    const serialized = JSON.stringify(stagedRequest(sent.requestId));

    await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
      'transport ID already used',
    );
    worker.emit('message', {
      version: 1,
      requestId: sent.requestId,
      ok: true,
      value: 'normal-reply',
    });
    await expect(normal).resolves.toMatchObject({ value: 'normal-reply' });
    await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
      'transport ID already used',
    );
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('skips an ID already reserved by staged work when generating later normal IDs', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const first = client.request('synthetic-project', 'head.read', {});
    const firstId = (worker.postMessage.mock.calls[0]![0] as { requestId: string }).requestId;
    const split = firstId.lastIndexOf('-');
    expect(firstId.slice(split + 1)).toMatch(/^[1-9]\d*$/u);
    const reservedId = firstId.slice(0, split + 1) + (Number(firstId.slice(split + 1)) + 1);
    const staged = client.requestStagedCommand(JSON.stringify(stagedRequest(reservedId)));
    const normal = client.request('synthetic-project', 'head.read', {});
    const normalId = (worker.postMessage.mock.calls[2]![0] as { requestId: string }).requestId;

    expect(normalId).not.toBe(reservedId);
    worker.emit('message', receipt(reservedId));
    worker.emit('message', { version: 1, requestId: normalId, ok: true, value: 'normal' });
    worker.emit('message', { version: 1, requestId: firstId, ok: true, value: 'first' });
    await expect(staged).resolves.toEqual(receipt(reservedId));
    await expect(normal).resolves.toMatchObject({ value: 'normal' });
    await expect(first).resolves.toMatchObject({ value: 'first' });
  });

  it('keeps an ID spent if postMessage throws, without dispatching it again', async () => {
    const worker = new FakeWorker();
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('synthetic send failure');
    });
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const serialized = JSON.stringify(stagedRequest());

    await expect(client.requestStagedCommand(serialized)).rejects.toBeInstanceOf(
      ProjectFolderWorkerOutcomeUnknownError,
    );
    await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
      'transport ID already used',
    );
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('treats an unrelated response as unknown and never automatically resends', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.requestStagedCommand(JSON.stringify(stagedRequest()));
    worker.emit('message', receipt('unrelated-transport'));

    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(
      client.requestStagedCommand(JSON.stringify(stagedRequest())),
    ).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('does not match a late duplicate reply to different pending work', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const first = client.requestStagedCommand(JSON.stringify(stagedRequest('transport-first')));
    worker.emit('message', receipt('transport-first'));
    await first;
    const second = client.requestStagedCommand(JSON.stringify(stagedRequest('transport-second')));

    worker.emit('message', receipt('transport-first'));
    await expect(second).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  });

  it('returns a correlated stale response without retrying or rebasing it', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.requestStagedCommand(JSON.stringify(stagedRequest()));
    const stale = {
      version: 1,
      requestId: 'transport-original',
      ok: false,
      code: 'stale',
      currentRevision: 'other-revision',
    };
    worker.emit('message', stale);
    await expect(pending).resolves.toEqual(stale);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('allows an explicit exact send on a new worker after an uncertain exit', async () => {
    const serialized = JSON.stringify(stagedRequest());
    const oldWorker = new FakeWorker();
    const oldClient = new ProjectFolderWorkerClient(oldWorker.asWorker());
    const uncertain = oldClient.requestStagedCommand(serialized);
    oldWorker.emit('exit', 1);
    await expect(uncertain).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(oldWorker.postMessage).toHaveBeenCalledTimes(1);

    const newWorker = new FakeWorker();
    const newClient = new ProjectFolderWorkerClient(newWorker.asWorker());
    const retried = newClient.requestStagedCommand(serialized);
    expect(JSON.stringify(newWorker.postMessage.mock.calls[0]![0])).toBe(serialized);
    newWorker.emit('message', receipt('transport-original'));
    await expect(retried).resolves.toEqual(receipt('transport-original'));
  });

  it('does not allow a second client to reuse the same worker channel', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.requestStagedCommand(JSON.stringify(stagedRequest()));
    expect(() => new ProjectFolderWorkerClient(worker.asWorker())).toThrow('worker already owned');

    worker.emit('exit', 1);
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(() => new ProjectFolderWorkerClient(worker.asWorker())).toThrow('worker already owned');
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses malformed, noncanonical, oversized, non-command, and cross-project snapshots before dispatch', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const valid = stagedRequest();
    const invalid = [
      '{',
      ` ${JSON.stringify(valid)}`,
      JSON.stringify(valid).replace('"version":1,', '"version":1,"version":1,'),
      JSON.stringify({ ...valid, extra: true }),
      JSON.stringify({ ...valid, operation: 'head.read' }),
      JSON.stringify({ ...valid, operation: 'command.binding' }),
      JSON.stringify({ ...valid, operation: 'shutdown' }),
      JSON.stringify({ ...valid, payload: { ...valid.payload, projectId: 'another-project' } }),
      JSON.stringify({ ...valid, payload: { ...valid.payload, padding: 'x'.repeat(256 * 1024) } }),
    ];

    for (const serialized of invalid)
      await expect(client.requestStagedCommand(serialized)).rejects.toThrow(
        'Invalid project folder request',
      );
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it('refuses new staged work during shutdown', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const closing = client.shutdown();
    await expect(
      client.requestStagedCommand(JSON.stringify(stagedRequest())),
    ).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const shutdown = worker.postMessage.mock.calls[0]![0] as { requestId: string };
    worker.emit('message', {
      version: 1,
      requestId: shutdown.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await closing;
  });

  it('drains a pending staged command before sending shutdown', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.requestStagedCommand(JSON.stringify(stagedRequest()));
    const closing = client.shutdown();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    worker.emit('message', receipt('transport-original'));
    await pending;
    await Promise.resolve();
    const shutdown = worker.postMessage.mock.calls[1]![0] as {
      requestId: string;
      operation: string;
    };
    expect(shutdown.operation).toBe('shutdown');
    worker.emit('message', {
      version: 1,
      requestId: shutdown.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await closing;
  });
});
