import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const [packageRoot, evidenceRoot, samplePath] = process.argv.slice(2).map((arg) => resolve(arg));
assert.ok(packageRoot && evidenceRoot && samplePath, 'Supply package, evidence, and synthetic MP4');
mkdirSync(evidenceRoot);
const profile = join(evidenceRoot, 'machine profile');
const temp = join(evidenceRoot, 'temp');
const home = join(evidenceRoot, 'home');
const appdata = join(home, 'appdata');
const localAppdata = join(home, 'localappdata');
for (const directory of [profile, temp, appdata, localAppdata])
  mkdirSync(directory, { recursive: true });
const database = ['--sqlite-path', join(profile, 'joy-media.sqlite3')];
const executable = join(packageRoot, 'joy-media.exe');
const bundledConsoleHost = join(packageRoot, 'bin', 'joy-cli-node.exe');
const cliRuntime = existsSync(bundledConsoleHost) ? bundledConsoleHost : executable;
const bundle = join(packageRoot, 'resources', 'app', 'cli', 'joy-media-bundle.mjs');
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  JOY_MEDIA_HOME: profile,
  HOME: home,
  USERPROFILE: home,
  APPDATA: appdata,
  LOCALAPPDATA: localAppdata,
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

// A synthetic still occupies frames 6–29. The first six frames should remain black.
const png = join(evidenceRoot, 'Synthetic colour image.png');
const pngBytes = makeColourImage();
writeFileSync(png, pngBytes);
const [picture] = run(['assets', 'import', png, ...scope]);
assert.equal(picture.result.mediaKind, 'image');
assert.deepEqual(picture.result.descriptor, { mimeType: 'image/png', width: 64, height: 64 });
const imagePlacement = [
  'edit',
  'prepare',
  'timeline.insertExistingAsset',
  '--asset',
  picture.result.assetId,
  '--start',
  '0.2',
  '--duration',
  '0.8',
  '--expected-revision',
  picture.result.revision,
  ...scope,
];
const [trackFailure] = run([...imagePlacement, '--track', 'track-1'], { exit: 2 });
assert.equal(trackFailure.error.code, 'EDIT_MEDIA_TRACK_MISMATCH');
const [imagePlan] = run([...imagePlacement, '--track', 'track-0']);
const [imageApplied] = run(
  [
    'edit',
    'apply',
    '--input=-',
    '--expected-revision',
    picture.result.revision,
    '--apply',
    ...scope,
  ],
  { input: JSON.stringify(imagePlan.result) },
);
const imageOutput = join(evidenceRoot, 'Verified colour image.mp4');
const [imageRender] = run([
  'render',
  'encode',
  '--expected-revision',
  imageApplied.result.receipt.resultingRevision,
  '--output',
  imageOutput,
  ...scope,
]);
assert.equal(imageRender.result.mediaProduced, true);
assert.equal(imageRender.result.verification.decodedFrames, 30);
const [imageVerification] = run(['verify', 'export', imageOutput]);
assert.equal(imageVerification.result.sha256, imageRender.result.sha256);
assert.equal(imageVerification.result.verification.decodedVideoFrames, 30);

const sampleFile = join(evidenceRoot, 'Program frame at 0.4s.png');
const sampling = ['monitor', 'frame', '--start', '0.4', '--output', sampleFile, ...scope];
const [sampleStale] = run([...sampling, '--expected-revision', revision], { exit: 1 });
assert.equal(sampleStale.error.code, 'STALE_REVISION');
assert.equal(sampleStale.error.currentRevision, imageApplied.result.receipt.resultingRevision);
assert.equal(existsSync(sampleFile), false);
const [sample] = run([
  ...sampling,
  '--expected-revision',
  imageApplied.result.receipt.resultingRevision,
  '--timeout-ms',
  '25000',
]);
assert.equal(sample.result.revision, imageApplied.result.receipt.resultingRevision);
assert.equal(sample.result.timeUs, 400_000);
assert.equal(sample.result.width, 640);
assert.equal(sample.result.height, 360);
const snapshot = readFileSync(sampleFile);
assert.equal(createHash('sha256').update(snapshot).digest('hex'), sample.result.sha256);
const [sampleExists] = run(sampling, { exit: 1 });
assert.equal(sampleExists.error.code, 'OUTPUT_EXISTS');
assert.deepEqual(readFileSync(sampleFile), snapshot);
const originalHash = createHash('sha256').update(pngBytes).digest('hex');
const original = join(profile, 'media', 'originals', originalHash + '.bin');
const temporarilyMovedOriginal = join(evidenceRoot, 'Synthetic source temporarily unavailable.bin');
const unavailableFrame = join(evidenceRoot, 'Unavailable source must not publish.png');
renameSync(original, temporarilyMovedOriginal);
let sampleMissingError;
try {
  const [sampleMissing] = run(
    [
      'monitor',
      'frame',
      '--start',
      '0.4',
      '--output',
      unavailableFrame,
      '--expected-revision',
      sample.result.revision,
      ...scope,
    ],
    { exit: 1 },
  );
  sampleMissingError = sampleMissing.error.code;
  assert.equal(sampleMissingError, 'RENDERER_FAILED');
  assert.equal(existsSync(unavailableFrame), false);
  assert.equal(
    readdirSync(evidenceRoot).some((entry) => entry.startsWith('.joy-frame-')),
    false,
  );
} finally {
  renameSync(temporarilyMovedOriginal, original);
}
assert.deepEqual(readFileSync(original), pngBytes);

