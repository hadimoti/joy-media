import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ControlPlaneProjectBinding,
  getControlPlaneProjectBinding,
  upsertControlPlaneProjectBinding,
} from './project-control-plane.js';
import {
  syncProjectDocumentBinding,
  watchProjectRevision,
  type SyncProjectDocument,
} from './project-document-sync.js';
import type { JoyProjectV1 } from '@joy-media/project-schema';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

const binding: ControlPlaneProjectBinding = {
  editorProjectId: 'local-edit-1',
  controlPlaneProjectId: 'project-server-1',
  title: 'Campaign cut',
};

const document: JoyProjectV1 = {
  schemaVersion: 1,
  id: 'local-edit-1',
  title: 'Campaign cut',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  rootCompositionId: 'comp-1',
  settings: { defaultLocale: 'en' },
  compositions: {},
  assets: {},
  variables: {},
  markers: [],
  visualObjects: {},
  captionDocuments: {},
  pluginData: {},
};

const revisionId = 'cas-rev-abc123';

// Success response matching the binding and revision
const successResponse = {
  projectId: 'project-server-1',
  revisionId: 'cas-rev-abc123',
};

// Conflict error (409 DOCUMENT_REVISION_CONFLICT)
class ConflictError extends Error {
  constructor(override readonly message: string) {
    super(message);
    this.name = 'ConflictError';
  }
  readonly status = 409;
  readonly code = 'DOCUMENT_REVISION_CONFLICT';
}

