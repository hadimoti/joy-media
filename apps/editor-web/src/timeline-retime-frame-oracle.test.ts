import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type VideoClip,
} from '@joy-media/project-schema';
import { evaluateNumberedFrameAgreementOracle } from './timeline-retime-frame-oracle.js';

describe('numbered-frame preview, filmstrip & export agreement oracle (4C.3-12)', () => {
  it.each([
    ['forward 29.97fps', 'forward' as const, { num: 30_000, den: 1_001 }],
    ['reverse 23.976fps', 'reverse' as const, { num: 24_000, den: 1_001 }],
  ])(
    'agrees across head, middle, tail, knots, seeks, loops, and selected range (%s)',
    (_label, direction, compRate) => {
      const placement = createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: false,
          points: [
            { at: 0, speed: 0.5, easing: 'smooth' },
            { at: 0.5, speed: 2, easing: 'linear' },
            { at: 1, speed: 1, easing: 'linear' },
          ],
        },
        { startUs: 500_000, endUs: 4_500_000, mediaDurationUs: 6_000_000, direction },
        3_000_000,
      );
      const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate: compRate });
      if (!compiled.ok) throw new Error(compiled.reason);

      const clip: VideoClip = {
        id: 'oracle-clip',
        kind: 'video',
        assetId: 'asset-numbered',
        startUs: 1_000_000,
        durationUs: compiled.placement.durationUs,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: compiled.remap,
      };

      const report = evaluateNumberedFrameAgreementOracle({
        clip,
        compositionFrameRate: compRate,
        sourceFrameRate: compRate,
        mediaDurationUs: 6_000_000,
        selectedRange: { startUs: 1_200_000, endUs: 3_600_000 },
      });

      expect(report.ok).toBe(true);
      expect(report.entries.some((e) => e.label === 'head')).toBe(true);
      expect(report.entries.some((e) => e.label === 'middle')).toBe(true);
      expect(report.entries.some((e) => e.label === 'tail')).toBe(true);
      expect(report.entries.some((e) => e.label === 'knot')).toBe(true);
      expect(report.entries.some((e) => e.label === 'seek')).toBe(true);
      expect(report.entries.some((e) => e.label === 'loop')).toBe(true);
      expect(report.entries.some((e) => e.label === 'range')).toBe(true);
      for (const entry of report.entries) {
        expect(entry.withinPart08Limit).toBe(true);
        expect(entry.monitorSourceTimeUs).toBe(entry.exportSourceTimeUs);
        expect(entry.filmstripNearestSourceTimeUs).toBeDefined();
      }
      expect(report.publishedExpectedFrames.length).toBe(report.entries.length);
    },
  );
});
