import { describe, expect, it } from 'vitest';
import { evaluateMasterDeliveryCertification, isVerificationReport } from './verify-export-cmd.js';

describe('decoded video report evidence', () => {
  const track = { codec: 'h264', width: 640, height: 360, decodedFrames: 1, frameRate: 1 };
  const report = {
    container: 'mp4',
    durationUs: 1_000_000,
    videoTrackCount: 1,
    decodedVideoFrames: 1,
    videoTracks: [track],
    audioTrackCount: 0,
    decodedAudioFrames: 0,
    audioTracks: [],
  };

  it('accepts legacy and valid decoded-frame dimensions', () => {
    expect(isVerificationReport(report)).toBe(true);
    expect(
      isVerificationReport({
        ...report,
        videoTracks: [{ ...track, firstDecodedFrame: { width: 320, height: 180 } }],
      }),
    ).toBe(true);
  });

  it('rejects malformed decoded-frame dimensions', () => {
    for (const firstDecodedFrame of [{ width: 0, height: 180 }, { width: 320 }, null]) {
      expect(
        isVerificationReport({ ...report, videoTracks: [{ ...track, firstDecodedFrame }] }),
      ).toBe(false);
    }
  });

  it('refuses verified-master for excerptOnly workprint, stale revision, partial range, or missing sha256', () => {
    const validBase = {
      preset: 'master' as const,
      revision: 'rev-4',
      currentRevision: 'rev-4',
      excerptOnly: false,
      coveredRangeUs: [0, 3_000_000] as const,
      requestedRangeUs: [0, 3_000_000] as const,
      sha256: 'a'.repeat(64),
      decodedVideoFrames: 90,
      audioChannels: 2,
      audioPeakDb: -3.5,
      verification: report,
    };

    expect(evaluateMasterDeliveryCertification(validBase)).toMatchObject({
      certified: true,
      deliveryTier: 'verified-master',
      audio: { present: true, measured: true, listened: false, hasHeadroom: true },
    });

    expect(
      evaluateMasterDeliveryCertification({ ...validBase, preset: 'workprint', excerptOnly: true }),
    ).toMatchObject({
      certified: false,
      deliveryTier: 'workprint-only',
      reasonCode: 'EXCERPT_CANNOT_CERTIFY_MASTER',
    });

    expect(evaluateMasterDeliveryCertification({ ...validBase, excerptOnly: true })).toMatchObject({
      certified: false,
      deliveryTier: 'workprint-only',
      reasonCode: 'EXCERPT_CANNOT_CERTIFY_MASTER',
    });

    expect(evaluateMasterDeliveryCertification({ ...validBase, revision: 'rev-3' })).toMatchObject({
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'STALE_REVISION',
    });

    expect(
      evaluateMasterDeliveryCertification({ ...validBase, coveredRangeUs: [0, 1_500_000] }),
    ).toMatchObject({
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'INCOMPLETE_RANGE',
    });

    const { sha256: _omittedSha, ...withoutSha256 } = validBase;
    expect(evaluateMasterDeliveryCertification(withoutSha256)).toMatchObject({
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'MISSING_ARTIFACT_SHA256',
    });
  });
});
