import type * as stockProviders from '@joy-media/project-persistence/stock-providers';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIpcHandlers, dispatchIpcRequest, DRIVE_TYPE_WAIT_MS } from './ipc-handlers.js';
import { createFileRegistry } from './file-registry.js';
import { createWorkerSupervisor } from './worker-supervisor.js';
import type { SupervisedChild } from './worker-supervisor.js';
import { LocalDatabase } from '../store/local-database.js';
import {
  ASSET_LIBRARY_IDENTITY_UNSUPPORTED,
  ASSET_LIBRARY_ROOT_CHANGED,
  createAssetLibraryCatalogWitnesses,
  resolveLibraryFolderSource,
  type AssetLibraryCatalogWitnesses,
} from '../store/asset-library.js';
import { createMemorySecretStore, findRegistryProvider } from '@joy-media/provider-sdk';
import { createProviderBroker } from './providers/provider-broker.js';
import { createElectronSecretStore } from './secrets/electron-secret-store.js';
import { encodeTokenRecord, type ChatGptTokenRecord } from './oauth/chatgpt.js';
import { encodeXaiTokenRecord } from './oauth/xai.js';
import type { GenerationJobs } from './generation-jobs.js';
import { MEDIA_CHANNELS } from './media-channel.js';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { createFolderProject } from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from '../store/project-folder-worker.js';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';

const syntheticStockDownload = vi.hoisted(() => vi.fn());
const syntheticStockApi = vi.hoisted(() => ({
  listStockProvidersStatus: vi.fn(),
  setStockProviderKey: vi.fn(),
  removeStockProviderKey: vi.fn(),
  testStockProviderKey: vi.fn(),
  searchStockAssets: vi.fn(),
}));
vi.mock('@joy-media/project-persistence/stock-providers', async (importOriginal) => ({
  ...(await importOriginal<typeof stockProviders>()),
  downloadStockAssetToLibrary: syntheticStockDownload,
  ...syntheticStockApi,
}));

const selectedMediaPath = path.join(tmpdir(), 'joy-media-ipc-test', 'Media', 'clip.mp4');

function deps(filePath = ':memory:') {
  const fileRegistry = createFileRegistry(() => 'ref-1');
  const workerSupervisor = createWorkerSupervisor({
    spawn: (): SupervisedChild => ({ once: () => {}, kill: () => true }),
    command: 'node',
    workerId: () => 'w-1',
  });
  const showOpenDialog = vi.fn(async () => ({ canceled: false, path: selectedMediaPath }));
  const localDatabase = new LocalDatabase({
    filePath,
    idFactory: () => 'job-1',
    now: () => 'T0',
  });
  const probeMedia = vi.fn(async () => ({
    checksum: 'sha-abc',
    byteSize: 123,
    kind: 'video' as const,
  }));
  const secretStore = createMemorySecretStore();
  // The broker is the real one, wired to this database and a fake provider reply.
  const providerFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
  );
  const providerBroker = createProviderBroker({
    store: {
      getProfile: (id) => localDatabase.getProviderProfile(id),
      isDisabledLegacy: (id) =>
        localDatabase
          .listProfileStates()
          .some((s) => s.profileId === id && s.state === 'disabled-legacy'),
      markCredentialUnavailable: (id) => localDatabase.markProfileCredentialUnavailable(id),
      secretVersion: (handleId) => localDatabase.secretVersion(handleId),
    },
    secrets: secretStore,
    fetch: providerFetch,
    resolveHost: async () => ['127.0.0.1'],
  });
  let idCount = 0;
  return {
    fileRegistry,
    workerSupervisor,
    showOpenDialog,
    localDatabase,
    probeMedia,
    secretStore,
    providerFetch,
    providerBroker,
    now: () => 'T0',
    newId: () => `id-${++idCount}`,
  };
}

