import { applyTransaction, type CommandEnvelope } from '@joy-media/commands';
import { isTimelineTrackLabelColor, type TimelineTrackLabelColor } from '@joy-media/project-schema';
import { createPreparedEditPlan } from './prepared-edit-digest.js';
import { PREPARED_EDIT_POLICY } from './prepared-edit-execution.js';
import type { ProjectDocumentBundle } from './project-package.js';

export interface PreparedTrackColorOperation {
  readonly kind: 'timeline.setTrackLabelColor';
  readonly compositionId: string;
  readonly trackId: string;
  readonly color: TimelineTrackLabelColor | 'default';
}

export type PreparedTrackColorPlan = ReturnType<
  typeof createPreparedEditPlan<PreparedTrackColorOperation, typeof PREPARED_EDIT_POLICY>
>;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u;
const REQUEST_KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** Reconstruct the existing v1 CLI plan before trusting its order-sensitive digest. */
export function validatePreparedTrackColorPlan(
  value: unknown,
  projectId: string,
): PreparedTrackColorPlan | undefined {
  if (
    !record(value) ||
    Object.keys(value).length !== 8 ||
    value.version !== 1 ||
    value.kind !== 'prepared-edit' ||
    value.projectId !== projectId ||
    value.policyDigest !== PREPARED_EDIT_POLICY ||
    typeof value.baseRevision !== 'string' ||
    value.baseRevision.length === 0 ||
    value.baseRevision.length > 256 ||
    typeof value.requestKey !== 'string' ||
    !REQUEST_KEY.test(value.requestKey) ||
    !record(value.operation)
  )
    return undefined;
  const candidate = value.operation;
  if (
    Object.keys(candidate).length !== 4 ||
    candidate.kind !== 'timeline.setTrackLabelColor' ||
    typeof candidate.compositionId !== 'string' ||
    !SAFE_ID.test(candidate.compositionId) ||
    typeof candidate.trackId !== 'string' ||
    !SAFE_ID.test(candidate.trackId) ||
    (candidate.color !== 'default' && !isTimelineTrackLabelColor(candidate.color))
  )
    return undefined;
  const operation: PreparedTrackColorOperation = {
    kind: 'timeline.setTrackLabelColor',
    compositionId: candidate.compositionId,
    trackId: candidate.trackId,
    color: candidate.color,
  };
  const plan = createPreparedEditPlan(
    projectId,
    value.baseRevision,
    value.requestKey,
    operation,
    PREPARED_EDIT_POLICY,
  );
  return plan.operationDigest === value.operationDigest ? plan : undefined;
}

/** Build the CLI envelope from a validated plan; authorization is the caller's responsibility. */
export function preparedTrackColorCommand(plan: PreparedTrackColorPlan): CommandEnvelope {
  const { compositionId, trackId, color } = plan.operation;
  return {
    projectId: plan.projectId,
    expectedRevision: plan.baseRevision,
    requestId: plan.requestKey,
    actor: { type: 'agent', id: 'joy-cli' },
    command: {
      type: 'timeline.setTrackLabelColor',
      payload: { compositionId, trackId, ...(color === 'default' ? {} : { labelColor: color }) },
    },
  };
}

export class PreparedTrackColorPreviewError extends Error {
  constructor(
    readonly code: 'EDIT_TRACK_DECK_MISMATCH' | 'EDIT_OPERATION_REJECTED',
    message: string,
  ) {
    super(message);
    this.name = 'PreparedTrackColorPreviewError';
  }
}

/** Pure preview; the saved command writer still applies its stricter deck/inverse checks. */
export function compilePreparedTrackColor(
  bundle: ProjectDocumentBundle,
  operation: PreparedTrackColorOperation,
): ProjectDocumentBundle {
  const { compositionId, trackId, color } = operation;
  const visual = bundle.visual;
  const tracks =
    bundle.timeline.compositions[compositionId]?.tracks.filter((track) => track.id === trackId) ??
    [];
  const rows =
    visual.timelineTrackDeck?.rows.filter(
      (row) => row.compositionId === compositionId && row.trackId === trackId,
    ) ?? [];
  const creative =
    visual.compositions[compositionId]?.tracks.filter((track) => track.id === trackId) ?? [];
  if (
    compositionId !== bundle.timeline.rootCompositionId ||
    compositionId !== visual.rootCompositionId ||
    tracks.length !== 1 ||
    rows.length > 1 ||
    creative.length > 1
  )
    throw new PreparedTrackColorPreviewError(
      'EDIT_TRACK_DECK_MISMATCH',
      'The saved root track is unavailable or ambiguous.',
    );
  let timeline: ProjectDocumentBundle['timeline'];
  try {
    timeline = applyTransaction(bundle.timeline, {
      label: `Color ${trackId}`,
      commands: [
        {
          type: 'timeline.setTrackLabelColor',
          payload: {
            compositionId,
            trackId,
            ...(color === 'default' ? {} : { labelColor: color }),
          },
        },
      ],
    }).project;
  } catch (error) {
    throw new PreparedTrackColorPreviewError(
      'EDIT_OPERATION_REJECTED',
      error instanceof Error ? error.message : 'The edit was rejected by the shared command rules.',
    );
  }
  if (rows.length === 0) return { ...bundle, timeline };
  const deck = visual.timelineTrackDeck!;
  const updatedRows = [...deck.rows];
  const index = updatedRows.findIndex(
    (row) => row.compositionId === compositionId && row.trackId === trackId,
  );
  const { labelColor: _previous, ...rest } = updatedRows[index]!;
  updatedRows[index] = color === 'default' ? rest : { ...rest, labelColor: color };
  return {
    ...bundle,
    timeline,
    visual: { ...visual, timelineTrackDeck: { ...deck, rows: updatedRows } },
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
