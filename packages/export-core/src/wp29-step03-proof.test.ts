import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  exportFcpxmlTimeline,
  exportXmemlTimeline,
  importFcpxmlTimeline,
  importXmemlTimeline,
  remuxBrowserMp4,
  verifyExportAgainstManifest,
} from './index.js';

const manifest = {
  projectId: 'wp29-step03-proof',
  revision: 1,
  width: 320,
  height: 180,
  frameRate: 30,
  durationUs: 3_000_000,
  preset: 'social-h264-aac',
} as const;

interface VolumeMeasurement {
  readonly meanDb: number;
  readonly maxDb: number;
}

function runFfmpeg(args: readonly string[], label: string): string {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf8', shell: false });
  if (result.status !== 0) {
    throw new Error(`${label} failed: ${result.stderr}`);
  }
  return result.stderr;
}

function renderBrowserRecorderFixture(outputPath: string, gain: number): void {
  runFfmpeg(
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=#202020:s=${manifest.width}x${manifest.height}:r=${manifest.frameRate}:d=3`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=997:sample_rate=48000:duration=3',
      '-filter:a',
      `volume=${gain}`,
      '-t',
      '3',
      '-c:v',
      'libvpx-vp9',
      '-deadline',
      'realtime',
      '-cpu-used',
      '8',
      '-c:a',
      'libopus',
      '-b:a',
      '96k',
      '-f',
      'mp4',
      outputPath,
    ],
    'browser-recorder fixture encode',
  );
}

function parseDb(output: string, field: 'mean_volume' | 'max_volume'): number {
  const match = output.match(new RegExp(`${field}:\\s*(-?inf|[+-]?\\d+(?:\\.\\d+)?)\\s+dB`, 'i'));
  if (match === null) throw new Error(`FFmpeg volumedetect did not report ${field}`);
  return match[1]!.toLowerCase() === '-inf' ? Number.NEGATIVE_INFINITY : Number(match[1]);
}

