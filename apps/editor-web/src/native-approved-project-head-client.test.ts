import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ProjectHeadRequestRetiredError,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { describe, expect, it, vi } from 'vitest';
import type { PendingProjectHeadStore, ProjectHeadWriteRequest } from './project-head-client.js';
import { NativeApprovedProjectHeadClient } from './native-approved-project-head-client.js';
import { createBlankProjectDocuments } from './project-factory.js';

const projectId = 'approved-project';

function request(key = 'execution-one'): ProjectHeadWriteRequest {
  const { timeline, visual } = createBlankProjectDocuments(
    projectId,
    'Approved fixture',
    '2026-11-24T10:00:00.000Z',
  );
  return {
    version: 1,
    projectId,
    requestKey: key,
    expectedRevision: 'revision-base',
    policyDigest: 'policy-sha',
    operationDigest: 'operation-sha',
    bundle: { timeline, visual, lookInstances: { id: projectId, schemaVersion: 1, instances: {} } },
  };
}

class MemoryPending implements PendingProjectHeadStore {
  readonly records = new Map<string, string>();
  onStage?: () => void;
  async read(id: string) {
    return this.records.get(id);
  }
  async stage(id: string, bytes: string) {
    if (this.records.has(id)) return false;
    this.records.set(id, bytes);
    this.onStage?.();
    return true;
  }
  async remove(id: string, bytes: string) {
    if (this.records.get(id) !== bytes) return false;
    return this.records.delete(id);
  }
}

const nativeReceipt = {
  projectId,
  baseRevision: 'revision-base',
  resultingRevision: 'revision-applied',
};
const saved = { version: 1, kind: 'saved', receipt: nativeReceipt };
const found = { version: 1, kind: 'found', receipt: nativeReceipt };
const missing = { version: 1, kind: 'missing' };

