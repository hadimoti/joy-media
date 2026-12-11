import { describe, expect, it } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  ProjectHeadClient,
  createDesktopProjectHeadTransport,
  createDesktopFolderProject,
  closeDesktopFolderProject,
  confirmDesktopProjectPurge,
  readDesktopProjectLifecycle,
  transitionDesktopProjectLifecycle,
  type PendingProjectHeadStore,
  type ProjectHeadTransport,
} from './project-head-client.js';

function bundle(title: string): ProjectDocumentBundle {
  return {
    timeline: { ...emptySpikeProject(), id: 'timeline-1' },
    visual: { ...createLegacyAnimationFixture(), id: 'visual-1', title },
    lookInstances: { id: 'looks-1', schemaVersion: 1, instances: {} },
  };
}

function memoryStore(): PendingProjectHeadStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async read(projectId) {
      return values.get(projectId);
    },
    async stage(projectId, bytes) {
      if (values.has(projectId)) return false;
      values.set(projectId, bytes);
      return true;
    },
    async remove(projectId, expectedBytes) {
      if (values.get(projectId) !== expectedBytes) return false;
      values.delete(projectId);
      return true;
    },
  };
}

function saved(request: Record<string, unknown>, revision: string) {
  return {
    version: 1,
    kind: 'saved',
    receipt: {
      projectId: request['projectId'],
      baseRevision: request['expectedRevision'],
      resultingRevision: revision,
    },
  };
}

function transport(put: ProjectHeadTransport['put']): ProjectHeadTransport {
  return {
    async get(projectId) {
      return { version: 1, kind: 'missing', projectId };
    },
    put,
  };
}

