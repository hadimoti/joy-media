import { describe, expect, it, vi } from 'vitest';
import {
  NATIVE_PACKAGE_IMPORT_CHANNEL,
  createPackageBindingFence,
  assertPackageCatalogReadable,
  insertPackageCatalogProject,
  recoverExactPackageDraftPointer,
  IndexedDbPackagePendingStore,
  matchesPackageHead,
  parsePendingPackageImport,
  runNativePackageImport,
  packageImportFailureMessage,
  supportsNativePackageImport,
  type PackageSummary,
  type PendingPackageImport,
  type PackageImportOptions,
  type PackagePendingStore,
} from './native-folder-package-import-client.js';
import { createBlankProjectDocuments } from './project-factory.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  acquireProjectWriter,
  type OriginWriterLockManager,
  type ProjectWriterHandle,
  type ProjectWriterStorage,
} from './project-writer.js';
import { PROJECT_CATALOG_KEY, type ProjectCatalogEntry } from './project-catalog.js';
import {
  adoptNativeEditorSessionDraft,
  loadAdoptedNativeEditorSessionDraft,
  adoptedNativeDraftPointerKey,
  ADOPTED_NATIVE_DRAFT_DATA_PREFIX,
} from './native-editor-draft-adoption.js';

const summary: PackageSummary = {
  projectId: 'destination-1',
  requestKey: 'request-1',
  contentDigest: 'a'.repeat(64),
  title: 'Test package',
  media: { embedded: 2, missing: 1, verifiedBytes: 331990 },
  documents: { compositions: 1, assets: 3, graph: true, artifacts: true, lookInstances: 1 },
};
const id = {
  projectId: summary.projectId,
  requestKey: summary.requestKey,
  contentDigest: summary.contentDigest,
};
const token = 'b'.repeat(48);
const prepared = { version: 1, kind: 'prepared', token, ...summary };
const confirmed = {
  version: 1,
  kind: 'confirmed',
  ...summary,
  baseRevision: null,
  revision: 'revision-1',
  replayed: false,
};
const released = { version: 1, kind: 'released', ...id };
const adoption = { revision: confirmed.revision, bundleDigest: 'c'.repeat(64) };
const pendingRecord: PendingPackageImport = { version: 1, summary };
const refusal = (code: string) => ({ version: 1, kind: 'refused', code });
const canceled = {
  version: 1,
  kind: 'canceled',
  projectId: id.projectId,
  requestKey: id.requestKey,
};