const [titleCapability] = run(['capabilities', 'show', 'text.setStyle']);
assert.match(titleCapability.result.entry.preparedCli.prepare, /--font-size/u);
const [responseSchema] = run(['schema']);
assert.equal(responseSchema.result.$id, 'urn:joy-media:cli:machine:v1');
const [textProject] = run([
  'project',
  'create',
  'Styled title fixture',
  '--native',
  '--width',
  '640',
  '--height',
  '360',
  ...database,
]);
const textProjectId = textProject.result.projectId;
const textScope = ['--project', textProjectId, ...database];
const [newTitle] = run([
  'edit',
  'prepare',
  'text.insertTemplate',
  'clean-title',
  'JOY نمونه',
  '--start',
  '0',
  '--duration',
  '1',
  ...textScope,
]);
const [titleCommitted] = run(['edit', 'apply', '--input=-', '--apply', ...textScope], {
  input: JSON.stringify(newTitle.result),
});
function readTitle() {
  const db = new DatabaseSync(database[1], { readOnly: true });
  try {
    const row = db
      .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
      .get(textProjectId);
    const objects = JSON.parse(row.bundle_json).visual.visualObjects;
    const title = Object.values(objects).find((item) => item.kind === 'text');
    assert.ok(title);
    return { revision: row.revision, title };
  } finally {
    db.close();
  }
}
const originalTitle = readTitle();
assert.equal(originalTitle.revision, titleCommitted.result.receipt.resultingRevision);
const [stylePlan] = run([
  'edit',
  'prepare',
  'text.setStyle',
  originalTitle.title.id,
  '--font-size',
  '68',
  '--color',
  '#F4A434',
  '--expected-revision',
  originalTitle.revision,
  ...textScope,
]);
assert.deepEqual(readTitle(), originalTitle);
const styleInput = JSON.stringify(stylePlan.result);
const styleApply = ['edit', 'apply', '--input=-', '--apply', ...textScope];
const [styledTitle] = run(styleApply, { input: styleInput });
const [styledReplay] = run(styleApply, { input: styleInput });
assert.deepEqual(styledTitle.result.receipt, styledReplay.result.receipt);
const appliedTitle = readTitle();
assert.equal(appliedTitle.title.textStyle.fontSizePx, 68);
assert.deepEqual(appliedTitle.title.textStyle.fill, { kind: 'solid', color: '#F4A434' });
const styleOutput = join(evidenceRoot, 'Verified styled title.mp4');
const [styleRender] = run([
  'render',
  'encode',
  '--expected-revision',
  appliedTitle.revision,
  '--output',
  styleOutput,
  ...textScope,
]);
assert.equal(styleRender.result.verification.decodedFrames, 30);
const [styleVerify] = run(['verify', 'export', styleOutput]);
assert.equal(styleVerify.result.sha256, styleRender.result.sha256);
run(['edit', 'undo', '--input=-', '--apply', ...textScope], { input: styleInput });
assert.deepEqual(readTitle().title, originalTitle.title);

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
      stillImage: imageVerification.result,
      styledTitle: styleVerify.result,
      sampledFrame: sample.result,
      sampleMissingError,
      truncated: failure.at(-1).error,
    },
    null,
    2,
  ) + '\n',
);
console.log(
  'Packaged CLI machine contract, PNG placement, frame sampling, and standalone media decode passed.',
);

function makeColourImage() {
  const size = 64;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = size * 3 + 1;
  const rows = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      rows.set(x < size / 2 ? [240, 60, 35] : [18, 216, 82], y * stride + 1 + x * 3);
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type, payload) {
  const buffer = Buffer.alloc(12 + payload.length);
  buffer.writeUInt32BE(payload.length);
  buffer.write(type, 4);
  payload.copy(buffer, 8);
  buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4);
  return buffer;
}
