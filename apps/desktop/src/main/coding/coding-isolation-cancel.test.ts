import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIpcHandlers, type TelegramAcpBroker } from '../ipc-handlers.js';
import type { EditorSenderIdentity, TelegramGateway } from '../telegram/gateway.js';
import { CodingSessionManager, type CodingProjectScope } from './coding-session-manager.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'joy-cancel-iso-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {
      // Ignore Windows handle lag.
    }
  }
});

const DEFAULT_SCOPE: CodingProjectScope = {
  profileId: 'prof-1',
  catalogProjectId: 'cat-1',
  timelineProjectId: 'tl-1',
};

describe('CodingSessionManager approval abort safety & timer hygiene', () => {
  it('settles immediately with CANCELLED and zero dangling approvals when aborted during Telegram approval card delivery', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'x.js'), 'first_version\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    const abort = new AbortController();
    const startMs = Date.now();
    const turnPromise = mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      bindingId: 'scratch',
      surface: 'telegram',
      signal: abort.signal,
      userPrompt: 'Patch x.js',
      runModelStep: async () => ({
        ok: true,
        text: JSON.stringify({
          joy_actions: [
            {
              kind: 'patch_file',
              path: 'x.js',
              oldText: 'first_version',
              newText: 'second_version',
            },
          ],
        }),
      }),
      sendTelegramApprovalCard: async () => {
        abort.abort();
        return true;
      },
    });

    const outcome = await Promise.race([
      turnPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
    ]);
    const elapsedMs = Date.now() - startMs;

    expect(outcome).not.toBeNull();
    expect(elapsedMs).toBeLessThan(150);
    expect(outcome?.ok).toBe(false);
    if (outcome && !outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.cancelled).toBe(true);
    }
    expect(mgr.getPendingApprovalCount()).toBe(0);
    expect(mgr.cancelPendingActionsForBinding('scratch')).toBe(0);
    expect(readFileSync(join(dir, 'x.js'), 'utf8').trim()).toBe('first_version');
  });

  it('clears the 5-minute approval timeout timer cleanly on abort during delivery, abort while waiting, delivery failure, and delivery throw', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'x.js'), 'first_version\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    const patchReply = JSON.stringify({
      joy_actions: [
        {
          kind: 'patch_file',
          path: 'x.js',
          oldText: 'first_version',
          newText: 'second_version',
        },
      ],
    });

    vi.useFakeTimers();

    // 1. Abort while waiting for approval after delivery returns true.
    {
      const abort = new AbortController();
      let cardDelivered = false;
      let markDelivered!: () => void;
      const deliveredPromise = new Promise<void>((resolve) => {
        markDelivered = resolve;
      });
      const turn = mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        bindingId: 'wait-bind',
        surface: 'telegram',
        signal: abort.signal,
        userPrompt: 'Patch x.js',
        runModelStep: async () => ({ ok: true, text: patchReply }),
        sendTelegramApprovalCard: async () => {
          cardDelivered = true;
          markDelivered();
          return true;
        },
      });

      await deliveredPromise;
      await vi.advanceTimersByTimeAsync(0);
      expect(cardDelivered).toBe(true);
      expect(mgr.getPendingApprovalCount()).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      abort.abort();
      const outcome = await turn;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe('CANCELLED');
      expect(mgr.getPendingApprovalCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(readFileSync(join(dir, 'x.js'), 'utf8').trim()).toBe('first_version');
    }

    // 2. Delivery returns false -> settles immediately with zero timers left.
    {
      const turn = mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        bindingId: 'fail-deliver',
        surface: 'telegram',
        userPrompt: 'Patch x.js',
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? patchReply : 'Aborted after delivery error.',
        }),
        sendTelegramApprovalCard: async () => false,
      });
      const outcome = await turn;
      expect(outcome.ok).toBe(false);
      expect(outcome.verificationStatus).toBe('failed');
      if (!outcome.ok) {
        expect(outcome.message).toContain('x.js');
        expect(outcome.message).toContain('DECLINED');
      }
      expect(mgr.getPendingApprovalCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(readFileSync(join(dir, 'x.js'), 'utf8').trim()).toBe('first_version');
    }

    // 3. Delivery throws synchronously -> settles cleanly with zero timers left.
    {
      const turn = mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        bindingId: 'throw-deliver',
        surface: 'telegram',
        userPrompt: 'Patch x.js',
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? patchReply : 'Recovered after throw.',
        }),
        sendTelegramApprovalCard: () => {
          throw new Error('network down');
        },
      });
      const outcome = await turn;
      expect(outcome.ok).toBe(false);
      expect(outcome.verificationStatus).toBe('failed');
      if (!outcome.ok) {
        expect(outcome.message).toContain('x.js');
        expect(outcome.message).toContain('DECLINED');
      }
      expect(mgr.getPendingApprovalCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(readFileSync(join(dir, 'x.js'), 'utf8').trim()).toBe('first_version');
    }

    // 4. Signal already aborted before approval -> never delivers card and leaves zero timers.
    {
      const abort = new AbortController();
      abort.abort();
      const sendCard = vi.fn(async () => true);
      const outcome = await mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        bindingId: 'pre-aborted',
        surface: 'telegram',
        signal: abort.signal,
        userPrompt: 'Patch x.js',
        runModelStep: async () => ({ ok: true, text: patchReply }),
        sendTelegramApprovalCard: sendCard,
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe('CANCELLED');
      expect(sendCard).not.toHaveBeenCalled();
      expect(mgr.getPendingApprovalCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('reports already-committed files accurately when stopped after an earlier committed patch', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    writeFileSync(join(dir, 'b.js'), 'const b = 1;\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    const abort = new AbortController();
    let stepCalls = 0;

    const outcome = await mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      bindingId: 'commit-then-stop',
      surface: 'desktop',
      signal: abort.signal,
      userPrompt: 'Patch a.js then b.js',
      runModelStep: async ({ step }) => {
        stepCalls = step;
        if (step === 1) {
          return {
            ok: true,
            text: JSON.stringify({
              joy_action: {
                kind: 'patch_file',
                path: 'a.js',
                oldText: 'const a = 1;',
                newText: 'const a = 2;',
              },
            }),
          };
        }
        abort.abort();
        return {
          ok: true,
          text: JSON.stringify({
            joy_action: {
              kind: 'patch_file',
              path: 'b.js',
              oldText: 'const b = 1;',
              newText: 'const b = 2;',
            },
          }),
        };
      },
    });

    expect(stepCalls).toBe(2);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.changedFiles).toEqual(['a.js']);
      expect(outcome.message).toContain('a.js');
    }
    expect(readFileSync(join(dir, 'a.js'), 'utf8')).toContain('const a = 2;');
    expect(readFileSync(join(dir, 'b.js'), 'utf8')).toContain('const b = 1;');
  });
});

