import { describe, expect, it } from 'vitest';
import type { OpaqueGenerationAccountRef } from './adapter-contract.js';
import {
  DurableGenerationJobQueue,
  computeGenerationApprovalDigest,
  type GenerationApprovalInput,
} from './durable-job-queue.js';

const ACCOUNT: OpaqueGenerationAccountRef = {
  accountRefId: 'acct-gen-A',
  ownerProfileId: 'owner-1',
  providerId: 'generic-media-provider',
  issuer: 'https://auth.example.invalid',
  subject: 'user-A',
  workspaceId: 'ws-A',
  workspaceLabel: 'Workspace A',
  connectionGeneration: 2,
  creditClass: 'personal-paid',
  active: true,
};

const APPROVAL: GenerationApprovalInput = {
  durableJobId: 'job-100',
  projectId: 'proj-1',
  approvedRootId: 'root-secondary',
  accountRefId: ACCOUNT.accountRefId,
  connectionGeneration: ACCOUNT.connectionGeneration,
  providerId: ACCOUNT.providerId,
  modelId: 'media.video.gen',
  mediaKind: 'video',
  prompt: 'Sunrise over mountains',
  opaqueInputAssetRefs: ['asset-ref-1'],
  quantity: 1,
  durationSeconds: 5,
  aspectRatio: '16:9',
  quoteId: 'quote-1',
  estimatedCredits: 20,
};

describe('Durable generation job queue, uncertain-send fencing & phase recovery (PA-Q-01 / PA-Q-02 / PA-Q-03)', () => {
  it('persists approval digest before submit, deduplicates concurrent callbacks, and blocks blind retry on uncertain-send', () => {
    let clock = 10_000;
    const queue = new DurableGenerationJobQueue({ nowMs: () => (clock += 100) });
    const digest = computeGenerationApprovalDigest(APPROVAL);

    // Tampered digest fails closed.
    expect(
      queue.beginApprovedSubmission({
        approval: APPROVAL,
        account: ACCOUNT,
        expectedApprovalDigest: 'bad-digest',
      }),
    ).toMatchObject({ status: 'refused', code: 'APPROVAL_REQUIRED' });

    // First submission persists attempt; concurrent duplicate callback returns exact same attempt (deduplicated).
    const first = queue.beginApprovedSubmission({
      approval: APPROVAL,
      account: ACCOUNT,
      expectedApprovalDigest: digest,
    });
    const dup = queue.beginApprovedSubmission({
      approval: APPROVAL,
      account: ACCOUNT,
      expectedApprovalDigest: digest,
    });
    expect(first.status).toBe('succeeded');
    expect(dup.status).toBe('succeeded');
    if (first.status !== 'succeeded' || dup.status !== 'succeeded') return;
    expect(first.data.deduplicated).toBe(false);
    expect(dup.data.deduplicated).toBe(true);
    expect(dup.data.attempt.attemptId).toBe(first.data.attempt.attemptId);

    // Timeout between send & receipt -> uncertain-send refuses blind resubmission!
    queue.recordUncertainSend(
      APPROVAL.durableJobId,
      first.data.attempt.attemptId,
      'Network timeout after POST',
    );
    expect(
      queue.beginApprovedSubmission({
        approval: APPROVAL,
        account: ACCOUNT,
        expectedApprovalDigest: digest,
      }),
    ).toMatchObject({ status: 'refused', code: 'APPROVAL_REQUIRED' });

    // Restart recovery routes uncertain-send to reconciliation, NOT submit-main.
    expect(
      queue.planRestartRecovery(APPROVAL.durableJobId, { originalAccountAvailable: true }),
    ).toMatchObject({ action: 'reconcile-uncertain-send' });

    // Reconciling discovers existing providerTaskRef -> transitions cleanly to polling with unknown progress preserved as undefined.
    const reconciled = queue.reconcileUncertainSend(APPROVAL.durableJobId, {
      found: true,
      providerTaskRef: 'task-opaque-777',
    });
    expect(reconciled.phase).toBe('polling');
    expect(reconciled.providerTaskRef).toBe('task-opaque-777');
    expect(reconciled.progressPercent).toBeUndefined();
  });

  it('preserves accepted remote job across local Worker lease interruption and routes restart by phase & account availability', () => {
    const queue = new DurableGenerationJobQueue({ nowMs: () => 50_000 });
    const digest = computeGenerationApprovalDigest(APPROVAL);
    const began = queue.beginApprovedSubmission({
      approval: APPROVAL,
      account: ACCOUNT,
      expectedApprovalDigest: digest,
    });
    if (began.status !== 'succeeded')
      throw new Error('Expected beginApprovedSubmission to succeed');

    queue.recordProviderAccepted(
      APPROVAL.durableJobId,
      began.data.attempt.attemptId,
      'task-remote-9',
      {
        retryAfterMs: 3_000,
      },
    );
    queue.acquireWorkerLocalLease(APPROVAL.durableJobId, 'probe-local');
    const afterWorkerCrash = queue.onWorkerLeaseInterrupted(APPROVAL.durableJobId);
    expect(afterWorkerCrash.phase).toBe('polling');
    expect(afterWorkerCrash.providerTaskRef).toBe('task-remote-9');
    expect(afterWorkerCrash.workerLease).toBeUndefined();

    // Unavailable original account requires explicit reauth (never silently transfers to another account).
    expect(
      queue.planRestartRecovery(APPROVAL.durableJobId, { originalAccountAvailable: false }),
    ).toMatchObject({ action: 'require-account-reauth', providerTaskRef: 'task-remote-9' });

    // Available original account resumes bounded polling -> downloading -> importing.
    expect(
      queue.planRestartRecovery(APPROVAL.durableJobId, {
        originalAccountAvailable: true,
        providerRetryAfterMs: 4_000,
      }),
    ).toMatchObject({ action: 'poll-existing-task', delayMs: 4_000 });

    queue.setPhase(APPROVAL.durableJobId, 'downloading');
    expect(
      queue.planRestartRecovery(APPROVAL.durableJobId, { originalAccountAvailable: true }),
    ).toMatchObject({ action: 'resume-download' });

    queue.setPhase(APPROVAL.durableJobId, 'importing');
    expect(
      queue.planRestartRecovery(APPROVAL.durableJobId, { originalAccountAvailable: false }),
    ).toMatchObject({ action: 'resume-local-import' });
  });
});