describe('ProjectHeadClient', () => {
  it('validates lifecycle scope and receipts using one generation/head snapshot', async () => {
    const calls: unknown[] = [];
    const bridge = {
      async invoke(channel: string, payload?: unknown) {
        calls.push({ channel, payload });
        if (channel.endsWith('.get'))
          return {
            version: 1,
            projectId: 'catalog-1',
            kind: 'found',
            state: 'active',
            generation: 4,
            headRevision: 'opaque-revision',
          };
        return {
          version: 1,
          kind: 'saved',
          receipt: {
            projectId: 'catalog-1',
            action: 'trash',
            state: 'trashed',
            baseRevision: 'opaque-revision',
            resultingRevision: 'opaque-revision',
            replayed: false,
          },
        };
      },
    };
    const snapshot = await readDesktopProjectLifecycle(bridge, 'catalog-1');
    expect(snapshot).toEqual({
      kind: 'found',
      state: 'active',
      revision: 'opaque-revision',
      generation: 4,
    });
    expect(
      await transitionDesktopProjectLifecycle(bridge, {
        action: 'trash',
        projectId: 'catalog-1',
        expectedRevision: snapshot.kind === 'found' ? snapshot.revision : '',
        expectedGeneration: snapshot.kind === 'found' ? snapshot.generation : -1,
      }),
    ).toEqual({ kind: 'saved', revision: 'opaque-revision', generation: 5 });
    expect(calls).toHaveLength(2);
    expect(await readDesktopProjectLifecycle(bridge, 'bad id')).toEqual({ kind: 'error' });
  });

  it('stages exact request bytes and replays them after restart before accepting a newer head', async () => {
    const store = memoryStore();
    const sends: string[] = [];
    const response: unknown = new Error('ack lost');
    const first = new ProjectHeadClient({
      store,
      transport: transport(async (request) => {
        sends.push(JSON.stringify(request));
        if (response instanceof Error) throw response;
        return response;
      }),
      createRequestKey: () => 'request-1',
    });
    const attempted = await first.save({
      projectId: 'catalog-1',
      expectedRevision: null,
      bundle: bundle('Before'),
      policyDigest: 'policy-v1',
      operationDigest: 'op-v1',
    });
    expect(attempted.kind).toBe('pending');
    const exactBytes = store.values.get('catalog-1');
    expect(exactBytes).toBeDefined();

    const restarted = new ProjectHeadClient({
      store,
      transport: transport(async (request) => {
        sends.push(JSON.stringify(request));
        return saved(request as unknown as Record<string, unknown>, 'head-1');
      }),
    });
    // A second writer has already advanced the catalog head. Idempotent replay still returns
    // the original receipt, which settles this exact request without a rebase.
    await expect(restarted.resumePending('catalog-1')).resolves.toEqual({
      kind: 'saved',
      receipt: { projectId: 'catalog-1', baseRevision: null, resultingRevision: 'head-1' },
    });
    expect(sends[1]).toBe(exactBytes);
    expect(store.values.has('catalog-1')).toBe(false);

    const second = new ProjectHeadClient({
      store,
      transport: transport(async (request) =>
        saved(request as unknown as Record<string, unknown>, 'head-3'),
      ),
      createRequestKey: () => 'request-2',
    });
    await expect(
      second.save({
        projectId: 'catalog-1',
        expectedRevision: 'head-2',
        bundle: bundle('After'),
        policyDigest: 'policy-v1',
        operationDigest: 'op-v1',
      }),
    ).resolves.toMatchObject({ kind: 'saved', receipt: { resultingRevision: 'head-3' } });
  });

  it('returns frozen request metadata alongside the receipt for saves and pending replay', async () => {
    const store = memoryStore();
    const client = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        throw new Error('lost ack');
      }),
      createRequestKey: () => 'metadata-request',
    });
    const first = await client.saveDetailed({
      projectId: 'catalog-metadata',
      expectedRevision: null,
      bundle: bundle('Frozen'),
      policyDigest: 'p',
      operationDigest: 'o',
    });
    expect(first.request).toMatchObject({
      projectId: 'catalog-metadata',
      requestKey: 'metadata-request',
      expectedRevision: null,
      bundle: { visual: { title: 'Frozen' } },
    });
    expect(first.result.kind).toBe('pending');

    const restarted = new ProjectHeadClient({
      store,
      transport: transport(async (request) =>
        saved(request as unknown as Record<string, unknown>, 'head-1'),
      ),
    });
    const replay = await restarted.resumePendingWithRequest('catalog-metadata');
    expect(replay.request).toEqual(first.request);
    expect(replay.result).toMatchObject({
      kind: 'saved',
      receipt: { resultingRevision: 'head-1' },
    });
  });

  it('checks writer validity at the actual dispatch boundary after durable staging', async () => {
    const store = memoryStore();
    let sent = 0;
    const client = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        sent += 1;
        return {};
      }),
      createRequestKey: () => 'writer-gated',
    });
    const outcome = await client.saveDetailed(
      {
        projectId: 'catalog-gated',
        expectedRevision: null,
        bundle: bundle('Frozen'),
        policyDigest: 'p',
        operationDigest: 'o',
      },
      () => false,
    );
    expect(outcome.result).toEqual({ kind: 'cancelled' });
    expect(outcome.request?.projectId).toBe('catalog-gated');
    expect(store.values.has('catalog-gated')).toBe(true);
    expect(sent).toBe(0);
  });

  it('runs the request-aware fence synchronously at the transport call boundary', async () => {
    const order: string[] = [];
    const store = memoryStore();
    const client = new ProjectHeadClient({
      store,
      transport: transport(async (request) => {
        order.push(`put:${request.projectId}`);
        return saved(request as unknown as Record<string, unknown>, 'revision-1');
      }),
      createRequestKey: () => 'request-boundary',
    });
    const result = await client.saveDetailed(
      {
        projectId: 'catalog-boundary',
        expectedRevision: null,
        bundle: bundle('Boundary'),
        policyDigest: 'policy-v1',
        operationDigest: 'op-v1',
      },
      (request) => {
        order.push(`guard:${request.requestKey}`);
        return request.policyDigest === 'policy-v1';
      },
    );
    expect(result.result.kind).toBe('saved');
    expect(order).toEqual(['guard:request-boundary', 'put:catalog-boundary']);
  });

  it('keeps the exact staged request when receipt confirmation is not durable', async () => {
    const store = memoryStore();
    let stagedBytes: string | undefined;
    const innerStage = store.stage;
    store.stage = async (projectId, bytes) => {
      stagedBytes = bytes;
      return innerStage(projectId, bytes);
    };
    const client = new ProjectHeadClient({
      store,
      transport: transport(async (request) =>
        saved(request as unknown as Record<string, unknown>, 'revision-1'),
      ),
      createRequestKey: () => 'request-confirm',
    });
    const result = await client.saveDetailed(
      {
        projectId: 'catalog-confirm',
        expectedRevision: null,
        bundle: bundle('Confirm'),
        policyDigest: 'p',
        operationDigest: 'o',
      },
      () => true,
      async (_request, receiptValue) => {
        expect(receiptValue.resultingRevision).toBe('revision-1');
        expect(store.values.get('catalog-confirm')).toBe(stagedBytes);
        return false;
      },
    );
    expect(result.result).toEqual({ kind: 'pending', reason: 'local-error' });
    expect(store.values.get('catalog-confirm')).toBe(stagedBytes);
  });

  it('preserves exact pending bytes when request-aware dispatch is denied on replay', async () => {
    const store = memoryStore();
    const first = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        throw new Error('offline');
      }),
      createRequestKey: () => 'request-denied',
    });
    await first.save({
      projectId: 'catalog-denied',
      expectedRevision: null,
      bundle: bundle('Frozen'),
      policyDigest: 'policy-v1',
      operationDigest: 'op-v1',
    });
    const original = store.values.get('catalog-denied');
    let sends = 0;
    const restarted = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        sends += 1;
        return {};
      }),
    });
    const outcome = await restarted.resumePendingWithRequest(
      'catalog-denied',
      (request) => request.policyDigest === 'different-policy',
    );
    expect(outcome.result).toEqual({ kind: 'cancelled' });
    expect(outcome.request?.requestKey).toBe('request-denied');
    expect(store.values.get('catalog-denied')).toBe(original);
    expect(sends).toBe(0);
  });

  it('preserves exact pending bytes when replay preflight declines authority', async () => {
    const store = memoryStore();
    const first = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        throw new Error('offline');
      }),
      createRequestKey: () => 'request-preflight',
    });
    await first.save({
      projectId: 'catalog-preflight',
      expectedRevision: null,
      bundle: bundle('Frozen legacy'),
      policyDigest: 'policy-v1',
      operationDigest: 'op-v1',
    });
    const original = store.values.get('catalog-preflight');
    let sends = 0;
    const restarted = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        sends += 1;
        return {};
      }),
    });
    const outcome = await restarted.resumePendingWithRequest(
      'catalog-preflight',
      () => true,
      undefined,
      async (request) => request.expectedRevision !== null,
    );
    expect(outcome.result).toEqual({ kind: 'cancelled' });
    expect(outcome.request?.requestKey).toBe('request-preflight');
    expect(store.values.get('catalog-preflight')).toBe(original);
    expect(sends).toBe(0);
  });

  it('queues writes per project in call order and freezes each bundle before awaiting', async () => {
    const store = memoryStore();
    const order: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let nextRevision = 0;
    const client = new ProjectHeadClient({
      store,
      transport: transport(async (request) => {
        const title = (request as { bundle: ProjectDocumentBundle }).bundle.visual.title;
        order.push(title);
        if (title === 'First') await blocked;
        return saved(request as unknown as Record<string, unknown>, `head-${++nextRevision}`);
      }),
      createRequestKey: (() => {
        let id = 0;
        return () => `request-${++id}`;
      })(),
    });
    const first = client.save({
      projectId: 'catalog-queue',
      expectedRevision: null,
      bundle: bundle('First'),
      policyDigest: 'p',
      operationDigest: 'o',
    });
    const mutable = JSON.parse(JSON.stringify(bundle('Second'))) as {
      visual: { title: string };
    } & ProjectDocumentBundle;
    const second = client.save({
      projectId: 'catalog-queue',
      expectedRevision: 'head-1',
      bundle: mutable,
      policyDigest: 'p',
      operationDigest: 'o',
    });
    (mutable.visual as { title: string }).title = 'Mutated after save call';
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['First']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['First', 'Second']);
  });

  it('keeps the original project scope when a queued caller mutates its input', async () => {
    const store = memoryStore();
    const client = new ProjectHeadClient({
      store,
      transport: transport(async (request) => {
        if (request.bundle.visual.title === 'First') {
          return saved(request as unknown as Record<string, unknown>, 'head-1');
        }
        throw new Error('lost acknowledgement');
      }),
      createRequestKey: (() => {
        let id = 0;
        return () => `queued-${++id}`;
      })(),
    });
    const first = client.save({
      projectId: 'catalog-queue',
      expectedRevision: null,
      bundle: bundle('First'),
      policyDigest: 'p',
      operationDigest: 'o',
    });
    const mutableInput = {
      projectId: 'catalog-queue',
      expectedRevision: 'head-1',
      bundle: bundle('Second'),
      policyDigest: 'p',
      operationDigest: 'o',
    };
    const second = client.save(mutableInput);
    mutableInput.projectId = 'catalog-other';
    await expect(first).resolves.toMatchObject({ kind: 'saved' });
    await expect(second).resolves.toMatchObject({ kind: 'pending', reason: 'transport' });
    expect(store.values.has('catalog-queue')).toBe(true);
    expect(store.values.has('catalog-other')).toBe(false);
    expect(JSON.parse(store.values.get('catalog-queue')!).projectId).toBe('catalog-queue');
  });

  it('rejects invalid or oversized normalized requests before occupying the durable slot', async () => {
    let staged = 0;
    let sent = 0;
    const innerStore = memoryStore();
    const store: PendingProjectHeadStore = {
      read: innerStore.read,
      async stage(projectId, bytes) {
        staged += 1;
        return innerStore.stage(projectId, bytes);
      },
      remove: innerStore.remove,
    };
    const client = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        sent += 1;
        return {};
      }),
      createRequestKey: () => 'request-validation',
    });
    const invalid = {
      ...bundle('Invalid'),
      timeline: { ...emptySpikeProject(), schemaVersion: 999 },
    } as unknown as ProjectDocumentBundle;
    await expect(
      client.save({
        projectId: 'catalog-invalid',
        expectedRevision: null,
        bundle: invalid,
        policyDigest: 'p',
        operationDigest: 'o',
      }),
    ).resolves.toEqual({ kind: 'local-error' });
    expect(innerStore.values.has('catalog-invalid')).toBe(false);

    const oversized = {
      ...bundle('x'.repeat(33 * 1024 * 1024)),
    } as ProjectDocumentBundle;
    await expect(
      client.save({
        projectId: 'catalog-large',
        expectedRevision: null,
        bundle: oversized,
        policyDigest: 'p',
        operationDigest: 'o',
      }),
    ).resolves.toEqual({ kind: 'local-error' });
    expect(staged).toBe(0);
    expect(sent).toBe(0);

    innerStore.values.set(
      'catalog-resume',
      JSON.stringify({
        version: 1,
        projectId: 'catalog-resume',
        requestKey: 'large-pending',
        expectedRevision: null,
        policyDigest: 'p',
        operationDigest: 'o',
        bundle: oversized,
      }),
    );
    await expect(client.resumePending('catalog-resume')).resolves.toEqual({
      kind: 'pending',
      reason: 'invalid-response',
    });
    expect(sent).toBe(0);
  });

  it('does not call the host when durable staging fails', async () => {
    let sends = 0;
    const store: PendingProjectHeadStore = {
      async read() {
        return undefined;
      },
      async stage() {
        throw new Error('quota');
      },
      async remove() {
        return true;
      },
    };
    const client = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        sends += 1;
        return {};
      }),
      createRequestKey: () => 'request-1',
    });
    await expect(
      client.save({
        projectId: 'catalog-1',
        expectedRevision: null,
        bundle: bundle('No write'),
        policyDigest: 'p',
        operationDigest: 'o',
      }),
    ).resolves.toMatchObject({ kind: 'local-error' });
    expect(sends).toBe(0);
  });

  it('retains stale, request-conflicting, and malformed acknowledgements', async () => {
    for (const [reply, expectedKind] of [
      [{ version: 1, kind: 'stale', currentRevision: 'head-newer' }, 'stale'],
      [{ version: 1, kind: 'request-conflict' }, 'request-conflict'],
      [{ version: 1, kind: 'trashed' }, 'trashed'],
      [
        {
          version: 1,
          kind: 'saved',
          receipt: { projectId: 'wrong', baseRevision: null, resultingRevision: 'head-1' },
        },
        'pending',
      ],
    ]) {
      const store = memoryStore();
      const client = new ProjectHeadClient({
        store,
        transport: transport(async () => reply),
        createRequestKey: () => 'request-1',
      });
      const result = await client.save({
        projectId: 'catalog-1',
        expectedRevision: null,
        bundle: bundle('Pending'),
        policyDigest: 'p',
        operationDigest: 'o',
      });
      expect(result.kind).toBe(expectedKind);
      expect(store.values.has('catalog-1')).toBe(true);
    }
  });

  it('distinguishes a missing head from a transport error or project-mismatched response', async () => {
    const store = memoryStore();
    const missing = new ProjectHeadClient({ store, transport: transport(async () => ({})) });
    await expect(missing.get('catalog-1')).resolves.toEqual({
      kind: 'missing',
      projectId: 'catalog-1',
    });
    const unavailable = new ProjectHeadClient({
      store,
      transport: {
        async get() {
          throw new Error('offline');
        },
        async put() {
          return {};
        },
      },
    });
    await expect(unavailable.get('catalog-1')).resolves.toEqual({
      kind: 'error',
      reason: 'transport',
    });
    const mismatched = new ProjectHeadClient({
      store,
      transport: {
        async get() {
          return { version: 1, kind: 'missing', projectId: 'other-project' };
        },
        async put() {
          return {};
        },
      },
    });
    await expect(mismatched.get('catalog-1')).resolves.toEqual({
      kind: 'error',
      reason: 'invalid-response',
    });

    const found = new ProjectHeadClient({
      store,
      transport: {
        async get(projectId) {
          return {
            version: 1,
            kind: 'found',
            projectId,
            revision: 'head-1',
            bundle: bundle('Loaded'),
          };
        },
        async put() {
          return {};
        },
      },
    });
    await expect(found.get('catalog-1')).resolves.toMatchObject({
      kind: 'found',
      projectId: 'catalog-1',
      revision: 'head-1',
      bundle: { visual: { title: 'Loaded' } },
    });

    const futureSchema = new ProjectHeadClient({
      store,
      transport: {
        async get(projectId) {
          return {
            version: 1,
            kind: 'found',
            projectId,
            revision: 'head-1',
            bundle: {
              ...bundle('Unsupported'),
              timeline: { ...emptySpikeProject(), schemaVersion: 999 },
            },
          };
        },
        async put() {
          return {};
        },
      },
    });
    await expect(futureSchema.get('catalog-1')).resolves.toEqual({
      kind: 'error',
      reason: 'invalid-response',
    });
  });

  it('maps the actual versioned desktop channels and consumes the preload DTO directly', async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const client = new ProjectHeadClient({
      store: memoryStore(),
      transport: createDesktopProjectHeadTransport({
        async invoke(channel, payload) {
          calls.push({ channel, payload });
          return { version: 1, kind: 'missing', projectId: 'catalog-1' };
        },
      }),
    });
    await expect(client.get('catalog-1')).resolves.toEqual({
      kind: 'missing',
      projectId: 'catalog-1',
    });
    await expect(
      client.save({
        projectId: 'catalog-1',
        expectedRevision: null,
        bundle: bundle('IPC'),
        policyDigest: 'policy-v1',
        operationDigest: 'operation-v1',
      }),
    ).resolves.toMatchObject({ kind: 'pending', reason: 'invalid-response' });
    expect(calls[0]).toEqual({
      channel: 'desktop.media.project.head.get',
      payload: { version: 1, projectId: 'catalog-1' },
    });
    expect(calls[1]?.channel).toBe('desktop.media.project.head.put');
    expect(calls[1]?.payload).toMatchObject({
      version: 1,
      projectId: 'catalog-1',
      expectedRevision: null,
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
    });
  });

  it('does not clear a newer pending request when a delayed duplicate replay is acknowledged', async () => {
    const store = memoryStore();
    const oldRequest = {
      version: 1,
      projectId: 'catalog-race',
      requestKey: 'old-request',
      expectedRevision: null,
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
      bundle: bundle('Old'),
    };
    const oldBytes = JSON.stringify(oldRequest);
    store.values.set('catalog-race', oldBytes);
    const releases: Array<() => void> = [];
    const racingTransport = (): ProjectHeadTransport => ({
      async get() {
        return {};
      },
      async put(request) {
        return new Promise((resolve) => {
          releases.push(() =>
            resolve(saved(request as unknown as Record<string, unknown>, 'old-receipt')),
          );
        });
      },
    });
    const replayA = new ProjectHeadClient({ store, transport: racingTransport() });
    const replayB = new ProjectHeadClient({ store, transport: racingTransport() });
    const ackA = replayA.resumePending('catalog-race');
    const ackB = replayB.resumePending('catalog-race');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releases).toHaveLength(2);

    releases[0]!();
    await expect(ackA).resolves.toMatchObject({ kind: 'saved' });
    const newer = new ProjectHeadClient({
      store,
      transport: transport(async () => {
        throw new Error('ack lost');
      }),
      createRequestKey: () => 'new-request',
    });
    await expect(
      newer.save({
        projectId: 'catalog-race',
        expectedRevision: 'old-receipt',
        bundle: bundle('New'),
        policyDigest: 'policy-v1',
        operationDigest: 'operation-v1',
      }),
    ).resolves.toMatchObject({ kind: 'pending', reason: 'transport' });
    const newerBytes = store.values.get('catalog-race');
    expect(newerBytes).not.toBe(oldBytes);

    releases[1]!();
    await expect(ackB).resolves.toMatchObject({ kind: 'saved' });
    expect(store.values.get('catalog-race')).toBe(newerBytes);
  });
});

