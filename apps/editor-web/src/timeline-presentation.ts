import {
  applyTransaction,
  CommandError,
  type AudioState,
  type CommandTransaction,
} from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  CLASSIC_CAPTION_ASSET_ID,
  CLASSIC_CAPTION_KIND_MAP_KEY,
  CLASSIC_CLIP_OBJECT_MAP_KEY,
  normalizeUniversalTimeline,
} from '@joy-media/project-schema';
import { removeClipPropertyAnimations } from '@joy-media/property-system';
import { buildDerivedClipPresentation } from './speed-ramp.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { canPlaceTimelineElement } from './timeline-track-family.js';
import { updateUniversalTimelineForTransaction } from './universal-placement.js';

export interface TimelinePresentationPreparation {
  readonly project: JoyProjectV1;
  readonly audio: AudioState;
}

function findClip(project: SpikeProject, clipId: string) {
  return Object.values(project.compositions)
    .flatMap((composition) => composition.tracks)
    .flatMap((track) => track.clips)
    .find((clip) => clip.id === clipId);
}

function recordString(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = (value as Record<string, unknown>)[key];
  return typeof entry === 'string' ? entry : undefined;
}

/** Keeps the saved caption cue clip aligned with its exact Classic CC lane move. */
function moveClassicCaptionPlacement(
  project: JoyProjectV1,
  timeline: SpikeProject,
  move: {
    readonly compositionId: string;
    readonly sourceTrackId: string;
    readonly targetTrackId: string;
    readonly clipId: string;
    readonly newStartUs: number;
  },
): JoyProjectV1 {
  if (recordString(project.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], move.clipId) !== 'caption')
    return project;
  const composition = timeline.compositions[move.compositionId];
  const track = composition?.tracks.find((candidate) => candidate.id === move.sourceTrackId);
  const targetTrack = composition?.tracks.find((candidate) => candidate.id === move.targetTrackId);
  const clip = track?.clips.find((candidate) => candidate.id === move.clipId);
  if (clip === undefined || clip.kind !== 'video')
    throw new RangeError('Classic CC move does not match its saved caption placement.');
  const elementKinds = readTimelineElementKindMap(project);
  if (
    track === undefined ||
    targetTrack === undefined ||
    !canPlaceTimelineElement('caption', track, elementKinds) ||
    !canPlaceTimelineElement('caption', targetTrack, elementKinds)
  )
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'Classic CC captions can only move between visual timeline rows.',
    );

  const projectComposition = project.compositions[project.rootCompositionId];
  const visualTracks =
    projectComposition?.tracks.filter((candidate) => candidate.kind === 'caption') ?? [];
  const visualMatches = visualTracks.flatMap((candidate) =>
    candidate.clips
      .filter((candidateClip) => candidateClip.id === clip.id)
      .map((candidateClip) => ({ track: candidate, clip: candidateClip })),
  );
  const controllerId = recordString(project.pluginData[CLASSIC_CLIP_OBJECT_MAP_KEY], clip.id);
  const controller = controllerId === undefined ? undefined : project.visualObjects[controllerId];
  const visual = visualMatches.length === 1 ? visualMatches[0] : undefined;
  const visualCaptionDocumentId =
    visual?.clip.kind === 'caption' ? visual.clip.captionDocumentId : undefined;
  const universal = normalizeUniversalTimeline(project).document.items.filter(
    (item) => item.id === clip.id,
  );
  const boundItem = universal.length === 1 ? universal[0] : undefined;
  const boundDocumentId = boundItem?.source.kind === 'caption' ? boundItem.source.id : undefined;
  const canonicalBinding =
    boundDocumentId !== undefined &&
    clip.assetId === CLASSIC_CAPTION_ASSET_ID &&
    controller?.assetId === CLASSIC_CAPTION_ASSET_ID;
  const legacyBinding =
    ((boundItem?.elementKind === 'video' &&
      boundItem.source.kind === 'asset' &&
      boundItem.source.id === clip.assetId) ||
      (boundItem?.elementKind === 'caption' &&
        boundItem.source.kind === 'caption' &&
        boundItem.source.id === visualCaptionDocumentId)) &&
    controller?.assetId === clip.assetId;
  if (
    move.compositionId !== timeline.rootCompositionId ||
    move.compositionId !== project.rootCompositionId ||
    visual?.clip.kind !== 'caption' ||
    visual.clip.startUs !== clip.startUs ||
    visual.clip.durationUs !== clip.durationUs ||
    visual.clip.captionDocumentId === '' ||
    !project.captionDocuments[visual.clip.captionDocumentId] ||
    controller?.kind !== 'null' ||
    controllerId === undefined ||
    boundItem?.compositionId !== move.compositionId ||
    (canonicalBinding && boundItem.trackId !== move.sourceTrackId) ||
    boundItem.startUs !== clip.startUs ||
    boundItem.durationUs !== clip.durationUs ||
    (!canonicalBinding && !legacyBinding) ||
    (canonicalBinding && clip.assetId !== CLASSIC_CAPTION_ASSET_ID) ||
    (canonicalBinding && boundDocumentId !== visual.clip.captionDocumentId)
  ) {
    throw new RangeError('Classic CC move does not match its saved caption placement.');
  }

  return {
    ...project,
    compositions: {
      ...project.compositions,
      [projectComposition!.id]: {
        ...projectComposition!,
        tracks: projectComposition!.tracks.map((candidate) =>
          candidate.id !== visual.track.id
            ? candidate
            : {
                ...candidate,
                clips: candidate.clips.map((candidateClip) =>
                  candidateClip.id === clip.id
                    ? { ...candidateClip, startUs: move.newStartUs }
                    : candidateClip,
                ),
              },
        ),
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

/** Applies the same derived-document/universal-placement preparation as the human timeline bus. */
export function prepareTimelinePresentation(
  project: JoyProjectV1,
  audio: AudioState,
  beforeTimeline: SpikeProject,
  transaction: CommandTransaction,
): TimelinePresentationPreparation {
  let preparedProject = project;
  let preparedAudio = audio;
  let scratchTimeline = beforeTimeline;
  // Apply presentation preparation one command at a time so a transaction
  // containing more than one removal cannot orphan clip-owned state. The
  // timeline command transaction is still committed atomically by the caller.
  for (const command of transaction.commands) {
    const commandTransaction: CommandTransaction = {
      label: transaction.label,
      commands: [command],
    };
    switch (command.type) {
      case 'timeline.splitClip': {
        const source = findClip(scratchTimeline, command.payload.clipId);
        const splitLocalUs =
          source === undefined ? undefined : command.payload.atUs - source.startUs;
        const presentation = buildDerivedClipPresentation(
          preparedProject,
          preparedAudio,
          command.payload.clipId,
          [command.payload.newClipId],
          splitLocalUs === undefined ? {} : { splitLocalUs },
        );
        preparedProject = presentation.project;
        preparedAudio = presentation.audio;
        break;
      }
      case 'timeline.duplicateClip': {
        const presentation = buildDerivedClipPresentation(
          preparedProject,
          preparedAudio,
          command.payload.clipId,
          [command.payload.newClipId],
        );
        preparedProject = presentation.project;
        preparedAudio = presentation.audio;
        break;
      }
      case 'timeline.freezeFrame': {
        const presentation = buildDerivedClipPresentation(
          preparedProject,
          preparedAudio,
          command.payload.clipId,
          [command.payload.freezeClipId, command.payload.rightClipId],
        );
        preparedProject = presentation.project;
        preparedAudio = presentation.audio;
        break;
      }
      case 'timeline.removeClip':
        preparedProject = removeClipPropertyAnimations(preparedProject, command.payload.clipId);
        break;
      case 'timeline.moveClip':
        preparedProject = moveClassicCaptionPlacement(preparedProject, scratchTimeline, {
          compositionId: command.payload.compositionId,
          sourceTrackId: command.payload.trackId,
          targetTrackId: command.payload.trackId,
          clipId: command.payload.clipId,
          newStartUs: command.payload.newStartUs,
        });
        break;
      case 'timeline.moveElement':
        preparedProject = moveClassicCaptionPlacement(
          preparedProject,
          scratchTimeline,
          command.payload,
        );
        break;
      case 'timeline.moveElements':
        for (const move of command.payload.moves) {
          preparedProject = moveClassicCaptionPlacement(preparedProject, scratchTimeline, move);
        }
        break;
      default:
        break;
    }
    // Keep source ranges and derived-clip lookup truthful for later commands
    // in the same transaction (for example move → split or split → split).
    scratchTimeline = applyTransaction(scratchTimeline, commandTransaction).project;
    preparedProject = updateUniversalTimelineForTransaction(
      preparedProject,
      commandTransaction,
      scratchTimeline,
    );
  }
  return { project: preparedProject, audio: preparedAudio };
}

export function audioStateFromProject(project: Pick<JoyProjectV1, 'audio'>): AudioState {
  const audio = project.audio;
  if (audio === undefined)
    return {
      clips: {},
      buses: [
        { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
      ],
      effects: [],
    };
  return {
    clips: audio.clips,
    buses: audio.buses,
    effects: audio.effects.map((effect) => ({
      id: effect.id,
      targetId: effect.targetId,
      effect: effect.effect as unknown as AudioState['effects'][number]['effect'],
    })),
  };
}
