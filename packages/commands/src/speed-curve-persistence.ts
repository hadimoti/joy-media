import {
  isValidPlaybackRate,
  validateAuthoredSpeedSources,
  validateSpikeProject,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  applyRecordedTransaction,
  applyTransaction,
  type CommandTransaction,
} from './history.js';
import type { TrimMediaAssets } from './media-trim.js';

export interface SpeedCurveRoundTripResult {
  readonly ok: boolean;
  readonly reopenedTimeline: SpikeProject;
  readonly reopenedVisual: JoyProjectV1;
  readonly diagnostics: readonly string[];
  readonly preservedEditableCurves: boolean;
  readonly preservedCompiledTiming: boolean;
}

export type SpeedCurveDowngradeDecision =
  | {
      readonly ok: true;
      readonly mode: 'equivalent-constant' | 'already-legacy';
      readonly clip: VideoClip;
      readonly lossOfCurveMeaning: false;
    }
  | {
      readonly ok: false;
      readonly code: 'CURVE_DOWNGRADE_NON_EQUIVALENT';
      readonly reason: string;
      readonly lossOfCurveMeaning: false;
    };

export interface HistoricalRestoreVerification {
  readonly ok: boolean;
  readonly exactUndoMatch: boolean;
  readonly exactRedoMatch: boolean;
  readonly preservedLinksAndIdentity: boolean;
  readonly preservedMetadata: boolean;
}

/**
 * Qualify save -> JSON serialize -> reopen for bundles containing authored speed curves (4C.2-06).
 * Verifies editable curve metadata and exact compiled timing survive untouched.
 */
export function roundTripSpeedCurveBundle(
  timeline: SpikeProject,
  visual: JoyProjectV1,
): SpeedCurveRoundTripResult {
  const reopenedTimeline = JSON.parse(JSON.stringify(timeline)) as SpikeProject;
  const reopenedVisual = JSON.parse(JSON.stringify(visual)) as JoyProjectV1;

  const timelineDiagnostics = validateSpikeProject(reopenedTimeline).map((d) => d.message);
  const sourceDiagnostics = validateAuthoredSpeedSources(reopenedTimeline, reopenedVisual);
  const diagnostics = [...timelineDiagnostics, ...sourceDiagnostics];

  const extractCurves = (proj: SpikeProject) =>
    Object.values(proj.compositions).flatMap((comp) =>
      comp.tracks.flatMap((track) =>
        track.clips
          .filter((c): c is VideoClip => c.kind === 'video' && c.speedCurve !== undefined)
          .map((c) => ({
            id: c.id,
            speedCurve: c.speedCurve,
            timeRemap: c.timeRemap,
            startUs: c.startUs,
            durationUs: c.durationUs,
            sourceInUs: c.sourceInUs,
          })),
      ),
    );

  const beforeCurves = extractCurves(timeline);
  const afterCurves = extractCurves(reopenedTimeline);
  const preservedEditableCurves =
    JSON.stringify(beforeCurves.map((c) => c.speedCurve)) ===
    JSON.stringify(afterCurves.map((c) => c.speedCurve));
  const preservedCompiledTiming =
    JSON.stringify(
      beforeCurves.map((c) => ({
        timeRemap: c.timeRemap,
        startUs: c.startUs,
        durationUs: c.durationUs,
        sourceInUs: c.sourceInUs,
      })),
    ) ===
    JSON.stringify(
      afterCurves.map((c) => ({
        timeRemap: c.timeRemap,
        startUs: c.startUs,
        durationUs: c.durationUs,
        sourceInUs: c.sourceInUs,
      })),
    );

  return {
    ok: diagnostics.length === 0 && preservedEditableCurves && preservedCompiledTiming,
    reopenedTimeline,
    reopenedVisual,
    diagnostics,
    preservedEditableCurves,
    preservedCompiledTiming,
  };
}

/**
 * Evaluate downgrading a clip with authored `speedCurve` metadata to legacy constant-rate fields (4C.2-06).
 * Uses a declared mathematically equivalent fallback ONLY when the curve is an exact constant speed
 * over the full [0, 1] domain; otherwise refuses clearly with zero silent loss of curve meaning.
 */
