import { describe, expect, it } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import { decodeTimelineFineWaveform } from './timeline-fine-waveform.js';

/** Two minute stereo PCM with an anti-phase impulse halfway through. */
function longStereo(): Blob {
  const rate = 8000,
    frames = 120 * rate;
  const bytes = new Uint8Array(44 + frames * 4);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ] as const)
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 4, true);
  const offset = 44 + (60 * rate + 4000) * 4;
  view.setInt16(offset, 24576, true);
  view.setInt16(offset + 2, -24576, true);
  return new Blob([bytes], { type: 'audio/wav' });
}
const clip: VideoClip = {
  id: 'long',
  assetId: 'original',
  kind: 'video',
  startUs: 0,
  durationUs: 120_000_000,
  sourceInUs: 0,
};
describe('fine source-backed timeline waveform', () => {
  it('reads a bounded region of long real stereo PCM without cancelling anti-phase channels', async () => {
    const result = await decodeTimelineFineWaveform(
      longStereo(),
      clip,
      { startUs: 60_000_000, endUs: 61_000_000 },
      80,
      new AbortController().signal,
    );
    expect(result).toHaveLength(80);
    expect(result![40]).toMatchObject({ min: -0.75, max: 0.75 });
    expect(result!.filter((p) => p && (p.min !== 0 || p.max !== 0))).toHaveLength(1);
  });
  it('refines a ten-second viewport from one long source with bounded sequential reads', async () => {
    const result = await decodeTimelineFineWaveform(
      longStereo(),
      clip,
      { startUs: 55_000_000, endUs: 65_000_000 },
      100,
      new AbortController().signal,
    );
    expect(result).toHaveLength(100);
    expect(result![55]).toMatchObject({ min: -0.75, max: 0.75 });
    expect(result!.filter((p) => p && (p.min !== 0 || p.max !== 0))).toHaveLength(1);
  });
  it('keeps exact original pixel ownership across uneven chunk boundaries and reverse', async () => {
    const signal = new AbortController().signal;
    const forward = await decodeTimelineFineWaveform(
      longStereo(),
      clip,
      { startUs: 55_000_001, endUs: 65_000_008 },
      97,
      signal,
    );
    expect(forward).toHaveLength(97);
    expect(forward![53]).toMatchObject({ min: -0.75, max: 0.75 });
    expect(forward!.filter((p) => p && (p.min !== 0 || p.max !== 0))).toHaveLength(1);
    const reverse = await decodeTimelineFineWaveform(
      longStereo(),
      { ...clip, sourceInUs: 65_000_000, reversed: true },
      { startUs: 0, endUs: 10_000_000 },
      100,
      signal,
    );
    expect(reverse).toHaveLength(100);
    expect(reverse![45]).toMatchObject({ min: -0.75, max: 0.75 });
  });
  it('refuses oversized or retimed reads and honors cancellation', async () => {
    const blob = longStereo();
    expect(
      await decodeTimelineFineWaveform(
        blob,
        clip,
        { startUs: 0, endUs: 31_000_000 },
        80,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(
      await decodeTimelineFineWaveform(
        blob,
        { ...clip, playbackRate: 4 },
        { startUs: 0, endUs: 8_000_000 },
        80,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    await expect(
      decodeTimelineFineWaveform(
        blob,
        clip,
        { startUs: 0, endUs: 1_000_000 },
        80,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
