import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';
import { exportOtioCuts, importOtioCuts } from '@joy-media/timeline-engine';
import { readOtiozPreview } from './otioz-preview.js';
import { handleProjectCommand } from './project-cmd.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import type { CliFlags } from '../cli.js';

function fixture(legacy = false) {
  const result = exportOtioCuts({
    id: 't',
    kind: 'video',
    name: 'Video',
    order: 0,
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'clip',
        kind: 'video',
        assetId: 'asset',
        startUs: 0,
        sourceInUs: 1977,
        durationUs: 98023,
      },
    ],
  });
  if (!result.ok) throw new Error('fixture refused');
  const timeline = result.value as any;
  const clip = timeline.tracks.children[0].children[0];
  const reference = {
    OTIO_SCHEMA: 'ExternalReference.1',
    name: 'asset',
    target_url: 'media/a.mp4',
  };
  if (legacy) {
    clip.OTIO_SCHEMA = 'Clip.1';
    delete clip.media_references;
    delete clip.active_media_reference_key;
    clip.media_reference = reference;
  } else clip.media_references.DEFAULT_MEDIA = reference;
  return timeline;
}
function archive(timeline = fixture(), mediaName = 'media/a.mp4') {
  return Buffer.from(
    zipSync(
      {
        'version.txt': strToU8('1.0.0'),
        'content.otio': strToU8(JSON.stringify(timeline)),
        [mediaName]: strToU8('owned synthetic media'),
      },
      { level: 0 },
    ),
  );
}
function withFile<T>(data: Uint8Array, fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'joy-otioz-preview-'));
  try {
    const path = join(dir, 'input.otioz');
    writeFileSync(path, data);
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([false, true])(
  'previews embedded Clip.2/Clip.1 references without trusting media ownership: legacy=%s',
  (legacy) => {
    const parsed = withFile(archive(fixture(legacy)), readOtiozPreview);
    const result = importOtioCuts(parsed);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value[0]).toMatchObject({ sourceInUs: 1977, durationUs: 98023, startUs: 0 });
      expect(result.value[0]!.assetId).toMatch(/^unresolved-import-/);
      expect(result.losses).toContainEqual(expect.objectContaining({ code: 'media-unresolved' }));
    }
  },
);

it('rejects missing members, traversal, corruption and excessive declared expansion', () => {
  const missing = archive(fixture(), 'media/b.mp4');
  expect(() => withFile(missing, readOtiozPreview)).toThrow();
  const unsafe = archive(fixture(), '../evil.mp4');
  expect(() => withFile(unsafe, readOtiozPreview)).toThrow();
  const corrupted = archive();
  const firstData = 30 + corrupted.readUInt16LE(26) + corrupted.readUInt16LE(28);
  corrupted[firstData] = corrupted[firstData]! ^ 1;
  expect(() => withFile(corrupted, readOtiozPreview)).toThrow();
  const expanded = archive();
  const eocd = expanded.length - 22;
  const central = expanded.readUInt32LE(eocd + 16);
  expanded.writeUInt32LE(65 * 1024 * 1024, central + 24);
  expect(() => withFile(expanded, readOtiozPreview)).toThrow();
  const duplicate = Buffer.from(
    zipSync(
      {
        'version.txt': strToU8('1.0.0'),
        'content.otio': strToU8(JSON.stringify(fixture())),
        'media/a.mp4': strToU8('a'),
        'media/b.mp4': strToU8('b'),
      },
      { level: 0 },
    ),
  );
  let index = 0;
  while ((index = duplicate.indexOf('media/b.mp4', index, 'utf8')) !== -1) {
    duplicate.write('media/a.mp4', index, 'utf8');
    index += 11;
  }
  expect(() => withFile(duplicate, readOtiozPreview)).toThrow();
  const encrypted = archive();
  const encryptedCentral = encrypted.readUInt32LE(encrypted.length - 6);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(encryptedCentral + 8) | 1, encryptedCentral + 8);
  expect(() => withFile(encrypted, readOtiozPreview)).toThrow();
  const external = fixture();
  external.tracks.children[0].children[0].media_references.DEFAULT_MEDIA.target_url =
    'https://example.invalid/media.mp4';
  expect(() => withFile(archive(external), readOtiozPreview)).toThrow();
});

