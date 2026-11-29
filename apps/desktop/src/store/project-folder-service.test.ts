import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { ProjectFolderWorkerClient, ProjectFolderWorkerOutcomeUnknownError, createProjectFolderPorts } from './project-folder-service.js';
import type { ProjectHeadPort, ProjectDocumentPort } from '../main/media-channel.js';

class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((_message: unknown) => {});
  readonly terminate = vi.fn(async () => 0);
  asWorker(): Worker { return this as unknown as Worker; }
}

describe('project folder worker client', () => {
  it('correlates responses and drains pending work before shutdown', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    const shutdown = client.shutdown();
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { revision: 'r1' } });
    await expect(pending).resolves.toMatchObject({ ok: true, value: { revision: 'r1' } });
    await Promise.resolve();
    const closing = worker.postMessage.mock.calls[1]?.[0] as { requestId: string; operation: string };
    expect(closing.operation).toBe('shutdown');
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', { version: 1, requestId: closing.requestId, ok: true, value: { kind: 'closed' } });
    await shutdown;
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('reports an unknown outcome for all pending work if the worker exits', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.commit', {});
    worker.emit('exit', 1);
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });

  it('does not accept a reply for an unrelated request', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    worker.emit('message', { version: 1, requestId: 'other', ok: true, value: null });
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });
});

it('uses legacy data only for explicitly unbound IDs, never after worker failure', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const legacyRead = vi.fn(() => undefined);
  const heads = { readHead: legacyRead, inspectHead: vi.fn(), commit: vi.fn(), purgeHead: vi.fn() } as unknown as ProjectHeadPort;
  const docs = { get: vi.fn(), put: vi.fn() } as unknown as ProjectDocumentPort;
  const ports = createProjectFolderPorts(client, heads, docs);

  const unbound = ports.heads.readHead('old-project');
  let sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { kind: 'unbound' } });
  await expect(unbound).resolves.toBeUndefined();
  expect(legacyRead).toHaveBeenCalledOnce();

  const failed = ports.heads.readHead('folder-project');
  sent = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: false, code: 'operation-failed' });
  await expect(failed).rejects.toThrow('Project folder operation failed');
  expect(legacyRead).toHaveBeenCalledOnce();
  const shutdown = client.shutdown();
  const closing = worker.postMessage.mock.calls[2]?.[0] as { requestId: string; operation: string };
  expect(closing.operation).toBe('shutdown');
  worker.emit('message', { version: 1, requestId: closing.requestId, ok: true, value: { kind: 'closed' } });
  await shutdown;
});
