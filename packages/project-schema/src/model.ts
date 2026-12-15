/**
 * P00 spike subset of the project model (master plan §10.2–§10.5, §36-P0-1).
 *
 * Deliberately minimal: video clips with source ranges and nested composition
 * clips — just enough for exact frame evaluation tests. Schema v1 with the full
 * clip taxonomy, migrations, and generated validators lands in P01 (WP-01.1).
 * `schemaVersion: 0` marks documents produced by this spike.
 */

import type { Rational, TimeUs } from './time.js';
import { clipTimeRange, rational } from './time.js';

export type ProjectId = string;
export type CompositionId = string;
export type TrackId = string;
export type ClipId = string;
export type AssetId = string;
/** Visual tracks are composited; audio tracks are mixed below the visual stack. */
export type TimelineTrackFamily = 'visual' | 'audio';

/** Stable, theme-safe label colors persisted with a timeline row. */
export type TimelineTrackLabelColor =
  'violet' | 'iris' | 'caribbean' | 'lavender' | 'cerulean' | 'forest' | 'rose' | 'mango';

export const TIMELINE_TRACK_LABEL_COLORS: readonly TimelineTrackLabelColor[] = [
  'violet',
  'iris',
  'caribbean',
  'lavender',
  'cerulean',
  'forest',
  'rose',
  'mango',
];

export function isTimelineTrackLabelColor(value: unknown): value is TimelineTrackLabelColor {
  return (
    typeof value === 'string' && (TIMELINE_TRACK_LABEL_COLORS as readonly string[]).includes(value)
  );
}

export interface SpikeProject {
  readonly schemaVersion: 0;
  readonly id: ProjectId;
  readonly rootCompositionId: CompositionId;
  readonly compositions: Readonly<Record<CompositionId, Composition>>;
  /** Explicit membership only; no link is inferred from media, timing, or proximity. */
  readonly linkGroups?: readonly TimelineLinkGroup[];
}

/**
 * IDs and membership are scoped to one composition. Legacy groups remain inert:
 * a clip ID alone cannot establish the identity of the original member.
 */
export interface TimelineLinkGroup {
  readonly id: string;
  readonly compositionId: CompositionId;
  readonly clipIds: readonly ClipId[];
  /** Identity bindings are assertions, not proof of their own provenance. */
  readonly identityVersion?: 1;
  readonly memberIdentities?: readonly { readonly clipId: ClipId; readonly identity: string }[];
}

export interface Composition {
  readonly id: CompositionId;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: Rational;
  readonly durationUs: number;
  readonly tracks: readonly Track[];
}

export interface Track {
  readonly id: TrackId;
  readonly kind: 'video';
  /** Optional only for legacy documents; new compatible rows persist this field. */
  readonly family?: TimelineTrackFamily;
  /** Optional user-facing name. Missing names are rendered as generic layers. */
  readonly name?: string;
  /** Draw order: ascending = bottom to top. */
  readonly order: number;
  readonly enabled: boolean;
  /** Durable edit lock. Missing means unlocked for legacy documents. */
  readonly locked?: boolean;
  /** Durable audio mute for every clip on this row. Missing means unmuted. */
  readonly muted?: boolean;
  /** Durable solo selection; absent means not soloed. */
  readonly solo?: boolean;
  /** Optional persisted presentation token; omitted means the neutral theme. */
  readonly labelColor?: TimelineTrackLabelColor;
  readonly clips: readonly Clip[];
}

interface ClipBase {
  readonly id: ClipId;
  /** Opaque incarnation assertion; trusted issuance and lifecycle are not yet provided. */
  readonly linkIdentity?: string;
  readonly startUs: TimeUs;
  readonly durationUs: number;
}

/**
 * Legal video playback rates: `0` = freeze/hold (source frame locked at
 * `sourceInUs`); otherwise `0.1…8`. Missing/`undefined` means `1`.
 *
 * Timeline duration stays `durationUs`. Source advance over the clip is
 * `durationUs * playbackRate` (freeze advances 0). Direction is deliberately
 * represented separately by {@link VideoClip.reversed}: a positive rate keeps
 * the audio/video scheduler APIs simple while the source-time mapper applies
 * the sign in one typed place.
 */