export function evaluateSpeedCurveDowngrade(clip: VideoClip): SpeedCurveDowngradeDecision {
  const curve = clip.speedCurve;
  if (curve === undefined) {
    return {
      ok: true,
      mode: 'already-legacy',
      clip: structuredClone(clip),
      lossOfCurveMeaning: false,
    };
  }
  const { placement } = curve;
  const { domain, source, durationUs, curve: authoredCurve } = placement;
  const speeds = authoredCurve.points.map((pt) => pt.speed);
  const firstSpeed = speeds[0];
  const isUniformSpeed =
    firstSpeed !== undefined &&
    firstSpeed > 0 &&
    speeds.every((s) => Math.abs(s - firstSpeed) < 1e-9) &&
    authoredCurve.points.every((pt) => pt.easing !== 'hold');

  const sourceSpan = source.endUs - source.startUs;
  const rate = durationUs > 0 ? sourceSpan / durationUs : 0;
  const exactConstantEquivalent =
    isUniformSpeed &&
    domain.start === 0 &&
    domain.end === 1 &&
    !authoredCurve.preservePitch &&
    isValidPlaybackRate(rate) &&
    Math.abs(rate * durationUs - sourceSpan) < 1e-6 &&
    Math.round((durationUs - 1) * rate) < sourceSpan;

  if (!exactConstantEquivalent) {
    return {
      ok: false,
      code: 'CURVE_DOWNGRADE_NON_EQUIVALENT',
      reason:
        'Speed curve has variable ramps, holds, trimmed domain, or pitch preservation and cannot be downgraded without losing curve meaning.',
      lossOfCurveMeaning: false,
    };
  }

  const { speedCurve: _sc, timeRemap: _tr, ...rest } = clip;
  const reversed = source.direction === 'reverse';
  const downgraded: VideoClip = {
    ...rest,
    durationUs,
    sourceInUs: reversed ? source.endUs - 1 : source.startUs,
    ...(rate === 1 ? {} : { playbackRate: rate }),
    ...(reversed ? { reversed: true } : {}),
  };
  return {
    ok: true,
    mode: 'equivalent-constant',
    clip: downgraded,
    lossOfCurveMeaning: false,
  };
}

/**
 * Exercise apply -> Undo -> Redo and assert exact restoration of clip identity, linkGroups, and curve metadata (4C.2-06).
 */
export function verifySpeedCurveHistoricalRestore(
  initial: SpikeProject,
  transaction: CommandTransaction,
  assets?: TrimMediaAssets,
): HistoricalRestoreVerification {
  const beforeSnapshot = JSON.stringify(initial);
  const applied = applyTransaction(initial, transaction, assets);
  const afterSnapshot = JSON.stringify(applied.project);

  const undone = applyRecordedTransaction(applied.project, applied.record, 'undo');
  const redone = applyRecordedTransaction(undone, applied.record, 'redo');

  const exactUndoMatch = JSON.stringify(undone) === beforeSnapshot;
  const exactRedoMatch = JSON.stringify(redone) === afterSnapshot;
  const preservedLinksAndIdentity =
    JSON.stringify(undone.linkGroups ?? []) === JSON.stringify(initial.linkGroups ?? []) &&
    JSON.stringify(
      Object.values(undone.compositions).flatMap((c) =>
        c.tracks.flatMap((t) =>
          t.clips.map((clip) => ({ id: clip.id, linkIdentity: clip.linkIdentity })),
        ),
      ),
    ) ===
      JSON.stringify(
        Object.values(initial.compositions).flatMap((c) =>
          c.tracks.flatMap((t) =>
            t.clips.map((clip) => ({ id: clip.id, linkIdentity: clip.linkIdentity })),
          ),
        ),
      );
  const preservedMetadata =
    JSON.stringify(
      Object.values(undone.compositions).flatMap((c) =>
        c.tracks.flatMap((t) =>
          t.clips
            .filter((clip): clip is VideoClip => clip.kind === 'video')
            .map((clip) => clip.speedCurve ?? null),
        ),
      ),
    ) ===
    JSON.stringify(
      Object.values(initial.compositions).flatMap((c) =>
        c.tracks.flatMap((t) =>
          t.clips
            .filter((clip): clip is VideoClip => clip.kind === 'video')
            .map((clip) => clip.speedCurve ?? null),
        ),
      ),
    );

  return {
    ok: exactUndoMatch && exactRedoMatch && preservedLinksAndIdentity && preservedMetadata,
    exactUndoMatch,
    exactRedoMatch,
    preservedLinksAndIdentity,
    preservedMetadata,
  };
}
