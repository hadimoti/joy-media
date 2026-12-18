import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  applyCommand,
  applyRecordedTransaction,
  assertAuthoredTimingCompanionSupport,
  CommandError,
  savedTrimSourceAuthority,
  validateCommandEnvelope,
} from '@joy-media/commands';
import type { CommandEnvelope, SpikeCommand } from '@joy-media/commands';
import {
  projectCommandInverse,
  projectCommandTimeline as projectTrackColor,
} from './project-command-projection.js';
import {
  ProjectHeadRequestConflictError,
  StaleProjectHeadError,
  readSavedProjectOperationReceiptFromDatabase,
} from './project-head-store.js';
import type {
  ProjectHeadCommitRequest,
  ProjectHeadReceipt,
  SqliteProjectHeadStore,
} from './project-head-store.js';

type CommandStore = Pick<
  SqliteProjectHeadStore,
  | 'readHead'
  | 'readUndoHead'
  | 'commitWithUndo'
  | 'readGuardedOperationReceipt'
  | 'readCommandHistory'
  | 'adoptLegacyCommandHistory'
>;
export type ProjectCommandHistoryRequest = Omit<CommandEnvelope, 'command'>;
type OperationIdentity = Omit<ProjectHeadCommitRequest, 'bundle'>;

/** Read the exact typed receipt without creating schema, adopting history, or executing a command.
 * The caller must first bind the original folder and validate its lifecycle generation.
 */
export function readExactSqliteProjectCommandReceipt(
  database: DatabaseSync,
  envelope: CommandEnvelope,
): ProjectHeadReceipt | undefined {
  validateCommandEnvelope(envelope);
  const metadata = snapshotMetadata(envelope);
  const command = JSON.parse(canonicalJson(envelope.command)) as SpikeCommand;
  validateCommandEnvelope({ ...metadata, command });
  return readSavedProjectOperationReceiptFromDatabase(
    database,
    operationIdentity(metadata, { kind: 'apply', command }),
  );
}

/** The caller must establish folder binding and admission before checking a receipt. */
export function readSqliteProjectCommandReceipt(
  store: CommandStore,
  envelope: CommandEnvelope,
): ProjectHeadReceipt | undefined {
  validateCommandEnvelope(envelope);
  const request = snapshotMetadata(envelope);
  const oldCommand = JSON.parse(canonicalJson(envelope.command, false)) as SpikeCommand;
  const command = JSON.parse(canonicalJson(oldCommand)) as SpikeCommand;
  validateCommandEnvelope({ ...request, command });
  return resolveCommandReceipt(
    store,
    request,
    oldCommand,
    command,
    operationIdentity(request, { kind: 'apply', command }),
  );
}

/** Apply a command once, recording its inverse and receipt with the SQLite head. */
export function executeSqliteProjectCommand(
  store: CommandStore,
  envelope: CommandEnvelope,
  /** Out-only; valid only after a successful return. */
  attribution?: { disposition?: 'new' | 'replay' },
): ProjectHeadReceipt {
  if (attribution !== undefined) delete attribution.disposition;
  validateCommandEnvelope(envelope);
  const request = snapshotMetadata(envelope);
  const oldCommand = JSON.parse(canonicalJson(envelope.command, false)) as SpikeCommand;
  const command = JSON.parse(canonicalJson(oldCommand)) as SpikeCommand;
  validateCommandEnvelope({ ...request, command });
  const identity = operationIdentity(request, { kind: 'apply', command });
  const replay = resolveCommandReceipt(store, request, oldCommand, command, identity);
  if (replay !== undefined) {
    if (attribution !== undefined) attribution.disposition = 'replay';
    return replay;
  }
  const head = store.readHead(identity.projectId);
  if (head === undefined || head.revision !== identity.expectedRevision) {
    const lateReplay = resolveCommandReceipt(store, request, oldCommand, command, identity);
    if (lateReplay !== undefined) {
      if (attribution !== undefined) attribution.disposition = 'replay';
      return lateReplay;
    }
    throw new StaleProjectHeadError(head?.revision ?? null);
  }
  const applied = applyCommand(
    head.bundle.timeline,
    command,
    head.bundle.visual.assets,
    savedTrimSourceAuthority(head.bundle.visual, head.bundle.timeline),
  );
  if (command.type === 'timeline.retimeClip' && applied.project === head.bundle.timeline)
    throw new CommandError('COMMAND_VALIDATION_NO_CHANGE', 'The clip timing is unchanged.');
  if (applied.project !== head.bundle.timeline)
    assertAuthoredTimingCompanionSupport(head.bundle.timeline, command, {
      before: head.bundle.visual,
      after: head.bundle.visual,
    });
  const inverse = JSON.parse(
    canonicalJson(projectCommandInverse(head.bundle, applied.inverse)),
  ) as SpikeCommand;
  const record = { commands: [command], inverses: [inverse] };
  const resultBundle = projectTrackColor(head.bundle, applied.project, command);
  const undone = applyRecordedTransaction(applied.project, record, 'undo');
  const redone = applyRecordedTransaction(undone, record, 'redo');
  if (
    canonicalJson(projectTrackColor(resultBundle, undone, inverse)) !==
      canonicalJson(head.bundle) ||
    canonicalJson(
      projectTrackColor(projectTrackColor(resultBundle, undone, inverse), redone, command),
    ) !== canonicalJson(resultBundle)
  ) {
    throw new CommandError('COMMAND_HISTORY_INVERSE_MISMATCH', 'command cannot be undone exactly');
  }
  try {
    return store.commitWithUndo(
      { ...identity, bundle: resultBundle },
      { kind: 'apply', command, inverse },
      attribution,
    );
  } catch (error) {
    if (attribution !== undefined) delete attribution.disposition;
    if (!(error instanceof ProjectHeadRequestConflictError)) throw error;
    const concurrent = resolveCommandReceipt(store, request, oldCommand, command, identity);
    if (concurrent !== undefined) {
      if (attribution !== undefined) attribution.disposition = 'replay';
      return concurrent;
    }
    throw error;
  }
}

