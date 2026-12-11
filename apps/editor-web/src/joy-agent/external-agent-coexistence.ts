import { applyTransaction, CommandError, type SpikeCommand } from '@joy-media/commands';
import type { Clip, Composition, SpikeProject, Track } from '@joy-media/project-schema';
import { canonicalJson, sha256Hex } from '@joy-media/workflow-engine';
import type { EditorSession } from '../editor-session.js';
import type { ExecutionReceipt } from '../execution-receipt.js';

export type ExternalAgentConflictPolicy = 'reject' | 'rebase-non-overlapping';

export interface CoexistenceAgentIdentity {
  readonly agentId: string;
  readonly slotId?: string;
  readonly routeKind: 'cli-session' | 'local-loopback' | 'oauth' | 'api-key';
  readonly modelId: string;
}

export interface ExternalAgentApplyRequest {
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly expectedRevision: string;
  readonly label: string;
  readonly commands: readonly SpikeCommand[];
  readonly conflictPolicy?: ExternalAgentConflictPolicy;
  readonly agent?: CoexistenceAgentIdentity;
}

export interface CommittedExternalAgentTurn {
  readonly executionId: string;
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly label: string;
  readonly agent: CoexistenceAgentIdentity;
  readonly expectedRevision: string;
  readonly appliedBaseRevision: string;
  readonly resultRevision: string;
  readonly rebased: boolean;
  readonly receipt: ExecutionReceipt;
  readonly inverses: readonly SpikeCommand[];
  readonly targetEntityIds: readonly string[];
  readonly undone: boolean;
}

export type ExternalAgentApplyResult =
  | {
      readonly ok: true;
      readonly status: 'committed' | 'rebased' | 'replayed';
      readonly idempotentReplay: boolean;
      readonly turn: CommittedExternalAgentTurn;
      readonly receipt: ExecutionReceipt;
      readonly inverses: readonly SpikeCommand[];
      readonly preservedHumanEntityIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: 'conflict' | 'error';
      readonly code: 'REVISION_CONFLICT' | 'COMMAND_FAILED';
      readonly expectedRevision: string;
      readonly currentRevision: string;
      readonly overlappingEntityIds: readonly string[];
      readonly reason: string;
    };

export type ExternalAgentUndoResult =
  | {
      readonly ok: true;
      readonly executionId: string;
      readonly beforeRevision: string;
      readonly afterRevision: string;
      readonly undoneBy: 'stack-undo' | 'inverse-commands';
      readonly inverses: readonly SpikeCommand[];
    }
  | {
      readonly ok: false;
      readonly code: 'TURN_NOT_FOUND' | 'ALREADY_UNDONE' | 'UNDO_UNAVAILABLE' | 'UNDO_FAILED';
      readonly reason: string;
    };

export type ExternalAgentLocalRpcRequest =
  | { readonly method: 'inspectProject' }
  | { readonly method: 'applyCommands'; readonly params: ExternalAgentApplyRequest }
  | {
      readonly method: 'undoTurn';
      readonly params: {
        readonly executionId: string;
        readonly allowInverseCompensation?: boolean;
      };
    }
  | {
      readonly method: 'switchAgent';
      readonly params: { readonly agent: CoexistenceAgentIdentity };
    };

interface ModifiedEntitiesDiff {
  readonly clipIds: ReadonlySet<string>;
  readonly trackPropertyIds: ReadonlySet<string>;
  readonly allEntityIds: readonly string[];
}

/**
 * Coordinates concurrent external-agent local-transport commands alongside live
 * human edits on an `EditorSession`, enforcing CAS revision checks, verified
 * non-overlapping rebases, idempotent receipts, exact inverses, and model switches.
 */
export class ExternalAgentCoexistenceController {
  readonly #session: EditorSession;
  readonly #snapshotsByRevision = new Map<string, SpikeProject>();
  readonly #turnsByIdempotency = new Map<string, CommittedExternalAgentTurn>();
  readonly #turnsByExecution = new Map<string, CommittedExternalAgentTurn>();
  readonly #agentSwitchHistory: CoexistenceAgentIdentity[] = [];
  #activeAgent: CoexistenceAgentIdentity;