it('retains the exact folder-create request on pending and validates the reply identity', async () => {
  const request = {
    version: 1 as const,
    projectId: 'p1',
    requestKey: 'stable-request',
    expectedRevision: null,
    policyDigest: 'policy',
    operationDigest: 'create',
    bundle: bundle('New'),
  };
  const calls: unknown[] = [];
  const bridge = {
    async invoke(channel: string, payload?: unknown) {
      calls.push({ channel, payload });
      return calls.length === 1
        ? { version: 1, kind: 'created', projectId: 'foreign', revision: 'r1', replayed: false }
        : { version: 1, kind: 'created', projectId: 'p1', revision: 'r1', replayed: true };
    },
  };
  expect(await createDesktopFolderProject(bridge, 'New', request)).toEqual({
    kind: 'pending',
    projectId: 'p1',
  });
  expect(await createDesktopFolderProject(bridge, 'New', request)).toEqual({
    kind: 'created',
    projectId: 'p1',
    revision: 'r1',
    replayed: true,
  });
  expect(calls[0]).toEqual(calls[1]);
  expect((calls[0] as { channel: string }).channel).toBe('desktop.media.project.folder.create');
  expect(
    await createDesktopFolderProject(
      {
        invoke: async () => ({
          version: 1,
          kind: 'created',
          projectId: 'p1',
          revision: 'r1',
          replayed: true,
          cleanupWarning: true,
        }),
      },
      'New',
      request,
    ),
  ).toEqual({
    kind: 'created',
    projectId: 'p1',
    revision: 'r1',
    replayed: true,
    cleanupWarning: true,
  });
  expect(
    await createDesktopFolderProject(
      {
        invoke: async () => ({ version: 1, kind: 'error', code: 'changed', cleanupWarning: true }),
      },
      'New',
      request,
    ),
  ).toEqual({ kind: 'error', code: 'changed', cleanupWarning: true });
  expect(
    await closeDesktopFolderProject(
      { invoke: async () => ({ version: 1, kind: 'closed', projectId: 'p1' }) },
      'p1',
    ),
  ).toBe('closed');
});

