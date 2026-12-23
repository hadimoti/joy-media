import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  ensureTelegramStateSchema,
  isApprovedAcpModelRoute,
  isApprovedProviderModelRoute,
  parseApprovedModelRoute,
  SqliteTelegramStateStore,
  TELEGRAM_JOURNAL_RETENTION_MS,
  type ApprovedAcpModelRoute,
} from './telegram-state.js';

function setupStore(startMs = 1_734_740_000_000) {
  let nowMs = startMs;
  const db = new DatabaseSync(':memory:');
  ensureTelegramStateSchema(db);
  const store = new SqliteTelegramStateStore(db, {
    now: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
  });
  return {
    db,
    store,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
  };
}

describe('SqliteTelegramStateStore', () => {
  it('defaults to disabled bot config with zero token columns and persists metadata', () => {
    const { store, db } = setupStore();
    expect(store.getBotConfig('default')).toBeUndefined();

    const saved = store.saveBotConfig({
      profileId: 'default',
      enabled: false,
      paused: false,
      botId: '123456789',
      botUsername: 'joy_test_bot',
      botFirstName: 'JoyBot',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'sha256:abcdef123456',
    });

    expect(saved.enabled).toBe(false);
    expect(saved.grantGeneration).toBe(1);
    expect(saved.nextOffset).toBeUndefined();
    expect(store.getBotConfig('default')).toEqual(saved);

    // Schema must never have a raw token column or raw payload column
    const configCols = db.prepare('PRAGMA table_info(telegram_bot_config)').all() as Array<{
      name: string;
    }>;
    expect(configCols.map((c) => c.name)).not.toContain('bot_token');
    expect(configCols.map((c) => c.name)).not.toContain('token');

    const journalCols = db.prepare('PRAGMA table_info(telegram_update_journal)').all() as Array<{
      name: string;
    }>;
    expect(journalCols.map((c) => c.name)).not.toContain('raw_payload');
    expect(journalCols.map((c) => c.name)).not.toContain('message_text');
  });

  it('persists pairing and session grants with revocation generation', () => {
    const { store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123456789',
      botUsername: 'joy_test_bot',
      botFirstName: 'JoyBot',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });

    const pairing = store.savePairing({
      profileId: 'default',
      botId: '123456789',
      chatId: '99887766',
      senderId: '99887766',
      senderLabel: 'Filmmaker',
    });
    expect(pairing.status).toBe('confirmed');
    expect(store.getActivePairing('default', '123456789')).toEqual(pairing);

    const grant = store.saveSessionGrant({
      grantId: 'grant-1',
      profileId: 'default',
      catalogProjectId: 'cat-proj-1',
      timelineProjectId: 'tl-proj-1',
      sessionId: 'sess-a',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
      },
    });
    expect(grant.status).toBe('active');
    expect(grant.grantGeneration).toBe(2);
    expect(grant.botId).toBe('123456789');
    expect(grant.pairingId).toBe(pairing.pairingId);

    expect(store.listActiveGrantsForProject('default', 'cat-proj-1', 'tl-proj-1')).toHaveLength(1);
    // Copied project with different timelineProjectId gets ZERO grants
    expect(store.listActiveGrantsForProject('default', 'cat-proj-1', 'tl-proj-copy')).toEqual([]);

    // Revoke grant
    expect(store.revokeSessionGrant('default', 'grant-1')).toBe(true);
    expect(store.listActiveGrantsForProject('default', 'cat-proj-1', 'tl-proj-1')).toEqual([]);
    expect(store.getBotConfig('default')?.grantGeneration).toBe(3);
  });

  it('revokes pairing, grants, clears offset, and bumps grantGeneration on token rotation and disconnect', () => {
    const { store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '111',
      botUsername: 'bot_one',
      botFirstName: 'Bot One',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    store.savePairing({
      profileId: 'default',
      botId: '111',
      chatId: '555',
      senderId: '555',
      senderLabel: 'Hadi',
    });
    store.saveSessionGrant({
      grantId: 'g-1',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's1',
      alias: 'Scene 1',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
      },
    });
    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '111',
      updateId: 42,
      requestId: 'req-42',
      operationId: 'op-42',
      stage: 'delivered',
      disposition: 'ok',
    });
    expect(store.getBotConfig('default')?.nextOffset).toBe(43);

    // Rotate bot token
    const rotated = store.rotateBotConfig({
      profileId: 'default',
      botId: '222',
      botUsername: 'bot_two',
      botFirstName: 'Bot Two',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-2',
    });
    expect(rotated.botId).toBe('222');
    expect(rotated.grantGeneration).toBe(3);
    expect(rotated.nextOffset).toBeUndefined();
    expect(store.getActivePairing('default', '111')).toBeUndefined();
    expect(store.getActivePairing('default', '222')).toBeUndefined();
    expect(store.listActiveGrants('default')).toEqual([]);

    // Full disconnect
    store.disconnectBot('default');
    const afterDisconnect = store.getBotConfig('default');
    expect(afterDisconnect?.enabled).toBe(false);
    expect(afterDisconnect?.secretHandleId).toBeUndefined();
    expect(afterDisconnect?.grantGeneration).toBe(4);
  });

  it('persists update journal and nextOffset transactionally and supports stage progression', () => {
    const { store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });

    const claimed = store.claimUpdate({
      botId: '123',
      updateId: 100,
      requestId: 'req-100',
      operationId: 'op-100',
      bindingId: 'bind-1',
      grantId: 'grant-1',
    });
    expect(claimed.inserted).toBe(true);
    expect(claimed.entry.stage).toBe('claimed');

    // Duplicate claim returns inserted: false and existing entry
    const dup = store.claimUpdate({
      botId: '123',
      updateId: 100,
      requestId: 'req-dup',
      operationId: 'op-dup',
    });
    expect(dup.inserted).toBe(false);
    expect(dup.entry.requestId).toBe('req-100');

    // Progress stages and advance offset atomically
    store.updateJournalStage('123', 100, {
      stage: 'user-saved',
      userMessageId: 'msg-u-1',
      assistantMessageId: 'msg-a-1',
    });
    store.updateJournalStage('123', 100, { stage: 'dispatch-started' });
    store.updateJournalStage('123', 100, {
      stage: 'reply-saved',
      savedReplyHash: 'sha256:reply1',
      totalParts: 2,
    });
    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123',
      updateId: 100,
      requestId: 'req-100',
      operationId: 'op-100',
      stage: 'delivered',
      disposition: 'delivered',
      acknowledgedParts: 2,
      totalParts: 2,
    });

    const entry = store.getJournalEntry('123', 100);
    expect(entry).toMatchObject({
      stage: 'delivered',
      userMessageId: 'msg-u-1',
      assistantMessageId: 'msg-a-1',
      acknowledgedParts: 2,
      totalParts: 2,
    });
    expect(store.getBotConfig('default')?.nextOffset).toBe(101);
  });

  it('prunes resolved journal entries after 48h while retaining unresolved entries', () => {
    const { store, advanceMs } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });

    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123',
      updateId: 1,
      requestId: 'r1',
      operationId: 'o1',
      stage: 'delivered',
      disposition: 'ok',
    });
    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123',
      updateId: 2,
      requestId: 'r2',
      operationId: 'o2',
      stage: 'expired',
      disposition: 'offline',
    });
    store.claimUpdate({ botId: '123', updateId: 3, requestId: 'r3', operationId: 'o3' });
    store.updateJournalStage('123', 3, { stage: 'delivery-uncertain' });
    store.claimUpdate({ botId: '123', updateId: 4, requestId: 'r4', operationId: 'o4' });
    store.updateJournalStage('123', 4, { stage: 'dispatch-started' });

    // Before 48h: nothing pruned
    advanceMs(TELEGRAM_JOURNAL_RETENTION_MS - 1_000);
    expect(store.pruneExpiredJournal()).toBe(0);

    // Past 48h: resolved (1, 2) are pruned; unresolved (3, 4) are retained!
    advanceMs(2_000);
    expect(store.pruneExpiredJournal()).toBe(2);
    expect(store.getJournalEntry('123', 1)).toBeUndefined();
    expect(store.getJournalEntry('123', 2)).toBeUndefined();
    expect(store.getJournalEntry('123', 3)?.stage).toBe('delivery-uncertain');
    expect(store.getJournalEntry('123', 4)?.stage).toBe('dispatch-started');
  });

  it('enforces exclusive leased bot ownership locks and allows reclaim after crash expiry', () => {
    const { store, advanceMs } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });

    expect(store.acquireOwnerLock('default', 'owner-a', 30_000)).toBe(true);
    expect(store.acquireOwnerLock('default', 'owner-b', 30_000)).toBe(false);
    // Re-acquiring / renewing with the same owner extends the lease
    advanceMs(20_000);
    expect(store.renewOwnerLock('default', 'owner-a', 30_000)).toBe(true);
    advanceMs(20_000);
    expect(store.acquireOwnerLock('default', 'owner-b', 30_000)).toBe(false);

    // Simulating crash: owner-a stops renewing; after TTL expires, owner-b cleanly reclaims!
    advanceMs(15_000);
    expect(store.acquireOwnerLock('default', 'owner-b', 30_000)).toBe(true);
    expect(store.releaseOwnerLock('default', 'owner-a')).toBe(false);
    expect(store.releaseOwnerLock('default', 'owner-b')).toBe(true);
  });

  it('persists local_only across bot config saves, rotations, disconnects, and store restarts', () => {
    const { db, store } = setupStore();
    // Setting local_only before any bot is connected creates and persists the setting
    expect(store.setLocalOnly('default', true).localOnly).toBe(true);

    // Connecting, rotating, or disconnecting must preserve local_only
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    expect(store.getBotConfig('default')?.localOnly).toBe(true);

    // Reopen a fresh store on the same SQLite DB (simulates restart)
    const restarted = new SqliteTelegramStateStore(db);
    expect(restarted.getBotConfig('default')?.localOnly).toBe(true);

    restarted.setLocalOnly('default', false);
    expect(restarted.getBotConfig('default')?.localOnly).toBe(false);
  });

  it('enforces monotonic journal stage progression (never regresses terminal or later stages)', () => {
    const { store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });

    store.claimUpdate({ botId: '123', updateId: 50, requestId: 'r50', operationId: 'o50' });
    store.updateJournalStage('123', 50, { stage: 'dispatch-started', userMessageId: 'u50' });
    // Attempting to regress dispatch-started -> user-saved must keep dispatch-started!
    store.updateJournalStage('123', 50, { stage: 'user-saved' });
    expect(store.getJournalEntry('123', 50)?.stage).toBe('dispatch-started');

    // Advance to delivered
    store.updateJournalStage('123', 50, {
      stage: 'delivered',
      disposition: 'delivered',
      acknowledgedParts: 2,
      totalParts: 2,
    });

    // Late recordUpdateAndAdvanceOffset with an earlier stage must NOT regress delivered,
    // while still advancing nextOffset cleanly!
    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123',
      updateId: 50,
      requestId: 'r50',
      operationId: 'o50',
      stage: 'user-saved',
      disposition: 'prompt-in-flight',
      acknowledgedParts: 0,
      totalParts: 0,
    });
    const entry = store.getJournalEntry('123', 50);
    expect(entry?.stage).toBe('delivered');
    expect(entry?.disposition).toBe('delivered');
    expect(entry?.acknowledgedParts).toBe(2);
    expect(store.getBotConfig('default')?.nextOffset).toBe(51);
  });

  it('revokes any prior active grant for the same session when re-shared', () => {
    const { store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '555',
      senderId: '555',
      senderLabel: 'Filmmaker',
    });
    const route = {
      connectionId: 'conn-1',
      profileId: 'conn-1',
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      modelLabel: 'GPT-4o mini',
    };
    store.saveSessionGrant({
      grantId: 'g-old',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 'sess-1',
      alias: 'Old alias',
      approvedRoute: route,
    });
    store.saveSessionGrant({
      grantId: 'g-new',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 'sess-1',
      alias: 'New alias',
      approvedRoute: route,
    });

    expect(store.getSessionGrant('g-old')?.status).toBe('revoked');
    expect(store.getSessionGrant('g-new')?.status).toBe('active');
    expect(store.listActiveGrantsForProject('default', 'c1', 't1').map((g) => g.grantId)).toEqual([
      'g-new',
    ]);
  });

  it('R1: binds grants to confirmed pairingId, revokes atomically on unpair/replacement/re-pair, rejects legacy rows, rolls back failed txn, and preserves valid grants across restart and unrelated session revocation', () => {
    const { db, store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    const route = {
      connectionId: 'conn-1',
      profileId: 'conn-1',
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      modelLabel: 'GPT-4o mini',
    };

    // Cannot share without a confirmed pairing
    expect(() =>
      store.saveSessionGrant({
        grantId: 'g-unpaired',
        profileId: 'default',
        catalogProjectId: 'c1',
        timelineProjectId: 't1',
        sessionId: 's1',
        alias: 'Unpaired',
        approvedRoute: route,
      }),
    ).toThrow(/confirmed Telegram pairing/i);

    // Pair A and share two sessions
    const pairingA = store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '111',
      senderId: '111',
      senderLabel: 'Account A',
    });
    store.saveSessionGrant({
      grantId: 'g-a1',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's1',
      alias: 'Scene A1',
      approvedRoute: route,
    });
    store.saveSessionGrant({
      grantId: 'g-a2',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's2',
      alias: 'Scene A2',
      approvedRoute: route,
    });

    // Revoking one unrelated session leaves other valid grants intact for the same pairingId
    expect(store.revokeSessionGrant('default', 'g-a2')).toBe(true);
    expect(store.listActiveGrantsForProject('default', 'c1', 't1').map((g) => g.grantId)).toEqual([
      'g-a1',
    ]);
    expect(store.getActivePairing('default', '123')?.pairingId).toBe(pairingA.pairingId);

    // Normal restart preserves unchanged pairing and valid grant
    const restarted = new SqliteTelegramStateStore(db);
    expect(
      restarted.listActiveGrantsForProject('default', 'c1', 't1').map((g) => g.grantId),
    ).toEqual(['g-a1']);
    expect(restarted.getActiveGrantForCurrentPairing('default', 'g-a1')?.grantId).toBe('g-a1');

    // Legacy grant row inserted directly without pairing_id/bot_id is rejected on list & lookup
    db.prepare(
      `INSERT INTO telegram_session_grants
         (grant_id, profile_id, bot_id, pairing_id, catalog_project_id, timeline_project_id, session_id, alias, approved_route_json, grant_generation, status, created_at, updated_at)
       VALUES ('g-legacy', 'default', NULL, NULL, 'c1', 't1', 's-leg', 'Legacy', ?, 1, 'active', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z')`,
    ).run(JSON.stringify(route));
    expect(store.listActiveGrantsForProject('default', 'c1', 't1').map((g) => g.grantId)).toEqual([
      'g-a1',
    ]);
    expect(store.getActiveGrantForCurrentPairing('default', 'g-legacy')).toBeUndefined();

    // Failed transaction rollback during revokePairing preserves both pairing and active grant atomically
    db.exec(
      `CREATE TRIGGER fail_grant_revoke_test BEFORE UPDATE ON telegram_session_grants
         WHEN NEW.status = 'revoked'
       BEGIN
         SELECT RAISE(ABORT, 'simulated-grant-revoke-failure');
       END;`,
    );
    expect(() => store.revokePairing('default')).toThrow(/simulated-grant-revoke-failure/);
    db.exec('DROP TRIGGER fail_grant_revoke_test');
    expect(store.getActivePairing('default', '123')?.pairingId).toBe(pairingA.pairingId);
    expect(store.getSessionGrant('g-a1')?.status).toBe('active');

    // A -> revoke -> B: A's grant is revoked and B sees zero grants until fresh share
    expect(store.revokePairing('default')).toBe(true);
    expect(store.getSessionGrant('g-a1')?.status).toBe('revoked');
    expect(store.listActiveGrants('default')).toEqual([]);

    const pairingB = store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '222',
      senderId: '222',
      senderLabel: 'Account B',
    });
    expect(pairingB.pairingId).not.toBe(pairingA.pairingId);
    expect(store.listActiveGrantsForProject('default', 'c1', 't1')).toEqual([]);
    expect(store.getActiveGrantForCurrentPairing('default', 'g-a1')).toBeUndefined();

    // Fresh share to B works
    const grantB = store.saveSessionGrant({
      grantId: 'g-b1',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's1',
      alias: 'Scene B1',
      approvedRoute: route,
    });
    expect(grantB.pairingId).toBe(pairingB.pairingId);
    expect(store.listActiveGrantsForProject('default', 'c1', 't1').map((g) => g.grantId)).toEqual([
      'g-b1',
    ]);

    // Direct replacement B -> C without prior revoke atomically revokes B's grant
    const pairingC = store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '333',
      senderId: '333',
      senderLabel: 'Account C',
    });
    expect(pairingC.pairingId).not.toBe(pairingB.pairingId);
    expect(store.getSessionGrant('g-b1')?.status).toBe('revoked');
    expect(store.listActiveGrantsForProject('default', 'c1', 't1')).toEqual([]);

    // Same account C after explicit unpair gets a new pairingId and zero inherited shares
    store.saveSessionGrant({
      grantId: 'g-c1',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's1',
      alias: 'Scene C1',
      approvedRoute: route,
    });
    expect(store.revokePairing('default')).toBe(true);
    const pairingC2 = store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '333',
      senderId: '333',
      senderLabel: 'Account C',
    });
    expect(pairingC2.pairingId).not.toBe(pairingC.pairingId);
    expect(store.getSessionGrant('g-c1')?.status).toBe('revoked');
    expect(store.listActiveGrantsForProject('default', 'c1', 't1')).toEqual([]);
  });

  it('Priority 2: validates discriminated ApprovedModelRoute (provider vs acp) on write and fails closed on corrupted SQLite rows', () => {
    const { db, store } = setupStore();
    store.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    store.savePairing({
      profileId: 'default',
      botId: '123',
      chatId: '111',
      senderId: '111',
      senderLabel: 'Hadi',
    });

    // Legacy provider route without engineKind parses cleanly as provider
    const legacyProvider = parseApprovedModelRoute({
      connectionId: 'conn-1',
      profileId: 'conn-1',
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      modelLabel: 'GPT-4o mini',
    });
    expect(legacyProvider).toBeDefined();
    expect(legacyProvider && isApprovedProviderModelRoute(legacyProvider)).toBe(true);
    expect(legacyProvider && isApprovedAcpModelRoute(legacyProvider)).toBe(false);

    // Missing provider is NEVER inferred as ACP
    expect(
      parseApprovedModelRoute({
        connectionId: 'conn-1',
        profileId: 'conn-1',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen3.8-Flash',
      }),
    ).toBeUndefined();

    // Valid ACP exact route (cli-stream-json)
    const acpExact: ApprovedAcpModelRoute = {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      modelLabel: 'Qwen Code · Qwen3.8-Flash',
      configGeneration: 1,
      continuationMode: 'exact',
      bindingRefId: 'bind-ref-1',
      bindingRevision: 2,
      policy: 'replies-only',
    };
    const parsedExact = parseApprovedModelRoute(acpExact);
    expect(parsedExact).toEqual(acpExact);
    expect(parsedExact && isApprovedAcpModelRoute(parsedExact)).toBe(true);

    // Valid ACP history route (acp-stdio, no bindingRefId required)
    const acpHistory: ApprovedAcpModelRoute = {
      engineKind: 'acp',
      acpAgentId: 'claude',
      adapterKind: 'acp-stdio',
      modelId: 'claude-sonnet-4',
      modelLabel: 'Claude Code · Default',
      configGeneration: 1,
      continuationMode: 'history',
      policy: 'replies-only',
    };
    expect(parseApprovedModelRoute(acpHistory)).toEqual(acpHistory);

    // Rejects ACP exact route missing bindingRefId or bindingRevision
    expect(
      parseApprovedModelRoute({
        ...acpExact,
        bindingRefId: undefined,
      }),
    ).toBeUndefined();
    expect(
      parseApprovedModelRoute({
        ...acpExact,
        bindingRevision: 0,
      }),
    ).toBeUndefined();

    // Rejects unknown/sensitive keys (upstreamSessionId, workspaceCwd, cliArgs)
    expect(
      parseApprovedModelRoute({
        ...acpExact,
        upstreamSessionId: 'raw-upstream-id',
      }),
    ).toBeUndefined();
    expect(
      parseApprovedModelRoute({
        ...acpHistory,
        workspaceCwd: 'C:\\secret\\repo',
      }),
    ).toBeUndefined();

    // Rejects non-replies-only policy or unknown adapterKind
    expect(
      parseApprovedModelRoute({
        ...acpExact,
        policy: 'full-edit',
      }),
    ).toBeUndefined();
    expect(
      parseApprovedModelRoute({
        ...acpExact,
        adapterKind: 'shell-exec',
      }),
    ).toBeUndefined();

    // Round-trips valid ACP exact & history grants through SQLite
    const savedExact = store.saveSessionGrant({
      grantId: 'g-acp-exact',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's-acp-1',
      alias: 'Qwen Edit',
      approvedRoute: acpExact,
    });
    expect(savedExact.approvedRoute).toEqual(acpExact);
    expect(store.getActiveGrantForCurrentPairing('default', 'g-acp-exact')?.approvedRoute).toEqual(
      acpExact,
    );

    const savedHistory = store.saveSessionGrant({
      grantId: 'g-acp-history',
      profileId: 'default',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      sessionId: 's-acp-2',
      alias: 'Claude Notes',
      approvedRoute: acpHistory,
    });
    expect(savedHistory.approvedRoute).toEqual(acpHistory);

    // Writing an invalid ACP route fails closed before SQLite insert
    expect(() =>
      store.saveSessionGrant({
        grantId: 'g-acp-bad',
        profileId: 'default',
        catalogProjectId: 'c1',
        timelineProjectId: 't1',
        sessionId: 's-acp-bad',
        alias: 'Bad',
        approvedRoute: {
          ...acpExact,
          bindingRefId: undefined,
        } as unknown as ApprovedAcpModelRoute,
      }),
    ).toThrow(/Invalid or ambiguous approved model route/i);

    // Corrupted approved_route_json row in SQLite fails closed on read & list (skipped, never inferred)
    db.prepare(
      `INSERT INTO telegram_session_grants
         (grant_id, profile_id, bot_id, pairing_id, catalog_project_id, timeline_project_id, session_id, alias, approved_route_json, grant_generation, status, created_at, updated_at)
       VALUES ('g-corrupt', 'default', '123', ?, 'c1', 't1', 's-corrupt', 'Corrupt', ?, 1, 'active', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z')`,
    ).run(
      savedExact.pairingId ?? 'pair-missing',
      JSON.stringify({ engineKind: 'acp', acpAgentId: 'qwen', continuationMode: 'exact' }),
    );
    expect(store.getSessionGrant('g-corrupt')).toBeUndefined();
    expect(store.getActiveGrantForCurrentPairing('default', 'g-corrupt')).toBeUndefined();
    expect(store.listActiveGrants('default').map((g) => g.grantId)).toEqual([
      'g-acp-exact',
      'g-acp-history',
    ]);

    // P2-1: promoteAcpGrantToExact upgrades history -> exact in place without bumping grantGeneration
    const genBefore = store.getBotConfig('default')!.grantGeneration;
    const promoted = store.promoteAcpGrantToExact('default', 'g-acp-history', {
      bindingRefId: 'bind-promoted-1',
      bindingRevision: 1,
      modelId: 'claude-sonnet-4-5',
    });
    expect(promoted).toBeDefined();
    expect(promoted?.approvedRoute).toEqual({
      ...acpHistory,
      modelId: 'claude-sonnet-4-5',
      continuationMode: 'exact',
      bindingRefId: 'bind-promoted-1',
      bindingRevision: 1,
    });
    expect(store.getBotConfig('default')!.grantGeneration).toBe(genBefore);
    expect(
      store.getActiveGrantForCurrentPairing('default', 'g-acp-history')?.approvedRoute,
    ).toEqual(promoted?.approvedRoute);

    // Rejects invalid promotion inputs (bad revision or bad bindingRefId)
    expect(
      store.promoteAcpGrantToExact('default', 'g-acp-history', {
        bindingRefId: 'bind-promoted-2',
        bindingRevision: 0,
      }),
    ).toBeUndefined();
    expect(
      store.promoteAcpGrantToExact('default', 'g-acp-history', {
        bindingRefId: '../bad',
        bindingRevision: 2,
      }),
    ).toBeUndefined();
  });
});
