import type { JoyProjectV1, TransitionV1 } from '@joy-media/project-schema';
import type { SpikeProject } from '@joy-media/project-schema';
import type { JoyCodePlanOperationV1 } from './joy-code-plan.js';

const CURATED_TRANSITION_IDS = ['dissolve', 'wipe', 'slide'] as const;
const SUPPORTED_REMOVAL_TYPES = [
  ...CURATED_TRANSITION_IDS,
  'gl:fade',
  'gl:wipeLeft',
  'gl:Directional',
] as const;
const MIN_TRANSITION_US = 100_000;
const MAX_TRANSITION_US = 1_500_000;

export interface JoyCodeTransitionOperationInput {
  readonly project: JoyProjectV1;
  /** Supplied by the compound compiler so removals honor the Classic owner state too. */
  readonly timeline?: SpikeProject;
  readonly planId: string;
  readonly operationIndex: number;
  readonly operation: Extract<
    JoyCodePlanOperationV1,
    { kind: 'transition.addAtJunction' | 'transition.remove' }
  >;
}

export type JoyCodeTransitionOperationResult =
  | {
      readonly ok: true;
      readonly project: JoyProjectV1;
      readonly affectedIds: readonly string[];
      readonly summary: string;
    }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export function compileJoyCodeTransitionOperation(
  input: JoyCodeTransitionOperationInput,
): JoyCodeTransitionOperationResult {
  const operation = input.operation;
  const transitions = input.project.transitions ?? [];
  if (operation.kind === 'transition.remove') {
    const matches = transitions.filter((transition) => transition.id === operation.transitionId);
    if (matches.length !== 1)
      return {
        ok: false,
        error: {
          code:
            matches.length === 0 ? 'JOY_CODE_TRANSITION_UNKNOWN' : 'JOY_CODE_TRANSITION_AMBIGUOUS',
          message:
            matches.length === 0
              ? `transition "${operation.transitionId}" does not exist`
              : `transition "${operation.transitionId}" is ambiguous`,
        },
      };
    const transition = matches[0]!;
    const root = input.project.compositions[input.project.rootCompositionId];
    if (input.timeline === undefined)
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH',
          message: `transition "${operation.transitionId}" requires its saved Classic timeline scope`,
        },
      };
    const trackMatches = root?.tracks.filter((track) => track.id === transition.trackId) ?? [];
    const track = trackMatches[0];
    const deckRows = (input.project.timelineTrackDeck?.rows ?? []).filter(
      (row) =>
        row.compositionId === input.project.rootCompositionId && row.trackId === transition.trackId,
    );
    const deckRow = deckRows[0];
    const leftMatches = track?.clips.filter((clip) => clip.id === transition.leftClipId) ?? [];
    const rightMatches = track?.clips.filter((clip) => clip.id === transition.rightClipId) ?? [];
    const classicRoot = input.timeline.compositions[input.timeline.rootCompositionId];
    const classicTracks =
      classicRoot?.tracks.filter((candidate) => candidate.id === transition.trackId) ?? [];
    const classicTrack = classicTracks[0];
    const classicLeftMatches =
      classicTrack?.clips.filter((clip) => clip.id === transition.leftClipId) ?? [];
    const classicRightMatches =
      classicTrack?.clips.filter((clip) => clip.id === transition.rightClipId) ?? [];
    if (!(SUPPORTED_REMOVAL_TYPES as readonly string[]).includes(transition.type))
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TRANSITION_BACKEND_UNSUPPORTED',
          message: `transition "${operation.transitionId}" uses an unsupported backend`,
        },
      };
    const classicLeft = classicLeftMatches[0];
    const classicRight = classicRightMatches[0];
    const hasCreativeMirror = leftMatches.length > 0 || rightMatches.length > 0;
    const creativeLeft = leftMatches[0];
    const creativeRight = rightMatches[0];
    if (
      root === undefined ||
      input.timeline.rootCompositionId !== input.project.rootCompositionId ||
      classicTracks.length !== 1 ||
      classicTrack?.kind !== 'video' ||
      (classicTrack.family ?? 'visual') !== 'visual' ||
      classicTrack.locked === true ||
      classicTrack.enabled === false ||
      classicLeftMatches.length !== 1 ||
      classicRightMatches.length !== 1 ||
      classicLeft?.kind !== 'video' ||
      classicRight?.kind !== 'video' ||
      classicLeft.startUs + classicLeft.durationUs !== classicRight.startUs ||
      !clipWithinComposition(classicLeft, classicRoot!.durationUs) ||
      !clipWithinComposition(classicRight, classicRoot!.durationUs) ||
      !Number.isSafeInteger(transition.durationUs) ||
      transition.durationUs <= 0 ||
      transition.durationUs > Math.min(classicLeft.durationUs, classicRight.durationUs) / 2 ||
      trackMatches.length > 1 ||
      (track !== undefined &&
        (track.kind !== 'video' ||
          (track.family ?? 'visual') !== 'visual' ||
          track.locked === true ||
          track.enabled !== classicTrack.enabled ||
          track.order !== classicTrack.order)) ||
      deckRows.length > 1 ||
      (deckRow !== undefined &&
        (deckRow.family !== 'visual' ||
          deckRow.locked === true ||
          deckRow.enabled !== classicTrack.enabled ||
          deckRow.order !== classicTrack.order)) ||
      (hasCreativeMirror &&
        (leftMatches.length !== 1 ||
          rightMatches.length !== 1 ||
          creativeLeft?.kind !== 'video' ||
          creativeRight?.kind !== 'video' ||
          creativeLeft.startUs !== classicLeft.startUs ||
          creativeLeft.durationUs !== classicLeft.durationUs ||
          creativeRight.startUs !== classicRight.startUs ||
          creativeRight.durationUs !== classicRight.durationUs ||
          !clipWithinComposition(creativeLeft, root.durationUs) ||
          !clipWithinComposition(creativeRight, root.durationUs)))
    )
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH',
          message: `transition "${operation.transitionId}" is not one editable root visual junction`,
        },
      };
    return {
      ok: true,
      project: {
        ...input.project,
        transitions: transitions.filter((candidate) => candidate.id !== operation.transitionId),
        ...(input.project.propertyAnimations === undefined
          ? {}
          : {
              propertyAnimations: Object.fromEntries(
                Object.entries(input.project.propertyAnimations).filter(
                  ([, animation]) =>
                    animation.binding.ownerKind !== 'transition' ||
                    animation.binding.ownerId !== operation.transitionId,
                ),
              ),
            }),
      },
      affectedIds: [operation.transitionId],
      summary: `Remove transition ${operation.transitionId}`,
    };
  }
  if (!(CURATED_TRANSITION_IDS as readonly string[]).includes(operation.transitionId))
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TRANSITION_NOT_CURATED',
        message: `transition "${operation.transitionId}" is not in the curated catalog`,
      },
    };
  if (
    !Number.isSafeInteger(operation.durationUs) ||
    operation.durationUs < MIN_TRANSITION_US ||
    operation.durationUs > MAX_TRANSITION_US
  )
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TRANSITION_DURATION_INVALID',
        message: 'transition duration is outside safe bounds',
      },
    };
  const junction = findJunction(input.project, operation.outgoingClipId, operation.incomingClipId);
  if (junction === undefined)
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TRANSITION_JUNCTION_INVALID',
        message: 'transition clips must be visual and adjacent on one track',
      },
    };
  if (operation.durationUs > Math.min(junction.left.durationUs, junction.right.durationUs) / 2)
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TRANSITION_DURATION_INVALID',
        message: 'transition duration must be at most half of either clip',
      },
    };
  if (
    transitions.some(
      (transition) =>
        transition.trackId === junction.trackId &&
        transition.leftClipId === operation.outgoingClipId &&
        transition.rightClipId === operation.incomingClipId,
    )
  )
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TRANSITION_DUPLICATE',
        message: 'a transition already exists at this junction',
      },
    };
  const transition: TransitionV1 = {
    id: `transition-${input.planId}-${input.operationIndex}`,
    trackId: junction.trackId,
    leftClipId: operation.outgoingClipId,
    rightClipId: operation.incomingClipId,
    type: operation.transitionId,
    durationUs: operation.durationUs,
  };
  return {
    ok: true,
    project: { ...input.project, transitions: [...transitions, transition] },
    affectedIds: [transition.id, junction.left.id, junction.right.id],
    summary: `Add ${operation.transitionId} transition`,
  };
}