function chatGptRecord(overrides: Partial<ChatGptTokenRecord> = {}): ChatGptTokenRecord {
  return {
    version: 1,
    clientId: 'chatgpt-client-1',
    accountId: 'chatgpt-account-1',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    accessExpiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

async function storeChatGptProfile(
  d: ReturnType<typeof deps>,
  record: ChatGptTokenRecord,
): Promise<{ readonly id: string; readonly secretHandleId: string }> {
  const profile = {
    id: 'chatgpt-profile-1',
    provider: 'chatgpt',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4o-mini',
    secretHandleId: 'chatgpt-secret-1',
    createdAt: 'T0',
    updatedAt: 'T0',
  };
  await d.secretStore.set(profile.secretHandleId, encodeTokenRecord(record));
  d.localDatabase.saveProviderProfile(profile);
  return { id: profile.id, secretHandleId: profile.secretHandleId };
}

describe('IPC dispatch', () => {
  it('routes stock settings and search through local test doubles without returning credentials', async () => {
    const d = deps();
    const openExternal = vi.fn(async () => undefined);
    const ipc = createIpcHandlers({ ...d, openExternal });
    const provider = 'unsplash';
    const entry = { provider, configured: true };
    const fixtureKey = 'synthetic-stock-fixture';
    const context = { stockSearchOwner: 'test-frame' };
    syntheticStockApi.listStockProvidersStatus.mockReturnValueOnce([entry]);
    syntheticStockApi.setStockProviderKey.mockResolvedValueOnce(entry);
    syntheticStockApi.testStockProviderKey.mockResolvedValueOnce({ ok: true });
    syntheticStockApi.removeStockProviderKey.mockResolvedValueOnce({ ...entry, configured: false });
    syntheticStockApi.searchStockAssets.mockResolvedValueOnce({ items: [], total: 0 });
    try {
      expect(ipc['desktop.stock.list-providers'](undefined)).toEqual({ ok: true, data: [entry] });
      expect(await ipc['desktop.stock.set-key']({ provider, apiKey: fixtureKey })).toEqual({
        ok: true,
        data: entry,
      });
      expect(syntheticStockApi.setStockProviderKey).toHaveBeenCalledWith(provider, fixtureKey);
      expect(await ipc['desktop.stock.test-key']({ provider })).toEqual({
        ok: true,
        data: { ok: true },
      });
      expect(await ipc['desktop.stock.remove-key']({ provider })).toEqual({
        ok: true,
        data: { ...entry, configured: false },
      });
      expect(
        await ipc['desktop.stock.search']({ query: 'synthetic shoreline', kind: 'image' }),
      ).toEqual({ ok: true, data: { items: [], total: 0 } });
      expect(
        ipc['desktop.stock.cancel-search']('48cdf173-70ae-42dd-8b78-43c841956a2e', context),
      ).toEqual({ ok: true, data: false });
      const attribution = 'https://unsplash.com/photos/fixture';
      expect(await ipc['desktop.stock.open-attribution']({ provider, url: attribution })).toEqual({
        ok: true,
        data: { opened: true },
      });
      expect(openExternal).toHaveBeenCalledWith(attribution);
    } finally {
      for (const mock of Object.values(syntheticStockApi)) mock.mockReset();
      d.localDatabase.close();
    }
  });

  it('cancels the matching synthetic stock download and keeps another request unaffected', async () => {
    const d = deps();
    const ipc = createIpcHandlers(d);
    const stage = new Promise<AbortSignal>((resolve) => {
      syntheticStockDownload.mockImplementationOnce((_request, { signal }) => {
        resolve(signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Fixture cancelled')), {
            once: true,
          });
        });
      });
    });
    const requestId = 'local-stock-download';
    try {
      const running = ipc['desktop.stock.download']({ stockId: 'pexels:video:7', requestId });
      const signal = await stage;
      expect(ipc['desktop.stock.cancel-download']({ requestId: 'other' })).toEqual({
        ok: true,
        data: { cancelled: false },
      });
      expect(signal.aborted).toBe(false);
      expect(ipc['desktop.stock.cancel-download']({ requestId })).toEqual({
        ok: true,
        data: { cancelled: true },
      });
      expect(signal.aborted).toBe(true);
      expect(await running).toMatchObject({ ok: false });
    } finally {
      syntheticStockDownload.mockReset();
      d.localDatabase.close();
    }
  });

  it('requires the real desktop editor frame for the paired-title route', async () => {
    const d = deps();
    try {
      await expect(
        dispatchIpcRequest(createIpcHandlers(d), {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.media.project.folder.paired-title',
          payload: {},
        }),
      ).resolves.toEqual({ ok: false, error: 'Title action requires the Desktop editor frame' });
    } finally {
      d.localDatabase.close();
    }
  });

  it('rejects invalid stock cursor requests before consulting providers', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const origin = 'joy-media-app://renderer';
    const channel = 'desktop.stock.search-page';
    const context = { stockSearchOwner: 'test-frame' };
    const searchId = 'c2fee01a-ee5c-466f-a7cc-5de0de6b8453';
    const cursor = '37781354-382e-4e56-96c8-65bcdcfbe0b8';
    const payload = { query: 'ocean', kind: 'video', searchId, cursor };
    try {
      await expect(dispatchIpcRequest(handlers, { origin, channel, payload })).resolves.toEqual({
        ok: false,
        error: 'Invalid stock search request.',
      });
      for (const extra of [{ cursor: 'bad-value' }, { page: 2 }, { limit: 31 }]) {
        await expect(
          dispatchIpcRequest(
            handlers,
            {
              origin,
              channel,
              payload: { ...payload, ...extra },
            },
            context,
          ),
        ).resolves.toEqual({ ok: false, error: 'Invalid stock search request.' });
      }
      await expect(
        dispatchIpcRequest(handlers, { origin, channel, payload }, context),
      ).resolves.toEqual({
        ok: false,
        error: 'Stock search expired. Search again to see more results.',
      });
    } finally {
      d.localDatabase.close();
    }
  });

  it('scopes Joy Code session commits to the created folder and reads them after reopening', async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'joy-folder-session-ipc-'));
    const catalogPath = path.join(directory, 'profile.sqlite3');
    const projectsRoot = path.join(directory, 'projects');
    const d = deps(catalogPath);
    fs.mkdirSync(projectsRoot);
    let runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let count = 0;
    const handlers = createIpcHandlers({
      ...d,
      folderWorker: {
        async request(projectId, operation, payload) {
          const result = await runtime.dispatch({
            version: 1,
            requestId: 'session-ipc-test-' + ++count,
            projectId,
            operation,
            payload,
          });
          if (result === undefined) throw new Error('Missing folder response');
          return result;
        },
      },
    });
    const projectId = 'folder-project-a';
    const sessionId = 'session-a';
    const now = '2026-12-13T10:00:00.000Z';
    const closeRuntime = () =>
      runtime.dispatch({
        version: 1,
        requestId: 'session-ipc-test-' + ++count,
        projectId,
        operation: 'shutdown',
        payload: {},
      });
    try {
      const empty = createEmptyEditorProject({
        projectId,
        title: 'Folder sessions',
        now,
        width: 320,
        height: 180,
        fps: 30,
      });
      const created = await createFolderProject({
        catalogPath,
        projectsRoot,
        title: 'Folder sessions',
        originals: [],
        commit: {
          projectId,
          requestKey: 'head-initial',
          expectedRevision: null,
          bundle: {
            timeline: empty.timeline,
            visual: empty.visual,
            lookInstances: emptyLookInstancesDocument(projectId),
          },
          policyDigest: 'policy-v1',
          operationDigest: 'operation-v1',
        },
      });
      if (!created.ok) throw new Error(created.message);
      const scope = {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: created.value.revision,
      };
      const read = (payload: unknown = scope) =>
        dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.joy-code.project.read',
          payload,
        });
      expect(d.localDatabase.projectHeads.readHead(projectId)).toBeUndefined();
      await expect(read()).resolves.toMatchObject({ ok: true, data: { status: 'missing' } });
      await expect(
        read({ ...scope, expectedProjectRevision: 'stale-head' }),
      ).resolves.toMatchObject({
        ok: true,
        data: { status: 'stale-project', currentProjectRevision: created.value.revision },
      });
      const record = {
        schemaVersion: 3,
        projectId,
        revision: 0,
        activeSessionId: sessionId,
        sessions: [
          {
            id: sessionId,
            createdAt: now,
            updatedAt: now,
            draft: 'A project-local draft.',
            conversation: {
              version: 1,
              id: sessionId,
              status: 'draft',
              messages: [],
              updatedAt: now,
            },
          },
        ],
        events: [],
      };
      const commit = (expectedProjectRevision: string) =>
        dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.joy-code.project.commit',
          payload: {
            ...scope,
            expectedProjectRevision,
            expectedIndexRevision: null,
            indexRevision: 'folder-session-index-1',
            operationId: 'folder-session-commit-1',
            record,
          },
        });
      await expect(commit('stale-head')).resolves.toMatchObject({
        ok: true,
        data: { status: 'stale-project' },
      });
      await expect(commit(scope.expectedProjectRevision)).resolves.toMatchObject({
        ok: true,
        data: { status: 'committed', indexRevision: 'folder-session-index-1' },
      });

      await closeRuntime();
      runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
      await expect(read()).resolves.toMatchObject({
        ok: true,
        data: { status: 'ready', indexRevision: 'folder-session-index-1', record },
      });
      await expect(commit(scope.expectedProjectRevision)).resolves.toMatchObject({
        ok: true,
        data: { status: 'replayed', indexRevision: 'folder-session-index-1' },
      });
    } finally {
      await closeRuntime();
      d.localDatabase.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reads and commits a session only under the current catalog project head revision', async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'joy-session-ipc-'));
    const d = deps(path.join(directory, 'profile.sqlite3'));
    const handlers = createIpcHandlers(d);
    const channel = 'desktop.joy-code.session.read' as const;
    const commitChannel = 'desktop.joy-code.session.commit' as const;
    const projectId = 'catalog-a';
    const sessionId = 'session-a';
    let originalClosed = false;
    const bundle: ProjectDocumentBundle = {
      timeline: { ...emptySpikeProject(), id: 'timeline-a' },
      visual: { ...createLegacyAnimationFixture(), id: 'visual-a' },
      lookInstances: { id: 'looks-a', schemaVersion: 1, instances: {} },
    };
    try {
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel,
          payload: {
            schemaVersion: 1,
            projectId,
            sessionId,
            expectedProjectRevision: 'revision-missing',
          },
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'project-missing', projectId, sessionId },
      });

      d.localDatabase.projectHeads.commit({
        projectId,
        requestKey: 'head-initial',
        expectedRevision: null,
        bundle,
        policyDigest: 'policy-v1',
        operationDigest: 'operation-v1',
      });
      const head = d.localDatabase.projectHeads.readHead(projectId)!;
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.joy-code.project.read',
          payload: {
            schemaVersion: 1,
            projectId,
            expectedProjectRevision: head.revision,
          },
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'missing',
          projectId,
          projectRevision: head.revision,
        },
      });
      const record = {
        schemaVersion: 3,
        projectId,
        revision: 0,
        activeSessionId: sessionId,
        sessions: [
          {
            id: sessionId,
            createdAt: '2026-11-24T10:00:00.000Z',
            updatedAt: '2026-11-24T10:00:00.000Z',
            conversation: {
              version: 1,
              id: sessionId,
              status: 'draft',
              messages: [],
              updatedAt: '2026-11-24T10:00:00.000Z',
            },
          },
        ],
        events: [],
      };
      const readRequest = {
        schemaVersion: 1,
        projectId,
        sessionId,
        expectedProjectRevision: head.revision,
      };
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel,
          payload: readRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'missing',
          projectId,
          sessionId,
          projectRevision: head.revision,
        },
      });

      const commitRequest = {
        schemaVersion: 1,
        projectId,
        sessionId,
        expectedProjectRevision: head.revision,
        expectedSessionRevision: null,
        sessionRevision: 'session-revision-1',
        operationId: 'migration-session-a',
        record,
      };
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: commitChannel,
          payload: commitRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'committed',
          projectId,
          sessionId,
          projectRevision: head.revision,
          sessionRevision: 'session-revision-1',
        },
      });
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: commitChannel,
          payload: commitRequest,
        }),
      ).toMatchObject({ ok: true, data: { schemaVersion: 1, status: 'replayed' } });
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel,
          payload: readRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'ready',
          projectId,
          sessionId,
          projectRevision: head.revision,
          sessionRevision: 'session-revision-1',
          record,
        },
      });

      const projectReadChannel = 'desktop.joy-code.project.read' as const;
      const projectCommitChannel = 'desktop.joy-code.project.commit' as const;
      const projectReadRequest = {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: head.revision,
      };
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: projectReadChannel,
          payload: projectReadRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'ready',
          projectId,
          projectRevision: head.revision,
          indexRevision: null,
          record,
        },
      });
      const projectCommitRequest = {
        ...projectReadRequest,
        expectedIndexRevision: null,
        indexRevision: 'index-revision-1',
        operationId: 'session-index-adopt-1',
        record: {
          ...record,
          revision: 1,
          events: [
            {
              schemaVersion: 1,
              id: 'event-1',
              projectId,
              sessionId,
              sequence: 1,
              revision: 1,
              at: '2026-11-24T10:01:00.000Z',
              kind: 'session.created',
              summaryCode: 'session-lifecycle',
            },
          ],
        },
      };
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: projectCommitChannel,
          payload: projectCommitRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'committed',
          projectRevision: head.revision,
          indexRevision: 'index-revision-1',
        },
      });
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: projectCommitChannel,
          payload: {
            ...projectCommitRequest,
            operationId: 'second-window-stale-index',
            indexRevision: 'index-revision-2',
          },
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale',
          currentIndexRevision: 'index-revision-1',
        },
      });
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: projectReadChannel,
          payload: projectReadRequest,
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'ready',
          projectId,
          projectRevision: head.revision,
          indexRevision: 'index-revision-1',
          record: projectCommitRequest.record,
        },
      });
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: projectCommitChannel,
          payload: {
            ...projectCommitRequest,
            operationId: 'cross-project-session-index',
            indexRevision: 'index-revision-2',
            record: { ...projectCommitRequest.record, projectId: 'other-project' },
          },
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'invalid-record', code: 'PROJECT_MISMATCH' },
      });

      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: commitChannel,
          payload: {
            ...commitRequest,
            operationId: 'stale-project-write',
            expectedProjectRevision: 'revision-stale',
            expectedSessionRevision: 'session-revision-1',
            sessionRevision: 'session-revision-2',
          },
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          projectId,
          sessionId,
          currentProjectRevision: head.revision,
        },
      });

      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'https://untrusted.example',
          channel,
          payload: readRequest,
        }),
      ).toEqual({ ok: false, error: `Blocked IPC request: ${channel}` });
      d.localDatabase.close();
      originalClosed = true;
      const reopened = new LocalDatabase({ filePath: path.join(directory, 'profile.sqlite3') });
      try {
        const reopenedResult = await dispatchIpcRequest(
          createIpcHandlers({ ...d, localDatabase: reopened }),
          {
            origin: 'joy-media-app://renderer',
            channel,
            payload: { ...readRequest },
          },
        );
        expect(reopenedResult).toMatchObject({
          ok: true,
          data: {
            status: 'ready',
            projectRevision: head.revision,
            sessionRevision: 'session-revision-1',
            record,
          },
        });
        const reopenedIndex = await dispatchIpcRequest(
          createIpcHandlers({ ...d, localDatabase: reopened }),
          {
            origin: 'joy-media-app://renderer',
            channel: 'desktop.joy-code.project.read',
            payload: {
              schemaVersion: 1,
              projectId,
              expectedProjectRevision: head.revision,
            },
          },
        );
        expect(reopenedIndex).toMatchObject({
          ok: true,
          data: {
            status: 'ready',
            projectRevision: head.revision,
            indexRevision: 'index-revision-1',
            record: projectCommitRequest.record,
          },
        });
        const externalWriter = new DatabaseSync(path.join(directory, 'profile.sqlite3'));
        try {
          const corrupt = '{synthetic-corrupt-session';
          externalWriter
            .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
            .run(corrupt, projectId);
          const refusal = await dispatchIpcRequest(
            createIpcHandlers({ ...d, localDatabase: reopened }),
            {
              origin: 'joy-media-app://renderer',
              channel: projectCommitChannel,
              payload: {
                ...projectCommitRequest,
                expectedIndexRevision: 'index-revision-1',
                indexRevision: 'index-revision-2',
                operationId: 'corrupt-index-write',
              },
            },
          );
          expect(refusal).toEqual({
            ok: true,
            data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
          });
          expect(
            externalWriter
              .prepare('SELECT payload FROM joy_code_session_project_records WHERE project_id = ?')
              .get(projectId),
          ).toMatchObject({ payload: corrupt });
          const recoveredHandlers = createIpcHandlers({ ...d, localDatabase: reopened });
          const inspection = await dispatchIpcRequest(recoveredHandlers, {
            origin: 'joy-media-app://renderer',
            channel: 'desktop.joy-code.project.inspect-corruption',
            payload: projectReadRequest,
          });
          expect(inspection).toMatchObject({ ok: true, data: { status: 'corrupt' } });
          const fingerprint = (inspection as { data: { fingerprint: string } }).data.fingerprint;
          expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
          expect(JSON.stringify(inspection)).not.toContain(corrupt);
          const recovery = {
            ...projectReadRequest,
            fingerprint,
            operationId: 'explicit-synthetic-recovery',
            indexRevision: 'index-revision-recovered',
            record: projectCommitRequest.record,
          };
          const dispatchRecovery = () =>
            dispatchIpcRequest(recoveredHandlers, {
              origin: 'joy-media-app://renderer',
              channel: 'desktop.joy-code.project.recover',
              payload: recovery,
            });
          expect(await dispatchRecovery()).toMatchObject({
            ok: true,
            data: { status: 'recovered', indexRevision: 'index-revision-recovered' },
          });
          expect(await dispatchRecovery()).toMatchObject({
            ok: true,
            data: { status: 'replayed', indexRevision: 'index-revision-recovered' },
          });
          expect(
            externalWriter
              .prepare(
                'SELECT source_payload FROM joy_code_session_project_quarantine WHERE project_id = ?',
              )
              .get(projectId),
          ).toMatchObject({ source_payload: corrupt });
          expect(
            await dispatchIpcRequest(recoveredHandlers, {
              origin: 'https://untrusted.example',
              channel: 'desktop.joy-code.project.recover',
              payload: recovery,
            }),
          ).toMatchObject({ ok: false });
        } finally {
          externalWriter.close();
        }
      } finally {
        reopened.close();
      }
    } finally {
      if (!originalClosed) d.localDatabase.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns explicit RECEIPT_LIMIT_REACHED at the 256-receipt project cap without dropping prior receipts', async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'joy-desktop-receipt-cap-'));
    const d = deps(path.join(directory, 'desktop.sqlite'));
    try {
      const handlers = createIpcHandlers(d);
      const projectId = 'catalog-receipt-cap';
      const sessionId = 'session-cap';
      const bundle: ProjectDocumentBundle = {
        timeline: { ...emptySpikeProject(), id: 'timeline-cap' },
        visual: { ...createLegacyAnimationFixture(), id: 'visual-cap' },
        lookInstances: { id: 'looks-cap', schemaVersion: 1, instances: {} },
      };
      d.localDatabase.projectHeads.commit({
        projectId,
        requestKey: 'head-create-cap',
        expectedRevision: null,
        bundle,
        policyDigest: 'policy-v1',
        operationDigest: 'operation-v1',
      });
      const head = d.localDatabase.projectHeads.readHead(projectId)!;
      const baseRecord = {
        schemaVersion: 3,
        projectId,
        revision: 0,
        activeSessionId: sessionId,
        sessions: [
          {
            id: sessionId,
            createdAt: '2026-11-24T10:00:00.000Z',
            updatedAt: '2026-11-24T10:00:00.000Z',
            draft: '',
            conversation: {
              version: 1,
              id: sessionId,
              status: 'draft',
              messages: [],
              updatedAt: '2026-11-24T10:00:00.000Z',
            },
          },
        ],
        events: [],
      };
      let expectedIndexRevision: string | null = null;
      for (let index = 0; index < 256; index++) {
        const indexRevision = `index-revision-${index + 1}`;
        const committed = await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.joy-code.project.commit',
          payload: {
            schemaVersion: 1,
            projectId,
            expectedProjectRevision: head.revision,
            expectedIndexRevision,
            indexRevision,
            operationId: `operation-${index + 1}`,
            record: { ...baseRecord, revision: index },
          },
        });
        expect(committed).toEqual({
          ok: true,
          data: {
            schemaVersion: 1,
            status: 'committed',
            projectRevision: head.revision,
            indexRevision,
          },
        });
        expectedIndexRevision = indexRevision;
      }

      const capped = await dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.joy-code.project.commit',
        payload: {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: head.revision,
          expectedIndexRevision,
          indexRevision: 'index-revision-257',
          operationId: 'operation-257',
          record: { ...baseRecord, revision: 256 },
        },
      });
      expect(capped).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'unavailable',
          code: 'RECEIPT_LIMIT_REACHED',
        },
      });

      // All 256 prior receipts and the last committed revision remain intact.
      expect(
        await dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel: 'desktop.joy-code.project.read',
          payload: {
            schemaVersion: 1,
            projectId,
            expectedProjectRevision: head.revision,
          },
        }),
      ).toMatchObject({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'ready',
          indexRevision: 'index-revision-256',
        },
      });
    } finally {
      d.localDatabase.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('routes project-head calls only from the trusted editor origin', async () => {
    const invoked = vi.fn((payload: unknown) => ({ ok: true, data: payload }));
    const mediaChannel = Object.fromEntries(
      MEDIA_CHANNELS.map((channel) => [
        channel,
        channel === 'desktop.media.project.head.get' ? invoked : () => ({ ok: true }),
      ]),
    ) as unknown as NonNullable<Parameters<typeof createIpcHandlers>[0]['mediaChannel']>;
    const handlers = createIpcHandlers({ ...deps(), mediaChannel });

    await expect(
      dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.media.project.head.get',
        payload: { version: 1, projectId: 'catalog-a' },
      }),
    ).resolves.toEqual({ ok: true, data: { version: 1, projectId: 'catalog-a' } });
    await expect(
      dispatchIpcRequest(handlers, {
        origin: 'https://untrusted.example',
        channel: 'desktop.media.project.head.get',
        payload: { version: 1, projectId: 'catalog-a' },
      }),
    ).resolves.toEqual({
      ok: false,
      error: 'Blocked IPC request: desktop.media.project.head.get',
    });
    expect(invoked).toHaveBeenCalledOnce();
  });

  it('allows approved project-head channels only from the packaged editor origin', async () => {
    const invoked = vi.fn((payload: unknown) => ({ ok: true, data: payload }));
    const mediaChannel = {
      ...Object.fromEntries(MEDIA_CHANNELS.map((channel) => [channel, () => ({ ok: true })])),
      'desktop.media.project.head.commit-approved': invoked,
      'desktop.media.project.head.retire-approved': invoked,
      'desktop.media.project.head.receipt': invoked,
      'desktop.media.project.folder.package-import': invoked,
      'desktop.media.project.folder.duplicate': invoked,
    } as unknown as NonNullable<Parameters<typeof createIpcHandlers>[0]['mediaChannel']>;
    const handlers = createIpcHandlers({ ...deps(), mediaChannel });
    for (const channel of [
      'desktop.media.project.head.commit-approved',
      'desktop.media.project.head.retire-approved',
      'desktop.media.project.head.receipt',
      'desktop.media.project.folder.package-import',
      'desktop.media.project.folder.duplicate',
    ]) {
      await expect(
        dispatchIpcRequest(handlers, {
          origin: 'joy-media-app://renderer',
          channel,
          payload: { version: 1 },
        }),
      ).resolves.toEqual({ ok: true, data: { version: 1 } });
      await expect(
        dispatchIpcRequest(handlers, {
          origin: 'http://localhost:5173',
          channel,
          payload: { version: 1 },
        }),
      ).resolves.toEqual({ ok: false, error: `Blocked IPC request: ${channel}` });
    }
    expect(invoked).toHaveBeenCalledTimes(5);
  });

  it('flushes Electron DOM storage when the renderer requests it', () => {
    const flushStorageData = vi.fn();
    const handlers = createIpcHandlers({ ...deps(), flushStorageData });

    expect(handlers['desktop.storage.flush'](undefined)).toEqual({ ok: true, data: undefined });
    expect(flushStorageData).toHaveBeenCalledOnce();
  });

  it('registers every generation job operation in the main-process handler table', () => {
    const handlers = createIpcHandlers(deps());
    for (const channel of [
      'desktop.generation.start',
      'desktop.generation.status',
      'desktop.generation.cancel',
      'desktop.generation.list',
      'desktop.generation.bytes',
    ]) {
      expect(handlers[channel as keyof typeof handlers]).toBeTypeOf('function');
    }
  });

  it.each([
    { profileId: 'profile-1', kind: 'video', prompt: 'a blue square' },
    { profileId: 'profile-1', kind: 'image', prompt: 'a blue square' },
    { approved: true },
    null,
  ])('refuses generation start before dispatch for payload %#', async (payload) => {
    const d = deps();
    const start = vi.fn();
    const handlers = createIpcHandlers({
      ...d,
      generationJobs: { start } as unknown as GenerationJobs,
    });

    await expect(
      dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.generation.start',
        payload,
      }),
    ).resolves.toEqual({
      ok: false,
      code: 'GENERATION_APPROVAL_UNAVAILABLE',
      error:
        'Generation is unavailable until per-request cost approval is supported. No job was started.',
    });
    expect(start).not.toHaveBeenCalled();
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it('returns generated bytes by job id only, without ever exposing the file path', async () => {
    const d = deps();
    const row = {
      id: 'generation-1',
      kind: 'image' as const,
      provider: 'minimax',
      profileId: 'profile-1',
      model: 'MiniMax-H3-Image',
      prompt: 'a red square',
      state: 'completed' as const,
      costNote: 'Provider pricing applies.',
      filePath: '/private/generated/generation-1.png',
      sha256: 'a'.repeat(64),
      createdAt: 'T0',
      updatedAt: 'T0',
    };
    const readBytes = vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png',
      fileName: 'generation-1.png',
      job: row,
    }));
    const generationJobs = {
      readBytes,
      start: vi.fn(),
      status: vi.fn(),
      cancel: vi.fn(),
      list: vi.fn(() => []),
      resume: vi.fn(),
      stop: vi.fn(),
    } as unknown as GenerationJobs;
    const handlers = createIpcHandlers({ ...d, generationJobs });

    const reply = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.generation.bytes',
      payload: { jobId: 'generation-1' },
    });

    expect(readBytes).toHaveBeenCalledWith('generation-1');
    expect(reply).toEqual({
      ok: true,
      data: {
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: 'image/png',
        fileName: 'generation-1.png',
        job: { ...row, filePath: undefined },
      },
    });
    expect(JSON.stringify(reply)).not.toContain('/private/generated');
  });

  it('refuses a generated-bytes request without a valid job id before reading anything', async () => {
    const readBytes = vi.fn();
    const generationJobs = { readBytes } as unknown as GenerationJobs;
    const handlers = createIpcHandlers({ ...deps(), generationJobs });

    const reply = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.generation.bytes',
      payload: { jobId: '' },
    });

    expect(reply).toEqual({ ok: false, error: 'Invalid generation job id' });
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('reports generated bytes as unavailable when generation is not built in', async () => {
    const handlers = createIpcHandlers(deps());

    const reply = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.generation.bytes',
      payload: { jobId: 'generation-1' },
    });

    expect(reply).toEqual({ ok: false, error: 'Generation is not available in this build' });
  });

  it('reports a missing, unfinished, or unknown generated file as not available', async () => {
    const generationJobs = {
      readBytes: vi.fn(async () => undefined),
    } as unknown as GenerationJobs;
    const handlers = createIpcHandlers({ ...deps(), generationJobs });

    const reply = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.generation.bytes',
      payload: { jobId: 'generation-404' },
    });

    expect(reply).toEqual({ ok: false, error: 'Generated media is not available' });
  });

  it('reports a generated file that fails its checks as unreadable, without the cause', async () => {
    const generationJobs = {
      readBytes: vi.fn(async () => {
        throw new Error('sha256 mismatch at /private/generated/generation-1.png');
      }),
    } as unknown as GenerationJobs;
    const handlers = createIpcHandlers({ ...deps(), generationJobs });

    const reply = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.generation.bytes',
      payload: { jobId: 'generation-1' },
    });

    expect(reply).toEqual({ ok: false, error: 'Generated media could not be read' });
  });

  it('refuses generation starts while preserving status, cancel, and list', async () => {
    const d = deps();
    const row = {
      id: 'generation-1',
      kind: 'image' as const,
      provider: 'minimax',
      profileId: 'profile-1',
      model: 'MiniMax-H3-Image',
      prompt: 'a red square',
      state: 'queued' as const,
      costNote: 'Provider pricing applies.',
      createdAt: 'T0',
      updatedAt: 'T0',
      filePath: 'C:\\private\\generated\\image.png',
    };
    const publicRow = (({ filePath: _filePath, ...publicJob }) => publicJob)(row);
    const generationJobs = {
      start: vi.fn(async () => row),
      status: vi.fn(() => row),
      cancel: vi.fn(async () => ({ ...row, state: 'abandoned-locally' as const })),
      list: vi.fn(() => [row]),
      resume: vi.fn(),
      stop: vi.fn(),
    } as unknown as GenerationJobs;
    const handlers = createIpcHandlers({ ...d, generationJobs });
    const origin = 'joy-media-app://renderer';

    const started = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.generation.start',
      payload: {
        profileId: 'profile-1',
        kind: 'image',
        prompt: 'a red square',
        provider: 'attacker-choice',
        model: 'attacker-model',
        approved: true,
        approvalToken: 'renderer-supplied',
      },
    });
    const status = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.generation.status',
      payload: { jobId: row.id },
    });
    const cancelled = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.generation.cancel',
      payload: { jobId: row.id },
    });
    const listed = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.generation.list',
    });

    expect(started).toEqual({
      ok: false,
      code: 'GENERATION_APPROVAL_UNAVAILABLE',
      error:
        'Generation is unavailable until per-request cost approval is supported. No job was started.',
    });
    expect(generationJobs.start).not.toHaveBeenCalled();
    expect(d.providerFetch).not.toHaveBeenCalled();
    expect(status).toEqual({ ok: true, data: publicRow });
    expect(cancelled).toEqual({
      ok: true,
      data: { ...publicRow, state: 'abandoned-locally' },
    });
    expect(listed).toEqual({ ok: true, data: [publicRow] });
  });

  it('rejects requests from an origin outside the allow-list before any handler runs', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const result = await dispatchIpcRequest(handlers, {
      origin: 'https://evil.example',
      channel: 'desktop.worker-status',
    });
    expect(result.ok).toBe(false);
    expect(d.showOpenDialog).not.toHaveBeenCalled();
  });

  it('rejects an unknown channel even from an allowed origin', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.execute',
    });
    expect(result.ok).toBe(false);
  });

  it('select-file registers the chosen path and returns only the opaque ref', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.select-file',
    });
    expect(result).toEqual({
      ok: true,
      data: { kind: 'local-file', id: 'ref-1', displayName: 'clip.mp4' },
    });
  });

  it('select-file records the probed media into the manifest, keyed by the new ref', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.select-file',
    });
    expect(d.probeMedia).toHaveBeenCalledWith(selectedMediaPath);
    expect(d.localDatabase.getMedia('ref-1')).toEqual({
      refId: 'ref-1',
      checksum: 'sha-abc',
      kind: 'video',
      byteSize: 123,
      lastVerifiedAt: 'T0',
    });
  });

  it('revoke-file also forgets the media manifest entry', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const selected = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.select-file',
    });
    await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.revoke-file',
      payload: selected.data,
    });
    expect(d.localDatabase.getMedia('ref-1')).toBeUndefined();
  });

  it('request-derivative rejects a forged ref', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.request-derivative',
      payload: { ref: { kind: 'local-file', id: 'forged', displayName: 'x' }, kind: 'thumbnail' },
    });
    expect(result.ok).toBe(false);
  });

  it('request-derivative enqueues a queued job and returns its id alongside the approval', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const selected = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.select-file',
    });
    const result = await dispatchIpcRequest(handlers, {
      origin: 'http://localhost:5173',
      channel: 'desktop.request-derivative',
      payload: { ref: selected.data, kind: 'thumbnail' },
    });
    expect(result).toEqual({
      ok: true,
      data: { refId: 'ref-1', kind: 'thumbnail', jobId: 'job-1' },
    });
    expect(d.localDatabase.getJob('job-1')).toMatchObject({
      kind: 'derivative:thumbnail',
      refId: 'ref-1',
      status: 'queued',
    });
  });

  it('worker-status reflects the supervisor state', async () => {
    const d = deps();
    d.workerSupervisor.start();
    const handlers = createIpcHandlers(d);
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.worker-status',
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ connection: 'online', workerId: 'w-1', capabilities: [] });
  });

  it('worker-retry starts the Worker again and reports its new status', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.worker-retry',
      payload: undefined,
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ connection: 'online', workerId: 'w-1' });
  });

  it('startup-preference fails closed on garbage input and starts nothing', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.startup-preference',
      payload: 'not-a-real-preference',
    });
    expect(result).toEqual({ ok: true, data: 'leave-worker-alone' });
  });

  it('job-status reports an unknown job id as an error, not a thrown exception', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.job-status',
      payload: { jobId: 'missing' },
    });
    expect(result.ok).toBe(false);
  });

  it('job-status round-trips a real queued job', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.enqueueJob('export', 'ref-9');
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.job-status',
      payload: { jobId: 'job-1' },
    });
    expect(result).toEqual({
      ok: true,
      data: {
        id: 'job-1',
        kind: 'export',
        refId: 'ref-9',
        status: 'queued',
        createdAt: 'T0',
        updatedAt: 'T0',
      },
    });
  });

  it('cancel-job moves a queued job to cancelled', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.enqueueJob('export', 'ref-9');
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.cancel-job',
      payload: { jobId: 'job-1' },
    });
    expect(result.ok).toBe(true);
    expect(d.localDatabase.getJob('job-1')).toMatchObject({
      status: 'cancelled',
      error: 'cancelled by user',
    });
  });

  it('cancel-job refuses to cancel an already-finished job', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.enqueueJob('export', 'ref-9');
    d.localDatabase.updateJobStatus('job-1', 'done');
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.cancel-job',
      payload: { jobId: 'job-1' },
    });
    expect(result.ok).toBe(false);
    expect(d.localDatabase.getJob('job-1')?.status).toBe('done');
  });

  it('provider-profile.save rejects an invalid profile and stores nothing', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'not-a-url',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-secret',
      },
    });
    expect(result.ok).toBe(false);
    expect(d.localDatabase.listProviderProfiles()).toEqual([]);
  });

  it('provider-profile.save creates a profile, stores the key in the secret store, and never returns it', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-secret',
      },
    });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.data)).not.toContain('sk-secret');
    const saved = d.localDatabase.listProviderProfiles();
    expect(saved).toHaveLength(1);
    expect(await d.secretStore.get(saved[0]!.secretHandleId)).toBe('sk-secret');
  });

  it('provider-profile.save with an unknown id is rejected rather than creating a forged profile', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        id: 'forged-id',
        provider: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-secret',
      },
    });
    expect(result.ok).toBe(false);
  });

  it('provider-profile.save with a real id rotates the key and keeps the same profile id', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-old',
      },
    });
    const id = (created.data as { id: string }).id;
    const updated = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        id,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o',
        apiKey: 'sk-new',
      },
    });
    expect(updated.ok).toBe(true);
    expect((updated.data as { id: string }).id).toBe(id);
    expect(d.localDatabase.listProviderProfiles()).toHaveLength(1);
    const profile = d.localDatabase.getProviderProfile(id)!;
    expect(await d.secretStore.get(profile.secretHandleId)).toBe('sk-new');
  });

  it('provider-profile.list never includes a secret value', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'x',
        apiKey: 'sk-secret',
      },
    });
    const list = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.list',
    });
    expect(list.ok).toBe(true);
    expect(JSON.stringify(list.data)).not.toContain('sk-secret');
  });

  it('lists only credential expiration for bound xAI OAuth, including after rebuilding handlers', async () => {
    const d = deps();
    const origin = 'joy-media-app://renderer';
    const baseUrl = 'https://api.x.ai/v1';
    const accessExpiresAt = Date.now() + 60_000;
    const providerSignIn = vi.fn(async () => ({
      provider: 'xai' as const,
      modelId: 'synthetic-grok',
      baseUrl,
      secret: encodeXaiTokenRecord({
        version: 1,
        clientId: 'fixture-client',
        accessToken: 'synthetic-access-sentinel',
        refreshToken: 'synthetic-refresh-sentinel',
        accessExpiresAt,
        scope: 'api:access',
      }),
    }));
    let handlers = createIpcHandlers({ ...d, providerSignIn });
    const key = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: { provider: 'xai', baseUrl, modelId: 'key-model', apiKey: 'synthetic-key-sentinel' },
    });
    const oauth = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'xai' },
    });
    expect(key.ok).toBe(true);
    expect(oauth.ok).toBe(true);
    const keyId = (key.data as { id: string }).id;
    const oauthId = (oauth.data as { id: string }).id;
    expect(oauthId).not.toBe(keyId);
    handlers = createIpcHandlers(d);
    const list = () =>
      dispatchIpcRequest(handlers, { origin, channel: 'desktop.provider-profile.list' });
    const reopened = await list();
    expect(reopened.ok).toBe(true);
    const profiles = reopened.data as Array<{ id: string; xaiAuthorizationExpiresAt?: number }>;
    expect(profiles.find(({ id }) => id === keyId)?.xaiAuthorizationExpiresAt).toBeUndefined();
    expect(profiles.find(({ id }) => id === oauthId)?.xaiAuthorizationExpiresAt).toBe(
      accessExpiresAt,
    );
    expect(JSON.stringify(reopened)).not.toContain('sentinel');
    expect(JSON.stringify(reopened)).not.toContain('fixture-client');
    expect(
      await dispatchIpcRequest(handlers, {
        origin,
        channel: 'desktop.provider-profile.delete',
        payload: { id: oauthId },
      }),
    ).toMatchObject({ ok: true });
    const afterRemoval = await list();
    expect(afterRemoval.data).toMatchObject([{ id: keyId, provider: 'xai' }]);
    expect(JSON.stringify(afterRemoval)).not.toContain('xaiAuthorizationExpiresAt');
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it('provider-profile.delete removes both the profile and its secret', async () => {
    const d = deps();
    const providerSignOut = vi.fn(async () => undefined);
    const handlers = createIpcHandlers({ ...d, providerSignOut });
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'x',
        apiKey: 'sk-secret',
      },
    });
    const profile = created.data as { id: string; secretHandleId: string };
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.delete',
      payload: { id: profile.id },
    });
    expect(result.ok).toBe(true);
    expect(d.localDatabase.getProviderProfile(profile.id)).toBeUndefined();
    expect(await d.secretStore.get(profile.secretHandleId)).toBeNull();
    expect(providerSignOut).not.toHaveBeenCalled();
  });

  it('ChatGPT sign-out revokes first, then deletes the saved profile and secret', async () => {
    const d = deps();
    const record = chatGptRecord();
    const profile = await storeChatGptProfile(d, record);
    const providerSignOut = vi.fn(async () => {
      expect(d.localDatabase.getProviderProfile(profile.id)).toBeDefined();
      expect(await d.secretStore.get(profile.secretHandleId)).toBe(encodeTokenRecord(record));
    });
    const handlers = createIpcHandlers({ ...d, providerSignOut });

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-out',
      payload: { id: profile.id },
    });

    expect(result).toEqual({ ok: true });
    expect(providerSignOut).toHaveBeenCalledWith(record);
    expect(d.localDatabase.getProviderProfile(profile.id)).toBeUndefined();
    expect(await d.secretStore.get(profile.secretHandleId)).toBeNull();
  });

  it('ChatGPT sign-out preserves the profile and secret when remote revocation fails', async () => {
    const d = deps();
    const record = chatGptRecord();
    const profile = await storeChatGptProfile(d, record);
    const providerSignOut = vi.fn(async () => {
      throw new Error('private provider response');
    });
    const handlers = createIpcHandlers({ ...d, providerSignOut });

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-out',
      payload: { id: profile.id },
    });

    expect(result).toMatchObject({ ok: false });
    expect(providerSignOut).toHaveBeenCalledWith(record);
    expect((result as { error?: string }).error).toContain('could not confirm sign-out');
    expect(JSON.stringify(result)).not.toContain('private provider response');
    expect(d.localDatabase.getProviderProfile(profile.id)).toBeDefined();
    expect(await d.secretStore.get(profile.secretHandleId)).toBe(encodeTokenRecord(record));
  });

  it('supports desktop.provider-profile.sign-out across non-ChatGPT OAuth and BYOK providers while persisting revocation tombstones and redacting errors (AI-01 R2 Defect 2)', async () => {
    const d = deps();
    const xaiSave = await dispatchIpcRequest(createIpcHandlers(d), {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'xai',
        baseUrl: 'https://api.x.ai/v1',
        modelId: 'grok-3',
        apiKey: 'xai-oauth-or-byok-secret-1234567890',
      },
    });
    const xaiProfile = xaiSave.data as { id: string; secretHandleId: string };
    const revokeProviderSession = vi.fn(async () => undefined);
    const handlers = createIpcHandlers({ ...d, revokeProviderSession });

    const signOutRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-out',
      payload: { id: xaiProfile.id },
    });
    expect(signOutRes).toEqual({ ok: true });
    expect(revokeProviderSession).toHaveBeenCalledTimes(1);
    expect(d.localDatabase.getProviderProfile(xaiProfile.id)).toBeUndefined();
    expect(await d.secretStore.get(xaiProfile.secretHandleId)).toBeNull();

    // Error returned from revokeProviderSession scrubs leaked secrets before IPC return
    const openRouterSave = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet',
        apiKey: 'sk-ant-rawsecretkey1234567890',
      },
    });
    expect(openRouterSave.ok).toBe(true);
    const openRouterProfile = openRouterSave.data as { id: string; secretHandleId: string };
    const failHandlers = createIpcHandlers({
      ...d,
      revokeProviderSession: async () => {
        throw new Error('upstream failed with token sk-ant-rawsecretkey1234567890');
      },
    });
    const failedSignOut = await dispatchIpcRequest(failHandlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-out',
      payload: { id: openRouterProfile.id },
    });
    expect(failedSignOut.ok).toBe(false);
    expect(failedSignOut.error).not.toContain('sk-ant-rawsecretkey1234567890');
  });

  it('reauthorizes a saved ChatGPT profile with its client and account identity, and replaces its secret', async () => {
    const d = deps();
    const record = chatGptRecord();
    const profile = await storeChatGptProfile(d, record);
    const replacement = chatGptRecord({ accessToken: 'access-2', refreshToken: 'refresh-2' });
    const providerSignIn = vi.fn(async () => ({
      provider: 'chatgpt' as const,
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4.1',
      secret: encodeTokenRecord(replacement),
    }));
    const handlers = createIpcHandlers({ ...d, providerSignIn });

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt', id: profile.id },
    });

    expect(result).toMatchObject({ ok: true, data: { id: profile.id, provider: 'chatgpt' } });
    expect(providerSignIn).toHaveBeenCalledWith(
      'chatgpt',
      {
        savedChatGptAccount: { clientId: record.clientId, accountId: record.accountId },
      },
      undefined,
    );
    expect(await d.secretStore.get(profile.secretHandleId)).not.toBe(encodeTokenRecord(record));
    expect(d.localDatabase.getProviderProfile(profile.id)?.modelId).toBe('gpt-4.1');
  });

  it('rejects a different ChatGPT account during reauthorization and revokes the new grant', async () => {
    const d = deps();
    const record = chatGptRecord();
    const profile = await storeChatGptProfile(d, record);
    const wrongAccount = chatGptRecord({
      accountId: 'different-account',
      refreshToken: 'refresh-new',
    });
    const providerSignIn = vi.fn(async () => ({
      provider: 'chatgpt' as const,
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-other',
      secret: encodeTokenRecord(wrongAccount),
    }));
    const providerSignOut = vi.fn(async () => undefined);
    const handlers = createIpcHandlers({ ...d, providerSignIn, providerSignOut });

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt', id: profile.id },
    });

    expect(result).toMatchObject({ ok: false });
    expect(providerSignOut).toHaveBeenCalledWith(wrongAccount);
    expect(d.localDatabase.getProviderProfile(profile.id)?.modelId).toBe('gpt-4o-mini');
    expect(await d.secretStore.get(profile.secretHandleId)).toBe(encodeTokenRecord(record));
  });

  it('rejects a different ChatGPT client during reauthorization and revokes the new grant', async () => {
    const d = deps();
    const record = chatGptRecord();
    const profile = await storeChatGptProfile(d, record);
    const unexpectedClient = chatGptRecord({
      clientId: 'unexpected-client-id',
      refreshToken: 'refresh-new',
    });
    const providerSignIn = vi.fn(async () => ({
      provider: 'chatgpt' as const,
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-other',
      secret: encodeTokenRecord(unexpectedClient),
    }));
    const providerSignOut = vi.fn(async () => undefined);
    const handlers = createIpcHandlers({ ...d, providerSignIn, providerSignOut });

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.sign-in',
      payload: { provider: 'chatgpt', id: profile.id },
    });

    expect(result).toMatchObject({ ok: false });
    expect(providerSignIn).toHaveBeenCalledWith(
      'chatgpt',
      {
        savedChatGptAccount: { clientId: record.clientId, accountId: record.accountId },
      },
      undefined,
    );
    expect(providerSignOut).toHaveBeenCalledWith(unexpectedClient);
    expect(d.localDatabase.getProviderProfile(profile.id)?.modelId).toBe('gpt-4o-mini');
    expect(await d.secretStore.get(profile.secretHandleId)).toBe(encodeTokenRecord(record));
  });

  it('desktop.provider.test probes a saved profile and never returns its key', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-secret',
      },
    });
    const id = (created.data as { id: string }).id;
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.test',
      payload: { id },
    });
    expect(result).toEqual({ ok: true, data: { ok: true, modelId: 'gpt-4o-mini' } });
    expect(d.providerFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:1234/v1/chat/completions',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.stringify(result)).not.toContain('sk-secret');
  });
  it('desktop.provider.models lists a draft through the broker and never returns its key', async () => {
    const d = deps();
    d.providerFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), { status: 200 }),
    );
    const handlers = createIpcHandlers(d);
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.models',
      payload: {
        draft: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-draft' },
      },
    });
    expect(result).toEqual({ ok: true, data: [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }] });
    expect(d.providerFetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sk-draft' }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain('sk-draft');
  });
  it('a refresh of a saved profile keeps its list on the profile', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-saved',
      },
    });
    const id = (created.data as { id: string }).id;
    d.providerFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4.1' }] }), {
        status: 200,
      }),
    );
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.models',
      payload: { id },
    });
    expect(result.ok).toBe(true);
    expect(d.localDatabase.getProviderProfile(id)?.cachedModels).toEqual([
      'gpt-4o-mini',
      'gpt-4.1',
    ]);
    expect(JSON.stringify(result)).not.toContain('sk-saved');
  });
  it('a refresh that fails keeps the saved list', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-saved',
      },
    });
    const id = (created.data as { id: string }).id;
    d.localDatabase.setProviderProfileCachedModels(id, ['gpt-4o-mini']);
    d.providerFetch.mockImplementation(async () => new Response('{}', { status: 500 }));
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.models',
      payload: { id },
    });
    expect(result.ok).toBe(false);
    expect(d.localDatabase.getProviderProfile(id)?.cachedModels).toEqual(['gpt-4o-mini']);
  });
  it('a list read for an endpoint changed meanwhile is not saved', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const created = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-saved',
      },
    });
    const id = (created.data as { id: string }).id;
    d.localDatabase.setProviderProfileCachedModels(id, ['gpt-4o-mini']);
    d.providerFetch.mockImplementationOnce(async () => {
      // The endpoint and the key change while the list is being read.
      await dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.provider-profile.save',
        payload: {
          id,
          provider: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:9999/v1',
          modelId: 'gpt-4o-mini',
          apiKey: 'sk-other',
        },
      });
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), { status: 200 });
    });
    await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.models',
      payload: { id },
    });
    const after = d.localDatabase.getProviderProfile(id);
    expect(after?.baseUrl).toBe('http://127.0.0.1:9999/v1');
    expect(after?.cachedModels).toBeUndefined();
  });
  it('handles desktop window control actions', async () => {
    const handleWindowControl = vi.fn(async (action: string) => {
      if (action === 'maximize') return true;
      if (action === 'fullscreen') return true;
      if (action === 'is-maximized') return false;
      return undefined;
    });
    const d = { ...deps(), handleWindowControl };
    const handlers = createIpcHandlers(d);

    const minRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.window-minimize',
    });
    expect(minRes).toEqual({ ok: true, data: undefined });
    expect(handleWindowControl).toHaveBeenCalledWith('minimize');

    const maxRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.window-maximize',
    });
    expect(maxRes).toEqual({ ok: true, data: true });
    expect(handleWindowControl).toHaveBeenCalledWith('maximize');

    const fullscreenRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.window-fullscreen',
    });
    expect(fullscreenRes).toEqual({ ok: true, data: true });
    expect(handleWindowControl).toHaveBeenCalledWith('fullscreen');

    const closeRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.window-close',
    });
    expect(closeRes).toEqual({ ok: true, data: undefined });
    expect(handleWindowControl).toHaveBeenCalledWith('close');

    const isMaxRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.window-is-maximized',
    });
    expect(isMaxRes).toEqual({ ok: true, data: false });
    expect(handleWindowControl).toHaveBeenCalledWith('is-maximized');
  });

  it('handles asset library settings, directory selection, and catalog reading', async () => {
    const showOpenDirectoryDialog = vi.fn(async () => ({
      canceled: false,
      path: '/test-assets/selected-dir',
    }));
    const d = { ...deps(), showOpenDirectoryDialog };
    const handlers = createIpcHandlers(d);

    const getSettingsRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-settings',
    });
    expect(getSettingsRes.ok).toBe(true);
    expect((getSettingsRes.data as { directory: string }).directory).toBeDefined();

    const setDirRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.set-directory',
      payload: { directory: '/test-assets/my-assets' },
    });
    expect(setDirRes.ok).toBe(true);
    expect((setDirRes.data as { directory: string }).directory).toBe('/test-assets/my-assets');

    const selectDirRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.select-directory',
    });
    expect(selectDirRes.ok).toBe(true);
    expect((selectDirRes.data as { directory: string }).directory).toBe(
      '/test-assets/selected-dir',
    );
    expect(showOpenDirectoryDialog).toHaveBeenCalled();

    const catalogRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-catalog',
    });
    expect(catalogRes.ok).toBe(true);
    expect((catalogRes.data as { assets: unknown[] }).assets).toBeDefined();
    expect((catalogRes.data as { libraryRoot: string }).libraryRoot).toBe(
      '/test-assets/selected-dir',
    );
  });

  it('adds, searches, and removes only configured additional library roots', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-media-library-roots-'));
    const primary = path.join(fixture, 'primary');
    const additional = path.join(fixture, 'additional');
    fs.mkdirSync(primary);
    fs.mkdirSync(additional);
    const primaryCatalog = {
      version: 1,
      assets: [{ id: 'primary-item', displayName: 'same.png' }],
    };
    const additionalCatalog = {
      version: 1,
      assets: [{ id: 'additional-item', displayName: 'same.png' }],
    };
    fs.writeFileSync(path.join(primary, 'catalog.json'), JSON.stringify(primaryCatalog));
    fs.writeFileSync(path.join(additional, 'catalog.json'), JSON.stringify(additionalCatalog));
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(primary);
    const showOpenDirectoryDialog = vi.fn(async () => ({ canceled: false, path: additional }));
    const handlers = createIpcHandlers({ ...d, showOpenDirectoryDialog });
    try {
      const added = await handlers['desktop.asset-library.add-directory'](undefined);
      expect(added).toMatchObject({
        ok: true,
        data: { directory: primary, additionalDirectories: [additional] },
      });
      expect(showOpenDirectoryDialog).toHaveBeenCalledTimes(1);

      const rejected = await handlers['desktop.asset-library.get-catalog']({
        directory: path.join(fixture, 'foreign'),
      });
      expect(rejected).toEqual({ ok: false, error: 'Library root is not configured.' });
      const primaryRead = await handlers['desktop.asset-library.get-catalog']({
        directory: primary,
      });
      const additionalRead = await handlers['desktop.asset-library.get-catalog']({
        directory: additional,
      });
      expect(primaryRead).toMatchObject({
        ok: true,
        data: { libraryRoot: primary, assets: primaryCatalog.assets },
      });
      expect(additionalRead).toMatchObject({
        ok: true,
        data: { libraryRoot: additional, assets: additionalCatalog.assets },
      });

      const removedPrimary = await handlers['desktop.asset-library.remove-directory']({
        directory: primary,
      });
      expect(removedPrimary).toEqual({ ok: false, error: 'Library root is not configured.' });
      const removed = await handlers['desktop.asset-library.remove-directory']({
        directory: additional,
      });
      expect(removed).toMatchObject({
        ok: true,
        data: { directory: primary, additionalDirectories: [] },
      });
      expect(fs.existsSync(path.join(additional, 'catalog.json'))).toBe(true);
      expect(
        (await handlers['desktop.asset-library.get-catalog']({ directory: additional })).ok,
      ).toBe(false);
    } finally {
      d.localDatabase.close();
    }
  });

  it('reselects a prior library for an unconfigured install without moving or deleting files', async () => {
    const previousLibrary = path.join(tmpdir(), 'joy-media-ipc-test', 'previous-library');
    const nextDefault = path.join(tmpdir(), 'joy-media-ipc-test', 'new-default');
    const catalogPath = path.join(previousLibrary, 'catalog.json');
    const catalog = {
      version: 1,
      counts: { total: 2, audio: 1, image: 1 },
      assets: [
        { id: 'fixture-audio', kind: 'audio', path: 'audio/ambience.wav' },
        { id: 'fixture-image', kind: 'image', path: 'images/cover.png' },
      ],
    };
    fs.mkdirSync(previousLibrary, { recursive: true });
    fs.writeFileSync(catalogPath, JSON.stringify(catalog));
    vi.spyOn(fs, 'existsSync').mockImplementation(
      (candidate) => String(candidate) === previousLibrary || String(candidate) === catalogPath,
    );
    const mutations = [
      vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined),
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined),
      vi.spyOn(fs, 'renameSync').mockImplementation(() => undefined),
      vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined),
      vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined),
    ];

    const d = deps();
    d.localDatabase.getDefaultAssetLibraryDirectory = () => nextDefault;
    const showOpenDirectoryDialog = vi.fn(async () => ({
      canceled: false,
      path: previousLibrary,
    }));
    const handlers = createIpcHandlers({ ...d, showOpenDirectoryDialog });

    const initial = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-settings',
    });
    expect(initial.ok).toBe(true);
    expect(initial.data).toMatchObject({
      directory: nextDefault,
      isDefault: true,
      hasCatalog: false,
      counts: { total: 0, audio: 0, image: 0 },
    });
    expect(d.localDatabase.getSetting('asset_library_directory')).toBeUndefined();

    const selected = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.select-directory',
    });
    expect(selected.ok).toBe(true);
    expect(selected.data).toMatchObject({
      directory: previousLibrary,
      isDefault: false,
      hasCatalog: true,
      counts: { total: 2, audio: 1, image: 1 },
    });
    expect(d.localDatabase.getSetting('asset_library_directory')).toBe(previousLibrary);
    expect(showOpenDirectoryDialog).toHaveBeenCalledTimes(1);

    const catalogResult = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-catalog',
    });
    expect(catalogResult).toEqual({ ok: true, data: { ...catalog, libraryRoot: previousLibrary } });
    expect(mutations.every((mutation) => mutation.mock.calls.length === 0)).toBe(true);
  });

  it('asset-library.reset-directory clears the override and returns the default settings', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);

    d.localDatabase.setAssetLibraryDirectory('/custom/path');

    const resetRes = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.reset-directory',
    });
    expect(resetRes.ok).toBe(true);
    const info = resetRes.data as { directory: string; isDefault: boolean };
    expect(info.directory).toBe(d.localDatabase.getDefaultAssetLibraryDirectory());
    expect(info.isDefault).toBe(true);
  });

  it('asset-library.open-directory opens the configured folder, and no other', async () => {
    const library = path.join(tmpdir(), 'joy-media-ipc-test', 'library');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'statSync').mockReturnValue({ isDirectory: () => true } as fs.Stats);
    const openDirectory = vi.fn(async () => '');
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(library);
    const handlers = createIpcHandlers({ ...d, openDirectory });

    const res = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.open-directory',
      // The renderer never names a path; this one is ignored on purpose.
      payload: { directory: '/somewhere/else' },
    });

    expect(res.ok).toBe(true);
    expect(openDirectory).toHaveBeenCalledTimes(1);
    expect(openDirectory).toHaveBeenCalledWith(library);
  });

  it('asset-library.open-directory refuses a configured file path with a clear error', async () => {
    const file = path.join(tmpdir(), 'joy-media-ipc-test', 'library.json');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'statSync').mockReturnValue({ isDirectory: () => false } as fs.Stats);
    const openDirectory = vi.fn(async () => '');
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(file);
    const handlers = createIpcHandlers({ ...d, openDirectory });

    const res = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.open-directory',
    });

    expect(res).toEqual({
      ok: false,
      error: 'The configured asset library path is not a directory',
    });
    expect(openDirectory).not.toHaveBeenCalled();
  });

  it('asset-library.get-settings reports the kind of drive the library sits on', async () => {
    const d = deps();
    const handlers = createIpcHandlers({ ...d, classifyDrive: () => 'removable' });

    const res = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-settings',
    });

    expect(res.ok).toBe(true);
    expect((res.data as { driveType: string }).driveType).toBe('removable');
  });

  it('asset-library.get-settings does not wait for a slow drive answer: the folder comes back at once as "unknown"', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      let resolveSlow: (type: 'removable') => void = () => undefined;
      const slow = new Promise<'removable'>((resolve) => {
        resolveSlow = resolve;
      });
      const handlers = createIpcHandlers({ ...d, classifyDrive: () => slow });

      const pending = dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.asset-library.get-settings',
      });
      await vi.advanceTimersByTimeAsync(DRIVE_TYPE_WAIT_MS + 1);
      const res = await pending;

      expect(res.ok).toBe(true);
      expect((res.data as { driveType: string }).driveType).toBe('unknown');
      expect((res.data as { directory: string }).directory).not.toBe('');
      resolveSlow('removable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asset-library.get-settings still reports a drive answer that arrives within the wait', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      const handlers = createIpcHandlers({
        ...d,
        classifyDrive: () => new Promise((resolve) => setTimeout(() => resolve('network'), 100)),
      });

      const pending = dispatchIpcRequest(handlers, {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.asset-library.get-settings',
      });
      await vi.advanceTimersByTimeAsync(150);
      const res = await pending;

      expect((res.data as { driveType: string }).driveType).toBe('network');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asset-library.get-settings says "unknown" when the drive cannot be told, so nobody is warned', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);

    const res = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.asset-library.get-settings',
    });

    expect(res.ok).toBe(true);
    expect((res.data as { driveType: string }).driveType).toBe('unknown');
  });
});

