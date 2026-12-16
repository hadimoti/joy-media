/**
 * Conditional receipt-card Undo bound to the actual durable history entry (`6B.2-03`).
 *
 * Guarantees:
 * - Policy step IDs (`policyStepId`) remain strictly distinct from monotonically
 *   increasing committed history entry IDs (`committedHistoryEntryId` / `committedHistorySequence`).
 * - Never derives committed history identity from `cursor + 1`, chat messages, or execution ID alone.
 * - Evaluates execution receipt, project & writer ownership, operation digest, committed result
 *   revision, and actual top history identity TOGETHER before applying an inverse.
 * - Reads back the restored revision before reporting `'reverted'`; pending persistence remains
 *   `'pending'`, never `'reverted'`.
 * - Branch sequences (`A -> B -> Undo B -> C`), redo, repeated clicks, delayed acknowledgement,
 *   unrelated newer edits, project switches, and cold reopens never produce a stale inverse or
 *   extra history entries. Global Undo stays completely separate.
 */

export type ReceiptUndoPersistenceState = 'durable' | 'pending';

export type ReceiptUndoCardStatus =
  | 'committed'
  | 'pending'
  | 'reverted'
  | 'unavailable';

export interface ReceiptUndoBinding {
  /** Distinct policy/guard step identifier — NEVER conflated with committed history ID. */
  readonly policyStepId: string;
  readonly executionId: string;
  readonly projectId: string;
  readonly writerOwnerId: string;
  readonly operationDigest: string;
  readonly baseRevision: string;
  readonly resultRevision: string;
  /** Actual monotonically increasing durable history entry ID (e.g. `history-3`). */
  readonly committedHistoryEntryId: string;
  /** Actual monotonically increasing committed history sequence (never guessed via `cursor + 1`). */
  readonly committedHistorySequence: number;
  readonly persistenceState: ReceiptUndoPersistenceState;
}

export interface LiveHistoryHeadSnapshot {
  readonly projectId: string;
  readonly writerOwnerId: string;
  readonly canUndo: boolean;
  readonly currentRevision: string;
  readonly topHistoryEntryId: string | undefined;
  readonly topHistorySequence: number;
  readonly persistenceState: ReceiptUndoPersistenceState;
  /**
   * True when the session was reconstructed from cold reopen/projection recovery without
   * durable top-history proof; receipt Undo stays read-only history (`6B.2-03`).
   */
  readonly reconstructedWithoutHistoryAuthority?: boolean | undefined;
}

export type ReceiptUndoRefusalCode =
  | 'RECEIPT_NOT_FOUND'
  | 'ALREADY_REVERTED'
  | 'UNDO_IN_FLIGHT'
  | 'PERSISTENCE_PENDING'
  | 'HISTORY_AUTHORITY_UNAVAILABLE'
  | 'OWNER_MISMATCH'
  | 'DIGEST_MISMATCH'
  | 'HISTORY_EMPTY'
  | 'SUPERSEDED_BY_NEWER_EDIT'
  | 'HISTORY_HEAD_MISMATCH'
  | 'INVERSE_REJECTED'
  | 'READBACK_MISMATCH';

export type ReceiptUndoEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly code: ReceiptUndoRefusalCode };

export type ConditionalReceiptUndoOutcome =
  | {
      readonly outcome: 'reverted';
      readonly executionId: string;
      readonly restoredRevision: string;
      readonly cardStatus: 'reverted';
      readonly historyEntriesCreated: 0;
    }
  | {
      readonly outcome: 'pending';
      readonly executionId: string;
      readonly cardStatus: 'pending';
      readonly historyEntriesCreated: 0;
    }
  | {
      readonly outcome: 'refused';
      readonly executionId: string;
      readonly code: ReceiptUndoRefusalCode;
      readonly cardStatus: ReceiptUndoCardStatus;
      readonly historyEntriesCreated: 0;
    };

export interface ConditionalReceiptUndoAuthority {
  readonly readHead: () => LiveHistoryHeadSnapshot;
  readonly applyConditionalInverse: (
    binding: ReceiptUndoBinding,
    head: LiveHistoryHeadSnapshot,
  ) => Promise<{
    readonly ok: boolean;
    readonly persistencePending?: boolean | undefined;
    readonly restoredRevision?: string | undefined;
  }>;
  readonly readBackRevision: () => Promise<string>;
}

/**
 * Pure, fail-closed predicate verifying that a receipt card still owns the exact
 * durable top history entry and committed revision before allowing Undo.
 */
