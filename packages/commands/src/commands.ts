/**
 * P00 command spike (master plan §11, §36-P0-2, ADR-0003).
 *
 * Commands are a discriminated union of semantic timeline mutations applied by
 * pure functions over the immutable spike project. `applyCommand` returns the
 * next project AND the inverse command, computed from pre-state, so history can
 * undo without patches. Commands that would produce an invalid project are
 * rejected with a coded error and leave state untouched.
 *
 * Spike simplifications: single-track moves only, with no overlap allowed
 * within a track. Existing callers may still apply bare commands locally.
 */

import type {
  Clip,
  Composition,
  CompositionId,
  CreativeActorRef,
  SpikeProject,
  SpeedCurvePlacement,
  TimeUs,
  Track,
  TrackId,
  TimelineTrackFamily,
  TimelineTrackLabelColor,
  TimeRemapV2,
  VideoClip,
} from '@joy-media/project-schema';
import {
  clipTimeRange,
  isUnresolvedImportAssetId,
  isValidPlaybackRate,
  normalizePlaybackRate,
  rangeEndUs,
  resolveSpeedCurveEdit,
  sourceTimeAtVideoClipTime,
  splitSpeedCurve,
  trimSpeedCurve,
  validateSpikeProject,
  validateTimeRemap,
} from '@joy-media/project-schema';

import { clampPairedMediaTrimBoundary, type TrimMediaAssets } from './media-trim.js';
import { matchesSlipAsset } from './slip-clip-projection.js';

export class CommandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
  }
}

export interface TrackTarget {
  readonly compositionId: CompositionId;
  readonly trackId: TrackId;
}

/** Authority derived from the paired document and current source state. */
export type TrimSourceAuthority = (
  target: TrackTarget & { readonly clipId: string },
  clip: VideoClip,
) => 'authored' | 'unverified' | undefined;

export interface InsertClipPayload extends TrackTarget {
  readonly clip: Clip;
  /** Inverse-only snapshot of membership removed with this clip. */
  readonly restoreLinkGroup?: {
    readonly group: NonNullable<SpikeProject['linkGroups']>[number];
    readonly index: number;
  };
  /** Resolved semantic family; old journals may omit this assertion. */
  readonly expectedFamily?: TimelineTrackFamily;
  /** Reject insertion if the target track is locked at application time. */
  readonly requireUnlocked?: boolean;
}
export interface RemoveClipPayload extends TrackTarget {
  readonly clipId: string;
  /** Optional inverse guard; absent in direct removals and older records. */
  readonly expectedClip?: Clip;
}
export interface MoveClipPayload extends TrackTarget {
  readonly clipId: string;
  readonly newStartUs: TimeUs;
}
/** Move an element between neutral tracks while preserving its duration/source timing. */
export interface MoveElementPayload {
  readonly compositionId: CompositionId;
  readonly sourceTrackId: TrackId;
  readonly targetTrackId: TrackId;
  readonly clipId: string;
  readonly newStartUs: TimeUs;
  readonly expectedFamily?: TimelineTrackFamily;
}
/** Atomically move a selected group while preserving each clip's own target. */
export interface MoveElementsPayload {
  readonly compositionId: CompositionId;
  readonly moves: readonly MoveElementPayload[];
}
/** Internal operation. Identity assertions require separately established provenance. */
export interface MoveLinkedGroupPayload {
  readonly compositionId: CompositionId;
  readonly expectedGroup: NonNullable<SpikeProject['linkGroups']>[number];
  readonly expectedMembers: readonly { readonly trackId: TrackId; readonly clip: Clip }[];
  readonly deltaUs: number;
}
export interface ReorderTrackPayload {
  readonly compositionId: CompositionId;
  readonly trackId: TrackId;
  readonly newOrder: number;
}
export interface ReorderTracksPayload {
  readonly compositionId: CompositionId;
  readonly orders: readonly { readonly trackId: TrackId; readonly newOrder: number }[];
}
export interface RenameTrackPayload {
  readonly compositionId: CompositionId;
  readonly trackId: TrackId;
  readonly newName?: string;
}
export interface TrimClipStartPayload extends TrackTarget {
  readonly clipId: string;
  /** New timeline start; source in-point / child offset shifts by the same delta. */
  readonly newStartUs: TimeUs;
}
export interface TrimClipEndPayload extends TrackTarget {
  readonly clipId: string;
  readonly newEndUs: TimeUs;
}
export interface SplitClipPayload extends TrackTarget {
  readonly clipId: string;
  readonly atUs: TimeUs;
  /** Caller supplies the new id so serialization/replay is deterministic (ADR-0003). */
  readonly newClipId: string;
}
export interface JoinClipsPayload extends TrackTarget {
  readonly firstClipId: string;
  readonly secondClipId: string;
}
export interface SetTrackEnabledPayload extends TrackTarget {
  readonly enabled: boolean;
}
export interface SetTrackFamilyPayload extends TrackTarget {
  readonly family?: TimelineTrackFamily;
}
export interface SetTrackLockedPayload extends TrackTarget {
  /** Omit to restore a track whose optional lock field was absent. */
  readonly locked?: boolean;
}
export interface SetTrackMutedPayload extends TrackTarget {
  readonly muted: boolean;
}
export interface SetTrackSoloPayload extends TrackTarget {
  readonly solo: boolean;
  /** Inverse-only marker for restoring a legacy explicit false instead of clearing it. */
  readonly restoreExplicitFalse?: true;
}
export interface SetTrackLabelColorPayload extends TrackTarget {
  readonly labelColor?: TimelineTrackLabelColor;
}
/** Repoints a video clip at another asset record. The inverse restores the old asset id. */
export interface SetClipAssetPayload extends TrackTarget {
  readonly clipId: string;
  readonly assetId: string;
  /** Editor-owned replacement after comparison of both revision-bound originals. */
  readonly curveReplacement?: {
    readonly before: VideoClip;
    readonly sha256: string;
    readonly bytes: number;
  };
  /** Explicit authored-curve recompilation or invalidation during replace/relink/undo. */
  readonly curveReconciliation?: {
    readonly before: VideoClip;
    readonly mode: 'recompile' | 'invalidate' | 'restore';
    readonly after: VideoClip;
  };
}
export interface DuplicateClipPayload extends TrackTarget {
  readonly clipId: string;
  readonly newClipId: string;
  /** When omitted, the duplicate is placed immediately after the source clip. */
  readonly newStartUs?: TimeUs;
}
export interface SetClipRatePayload extends TrackTarget {
  readonly clipId: string;
  readonly playbackRate: number;
  /**
   * CapCut-like default: keep the source window, rescale timeline duration.
   * `newDuration = oldDuration * (oldRate / newRate)`. Forbidden when either rate is 0.
   */
  readonly preserveSourceRange?: boolean;
}
export interface FreezeFramePayload extends TrackTarget {
  readonly clipId: string;
  readonly atUs: TimeUs;
  readonly holdUs: TimeUs;
  readonly freezeClipId: string;
  readonly rightClipId: string;
}
/** Toggle a video clip's direction while preserving its source window. */
export interface ToggleClipReversePayload extends TrackTarget {
  readonly clipId: string;
}
export interface SetTimeRemapPayload extends TrackTarget {
  readonly clipId: string;
  /** Omit to restore the legacy playback-rate mapping. */
  readonly timeRemap?: TimeRemapV2;
}
/** Compare and swap the complete timing state, including optional fields for exact history. */
export interface RetimeClipPayload extends TrackTarget {
  readonly clipId: string;
  readonly before: VideoClip;
  readonly after: VideoClip;
  /** Explicitly reconcile (recompile or invalidate) stale curve metadata after relink/shrink. */
  readonly reconcileStaleSource?: true;
  /** Inverse-only marker allowing exact undo back to a pre-reconciliation stale snapshot. */
  readonly restoreStaleSnapshot?: true;
}
/**
 * Turn a contiguous run of clips on one track into a nested composition clip.
 * IDs are supplied by the caller so the command can be persisted and replayed
 * exactly; the child composition itself is derived from the selected clips.
 */
export interface CreateCompoundPayload extends TrackTarget {
  readonly clipIds: readonly string[];
  readonly compoundCompositionId: CompositionId;
  readonly compoundClipId: string;
  readonly name?: string;
}
/** Exact inverse of {@link CreateCompoundPayload}. */
export interface RestoreCompoundPayload extends TrackTarget {
  readonly compoundCompositionId: CompositionId;
  readonly compoundClipId: string;
  readonly clips: readonly Clip[];
}
export interface RestoreTrackClipsPayload extends TrackTarget {
  readonly clips: readonly Clip[];
  /** Guard an authored split inverse against edits to the track after the split. */
  readonly expectedClips?: readonly Clip[];
}
/** Update a composition canvas while preserving all timeline content. */
export interface SetCompositionDimensionsPayload {
  readonly compositionId: CompositionId;
  readonly width: number;
  readonly height: number;
}
export interface AddTrackPayload {
  readonly compositionId: CompositionId;
  readonly track: Track;
}
export interface RemoveTrackPayload {
  readonly compositionId: CompositionId;
  readonly trackId: TrackId;
}

/** An exact source-window edit with unchanged timeline placement. */
export interface SlipClipPayload extends TrackTarget {
  readonly clipId: string;
  readonly before: Clip;
  readonly newSourceInUs: TimeUs;
  /** Preserve an omitted zero in the exact saved presentation inverse. */
  readonly omitUniversalSourceIn?: true;
  readonly source?: {
    readonly kind: 'video' | 'audio';
    readonly durationUs: TimeUs;
    readonly sha256?: string;
    readonly bytes?: number;
  };
}

export type SpikeCommand =
  | { readonly type: 'timeline.insertClip'; readonly payload: InsertClipPayload }
  | { readonly type: 'timeline.removeClip'; readonly payload: RemoveClipPayload }
  | { readonly type: 'timeline.moveClip'; readonly payload: MoveClipPayload }
  | { readonly type: 'timeline.moveElement'; readonly payload: MoveElementPayload }
  | { readonly type: 'timeline.moveElements'; readonly payload: MoveElementsPayload }
  | { readonly type: 'timeline.moveLinkedGroup'; readonly payload: MoveLinkedGroupPayload }
  | { readonly type: 'timeline.trimClipStart'; readonly payload: TrimClipStartPayload }
  | { readonly type: 'timeline.trimClipEnd'; readonly payload: TrimClipEndPayload }
  | { readonly type: 'timeline.splitClip'; readonly payload: SplitClipPayload }
  | { readonly type: 'timeline.joinClips'; readonly payload: JoinClipsPayload }
  | { readonly type: 'timeline.duplicateClip'; readonly payload: DuplicateClipPayload }
  | { readonly type: 'timeline.setClipRate'; readonly payload: SetClipRatePayload }
  | { readonly type: 'timeline.setClipAsset'; readonly payload: SetClipAssetPayload }
  | { readonly type: 'timeline.freezeFrame'; readonly payload: FreezeFramePayload }
  | { readonly type: 'timeline.toggleClipReverse'; readonly payload: ToggleClipReversePayload }
  | { readonly type: 'timeline.setTimeRemap'; readonly payload: SetTimeRemapPayload }
  | { readonly type: 'timeline.retimeClip'; readonly payload: RetimeClipPayload }
  | { readonly type: 'timeline.slipClip'; readonly payload: SlipClipPayload }
  | { readonly type: 'timeline.createCompound'; readonly payload: CreateCompoundPayload }
  | { readonly type: 'timeline.restoreCompound'; readonly payload: RestoreCompoundPayload }
  | { readonly type: 'timeline.restoreTrackClips'; readonly payload: RestoreTrackClipsPayload }
  | {
      readonly type: 'timeline.setCompositionFrameRate';
      readonly payload: {
        readonly compositionId: CompositionId;
        readonly frameRate: Composition['frameRate'];
      };
    }
  | {
      readonly type: 'timeline.setCompositionDimensions';
      readonly payload: SetCompositionDimensionsPayload;
    }
  | { readonly type: 'timeline.addTrack'; readonly payload: AddTrackPayload }
  | { readonly type: 'timeline.removeTrack'; readonly payload: RemoveTrackPayload }
  | { readonly type: 'timeline.reorderTrack'; readonly payload: ReorderTrackPayload }
  | { readonly type: 'timeline.reorderTracks'; readonly payload: ReorderTracksPayload }
  | { readonly type: 'timeline.renameTrack'; readonly payload: RenameTrackPayload }
  | { readonly type: 'timeline.setTrackFamily'; readonly payload: SetTrackFamilyPayload }
  | { readonly type: 'timeline.setTrackLocked'; readonly payload: SetTrackLockedPayload }
  | { readonly type: 'timeline.setTrackMuted'; readonly payload: SetTrackMutedPayload }
  | { readonly type: 'timeline.setTrackSolo'; readonly payload: SetTrackSoloPayload }
  | { readonly type: 'timeline.setTrackLabelColor'; readonly payload: SetTrackLabelColorPayload }
  | { readonly type: 'property.setTrackEnabled'; readonly payload: SetTrackEnabledPayload };

export type SpikeCommandType = SpikeCommand['type'];

/** A command against an existing opaque project-head revision. */
export interface CommandEnvelope {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly requestId: string;
  readonly actor: CreativeActorRef;
  readonly command: SpikeCommand;
}

/** Discoverable command registry used by UI/agent tooling; handlers remain pure below. */
export const COMMAND_REGISTRY: Readonly<
  Record<SpikeCommandType, { readonly description: string; readonly internalOnly?: boolean }>