describe('CodingSessionManager conversation & workspace-generation isolation', () => {
  it('isolates checklists, jobs, checkpoints, and Telegram bridge state between chat A and chat B, while preserving state on reconnect to chat A', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'app.js'), 'export const value = 1;\n', 'utf8');
    writeFileSync(join(dir, 'check.js'), 'console.log("chat-a-job-ok");\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    // Chat A creates tasks, runs a command job, and patches app.js (recording a checkpoint).
    const turnA = await mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'chat-a',
      bindingId: 'bind-a-1',
      surface: 'desktop',
      userPrompt: 'Work on chat A',
      runModelStep: async ({ step }) => {
        if (step === 1) {
          return {
            ok: true,
            text: JSON.stringify({
              joy_actions: [
                {
                  kind: 'update_tasks',
                  tasks: [
                    { id: 't1', title: 'Chat A secret checklist item', status: 'in_progress' },
                  ],
                },
                {
                  kind: 'patch_file',
                  path: 'app.js',
                  oldText: 'export const value = 1;',
                  newText: 'export const value = 2;',
                },
                {
                  kind: 'run_command',
                  command: 'node',
                  args: ['check.js'],
                },
              ],
            }),
          };
        }
        return { ok: true, text: 'Chat A completed.' };
      },
    });
    expect(turnA.ok).toBe(true);
    expect(mgr.getTasks(DEFAULT_SCOPE, 'chat-a')).toHaveLength(1);
    const jobsA = mgr.listJobs(DEFAULT_SCOPE, 'chat-a');
    expect(jobsA).toHaveLength(1);
    const undoA = mgr.previewLatestUndo(DEFAULT_SCOPE, 'chat-a');
    expect(undoA).toBeDefined();

    // Switch to Chat B in the EXACT SAME project & folder: B MUST start clean!
    expect(mgr.getTasks(DEFAULT_SCOPE, 'chat-b')).toEqual([]);
    expect(mgr.listJobs(DEFAULT_SCOPE, 'chat-b')).toEqual([]);
    expect(mgr.stopJob(DEFAULT_SCOPE, jobsA[0]!.jobId, 'chat-b')).toBe(false);
    expect(mgr.previewLatestUndo(DEFAULT_SCOPE, 'chat-b')).toBeUndefined();
    expect(mgr.applyUndo(DEFAULT_SCOPE, undoA!.checkpointId, 'chat-b').ok).toBe(false);

    let chatBFirstPrompt = '';
    const turnB = await mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'chat-b',
      bindingId: 'bind-b-1',
      surface: 'desktop',
      userPrompt: 'Work on chat B',
      runModelStep: async ({ promptText }) => {
        chatBFirstPrompt = promptText;
        return { ok: true, text: 'Chat B done cleanly.' };
      },
    });
    expect(turnB.ok).toBe(true);
    expect(chatBFirstPrompt).not.toContain('Chat A secret checklist item');

    // Telegram bridge with per-grant conversationKey isolates listJobs and previewCodeUndo cleanly.
    const bridge = mgr.createTelegramBridge((grantId) => ({
      ...DEFAULT_SCOPE,
      conversationKey: grantId === 'grant-a' ? 'chat-a' : 'chat-b',
    }));
    expect(bridge.listJobs('grant-a')).toHaveLength(1);
    expect(bridge.listJobs('grant-b')).toEqual([]);
    expect(bridge.previewCodeUndo('grant-a')?.checkpointId).toBe(undoA!.checkpointId);
    expect(bridge.previewCodeUndo('grant-b')).toBeUndefined();

    // Reconnect to Chat A (same conversationKey, fresh ephemeral bindingId): state MUST be preserved!
    let chatAReconnectPrompt = '';
    const turnAReconnect = await mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'chat-a',
      bindingId: 'bind-a-reconnected-2',
      surface: 'desktop',
      userPrompt: 'Continue chat A',
      runModelStep: async ({ promptText }) => {
        chatAReconnectPrompt = promptText;
        return { ok: true, text: 'Chat A resumed cleanly.' };
      },
    });
    expect(turnAReconnect.ok).toBe(true);
    expect(chatAReconnectPrompt).toContain('Chat A secret checklist item');
    expect(mgr.getTasks(DEFAULT_SCOPE, 'chat-a')[0]?.title).toBe('Chat A secret checklist item');
    expect(mgr.listJobs(DEFAULT_SCOPE, 'chat-a')).toHaveLength(1);
  });

  it('bumps workspace generation on folder switch or clearWorkspace, retiring active runs, pending approvals, and jobs cleanly', async () => {
    const dirA = makeTempDir('joy-dir-a-');
    const dirB = makeTempDir('joy-dir-b-');
    writeFileSync(join(dirA, 'a.txt'), 'alpha\n', 'utf8');
    writeFileSync(join(dirB, 'b.txt'), 'beta\n', 'utf8');

    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dirA).ok).toBe(true);
    expect(mgr.getWorkspaceGeneration(DEFAULT_SCOPE)).toBe(1);

    // Re-selecting the same folder does NOT bump generation.
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dirA).ok).toBe(true);
    expect(mgr.getWorkspaceGeneration(DEFAULT_SCOPE)).toBe(1);

    // Invalid folder selection fails without bumping generation.
    expect(mgr.setWorkspace(DEFAULT_SCOPE, join(dirA, 'missing-folder')).ok).toBe(false);
    expect(mgr.getWorkspaceGeneration(DEFAULT_SCOPE)).toBe(1);

    // Start a turn on dirA that creates a task, then blocks waiting for Telegram approval.
    let approvalCardSent!: () => void;
    const approvalCardReady = new Promise<void>((resolve) => {
      approvalCardSent = resolve;
    });

    const activeTurnA = mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'chat-a',
      bindingId: 'bind-a',
      surface: 'telegram',
      userPrompt: 'Edit a.txt',
      runModelStep: async () => ({
        ok: true,
        text: JSON.stringify({
          joy_actions: [
            {
              kind: 'update_tasks',
              tasks: [{ id: 't1', title: 'Dir A task', status: 'in_progress' }],
            },
            {
              kind: 'patch_file',
              path: 'a.txt',
              oldText: 'alpha',
              newText: 'mutated',
            },
          ],
        }),
      }),
      sendTelegramApprovalCard: async () => {
        approvalCardSent();
        return true;
      },
    });

    await approvalCardReady;
    expect(mgr.getPendingApprovalCount()).toBe(1);
    expect(mgr.getTasks(DEFAULT_SCOPE, 'chat-a')).toHaveLength(1);

    // Switch authorized folder to dirB -> bumps generation to 2 and immediately retires dirA work!
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dirB).ok).toBe(true);
    expect(mgr.getWorkspaceGeneration(DEFAULT_SCOPE)).toBe(2);

    const retiredOutcome = await activeTurnA;
    expect(retiredOutcome.ok).toBe(false);
    expect(mgr.getPendingApprovalCount()).toBe(0);
    expect(readFileSync(join(dirA, 'a.txt'), 'utf8').trim()).toBe('alpha');

    // Same chat-a on new folder B starts completely clean!
    expect(mgr.getTasks(DEFAULT_SCOPE, 'chat-a')).toEqual([]);
    let dirBPrompt = '';
    const turnB = await mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'chat-a',
      bindingId: 'bind-a',
      surface: 'desktop',
      userPrompt: 'Inspect dirB',
      runModelStep: async ({ promptText }) => {
        dirBPrompt = promptText;
        return { ok: true, text: 'Dir B clean.' };
      },
    });
    expect(turnB.ok).toBe(true);
    expect(dirBPrompt).not.toContain('Dir A task');

    // clearWorkspace bumps generation again (2 -> 3).
    expect(mgr.clearWorkspace(DEFAULT_SCOPE)).toBe(true);
    expect(mgr.getWorkspaceGeneration(DEFAULT_SCOPE)).toBe(3);
  });

  it('keeps an unrelated session running when another session is cancelled via cancelRemoteRun', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'one.txt'), 'one-v1\n', 'utf8');
    writeFileSync(join(dir, 'two.txt'), 'two-v1\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    let releaseSession2!: () => void;
    const session2Gate = new Promise<void>((resolve) => {
      releaseSession2 = resolve;
    });
    let session1CardReady!: () => void;
    const session1Ready = new Promise<void>((resolve) => {
      session1CardReady = resolve;
    });

    const session1 = mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'conv-1',
      conversationId: 'conv-1',
      bindingId: 'bind-1',
      remoteRunId: 'run-1',
      requestId: 'req-1',
      surface: 'telegram',
      userPrompt: 'Patch one.txt',
      runModelStep: async () => ({
        ok: true,
        text: JSON.stringify({
          joy_action: {
            kind: 'patch_file',
            path: 'one.txt',
            oldText: 'one-v1',
            newText: 'one-v2',
          },
        }),
      }),
      sendTelegramApprovalCard: async () => {
        session1CardReady();
        return true;
      },
    });

    const session2 = mgr.runWorkspaceCodingTurn({
      scope: DEFAULT_SCOPE,
      conversationKey: 'conv-2',
      conversationId: 'conv-2',
      bindingId: 'bind-2',
      remoteRunId: 'run-2',
      requestId: 'req-2',
      surface: 'desktop',
      userPrompt: 'Patch two.txt',
      runModelStep: async ({ step }) => {
        if (step === 1) {
          await session2Gate;
          return {
            ok: true,
            text: JSON.stringify({
              joy_action: {
                kind: 'patch_file',
                path: 'two.txt',
                oldText: 'two-v1',
                newText: 'two-v2',
              },
            }),
          };
        }
        return { ok: true, text: 'Session 2 completed.' };
      },
    });

    await session1Ready;

    // Mismatched requestId must NOT cancel session 1 or session 2.
    expect(mgr.cancelRemoteRun({ remoteRunId: 'run-1', requestId: 'wrong-req' }).cancelled).toBe(
      false,
    );
    expect(mgr.getPendingApprovalCount()).toBe(1);

    // Matching cancel for session 1 stops ONLY session 1.
    const cancelRes = mgr.cancelRemoteRun({
      remoteRunId: 'run-1',
      requestId: 'req-1',
      bindingId: 'bind-1',
      conversationId: 'conv-1',
    });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.cancelledRuns).toBe(1);
    expect(cancelRes.cancelledApprovals).toBe(1);

    const out1 = await session1;
    expect(out1.ok).toBe(false);
    if (!out1.ok) expect(out1.code).toBe('CANCELLED');
    expect(readFileSync(join(dir, 'one.txt'), 'utf8').trim()).toBe('one-v1');

    // Unrelated session 2 finishes cleanly and commits its edit.
    releaseSession2();
    const out2 = await session2;
    expect(out2.ok).toBe(true);
    expect(readFileSync(join(dir, 'two.txt'), 'utf8').trim()).toBe('two-v2');
  });

  it('allows two separate conversations targeting the same folder to commit writes cleanly with independent checkpoints', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'f1.txt'), 'initial-1\n', 'utf8');
    writeFileSync(join(dir, 'f2.txt'), 'initial-2\n', 'utf8');
    const mgr = new CodingSessionManager();
    expect(mgr.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    const [res1, res2] = await Promise.all([
      mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        conversationKey: 'conv-alpha',
        bindingId: 'bind-alpha',
        surface: 'desktop',
        userPrompt: 'Update f1',
        runModelStep: async ({ step }) =>
          step === 1
            ? {
                ok: true,
                text: JSON.stringify({
                  joy_action: {
                    kind: 'patch_file',
                    path: 'f1.txt',
                    oldText: 'initial-1',
                    newText: 'updated-1',
                  },
                }),
              }
            : { ok: true, text: 'Alpha done' },
      }),
      mgr.runWorkspaceCodingTurn({
        scope: DEFAULT_SCOPE,
        conversationKey: 'conv-beta',
        bindingId: 'bind-beta',
        surface: 'desktop',
        userPrompt: 'Update f2',
        runModelStep: async ({ step }) =>
          step === 1
            ? {
                ok: true,
                text: JSON.stringify({
                  joy_action: {
                    kind: 'patch_file',
                    path: 'f2.txt',
                    oldText: 'initial-2',
                    newText: 'updated-2',
                  },
                }),
              }
            : { ok: true, text: 'Beta done' },
      }),
    ]);

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(readFileSync(join(dir, 'f1.txt'), 'utf8').trim()).toBe('updated-1');
    expect(readFileSync(join(dir, 'f2.txt'), 'utf8').trim()).toBe('updated-2');

    // Each conversation sees only its own checkpoint and undoing alpha leaves beta's file intact.
    const undoAlpha = mgr.previewLatestUndo(DEFAULT_SCOPE, 'conv-alpha');
    const undoBeta = mgr.previewLatestUndo(DEFAULT_SCOPE, 'conv-beta');
    expect(undoAlpha?.files.map((f) => f.relativePath)).toEqual(['f1.txt']);
    expect(undoBeta?.files.map((f) => f.relativePath)).toEqual(['f2.txt']);
    expect(mgr.applyUndo(DEFAULT_SCOPE, undoAlpha!.checkpointId, 'conv-alpha').ok).toBe(true);
    expect(readFileSync(join(dir, 'f1.txt'), 'utf8').trim()).toBe('initial-1');
    expect(readFileSync(join(dir, 'f2.txt'), 'utf8').trim()).toBe('updated-2');
  });
});

