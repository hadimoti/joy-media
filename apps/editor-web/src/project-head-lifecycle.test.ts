import { describe, expect, it } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectCatalogEntry } from './project-catalog.js';
import {
  ProjectHeadLifecycle,
  PROJECT_HEAD_BINDING_KEY_PREFIX,
  type ProjectHeadLifecycleClient,
} from './project-head-lifecycle.js';
import type {
  ProjectHeadDetailedOutcome,
  ProjectHeadDispatchGuard,
  ProjectHeadReadResult,
  ProjectHeadReceiptConfirmation,
  ProjectHeadReplayPreflight,
  ProjectHeadSaveResult,
  ProjectHeadWriteRequest,
} from './project-head-client.js';

function entry(id = 'catalog-1'): ProjectCatalogEntry {
  return {
    id,
    title: 'Campaign',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    timelineProjectId: `${id}-timeline`,
    visualProjectId: `${id}-visual`,
  };
}

function bundle(project: ProjectCatalogEntry, title: string): ProjectDocumentBundle {
  return {
    timeline: { ...emptySpikeProject(), id: project.timelineProjectId },
    visual: { ...createLegacyAnimationFixture(), id: project.visualProjectId, title },
    lookInstances: { id: project.timelineProjectId, schemaVersion: 1, instances: {} },
  };
}

function hash(document: ProjectDocumentBundle): Promise<string> {
  return Promise.resolve(
    document.visual.title === 'Initial'
      ? 'a'.repeat(64)
      : document.visual.title === 'Draft'
        ? 'b'.repeat(64)
        : document.visual.title === 'Remote'
          ? 'c'.repeat(64)
          : 'd'.repeat(64),
  );
}

function missing(projectId: string): ProjectHeadReadResult {
  return { kind: 'missing', projectId };
}

function found(
  projectId: string,
  revision: string,
  document: ProjectDocumentBundle,
): ProjectHeadReadResult {
  return { kind: 'found', projectId, revision, bundle: document };
}

function receipt(request: ProjectHeadWriteRequest, revision: string): ProjectHeadDetailedOutcome {
  return {
    request,
    result: {
      kind: 'saved',
      receipt: {
        projectId: request.projectId,
        baseRevision: request.expectedRevision,
        resultingRevision: revision,
      },
    },
  };
}

class MemoryStorage {
  readonly values = new Map<string, string>();
  failWrites = false;
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new Error('quota');
    this.values.set(key, value);
  }
}

class FakeClient implements ProjectHeadLifecycleClient {
  head: ProjectHeadReadResult = { kind: 'error', reason: 'transport' };
  pending: ProjectHeadDetailedOutcome = { result: { kind: 'nothing-pending' } };
  readonly events: string[] = [];
  readonly saves: Array<Parameters<ProjectHeadLifecycleClient['saveDetailed']>[0]> = [];
  saveResult: (
    input: Parameters<ProjectHeadLifecycleClient['saveDetailed']>[0],
  ) => Promise<ProjectHeadDetailedOutcome> = async (input) => {
    const request = this.request(input);
    return receipt(request, 'revision-1');
  };
  async get(projectId: string) {
    this.events.push('get');
    return this.head.kind === 'missing' || this.head.kind === 'found'
      ? { ...this.head, projectId }
      : this.head;
  }
  async saveDetailed(
    input: Parameters<ProjectHeadLifecycleClient['saveDetailed']>[0],
    shouldDispatch: ProjectHeadDispatchGuard = () => true,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
  ) {
    this.events.push('save');
    this.saves.push(input);
    const request = this.request(input);
    if (!shouldDispatch(request)) return { request, result: { kind: 'cancelled' as const } };
    const outcome = await this.saveResult(input);
    if (outcome.result.kind === 'saved' && confirmReceipt !== undefined) {
      try {
        if (!(await confirmReceipt(request, outcome.result.receipt)))
          return { request, result: { kind: 'pending' as const, reason: 'local-error' as const } };
      } catch {
        return { request, result: { kind: 'pending' as const, reason: 'local-error' as const } };
      }
    }
    return outcome;
  }
  async resumePendingWithRequest(
    _projectId: string,
    shouldDispatch: ProjectHeadDispatchGuard = () => true,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
    beforeReplay?: ProjectHeadReplayPreflight,
  ) {
    this.events.push('resume');
    if (
      this.pending.request !== undefined &&
      beforeReplay !== undefined &&
      !(await beforeReplay(this.pending.request))
    )
      return { request: this.pending.request, result: { kind: 'cancelled' as const } };
    if (this.pending.request !== undefined && !shouldDispatch(this.pending.request))
      return { request: this.pending.request, result: { kind: 'cancelled' as const } };
    if (
      this.pending.result.kind === 'saved' &&
      this.pending.request !== undefined &&
      confirmReceipt !== undefined
    ) {
      try {
        if (!(await confirmReceipt(this.pending.request, this.pending.result.receipt)))
          return {
            request: this.pending.request,
            result: { kind: 'pending' as const, reason: 'local-error' as const },
          };
      } catch {
        return {
          request: this.pending.request,
          result: { kind: 'pending' as const, reason: 'local-error' as const },
        };
      }
    }
    return this.pending;
  }
  request(
    input: Parameters<ProjectHeadLifecycleClient['saveDetailed']>[0],
  ): ProjectHeadWriteRequest {
    return {
      version: 1,
      projectId: input.projectId,
      requestKey: 'request-1',
      expectedRevision: input.expectedRevision,
      policyDigest: input.policyDigest,
      operationDigest: input.operationDigest,
      bundle: input.bundle,
    };
  }
}