> = {
  'timeline.insertClip': { description: 'Insert a non-overlapping clip into a track.' },
  'timeline.removeClip': { description: 'Remove a clip while preserving it in the inverse.' },
  'timeline.moveClip': { description: 'Move a clip within its track.' },
  'timeline.moveElement': { description: 'Move an element between neutral tracks.' },
  'timeline.moveElements': { description: 'Move a selected clip group atomically.' },
  'timeline.moveLinkedGroup': {
    description: 'Move an identity-bound linked group atomically.',
    internalOnly: true,
  },
  'timeline.trimClipStart': { description: 'Trim a clip start and shift its source offset.' },
  'timeline.trimClipEnd': { description: 'Trim a clip end.' },
  'timeline.splitClip': { description: 'Split a clip into source-continuous halves.' },
  'timeline.joinClips': { description: 'Join adjacent source-continuous clips.' },
  'timeline.duplicateClip': { description: 'Clone a clip onto the same track after it.' },
  'timeline.setClipRate': {
    description: 'Set clip playback rate (0.1–8×); rescale duration by default.',
  },
  'timeline.setClipAsset': {
    description: 'Repoint a video clip at another asset record (used by relink).',
  },
  'timeline.freezeFrame': {
    description: 'Insert a freeze/hold segment at a time inside a video clip.',
  },
  'timeline.toggleClipReverse': {
    description: 'Reverse or restore a video clip while preserving its source window.',
  },
  'timeline.setTimeRemap': {
    description: 'Set or clear a validated monotonic clip-local source-time remap.',
  },
  'timeline.retimeClip': {
    description: 'Atomically replace a clip’s authored timing with exact prior-state matching.',
    internalOnly: true,
  },
  'timeline.slipClip': {
    description: 'Move a clip source window without changing its timeline placement.',
    internalOnly: true,
  },
  'timeline.createCompound': {
    description: 'Merge a contiguous run of clips into an editable nested composition.',
  },
  'timeline.restoreCompound': {
    description: 'Restore the original clips and remove a nested compound composition.',
  },
  'timeline.restoreTrackClips': {
    description: 'Replace a track clip list (undo for compound edits).',
  },
  'timeline.setCompositionFrameRate': {
    description: 'Set the composition frame grid without retiming media.',
    internalOnly: true,
  },
  'timeline.setCompositionDimensions': {
    description: 'Set a composition canvas width and height.',
  },
  'timeline.addTrack': { description: 'Add a track to a composition.', internalOnly: true },
  'timeline.removeTrack': {
    description: 'Remove an empty track from a composition.',
    internalOnly: true,
  },
  'timeline.reorderTrack': {
    description: 'Change a track visual layer order.',
    internalOnly: true,
  },
  'timeline.reorderTracks': { description: 'Atomically reorder the complete track deck.' },
  'timeline.renameTrack': { description: 'Rename a neutral Timeline track.' },
  'timeline.setTrackFamily': {
    description: 'Set a track compatibility family.',
    internalOnly: true,
  },
  'timeline.setTrackLocked': { description: 'Set a durable track lock.' },
  'timeline.setTrackMuted': { description: 'Set a durable track mute.' },
  'timeline.setTrackSolo': { description: 'Set a durable track solo.' },
  'timeline.setTrackLabelColor': { description: 'Set a persisted track label color.' },
  'property.setTrackEnabled': { description: 'Set a track enabled state.' },
};

export interface ApplyResult {
  readonly project: SpikeProject;
  readonly inverse: SpikeCommand;
}

/** Validate the shared envelope without changing the legacy bare-command API. */
export function validateCommandEnvelope(envelope: CommandEnvelope): void {
  const actor = envelope?.actor;
  const command = envelope?.command;
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    typeof envelope.projectId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(envelope.projectId) ||
    !isBoundedText(envelope.expectedRevision) ||
    !isBoundedText(envelope.requestId) ||
    typeof actor !== 'object' ||
    actor === null ||
    !['human', 'agent', 'plugin', 'system'].includes(actor.type) ||
    !isBoundedText(actor.id) ||
    typeof command !== 'object' ||
    command === null ||
    typeof command.type !== 'string' ||
    !Object.prototype.hasOwnProperty.call(COMMAND_REGISTRY, command.type) ||
    typeof command.payload !== 'object' ||
    command.payload === null ||
    Array.isArray(command.payload)
  ) {
    throw new CommandError('COMMAND_VALIDATION_INVALID_ENVELOPE', 'invalid command envelope');
  }

  if (
    !isCommandPayload(command) ||
    (command.type === 'timeline.setClipAsset' && command.payload.curveReplacement !== undefined)
  ) {
    throw new CommandError('COMMAND_VALIDATION_INVALID_ENVELOPE', 'invalid command envelope');
  }
  assertLinkAuthorityAvailable(command);
}

// Snapshots and identity strings are caller-controlled data, including in
// serialized history. Until issuance and history provenance are durable, none
// of the generic command APIs can authorize these operations.
function assertLinkAuthorityAvailable(command: SpikeCommand): void {
  if (
    command.type === 'timeline.moveLinkedGroup' ||
    (command.type === 'timeline.insertClip' && command.payload.restoreLinkGroup !== undefined)
  ) {
    throw new CommandError(
      'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE',
      'linked group operation requires trusted identity provenance',
    );
  }
}

// Validate data used directly by handlers before coercion, truthiness, or a
// nested property access can change the edit or let malformed data into a head.
// State-dependent range, overlap, target, and inverse checks remain in handlers.
function isCommandPayload(command: SpikeCommand): boolean {
  const payload = command.payload as unknown as Record<string, unknown>;
  if (typeof payload.compositionId !== 'string') return false;
  const hasTrack = typeof payload.trackId === 'string';
  const hasClip = hasTrack && typeof payload.clipId === 'string';
  switch (command.type) {
    case 'timeline.insertClip':
      return (
        hasTrack &&
        isClipPayload(payload.clip) &&
        (payload.restoreLinkGroup === undefined || isLinkGroupRestore(payload.restoreLinkGroup)) &&
        isOptionalFamily(payload.expectedFamily) &&
        isOptionalBoolean(payload.requireUnlocked)
      );
    case 'timeline.removeClip':
      return hasClip && (payload.expectedClip === undefined || isClipPayload(payload.expectedClip));
    case 'timeline.moveClip':
    case 'timeline.trimClipStart':
      return hasClip && isNonNegativeSafeInteger(payload.newStartUs);
    case 'timeline.moveElement':
      return isMoveElement(payload);
    case 'timeline.moveElements':
      return isArrayOf(payload.moves, isMoveElement);
    case 'timeline.moveLinkedGroup':
      return isMoveLinkedGroupPayload(payload);
    case 'timeline.trimClipEnd':
      return hasClip && isNonNegativeSafeInteger(payload.newEndUs);
    case 'timeline.splitClip':
      return (
        hasClip && isNonNegativeSafeInteger(payload.atUs) && typeof payload.newClipId === 'string'
      );
    case 'timeline.joinClips':
      return (
        hasTrack &&
        typeof payload.firstClipId === 'string' &&
        typeof payload.secondClipId === 'string'
      );
    case 'timeline.duplicateClip':
      return (
        hasClip &&
        typeof payload.newClipId === 'string' &&
        (payload.newStartUs === undefined || isNonNegativeSafeInteger(payload.newStartUs))
      );
    case 'timeline.setClipRate':
      return (
        hasClip &&
        typeof payload.playbackRate === 'number' &&
        Number.isFinite(payload.playbackRate) &&
        isOptionalBoolean(payload.preserveSourceRange)
      );
    case 'timeline.setClipAsset': {
      const recon = payload.curveReconciliation;
      return (
        hasClip &&
        typeof payload.assetId === 'string' &&
        (recon === undefined ||
          (isRecord(recon) &&
            (recon.mode === 'recompile' ||
              recon.mode === 'invalidate' ||
              recon.mode === 'restore') &&
            isVideoClipSnapshot(recon.before) &&
            isVideoClipSnapshot(recon.after)))
      );
    }
    case 'timeline.freezeFrame':
      return (
        hasClip &&
        isNonNegativeSafeInteger(payload.atUs) &&
        isNonNegativeSafeInteger(payload.holdUs) &&
        payload.holdUs > 0 &&
        typeof payload.freezeClipId === 'string' &&
        typeof payload.rightClipId === 'string'
      );
    case 'timeline.toggleClipReverse':
      return hasClip;
    case 'timeline.setTimeRemap':
      return hasClip && (payload.timeRemap === undefined || isTimeRemapPayload(payload.timeRemap));
    case 'timeline.retimeClip':
      return (
        hasClip &&
        isVideoClipSnapshot(payload.before) &&
        isVideoClipSnapshot(payload.after) &&
        (payload.reconcileStaleSource === undefined || payload.reconcileStaleSource === true) &&
        (payload.restoreStaleSnapshot === undefined || payload.restoreStaleSnapshot === true)
      );
    case 'timeline.slipClip': {
      const source = payload.source;
      return (
        hasClip &&
        isClipPayload(payload.before) &&
        isNonNegativeSafeInteger(payload.newSourceInUs) &&
        (payload.omitUniversalSourceIn === undefined ||
          (payload.omitUniversalSourceIn === true && payload.newSourceInUs === 0)) &&
        (source === undefined ||
          (isRecord(source) &&
            (source.kind === 'video' || source.kind === 'audio') &&
            isNonNegativeSafeInteger(source.durationUs) &&
            source.durationUs > 0 &&
            (source.sha256 === undefined ||
              (typeof source.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(source.sha256))) &&
            (source.bytes === undefined ||
              (isNonNegativeSafeInteger(source.bytes) && source.bytes > 0))))
      );
    }
    case 'timeline.createCompound':
      return (
        hasTrack &&
        isArrayOf(payload.clipIds, (id) => typeof id === 'string') &&
        typeof payload.compoundCompositionId === 'string' &&
        typeof payload.compoundClipId === 'string' &&
        (payload.name === undefined || typeof payload.name === 'string')
      );
    case 'timeline.restoreCompound':
      return (
        hasTrack &&
        typeof payload.compoundCompositionId === 'string' &&
        typeof payload.compoundClipId === 'string' &&
        isArrayOf(payload.clips, isClipPayload)
      );
    case 'timeline.restoreTrackClips':
      return (
        hasTrack &&
        isArrayOf(payload.clips, isClipPayload) &&
        (payload.expectedClips === undefined || isArrayOf(payload.expectedClips, isClipPayload))
      );
    case 'timeline.setCompositionFrameRate':
      return validFrameRate(payload.frameRate);
    case 'timeline.setCompositionDimensions':
      return (
        typeof payload.width === 'number' &&
        typeof payload.height === 'number' &&
        isCanvasDimension(payload.width) &&
        isCanvasDimension(payload.height)
      );
    case 'timeline.addTrack':
      return isTrackPayload(payload.track);
    case 'timeline.removeTrack':
      return hasTrack;
    case 'timeline.reorderTrack':
      return hasTrack && isNonNegativeSafeInteger(payload.newOrder);
    case 'timeline.reorderTracks':
      return isArrayOf(
        payload.orders,
        (entry) =>
          isRecord(entry) &&
          typeof entry.trackId === 'string' &&
          isNonNegativeSafeInteger(entry.newOrder),
      );
    case 'timeline.renameTrack':
      return hasTrack && (payload.newName === undefined || typeof payload.newName === 'string');
    case 'timeline.setTrackFamily':
      return hasTrack && isOptionalFamily(payload.family);
    case 'timeline.setTrackLocked':
      return hasTrack && isOptionalBoolean(payload.locked);
    case 'timeline.setTrackMuted':
      return hasTrack && typeof payload.muted === 'boolean';
    case 'timeline.setTrackSolo':
      return (
        hasTrack &&
        typeof payload.solo === 'boolean' &&
        (payload.restoreExplicitFalse === undefined ||
          (payload.restoreExplicitFalse === true && payload.solo === false))
      );
    case 'timeline.setTrackLabelColor':
      return (
        hasTrack && (payload.labelColor === undefined || typeof payload.labelColor === 'string')
      );
    case 'property.setTrackEnabled':
      return hasTrack && typeof payload.enabled === 'boolean';
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArrayOf(value: unknown, predicate: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (!predicate(item)) return false;
  }
  return true;
}

function isLinkGroupRestore(value: unknown): boolean {
  if (!isRecord(value) || !isNonNegativeSafeInteger(value.index) || !isRecord(value.group)) {
    return false;
  }
  const group = value.group;
  return (
    typeof group.id === 'string' &&
    typeof group.compositionId === 'string' &&
    isArrayOf(group.clipIds, (id) => typeof id === 'string')
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalFamily(value: unknown): boolean {
  return value === undefined || value === 'visual' || value === 'audio';
}

function isMoveElement(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.compositionId === 'string' &&
    typeof value.sourceTrackId === 'string' &&
    typeof value.targetTrackId === 'string' &&
    typeof value.clipId === 'string' &&
    isNonNegativeSafeInteger(value.newStartUs) &&
    isOptionalFamily(value.expectedFamily)
  );
}

function isMoveLinkedGroupPayload(value: unknown): value is MoveLinkedGroupPayload {
  return (
    isRecord(value) &&
    isBoundedText(value.compositionId) &&
    isRecord(value.expectedGroup) &&
    isBoundedText(value.expectedGroup.id) &&
    isBoundedText(value.expectedGroup.compositionId) &&
    isArrayOf(value.expectedGroup.clipIds, isBoundedText) &&
    value.expectedGroup.identityVersion === 1 &&
    isArrayOf(
      value.expectedGroup.memberIdentities,
      (member) =>
        isRecord(member) && isBoundedText(member.clipId) && isBoundedText(member.identity),
    ) &&
    isArrayOf(
      value.expectedMembers,
      (member) => isRecord(member) && isBoundedText(member.trackId) && isClipPayload(member.clip),
    ) &&
    typeof value.deltaUs === 'number' &&
    Number.isSafeInteger(value.deltaUs)
  );
}

function isTimeRemapPayload(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.version === 2 &&
    (value.direction === 'forward' || value.direction === 'reverse') &&
    isArrayOf(
      value.keyframes,
      (keyframe) =>
        isRecord(keyframe) &&
        isNonNegativeSafeInteger(keyframe.timeUs) &&
        isNonNegativeSafeInteger(keyframe.sourceTimeUs) &&
        (keyframe.interpolation === 'hold' || keyframe.interpolation === 'linear'),
    )
  );
}

function isClipPayload(value: unknown): boolean {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !isNonNegativeSafeInteger(value.startUs) ||
    !isNonNegativeSafeInteger(value.durationUs) ||
    value.durationUs === 0
  )
    return false;
  if (value.kind === 'composition') {
    return typeof value.compositionId === 'string' && isNonNegativeSafeInteger(value.childOffsetUs);
  }
  return (
    value.kind === 'video' &&
    typeof value.assetId === 'string' &&
    isNonNegativeSafeInteger(value.sourceInUs) &&
    isOptionalBoolean(value.reversed) &&
    (value.playbackRate === undefined ||
      (typeof value.playbackRate === 'number' && isValidPlaybackRate(value.playbackRate))) &&
    (value.timeRemap === undefined || isTimeRemapPayload(value.timeRemap))
  );
}

