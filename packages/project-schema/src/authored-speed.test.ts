import { describe, expect, it } from 'vitest';
import { validateSpikeProject, type VideoClip, type SpikeProject } from './model.js';
import { createSpeedCurvePlacement, trimSpeedCurve } from './speed-curve.js';
import { resolveSpeedCurveEdit } from './speed-curve-edit.js';

function authored(reverse: boolean): VideoClip {
  const original = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: !reverse,
      points: [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 3, easing: 'hold' },
      ],
    },
    {
      startUs: 30,
      endUs: 8_192_030,
      mediaDurationUs: 9_000_000,
      direction: reverse ? 'reverse' : 'forward',
    },
    4_096_000,
  );
  const clocks = { sourceFrameRate: { num: 30000, den: 1001 }, audioSampleRate: 48000 };
  const edit = resolveSpeedCurveEdit(trimSpeedCurve(original, 1_024_000, 3_072_000), clocks);
  if (!edit.ok) throw Error(edit.reason);
  return {
    id: 'clip-a',
    kind: 'video',
    assetId: 'asset-a',
    startUs: 0,
    durationUs: edit.placement.durationUs,
    sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: edit.remap,
    speedCurve: {
      version: 1,
      placement: edit.placement,
      effectiveSpeedScale: edit.effectiveSpeedScale,
      pitchMode: reverse ? 'follow-rate' : 'preserve',
      assetId: 'asset-a',
      kind: 'video',
      sha256: 'a'.repeat(64),
      bytes: 421,
      ...clocks,
    },
  };
}

function validate(clip: VideoClip) {
  const project: SpikeProject = {
    schemaVersion: 0,
    id: 'proj',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1080,
        height: 1920,
        frameRate: { num: 30, den: 1 },
        durationUs: 10_000_000,
        tracks: [{ id: 't', kind: 'video', order: 0, enabled: true, clips: [clip] }],
      },
    },
  };
  return validateSpikeProject(project);
}

describe('authored speed metadata', () => {
  it.each([false, true])(
    'validates a serialized retained crop with reverse %s without rewriting it',
    (reverse) => {
      const clip = authored(reverse),
        stored = JSON.stringify(clip),
        copy = JSON.parse(stored);
      expect(validate(copy)).toEqual([]);
      expect(JSON.stringify(copy)).toBe(stored);
      delete copy.speedCurve;
      const legacy = JSON.stringify(copy);
      expect(validate(copy)).toEqual([]);
      expect(JSON.stringify(copy)).toBe(legacy);
    },
  );
  it('rejects stale map, pitch, source, scale, rates and malformed or unbounded metadata', () => {
    const clip = authored(false),
      c = clip.speedCurve!,
      m = clip.timeRemap!;
    const changes: unknown[] = [
      { assetId: 'another' },
      { sourceInUs: clip.sourceInUs + 1 },
      { durationUs: clip.durationUs + 1 },
      { timeRemap: undefined },
      { playbackRate: 0 },
      { reversed: true },
      { timeRemap: { ...m, direction: 'reverse' } },
      {
        timeRemap: {
          ...m,
          keyframes: m.keyframes.map((k, i) =>
            i === 1 ? { ...k, sourceTimeUs: k.sourceTimeUs + 1 } : k,
          ),
        },
      },
      { timeRemap: { ...m, keyframes: Array(4097).fill(m.keyframes[0]) } },
      { timeRemap: { ...m, keyframes: [null] } },
      { speedCurve: null },
      { assetId: 'x'.repeat(257), speedCurve: { ...c, assetId: 'x'.repeat(257) } },
      { reversed: 'false' },
      ...[
        { version: 2 },
        { sourceFrameRate: { num: 30, den: 1, extra: true } },
        { pitchMode: 'follow-rate' },
        { sha256: '' },
        { bytes: 0 },
        { sourceFrameRate: null },
        { audioSampleRate: 0 },
        { effectiveSpeedScale: NaN },
        { effectiveSpeedScale: c.effectiveSpeedScale + 0.001 },
        { placement: { ...c.placement, domain: { start: 0, end: 1 } } },
        {
          placement: {
            ...c.placement,
            curve: { ...c.placement.curve, points: Array(65).fill(c.placement.curve.points[0]) },
          },
        },
        { placement: { ...c.placement, extra: 'unknown' } },
      ].map((patch) => ({ speedCurve: { ...c, ...patch } })),
    ];
    for (const patch of changes)
      expect(validate({ ...clip, ...(patch as object) })).toContainEqual(
        expect.objectContaining({ code: 'PROJECT_SCHEMA_BAD_TIME_REMAP' }),
      );
  });
});
