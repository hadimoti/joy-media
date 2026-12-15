import { expect, it } from 'vitest';
import { MAX_OFFLINE_STEREO_PCM_BYTES } from '@joy-media/audio-core/offline';
import { preflightExportPcm } from './export-pcm-budget.js';

const dry = () => ({ config: {}, effects: [] });
const interval = {
  sampleRate: 48_000,
  channels: 2,
  outputInterval: 'absolute-frame',
  startUs: 501,
  endUs: 1_000,
} as const;

it('reserves full clip stereo inputs once even when exporting a short mark', () => {
  const available = preflightExportPcm(
    interval,
    [
      { startUs: 0, durationUs: 501 },
      { startUs: 501, durationUs: 499 },
      { startUs: 1, durationUs: 1 },
    ],
    true,
    dry,
  );
  expect(available).toBe(MAX_OFFLINE_STEREO_PCM_BYTES - 48 * 8);
});

it('rejects excessive resident clips or an oversized sink without creating PCM arrays', () => {
  const hour = 3_600_000_000;
  expect(() => preflightExportPcm(interval, [{ startUs: 0, durationUs: hour }], true, dry)).toThrow(
    RangeError,
  );
  expect(() => preflightExportPcm({ ...interval, endUs: hour }, [], false, dry)).toThrow(
    RangeError,
  );
});

it('allows a five-minute dry stereo clip without reserving inactive effects', () => {
  const clip = { startUs: 0, durationUs: 300_000_000 };
  const range = { ...interval, startUs: 0, endUs: clip.durationUs };
  expect(preflightExportPcm(range, [clip], true, dry)).toBeGreaterThan(0);
  expect(() =>
    preflightExportPcm(range, [clip], true, () => ({ config: {}, effects: ['eq'] })),
  ).toThrow(RangeError);
});