function isVideoClipSnapshot(value: unknown): value is VideoClip {
  return (
    isRecord(value) &&
    value.kind === 'video' &&
    isClipPayload(value) &&
    (value.speedCurve === undefined || isRecord(value.speedCurve))
  );
}

function isTrackPayload(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.kind === 'video' &&
    isNonNegativeSafeInteger(value.order) &&
    typeof value.enabled === 'boolean' &&
    isOptionalFamily(value.family) &&
    (value.name === undefined || typeof value.name === 'string') &&
    isOptionalBoolean(value.locked) &&
    isOptionalBoolean(value.muted) &&
    isOptionalBoolean(value.solo) &&
    (value.labelColor === undefined || typeof value.labelColor === 'string') &&
    isArrayOf(value.clips, isClipPayload)
  );
}

function isBoundedText(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Apply the command locally after metadata validation. This pure function does
 * not compare revisions; durable writes must use a revision-checked store.
 */
export function applyCommandEnvelope(
  project: SpikeProject,
  envelope: CommandEnvelope,
  trimMediaAssets?: TrimMediaAssets,
  readTrimSourceAuthority?: TrimSourceAuthority,
): ApplyResult {
  validateCommandEnvelope(envelope);
  return applyCommand(project, envelope.command, trimMediaAssets, readTrimSourceAuthority);
}

/** Applies one command, returning the next project and its inverse. Throws CommandError; never mutates. */
export function applyCommand(
  project: SpikeProject,
  command: SpikeCommand,
  trimMediaAssets?: TrimMediaAssets,
  readTrimSourceAuthority?: TrimSourceAuthority,
): ApplyResult {
  assertLinkAuthorityAvailable(command);
  if (
    command.type === 'timeline.removeClip' &&
    project.linkGroups?.some(
      (group) =>
        group.compositionId === command.payload.compositionId &&
        group.clipIds.includes(command.payload.clipId),
    )
  ) {
    // An inverse would need a trusted membership restore, which is unavailable.
    throw new CommandError(
      'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE',
      'removing a linked member requires trusted identity provenance for undo',
    );
  }
  const authoredRangeEdit =
    command.type === 'timeline.trimClipStart' ||
    command.type === 'timeline.trimClipEnd' ||
    command.type === 'timeline.splitClip'
      ? applyAuthoredRangeEdit(project, command, trimMediaAssets, readTrimSourceAuthority)
      : undefined;
  if (
    authoredRangeEdit === undefined &&
    trimMediaAssets !== undefined &&
    (command.type === 'timeline.trimClipStart' || command.type === 'timeline.trimClipEnd')
  ) {
    const clip = getClip(getTrack(project, command.payload), command.payload.clipId);
    if (clip.kind === 'video') {
      const asset = trimMediaAssets[clip.assetId];
      const edge = command.type === 'timeline.trimClipStart' ? 'start' : 'end';
      const boundary =
        command.type === 'timeline.trimClipStart'
          ? command.payload.newStartUs
          : command.payload.newEndUs;
      const current = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
      if (boundary === current) return { project, inverse: command };
      const sourceAuthority = readTrimSourceAuthority?.(command.payload, clip);
      if (
        clampPairedMediaTrimBoundary(
          clip,
          asset,
          edge,
          boundary,
          sourceAuthority === 'authored',
          sourceAuthority === 'unverified',
        ) !== boundary
      ) {
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          `trim would extend clip "${clip.id}" beyond its available source`,
        );
      }
    }
  }
  const result =
    authoredRangeEdit ??
    (command.type === 'timeline.retimeClip'
      ? applyRetimeClip(project, command.payload, trimMediaAssets, readTrimSourceAuthority)
      : command.type === 'timeline.slipClip'
        ? applySlipClip(project, command.payload, trimMediaAssets, readTrimSourceAuthority)
        : command.type === 'timeline.setClipAsset'
          ? applySetClipAsset(project, command.payload, trimMediaAssets, readTrimSourceAuthority)
          : applyCommandUnchecked(project, command));
  // An old unresolved reference must never start referring to a newly created
  // clip, and other edit paths must not leave a live member dangling. The
  // retained references must keep their matching clips and track placement unchanged.
  for (const group of project.linkGroups ?? []) {
    const retained = result.project.linkGroups?.find(
      (item) => item.compositionId === group.compositionId && item.id === group.id,
    );
    if (retained === undefined) continue;
    const members = (state: SpikeProject, id: string) =>
      (
        state.compositions[group.compositionId]?.tracks.flatMap((track) =>
          track.clips.filter((clip) => clip.id === id).map((clip) => ({ trackId: track.id, clip })),
        ) ?? []
      ).sort((a, b) => a.trackId.localeCompare(b.trackId));
    for (const id of group.clipIds) {
      if (
        retained.clipIds.includes(id) &&
        !sameClipState(members(project, id), members(result.project, id))
      ) {
        throw new CommandError(
          'COMMAND_CONFLICT_LINK_MEMBER_LIFECYCLE',
          `link group member "${id}" would acquire or lose a clip or change its track or state`,
        );
      }
    }
  }
  const diagnostics = validateSpikeProject(result.project);
  if (diagnostics.length > 0) {
    const first = diagnostics[0]!;
    throw new CommandError(
      'COMMAND_VALIDATION_RESULT_INVALID',
      `${command.type} would produce an invalid project: [${first.code}] ${first.message}`,
    );
  }
  return result;
}

function applyCommandUnchecked(
  project: SpikeProject,
  command: Exclude<
    SpikeCommand,
    { readonly type: 'timeline.retimeClip' | 'timeline.slipClip' | 'timeline.setClipAsset' }
  >,
): ApplyResult {
  switch (command.type) {
    case 'timeline.insertClip':
      return applyInsertClip(project, command.payload);
    case 'timeline.removeClip':
      return applyRemoveClip(project, command.payload);
    case 'timeline.moveClip':
      return applyMoveClip(project, command.payload);
    case 'timeline.moveElement':
      return applyMoveElement(project, command.payload);
    case 'timeline.moveElements':
      return applyMoveElements(project, command.payload);
    case 'timeline.moveLinkedGroup':
      return applyMoveLinkedGroup(project, command.payload);
    case 'timeline.trimClipStart':
      return applyTrimClipStart(project, command.payload);
    case 'timeline.trimClipEnd':
      return applyTrimClipEnd(project, command.payload);
    case 'timeline.splitClip':
      return applySplitClip(project, command.payload);
    case 'timeline.joinClips':
      return applyJoinClips(project, command.payload);
    case 'timeline.duplicateClip':
      return applyDuplicateClip(project, command.payload);
    case 'timeline.setClipRate':
      return applySetClipRate(project, command.payload);
    case 'timeline.freezeFrame':
      return applyFreezeFrame(project, command.payload);
    case 'timeline.toggleClipReverse':
      return applyToggleClipReverse(project, command.payload);
    case 'timeline.setTimeRemap':
      return applySetTimeRemap(project, command.payload);
    case 'timeline.createCompound':
      return applyCreateCompound(project, command.payload);
    case 'timeline.restoreCompound':
      return applyRestoreCompound(project, command.payload);
    case 'timeline.restoreTrackClips':
      return applyRestoreTrackClips(project, command.payload);
    case 'timeline.setCompositionFrameRate': {
      const { compositionId, frameRate } = command.payload;
      const composition = project.compositions[compositionId];
      if (!composition)
        throw new CommandError('COMMAND_VALIDATION_UNKNOWN_TARGET', 'Missing composition');
      if (!validFrameRate(frameRate))
        throw new CommandError('COMMAND_VALIDATION_RANGE', 'Invalid frame rate');
      const inverse = {
        type: command.type,
        payload: { compositionId, frameRate: composition.frameRate },
      };
      if (
        frameRate.num === composition.frameRate.num &&
        frameRate.den === composition.frameRate.den
      )
        return { project, inverse };
      return {
        project: {
          ...project,
          compositions: {
            ...project.compositions,
            [compositionId]: {
              ...composition,
              frameRate: { num: frameRate.num, den: frameRate.den },
            },
          },
        },
        inverse,
      };
    }
    case 'timeline.setCompositionDimensions':
      return applySetCompositionDimensions(project, command.payload);
    case 'timeline.addTrack':
      return applyAddTrack(project, command.payload);
    case 'timeline.removeTrack':
      return applyRemoveTrack(project, command.payload);
    case 'timeline.reorderTrack':
      return applyReorderTrack(project, command.payload);
    case 'timeline.reorderTracks':
      return applyReorderTracks(project, command.payload);
    case 'timeline.renameTrack':
      return applyRenameTrack(project, command.payload);
    case 'timeline.setTrackFamily':
      return applySetTrackFamily(project, command.payload);
    case 'timeline.setTrackLocked':
      return applySetTrackLocked(project, command.payload);
    case 'timeline.setTrackMuted':
      return applySetTrackMuted(project, command.payload);
    case 'timeline.setTrackSolo':
      return applySetTrackSolo(project, command.payload);
    case 'timeline.setTrackLabelColor':
      return applySetTrackLabelColor(project, command.payload);
    case 'property.setTrackEnabled':
      return applySetTrackEnabled(project, command.payload);
    default: {
      const exhaustive: never = command;
      throw new CommandError(
        'COMMAND_VALIDATION_UNKNOWN_TYPE',
        `unknown command ${String(exhaustive)}`,
      );
    }
  }
}

// ---------- helpers ----------

function getTrack(project: SpikeProject, target: TrackTarget): Track {
  const comp = project.compositions[target.compositionId];
  if (comp === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${target.compositionId}"`,
    );
  }
  const track = comp.tracks.find((t) => t.id === target.trackId);
  if (track === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown track "${target.trackId}" in composition "${target.compositionId}"`,
    );
  }
  return track;
}

function getClip(track: Track, clipId: string): Clip {
  const clip = track.clips.find((c) => c.id === clipId);
  if (clip === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown clip "${clipId}" on track "${track.id}"`,
    );
  }
  return clip;
}

function withTrackClips(
  project: SpikeProject,
  target: TrackTarget,
  clips: readonly Clip[],
  preserveOrder = false,
): SpikeProject {
  const comp = project.compositions[target.compositionId]!;
  const tracks = comp.tracks.map((track) =>
    track.id === target.trackId
      ? {
          ...track,
          clips: preserveOrder ? [...clips] : [...clips].sort((a, b) => a.startUs - b.startUs),
        }
      : track,
  );
  return {
    ...project,
    compositions: { ...project.compositions, [target.compositionId]: { ...comp, tracks } },
  };
}

function assertClipRange(startUs: TimeUs, durationUs: number, context: string): void {
  try {
    clipTimeRange(startUs, durationUs);
  } catch (error) {
    throw new CommandError('COMMAND_VALIDATION_RANGE', `${context}: ${(error as Error).message}`);
  }
}

function assertNoOverlap(
  track: Track,
  startUs: TimeUs,
  durationUs: number,
  excludeClipId: string | undefined,
  context: string,
): void {
  const endUs = startUs + durationUs;
  for (const other of track.clips) {
    if (other.id === excludeClipId) continue;
    const otherEnd = rangeEndUs({ startUs: other.startUs, durationUs: other.durationUs });
    if (startUs < otherEnd && other.startUs < endUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_OVERLAP',
        `${context}: [${startUs}, ${endUs}) overlaps clip "${other.id}" [${other.startUs}, ${otherEnd})`,
      );
    }
  }
}

/** Source-side offset field for a clip kind: video shifts sourceInUs by rate×delta. */
function shiftSourceForStartTrim(clip: Clip, deltaUs: number): Clip {
  if (clip.kind === 'video') {
    const rate = normalizePlaybackRate(clip.playbackRate);
    const direction = clip.reversed === true ? -1 : 1;
    const sourceInUs = clip.sourceInUs + Math.round(deltaUs * rate) * direction;
    if (sourceInUs < 0) {
      throw new CommandError(
        'COMMAND_VALIDATION_SOURCE_UNDERFLOW',
        `trim would move source in-point of "${clip.id}" below 0 (${sourceInUs})`,
      );
    }
    return { ...clip, sourceInUs };
  }
  const childOffsetUs = clip.childOffsetUs + deltaUs;
  if (childOffsetUs < 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_SOURCE_UNDERFLOW',
      `trim would move child offset of "${clip.id}" below 0 (${childOffsetUs})`,
    );
  }
  return { ...clip, childOffsetUs };
}

function sourceAdvanceUs(clip: Clip): number {
  if (clip.kind === 'video') {
    const advanceUs = Math.round(clip.durationUs * normalizePlaybackRate(clip.playbackRate));
    return clip.reversed === true ? -advanceUs : advanceUs;
  }
  return clip.durationUs;
}

