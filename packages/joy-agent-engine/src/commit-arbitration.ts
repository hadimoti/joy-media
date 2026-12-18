import type { JoyAgentExecutionMode } from './policy.js';

export type CommitAuthorizedActionKind = 'timeline-edit' | 'document-edit' | 'caption-edit';
export type RestrictedNonEditActionKind = 'upload' | 'charge' | 'export';

export interface ApprovedChangeBinding {
  readonly approvalId: string;
  readonly changeSetId: string;
  readonly executionId: string;
  readonly projectId: string;
  readonly sessionEpoch: number;
  readonly baseRevision: string;
  readonly operationDigest: string;
  readonly targetEntityIds: readonly string[];
  readonly effectKinds: readonly CommitAuthorizedActionKind[];
  readonly policyMode: JoyAgentExecutionMode;
  /** Edit approvals NEVER authorize unrelated uploads, billing charges, or exports (`6B.2-02`). */
  readonly authorizesUpload: false;
  readonly authorizesCharge: false;
  readonly authorizesExport: false;
}

export interface DurableCommitReceipt {
  readonly executionId: string;
  readonly changeSetId: string;
  readonly projectId: string;
  readonly baseRevision: string;
  readonly resultRevision: string;
  readonly operationDigest: string;
  readonly historyEntryId: string;
  readonly projectionState: 'read-back-verified' | 'projection-pending';
}

export type CommitArbitrationOutcome =
  | {
      readonly outcome: 'committed';
      readonly receipt: DurableCommitReceipt;
      readonly historyEntriesCreated: 1;
      readonly duplicateSuppressed: false;
    }
  | {
      readonly outcome: 'committed-before-stop';
      readonly receipt: DurableCommitReceipt;
      readonly historyEntriesCreated: 1;
      readonly duplicateSuppressed: false;
    }
  | {
      readonly outcome: 'replayed-receipt';
      readonly receipt: DurableCommitReceipt;
      readonly historyEntriesCreated: 0;
      readonly duplicateSuppressed: true;
    }
  | {
      readonly outcome: 'refused';
      readonly code:
        | 'STOPPED_BEFORE_COMMIT'
        | 'APPROVAL_NOT_FOUND'
        | 'PROJECT_MISMATCH'
        | 'SESSION_EPOCH_MISMATCH'
        | 'BASE_REVISION_STALE'
        | 'OPERATION_DIGEST_MISMATCH'
        | 'POLICY_DENIED'
        | 'CONCURRENT_WRITE_IN_PROGRESS'
        | 'CAS_CONFLICT'
        | 'UNRELATED_ACTION_FORBIDDEN';
      readonly historyEntriesCreated: 0;
    };

export interface CommitExecutionAuthority {
  readonly readCurrentRevision: () => string;
  readonly executeCasCommit: (binding: ApprovedChangeBinding) => Promise<{
    readonly ok: boolean;
    readonly resultRevision?: string | undefined;
    readonly historyEntryId?: string | undefined;
    readonly projectionPending?: boolean | undefined;
  }>;
  readonly readBackRevision: () => Promise<string>;
}

/**
 * Authoritative Stop-versus-commit arbitrator carried by the common host port (`6B.2-02`).
 * Guarantees:
 * - Approved writes serialize, CAS once, read back, and create strictly ONE history entry.
 * - A commit that won before Stop remains committed with its durable receipt; projection-pending
 *   and replayed acknowledgements create zero duplicate history entries.
 * - Approval remains bound to exact target, effect kinds, project, session epoch, base revision,
 *   and operation digest — and never authorizes unrelated uploads, charges, or exports.
 */
export class JoyHostCommitArbitrator {
  private readonly approvals = new Map<string, ApprovedChangeBinding>();
  private readonly receiptsByExecutionId = new Map<string, DurableCommitReceipt>();
  private readonly stoppedRuns = new Set<string>();
  private commitChain: Promise<void> = Promise.resolve();
  private activeCommits = 0;
  private peakConcurrentCommits = 0;
  private totalHistoryEntriesCreated = 0;

  stageApproval(
    input: Omit<
      ApprovedChangeBinding,
      'authorizesUpload' | 'authorizesCharge' | 'authorizesExport'
    >,
  ): ApprovedChangeBinding {
    const binding: ApprovedChangeBinding = Object.freeze({
      ...input,
      targetEntityIds: Object.freeze([...input.targetEntityIds]),
      effectKinds: Object.freeze([...input.effectKinds]),
      authorizesUpload: false as const,
      authorizesCharge: false as const,
      authorizesExport: false as const,
    });
    this.approvals.set(binding.approvalId, binding);
    return binding;
  }

  /** Records a Stop request for a run/epoch; stops future commits without erasing an already-started/won commit. */
  requestStop(projectId: string, sessionEpoch: number): void {
    this.stoppedRuns.add(`${projectId}:${sessionEpoch}`);
  }

  isStopped(projectId: string, sessionEpoch: number): boolean {
    return this.stoppedRuns.has(`${projectId}:${sessionEpoch}`);
  }

  getReceipt(executionId: string): DurableCommitReceipt | undefined {
    return this.receiptsByExecutionId.get(executionId);
  }

