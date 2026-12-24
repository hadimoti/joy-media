// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { emptyLookInstancesDocument } from '@joy-media/project-schema';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import type { WorkflowNodeV2 } from '@joy-media/project-schema';
import type { CommandTransaction, GraphTransaction } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import {
  DesktopProjectOpenGate,
  preparedPlanImportMessage,
  type PreparedPlanImportResult,
} from './desktop-project-open.js';
import { PairedTitleProjectAction } from './PairedTitleProjectAction.js';
import * as titleClient from './paired-title-client.js';
import * as savedFonts from './saved-project-fonts.js';
import type { DesktopProjectSaveStatus } from './desktop-project-open.js';
import {
  PROJECT_HEAD_BINDING_KEY_PREFIX,
  ProjectHeadLifecycle,
  type ProjectHeadLifecycleClient,
} from './project-head-lifecycle.js';
import type { ProjectHeadReadResult, ProjectHeadWriteRequest } from './project-head-client.js';
import {
  EditorSession,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
} from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import { assertSavedProjectExportCurrent, awaitExportSave } from './export-saved-project-guard.js';
import * as folderMedia from './folder-media-preview.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import {
  getCatalogProject,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import { loadAdoptedNativeEditorSessionDraft } from './native-editor-draft-adoption.js';
import type { AdoptedNativeDraftSession } from './native-editor-draft-adoption.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements ProjectWriterStorage {
  readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
}

const entry: ProjectCatalogEntry = {
  id: 'catalog-adoption-gate',
  title: 'Local copy',
  createdAt: '2026-11-24T00:00:00.000Z',
  updatedAt: '2026-11-24T00:00:00.000Z',
  timelineProjectId: 'timeline-adoption-gate',
  visualProjectId: 'visual-adoption-gate',
};
const nativeBundle: ProjectDocumentBundle = {
  timeline: { ...emptySpikeProject(), id: entry.timelineProjectId },
  visual: { ...createLegacyAnimationFixture(), id: entry.visualProjectId, title: 'External edit' },
  lookInstances: emptyLookInstancesDocument(entry.timelineProjectId),
};

const graphNode: WorkflowNodeV2 = {
  id: 'adopted-first-graph-edit',
  type: 'analysis.transcribe',
  schemaVersion: 1,
  label: 'First optional edit',
  inputs: [{ id: 'in', label: 'Audio', dataType: 'AudioArtifact', required: true }],
  outputs: [{ id: 'out', label: 'Transcript', dataType: 'Transcript', required: true }],
  config: {},
  executionPolicy: { requiredCapabilities: ['timeline.read'], requiresApproval: false },
};
const firstGraphEdit: GraphTransaction = {
  label: 'First graph edit',
  commands: [{ type: 'graph.node.create', payload: { node: graphNode } }],
};

let mounted: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  mounted?.remove();
  mounted = undefined;
  root = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function clickTitleAction(text: string): Promise<void> {
  const buttons = [...(mounted?.querySelectorAll('button') ?? [])];
  const button = buttons.find((item) => item.textContent?.trim() === text);
  if (button === undefined || button.disabled) throw new Error(`Missing action ${text}`);
  return act(async () => {
    button.click();
  });
}

async function mountTitleAction() {
  const storage = new MemoryStorage();
  const writer = { assertActive: () => undefined } as unknown as ProjectWriterHandle;
  let revision = 'rev-1';
  let draft = nativeBundle;
  let status: DesktopProjectSaveStatus | undefined;
  const invoke = vi
    .fn<(channel: string, payload: unknown) => Promise<unknown>>()
    .mockImplementation(async (_channel, payload) => {
      const request = payload as { verb: string };
      if (request.verb === 'prepared-plan-register') return { kind: 'registered' };
      if (request.verb === 'apply') {
        revision = 'rev-2';
        return { kind: 'applied', revision };
      }
      if (request.verb === 'undo') {
        revision = 'rev-3';
        return { kind: 'undone', revision };
      }
      return { kind: 'prepared' };
    });
  vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
  const native = {
    open: vi.fn(async () => ({
      kind: 'bound',
      projectId: entry.id,
      revision,
      bundle: nativeBundle,
      localState: 'matched',
    })),
    hasExternalRevision: vi.fn(async () => false),
    matchesConfirmedDraft: vi.fn(
      async (_revision: string, read: () => unknown) => read() === nativeBundle,
    ),
    save: vi.fn(),
    cancel: vi.fn(),
  };
  mounted = document.createElement('div');
  document.body.append(mounted);
  root = createRoot(mounted);
  await act(async () => {
    root?.render(
      createElement(DesktopProjectOpenGate, {
        entry,
        createLifecycle: async () => native as unknown as ProjectHeadLifecycle,
        storage,
        writer,
        onBack: () => undefined,
        children: (save) => {
          status = save;
          return save === undefined
            ? null
            : createElement(PairedTitleProjectAction, {
                save,
                readDraft: () => draft,
                onClose: () => undefined,
              });
        },
      }),
    );
  });
  expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.paired-title', {
    version: 1,
    verb: 'prepared-plan-register',
    projectId: entry.id,
    mountId: expect.any(String),
    revision: 'rev-1',
  });
  invoke.mockClear();
  const runTrackColor = () => {
    if (status?.pairedTitle === undefined) return Promise.reject(new Error('Missing paired title'));
    return status.pairedTitle.run(
      { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
      status.confirmedRevision,
      () => draft,
    );
  };
  return {
    invoke,
    native,
    storage,
    getStatus: () => status,
    editDraft: () => {
      draft = { ...nativeBundle, visual: { ...nativeBundle.visual, title: 'Unsaved work' } };
    },
    runTrackColor,
  };
}

async function mountRevisionObservation(preventReopen?: () => boolean, bundle = nativeBundle) {
  const storage = new MemoryStorage();
  const writer = {
    assertActive: () => undefined,
    guardStorage: (value: ProjectWriterStorage) => value,
    fence: 1,
  } as unknown as ProjectWriterHandle;
  const session = new EditorSession(storage, bundle.timeline, bundle.visual, {
    lookInstances: bundle.lookInstances,
  });
  let head: ProjectHeadReadResult = {
    kind: 'found',
    projectId: entry.id,
    revision: 'rev-1',
    bundle,
  };
  let pendingRead: Promise<ProjectHeadReadResult> | undefined;
  let onRead: (() => void) | undefined;
  let onHash: (() => void) | undefined;
  const saveDetailed = vi.fn<ProjectHeadLifecycleClient['saveDetailed']>(async (input) => {
    const request: ProjectHeadWriteRequest = { version: 1, requestKey: 'synthetic-save', ...input };
    if (head.kind !== 'found' || head.revision !== input.expectedRevision) {
      return {
        request,
        result: { kind: 'stale', currentRevision: head.kind === 'found' ? head.revision : null },
      };
    }
    head = { kind: 'found', projectId: entry.id, revision: 'rev-saved', bundle: input.bundle };
    return {
      request,
      result: {
        kind: 'saved',
        receipt: {
          projectId: entry.id,
          baseRevision: input.expectedRevision,
          resultingRevision: 'rev-saved',
        },
      },
    };
  });
  const lifecycle = new ProjectHeadLifecycle({
    client: {
      get: async () => {
        onRead?.();
        return pendingRead ?? head;
      },
      saveDetailed,
      resumePendingWithRequest: async () => ({ result: { kind: 'nothing-pending' } }),
    },
    storage,
    policyDigest: 'synthetic-policy',
    operationDigest: 'synthetic-save',
    hashBundle: async (bundle) => {
      onHash?.();
      return createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    },
  });
  let status: DesktopProjectSaveStatus | undefined;
  mounted = document.createElement('div');
  document.body.append(mounted);
  root = createRoot(mounted);
  await act(async () => {
    root?.render(
      createElement(DesktopProjectOpenGate, {
        entry,
        createLifecycle: async () => lifecycle,
        storage,
        writer,
        onBack: () => undefined,
        ...(preventReopen === undefined ? {} : { preventReopen }),
        children: (value) => {
          status = value;
          return createElement('output', null, value?.notice ?? 'ready');
        },
      }),
    );
  });
  return {
    storage,
    session,
    lifecycle,
    saveDetailed,
    getStatus: () => {
      if (status === undefined) throw new Error('Native workspace did not mount');
      return status;
    },
    getHead: () => head,
    setHead: (value: ProjectHeadReadResult) => {
      head = value;
    },
    setPendingRead: (value: Promise<ProjectHeadReadResult> | undefined) => {
      pendingRead = value;
    },
    setOnRead: (callback: (() => void) | undefined) => {
      onRead = callback;
    },
    setOnHash: (callback: (() => void) | undefined) => {
      onHash = callback;
    },
    switchProject: (next: ProjectCatalogEntry) =>
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry: next,
          createLifecycle: async () =>
            ({
              open: async () => ({
                kind: 'bound',
                projectId: next.id,
                revision: 'new-rev',
                bundle,
                localState: 'matched',
              }),
              cancel: () => undefined,
            }) as unknown as ProjectHeadLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: (value) => {
            status = value;
            return null;
          },
        }),
      ),
  };
}

async function mountDelayedTrackColor() {
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
    invoke: async (_c, p) => {
      if ((p as { verb: string }).verb === 'prepared-plan-register') return { kind: 'registered' };
      commit();
      signalStarted();
      await held;
      return { kind: 'applied', revision: 'rev-2' };
    },
  });
  const fixture = await mountRevisionObservation();
  const base = readCompleteEditorSessionBundle(fixture.session)!;
  const root = base.timeline.compositions.root!;
  const saved: ProjectDocumentBundle = {
    ...base,
    timeline: {
      ...base.timeline,
      compositions: {
        ...base.timeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
          ),
        },
      },
    },
  };
  const commit = () =>
    fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
  let pending!: Promise<string>;
  await act(async () => {
    pending = fixture
      .getStatus()
      .pairedTitle!.run(
        { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
        'rev-1',
        () => readCompleteEditorSessionBundle(fixture.session),
        { session: fixture.session, onProjected: () => undefined },
      );
    await started;
  });
  return { ...fixture, base, saved, release, pending };
}

function humanTrackColor(session: EditorSession, trackId: string) {
  const transaction: CommandTransaction = {
    label: `Color ${trackId}`,
    commands: [
      {
        type: 'timeline.setTrackLabelColor',
        payload: {
          compositionId: 'root',
          trackId,
          labelColor: 'rose',
        },
      },
    ],
  };
  const presentation = prepareTimelinePresentation(
    session.visualProject,
    audioStateFromProject(session.visualProject),
    session.timelineProject,
    transaction,
  );
  session.dispatchCompound(transaction.label, {
    timeline: transaction,
    document: presentation.project,
  });
}