function withPlaybackRate(clip: VideoClip, playbackRate: number): VideoClip {
  if (playbackRate === 1) {
    const withoutRate = { ...clip };
    Reflect.deleteProperty(withoutRate, 'playbackRate');
    return withoutRate;
  }
  return { ...clip, playbackRate };
}

// ---------- handlers ----------

/** Compare all project-data fields without depending on object key order. */
function sameClipState(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  return leftKeys.every(
    (key) => Object.hasOwn(rightRecord, key) && sameClipState(leftRecord[key], rightRecord[key]),
  );
}

function applyInsertClip(project: SpikeProject, payload: InsertClipPayload): ApplyResult {
  const track = getTrack(project, payload);
  if (payload.requireUnlocked === true && track.locked === true) {
    throw new CommandError(
      'COMMAND_VALIDATION_TRACK_LOCKED',
      `insertClip: track "${track.id}" is locked`,
    );
  }
  assertExpectedFamily(track, payload.expectedFamily, 'insertClip');
  if (track.clips.some((c) => c.id === payload.clip.id)) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `clip id "${payload.clip.id}" already exists on track "${track.id}"`,
    );
  }
  assertClipRange(payload.clip.startUs, payload.clip.durationUs, 'insertClip');
  assertNoOverlap(track, payload.clip.startUs, payload.clip.durationUs, undefined, 'insertClip');
  let next = withTrackClips(project, payload, [...track.clips, payload.clip]);
  if (payload.restoreLinkGroup !== undefined) {
    const { group, index } = payload.restoreLinkGroup;
    if (
      !isLinkGroupRestore(payload.restoreLinkGroup) ||
      group.compositionId !== payload.compositionId ||
      !group.clipIds.includes(payload.clip.id) ||
      group.clipIds.length < 2 ||
      new Set(group.clipIds).size !== group.clipIds.length
    ) {
      throw new CommandError(
        'COMMAND_VALIDATION_BAD_LINK_GROUP_RESTORE',
        'invalid link group restore',
      );
    }
    const remaining = group.clipIds.filter((id) => id !== payload.clip.id);
    if (remaining.length < 2) {
      throw new CommandError(
        'COMMAND_CONFLICT_LINK_GROUP_CHANGED',
        'cannot restore a dissolved link group without verified member identity',
      );
    }
    const expected = { ...group, clipIds: remaining };
    const groups = [...(project.linkGroups ?? [])];
    const currentIndex = groups.findIndex(
      (item) => item.compositionId === group.compositionId && item.id === group.id,
    );
    const current = currentIndex < 0 ? undefined : groups[currentIndex];
    if (!sameClipState(current, expected)) {
      throw new CommandError(
        'COMMAND_CONFLICT_LINK_GROUP_CHANGED',
        'link group changed since clip removal',
      );
    }
    if (currentIndex >= 0) groups[currentIndex] = group;
    else groups.splice(Math.min(index, groups.length), 0, group);
    next = { ...next, linkGroups: groups };
  }
  return {
    project: next,
    inverse: {
      type: 'timeline.removeClip',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: payload.clip.id,
        expectedClip: structuredClone(payload.clip),
      },
    },
  };
}

function applyRemoveClip(project: SpikeProject, payload: RemoveClipPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (payload.expectedClip !== undefined && !sameClipState(clip, payload.expectedClip)) {
    throw new CommandError(
      'COMMAND_CONFLICT_CLIP_CHANGED',
      `removeClip: clip "${payload.clipId}" changed since insertion`,
    );
  }
  const groupIndex =
    project.linkGroups?.findIndex(
      (group) =>
        group.compositionId === payload.compositionId && group.clipIds.includes(payload.clipId),
    ) ?? -1;
  const group = groupIndex < 0 ? undefined : project.linkGroups![groupIndex];
  if (group !== undefined) {
    const related = project.linkGroups!.filter(
      (item) => item.compositionId === payload.compositionId,
    );
    if (
      related.filter((item) => item.id === group.id).length !== 1 ||
      related.filter((item) => item.clipIds.includes(payload.clipId)).length !== 1
    ) {
      throw new CommandError(
        'COMMAND_CONFLICT_LINK_MEMBER_LIFECYCLE',
        'link group membership is ambiguous',
      );
    }
    const matches = project.compositions[payload.compositionId]!.tracks.reduce(
      (total, item) =>
        total + item.clips.filter((itemClip) => itemClip.id === payload.clipId).length,
      0,
    );
    if (matches !== 1) {
      throw new CommandError(
        'COMMAND_CONFLICT_LINK_MEMBER_LIFECYCLE',
        'link member clip id is ambiguous',
      );
    }
    if (group.clipIds.length === 2) {
      throw new CommandError(
        'COMMAND_CONFLICT_LINK_GROUP_METADATA',
        'removing the clip would discard link group metadata',
      );
    }
  }
  let next = withTrackClips(
    project,
    payload,
    track.clips.filter((c) => c.id !== payload.clipId),
  );
  if (group !== undefined) {
    const remaining = group.clipIds.filter((id) => id !== payload.clipId);
    const groups = [...project.linkGroups!];
    groups[groupIndex] = { ...group, clipIds: remaining };
    next = { ...next, linkGroups: groups };
  }
  return {
    project: next,
    inverse: {
      type: 'timeline.insertClip',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clip,
        ...(group === undefined
          ? {}
          : { restoreLinkGroup: { group: structuredClone(group), index: groupIndex } }),
      },
    },
  };
}

function applyMoveClip(project: SpikeProject, payload: MoveClipPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  assertClipRange(payload.newStartUs, clip.durationUs, 'moveClip');
  assertNoOverlap(track, payload.newStartUs, clip.durationUs, clip.id, 'moveClip');
  const moved: Clip = { ...clip, startUs: payload.newStartUs };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== clip.id),
      moved,
    ]),
    inverse: {
      type: 'timeline.moveClip',
      payload: { ...payload, newStartUs: clip.startUs },
    },
  };
}

function applyMoveElement(project: SpikeProject, payload: MoveElementPayload): ApplyResult {
  const sourceTrack = getTrack(project, {
    compositionId: payload.compositionId,
    trackId: payload.sourceTrackId,
  });
  const targetTrack = getTrack(project, {
    compositionId: payload.compositionId,
    trackId: payload.targetTrackId,
  });
  assertExpectedFamily(targetTrack, payload.expectedFamily, 'moveElement');
  assertCompatibleTrackFamilies(sourceTrack, targetTrack, 'moveElement');
  const clip = getClip(sourceTrack, payload.clipId);
  assertClipRange(payload.newStartUs, clip.durationUs, 'moveElement');
  assertNoOverlap(
    targetTrack,
    payload.newStartUs,
    clip.durationUs,
    sourceTrack.id === targetTrack.id ? clip.id : undefined,
    'moveElement',
  );
  const moved: Clip = { ...clip, startUs: payload.newStartUs };
  const composition = project.compositions[payload.compositionId]!;
  const tracks = composition.tracks.map((track) => {
    if (track.id === sourceTrack.id && track.id === targetTrack.id) {
      return {
        ...track,
        clips: [...track.clips.filter((item) => item.id !== clip.id), moved].sort(
          (a, b) => a.startUs - b.startUs,
        ),
      };
    }
    if (track.id === sourceTrack.id) {
      return { ...track, clips: track.clips.filter((item) => item.id !== clip.id) };
    }
    if (track.id === targetTrack.id) {
      return { ...track, clips: [...track.clips, moved].sort((a, b) => a.startUs - b.startUs) };
    }
    return track;
  });
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...composition, tracks },
      },
    },
    inverse: {
      type: 'timeline.moveElement',
      payload: {
        compositionId: payload.compositionId,
        sourceTrackId: payload.targetTrackId,
        targetTrackId: payload.sourceTrackId,
        clipId: payload.clipId,
        newStartUs: clip.startUs,
      },
    },
  };
}

function applyMoveLinkedGroup(project: SpikeProject, payload: MoveLinkedGroupPayload): ApplyResult {
  // Keep this private handler closed even if a future caller bypasses the
  // generic entry point; matching snapshots do not establish authority.
  assertLinkAuthorityAvailable({ type: 'timeline.moveLinkedGroup', payload });
  const conflict = (message: string): never => {
    throw new CommandError('COMMAND_CONFLICT_LINK_GROUP_IDENTITY', `moveLinkedGroup: ${message}`);
  };
  if (!isMoveLinkedGroupPayload(payload))
    return conflict('group identity bindings and member snapshots are required');
  const composition = project.compositions[payload.compositionId];
  if (composition === undefined || payload.expectedGroup.compositionId !== payload.compositionId) {
    return conflict('composition does not match');
  }
  const groups = (project.linkGroups ?? []).filter(
    (group) =>
      group.compositionId === payload.compositionId && group.id === payload.expectedGroup.id,
  );
  if (groups.length !== 1 || !sameClipState(groups[0], payload.expectedGroup)) {
    return conflict('group changed or is ambiguous');
  }
  const group = groups[0]!;
  const identities = group.memberIdentities!;
  const ids = new Set(group.clipIds);
  const tokens = new Set(identities.map((entry) => entry.identity));
  if (
    ids.size < 2 ||
    ids.size !== group.clipIds.length ||
    identities.length !== ids.size ||
    tokens.size !== ids.size ||
    new Set(identities.map((entry) => entry.clipId)).size !== ids.size ||
    identities.some((entry) => !ids.has(entry.clipId)) ||
    payload.expectedMembers.length !== ids.size ||
    new Set(payload.expectedMembers.map((entry) => entry.clip.id)).size !== ids.size ||
    payload.expectedMembers.some((entry) => !ids.has(entry.clip.id))
  ) {
    return conflict('membership or identity bindings are incomplete or ambiguous');
  }
  if (
    (project.linkGroups ?? []).some(
      (other) =>
        other !== group &&
        other.compositionId === payload.compositionId &&
        other.clipIds.some((id) => ids.has(id)),
    )
  ) {
    return conflict('member belongs to another group');
  }
  if (new Set(composition.tracks.map((track) => track.id)).size !== composition.tracks.length) {
    return conflict('track identity is ambiguous');
  }
  const allClips = composition.tracks.flatMap((track) =>
    track.clips.map((clip) => ({ track, clip })),
  );
  const prepared = payload.expectedMembers.map(({ trackId, clip: expected }) => {
    const matches = allClips.filter(({ clip }) => clip.id === expected.id);
    const binding = identities.find((entry) => entry.clipId === expected.id)!;
    if (
      matches.length !== 1 ||
      matches[0]!.track.id !== trackId ||
      !sameClipState(matches[0]!.clip, expected) ||
      expected.linkIdentity !== binding.identity ||
      allClips.filter(({ clip }) => clip.linkIdentity === binding.identity).length !== 1
    ) {
      return conflict(`member "${expected.id}" changed or has unverifiable identity`);
    }
    const { track, clip } = matches[0]!;
    if (track.locked !== undefined && track.locked !== false) {
      throw new CommandError(
        'COMMAND_CONFLICT_TRACK_LOCKED',
        `moveLinkedGroup: track "${track.id}" is locked or invalid`,
      );
    }
    const startUs = clip.startUs + payload.deltaUs;
    assertClipRange(startUs, clip.durationUs, 'moveLinkedGroup');
    return { trackId, clip, moved: { ...clip, startUs } as Clip };
  });
  const replacements = new Map(prepared.map(({ clip, moved }) => [clip.id, moved]));
  const touchedTracks = new Set(prepared.map(({ trackId }) => trackId));
  const tracks = composition.tracks.map((track) => {
    if (!touchedTracks.has(track.id)) return track;
    const clips = track.clips.map((clip) => replacements.get(clip.id) ?? clip);
    const ordered = [...clips].sort((a, b) => a.startUs - b.startUs);
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1]!;
      const current = ordered[index]!;
      if (current.startUs < previous.startUs + previous.durationUs) {
        throw new CommandError(
          'COMMAND_VALIDATION_OVERLAP',
          `moveLinkedGroup: clip "${current.id}" overlaps "${previous.id}" on track "${track.id}"`,
        );
      }
    }
    return { ...track, clips };
  });
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...composition, tracks },
      },
    },
    inverse: {
      type: 'timeline.moveLinkedGroup',
      payload: {
        compositionId: payload.compositionId,
        expectedGroup: structuredClone(group),
        expectedMembers: prepared.map(({ trackId, moved }) => ({
          trackId,
          clip: structuredClone(moved),
        })),
        deltaUs: -payload.deltaUs,
      },
    },
  };
}

