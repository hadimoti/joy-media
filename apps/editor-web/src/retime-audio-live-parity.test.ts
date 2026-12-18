import { describe, expect, it } from 'vitest';
import {
  runLiveRetimeAudioParityCheck,
  verifyLiveStereoMeterMatrix,
} from './retime-audio-live-parity.js';

describe('Live audio retime preview/export parity & stereo meter matrix helper (4C.3-04..14 / 5D-08)', () => {
  it('verifies bit-identical preview/export PCM, Part08 pitch accuracy, single-stage encoder, and binding/audibility across 44.1/48/96 kHz and desktop/cli/browser adapters', () => {
    for (const sampleRate of [44_100, 48_000, 96_000] as const) {
      for (const rate of [0.5, 2] as const) {
        for (const mode of ['follow-rate', 'preserve-pitch'] as const) {
          const adapter =
            sampleRate === 44_100 ? 'browser' : sampleRate === 96_000 ? 'cli' : 'desktop';
          const report = runLiveRetimeAudioParityCheck({
            sampleRate,
            rate,
            mode,
            adapter,
          });
          expect(report.ok).toBe(true);
          expect(report.maxSampleDelta).toBe(0);
          expect(report.decoderRestartCount).toBe(1);
          expect(report.alreadyRetimed).toBe(true);
          expect(report.bindingApproved).toBe(true);
          expect(report.mutedSuppressedDecode).toBe(true);
        }
      }
    }
  });

  it('verifies full 5D-08 stereo meter signal matrix (left-only, right-only, anti-phase, single-sample impulse, bypass/reset, silence −∞, unavailable —)', () => {
    const matrix = verifyLiveStereoMeterMatrix();
    expect(matrix).toEqual({
      ok: true,
      leftOnlyDistinct: true,
      rightOnlyDistinct: true,
      antiPhaseBothLoud: true,
      impulseRetainedAndLatched: true,
      bypassPreservedLatch: true,
      resetClearedLatch: true,
      silenceReadout: '−∞',
      unavailableReadout: '—',
    });
  });
});
