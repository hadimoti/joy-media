import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseGifMetadata, verifyGifArtifact } from './render-encode.js';

describe('saved-project GIF verification', () => {
  it('parses decoded image descriptors and delays from the animated GIF fixture', () => {
    const bytes = readFileSync(
      new URL('../../../../packages/test-fixtures/media/animated.gif', import.meta.url),
    );

    const metadata = parseGifMetadata(bytes);

    expect(metadata).toMatchObject({ width: 160, height: 96, frameCount: 4 });
    expect(metadata.frameDelaysCentiseconds).toHaveLength(4);
    expect(metadata.frameDelaysCentiseconds.every((delay) => delay > 0 && delay <= 65_535)).toBe(
      true,
    );
  });

  it('checks GIF timing against video cadence, not a padded AAC container duration', () => {
    const metadata = {
      width: 2,
      height: 2,
      frameCount: 3,
      frameDelaysCentiseconds: [3, 4, 3],
      loopCount: 0,
    } as const;
    const probe = {
      streams: [{ codec_name: 'gif', width: 2, height: 2, nb_read_frames: '3' }],
      format: { duration: '0.100000' },
    };

    expect(
      verifyGifArtifact(metadata, probe, {
        width: 2,
        height: 2,
        decodedFrames: 3,
        durationUs: 106_667,
        frameRate: 30,
        frameRateNumerator: 30,
        frameRateDenominator: 1,
      }),
    ).toMatchObject({
      container: 'gif',
      decodedFrames: 3,
      durationUs: 100_000,
      videoCadenceDurationUs: 100_000,
      sourceContainerDurationUs: 106_667,
      durationErrorUs: 0,
      delaySumCentiseconds: 10,
      loopCount: 0,
      infiniteLoop: true,
      audioPreserved: false,
      transparencyPreserved: false,
    });

    expect(() =>
      verifyGifArtifact({ ...metadata, loopCount: 1 }, probe, {
        width: 2,
        height: 2,
        decodedFrames: 3,
        durationUs: 106_667,
        frameRate: 30,
        frameRateNumerator: 30,
        frameRateDenominator: 1,
      }),
    ).toThrow(/infinite-loop/u);
    expect(() =>
      verifyGifArtifact(metadata, probe, {
        width: 2,
        height: 2,
        decodedFrames: 4,
        durationUs: 106_667,
        frameRate: 30,
        frameRateNumerator: 30,
        frameRateDenominator: 1,
      }),
    ).toThrow(/frame count/u);
  });
});
