import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectGitChangedFiles,
  executeBuildPlan,
  isIgnoredPath,
  loadWorkspaceGraph,
  parseCliArgs,
  parseJsonc,
  resolveBuildPlan,
  resolvePackageQuery,
} from './affected-build.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('parseJsonc strips single-line comments, block comments, and trailing commas', () => {
  const raw = `{
    // line comment with "quotes"
    "url": "https://example.com//not-a-comment",
    /* multi-line
       block comment */
    "items": [1, 2, 3,],
  }`;
  assert.deepEqual(parseJsonc(raw), {
    url: 'https://example.com//not-a-comment',
    items: [1, 2, 3],
  });
});

test('loadWorkspaceGraph maps all 47 workspace packages and unions package.json deps with tsconfig references', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  assert.equal(graph.packages.size, 47);
  assert.equal(graph.topologicalOrder.length, 47);

  // Verify topological invariants: every dependency precedes its dependent.
  const indexByDir = new Map(graph.topologicalOrder.map((dir, i) => [dir, i]));
  for (const [dir, node] of graph.packages) {
    for (const dep of node.deps) {
      assert.ok(
        indexByDir.get(dep) < indexByDir.get(dir),
        `Expected ${dep} to precede ${dir} in topological order`,
      );
    }
  }

  // Verify known package.json-only edges missing from tsconfig references are captured.
  assert.ok(graph.packages.get('apps/cli').deps.has('packages/export-core'));
  assert.ok(graph.packages.get('apps/cli').deps.has('packages/expression-core'));
  assert.ok(graph.packages.get('packages/playback-engine').deps.has('packages/render-ir'));
  assert.ok(graph.packages.get('packages/adapter-openrouter').deps.has('packages/provider-sdk'));

  // Verify known tsconfig-only edges absent from package.json dependencies are captured.
  assert.ok(graph.packages.get('tooling/host-parity').deps.has('apps/cli'));
  assert.ok(graph.packages.get('tooling/host-parity').deps.has('apps/editor-web'));
  assert.ok(graph.packages.get('packages/render-ir').deps.has('packages/project-schema'));

  // Verify cross-package build script edge (`apps/account-web` -> `apps/site`).
  assert.ok(graph.packages.get('apps/account-web').deps.has('apps/site'));
});

test('resolvePackageQuery resolves full names, short names, and workspace directories', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  assert.equal(resolvePackageQuery(graph, '@joy-media/desktop'), 'apps/desktop');
  assert.equal(resolvePackageQuery(graph, 'desktop'), 'apps/desktop');
  assert.equal(resolvePackageQuery(graph, 'apps/desktop'), 'apps/desktop');
  assert.equal(resolvePackageQuery(graph, 'media-core'), 'packages/media-core');
  assert.throws(() => resolvePackageQuery(graph, 'nonexistent-pkg'), /Unknown workspace package/);
});

test('parseCliArgs handles pnpm literal -- separator, flags, and defaults', () => {
  const parsed = parseCliArgs([
    '--',
    'typecheck',
    '--pkg',
    'desktop,cli',
    '--base=origin/main',
    '--json',
  ]);
  assert.equal(parsed.mode, 'typecheck');
  assert.deepEqual(parsed.pkgQueries, ['desktop', 'cli']);
  assert.equal(parsed.baseRef, 'origin/main');
  assert.equal(parsed.json, true);
  assert.equal(parsed.changed, true);

  const defaultArgs = parseCliArgs([]);
  assert.equal(defaultArgs.mode, 'build');
  assert.equal(defaultArgs.changed, true);
  assert.equal(defaultArgs.all, false);
});

test('resolveBuildPlan scopes leaf package edits without triggering editor-web vite build', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const plan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['apps/desktop/src/main/ipc-handlers.ts'],
    outputExists: () => true,
  });

  assert.equal(plan.noop, false);
  assert.equal(plan.all, false);
  assert.deepEqual(plan.dirtyPackages, ['apps/desktop']);
  assert.deepEqual(plan.affectedPackages, ['apps/desktop']);
  assert.deepEqual(plan.tscTargets, ['apps/desktop']);
  assert.deepEqual(
    plan.postSteps.map((s) => s.dir),
    ['apps/desktop'],
  );
});

test('resolveBuildPlan propagates reverse closure across package.json + tsconfig edges', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const plan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['packages/media-core/src/index.ts'],
    outputExists: () => true,
  });

  assert.deepEqual(plan.dirtyPackages, ['packages/media-core']);
  assert.deepEqual(plan.affectedPackages, [
    'packages/media-core',
    'apps/editor-web',
    'tooling/host-parity',
  ]);
  assert.deepEqual(plan.tscTargets, [
    'packages/media-core',
    'apps/editor-web',
    'tooling/host-parity',
  ]);
  assert.deepEqual(
    plan.postSteps.map((s) => s.dir),
    ['apps/editor-web'],
  );
});

test('resolveBuildPlan keeps test-only edits local to owning package without downstream fanout', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const plan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['packages/project-schema/src/v1.test.ts'],
    outputExists: () => true,
  });

  assert.deepEqual(plan.localOnlyDirty, ['packages/project-schema']);
  assert.deepEqual(plan.propagatingDirty, []);
  assert.deepEqual(plan.affectedPackages, ['packages/project-schema']);
  assert.deepEqual(plan.tscTargets, ['packages/project-schema']);
  assert.deepEqual(plan.postSteps, []);
});

