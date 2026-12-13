import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type * as ProjectPersistence from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';

const mocks = vi.hoisted(() => ({
  disposition: vi.fn(),
  open: vi.fn(),
  capture: vi.fn(),
  same: vi.fn(),
  operation: vi.fn(),
}));

vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectPersistence>();
  return {
    ...actual,
    SqliteProjectFolderCatalog: class {
      projectDisposition = mocks.disposition;
      close() {}
    },
    openProjectFolder: mocks.open,
    captureProjectFolderBinding: mocks.capture,
    recoverStockParts: vi.fn(),
    sameProjectFolderBinding: mocks.same,
    withProjectFolderOperation: mocks.operation,
  };
});

const projectId = 'synthetic-project';
const actor = { type: 'human', id: 'synthetic-editor' } as const;

async function createFixture() {
  vi.resetAllMocks();
  const database = new DatabaseSync(':memory:');
  const store = new SqliteProjectHeadStore({ database });
  const bundle = {
    timeline: emptySpikeProject(),
    visual: createLegacyAnimationFixture(),
    lookInstances: { id: 'looks', schemaVersion: 1 as const, instances: {} },
  };
  const seed = store.commit({
    projectId,
    expectedRevision: null,
    requestKey: 'seed',
    policyDigest: 'synthetic',
    operationDigest: 'seed',
    bundle,
  });
  const binding = {
    version: 1 as const,
    scheme: 'win32-ntfs-dev-ino' as const,
    root: { dev: '1', ino: '10', birthtimeNs: '100' },
    assets: { dev: '1', ino: '11', birthtimeNs: '101' },
    database: { dev: '1', ino: '12', birthtimeNs: '102' },
    anchor: { dev: '1', ino: '13', birthtimeNs: '103' },
  };
  const handle = { projectId, mode: 'write', root: 'synthetic-root', close: vi.fn(async () => {}) };
  mocks.disposition.mockReturnValue({ kind: 'bound', record: { root: handle.root, binding } });
  mocks.open.mockImplementation(async (_root: unknown, _id: unknown, mode: string) => ({
    ok: true,
    value: mode === 'read-only' ? { ...handle, mode } : handle,
  }));
  mocks.capture.mockReturnValue({ ok: true, value: binding });
  mocks.same.mockReturnValue(true);
  mocks.operation.mockImplementation(
    async (
      _handle: unknown,
      _projectId: unknown,
      _write: unknown,
      action: (db: DatabaseSync) => unknown,
    ) => ({ ok: true, value: await action(database) }),
  );
  const start = () =>
    createProjectFolderWorkerRuntime({ catalogPath: 'unused', projectsRoot: 'unused' });
  let runtime = start();
  const sendRaw = (transportId: string, operation: string, payload: unknown) =>
    runtime.dispatch({
      version: 1,
      requestId: transportId,
      projectId,
      operation,
      payload,
    });
  const prepared = await sendRaw('prepare-binding', 'command.binding', {});
  expect(prepared).toMatchObject({
    ok: true,
    value: { kind: 'bound', value: { bindingFence: expect.any(String) } },
  });
  const bindingFence = (prepared as { value: { value: { bindingFence: string } } }).value.value
    .bindingFence;
  await sendRaw('close-preparation', 'close', {});
  runtime = start();
  vi.clearAllMocks();
  const send = (transportId: string, operation: string, payload: unknown) =>
    sendRaw(
      transportId,
      operation,
      operation.startsWith('command.') && operation !== 'command.binding'
        ? { ...(payload as Record<string, unknown>), bindingFence }
        : payload,
    );
  const restart = async () => {
    await sendRaw('close-for-restart', 'close', {});
    runtime = start();
  };
  return { database, store, bundle, seed, send, sendRaw, restart, binding, bindingFence, handle };
}

function receipt(response: unknown): { resultingRevision: string } {
  expect(response).toMatchObject({ ok: true, value: { kind: 'bound', value: { projectId } } });
  return (response as { value: { value: { resultingRevision: string } } }).value.value;
}

