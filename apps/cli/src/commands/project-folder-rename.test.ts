import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type * as ProjectPersistenceDesktopModule from '@joy-media/project-persistence/desktop';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { runCli, type CliFlags } from '../cli.js';
import type * as ProjectFolderRouteModule from '../utils/project-folder-route.js';
import { CommandFailure } from '../utils/project-loader.js';
import { handleProjectCommand } from './project-cmd.js';

const mocks = vi.hoisted(() => ({ open: vi.fn(), operation: vi.fn() }));
vi.mock('../utils/project-folder-route.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectFolderRouteModule>();
  return { ...actual, openLocatedFolder: mocks.open };
});
vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectPersistenceDesktopModule>();
  return { ...actual, withProjectFolderOperation: mocks.operation };
});

const id = 'rename-folder';
let db: DatabaseSync;
let headStore: SqliteProjectHeadStore;
let baseRevision: string;
let directory: string;
let profile: string;
let folder: { projectId: string; root: string; close: ReturnType<typeof vi.fn> };

function bundle(projectId: string) {
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Before',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    exportPreset: 'custom',
  });
  return { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) };
}
function seed(store: SqliteProjectHeadStore, projectId: string) {
  return store.commit({
    projectId,
    requestKey: 'seed',
    expectedRevision: null,
    policyDigest: 'fixture',
    operationDigest: 'fixture',
    bundle: bundle(projectId),
  }).resultingRevision;
}
async function invoke(args: string[]) {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const code = await runCli(['project', 'rename', ...args, '--sqlite-path', profile, '--json']);
    expect(stdout).toHaveBeenCalledTimes(1);
    const envelope = JSON.parse(String(stdout.mock.calls[0]?.[0]));
    return {
      code,
      envelope,
      value: envelope.ok ? envelope.result : envelope.error,
      stderr: stderr.mock.calls.map((call) => String(call[0])).join(''),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}
function renameArgs(title: string, revision = baseRevision, key = 'rename-one') {
  return [id, title, '--expected-revision', revision, '--idempotency-key', key, '--apply'];
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'joy-cli-rename-'));
  profile = join(directory, 'profile.sqlite');
  db = new DatabaseSync(':memory:');
  headStore = new SqliteProjectHeadStore({ database: db });
  baseRevision = seed(headStore, id);
  folder = {
    projectId: id,
    root: join(directory, 'unchanged.joyproj'),
    close: vi.fn().mockResolvedValue(undefined),
  };
  mocks.open.mockReset().mockResolvedValue(folder);
  mocks.operation
    .mockReset()
    .mockImplementation(
      async (
        _folder: unknown,
        _id: string,
        _write: boolean,
        action: (database: DatabaseSync) => unknown,
      ) => ({ ok: true, value: await action(db) }),
    );
});
afterEach(() => {
  headStore.close();
  db.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('folder title rename', () => {
  it('requires approval before opening and leaves the head unchanged', async () => {
    const args = renameArgs('After').filter((value) => value !== '--apply');
    expect(await invoke(args)).toMatchObject({ code: 1, value: { code: 'APPROVAL_REQUIRED' } });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(headStore.readHead(id)?.revision).toBe(baseRevision);
  });

  it('renames under a borrowed connection, preserves the directory and inverse, and replays', async () => {
    const before = headStore.readHead(id)!;
    const originalRoot = folder.root;
    const result = await invoke(renameArgs('After'));
    expect(result).toMatchObject({
      code: 0,
      value: {
        kind: 'project-renamed',
        projectId: id,
        title: 'After',
        baseRevision,
        replayed: false,
      },
    });
    const revision = result.value.resultingRevision as string;
    expect(revision).not.toBe(baseRevision);
    const after = headStore.readHead(id)!;
    expect(after.bundle.visual.title).toBe('After');
    expect(after.bundle.timeline).toEqual(before.bundle.timeline);
    expect(headStore.readUndoHead(id, revision)?.bundle).toEqual(before.bundle);
    expect(folder.root).toBe(originalRoot);
    expect(folder.close).toHaveBeenCalledOnce();
    expect(mocks.operation).toHaveBeenCalledWith(folder, id, true, expect.any(Function));
    const later = headStore.commit({
      projectId: id,
      requestKey: 'later',
      expectedRevision: revision,
      policyDigest: 'fixture',
      operationDigest: 'later',
      bundle: { ...after.bundle, visual: { ...after.bundle.visual, title: 'Later' } },
    });
    const replay = await invoke(renameArgs('After'));
    expect(replay).toMatchObject({
      code: 0,
      value: { resultingRevision: revision, replayed: true },
    });
    expect(headStore.readHead(id)?.revision).toBe(later.resultingRevision);
    expect(headStore.readHead(id)?.bundle.visual.title).toBe('Later');
  });

  it('rejects stale revision and a reused key for different content', async () => {
    const stale = await invoke(renameArgs('After', 'stale', 'stale-key'));
    expect(stale.code).toBe(1);
    expect(stale.value).toMatchObject({ code: 'STALE_REVISION' });
    expect(headStore.readHead(id)?.revision).toBe(baseRevision);
    const first = await invoke(renameArgs('After'));
    expect(first.code).toBe(0);
    const conflict = await invoke(renameArgs('Different'));
    expect(conflict).toMatchObject({ code: 1, value: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' } });
    expect(headStore.readHead(id)?.bundle.visual.title).toBe('After');
  });

  it('refuses pending and unverified bindings without falling back', async () => {
    for (const code of ['PROJECT_FOLDER_RECOVERY', 'PROJECT_FOLDER_BINDING_UNVERIFIED']) {
      mocks.open.mockRejectedValueOnce(new CommandFailure(code, 'Recovery required.'));
      expect(await invoke(renameArgs('After'))).toMatchObject({ code: 1, value: { code } });
    }
    expect(mocks.operation).not.toHaveBeenCalled();
    expect(headStore.readHead(id)?.revision).toBe(baseRevision);
  });

  it('does not emit success when the guarded operation reports a changed binding', async () => {
    mocks.operation.mockResolvedValueOnce({
      ok: false,
      code: 'changed',
      message: 'Binding changed.',
    });
    expect(await invoke(renameArgs('After'))).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_FOLDER_CHANGED' },
    });
    expect(folder.close).toHaveBeenCalledOnce();
    expect(headStore.readHead(id)?.revision).toBe(baseRevision);
  });

  it('preserves stale, request-conflict and guard failures when close also fails', async () => {
    const privateDetail = 'C:/private/close-secret';
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const stale = await invoke(renameArgs('After', 'stale', 'stale-key'));
    expect(stale).toMatchObject({
      code: 1,
      value: { code: 'STALE_REVISION', currentRevision: baseRevision },
    });
    expect(JSON.stringify(stale)).not.toContain(privateDetail);
    expect(headStore.readHead(id)?.revision).toBe(baseRevision);

    const first = await invoke(renameArgs('After'));
    expect(first.code).toBe(0);
    const committed = headStore.readHead(id)!;
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const conflict = await invoke(renameArgs('Different'));
    expect(conflict).toMatchObject({ code: 1, value: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' } });
    expect(JSON.stringify(conflict)).not.toContain(privateDetail);
    expect(headStore.readHead(id)?.revision).toBe(committed.revision);

    mocks.operation.mockResolvedValueOnce({
      ok: false,
      code: 'changed',
      message: 'Binding changed.',
    });
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const guard = await invoke(renameArgs('After'));
    expect(guard).toMatchObject({ code: 1, value: { code: 'PROJECT_FOLDER_CHANGED' } });
    expect(JSON.stringify(guard)).not.toContain(privateDetail);
    expect(headStore.readHead(id)?.revision).toBe(committed.revision);
  });

  it('reports a safe unknown outcome on commit and replay close failures', async () => {
    const privateDetail = 'C:/private/close-secret';
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const outcome = await invoke(renameArgs('After'));
    const safeError = {
      code: 'PROJECT_RENAME_OUTCOME_UNKNOWN',
      retryable: false,
      message: 'The rename may have completed, but the project folder did not close cleanly.',
      remediation:
        'Inspect the saved project. Retry only the exact original rename request, including its expected revision and idempotency key.',
    };
    expect(outcome).toMatchObject({ code: 1, value: safeError });
    expect(outcome.envelope).not.toHaveProperty('result');
    expect(JSON.stringify(outcome)).not.toContain(privateDetail);
    const committed = headStore.readHead(id)!;
    expect(committed.bundle.visual.title).toBe('After');
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const replayCloseFailure = await invoke(renameArgs('After'));
    expect(replayCloseFailure).toMatchObject({ code: 1, value: safeError });
    expect(replayCloseFailure.envelope).not.toHaveProperty('result');
    expect(JSON.stringify(replayCloseFailure)).not.toContain(privateDetail);
    expect(headStore.readHead(id)?.revision).toBe(committed.revision);
    const retry = await invoke(renameArgs('After'));
    expect(retry).toMatchObject({
      code: 0,
      value: { replayed: true, resultingRevision: committed.revision },
    });
    expect(headStore.readHead(id)?.revision).toBe(committed.revision);
  });

  it('provides safe reconciliation guidance in human output', async () => {
    const privateDetail = 'C:/private/close-secret';
    folder.close.mockRejectedValueOnce(new Error(privateDetail));
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const flags = {
        json: false,
        apply: true,
        sqlitePath: profile,
        expectedRevision: baseRevision,
        idempotencyKey: 'rename-one',
      } as CliFlags;
      expect(await handleProjectCommand(['rename', id, 'After'], flags)).toBe(1);
      const text = diagnostics.mock.calls.flat().join(' ');
      expect(text).toContain(
        'The rename may have completed, but the project folder did not close cleanly.',
      );
      expect(text).toContain(
        'Retry only the exact original rename request, including its expected revision and idempotency key.',
      );
      expect(text).not.toContain(privateDetail);
      expect(output).not.toHaveBeenCalled();
    } finally {
      diagnostics.mockRestore();
      output.mockRestore();
    }
  });

  it('keeps the existing native rename branch for an unbound project', async () => {
    mocks.open.mockResolvedValueOnce(undefined);
    const native = new SqliteProjectHeadStore(profile);
    const nativeRevision = seed(native, id);
    native.close();
    const renamed = await invoke(renameArgs('Native after', nativeRevision, 'native-rename'));
    expect(renamed).toMatchObject({
      code: 0,
      value: { kind: 'project-renamed', title: 'Native after', replayed: false },
    });
    const saved = new SqliteProjectHeadStore(profile);
    try {
      expect(saved.readHead(id)?.bundle.visual.title).toBe('Native after');
    } finally {
      saved.close();
    }
    expect(mocks.operation).not.toHaveBeenCalled();
  });
});