describe('Desktop folder permanent deletion confirmation', () => {
  it('asks the host even for a tombstone and refuses to treat it as whole-folder deletion', async () => {
    const sent: unknown[] = [];
    const bridge = {
      async invoke(channel: string, payload?: unknown) {
        sent.push({ channel, payload });
        return { version: 1, projectId: 'folder', kind: 'folder-purge-unsupported' };
      },
    };
    await expect(confirmDesktopProjectPurge(bridge, 'folder', { kind: 'purged' })).rejects.toThrow(
      'No further deletion was performed.',
    );
    expect(sent).toEqual([
      {
        channel: 'desktop.media.project.head.purge',
        payload: {
          version: 1,
          projectId: 'folder',
          expectedRevision: null,
        },
      },
    ]);
  });
  it('confirms an exact legacy purge only with the current head and lifecycle generation', async () => {
    const sent: unknown[] = [];
    const bridge = {
      async invoke(channel: string, payload?: unknown) {
        sent.push({ channel, payload });
        return { version: 1, projectId: 'legacy', kind: 'purged' };
      },
    };
    await expect(
      confirmDesktopProjectPurge(bridge, 'legacy', {
        kind: 'found',
        state: 'trashed',
        revision: 'r1',
        generation: 1,
      }),
    ).resolves.toBeUndefined();
    expect(sent).toEqual([
      {
        channel: 'desktop.media.project.head.purge',
        payload: {
          version: 1,
          projectId: 'legacy',
          expectedRevision: 'r1',
          expectedLifecycleGeneration: 1,
        },
      },
    ]);
  });
  it('rejects wrong identity and stale lifecycle responses before cleanup', async () => {
    const wrong = { invoke: async () => ({ version: 1, projectId: 'other', kind: 'purged' }) };
    const stale = {
      invoke: async () => ({ version: 1, projectId: 'legacy', kind: 'stale-lifecycle' }),
    };
    await expect(confirmDesktopProjectPurge(wrong, 'legacy')).rejects.toThrow(
      'Could not confirm deletion',
    );
    await expect(confirmDesktopProjectPurge(stale, 'legacy')).rejects.toThrow(
      'Refresh the Library',
    );
  });
});
