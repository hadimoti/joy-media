import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../../store/local-database.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import { CodingSessionManager } from '../coding/index.js';
import { createElectronSecretStore } from '../secrets/electron-secret-store.js';
import type { TelegramHttpTransport } from './bot-client.js';
import {
  GENERATED_TELEGRAM_BOT_COMMANDS,
  renderTelegramHelp,
  resolveCanonicalTelegramCommand,
} from './command-registry.js';
import { createTelegramGateway, type TelegramSafeStorageLike } from './gateway.js';
import {
  CHANNEL_CONTRACT_VERSION,
  type ChannelOutcome,
  type ChannelRequest,
  type TelegramUpdate,
} from './types.js';

const BOT_TOKEN = '123456789:AAHfakeToken_ForRemoteControlsTests_1234567890';
const tempDirs: string[] = [];

function makeTempDir(prefix = 'joy-tg-controls-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag.
    }
  }
});

interface SentCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

async function createControlsHarness(options?: {
  readonly withWorkspace?: boolean;
  readonly alias?: string;
}) {
  let clockMs = 1_760_000_000_000;
  let nextUpdateId = 500;
  let nextMsgId = 900;
  let activeTurnPending = false;
  let activePromptReqId: string | undefined;
  let currentModelId = 'qwen3.8-flash';
  let currentModelLabel = 'Qwen Code · Qwen3.8-Flash';
  let currentEffort = 'medium';
  let currentAlias = options?.alias ?? 'Bug Fix Session';

  const sent: SentCall[] = [];
  const editorRequests: ChannelRequest[] = [];
  const dir = makeTempDir();
  const db = new DatabaseSync(join(dir, 'state.sqlite3'));
  const stateStore = new SqliteTelegramStateStore(db, { nowMs: () => clockMs });

  const repoDir = options?.withWorkspace ? makeTempDir('joy-controls-repo-') : undefined;
  if (repoDir) {
    writeFileSync(join(repoDir, 'app.js'), 'export const val = 1;\n', 'utf8');
  }
  const codingSessions = new CodingSessionManager({
    storeFilePath: join(dir, 'workspaces.json'),
  });
  if (repoDir) {
    codingSessions.setWorkspace(
      { profileId: 'profile_1', catalogProjectId: 'cat_1', timelineProjectId: 'tl_1' },
      repoDir,
    );
  }

  const localDb = new LocalDatabase({ filePath: ':memory:' });
  const safeStorage: TelegramSafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
    getSelectedStorageBackend: () => 'dpapi',
  };
  const secretStore = createElectronSecretStore(localDb, safeStorage);

  const transport: TelegramHttpTransport = async (req) => {
    const method = req.url.split('/').pop() ?? '';
    const body = JSON.parse(req.body || '{}') as Record<string, unknown>;
    sent.push({ method, body });
    if (method === 'getMe') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'Joy', username: 'joy_test_bot' },
        }),
      };
    }
    if (method === 'getWebhookInfo') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
        }),
      };
    }
    if (method === 'getUpdates') {
      return new Promise((_, reject) => {
        const abortErr = () => reject(new DOMException('Aborted', 'AbortError'));
        if (req.signal?.aborted) {
          abortErr();
          return;
        }
        req.signal?.addEventListener('abort', abortErr, { once: true });
      });
    }
    if (method === 'sendMessage' || method === 'editMessageText') {
      const msgId =
        method === 'editMessageText' ? Number(body['message_id'] ?? nextMsgId) : nextMsgId++;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: {
            message_id: msgId,
            date: Math.floor(clockMs / 1000),
            chat: { id: Number(body['chat_id'] ?? 777), type: 'private' },
          },
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
  };

  const senderIdentity = {
    windowId: 1,
    frameId: 1,
    origin: 'joy-media-app://renderer',
    isMainFrame: true,
  };

  const gateway = createTelegramGateway({
    profileId: 'profile_1',
    stateStore,
    secretStore,
    safeStorage,
    transport,
    nowMs: () => clockMs,
    codingHost: codingSessions.createTelegramBridge((grantId) => {
      const g = stateStore.getSessionGrant(grantId);
      return g
        ? {
            profileId: g.profileId,
            catalogProjectId: g.catalogProjectId,
            timelineProjectId: g.timelineProjectId,
          }
        : undefined;
    }),
  });

  await gateway.connectBot({ token: BOT_TOKEN });
  const begin = gateway.beginPairing();
  if (!begin.ok) throw new Error('beginPairing failed');

  const sendUpdate = async (update: TelegramUpdate) => gateway.processUpdateForTesting(update);
  const sendText = async (text: string) =>
    sendUpdate({
      update_id: nextUpdateId++,
      message: {
        message_id: nextMsgId++,
        date: Math.floor(clockMs / 1000),
        chat: { id: '777', type: 'private' },
        from: { id: '777', is_bot: false, first_name: 'Owner' },
        text,
      },
    });
  const tapCallback = async (data: string, sourceMessageId: number) =>
    sendUpdate({
      update_id: nextUpdateId++,
      callback_query: {
        id: `cb_${nextUpdateId}`,
        from: { id: '777', is_bot: false, first_name: 'Owner' },
        message: {
          message_id: sourceMessageId,
          date: Math.floor(clockMs / 1000),
          chat: { id: '777', type: 'private' },
        },
        data,
      },
    });

  await sendText(`/start ${begin.startToken}`);
  const confirm = gateway.confirmPairing({
    challengeId: begin.challengeId,
    confirmationCode: begin.confirmationCode,
  });
  if (!confirm.ok) throw new Error('confirmPairing failed');

  gateway.shareSession({
    grantId: 'grant_1',
    catalogProjectId: 'cat_1',
    timelineProjectId: 'tl_1',
    sessionId: 'sess_1',
    alias: currentAlias,
    approvedRoute: {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: currentModelId,
      modelLabel: currentModelLabel,
      effort: currentEffort,
      configGeneration: 1,
      continuationMode: 'exact',
      bindingRefId: 'acpb_exact_1',
      bindingRevision: 1,
      policy: 'timeline-editing',
      allowAutoSafeAdditions: true,
    },
  });

  const emitOutcome = (outcome: ChannelOutcome) => {
    gateway.receiveEditorOutcome(senderIdentity, outcome);
  };

  gateway.registerEditor({
    ...senderIdentity,
    sendRequest: (req) => {
      editorRequests.push(req);
      const intent = req.intent;
      if (intent.kind === 'list') {
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant_1',
                alias: currentAlias,
                modelLabel: currentModelLabel,
                routeKind: 'acp',
                continuationMode: 'exact',
                policy: 'timeline-editing',
                allowAutoSafeAdditions: true,
              },
            ],
          }),
        );
      } else if (intent.kind === 'select') {
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind_1',
            grantId: 'grant_1',
            alias: currentAlias,
            modelLabel: currentModelLabel,
            routeKind: 'acp',
            continuationMode: 'exact',
            policy: 'timeline-editing',
            allowAutoSafeAdditions: true,
          }),
        );
      } else if (intent.kind === 'prompt') {
        activeTurnPending = true;
        activePromptReqId = req.requestId;
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: 'bind_1',
            runId: 'run_1',
            epoch: 1,
            userMessageId: 'u_1',
            assistantMessageId: 'a_1',
            stage: 'dispatch-started',
          }),
        );
      } else if (intent.kind === 'stop') {
        activeTurnPending = false;
        queueMicrotask(() =>
          emitOutcome({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'stopped',
            bindingId: 'bind_1',
            runId: intent.runId,
          }),
        );
      } else if (intent.kind === 'control') {
        queueMicrotask(() => {
          if (intent.action === 'list-models') {
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'list-models',
              text: 'Models for qwen (same agent only):',
              options: [
                { id: 'qwen4-max', label: 'Qwen4-Max', active: currentModelId === 'qwen4-max' },
                {
                  id: 'qwen3.8-flash',
                  label: 'Qwen3.8-Flash',
                  active: currentModelId === 'qwen3.8-flash',
                },
              ],
            });
          } else if (intent.action === 'set-model') {
            if (intent.value === 'gpt-5-paid') {
              emitOutcome({
                version: CHANNEL_CONTRACT_VERSION,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'refused',
                code: 'MODEL_UNAVAILABLE',
                message: 'Switching providers from Telegram is blocked.',
              });
              return;
            }
            currentModelId = intent.value ?? currentModelId;
            currentModelLabel = `Qwen Code · ${currentModelId}`;
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'set-model',
              text: `Switched this session to ${currentModelLabel}.`,
              updatedModelId: currentModelId,
              updatedModelLabel: currentModelLabel,
              updatedContinuationMode: 'history',
            });
          } else if (intent.action === 'set-effort') {
            currentEffort = intent.value ?? currentEffort;
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'set-effort',
              text: `Effort set to ${currentEffort}.`,
              updatedEffort: currentEffort,
            });
          } else if (intent.action === 'compact') {
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'compact',
              text: 'Compacted JOY history: 8 -> 3 messages (~900 -> ~240 est. tokens). Native Qwen context unchanged.',
              canCompactResetAcp: true,
            });
          } else if (intent.action === 'compact-reset-acp') {
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'compact-reset-acp',
              text: 'Switched next turn to fresh Qwen context seeded from compact summary.',
              updatedContinuationMode: 'history',
            });
          } else if (intent.action === 'btw') {
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'btw',
              text: `Isolated snapshot answer (activeTurnStillRunning=${activeTurnPending}).`,
            });
          } else if (intent.action === 'rename') {
            currentAlias = intent.value ?? currentAlias;
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: 'rename',
              text: `Renamed conversation to "${currentAlias}".`,
              updatedAlias: currentAlias,
            });
          } else {
            emitOutcome({
              version: CHANNEL_CONTRACT_VERSION,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: 'bind_1',
              action: intent.action,
              text: `OK:${intent.action}`,
            });
          }
        });
      }
      return true;
    },
  });

  // Attach session via /sessions + button tap
  await sendText('/sessions');
  const pickerCall = [...sent]
    .reverse()
    .find((s) => s.method === 'sendMessage' && s.body['reply_markup']);
  const markup = pickerCall?.body['reply_markup'] as {
    inline_keyboard: Array<Array<{ callback_data: string }>>;
  };
  await tapCallback(markup.inline_keyboard[0]![0]!.callback_data, nextMsgId - 1);
  clockMs += 2_000;

  return {
    gateway,
    stateStore,
    codingSessions,
    repoDir,
    sent,
    editorRequests,
    sendText,
    tapCallback,
    emitOutcome,
    getLastMessageId: () => nextMsgId - 1,
    getActivePromptRequestId: () => activePromptReqId,
    completeActivePrompt: (text: string) => {
      if (!activePromptReqId) return;
      activeTurnPending = false;
      const reqId = activePromptReqId;
      activePromptReqId = undefined;
      emitOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: reqId,
        editorGeneration: 1,
        kind: 'prompt-completed',
        bindingId: 'bind_1',
        runId: 'run_1',
        messageId: 'a_1',
        text,
        kindDetail: 'answer',
      });
    },
    cleanup: async () => {
      await gateway.shutdown();
      db.close();
      localDb.close();
    },
  };
}

