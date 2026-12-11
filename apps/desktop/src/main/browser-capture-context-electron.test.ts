import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const electron = resolve(here, '../../node_modules/electron/dist/electron.exe');
const fixture = join(here, 'browser-capture-context-electron.fixture.cjs');

it.skipIf(process.platform !== 'win32')(
  'checks actual Electron IPC and synthetic profile isolation without creating a persistent identity',
  () => {
    expect(existsSync(electron)).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'joy-port02-electron-context-'));
    try {
      const scratch = join(root, 'scratch');
      const build = join(root, 'build');
      mkdirSync(scratch);
      mkdirSync(join(build, 'main'), { recursive: true });
      const compile = (source: string, destination: string) => {
        const output = ts.transpileModule(readFileSync(source, 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        });
        writeFileSync(destination, output.outputText);
      };
      const helper = join(build, 'main', 'browser-capture-context.js');
      compile(join(here, 'browser-capture-context.ts'), helper);
      compile(join(here, '../origin-policy.ts'), join(build, 'origin-policy.js'));
      const preload = join(root, 'fixture-preload.cjs');
      writeFileSync(
        preload,
        "const {contextBridge,ipcRenderer}=require('electron');" +
          "contextBridge.exposeInMainWorld('joyContextFixture',{invoke:(value)=>ipcRenderer.invoke('joy-context-test',value)});",
      );

      const run = (name: string, mode: string) => {
        const profile = join(root, name);
        mkdirSync(profile, { recursive: true });
        const windowsDirectory = process.env['SystemRoot'];
        if (windowsDirectory === undefined) throw new Error('Windows system directory unavailable');
        const env: NodeJS.ProcessEnv = {
          SystemRoot: windowsDirectory,
          WINDIR: windowsDirectory,
          PATH: join(windowsDirectory, 'System32'),
          APPDATA: scratch,
          LOCALAPPDATA: scratch,
          USERPROFILE: scratch,
          HOME: scratch,
          TEMP: scratch,
          TMP: scratch,
          JOY_CONTEXT_TEST_PROFILE: profile,
          JOY_CONTEXT_TEST_SCRATCH: scratch,
          JOY_CONTEXT_TEST_HELPER: helper,
          JOY_CONTEXT_TEST_PRELOAD: preload,
          JOY_CONTEXT_TEST_MODE: mode,
        };
        delete env['ELECTRON_RUN_AS_NODE'];
        const child = spawnSync(
          electron,
          [
            fixture,
            `--user-data-dir=${profile}`,
            '--disable-gpu',
            '--disable-background-networking',
            '--no-proxy-server',
          ],
          { env, encoding: 'utf8', timeout: 30000, windowsHide: true },
        );
        const failure = child.stdout
          .split(/\r?\n/)
          .find((line) => /^JOY_CONTEXT_FIXTURE_FAILED:[a-z-]+$/.test(line));
        expect({ status: child.status, error: child.error?.name, failure }).toEqual({
          status: 0,
          error: undefined,
          failure: undefined,
        });
        const marker = child.stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith('JOY_CONTEXT_RESULT:'));
        expect(marker).toBeDefined();
        expect(marker).not.toContain(root);
        return JSON.parse(marker!.slice('JOY_CONTEXT_RESULT:'.length));
      };

      const first = run('profile-a', 'seed');
      const restart = run('profile-a', 'check');
      const separate = run('profile-b', 'check');
      for (const result of [first, restart, separate]) {
        expect(result).toMatchObject({
          version: '44.3.0',
          isolatedAtStartup: true,
          actualDefaultSession: true,
          actualStoragePathMatches: true,
          forgedClaims: {
            status: 'observed',
            capture: 'unverified',
            persistentIdentity: 'unsupported',
          },
          forgedClaimsNotReturned: true,
          first: {
            status: 'observed',
            capture: 'unverified',
            persistentIdentity: 'unsupported',
            backup: false,
            migrationEligible: false,
            emptyHandle: true,
            clonedHandleRejected: true,
          },
          currentInitially: true,
          otherWindow: { status: 'unsupported' },
          subframe: { status: 'unsupported' },
          invalidatedBySubframeNavigation: true,
          refreshed: { status: 'observed' },
          oldRejected: true,
          alternateSession: { status: 'unsupported' },
          mismatchedSessionData: { status: 'unsupported' },
          invalidatedByNavigation: true,
          otherOrigin: { status: 'unsupported' },
          afterReturn: { status: 'observed', persistentIdentity: 'unsupported' },
          oldStillRejected: true,
          closedRejected: true,
        });
      }
      expect(first.synthetic).toEqual({ storage: true, opfs: true });
      expect(restart.synthetic).toEqual({ storage: true, opfs: true });
      expect(separate.synthetic).toEqual({ storage: false, opfs: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);
