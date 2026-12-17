import { describe, expect, it } from 'vitest';
import { createSpeedCurvePlacement } from '@joy-media/project-schema';
import {
  assertFourRouteRetimeParity,
  buildNumberedFrameClockOracle,
  evaluateRetimeRouteContract,
  type RetimeAuthoringRoute,
} from './retime-oracle-parity.js';

describe('Four-route retime parity & numbered-frame visual clock oracle (4C.3-11 / 4C.3-12)', () => {
  const routes: readonly RetimeAuthoringRoute[] = ['ui', 'cli', 'mcp', 'joycode'];

  it('produces identical legal range, duration, pitch mode, and refusals across UI, CLI, MCP, and JoyCode (4C.3-11)', () => {
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: 0.5, easing: 'linear' },
          { at: 0.5, speed: 2, easing: 'linear' },
          { at: 1, speed: 1, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
      3_000_000,
    );

    const results = routes.map((route) =>
      evaluateRetimeRouteContract(route, placement, {
        sourceFrameRate: { num: 30, den: 1 },
        audioSampleRate: 48_000,
      }),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(assertFourRouteRetimeParity(results)).toEqual({ ok: true, routes });

    // Stale revision refuses identically across all four routes.
    const staleResults = routes.map((route) =>
      evaluateRetimeRouteContract(route, placement, {
        sourceFrameRate: { num: 30, den: 1 },
        staleRevision: true,
      }),
    );
    expect(staleResults.every((r) => !r.ok && r.refusalCode === 'STALE_REVISION')).toBe(true);
    expect(assertFourRouteRetimeParity(staleResults)).toEqual({ ok: true, routes });

    // Rejects descriptor-only mock claiming ok with < 2 compiled keyframes.
    expect(
      assertFourRouteRetimeParity(
        results.map((r, i) => (i === 1 ? { ...r, compiledKeyframeCount: 0 } : r)),
      ).ok,
    ).toBe(false);
  });

  it('publishes exact numbered-frame IDs across forward, reverse, selected range, and fractional 23.976/29.97 rates (4C.3-12)', () => {
    for (const direction of ['forward', 'reverse'] as const) {
      const placement = createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: false,
          points: [
            { at: 0, speed: 1, easing: 'linear' },
            { at: 0.5, speed: 2, easing: 'linear' },
            { at: 1, speed: 1, easing: 'linear' },
          ],
        },
        { startUs: 0, endUs: 2_000_000, mediaDurationUs: 4_000_000, direction },
        1_500_000,
      );

      const oracle = buildNumberedFrameClockOracle(placement, {
        compositionFrameRate: { num: 30000, den: 1001 },
        sourceFrameRate: { num: 24000, den: 1001 },
      });
      const head = oracle.samples.find((s) => s.label === 'head')!;
      const middle = oracle.samples.find((s) => s.label === 'middle')!;
      const tail = oracle.samples.find((s) => s.label === 'tail')!;
      if (direction === 'forward') {
        expect(head.sourceTimeUs).toBeLessThan(middle.sourceTimeUs);
        expect(middle.sourceTimeUs).toBeLessThan(tail.sourceTimeUs);
        expect(head.expectedSourceFrameId).toBeLessThanOrEqual(tail.expectedSourceFrameId);
      } else {
        expect(head.sourceTimeUs).toBeGreaterThan(middle.sourceTimeUs);
        expect(middle.sourceTimeUs).toBeGreaterThan(tail.sourceTimeUs);
        expect(head.expectedSourceFrameId).toBeGreaterThanOrEqual(tail.expectedSourceFrameId);
      }

      // Selected range oracle stays bounded strictly within the selected window.
      const subOracle = buildNumberedFrameClockOracle(placement, {
        compositionFrameRate: { num: 24000, den: 1001 },
        sourceFrameRate: { num: 24000, den: 1001 },
        selectedRangeUs: { startUs: 250_000, endUs: 1_000_000 },
      });
      expect(subOracle.samples.find((s) => s.label === 'head')!.compositionTimeUs).toBe(250_000);
      expect(subOracle.samples.find((s) => s.label === 'tail')!.compositionTimeUs).toBe(999_999);
    }
  });
});