describe('asset library catalog', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('requires an exact original-read payload and a current catalog witness', async () => {
    const d = deps();
    const witness = 'fixture-root-witness';
    const binding = {
      directory: 'fixture-root',
      dev: 1n,
      ino: 2n,
      birthtimeNs: 3n,
      isValid: () => true,
    };
    const resolve = vi.fn((token: string) => (token === witness ? binding : undefined));
    const witnesses = { resolve } as unknown as AssetLibraryCatalogWitnesses;
    const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
    const assetId = `joylib-${'a'.repeat(64)}`;
    try {
      expect(
        await handlers['desktop.asset-library.read-original']({
          witness: 'forged-witness',
          assetId,
        }),
      ).toEqual({ ok: false, error: 'Library root is unavailable.' });
      expect(
        await handlers['desktop.asset-library.read-original']({
          witness,
          assetId,
          path: 'C:/private',
        }),
      ).toEqual({ ok: false, error: 'Invalid library original request.' });
      expect(
        await handlers['desktop.asset-library.read-original']({ witness, assetId: 'invalid' }),
      ).toEqual({ ok: false, error: 'Library original is unavailable or changed.' });
      expect(resolve).toHaveBeenCalledWith(witness);
    } finally {
      d.localDatabase.close();
    }
  });

  it('keeps early stock imports resolvable through later appends, but rejects deleted files and changed roots', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-stock-witness-'));
    const root = path.join(fixture, 'library');
    const d = deps();
    const cache = createAssetLibraryCatalogWitnesses(() =>
      d.localDatabase.getAssetLibraryDirectories(),
    );
    const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: cache });
    const rows = ['video', 'video', 'image'].map((kind, i) => {
      const bytes = Buffer.from('synthetic media ' + i);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        bytes,
        entry: {
          id: 'joylib-' + sha256,
          sha256,
          bytes: bytes.length,
          kind,
          descriptor: { mimeType: kind === 'image' ? 'image/jpeg' : 'video/mp4' },
        },
      };
    });
    try {
      fs.mkdirSync(path.join(root, 'video'), { recursive: true });
      fs.mkdirSync(path.join(root, 'images'));
      d.localDatabase.setAssetLibraryDirectory(root);
      const deferred: { token: string; id: string }[] = [];
      for (const [index, { bytes, entry }] of rows.entries()) {
        // Only the remote operation is synthetic. Exercise the real download handler,
        // catalog reads, root authority and folder source resolver in proposal order.
        syntheticStockDownload.mockImplementationOnce(async () => {
          fs.writeFileSync(
            path.join(root, entry.kind === 'image' ? 'images' : 'video', entry.id),
            bytes,
          );
          fs.writeFileSync(
            path.join(root, 'catalog.json'),
            JSON.stringify({
              version: 1,
              assets: rows.slice(0, index + 1).map((row) => row.entry),
            }),
          );
          return { assetId: entry.id };
        });
        expect(
          await handlers['desktop.stock.download']({
            stockId: 'pixabay:' + entry.kind + ':' + index,
          }),
        ).toMatchObject({ ok: true, data: { assetId: entry.id } });
        const catalog = await handlers['desktop.asset-library.get-catalog'](undefined);
        expect(catalog).toMatchObject({ ok: true, data: { libraryWitness: expect.any(String) } });
        deferred.push({
          token: (catalog.data as { libraryWitness: string }).libraryWitness,
          id: entry.id,
        });
      }
      for (const { token, id } of deferred) {
        const binding = cache.resolve(token);
        expect(binding).toBeDefined();
        const source = await resolveLibraryFolderSource(binding!, id);
        expect(await source.valid()).toBe(true);
      }
      const first = deferred[0]!;
      const binding = cache.resolve(first.token)!;
      const original = path.join(root, 'video', first.id);
      fs.unlinkSync(original);
      await expect(resolveLibraryFolderSource(binding, first.id)).rejects.toThrow();
      fs.writeFileSync(original, rows[0]!.bytes);
      fs.renameSync(root, path.join(fixture, 'old'));
      fs.cpSync(path.join(fixture, 'old'), root, { recursive: true });
      await expect(resolveLibraryFolderSource(binding, first.id)).rejects.toThrow(
        ASSET_LIBRARY_ROOT_CHANGED,
      );
      await handlers['desktop.asset-library.set-directory']({
        directory: path.join(fixture, 'old'),
      });
      await handlers['desktop.asset-library.set-directory']({ directory: root });
      expect(cache.resolve(first.token)).toBeUndefined();
    } finally {
      syntheticStockDownload.mockReset();
      d.localDatabase.close();
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('invalidates catalog witnesses on every accepted directory change, including A-B-A', async () => {
    const d = deps();
    const witnesses = {
      beginRead: async () => {
        throw new Error('not used');
      },
      finishRead: async () => 'not-used',
      resolve: () => undefined,
      invalidate: vi.fn(),
    };
    const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
    try {
      await handlers['desktop.asset-library.set-directory']({ directory: 'fixture-a' });
      await handlers['desktop.asset-library.set-directory']({ directory: 'fixture-b' });
      await handlers['desktop.asset-library.set-directory']({ directory: 'fixture-a' });
      expect(witnesses.invalidate).toHaveBeenCalledTimes(3);
    } finally {
      d.localDatabase.close();
    }
  });

  it('issues the main-process witness around the catalog read and ignores a forged catalog witness', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-library-catalog-'));
    const library = path.join(fixture, 'library');
    fs.mkdirSync(library);
    fs.writeFileSync(
      path.join(library, 'catalog.json'),
      JSON.stringify({
        version: 1,
        assets: [],
        libraryWitness: 'forged',
        libraryIdentityError: 'forged',
      }),
    );
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(library);
    const read = {
      binding: { directory: library, dev: 1n, ino: 2n, birthtimeNs: 3n },
      generation: 0,
    };
    const witnesses = {
      beginRead: vi.fn(async () => read),
      finishRead: vi.fn(async () => 'main-process-witness'),
      resolve: () => undefined,
      invalidate: vi.fn(),
    };
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    try {
      const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
      const result = await handlers['desktop.asset-library.get-catalog'](undefined);
      expect(result).toEqual({
        ok: true,
        data: {
          version: 1,
          assets: [],
          libraryRoot: library,
          libraryWitness: 'main-process-witness',
        },
      });
      expect(witnesses.beginRead).toHaveBeenCalledWith(library);
      expect(witnesses.finishRead).toHaveBeenCalledWith(read);
      expect(witnesses.beginRead.mock.invocationCallOrder[0]).toBeLessThan(
        witnesses.finishRead.mock.invocationCallOrder[0]!,
      );
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      d.localDatabase.close();
    }
  });

  it('returns an explicit unsupported identity without trusting a catalog-supplied witness', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-library-catalog-'));
    const library = path.join(fixture, 'library');
    fs.mkdirSync(library);
    fs.writeFileSync(
      path.join(library, 'catalog.json'),
      JSON.stringify({ assets: [], libraryWitness: 'forged' }),
    );
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(library);
    const witnesses = {
      beginRead: async () => {
        throw new Error(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
      },
      finishRead: vi.fn(async () => 'not-issued'),
      resolve: () => undefined,
      invalidate: () => undefined,
    };
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    try {
      const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
      const result = await handlers['desktop.asset-library.get-catalog'](undefined);
      expect(result).toEqual({
        ok: true,
        data: {
          assets: [],
          libraryRoot: library,
          libraryIdentityError: ASSET_LIBRARY_IDENTITY_UNSUPPORTED,
        },
      });
      expect(witnesses.finishRead).not.toHaveBeenCalled();
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      d.localDatabase.close();
    }
  });

  it('does not return catalog data when the root changes during its read', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-library-catalog-'));
    const library = path.join(fixture, 'library');
    fs.mkdirSync(library);
    fs.writeFileSync(path.join(library, 'catalog.json'), JSON.stringify({ assets: [] }));
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(library);
    const witnesses = {
      beginRead: async () => ({
        binding: { directory: library, dev: 1n, ino: 2n, birthtimeNs: 3n },
        generation: 0,
      }),
      finishRead: async () => {
        throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
      },
      resolve: () => undefined,
      invalidate: () => undefined,
    };
    try {
      const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
      const result = await handlers['desktop.asset-library.get-catalog'](undefined);
      expect(result).toEqual({ ok: false, error: ASSET_LIBRARY_ROOT_CHANGED });
    } finally {
      vi.restoreAllMocks();
      d.localDatabase.close();
    }
  });

  it('keeps missing catalogs empty and refuses catalogs over the pre-parse byte limit', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-library-catalog-'));
    const missingLibrary = path.join(fixture, 'missing');
    fs.mkdirSync(missingLibrary);
    const d = deps();
    d.localDatabase.setAssetLibraryDirectory(missingLibrary);
    const witnesses = createAssetLibraryCatalogWitnesses(() =>
      d.localDatabase.getAssetLibraryDirectories(),
    );
    const handlers = createIpcHandlers({ ...d, assetLibraryWitnesses: witnesses });
    try {
      const missing = await handlers['desktop.asset-library.get-catalog'](undefined);
      expect(missing).toMatchObject({
        ok: true,
        data: {
          version: 1,
          counts: { total: 0, audio: 0, image: 0, video: 0 },
          assets: [],
          libraryRoot: missingLibrary,
        },
      });

      const oversizedLibrary = path.join(fixture, 'oversized');
      fs.mkdirSync(oversizedLibrary);
      const oversizedCatalog = path.join(oversizedLibrary, 'catalog.json');
      fs.writeFileSync(oversizedCatalog, '');
      fs.truncateSync(oversizedCatalog, 8 * 1024 * 1024 + 1);
      d.localDatabase.addAssetLibraryDirectory(oversizedLibrary);
      const finishRead = vi.spyOn(witnesses, 'finishRead');
      const oversized = await handlers['desktop.asset-library.get-catalog']({
        directory: oversizedLibrary,
      });

      expect(oversized).toEqual({ ok: false, error: 'Invalid asset library catalog.' });
      expect(finishRead).not.toHaveBeenCalled();
    } finally {
      d.localDatabase.close();
    }
  });

  it('excludes internal and temporary rows from Media and Settings without modifying the catalog', async () => {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), 'joy-library-catalog-'));
    const library = path.join(fixture, 'library');
    fs.mkdirSync(library);
    const d = deps();
    const userRow = {
      id: `joylib-${'a'.repeat(64)}`,
      kind: 'image',
      displayName: 'cover.png',
      sha256: 'a'.repeat(64),
      bytes: 12,
    };
    const internalRow = {
      id: `joylib-${'b'.repeat(64)}`,
      kind: 'video',
      displayName: 'hidden-export.mp4',
      sha256: 'b'.repeat(64),
      bytes: 34,
      internal: true,
      internalAssetIds: ['stage-attempt-3'],
    };
    const additionalUserRows = ['render.stage.mp4', 'stage.tmp.notes.png', 'mix.uploaded.wav'].map(
      (displayName, index) => ({
        ...userRow,
        id: `joylib-${String(index + 1).repeat(64)}`,
        displayName,
      }),
    );
    const temporaryRows = [
      'render.mp4.stage',
      'thumbnail.TMP',
      'recording.wav.UpLoAd',
      '.stage',
    ].map((displayName, index) => ({
      ...userRow,
      id: `joylib-${String(index + 4).repeat(64)}`,
      kind: 'video',
      displayName,
    }));
    const catalog = {
      version: 1,
      counts: { total: 9, audio: 0, image: 4, video: 5 },
      assets: [userRow, internalRow, ...additionalUserRows, ...temporaryRows],
      libraryRoot: 'forged-in-catalog',
    };
    fs.writeFileSync(path.join(library, 'catalog.json'), JSON.stringify(catalog));
    d.localDatabase.setAssetLibraryDirectory(library);

    try {
      const result = await createIpcHandlers(d)['desktop.asset-library.get-catalog'](undefined);
      expect(result).toEqual({
        ok: true,
        data: {
          version: 1,
          counts: { total: 4, audio: 0, image: 4, video: 0 },
          assets: [userRow, ...additionalUserRows],
          libraryRoot: library,
        },
      });
      expect(d.localDatabase.getAssetLibraryInfo().counts).toEqual({
        total: 4,
        audio: 0,
        image: 4,
        video: 0,
        other: 0,
      });
      expect(JSON.parse(fs.readFileSync(path.join(library, 'catalog.json'), 'utf8'))).toEqual(
        catalog,
      );
    } finally {
      vi.restoreAllMocks();
      d.localDatabase.close();
    }
  });
});