export const MIN_PLAYBACK_RATE = 0.1;
export const MAX_PLAYBACK_RATE = 8;

export function normalizePlaybackRate(rate: number | undefined): number {
  return rate === undefined ? 1 : rate;
}

export function isValidPlaybackRate(rate: number): boolean {
  if (!Number.isFinite(rate)) return false;
  if (rate === 0) return true;
  return rate >= MIN_PLAYBACK_RATE && rate <= MAX_PLAYBACK_RATE;
}

export type TimeRemapKeyframe = {
  readonly timeUs: TimeUs;
  readonly sourceTimeUs: TimeUs;
  readonly interpolation: 'hold' | 'linear';
};

/** Explicit monotonic output-local to absolute source-time mapping. */
export type TimeRemapV2 = {
  readonly version: 2;
  readonly direction: 'forward' | 'reverse';
  readonly keyframes: readonly TimeRemapKeyframe[];
};

export function validateTimeRemap(remap: TimeRemapV2, clipDurationUs: TimeUs): readonly string[] {
  const errors: string[] = [];
  if (remap.version !== 2) errors.push('version must be 2');
  if (remap.keyframes.length === 0) errors.push('keyframes must not be empty');
  let previousTime = -1;
  let previousSource: number | undefined;
  remap.keyframes.forEach((keyframe, index) => {
    if (!Number.isSafeInteger(keyframe.timeUs) || keyframe.timeUs < 0)
      errors.push(`keyframe ${index} timeUs must be a non-negative safe integer`);
    if (keyframe.timeUs > clipDurationUs)
      errors.push(`keyframe ${index} timeUs exceeds clip duration`);
    if (keyframe.timeUs <= previousTime) errors.push('keyframe times must be strictly increasing');
    previousTime = keyframe.timeUs;
    if (!Number.isSafeInteger(keyframe.sourceTimeUs) || keyframe.sourceTimeUs < 0)
      errors.push(`keyframe ${index} sourceTimeUs must be a non-negative safe integer`);
    if (previousSource !== undefined) {
      const monotonic =
        remap.direction === 'forward'
          ? keyframe.sourceTimeUs >= previousSource
          : keyframe.sourceTimeUs <= previousSource;
      if (!monotonic) errors.push(`source times must be monotonic for ${remap.direction} remap`);
    }
    previousSource = keyframe.sourceTimeUs;
  });
  if (remap.keyframes[0]?.timeUs !== 0)
    errors.push('first keyframe must start at clip-local time 0');
  return errors;
}

function rightTimeRemapKey(remap: TimeRemapV2, clipLocalUs: TimeUs): number {
  let left = 1;
  let right = remap.keyframes.length;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    // The first key at or after this time ends the current interval. In
    // particular, a legacy hold still wins at the right knot itself.
    if (clipLocalUs > remap.keyframes[mid]!.timeUs) left = mid + 1;
    else right = mid;
  }
  return left;
}

function sampleTimeRemapInterval(
  remap: TimeRemapV2,
  clipLocalUs: TimeUs,
  rightIndex: number,
): TimeUs {
  const first = remap.keyframes[0];
  if (first === undefined) return 0;
  if (clipLocalUs <= first.timeUs) return first.sourceTimeUs;
  const right = remap.keyframes[rightIndex];
  if (right === undefined) return remap.keyframes[remap.keyframes.length - 1]!.sourceTimeUs;
  const left = remap.keyframes[rightIndex - 1]!;
  if (left.interpolation === 'hold') return left.sourceTimeUs;
  const progress = (clipLocalUs - left.timeUs) / (right.timeUs - left.timeUs);
  return Math.round(left.sourceTimeUs + (right.sourceTimeUs - left.sourceTimeUs) * progress);
}

