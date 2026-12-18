import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  frameStartUs,
  resolveSpeedCurveEdit,
  sourceTimeAtVideoClipTime,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  buildWaveform,
  constantRateSampleMapper,
  renderQualifiedRetimePcm,
} from '@joy-media/audio-core';
import {
  planClipFilmstripTiles,
  type FilmstripSourceIdentity,
} from './timeline-filmstrip-tiles.js';
import { resolveFilmstripTileFrame } from './TimelineElementVisual.js';
import { computeClipHeaderVisibility } from './timeline-clip-chrome.js';

describe('5B-12: Filmstrip and waveform preview truth against shared monitor clock and decoded PCM', () => {
  it('matches filmstrip tile center source times against canonical monitor sourceTimeAtVideoClipTime across constant, reverse, and speed-curve clips', () => {
    const fps30 = { num: 30, den: 1 };
    const verifiedPts = Array.from({ length: 240 }, (_, i) => frameStartUs(i, fps30));
    const sourceIdentity: FilmstripSourceIdentity = {
      sha256: 'a'.repeat(64),
      bytes: 2_048_000,
      streamIndex: 0,
      width: 1920,
      height: 1080,
      rotation: 0,
      crop: { x: 0, y: 0, width: 1920, height: 1080 },
      durationUs: 8_000_000,
    };
    const curvePlacement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: 0.5, easing: 'linear' },
          { at: 0.5, speed: 2.0, easing: 'linear' },
          { at: 1, speed: 1.0, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
      3_000_000,
    );
    const compiled = resolveSpeedCurveEdit(curvePlacement, { sourceFrameRate: fps30 });
    if (!compiled.ok) throw new Error(compiled.reason);

    const cases: readonly { readonly name: string; readonly clip: VideoClip }[] = [
      {
        name: 'forward constant 1.5x',
        clip: {
          id: 'c-fwd',
          kind: 'video',
          assetId: 'a1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 500_000,
          playbackRate: 1.5,
        },
      },
      {
        name: 'reverse constant 1x',
        clip: {
          id: 'c-rev',
          kind: 'video',
          assetId: 'a1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 4_000_000,
          reversed: true,
        },
      },
      {
        name: 'variable speed-curve remap',
        clip: {
          id: 'c-curve',
          kind: 'video',
          assetId: 'a1',
          startUs: 0,
          durationUs: compiled.placement.durationUs,
          sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
          timeRemap: compiled.remap,
        },
      },
    ];

    for (const { name, clip } of cases) {
      const pixelsPerSecond = 120;
      const widthPx = (clip.durationUs / 1_000_000) * pixelsPerSecond;
      const tiles = planClipFilmstripTiles(clip, sourceIdentity, verifiedPts, {
        clipWidthPx: widthPx,
        tileHeightPx: 44,
        viewportStartPx: 0,
        viewportEndPx: widthPx,
        overscan: 0,
      });
      expect(tiles.length, name).toBeGreaterThan(0);
      for (const tile of tiles) {
        const monitorSourceUs = sourceTimeAtVideoClipTime(clip, clip.startUs + tile.localUs);
        // Filmstrip tile center must agree exactly with canonical monitor clock, and chosen PTS within 1 frame step.
        expect(tile.sourceUs, `${name} @ ${tile.localUs}`).toBe(monitorSourceUs);
        expect(Math.abs(tile.ptsUs - monitorSourceUs), `${name} PTS`).toBeLessThanOrEqual(35_000);
      }
    }

    // Truthful fallback never borrows frames from an invalid/mismatched generation or offline state.
    const frames = new Map<number, string>([[1_000_000, 'blob:valid-frame']]);
    expect(
      resolveFilmstripTileFrame(1_000_000, frames, {
        sourceStatus: 'ready',
        generationMatches: false,
      }),
    ).toEqual({
      state: 'pending',
      frameUrl: undefined,
      isFallback: false,
    });
    expect(
      resolveFilmstripTileFrame(1_000_000, frames, {
        sourceStatus: 'offline',
        generationMatches: true,
      }),
    ).toEqual({
      state: 'offline',
      frameUrl: undefined,
      isFallback: false,
    });
  });

  it('matches waveform extrema and DSP retimed silence/impulses against decoded PCM and preserves narrow clip header visibility', () => {
    const sampleRate = 48_000;
    const pcm = new Float32Array(sampleRate);
    // Impulse at 0.25s, silence in [0.5s, 1.0s)
    pcm[12_000] = 0.9;
    const resampled = renderQualifiedRetimePcm({
      mode: 'follow-rate',
      channels: [pcm],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      outputFrames: 24_000,
      sampleAtOutputFrame: constantRateSampleMapper({
        rate: 2.0,
        sourceStartSample: 0,
        sourceSampleRate: sampleRate,
        outputSampleRate: sampleRate,
      }),
    });
    // At 2x speed, impulse originally at sample 12,000 lands near output sample 6,000 (first half)
    const firstHalfPeak = resampled[0]!
      .slice(0, 12_000)
      .reduce((m: number, s: number) => Math.max(m, Math.abs(s)), 0);
    const secondHalfPeak = resampled[0]!
      .slice(12_000)
      .reduce((m: number, s: number) => Math.max(m, Math.abs(s)), 0);
    // Band-limited 2x anti-aliasing decimation scales a 1-sample 0.9 impulse to ~0.45 while keeping second half silent.
    expect(firstHalfPeak).toBeGreaterThan(0.4);
    expect(secondHalfPeak).toBeLessThan(0.01);

    const peaks = buildWaveform(resampled[0]!, 2);
    expect(Math.max(Math.abs(peaks[0]!.min), Math.abs(peaks[0]!.max))).toBeGreaterThan(0.4);
    expect(Math.max(Math.abs(peaks[1]!.min), Math.abs(peaks[1]!.max))).toBeLessThan(0.01);

    // Narrow selected clip hides duration/badges before hiding name/icon.
    const narrow = computeClipHeaderVisibility(64, { flagCount: 1, hasBadge: true });
    expect(narrow.showIcon).toBe(true);
    expect(narrow.showName).toBe(true);
    expect(narrow.showDuration).toBe(false);
    expect(narrow.showBadge).toBe(false);
  });
});