test('resolveBuildPlan skips docs/ignored files and escalates on root config edits', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  assert.equal(isIgnoredPath('packages/audio-core/dist/index.js'), true);
  assert.equal(isIgnoredPath('packages/audio-core/tsconfig.tsbuildinfo'), true);
  assert.equal(isIgnoredPath('.codegraph/index.db'), true);

  const cleanPlan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: [
      'README.md',
      'packages/project-schema/README.md',
      'packages/audio-core/dist/index.js',
      'tooling/fast-build/affected-build.mjs',
    ],
    outputExists: () => true,
  });
  assert.equal(cleanPlan.noop, true);
  assert.deepEqual(cleanPlan.tscTargets, []);
  assert.deepEqual(cleanPlan.postSteps, []);

  const escalated = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['tsconfig.base.json'],
    outputExists: () => true,
  });
  assert.equal(escalated.all, true);
  assert.match(escalated.escalationReason ?? '', /tsconfig\.base\.json/);
  assert.equal(escalated.affectedPackages.length, 47);
  // 45 composite/tsc-b projects (44 root refs + packages/adapter-openrouter; excludes site & account-web).
  assert.equal(escalated.tscTargets.length, 45);
  assert.deepEqual(escalated.postSteps.map((s) => s.dir).sort(), [
    'apps/account-web',
    'apps/cli',
    'apps/desktop',
    'apps/editor-web',
    'apps/site',
  ]);
});

test('resolveBuildPlan prepends missing upstream tsc outputs on cold checkouts', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const plan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['packages/playback-engine/src/index.ts'],
    outputExists: (relOutDir) => relOutDir !== 'packages/render-ir/dist',
  });

  assert.ok(plan.missingUpstreamTsc.includes('packages/render-ir'));
  const irIdx = plan.tscTargets.indexOf('packages/render-ir');
  const pbIdx = plan.tscTargets.indexOf('packages/playback-engine');
  assert.ok(irIdx >= 0 && pbIdx > irIdx, 'missing upstream render-ir must precede playback-engine');
});

test('resolveBuildPlan handles apps/account-web via --noEmit in targeted typecheck without polluting dist', () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const tcPlan = resolveBuildPlan(graph, {
    mode: 'typecheck',
    changedFiles: ['apps/account-web/src/App.tsx'],
    outputExists: () => true,
  });

  assert.deepEqual(tcPlan.tscTargets, []);
  assert.deepEqual(tcPlan.noEmitTargets, ['apps/account-web']);
  assert.deepEqual(tcPlan.postSteps, []);

  const siteBuildPlan = resolveBuildPlan(graph, {
    mode: 'build',
    changedFiles: ['apps/site/src/render.mjs'],
    outputExists: () => true,
  });
  assert.deepEqual(siteBuildPlan.affectedPackages, ['apps/site', 'apps/account-web']);
  assert.deepEqual(
    siteBuildPlan.postSteps.map((s) => s.dir),
    ['apps/site', 'apps/account-web'],
  );
});

test('collectGitChangedFiles parses NUL-delimited status, renames, and base diffs', () => {
  const calls = [];
  const files = collectGitChangedFiles(REPO_ROOT, {
    baseRef: 'origin/main',
    execGit: (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'status') {
        return Buffer.from(
          ' M apps/desktop/src/ipc.ts\0R  apps/cli/src/new.ts\0apps/cli/src/old.ts\0?? packages/media-core/src/added.ts\0',
        );
      }
      return Buffer.from('packages/audio-core/src/index.ts\0');
    },
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(files, [
    'apps/cli/src/new.ts',
    'apps/cli/src/old.ts',
    'apps/desktop/src/ipc.ts',
    'packages/audio-core/src/index.ts',
    'packages/media-core/src/added.ts',
  ]);
});

test('executeBuildPlan collapses multiple affected packages into 1 tsc -b invocation + targeted post-steps', async () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const plan = resolveBuildPlan(graph, {
    mode: 'build',
    pkgQueries: ['desktop', 'cli'],
    outputExists: () => true,
  });

  const spawned = [];
  const result = await executeBuildPlan(graph, plan, {
    sequential: true,
    runner: async ({ cmd, args, cwd }) => {
      spawned.push({ cmd, args, cwd });
      return { exitCode: 0, durationMs: 5, stdout: '', stderr: '' };
    },
  });

  assert.equal(result.ok, true);
  // 1 single `tsc -b` call covering apps/desktop, apps/cli, and tooling/host-parity + 2 post-steps (desktop, cli).
  assert.equal(spawned.length, 3);
  assert.ok(spawned[0].args.includes('-b'));
  assert.ok(spawned[0].args.includes('apps/cli'));
  assert.ok(spawned[0].args.includes('apps/desktop'));
  assert.ok(spawned[0].args.includes('tooling/host-parity'));
  assert.deepEqual(spawned[1].args, ['scripts/bundle.mjs']);
  assert.deepEqual(spawned[2].args, ['scripts/copy-static.mjs']);
});

test('resolveBuildPlan respects --only flag and executeBuildPlan propagates step failures', async () => {
  const graph = loadWorkspaceGraph(REPO_ROOT);
  const onlyPlan = resolveBuildPlan(graph, {
    mode: 'build',
    only: true,
    pkgQueries: ['media-core'],
    outputExists: () => true,
  });
  assert.deepEqual(onlyPlan.affectedPackages, ['packages/media-core']);
  assert.deepEqual(onlyPlan.tscTargets, ['packages/media-core']);
  assert.deepEqual(onlyPlan.postSteps, []);

  const failResult = await executeBuildPlan(graph, onlyPlan, {
    runner: async () => ({ exitCode: 2, durationMs: 4, stdout: '', stderr: 'TS2322' }),
  });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.exitCode, 2);
});