describe('legacy provider profiles (v1.1.0)', () => {
  const renderer = 'joy-media-app://renderer';

  it('list shows a legacy profile as disabled-legacy and a current one as active', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.saveProviderProfile({
      id: 'p-kilo',
      provider: 'kilo',
      baseUrl: 'https://kilo.example.com/v1',
      modelId: 'm',
      secretHandleId: 'h-kilo',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    d.localDatabase.saveProviderProfile({
      id: 'p-custom',
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'm',
      secretHandleId: 'h-custom',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    d.localDatabase.markLegacyProfiles();
    const result = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.list',
    });
    const states = Object.fromEntries(
      (result.data as { id: string; state: string }[]).map((p) => [p.id, p.state]),
    );
    expect(states).toEqual({ 'p-kilo': 'disabled-legacy', 'p-custom': 'active' });
  });

  it('"Later" is accepted for a legacy profile and recorded in the list', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.saveProviderProfile({
      id: 'p-kilo',
      provider: 'kilo',
      baseUrl: 'https://kilo.example.com/v1',
      modelId: 'm',
      secretHandleId: 'h-kilo',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    d.localDatabase.markLegacyProfiles();
    const later = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.later',
      payload: { id: 'p-kilo' },
    });
    expect(later.ok).toBe(true);
    const list = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.list',
    });
    expect((list.data as { decision?: string }[])[0]?.decision).toBe('later');
  });

  it('"Later" is refused for a profile that is not a legacy provider', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.saveProviderProfile({
      id: 'p-custom',
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'm',
      secretHandleId: 'h-custom',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    const result = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.later',
      payload: { id: 'p-custom' },
    });
    expect(result.ok).toBe(false);
  });

  it('desktop.provider.test and desktop.provider.models refuse a disabled legacy profile', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.saveProviderProfile({
      id: 'p-kilo',
      provider: 'kilo',
      baseUrl: 'https://kilo.example.com/v1',
      modelId: 'm',
      secretHandleId: 'h-kilo',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    d.localDatabase.markLegacyProfiles();
    const test = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.test',
      payload: { id: 'p-kilo' },
    });
    const models = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.models',
      payload: { id: 'p-kilo' },
    });
    expect(test).toEqual({
      ok: true,
      data: {
        ok: false,
        modelId: 'm',
        errorCode: 'PROVIDER_INCOMPATIBLE',
        message: expect.any(String),
      },
    });
    expect(models.ok).toBe(false);
    expect(d.providerFetch).not.toHaveBeenCalled();
  });
  it('save refuses to create a new profile under a legacy provider', async () => {
    const handlers = createIpcHandlers(deps());
    const result = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'kilo',
        baseUrl: 'https://kilo.example.com/v1',
        modelId: 'm',
        apiKey: 'k',
      },
    });
    expect(result.ok).toBe(false);
  });

  it('keeps the endpoint binding out of the profile list, and refuses a public custom endpoint on save', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-1',
      },
    });
    const id = (saved.data as { id: string }).id;
    expect(d.localDatabase.getProviderProfile(id)?.bindingDigest).toMatch(/^[0-9a-f]{64}$/);
    const listed = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.list',
    });
    expect(JSON.stringify(listed)).not.toContain('bindingDigest');
    const refused = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        modelId: 'm',
        apiKey: 'sk-2',
      },
    });
    expect(refused).toEqual({
      ok: false,
      error: 'Confirm the public connection before sending it a key.',
    });
  });

  it('synthesizes through the active bound profile and returns only validated WAV bytes', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const audio = new Uint8Array(46);
    const view = new DataView(audio.buffer);
    const put = (offset: number, text: string): void => {
      for (let index = 0; index < text.length; index += 1)
        audio[offset + index] = text.charCodeAt(index);
    };
    put(0, 'RIFF');
    view.setUint32(4, audio.byteLength - 8, true);
    put(8, 'WAVE');
    put(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 24_000, true);
    view.setUint32(28, 48_000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    put(36, 'data');
    view.setUint32(40, 2, true);
    view.setInt16(44, 1024, true);
    d.providerFetch.mockResolvedValue(
      new Response(audio, { headers: { 'content-type': 'audio/wav' } }),
    );
    const saved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'tts-model',
        apiKey: '',
      },
    });
    expect(saved.ok).toBe(true);
    const profileId = (saved.data as { readonly id: string }).id;
    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.speech.synthesize',
      payload: {
        requestId: 'speech-test-1',
        profileId,
        text: 'Hello from Studio.',
        voice: 'alloy',
      },
    });

    expect(result.ok).toBe(true);
    expect([...(result.data as { readonly audio: Uint8Array }).audio]).toEqual([...audio]);
    expect(d.providerFetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(d.providerFetch.mock.calls[0]?.[1].body))).toEqual({
      model: 'tts-model',
      input: 'Hello from Studio.',
      voice: 'alloy',
      response_format: 'wav',
    });
    const started = new Promise<AbortSignal>((resolve) => {
      d.providerFetch.mockImplementationOnce(async (_url, init) => {
        const signal = init.signal!;
        resolve(signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Fixture cancelled')), {
            once: true,
          });
        });
      });
    });
    const requestId = 'speech-test-cancel';
    const cancelled = handlers['desktop.provider.speech.synthesize']({
      requestId,
      profileId,
      text: 'Disposable speech fixture.',
      voice: 'alloy',
    });
    const signal = await started;
    expect(handlers['desktop.provider.speech.cancel']({ requestId: 'unrelated' })).toEqual({
      ok: true,
      data: { cancelled: false },
    });
    expect(signal.aborted).toBe(false);
    expect(handlers['desktop.provider.speech.cancel']({ requestId })).toEqual({
      ok: true,
      data: { cancelled: true },
    });
    expect(signal.aborted).toBe(true);
    expect(await cancelled).toMatchObject({ ok: false });
  });

  it('keeps the stored key when only the model changes, and refuses an endpoint change without a key', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-kept',
      },
    });
    const id = (saved.data as { id: string }).id;
    const secretHandle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';

    const modelOnly = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        id,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'openai/gpt-4o',
      },
    });
    expect(modelOnly.ok).toBe(true);
    expect(await d.secretStore.get(secretHandle)).toBe('sk-kept');

    const moved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        id,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'openai/gpt-4o',
      },
    });
    expect(moved).toEqual({ ok: false, error: 'Enter the key again to change the endpoint' });
    expect(await d.secretStore.get(secretHandle)).toBe('sk-kept');
  });

  it('saves a new key to a new handle, and removes the old key only after the profile points at it', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-old-key',
      },
    });
    const id = (saved.data as { id: string }).id;
    const oldHandle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';

    const resaved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        id,
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-new-key',
      },
    });

    expect(resaved.ok).toBe(true);
    const newHandle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';
    expect(newHandle).not.toBe(oldHandle);
    expect(await d.secretStore.get(newHandle)).toBe('sk-new-key');
    expect(await d.secretStore.get(oldHandle)).toBeNull();
  });

  it('saves a keyless local profile with the placeholder, and refuses a keyless remote one', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const local = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        modelId: 'llama3',
      },
    });

    expect(local.ok).toBe(true);
    const handle =
      d.localDatabase.getProviderProfile((local.data as { id: string }).id)?.secretHandleId ?? '';
    expect(await d.secretStore.get(handle)).toBe('not-provided');

    const remote = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', modelId: 'm' },
    });
    expect(remote).toEqual({ ok: false, error: 'An API key is required for this endpoint' });
  });

  it('keeps a profile unbound when its key is kept, and binds it once the key is entered again', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    // A v1.0.x profile, saved with no binding.
    d.localDatabase.saveProviderProfile({
      id: 'p-legacy',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'm',
      secretHandleId: 'h-legacy',
      createdAt: 'T0',
      updatedAt: 'T0',
    });
    await d.secretStore.set('h-legacy', 'sk-legacy');
    const payload = {
      id: 'p-legacy',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'm',
    };

    const kept = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload,
    });
    expect(kept).toMatchObject({ ok: true, data: { id: 'p-legacy', bound: false } });
    expect(d.localDatabase.getProviderProfile('p-legacy')?.bindingDigest).toBeUndefined();

    const entered = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: { ...payload, apiKey: 'sk-entered' },
    });
    expect(entered).toMatchObject({ ok: true, data: { id: 'p-legacy', bound: true } });
    expect(d.localDatabase.getProviderProfile('p-legacy')?.bindingDigest).toBeDefined();
  });

  it('lists a profile as unbound once its stored key was written again by another build', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-first',
      },
    });
    const id = (saved.data as { id: string }).id;
    const handle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';
    const list = () =>
      dispatchIpcRequest(handlers, { origin: renderer, channel: 'desktop.provider-profile.list' });
    expect((await list()).data).toEqual([expect.objectContaining({ id, bound: true })]);

    // An older build rewrites the key under the same handle, so the stored record changes.
    d.localDatabase.setSecretCiphertext(handle, 'written-by-an-older-build');
    const listed = await list();

    expect(listed.data).toEqual([expect.objectContaining({ id, bound: false })]);
    expect(JSON.stringify(listed)).not.toContain('bindingDigest');
    expect(JSON.stringify(listed)).not.toContain('bindingSecretDigest');
  });

  it('removes the key a failed save wrote, and keeps the key the profile had', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-old-key',
      },
    });
    const id = (saved.data as { id: string }).id;
    const oldHandle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';
    const deleteSpy = vi.spyOn(d.secretStore, 'delete');
    vi.spyOn(d.localDatabase, 'saveProviderProfile').mockImplementationOnce(() => {
      throw new Error('write failed');
    });

    await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        id,
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'm',
        apiKey: 'sk-new-key',
      },
    }).catch(() => undefined);

    const removed = deleteSpy.mock.calls.map((call) => call[0]);
    expect(removed).toHaveLength(1);
    expect(removed[0]).not.toBe(oldHandle);
    expect(d.localDatabase.getProviderProfile(id)?.secretHandleId).toBe(oldHandle);
    expect(await d.secretStore.get(oldHandle)).toBe('sk-old-key');
  });

  it('cancels a provider call the renderer names, and the provider request it began is ended', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-cancel',
      },
    });
    const id = (saved.data as { id: string }).id;
    let providerSignal: AbortSignal | undefined;
    d.providerFetch.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          providerSignal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );

    const owner = { agentPage: {} };
    const call = dispatchIpcRequest(
      handlers,
      {
        origin: renderer,
        channel: 'desktop.agent.request',
        payload: {
          profileId: id,
          baseUrl: 'https://openrouter.ai/api/v1',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          requestId: 'call-1',
        },
      },
      owner,
    );
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    const cancelled = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.agent.cancel',
      payload: { requestId: 'call-1' },
    });

    expect(cancelled).toEqual({ ok: true, data: undefined });
    expect(providerSignal?.aborted).toBe(true);
    await expect(call).resolves.toMatchObject({
      ok: true,
      data: { ok: false, code: 'CANCELLED' },
    });
  });

  it('acknowledges local dispatch before late headers settle under concurrent buffered requests', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const owner = { agentPage: {} };
    const baseUrl = 'http://127.0.0.1:1234/v1';
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: { provider: 'openai-compatible', baseUrl, modelId: 'local' },
    });
    expect(saved.ok).toBe(true);
    const httpAborts = new Map<string, number>();
    const releaseResponse = new Map<string, (response: Response) => void>();
    d.providerFetch.mockImplementation(async (_url, init) => {
      const { messages } = JSON.parse(String(init.body)) as { messages: { content: string }[] };
      const id = messages[0]!.content;
      init.signal?.addEventListener('abort', () => httpAborts.set(id, performance.now()), {
        once: true,
      });
      return new Promise((resolve) => releaseResponse.set(id, resolve));
    });
    const cancelRequest = (requestId: string, context = owner) =>
      dispatchIpcRequest(
        handlers,
        {
          origin: renderer,
          channel: 'desktop.agent.cancel-v1',
          payload: { version: 1, requestId },
        },
        context,
      );
    const calls = Array.from({ length: 16 }, (_, index) => {
      const requestId = `buffered-${index}`;
      return dispatchIpcRequest(
        handlers,
        {
          origin: renderer,
          channel: 'desktop.agent.request',
          payload: {
            profileId: (saved.data as { id: string }).id,
            baseUrl,
            requestId,
            body: { messages: [{ role: 'user', content: requestId }] },
          },
        },
        owner,
      );
    });
    const target = 'buffered-3';
    const settled = vi.fn();
    void calls[3]!.then(settled);
    const release = (id: string) =>
      releaseResponse.get(id)?.(
        new Response(JSON.stringify({ choices: [{ message: { content: 'late success' } }] })),
      );
    try {
      await vi.waitFor(() => expect(releaseResponse.size).toBe(16));
      await expect(cancelRequest(target, { agentPage: {} })).resolves.toMatchObject({
        data: { version: 1, match: 'unknown', abortDispatched: false },
      });
      const requestedAt = performance.now();
      const acknowledgement = await cancelRequest(target);
      const acknowledgedAt = performance.now();
      expect(acknowledgement).toMatchObject({
        data: { version: 1, match: 'active', abortDispatched: true },
      });
      const abortAt = httpAborts.get(target);
      expect(abortAt).toBeGreaterThanOrEqual(requestedAt);
      expect(abortAt! - requestedAt).toBeLessThan(500);
      expect(acknowledgedAt - requestedAt).toBeLessThan(500);
      console.info('buffered cancellation timing ms', {
        localAck: acknowledgedAt - requestedAt,
        httpAbort: abortAt! - requestedAt,
        concurrent: calls.length,
      });
      expect(httpAborts.size).toBe(1);
      expect(settled).not.toHaveBeenCalled();
      await expect(cancelRequest(target)).resolves.toMatchObject({
        data: { version: 1, match: 'active', abortDispatched: false },
      });
      release(target);
      await expect(calls[3]).resolves.toMatchObject({ data: { ok: false, code: 'CANCELLED' } });
      await expect(cancelRequest(target)).resolves.toMatchObject({
        data: { version: 1, match: 'settled', abortDispatched: false },
      });
      await expect(cancelRequest('missing')).resolves.toMatchObject({
        data: { version: 1, match: 'unknown', abortDispatched: false },
      });
    } finally {
      for (const id of releaseResponse.keys()) release(id);
      const outcomes = await Promise.all(calls);
      expect(outcomes.filter((result) => (result.data as { ok?: boolean }).ok)).toHaveLength(15);
      d.localDatabase.close();
    }
  });

  it('lets only the originating page and full attempt cancel a versioned agent stream', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const baseUrl = 'http://127.0.0.1:1234/v1';
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: { provider: 'openai-compatible', baseUrl, modelId: 'local' },
    });
    expect(saved.ok).toBe(true);
    let providerSignal: AbortSignal | undefined;
    let httpAbortAt = -1;
    d.providerFetch.mockImplementationOnce(async (_url, init) => {
      providerSignal = init.signal ?? undefined;
      providerSignal?.addEventListener(
        'abort',
        () => {
          httpAbortAt = performance.now();
        },
        { once: true },
      );
      return new Response(new ReadableStream(), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const identity = {
      pageId: 'page',
      windowGeneration: 'gen-1',
      projectId: 'project',
      sessionId: 'session',
      runId: 'run',
      attemptId: 'attempt',
      requestId: 'joy-stream-test',
    };
    const publish = vi.fn();
    const owner = { agentStream: { page: {}, publish } };
    const foreign = { agentStream: { page: {}, publish: vi.fn() } };
    const start = {
      origin: renderer,
      channel: 'desktop.agent.stream-v1.start' as const,
      payload: {
        command: { ...identity, version: 1, type: 'start', seq: 0 },
        request: {
          requestId: identity.requestId,
          baseUrl,
          profileId: (saved.data as { id: string }).id,
          body: { messages: [{ role: 'user', content: 'hi' }] },
        },
      },
    };
    await expect(dispatchIpcRequest(handlers, start)).resolves.toMatchObject({ ok: false });
    const call = dispatchIpcRequest(handlers, start, owner);
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith({
        ...identity,
        version: 1,
        type: 'accepted',
        seq: 0,
        capability: 'streaming',
      }),
    );
    const cancel = {
      origin: renderer,
      channel: 'desktop.agent.stream-v1.cancel' as const,
      payload: { ...identity, version: 1, type: 'cancel', seq: 1 },
    };
    await expect(dispatchIpcRequest(handlers, cancel, foreign)).resolves.toMatchObject({
      data: { version: 1, match: 'unknown', abortDispatched: false },
    });
    await expect(
      dispatchIpcRequest(
        handlers,
        { ...cancel, payload: { ...cancel.payload, attemptId: 'old' } },
        owner,
      ),
    ).resolves.toMatchObject({ data: { match: 'unknown' } });
    await dispatchIpcRequest(handlers, {
      ...cancel,
      channel: 'desktop.agent.cancel',
      payload: { requestId: identity.requestId },
    });
    expect(providerSignal?.aborted).toBe(false);
    const requestedAt = performance.now();
    await expect(dispatchIpcRequest(handlers, cancel, owner)).resolves.toMatchObject({
      data: { version: 1, match: 'active', abortDispatched: true },
    });
    const acknowledgedAt = performance.now();
    expect(httpAbortAt).toBeGreaterThanOrEqual(requestedAt);
    expect(httpAbortAt - requestedAt).toBeLessThan(500);
    expect(acknowledgedAt - requestedAt).toBeLessThan(500);
    console.info('stream cancellation timing ms', {
      localAck: acknowledgedAt - requestedAt,
      httpAbort: httpAbortAt - requestedAt,
    });
    expect(providerSignal?.aborted).toBe(true);
    await expect(call).resolves.toMatchObject({ ok: true, data: { ok: false, code: 'CANCELLED' } });
    await expect(dispatchIpcRequest(handlers, cancel, owner)).resolves.toMatchObject({
      data: { version: 1, match: 'settled', abortDispatched: false },
    });
    expect(publish).toHaveBeenLastCalledWith({
      ...identity,
      version: 1,
      type: 'terminal',
      seq: 1,
      status: 'cancelled',
    });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(foreign.agentStream.publish).not.toHaveBeenCalled();
    expect(d.providerFetch).toHaveBeenCalledTimes(1);
    d.localDatabase.close();
  });

  it('publishes measured stream usage events and accuracy: unknown without fabricated zeros on desktop.agent.stream-v1.start', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const baseUrl = 'http://127.0.0.1:1234/v1';
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: { provider: 'openai-compatible', baseUrl, modelId: 'local' },
    });
    const profileId = (saved.data as { id: string }).id;
    const sseReply = (chunks: readonly unknown[]) =>
      new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );

    d.providerFetch
      .mockImplementationOnce(async () =>
        sseReply([
          { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 } },
        ]),
      )
      .mockImplementationOnce(async () =>
        sseReply([
          { choices: [{ index: 0, delta: { content: 'bye' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      );

    const baseIdentity = {
      pageId: 'page',
      windowGeneration: 'gen-1',
      projectId: 'project',
      sessionId: 'session',
      runId: 'run',
    };

    const measuredEvents: unknown[] = [];
    const id1 = { ...baseIdentity, attemptId: 'att-1', requestId: 'joy-stream-usage-1' };
    const res1 = await dispatchIpcRequest(
      handlers,
      {
        origin: renderer,
        channel: 'desktop.agent.stream-v1.start',
        payload: {
          command: { ...id1, version: 1, type: 'start', seq: 0 },
          request: {
            requestId: id1.requestId,
            baseUrl,
            profileId,
            body: { messages: [{ role: 'user', content: 'hi' }] },
          },
        },
      },
      { agentStream: { page: {}, publish: (event) => measuredEvents.push(event) } },
    );
    expect(res1.ok).toBe(true);
    expect(measuredEvents).toEqual([
      { ...id1, version: 1, seq: 0, type: 'accepted', capability: 'streaming' },
      { ...id1, version: 1, seq: 1, type: 'part', partId: 'text', kind: 'text', text: 'hi' },
      {
        ...id1,
        version: 1,
        seq: 2,
        type: 'usage',
        accuracy: 'measured',
        inputTokens: 13,
        outputTokens: 7,
        totalTokens: 20,
      },
      { ...id1, version: 1, seq: 3, type: 'terminal', status: 'completed' },
    ]);

    const unknownEvents: unknown[] = [];
    const id2 = { ...baseIdentity, attemptId: 'att-2', requestId: 'joy-stream-usage-2' };
    const res2 = await dispatchIpcRequest(
      handlers,
      {
        origin: renderer,
        channel: 'desktop.agent.stream-v1.start',
        payload: {
          command: { ...id2, version: 1, type: 'start', seq: 0 },
          request: {
            requestId: id2.requestId,
            baseUrl,
            profileId,
            body: { messages: [{ role: 'user', content: 'bye' }] },
          },
        },
      },
      { agentStream: { page: {}, publish: (event) => unknownEvents.push(event) } },
    );
    expect(res2.ok).toBe(true);
    expect(unknownEvents).toEqual([
      { ...id2, version: 1, seq: 0, type: 'accepted', capability: 'streaming' },
      { ...id2, version: 1, seq: 1, type: 'part', partId: 'text', kind: 'text', text: 'bye' },
      { ...id2, version: 1, seq: 2, type: 'usage', accuracy: 'unknown' },
      { ...id2, version: 1, seq: 3, type: 'terminal', status: 'completed' },
    ]);
    d.localDatabase.close();
  });

  it('refuses a cancel request whose id is not a plain call id', async () => {
    const handlers = createIpcHandlers(deps());

    const refused = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.agent.cancel',
      payload: { requestId: '../../other' },
    });

    expect(refused.ok).toBe(false);
  });

  it('lists a profile as unbound when its endpoint changed without its binding', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    // Two registry endpoints, both allowed, so only the binding tells them apart.
    const [international, china] = findRegistryProvider('minimax')?.regions ?? [];
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'minimax',
        baseUrl: international?.baseUrl,
        modelId: 'm',
        apiKey: 'sk-moved',
      },
    });
    const id = (saved.data as { id: string }).id;
    const stored = d.localDatabase.getProviderProfile(id);
    if (stored === undefined) throw new Error('expected the saved profile');
    // The URL changes in the record, but its binding does not: a change made outside the app.
    if (china === undefined) throw new Error('expected a second MiniMax region');
    d.localDatabase.saveProviderProfile({ ...stored, baseUrl: china.baseUrl });

    const listed = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.list',
    });

    expect(listed.data).toEqual([expect.objectContaining({ id, bound: false })]);
  });

  it('refuses a profile whose stored key was overwritten, through the real secret store', async () => {
    const d = deps();
    // The OS-protected store, with a stand-in for the OS cipher: its ciphertext is what a version reads.
    const secrets = createElectronSecretStore(d.localDatabase, {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (encrypted: Buffer) => encrypted.toString('utf8').replace(/^enc:/, ''),
    });
    const broker = createProviderBroker({
      store: {
        getProfile: (id) => d.localDatabase.getProviderProfile(id),
        isDisabledLegacy: () => false,
        markCredentialUnavailable: () => undefined,
        secretVersion: (handleId) => d.localDatabase.secretVersion(handleId),
      },
      secrets,
      fetch: d.providerFetch,
      resolveHost: async () => ['127.0.0.1'],
    });
    const handlers = createIpcHandlers({ ...d, secretStore: secrets, providerBroker: broker });
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-first-key',
      },
    });
    const id = (saved.data as { id: string }).id;
    const handle = d.localDatabase.getProviderProfile(id)?.secretHandleId ?? '';
    const owner = { agentPage: {} };
    const call = () =>
      dispatchIpcRequest(
        handlers,
        {
          origin: renderer,
          channel: 'desktop.agent.request',
          payload: {
            profileId: id,
            baseUrl: 'https://openrouter.ai/api/v1',
            body: { messages: [{ role: 'user', content: 'hi' }] },
            requestId: 'call-binding',
          },
        },
        owner,
      );
    d.providerFetch.mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
        {
          status: 200,
        },
      ),
    );
    expect(await call()).toMatchObject({ ok: true, data: { ok: true } });

    // An older build writes another key under the same handle.
    await secrets.set(handle, 'sk-written-by-an-older-build');

    expect(await call()).toMatchObject({ ok: true, data: { ok: false, code: 'BINDING_MISMATCH' } });
    const listed = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.list',
    });
    expect(listed.data).toEqual([expect.objectContaining({ id, bound: false })]);
  });

  it('desktop.agent.request sends the request through the broker and returns the reply text only', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-agent',
      },
    });
    const id = (saved.data as { id: string }).id;
    d.providerFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' } }] }),
        {
          status: 200,
        },
      ),
    );
    const result = await dispatchIpcRequest(
      handlers,
      {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.agent.request',
        payload: {
          profileId: id,
          baseUrl: 'https://openrouter.ai/api/v1',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          requestId: 'call-reply',
        },
      },
      { agentPage: {} },
    );
    expect(result).toEqual({ ok: true, data: { ok: true, text: expect.any(String) } });
    const text = (result.data as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ choices: [{ message: { content: 'hello' } }] });
    expect(JSON.stringify(result)).not.toContain('sk-agent');
    expect(d.providerFetch.mock.calls[0]?.[0]).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    );
  });

  it('desktop.agent.request refuses a payload without a profile id before any request', async () => {
    const d = deps();
    const result = await dispatchIpcRequest(
      createIpcHandlers(d),
      {
        origin: 'joy-media-app://renderer',
        channel: 'desktop.agent.request',
        payload: { body: { messages: [{ role: 'user', content: 'hi' }] } },
      },
      { agentPage: {} },
    );
    expect(result).toEqual({ ok: false, error: 'Invalid agent request' });
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it('desktop.agent.request refuses a request without agentPage scoping before any provider call (6A-05)', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-scoped',
      },
    });
    const id = (saved.data as { id: string }).id;
    const result = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.agent.request',
      payload: {
        profileId: id,
        baseUrl: 'https://openrouter.ai/api/v1',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        requestId: 'call-unscoped',
      },
    });
    expect(result).toEqual({ ok: false, error: 'Invalid agent request' });
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it.each([undefined, '../../other'])(
    'refuses a call without a plain request id, before any request (id: %s)',
    async (requestId) => {
      const d = deps();
      const result = await dispatchIpcRequest(createIpcHandlers(d), {
        origin: renderer,
        channel: 'desktop.agent.request',
        payload: {
          profileId: 'prof-any',
          baseUrl: 'https://openrouter.ai/api/v1',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          requestId,
        },
      });
      expect(result).toEqual({ ok: false, error: 'Invalid agent request' });
      expect(d.providerFetch).not.toHaveBeenCalled();
    },
  );

  it('refuses a second call under an id already in use, and leaves the first call running', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-shared-id',
      },
    });
    const id = (saved.data as { id: string }).id;
    let providerSignal: AbortSignal | undefined;
    d.providerFetch.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          providerSignal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const request = {
      profileId: id,
      baseUrl: 'https://openrouter.ai/api/v1',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      requestId: 'call-shared',
    };

    const owner = { agentPage: {} };
    const first = dispatchIpcRequest(
      handlers,
      {
        origin: renderer,
        channel: 'desktop.agent.request',
        payload: request,
      },
      owner,
    );
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    const second = await dispatchIpcRequest(
      handlers,
      {
        origin: renderer,
        channel: 'desktop.agent.request',
        payload: request,
      },
      owner,
    );

    expect(second).toEqual({ ok: false, error: 'That agent request id is already in use' });
    expect(providerSignal?.aborted).toBe(false);
    await dispatchIpcRequest(handlers, {
      origin: renderer,
      channel: 'desktop.agent.cancel',
      payload: { requestId: 'call-shared' },
    });
    await expect(first).resolves.toMatchObject({
      ok: true,
      data: { ok: false, code: 'CANCELLED' },
    });
  });
});

