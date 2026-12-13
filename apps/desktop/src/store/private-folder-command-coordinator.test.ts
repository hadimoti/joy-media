import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import type { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type * as WorkerThreads from 'node:worker_threads';
import { SqliteProjectFolderCatalog } from '@joy-media/project-persistence/desktop';
import { PrivateFolderCommandCoordinator } from './private-folder-command-coordinator.js';

interface SyntheticWorker extends EventEmitter {
  readonly postMessage: Mock<(message: unknown) => void>;
  readonly terminate: Mock<() => Promise<number>>;
  readonly options: {
    readonly workerData: { readonly catalogPath: string; readonly projectsRoot: string };
  };
}

const workers = vi.hoisted(() => ({
  instances: [] as SyntheticWorker[],
  failPost: false,
  failCreate: false,
}));

// Exercise the real client and exit observer, while never starting a worker or opening a project folder.
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkerThreads>();
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeWorker extends Emitter {
    readonly postMessage = vi.fn((_message: unknown) => {
      if (workers.failPost) throw new Error('synthetic send failure');
    });
    readonly terminate = vi.fn(async () => 0);
    constructor(
      _url: URL,
      readonly options: SyntheticWorker['options'],
    ) {
      super();
      if (workers.failCreate) throw new Error('synthetic worker creation failure');
      workers.instances.push(this);
    }
  }
  return { ...actual, Worker: FakeWorker };
});

function fixture() {
  const directory = mkdtempSync(
    join(qualifiedTestRoot(), 'joy-coordinator-'),
  );
  const config = {
    catalogPath: join(directory, 'catalog.sqlite'),
    projectsRoot: join(directory, 'projects'),
  };
  const catalog = new SqliteProjectFolderCatalog(config.catalogPath);
  catalog.initializePendingCommandRequests();
  catalog.close();
  return config;
}

function request(
  projectId = 'synthetic-project',
  operation: 'command.apply' | 'command.undo' | 'command.redo' = 'command.apply',
) {
  return JSON.stringify({
    version: 1,
    requestId: `transport-${projectId}`,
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
  });
}

