import { describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1, ProjectRevisionId } from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  DOCUMENT_AUTOSYNC_DEBOUNCE_MS,
  DOCUMENT_AUTOSYNC_RETRY_INITIAL_MS,
  ProjectDocumentAutosync,
} from './project-document-autosync.js';
import {
  getControlPlaneProjectBinding,
  type ControlPlaneProjectBinding,
} from './project-control-plane.js';
import type { SyncProjectDocument } from './project-document-sync.js';
import type { ProjectHydrationSession } from './project-document-hydration.js';
import type { BrowserProjectDocument } from './control-plane-client.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

const binding: ControlPlaneProjectBinding = {
  editorProjectId: 'editor-doc-1',
  controlPlaneProjectId: 'project-server-1',
  title: 'Campaign cut',
};

function document(title = 'Campaign cut'): JoyProjectV1 {
  return { ...INITIAL_EDITOR_PROJECT, id: binding.editorProjectId, title };
}

function sessionFor(
  project = document(),
): ProjectHydrationSession & { revision: ProjectRevisionId } {
  const result = {
    visualProject: project,
    lookInstances: { id: binding.editorProjectId, schemaVersion: 1, instances: {} },
    revision: 'local-1' as ProjectRevisionId,
    synchronizeVisualProject: vi.fn((next: JoyProjectV1) => next),
    synchronizeLookInstances: vi.fn(),
    synchronizeDocuments: vi.fn(),
  } as unknown as ProjectHydrationSession & { revision: ProjectRevisionId };
  Object.defineProperty(result, 'projectRevisionId', {
    get: () => result.revision,
  });
  return result;
}

function syncTransport(): SyncProjectDocument {
  return vi.fn().mockImplementation(async (projectId, params) => ({
    projectId,
    revisionId: params.revisionId,
  }));
}

class MissingDocumentError extends Error {
  readonly code = 'PROJECT_DOCUMENT_NOT_FOUND';
}

class ConflictError extends Error {
  readonly status = 409;
  readonly code = 'DOCUMENT_REVISION_CONFLICT';
}

