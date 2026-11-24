import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const [checkout, fixtureDirectory, extra] = process.argv.slice(2);
const shortAlias = extra === '--ntfs-alias';
assert.ok(checkout && fixtureDirectory, 'Supply checkout and the isolated G2 fixture directory');
const root = resolve(checkout);
const evidence = resolve(fixtureDirectory);
const commands = JSON.parse(readFileSync(join(evidence, 'commands.json'), 'utf8'));
const created = commands.find((entry) => entry.output?.kind === 'project-created')?.output;
assert.ok(created?.projectId);
const database = join(evidence, 'profile', 'joy-media.sqlite3');
const cliBundle = join(root, 'apps', 'cli', 'dist', 'joy-media-bundle.mjs');
const desktop = join(root, 'apps', 'desktop');
const environment = {
  ...process.env,
  JOY_MEDIA_TEST_RENDER_APP: join(desktop, 'dist', 'joy-media-unpacked'),
  JOY_MEDIA_TEST_RENDER_ELECTRON: createRequire(join(desktop, 'package.json'))('electron'),
};
delete environment.ELECTRON_RUN_AS_NODE;

const targets = ['replacement-fault', 'replacement-race'].map((name) =>
  join(evidence, name + '.mp4'),
);
const injectedModule = join(evidence, 'hold-publication.cjs');
const original = Buffer.from('G2 original destination witness\n', 'utf8');
writeFileSync(
  injectedModule,
  [
    "const fs = require('node:fs/promises');",
    "const { basename } = require('node:path');",
    'const rename = fs.rename;',
    'fs.rename = async (source, target) => {',
    "  if (basename(source) === 'encoded.mp4' && basename(target).startsWith('replacement-'))",
    "    throw new Error('Synthetic interruption after publishing the verified receipt');",
    '  return rename(source, target);',
    '};',
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'),
  { flag: 'wx' },
);

const fingerprint = (bytes) => createHash('sha256').update(bytes).digest('hex');
const args = (output, key) => [
  cliBundle,
  'render',
  'encode',
  '--project',
  created.projectId,
  '--sqlite-path',
  database,
  '--output',
  output,
  '--replace',
  '--idempotency-key',
  key,
  '--json',
];
function run(args, env = environment) {
  const result = spawnSync(process.execPath, args, {
    env,
    cwd: evidence,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.error, undefined, String(result.error));
  return { status: result.status, body: JSON.parse(result.stdout) };
}
function pending(output) {
  const key = randomUUID();
  const interrupted = run(['--require', injectedModule, ...args(output, key)]);
  assert.equal(interrupted.status, 1);
  assert.equal(interrupted.body.code, 'publication_failed');
  assert.deepEqual(readFileSync(output), original);
  const path = join(dirname(database), 'encode-receipts', fingerprint(key) + '.json');
  const ready = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(existsSync(join(ready.stagingDirectory, 'encoded.mp4')));
  return { key, ready, interrupted };
}

const [resumePath, racePath] = targets;
let secondRacePath = racePath;

for (const output of targets) writeFileSync(output, original, { flag: 'wx' });
const delayModule = join(evidence, 'delay-publication.cjs');
if (shortAlias) {
  assert.equal(process.platform, 'win32');
  secondRacePath = join(evidence, 'JOYSC.MP4');
  const assigned = spawnSync('fsutil.exe', ['file', 'setshortname', racePath, 'JOYSC.MP4'], {
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(assigned.status, 0, assigned.stdout + assigned.stderr);
  assert.deepEqual(readFileSync(secondRacePath), original);
  writeFileSync(
    delayModule,
    [
      "const fs = require('node:fs/promises');",
      'const rename = fs.rename;',
      'fs.rename = async (...args) => {',
      '  await new Promise((resolve) => setTimeout(resolve, 600));',
      '  return rename(...args);',
      '};',
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
    { flag: 'wx' },
  );
}

const resume = pending(resumePath);
const resumed = run(args(resumePath, resume.key));
assert.equal(resumed.status, 0);
assert.equal(resumed.body.sha256, resume.ready.result.sha256);
assert.equal(fingerprint(readFileSync(resumePath)), resumed.body.sha256);
assert.equal(existsSync(resume.ready.stagingDirectory), false);

const candidates = [pending(racePath), pending(secondRacePath)];
assert.notEqual(candidates[0].ready.result.sha256, candidates[1].ready.result.sha256);
function retry(output, key) {
  return new Promise((resolveRetry, reject) => {
    const input = [...(shortAlias ? ['--require', delayModule] : []), ...args(output, key)];
    const child = spawn(process.execPath, input, {
      env: environment,
      cwd: evidence,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let payload = '';
    child.stdout.setEncoding('utf8').on('data', (part) => {
      payload += part;
    });
    const timeout = setTimeout(() => child.kill(), 25_000);
    child.once('error', reject);
    child.once('close', (status) => {
      clearTimeout(timeout);
      try {
        resolveRetry({ status, body: JSON.parse(payload) });
      } catch (error) {
        reject(error);
      }
    });
  });
}
const outcomes = await Promise.all([
  retry(racePath, candidates[0].key),
  retry(secondRacePath, candidates[1].key),
]);
assert.deepEqual(outcomes.map(({ status }) => status).sort(), [0, 1]);
const winner = outcomes.find(({ status }) => status === 0).body;
const loser = outcomes.find(({ status }) => status === 1).body;
assert.equal(loser.code, 'artifact_changed');
assert.equal(fingerprint(readFileSync(racePath)), winner.sha256);
console.log(
  JSON.stringify({
    version: 1,
    resumed: resumed.body,
    concurrentReplacement: outcomes,
    shortAlias,
  }),
);
