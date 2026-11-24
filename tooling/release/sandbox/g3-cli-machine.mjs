import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [packageRoot, evidenceRoot, samplePath] = process.argv.slice(2).map((arg) => resolve(arg));
assert.ok(packageRoot && evidenceRoot && samplePath, 'Supply package, evidence, and synthetic MP4');
mkdirSync(evidenceRoot);
const profile = join(evidenceRoot, 'machine profile');
const temp = join(evidenceRoot, 'temp');
mkdirSync(profile);
mkdirSync(temp);
const database = ['--sqlite-path', join(profile, 'joy-media.sqlite3')];
const executable = join(packageRoot, 'joy-media.exe');
const bundledConsoleHost = join(packageRoot, 'bin', 'joy-cli-node.exe');
const cliRuntime = existsSync(bundledConsoleHost) ? bundledConsoleHost : executable;
const bundle = join(packageRoot, 'resources', 'app', 'cli', 'joy-media-bundle.mjs');
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  JOY_MEDIA_HOME: profile,
  JOY_MEDIA_USER_DATA_DIR: profile,
  JOY_MEDIA_EDGE_URL: 'off',
  TEMP: temp,
  TMP: temp,
};
delete env.JOY_MEDIA_TEST_RENDER_APP;
delete env.JOY_MEDIA_TEST_RENDER_ELECTRON;

const results = [];
function run(args, { format = 'json', input, exit = 0 } = {}) {
  const command = [...args, '--format', format, '--request-id', 'machine-' + (results.length + 1)];
  const result = spawnSync(cliRuntime, [bundle, ...command], {
    cwd: evidenceRoot,
    env,
    input,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  const observation = {
    args: command,
    exit: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
    ...(result.error === undefined ? {} : { error: result.error.message }),
  };
  results.push(observation);
  writeFileSync(join(evidenceRoot, 'commands.json'), JSON.stringify(results, null, 2) + '\n');
  assert.equal(result.status, exit, JSON.stringify(observation));
  assert.equal(result.stderr, '');
  const frames =
    format === 'json'
      ? [JSON.parse(result.stdout)]
      : result.stdout
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line));
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.schemaVersion, 1);
    assert.equal(frame.requestId, command.at(-1));
    if (format === 'ndjson') assert.equal(frame.sequence, index + 1);
  }
  assert.equal(frames.at(-1)?.exitCode, exit);
  return frames;
}