describe('IPC failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers a handler that throws with a fixed message and logs the detail in the main process', async () => {
    const d = deps();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(d.providerBroker, 'probe').mockRejectedValueOnce(
      new Error('EACCES: C:\\Users\\HadiMoti\\secret-path'),
    );
    const handlers = createIpcHandlers(d);

    const result = await dispatchIpcRequest(handlers, {
      origin: 'joy-media-app://renderer',
      channel: 'desktop.provider.test',
      payload: { id: 'p-any' },
    });

    expect(result).toEqual({ ok: false, error: 'The request failed' });
    expect(JSON.stringify(result)).not.toContain('secret-path');
    expect(logged).toHaveBeenCalledWith(
      '[joy-desktop] IPC desktop.provider.test failed',
      expect.any(Error),
    );
  });
});

describe('agent slots over IPC (D17)', () => {
  const origin = 'joy-media-app://renderer';

  async function savedProfile(
    d: ReturnType<typeof deps>,
    handlers: ReturnType<typeof createIpcHandlers>,
  ): Promise<string> {
    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-slot',
      },
    });
    void d;
    return (saved.data as { id: string }).id;
  }

  it('restores a Workhorse probe after reopening the database and rejects mismatched or corrupt receipts', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'joy-workhorse-receipt-'));
    const file = path.join(root, 'profile.sqlite');
    let d = deps(file);
    let handlers = createIpcHandlers(d);
    try {
      const profileId = await savedProfile(d, handlers);
      const config = {
        profileId,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
      };
      const owner = { agentPage: {} };
      const capability = (payload: unknown = config, context: { agentPage?: object } = owner) =>
        dispatchIpcRequest(
          handlers,
          { origin, channel: 'desktop.agent-capability', payload },
          context,
        );
      const selectModel = (model: string) =>
        dispatchIpcRequest(handlers, {
          origin,
          channel: 'desktop.agent-slots.save',
          payload: { id: 'workhorse', draft: { profileId, model } },
        });
      await expect(capability()).resolves.toEqual({ ok: true, data: null });
      await expect(selectModel(config.modelId)).resolves.toMatchObject({ ok: true });
      const untested = await capability();
      expect(untested).toEqual({
        ok: true,
        data: { binding: expect.stringMatching(/^[a-f0-9]{64}$/), providerId: 'openrouter' },
      });
      const { binding } = untested.data as { binding: string };
      // Missing agentPage scoping is refused before starting a workhorse probe (6A-05).
      await expect(
        capability({ ...config, binding, requestId: 'workhorse-unscoped' }, {}),
      ).resolves.toEqual({ ok: false, error: 'Invalid capability request' });
      await expect(
        capability({ ...config, binding, capability: 'tool-loop' }),
      ).resolves.toMatchObject({
        ok: false,
      });
      expect(d.providerFetch).not.toHaveBeenCalled();
      const completion = (message: object) =>
        new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message } }] }));
      d.providerFetch
        .mockResolvedValueOnce(
          completion({
            content: null,
            tool_calls: [
              { id: 'probe-1', type: 'function', function: { name: 'joy_probe', arguments: '{}' } },
            ],
          }),
        )
        .mockResolvedValueOnce(completion({ content: 'JOY_PROVIDER_PROBE_CONTINUED_V1' }))
        .mockResolvedValueOnce(completion({ content: 'Plan-only text works' }));
      await expect(
        capability({ ...config, binding, requestId: 'workhorse-test-1' }),
      ).resolves.toEqual({
        ok: true,
        data: { binding, capability: 'tool-loop', providerId: 'openrouter' },
      });
      expect(d.providerFetch).toHaveBeenCalledTimes(3);

      d.localDatabase.close();
      d = deps(file);
      handlers = createIpcHandlers(d);
      await expect(capability({ ...config, baseUrl: config.baseUrl + '/' })).resolves.toEqual({
        ok: true,
        data: { binding, capability: 'tool-loop', providerId: 'openrouter' },
      });
      expect(d.providerFetch).not.toHaveBeenCalled();
      for (const mismatch of [
        { profileId: 'different-account' },
        { baseUrl: 'https://openrouter.ai/other' },
        { modelId: 'different-model' },
      ]) {
        await expect(capability({ ...config, ...mismatch })).resolves.toEqual({
          ok: true,
          data: null,
        });
      }

      const profile = d.localDatabase.getProviderProfile(profileId)!;
      d.localDatabase.saveProviderProfile({ ...profile, secretHandleId: 'replacement-credential' });
      const rebound = await capability();
      expect(rebound).toEqual({
        ok: true,
        data: { binding: expect.not.stringMatching(binding), providerId: 'openrouter' },
      });
      const reboundBinding = (rebound.data as { binding: string }).binding;
      await expect(
        capability({ ...config, binding, requestId: 'workhorse-stale-test' }),
      ).resolves.toMatchObject({ ok: false });
      await expect(capability()).resolves.toEqual({
        ok: true,
        data: { binding: reboundBinding, providerId: 'openrouter' },
      });
      d.localDatabase.setSetting('agent_slot.workhorse.capability', '{broken');
      await expect(capability()).resolves.toEqual({
        ok: true,
        data: { binding: reboundBinding, providerId: 'openrouter' },
      });
      d.localDatabase.setSetting(
        'agent_slot.workhorse.capability',
        JSON.stringify({ binding: reboundBinding, capability: 'plan-only' }),
      );
      await expect(selectModel('another-model')).resolves.toMatchObject({ ok: true });
      await expect(selectModel(config.modelId)).resolves.toMatchObject({ ok: true });
      await expect(capability()).resolves.toEqual({
        ok: true,
        data: { binding: reboundBinding, providerId: 'openrouter' },
      });
    } finally {
      d.localDatabase.close();
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  it('saves a slot with a saved profile and lists both slots, the second one empty', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const profileId = await savedProfile(d, handlers);

    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: {
        id: 'workhorse',
        draft: { profileId, model: 'openai/gpt-4o-mini', instructions: 'Be brief.' },
      },
    });
    expect(saved).toMatchObject({
      ok: true,
      data: {
        id: 'workhorse',
        label: 'Workhorse',
        ready: true,
        profileId,
        instructions: 'Be brief.',
      },
    });

    const listed = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.list',
    });
    expect(
      (listed.data as Array<{ id: string; ready: boolean }>).map((slot) => [slot.id, slot.ready]),
    ).toEqual([
      ['workhorse', true],
      ['creative', false],
    ]);
  });

  it('lists two configured slots without exposing either profile key in slot save or list data', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const workhorseProfile = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/workhorse-model',
        apiKey: 'sk-workhorse-only-test-key',
      },
    });
    const creativeProfile = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/creative-model',
        apiKey: 'sk-creative-only-test-key',
      },
    });
    const workhorseProfileId = (workhorseProfile.data as { id: string }).id;
    const creativeProfileId = (creativeProfile.data as { id: string }).id;
    const workhorseSavePayload = {
      id: 'workhorse',
      draft: { profileId: workhorseProfileId, model: 'openai/workhorse-model' },
    };
    const creativeSavePayload = {
      id: 'creative',
      draft: { profileId: creativeProfileId, model: 'openai/creative-model' },
    };

    const workhorseSaved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: workhorseSavePayload,
    });
    const creativeSaved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: creativeSavePayload,
    });
    const listed = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.list',
    });

    expect(workhorseSaved.ok).toBe(true);
    expect(creativeSaved.ok).toBe(true);
    expect(
      (listed.data as Array<{ id: string; profileId: string; ready: boolean }>).map((slot) => [
        slot.id,
        slot.profileId,
        slot.ready,
      ]),
    ).toEqual([
      ['workhorse', workhorseProfileId, true],
      ['creative', creativeProfileId, true],
    ]);
    const slotPayloads = JSON.stringify([
      workhorseSavePayload,
      creativeSavePayload,
      workhorseSaved,
      creativeSaved,
      listed,
    ]);
    expect(slotPayloads).not.toContain('sk-workhorse-only-test-key');
    expect(slotPayloads).not.toContain('sk-creative-only-test-key');
  });

  it('refuses a slot that names an unknown profile or a retired one, and a draft that breaks the rules', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    d.localDatabase.saveProviderProfile({
      id: 'legacy-kilo',
      provider: 'kilo',
      baseUrl: 'https://api.kilo.ai/api/gateway/v1',
      modelId: 'kilo-auto/efficient',
      secretHandleId: 'handle-legacy',
      createdAt: 'T0',
      updatedAt: 'T0',
    });

    const unknown = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: { id: 'creative', draft: { profileId: 'no-such-profile' } },
    });
    expect(unknown).toEqual({ ok: false, error: 'Unknown provider profile id' });

    const retired = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: { id: 'creative', draft: { profileId: 'legacy-kilo' } },
    });
    expect(retired).toEqual({
      ok: false,
      error: 'A retired profile cannot be used by an agent slot',
    });

    const broken = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: { id: 'creative', draft: { settings: { temperature: 5 } } },
    });
    expect(broken).toEqual({
      ok: false,
      error: 'The agent slot was not saved: INVALID_VALUE (settings).',
    });
  });

  it('sends a slot request with the slot profile, model and instructions, and nothing the renderer chose', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const profileId = await savedProfile(d, handlers);
    await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: {
        id: 'workhorse',
        draft: {
          profileId,
          model: 'openai/gpt-4o-mini',
          instructions: 'Keep it short.',
          settings: { maxOutputTokens: 700 },
        },
      },
    });
    d.providerFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
        { status: 200 },
      ),
    );

    const result = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.request',
        payload: {
          slot: 'workhorse',
          body: {
            messages: [
              { role: 'system', content: 'Rules.' },
              { role: 'user', content: 'hi' },
            ],
            max_tokens: 4000,
          },
          requestId: 'slot-call-1',
        },
      },
      { agentPage: {} },
    );
    expect(result).toEqual({ ok: true, data: { ok: true, text: expect.any(String) } });

    const [url, init] = d.providerFetch.mock.calls[0] ?? [];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const sent = JSON.parse(String(init?.body)) as {
      model: string;
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(sent.model).toBe('openai/gpt-4o-mini');
    expect(sent.max_tokens).toBe(700);
    expect(sent.messages[0]).toEqual({ role: 'system', content: 'Rules.\n\nKeep it short.' });
  });

  it('refuses a slot request for a slot that is not set, before any request is made', async () => {
    const d = deps();
    const result = await dispatchIpcRequest(
      createIpcHandlers(d),
      {
        origin,
        channel: 'desktop.agent.request',
        payload: { slot: 'creative', body: { messages: [] }, requestId: 'slot-call-2' },
      },
      { agentPage: {} },
    );
    expect(result).toEqual({ ok: false, error: 'The Creative Brain slot is not set' });
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it('empties the profile of a slot when that profile is deleted', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const profileId = await savedProfile(d, handlers);
    await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: { id: 'workhorse', draft: { profileId, model: 'openai/gpt-4o-mini' } },
    });

    const deleted = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.delete',
      payload: { id: profileId },
    });
    expect(deleted.ok).toBe(true);
    const listed = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.list',
    });
    expect(
      (listed.data as Array<{ id: string; profileId: string | null; ready: boolean }>)[0],
    ).toMatchObject({
      id: 'workhorse',
      profileId: null,
      ready: false,
    });
  });
});

