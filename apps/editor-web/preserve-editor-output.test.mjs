import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservePreservedEditorOutput } from './preserve-editor-output.mjs';

function config(root) {
  return { root, build: { outDir: 'dist', emptyOutDir: false, rollupOptions: {} } };
}

test('reserves a fresh dist and refuses to replace existing output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-preserve-vite-test-'));
  reservePreservedEditorOutput(config(root));
  await writeFile(join(root, 'dist', 'sentinel'), 'keep');
  assert.throws(() => reservePreservedEditorOutput(config(root)), /refuses to replace/);
  assert.equal(await readFile(join(root, 'dist', 'sentinel'), 'utf8'), 'keep');
});

test('refuses settings that could clean or redirect output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-preserve-vite-settings-'));
  for (const changes of [
    { outDir: 'other' },
    { emptyOutDir: true },
    { rollupOptions: { output: { dir: 'elsewhere' } } },
    { rollupOptions: { output: [{ file: 'elsewhere' }] } },
    { ssr: true },
    { watch: {} },
  ]) {
    const settings = config(root);
    assert.throws(() =>
      reservePreservedEditorOutput({ ...settings, build: { ...settings.build, ...changes } }),
    );
  }
});