function harness(initial?: PendingPackageImport) {
  let pending = initial;
  let owner = true,
    navigation = true;
  const calls: Record<string, unknown>[] = [];
  const events: string[] = [];
  const responses: Record<string, unknown> = {
    prepare: prepared,
    apply: confirmed,
    acknowledge: released,
    cancel: canceled,
  };
  const store: PackagePendingStore = {
    read: vi.fn(async () => pending),
    compareAndSet: vi.fn(async (before, after, current) => {
      if (!current() || JSON.stringify(before) !== JSON.stringify(pending)) return false;
      pending = after;
      events.push(after === undefined ? 'clear' : after.adopted ? 'success' : 'stage');
      return true;
    }),
  };
  const bridge = {
    channels: [NATIVE_PACKAGE_IMPORT_CHANNEL],
    invoke: vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe(NATIVE_PACKAGE_IMPORT_CHANNEL);
      const req = payload as Record<string, unknown>;
      calls.push(req);
      events.push(String(req.action));
      const response = responses[String(req.action)];
      if (response instanceof Error) throw response;
      return typeof response === 'function' ? response() : response;
    }),
  };
  let nextId = 0;
  const options: PackageImportOptions = {
    bridge,
    store,
    current: () => owner,
    canProceed: () => navigation,
    allocateId: vi.fn(() => [id.projectId, id.requestKey][nextId++]!),
    approve: vi.fn(async () => true),
    adopt: vi.fn(async () => {
      events.push('adopt');
      return adoption;
    }),
    verifyAdoption: vi.fn(async () => () => true),
    changed: vi.fn(),
  };
  return {
    options,
    store,
    bridge,
    calls,
    events,
    responses,
    pending: () => pending,
    revoke: () => {
      owner = false;
    },
    blockNavigation: () => {
      navigation = false;
    },
  };
}
describe('native folder package import consumer', () => {
  it('stages exact identity durably before apply, adopts before acknowledgement and clears only after release', async () => {
    const h = harness();
    expect(await runNativePackageImport(h.options)).toEqual({
      kind: 'complete',
      confirmation: { ...summary, revision: 'revision-1', replayed: false },
    });
    expect(h.events).toEqual([
      'prepare',
      'stage',
      'apply',
      'adopt',
      'success',
      'acknowledge',
      'clear',
    ]);
    expect(h.calls).toEqual([
      { version: 1, action: 'prepare', projectId: id.projectId, requestKey: id.requestKey },
      { version: 1, action: 'apply', ...id, token },
      { version: 1, action: 'acknowledge', ...id, token, revision: 'revision-1' },
    ]);
    expect(h.options.approve).toHaveBeenCalledWith(summary, false);
    expect(h.pending()).toBeUndefined();
  });
  it('distinguishes absence of capability and never sends a request', async () => {
    const h = harness();
    const bridge = { ...h.bridge, channels: [] };
    expect(supportsNativePackageImport(undefined)).toBe(false);
    expect(supportsNativePackageImport(bridge)).toBe(false);
    expect(await runNativePackageImport({ ...h.options, bridge })).toEqual({
      kind: 'refused',
      code: 'OWNER_OR_CAPABILITY_UNAVAILABLE',
    });
    expect(h.calls).toEqual([]);
  });
  it('retains missing media and an affirmative cleanup warning', async () => {
    const h = harness();
    h.responses.apply = { ...confirmed, cleanupWarning: true };
    const result = await runNativePackageImport(h.options);
    expect(result.kind).toBe('complete');
    if (result.kind === 'complete') {
      expect(result.confirmation.media.missing).toBe(1);
      expect(result.confirmation.cleanupWarning).toBe(true);
    }
  });
  it('cancels a native picker before staging or adopting', async () => {
    const h = harness();
    h.responses.prepare = canceled;
    expect(await runNativePackageImport(h.options)).toEqual({ kind: 'canceled' });
    expect(h.events).toEqual(['prepare']);
  });
  it('cancels a fresh selection if approval is declined', async () => {
    const h = harness();
    expect(await runNativePackageImport({ ...h.options, approve: async () => false })).toEqual({
      kind: 'canceled',
    });
    expect(h.events).toEqual(['prepare', 'cancel']);
    expect(h.pending()).toBeUndefined();
  });
  it.each([
    { ...prepared, extra: 1 },
    { ...prepared, projectId: 'wrong' },
    { ...prepared, contentDigest: 'not-a-digest' },
    { ...prepared, token: 'bad' },
    { ...prepared, media: { ...summary.media, embedded: 10001 } },
    { ...prepared, media: { ...summary.media, verifiedBytes: 134217729 } },
    { ...prepared, documents: { ...summary.documents, graph: 'yes' } },
    { ...prepared, documents: { ...summary.documents, assets: 4 } },
  ])('rejects malformed preparation before apply %#', async (value) => {
    const h = harness();
    h.responses.prepare = value;
    expect(await runNativePackageImport(h.options)).toEqual({
      kind: 'refused',
      code: 'INVALID_PREPARE_RECEIPT',
    });
    expect(h.events).toEqual(['prepare']);
  });
  it('does not apply when durable CAS is refused', async () => {
    const h = harness();
    h.store.compareAndSet = vi.fn(async () => false);
    expect(await runNativePackageImport(h.options)).toEqual({
      kind: 'pending',
      code: 'PENDING_STAGE_UNCONFIRMED',
    });
    expect(h.events).toEqual(['prepare']);
  });
  it('does not apply if durable readback is different', async () => {
    const h = harness();
    h.store.compareAndSet = vi.fn(async () => true);
    expect(await runNativePackageImport(h.options)).toEqual({
      kind: 'pending',
      code: 'PENDING_STAGE_UNCONFIRMED',
    });
    expect(h.events).toEqual(['prepare']);
  });
  it.each(['prepare', 'apply'] as const)(
    'refuses an oversized Desktop bundle at %s without adopting or retaining a fresh identity',
    async (action) => {
      const h = harness();
      h.responses[action] = refusal('PROJECT_PACKAGE_ADOPTION_LIMIT');
      const result = await runNativePackageImport(h.options);
      expect(result).toEqual({ kind: 'refused', code: 'PROJECT_PACKAGE_ADOPTION_LIMIT' });
      expect(h.pending()).toBeUndefined();
      expect(h.options.adopt).not.toHaveBeenCalled();
      expect(h.events).toEqual(
        action === 'prepare' ? ['prepare'] : ['prepare', 'stage', 'apply', 'clear'],
      );
      if (result.kind === 'refused') {
        expect(packageImportFailureMessage(result)).toContain('4,128,768');
        expect(packageImportFailureMessage(result)).toContain('Reduce or split');
      }
    },
  );
  it.each(['prepare', 'apply'] as const)(
    'keeps the exact prior uncertain identity on adoption-limit refusal at %s',
    async (action) => {
      const h = harness(pendingRecord);
      h.responses[action] = refusal('PROJECT_PACKAGE_ADOPTION_LIMIT');
      const result = await runNativePackageImport(h.options);
      expect(result).toEqual({ kind: 'pending', code: 'PROJECT_PACKAGE_ADOPTION_LIMIT' });
      expect(h.pending()).toEqual(pendingRecord);
      expect(h.options.allocateId).not.toHaveBeenCalled();
      expect(h.options.adopt).not.toHaveBeenCalled();
      expect(h.events).not.toContain('clear');
      if (result.kind === 'pending') {
        expect(packageImportFailureMessage(result)).toContain(
          'Preserve the original package and exact project ID',
        );
        expect(packageImportFailureMessage(result)).toContain('manual recovery');
      }
    },
  );
  it('clears only a first exact definitive refusal', async () => {
    const h = harness();
    h.responses.apply = refusal('PROJECT_PACKAGE_FILE_CHANGED');
    expect(await runNativePackageImport(h.options)).toEqual({
      kind: 'refused',
      code: 'PROJECT_PACKAGE_FILE_CHANGED',
    });
    expect(h.events).toEqual(['prepare', 'stage', 'apply', 'clear']);
    expect(h.pending()).toBeUndefined();
  });
  it.each([
    refusal('SOME_NEW_CODE'),
    { ...refusal('PROJECT_PACKAGE_FILE_CHANGED'), extra: true },
    { version: 1, kind: 'pending', ...id, code: 'PUBLICATION_UNCONFIRMED' },
    new Error('lost reply'),
    { ...confirmed, projectId: 'wrong' },
    { ...confirmed, requestKey: 'wrong' },
    { ...confirmed, contentDigest: 'f'.repeat(64) },
    { ...confirmed, title: 'other' },
    { ...confirmed, baseRevision: 'prior' },
    { ...confirmed, revision: '' },
    { ...confirmed, replayed: 1 },
    { ...confirmed, cleanupWarning: false },
    { ...confirmed, cleanupWarning: null },
    { ...confirmed, extra: true },
    { ...confirmed, documents: { ...summary.documents, lookInstances: 2 } },
  ])('retains exact pending for uncertain or invalid apply %#', async (value) => {
    const h = harness();
    h.responses.apply = value;
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual(pendingRecord);
    expect(h.events).toEqual(['prepare', 'stage', 'apply']);
    expect(h.options.adopt).not.toHaveBeenCalled();
  });
  it.each([
    canceled,
    refusal('PROJECT_PACKAGE_DIGEST_MISMATCH'),
    { ...prepared, contentDigest: 'f'.repeat(64) },
  ])('pins recovery identity when reselect is canceled, denied or different %#', async (value) => {
    const h = harness(pendingRecord);
    h.responses.prepare = value;
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.options.allocateId).not.toHaveBeenCalled();
    expect(h.calls).toEqual([
      {
        version: 1,
        action: 'prepare',
        projectId: id.projectId,
        requestKey: id.requestKey,
        expectedPackageDigest: id.contentDigest,
      },
    ]);
    expect(h.pending()).toEqual(pendingRecord);
  });
  it('never clears an already uncertain identity on subsequent refusal', async () => {
    const h = harness(pendingRecord);
    h.responses.apply = refusal('PROJECT_PACKAGE_FILE_CHANGED');
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual(pendingRecord);
    expect(h.events).toEqual(['prepare', 'apply']);
    expect(h.options.allocateId).not.toHaveBeenCalled();
  });
  it('replays the same request after restart and never allocates another ID', async () => {
    const h = harness(pendingRecord);
    h.responses.apply = { ...confirmed, replayed: true };
    expect((await runNativePackageImport(h.options)).kind).toBe('complete');
    expect(h.options.allocateId).not.toHaveBeenCalled();
    expect(h.options.approve).toHaveBeenCalledWith(summary, true);
    expect(h.events).toEqual(['prepare', 'apply', 'adopt', 'success', 'acknowledge', 'clear']);
  });
  it('never acknowledges a confirmed result if local adoption fails', async () => {
    const h = harness();
    expect(
      (
        await runNativePackageImport({
          ...h.options,
          adopt: async () => {
            throw Error('local draft unavailable');
          },
        })
      ).kind,
    ).toBe('pending');
    expect(h.pending()).toEqual(pendingRecord);
    expect(h.events).toEqual(['prepare', 'stage', 'apply']);
  });
  it('recovers lost acknowledgement using prior durable success, exact revision and no new ID', async () => {
    const h = harness();
    h.responses.acknowledge = new Error('lost ack');
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
    const next = harness(h.pending());
    next.responses.apply = { ...confirmed, replayed: true };
    expect((await runNativePackageImport(next.options)).kind).toBe('complete');
    expect(next.options.adopt).toHaveBeenCalledWith(
      { ...summary, revision: 'revision-1', replayed: true },
      adoption,
    );
    expect(next.options.allocateId).not.toHaveBeenCalled();
  });
  it.each([
    { ...released, requestKey: 'wrong' },
    { ...released, extra: 1 },
    refusal('RECONCILIATION_REQUIRED'),
  ])('keeps success and pending if release is not exact %#', async (value) => {
    const h = harness();
    h.responses.acknowledge = value;
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
  });
  it('rechecks authoritative adoption only after release, before retiring pending', async () => {
    const h = harness();
    const verifyAdoption = vi.fn(async () => {
      expect(h.events).toEqual(['prepare', 'stage', 'apply', 'adopt', 'success', 'acknowledge']);
      expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
      return () => true;
    });
    expect((await runNativePackageImport({ ...h.options, verifyAdoption })).kind).toBe('complete');
    expect(verifyAdoption).toHaveBeenCalledWith(
      { ...summary, revision: 'revision-1', replayed: false },
      adoption,
    );
    expect(h.events.at(-1)).toBe('clear');
  });
  it.each(['changed', 'unavailable', 'revoked', 'navigation'] as const)(
    'retains the exact success and pending identity after a released acknowledgement if verification is %s',
    async (reason) => {
      const h = harness();
      const verifyAdoption = vi.fn(async () => {
        expect(h.events.at(-1)).toBe('acknowledge');
        if (reason === 'unavailable') throw Error('authoritative read unavailable');
        if (reason === 'revoked') h.revoke();
        if (reason === 'navigation') h.blockNavigation();
        return reason === 'changed' ? (false as const) : () => true;
      });
      expect((await runNativePackageImport({ ...h.options, verifyAdoption })).kind).toBe('pending');
      expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
      expect(h.events).not.toContain('clear');
    },
  );
  it('checks the live verification fence inside the final compare-and-set', async () => {
    const h = harness();
    let exact = true;
    const compare = h.store.compareAndSet;
    h.store.compareAndSet = vi.fn(async (before, after, current) => {
      if (before?.adopted && after === undefined) exact = false;
      return compare(before, after, current);
    });
    const result = await runNativePackageImport({
      ...h.options,
      verifyAdoption: async () => () => exact,
    });
    expect(result.kind).toBe('pending');
    expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
    expect(h.events).not.toContain('clear');
    expect(h.options.changed).not.toHaveBeenCalledWith(undefined);
  });
  it('restores the exact adopted pending record if a conflict arrives after committed delete', async () => {
    const h = harness();
    let exact = true;
    const compare = h.store.compareAndSet;
    h.store.compareAndSet = vi.fn(async (before, after, current) => {
      const changed = await compare(before, after, current);
      if (changed && before?.adopted && after === undefined) exact = false;
      return changed;
    });
    const result = await runNativePackageImport({
      ...h.options,
      verifyAdoption: async () => () => exact,
    });
    expect(result.kind).toBe('pending');
    expect(h.pending()).toEqual({ ...pendingRecord, adopted: adoption });
    expect(h.events).toContain('clear');
    expect(h.events.at(-1)).toBe('success');
    expect(h.options.changed).not.toHaveBeenCalledWith(undefined);
  });
  it('refuses a changed creation revision on recovery of an adopted result', async () => {
    const h = harness({ ...pendingRecord, adopted: adoption });
    h.responses.apply = { ...confirmed, revision: 'later-revision', replayed: true };
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.options.adopt).not.toHaveBeenCalled();
  });
  it('keeps prior success if adoption returns a different digest', async () => {
    const h = harness({ ...pendingRecord, adopted: adoption });
    expect(
      (
        await runNativePackageImport({
          ...h.options,
          adopt: async () => ({ ...adoption, bundleDigest: 'd'.repeat(64) }),
        })
      ).kind,
    ).toBe('pending');
    expect(h.events).toEqual(['prepare', 'apply']);
  });
  it('does not apply after writer revocation while selection approval is pending', async () => {
    const h = harness();
    await runNativePackageImport({
      ...h.options,
      approve: async () => {
        h.revoke();
        return true;
      },
    });
    expect(h.events).toEqual(['prepare']);
  });
  it('retains exact pending when owner is revoked during apply', async () => {
    const h = harness();
    h.responses.apply = () => {
      h.revoke();
      return confirmed;
    };
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual(pendingRecord);
    expect(h.events).toEqual(['prepare', 'stage', 'apply']);
  });
  it('retains exact pending when navigation becomes unsafe after apply', async () => {
    const h = harness();
    h.responses.apply = () => {
      h.blockNavigation();
      return confirmed;
    };
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.pending()).toEqual(pendingRecord);
    expect(h.events).toEqual(['prepare', 'stage', 'apply']);
  });
  it('blocks acknowledgement if writer revokes during adoption', async () => {
    const h = harness();
    expect(
      (
        await runNativePackageImport({
          ...h.options,
          adopt: async () => {
            h.revoke();
            return adoption;
          },
        })
      ).kind,
    ).toBe('pending');
    expect(h.events).toEqual(['prepare', 'stage', 'apply']);
  });
  it('fails closed when the durable store is unavailable', async () => {
    const h = harness();
    h.store.read = vi.fn(async () => {
      throw Error('IDB unavailable');
    });
    expect((await runNativePackageImport(h.options)).kind).toBe('pending');
    expect(h.calls).toEqual([]);
    await expect(new IndexedDbPackagePendingStore(undefined).read()).rejects.toThrow();
  });
  it('rejects malformed stored pending or success records', () => {
    expect(parsePendingPackageImport(pendingRecord)).toEqual(pendingRecord);
    expect(parsePendingPackageImport({ ...pendingRecord, adopted: adoption })).toEqual({
      ...pendingRecord,
      adopted: adoption,
    });
    for (const bad of [
      { ...pendingRecord, extra: 1 },
      { ...pendingRecord, version: 2 },
      { ...pendingRecord, summary: { ...summary, requestKey: '' } },
      { ...pendingRecord, adopted: { ...adoption, bundleDigest: 'bad' } },
      { ...pendingRecord, adopted: { ...adoption, extra: 1 } },
    ]) {
      expect(parsePendingPackageImport(bad)).toBeUndefined();
    }
  });
  it('validates the entire head and matches the destination, summary and optional document presence', () => {
    const seeds = createBlankProjectDocuments(
      summary.projectId,
      summary.title,
      '2026-11-30T00:00:00.000Z',
    );
    const bundle = {
      ...seeds,
      lookInstances: { id: summary.projectId, schemaVersion: 1, instances: {} },
    };
    const empty = {
      ...summary,
      media: { embedded: 0, missing: 0, verifiedBytes: 0 },
      documents: { compositions: 1, assets: 0, graph: false, artifacts: false, lookInstances: 0 },
    };
    expect(matchesPackageHead(bundle, empty)).toBe(true);
    expect(matchesPackageHead(bundle, summary)).toBe(false);
    expect(
      matchesPackageHead({ ...bundle, timeline: { ...bundle.timeline, id: 'other' } }, empty),
    ).toBe(false);
    expect(
      matchesPackageHead({ ...bundle, visual: { ...bundle.visual, title: 'other' } }, empty),
    ).toBe(false);
  });
});

