/**
 * Shared desktop-main coding session coordinator bridging workspace roots, checkpoints,
 * workspace tools, owned jobs, live mid-loop steering, and scoped Telegram coding approvals.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { TelegramCodingHostBridge } from '../telegram/router.js';
import type { TelegramApprovalMode } from '../telegram/types.js';
import {
  type CheckpointRestorePreview,
  type CheckpointRestoreResult,
  WorkspaceCheckpointManager,
} from './checkpoints.js';
import {
  type CodingLoopOptions,
  type CodingLoopOutcome,
  type CodingLoopStepProgress,
  type CodingModelStepResult,
  type CodingTaskItem,
  type PendingCodingApprovalRequest,
  runCodingHarnessTurn,
} from './coding-loop.js';
import {
  type AuthorizedWorkspaceRecord,
  AuthorizedWorkspaceRegistry,
  loadCodingContextSnapshotAsync,
} from './workspace-boundary.js';
import { type OwnedCodingJobSummary, WorkspaceToolExecutor } from './workspace-tools.js';

export interface CodingProjectScope {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
}

export interface CodingTelegramGrantScope extends CodingProjectScope {
  /** Optional stable conversation/session key for per-conversation isolation within a project. */
  readonly conversationKey?: string | undefined;
}

export interface CancelRemoteCodingRunInput {
  readonly remoteRunId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly bindingId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly reason?: string | undefined;
}

export interface CancelRemoteCodingRunResult {
  readonly cancelled: boolean;
  readonly cancelledRuns: number;
  readonly cancelledApprovals: number;
  readonly stoppedJobs: number;
}

interface PendingApprovalEntry {
  readonly actionId: string;
  readonly runToken: string;
  readonly bindingId: string;
  readonly scopeKey: string;
  readonly conversationKey: string;
  readonly workspaceGeneration: number;
  readonly summary: string;
  readonly settle: (decision: { readonly approved: boolean; readonly reason?: string }) => void;
}

interface WorkspaceRuntime {
  readonly scopeKey: string;
  readonly conversationKey: string;
  readonly workspaceGeneration: number;
  readonly checkpoints: WorkspaceCheckpointManager;
  readonly executor: WorkspaceToolExecutor;
  tasks: readonly CodingTaskItem[];
}

interface ActiveCodingRun {
  readonly runToken: string;
  readonly scopeKey: string;
  readonly conversationKey: string;
  readonly workspaceGeneration: number;
  readonly bindingId?: string | undefined;
  readonly remoteRunId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly controller: AbortController;
  readonly steeringQueue: string[];
  cancelReason?: string | undefined;
}

type OwnershipCheckResult =
  { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };

type CodingLoopOptionsWithCommitCheck = CodingLoopOptions & {
  readonly assertCanCommit?: (() => OwnershipCheckResult) | undefined;
};

const CODING_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_DESKTOP_CONVERSATION_KEY = 'desktop:default';

export class CodingSessionManager {
  readonly registry: AuthorizedWorkspaceRegistry;
  private readonly workspaceGenerations = new Map<string, number>();
  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly activeRuns = new Set<ActiveCodingRun>();

  constructor(
    options: {
      readonly storeFilePath?: string | undefined;
      readonly forbiddenRoots?: readonly string[] | undefined;
    } = {},
  ) {
    this.registry = new AuthorizedWorkspaceRegistry(options);
  }

  private scopeKey(scope: CodingProjectScope): string {
    return `${scope.profileId}::${scope.catalogProjectId}::${scope.timelineProjectId}`;
  }

  private normalizeConversationKey(conversationKey?: string | undefined): string {
    const trimmed = conversationKey?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_DESKTOP_CONVERSATION_KEY;
  }

  private runtimeKey(
    scopeKey: string,
    conversationKey: string,
    workspaceGeneration: number,
  ): string {
    return `${scopeKey}::gen:${workspaceGeneration}::conv:${conversationKey}`;
  }

  getWorkspaceGeneration(scope: CodingProjectScope): number {
    return this.workspaceGenerations.get(this.scopeKey(scope)) ?? 1;
  }

  private getRuntime(
    scope: CodingProjectScope,
    conversationKey?: string | undefined,
    generationOverride?: number | undefined,
  ): WorkspaceRuntime | undefined {
    const projKey = this.scopeKey(scope);
    const convKey = this.normalizeConversationKey(conversationKey);
    const gen = generationOverride ?? this.workspaceGenerations.get(projKey) ?? 1;
    return this.runtimes.get(this.runtimeKey(projKey, convKey, gen));
  }

