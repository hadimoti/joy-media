import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  IsolatedInstallError,
  WINDOWS_INSTALL_REQUIRED_FILES,
  assertDisjointSandboxRoots,
  assertIsolatedSandboxTarget,
  bareImportSpecifiers,
  buildSetupJoyMediaPs1,
  collectImportSpecifiers,
  installIsolatedWindowsApp,
  locateInstalledPackage,
  missingEntryPoints,
  packageEntryPoints,
  packageNameOf,
  readWorkspacePackages,
  scanStagedImportsIncremental,
  snapshotDirectoryDigests,
  thirdPartyDependencyNames,
  thirdPartyRuntimeClosure,
  uninstallIsolatedWindowsApp,
  unresolvedThirdPartyImports,
  unresolvedWorkspaceImports,
  upgradeIsolatedWindowsApp,
  validateWindowsInstallPayload,
  workspaceDependencyNames,
  workspaceImportSpecifiers,
  workspaceRuntimeClosure,
  type WorkspaceManifest,
  type WorkspacePackage,
} from '../../scripts/workspace-staging.mjs';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function workspacePackage(manifest: WorkspaceManifest): WorkspacePackage {
  return { name: manifest.name ?? '', dir: `/repo/${manifest.name ?? ''}`, manifest };
}

function packagesOf(...manifests: WorkspaceManifest[]): Map<string, WorkspacePackage> {
  return new Map(manifests.map((manifest) => [manifest.name ?? '', workspacePackage(manifest)]));
}

describe('workspaceDependencyNames', () => {
  it('lists workspace dependencies only, and ignores devDependencies and registry packages', () => {
    expect(
      workspaceDependencyNames({
        name: '@joy-media/app',
        dependencies: {
          '@joy-media/a': 'workspace:*',
          zod: '^4.0.0',
          '@joy-media/b': 'workspace:^',
        },
        devDependencies: { '@joy-media/dev-only': 'workspace:*' },
      }),
    ).toEqual(['@joy-media/a', '@joy-media/b']);
  });
});

describe('workspaceRuntimeClosure', () => {
  const leaf: WorkspaceManifest = { name: '@joy-media/leaf' };
  const middle: WorkspaceManifest = {
    name: '@joy-media/middle',
    dependencies: { '@joy-media/leaf': 'workspace:*' },
  };
  const devOnly: WorkspaceManifest = { name: '@joy-media/dev-only' };

  it('includes the packages a dependency pulls in, sorted by name', () => {
    const closure = workspaceRuntimeClosure(
      [
        {
          name: '@joy-media/app',
          dependencies: { '@joy-media/middle': 'workspace:*' },
          devDependencies: { '@joy-media/dev-only': 'workspace:*' },
        },
      ],
      packagesOf(leaf, middle, devOnly),
    );
    expect(closure.map((entry) => entry.name)).toEqual(['@joy-media/leaf', '@joy-media/middle']);
  });

  it('stages a package once when two apps, or a cycle, reach it more than once', () => {
    const left: WorkspaceManifest = {
      name: '@joy-media/left',
      dependencies: { '@joy-media/right': 'workspace:*' },
    };
    const right: WorkspaceManifest = {
      name: '@joy-media/right',
      dependencies: { '@joy-media/left': 'workspace:*' },
    };
    const closure = workspaceRuntimeClosure(
      [
        { name: '@joy-media/one', dependencies: { '@joy-media/left': 'workspace:*' } },
        { name: '@joy-media/two', dependencies: { '@joy-media/left': 'workspace:*' } },
      ],
      packagesOf(left, right),
    );
    expect(closure.map((entry) => entry.name)).toEqual(['@joy-media/left', '@joy-media/right']);
  });

  it('fails when a workspace dependency has no package, instead of skipping it', () => {
    expect(() =>
      workspaceRuntimeClosure(
        [{ name: '@joy-media/app', dependencies: { '@joy-media/ghost': 'workspace:*' } }],
        packagesOf(leaf),
      ),
    ).toThrow('@joy-media/app depends on @joy-media/ghost');
  });
});

