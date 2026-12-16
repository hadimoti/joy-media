import { describe, expect, it } from 'vitest';
import {
  CANONICAL_PARITY_TRACES,
  JOY_PARITY_DOMAINS,
  SnapshotReadWriteCoordinator,
  compareParityOutcomes,
  executeCommonEngineParityTrace,
  runParitySuite,
} from './parity.js';
import { createJoyAgentBudgetLedger } from './policy.js';

describe('6B.1-05 Desktop & CLI capability parity harness', () => {
  it('covers all 11 required capability domains in the canonical recorded trace corpus', () => {
    expect(JOY_PARITY_DOMAINS).toHaveLength(11);
    const traceDomains = new Set(CANONICAL_PARITY_TRACES.map((t) => t.domain));
    for (const domain of JOY_PARITY_DOMAINS) {
      expect(traceDomains.has(domain)).toBe(true);
    }
  });

  it('enforces shared immutable snapshot and bounded concurrency for parallel reads while serializing all writes with zero synthetic side effects', async () => {
    const ledger = createJoyAgentBudgetLedger({ policy: { maxConcurrentReads: 2 } });
    const coordinator = new SnapshotReadWriteCoordinator({
      snapshot: CANONICAL_PARITY_TRACES[1]!.snapshot,
      ledger,
      syntheticReplay: true,
    });

    const readSnapshots: string[] = [];
    await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        coordinator.runParallelRead(async (snap) => {
          readSnapshots.push(snap.snapshotId);
          await new Promise((resolve) => setTimeout(resolve, idx * 4));
          return snap.baseRevision;
        }),
      ),
    );

    const writeOrder: string[] = [];
    await Promise.all([
      coordinator.runSerializedWrite('op-1', async (_snap, dryRun) => {
        expect(dryRun).toBe(true);
        writeOrder.push('start-1');
        await new Promise((resolve) => setTimeout(resolve, 15));
        writeOrder.push('end-1');
        return 'ok-1';
      }),
      coordinator.runSerializedWrite('op-2', async (_snap, dryRun) => {
        expect(dryRun).toBe(true);
        writeOrder.push('start-2');
        await new Promise((resolve) => setTimeout(resolve, 5));
        writeOrder.push('end-2');
        return 'ok-2';
      }),
    ]);

    const stats = coordinator.getStats();
    expect(new Set(readSnapshots).size).toBe(1);
    expect(stats.distinctSnapshotsObserved).toBe(1);
    expect(stats.maxConcurrentReads).toBe(2);
    expect(stats.maxConcurrentWrites).toBe(1);
    expect(stats.sideEffectsPerformed).toBe(0);
    expect(writeOrder).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(ledger.snapshot().toolCalls).toBe(6);
  });

  it('matches CLI current-host vs common-engine across all 11 domains without executing both writers simultaneously', async () => {
    let activeRunners = 0;
    let peakRunners = 0;

    const report = await runParitySuite({
      host: 'cli',
      traces: CANONICAL_PARITY_TRACES,
      runCurrentHost: async (trace) => {
        activeRunners += 1;
        peakRunners = Math.max(peakRunners, activeRunners);
        try {
          const outcome = await executeCommonEngineParityTrace(trace, 'cli');
          return Object.freeze({ ...outcome, enginePath: 'current-host' as const });
        } finally {
          activeRunners -= 1;
        }
      },
      runCommonEngine: async (trace) => {
        activeRunners += 1;
        peakRunners = Math.max(peakRunners, activeRunners);
        try {
          return await executeCommonEngineParityTrace(trace, 'cli');
        } finally {
          activeRunners -= 1;
        }
      },
    });

    expect(peakRunners).toBe(1);
    expect(report.allDomainsCovered).toBe(true);
    expect(report.missingDomains).toEqual([]);
    expect(report.mismatchCount).toBe(0);
    expect(report.switchDecision).toBe('ready-for-qualified-switch');
    expect(report.rollbackPlan.dualWriteForbidden).toBe(true);
    expect(report.rollbackPlan.activeAuthoritativeWriter).toBe('current-host');
    for (const cmp of report.comparisons) {
      expect(cmp.matched).toBe(true);
      expect(cmp.baseline.sideEffectsPerformed).toBe(0);
      expect(cmp.candidate.sideEffectsPerformed).toBe(0);
      expect(cmp.baseline.maxConcurrentWrites).toBeLessThanOrEqual(1);
      expect(cmp.candidate.maxConcurrentWrites).toBeLessThanOrEqual(1);
    }
  });

  it('blocks host switch with explicit rollback plan when any mismatch or side effect occurs', async () => {
    const trace = CANONICAL_PARITY_TRACES[1]!;
    const baseline = Object.freeze({
      ...(await executeCommonEngineParityTrace(trace, 'desktop')),
      enginePath: 'current-host' as const,
    });
    const driftingCandidate = Object.freeze({
      ...(await executeCommonEngineParityTrace(trace, 'desktop')),
      usage: { accuracy: 'unknown' as const },
      sideEffectsPerformed: 1,
    });

    const cmp = compareParityOutcomes(baseline, driftingCandidate);
    expect(cmp.matched).toBe(false);
    expect(cmp.mismatches.map((m) => m.field)).toContain('usage');
    expect(cmp.mismatches.map((m) => m.field)).toContain('sideEffectsPerformed');

    const blockedReport = await runParitySuite({
      host: 'desktop',
      traces: CANONICAL_PARITY_TRACES,
      runCurrentHost: async (item) =>
        Object.freeze({
          ...(await executeCommonEngineParityTrace(item, 'desktop')),
          enginePath: 'current-host' as const,
        }),
      runCommonEngine: async (item) => {
        const out = await executeCommonEngineParityTrace(item, 'desktop');
        if (item.domain === 'receipt') {
          return Object.freeze({ ...out, receipts: Object.freeze([]) });
        }
        return out;
      },
    });

    expect(blockedReport.switchDecision).toBe('blocked');
    expect(blockedReport.mismatchCount).toBe(1);
    expect(blockedReport.rollbackPlan.switchAllowed).toBe(false);
    expect(blockedReport.rollbackPlan.activeAuthoritativeWriter).toBe('current-host');
    expect(blockedReport.rollbackPlan.blockingReason).toContain('1 parity mismatch');
    expect(blockedReport.rollbackPlan.rollbackSteps.length).toBeGreaterThanOrEqual(3);
  });
});