export function evaluateReceiptUndoEligibility(
  binding: ReceiptUndoBinding,
  head: LiveHistoryHeadSnapshot,
  options?: {
    readonly alreadyReverted?: boolean | undefined;
    readonly expectedOperationDigest?: string | undefined;
  },
): ReceiptUndoEligibility {
  if (options?.alreadyReverted === true) {
    return { eligible: false, code: 'ALREADY_REVERTED' };
  }
  if (binding.persistenceState === 'pending' || head.persistenceState === 'pending') {
    return { eligible: false, code: 'PERSISTENCE_PENDING' };
  }
  if (
    head.reconstructedWithoutHistoryAuthority === true ||
    binding.committedHistoryEntryId.trim().length === 0 ||
    !Number.isInteger(binding.committedHistorySequence) ||
    binding.committedHistorySequence <= 0
  ) {
    return { eligible: false, code: 'HISTORY_AUTHORITY_UNAVAILABLE' };
  }
  if (
    head.projectId !== binding.projectId ||
    head.writerOwnerId !== binding.writerOwnerId
  ) {
    return { eligible: false, code: 'OWNER_MISMATCH' };
  }
  if (
    options?.expectedOperationDigest !== undefined &&
    options.expectedOperationDigest !== binding.operationDigest
  ) {
    return { eligible: false, code: 'DIGEST_MISMATCH' };
  }
  if (!head.canUndo) {
    return { eligible: false, code: 'HISTORY_EMPTY' };
  }
  if (head.currentRevision !== binding.resultRevision) {
    return { eligible: false, code: 'SUPERSEDED_BY_NEWER_EDIT' };
  }
  if (
    head.topHistoryEntryId !== binding.committedHistoryEntryId ||
    head.topHistorySequence !== binding.committedHistorySequence
  ) {
    return { eligible: false, code: 'HISTORY_HEAD_MISMATCH' };
  }
  return { eligible: true };
}

/**
 * Serialized conditional receipt-Undo coordinator (`6B.2-03`).
 * Maintains monotonic history sequence tracking separately from policy step IDs,
 * serializes clicks, verifies read-back before marking `'reverted'`, and reconciles
 * delayed native acknowledgements without creating extra history entries.
 */
export class JoyReceiptUndoCoordinator {
  private readonly bindings = new Map<string, ReceiptUndoBinding>();
  private readonly statuses = new Map<string, ReceiptUndoCardStatus>();
  private readonly inFlight = new Set<string>();
  private undoChain: Promise<void> = Promise.resolve();
  private monotonicHistorySequence = 0;

  /**
   * Allocates the next monotonically increasing committed history entry identity.
   * After `A (1) -> B (2) -> Undo B (cursor=1) -> C`, this returns sequence `3`
   * (`history-3`), NEVER `cursor + 1 = 2`.
   */
  allocateCommittedHistoryEntry(observedFloorSequence = 0): {
    readonly committedHistorySequence: number;
    readonly committedHistoryEntryId: string;
  } {
    const next = Math.max(this.monotonicHistorySequence, observedFloorSequence) + 1;
    this.monotonicHistorySequence = next;
    return Object.freeze({
      committedHistorySequence: next,
      committedHistoryEntryId: `history-${next}`,
    });
  }

  registerReceipt(binding: ReceiptUndoBinding): ReceiptUndoBinding {
    if (binding.committedHistorySequence > this.monotonicHistorySequence) {
      this.monotonicHistorySequence = binding.committedHistorySequence;
    }
    const frozen = Object.freeze({ ...binding });
    this.bindings.set(frozen.executionId, frozen);
    this.statuses.set(
      frozen.executionId,
      frozen.persistenceState === 'pending' ? 'pending' : 'committed',
    );
    return frozen;
  }

  getReceipt(executionId: string): ReceiptUndoBinding | undefined {
    return this.bindings.get(executionId);
  }

  getCardStatus(executionId: string, head?: LiveHistoryHeadSnapshot): ReceiptUndoCardStatus {
    const binding = this.bindings.get(executionId);
    const stored = this.statuses.get(executionId);
    if (binding === undefined || stored === undefined) return 'unavailable';
    if (stored === 'reverted' || stored === 'pending') return stored;
    if (head === undefined) return stored;
    const verdict = evaluateReceiptUndoEligibility(binding, head, { alreadyReverted: false });
    if (verdict.eligible) return 'committed';
    return verdict.code === 'PERSISTENCE_PENDING' ? 'pending' : 'unavailable';
  }