describe('staged imports', () => {
  it('finds static, dynamic and CommonJS imports of workspace packages, with their subpaths', () => {
    expect(
      workspaceImportSpecifiers(
        [
          "import { a } from '@joy-media/provider-sdk';",
          "export { b } from '@joy-media/provider-oauth/chatgpt.js';",
          "const c = await import('@joy-media/export-core');",
          "const d = require('@joy-media/job-protocol');",
          "import '@joy-media/render-ir';",
          "import { e } from 'zod'; // not a workspace package",
        ].join('\n'),
      ),
    ).toEqual([
      '@joy-media/export-core',
      '@joy-media/job-protocol',
      '@joy-media/provider-oauth/chatgpt.js',
      '@joy-media/provider-sdk',
      '@joy-media/render-ir',
    ]);
  });

  it('does not treat workspace-looking text inside strings or comments as imports', () => {
    expect(
      workspaceImportSpecifiers(
        [
          `const message = "from '@joy-media/not-a-real-package'";`,
          `// import('@joy-media/comment-only')`,
          `const escaped = /require\\('@joy-media/regex-only'\\)/;`,
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('flags the package the old fixed list forgot', () => {
    const stagedBeforeTheFix = packagesOf(
      { name: '@joy-media/provider-sdk', exports: { '.': './dist/index.js' } },
      { name: '@joy-media/project-schema', exports: { '.': './dist/index.js' } },
    );
    expect(
      unresolvedWorkspaceImports(
        ['@joy-media/provider-oauth', '@joy-media/provider-sdk'],
        [...stagedBeforeTheFix.values()],
      ),
    ).toEqual(['@joy-media/provider-oauth']);
  });

  it('flags a subpath that the staged package does not export, and accepts one it does', () => {
    const staged = [
      workspacePackage({
        name: '@joy-media/provider-oauth',
        exports: { '.': './dist/index.js', './chatgpt.js': './dist/chatgpt.js' },
      }),
    ];
    expect(
      unresolvedWorkspaceImports(
        [
          '@joy-media/provider-oauth',
          '@joy-media/provider-oauth/chatgpt.js',
          '@joy-media/provider-oauth/secret.js',
        ],
        staged,
      ),
    ).toEqual(['@joy-media/provider-oauth/secret.js']);
  });

  it('accepts a subpath that an exports pattern covers', () => {
    const staged = [
      workspacePackage({
        name: '@joy-media/ui',
        exports: { './features/*': './dist/features/*.js' },
      }),
    ];
    expect(unresolvedWorkspaceImports(['@joy-media/ui/features/a'], staged)).toEqual([]);
  });
});

describe('package entry points', () => {
  it('collects main and every file target of exports, and skips patterns', () => {
    expect(
      packageEntryPoints({
        main: './dist/index.js',
        exports: {
          '.': { types: './dist/index.d.ts', default: './dist/index.js' },
          './chatgpt.js': { types: './dist/chatgpt.d.ts', default: './dist/chatgpt.js' },
          './features/*': './dist/features/*.js',
        },
      }),
    ).toEqual(['dist/chatgpt.d.ts', 'dist/chatgpt.js', 'dist/index.d.ts', 'dist/index.js']);
  });

  it('reports the entry points that the staged folder does not have', () => {
    // `resolve` is what the helper uses, so the fake file set matches on Windows and POSIX alike.
    const present = new Set([
      resolve('/staged', 'dist/index.js'),
      resolve('/staged', 'dist/index.d.ts'),
    ]);
    expect(
      missingEntryPoints(
        {
          main: './dist/index.js',
          exports: {
            '.': { types: './dist/index.d.ts', default: './dist/index.js' },
            './x.js': './dist/x.js',
          },
        },
        '/staged',
        (path) => present.has(path),
      ),
    ).toEqual(['dist/x.js']);
  });
});

function nonTestSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return nonTestSourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

function importedWorkspacePackages(appDir: string): Set<string> {
  const names = new Set<string>();
  for (const file of nonTestSourceFiles(join(repoRoot, appDir, 'src'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(
      /from '(@joy-media\/[a-z0-9-]+)(?:\/[^']*)?'/g,
    )) {
      names.add(match[1] ?? '');
    }
  }
  return names;
}

describe('the staged workspace packages of this repository', () => {
  it('cover every workspace package that the desktop and Worker source imports at runtime', async () => {
    const packages = await readWorkspacePackages(repoRoot);
    const roots = ['@joy-media/desktop', '@joy-media/worker'].map((name) => {
      const found = packages.get(name);
      if (found === undefined) throw new Error(`${name} is not a workspace package`);
      return found.manifest;
    });
    const staged = new Set(workspaceRuntimeClosure(roots, packages).map((entry) => entry.name));

    const imported = new Set([
      ...importedWorkspacePackages('apps/desktop'),
      ...importedWorkspacePackages('apps/worker'),
    ]);
    // Guards the drift that broke the packaged app: an import that is not a declared dependency.
    expect([...imported].filter((name) => !staged.has(name))).toEqual([]);
    // The two packages the old fixed list named, and the one it had forgotten.
    for (const name of [
      '@joy-media/provider-sdk',
      '@joy-media/project-schema',
      '@joy-media/provider-oauth',
    ]) {
      expect(staged.has(name)).toBe(true);
    }
  });

  it('stage the third-party package that the Worker imports, and nothing else from the registry', async () => {
    const packages = await readWorkspacePackages(repoRoot);
    const owners = ['@joy-media/desktop', '@joy-media/worker'].map((name) => {
      const found = packages.get(name);
      if (found === undefined) throw new Error(`${name} is not a workspace package`);
      return found;
    });
    // Needs `pnpm install`, as the packager does: every Worker runtime package must be found.
    const closure = thirdPartyRuntimeClosure(owners, locateInstalledPackage);
    expect(closure.map((entry) => entry.name)).toEqual([
      '@agentclientprotocol/sdk',
      '@fontsource-variable/inter',
      '@fontsource-variable/vazirmatn',
      '@fontsource/noto-naskh-arabic',
      '@fontsource/noto-sans-arabic',
      'playwright-core',
    ]);
  });
});

describe('third-party runtime packages', () => {
  it('rejects conflicting installed copies of a flattened dependency', () => {
    const owners = [
      { name: 'first', dir: '/first', manifest: { dependencies: { shared: '^1' } } },
      { name: 'second', dir: '/second', manifest: { dependencies: { shared: '^2' } } },
    ];
    expect(() =>
      thirdPartyRuntimeClosure(owners, (_name, from) => ({
        dir: `${from}/node_modules/shared`,
        manifest: { name: 'shared' },
      })),
    ).toThrow(/shared.*different installed copies/);
  });

  it('accepts repeated requests resolving to the same flattened dependency', () => {
    const owners = [
      { name: 'first', dir: '/first', manifest: { dependencies: { shared: '^1' } } },
      { name: 'second', dir: '/second', manifest: { dependencies: { shared: '^1' } } },
    ];
    const locate = () => ({ dir: '/store/shared', manifest: { name: 'shared' } });
    expect(thirdPartyRuntimeClosure(owners, locate).map((entry) => entry.dir)).toEqual([
      '/store/shared',
    ]);
  });

  it('lists the registry dependencies only, leaving out workspace packages and the Electron runtime', () => {
    expect(
      thirdPartyDependencyNames({
        name: '@joy-media/worker',
        dependencies: {
          '@joy-media/export-core': 'workspace:*',
          'playwright-core': '^1.62.1',
          electron: '^44.3.0',
        },
        devDependencies: { vitest: '^3.2.7' },
      }),
    ).toEqual(['playwright-core']);
  });

  it('collects the third-party packages that the owners need, and the ones those pull in', () => {
    const installed = new Map([
      [
        'playwright-core',
        {
          dir: '/store/playwright-core',
          manifest: { name: 'playwright-core', dependencies: { 'some-helper': '^2.0.0' } },
        },
      ],
      ['some-helper', { dir: '/store/some-helper', manifest: { name: 'some-helper' } }],
    ]);
    const owners = [
      workspacePackage({
        name: '@joy-media/worker',
        dependencies: { 'playwright-core': '^1.0.0' },
      }),
    ];
    const closure = thirdPartyRuntimeClosure(owners, (name) => installed.get(name));
    expect(closure.map((entry) => entry.name)).toEqual(['playwright-core', 'some-helper']);
    expect(closure[0]?.dir).toBe('/store/playwright-core');
  });

  it('fails when a third-party dependency has no installed copy, instead of skipping it', () => {
    expect(() =>
      thirdPartyRuntimeClosure(
        [
          workspacePackage({
            name: '@joy-media/worker',
            dependencies: { 'missing-lib': '^1.0.0' },
          }),
        ],
        () => undefined,
      ),
    ).toThrow(/@joy-media\/worker depends on missing-lib, but no installed copy/);
  });

  it('finds an installed package in the nearest node_modules up the tree, and nothing else', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-staging-'));
    try {
      const libDir = join(root, 'node_modules', 'lib-a');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(
        join(libDir, 'package.json'),
        JSON.stringify({ name: 'lib-a', version: '1.0.0' }),
      );
      const nested = join(root, 'apps', 'worker');
      mkdirSync(nested, { recursive: true });

      const found = locateInstalledPackage('lib-a', nested);
      expect(found?.manifest.name).toBe('lib-a');
      expect(found?.dir).toBe(realpathSync(libDir));
      expect(locateInstalledPackage('not-installed', nested)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bare imports', () => {
  it('finds the bare specifiers of static, dynamic and CommonJS imports, and skips relative paths', () => {
    expect(
      bareImportSpecifiers(
        [
          "import { chromium } from 'playwright-core';",
          "import { x } from './local.js';",
          "const fs = require('node:fs');",
          "const lazy = await import('@scope/lib/sub');",
          "export * from '../up.js';",
          "import 'side-effect';",
        ].join('\n'),
      ),
    ).toEqual(['@scope/lib/sub', 'node:fs', 'playwright-core', 'side-effect']);
  });

  it('ignores import-shaped text inside generated renderer string literals', () => {
    const generated = [
      `const a = "from ' and '";`,
      `const b = "import('rest')";`,
      `const c = "from 'srgb-linear'";`,
      `const d = "import('}):d?o.jsx(')";`,
      `const e = /require\\('regex-only'\\)/;`,
      `// import('comment-only')`,
    ].join('\n');

    expect(bareImportSpecifiers(generated)).toEqual([]);
  });

  it('keeps actual import, re-export, dynamic and CommonJS specifiers in minified source', () => {
    const generated = [
      `import{value}from"actual-static";`,
      `export*from"actual-reexport/subpath";`,
      `void import("actual-dynamic");`,
      `const value=require("actual-commonjs");`,
      `import"./relative-side-effect.js";`,
      `export{value}from"../relative-reexport.js";`,
    ].join('\n');

    expect(bareImportSpecifiers(generated)).toEqual([
      'actual-commonjs',
      'actual-dynamic',
      'actual-reexport/subpath',
      'actual-static',
    ]);
  });

  it('reports the packages that are neither built-ins, the runtime, nor staged', () => {
    expect(
      unresolvedThirdPartyImports(
        [
          '@joy-media/export-core',
          'electron',
          'fs/promises',
          'node:sqlite',
          'playwright-core',
          'zod',
        ],
        ['playwright-core'],
      ),
    ).toEqual(['zod']);
  });

  it('names the package of a scoped or a plain specifier', () => {
    expect(packageNameOf('@scope/name/sub/path')).toBe('@scope/name');
    expect(packageNameOf('name/sub')).toBe('name');
  });
});

describe('single-pass and cached import scanning', () => {
  it('extracts both workspace and bare specifiers in one AST pass identically to two-pass helpers', () => {
    const sample = [
      "import { a } from '@joy-media/provider-sdk';",
      "export { b } from '@joy-media/provider-oauth/chatgpt.js';",
      "import { chromium } from 'playwright-core';",
      "import { local } from './relative.js';",
      "const fs = require('node:fs');",
      '// comment import("@joy-media/fake")',
    ].join('\n');

    expect(collectImportSpecifiers(sample)).toEqual({
      workspace: workspaceImportSpecifiers(sample),
      bare: bareImportSpecifiers(sample),
    });
  });

  it('caches unchanged JS AST specifier scans by (size, mtimeMs) and re-parses only mutated files', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-staged-scan-cache-'));
    try {
      const stagedRoot = join(scratch, 'unpacked');
      const distDir = join(stagedRoot, 'dist');
      const workerDir = join(stagedRoot, 'worker');
      const cachePath = join(scratch, 'joy-media-staging-cache.json');
      mkdirSync(distDir, { recursive: true });
      mkdirSync(workerDir, { recursive: true });

      writeFileSync(
        join(distDir, 'entry.js'),
        "import '@joy-media/project-schema';\nimport 'electron';\n",
        'utf8',
      );
      writeFileSync(
        join(workerDir, 'index.js'),
        "import { chromium } from 'playwright-core';\nimport '@joy-media/export-core';\n",
        'utf8',
      );

      const cold = await scanStagedImportsIncremental([distDir, workerDir], {
        rootDir: stagedRoot,
        cachePath,
      });
      expect(cold).toEqual({
        workspaceSpecifiers: ['@joy-media/export-core', '@joy-media/project-schema'],
        bareSpecifiers: [
          '@joy-media/export-core',
          '@joy-media/project-schema',
          'electron',
          'playwright-core',
        ],
        totalFiles: 2,
        cachedFiles: 0,
        parsedFiles: 2,
      });

      const warm = await scanStagedImportsIncremental([distDir, workerDir], {
        rootDir: stagedRoot,
        cachePath,
      });
      expect(warm.parsedFiles).toBe(0);
      expect(warm.cachedFiles).toBe(2);
      expect(warm.workspaceSpecifiers).toEqual(cold.workspaceSpecifiers);
      expect(warm.bareSpecifiers).toEqual(cold.bareSpecifiers);

      // Mutate only worker/index.js
      writeFileSync(
        join(workerDir, 'index.js'),
        "import '@joy-media/audio-core';\nimport 'node:path';\n",
        'utf8',
      );
      const updated = await scanStagedImportsIncremental([distDir, workerDir], {
        rootDir: stagedRoot,
        cachePath,
      });
      expect(updated.parsedFiles).toBe(1);
      expect(updated.cachedFiles).toBe(1);
      expect(updated.workspaceSpecifiers).toEqual([
        '@joy-media/audio-core',
        '@joy-media/project-schema',
      ]);
      expect(updated.bareSpecifiers).toEqual([
        '@joy-media/audio-core',
        '@joy-media/project-schema',
        'electron',
        'node:path',
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('keeps package-release.mjs unsigned-release plan status compliant', () => {
    const releaseSource = readFileSync(
      join(repoRoot, 'apps', 'desktop', 'scripts', 'package-release.mjs'),
      'utf8',
    );
    expect(releaseSource).toMatch(/status: 'unsigned-release'/);
    expect(releaseSource).not.toMatch(/status: 'blocked'/);
  });
});

function createDisposableWindowsPayload(root: string, version: string): string {
  const payloadDir = join(root, `payload-v${version}`);
  const files: Record<string, string> = {
    'joy-media.exe': `MZ-JOY-MEDIA-${version}`,
    'uninstall.cmd': `@echo off\r\nrem uninstall-v${version}\r\n`,
    'icudtl.dat': `ICU-DATA-${version}`,
    'resources.pak': `ELECTRON-RESOURCES-PAK-${version}`,
    'v8_context_snapshot.bin': `V8-SNAPSHOT-${version}`,
    'snapshot_blob.bin': `SNAPSHOT-BLOB-${version}`,
    'chrome_100_percent.pak': `CHROME-100-PAK-${version}`,
    'chrome_200_percent.pak': `CHROME-200-PAK-${version}`,
    'ffmpeg.dll': `MZ-FFMPEG-DLL-${version}`,
    'bin/joy-cli-node.exe': `MZ-NODE-X64-${version}`,
    'bin/joy.cmd': `@echo off\r\nrem joy-v${version}\r\n`,
    'bin/joy-media.cmd': `@echo off\r\nrem joy-media-v${version}\r\n`,
    'bin/NODE-LICENSE.txt': `Node.js license notice (${version})\n`,
    'resources/app/package.json': JSON.stringify(
      { name: '@joy-media/desktop', version, main: 'dist/main/electron-entry.js' },
      null,
      2,
    ),
    'resources/app/dist/main/electron-entry.js': `export const MAIN_ENTRY = ${JSON.stringify(version)};\n`,
    'resources/app/dist/preload/preload.cjs': `'use strict'; module.exports = { version: ${JSON.stringify(version)} };\n`,
    'resources/app/renderer/index.html': `<!doctype html><title>JOY Editor ${version}</title>`,
    'resources/app/renderer/headless-render.html': `<!doctype html><title>JOY ${version}</title>`,
    'resources/app/cli/joy-media-bundle.mjs': `export const CLI_VERSION = ${JSON.stringify(version)};\n`,
    'resources/app/worker/joy-worker.exe': `MZ-WORKER-X64-${version}`,
    'resources/app/worker/index.js': `export const WORKER_VERSION = ${JSON.stringify(version)};\n`,
    'resources/app/node_modules/playwright-core/package.json': JSON.stringify(
      { name: 'playwright-core', version: '1.62.1' },
      null,
      2,
    ),
  };
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(payloadDir, ...rel.split('/'));
    mkdirSync(resolve(dest, '..'), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  }
  writeHostCapabilitiesManifest(payloadDir, version);
  return payloadDir;
}

function writeHostCapabilitiesManifest(payloadDir: string, version = '1.1.4'): string {
  const manifestPath = join(payloadDir, 'host-capabilities.json');
  rmSync(manifestPath, { force: true });
  const excludedRootScripts = new Set([
    'setup-joymedia.ps1',
    'install.cmd',
    'host-capabilities.json',
  ]);
  const snapshot = snapshotDirectoryDigests(payloadDir);
  const manifest = {
    schema: 'joy-media-host-capabilities/v1',
    platform: 'windows-x64',
    productVersion: version,
    files: snapshot.files
      .filter((entry) => !excludedRootScripts.has(entry.path.toLowerCase()))
      .map((entry) => ({
        path: entry.path,
        bytes: entry.bytes,
        sha256: entry.sha256,
        mode: 438,
      })),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifestPath;
}

describe('HOST-02-T1 (OF-001): isolated Windows x64 install, upgrade, rollback, and uninstall', () => {
  it('refuses non-isolated, out-of-root, overlapping, and symlinked targets', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-host02-t1-guard-'));
    try {
      const boundary = join(scratch, 'sandbox');
      mkdirSync(boundary, { recursive: true });
      const outside = join(scratch, 'outside-target');
      mkdirSync(outside, { recursive: true });

      expect(() => assertIsolatedSandboxTarget(outside, boundary)).toThrow(IsolatedInstallError);
      expect(() =>
        assertIsolatedSandboxTarget(join(boundary, '..', 'outside-target'), boundary),
      ).toThrow(/escapes isolation boundary/);
      expect(() => assertIsolatedSandboxTarget('C:\\', boundary)).toThrow(IsolatedInstallError);

      const linkTarget = join(scratch, 'real-linked-dir');
      mkdirSync(linkTarget, { recursive: true });
      const junctionPath = join(boundary, 'linked-install');
      symlinkSync(linkTarget, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => assertIsolatedSandboxTarget(join(junctionPath, 'JOY Media'), boundary)).toThrow(
        /Symlink forbidden/,
      );

      expect(() =>
        assertDisjointSandboxRoots(
          boundary,
          join(boundary, 'install'),
          join(boundary, 'install', 'nested-profile'),
          join(boundary, 'projects'),
        ),
      ).toThrow(/must be disjoint/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('installs v1.1.2, rolls back interrupted update atomically, upgrades to v1.1.4, and uninstalls while preserving user SQLite & .joyproj media SHA-256s', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-host02-t1-lifecycle-'));
    try {
      const boundary = join(scratch, 'isolated-root');
      mkdirSync(boundary, { recursive: true });

      const installRoot = join(boundary, 'programs', 'JOY Media');
      const profileRoot = join(boundary, 'profile');
      const projectsRoot = join(boundary, 'projects');
      mkdirSync(profileRoot, { recursive: true });
      mkdirSync(join(projectsRoot, 'demo.joyproj', 'media', 'originals'), { recursive: true });

      // Disposable user SQLite + .joyproj + original media fixtures
      writeFileSync(
        join(profileRoot, 'joy-media.sqlite3'),
        Buffer.from('SQLite format 3\0user-profile-db'),
      );
      writeFileSync(
        join(projectsRoot, 'demo.joyproj', 'project.joy.sqlite3'),
        Buffer.from('SQLite format 3\0joyproj-v112'),
      );
      writeFileSync(
        join(projectsRoot, 'demo.joyproj', 'media', 'originals', 'clip-01.png'),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]),
      );

      const expectedProfileDigests = snapshotDirectoryDigests(profileRoot);
      const expectedProjectsDigests = snapshotDirectoryDigests(projectsRoot);
      expect(expectedProfileDigests.files).toHaveLength(1);
      expect(expectedProjectsDigests.files).toHaveLength(2);

      const payload112 = createDisposableWindowsPayload(scratch, '1.1.2');
      const payload114 = createDisposableWindowsPayload(scratch, '1.1.4');
      expect(validateWindowsInstallPayload(payload112).version).toBe('1.1.2');
      expect(validateWindowsInstallPayload(payload114).version).toBe('1.1.4');

      // 1. Clean isolated install of v1.1.2
      const installRes = installIsolatedWindowsApp({
        boundaryRoot: boundary,
        installRoot,
        profileRoot,
        projectsRoot,
        payloadRoot: payload112,
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.version).toBe('1.1.2');
      expect(installRes.userDataPreserved).toBe(true);
      expect(existsSync(join(installRoot, 'install-receipt.json'))).toBe(true);

      const v112InstallSnapshot = snapshotDirectoryDigests(installRoot);

      // 2. Interrupted mid-update simulation ('during-stage' and 'after-backup-swap') -> atomic rollback
      for (const fault of ['during-stage', 'after-backup-swap'] as const) {
        let caught: unknown;
        try {
          upgradeIsolatedWindowsApp({
            boundaryRoot: boundary,
            installRoot,
            profileRoot,
            projectsRoot,
            payloadRoot: payload114,
            expectedFromVersion: '1.1.2',
            injectFault: fault,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(IsolatedInstallError);
        expect((caught as IsolatedInstallError).rolledBack).toBe(true);
        expect((caught as IsolatedInstallError).details.restoredVersion).toBe('1.1.2');
        expect(snapshotDirectoryDigests(installRoot)).toEqual(v112InstallSnapshot);
        expect(snapshotDirectoryDigests(profileRoot)).toEqual(expectedProfileDigests);
        expect(snapshotDirectoryDigests(projectsRoot)).toEqual(expectedProjectsDigests);
        expect(
          readdirSync(join(boundary, 'programs')).filter((n) => n.startsWith('.joy-upgrade-')),
        ).toEqual([]);
      }

      // 3. Successful upgrade 1.1.2 -> 1.1.4
      const upgradeRes = upgradeIsolatedWindowsApp({
        boundaryRoot: boundary,
        installRoot,
        profileRoot,
        projectsRoot,
        payloadRoot: payload114,
        expectedFromVersion: '1.1.2',
      });
      expect(upgradeRes).toMatchObject({
        ok: true,
        previousVersion: '1.1.2',
        currentVersion: '1.1.4',
        rolledBack: false,
        userDataPreserved: true,
      });
      expect(
        JSON.parse(readFileSync(join(installRoot, 'resources', 'app', 'package.json'), 'utf8'))
          .version,
      ).toBe('1.1.4');
      expect(snapshotDirectoryDigests(profileRoot)).toEqual(expectedProfileDigests);
      expect(snapshotDirectoryDigests(projectsRoot)).toEqual(expectedProjectsDigests);

      // 4. Uninstall leaves user SQLite + .joyproj + original media SHA-256s 100% untouched
      const uninstallRes = uninstallIsolatedWindowsApp({
        boundaryRoot: boundary,
        installRoot,
        profileRoot,
        projectsRoot,
      });
      expect(uninstallRes).toMatchObject({
        ok: true,
        installRootExists: false,
        userDataPreserved: true,
      });
      expect(existsSync(installRoot)).toBe(false);
      expect(snapshotDirectoryDigests(profileRoot)).toEqual(expectedProfileDigests);
      expect(snapshotDirectoryDigests(projectsRoot)).toEqual(expectedProjectsDigests);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'Setup-JoyMedia.ps1 purges stale bundles on upgrade, rejects Set-Location self/unrelated paths fail-closed, and rolls back real locked-file swaps',
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'joy-setup-ps1-upgrade-'));
      try {
        const sourceDir = join(scratch, 'source');
        const installDir = join(scratch, 'install');
        mkdirSync(sourceDir, { recursive: true });
        mkdirSync(installDir, { recursive: true });

        // Pre-populate existing installation with stale hashed renderer bundles and old bin/locales files
        const staleFiles = [
          'resources/app/renderer/assets/editor-OLDHASH.js',
          'resources/app/renderer/assets/joy-panels-agent-OLDHASH.js',
          'resources/app/renderer/assets/joy-panels-agent-OLDHASH.css',
          'bin/stale-helper.cmd',
          'locales/stale.pak',
        ];
        for (const rel of staleFiles) {
          const full = join(installDir, ...rel.split('/'));
          mkdirSync(resolve(full, '..'), { recursive: true });
          writeFileSync(full, `stale-v1.1.3:${rel}`, 'utf8');
        }
        writeFileSync(join(installDir, 'joy-media.exe'), 'old-exe-v1.1.3', 'utf8');
        mkdirSync(join(installDir, 'resources', 'app', 'cli'), { recursive: true });
        mkdirSync(join(installDir, 'resources', 'app', 'dist', 'main'), { recursive: true });
        writeFileSync(
          join(installDir, 'resources', 'app', 'package.json'),
          JSON.stringify({
            name: '@joy-media/desktop',
            version: '1.1.3',
            main: 'dist/main/electron-entry.js',
          }),
          'utf8',
        );
        writeFileSync(
          join(installDir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
          'export const MAIN_ENTRY = "1.1.3";\n',
          'utf8',
        );
        writeFileSync(
          join(installDir, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
          'export const CLI_VERSION = "1.1.3";\n',
          'utf8',
        );
        writeHostCapabilitiesManifest(installDir, '1.1.3');

        // Populate new source payload (all 21 runtime files + host-capabilities.json + locales/hashed renderer bundles)
        const newFiles = [
          ...WINDOWS_INSTALL_REQUIRED_FILES.filter((rel) => rel !== 'host-capabilities.json'),
          'locales/en-US.pak',
          'resources/app/renderer/assets/editor-NEWHASH.js',
          'resources/app/renderer/assets/joy-panels-agent-NEWHASH.js',
          'resources/app/renderer/assets/joy-panels-agent-NEWHASH.css',
        ];
        for (const rel of newFiles) {
          const full = join(sourceDir, ...rel.split('/'));
          mkdirSync(resolve(full, '..'), { recursive: true });
          const body =
            rel === 'resources/app/package.json'
              ? JSON.stringify({
                  name: '@joy-media/desktop',
                  version: '1.1.4',
                  main: 'dist/main/electron-entry.js',
                })
              : `fresh-v1.1.4:${rel}`;
          writeFileSync(full, body, 'utf8');
        }
        writeHostCapabilitiesManifest(sourceDir, '1.1.4');

        const setupSource = buildSetupJoyMediaPs1('1.1.4');
        const integrationStart = setupSource.indexOf('# Create Shortcuts');
        const integrationEnd = setupSource.indexOf(
          'Write-Host "JOY Media successfully installed!"',
          integrationStart,
        );
        expect(integrationStart).toBeGreaterThan(0);
        expect(integrationEnd).toBeGreaterThan(integrationStart);

        const isolatedSetup =
          setupSource.slice(0, integrationStart) +
          '# Host integration excluded in isolated test.\r\n' +
          setupSource.slice(integrationEnd);
        expect(isolatedSetup).not.toMatch(
          /WScript\.Shell|SetEnvironmentVariable|GetEnvironmentVariable\("Path"|Set-ItemProperty/i,
        );

        const setupScriptPath = join(sourceDir, 'Setup-JoyMedia.ps1');
        writeFileSync(setupScriptPath, isolatedSetup, 'utf8');
        writeFileSync(join(sourceDir, 'install.cmd'), '@echo off\r\n', 'utf8');

        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        // (b) Relative `-InstallPath .` after `Set-Location` into `$sourceDir` (while OS process cwd is `scratch`)
        // must be rejected fail-closed without deleting `$sourceDir\resources`!
        const preSourceSnapshot = snapshotDirectoryDigests(sourceDir);
        const selfCopyRes = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-NonInteractive',
            '-Command',
            `Set-Location -LiteralPath '${sourceDir.replace(/'/g, "''")}'; & './Setup-JoyMedia.ps1' -InstallPath '.' -Silent`,
          ],
          {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: baseEnv,
          },
        );
        expect(selfCopyRes.status).not.toBe(0);
        expect(`${selfCopyRes.stderr}\n${selfCopyRes.stdout}`).toMatch(
          /Refusing to install JOY Media into or overlapping the installer source directory/i,
        );
        expect(snapshotDirectoryDigests(sourceDir)).toEqual(preSourceSnapshot);

        // (c) Non-empty unrelated directory `-InstallPath` must be rejected fail-closed without deleting anything!
        const unrelatedDir = join(scratch, 'unrelated-user-files');
        mkdirSync(join(unrelatedDir, 'resources'), { recursive: true });
        mkdirSync(join(unrelatedDir, 'important-user-folder'), { recursive: true });
        writeFileSync(join(unrelatedDir, 'resources', 'my-doc.txt'), 'keep-me', 'utf8');
        writeFileSync(
          join(unrelatedDir, 'important-user-folder', 'notes.txt'),
          'precious-notes',
          'utf8',
        );
        const preUnrelatedSnapshot = snapshotDirectoryDigests(unrelatedDir);

        const unrelatedRes = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-NonInteractive',
            '-File',
            setupScriptPath,
            '-InstallPath',
            unrelatedDir,
            '-Silent',
          ],
          {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: baseEnv,
          },
        );
        expect(unrelatedRes.status).not.toBe(0);
        expect(`${unrelatedRes.stderr}\n${unrelatedRes.stdout}`).toMatch(
          /not an existing JOY Media installation/i,
        );
        expect(snapshotDirectoryDigests(unrelatedDir)).toEqual(preUnrelatedSnapshot);

        // (d) Real Windows exclusive FileShare.None lock on `locales\stale.pak` causes swap failure AFTER
        // `resources` and `bin` have already moved to backup, rolling back all directories intact!
        const preUpgradeInstallSnapshot = snapshotDirectoryDigests(installDir);
        const lockedLocalePath = join(installDir, 'locales', 'stale.pak');
        const releaseLock = await acquireExclusiveWindowsFileLock(lockedLocalePath, baseEnv);
        try {
          const failSwapRes = spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              setupScriptPath,
              '-InstallPath',
              installDir,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );
          expect(failSwapRes.status).not.toBe(0);
        } finally {
          await releaseLock();
        }
        expect(snapshotDirectoryDigests(installDir)).toEqual(preUpgradeInstallSnapshot);
        expect(readdirSync(installDir).filter((n) => n.startsWith('.joy-upgrade-'))).toEqual([]);

        // (e) Preserves a non-empty prior `.joy-upgrade-backup-*` across BOTH a failed retry AND a committed upgrade!
        const preservedBackup = join(installDir, '.joy-upgrade-backup-prior');
        mkdirSync(preservedBackup, { recursive: true });
        writeFileSync(join(preservedBackup, 'rescued.txt'), 'keep-across-commit', 'utf8');
        const retryLock = await acquireExclusiveWindowsFileLock(lockedLocalePath, baseEnv);
        try {
          const failedRetry = spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              setupScriptPath,
              '-InstallPath',
              installDir,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );
          expect(failedRetry.status).not.toBe(0);
        } finally {
          await retryLock();
        }
        expect(readFileSync(join(preservedBackup, 'rescued.txt'), 'utf8')).toBe(
          'keep-across-commit',
        );

        // (a) Valid upgrade under `-ExecutionPolicy Bypass` purges stale `resources`, `bin`, `locales`,
        // installs exact new files, retires its own `.joy-upgrade-*` artifacts, and keeps `.joy-upgrade-backup-prior`!
        const res = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-NonInteractive',
            '-File',
            setupScriptPath,
            '-InstallPath',
            installDir,
            '-Silent',
          ],
          {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: baseEnv,
          },
        );
        expect(res.status, res.stderr || res.stdout).toBe(0);

        for (const stale of staleFiles) {
          expect(existsSync(join(installDir, ...stale.split('/')))).toBe(false);
        }
        for (const fresh of newFiles) {
          const installedPath = join(installDir, ...fresh.split('/'));
          expect(existsSync(installedPath)).toBe(true);
          const expectedBody =
            fresh === 'resources/app/package.json'
              ? JSON.stringify({
                  name: '@joy-media/desktop',
                  version: '1.1.4',
                  main: 'dist/main/electron-entry.js',
                })
              : `fresh-v1.1.4:${fresh}`;
          expect(readFileSync(installedPath, 'utf8')).toBe(expectedBody);
        }
        expect(existsSync(join(installDir, 'host-capabilities.json'))).toBe(true);
        expect(readFileSync(join(preservedBackup, 'rescued.txt'), 'utf8')).toBe(
          'keep-across-commit',
        );
        expect(readdirSync(installDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([
          '.joy-upgrade-backup-prior',
        ]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'Setup-JoyMedia.ps1 enforces ancestor junction, SystemRoot descendant, strong markers, payload completeness, journal recovery, and concurrent locks',
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'joy-setup-ps1-round2-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const validSourceDir = createDisposableWindowsPayload(scratch, '1.1.4');
        const validSetupPs1 = join(validSourceDir, 'Setup-JoyMedia.ps1');
        writeFileSync(validSetupPs1, isolatedSetup, 'utf8');
        writeFileSync(join(validSourceDir, 'install.cmd'), '@echo off\r\n', 'utf8');

        const runPs1 = (scriptPath: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              scriptPath,
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        // 1. Ancestor junction rejection (both destination beneath a junction AND source accessed via a junction overlapping physical destination)
        const preValidSourceSnapshot = snapshotDirectoryDigests(validSourceDir);
        const junctionNearSource = join(scratch, 'junc-to-source');
        symlinkSync(validSourceDir, junctionNearSource, 'junction');
        const ancestorJunctionTarget = join(junctionNearSource, 'nested-install');
        const juncRes = runPs1(validSetupPs1, ancestorJunctionTarget);
        expect(juncRes.status).not.toBe(0);
        expect(`${juncRes.stderr}\n${juncRes.stdout}`).toMatch(/symlink or junction/i);
        expect(snapshotDirectoryDigests(validSourceDir)).toEqual(preValidSourceSnapshot);

        const realContainer = join(scratch, 'real-container');
        mkdirSync(realContainer, { recursive: true });
        const physicalSource = join(realContainer, 'src-payload');
        cpSync(validSourceDir, physicalSource, { recursive: true });
        const sourceParentJunction = join(scratch, 'junc-source-parent');
        symlinkSync(realContainer, sourceParentJunction, 'junction');
        const prePhysicalSource = snapshotDirectoryDigests(physicalSource);
        const overlapViaSourceJunc = runPs1(
          join(sourceParentJunction, 'src-payload', 'Setup-JoyMedia.ps1'),
          join(physicalSource, 'sub-target'),
        );
        expect(overlapViaSourceJunc.status).not.toBe(0);
        expect(`${overlapViaSourceJunc.stderr}\n${overlapViaSourceJunc.stdout}`).toMatch(
          /overlapping the installer source directory/i,
        );
        expect(snapshotDirectoryDigests(physicalSource)).toEqual(prePhysicalSource);

        // 2. SystemRoot descendant rejection
        const sysDescendant = join(systemRoot, 'Temp', 'joy-should-refuse');
        const sysRes = runPs1(validSetupPs1, sysDescendant);
        expect(sysRes.status).not.toBe(0);
        expect(`${sysRes.stderr}\n${sysRes.stdout}`).toMatch(/system directory/i);
        expect(existsSync(sysDescendant)).toBe(false);

        // 3. Non-empty directory with ONLY uninstall.cmd (+ Setup-JoyMedia.ps1) and resources/important.txt rejected fail-closed
        const fakeAppDir = join(scratch, 'unrelated-with-uninstall');
        mkdirSync(join(fakeAppDir, 'resources'), { recursive: true });
        writeFileSync(
          join(fakeAppDir, 'uninstall.cmd'),
          '@echo off\r\nrem third-party\r\n',
          'utf8',
        );
        writeFileSync(join(fakeAppDir, 'Setup-JoyMedia.ps1'), '# unrelated script', 'utf8');
        writeFileSync(join(fakeAppDir, 'resources', 'important.txt'), 'must-survive', 'utf8');
        const preFakeApp = snapshotDirectoryDigests(fakeAppDir);
        const fakeAppRes = runPs1(validSetupPs1, fakeAppDir);
        expect(fakeAppRes.status).not.toBe(0);
        expect(`${fakeAppRes.stderr}\n${fakeAppRes.stdout}`).toMatch(
          /not an existing JOY Media installation/i,
        );
        expect(snapshotDirectoryDigests(fakeAppDir)).toEqual(preFakeApp);

        // 4. Incomplete payload (missing resources/app/renderer/index.html or resources/app/worker/joy-worker.exe) rejected before swap
        const liveInstallDir = join(scratch, 'live-v112');
        cpSync(createDisposableWindowsPayload(scratch, '1.1.2'), liveInstallDir, {
          recursive: true,
        });
        const preLiveV112 = snapshotDirectoryDigests(liveInstallDir);

        for (const omitted of [
          'resources/app/renderer/index.html',
          'resources/app/worker/joy-worker.exe',
        ]) {
          const incompleteSource = join(scratch, `incomplete-${omitted.replace(/[\\/]/g, '_')}`);
          cpSync(validSourceDir, incompleteSource, { recursive: true });
          rmSync(join(incompleteSource, ...omitted.split('/')), { force: true });

          const incRes = runPs1(join(incompleteSource, 'Setup-JoyMedia.ps1'), liveInstallDir);
          expect(incRes.status).not.toBe(0);
          expect(`${incRes.stderr}\n${incRes.stdout}`).toMatch(/incomplete/i);
          expect(snapshotDirectoryDigests(liveInstallDir)).toEqual(preLiveV112);
          expect(readdirSync(liveInstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );
        }
        const zeroByteSource = join(scratch, 'incomplete-zero-byte-entry');
        cpSync(validSourceDir, zeroByteSource, { recursive: true });
        writeFileSync(
          join(zeroByteSource, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
          '',
          'utf8',
        );
        const zeroPsRes = runPs1(join(zeroByteSource, 'Setup-JoyMedia.ps1'), liveInstallDir);
        expect(zeroPsRes.status).not.toBe(0);
        expect(`${zeroPsRes.stderr}\n${zeroPsRes.stdout}`).toMatch(/incomplete/i);
        expect(snapshotDirectoryDigests(liveInstallDir)).toEqual(preLiveV112);

        // 5. Concurrent installer lock: holding named Mutex OR .joy-upgrade.lock fails closed without deleting active stage/backup
        const activeStage = join(liveInstallDir, '.joy-upgrade-stage-active1');
        const activeBackup = join(liveInstallDir, '.joy-upgrade-backup-active1');
        mkdirSync(activeStage, { recursive: true });
        mkdirSync(activeBackup, { recursive: true });
        writeFileSync(join(activeStage, 'in-flight.txt'), 'stage-owned-by-first', 'utf8');
        writeFileSync(join(activeBackup, 'in-flight-bak.txt'), 'backup-owned-by-first', 'utf8');

        const mutexName = computeExpectedInstallerMutexName(liveInstallDir);
        const releaseMutex = await acquireWindowsNamedMutex(mutexName, baseEnv);
        try {
          const concurrentMutexRes = runPs1(validSetupPs1, liveInstallDir);
          expect(concurrentMutexRes.status).not.toBe(0);
          expect(`${concurrentMutexRes.stderr}\n${concurrentMutexRes.stdout}`).toMatch(
            /Another JOY Media installer is already modifying/i,
          );
          expect(readFileSync(join(activeStage, 'in-flight.txt'), 'utf8')).toBe(
            'stage-owned-by-first',
          );
          expect(readFileSync(join(activeBackup, 'in-flight-bak.txt'), 'utf8')).toBe(
            'backup-owned-by-first',
          );
        } finally {
          await releaseMutex();
        }

        const lockFile = join(liveInstallDir, '.joy-upgrade.lock');
        writeFileSync(lockFile, 'active-lock', 'utf8');
        const releaseFileLock = await acquireExclusiveWindowsFileLock(lockFile, baseEnv);
        try {
          const concurrentLockRes = runPs1(validSetupPs1, liveInstallDir);
          expect(concurrentLockRes.status).not.toBe(0);
          expect(`${concurrentLockRes.stderr}\n${concurrentLockRes.stdout}`).toMatch(
            /Another JOY Media installer is already modifying/i,
          );
          expect(readFileSync(join(activeStage, 'in-flight.txt'), 'utf8')).toBe(
            'stage-owned-by-first',
          );
          expect(readFileSync(join(activeBackup, 'in-flight-bak.txt'), 'utf8')).toBe(
            'backup-owned-by-first',
          );
        } finally {
          await releaseFileLock();
          rmSync(lockFile, { force: true });
        }
        rmSync(activeStage, { recursive: true, force: true });
        rmSync(activeBackup, { recursive: true, force: true });
        expect(snapshotDirectoryDigests(liveInstallDir)).toEqual(preLiveV112);

        // 6. Simulated mid-swap hard kill: joy-media.exe + resources moved to .joy-upgrade-backup-<token> with journal & no live joy-media.exe
        simulateMidSwapHardKill(liveInstallDir, 'crashps1');
        expect(existsSync(join(liveInstallDir, 'joy-media.exe'))).toBe(false);

        // 6a. Even when the next run has an INVALID payload, it recovers the prior v1.1.2 install cleanly before failing!
        const brokenSource = join(scratch, 'broken-after-crash');
        cpSync(validSourceDir, brokenSource, { recursive: true });
        rmSync(join(brokenSource, 'resources', 'app', 'worker', 'joy-worker.exe'), { force: true });
        const recoverOnInvalidRes = runPs1(
          join(brokenSource, 'Setup-JoyMedia.ps1'),
          liveInstallDir,
        );
        expect(recoverOnInvalidRes.status).not.toBe(0);
        expect(snapshotDirectoryDigests(liveInstallDir)).toEqual(preLiveV112);
        expect(readdirSync(liveInstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

        // 6b. Re-simulate mid-swap hard kill and run valid v1.1.4 installer -> recovers and completes upgrade cleanly!
        simulateMidSwapHardKill(liveInstallDir, 'crashps2');
        expect(existsSync(join(liveInstallDir, 'joy-media.exe'))).toBe(false);
        const recoverAndUpgradeRes = runPs1(validSetupPs1, liveInstallDir);
        expect(recoverAndUpgradeRes.status, recoverAndUpgradeRes.stderr).toBe(0);
        expect(
          JSON.parse(readFileSync(join(liveInstallDir, 'resources', 'app', 'package.json'), 'utf8'))
            .version,
        ).toBe('1.1.4');
        expect(readdirSync(liveInstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'Setup.cs InstallerEngine rejects unrelated non-empty dirs, rolls back real locked-file swaps, and purges stale bundles on upgrade',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      if (!existsSync(csc)) return;

      const scratch = mkdtempSync(join(tmpdir(), 'joy-setup-cs-upgrade-'));
      try {
        const harnessCs = join(scratch, 'Harness.cs');
        const harnessExe = join(scratch, 'Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using JoyMedia.Setup;

static class Harness {
  static string Sha256Utf8(string body) {
    byte[] raw = new UTF8Encoding(false).GetBytes(body);
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(raw);
      var sb = new StringBuilder(64);
      for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
      return sb.ToString();
    }
  }

  static MemoryStream BuildPayloadZip(string mode, string omitEntry) {
    var ms = new MemoryStream();
    if (mode == "corrupt") {
      byte[] garbage = new byte[] { 1, 2, 3, 4, 5 };
      ms.Write(garbage, 0, garbage.Length);
      ms.Position = 0;
      return ms;
    }
    if (mode == "from-dir") {
      string srcRoot = Path.GetFullPath(omitEntry).TrimEnd('\\\\', '/') + "\\\\";
      using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
        foreach (string fullFile in Directory.GetFiles(srcRoot, "*", SearchOption.AllDirectories)) {
          string relPath = fullFile.Substring(srcRoot.Length).Replace('\\\\', '/');
          var entry = zip.CreateEntry("joy-media-win32-x64/" + relPath);
          using (var srcStream = File.OpenRead(fullFile))
          using (var dstStream = entry.Open()) {
            srcStream.CopyTo(dstStream);
          }
        }
      }
      ms.Position = 0;
      return ms;
    }
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      string[,] files = new string[,] {
        { "joy-media.exe", "new-exe-1.1.4" },
        { "uninstall.cmd", "@echo off\\r\\nrem uninstall-1.1.4\\r\\n" },
        { "icudtl.dat", "icu-1.1.4" },
        { "resources.pak", "resources-pak-1.1.4" },
        { "v8_context_snapshot.bin", "v8-snapshot-1.1.4" },
        { "snapshot_blob.bin", "snapshot-blob-1.1.4" },
        { "chrome_100_percent.pak", "chrome-100-1.1.4" },
        { "chrome_200_percent.pak", "chrome-200-1.1.4" },
        { "ffmpeg.dll", "ffmpeg-dll-1.1.4" },
        { "bin/joy-cli-node.exe", "new-cli-node-1.1.4" },
        { "bin/joy.cmd", "@echo off\\r\\n" },
        { "bin/joy-media.cmd", "@echo off\\r\\n" },
        { "bin/NODE-LICENSE.txt", "Node.js license 1.1.4\\n" },
        { "resources/app/package.json", "{\\"name\\":\\"@joy-media/desktop\\",\\"version\\":\\"1.1.4\\",\\"main\\":\\"dist/main/electron-entry.js\\"}" },
        { "resources/app/dist/main/electron-entry.js", "export const ENTRY = '1.1.4';" },
        { "resources/app/dist/preload/preload.cjs", "'use strict'; module.exports = {};" },
        { "resources/app/renderer/index.html", "<!doctype html><title>1.1.4</title>" },
        { "resources/app/renderer/headless-render.html", "<!doctype html><title>headless 1.1.4</title>" },
        { "resources/app/cli/joy-media-bundle.mjs", "export const CLI = '1.1.4';" },
        { "resources/app/worker/joy-worker.exe", "new-worker-1.1.4" },
        { "resources/app/worker/index.js", "export const WORKER = '1.1.4';" },
        { "resources/app/node_modules/playwright-core/package.json", "{\\"name\\":\\"playwright-core\\",\\"version\\":\\"1.62.1\\"}" },
        { "locales/en-US.pak", "new-locale" },
        { "resources/app/renderer/assets/editor-NEWHASH.js", "new-editor-bundle" }
      };
      var manifestSb = new StringBuilder();
      manifestSb.Append("{\\"schema\\":\\"joy-media-host-capabilities/v1\\",\\"files\\":[");
      bool firstManifestEntry = true;
      for (int i = 0; i < files.GetLength(0); i++) {
        string rel = files[i, 0];
        if (mode == "omit" && !string.IsNullOrEmpty(omitEntry) && string.Equals(rel, omitEntry, StringComparison.OrdinalIgnoreCase)) {
          continue;
        }
        string body = (mode == "zero-byte" && string.Equals(rel, omitEntry, StringComparison.OrdinalIgnoreCase))
          ? ""
          : files[i, 1];
        WriteEntry(zip, "joy-media-win32-x64/" + rel, body);
        int byteLen = new UTF8Encoding(false).GetByteCount(body);
        if (!firstManifestEntry) manifestSb.Append(",");
        firstManifestEntry = false;
        manifestSb.Append("{\\"path\\":\\"").Append(rel).Append("\\",\\"bytes\\":").Append(byteLen.ToString(CultureInfo.InvariantCulture))
          .Append(",\\"sha256\\":\\"").Append(Sha256Utf8(body)).Append("\\"}");
      }
      manifestSb.Append("]}\\n");
      if (!(mode == "omit" && string.Equals(omitEntry, "host-capabilities.json", StringComparison.OrdinalIgnoreCase))) {
        string manifestBody = (mode == "zero-byte" && string.Equals(omitEntry, "host-capabilities.json", StringComparison.OrdinalIgnoreCase))
          ? ""
          : manifestSb.ToString();
        WriteEntry(zip, "joy-media-win32-x64/host-capabilities.json", manifestBody);
      }
    }
    ms.Position = 0;
    return ms;
  }

  static void WriteEntry(ZipArchive zip, string name, string body) {
    var entry = zip.CreateEntry(name);
    byte[] raw = new UTF8Encoding(false).GetBytes(body);
    using (var dst = entry.Open()) {
      dst.Write(raw, 0, raw.Length);
    }
  }

  static int Main(string[] args) {
    if (args[0] == "list-required") {
      foreach (string req in InstallerEngine.RequiredPayloadFiles) {
        Console.Out.WriteLine(req);
      }
      return 0;
    }
    string mode = args[0];
    string target = args[1];
    string omitEntry = args.Length > 2 ? args[2] : null;
    try {
      using (var s = BuildPayloadZip(mode, omitEntry)) {
        InstallerEngine.InstallPayloadStream(s, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/main:Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        // 1. Rejects non-empty unrelated directory without deleting anything
        const unrelatedDir = join(scratch, 'unrelated');
        mkdirSync(join(unrelatedDir, 'resources'), { recursive: true });
        writeFileSync(join(unrelatedDir, 'resources', 'user.txt'), 'do-not-delete', 'utf8');
        const preUnrelated = snapshotDirectoryDigests(unrelatedDir);
        const unrelatedRun = spawnSync(harnessExe, ['install', unrelatedDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(unrelatedRun.status).not.toBe(0);
        expect(unrelatedRun.stderr).toMatch(/not an existing JOY Media installation/i);
        expect(snapshotDirectoryDigests(unrelatedDir)).toEqual(preUnrelated);

        // 2. Existing JOY install survives corrupt payload AND real Windows FileShare.None lock via transactional rollback
        const installDir = join(scratch, 'install');
        mkdirSync(join(installDir, 'resources', 'app', 'renderer', 'assets'), { recursive: true });
        mkdirSync(join(installDir, 'resources', 'app', 'dist', 'main'), { recursive: true });
        mkdirSync(join(installDir, 'resources', 'app', 'cli'), { recursive: true });
        mkdirSync(join(installDir, 'bin'), { recursive: true });
        mkdirSync(join(installDir, 'locales'), { recursive: true });
        writeFileSync(join(installDir, 'joy-media.exe'), 'old-exe-1.1.3', 'utf8');
        writeFileSync(
          join(installDir, 'resources', 'app', 'package.json'),
          JSON.stringify({
            name: '@joy-media/desktop',
            version: '1.1.3',
            main: 'dist/main/electron-entry.js',
          }),
          'utf8',
        );
        writeFileSync(
          join(installDir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
          'export const MAIN_ENTRY = "1.1.3";\n',
          'utf8',
        );
        writeFileSync(
          join(installDir, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
          'export const CLI = "1.1.3";\n',
          'utf8',
        );
        writeFileSync(
          join(installDir, 'resources', 'app', 'renderer', 'assets', 'editor-OLDHASH.js'),
          'stale-editor',
          'utf8',
        );
        writeFileSync(join(installDir, 'bin', 'old.cmd'), 'stale-bin', 'utf8');
        const lockedPakPath = join(installDir, 'locales', 'old.pak');
        writeFileSync(lockedPakPath, 'stale-locale', 'utf8');
        writeHostCapabilitiesManifest(installDir, '1.1.3');
        const preInstall = snapshotDirectoryDigests(installDir);

        const corruptRun = spawnSync(harnessExe, ['corrupt', installDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(corruptRun.status).not.toBe(0);
        expect(snapshotDirectoryDigests(installDir)).toEqual(preInstall);

        const releaseLock = await acquireExclusiveWindowsFileLock(lockedPakPath, process.env);
        try {
          const failSwapRun = spawnSync(harnessExe, ['install', installDir], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });
          expect(failSwapRun.status).not.toBe(0);
        } finally {
          await releaseLock();
        }
        expect(snapshotDirectoryDigests(installDir)).toEqual(preInstall);
        expect(readdirSync(installDir).filter((n) => n.startsWith('.joy-upgrade-'))).toEqual([]);

        // 3. Preserves a non-empty prior `.joy-upgrade-backup-*` across BOTH a failed retry AND a committed upgrade!
        const preservedBackup = join(installDir, '.joy-upgrade-backup-prior');
        mkdirSync(preservedBackup, { recursive: true });
        writeFileSync(join(preservedBackup, 'rescued.txt'), 'keep-across-commit', 'utf8');
        const failedRetry = spawnSync(harnessExe, ['corrupt', installDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(failedRetry.status).not.toBe(0);
        expect(readFileSync(join(preservedBackup, 'rescued.txt'), 'utf8')).toBe(
          'keep-across-commit',
        );

        // 4. Clean upgrade succeeds, removes stale hashed bundles, retires its own `.joy-upgrade-*`, and preserves `.joy-upgrade-backup-prior`
        const okRun = spawnSync(harnessExe, ['install', installDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(okRun.status, okRun.stderr).toBe(0);
        expect(
          existsSync(
            join(installDir, 'resources', 'app', 'renderer', 'assets', 'editor-OLDHASH.js'),
          ),
        ).toBe(false);
        expect(existsSync(join(installDir, 'bin', 'old.cmd'))).toBe(false);
        expect(existsSync(join(installDir, 'locales', 'old.pak'))).toBe(false);
        expect(
          readFileSync(
            join(installDir, 'resources', 'app', 'renderer', 'assets', 'editor-NEWHASH.js'),
            'utf8',
          ),
        ).toBe('new-editor-bundle');
        expect(readFileSync(join(installDir, 'joy-media.exe'), 'utf8')).toBe('new-exe-1.1.4');
        expect(readFileSync(join(preservedBackup, 'rescued.txt'), 'utf8')).toBe(
          'keep-across-commit',
        );
        expect(readdirSync(installDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([
          '.joy-upgrade-backup-prior',
        ]);

        // 5. RequiredPayloadFiles parity with WINDOWS_INSTALL_REQUIRED_FILES
        const listReqRun = spawnSync(harnessExe, ['list-required'], {
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        });
        expect(listReqRun.status).toBe(0);
        expect(listReqRun.stdout.trim().split(/\r?\n/)).toEqual([
          ...WINDOWS_INSTALL_REQUIRED_FILES,
        ]);

        // 6. Ancestor junction rejection & SystemRoot descendant rejection
        const realTargetBase = join(scratch, 'real-cs-target');
        mkdirSync(realTargetBase, { recursive: true });
        const csAncestorJunction = join(scratch, 'cs-junc-parent');
        symlinkSync(realTargetBase, csAncestorJunction, 'junction');
        const juncCsRun = spawnSync(
          harnessExe,
          ['install', join(csAncestorJunction, 'JOY Media')],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true },
        );
        expect(juncCsRun.status).not.toBe(0);
        expect(juncCsRun.stderr).toMatch(/symlink or junction/i);

        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const sysDescendantCs = join(systemRoot, 'Temp', 'joy-should-refuse');
        const sysCsRun = spawnSync(harnessExe, ['install', sysDescendantCs], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(sysCsRun.status).not.toBe(0);
        expect(sysCsRun.stderr).toMatch(/system directory/i);
        expect(existsSync(sysDescendantCs)).toBe(false);

        // 7. Non-empty directory containing ONLY uninstall.cmd + resources/important.txt rejected fail-closed
        const fakeUninstallDir = join(scratch, 'cs-fake-uninstall');
        mkdirSync(join(fakeUninstallDir, 'resources'), { recursive: true });
        writeFileSync(join(fakeUninstallDir, 'uninstall.cmd'), '@echo off\r\n', 'utf8');
        writeFileSync(join(fakeUninstallDir, 'Setup-JoyMedia.ps1'), '# fake\r\n', 'utf8');
        writeFileSync(join(fakeUninstallDir, 'resources', 'important.txt'), 'keep-safe', 'utf8');
        const preFakeUninstall = snapshotDirectoryDigests(fakeUninstallDir);
        const fakeUninstallRun = spawnSync(harnessExe, ['install', fakeUninstallDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(fakeUninstallRun.status).not.toBe(0);
        expect(fakeUninstallRun.stderr).toMatch(/not an existing JOY Media installation/i);
        expect(snapshotDirectoryDigests(fakeUninstallDir)).toEqual(preFakeUninstall);

        // 8. Incomplete / 0-byte payload rejected fail-closed before swap, leaving v1.1.2 live install untouched
        const liveCsDir = join(scratch, 'cs-live-v112');
        cpSync(createDisposableWindowsPayload(scratch, '1.1.2'), liveCsDir, { recursive: true });
        const preLiveCsV112 = snapshotDirectoryDigests(liveCsDir);

        for (const omitted of [
          'resources/app/renderer/index.html',
          'resources/app/worker/joy-worker.exe',
        ]) {
          const incompleteRun = spawnSync(harnessExe, ['omit', liveCsDir, omitted], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });
          expect(incompleteRun.status).not.toBe(0);
          expect(incompleteRun.stderr).toMatch(/incomplete/i);
          expect(snapshotDirectoryDigests(liveCsDir)).toEqual(preLiveCsV112);
          expect(readdirSync(liveCsDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
        }
        const zeroByteRun = spawnSync(
          harnessExe,
          ['zero-byte', liveCsDir, 'resources/app/dist/main/electron-entry.js'],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true },
        );
        expect(zeroByteRun.status).not.toBe(0);
        expect(zeroByteRun.stderr).toMatch(/incomplete/i);
        expect(snapshotDirectoryDigests(liveCsDir)).toEqual(preLiveCsV112);

        // 9. Concurrent installer lock (named Mutex AND .joy-upgrade.lock) fails closed without deleting active stage/backup
        const csActiveStage = join(liveCsDir, '.joy-upgrade-stage-csactive');
        const csActiveBackup = join(liveCsDir, '.joy-upgrade-backup-csactive');
        mkdirSync(csActiveStage, { recursive: true });
        mkdirSync(csActiveBackup, { recursive: true });
        writeFileSync(join(csActiveStage, 'stage.txt'), 'first-installer-stage', 'utf8');
        writeFileSync(join(csActiveBackup, 'backup.txt'), 'first-installer-backup', 'utf8');

        const csMutexName = computeExpectedInstallerMutexName(liveCsDir);
        const releaseCsMutex = await acquireWindowsNamedMutex(csMutexName, process.env);
        try {
          const mutexContendRun = spawnSync(harnessExe, ['install', liveCsDir], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });
          expect(mutexContendRun.status).not.toBe(0);
          expect(mutexContendRun.stderr).toMatch(
            /Another JOY Media installer is already modifying/i,
          );
          expect(readFileSync(join(csActiveStage, 'stage.txt'), 'utf8')).toBe(
            'first-installer-stage',
          );
          expect(readFileSync(join(csActiveBackup, 'backup.txt'), 'utf8')).toBe(
            'first-installer-backup',
          );
        } finally {
          await releaseCsMutex();
        }

        const csLockPath = join(liveCsDir, '.joy-upgrade.lock');
        writeFileSync(csLockPath, 'held', 'utf8');
        const releaseCsLock = await acquireExclusiveWindowsFileLock(csLockPath, process.env);
        try {
          const fileLockContendRun = spawnSync(harnessExe, ['install', liveCsDir], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });
          expect(fileLockContendRun.status).not.toBe(0);
          expect(fileLockContendRun.stderr).toMatch(
            /Another JOY Media installer is already modifying/i,
          );
          expect(readFileSync(join(csActiveStage, 'stage.txt'), 'utf8')).toBe(
            'first-installer-stage',
          );
          expect(readFileSync(join(csActiveBackup, 'backup.txt'), 'utf8')).toBe(
            'first-installer-backup',
          );
        } finally {
          await releaseCsLock();
          rmSync(csLockPath, { force: true });
        }
        rmSync(csActiveStage, { recursive: true, force: true });
        rmSync(csActiveBackup, { recursive: true, force: true });
        expect(snapshotDirectoryDigests(liveCsDir)).toEqual(preLiveCsV112);

        // 10. Simulated mid-swap hard kill recovery (both when retry payload is invalid AND when retry payload is valid)
        simulateMidSwapHardKill(liveCsDir, 'crashcs1');
        expect(existsSync(join(liveCsDir, 'joy-media.exe'))).toBe(false);
        const invalidAfterCrashRun = spawnSync(
          harnessExe,
          ['omit', liveCsDir, 'resources/app/renderer/index.html'],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true },
        );
        expect(invalidAfterCrashRun.status).not.toBe(0);
        expect(snapshotDirectoryDigests(liveCsDir)).toEqual(preLiveCsV112);
        expect(readdirSync(liveCsDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

        simulateMidSwapHardKill(liveCsDir, 'crashcs2');
        expect(existsSync(join(liveCsDir, 'joy-media.exe'))).toBe(false);
        const validAfterCrashRun = spawnSync(harnessExe, ['install', liveCsDir], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(validAfterCrashRun.status, validAfterCrashRun.stderr).toBe(0);
        expect(readFileSync(join(liveCsDir, 'joy-media.exe'), 'utf8')).toBe('new-exe-1.1.4');
        expect(readdirSync(liveCsDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 3 findings #1-#4 across Setup-JoyMedia.ps1 and Setup.cs: committed retirement, stopped first install, verified swap plan, preload.cjs + host-capabilities.json completeness',
    () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round3-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `ps1-src-${label}`);
          cpSync(createDisposableWindowsPayload(join(scratch, `raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const validPs1Source = makePs1Source('valid');
        const brokenPs1Source = makePs1Source('broken-no-preload');
        rmSync(join(brokenPs1Source, 'resources', 'app', 'dist', 'preload', 'preload.cjs'), {
          force: true,
        });

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round3Harness.cs');
        const harnessExe = join(scratch, 'Round3Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round3Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string mode = args[0];
    string target = args[1];
    try {
      if (mode == "corrupt") {
        using (var bad = new MemoryStream(new byte[] { 0xde, 0xad, 0xbe, 0xef })) {
          InstallerEngine.InstallPayloadStream(bad, target);
        }
      } else {
        using (var zipStream = ZipFromDir(args[2])) {
          InstallerEngine.InstallPayloadStream(zipStream, target);
        }
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );
        const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round3Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const validCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'cs-valid'),
          '1.1.4',
        );
        const brokenCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'cs-broken-no-preload'),
          '1.1.4',
        );
        rmSync(join(brokenCsPayloadDir, 'resources', 'app', 'dist', 'preload', 'preload.cjs'), {
          force: true,
        });

        const runCs = (payloadDir: string | 'corrupt', targetPath: string) =>
          spawnSync(
            harnessExe,
            payloadDir === 'corrupt'
              ? ['corrupt', targetPath]
              : ['from-dir', targetPath, payloadDir],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
            },
          );

        for (const runner of [
          {
            kind: 'ps1' as const,
            runValid: (target: string) => runPs1(validPs1Source, target),
            runBroken: (target: string) => runPs1(brokenPs1Source, target),
          },
          {
            kind: 'cs' as const,
            runValid: (target: string) => runCs(validCsPayloadDir, target),
            runBroken: (target: string) => runCs(brokenCsPayloadDir, target),
          },
        ]) {
          // =========================================================================
          // Finding #1: Interruption during post-commit backup retirement ("committed")
          // NEVER rolls back a half-deleted backup onto the committed v1.1.4 runtime —
          // even when the retry's own source payload is invalid/broken!
          // =========================================================================
          const committedDir = join(scratch, `f1-committed-${runner.kind}`);
          const initCommitRes = runner.runValid(committedDir);
          expect(initCommitRes.status, initCommitRes.stderr || initCommitRes.stdout).toBe(0);
          const pureCommittedV114Snapshot = snapshotDirectoryDigests(committedDir);

          const injectInterruptedCommittedRetirement = (seed: string) => {
            const token = createHash('md5').update(seed).digest('hex');
            const stageDirName = `.joy-upgrade-stage-${token}`;
            const backupDirName = `.joy-upgrade-backup-${token}`;
            const backupDir = join(committedDir, backupDirName);
            // Simulate half-deleted backup: joy-media.exe was already deleted from backup,
            // while old v1.1.2 resources (and stale bundles) still sit in backupDir!
            mkdirSync(join(backupDir, 'resources', 'app', 'renderer', 'assets'), {
              recursive: true,
            });
            writeFileSync(
              join(backupDir, 'resources', 'app', 'package.json'),
              JSON.stringify({ name: '@joy-media/desktop', version: '1.1.2' }),
              'utf8',
            );
            writeFileSync(
              join(backupDir, 'resources', 'app', 'renderer', 'assets', 'editor-OLD112.js'),
              'old-1.1.2-bundle',
              'utf8',
            );
            writeFileSync(
              join(
                committedDir,
                `.joy-upgrade-journal.json.tmp-${createHash('md5').update(`${seed}-tmp`).digest('hex')}`,
              ),
              '{"schemaVersion":',
              'utf8',
            );
            const committedJournal = {
              schemaVersion: 1,
              product: 'joy-media',
              mode: 'upgrade',
              phase: 'committed',
              token,
              stageDir: stageDirName,
              backupDir: backupDirName,
              stageEntries: ['bin/joy-media.cmd', 'joy-media.exe', 'resources/app/package.json'],
              stageDigests: {
                'bin/joy-media.cmd': `file:28:${'a'.repeat(64)}`,
                'joy-media.exe': `file:19:${'b'.repeat(64)}`,
                'resources/app/package.json': `file:92:${'c'.repeat(64)}`,
              },
              replaceNames: [
                'bin/joy-media.cmd',
                'joy-media.exe',
                'resources/app/package.json',
                'resources/app/renderer/assets/editor-OLD112.js',
              ],
              preExistingNames: [
                'joy-media.exe',
                'resources/app/package.json',
                'resources/app/renderer/assets/editor-OLD112.js',
              ],
            };
            writeFileSync(
              join(committedDir, '.joy-upgrade-journal.json'),
              `${JSON.stringify(committedJournal, null, 2)}\n`,
              'utf8',
            );
          };

          // Retry with INVALID payload -> fails the new install, YET finishes retiring old backup without rollback!
          injectInterruptedCommittedRetirement(`f1-broken-${runner.kind}`);
          const brokenAfterCommit = runner.runBroken(committedDir);
          expect(brokenAfterCommit.status).not.toBe(0);
          expect(snapshotDirectoryDigests(committedDir)).toEqual(pureCommittedV114Snapshot);
          expect(readdirSync(committedDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // Re-inject interrupted committed retirement and retry with VALID payload -> succeeds cleanly!
          injectInterruptedCommittedRetirement(`f1-valid-${runner.kind}`);
          const validAfterCommit = runner.runValid(committedDir);
          expect(validAfterCommit.status, validAfterCommit.stderr).toBe(0);
          expect(snapshotDirectoryDigests(committedDir)).toEqual(pureCommittedV114Snapshot);

          // =========================================================================
          // Finding #2: Stopped first install ("fresh") at all 3 interruption stages
          // allows ordinary retry, while any unrelated user file fails closed!
          // =========================================================================
          // (2a) Pre-journal transient-only interruption (.joy-upgrade.lock + torn .tmp-* + stageDir)
          const freshPreJournalDir = join(scratch, `f2a-fresh-prejournal-${runner.kind}`);
          const tok2a = createHash('md5').update(`f2a-${runner.kind}`).digest('hex');
          mkdirSync(join(freshPreJournalDir, `.joy-upgrade-stage-${tok2a}`), { recursive: true });
          mkdirSync(join(freshPreJournalDir, `.joy-upgrade-backup-${tok2a}`), { recursive: true });
          writeFileSync(join(freshPreJournalDir, '.joy-upgrade.lock'), '', 'utf8');
          writeFileSync(
            join(freshPreJournalDir, `.joy-upgrade-journal.json.tmp-${tok2a}`),
            '{"schemaVersion": 1, "mode": "fre',
            'utf8',
          );
          writeFileSync(
            join(freshPreJournalDir, `.joy-upgrade-stage-${tok2a}`, 'partial.bin'),
            'partial-stage',
            'utf8',
          );
          const retry2a = runner.runValid(freshPreJournalDir);
          expect(retry2a.status, retry2a.stderr || retry2a.stdout).toBe(0);
          expect(existsSync(join(freshPreJournalDir, 'joy-media.exe'))).toBe(true);
          expect(
            readdirSync(freshPreJournalDir).filter((n) => n.startsWith('.joy-upgrade')),
          ).toEqual([]);

          // (2b) Interrupted during staging with "mode": "fresh", "phase": "staging" journal
          const freshStagingDir = join(scratch, `f2b-fresh-staging-${runner.kind}`);
          const tok2b = createHash('md5').update(`f2b-${runner.kind}`).digest('hex');
          mkdirSync(join(freshStagingDir, `.joy-upgrade-stage-${tok2b}`), { recursive: true });
          writeFileSync(
            join(freshStagingDir, `.joy-upgrade-stage-${tok2b}`, 'half.dat'),
            'staging-in-progress',
            'utf8',
          );
          writeFileSync(
            join(freshStagingDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'fresh',
                phase: 'staging',
                token: tok2b,
                stageDir: `.joy-upgrade-stage-${tok2b}`,
                backupDir: `.joy-upgrade-backup-${tok2b}`,
                stageEntries: [],
                stageDigests: {},
                replaceNames: [],
                preExistingNames: [],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
          const retry2b = runner.runValid(freshStagingDir);
          expect(retry2b.status, retry2b.stderr || retry2b.stdout).toBe(0);
          expect(existsSync(join(freshStagingDir, 'joy-media.exe'))).toBe(true);
          expect(readdirSync(freshStagingDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );

          // (2c) Interrupted mid-swap on first install ("mode": "fresh", "phase": "swapping") BEFORE joy-media.exe lands
          const freshSwappingDir = join(scratch, `f2c-fresh-swapping-${runner.kind}`);
          const tok2c = createHash('md5').update(`f2c-${runner.kind}`).digest('hex');
          const stage2c = join(freshSwappingDir, `.joy-upgrade-stage-${tok2c}`);
          const backup2c = join(freshSwappingDir, `.joy-upgrade-backup-${tok2c}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `f2c-seed-${runner.kind}`), '1.1.4'),
            stage2c,
            { recursive: true },
          );
          mkdirSync(backup2c, { recursive: true });
          const stage2cEntries = collectRelativeFileEntriesForTest(stage2c);
          const stage2cDigests = computeStageDigestsForTest(stage2c, stage2cEntries);
          const movedBinEntries2c = stage2cEntries.filter((rel) => rel.startsWith('bin/'));
          writeStageWitnessForTest(stage2c, stage2cDigests, movedBinEntries2c);
          // Move staged bin/* files out of stageDir into freshSwappingDir, leaving joy-media.exe & resources in stageDir
          for (const rel of movedBinEntries2c) {
            const dst = join(freshSwappingDir, ...rel.split('/'));
            mkdirSync(dirname(dst), { recursive: true });
            renameSync(join(stage2c, ...rel.split('/')), dst);
          }
          rmSync(join(stage2c, 'bin'), { recursive: true, force: true });
          expect(existsSync(join(freshSwappingDir, 'joy-media.exe'))).toBe(false);
          const replace2c = [...stage2cEntries];
          writeFileSync(
            join(freshSwappingDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'fresh',
                phase: 'swapping',
                token: tok2c,
                stageDir: `.joy-upgrade-stage-${tok2c}`,
                backupDir: `.joy-upgrade-backup-${tok2c}`,
                stageEntries: stage2cEntries,
                stageDigests: stage2cDigests,
                replaceNames: replace2c,
                preExistingNames: [],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
          const retry2c = runner.runValid(freshSwappingDir);
          expect(retry2c.status, retry2c.stderr || retry2c.stdout).toBe(0);
          expect(existsSync(join(freshSwappingDir, 'joy-media.exe'))).toBe(true);
          expect(readdirSync(freshSwappingDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );

          // (2d) Unrelated user file alongside .joy-upgrade.lock OR fresh journal OR malformed journal MUST fail closed!
          const unrelatedWithLockDir = join(scratch, `f2d-unrelated-lock-${runner.kind}`);
          mkdirSync(unrelatedWithLockDir, { recursive: true });
          writeFileSync(join(unrelatedWithLockDir, '.joy-upgrade.lock'), '', 'utf8');
          writeFileSync(join(unrelatedWithLockDir, 'user-tax-return.pdf'), 'keep-safe', 'utf8');
          const preUnrelatedLock = snapshotDirectoryDigests(unrelatedWithLockDir);
          const unrelatedLockRes = runner.runValid(unrelatedWithLockDir);
          expect(unrelatedLockRes.status).not.toBe(0);
          expect(snapshotDirectoryDigests(unrelatedWithLockDir)).toEqual(preUnrelatedLock);

          const unrelatedWithFreshJournalDir = join(
            scratch,
            `f2d-unrelated-fresh-jnl-${runner.kind}`,
          );
          const tok2d = createHash('md5').update(`f2d-${runner.kind}`).digest('hex');
          mkdirSync(unrelatedWithFreshJournalDir, { recursive: true });
          writeFileSync(
            join(unrelatedWithFreshJournalDir, 'user-notes.txt'),
            'precious-data',
            'utf8',
          );
          writeFileSync(
            join(unrelatedWithFreshJournalDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify({
              schemaVersion: 1,
              product: 'joy-media',
              mode: 'fresh',
              phase: 'staging',
              token: tok2d,
              stageDir: `.joy-upgrade-stage-${tok2d}`,
              backupDir: `.joy-upgrade-backup-${tok2d}`,
              stageEntries: [],
              stageDigests: {},
              replaceNames: [],
              preExistingNames: [],
            })}\n`,
            'utf8',
          );
          const preUnrelatedFreshJnl = snapshotDirectoryDigests(unrelatedWithFreshJournalDir);
          const unrelatedFreshJnlRes = runner.runValid(unrelatedWithFreshJournalDir);
          expect(unrelatedFreshJnlRes.status).not.toBe(0);
          expect(snapshotDirectoryDigests(unrelatedWithFreshJournalDir)).toEqual(
            preUnrelatedFreshJnl,
          );

          // Also verify leftover torn .joy-upgrade-journal.json.tmp-* on a live install does NOT block upgrade,
          // whereas a malformed active .joy-upgrade-journal.json fails closed without touching anything.
          const liveWithTmpJournal = join(scratch, `f2e-live-tmp-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `f2e-seed-${runner.kind}`), '1.1.2'),
            liveWithTmpJournal,
            { recursive: true },
          );
          const tok2e = createHash('md5').update(`f2e-${runner.kind}`).digest('hex');
          writeFileSync(
            join(liveWithTmpJournal, `.joy-upgrade-journal.json.tmp-${tok2e}`),
            '{"schemaVersion": 1, "truncated',
            'utf8',
          );
          const okWithTmpRes = runner.runValid(liveWithTmpJournal);
          expect(okWithTmpRes.status, okWithTmpRes.stderr).toBe(0);
          expect(
            readdirSync(liveWithTmpJournal).filter((n) => n.startsWith('.joy-upgrade')),
          ).toEqual([]);

          writeFileSync(
            join(liveWithTmpJournal, '.joy-upgrade-journal.json'),
            '{"schemaVersion": 1, "truncated',
            'utf8',
          );
          const preMalformedJnl = snapshotDirectoryDigests(liveWithTmpJournal);
          const malformedJnlRes = runner.runValid(liveWithTmpJournal);
          expect(malformedJnlRes.status).not.toBe(0);
          expect(snapshotDirectoryDigests(liveWithTmpJournal)).toEqual(preMalformedJnl);

          // =========================================================================
          // Finding #3: Forged / incomplete journal rejected fail-closed BEFORE moving
          // or deleting a single file!
          // =========================================================================
          // (3a) Missing preExistingNames (or empty preExistingNames in upgrade/swapping)
          const forgedMissingPreDir = join(scratch, `f3a-missing-pre-${runner.kind}`);
          const tok3a = createHash('md5').update(`f3a-${runner.kind}`).digest('hex');
          const bak3a = join(forgedMissingPreDir, `.joy-upgrade-backup-${tok3a}`);
          mkdirSync(bak3a, { recursive: true });
          writeFileSync(join(bak3a, 'joy-media.exe'), 'old-exe', 'utf8');
          writeFileSync(join(forgedMissingPreDir, 'important-user-doc.txt'), 'do-not-move', 'utf8');
          writeFileSync(
            join(forgedMissingPreDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify({
              schemaVersion: 1,
              product: 'joy-media',
              mode: 'upgrade',
              phase: 'swapping',
              token: tok3a,
              stageDir: `.joy-upgrade-stage-${tok3a}`,
              backupDir: `.joy-upgrade-backup-${tok3a}`,
              stageEntries: ['joy-media.exe'],
              replaceNames: ['resources', 'bin', 'joy-media.exe'],
            })}\n`,
            'utf8',
          );
          const preForged3a = snapshotDirectoryDigests(forgedMissingPreDir);
          const res3a = runner.runValid(forgedMissingPreDir);
          expect(res3a.status).not.toBe(0);
          expect(snapshotDirectoryDigests(forgedMissingPreDir)).toEqual(preForged3a);

          // (3b) Extra unverified entry inside backupDir (not listed in preExistingNames)
          const forgedExtraBakDir = join(scratch, `f3b-extra-bak-${runner.kind}`);
          const tok3b = createHash('md5').update(`f3b-${runner.kind}`).digest('hex');
          const bak3b = join(forgedExtraBakDir, `.joy-upgrade-backup-${tok3b}`);
          const stg3b = join(forgedExtraBakDir, `.joy-upgrade-stage-${tok3b}`);
          mkdirSync(bak3b, { recursive: true });
          mkdirSync(stg3b, { recursive: true });
          writeFileSync(join(bak3b, 'joy-media.exe'), 'old-exe', 'utf8');
          writeFileSync(join(bak3b, 'sneaky-unlisted.txt'), 'would-clobber-user-file', 'utf8');
          writeFileSync(join(stg3b, 'joy-media.exe'), 'new-exe', 'utf8');
          writeFileSync(
            join(forgedExtraBakDir, 'sneaky-unlisted.txt'),
            'user-original-must-survive',
            'utf8',
          );
          writeFileSync(
            join(forgedExtraBakDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify({
              schemaVersion: 1,
              product: 'joy-media',
              mode: 'upgrade',
              phase: 'swapping',
              token: tok3b,
              stageDir: `.joy-upgrade-stage-${tok3b}`,
              backupDir: `.joy-upgrade-backup-${tok3b}`,
              stageEntries: ['joy-media.exe'],
              replaceNames: ['resources', 'bin', 'joy-media.exe'],
              preExistingNames: ['joy-media.exe'],
            })}\n`,
            'utf8',
          );
          const preForged3b = snapshotDirectoryDigests(forgedExtraBakDir);
          const res3b = runner.runValid(forgedExtraBakDir);
          expect(res3b.status).not.toBe(0);
          expect(snapshotDirectoryDigests(forgedExtraBakDir)).toEqual(preForged3b);

          // (3c) Foreign entry name in replaceNames outside ManagedNames ∪ stageEntries colliding with user folder
          const forgedForeignReplaceDir = join(scratch, `f3c-foreign-rep-${runner.kind}`);
          const tok3c = createHash('md5').update(`f3c-${runner.kind}`).digest('hex');
          const bak3c = join(forgedForeignReplaceDir, `.joy-upgrade-backup-${tok3c}`);
          const stg3c = join(forgedForeignReplaceDir, `.joy-upgrade-stage-${tok3c}`);
          mkdirSync(bak3c, { recursive: true });
          mkdirSync(stg3c, { recursive: true });
          mkdirSync(join(forgedForeignReplaceDir, 'user-vault'), { recursive: true });
          writeFileSync(join(forgedForeignReplaceDir, 'user-vault', 'key.txt'), 'secret', 'utf8');
          writeFileSync(join(bak3c, 'joy-media.exe'), 'old-exe', 'utf8');
          writeFileSync(join(stg3c, 'joy-media.exe'), 'new-exe', 'utf8');
          writeFileSync(
            join(forgedForeignReplaceDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify({
              schemaVersion: 1,
              product: 'joy-media',
              mode: 'upgrade',
              phase: 'swapping',
              token: tok3c,
              stageDir: `.joy-upgrade-stage-${tok3c}`,
              backupDir: `.joy-upgrade-backup-${tok3c}`,
              stageEntries: ['joy-media.exe'],
              replaceNames: ['resources', 'bin', 'joy-media.exe', 'user-vault'],
              preExistingNames: ['joy-media.exe'],
            })}\n`,
            'utf8',
          );
          const preForged3c = snapshotDirectoryDigests(forgedForeignReplaceDir);
          const res3c = runner.runValid(forgedForeignReplaceDir);
          expect(res3c.status).not.toBe(0);
          expect(snapshotDirectoryDigests(forgedForeignReplaceDir)).toEqual(preForged3c);

          // =========================================================================
          // Finding #4: Missing resources/app/dist/preload/preload.cjs AND missing or
          // truncated file listed in host-capabilities.json rejected before swap!
          // =========================================================================
          const liveV112ForF4 = join(scratch, `f4-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `f4-seed-${runner.kind}`), '1.1.2'),
            liveV112ForF4,
            { recursive: true },
          );
          const preLiveF4 = snapshotDirectoryDigests(liveV112ForF4);

          // (4a) Missing preload.cjs rejected fail-closed before swap
          const missingPreloadRes = runner.runBroken(liveV112ForF4);
          expect(missingPreloadRes.status).not.toBe(0);
          expect(`${missingPreloadRes.stderr}\n${missingPreloadRes.stdout}`).toMatch(
            /incomplete[\s\S]*preload\.cjs/i,
          );
          expect(snapshotDirectoryDigests(liveV112ForF4)).toEqual(preLiveF4);
          expect(readdirSync(liveV112ForF4).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );

          // (4b) Manifest-backed completeness via host-capabilities.json (truncated DLL/chunk, missing chunk, malformed manifest)
          const manifestSourceTruncated =
            runner.kind === 'ps1'
              ? makePs1Source('f4-manifest-trunc')
              : createDisposableWindowsPayload(join(scratch, 'cs-f4-manifest-trunc'), '1.1.4');
          const extraChunkRel = ['resources', 'app', 'renderer', 'assets', 'editor-chunk-R3.js'];
          const extraChunkPath = join(manifestSourceTruncated, ...extraChunkRel);
          mkdirSync(resolve(extraChunkPath, '..'), { recursive: true });
          writeFileSync(extraChunkPath, 'export const CHUNK_BYTES = 1234567890;\n', 'utf8');
          writeHostCapabilitiesManifest(manifestSourceTruncated, '1.1.4');
          expect(validateWindowsInstallPayload(manifestSourceTruncated).version).toBe('1.1.4');

          // Truncate the non-14-list chunk by 5 bytes AFTER writing host-capabilities.json
          writeFileSync(extraChunkPath, 'export const CHUNK_BYTES = 1234;\n', 'utf8');
          expect(() => validateWindowsInstallPayload(manifestSourceTruncated)).toThrow(
            /incomplete[\s\S]*editor-chunk-R3\.js/i,
          );

          const truncRun =
            runner.kind === 'ps1'
              ? runPs1(manifestSourceTruncated, liveV112ForF4)
              : runCs(manifestSourceTruncated, liveV112ForF4);
          expect(truncRun.status).not.toBe(0);
          expect(`${truncRun.stderr}\n${truncRun.stdout}`).toMatch(
            /incomplete[\s\S]*editor-chunk-R3\.js/i,
          );
          expect(snapshotDirectoryDigests(liveV112ForF4)).toEqual(preLiveF4);

          // Delete the non-14-list chunk completely -> also rejected fail-closed
          rmSync(extraChunkPath, { force: true });
          const missingChunkRun =
            runner.kind === 'ps1'
              ? runPs1(manifestSourceTruncated, liveV112ForF4)
              : runCs(manifestSourceTruncated, liveV112ForF4);
          expect(missingChunkRun.status).not.toBe(0);
          expect(`${missingChunkRun.stderr}\n${missingChunkRun.stdout}`).toMatch(
            /incomplete[\s\S]*editor-chunk-R3\.js/i,
          );
          expect(snapshotDirectoryDigests(liveV112ForF4)).toEqual(preLiveF4);

          // Malformed host-capabilities.json -> also rejected fail-closed
          writeFileSync(extraChunkPath, 'export const CHUNK_BYTES = 1234567890;\n', 'utf8');
          writeFileSync(
            join(manifestSourceTruncated, 'host-capabilities.json'),
            '{"schema":"joy-media-host-capabilities/v1","files":',
            'utf8',
          );
          const malformedManifestRun =
            runner.kind === 'ps1'
              ? runPs1(manifestSourceTruncated, liveV112ForF4)
              : runCs(manifestSourceTruncated, liveV112ForF4);
          expect(malformedManifestRun.status).not.toBe(0);
          expect(`${malformedManifestRun.stderr}\n${malformedManifestRun.stdout}`).toMatch(
            /incomplete[\s\S]*host-capabilities\.json/i,
          );
          expect(snapshotDirectoryDigests(liveV112ForF4)).toEqual(preLiveF4);

          // Restore valid host-capabilities.json and exact bytes -> upgrade succeeds cleanly!
          writeHostCapabilitiesManifest(manifestSourceTruncated, '1.1.4');
          const okManifestRun =
            runner.kind === 'ps1'
              ? runPs1(manifestSourceTruncated, liveV112ForF4)
              : runCs(manifestSourceTruncated, liveV112ForF4);
          expect(okManifestRun.status, okManifestRun.stderr || okManifestRun.stdout).toBe(0);
          expect(readFileSync(join(liveV112ForF4, ...extraChunkRel), 'utf8')).toBe(
            'export const CHUNK_BYTES = 1234567890;\n',
          );
          expect(readdirSync(liveV112ForF4).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    180_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 4 installer findings #1-#4 across Setup-JoyMedia.ps1 and Setup.cs: scoped retirement keeping committed journal on failure, partial rollback recovery, cryptographic stage-fingerprint + .joy-moved witnesses, and mandatory SHA-256 host-capabilities.json validation',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round4-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `r4-ps1-src-${label}`);
          cpSync(createDisposableWindowsPayload(join(scratch, `r4-raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const validPs1Source = makePs1Source('valid');
        const brokenPs1Source = makePs1Source('broken');
        rmSync(join(brokenPs1Source, 'icudtl.dat'), { force: true });

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round4Harness.cs');
        const harnessExe = join(scratch, 'Round4Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round4Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round4Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const validCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'r4-cs-valid'),
          '1.1.4',
        );
        const brokenCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'r4-cs-broken'),
          '1.1.4',
        );
        rmSync(join(brokenCsPayloadDir, 'icudtl.dat'), { force: true });

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (label: string, version = '1.1.4') => makePs1Source(label, version),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
            runValid: (target: string) => runPs1(validPs1Source, target),
            runBroken: (target: string) => runPs1(brokenPs1Source, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (label: string, version = '1.1.4') =>
              createDisposableWindowsPayload(join(scratch, `r4-cs-${label}`), version),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
            runValid: (target: string) => runCs(validCsPayloadDir, target),
            runBroken: (target: string) => runCs(brokenCsPayloadDir, target),
          },
        ]) {
          // =========================================================================
          // Round 4 Finding #1:
          // (1a) Preserved prior `.joy-upgrade-backup-prior/rescued.txt` survives
          // committed upgrades AND active journal recovery untouched;
          // (1b) Post-commit retirement failure (both live end-of-swap retirement when
          // a child inside backupDir\resources denies file-level DELETE, AND locked
          // file inside backupDir during "committed" recovery) keeps `"phase": "committed"`
          // `.joy-upgrade-journal.json` on disk until retry succeeds!
          // =========================================================================
          const f1InstallDir = join(scratch, `r4-f1-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r4-f1-v112-${runner.kind}`), '1.1.2'),
            f1InstallDir,
            { recursive: true },
          );
          const protectedChildRel = ['resources', 'old-v112-protected.dat'];
          const protectedChildInitial = join(f1InstallDir, ...protectedChildRel);
          writeFileSync(protectedChildInitial, 'cannot-unlink-until-ace-cleared', 'utf8');
          writeHostCapabilitiesManifest(f1InstallDir, '1.1.2');
          const priorBackupDir = join(f1InstallDir, '.joy-upgrade-backup-prior');
          mkdirSync(priorBackupDir, { recursive: true });
          writeFileSync(join(priorBackupDir, 'rescued.txt'), 'prior-rescued-bytes', 'utf8');

          // Mark `installDir\resources\old-v112-protected.dat` ReadOnly and deny WRITE_ATTRIBUTES (`(WA)`):
          // `File.Move` into `backupDir\resources\old-v112-protected.dat` succeeds during swap,
          // v1.1.4 commits and writes `"phase": "committed"`, and then live post-commit
          // retirement throws UnauthorizedAccessException when clearing ReadOnly to unlink the child in backupDir!
          const protectedParentInitial = join(f1InstallDir, 'resources');
          chmodSync(protectedChildInitial, 0o444);
          const denyRes = spawnSync(
            'icacls.exe',
            [protectedChildInitial, '/deny', '*S-1-1-0:(WA)'],
            {
              encoding: 'utf8',
              windowsHide: true,
            },
          );
          expect(denyRes.status, denyRes.stderr || denyRes.stdout).toBe(0);

          let protectedParentInBackup: string | null = null;
          let protectedChildInBackup: string | null = null;
          try {
            const liveRetireFailRes = runner.runValid(f1InstallDir);
            expect(liveRetireFailRes.status).not.toBe(0);

            // Committed v1.1.4 runtime is live, prior backup is intact, AND committed journal was NOT discarded!
            expect(
              JSON.parse(
                readFileSync(join(f1InstallDir, 'resources', 'app', 'package.json'), 'utf8'),
              ).version,
            ).toBe('1.1.4');
            expect(readFileSync(join(priorBackupDir, 'rescued.txt'), 'utf8')).toBe(
              'prior-rescued-bytes',
            );
            const preservedCommittedJournalPath = join(f1InstallDir, '.joy-upgrade-journal.json');
            expect(existsSync(preservedCommittedJournalPath)).toBe(true);
            const preservedCommittedJournal = JSON.parse(
              readFileSync(preservedCommittedJournalPath, 'utf8'),
            );
            expect(preservedCommittedJournal.phase).toBe('committed');
            expect(existsSync(join(f1InstallDir, preservedCommittedJournal.backupDir))).toBe(true);

            protectedParentInBackup = join(
              f1InstallDir,
              preservedCommittedJournal.backupDir,
              'resources',
            );
            protectedChildInBackup = join(
              f1InstallDir,
              preservedCommittedJournal.backupDir,
              ...protectedChildRel,
            );
            expect(existsSync(protectedChildInBackup)).toBe(true);
          } finally {
            for (const candidate of [
              protectedChildInitial,
              protectedParentInitial,
              protectedChildInBackup,
              protectedParentInBackup,
            ]) {
              if (candidate && existsSync(candidate)) {
                spawnSync('icacls.exe', [candidate, '/remove:d', '*S-1-1-0'], {
                  encoding: 'utf8',
                  windowsHide: true,
                });
                try {
                  chmodSync(candidate, 0o666);
                } catch {
                  // Ignore directory chmod differences on Windows.
                }
              }
            }
          }

          const preservedCommittedJournalPath = join(f1InstallDir, '.joy-upgrade-journal.json');
          const preservedCommittedJournal = JSON.parse(
            readFileSync(preservedCommittedJournalPath, 'utf8'),
          );

          // Also verify "phase": "committed" recovery keeps `.joy-upgrade-journal.json` if a file inside
          // the active backupDir is locked with FileShare.None!
          const lockedBakFile = join(
            f1InstallDir,
            preservedCommittedJournal.backupDir,
            ...protectedChildRel,
          );
          const releaseCommittedBakLock = await acquireExclusiveWindowsFileLock(
            lockedBakFile,
            baseEnv,
          );
          try {
            const lockedCommittedRetry = runner.runValid(f1InstallDir);
            expect(lockedCommittedRetry.status).not.toBe(0);
            expect(existsSync(preservedCommittedJournalPath)).toBe(true);
            expect(existsSync(lockedBakFile)).toBe(true);
          } finally {
            await releaseCommittedBakLock();
          }

          // Releasing the lock allows the next run to finish retiring backupDir & journal cleanly,
          // while STILL preserving `.joy-upgrade-backup-prior/rescued.txt`!
          const finishRetireRes = runner.runValid(f1InstallDir);
          expect(finishRetireRes.status, finishRetireRes.stderr || finishRetireRes.stdout).toBe(0);
          expect(existsSync(preservedCommittedJournalPath)).toBe(false);
          expect(existsSync(join(f1InstallDir, preservedCommittedJournal.backupDir))).toBe(false);
          expect(readFileSync(join(priorBackupDir, 'rescued.txt'), 'utf8')).toBe(
            'prior-rescued-bytes',
          );
          expect(readdirSync(f1InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([
            '.joy-upgrade-backup-prior',
          ]);

          // =========================================================================
          // Round 4 Finding #2:
          // (2a) Live post-placement catch rollback (triggered after 100% of staged
          // entries are placed into installDir) evacuates all placedNames before
          // restoring backedUpNames;
          // (2b) Even in a mid-evacuation OR partially-restored `"phase": "swapping"`
          // state (`allPreExistingInBackup == false` while a newly placed entry sits
          // in installDir alongside its old backup in backupDir), holding a lock keeps
          // the journal intact and releasing the lock recovers 100% of v1.1.2!
          // =========================================================================
          const f2CatchDir = join(scratch, `r4-f2-catch-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r4-f2-v112-${runner.kind}`), '1.1.2'),
            f2CatchDir,
            { recursive: true },
          );
          const juncTarget = join(scratch, `r4-f2-junc-target-${runner.kind}`);
          mkdirSync(juncTarget, { recursive: true });
          // Unmanaged junction inside installDir causes post-swap ValidatePayloadDirectory(installDir)
          // to throw AFTER all stagedNames have moved into installDir, exercising full catch rollback!
          symlinkSync(juncTarget, join(f2CatchDir, 'unmanaged-plugin-link'), 'junction');
          const catchRollbackRes = runner.runValid(f2CatchDir);
          expect(catchRollbackRes.status).not.toBe(0);
          rmSync(join(f2CatchDir, 'unmanaged-plugin-link'), { recursive: true, force: true });
          expect(
            JSON.parse(readFileSync(join(f2CatchDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.2');
          expect(readdirSync(f2CatchDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // Now construct the exact partially-restored `"phase": "swapping"` state that Round 4 #2 flagged:
          // - `joy-media.exe` and `bin` were already evacuated back to `stageDir` AND restored from `backupDir`
          //   into `installDir` (`allPreExistingInBackup == false`!),
          // - `resources` is STILL the newly placed v1.1.4 directory in `installDir` (locked during earlier
          //   rollback!) while old v1.1.2 `resources` sits in `backupDir`,
          // - `extra-v114.dat` (in `stageEntries \ preExistingNames`) is ALSO still in `installDir`!
          const f2PartialDir = join(scratch, `r4-f2-partial-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(
              join(scratch, `r4-f2-partial-v112-${runner.kind}`),
              '1.1.2',
            ),
            f2PartialDir,
            { recursive: true },
          );
          const expectedPureV112Snapshot = snapshotDirectoryDigests(f2PartialDir);

          const preExistingF2 = collectRelativeFileEntriesForTest(f2PartialDir);
          const tokF2 = createHash('md5').update(`r4-f2-partial-${runner.kind}`).digest('hex');
          const stageF2Name = `.joy-upgrade-stage-${tokF2}`;
          const backupF2Name = `.joy-upgrade-backup-${tokF2}`;
          const stageF2 = join(f2PartialDir, stageF2Name);
          const backupF2 = join(f2PartialDir, backupF2Name);
          cpSync(
            createDisposableWindowsPayload(
              join(scratch, `r4-f2-stage-seed-${runner.kind}`),
              '1.1.4',
            ),
            stageF2,
            { recursive: true },
          );
          writeFileSync(join(stageF2, 'extra-v114.dat'), 'new-only-staged-file', 'utf8');
          writeHostCapabilitiesManifest(stageF2, '1.1.4');

          const stageF2Entries = collectRelativeFileEntriesForTest(stageF2);
          const stageF2Digests = computeStageDigestsForTest(stageF2, stageF2Entries);
          const replaceF2 = Array.from(new Set([...preExistingF2, ...stageF2Entries])).sort(
            (a, b) => a.toLowerCase().localeCompare(b.toLowerCase()),
          );

          mkdirSync(backupF2, { recursive: true });
          // Keep `joy-media.exe` and `bin/*` in `f2PartialDir` (already restored Case C!),
          // move `resources/*` + `icudtl.dat` to `backupF2`, and place staged v1.1.4 `resources/*` + `extra-v114.dat`
          // into `f2PartialDir` (Case B + placed non-preExisting entry, while `icudtl.dat` is Case A)!
          for (const rel of preExistingF2.filter(
            (p) => p === 'icudtl.dat' || p.startsWith('resources/'),
          )) {
            const dst = join(backupF2, ...rel.split('/'));
            mkdirSync(dirname(dst), { recursive: true });
            renameSync(join(f2PartialDir, ...rel.split('/')), dst);
          }
          rmSync(join(f2PartialDir, 'resources'), { recursive: true, force: true });
          const movedStageF2 = stageF2Entries.filter(
            (s) => s === 'extra-v114.dat' || s.startsWith('resources/'),
          );
          writeStageWitnessForTest(stageF2, stageF2Digests, movedStageF2);
          for (const rel of movedStageF2) {
            const dst = join(f2PartialDir, ...rel.split('/'));
            mkdirSync(dirname(dst), { recursive: true });
            renameSync(join(stageF2, ...rel.split('/')), dst);
          }
          rmSync(join(stageF2, 'resources'), { recursive: true, force: true });

          writeFileSync(
            join(f2PartialDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'upgrade',
                phase: 'swapping',
                token: tokF2,
                stageDir: stageF2Name,
                backupDir: backupF2Name,
                stageEntries: stageF2Entries,
                stageDigests: stageF2Digests,
                replaceNames: replaceF2,
                preExistingNames: preExistingF2,
              },
              null,
              2,
            )}\n`,
            'utf8',
          );

          // Hold FileShare.None lock on newly placed `installDir\resources\app\package.json`:
          // retry fails closed while locked without losing the journal!
          const lockedPlacedPkg = join(f2PartialDir, 'resources', 'app', 'package.json');
          const releasePlacedLock = await acquireExclusiveWindowsFileLock(lockedPlacedPkg, baseEnv);
          try {
            const whileLockedRes = runner.runBroken(f2PartialDir);
            expect(whileLockedRes.status).not.toBe(0);
            expect(existsSync(join(f2PartialDir, '.joy-upgrade-journal.json'))).toBe(true);
          } finally {
            await releasePlacedLock();
          }

          // Once unlocked, running even with a broken source payload recovers 100% of v1.1.2 byte-for-byte!
          const recoverV112Res = runner.runBroken(f2PartialDir);
          expect(recoverV112Res.status).not.toBe(0);
          expect(snapshotDirectoryDigests(f2PartialDir)).toEqual(expectedPureV112Snapshot);
          expect(readdirSync(f2PartialDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // =========================================================================
          // Round 4 Finding #3:
          // Stale/forged `"phase": "swapping"` journals (BOTH `"fresh"` and `"upgrade"`)
          // claiming an unrelated live folder (`important-user-docs/notes.txt`) or a
          // user-modified `"resources"` folder in `stageEntries` are rejected fail-closed
          // BEFORE moving or deleting a single file!
          // =========================================================================
          for (const forgedMode of ['fresh', 'upgrade'] as const) {
            for (const subcase of ['no-witness', 'wrong-digest', 'not-in-manifest'] as const) {
              const f3Dir = join(scratch, `r4-f3-${forgedMode}-${subcase}-${runner.kind}`);
              mkdirSync(join(f3Dir, 'important-user-docs'), { recursive: true });
              writeFileSync(
                join(f3Dir, 'important-user-docs', 'notes.txt'),
                'precious-user-document-must-never-be-deleted',
                'utf8',
              );

              const tokF3 = createHash('md5')
                .update(`r4-f3-${forgedMode}-${subcase}-${runner.kind}`)
                .digest('hex');
              const stageF3Name = `.joy-upgrade-stage-${tokF3}`;
              const backupF3Name = `.joy-upgrade-backup-${tokF3}`;
              const stageF3 = join(f3Dir, stageF3Name);
              const backupF3 = join(f3Dir, backupF3Name);
              cpSync(
                createDisposableWindowsPayload(
                  join(scratch, `r4-f3-seed-${forgedMode}-${subcase}-${runner.kind}`),
                  '1.1.4',
                ),
                stageF3,
                { recursive: true },
              );
              mkdirSync(backupF3, { recursive: true });
              if (forgedMode === 'upgrade') {
                writeFileSync(join(backupF3, 'joy-media.exe'), 'old-v112-exe', 'utf8');
              }

              const realStageEntries = readdirSync(stageF3);
              const forgedStageEntries = [...realStageEntries, 'important-user-docs'].sort((a, b) =>
                a.toLowerCase().localeCompare(b.toLowerCase()),
              );
              const forgedDigests = computeStageDigestsForTest(stageF3, realStageEntries);
              const actualUserDocDigest = computeEntryFingerprintForTest(
                join(f3Dir, 'important-user-docs'),
              );
              forgedDigests['important-user-docs'] =
                subcase === 'wrong-digest' ? `dir:${'f'.repeat(64)}` : actualUserDocDigest;

              writeStageWitnessForTest(
                stageF3,
                forgedDigests,
                subcase === 'no-witness' ? [] : ['important-user-docs'],
              );

              const forgedReplace = Array.from(
                new Set([
                  'resources',
                  'bin',
                  'locales',
                  'joy.cmd',
                  'joy-media.cmd',
                  ...forgedStageEntries,
                ]),
              );
              writeFileSync(
                join(f3Dir, '.joy-upgrade-journal.json'),
                `${JSON.stringify(
                  {
                    schemaVersion: 1,
                    product: 'joy-media',
                    mode: forgedMode,
                    phase: 'swapping',
                    token: tokF3,
                    stageDir: stageF3Name,
                    backupDir: backupF3Name,
                    stageEntries: forgedStageEntries,
                    stageDigests: forgedDigests,
                    replaceNames: forgedReplace,
                    preExistingNames: forgedMode === 'upgrade' ? ['joy-media.exe'] : [],
                  },
                  null,
                  2,
                )}\n`,
                'utf8',
              );

              const preF3Snapshot = snapshotDirectoryDigests(f3Dir);
              const f3Res = runner.runValid(f3Dir);
              expect(f3Res.status).not.toBe(0);
              expect(readFileSync(join(f3Dir, 'important-user-docs', 'notes.txt'), 'utf8')).toBe(
                'precious-user-document-must-never-be-deleted',
              );
              expect(snapshotDirectoryDigests(f3Dir)).toEqual(preF3Snapshot);
            }
          }

          // Also test genuine JOY top-level name `resources` containing user files (digest mismatch
          // against `.joy-stage-fingerprints.json` even when `.joy-moved/resources` exists!)
          const f3SameNameDir = join(scratch, `r4-f3-samename-${runner.kind}`);
          mkdirSync(join(f3SameNameDir, 'resources'), { recursive: true });
          writeFileSync(
            join(f3SameNameDir, 'resources', 'user-project.txt'),
            'not-staged-by-installer',
            'utf8',
          );
          const tokSame = createHash('md5').update(`r4-f3-same-${runner.kind}`).digest('hex');
          const stageSame = join(f3SameNameDir, `.joy-upgrade-stage-${tokSame}`);
          const backupSame = join(f3SameNameDir, `.joy-upgrade-backup-${tokSame}`);
          cpSync(
            createDisposableWindowsPayload(
              join(scratch, `r4-f3-same-seed-${runner.kind}`),
              '1.1.4',
            ),
            stageSame,
            { recursive: true },
          );
          mkdirSync(backupSame, { recursive: true });
          const sameEntries = readdirSync(stageSame).sort((a, b) =>
            a.toLowerCase().localeCompare(b.toLowerCase()),
          );
          const sameDigests = computeStageDigestsForTest(stageSame, sameEntries);
          rmSync(join(stageSame, 'resources'), { recursive: true, force: true });
          writeStageWitnessForTest(stageSame, sameDigests, ['resources']);
          writeFileSync(
            join(f3SameNameDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'fresh',
                phase: 'swapping',
                token: tokSame,
                stageDir: `.joy-upgrade-stage-${tokSame}`,
                backupDir: `.joy-upgrade-backup-${tokSame}`,
                stageEntries: sameEntries,
                stageDigests: sameDigests,
                replaceNames: Array.from(
                  new Set([
                    'resources',
                    'bin',
                    'locales',
                    'joy.cmd',
                    'joy-media.cmd',
                    ...sameEntries,
                  ]),
                ),
                preExistingNames: [],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
          const preSameSnapshot = snapshotDirectoryDigests(f3SameNameDir);
          const sameRes = runner.runValid(f3SameNameDir);
          expect(sameRes.status).not.toBe(0);
          expect(readFileSync(join(f3SameNameDir, 'resources', 'user-project.txt'), 'utf8')).toBe(
            'not-staged-by-installer',
          );
          expect(snapshotDirectoryDigests(f3SameNameDir)).toEqual(preSameSnapshot);

          // =========================================================================
          // Round 4 Finding #4:
          // (4a) Missing `host-capabilities.json` rejected;
          // (4b) Missing `icudtl.dat` rejected;
          // (4c) Equal-length 1-byte corruption in `preload.cjs` AND `icudtl.dat`
          //      (exact same `bytes`, mismatched `sha256`) rejected before swap!
          // =========================================================================
          const f4LiveV112 = join(scratch, `r4-f4-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r4-f4-v112-${runner.kind}`), '1.1.2'),
            f4LiveV112,
            { recursive: true },
          );
          const preF4LiveSnapshot = snapshotDirectoryDigests(f4LiveV112);

          // (4a) Missing host-capabilities.json
          const noManifestPayload = runner.makePayload('no-manifest');
          rmSync(join(noManifestPayload, 'host-capabilities.json'), { force: true });
          expect(() => validateWindowsInstallPayload(noManifestPayload)).toThrow(
            /host-capabilities\.json/i,
          );
          const noManifestRes = runner.runPayload(noManifestPayload, f4LiveV112);
          expect(noManifestRes.status).not.toBe(0);
          expect(`${noManifestRes.stderr}\n${noManifestRes.stdout}`).toMatch(
            /incomplete[\s\S]*host-capabilities\.json/i,
          );
          expect(snapshotDirectoryDigests(f4LiveV112)).toEqual(preF4LiveSnapshot);

          // (4b) Missing icudtl.dat
          const noIcuPayload = runner.makePayload('no-icudtl');
          rmSync(join(noIcuPayload, 'icudtl.dat'), { force: true });
          expect(() => validateWindowsInstallPayload(noIcuPayload)).toThrow(/icudtl\.dat/i);
          const noIcuRes = runner.runPayload(noIcuPayload, f4LiveV112);
          expect(noIcuRes.status).not.toBe(0);
          expect(`${noIcuRes.stderr}\n${noIcuRes.stdout}`).toMatch(/incomplete[\s\S]*icudtl\.dat/i);
          expect(snapshotDirectoryDigests(f4LiveV112)).toEqual(preF4LiveSnapshot);

          // (4c) Equal-length 1-byte corruption in preload.cjs and icudtl.dat
          for (const corruptRel of ['resources/app/dist/preload/preload.cjs', 'icudtl.dat']) {
            const corruptPayload = runner.makePayload(
              `corrupt-1byte-${corruptRel.replace(/[\\/]/g, '_')}`,
            );
            const targetFile = join(corruptPayload, ...corruptRel.split('/'));
            const originalBuf = Buffer.from(readFileSync(targetFile));
            expect(originalBuf.length).toBeGreaterThan(4);
            const flippedBuf = Buffer.from(originalBuf);
            flippedBuf[0] = flippedBuf[0] === 0x58 ? 0x59 : 0x58;
            expect(flippedBuf.length).toBe(originalBuf.length);
            writeFileSync(targetFile, flippedBuf);

            expect(() => validateWindowsInstallPayload(corruptPayload)).toThrow(/SHA-256/i);
            const corruptRes = runner.runPayload(corruptPayload, f4LiveV112);
            expect(corruptRes.status).not.toBe(0);
            expect(`${corruptRes.stderr}\n${corruptRes.stdout}`).toMatch(/SHA-256/i);
            expect(snapshotDirectoryDigests(f4LiveV112)).toEqual(preF4LiveSnapshot);
            expect(readdirSync(f4LiveV112).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 5 installer findings #1 and #6 across Setup-JoyMedia.ps1 and Setup.cs: strict forward payload manifest closure and committed journal-temp retirement propagation',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round5-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `r5-ps1-src-${label}`);
          cpSync(createDisposableWindowsPayload(join(scratch, `r5-raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round5Harness.cs');
        const harnessExe = join(scratch, 'Round5Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round5Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string dir in Directory.GetDirectories(root, "*", SearchOption.AllDirectories)) {
        if (Directory.GetFileSystemEntries(dir).Length == 0) {
          string relDir = dir.Substring(root.Length).Replace('\\\\', '/').TrimEnd('/') + "/";
          zip.CreateEntry("joy-media-win32-x64/" + relDir);
        }
      }
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round5Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const validPs1Source = makePs1Source('valid');
        const validCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'r5-cs-valid'),
          '1.1.4',
        );

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        // Direct unit checks on validateWindowsInstallPayload closure
        const reservedControlPayload = createDisposableWindowsPayload(
          join(scratch, 'r5-validate-reserved'),
          '1.1.4',
        );
        mkdirSync(join(reservedControlPayload, `.joy-upgrade-stage-${'a'.repeat(32)}`), {
          recursive: true,
        });
        expect(() => validateWindowsInstallPayload(reservedControlPayload)).toThrow(
          /reserved upgrade control entry/i,
        );

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (label: string, version = '1.1.4') => makePs1Source(label, version),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
            runValid: (target: string) => runPs1(validPs1Source, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (label: string, version = '1.1.4') =>
              createDisposableWindowsPayload(join(scratch, `r5-cs-${label}`), version),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
            runValid: (target: string) => runCs(validCsPayloadDir, target),
          },
        ]) {
          // =========================================================================
          // Round 5 Finding #1:
          // Forward install/upgrade with:
          //   (1a) undeclared root file `extra-unlisted.txt` (while `<installDir>\extra-unlisted.txt`
          //        already exists with user content!),
          //   (1b) undeclared nested file `resources/extra-unlisted.txt`,
          //   (1c) undeclared empty directory `extra-empty-dir/`
          // is rejected fail-closed BEFORE publishing `"swapping"` or moving any live
          // entry, leaving `<installDir>\extra-unlisted.txt` and the entire prior
          // install 100% untouched!
          // =========================================================================
          const f1InstallDir = join(scratch, `r5-f1-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r5-f1-v112-${runner.kind}`), '1.1.2'),
            f1InstallDir,
            { recursive: true },
          );
          writeFileSync(
            join(f1InstallDir, 'extra-unlisted.txt'),
            'precious-user-file-at-root-must-not-be-replaced',
            'utf8',
          );
          mkdirSync(join(f1InstallDir, 'extra-empty-dir'), { recursive: true });
          writeFileSync(
            join(f1InstallDir, 'extra-empty-dir', 'keep.txt'),
            'precious-user-folder-must-not-be-backed-up-or-retired',
            'utf8',
          );
          const expectedPriorSnapshot = snapshotDirectoryDigests(f1InstallDir);

          // (1a) Undeclared root file `extra-unlisted.txt`
          const extraRootPayload = runner.makePayload(`extra-root-${runner.kind}`);
          writeFileSync(
            join(extraRootPayload, 'extra-unlisted.txt'),
            'attacker-undeclared-root-payload',
            'utf8',
          );
          expect(() => validateWindowsInstallPayload(extraRootPayload)).toThrow(
            /undeclared file[\s\S]*extra-unlisted\.txt/i,
          );
          const extraRootUpgradeRes = runner.runPayload(extraRootPayload, f1InstallDir);
          expect(extraRootUpgradeRes.status).not.toBe(0);
          expect(`${extraRootUpgradeRes.stderr}\n${extraRootUpgradeRes.stdout}`).toMatch(
            /undeclared[\s\S]*extra-unlisted\.txt/i,
          );
          expect(readFileSync(join(f1InstallDir, 'extra-unlisted.txt'), 'utf8')).toBe(
            'precious-user-file-at-root-must-not-be-replaced',
          );
          expect(snapshotDirectoryDigests(f1InstallDir)).toEqual(expectedPriorSnapshot);
          expect(readdirSync(f1InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          const f1FreshRootDir = join(scratch, `r5-f1-fresh-root-${runner.kind}`);
          const extraRootFreshRes = runner.runPayload(extraRootPayload, f1FreshRootDir);
          expect(extraRootFreshRes.status).not.toBe(0);
          expect(`${extraRootFreshRes.stderr}\n${extraRootFreshRes.stdout}`).toMatch(
            /undeclared[\s\S]*extra-unlisted\.txt/i,
          );
          expect(existsSync(join(f1FreshRootDir, 'extra-unlisted.txt'))).toBe(false);
          expect(existsSync(join(f1FreshRootDir, '.joy-upgrade-journal.json'))).toBe(false);

          // (1b) Undeclared nested file `resources/extra-unlisted.txt`
          const extraNestedPayload = runner.makePayload(`extra-nested-${runner.kind}`);
          writeFileSync(
            join(extraNestedPayload, 'resources', 'extra-unlisted.txt'),
            'attacker-undeclared-nested-payload',
            'utf8',
          );
          expect(() => validateWindowsInstallPayload(extraNestedPayload)).toThrow(
            /undeclared file[\s\S]*resources\/extra-unlisted\.txt/i,
          );
          const extraNestedUpgradeRes = runner.runPayload(extraNestedPayload, f1InstallDir);
          expect(extraNestedUpgradeRes.status).not.toBe(0);
          expect(`${extraNestedUpgradeRes.stderr}\n${extraNestedUpgradeRes.stdout}`).toMatch(
            /undeclared[\s\S]*resources\/extra-unlisted\.txt/i,
          );
          expect(snapshotDirectoryDigests(f1InstallDir)).toEqual(expectedPriorSnapshot);
          expect(readdirSync(f1InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // (1c) Undeclared empty directory `extra-empty-dir/`
          const extraEmptyDirPayload = runner.makePayload(`extra-emptydir-${runner.kind}`);
          mkdirSync(join(extraEmptyDirPayload, 'extra-empty-dir'), { recursive: true });
          expect(() => validateWindowsInstallPayload(extraEmptyDirPayload)).toThrow(
            /undeclared directory[\s\S]*extra-empty-dir/i,
          );
          const extraEmptyDirUpgradeRes = runner.runPayload(extraEmptyDirPayload, f1InstallDir);
          expect(extraEmptyDirUpgradeRes.status).not.toBe(0);
          expect(`${extraEmptyDirUpgradeRes.stderr}\n${extraEmptyDirUpgradeRes.stdout}`).toMatch(
            /undeclared[\s\S]*extra-empty-dir/i,
          );
          expect(readFileSync(join(f1InstallDir, 'extra-empty-dir', 'keep.txt'), 'utf8')).toBe(
            'precious-user-folder-must-not-be-backed-up-or-retired',
          );
          expect(snapshotDirectoryDigests(f1InstallDir)).toEqual(expectedPriorSnapshot);
          expect(readdirSync(f1InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // Valid v1.1.4 upgrade then succeeds while leaving user `extra-unlisted.txt` and
          // `extra-empty-dir/keep.txt` untouched!
          const validAfterF1Res = runner.runValid(f1InstallDir);
          expect(validAfterF1Res.status, validAfterF1Res.stderr || validAfterF1Res.stdout).toBe(0);
          expect(
            JSON.parse(readFileSync(join(f1InstallDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');
          expect(readFileSync(join(f1InstallDir, 'extra-unlisted.txt'), 'utf8')).toBe(
            'precious-user-file-at-root-must-not-be-replaced',
          );
          expect(readFileSync(join(f1InstallDir, 'extra-empty-dir', 'keep.txt'), 'utf8')).toBe(
            'precious-user-folder-must-not-be-backed-up-or-retired',
          );
          expect(readdirSync(f1InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // =========================================================================
          // Round 5 Finding #6:
          // Holding a real Windows `FileShare.None` lock on
          // `<installDir>\.joy-upgrade-journal.json.tmp-<32hex>` during `"committed"`
          // retirement (both live end-of-swap retirement and `"committed"` recovery)
          // causes retirement to fail while preserving `"phase": "committed"`
          // `.joy-upgrade-journal.json` on disk; releasing the lock allows retry to
          // delete `.joy-upgrade-journal.json.tmp-<32hex>` and `.joy-upgrade-journal.json`!
          // =========================================================================
          const f6InstallDir = join(scratch, `r5-f6-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r5-f6-v112-${runner.kind}`), '1.1.2'),
            f6InstallDir,
            { recursive: true },
          );
          const tempTok = createHash('md5').update(`r5-f6-tmp-${runner.kind}`).digest('hex');
          const lockedTempJournalPath = join(
            f6InstallDir,
            `.joy-upgrade-journal.json.tmp-${tempTok}`,
          );
          const committedJournalPath = join(f6InstallDir, '.joy-upgrade-journal.json');
          writeFileSync(lockedTempJournalPath, '{"partial":true}\n', 'utf8');

          const releaseTempJournalLock = await acquireExclusiveWindowsFileLock(
            lockedTempJournalPath,
            baseEnv,
          );
          try {
            // (6a) Live forward upgrade commits v1.1.4, hits locked `.joy-upgrade-journal.json.tmp-<32hex>`
            // during retirement, fails closed, and keeps `"phase": "committed"` journal on disk!
            const liveTempLockRes = runner.runValid(f6InstallDir);
            expect(liveTempLockRes.status).not.toBe(0);
            expect(
              JSON.parse(
                readFileSync(join(f6InstallDir, 'resources', 'app', 'package.json'), 'utf8'),
              ).version,
            ).toBe('1.1.4');
            expect(existsSync(lockedTempJournalPath)).toBe(true);
            expect(existsSync(committedJournalPath)).toBe(true);
            expect(JSON.parse(readFileSync(committedJournalPath, 'utf8')).phase).toBe('committed');

            // (6b) Retry during `"committed"` recovery while `.joy-upgrade-journal.json.tmp-<32hex>` is
            // STILL locked ALSO fails retirement and preserves `"phase": "committed"` journal!
            const recoveryTempLockRes = runner.runValid(f6InstallDir);
            expect(recoveryTempLockRes.status).not.toBe(0);
            expect(existsSync(lockedTempJournalPath)).toBe(true);
            expect(existsSync(committedJournalPath)).toBe(true);
            expect(JSON.parse(readFileSync(committedJournalPath, 'utf8')).phase).toBe('committed');
          } finally {
            await releaseTempJournalLock();
          }

          // (6c) Once unlocked, retry retires `.joy-upgrade-journal.json.tmp-<32hex>` and
          // `.joy-upgrade-journal.json` cleanly!
          const unlockedRetireRes = runner.runValid(f6InstallDir);
          expect(
            unlockedRetireRes.status,
            unlockedRetireRes.stderr || unlockedRetireRes.stdout,
          ).toBe(0);
          expect(existsSync(lockedTempJournalPath)).toBe(false);
          expect(existsSync(committedJournalPath)).toBe(false);
          expect(readdirSync(f6InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 6 installer findings #5, #6, and #7 across validateWindowsInstallPayload, Setup-JoyMedia.ps1, and Setup.cs: nested directory prefix closure, forward managed reparse preflight, and non-recursive journal-temp sweep',
    () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round6-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `r6-ps1-src-${label}`);
          cpSync(createDisposableWindowsPayload(join(scratch, `r6-raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round6Harness.cs');
        const harnessExe = join(scratch, 'Round6Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round6Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string dir in Directory.GetDirectories(root, "*", SearchOption.AllDirectories)) {
        if (Directory.GetFileSystemEntries(dir).Length == 0) {
          string relDir = dir.Substring(root.Length).Replace('\\\\', '/').TrimEnd('/') + "/";
          zip.CreateEntry("joy-media-win32-x64/" + relDir);
        }
      }
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round6Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const validPs1Source = makePs1Source('valid');
        const validCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'r6-cs-valid'),
          '1.1.4',
        );

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (label: string, version = '1.1.4') => makePs1Source(label, version),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
            runValid: (target: string) => runPs1(validPs1Source, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (label: string, version = '1.1.4') =>
              createDisposableWindowsPayload(join(scratch, `r6-cs-${label}`), version),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
            runValid: (target: string) => runCs(validCsPayloadDir, target),
          },
        ]) {
          // =========================================================================
          // Round 6 Finding #5:
          // Undeclared nested empty directories (`resources/extra-empty-dir` and
          // `resources/app/extra-empty-dir`) are rejected fail-closed across
          // `validateWindowsInstallPayload`, `Setup-JoyMedia.ps1`, and `Setup.cs`!
          // =========================================================================
          const f5InstallDir = join(scratch, `r6-f5-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r6-f5-v112-${runner.kind}`), '1.1.2'),
            f5InstallDir,
            { recursive: true },
          );
          const f5PriorSnapshot = snapshotDirectoryDigests(f5InstallDir);

          const nestedEmptyDirPayload = runner.makePayload(`nested-empty-${runner.kind}`);
          mkdirSync(join(nestedEmptyDirPayload, 'resources', 'extra-empty-dir'), {
            recursive: true,
          });
          expect(() => validateWindowsInstallPayload(nestedEmptyDirPayload)).toThrow(
            /undeclared directory[\s\S]*resources\/extra-empty-dir/i,
          );
          const nestedEmptyUpgradeRes = runner.runPayload(nestedEmptyDirPayload, f5InstallDir);
          expect(nestedEmptyUpgradeRes.status).not.toBe(0);
          expect(`${nestedEmptyUpgradeRes.stderr}\n${nestedEmptyUpgradeRes.stdout}`).toMatch(
            /undeclared directory[\s\S]*resources\/extra-empty-dir/i,
          );
          expect(snapshotDirectoryDigests(f5InstallDir)).toEqual(f5PriorSnapshot);
          expect(existsSync(join(f5InstallDir, 'resources', 'extra-empty-dir'))).toBe(false);
          expect(readdirSync(f5InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          const f5FreshDir = join(scratch, `r6-f5-fresh-${runner.kind}`);
          const nestedEmptyFreshRes = runner.runPayload(nestedEmptyDirPayload, f5FreshDir);
          expect(nestedEmptyFreshRes.status).not.toBe(0);
          expect(`${nestedEmptyFreshRes.stderr}\n${nestedEmptyFreshRes.stdout}`).toMatch(
            /undeclared directory[\s\S]*resources\/extra-empty-dir/i,
          );
          expect(existsSync(join(f5FreshDir, 'resources', 'extra-empty-dir'))).toBe(false);
          expect(existsSync(join(f5FreshDir, '.joy-upgrade-journal.json'))).toBe(false);

          const deepEmptyDirPayload = runner.makePayload(`deep-empty-${runner.kind}`);
          mkdirSync(join(deepEmptyDirPayload, 'resources', 'app', 'extra-empty-dir'), {
            recursive: true,
          });
          expect(() => validateWindowsInstallPayload(deepEmptyDirPayload)).toThrow(
            /undeclared directory[\s\S]*resources\/app\/extra-empty-dir/i,
          );
          const deepEmptyUpgradeRes = runner.runPayload(deepEmptyDirPayload, f5InstallDir);
          expect(deepEmptyUpgradeRes.status).not.toBe(0);
          expect(`${deepEmptyUpgradeRes.stderr}\n${deepEmptyUpgradeRes.stdout}`).toMatch(
            /undeclared directory[\s\S]*resources\/app\/extra-empty-dir/i,
          );
          expect(snapshotDirectoryDigests(f5InstallDir)).toEqual(f5PriorSnapshot);
          expect(existsSync(join(f5InstallDir, 'resources', 'app', 'extra-empty-dir'))).toBe(false);
          expect(readdirSync(f5InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // =========================================================================
          // Round 6 Finding #6:
          // Pre-existing managed junction at `<installDir>\locales` AND nested junction
          // `<installDir>\resources\nested-junction` are rejected fail-closed on the
          // forward path BEFORE writing `"phase": "swapping"` or moving any live entry!
          // =========================================================================
          const f6TopInstallDir = join(scratch, `r6-f6-top-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r6-f6-top-v112-${runner.kind}`), '1.1.2'),
            f6TopInstallDir,
            { recursive: true },
          );
          const externalLocalesTarget = join(scratch, `r6-f6-ext-locales-${runner.kind}`);
          mkdirSync(externalLocalesTarget, { recursive: true });
          writeFileSync(join(externalLocalesTarget, 'en-US.pak'), 'linked-locale-pak', 'utf8');
          rmSync(join(f6TopInstallDir, 'locales'), { recursive: true, force: true });
          symlinkSync(externalLocalesTarget, join(f6TopInstallDir, 'locales'), 'junction');

          const topJunctionRes = runner.runValid(f6TopInstallDir);
          expect(topJunctionRes.status).not.toBe(0);
          expect(`${topJunctionRes.stderr}\n${topJunctionRes.stdout}`).toMatch(
            /symlink or junction/i,
          );
          expect(lstatSync(join(f6TopInstallDir, 'locales')).isSymbolicLink()).toBe(true);
          expect(readFileSync(join(externalLocalesTarget, 'en-US.pak'), 'utf8')).toBe(
            'linked-locale-pak',
          );
          expect(
            JSON.parse(
              readFileSync(join(f6TopInstallDir, 'resources', 'app', 'package.json'), 'utf8'),
            ).version,
          ).toBe('1.1.2');
          expect(existsSync(join(f6TopInstallDir, '.joy-upgrade-journal.json'))).toBe(false);
          expect(readdirSync(f6TopInstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );

          const f6NestedInstallDir = join(scratch, `r6-f6-nested-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(
              join(scratch, `r6-f6-nested-v112-${runner.kind}`),
              '1.1.2',
            ),
            f6NestedInstallDir,
            { recursive: true },
          );
          const externalNestedTarget = join(scratch, `r6-f6-ext-nested-${runner.kind}`);
          mkdirSync(externalNestedTarget, { recursive: true });
          writeFileSync(join(externalNestedTarget, 'keep.txt'), 'nested-junction-data', 'utf8');
          const nestedJunctionPath = join(f6NestedInstallDir, 'resources', 'nested-junction');
          symlinkSync(externalNestedTarget, nestedJunctionPath, 'junction');

          const nestedJunctionRes = runner.runValid(f6NestedInstallDir);
          expect(nestedJunctionRes.status).not.toBe(0);
          expect(`${nestedJunctionRes.stderr}\n${nestedJunctionRes.stdout}`).toMatch(
            /symlink or junction/i,
          );
          expect(lstatSync(nestedJunctionPath).isSymbolicLink()).toBe(true);
          expect(readFileSync(join(externalNestedTarget, 'keep.txt'), 'utf8')).toBe(
            'nested-junction-data',
          );
          expect(
            JSON.parse(
              readFileSync(join(f6NestedInstallDir, 'resources', 'app', 'package.json'), 'utf8'),
            ).version,
          ).toBe('1.1.2');
          expect(existsSync(join(f6NestedInstallDir, '.joy-upgrade-journal.json'))).toBe(false);
          expect(
            readdirSync(f6NestedInstallDir).filter((n) => n.startsWith('.joy-upgrade')),
          ).toEqual([]);

          // Removing the nested junction allows the forward upgrade to succeed cleanly!
          rmSync(nestedJunctionPath, { recursive: true, force: true });
          const cleanAfterNestedRes = runner.runValid(f6NestedInstallDir);
          expect(
            cleanAfterNestedRes.status,
            cleanAfterNestedRes.stderr || cleanAfterNestedRes.stdout,
          ).toBe(0);
          expect(
            JSON.parse(
              readFileSync(join(f6NestedInstallDir, 'resources', 'app', 'package.json'), 'utf8'),
            ).version,
          ).toBe('1.1.4');
          expect(readFileSync(join(externalNestedTarget, 'keep.txt'), 'utf8')).toBe(
            'nested-junction-data',
          );
          expect(
            readdirSync(f6NestedInstallDir).filter((n) => n.startsWith('.joy-upgrade')),
          ).toEqual([]);

          // =========================================================================
          // Round 6 Finding #7:
          // An unexpected directory at `.joy-upgrade-journal.json.tmp-0123456789abcdef0123456789abcdef`
          // containing `precious.txt` is NEVER recursively deleted during pre-sweep or
          // `"committed"` retirement, blocks retirement while preserving `"phase": "committed"`
          // `.joy-upgrade-journal.json`, and once removed by the operator, retry retires
          // `.joy-upgrade-journal.json` cleanly!
          // =========================================================================
          const f7InstallDir = join(scratch, `r6-f7-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r6-f7-v112-${runner.kind}`), '1.1.2'),
            f7InstallDir,
            { recursive: true },
          );
          const unexpectedTempDirPath = join(
            f7InstallDir,
            '.joy-upgrade-journal.json.tmp-0123456789abcdef0123456789abcdef',
          );
          const preciousFilePath = join(unexpectedTempDirPath, 'precious.txt');
          mkdirSync(unexpectedTempDirPath, { recursive: true });
          writeFileSync(
            preciousFilePath,
            'precious-operator-data-inside-unexpected-temp-dir',
            'utf8',
          );
          const f7JournalPath = join(f7InstallDir, '.joy-upgrade-journal.json');

          // (7a) Preflight refuses to start an upgrade when an unexpected directory exists at
          // `.joy-upgrade-journal.json.tmp-<32hex>`, preserving `precious.txt` and v1.1.2 untouched!
          const liveTempDirRes = runner.runValid(f7InstallDir);
          expect(liveTempDirRes.status).not.toBe(0);
          expect(`${liveTempDirRes.stderr}\n${liveTempDirRes.stdout}`).toMatch(
            /unexpected\s+directory\s+or\s+reparse\s+point\s+at\s+journal\s+temp\s+path/i,
          );
          expect(
            JSON.parse(readFileSync(join(f7InstallDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.2');
          expect(readFileSync(preciousFilePath, 'utf8')).toBe(
            'precious-operator-data-inside-unexpected-temp-dir',
          );
          expect(existsSync(f7JournalPath)).toBe(false);

          // Now commit v1.1.4 cleanly, then simulate `"phase": "committed"` retirement encountering
          // an unexpected directory at `.joy-upgrade-journal.json.tmp-<32hex>`:
          rmSync(unexpectedTempDirPath, { recursive: true, force: true });
          const commitV114Res = runner.runValid(f7InstallDir);
          expect(commitV114Res.status, commitV114Res.stderr || commitV114Res.stdout).toBe(0);
          expect(
            JSON.parse(readFileSync(join(f7InstallDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');

          const f7Token = '0123456789abcdef0123456789abcdef';
          mkdirSync(unexpectedTempDirPath, { recursive: true });
          writeFileSync(
            preciousFilePath,
            'precious-operator-data-inside-unexpected-temp-dir',
            'utf8',
          );
          writeFileSync(
            f7JournalPath,
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'upgrade',
                phase: 'committed',
                token: f7Token,
                stageDir: `.joy-upgrade-stage-${f7Token}`,
                backupDir: `.joy-upgrade-backup-${f7Token}`,
                stageEntries: ['bin', 'joy-media.exe', 'resources', 'uninstall.cmd'],
                stageDigests: {
                  bin: `dir:${'a'.repeat(64)}`,
                  'joy-media.exe': `file:19:${'b'.repeat(64)}`,
                  resources: `dir:${'c'.repeat(64)}`,
                  'uninstall.cmd': `file:33:${'d'.repeat(64)}`,
                },
                replaceNames: [
                  'resources',
                  'bin',
                  'locales',
                  'uninstall.cmd',
                  'joy.cmd',
                  'joy-media.cmd',
                  'joy-media.exe',
                ],
                preExistingNames: ['resources', 'bin', 'joy-media.exe'],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );

          // (7b) `"committed"` recovery retry while unexpected directory still exists ALSO
          // preserves `precious.txt` and `"phase": "committed"` journal!
          const recoveryTempDirRes = runner.runValid(f7InstallDir);
          expect(recoveryTempDirRes.status).not.toBe(0);
          expect(`${recoveryTempDirRes.stderr}\n${recoveryTempDirRes.stdout}`).toMatch(
            /unexpected\s+directory\s+or\s+reparse\s+point\s+at\s+journal\s+temp\s+path/i,
          );
          expect(readFileSync(preciousFilePath, 'utf8')).toBe(
            'precious-operator-data-inside-unexpected-temp-dir',
          );
          expect(existsSync(f7JournalPath)).toBe(true);
          expect(JSON.parse(readFileSync(f7JournalPath, 'utf8')).phase).toBe('committed');

          // (7c) Operator removes the unexpected directory; retry retires `.joy-upgrade-journal.json` cleanly!
          rmSync(unexpectedTempDirPath, { recursive: true, force: true });
          const retiredAfterOperatorCleanupRes = runner.runValid(f7InstallDir);
          expect(
            retiredAfterOperatorCleanupRes.status,
            retiredAfterOperatorCleanupRes.stderr || retiredAfterOperatorCleanupRes.stdout,
          ).toBe(0);
          expect(existsSync(f7JournalPath)).toBe(false);
          expect(readdirSync(f7InstallDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 7 findings #1 and #2 across staged test-output pruning, hostInventory + validateWindowsInstallPayload, Setup-JoyMedia.ps1, and Setup.cs',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
      const lifecycleMod = (await import(
        pathToFileURL(join(desktopDir, 'scripts', 'isolated-install-lifecycle.mjs')).href
      )) as {
        pruneEmptyDirectories: (rootDir: string) => number;
      };
      const hostInventoryMod = (await import(
        pathToFileURL(join(desktopDir, 'scripts', 'host-inventory.mjs')).href
      )) as {
        hostInventory: (
          root: string,
          options: {
            platform: string;
            productVersion: string;
            nodeVersion: string;
            electronVersion: Record<string, string>;
            provenance: Record<string, string>;
          },
        ) => Promise<Record<string, unknown>>;
      };

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round7-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const isolatedSetup = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));
        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `r7-ps1-src-${label}`);
          cpSync(createDisposableWindowsPayload(join(scratch, `r7-raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round7Harness.cs');
        const harnessExe = join(scratch, 'Round7Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round7Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string dir in Directory.GetDirectories(root, "*", SearchOption.AllDirectories)) {
        if (Directory.GetFileSystemEntries(dir).Length == 0) {
          string relDir = dir.Substring(root.Length).Replace('\\\\', '/').TrimEnd('/') + "/";
          zip.CreateEntry("joy-media-win32-x64/" + relDir);
        }
      }
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round7Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        // =========================================================================
        // Round 7 Finding #1:
        // Exercise the exact `package-release.mjs` `dist` test-file filter on a
        // `dist/` tree whose `packaging/` directory contains ONLY `.test.js`,
        // `.test.d.ts`, and `.test.js.map` files alongside real `main/electron-entry.js`
        // and `preload/preload.cjs`, then verify `pruneEmptyDirectories` + `hostInventory`
        // removes `dist/packaging/` without traversing symlinks and all 3 validators
        // (`validateWindowsInstallPayload`, `Setup-JoyMedia.ps1`, and `Setup.cs`) accept it!
        // =========================================================================
        const symlinkSafetyRoot = join(scratch, 'r7-prune-symlink-safety');
        const externalEmptyTarget = join(scratch, 'r7-prune-external-empty');
        mkdirSync(join(symlinkSafetyRoot, 'real-empty', 'nested'), { recursive: true });
        mkdirSync(externalEmptyTarget, { recursive: true });
        symlinkSync(externalEmptyTarget, join(symlinkSafetyRoot, 'linked-empty'), 'junction');
        expect(lifecycleMod.pruneEmptyDirectories(symlinkSafetyRoot)).toBe(2);
        expect(existsSync(join(symlinkSafetyRoot, 'real-empty'))).toBe(false);
        expect(lstatSync(join(symlinkSafetyRoot, 'linked-empty')).isSymbolicLink()).toBe(true);
        expect(existsSync(externalEmptyTarget)).toBe(true);

        const simulatedDesktopDist = join(scratch, 'r7-simulated-desktop-dist');
        mkdirSync(join(simulatedDesktopDist, 'main'), { recursive: true });
        mkdirSync(join(simulatedDesktopDist, 'preload'), { recursive: true });
        mkdirSync(join(simulatedDesktopDist, 'packaging', 'nested'), { recursive: true });
        writeFileSync(
          join(simulatedDesktopDist, 'main', 'electron-entry.js'),
          'export const mainReady = true;\n',
          'utf8',
        );
        writeFileSync(
          join(simulatedDesktopDist, 'preload', 'preload.cjs'),
          'module.exports = { preloadReady: true };\n',
          'utf8',
        );
        writeFileSync(
          join(simulatedDesktopDist, 'packaging', 'workspace-staging.test.js'),
          'export {};\n',
          'utf8',
        );
        writeFileSync(
          join(simulatedDesktopDist, 'packaging', 'workspace-staging.test.d.ts'),
          'export {};\n',
          'utf8',
        );
        writeFileSync(
          join(simulatedDesktopDist, 'packaging', 'workspace-staging.test.js.map'),
          '{"version":3}\n',
          'utf8',
        );
        writeFileSync(
          join(simulatedDesktopDist, 'packaging', 'nested', 'deep.test.js'),
          'export {};\n',
          'utf8',
        );

        const stagedStandalone = createDisposableWindowsPayload(
          join(scratch, 'r7-staged-standalone'),
          '1.1.4',
        );
        const stagedAppDist = join(stagedStandalone, 'resources', 'app', 'dist');
        rmSync(stagedAppDist, { recursive: true, force: true });
        mkdirSync(stagedAppDist, { recursive: true });

        const releaseTestFilter = (source: string) =>
          !/\.test\.(js|d\.ts)(\.map)?$/.test(source.replaceAll('\\', '/'));
        for (const entryName of readdirSync(simulatedDesktopDist)) {
          cpSync(join(simulatedDesktopDist, entryName), join(stagedAppDist, entryName), {
            recursive: true,
            filter: releaseTestFilter,
          });
        }
        writeFileSync(join(stagedStandalone, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
        writeFileSync(join(stagedStandalone, 'install.cmd'), '@echo off\r\n', 'utf8');
        writeFileSync(join(stagedStandalone, 'uninstall.cmd'), '@echo off\r\n', 'utf8');

        // Before pruning, `fs.cp` leaves empty `resources/app/dist/packaging(/nested)` which
        // `hostInventory` omits and `validateWindowsInstallPayload` rejects!
        expect(existsSync(join(stagedAppDist, 'packaging'))).toBe(true);
        const buildInventoryOptions = {
          platform: 'windows-x64',
          productVersion: '1.1.4',
          nodeVersion: process.version,
          electronVersion: {
            electron: '44.3.0',
            chrome: '136.0.0.0',
            node: '22.14.0',
            platform: 'win32',
            arch: 'x64',
          },
          provenance: {
            sourceCommit: 'a'.repeat(40),
            sourceTree: 'b'.repeat(40),
            lockSha256: 'c'.repeat(64),
            builderNodeSha256: 'd'.repeat(64),
            electronInputSha256: 'e'.repeat(64),
            workerInputSha256: 'f'.repeat(64),
            verification: 'test-fixture',
          },
        };
        const unprunedMetadata = await hostInventoryMod.hostInventory(
          stagedStandalone,
          buildInventoryOptions,
        );
        writeFileSync(
          join(stagedStandalone, 'host-capabilities.json'),
          `${JSON.stringify(unprunedMetadata, null, 2)}\n`,
          'utf8',
        );
        expect(() => validateWindowsInstallPayload(stagedStandalone)).toThrow(
          /undeclared directory[\s\S]*resources\/app\/dist\/packaging/i,
        );

        // Pruning removes `resources/app/dist/packaging/nested` and `resources/app/dist/packaging`,
        // preserves runtime `main` + `preload`, and all 3 validators accept the staged bundle!
        expect(lifecycleMod.pruneEmptyDirectories(stagedAppDist)).toBe(2);
        expect(lifecycleMod.pruneEmptyDirectories(stagedStandalone)).toBe(0);
        expect(existsSync(join(stagedAppDist, 'packaging'))).toBe(false);
        expect(existsSync(join(stagedAppDist, 'main', 'electron-entry.js'))).toBe(true);
        expect(existsSync(join(stagedAppDist, 'preload', 'preload.cjs'))).toBe(true);

        const prunedMetadata = await hostInventoryMod.hostInventory(
          stagedStandalone,
          buildInventoryOptions,
        );
        writeFileSync(
          join(stagedStandalone, 'host-capabilities.json'),
          `${JSON.stringify(prunedMetadata, null, 2)}\n`,
          'utf8',
        );
        expect(validateWindowsInstallPayload(stagedStandalone).version).toBe('1.1.4');

        const f1Ps1Target = join(scratch, 'r7-f1-ps1-target');
        const f1Ps1Res = runPs1(stagedStandalone, f1Ps1Target);
        expect(f1Ps1Res.status, f1Ps1Res.stderr || f1Ps1Res.stdout).toBe(0);
        expect(existsSync(join(f1Ps1Target, 'resources', 'app', 'dist', 'packaging'))).toBe(false);

        const stagedCsPayload = join(scratch, 'r7-staged-cs-payload');
        cpSync(stagedStandalone, stagedCsPayload, { recursive: true });
        for (const rootScript of ['Setup-JoyMedia.ps1', 'install.cmd']) {
          rmSync(join(stagedCsPayload, rootScript), { force: true });
        }
        const prunedCsMetadata = await hostInventoryMod.hostInventory(
          stagedCsPayload,
          buildInventoryOptions,
        );
        writeFileSync(
          join(stagedCsPayload, 'host-capabilities.json'),
          `${JSON.stringify(prunedCsMetadata, null, 2)}\n`,
          'utf8',
        );
        expect(validateWindowsInstallPayload(stagedCsPayload).version).toBe('1.1.4');

        const f1CsTarget = join(scratch, 'r7-f1-cs-target');
        const f1CsRes = runCs(stagedCsPayload, f1CsTarget);
        expect(f1CsRes.status, f1CsRes.stderr || f1CsRes.stdout).toBe(0);
        expect(existsSync(join(f1CsTarget, 'resources', 'app', 'dist', 'packaging'))).toBe(false);

        // =========================================================================
        // Round 7 Finding #2:
        // On a fresh first-install retry where `.joy-upgrade-stage-<oldtoken>\locked.bin`
        // is held open with a real Windows `FileShare.None` lock, BOTH `Setup-JoyMedia.ps1`
        // and `Setup.cs` fail closed BEFORE writing any `"staging"` or `"swapping"` journal,
        // and once unlocked, the next ordinary retry sweeps `.joy-upgrade-stage-<oldtoken>`
        // and completes the fresh install 100% cleanly!
        // =========================================================================
        const validPs1Source = makePs1Source('valid');
        const validCsPayloadDir = createDisposableWindowsPayload(
          join(scratch, 'r7-cs-valid'),
          '1.1.4',
        );

        for (const runner of [
          {
            kind: 'ps1' as const,
            runValid: (target: string) => runPs1(validPs1Source, target),
          },
          {
            kind: 'cs' as const,
            runValid: (target: string) => runCs(validCsPayloadDir, target),
          },
        ]) {
          // (2a) Pre-journal transient state with FileShare.None-locked `.joy-upgrade-stage-<oldtoken>\locked.bin`
          const f2PreJournalDir = join(scratch, `r7-f2-prejournal-${runner.kind}`);
          const oldTokenA = createHash('md5').update(`r7-f2a-${runner.kind}`).digest('hex');
          const oldStageDirA = join(f2PreJournalDir, `.joy-upgrade-stage-${oldTokenA}`);
          const oldBackupDirA = join(f2PreJournalDir, `.joy-upgrade-backup-${oldTokenA}`);
          const lockedBinA = join(oldStageDirA, 'locked.bin');
          mkdirSync(oldStageDirA, { recursive: true });
          mkdirSync(oldBackupDirA, { recursive: true });
          writeFileSync(join(f2PreJournalDir, '.joy-upgrade.lock'), '', 'utf8');
          writeFileSync(lockedBinA, 'locked-stale-stage-payload', 'utf8');

          const releaseStageLockA = await acquireExclusiveWindowsFileLock(lockedBinA, baseEnv);
          try {
            const lockedRetryRes = runner.runValid(f2PreJournalDir);
            expect(lockedRetryRes.status).not.toBe(0);
            expect(existsSync(join(f2PreJournalDir, '.joy-upgrade-journal.json'))).toBe(false);
            expect(existsSync(join(f2PreJournalDir, 'joy-media.exe'))).toBe(false);
            expect(existsSync(lockedBinA)).toBe(true);
            expect(
              readdirSync(f2PreJournalDir).filter((n) => n.startsWith('.joy-upgrade-stage-')),
            ).toEqual([`.joy-upgrade-stage-${oldTokenA}`]);
          } finally {
            await releaseStageLockA();
          }

          const unlockedRetryRes = runner.runValid(f2PreJournalDir);
          expect(unlockedRetryRes.status, unlockedRetryRes.stderr || unlockedRetryRes.stdout).toBe(
            0,
          );
          expect(existsSync(oldStageDirA)).toBe(false);
          expect(existsSync(join(f2PreJournalDir, 'joy-media.exe'))).toBe(true);
          expect(
            JSON.parse(
              readFileSync(join(f2PreJournalDir, 'resources', 'app', 'package.json'), 'utf8'),
            ).version,
          ).toBe('1.1.4');
          expect(readdirSync(f2PreJournalDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual(
            [],
          );

          // (2b) Interrupted `"mode": "fresh", "phase": "staging"` journal with FileShare.None-locked
          // `.joy-upgrade-stage-<oldtoken>\locked.bin` (two consecutive retries while locked, then unlock)
          const f2StagingDir = join(scratch, `r7-f2-staging-${runner.kind}`);
          const oldTokenB = createHash('md5').update(`r7-f2b-${runner.kind}`).digest('hex');
          const oldStageDirB = join(f2StagingDir, `.joy-upgrade-stage-${oldTokenB}`);
          const lockedBinB = join(oldStageDirB, 'locked.bin');
          mkdirSync(oldStageDirB, { recursive: true });
          writeFileSync(lockedBinB, 'locked-during-fresh-staging', 'utf8');
          writeFileSync(
            join(f2StagingDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'fresh',
                phase: 'staging',
                token: oldTokenB,
                stageDir: `.joy-upgrade-stage-${oldTokenB}`,
                backupDir: `.joy-upgrade-backup-${oldTokenB}`,
                stageEntries: [],
                stageDigests: {},
                replaceNames: [],
                preExistingNames: [],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );

          const releaseStageLockB = await acquireExclusiveWindowsFileLock(lockedBinB, baseEnv);
          try {
            const lockedFirstRes = runner.runValid(f2StagingDir);
            expect(lockedFirstRes.status).not.toBe(0);
            expect(existsSync(join(f2StagingDir, '.joy-upgrade-journal.json'))).toBe(false);
            expect(existsSync(join(f2StagingDir, 'joy-media.exe'))).toBe(false);
            expect(
              readdirSync(f2StagingDir).filter((n) => n.startsWith('.joy-upgrade-stage-')),
            ).toEqual([`.joy-upgrade-stage-${oldTokenB}`]);

            const lockedSecondRes = runner.runValid(f2StagingDir);
            expect(lockedSecondRes.status).not.toBe(0);
            expect(existsSync(join(f2StagingDir, '.joy-upgrade-journal.json'))).toBe(false);
            expect(existsSync(join(f2StagingDir, 'joy-media.exe'))).toBe(false);
            expect(
              readdirSync(f2StagingDir).filter((n) => n.startsWith('.joy-upgrade-stage-')),
            ).toEqual([`.joy-upgrade-stage-${oldTokenB}`]);
          } finally {
            await releaseStageLockB();
          }

          const unlockedAfterStagingRes = runner.runValid(f2StagingDir);
          expect(
            unlockedAfterStagingRes.status,
            unlockedAfterStagingRes.stderr || unlockedAfterStagingRes.stdout,
          ).toBe(0);
          expect(existsSync(oldStageDirB)).toBe(false);
          expect(existsSync(join(f2StagingDir, 'joy-media.exe'))).toBe(true);
          expect(
            JSON.parse(readFileSync(join(f2StagingDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');
          expect(readdirSync(f2StagingDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 8 installer findings #1, #2, and #8 across Setup-JoyMedia.ps1, Setup.cs, and validateWindowsInstallPayload: preflight/recovery control-entry parity, multi-signal positive JOY evidence, and staged uninstall.cmd matching UninstallString',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);
      expect(WINDOWS_INSTALL_REQUIRED_FILES).toContain('uninstall.cmd');
      expect(WINDOWS_INSTALL_REQUIRED_FILES).toHaveLength(23);

      const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
      const lifecycleMod = (await import(
        pathToFileURL(join(desktopDir, 'scripts', 'isolated-install-lifecycle.mjs')).href
      )) as {
        buildUninstallCmd: () => string;
      };
      const generatedUninstallCmd = lifecycleMod.buildUninstallCmd();
      const scratch = mkdtempSync(join(tmpdir(), 'joy-round8-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };

        const rawSetupPs1 = buildSetupJoyMediaPs1('1.1.4');
        const integrationStart = rawSetupPs1.indexOf('# Create Shortcuts');
        const integrationEnd = rawSetupPs1.indexOf(
          'Write-Host "JOY Media successfully installed!"',
          integrationStart,
        );
        expect(integrationStart).toBeGreaterThan(0);
        expect(integrationEnd).toBeGreaterThan(integrationStart);
        const integrationBlock = rawSetupPs1.slice(integrationStart, integrationEnd);
        expect(integrationBlock).toMatch(
          /\$uninstallerCmd\s*=\s*Join-Path\s+\$resolvedInstall\s+"uninstall\.cmd"/,
        );
        expect(integrationBlock).toMatch(
          /Set-ItemProperty\s+-Path\s+\$uninstallKey\s+-Name\s+"UninstallString"\s+-Value\s+\('"'\s*\+\s*\$uninstallerCmd\s*\+\s*'"'\)\s+-Force/,
        );

        const isolatedSetupWithReceipt =
          rawSetupPs1.slice(0, integrationStart) +
          '# Capture computed UninstallString target without modifying host shortcuts/PATH/HKCU.\r\n' +
          '[System.IO.Directory]::CreateDirectory($env:LOCALAPPDATA) | Out-Null\r\n' +
          '[System.IO.File]::WriteAllText((Join-Path $env:LOCALAPPDATA "round8-uninstall-string.txt"), (\'"\' + $uninstallerCmd + \'"\'))\r\n' +
          rawSetupPs1.slice(integrationEnd);
        expect(isolatedSetupWithReceipt).not.toMatch(
          /WScript\.Shell|SetEnvironmentVariable|GetEnvironmentVariable\("Path"|Set-ItemProperty/i,
        );

        const makeRealUninstallerPayload = (rawDir: string, version = '1.1.4') => {
          const payloadDir = createDisposableWindowsPayload(rawDir, version);
          writeFileSync(join(payloadDir, 'uninstall.cmd'), generatedUninstallCmd, 'utf8');
          writeHostCapabilitiesManifest(payloadDir, version);
          return payloadDir;
        };

        const makePs1Source = (label: string, version = '1.1.4') => {
          const dir = join(scratch, `r8-ps1-src-${label}`);
          cpSync(makeRealUninstallerPayload(join(scratch, `r8-raw-${label}`), version), dir, {
            recursive: true,
          });
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetupWithReceipt, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round8Harness.cs');
        const harnessExe = join(scratch, 'Round8Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round8Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string dir in Directory.GetDirectories(root, "*", SearchOption.AllDirectories)) {
        if (Directory.GetFileSystemEntries(dir).Length == 0) {
          string relDir = dir.Substring(root.Length).Replace('\\\\', '/').TrimEnd('/') + "/";
          zip.CreateEntry("joy-media-win32-x64/" + relDir);
        }
      }
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    if (args[0] == "list-required") {
      foreach (string req in InstallerEngine.RequiredPayloadFiles) {
        Console.Out.WriteLine(req);
      }
      return 0;
    }
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round8Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const listReqRes = spawnSync(harnessExe, ['list-required'], {
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        });
        expect(listReqRes.status).toBe(0);
        expect(listReqRes.stdout.trim().split(/\r?\n/)).toEqual([
          ...WINDOWS_INSTALL_REQUIRED_FILES,
        ]);

        const validPs1Source = makePs1Source('valid');
        const validCsPayloadDir = makeRealUninstallerPayload(join(scratch, 'r8-cs-valid'), '1.1.4');
        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (label: string, version = '1.1.4') => makePs1Source(label, version),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
            runValid: (target: string) => runPs1(validPs1Source, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (label: string, version = '1.1.4') =>
              createDisposableWindowsPayload(join(scratch, `r8-cs-${label}`), version),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
            runValid: (target: string) => runCs(validCsPayloadDir, target),
          },
        ]) {
          // =========================================================================
          // Round 8 Finding #1:
          // Existing install containing `.joy-upgrade-backup-notes` (non-token backup-
          // prefixed regular file), `.joy-upgrade-unknown`, `.joy-upgrade-stage-bad`,
          // `.joy-upgrade-journal.json.tmp-bad`, or stray root `.joy-stage-fingerprints.json`
          // / `.joy-moved` is rejected fail-closed during preflight BEFORE publishing
          // `"staging"`/`"swapping"` or moving any live entry!
          // =========================================================================
          const f1InstallDir = join(scratch, `r8-f1-live-${runner.kind}`);
          cpSync(
            createDisposableWindowsPayload(join(scratch, `r8-f1-v113-${runner.kind}`), '1.1.3'),
            f1InstallDir,
            { recursive: true },
          );
          const malformedControlCases: Array<{
            name: string;
            create: (entryPath: string) => void;
          }> = [
            {
              name: '.joy-upgrade-backup-notes',
              create: (p) => writeFileSync(p, 'operator-notes-regular-file', 'utf8'),
            },
            {
              name: '.joy-upgrade-unknown',
              create: (p) => writeFileSync(p, 'unrecognized-control-file', 'utf8'),
            },
            {
              name: '.joy-upgrade-unknown-dir',
              create: (p) => mkdirSync(p, { recursive: true }),
            },
            {
              name: '.joy-upgrade',
              create: (p) => writeFileSync(p, 'bare-prefix-file', 'utf8'),
            },
            {
              name: '.joy-upgrade-stage-not32hex',
              create: (p) => mkdirSync(p, { recursive: true }),
            },
            {
              name: '.joy-upgrade-quarantine-not32hex',
              create: (p) => mkdirSync(p, { recursive: true }),
            },
            {
              name: '.joy-upgrade-journal.json.tmp-not32hex',
              create: (p) => writeFileSync(p, '{}', 'utf8'),
            },
            {
              name: '.joy-stage-fingerprints.json',
              create: (p) => writeFileSync(p, '{}', 'utf8'),
            },
            {
              name: '.joy-moved',
              create: (p) => mkdirSync(p, { recursive: true }),
            },
          ];

          for (const badControl of malformedControlCases) {
            const badPath = join(f1InstallDir, badControl.name);
            badControl.create(badPath);
            const preF1Snapshot = snapshotDirectoryDigests(f1InstallDir);

            const badRes = runner.runValid(f1InstallDir);
            expect(badRes.status).not.toBe(0);
            expect(existsSync(join(f1InstallDir, '.joy-upgrade-journal.json'))).toBe(false);
            expect(
              JSON.parse(
                readFileSync(join(f1InstallDir, 'resources', 'app', 'package.json'), 'utf8'),
              ).version,
            ).toBe('1.1.3');
            expect(snapshotDirectoryDigests(f1InstallDir)).toEqual(preF1Snapshot);

            rmSync(badPath, { recursive: true, force: true });
          }

          // Once malformed control entries are gone (even with a valid preserved backup directory),
          // upgrade to v1.1.4 passes preflight + pre-move `"swapping"` self-check and commits!
          mkdirSync(join(f1InstallDir, '.joy-upgrade-backup-prior'), { recursive: true });
          writeFileSync(
            join(f1InstallDir, '.joy-upgrade-backup-prior', 'rescued.txt'),
            'keep-safe',
            'utf8',
          );
          const f1OkRes = runner.runValid(f1InstallDir);
          expect(f1OkRes.status, f1OkRes.stderr || f1OkRes.stdout).toBe(0);
          expect(
            JSON.parse(readFileSync(join(f1InstallDir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');
          expect(
            readFileSync(join(f1InstallDir, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
          ).toBe('keep-safe');

          // Exercise the installed `uninstall.cmd` directly on the preserved-backup fixture:
          // installer-owned files are removed while `.joy-upgrade-backup-prior/rescued.txt`
          // and unrelated files in the custom install directory survive intact!
          writeFileSync(join(f1InstallDir, 'custom-user-notes.txt'), 'keep-user-notes', 'utf8');
          const f1UninstallPath = join(f1InstallDir, 'uninstall.cmd');
          writeFileSync(
            f1UninstallPath,
            stripHostIntegrationsFromUninstallCmd(readFileSync(f1UninstallPath, 'utf8')),
            'utf8',
          );
          const f1UninstRes = spawnSync('cmd.exe', ['/d', '/c', f1UninstallPath], {
            cwd: f1InstallDir,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: baseEnv,
          });
          expect(f1UninstRes.status, f1UninstRes.stderr || f1UninstRes.stdout).toBe(0);
          expect(existsSync(join(f1InstallDir, 'joy-media.exe'))).toBe(false);
          expect(existsSync(join(f1InstallDir, 'resources'))).toBe(false);
          expect(existsSync(join(f1InstallDir, 'bin'))).toBe(false);
          expect(existsSync(join(f1InstallDir, 'host-capabilities.json'))).toBe(false);
          expect(existsSync(f1UninstallPath)).toBe(false);
          expect(
            readFileSync(join(f1InstallDir, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
          ).toBe('keep-safe');
          expect(readFileSync(join(f1InstallDir, 'custom-user-notes.txt'), 'utf8')).toBe(
            'keep-user-notes',
          );

          // =========================================================================
          // Round 8 Finding #2:
          // Unrelated non-empty directory containing:
          //   (2a) 0-byte `joy-media.exe` + `resources/user-data.txt`,
          //   (2b) 0-byte `joy-media.exe` + valid JOY `package.json` + valid entrypoint + `resources/user-data.txt`,
          //   (2c) non-empty `joy-media.exe` + non-JOY `resources/app/package.json` (`{"name":"other-app","version":"1.0.0"}`) + entrypoint,
          //   (2d) non-empty `joy-media.exe` + invalid semver `resources/app/package.json` + entrypoint,
          //   (2e) non-empty `joy-media.exe` + valid JOY `package.json` + missing/0-byte runtime entrypoints
          // is rejected fail-closed with all files 100% untouched!
          // =========================================================================
          const negativeAdmissionCases: Array<{
            id: string;
            populate: (dir: string) => void;
          }> = [
            {
              id: 'zero-byte-exe-only',
              populate: (dir) => {
                mkdirSync(join(dir, 'resources'), { recursive: true });
                writeFileSync(join(dir, 'joy-media.exe'), '', 'utf8');
                writeFileSync(join(dir, 'resources', 'user-data.txt'), 'must-not-touch-a', 'utf8');
              },
            },
            {
              id: 'zero-byte-exe-with-pkg',
              populate: (dir) => {
                mkdirSync(join(dir, 'resources', 'app', 'dist', 'main'), { recursive: true });
                writeFileSync(join(dir, 'joy-media.exe'), '', 'utf8');
                writeFileSync(
                  join(dir, 'resources', 'app', 'package.json'),
                  JSON.stringify({
                    name: '@joy-media/desktop',
                    version: '1.1.3',
                    main: 'dist/main/electron-entry.js',
                  }),
                  'utf8',
                );
                writeFileSync(
                  join(dir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
                  'export const ok = true;\n',
                  'utf8',
                );
                writeFileSync(join(dir, 'resources', 'user-data.txt'), 'must-not-touch-b', 'utf8');
              },
            },
            {
              id: 'non-joy-package-name',
              populate: (dir) => {
                mkdirSync(join(dir, 'resources', 'app', 'dist', 'main'), { recursive: true });
                writeFileSync(join(dir, 'joy-media.exe'), 'MZ-OTHER-APP', 'utf8');
                writeFileSync(
                  join(dir, 'resources', 'app', 'package.json'),
                  JSON.stringify({
                    name: 'other-app',
                    version: '1.0.0',
                    main: 'dist/main/electron-entry.js',
                  }),
                  'utf8',
                );
                writeFileSync(
                  join(dir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
                  'export const other = true;\n',
                  'utf8',
                );
                writeFileSync(join(dir, 'resources', 'user-data.txt'), 'must-not-touch-c', 'utf8');
              },
            },
            {
              id: 'invalid-package-semver',
              populate: (dir) => {
                mkdirSync(join(dir, 'resources', 'app', 'dist', 'main'), { recursive: true });
                writeFileSync(join(dir, 'joy-media.exe'), 'MZ-BAD-SEMVER', 'utf8');
                writeFileSync(
                  join(dir, 'resources', 'app', 'package.json'),
                  JSON.stringify({
                    name: '@joy-media/desktop',
                    version: 'v1.0',
                    main: 'dist/main/electron-entry.js',
                  }),
                  'utf8',
                );
                writeFileSync(
                  join(dir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
                  'export const cli = true;\n',
                  'utf8',
                );
                writeFileSync(join(dir, 'resources', 'user-data.txt'), 'must-not-touch-d', 'utf8');
              },
            },
            {
              id: 'missing-runtime-entrypoint',
              populate: (dir) => {
                mkdirSync(join(dir, 'resources', 'app', 'cli'), { recursive: true });
                writeFileSync(join(dir, 'joy-media.exe'), 'MZ-NO-ENTRY', 'utf8');
                writeFileSync(
                  join(dir, 'resources', 'app', 'package.json'),
                  JSON.stringify({
                    name: '@joy-media/desktop',
                    version: '1.1.3',
                    main: 'dist/main/electron-entry.js',
                  }),
                  'utf8',
                );
                writeFileSync(
                  join(dir, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
                  'export const cli = true;\n',
                  'utf8',
                );
                writeFileSync(join(dir, 'resources', 'user-data.txt'), 'must-not-touch-e', 'utf8');
              },
            },
          ];

          for (const negCase of negativeAdmissionCases) {
            const negDir = join(scratch, `r8-f2-${negCase.id}-${runner.kind}`);
            negCase.populate(negDir);
            const preNegSnapshot = snapshotDirectoryDigests(negDir);

            const negRes = runner.runValid(negDir);
            expect(negRes.status).not.toBe(0);
            expect(`${negRes.stderr}\n${negRes.stdout}`).toMatch(
              /not an existing JOY Media installation/i,
            );
            expect(snapshotDirectoryDigests(negDir)).toEqual(preNegSnapshot);
            expect(readdirSync(negDir).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);
          }

          // Also verify `"upgrade"` `"swapping"` journal validation rejects a forged upgrade
          // journal whose `backupDir` only carries a 0-byte `joy-media.exe` or non-JOY `package.json`:
          const forgedWeakUpgradeDir = join(scratch, `r8-f2-forged-upgrade-jnl-${runner.kind}`);
          const tokWeak = createHash('md5').update(`r8-f2-weak-${runner.kind}`).digest('hex');
          const stageWeak = join(forgedWeakUpgradeDir, `.joy-upgrade-stage-${tokWeak}`);
          const backupWeak = join(forgedWeakUpgradeDir, `.joy-upgrade-backup-${tokWeak}`);
          cpSync(
            createDisposableWindowsPayload(
              join(scratch, `r8-f2-weak-seed-${runner.kind}`),
              '1.1.4',
            ),
            stageWeak,
            { recursive: true },
          );
          mkdirSync(join(backupWeak, 'resources', 'app', 'cli'), { recursive: true });
          writeFileSync(join(backupWeak, 'joy-media.exe'), '', 'utf8');
          writeFileSync(
            join(backupWeak, 'resources', 'app', 'package.json'),
            JSON.stringify({ name: 'other-app', version: '1.0.0' }),
            'utf8',
          );
          writeFileSync(
            join(backupWeak, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
            'export const fake = true;\n',
            'utf8',
          );
          mkdirSync(join(forgedWeakUpgradeDir, 'user-keep'), { recursive: true });
          writeFileSync(join(forgedWeakUpgradeDir, 'user-keep', 'doc.txt'), 'safe', 'utf8');
          const stageWeakEntries = readdirSync(stageWeak).sort((a, b) =>
            a.toLowerCase().localeCompare(b.toLowerCase()),
          );
          const stageWeakDigests = computeStageDigestsForTest(stageWeak, stageWeakEntries);
          writeStageWitnessForTest(stageWeak, stageWeakDigests, []);
          writeFileSync(
            join(forgedWeakUpgradeDir, '.joy-upgrade-journal.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                product: 'joy-media',
                mode: 'upgrade',
                phase: 'swapping',
                token: tokWeak,
                stageDir: `.joy-upgrade-stage-${tokWeak}`,
                backupDir: `.joy-upgrade-backup-${tokWeak}`,
                stageEntries: stageWeakEntries,
                stageDigests: stageWeakDigests,
                replaceNames: Array.from(
                  new Set([
                    'resources',
                    'bin',
                    'locales',
                    'uninstall.cmd',
                    'joy.cmd',
                    'joy-media.cmd',
                    ...stageWeakEntries,
                  ]),
                ),
                preExistingNames: ['joy-media.exe', 'resources'],
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
          const preForgedWeakSnapshot = snapshotDirectoryDigests(forgedWeakUpgradeDir);
          const forgedWeakRes = runner.runValid(forgedWeakUpgradeDir);
          expect(forgedWeakRes.status).not.toBe(0);
          expect(`${forgedWeakRes.stderr}\n${forgedWeakRes.stdout}`).toMatch(
            /invalid JOY upgrade journal[\s\S]*positive JOY installation evidence/i,
          );
          expect(snapshotDirectoryDigests(forgedWeakUpgradeDir)).toEqual(preForgedWeakSnapshot);

          // =========================================================================
          // Round 8 Finding #8:
          // Fresh `Setup-JoyMedia.ps1` and `Setup.cs` installs stage `uninstall.cmd`
          // (non-empty, exact SHA-256 matching `host-capabilities.json`) into
          // `<installDir>\uninstall.cmd` matching the registered `UninstallString`,
          // and reject missing / 0-byte / corrupted `uninstall.cmd` fail-closed!
          // =========================================================================
          const f8FreshDir = join(scratch, `r8-f8-fresh-${runner.kind}`);
          const f8FreshRes = runner.runValid(f8FreshDir);
          expect(f8FreshRes.status, f8FreshRes.stderr || f8FreshRes.stdout).toBe(0);

          const installedUninstallPath = join(f8FreshDir, 'uninstall.cmd');
          expect(existsSync(installedUninstallPath)).toBe(true);
          const installedUninstallBytes = readFileSync(installedUninstallPath);
          expect(installedUninstallBytes.byteLength).toBeGreaterThan(0);

          const installedManifest = JSON.parse(
            readFileSync(join(f8FreshDir, 'host-capabilities.json'), 'utf8'),
          ) as {
            files: Array<{ path: string; bytes: number; sha256: string }>;
          };
          const manifestUninstallEntry = installedManifest.files.find(
            (entry) => entry.path === 'uninstall.cmd',
          );
          expect(manifestUninstallEntry).toBeDefined();
          expect(installedUninstallBytes.byteLength).toBe(manifestUninstallEntry?.bytes);
          expect(createHash('sha256').update(installedUninstallBytes).digest('hex')).toBe(
            manifestUninstallEntry?.sha256,
          );

          if (runner.kind === 'ps1') {
            expect(existsSync(join(f8FreshDir, 'Setup-JoyMedia.ps1'))).toBe(false);
            expect(existsSync(join(f8FreshDir, 'install.cmd'))).toBe(false);
            const recordedUninstallString = readFileSync(
              join(scratch, 'LocalAppData', 'round8-uninstall-string.txt'),
              'utf8',
            ).trim();
            expect(recordedUninstallString).toBe(`"${installedUninstallPath}"`);
          }

          // Missing or corrupted `uninstall.cmd` in payload is rejected fail-closed!
          const missingUninstallPayload = runner.makePayload(`no-uninstall-${runner.kind}`);
          rmSync(join(missingUninstallPayload, 'uninstall.cmd'), { force: true });
          expect(() => validateWindowsInstallPayload(missingUninstallPayload)).toThrow(
            /uninstall\.cmd/i,
          );
          const f8MissingTarget = join(scratch, `r8-f8-missing-${runner.kind}`);
          const missingUninstallRes = runner.runPayload(missingUninstallPayload, f8MissingTarget);
          expect(missingUninstallRes.status).not.toBe(0);
          expect(`${missingUninstallRes.stderr}\n${missingUninstallRes.stdout}`).toMatch(
            /incomplete[\s\S]*uninstall\.cmd/i,
          );
          expect(existsSync(join(f8MissingTarget, 'joy-media.exe'))).toBe(false);

          const corruptUninstallPayload = runner.makePayload(`corrupt-uninstall-${runner.kind}`);
          const corruptUninstallPath = join(corruptUninstallPayload, 'uninstall.cmd');
          const origUninstall = Buffer.from(readFileSync(corruptUninstallPath));
          const flippedUninstall = Buffer.from(origUninstall);
          flippedUninstall[0] = flippedUninstall[0] === 0x40 ? 0x23 : 0x40;
          writeFileSync(corruptUninstallPath, flippedUninstall);
          expect(() => validateWindowsInstallPayload(corruptUninstallPayload)).toThrow(/SHA-256/i);
          const f8CorruptTarget = join(scratch, `r8-f8-corrupt-${runner.kind}`);
          const corruptUninstallRes = runner.runPayload(corruptUninstallPayload, f8CorruptTarget);
          expect(corruptUninstallRes.status).not.toBe(0);
          expect(`${corruptUninstallRes.stderr}\n${corruptUninstallRes.stdout}`).toMatch(
            /SHA-256/i,
          );
          expect(existsSync(join(f8CorruptTarget, 'joy-media.exe'))).toBe(false);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 9 installer & uninstaller findings #1 and #2 across validateWindowsInstallPayload, Setup-JoyMedia.ps1, Setup.cs, buildUninstallCmd, and uninstallIsolatedWindowsApp',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
      const lifecycleMod = (await import(
        pathToFileURL(join(desktopDir, 'scripts', 'isolated-install-lifecycle.mjs')).href
      )) as {
        buildUninstallCmd: () => string;
      };
      const generatedUninstallCmd = lifecycleMod.buildUninstallCmd();

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round9-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          TEMP: tmpdir(),
          TMP: tmpdir(),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };
        mkdirSync(baseEnv.LOCALAPPDATA, { recursive: true });
        mkdirSync(baseEnv.APPDATA, { recursive: true });
        mkdirSync(baseEnv.USERPROFILE, { recursive: true });

        const isolatedSetupPs1 = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));

        const buildPayloadWithRealUninstaller = (
          label: string,
          version = '1.1.4',
          mutateBeforeManifest?: (payloadDir: string) => void,
        ) => {
          const payloadDir = createDisposableWindowsPayload(
            join(scratch, `r9-raw-${label}`),
            version,
          );
          writeFileSync(join(payloadDir, 'uninstall.cmd'), generatedUninstallCmd, 'utf8');
          if (mutateBeforeManifest) {
            mutateBeforeManifest(payloadDir);
          }
          writeHostCapabilitiesManifest(payloadDir, version);
          return payloadDir;
        };

        const makePs1Source = (
          label: string,
          version = '1.1.4',
          mutateBeforeManifest?: (payloadDir: string) => void,
        ) => {
          const dir = join(scratch, `r9-ps1-src-${label}`);
          cpSync(
            buildPayloadWithRealUninstaller(`ps1-${label}`, version, mutateBeforeManifest),
            dir,
            { recursive: true },
          );
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetupPs1, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round9Harness.cs');
        const harnessExe = join(scratch, 'Round9Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round9Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round9Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        const runSandboxUninstallCmd = (installDir: string) => {
          const cmdPath = join(installDir, 'uninstall.cmd');
          const sandboxCmd = stripHostIntegrationsFromUninstallCmd(readFileSync(cmdPath, 'utf8'));
          const tmpSandboxCmd = join(installDir, 'uninstall.cmd');
          writeFileSync(tmpSandboxCmd, sandboxCmd, 'utf8');
          return spawnSync('cmd.exe', ['/d', '/c', tmpSandboxCmd], {
            cwd: installDir,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: baseEnv,
          });
        };

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (
              label: string,
              version = '1.1.4',
              mutate?: (payloadDir: string) => void,
            ) => makePs1Source(label, version, mutate),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (
              label: string,
              version = '1.1.4',
              mutate?: (payloadDir: string) => void,
            ) => buildPayloadWithRealUninstaller(`cs-${label}`, version, mutate),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
          },
        ]) {
          // =========================================================================
          // Round 9 Finding #1:
          // Complete 23-file inventory whose `resources/app/package.json` `"main"`
          // points to a missing file (`"dist/main/missing.js"`), path traversal
          // (`"../outside.js"`), empty string (`""`), or another manifest file that is
          // NOT the Electron main entry (`"worker/index.js"`) is rejected fail-closed
          // by `validateWindowsInstallPayload`, `Setup-JoyMedia.ps1`, and `Setup.cs`
          // BEFORE moving live files or retiring backup!
          // =========================================================================
          const liveV113Dir = join(scratch, `r9-f1-live-${runner.kind}`);
          cpSync(
            buildPayloadWithRealUninstaller(`seed-v113-${runner.kind}`, '1.1.3'),
            liveV113Dir,
            { recursive: true },
          );
          mkdirSync(join(liveV113Dir, '.joy-upgrade-backup-prior'), { recursive: true });
          writeFileSync(
            join(liveV113Dir, '.joy-upgrade-backup-prior', 'rescued.txt'),
            'keep-safe-r9',
            'utf8',
          );
          const preLiveV113Snapshot = snapshotDirectoryDigests(liveV113Dir);

          for (const badMainCase of [
            { id: 'missing-main', mainValue: 'dist/main/missing.js' },
            { id: 'traversal-main', mainValue: '../outside.js' },
            { id: 'empty-main', mainValue: '' },
            { id: 'wrong-manifest-file', mainValue: 'worker/index.js' },
          ]) {
            const badPayload = runner.makePayload(
              `bad-${badMainCase.id}-${runner.kind}`,
              '1.1.4',
              (dir) => {
                writeFileSync(
                  join(dir, 'resources', 'app', 'package.json'),
                  JSON.stringify(
                    {
                      name: '@joy-media/desktop',
                      version: '1.1.4',
                      main: badMainCase.mainValue,
                    },
                    null,
                    2,
                  ),
                  'utf8',
                );
              },
            );

            expect(() => validateWindowsInstallPayload(badPayload)).toThrow(/main entrypoint/i);

            const badUpgradeRes = runner.runPayload(badPayload, liveV113Dir);
            expect(badUpgradeRes.status).not.toBe(0);
            expect(`${badUpgradeRes.stderr}\n${badUpgradeRes.stdout}`).toMatch(/main entrypoint/i);
            expect(snapshotDirectoryDigests(liveV113Dir)).toEqual(preLiveV113Snapshot);
            expect(existsSync(join(liveV113Dir, '.joy-upgrade-journal.json'))).toBe(false);
          }

          // Leading `./` normalization (`"./dist/main/electron-entry.js"`) is accepted cleanly!
          const dotSlashPayload = runner.makePayload(`dotslash-${runner.kind}`, '1.1.4', (dir) => {
            writeFileSync(
              join(dir, 'resources', 'app', 'package.json'),
              JSON.stringify(
                {
                  name: '@joy-media/desktop',
                  version: '1.1.4',
                  main: './dist/main/electron-entry.js',
                },
                null,
                2,
              ),
              'utf8',
            );
          });
          expect(validateWindowsInstallPayload(dotSlashPayload).version).toBe('1.1.4');
          const dotSlashUpgradeRes = runner.runPayload(dotSlashPayload, liveV113Dir);
          expect(
            dotSlashUpgradeRes.status,
            dotSlashUpgradeRes.stderr || dotSlashUpgradeRes.stdout,
          ).toBe(0);
          expect(
            JSON.parse(readFileSync(join(liveV113Dir, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');
          expect(
            readFileSync(join(liveV113Dir, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
          ).toBe('keep-safe-r9');

          // Existing-install positive-evidence admission ALSO rejects an existing directory
          // whose `resources/app/package.json` `"main"` points to a missing file or traversal:
          for (const badExistingMain of ['dist/main/missing.js', '../outside.js', '']) {
            const badExistingDir = join(
              scratch,
              `r9-f1-bad-existing-${Buffer.from(badExistingMain || 'empty').toString('hex')}-${runner.kind}`,
            );
            mkdirSync(join(badExistingDir, 'resources', 'app', 'dist', 'main'), {
              recursive: true,
            });
            writeFileSync(join(badExistingDir, 'joy-media.exe'), 'MZ-FAKE-MAIN', 'utf8');
            writeFileSync(
              join(badExistingDir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
              'export const PRESENT = true;\n',
              'utf8',
            );
            writeFileSync(
              join(badExistingDir, 'resources', 'app', 'package.json'),
              JSON.stringify({
                name: '@joy-media/desktop',
                version: '1.1.3',
                main: badExistingMain,
              }),
              'utf8',
            );
            writeFileSync(join(badExistingDir, 'important-user-doc.txt'), 'do-not-touch', 'utf8');
            const preBadExisting = snapshotDirectoryDigests(badExistingDir);

            const admitRes = runner.runPayload(dotSlashPayload, badExistingDir);
            expect(admitRes.status).not.toBe(0);
            expect(`${admitRes.stderr}\n${admitRes.stdout}`).toMatch(
              /not an existing JOY Media installation/i,
            );
            expect(snapshotDirectoryDigests(badExistingDir)).toEqual(preBadExisting);
          }

          // =========================================================================
          // Round 9 Finding #2:
          // Executing installed `<installDir>\uninstall.cmd` removes all JOY Media
          // files while preserving `.joy-upgrade-backup-prior/rescued.txt` and custom
          // user files, refuses active `.joy-upgrade.lock` / `.joy-upgrade-journal.json`,
          // and removes a clean `<installDir>` completely!
          // =========================================================================
          writeFileSync(join(liveV113Dir, 'custom-user-file.txt'), 'user-custom-root-data', 'utf8');
          writeFileSync(
            join(liveV113Dir, 'resources', 'custom-nested-note.txt'),
            'user-custom-nested-data',
            'utf8',
          );

          // Refuse uninstall when `.joy-upgrade.lock` is actively held by an installer:
          const activeLockPath = join(liveV113Dir, '.joy-upgrade.lock');
          writeFileSync(activeLockPath, 'active', 'utf8');
          const releaseLock = await acquireExclusiveWindowsFileLock(activeLockPath, baseEnv);
          try {
            const lockedUninstallRes = runSandboxUninstallCmd(liveV113Dir);
            expect(lockedUninstallRes.status).not.toBe(0);
            expect(existsSync(join(liveV113Dir, 'joy-media.exe'))).toBe(true);
          } finally {
            await releaseLock();
            rmSync(activeLockPath, { force: true });
          }

          // Now run scoped `uninstall.cmd` on `liveV113Dir`:
          const scopedUninstRes = runSandboxUninstallCmd(liveV113Dir);
          expect(scopedUninstRes.status, scopedUninstRes.stderr || scopedUninstRes.stdout).toBe(0);
          expect(existsSync(join(liveV113Dir, 'joy-media.exe'))).toBe(false);
          expect(existsSync(join(liveV113Dir, 'resources', 'app'))).toBe(false);
          expect(existsSync(join(liveV113Dir, 'bin'))).toBe(false);
          expect(existsSync(join(liveV113Dir, 'uninstall.cmd'))).toBe(false);
          expect(existsSync(join(liveV113Dir, 'host-capabilities.json'))).toBe(false);
          expect(
            readFileSync(join(liveV113Dir, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
          ).toBe('keep-safe-r9');
          expect(readFileSync(join(liveV113Dir, 'custom-user-file.txt'), 'utf8')).toBe(
            'user-custom-root-data',
          );
          expect(
            readFileSync(join(liveV113Dir, 'resources', 'custom-nested-note.txt'), 'utf8'),
          ).toBe('user-custom-nested-data');

          // Clean install without extra files removes `<installDir>` completely!
          const cleanInstallDir = join(scratch, `r9-f2-clean-${runner.kind}`);
          const validPayload = runner.makePayload(`clean-valid-${runner.kind}`, '1.1.4');
          const cleanInstallRes = runner.runPayload(validPayload, cleanInstallDir);
          expect(cleanInstallRes.status, cleanInstallRes.stderr || cleanInstallRes.stdout).toBe(0);
          const cleanUninstRes = runSandboxUninstallCmd(cleanInstallDir);
          expect(cleanUninstRes.status, cleanUninstRes.stderr || cleanUninstRes.stdout).toBe(0);
          expect(existsSync(cleanInstallDir)).toBe(false);
        }

        // Also verify `uninstallIsolatedWindowsApp` preserves `.joy-upgrade-backup-*` and
        // unrelated user files while removing all installer-owned files!
        const isoBoundary = join(scratch, 'iso-boundary');
        const isoInstallRoot = join(isoBoundary, 'programs', 'JOY Media');
        const isoProfileRoot = join(isoBoundary, 'profile');
        const isoProjectsRoot = join(isoBoundary, 'projects');
        mkdirSync(isoProfileRoot, { recursive: true });
        mkdirSync(isoProjectsRoot, { recursive: true });
        writeFileSync(join(isoProfileRoot, 'db.sqlite3'), 'profile-bytes', 'utf8');
        writeFileSync(join(isoProjectsRoot, 'proj.joyproj'), 'project-bytes', 'utf8');

        const isoPayload = buildPayloadWithRealUninstaller('iso-payload', '1.1.4');
        installIsolatedWindowsApp({
          boundaryRoot: isoBoundary,
          installRoot: isoInstallRoot,
          profileRoot: isoProfileRoot,
          projectsRoot: isoProjectsRoot,
          payloadRoot: isoPayload,
        });
        mkdirSync(join(isoInstallRoot, '.joy-upgrade-backup-prior'), { recursive: true });
        writeFileSync(
          join(isoInstallRoot, '.joy-upgrade-backup-prior', 'rescued.txt'),
          'iso-rescued',
          'utf8',
        );
        writeFileSync(join(isoInstallRoot, 'custom-user-file.txt'), 'iso-custom', 'utf8');

        const isoUninstRes = uninstallIsolatedWindowsApp({
          boundaryRoot: isoBoundary,
          installRoot: isoInstallRoot,
          profileRoot: isoProfileRoot,
          projectsRoot: isoProjectsRoot,
        });
        expect(isoUninstRes.ok).toBe(true);
        expect(existsSync(join(isoInstallRoot, 'joy-media.exe'))).toBe(false);
        expect(existsSync(join(isoInstallRoot, 'resources'))).toBe(false);
        expect(existsSync(join(isoInstallRoot, 'bin'))).toBe(false);
        expect(existsSync(join(isoInstallRoot, 'install-receipt.json'))).toBe(false);
        expect(existsSync(join(isoInstallRoot, 'host-capabilities.json'))).toBe(false);
        expect(existsSync(join(isoInstallRoot, 'uninstall.cmd'))).toBe(false);
        expect(
          readFileSync(join(isoInstallRoot, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
        ).toBe('iso-rescued');
        expect(readFileSync(join(isoInstallRoot, 'custom-user-file.txt'), 'utf8')).toBe(
          'iso-custom',
        );
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'closes Round 10 installer & uninstaller findings #1, #2, and #3 across upgradeIsolatedWindowsApp, uninstallIsolatedWindowsApp, Setup-JoyMedia.ps1, buildUninstallCmd, and Setup.cs',
    async () => {
      const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
      expect(existsSync(csc)).toBe(true);

      const desktopDir = fileURLToPath(new URL('../../', import.meta.url));
      const lifecycleMod = (await import(
        pathToFileURL(join(desktopDir, 'scripts', 'isolated-install-lifecycle.mjs')).href
      )) as {
        buildUninstallCmd: () => string;
      };
      const generatedUninstallCmd = lifecycleMod.buildUninstallCmd();

      // =========================================================================
      // Verify buildUninstallCmd() Base64 payload framing & post-cleanup host-integration order
      // (Round 10 Finding #2: registration is retained until file cleanup & journal retirement succeed)
      // =========================================================================
      const rawCmdLines = generatedUninstallCmd.split(/\r?\n/);
      const beginHostIdx = rawCmdLines.findIndex(
        (ln) => ln.trim() === 'rem BEGIN_JOY_HOST_INTEGRATION',
      );
      const endHostIdx = rawCmdLines.findIndex(
        (ln) => ln.trim() === 'rem END_JOY_HOST_INTEGRATION',
      );
      expect(beginHostIdx).toBeGreaterThan(0);
      expect(endHostIdx).toBeGreaterThan(beginHostIdx);

      const hostB64Joined = rawCmdLines
        .filter((ln) => ln.startsWith('rem JOY_UNINSTALL_HOST_B64:'))
        .map((ln) => ln.slice('rem JOY_UNINSTALL_HOST_B64:'.length).trim())
        .join('');
      const coreB64Joined = rawCmdLines
        .filter((ln) => ln.startsWith('rem JOY_UNINSTALL_CORE_B64:'))
        .map((ln) => ln.slice('rem JOY_UNINSTALL_CORE_B64:'.length).trim())
        .join('');
      expect(hostB64Joined.length).toBeGreaterThan(0);
      expect(coreB64Joined.length).toBeGreaterThan(0);

      const decodedHostPs = Buffer.from(hostB64Joined, 'base64').toString('utf8');
      const decodedCorePs = Buffer.from(coreB64Joined, 'base64').toString('utf8');
      expect(decodedHostPs).toContain(
        'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia',
      );
      expect(decodedHostPs).toContain('HKCU:\\Software\\Classes\\joy');
      expect(decodedHostPs).toContain("SetEnvironmentVariable('Path'");

      const journalDeletePos = decodedCorePs.indexOf(
        '[System.IO.File]::Delete($uninstallJournalPath)',
      );
      const completedFlagPos = decodedCorePs.indexOf('$uninstallCompleted = $true');
      const hostInvokePos = decodedCorePs.indexOf(
        '& ([scriptblock]::Create($preloadedHostScriptText)) $lexicalInstall $canonicalInstall',
      );
      const finallyBlockPos = decodedCorePs.indexOf('} finally {', completedFlagPos);
      expect(journalDeletePos).toBeGreaterThan(0);
      expect(completedFlagPos).toBeGreaterThan(journalDeletePos);
      expect(hostInvokePos).toBeGreaterThan(completedFlagPos);
      expect(finallyBlockPos).toBeGreaterThan(hostInvokePos);

      const strippedPreview = stripHostIntegrationsFromUninstallCmd(generatedUninstallCmd);
      expect(strippedPreview).toContain('set "JOY_UNINSTALL_HOST_ENABLED=0"');
      expect(strippedPreview).not.toMatch(/^rem\s+JOY_UNINSTALL_HOST_B64:/im);
      expect(strippedPreview).not.toContain('JOY_UNINSTALL_HOST_ENABLED=1');

      const scratch = mkdtempSync(join(tmpdir(), 'joy-round10-installer-'));
      try {
        const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
        const baseEnv = {
          ...process.env,
          LOCALAPPDATA: join(scratch, 'LocalAppData'),
          APPDATA: join(scratch, 'AppData'),
          USERPROFILE: join(scratch, 'UserProfile'),
          TEMP: tmpdir(),
          TMP: tmpdir(),
          PSModulePath: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        };
        mkdirSync(baseEnv.LOCALAPPDATA, { recursive: true });
        mkdirSync(baseEnv.APPDATA, { recursive: true });
        mkdirSync(baseEnv.USERPROFILE, { recursive: true });

        const isolatedSetupPs1 = stripHostIntegrationsFromSetupPs1(buildSetupJoyMediaPs1('1.1.4'));

        const buildPayloadWithRealUninstaller = (
          label: string,
          version = '1.1.4',
          mutateBeforeManifest?: (payloadDir: string) => void,
        ) => {
          const payloadDir = createDisposableWindowsPayload(
            join(scratch, `r10-raw-${label}`),
            version,
          );
          writeFileSync(join(payloadDir, 'uninstall.cmd'), generatedUninstallCmd, 'utf8');
          if (mutateBeforeManifest) {
            mutateBeforeManifest(payloadDir);
          }
          writeHostCapabilitiesManifest(payloadDir, version);
          return payloadDir;
        };

        const makePs1Source = (
          label: string,
          version = '1.1.4',
          mutateBeforeManifest?: (payloadDir: string) => void,
        ) => {
          const dir = join(scratch, `r10-ps1-src-${label}`);
          cpSync(
            buildPayloadWithRealUninstaller(`ps1-${label}`, version, mutateBeforeManifest),
            dir,
            { recursive: true },
          );
          writeFileSync(join(dir, 'Setup-JoyMedia.ps1'), isolatedSetupPs1, 'utf8');
          writeFileSync(join(dir, 'install.cmd'), '@echo off\r\n', 'utf8');
          return dir;
        };

        const runPs1 = (sourceDir: string, targetPath: string) =>
          spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-NonInteractive',
              '-File',
              join(sourceDir, 'Setup-JoyMedia.ps1'),
              '-InstallPath',
              targetPath,
              '-Silent',
            ],
            {
              cwd: scratch,
              encoding: 'utf8',
              timeout: 30_000,
              windowsHide: true,
              env: baseEnv,
            },
          );

        const harnessCs = join(scratch, 'Round10Harness.cs');
        const harnessExe = join(scratch, 'Round10Harness.exe');
        writeFileSync(
          harnessCs,
          `using System;
using System.IO;
using System.IO.Compression;
using JoyMedia.Setup;

static class Round10Harness {
  static MemoryStream ZipFromDir(string dirPath) {
    var ms = new MemoryStream();
    string root = Path.GetFullPath(dirPath).TrimEnd('\\\\', '/') + "\\\\";
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true)) {
      foreach (string file in Directory.GetFiles(root, "*", SearchOption.AllDirectories)) {
        string rel = file.Substring(root.Length).Replace('\\\\', '/');
        var entry = zip.CreateEntry("joy-media-win32-x64/" + rel);
        using (var src = File.OpenRead(file))
        using (var dst = entry.Open()) {
          src.CopyTo(dst);
        }
      }
    }
    ms.Position = 0;
    return ms;
  }

  static int Main(string[] args) {
    string target = args[0];
    string payloadDir = args[1];
    try {
      using (var zipStream = ZipFromDir(payloadDir)) {
        InstallerEngine.InstallPayloadStream(zipStream, target);
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }
}
`,
          'utf8',
        );

        const compile = spawnSync(
          csc,
          [
            '/nologo',
            '/warnaserror+',
            '/main:Round10Harness',
            '/reference:System.dll,System.Core.dll,Microsoft.CSharp.dll,System.Drawing.dll,System.Windows.Forms.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll',
            `/out:${harnessExe}`,
            harnessCs,
            join(desktopDir, 'installer', 'Setup.cs'),
            join(desktopDir, 'installer', 'UserPath.cs'),
          ],
          { encoding: 'utf8', timeout: 60_000, windowsHide: true },
        );
        expect(compile.status, compile.stdout || compile.stderr).toBe(0);

        const runCs = (payloadDir: string, targetPath: string) =>
          spawnSync(harnessExe, [targetPath, payloadDir], {
            cwd: scratch,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
          });

        const runSandboxUninstallCmd = (installDir: string, extraEnv?: Record<string, string>) => {
          const cmdPath = join(installDir, 'uninstall.cmd');
          const sandboxCmd = stripHostIntegrationsFromUninstallCmd(readFileSync(cmdPath, 'utf8'));
          writeFileSync(cmdPath, sandboxCmd, 'utf8');
          return spawnSync('cmd.exe', ['/d', '/c', cmdPath], {
            cwd: installDir,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv,
          });
        };

        // =========================================================================
        // Round 10 Finding #1 (Part A):
        // Manifestless legacy uninstall (`uninstallIsolatedWindowsApp` AND `buildUninstallCmd`)
        // removes ONLY known legacy JOY files and preserves unowned nested `resources/user-note.txt`
        // and root `notes.txt` byte-for-byte!
        // =========================================================================
        const f1Boundary = join(scratch, 'r10-f1-boundary');
        const f1Profile = join(f1Boundary, 'profile');
        const f1Projects = join(f1Boundary, 'projects');
        mkdirSync(f1Profile, { recursive: true });
        mkdirSync(f1Projects, { recursive: true });
        writeFileSync(join(f1Profile, 'db.sqlite3'), 'profile-r10', 'utf8');
        writeFileSync(join(f1Projects, 'demo.joyproj'), 'project-r10', 'utf8');

        const legacyNodeInstallRoot = join(f1Boundary, 'programs', 'JOY-Legacy-Node');
        const baseV114Payload = buildPayloadWithRealUninstaller('base-v114', '1.1.4');
        installIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: legacyNodeInstallRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: baseV114Payload,
        });
        rmSync(join(legacyNodeInstallRoot, 'host-capabilities.json'), { force: true });
        rmSync(join(legacyNodeInstallRoot, 'install-receipt.json'), { force: true });
        mkdirSync(join(legacyNodeInstallRoot, 'locales'), { recursive: true });
        writeFileSync(join(legacyNodeInstallRoot, 'locales', 'en-US.pak'), 'legacy-pak', 'utf8');
        writeFileSync(join(legacyNodeInstallRoot, 'd3dcompiler_47.dll'), 'legacy-d3d', 'utf8');
        writeFileSync(join(legacyNodeInstallRoot, 'joy.cmd'), '@echo off\r\n', 'utf8');
        writeFileSync(
          join(legacyNodeInstallRoot, 'resources', 'user-note.txt'),
          'keep-my-nested-note',
          'utf8',
        );
        writeFileSync(join(legacyNodeInstallRoot, 'notes.txt'), 'keep-my-root-note', 'utf8');

        const legacyNodeUninst = uninstallIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: legacyNodeInstallRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
        });
        expect(legacyNodeUninst.ok).toBe(true);
        expect(legacyNodeUninst.installRootExists).toBe(true);
        expect(existsSync(join(legacyNodeInstallRoot, 'joy-media.exe'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'resources', 'app'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'bin'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'locales'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'd3dcompiler_47.dll'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'joy.cmd'))).toBe(false);
        expect(existsSync(join(legacyNodeInstallRoot, 'uninstall.cmd'))).toBe(false);
        expect(
          readFileSync(join(legacyNodeInstallRoot, 'resources', 'user-note.txt'), 'utf8'),
        ).toBe('keep-my-nested-note');
        expect(readFileSync(join(legacyNodeInstallRoot, 'notes.txt'), 'utf8')).toBe(
          'keep-my-root-note',
        );

        const legacyCmdInstallDir = join(scratch, 'r10-f1-legacy-cmd');
        cpSync(baseV114Payload, legacyCmdInstallDir, { recursive: true });
        rmSync(join(legacyCmdInstallDir, 'host-capabilities.json'), { force: true });
        rmSync(join(legacyCmdInstallDir, 'install-receipt.json'), { force: true });
        mkdirSync(join(legacyCmdInstallDir, 'locales'), { recursive: true });
        writeFileSync(join(legacyCmdInstallDir, 'locales', 'en-US.pak'), 'legacy-pak', 'utf8');
        writeFileSync(join(legacyCmdInstallDir, 'd3dcompiler_47.dll'), 'legacy-d3d', 'utf8');
        writeFileSync(join(legacyCmdInstallDir, 'joy.cmd'), '@echo off\r\n', 'utf8');
        writeFileSync(
          join(legacyCmdInstallDir, 'resources', 'user-note.txt'),
          'keep-my-nested-note',
          'utf8',
        );
        writeFileSync(join(legacyCmdInstallDir, 'notes.txt'), 'keep-my-root-note', 'utf8');

        const legacyCmdRes = runSandboxUninstallCmd(legacyCmdInstallDir);
        expect(legacyCmdRes.status, legacyCmdRes.stderr || legacyCmdRes.stdout).toBe(0);
        expect(existsSync(join(legacyCmdInstallDir, 'joy-media.exe'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'resources', 'app'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'bin'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'locales'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'd3dcompiler_47.dll'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'joy.cmd'))).toBe(false);
        expect(existsSync(join(legacyCmdInstallDir, 'uninstall.cmd'))).toBe(false);
        expect(readFileSync(join(legacyCmdInstallDir, 'resources', 'user-note.txt'), 'utf8')).toBe(
          'keep-my-nested-note',
        );
        expect(readFileSync(join(legacyCmdInstallDir, 'notes.txt'), 'utf8')).toBe(
          'keep-my-root-note',
        );

        // =========================================================================
        // Round 10 Finding #1 (Part B):
        // File-level upgrade ownership across `upgradeIsolatedWindowsApp`, `Setup-JoyMedia.ps1`,
        // and `Setup.cs`:
        //   1. Manifest-backed v1.1.2 -> v1.1.4 removes owned `editor-v112-stale.js` while
        //      preserving unowned `resources/user-note.txt` and `notes.txt` byte-for-byte.
        //   2. Manifestless legacy v1.1.2 -> v1.1.4 preserves `resources/user-note.txt`.
        //   3. Incoming payload file colliding with unowned file fails closed before modifying
        //      the installation!
        // =========================================================================
        const v112StaleRel = ['resources', 'app', 'renderer', 'assets', 'editor-v112-stale.js'];
        const v114FreshRel = ['resources', 'app', 'renderer', 'assets', 'editor-v114-fresh.js'];

        const nodeV112Payload = buildPayloadWithRealUninstaller('node-v112', '1.1.2', (dir) => {
          const stalePath = join(dir, ...v112StaleRel);
          mkdirSync(dirname(stalePath), { recursive: true });
          writeFileSync(stalePath, 'owned-v112-stale-bundle', 'utf8');
        });
        const nodeV114Payload = buildPayloadWithRealUninstaller('node-v114', '1.1.4', (dir) => {
          const freshPath = join(dir, ...v114FreshRel);
          mkdirSync(dirname(freshPath), { recursive: true });
          writeFileSync(freshPath, 'owned-v114-fresh-bundle', 'utf8');
        });
        const nodeCollidingV114Payload = buildPayloadWithRealUninstaller(
          'node-v114-collide',
          '1.1.4',
          (dir) => {
            writeFileSync(join(dir, 'resources', 'user-note.txt'), 'payload-clobber', 'utf8');
          },
        );

        const nodeUpgInstallRoot = join(f1Boundary, 'programs', 'JOY-Upgrade-Node');
        installIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: nodeUpgInstallRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: nodeV112Payload,
        });
        writeFileSync(
          join(nodeUpgInstallRoot, 'resources', 'user-note.txt'),
          'keep-my-nested-note',
          'utf8',
        );
        writeFileSync(join(nodeUpgInstallRoot, 'notes.txt'), 'keep-my-root-note', 'utf8');
        const preNodeCollideSnapshot = snapshotDirectoryDigests(nodeUpgInstallRoot);

        let nodeCollideErr: unknown;
        try {
          upgradeIsolatedWindowsApp({
            boundaryRoot: f1Boundary,
            installRoot: nodeUpgInstallRoot,
            profileRoot: f1Profile,
            projectsRoot: f1Projects,
            payloadRoot: nodeCollidingV114Payload,
            expectedFromVersion: '1.1.2',
          });
        } catch (err) {
          nodeCollideErr = err;
        }
        expect(nodeCollideErr).toBeInstanceOf(IsolatedInstallError);
        expect((nodeCollideErr as IsolatedInstallError).code).toBe('UPGRADE_FAILED');
        expect((nodeCollideErr as IsolatedInstallError).message).toMatch(
          /Refusing to overwrite unowned file/i,
        );
        expect(snapshotDirectoryDigests(nodeUpgInstallRoot)).toEqual(preNodeCollideSnapshot);

        const nodeCleanUpgRes = upgradeIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: nodeUpgInstallRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: nodeV114Payload,
          expectedFromVersion: '1.1.2',
        });
        expect(nodeCleanUpgRes.ok).toBe(true);
        expect(nodeCleanUpgRes.currentVersion).toBe('1.1.4');
        expect(existsSync(join(nodeUpgInstallRoot, ...v112StaleRel))).toBe(false);
        expect(readFileSync(join(nodeUpgInstallRoot, ...v114FreshRel), 'utf8')).toBe(
          'owned-v114-fresh-bundle',
        );
        expect(readFileSync(join(nodeUpgInstallRoot, 'resources', 'user-note.txt'), 'utf8')).toBe(
          'keep-my-nested-note',
        );
        expect(readFileSync(join(nodeUpgInstallRoot, 'notes.txt'), 'utf8')).toBe(
          'keep-my-root-note',
        );

        const nodeManifestlessUpgRoot = join(f1Boundary, 'programs', 'JOY-Manifestless-Node');
        installIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: nodeManifestlessUpgRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: nodeV112Payload,
        });
        rmSync(join(nodeManifestlessUpgRoot, 'host-capabilities.json'), { force: true });
        rmSync(join(nodeManifestlessUpgRoot, 'install-receipt.json'), { force: true });
        rmSync(join(nodeManifestlessUpgRoot, ...v112StaleRel), { force: true });
        writeFileSync(
          join(nodeManifestlessUpgRoot, 'resources', 'user-note.txt'),
          'keep-manifestless-nested-note',
          'utf8',
        );
        const nodeManifestlessRes = upgradeIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: nodeManifestlessUpgRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: nodeV114Payload,
          expectedFromVersion: '1.1.2',
        });
        expect(nodeManifestlessRes.ok).toBe(true);
        expect(
          readFileSync(join(nodeManifestlessUpgRoot, 'resources', 'user-note.txt'), 'utf8'),
        ).toBe('keep-manifestless-nested-note');

        for (const runner of [
          {
            kind: 'ps1' as const,
            makePayload: (
              label: string,
              version = '1.1.4',
              mutate?: (payloadDir: string) => void,
            ) => makePs1Source(label, version, mutate),
            runPayload: (payloadDir: string, target: string) => runPs1(payloadDir, target),
          },
          {
            kind: 'cs' as const,
            makePayload: (
              label: string,
              version = '1.1.4',
              mutate?: (payloadDir: string) => void,
            ) => buildPayloadWithRealUninstaller(`cs-${label}`, version, mutate),
            runPayload: (payloadDir: string, target: string) => runCs(payloadDir, target),
          },
        ]) {
          const runnerV112Seed = buildPayloadWithRealUninstaller(
            `seed-v112-${runner.kind}`,
            '1.1.2',
            (dir) => {
              const stalePath = join(dir, ...v112StaleRel);
              mkdirSync(dirname(stalePath), { recursive: true });
              writeFileSync(stalePath, 'owned-v112-stale-bundle', 'utf8');
            },
          );
          const runnerV114Payload = runner.makePayload(
            `clean-v114-${runner.kind}`,
            '1.1.4',
            (dir) => {
              const freshPath = join(dir, ...v114FreshRel);
              mkdirSync(dirname(freshPath), { recursive: true });
              writeFileSync(freshPath, 'owned-v114-fresh-bundle', 'utf8');
            },
          );
          const runnerCollidePayload = runner.makePayload(
            `collide-v114-${runner.kind}`,
            '1.1.4',
            (dir) => {
              writeFileSync(join(dir, 'resources', 'user-note.txt'), 'payload-clobber', 'utf8');
            },
          );

          const upgTarget = join(scratch, `r10-f1-upg-${runner.kind}`);
          cpSync(runnerV112Seed, upgTarget, { recursive: true });
          writeFileSync(
            join(upgTarget, 'resources', 'user-note.txt'),
            'keep-my-nested-note',
            'utf8',
          );
          writeFileSync(join(upgTarget, 'notes.txt'), 'keep-my-root-note', 'utf8');
          const preCollideSnap = snapshotDirectoryDigests(upgTarget);

          const collideRes = runner.runPayload(runnerCollidePayload, upgTarget);
          expect(collideRes.status).not.toBe(0);
          expect(`${collideRes.stderr}\n${collideRes.stdout}`).toMatch(
            /Refusing to overwrite unowned file/i,
          );
          expect(snapshotDirectoryDigests(upgTarget)).toEqual(preCollideSnap);
          expect(readdirSync(upgTarget).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          const cleanUpgRes = runner.runPayload(runnerV114Payload, upgTarget);
          expect(cleanUpgRes.status, cleanUpgRes.stderr || cleanUpgRes.stdout).toBe(0);
          expect(existsSync(join(upgTarget, ...v112StaleRel))).toBe(false);
          expect(readFileSync(join(upgTarget, ...v114FreshRel), 'utf8')).toBe(
            'owned-v114-fresh-bundle',
          );
          expect(
            JSON.parse(readFileSync(join(upgTarget, 'resources', 'app', 'package.json'), 'utf8'))
              .version,
          ).toBe('1.1.4');
          expect(readFileSync(join(upgTarget, 'resources', 'user-note.txt'), 'utf8')).toBe(
            'keep-my-nested-note',
          );
          expect(readFileSync(join(upgTarget, 'notes.txt'), 'utf8')).toBe('keep-my-root-note');
          expect(readdirSync(upgTarget).filter((n) => n.startsWith('.joy-upgrade'))).toEqual([]);

          // Manifestless legacy upgrade (neither host-capabilities.json nor install-receipt.json)
          const manifestlessTarget = join(scratch, `r10-f1-manifestless-${runner.kind}`);
          cpSync(baseV114Payload, manifestlessTarget, { recursive: true });
          writeFileSync(
            join(manifestlessTarget, 'resources', 'app', 'package.json'),
            JSON.stringify(
              { name: '@joy-media/desktop', version: '1.1.2', main: 'dist/main/electron-entry.js' },
              null,
              2,
            ),
            'utf8',
          );
          rmSync(join(manifestlessTarget, 'host-capabilities.json'), { force: true });
          rmSync(join(manifestlessTarget, 'install-receipt.json'), { force: true });
          writeFileSync(
            join(manifestlessTarget, 'resources', 'user-note.txt'),
            'keep-manifestless-nested-note',
            'utf8',
          );

          const manifestlessUpgRes = runner.runPayload(runnerV114Payload, manifestlessTarget);
          expect(
            manifestlessUpgRes.status,
            manifestlessUpgRes.stderr || manifestlessUpgRes.stdout,
          ).toBe(0);
          expect(
            JSON.parse(
              readFileSync(join(manifestlessTarget, 'resources', 'app', 'package.json'), 'utf8'),
            ).version,
          ).toBe('1.1.4');
          expect(readFileSync(join(manifestlessTarget, 'resources', 'user-note.txt'), 'utf8')).toBe(
            'keep-manifestless-nested-note',
          );
        }

        // =========================================================================
        // Round 10 Finding #2 & Finding #3 (Interrupted uninstall retry + upgrade refusal
        // while `.joy-uninstall-journal.json` is active):
        // Hold `FileShare.None` on `joy-media.exe` (priority 32, deleted AFTER priority 30
        // `electron-entry.js` and priority 31 `resources/app/package.json`).
        // 1. First uninstall fails after deleting `package.json` and `electron-entry.js`,
        //    keeping `.joy-uninstall-journal.json`, `joy-media.exe`, and `uninstall.cmd`.
        // 2. Concurrent/interleaved upgrade attempts (`upgradeIsolatedWindowsApp`,
        //    `Setup-JoyMedia.ps1`, `Setup.cs`) refuse to modify the partially uninstalled
        //    directory while `.joy-uninstall-journal.json` is present.
        // 3. Releasing `joy-media.exe` allows uninstall retry to succeed cleanly (NOT
        //    returning `UNINSTALL_REFUSED`!) and removes `.joy-uninstall-journal.json`.
        // =========================================================================
        const retryNodeRoot = join(f1Boundary, 'programs', 'JOY-Retry-Node');
        installIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: retryNodeRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: baseV114Payload,
        });
        writeFileSync(
          join(retryNodeRoot, 'resources', 'user-note.txt'),
          'keep-across-node-retry',
          'utf8',
        );

        const releaseNodeExeLock = await acquireExclusiveWindowsFileLock(
          join(retryNodeRoot, 'joy-media.exe'),
          baseEnv,
        );
        try {
          expect(() =>
            uninstallIsolatedWindowsApp({
              boundaryRoot: f1Boundary,
              installRoot: retryNodeRoot,
              profileRoot: f1Profile,
              projectsRoot: f1Projects,
            }),
          ).toThrow();
          expect(existsSync(join(retryNodeRoot, 'resources', 'app', 'package.json'))).toBe(false);
          expect(
            existsSync(
              join(retryNodeRoot, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
            ),
          ).toBe(false);
          expect(existsSync(join(retryNodeRoot, '.joy-uninstall-journal.json'))).toBe(true);
          expect(existsSync(join(retryNodeRoot, 'joy-media.exe'))).toBe(true);
          expect(existsSync(join(retryNodeRoot, 'uninstall.cmd'))).toBe(true);
        } finally {
          await releaseNodeExeLock();
        }
        expect(existsSync(join(retryNodeRoot, '.joy-upgrade.lock'))).toBe(false);

        // Interleaved `upgradeIsolatedWindowsApp` refuses while `.joy-uninstall-journal.json` exists:
        let blockedUpgDuringUninst: unknown;
        try {
          upgradeIsolatedWindowsApp({
            boundaryRoot: f1Boundary,
            installRoot: retryNodeRoot,
            profileRoot: f1Profile,
            projectsRoot: f1Projects,
            payloadRoot: nodeV114Payload,
          });
        } catch (err) {
          blockedUpgDuringUninst = err;
        }
        expect(blockedUpgDuringUninst).toBeInstanceOf(IsolatedInstallError);
        expect((blockedUpgDuringUninst as IsolatedInstallError).code).toBe('UPGRADE_FAILED');
        expect((blockedUpgDuringUninst as IsolatedInstallError).message).toMatch(
          /pending uninstall journal/i,
        );

        // Retry `uninstallIsolatedWindowsApp` succeeds even though `package.json` & `electron-entry.js` are gone!
        const retriedNodeUninst = uninstallIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: retryNodeRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
        });
        expect(retriedNodeUninst.ok).toBe(true);
        expect(existsSync(join(retryNodeRoot, 'joy-media.exe'))).toBe(false);
        expect(existsSync(join(retryNodeRoot, 'uninstall.cmd'))).toBe(false);
        expect(existsSync(join(retryNodeRoot, '.joy-uninstall-journal.json'))).toBe(false);
        expect(existsSync(join(retryNodeRoot, '.joy-upgrade.lock'))).toBe(false);
        expect(readFileSync(join(retryNodeRoot, 'resources', 'user-note.txt'), 'utf8')).toBe(
          'keep-across-node-retry',
        );

        // Now test generated `uninstall.cmd` (`buildUninstallCmd()`) mid-uninstall lock & retry!
        const retryCmdDir = join(scratch, 'r10-f2-retry-cmd');
        cpSync(baseV114Payload, retryCmdDir, { recursive: true });
        writeFileSync(
          join(retryCmdDir, 'resources', 'user-note.txt'),
          'keep-across-cmd-retry',
          'utf8',
        );

        const releaseCmdExeLock = await acquireExclusiveWindowsFileLock(
          join(retryCmdDir, 'joy-media.exe'),
          baseEnv,
        );
        try {
          const firstCmdAttempt = runSandboxUninstallCmd(retryCmdDir);
          expect(firstCmdAttempt.status).not.toBe(0);
          expect(existsSync(join(retryCmdDir, 'resources', 'app', 'package.json'))).toBe(false);
          expect(
            existsSync(join(retryCmdDir, 'resources', 'app', 'dist', 'main', 'electron-entry.js')),
          ).toBe(false);
          expect(existsSync(join(retryCmdDir, '.joy-uninstall-journal.json'))).toBe(true);
          expect(existsSync(join(retryCmdDir, 'joy-media.exe'))).toBe(true);
          expect(existsSync(join(retryCmdDir, 'uninstall.cmd'))).toBe(true);
        } finally {
          await releaseCmdExeLock();
        }
        expect(existsSync(join(retryCmdDir, '.joy-upgrade.lock'))).toBe(false);

        // Interleaved `Setup-JoyMedia.ps1` and `Setup.cs` BOTH refuse while `.joy-uninstall-journal.json` is active!
        const ps1CheckPayload = makePs1Source('blocked-by-uninst-journal', '1.1.4');
        const ps1BlockedByUninst = runPs1(ps1CheckPayload, retryCmdDir);
        expect(ps1BlockedByUninst.status).not.toBe(0);
        expect(existsSync(join(retryCmdDir, '.joy-uninstall-journal.json'))).toBe(true);

        const csBlockedByUninst = runCs(baseV114Payload, retryCmdDir);
        expect(csBlockedByUninst.status).not.toBe(0);
        expect(existsSync(join(retryCmdDir, '.joy-uninstall-journal.json'))).toBe(true);

        // Retry `uninstall.cmd` after `joy-media.exe` is unlocked succeeds cleanly!
        const secondCmdAttempt = runSandboxUninstallCmd(retryCmdDir);
        expect(secondCmdAttempt.status, secondCmdAttempt.stderr || secondCmdAttempt.stdout).toBe(0);
        expect(existsSync(join(retryCmdDir, 'joy-media.exe'))).toBe(false);
        expect(existsSync(join(retryCmdDir, 'uninstall.cmd'))).toBe(false);
        expect(existsSync(join(retryCmdDir, '.joy-uninstall-journal.json'))).toBe(false);
        expect(existsSync(join(retryCmdDir, '.joy-upgrade.lock'))).toBe(false);
        expect(readFileSync(join(retryCmdDir, 'resources', 'user-note.txt'), 'utf8')).toBe(
          'keep-across-cmd-retry',
        );

        // =========================================================================
        // Round 10 Finding #3:
        // Continuous shared transaction lock (`Local\JoyMediaInstaller_<sha256>` +
        // `.joy-upgrade.lock`) prevents concurrent execution between upgrade and uninstall!
        // =========================================================================
        const concInstallRoot = join(f1Boundary, 'programs', 'JOY-Concurrent');
        installIsolatedWindowsApp({
          boundaryRoot: f1Boundary,
          installRoot: concInstallRoot,
          profileRoot: f1Profile,
          projectsRoot: f1Projects,
          payloadRoot: baseV114Payload,
        });
        expect(existsSync(join(concInstallRoot, '.joy-upgrade.lock'))).toBe(false);
        const preConcSnapshot = snapshotDirectoryDigests(concInstallRoot);

        // 1. Named mutex held (without `.joy-upgrade.lock` on disk) -> `uninstall.cmd` refuses!
        const concMutexName = computeExpectedInstallerMutexName(concInstallRoot);
        const releaseConcMutex = await acquireWindowsNamedMutex(concMutexName, baseEnv);
        try {
          // Prepare stripped uninstall.cmd copy outside snapshot comparison or restore after check:
          const origUninstallText = readFileSync(join(concInstallRoot, 'uninstall.cmd'), 'utf8');
          const mutexBlockedUninst = runSandboxUninstallCmd(concInstallRoot);
          expect(mutexBlockedUninst.status).not.toBe(0);
          expect(`${mutexBlockedUninst.stderr}\n${mutexBlockedUninst.stdout}`).toMatch(
            /already modifying the installation directory/i,
          );
          expect(existsSync(join(concInstallRoot, '.joy-uninstall-journal.json'))).toBe(false);
          writeFileSync(join(concInstallRoot, 'uninstall.cmd'), origUninstallText, 'utf8');
          expect(snapshotDirectoryDigests(concInstallRoot)).toEqual(preConcSnapshot);
        } finally {
          await releaseConcMutex();
        }

        // 2. `.joy-upgrade.lock` held exclusively (as held continuously by `uninstallIsolatedWindowsApp`
        //    and `uninstall.cmd` during deletion) -> `uninstallIsolatedWindowsApp`,
        //    `upgradeIsolatedWindowsApp`, `Setup-JoyMedia.ps1`, and `Setup.cs` ALL refuse!
        const concLockPath = join(concInstallRoot, '.joy-upgrade.lock');
        writeFileSync(concLockPath, 'active-transaction', 'utf8');
        const releaseConcFileLock = await acquireExclusiveWindowsFileLock(concLockPath, baseEnv);
        try {
          let lockedNodeUninstErr: unknown;
          try {
            uninstallIsolatedWindowsApp({
              boundaryRoot: f1Boundary,
              installRoot: concInstallRoot,
              profileRoot: f1Profile,
              projectsRoot: f1Projects,
            });
          } catch (err) {
            lockedNodeUninstErr = err;
          }
          expect(lockedNodeUninstErr).toBeInstanceOf(IsolatedInstallError);
          expect((lockedNodeUninstErr as IsolatedInstallError).code).toBe('UNINSTALL_REFUSED');

          let lockedNodeUpgErr: unknown;
          try {
            upgradeIsolatedWindowsApp({
              boundaryRoot: f1Boundary,
              installRoot: concInstallRoot,
              profileRoot: f1Profile,
              projectsRoot: f1Projects,
              payloadRoot: nodeV114Payload,
            });
          } catch (err) {
            lockedNodeUpgErr = err;
          }
          expect(lockedNodeUpgErr).toBeInstanceOf(IsolatedInstallError);
          expect((lockedNodeUpgErr as IsolatedInstallError).code).toBe('UPGRADE_FAILED');

          const lockedPs1Upg = runPs1(ps1CheckPayload, concInstallRoot);
          expect(lockedPs1Upg.status).not.toBe(0);
          expect(`${lockedPs1Upg.stderr}\n${lockedPs1Upg.stdout}`).toMatch(
            /already modifying the installation directory/i,
          );

          const lockedCsUpg = runCs(baseV114Payload, concInstallRoot);
          expect(lockedCsUpg.status).not.toBe(0);
          expect(`${lockedCsUpg.stderr}\n${lockedCsUpg.stdout}`).toMatch(
            /already modifying the installation directory/i,
          );
        } finally {
          await releaseConcFileLock();
          rmSync(concLockPath, { force: true });
        }

        // Once unlocked, `uninstall.cmd` removes the clean installation (including `install-receipt.json`) completely!
        const finalConcUninst = runSandboxUninstallCmd(concInstallRoot);
        expect(finalConcUninst.status, finalConcUninst.stderr || finalConcUninst.stdout).toBe(0);
        expect(existsSync(concInstallRoot)).toBe(false);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000,
  );
});

function stripHostIntegrationsFromUninstallCmd(uninstallSource: string): string {
  if (uninstallSource.includes('rem Host integration excluded in isolated test.')) {
    return uninstallSource;
  }
  const lines = uninstallSource.split(/\r?\n/);
  const beginIndex = lines.findIndex((line) => line.trim() === 'rem BEGIN_JOY_HOST_INTEGRATION');
  const endIndex = lines.findIndex((line) => line.trim() === 'rem END_JOY_HOST_INTEGRATION');
  if (beginIndex <= 0 || endIndex <= beginIndex) {
    throw new Error('Could not locate host integration block in uninstall.cmd');
  }
  const stripped = [
    ...lines.slice(0, beginIndex),
    'rem Host integration excluded in isolated test.',
    ...lines.slice(endIndex + 1),
  ].join('\r\n');
  if (
    /^rem\s+JOY_UNINSTALL_HOST_B64:/im.test(stripped) ||
    /JOY_UNINSTALL_HOST_ENABLED=1/i.test(stripped) ||
    /\breg(?:\.exe)?\s+(?:delete|add)\b/i.test(stripped) ||
    /Environment\]::(?:Get|Set)EnvironmentVariable/i.test(stripped) ||
    /%APPDATA%|%USERPROFILE%/i.test(stripped)
  ) {
    throw new Error('Stripped uninstall.cmd still contains host integration commands');
  }
  return stripped;
}

function stripHostIntegrationsFromSetupPs1(setupSource: string): string {
  const integrationStart = setupSource.indexOf('# Create Shortcuts');
  const integrationEnd = setupSource.indexOf(
    'Write-Host "JOY Media successfully installed!"',
    integrationStart,
  );
  if (integrationStart <= 0 || integrationEnd <= integrationStart) {
    throw new Error('Could not locate host integration block in Setup-JoyMedia.ps1');
  }
  return (
    setupSource.slice(0, integrationStart) +
    '# Host integration excluded in isolated test.\r\n' +
    setupSource.slice(integrationEnd)
  );
}

function computeExpectedInstallerMutexName(targetDir: string): string {
  const canonical = realpathSync
    .native(targetDir)
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
  const sha = createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
  return `Local\\JoyMediaInstaller_${sha}`;
}

function computeEntryFingerprintForTest(entryPath: string): string {
  const info = lstatSync(entryPath);
  if (info.isSymbolicLink()) {
    throw new Error(`Symlink forbidden in test fingerprint: ${entryPath}`);
  }
  if (!info.isDirectory()) {
    const raw = readFileSync(entryPath);
    const sha = createHash('sha256').update(raw).digest('hex');
    return `file:${raw.byteLength}:${sha}`;
  }
  const lines: string[] = [];
  const walk = (currentDir: string, prefix: string) => {
    for (const childName of readdirSync(currentDir)) {
      const childPath = join(currentDir, childName);
      const rel = prefix ? `${prefix}/${childName}` : childName;
      const relLower = rel.toLowerCase();
      const childInfo = lstatSync(childPath);
      if (childInfo.isSymbolicLink()) {
        throw new Error(`Symlink forbidden in test directory fingerprint: ${childPath}`);
      }
      if (childInfo.isDirectory()) {
        lines.push(`D:${relLower}\n`);
        walk(childPath, rel);
      } else {
        const raw = readFileSync(childPath);
        const sha = createHash('sha256').update(raw).digest('hex');
        lines.push(`F:${relLower}:${raw.byteLength}:${sha}\n`);
      }
    }
  };
  walk(entryPath, '');
  lines.sort();
  const manifestSha = createHash('sha256')
    .update(Buffer.from(lines.join(''), 'utf8'))
    .digest('hex');
  return `dir:${manifestSha}`;
}

function collectRelativeFileEntriesForTest(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (currentDir: string, prefix: string) => {
    for (const childName of readdirSync(currentDir)) {
      if (!prefix && childName.startsWith('.joy-upgrade')) {
        continue;
      }
      const childPath = join(currentDir, childName);
      const rel = prefix ? `${prefix}/${childName}` : childName;
      const info = lstatSync(childPath);
      if (info.isSymbolicLink()) {
        throw new Error(`Symlink forbidden in test relative walk: ${childPath}`);
      }
      if (info.isDirectory()) {
        walk(childPath, rel);
      } else {
        results.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return results.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

function computeStageDigestsForTest(
  stageDir: string,
  entryNames: readonly string[],
): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const name of [...entryNames].sort()) {
    digests[name] = computeEntryFingerprintForTest(join(stageDir, ...name.split('/')));
  }
  return digests;
}

function writeStageWitnessForTest(
  stageDir: string,
  digests: Readonly<Record<string, string>>,
  movedNames: readonly string[],
): void {
  const ordered: Record<string, string> = {};
  for (const key of Object.keys(digests).sort()) {
    ordered[key] = digests[key] ?? '';
  }
  writeFileSync(
    join(stageDir, '.joy-stage-fingerprints.json'),
    `${JSON.stringify(ordered)}\n`,
    'utf8',
  );
  if (movedNames.length > 0) {
    const movedDir = join(stageDir, '.joy-moved');
    mkdirSync(movedDir, { recursive: true });
    for (const movedName of movedNames) {
      const markerPath = join(movedDir, ...movedName.split('/'));
      mkdirSync(dirname(markerPath), { recursive: true });
      writeFileSync(markerPath, `${digests[movedName] ?? ''}\n`, 'utf8');
    }
  }
}

function simulateMidSwapHardKill(installDir: string, tokenSeed: string): void {
  const preExistingNames = collectRelativeFileEntriesForTest(installDir);
  const token = /^[0-9a-f]{32}$/.test(tokenSeed)
    ? tokenSeed
    : createHash('md5').update(tokenSeed).digest('hex');
  const backupDirName = `.joy-upgrade-backup-${token}`;
  const stageDirName = `.joy-upgrade-stage-${token}`;
  const backupDir = join(installDir, backupDirName);
  const stageDir = join(installDir, stageDirName);
  mkdirSync(backupDir, { recursive: true });

  const seedRoot = mkdtempSync(join(tmpdir(), 'joy-midswap-seed-'));
  try {
    cpSync(createDisposableWindowsPayload(seedRoot, '1.1.4'), stageDir, { recursive: true });
  } finally {
    rmSync(seedRoot, { recursive: true, force: true });
  }
  writeFileSync(join(stageDir, 'half-new-only.dat'), 'did-not-exist-in-v112', 'utf8');
  writeHostCapabilitiesManifest(stageDir, '1.1.4');

  const stageEntries = collectRelativeFileEntriesForTest(stageDir);
  const stageDigests = computeStageDigestsForTest(stageDir, stageEntries);
  const replaceNames = Array.from(new Set([...preExistingNames, ...stageEntries])).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );

  // Move live joy-media.exe, bin/*, resources/*, and icudtl.dat into backup (leaving zero direct live JOY
  // markers in root so qualification MUST rely on .joy-upgrade-journal.json, while remaining preExisting
  // entries stay in installDir as Case C), and move staged icudtl.dat (Case B) + half-new-only.dat into
  // installDir with cryptographic stage witnesses to exercise full deterministic rollback.
  for (const rel of preExistingNames.filter(
    (p) =>
      p === 'joy-media.exe' ||
      p === 'icudtl.dat' ||
      p.startsWith('bin/') ||
      p.startsWith('resources/'),
  )) {
    const src = join(installDir, ...rel.split('/'));
    if (existsSync(src)) {
      const dst = join(backupDir, ...rel.split('/'));
      mkdirSync(dirname(dst), { recursive: true });
      renameSync(src, dst);
    }
  }
  rmSync(join(installDir, 'bin'), { recursive: true, force: true });
  rmSync(join(installDir, 'resources'), { recursive: true, force: true });
  writeStageWitnessForTest(stageDir, stageDigests, ['icudtl.dat', 'half-new-only.dat']);
  renameSync(join(stageDir, 'icudtl.dat'), join(installDir, 'icudtl.dat'));
  renameSync(join(stageDir, 'half-new-only.dat'), join(installDir, 'half-new-only.dat'));

  const journal = {
    schemaVersion: 1,
    product: 'joy-media',
    mode: 'upgrade',
    phase: 'swapping',
    token,
    stageDir: stageDirName,
    backupDir: backupDirName,
    stageEntries,
    stageDigests,
    replaceNames,
    preExistingNames,
  };
  writeFileSync(
    join(installDir, '.joy-upgrade-journal.json'),
    `${JSON.stringify(journal, null, 2)}\n`,
    'utf8',
  );
}

async function acquireWindowsNamedMutex(
  mutexName: string,
  env: NodeJS.ProcessEnv,
): Promise<() => Promise<void>> {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-NonInteractive',
      '-Command',
      `$m = New-Object System.Threading.Mutex($false, '${mutexName.replace(/'/g, "''")}'); $ok = $m.WaitOne(5000, $false); if (-not $ok) { throw 'Could not acquire test mutex' }; try { [Console]::Out.WriteLine('MUTEX_LOCKED'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } finally { try { $m.ReleaseMutex() } catch {}; $m.Dispose() }`,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    },
  );
  await new Promise<void>((resolveReady, rejectReady) => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('MUTEX_LOCKED')) resolveReady();
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', rejectReady);
    child.once('exit', (code) => {
      if (!stdout.includes('MUTEX_LOCKED')) {
        rejectReady(new Error(`Mutex helper exited early (${String(code)}): ${stderr}`));
      }
    });
  });

  return async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
      child.stdin.write('release\n');
      child.stdin.end();
    });
  };
}

/**
 * Holds a genuine Windows `FileShare.None` handle (`dwShareMode = 0`) in a helper PowerShell
 * process until the returned release callback is awaited. Unlike Node/libuv `fs.openSync` (which
 * sets `FILE_SHARE_DELETE`), `FileShare.None` causes `Directory.Move` on any ancestor directory
 * to fail with an OS sharing/access violation without needing any test hook in production code.
 */
async function acquireExclusiveWindowsFileLock(
  filePath: string,
  env: NodeJS.ProcessEnv,
): Promise<() => Promise<void>> {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-NonInteractive',
      '-Command',
      `$fs = [System.IO.File]::Open('${filePath.replace(/'/g, "''")}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); try { [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } finally { $fs.Dispose() }`,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    },
  );
  await new Promise<void>((resolveReady, rejectReady) => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('LOCKED')) resolveReady();
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', rejectReady);
    child.once('exit', (code) => {
      if (!stdout.includes('LOCKED')) {
        rejectReady(new Error(`Lock helper exited early (${String(code)}): ${stderr}`));
      }
    });
  });

  return async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
      child.stdin.write('release\n');
      child.stdin.end();
    });
  };
}
