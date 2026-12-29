import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEV_PACKAGE_MANIFEST,
  parsePackageDevArgs,
  writeDevPackageManifest,
} from './package-dev.mjs';

test('parsePackageDevArgs parses supported dev sync flags and rejects unknown flags', () => {
  assert.deepEqual(parsePackageDevArgs(['--sync']), {
    sync: true,
    build: false,
    worker: false,
    smoke: false,
    json: false,
  });
  assert.deepEqual(parsePackageDevArgs(['--build', '--worker', '--smoke', '--json']), {
    sync: true,
    build: true,
    worker: true,
    smoke: true,
    json: true,
  });
  assert.throws(() => parsePackageDevArgs(['--unknown-flag']), /Unknown package-dev flag/);
});

test('writeDevPackageManifest writes unsigned dev manifest once and preserves mtime on warm repeat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-pkg-dev-test-'));
  try {
    const manifestPath = join(root, 'dist', 'joy-media-desktop-dev.json');
    await writeDevPackageManifest(manifestPath);
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.deepEqual(parsed, DEV_PACKAGE_MANIFEST);
    assert.equal(parsed.signing.status, 'blocked');
    const st1 = await stat(manifestPath);
    await writeDevPackageManifest(manifestPath);
    const st2 = await stat(manifestPath);
    assert.equal(st2.mtimeMs, st1.mtimeMs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
