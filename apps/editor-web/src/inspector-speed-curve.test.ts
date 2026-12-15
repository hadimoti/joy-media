import { describe, expect, it } from 'vitest';
import { makeVideoClip } from '@joy-media/test-fixtures';
import { editableSpeedPlacement, prepareInspectorCurve } from './inspector-speed-curve.js';

describe('inspector speed duration guidance', () => {
  const clip = makeVideoClip('fast', 0, 2_000_000, {
    assetId: 'source',
    sourceInUs: 0,
    playbackRate: 2,
  });
  const asset = {
    id: 'source',
    kind: 'video' as const,
    displayName: 'Source',
    sha256: 'a'.repeat(64),
    bytes: 1000,
    descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
  };
  const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

  it('advertises a duration rounded down to an editable millisecond', () => {
    const base = editableSpeedPlacement(clip, asset)!;
    expect(() =>
      prepareInspectorCurve(
        'root',
        'track',
        clip,
        asset,
        { ...base, durationUs: 10_417_000 },
        clocks,
        0,
      ),
    ).toThrow('Shorten the output duration to at most 10.416 seconds');
    expect(
      prepareInspectorCurve(
        'root',
        'track',
        clip,
        asset,
        { ...base, durationUs: 10_416_000 },
        clocks,
        0,
      ),
    ).toBeDefined();
  });

  it('allows a compatible fast source at 48 kHz', () => {
    const base = editableSpeedPlacement(clip, asset)!;
    const transaction = prepareInspectorCurve(
      'root',
      'track',
      clip,
      asset,
      { ...base, durationUs: 1_000_000 },
      clocks,
      0,
    );
    expect(transaction).toBeDefined();
  });
});