function applyMoveElements(project: SpikeProject, payload: MoveElementsPayload): ApplyResult {
  if (payload.moves.length === 0) {
    throw new CommandError('COMMAND_VALIDATION_RANGE', 'moveElements: moves must not be empty');
  }
  const composition = project.compositions[payload.compositionId];
  if (composition === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${payload.compositionId}"`,
    );
  }

  const movedIds = new Set<string>();
  const prepared = payload.moves.map((move) => {
    if (move.compositionId !== payload.compositionId) {
      throw new CommandError(
        'COMMAND_VALIDATION_RANGE',
        'moveElements: every move must target the payload composition',
      );
    }
    if (movedIds.has(move.clipId)) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        `moveElements: duplicate clip "${move.clipId}"`,
      );
    }
    movedIds.add(move.clipId);
    const sourceTrack = getTrack(project, {
      compositionId: payload.compositionId,
      trackId: move.sourceTrackId,
    });
    const targetTrack = getTrack(project, {
      compositionId: payload.compositionId,
      trackId: move.targetTrackId,
    });
    assertExpectedFamily(targetTrack, move.expectedFamily, 'moveElements');
    assertCompatibleTrackFamilies(sourceTrack, targetTrack, 'moveElements');
    const clip = getClip(sourceTrack, move.clipId);
    assertClipRange(move.newStartUs, clip.durationUs, 'moveElements');
    return { move, clip };
  });

  const clipsByTrack = new Map(
    composition.tracks.map((track) => [
      track.id,
      [...track.clips.filter((clip) => !movedIds.has(clip.id))],
    ]),
  );
  for (const { move, clip } of prepared) {
    const targetClips = clipsByTrack.get(move.targetTrackId);
    if (targetClips === undefined) {
      throw new CommandError(
        'COMMAND_VALIDATION_UNKNOWN_TARGET',
        `unknown track "${move.targetTrackId}" in composition "${payload.compositionId}"`,
      );
    }
    targetClips.push({ ...clip, startUs: move.newStartUs });
  }
  for (const [trackId, clips] of clipsByTrack) {
    const sorted = [...clips].sort(
      (left, right) => left.startUs - right.startUs || left.id.localeCompare(right.id),
    );
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1]!;
      const current = sorted[index]!;
      if (current.startUs < previous.startUs + previous.durationUs) {
        throw new CommandError(
          'COMMAND_VALIDATION_OVERLAP',
          `moveElements: clip "${current.id}" overlaps "${previous.id}" on track "${trackId}"`,
        );
      }
    }
    clipsByTrack.set(trackId, sorted);
  }

  const tracks = composition.tracks.map((track) => ({
    ...track,
    clips: clipsByTrack.get(track.id) ?? track.clips,
  }));
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...composition, tracks },
      },
    },
    inverse: {
      type: 'timeline.moveElements',
      payload: {
        compositionId: payload.compositionId,
        moves: prepared.map(({ move, clip }) => ({
          compositionId: payload.compositionId,
          sourceTrackId: move.targetTrackId,
          targetTrackId: move.sourceTrackId,
          clipId: clip.id,
          newStartUs: clip.startUs,
        })),
      },
    },
  };
}

function assertCompatibleTrackFamilies(source: Track, target: Track, operation: string): void {
  if (
    source.family !== undefined &&
    target.family !== undefined &&
    source.family !== target.family
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_INCOMPATIBLE_TRACK',
      `${operation}: cannot move a ${source.family} element to a ${target.family} track`,
    );
  }
}

function assertExpectedFamily(
  track: Track,
  expectedFamily: TimelineTrackFamily | undefined,
  operation: string,
): void {
  if (
    expectedFamily !== undefined &&
    track.family !== undefined &&
    track.family !== expectedFamily
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_INCOMPATIBLE_TRACK',
      `${operation}: expected a ${expectedFamily} track, got ${track.family}`,
    );
  }
}

function applyAuthoredRangeEdit(
  project: SpikeProject,
  command: Extract<
    SpikeCommand,
    { readonly type: 'timeline.trimClipStart' | 'timeline.trimClipEnd' | 'timeline.splitClip' }
  >,
  assets?: TrimMediaAssets,
  authority?: TrimSourceAuthority,
): ApplyResult | undefined {
  const target = command.payload;
  const track = getTrack(project, target);
  const clip = getClip(track, target.clipId);
  if (clip.kind !== 'video' || clip.speedCurve === undefined) return;
  const metadata = clip.speedCurve;
  const { placement, sourceFrameRate, audioSampleRate } = metadata;
  const endUs = rangeEndUs(clip);
  const buildClip = (part: SpeedCurvePlacement, startUs: number): VideoClip => {
    const edit = resolveSpeedCurveEdit(part, {
      ...(sourceFrameRate === undefined ? {} : { sourceFrameRate }),
      ...(audioSampleRate === undefined ? {} : { audioSampleRate }),
    });
    if (!edit.ok) {
      throw new CommandError('COMMAND_VALIDATION_SOURCE_BOUNDARY', edit.reason);
    }
    return {
      ...clip,
      startUs,
      durationUs: edit.placement.durationUs,
      sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: edit.remap,
      speedCurve: {
        ...metadata,
        placement: edit.placement,
        effectiveSpeedScale: edit.effectiveSpeedScale,
      },
    };
  };

  if (command.type === 'timeline.splitClip') {
    const { atUs, newClipId } = command.payload;
    if (!Number.isSafeInteger(atUs) || atUs <= clip.startUs || atUs >= endUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_RANGE',
        'splitClip: split must be inside the clip',
      );
    }
    if (!isBoundedText(newClipId) || track.clips.some((item) => item.id === newClipId)) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        'splitClip: invalid or duplicate new clip id',
      );
    }
    if (endUs > project.compositions[target.compositionId]!.durationUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_RANGE',
        'splitClip: exceeds the composition duration',
      );
    }
    const [leftPart, rightPart] = splitSpeedCurve(placement, atUs - clip.startUs);
    const left = buildClip(leftPart, clip.startUs);
    const { linkIdentity: _originalLinkIdentity, ...right } = buildClip(rightPart, atUs);
    // Validate the same target, source identity, track lock and neighbor
    // bounds as a retime. Both new ranges stay inside the original interval.
    applyRetimeClip(project, { ...target, before: clip, after: left }, assets, authority);
    const nextClips = track.clips.flatMap((item) =>
      item.id === clip.id ? [left, { ...right, id: newClipId }] : [item],
    );
    return {
      project: withTrackClips(project, target, nextClips, true),
      inverse: {
        type: 'timeline.restoreTrackClips',
        payload: {
          compositionId: target.compositionId,
          trackId: target.trackId,
          clips: structuredClone(track.clips),
          expectedClips: structuredClone(nextClips),
        },
      },
    };
  }

  const start =
    command.type === 'timeline.trimClipStart' ? command.payload.newStartUs : clip.startUs;
  const end = command.type === 'timeline.trimClipEnd' ? command.payload.newEndUs : endUs;
  if (start === clip.startUs && end === endUs) return { project, inverse: command };
  assertClipRange(start, end - start, command.type);
  let retained: SpeedCurvePlacement;
  try {
    retained = trimSpeedCurve(placement, start - clip.startUs, end - clip.startUs);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new CommandError('COMMAND_VALIDATION_SOURCE_BOUNDARY', error.message);
  }
  return applyRetimeClip(
    project,
    { ...target, before: clip, after: buildClip(retained, start) },
    assets,
    authority,
  );
}

function assertNoDirectTimeRemap(clip: Clip, operation: string): void {
  if (clip.kind === 'video' && clip.timeRemap !== undefined && clip.speedCurve === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `${operation}: clips with a direct TimeRemapV2 without an authored speed curve cannot be split, trimmed, or frozen`,
    );
  }
}

function applyTrimClipStart(project: SpikeProject, payload: TrimClipStartPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  const endUs = rangeEndUs({ startUs: clip.startUs, durationUs: clip.durationUs });
  const deltaUs = payload.newStartUs - clip.startUs;
  if (deltaUs !== 0) assertNoDirectTimeRemap(clip, 'trimClipStart');
  assertClipRange(payload.newStartUs, endUs - payload.newStartUs, 'trimClipStart');
  assertNoOverlap(track, payload.newStartUs, endUs - payload.newStartUs, clip.id, 'trimClipStart');
  const trimmed: Clip = {
    ...shiftSourceForStartTrim(clip, deltaUs),
    startUs: payload.newStartUs,
    durationUs: endUs - payload.newStartUs,
  };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== clip.id),
      trimmed,
    ]),
    inverse: {
      type: 'timeline.trimClipStart',
      payload: { ...payload, newStartUs: clip.startUs },
    },
  };
}

function applyTrimClipEnd(project: SpikeProject, payload: TrimClipEndPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (payload.newEndUs !== rangeEndUs(clip)) assertNoDirectTimeRemap(clip, 'trimClipEnd');
  assertClipRange(clip.startUs, payload.newEndUs - clip.startUs, 'trimClipEnd');
  assertNoOverlap(track, clip.startUs, payload.newEndUs - clip.startUs, clip.id, 'trimClipEnd');
  const trimmed: Clip = { ...clip, durationUs: payload.newEndUs - clip.startUs };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== clip.id),
      trimmed,
    ]),
    inverse: {
      type: 'timeline.trimClipEnd',
      payload: {
        ...payload,
        newEndUs: rangeEndUs({ startUs: clip.startUs, durationUs: clip.durationUs }),
      },
    },
  };
}

function applySplitClip(project: SpikeProject, payload: SplitClipPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  const endUs = rangeEndUs({ startUs: clip.startUs, durationUs: clip.durationUs });
  if (!(payload.atUs > clip.startUs && payload.atUs < endUs)) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      `splitClip: atUs ${payload.atUs} must be strictly inside [${clip.startUs}, ${endUs})`,
    );
  }
  if (track.clips.some((c) => c.id === payload.newClipId)) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `splitClip: new clip id "${payload.newClipId}" already exists`,
    );
  }
  assertNoDirectTimeRemap(clip, 'splitClip');
  const localUs = payload.atUs - clip.startUs;
  const first: Clip = { ...clip, durationUs: localUs };
  const { linkIdentity: _originalLinkIdentity, ...secondBase } = shiftSourceForStartTrim(
    clip,
    localUs,
  );
  const second: Clip = {
    ...secondBase,
    id: payload.newClipId,
    startUs: payload.atUs,
    durationUs: endUs - payload.atUs,
  };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== clip.id),
      first,
      second,
    ]),
    inverse: {
      type: 'timeline.joinClips',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        firstClipId: clip.id,
        secondClipId: payload.newClipId,
      },
    },
  };
}

function applyJoinClips(project: SpikeProject, payload: JoinClipsPayload): ApplyResult {
  const track = getTrack(project, payload);
  const first = getClip(track, payload.firstClipId);
  const second = getClip(track, payload.secondClipId);
  const firstEnd = rangeEndUs({ startUs: first.startUs, durationUs: first.durationUs });
  if (firstEnd !== second.startUs) {
    throw new CommandError(
      'COMMAND_VALIDATION_NOT_ADJACENT',
      `joinClips: "${payload.firstClipId}" ends at ${firstEnd} but "${payload.secondClipId}" starts at ${second.startUs}`,
    );
  }
  if (!sourceContinuous(first, second)) {
    throw new CommandError(
      'COMMAND_VALIDATION_NOT_ADJACENT',
      `joinClips: clips are adjacent on the timeline but not continuous in their source`,
    );
  }
  const joined: Clip = { ...first, durationUs: first.durationUs + second.durationUs };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== first.id && c.id !== second.id),
      joined,
    ]),
    inverse: {
      type: 'timeline.splitClip',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: first.id,
        atUs: second.startUs,
        newClipId: second.id,
      },
    },
  };
}

function sourceContinuous(first: Clip, second: Clip): boolean {
  if (first.kind === 'video' && second.kind === 'video') {
    const a = first as VideoClip;
    const b = second as VideoClip;
    return (
      a.assetId === b.assetId &&
      normalizePlaybackRate(a.playbackRate) === normalizePlaybackRate(b.playbackRate) &&
      a.reversed === b.reversed &&
      b.sourceInUs === a.sourceInUs + sourceAdvanceUs(a)
    );
  }
  if (first.kind === 'composition' && second.kind === 'composition') {
    return (
      first.compositionId === second.compositionId &&
      second.childOffsetUs === first.childOffsetUs + first.durationUs
    );
  }
  return false;
}

function applyDuplicateClip(project: SpikeProject, payload: DuplicateClipPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind === 'composition') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'duplicateClip: duplicate a nested composition only after creating an independent copy',
    );
  }
  if (track.clips.some((c) => c.id === payload.newClipId)) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `duplicateClip: new clip id "${payload.newClipId}" already exists`,
    );
  }
  const newStartUs = payload.newStartUs ?? clip.startUs + clip.durationUs;
  assertClipRange(newStartUs, clip.durationUs, 'duplicateClip');
  assertNoOverlap(track, newStartUs, clip.durationUs, undefined, 'duplicateClip');
  const { linkIdentity: _originalLinkIdentity, ...clipBase } = clip;
  const clone: Clip = { ...clipBase, id: payload.newClipId, startUs: newStartUs };
  return {
    project: withTrackClips(project, payload, [...track.clips, clone]),
    inverse: {
      type: 'timeline.removeClip',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: payload.newClipId,
      },
    },
  };
}

function applySetClipRate(project: SpikeProject, payload: SetClipRatePayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind !== 'video') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `setClipRate: only video clips support playback rate (got "${clip.kind}")`,
    );
  }
  if (!isValidPlaybackRate(payload.playbackRate) || payload.playbackRate === 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      `setClipRate: playbackRate must be in [0.1, 8] (use freezeFrame for rate 0)`,
    );
  }
  const oldRate = normalizePlaybackRate(clip.playbackRate);
  if (oldRate === payload.playbackRate) {
    return {
      project,
      inverse: { type: 'timeline.setClipRate', payload },
    };
  }
  assertNoDirectTimeRemap(clip, 'setClipRate');
  const preserve = payload.preserveSourceRange !== false;
  let durationUs = clip.durationUs;
  if (preserve) {
    if (oldRate === 0) {
      throw new CommandError(
        'COMMAND_VALIDATION_RANGE',
        'setClipRate: cannot preserve source range when leaving a freeze clip',
      );
    }
    // Round down (with a hair of float slack), never up: a 2x then 1x round trip on an odd length used to grow the clip
    // by 1 us and then overlap the next clip it touched.
    durationUs = Math.max(1, Math.floor(clip.durationUs * (oldRate / payload.playbackRate) + 1e-6));
  }
  assertClipRange(clip.startUs, durationUs, 'setClipRate');
  assertNoOverlap(track, clip.startUs, durationUs, clip.id, 'setClipRate');
  const updated = withPlaybackRate({ ...clip, durationUs }, payload.playbackRate);
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((c) => c.id !== clip.id),
      updated,
    ]),
    inverse: {
      type: 'timeline.setClipRate',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: clip.id,
        playbackRate: oldRate === 0 ? 1 : oldRate,
        preserveSourceRange: preserve,
      },
    },
  };
}

