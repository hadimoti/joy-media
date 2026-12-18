import { describe, expect, it } from 'vitest';
import { runPaAndCiPackagedMatrix } from './c125-pa-ci-qualification.js';

describe('C125 Packaged PA, CI Commit-Race, Placement & 6D-02 Draft Isolation Matrix', () => {
  it('passes all PA HOLD/digest/dedup, CI commit-race/budget/external-job/placement, and 6D-02 isolation checks', async () => {
    const res = await runPaAndCiPackagedMatrix();
    expect(res.paMatrix.ok).toBe(true);
    expect(res.ciCommitAndRecovery).toEqual({
      startedOk: true,
      pauseRequested: true,
      duplicatePauseIdempotent: true,
      postBarrierDispatchBlocked: true,
      unresolvedMutationBlockedPauseAck: true,
      budgetResetRejected: true,
      settledPauseAckApplied: true,
      externalJobUntouched: true,
      reloadedDraftMatched: true,
      crossProjectEvidenceBlocked: true,
      lockedTargetResumeRejected: true,
      validResumeSucceededOnce: true,
      ok: true,
    });
    expect(res.ciPlacementMatrix.ok).toBe(true);
    expect(res.crossProjectDraft6d02.ok).toBe(true);
    expect(res.allPassed).toBe(true);
  });
});
