import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock('./cli.js');
  vi.doUnmock('./machine-command.js');
  vi.doUnmock('./commands/speech-command.js');
  vi.doUnmock('./commands/render-encode.js');
  vi.doUnmock('./commands/render-cmd.js');
  vi.doUnmock('./utils/logger.js');
});

describe('machine render cancellation and reopen', () => {
  it('cancels a spawned CLI plan and reopens the synthetic project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-spawned-signal-'));
    try {
      const { projectDoc } = await import('./humanized/render-helpers.js');
      const { loadProject } = await import('./utils/project-loader.js');
      const path = join(dir, 'project.json');
      const sqlitePath = join(dir, 'profile.sqlite');
      const out = join(dir, 'output');
      const source = JSON.stringify(
        projectDoc({
          id: 'spawned-fixture',
          tracks: [
            {
              id: 't1',
              clips: Array.from({ length: 100 }, (_, i) => ({
                id: `c${i}`,
                durationUs: 86_400_000_000,
              })),
            },
          ],
        }),
      );
      writeFileSync(path, source);
      const before = loadProject(path, sqlitePath);
      const require = createRequire(import.meta.url);
      const esbuildPath = require.resolve('esbuild', {
        paths: [dirname(require.resolve('vitest/node'))],
      });
      const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
      const executable = join(dir, 'cli.mjs');
      await esbuild.build({
        entryPoints: [resolve(dirname(fileURLToPath(import.meta.url)), 'bin.ts')],
        outfile: executable,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
        logLevel: 'silent',
        banner: {
          js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
        },
      });
      // Windows child.kill('SIGINT') terminates instead of delivering Node's SIGINT handler.
      // This test-only IPC bridge invokes that handler in the actual child process.
      const bridge = join(dir, 'bridge.mjs');
      writeFileSync(
        bridge,
        `process.on('message', message => {
        if (message !== 'interrupt') return;
        process.emit('SIGINT', 'SIGINT');
        process.send({ delivered: true }, () => process.disconnect());
      });
      await import(${JSON.stringify(pathToFileURL(executable).href)});
      `,
      );
      const windows = process.platform === 'win32';
      const child = spawn(
        process.execPath,
        [
          windows ? bridge : executable,
          'render',
          'plan',
          '--project',
          path,
          '--out',
          out,
          '--sqlite-path',
          sqlitePath,
          '--format',
          'ndjson',
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          env: {
            SystemRoot: process.env['SystemRoot'],
            PATH: process.env['PATH'],
            TEMP: dir,
            TMP: dir,
            HOME: dir,
            USERPROFILE: dir,
            APPDATA: dir,
            LOCALAPPDATA: dir,
            JOY_MEDIA_HOME: dir,
          },
        },
      );
      let stdout = '';
      let stderr = '';
      let requested = false;
      let delivered = false;
      if (!child.stdout || !child.stderr) throw new Error('Expected piped CLI output');
      child.on('message', (message) => {
        if (message && typeof message === 'object' && 'delivered' in message) delivered = true;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (
          !requested &&
          stdout.split('\n').some((line) => {
            try {
              const event = JSON.parse(line);
              return event.type === 'progress' && event.stage === 'start';
            } catch {
              return false;
            }
          })
        ) {
          requested = true;
          if (windows) child.send('interrupt');
          else child.kill('SIGINT');
        }
      });
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveResult, reject) => {
          const timeout = setTimeout(() => {
            child.kill();
            reject(new Error('CLI cancellation timed out'));
          }, 30_000);
          child.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
          child.on('close', (code, signal) => {
            clearTimeout(timeout);
            resolveResult({ code, signal });
          });
        },
      );
      expect(requested, stderr).toBe(true);
      if (windows) expect(delivered).toBe(true);
      expect(result).toEqual({ code: 130, signal: null });
      const events = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const terminal = events.filter((event) =>
        ['cancelled', 'failed', 'completed'].includes(event.type),
      );
      expect(terminal).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: 'cancelled',
        exitCode: 130,
        error: { code: 'CANCELLED' },
      });
      expect(readdirSync(out)).toEqual([]);
      const reopened = loadProject(path, sqlitePath);
      if (before.source !== 'file' || reopened.source !== 'file')
        throw new Error('Expected file project');
      expect(reopened.project).toEqual(before.project);
      expect(reopened.contentHash).toBe(before.contentHash);
      expect(readFileSync(path, 'utf8')).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('does not report an already-cancelled empty render as complete', async () => {
    const { runHeadlessRender } = await import('./commands/render-cmd.js');
    const { createDefaultProject } = await import('./utils/project-loader.js');
    const dir = mkdtempSync(join(tmpdir(), 'joy-signal-empty-'));
    try {
      const controller = new AbortController();
      const reason = new Error('cancelled before render');
      controller.abort(reason);
      await expect(
        runHeadlessRender({
          project: createDefaultProject('Empty fixture'),
          preset: 'mp4',
          outDir: join(dir, 'out'),
          concurrency: 2,
          json: false,
          signal: controller.signal,
          libraryDirectory: dir,
        }),
      ).rejects.toBe(reason);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'cancels an active render on %s and reopens the unchanged project',
    async (signal, exitCode) => {
      const dir = mkdtempSync(join(tmpdir(), 'joy-signal-fixture-'));
      try {
        const { projectDoc } = await import('./humanized/render-helpers.js');
        const { loadProject } = await import('./utils/project-loader.js');
        const { runCli } = await import('./cli.js');
        const { signalMachineCommand } = await import('./machine-command.js');
        const path = join(dir, 'project.json');
        const out = join(dir, 'output');
        const source = JSON.stringify(
          projectDoc({
            id: 'signal-fixture',
            tracks: [
              {
                id: 't1',
                clips: Array.from({ length: 4 }, (_, i) => ({
                  id: `c${i}`,
                  durationUs: 86_400_000_000,
                })),
              },
            ],
          }),
        );
        writeFileSync(path, source);
        const before = loadProject(path, join(dir, 'profile.sqlite'));
        const records: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
          records.push(String(chunk));
          return true;
        }) as typeof process.stdout.write);
        const pending = runCli([
          'render',
          'plan',
          '--project',
          path,
          '--out',
          out,
          '--sqlite-path',
          join(dir, 'profile.sqlite'),
          '--format',
          'ndjson',
        ]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(signalMachineCommand(signal)).toBe(true);
        expect(signalMachineCommand(signal)).toBe(true);
        expect(await pending).toBe(exitCode);
        const events = records
          .join('')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events.filter((event) => event.type === 'cancelled')).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: 'cancelled',
          exitCode,
          error: { code: 'CANCELLED' },
        });
        expect(events.some((event) => event.type === 'completed')).toBe(false);
        expect(readdirSync(out)).toEqual([]);
        const reopened = loadProject(path, join(dir, 'profile.sqlite'));
        if (before.source !== 'file' || reopened.source !== 'file')
          throw new Error('Expected file project');
        expect(reopened.project).toEqual(before.project);
        expect(reopened.contentHash).toBe(before.contentHash);
        expect(readFileSync(path, 'utf8')).toBe(source);
        expect(signalMachineCommand(signal)).toBe(false);
      } finally {
        vi.restoreAllMocks();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('OPS-02-T3 cancellable long jobs and clean reopen', () => {
  // Folder locks (`<project>.lock`, `.lock.claim-*`) and atomic-write temp files must not survive.
  const residue = (root: string): string[] =>
    readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((entry) =>
      /\.lock(?:\.claim-[^\\/]*)?$|\.lock[\\/]|\.tmp$/u.test(entry),
    );
  const terminalTypes = ['completed', 'failed', 'cancelled'];
  const parse = (records: readonly string[]) =>
    records
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  async function longFixture(dir: string, clips = 4) {
    const { projectDoc } = await import('./humanized/render-helpers.js');
    const { loadProject } = await import('./utils/project-loader.js');
    const path = join(dir, 'project.json');
    const sqlitePath = join(dir, 'profile.sqlite');
    const source = JSON.stringify(
      projectDoc({
        id: 'ops02-t3-fixture',
        tracks: [
          {
            id: 't1',
            clips: Array.from({ length: clips }, (_, i) => ({
              id: `c${i}`,
              durationUs: 86_400_000_000,
            })),
          },
        ],
      }),
    );
    writeFileSync(path, source);
    const before = loadProject(path, sqlitePath);
    const assertUnchanged = () => {
      const reopened = loadProject(path, sqlitePath);
      if (before.source !== 'file' || reopened.source !== 'file')
        throw new Error('Expected file project');
      expect(reopened.project).toEqual(before.project);
      expect(reopened.contentHash).toBe(before.contentHash);
      expect(readFileSync(path, 'utf8')).toBe(source);
    };
    return { path, sqlitePath, assertUnchanged };
  }

  function captureStdout(): string[] {
    const records: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      records.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    return records;
  }

  it('stops an active render at its --timeout-ms deadline without publishing output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-ops02-t3-deadline-'));
    try {
      // Same long fixture size as the spawned-process test; 1 ms is the smallest accepted deadline.
      const fixture = await longFixture(dir, 100);
      const { runCli } = await import('./cli.js');
      const { signalMachineCommand } = await import('./machine-command.js');
      const out = join(dir, 'output');
      const records = captureStdout();
      const exitCode = await runCli([
        'render',
        'plan',
        '--project',
        fixture.path,
        '--out',
        out,
        '--sqlite-path',
        fixture.sqlitePath,
        '--format',
        'ndjson',
        '--timeout-ms',
        '1',
      ]);
      vi.restoreAllMocks();
      expect(exitCode).toBe(1);
      const events = parse(records);
      expect(events[0]).toMatchObject({ type: 'started', sequence: 1 });
      expect(events.filter((event) => terminalTypes.includes(String(event.type)))).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: 'failed',
        exitCode: 1,
        error: { code: 'REQUEST_TIMEOUT', retryable: true },
      });
      expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
      expect(residue(dir)).toEqual([]);
      expect(signalMachineCommand('SIGINT')).toBe(false);
      fixture.assertUnchanged();
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'releases the project after %s so the next render starts cleanly',
    async (signal, exitCode) => {
      const dir = mkdtempSync(join(tmpdir(), 'joy-ops02-t3-rerun-'));
      try {
        const fixture = await longFixture(dir);
        const { runCli } = await import('./cli.js');
        const { signalMachineCommand } = await import('./machine-command.js');
        const out = join(dir, 'output');
        for (const attempt of [1, 2]) {
          const records = captureStdout();
          const pending = runCli([
            'render',
            'plan',
            '--project',
            fixture.path,
            '--out',
            out,
            '--sqlite-path',
            fixture.sqlitePath,
            '--format',
            'ndjson',
          ]);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(signalMachineCommand(signal)).toBe(true);
          expect(await pending, `attempt ${attempt}`).toBe(exitCode);
          vi.restoreAllMocks();
          const events = parse(records);
          expect(events[0]).toMatchObject({ type: 'started', sequence: 1 });
          expect(events.filter((event) => terminalTypes.includes(String(event.type)))).toHaveLength(
            1,
          );
          expect(events.at(-1)).toMatchObject({
            type: 'cancelled',
            exitCode,
            error: { code: 'CANCELLED' },
          });
          expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
          expect(residue(dir)).toEqual([]);
          expect(signalMachineCommand(signal)).toBe(false);
        }
        fixture.assertUnchanged();
      } finally {
        vi.restoreAllMocks();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe('entrypoint render signal ownership', () => {
  it.each([true, false])(
    'waits for an active render after repeated signals (machine=%s)',
    async (machine) => {
      const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
      vi.spyOn(process, 'on').mockImplementation(((
        event: string,
        handler: (signal: NodeJS.Signals) => void,
      ) => {
        if (event === 'SIGINT' || event === 'SIGTERM') handlers.set(event, handler);
        return process;
      }) as typeof process.on);
      const exit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as typeof process.exit);
      let finish!: (code: number) => void;
      const pending = new Promise<number>((resolve) => {
        finish = resolve;
      });
      const signalRender = vi.fn(() => true);
      const signalMachine = vi.fn(() => true);
      vi.doMock('./cli.js', () => ({
        runCli: () => pending,
        formatError: String,
        handleUnhandledError: vi.fn(),
      }));
      vi.doMock('./machine-command.js', () => ({
        usesMachineContract: () => machine,
        signalMachineCommand: signalMachine,
      }));
      vi.doMock('./commands/speech-command.js', () => ({ signalSpeechCommand: () => false }));
      vi.doMock('./commands/render-encode.js', () => ({ signalLinuxRender: signalRender }));
      vi.doMock('./commands/render-cmd.js', () => ({ signalRenderPlan: () => false }));
      vi.doMock('./utils/logger.js', () => ({ logError: vi.fn() }));
      try {
        await import('./bin.js');
        handlers.get('SIGINT')?.('SIGINT');
        handlers.get('SIGINT')?.('SIGINT');
        handlers.get('SIGTERM')?.('SIGTERM');
        expect(signalRender).toHaveBeenCalledTimes(3);
        expect(signalMachine).toHaveBeenCalledTimes(machine ? 3 : 0);
        expect(exit).not.toHaveBeenCalled();
      } finally {
        finish(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  );
});
