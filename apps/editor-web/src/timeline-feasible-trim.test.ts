import {
  createSpeedCurvePlacement,
  frameStartUs,
  resolveSpeedCurveEdit,
  trimSpeedCurve,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import {
  atMediaLimit,
  occurrenceTrimAsset,
  resolveOrdinaryTrim,
} from './timeline-feasible-trim.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

const rate = { num: 30, den: 1 };
const frame = (index: number) => frameStartUs(index, rate);
const clip: VideoClip = {
  id: 'clip',
  kind: 'video',
  assetId: 'media',
  startUs: frame(3),
  durationUs: frame(9) - frame(3),
  sourceInUs: 200_000,
};
const base = { clip, frameRate: rate, snapping: true };

function media(durationUs: number): AssetRecordV1 {
  return {
    id: clip.assetId,
    kind: 'video',
    displayName: 'Media',
    descriptor: { mimeType: 'video/mp4', durationUs },
  };
}

describe('ordinary feasible trim', () => {
  it.each([false, true])(
    'shows each actual source boundary independently (reverse %s)',
    (reversed) => {
      const span = frame(3);
      const asset = media(2 * span);
      const first = {
        ...clip,
        reversed,
        startUs: 0,
        durationUs: span,
        sourceInUs: reversed ? 2 * span - 1 : 0,
      };
      const last = { ...first, sourceInUs: reversed ? span - 1 : span };
      expect(atMediaLimit(first, asset, 'start', 0, rate, true)).toBe(true);
      expect(atMediaLimit(first, asset, 'end', span, rate, true)).toBe(false);
      expect(atMediaLimit(last, asset, 'start', 0, rate, true)).toBe(false);
      expect(atMediaLimit(last, asset, 'end', span, rate, true)).toBe(true);
      expect(atMediaLimit(first, asset, 'end', 2 * span, rate, true)).toBe(true);
      expect(atMediaLimit(last, asset, 'end', frame(2), rate, true)).toBe(false);
      expect(atMediaLimit(first, undefined, 'start', 0, rate, true)).toBe(false);
      expect(atMediaLimit(first, { ...asset, kind: 'image' }, 'start', 0, rate, true)).toBe(false);
    },
  );
  it('distinguishes a partial frame of spare source from a usable snapped handle', () => {
    const source = { ...clip, sourceInUs: 0, startUs: 0, durationUs: frame(3) };
    expect(atMediaLimit(source, media(frame(3) + 200), 'end', frame(3), rate, true)).toBe(true);
    expect(atMediaLimit(source, media(frame(3) + 200), 'end', frame(3), rate, false)).toBe(false);
  });
  it('quantizes neighbor constraints inward and preserves an exact feasible anchor', () => {
    expect(
      resolveOrdinaryTrim({ ...base, edge: 'start', requestedUs: 0, previousEndUs: 45_000 }),
    ).toBe(frame(2));
    expect(
      resolveOrdinaryTrim({ ...base, edge: 'end', requestedUs: frame(13), nextStartUs: 345_000 }),
    ).toBe(frame(10));
    expect(
      resolveOrdinaryTrim({ ...base, edge: 'end', requestedUs: frame(10), nextStartUs: 345_000 }),
    ).toBe(frame(10));
  });

  it('intersects source and neighbor limits before snapping and retains raw precision when disabled', () => {
    const request = {
      ...base,
      clip: { ...clip, startUs: 0, sourceInUs: 0, durationUs: frame(3), playbackRate: 0.5 },
      asset: media(75_000),
      edge: 'end' as const,
      requestedUs: frame(6),
      nextStartUs: 165_000,
    };
    expect(resolveOrdinaryTrim(request)).toBe(frame(4));
    expect(resolveOrdinaryTrim({ ...request, nextStartUs: 126_000 })).toBe(frame(3));
    expect(resolveOrdinaryTrim({ ...request, snapping: false })).toBe(149_999);
  });

  it('enforces a full rational frame at both edges, including legacy off-grid edges', () => {
    const frameRate = { num: 30_000, den: 1_001 };
    const at = (index: number) => frameStartUs(index, frameRate);
    const exact = { ...clip, startUs: at(10), durationUs: at(16) - at(10) };
    const request = { ...base, frameRate, clip: exact };
    expect(resolveOrdinaryTrim({ ...request, edge: 'end', requestedUs: at(10) })).toBe(at(11));
    expect(resolveOrdinaryTrim({ ...request, edge: 'start', requestedUs: at(16) })).toBe(at(15));
    const legacy = { ...exact, startUs: at(10) + 1 };
    expect(
      resolveOrdinaryTrim({ ...request, clip: legacy, edge: 'end', requestedUs: at(10) }),
    ).toBe(at(12));
  });

  it('does not cross the current edge when an outward request leaves no legal frame', () => {
    const offGrid = { ...clip, startUs: frame(3) - 100, durationUs: clip.durationUs + 200 };
    expect(
      resolveOrdinaryTrim({
        ...base,
        clip: offGrid,
        edge: 'start',
        requestedUs: 0,
        previousEndUs: frame(2) + 1,
      }),
    ).toBe(offGrid.startUs);
    expect(
      resolveOrdinaryTrim({
        ...base,
        clip: offGrid,
        edge: 'end',
        requestedUs: frame(12),
        nextStartUs: frame(10) - 1,
      }),
    ).toBe(offGrid.startUs + offGrid.durationUs);
    expect(resolveOrdinaryTrim({ ...base, edge: 'start', requestedUs: -20_000 })).toBe(0);
  });

  it.each([false, true])(
    'rechecks signed fractional source ties after snapping (reverse %s)',
    (reversed) => {
      const fractional = { ...clip, startUs: 0, durationUs: frame(5), playbackRate: 0.5, reversed };
      const request = { ...base, clip: fractional, asset: media(500_000), edge: 'start' as const };
      expect(resolveOrdinaryTrim({ ...request, requestedUs: frame(2) })).toBe(frame(1));
      expect(resolveOrdinaryTrim({ ...request, requestedUs: frame(2), snapping: false })).toBe(
        frame(2) - 1,
      );
    },
  );

  it('bounds nested heads by child offset and tails by verified child duration', () => {
    const nested = {
      id: clip.id,
      kind: 'composition' as const,
      compositionId: 'child',
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      childOffsetUs: 70_000,
    };
    const request = { ...base, clip: nested };
    expect(resolveOrdinaryTrim({ ...request, edge: 'start', requestedUs: 0 })).toBe(frame(1));
    expect(resolveOrdinaryTrim({ ...request, edge: 'end', requestedUs: frame(12) })).toBe(frame(9));
    expect(
      resolveOrdinaryTrim({
        ...request,
        edge: 'end',
        requestedUs: frame(12),
        childDurationUs: 325_000,
      }),
    ).toBe(frame(10));
    expect(resolveOrdinaryTrim({ ...request, edge: 'end', requestedUs: frame(8) })).toBe(frame(8));
  });

  it('keeps remaps stationary and propagates confirmed unknown media refusal', () => {
    const remapped: VideoClip = {
      ...clip,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [{ timeUs: 0, sourceTimeUs: clip.sourceInUs, interpolation: 'hold' }],
      },
    };
    expect(
      resolveOrdinaryTrim({
        ...base,
        clip: remapped,
        asset: media(500_000),
        edge: 'start',
        requestedUs: frame(4),
      }),
    ).toBe(frame(3));
    const { descriptor: _, ...unknown } = media(500_000);
    expect(
      resolveOrdinaryTrim({ ...base, asset: unknown, edge: 'end', requestedUs: frame(10) }),
    ).toBe(frame(9));
    expect(
      resolveOrdinaryTrim({ ...base, asset: unknown, edge: 'end', requestedUs: frame(8) }),
    ).toBe(frame(8));
    expect(resolveOrdinaryTrim({ ...base, edge: 'end', requestedUs: frame(10) })).toBe(frame(10));
  });
});