describe('IPC parent-to-child ACP cancellation during step 2', () => {
  it('routes desktop.telegram.acp.cancel with parent runId to the active _s2 child ACP prompt and stops the coding loop before step 3', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'hello.txt'), 'hello-world\n', 'utf8');

    const codingSessions = new CodingSessionManager();
    expect(codingSessions.setWorkspace(DEFAULT_SCOPE, dir).ok).toBe(true);

    const observedPrompts: Array<{
      readonly remoteRunId: string;
      readonly parentRemoteRunId?: string | undefined;
    }> = [];
    const activeChildren = new Map<
      string,
      {
        readonly remoteRunId: string;
        readonly parentRemoteRunId?: string | undefined;
        readonly requestId: string;
        readonly conversationId: string;
        readonly cancel: () => void;
      }
    >();

    let step2Started!: () => void;
    const step2Ready = new Promise<void>((resolve) => {
      step2Started = resolve;
    });

    const runRemotePlanOnlyPromptImpl: TelegramAcpBroker['runRemotePlanOnlyPrompt'] = async (
      req,
    ) => {
      observedPrompts.push({
        remoteRunId: req.remoteRunId,
        parentRemoteRunId: req.parentRemoteRunId,
      });
      if (req.remoteRunId.endsWith('_s1')) {
        return {
          ok: true,
          replyText: JSON.stringify({
            joy_action: { kind: 'read_file', path: 'hello.txt' },
          }),
          stopReason: 'end_turn',
          upstreamStarted: true,
          usageKnown: false as const,
        };
      }
      // Step 2 stays in-flight until cancelled via parent runId!
      return new Promise((resolve) => {
        activeChildren.set(req.remoteRunId, {
          remoteRunId: req.remoteRunId,
          parentRemoteRunId: req.parentRemoteRunId,
          requestId: req.requestId,
          conversationId: req.conversationId,
          cancel: () => {
            activeChildren.delete(req.remoteRunId);
            resolve({
              ok: false,
              stopReason: 'cancelled',
              errorCode: 'CANCELLED',
              error: 'Turn cancelled.',
              upstreamStarted: true,
              usageKnown: false as const,
            });
          },
        });
        step2Started();
      });
    };

    const broker: TelegramAcpBroker = {
      inspectConversationBinding: vi.fn(),
      runRemotePlanOnlyPrompt: vi.fn(runRemotePlanOnlyPromptImpl),
      cancelRemotePrompt: vi.fn(async (cancelReq) => {
        let cancelled = false;
        for (const child of Array.from(activeChildren.values())) {
          const matchesId =
            child.remoteRunId === cancelReq.remoteRunId ||
            child.parentRemoteRunId === cancelReq.remoteRunId;
          if (!matchesId) continue;
          if (cancelReq.requestId && child.requestId !== cancelReq.requestId) continue;
          if (cancelReq.conversationId && child.conversationId !== cancelReq.conversationId) {
            continue;
          }
          child.cancel();
          cancelled = true;
        }
        return { cancelled };
      }),
    };

    const parentRunId = 'run_parent_step2';
    const requestId = 'req_parent_step2';
    const bindingId = 'bind_parent_step2';
    const conversationId = 'conv_parent_step2';

    const fakeGateway = {
      authorizeRemoteAcpExecution: () => ({
        ok: true as const,
        execution: {
          profileId: DEFAULT_SCOPE.profileId,
          requestId,
          grantId: 'grant_step2',
          bindingId,
          runId: parentRunId,
          epoch: 1,
          catalogProjectId: DEFAULT_SCOPE.catalogProjectId,
          timelineProjectId: DEFAULT_SCOPE.timelineProjectId,
          sessionId: conversationId,
          conversationId,
          promptText: 'Inspect hello.txt and explain',
          approvedRoute: {
            engineKind: 'acp' as const,
            acpAgentId: 'qwen' as const,
            adapterKind: 'cli-stream-json' as const,
            modelId: 'qwen4-max',
            modelLabel: 'Qwen4-Max',
            configGeneration: 1,
            continuationMode: 'history' as const,
            policy: 'replies-only' as const,
          },
          isStillAuthorized: () => true,
        },
      }),
      authorizeRemoteAcpCancel: (_sender: EditorSenderIdentity, req: { readonly runId: string }) =>
        req.runId === parentRunId
          ? {
              requestId,
              bindingId,
              grantId: 'grant_step2',
              runId: parentRunId,
              epoch: 1,
              conversationId,
              agentId: 'qwen' as const,
            }
          : undefined,
      completeRemoteAcpExecution: vi.fn(),
      getApprovalModeForBinding: () => 'off' as const,
      sendCodingApprovalCard: vi.fn(async () => true),
      updateLiveTasks: vi.fn(),
      updateCodingProgress: vi.fn(async () => 101),
      promoteAcpGrantToExact: vi.fn(),
    } as unknown as TelegramGateway;

    const handlers = createIpcHandlers({
      codingSessions,
      telegramGateway: fakeGateway,
      telegramAcpBroker: broker,
      profileId: DEFAULT_SCOPE.profileId,
    } as unknown as Parameters<typeof createIpcHandlers>[0]);

    const sender: EditorSenderIdentity & { readonly sendRequest: () => void } = {
      windowId: 1,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: () => {},
    };

    const execPromise = handlers['desktop.telegram.acp.execute'](
      {
        version: 1,
        requestId,
        bindingId,
        grantId: 'grant_step2',
        runId: parentRunId,
        epoch: 1,
        editorGeneration: 1,
        grantGeneration: 1,
        catalogProjectId: DEFAULT_SCOPE.catalogProjectId,
        timelineProjectId: DEFAULT_SCOPE.timelineProjectId,
        sessionId: conversationId,
        conversationId,
        promptText: 'Inspect hello.txt and explain',
      },
      { telegramSender: sender },
    );

    await step2Ready;
    expect(observedPrompts).toEqual([
      { remoteRunId: `${parentRunId}_s1`, parentRemoteRunId: parentRunId },
      { remoteRunId: `${parentRunId}_s2`, parentRemoteRunId: parentRunId },
    ]);

    // User taps Stop -> IPC cancel arrives with the PARENT runId!
    const cancelRes = await handlers['desktop.telegram.acp.cancel'](
      {
        version: 1,
        requestId,
        bindingId,
        runId: parentRunId,
        epoch: 1,
        editorGeneration: 1,
      },
      { telegramSender: sender },
    );
    expect(cancelRes).toEqual({ ok: true, data: { cancelled: true } });

    const execRes = await execPromise;
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect(execRes.data).toMatchObject({
        ok: false,
        code: 'CANCELLED',
      });
    }
    // Step 3 must never have started.
    expect(observedPrompts).toHaveLength(2);
    expect(activeChildren.size).toBe(0);
  });

  it('clears cached Telegram project tasks when desktop.coding.set-workspace switches folders or clears workspace', async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const codingSessions = new CodingSessionManager();
    const clearedScopes: Array<{ catalogProjectId: string; timelineProjectId: string }> = [];

    const deps = {
      profileId: 'prof-ws-clear',
      codingSessions,
      telegramGateway: {
        clearLiveTasksForProject: (scope: {
          catalogProjectId: string;
          timelineProjectId: string;
        }) => {
          clearedScopes.push(scope);
          return 1;
        },
      },
    } as unknown as Parameters<typeof createIpcHandlers>[0];

    const handlers = createIpcHandlers(deps);
    const setWs = handlers['desktop.coding.set-workspace']!;
    const clearWs = handlers['desktop.coding.clear-workspace']!;

    // First selection: no prior folder -> should not clear.
    expect(
      (await setWs({ catalogProjectId: 'cat-1', timelineProjectId: 'tl-1', rootPath: dirA }, {}))
        .ok,
    ).toBe(true);
    expect(clearedScopes).toHaveLength(0);

    // Reselecting same folder -> should not clear.
    expect(
      (await setWs({ catalogProjectId: 'cat-1', timelineProjectId: 'tl-1', rootPath: dirA }, {}))
        .ok,
    ).toBe(true);
    expect(clearedScopes).toHaveLength(0);

    // Switching to different folder -> clears Telegram task cache for project scope.
    expect(
      (await setWs({ catalogProjectId: 'cat-1', timelineProjectId: 'tl-1', rootPath: dirB }, {}))
        .ok,
    ).toBe(true);
    expect(clearedScopes).toEqual([{ catalogProjectId: 'cat-1', timelineProjectId: 'tl-1' }]);

    // Clearing workspace -> clears Telegram task cache for project scope.
    expect((await clearWs({ catalogProjectId: 'cat-1', timelineProjectId: 'tl-1' }, {})).ok).toBe(
      true,
    );
    expect(clearedScopes).toHaveLength(2);
  });

  it('cancels the specific in-flight ACP child and settles a stalled model step promptly on folder switch/clear while preserving other sessions', async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const dirOther = makeTempDir();
    writeFileSync(join(dirA, 'a.js'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dirB, 'b.js'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(dirOther, 'o.js'), 'export const o = 3;\n', 'utf8');

    const codingSessions = new CodingSessionManager();
    const scope1 = {
      profileId: 'prof-switch',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
    };
    const scope2 = {
      profileId: 'prof-switch',
      catalogProjectId: 'cat-2',
      timelineProjectId: 'tl-2',
    };
    expect(codingSessions.setWorkspace(scope1, dirA).ok).toBe(true);
    expect(codingSessions.setWorkspace(scope2, dirOther).ok).toBe(true);

    const cancelledChildIds: string[] = [];
    const heldResolvers = new Map<string, (val: unknown) => void>();
    const startedFlags = new Map<string, () => void>();
    const p1Started = new Promise<void>((r) => startedFlags.set('run-p1_s1', r));
    const p2Started = new Promise<void>((r) => startedFlags.set('run-p2_s1', r));

    const sender: EditorSenderIdentity & { readonly sendRequest: () => void } = {
      windowId: 1,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: () => {},
    };

    const makeExecRecord = (idx: number) => ({
      requestId: `req-sw-${idx}`,
      runId: `run-p${idx}`,
      grantId: `grant-sw-${idx}`,
      bindingId: `bind-sw-${idx}`,
      profileId: 'prof-switch',
      catalogProjectId: `cat-${idx}`,
      timelineProjectId: `tl-${idx}`,
      sessionId: `sess-sw-${idx}`,
      conversationId: `conv-sw-${idx}`,
      promptText: `Task ${idx}`,
      approvedRoute: {
        acpAgentId: 'qwen' as const,
        adapterKind: 'cli-stream-json' as const,
        modelId: 'qwen-test',
        continuationMode: 'history' as const,
        policy: 'replies-only' as const,
        configGeneration: 1,
      },
      isStillAuthorized: () => true,
    });

    const execMap = new Map([
      ['req-sw-1', makeExecRecord(1)],
      ['req-sw-2', makeExecRecord(2)],
      ['req-sw-3', makeExecRecord(3)],
    ]);

    const p3Started = new Promise<void>((r) => startedFlags.set('run-p3_s1', r));
    const scope3 = {
      profileId: 'prof-switch',
      catalogProjectId: 'cat-3',
      timelineProjectId: 'tl-3',
    };
    expect(codingSessions.setWorkspace(scope3, dirA).ok).toBe(true);

    const deps = {
      profileId: 'prof-switch',
      codingSessions,
      telegramGateway: {
        authorizeRemoteAcpExecution: (_s: unknown, payload: { requestId: string }) => ({
          ok: true as const,
          execution: execMap.get(payload.requestId)!,
        }),
        completeRemoteAcpExecution: () => {},
        getApprovalModeForBinding: () => 'auto' as const,
        sendCodingApprovalCard: async (card: { request: { actionId: string } }) => {
          queueMicrotask(() => {
            codingSessions.decideCodingAction(card.request.actionId, true);
          });
          return true;
        },
        updateLiveTasks: () => {},
        updateCodingProgress: async () => undefined,
        promoteAcpGrantToExact: () => undefined,
        clearLiveTasksForProject: () => 1,
      },
      telegramAcpBroker: {
        runRemotePlanOnlyPrompt: async (req: { remoteRunId: string }) => {
          startedFlags.get(req.remoteRunId)?.();
          return new Promise((resolve) => {
            heldResolvers.set(req.remoteRunId, resolve);
          });
        },
        cancelRemotePrompt: async (req: { remoteRunId: string }) => {
          cancelledChildIds.push(req.remoteRunId);
          return { cancelled: true };
        },
      },
    } as unknown as Parameters<typeof createIpcHandlers>[0];

    const handlers = createIpcHandlers(deps);
    const execHandler = handlers['desktop.telegram.acp.execute']!;
    const setWsHandler = handlers['desktop.coding.set-workspace']!;
    const clearWsHandler = handlers['desktop.coding.clear-workspace']!;

    const makeExecPayload = (idx: number) => ({
      version: 1,
      requestId: `req-sw-${idx}`,
      bindingId: `bind-sw-${idx}`,
      grantId: `grant-sw-${idx}`,
      runId: `run-p${idx}`,
      epoch: 1,
      editorGeneration: 1,
      grantGeneration: 1,
      catalogProjectId: `cat-${idx}`,
      timelineProjectId: `tl-${idx}`,
      sessionId: `sess-sw-${idx}`,
      conversationId: `conv-sw-${idx}`,
      promptText: `Task ${idx}`,
    });

    const p1Promise = Promise.resolve(execHandler(makeExecPayload(1), { telegramSender: sender }));
    const p2Promise = Promise.resolve(execHandler(makeExecPayload(2), { telegramSender: sender }));
    const p3Promise = Promise.resolve(execHandler(makeExecPayload(3), { telegramSender: sender }));

    await Promise.all([p1Started, p2Started, p3Started]);

    // 1. Switch folder for Project 1 ONLY while all runs have held model promises!
    expect(
      (
        await setWsHandler(
          { catalogProjectId: 'cat-1', timelineProjectId: 'tl-1', rootPath: dirB },
          {},
        )
      ).ok,
    ).toBe(true);

    // Project 1 MUST settle promptly (< 300ms) BEFORE its held promise is ever released!
    const p1SettledFast = await Promise.race([
      p1Promise.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 300)),
    ]);
    expect(p1SettledFast).toBe(true);
    expect(cancelledChildIds).toEqual(['run-p1_s1']);

    const p1Res = await p1Promise;
    expect(p1Res.ok).toBe(true);
    if (p1Res.ok) {
      expect(p1Res.data).toMatchObject({ ok: false, code: 'CANCELLED' });
    }

    // 2. Clear workspace for Project 3 while its model promise is held!
    expect(
      (await clearWsHandler({ catalogProjectId: 'cat-3', timelineProjectId: 'tl-3' }, {})).ok,
    ).toBe(true);
    const p3SettledFast = await Promise.race([
      p3Promise.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 300)),
    ]);
    expect(p3SettledFast).toBe(true);
    expect(cancelledChildIds).toEqual(['run-p1_s1', 'run-p3_s1']);
    const p3Res = await p3Promise;
    expect(p3Res.ok).toBe(true);
    if (p3Res.ok) {
      expect(p3Res.data).toMatchObject({ ok: false, code: 'CANCELLED' });
    }

    // Late resolutions of retired promises are ignored cleanly.
    heldResolvers.get('run-p1_s1')?.({
      ok: true,
      replyText: 'Late ghost reply 1',
      upstreamStarted: true,
    });
    heldResolvers.get('run-p3_s1')?.({
      ok: true,
      replyText: 'Late ghost reply 3',
      upstreamStarted: true,
    });

    // 3. Project 2 was NOT cancelled and finishes normally when its model responds!
    heldResolvers.get('run-p2_s1')?.({
      ok: true,
      replyText: 'Project 2 finished.',
      upstreamStarted: true,
    });
    const p2Res = await p2Promise;
    expect(p2Res.ok).toBe(true);
    if (p2Res.ok) {
      expect(p2Res.data).toMatchObject({ ok: true, text: 'Project 2 finished.' });
    }
  });

  it('forwards authoritative host failure/partial summaries to Telegram and never forwards contradictory model prose as success', async () => {
    const repo = makeTempDir();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('green', () => {});\n",
      'utf8',
    );

    const codingSessions = new CodingSessionManager();
    const scope = {
      profileId: 'prof-auth',
      catalogProjectId: 'cat-auth',
      timelineProjectId: 'tl-auth',
    };
    expect(codingSessions.setWorkspace(scope, repo).ok).toBe(true);

    const sender: EditorSenderIdentity & { readonly sendRequest: () => void } = {
      windowId: 2,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: () => {},
    };

    const scenarios = new Map<string, readonly string[]>([
      [
        'req-no-issues',
        [
          JSON.stringify({
            joy_actions: [{ kind: 'run_command', command: 'node', args: ['--test'] }],
          }),
          'No issues, all tests passed.',
          'No issues, all tests passed.',
        ],
      ],
      [
        'req-adverb-pass',
        [
          JSON.stringify({
            joy_actions: [{ kind: 'run_command', command: 'node', args: ['--test'] }],
          }),
          'Tests are now passing.',
          'Tests are now passing.',
        ],
      ],
      [
        'req-mixed-edit',
        [
          JSON.stringify({
            joy_actions: [
              {
                kind: 'patch_file',
                path: 'x.js',
                oldText: 'first_version',
                newText: 'second_version',
              },
              {
                kind: 'patch_file',
                path: 'y.js',
                oldText: 'first_version',
                newText: 'second_version',
              },
              { kind: 'run_command', command: 'node', args: ['--test', 'green.test.js'] },
            ],
          }),
          'Updated x.js and patched y.js. The targeted test passed.',
          'Updated x.js and patched y.js. The targeted test passed.',
        ],
      ],
      [
        'req-bug-noun-edit',
        [
          JSON.stringify({
            joy_actions: [
              {
                kind: 'patch_file',
                path: 'x.js',
                oldText: 'first_version',
                newText: 'second_version',
              },
              {
                kind: 'patch_file',
                path: 'y.js',
                oldText: 'first_version',
                newText: 'second_version',
              },
              { kind: 'run_command', command: 'node', args: ['--test', 'green.test.js'] },
            ],
          }),
          'Updated x.js and fixed the error in y.js.',
          'Updated x.js and fixed the error in y.js.',
        ],
      ],
    ]);
    const stepCounters = new Map<string, number>();

    const deps = {
      profileId: 'prof-auth',
      codingSessions,
      telegramGateway: {
        authorizeRemoteAcpExecution: (
          _s: unknown,
          payload: { requestId: string; runId: string },
        ) => ({
          ok: true as const,
          execution: {
            requestId: payload.requestId,
            runId: payload.runId,
            grantId: `grant-${payload.requestId}`,
            bindingId: `bind-${payload.requestId}`,
            profileId: 'prof-auth',
            catalogProjectId: 'cat-auth',
            timelineProjectId: 'tl-auth',
            sessionId: `sess-${payload.requestId}`,
            conversationId: `conv-${payload.requestId}`,
            promptText: 'Verify workspace',
            approvedRoute: {
              acpAgentId: 'qwen' as const,
              adapterKind: 'cli-stream-json' as const,
              modelId: 'qwen-test',
              continuationMode: 'history' as const,
              policy: 'replies-only' as const,
              configGeneration: 1,
            },
            isStillAuthorized: () => true,
          },
        }),
        completeRemoteAcpExecution: () => {},
        getApprovalModeForBinding: () => 'auto' as const,
        sendCodingApprovalCard: async (card: { request: { actionId: string } }) => {
          queueMicrotask(() => {
            codingSessions.decideCodingAction(card.request.actionId, true);
          });
          return true;
        },
        updateLiveTasks: () => {},
        updateCodingProgress: async () => undefined,
        promoteAcpGrantToExact: () => undefined,
        clearLiveTasksForProject: () => 0,
      },
      telegramAcpBroker: {
        runRemotePlanOnlyPrompt: async (req: { requestId: string }) => {
          const idx = stepCounters.get(req.requestId) ?? 0;
          stepCounters.set(req.requestId, idx + 1);
          const replies = scenarios.get(req.requestId) ?? ['Done.'];
          return {
            ok: true,
            replyText: replies[idx] ?? replies[replies.length - 1]!,
            upstreamStarted: true,
          };
        },
        cancelRemotePrompt: async () => ({ cancelled: true }),
      },
    } as unknown as Parameters<typeof createIpcHandlers>[0];

    const handlers = createIpcHandlers(deps);
    const execHandler = handlers['desktop.telegram.acp.execute']!;

    // 1. "No issues, all tests passed." after failed node --test never reaches Telegram as ok:true
    const res1 = await execHandler(
      {
        version: 1,
        requestId: 'req-no-issues',
        bindingId: 'bind-req-no-issues',
        grantId: 'grant-req-no-issues',
        runId: 'run-no-issues',
        epoch: 1,
        editorGeneration: 1,
        grantGeneration: 1,
        catalogProjectId: 'cat-auth',
        timelineProjectId: 'tl-auth',
        sessionId: 'sess-req-no-issues',
        conversationId: 'conv-req-no-issues',
        promptText: 'Check tests',
      },
      { telegramSender: sender },
    );
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      const data = res1.data as {
        ok: boolean;
        message?: string;
        text?: string;
        hostSummary?: string;
      };
      expect(data.ok).toBe(false);
      expect(data.message).toContain('node --test');
      expect(data.message).not.toContain('No issues');
      expect(data.message).not.toContain('all tests passed');
      expect(data.hostSummary).toContain('node --test');
      expect(data.hostSummary).not.toContain('\n');
    }

    // 1b. Variant: "Tests are now passing." after failed node --test
    const res1b = await execHandler(
      {
        version: 1,
        requestId: 'req-adverb-pass',
        bindingId: 'bind-req-adverb-pass',
        grantId: 'grant-req-adverb-pass',
        runId: 'run-adverb-pass',
        epoch: 1,
        editorGeneration: 1,
        grantGeneration: 1,
        catalogProjectId: 'cat-auth',
        timelineProjectId: 'tl-auth',
        sessionId: 'sess-req-adverb-pass',
        conversationId: 'conv-req-adverb-pass',
        promptText: 'Check tests',
      },
      { telegramSender: sender },
    );
    expect(res1b.ok).toBe(true);
    if (res1b.ok) {
      const data = res1b.data as {
        ok: boolean;
        message?: string;
        text?: string;
        hostSummary?: string;
      };
      expect(data.ok).toBe(false);
      expect(data.text).toBeUndefined();
      expect(data.hostSummary).toContain('node --test');
      expect(data.message).not.toContain('Tests are now passing');
    }

    // 2. Partial edit (x.js updated, y.js STALE_FILE) never tells Telegram y.js was patched
    const res2 = await execHandler(
      {
        version: 1,
        requestId: 'req-mixed-edit',
        bindingId: 'bind-req-mixed-edit',
        grantId: 'grant-req-mixed-edit',
        runId: 'run-mixed-edit',
        epoch: 1,
        editorGeneration: 1,
        grantGeneration: 1,
        catalogProjectId: 'cat-auth',
        timelineProjectId: 'tl-auth',
        sessionId: 'sess-req-mixed-edit',
        conversationId: 'conv-req-mixed-edit',
        promptText: 'Update x.js and y.js',
      },
      { telegramSender: sender },
    );
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      const data = res2.data as {
        ok: boolean;
        message?: string;
        text?: string;
        hostSummary?: string;
      };
      expect(data.ok).toBe(false);
      expect(data.message).toContain('Partial edit');
      expect(data.message).toContain('x.js');
      expect(data.message).toContain('y.js');
      expect(data.message).toContain('STALE_FILE');
      expect(data.message).not.toContain('patched y.js');
      expect(data.hostSummary).toContain('Partial edit');
      expect(data.hostSummary).toContain('y.js');
    }

    // 2b. Variant: "Updated x.js and fixed the error in y.js." after STALE_FILE on y.js
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const res2b = await execHandler(
      {
        version: 1,
        requestId: 'req-bug-noun-edit',
        bindingId: 'bind-req-bug-noun-edit',
        grantId: 'grant-req-bug-noun-edit',
        runId: 'run-bug-noun-edit',
        epoch: 1,
        editorGeneration: 1,
        grantGeneration: 1,
        catalogProjectId: 'cat-auth',
        timelineProjectId: 'tl-auth',
        sessionId: 'sess-req-bug-noun-edit',
        conversationId: 'conv-req-bug-noun-edit',
        promptText: 'Update x.js and y.js',
      },
      { telegramSender: sender },
    );
    expect(res2b.ok).toBe(true);
    if (res2b.ok) {
      const data = res2b.data as {
        ok: boolean;
        message?: string;
        text?: string;
        hostSummary?: string;
      };
      expect(data.ok).toBe(false);
      expect(data.text).toBeUndefined();
      expect(data.hostSummary).toContain('Partial edit');
      expect(data.hostSummary).toContain('y.js');
      expect(data.message).not.toContain('fixed the error in y.js');
    }

    // 3. Zero-failure fabricated verification claims through IPC (no-run, unverified edit, targeted-only, Persian)
    const zeroFailScenarios = new Map<string, { prompt: string; replies: readonly string[] }>([
      [
        'req-ipc-unrun',
        {
          prompt: 'Verify workspace',
          replies: ['Ran node --test. Result: 2/2 passed.', 'Ran node --test. Result: 2/2 passed.'],
        },
      ],
      [
        'req-ipc-unrun-fa',
        {
          prompt: 'تست‌ها را اجرا کن',
          replies: ['تست‌ها پاس شدند. ۲/۲ موفق.', 'تست‌ها پاس شدند. ۲/۲ موفق.'],
        },
      ],
      [
        'req-ipc-edit-nocheck',
        {
          prompt: 'Update x.js and run the suite',
          replies: [
            JSON.stringify({
              joy_actions: [
                {
                  kind: 'patch_file',
                  path: 'x.js',
                  oldText: 'first_version',
                  newText: 'second_version',
                },
              ],
            }),
            'Updated x.js. Ran node --test. Result: 2/2 passed.',
            'Updated x.js. Ran node --test. Result: 2/2 passed.',
          ],
        },
      ],
      [
        'req-ipc-targeted-only',
        {
          prompt: 'Update x.js and run the suite',
          replies: [
            JSON.stringify({
              joy_actions: [
                {
                  kind: 'patch_file',
                  path: 'x.js',
                  oldText: 'first_version',
                  newText: 'second_version',
                },
                { kind: 'run_command', command: 'node', args: ['--test', 'green.test.js'] },
              ],
            }),
            'Updated x.js. Ran node --test. Result: 2/2 passed.',
            'Updated x.js. Ran node --test. Result: 2/2 passed.',
          ],
        },
      ],
      [
        'req-ipc-advice',
        {
          prompt: 'How do I run the tests?',
          replies: ['You can run node --test in this folder.'],
        },
      ],
    ]);
    const zeroFailSteps = new Map<string, number>();
    const zeroFailHandlers = createIpcHandlers({
      ...deps,
      telegramGateway: {
        ...(deps as unknown as { telegramGateway: Record<string, unknown> }).telegramGateway,
        authorizeRemoteAcpExecution: (
          _s: unknown,
          payload: { requestId: string; runId: string },
        ) => ({
          ok: true as const,
          execution: {
            requestId: payload.requestId,
            runId: payload.runId,
            grantId: `grant-${payload.requestId}`,
            bindingId: `bind-${payload.requestId}`,
            profileId: 'prof-auth',
            catalogProjectId: 'cat-auth',
            timelineProjectId: 'tl-auth',
            sessionId: `sess-${payload.requestId}`,
            conversationId: `conv-${payload.requestId}`,
            promptText: zeroFailScenarios.get(payload.requestId)?.prompt ?? 'Verify workspace',
            approvedRoute: {
              acpAgentId: 'qwen' as const,
              adapterKind: 'cli-stream-json' as const,
              modelId: 'qwen-test',
              continuationMode: 'history' as const,
              policy: 'replies-only' as const,
              configGeneration: 1,
            },
            isStillAuthorized: () => true,
          },
        }),
      },
      telegramAcpBroker: {
        runRemotePlanOnlyPrompt: async (req: { requestId: string }) => {
          const idx = zeroFailSteps.get(req.requestId) ?? 0;
          zeroFailSteps.set(req.requestId, idx + 1);
          const list = zeroFailScenarios.get(req.requestId)?.replies ?? ['Done.'];
          return {
            ok: true,
            replyText: list[idx] ?? list[list.length - 1]!,
            upstreamStarted: true,
          };
        },
        cancelRemotePrompt: async () => ({ cancelled: true }),
      },
    } as unknown as Parameters<typeof createIpcHandlers>[0]);
    const zExec = zeroFailHandlers['desktop.telegram.acp.execute']!;
    const callZ = (requestId: string) =>
      zExec(
        {
          version: 1,
          requestId,
          bindingId: `bind-${requestId}`,
          grantId: `grant-${requestId}`,
          runId: `run-${requestId}`,
          epoch: 1,
          editorGeneration: 1,
          grantGeneration: 1,
          catalogProjectId: 'cat-auth',
          timelineProjectId: 'tl-auth',
          sessionId: `sess-${requestId}`,
          conversationId: `conv-${requestId}`,
          promptText: zeroFailScenarios.get(requestId)!.prompt,
        },
        { telegramSender: sender },
      );

    for (const id of ['req-ipc-unrun', 'req-ipc-unrun-fa']) {
      const r = await callZ(id);
      expect(r.ok).toBe(true);
      if (r.ok) {
        const d = r.data as { ok: boolean; hostSummary?: string; text?: string };
        expect(d.ok).toBe(false);
        expect(d.text).toBeUndefined();
        expect(d.hostSummary).toBe(
          'Unverified: no verification check ran in this turn. No workspace files were modified.',
        );
      }
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const rEditNoCheck = await callZ('req-ipc-edit-nocheck');
    expect(rEditNoCheck.ok).toBe(true);
    if (rEditNoCheck.ok) {
      const d = rEditNoCheck.data as { ok: boolean; hostSummary?: string; text?: string };
      expect(d.ok).toBe(false);
      expect(d.hostSummary).toBe(
        'Unverified: no verification check ran after the last edit. Updated x.js.',
      );
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const rTargeted = await callZ('req-ipc-targeted-only');
    expect(rTargeted.ok).toBe(true);
    if (rTargeted.ok) {
      const d = rTargeted.data as { ok: boolean; text?: string };
      expect(d.ok).toBe(true);
      expect(d.text).toContain('Targeted verification passed: `node --test green.test.js`');
      expect(d.text).toContain('1/1 passed');
      expect(d.text).toContain('full suite not run');
      expect(d.text).not.toContain('2/2 passed');
    }

    const rAdvice = await callZ('req-ipc-advice');
    expect(rAdvice.ok).toBe(true);
    if (rAdvice.ok) {
      const d = rAdvice.data as { ok: boolean; text?: string };
      expect(d.ok).toBe(true);
      expect(d.text).toBe('You can run node --test in this folder.');
    }
  });
});
