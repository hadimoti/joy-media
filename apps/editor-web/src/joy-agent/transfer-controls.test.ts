import { describe, expect, it } from 'vitest';
import {
  AgentRunUsageLedger,
  TransferControlGuard,
  UsageLedgerConflictError,
  isLoopbackOrLocalHost,
} from './transfer-controls.js';

describe('AI-01-T3 TransferControlGuard & AgentRunUsageLedger (OF-034, JOY-09)', () => {
  it('enforces excerpt-by-default egress, refuses full originals without opt-in, forbids 3D remote egress, and zeroes egress on revoke (JOY-09)', () => {
    const guard = new TransferControlGuard({
      runId: 'run-joy09-1',
      projectId: 'proj-1',
      allowRemoteTransfer: true,
    });

    // 1. Excerpt transfer succeeds and logs visible record against run
    const excerpt = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'api.openai.com',
      modality: 'frame',
      payloadKind: 'excerpt',
      bytes: 24_576,
      assetIds: ['asset-1'],
      now: '2026-12-09T12:00:00.000Z',
    });
    expect(excerpt.allowed).toBe(true);
    if (excerpt.allowed) {
      expect(excerpt.record).toMatchObject({
        runId: 'run-joy09-1',
        host: 'api.openai.com',
        modality: 'frame',
        payloadKind: 'excerpt',
        bytesSent: 24_576,
        assetIds: ['asset-1'],
      });
    }

    // 2. Full original media transfer is refused by default
    const deniedFull = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'api.openai.com',
      modality: 'video',
      payloadKind: 'full-original',
      bytes: 2_000_000,
      assetIds: ['asset-1'],
    });
    expect(deniedFull).toMatchObject({
      allowed: false,
      code: 'FULL_ORIGINAL_OPT_IN_REQUIRED',
      bytesSent: 0,
    });

    // 3. 3D/local reconstruction strictly allows 0 remote bytes
    const denied3dRemote = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'api.openai.com',
      modality: 'reconstruction-3d',
      payloadKind: 'reconstruction-3d',
      bytes: 4096,
      assetIds: ['asset-1'],
      isLocalEndpoint: false,
    });
    expect(denied3dRemote).toMatchObject({
      allowed: false,
      code: 'RECONSTRUCTION_LOCAL_ONLY',
      bytesSent: 0,
    });

    const local3d = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'localhost',
      modality: 'reconstruction-3d',
      payloadKind: 'reconstruction-3d',
      bytes: 4096,
      assetIds: ['asset-1'],
      isLocalEndpoint: true,
    });
    expect(local3d.allowed).toBe(true);
    expect(guard.getSummary().reconstructionRemoteBytesSent).toBe(0);

    // 4. Explicit per-run opt-in permits scoped full-original transfer
    guard.setFullOriginalOptIn({
      enabled: true,
      grantedByUser: true,
      runId: 'run-joy09-1',
      assetIds: ['asset-1'],
    });
    const allowedFull = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'api.openai.com',
      modality: 'video',
      payloadKind: 'full-original',
      bytes: 1_500_000,
      assetIds: ['asset-1'],
    });
    expect(allowedFull.allowed).toBe(true);

    // 5. Revoking consent mid-run zeroes all subsequent egress
    const bytesBeforeRevoke = guard.getSummary().totalRemoteBytesSent;
    guard.revokeConsent('User clicked Stop/Revoke');
    const postRevoke = guard.authorizeAndRecordTransfer({
      runId: 'run-joy09-1',
      host: 'api.openai.com',
      modality: 'audio',
      payloadKind: 'excerpt',
      bytes: 8_192,
      assetIds: ['asset-1'],
    });
    expect(postRevoke).toMatchObject({
      allowed: false,
      code: 'CONSENT_REVOKED',
      bytesSent: 0,
    });
    expect(guard.getSummary().totalRemoteBytesSent).toBe(bytesBeforeRevoke);
  });

  it('preserves unknown billing and cost across ledger reload', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const ledger = new AgentRunUsageLedger(storage);
    ledger.recordJobDispatch({
      runId: 'run',
      requestId: 'request',
      idempotencyKey: 'key',
      connectionId: 'route',
      routeKind: 'unknown',
      capability: 'text',
      modelId: 'model',
      estimatedCostUsd: 0,
      outcome: 'succeeded',
    });
    const restored = new AgentRunUsageLedger(storage).getRunSummary('run');
    expect(restored).toMatchObject({
      unknownJobs: 1,
      estimatedCostUsd: null,
      records: [{ routeKind: 'unknown', billable: null, estimatedCostUsd: null }],
    });
  });

  it('tracks idempotent per-run cost/usage with 0 billable jobs for disabled/local and 1 for retried paid request (OF-034)', () => {
    const rawStorage = new Map<string, string>();
    const storage = {
      getItem: (k: string) => rawStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        rawStorage.set(k, v);
      },
    };
    const ledger = new AgentRunUsageLedger(storage);

    // Disabled route -> 0 billable jobs, $0
    ledger.recordJobDispatch({
      runId: 'run-cost-1',
      requestId: 'req-disabled',
      idempotencyKey: 'idem-disabled',
      connectionId: 'disabled-route',
      routeKind: 'disabled',
      capability: 'image',
      modelId: 'none',
      estimatedCostUsd: 0.5,
      outcome: 'skipped-disabled',
    });

    // Local route -> 0 billable jobs, $0
    ledger.recordJobDispatch({
      runId: 'run-cost-1',
      requestId: 'req-local',
      idempotencyKey: 'idem-local',
      connectionId: 'local-ollama',
      routeKind: 'local',
      capability: 'text',
      modelId: 'qwen2.5:7b',
      estimatedCostUsd: 0,
      outcome: 'succeeded',
    });

    // Simulated paid route -> 1 billable job
    ledger.recordJobDispatch({
      runId: 'run-cost-1',
      requestId: 'req-paid-attempt-1',
      idempotencyKey: 'idem-paid-job',
      connectionId: 'minimax-byok',
      routeKind: 'paid',
      capability: 'image',
      modelId: 'MiniMax-H3-Image',
      estimatedCostUsd: 0.04,
      outcome: 'failed',
    });

    // Retry with same idempotencyKey -> billableJobs stays exactly 1!
    ledger.recordJobDispatch({
      runId: 'run-cost-1',
      requestId: 'req-paid-attempt-2',
      idempotencyKey: 'idem-paid-job',
      connectionId: 'minimax-byok',
      routeKind: 'paid',
      capability: 'image',
      modelId: 'MiniMax-H3-Image',
      estimatedCostUsd: 0.04,
      outcome: 'succeeded',
    });

    // Reusing same idempotencyKey with different cost/connection throws conflict
    expect(() =>
      ledger.recordJobDispatch({
        runId: 'run-cost-1',
        requestId: 'req-paid-conflict',
        idempotencyKey: 'idem-paid-job',
        connectionId: 'openai-byok',
        routeKind: 'paid',
        capability: 'image',
        modelId: 'gpt-image-1',
        estimatedCostUsd: 0.12,
        outcome: 'succeeded',
      }),
    ).toThrow(UsageLedgerConflictError);

    // Reload from persisted storage
    const reopened = new AgentRunUsageLedger(storage);
    const summary = reopened.getRunSummary('run-cost-1');
    expect(summary.billableJobs).toBe(1);
    expect(summary.disabledOrLocalJobs).toBe(2);
    expect(summary.retryAttempts).toBe(1);
    expect(summary.totalAttempts).toBe(4);
    expect(summary.estimatedCostUsd).toBe(0.04);
  });

  it('rejects spoofed local hosts, empty assetIds on full-original, negative bytes, invalid persisted ledger entries, and ensures atomic writes (AI-01 R2 Defect 6)', () => {
    expect(isLoopbackOrLocalHost('localhost:11434')).toBe(true);
    expect(isLoopbackOrLocalHost('127.0.0.1:8080')).toBe(true);
    expect(isLoopbackOrLocalHost('[::1]:8080')).toBe(true);
    expect(isLoopbackOrLocalHost('localhost.evil.com')).toBe(false);
    expect(isLoopbackOrLocalHost('api.openai.com')).toBe(false);

    const guard = new TransferControlGuard({
      runId: 'run-r2',
      projectId: 'proj-r2',
      allowRemoteTransfer: true,
    });
    guard.setFullOriginalOptIn({
      enabled: true,
      grantedByUser: true,
      runId: 'run-r2',
      assetIds: ['asset-1'],
    });

    // Spoofed local endpoint claiming api.openai.com must fail closed
    expect(
      guard.authorizeAndRecordTransfer({
        runId: 'run-r2',
        host: 'api.openai.com',
        modality: 'reconstruction-3d',
        payloadKind: 'reconstruction-3d',
        bytes: 1024,
        assetIds: ['asset-1'],
        isLocalEndpoint: true,
      }),
    ).toMatchObject({ allowed: false, code: 'LOCAL_ENDPOINT_HOST_MISMATCH', bytesSent: 0 });

    // Empty assetIds on full-original must fail closed
    expect(
      guard.authorizeAndRecordTransfer({
        runId: 'run-r2',
        host: 'api.openai.com',
        modality: 'video',
        payloadKind: 'full-original',
        bytes: 1024,
        assetIds: [],
      }),
    ).toMatchObject({ allowed: false, code: 'FULL_ORIGINAL_OPT_IN_REQUIRED', bytesSent: 0 });

    // Negative / NaN bytes must fail closed
    expect(
      guard.authorizeAndRecordTransfer({
        runId: 'run-r2',
        host: 'api.openai.com',
        modality: 'frame',
        payloadKind: 'excerpt',
        bytes: -50,
        assetIds: ['asset-1'],
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_TRANSFER_REQUEST', bytesSent: 0 });

    // Corrupted ledger cache entries with invalid outcome/negative cost/0 attempts are rejected
    const badStorage = {
      getItem: () =>
        JSON.stringify([
          {
            runId: 'run-bad',
            idempotencyKey: 'k1',
            lastRequestId: 'r1',
            connectionId: 'c1',
            routeKind: 'paid',
            capability: 'image',
            modelId: 'm1',
            billable: true,
            estimatedCostUsd: -1,
            attempts: 0,
            retryAttempts: 0,
            outcome: 'bogus',
            fingerprint: 'fp',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ]),
      setItem: () => {
        throw new Error('disk full');
      },
    };
    const atomicLedger = new AgentRunUsageLedger(badStorage);
    expect(atomicLedger.getRunSummary('run-bad').totalAttempts).toBe(0);
    expect(() =>
      atomicLedger.recordJobDispatch({
        runId: 'run-bad',
        requestId: 'req-1',
        idempotencyKey: 'k-atomic',
        connectionId: 'openai',
        routeKind: 'paid',
        capability: 'image',
        modelId: 'gpt-4o',
        estimatedCostUsd: 0.05,
        outcome: 'succeeded',
      }),
    ).toThrow('disk full');
    // Failed persistence left in-memory ledger unmodified
    expect(atomicLedger.getRunSummary('run-bad').billableJobs).toBe(0);
  });
});