describe('private folder-worker command bridge', () => {
  it('commits, replays, rejects stale and conflicting requests, then undoes and redoes exactly once', async () => {
    const { database, store, seed, send, binding } = await createFixture();
    try {
      const original = store.readHead(projectId)!.bundle;
      const command = {
        projectId,
        actor,
        expectedRevision: seed.resultingRevision,
        requestId: 'stable-apply',
        command: {
          type: 'timeline.setTrackMuted',
          payload: { compositionId: 'root', trackId: 'track-0', muted: true },
        },
      };
      const applied = receipt(await send('transport-apply', 'command.apply', command));
      const afterApply = store.readHead(projectId)!.bundle;
      expect(afterApply.timeline.compositions.root!.tracks[0]!.muted).toBe(true);
      expect(receipt(await send('transport-retry', 'command.apply', command))).toEqual(applied);
      await expect(
        send('transport-conflict', 'command.apply', {
          ...command,
          command: { ...command.command, payload: { ...command.command.payload, muted: false } },
        }),
      ).resolves.toMatchObject({ ok: false, code: 'request-conflict' });
      await expect(
        send('transport-stale', 'command.apply', {
          ...command,
          requestId: 'stale-agent',
          actor: { type: 'agent', id: 'synthetic-agent' },
        }),
      ).resolves.toMatchObject({
        ok: false,
        code: 'stale',
        currentRevision: applied.resultingRevision,
      });
      expect(store.readReceipt(projectId, 'stale-agent')).toBeUndefined();

      const undo = {
        projectId,
        actor,
        expectedRevision: applied.resultingRevision,
        requestId: 'stable-undo',
      };
      const undone = receipt(await send('transport-undo', 'command.undo', undo));
      expect(store.readHead(projectId)!.bundle).toEqual(original);
      expect(receipt(await send('transport-undo-retry', 'command.undo', undo))).toEqual(undone);
      const redo = {
        projectId,
        actor,
        expectedRevision: undone.resultingRevision,
        requestId: 'stable-redo',
      };
      const redone = receipt(await send('transport-redo', 'command.redo', redo));
      expect(receipt(await send('transport-redo-retry', 'command.redo', redo))).toEqual(redone);
      expect(store.readHead(projectId)!.bundle).toEqual(afterApply);
      expect(receipt(await send('transport-late-retry', 'command.apply', command))).toEqual(
        applied,
      );
      expect(store.readHead(projectId)!.revision).toBe(redone.resultingRevision);
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
        { count: 4 },
      );
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 1 });
      expect(mocks.open).toHaveBeenCalledWith(
        'synthetic-root',
        projectId,
        'write',
        undefined,
        binding,
      );
      expect(
        mocks.operation.mock.calls.every(([, id, write]) => id === projectId && write === true),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it.each(['apply', 'undo', 'redo'] as const)(
    'rolls back the head, Undo history, and receipt if %s fails',
    async (action) => {
      const { database, store, seed, send } = await createFixture();
      try {
        const command = {
          projectId,
          actor,
          expectedRevision: seed.resultingRevision,
          requestId: 'initial-apply',
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: true },
          },
        };
        const applied =
          action !== 'apply'
            ? receipt(await send('transport-initial', 'command.apply', command))
            : undefined;
        const undone =
          action === 'redo'
            ? receipt(
                await send('transport-initial-undo', 'command.undo', {
                  projectId,
                  actor,
                  expectedRevision: applied!.resultingRevision,
                  requestId: 'initial-undo',
                }),
              )
            : undefined;
        const before = store.readHead(projectId);
        const historyBefore = database.prepare('SELECT * FROM project_head_command_history').all();
        const undoBefore = database.prepare('SELECT * FROM project_head_undo').all();
        const receiptsBefore = database
          .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
          .all();
        database.exec(
          "CREATE TRIGGER synthetic_receipt_failure BEFORE INSERT ON project_head_receipts BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END",
        );
        const request =
          action === 'apply'
            ? { ...command, requestId: 'failed-operation' }
            : {
                projectId,
                actor,
                expectedRevision: (undone ?? applied)!.resultingRevision,
                requestId: 'failed-operation',
              };
        await expect(send('transport-fault', `command.${action}`, request)).resolves.toMatchObject({
          ok: false,
          code: 'operation-failed',
        });
        expect(store.readHead(projectId)).toEqual(before);
        expect(store.readReceipt(projectId, 'failed-operation')).toBeUndefined();
        expect(database.prepare('SELECT * FROM project_head_command_history').all()).toEqual(
          historyBefore,
        );
        expect(database.prepare('SELECT * FROM project_head_undo').all()).toEqual(undoBefore);
        expect(
          database.prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest').all(),
        ).toEqual(receiptsBefore);
      } finally {
        database.close();
      }
    },
  );

  it('refuses mismatched identities and malformed operation shapes before opening a folder', async () => {
    const { database, seed, send, sendRaw } = await createFixture();
    try {
      const metadata = {
        projectId,
        actor,
        expectedRevision: seed.resultingRevision,
        requestId: 'stable',
      };
      await expect(sendRaw('missing-fence', 'command.undo', metadata)).resolves.toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      await expect(
        sendRaw('malformed-fence', 'command.undo', { ...metadata, bindingFence: 'not-a-fence' }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      await expect(
        sendRaw('invalid-binding-request', 'command.binding', { root: 'not-allowed' }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      await expect(
        send('wrong-project', 'command.undo', { ...metadata, projectId: 'other-project' }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      await expect(
        send('extra-command', 'command.undo', { ...metadata, command: {} }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      await expect(send('missing-command', 'command.apply', metadata)).resolves.toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      await expect(
        send('bad-actor', 'command.undo', { ...metadata, actor: { type: 'unknown', id: 'actor' } }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      await expect(
        send('bad-payload', 'command.apply', {
          ...metadata,
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: 'yes' },
          },
        }),
      ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
      expect(mocks.disposition).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it.each(['root', 'assets', 'database', 'anchor'] as const)(
    'refuses a retry if the %s identity changes, before opening a folder',
    async (component) => {
      const { database, seed, send, binding, handle } = await createFixture();
      try {
        const changed = { ...binding, [component]: { ...binding[component], ino: '99' } };
        mocks.disposition.mockReturnValue({
          kind: 'bound',
          record: { root: handle.root, binding: changed },
        });
        await expect(
          send('replacement-component', 'command.undo', {
            projectId,
            actor,
            expectedRevision: seed.resultingRevision,
            requestId: 'stable',
          }),
        ).resolves.toMatchObject({ ok: false, code: 'changed' });
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.operation).not.toHaveBeenCalled();
      } finally {
        database.close();
      }
    },
  );

  it.each(['unbound', 'pending', 'different-binding'] as const)(
    'does not issue a fence if the catalog becomes %s after session admission',
    async (change) => {
      const { database, store, sendRaw, binding, handle } = await createFixture();
      try {
        const before = store.readHead(projectId);
        const disposition =
          change === 'unbound' || change === 'pending'
            ? { kind: change }
            : {
                kind: 'bound',
                record: {
                  root: handle.root,
                  binding: { ...binding, database: { ...binding.database, ino: '99' } },
                },
              };
        mocks.same.mockImplementation((left: unknown, right: unknown) => left === right);
        mocks.operation.mockImplementationOnce(
          async (
            _handle: unknown,
            _projectId: unknown,
            _write: unknown,
            callback: (db: DatabaseSync) => unknown,
          ) => {
            mocks.disposition.mockReturnValue(disposition);
            return { ok: true, value: await callback(database) };
          },
        );
        await expect(sendRaw('raced-binding', 'command.binding', {})).resolves.toMatchObject({
          ok: false,
          code: change === 'pending' ? 'recovery' : 'changed',
        });
        expect(store.readHead(projectId)).toEqual(before);
      } finally {
        database.close();
      }
    },
  );

  it('cannot undo a command after an ordinary head commit has replaced its history', async () => {
    const { database, store, seed, send } = await createFixture();
    try {
      const applied = receipt(
        await send('apply-before-snapshot', 'command.apply', {
          projectId,
          actor,
          expectedRevision: seed.resultingRevision,
          requestId: 'before-snapshot',
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: true },
          },
        }),
      );
      const saved = receipt(
        await send('snapshot', 'head.commit', {
          projectId,
          expectedRevision: applied.resultingRevision,
          requestKey: 'snapshot',
          policyDigest: 'synthetic',
          operationDigest: 'snapshot',
          bundle: store.readHead(projectId)!.bundle,
        }),
      );
      const before = store.readHead(projectId);
      await expect(
        send('undo-after-snapshot', 'command.undo', {
          projectId,
          actor,
          expectedRevision: saved.resultingRevision,
          requestId: 'after-snapshot',
        }),
      ).resolves.toMatchObject({ ok: false, code: 'operation-failed' });
      expect(store.readHead(projectId)).toEqual(before);
      expect(store.readReceipt(projectId, 'after-snapshot')).toBeUndefined();
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM project_head_command_history').get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it('does not select a different store for an unbound project', async () => {
    const { database, seed, send } = await createFixture();
    try {
      mocks.disposition.mockReturnValue({ kind: 'unbound' });
      await expect(
        send('unbound', 'command.undo', {
          projectId,
          actor,
          expectedRevision: seed.resultingRevision,
          requestId: 'stable',
        }),
      ).resolves.toMatchObject({ ok: true, value: { kind: 'unbound' } });
      expect(mocks.open).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it('refuses another command if the cached folder binding no longer matches', async () => {
    const { database, store, seed, send } = await createFixture();
    try {
      const command = {
        projectId,
        actor,
        expectedRevision: seed.resultingRevision,
        requestId: 'first',
        command: {
          type: 'timeline.setTrackMuted',
          payload: { compositionId: 'root', trackId: 'track-0', muted: true },
        },
      };
      const applied = receipt(await send('first-transport', 'command.apply', command));
      const before = store.readHead(projectId);
      mocks.same.mockReturnValue(false);
      await expect(
        send('changed-binding', 'command.undo', {
          projectId,
          actor,
          expectedRevision: applied.resultingRevision,
          requestId: 'blocked-undo',
        }),
      ).resolves.toMatchObject({ ok: false, code: 'changed' });
      expect(store.readHead(projectId)).toEqual(before);
      expect(store.readReceipt(projectId, 'blocked-undo')).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it('can report a changed folder after a command committed, so the exact request needs reconciliation', async () => {
    const { database, store, seed, send, sendRaw, restart, bindingFence } = await createFixture();
    try {
      const first = {
        projectId,
        actor,
        expectedRevision: seed.resultingRevision,
        requestId: 'initial-apply',
        command: {
          type: 'timeline.setTrackMuted',
          payload: { compositionId: 'root', trackId: 'track-0', muted: true },
        },
      };
      const applied = receipt(await send('initial', 'command.apply', first));
      const request = {
        ...first,
        expectedRevision: applied.resultingRevision,
        requestId: 'uncertain-apply',
        command: { ...first.command, payload: { ...first.command.payload, muted: false } },
      };
      // Model withProjectFolderOperation discovering a changed handle after its
      // callback has committed, before the response reaches the caller.
      mocks.operation.mockImplementationOnce(
        async (
          _handle: unknown,
          _projectId: unknown,
          _write: unknown,
          callback: (db: DatabaseSync) => unknown,
        ) => {
          await callback(database);
          return { ok: false, code: 'changed' };
        },
      );
      await expect(send('uncertain', 'command.apply', request)).resolves.toMatchObject({
        ok: false,
        code: 'changed',
      });
      const committed = store.readHead(projectId)!;
      expect(committed.revision).not.toBe(applied.resultingRevision);
      expect(committed.bundle.timeline.compositions.root!.tracks[0]!.muted).toBeUndefined();
      expect(store.readReceipt(projectId, request.requestId)).toMatchObject({
        resultingRevision: committed.revision,
      });
      await restart();
      await expect(sendRaw('binding-after-restart', 'command.binding', {})).resolves.toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { bindingFence } },
      });
      expect(receipt(await send('reconcile', 'command.apply', request)).resultingRevision).toBe(
        committed.revision,
      );
      expect(store.readHead(projectId)).toEqual(committed);
    } finally {
      database.close();
    }
  });

  it.each(['apply', 'undo', 'redo'] as const)(
    'refuses an uncertain %s retry against a replacement binding after restart',
    async (action) => {
      const { database, store, seed, send, sendRaw, restart, binding, bindingFence, handle } =
        await createFixture();
      const replacementDatabase = new DatabaseSync(':memory:');
      const replacementStore = new SqliteProjectHeadStore({ database: replacementDatabase });
      try {
        const initial = {
          projectId,
          actor,
          expectedRevision: seed.resultingRevision,
          requestId: 'initial-apply',
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: true },
          },
        };
        const applied = receipt(await send('initial', 'command.apply', initial));
        const undone =
          action === 'redo'
            ? receipt(
                await send('initial-undo', 'command.undo', {
                  projectId,
                  actor,
                  expectedRevision: applied.resultingRevision,
                  requestId: 'initial-undo',
                }),
              )
            : undefined;
        const request =
          action === 'apply'
            ? {
                ...initial,
                expectedRevision: applied.resultingRevision,
                requestId: 'uncertain',
                command: {
                  ...initial.command,
                  payload: { ...initial.command.payload, muted: false },
                },
              }
            : {
                projectId,
                actor,
                expectedRevision: (undone ?? applied).resultingRevision,
                requestId: 'uncertain',
              };

        // B starts with A's exact head and history, but is a different physical binding.
        for (const table of [
          'project_heads',
          'project_head_receipts',
          'project_head_undo',
          'project_head_command_history',
        ]) {
          for (const row of database.prepare(`SELECT * FROM ${table}`).all()) {
            const columns = Object.keys(row);
            replacementDatabase
              .prepare(
                `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
              )
              .run(...Object.values(row));
          }
        }
        const replacementHead = replacementStore.readHead(projectId);
        const replacementHistory = replacementDatabase
          .prepare('SELECT * FROM project_head_command_history')
          .all();
        const replacementUndo = replacementDatabase
          .prepare('SELECT * FROM project_head_undo')
          .all();
        const replacementReceipts = replacementDatabase
          .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
          .all();
        expect(replacementHead).toEqual(store.readHead(projectId));
        mocks.operation.mockImplementationOnce(
          async (
            _handle: unknown,
            _projectId: unknown,
            _write: unknown,
            callback: (db: DatabaseSync) => unknown,
          ) => {
            await callback(database);
            return { ok: false, code: 'changed' };
          },
        );
        await expect(send('uncertain', `command.${action}`, request)).resolves.toMatchObject({
          ok: false,
          code: 'changed',
        });
        expect(store.readReceipt(projectId, 'uncertain')).toBeDefined();
        await restart();

        const replacementBinding = { ...binding, database: { ...binding.database, ino: '99' } };
        const replacementHandle = { ...handle };
        mocks.disposition.mockReturnValue({
          kind: 'bound',
          record: { root: handle.root, binding: replacementBinding },
        });
        mocks.open.mockResolvedValue({ ok: true, value: replacementHandle });
        mocks.capture.mockReturnValue({ ok: true, value: replacementBinding });
        mocks.operation.mockImplementation(
          async (
            _handle: unknown,
            _projectId: unknown,
            _write: unknown,
            callback: (db: DatabaseSync) => unknown,
          ) => ({ ok: true, value: await callback(replacementDatabase) }),
        );
        vi.clearAllMocks();
        await expect(
          send('retry-on-replacement', `command.${action}`, request),
        ).resolves.toMatchObject({ ok: false, code: 'changed' });
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.operation).not.toHaveBeenCalled();
        expect(replacementStore.readHead(projectId)).toEqual(replacementHead);
        expect(replacementStore.readReceipt(projectId, 'uncertain')).toBeUndefined();
        expect(
          replacementDatabase.prepare('SELECT * FROM project_head_command_history').all(),
        ).toEqual(replacementHistory);
        expect(replacementDatabase.prepare('SELECT * FROM project_head_undo').all()).toEqual(
          replacementUndo,
        );
        expect(
          replacementDatabase
            .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
            .all(),
        ).toEqual(replacementReceipts);

        const prepared = await sendRaw('replacement-binding', 'command.binding', {});
        expect(prepared).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { bindingFence: expect.any(String) } },
        });
        expect(
          (prepared as { value: { value: { bindingFence: string } } }).value.value.bindingFence,
        ).not.toBe(bindingFence);
        await expect(
          send('retry-with-cached-replacement', `command.${action}`, request),
        ).resolves.toMatchObject({ ok: false, code: 'changed' });
        expect(replacementStore.readHead(projectId)).toEqual(replacementHead);
      } finally {
        replacementDatabase.close();
        database.close();
      }
    },
  );

  for (const action of ['apply', 'undo', 'redo'] as const) {
    it.each(['unbound', 'pending', 'different-root', 'different-binding'] as const)(
      `refuses ${action} if the catalog becomes %s after session admission`,
      async (change) => {
        const { database, store, seed, send, binding, handle } = await createFixture();
        try {
          mocks.same.mockImplementation((left: unknown, right: unknown) => left === right);
          const original = {
            projectId,
            actor,
            expectedRevision: seed.resultingRevision,
            requestId: 'initial-apply',
            command: {
              type: 'timeline.setTrackMuted',
              payload: { compositionId: 'root', trackId: 'track-0', muted: true },
            },
          };
          const applied = receipt(await send('initial', 'command.apply', original));
          const undone =
            action === 'redo'
              ? receipt(
                  await send('initial-undo', 'command.undo', {
                    projectId,
                    actor,
                    expectedRevision: applied.resultingRevision,
                    requestId: 'initial-undo',
                  }),
                )
              : undefined;
          const expectedRevision = (undone ?? applied).resultingRevision;
          const request =
            action === 'apply'
              ? {
                  ...original,
                  expectedRevision,
                  requestId: 'blocked',
                  command: {
                    ...original.command,
                    payload: { ...original.command.payload, muted: false },
                  },
                }
              : { projectId, actor, expectedRevision, requestId: 'blocked' };
          const beforeHead = store.readHead(projectId);
          const beforeHistory = database
            .prepare('SELECT * FROM project_head_command_history')
            .all();
          const beforeUndo = database.prepare('SELECT * FROM project_head_undo').all();
          const beforeReceipts = database
            .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
            .all();
          const disposition =
            change === 'unbound' || change === 'pending'
              ? { kind: change }
              : {
                  kind: 'bound',
                  record: {
                    root: change === 'different-root' ? 'different-root' : handle.root,
                    binding:
                      change === 'different-binding'
                        ? { ...binding, database: { ...binding.database, ino: '99' } }
                        : binding,
                  },
                };
          // Change the catalog only after getSession has admitted the cached handle,
          // at the point where the folder operation invokes its protected callback.
          mocks.operation.mockImplementationOnce(
            async (
              _handle: unknown,
              _projectId: unknown,
              _write: unknown,
              callback: (db: DatabaseSync) => unknown,
            ) => {
              mocks.disposition.mockReturnValue(disposition);
              return { ok: true, value: await callback(database) };
            },
          );
          await expect(send('catalog-race', `command.${action}`, request)).resolves.toMatchObject({
            ok: false,
            code: change === 'pending' ? 'recovery' : 'changed',
          });
          expect(store.readHead(projectId)).toEqual(beforeHead);
          expect(store.readReceipt(projectId, 'blocked')).toBeUndefined();
          expect(database.prepare('SELECT * FROM project_head_command_history').all()).toEqual(
            beforeHistory,
          );
          expect(database.prepare('SELECT * FROM project_head_undo').all()).toEqual(beforeUndo);
          expect(
            database
              .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
              .all(),
          ).toEqual(beforeReceipts);
        } finally {
          database.close();
        }
      },
    );
  }
});