describe('a provider request that names its agent slot (D17)', () => {
  const origin = 'joy-media-app://renderer';

  it('applies the slot instructions, and refuses a request whose model is not the slot model', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-bound',
      },
    });
    const profileId = (saved.data as { id: string }).id;
    await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: {
        id: 'creative',
        draft: { profileId, model: 'openai/gpt-4o-mini', instructions: 'Write warmly.' },
      },
    });
    d.providerFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
        { status: 200 },
      ),
    );

    const owner = { agentPage: {} };
    const bound = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.request',
        payload: {
          profileId,
          baseUrl: 'https://openrouter.ai/api/v1',
          modelId: 'openai/gpt-4o-mini',
          slot: 'creative',
          body: {
            messages: [
              { role: 'system', content: 'Rules.' },
              { role: 'user', content: 'hi' },
            ],
          },
          requestId: 'bound-call-1',
        },
      },
      owner,
    );
    expect(bound).toEqual({ ok: true, data: { ok: true, text: expect.any(String) } });
    const sent = JSON.parse(String(d.providerFetch.mock.calls[0]?.[1].body)) as {
      messages: Array<{ content: string }>;
    };
    expect(sent.messages[0]?.content).toBe('Rules.\n\nWrite warmly.');

    const mismatch = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.request',
        payload: {
          profileId,
          baseUrl: 'https://openrouter.ai/api/v1',
          modelId: 'other/model',
          slot: 'creative',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          requestId: 'bound-call-2',
        },
      },
      owner,
    );
    expect(mismatch).toEqual({ ok: false, error: 'The request does not match its agent slot' });
    expect(d.providerFetch).toHaveBeenCalledTimes(1);
  });
});

