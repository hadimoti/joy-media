import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertOutsideRepository, prepareIsolatedSmokeMirror } from './smoke-packaged.mjs';

test('prepareIsolatedSmokeMirror creates outside-repo real-file mirror, does 0-copy warm sync, and handles lock contention', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-smoke-mirror-test-'));
  const fakeRepo = join(root, 'repo');
  const unpackedDir = join(fakeRepo, 'apps', 'desktop', 'dist', 'joy-media-unpacked');
  const tempRoot = join(root, 'outside-temp');

  try {
    await mkdir(join(unpackedDir, 'dist', 'main'), { recursive: true });
    await mkdir(join(unpackedDir, 'node_modules', '@joy-media', 'core'), { recursive: true });
    await writeFile(join(unpackedDir, 'package.json'), '{"name":"@joy-media/desktop"}\n', 'utf8');
    await writeFile(
      join(unpackedDir, 'dist', 'main', 'electron-entry.js'),
      'export const a = 1;\n',
      'utf8',
    );
    await writeFile(
      join(unpackedDir, 'node_modules', '@joy-media', 'core', 'index.js'),
      'export const core = true;\n',
      'utf8',
    );

    // Refuses tempRoot inside repository
    assert.throws(
      () => assertOutsideRepository(fakeRepo, join(fakeRepo, 'tmp-inside')),
      /outside repository/i,
    );

    // 1. Cold mirror sync
    const first = await prepareIsolatedSmokeMirror({
      unpackedDir,
      repoRoot: fakeRepo,
      tempRoot,
    });
    assert.equal(first.usedMirror, true);
    assert.equal(first.syncStats.copiedFiles, 3);
    assert.equal(lstatSync(first.stagedAppCopy).isSymbolicLink(), false);
    assert.equal(
      lstatSync(
        join(first.stagedAppCopy, 'node_modules', '@joy-media', 'core', 'index.js'),
      ).isSymbolicLink(),
      false,
    );

    // 2. While first holds the lock with live process.pid, a concurrent session falls back to isolated fresh copy
    const concurrent = await prepareIsolatedSmokeMirror({
      unpackedDir,
      repoRoot: fakeRepo,
      tempRoot,
    });
    assert.equal(concurrent.usedMirror, false);
    assert.notEqual(concurrent.stagedAppCopy, first.stagedAppCopy);
    assert.equal(existsSync(join(concurrent.stagedAppCopy, 'package.json')), true);
    const concurrentCopyDir = concurrent.stagedAppCopy;
    concurrent.release();
    assert.equal(existsSync(concurrentCopyDir), false);

    const firstProfileDir = first.profileDir;
    const mirrorAppDir = first.stagedAppCopy;
    first.release();
    assert.equal(existsSync(firstProfileDir), false);
    // Persistent mirror remains warm on disk
    assert.equal(existsSync(mirrorAppDir), true);

    // 3. Warm mirror run copies 0 files
    const warm = await prepareIsolatedSmokeMirror({
      unpackedDir,
      repoRoot: fakeRepo,
      tempRoot,
    });
    assert.equal(warm.usedMirror, true);
    assert.equal(warm.stagedAppCopy, mirrorAppDir);
    assert.equal(warm.syncStats.copiedFiles, 0);
    assert.equal(warm.syncStats.skippedFiles, 3);
    warm.release();

    // 4. Stale lock owned by dead PID is reclaimed automatically, and removed files are pruned
    const mirrorParent = join(mirrorAppDir, '..');
    writeFileSync(
      join(mirrorParent, '.smoke-mirror.lock'),
      JSON.stringify({ pid: 99999999, acquiredAt: '2020-01-01T00:00:00.000Z' }),
      'utf8',
    );
    await rm(join(unpackedDir, 'node_modules', '@joy-media', 'core', 'index.js'));
    const reclaimed = await prepareIsolatedSmokeMirror({
      unpackedDir,
      repoRoot: fakeRepo,
      tempRoot,
    });
    assert.equal(reclaimed.usedMirror, true);
    assert.equal(
      existsSync(join(reclaimed.stagedAppCopy, 'node_modules', '@joy-media', 'core', 'index.js')),
      false,
    );
    assert.equal(
      readFileSync(join(reclaimed.stagedAppCopy, 'package.json'), 'utf8'),
      '{"name":"@joy-media/desktop"}\n',
    );
    reclaimed.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
