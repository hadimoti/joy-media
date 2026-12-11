import { redactDiagnosticText, type SecretStore } from '@joy-media/provider-sdk';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import { BrowserAgentIdempotencyStore } from '../agent-idempotency-store.js';

export const RECOVERABLE_AGENT_SESSION_VERSION = 1 as const;
const STORAGE_PREFIX = 'joy-media.recoverable-agent-session.v1';

export type RecoverableFailureClassification = 'transient' | 'terminal' | 'cancelled';
export type RecoverableRunStatus = 'running' | 'interrupted' | 'completed' | 'failed' | 'cancelled';

export interface ActiveExternalOrInternalAgent {
  readonly agentId: string;
  readonly slotId?: string;
  readonly routeKind: 'cli-session' | 'local-loopback' | 'oauth' | 'api-key';
  readonly modelId: string;
}

export interface AgentHandoffRecord {
  readonly fromAgentId: string;
  readonly toAgentId: string;
  readonly fromModelId: string;
  readonly toModelId: string;
  readonly handedOffAt: string;
  readonly reason: string;
  readonly preservedStepIds: readonly string[];
}

export interface RecoverableStreamChunk {
  readonly seq: number;
  readonly text: string;
  readonly at: string;
}

export interface RecoverableConversationMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly body: string;
  readonly createdAt: string;
  readonly agentId?: string;
  readonly modelId?: string;
  readonly runId?: string;
  readonly partial?: boolean;
  readonly interrupted?: boolean;
  readonly streamSeq?: number;
}

export interface RecoverablePlannedStep<TPayload = unknown> {
  readonly stepId: string;
  readonly label: string;
  readonly payload: TPayload;
  readonly idempotencyKey?: string;
  readonly dispatchKey?: string;
}

export interface RecoverableStepRecord {
  readonly stepId: string;
  readonly label: string;
  readonly idempotencyKey: string;
  readonly dispatchKey: string;
  readonly status: 'pending' | 'committed' | 'failed';
  readonly dispatched: boolean;
  readonly dispatchOutput?: unknown;
  readonly receiptExecutionId?: string;
  readonly error?: string;
}

export interface SanitizedStageLog {
  readonly stage: 'dispatch' | 'stream' | 'apply' | 'handoff' | 'retry' | 'cancel' | 'finalize';
  readonly status:
    'ok' | 'retrying' | 'interrupted' | 'failed' | 'cancelled' | 'skipped-idempotent';
  readonly attempt: number;
  readonly classification?: RecoverableFailureClassification;
  readonly diagnosticCode?: string;
  readonly message: string;
  readonly at: string;
}

export interface SingleTerminalRecord {
  readonly runId: string;
  readonly outcome: 'completed' | 'failed' | 'cancelled';
  readonly classification?: RecoverableFailureClassification;
  readonly retryCount: number;
  readonly committedStepIds: readonly string[];
  readonly finalRevision: string;
  readonly finalizedAt: string;
  readonly redactedSummary: string;
}

export interface RecoverableRunRecord {
  readonly runId: string;
  readonly prompt: string;
  readonly idempotencyKey: string;
  readonly baseRevision: string;
  readonly agentId: string;
  readonly modelId: string;
  readonly status: RecoverableRunStatus;
  readonly steps: readonly RecoverableStepRecord[];
  readonly streamChunks: readonly RecoverableStreamChunk[];
  readonly partialOutput: string;
  readonly partial: boolean;
  readonly interrupted: boolean;
  readonly lastStreamSeq: number;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly failureClassification?: RecoverableFailureClassification;
  readonly stageTelemetry: readonly SanitizedStageLog[];
  readonly terminalRecord?: SingleTerminalRecord;
}