it('accepts bounded deflated archive members', () => {
  const zipped = zipSync({
    'version.txt': strToU8('1.0.0'),
    'content.otio': strToU8(JSON.stringify(fixture())),
    'media/a.mp4': strToU8('a'.repeat(4096)),
  });
  expect(importOtioCuts(withFile(zipped, readOtiozPreview)).ok).toBe(true);
});

it('accepts exact integer-rate cut times and refuses fractional microseconds', () => {
  const timeline = fixture();
  const range = timeline.tracks.children[0].children[0].source_range;
  range.start_time = { OTIO_SCHEMA: 'RationalTime.1', value: 24, rate: 24 };
  range.duration = { OTIO_SCHEMA: 'RationalTime.1', value: 48, rate: 24 };
  const parsed = importOtioCuts(withFile(archive(timeline), readOtiozPreview));
  expect(parsed.ok).toBe(true);
  if (parsed.ok)
    expect(parsed.value[0]).toMatchObject({ sourceInUs: 1_000_000, durationUs: 2_000_000 });
  range.duration.value = 1;
  expect(() => withFile(archive(timeline), readOtiozPreview)).toThrow();
});

it('keeps ordinary plain OTIO preview behavior', async () => {
  const exported = exportOtioCuts({
    id: 'v',
    kind: 'video',
    name: 'Video',
    order: 0,
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'c',
        kind: 'video',
        assetId: 'original',
        startUs: 0,
        sourceInUs: 0,
        durationUs: 1_000_000,
      },
    ],
  });
  if (!exported.ok) throw new Error('fixture refused');
  const dir = mkdtempSync(join(tmpdir(), 'joy-plain-otio-'));
  try {
    const path = join(dir, 'plain.otio');
    writeFileSync(path, JSON.stringify(exported.value));
    let output: unknown;
    const exit = await withStructuredCliOutput(
      {
        emit: (value) => {
          output = value;
        },
        diagnostics: false,
      },
      () => handleProjectCommand(['interchange', 'otio-preview', path], { json: true } as CliFlags),
    );
    expect(exit).toBe(0);
    expect(output).toMatchObject({
      format: 'otio',
      writesFiles: false,
      ok: true,
      losses: expect.not.arrayContaining([
        expect.objectContaining({ code: 'embedded-media-not-imported' }),
      ]),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const qualifiedFixture =
  process.env.JOY_MEDIA_TEST_FIXTURE_ROOT === undefined
    ? 'C:/jgp/v114-overnight-20261205/xchg01-otioz-native-final-20261206/saved-native-bundle.otioz'
    : join(qualifiedTestRoot(), 'inputs', 'saved-native-bundle.otioz');
it.skipIf(!existsSync(qualifiedFixture))(
  'reads the previously qualified saved-project bundle and reports CLI preview only',
  async () => {
    const data = readFileSync(qualifiedFixture);
    const parsed = importOtioCuts(withFile(data, readOtiozPreview));
    expect(parsed.ok).toBe(true);
    if (parsed.ok)
      expect(parsed.value.map((c) => [c.sourceInUs, c.durationUs])).toEqual([
        [1977, 98023],
        [445, 99555],
      ]);
    const dir = mkdtempSync(join(tmpdir(), 'joy-otioz-cli-'));
    try {
      const path = join(dir, 'bundle.otioz');
      writeFileSync(path, data);
      let output: any;
      const exit = await withStructuredCliOutput(
        {
          emit: (value) => {
            output = value;
          },
          diagnostics: false,
        },
        () =>
          handleProjectCommand(['interchange', 'otio-preview', path], { json: true } as CliFlags),
      );
      expect(exit).toBe(0);
      expect(output).toMatchObject({
        format: 'otioz',
        writesFiles: false,
        ok: true,
        losses: expect.arrayContaining([
          expect.objectContaining({ code: 'embedded-media-not-imported' }),
        ]),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
