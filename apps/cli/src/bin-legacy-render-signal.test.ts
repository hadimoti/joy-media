import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { projectDoc } from './humanized/render-helpers.js';
import { loadProject } from './utils/project-loader.js';

describe('legacy render plan signals', () => {
  it('cancels an active plan without replacing a manifest or changing the reopened project', async () => {
    const tempRoot = realpathSync(qualifiedTestRoot());
    const dir = mkdtempSync(join(tempRoot, 'joy-legacy-plan-signal-'));
    try {
      const projectPath = join(dir, 'project.json');
      const sqlitePath = join(dir, 'profile.sqlite');
      const source = JSON.stringify(
        projectDoc({
          id: 'signal-fixture',
          tracks: [
            {
              id: 'track',
              clips: Array.from({ length: 8 }, (_, i) => ({
                id: `clip-${i}`,
                durationUs: 86_400_000_000,
              })),
            },
          ],
        }),
      );
      writeFileSync(projectPath, source);
      const before = loadProject(projectPath, sqlitePath);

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

      // Deliver the signal inside the spawned CLI after it announces an active plan.
      // This also exercises Node's Windows signal handler without killing the child externally.
      const bridge = join(dir, 'bridge.mjs');
      writeFileSync(
        bridge,
        `const write = process.stdout.write.bind(process.stdout);
let sent = false;
process.stdout.write = (chunk, ...args) => {
  const result = write(chunk, ...args);
  const marker = process.env.JOY_TEST_PLAN_JSON === '1' ? '"type":"start"' : 'Total Frames:';
  if (!sent && String(chunk).includes(marker)) {
    sent = true;
    const signal = process.env.JOY_TEST_PLAN_SIGNAL;
    setImmediate(() => process.emit(signal, signal));
  }
  return result;
};
await import(${JSON.stringify(pathToFileURL(executable).href)});
`,
      );

      for (const [signal, exitCode, json] of [
        ['SIGINT', 130, false],
        ['SIGINT', 130, true],
        ['SIGTERM', 143, false],
        ['SIGTERM', 143, true],
      ] as const) {
        const out = join(dir, `${signal}-${json ? 'json' : 'human'}`);
        mkdirSync(out);
        const manifest = join(out, 'signal-fixture.mp4.manifest.json');
        const priorManifest = 'previous synthetic manifest\n';
        writeFileSync(manifest, priorManifest);
        const child = spawn(
          process.execPath,
          [
            bridge,
            'render',
            'plan',
            '--project',
            projectPath,
            '--out',
            out,
            '--sqlite-path',
            sqlitePath,
            ...(json ? ['--json'] : []),
          ],
          {
            cwd: dir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              SystemRoot: process.env['SystemRoot'],
              PATH: process.env['PATH'],
              TEMP: dir,
              TMP: dir,
              TMPDIR: dir,
              APPDATA: dir,
              LOCALAPPDATA: dir,
              JOY_MEDIA_HOME: dir,
              JOY_MEDIA_ASSET_LIBRARY: join(dir, 'assets'),
              JOY_TEST_PLAN_JSON: json ? '1' : '0',
              JOY_TEST_PLAN_SIGNAL: signal,
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        const result = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
          timedOut: boolean;
          error: Error | undefined;
        }>((resolveResult) => {
          let timedOut = false;
          let error: Error | undefined;
          const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, 30_000);
          child.on('error', (caught) => {
            error = caught;
          });
          child.on('close', (code, closedSignal) => {
            clearTimeout(timer);
            resolveResult({ code, signal: closedSignal, timedOut, error });
          });
        });

        expect(result, stderr).toMatchObject({
          code: exitCode,
          signal: null,
          timedOut: false,
          error: undefined,
        });
        if (json) {
          const events = stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          expect(events.at(-1)).toMatchObject({ type: 'error', code: 'cancelled' });
          expect(
            events.filter((event) => event.type === 'complete' || event.type === 'error'),
          ).toHaveLength(1);
        } else {
          expect(stdout).toContain('Total Frames:');
          expect(stderr).toContain(`Render cancelled by ${signal}`);
        }
        expect(readdirSync(out)).toEqual(['signal-fixture.mp4.manifest.json']);
        expect(readFileSync(manifest, 'utf8')).toBe(priorManifest);
        const reopened = loadProject(projectPath, sqlitePath);
        if (before.source !== 'file' || reopened.source !== 'file')
          throw new Error('Expected file project');
        expect(reopened.project).toEqual(before.project);
        expect(reopened.contentHash).toBe(before.contentHash);
        expect(readFileSync(projectPath, 'utf8')).toBe(source);
      }
    } finally {
      console.info(`Retaining synthetic signal fixture: ${dir}`);
    }
  }, 120_000);
});