function receipt(projectId = 'synthetic-project') {
  return {
    version: 1,
    requestId: `transport-${projectId}`,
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

function stage(coordinator: PrivateFolderCommandCoordinator, serialized = request()) {
  const result = coordinator.stage(serialized);
  if (result.kind !== 'staged') throw new Error('fixture staging failed');
  return result.record;
}

afterEach(() => {
  workers.instances.length = 0;
  workers.failPost = false;
  workers.failCreate = false;
});

describe('private folder command coordinator', () => {
  it('sends only the persisted envelope and keeps its matching receipt until explicit acknowledgement', async () => {
    const config = fixture();
    const coordinator = new PrivateFolderCommandCoordinator(config);
    const serialized = request();
    const record = stage(coordinator, serialized);
    expect(coordinator.stage(serialized.replace('a'.repeat(64), 'b'.repeat(64)))).toEqual({
      kind: 'conflict',
    });
    expect(workers.instances).toHaveLength(0);

    const result = coordinator.dispatch(record.projectId, record.token);
    const worker = workers.instances[0]!;
    expect(worker.options.workerData).toEqual(config);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(worker.postMessage.mock.calls[0]![0])).toBe(serialized);
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    expect(coordinator.acknowledge(record.projectId, record.token, JSON.stringify(receipt()))).toBe(
      false,
    );

    worker.emit('message', receipt());
    const confirmed = JSON.stringify(receipt());
    await expect(result).resolves.toEqual({ kind: 'confirmed', serializedResponse: confirmed });
    expect(coordinator.read(record.projectId)).toMatchObject({
      state: 'confirmed',
      serializedRequest: serialized,
      serializedResponse: confirmed,
    });
    expect(coordinator.acknowledge(record.projectId, record.token, 'different-receipt')).toBe(
      false,
    );
    expect(coordinator.acknowledge(record.projectId, record.token, confirmed)).toBe(true);
    expect(coordinator.read(record.projectId)).toBeUndefined();
    worker.emit('exit', 0);
    await Promise.resolve();
    coordinator.close();
  });

  it('lets only the catalog claim winner dispatch and never automatically sends on reopen', async () => {
    const config = fixture();
    const first = new PrivateFolderCommandCoordinator(config);
    const second = new PrivateFolderCommandCoordinator(config);
    const record = stage(first);
    const dispatched = first.dispatch(record.projectId, record.token);
    await expect(second.dispatch(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    await expect(second.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(1);
    workers.instances[0]!.emit('message', receipt());
    await expect(dispatched).resolves.toMatchObject({ kind: 'confirmed' });
    workers.instances[0]!.emit('exit', 0);
    await Promise.resolve();
    first.close();
    second.close();

    const reopened = new PrivateFolderCommandCoordinator(config);
    expect(workers.instances).toHaveLength(1);
    expect(reopened.read(record.projectId)?.state).toBe('confirmed');
    await expect(reopened.dispatch(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(reopened.acknowledge(record.projectId, record.token, JSON.stringify(receipt()))).toBe(
      true,
    );
    reopened.close();
  });

  it('retains an unsent request across reopen without dispatching it', async () => {
    const config = fixture();
    const first = new PrivateFolderCommandCoordinator(config);
    const record = stage(first);
    first.close();

    const reopened = new PrivateFolderCommandCoordinator(config);
    expect(reopened.read(record.projectId)).toEqual(record);
    expect(workers.instances).toHaveLength(0);
    const result = reopened.dispatch(record.projectId, record.token);
    workers.instances[0]!.emit('message', receipt());
    await expect(result).resolves.toMatchObject({ kind: 'confirmed' });
    workers.instances[0]!.emit('exit', 0);
    await Promise.resolve();
    reopened.close();
  });

  it('can cancel an exact unsent request after reopen without starting a worker', async () => {
    const config = fixture();
    const original = new PrivateFolderCommandCoordinator(config);
    const serialized = request();
    const record = stage(original, serialized);
    original.close();

    const reopened = new PrivateFolderCommandCoordinator(config);
    expect(reopened.discardUnsent(record.projectId, record.token, 'different request')).toBe(false);
    expect(reopened.discardUnsent(record.projectId, record.token, serialized)).toBe(true);
    expect(reopened.read(record.projectId)).toBeUndefined();
    await expect(reopened.dispatch(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    await expect(reopened.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(0);
    const replacement = stage(reopened, serialized);
    expect(replacement.token).not.toBe(record.token);
    expect(reopened.discardUnsent(record.projectId, record.token, serialized)).toBe(false);
    expect(reopened.read(record.projectId)).toEqual(replacement);
    reopened.close();
  });

  it('does not cancel a request after dispatch or after its receipt is confirmed', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const serialized = request();
    const record = stage(coordinator, serialized);
    const dispatched = coordinator.dispatch(record.projectId, record.token);
    expect(coordinator.discardUnsent(record.projectId, record.token, serialized)).toBe(false);
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    workers.instances[0]!.emit('message', receipt());
    await expect(dispatched).resolves.toMatchObject({ kind: 'confirmed' });
    expect(coordinator.discardUnsent(record.projectId, record.token, serialized)).toBe(false);
    expect(coordinator.read(record.projectId)?.state).toBe('confirmed');
    workers.instances[0]!.emit('exit', 0);
    await Promise.resolve();
    coordinator.close();
  });

  it('treats an unrelated transport response as uncertain', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const record = stage(coordinator);
    const result = coordinator.dispatch(record.projectId, record.token);
    const worker = workers.instances[0]!;
    worker.emit('message', { ...receipt(), requestId: 'another-transport' });
    await expect(result).resolves.toEqual({ kind: 'uncertain' });
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(1);
    worker.emit('exit', 1);
    await Promise.resolve();
    coordinator.close();
  });

  it('does not turn a lossy worker response into a matching receipt', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const record = stage(coordinator);
    const result = coordinator.dispatch(record.projectId, record.token);
    const worker = workers.instances[0]!;
    worker.emit('message', { ...receipt(), extra: undefined });
    await expect(result).resolves.toEqual({ kind: 'uncertain' });
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    expect(coordinator.acknowledge(record.projectId, record.token, JSON.stringify(receipt()))).toBe(
      false,
    );
    worker.emit('exit', 1);
    await Promise.resolve();
    coordinator.close();
  });

  it.each(['command.undo', 'command.redo'] as const)(
    'sends and confirms the exact staged %s request',
    async (operation) => {
      const coordinator = new PrivateFolderCommandCoordinator(fixture());
      const serialized = request('synthetic-project', operation);
      const record = stage(coordinator, serialized);
      const result = coordinator.dispatch(record.projectId, record.token);
      expect(JSON.stringify(workers.instances[0]!.postMessage.mock.calls[0]![0])).toBe(serialized);
      workers.instances[0]!.emit('message', receipt());
      await expect(result).resolves.toEqual({
        kind: 'confirmed',
        serializedResponse: JSON.stringify(receipt()),
      });
      workers.instances[0]!.emit('exit', 0);
      await Promise.resolve();
      coordinator.close();
    },
  );

  it('requires that attempt’s observed exit and an explicit retry after an ambiguous reply', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const serialized = request();
    const record = stage(coordinator, serialized);
    const first = coordinator.dispatch(record.projectId, record.token);
    const oldWorker = workers.instances[0]!;
    oldWorker.emit('message', {
      ...receipt(),
      value: {
        kind: 'bound',
        value: {
          projectId: record.projectId,
          baseRevision: 'wrong-revision',
          resultingRevision: 'new-revision',
        },
      },
    });
    await expect(first).resolves.toEqual({ kind: 'uncertain' });
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    const stopping = coordinator.stop(record.projectId, record.token);
    const shutdown = oldWorker.postMessage.mock.calls[1]![0] as {
      operation: string;
      requestId: string;
    };
    expect(shutdown.operation).toBe('shutdown');
    oldWorker.emit('message', {
      version: 1,
      requestId: shutdown.requestId,
      ok: true,
      value: { kind: 'closed' },
    });
    await expect(stopping).resolves.toBe(false);
    expect(oldWorker.terminate).toHaveBeenCalledTimes(1);
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(1);

    oldWorker.emit('exit', 1);
    await Promise.resolve();
    expect(workers.instances).toHaveLength(1);
    const retry = coordinator.retry(record.projectId, record.token);
    const replacement = workers.instances[1]!;
    expect(JSON.stringify(replacement.postMessage.mock.calls[0]![0])).toBe(serialized);
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    replacement.emit('message', receipt());
    await expect(retry).resolves.toEqual({
      kind: 'confirmed',
      serializedResponse: JSON.stringify(receipt()),
    });
    replacement.emit('exit', 0);
    await Promise.resolve();
    coordinator.close();
  });

  it('cannot use a different worker exit or a fresh coordinator as retry proof', async () => {
    const config = fixture();
    const owner = new PrivateFolderCommandCoordinator(config);
    const left = stage(owner);
    const right = stage(owner, request('synthetic-other'));
    const leftResult = owner.dispatch(left.projectId, left.token);
    const rightResult = owner.dispatch(right.projectId, right.token);
    const leftWorker = workers.instances[0]!;
    const rightWorker = workers.instances[1]!;
    leftWorker.emit('error', new Error('synthetic worker failure'));
    rightWorker.emit('exit', 1);
    await expect(leftResult).resolves.toEqual({ kind: 'uncertain' });
    await expect(rightResult).resolves.toEqual({ kind: 'uncertain' });
    await Promise.resolve();
    await expect(owner.retry(left.projectId, left.token)).resolves.toEqual({ kind: 'blocked' });

    const reopened = new PrivateFolderCommandCoordinator(config);
    await expect(reopened.retry(left.projectId, left.token)).resolves.toEqual({ kind: 'blocked' });
    await expect(reopened.retry(right.projectId, right.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(2);
    leftWorker.emit('exit', 1);
    await Promise.resolve();
    owner.close();
    await expect(reopened.retry(left.projectId, left.token)).resolves.toEqual({ kind: 'blocked' });
    reopened.close();
  });

  it('keeps a thrown send and a stale reply uncertain without redispatching', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const firstRecord = stage(coordinator);
    workers.failPost = true;
    await expect(coordinator.dispatch(firstRecord.projectId, firstRecord.token)).resolves.toEqual({
      kind: 'uncertain',
    });
    workers.failPost = false;
    expect(coordinator.read(firstRecord.projectId)?.state).toBe('dispatch-uncertain');
    await expect(coordinator.retry(firstRecord.projectId, firstRecord.token)).resolves.toEqual({
      kind: 'blocked',
    });

    const secondRecord = stage(coordinator, request('synthetic-other'));
    const second = coordinator.dispatch(secondRecord.projectId, secondRecord.token);
    workers.instances[1]!.emit('message', {
      version: 1,
      requestId: 'transport-synthetic-other',
      ok: false,
      code: 'stale',
      currentRevision: 'other-revision',
    });
    await expect(second).resolves.toEqual({ kind: 'uncertain' });
    expect(coordinator.read(secondRecord.projectId)?.state).toBe('dispatch-uncertain');
    expect(workers.instances).toHaveLength(2);
    workers.instances[0]!.emit('exit', 1);
    workers.instances[1]!.emit('exit', 1);
    await Promise.resolve();
    coordinator.close();
  });

  it('does not reuse an old exit witness when a replacement worker cannot be created', async () => {
    const coordinator = new PrivateFolderCommandCoordinator(fixture());
    const record = stage(coordinator);
    const first = coordinator.dispatch(record.projectId, record.token);
    workers.instances[0]!.emit('exit', 1);
    await expect(first).resolves.toEqual({ kind: 'uncertain' });
    await Promise.resolve();

    workers.failCreate = true;
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'uncertain',
    });
    workers.failCreate = false;
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    expect(workers.instances).toHaveLength(1);
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    coordinator.close();
  });

  it('never starts a worker when the durable initial claim cannot be acquired', async () => {
    const config = fixture();
    const coordinator = new PrivateFolderCommandCoordinator(config);
    const record = stage(coordinator);
    const locker = new DatabaseSync(config.catalogPath);
    locker.exec('BEGIN IMMEDIATE');
    try {
      await expect(coordinator.dispatch(record.projectId, record.token)).rejects.toThrow();
      expect(workers.instances).toHaveLength(0);
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    expect(coordinator.read(record.projectId)?.state).toBe('staged-unsent');
    const dispatched = coordinator.dispatch(record.projectId, record.token);
    workers.instances[0]!.emit('message', receipt());
    await expect(dispatched).resolves.toMatchObject({ kind: 'confirmed' });
    workers.instances[0]!.emit('exit', 0);
    await Promise.resolve();
    coordinator.close();
  });

  it('leaves a received receipt uncertain if its catalog confirmation cannot commit', async () => {
    const config = fixture();
    const coordinator = new PrivateFolderCommandCoordinator(config);
    const record = stage(coordinator);
    const dispatched = coordinator.dispatch(record.projectId, record.token);
    const worker = workers.instances[0]!;
    const locker = new DatabaseSync(config.catalogPath);
    locker.exec('BEGIN IMMEDIATE');
    try {
      worker.emit('message', receipt());
      await expect(dispatched).resolves.toEqual({ kind: 'uncertain' });
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    expect(coordinator.read(record.projectId)?.state).toBe('dispatch-uncertain');
    expect(coordinator.acknowledge(record.projectId, record.token, JSON.stringify(receipt()))).toBe(
      false,
    );
    await expect(coordinator.retry(record.projectId, record.token)).resolves.toEqual({
      kind: 'blocked',
    });
    worker.emit('exit', 0);
    await Promise.resolve();
    const retry = coordinator.retry(record.projectId, record.token);
    workers.instances[1]!.emit('message', receipt());
    await expect(retry).resolves.toMatchObject({ kind: 'confirmed' });
    workers.instances[1]!.emit('exit', 0);
    await Promise.resolve();
    coordinator.close();
  });
});
