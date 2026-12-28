/**
 * Transactions and undo/redo history (master plan §11.3–§11.5, ADR-0003).
 *
 * A transaction is an atomic ordered group of commands forming one undo step.
 * Because projects are immutable, rollback is free: any failure mid-transaction
 * simply discards the intermediate value. Undo applies recorded inverses (in
 * reverse order); redo re-applies the original commands.
 */

import {
  readVideoMaskSourceMap,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import type { SpikeCommand, TrimSourceAuthority } from './commands.js';
import {
  findSavedMediaOverrun,
  fitsUnknownRateWindow,
  hasUnknownTimedMediaDuration,
  type TrimMediaAssets,
} from './media-trim.js';
import { applyCommand, CommandError } from './commands.js';

export interface CommandTransaction {
  readonly label: string;
  readonly commands: readonly SpikeCommand[];
  /** Continuous interactions with the same key collapse into one undo entry. */
  readonly coalesceKey?: string;
}

export interface TransactionRecord {
  readonly label: string;
  readonly commands: readonly SpikeCommand[];
  /** Inverses in application order for undo (i.e. already reversed). */
  readonly inverses: readonly SpikeCommand[];
  readonly coalesceKey?: string;
}

export interface TransactionResult {
  readonly project: SpikeProject;
  readonly record: TransactionRecord;
}

export interface HistoryMutation {
  readonly project: SpikeProject;
  readonly record: TransactionRecord;
}

/** A rational rate edit can grow in timeline time without adding source samples. */
function proveUnknownRateTail(
  project: SpikeProject,
  commands: readonly SpikeCommand[],
  assets: TrimMediaAssets | undefined,
): SpikeCommand | undefined {
  if (!assets || commands.length < 2) return undefined;
  const trim = commands.find((c) => c.type === 'timeline.trimClipEnd');
  if (!trim) return undefined;
  const rate = commands.find((c) => {
    if (c.type !== 'timeline.setClipRate' || c.payload.preserveSourceRange !== false) return false;
    const { compositionId, trackId, clipId } = c.payload;
    const clip = project.compositions[compositionId]?.tracks
      .find((t) => t.id === trackId)
      ?.clips.find((item) => item.id === clipId);
    if (clip?.kind !== 'video') return false;
    const asset = assets[clip.assetId];
    return !asset || hasUnknownTimedMediaDuration(asset);
  });
  if (rate?.type !== 'timeline.setClipRate') return undefined;

  const { compositionId, trackId, clipId, playbackRate } = rate.payload;
  const track = project.compositions[compositionId]?.tracks.find((item) => item.id === trackId);
  const clip = track?.clips.find((item) => item.id === clipId);
  if (clip?.kind !== 'video') return undefined;
  const asset = assets[clip.assetId];

  const sameTarget =
    trim.payload.compositionId === compositionId &&
    trim.payload.trackId === trackId &&
    trim.payload.clipId === clipId;
  if (
    commands.length === 2 &&
    commands[0] === rate &&
    (asset
      ? asset.id === clip.assetId && asset.originalIdentity === undefined
      : trim.payload.newEndUs <= clip.startUs + clip.durationUs) &&
    track?.locked !== true &&
    !project.linkGroups?.some(
      (group) => group.compositionId === compositionId && group.clipIds.includes(clipId),
    ) &&
    sameTarget &&
    fitsUnknownRateWindow(clip, playbackRate, trim.payload.newEndUs)
  )
    return trim;
  throw new CommandError(
    'COMMAND_VALIDATION_SOURCE_BOUNDARY',
    `rate trim would change the unverified source range of clip "${clipId}"`,
  );
}

/** Check prospective paired writes. Exact recorded Undo/Redo need not re-admit old media state. */
export function assertAuthoredTimingCompanionSupport(
  timeline: SpikeProject,
  command: SpikeCommand,
  visual: { readonly before: JoyProjectV1; readonly after: JoyProjectV1 },
): void {
  let ids: readonly string[];
  switch (command.type) {
    case 'timeline.setClipAsset':
      if (command.payload.curveReplacement === undefined) return;
      ids = [command.payload.clipId];
      break;
    case 'timeline.retimeClip':
      // Returning to legacy timing is permitted even if a companion was added
      // since authoring. It removes the unsupported combination.
      if (command.payload.after.speedCurve === undefined) return;
      ids = [command.payload.clipId];
      break;
    case 'timeline.trimClipStart':
    case 'timeline.trimClipEnd':
    case 'timeline.splitClip': {
      const { compositionId, trackId, clipId } = command.payload;
      const clip = timeline.compositions[compositionId]?.tracks
        .find((track) => track.id === trackId)
        ?.clips.find((item) => item.id === clipId);
      if (clip?.kind !== 'video' || clip.speedCurve === undefined) return;
      ids = command.type === 'timeline.splitClip' ? [clipId, command.payload.newClipId] : [clipId];
      break;
    }
    default:
      return;
  }
  for (const document of [visual.before, visual.after]) {
    const masks = readVideoMaskSourceMap(document);
    if (
      ids.some(
        (id) => Object.hasOwn(masks, id) || document.audio?.clips[id]?.sourceAssetId !== undefined,
      ) ||
      document.transitions?.some(
        (transition) => ids.includes(transition.leftClipId) || ids.includes(transition.rightClipId),
      )
    )
      throw new CommandError(
        'COMMAND_VALIDATION_UNSUPPORTED',
        'Authored retime, split or trim requires a standalone clip without a mask, transition or replacement audio.',
      );
  }
}

/** Applies all commands atomically. Throws (leaving the input untouched) if any command fails. */
export function applyTransaction(
  project: SpikeProject,
  transaction: CommandTransaction,
  trimMediaAssets?: TrimMediaAssets,
  authority?: TrimSourceAuthority,
  visual?: { readonly before: JoyProjectV1; readonly after: JoyProjectV1 },
): TransactionResult {
  if (transaction.commands.length === 0) {
    throw new CommandError('COMMAND_VALIDATION_EMPTY_TRANSACTION', 'a transaction needs commands');
  }
  const provenRateTail = proveUnknownRateTail(project, transaction.commands, trimMediaAssets);
  let current = project;
  const inverses: SpikeCommand[] = [];
  for (const command of transaction.commands) {
    // Per-edge validation would compare this tail with the intermediate rate
    // edit. The proof compares it with the original placement instead.
    const assets = command === provenRateTail ? undefined : trimMediaAssets;
    if (authority && command.type === 'timeline.setClipRate') {
      const { compositionId, trackId, clipId } = command.payload;
      const clip = current.compositions[compositionId]?.tracks
        .find((t) => t.id === trackId)
        ?.clips.find((c) => c.id === clipId);
      if (clip?.kind === 'video' && authority(command.payload, clip) === 'unverified')
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          'Cannot retime an unverified media source',
        );
    }
    const result = applyCommand(current, command, assets, authority);
    if (visual && result.project !== current)
      assertAuthoredTimingCompanionSupport(current, command, visual);
    current = result.project;
    inverses.unshift(result.inverse);
  }
  // A rate change can be paired with a compensating trim. Validate the final
  // mapping before recording history, not an intermediate command result.
  if (
    trimMediaAssets &&
    current !== project &&
    findSavedMediaOverrun(
      { timeline: project, assets: trimMediaAssets, visual: visual?.before },
      { timeline: current, assets: visual?.after.assets ?? trimMediaAssets, visual: visual?.after },
    )
  )
    throw new CommandError(
      'COMMAND_VALIDATION_SOURCE_BOUNDARY',
      'The media edit would exceed its known source duration.',
    );
  return {
    project: current,
    // Keep the inverse and replay commands independent of caller-owned objects
    // and of any objects retained in the resulting project.
    record: structuredClone({
      label: transaction.label,
      commands: [...transaction.commands],
      inverses,
      ...(transaction.coalesceKey === undefined ? {} : { coalesceKey: transaction.coalesceKey }),
    }),
  };
}

