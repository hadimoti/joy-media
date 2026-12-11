import { spawn, type ChildProcess } from 'node:child_process';
import type * as NodeChildProcess from 'node:child_process';
import type * as NodeFsPromises from 'node:fs/promises';
import type * as NodeFs from 'node:fs';
import type * as NodeSqlite from 'node:sqlite';
import type * as LoggerModule from '../utils/logger.js';
import type * as RenderEncodeModule from './render-encode.js';
import type { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';
import { emitStructuredCliValue } from '../utils/logger.js';
import { handleRenderEncodeCommand, runHeadlessRenderer } from './render-encode.js';
import { handleRenderJobCommand } from './render-jobs.js';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';

const lifeline = vi.hoisted(() => ({
  setChildPid: vi.fn(),
  disconnect: vi.fn(),
  close: vi.fn(async () => {}),
  confirmed: vi.fn(() => true),
}));
vi.mock('./windows-render-lifeline.js', () => ({
  createWindowsRenderLifeline: vi.fn(async () => lifeline),
}));

const files = vi.hoisted(() => ({ lstat: vi.fn(), readFile: vi.fn() }));
const jobs = vi.hoisted(() => ({
  database: undefined as unknown as DatabaseSync,
  emitted: [] as unknown[],
  workerAlive: true,
}));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof NodeChildProcess>()),
  spawn: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof NodeFsPromises>()),
  lstat: files.lstat,
  readFile: files.readFile,
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof NodeFs>()),
  realpathSync: vi.fn((path: string) => path),
}));
vi.mock('node:sqlite', async (original) => ({
  ...(await original<typeof NodeSqlite>()),
  DatabaseSync: vi.fn(function () {
    return jobs.database;
  }),
}));
vi.mock('@joy-media/project-persistence/desktop', () => ({
  captureProjectFolderBinding: vi.fn(),
  readSavedProjectHead: vi.fn(),
  readSavedProjectLifecycleFromDatabase: vi.fn(),
  withProjectFolderOperation: vi.fn(),
  isLocalProcessAlive: vi.fn(() => jobs.workerAlive),
}));
vi.mock('../utils/project-folder-route.js', () => ({
  folderProfile: vi.fn(),
  openSelectedFolder: vi.fn(),
}));
vi.mock('../utils/project-loader.js', () => {
  class CommandFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly exitCode: 1 | 2 = 1,
    ) {
      super(message);
    }
  }
  return {
    CommandFailure,
    emitJson: (value: unknown) => jobs.emitted.push(value),
    getDefaultSqlitePath: vi.fn(),
    reportFailure: (error: unknown) => {
      throw error;
    },
    usageFailure: (message: string) => new CommandFailure('USAGE', message, 2),
  };
});
vi.mock('../utils/windows-render-runtime.js', () => ({ resolveWindowsRenderRuntime: vi.fn() }));
vi.mock('../utils/config.js', () => ({ getDefaultSqlitePath: vi.fn() }));
vi.mock('../utils/logger.js', async (original) => ({
  ...(await original<typeof LoggerModule>()),
  logError: vi.fn(),
  logStep: vi.fn(),
  logSuccess: vi.fn(),
}));
vi.mock('./render-encode.js', async (original) => ({
  ...(await original<typeof RenderEncodeModule>()),
  handleRenderEncodeCommand: vi.fn(),
}));

class FakeRenderer extends EventEmitter {
  pid: number | undefined = 42137;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  kill = vi.fn().mockReturnValue(true);

  close(code: number | null): void {
    this.exitCode = code;
    if (code === null) this.signalCode = 'SIGKILL';
    this.emit('close', code);
  }
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const runtime = { executable: 'synthetic-renderer', args: [] };

function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value });
}

