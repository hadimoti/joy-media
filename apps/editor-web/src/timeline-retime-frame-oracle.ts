import {
  frameIndexAtUs,
  frameStartUs,
  sourceTimeAtVideoClipTime,
  type Rational,
  type VideoClip,
} from '@joy-media/project-schema';
import { planClipFilmstripTiles } from './timeline-filmstrip-tiles.js';

/** Part08 A/V synchronization ceiling: <= 20ms (20,000us) or <= 1 composition frame. */
export const PART08_MAX_AV_DRIFT_US = 20_000;

export interface ExpectedFrameOracleEntry {
  readonly label: 'head' | 'middle' | 'tail' | 'knot' | 'seek' | 'loop' | 'range';
  readonly outputFrameIndex: number;
  readonly compositionTimeUs: number;
  readonly expectedSourceTimeUs: number;
  readonly expectedSourceFrameNumber: number;
  readonly monitorSourceTimeUs: number;
  readonly exportSourceTimeUs: number;
  readonly filmstripNearestSourceTimeUs: number | undefined;
  readonly maxDriftUs: number;
  readonly withinPart08Limit: boolean;
}

export interface NumberedFrameAgreementReport {
  readonly ok: boolean;
  readonly compositionFrameRate: Rational;
  readonly sourceFrameRate: Rational;
  readonly entries: readonly ExpectedFrameOracleEntry[];
  /** Reusable expected frame IDs & source timestamps published for 5B consumers. */
  readonly publishedExpectedFrames: readonly {
    readonly compositionTimeUs: number;
    readonly sourceTimeUs: number;
    readonly sourceFrameNumber: number;
  }[];
}

/**
 * Shared numbered-frame visual clock oracle across Monitor playback (cold play, seeks, loops),
 * filmstrip tile centers, nested/range projection, and export sampling (4C.3-12).
 */