export function sampleTimeRemap(remap: TimeRemapV2, clipLocalUs: TimeUs): TimeUs {
  return sampleTimeRemapInterval(remap, clipLocalUs, rightTimeRemapKey(remap, clipLocalUs));
}

/** Sequential sampling for PCM. Backward seeks rebase with the same lower-bound rule. */
export function createTimeRemapCursor(remap: TimeRemapV2): (clipLocalUs: TimeUs) => TimeUs {
  let right = 1;
  let previous: TimeUs | undefined;
  return (clipLocalUs) => {
    if (
      previous === undefined ||
      !Number.isFinite(previous) ||
      !Number.isFinite(clipLocalUs) ||
      clipLocalUs < previous
    ) {
      right = rightTimeRemapKey(remap, clipLocalUs);
    } else {
      while (right < remap.keyframes.length && clipLocalUs > remap.keyframes[right]!.timeUs)
        right += 1;
    }
    previous = clipLocalUs;
    return sampleTimeRemapInterval(remap, clipLocalUs, right);
  };
}

export interface VideoClip extends ClipBase {
  readonly kind: 'video';
  readonly assetId: AssetId;
  /**
   * Source time at the visual clip's timeline start. Composition time `t`
   * maps to `sourceInUs ± (t - startUs) * playbackRate`; the minus direction
   * is used when {@link reversed} is true (rate 0 remains a locked frame).
   *
   * Keeping this as the source time at the *timeline* start makes trim, split,
   * and reverse commands deterministic: toggling reverse adjusts `sourceInUs`
   * so the same source window remains visible in the opposite order.
   */
  readonly sourceInUs: TimeUs;
  /** See {@link normalizePlaybackRate}. Omit for 1×. */
  readonly playbackRate?: number;
  /** When true, source time runs backwards while `playbackRate` stays positive. */
  readonly reversed?: boolean;
  /** Optional explicit monotonic output-local to source-time mapping. */
  readonly timeRemap?: TimeRemapV2;
}

/**
 * Resolve a video clip's source position at a composition time. This is the
 * canonical mapping for preview, render, and command code. Callers normally
 * pass a time inside the clip; values outside are still useful for deterministic
 * boundary calculations.
 */
export function sourceTimeAtVideoClipTime(
  clip: Pick<VideoClip, 'startUs' | 'sourceInUs' | 'playbackRate' | 'reversed' | 'timeRemap'>,
  compositionTimeUs: TimeUs,
): TimeUs {
  if (clip.timeRemap !== undefined)
    return sampleTimeRemap(clip.timeRemap, compositionTimeUs - clip.startUs);
  const rate = normalizePlaybackRate(clip.playbackRate);
  if (rate === 0) return clip.sourceInUs;
  const deltaUs = Math.round((compositionTimeUs - clip.startUs) * rate);
  return clip.reversed === true ? clip.sourceInUs - deltaUs : clip.sourceInUs + deltaUs;
}

/** Incoming transition samples run toward the cut. Reverse handles start above the in-point. */
export function sourceTimeAtTransitionLead(clip: VideoClip, leadUs: TimeUs): TimeUs {
  if (clip.timeRemap !== undefined) return sourceTimeAtVideoClipTime(clip, clip.startUs);
  const delta = leadUs * normalizePlaybackRate(clip.playbackRate);
  return clip.reversed === true
    ? clip.sourceInUs + Math.round(delta)
    : Math.max(0, clip.sourceInUs - delta);
}

export interface CompositionClip extends ClipBase {
  readonly kind: 'composition';
  readonly compositionId: CompositionId;
  /** Child-composition time at the clip's start (0 = child plays from its beginning). */
  readonly childOffsetUs: TimeUs;
}

export type Clip = VideoClip | CompositionClip;

export interface ProjectDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

/**
 * Structural validation for the spike model. Returns diagnostics instead of
 * throwing so callers can report all problems at once (§28.3 spirit).
 */
