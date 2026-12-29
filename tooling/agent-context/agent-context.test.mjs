import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import {
  analyzeEditorChunkImpact,
  analyzeFilesImpact,
  DEFAULT_REPO_ROOT,
  detectConditionalPolicyGates,
  extractImportSpecifiers,
  loadRepoFileIndex,
  loadWorkspaceGraph,
  parseVitestAliases,
  resolvePackageQuery,
  suggestPlaywrightSpecs,
  traceDesktopIpc,
} from './workspace-graph.mjs';
import {
  computeAdaptiveWorkers,
  parseTestTargetArgs,
  resolveTestExecutionPlan,
} from './test-target.mjs';

const CONTEXT_CLI = path.join(DEFAULT_REPO_ROOT, 'tooling/agent-context/context.mjs');
const TEST_TARGET_CLI = path.join(DEFAULT_REPO_ROOT, 'tooling/agent-context/test-target.mjs');

test('loadWorkspaceGraph maps all 47 packages, 74 Vitest aliases, and tsconfig drift', () => {
  const graph = loadWorkspaceGraph(DEFAULT_REPO_ROOT);
  assert.equal(graph.packages.length, 47);

  const aliases = parseVitestAliases(DEFAULT_REPO_ROOT);
  assert.equal(aliases.length, 74);
  assert.ok(
    aliases.some(
      (a) =>
        a.specifier === '@joy-media/provider-oauth' &&
        a.target === 'packages/provider-oauth/src/index.ts',
    ),
    'must include @joy-media/provider-oauth alias',
  );
  assert.ok(
    aliases.some(
      (a) =>
        a.specifier === '@joy-media/renderer-pixi/text-direction' &&
        a.target === 'packages/renderer-pixi/src/text-direction.ts',
    ),
    'must parse multi-line Vitest subpath aliases with trailing commas',
  );

  const cliPkg = resolvePackageQuery(graph, 'cli');
  assert.ok(cliPkg);
  assert.equal(cliPkg.name, '@joy-media/cli');
  assert.ok(cliPkg.depsOnlyInPkgJson.includes('@joy-media/export-core'));
  assert.ok(cliPkg.allDeps.includes('@joy-media/export-core'));

  const openrouter = resolvePackageQuery(graph, 'adapter-openrouter');
  assert.ok(openrouter);
  assert.equal(openrouter.inRootTsconfig, false);

  const schema = resolvePackageQuery(graph, '@joy-media/project-schema');
  assert.ok(schema);
  assert.ok(schema.reverseClosure.length >= 35);
  assert.equal(resolvePackageQuery(graph, 'nonexistent-package-xyz'), null);
});

test('loadRepoFileIndex includes tooling/release Vitest suites and skips build/agent dirs', () => {
  const fileIndex = loadRepoFileIndex(DEFAULT_REPO_ROOT);
  assert.ok(fileIndex.vitestFiles.length >= 1600);
  assert.ok(fileIndex.vitestFiles.includes('tooling/release/src/ci-runner-policy.test.ts'));
  assert.ok(fileIndex.vitestFiles.includes('tooling/release/src/version-sources.test.ts'));
  assert.ok(fileIndex.nodeTestFiles.includes('apps/editor-web/bundle-policy.test.mjs'));
  assert.ok(fileIndex.playwrightFiles.length >= 40);
  assert.ok(!fileIndex.allFiles.some((f) => f.startsWith('apps/desktop/renderer/')));
  assert.ok(!fileIndex.allFiles.some((f) => f.startsWith('.agent/')));
});

test('extractImportSpecifiers handles ESM, side-effect, dynamic, and ignores comments quickly', () => {
  const sample = [
    '// import { fake } from "ignored-line-comment";',
    '/* export * from "ignored-block-comment"; */',
    "import type { Foo } from '@joy-media/project-schema';",
    "import './side-effect.css';",
    "export { bar,\n  baz } from './local-helper.js';",
    'export const LARGE_EXPORT = ' + JSON.stringify('x'.repeat(20_000)) + ';',
    "const lazy = () => import('@joy-media/renderer-pixi/browser');",
    "const cjs = require('./legacy.cjs');",
  ].join('\n');

  const t0 = performance.now();
  const specs = extractImportSpecifiers(sample);
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 50, `expected linear non-backtracking scan (<50ms), took ${elapsed}ms`);
  assert.deepEqual(specs.sort(), [
    './legacy.cjs',
    './local-helper.js',
    './side-effect.css',
    '@joy-media/project-schema',
    '@joy-media/renderer-pixi/browser',
  ]);
});

