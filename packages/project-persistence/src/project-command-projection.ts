import { applyCommand, CommandError, projectSlipClip } from '@joy-media/commands';
import type { SpikeCommand } from '@joy-media/commands';
import { projectUniversalRetime } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from './project-package.js';

/** A saved source window may start at zero without storing that field. */
export function projectCommandInverse(
  bundle: ProjectDocumentBundle,
  inverse: SpikeCommand,
): SpikeCommand {
  if (inverse.type !== 'timeline.slipClip' || inverse.payload.newSourceInUs !== 0) return inverse;
  const { compositionId, trackId, clipId } = inverse.payload;
  const item = bundle.visual.universalTimeline?.items.find(
    (row) => row.compositionId === compositionId && row.trackId === trackId && row.id === clipId,
  );
  return item !== undefined && item.sourceInUs === undefined
    ? { ...inverse, payload: { ...inverse.payload, omitUniversalSourceIn: true } }
    : inverse;
}

/** Apply the same typed command and mirrored editor-deck update as the saved head. */
export function projectCommandBundle(
  bundle: ProjectDocumentBundle,
  command: SpikeCommand,
): ProjectDocumentBundle {
  return projectCommandTimeline(bundle, applyCommand(bundle.timeline, command).project, command);
}

/** Keep the optional editor deck in sync only when its old value is unambiguous. */
export function projectCommandTimeline(
  bundle: ProjectDocumentBundle,
  timeline: ProjectDocumentBundle['timeline'],
  command: SpikeCommand,
): ProjectDocumentBundle {
  if (command.type === 'timeline.slipClip') {
    const visual = projectSlipClip(bundle.visual, command.payload);
    if (!visual)
      throw new CommandError(
        'COMMAND_HISTORY_INVERSE_MISMATCH',
        'The saved timeline source does not match the clip being slipped.',
      );
    return { ...bundle, timeline, visual };
  }
  if (command.type === 'timeline.retimeClip') {
    const visual = projectUniversalRetime(bundle.visual, command.payload);
    if (!visual)
      throw new CommandError(
        'COMMAND_HISTORY_INVERSE_MISMATCH',
        'The saved timeline placement does not match the clip being retimed.',
      );
    return { ...bundle, timeline, visual };
  }
  if (command.type !== 'timeline.setTrackLabelColor') return { ...bundle, timeline };
  const { compositionId, trackId, labelColor } = command.payload;
  const deck = bundle.visual.timelineTrackDeck;
  if (deck === undefined) return { ...bundle, timeline };
  const rows = deck.rows.filter(
    (row) => row.compositionId === compositionId && row.trackId === trackId,
  );
  if (rows.length === 0) return { ...bundle, timeline };
  const tracks =
    bundle.timeline.compositions[compositionId]?.tracks.filter((track) => track.id === trackId) ??
    [];
  if (rows.length !== 1 || tracks.length !== 1 || rows[0]!.labelColor !== tracks[0]!.labelColor)
    throw new CommandError(
      'COMMAND_HISTORY_INVERSE_MISMATCH',
      'track color representations do not agree',
    );
  const updated = deck.rows.map((row) => {
    if (row !== rows[0]) return row;
    const { labelColor: _previous, ...rest } = row;
    return labelColor === undefined ? rest : { ...rest, labelColor };
  });
  return {
    ...bundle,
    timeline,
    visual: { ...bundle.visual, timelineTrackDeck: { ...deck, rows: updated } },
  };
}