function applySetClipAsset(
  project: SpikeProject,
  payload: SetClipAssetPayload,
  assets?: TrimMediaAssets,
  readAuthority?: TrimSourceAuthority,
): ApplyResult {
  if (payload.assetId.length === 0 || payload.assetId.length > 256)
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'setClipAsset: assetId must be 1-256 characters',
    );
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind !== 'video') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `setClipAsset: only video clips reference an asset (got "${clip.kind}")`,
    );
  }
  if (clip.assetId === payload.assetId)
    return { project, inverse: { type: 'timeline.setClipAsset', payload } };
  const speed = clip.speedCurve;
  const replacement = payload.curveReplacement;
  const reconciliation = payload.curveReconciliation;
  if (replacement !== undefined && reconciliation !== undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'setClipAsset: curveReplacement and curveReconciliation are mutually exclusive',
    );
  }
  if (reconciliation !== undefined) {
    if (
      track.locked === true ||
      payload.compositionId !== project.rootCompositionId ||
      project.linkGroups?.some(
        (group) => group.compositionId === payload.compositionId && group.clipIds.includes(clip.id),
      ) ||
      !sameClipState(clip, reconciliation.before) ||
      reconciliation.after.id !== clip.id ||
      reconciliation.after.assetId !== payload.assetId ||
      isUnresolvedImportAssetId(payload.assetId) ||
      readAuthority?.(payload, clip) === 'unverified'
    ) {
      throw new CommandError(
        'COMMAND_VALIDATION_SOURCE_BOUNDARY',
        'setClipAsset: curve reconciliation requires a matching standalone unlocked root clip.',
      );
    }
    const after = structuredClone(reconciliation.after);
    assertClipRange(after.startUs, after.durationUs, 'setClipAsset');
    const endUs = rangeEndUs(after);
    if (endUs > project.compositions[payload.compositionId]!.durationUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_RANGE',
        'setClipAsset: reconciled clip exceeds composition duration',
      );
    }
    assertNoOverlap(track, after.startUs, after.durationUs, clip.id, 'setClipAsset');
    const asset = assets?.[payload.assetId];
    if (reconciliation.mode === 'recompile') {
      const nextCurve = after.speedCurve;
      if (
        !nextCurve ||
        (assets !== undefined &&
          (!asset ||
            asset.id !== payload.assetId ||
            asset.kind !== nextCurve.kind ||
            asset.originalIdentity !== undefined ||
            asset.sha256 !== nextCurve.sha256 ||
            asset.bytes !== nextCurve.bytes ||
            asset.descriptor?.durationUs !== nextCurve.placement.source.mediaDurationUs))
      ) {
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          'setClipAsset: recompiled curve does not match verified replacement asset.',
        );
      }
    } else if (reconciliation.mode === 'invalidate') {
      if (after.speedCurve !== undefined) {
        throw new CommandError(
          'COMMAND_VALIDATION_RESULT_INVALID',
          'setClipAsset: curve invalidation must clear speedCurve metadata.',
        );
      }
      if (
        asset !== undefined &&
        asset.kind !== 'image' &&
        asset.descriptor?.durationUs !== undefined
      ) {
        const first = sourceTimeAtVideoClipTime(after, after.startUs);
        const last = sourceTimeAtVideoClipTime(after, rangeEndUs(after) - 1);
        if (Math.min(first, last) < 0 || Math.max(first, last) >= asset.descriptor.durationUs) {
          throw new CommandError(
            'COMMAND_VALIDATION_SOURCE_BOUNDARY',
            'setClipAsset: invalidated clip timing exceeds replacement media bounds.',
          );
        }
      }
    }
    const composition = project.compositions[payload.compositionId]!;
    return {
      project: {
        ...project,
        compositions: {
          ...project.compositions,
          [payload.compositionId]: {
            ...composition,
            tracks: composition.tracks.map((current) =>
              current.id === track.id
                ? {
                    ...current,
                    clips: track.clips.map((entry) => (entry.id === clip.id ? after : entry)),
                  }
                : current,
            ),
          },
        },
      },
      inverse: {
        type: 'timeline.setClipAsset',
        payload: {
          compositionId: payload.compositionId,
          trackId: payload.trackId,
          clipId: clip.id,
          assetId: clip.assetId,
          curveReconciliation: {
            before: structuredClone(after),
            mode: 'restore',
            after: structuredClone(clip),
          },
        },
      },
    };
  }
  if (speed !== undefined || replacement !== undefined) {
    const asset = assets?.[payload.assetId];
    if (
      !speed ||
      !replacement ||
      speed.kind !== 'video' ||
      speed.pitchMode !== 'follow-rate' ||
      !sameClipState(clip, replacement.before) ||
      track.locked === true ||
      payload.compositionId !== project.rootCompositionId ||
      project.linkGroups?.some(
        (group) => group.compositionId === payload.compositionId && group.clipIds.includes(clip.id),
      ) ||
      !/^[a-f0-9]{64}$/u.test(replacement.sha256) ||
      !Number.isSafeInteger(replacement.bytes) ||
      replacement.bytes < 1 ||
      isUnresolvedImportAssetId(payload.assetId) ||
      readAuthority?.(payload, clip) === 'unverified' ||
      (assets !== undefined &&
        (!asset ||
          asset.id !== payload.assetId ||
          asset.kind !== speed.kind ||
          asset.originalIdentity !== undefined ||
          asset.sha256 !== replacement.sha256 ||
          asset.bytes !== replacement.bytes ||
          asset.descriptor?.durationUs !== speed.placement.source.mediaDurationUs))
    )
      throw new CommandError(
        'COMMAND_VALIDATION_SOURCE_BOUNDARY',
        'The authored curve requires a standalone clip and verified equivalent original media.',
      );
  }
  const updated = {
    ...clip,
    assetId: payload.assetId,
    ...(speed && replacement
      ? {
          speedCurve: {
            ...speed,
            assetId: payload.assetId,
            sha256: replacement.sha256,
            bytes: replacement.bytes,
          },
        }
      : {}),
  };
  const composition = project.compositions[payload.compositionId]!;
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: {
          ...composition,
          tracks: composition.tracks.map((current) =>
            current.id === track.id
              ? {
                  ...current,
                  clips: track.clips.map((entry) => (entry.id === clip.id ? updated : entry)),
                }
              : current,
          ),
        },
      },
    },
    inverse: {
      type: 'timeline.setClipAsset',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: clip.id,
        assetId: clip.assetId,
        ...(speed && replacement
          ? {
              curveReplacement: { before: updated, sha256: speed.sha256, bytes: speed.bytes },
            }
          : {}),
      },
    },
  };
}

function applyFreezeFrame(project: SpikeProject, payload: FreezeFramePayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind !== 'video') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `freezeFrame: only video clips can freeze (got "${clip.kind}")`,
    );
  }
  const endUs = rangeEndUs({ startUs: clip.startUs, durationUs: clip.durationUs });
  if (!(payload.atUs > clip.startUs && payload.atUs < endUs)) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      `freezeFrame: atUs ${payload.atUs} must be strictly inside [${clip.startUs}, ${endUs})`,
    );
  }
  if (!(payload.holdUs > 0)) {
    throw new CommandError('COMMAND_VALIDATION_RANGE', 'freezeFrame: holdUs must be positive');
  }
  for (const id of [payload.freezeClipId, payload.rightClipId]) {
    if (track.clips.some((c) => c.id === id) || id === clip.id) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        `freezeFrame: clip id "${id}" already exists`,
      );
    }
  }
  assertNoDirectTimeRemap(clip, 'freezeFrame');
  const previousClips = track.clips;
  const localUs = payload.atUs - clip.startUs;
  const rate = normalizePlaybackRate(clip.playbackRate);
  const sourceAtCut =
    clip.sourceInUs + Math.round(localUs * rate) * (clip.reversed === true ? -1 : 1);
  const left: VideoClip = { ...clip, durationUs: localUs };
  const freeze: VideoClip = withPlaybackRate(
    {
      kind: 'video',
      id: payload.freezeClipId,
      startUs: payload.atUs,
      durationUs: payload.holdUs,
      assetId: clip.assetId,
      sourceInUs: sourceAtCut,
      playbackRate: 0,
    },
    0,
  );
  const { linkIdentity: _originalLinkIdentity, ...rightBase } = clip;
  const right: VideoClip = {
    ...rightBase,
    id: payload.rightClipId,
    startUs: payload.atUs + payload.holdUs,
    durationUs: endUs - payload.atUs,
    sourceInUs: sourceAtCut,
  };
  const others = track.clips
    .filter((c) => c.id !== clip.id)
    .map((c) => (c.startUs >= payload.atUs ? { ...c, startUs: c.startUs + payload.holdUs } : c));
  const nextClips = [...others, left, freeze, right];
  for (const item of nextClips) {
    assertClipRange(item.startUs, item.durationUs, 'freezeFrame');
  }
  // Overlap check across the rebuilt list.
  const sorted = [...nextClips].sort((a, b) => a.startUs - b.startUs);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (cur.startUs < prev.startUs + prev.durationUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_OVERLAP',
        `freezeFrame: result overlaps at "${cur.id}"`,
      );
    }
  }
  return {
    project: withTrackClips(project, payload, nextClips),
    inverse: {
      type: 'timeline.restoreTrackClips',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clips: previousClips,
      },
    },
  };
}

function applySlipClip(
  project: SpikeProject,
  payload: SlipClipPayload,
  assets?: TrimMediaAssets,
  readAuthority?: TrimSourceAuthority,
): ApplyResult {
  const { compositionId, trackId, clipId, before, newSourceInUs, source } = payload;
  const track = getTrack(project, payload);
  const clip = getClip(track, clipId);
  if (!sameClipState(clip, before))
    throw new CommandError('COMMAND_CONFLICT_STALE_TARGET', 'slipClip: the target clip changed');
  if (track.locked === true)
    throw new CommandError('COMMAND_VALIDATION_TRACK_LOCKED', 'slipClip: track is locked');
  if (
    project.linkGroups?.some(
      (group) => group.compositionId === compositionId && group.clipIds.includes(clipId),
    )
  )
    throw new CommandError(
      'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE',
      'slipClip: linked clip requires an atomic linked edit',
    );
  const oldSourceInUs = clip.kind === 'video' ? clip.sourceInUs : clip.childOffsetUs;
  const endUs = newSourceInUs + clip.durationUs;
  if (
    !isNonNegativeSafeInteger(newSourceInUs) ||
    !Number.isSafeInteger(endUs) ||
    (payload.omitUniversalSourceIn !== undefined &&
      (payload.omitUniversalSourceIn !== true || newSourceInUs !== 0))
  )
    throw new CommandError('COMMAND_VALIDATION_RANGE', 'slipClip: invalid source range');
  if (newSourceInUs === oldSourceInUs)
    throw new CommandError('COMMAND_VALIDATION_NO_CHANGE', 'The clip source is unchanged.');
  const outsideSource = () =>
    new CommandError(
      'COMMAND_VALIDATION_SOURCE_BOUNDARY',
      'slipClip: the new source window requires verified available media',
    );
  if (clip.kind === 'composition') {
    const child = project.compositions[clip.compositionId];
    if (
      !child ||
      source !== undefined ||
      Math.max(endUs, clip.childOffsetUs + clip.durationUs) > child.durationUs
    )
      throw outsideSource();
  } else {
    if (
      (clip.playbackRate ?? 1) !== 1 ||
      clip.reversed === true ||
      clip.timeRemap !== undefined ||
      clip.speedCurve !== undefined
    )
      throw new CommandError(
        'COMMAND_VALIDATION_UNSUPPORTED',
        'slipClip: source edits require forward normal-speed video or audio',
      );
    if (readAuthority?.(payload, clip) === 'unverified' || isUnresolvedImportAssetId(clip.assetId))
      throw outsideSource();
    if (
      source === undefined ||
      !Number.isSafeInteger(source.durationUs) ||
      Math.max(endUs, clip.sourceInUs + clip.durationUs) > source.durationUs ||
      (assets !== undefined && !matchesSlipAsset(clip, source, assets[clip.assetId]))
    )
      throw outsideSource();
  }
  const after =
    clip.kind === 'video'
      ? { ...clip, sourceInUs: newSourceInUs }
      : { ...clip, childOffsetUs: newSourceInUs };
  return {
    project: withTrackClips(
      project,
      payload,
      track.clips.map((item) => (item === clip ? after : item)),
      true,
    ),
    inverse: {
      type: 'timeline.slipClip',
      payload: {
        compositionId,
        trackId,
        clipId,
        before: structuredClone(after),
        newSourceInUs: oldSourceInUs,
        ...(source === undefined ? {} : { source }),
      },
    },
  };
}

const RETIMED_CLIP_FIELDS = new Set([
  'startUs',
  'durationUs',
  'sourceInUs',
  'playbackRate',
  'reversed',
  'timeRemap',
  'speedCurve',
]);