class PackageRecoveryMemoryStorage implements ProjectWriterStorage {
  readonly rows = new Map<string, string>();
  get length() {
    return this.rows.size;
  }
  getItem(key: string) {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.rows.set(key, value);
  }
  removeItem(key: string) {
    this.rows.delete(key);
  }
  key(index: number) {
    return [...this.rows.keys()][index] ?? null;
  }
}
function packageRecoveryFixture() {
  const projectId = 'package-recovery-test';
  const seeds = createBlankProjectDocuments(
    projectId,
    'Recovery fixture',
    '2026-11-30T00:00:00.000Z',
  );
  const bundle: ProjectDocumentBundle = {
    ...seeds,
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
    graph: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'step',
          type: 'transform.trim',
          label: 'Fixture',
          schemaVersion: 1,
          inputs: [],
          outputs: [],
          config: { '2': 'two', '10': 'ten' },
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
      edges: [],
    },
    artifacts: { artifacts: {}, versions: {} },
  };
  const entry: ProjectCatalogEntry = {
    id: projectId,
    title: bundle.visual.title,
    createdAt: bundle.visual.createdAt,
    updatedAt: bundle.visual.updatedAt,
    timelineProjectId: projectId,
    visualProjectId: projectId,
  };
  const storage = new PackageRecoveryMemoryStorage();
  return { projectId, bundle, entry, storage };
}
async function withRecoveryWriter(
  storage: PackageRecoveryMemoryStorage,
  run: (writer: ProjectWriterHandle) => Promise<void>,
) {
  const lockManager: OriginWriterLockManager = {
    request: async (name, _options, callback) => callback({ name, mode: 'exclusive' }),
  };
  const result = await acquireProjectWriter({ storage, lockManager });
  if (result.kind !== 'owned') throw Error('Test writer is not owned');
  try {
    await run(result.writer);
  } finally {
    await result.writer.release();
  }
}
const exactRows = (storage: PackageRecoveryMemoryStorage) =>
  [...storage.rows.entries()].sort(([a], [b]) => a.localeCompare(b));