test('analyzeEditorChunkImpact mirrors editorChunk and flags Pixi/cycle bundle hazards', () => {
  const routing = analyzeEditorChunkImpact(
    'apps/editor-web/src/destination-routing.ts',
    [{ file: 'apps/editor-web/src/workspace.ts' }],
    ['./workspace.js'],
    DEFAULT_REPO_ROOT,
  );
  assert.equal(routing?.chunk, 'joy-platform');
  assert.deepEqual(routing?.warnings, []);

  const cycleHazard = analyzeEditorChunkImpact(
    'apps/editor-web/src/destination-routing.ts',
    [{ file: 'apps/editor-web/src/TimelinePanel.tsx' }],
    ['./TimelinePanel.js'],
    DEFAULT_REPO_ROOT,
  );
  assert.ok(cycleHazard?.warnings.some((w) => w.includes('CHUNK_CYCLE_RISK')));

  const pixiHazard = analyzeEditorChunkImpact(
    'apps/editor-web/src/main.tsx',
    [{ file: 'packages/renderer-pixi/src/browser.ts' }],
    ['pixi.js'],
    DEFAULT_REPO_ROOT,
  );
  assert.ok(pixiHazard?.warnings.some((w) => w.includes('EAGER_PIXI_STARTUP_RISK')));
});

test('analyzeFilesImpact avoids 32-file barrel fanout and detects policy gates + single-project Playwright', () => {
  const impact = analyzeFilesImpact(['apps/desktop/src/origin-policy.ts'], {
    repoRoot: DEFAULT_REPO_ROOT,
    includeCrossPackage: false,
  });
  assert.ok(impact.tests.primaryVitest.includes('apps/desktop/src/origin-policy.test.ts'));
  assert.ok(
    impact.tests.primaryVitest.length <= 10,
    `expected bounded 1-hop suites (<=10 vs 32 in vitest related), got ${impact.tests.primaryVitest.length}`,
  );
  assert.ok(
    !impact.tests.primaryVitest.some((f) => f.endsWith('-electron.test.ts')),
    'default 1-hop resolution must skip heavy *-electron.test.ts suites unless --impact is set',
  );

  const gates = detectConditionalPolicyGates([
    'apps/editor-web/src/destination-routing.ts',
    'apps/cli/src/version.ts',
    'ops/self-hosted/linux-runner/README.md',
  ]);
  assert.deepEqual(gates.nodeTestGates, ['apps/editor-web/bundle-policy.test.mjs']);
  assert.deepEqual(gates.vitestGates, [
    'tooling/release/src/ci-runner-policy.test.ts',
    'tooling/release/src/version-sources.test.ts',
  ]);

  const fileIndex = loadRepoFileIndex(DEFAULT_REPO_ROOT);
  const firstE2e = fileIndex.playwrightFiles.find((f) => f.startsWith('tests/e2e/'));
  assert.ok(firstE2e);
  const pwHints = suggestPlaywrightSpecs([firstE2e], fileIndex);
  assert.equal(pwHints.length, 1);
  assert.ok(
    pwHints[0].command.includes('--project=desktop-primary'),
    'must include --project=desktop-primary to prevent 7x viewport fanout',
  );
});

test('traceDesktopIpc resolves literal channels, constant-aliased channels, and preload methods', () => {
  const summary = traceDesktopIpc(DEFAULT_REPO_ROOT, '');
  assert.equal(summary.mode, 'summary');
  assert.ok(summary.totalAllowlistedChannels >= 170);

  const acpTrace = traceDesktopIpc(DEFAULT_REPO_ROOT, 'acp.prompt');
  assert.equal(acpTrace.mode, 'trace');
  const promptChannel = acpTrace.channels.find((c) => c.channel === 'desktop.acp.prompt');
  assert.ok(promptChannel);
  assert.equal(promptChannel.family, 'acp');
  assert.ok(promptChannel.mainHandlers.some((loc) => loc.includes('ipc-handlers.ts:')));
  assert.ok(promptChannel.rendererCallers.length > 0);
  assert.ok(promptChannel.tests.length > 0);

  const waveformTrace = traceDesktopIpc(DEFAULT_REPO_ROOT, 'waveform');
  const peakChannel = waveformTrace.channels.find(
    (c) => c.channel === 'desktop.media.get-waveform-peaks',
  );
  assert.ok(peakChannel);
  assert.equal(peakChannel.constantName, 'WAVEFORM_PEAK_READ_CHANNEL');
  assert.ok(peakChannel.mainHandlers.some((loc) => loc.includes('ipc-handlers.ts:')));
});

