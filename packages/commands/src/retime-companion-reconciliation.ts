import {
  rangeEndUs,
  readVideoMaskSourceMap,
  sourceTimeAtVideoClipTime,
  type AssetRecordV1,
  type CompositionClip,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { applyCommand, CommandError } from './commands.js';
import { evaluateTransitionHandleBounds, type TrimMediaAssets } from './media-trim.js';

export type CompanionKeyframeTimeDomain = 'clip' | 'composition';

export interface RetimeCompanionKeyframe {
  readonly id: string;
  readonly propertyId: string;
  readonly timeDomain: CompanionKeyframeTimeDomain;
  readonly timeUs: number;
  readonly value: number;
}

export interface RetimeCompanionAudioFades {
  readonly fadeInUs: number;
  readonly fadeOutUs: number;
}

export interface RetimeCompanionTranscriptLink {
  readonly id: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly text: string;
  readonly sourceStartUs?: number | undefined;
  readonly sourceEndUs?: number | undefined;
}

export interface RetimeCompanionObjectRange {
  readonly objectId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export interface RetimeCompanionNestedOccurrence {
  readonly parentCompositionId: string;
  readonly parentTrackId: string;
  readonly occurrenceClipId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly childOffsetUs: number;
}

export interface UnsupportedRetimeCompanion {
  readonly kind: string;
  readonly id: string;
  readonly reason?: string | undefined;
}

export interface RetimeCompanionBundle {
  readonly keyframes?: readonly RetimeCompanionKeyframe[];
  readonly audioFades?: RetimeCompanionAudioFades | undefined;
  readonly transcriptLinks?: readonly RetimeCompanionTranscriptLink[];
  readonly objectRanges?: readonly RetimeCompanionObjectRange[];
  readonly nestedOccurrences?: readonly RetimeCompanionNestedOccurrence[];
  readonly unsupportedCompanions?: readonly UnsupportedRetimeCompanion[];
}

export interface RetimeCompanionState {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly companions: RetimeCompanionBundle;
}

export type RetimeCompanionRefusalCode =
  | 'UNSUPPORTED_COMPANION_TYPE'
  | 'VIDEO_MASK_UNSUPPORTED'
  | 'REPLACEMENT_AUDIO_UNSUPPORTED'
  | 'TRANSITION_HANDLE_EXCEEDED'
  | 'NESTED_OCCURRENCE_OUT_OF_BOUNDS'
  | 'STALE_CURVE_METADATA'
  | 'RETIME_COMMAND_FAILED';

export interface RetimeCompanionPlanSuccess {
  readonly ok: true;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly before: VideoClip;
  readonly after: VideoClip;
  readonly nextCompanions: RetimeCompanionBundle;
}

export interface RetimeCompanionPlanRefusal {
  readonly ok: false;
  readonly code: RetimeCompanionRefusalCode;
  readonly reason: string;
}

export type RetimeCompanionPlanResult = RetimeCompanionPlanSuccess | RetimeCompanionPlanRefusal;

export interface RetimeCompanionInverse {
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly previousTimeline: SpikeProject;
  readonly previousVisual: JoyProjectV1;
  readonly previousCompanions: RetimeCompanionBundle;
  readonly expectedAfterClip: VideoClip;
}

export interface RetimeCompanionApplyResult {
  readonly state: RetimeCompanionState;
  readonly inverse: RetimeCompanionInverse;
}

function mapClipLocalTime(
  localUs: number,
  beforeDurationUs: number,
  afterDurationUs: number,
): number {
  if (beforeDurationUs <= 0 || afterDurationUs <= 0) return 0;
  const clamped = Math.max(0, Math.min(localUs, beforeDurationUs));
  return Math.max(
    0,
    Math.min(afterDurationUs, Math.round((clamped * afterDurationUs) / beforeDurationUs)),
  );
}

/**
 * Plan atomic reconciliation of all companion items and nested occurrence ranges for a retimed clip (4C.2-04).
 * Refuses explicitly with zero partial edits whenever an unsupported companion, mask, replacement audio,
 * out-of-bounds transition handle, or invalid nested occurrence is present.
 */
export function planRetimeCompanionReconciliation(input: {
  readonly state: RetimeCompanionState;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly before: VideoClip;
  readonly after: VideoClip;
  readonly assets: TrimMediaAssets;
  readonly reconcileStaleSource?: true;
}): RetimeCompanionPlanResult {
  const { state, compositionId, trackId, clipId, before, after, assets } = input;
  const { timeline, visual, companions } = state;

  // 1. Refuse explicit unsupported companion types immediately with zero partial edits.
  if (companions.unsupportedCompanions && companions.unsupportedCompanions.length > 0) {
    const first = companions.unsupportedCompanions[0]!;
    return {
      ok: false,
      code: 'UNSUPPORTED_COMPANION_TYPE',
      reason:
        first.reason ??
        `Companion "${first.id}" of kind "${first.kind}" is unsupported for atomic retiming.`,
    };
  }

  // 2. Refuse bound video masks and replacement audio when authored speedCurve is active.
  if (after.speedCurve !== undefined) {
    const masks = readVideoMaskSourceMap(visual);
    if (Object.hasOwn(masks, clipId)) {
      return {
        ok: false,
        code: 'VIDEO_MASK_UNSUPPORTED',
        reason: `Clip "${clipId}" has a bound video mask; atomic curve retiming refused.`,
      };
    }
    if (visual.audio?.clips[clipId]?.sourceAssetId !== undefined) {
      return {
        ok: false,
        code: 'REPLACEMENT_AUDIO_UNSUPPORTED',
        reason: `Clip "${clipId}" has replacement audio; atomic curve retiming refused.`,
      };
    }
  }

  // 3. Verify zero stale curve metadata remains on `after`.
  if (after.speedCurve !== undefined) {
    const asset: AssetRecordV1 | undefined = assets[after.assetId];
    if (
      !asset ||
      asset.id !== after.assetId ||
      asset.sha256 !== after.speedCurve.sha256 ||
      asset.bytes !== after.speedCurve.bytes ||
      asset.descriptor?.durationUs !== after.speedCurve.placement.source.mediaDurationUs ||
      after.durationUs !== after.speedCurve.placement.durationUs
    ) {
      return {
        ok: false,
        code: 'STALE_CURVE_METADATA',
        reason: `Retimed clip "${clipId}" carries stale speedCurve metadata.`,
      };
    }
  }

  // 4. Dry-run timeline command to verify bounds, overlap, locks, and clip invariants.
  let nextTimeline: SpikeProject;
  try {
    nextTimeline = applyCommand(
      timeline,
      {
        type: 'timeline.retimeClip',
        payload: {
          compositionId,
          trackId,
          clipId,
          before,
          after,
          ...(input.reconcileStaleSource ? { reconcileStaleSource: true as const } : {}),
        },
      },
      assets,
    ).project;
  } catch (error) {
    return {
      ok: false,
      code: 'RETIME_COMMAND_FAILED',
      reason: error instanceof Error ? error.message : 'Retime command rejected.',
    };
  }

  // 5. Verify any adjacent transitions against actual post-retime sample bounds (5A-09).
  for (const transition of visual.transitions ?? []) {
    if (transition.trackId !== trackId) continue;
    if (transition.leftClipId !== clipId && transition.rightClipId !== clipId) continue;
    if (after.speedCurve !== undefined) {
      return {
        ok: false,
        code: 'TRANSITION_HANDLE_EXCEEDED',
        reason: `Transition "${transition.id}" cannot stay attached to an authored speed curve.`,
      };
    }
    const check = evaluateTransitionHandleBounds({
      timeline: nextTimeline,
      compositionId,
      trackId,
      leftClipId: transition.leftClipId,
      rightClipId: transition.rightClipId,
      requestedDurationUs: transition.durationUs,
      assets,
      visual,
    });
    if (!check.ok) {
      return {
        ok: false,
        code: 'TRANSITION_HANDLE_EXCEEDED',
        reason: check.reason ?? `Transition "${transition.id}" handle exceeds post-retime bounds.`,
      };
    }
  }

  // 6. Reconcile keyframes according to each keyframe's explicit timeDomain ('clip' vs 'composition').
  const nextKeyframes = companions.keyframes?.map((kf): RetimeCompanionKeyframe => {
    if (kf.timeDomain === 'composition') {
      // Composition-domain keyframes keep their composition timestamp unchanged.
      return { ...kf };
    }
    // Clip-domain keyframes remap cleanly into the new [0, after.durationUs] span.
    return {
      ...kf,
      timeUs: mapClipLocalTime(kf.timeUs, before.durationUs, after.durationUs),
    };
  });

  // 7. Reconcile audio fades within after.durationUs (never negative, fadeIn + fadeOut <= durationUs).
  let nextAudioFades = companions.audioFades;
  if (companions.audioFades !== undefined) {
    const scale = before.durationUs > 0 ? after.durationUs / before.durationUs : 1;
    let fadeInUs = Math.max(0, Math.round(companions.audioFades.fadeInUs * scale));
    let fadeOutUs = Math.max(0, Math.round(companions.audioFades.fadeOutUs * scale));
    if (fadeInUs + fadeOutUs > after.durationUs) {
      const excess = fadeInUs + fadeOutUs - after.durationUs;
      const trimOut = Math.min(fadeOutUs, Math.ceil(excess / 2));
      fadeOutUs -= trimOut;
      fadeInUs = Math.max(0, fadeInUs - (excess - trimOut));
    }
    nextAudioFades = { fadeInUs, fadeOutUs };
  }

  // 8. Reconcile transcript links into the new clip output interval while keeping source timestamps truthful.
  const nextTranscriptLinks = companions.transcriptLinks?.map(
    (link): RetimeCompanionTranscriptLink => {
      const localStart = Math.max(0, link.startUs - before.startUs);
      const localEnd = Math.max(localStart, link.endUs - before.startUs);
      const mappedStart =
        after.startUs + mapClipLocalTime(localStart, before.durationUs, after.durationUs);
      const mappedEnd = Math.max(
        mappedStart + 1,
        Math.min(
          rangeEndUs(after),
          after.startUs + mapClipLocalTime(localEnd, before.durationUs, after.durationUs),
        ),
      );
      const sourceStartUs =
        link.sourceStartUs ??
        sourceTimeAtVideoClipTime(
          before,
          Math.min(rangeEndUs(before) - 1, Math.max(before.startUs, link.startUs)),
        );
      const sourceEndUs =
        link.sourceEndUs ??
        sourceTimeAtVideoClipTime(
          before,
          Math.min(rangeEndUs(before) - 1, Math.max(before.startUs, link.endUs - 1)),
        );
      return {
        ...link,
        startUs: mappedStart,
        endUs: mappedEnd,
        sourceStartUs,
        sourceEndUs,
      };
    },
  );

  // 9. Reconcile bound visual object ranges to match the new clip placement.
  const nextObjectRanges = companions.objectRanges?.map((obj): RetimeCompanionObjectRange => {
    const relStart = obj.startUs - before.startUs;
    const relEnd = relStart + obj.durationUs;
    const mappedStart =
      after.startUs + mapClipLocalTime(relStart, before.durationUs, after.durationUs);
    const mappedEnd = after.startUs + mapClipLocalTime(relEnd, before.durationUs, after.durationUs);
    return {
      ...obj,
      startUs: mappedStart,
      durationUs: Math.max(1, mappedEnd - mappedStart),
    };
  });

  // 10. Validate and reconcile nested composition occurrence ranges against the retimed clip span.
  const afterEndUs = rangeEndUs(after);
  let nextNestedOccurrences: RetimeCompanionNestedOccurrence[] | undefined;
  if (companions.nestedOccurrences !== undefined) {
    nextNestedOccurrences = [];
    for (const occ of companions.nestedOccurrences) {
      const parentComp = nextTimeline.compositions[occ.parentCompositionId];
      const parentTrack = parentComp?.tracks.find((t) => t.id === occ.parentTrackId);
      const occClip = parentTrack?.clips.find(
        (c): c is CompositionClip => c.kind === 'composition' && c.id === occ.occurrenceClipId,
      );
      if (!occClip || occClip.compositionId !== compositionId) {
        return {
          ok: false,
          code: 'NESTED_OCCURRENCE_OUT_OF_BOUNDS',
          reason: `Nested occurrence "${occ.occurrenceClipId}" does not match composition "${compositionId}".`,
        };
      }
      const maxReadableDuration = Math.max(0, afterEndUs - occ.childOffsetUs);
      if (maxReadableDuration <= 0) {
        return {
          ok: false,
          code: 'NESTED_OCCURRENCE_OUT_OF_BOUNDS',
          reason: `Nested occurrence "${occ.occurrenceClipId}" offset ${occ.childOffsetUs}us exceeds retimed span ${afterEndUs}us.`,
        };
      }
      nextNestedOccurrences.push({
        ...occ,
        durationUs: Math.min(occ.durationUs, maxReadableDuration),
      });
    }
  }

  return {
    ok: true,
    compositionId,
    trackId,
    clipId,
    before: structuredClone(before),
    after: structuredClone(after),
    nextCompanions: {
      ...(nextKeyframes === undefined ? {} : { keyframes: nextKeyframes }),
      ...(nextAudioFades === undefined ? {} : { audioFades: nextAudioFades }),
      ...(nextTranscriptLinks === undefined ? {} : { transcriptLinks: nextTranscriptLinks }),
      ...(nextObjectRanges === undefined ? {} : { objectRanges: nextObjectRanges }),
      ...(nextNestedOccurrences === undefined ? {} : { nestedOccurrences: nextNestedOccurrences }),
    },
  };
}

/** Atomically apply a validated companion reconciliation plan and return its exact inverse. */
export function applyRetimeCompanionReconciliation(
  state: RetimeCompanionState,
  plan: RetimeCompanionPlanSuccess,
  assets: TrimMediaAssets,
  reconcileStaleSource?: true,
): RetimeCompanionApplyResult {
  const previousTimeline = structuredClone(state.timeline);
  const previousVisual = structuredClone(state.visual);
  const previousCompanions = structuredClone(state.companions);
  const retimeResult = applyCommand(
    state.timeline,
    {
      type: 'timeline.retimeClip',
      payload: {
        compositionId: plan.compositionId,
        trackId: plan.trackId,
        clipId: plan.clipId,
        before: plan.before,
        after: plan.after,
        ...(reconcileStaleSource ? { reconcileStaleSource: true as const } : {}),
      },
    },
    assets,
  );

  // Sync any updated nested occurrence durations inside the resulting timeline atomically.
  let nextTimeline = retimeResult.project;
  if (plan.nextCompanions.nestedOccurrences && plan.nextCompanions.nestedOccurrences.length > 0) {
    const comps = { ...nextTimeline.compositions };
    for (const occ of plan.nextCompanions.nestedOccurrences) {
      const parentComp = comps[occ.parentCompositionId];
      if (!parentComp) continue;
      comps[occ.parentCompositionId] = {
        ...parentComp,
        tracks: parentComp.tracks.map((track) =>
          track.id !== occ.parentTrackId
            ? track
            : {
                ...track,
                clips: track.clips.map((c) =>
                  c.kind === 'composition' && c.id === occ.occurrenceClipId
                    ? { ...c, durationUs: occ.durationUs }
                    : c,
                ),
              },
        ),
      };
    }
    nextTimeline = { ...nextTimeline, compositions: comps };
  }

  return {
    state: {
      timeline: nextTimeline,
      visual: structuredClone(state.visual),
      companions: structuredClone(plan.nextCompanions),
    },
    inverse: {
      compositionId: plan.compositionId,
      trackId: plan.trackId,
      clipId: plan.clipId,
      previousTimeline,
      previousVisual,
      previousCompanions,
      expectedAfterClip: structuredClone(plan.after),
    },
  };
}

/** Exact inverse restoration for an applied companion reconciliation. Throws if target drifted. */
export function undoRetimeCompanionReconciliation(
  current: RetimeCompanionState,
  inverse: RetimeCompanionInverse,
): RetimeCompanionState {
  const actualClip = current.timeline.compositions[inverse.compositionId]?.tracks
    .find((t) => t.id === inverse.trackId)
    ?.clips.find((c) => c.id === inverse.clipId);
  if (
    actualClip === undefined ||
    JSON.stringify(actualClip) !== JSON.stringify(inverse.expectedAfterClip)
  ) {
    throw new CommandError(
      'COMMAND_CONFLICT_STALE_TARGET',
      `Cannot undo companion reconciliation: clip "${inverse.clipId}" changed since reconciliation.`,
    );
  }
  return {
    timeline: structuredClone(inverse.previousTimeline),
    visual: structuredClone(inverse.previousVisual),
    companions: structuredClone(inverse.previousCompanions),
  };
}