  private getOrCreateRuntime(
    scope: CodingProjectScope,
    conversationKey?: string | undefined,
    generationOverride?: number | undefined,
  ): WorkspaceRuntime {
    const projKey = this.scopeKey(scope);
    const convKey = this.normalizeConversationKey(conversationKey);
    const gen = generationOverride ?? this.workspaceGenerations.get(projKey) ?? 1;
    const key = this.runtimeKey(projKey, convKey, gen);
    let rt = this.runtimes.get(key);
    if (!rt) {
      const checkpoints = new WorkspaceCheckpointManager();
      const executor = new WorkspaceToolExecutor(checkpoints);
      rt = {
        scopeKey: projKey,
        conversationKey: convKey,
        workspaceGeneration: gen,
        checkpoints,
        executor,
        tasks: [],
      };
      this.runtimes.set(key, rt);
    }
    return rt;
  }

  private retireScopeGeneration(
    scopeKey: string,
    maxGeneration: number,
    reason: string,
  ): {
    readonly cancelledRuns: number;
    readonly cancelledApprovals: number;
    readonly stoppedJobs: number;
  } {
    let cancelledRuns = 0;
    let cancelledApprovals = 0;
    let stoppedJobs = 0;

    // 1. Settle pending approvals from the retired generation first so timers are cleared immediately.
    for (const entry of Array.from(this.pendingApprovals.values())) {
      if (entry.scopeKey === scopeKey && entry.workspaceGeneration <= maxGeneration) {
        entry.settle({ approved: false, reason });
        cancelledApprovals += 1;
      }
    }

    // 2. Abort active runs from the retired generation and drop any buffered steering.
    for (const run of Array.from(this.activeRuns)) {
      if (run.scopeKey === scopeKey && run.workspaceGeneration <= maxGeneration) {
        run.cancelReason = reason;
        run.steeringQueue.length = 0;
        if (!run.controller.signal.aborted) {
          run.controller.abort(reason);
        }
        cancelledRuns += 1;
      }
    }

    // 3. Stop all owned running jobs and drop retired runtimes (checklists, checkpoints, executors).
    for (const [key, rt] of Array.from(this.runtimes.entries())) {
      if (rt.scopeKey === scopeKey && rt.workspaceGeneration <= maxGeneration) {
        stoppedJobs += rt.executor.stopAllRunningJobs();
        this.runtimes.delete(key);
      }
    }

    return { cancelledRuns, cancelledApprovals, stoppedJobs };
  }

  getWorkspace(scope: CodingProjectScope): AuthorizedWorkspaceRecord | undefined {
    return this.registry.getWorkspace(
      scope.profileId,
      scope.catalogProjectId,
      scope.timelineProjectId,
    );
  }

