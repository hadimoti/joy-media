import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  pruneDirectoryChildren,
  syncDirectoryIncremental,
  syncFileIncremental,
  writeBufferIfChanged,
  writeTextFileIfChanged,
} from './incremental-sync.mjs';
import { snapshotDirectoryDigests } from './isolated-install-lifecycle.mjs';

test('syncDirectoryIncremental achieves SHA-256 parity, 0-copy warm sync, and handles mutations + test filters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-inc-sync-test-'));
  const src = join(root, 'src');
  const dest = join(root, 'dest');
  const isNonTest = (p) => !/\.test\.(js|d\.ts)(\.map)?$/.test(p.replaceAll('\\', '/'));

  try {
    await mkdir(join(src, 'main'), { recursive: true });
    await mkdir(join(src, 'packaging', 'nested'), { recursive: true });
    await mkdir(join(src, 'renderer', 'assets'), { recursive: true });

    await writeFile(join(src, 'main', 'entry.js'), 'export const v = 1;\n', 'utf8');
    await writeFile(
      join(src, 'renderer', 'index.html'),
      '<!doctype html><title>v1</title>',
      'utf8',
    );
    await writeFile(join(src, 'renderer', 'assets', 'chunk-a.js'), 'console.log("a");\n', 'utf8');
    // Filtered-out test outputs inside test-only directory tree:
    await writeFile(join(src, 'packaging', 'only.test.js'), 'export {};\n', 'utf8');
    await writeFile(join(src, 'packaging', 'only.test.d.ts'), 'export {};\n', 'utf8');
    await writeFile(join(src, 'packaging', 'nested', 'deep.test.js.map'), '{}', 'utf8');

    // 1. Cold sync
    const cold = await syncDirectoryIncremental(src, dest, {
      filter: isNonTest,
      preserveRelativePaths: new Set(['licenses/third-party/GL-TRANSITIONS-LICENSE']),
    });
    assert.equal(cold.copiedFiles, 3);
    assert.equal(cold.skippedFiles, 0);
    assert.equal(existsSync(join(dest, 'packaging')), false);

    // Inject preserved overlay file (mirrors GL-TRANSITIONS-LICENSE in package-release.mjs)
    const overlayPath = join(dest, 'licenses', 'third-party', 'GL-TRANSITIONS-LICENSE');
    await mkdir(join(dest, 'licenses', 'third-party'), { recursive: true });
    await writeFile(overlayPath, 'MIT-GL-TRANSITIONS\n', 'utf8');

    const beforeWarmEntryStat = await stat(join(dest, 'main', 'entry.js'));

    // 2. Warm no-op sync: 0 copies, 3 skipped, overlay preserved, mtime untouched
    const warm = await syncDirectoryIncremental(src, dest, {
      filter: isNonTest,
      preserveRelativePaths: new Set(['licenses/third-party/GL-TRANSITIONS-LICENSE']),
    });
    assert.equal(warm.copiedFiles, 0);
    assert.equal(warm.skippedFiles, 3);
    assert.equal(warm.removedEntries, 0);
    assert.equal(warm.copiedBytes, 0);
    assert.equal(await readFile(overlayPath, 'utf8'), 'MIT-GL-TRANSITIONS\n');
    const afterWarmEntryStat = await stat(join(dest, 'main', 'entry.js'));
    assert.equal(afterWarmEntryStat.mtimeMs, beforeWarmEntryStat.mtimeMs);

    // 3. Incremental mutations: equal-length edit, file removal, new file, file <-> directory swap
    await writeFile(join(src, 'main', 'entry.js'), 'export const v = 2;\n', 'utf8'); // identical byte length!
    await rm(join(src, 'renderer', 'assets', 'chunk-a.js'));
    await writeFile(
      join(src, 'renderer', 'assets', 'chunk-b.js'),
      'console.log("b-new");\n',
      'utf8',
    );
    // Replace a pre-existing stale directory in dest with a regular file in src
    await mkdir(join(dest, 'main', 'swap-entry'), { recursive: true });
    await writeFile(join(dest, 'main', 'swap-entry', 'old.txt'), 'stale', 'utf8');
    await writeFile(join(src, 'main', 'swap-entry'), 'now-a-file\n', 'utf8');

    const delta = await syncDirectoryIncremental(src, dest, {
      filter: isNonTest,
      preserveRelativePaths: new Set(['licenses/third-party/GL-TRANSITIONS-LICENSE']),
    });
    assert.equal(delta.copiedFiles, 3); // entry.js + chunk-b.js + swap-entry
    assert.equal(delta.skippedFiles, 1); // renderer/index.html
    assert.ok(delta.removedEntries >= 2); // chunk-a.js + old swap-entry directory
    assert.equal(await readFile(join(dest, 'main', 'entry.js'), 'utf8'), 'export const v = 2;\n');
    assert.equal(await readFile(join(dest, 'main', 'swap-entry'), 'utf8'), 'now-a-file\n');
    assert.equal(existsSync(join(dest, 'renderer', 'assets', 'chunk-a.js')), false);
    assert.equal(await readFile(overlayPath, 'utf8'), 'MIT-GL-TRANSITIONS\n');

    // Compare SHA-256 directory snapshot against a clean cold sync
    const cleanColdDest = join(root, 'clean-cold');
    await syncDirectoryIncremental(src, cleanColdDest, { filter: isNonTest });
    await mkdir(join(cleanColdDest, 'licenses', 'third-party'), { recursive: true });
    await writeFile(
      join(cleanColdDest, 'licenses', 'third-party', 'GL-TRANSITIONS-LICENSE'),
      'MIT-GL-TRANSITIONS\n',
      'utf8',
    );
    assert.deepEqual(snapshotDirectoryDigests(dest), snapshotDirectoryDigests(cleanColdDest));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('syncDirectoryIncremental refuses symlinks by default, dereferences when requested, and never traverses symlinked dest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-inc-symlink-test-'));
  const external = join(root, 'external');
  const src = join(root, 'src');
  const dest = join(root, 'dest');

  try {
    await mkdir(external, { recursive: true });
    await writeFile(join(external, 'pkg.js'), 'module.exports = 42;\n', 'utf8');
    await mkdir(src, { recursive: true });
    await symlink(
      external,
      join(src, 'linked-pkg'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // Default dereference: false must refuse symlink
    await assert.rejects(
      syncDirectoryIncremental(src, dest, { dereference: false }),
      /symbolic link/i,
    );

    // dereference: true materializes real non-symlink directory & file
    const derefRes = await syncDirectoryIncremental(src, dest, { dereference: true });
    assert.equal(derefRes.copiedFiles, 1);
    const destPkgDirStat = await lstat(join(dest, 'linked-pkg'));
    assert.equal(destPkgDirStat.isSymbolicLink(), false);
    assert.equal(destPkgDirStat.isDirectory(), true);
    assert.equal(
      await readFile(join(dest, 'linked-pkg', 'pkg.js'), 'utf8'),
      'module.exports = 42;\n',
    );

    // Symlink planted in destination must be unlinked, never traversed into external target
    const trapTarget = join(root, 'trap-target');
    await mkdir(trapTarget, { recursive: true });
    await writeFile(join(trapTarget, 'keep.txt'), 'do-not-touch', 'utf8');
    await rm(join(dest, 'linked-pkg'), { recursive: true, force: true });
    await symlink(
      trapTarget,
      join(dest, 'linked-pkg'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await syncDirectoryIncremental(src, dest, { dereference: true });
    assert.equal(await readFile(join(trapTarget, 'keep.txt'), 'utf8'), 'do-not-touch');
    assert.equal((await lstat(join(dest, 'linked-pkg'))).isSymbolicLink(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeBufferIfChanged, writeTextFileIfChanged, syncFileIncremental, and pruneDirectoryChildren preserve mtimes on no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-inc-file-helpers-'));
  try {
    const textPath = join(root, 'nested', 'manifest.json');
    const first = await writeTextFileIfChanged(textPath, '{"ok":true}\n');
    assert.equal(first.written, true);
    const st1 = await stat(textPath);

    const second = await writeTextFileIfChanged(textPath, '{"ok":true}\n');
    assert.equal(second.written, false);
    const st2 = await stat(textPath);
    assert.equal(st2.mtimeMs, st1.mtimeMs);

    const binPath = join(root, 'nested', 'icon.bin');
    assert.equal((await writeBufferIfChanged(binPath, Buffer.from([1, 2, 3]))).written, true);
    assert.equal((await writeBufferIfChanged(binPath, Buffer.from([1, 2, 3]))).written, false);
    assert.equal((await writeBufferIfChanged(binPath, Buffer.from([1, 2, 4]))).written, true);

    const copyTarget = join(root, 'nested', 'copied.bin');
    const c1 = await syncFileIncremental(binPath, copyTarget);
    assert.equal(c1.copiedFiles, 1);
    const c2 = await syncFileIncremental(binPath, copyTarget);
    assert.equal(c2.copiedFiles, 0);
    assert.equal(c2.skippedFiles, 1);

    const pruned = await pruneDirectoryChildren(join(root, 'nested'), new Set(['manifest.json']));
    assert.equal(pruned, 2);
    assert.equal(existsSync(textPath), true);
    assert.equal(existsSync(binPath), false);
    assert.equal(existsSync(copyTarget), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