  constructor(session: EditorSession, initialAgent: CoexistenceAgentIdentity) {
    this.#session = session;
    this.#activeAgent = { ...initialAgent };
    this.#agentSwitchHistory.push(this.#activeAgent);
    this.recordObservedRevision();
  }

  get activeAgent(): CoexistenceAgentIdentity {
    return this.#activeAgent;
  }

  get agentSwitchHistory(): readonly CoexistenceAgentIdentity[] {
    return this.#agentSwitchHistory;
  }

  /** Captures the current `EditorSession` timeline snapshot under its revision ID for later diff/rebase checks. */
  recordObservedRevision(): string {
    const rev = this.#session.projectRevisionId;
    if (!this.#snapshotsByRevision.has(rev)) {
      this.#snapshotsByRevision.set(rev, structuredClone(this.#session.timelineProject));
    }
    return rev;
  }

  switchAgent(nextAgent: CoexistenceAgentIdentity): CoexistenceAgentIdentity {
    this.#activeAgent = { ...nextAgent };
    this.#agentSwitchHistory.push(this.#activeAgent);
    return this.#activeAgent;
  }

  inspectProject(): {
    readonly projectId: string;
    readonly revision: string;
    readonly activeAgent: CoexistenceAgentIdentity;
    readonly compositions: Readonly<Record<string, Composition>>;
  } {
    this.recordObservedRevision();
    return Object.freeze({
      projectId: this.#session.timelineProject.id,
      revision: this.#session.projectRevisionId,
      activeAgent: this.#activeAgent,
      compositions: this.#session.timelineProject.compositions,
    });
  }

