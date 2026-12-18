import { describe, expect, it } from 'vitest';
import { JoyHostCommitArbitrator } from './commit-arbitration.js';

describe('6B.2-02 Stop-versus-commit arbitration on the common host port', () => {
  it('serializes approved writes, CAS commits once with read-back, creates one history entry, and suppresses duplicate replays', async () => {
    const arbitrator = new JoyHostCommitArbitrator();
    const binding = arbitrator.stageApproval({
      approvalId: 'appr-1',
      changeSetId: 'cs-1',
      executionId: 'exec-1',
      projectId: 'proj-1',
      sessionEpoch: 1,
      baseRevision: 'rev-1',
      operationDigest: 'a'.repeat(64),
      targetEntityIds: ['clip-intro'],
      effectKinds: ['timeline-edit'],
      policyMode: 'preview-and-approve',
    });

    // Edit approval NEVER authorizes unrelated upload, charge, or export.
    expect(binding.authorizesUpload).toBe(false);
    expect(binding.authorizesCharge).toBe(false);
    expect(binding.authorizesExport).toBe(false);
    expect(arbitrator.verifyScopeForAction('appr-1', 'timeline-edit')).toEqual({ allowed: true });
    expect(arbitrator.verifyScopeForAction('appr-1', 'upload')).toEqual({
      allowed: false,
      code: 'UNRELATED_ACTION_FORBIDDEN',
    });
    expect(arbitrator.verifyScopeForAction('appr-1', 'charge')).toEqual({
      allowed: false,
      code: 'UNRELATED_ACTION_FORBIDDEN',
    });
    expect(arbitrator.verifyScopeForAction('appr-1', 'export')).toEqual({
      allowed: false,
      code: 'UNRELATED_ACTION_FORBIDDEN',
    });

    let currentRev = 'rev-1';
    let casCalls = 0;
    const authority = {
      readCurrentRevision: () => currentRev,
      executeCasCommit: async () => {
        casCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        currentRev = 'rev-2';
        return { ok: true, resultRevision: 'rev-2', historyEntryId: 'hist-1' };
      },
      readBackRevision: async () => currentRev,
    };

    // Two concurrent commits on the same approval serialize; second sees replayed receipt with 0 extra history entries.
    const [first, second] = await Promise.all([
      arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-1',
          projectId: 'proj-1',
          sessionEpoch: 1,
          expectedBaseRevision: 'rev-1',
          expectedOperationDigest: 'a'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        authority,
      ),
      arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-1',
          projectId: 'proj-1',
          sessionEpoch: 1,
          expectedBaseRevision: 'rev-1',
          expectedOperationDigest: 'a'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        authority,
      ),
    ]);

    expect(casCalls).toBe(1);
    expect(first).toMatchObject({
      outcome: 'committed',
      historyEntriesCreated: 1,
      duplicateSuppressed: false,
      receipt: {
        executionId: 'exec-1',
        resultRevision: 'rev-2',
        historyEntryId: 'hist-1',
        projectionState: 'read-back-verified',
      },
    });
    expect(second).toMatchObject({
      outcome: 'replayed-receipt',
      historyEntriesCreated: 0,
      duplicateSuppressed: true,
    });
    expect(arbitrator.stats()).toEqual({
      peakConcurrentCommits: 1,
      totalHistoryEntriesCreated: 1,
      receiptCount: 1,
    });
  });

  it('refuses commits when Stop arrived before commit, preserves committed receipt when Stop races after commit started, and reconciles projection-pending cleanly', async () => {
    const arbitrator = new JoyHostCommitArbitrator();
    arbitrator.stageApproval({
      approvalId: 'appr-before',
      changeSetId: 'cs-before',
      executionId: 'exec-before',
      projectId: 'proj-1',
      sessionEpoch: 2,
      baseRevision: 'rev-10',
      operationDigest: 'b'.repeat(64),
      targetEntityIds: ['clip-1'],
      effectKinds: ['timeline-edit'],
      policyMode: 'preview-and-approve',
    });
    arbitrator.requestStop('proj-1', 2);

    const stoppedRes = await arbitrator.commitApprovedChange(
      {
        approvalId: 'appr-before',
        projectId: 'proj-1',
        sessionEpoch: 2,
        expectedBaseRevision: 'rev-10',
        expectedOperationDigest: 'b'.repeat(64),
        activePolicyMode: 'preview-and-approve',
      },
      {
        readCurrentRevision: () => 'rev-10',
        executeCasCommit: async () => ({
          ok: true,
          resultRevision: 'rev-11',
          historyEntryId: 'h-bad',
        }),
        readBackRevision: async () => 'rev-11',
      },
    );
    expect(stoppedRes).toEqual({
      outcome: 'refused',
      code: 'STOPPED_BEFORE_COMMIT',
      historyEntriesCreated: 0,
    });

    // Now test Stop arriving AFTER CAS commit already started (projection-pending -> later reconciled).
    arbitrator.stageApproval({
      approvalId: 'appr-race',
      changeSetId: 'cs-race',
      executionId: 'exec-race',
      projectId: 'proj-1',
      sessionEpoch: 3,
      baseRevision: 'rev-10',
      operationDigest: 'c'.repeat(64),
      targetEntityIds: ['clip-1'],
      effectKinds: ['timeline-edit'],
      policyMode: 'preview-and-approve',
    });

    const raceRes = await arbitrator.commitApprovedChange(
      {
        approvalId: 'appr-race',
        projectId: 'proj-1',
        sessionEpoch: 3,
        expectedBaseRevision: 'rev-10',
        expectedOperationDigest: 'c'.repeat(64),
        activePolicyMode: 'preview-and-approve',
      },
      {
        readCurrentRevision: () => 'rev-10',
        executeCasCommit: async () => {
          // Stop races mid-CAS commit!
          arbitrator.requestStop('proj-1', 3);
          return {
            ok: true,
            resultRevision: 'rev-11',
            historyEntryId: 'hist-race',
            projectionPending: true,
          };
        },
        readBackRevision: async () => 'rev-11',
      },
    );

    expect(raceRes).toMatchObject({
      outcome: 'committed-before-stop',
      historyEntriesCreated: 1,
      receipt: {
        executionId: 'exec-race',
        projectionState: 'projection-pending',
      },
    });

    // Reconciling the projection-pending acknowledgement creates 0 duplicate entries and marks read-back verified.
    const reconciled = arbitrator.reconcileAcknowledgement('exec-race', 'rev-11');
    expect(reconciled).toMatchObject({
      outcome: 'replayed-receipt',
      historyEntriesCreated: 0,
      duplicateSuppressed: true,
      receipt: {
        executionId: 'exec-race',
        resultRevision: 'rev-11',
        projectionState: 'read-back-verified',
      },
    });
    expect(arbitrator.stats().totalHistoryEntriesCreated).toBe(1);
  });

  it('rejects mismatched project, epoch, digest, stale revision, or suggest-only policy without mutating history', async () => {
    const arbitrator = new JoyHostCommitArbitrator();
    arbitrator.stageApproval({
      approvalId: 'appr-guard',
      changeSetId: 'cs-guard',
      executionId: 'exec-guard',
      projectId: 'proj-A',
      sessionEpoch: 5,
      baseRevision: 'rev-5',
      operationDigest: 'd'.repeat(64),
      targetEntityIds: ['title-1'],
      effectKinds: ['document-edit'],
      policyMode: 'preview-and-approve',
    });

    const dummyAuth = {
      readCurrentRevision: () => 'rev-5',
      executeCasCommit: async () => ({ ok: true, resultRevision: 'rev-6', historyEntryId: 'h-6' }),
      readBackRevision: async () => 'rev-6',
    };

    expect(
      await arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-guard',
          projectId: 'proj-B',
          sessionEpoch: 5,
          expectedBaseRevision: 'rev-5',
          expectedOperationDigest: 'd'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        dummyAuth,
      ),
    ).toMatchObject({ outcome: 'refused', code: 'PROJECT_MISMATCH', historyEntriesCreated: 0 });

    expect(
      await arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-guard',
          projectId: 'proj-A',
          sessionEpoch: 6,
          expectedBaseRevision: 'rev-5',
          expectedOperationDigest: 'd'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        dummyAuth,
      ),
    ).toMatchObject({
      outcome: 'refused',
      code: 'SESSION_EPOCH_MISMATCH',
      historyEntriesCreated: 0,
    });

    expect(
      await arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-guard',
          projectId: 'proj-A',
          sessionEpoch: 5,
          expectedBaseRevision: 'rev-5',
          expectedOperationDigest: 'd'.repeat(64),
          activePolicyMode: 'suggest-only',
        },
        dummyAuth,
      ),
    ).toMatchObject({ outcome: 'refused', code: 'POLICY_DENIED', historyEntriesCreated: 0 });

    expect(
      await arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-guard',
          projectId: 'proj-A',
          sessionEpoch: 5,
          expectedBaseRevision: 'rev-5',
          expectedOperationDigest: 'e'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        dummyAuth,
      ),
    ).toMatchObject({
      outcome: 'refused',
      code: 'OPERATION_DIGEST_MISMATCH',
      historyEntriesCreated: 0,
    });

    expect(
      await arbitrator.commitApprovedChange(
        {
          approvalId: 'appr-guard',
          projectId: 'proj-A',
          sessionEpoch: 5,
          expectedBaseRevision: 'rev-5',
          expectedOperationDigest: 'd'.repeat(64),
          activePolicyMode: 'preview-and-approve',
        },
        { ...dummyAuth, readCurrentRevision: () => 'rev-99' },
      ),
    ).toMatchObject({ outcome: 'refused', code: 'BASE_REVISION_STALE', historyEntriesCreated: 0 });

    expect(arbitrator.stats().totalHistoryEntriesCreated).toBe(0);
  });
});