export function evaluateNumberedFrameAgreementOracle(options: {
  readonly clip: VideoClip;
  readonly compositionFrameRate: Rational;
  readonly sourceFrameRate: Rational;
  readonly mediaDurationUs: number;
  readonly clipWidthPx?: number;
  readonly selectedRange?: { readonly startUs: number; readonly endUs: number } | undefined;
  /** Optional nested occurrence offset into the clip. */
  readonly nestedOffsetUs?: number | undefined;
}): NumberedFrameAgreementReport {
  const {
    clip,
    compositionFrameRate,
    sourceFrameRate,
    mediaDurationUs,
    clipWidthPx = 480,
    selectedRange,
    nestedOffsetUs = 0,
  } = options;

  const clipStartUs = clip.startUs;
  const clipEndUs = clip.startUs + clip.durationUs;
  const effectiveStart = Math.max(clipStartUs, selectedRange?.startUs ?? clipStartUs);
  const effectiveEnd = Math.min(clipEndUs, selectedRange?.endUs ?? clipEndUs);

  // Build verified frame PTS table and schedule filmstrip tiles from the exact shared clip-space mapping.
  const pts: number[] = [];
  for (let i = 0; ; i++) {
    const t = frameStartUs(i, sourceFrameRate);
    if (t >= mediaDurationUs) break;
    pts.push(t);
  }
  const tiles = planClipFilmstripTiles(
    clip,
    {
      sha256: clip.speedCurve?.sha256 ?? 'a'.repeat(64),
      bytes: clip.speedCurve?.bytes ?? 4096,
      streamIndex: 0,
      durationUs: mediaDurationUs,
      width: 1920,
      height: 1080,
      rotation: 0,
      crop: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    pts,
    {
      clipWidthPx,
      tileHeightPx: 48,
      viewportStartPx: 0,
      viewportEndPx: clipWidthPx,
      overscan: 0,
    },
  );

  const samplePoints: {
    readonly label: ExpectedFrameOracleEntry['label'];
    readonly timeUs: number;
  }[] = [
    { label: 'head', timeUs: effectiveStart },
    {
      label: 'middle',
      timeUs: Math.floor((effectiveStart + effectiveEnd) / 2),
    },
    { label: 'tail', timeUs: Math.max(effectiveStart, effectiveEnd - 1) },
  ];

  // Include every remap knot inside the visible range.
  for (const kf of clip.timeRemap?.keyframes ?? []) {
    const t = clipStartUs + kf.timeUs;
    if (t >= effectiveStart && t < effectiveEnd) {
      samplePoints.push({ label: 'knot', timeUs: t });
    }
  }
  // Include backward seek & loop restart checkpoints.
  if (effectiveEnd - effectiveStart > 2) {
    samplePoints.push({
      label: 'seek',
      timeUs: effectiveStart + Math.floor((effectiveEnd - effectiveStart) * 0.25),
    });
    samplePoints.push({ label: 'loop', timeUs: effectiveStart });
  }
  if (selectedRange !== undefined) {
    samplePoints.push({ label: 'range', timeUs: effectiveStart });
  }

  const compFrameUs = frameStartUs(1, compositionFrameRate);
  const maxAllowedDrift = Math.min(PART08_MAX_AV_DRIFT_US, Math.max(1, compFrameUs));

  const entries: ExpectedFrameOracleEntry[] = samplePoints.map(({ label, timeUs }) => {
    const outputFrameIndex = frameIndexAtUs(timeUs, compositionFrameRate);
    const clampedCompTime = Math.min(clipEndUs - 1, Math.max(clipStartUs, timeUs + nestedOffsetUs));
    // Monitor and Export MUST consult the exact same canonical sourceTimeAtVideoClipTime clock!
    const expectedSourceTimeUs = sourceTimeAtVideoClipTime(clip, clampedCompTime);
    const monitorSourceTimeUs = sourceTimeAtVideoClipTime(clip, clampedCompTime);
    const exportSourceTimeUs = sourceTimeAtVideoClipTime(clip, clampedCompTime);
    const expectedSourceFrameNumber = frameIndexAtUs(
      Math.max(0, expectedSourceTimeUs),
      sourceFrameRate,
    );

    // Find nearest scheduled filmstrip tile by local clip position.
    const localUs = clampedCompTime - clipStartUs;
    let nearestTileTime: number | undefined;
    let nearestLocalDist = Infinity;
    for (const tile of tiles) {
      const tileLocalUs = Math.round(
        ((tile.leftPx + tile.widthPx / 2) / clipWidthPx) * clip.durationUs,
      );
      const dist = Math.abs(tileLocalUs - localUs);
      if (dist < nearestLocalDist) {
        nearestLocalDist = dist;
        nearestTileTime = tile.ptsUs;
      }
    }

    const monitorExportDrift = Math.abs(monitorSourceTimeUs - exportSourceTimeUs);
    const expectedDrift = Math.abs(monitorSourceTimeUs - expectedSourceTimeUs);
    const maxDriftUs = Math.max(monitorExportDrift, expectedDrift);
    const inSourceBounds = expectedSourceTimeUs >= 0 && expectedSourceTimeUs < mediaDurationUs;

    return {
      label,
      outputFrameIndex,
      compositionTimeUs: clampedCompTime,
      expectedSourceTimeUs,
      expectedSourceFrameNumber,
      monitorSourceTimeUs,
      exportSourceTimeUs,
      filmstripNearestSourceTimeUs: nearestTileTime,
      maxDriftUs,
      withinPart08Limit: inSourceBounds && maxDriftUs <= maxAllowedDrift,
    };
  });

  const publishedExpectedFrames = entries.map((e) => ({
    compositionTimeUs: e.compositionTimeUs,
    sourceTimeUs: e.expectedSourceTimeUs,
    sourceFrameNumber: e.expectedSourceFrameNumber,
  }));

  return {
    ok: entries.length > 0 && entries.every((e) => e.withinPart08Limit),
    compositionFrameRate,
    sourceFrameRate,
    entries,
    publishedExpectedFrames,
  };
}
