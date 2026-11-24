import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [mode, location, evidenceDirectory] = process.argv.slice(2);
assert.ok(
  ['installed', 'portable', 'unpacked'].includes(mode),
  'Select installed, portable, or unpacked',
);
assert.ok(location && evidenceDirectory, 'Supply the app or checkout and a new evidence directory');
const root = resolve(location);
const evidence = resolve(evidenceDirectory);
mkdirSync(evidence, { recursive: true });
const profile = join(evidence, 'profile');
const home = join(evidence, 'home');
const database = join(profile, 'joy-media.sqlite3');
const wav = join(evidence, 'synthetic stereo.wav');
const mp4 = join(evidence, 'JOY golden program.mp4');

for (const dir of [
  profile,
  home,
  join(home, 'appdata'),
  join(home, 'localappdata'),
  join(home, 'temp'),
])
  mkdirSync(dir, { recursive: true });
const library = join(home, 'joy-media-assets');
const env = {
  ...process.env,
  JOY_MEDIA_HOME: home,
  APPDATA: join(home, 'appdata'),
  LOCALAPPDATA: join(home, 'localappdata'),
  USERPROFILE: home,
  TEMP: join(home, 'temp'),
  TMP: join(home, 'temp'),
};
delete env.JOY_MEDIA_TEST_RENDER_ELECTRON;
delete env.JOY_MEDIA_TEST_RENDER_APP;
delete env.ELECTRON_RUN_AS_NODE;
const packagedApp =
  mode !== 'unpacked'
    ? join(root, 'resources', 'app')
    : join(root, 'apps', 'desktop', 'dist', 'joy-media-unpacked');
const cliBundle =
  mode !== 'unpacked'
    ? join(packagedApp, 'cli', 'joy-media-bundle.mjs')
    : join(root, 'apps', 'cli', 'dist', 'joy-media-bundle.mjs');
const requireApp = createRequire(join(packagedApp, 'package.json'));
const executable =
  mode !== 'unpacked'
    ? join(root, 'joy-media.exe')
    : createRequire(join(root, 'apps', 'desktop', 'package.json'))('electron');
const { _electron: electron } = requireApp('playwright-core');
const consoleRuntime = join(root, 'bin', 'joy-cli-node.exe');
const packagedCliExecutable = existsSync(consoleRuntime) ? consoleRuntime : executable;
const cliEnv =
  mode !== 'unpacked'
    ? { ...env, ELECTRON_RUN_AS_NODE: '1' }
    : {
        ...env,
        JOY_MEDIA_TEST_RENDER_APP: packagedApp,
        JOY_MEDIA_TEST_RENDER_ELECTRON: executable,
      };

const commandResults = [];
function cli(args, expectedExit = 0) {
  const result = spawnSync(
    mode !== 'unpacked' ? packagedCliExecutable : process.execPath,
    [cliBundle, ...args, '--json'],
    {
      cwd: evidence,
      env: cliEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    },
  );
  const record = { args, status: result.status, stderr: result.stderr };
  commandResults.push(record);
  try {
    const output = JSON.parse(result.stdout);
    record.output = output;
    assert.equal(result.status, expectedExit, JSON.stringify(record));
    return output;
  } finally {
    writeFileSync(join(evidence, 'commands.json'), JSON.stringify(commandResults, null, 2) + '\n');
  }
}
function toneWav(path) {
  const sampleRate = 48_000;
  const frames = sampleRate * 2;
  const bytes = Buffer.alloc(44 + frames * 4);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.byteLength - 8, 4);
  bytes.write('WAVEfmt ', 8, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(frames * 4, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const time = frame / sampleRate;
    bytes.writeInt16LE(Math.round(9500 * Math.sin(2 * Math.PI * 440 * time)), 44 + frame * 4);
    bytes.writeInt16LE(Math.round(7000 * Math.sin(2 * Math.PI * 660 * time)), 46 + frame * 4);
  }
  writeFileSync(path, bytes, { flag: 'wx' });
  return createHash('sha256').update(bytes).digest('hex');
}
const originalSha256 = toneWav(wav);
const db = ['--sqlite-path', database];
const created = cli([
  'project',
  'create',
  'JOY Golden سلام',
  '--native',
  '--width',
  '640',
  '--height',
  '360',
  ...db,
]);
assert.equal(created.kind, 'project-created');
const { projectId } = created;
const scoped = ['--project', projectId, ...db];
const imported = cli(['assets', 'import', wav, ...scoped]);
const assetId = 'joylib-' + originalSha256;
assert.ok(
  existsSync(join(library, 'audio', assetId)),
  'The synthetic library must own the WAV copy',
);