  async getBtwReadOnlySnapshot(
    scope: CodingProjectScope,
    questionText: string,
    conversationKey?: string | undefined,
  ): Promise<string | undefined> {
    const ws = this.getWorkspace(scope);
    if (!ws) return undefined;
    const rt = this.getOrCreateRuntime(scope, conversationKey);
    const context = await loadCodingContextSnapshotAsync(ws.rootPath);
    const parts: string[] = [
      `Authorized workspace (read-only snapshot for /btw): ${ws.displayName}`,
      context.summaryText,
    ];
    // Read up to 3 safe relative workspace file paths mentioned in the /btw question.
    const pathMatches = Array.from(
      new Set((questionText.match(/\b[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\b/g) ?? []).slice(0, 3)),
    );
    for (const relPath of pathMatches) {
      const readRes = await rt.executor.execute(ws.rootPath, {
        kind: 'read_file',
        path: relPath,
        startLine: 1,
        endLine: 120,
      });
      if (readRes.ok && readRes.output.trim().length > 0) {
        parts.push(`File ${relPath}:\n${readRes.output.slice(0, 3_000)}`);
      }
    }
    const diffRes = await rt.executor.execute(ws.rootPath, { kind: 'diff' });
    if (diffRes.ok && diffRes.diff && diffRes.diff.trim().length > 0) {
      parts.push(`Current diff:\n${diffRes.diff.slice(0, 2_000)}`);
    }
    return parts.join('\n\n').slice(0, 8_000);
  }

  setWorkspace(scope: CodingProjectScope, rootPath: string) {
    const prev = this.getWorkspace(scope);
    const res = this.registry.setWorkspace({
      profileId: scope.profileId,
      catalogProjectId: scope.catalogProjectId,
      timelineProjectId: scope.timelineProjectId,
      rootPath,
    });
    if (!res.ok) return res;

    if (prev !== undefined && prev.rootPath !== res.record.rootPath) {
      const key = this.scopeKey(scope);
      const prevGen = this.workspaceGenerations.get(key) ?? 1;
      this.workspaceGenerations.set(key, prevGen + 1);
      this.retireScopeGeneration(
        key,
        prevGen,
        'Authorized coding workspace changed to a different folder.',
      );
    }
    return res;
  }

  clearWorkspace(scope: CodingProjectScope): boolean {
    const key = this.scopeKey(scope);
    const prevGen = this.workspaceGenerations.get(key) ?? 1;
    const cleared = this.registry.clearWorkspace(
      scope.profileId,
      scope.catalogProjectId,
      scope.timelineProjectId,
    );
    this.workspaceGenerations.set(key, prevGen + 1);
    this.retireScopeGeneration(key, prevGen, 'Authorized coding workspace was cleared.');
    return cleared;
  }

  getTasks(
    scope: CodingProjectScope,
    conversationKey?: string | undefined,
  ): readonly CodingTaskItem[] {
    return this.getRuntime(scope, conversationKey)?.tasks ?? [];
  }

  async getDiff(
    scope: CodingProjectScope,
    path?: string,
    conversationKey?: string | undefined,
  ): Promise<{
    readonly ok: boolean;
    readonly diff: string;
    readonly changedFiles: readonly string[];
  }> {
    const ws = this.getWorkspace(scope);
    if (!ws) {
      return {
        ok: false,
        diff: 'No authorized coding workspace is selected for this project. Choose a source folder in JoyCode on desktop.',
        changedFiles: [],
      };
    }
    const rt = this.getOrCreateRuntime(scope, conversationKey);
    const res = await rt.executor.execute(ws.rootPath, {
      kind: 'diff',
      ...(path !== undefined ? { path } : {}),
    });
    const statusRes = await rt.executor.execute(ws.rootPath, { kind: 'git_status' });
    const changedFiles =
      statusRes.ok && statusRes.output !== '(clean)'
        ? statusRes.output
            .split('\n')
            .map((line) => line.trim().replace(/^[A-Z?]{1,2}\s+/, ''))
            .filter(Boolean)
        : [];
    return { ok: res.ok, diff: res.diff ?? '', changedFiles };
  }

  listJobs(
    scope: CodingProjectScope,
    conversationKey?: string | undefined,
  ): readonly OwnedCodingJobSummary[] {
    const rt = this.getRuntime(scope, conversationKey);
    return rt ? rt.executor.listJobs() : [];
  }

  stopJob(scope: CodingProjectScope, jobId: string, conversationKey?: string | undefined): boolean {
    const rt = this.getRuntime(scope, conversationKey);
    return rt ? rt.executor.stopJob(jobId) : false;
  }

  stopAllJobs(scope: CodingProjectScope, conversationKey?: string | undefined): number {
    const rt = this.getRuntime(scope, conversationKey);
    return rt ? rt.executor.stopAllRunningJobs() : 0;
  }

  previewLatestUndo(
    scope: CodingProjectScope,
    conversationKey?: string | undefined,
  ): CheckpointRestorePreview | undefined {
    const ws = this.getWorkspace(scope);
    if (!ws) return undefined;
    const rt = this.getRuntime(scope, conversationKey);
    const latest = rt?.checkpoints.getLatestCheckpoint(ws.rootPath);
    if (!latest) return undefined;
    return rt!.checkpoints.previewRestore(latest.checkpointId);
  }

  applyUndo(
    scope: CodingProjectScope,
    checkpointId: string,
    conversationKey?: string | undefined,
  ): CheckpointRestoreResult {
    const rt = this.getRuntime(scope, conversationKey);
    if (!rt) {
      return { ok: false, code: 'NOT_FOUND', message: 'No checkpoints recorded for this session.' };
    }
    return rt.checkpoints.restoreCheckpoint(checkpointId);
  }

  pushSteer(bindingId: string, text: string): boolean {
    for (const run of this.activeRuns) {
      if (run.bindingId === bindingId && !run.controller.signal.aborted) {
        run.steeringQueue.push(text);
        return true;
      }
    }
    return false;
  }

  getPendingApprovalCount(): number {
    return this.pendingApprovals.size;
  }

  getPendingCodingAction(
    bindingId: string,
  ): { readonly actionId: string; readonly summary: string } | undefined {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.bindingId === bindingId) {
        return { actionId: entry.actionId, summary: entry.summary };
      }
    }
    return undefined;
  }

  decideCodingAction(actionId: string, approved: boolean, reason?: string): boolean {
    const entry = this.pendingApprovals.get(actionId);
    if (!entry) return false;
    entry.settle({ approved, ...(reason !== undefined ? { reason } : {}) });
    return true;
  }

  cancelPendingActionsForBinding(bindingId: string, reason = 'Cancelled.'): number {
    let count = 0;
    for (const entry of Array.from(this.pendingApprovals.values())) {
      if (entry.bindingId === bindingId) {
        entry.settle({ approved: false, reason });
        count += 1;
      }
    }
    return count;
  }

  /**
   * Cancels any active coding run matching the supplied parent run / request / binding / conversation
   * identity without disturbing unrelated sessions. Immediately aborts the loop signal, settles
   * pending approval waiters (clearing their timers), drops buffered steer, and stops owned jobs.
   */
  cancelRemoteRun(input: CancelRemoteCodingRunInput): CancelRemoteCodingRunResult {
    const hasFilter =
      input.remoteRunId !== undefined ||
      input.requestId !== undefined ||
      input.bindingId !== undefined ||
      input.conversationId !== undefined;
    if (!hasFilter) {
      return { cancelled: false, cancelledRuns: 0, cancelledApprovals: 0, stoppedJobs: 0 };
    }

    const reason = input.reason ?? 'Stopped by user.';
    let cancelledRuns = 0;
    let cancelledApprovals = 0;
    let stoppedJobs = 0;

    for (const run of Array.from(this.activeRuns)) {
      if (input.remoteRunId !== undefined && run.remoteRunId !== input.remoteRunId) continue;
      if (input.requestId !== undefined && run.requestId !== input.requestId) continue;
      if (input.bindingId !== undefined && run.bindingId !== input.bindingId) continue;
      if (input.conversationId !== undefined && run.conversationId !== input.conversationId) {
        continue;
      }

      run.cancelReason = reason;
      run.steeringQueue.length = 0;

      // Settle pending approvals owned by this run before aborting so counts & reasons are exact.
      for (const entry of Array.from(this.pendingApprovals.values())) {
        if (entry.runToken === run.runToken) {
          entry.settle({ approved: false, reason });
          cancelledApprovals += 1;
        }
      }

      if (!run.controller.signal.aborted) {
        run.controller.abort(reason);
      }

      const rt = this.runtimes.get(
        this.runtimeKey(run.scopeKey, run.conversationKey, run.workspaceGeneration),
      );
      if (rt) {
        stoppedJobs += rt.executor.stopAllRunningJobs();
      }
      cancelledRuns += 1;
    }

    // If caller cancelled by bindingId alone (no specific run/request filter) and no active loop
    // was registered, still clear any stray pending approvals bound to that bindingId.
    if (
      cancelledRuns === 0 &&
      input.bindingId !== undefined &&
      input.remoteRunId === undefined &&
      input.requestId === undefined &&
      input.conversationId === undefined
    ) {
      cancelledApprovals += this.cancelPendingActionsForBinding(input.bindingId, reason);
    }

    return {
      cancelled: cancelledRuns > 0 || cancelledApprovals > 0 || stoppedJobs > 0,
      cancelledRuns,
      cancelledApprovals,
      stoppedJobs,
    };
  }

  /**
   * Executes a full multi-step Hermes-style coding turn inside the project's authorized workspace,
   * preserving JOY timeline `edit_plan` passthrough and enforcing approval & ownership boundaries!
   */
  async runWorkspaceCodingTurn(input: {
    readonly scope: CodingProjectScope;
    readonly bindingId?: string | undefined;
    readonly conversationKey?: string | undefined;
    readonly conversationId?: string | undefined;
    readonly remoteRunId?: string | undefined;
    readonly requestId?: string | undefined;
    readonly userPrompt: string;
    readonly activeGoal?: string | undefined;
    readonly allowTimelineEditPlan?: boolean | undefined;
    readonly planOnly?: boolean | undefined;
    readonly maxSteps?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly surface: 'desktop' | 'telegram';
    readonly getApprovalMode?: (() => TelegramApprovalMode) | undefined;
    readonly sendTelegramApprovalCard?: (req: PendingCodingApprovalRequest) => Promise<boolean>;
    readonly onProgress?: (progress: CodingLoopStepProgress) => void;
    readonly onTasksUpdated?: (tasks: readonly CodingTaskItem[]) => void;
    readonly runModelStep: (stepInput: {
      readonly step: number;
      readonly promptText: string;
      readonly systemPrompt: string;
      readonly signal?: AbortSignal | undefined;
    }) => Promise<CodingModelStepResult>;
  }): Promise<CodingLoopOutcome> {
    const ws = this.getWorkspace(input.scope);
    if (!ws) {
      return {
        ok: false,
        code: 'NO_WORKSPACE',
        message: 'No authorized coding workspace folder is selected for this project.',
        stepsExecuted: 0,
        tasks: [],
        changedFiles: [],
        checkpointIds: [],
      };
    }

    const projScopeKey = this.scopeKey(input.scope);
    const runGeneration = this.getWorkspaceGeneration(input.scope);
    const conversationKey = this.normalizeConversationKey(
      input.conversationKey ?? input.conversationId ?? input.bindingId,
    );
    const rt = this.getOrCreateRuntime(input.scope, conversationKey, runGeneration);

    const turnController = new AbortController();
    const activeRun: ActiveCodingRun = {
      runToken: `crun_${randomBytes(8).toString('hex')}`,
      scopeKey: projScopeKey,
      conversationKey,
      workspaceGeneration: runGeneration,
      ...(input.bindingId !== undefined ? { bindingId: input.bindingId } : {}),
      ...(input.remoteRunId !== undefined ? { remoteRunId: input.remoteRunId } : {}),
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      controller: turnController,
      steeringQueue: [],
    };

    const onExternalAbort = (): void => {
      if (!activeRun.cancelReason) {
        activeRun.cancelReason = 'Stopped by user.';
      }
      if (!turnController.signal.aborted) {
        turnController.abort(input.signal?.reason ?? 'Stopped by user.');
      }
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    this.activeRuns.add(activeRun);

    const assertCanCommit = (): OwnershipCheckResult => {
      if (turnController.signal.aborted || input.signal?.aborted) {
        return {
          ok: false,
          code: 'CANCELLED',
          message: activeRun.cancelReason ?? 'Coding task was stopped.',
        };
      }
      const currentGen = this.getWorkspaceGeneration(input.scope);
      const currentWs = this.getWorkspace(input.scope);
      if (currentGen !== runGeneration || !currentWs || currentWs.rootPath !== ws.rootPath) {
        return {
          ok: false,
          code: 'WORKSPACE_CHANGED',
          message: 'Authorized coding workspace changed during the turn.',
        };
      }
      return { ok: true };
    };

    try {
      const preStart = assertCanCommit();
      if (!preStart.ok) {
        return {
          ok: false,
          code: preStart.code,
          message: preStart.message,
          cancelled: true,
          stepsExecuted: 0,
          tasks: rt.tasks,
          changedFiles: [],
          checkpointIds: [],
        };
      }

      let context;
      try {
        context = await loadCodingContextSnapshotAsync(ws.rootPath, turnController.signal);
      } catch (error) {
        const postLoad = assertCanCommit();
        if (!postLoad.ok || (error instanceof Error && error.name === 'AbortError')) {
          return {
            ok: false,
            code: postLoad.ok ? 'CANCELLED' : postLoad.code,
            message: postLoad.ok ? 'Coding task was stopped.' : postLoad.message,
            cancelled: true,
            stepsExecuted: 0,
            tasks: rt.tasks,
            changedFiles: [],
            checkpointIds: [],
          };
        }
        throw error;
      }
      const postSnapshot = assertCanCommit();
      if (!postSnapshot.ok) {
        return {
          ok: false,
          code: postSnapshot.code,
          message: postSnapshot.message,
          cancelled: true,
          stepsExecuted: 0,
          tasks: rt.tasks,
          changedFiles: [],
          checkpointIds: [],
        };
      }

      const loopOptions: CodingLoopOptionsWithCommitCheck = {
        workspaceRoot: ws.rootPath,
        workspaceContext: context,
        userPrompt: input.userPrompt,
        executor: rt.executor,
        initialTasks: rt.tasks,
        activeGoal: input.activeGoal,
        allowTimelineEditPlan: input.allowTimelineEditPlan,
        planOnly: input.planOnly,
        maxSteps: input.maxSteps,
        signal: turnController.signal,
        assertCanCommit,
        runModelStep: async (stepInput) => {
          const preStep = assertCanCommit();
          if (!preStep.ok) {
            return {
              ok: false,
              code: preStep.code,
              message: preStep.message,
              cancelled: true,
            };
          }
          const stepRes = await input.runModelStep({
            ...stepInput,
            signal: turnController.signal,
          });
          const postStep = assertCanCommit();
          if (!postStep.ok) {
            return {
              ok: false,
              code: postStep.code,
              message: postStep.message,
              cancelled: true,
            };
          }
          return stepRes;
        },
        consumeSteering: () => {
          if (turnController.signal.aborted || activeRun.steeringQueue.length === 0) return [];
          const drained = activeRun.steeringQueue.slice();
          activeRun.steeringQueue.length = 0;
          return drained;
        },
        onProgress: (progress) => {
          if (turnController.signal.aborted && progress.phase !== 'completed') return;
          input.onProgress?.(progress);
        },
        onTasksUpdated: (nextTasks) => {
          if (this.getWorkspaceGeneration(input.scope) !== runGeneration) return;
          rt.tasks = nextTasks;
          input.onTasksUpdated?.(nextTasks);
        },
        requestApproval: async (req) => {
          const preApproval = assertCanCommit();
          if (!preApproval.ok) {
            return { approved: false, reason: preApproval.message };
          }

          if (input.surface === 'desktop') {
            // Desktop: allow non-destructive workspace writes & allowlisted test commands;
            // still block arbitrary destructive shell commands unless explicitly approved.
            if (req.destructive) {
              return {
                approved: false,
                reason: `Refused destructive command "${req.commandDisplay ?? req.summary}" without explicit approval.`,
              };
            }
            const postDesktopCheck = assertCanCommit();
            if (!postDesktopCheck.ok) {
              return { approved: false, reason: postDesktopCheck.message };
            }
            return { approved: true };
          }

          // Telegram surface:
          // - NEVER expand timeline `/approve auto` into coding writes or shell commands!
          // - `/approve all` auto-approves non-destructive workspace-write & safe-command only;
          //   destructive commands ALWAYS require explicit one-time approval!
          const mode = input.getApprovalMode?.() ?? 'off';
          if (mode === 'auto-all' && !req.destructive) {
            const postAutoCheck = assertCanCommit();
            if (!postAutoCheck.ok) {
              return { approved: false, reason: postAutoCheck.message };
            }
            return { approved: true };
          }

          if (!input.sendTelegramApprovalCard || !input.bindingId) {
            return {
              approved: false,
              reason: 'Telegram approval surface unavailable for this coding action.',
            };
          }

          return new Promise<{ readonly approved: boolean; readonly reason?: string }>(
            (resolveDecision) => {
              let settled = false;
              let timer: ReturnType<typeof setTimeout> | undefined;

              const settle = (decision: {
                readonly approved: boolean;
                readonly reason?: string;
              }): void => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) {
                  clearTimeout(timer);
                  timer = undefined;
                }
                turnController.signal.removeEventListener('abort', onAbort);
                this.pendingApprovals.delete(req.actionId);

                if (decision.approved) {
                  const ownership = assertCanCommit();
                  if (!ownership.ok) {
                    resolveDecision({ approved: false, reason: ownership.message });
                    return;
                  }
                }
                resolveDecision(decision);
              };

              const onAbort = (): void => {
                settle({
                  approved: false,
                  reason: activeRun.cancelReason ?? 'Stopped by user.',
                });
              };

              const beforeRegister = assertCanCommit();
              if (!beforeRegister.ok) {
                settle({ approved: false, reason: beforeRegister.message });
                return;
              }

              // Register waiter, timeout timer, and abort listener BEFORE delivering the card
              // so aborts before/during delivery settle once immediately with zero dangling timers.
              timer = setTimeout(() => {
                settle({ approved: false, reason: 'Approval request timed out.' });
              }, CODING_APPROVAL_TIMEOUT_MS);

              this.pendingApprovals.set(req.actionId, {
                actionId: req.actionId,
                runToken: activeRun.runToken,
                bindingId: input.bindingId!,
                scopeKey: projScopeKey,
                conversationKey,
                workspaceGeneration: runGeneration,
                summary: req.summary,
                settle,
              });
              turnController.signal.addEventListener('abort', onAbort, { once: true });

              if (turnController.signal.aborted) {
                onAbort();
                return;
              }

              try {
                Promise.resolve(input.sendTelegramApprovalCard!(req)).then(
                  (sent) => {
                    if (settled) return;
                    const postDelivery = assertCanCommit();
                    if (!postDelivery.ok) {
                      settle({ approved: false, reason: postDelivery.message });
                      return;
                    }
                    if (!sent) {
                      settle({
                        approved: false,
                        reason: 'Could not deliver approval card to Telegram.',
                      });
                    }
                  },
                  () => {
                    if (settled) return;
                    settle({
                      approved: false,
                      reason: 'Could not deliver approval card to Telegram.',
                    });
                  },
                );
              } catch {
                settle({
                  approved: false,
                  reason: 'Could not deliver approval card to Telegram.',
                });
              }
            },
          );
        },
      };

      const outcome = await runCodingHarnessTurn(loopOptions);
      if (
        !outcome.ok &&
        (outcome.cancelled === true || outcome.code === 'CANCELLED') &&
        outcome.changedFiles.length > 0 &&
        !outcome.changedFiles.every((file) => outcome.message.includes(file))
      ) {
        return {
          ...outcome,
          message: `${outcome.message} Already committed before stop: ${outcome.changedFiles.join(', ')}.`,
        };
      }
      return outcome;
    } finally {
      input.signal?.removeEventListener('abort', onExternalAbort);
      this.activeRuns.delete(activeRun);
      activeRun.steeringQueue.length = 0;
      for (const entry of Array.from(this.pendingApprovals.values())) {
        if (entry.runToken === activeRun.runToken) {
          entry.settle({ approved: false, reason: 'Coding turn ended.' });
        }
      }
    }
  }

  /** Creates a `TelegramCodingHostBridge` bound to grant-to-project lookup for `gateway.ts`. */
  createTelegramBridge(
    resolveScopeForGrant: (grantId: string) => CodingTelegramGrantScope | undefined,
  ): TelegramCodingHostBridge {
    return {
      getWorkspaceSummary: (grantId) => {
        const scope = resolveScopeForGrant(grantId);
        if (!scope) return undefined;
        const ws = this.getWorkspace(scope);
        if (!ws) return undefined;
        return { displayName: ws.displayName, isGitRepo: existsSync(join(ws.rootPath, '.git')) };
      },
      getDiff: async (grantId, path) => {
        const scope = resolveScopeForGrant(grantId);
        if (!scope) {
          return {
            ok: false,
            diff: 'Project scope unavailable for diff.',
            changedFiles: [],
          };
        }
        return this.getDiff(scope, path, scope.conversationKey);
      },
      listJobs: (grantId) => {
        const scope = resolveScopeForGrant(grantId);
        return scope ? this.listJobs(scope, scope.conversationKey) : [];
      },
      stopJob: (grantId, jobId) => {
        const scope = resolveScopeForGrant(grantId);
        return scope ? this.stopJob(scope, jobId, scope.conversationKey) : false;
      },
      stopAllJobs: (grantId) => {
        const scope = resolveScopeForGrant(grantId);
        return scope ? this.stopAllJobs(scope, scope.conversationKey) : 0;
      },
      previewCodeUndo: (grantId) => {
        const scope = resolveScopeForGrant(grantId);
        return scope ? this.previewLatestUndo(scope, scope.conversationKey) : undefined;
      },
      applyCodeUndo: (grantId, checkpointId) => {
        const scope = resolveScopeForGrant(grantId);
        if (!scope) {
          return { ok: false, code: 'NOT_FOUND', message: 'Project scope unavailable.' };
        }
        return this.applyUndo(scope, checkpointId, scope.conversationKey);
      },
      pushSteer: (bindingId, text) => this.pushSteer(bindingId, text),
      getPendingCodingAction: (bindingId) => this.getPendingCodingAction(bindingId),
      decideCodingAction: (actionId, approved, reason) =>
        this.decideCodingAction(actionId, approved, reason),
    };
  }
}