export function validateSpikeProject(project: SpikeProject): ProjectDiagnostic[] {
  const diagnostics: ProjectDiagnostic[] = [];

  validateTimelineLinkGroups(project.linkGroups, diagnostics);

  const root = project.compositions[project.rootCompositionId];
  if (root === undefined) {
    diagnostics.push({
      code: 'PROJECT_SCHEMA_MISSING_ROOT',
      message: `rootCompositionId "${project.rootCompositionId}" is not in compositions`,
      path: 'rootCompositionId',
    });
  }

  for (const [compId, comp] of Object.entries(project.compositions)) {
    try {
      rational(comp.frameRate.num, comp.frameRate.den);
    } catch (error) {
      diagnostics.push({
        code: 'PROJECT_SCHEMA_BAD_FRAME_RATE',
        message: (error as Error).message,
        path: `compositions.${compId}.frameRate`,
      });
    }
    const trackIds = new Set<string>();
    const compositionClipIds = new Set<string>();
    for (const track of comp.tracks) {
      if (trackIds.has(track.id)) {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_DUPLICATE_TRACK_ID',
          message: `duplicate track id "${track.id}" in composition "${compId}"`,
          path: `compositions.${compId}.tracks.${track.id}`,
        });
      }
      trackIds.add(track.id);
      if (!Number.isSafeInteger(track.order) || track.order < 0) {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_BAD_TRACK_ORDER',
          message: 'track order must be a non-negative safe integer',
          path: `compositions.${compId}.tracks.${track.id}.order`,
        });
      }
      if (track.family !== undefined && track.family !== 'visual' && track.family !== 'audio') {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_BAD_TRACK_FAMILY',
          message: 'track family must be visual or audio',
          path: `compositions.${compId}.tracks.${track.id}.family`,
        });
      }
      if (track.muted !== undefined && typeof track.muted !== 'boolean') {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_BAD_TRACK_MUTE',
          message: 'track muted flag must be boolean',
          path: `compositions.${compId}.tracks.${track.id}.muted`,
        });
      }
      if (track.solo !== undefined && typeof track.solo !== 'boolean') {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_BAD_TRACK_SOLO',
          message: 'track solo flag must be boolean',
          path: `compositions.${compId}.tracks.${track.id}.solo`,
        });
      }
      if (track.labelColor !== undefined && !isTimelineTrackLabelColor(track.labelColor)) {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_BAD_TRACK_LABEL_COLOR',
          message: `unsupported track label color "${String(track.labelColor)}"`,
          path: `compositions.${compId}.tracks.${track.id}.labelColor`,
        });
      }
      for (const clip of track.clips) {
        const path = `compositions.${compId}.tracks.${track.id}.clips.${clip.id}`;
        if (compositionClipIds.has(clip.id)) {
          diagnostics.push({
            code: 'PROJECT_SCHEMA_DUPLICATE_CLIP_ID',
            message: `duplicate clip id "${clip.id}" in composition "${compId}"`,
            path,
          });
        }
        compositionClipIds.add(clip.id);
        try {
          clipTimeRange(clip.startUs, clip.durationUs);
        } catch (error) {
          diagnostics.push({
            code: 'PROJECT_SCHEMA_BAD_CLIP_RANGE',
            message: (error as Error).message,
            path,
          });
        }
        if (clip.kind === 'composition' && project.compositions[clip.compositionId] === undefined) {
          diagnostics.push({
            code: 'PROJECT_SCHEMA_MISSING_COMPOSITION',
            message: `clip references unknown composition "${clip.compositionId}"`,
            path,
          });
        }
        if (
          clip.kind === 'video' &&
          clip.playbackRate !== undefined &&
          !isValidPlaybackRate(clip.playbackRate)
        ) {
          diagnostics.push({
            code: 'PROJECT_SCHEMA_BAD_PLAYBACK_RATE',
            message: `playbackRate ${clip.playbackRate} must be 0 (freeze) or in [${MIN_PLAYBACK_RATE}, ${MAX_PLAYBACK_RATE}]`,
            path,
          });
        }
        if (clip.kind === 'video' && clip.timeRemap !== undefined) {
          for (const message of validateTimeRemap(clip.timeRemap, clip.durationUs)) {
            diagnostics.push({
              code: 'PROJECT_SCHEMA_BAD_TIME_REMAP',
              message,
              path: `${path}.timeRemap`,
            });
          }
        }
      }
    }
  }

  diagnostics.push(...detectCompositionCycles(project));
  return diagnostics;
}