describe('native approved project-head client', () => {
  it('retains the frozen approval and uses a read-only receipt to reconcile after restart', async () => {
    const store = new MemoryPending();
    const commit = vi.fn(async (submitted: ProjectHeadWriteRequest) => {
      expect(await store.read(projectId)).toBe(JSON.stringify(submitted));
      return saved;
    });
    const receipt = vi.fn(async () => found);
    const approved = new NativeApprovedProjectHeadClient(store, { commit, receipt });
    expect(await approved.submit(request(), () => true)).toEqual({
      kind: 'saved',
      receipt: nativeReceipt,
    });
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
    const reopened = new NativeApprovedProjectHeadClient(store, { commit, receipt });
    expect(await reopened.reconcile(projectId, () => true)).toEqual({
      kind: 'committed',
      receipt: nativeReceipt,
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledWith(request());
  });

  it('keeps the earlier bytes until definitive resolution or exact reapproval', async () => {
    const store = new MemoryPending();
    await store.stage(projectId, JSON.stringify(request()));
    const commit = vi.fn(async () => saved);
    const receipt = vi.fn(async () => missing);
    const client = new NativeApprovedProjectHeadClient(store, { commit, receipt });
    expect(await client.reconcile(projectId, () => true)).toEqual({ kind: 'needs-approval' });
    expect(commit).not.toHaveBeenCalled();
    expect(await client.submit(request('different-approval'), () => true)).toEqual({
      kind: 'pending',
      reason: 'unresolved-request',
    });
    expect(commit).not.toHaveBeenCalled();
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
    expect(await client.submit(request(), () => true)).toMatchObject({ kind: 'saved' });
    expect(commit).toHaveBeenCalledExactlyOnceWith(request());
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
  });

  it('denies late dispatch after staging and leaves the exact intent for read-only recovery', async () => {
    const store = new MemoryPending();
    let active = true;
    store.onStage = () => {
      active = false;
    };
    const commit = vi.fn(async () => saved);
    const client = new NativeApprovedProjectHeadClient(store, {
      commit,
      receipt: async () => missing,
    });
    expect(await client.submit(request(), () => active)).toEqual({ kind: 'cancelled' });
    expect(commit).not.toHaveBeenCalled();
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
  });

  it('keeps a conflicting or unverifiable earlier request and performs no new write', async () => {
    const store = new MemoryPending();
    await store.stage(projectId, JSON.stringify(request()));
    const commit = vi.fn(async () => saved);
    const client = new NativeApprovedProjectHeadClient(store, {
      commit,
      receipt: async () => missing,
    });
    const different = { ...request(), operationDigest: 'different-op' };
    expect(await client.submit(different, () => true)).toEqual({ kind: 'request-conflict' });
    expect(commit).not.toHaveBeenCalled();
    const unverified = new NativeApprovedProjectHeadClient(store, {
      commit,
      receipt: async () => ({ ...found, receipt: { ...nativeReceipt, projectId: 'foreign' } }),
    });
    expect(await unverified.submit(request('fresh'), () => true)).toMatchObject({
      kind: 'pending',
    });
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
    expect(commit).not.toHaveBeenCalled();
  });

  it('requires native retirement before replacing an unconfirmed request with a fresh approval', async () => {
    const store = new MemoryPending();
    await store.stage(projectId, JSON.stringify(request()));
    const retire = vi.fn(async () => {
      expect(await store.read(projectId)).toBe(JSON.stringify(request()));
      return { version: 1, kind: 'retired' };
    });
    const commit = vi.fn(async (next: ProjectHeadWriteRequest) => {
      expect(await store.read(projectId)).toBe(JSON.stringify(next));
      return saved;
    });
    const client = new NativeApprovedProjectHeadClient(store, {
      commit,
      retire,
      receipt: async () => missing,
    });
    expect(await client.reconcile(projectId, () => true)).toEqual({ kind: 'needs-approval' });
    expect(retire).not.toHaveBeenCalled();
    expect(await client.submit(request('new-approval'), () => true)).toMatchObject({
      kind: 'saved',
    });
    expect(retire).toHaveBeenCalledExactlyOnceWith(request());
    expect(commit).toHaveBeenCalledExactlyOnceWith(request('new-approval'));
  });

  it('keeps the exact earlier request when its commit wins before retirement', async () => {
    const store = new MemoryPending();
    await store.stage(projectId, JSON.stringify(request()));
    const commit = vi.fn(async () => saved);
    const client = new NativeApprovedProjectHeadClient(store, {
      commit,
      retire: async () => saved,
      receipt: async () => missing,
    });
    expect(await client.submit(request('new-approval'), () => true)).toEqual({
      kind: 'stale',
      currentRevision: nativeReceipt.resultingRevision,
    });
    expect(commit).not.toHaveBeenCalled();
    expect(await store.read(projectId)).toBe(JSON.stringify(request()));
  });
});

function signalPoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('returns pending when Stop delivery fails and the commit acknowledgement is still missing', async () => {
  const store = new MemoryPending();
  const entered = signalPoint();
  const release = signalPoint();
  const commit = vi.fn(async () => {
    entered.resolve();
    await release.promise;
    return saved;
  });
  const retire = vi.fn(async () => {
    throw new Error('test dropped Stop acknowledgement');
  });
  const receipt = vi.fn(async () => found);
  const client = new NativeApprovedProjectHeadClient(store, { commit, retire, receipt });
  const stop = new AbortController();
  const pending = client.submit(request(), () => !stop.signal.aborted, stop.signal);
  await entered.promise;
  stop.abort();
  expect(await pending).toEqual({ kind: 'pending', reason: 'transport' });
  expect(await store.read(projectId)).toBe(JSON.stringify(request()));
  release.resolve();
  const reopened = new NativeApprovedProjectHeadClient(store, { commit, receipt });
  expect(await reopened.reconcile(projectId, () => true)).toEqual({
    kind: 'committed',
    receipt: nativeReceipt,
  });
  expect(commit).toHaveBeenCalledTimes(1);
});

it('settles locally as unresolved when both IPC replies are missing', async () => {
  vi.useFakeTimers();
  try {
    const store = new MemoryPending();
    const entered = signalPoint();
    const release = signalPoint();
    const stopped = signalPoint();
    const commit = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return saved;
    });
    const retire = vi.fn(async () => {
      await stopped.promise;
      return saved;
    });
    const client = new NativeApprovedProjectHeadClient(store, {
      commit,
      retire,
      receipt: async () => found,
    });
    const stop = new AbortController();
    const result = client.submit(request(), () => !stop.signal.aborted, stop.signal);
    await entered.promise;
    stop.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toEqual({ kind: 'pending', reason: 'unresolved-request' });
    release.resolve();
    stopped.resolve();
    expect(await client.reconcile(projectId, () => true)).toEqual({
      kind: 'committed',
      receipt: nativeReceipt,
    });
    expect(commit).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

describe('Stop versus the SQLite approved head transaction', () => {
  it.each(['stop-before-cas', 'commit-before-stop'] as const)(
    'settles %s exactly once across reopen',
    async (order) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-code-stop-'));
      const path = join(directory, 'project.sqlite');
      const database = new DatabaseSync(path);
      let reopened: DatabaseSync | undefined;
      try {
        const heads = new SqliteProjectHeadStore({ database });
        const base = request('seed');
        const seedReceipt = heads.commit({ ...base, expectedRevision: null });
        const approval = {
          ...request(),
          expectedRevision: seedReceipt.resultingRevision,
          bundle: { ...base.bundle, visual: { ...base.bundle.visual, title: 'Reviewed change' } },
        };
        const entered = signalPoint();
        const release = signalPoint();
        const retirementQueued = signalPoint();
        const allowRetirement = signalPoint();
        let authoritative: ReturnType<typeof heads.commitWithUndo> | undefined;
        const commit = vi.fn(async (input: ProjectHeadWriteRequest) => {
          if (order === 'commit-before-stop') authoritative = heads.commitWithUndo(input);
          entered.resolve();
          await release.promise;
          // A lost IPC acknowledgement does not imply the CAS missed.
          if (order === 'commit-before-stop') throw new Error('test dropped acknowledgement');
          try {
            authoritative = heads.commitWithUndo(input);
            return { version: 1, kind: 'saved', receipt: authoritative };
          } catch (error) {
            if (!(error instanceof ProjectHeadRequestRetiredError)) throw error;
            return { version: 1, kind: 'request-conflict' };
          }
        });
        const retire = vi.fn(async (input: ProjectHeadWriteRequest) => {
          retirementQueued.resolve();
          await allowRetirement.promise;
          return { version: 1, ...heads.retireApproved(input) };
        });
        const receipt = vi.fn(async (input: ProjectHeadWriteRequest) => ({
          version: 1,
          ...heads.readReceiptForRequest(input),
        }));
        const store = new MemoryPending();
        const client = new NativeApprovedProjectHeadClient(store, { commit, retire, receipt });
        const stop = new AbortController();
        const result = client.submit(approval, () => !stop.signal.aborted, stop.signal);
        await entered.promise;
        stop.abort();
        stop.abort();
        await retirementQueued.promise;
        expect(await client.submit(approval, () => true)).toEqual({
          kind: 'pending',
          reason: 'unresolved-request',
        });
        expect(commit).toHaveBeenCalledTimes(1);
        allowRetirement.resolve();
        // Let the retirement's native transaction run independently of the
        // earlier delivery, then release the obsolete commit acknowledgement.
        await allowRetirement.promise;
        release.resolve();
        const settled = await result;
        expect(retire).toHaveBeenCalledExactlyOnceWith(approval);
        const applied = order === 'commit-before-stop';
        if (applied) {
          expect(settled).toMatchObject({ kind: 'saved', receipt: authoritative });
        } else {
          expect(settled).toEqual({ kind: 'cancelled' });
          expect(authoritative).toBeUndefined();
        }
        const saved = heads.readHead(projectId);
        expect(saved?.revision).toBe(
          applied ? authoritative?.resultingRevision : seedReceipt.resultingRevision,
        );
        expect(saved?.bundle.visual.title).toBe(
          applied ? 'Reviewed change' : base.bundle.visual.title,
        );
        expect(
          database.prepare('SELECT count(*) AS count FROM project_head_receipts').get()?.count,
        ).toBe(applied ? 2 : 1);
        expect(
          database.prepare('SELECT count(*) AS count FROM project_head_undo').get()?.count,
        ).toBe(applied ? 1 : 0);

        reopened = new DatabaseSync(path);
        const reopenedHeads = new SqliteProjectHeadStore({ database: reopened });
        const afterRestart = new NativeApprovedProjectHeadClient(store, {
          commit,
          receipt: async (input) => ({ version: 1, ...reopenedHeads.readReceiptForRequest(input) }),
        });
        expect(await afterRestart.reconcile(projectId, () => true)).toEqual(
          applied ? { kind: 'committed', receipt: authoritative } : { kind: 'retired' },
        );
        if (applied)
          expect(await afterRestart.submit(approval, () => true)).toMatchObject({
            kind: 'saved',
            receipt: authoritative,
          });
        else
          expect(() => reopenedHeads.commitWithUndo(approval)).toThrow(
            ProjectHeadRequestRetiredError,
          );
        expect(commit).toHaveBeenCalledTimes(1);
        expect(reopenedHeads.readHead(projectId)).toEqual(saved);
      } finally {
        reopened?.close();
        database.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