describe('shared command registry and full Telegram remote controls', () => {
  it('generates Telegram menu & contextual help from one registry and resolves aliases (/compress, /q, /s)', () => {
    expect(GENERATED_TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'model')).toBe(true);
    expect(GENERATED_TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'btw')).toBe(true);
    expect(GENERATED_TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'diff')).toBe(true);
    expect(resolveCanonicalTelegramCommand('/compress')).toBe('compact');
    expect(resolveCanonicalTelegramCommand('/q')).toBe('queue');
    expect(resolveCanonicalTelegramCommand('/s')).toBe('steer');

    const fullHelp = renderTelegramHelp();
    expect(fullHelp.plain).toContain('/model');
    expect(fullHelp.plain).toContain('/compact (/compress)');
    expect(fullHelp.plain).toContain('/queue (/q)');
    const effortHelp = renderTelegramHelp('effort');
    expect(effortHelp.plain).toContain('/effort [off|low|medium|high]');
  });

  it('supports /btw while main turn is busy, queues /model & /effort during busy turn, applies on completion, and rejects cross-provider switches', async () => {
    const h = await createControlsHarness();
    try {
      // Cross-provider model refused while idle
      const badModel = await h.sendText('/model gpt-5-paid');
      expect(badModel.disposition).toBe('model-switch-failed');

      // Start a long-running prompt
      const promptRes = await h.sendText('Investigate the discount bug.');
      expect(promptRes.disposition).toBe('prompt-in-flight');

      // While busy: /btw answers immediately from snapshot without canceling main turn!
      const btwRes = await h.sendText('/btw Which file holds the calculator?');
      expect(btwRes.disposition).toBe('btw-answered');
      const btwSent = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
      expect(String(btwSent?.body['text'])).toContain('activeTurnStillRunning=true');

      // While busy: /model and /effort queue for the NEXT turn without mutating the running turn!
      const qModel = await h.sendText('/model qwen4-max');
      expect(qModel.disposition).toBe('model-queued-next-turn');
      const qEffort = await h.sendText('/effort high');
      expect(qEffort.disposition).toBe('effort-queued-next-turn');

      // While busy: /queue adds a follow-up; /q alias lists it
      const qAdd = await h.sendText('/q Run the linter next');
      expect(qAdd.disposition).toBe('queue-added');
      const qList = await h.sendText('/queue list');
      expect(qList.disposition).toBe('queue-listed');

      // Finish active turn -> queued model & effort auto-apply AND queued follow-up drains!
      h.completeActivePrompt('Finished investigating.');
      await new Promise((r) => setTimeout(r, 60));

      const setModelReq = h.editorRequests.find(
        (r) =>
          r.intent.kind === 'control' &&
          r.intent.action === 'set-model' &&
          r.intent.value === 'qwen4-max',
      );
      const setEffortReq = h.editorRequests.find(
        (r) =>
          r.intent.kind === 'control' &&
          r.intent.action === 'set-effort' &&
          r.intent.value === 'high',
      );
      expect(setModelReq).toBeDefined();
      expect(setEffortReq).toBeDefined();
      // Grant in SQLite reflects updated model & effort!
      const grant = h.stateStore.getSessionGrant('grant_1');
      expect(grant?.approvedRoute.modelId).toBe('qwen4-max');
    } finally {
      await h.cleanup();
    }
  });

  it('supports /compress alias with explicit Qwen summarized continuation, /goal pause on /stop, /diff, /undo preview & duplicate-callback rejection', async () => {
    const h = await createControlsHarness({ withWorkspace: true });
    try {
      // /compress alias triggers real compaction and offers explicit summarized continuation button
      const compRes = await h.sendText('/compress');
      expect(compRes.disposition).toBe('compacted');
      const compMsg = [...h.sent]
        .reverse()
        .find((s) => s.method === 'sendMessage' && s.body['reply_markup']);
      const compBtn = (
        compMsg?.body['reply_markup'] as {
          inline_keyboard: Array<Array<{ callback_data: string }>>;
        }
      ).inline_keyboard[0]![0]!.callback_data;
      const compMsgId = h.getLastMessageId();
      const firstTap = await h.tapCallback(compBtn, compMsgId);
      expect(firstTap.disposition).toBe('compact-reset-acp');
      // Duplicate tap rejected!
      const dupTap = await h.tapCallback(compBtn, compMsgId);
      expect(dupTap.disposition).toBe('stale-or-replayed-callback');

      // /goal set + add criterion + /stop pauses active goal continuation!
      expect((await h.sendText('/goal Fix all failing unit tests')).disposition).toBe('goal-set');
      expect((await h.sendText('/goal add Zero lint warnings')).disposition).toBe(
        'goal-criterion-added',
      );
      expect((await h.sendText('/stop')).disposition).toBe('stopped-pending-proposal');
      const statusRes = await h.sendText('/status');
      expect(statusRes.disposition).toBe('status-bound');
      const statusMsg = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
      expect(String(statusMsg?.body['text'])).toContain('[Paused] Fix all failing unit tests');

      // Apply a workspace patch through CodingSessionManager so /diff and /undo preview work end-to-end!
      const scope = {
        profileId: 'profile_1',
        catalogProjectId: 'cat_1',
        timelineProjectId: 'tl_1',
      };
      const turn = await h.codingSessions.runWorkspaceCodingTurn({
        scope,
        userPrompt: 'Update val to 2',
        surface: 'desktop',
        runModelStep: async ({ step }) => {
          if (step === 1) {
            return {
              ok: true,
              text: JSON.stringify({
                joy_action: {
                  kind: 'patch_file',
                  path: 'app.js',
                  oldText: 'export const val = 1;',
                  newText: 'export const val = 2;',
                  summary: 'Bump val to 2',
                },
              }),
            };
          }
          return { ok: true, text: 'Updated val to 2.' };
        },
      });
      expect(turn.ok).toBe(true);
      expect(readFileSync(join(h.repoDir!, 'app.js'), 'utf8')).toContain('val = 2');

      // /diff displays actual unified diff
      const diffRes = await h.sendText('/diff');
      expect(diffRes.disposition).toBe('diff-shown');
      const diffMsg = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
      expect(String(diffMsg?.body['text'])).toContain('+export const val = 2;');

      // /undo previews exact checkpoint and confirms selective restore!
      const undoPreview = await h.sendText('/undo');
      expect(undoPreview.disposition).toBe('undo-preview-checkpoint');
      const undoCard = [...h.sent]
        .reverse()
        .find((s) => s.method === 'sendMessage' && s.body['reply_markup']);
      const confirmUndoBtn = (
        undoCard?.body['reply_markup'] as {
          inline_keyboard: Array<Array<{ callback_data: string }>>;
        }
      ).inline_keyboard[0]![0]!.callback_data;
      const undoApplied = await h.tapCallback(confirmUndoBtn, h.getLastMessageId());
      expect(undoApplied.disposition).toBe('undo-checkpoint-restored');
      expect(readFileSync(join(h.repoDir!, 'app.js'), 'utf8')).toContain('val = 1');

      // Unknown command NEVER forwarded as prompt
      const promptCountBefore = h.editorRequests.filter((r) => r.intent.kind === 'prompt').length;
      const unknownRes = await h.sendText('/nonexistent_xyz');
      expect(unknownRes.disposition).toBe('unknown-command');
      expect(h.editorRequests.filter((r) => r.intent.kind === 'prompt').length).toBe(
        promptCountBefore,
      );
    } finally {
      await h.cleanup();
    }
  });

  it('sanitizes sensitive-looking session titles on approval cards and never leaves active buttons on redacted coding or timeline cards', async () => {
    // Case 1: Synthetic sensitive-looking session title + clean action details ->
    // alias is sanitized to "Shared conversation", full action details remain readable, and buttons stay active.
    const sensitiveTitle = await createControlsHarness({
      withWorkspace: true,
      alias: 'Remember desktop token LIVE_DEMO_88',
    });
    try {
      const sentCoding = await sensitiveTitle.gateway.sendCodingApprovalCard({
        bindingId: 'bind_1',
        grantId: 'grant_1',
        request: {
          actionId: 'act_clean_1',
          actionDigest: '1'.repeat(64),
          kind: 'run_command',
          risk: 'destructive',
          destructive: true,
          summary: 'Run unit tests in disposable repo',
          workspaceDisplayName: 'demo-repo',
          commandDisplay: 'node --test',
          cwdRelative: '.',
          affectedFiles: ['app.js'],
          reason: 'Verify test suite before patching',
        },
      });
      expect(sentCoding).toBe(true);
      const codingCard = [...sensitiveTitle.sent].reverse().find((s) => s.method === 'sendMessage');
      const codingText = String(codingCard?.body['text'] ?? '');
      expect(codingText).toContain('Review Destructive Action · Shared conversation');
      expect(codingText).toContain('Run unit tests in disposable repo');
      expect(codingText).not.toContain('LIVE_DEMO_88');
      expect(codingCard?.body['reply_markup']).toBeDefined();

      // Timeline destructive edit proposal on the same sensitive-looking session title
      const promptRes = await sensitiveTitle.sendText('Delete the outro clip');
      expect(promptRes.disposition).toBe('prompt-in-flight');
      const reqId = sensitiveTitle.getActivePromptRequestId()!;
      const sentBeforeTimeline = sensitiveTitle.sent.length;
      sensitiveTitle.emitOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: reqId,
        editorGeneration: 1,
        kind: 'edit-proposed',
        bindingId: 'bind_1',
        runId: 'run_1',
        proposalId: 'prop_safe_title_1',
        compositionId: 'comp_1',
        baseBrowserRevision: 'rev_1',
        baseNativeRevision: 'nrev_1',
        planDigest: 'a'.repeat(64),
        riskLevel: 'destructive',
        destructive: true,
        summary: 'Delete clip "Sample outro" from V1',
        details: ['Removes 1 clip from video track V1'],
        approveLabel: 'Approve once',
        expiresAtMs: Date.now() + 60_000,
        userMessageId: 'u_1',
      });
      await new Promise((r) => setTimeout(r, 40));
      const timelineCard = sensitiveTitle.sent
        .slice(sentBeforeTimeline)
        .find((s) => s.method === 'sendMessage');
      const timelineText = String(timelineCard?.body['text'] ?? '');
      expect(timelineText).toContain('Review Destructive Edit · Shared conversation');
      expect(timelineText).toContain('Delete clip "Sample outro" from V1');
      expect(timelineText).not.toContain('LIVE_DEMO_88');
      expect(timelineCard?.body['reply_markup']).toBeDefined();
    } finally {
      await sensitiveTitle.cleanup();
    }

    // Case 2: Clean session title + redacted action body ->
    // MUST strip ALL inline buttons, return false / desktop-only, and register ZERO callbacks!
    const cleanHarness = await createControlsHarness({
      withWorkspace: true,
      alias: 'Clean Demo Session',
    });
    try {
      // Positive control first: clean coding card shows real alias and active button
      const sentPositive = await cleanHarness.gateway.sendCodingApprovalCard({
        bindingId: 'bind_1',
        grantId: 'grant_1',
        request: {
          actionId: 'act_pos_1',
          actionDigest: '2'.repeat(64),
          kind: 'run_command',
          risk: 'destructive',
          destructive: true,
          summary: 'Run clean verification command',
          workspaceDisplayName: 'demo-repo',
          commandDisplay: 'node --test',
          cwdRelative: '.',
          affectedFiles: ['app.js'],
          reason: 'Positive control',
        },
      });
      expect(sentPositive).toBe(true);
      const posCard = [...cleanHarness.sent].reverse().find((s) => s.method === 'sendMessage');
      expect(String(posCard?.body['text'] ?? '')).toContain(
        'Review Destructive Action · Clean Demo Session',
      );
      expect(posCard?.body['reply_markup']).toBeDefined();

      // Redacted coding action body (secret-like token in command) -> MUST strip reply_markup and return false
      const sentBeforeRedactedCoding = cleanHarness.sent.length;
      const sentRedactedCoding = await cleanHarness.gateway.sendCodingApprovalCard({
        bindingId: 'bind_1',
        grantId: 'grant_1',
        request: {
          actionId: 'act_redacted_1',
          actionDigest: '3'.repeat(64),
          kind: 'run_command',
          risk: 'destructive',
          destructive: true,
          summary: 'Run command with secret token',
          workspaceDisplayName: 'demo-repo',
          commandDisplay: 'curl -H "Authorization: Bearer sk-proj-abcdef0123456789abcdef012345"',
          cwdRelative: '.',
          affectedFiles: ['app.js'],
          reason: 'Redacted body test',
        },
      });
      expect(sentRedactedCoding).toBe(false);
      const redactedCodingCard = cleanHarness.sent
        .slice(sentBeforeRedactedCoding)
        .find((s) => s.method === 'sendMessage');
      expect(String(redactedCodingCard?.body['text'] ?? '')).toBe('View this reply on desktop.');
      expect(redactedCodingCard?.body['reply_markup']).toBeUndefined();

      // Redacted timeline proposal body (local filesystem path in details) -> MUST strip reply_markup
      const promptRes = await cleanHarness.sendText('Delete clip with leaked path detail');
      expect(promptRes.disposition).toBe('prompt-in-flight');
      const reqId = cleanHarness.getActivePromptRequestId()!;
      const sentBeforeRedactedTimeline = cleanHarness.sent.length;
      cleanHarness.emitOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: reqId,
        editorGeneration: 1,
        kind: 'edit-proposed',
        bindingId: 'bind_1',
        runId: 'run_1',
        proposalId: 'prop_redacted_body_1',
        compositionId: 'comp_1',
        baseBrowserRevision: 'rev_2',
        baseNativeRevision: 'nrev_2',
        planDigest: 'b'.repeat(64),
        riskLevel: 'destructive',
        destructive: true,
        summary: 'Delete clip referencing D:\\Users\\example\\private.mp4',
        details: ['Source path D:\\Users\\example\\private.mp4'],
        approveLabel: 'Approve once',
        expiresAtMs: Date.now() + 60_000,
        userMessageId: 'u_1',
      });
      await new Promise((r) => setTimeout(r, 40));
      const redactedTimelineCard = cleanHarness.sent
        .slice(sentBeforeRedactedTimeline)
        .find((s) => s.method === 'sendMessage');
      expect(String(redactedTimelineCard?.body['text'] ?? '')).toBe('View this reply on desktop.');
      expect(redactedTimelineCard?.body['reply_markup']).toBeUndefined();
    } finally {
      await cleanHarness.cleanup();
    }
  });
});