  /**
   * Fail-closed guard proving an edit approval NEVER authorizes unrelated upload,
   * charge, or export actions (`6B.2-02`).
   */
  verifyScopeForAction(
    approvalId: string,
    action: CommitAuthorizedActionKind | RestrictedNonEditActionKind,
  ): {
    readonly allowed: boolean;
    readonly code?: 'APPROVAL_NOT_FOUND' | 'UNRELATED_ACTION_FORBIDDEN';
  } {
    const binding = this.approvals.get(approvalId);
    if (binding === undefined) {
      return { allowed: false, code: 'APPROVAL_NOT_FOUND' };
    }
    if (action === 'upload' || action === 'charge' || action === 'export') {
      return { allowed: false, code: 'UNRELATED_ACTION_FORBIDDEN' };
    }
    if (!binding.effectKinds.includes(action)) {
      return { allowed: false, code: 'UNRELATED_ACTION_FORBIDDEN' };
    }
    return { allowed: true };
  }

  /** Reconciles a replayed or projection-pending acknowledgement without creating a duplicate history entry. */
  reconcileAcknowledgement(
    executionId: string,
    verifiedRevision?: string,
  ): CommitArbitrationOutcome {
    const existing = this.receiptsByExecutionId.get(executionId);
    if (existing === undefined) {
      return { outcome: 'refused', code: 'APPROVAL_NOT_FOUND', historyEntriesCreated: 0 };
    }
    const updated: DurableCommitReceipt =
      verifiedRevision !== undefined && existing.projectionState === 'projection-pending'
        ? Object.freeze({
            ...existing,
            resultRevision: verifiedRevision,
            projectionState: 'read-back-verified' as const,
          })
        : existing;
    this.receiptsByExecutionId.set(executionId, updated);
    return {
      outcome: 'replayed-receipt',
      receipt: updated,
      historyEntriesCreated: 0,
      duplicateSuppressed: true,
    };
  }

  async commitApprovedChange(
    request: {
      readonly approvalId: string;
      readonly projectId: string;
      readonly sessionEpoch: number;
      readonly expectedBaseRevision: string;
      readonly expectedOperationDigest: string;
      readonly activePolicyMode: JoyAgentExecutionMode;
    },
    authority: CommitExecutionAuthority,
  ): Promise<CommitArbitrationOutcome> {
    const prev = this.commitChain;
    let release!: () => void;
    this.commitChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const binding = this.approvals.get(request.approvalId);
      if (binding === undefined) {
        return { outcome: 'refused', code: 'APPROVAL_NOT_FOUND', historyEntriesCreated: 0 };
      }
      const alreadyCommitted = this.receiptsByExecutionId.get(binding.executionId);
      if (alreadyCommitted !== undefined) {
        return {
          outcome: 'replayed-receipt',
          receipt: alreadyCommitted,
          historyEntriesCreated: 0,
          duplicateSuppressed: true,
        };
      }
      if (binding.projectId !== request.projectId) {
        return { outcome: 'refused', code: 'PROJECT_MISMATCH', historyEntriesCreated: 0 };
      }
      if (binding.sessionEpoch !== request.sessionEpoch) {
        return { outcome: 'refused', code: 'SESSION_EPOCH_MISMATCH', historyEntriesCreated: 0 };
      }
      if (request.activePolicyMode === 'suggest-only') {
        return { outcome: 'refused', code: 'POLICY_DENIED', historyEntriesCreated: 0 };
      }
      if (binding.operationDigest !== request.expectedOperationDigest) {
        return { outcome: 'refused', code: 'OPERATION_DIGEST_MISMATCH', historyEntriesCreated: 0 };
      }
      if (this.isStopped(request.projectId, request.sessionEpoch)) {
        return { outcome: 'refused', code: 'STOPPED_BEFORE_COMMIT', historyEntriesCreated: 0 };
      }
      const liveRevision = authority.readCurrentRevision();
      if (
        binding.baseRevision !== request.expectedBaseRevision ||
        liveRevision !== binding.baseRevision
      ) {
        return { outcome: 'refused', code: 'BASE_REVISION_STALE', historyEntriesCreated: 0 };
      }

      this.activeCommits += 1;
      if (this.activeCommits > this.peakConcurrentCommits) {
        this.peakConcurrentCommits = this.activeCommits;
      }
      try {
        const cas = await authority.executeCasCommit(binding);
        if (!cas.ok || cas.resultRevision === undefined || cas.historyEntryId === undefined) {
          return { outcome: 'refused', code: 'CAS_CONFLICT', historyEntriesCreated: 0 };
        }
        const readBackRevision = cas.projectionPending
          ? cas.resultRevision
          : await authority.readBackRevision();
        const receipt: DurableCommitReceipt = Object.freeze({
          executionId: binding.executionId,
          changeSetId: binding.changeSetId,
          projectId: binding.projectId,
          baseRevision: binding.baseRevision,
          resultRevision: readBackRevision,
          operationDigest: binding.operationDigest,
          historyEntryId: cas.historyEntryId,
          projectionState: cas.projectionPending ? 'projection-pending' : 'read-back-verified',
        });
        this.receiptsByExecutionId.set(binding.executionId, receipt);
        this.totalHistoryEntriesCreated += 1;

        // If Stop arrived while CAS was already in flight, commit WON — preserve durable receipt!
        const stoppedDuringCommit = this.isStopped(request.projectId, request.sessionEpoch);
        return {
          outcome: stoppedDuringCommit ? 'committed-before-stop' : 'committed',
          receipt,
          historyEntriesCreated: 1,
          duplicateSuppressed: false,
        };
      } finally {
        this.activeCommits -= 1;
      }
    } finally {
      release();
    }
  }

  stats(): {
    readonly peakConcurrentCommits: number;
    readonly totalHistoryEntriesCreated: number;
    readonly receiptCount: number;
  } {
    return Object.freeze({
      peakConcurrentCommits: this.peakConcurrentCommits,
      totalHistoryEntriesCreated: this.totalHistoryEntriesCreated,
      receiptCount: this.receiptsByExecutionId.size,
    });
  }
}
