import { describe, expect, it } from 'vitest';
import {
  CANONICAL_PARITY_TRACES,
  JOY_PARITY_DOMAINS,
  executeCommonEngineParityTrace,
  runParitySuite,
} from '@joy-media/joy-agent-engine';
import { executeCliCurrentPathParityTrace, runCliHostParitySuite } from './cli-parity-harness.js';

describe('6B.1-05 CLI capability parity suite against qualified common engine', () => {
  it('matches all 11 canonical parity domains with zero side effects, shared snapshot parallel reads, and serialized writes', async () => {
    const report = await runCliHostParitySuite(CANONICAL_PARITY_TRACES);

    expect(report.host).toBe('cli');
    expect(report.allDomainsCovered).toBe(true);
    expect(report.domainsCovered).toEqual([...JOY_PARITY_DOMAINS]);
    expect(report.missingDomains).toEqual([]);
    expect(report.mismatchCount).toBe(0);
    expect(report.switchDecision).toBe('ready-for-qualified-switch');
    expect(report.rollbackPlan.dualWriteForbidden).toBe(true);
    expect(report.rollbackPlan.activeAuthoritativeWriter).toBe('current-host');
    expect(report.comparisons).toHaveLength(CANONICAL_PARITY_TRACES.length);

    for (const cmp of report.comparisons) {
      expect(
        cmp.matched,
        `Domain ${cmp.domain} mismatched: ${JSON.stringify(cmp.mismatches)}`,
      ).toBe(true);
      expect(cmp.baseline.sideEffectsPerformed).toBe(0);
      expect(cmp.candidate.sideEffectsPerformed).toBe(0);
      expect(cmp.baseline.maxConcurrentWrites).toBeLessThanOrEqual(1);
      expect(cmp.candidate.maxConcurrentWrites).toBeLessThanOrEqual(1);
      expect(cmp.baseline.readSnapshotId).toBe(cmp.candidate.readSnapshotId);
    }
  });

  it('blocks host switch with explicit fail-closed rollback plan when CLI and common engine diverge', async () => {
    const trace = CANONICAL_PARITY_TRACES[0]!;
    const report = await runParitySuite({
      host: 'cli',
      traces: [trace],
      runCurrentHost: async (input) => {
        const baseline = await executeCliCurrentPathParityTrace(input);
        return { ...baseline, status: 'failed', errorCode: 'INJECTED_PARITY_DIVERGENCE' };
      },
      runCommonEngine: (input) => executeCommonEngineParityTrace(input, 'cli'),
    });

    expect(report.switchDecision).toBe('blocked');
    expect(report.mismatchCount).toBe(2);
    expect(report.rollbackPlan.activeAuthoritativeWriter).toBe('current-host');
    expect(report.rollbackPlan.dualWriteForbidden).toBe(true);
  });
});
