import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type * as ProjectPersistence from '@joy-media/project-persistence/desktop';
import {
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  preparedTrackColorCommand,
  readExactSqliteProjectCommandReceipt,
  SqliteProjectFolderCatalog,
  type PreparedTrackColorPlan,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import {
  ProjectFolderWorkerClient,
  ProjectFolderWorkerOutcomeUnknownError,
} from './project-folder-service.js';

const upgradeControl = vi.hoisted(() => ({
  afterWriteOpen: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const original = await importOriginal<typeof ProjectPersistence>();
  return {
    ...original,
    openProjectFolder: async (...args: Parameters<typeof original.openProjectFolder>) => {
      const result = await original.openProjectFolder(...args);
      if (args[2] === 'write' && result.ok && upgradeControl.afterWriteOpen !== undefined) {
        const hold = upgradeControl.afterWriteOpen;
        upgradeControl.afterWriteOpen = undefined;
        await hold();
      }
      return result;
    },
  };
});

const projectId = 'synthetic-prepared-color';

async function fixture(
  run: (context: {
    client: ProjectFolderWorkerClient;
    base: ProjectHead;
    read: () => Promise<ProjectHead>;
    plan: (
      revision: string,
      requestKey?: string,
      color?: 'forest' | 'rose',
    ) => PreparedTrackColorPlan;
    catalogPath: string;
    databasePath: string;
    holdNextApplyReply: () => { reached: Promise<void>; release: () => void };
  }) => Promise<void>,
) {
  const basePath = realpathSync(qualifiedTestRoot());
  const root = mkdtempSync(join(basePath, 'joy-prepared-color-worker-'));
  const catalogPath = join(root, 'catalog.sqlite');
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath,
    projectsRoot: join(root, 'projects'),
  });
  let heldReply: { reached: () => void; released: Promise<void> } | undefined;
  const holdNextApplyReply = () => {
    let reached!: () => void;
    let release!: () => void;
    const observed = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    heldReply = { reached, released };
    return { reached: observed, release };
  };
  const channel = Object.assign(new EventEmitter(), {
    postMessage(message: unknown) {
      const hold =
        typeof message === 'object' &&
        message !== null &&
        (message as { operation?: unknown }).operation === 'prepared-color.apply'
          ? heldReply
          : undefined;
      if (hold !== undefined) heldReply = undefined;
      void runtime.dispatch(message).then(async (response) => {
        if (hold !== undefined) {
          hold.reached();
          await hold.released;
        }
        channel.emit('message', response);
      });
    },
    async terminate() {
      return 0;
    },
  });
  const client = new ProjectFolderWorkerClient(channel as unknown as Worker);
  const documents = createEmptyEditorProject({
    projectId,
    title: 'Synthetic color',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const bundle = { ...documents, lookInstances: emptyLookInstancesDocument(projectId) };
  const created = await client.request(projectId, 'create', {
    title: 'Synthetic color',
    commit: {
      projectId,
      expectedRevision: null,
      requestKey: 'seed',
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle,
    },
  });
  expect(created).toMatchObject({ ok: true, value: { kind: 'created' } });
  const read = async (): Promise<ProjectHead> => {
    const response = await client.request(projectId, 'head.read', {});
    expect(response).toMatchObject({ ok: true, value: { kind: 'bound' } });
    if (!response.ok) throw new Error('Synthetic head unavailable');
    return (response.value as { value: ProjectHead }).value;
  };
  const plan = (
    revision: string,
    requestKey: string = randomUUID(),
    color: 'forest' | 'rose' = 'forest',
  ) =>
    createPreparedEditPlan(
      projectId,
      revision,
      requestKey,
      {
        kind: 'timeline.setTrackLabelColor' as const,
        compositionId: 'root',
        trackId: 'track-0',
        color,
      },
      PREPARED_EDIT_POLICY,
    );
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  const location = catalog.projectDisposition(projectId);
  catalog.close();
  if (location.kind !== 'bound') throw new Error('Synthetic folder was not registered');
  const databasePath = join(location.record.root, 'project.sqlite');
  try {
    // Inspection cannot silently open a project that the editor has not opened.
    const beforeOpen = plan('revision-synthetic-unopened');
    await expect(client.inspectPreparedTrackColor(projectId, beforeOpen)).rejects.toMatchObject({
      code: 'paired-edit-unavailable',
    });
    const base = await read();
    await run({ client, base, read, plan, catalogPath, databasePath, holdNextApplyReply });
  } finally {
    await client.shutdown();
  }
}

it.skipIf(process.platform !== 'win32')(
  'ATTR- applies a reviewed plan once and identifies later exact receipt replay',
  async () => {
    await fixture(async ({ client, base, read, plan, databasePath }) => {
      const reviewed = plan(base.revision);
      expect(
        await client.request(projectId, 'prepared-color.inspect', {
          attemptId: randomUUID(),
          plan: { ...reviewed, operationDigest: '0'.repeat(64) },
        }),
      ).toMatchObject({ ok: false, code: 'invalid-input' });
      expect(
        await client.request('other-project', 'prepared-color.inspect', {
          attemptId: randomUUID(),
          plan: reviewed,
        }),
      ).toMatchObject({ ok: false, code: 'invalid-input' });
      const mutable = structuredClone(reviewed) as unknown as {
        operation: { color: string };
        requestKey: string;
      };
      const inspected = await client.inspectPreparedTrackColor(projectId, mutable);
      expect(inspected).toMatchObject({ kind: 'ready', projectId, baseRevision: base.revision });
      if (inspected.kind !== 'ready') throw new Error('Expected a ready plan');
      await expect(inspected.reconcile()).rejects.toMatchObject({
        code: 'paired-edit-unavailable',
      });
      mutable.operation.color = 'rose';
      mutable.requestKey = randomUUID();
      const applied = await inspected.apply();
      expect(applied).toMatchObject({
        kind: 'applied',
        projectId,
        receipt: { projectId, baseRevision: base.revision },
      });
      const current = await read();
      expect(current.revision).toBe(applied.receipt.resultingRevision);
      expect(current.bundle.timeline.compositions.root!.tracks[0]!.labelColor).toBe('forest');
      await expect(inspected.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const saved = await client.request(projectId, 'head.commit', {
        projectId,
        expectedRevision: current.revision,
        requestKey: 'desktop-later',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...current.bundle,
          visual: { ...current.bundle.visual, title: 'A later human edit' },
        },
      });
      expect(saved).toMatchObject({ ok: true });
      const later = await read();
      const replay = await client.inspectPreparedTrackColor(projectId, reviewed);
      expect(replay).toEqual({
        kind: 'already-applied',
        projectId,
        currentRevision: later.revision,
        receipt: applied.receipt,
      });
      expect(await read()).toEqual(later);
      await expect(
        client.inspectPreparedTrackColor(
          projectId,
          plan(base.revision, reviewed.requestKey, 'rose'),
        ),
      ).rejects.toMatchObject({ code: 'request-conflict' });
      await expect(
        client.inspectPreparedTrackColor(projectId, plan(base.revision)),
      ).rejects.toMatchObject({ code: 'PROJECT_HEAD_STALE', currentRevision: later.revision });
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          readExactSqliteProjectCommandReceipt(db, preparedTrackColorCommand(reviewed)),
        ).toEqual(applied.receipt);
        expect(
          db
            .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
            .get(projectId),
        ).toMatchObject({ count: 3 });
        expect(
          db
            .prepare(
              'SELECT COUNT(*) AS count FROM project_head_command_history WHERE project_id = ?',
            )
            .get(projectId),
        ).toMatchObject({ count: 1 });
      } finally {
        db.close();
      }
      const noOp = plan(later.revision);
      const sameColor = await client.inspectPreparedTrackColor(projectId, noOp);
      if (sameColor.kind !== 'ready') throw new Error('Expected a ready same-color plan');
      const noOpResult = await sameColor.apply();
      expect(noOpResult).toMatchObject({
        kind: 'applied',
        receipt: { baseRevision: later.revision },
      });
      expect((await read()).bundle.timeline.compositions.root!.tracks[0]!.labelColor).toBe(
        'forest',
      );
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'refuses lifecycle changes, cancellation and replaced session before writing',
  async () => {
    await fixture(async ({ client, base, read, plan, databasePath }) => {
      const first = plan(base.revision);
      const inspected = await client.inspectPreparedTrackColor(projectId, first);
      if (inspected.kind !== 'ready') throw new Error('Expected a ready plan');
      const trash = {
        projectId,
        expectedRevision: base.revision,
        expectedGeneration: 0,
        requestKey: 'trash',
        policyDigest: 'fixture',
        operationDigest: 'trash',
        action: 'trash',
      };
      expect(await client.request(projectId, 'lifecycle.transition', trash)).toMatchObject({
        ok: true,
      });
      expect(
        await client.request(projectId, 'lifecycle.transition', {
          ...trash,
          expectedGeneration: 1,
          requestKey: 'restore',
          operationDigest: 'restore',
          action: 'restore',
        }),
      ).toMatchObject({ ok: true });
      await expect(inspected.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const controller = new AbortController();
      const cancelledPlan = plan(base.revision);
      const cancelled = await client.inspectPreparedTrackColor(
        projectId,
        cancelledPlan,
        controller.signal,
      );
      if (cancelled.kind !== 'ready') throw new Error('Expected a ready plan');
      controller.abort();
      await expect(cancelled.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const explicitlyCancelledPlan = plan(base.revision);
      const explicitlyCancelled = await client.inspectPreparedTrackColor(
        projectId,
        explicitlyCancelledPlan,
        new AbortController().signal,
      );
      if (explicitlyCancelled.kind !== 'ready') throw new Error('Expected a ready plan');
      const removeListener = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
      try {
        await explicitlyCancelled.cancel();
        expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
        await expect(explicitlyCancelled.apply()).rejects.toMatchObject({
          code: 'paired-edit-unavailable',
        });
      } finally {
        removeListener.mockRestore();
      }
      const queuedController = new AbortController();
      const queuedPlan = plan(base.revision);
      const queued = client.inspectPreparedTrackColor(
        projectId,
        queuedPlan,
        queuedController.signal,
      );
      queuedController.abort();
      await expect(queued).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const closingPlan = plan(base.revision);
      const closing = await client.inspectPreparedTrackColor(projectId, closingPlan);
      if (closing.kind !== 'ready') throw new Error('Expected a ready plan');
      expect(await client.request(projectId, 'close', {})).toMatchObject({ ok: true });
      expect((await read()).revision).toBe(base.revision);
      await expect(closing.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        for (const candidate of [
          first,
          cancelledPlan,
          explicitlyCancelledPlan,
          queuedPlan,
          closingPlan,
        ])
          expect(
            readExactSqliteProjectCommandReceipt(db, preparedTrackColorCommand(candidate)),
          ).toBeUndefined();
      } finally {
        db.close();
      }
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'does not write after the saved head changes following inspection',
  async () => {
    await fixture(async ({ client, base, read, plan, databasePath }) => {
      expect(
        await client.request(projectId, 'head.commit', {
          projectId,
          expectedRevision: base.revision,
          requestKey: 'establish-write-session',
          policyDigest: 'desktop-editor-authority-v1',
          operationDigest: 'desktop-editor-snapshot-v1',
          bundle: base.bundle,
        }),
      ).toMatchObject({ ok: true });
      const writable = await read();
      const reviewed = plan(writable.revision);
      const inspected = await client.inspectPreparedTrackColor(projectId, reviewed);
      if (inspected.kind !== 'ready') throw new Error('Expected a ready plan');
      expect(
        await client.request(projectId, 'head.commit', {
          projectId,
          expectedRevision: writable.revision,
          requestKey: 'desktop-after-inspect',
          policyDigest: 'desktop-editor-authority-v1',
          operationDigest: 'desktop-editor-snapshot-v1',
          bundle: {
            ...writable.bundle,
            visual: { ...writable.bundle.visual, title: 'Changed before approval' },
          },
        }),
      ).toMatchObject({ ok: true });
      const later = await read();
      await expect(inspected.apply()).rejects.toMatchObject({
        code: 'PROJECT_HEAD_STALE',
        currentRevision: later.revision,
      });
      expect(await read()).toEqual(later);
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          readExactSqliteProjectCommandReceipt(db, preparedTrackColorCommand(reviewed)),
        ).toBeUndefined();
      } finally {
        db.close();
      }
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'reserves a ticket before queueing and refuses duplicate submissions',
  async () => {
    await fixture(async ({ client, base, read, plan }) => {
      const reviewed = plan(base.revision);
      const attemptId = randomUUID();
      expect(
        await client.request(projectId, 'prepared-color.inspect', { attemptId, plan: reviewed }),
      ).toMatchObject({ ok: true, value: { kind: 'ready', attemptId } });
      const first = client.request(projectId, 'prepared-color.apply', { attemptId });
      const duplicate = client.request(projectId, 'prepared-color.apply', { attemptId });
      const [applied, refused] = await Promise.all([first, duplicate]);
      expect(applied).toMatchObject({ ok: true, value: { kind: 'applied' } });
      expect(refused).toMatchObject({ ok: false, code: 'paired-edit-unavailable' });
      const current = await read();
      const replay = await client.inspectPreparedTrackColor(projectId, reviewed);
      expect(replay).toMatchObject({ kind: 'already-applied', currentRevision: current.revision });
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'ATTR- reconciles a completed write whose reply arrives after cancellation',
  async () => {
    await fixture(async ({ client, base, read, plan, holdNextApplyReply }) => {
      const reviewed = plan(base.revision);
      const controller = new AbortController();
      const inspection = await client.inspectPreparedTrackColor(
        projectId,
        reviewed,
        controller.signal,
      );
      if (inspection.kind !== 'ready') throw new Error('Expected a ready plan');
      const gate = holdNextApplyReply();
      const pending = inspection.apply();
      await gate.reached;
      controller.abort();
      gate.release();
      await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
      await expect(inspection.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const current = await read();
      const replay = await inspection.reconcile();
      expect(replay).toMatchObject({
        kind: 'receipt-found',
        attribution: 'this-attempt',
        currentRevision: current.revision,
        receipt: { baseRevision: base.revision, resultingRevision: current.revision },
      });
      expect(replay).not.toHaveProperty('apply');
      expect(current.bundle.timeline.compositions.root!.tracks[0]!.labelColor).toBe('forest');
      const trash = {
        projectId,
        expectedRevision: current.revision,
        expectedGeneration: 0,
        requestKey: 'trash-after-unknown',
        policyDigest: 'fixture',
        operationDigest: 'trash',
        action: 'trash',
      };
      expect(await client.request(projectId, 'lifecycle.transition', trash)).toMatchObject({
        ok: true,
      });
      expect(
        await client.request(projectId, 'lifecycle.transition', {
          ...trash,
          expectedGeneration: 1,
          requestKey: 'restore-after-unknown',
          operationDigest: 'restore',
          action: 'restore',
        }),
      ).toMatchObject({ ok: true });
      await expect(inspection.reconcile()).rejects.toMatchObject({
        code: 'paired-edit-unavailable',
      });
      await inspection.forgetReceipt();
      await expect(inspection.reconcile()).rejects.toMatchObject({
        code: 'paired-edit-unavailable',
      });
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'checks an absent receipt without issuing another edit after a queued cancellation',
  async () => {
    await fixture(async ({ client, base, read, plan }) => {
      const reviewed = plan(base.revision);
      const controller = new AbortController();
      const inspection = await client.inspectPreparedTrackColor(
        projectId,
        reviewed,
        controller.signal,
      );
      if (inspection.kind !== 'ready') throw new Error('Expected a ready plan');
      const pending = inspection.apply();
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
      expect(await inspection.reconcile()).toEqual({
        kind: 'receipt-missing',
        projectId,
        currentRevision: base.revision,
      });
      expect(await read()).toEqual(base);
      await expect(inspection.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      await inspection.forgetReceipt();
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'reconciles cancellation while upgrading the held read-only folder session',
  async () => {
    await fixture(async ({ client, base, read, plan }) => {
      const reviewed = plan(base.revision);
      const controller = new AbortController();
      const inspection = await client.inspectPreparedTrackColor(
        projectId,
        reviewed,
        controller.signal,
      );
      if (inspection.kind !== 'ready') throw new Error('Expected a ready plan');
      let reached!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      upgradeControl.afterWriteOpen = async () => {
        reached();
        await released;
      };
      try {
        const pending = inspection.apply();
        await waiting;
        controller.abort();
        release();
        await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
        expect(await inspection.reconcile()).toEqual({
          kind: 'receipt-missing',
          projectId,
          currentRevision: base.revision,
        });
        expect(await read()).toEqual(base);
        await inspection.forgetReceipt();
      } finally {
        upgradeControl.afterWriteOpen = undefined;
        release();
      }
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'reconciles a stricter saved-deck refusal without creating a command receipt',
  async () => {
    await fixture(async ({ client, base, read, plan, databasePath }) => {
      const visual = {
        ...base.bundle.visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: [
            {
              compositionId: 'root',
              trackId: 'track-0',
              family: 'visual' as const,
              name: 'Existing row',
              order: 0,
              enabled: true,
              locked: false,
              labelColor: 'mango' as const,
            },
          ],
        },
      };
      expect(
        await client.request(projectId, 'head.commit', {
          projectId,
          expectedRevision: base.revision,
          requestKey: 'seed-inconsistent-deck',
          policyDigest: 'fixture',
          operationDigest: 'seed-inconsistent-deck',
          bundle: { ...base.bundle, visual },
        }),
      ).toMatchObject({ ok: true });
      const saved = await read();
      const reviewed = plan(saved.revision);
      const inspection = await client.inspectPreparedTrackColor(projectId, reviewed);
      if (inspection.kind !== 'ready') throw new Error('Expected CLI-compatible preview');
      await expect(inspection.apply()).rejects.toBeInstanceOf(
        ProjectFolderWorkerOutcomeUnknownError,
      );
      expect(await inspection.reconcile()).toEqual({
        kind: 'receipt-missing',
        projectId,
        currentRevision: saved.revision,
      });
      expect(await read()).toEqual(saved);
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          readExactSqliteProjectCommandReceipt(db, preparedTrackColorCommand(reviewed)),
        ).toBeUndefined();
      } finally {
        db.close();
      }
      await inspection.forgetReceipt();
    });
  },
  30_000,
);

it.skipIf(process.platform !== 'win32')(
  'refuses a catalog binding withdrawn after inspection',
  async () => {
    await fixture(async ({ client, base, plan, catalogPath, databasePath }) => {
      const reviewed = plan(base.revision);
      const inspected = await client.inspectPreparedTrackColor(projectId, reviewed);
      if (inspected.kind !== 'ready') throw new Error('Expected a ready plan');
      const catalog = new SqliteProjectFolderCatalog(catalogPath);
      try {
        expect(catalog.unregister(projectId).kind).toBe('unregistered');
      } finally {
        catalog.close();
      }
      await expect(inspected.apply()).rejects.toMatchObject({ code: 'paired-edit-unavailable' });
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          readExactSqliteProjectCommandReceipt(db, preparedTrackColorCommand(reviewed)),
        ).toBeUndefined();
      } finally {
        db.close();
      }
    });
  },
  30_000,
);