export interface RecoverableAgentSessionState {
  readonly version: typeof RECOVERABLE_AGENT_SESSION_VERSION;
  readonly projectId: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly activeAgent: ActiveExternalOrInternalAgent;
  readonly handoffHistory: readonly AgentHandoffRecord[];
  readonly conversation: readonly RecoverableConversationMessage[];
  readonly runs: Readonly<Record<string, RecoverableRunRecord>>;
}

export interface RecoverableStepExecutor {
  /** Invokes the external agent or provider dispatch for one uncommitted step. */
  dispatchStep: (
    step: RecoverableStepRecord,
    context: {
      readonly agent: ActiveExternalOrInternalAgent;
      readonly attempt: number;
      readonly signal?: AbortSignal;
      readonly emitStreamChunk: (text: string) => void;
    },
  ) => Promise<unknown>;
  /** Applies the step locally and returns a durable execution/timeline receipt ID. */
  applyStep: (
    step: RecoverableStepRecord,
    dispatchOutput: unknown,
    context: { readonly agent: ActiveExternalOrInternalAgent },
  ) => Promise<{ readonly executionId: string; readonly nextRevision?: string }>;
}

export interface ExecuteRecoverableRunOptions {
  readonly signal?: AbortSignal;
  /** When true, transient disconnect/abort pauses as `interrupted` for restart/reconnect resume. */
  readonly interruptOnDisconnect?: boolean;
  readonly extraSecrets?: readonly string[];
  readonly secretStore?: SecretStore;
  readonly now?: () => string;
  readonly currentRevision?: () => string;
}

export interface ExecuteRecoverableRunResult {
  readonly runId: string;
  readonly status: RecoverableRunStatus;
  readonly executedStepIds: readonly string[];
  readonly skippedIdempotentStepIds: readonly string[];
  readonly retryCount: number;
  readonly partial: boolean;
  readonly interrupted: boolean;
  readonly terminalRecord?: SingleTerminalRecord;
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETRESET',
  'RATE_LIMITED',
  'TRANSPORT_DISCONNECTED',
  'SERVICE_UNAVAILABLE',
  'HTTP_429',
  'HTTP_503',
]);

const TERMINAL_CODES = new Set([
  'AUTH_FAILED',
  'INVALID_KEY',
  'CREDIT_EXHAUSTED',
  'EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK',
  'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
  'VALIDATION_FAILED',
  'HTTP_401',
  'HTTP_402',
  'HTTP_403',
]);