function measureVolume(path: string): VolumeMeasurement {
  const output = runFfmpeg(
    [
      '-hide_banner',
      '-nostats',
      '-i',
      path,
      '-map',
      '0:a:0',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    'FFmpeg volumedetect',
  );
  return {
    meanDb: parseDb(output, 'mean_volume'),
    maxDb: parseDb(output, 'max_volume'),
  };
}

describe('WP-29 STEP-03 retained export duration and audio proof', () => {
  it('verifies one-frame duration tolerance plus audible, muted, and gain-direction output', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-wp29-step03-'));
    try {
      const cases = [
        { id: 'audible', gain: 1 },
        { id: 'gain-minus-12db', gain: 0.25 },
        { id: 'muted', gain: 0 },
      ] as const;

      const measurements = cases.map(({ id, gain }) => {
        const browserPath = join(directory, `${id}-browser.mp4`);
        const exportPath = join(directory, `${id}-export.mp4`);
        renderBrowserRecorderFixture(browserPath, gain);
        remuxBrowserMp4(browserPath, exportPath, manifest.frameRate);
        const probe = verifyExportAgainstManifest(exportPath, manifest);
        return {
          id,
          durationUs: probe.durationUs,
          durationDeltaUs: Math.abs(probe.durationUs - manifest.durationUs),
          ...measureVolume(exportPath),
        };
      });

      const audible = measurements.find((measurement) => measurement.id === 'audible')!;
      const quieter = measurements.find((measurement) => measurement.id === 'gain-minus-12db')!;
      const muted = measurements.find((measurement) => measurement.id === 'muted')!;
      const oneFrameUs = Math.ceil(1_000_000 / manifest.frameRate);
      const expectedGainDeltaDb = 20 * Math.log10(1 / 0.25);
      const measuredGainDeltaDb = audible.meanDb - quieter.meanDb;

      expect(measurements.every(({ durationDeltaUs }) => durationDeltaUs <= oneFrameUs)).toBe(true);
      expect(audible.meanDb).toBeGreaterThan(-40);
      expect(audible.maxDb).toBeGreaterThan(-30);
      expect(muted.meanDb).toBeLessThanOrEqual(-70);
      expect(muted.maxDb).toBeLessThanOrEqual(-70);
      expect(quieter.meanDb).toBeLessThan(audible.meanDb);
      expect(measuredGainDeltaDb).toBeCloseTo(expectedGainDeltaDb, 0);

      process.stdout.write(
        `WP29_STEP03_PROOF ${JSON.stringify({
          expectedDurationUs: manifest.durationUs,
          oneFrameToleranceUs: oneFrameUs,
          expectedGainDeltaDb,
          measuredGainDeltaDb,
          measurements,
        })}\n`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('round-trips FCPXML 1.10+ and Premiere/Resolve XMEML v5 cuts, transforms, markers, titles, and audio gain with loss reports', () => {
    const doc = {
      name: 'XCHG-01-T1 Proof Sequence',
      width: 1920,
      height: 1080,
      frameRate: { numerator: 24, denominator: 1 },
      durationUs: 2_000_000,
      assets: [
        {
          id: 'vid-1',
          kind: 'video' as const,
          name: 'clip.mp4',
          relativePath:
            './media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4',
          width: 1920,
          height: 1080,
          durationUs: 4_000_000,
          frameRate: { numerator: 24, denominator: 1 },
          hasVideo: true,
          hasAudio: true,
        },
      ],
      tracks: [
        {
          id: 'v1',
          kind: 'video' as const,
          name: 'V1',
          order: 0,
          lane: 0,
          enabled: true,
          locked: false,
          clips: [
            {
              id: 'c1',
              kind: 'video' as const,
              name: 'Cut 1',
              assetId: 'vid-1',
              startUs: 0,
              durationUs: 1_000_000,
              sourceInUs: 250_000,
              transform: { x: 40, y: -20, scaleX: 1.1, scaleY: 1.1, rotationDeg: 5 },
              unsupportedEffects: [{ name: 'Film Halation', category: 'shader' }],
            },
          ],
        },
        {
          id: 't1',
          kind: 'title' as const,
          name: 'Titles',
          order: 1,
          lane: 1,
          enabled: true,
          locked: false,
          clips: [
            {
              id: 'title-1',
              kind: 'title' as const,
              name: 'Title',
              startUs: 500_000,
              durationUs: 1_000_000,
              sourceInUs: 0,
              lane: 1,
              title: { text: 'سلام دنیا' },
            },
          ],
        },
        {
          id: 'a1',
          kind: 'audio' as const,
          name: 'A1',
          order: 2,
          lane: -1,
          role: 'dialogue',
          enabled: true,
          locked: false,
          clips: [
            {
              id: 'a-c1',
              kind: 'audio' as const,
              name: 'Voice',
              assetId: 'vid-1',
              startUs: 0,
              durationUs: 2_000_000,
              sourceInUs: 0,
              lane: -1,
              role: 'dialogue',
              gain: 0.25,
            },
          ],
        },
      ],
      markers: [{ id: 'm1', timeUs: 1_500_000, label: 'Note', kind: 'marker' as const }],
    };

    const fcpOut = exportFcpxmlTimeline(doc);
    expect(fcpOut.ok).toBe(true);
    if (!fcpOut.ok) throw new Error('FCPXML export failed');
    expect(fcpOut.fidelityReport.counts.unsupportedEffects).toBe(1);
    expect(fcpOut.losses).toContainEqual(
      expect.objectContaining({ code: 'unsupported-effect', effectName: 'Film Halation' }),
    );
    const fcpIn = importFcpxmlTimeline(fcpOut.xml);
    expect(fcpIn.ok).toBe(true);
    if (!fcpIn.ok) throw new Error('FCPXML import failed');
    expect(fcpIn.document.tracks[1]?.clips[0]?.transform).toMatchObject({
      x: 40,
      y: -20,
      rotationDeg: 5,
    });
    expect(fcpIn.document.tracks[0]?.clips[0]?.gain).toBeCloseTo(0.25, 3);
    expect(fcpIn.document.tracks[2]?.clips[0]?.title?.text).toBe('سلام دنیا');

    const xmemlOut = exportXmemlTimeline(doc, { version: 5 });
    expect(xmemlOut.ok).toBe(true);
    if (!xmemlOut.ok) throw new Error('XMEML export failed');
    expect(xmemlOut.losses).toContainEqual(
      expect.objectContaining({ code: 'unsupported-effect', effectName: 'Film Halation' }),
    );
    const xmemlIn = importXmemlTimeline(xmemlOut.xml);
    expect(xmemlIn.ok).toBe(true);
    if (!xmemlIn.ok) throw new Error('XMEML import failed');
    expect(xmemlIn.document.tracks[0]?.clips[0]?.transform).toMatchObject({
      x: 40,
      y: -20,
      rotationDeg: 5,
    });
    expect(xmemlIn.document.tracks[1]?.clips[0]?.title?.text).toBe('سلام دنیا');
    expect(xmemlIn.document.tracks[2]?.clips[0]?.gain).toBeCloseTo(0.25, 3);
    expect(xmemlIn.document.markers[0]?.timeUs).toBe(1_500_000);
  });
});
