import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  IsolatedInstallError,
  assertDisjointSandboxRoots,
  assertIsolatedSandboxTarget,
  bareImportSpecifiers,
  installIsolatedWindowsApp,
  locateInstalledPackage,
  missingEntryPoints,
  packageEntryPoints,
  packageNameOf,
  readWorkspacePackages,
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

function createDisposableWindowsPayload(root: string, version: string): string {
  const payloadDir = join(root, `payload-v${version}`);
  const files: Record<string, string> = {
    'joy-media.exe': `MZ-JOY-MEDIA-${version}`,
    'bin/joy-cli-node.exe': `MZ-NODE-X64-${version}`,
    'bin/joy.cmd': `@echo off\r\nrem joy-v${version}\r\n`,
    'bin/joy-media.cmd': `@echo off\r\nrem joy-media-v${version}\r\n`,
    'resources/app/package.json': JSON.stringify(
      { name: '@joy-media/desktop', version, main: 'dist/main/electron-entry.js' },
      null,
      2,
    ),
    'resources/app/renderer/headless-render.html': `<!doctype html><title>JOY ${version}</title>`,
    'resources/app/cli/joy-media-bundle.mjs': `export const CLI_VERSION = ${JSON.stringify(version)};\n`,
    'resources/app/worker/joy-worker.exe': `MZ-WORKER-X64-${version}`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(payloadDir, ...rel.split('/'));
    mkdirSync(resolve(dest, '..'), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  }
  return payloadDir;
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
});