describe('a public custom endpoint once the owner acknowledges it (S8)', () => {
  const origin = 'joy-media-app://renderer';

  it('saves it only with the acknowledgement, and the broker refuses a name that resolves to a private address', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const refused = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        modelId: 'm',
        apiKey: 'sk-public',
      },
    });
    expect(refused.ok).toBe(false);

    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        modelId: 'm',
        apiKey: 'sk-public',
        acknowledgedPublicEndpoint: true,
      },
    });
    expect(saved.ok).toBe(true);
    const id = (saved.data as { id: string }).id;
    expect(d.localDatabase.getProviderProfile(id)?.bindingDigest).toMatch(/^[0-9a-f]{64}$/);

    // The test harness resolves every name to loopback, so the broker must refuse the call before any request.
    const call = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.request',
        payload: {
          profileId: id,
          baseUrl: 'https://api.example.com/v1',
          modelId: 'm',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          requestId: 'public-call-1',
        },
      },
      { agentPage: {} },
    );
    expect(call).toMatchObject({ ok: true, data: { ok: false, code: 'ENDPOINT_REFUSED' } });
    expect(d.providerFetch).not.toHaveBeenCalled();
  });
});

describe('dropped media IPC handlers (AI-02-T1)', () => {
  const origin = 'joy-media-app://renderer';

  it('routes desktop.media.asset.import-dropped, cancel, and revoke through mediaChannel cleanly', async () => {
    const importTicket = vi.fn(async (_ticketId: string) => ({
      ok: true as const,
      data: {
        id: `joylib-${'a'.repeat(64)}`,
        kind: 'video' as const,
        displayName: 'تیزر\u200Cاصلی.mp4',
        sha256: 'a'.repeat(64),
        bytes: 12,
        descriptor: { mimeType: 'video/mp4' },
        deduplicated: false,
      },
    }));
    const cancel = vi.fn(async () => ({ ok: true }));
    const revokeTickets = vi.fn();
    const { createMediaChannelHandlers } = await import('./media-channel.js');
    const { createJobOrchestrator } = await import('../jobs/job-orchestrator.js');
    const d = deps();
    const orchestrator = createJobOrchestrator({
      store: d.localDatabase.jobDispatch,
      now: () => 'T0',
      newId: () => 'job-drop-1',
      newLeaseToken: () => 'lease-1',
    });
    const mediaChannel = createMediaChannelHandlers({
      orchestrator,
      jobStore: d.localDatabase.jobDispatch,
      projectDocuments: d.localDatabase.projectDocuments,
      projectHeads: d.localDatabase.projectHeads,
      assets: d.localDatabase.localAssets,
      originals: {
        storeOriginal: async () => ({ ok: true }),
        beginOriginalUpload: async () => ({ ok: true }),
        appendOriginalChunk: async () => ({ ok: true }),
        finishOriginalUpload: async () => ({ ok: true }),
        commitOriginalUpload: () => undefined,
        abortOriginalUpload: async () => undefined,
        abortAllOriginalUploads: async () => undefined,
      },
      droppedMediaImports: {
        importTicket,
        cancel,
        revokeTickets,
      },
    });
    const handlers = createIpcHandlers({ ...d, mediaChannel });

    const imported = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.media.asset.import-dropped',
      payload: { ticketId: 'ticket-zwnj-1', descriptor: { mimeType: 'video/mp4' } },
    });
    expect(imported).toMatchObject({
      ok: true,
      data: { displayName: 'تیزر\u200Cاصلی.mp4' },
    });
    expect(importTicket).toHaveBeenCalledWith('ticket-zwnj-1', { mimeType: 'video/mp4' });

    const cancelled = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.media.asset.cancel-dropped-import',
      payload: { ticketId: 'ticket-zwnj-1' },
    });
    expect(cancelled).toEqual({ ok: true, data: { cancelled: true } });

    const revoked = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.media.asset.revoke-dropped',
      payload: { ticketIds: ['ticket-zwnj-1'] },
    });
    expect(revoked).toEqual({ ok: true, data: { revoked: true } });
    expect(revokeTickets).toHaveBeenCalledWith(['ticket-zwnj-1']);
  });
});

