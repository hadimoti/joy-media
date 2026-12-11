import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { publishFcpxmlDirectory, validateFcpxmlCadence } from './fcpxml-bundle.js';

it('requires every decoded frame to match the exact constant source grid', () => {
  const metadata = {
    streams: [
      {
        width: 64,
        height: 64,
        r_frame_rate: '30/1',
        avg_frame_rate: '30/1',
        time_base: '1/15360',
        start_pts: 0,
        duration_ts: 1536,
        nb_read_frames: '3',
      },
    ],
  };
  expect(validateFcpxmlCadence(metadata, '0,512\n512,512\n1024,512\n')).toEqual({
    width: 64,
    height: 64,
    frameRate: { numerator: 30, denominator: 1 },
    durationUs: 100000,
  });
  expect(() => validateFcpxmlCadence(metadata, '0,512\n513,512\n1024,512\n')).toThrow();
  expect(() => validateFcpxmlCadence(metadata, '0,512\n512,511\n1024,512\n')).toThrow();
  expect(() =>
    validateFcpxmlCadence(
      { streams: [{ ...metadata.streams[0], start_pts: 1 }] },
      '0,512\n512,512\n1024,512\n',
    ),
  ).toThrow();
});

it('publishes the marker last, preserves existing outputs and cleans a refused new directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-fcpxml-'));
  try {
    const project = join(root, 'source.joyproj');
    await mkdir(project);
    const source = join(root, 'source.bin');
    const bytes = Buffer.from('owned source');
    await writeFile(source, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const media = [
      {
        assetId: 'asset',
        path: source,
        sha256,
        bytes: bytes.length,
        relativePath: `./media/${sha256}.mp4`,
        width: 64,
        height: 64,
        frameRate: { numerator: 30, denominator: 1 },
        durationUs: 100000,
        startUs: 0 as const,
        constantFrameRate: true as const,
      },
    ];
    const failed = join(root, 'failed.fcpxmld');
    await expect(
      publishFcpxmlDirectory(failed, project, '<fcpxml/>', media, () => {
        throw new Error('stale');
      }),
    ).rejects.toThrow('stale');
    await expect(stat(failed)).rejects.toThrow();
    const output = join(root, 'success.fcpxmld');
    await publishFcpxmlDirectory(output, project, '<fcpxml/>', media, () => undefined);
    expect(await readFile(join(output, 'Info.fcpxml'), 'utf8')).toBe('<fcpxml/>');
    expect(await readFile(join(output, 'media', `${sha256}.mp4`))).toEqual(bytes);
    await expect(
      publishFcpxmlDirectory(output, project, '<other/>', media, () => undefined),
    ).rejects.toThrow();
    expect(await readFile(join(output, 'Info.fcpxml'), 'utf8')).toBe('<fcpxml/>');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