function validateTimelineLinkGroups(value: unknown, diagnostics: ProjectDiagnostic[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    diagnostics.push({
      code: 'PROJECT_SCHEMA_BAD_LINK_GROUPS',
      message: 'linkGroups must be an array',
      path: 'linkGroups',
    });
    return;
  }
  const idsByComposition = new Map<string, Set<string>>();
  const membersByComposition = new Map<string, Set<string>>();
  const nonEmpty = (item: unknown): item is string =>
    typeof item === 'string' && item.trim().length > 0;
  value.forEach((group: unknown, index: number) => {
    const path = `linkGroups.${index}`;
    if (group === null || typeof group !== 'object' || Array.isArray(group)) {
      diagnostics.push({
        code: 'PROJECT_SCHEMA_BAD_LINK_GROUP',
        message: 'link group must be an object',
        path,
      });
      return;
    }
    const { id, compositionId, clipIds } = group as Record<string, unknown>;
    if (
      !nonEmpty(id) ||
      !nonEmpty(compositionId) ||
      !Array.isArray(clipIds) ||
      clipIds.length < 2 ||
      !clipIds.every(nonEmpty) ||
      new Set(clipIds).size !== clipIds.length
    ) {
      diagnostics.push({
        code: 'PROJECT_SCHEMA_BAD_LINK_GROUP',
        message:
          'link group needs an id, compositionId, and at least two distinct non-empty clipIds',
        path,
      });
      return;
    }
    const ids = idsByComposition.get(compositionId) ?? new Set<string>();
    if (ids.has(id)) {
      diagnostics.push({
        code: 'PROJECT_SCHEMA_DUPLICATE_LINK_GROUP',
        message: 'duplicate link group id in composition',
        path: `${path}.id`,
      });
    }
    ids.add(id);
    idsByComposition.set(compositionId, ids);
    const members = membersByComposition.get(compositionId) ?? new Set<string>();
    for (const clipId of clipIds as string[]) {
      if (members.has(clipId)) {
        diagnostics.push({
          code: 'PROJECT_SCHEMA_LINK_MEMBER_CONFLICT',
          message: 'clip belongs to multiple link groups in composition',
          path: `${path}.clipIds`,
        });
      }
      members.add(clipId);
    }
    membersByComposition.set(compositionId, members);
  });
}

/** Nested compositions must not recurse (§19.6). */
function detectCompositionCycles(project: SpikeProject): ProjectDiagnostic[] {
  const diagnostics: ProjectDiagnostic[] = [];
  const visiting = new Set<CompositionId>();
  const done = new Set<CompositionId>();

  const visit = (compId: CompositionId, path: readonly CompositionId[]): void => {
    if (done.has(compId)) return;
    if (visiting.has(compId)) {
      diagnostics.push({
        code: 'PROJECT_SCHEMA_COMPOSITION_CYCLE',
        message: `composition cycle: ${[...path, compId].join(' -> ')}`,
        path: `compositions.${compId}`,
      });
      return;
    }
    const comp = project.compositions[compId];
    if (comp === undefined) return;
    visiting.add(compId);
    for (const track of comp.tracks) {
      for (const clip of track.clips) {
        if (clip.kind === 'composition') {
          visit(clip.compositionId, [...path, compId]);
        }
      }
    }
    visiting.delete(compId);
    done.add(compId);
  };

  for (const compId of Object.keys(project.compositions)) {
    visit(compId, []);
  }
  return diagnostics;
}