function applyRetimeClip(
  project: SpikeProject,
  payload: RetimeClipPayload,
  assets?: TrimMediaAssets,
  readAuthority?: TrimSourceAuthority,
): ApplyResult {
  const { compositionId, clipId, before, after } = payload;
  if (!isVideoClipSnapshot(before) || !isVideoClipSnapshot(after)) {
    throw new CommandError('COMMAND_VALIDATION_RANGE', 'retimeClip: invalid clip timing snapshot');
  }
  const track = getTrack(project, payload);
  const clip = getClip(track, clipId);
  if (!sameClipState(clip, before) || clip.kind !== 'video') {
    throw new CommandError('COMMAND_CONFLICT_STALE_TARGET', 'retimeClip: the target clip changed');
  }
  if (compositionId !== project.rootCompositionId) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'retimeClip: nested composition occurrences require separate authority',
    );
  }
  if (track.locked === true) {
    throw new CommandError('COMMAND_VALIDATION_TRACK_LOCKED', 'retimeClip: track is locked');
  }
  if (
    project.linkGroups?.some(
      (group) => group.compositionId === compositionId && group.clipIds.includes(clipId),
    )
  ) {
    throw new CommandError(
      'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE',
      'retimeClip: linked clip requires an atomic linked edit',
    );
  }

  const otherFields = (snapshot: VideoClip) =>
    Object.fromEntries(
      Object.entries(snapshot).filter(([field]) => !RETIMED_CLIP_FIELDS.has(field)),
    );
  const authored = after.speedCurve ?? clip.speedCurve;
  if (!sameClipState(otherFields(clip), otherFields(after)) || !authored) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'retimeClip: only authored timing on the same clip and asset can change',
    );
  }
  const asset = assets?.[clip.assetId];
  const reconciling = payload.reconcileStaleSource === true;
  const restoringStale = reconciling && payload.restoreStaleSnapshot === true;
  if (restoringStale) {
    // Undo of a corrective stale-source edit restores the exact pre-reconciliation snapshot.
  } else if (reconciling) {
    if (
      readAuthority?.(payload, clip) === 'unverified' ||
      isUnresolvedImportAssetId(clip.assetId)
    ) {
      throw new CommandError(
        'COMMAND_VALIDATION_SOURCE_BOUNDARY',
        'retimeClip: the verified source changed',
      );
    }
    if (after.speedCurve !== undefined) {
      const nextCurve = after.speedCurve;
      if (
        assets !== undefined &&
        (!asset ||
          asset.id !== clip.assetId ||
          asset.originalIdentity !== undefined ||
          asset.kind !== nextCurve.kind ||
          asset.sha256 !== nextCurve.sha256 ||
          asset.bytes !== nextCurve.bytes ||
          asset.descriptor?.durationUs !== nextCurve.placement?.source?.mediaDurationUs)
      ) {
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          'retimeClip: recompiled curve does not match the current verified asset',
        );
      }
    }
  } else if (
    readAuthority?.(payload, clip) === 'unverified' ||
    isUnresolvedImportAssetId(clip.assetId) ||
    (assets !== undefined &&
      (!asset ||
        asset.id !== clip.assetId ||
        asset.originalIdentity !== undefined ||
        asset.kind !== authored.kind ||
        asset.sha256 !== authored.sha256 ||
        asset.bytes !== authored.bytes ||
        asset.descriptor?.durationUs !== authored.placement?.source?.mediaDurationUs)) ||
    (clip.speedCurve !== undefined &&
      after.speedCurve !== undefined &&
      (clip.speedCurve.sha256 !== after.speedCurve.sha256 ||
        clip.speedCurve.bytes !== after.speedCurve.bytes ||
        clip.speedCurve.kind !== after.speedCurve.kind ||
        clip.speedCurve.placement.source.mediaDurationUs !==
          after.speedCurve.placement?.source?.mediaDurationUs))
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_SOURCE_BOUNDARY',
      'retimeClip: the verified source changed',
    );
  }

  assertClipRange(after.startUs, after.durationUs, 'retimeClip');
  const endUs = rangeEndUs(after);
  if (endUs > project.compositions[compositionId]!.durationUs) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'retimeClip: exceeds the composition duration',
    );
  }
  const oldEndUs = rangeEndUs(clip);
  const outsideGap = track.clips.some((neighbor) => {
    if (neighbor.id === clip.id) return false;
    if (rangeEndUs(neighbor) <= clip.startUs) return rangeEndUs(neighbor) > after.startUs;
    if (neighbor.startUs >= oldEndUs) return neighbor.startUs < endUs;
    return true;
  });
  if (outsideGap) {
    throw new CommandError(
      'COMMAND_VALIDATION_OVERLAP',
      'retimeClip: would cross a neighboring clip',
    );
  }

  // On first authoring or its inverse, the legacy snapshot must also fit the
  // authored side’s verified source. A valid legacy map is monotone, so its
  // two playable samples at the interval ends bound all intermediate samples.
  const legacy =
    after.speedCurve === undefined ? after : clip.speedCurve === undefined ? clip : undefined;
  if (legacy !== undefined && !restoringStale) {
    if (
      legacy.timeRemap !== undefined &&
      validateTimeRemap(legacy.timeRemap, legacy.durationUs).length
    ) {
      throw new CommandError('COMMAND_VALIDATION_RANGE', 'retimeClip: invalid legacy mapping');
    }
    const sourceDurationUs =
      reconciling && after.speedCurve === undefined
        ? asset?.kind === 'image'
          ? undefined
          : asset?.descriptor?.durationUs
        : authored.placement?.source?.mediaDurationUs;
    if (sourceDurationUs !== undefined || !reconciling) {
      const first = sourceTimeAtVideoClipTime(legacy, legacy.startUs);
      const last = sourceTimeAtVideoClipTime(legacy, rangeEndUs(legacy) - 1);
      if (
        typeof sourceDurationUs !== 'number' ||
        !Number.isSafeInteger(sourceDurationUs) ||
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        Math.min(first, last) < 0 ||
        Math.max(first, last) >= sourceDurationUs
      ) {
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          'retimeClip: legacy timing exceeds the verified source',
        );
      }
    }
  }

  if (sameClipState(clip, after)) {
    return { project, inverse: { type: 'timeline.retimeClip', payload } };
  }
  const replacement = structuredClone(after);
  // Preserve the imported clip order for exact undo.
  return {
    project: withTrackClips(
      project,
      payload,
      track.clips.map((item) => (item.id === clipId ? replacement : item)),
      true,
    ),
    inverse: {
      type: 'timeline.retimeClip',
      payload: {
        compositionId,
        trackId: track.id,
        clipId,
        before: structuredClone(replacement),
        after: structuredClone(clip),
        ...(reconciling ? { reconcileStaleSource: true as const } : {}),
        ...(reconciling && !restoringStale ? { restoreStaleSnapshot: true as const } : {}),
      },
    },
  };
}

function applySetTimeRemap(project: SpikeProject, payload: SetTimeRemapPayload): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind !== 'video') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `setTimeRemap: only video clips support source-time remapping (got "${clip.kind}")`,
    );
  }
  if (payload.timeRemap !== undefined) {
    const errors = validateTimeRemap(payload.timeRemap, clip.durationUs);
    if (errors.length > 0) {
      throw new CommandError('COMMAND_VALIDATION_RANGE', `setTimeRemap: ${errors[0]}`);
    }
  }
  const previous = clip.timeRemap;
  const updated: VideoClip =
    payload.timeRemap === undefined
      ? (() => {
          const restored = { ...clip };
          Reflect.deleteProperty(restored, 'timeRemap');
          return restored;
        })()
      : { ...clip, timeRemap: payload.timeRemap };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((item) => item.id !== clip.id),
      updated,
    ]),
    inverse: {
      type: 'timeline.setTimeRemap',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipId: clip.id,
        ...(previous === undefined ? {} : { timeRemap: previous }),
      },
    },
  };
}

function applyToggleClipReverse(
  project: SpikeProject,
  payload: ToggleClipReversePayload,
): ApplyResult {
  const track = getTrack(project, payload);
  const clip = getClip(track, payload.clipId);
  if (clip.kind !== 'video') {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `toggleClipReverse: only video clips support reverse (got "${clip.kind}")`,
    );
  }
  const rate = normalizePlaybackRate(clip.playbackRate);
  if (rate === 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'toggleClipReverse: a frozen clip has no playback direction',
    );
  }
  const sourceSpanUs = Math.max(0, Math.round((clip.durationUs - 1) * rate));
  const sourceInUs =
    clip.reversed === true ? clip.sourceInUs - sourceSpanUs : clip.sourceInUs + sourceSpanUs;
  if (sourceInUs < 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_SOURCE_UNDERFLOW',
      `toggleClipReverse: reversing "${clip.id}" would read before source time 0`,
    );
  }
  const updated: VideoClip =
    clip.reversed === true
      ? (() => {
          const forward = { ...clip };
          Reflect.deleteProperty(forward, 'reversed');
          return { ...forward, sourceInUs };
        })()
      : { ...clip, sourceInUs, reversed: true };
  return {
    project: withTrackClips(project, payload, [
      ...track.clips.filter((item) => item.id !== clip.id),
      updated,
    ]),
    inverse: { type: 'timeline.toggleClipReverse', payload },
  };
}

function assertCompoundSelection(track: Track, payload: CreateCompoundPayload): readonly Clip[] {
  const uniqueClipIds = [...new Set(payload.clipIds)];
  if (uniqueClipIds.length < 2 || uniqueClipIds.length !== payload.clipIds.length) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_SELECTION',
      'createCompound: select two or more distinct clips',
    );
  }
  const selected = uniqueClipIds.map((clipId) => getClip(track, clipId));
  const sortedTrack = [...track.clips].sort((a, b) => a.startUs - b.startUs);
  const selectedIds = new Set(uniqueClipIds);
  const selectedIndexes = sortedTrack
    .map((clip, index) => (selectedIds.has(clip.id) ? index : -1))
    .filter((index) => index >= 0);
  const firstIndex = selectedIndexes[0];
  if (
    firstIndex === undefined ||
    selectedIndexes.length !== uniqueClipIds.length ||
    selectedIndexes.some((index, offset) => index !== firstIndex + offset)
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_NON_CONTIGUOUS',
      'createCompound: selected clips must be contiguous on one track',
    );
  }
  return selected.sort((a, b) => a.startUs - b.startUs);
}

function assertClipListHasNoOverlap(clips: readonly Clip[], context: string): void {
  const sorted = [...clips].sort((a, b) => a.startUs - b.startUs);
  for (let index = 1; index < sorted.length; index++) {
    const previous = sorted[index - 1]!;
    const current = sorted[index]!;
    if (current.startUs < previous.startUs + previous.durationUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_OVERLAP',
        `${context}: "${current.id}" overlaps "${previous.id}"`,
      );
    }
  }
}

function compoundCompositionFromSelection(
  parent: Composition,
  sourceTrack: Track,
  selected: readonly Clip[],
  payload: CreateCompoundPayload,
): { readonly composition: Composition; readonly compoundClip: Clip } {
  const startUs = selected[0]!.startUs;
  const endUs = Math.max(...selected.map((clip) => clip.startUs + clip.durationUs));
  const durationUs = endUs - startUs;
  assertClipRange(startUs, durationUs, 'createCompound');
  const composition: Composition = {
    id: payload.compoundCompositionId,
    name: payload.name?.trim() || `Merged ${selected.length} clips`,
    width: parent.width,
    height: parent.height,
    frameRate: parent.frameRate,
    durationUs,
    tracks: [
      {
        id: `${sourceTrack.id}__compound`,
        kind: 'video',
        order: 0,
        enabled: sourceTrack.enabled,
        clips: selected.map((clip) => ({ ...clip, startUs: clip.startUs - startUs })),
      },
    ],
  };
  return {
    composition,
    compoundClip: {
      id: payload.compoundClipId,
      kind: 'composition',
      startUs,
      durationUs,
      compositionId: payload.compoundCompositionId,
      childOffsetUs: 0,
    },
  };
}

function applyCreateCompound(project: SpikeProject, payload: CreateCompoundPayload): ApplyResult {
  const parent = project.compositions[payload.compositionId];
  if (parent === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${payload.compositionId}"`,
    );
  }
  const track = getTrack(project, payload);
  if (payload.compoundCompositionId === payload.compositionId) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_CYCLE',
      'createCompound: a composition cannot contain itself',
    );
  }
  if (project.compositions[payload.compoundCompositionId] !== undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `createCompound: composition id "${payload.compoundCompositionId}" already exists`,
    );
  }
  if (track.clips.some((clip) => clip.id === payload.compoundClipId)) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `createCompound: clip id "${payload.compoundClipId}" already exists on track "${track.id}"`,
    );
  }
  const selected = assertCompoundSelection(track, payload);
  const { composition: child, compoundClip } = compoundCompositionFromSelection(
    parent,
    track,
    selected,
    payload,
  );
  const selectedIds = new Set(selected.map((clip) => clip.id));
  const nextTrackClips = [...track.clips.filter((clip) => !selectedIds.has(clip.id)), compoundClip];
  assertClipListHasNoOverlap(nextTrackClips, 'createCompound');
  const nextProject = withTrackClips(project, payload, nextTrackClips);
  return {
    project: {
      ...nextProject,
      compositions: { ...nextProject.compositions, [child.id]: child },
    },
    inverse: {
      type: 'timeline.restoreCompound',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        compoundCompositionId: payload.compoundCompositionId,
        compoundClipId: payload.compoundClipId,
        clips: selected,
      },
    },
  };
}

function clipsMatchCompound(
  child: Composition,
  compoundClip: Extract<Clip, { readonly kind: 'composition' }>,
  originalClips: readonly Clip[],
): boolean {
  if (child.tracks.length !== 1 || child.durationUs !== compoundClip.durationUs) return false;
  const childClips = [...child.tracks[0]!.clips].sort((a, b) => a.startUs - b.startUs);
  const originals = [...originalClips].sort((a, b) => a.startUs - b.startUs);
  if (childClips.length !== originals.length) return false;
  return childClips.every((clip, index) => {
    const source = originals[index];
    if (source === undefined) return false;
    const expected = { ...source, startUs: source.startUs - compoundClip.startUs };
    return JSON.stringify(clip) === JSON.stringify(expected);
  });
}

