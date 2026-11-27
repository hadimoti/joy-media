import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFreshBundle } from './fresh-bundle-file.mjs';

test('preserve mode writes a new bundle and cannot replace an existing one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-preserve-bundle-test-'));
  const path = join(root, 'dist', 'joy-media-bundle.mjs');
  await writeFreshBundle(path, Buffer.from('first'));
  await assert.rejects(writeFreshBundle(path, Buffer.from('second')), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'first');
});