describe('per-occurrence video mask trim authority', () => {
  it('narrows only the bound occurrence and never mutates the original record', () => {
    const original = media(12_000_000);
    const mask = { ...media(3_000_000), id: 'mask' };
    const assets = { media: original, mask };
    const masks = { [clip.id]: mask.id };
    const projected = occurrenceTrimAsset(clip, assets, masks)!;
    expect(projected.descriptor?.durationUs).toBe(3_000_000);
    expect(projected.id).toBe(original.id);
    expect(original.descriptor?.durationUs).toBe(12_000_000);
    expect(occurrenceTrimAsset({ ...clip, id: 'sibling' }, assets, masks)).toBe(original);
  });

  it('fails closed on offline, absent, unmeasured, mismatched and unresolved mask records', () => {
    const original = media(12_000_000);
    const mask = { ...media(3_000_000), id: 'mask' };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: { media: original, mask },
      pluginData: {
        ...INITIAL_EDITOR_PROJECT.pluginData,
        'joy.videoMaskSource': { [clip.id]: 'mask' },
      },
    };
    const target = { compositionId: 'root', trackId: 'track-0', clipId: clip.id };
    expect(trimSourceAuthority(visual)(target, clip)).toBeUndefined();
    expect(trimSourceAuthority(visual, new Set(['mask']))(target, clip)).toBe('unverified');
    expect(trimSourceAuthority(visual, new Set(['media']))(target, clip)).toBe('unverified');
    for (const candidate of [
      undefined,
      { ...mask, id: 'wrong' },
      { ...mask, descriptor: { mimeType: 'video/webm' } },
      { ...mask, kind: 'image' as const },
    ]) {
      const assets = { media: original, ...(candidate === undefined ? {} : { mask: candidate }) };
      expect(trimSourceAuthority({ ...visual, assets })(target, clip)).toBe('unverified');
      expect(occurrenceTrimAsset(clip, assets, { [clip.id]: 'mask' })).toBeUndefined();
    }
  });
});