async function enterTitle() {
  const input = mounted?.querySelector('input');
  if (!input) throw new Error('Missing title field');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
      input,
      'Synthetic title',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('Desktop project title UI', () => {
  const channel = 'desktop.media.project.folder.paired-title';
  it('F08 maps every import result to path-free feedback', () => {
    const coveredKinds: Record<PreparedPlanImportResult['kind'], true> = {
      applied: true,
      'already-applied': true,
      'already-applied-head-moved': true,
      cancelled: true,
      rejected: true,
      draft: true,
      'redo-blocked': true,
      busy: true,
      unavailable: true,
      'check-revision': true,
      stale: true,
      unknown: true,
      'applied-recovery-required': true,
      'receipt-unattributed': true,
    };
    const coveredReasons: Record<
      Extract<PreparedPlanImportResult, { kind: 'rejected' }>['reason'],
      true
    > = {
      'invalid-plan': true,
      'too-large': true,
      'not-a-file': true,
      unreadable: true,
      'wrong-project': true,
      'operation-rejected': true,
      'unsafe-path': true,
      'request-conflict': true,
      'request-retired': true,
      'project-trashed': true,
      'project-changed': true,
    };
    const results: PreparedPlanImportResult[] = [
      { kind: 'applied' },
      { kind: 'already-applied' },
      { kind: 'already-applied-head-moved' },
      { kind: 'cancelled' },
      { kind: 'draft' },
      { kind: 'redo-blocked' },
      { kind: 'busy' },
      { kind: 'unavailable' },
      { kind: 'check-revision' },
      { kind: 'stale' },
      { kind: 'unknown' },
      { kind: 'applied-recovery-required' },
      { kind: 'receipt-unattributed' },
      ...(
        [
          'invalid-plan',
          'too-large',
          'not-a-file',
          'unreadable',
          'wrong-project',
          'operation-rejected',
          'unsafe-path',
          'request-conflict',
          'request-retired',
          'project-trashed',
          'project-changed',
        ] as const
      ).map((reason) => ({ kind: 'rejected' as const, reason })),
    ];
    expect(new Set(results.map((result) => result.kind))).toEqual(
      new Set(Object.keys(coveredKinds)),
    );
    expect(
      new Set(results.flatMap((result) => (result.kind === 'rejected' ? [result.reason] : []))),
    ).toEqual(new Set(Object.keys(coveredReasons)));
    for (const result of results) {
      const message = preparedPlanImportMessage(result);
      if (result.kind === 'cancelled') expect(message).toBeUndefined();
      else {
        expect(message).toBeTruthy();
        expect(message).not.toMatch(/[\\/]|:\\|\.json/iu);
      }
    }
    expect(preparedPlanImportMessage({ kind: 'rejected', reason: 'unsafe-path' })).toBe(
      'Choose a plan file stored directly on a local drive.',
    );
    expect(preparedPlanImportMessage({ kind: 'rejected', reason: 'request-conflict' })).toBe(
      'This edit plan conflicts with an earlier request.',
    );
    expect(preparedPlanImportMessage({ kind: 'rejected', reason: 'request-retired' })).toBe(
      'This edit plan was already used and retired. Prepare a new plan.',
    );
    expect(preparedPlanImportMessage({ kind: 'rejected', reason: 'project-trashed' })).toBe(
      'This project is in the trash.',
    );
    expect(preparedPlanImportMessage({ kind: 'rejected', reason: 'project-changed' })).toBe(
      'The project folder changed. Reopen the project.',
    );
  });

  it('F01 revokes the old mount on project switch and never projects its late reply', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const invoke = vi.fn((_channel: string, payload: unknown) => {
      if ((payload as { verb: string }).verb === 'prepared-plan-register')
        return Promise.resolve({ kind: 'registered' });
      if ((payload as { verb: string }).verb === 'prepared-plan-revoke')
        return Promise.resolve({ kind: 'revoked' });
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const oldStatus = fixture.getStatus();
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const before = readCompleteEditorSessionBundle(fixture.session);
    const projected = vi.fn();
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = oldStatus.pairedTitle!.importPlan(
        'rev-1',
        () => readCompleteEditorSessionBundle(fixture.session),
        { session: fixture.session, onProjected: projected },
      );
      await invoked;
    });
    const importPayload = invoke.mock.calls[1]![1] as { mountId: string };
    expect(invoke.mock.calls[0]).toEqual([
      channel,
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: entry.id,
        mountId: importPayload.mountId,
        revision: 'rev-1',
      },
    ]);
    await act(async () => {
      fixture.switchProject({ ...entry, id: 'another-project' });
    });
    expect(invoke).toHaveBeenCalledWith(channel, {
      version: 1,
      verb: 'prepared-plan-revoke',
      projectId: entry.id,
      mountId: importPayload.mountId,
    });
    await act(async () => {
      release({
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      });
      expect((await pending).kind).not.toBe('applied');
    });
    expect(projected).not.toHaveBeenCalled();
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(before);
    expect(oldStatus.confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.getStatus().confirmedRevision).toBe('new-rev');
  });

  it('R2-01 refuses import when mount registration is refused', async () => {
    const invoke = vi.fn(async (_channel: string, payload: unknown) =>
      (payload as { verb: string }).verb === 'prepared-plan-register'
        ? { kind: 'refused' }
        : { kind: 'revoked' },
    );
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'unavailable' });
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls[0]).toEqual([
      channel,
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: entry.id,
        mountId: expect.any(String),
        revision: 'rev-1',
      },
    ]);
  });

  it.each([false, true])(
    'R4-01 re-announces once after a %s initial registration failure and revokes the latest mount',
    async (initialFailure) => {
      let registrations = 0;
      let imports = 0;
      const invoke = vi.fn(async (_channel: string, payload: unknown) => {
        const verb = (payload as { verb: string }).verb;
        if (verb === 'prepared-plan-register')
          return { kind: ++registrations === 1 && initialFailure ? 'refused' : 'registered' };
        if (verb === 'prepared-plan-revoke') return { kind: 'revoked' };
        imports++;
        return { kind: 'remount-required' };
      });
      vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
      const fixture = await mountRevisionObservation();
      await act(async () => {
        expect(
          await fixture
            .getStatus()
            .pairedTitle!.importPlan(
              'rev-1',
              () => readCompleteEditorSessionBundle(fixture.session),
              { session: fixture.session, onProjected: () => undefined },
            ),
        ).toEqual({ kind: 'unavailable' });
      });
      const calls = invoke.mock.calls.map(
        ([, payload]) => payload as { verb: string; mountId: string; revision?: string },
      );
      const mounts = calls.filter((call) => call.verb === 'prepared-plan-register');
      expect(mounts).toHaveLength(2);
      expect(mounts[0]!.mountId).not.toBe(mounts[1]!.mountId);
      expect(mounts[1]!.revision).toBe('rev-1');
      expect(imports).toBe(initialFailure ? 1 : 2);
      expect(calls.filter((call) => call.verb === 'prepared-plan-revoke')[0]!.mountId).toBe(
        mounts[0]!.mountId,
      );
      await act(async () => {
        root?.unmount();
        root = undefined;
      });
      expect(invoke).toHaveBeenLastCalledWith(channel, {
        version: 1,
        verb: 'prepared-plan-revoke',
        projectId: entry.id,
        mountId: mounts[1]!.mountId,
      });
    },
  );

  it.each([false, true])(
    'R4-01 retries successfully after remount or initial registration failure (%s)',
    async (initialFailure) => {
      let registrations = 0;
      let imports = 0;
      const invoke = vi.fn(async (_channel: string, payload: unknown) => {
        const verb = (payload as { verb: string }).verb;
        if (verb === 'prepared-plan-register')
          return { kind: ++registrations === 1 && initialFailure ? 'refused' : 'registered' };
        if (verb === 'prepared-plan-revoke') return { kind: 'revoked' };
        return { kind: ++imports === 1 && !initialFailure ? 'remount-required' : 'cancelled' };
      });
      vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
      const fixture = await mountRevisionObservation();
      await act(async () => {
        expect(
          await fixture
            .getStatus()
            .pairedTitle!.importPlan(
              'rev-1',
              () => readCompleteEditorSessionBundle(fixture.session),
              { session: fixture.session, onProjected: () => undefined },
            ),
        ).toEqual({ kind: 'cancelled' });
      });
      expect(registrations).toBe(2);
      expect(imports).toBe(initialFailure ? 1 : 2);
    },
  );

  it('R4-02 fences saves and does not project a moved head', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'applied-head-moved', revision: 'rev-3', appliedRevision: 'rev-2' },
    });
    const fixture = await mountRevisionObservation();
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: projected },
          ),
      ).toEqual({ kind: 'applied-recovery-required' });
      fixture.getStatus().requestSave();
    });
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.getStatus().recoveryHint).toBe(
      'The saved project changed. Check saved revision.',
    );
    expect(fixture.getStatus().notice).toBe(
      'Edit plan saved, but the saved project changed. Check saved revision to recover your local edits.',
    );
    expect(fixture.getStatus().beginApprovedWrite()).toBeUndefined();
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('R4-02 returns recovery for a moved head after the writer detaches', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        const verb = (p as { verb: string }).verb;
        if (verb === 'prepared-plan-register') return { kind: 'registered' };
        if (verb === 'prepared-plan-revoke') return { kind: 'revoked' };
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const fixture = await mountRevisionObservation();
    const projected = vi.fn();
    await act(async () => {
      const pending = fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: projected,
        });
      await invoked;
      root?.unmount();
      root = undefined;
      release({ kind: 'applied-head-moved', revision: 'rev-3', appliedRevision: 'rev-2' });
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(projected).not.toHaveBeenCalled();
  });

  it('F05 returns applied-recovery-required when Redo appears during the import reply', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: (_channel, payload) => {
        if ((payload as { verb: string }).verb === 'prepared-plan-register')
          return Promise.resolve({ kind: 'registered' });
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const fixture = await mountRevisionObservation();
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const projected = vi.fn();
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: projected,
        });
      await invoked;
    });
    fixture.session.replaceVisualProject({ ...fixture.session.visualProject, title: 'Redo edit' });
    fixture.session.undo();
    const draft = readCompleteEditorSessionBundle(fixture.session);
    const history = fixture.session.historyEntries;
    await act(async () => {
      release({
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      });
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(fixture.session.canRedo).toBe(true);
    expect(fixture.session.historyEntries).toEqual(history);
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(draft);
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
  });

  it('F04 fences an unattributed receipt for recovery without projecting', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'receipt-unattributed', revision: 'rev-2' },
    });
    const fixture = await mountRevisionObservation();
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: projected },
          ),
      ).toEqual({ kind: 'receipt-unattributed' });
    });
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.getStatus().notice).toContain('Check saved revision');
  });
  it('imports a verified plan as one undoable track color transaction', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        commit();
        return {
          kind: 'applied',
          revision: 'rev-2',
          plan: {
            digest: 'a'.repeat(64),
            compositionId: 'root',
            trackId: 'track-0',
            color: 'forest',
          },
        };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const base = readCompleteEditorSessionBundle(session)!;
    const rootComposition = base.timeline.compositions.root!;
    const expected = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...rootComposition,
            tracks: rootComposition.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const commit = () =>
      fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: expected });
    const projected = vi.fn();
    let result: PreparedPlanImportResult | undefined;
    await act(async () => {
      result = await fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(session), {
          session,
          onProjected: projected,
        });
    });
    expect(result).toEqual({ kind: 'applied' });
    expect(projected).toHaveBeenCalledOnce();
    expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
    expect(readCompleteEditorSessionBundle(session)).toEqual(expected);
    expect(session.canUndo).toBe(true);
    session.undo();
    expect(readCompleteEditorSessionBundle(session)).toEqual(base);
    expect(session.canUndo).toBe(false);
  });

  it('F03 projects a plan whose composition and track ids contain colons', async () => {
    const composition = nativeBundle.timeline.compositions.root!;
    const renamed = {
      ...composition,
      id: 'comp:1',
      tracks: composition.tracks.map((track, index) =>
        index === 0 ? { ...track, id: 'track:1' } : track,
      ),
    };
    const bundle = {
      ...nativeBundle,
      timeline: {
        ...nativeBundle.timeline,
        rootCompositionId: 'comp:1',
        compositions: { 'comp:1': renamed },
      },
    };
    const saved = {
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          'comp:1': {
            ...renamed,
            tracks: renamed.tracks.map((track) =>
              track.id === 'track:1' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return {
          kind: 'applied',
          revision: 'rev-2',
          plan: {
            digest: 'a'.repeat(64),
            compositionId: 'comp:1',
            trackId: 'track:1',
            color: 'forest',
          },
        };
      },
    });
    const fixture = await mountRevisionObservation(undefined, bundle);
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: projected },
          ),
      ).toEqual({ kind: 'applied' });
    });
    expect(projected).toHaveBeenCalledOnce();
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(saved);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
  });

  it('F02 re-select after apply reports already-applied without a new Undo entry', async () => {
    let calls = 0;
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        if (calls++ > 0) return { kind: 'already-applied', revision: 'rev-2' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return {
          kind: 'applied',
          revision: 'rev-2',
          plan: {
            digest: 'a'.repeat(64),
            compositionId: 'root',
            trackId: 'track-0',
            color: 'forest',
          },
        };
      },
    });
    const fixture = await mountRevisionObservation();
    const base = readCompleteEditorSessionBundle(fixture.session)!;
    const composition = base.timeline.compositions.root!;
    const saved = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const run = (revision: string) =>
      fixture
        .getStatus()
        .pairedTitle!.importPlan(revision, () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: () => undefined,
        });
    await act(async () => {
      expect(await run('rev-1')).toEqual({ kind: 'applied' });
    });
    const history = fixture.session.historyEntries.length;
    await act(async () => {
      expect(await run('rev-2')).toEqual({ kind: 'already-applied' });
    });
    expect(fixture.session.historyEntries.length).toBe(history);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
    await act(async () => {
      fixture.session.replaceVisualProject({
        ...fixture.session.visualProject,
        title: 'Later save',
      });
      fixture.getStatus().requestSave();
    });
    await vi.waitFor(() => expect(fixture.saveDetailed).toHaveBeenCalledOnce());
    expect(fixture.saveDetailed.mock.calls[0]![0].bundle.visual.title).toBe('Later save');
  });

  it('F06 a historical receipt keeps saved-font registration and paired actions live', async () => {
    vi.stubGlobal('joyDesktop', { channels: [] });
    vi.spyOn(savedFonts, 'supportsDesktopSavedProjectFonts').mockReturnValue(true);
    const dispose = vi.fn();
    const start = vi.spyOn(savedFonts, 'startDesktopSavedProjectFonts').mockReturnValue(dispose);
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'already-applied', revision: 'rev-1' },
    });
    const fixture = await mountRevisionObservation();
    expect(start).toHaveBeenCalledOnce();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'already-applied' });
    });
    expect(mounted?.querySelector('[role="status"]')?.textContent ?? '').not.toContain(
      'already applied',
    );
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    expect(fixture.getStatus().pairedTitle).toBeDefined();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'already-applied' });
    });
  });

  it('does not project a historical receipt or advance the witness', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'already-applied', revision: 'rev-2' },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const base = readCompleteEditorSessionBundle(session);
    const projected = vi.fn();
    let result: PreparedPlanImportResult | undefined;
    await act(async () => {
      result = await fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(session), {
          session,
          onProjected: projected,
        });
    });
    expect(result).toEqual({ kind: 'already-applied-head-moved' });
    expect(projected).not.toHaveBeenCalled();
    expect(readCompleteEditorSessionBundle(session)).toEqual(base);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.getStatus().notice).toBeUndefined();
  });

  it('R2-02 historical receipt with an advanced head fences saves without tearing down fonts', async () => {
    vi.stubGlobal('joyDesktop', { channels: [] });
    vi.spyOn(savedFonts, 'supportsDesktopSavedProjectFonts').mockReturnValue(true);
    const dispose = vi.fn();
    const start = vi.spyOn(savedFonts, 'startDesktopSavedProjectFonts').mockReturnValue(dispose);
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'already-applied', revision: 'rev-2' },
    });
    const fixture = await mountRevisionObservation();
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: projected },
          ),
      ).toEqual({ kind: 'already-applied-head-moved' });
      fixture.session.replaceVisualProject({ ...fixture.session.visualProject, title: 'Queued' });
      fixture.getStatus().requestSave();
    });
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('R3-03 keeps moved-head recovery visible through repeated failed polls until a successful check', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('joyDesktop', { channels: [] });
    vi.spyOn(savedFonts, 'supportsDesktopSavedProjectFonts').mockReturnValue(true);
    const dispose = vi.fn();
    const start = vi.spyOn(savedFonts, 'startDesktopSavedProjectFonts').mockReturnValue(dispose);
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'already-applied', revision: 'rev-2' },
    });
    const fixture = await mountRevisionObservation();
    const check = vi
      .spyOn(fixture.lifecycle, 'hasExternalRevision')
      .mockRejectedValue(new Error('offline'));
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'already-applied-head-moved' });
      fixture.session.replaceVisualProject({ ...fixture.session.visualProject, title: 'Queued' });
      fixture.getStatus().requestSave();
    });
    expect(fixture.getStatus().recoveryHint).toBe(
      'The saved project changed. Check saved revision.',
    );
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(check).toHaveBeenCalledTimes(3);
    expect(fixture.getStatus().recoveryHint).toBe(
      'The saved project changed. Check saved revision.',
    );
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    check.mockResolvedValue(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fixture.getStatus().recoveryHint).toBeUndefined();
    expect(fixture.getStatus().notice).toContain('newer saved revision');
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('R2-02 historical receipt with the same head stays informational and later saves drain', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind: 'already-applied', revision: 'rev-1' },
    });
    const fixture = await mountRevisionObservation();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'already-applied' });
      fixture.session.replaceVisualProject({ ...fixture.session.visualProject, title: 'Later' });
      fixture.getStatus().requestSave();
    });
    await vi.waitFor(() => expect(fixture.saveDetailed).toHaveBeenCalledOnce());
  });

  it('blocks redo and stale expected revisions before invoking main', async () => {
    const invoke = vi.fn(async (_c: string, p: unknown) =>
      (p as { verb: string }).verb === 'prepared-plan-register'
        ? { kind: 'registered' }
        : { kind: 'cancelled' },
    );
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const run = (revision: string) =>
      fixture
        .getStatus()
        .pairedTitle!.importPlan(revision, () => readCompleteEditorSessionBundle(session), {
          session,
          onProjected: () => undefined,
        });
    expect(await run('old')).toEqual({ kind: 'check-revision' });
    session.replaceVisualProject({ ...session.visualProject, title: 'Redo' });
    session.undo();
    expect(await run('rev-1')).toEqual({ kind: 'redo-blocked' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('F05 returns applied-recovery-required when the draft changes during the import reply', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return Promise.resolve({ kind: 'registered' });
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const projected = vi.fn();
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(session), {
          session,
          onProjected: projected,
        });
      await invoked;
    });
    session.replaceVisualProject({ ...session.visualProject, title: 'Local edit' });
    const history = session.historyEntries;
    await act(async () => {
      release({
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      });
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(projected).not.toHaveBeenCalled();
    expect(session.visualProject.title).toBe('Local edit');
    expect(session.historyEntries).toEqual(history);
    expect(session.canUndo).toBe(true);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.getStatus().notice).toContain('Check saved revision');
  });

  it('blocks concurrent imports while main is handling the first', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const invoke = vi.fn((_c: string, p: unknown) => {
      if ((p as { verb: string }).verb === 'prepared-plan-register')
        return Promise.resolve({ kind: 'registered' });
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const run = () =>
      fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: () => undefined,
        });
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = run();
      await invoked;
      expect(await run()).toEqual({ kind: 'busy' });
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => {
      release({ kind: 'cancelled' });
      expect(await pending).toEqual({ kind: 'cancelled' });
    });
  });

  it('refuses a draft while its autosave is pending', async () => {
    const invoke = vi.fn(async (_c: string, p: unknown) =>
      (p as { verb: string }).verb === 'prepared-plan-register'
        ? { kind: 'registered' }
        : { kind: 'cancelled' },
    );
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    let finishRead!: (value: ProjectHeadReadResult) => void;
    fixture.setPendingRead(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    fixture.session.replaceVisualProject({
      ...fixture.session.visualProject,
      title: 'Pending save',
    });
    await act(async () => {
      fixture.getStatus().requestSave();
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'draft' });
      expect(invoke).toHaveBeenCalledOnce();
      finishRead({ kind: 'found', projectId: entry.id, revision: 'rev-1', bundle: nativeBundle });
    });
  });

  it('keeps a local color edited during the dialog and does not project', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return Promise.resolve({ kind: 'registered' });
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const fixture = await mountRevisionObservation();
    const base = readCompleteEditorSessionBundle(fixture.session)!;
    const composition = base.timeline.compositions.root!;
    const saved = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const projected = vi.fn();
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: projected,
        });
      await invoked;
    });
    humanTrackColor(fixture.session, 'track-0');
    const local = readCompleteEditorSessionBundle(fixture.session);
    fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
    await act(async () => {
      release({
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      });
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(projected).not.toHaveBeenCalled();
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(local);
    expect(fixture.session.timelineProject.compositions.root!.tracks[0]!.labelColor).toBe('rose');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    fixture.session.undo();
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(base);
    expect(fixture.session.canUndo).toBe(false);
  });

  it.each(['cancelled', 'rejected', 'already-applied'] as const)(
    'releases the write fence after %s so a later save drains',
    async (kind) => {
      vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
        invoke: async (_c, p) => {
          if ((p as { verb: string }).verb === 'prepared-plan-register')
            return { kind: 'registered' };
          return kind === 'already-applied'
            ? { kind, revision: 'rev-1' }
            : kind === 'rejected'
              ? { kind, reason: 'invalid-plan' }
              : { kind };
        },
      });
      const fixture = await mountRevisionObservation();
      await act(async () => {
        expect(
          await fixture
            .getStatus()
            .pairedTitle!.importPlan(
              'rev-1',
              () => readCompleteEditorSessionBundle(fixture.session),
              { session: fixture.session, onProjected: () => undefined },
            ),
        ).toEqual(kind === 'rejected' ? { kind, reason: 'invalid-plan' } : { kind });
        fixture.session.replaceVisualProject({
          ...fixture.session.visualProject,
          title: 'Later save',
        });
        fixture.getStatus().requestSave();
      });
      await vi.waitFor(() => expect(fixture.saveDetailed).toHaveBeenCalledOnce());
      expect(fixture.saveDetailed.mock.calls[0]![0].bundle.visual.title).toBe('Later save');
    },
  );

  it('keeps later saves fenced when a thrown bridge leaves the outcome unknown', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        throw new Error('bridge failure');
      },
    });
    const fixture = await mountRevisionObservation();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: () => undefined },
          ),
      ).toEqual({ kind: 'unknown' });
      fixture.session.replaceVisualProject({
        ...fixture.session.visualProject,
        title: 'Later save',
      });
      fixture.getStatus().requestSave();
    });
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('ignores a late applied reply after unmount', async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const invoke = vi.fn((_channel: string, payload: unknown) => {
      if ((payload as { verb: string }).verb === 'prepared-plan-register')
        return Promise.resolve({ kind: 'registered' });
      if ((payload as { verb: string }).verb === 'prepared-plan-revoke')
        return Promise.resolve({ kind: 'revoked' });
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const status = fixture.getStatus();
    const base = readCompleteEditorSessionBundle(fixture.session);
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const projected = vi.fn();
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = status.pairedTitle!.importPlan(
        'rev-1',
        () => readCompleteEditorSessionBundle(fixture.session),
        { session: fixture.session, onProjected: projected },
      );
      await invoked;
      root?.unmount();
      root = undefined;
      release({
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      });
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(projected).not.toHaveBeenCalled();
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(base);
    expect(status.confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(invoke).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({ verb: 'prepared-plan-revoke', projectId: entry.id }),
    );
  });

  it('R2 unmount during confirmProjectedHead returns applied-recovery-required and leaves witness unchanged', async () => {
    const invoke = vi.fn(async (_c: string, p: unknown) => {
      const verb = (p as { verb: string }).verb;
      if (verb === 'prepared-plan-register') return { kind: 'registered' };
      if (verb === 'prepared-plan-revoke') return { kind: 'revoked' };
      fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
      return {
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      };
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const base = readCompleteEditorSessionBundle(fixture.session)!;
    const composition = base.timeline.compositions.root!;
    const saved = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(fixture.lifecycle, 'confirmProjectedHead').mockImplementation(async () => {
      started();
      await held;
      return true;
    });
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const storageBefore = new Map(fixture.storage.values);
    let pending!: Promise<PreparedPlanImportResult>;
    await act(async () => {
      pending = fixture
        .getStatus()
        .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(fixture.session), {
          session: fixture.session,
          onProjected: () => undefined,
        });
      await entered;
      root?.unmount();
      root = undefined;
      release();
      expect(await pending).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    // Review item: projection precedes saved-head confirmation, so recovery keeps the projected local draft.
    const withoutTimelineLog = (values: Map<string, string>) =>
      new Map([...values].filter(([key]) => key !== TIMELINE_PROJECT_LOG_KEY));
    expect(withoutTimelineLog(fixture.storage.values)).toEqual(withoutTimelineLog(storageBefore));
    const timelineLog = JSON.parse(fixture.storage.getItem(TIMELINE_PROJECT_LOG_KEY)!);
    const timelineLogBefore = JSON.parse(storageBefore.get(TIMELINE_PROJECT_LOG_KEY)!);
    const projectLog = timelineLog.projects[entry.timelineProjectId];
    const projectLogBefore = timelineLogBefore.projects[entry.timelineProjectId];
    expect(projectLog.snapshots).toEqual(projectLogBefore.snapshots);
    expect(projectLog.transactions).toHaveLength(projectLogBefore.transactions.length + 1);
    expect(projectLog.transactions.at(-1).payload.commands).toHaveLength(1);
    expect(projectLog.transactions.at(-1).payload.commands[0]).toMatchObject({
      type: 'timeline.setTrackLabelColor',
      payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
    });
    expect(invoke).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({ verb: 'prepared-plan-revoke', projectId: entry.id }),
    );
  });

  it('F01 revokes on unmount while verifying the returned saved head', async () => {
    const invoke = vi.fn(async (_channel: string, payload: unknown) => {
      if ((payload as { verb: string }).verb === 'prepared-plan-register')
        return { kind: 'registered' };
      if ((payload as { verb: string }).verb === 'prepared-plan-revoke') return { kind: 'revoked' };
      fixture.setOnRead(() => {
        fixture.setOnRead(undefined);
        root?.unmount();
        root = undefined;
      });
      return {
        kind: 'applied',
        revision: 'rev-2',
        plan: {
          digest: 'a'.repeat(64),
          compositionId: 'root',
          trackId: 'track-0',
          color: 'forest',
        },
      };
    });
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const base = readCompleteEditorSessionBundle(fixture.session)!;
    const composition = base.timeline.compositions.root!;
    const saved = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan(
            'rev-1',
            () => readCompleteEditorSessionBundle(fixture.session),
            { session: fixture.session, onProjected: projected },
          ),
      ).toEqual({ kind: 'applied-recovery-required' });
    });
    expect(invoke).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({ verb: 'prepared-plan-revoke' }),
    );
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
  });

  it.each(['stale', 'unknown'])('reports %s without changing the draft', async (kind) => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) =>
        (p as { verb: string }).verb === 'prepared-plan-register'
          ? { kind: 'registered' }
          : { kind },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const before = readCompleteEditorSessionBundle(session);
    const projected = vi.fn();
    await act(async () => {
      expect(
        await fixture
          .getStatus()
          .pairedTitle!.importPlan('rev-1', () => readCompleteEditorSessionBundle(session), {
            session,
            onProjected: projected,
          }),
      ).toEqual({ kind });
    });
    expect(readCompleteEditorSessionBundle(session)).toEqual(before);
    expect(projected).not.toHaveBeenCalled();
    expect(fixture.getStatus().notice).toContain('Check saved revision');
  });
  it('projects the verified saved track color in the mounted session without losing earlier Undo', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        commit();
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    // A prior editor history entry must remain reachable after the paired edit.
    session.replaceVisualProject({ ...session.visualProject, title: 'Previous edit' });
    session.undo();
    session.redo();
    const base = readCompleteEditorSessionBundle(session)!;
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    const current = fixture.getStatus().confirmedRevision;
    const tracks = base.timeline.compositions.root!.tracks;
    const expected = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...base.timeline.compositions.root!,
            tracks: tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const commit = () =>
      fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: expected });
    let result = '';
    await act(async () => {
      result = await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          current,
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(result).toBe('applied');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(readCompleteEditorSessionBundle(session)).toEqual(expected);
    session.undo();
    expect(session.timelineProject.compositions.root!.tracks[0]!.labelColor).toBeUndefined();
    expect(session.visualProject.title).toBe('Previous edit');
    session.undo();
    expect(session.visualProject.title).toBe(nativeBundle.visual.title);
  });

  it('refuses a mismatched saved bundle without advancing its witness or changing the session', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        commit();
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const base = readCompleteEditorSessionBundle(session)!;
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const commit = () =>
      fixture.setHead({
        kind: 'found',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: { ...base, visual: { ...base.visual, title: 'Unreviewed change' } },
      });
    await act(async () => {
      await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-1',
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(readCompleteEditorSessionBundle(session)).toEqual(base);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('does not start a paired CLI command while the editor has Redo', async () => {
    const invoke = vi.fn(async (_c: string, p: unknown) =>
      (p as { verb: string }).verb === 'prepared-plan-register'
        ? { kind: 'registered' }
        : { kind: 'applied', revision: 'rev-2' },
    );
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    session.replaceVisualProject({ ...session.visualProject, title: 'Redo me' });
    session.undo();
    expect(session.canRedo).toBe(true);
    let outcome = '';
    await act(async () => {
      outcome = await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-1',
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(outcome).toBe('redo-blocked');
    expect(invoke).toHaveBeenCalledOnce();
    expect(session.canRedo).toBe(true);
    expect(fixture.getStatus().notice).toBeUndefined();
    session.redo();
    expect(session.visualProject.title).toBe('Redo me');
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('rechecks Redo after asynchronous draft validation and before the CLI call', async () => {
    const invoke = vi.fn(async (_c: string, p: unknown) =>
      (p as { verb: string }).verb === 'prepared-plan-register'
        ? { kind: 'registered' }
        : { kind: 'applied', revision: 'rev-2' },
    );
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({ invoke });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    fixture.setOnHash(() => {
      fixture.setOnHash(undefined);
      session.replaceVisualProject({ ...session.visualProject, title: 'Late Redo' });
      session.undo();
    });
    let outcome = '';
    await act(async () => {
      outcome = await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-1',
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(outcome).toBe('redo-blocked');
    expect(invoke).toHaveBeenCalledOnce();
    expect(session.canRedo).toBe(true);
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
  });

  it('keeps the editor mounted when Redo appears during the CLI reply and the operator checks the saved revision', async () => {
    const fixture = await mountDelayedTrackColor();
    fixture.session.replaceVisualProject({ ...fixture.session.visualProject, title: 'Late Redo' });
    fixture.session.undo();
    expect(fixture.session.canRedo).toBe(true);
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    await act(async () => {
      fixture.release();
      await fixture.pending;
    });
    const mountedEditor = mounted?.querySelector('output');
    await act(async () => {
      fixture.getStatus().reopen();
    });
    expect(mounted?.querySelector('output')).toBe(mountedEditor);
    expect(fixture.session.canRedo).toBe(true);
    expect(fixture.getStatus().notice).toContain('Redo');
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    fixture.session.redo();
    await act(async () => {
      fixture.getStatus().reopen();
    });
    expect(mounted?.textContent).toContain('saved revision and your local draft differ');
    expect(fixture.session.visualProject.title).toBe('Late Redo');
  });

  it('keeps the editor mounted when the active workspace reports a pending Monitor draft', async () => {
    let pendingDraft = true;
    const fixture = await mountRevisionObservation(() => pendingDraft);
    const mountedEditor = mounted?.querySelector('output');
    await act(async () => {
      fixture.getStatus().reopen();
    });
    expect(mounted?.querySelector('output')).toBe(mountedEditor);
    expect(fixture.getStatus().notice).toContain('draft');
    pendingDraft = false;
    await act(async () => {
      fixture.getStatus().reopen();
    });
    expect(mounted?.querySelector('output')).not.toBe(mountedEditor);
  });

  it('keeps a later overlapping human color and the saved CLI color as separate drafts', async () => {
    const fixture = await mountDelayedTrackColor();
    const witness = fixture.storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`);
    humanTrackColor(fixture.session, 'track-0');
    const human = readCompleteEditorSessionBundle(fixture.session);
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    let outcome = '';
    await act(async () => {
      fixture.release();
      outcome = await fixture.pending;
    });
    expect(outcome).toBe('conflict');
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(human);
    expect(fixture.session.timelineProject.compositions.root!.tracks[0]!.labelColor).toBe('rose');
    expect(fixture.getHead()).toMatchObject({ revision: 'rev-2', bundle: fixture.saved });
    expect(fixture.getStatus().notice).toContain('Track color conflict');
    expect(fixture.storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`)).toBe(witness);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('saves a different-track human color on top of the exact CLI head', async () => {
    const fixture = await mountDelayedTrackColor();
    humanTrackColor(fixture.session, 'track-1');
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    await act(async () => {
      fixture.release();
      await fixture.pending;
    });
    await vi.waitFor(() => expect(fixture.getStatus().confirmedRevision).toBe('rev-saved'));
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(fixture.saveDetailed).toHaveBeenCalledOnce();
    expect(fixture.saveDetailed.mock.calls[0]![0].expectedRevision).toBe('rev-2');
    const saved = fixture.getHead();
    expect(saved.kind).toBe('found');
    if (saved.kind !== 'found') throw new Error('Expected a saved merged head');
    expect(
      saved.bundle.timeline.compositions.root!.tracks.map((track) => track.labelColor),
    ).toEqual(['forest', 'rose']);
    expect(
      saved.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'track-1')
        ?.labelColor,
    ).toBe('rose');
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(saved.bundle);
    fixture.session.undo();
    expect(
      fixture.session.timelineProject.compositions.root!.tracks.map((track) => track.labelColor),
    ).toEqual([undefined, 'rose']);
    fixture.session.undo();
    expect(
      fixture.session.timelineProject.compositions.root!.tracks.map((track) => track.labelColor),
    ).toEqual([undefined, undefined]);
  });

  it('does not label an overlap as a conflict when the native result does not match the reviewed command', async () => {
    const fixture = await mountDelayedTrackColor();
    humanTrackColor(fixture.session, 'track-0');
    const human = readCompleteEditorSessionBundle(fixture.session);
    fixture.setHead({
      kind: 'found',
      projectId: entry.id,
      revision: 'rev-2',
      bundle: {
        ...fixture.saved,
        visual: { ...fixture.saved.visual, title: 'Different saved operation' },
      },
    });
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    let outcome = '';
    await act(async () => {
      fixture.release();
      outcome = await fixture.pending;
    });
    expect(outcome).not.toBe('conflict');
    expect(fixture.getStatus().notice).not.toContain('Track color conflict');
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(human);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('does not classify an overlap if the local draft changes during the native-head check', async () => {
    const fixture = await mountDelayedTrackColor();
    humanTrackColor(fixture.session, 'track-0');
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    let finishRead!: (head: ProjectHeadReadResult) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    let startedRead!: () => void;
    const started = new Promise<void>((resolve) => {
      startedRead = resolve;
    });
    fixture.setOnRead(startedRead);
    await act(async () => {
      fixture.release();
      await started;
    });
    humanTrackColor(fixture.session, 'track-1');
    const latest = readCompleteEditorSessionBundle(fixture.session);
    let outcome = '';
    await act(async () => {
      finishRead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: fixture.saved });
      outcome = await fixture.pending;
    });
    expect(outcome).not.toBe('conflict');
    expect(fixture.getStatus().notice).not.toContain('Track color conflict');
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(latest);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('does not classify an overlap with inconsistent target deck metadata', async () => {
    const fixture = await mountDelayedTrackColor();
    humanTrackColor(fixture.session, 'track-0');
    const visual = fixture.session.visualProject;
    fixture.session.replaceVisualProject({
      ...visual,
      timelineTrackDeck: {
        ...visual.timelineTrackDeck!,
        rows: visual.timelineTrackDeck!.rows.map((row) =>
          row.trackId === 'track-0' ? { ...row, labelColor: 'mango' as const } : row,
        ),
      },
    });
    const human = readCompleteEditorSessionBundle(fixture.session);
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    let outcome = '';
    await act(async () => {
      fixture.release();
      outcome = await fixture.pending;
    });
    expect(outcome).not.toBe('conflict');
    expect(fixture.getStatus().notice).not.toContain('Track color conflict');
    expect(readCompleteEditorSessionBundle(fixture.session)).toEqual(human);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('keeps a projected draft fenced if the native head advances before witness confirmation', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const base = readCompleteEditorSessionBundle(session)!;
    const root = base.timeline.compositions.root!;
    const saved: ProjectDocumentBundle = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    await act(async () => {
      await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-1',
          () => readCompleteEditorSessionBundle(session),
          {
            session,
            onProjected: () =>
              fixture.setHead({
                kind: 'found',
                projectId: entry.id,
                revision: 'rev-3',
                bundle: { ...saved, visual: { ...saved.visual, title: 'Later native edit' } },
              }),
          },
        );
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.labelColor).toBe('forest');
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.getHead()).toMatchObject({
      revision: 'rev-3',
      bundle: { visual: { title: 'Later native edit' } },
    });
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('does not advance the witness if the native head moves while the confirmed bundle is hashed', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    const base = readCompleteEditorSessionBundle(session)!;
    const root = base.timeline.compositions.root!;
    const saved: ProjectDocumentBundle = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
    };
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    await act(async () => {
      await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-1',
          () => readCompleteEditorSessionBundle(session),
          {
            session,
            onProjected: () =>
              fixture.setOnHash(() => {
                fixture.setHead({
                  kind: 'found',
                  projectId: entry.id,
                  revision: 'rev-3',
                  bundle: { ...saved, visual: { ...saved.visual, title: 'Later native edit' } },
                });
              }),
          },
        );
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.labelColor).toBe('forest');
    expect(fixture.getHead()).toMatchObject({ revision: 'rev-3' });
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
  });

  it('projects and undoes the color and existing visual deck row as one history entry', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    humanTrackColor(session, 'track-0');
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    const base = readCompleteEditorSessionBundle(session)!;
    const root = base.timeline.compositions.root!;
    const deck = base.visual.timelineTrackDeck!;
    const saved: ProjectDocumentBundle = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
      visual: {
        ...base.visual,
        timelineTrackDeck: {
          ...deck,
          rows: deck.rows.map((row) =>
            row.trackId === 'track-0' ? { ...row, labelColor: 'forest' as const } : row,
          ),
        },
      },
    };
    await act(async () => {
      await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-saved',
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
    expect(readCompleteEditorSessionBundle(session)).toEqual(saved);
    session.undo();
    expect(readCompleteEditorSessionBundle(session)).toEqual(base);
    session.redo();
    expect(readCompleteEditorSessionBundle(session)).toEqual(saved);
  });

  it('rolls back a failed two-document projection and leaves the native revision fenced', async () => {
    vi.spyOn(titleClient, 'getPairedTitleBridge').mockReturnValue({
      invoke: async (_c, p) => {
        if ((p as { verb: string }).verb === 'prepared-plan-register')
          return { kind: 'registered' };
        fixture.setHead({ kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: saved });
        return { kind: 'applied', revision: 'rev-2' };
      },
    });
    const fixture = await mountRevisionObservation();
    const session = fixture.session;
    humanTrackColor(session, 'track-0');
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    const base = readCompleteEditorSessionBundle(session)!;
    const root = base.timeline.compositions.root!;
    const deck = base.visual.timelineTrackDeck!;
    const saved: ProjectDocumentBundle = {
      ...base,
      timeline: {
        ...base.timeline,
        compositions: {
          ...base.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'forest' as const } : track,
            ),
          },
        },
      },
      visual: {
        ...base.visual,
        timelineTrackDeck: {
          ...deck,
          rows: deck.rows.map((row) =>
            row.trackId === 'track-0' ? { ...row, labelColor: 'forest' as const } : row,
          ),
        },
      },
    };
    const timelineBefore = fixture.storage.getItem(TIMELINE_PROJECT_LOG_KEY);
    const visualBefore = fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY);
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witness = fixture.storage.getItem(witnessKey);
    const setItem = fixture.storage.setItem.bind(fixture.storage);
    let fail = true;
    vi.spyOn(fixture.storage, 'setItem').mockImplementation((key, value) => {
      if (key === VISUAL_OBJECT_PROJECT_LOG_KEY && fail) {
        fail = false;
        throw new Error('synthetic interrupted browser write');
      }
      setItem(key, value);
    });
    await act(async () => {
      await fixture
        .getStatus()
        .pairedTitle!.run(
          { verb: 'track-color', compositionId: 'root', trackId: 'track-0', color: 'forest' },
          'rev-saved',
          () => readCompleteEditorSessionBundle(session),
          { session, onProjected: () => undefined },
        );
    });
    expect(fail).toBe(false);
    expect(readCompleteEditorSessionBundle(session)).toEqual(base);
    expect(fixture.storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(timelineBefore);
    expect(fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(visualBefore);
    expect(fixture.storage.getItem(witnessKey)).toBe(witness);
    expect(fixture.getStatus().notice).toContain('Check saved revision');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-saved');
  });
  it('refuses a dirty draft before a saved track color action reaches main', async () => {
    const { invoke, editDraft, getStatus, runTrackColor } = await mountTitleAction();
    editDraft();
    let result = '';
    await act(async () => {
      result = await runTrackColor();
    });
    expect(result).toBe('draft');
    expect(invoke).not.toHaveBeenCalled();
    expect(getStatus()?.confirmedRevision).toBe('rev-1');
  });

  it('keeps the draft fenced with track-color wording when its outcome is unknown', async () => {
    const { invoke, getStatus, storage, runTrackColor } = await mountTitleAction();
    storage.setItem('fixture-draft', 'Unsaved work');
    invoke.mockRejectedValueOnce(new Error('lost response'));
    await act(async () => {
      await runTrackColor();
    });
    expect(getStatus()?.notice).toContain('The track color outcome could not be confirmed');
    expect(getStatus()?.beginApprovedWrite()).toBeUndefined();
    expect(storage.getItem('fixture-draft')).toBe('Unsaved work');
  });

  it('fences the editor after a confirmed saved track color change', async () => {
    const { invoke, getStatus, runTrackColor } = await mountTitleAction();
    invoke.mockResolvedValueOnce({ kind: 'applied', revision: 'rev-2' });
    await act(async () => {
      await runTrackColor();
    });
    expect(invoke).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({
        verb: 'track-color',
        projectId: entry.id,
        expectedRevision: 'rev-1',
        color: 'forest',
      }),
    );
    expect(getStatus()?.notice).toContain('Track color saved. Check saved revision');
    expect(getStatus()?.beginApprovedWrite()).toBeUndefined();
  });

  it('requires explicit prepare, apply, reopen and undo on confirmed revisions', async () => {
    const { invoke, native } = await mountTitleAction();
    expect(invoke).not.toHaveBeenCalled();
    await enterTitle();
    expect(invoke).not.toHaveBeenCalled();
    await clickTitleAction('Prepare title');
    await clickTitleAction('Apply title');
    expect(mounted?.textContent).toContain('Title applied to the saved project.');
    expect(native.open).toHaveBeenCalledOnce();
    await clickTitleAction('Check saved revision');
    await clickTitleAction('Undo title');
    expect(mounted?.textContent).toContain('Title undone in the saved project.');
    expect(invoke.mock.calls).toEqual([
      [
        channel,
        {
          version: 1,
          projectId: entry.id,
          expectedRevision: 'rev-1',
          verb: 'prepare',
          title: 'Synthetic title',
        },
      ],
      [channel, { version: 1, projectId: entry.id, expectedRevision: 'rev-1', verb: 'apply' }],
      [
        channel,
        {
          version: 1,
          verb: 'prepared-plan-revoke',
          projectId: entry.id,
          mountId: expect.any(String),
        },
      ],
      [
        channel,
        {
          version: 1,
          verb: 'prepared-plan-register',
          projectId: entry.id,
          mountId: expect.any(String),
          revision: 'rev-2',
        },
      ],
      [channel, { version: 1, projectId: entry.id, expectedRevision: 'rev-2', verb: 'undo' }],
    ]);
  });

  it('blocks a draft before IPC and pauses a queued save after a lost apply reply', async () => {
    const { invoke, native, storage, getStatus, editDraft } = await mountTitleAction();
    await enterTitle();
    await clickTitleAction('Prepare title');
    let loseReply!: (error: Error) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          loseReply = reject;
        }),
    );
    await clickTitleAction('Apply title');
    await act(async () => {
      editDraft();
      storage.setItem('fixture-draft', 'Unsaved work');
      getStatus()?.requestSave();
      loseReply(new Error('IPC disconnected'));
    });
    expect(mounted?.textContent).toContain('The title outcome could not be confirmed.');
    expect(getStatus()?.confirmedRevision).toBe('rev-1');
    expect(getStatus()?.beginApprovedWrite()).toBeUndefined();
    expect(native.save).not.toHaveBeenCalled();
    expect(storage.getItem('fixture-draft')).toBe('Unsaved work');
    expect(invoke).toHaveBeenCalledTimes(2);
    await clickTitleAction('Check saved revision');
    await enterTitle();
    await clickTitleAction('Prepare title');
    expect(mounted?.textContent).toContain('Wait for your draft to save');
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(invoke.mock.calls[2]).toEqual([
      channel,
      {
        version: 1,
        verb: 'prepared-plan-revoke',
        projectId: entry.id,
        mountId: expect.any(String),
      },
    ]);
    expect(invoke.mock.calls[3]).toEqual([
      channel,
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: entry.id,
        mountId: expect.any(String),
        revision: 'rev-1',
      },
    ]);
  });

  it('routes a stale revision to recovery without reporting a saved title', async () => {
    const { invoke, getStatus } = await mountTitleAction();
    invoke.mockResolvedValueOnce({ kind: 'stale', currentRevision: 'rev-2' });
    await enterTitle();
    await clickTitleAction('Prepare title');
    expect(mounted?.textContent).toContain('The saved revision changed.');
    expect(mounted?.textContent).not.toContain('Title prepared');
    expect(getStatus()?.confirmedRevision).toBe('rev-1');
    expect(invoke).toHaveBeenCalledOnce();
  });
});

describe('Desktop project open adoption', () => {
  it('opens an explicitly chosen saved revision with no local draft while preserving earlier bytes', async () => {
    const storage = new MemoryStorage();
    const orphan = `joy-media.native-editor-draft.v1:data:${encodeURIComponent(entry.id)}:1:${encodeURIComponent(TIMELINE_PROJECT_LOG_KEY)}`;
    storage.setItem(orphan, 'prior recovery bytes');
    storage.setItem(VISUAL_OBJECT_PROJECT_LOG_KEY, 'legacy recovery bytes');
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'unavailable',
      })),
      verifyProjectedHead: vi.fn(async () => true),
      cancel: vi.fn(),
    };
    const verify = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'matched',
      })),
      verifyProjectedHead: vi.fn(async () => true),
      cancel: vi.fn(),
    };
    const createLifecycle = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(verify);
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: (_status, draft) =>
            createElement('output', null, draft?.session.visualProject.title ?? 'not mounted'),
        }),
      );
    });
    expect(mounted.textContent).toContain('Download editable recovery package');
    await clickTitleAction('Open saved revision');
    await vi.waitFor(() =>
      expect(mounted?.querySelector('output')?.textContent).toBe('External edit'),
    );
    expect(first.verifyProjectedHead).toHaveBeenCalledWith(
      nativeBundle,
      'rev-2',
      expect.any(Function),
    );
    expect(verify.verifyProjectedHead).toHaveBeenCalledWith(
      nativeBundle,
      'rev-2',
      expect.any(Function),
    );
    expect(storage.getItem(orphan)).toBe('prior recovery bytes');
    expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe('legacy recovery bytes');
  });

  it('keeps recovery available if the selected saved revision changed', async () => {
    const storage = new MemoryStorage();
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'unavailable',
      })),
      verifyProjectedHead: vi.fn(async () => false),
      cancel: vi.fn(),
    };
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle: async () => first as unknown as ProjectHeadLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: () => createElement('output', null, 'mounted'),
        }),
      );
    });
    await clickTitleAction('Open saved revision');
    expect(mounted.textContent).toContain('Could not open this saved revision');
    expect(mounted.textContent).toContain('Download editable recovery package');
    expect(mounted.querySelector('output')).toBeNull();
    expect(loadAdoptedNativeEditorSessionDraft(storage, entry, writer).kind).toBe('missing');
  });

  it('re-enables recovery download if the writer is revoked during a saved-head check', async () => {
    const storage = new MemoryStorage();
    let active = true;
    let finish!: (value: boolean) => void;
    const verification = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const writer = {
      assertActive: () => {
        if (!active) throw new Error('Writer revoked');
      },
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'unavailable',
      })),
      verifyProjectedHead: vi.fn(() => verification),
      cancel: vi.fn(),
    };
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle: async () => first as unknown as ProjectHeadLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: () => createElement('output', null, 'mounted'),
        }),
      );
    });
    await clickTitleAction('Open saved revision');
    const download = [...mounted.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download editable recovery package',
    );
    expect(download?.disabled).toBe(true);
    await act(async () => {
      active = false;
      finish(true);
      await verification;
    });
    expect(download?.disabled).toBe(false);
    expect(mounted.querySelector('output')).toBeNull();
    expect(loadAdoptedNativeEditorSessionDraft(storage, entry, writer).kind).toBe('unavailable');
  });

  it('never offers saved-revision adoption for an actual local conflict', async () => {
    const storage = new MemoryStorage();
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'conflict',
        projectId: entry.id,
        headRevision: 'rev-2',
        headBundle: nativeBundle,
        localBundle: nativeBundle,
      })),
      cancel: vi.fn(),
    };
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle: async () => first as unknown as ProjectHeadLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: () => createElement('output', null, 'mounted'),
        }),
      );
    });
    expect(mounted.textContent).toContain('saved revision and your local draft differ');
    expect(
      [...mounted.querySelectorAll('button')].some(
        (button) => button.textContent === 'Open saved revision',
      ),
    ).toBe(false);
  });

  it('does not mount if the head changes after draft adoption', async () => {
    const storage = new MemoryStorage();
    storage.setItem(VISUAL_OBJECT_PROJECT_LOG_KEY, 'legacy recovery bytes');
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'unavailable',
      })),
      verifyProjectedHead: vi.fn(async () => true),
      cancel: vi.fn(),
    };
    const verify = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-3',
        bundle: nativeBundle,
        localState: 'matched',
      })),
      cancel: vi.fn(),
    };
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(verify),
          storage,
          writer,
          onBack: () => undefined,
          children: () => createElement('output', null, 'mounted'),
        }),
      );
    });
    await clickTitleAction('Open saved revision');
    expect(mounted.textContent).toContain('Could not open this saved revision');
    expect(mounted.textContent).toContain('Download editable recovery package');
    expect(mounted.querySelector('output')).toBeNull();
    expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe('legacy recovery bytes');
    expect(verify.cancel).toHaveBeenCalledOnce();
  });

  it.each(['before confirmation', 'during confirmation'] as const)(
    'does not accept or save over a changed browser projection %s',
    async (timing) => {
      const storage = new MemoryStorage();
      const writer = { assertActive: () => undefined } as unknown as ProjectWriterHandle;
      const projected: ProjectDocumentBundle = {
        ...nativeBundle,
        visual: { ...nativeBundle.visual, title: 'Projected edit' },
      };
      const browserStorage = new MemoryStorage();
      const session = new EditorSession(browserStorage, projected.timeline, projected.visual, {
        lookInstances: projected.lookInstances,
      });
      const projectedRevision = session.projectRevisionId;
      const editDraft = () =>
        session.replaceVisualProject({
          ...session.visualProject,
          title: 'Newer human edit',
        });
      let head = {
        kind: 'found' as const,
        projectId: entry.id,
        revision: 'rev-1',
        bundle: nativeBundle,
      };
      let releaseHash!: () => void;
      let markHashStarted!: () => void;
      const hashStarted = new Promise<void>((resolve) => {
        markHashStarted = resolve;
      });
      const hashReleased = new Promise<void>((resolve) => {
        releaseHash = resolve;
      });
      const saveDetailed = vi.fn(async () => {
        throw new Error('Unexpected native save');
      });
      const lifecycle = new ProjectHeadLifecycle({
        client: {
          get: async () => head,
          saveDetailed,
          resumePendingWithRequest: async () => ({ result: { kind: 'nothing-pending' as const } }),
        },
        storage,
        policyDigest: 'synthetic-policy',
        operationDigest: 'synthetic-save',
        hashBundle: async (bundle) => {
          if (bundle.visual.title === 'Projected edit') {
            markHashStarted();
            await hashReleased;
            return 'b'.repeat(64);
          }
          return 'a'.repeat(64);
        },
      });
      expect((await lifecycle.open(entry, () => nativeBundle)).kind).toBe('bound');
      const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
      const originalWitness = storage.getItem(witnessKey);
      const native = {
        open: async () => ({
          kind: 'bound' as const,
          projectId: entry.id,
          revision: 'rev-1',
          bundle: nativeBundle,
          localState: 'matched' as const,
        }),
        confirmProjectedHead: lifecycle.confirmProjectedHead.bind(lifecycle),
        save: lifecycle.save.bind(lifecycle),
        hasExternalRevision: async () => false,
        cancel: lifecycle.cancel.bind(lifecycle),
      } as unknown as ProjectHeadLifecycle;
      let status: DesktopProjectSaveStatus | undefined;
      mounted = document.createElement('div');
      document.body.append(mounted);
      root = createRoot(mounted);
      await act(async () => {
        root?.render(
          createElement(DesktopProjectOpenGate, {
            entry,
            createLifecycle: async () => native,
            storage,
            writer,
            onBack: () => undefined,
            children: (value) => {
              status = value;
              return createElement('output', null, value?.notice ?? 'ready');
            },
          }),
        );
      });
      const getStatus = (): DesktopProjectSaveStatus => {
        if (status === undefined) throw new Error('Native workspace did not mount');
        return status;
      };
      head = { kind: 'found', projectId: entry.id, revision: 'rev-2', bundle: projected };
      let releaseWrite: (() => void) | undefined;
      let confirmation!: Promise<boolean>;
      await act(async () => {
        releaseWrite = getStatus().beginApprovedWrite();
        expect(releaseWrite).toBeTypeOf('function');
        getStatus().requestSave();
        if (timing === 'before confirmation') editDraft();
        confirmation = getStatus().acceptProjectedHead(
          projected,
          'rev-2',
          () => session.projectRevisionId === projectedRevision,
        );
        if (timing === 'during confirmation') {
          await hashStarted;
          editDraft();
        }
        getStatus().requestSave();
        releaseHash();
        expect(await confirmation).toBe(false);
        releaseWrite?.();
      });
      expect(getStatus().confirmedRevision).toBe('rev-1');
      expect(getStatus().notice).toContain('Could not confirm the new saved revision');
      expect(storage.getItem(witnessKey)).toBe(originalWitness);
      expect(session.visualProject.title).toBe('Newer human edit');
      const reopened = new EditorSession(browserStorage, projected.timeline, projected.visual, {
        lookInstances: projected.lookInstances,
      });
      expect(reopened.visualProject.title).toBe('Newer human edit');
      expect(saveDetailed).not.toHaveBeenCalled();
      expect(getStatus().beginApprovedWrite()).toBeUndefined();
    },
  );

  it('pauses queued saves when a revision changes during a poll', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const writer = { assertActive: () => undefined } as unknown as ProjectWriterHandle;
    let finishPoll!: (changed: boolean) => void;
    const native = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-1',
        bundle: nativeBundle,
        localState: 'matched',
      })),
      hasExternalRevision: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finishPoll = resolve;
          }),
      ),
      save: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ProjectHeadLifecycle;
    let status: DesktopProjectSaveStatus | undefined;
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle: async () => native,
          storage,
          writer,
          onBack: () => undefined,
          children: (value) => {
            status = value;
            return createElement('output', null, value?.notice ?? 'ready');
          },
        }),
      );
    });
    expect(status).toBeDefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(native.hasExternalRevision).toHaveBeenCalledOnce();
    await act(async () => {
      status?.requestSave();
      finishPoll(true);
      await Promise.resolve();
    });
    expect(native.save).not.toHaveBeenCalled();
    expect(status?.notice).toContain('newer saved revision');
    expect(status?.beginApprovedWrite()).toBeUndefined();
  });

  it.each([false, true])(
    'confirms the just-edited draft before the export guard runs (autosave already requested: %s)',
    async (autosaveRequested) => {
      const fixture = await mountRevisionObservation();
      const save = fixture.getStatus();
      const inspect = vi
        .spyOn(folderMedia, 'inspectFolderMediaImport')
        .mockImplementation(async () => {
          const head = fixture.getHead();
          return head.kind === 'found'
            ? { kind: 'ready', revision: head.revision }
            : { kind: 'unavailable' };
        });
      const commit = fixture.saveDetailed.getMockImplementation()!;
      let finishSave!: () => void;
      const savePending = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      fixture.saveDetailed.mockImplementationOnce(async (...args) => {
        await savePending;
        return commit(...args);
      });
      const signal = new AbortController().signal;
      const readDraft = () => readCompleteEditorSessionBundle(fixture.session);
      const guard = (revision: string | undefined) =>
        assertSavedProjectExportCurrent({
          projectId: entry.id,
          revision,
          signal,
          isSessionCurrent: () => true,
          matchesSavedDraft: (revision) => save.matchesSavedDraft!(revision, readDraft),
          assertOriginalsCurrent: async () => undefined,
        });

      await act(async () => {
        fixture.session.replaceVisualProject({
          ...fixture.session.visualProject,
          title: 'Edited just before export',
        });
        if (autosaveRequested) save.requestSave();
        await expect(guard(save.confirmedRevision)).rejects.toThrow('confirmed saved revision');
        const flush = save.flushSave();
        expect(inspect).not.toHaveBeenCalled();
        finishSave();
        const revision = await flush;
        expect(revision).toBe('rev-saved');
        expect(save.readConfirmedRevision()).toBe(revision);
        await expect(guard(revision)).resolves.toBeUndefined();
      });
      expect(fixture.saveDetailed).toHaveBeenCalledOnce();
      expect(fixture.getHead()).toMatchObject({
        bundle: { visual: { title: 'Edited just before export' } },
      });
    },
  );

  it('waits for an in-flight read-only revision poll before deciding matchesSavedDraft and still fails closed on external changes, errors, or concurrent edits', async () => {
    vi.useFakeTimers();
    const fixture = await mountRevisionObservation();
    const readDraft = () => readCompleteEditorSessionBundle(fixture.session);

    // (a) Unchanged head -> returns true after poll settles.
    let finishRead!: (value: ProjectHeadReadResult) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const okPromise = fixture.getStatus().matchesSavedDraft?.('rev-1', readDraft);
    await act(async () => {
      finishRead(fixture.getHead());
      await Promise.resolve();
    });
    await expect(okPromise).resolves.toBe(true);

    // (b) Concurrent in-memory edit while revision poll is in flight -> fails closed (false).
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const editedPromise = fixture.getStatus().matchesSavedDraft?.('rev-1', readDraft);
    await act(async () => {
      fixture.session.replaceVisualProject({
        ...fixture.session.visualProject,
        title: 'Mutated during revision poll',
      });
      finishRead(fixture.getHead());
      await Promise.resolve();
    });
    await expect(editedPromise).resolves.toBe(false);

    // (c) Poll transport error -> fails closed (false).
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const errPromise = fixture.getStatus().matchesSavedDraft?.('rev-1', readDraft);
    await act(async () => {
      finishRead({ kind: 'error', reason: 'transport' });
      await Promise.resolve();
    });
    await expect(errPromise).resolves.toBe(false);

    // (d) Poll observes newer external revision -> fails closed (false).
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const stalePromise = fixture.getStatus().matchesSavedDraft?.('rev-1', readDraft);
    await act(async () => {
      const head = fixture.getHead();
      finishRead(
        head.kind === 'found'
          ? {
              ...head,
              revision: 'rev-external',
              bundle: { ...head.bundle, visual: { ...head.bundle.visual, title: 'External' } },
            }
          : head,
      );
      await Promise.resolve();
    });
    await expect(stalePromise).resolves.toBe(false);
  });

  it('cancels the export while a native save is pending and still commits the edit', async () => {
    const fixture = await mountRevisionObservation();
    const save = fixture.getStatus();
    const controller = new AbortController();
    const launchRender = vi.fn();
    const commit = fixture.saveDetailed.getMockImplementation()!;
    let finishSave!: () => void;
    let onSaveStarted!: () => void;
    const savePending = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const saveStarted = new Promise<void>((resolve) => {
      onSaveStarted = resolve;
    });
    fixture.saveDetailed.mockImplementationOnce(async (...args) => {
      onSaveStarted();
      await savePending;
      return commit(...args);
    });

    await act(async () => {
      fixture.session.replaceVisualProject({
        ...fixture.session.visualProject,
        title: 'Edited while export is pending',
      });
      const exportResult = awaitExportSave(save.flushSave, controller.signal).then(launchRender);
      await saveStarted;
      controller.abort();
      finishSave();
      await expect(exportResult).rejects.toMatchObject({ name: 'AbortError' });
    });
    expect(launchRender).not.toHaveBeenCalled();
    expect(fixture.getHead()).toMatchObject({
      revision: 'rev-saved',
      bundle: { visual: { title: 'Edited while export is pending' } },
    });
  });

  it('does not release an export against a draft whose save loses the native head', async () => {
    const fixture = await mountRevisionObservation();
    const save = fixture.getStatus();
    await act(async () => {
      fixture.session.replaceVisualProject({
        ...fixture.session.visualProject,
        title: 'Local edit',
      });
      fixture.setHead({
        kind: 'found',
        projectId: entry.id,
        revision: 'rev-external',
        bundle: nativeBundle,
      });
      await expect(save.flushSave()).resolves.toBeUndefined();
    });
    expect(fixture.getStatus().notice).toContain('newer saved revision');
    expect(fixture.getHead()).toMatchObject({ revision: 'rev-external' });
    expect(fixture.session.visualProject.title).toBe('Local edit');
  });

  it('keeps a dirty draft and its witness when a failed check later sees a newer head', async () => {
    vi.useFakeTimers();
    const fixture = await mountRevisionObservation();
    fixture.session.replaceVisualProject({
      ...fixture.session.visualProject,
      title: 'Human draft',
    });
    const timelineBefore = fixture.storage.getItem(TIMELINE_PROJECT_LOG_KEY);
    const visualBefore = fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY);
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witnessBefore = fixture.storage.getItem(witnessKey);
    expect(timelineBefore).not.toBeNull();
    expect(visualBefore).not.toBeNull();
    expect(witnessBefore).not.toBeNull();
    let finishRead!: (value: ProjectHeadReadResult) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      fixture.getStatus().requestSave();
      finishRead({ kind: 'error', reason: 'transport' });
      await Promise.resolve();
    });
    expect(fixture.getStatus().notice).toContain('could not be checked');
    expect(fixture.getStatus().beginApprovedWrite()).toBeUndefined();
    await expect(
      fixture.getStatus().matchesSavedDraft?.('rev-1', () => nativeBundle),
    ).resolves.toBe(false);
    expect(fixture.saveDetailed).not.toHaveBeenCalled();

    fixture.setHead({
      kind: 'found',
      projectId: entry.id,
      revision: 'rev-2',
      bundle: { ...nativeBundle, visual: { ...nativeBundle.visual, title: 'Other process' } },
    });
    fixture.setPendingRead(undefined);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fixture.getStatus().notice).toContain('newer saved revision');
    expect(fixture.getStatus().confirmedRevision).toBe('rev-1');
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    expect(fixture.storage.getItem(witnessKey)).toBe(witnessBefore);
    expect(fixture.storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(timelineBefore);
    expect(fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(visualBefore);
    await act(async () => {
      fixture.getStatus().reopen();
    });
    expect(mounted?.textContent).toContain('saved revision and your local draft differ');
    expect(fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(visualBefore);
  });

  it('retries a failed check and saves the latest queued draft only after the head is confirmed unchanged', async () => {
    vi.useFakeTimers();
    const fixture = await mountRevisionObservation();
    fixture.session.replaceVisualProject({
      ...fixture.session.visualProject,
      title: 'Human draft',
    });
    let failRead!: (error: Error) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((_resolve, reject) => {
        failRead = reject;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      failRead(new Error('temporary read failure'));
      await Promise.resolve();
    });
    expect(fixture.getStatus().beginApprovedWrite()).toBeUndefined();
    await expect(
      fixture.getStatus().matchesSavedDraft?.('rev-1', () => nativeBundle),
    ).resolves.toBe(false);
    fixture.session.replaceVisualProject({
      ...fixture.session.visualProject,
      title: 'Newer human draft',
    });
    await act(async () => {
      fixture.getStatus().requestSave();
    });
    expect(fixture.saveDetailed).not.toHaveBeenCalled();
    expect(fixture.getStatus().notice).toContain('could not be checked');

    fixture.setPendingRead(undefined);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fixture.saveDetailed).toHaveBeenCalledOnce();
    expect(fixture.saveDetailed.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: 'rev-1',
      bundle: { visual: { title: 'Newer human draft' } },
    });
    expect(fixture.getStatus().confirmedRevision).toBe('rev-saved');
    expect(fixture.getStatus().notice).toBeUndefined();
    expect(fixture.session.visualProject.title).toBe('Newer human draft');
  });

  it('keeps the draft when the head advances between a retry read and the queued save', async () => {
    vi.useFakeTimers();
    const fixture = await mountRevisionObservation();
    fixture.session.replaceVisualProject({
      ...fixture.session.visualProject,
      title: 'Human draft',
    });
    const witnessKey = `${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`;
    const witnessBefore = fixture.storage.getItem(witnessKey);
    const visualBefore = fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY);
    let failRead!: (error: Error) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((_resolve, reject) => {
        failRead = reject;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      failRead(new Error('temporary read failure'));
    });

    let finishRead!: (value: ProjectHeadReadResult) => void;
    fixture.setPendingRead(
      new Promise<ProjectHeadReadResult>((resolve) => {
        finishRead = resolve;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const externalHead: ProjectHeadReadResult = {
      kind: 'found',
      projectId: entry.id,
      revision: 'rev-2',
      bundle: { ...nativeBundle, visual: { ...nativeBundle.visual, title: 'Other process' } },
    };
    await act(async () => {
      fixture.getStatus().requestSave();
      fixture.setHead(externalHead);
      finishRead({ kind: 'found', projectId: entry.id, revision: 'rev-1', bundle: nativeBundle });
    });
    expect(fixture.saveDetailed).toHaveBeenCalledOnce();
    expect(fixture.saveDetailed.mock.calls[0]?.[0].expectedRevision).toBe('rev-1');
    expect(fixture.getHead()).toEqual(externalHead);
    expect(fixture.getStatus().notice).toContain('newer saved revision');
    expect(fixture.storage.getItem(witnessKey)).toBe(witnessBefore);
    expect(fixture.storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(visualBefore);
  });

  it('adopts native-newer into writable namespaced session and keeps legacy rows byte exact', async () => {
    const storage = new MemoryStorage();
    const existingCard = {
      ...entry,
      canvas: { width: 640, height: 360 },
      durationUs: 4_000_000,
    };
    upsertCatalogProject(storage, existingCard);
    storage.setItem(DUAL_LENS_FLAG_KEY, 'on');
    storage.setItem(TIMELINE_PROJECT_LOG_KEY, '{"legacy":"timeline"}');
    storage.setItem(VISUAL_OBJECT_PROJECT_LOG_KEY, '{"legacy":"visual"}');
    const before = [
      storage.getItem(TIMELINE_PROJECT_LOG_KEY),
      storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY),
    ];
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'native-newer',
        projectId: entry.id,
        previousRevision: 'rev-1',
        headRevision: 'rev-2',
        headBundle: nativeBundle,
        localBundle: nativeBundle,
      })),
      save: vi.fn(async () => ({ kind: 'saved', revision: 'rev-3' })),
      cancel: vi.fn(),
    } as unknown as ProjectHeadLifecycle;
    const verify = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'matched',
      })),
      save: vi
        .fn()
        .mockResolvedValueOnce({ kind: 'saved', revision: 'rev-3' })
        .mockResolvedValueOnce({ kind: 'saved', revision: 'rev-approved' }),
      confirmProjectedHead: vi.fn(async () => true),
      cancel: vi.fn(),
    } as unknown as ProjectHeadLifecycle;
    let activeDraft: AdoptedNativeDraftSession | undefined;
    let saveStatus: DesktopProjectSaveStatus | undefined;
    const createLifecycle = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(verify);
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: (status, draft) => {
            activeDraft = draft;
            saveStatus = status;
            return createElement(
              'output',
              { 'data-adopted': String(draft !== undefined) },
              draft?.session.visualProject.title ?? 'waiting',
            );
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mounted.querySelector('output')?.textContent).toBe('External edit');
    expect(mounted.querySelector('output')?.getAttribute('data-adopted')).toBe('true');
    expect(getCatalogProject(storage, entry.id)).toEqual({
      ...existingCard,
      title: 'External edit',
    });
    expect(verify.open).toHaveBeenCalledOnce();
    if (activeDraft === undefined || saveStatus === undefined)
      throw new Error('adopted workspace did not mount');
    activeDraft.session.replaceVisualProject({
      ...activeDraft.session.visualProject,
      title: 'Desktop edit',
    });
    activeDraft.session.dispatchGraph(firstGraphEdit);
    await act(async () => {
      saveStatus?.requestSave();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((verify.save as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({
      visual: { title: 'Desktop edit' },
      graph: { nodes: [{ id: graphNode.id }] },
    });
    const reopened = loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    expect(reopened.kind).toBe('found');
    if (reopened.kind === 'found') expect(reopened.draft.bundle?.visual.title).toBe('Desktop edit');
    if (reopened.kind === 'found')
      expect(reopened.draft.bundle?.graph?.nodes[0]?.id).toBe(graphNode.id);
    expect(saveStatus.confirmedRevision).toBe('rev-3');
    if (reopened.kind !== 'found' || reopened.draft.bundle === undefined)
      throw new Error('missing test draft');
    const confirmedBundle = reopened.draft.bundle;
    await act(async () => {
      expect(
        await saveStatus?.acceptProjectedHead(confirmedBundle, 'rev-approved', () => true),
      ).toBe(false);
      const release = saveStatus?.beginApprovedWrite();
      expect(release).toBeTypeOf('function');
      expect(saveStatus?.beginApprovedWrite()).toBeUndefined();
      saveStatus?.requestSave();
      expect(verify.save).toHaveBeenCalledOnce();
      expect(
        await saveStatus?.acceptProjectedHead(confirmedBundle, 'rev-approved', () => true),
      ).toBe(true);
      expect(verify.save).toHaveBeenCalledOnce();
      release?.();
      release?.();
    });
    expect(saveStatus.confirmedRevision).toBe('rev-approved');
    expect(verify.confirmProjectedHead).toHaveBeenCalledWith(
      confirmedBundle,
      'rev-approved',
      expect.any(Function),
    );
    expect(verify.save).toHaveBeenCalledTimes(2);
    expect([
      storage.getItem(TIMELINE_PROJECT_LOG_KEY),
      storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY),
    ]).toEqual(before);
  });

  it('applies clean external revisions in-place during the 2 s watchProjectRevision poll without poisoning stopped or forcing reopen (P1-3a)', async () => {
    vi.useFakeTimers();
    try {
      const fixture = await mountRevisionObservation();
      expect(fixture.getStatus().confirmedRevision).toBe('rev-1');

      const appliedInPlace: Array<{ revision: string; title: string }> = [];
      fixture.getStatus().registerInPlaceHeadSync?.({
        readCurrentBundle: () => readCompleteEditorSessionBundle(fixture.session),
        canCommit: () => true,
        applyInPlace: ({ revision, bundle }) => {
          fixture.session.adoptNativeHeadBundle(bundle);
          appliedInPlace.push({ revision, title: bundle.visual.title });
        },
      });

      // Live joy_edit advances the saved native head on disk right before the 2 s poll fires!
      const rev2Bundle: ProjectDocumentBundle = {
        ...nativeBundle,
        visual: { ...nativeBundle.visual, title: 'Rev 2 Live Joy Edit' },
      };
      fixture.setHead({
        kind: 'found',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: rev2Bundle,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      // 2 s poll seamlessly applied rev-2 in-place, showed NO conflict notice,
      // kept the same mounted session, and did NOT poison stopped = true!
      expect(appliedInPlace).toEqual([{ revision: 'rev-2', title: 'Rev 2 Live Joy Edit' }]);
      expect(fixture.session.visualProject.title).toBe('Rev 2 Live Joy Edit');
      expect(fixture.getStatus().confirmedRevision).toBe('rev-2');
      expect(fixture.getStatus().notice).toBeUndefined();

      // Subsequent save still works cleanly (proving stopped was NOT poisoned to true!).
      await act(async () => {
        expect(await fixture.getStatus().flushSave()).toBe('rev-2');
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
