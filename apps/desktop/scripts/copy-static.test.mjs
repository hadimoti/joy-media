import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyDesktopStaticFiles } from './copy-static.mjs';

async function createDesktopFixture(root) {
  const desktopRoot = join(root, 'desktop');
  await mkdir(join(desktopRoot, 'src', 'preload'), { recursive: true });
  await mkdir(join(desktopRoot, 'build'), { recursive: true });

  await writeFile(
    join(desktopRoot, 'src', 'preload', 'ipc-channels.cjs'),
    "module.exports = { IPC_CHANNELS: ['joy:ping'] };\n",
    'utf8',
  );
  await writeFile(
    join(desktopRoot, 'src', 'preload', 'preload.cjs'),
    "const { IPC_CHANNELS } = require('./ipc-channels.cjs');\nmodule.exports = IPC_CHANNELS;\n",
    'utf8',
  );
  await writeFile(
    join(desktopRoot, 'src', 'preload', 'headless-render.cjs'),
    'module.exports = "headless";\n',
    'utf8',
  );
  await writeFile(join(desktopRoot, 'build', 'joy-media.ico'), Buffer.from([0, 0, 1, 0]));
  return desktopRoot;
}

test('copyDesktopStaticFiles skips unchanged disk writes on warm runs and updates when preload channels change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-copy-static-test-'));
  try {
    const desktopRoot = await createDesktopFixture(root);
    const silentOut = { write() {} };

    const cold = await copyDesktopStaticFiles({
      desktopRoot,
      preserveBuildOutputs: false,
      stdout: silentOut,
    });
    assert.equal(cold.writtenFiles, 4);
    assert.equal(cold.skippedFiles, 0);

    const preloadPath = join(desktopRoot, 'dist', 'preload', 'preload.cjs');
    const iconPath = join(desktopRoot, 'dist', 'assets', 'joy-media.ico');
    const preloadStat1 = await stat(preloadPath);
    const iconStat1 = await stat(iconPath);
    assert.match(await readFile(preloadPath, 'utf8'), /joy:ping/);

    const warm = await copyDesktopStaticFiles({
      desktopRoot,
      preserveBuildOutputs: false,
      stdout: silentOut,
    });
    assert.equal(warm.writtenFiles, 0);
    assert.equal(warm.skippedFiles, 4);
    assert.equal((await stat(preloadPath)).mtimeMs, preloadStat1.mtimeMs);
    assert.equal((await stat(iconPath)).mtimeMs, iconStat1.mtimeMs);

    // Edit ipc-channels.cjs -> only ipc-channels.cjs + inlined preload.cjs are rewritten
    await writeFile(
      join(desktopRoot, 'src', 'preload', 'ipc-channels.cjs'),
      "module.exports = { IPC_CHANNELS: ['joy:ping', 'joy:pong'] };\n",
      'utf8',
    );
    const updated = await copyDesktopStaticFiles({
      desktopRoot,
      preserveBuildOutputs: false,
      stdout: silentOut,
    });
    assert.equal(updated.writtenFiles, 2);
    assert.equal(updated.skippedFiles, 2);
    assert.match(await readFile(preloadPath, 'utf8'), /joy:pong/);
    assert.equal((await stat(iconPath)).mtimeMs, iconStat1.mtimeMs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('copyDesktopStaticFiles enforces strict fresh-only outputs when preserveBuildOutputs is true', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-copy-static-preserve-'));
  try {
    const desktopRoot = await createDesktopFixture(root);
    const silentOut = { write() {} };

    const first = await copyDesktopStaticFiles({
      desktopRoot,
      preserveBuildOutputs: true,
      stdout: silentOut,
    });
    assert.equal(first.writtenFiles, 4);

    await assert.rejects(
      copyDesktopStaticFiles({
        desktopRoot,
        preserveBuildOutputs: true,
        stdout: silentOut,
      }),
      /refuses to replace/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