const [created] = run([
  'project',
  'create',
  'Synthetic JOY طرح',
  '--native',
  '--width',
  '640',
  '--height',
  '360',
  ...database,
]);
const { projectId, revision } = created.result;
const scope = ['--project', projectId, ...database];
const [plan] = run([
  'edit',
  'prepare',
  'text.insertTemplate',
  'clean-title',
  'سلام Windows',
  '--start',
  '0',
  '--duration',
  '1',
  '--expected-revision',
  revision,
  ...scope,
]);
assert.equal(plan.baseRevision, revision);
const planFile = join(evidenceRoot, 'reviewed plan BOM.json');
const input = Buffer.from('\uFEFF' + JSON.stringify(plan), 'utf8');
writeFileSync(planFile, input);
const denied = run(['edit', 'apply', '--input', planFile, ...scope], { format: 'ndjson', exit: 1 });
assert.deepEqual(
  denied.map((frame) => frame.type),
  ['started', 'approval_required', 'failed'],
);
assert.equal(denied.at(-1).error.code, 'APPROVAL_REQUIRED');
const [review] = run(['edit', 'apply', '--input', planFile, '--dry-run', ...scope]);
assert.equal(review.result.kind, 'edit-validation');
const [unchanged] = run(['project', 'open', projectId, ...database]);
assert.equal(unchanged.result.revision, revision);
const applied = run(
  ['edit', 'apply', '--input=-', '--expected-revision', revision, '--apply', ...scope],
  { format: 'ndjson', input },
);
assert.deepEqual(
  applied.map((frame) => frame.type),
  ['started', 'completed'],
);
const receipt = applied.at(-1).result.receipt;
assert.equal(receipt.baseRevision, revision);
const [replayed] = run([
  'edit',
  'apply',
  '--input',
  planFile,
  '--expected-revision',
  revision,
  '--apply',
  ...scope,
]);
assert.deepEqual(replayed.result.receipt, receipt);
const [stale] = run(
  [
    'edit',
    'prepare',
    'text.insertTemplate',
    'clean-title',
    'Stale',
    '--start',
    '0',
    '--duration',
    '1',
    '--expected-revision',
    revision,
    ...scope,
  ],
  { exit: 1 },
);
assert.equal(stale.error.code, 'STALE_REVISION');
assert.equal(stale.error.currentRevision, receipt.resultingRevision);
const queuedOutput = join(evidenceRoot, 'durable terminal job.mp4');
const startJob = [
  'job',
  'start',
  '--output',
  queuedOutput,
  '--idempotency-key',
  'g3-durable-job',
  '--expected-revision',
  receipt.resultingRevision,
  ...scope,
];
const [queued] = run(startJob);
assert.equal(queued.jobId, queued.result.jobId);
assert.equal(queued.result.baseRevision, receipt.resultingRevision);
const [finishedJob] = run(['job', 'wait', queued.jobId, '--timeout-ms', '25000', ...scope]);
assert.equal(finishedJob.result.state, 'succeeded');
assert.equal(finishedJob.result.result.mediaProduced, true);
assert.equal(finishedJob.result.result.revision, receipt.resultingRevision);
const [jobReplay] = run(startJob);
assert.equal(jobReplay.jobId, queued.jobId);
assert.equal(jobReplay.result.result.sha256, finishedJob.result.result.sha256);

const [undone] = run([
  'edit',
  'undo',
  '--input',
  planFile,
  '--expected-revision',
  receipt.resultingRevision,
  '--apply',
  ...scope,
]);
const [reopened] = run(['project', 'open', projectId, ...database]);
assert.equal(reopened.result.revision, undone.result.receipt.resultingRevision);
assert.equal(reopened.result.counts.visualObjects, 0);

const sourceBytes = readFileSync(samplePath);
const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
const verification = run(['verify', 'export', samplePath], { format: 'ndjson' });
assert.deepEqual(
  verification.map((frame) => frame.type),
  ['started', 'progress', 'completed'],
);
const verified = verification.at(-1).result;
assert.equal(verified.sha256, sha256);
assert.equal(verified.verification.container, 'mp4');
assert.ok(verified.verification.decodedVideoFrames > 0);
assert.ok(verified.verification.decodedAudioFrames > 0);
assert.equal(verified.verification.videoTracks[0]?.frameRate, 30);

const broken = join(evidenceRoot, 'truncated synthetic.mp4');
writeFileSync(broken, sourceBytes.subarray(0, 32));
const failure = run(['verify', 'export', broken], { format: 'ndjson', exit: 1 });
assert.equal(failure.at(-1).type, 'failed');
assert.equal(failure.at(-1).error.code, 'DECODE_FAILED');

const toolchainFree = !process.env.PATH?.split(';').some(
  (entry) =>
    !entry.toLowerCase().startsWith(process.env.SystemRoot?.toLowerCase() ?? 'c:\\windows'),
);
writeFileSync(
  join(evidenceRoot, 'machine.json'),
  JSON.stringify(
    {
      packagedExecutable: executable,
      cliRuntime,
      toolchainFree,
      projectId,
      revision,
      receipt,
      undone: undone.result.receipt.resultingRevision,
      decoded: verified,
      completedJob: finishedJob.result,
      truncated: failure.at(-1).error,
    },
    null,
    2,
  ) + '\n',
);
console.log('Packaged CLI machine contract and standalone video/audio decode passed.');