function lifecycle(
  client: FakeClient,
  storage = new MemoryStorage(),
  canPromoteLegacy?: (entry: ProjectCatalogEntry, bundle: ProjectDocumentBundle) => boolean,
) {
  return {
    storage,
    controller: new ProjectHeadLifecycle({
      client,
      storage,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
      hashBundle: hash,
      ...(canPromoteLegacy === undefined ? {} : { canPromoteLegacy }),
    }),
  };
}

describe('DesktopProjectHeadLifecycle', () => {
  it('checks the live draft against its confirmed revision without saving or advancing the witness', async () => {
    const project = entry();
    const initial = bundle(project, 'Initial');
    const dirty = bundle(project, 'Draft');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-1', initial);
    const { controller, storage } = lifecycle(client);
    await controller.open(project, () => initial);
    const key = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`;
    const witness = storage.getItem(key);
    await expect(
      controller.matchesConfirmedDraft(
        'revision-1',
        () => initial,
        () => true,
      ),
    ).resolves.toBe(true);
    await expect(
      controller.matchesConfirmedDraft(
        'revision-2',
        () => initial,
        () => true,
      ),
    ).resolves.toBe(false);
    await expect(
      controller.matchesConfirmedDraft(
        'revision-1',
        () => dirty,
        () => true,
      ),
    ).resolves.toBe(false);
    let live = initial;
    const check = controller.matchesConfirmedDraft(
      'revision-1',
      () => live,
      () => true,
    );
    live = dirty;
    await expect(check).resolves.toBe(false);
    expect(storage.getItem(key)).toBe(witness);
    expect(client.saves).toHaveLength(0);
  });

  it('detects an external revision without changing the witness or dirty local bundle, then opens recovery', async () => {
    const project = entry();
    const initial = bundle(project, 'Initial');
    const dirty = bundle(project, 'Draft');
    const remote = bundle(project, 'Remote');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-1', initial);
    const { controller, storage } = lifecycle(client);
    await controller.open(project, () => initial);
    const key = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`;
    const witness = storage.getItem(key);
    expect(await controller.hasExternalRevision(() => true)).toBe(false);
    client.head = found(project.id, 'revision-2', remote);
    expect(await controller.hasExternalRevision(() => true)).toBe(true);
    expect(storage.getItem(key)).toBe(witness);
    expect(client.saves).toHaveLength(0);
    await expect(controller.open(project, () => dirty)).resolves.toMatchObject({
      kind: 'conflict',
      headRevision: 'revision-2',
      headBundle: remote,
      localBundle: dirty,
    });
    expect(storage.getItem(key)).toBe(witness);
  });

  it('promotes a missing head with explicit null CAS and stores only a bounded witness', async () => {
    const project = entry();
    const local = bundle(project, 'Initial');
    const client = new FakeClient();
    client.head = missing(project.id);
    const { controller, storage } = lifecycle(client);
    const result = await controller.open(project, () => local);
    expect(result).toEqual({ kind: 'promoted', projectId: project.id, revision: 'revision-1' });
    expect(client.events).toEqual(['resume', 'get', 'save']);
    expect(client.saves[0]).toMatchObject({
      projectId: project.id,
      expectedRevision: null,
      bundle: local,
    });
    const marker = storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`)!;
    expect(marker.length).toBeLessThan(1024);
    expect(marker).not.toContain('Initial');
    expect(JSON.parse(marker)).toEqual({
      version: 1,
      projectId: project.id,
      revision: 'revision-1',
      bundleSha256: 'a'.repeat(64),
    });
  });

  it('binds an existing native head when its complete bundle matches local logs', async () => {
    const project = entry();
    const local = bundle(project, 'Initial');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-2', local);
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => local)).resolves.toMatchObject({
      kind: 'bound',
      projectId: project.id,
      revision: 'revision-2',
      bundle: local,
    });
    expect(client.saves).toHaveLength(0);
  });

  it('uses canonical JSON for witness comparison when equivalent bundle key order differs', async () => {
    const project = entry();
    const nativeBundle = bundle(project, 'Initial');
    const localBundle = reverseObjectKeys(nativeBundle) as ProjectDocumentBundle;
    const client = new FakeClient();
    client.head = found(project.id, 'revision-canonical', nativeBundle);
    const storage = new MemoryStorage();
    const controller = new ProjectHeadLifecycle({
      client,
      storage,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    await expect(controller.open(project, () => localBundle)).resolves.toMatchObject({
      kind: 'bound',
      revision: 'revision-canonical',
      localState: 'matched',
    });
    await expect(controller.save(localBundle, () => true)).resolves.toEqual({
      kind: 'saved',
      revision: 'revision-canonical',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('keeps the small binding witness across controller restart', async () => {
    const project = entry();
    const local = bundle(project, 'Initial');
    const storage = new MemoryStorage();
    const firstClient = new FakeClient();
    firstClient.head = found(project.id, 'revision-restart', local);
    const first = lifecycle(firstClient, storage).controller;
    await first.open(project, () => local);
    first.cancel();

    const reopenedClient = new FakeClient();
    reopenedClient.head = found(project.id, 'revision-restart', local);
    const reopened = lifecycle(reopenedClient, storage).controller;
    await expect(reopened.open(project, () => local)).resolves.toMatchObject({
      kind: 'bound',
      revision: 'revision-restart',
      localState: 'matched',
    });
    expect(reopenedClient.saves).toHaveLength(0);
  });

  it('treats the mount-time save of the already-confirmed bundle as a no-op', async () => {
    const project = entry();
    const local = bundle(project, 'Initial');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-1', local);
    const { controller } = lifecycle(client);
    await controller.open(project, () => local);
    await expect(controller.save(local, () => true)).resolves.toEqual({
      kind: 'saved',
      revision: 'revision-1',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('keeps newer local logs as a draft at the same confirmed revision', async () => {
    const project = entry();
    const committed = bundle(project, 'Initial');
    const localDraft = bundle(project, 'Draft');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-2', committed);
    const storage = new MemoryStorage();
    storage.setItem(
      `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`,
      JSON.stringify({
        version: 1,
        projectId: project.id,
        revision: 'revision-2',
        bundleSha256: 'a'.repeat(64),
      }),
    );
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => localDraft)).resolves.toMatchObject({
      kind: 'local-draft',
      projectId: project.id,
      baseRevision: 'revision-2',
      headRevision: 'revision-2',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('returns both bundles when a different external head conflicts with local logs', async () => {
    const project = entry();
    const local = bundle(project, 'Draft');
    const remote = bundle(project, 'Remote');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-external', remote);
    const storage = new MemoryStorage();
    storage.setItem(
      `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`,
      JSON.stringify({
        version: 1,
        projectId: project.id,
        revision: 'revision-old',
        bundleSha256: 'a'.repeat(64),
      }),
    );
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => local)).resolves.toEqual({
      kind: 'conflict',
      projectId: project.id,
      headRevision: 'revision-external',
      headBundle: remote,
      localBundle: local,
    });
    expect(client.saves).toHaveLength(0);
  });

  it('reports native-newer for an unchanged local copy of the witnessed prior head', async () => {
    const project = entry();
    const prior = bundle(project, 'Initial');
    const newerHead = bundle(project, 'Remote');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-newer', newerHead);
    const storage = new MemoryStorage();
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`;
    const witness = JSON.stringify({
      version: 1,
      projectId: project.id,
      revision: 'revision-prior',
      bundleSha256: 'a'.repeat(64),
    });
    storage.setItem(witnessKey, witness);
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => prior)).resolves.toEqual({
      kind: 'native-newer',
      projectId: project.id,
      previousRevision: 'revision-prior',
      headRevision: 'revision-newer',
      headBundle: newerHead,
      localBundle: prior,
    });
    expect(storage.getItem(witnessKey)).toBe(witness);
    expect(client.saves).toHaveLength(0);
    await expect(controller.save(newerHead, () => true)).resolves.toEqual({
      kind: 'blocked',
      reason: 'not-open',
    });
  });

  it('replays an accepted pending request before resolving a newer local draft', async () => {
    const project = entry();
    const committed = bundle(project, 'Initial');
    const localDraft = bundle(project, 'Draft');
    const client = new FakeClient();
    const pendingRequest = client.request({
      projectId: project.id,
      expectedRevision: null,
      bundle: committed,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    client.pending = receipt(pendingRequest, 'revision-1');
    client.head = found(project.id, 'revision-1', committed);
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => localDraft)).resolves.toMatchObject({
      kind: 'local-draft',
      baseRevision: 'revision-1',
      headRevision: 'revision-1',
    });
    expect(client.events).toEqual(['resume', 'get', 'get']);
  });

  it('does not replay an uncommitted null-base request after legacy authority changes', async () => {
    const project = entry();
    const staged = bundle(project, 'Staged first version');
    const currentLegacy = bundle(project, 'Newer legacy version');
    const client = new FakeClient();
    const request = client.request({
      projectId: project.id,
      expectedRevision: null,
      bundle: staged,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    client.pending = { request, result: { kind: 'pending', reason: 'transport' } };
    client.head = missing(project.id);
    const approved: ProjectDocumentBundle[] = [];
    const { controller } = lifecycle(client, new MemoryStorage(), (_entry, candidate) => {
      approved.push(candidate);
      return JSON.stringify(candidate) === JSON.stringify(currentLegacy);
    });
    await expect(controller.open(project, () => currentLegacy)).resolves.toEqual({
      kind: 'legacy-recovery',
      projectId: project.id,
      reason: 'legacy-authority-unconfirmed',
    });
    expect(approved).toEqual([staged]);
    expect(client.events).toEqual(['resume', 'get']);
    expect(client.pending.request).toEqual(request);
    expect(client.saves).toHaveLength(0);
  });

  it('opens both current and local recovery payloads after a pending CAS becomes stale', async () => {
    const project = entry();
    const staged = bundle(project, 'Staged');
    const latestLocal = bundle(project, 'Latest local');
    const currentHead = bundle(project, 'Remote');
    const client = new FakeClient();
    const pendingRequest = client.request({
      projectId: project.id,
      expectedRevision: 'revision-old',
      bundle: staged,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    client.pending = {
      request: pendingRequest,
      result: { kind: 'stale', currentRevision: 'revision-remote' },
    };
    client.head = found(project.id, 'revision-remote', currentHead);
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => latestLocal)).resolves.toEqual({
      kind: 'conflict',
      projectId: project.id,
      headRevision: 'revision-remote',
      headBundle: currentHead,
      localBundle: latestLocal,
    });
    expect(client.events).toEqual(['resume', 'get']);
  });

  it('uses the exact staged bundle as recovery when newer legacy logs are unavailable', async () => {
    const project = entry();
    const staged = bundle(project, 'Staged');
    const currentHead = bundle(project, 'Remote');
    const client = new FakeClient();
    const pendingRequest = client.request({
      projectId: project.id,
      expectedRevision: 'revision-old',
      bundle: staged,
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    client.pending = {
      request: pendingRequest,
      result: { kind: 'stale', currentRevision: 'revision-remote' },
    };
    client.head = found(project.id, 'revision-remote', currentHead);
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => undefined)).resolves.toMatchObject({
      kind: 'conflict',
      headBundle: currentHead,
      localBundle: staged,
    });
  });

  it('recovers a native head when the legacy bundle is corrupt or unavailable', async () => {
    const project = entry();
    const remote = bundle(project, 'Remote');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-4', remote);
    const { controller } = lifecycle(client);
    await expect(
      controller.open(project, () => {
        throw new Error('legacy logs corrupt');
      }),
    ).resolves.toMatchObject({
      kind: 'bound',
      revision: 'revision-4',
      bundle: remote,
      localState: 'unavailable',
    });
  });

  it('reports legacy recovery when the head is missing and local logs cannot hydrate', async () => {
    const project = entry();
    const client = new FakeClient();
    client.head = missing(project.id);
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => undefined)).resolves.toEqual({
      kind: 'legacy-recovery',
      projectId: project.id,
      reason: 'local-unavailable',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('does not promote a missing native head when a prior witness exists', async () => {
    const project = entry();
    const local = bundle(project, 'Draft');
    const client = new FakeClient();
    client.head = missing(project.id);
    const storage = new MemoryStorage();
    storage.setItem(
      `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`,
      JSON.stringify({
        version: 1,
        projectId: project.id,
        revision: 'revision-previous',
        bundleSha256: 'a'.repeat(64),
      }),
    );
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => local)).resolves.toMatchObject({
      kind: 'legacy-recovery',
      reason: 'head-missing-with-witness',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('does not promote a missing head when its witness is unreadable', async () => {
    const project = entry();
    const client = new FakeClient();
    client.head = missing(project.id);
    const storage = new MemoryStorage();
    storage.setItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`, '{broken');
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => bundle(project, 'Initial'))).resolves.toMatchObject(
      {
        kind: 'legacy-recovery',
        reason: 'head-missing-with-witness',
      },
    );
    expect(client.saves).toHaveLength(0);
  });

  it('refuses to replay a staged request from another trusted scope', async () => {
    const project = entry();
    const client = new FakeClient();
    const staged = client.request({
      projectId: project.id,
      expectedRevision: null,
      bundle: bundle(project, 'Staged'),
      policyDigest: 'policy-v1',
      operationDigest: 'editor-save-v1',
    });
    client.pending = receipt({ ...staged, policyDigest: 'unexpected-policy' }, 'saved-revision');
    client.head = found(project.id, 'saved-revision', bundle(project, 'Staged'));
    const { controller } = lifecycle(client);
    await expect(controller.open(project, () => bundle(project, 'Staged'))).resolves.toMatchObject({
      kind: 'error',
      reason: 'invalid-head',
    });
    expect(client.events).toEqual(['resume']);
    expect(client.saves).toHaveLength(0);
  });

  it('fails closed when same-revision witness digest disagrees with native head', async () => {
    const project = entry();
    const local = bundle(project, 'Draft');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-2', bundle(project, 'Initial'));
    const storage = new MemoryStorage();
    storage.setItem(
      `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`,
      JSON.stringify({
        version: 1,
        projectId: project.id,
        revision: 'revision-2',
        bundleSha256: 'd'.repeat(64),
      }),
    );
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => local)).resolves.toMatchObject({
      kind: 'conflict',
      headRevision: 'revision-2',
      headBundle: bundle(project, 'Initial'),
      localBundle: local,
    });
    expect(client.saves).toHaveLength(0);
  });

  it('does not null-promote when the legacy authority callback declines', async () => {
    const project = entry();
    const local = bundle(project, 'Initial');
    const client = new FakeClient();
    client.head = missing(project.id);
    const { controller } = lifecycle(client, new MemoryStorage(), () => false);
    await expect(
      controller.open(
        project,
        () => local,
        () => true,
      ),
    ).resolves.toMatchObject({ kind: 'legacy-recovery', reason: 'legacy-authority-unconfirmed' });
    expect(client.saves).toHaveLength(0);
  });

  it('retains pending receipt when durable witness confirmation fails', async () => {
    const project = entry();
    const client = new FakeClient();
    client.head = missing(project.id);
    const storage = new MemoryStorage();
    storage.failWrites = true;
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => bundle(project, 'Initial'))).resolves.toMatchObject(
      {
        kind: 'pending',
        result: { kind: 'pending', reason: 'local-error' },
      },
    );
    expect(storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`)).toBeNull();
  });

  it('ignores a corrupt witness and refuses to overwrite a different native head', async () => {
    const project = entry();
    const local = bundle(project, 'Draft');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-remote', bundle(project, 'Remote'));
    const storage = new MemoryStorage();
    storage.setItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`, '{corrupt');
    const { controller } = lifecycle(client, storage);
    await expect(controller.open(project, () => local)).resolves.toMatchObject({
      kind: 'conflict',
      headRevision: 'revision-remote',
    });
    expect(client.saves).toHaveLength(0);
  });

  it('does not activate a stale open after another catalog project becomes active', async () => {
    const projectA = entry('catalog-a');
    const projectB = entry('catalog-b');
    const client = new FakeClient();
    let release!: (value: ProjectHeadReadResult) => void;
    const delayedA = new Promise<ProjectHeadReadResult>((resolve) => {
      release = resolve;
    });
    client.head = missing(projectB.id);
    const originalGet = client.get.bind(client);
    client.get = async (projectId) =>
      projectId === projectA.id ? delayedA : originalGet(projectId);
    const { controller } = lifecycle(client);
    const openingA = controller.open(projectA, () => bundle(projectA, 'Initial'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const openingB = controller.open(projectB, () => bundle(projectB, 'Initial'));
    release(missing(projectA.id));
    await expect(openingA).resolves.toMatchObject({ kind: 'cancelled' });
    await expect(openingB).resolves.toMatchObject({ kind: 'promoted', projectId: projectB.id });
    expect(client.saves.at(-1)?.projectId).toBe(projectB.id);
  });

  it('checks writer ownership before promotion and again before accepting its late receipt', async () => {
    const project = entry();
    const client = new FakeClient();
    client.head = missing(project.id);
    const { controller, storage } = lifecycle(client);
    await expect(
      controller.open(
        project,
        () => bundle(project, 'Initial'),
        () => false,
      ),
    ).resolves.toMatchObject({
      kind: 'cancelled',
    });
    expect(client.saves).toHaveLength(0);

    let writerCurrent = true;
    client.saveResult = async (input) => {
      writerCurrent = false;
      return receipt(client.request(input), 'late-revision');
    };
    await expect(
      controller.open(
        project,
        () => bundle(project, 'Initial'),
        () => writerCurrent,
      ),
    ).resolves.toMatchObject({
      kind: 'cancelled',
    });
    expect(storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`)).toBeNull();
  });

  it('saves against the current base and retains the confirmed witness on stale CAS', async () => {
    const project = entry();
    const committed = bundle(project, 'Initial');
    const client = new FakeClient();
    client.head = found(project.id, 'revision-1', committed);
    const { controller, storage } = lifecycle(client);
    await controller.open(project, () => committed);
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${project.id}`;
    const previousWitness = storage.getItem(witnessKey);
    client.saveResult = async (input) => ({
      request: client.request(input),
      result: { kind: 'stale', currentRevision: 'revision-remote' },
    });
    await expect(controller.save(bundle(project, 'Draft'), () => true)).resolves.toEqual({
      kind: 'stale',
      currentRevision: 'revision-remote',
    });
    expect(client.saves.at(-1)?.expectedRevision).toBe('revision-1');
    expect(storage.getItem(witnessKey)).toBe(previousWitness);
  });
});

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, item]) => [key, reverseObjectKeys(item)]),
  );
}