function resolveCommandReceipt(
  store: CommandStore,
  request: ProjectCommandHistoryRequest,
  oldCommand: SpikeCommand,
  command: SpikeCommand,
  identity: OperationIdentity,
): ProjectHeadReceipt | undefined {
  try {
    return store.readGuardedOperationReceipt(identity);
  } catch (error) {
    if (!(error instanceof ProjectHeadRequestConflictError)) throw error;
    return reconcileLegacyCommand(store, request, oldCommand, command, identity, error);
  }
}

function reconcileLegacyCommand(
  store: CommandStore,
  request: ProjectCommandHistoryRequest,
  oldCommand: SpikeCommand,
  command: SpikeCommand,
  identity: OperationIdentity,
  conflict: ProjectHeadRequestConflictError,
): ProjectHeadReceipt {
  const legacy: OperationIdentity = {
    ...identity,
    operationDigest: createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          actor: { type: request.actor.type, id: request.actor.id },
          command: oldCommand,
        }),
      )
      .digest('hex'),
  };
  let receipt: ProjectHeadReceipt | undefined;
  try {
    receipt = store.readGuardedOperationReceipt(legacy);
  } catch (error) {
    if (!(error instanceof ProjectHeadRequestConflictError)) throw error;
    // Another identical retry may have adopted the receipt while we looked it up.
    const adopted = store.readGuardedOperationReceipt(identity);
    if (adopted !== undefined) return adopted;
    throw conflict;
  }
  if (receipt === undefined) throw conflict;
  const head = store.readHead(identity.projectId);
  const base = store.readUndoHead(identity.projectId, receipt.resultingRevision);
  if (
    head?.revision !== receipt.resultingRevision ||
    base?.revision !== identity.expectedRevision
  ) {
    return adoptedReceiptOrConflict(store, identity, conflict);
  }
  let inverse: SpikeCommand;
  try {
    const applied = applyCommand(base.bundle.timeline, command);
    inverse = JSON.parse(canonicalJson(applied.inverse)) as SpikeCommand;
    const record = { commands: [command], inverses: [inverse] };
    const undone = applyRecordedTransaction(applied.project, record, 'undo');
    const redone = applyRecordedTransaction(undone, record, 'redo');
    if (
      canonicalJson({ ...base.bundle, timeline: applied.project }) !== canonicalJson(head.bundle) ||
      canonicalJson(undone) !== canonicalJson(base.bundle.timeline) ||
      canonicalJson(redone) !== canonicalJson(applied.project)
    )
      throw conflict;
  } catch {
    return adoptedReceiptOrConflict(store, identity, conflict);
  }
  return store.adoptLegacyCommandHistory(legacy, identity, {
    baseBundleJson: JSON.stringify(base.bundle),
    resultBundleJson: JSON.stringify(head.bundle),
    command,
    inverse,
  });
}

function adoptedReceiptOrConflict(
  store: CommandStore,
  identity: OperationIdentity,
  conflict: ProjectHeadRequestConflictError,
): ProjectHeadReceipt {
  try {
    const adopted = store.readGuardedOperationReceipt(identity);
    if (adopted !== undefined) return adopted;
  } catch (error) {
    if (!(error instanceof ProjectHeadRequestConflictError)) throw error;
  }
  throw conflict;
}

export function undoSqliteProjectCommand(
  store: CommandStore,
  request: ProjectCommandHistoryRequest,
): ProjectHeadReceipt {
  return changeHistory(store, request, 'undo');
}