test('parseTestTargetArgs & computeAdaptiveWorkers defeat pnpm `--` trap and enforce worker caps', () => {
  assert.equal(computeAdaptiveWorkers(1, undefined), 1);
  assert.equal(computeAdaptiveWorkers(2, undefined), 1);
  assert.equal(computeAdaptiveWorkers(3, undefined), 2);
  assert.equal(computeAdaptiveWorkers(25, undefined), 2);
  assert.equal(computeAdaptiveWorkers(1, '4'), 4);
  assert.equal(computeAdaptiveWorkers(10, '99'), 4);

  const parsed = parseTestTargetArgs([
    'desktop',
    '--',
    'apps/desktop/src/origin-policy.test.ts',
    '--testNamePattern',
    'allows loopback',
  ]);
  assert.deepEqual(parsed.targets, ['desktop', 'apps/desktop/src/origin-policy.test.ts']);
  assert.equal(parsed.testNamePattern, 'allows loopback');

  const plan = resolveTestExecutionPlan(parsed, DEFAULT_REPO_ROOT);
  assert.deepEqual(plan.vitestFiles, ['apps/desktop/src/origin-policy.test.ts']);
  assert.equal(plan.workers, 1);

  const pkgRelPlan = resolveTestExecutionPlan(
    parseTestTargetArgs(['desktop', '--', 'src/origin-policy.test.ts']),
    DEFAULT_REPO_ROOT,
  );
  assert.deepEqual(pkgRelPlan.vitestFiles, ['apps/desktop/src/origin-policy.test.ts']);
  assert.equal(pkgRelPlan.workers, 1);

  assert.throws(() => parseTestTargetArgs(['--watch']), /Watch mode is disabled/);
});

test('context.mjs CLI subcommands emit valid JSON cleanly and quickly', () => {
  for (const args of [
    ['map', '--kind', 'app', '--json'],
    ['pkg', 'commands', '--json'],
    ['impact', 'apps/editor-web/src/destination-routing.ts', '--json'],
    ['ipc', 'acp.prompt', '--json'],
    ['scripts', 'desktop', '--json'],
  ]) {
    const res = spawnSync(process.execPath, [CONTEXT_CLI, ...args], {
      cwd: DEFAULT_REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `context.mjs ${args.join(' ')} failed: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(typeof payload.elapsedMs, 'number');
  }
});

test('test-target.mjs executes scoped alias-preserving Vitest on packages without local vitest.config.ts', () => {
  const noArgs = spawnSync(process.execPath, [TEST_TARGET_CLI], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(noArgs.status, 1);

  const runRes = spawnSync(
    process.execPath,
    [
      TEST_TARGET_CLI,
      'packages/playback-engine/src/diagnostics.test.ts',
      'tooling/release/src/version-sources.test.ts',
      '--json',
    ],
    {
      cwd: DEFAULT_REPO_ROOT,
      encoding: 'utf8',
    },
  );
  assert.equal(runRes.status, 0, `test-target.mjs failed: ${runRes.stderr}\n${runRes.stdout}`);
  const receipt = JSON.parse(runRes.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.workers, 1);
  assert.deepEqual(receipt.vitestFiles, [
    'packages/playback-engine/src/diagnostics.test.ts',
    'tooling/release/src/version-sources.test.ts',
  ]);

  const bundlePolicyRes = spawnSync(
    process.execPath,
    [TEST_TARGET_CLI, 'apps/editor-web/bundle-policy.test.mjs', '--json'],
    {
      cwd: DEFAULT_REPO_ROOT,
      encoding: 'utf8',
    },
  );
  assert.equal(
    bundlePolicyRes.status,
    0,
    `bundle-policy via test-target.mjs failed: ${bundlePolicyRes.stderr}\n${bundlePolicyRes.stdout}`,
  );
  const bundleReceipt = JSON.parse(bundlePolicyRes.stdout);
  assert.equal(bundleReceipt.ok, true);
  assert.deepEqual(bundleReceipt.nodeTestFiles, ['apps/editor-web/bundle-policy.test.mjs']);
});