function applyRestoreCompound(project: SpikeProject, payload: RestoreCompoundPayload): ApplyResult {
  const track = getTrack(project, payload);
  const compound = getClip(track, payload.compoundClipId);
  if (compound.kind !== 'composition' || compound.compositionId !== payload.compoundCompositionId) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_MISMATCH',
      `restoreCompound: "${payload.compoundClipId}" does not reference "${payload.compoundCompositionId}"`,
    );
  }
  if (payload.compoundCompositionId === project.rootCompositionId) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_MISMATCH',
      'restoreCompound: the root composition cannot be removed',
    );
  }
  const child = project.compositions[payload.compoundCompositionId];
  if (child === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `restoreCompound: child composition "${payload.compoundCompositionId}" is unavailable`,
    );
  }
  const references = Object.values(project.compositions).flatMap((composition) =>
    composition.tracks.flatMap((item) =>
      item.clips.filter(
        (clip) =>
          clip.kind === 'composition' && clip.compositionId === payload.compoundCompositionId,
      ),
    ),
  );
  if (references.length !== 1 || references[0]?.id !== compound.id) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_SHARED',
      'restoreCompound: the child composition is referenced by another clip',
    );
  }
  const restoredIds = new Set<string>();
  for (const clip of payload.clips) {
    if (restoredIds.has(clip.id)) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        `restoreCompound: duplicate clip id "${clip.id}"`,
      );
    }
    restoredIds.add(clip.id);
    assertClipRange(clip.startUs, clip.durationUs, 'restoreCompound');
  }
  if (payload.clips.length < 2 || !clipsMatchCompound(child, compound, payload.clips)) {
    throw new CommandError(
      'COMMAND_VALIDATION_COMPOUND_MISMATCH',
      'restoreCompound: the child timeline no longer matches the original merged clips',
    );
  }
  const remaining = track.clips.filter((clip) => clip.id !== compound.id);
  if (remaining.some((clip) => restoredIds.has(clip.id))) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      'restoreCompound: a restored clip id already exists on the parent track',
    );
  }
  const nextTrackClips = [...remaining, ...payload.clips];
  assertClipListHasNoOverlap(nextTrackClips, 'restoreCompound');
  const withRestoredTrack = withTrackClips(project, payload, nextTrackClips);
  const remainingCompositions = { ...withRestoredTrack.compositions };
  Reflect.deleteProperty(remainingCompositions, payload.compoundCompositionId);
  return {
    project: { ...withRestoredTrack, compositions: remainingCompositions },
    inverse: {
      type: 'timeline.createCompound',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clipIds: payload.clips.map((clip) => clip.id),
        compoundCompositionId: payload.compoundCompositionId,
        compoundClipId: payload.compoundClipId,
        name: child.name,
      },
    },
  };
}

function applyRestoreTrackClips(
  project: SpikeProject,
  payload: RestoreTrackClipsPayload,
): ApplyResult {
  const track = getTrack(project, payload);
  const previousClips = track.clips;
  if (payload.expectedClips !== undefined && !sameClipState(previousClips, payload.expectedClips)) {
    throw new CommandError(
      'COMMAND_CONFLICT_STALE_TARGET',
      'restoreTrackClips: the track clips changed',
    );
  }
  const exact = payload.expectedClips !== undefined;
  if (exact && track.locked === true) {
    throw new CommandError('COMMAND_VALIDATION_TRACK_LOCKED', 'restoreTrackClips: track is locked');
  }
  const ids = new Set<string>();
  for (const clip of payload.clips) {
    if (ids.has(clip.id)) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        `restoreTrackClips: duplicate clip id "${clip.id}"`,
      );
    }
    ids.add(clip.id);
    assertClipRange(clip.startUs, clip.durationUs, 'restoreTrackClips');
  }
  const sorted = [...payload.clips].sort((a, b) => a.startUs - b.startUs);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (cur.startUs < prev.startUs + prev.durationUs) {
      throw new CommandError(
        'COMMAND_VALIDATION_OVERLAP',
        `restoreTrackClips: overlaps at "${cur.id}"`,
      );
    }
  }
  return {
    project: withTrackClips(
      project,
      payload,
      exact ? structuredClone(payload.clips) : payload.clips,
      exact,
    ),
    inverse: {
      type: 'timeline.restoreTrackClips',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        clips: previousClips,
        ...(exact ? { expectedClips: structuredClone(payload.clips) } : {}),
      },
    },
  };
}

function applySetTrackEnabled(project: SpikeProject, payload: SetTrackEnabledPayload): ApplyResult {
  const track = getTrack(project, payload);
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((t) =>
    t.id === payload.trackId ? { ...t, enabled: payload.enabled } : t,
  );
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [payload.compositionId]: { ...comp, tracks } },
    },
    inverse: {
      type: 'property.setTrackEnabled',
      payload: { ...payload, enabled: track.enabled },
    },
  };
}

function validFrameRate(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNonNegativeSafeInteger(value.num) &&
    value.num > 0 &&
    isNonNegativeSafeInteger(value.den) &&
    value.den > 0 &&
    value.num / value.den < 1_000_000
  );
}

function isCanvasDimension(value: number): boolean {
  // Renderer and browser canvas limits vary, but 32K is a conservative durable
  // document bound. The UI may choose any common portrait, square, or wide ratio
  // inside it; commands never silently clamp a requested canvas.
  return Number.isSafeInteger(value) && value > 0 && value <= 32_768;
}

function applySetCompositionDimensions(
  project: SpikeProject,
  payload: SetCompositionDimensionsPayload,
): ApplyResult {
  const composition = project.compositions[payload.compositionId];
  if (composition === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${payload.compositionId}"`,
    );
  }
  if (!isCanvasDimension(payload.width) || !isCanvasDimension(payload.height)) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'setCompositionDimensions: width and height must be whole pixels in [1, 32768]',
    );
  }
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [composition.id]: { ...composition, width: payload.width, height: payload.height },
      },
    },
    inverse: {
      type: 'timeline.setCompositionDimensions',
      payload: {
        compositionId: payload.compositionId,
        width: composition.width,
        height: composition.height,
      },
    },
  };
}

function applyAddTrack(project: SpikeProject, payload: AddTrackPayload): ApplyResult {
  const comp = project.compositions[payload.compositionId];
  if (comp === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${payload.compositionId}"`,
    );
  }
  if (comp.tracks.some((track) => track.id === payload.track.id)) {
    throw new CommandError(
      'COMMAND_VALIDATION_DUPLICATE_ID',
      `track id "${payload.track.id}" already exists`,
    );
  }
  if (payload.track.clips.length > 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'addTrack: create an empty track, then insert clips in the same transaction',
    );
  }
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...comp, tracks: [...comp.tracks, payload.track] },
      },
    },
    inverse: {
      type: 'timeline.removeTrack',
      payload: { compositionId: payload.compositionId, trackId: payload.track.id },
    },
  };
}

function applyRemoveTrack(project: SpikeProject, payload: RemoveTrackPayload): ApplyResult {
  const track = getTrack(project, payload);
  if (track.clips.length > 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      `removeTrack: track "${payload.trackId}" still has clips`,
    );
  }
  const comp = project.compositions[payload.compositionId]!;
  if (comp.tracks.length <= 1) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'removeTrack: cannot remove the last track',
    );
  }
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: {
          ...comp,
          tracks: comp.tracks.filter((item) => item.id !== payload.trackId),
        },
      },
    },
    inverse: {
      type: 'timeline.addTrack',
      payload: { compositionId: payload.compositionId, track },
    },
  };
}

function applyReorderTrack(project: SpikeProject, payload: ReorderTrackPayload): ApplyResult {
  const track = getTrack(project, payload);
  if (!Number.isSafeInteger(payload.newOrder) || payload.newOrder < 0) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'reorderTrack: newOrder must be a non-negative safe integer',
    );
  }
  const composition = project.compositions[payload.compositionId]!;
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: {
          ...composition,
          tracks: composition.tracks.map((item) =>
            item.id === track.id ? { ...item, order: payload.newOrder } : item,
          ),
        },
      },
    },
    inverse: {
      type: 'timeline.reorderTrack',
      payload: { ...payload, newOrder: track.order },
    },
  };
}

function applyReorderTracks(project: SpikeProject, payload: ReorderTracksPayload): ApplyResult {
  const composition = project.compositions[payload.compositionId];
  if (composition === undefined) {
    throw new CommandError(
      'COMMAND_VALIDATION_UNKNOWN_TARGET',
      `unknown composition "${payload.compositionId}"`,
    );
  }
  if (payload.orders.length !== composition.tracks.length) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'reorderTracks: orders must cover every track',
    );
  }
  const byId = new Map(payload.orders.map((entry) => [entry.trackId, entry.newOrder]));
  if (
    byId.size !== payload.orders.length ||
    composition.tracks.some((track) => !byId.has(track.id))
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'reorderTracks: every track must appear exactly once',
    );
  }
  const values = [...byId.values()].sort((a, b) => a - b);
  if (values.some((value, index) => !Number.isSafeInteger(value) || value < 0 || value !== index)) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'reorderTracks: orders must be contiguous from zero',
    );
  }
  const previous = composition.tracks.map((track) => ({
    trackId: track.id,
    newOrder: track.order,
  }));
  const tracks = composition.tracks.map((track) => ({ ...track, order: byId.get(track.id)! }));
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...composition, tracks },
      },
    },
    inverse: {
      type: 'timeline.reorderTracks',
      payload: { compositionId: payload.compositionId, orders: previous },
    },
  };
}

function applySetTrackFamily(project: SpikeProject, payload: SetTrackFamilyPayload): ApplyResult {
  const track = getTrack(project, payload);
  if (payload.family !== undefined && payload.family !== 'visual' && payload.family !== 'audio') {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'setTrackFamily: family must be visual or audio',
    );
  }
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (payload.family === undefined) {
      const next = { ...item };
      Reflect.deleteProperty(next, 'family');
      return next;
    }
    return { ...item, family: payload.family };
  });
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [comp.id]: { ...comp, tracks } },
    },
    inverse: {
      type: 'timeline.setTrackFamily',
      // The new family must not leak into the inverse when the track had none (Undo would re-apply it).
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        ...(track.family === undefined ? {} : { family: track.family }),
      },
    },
  };
}

function applySetTrackLocked(project: SpikeProject, payload: SetTrackLockedPayload): ApplyResult {
  const track = getTrack(project, payload);
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (payload.locked === undefined) {
      const next = { ...item };
      Reflect.deleteProperty(next, 'locked');
      return next;
    }
    return { ...item, locked: payload.locked };
  });
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [comp.id]: { ...comp, tracks } },
    },
    inverse: {
      type: 'timeline.setTrackLocked',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        ...(track.locked === undefined ? {} : { locked: track.locked }),
      },
    },
  };
}

function applySetTrackMuted(project: SpikeProject, payload: SetTrackMutedPayload): ApplyResult {
  const track = getTrack(project, payload);
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (!payload.muted) {
      const next = { ...item };
      Reflect.deleteProperty(next, 'muted');
      return next;
    }
    return { ...item, muted: true };
  });
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [comp.id]: { ...comp, tracks } },
    },
    inverse: {
      type: 'timeline.setTrackMuted',
      payload: { ...payload, muted: track.muted === true },
    },
  };
}

function applySetTrackSolo(project: SpikeProject, payload: SetTrackSoloPayload): ApplyResult {
  const track = getTrack(project, payload);
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (payload.restoreExplicitFalse === true) {
      return { ...item, solo: false };
    }
    if (!payload.solo) {
      const next = { ...item };
      Reflect.deleteProperty(next, 'solo');
      return next;
    }
    return { ...item, solo: true };
  });
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [comp.id]: { ...comp, tracks } },
    },
    inverse: {
      type: 'timeline.setTrackSolo',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        solo: track.solo === true,
        ...(track.solo === false ? { restoreExplicitFalse: true as const } : {}),
      },
    },
  };
}

function applySetTrackLabelColor(
  project: SpikeProject,
  payload: SetTrackLabelColorPayload,
): ApplyResult {
  const track = getTrack(project, payload);
  if (
    payload.labelColor !== undefined &&
    !['violet', 'iris', 'caribbean', 'lavender', 'cerulean', 'forest', 'rose', 'mango'].includes(
      payload.labelColor,
    )
  ) {
    throw new CommandError(
      'COMMAND_VALIDATION_RANGE',
      'setTrackLabelColor: unsupported label color',
    );
  }
  const comp = project.compositions[payload.compositionId]!;
  const tracks = comp.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (payload.labelColor === undefined) {
      const next = { ...item };
      Reflect.deleteProperty(next, 'labelColor');
      return next;
    }
    return { ...item, labelColor: payload.labelColor };
  });
  return {
    project: {
      ...project,
      compositions: { ...project.compositions, [comp.id]: { ...comp, tracks } },
    },
    inverse: {
      type: 'timeline.setTrackLabelColor',
      // The new colour must not leak into the inverse when the track had none: Undo then did nothing (found live, D-A06-19).
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        ...(track.labelColor === undefined ? {} : { labelColor: track.labelColor }),
      },
    },
  };
}

function applyRenameTrack(project: SpikeProject, payload: RenameTrackPayload): ApplyResult {
  const track = getTrack(project, payload);
  const name = payload.newName?.trim();
  if (name !== undefined && name.length === 0) {
    throw new CommandError('COMMAND_VALIDATION_RANGE', 'renameTrack: name cannot be empty');
  }
  const composition = project.compositions[payload.compositionId]!;
  const tracks = composition.tracks.map((item) => {
    if (item.id !== track.id) return item;
    if (name === undefined) {
      const withoutName = { ...item };
      Reflect.deleteProperty(withoutName, 'name');
      return withoutName;
    }
    return { ...item, name };
  });
  return {
    project: {
      ...project,
      compositions: {
        ...project.compositions,
        [payload.compositionId]: { ...composition, tracks },
      },
    },
    inverse: {
      type: 'timeline.renameTrack',
      payload: {
        compositionId: payload.compositionId,
        trackId: payload.trackId,
        ...(track.name === undefined ? {} : { newName: track.name }),
      },
    },
  };
}