export function redoSqliteProjectCommand(
  store: CommandStore,
  request: ProjectCommandHistoryRequest,
): ProjectHeadReceipt {
  return changeHistory(store, request, 'redo');
}

function changeHistory(
  store: CommandStore,
  request: ProjectCommandHistoryRequest,
  direction: 'undo' | 'redo',
): ProjectHeadReceipt {
  // Use the same metadata validation as a command envelope; this placeholder is never applied.
  validateCommandEnvelope({
    ...request,
    command: { type: 'timeline.renameTrack', payload: { compositionId: '_', trackId: '_' } },
  });
  const metadata = snapshotMetadata(request);
  validateCommandEnvelope({
    ...metadata,
    command: { type: 'timeline.renameTrack', payload: { compositionId: '_', trackId: '_' } },
  });
  const identity = operationIdentity(metadata, { kind: direction });
  const replay = store.readGuardedOperationReceipt(identity);
  if (replay !== undefined) return replay;
  const head = store.readHead(identity.projectId);
  if (head === undefined || head.revision !== identity.expectedRevision) {
    return replayOrStale(store, identity, head?.revision ?? null);
  }
  const entry = store.readCommandHistory(identity.projectId, head.revision, direction);
  if (entry === undefined) {
    const currentRevision = store.readHead(identity.projectId)?.revision ?? null;
    if (currentRevision !== identity.expectedRevision) {
      return replayOrStale(store, identity, currentRevision);
    }
    throw new CommandError('COMMAND_HISTORY_EMPTY', `nothing to ${direction}`);
  }
  const timeline = applyRecordedTransaction(
    head.bundle.timeline,
    { commands: [entry.command], inverses: [entry.inverse] },
    direction,
  );
  return store.commitWithUndo(
    {
      ...identity,
      bundle: projectTrackColor(
        head.bundle,
        timeline,
        direction === 'undo' ? entry.inverse : entry.command,
      ),
    },
    { kind: direction, position: entry.position },
  );
}

function snapshotMetadata(request: ProjectCommandHistoryRequest): ProjectCommandHistoryRequest {
  const actor = request.actor;
  return {
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    requestId: request.requestId,
    actor: { type: actor.type, id: actor.id },
  };
}

function replayOrStale(
  store: CommandStore,
  identity: OperationIdentity,
  currentRevision: string | null,
): ProjectHeadReceipt {
  const replay = store.readGuardedOperationReceipt(identity);
  if (replay !== undefined) return replay;
  throw new StaleProjectHeadError(currentRevision);
}

function operationIdentity(
  request: ProjectCommandHistoryRequest,
  operation:
    { readonly kind: 'apply'; readonly command: SpikeCommand } | { readonly kind: 'undo' | 'redo' },
): OperationIdentity {
  const operationDigest = createHash('sha256')
    .update(
      canonicalJson({
        version: 1,
        actor: { type: request.actor.type, id: request.actor.id },
        operation,
      }),
    )
    .digest('hex');
  return {
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    requestKey: request.requestId,
    policyDigest: 'project-command-v1',
    operationDigest,
  };
}

/** Snapshot the same JSON data that is hashed and applied, without invoking toJSON hooks. */
function canonicalJson(input: unknown, sortKeys = true): string {
  const seen = new Set<object>();
  function copy(value: unknown, depth: number): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object' || depth > 128 || seen.has(value)) {
      throw new CommandError(
        'COMMAND_VALIDATION_INVALID_JSON',
        'command contains unsupported JSON data',
      );
    }
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      throw new CommandError(
        'COMMAND_VALIDATION_INVALID_JSON',
        'command must contain plain JSON objects',
      );
    }
    seen.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    let result: unknown;
    if (Array.isArray(value)) {
      result = Array.from({ length: value.length }, (_, index) => {
        const descriptor = descriptors[String(index)];
        if (descriptor === undefined || !('value' in descriptor)) {
          throw new CommandError(
            'COMMAND_VALIDATION_INVALID_JSON',
            'command contains an invalid array',
          );
        }
        return copy(descriptor.value, depth + 1);
      });
    } else {
      const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const keys = Object.keys(descriptors);
      if (sortKeys) keys.sort();
      for (const key of keys) {
        const descriptor = descriptors[key]!;
        if (!descriptor.enumerable) continue;
        if (!('value' in descriptor)) {
          throw new CommandError('COMMAND_VALIDATION_INVALID_JSON', 'command contains an accessor');
        }
        if (descriptor.value !== undefined) object[key] = copy(descriptor.value, depth + 1);
      }
      result = object;
    }
    seen.delete(value);
    return result;
  }
  const serialized = JSON.stringify(copy(input, 0));
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > 32 * 1024 * 1024) {
    throw new CommandError(
      'COMMAND_VALIDATION_INVALID_JSON',
      'command JSON exceeds its size limit',
    );
  }
  return serialized;
}