// Generic network error
class NetworkError extends Error {
  constructor(override readonly message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

describe('project-document-sync', () => {
  it('performs first sync and persists documentRevisionId', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    const result = await syncProjectDocumentBinding(
      binding,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(result).toEqual({
      kind: 'success',
      projectId: 'project-server-1',
      revisionId: 'cas-rev-abc123',
    });

    expect(syncProjectDocument).toHaveBeenCalledWith('project-server-1', {
      baseRevisionId: '',
      revisionId: 'cas-rev-abc123',
      document,
    });

    const persisted = getControlPlaneProjectBinding(storage, 'local-edit-1', 'local');
    expect(persisted?.documentRevisionId).toBe('cas-rev-abc123');
  });

  it('treats an already-persisted revision as an idempotent sync', async () => {
    const storage = memoryStorage();
    const bindingWithRevision: ControlPlaneProjectBinding = {
      ...binding,
      documentRevisionId: revisionId,
    };
    const syncProjectDocument: SyncProjectDocument = vi.fn();

    await expect(
      syncProjectDocumentBinding(
        bindingWithRevision,
        document,
        revisionId,
        storage,
        syncProjectDocument,
      ),
    ).resolves.toEqual({
      kind: 'success',
      projectId: binding.controlPlaneProjectId,
      revisionId,
    });
    expect(syncProjectDocument).not.toHaveBeenCalled();
  });

  it('performs subsequent CAS sync with previous documentRevisionId as base', async () => {
    const storage = memoryStorage();
    const bindingWithRevision: ControlPlaneProjectBinding = {
      ...binding,
      documentRevisionId: 'cas-rev-previous',
    };
    upsertControlPlaneProjectBinding(storage, bindingWithRevision, 'user-1');

    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    const result = await syncProjectDocumentBinding(
      bindingWithRevision,
      document,
      revisionId,
      storage,
      syncProjectDocument,
      { ownerKey: 'user-1' },
    );

    expect(result).toEqual({
      kind: 'success',
      projectId: 'project-server-1',
      revisionId: 'cas-rev-abc123',
    });

    expect(syncProjectDocument).toHaveBeenCalledWith('project-server-1', {
      baseRevisionId: 'cas-rev-previous',
      revisionId: 'cas-rev-abc123',
      document,
    });

    const persisted = getControlPlaneProjectBinding(storage, 'local-edit-1', 'user-1');
    expect(persisted?.documentRevisionId).toBe('cas-rev-abc123');
  });

  it('serializes concurrent syncs and advances the later request to the persisted CAS head', async () => {
    const storage = memoryStorage();
    upsertControlPlaneProjectBinding(
      storage,
      { ...binding, documentRevisionId: 'cas-rev-old' },
      'local',
    );

    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const syncProjectDocument: SyncProjectDocument = vi
      .fn()
      .mockImplementationOnce(async (_projectId, params) => {
        await firstStarted;
        return { projectId: binding.controlPlaneProjectId, revisionId: params.revisionId };
      })
      .mockImplementationOnce(async (_projectId, params) => ({
        projectId: binding.controlPlaneProjectId,
        revisionId: params.revisionId,
      }));

    const first = syncProjectDocumentBinding(
      { ...binding, documentRevisionId: 'cas-rev-old' },
      document,
      'cas-rev-first',
      storage,
      syncProjectDocument,
    );
    const second = syncProjectDocumentBinding(
      { ...binding, documentRevisionId: 'cas-rev-old' },
      document,
      'cas-rev-second',
      storage,
      syncProjectDocument,
    );

    await vi.waitFor(() => expect(syncProjectDocument).toHaveBeenCalledTimes(1));
    releaseFirst?.();
    try {
      await expect(first).resolves.toEqual({
        kind: 'success',
        projectId: binding.controlPlaneProjectId,
        revisionId: 'cas-rev-first',
      });
      await expect(second).resolves.toEqual({
        kind: 'success',
        projectId: binding.controlPlaneProjectId,
        revisionId: 'cas-rev-second',
      });
    } finally {
      releaseFirst?.();
      await Promise.allSettled([first, second]);
    }

    expect(syncProjectDocument).toHaveBeenNthCalledWith(1, binding.controlPlaneProjectId, {
      baseRevisionId: 'cas-rev-old',
      revisionId: 'cas-rev-first',
      document,
    });
    expect(syncProjectDocument).toHaveBeenNthCalledWith(2, binding.controlPlaneProjectId, {
      baseRevisionId: 'cas-rev-first',
      revisionId: 'cas-rev-second',
      document,
    });
    expect(
      getControlPlaneProjectBinding(storage, 'local-edit-1', 'local')?.documentRevisionId,
    ).toBe('cas-rev-second');
  });

  it('coalesces a repeated in-flight revision after the first sync persists it', async () => {
    const storage = memoryStorage();
    upsertControlPlaneProjectBinding(
      storage,
      { ...binding, documentRevisionId: 'cas-rev-old' },
      'local',
    );

    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const syncProjectDocument: SyncProjectDocument = vi
      .fn()
      .mockImplementation(async (_projectId, params) => {
        await firstStarted;
        return { projectId: binding.controlPlaneProjectId, revisionId: params.revisionId };
      });

    const first = syncProjectDocumentBinding(
      { ...binding, documentRevisionId: 'cas-rev-old' },
      document,
      'cas-rev-next',
      storage,
      syncProjectDocument,
    );
    const second = syncProjectDocumentBinding(
      { ...binding, documentRevisionId: 'cas-rev-old' },
      document,
      'cas-rev-next',
      storage,
      syncProjectDocument,
    );

    await vi.waitFor(() => expect(syncProjectDocument).toHaveBeenCalledTimes(1));
    releaseFirst?.();
    try {
      await expect(first).resolves.toEqual({
        kind: 'success',
        projectId: binding.controlPlaneProjectId,
        revisionId: 'cas-rev-next',
      });
      await expect(second).resolves.toEqual({
        kind: 'success',
        projectId: binding.controlPlaneProjectId,
        revisionId: 'cas-rev-next',
      });
    } finally {
      releaseFirst?.();
      await Promise.allSettled([first, second]);
    }
    expect(syncProjectDocument).toHaveBeenCalledTimes(1);
  });

  it('returns conflict result and leaves binding unchanged on 409 DOCUMENT_REVISION_CONFLICT', async () => {
    const storage = memoryStorage();
    const bindingWithRevision: ControlPlaneProjectBinding = {
      ...binding,
      documentRevisionId: 'cas-rev-old',
    };
    upsertControlPlaneProjectBinding(storage, bindingWithRevision, 'local');

    const conflict = new ConflictError('base revision mismatch');
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockRejectedValue(conflict);

    const result = await syncProjectDocumentBinding(
      bindingWithRevision,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(result).toEqual({
      kind: 'conflict',
      message: 'base revision mismatch',
    });

    // Binding should be unchanged
    const persisted = getControlPlaneProjectBinding(storage, 'local-edit-1', 'local');
    expect(persisted?.documentRevisionId).toBe('cas-rev-old');
  });

  it('fails without network call when document.id does not match binding.editorProjectId', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    const mismatchedDocument = {
      ...document,
      id: 'different-id',
    };

    const result = await syncProjectDocumentBinding(
      binding,
      mismatchedDocument,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(syncProjectDocument).not.toHaveBeenCalled();
    expect(result.kind).toBe('request-failure');
    expect((result as { kind: 'request-failure'; error: Error }).error).toBeInstanceOf(Error);
    expect((result as { kind: 'request-failure'; error: Error }).error.message).toContain(
      'does not match',
    );
  });

  it('fails without persistence when sync response projectId does not match', async () => {
    const storage = memoryStorage();
    const mismatchedResponse = {
      projectId: 'project-server-999',
      revisionId: 'cas-rev-abc123',
    };
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(mismatchedResponse);

    const result = await syncProjectDocumentBinding(
      binding,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(result.kind).toBe('request-failure');

    // No binding should be persisted
    const persisted = getControlPlaneProjectBinding(storage, 'local-edit-1', 'local');
    expect(persisted).toBeUndefined();
  });

  it('fails without persistence when sync response revisionId does not match', async () => {
    const storage = memoryStorage();
    const mismatchedResponse = {
      projectId: 'project-server-1',
      revisionId: 'cas-rev-different',
    };
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(mismatchedResponse);

    const result = await syncProjectDocumentBinding(
      binding,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(result.kind).toBe('request-failure');

    // No binding should be persisted
    const persisted = getControlPlaneProjectBinding(storage, 'local-edit-1', 'local');
    expect(persisted).toBeUndefined();
  });

  it('persists binding with owner-scoped key', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    await syncProjectDocumentBinding(binding, document, revisionId, storage, syncProjectDocument, {
      ownerKey: 'gmail-user',
    });

    // Should be persisted under gmail-user
    const persistedGmail = getControlPlaneProjectBinding(storage, 'local-edit-1', 'gmail-user');
    expect(persistedGmail?.documentRevisionId).toBe('cas-rev-abc123');

    // Should NOT be under local
    const persistedLocal = getControlPlaneProjectBinding(storage, 'local-edit-1', 'local');
    expect(persistedLocal).toBeUndefined();
  });

  it('propagates non-conflict errors unchanged', async () => {
    const storage = memoryStorage();
    const networkError = new NetworkError('connection refused');
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockRejectedValue(networkError);

    const result = await syncProjectDocumentBinding(
      binding,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    expect(result.kind).toBe('request-failure');
    expect((result as { kind: 'request-failure'; error: unknown }).error).toBe(networkError);
  });

  it('does not mutate the input binding', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    const originalBinding: ControlPlaneProjectBinding = {
      ...binding,
    };

    await syncProjectDocumentBinding(
      originalBinding,
      document,
      revisionId,
      storage,
      syncProjectDocument,
    );

    // Original binding should be unchanged
    expect(originalBinding.documentRevisionId).toBeUndefined();
  });

  it('does not mutate the input document', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    const originalDocument = {
      ...document,
    };

    await syncProjectDocumentBinding(
      binding,
      originalDocument,
      revisionId,
      storage,
      syncProjectDocument,
    );

    // Original document should be unchanged
    expect(originalDocument).toEqual(document);
  });

  // R2 / GAP 1a
  it('forwards an explicit lookInstances document to the transport', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);
    const lookInstances = { id: 'local-edit-1', schemaVersion: 1 as const, instances: {} };

    await syncProjectDocumentBinding(binding, document, revisionId, storage, syncProjectDocument, {
      lookInstances,
    });

    expect(syncProjectDocument).toHaveBeenCalledWith('project-server-1', {
      baseRevisionId: '',
      revisionId,
      document,
      lookInstances,
    });
  });

  it('omits lookInstances from the payload when none is supplied (legacy shape)', async () => {
    const storage = memoryStorage();
    const syncProjectDocument: SyncProjectDocument = vi.fn().mockResolvedValue(successResponse);

    await syncProjectDocumentBinding(binding, document, revisionId, storage, syncProjectDocument);

    const [, params] = (syncProjectDocument as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0]!;
    expect('lookInstances' in (params as object)).toBe(false);
  });
});

describe('native revision polling', () => {
  afterEach(() => vi.useRealTimers());

  it('retries reads, reports a changed revision once, and stops polling', async () => {
    vi.useFakeTimers();
    const check = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const changed = vi.fn();
    const stop = watchProjectRevision(check, changed, 10);
    await vi.advanceTimersByTimeAsync(30);
    expect(check).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(check).toHaveBeenCalledTimes(3);
    stop();
  });

  it('ignores a changed revision arriving after disposal', async () => {
    vi.useFakeTimers();
    let resolve!: (value: boolean) => void;
    const changed = vi.fn();
    const stop = watchProjectRevision(
      () =>
        new Promise<boolean>((done) => {
          resolve = done;
        }),
      changed,
      10,
    );
    await vi.advanceTimersByTimeAsync(10);
    stop();
    resolve(true);
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();
  });
});
