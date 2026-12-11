import type { CommandTransaction, SpikeCommand } from '@joy-media/commands';
import { projectCommandBundle, type ProjectDocumentBundle } from '@joy-media/project-persistence';
import { isTimelineTrackLabelColor } from '@joy-media/project-schema';
import type { EditorSession } from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import type { PairedTitleInput } from './paired-title-client.js';

type TrackColorInput = Extract<PairedTitleInput, { verb: 'track-color' }>;

export interface PairedTrackColorProjection {
  readonly session: EditorSession;
  readonly onProjected: () => void;
}

/** A prepared operation is bound to the exact complete draft reviewed before IPC. */
export function preparePairedTrackColor(
  projection: PairedTrackColorProjection,
  input: TrackColorInput,
  reviewed: ProjectDocumentBundle,
) {
  const { session } = projection;
  if (session.canRedo || (input.color !== 'default' && !isTimelineTrackLabelColor(input.color)))
    return undefined;
  const current = readCompleteEditorSessionBundle(session);
  if (current === undefined || JSON.stringify(current) !== JSON.stringify(reviewed))
    return undefined;
  const base = structuredClone(current);
  const command: SpikeCommand = {
    type: 'timeline.setTrackLabelColor',
    payload: {
      compositionId: input.compositionId,
      trackId: input.trackId,
      ...(input.color === 'default' ? {} : { labelColor: input.color }),
    },
  };
  const transaction: CommandTransaction = { label: 'Saved track color', commands: [command] };
  const saved = projectCommandBundle(base, command);
  return {
    saved,
    capture() {
      if (session.canRedo) return undefined;
      const local = readCompleteEditorSessionBundle(session);
      if (local === undefined) return undefined;
      const target = assessTrackColorTarget(base, local, input);
      if (target === 'unsupported') return undefined;
      const before = JSON.stringify(local);
      const revision = session.projectRevisionId;
      const isCurrent = () =>
        !session.canRedo &&
        session.projectRevisionId === revision &&
        JSON.stringify(readCompleteEditorSessionBundle(session)) === before;
      if (target === 'conflict') return { kind: 'conflict' as const, isCurrent };
      const expected = projectCommandBundle(local, command);
      return {
        kind: 'projection' as const,
        hadLocalEdits: before !== JSON.stringify(base),
        isCurrent,
        apply() {
          if (!this.isCurrent()) return undefined;
          if (expected.visual === local.visual) session.dispatchTimeline(transaction);
          else
            session.dispatchCompound(transaction.label, {
              expectedVisualProject: local.visual,
              timeline: transaction,
              document: expected.visual,
            });
          const appliedRevision = session.projectRevisionId;
          const applied = JSON.stringify(expected);
          const isCurrent = () =>
            session.projectRevisionId === appliedRevision &&
            JSON.stringify(readCompleteEditorSessionBundle(session)) === applied;
          if (!isCurrent())
            throw new Error('Projected track color does not match its expected draft.');
          projection.onProjected();
          return isCurrent;
        },
      };
    },
  };
}

/** Only a verified color change on the same intact target is an overlap. */
function assessTrackColorTarget(
  base: ProjectDocumentBundle,
  local: ProjectDocumentBundle,
  input: TrackColorInput,
): 'unchanged' | 'conflict' | 'unsupported' {
  const tracks = (bundle: ProjectDocumentBundle) =>
    bundle.timeline.compositions[input.compositionId]?.tracks.filter(
      (track) => track.id === input.trackId,
    ) ?? [];
  const rows = (bundle: ProjectDocumentBundle) =>
    bundle.visual.timelineTrackDeck?.rows.filter(
      (row) => row.compositionId === input.compositionId && row.trackId === input.trackId,
    ) ?? [];
  const beforeTracks = tracks(base);
  const localTracks = tracks(local);
  const beforeRows = rows(base);
  const localRows = rows(local);
  if (
    beforeTracks.length !== 1 ||
    localTracks.length !== 1 ||
    beforeRows.length > 1 ||
    localRows.length > 1 ||
    (beforeRows.length === 1 && localRows.length !== 1) ||
    (beforeRows.length === 1 && beforeRows[0]!.labelColor !== beforeTracks[0]!.labelColor) ||
    (localRows.length === 1 && localRows[0]!.labelColor !== localTracks[0]!.labelColor) ||
    withoutColor(beforeTracks[0]!) !== withoutColor(localTracks[0]!) ||
    (beforeRows.length === 1 && withoutColor(beforeRows[0]!) !== withoutColor(localRows[0]!))
  )
    return 'unsupported';
  if (beforeTracks[0]!.labelColor !== localTracks[0]!.labelColor) return 'conflict';
  if (beforeRows.length !== localRows.length) return 'unsupported';
  return JSON.stringify(beforeTracks[0]) === JSON.stringify(localTracks[0]) &&
    JSON.stringify(beforeRows[0]) === JSON.stringify(localRows[0])
    ? 'unchanged'
    : 'unsupported';
}

function withoutColor(value: object): string {
  const { labelColor: _color, ...rest } = value as Record<string, unknown>;
  return JSON.stringify(rest);
}
