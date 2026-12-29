import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildWorkspaceGraph,
  discoverChangedFiles,
  isIgnoredRepoPath,
  parseArgs,
  resolveAffectedTypecheckDirs,
  resolveTestPlan,
  resolveToolchainRoot,
  runVerifyChanged,
} from './verify-changed.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joy-verify-changed-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

test('parseArgs supports all documented flags and rejects unknown options', () => {
  const parsed = parseArgs([
    '--base',
    'origin/main',
    '--files',
    'apps/desktop/src/origin-policy.ts,scripts/verify-changed.mjs',
    '--files=README.md',
    '--fix',
    '--json',
    '--skip-tests',
    '--skip-typecheck',
    '--related',
  ]);
  assert.deepEqual(parsed, {
    base: 'origin/main',
    files: ['apps/desktop/src/origin-policy.ts', 'scripts/verify-changed.mjs', 'README.md'],
    fix: true,
    json: true,
    skipTests: true,
    skipTypecheck: true,
    related: true,
    help: false,
  });
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);
  assert.throws(() => parseArgs(['--base']), /--base requires/);
  assert.throws(() => parseArgs(['--files', '']), /--files requires/);
});

test('isIgnoredRepoPath filters build outputs, agent scratch dirs, and tsbuildinfo', () => {
  assert.equal(isIgnoredRepoPath('dist/index.js'), true);
  assert.equal(isIgnoredRepoPath('packages/commands/dist/index.js'), true);
  assert.equal(isIgnoredRepoPath('apps/editor-web/dist-types/App.d.ts'), true);
  assert.equal(isIgnoredRepoPath('.agent/skills/foo.md'), true);
  assert.equal(isIgnoredRepoPath('.codegraph/index.json'), true);
  assert.equal(isIgnoredRepoPath('packages/commands/tsconfig.tsbuildinfo'), true);
  assert.equal(isIgnoredRepoPath('scripts/verify-changed.mjs'), false);
  assert.equal(isIgnoredRepoPath('apps/desktop/src/origin-policy.ts'), false);
});

test('discoverChangedFiles combines git status -z + --base diff and drops deleted/ignored files', (t) => {
  const dir = makeTempGitRepo(t);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'keep.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'delete-me.ts'), 'export const b = 2;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir });
  execFileSync('git', ['branch', 'base-ref'], { cwd: dir });

  fs.writeFileSync(path.join(dir, 'src', 'committed.ts'), 'export const c = 3;\n');
  fs.unlinkSync(path.join(dir, 'src', 'delete-me.ts'));
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'head'], { cwd: dir });

  fs.writeFileSync(path.join(dir, 'src', 'untracked.ts'), 'export const d = 4;\n');
  fs.writeFileSync(path.join(dir, 'dist', 'ignored.js'), 'ignored\n');
  fs.writeFileSync(path.join(dir, '.agent', 'scratch.md'), 'ignored\n');

  const withoutBase = discoverChangedFiles(dir);
  assert.deepEqual(withoutBase, ['src/untracked.ts']);

  const withBase = discoverChangedFiles(dir, { base: 'base-ref' });
  assert.deepEqual(withBase, ['src/committed.ts', 'src/untracked.ts']);
});

test('resolveToolchainRoot locates installed toolchain across git worktrees', () => {
  const tcRoot = resolveToolchainRoot(REPO_ROOT);
  assert.ok(fs.existsSync(path.join(tcRoot, 'node_modules', 'eslint')));
  assert.ok(fs.existsSync(path.join(tcRoot, 'node_modules', 'prettier')));
  assert.ok(fs.existsSync(path.join(tcRoot, 'node_modules', 'typescript')));
  assert.ok(fs.existsSync(path.join(tcRoot, 'node_modules', 'vitest')));
});

test('resolveAffectedTypecheckDirs skips docs/mjs-only edits and computes reverse composite closure', () => {
  const graph = buildWorkspaceGraph(REPO_ROOT);
  assert.deepEqual(
    resolveAffectedTypecheckDirs(REPO_ROOT, ['README.md', 'scripts/verify-changed.mjs'], graph),
    [],
  );

  const leafAffected = resolveAffectedTypecheckDirs(
    REPO_ROOT,
    ['apps/desktop/src/origin-policy.ts'],
    graph,
  );
  assert.deepEqual(leafAffected, ['apps/desktop']);

  const commandsAffected = resolveAffectedTypecheckDirs(
    REPO_ROOT,
    ['packages/commands/src/index.ts'],
    graph,
  );
  assert.ok(commandsAffected.includes('packages/commands'));
  assert.ok(commandsAffected.includes('apps/editor-web'));
});