/** Apply a persisted record without sharing its commands with the resulting project. */
export function applyRecordedTransaction(
  project: SpikeProject,
  record: Pick<TransactionRecord, 'commands' | 'inverses'>,
  direction: 'undo' | 'redo',
): SpikeProject {
  let current = project;
  const commands = structuredClone(direction === 'undo' ? record.inverses : record.commands);
  for (const command of commands) {
    current = applyCommand(current, command).project;
  }
  return current;
}

/**
 * Single-user linear undo/redo (§11.5). A new transaction clears the redo stack.
 * Exposed projects are shared views and must be treated as immutable by callers.
 */
export class ProjectHistory {
  #present: SpikeProject;
  readonly #undo: TransactionRecord[] = [];
  readonly #redo: TransactionRecord[] = [];
  // Only a successful apply can start or extend a coalescing sequence.
  #canCoalesce = false;

  constructor(initial: SpikeProject) {
    this.#present = structuredClone(initial);
  }

  get present(): SpikeProject {
    return this.#present;
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /** Label of the transaction that undo would revert (§11.5 "explain what will be undone"). */
  get undoLabel(): string | undefined {
    return this.#undo[this.#undo.length - 1]?.label;
  }

  /** Label of the transaction that redo would re-apply. */
  get redoLabel(): string | undefined {
    return this.#redo[this.#redo.length - 1]?.label;
  }

  /** Returns detached undo records (newest first, most recent at index 0). */
  get undoRecords(): readonly TransactionRecord[] {
    return structuredClone([...this.#undo].reverse());
  }

  /** Returns detached redo records (newest first, most recent at index 0). */
  get redoRecords(): readonly TransactionRecord[] {
    return structuredClone([...this.#redo].reverse());
  }

  /** Number of undo entries currently retained. */
  get undoCount(): number {
    return this.#undo.length;
  }

  /** Drops the oldest undo entry when an outer session bounds history depth. */
  evictOldestUndo(): void {
    this.#undo.shift();
  }

  apply(transaction: CommandTransaction): SpikeProject {
    // Command handlers can retain payload objects in the resulting project.
    const { label, commands, coalesceKey } = transaction;
    const result = applyTransaction(this.#present, {
      label,
      commands: structuredClone(commands),
      ...(coalesceKey === undefined ? {} : { coalesceKey }),
    });
    if (
      result.project === this.#present &&
      commands.every(
        (command) =>
          command.type === 'timeline.retimeClip' ||
          command.type === 'timeline.trimClipStart' ||
          command.type === 'timeline.trimClipEnd',
      )
    ) {
      return this.#present;
    }
    this.#present = result.project;
    const previous = this.#undo[this.#undo.length - 1];
    if (
      this.#canCoalesce &&
      result.record.coalesceKey !== undefined &&
      previous !== undefined &&
      previous.coalesceKey === result.record.coalesceKey
    ) {
      this.#undo[this.#undo.length - 1] = {
        label: result.record.label,
        commands: [...previous.commands, ...result.record.commands],
        inverses: [...result.record.inverses, ...previous.inverses],
        coalesceKey: result.record.coalesceKey,
      };
    } else {
      this.#undo.push(result.record);
    }
    this.#redo.length = 0;
    this.#canCoalesce = true;
    return this.#present;
  }

  undo(): SpikeProject {
    return this.undoWithRecord().project;
  }

  /** Exposes the applied inverses so a durable editor log can record an undo. */
  undoWithRecord(): HistoryMutation {
    const record = this.#undo[this.#undo.length - 1];
    if (record === undefined) {
      throw new CommandError('COMMAND_HISTORY_EMPTY', 'nothing to undo');
    }
    const returnedRecord = structuredClone(record);
    const current = applyRecordedTransaction(this.#present, record, 'undo');
    this.#undo.pop();
    this.#present = current;
    this.#redo.push(record);
    this.#canCoalesce = false;
    return { project: this.#present, record: returnedRecord };
  }

  redo(): SpikeProject {
    return this.redoWithRecord().project;
  }

  /** Exposes the reapplied commands so a durable editor log can record a redo. */
  redoWithRecord(): HistoryMutation {
    const record = this.#redo[this.#redo.length - 1];
    if (record === undefined) {
      throw new CommandError('COMMAND_HISTORY_EMPTY', 'nothing to redo');
    }
    const returnedRecord = structuredClone(record);
    const current = applyRecordedTransaction(this.#present, record, 'redo');
    this.#redo.pop();
    this.#present = current;
    this.#undo.push(record);
    this.#canCoalesce = false;
    return { project: this.#present, record: returnedRecord };
  }
}