  /**
   * Reconciles a delayed commit or inverse acknowledgement without creating extra history.
   * Only transitions `'pending'` inverse to `'reverted'` when the verified read-back
   * matches `binding.baseRevision`; only transitions `'pending'` commit to `'committed'`
   * when the verified read-back matches `binding.resultRevision`.
   */
  reconcileDelayedAcknowledgement(
    executionId: string,
    verifiedRevision: string,
  ): ReceiptUndoCardStatus {
    const binding = this.bindings.get(executionId);
    const currentStatus = this.statuses.get(executionId);
    if (binding === undefined || currentStatus === undefined) return 'unavailable';

    if (currentStatus === 'pending') {
      if (verifiedRevision === binding.baseRevision && binding.persistenceState === 'durable') {
        this.statuses.set(executionId, 'reverted');
        return 'reverted';
      }
      if (verifiedRevision === binding.resultRevision && binding.persistenceState === 'pending') {
        this.bindings.set(
          executionId,
          Object.freeze({ ...binding, persistenceState: 'durable' as const }),
        );
        this.statuses.set(executionId, 'committed');
        return 'committed';
      }
    }
    return currentStatus;
  }

  /**
   * Marks all existing receipts read-only after a cold project reopen where durable
   * top-history authority cannot be reconstructed from execution ID alone (`6B.2-03`).
   */
  markReopenedWithoutHistoryAuthority(): void {
    for (const [executionId, status] of this.statuses.entries()) {
      if (status !== 'reverted') {
        this.statuses.set(executionId, 'unavailable');
      }
    }
  }

  async executeConditionalReceiptUndo(
    request: {
      readonly executionId: string;
      readonly expectedOperationDigest?: string | undefined;
    },
    authority: ConditionalReceiptUndoAuthority,
  ): Promise<ConditionalReceiptUndoOutcome> {
    if (this.inFlight.has(request.executionId)) {
      return {
        outcome: 'refused',
        executionId: request.executionId,
        code: 'UNDO_IN_FLIGHT',
        cardStatus: this.statuses.get(request.executionId) ?? 'unavailable',
        historyEntriesCreated: 0,
      };
    }
    this.inFlight.add(request.executionId);

    const prev = this.undoChain;
    let release!: () => void;
    this.undoChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      const binding = this.bindings.get(request.executionId);
      if (binding === undefined) {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'RECEIPT_NOT_FOUND',
          cardStatus: 'unavailable',
          historyEntriesCreated: 0,
        };
      }
      const existingStatus = this.statuses.get(request.executionId);
      if (existingStatus === 'reverted') {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'ALREADY_REVERTED',
          cardStatus: 'reverted',
          historyEntriesCreated: 0,
        };
      }
      if (existingStatus === 'pending') {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'PERSISTENCE_PENDING',
          cardStatus: 'pending',
          historyEntriesCreated: 0,
        };
      }
      if (existingStatus === 'unavailable') {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'HISTORY_AUTHORITY_UNAVAILABLE',
          cardStatus: 'unavailable',
          historyEntriesCreated: 0,
        };
      }

      const head = authority.readHead();
      const eligibility = evaluateReceiptUndoEligibility(binding, head, {
        alreadyReverted: false,
        ...(request.expectedOperationDigest === undefined
          ? {}
          : { expectedOperationDigest: request.expectedOperationDigest }),
      });
      if (!eligibility.eligible) {
        const nextStatus: ReceiptUndoCardStatus =
          eligibility.code === 'PERSISTENCE_PENDING' ? 'pending' : 'unavailable';
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: eligibility.code,
          cardStatus: nextStatus,
          historyEntriesCreated: 0,
        };
      }

      const inverse = await authority.applyConditionalInverse(binding, head);
      if (!inverse.ok) {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'INVERSE_REJECTED',
          cardStatus: 'committed',
          historyEntriesCreated: 0,
        };
      }

      if (inverse.persistencePending === true) {
        // Pending persistence MUST stay pending — never falsely show Reverted.
        this.statuses.set(request.executionId, 'pending');
        return {
          outcome: 'pending',
          executionId: request.executionId,
          cardStatus: 'pending',
          historyEntriesCreated: 0,
        };
      }

      // Read back the inverse before showing Reverted (`6B.2-03`).
      const readBack = await authority.readBackRevision();
      if (readBack !== binding.baseRevision) {
        return {
          outcome: 'refused',
          executionId: request.executionId,
          code: 'READBACK_MISMATCH',
          cardStatus: 'unavailable',
          historyEntriesCreated: 0,
        };
      }

      this.statuses.set(request.executionId, 'reverted');
      return {
        outcome: 'reverted',
        executionId: request.executionId,
        restoredRevision: readBack,
        cardStatus: 'reverted',
        historyEntriesCreated: 0,
      };
    } finally {
      this.inFlight.delete(request.executionId);
      release();
    }
  }
}