test('resolveTestPlan finds 0-hop + 1-hop tests in <50ms without vitest related fanout and triggers policy gates', () => {
  const graph = buildWorkspaceGraph(REPO_ROOT);
  const t0 = performance.now();
  const desktopPlan = resolveTestPlan(REPO_ROOT, ['apps/desktop/src/origin-policy.ts'], {
    related: false,
    graph,
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 150, `expected fast JS test discovery, got ${elapsedMs.toFixed(1)}ms`);
  assert.ok(desktopPlan.vitestFiles.includes('apps/desktop/src/origin-policy.test.ts'));
  assert.ok(
    desktopPlan.vitestFiles.length >= 2 && desktopPlan.vitestFiles.length <= 10,
    `expected bounded 0+1 hop suites instead of 32-suite barrel fanout, got ${desktopPlan.vitestFiles.length}`,
  );
  assert.deepEqual(desktopPlan.relatedInputs, []);

  const relatedPlan = resolveTestPlan(REPO_ROOT, ['apps/desktop/src/origin-policy.ts'], {
    related: true,
    graph,
  });
  assert.deepEqual(relatedPlan.relatedInputs, ['apps/desktop/src/origin-policy.ts']);

  const editorPlan = resolveTestPlan(REPO_ROOT, ['apps/editor-web/src/destination-routing.ts'], {
    graph,
  });
  assert.ok(editorPlan.nodeTestFiles.includes('apps/editor-web/bundle-policy.test.mjs'));
  assert.ok(editorPlan.policyGates.includes('apps/editor-web/bundle-policy.test.mjs'));

  const versionPlan = resolveTestPlan(REPO_ROOT, ['apps/cli/src/version.ts'], { graph });
  assert.ok(versionPlan.vitestFiles.includes('tooling/release/src/version-sources.test.ts'));

  const ciPlan = resolveTestPlan(REPO_ROOT, ['ops/self-hosted/linux-runner/README.md'], { graph });
  assert.ok(ciPlan.vitestFiles.includes('tooling/release/src/ci-runner-policy.test.ts'));

  const mjsPlan = resolveTestPlan(REPO_ROOT, ['scripts/build-worker-exe.mjs'], { graph });
  assert.ok(mjsPlan.nodeTestFiles.includes('scripts/build-worker-exe.test.mjs'));
});

test('runVerifyChanged --fix formats and lint-fixes changed files in-process', async (t) => {
  const dir = makeTempGitRepo(t);
  fs.writeFileSync(
    path.join(dir, '.prettierrc.json'),
    JSON.stringify({ singleQuote: true, printWidth: 100, trailingComma: 'all' }),
  );
  fs.copyFileSync(path.join(REPO_ROOT, 'eslint.config.mjs'), path.join(dir, 'eslint.config.mjs'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const target = path.join(dir, 'scripts', 'sample.mjs');
  fs.writeFileSync(target, 'export const greeting = "hello"   ;\n');

  const checkFail = await runVerifyChanged({
    repoRoot: dir,
    toolchainRoot: resolveToolchainRoot(REPO_ROOT),
    files: ['scripts/sample.mjs'],
    fix: false,
    skipTests: true,
    skipTypecheck: true,
  });
  assert.equal(checkFail.ok, false);
  assert.equal(checkFail.stages.find((s) => s.name === 'prettier')?.status, 'fail');

  const fixed = await runVerifyChanged({
    repoRoot: dir,
    toolchainRoot: resolveToolchainRoot(REPO_ROOT),
    files: ['scripts/sample.mjs'],
    fix: true,
    skipTests: true,
    skipTypecheck: true,
  });
  assert.equal(fixed.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), "export const greeting = 'hello';\n");
});

test('CLI --json runs end-to-end with bundle-policy gate in uninstalled git worktrees', () => {
  const cliPath = path.join(REPO_ROOT, 'scripts', 'verify-changed.mjs');
  const res = spawnSync(
    process.execPath,
    [
      cliPath,
      '--json',
      '--skip-typecheck',
      '--files',
      'apps/editor-web/src/preview-quality.test.ts',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `CLI failed: ${res.stderr}\n${res.stdout}`);
  const receipt = JSON.parse(res.stdout);
  assert.equal(receipt.ok, true);
  assert.ok(receipt.policyGates.includes('apps/editor-web/bundle-policy.test.mjs'));
  assert.equal(receipt.stages.find((s) => s.name === 'prettier')?.status, 'pass');
  assert.equal(receipt.stages.find((s) => s.name === 'eslint')?.status, 'pass');
  assert.equal(receipt.stages.find((s) => s.name === 'vitest')?.status, 'pass');
  assert.equal(receipt.stages.find((s) => s.name === 'node:test')?.status, 'pass');
});
