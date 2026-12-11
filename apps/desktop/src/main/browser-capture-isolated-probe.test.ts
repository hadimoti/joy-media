import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const electron = resolve(here, '../../node_modules/electron/dist/electron.exe');
const fixture = join(here, 'browser-capture-isolated-probe.fixture.cjs');
const persistence = resolve(here, '../../../../packages/project-persistence/src');

it.skipIf(process.platform !== 'win32')(
  'observes isolated-world capture through actual IPC using only a synthetic Electron profile',
  () => {
    expect(existsSync(electron)).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'port02-isolated-world-fixture-'));
    try {
      const scratch = join(root, 'scratch');
      const profile = join(root, 'profile');
      const build = join(root, 'build');
      mkdirSync(scratch);
      mkdirSync(profile);
      mkdirSync(join(build, 'main'), { recursive: true });
      const compile = (source: string) =>
        ts.transpileModule(readFileSync(source, 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
      const helper = join(build, 'main', 'browser-capture-context.js');
      writeFileSync(helper, compile(join(here, 'browser-capture-context.ts')));
      writeFileSync(join(build, 'origin-policy.js'), compile(join(here, '../origin-policy.ts')));
      const comparisonDir = join(build, 'comparison');
      mkdirSync(comparisonDir);
      for (const name of [
        'browser-source-inventory',
        'browser-source-capture',
        'browser-source-comparison',
      ]) {
        writeFileSync(join(comparisonDir, `${name}.js`), compile(join(persistence, `${name}.ts`)));
      }

      // Bundle the actual unmodified browser adapter into a test-only isolated-world script.
      const inventory = compile(join(persistence, 'browser-source-inventory.ts'));
      const capture = compile(join(persistence, 'browser-source-capture.ts'));
      const bundle = `(() => {
        const inventory = {};
        ((exports) => { ${inventory} })(inventory);
        const capture = {};
        ((exports, require) => { ${capture} })(capture, (id) => {
          if (id !== './browser-source-inventory.js') throw new Error('unexpected dependency');
          return inventory;
        });
        return capture.captureBrowserSources;
      })()`;
      const bundleFile = join(root, 'fixture-bundle.js');
      writeFileSync(bundleFile, bundle);
      const preload = join(root, 'fixture-preload.cjs');
      writeFileSync(
        preload,
        "const {contextBridge,ipcRenderer}=require('electron');" +
          "contextBridge.exposeInMainWorld('fixtureCapture',{invoke:(claim)=>ipcRenderer.invoke('fixture-capture',claim)});",
      );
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
        JOY_PROBE_PROFILE: profile,
        JOY_PROBE_SCRATCH: scratch,
        JOY_PROBE_HELPER: helper,
        JOY_PROBE_PRELOAD: preload,
        JOY_PROBE_BUNDLE: bundleFile,
        JOY_PROBE_COMPARISON: join(comparisonDir, 'browser-source-comparison.js'),
      };
      const child = spawnSync(
        electron,
        [
          fixture,
          `--user-data-dir=${profile}`,
          '--disable-gpu',
          '--disable-background-networking',
          '--no-proxy-server',
        ],
        { env, encoding: 'utf8', timeout: 45000, windowsHide: true },
      );
      const failedStage = child.stdout
        .split(/\r?\n/u)
        .find((line) => /^PROBE_FAILED:[a-z-]+$/u.test(line));
      expect({ success: child.status === 0 && child.error === undefined, failedStage }).toEqual({
        success: true,
        failedStage: undefined,
      });
      const marker = child.stdout.split(/\r?\n/u).find((line) => line.startsWith('PROBE_RESULT:'));
      expect(marker !== undefined).toBe(true);
      const result: unknown = JSON.parse(marker!.slice('PROBE_RESULT:'.length));
      expect(result).toEqual({
        isolatedAtStartup: true,
        actualEvent: true,
        captured: true,
        bytesPreserved: true,
        stringsPreserved: true,
        untrusted: true,
        forgedClaimIgnored: true,
        mainWorldPrototypeTamperingIsolated: true,
        reusedWorldContaminationNotAuthenticated: true,
        modifiedCaptureDetected: true,
        missingCapabilityRejected: true,
        wrongWindowRejected: true,
        wrongFrameRejected: true,
        wrongSessionRejected: true,
        wrongOriginRejected: true,
        sourceRaceRejected: true,
        transientWriteUndetectedButUntrusted: true,
        navigationDuringCaptureRejected: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);