function prepareAndApply(label, args) {
  const before = cli(['project', 'open', projectId, ...db]);
  const plan = cli(['edit', 'prepare', ...args, ...scoped]);
  assert.equal(plan.kind, 'prepared-edit');
  assert.equal(cli(['project', 'open', projectId, ...db]).revision, before.revision);
  const path = join(evidence, label + '.json');
  writeFileSync(path, JSON.stringify(plan), { flag: 'wx' });
  const receipt = cli(['edit', 'apply', path, ...scoped, '--apply']);
  assert.equal(receipt.kind, 'edit-receipt');
  assert.notEqual(cli(['project', 'open', projectId, ...db]).revision, before.revision);
  return plan;
}
const title = 'JOY نمونه';
const titlePlan = prepareAndApply('title-plan', [
  'text.insertTemplate',
  'clean-title',
  title,
  '--start',
  '0.3',
  '--duration',
  '1.4',
  '--preset',
  'center',
]);
const placement = prepareAndApply('place-audio-plan', [
  'timeline.insertExistingAsset',
  '--asset',
  assetId,
  '--track',
  'track-1',
  '--start',
  '0.1',
  '--duration',
  '1.2',
]);
const clipId = placement.operation.clipId;
assert.ok(clipId, 'The prepared placement needs a stable clip ID');
prepareAndApply('trim-audio-plan', [
  'timeline.trimClip',
  '--clip',
  clipId,
  '--start',
  '0.25',
  '--end',
  '1.18',
]);
prepareAndApply('move-audio-plan', ['timeline.moveClip', '--clip', clipId, '--start', '0.45']);
const saved = cli(['project', 'open', projectId, ...db]);
const encode = [
  'render',
  'encode',
  '--preset',
  'mp4',
  '--output',
  mp4,
  '--idempotency-key',
  'g2-golden',
  ...scoped,
];
const encoded = cli(encode);
assert.equal(encoded.kind, 'encoded');
assert.equal(encoded.revision, saved.revision);
assert.deepEqual(cli(encode), encoded);
assert.equal(cli(['render', 'encode', '--output', mp4, ...scoped], 1).code, 'output_exists');
assert.equal(encoded.verification.decodedFrames, 51);
assert.equal(encoded.verification.width, 640);
assert.equal(encoded.verification.height, 360);
assert.ok(encoded.verification.decodedAudioFrames > 0);
assert.equal(createHash('sha256').update(readFileSync(mp4)).digest('hex'), encoded.sha256);

const savedDb = new DatabaseSync(database, { readOnly: true });
try {
  const stored = savedDb
    .prepare('SELECT bundle_json FROM project_heads WHERE project_id = ?')
    .get(projectId);
  writeFileSync(join(evidence, 'before-reopen-bundle.json'), stored.bundle_json + '\n');
} finally {
  savedDb.close();
}

const launchArgs = [...(mode === 'unpacked' ? [packagedApp] : []), '--user-data-dir=' + profile];
if (process.env.JOY_MEDIA_E2E_API_PORT) {
  launchArgs.push('--joy-media-test-mode');
  env.JOY_MEDIA_TEST_API_BASE_URL = 'http://127.0.0.1:' + process.env.JOY_MEDIA_E2E_API_PORT;
}
const app = await electron.launch({
  executablePath: executable,
  args: launchArgs,
  cwd: packagedApp,
  env: { ...env, NODE_ENV: 'production' },
  timeout: 40_000,
});
try {
  const page = await app.firstWindow({ timeout: 25_000 });
  const openSaved = page.getByRole('button', { name: 'Open saved project', exact: true });
  await openSaved.waitFor({ timeout: 25_000 });
  await openSaved.click();
  const dialog = page.getByRole('dialog', { name: 'Open saved project' });
  await dialog.getByRole('textbox', { name: 'Project ID' }).fill(projectId);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await page
    .locator('[data-clip-id="' + clipId + '"]')
    .first()
    .waitFor({ timeout: 25_000 });
  const titleClipId = 'clip-text-clean-title-' + titlePlan.requestKey + '-0';
  await page
    .locator('[data-clip-id="' + titleClipId + '"]')
    .first()
    .waitFor({ timeout: 25_000 });
  await page.screenshot({ path: join(evidence, 'desktop-reopened.png') });
  const desktop = await page.evaluate(
    async ({ id, asset }) => {
      const head = await globalThis.joyDesktop.invoke('desktop.media.project.head.get', {
        version: 1,
        projectId: id,
      });
      const audio = await globalThis.fetch('joy-asset://library/audio/' + asset);
      const digest = audio.ok
        ? await globalThis.crypto.subtle.digest('SHA-256', await audio.arrayBuffer())
        : undefined;
      return {
        head,
        audioStatus: audio.status,
        audioSha256:
          digest &&
          Array.from(new Uint8Array(digest))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join(''),
      };
    },
    { id: projectId, asset: assetId },
  );
  writeFileSync(
    join(evidence, 'desktop-reopened-head.json'),
    JSON.stringify(desktop, null, 2) + '\n',
  );
  assert.equal(desktop.head.kind, 'found');
  assert.equal(desktop.head.revision, saved.revision);
  const audio = Object.values(desktop.head.bundle.timeline.compositions)
    .flatMap((composition) => composition.tracks)
    .flatMap((track) => track.clips)
    .find((clip) => clip.id === clipId);
  assert.equal(audio.startUs, 450_000);
  assert.equal(audio.durationUs, 930_000);
  assert.equal(audio.assetId, assetId);
  assert.equal(desktop.audioSha256, originalSha256);
  assert.ok(
    Object.values(desktop.head.bundle.visual.visualObjects).some((object) => object.text === title),
  );
  const receipt = {
    version: 1,
    mode,
    projectId,
    import: imported,
    encoded,
    reopened: { revision: desktop.head.revision, clipId, title, audioSha256: desktop.audioSha256 },
  };
  writeFileSync(join(evidence, 'golden.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt));
} finally {
  await app.close();
}
