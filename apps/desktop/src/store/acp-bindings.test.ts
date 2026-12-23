import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from './local-database.js';
import {
  AcpBindingError,
  isSyntheticOrInvalidUpstreamSessionId,
  toAcpBindingPublicSummary,
} from './acp-bindings.js';

describe('SqliteAcpBindingStore (LocalDatabase.acpBindings)', () => {
  const tempDirs: string[] = [];
  const dbs: LocalDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      try {
        dbs.pop()!.close();
      } catch {
        /* already closed */
      }
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore transient Windows lock */
      }
    }
  });

  function openDb(
    dbPath?: string,
    now = () => '2026-12-21T12:00:00.000Z',
  ): {
    db: LocalDatabase;
    filePath: string;
  } {
    const filePath =
      dbPath ?? join(mkdtempSync(join(tmpdir(), 'joy-acp-bindings-')), 'local.sqlite');
    if (!dbPath) {
      tempDirs.push(join(filePath, '..'));
    }
    const db = new LocalDatabase({ filePath, now });
    dbs.push(db);
    return { db, filePath };
  }

  it('persists verified bindings in profile SQLite across restart and keeps sensitive fields out of public summaries', () => {
    const { db, filePath } = openDb();
    const created = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-proj-A',
      timelineProjectId: 'tl-proj-A',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: '550e8400-e29b-41d4-a716-446655440001',
      modelId: 'qwen3.8-flash',
      effort: 'low',
      workspaceCwd: 'D:\\Users\\Example\\WorkspaceA',
      joyCodeIndexRevision: 'rev-10',
      continuationMode: 'exact',
      configGeneration: 1,
    });

    expect(created.bindingRefId).toMatch(/^acpb_[a-f0-9]+$/);
    expect(created.bindingRevision).toBe(1);
    expect(created.status).toBe('verified');
    expect(created.turnState).toBe('idle');

    // Public summary strictly omits upstreamSessionId and workspaceCwd.
    const pub = toAcpBindingPublicSummary(created);
    expect(pub).not.toHaveProperty('upstreamSessionId');
    expect(pub).not.toHaveProperty('workspaceCwd');
    expect(JSON.stringify(pub)).not.toContain('550e8400-e29b-41d4-a716-446655440001');
    expect(JSON.stringify(pub)).not.toContain('WorkspaceA');

    // Reopen database (cold restart) and verify binding survives intact.
    db.close();
    const { db: reopened } = openDb(filePath, () => '2026-12-21T12:05:00.000Z');
    const found = reopened.acpBindings.getByRefId(created.bindingRefId);
    expect(found).toMatchObject({
      bindingRefId: created.bindingRefId,
      upstreamSessionId: '550e8400-e29b-41d4-a716-446655440001',
      modelId: 'qwen3.8-flash',
      effort: 'low',
      workspaceCwd: 'D:\\Users\\Example\\WorkspaceA',
      status: 'verified',
      bindingRevision: 1,
    });

    // Updating the same upstream handle increments bindingRevision in place.
    const updated = reopened.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-proj-A',
      timelineProjectId: 'tl-proj-A',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: '550e8400-e29b-41d4-a716-446655440001',
      modelId: 'qwen3.8-flash',
      effort: 'low',
      workspaceCwd: 'D:\\Users\\Example\\WorkspaceA',
      joyCodeIndexRevision: 'rev-11',
      continuationMode: 'exact',
      configGeneration: 1,
      expectedBindingRefId: created.bindingRefId,
    });
    expect(updated.bindingRefId).toBe(created.bindingRefId);
    expect(updated.bindingRevision).toBe(2);
    expect(updated.joyCodeIndexRevision).toBe('rev-11');
  });

  it('rejects synthetic/placeholder upstream session IDs and flag-like values', () => {
    expect(isSyntheticOrInvalidUpstreamSessionId('qwen-1234567890', 'qwen')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('claude-abcdef1234', 'claude')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('synthetic-001', 'qwen')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('placeholder-abc', 'qwen')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('--resume', 'qwen')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('has spaces', 'qwen')).toBe(true);
    expect(isSyntheticOrInvalidUpstreamSessionId('', 'qwen')).toBe(true);
    expect(
      isSyntheticOrInvalidUpstreamSessionId('550e8400-e29b-41d4-a716-446655440001', 'qwen'),
    ).toBe(false);

    const { db } = openDb();
    expect(() =>
      db.acpBindings.upsertVerifiedBinding({
        profileId: 'profile-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        upstreamSessionId: 'qwen-abcd123456',
        modelId: 'qwen4-max',
        workspaceCwd: 'C:\\Work',
        continuationMode: 'exact',
      }),
    ).toThrow(AcpBindingError);

    try {
      db.acpBindings.upsertVerifiedBinding({
        profileId: 'profile-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        upstreamSessionId: 'qwen-abcd123456',
        modelId: 'qwen4-max',
        workspaceCwd: 'C:\\Work',
        continuationMode: 'exact',
      });
    } catch (err) {
      expect((err as AcpBindingError).code).toBe('SYNTHETIC_UPSTREAM_ID');
    }
  });

  it('rejects upstream ID collisions across copied projects or decoy conversations', () => {
    const { db } = openDb();
    db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-orig',
      timelineProjectId: 'tl-orig',
      sessionId: 'sess-orig',
      conversationId: 'conv-orig',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: 'upstream-real-handle-99',
      modelId: 'qwen3.8-flash',
      workspaceCwd: 'C:\\Projects\\Orig',
      continuationMode: 'exact',
    });

    // A copied project attempting to bind the exact same upstreamSessionId must fail with BINDING_COLLISION.
    expect(() =>
      db.acpBindings.upsertVerifiedBinding({
        profileId: 'profile-1',
        catalogProjectId: 'cat-copy',
        timelineProjectId: 'tl-copy',
        sessionId: 'sess-orig',
        conversationId: 'conv-orig',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        upstreamSessionId: 'upstream-real-handle-99',
        modelId: 'qwen3.8-flash',
        workspaceCwd: 'C:\\Projects\\Copy',
        continuationMode: 'exact',
      }),
    ).toThrowError(expect.objectContaining({ code: 'BINDING_COLLISION' }));
  });

  it('enforces project, session, agent, model, effort, generation, and status checks on verifyBindingForRemote', () => {
    const { db } = openDb();
    const record = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: 'upstream-valid-1',
      modelId: 'qwen3.8-flash',
      effort: 'medium',
      workspaceCwd: 'C:\\Work',
      continuationMode: 'exact',
      configGeneration: 2,
    });

    const baseLookup = {
      bindingRefId: record.bindingRefId,
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen' as const,
      adapterKind: 'cli-stream-json' as const,
      expectedModelId: 'qwen3.8-flash',
      expectedEffort: 'medium',
      expectedConfigGeneration: 2,
      expectedBindingRevision: 1,
    };

    expect(db.acpBindings.verifyBindingForRemote(baseLookup).ok).toBe(true);
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, catalogProjectId: 'cat-copy' }),
    ).toMatchObject({ ok: false, code: 'PROJECT_MISMATCH' });
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, timelineProjectId: 'tl-copy' }),
    ).toMatchObject({ ok: false, code: 'PROJECT_MISMATCH' });
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, sessionId: 'sess-other' }),
    ).toMatchObject({ ok: false, code: 'SESSION_MISMATCH' });
    expect(db.acpBindings.verifyBindingForRemote({ ...baseLookup, agentId: 'grok' })).toMatchObject(
      { ok: false, code: 'AGENT_MISMATCH' },
    );
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, adapterKind: 'acp-stdio' }),
    ).toMatchObject({ ok: false, code: 'ADAPTER_MISMATCH' });
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, expectedModelId: 'qwen4-max' }),
    ).toMatchObject({ ok: false, code: 'MODEL_MISMATCH' });
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, expectedEffort: 'high' }),
    ).toMatchObject({ ok: false, code: 'EFFORT_MISMATCH' });
    expect(
      db.acpBindings.verifyBindingForRemote({ ...baseLookup, expectedConfigGeneration: 3 }),
    ).toMatchObject({ ok: false, code: 'STALE_GENERATION' });

    db.acpBindings.revokeBinding(record.bindingRefId);
    expect(db.acpBindings.verifyBindingForRemote(baseLookup)).toMatchObject({
      ok: false,
      code: 'BINDING_REVOKED',
    });
  });

  it('quarantines incomplete in-flight bindings after an unclean crash and rejects exact resume until reconciled', () => {
    const { db, filePath } = openDb();
    const record = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: 'upstream-crash-1',
      modelId: 'qwen3.8-flash',
      workspaceCwd: 'C:\\Work',
      continuationMode: 'exact',
    });

    // Simulate turn starting and process crashing before completion.
    db.acpBindings.markTurnInFlight(record.bindingRefId);
    db.close();

    const { db: reopened } = openDb(filePath, () => '2026-12-21T12:10:00.000Z');
    const quarantined = reopened.acpBindings.recoverInterruptedBindings();
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]?.bindingRefId).toBe(record.bindingRefId);
    expect(quarantined[0]?.status).toBe('quarantined');

    const check = reopened.acpBindings.verifyBindingForRemote({
      bindingRefId: record.bindingRefId,
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
    });
    expect(check).toMatchObject({ ok: false, code: 'BINDING_QUARANTINED' });
  });

  it('revokes superseded upstream bindings for the same scope when history mode creates a new upstream context', () => {
    const { db } = openDb();
    const first = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: 'upstream-old-1',
      modelId: 'qwen3.8-flash',
      workspaceCwd: 'C:\\Work',
      continuationMode: 'exact',
    });

    const replacement = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: 'upstream-new-2',
      modelId: 'qwen3.8-flash',
      workspaceCwd: 'C:\\Work',
      continuationMode: 'exact',
    });

    expect(replacement.bindingRefId).not.toBe(first.bindingRefId);
    expect(db.acpBindings.getByRefId(first.bindingRefId)?.status).toBe('revoked');
    expect(db.acpBindings.getByRefId(replacement.bindingRefId)?.status).toBe('verified');
  });

  it('normalizes Qwen subscription-prefixed model slugs consistently on write and verifyBindingForRemote', () => {
    const { db } = openDb();
    const record = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-qwen-norm',
      conversationId: 'conv-qwen-norm',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: '550e8400-e29b-41d4-a716-446655440077',
      modelId: 'qwen-subscription/qwen4-max',
      workspaceCwd: 'C:\\Work',
      continuationMode: 'exact',
    });

    expect(record.modelId).toBe('qwen4-max');

    expect(
      db.acpBindings.verifyBindingForRemote({
        bindingRefId: record.bindingRefId,
        profileId: 'profile-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-qwen-norm',
        conversationId: 'conv-qwen-norm',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        expectedModelId: 'qwen4-max',
      }).ok,
    ).toBe(true);

    expect(
      db.acpBindings.verifyBindingForRemote({
        bindingRefId: record.bindingRefId,
        profileId: 'profile-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-qwen-norm',
        conversationId: 'conv-qwen-norm',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        expectedModelId: 'qwen-subscription/qwen4-max',
      }).ok,
    ).toBe(true);

    expect(
      db.acpBindings.verifyBindingForRemote({
        bindingRefId: record.bindingRefId,
        profileId: 'profile-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-qwen-norm',
        conversationId: 'conv-qwen-norm',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        expectedModelId: 'qwen3.8-flash',
      }),
    ).toMatchObject({ ok: false, code: 'MODEL_MISMATCH' });
  });
});
