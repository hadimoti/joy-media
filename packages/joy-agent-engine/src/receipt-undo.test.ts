import { describe, expect, it } from 'vitest';
import {
  JoyReceiptUndoCoordinator,
  evaluateReceiptUndoEligibility,
  type ConditionalReceiptUndoAuthority,
  type LiveHistoryHeadSnapshot,
  type ReceiptUndoBinding,
} from './receipt-undo.js';

interface SimEntry {
  readonly historyEntryId: string;
  readonly sequence: number;
  readonly beforeRevision: string;
  readonly afterRevision: string;
  readonly label: string;
}

class BranchingSessionSimulator {
  projectId = 'proj-main';
  writerOwnerId = 'writer-1';
  persistenceState: 'durable' | 'pending' = 'durable';
  reconstructedWithoutHistoryAuthority = false;
  currentRevision = 'rev-0';
  undoStack: SimEntry[] = [];
  redoStack: SimEntry[] = [];
  monotonicSequence = 0;
  inverseCalls = 0;

  commit(label: string): SimEntry {
    const seq = ++this.monotonicSequence;
    const entry: SimEntry = {
      historyEntryId: `history-${seq}`,
      sequence: seq,
      beforeRevision: this.currentRevision,
      afterRevision: `rev-${seq}-${label}`,
      label,
    };
    this.undoStack.push(entry);
    this.redoStack = [];
    this.currentRevision = entry.afterRevision;
    return entry;
  }

  globalUndo(): SimEntry | undefined {
    const popped = this.undoStack.pop();
    if (popped === undefined) return undefined;
    this.redoStack.push(popped);
    this.currentRevision = popped.beforeRevision;
    return popped;
  }

  globalRedo(): SimEntry | undefined {
    const popped = this.redoStack.pop();
    if (popped === undefined) return undefined;
    this.undoStack.push(popped);
    this.currentRevision = popped.afterRevision;
    return popped;
  }

  readHead(): LiveHistoryHeadSnapshot {
    const top = this.undoStack[this.undoStack.length - 1];
    return {
      projectId: this.projectId,
      writerOwnerId: this.writerOwnerId,
      canUndo: this.undoStack.length > 0,
      currentRevision: this.currentRevision,
      topHistoryEntryId: top?.historyEntryId,
      topHistorySequence: top?.sequence ?? 0,
      persistenceState: this.persistenceState,
      reconstructedWithoutHistoryAuthority: this.reconstructedWithoutHistoryAuthority,
    };
  }

  makeAuthority(options?: {
    readonly persistencePendingOnInverse?: boolean;
    readonly delayMs?: number;
  }): ConditionalReceiptUndoAuthority {
    return {
      readHead: () => this.readHead(),
      applyConditionalInverse: async (binding) => {
        if (options?.delayMs) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        const top = this.undoStack[this.undoStack.length - 1];
        if (
          top === undefined ||
          top.historyEntryId !== binding.committedHistoryEntryId ||
          this.currentRevision !== binding.resultRevision
        ) {
          return { ok: false };
        }
        this.inverseCalls += 1;
        this.undoStack.pop();
        this.redoStack.push(top);
        this.currentRevision = top.beforeRevision;
        return {
          ok: true,
          persistencePending: options?.persistencePendingOnInverse === true,
          restoredRevision: this.currentRevision,
        };
      },
      readBackRevision: async () => this.currentRevision,
    };
  }
}