describe('Phase 6A IPC page scoping, probe cancel acks, and effort identity (6A-05, 6A-08)', () => {
  const origin = 'joy-media-app://renderer';

  it('refuses desktop.agent.request and bound desktop.agent-capability when agentPage context is missing', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-scope',
      },
    });
    const profileId = (saved.data as { id: string }).id;

    const reqWithoutPage = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent.request',
      payload: {
        profileId,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        requestId: 'missing-page-1',
      },
    });
    expect(reqWithoutPage.ok).toBe(false);

    const probeWithoutPage = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-capability',
      payload: {
        profileId,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        requestId: 'probe-missing-page',
      },
    });
    expect(probeWithoutPage.ok).toBe(false);
    expect(d.providerFetch).not.toHaveBeenCalled();
  });

  it('scopes desktop.agent-capability probe cancellation to the originating agentPage under 500ms', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
        apiKey: 'sk-probe-cancel',
      },
    });
    const profileId = (saved.data as { id: string }).id;
    await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: {
        id: 'workhorse',
        draft: { profileId, model: 'openai/gpt-4o-mini' },
      },
    });
    const bindingResp = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-capability',
      payload: {
        profileId,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'openai/gpt-4o-mini',
      },
    });
    const binding = (bindingResp.data as { binding: string }).binding;

    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let abortedAt: number | undefined;
    d.providerFetch.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          fetchStarted();
          init.signal?.addEventListener(
            'abort',
            () => {
              abortedAt = performance.now();
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );

    const owner = { agentPage: {} };
    const foreign = { agentPage: {} };
    const probePromise = dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent-capability',
        payload: {
          profileId,
          baseUrl: 'https://openrouter.ai/api/v1',
          modelId: 'openai/gpt-4o-mini',
          binding,
          requestId: 'probe-cancel-1',
        },
      },
      owner,
    );
    await started;

    const foreignAck = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.cancel-v1',
        payload: { version: 1, requestId: 'probe-cancel-1' },
      },
      foreign,
    );
    expect(foreignAck).toEqual({
      ok: true,
      data: { version: 1, match: 'unknown', abortDispatched: false },
    });
    expect(abortedAt).toBeUndefined();

    const t0 = performance.now();
    const ownerAck = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent.cancel-v1',
        payload: { version: 1, requestId: 'probe-cancel-1' },
      },
      owner,
    );
    const ackElapsedMs = performance.now() - t0;
    expect(ownerAck).toEqual({
      ok: true,
      data: { version: 1, match: 'active', abortDispatched: true },
    });
    expect(ackElapsedMs).toBeLessThan(500);
    expect(abortedAt).toBeDefined();
    expect(abortedAt! - t0).toBeLessThan(500);

    await probePromise;
  });

  it('preserves providerId, profileName, and reasoningEffort through agent slot save and workhorse probe', async () => {
    const d = deps();
    const handlers = createIpcHandlers(d);
    const saved = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.provider-profile.save',
      payload: {
        provider: 'deepseek',
        name: 'DeepSeek Work',
        baseUrl: 'https://api.deepseek.com',
        modelId: 'deepseek-reasoner',
        apiKey: 'sk-deepseek-work',
      },
    });
    const profileId = (saved.data as { id: string }).id;
    const savedSlot = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-slots.save',
      payload: {
        id: 'workhorse',
        draft: {
          profileId,
          model: 'deepseek-reasoner',
          settings: { reasoningEffort: 'high' },
        },
      },
    });
    expect(savedSlot.ok).toBe(true);
    expect(savedSlot.data).toMatchObject({
      id: 'workhorse',
      profileId,
      model: 'deepseek-reasoner',
      settings: expect.objectContaining({ reasoningEffort: 'high' }),
    });

    const bindingResp = await dispatchIpcRequest(handlers, {
      origin,
      channel: 'desktop.agent-capability',
      payload: {
        profileId,
        baseUrl: 'https://api.deepseek.com',
        modelId: 'deepseek-reasoner',
      },
    });
    expect(bindingResp).toMatchObject({
      ok: true,
      data: {
        binding: expect.stringMatching(/^[a-f0-9]{64}$/),
        providerId: 'deepseek',
        profileName: 'DeepSeek Work',
        reasoningEffort: 'high',
      },
    });
    const binding = (bindingResp.data as { binding: string }).binding;

    const completion = (message: object) =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    d.providerFetch
      .mockResolvedValueOnce(
        completion({
          content: null,
          tool_calls: [
            { id: 'probe-1', type: 'function', function: { name: 'joy_probe', arguments: '{}' } },
          ],
        }),
      )
      .mockResolvedValueOnce(completion({ content: 'JOY_PROVIDER_PROBE_CONTINUED_V1' }))
      .mockResolvedValueOnce(completion({ content: 'Plan-only text works' }));

    const probed = await dispatchIpcRequest(
      handlers,
      {
        origin,
        channel: 'desktop.agent-capability',
        payload: {
          profileId,
          baseUrl: 'https://api.deepseek.com',
          modelId: 'deepseek-reasoner',
          binding,
          requestId: 'probe-deepseek-effort',
        },
      },
      { agentPage: {} },
    );
    expect(probed).toMatchObject({
      ok: true,
      data: {
        capability: 'tool-loop',
        providerId: 'deepseek',
        profileName: 'DeepSeek Work',
        reasoningEffort: 'high',
      },
    });
    // Probe suppresses DeepSeek thinking regardless of slot reasoningEffort
    const sentProbe = JSON.parse(String(d.providerFetch.mock.calls[0]?.[1].body)) as {
      thinking?: { type: string };
    };
    expect(sentProbe.thinking).toEqual({ type: 'disabled' });
  });
});
