// Opt-in, Windows-only synthetic qualification harness. It retains its scratch
// profile under this checkout and never starts the JOY application.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.platform !== 'win32')
  throw new Error('This isolated harness currently supports Windows only');
const fixtures = [
  {
    name: 'empty-edit',
    file: 'nonzero-pts-origin.mp4',
    sha256: 'c2fc09042d15b4236ee0466b42350518853b36831a53c68de1da0ba5806c3af2',
  },
  {
    name: 'vfr-boundaries',
    file: 'vfr-numbered.mp4',
    sha256: 'cb756c5431e83480f8b58a6419429a646f51085de14f4d2893ac10f0d0129efd',
  },
];
const electron = join(root, 'apps/desktop/node_modules/electron/dist/electron.exe');
const ffmpeg = process.argv[2];
if (!ffmpeg || !/^[A-Za-z]:[\\/]/u.test(ffmpeg) || !existsSync(ffmpeg)) {
  throw new Error('Pass the absolute path to an existing FFmpeg executable');
}
if (!existsSync(electron)) throw new Error('The existing Electron runtime is absent');
const sources = fixtures.map((fixture) => {
  const original = readFileSync(
    join(root, 'packages/test-fixtures/live-director-generated', fixture.file),
  );
  const digest = createHash('sha256').update(original).digest('hex');
  if (digest !== fixture.sha256)
    throw new Error(`Unexpected synthetic fixture digest: ${fixture.name}`);
  return { ...fixture, original, digest };
});

// Load the actual unmodified worker encoder in memory, without a build or an
// Electron package import (which may otherwise trigger runtime installation).
const encoderSource = readFileSync(
  join(root, 'apps/desktop/src/store/project-folder-proxy.ts'),
  'utf8',
);
const compiled = ts.transpileModule(encoderSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { generateFolderProxy } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`
);
const systemRoot = process.env.SystemRoot;
if (!systemRoot) throw new Error('SystemRoot is required');
const scratch = mkdtempSync(join(root, 'port04-synthetic-seek-'));
const profile = join(scratch, 'profile');
const temp = join(scratch, 'temp');
mkdirSync(profile);
mkdirSync(temp);
// A deliberately minimal child environment. All writable profile, cache and
// temporary locations point into the retained synthetic scratch directory.
const childEnv = {
  SystemRoot: systemRoot,
  WINDIR: systemRoot,
  PATH: join(systemRoot, 'System32'),
  USERPROFILE: scratch,
  APPDATA: scratch,
  LOCALAPPDATA: scratch,
  TEMP: temp,
  TMP: temp,
};
const launch = (_command, args, options) => spawn(ffmpeg, args, { ...options, env: childEnv });
const cases = [];
for (const source of sources) {
  const proxy = await generateFolderProxy(source.original, 120, undefined, launch);
  cases.push({
    name: source.name,
    fixtureSha256: source.digest,
    proxySha256: createHash('sha256').update(proxy).digest('hex'),
    original: source.original.toString('base64'),
    proxy: proxy.toString('base64'),
  });
}
const payload = JSON.stringify({ cases, profile, temp });
const child = spawnSync(
  electron,
  [
    join(root, 'tooling/qa/port04-proxy-seek-electron.cjs'),
    `--user-data-dir=${profile}`,
    `--disk-cache-dir=${join(scratch, 'cache')}`,
    '--disable-background-networking',
    '--no-proxy-server',
    '--disable-gpu',
  ],
  {
    cwd: root,
    env: childEnv,
    input: payload,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  },
);
const marker = child.stdout?.split(/\r?\n/u).find((line) => line.startsWith('PORT04_RESULT:'));
if (child.error || child.status !== 0 || !marker) {
  throw new Error(
    `Electron probe failed (${child.error?.message ?? child.status}); ${(child.stdout ?? '').slice(-2000)} ${(child.stderr ?? '').slice(-2000)}; scratch: ${scratch}`,
  );
}
const result = JSON.parse(marker.slice('PORT04_RESULT:'.length));
console.log(JSON.stringify({ scratch, ...result }, null, 2));
if (!result.passed) process.exitCode = 1;