  applyCommands(request: ExternalAgentApplyRequest): ExternalAgentApplyResult {
    this.recordObservedRevision();

    const cached = this.#turnsByIdempotency.get(request.idempotencyKey);
    if (cached !== undefined) {
      return {
        ok: true,
        status: 'replayed',
        idempotentReplay: true,
        turn: cached,
        receipt: cached.receipt,
        inverses: cached.inverses,
        preservedHumanEntityIds: [],
      };
    }

    const currentRevision = this.#session.projectRevisionId;
    const conflictPolicy = request.conflictPolicy ?? 'reject';
    const agent = request.agent ?? this.#activeAgent;
    const targets = extractCommandTargets(request.commands);
    let rebased = false;
    let preservedHumanEntityIds: readonly string[] = [];

    if (request.expectedRevision !== currentRevision) {
      if (conflictPolicy === 'reject') {
        return {
          ok: false,
          status: 'conflict',
          code: 'REVISION_CONFLICT',
          expectedRevision: request.expectedRevision,
          currentRevision,
          overlappingEntityIds: targets.allIds,
          reason: `Revision mismatch: expected ${request.expectedRevision}, current ${currentRevision}.`,
        };
      }

      const baseSnapshot = this.#snapshotsByRevision.get(request.expectedRevision);
      if (baseSnapshot === undefined) {
        return {
          ok: false,
          status: 'conflict',
          code: 'REVISION_CONFLICT',
          expectedRevision: request.expectedRevision,
          currentRevision,
          overlappingEntityIds: targets.allIds,
          reason: `Cannot rebase from unknown revision ${request.expectedRevision}.`,
        };
      }

      const humanDiff = diffModifiedEntities(baseSnapshot, this.#session.timelineProject);
      const overlapping: string[] = [];
      for (const clipId of targets.clipIds) {
        if (humanDiff.clipIds.has(clipId)) overlapping.push(clipId);
      }
      for (const trackId of targets.trackPropertyIds) {
        if (humanDiff.trackPropertyIds.has(trackId)) overlapping.push(trackId);
      }
      if (overlapping.length > 0) {
        return {
          ok: false,
          status: 'conflict',
          code: 'REVISION_CONFLICT',
          expectedRevision: request.expectedRevision,
          currentRevision,
          overlappingEntityIds: overlapping,
          reason: `Concurrent human edit overlaps entity IDs: ${overlapping.join(', ')}.`,
        };
      }

      rebased = true;
      preservedHumanEntityIds = humanDiff.allEntityIds;
    }

    const beforeProject = this.#session.timelineProject;
    let dryRun: ReturnType<typeof applyTransaction>;
    try {
      dryRun = applyTransaction(beforeProject, {
        label: request.label,
        commands: request.commands,
      });
    } catch (error) {
      const reason =
        error instanceof CommandError ? `${error.code}: ${error.message}` : String(error);
      return {
        ok: false,
        status: rebased ? 'conflict' : 'error',
        code: rebased ? 'REVISION_CONFLICT' : 'COMMAND_FAILED',
        expectedRevision: request.expectedRevision,
        currentRevision,
        overlappingEntityIds: rebased ? targets.allIds : [],
        reason,
      };
    }

    const executionDigest = sha256Hex(
      canonicalJson({
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
        commands: request.commands,
      }),
    );
    const executionId = `ext-${sha256Hex(
      canonicalJson({
        projectId: this.#session.timelineProject.id,
        idempotencyKey: request.idempotencyKey,
      }),
    ).slice(0, 24)}`;

    const changedEntityIds =
      targets.allIds.length > 0
        ? targets.allIds
        : [this.#session.timelineProject.rootCompositionId];
    const receipt = this.#session.commitAgentCompound(
      request.label,
      { timeline: { label: request.label, commands: request.commands } },
      {
        executionId,
        operationDigest: executionDigest,
        baseRevision: currentRevision,
        changedEntityIds,
      },
    );
    this.recordObservedRevision();

    const turn: CommittedExternalAgentTurn = {
      executionId: receipt.executionId,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      label: request.label,
      agent: { ...agent },
      expectedRevision: request.expectedRevision,
      appliedBaseRevision: currentRevision,
      resultRevision: receipt.resultRevision,
      rebased,
      receipt,
      inverses: dryRun.record.inverses,
      targetEntityIds: changedEntityIds,
      undone: false,
    };

    this.#turnsByIdempotency.set(request.idempotencyKey, turn);
    this.#turnsByExecution.set(turn.executionId, turn);

    return {
      ok: true,
      status: rebased ? 'rebased' : 'committed',
      idempotentReplay: false,
      turn,
      receipt,
      inverses: turn.inverses,
      preservedHumanEntityIds,
    };
  }

  undoTurn(
    executionId: string,
    options: { readonly allowInverseCompensation?: boolean } = {},
  ): ExternalAgentUndoResult {
    const turn = this.#turnsByExecution.get(executionId);
    if (turn === undefined) {
      return {
        ok: false,
        code: 'TURN_NOT_FOUND',
        reason: `Turn '${executionId}' was not found.`,
      };
    }
    if (turn.undone) {
      return {
        ok: false,
        code: 'ALREADY_UNDONE',
        reason: `Turn '${executionId}' was already undone.`,
      };
    }

    const beforeRevision = this.#session.projectRevisionId;
    const isTopOfUndoStack =
      this.#session.canUndo &&
      beforeRevision === turn.resultRevision &&
      this.#session.historyEntries.at(-1)?.label === turn.label;

    if (isTopOfUndoStack) {
      this.#session.undo();
      this.recordObservedRevision();
      const updated: CommittedExternalAgentTurn = { ...turn, undone: true };
      this.#turnsByIdempotency.set(turn.idempotencyKey, updated);
      this.#turnsByExecution.set(turn.executionId, updated);
      return {
        ok: true,
        executionId,
        beforeRevision,
        afterRevision: this.#session.projectRevisionId,
        undoneBy: 'stack-undo',
        inverses: turn.inverses,
      };
    }

    if (options.allowInverseCompensation !== true) {
      return {
        ok: false,
        code: 'UNDO_UNAVAILABLE',
        reason: `Turn '${executionId}' is no longer at top of history stack (current revision ${beforeRevision}).`,
      };
    }

    try {
      this.#session.dispatchTimeline({
        label: `Undo ${turn.label}`,
        commands: turn.inverses,
      });
      this.recordObservedRevision();
      const updated: CommittedExternalAgentTurn = { ...turn, undone: true };
      this.#turnsByIdempotency.set(turn.idempotencyKey, updated);
      this.#turnsByExecution.set(turn.executionId, updated);
      return {
        ok: true,
        executionId,
        beforeRevision,
        afterRevision: this.#session.projectRevisionId,
        undoneBy: 'inverse-commands',
        inverses: turn.inverses,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'UNDO_FAILED',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  handleLocalTransportRequest(request: ExternalAgentLocalRpcRequest): unknown {
    switch (request.method) {
      case 'inspectProject':
        return this.inspectProject();
      case 'applyCommands':
        return this.applyCommands(request.params);
      case 'undoTurn':
        return this.undoTurn(request.params.executionId, {
          ...(request.params.allowInverseCompensation === undefined
            ? {}
            : { allowInverseCompensation: request.params.allowInverseCompensation }),
        });
      case 'switchAgent':
        return this.switchAgent(request.params.agent);
    }
  }
}

function extractCommandTargets(commands: readonly SpikeCommand[]): {
  readonly clipIds: ReadonlySet<string>;
  readonly trackPropertyIds: ReadonlySet<string>;
  readonly allIds: readonly string[];
} {
  const clipIds = new Set<string>();
  const trackPropertyIds = new Set<string>();

  for (const command of commands) {
    const payload = command.payload as unknown as Record<string, unknown>;
    if (typeof payload.clipId === 'string') clipIds.add(payload.clipId);
    if (typeof payload.firstClipId === 'string') clipIds.add(payload.firstClipId);
    if (typeof payload.secondClipId === 'string') clipIds.add(payload.secondClipId);
    if (typeof payload.newClipId === 'string') clipIds.add(payload.newClipId);
    if (
      typeof payload.clip === 'object' &&
      payload.clip !== null &&
      typeof (payload.clip as { readonly id?: unknown }).id === 'string'
    ) {
      clipIds.add((payload.clip as { readonly id: string }).id);
    }
    if (Array.isArray(payload.moves)) {
      for (const move of payload.moves) {
        if (
          typeof move === 'object' &&
          move !== null &&
          typeof (move as { readonly clipId?: unknown }).clipId === 'string'
        ) {
          clipIds.add((move as { readonly clipId: string }).clipId);
        }
      }
    }
    if (typeof payload.trackId === 'string') {
      if (
        command.type.startsWith('track.') ||
        command.type === 'timeline.renameTrack' ||
        command.type === 'timeline.reorderTrack'
      ) {
        trackPropertyIds.add(payload.trackId);
      }
    }
  }

  return {
    clipIds,
    trackPropertyIds,
    allIds: [...new Set([...clipIds, ...trackPropertyIds])],
  };
}

function diffModifiedEntities(base: SpikeProject, current: SpikeProject): ModifiedEntitiesDiff {
  const clipIds = new Set<string>();
  const trackPropertyIds = new Set<string>();

  const baseClips = new Map<string, Clip>();
  const currentClips = new Map<string, Clip>();
  const baseTracks = new Map<string, Track>();
  const currentTracks = new Map<string, Track>();

  for (const comp of Object.values(base.compositions)) {
    for (const track of comp.tracks) {
      baseTracks.set(track.id, track);
      for (const clip of track.clips) baseClips.set(clip.id, clip);
    }
  }
  for (const comp of Object.values(current.compositions)) {
    for (const track of comp.tracks) {
      currentTracks.set(track.id, track);
      for (const clip of track.clips) currentClips.set(clip.id, clip);
    }
  }

  for (const [id, clip] of baseClips) {
    const next = currentClips.get(id);
    if (next === undefined || canonicalJson(clip) !== canonicalJson(next)) {
      clipIds.add(id);
    }
  }
  for (const id of currentClips.keys()) {
    if (!baseClips.has(id)) clipIds.add(id);
  }

  for (const [id, track] of baseTracks) {
    const next = currentTracks.get(id);
    if (next === undefined || trackMetaKey(track) !== trackMetaKey(next)) {
      trackPropertyIds.add(id);
    }
  }
  for (const id of currentTracks.keys()) {
    if (!baseTracks.has(id)) trackPropertyIds.add(id);
  }

  return {
    clipIds,
    trackPropertyIds,
    allEntityIds: [...new Set([...clipIds, ...trackPropertyIds])],
  };
}

function trackMetaKey(track: Track): string {
  const { clips: _clips, ...meta } = track;
  return canonicalJson(meta);
}