describe('package binding publication fence', () => {
  const expected = { revision: 'revision-test', bundleDigest: 'a'.repeat(64) };
  const key = 'joy-media.project-head-binding.v1:destination-1';
  const marker = {
    version: 1,
    projectId: 'destination-1',
    revision: expected.revision,
    bundleSha256: expected.bundleDigest,
  };
  const raw = JSON.stringify(marker);
  it.each([
    '{not json',
    JSON.stringify({ ...marker, revision: 'revision-other' }),
    JSON.stringify({ ...marker, bundleSha256: 'b'.repeat(64) }),
    JSON.stringify({ ...marker, projectId: 'other' }),
    raw + ' '.repeat(1100),
  ])('refuses a conflicting marker without changing any bytes', (conflict) => {
    const storage = new PackageRecoveryMemoryStorage();
    storage.setItem(key, conflict);
    storage.setItem('unrelated', 'keep');
    const before = exactRows(storage);
    const fence = createPackageBindingFence(storage, 'destination-1', expected, () => true);
    expect(() => fence.assertCompatible()).toThrow();
    expect(() => fence.storage.setItem(key, raw)).toThrow();
    expect(exactRows(storage)).toEqual(before);
  });
  it('publishes a missing exact marker and preserves an existing exact marker verbatim', () => {
    const storage = new PackageRecoveryMemoryStorage();
    const fence = createPackageBindingFence(storage, 'destination-1', expected, () => true);
    expect(fence.assertCompatible().kind).toBe('missing');
    fence.storage.setItem(key, raw);
    fence.requireExact();
    const noncanonical = JSON.stringify(marker, null, 2);
    storage.setItem(key, noncanonical);
    fence.storage.setItem(key, raw);
    expect(storage.getItem(key)).toBe(noncanonical);
  });
  it('rechecks late conflicts, refuses unrelated keys and invalid proposals', () => {
    const storage = new PackageRecoveryMemoryStorage();
    const fence = createPackageBindingFence(storage, 'destination-1', expected, () => true);
    fence.assertCompatible();
    expect(() => fence.storage.setItem('unrelated', raw)).toThrow();
    expect(() => fence.storage.setItem(key, '{}')).toThrow();
    expect(storage.getItem(key)).toBeNull();
    storage.setItem(key, 'late conflict');
    expect(() => fence.storage.setItem(key, raw)).toThrow();
    expect(storage.getItem(key)).toBe('late conflict');
  });
  it('does not publish after authority changes', () => {
    const storage = new PackageRecoveryMemoryStorage();
    let current = true;
    const fence = createPackageBindingFence(storage, 'destination-1', expected, () => current);
    fence.assertCompatible();
    current = false;
    expect(() => fence.storage.setItem(key, raw)).toThrow();
    expect(storage.getItem(key)).toBeNull();
  });
});
describe('acknowledged package recovery metadata', () => {
  it.each([1, 2])(
    'recovers the pointer for exact surviving generation %i without rewriting any log',
    async (generation) => {
      const { storage, entry, bundle } = packageRecoveryFixture();
      await withRecoveryWriter(storage, async (writer) => {
        for (let i = 0; i < generation; i++)
          adoptNativeEditorSessionDraft(storage, entry, bundle, writer);
        const key = adoptedNativeDraftPointerKey(entry.id);
        const raw = storage.getItem(key)!;
        expect(JSON.parse(raw).generation).toBe(generation);
        const before = exactRows(storage);
        storage.removeItem(key);
        expect(
          await recoverExactPackageDraftPointer(storage, entry, bundle, writer, () => true),
        ).toBe(true);
        expect(storage.getItem(key)).toBe(raw);
        expect(exactRows(storage)).toEqual(before);
        const reopened = loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
        expect(reopened.kind).toBe('found');
        if (reopened.kind === 'found') expect(reopened.draft.bundle).toEqual(bundle);
      });
    },
  );
  it('does not invent a generation when all draft logs are absent', async () => {
    const { storage, entry, bundle } = packageRecoveryFixture();
    await withRecoveryWriter(storage, async (writer) => {
      const before = exactRows(storage);
      expect(
        await recoverExactPackageDraftPointer(storage, entry, bundle, writer, () => true),
      ).toBe(false);
      expect(exactRows(storage)).toEqual(before);
    });
  });
  it.each([
    'divergent',
    'incomplete',
    'ambiguous',
    'invalid-catalog',
    'unrelated-log',
    'revoked',
  ] as const)(
    'preserves all local bytes and refuses pointer publication for %s recovery',
    async (reason) => {
      const { storage, entry, bundle } = packageRecoveryFixture();
      await withRecoveryWriter(storage, async (writer) => {
        const seeded =
          reason === 'divergent'
            ? { ...bundle, visual: { ...bundle.visual, title: 'Different local edit' } }
            : bundle;
        adoptNativeEditorSessionDraft(storage, entry, seeded, writer);
        const pointer = adoptedNativeDraftPointerKey(entry.id);
        storage.removeItem(pointer);
        const logs = [...storage.rows.entries()].filter(([key]) =>
          key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
        );
        expect(logs.length).toBe(5);
        if (reason === 'incomplete') storage.removeItem(logs[0]![0]);
        if (reason === 'ambiguous') storage.setItem(logs[0]![0].replace(':1:', ':2:'), logs[0]![1]);
        if (reason === 'unrelated-log') {
          const raw = JSON.parse(logs[0]![1]);
          raw.projects.other = raw.projects[entry.id];
          storage.setItem(logs[0]![0], JSON.stringify(raw));
        }
        if (reason === 'invalid-catalog')
          storage.setItem(
            PROJECT_CATALOG_KEY,
            JSON.stringify({
              version: 4,
              projects: { [entry.id]: entry, unrelated: { id: 'unrelated', title: 42 } },
            }),
          );
        const before = exactRows(storage);
        let checks = 0;
        await expect(
          recoverExactPackageDraftPointer(
            storage,
            entry,
            bundle,
            writer,
            () => reason !== 'revoked' || ++checks === 1,
          ),
        ).rejects.toThrow();
        expect(storage.getItem(pointer)).toBeNull();
        expect(exactRows(storage)).toEqual(before);
      });
    },
  );
  it.each([1, 2, 3, 4])('accepts a valid v%i catalog without migration or mutation', (version) => {
    const { storage, entry } = packageRecoveryFixture();
    const raw = JSON.stringify({
      version,
      projects: { [entry.id]: { ...entry, customField: 'preserve' } },
    });
    storage.setItem(PROJECT_CATALOG_KEY, raw);
    expect(() => assertPackageCatalogReadable(storage)).not.toThrow();
    expect(storage.getItem(PROJECT_CATALOG_KEY)).toBe(raw);
  });
  it.each([
    'not-json',
    '{"version":4,"projects":[]}',
    '{"version":5,"projects":{}}',
    '{"version":4,"projects":{"unrelated":{"id":"unrelated","title":42}}}',
  ])('rejects an invalid catalog without altering its bytes %#', (raw) => {
    const { storage } = packageRecoveryFixture();
    storage.setItem(PROJECT_CATALOG_KEY, raw);
    expect(() => assertPackageCatalogReadable(storage)).toThrow();
    expect(storage.getItem(PROJECT_CATALOG_KEY)).toBe(raw);
  });
});

