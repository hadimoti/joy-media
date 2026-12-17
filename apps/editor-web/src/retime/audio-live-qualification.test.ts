import { describe, expect, it } from 'vitest';
import { runFullRetimeAudioQualification } from './audio-live-qualification.js';

describe('in-app audio retime & stereo meter qualification (4C.3-04, 4C.3-07..14, 5D-08)', () => {
  it('passes all 9 audio retime tasks and stereo meter fidelity matrix cleanly', async () => {
    const report = await runFullRetimeAudioQualification();
    expect(report.dsp4c304.ok).toBe(true);
    expect(report.dsp4c304.freezeHoldSilence).toBe(true);
    expect(report.dsp4c304.reverseExact).toBe(true);
    expect(report.audibility4c307.ok).toBe(true);
    expect(report.sourceBinding4c308.ok).toBe(true);
    expect(report.transport4c309.ok).toBe(true);
    expect(report.singleStageEncode4c310.ok).toBe(true);
    expect(report.fourRouteParity4c311.ok).toBe(true);
    expect(report.numberedFrameOracle4c312.ok).toBe(true);
    expect(report.longSourceBounds4c313.ok).toBe(true);
    expect(report.clockPitchMatrix4c314.ok).toBe(true);
    expect(report.clockPitchMatrix4c314.splitEqualsSingle).toBe(true);
    expect(report.clockPitchMatrix4c314.blockSizeInvariant).toBe(true);
    expect(report.meterFidelity5d08.ok).toBe(true);
    expect(report.ok).toBe(true);
  });
});
