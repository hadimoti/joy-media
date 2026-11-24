import type { CommandTransaction } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { addClassicCaptionTimelinePlacement } from '@joy-media/project-schema';

export interface CaptionLayerInsertion {
  readonly label: string;
  readonly clipId: string;
  readonly documentId: string;
  readonly timeline: CommandTransaction;
  readonly project: JoyProjectV1;
}

/** Creates the visual caption document and its editable CC timeline lane atomically. */
export function buildCaptionLayerInsertion({
  timeline,
  project,
  token,
}: {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly token: string;
}): CaptionLayerInsertion {
  const timelineComposition = timeline.compositions[timeline.rootCompositionId];
  const visualComposition = project.compositions[project.rootCompositionId];
  if (timelineComposition === undefined || visualComposition === undefined) {
    throw new Error('The main composition is unavailable.');
  }
  const durationUs = Math.max(1_000_000, timelineComposition.durationUs);
  const clipId = `caption-${token}`;
  const documentId = `captions-${token}`;
  const label = 'Add CC captions layer';
  const classicTrackId = `Captions-${token}`;
  const withCaptions: JoyProjectV1 = {
    ...project,
    updatedAt: new Date().toISOString(),
    captionDocuments: {
      ...project.captionDocuments,
      [documentId]: {
        id: documentId,
        language: 'en-US',
        direction: 'auto',
        speakers: [],
        words: {},
        segments: [],
      },
    },
    compositions: {
      ...project.compositions,
      [visualComposition.id]: {
        ...visualComposition,
        tracks: [
          ...visualComposition.tracks,
          {
            id: `caption-track-${token}`,
            kind: 'caption',
            name: 'Captions',
            order:
              visualComposition.tracks.reduce((max, track) => Math.max(max, track.order), -1) + 1,
            enabled: true,
            locked: false,
            clips: [
              {
                id: clipId,
                kind: 'caption',
                startUs: 0,
                durationUs,
                captionDocumentId: documentId,
              },
            ],
          },
        ],
      },
    },
  };
  const placement = addClassicCaptionTimelinePlacement({
    timeline,
    project: withCaptions,
    clipId,
    documentId,
    controllerId: `caption-controller-${token}`,
    trackId: classicTrackId,
    startUs: 0,
    durationUs,
  });
  return {
    label,
    clipId,
    documentId,
    project: placement.project,
    timeline: {
      label,
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: timelineComposition.id,
            track: { ...placement.track, clips: [] },
          },
        },
        {
          type: 'timeline.insertClip',
          payload: {
            compositionId: timelineComposition.id,
            trackId: classicTrackId,
            clip: placement.clip,
          },
        },
      ],
    },
  };
}
