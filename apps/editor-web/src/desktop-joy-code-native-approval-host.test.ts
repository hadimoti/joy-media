import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@joy-media/workflow-engine';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import type {
  ProjectHeadReadResult,
  ProjectHeadReceipt,
  ProjectHeadSaveResult,
  ProjectHeadWriteRequest,
} from './project-head-client.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import {
  createDesktopJoyCodeNativeApprovalHost,
  type NativeApprovedProjectHeadReconcileResult,
  type NativeApprovedProjectHeadPort,
} from './desktop-joy-code-native-approval-host.js';

class MemoryStorage implements ProjectWriterStorage {
  readonly values = new Map<string, string>([[DUAL_LENS_FLAG_KEY, 'on']]);
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .reverse()
      .map(([key, child]) => [key, reverseObjectKeys(child)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

function setup() {
  const storage = new MemoryStorage();
  const timeline = buildReferenceSpikeProject();
  const visual = { ...INITIAL_EDITOR_PROJECT, id: `${timeline.id}-visual` };
  const session = new EditorSession(storage, timeline, visual);
  const entry: ProjectCatalogEntry = {
    id: 'catalog-native-key',
    title: 'Native approval host',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
    timelineProjectId: timeline.id,
    visualProjectId: visual.id,
  };
  let writerActive = true;
  const writer = {
    fence: 1,
    assertActive: () => {
      if (!writerActive) throw new Error('writer released');
    },
    guardStorage: (value: ProjectWriterStorage) => value,
    release: async () => {
      writerActive = false;
    },
  } as unknown as ProjectWriterHandle;
  const bundle = readCompleteEditorSessionBundle(session);
  if (bundle === undefined) throw new Error('fixture bundle missing');
  let current = true;
  let head: ProjectHeadReadResult = {
    kind: 'found',
    projectId: entry.id,
    revision: 'native-base-rev',
    bundle,
  };
  let submitResult: ProjectHeadSaveResult = { kind: 'local-error' };
  let reconcileResult: NativeApprovedProjectHeadReconcileResult = { kind: 'none' };
  const port: NativeApprovedProjectHeadPort = {
    get: vi.fn(async (projectId: string): Promise<ProjectHeadReadResult> => {
      if (projectId !== entry.id) return { kind: 'error', reason: 'invalid-response' };
      return head;
    }),
    submit: vi.fn(async (_request, canDispatch) =>
      canDispatch() ? submitResult : { kind: 'cancelled' as const },
    ),
    reconcile: vi.fn(async (projectId, isCurrent) => {
      if (projectId !== entry.id || !isCurrent()) return { kind: 'unresolved' as const };
      return reconcileResult;
    }),
  };
  const host = createDesktopJoyCodeNativeApprovalHost({ native: port, entry, session, writer });
  return {
    entry,
    session,
    writer,
    port,
    host,
    bundle,
    get current() {
      return current;
    },
    set current(value: boolean) {
      current = value;
    },
    get head() {
      return head;
    },
    set head(value: ProjectHeadReadResult) {
      head = value;
    },
    set submitResult(value: ProjectHeadSaveResult) {
      submitResult = value;
    },
    set reconcileResult(value: NativeApprovedProjectHeadReconcileResult) {
      reconcileResult = value;
    },
  };
}

describe('Desktop Joy Code native approval host', () => {
  it('captures a non-null typed native base only when Browser and native bundles are semantically equal', async () => {
    const state = setup();
    const capture = await state.host.captureBase(
      state.session.projectRevisionId,
      () => state.current,
    );
    expect(capture.kind).toBe('captured');
    if (capture.kind !== 'captured') return;
    expect(capture.capture).toMatchObject({
      catalogProjectId: 'catalog-native-key',
      sourceProjectId: state.session.timelineProject.id,
      browserRevision: state.session.projectRevisionId,
      nativeRevision: 'native-base-rev',
    });
    expect(capture.capture.catalogProjectId).not.toBe(capture.capture.sourceProjectId);
    expect(canonicalJson(capture.capture.bundle)).toBe(canonicalJson(state.bundle));
    expect(state.port.get).toHaveBeenCalledWith('catalog-native-key');
  });

  it('compares complete Browser and native bundles semantically across JSON key order', async () => {
    const state = setup();
    state.head = {
      kind: 'found',
      projectId: state.entry.id,
      revision: 'native-base-rev',
      bundle: reverseObjectKeys(state.bundle) as typeof state.bundle,
    };
    const capture = await state.host.captureBase(state.session.projectRevisionId, () => true);
    expect(capture.kind).toBe('captured');
  });

  it('fails fresh capture on stale Browser revision, native mismatch, missing head, or malformed response', async () => {
    const state = setup();
    expect((await state.host.captureBase('stale-browser-revision', () => true)).kind).toBe(
      'invalid-scope',
    );
    state.head = {
      kind: 'found',
      projectId: state.entry.id,
      revision: 'native-r2',
      bundle: {
        ...state.bundle,
        visual: { ...state.bundle.visual, title: 'different native state' },
      },
    };
    expect((await state.host.captureBase(state.session.projectRevisionId, () => true)).kind).toBe(
      'native-bundle-mismatch',
    );
    state.head = { kind: 'missing', projectId: state.entry.id };
    expect((await state.host.captureBase(state.session.projectRevisionId, () => true)).kind).toBe(
      'native-missing',
    );
    state.head = { kind: 'found', projectId: state.entry.id, revision: '', bundle: state.bundle };
    expect((await state.host.captureBase(state.session.projectRevisionId, () => true)).kind).toBe(
      'native-unavailable',
    );
  });

  it('rechecks Browser revision, full bundle, mapping and writer after native capture read', async () => {
    const state = setup();
    const pending = deferred<ProjectHeadReadResult>();
    vi.mocked(state.port.get).mockReturnValueOnce(pending.promise);
    const capturePromise = state.host.captureBase(
      state.session.projectRevisionId,
      () => state.current,
    );
    state.session.renameProjectTitle('changed during native read');
    pending.resolve(state.head);
    expect((await capturePromise).kind).toBe('stale-browser');

    const second = setup();
    const delayed = deferred<ProjectHeadReadResult>();
    vi.mocked(second.port.get).mockReturnValueOnce(delayed.promise);
    const secondPromise = second.host.captureBase(
      second.session.projectRevisionId,
      () => second.current,
    );
    second.current = false;
    delayed.resolve(second.head);
    expect((await secondPromise).kind).toBe('stale-browser');

    const third = setup();
    const mappingRead = deferred<ProjectHeadReadResult>();
    vi.mocked(third.port.get).mockReturnValueOnce(mappingRead.promise);
    const thirdPromise = third.host.captureBase(third.session.projectRevisionId, () => true);
    Object.defineProperty(third.entry, 'timelineProjectId', { value: 'remapped-timeline-id' });
    mappingRead.resolve(third.head);
    expect((await thirdPromise).kind).toBe('stale-browser');

    const fourth = setup();
    const writerRead = deferred<ProjectHeadReadResult>();
    vi.mocked(fourth.port.get).mockReturnValueOnce(writerRead.promise);
    const fourthPromise = fourth.host.captureBase(fourth.session.projectRevisionId, () => true);
    await fourth.writer.release();
    writerRead.resolve(fourth.head);
    expect((await fourthPromise).kind).toBe('stale-browser');
  });

  it('keeps embedded IDs separate from native catalog key when validating and submitting a staged bundle', async () => {
    const state = setup();
    const captured = await state.host.captureBase(state.session.projectRevisionId, () => true);
    if (captured.kind !== 'captured') throw new Error('capture failed');
    const request: ProjectHeadWriteRequest = {
      version: 1,
      projectId: captured.capture.catalogProjectId,
      requestKey: 'approved-request-key',
      expectedRevision: captured.capture.nativeRevision,
      policyDigest: 'policy-digest',
      operationDigest: 'operation-digest',
      bundle: { ...state.bundle, visual: { ...state.bundle.visual, title: 'approved edit' } },
    };
    expect(() =>
      state.host.assertNativeBinding(
        captured.capture.sourceProjectId,
        'wrong-catalog-key',
        request.bundle,
      ),
    ).toThrow(/BINDING_MISMATCH/);
    const receipt: ProjectHeadReceipt = {
      projectId: request.projectId,
      baseRevision: request.expectedRevision,
      resultingRevision: 'native-result-rev',
    };
    state.submitResult = { kind: 'saved', receipt };
    const result = await state.host.submit(request, () => true);
    expect(result).toEqual({ kind: 'saved', receipt });
    expect(state.port.submit).toHaveBeenCalledOnce();
    const [submitted, canDispatch] = vi.mocked(state.port.submit).mock.calls[0]!;
    expect(submitted).toBe(request);
    expect(canDispatch()).toBe(true);
  });

  it('rechecks current scope at the synchronous dispatch boundary', async () => {
    const state = setup();
    const captured = await state.host.captureBase(
      state.session.projectRevisionId,
      () => state.current,
    );
    if (captured.kind !== 'captured') throw new Error('capture failed');
    const request: ProjectHeadWriteRequest = {
      version: 1,
      projectId: state.entry.id,
      requestKey: 'request-1',
      expectedRevision: captured.capture.nativeRevision,
      policyDigest: 'policy',
      operationDigest: 'operation',
      bundle: state.bundle,
    };
    state.current = false;
    expect(await state.host.submit(request, () => true)).toEqual({ kind: 'cancelled' });
    expect(state.port.submit).not.toHaveBeenCalled();
  });

  it('confirms projected native revision and exposes read-only reconciliation with scope fences', async () => {
    const state = setup();
    const captured = await state.host.captureBase(
      state.session.projectRevisionId,
      () => state.current,
    );
    if (captured.kind !== 'captured') throw new Error('capture failed');
    const receipt: ProjectHeadReceipt = {
      projectId: state.entry.id,
      baseRevision: captured.capture.nativeRevision,
      resultingRevision: 'native-result-rev',
    };
    state.head = {
      kind: 'found',
      projectId: state.entry.id,
      revision: receipt.resultingRevision,
      bundle: state.bundle,
    };
    expect(await state.host.confirmCurrentNativeHead(receipt)).toBe(true);
    state.reconcileResult = { kind: 'committed', receipt };
    expect(await state.host.reconcile()).toEqual({ kind: 'committed', receipt });
    expect(state.port.reconcile).toHaveBeenCalledWith(state.entry.id, expect.any(Function));
    state.current = false;
    expect(await state.host.reconcile()).toEqual({ kind: 'stale-context' });
  });
});