describe('ordinary project document autosync', () => {
  it('does not hydrate or write a binding when a pending read completes after stop', async () => {
    const storage = memoryStorage();
    const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: syncTransport() });
    const session = sessionFor();
    let resolve!: (value: BrowserProjectDocument) => void;
    const pending = autosync.bootstrap(
      session,
      binding,
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      'owner-1',
    );
    autosync.stop();
    resolve({
      projectId: binding.controlPlaneProjectId,
      revisionId: 'remote-stop',
      document: document('Stale'),
    });

    await expect(pending).resolves.toEqual({ kind: 'cancelled' });
    expect(session.synchronizeDocuments).not.toHaveBeenCalled();
    expect(
      getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
    ).toBeUndefined();
  });

  it('cancels an effect-owned read and suppresses late missing errors', async () => {
    const storage = memoryStorage();
    const autosync = new ProjectDocumentAutosync({
      storage,
      syncProjectDocument: syncTransport(),
      isDocumentMissing: (error) => error instanceof MissingDocumentError,
    });
    const controller = new AbortController();
    let reject!: (error: Error) => void;
    const pending = autosync.bootstrap(
      sessionFor(),
      binding,
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
      'owner-1',
      controller.signal,
    );
    controller.abort();
    reject(new MissingDocumentError('not found'));
    await expect(pending).resolves.toEqual({ kind: 'cancelled' });
    expect(
      getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
    ).toBeUndefined();
  });

  it('does not apply an effect-owned response after a project transition', async () => {
    const storage = memoryStorage();
    const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: syncTransport() });
    const session = sessionFor();
    const controller = new AbortController();
    let resolve!: (value: BrowserProjectDocument) => void;
    const pending = autosync.bootstrap(
      session,
      binding,
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      'owner-1',
      controller.signal,
    );
    controller.abort();
    resolve({
      projectId: binding.controlPlaneProjectId,
      revisionId: 'remote-old',
      document: document('Old project'),
    });
    await expect(pending).resolves.toEqual({ kind: 'cancelled' });
    expect(session.synchronizeDocuments).not.toHaveBeenCalled();
    expect(
      getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
    ).toBeUndefined();
  });

  it('lets the newest bootstrap win when an older read resolves last', async () => {
    const storage = memoryStorage();
    const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: syncTransport() });
    const session = sessionFor();
    let resolveOld!: (value: BrowserProjectDocument) => void;
    const old = autosync.bootstrap(
      session,
      binding,
      () =>
        new Promise((done) => {
          resolveOld = done;
        }),
      'owner-1',
    );
    await expect(
      autosync.bootstrap(
        session,
        binding,
        async () => ({
          projectId: binding.controlPlaneProjectId,
          revisionId: 'remote-new',
          document: document('Newest'),
        }),
        'owner-1',
      ),
    ).resolves.toEqual({ kind: 'hydrated', revisionId: 'remote-new' });
    resolveOld({
      projectId: binding.controlPlaneProjectId,
      revisionId: 'remote-old',
      document: document('Older'),
    });

    await expect(old).resolves.toEqual({ kind: 'cancelled' });
    expect(session.synchronizeDocuments).toHaveBeenCalledTimes(1);
    expect(session.synchronizeDocuments).toHaveBeenCalledWith(document('Newest'), undefined);
    expect(getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1')).toEqual({
      ...binding,
      documentRevisionId: 'remote-new',
    });
  });

  it('does not start a new read after stop', async () => {
    const autosync = new ProjectDocumentAutosync({
      storage: memoryStorage(),
      syncProjectDocument: syncTransport(),
    });
    const load = vi.fn();
    autosync.stop();
    await expect(autosync.bootstrap(sessionFor(), binding, load, 'owner-1')).resolves.toEqual({
      kind: 'cancelled',
    });
    expect(load).not.toHaveBeenCalled();
  });

  it('reports a conflict when bootstrap replaces the binding before an older sync completes', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      let completeSync!: (response: { projectId: string; revisionId: string }) => void;
      const sync: SyncProjectDocument = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            completeSync = resolve;
          }),
      );
      const onResult = vi.fn();
      const autosync = new ProjectDocumentAutosync({
        storage,
        syncProjectDocument: sync,
        onResult,
      });
      const session = sessionFor();

      await autosync.bootstrap(
        session,
        binding,
        async () => ({
          projectId: binding.controlPlaneProjectId,
          revisionId: 'remote-base',
          document: document(),
        }),
        'owner-1',
      );
      autosync.schedule(binding, document('Local edit'), 'local-r1', 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).toHaveBeenCalledTimes(1);

      await autosync.bootstrap(
        session,
        binding,
        async () => ({
          projectId: binding.controlPlaneProjectId,
          revisionId: 'remote-r2',
          document: document(),
        }),
        'owner-1',
      );
      completeSync({ projectId: binding.controlPlaneProjectId, revisionId: 'local-r1' });
      await vi.advanceTimersByTimeAsync(0);

      expect(getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1')).toEqual({
        ...binding,
        documentRevisionId: 'remote-r2',
      });
      expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ kind: 'conflict' }));
      autosync.schedule(binding, document('Later edit'), 'local-r3', 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).toHaveBeenCalledTimes(1);
      autosync.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hydrates an existing remote head before saving and does not echo local initial state', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });
      const session = sessionFor(document('Initial local state'));

      await expect(
        autosync.bootstrap(
          session,
          binding,
          async () => ({
            projectId: binding.controlPlaneProjectId,
            revisionId: 'remote-head-1',
            document: document('Remote head'),
          }),
          'owner-1',
        ),
      ).resolves.toEqual({ kind: 'hydrated', revisionId: 'remote-head-1' });

      autosync.schedule(binding, session.visualProject, session.projectRevisionId, 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).not.toHaveBeenCalled();
      expect(session.synchronizeDocuments).toHaveBeenCalledWith(document('Remote head'), undefined);
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toMatchObject({ documentRevisionId: 'remote-head-1' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves a missing cloud document and a later reload reads that saved head without another write', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const first = new ProjectDocumentAutosync({
        storage,
        syncProjectDocument: sync,
        isDocumentMissing: (error) => error instanceof MissingDocumentError,
      });
      const local = document('First local save');
      const firstSession = sessionFor(local);
      await expect(
        first.bootstrap(
          firstSession,
          binding,
          async () => {
            throw new MissingDocumentError('not found');
          },
          'owner-1',
        ),
      ).resolves.toEqual({ kind: 'missing' });

      first.schedule(binding, local, 'local-save-1', 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toMatchObject({ documentRevisionId: 'local-save-1' });

      const reloaded = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });
      const reloadSession = sessionFor(local);
      await expect(
        reloaded.bootstrap(
          reloadSession,
          { ...binding, documentRevisionId: 'local-save-1' },
          async () => ({
            projectId: binding.controlPlaneProjectId,
            revisionId: 'local-save-1',
            document: local,
          }),
          'owner-1',
        ),
      ).resolves.toEqual({ kind: 'unchanged', revisionId: 'local-save-1' });
      reloaded.schedule(binding, local, reloadSession.projectRevisionId, 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the observed remote head as the CAS base when a local edit wins a slow hydration', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });
      const local = document('Local recovery');
      const session = sessionFor(local);

      await expect(
        autosync.bootstrap(
          session,
          binding,
          async () => {
            session.revision = 'local-recovery-2';
            return {
              projectId: binding.controlPlaneProjectId,
              revisionId: 'remote-head-1',
              document: document('Remote head'),
            };
          },
          'owner-1',
        ),
      ).resolves.toEqual({ kind: 'local-changed', revisionId: 'remote-head-1' });

      autosync.schedule(binding, local, session.projectRevisionId, 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);

      expect(sync).toHaveBeenCalledWith(
        binding.controlPlaneProjectId,
        expect.objectContaining({
          baseRevisionId: 'remote-head-1',
          revisionId: 'local-recovery-2',
          document: local,
        }),
      );
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toMatchObject({ documentRevisionId: 'local-recovery-2' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps local recovery untouched and stops automatic writes on a CAS conflict', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const outcomes: string[] = [];
      const sync: SyncProjectDocument = vi
        .fn()
        .mockRejectedValue(new ConflictError('remote changed'));
      const autosync = new ProjectDocumentAutosync({
        storage,
        syncProjectDocument: sync,
        onResult: (outcome) => outcomes.push(outcome.kind),
      });

      autosync.schedule(
        { ...binding, documentRevisionId: 'remote-old' },
        document(),
        'local-2',
        'owner-1',
      );
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      autosync.schedule(
        { ...binding, documentRevisionId: 'remote-old' },
        document('Later local edit'),
        'local-3',
        'owner-1',
      );
      await vi.advanceTimersByTimeAsync(
        DOCUMENT_AUTOSYNC_RETRY_INITIAL_MS + DOCUMENT_AUTOSYNC_DEBOUNCE_MS,
      );

      expect(sync).toHaveBeenCalledTimes(1);
      expect(outcomes).toEqual(['conflict']);
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries request failures without losing the latest local revision', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync: SyncProjectDocument = vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockImplementation(async (projectId, params) => ({
          projectId,
          revisionId: params.revisionId,
        }));
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });

      autosync.schedule(binding, document(), 'local-2', 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      expect(sync).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_RETRY_INITIAL_MS);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toMatchObject({ documentRevisionId: 'local-2' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('debounces and coalesces successive revisions for one owner/project', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });

      autosync.schedule(binding, document('First edit'), 'local-2', 'owner-1');
      autosync.schedule(binding, document('Newest edit'), 'local-3', 'owner-1');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS - 1);
      expect(sync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledWith(
        binding.controlPlaneProjectId,
        expect.objectContaining({
          baseRevisionId: '',
          revisionId: 'local-3',
          document: document('Newest edit'),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps pending writes scoped to their owner and project across a project switch', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });
      const nextBinding: ControlPlaneProjectBinding = {
        editorProjectId: 'editor-doc-2',
        controlPlaneProjectId: 'project-server-2',
        title: 'Second cut',
      };
      const nextDocument = { ...document('Second cut'), id: nextBinding.editorProjectId };

      autosync.schedule(binding, document(), 'local-a', 'owner-1');
      autosync.schedule(nextBinding, nextDocument, 'local-b', 'owner-2');
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);

      expect(sync).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenCalledWith(
        binding.controlPlaneProjectId,
        expect.objectContaining({
          revisionId: 'local-a',
          document: document(),
        }),
      );
      expect(sync).toHaveBeenCalledWith(
        nextBinding.controlPlaneProjectId,
        expect.objectContaining({
          revisionId: 'local-b',
          document: nextDocument,
        }),
      );
      expect(
        getControlPlaneProjectBinding(storage, binding.editorProjectId, 'owner-1'),
      ).toMatchObject({ documentRevisionId: 'local-a' });
      expect(
        getControlPlaneProjectBinding(storage, nextBinding.editorProjectId, 'owner-2'),
      ).toMatchObject({ documentRevisionId: 'local-b' });
    } finally {
      vi.useRealTimers();
    }
  });

  // R2 / GAP 1a
  it('forwards the queued lookInstances document to the transport under the same revision', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = syncTransport();
      const autosync = new ProjectDocumentAutosync({ storage, syncProjectDocument: sync });
      const lookInstances = {
        id: binding.editorProjectId,
        schemaVersion: 1 as const,
        instances: {},
      };

      autosync.schedule(binding, document('With looks'), 'local-2', 'owner-1', lookInstances);
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);

      expect(sync).toHaveBeenCalledWith(
        binding.controlPlaneProjectId,
        expect.objectContaining({ revisionId: 'local-2', lookInstances }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a CAS conflict on a Look-carrying write leaves recovery untouched and stops writes', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const sync = vi.fn().mockRejectedValue(new ConflictError('revision conflict'));
      const outcomes: string[] = [];
      const autosync = new ProjectDocumentAutosync({
        storage,
        syncProjectDocument: sync as unknown as SyncProjectDocument,
        onResult: (r) => outcomes.push(r.kind),
      });
      const lookInstances = {
        id: binding.editorProjectId,
        schemaVersion: 1 as const,
        instances: {},
      };

      autosync.schedule(binding, document(), 'local-2', 'owner-1', lookInstances);
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);
      // A further scheduled write after a conflict is dropped (no second call).
      autosync.schedule(binding, document('Later'), 'local-3', 'owner-1', lookInstances);
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSYNC_DEBOUNCE_MS);

      expect(outcomes).toEqual(['conflict']);
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
