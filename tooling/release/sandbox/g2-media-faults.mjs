import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [checkout, directory] = process.argv.slice(2);
assert.ok(checkout && directory, 'Supply checkout and the isolated golden directory');
const root = resolve(checkout);
const evidence = resolve(directory);
const golden = JSON.parse(readFileSync(join(evidence, 'golden.json'), 'utf8'));
const profile = join(evidence, 'profile');
const original = join(profile, 'media', 'originals', golden.import.sha256 + '.bin');
const bytes = readFileSync(original);
assert.equal(createHash('sha256').update(bytes).digest('hex'), golden.import.sha256);
const stageBefore = readdirSync(evidence)
  .filter((name) => name.startsWith('.joy-render-'))
  .sort();
const desktop = join(root, 'apps', 'desktop');
const env = {
  ...process.env,
  JOY_MEDIA_TEST_RENDER_APP: join(desktop, 'dist', 'joy-media-unpacked'),
  JOY_MEDIA_TEST_RENDER_ELECTRON: createRequire(join(desktop, 'package.json'))('electron'),
};
delete env.ELECTRON_RUN_AS_NODE;
function render(label, { before = [], status = 1, code = 'renderer_failed' } = {}) {
  const output = join(evidence, label + '.mp4');
  assert.equal(existsSync(output), false);
  const result = spawnSync(
    process.execPath,
    [
      ...before,
      join(root, 'apps', 'cli', 'dist', 'joy-media-bundle.mjs'),
      'render',
      'encode',
      '--project',
      golden.projectId,
      '--sqlite-path',
      join(profile, 'joy-media.sqlite3'),
      '--output',
      output,
      '--json',
    ],
    { cwd: evidence, env, windowsHide: true, encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(result.error, undefined, String(result.error));
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, status, JSON.stringify(report));
  assert.equal(report.code, code);
  assert.equal(existsSync(output), false);
  assert.deepEqual(
    readdirSync(evidence)
      .filter((name) => name.startsWith('.joy-render-'))
      .sort(),
    stageBefore,
  );
  return report;
}
const holding = original + '.qa-hold';
assert.equal(existsSync(holding), false);
renameSync(original, holding);
let missing;
try {
  missing = render('missing-native-original');
} finally {
  renameSync(holding, original);
}
const altered = Buffer.from(bytes);
altered[altered.byteLength - 32] ^= 0x40;
let changed;
try {
  writeFileSync(original, altered);
  changed = render('same-size-corrupt-original');
} finally {
  writeFileSync(original, bytes);
}
assert.equal(
  createHash('sha256').update(readFileSync(original)).digest('hex'),
  golden.import.sha256,
);
assert.match(missing.message, /audio source is missing/);
assert.match(changed.message, /audio source is missing/);
const interruption = join(evidence, 'interrupt-worker.cjs');
writeFileSync(
  interruption,
  [
    "const child = require('node:child_process');",
    'const spawn = child.spawn;',
    'child.spawn = (file, args, options) => {',
    '  const launched = spawn(file, args, options);',
    "  if (args.some((arg) => arg.startsWith('--joy-media-render-request='))) {",
    "    setTimeout(() => process.emit('SIGINT', 'SIGINT'), 250);",
    '  }',
    '  return launched;',
    '};',
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'),
  { flag: 'wx' },
);
const cancelled = render('cancelled-output', {
  before: ['--require', interruption],
  status: 130,
  code: 'cancelled',
});
console.log(JSON.stringify({ version: 1, missing, changed, cancelled, originalRestored: true }));
