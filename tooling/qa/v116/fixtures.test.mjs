import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileHash, seedMedia, stereoImpulses } from './fixtures.mjs';
import { inspectSource } from './inventory.mjs';

test('seeded media copies retain source identity and generate a channel-specific PCM witness', () => {
  const temp = mkdtempSync(join(tmpdir(), 'joy-v116-media-test-'));
  try {
    const first = seedMedia(join(temp, 'first'));
    const second = seedMedia(join(temp, 'second'));
    assert.deepEqual(first, second);
    assert.equal(first.length, 10);
    assert.notEqual(
      first.find(({ name }) => name === 'same-name-a/Shot.mp4').sha256,
      first.find(({ name }) => name === 'same-name-b/Shot.mp4').sha256,
    );
    for (const { name, sha256 } of first) {
      assert.equal(fileHash(join(temp, 'first', name)), sha256);
    }
    const audio = stereoImpulses();
    assert.equal(audio.toString('ascii', 8, 12), 'WAVE');
    assert.equal(audio.readUInt16LE(22), 2);
    assert.equal(audio.readUInt32LE(24), 48_000);
    assert.equal(audio.length, 44 + 48_000 * 4 * 2);
    const frame = (i) => [audio.readInt16LE(44 + i * 4), audio.readInt16LE(46 + i * 4)];
    assert.deepEqual(frame(12_000), [32_767, 0]);
    assert.deepEqual(frame(60_000), [0, -32_768]);
    assert.deepEqual(frame(60_001), [0, 0]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('static inventory keeps controls, named state guards and independent registrations', () => {
  const rows = inspectSource(
    'fixture.tsx',
    [
      "const IPC_CHANNELS = ['desktop.a', 'desktop.b'];",
      "const widget = <Toggle aria-label='Keep audio' disabled={!selected} onClick={toggle} />;",
      "registry.register('file.open', open);",
      "document.addEventListener('keydown', onKeys);",
      'const layout = <div />;',
    ].join('\n'),
  );
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0].values, ['desktop.a', 'desktop.b']);
  assert.equal(rows[1].props.disabled, '{!selected}');
  assert.deepEqual(rows[1].handlers, ['onClick']);
  assert.deepEqual(
    rows.map(({ kind }) => kind),
    ['catalog', 'jsx', 'call', 'call'],
  );
  assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length);
});
