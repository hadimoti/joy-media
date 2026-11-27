import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorker, parseArgs } from './build-worker-exe.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'joy-worker-node-test-'));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'apps', 'worker', 'dist'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'node_modules', 'postject', 'dist'), { recursive: true });
  writeFileSync(join(repo, 'apps', 'worker', 'dist', 'index.js'), 'worker');
  writeFileSync(
    join(repo, 'scripts', 'worker-sea-bootstrap.cjs'),
    "const marker = '__JOY_MEDIA_BUILD_MARKER__';",
  );
  writeFileSync(join(repo, 'node_modules', 'postject', 'dist', 'cli.js'), 'postject');
  const node = join(root, 'node.exe');
  writeFileSync(node, 'synthetic executable');
  return { root, repo, node, output: join(root, 'out', 'joy-worker.exe') };
}

test('strictly parses explicit fresh-build arguments', () => {
  assert.deepEqual(
    parseArgs([
      '--output',
      'C:/out.exe',
      '--node',
      'C:/node.exe',
      '--build-marker',
      'v1.1.3',
      '--scratch-root',
      'C:/tmp',
    ]),
    { output: 'C:/out.exe', node: 'C:/node.exe', buildMarker: 'v1.1.3', scratchRoot: 'C:/tmp' },
  );
  assert.throws(() => parseArgs(['--build-marker', 'not safe!']));
  assert.throws(() => parseArgs(['--output', 'a', '--output', 'b']));
  assert.throws(() => parseArgs(['--unknown', 'x']));
});

test('uses fresh files, preserves scratch, sanitizes subprocess environment, and self-tests', () => {
  const f = fixture();
  const calls = [];
  const run = (program, args, options) => {
    calls.push({ program, args, env: options.env });
    if (args[0] === '--experimental-sea-config') {
      const config = JSON.parse(readFileSync(args[1], 'utf8'));
      assert.equal(config.disableExperimentalSEAWarning, true);
      assert.equal(config.useSnapshot, false);
      assert.match(readFileSync(config.main, 'utf8'), /"candidate-7"/);
      writeFileSync(config.output, 'synthetic blob');
    }
    if (args[0] === '--joy-worker-self-test')
      return { status: 0, stdout: '{"ok":true,"buildMarker":"candidate-7"}\n' };
    return { status: 0, stdout: '' };
  };
  const result = buildWorker({
    repoRoot: f.repo,
    output: f.output,
    node: f.node,
    scratchRoot: f.root,
    buildMarker: 'candidate-7',
    run,
    env: { PATH: 'safe', OPENAI_API_KEY: 'secret', JOY_MEDIA_AUTH: 'secret' },
  });
  assert.equal(readFileSync(f.output, 'utf8'), 'synthetic executable');
  assert.ok(readFileSync(join(result.scratch, 'sea-prep.blob')));
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].args.slice(1, 3), [
    join(result.staging, 'joy-worker.exe'),
    'NODE_SEA_BLOB',
  ]);
  assert.equal(calls[0].env.OPENAI_API_KEY, undefined);
  assert.equal(calls[0].env.JOY_MEDIA_AUTH, undefined);
});

test('refuses an existing output without spawning or modifying it', () => {
  const f = fixture();
  mkdirSync(join(f.root, 'out'));
  writeFileSync(f.output, 'keep');
  assert.throws(
    () =>
      buildWorker({
        repoRoot: f.repo,
        output: f.output,
        node: f.node,
        scratchRoot: f.root,
        run: () => {
          throw new Error('must not spawn');
        },
      }),
    /exists/i,
  );
  assert.equal(readFileSync(f.output, 'utf8'), 'keep');
});

test('does not publish a worker whose self-test fails', () => {
  const f = fixture();
  const run = (_program, args) => {
    if (args[0] === '--experimental-sea-config') {
      const config = JSON.parse(readFileSync(args[1], 'utf8'));
      writeFileSync(config.output, 'synthetic blob');
    }
    return { status: 0, stdout: args[0] === '--joy-worker-self-test' ? '{"ok":false}' : '' };
  };
  assert.throws(
    () =>
      buildWorker({ repoRoot: f.repo, output: f.output, node: f.node, scratchRoot: f.root, run }),
    /self-test/i,
  );
  assert.equal(existsSync(f.output), false);
});

test('does not replace an output created concurrently before publication', () => {
  const f = fixture();
  const run = (_program, args) => {
    if (args[0] === '--experimental-sea-config') {
      const config = JSON.parse(readFileSync(args[1], 'utf8'));
      writeFileSync(config.output, 'synthetic blob');
    }
    if (args[0] === '--joy-worker-self-test') {
      writeFileSync(f.output, 'concurrent owner');
      return { status: 0, stdout: '{"ok":true,"buildMarker":"source"}' };
    }
    return { status: 0, stdout: '' };
  };
  assert.throws(
    () =>
      buildWorker({ repoRoot: f.repo, output: f.output, node: f.node, scratchRoot: f.root, run }),
    /EEXIST/i,
  );
  assert.equal(readFileSync(f.output, 'utf8'), 'concurrent owner');
});