function clipWithinComposition(
  clip: { readonly startUs: number; readonly durationUs: number },
  compositionDurationUs: number,
): boolean {
  const endUs = clip.startUs + clip.durationUs;
  return (
    Number.isSafeInteger(clip.startUs) &&
    clip.startUs >= 0 &&
    Number.isSafeInteger(clip.durationUs) &&
    clip.durationUs > 0 &&
    Number.isSafeInteger(endUs) &&
    Number.isSafeInteger(compositionDurationUs) &&
    compositionDurationUs > 0 &&
    endUs <= compositionDurationUs
  );
}

function findJunction(
  project: JoyProjectV1,
  leftId: string,
  rightId: string,
):
  | {
      readonly trackId: string;
      readonly left: { readonly id: string; readonly startUs: number; readonly durationUs: number };
      readonly right: {
        readonly id: string;
        readonly startUs: number;
        readonly durationUs: number;
      };
    }
  | undefined {
  for (const composition of Object.values(project.compositions)) {
    for (const track of composition.tracks) {
      if (track.kind !== 'video' || track.locked === true) continue;
      const left = track.clips.find((clip) => clip.id === leftId && clip.kind === 'video');
      const right = track.clips.find((clip) => clip.id === rightId && clip.kind === 'video');
      if (
        left !== undefined &&
        right !== undefined &&
        left.startUs + left.durationUs === right.startUs
      )
        return { trackId: track.id, left, right };
    }
  }
  return undefined;
}
