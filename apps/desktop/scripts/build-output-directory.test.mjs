import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBuildOutputDirectory, writeBuildPlan } from './build-output-directory.mjs';

test('preserve mode exclusively creates a fresh directory and refuses existing output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-preserve-output-test-'));
  const output = join(root, 'parent', 'output');
  await prepareBuildOutputDirectory(output, true);
  await writeFile(join(output, 'sentinel'), 'keep');
  await assert.rejects(prepareBuildOutputDirectory(output, true), /refuses to replace/);
  assert.equal(await readFile(join(output, 'sentinel'), 'utf8'), 'keep');
});

test('default mode retains the existing cleanup behavior', async () => {
  const calls = [];
  await prepareBuildOutputDirectory('output', false, {
    mkdir: async () => assert.fail('default does not create output'),
    rm: async (...args) => calls.push(args),
  });
  assert.deepEqual(calls, [['output', { recursive: true, force: true }]]);
});

test('preserve mode refuses to replace an existing release plan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-preserve-plan-test-'));
  const output = join(root, 'release-plan.json');
  await writeBuildPlan(output, 'original', true);
  await assert.rejects(writeBuildPlan(output, 'replacement', true), { code: 'EEXIST' });
  assert.equal(await readFile(output, 'utf8'), 'original');
  await writeBuildPlan(output, 'default-mode', false);
  assert.equal(await readFile(output, 'utf8'), 'default-mode');
});