function start(child: FakeRenderer) {
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const controller = new AbortController();
  const outcome = runHeadlessRenderer(runtime, '/synthetic/request.json', controller.signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { controller, outcome };
}

describe('synthetic renderer cancellation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    lifeline.setChildPid.mockClear();
    lifeline.disconnect.mockClear();
    lifeline.close.mockClear();
    lifeline.confirmed.mockReset().mockReturnValue(true);
    vi.spyOn(process, 'kill').mockReturnValue(true);
    files.lstat.mockResolvedValue({ isFile: () => true, size: 70 });
    files.readFile.mockResolvedValue(JSON.stringify({ version: 1, localProcessesStopped: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', originalPlatform);
    vi.mocked(spawn).mockReset();
    files.lstat.mockReset();
    files.readFile.mockReset();
  });

  it.each(['linux', 'win32'] as const)(
    'requests cooperative shutdown before killing a renderer on %s',
    async (os) => {
      platform(os);
      if (os === 'win32')
        files.readFile.mockResolvedValue(
          JSON.stringify({
            version: 1,
            kind: 'error',
            code: 'renderer_stopped',
            message: 'The offscreen renderer was stopped.',
          }),
        );
      const child = new FakeRenderer();
      const { controller, outcome } = start(child);
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.mocked(spawn).mock.calls.length).toBe(1);
      const [executable, args, options] = vi.mocked(spawn).mock.calls[0]!;
      expect(executable).toBe(runtime.executable);
      expect(args).toContain(
        os === 'linux' ? '--joy-media-parent-pipe' : '--joy-media-parent-socket',
      );
      expect(options.detached).toBe(os === 'linux');
      expect(options.stdio).toEqual(os === 'linux' ? ['pipe', 'ignore', 'ignore'] : 'ignore');
      expect(options.shell).toBe(false);
      controller.abort();
      if (os === 'linux') expect(child.stdin.end).toHaveBeenCalledOnce();
      else expect(lifeline.disconnect).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalled();
      child.close(1);
      expect(await outcome).toMatchObject({ code: 'cancelled' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(child.kill).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalled();
    },
  );

  it.each(['linux', 'win32'] as const)(
    'leaves normal renderer completion alone on %s',
    async (os) => {
      platform(os);
      const child = new FakeRenderer();
      const { outcome } = start(child);
      await Promise.resolve();
      await Promise.resolve();
      child.close(0);
      expect(await outcome).toBeUndefined();
      expect(child.stdin.end).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalled();
      expect(files.readFile).not.toHaveBeenCalled();
    },
  );

  it('refuses an older Windows renderer that exits successfully without authenticating', async () => {
    platform('win32');
    lifeline.confirmed.mockReturnValue(false);
    const child = new FakeRenderer();
    const { outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    child.close(0);
    expect(await outcome).toMatchObject({ code: 'renderer_failed' });
  });

  it('keeps Linux cleanup unconfirmed when the renderer has no receipt', async () => {
    platform('linux');
    files.lstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    child.close(1);
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
    expect(process.kill).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { version: 1, kind: 'error', code: 'renderer_cleanup_unconfirmed' },
    { version: 1, kind: 'error', code: 'renderer_failed' },
  ])('keeps Windows cleanup unconfirmed for receipt %s', async (receipt) => {
    platform('win32');
    if (receipt === undefined)
      files.lstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    else files.readFile.mockResolvedValue(JSON.stringify(receipt));
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    child.close(1);
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
  });

  it.each([
    {
      authenticated: true,
      receipt: { version: 1, kind: 'error', code: 'renderer_failed', localProcessesStopped: true },
      expected: 'cancelled',
    },
    {
      authenticated: false,
      receipt: { version: 1, kind: 'error', code: 'renderer_failed', localProcessesStopped: true },
      expected: 'renderer_cleanup_unconfirmed',
    },
    {
      authenticated: true,
      receipt: {
        version: 1,
        kind: 'error',
        code: 'renderer_cleanup_unconfirmed',
        localProcessesStopped: true,
      },
      expected: 'renderer_cleanup_unconfirmed',
    },
    {
      authenticated: true,
      receipt: { version: 1, kind: 'error', code: '', localProcessesStopped: true },
      expected: 'renderer_cleanup_unconfirmed',
    },
  ])(
    'checks authenticated raced cleanup: $expected',
    async ({ authenticated, receipt, expected }) => {
      platform('win32');
      lifeline.confirmed.mockReturnValue(authenticated);
      files.readFile.mockResolvedValue(JSON.stringify(receipt));
      const child = new FakeRenderer();
      const { controller, outcome } = start(child);
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      child.close(1);
      expect(await outcome).toMatchObject({ code: expected });
    },
  );

  it('targets only the live detached Linux renderer group after the grace period', async () => {
    platform('linux');
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(-42137, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
    child.close(null);
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
  });

  it('cannot accept a Linux cleanup receipt after forcing the renderer group', async () => {
    platform('linux');
    files.readFile.mockResolvedValue(
      JSON.stringify({
        version: 1,
        kind: 'error',
        code: 'renderer_stopped',
        localProcessesStopped: true,
      }),
    );
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    child.close(0);
    expect(await outcome).toMatchObject({
      code: 'renderer_cleanup_unconfirmed',
      message: expect.stringContaining('A detached native AAC encoder may still be running.'),
    });
    expect(files.readFile).not.toHaveBeenCalled();
  });

  it('falls back to the child handle if Linux group signalling fails', async () => {
    platform('linux');
    vi.mocked(process.kill).mockImplementation(() => {
      throw new Error('unavailable');
    });
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(-42137, 'SIGKILL');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    child.close(null);
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
  });

  it.each(['exit', 'signal'] as const)(
    'does not signal a Linux group after the renderer has exited by %s',
    async (exit) => {
      platform('linux');
      const child = new FakeRenderer();
      const { controller, outcome } = start(child);
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      if (exit === 'exit') child.exitCode = 0;
      else child.signalCode = 'SIGTERM';
      await vi.advanceTimersByTimeAsync(10_000);
      expect(process.kill).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      child.close(0);
      expect(await outcome).toMatchObject({
        code: exit === 'signal' ? 'renderer_cleanup_unconfirmed' : 'cancelled',
      });
    },
  );

  it('uses only the renderer handle for the Windows force fallback', async () => {
    platform('win32');
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(process.kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    child.close(null);
    expect(await outcome).toMatchObject({
      code: 'renderer_cleanup_unconfirmed',
      message: 'The renderer did not confirm that its local processes stopped.',
    });
  });

  it('does not report cancellation when shutdown has no confirmation protocol', async () => {
    platform('darwin');
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    child.close(null);
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
  });

  it('uses the Windows lifeline even when stdin is absent', async () => {
    platform('win32');
    files.readFile.mockResolvedValue(
      JSON.stringify({
        version: 1,
        kind: 'error',
        code: 'renderer_stopped',
      }),
    );
    const child = new FakeRenderer();
    Object.defineProperty(child, 'stdin', { value: undefined });
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    child.close(0);
    expect(await outcome).toMatchObject({ code: 'cancelled' });
  });

  it('reports an error during shutdown as unconfirmed cleanup', async () => {
    platform('win32');
    const child = new FakeRenderer();
    const { controller, outcome } = start(child);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    child.emit('error', new Error('synthetic process error'));
    expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
  });

  it.each([0, 1, undefined, process.pid])(
    'does not signal unsafe Linux group identifier %s',
    async (pid) => {
      platform('linux');
      const child = new FakeRenderer();
      child.pid = pid;
      const { controller, outcome } = start(child);
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(process.kill).not.toHaveBeenCalled();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      child.close(null);
      expect(await outcome).toMatchObject({ code: 'renderer_cleanup_unconfirmed' });
    },
  );
});

describe('synthetic background render jobs', () => {
  let db: DatabaseSync;
  const flags = {
    project: 'project-1',
    sqlitePath: 'synthetic.sqlite',
    json: true,
    apply: false,
    oauth: false,
  } as CliFlags;

  beforeEach(async () => {
    const sqlite = await vi.importActual<typeof NodeSqlite>('node:sqlite');
    db = new sqlite.DatabaseSync(':memory:');
    jobs.database = new Proxy(db, {
      get(target, property) {
        if (property === 'close') return () => undefined;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    jobs.emitted = [];
    jobs.workerAlive = true;
    vi.mocked(handleRenderEncodeCommand).mockReset();
    db.exec(`
      CREATE TABLE project_heads (project_id TEXT PRIMARY KEY);
      INSERT INTO project_heads VALUES ('project-1');
      CREATE TABLE local_render_jobs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_key TEXT NOT NULL,
        revision TEXT NOT NULL, preset TEXT NOT NULL, output TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','running','cancelling','succeeded','failed','cancelled')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result_json TEXT, error_code TEXT,
        publication_claimed INTEGER NOT NULL DEFAULT 0, worker_pid INTEGER,
        UNIQUE(project_id, request_key)
      );
      INSERT INTO local_render_jobs
        (id, project_id, request_key, revision, preset, output, state, created_at, updated_at)
      VALUES ('job-1', 'project-1', 'key-1', 'rev-1', 'mp4', 'synthetic.mp4', 'queued', 1, 1);
    `);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  function requestCancellation(): void {
    db.prepare("UPDATE local_render_jobs SET state = 'cancelling' WHERE id = 'job-1'").run();
  }

  function storedJob(): unknown {
    return db.prepare('SELECT state, error_code, result_json FROM local_render_jobs').get();
  }

  it.each([true, false])(
    'preserves an unconfirmed cleanup error when cancellation is %s observed by the worker',
    async (observed) => {
      const columns = db
        .prepare('PRAGMA table_info(local_render_jobs)')
        .all()
        .map((column) => column['name']);
      vi.mocked(handleRenderEncodeCommand).mockImplementation(async (_args, renderFlags) => {
        requestCancellation();
        if (observed) expect(renderFlags.machine?.claimPublication?.()).toBe(false);
        emitStructuredCliValue({
          version: 1,
          kind: 'error',
          code: 'renderer_cleanup_unconfirmed',
          message: 'The renderer did not confirm that its local processes stopped.',
        });
        return 1;
      });
      expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
      expect(storedJob()).toMatchObject({
        state: 'failed',
        error_code: 'RENDERER_CLEANUP_UNCONFIRMED',
        result_json: null,
      });
      expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
      expect(jobs.emitted.at(-1)).toMatchObject({
        state: 'failed',
        failureCode: 'RENDERER_CLEANUP_UNCONFIRMED',
      });
      expect(
        db
          .prepare('PRAGMA table_info(local_render_jobs)')
          .all()
          .map((column) => column['name']),
      ).toEqual([...columns, 'range_start', 'range_end', 'cancellation_confirmed']);
    },
  );

  it('freezes a range, rejects key conflicts and forwards only stored bounds, including legacy rows', async () => {
    const output = resolve('synthetic.mp4');
    db.prepare("UPDATE local_render_jobs SET output = ?, state = 'failed' WHERE id = 'job-1'").run(
      output,
    );
    vi.mocked(resolveWindowsRenderRuntime).mockReturnValue(runtime);
    vi.mocked(readSavedProjectHead).mockReturnValue({ revision: 'rev-1' } as ReturnType<
      typeof readSavedProjectHead
    >);
    const child = new FakeRenderer();
    Object.assign(child, { unref: vi.fn() });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    });
    const startFlags = { ...flags, output, idempotencyKey: 'key-1' };
    expect(await handleRenderJobCommand(['start'], startFlags)).toBe(0);
    await expect(
      handleRenderJobCommand(['start'], { ...startFlags, start: 1, end: 2 }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(
      await handleRenderJobCommand(['start'], {
        ...startFlags,
        idempotencyKey: 'key-2',
        start: 1,
        end: 2,
      }),
    ).toBe(0);
    const row = db
      .prepare(
        "SELECT id, range_start, range_end FROM local_render_jobs WHERE request_key = 'key-2'",
      )
      .get()!;
    expect(row).toMatchObject({ range_start: 1, range_end: 2 });
    await expect(
      handleRenderJobCommand(['start'], {
        ...startFlags,
        idempotencyKey: 'key-2',
        start: 1,
        end: 3,
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    vi.mocked(handleRenderEncodeCommand).mockImplementation(async () => 1);
    expect(
      await handleRenderJobCommand(['_run', String(row['id'])], { ...flags, start: 9, end: 10 }),
    ).toBe(0);
    expect(vi.mocked(handleRenderEncodeCommand).mock.lastCall?.[1]).toMatchObject({
      start: 1,
      end: 2,
    });
    db.prepare("UPDATE local_render_jobs SET state = 'queued' WHERE id = 'job-1'").run();
    expect(await handleRenderJobCommand(['_run', 'job-1'], { ...flags, start: 9, end: 10 })).toBe(
      0,
    );
    expect(vi.mocked(handleRenderEncodeCommand).mock.lastCall?.[1]).toMatchObject({
      start: undefined,
      end: undefined,
    });
  });

  it('does not hide cleanup uncertainty behind a job control failure', async () => {
    vi.mocked(handleRenderEncodeCommand).mockImplementation(async (_args, renderFlags) => {
      db.prepare('DELETE FROM project_heads').run();
      expect(renderFlags.machine?.claimPublication?.()).toBe(false);
      requestCancellation();
      emitStructuredCliValue({ version: 1, kind: 'error', code: 'renderer_cleanup_unconfirmed' });
      return 1;
    });
    expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
    expect(storedJob()).toMatchObject({
      state: 'failed',
      error_code: 'RENDERER_CLEANUP_UNCONFIRMED',
    });
  });

  it('retains an ordinary renderer failure when cancellation arrives before finalization', async () => {
    vi.mocked(handleRenderEncodeCommand).mockImplementation(async () => {
      requestCancellation();
      emitStructuredCliValue({ version: 1, kind: 'error', code: 'renderer_failed' });
      return 1;
    });
    expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
    expect(storedJob()).toMatchObject({ state: 'failed', error_code: 'RENDERER_FAILED' });
  });

  it('preserves the encoded result for a successful job', async () => {
    const result = { version: 1, kind: 'encoded', projectId: 'project-1', revision: 'rev-1' };
    vi.mocked(handleRenderEncodeCommand).mockImplementation(async () => {
      emitStructuredCliValue(result);
      return 0;
    });
    expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
    expect(storedJob()).toMatchObject({
      state: 'succeeded',
      error_code: null,
      result_json: JSON.stringify(result),
    });
    expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
    expect(jobs.emitted.at(-1)).toMatchObject({ state: 'succeeded', result });
  });

  it.each([
    { exitCode: 0, kind: 'error' },
    { exitCode: 1, kind: 'progress' },
  ])(
    'does not treat an invalid cancellation result as confirmation: %s',
    async ({ exitCode, kind }) => {
      vi.mocked(handleRenderEncodeCommand).mockImplementation(async () => {
        requestCancellation();
        emitStructuredCliValue({ version: 1, kind, code: 'cancelled' });
        return exitCode;
      });
      expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
      expect(storedJob()).toMatchObject({ state: 'failed' });
    },
  );

  it.each([true, false])(
    'keeps confirmed cancellation when the request is %s observed',
    async (observed) => {
      vi.mocked(handleRenderEncodeCommand).mockImplementation(async (_args, renderFlags) => {
        requestCancellation();
        if (observed) expect(renderFlags.machine?.claimPublication?.()).toBe(false);
        emitStructuredCliValue({ version: 1, kind: 'error', code: 'cancelled' });
        return 130;
      });
      expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
      expect(storedJob()).toMatchObject({
        state: 'cancelled',
        error_code: null,
        result_json: null,
      });
      expect(
        db.prepare('SELECT cancellation_confirmed FROM local_render_jobs').get(),
      ).toMatchObject({ cancellation_confirmed: 1 });
      expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
      expect(jobs.emitted.at(-1)).toMatchObject({ state: 'cancelled' });
    },
  );

  it('keeps an already queued cancellation without starting a renderer', async () => {
    expect(await handleRenderJobCommand(['cancel', 'job-1'], flags)).toBe(0);
    expect(storedJob()).toMatchObject({ state: 'cancelled', error_code: null });
    expect(jobs.emitted.at(-1)).toMatchObject({ state: 'cancelled' });
    expect(handleRenderEncodeCommand).not.toHaveBeenCalled();
  });

  it('keeps cancellation before renderer launch as a confirmed cancellation', async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof RenderEncodeModule>('./render-encode.js');
    vi.mocked(handleRenderEncodeCommand).mockImplementation(async (args, renderFlags) => {
      requestCancellation();
      await vi.advanceTimersByTimeAsync(250);
      return actual.handleRenderEncodeCommand(args, renderFlags);
    });
    expect(await handleRenderJobCommand(['_run', 'job-1'], flags)).toBe(0);
    expect(storedJob()).toMatchObject({ state: 'cancelled', error_code: null });
  });

  it('reports an exited cancelling worker as interrupted without claiming cleanup', async () => {
    db.prepare("UPDATE local_render_jobs SET state = 'cancelling', worker_pid = 12345").run();
    jobs.workerAlive = false;
    expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
    expect(jobs.emitted.at(-1)).toMatchObject({
      state: 'interrupted',
      failureCode: 'OUTCOME_UNKNOWN',
    });
    expect(storedJob()).toMatchObject({ state: 'cancelling', error_code: null });
  });

  it('reports legacy cancelled rows as unknown before and after the compatible migration', async () => {
    db.prepare("UPDATE local_render_jobs SET state = 'cancelled', worker_pid = 12345").run();
    expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
    expect(jobs.emitted.at(-1)).toMatchObject({
      state: 'interrupted',
      failureCode: 'OUTCOME_UNKNOWN',
    });
    expect(await handleRenderJobCommand(['cancel', 'job-1'], flags)).toBe(0);
    expect(jobs.emitted.at(-1)).toMatchObject({
      state: 'interrupted',
      failureCode: 'OUTCOME_UNKNOWN',
    });
    expect(storedJob()).toMatchObject({ state: 'cancelled', error_code: null });
    expect(db.prepare('SELECT cancellation_confirmed FROM local_render_jobs').get()).toMatchObject({
      cancellation_confirmed: 0,
    });
  });

  it.each([false, true])(
    'surfaces a saved cancellation error with confirmation marker %s',
    async (confirmed) => {
      if (confirmed) await handleRenderJobCommand(['cancel', 'job-1'], flags);
      db.prepare(
        "UPDATE local_render_jobs SET state = 'cancelled', error_code = 'RENDERER_CLEANUP_UNCONFIRMED'",
      ).run();
      expect(await handleRenderJobCommand(['show', 'job-1'], flags)).toBe(0);
      expect(jobs.emitted.at(-1)).toMatchObject({
        state: 'failed',
        failureCode: 'RENDERER_CLEANUP_UNCONFIRMED',
      });
    },
  );
});