describe('partial first native package adoption', () => {
  function failLog(storage: PackageRecoveryMemoryStorage, domain: string) {
    const original = storage.setItem.bind(storage);
    return vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (
        key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX) &&
        key.endsWith(':' + encodeURIComponent(domain))
      )
        throw Error('Synthetic document log write failure');
      original(key, value);
    });
  }
  it.each([
    'joy-media.visual-object-project-log.v1',
    'joy-media.workflow-graph-log.v1',
    'joy-media.creative-artifact-log.v1',
  ])(
    'completes an exact interrupted first generation at %s without rewriting its surviving logs',
    async (domain) => {
      const { storage, entry, bundle } = packageRecoveryFixture();
      await withRecoveryWriter(storage, async (writer) => {
        const fault = failLog(storage, domain);
        expect(() => adoptNativeEditorSessionDraft(storage, entry, bundle, writer)).toThrow();
        fault.mockRestore();
        const pointer = adoptedNativeDraftPointerKey(entry.id);
        expect(storage.getItem(pointer)).toBeNull();
        const partial = [...storage.rows].filter(([key]) =>
          key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
        );
        expect(partial.length).toBeGreaterThan(0);
        expect(partial.length).toBeLessThan(5);
        const writes = vi.spyOn(storage, 'setItem');
        expect(
          await recoverExactPackageDraftPointer(storage, entry, bundle, writer, () => true, true),
        ).toBe(true);
        for (const [key, value] of partial) {
          expect(storage.getItem(key)).toBe(value);
          expect(writes.mock.calls.some(([k]) => k === key)).toBe(false);
        }
        expect(writes.mock.calls.at(-1)?.[0]).toBe(pointer);
        const opened = loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
        expect(opened.kind).toBe('found');
        if (opened.kind === 'found') expect(opened.draft.bundle).toEqual(bundle);
        writes.mockRestore();
      });
    },
  );
  it('can resume again after another missing log write fails', async () => {
    const { storage, entry, bundle } = packageRecoveryFixture();
    await withRecoveryWriter(storage, async (writer) => {
      const firstFault = failLog(storage, 'joy-media.visual-object-project-log.v1');
      expect(() => adoptNativeEditorSessionDraft(storage, entry, bundle, writer)).toThrow();
      firstFault.mockRestore();
      const fault = failLog(storage, 'joy-media.workflow-graph-log.v1');
      await expect(
        recoverExactPackageDraftPointer(storage, entry, bundle, writer, () => true, true),
      ).rejects.toThrow();
      fault.mockRestore();
      const partial = [...storage.rows].filter(([key]) =>
        key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
      );
      expect(partial.length).toBeGreaterThan(1);
      expect(storage.getItem(adoptedNativeDraftPointerKey(entry.id))).toBeNull();
      expect(
        await recoverExactPackageDraftPointer(storage, entry, bundle, writer, () => true, true),
      ).toBe(true);
      for (const [key, value] of partial) expect(storage.getItem(key)).toBe(value);
    });
  });
  it.each([
    'divergent',
    'existing-card',
    'existing-binding',
    'not-first-generation',
    'not-authorized',
  ] as const)('preserves exact incomplete data if %s', async (reason) => {
    const { storage, entry, bundle } = packageRecoveryFixture();
    await withRecoveryWriter(storage, async (writer) => {
      const fault = failLog(storage, 'joy-media.visual-object-project-log.v1');
      expect(() => adoptNativeEditorSessionDraft(storage, entry, bundle, writer)).toThrow();
      fault.mockRestore();
      const log = [...storage.rows].find(([key]) =>
        key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
      )!;
      if (reason === 'divergent') storage.setItem(log[0], log[1] + ' ');
      if (reason === 'existing-card')
        storage.setItem(
          PROJECT_CATALOG_KEY,
          JSON.stringify({ version: 4, projects: { [entry.id]: entry } }),
        );
      if (reason === 'existing-binding')
        storage.setItem(
          'joy-media.project-head-binding.v1:' + entry.id,
          JSON.stringify({
            version: 1,
            projectId: entry.id,
            revision: 'earlier',
            bundleSha256: 'a'.repeat(64),
          }),
        );
      if (reason === 'not-first-generation') {
        storage.removeItem(log[0]);
        storage.setItem(log[0].replace(':1:', ':2:'), log[1]);
      }
      const before = exactRows(storage);
      await expect(
        recoverExactPackageDraftPointer(
          storage,
          entry,
          bundle,
          writer,
          () => true,
          reason !== 'not-authorized',
        ),
      ).rejects.toThrow();
      expect(exactRows(storage)).toEqual(before);
    });
  });
  it('strict catalog insertion preserves unrelated fields and rejects later invalid rows without writing', () => {
    const { storage, entry } = packageRecoveryFixture();
    const other = { ...entry, id: 'other', extra: 'keep', title: 'Other' };
    const raw = JSON.stringify({ version: 4, custom: 'preserve', projects: { other } });
    storage.setItem(PROJECT_CATALOG_KEY, raw);
    insertPackageCatalogProject(storage, entry);
    expect(JSON.parse(storage.getItem(PROJECT_CATALOG_KEY)!)).toEqual({
      version: 4,
      custom: 'preserve',
      projects: { other, [entry.id]: entry },
    });
    const invalid = JSON.stringify({ version: 4, projects: { other: { ...other, title: 42 } } });
    storage.setItem(PROJECT_CATALOG_KEY, invalid);
    expect(() => insertPackageCatalogProject(storage, entry)).toThrow();
    expect(storage.getItem(PROJECT_CATALOG_KEY)).toBe(invalid);
  });
});