describe('6B.2-03 conditional receipt Undo on durable history entry', () => {
  it('keeps policyStepId distinct from monotonic committed history IDs and proves branch A -> B -> Undo B -> C', async () => {
    const sim = new BranchingSessionSimulator();
    const coordinator = new JoyReceiptUndoCoordinator();

    // Commit A -> history-1
    const entryA = sim.commit('A');
    const histA = coordinator.allocateCommittedHistoryEntry(0);
    expect(histA).toEqual({ committedHistorySequence: 1, committedHistoryEntryId: 'history-1' });
    const bindingA: ReceiptUndoBinding = coordinator.registerReceipt({
      policyStepId: 'policy-step-1',
      executionId: 'exec-A',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-A',
      baseRevision: entryA.beforeRevision,
      resultRevision: entryA.afterRevision,
      committedHistoryEntryId: entryA.historyEntryId,
      committedHistorySequence: entryA.sequence,
      persistenceState: 'durable',
    });

    // Commit B -> history-2
    const entryB = sim.commit('B');
    const histB = coordinator.allocateCommittedHistoryEntry(1);
    expect(histB).toEqual({ committedHistorySequence: 2, committedHistoryEntryId: 'history-2' });
    const bindingB: ReceiptUndoBinding = coordinator.registerReceipt({
      policyStepId: 'policy-step-2',
      executionId: 'exec-B',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-B',
      baseRevision: entryB.beforeRevision,
      resultRevision: entryB.afterRevision,
      committedHistoryEntryId: entryB.historyEntryId,
      committedHistorySequence: entryB.sequence,
      persistenceState: 'durable',
    });

    // Global Undo B -> cursor returns to history-1 (rev-1-A)
    sim.globalUndo();
    expect(sim.readHead().topHistorySequence).toBe(1);

    // Commit C -> MUST get monotonic history-3 (NOT cursor + 1 = 2!), distinct from policyStepId!
    const entryC = sim.commit('C');
    const histC = coordinator.allocateCommittedHistoryEntry(sim.readHead().topHistorySequence - 1);
    expect(histC.committedHistorySequence).toBe(3);
    expect(histC.committedHistoryEntryId).toBe('history-3');
    expect(entryC.historyEntryId).toBe('history-3');
    const bindingC: ReceiptUndoBinding = coordinator.registerReceipt({
      policyStepId: 'policy-step-3-cursor-distinct',
      executionId: 'exec-C',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-C',
      baseRevision: entryC.beforeRevision,
      resultRevision: entryC.afterRevision,
      committedHistoryEntryId: entryC.historyEntryId,
      committedHistorySequence: entryC.sequence,
      persistenceState: 'durable',
    });
    expect(bindingC.policyStepId).not.toBe(bindingC.committedHistoryEntryId);

    // 1. Try B's stale card -> MUST refuse without mutating C or history!
    const authority = sim.makeAuthority();
    const staleB = await coordinator.executeConditionalReceiptUndo(
      { executionId: bindingB.executionId, expectedOperationDigest: bindingB.operationDigest },
      authority,
    );
    expect(staleB.outcome).toBe('refused');
    if (staleB.outcome === 'refused') {
      expect(staleB.code).toBe('SUPERSEDED_BY_NEWER_EDIT');
    }
    expect(sim.currentRevision).toBe(entryC.afterRevision);
    expect(sim.inverseCalls).toBe(0);

    // 2. Try A's older card -> also refused because C is on top.
    expect(coordinator.getCardStatus(bindingA.executionId, sim.readHead())).toBe('unavailable');

    // 3. Try C's valid latest card -> reverts ONCE after read-back, restoring exact rev-1-A!
    const validC = await coordinator.executeConditionalReceiptUndo(
      { executionId: bindingC.executionId, expectedOperationDigest: bindingC.operationDigest },
      authority,
    );
    expect(validC).toEqual({
      outcome: 'reverted',
      executionId: 'exec-C',
      restoredRevision: entryA.afterRevision,
      cardStatus: 'reverted',
      historyEntriesCreated: 0,
    });
    expect(sim.currentRevision).toBe(entryA.afterRevision);
    expect(sim.inverseCalls).toBe(1);

    // 4. Repeated click on C -> refused with ALREADY_REVERTED, zero extra history or mutations!
    const repeatC = await coordinator.executeConditionalReceiptUndo(
      { executionId: bindingC.executionId },
      authority,
    );
    expect(repeatC.outcome).toBe('refused');
    if (repeatC.outcome === 'refused') {
      expect(repeatC.code).toBe('ALREADY_REVERTED');
      expect(repeatC.cardStatus).toBe('reverted');
    }
    expect(sim.inverseCalls).toBe(1);
    expect(sim.currentRevision).toBe(entryA.afterRevision);
  });

  it('handles redo, unrelated newer edit, concurrent repeated clicks, delayed acknowledgement, project switch, and cold reopen safely', async () => {
    const sim = new BranchingSessionSimulator();
    const coordinator = new JoyReceiptUndoCoordinator();

    // Commit D with delayed acknowledgement (pending persistence).
    const entryD = sim.commit('D');
    coordinator.registerReceipt({
      policyStepId: 'step-D',
      executionId: 'exec-D',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-D',
      baseRevision: entryD.beforeRevision,
      resultRevision: entryD.afterRevision,
      committedHistoryEntryId: entryD.historyEntryId,
      committedHistorySequence: entryD.sequence,
      persistenceState: 'durable',
    });

    // Concurrent repeated clicks while inverse is delayed -> first enters, second refused as UNDO_IN_FLIGHT.
    const delayedAuthority = sim.makeAuthority({ persistencePendingOnInverse: true, delayMs: 15 });
    const [first, second] = await Promise.all([
      coordinator.executeConditionalReceiptUndo({ executionId: 'exec-D' }, delayedAuthority),
      coordinator.executeConditionalReceiptUndo({ executionId: 'exec-D' }, delayedAuthority),
    ]);
    // Pending persistence MUST stay 'pending' — NEVER falsely show 'reverted'!
    expect(first).toEqual({
      outcome: 'pending',
      executionId: 'exec-D',
      cardStatus: 'pending',
      historyEntriesCreated: 0,
    });
    expect(second.outcome).toBe('refused');
    if (second.outcome === 'refused') {
      expect(second.code).toBe('UNDO_IN_FLIGHT');
    }
    expect(coordinator.getCardStatus('exec-D')).toBe('pending');
    expect(sim.inverseCalls).toBe(1);

    // Delayed acknowledgement arrives with exact restored baseRevision -> now converges to 'reverted'.
    expect(coordinator.reconcileDelayedAcknowledgement('exec-D', entryD.beforeRevision)).toBe(
      'reverted',
    );
    expect(coordinator.getCardStatus('exec-D')).toBe('reverted');

    // Redo brings D back on global history stack; global Undo remains completely separate while D's card stays reverted.
    sim.globalRedo();
    expect(sim.currentRevision).toBe(entryD.afterRevision);
    const afterRedo = await coordinator.executeConditionalReceiptUndo(
      { executionId: 'exec-D' },
      sim.makeAuthority(),
    );
    expect(afterRedo.outcome).toBe('refused');

    // Commit E, then an unrelated human edit F -> E's card MUST leave F untouched!
    const entryE = sim.commit('E');
    const bindingE = coordinator.registerReceipt({
      policyStepId: 'step-E',
      executionId: 'exec-E',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-E',
      baseRevision: entryE.beforeRevision,
      resultRevision: entryE.afterRevision,
      committedHistoryEntryId: entryE.historyEntryId,
      committedHistorySequence: entryE.sequence,
      persistenceState: 'durable',
    });
    const entryF = sim.commit('human-F');
    const blockedByF = await coordinator.executeConditionalReceiptUndo(
      { executionId: bindingE.executionId },
      sim.makeAuthority(),
    );
    expect(blockedByF.outcome).toBe('refused');
    expect(sim.currentRevision).toBe(entryF.afterRevision);

    // Project switch -> owner mismatch refuses cleanly.
    const entryG = sim.commit('G');
    const bindingG = coordinator.registerReceipt({
      policyStepId: 'step-G',
      executionId: 'exec-G',
      projectId: sim.projectId,
      writerOwnerId: sim.writerOwnerId,
      operationDigest: 'digest-G',
      baseRevision: entryG.beforeRevision,
      resultRevision: entryG.afterRevision,
      committedHistoryEntryId: entryG.historyEntryId,
      committedHistorySequence: entryG.sequence,
      persistenceState: 'durable',
    });
    const switchedHead: LiveHistoryHeadSnapshot = {
      ...sim.readHead(),
      projectId: 'proj-other',
    };
    expect(evaluateReceiptUndoEligibility(bindingG, switchedHead)).toEqual({
      eligible: false,
      code: 'OWNER_MISMATCH',
    });

    // Cold reopen -> cannot reconstruct Undo from executionId alone; receipt preserved as read-only history.
    const reopenedHead: LiveHistoryHeadSnapshot = {
      ...sim.readHead(),
      reconstructedWithoutHistoryAuthority: true,
    };
    expect(evaluateReceiptUndoEligibility(bindingG, reopenedHead)).toEqual({
      eligible: false,
      code: 'HISTORY_AUTHORITY_UNAVAILABLE',
    });
    coordinator.markReopenedWithoutHistoryAuthority();
    expect(coordinator.getCardStatus('exec-G')).toBe('unavailable');
    expect(coordinator.getReceipt('exec-G')?.executionId).toBe('exec-G');
  });
});