export function recoverableAgentSessionStorageKey(projectId: string, sessionId: string): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(projectId)}:${encodeURIComponent(sessionId)}`;
}

export function sanitizeAgentDiagnostic(
  text: string,
  extraSecrets: readonly string[] = [],
  secretStore?: SecretStore,
): string {
  return redactDiagnosticText(text, extraSecrets, secretStore);
}

export function classifyRecoverableFailure(
  error: unknown,
  signal?: AbortSignal,
): {
  readonly classification: RecoverableFailureClassification;
  readonly code: string;
  readonly isDisconnect: boolean;
  readonly message: string;
} {
  if (signal?.aborted === true) {
    return {
      classification: 'cancelled',
      code: 'CANCELLED',
      isDisconnect: false,
      message: 'Run cancelled by abort signal.',
    };
  }
  const errObj =
    typeof error === 'object' && error !== null
      ? (error as {
          readonly name?: unknown;
          readonly code?: unknown;
          readonly message?: unknown;
          readonly transient?: unknown;
          readonly terminal?: unknown;
          readonly disconnect?: unknown;
        })
      : undefined;
  const rawCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const rawName = typeof errObj?.name === 'string' ? errObj.name : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error);

  if (
    rawName === 'AbortError' ||
    rawCode === 'CANCELLED' ||
    rawCode === 'ABORT_ERR' ||
    /\b(cancelled|aborted)\b/i.test(message)
  ) {
    return {
      classification: 'cancelled',
      code: rawCode || 'CANCELLED',
      isDisconnect: false,
      message,
    };
  }
  const isDisconnect =
    errObj?.disconnect === true ||
    rawCode === 'TRANSPORT_DISCONNECTED' ||
    rawCode === 'ECONNRESET' ||
    /disconnect|connection lost/i.test(message);
  if (
    errObj?.terminal === true ||
    TERMINAL_CODES.has(rawCode) ||
    /\b(401|402|403|invalid[_ ]key|credit[_ ]exhausted|no paid fallback)\b/i.test(message)
  ) {
    return {
      classification: 'terminal',
      code: rawCode || 'TERMINAL_ERROR',
      isDisconnect: false,
      message,
    };
  }
  if (
    errObj?.transient === true ||
    TRANSIENT_CODES.has(rawCode) ||
    isDisconnect ||
    /\b(429|503|timeout|timed out|rate limit)\b/i.test(message)
  ) {
    return {
      classification: 'transient',
      code: rawCode || 'TRANSIENT_ERROR',
      isDisconnect,
      message,
    };
  }
  return {
    classification: 'terminal',
    code: rawCode || 'TERMINAL_ERROR',
    isDisconnect: false,
    message,
  };
}

/**
 * Durable recoverable session runtime supporting agent switching & handoff (OF-031),
 * mid-stream stop/disconnect/restart resume with zero duplicate edits or paid
 * dispatches (JOY-14), and retry diagnosis with secret-redacted telemetry and
 * strictly one terminal record per run (OF-033).
 */
export class RecoverableAgentSession {
  readonly #storage: BrowserKeyValueStore;
  readonly #storageKey: string;
  readonly #idempotency: BrowserAgentIdempotencyStore;
  #state: RecoverableAgentSessionState;

  constructor(
    storage: BrowserKeyValueStore,
    projectId: string,
    sessionId: string,
    initialAgent: ActiveExternalOrInternalAgent = {
      agentId: 'codex',
      slotId: 'workhorse',
      routeKind: 'cli-session',
      modelId: 'gpt-5-codex',
    },
  ) {
    this.#storage = storage;
    this.#storageKey = recoverableAgentSessionStorageKey(projectId, sessionId);
    this.#idempotency = new BrowserAgentIdempotencyStore(storage, projectId);
    const loaded = loadState(storage.getItem(this.#storageKey), projectId, sessionId);
    if (loaded !== undefined) {
      this.#state = loaded;
    } else {
      this.#state = {
        version: RECOVERABLE_AGENT_SESSION_VERSION,
        projectId,
        sessionId,
        revision: 0,
        activeAgent: { ...initialAgent },
        handoffHistory: [],
        conversation: [],
        runs: {},
      };
      this.#persist();
    }
  }

  get state(): RecoverableAgentSessionState {
    return this.#state;
  }

  get idempotency(): BrowserAgentIdempotencyStore {
    return this.#idempotency;
  }

  /** Starts a recoverable run and persists the user request immediately. */
  startRun(input: {
    readonly runId: string;
    readonly prompt: string;
    readonly baseRevision: string;
    readonly steps: readonly RecoverablePlannedStep[];
    readonly maxRetries?: number;
    readonly idempotencyKey?: string;
    readonly at?: string;
  }): RecoverableRunRecord {
    const existing = this.#state.runs[input.runId];
    if (existing !== undefined) return existing;

    const at = input.at ?? new Date().toISOString();
    const runIdempotencyKey = input.idempotencyKey ?? `run:${this.#state.sessionId}:${input.runId}`;
    const steps: RecoverableStepRecord[] = input.steps.map((step) => ({
      stepId: step.stepId,
      label: step.label,
      idempotencyKey: step.idempotencyKey ?? `${runIdempotencyKey}:apply:${step.stepId}`,
      dispatchKey: step.dispatchKey ?? `${runIdempotencyKey}:dispatch:${step.stepId}`,
      status: 'pending',
      dispatched: false,
    }));

    const userMsg: RecoverableConversationMessage = {
      id: `msg-user-${input.runId}`,
      role: 'user',
      body: input.prompt,
      createdAt: at,
      agentId: this.#state.activeAgent.agentId,
      modelId: this.#state.activeAgent.modelId,
      runId: input.runId,
    };

    const run: RecoverableRunRecord = {
      runId: input.runId,
      prompt: input.prompt,
      idempotencyKey: runIdempotencyKey,
      baseRevision: input.baseRevision,
      agentId: this.#state.activeAgent.agentId,
      modelId: this.#state.activeAgent.modelId,
      status: 'running',
      steps,
      streamChunks: [],
      partialOutput: '',
      partial: false,
      interrupted: false,
      lastStreamSeq: 0,
      retryCount: 0,
      maxRetries: input.maxRetries ?? 2,
      stageTelemetry: [],
    };

    this.#state = {
      ...this.#state,
      revision: this.#state.revision + 1,
      conversation: [...this.#state.conversation, userMsg],
      runs: { ...this.#state.runs, [input.runId]: run },
    };
    this.#persist();
    return run;
  }

  /** Appends a streamed assistant chunk and checkpoints partial output durably. */
  appendStreamChunk(runId: string, text: string, at: string = new Date().toISOString()): void {
    const run = this.#requireRun(runId);
    if (run.terminalRecord !== undefined) return;
    const seq = run.lastStreamSeq + 1;
    const nextChunks = [...run.streamChunks, { seq, text, at }];
    const partialOutput = `${run.partialOutput}${text}`;
    const assistantMsgId = `msg-assistant-${runId}`;
    const hasAssistant = this.#state.conversation.some((msg) => msg.id === assistantMsgId);
    const updatedAssistant: RecoverableConversationMessage = {
      id: assistantMsgId,
      role: 'assistant',
      body: partialOutput,
      createdAt: at,
      agentId: this.#state.activeAgent.agentId,
      modelId: this.#state.activeAgent.modelId,
      runId,
      partial: true,
      interrupted: false,
      streamSeq: seq,
    };
    const conversation = hasAssistant
      ? this.#state.conversation.map((msg) => (msg.id === assistantMsgId ? updatedAssistant : msg))
      : [...this.#state.conversation, updatedAssistant];

    this.#updateRun(
      runId,
      {
        ...run,
        streamChunks: nextChunks,
        partialOutput,
        partial: true,
        lastStreamSeq: seq,
        stageTelemetry: [
          ...run.stageTelemetry,
          {
            stage: 'stream',
            status: 'ok',
            attempt: run.retryCount + 1,
            message: `Streamed chunk seq ${seq}.`,
            at,
          },
        ],
      },
      conversation,
    );
  }

  /** Marks an active run interrupted (stop/disconnect/restart) without losing receipts or partial text. */
  interruptRun(
    runId: string,
    reason = 'Stream stopped or disconnected; ready to resume.',
    at: string = new Date().toISOString(),
    extraSecrets: readonly string[] = [],
    secretStore?: SecretStore,
  ): RecoverableRunRecord {
    const run = this.#requireRun(runId);
    if (run.terminalRecord !== undefined) return run;
    const safeReason = sanitizeAgentDiagnostic(reason, extraSecrets, secretStore);
    const assistantMsgId = `msg-assistant-${runId}`;
    const conversation = this.#state.conversation.map((msg) =>
      msg.id === assistantMsgId ? { ...msg, partial: true, interrupted: true } : msg,
    );
    const updated: RecoverableRunRecord = {
      ...run,
      status: 'interrupted',
      partial: true,
      interrupted: true,
      stageTelemetry: [
        ...run.stageTelemetry,
        {
          stage: 'stream',
          status: 'interrupted',
          attempt: run.retryCount + 1,
          diagnosticCode: 'INTERRUPTED',
          message: safeReason,
          at,
        },
      ],
    };
    this.#updateRun(runId, updated, conversation);
    return updated;
  }

  /** Switches active external/internal agent while preserving saved prompt, conversation, and committed steps. */
  handoffToAgent(input: {
    readonly toAgent: ActiveExternalOrInternalAgent;
    readonly runId?: string;
    readonly reason?: string;
    readonly at?: string;
  }): RecoverableAgentSessionState {
    const at = input.at ?? new Date().toISOString();
    const from = this.#state.activeAgent;
    const targetRun = input.runId !== undefined ? this.#state.runs[input.runId] : undefined;
    const preservedStepIds =
      targetRun === undefined
        ? []
        : targetRun.steps.filter((s) => s.status === 'committed').map((s) => s.stepId);

    const record: AgentHandoffRecord = {
      fromAgentId: from.agentId,
      toAgentId: input.toAgent.agentId,
      fromModelId: from.modelId,
      toModelId: input.toAgent.modelId,
      handedOffAt: at,
      reason: input.reason ?? 'User switched agent mid-session',
      preservedStepIds,
    };

    const nextRuns = { ...this.#state.runs };
    if (targetRun !== undefined && targetRun.terminalRecord === undefined) {
      nextRuns[targetRun.runId] = {
        ...targetRun,
        agentId: input.toAgent.agentId,
        modelId: input.toAgent.modelId,
        stageTelemetry: [
          ...targetRun.stageTelemetry,
          {
            stage: 'handoff',
            status: 'ok',
            attempt: targetRun.retryCount + 1,
            message: `Handed off from ${from.agentId} (${from.modelId}) to ${input.toAgent.agentId} (${input.toAgent.modelId}); preserved steps: [${preservedStepIds.join(', ')}].`,
            at,
          },
        ],
      };
    }

    this.#state = {
      ...this.#state,
      revision: this.#state.revision + 1,
      activeAgent: { ...input.toAgent },
      handoffHistory: [...this.#state.handoffHistory, record],
      runs: nextRuns,
    };
    this.#persist();
    return this.#state;
  }

  /** Cancels a run and records strictly one terminal record (`cancelled`). */
  cancelRun(
    runId: string,
    reason = 'Run cancelled by user.',
    options: Pick<
      ExecuteRecoverableRunOptions,
      'extraSecrets' | 'secretStore' | 'now' | 'currentRevision'
    > = {},
  ): RecoverableRunRecord {
    const run = this.#requireRun(runId);
    if (run.terminalRecord !== undefined) return run;
    const at = options.now?.() ?? new Date().toISOString();
    const safeReason = sanitizeAgentDiagnostic(reason, options.extraSecrets, options.secretStore);
    return this.#finalizeRunOnce(runId, {
      outcome: 'cancelled',
      classification: 'cancelled',
      at,
      finalRevision: options.currentRevision?.() ?? run.baseRevision,
      summary: safeReason,
      stageLog: {
        stage: 'cancel',
        status: 'cancelled',
        attempt: run.retryCount + 1,
        classification: 'cancelled',
        diagnosticCode: 'CANCELLED',
        message: safeReason,
        at,
      },
    });
  }

  /**
   * Executes or resumes a run. Skips any already-committed or already-dispatched
   * steps via idempotency keys, retries transient failures up to `maxRetries`,
   * redacts secrets in stage logs, and records strictly one terminal record.
   */
  async executeOrResumeRun(
    runId: string,
    executor: RecoverableStepExecutor,
    options: ExecuteRecoverableRunOptions = {},
  ): Promise<ExecuteRecoverableRunResult> {
    const now = options.now ?? (() => new Date().toISOString());
    let run = this.#requireRun(runId);
    if (run.terminalRecord !== undefined) {
      return {
        runId,
        status: run.status,
        executedStepIds: [],
        skippedIdempotentStepIds: run.steps
          .filter((s) => s.status === 'committed')
          .map((s) => s.stepId),
        retryCount: run.retryCount,
        partial: run.partial,
        interrupted: run.interrupted,
        terminalRecord: run.terminalRecord,
      };
    }

    if (run.status === 'interrupted') {
      run = this.#updateRun(runId, { ...run, status: 'running', interrupted: false });
    }

    const executedStepIds: string[] = [];
    const skippedIdempotentStepIds: string[] = [];

    for (const step of run.steps) {
      run = this.#requireRun(runId);
      if (run.terminalRecord !== undefined) break;

      if (step.status === 'committed' || this.#idempotency.hasExecuted(step.idempotencyKey)) {
        skippedIdempotentStepIds.push(step.stepId);
        run = this.#appendStageLog(runId, {
          stage: 'apply',
          status: 'skipped-idempotent',
          attempt: run.retryCount + 1,
          message: `Skipped already-committed step '${step.stepId}' via idempotency key.`,
          at: now(),
        });
        continue;
      }

      const stepResult = await this.#executeSingleStep(runId, step, executor, options, now);
      if (stepResult.kind === 'committed') {
        executedStepIds.push(step.stepId);
        continue;
      }
      if (stepResult.kind === 'interrupted') {
        const latest = this.#requireRun(runId);
        return {
          runId,
          status: latest.status,
          executedStepIds,
          skippedIdempotentStepIds,
          retryCount: latest.retryCount,
          partial: latest.partial,
          interrupted: latest.interrupted,
        };
      }
      if (stepResult.kind === 'cancelled') {
        const latest = this.cancelRun(runId, stepResult.reason, options);
        return {
          runId,
          status: latest.status,
          executedStepIds,
          skippedIdempotentStepIds,
          retryCount: latest.retryCount,
          partial: latest.partial,
          interrupted: latest.interrupted,
          ...(latest.terminalRecord === undefined ? {} : { terminalRecord: latest.terminalRecord }),
        };
      }
      const failed = this.#finalizeRunOnce(runId, {
        outcome: 'failed',
        classification: stepResult.classification,
        at: now(),
        finalRevision: options.currentRevision?.() ?? run.baseRevision,
        summary: stepResult.reason,
        stageLog: {
          stage: 'finalize',
          status: 'failed',
          attempt: this.#requireRun(runId).retryCount + 1,
          classification: stepResult.classification,
          diagnosticCode: stepResult.code,
          message: stepResult.reason,
          at: now(),
        },
      });
      return {
        runId,
        status: failed.status,
        executedStepIds,
        skippedIdempotentStepIds,
        retryCount: failed.retryCount,
        partial: failed.partial,
        interrupted: failed.interrupted,
        ...(failed.terminalRecord === undefined ? {} : { terminalRecord: failed.terminalRecord }),
      };
    }

    const completedRun = this.#finalizeRunOnce(runId, {
      outcome: 'completed',
      at: now(),
      finalRevision: options.currentRevision?.() ?? this.#requireRun(runId).baseRevision,
      summary: `Completed ${this.#requireRun(runId).steps.length} step(s) cleanly.`,
      stageLog: {
        stage: 'finalize',
        status: 'ok',
        attempt: this.#requireRun(runId).retryCount + 1,
        message: 'Run completed with single terminal record.',
        at: now(),
      },
    });
    return {
      runId,
      status: completedRun.status,
      executedStepIds,
      skippedIdempotentStepIds,
      retryCount: completedRun.retryCount,
      partial: completedRun.partial,
      interrupted: completedRun.interrupted,
      ...(completedRun.terminalRecord === undefined
        ? {}
        : { terminalRecord: completedRun.terminalRecord }),
    };
  }

  async #executeSingleStep(
    runId: string,
    initialStep: RecoverableStepRecord,
    executor: RecoverableStepExecutor,
    options: ExecuteRecoverableRunOptions,
    now: () => string,
  ): Promise<
    | { readonly kind: 'committed' }
    | { readonly kind: 'interrupted'; readonly reason: string }
    | { readonly kind: 'cancelled'; readonly reason: string }
    | {
        readonly kind: 'failed';
        readonly classification: RecoverableFailureClassification;
        readonly code: string;
        readonly reason: string;
      }
  > {
    let step = initialStep;
    let stepAttempts = 0;

    while (true) {
      const currentRun = this.#requireRun(runId);
      if (options.signal?.aborted === true) {
        if (options.interruptOnDisconnect === true) {
          this.interruptRun(
            runId,
            'Run interrupted mid-stream; partial output preserved.',
            now(),
            options.extraSecrets,
            options.secretStore,
          );
          return { kind: 'interrupted', reason: 'Run interrupted mid-stream.' };
        }
        return { kind: 'cancelled', reason: 'Run cancelled mid-stream.' };
      }

      stepAttempts += 1;
      try {
        let dispatchOutput = step.dispatchOutput;
        const alreadyDispatched =
          step.dispatched || this.#idempotency.hasExecuted(step.dispatchKey);

        if (!alreadyDispatched) {
          dispatchOutput = await executor.dispatchStep(step, {
            agent: this.#state.activeAgent,
            attempt: stepAttempts,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            emitStreamChunk: (chunk) => this.appendStreamChunk(runId, chunk, now()),
          });
          this.#idempotency.recordExecution(step.dispatchKey, runId, step.stepId, {
            success: true,
          });
          step = { ...step, dispatched: true, dispatchOutput };
          this.#replaceStep(runId, step);
        }

        const applied = await executor.applyStep(step, dispatchOutput, {
          agent: this.#state.activeAgent,
        });
        this.#idempotency.recordExecution(step.idempotencyKey, runId, step.stepId, {
          success: true,
        });
        step = {
          ...step,
          status: 'committed',
          receiptExecutionId: applied.executionId,
        };
        this.#replaceStep(runId, step);
        this.#appendStageLog(runId, {
          stage: 'apply',
          status: 'ok',
          attempt: currentRun.retryCount + 1,
          message: `Committed step '${step.stepId}' (${applied.executionId}).`,
          at: now(),
        });
        return { kind: 'committed' };
      } catch (error) {
        const classified = classifyRecoverableFailure(error, options.signal);
        const safeMessage = sanitizeAgentDiagnostic(
          classified.message,
          options.extraSecrets,
          options.secretStore,
        );

        if (classified.classification === 'cancelled') {
          if (options.interruptOnDisconnect === true) {
            this.interruptRun(runId, safeMessage, now(), options.extraSecrets, options.secretStore);
            return { kind: 'interrupted', reason: safeMessage };
          }
          return { kind: 'cancelled', reason: safeMessage };
        }

        if (classified.isDisconnect && options.interruptOnDisconnect === true) {
          this.interruptRun(runId, safeMessage, now(), options.extraSecrets, options.secretStore);
          return { kind: 'interrupted', reason: safeMessage };
        }

        const latestRun = this.#requireRun(runId);
        if (
          classified.classification === 'transient' &&
          latestRun.retryCount < latestRun.maxRetries
        ) {
          const nextRetryCount = latestRun.retryCount + 1;
          this.#updateRun(runId, {
            ...latestRun,
            retryCount: nextRetryCount,
            failureClassification: 'transient',
            stageTelemetry: [
              ...latestRun.stageTelemetry,
              {
                stage: 'retry',
                status: 'retrying',
                attempt: nextRetryCount,
                classification: 'transient',
                diagnosticCode: classified.code,
                message: safeMessage,
                at: now(),
              },
            ],
          });
          continue;
        }

        step = { ...step, status: 'failed', error: safeMessage };
        this.#replaceStep(runId, step);
        this.#updateRun(runId, {
          ...this.#requireRun(runId),
          failureClassification: classified.classification,
        });
        return {
          kind: 'failed',
          classification: classified.classification,
          code: classified.code,
          reason: safeMessage,
        };
      }
    }
  }

  #finalizeRunOnce(
    runId: string,
    input: {
      readonly outcome: 'completed' | 'failed' | 'cancelled';
      readonly classification?: RecoverableFailureClassification;
      readonly at: string;
      readonly finalRevision: string;
      readonly summary: string;
      readonly stageLog: SanitizedStageLog;
    },
  ): RecoverableRunRecord {
    const run = this.#requireRun(runId);
    // Write-once terminal guard: a run can never emit a second terminal record.
    if (run.terminalRecord !== undefined) return run;

    const committedStepIds = run.steps
      .filter((step) => step.status === 'committed')
      .map((step) => step.stepId);
    const terminalRecord: SingleTerminalRecord = Object.freeze({
      runId,
      outcome: input.outcome,
      ...(input.classification === undefined ? {} : { classification: input.classification }),
      retryCount: run.retryCount,
      committedStepIds,
      finalRevision: input.finalRevision,
      finalizedAt: input.at,
      redactedSummary: input.summary,
    });

    const assistantMsgId = `msg-assistant-${runId}`;
    const conversation = this.#state.conversation.map((msg) =>
      msg.id === assistantMsgId && input.outcome === 'completed'
        ? { ...msg, partial: false, interrupted: false }
        : msg.id === assistantMsgId
          ? { ...msg, partial: true, interrupted: input.outcome === 'cancelled' }
          : msg,
    );

    const updated: RecoverableRunRecord = {
      ...run,
      status: input.outcome,
      partial: input.outcome !== 'completed' && run.partialOutput.length > 0,
      interrupted: false,
      ...(input.classification === undefined
        ? {}
        : { failureClassification: input.classification }),
      stageTelemetry: [...run.stageTelemetry, input.stageLog],
      terminalRecord,
    };
    this.#updateRun(runId, updated, conversation);
    return updated;
  }

  #replaceStep(runId: string, nextStep: RecoverableStepRecord): void {
    const run = this.#requireRun(runId);
    this.#updateRun(runId, {
      ...run,
      steps: run.steps.map((item) => (item.stepId === nextStep.stepId ? nextStep : item)),
    });
  }

  #appendStageLog(runId: string, log: SanitizedStageLog): RecoverableRunRecord {
    const run = this.#requireRun(runId);
    return this.#updateRun(runId, {
      ...run,
      stageTelemetry: [...run.stageTelemetry, log],
    });
  }

  #updateRun(
    runId: string,
    nextRun: RecoverableRunRecord,
    nextConversation: readonly RecoverableConversationMessage[] = this.#state.conversation,
  ): RecoverableRunRecord {
    this.#state = {
      ...this.#state,
      revision: this.#state.revision + 1,
      conversation: nextConversation,
      runs: { ...this.#state.runs, [runId]: nextRun },
    };
    this.#persist();
    return nextRun;
  }

  #requireRun(runId: string): RecoverableRunRecord {
    const run = this.#state.runs[runId];
    if (run === undefined) {
      throw new Error(`RECOVERABLE_RUN_NOT_FOUND: ${runId}`);
    }
    return run;
  }

  #persist(): void {
    this.#storage.setItem(this.#storageKey, JSON.stringify(this.#state));
  }
}

function loadState(
  raw: string | null,
  projectId: string,
  sessionId: string,
): RecoverableAgentSessionState | undefined {
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<RecoverableAgentSessionState>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.version !== RECOVERABLE_AGENT_SESSION_VERSION ||
      parsed.projectId !== projectId ||
      parsed.sessionId !== sessionId ||
      typeof parsed.revision !== 'number' ||
      typeof parsed.activeAgent !== 'object' ||
      parsed.activeAgent === null ||
      !Array.isArray(parsed.handoffHistory) ||
      !Array.isArray(parsed.conversation) ||
      typeof parsed.runs !== 'object' ||
      parsed.runs === null
    ) {
      return undefined;
    }
    return parsed as RecoverableAgentSessionState;
  } catch {
    return undefined;
  }
}
