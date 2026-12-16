import {
  validateSpikeProject,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { applyTransaction, ProjectHistory, type CommandTransaction } from './history.js';
import type { TrimMediaAssets } from './media-trim.js';

export type RetimeAuthoringRouteKind = 'ui' | 'cli' | 'mcp' | 'agent';

export interface RetimeRouteSubmission {
  readonly route: RetimeAuthoringRouteKind;
  readonly requiresApproval: boolean;
  readonly approved: boolean;
  readonly transaction: CommandTransaction;
}

export interface RetimeRouteLifecycleOutcome {
  readonly route: RetimeAuthoringRouteKind;
  readonly committed: boolean;
  readonly historyEntriesAdded: number;
  readonly duplicateRetryHistoryEntriesAdded: number;
  readonly exactUndoRestored: boolean;
  readonly exactRedoRestored: boolean;
  readonly exactReopenShapeAndMapPreserved: boolean;
  readonly staleTargetRejected: boolean;
  readonly finalClipSnapshot?: VideoClip | undefined;
}

export interface RetimeLifecycleQualificationReport {
  readonly ok: boolean;
  readonly allRoutesIdenticalSerializedResult: boolean;
  readonly outcomes: readonly RetimeRouteLifecycleOutcome[];
}

/**
 * Qualify the one-history-entry retime lifecycle across human UI and tool routes
 * (UI, CLI, MCP, Agent) over the exact same command & history authority (4C.2-08).
 */
export function qualifyRetimeAuthoringLifecycle(options: {
  readonly initial: SpikeProject;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly submissions: readonly RetimeRouteSubmission[];
  readonly assets?: TrimMediaAssets;
}): RetimeLifecycleQualificationReport {
  const { initial, compositionId, trackId, clipId, submissions, assets } = options;
  const initialJson = JSON.stringify(initial);
  const outcomes: RetimeRouteLifecycleOutcome[] = [];
  const committedClipJsons: string[] = [];

  for (const sub of submissions) {
    const history = new ProjectHistory(structuredClone(initial));
    if (sub.requiresApproval && !sub.approved) {
      outcomes.push({
        route: sub.route,
        committed: false,
        historyEntriesAdded: history.undoRecords.length,
        duplicateRetryHistoryEntriesAdded: 0,
        exactUndoRestored: JSON.stringify(history.present) === initialJson,
        exactRedoRestored: true,
        exactReopenShapeAndMapPreserved: true,
        staleTargetRejected: true,
      });
      continue;
    }

    const beforeCount = history.undoRecords.length;
    if (assets !== undefined) {
      applyTransaction(history.present, structuredClone(sub.transaction), assets);
    }
    const applied = history.apply(structuredClone(sub.transaction));
    const historyEntriesAdded = history.undoRecords.length - beforeCount;

    // Retrying an identical no-op command must NOT append a duplicate history entry.
    const countAfterFirst = history.undoRecords.length;
    const firstCmd = sub.transaction.commands[0];
    let staleTargetRejected = false;
    let duplicateRetryHistoryEntriesAdded = 0;
    if (firstCmd?.type === 'timeline.retimeClip') {
      const noOpTx: CommandTransaction = {
        label: 'No-op retry',
        commands: [
          {
            type: 'timeline.retimeClip',
            payload: {
              ...firstCmd.payload,
              before: firstCmd.payload.after,
              after: firstCmd.payload.after,
            },
          },
        ],
      };
      history.apply(noOpTx);
      duplicateRetryHistoryEntriesAdded = history.undoRecords.length - countAfterFirst;

      // Attempting a stale-target write (old `before` snapshot against updated head) MUST fail cleanly.
      try {
        history.apply(structuredClone(sub.transaction));
      } catch (err) {
        staleTargetRejected =
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'COMMAND_CONFLICT_STALE_TARGET';
      }
    }

    // Reopen round-trip verifies serialized curve placement, IDs, and compiled timeRemap survive identically.
    const reopened = JSON.parse(JSON.stringify(applied)) as SpikeProject;
    const validReopen = validateSpikeProject(reopened).length === 0;
    const finalClip = reopened.compositions[compositionId]?.tracks
      .find((t) => t.id === trackId)
      ?.clips.find((c): c is VideoClip => c.kind === 'video' && c.id === clipId);
    const liveClip = applied.compositions[compositionId]?.tracks
      .find((t) => t.id === trackId)
      ?.clips.find((c): c is VideoClip => c.kind === 'video' && c.id === clipId);
    const exactReopenShapeAndMapPreserved =
      validReopen &&
      finalClip !== undefined &&
      JSON.stringify(finalClip) === JSON.stringify(liveClip);

    if (finalClip !== undefined) {
      committedClipJsons.push(JSON.stringify(finalClip));
    }

    // Single Undo restores exact initial state; single Redo restores exact applied state.
    const undone = history.undo();
    const exactUndoRestored =
      JSON.stringify(undone) === initialJson && history.undoRecords.length === 0;
    const redone = history.redo();
    const exactRedoRestored =
      JSON.stringify(redone) === JSON.stringify(applied) && history.undoRecords.length === 1;

    outcomes.push({
      route: sub.route,
      committed: true,
      historyEntriesAdded,
      duplicateRetryHistoryEntriesAdded,
      exactUndoRestored,
      exactRedoRestored,
      exactReopenShapeAndMapPreserved,
      staleTargetRejected,
      finalClipSnapshot: finalClip,
    });
  }

  const allRoutesIdenticalSerializedResult =
    committedClipJsons.length <= 1 || new Set(committedClipJsons).size === 1;

  const ok =
    allRoutesIdenticalSerializedResult &&
    outcomes.every((o) =>
      o.committed
        ? o.historyEntriesAdded === 1 &&
          o.duplicateRetryHistoryEntriesAdded === 0 &&
          o.exactUndoRestored &&
          o.exactRedoRestored &&
          o.exactReopenShapeAndMapPreserved &&
          o.staleTargetRejected
        : o.historyEntriesAdded === 0 && o.exactUndoRestored,
    );

  return {
    ok,
    allRoutesIdenticalSerializedResult,
    outcomes,
  };
}