it('uses the inward rational grid at an authored retained-domain cap only after opt-in', () => {
  const parent = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 400_000, mediaDurationUs: 500_000, direction: 'reverse' },
    400_000,
  );
  const clocks = { sourceFrameRate: { num: 30_000, den: 1_001 } };
  const compiled = resolveSpeedCurveEdit(trimSpeedCurve(parent, 100_000, 300_000), clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  const asset = { ...media(500_000), sha256: 'a'.repeat(64), bytes: 42 };
  const remapped: VideoClip = {
    ...clip,
    startUs: 200_000,
    durationUs: compiled.placement.durationUs,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: asset.kind as 'video',
      sha256: asset.sha256,
      bytes: asset.bytes,
      ...clocks,
    },
  };
  const request = {
    clip: remapped,
    asset,
    edge: 'end' as const,
    requestedUs: 550_000,
    frameRate: clocks.sourceFrameRate,
    snapping: true,
  };
  expect(resolveOrdinaryTrim(request)).toBe(400_000);
  expect(resolveOrdinaryTrim({ ...request, allowAuthoredCurve: true })).toBe(467_134);
  expect(resolveOrdinaryTrim({ ...request, allowAuthoredCurve: true, snapping: false })).toBe(
    500_000,
  );
  expect(resolveOrdinaryTrim({ ...request, allowAuthoredCurve: true, source: 'unverified' })).toBe(
    400_000,
  );
  expect(
    resolveOrdinaryTrim({ ...request, allowAuthoredCurve: true, asset: { ...asset, bytes: 43 } }),
  ).toBe(400_000);
  expect(
    resolveOrdinaryTrim({ ...request, allowAuthoredCurve: true, edge: 'start', requestedUs: 0 }),
  ).toBe(100_100);
});
