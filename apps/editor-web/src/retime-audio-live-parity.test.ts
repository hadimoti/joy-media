import { describe, expect, it } from 'vitest';
import { runLiveRetimeAudioParityCheck } from './retime-audio-live-parity.js';

describe('Live audio retime preview/export parity helper (4C.3-04..14)', () => {
  it('verifies bit-identical preview/export PCM, Part08 pitch accuracy, single-stage encoder, and binding/audibility across desktop/cli/browser adapters', () => {
    for (const adapter of ['desktop', 'cli', 'browser'] as const) {
      for (const mode of ['follow-rate', 'preserve-pitch'] as const) {
        const report = runLiveRetimeAudioParityCheck({
          sampleRate: 48_000,
          rate: 2,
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
  });
});
