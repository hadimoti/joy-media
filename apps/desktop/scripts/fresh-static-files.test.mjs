import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFreshStaticFiles } from './fresh-static-files.mjs';

test('preserve mode creates fresh static files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-static-fresh-'));
  await writeFreshStaticFiles(root, [
    { relativePath: 'preload/a.cjs', content: 'first' },
    { relativePath: 'assets/icon.ico', content: Buffer.from([1, 2, 3]) },
  ]);
  assert.equal(await readFile(join(root, 'preload/a.cjs'), 'utf8'), 'first');
  assert.deepEqual(await readFile(join(root, 'assets/icon.ico')), Buffer.from([1, 2, 3]));
});

test('preflight preserves all old files when any destination exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-static-existing-'));
  await mkdir(join(root, 'assets'));
  const existing = join(root, 'assets/icon.ico');
  await writeFile(existing, 'original');
  await assert.rejects(
    writeFreshStaticFiles(root, [
      { relativePath: 'preload/a.cjs', content: 'first' },
      { relativePath: 'assets/icon.ico', content: 'replacement' },
    ]),
    /refuses to replace/,
  );
  assert.equal(await readFile(existing, 'utf8'), 'original');
  await assert.rejects(readFile(join(root, 'preload/a.cjs')), { code: 'ENOENT' });
});

test('rejects escaping and duplicate static destinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-static-unsafe-'));
  await assert.rejects(
    writeFreshStaticFiles(root, [{ relativePath: '../outside', content: '' }]),
    /Invalid/,
  );
  await assert.rejects(
    writeFreshStaticFiles(root, [
      { relativePath: 'x', content: '' },
      { relativePath: 'x', content: '' },
    ]),
    /Duplicate/,
  );
});

test('refuses a symlinked static output directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-static-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'joy-static-target-'));
  await symlink(outside, join(root, 'preload'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    writeFreshStaticFiles(root, [{ relativePath: 'preload/a.cjs', content: 'data' }]),
    /Unsafe/,
  );
  await assert.rejects(readFile(join(outside, 'a.cjs')), { code: 'ENOENT' });
});
