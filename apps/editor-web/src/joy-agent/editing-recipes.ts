import { detectSilence } from '@joy-media/audio-core/analysis';
import { applyTransaction, type SpikeCommand } from '@joy-media/commands';
import {
  frameIndexAtUs,
  frameStartUs,
  rational,
  type JoyProjectV1,
  type MarkerV1,
  type Rational,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';

export type ShotBoundaryKind = 'hard-cut' | 'dissolve';

export interface FrameSequenceSample {
  readonly frameIndex: number;
  readonly lumaHistogram: readonly number[];
  readonly meanLuma?: number;
  readonly edgeDelta?: number;
}

export interface ShotBoundaryDetectionOptions {
  readonly frameRate: Rational;
  readonly hardCutThreshold?: number;
  readonly dissolveStepThreshold?: number;
  readonly dissolveMinNetChange?: number;
  readonly dissolveMinFrames?: number;
  readonly dissolveMaxFrames?: number;
  readonly dissolveMonotonicityMin?: number;
  readonly minSeparationFrames?: number;
}

export interface ShotBoundaryDetection {
  readonly boundaryKind: ShotBoundaryKind;
  readonly frameIndex: number;
  readonly spanStartFrame: number;
  readonly spanEndFrame: number;
  readonly timeUs: number;
  readonly confidence: number;
  readonly stepMetric: number;
  readonly netChange: number;
}

export interface EditableShotBoundaryMarker extends MarkerV1 {
  readonly kind: 'marker';
  readonly boundaryKind: ShotBoundaryKind;
  readonly frameIndex: number;
  readonly spanStartFrame: number;
  readonly spanEndFrame: number;
  readonly color: string;
  readonly confidence: number;
  readonly editable: true;
}

export interface ShotBoundaryDetectionResult {
  readonly frameRate: Rational;
  readonly frameCount: number;
  readonly boundaries: readonly ShotBoundaryDetection[];
  readonly markers: readonly EditableShotBoundaryMarker[];
}

export interface ExpectedShotBoundary {
  readonly boundaryKind: ShotBoundaryKind;
  readonly frameIndex: number;
}

export interface ShotBoundaryKindStats {
  readonly expected: number;
  readonly detected: number;
  readonly matched: number;
  readonly precision: number;
  readonly recall: number;
}

export interface ShotBoundaryEvaluationReport {
  readonly toleranceFrames: number;
  readonly totalExpected: number;
  readonly totalDetected: number;
  readonly truePositives: number;
  readonly falsePositivesCount: number;
  readonly falseNegativesCount: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly hardCutStats: ShotBoundaryKindStats;
  readonly dissolveStats: ShotBoundaryKindStats;
  readonly falsePositives: readonly ShotBoundaryDetection[];
  readonly falseNegatives: readonly ExpectedShotBoundary[];
}

export interface SilenceRoughCutRequest {
  readonly project: SpikeProject;
  readonly compositionId?: string;
  readonly trackId: string;
  readonly assetId: string;
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly thresholdDb?: number;
  readonly minSilenceDurationMs?: number;
  readonly minKeepDurationMs?: number;
  readonly padFrames?: number;
  readonly startAtUs?: number;
  readonly clipIdPrefix?: string;
}

export interface RoughCutKeptClip {
  readonly clipId: string;
  readonly assetId: string;
  readonly sourceInUs: number;
  readonly durationUs: number;
  readonly timelineStartUs: number;
  readonly timelineEndUs: number;
  readonly sourceFrameIn: number;
  readonly timelineFrameStart: number;
  readonly durationFrames: number;
}

export interface SilenceRoughCutResult {
  readonly nextProject: SpikeProject;
  readonly inverse: readonly SpikeCommand[];
  readonly commands: readonly SpikeCommand[];
  readonly keptClips: readonly RoughCutKeptClip[];
  readonly removedSilentRegions: readonly { readonly startUs: number; readonly endUs: number }[];
  readonly totalSourceDurationUs: number;
  readonly keptDurationUs: number;
  readonly durationSavedUs: number;
}

export interface DocumentaryBriefSegment {
  readonly segmentId: string;
  readonly topic: string;
  readonly sourceInUs: number;
  readonly durationUs: number;
  readonly note?: string;
}

export interface DocumentaryBriefSource {
  readonly sourceId: string;
  readonly sourceUrl: string;
  readonly title: string;
  readonly rights: string;
  readonly license: string;
  readonly cleared: boolean;
  readonly assetId: string;
  readonly assetDurationUs: number;
  readonly segments: readonly DocumentaryBriefSegment[];
}

export interface DocumentaryBeatSpec {
  readonly beatId: string;
  readonly title: string;
  readonly sourceId: string;
  readonly segmentId: string;
}

export interface SourcedDocumentaryRecipeRequest {
  readonly project: SpikeProject;
  readonly compositionId?: string;
  readonly trackId: string;
  readonly briefTitle: string;
  readonly sources: readonly DocumentaryBriefSource[];
  readonly beats: readonly DocumentaryBeatSpec[];
  readonly clipIdPrefix?: string;
}

export interface TraceableDocumentaryShot {
  readonly shotId: string;
  readonly clipId: string;
  readonly beatId: string;
  readonly title: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly sourceUrl: string;
  readonly rights: string;
  readonly license: string;
  readonly sourceInUs: number;
  readonly durationUs: number;
  readonly timelineStartUs: number;
  readonly timelineEndUs: number;
  readonly sourceTimecodeIn: string;
  readonly sourceTimecodeOut: string;
  readonly timelineTimecodeIn: string;
  readonly timelineTimecodeOut: string;
  readonly editable: true;
}

export type SourcedDocumentaryRecipeResult =
  | {
      readonly ok: true;
      readonly briefTitle: string;
      readonly nextProject: SpikeProject;
      readonly inverse: readonly SpikeCommand[];
      readonly commands: readonly SpikeCommand[];
      readonly distinctSourceCount: number;
      readonly shots: readonly TraceableDocumentaryShot[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'EMPTY_BRIEF_BEATS'
        | 'SOURCE_RIGHTS_NOT_CLEARED'
        | 'TIMELINE_TARGET_INVALID'
        | 'TIMELINE_TRACK_LOCKED'
        | 'SEGMENT_OUT_OF_BOUNDS';
      readonly message: string;
    };

function normalizeHistogram(raw: readonly number[]): readonly number[] {
  let sum = 0;
  for (const val of raw) sum += Math.max(0, val);
  if (sum <= 0) {
    const uniform = raw.length > 0 ? 1 / raw.length : 1;
    return raw.map(() => uniform);
  }
  return raw.map((val) => Math.max(0, val) / sum);
}

function histogramDistance(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let l1 = 0;
  for (let i = 0; i < len; i += 1) {
    l1 += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return Math.min(1, 0.5 * l1);
}

/** Format rational-grid microsecond position as deterministic SMPTE-style `HH:MM:SS:FF`. */
export function formatRationalTimecode(timeUs: number, frameRate: Rational): string {
  const rate = rational(frameRate.num, frameRate.den);
  const totalFrames = frameIndexAtUs(Math.max(0, timeUs), rate);
  const nominalFps = Math.max(1, Math.round(rate.num / rate.den));
  const ff = totalFrames % nominalFps;
  const totalSeconds = Math.floor(totalFrames / nominalFps);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

/**
 * Deterministic local shot-boundary detector (`OM4`) over frame luma-histogram
 * sequences, detecting isolated hard cuts and sustained gradual dissolves and
 * emitting editable rational-grid timeline markers.
 */
export function detectShotBoundaries(
  frames: readonly FrameSequenceSample[],
  options: ShotBoundaryDetectionOptions,
): ShotBoundaryDetectionResult {
  const rate = rational(options.frameRate.num, options.frameRate.den);
  if (frames.length < 2) {
    return { frameRate: rate, frameCount: frames.length, boundaries: [], markers: [] };
  }

  const ordered = [...frames].sort((a, b) => a.frameIndex - b.frameIndex);
  const histograms = ordered.map((frame) => normalizeHistogram(frame.lumaHistogram));
  const hardCutThreshold = options.hardCutThreshold ?? 0.42;
  const dissolveStepThreshold = options.dissolveStepThreshold ?? 0.04;
  const dissolveMinNetChange = options.dissolveMinNetChange ?? 0.24;
  const dissolveMinFrames = options.dissolveMinFrames ?? 4;
  const dissolveMaxFrames = options.dissolveMaxFrames ?? 60;
  const dissolveMonotonicityMin = options.dissolveMonotonicityMin ?? 0.58;
  const minSeparationFrames = options.minSeparationFrames ?? 4;

  const stepDist: number[] = [0];
  for (let i = 1; i < ordered.length; i += 1) {
    const hDist = histogramDistance(histograms[i - 1]!, histograms[i]!);
    const lumaDiff =
      ordered[i]!.meanLuma !== undefined && ordered[i - 1]!.meanLuma !== undefined
        ? Math.min(1, Math.abs(ordered[i]!.meanLuma! - ordered[i - 1]!.meanLuma!))
        : 0;
    const edge = ordered[i]!.edgeDelta ?? 0;
    stepDist.push(Math.min(1, hDist + 0.1 * edge + 0.05 * lumaDiff));
  }

  const hardCutIndices = new Set<number>();
  const boundaries: ShotBoundaryDetection[] = [];

  for (let i = 1; i < ordered.length; i += 1) {
    const d = stepDist[i]!;
    const prev = stepDist[i - 1] ?? 0;
    const next = stepDist[i + 1] ?? 0;
    const neighborPeak = Math.max(prev, next, 0.035);
    const isSharpPeak = d >= hardCutThreshold && (d > 2.0 * neighborPeak || d >= 0.65);
    if (!isSharpPeak) continue;

    const frameIdx = ordered[i]!.frameIndex;
    const tooClose = boundaries.some(
      (existing) => Math.abs(existing.frameIndex - frameIdx) < minSeparationFrames,
    );
    if (tooClose) continue;

    hardCutIndices.add(i);
    boundaries.push({
      boundaryKind: 'hard-cut',
      frameIndex: frameIdx,
      spanStartFrame: ordered[i - 1]!.frameIndex,
      spanEndFrame: frameIdx,
      timeUs: frameStartUs(frameIdx, rate),
      confidence: Number(Math.min(1, d / 0.85).toFixed(4)),
      stepMetric: Number(d.toFixed(4)),
      netChange: Number(d.toFixed(4)),
    });
  }

  let runStart = -1;
  let runEnd = -1;
  let gapBudget = 1;

  const flushDissolveRun = (startIdx: number, endIdx: number): void => {
    if (startIdx < 1 || endIdx <= startIdx) return;
    const startFrame = ordered[startIdx]!.frameIndex;
    const endFrame = ordered[endIdx]!.frameIndex;
    const spanLen = endFrame - startFrame + 1;
    if (spanLen < dissolveMinFrames || spanLen > dissolveMaxFrames) return;

    const netChange = histogramDistance(histograms[startIdx - 1]!, histograms[endIdx]!);
    let pathSum = 0;
    for (let k = startIdx; k <= endIdx; k += 1) pathSum += stepDist[k]!;
    const monotonicity = pathSum > 0 ? netChange / pathSum : 0;
    if (netChange < dissolveMinNetChange || monotonicity < dissolveMonotonicityMin) return;

    const midpointFrame = Math.round((startFrame + endFrame) / 2);
    const overlapsHardCut = boundaries.some(
      (existing) =>
        Math.abs(existing.frameIndex - midpointFrame) < minSeparationFrames ||
        (existing.frameIndex >= startFrame && existing.frameIndex <= endFrame),
    );
    if (overlapsHardCut) return;

    boundaries.push({
      boundaryKind: 'dissolve',
      frameIndex: midpointFrame,
      spanStartFrame: startFrame,
      spanEndFrame: endFrame,
      timeUs: frameStartUs(midpointFrame, rate),
      confidence: Number(Math.min(1, netChange * monotonicity * 1.35).toFixed(4)),
      stepMetric: Number((pathSum / spanLen).toFixed(4)),
      netChange: Number(netChange.toFixed(4)),
    });
  };

  for (let i = 1; i < ordered.length; i += 1) {
    if (hardCutIndices.has(i)) {
      if (runStart !== -1) flushDissolveRun(runStart, runEnd);
      runStart = -1;
      runEnd = -1;
      gapBudget = 1;
      continue;
    }
    const d = stepDist[i]!;
    if (d >= dissolveStepThreshold) {
      if (runStart === -1) runStart = i;
      runEnd = i;
      gapBudget = 1;
    } else if (runStart !== -1 && gapBudget > 0) {
      gapBudget -= 1;
    } else if (runStart !== -1) {
      flushDissolveRun(runStart, runEnd);
      runStart = -1;
      runEnd = -1;
      gapBudget = 1;
    }
  }
  if (runStart !== -1) flushDissolveRun(runStart, runEnd);

  boundaries.sort((a, b) => a.frameIndex - b.frameIndex);

  const markers: EditableShotBoundaryMarker[] = boundaries.map((boundary, idx) => ({
    id: `shot-marker-${boundary.boundaryKind}-${boundary.frameIndex}-${idx}`,
    kind: 'marker',
    boundaryKind: boundary.boundaryKind,
    frameIndex: boundary.frameIndex,
    spanStartFrame: boundary.spanStartFrame,
    spanEndFrame: boundary.spanEndFrame,
    timeUs: boundary.timeUs,
    label:
      boundary.boundaryKind === 'hard-cut'
        ? `Hard Cut @ f${boundary.frameIndex}`
        : `Dissolve @ f${boundary.frameIndex} (${boundary.spanStartFrame}..${boundary.spanEndFrame})`,
    color: boundary.boundaryKind === 'hard-cut' ? '#ef4444' : '#38bdf8',
    confidence: boundary.confidence,
    editable: true,
  }));

  return {
    frameRate: rate,
    frameCount: ordered.length,
    boundaries: Object.freeze(boundaries),
    markers: Object.freeze(markers),
  };
}

/** Edit or move an emitted shot-boundary marker on the rational frame grid. */
export function editShotBoundaryMarker(
  markers: readonly EditableShotBoundaryMarker[],
  markerId: string,
  frameRate: Rational,
  patch: { readonly label?: string; readonly frameIndex?: number; readonly color?: string },
): readonly EditableShotBoundaryMarker[] {
  const rate = rational(frameRate.num, frameRate.den);
  return markers.map((marker) => {
    if (marker.id !== markerId) return marker;
    const nextFrame = patch.frameIndex ?? marker.frameIndex;
    return {
      ...marker,
      ...(patch.label === undefined ? {} : { label: patch.label }),
      ...(patch.color === undefined ? {} : { color: patch.color }),
      frameIndex: nextFrame,
      timeUs: frameStartUs(nextFrame, rate),
    };
  });
}

/** Attach editable shot-boundary markers into a `JoyProjectV1` document immutably. */
export function attachShotMarkersToProject(
  project: JoyProjectV1,
  markers: readonly EditableShotBoundaryMarker[],
): JoyProjectV1 {
  const existingIds = new Set(project.markers.map((m) => m.id));
  const additions: MarkerV1[] = markers
    .filter((m) => !existingIds.has(m.id))
    .map((m) => ({
      id: m.id,
      timeUs: m.timeUs,
      label: m.label,
      ...(m.color === undefined ? {} : { color: m.color }),
      kind: 'marker',
    }));
  return {
    ...project,
    markers: [...project.markers, ...additions],
  };
}

/**
 * Evaluate shot-boundary precision/recall within ±`toleranceFrames` (default 2)
 * and explicitly publish every false positive and false negative (`OM4`).
 */
export function evaluateShotBoundaryDetection(
  detected: readonly ShotBoundaryDetection[],
  expected: readonly ExpectedShotBoundary[],
  toleranceFrames = 2,
): ShotBoundaryEvaluationReport {
  const usedExpected = new Set<number>();
  const usedDetected = new Set<number>();

  const pairs: { readonly detIdx: number; readonly expIdx: number; readonly dist: number }[] = [];
  for (let d = 0; d < detected.length; d += 1) {
    for (let e = 0; e < expected.length; e += 1) {
      if (detected[d]!.boundaryKind !== expected[e]!.boundaryKind) continue;
      const dist = Math.abs(detected[d]!.frameIndex - expected[e]!.frameIndex);
      if (dist <= toleranceFrames) {
        pairs.push({ detIdx: d, expIdx: e, dist });
      }
    }
  }
  pairs.sort((a, b) => a.dist - b.dist || a.expIdx - b.expIdx || a.detIdx - b.detIdx);

  for (const pair of pairs) {
    if (usedDetected.has(pair.detIdx) || usedExpected.has(pair.expIdx)) continue;
    usedDetected.add(pair.detIdx);
    usedExpected.add(pair.expIdx);
  }

  const falsePositives = detected.filter((_, idx) => !usedDetected.has(idx));
  const falseNegatives = expected.filter((_, idx) => !usedExpected.has(idx));
  const truePositives = usedExpected.size;
  const precision = detected.length === 0 ? 1 : truePositives / detected.length;
  const recall = expected.length === 0 ? 1 : truePositives / expected.length;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  const kindStats = (kind: ShotBoundaryKind): ShotBoundaryKindStats => {
    const expTotal = expected.filter((item) => item.boundaryKind === kind).length;
    const detTotal = detected.filter((item) => item.boundaryKind === kind).length;
    const matched = expected.filter(
      (item, idx) => item.boundaryKind === kind && usedExpected.has(idx),
    ).length;
    return {
      expected: expTotal,
      detected: detTotal,
      matched,
      precision: detTotal === 0 ? 1 : matched / detTotal,
      recall: expTotal === 0 ? 1 : matched / expTotal,
    };
  };

  return {
    toleranceFrames,
    totalExpected: expected.length,
    totalDetected: detected.length,
    truePositives,
    falsePositivesCount: falsePositives.length,
    falseNegativesCount: falseNegatives.length,
    precision,
    recall,
    f1,
    hardCutStats: kindStats('hard-cut'),
    dissolveStats: kindStats('dissolve'),
    falsePositives,
    falseNegatives,
  };
}

/**
 * Deterministic silence-trim rough-cut assembly: reuses `@joy-media/audio-core`'s
 * `detectSilence`, keeps speech/active regions on the rational frame grid, and
 * emits Undo-ready `@joy-media/commands` transactions (`timeline.insertClip`).
 */
export function assembleSilenceTrimmedRoughCut(
  request: SilenceRoughCutRequest,
): SilenceRoughCutResult {
  const compositionId = request.compositionId ?? request.project.rootCompositionId;
  const composition = request.project.compositions[compositionId];
  const track = composition?.tracks.find((t) => t.id === request.trackId);
  if (composition === undefined || track === undefined) {
    throw new RangeError('Unknown composition or track for rough-cut assembly.');
  }
  if (track.locked === true) {
    throw new RangeError(`Cannot assemble rough cut on locked track '${track.id}'.`);
  }
  if (request.sampleRate <= 0 || request.samples.length === 0) {
    throw new RangeError('Audio sample buffer and sampleRate must be positive.');
  }

  const rate = rational(composition.frameRate.num, composition.frameRate.den);
  const thresholdDb = request.thresholdDb ?? -38;
  const minSilenceSamples = Math.round(
    ((request.minSilenceDurationMs ?? 300) / 1000) * request.sampleRate,
  );
  const minKeepSamples = Math.round(
    ((request.minKeepDurationMs ?? 200) / 1000) * request.sampleRate,
  );
  const padFrames = request.padFrames ?? 1;

  const silence = detectSilence(request.samples, thresholdDb);
  const longSilentRegions = silence.silentRegions.filter(
    (region) => region.end - region.start >= minSilenceSamples,
  );

  const totalSourceDurationUs = Math.round(
    (request.samples.length / request.sampleRate) * 1_000_000,
  );
  const maxSourceFrame = Math.max(1, frameIndexAtUs(totalSourceDurationUs, rate));
  const activeSampleIntervals: { readonly start: number; readonly end: number }[] = [];
  let cursor = 0;
  for (const silent of longSilentRegions) {
    if (silent.start > cursor && silent.start - cursor >= minKeepSamples) {
      activeSampleIntervals.push({ start: cursor, end: silent.start });
    }
    cursor = silent.end;
  }
  if (request.samples.length > cursor && request.samples.length - cursor >= minKeepSamples) {
    activeSampleIntervals.push({ start: cursor, end: request.samples.length });
  }

  const commands: SpikeCommand[] = [];
  const keptClips: RoughCutKeptClip[] = [];
  let timelineFrameCursor = frameIndexAtUs(request.startAtUs ?? 0, rate);
  const prefix = request.clipIdPrefix ?? 'rough-cut';

  activeSampleIntervals.forEach((interval, idx) => {
    const rawStartUs = Math.round((interval.start / request.sampleRate) * 1_000_000);
    const rawEndUs = Math.round((interval.end / request.sampleRate) * 1_000_000);
    const startFrame = Math.max(0, frameIndexAtUs(rawStartUs, rate) - padFrames);
    const endFrame = Math.min(maxSourceFrame, frameIndexAtUs(rawEndUs, rate) + padFrames);
    if (endFrame <= startFrame) return;

    const sourceInUs = frameStartUs(startFrame, rate);
    const sourceEndUs = frameStartUs(endFrame, rate);
    const durationUs = sourceEndUs - sourceInUs;
    const timelineStartUs = frameStartUs(timelineFrameCursor, rate);
    const durationFrames = endFrame - startFrame;
    const timelineEndUs = frameStartUs(timelineFrameCursor + durationFrames, rate);
    const clipId = `${prefix}-clip-${idx + 1}`;

    const clip: VideoClip = {
      id: clipId,
      kind: 'video',
      assetId: request.assetId,
      startUs: timelineStartUs,
      durationUs: timelineEndUs - timelineStartUs,
      sourceInUs,
    };
    commands.push({
      type: 'timeline.insertClip',
      payload: {
        compositionId,
        trackId: track.id,
        clip,
        requireUnlocked: true,
      },
    });
    keptClips.push({
      clipId,
      assetId: request.assetId,
      sourceInUs,
      durationUs,
      timelineStartUs,
      timelineEndUs,
      sourceFrameIn: startFrame,
      timelineFrameStart: timelineFrameCursor,
      durationFrames,
    });
    timelineFrameCursor += durationFrames;
  });

  if (commands.length === 0) {
    return {
      nextProject: request.project,
      inverse: [],
      commands: [],
      keptClips: [],
      removedSilentRegions: longSilentRegions.map((r) => ({
        startUs: Math.round((r.start / request.sampleRate) * 1_000_000),
        endUs: Math.round((r.end / request.sampleRate) * 1_000_000),
      })),
      totalSourceDurationUs,
      keptDurationUs: 0,
      durationSavedUs: totalSourceDurationUs,
    };
  }

  const tx = applyTransaction(request.project, {
    label: 'Assemble silence-trimmed rough cut',
    commands,
  });
  const keptDurationUs = keptClips.reduce((sum, clip) => sum + clip.durationUs, 0);

  return {
    nextProject: tx.project,
    inverse: tx.record.inverses,
    commands,
    keptClips,
    removedSilentRegions: longSilentRegions.map((r) => ({
      startUs: Math.round((r.start / request.sampleRate) * 1_000_000),
      endUs: Math.round((r.end / request.sampleRate) * 1_000_000),
    })),
    totalSourceDurationUs,
    keptDurationUs,
    durationSavedUs: Math.max(0, totalSourceDurationUs - keptDurationUs),
  };
}

/**
 * Sourced documentary / short editing recipe (`OM1`): turns a rights-cleared
 * multi-source brief into traceable editable timeline shots on the rational
 * frame grid with per-shot `sourceId`, `sourceUrl`, `rights`/`license`, and
 * microsecond + timecode provenance, committed via `@joy-media/commands` with
 * full Undo support.
 */
export function assembleSourcedDocumentaryRecipe(
  request: SourcedDocumentaryRecipeRequest,
): SourcedDocumentaryRecipeResult {
  const compositionId = request.compositionId ?? request.project.rootCompositionId;
  const composition = request.project.compositions[compositionId];
  const track = composition?.tracks.find((t) => t.id === request.trackId);
  if (composition === undefined || track === undefined) {
    return {
      ok: false,
      code: 'TIMELINE_TARGET_INVALID',
      message: `Composition '${compositionId}' or track '${request.trackId}' not found.`,
    };
  }
  if (track.locked === true) {
    return {
      ok: false,
      code: 'TIMELINE_TRACK_LOCKED',
      message: `Track '${request.trackId}' is locked and cannot receive sourced documentary clips.`,
    };
  }

  if (request.beats.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_BRIEF_BEATS',
      message: 'Documentary brief must contain at least one beat.',
    };
  }
  const rate = rational(composition.frameRate.num, composition.frameRate.den);
  const sourceById = new Map(request.sources.map((src) => [src.sourceId, src]));
  const commands: SpikeCommand[] = [];
  const shots: TraceableDocumentaryShot[] = [];
  const usedSourceIds = new Set<string>();
  const prefix = request.clipIdPrefix ?? 'doc-shot';
  let timelineFrameCursor = 0;

  for (let idx = 0; idx < request.beats.length; idx += 1) {
    const beat = request.beats[idx]!;
    const source = sourceById.get(beat.sourceId);
    if (source === undefined) {
      return {
        ok: false,
        code: 'SOURCE_RIGHTS_NOT_CLEARED',
        message: `Beat '${beat.beatId}' references unknown source '${beat.sourceId}'.`,
      };
    }
    if (
      source.cleared !== true ||
      source.license.trim().length === 0 ||
      source.license.trim().toLowerCase() === 'revoked' ||
      source.rights.trim().length === 0 ||
      source.sourceUrl.trim().length === 0
    ) {
      return {
        ok: false,
        code: 'SOURCE_RIGHTS_NOT_CLEARED',
        message: `Source '${source.sourceId}' is not rights-cleared for documentary assembly.`,
      };
    }

    const segment = source.segments.find((seg) => seg.segmentId === beat.segmentId);
    if (
      segment === undefined ||
      segment.sourceInUs < 0 ||
      segment.durationUs <= 0 ||
      segment.sourceInUs + segment.durationUs > source.assetDurationUs
    ) {
      return {
        ok: false,
        code: 'SEGMENT_OUT_OF_BOUNDS',
        message: `Segment '${beat.segmentId}' on source '${source.sourceId}' is missing or out of bounds.`,
      };
    }

    const inFrame = frameIndexAtUs(segment.sourceInUs, rate);
    const outFrame = Math.max(
      inFrame + 1,
      frameIndexAtUs(segment.sourceInUs + segment.durationUs, rate),
    );
    const alignedSourceInUs = frameStartUs(inFrame, rate);
    const alignedSourceOutUs = frameStartUs(outFrame, rate);
    const durationFrames = outFrame - inFrame;
    const alignedDurationUs = alignedSourceOutUs - alignedSourceInUs;
    const timelineStartUs = frameStartUs(timelineFrameCursor, rate);
    const timelineEndUs = frameStartUs(timelineFrameCursor + durationFrames, rate);
    const timelineDurationUs = timelineEndUs - timelineStartUs;
    const clipId = `${prefix}-${idx + 1}`;
    const shotId = `shot-${idx + 1}-${beat.beatId}`;

    const clip: VideoClip = {
      id: clipId,
      kind: 'video',
      assetId: source.assetId,
      startUs: timelineStartUs,
      durationUs: timelineDurationUs,
      sourceInUs: alignedSourceInUs,
    };

    commands.push({
      type: 'timeline.insertClip',
      payload: {
        compositionId,
        trackId: track.id,
        clip,
        requireUnlocked: true,
      },
    });

    usedSourceIds.add(source.sourceId);
    shots.push({
      shotId,
      clipId,
      beatId: beat.beatId,
      title: beat.title,
      assetId: source.assetId,
      sourceId: source.sourceId,
      sourceUrl: source.sourceUrl,
      rights: source.rights,
      license: source.license,
      sourceInUs: alignedSourceInUs,
      durationUs: alignedDurationUs,
      timelineStartUs,
      timelineEndUs,
      sourceTimecodeIn: formatRationalTimecode(alignedSourceInUs, rate),
      sourceTimecodeOut: formatRationalTimecode(alignedSourceOutUs, rate),
      timelineTimecodeIn: formatRationalTimecode(timelineStartUs, rate),
      timelineTimecodeOut: formatRationalTimecode(timelineEndUs, rate),
      editable: true,
    });

    timelineFrameCursor += durationFrames;
  }

  const tx = applyTransaction(request.project, {
    label: `Documentary recipe: ${request.briefTitle}`,
    commands,
  });

  return {
    ok: true,
    briefTitle: request.briefTitle,
    nextProject: tx.project,
    inverse: tx.record.inverses,
    commands,
    distinctSourceCount: usedSourceIds.size,
    shots: Object.freeze(shots),
  };
}
