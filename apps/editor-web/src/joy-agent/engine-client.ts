import type { JoyCodeOperationKind } from '@joy-media/agent-tools';
import { resolveJoyAgentPolicy } from '@joy-media/joy-agent-engine';
import {
  desktopWorkhorseCapability,
  isDesktopHost,
  requestAgentCompletion,
  requestAgentCompletionStream,
  testDesktopWorkhorseCapability,
} from '../desktop-client.js';
import {
  normalizeBaseUrl,
  parseAgentReasoningEffort,
  parseAgentSlotId,
} from '@joy-media/provider-sdk';
import type { JoyCodeStreamEvent, JoyCodeStreamIdentity } from '@joy-media/joy-agent-engine';
import {
  ProviderCallError,
  type AgentCancelAcknowledgement,
  type ProviderCall,
} from './provider-call.js';
import {
  createHostRpcHost,
  type HostRpcHost,
  type HostRpcMethods,
  type HostRpcRun,
} from './host-rpc.js';
import {
  isJoyAgentProviderId,
  isSupportedProvider,
  isWorkerToMainMessage,
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionConfig,
  type ByokSessionStatus,
  type ProviderCallResult,
  type WorkerToMainMessage,
  type JoyAgentMediaCapabilityReport,
  type JoyAgentRunRequest,
  type JoyAgentSafeEvent,
  CONNECTION_TEST_CALLS,
  PROVIDER_CONNECTION_CALL_TIMEOUT_MS,
} from './protocol.js';
import type { JoyAgentHostToolName } from './host-tool-contract.js';
import type { ObservationTransferEvidenceResolver } from './observation-transfer-service.js';
import {
  createPrivateObservationPortBind,
  isPrivateObservationWorkerToMainMessage,
  type PrivateObservationAuthority,
  type PrivateObservationEvidence,
  type PrivateObservationRange,
  type PrivateObservationTransferResult,
  type PrivateObservationWorkerToMainMessage,
} from './observation-transfer-port-protocol.js';

const RELOAD_RECONNECT_MESSAGE =
  'JOY Agent Engine updated. Reconnect the model and reload this page.';
// The outer watchdog for a reply from the Worker. It outlasts the Worker's own deadlines, so a bounded
// provider timeout reaches the Worker's safe `test-result` rather than racing this watchdog.
const STATUS_TIMEOUT_MS = 20_000;
// A connection test is up to three provider calls, each with its own deadline in the Worker. Its
// watchdog outlasts all three, so a valid slow probe is not reported as a protocol mismatch.
const CONNECTION_TEST_TIMEOUT_MS =
  CONNECTION_TEST_CALLS * PROVIDER_CONNECTION_CALL_TIMEOUT_MS + 15_000;

export interface JoyAgentRunHost {
  /** Main-thread-only methods; this object is never posted to the Worker. */
  readonly methods: HostRpcMethods;
  /**
   * Optional closed provider catalog derived from these host methods. The
   * client, rather than a UI-originated run request, owns forwarding it to the
   * Worker so a model is never advertised a method absent from its host.
   */
  readonly allowedToolNames?: readonly JoyAgentHostToolName[];
  /**
   * Optional authoritative operation-kind scope owned by the main-thread host.
   * When set, the Worker filters both its prompt catalog and `validate_proposal`
   * schema to this exact subset, matching main-thread staging enforcement.
   */
  readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
  /** Revoke any staged preview when the epoch is cancelled or abandoned. */
  readonly onCancelled?: () => void;
}

/**
 * Truthful cancellation receipt separating local request receipt, registry match,
 * local abort dispatch, and acknowledgement timing (6A-05).
 */
export interface JoyAgentCancelAcknowledgement {
  readonly version: 1;
  readonly runId: string;
  readonly match: 'active' | 'settled' | 'unknown';
  readonly abortDispatched: boolean;
  readonly requestedAtMs: number;
  readonly acknowledgedAtMs: number;
}

/**
 * Main-thread lifecycle observer. It is deliberately separate from Host RPC so
 * plan-only tasks have the same terminal cleanup guarantees as tool-loop runs.
 */
export interface JoyAgentRunLifecycleHooks {
  /**
   * Clear only the exact project-owned lifecycle when the BYOK session is
   * intentionally cleared or reconfigured. This is display/lifecycle cleanup
   * only; it never grants editor authority.
   */
  readonly onConnectionCleared?: () => void;
  /** Receives the versioned cancellation acknowledgement for this run (6A-05). */
  readonly onCancelAck?: (ack: JoyAgentCancelAcknowledgement) => void;
  readonly stream?: {
    readonly projectId: string;
    readonly sessionId: string;
    readonly onBatch: (events: readonly JoyCodeStreamEvent[]) => void;
  };
}

/**
 * The main thread owns this outer scope. Exposing it with the iterator lets a
 * project lifecycle controller fence the exact Worker epoch without trusting
 * an event to establish authority after the fact.
 */
export interface JoyAgentRunIterator extends AsyncIterableIterator<JoyAgentSafeEvent> {
  readonly run: HostRpcRun;
}

/**
 * Main-thread-only registration for evidence that was created by a live tool
 * run. It carries no media bytes, endpoint, or credential. The Worker issues
 * the opaque lease only while it can verify the exact run epoch.
 */
export interface JoyAgentObservationReviewLeaseRequest {
  readonly authority: PrivateObservationAuthority;
  readonly manifestId: string;
  readonly range: PrivateObservationRange;
  readonly evidenceIds: readonly string[];
  readonly expiresAtMs: number;
}

/** Opaque, Worker-created lease; never render or persist it. */
export interface JoyAgentObservationReviewLease {
  readonly leaseId: string;
  readonly expiresAtMs: number;
}

/**
 * Private explicit-review request. `evidenceResolver` remains in a closure on
 * the main thread; its bytes cross only the dedicated MessagePort on a Worker
 * `need-evidence` packet. No key/base URL is accepted by this API.
 */
export interface JoyAgentApprovedImageObservationRequest {
  readonly leaseId: string;
  readonly authority: PrivateObservationAuthority;
  readonly range: PrivateObservationRange;
  readonly evidenceIds: readonly string[];
  readonly maxBytes: number;
  readonly expiresAtMs: number;
  readonly prompt: string;
  readonly evidenceResolver: ObservationTransferEvidenceResolver;
  readonly signal?: AbortSignal;
}

export interface JoyAgentEngineClient {
  configure(config: ByokSessionConfig): Promise<ByokSessionStatus>;
  testConnection(): Promise<ByokSessionStatus>;
  /**
   * Explicit-only, session-scoped synthetic media probe. Calling configure,
   * testConnection, startRun, clear, or dispose never triggers it implicitly.
   */
  probeMediaCapabilities(): Promise<JoyAgentMediaCapabilityReport>;
  startRun(
    request: Omit<JoyAgentRunRequest, 'runEpoch'>,
    host?: JoyAgentRunHost,
    lifecycleHooks?: JoyAgentRunLifecycleHooks,
  ): JoyAgentRunIterator;
  cancel(runId: string): Promise<void>;
  /** Cancels a run and returns the truthful versioned registry acknowledgement (6A-05). */
  cancelWithAck?(runId: string): Promise<JoyAgentCancelAcknowledgement>;
  clear(): void;
  dispose(): void;
  getStatus(): ByokSessionStatus | undefined;
  /** Profile identity only; credentials remain in the desktop broker. */
  getConfiguredProfileId?(): string | undefined;
  /** Undefined until this exact configured session is explicitly probed. */
  getMediaCapabilities(): JoyAgentMediaCapabilityReport | undefined;
  /**
   * Registers a short-lived, private review lease while the source Worker run
   * is still live. It does not call a provider or resolve any owner media.
   */
  registerObservationReviewLease(
    input: JoyAgentObservationReviewLeaseRequest,
  ): Promise<JoyAgentObservationReviewLease | undefined>;
  /**
   * Explicit human-review path only. Evidence uses a private MessagePort; the
   * Worker owns the configured endpoint/key and returns redacted analysis.
   */
  sendApprovedImageObservation(
    input: JoyAgentApprovedImageObservationRequest,
  ): Promise<PrivateObservationTransferResult>;
}

type Pending = {
  readonly resolve: (value: ByokSessionStatus) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type PendingMediaProbe = {
  readonly requestId: string;
  readonly resolve: (value: JoyAgentMediaCapabilityReport) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type PendingObservationLease = {
  readonly requestId: string;
  readonly resolve: (value: JoyAgentObservationReviewLease | undefined) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type PendingObservationTransfer = {
  readonly transferId: string;
  readonly sessionEpoch: number;
  readonly request: JoyAgentApprovedImageObservationRequest;
  readonly controller: AbortController;
  readonly resolve: (value: PrivateObservationTransferResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly unlinkAbort: () => void;
};

type RunWaiter = {
  readonly resolve: (value: IteratorResult<JoyAgentSafeEvent>) => void;
  readonly reject: (error: Error) => void;
};

interface RunQueue {
  readonly run: HostRpcRun;
  /** Frozen provider/model/slot/effort binding captured when the run started (6A-08). */
  readonly boundSession?: ByokSessionConfig | undefined;
  readonly events: JoyAgentSafeEvent[];
  readonly waiters: RunWaiter[];
  host?: HostRpcHost;
  onCancelled?: () => void;
  onConnectionCleared?: () => void;
  onCancelAck?: (ack: JoyAgentCancelAcknowledgement) => void;
  stream?: NonNullable<JoyAgentRunLifecycleHooks['stream']>;
  streamCall?: AbortController;
  activeCall?: AbortController;
  cancelRequestedAtMs?: number;
  resolveCancelAck?: ((ack: JoyAgentCancelAcknowledgement) => void) | undefined;
  cancelAckPromise?: Promise<JoyAgentCancelAcknowledgement>;
  done: boolean;
  lastSeq: number;
  keepHostUntilCancel: boolean;
  hostDisposed: boolean;
  error?: Error;
}

/** Run IDs cannot contain `:`, making this a stable outer-epoch queue key. */
function runQueueKey(run: HostRpcRun): string {
  return `${run.runId}:${run.epoch}`;
}

function isStructuredRun(request: Omit<JoyAgentRunRequest, 'runEpoch'>): boolean {
  return request.mode !== 'plan-only' && request.taskKind !== 'creative-brief';
}

function samePrivateAuthority(
  left: PrivateObservationAuthority,
  right: PrivateObservationAuthority,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.revision === right.revision &&
    left.run.runId === right.run.runId &&
    left.run.epoch === right.run.epoch &&
    left.modelId === right.modelId &&
    left.promptPolicyDigest === right.promptPolicyDigest
  );
}

function samePrivateRange(left: PrivateObservationRange, right: PrivateObservationRange): boolean {
  return (
    left.domain === right.domain && left.startUs === right.startUs && left.endUs === right.endUs
  );
}

function samePrivateIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * The single production Worker client. Structured runs get a per-run host RPC
 * endpoint; no editor object, writer, storage surface, or credential crosses
 * this boundary. Epochs are minted here rather than trusted from callers.
 */
/**
 * Checks a connection before it is posted to the Worker. It keeps the saved profile and the URL the
 * user saw; no key is part of it (PLAN-v4 §6b).
 */
/**
 * True for an error a connection check rejects with when the provider's usage limit was reached. The Worker's
 * error code travels on the error (see the `error` message handler), so the caller need not parse its text.
 */
export function isUsageLimitRejection(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { code?: unknown }).code === 'JOY_AGENT_RATE_LIMITED'
  );
}

export function normalizeSessionConfig(
  input: Readonly<Partial<ByokSessionConfig>>,
): ByokSessionConfig {
  const provider = input.provider;
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  const profileId = typeof input.profileId === 'string' ? input.profileId.trim() : '';
  const providerId =
    input.providerId !== undefined && isJoyAgentProviderId(input.providerId)
      ? input.providerId
      : undefined;
  const profileName =
    typeof input.profileName === 'string' &&
    input.profileName.trim().length > 0 &&
    input.profileName.trim().length <= 128
      ? input.profileName.trim()
      : undefined;
  const reasoningEffort = parseAgentReasoningEffort(input.reasoningEffort);
  const contextLength =
    typeof input.contextLength === 'number' &&
    Number.isSafeInteger(input.contextLength) &&
    input.contextLength >= 1 &&
    input.contextLength <= 4_000_000
      ? input.contextLength
      : undefined;
  const maxOutputTokens =
    typeof input.maxOutputTokens === 'number' &&
    Number.isSafeInteger(input.maxOutputTokens) &&
    input.maxOutputTokens >= 1 &&
    input.maxOutputTokens <= 131_072
      ? input.maxOutputTokens
      : undefined;
  if (
    !isSupportedProvider(provider) ||
    baseUrl.length === 0 ||
    baseUrl.length > 2_048 ||
    modelId.length === 0 ||
    modelId.length > 256 ||
    profileId.length === 0
  )
    throw new Error('Invalid model connection');
  return Object.freeze({
    provider,
    baseUrl,
    modelId,
    profileId,
    ...(providerId === undefined ? {} : { providerId }),
    ...(profileName === undefined ? {} : { profileName }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

// Desktop broker decides streaming vs buffered per adapter and response MIME type (6A-04).
// All endpoint and credential-binding checks run in the broker on every call.
function supportsDesktopStream(session: ByokSessionConfig | undefined): boolean {
  if (!session) return false;
  try {
    const url = new URL(session.baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  } catch {
    return false;
  }
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  return (
    typeof bridge?.onAgentStreamV1 === 'function' &&
    Array.isArray(bridge.channels) &&
    bridge.channels.includes('desktop.agent.stream-v1.start') &&
    bridge.channels.includes('desktop.agent.stream-v1.cancel')
  );
}

/** Runs one provider call and answers the Worker with its reply text or the broker's code. */
async function answerProviderRequest(
  worker: Worker,
  request: Extract<WorkerToMainMessage, { readonly type: 'provider-request' }>,
  providerCall: ProviderCall,
  expected: ByokSessionConfig | undefined,
  signal: AbortSignal,
  onCancelAck?: (ack: AgentCancelAcknowledgement) => void,
): Promise<void> {
  let result: ProviderCallResult;
  if (!matchesSession(request, expected)) {
    // The Worker may name only the profile, URL and model this session was configured with.
    result = {
      ok: false,
      code: 'REQUEST_INVALID',
      message: 'The provider request does not match the configured session.',
    };
  } else {
    try {
      const text = await providerCall({
        profileId: request.profileId,
        baseUrl: request.baseUrl,
        modelId: request.modelId,
        body: request.body,
        signal,
        ...(onCancelAck === undefined ? {} : { onCancelAck }),
        ...(expected?.slot === undefined ? {} : { slot: expected.slot }),
      });
      result = { ok: true, text };
    } catch (error) {
      result = {
        ok: false,
        code: error instanceof ProviderCallError ? error.code : 'NETWORK_ERROR',
        message: error instanceof Error ? error.message : 'The provider request failed',
      };
    }
  }
  // A call the Worker cancelled, or one whose worker was ended, gets no answer: nobody is waiting for it.
  if (signal.aborted) return;
  worker.postMessage({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    type: 'provider-response',
    requestId: request.requestId,
    result,
  });
}

/** True only for the profile, URL and model the main thread configured the session with. */
function matchesSession(
  request: Extract<WorkerToMainMessage, { readonly type: 'provider-request' }>,
  expected: ByokSessionConfig | undefined,
): boolean {
  return (
    expected !== undefined &&
    request.profileId === expected.profileId &&
    request.modelId === expected.modelId &&
    normalizeBaseUrl(request.baseUrl) === normalizeBaseUrl(expected.baseUrl)
  );
}

type SingleWorkerEngineClient = JoyAgentEngineClient & {
  configure(
    config: ByokSessionConfig,
    restoredCapability?: Exclude<ByokSessionStatus['capability'], 'untested'>,
  ): Promise<ByokSessionStatus>;
};

export function createSingleWorkerEngineClient(
  workerFactory?: () => Worker,
  providerCall: ProviderCall = requestAgentCompletion,
  clientOptions: { readonly maxRunWallTimeMs?: number; readonly abortGraceMs?: number } = {},
): SingleWorkerEngineClient {
  const watchdogGraceMs = 500;
  const abortGraceMs = clientOptions.abortGraceMs ?? 500;
  let worker: Worker | undefined;
  let generation = 0;
  let pageId: string | undefined;
  // Provider calls this client started and has not finished, by the Worker's request id. Ending the worker
  // ends them all, and a `provider-cancel` ends the one it names.
  const activeProviderCalls = new Map<string, AbortController>();
  const abortProviderCalls = (): void => {
    for (const call of activeProviderCalls.values()) call.abort();
    activeProviderCalls.clear();
  };
  const terminateWorker = (): void => {
    abortProviderCalls();
    worker?.terminate();
  };
  const runWatchdogs = new Map<
    string,
    {
      readonly wallTimer: ReturnType<typeof setTimeout>;
      stockTimer?: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingWorkerGraceTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearRunWatchdog = (queueKey: string): void => {
    const entry = runWatchdogs.get(queueKey);
    if (entry === undefined) return;
    clearTimeout(entry.wallTimer);
    if (entry.stockTimer !== undefined) clearTimeout(entry.stockTimer);
    runWatchdogs.delete(queueKey);
  };
  let configured = false;
  /** The session the main thread configured. A provider request must match it (PLAN-v4 §6a). */
  let activeSession: ByokSessionConfig | undefined;
  let latestStatus: ByokSessionStatus | undefined;
  let latestMediaCapabilities: JoyAgentMediaCapabilityReport | undefined;
  const pending = new Map<'configure' | 'test', Pending>();
  let pendingMediaProbe: PendingMediaProbe | undefined;
  let nextMediaProbeId = 0;
  let observationPort: MessagePort | undefined;
  let observationSessionEpoch: number | undefined;
  let nextObservationLeaseRequestId = 0;
  let nextObservationTransferId = 0;
  const pendingObservationLeases = new Map<string, PendingObservationLease>();
  const pendingObservationTransfers = new Map<string, PendingObservationTransfer>();
  const runQueues = new Map<string, RunQueue>();
  const activeQueueKeysByRunId = new Map<string, string>();
  const latestEpochByRunId = new Map<string, number>();

  const queueFor = (runId: string, runEpoch: number): RunQueue | undefined =>
    runQueues.get(`${runId}:${runEpoch}`);

  const removeQueue = (queue: RunQueue): void => {
    const key = runQueueKey(queue.run);
    runQueues.delete(key);
    if (activeQueueKeysByRunId.get(queue.run.runId) === key)
      activeQueueKeysByRunId.delete(queue.run.runId);
  };

  const disposeHost = (queue: RunQueue, cancelled: boolean): void => {
    if (queue.hostDisposed) return;
    queue.hostDisposed = true;
    if (cancelled) {
      try {
        queue.host?.cancelRun(queue.run);
      } catch {
        // Host cancellation is best effort; prepared authority still fences apply.
      }
      try {
        queue.onCancelled?.();
      } catch {
        // UI cleanup cannot create an alternate capability path.
      }
    }
    queue.host?.dispose();
  };

  const notifyConnectionCleared = (queue: RunQueue): void => {
    try {
      queue.onConnectionCleared?.();
    } catch {
      // App lifecycle display cleanup cannot create an alternate capability path.
    }
  };

  const finishQueue = (queue: RunQueue, options: { readonly cancelled: boolean }): void => {
    clearRunWatchdog(runQueueKey(queue.run));
    if (queue.done) return;
    queue.done = true;
    queue.streamCall?.abort();
    while (queue.waiters.length) queue.waiters.shift()!.resolve({ value: undefined, done: true });
    if (!queue.keepHostUntilCancel || options.cancelled) {
      disposeHost(queue, options.cancelled);
      removeQueue(queue);
    }
  };

  const failQueue = (queue: RunQueue, error: Error): void => {
    clearRunWatchdog(runQueueKey(queue.run));
    if (queue.done) return;
    queue.error = error;
    queue.done = true;
    queue.streamCall?.abort();
    while (queue.waiters.length) queue.waiters.shift()!.reject(error);
    disposeHost(queue, true);
    removeQueue(queue);
  };

  const settleObservationTransfer = (
    item: PendingObservationTransfer,
    result: PrivateObservationTransferResult,
  ): void => {
    if (pendingObservationTransfers.get(item.transferId) !== item) return;
    pendingObservationTransfers.delete(item.transferId);
    clearTimeout(item.timer);
    item.unlinkAbort();
    item.controller.abort();
    item.resolve(result);
  };

  const rejectObservationTransfer = (item: PendingObservationTransfer, error: Error): void => {
    if (pendingObservationTransfers.get(item.transferId) !== item) return;
    pendingObservationTransfers.delete(item.transferId);
    clearTimeout(item.timer);
    item.unlinkAbort();
    item.controller.abort();
    item.reject(error);
  };

  const closeObservationPort = (error?: Error): void => {
    const failure = error ?? new Error('JOY Agent connection cleared');
    for (const item of pendingObservationLeases.values()) {
      clearTimeout(item.timer);
      if (error === undefined) item.resolve(undefined);
      else item.reject(failure);
    }
    pendingObservationLeases.clear();
    for (const item of [...pendingObservationTransfers.values()]) {
      if (error === undefined) settleObservationTransfer(item, { ok: false, code: 'cancelled' });
      else rejectObservationTransfer(item, failure);
    }
    observationSessionEpoch = undefined;
    try {
      observationPort?.close();
    } catch {
      // No public transport fallback may replace a closed private port.
    }
    observationPort = undefined;
  };

  const cancelObservationTransfer = (item: PendingObservationTransfer): void => {
    if (pendingObservationTransfers.get(item.transferId) !== item) return;
    try {
      observationPort?.postMessage({
        type: 'cancel',
        transferId: item.transferId,
        sessionEpoch: item.sessionEpoch,
      });
    } catch {
      // Local cancellation below still revokes the resolver closure immediately.
    }
    settleObservationTransfer(item, { ok: false, code: 'cancelled' });
  };

  const replyWithPrivateEvidence = async (
    item: PendingObservationTransfer,
    message: Extract<PrivateObservationWorkerToMainMessage, { readonly type: 'need-evidence' }>,
  ): Promise<void> => {
    if (
      pendingObservationTransfers.get(item.transferId) !== item ||
      item.controller.signal.aborted ||
      item.sessionEpoch !== message.sessionEpoch ||
      !samePrivateAuthority(item.request.authority, message.authority) ||
      !samePrivateRange(item.request.range, message.range) ||
      !samePrivateIds(item.request.evidenceIds, message.evidenceIds) ||
      item.request.maxBytes !== message.maxBytes
    ) {
      cancelObservationTransfer(item);
      return;
    }
    let payloads: Awaited<ReturnType<ObservationTransferEvidenceResolver['resolve']>>;
    try {
      payloads = await item.request.evidenceResolver.resolve({
        authority: item.request.authority,
        range: item.request.range,
        evidenceIds: item.request.evidenceIds,
        allowedModalities: ['image'],
        signal: item.controller.signal,
      });
    } catch {
      cancelObservationTransfer(item);
      return;
    }
    if (
      pendingObservationTransfers.get(item.transferId) !== item ||
      item.controller.signal.aborted
    ) {
      cancelObservationTransfer(item);
      return;
    }
    const evidence: PrivateObservationEvidence[] = [];
    let totalBytes = 0;
    try {
      if (
        payloads === undefined ||
        payloads.length !== item.request.evidenceIds.length ||
        payloads.some(
          (payload, index) =>
            payload.modality !== 'image' || payload.evidenceId !== item.request.evidenceIds[index],
        )
      ) {
        throw new Error('invalid evidence');
      }
      for (const payload of payloads) {
        const copy = payload.data.slice();
        if (!(copy.buffer instanceof ArrayBuffer) || !payload.mimeType.startsWith('image/')) {
          throw new Error('invalid evidence');
        }
        totalBytes += copy.byteLength;
        if (copy.byteLength === 0 || totalBytes > item.request.maxBytes) {
          throw new Error('invalid evidence');
        }
        evidence.push({
          evidenceId: payload.evidenceId,
          mimeType: payload.mimeType,
          data: copy.buffer,
        });
      }
      const port = observationPort;
      if (port === undefined) throw new Error('missing private port');
      port.postMessage(
        {
          type: 'evidence',
          transferId: item.transferId,
          sessionEpoch: item.sessionEpoch,
          evidence,
        },
        evidence.map((payload) => payload.data),
      );
    } catch {
      for (const payload of evidence) {
        try {
          new Uint8Array(payload.data).fill(0);
        } catch {
          // A detached temporary buffer cannot be reused or rendered.
        }
      }
      cancelObservationTransfer(item);
    }
  };

  const receiveObservationPortMessage = (value: unknown): void => {
    if (!isPrivateObservationWorkerToMainMessage(value)) {
      closeObservationPort(
        new Error('JOY Agent private observation channel rejected invalid data'),
      );
      return;
    }
    if (value.type === 'session-ready') {
      observationSessionEpoch = value.sessionEpoch;
      return;
    }
    if (value.type === 'lease-registered' || value.type === 'lease-rejected') {
      const pendingLease = pendingObservationLeases.get(value.requestId);
      if (pendingLease === undefined) return;
      pendingObservationLeases.delete(value.requestId);
      clearTimeout(pendingLease.timer);
      if (
        observationSessionEpoch === undefined ||
        value.sessionEpoch !== observationSessionEpoch ||
        value.type === 'lease-rejected'
      ) {
        pendingLease.resolve(undefined);
        return;
      }
      pendingLease.resolve(
        Object.freeze({ leaseId: value.leaseId, expiresAtMs: value.expiresAtMs }),
      );
      return;
    }
    if (value.type === 'need-evidence') {
      const item = pendingObservationTransfers.get(value.transferId);
      if (item === undefined) return;
      void replyWithPrivateEvidence(item, value);
      return;
    }
    const item = pendingObservationTransfers.get(value.transferId);
    if (item === undefined || item.sessionEpoch !== value.sessionEpoch) return;
    settleObservationTransfer(item, value.result);
  };

  const bindObservationPort = (target: Worker, expectedGeneration: number): void => {
    if (typeof MessageChannel !== 'function') return;
    let channel: MessageChannel;
    try {
      channel = new MessageChannel();
      observationPort = channel.port1;
      observationPort.onmessage = (event: MessageEvent<unknown>) => {
        if (expectedGeneration !== generation || observationPort !== channel.port1) return;
        receiveObservationPortMessage(event.data);
      };
      observationPort.start();
      target.postMessage(createPrivateObservationPortBind(expectedGeneration + 1), [channel.port2]);
    } catch {
      try {
        observationPort?.close();
      } catch {
        // The private port remains unavailable; no public fallback exists.
      }
      observationPort = undefined;
    }
  };

  const failProtocolMismatch = (): void => {
    const error = new Error(RELOAD_RECONNECT_MESSAGE);
    closeObservationPort(error);
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    if (pendingMediaProbe !== undefined) {
      clearTimeout(pendingMediaProbe.timer);
      pendingMediaProbe.reject(error);
      pendingMediaProbe = undefined;
    }
    for (const queue of [...runQueues.values()]) failQueue(queue, error);
    generation += 1;
    terminateWorker();
    worker = undefined;
    configured = false;
    latestStatus = undefined;
    latestMediaCapabilities = undefined;
  };

  const ensureWorker = (): Worker => {
    if (worker !== undefined) return worker;
    worker =
      workerFactory?.() ??
      new Worker(new URL('./engine.worker.ts', import.meta.url), {
        type: 'module',
        name: 'joy-agent-engine',
      });
    const expectedGeneration = generation;
    const owner: Worker = worker;
    owner.onmessage = (event: MessageEvent<unknown>) => {
      if (expectedGeneration !== generation) return;
      if (!isWorkerToMainMessage(event.data)) {
        failProtocolMismatch();
        return;
      }
      const message = event.data;
      if (message.type === 'provider-cancel') {
        activeProviderCalls.get(message.requestId)?.abort();
        return;
      }
      if (message.type === 'provider-request') {
        // An id still in use is ignored: the call it names keeps running, and a second call cannot replace it.
        if (activeProviderCalls.has(message.requestId)) return;
        const scopedRun = message.run;
        const queue =
          scopedRun === undefined ? undefined : queueFor(scopedRun.runId, scopedRun.epoch);
        if (
          scopedRun !== undefined &&
          (queue === undefined || queue.done || queue.streamCall !== undefined)
        )
          return;
        const call = new AbortController();
        activeProviderCalls.set(message.requestId, call);
        if (queue !== undefined) queue.activeCall = call;
        const subscriber = queue?.stream;
        let runProviderCall = providerCall;
        if (
          queue !== undefined &&
          subscriber !== undefined &&
          providerCall === requestAgentCompletion
        ) {
          queue.streamCall = call;
          pageId ??= `page-${crypto.randomUUID()}`;
          const identity: Omit<JoyCodeStreamIdentity, 'requestId'> = {
            pageId,
            windowGeneration: `worker-${expectedGeneration}`,
            projectId: subscriber.projectId,
            sessionId: subscriber.sessionId,
            runId: queue.run.runId,
            attemptId: `epoch-${queue.run.epoch}.${message.requestId}`,
          };
          runProviderCall = (request) =>
            requestAgentCompletionStream(request, identity, (events) => {
              if (
                !call.signal.aborted &&
                generation === expectedGeneration &&
                queueFor(queue.run.runId, queue.run.epoch) === queue &&
                !queue.done
              )
                subscriber.onBatch(events);
            });
        }
        const expectedSession =
          queue !== undefined
            ? queue.boundSession === activeSession
              ? queue.boundSession
              : undefined
            : configured
              ? activeSession
              : undefined;
        const handleCancelAck =
          queue === undefined
            ? undefined
            : (rawAck: AgentCancelAcknowledgement): void => {
                const now = performance.now();
                const ack: JoyAgentCancelAcknowledgement = Object.freeze({
                  version: 1,
                  runId: queue.run.runId,
                  match: rawAck.match,
                  abortDispatched: rawAck.abortDispatched,
                  requestedAtMs: queue.cancelRequestedAtMs ?? now,
                  acknowledgedAtMs: now,
                });
                queue.resolveCancelAck?.(ack);
                queue.resolveCancelAck = undefined;
                try {
                  queue.onCancelAck?.(ack);
                } catch {
                  // Lifecycle observers cannot break cancellation settlement.
                }
              };
        void answerProviderRequest(
          owner,
          message,
          runProviderCall,
          expectedSession,
          call.signal,
          handleCancelAck,
        ).finally(() => {
          if (queue?.streamCall === call) delete queue.streamCall;
          if (queue?.activeCall === call) delete queue.activeCall;
          if (activeProviderCalls.get(message.requestId) === call) {
            activeProviderCalls.delete(message.requestId);
          }
        });
        return;
      }
      if (message.type === 'configured' || message.type === 'test-result') {
        const key = message.type === 'configured' ? 'configure' : 'test';
        const item = pending.get(key);
        if (item !== undefined) {
          pending.delete(key);
          clearTimeout(item.timer);
          latestStatus = message.status;
          item.resolve(message.status);
        }
        return;
      }
      if (message.type === 'media-capability-result') {
        const item = pendingMediaProbe;
        if (item === undefined || item.requestId !== message.requestId) return;
        pendingMediaProbe = undefined;
        clearTimeout(item.timer);
        latestMediaCapabilities = message.report;
        item.resolve(message.report);
        return;
      }
      if (message.type === 'host-rpc') {
        const nested = message.message;
        if (nested.type !== 'host-rpc-request' && nested.type !== 'host-rpc-cancel') return;
        const queue = queueFor(nested.runId, nested.runEpoch);
        if (
          queue === undefined ||
          queue.done ||
          queue.run.epoch !== nested.runEpoch ||
          queue.host === undefined
        )
          return;
        if (nested.type === 'host-rpc-cancel') queue.host.cancelRun(queue.run);
        else {
          if (nested.method === 'stock_search' || nested.method === 'stock_import') {
            const watchdog = runWatchdogs.get(runQueueKey(queue.run));
            if (watchdog?.stockTimer !== undefined) clearTimeout(watchdog.wallTimer);
          }
          queue.host.receive(nested);
        }
        return;
      }
      if (message.type === 'event') {
        const queue = queueFor(message.event.runId, message.event.runEpoch);
        if (
          queue === undefined ||
          queue.done ||
          queue.run.epoch !== message.event.runEpoch ||
          message.event.seq <= queue.lastSeq
        )
          return;
        queue.lastSeq = message.event.seq;
        if (message.event.proposal !== undefined) queue.keepHostUntilCancel = true;
        const terminal =
          message.event.phase === 'completed' ||
          message.event.phase === 'failed' ||
          message.event.phase === 'cancelled';
        const waiter = queue.waiters.shift();
        if (waiter !== undefined) waiter.resolve({ value: message.event, done: false });
        else queue.events.push(message.event);
        if (terminal) finishQueue(queue, { cancelled: message.event.phase !== 'completed' });
        return;
      }
      if (message.type === 'run-finished') {
        const queue = queueFor(message.runId, message.runEpoch);
        if (queue !== undefined) finishQueue(queue, { cancelled: false });
        return;
      }
      if (message.type === 'error') {
        if (message.code === 'JOY_AGENT_PROTOCOL_MISMATCH') {
          failProtocolMismatch();
          return;
        }
        if (pendingMediaProbe !== undefined && message.requestId === pendingMediaProbe.requestId) {
          const item = pendingMediaProbe;
          pendingMediaProbe = undefined;
          clearTimeout(item.timer);
          // Even a protocol-safe Worker error must not become a channel for a
          // provider body, endpoint, credential, prompt, or synthetic media.
          item.reject(new Error('Media capability probe unavailable'));
          return;
        }
        const key = message.requestId === 'test' ? 'test' : 'configure';
        const item = pending.get(key);
        if (item !== undefined) {
          pending.delete(key);
          clearTimeout(item.timer);
          // The code travels with the error, so a caller can tell a provider usage limit from a network failure.
          item.reject(Object.assign(new Error(message.message), { code: message.code }));
        }
        if (message.requestId !== undefined) {
          const activeQueueKey = activeQueueKeysByRunId.get(message.requestId);
          const queue = activeQueueKey === undefined ? undefined : runQueues.get(activeQueueKey);
          if (queue !== undefined) failQueue(queue, new Error(message.message));
        }
      }
    };
    worker.onerror = () => {
      const error = new Error('JOY Agent service failed');
      closeObservationPort(error);
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
      if (pendingMediaProbe !== undefined) {
        clearTimeout(pendingMediaProbe.timer);
        pendingMediaProbe.reject(error);
        pendingMediaProbe = undefined;
      }
      for (const queue of [...runQueues.values()]) failQueue(queue, error);
      generation += 1;
      terminateWorker();
      worker = undefined;
      configured = false;
      latestStatus = undefined;
      latestMediaCapabilities = undefined;
    };
    bindObservationPort(worker, expectedGeneration);
    return worker;
  };

  const requestStatus = (
    type: 'configure' | 'test',
    message: Record<string, unknown>,
  ): Promise<ByokSessionStatus> =>
    new Promise<ByokSessionStatus>((resolve, reject) => {
      const previous = pending.get(type);
      if (previous !== undefined) {
        clearTimeout(previous.timer);
        previous.reject(new Error('JOY Agent connection request was superseded'));
      }
      const timer = setTimeout(
        () => {
          const item = pending.get(type);
          if (item === undefined) return;
          pending.delete(type);
          item.reject(new Error(RELOAD_RECONNECT_MESSAGE));
          failProtocolMismatch();
        },
        type === 'test' ? CONNECTION_TEST_TIMEOUT_MS : STATUS_TIMEOUT_MS,
      );
      pending.set(type, { resolve, reject, timer });
      ensureWorker().postMessage({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type, ...message });
    });

  const requestMediaCapabilities = (): Promise<JoyAgentMediaCapabilityReport> =>
    new Promise<JoyAgentMediaCapabilityReport>((resolve, reject) => {
      if (pendingMediaProbe !== undefined) {
        reject(new Error('A media capability probe is already running'));
        return;
      }
      const requestId = `media-probe-${++nextMediaProbeId}`;
      const timer = setTimeout(() => {
        const item = pendingMediaProbe;
        if (item === undefined || item.requestId !== requestId) return;
        pendingMediaProbe = undefined;
        item.reject(new Error(RELOAD_RECONNECT_MESSAGE));
        failProtocolMismatch();
      }, STATUS_TIMEOUT_MS);
      pendingMediaProbe = { requestId, resolve, reject, timer };
      ensureWorker().postMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'probe-media-capabilities',
        requestId,
      });
    });

  const clear = (): void => {
    closeObservationPort();
    generation += 1;
    terminateWorker();
    worker = undefined;
    configured = false;
    latestStatus = undefined;
    latestMediaCapabilities = undefined;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('JOY Agent connection cleared'));
    }
    pending.clear();
    if (pendingMediaProbe !== undefined) {
      clearTimeout(pendingMediaProbe.timer);
      pendingMediaProbe.reject(new Error('JOY Agent connection cleared'));
      pendingMediaProbe = undefined;
    }
    for (const key of [...runWatchdogs.keys()]) clearRunWatchdog(key);
    for (const timer of pendingWorkerGraceTimers) clearTimeout(timer);
    pendingWorkerGraceTimers.clear();
    for (const queue of [...runQueues.values()]) {
      queue.done = true;
      queue.events.length = 0;
      disposeHost(queue, true);
      notifyConnectionCleared(queue);
      while (queue.waiters.length) queue.waiters.shift()!.resolve({ value: undefined, done: true });
    }
    runQueues.clear();
    activeQueueKeysByRunId.clear();
  };

  const cancelQueue = (queue: RunQueue): Promise<JoyAgentCancelAcknowledgement> => {
    if (queue.cancelAckPromise !== undefined) return queue.cancelAckPromise;
    const requestedAtMs = performance.now();
    queue.cancelRequestedAtMs = requestedAtMs;
    const inFlightCall = queue.streamCall ?? queue.activeCall;
    let ackPromise: Promise<JoyAgentCancelAcknowledgement>;
    if (!queue.done || queue.keepHostUntilCancel) {
      if (inFlightCall !== undefined && !inFlightCall.signal.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        ackPromise = new Promise<JoyAgentCancelAcknowledgement>((resolve) => {
          queue.resolveCancelAck = (ack) => {
            if (timer !== undefined) clearTimeout(timer);
            resolve(ack);
          };
          timer = setTimeout(() => {
            if (queue.resolveCancelAck === undefined) return;
            queue.resolveCancelAck = undefined;
            const fallback: JoyAgentCancelAcknowledgement = Object.freeze({
              version: 1,
              runId: queue.run.runId,
              match: 'active',
              abortDispatched: true,
              requestedAtMs,
              acknowledgedAtMs: performance.now(),
            });
            try {
              queue.onCancelAck?.(fallback);
            } catch {
              // Ignore observer errors during cancel settlement.
            }
            resolve(fallback);
          }, 450);
          timer.unref?.();
        });
        inFlightCall.abort();
      } else {
        const localAck: JoyAgentCancelAcknowledgement = Object.freeze({
          version: 1,
          runId: queue.run.runId,
          match: 'active',
          abortDispatched: true,
          requestedAtMs,
          acknowledgedAtMs: performance.now(),
        });
        try {
          queue.onCancelAck?.(localAck);
        } catch {
          // Ignore observer errors during cancel settlement.
        }
        ackPromise = Promise.resolve(localAck);
      }
      worker?.postMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'cancel',
        runId: queue.run.runId,
        runEpoch: queue.run.epoch,
      });
      disposeHost(queue, true);
      queue.done = true;
      queue.events.length = 0;
      while (queue.waiters.length) queue.waiters.shift()!.resolve({ value: undefined, done: true });
      removeQueue(queue);
    } else {
      ackPromise = Promise.resolve(
        Object.freeze({
          version: 1,
          runId: queue.run.runId,
          match: 'settled',
          abortDispatched: false,
          requestedAtMs,
          acknowledgedAtMs: performance.now(),
        }),
      );
    }
    queue.cancelAckPromise = ackPromise;
    return ackPromise;
  };

  const registerObservationReviewLease = (
    input: JoyAgentObservationReviewLeaseRequest,
  ): Promise<JoyAgentObservationReviewLease | undefined> => {
    const port = observationPort;
    const sessionEpoch = observationSessionEpoch;
    const now = Date.now();
    if (
      !configured ||
      port === undefined ||
      sessionEpoch === undefined ||
      input.expiresAtMs <= now ||
      input.expiresAtMs - now > 5 * 60 * 1_000
    )
      return Promise.resolve(undefined);
    const requestId = `review-lease-${++nextObservationLeaseRequestId}`;
    return new Promise<JoyAgentObservationReviewLease | undefined>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          const pendingLease = pendingObservationLeases.get(requestId);
          if (pendingLease === undefined) return;
          pendingObservationLeases.delete(requestId);
          pendingLease.resolve(undefined);
        },
        Math.min(15_000, input.expiresAtMs - now),
      );
      const pendingLease: PendingObservationLease = { requestId, resolve, reject, timer };
      pendingObservationLeases.set(requestId, pendingLease);
      try {
        port.postMessage({
          type: 'register-review-lease',
          requestId,
          sessionEpoch,
          authority: input.authority,
          manifestId: input.manifestId,
          range: input.range,
          evidenceIds: input.evidenceIds,
          expiresAtMs: input.expiresAtMs,
        });
      } catch {
        pendingObservationLeases.delete(requestId);
        clearTimeout(timer);
        resolve(undefined);
      }
    });
  };

  const sendApprovedImageObservation = (
    input: JoyAgentApprovedImageObservationRequest,
  ): Promise<PrivateObservationTransferResult> => {
    const port = observationPort;
    const sessionEpoch = observationSessionEpoch;
    const now = Date.now();
    if (
      !configured ||
      port === undefined ||
      sessionEpoch === undefined ||
      input.signal?.aborted === true
    )
      return Promise.resolve({
        ok: false,
        code: input.signal?.aborted === true ? 'cancelled' : 'capability-unavailable',
      });
    if (input.expiresAtMs <= now) return Promise.resolve({ ok: false, code: 'consent-denied' });
    if (
      input.evidenceResolver === undefined ||
      typeof input.evidenceResolver.resolve !== 'function' ||
      !Number.isSafeInteger(input.maxBytes) ||
      input.maxBytes < 1
    )
      return Promise.resolve({ ok: false, code: 'invalid-request' });
    const transferId = `image-review-${++nextObservationTransferId}`;
    return new Promise<PrivateObservationTransferResult>((resolve, reject) => {
      // Declared ahead of the abort/timeout closures that capture it; the entry
      // object is only constructed once those handlers exist.
      // eslint-disable-next-line prefer-const
      let item: PendingObservationTransfer | undefined;
      const abort = () => {
        if (item !== undefined) cancelObservationTransfer(item);
      };
      input.signal?.addEventListener('abort', abort, { once: true });
      const unlinkAbort = () => input.signal?.removeEventListener('abort', abort);
      const timer = setTimeout(() => {
        if (item !== undefined) cancelObservationTransfer(item);
      }, input.expiresAtMs - now);
      item = {
        transferId,
        sessionEpoch,
        request: input,
        controller: new AbortController(),
        resolve,
        reject,
        timer,
        unlinkAbort,
      };
      pendingObservationTransfers.set(transferId, item);
      try {
        port.postMessage({
          type: 'start',
          transferId,
          sessionEpoch,
          leaseId: input.leaseId,
          authority: input.authority,
          range: input.range,
          evidenceIds: input.evidenceIds,
          maxBytes: input.maxBytes,
          expiresAtMs: input.expiresAtMs,
          prompt: input.prompt,
        });
      } catch {
        cancelObservationTransfer(item);
      }
    });
  };

  return {
    async configure(
      next,
      restoredCapability?: Exclude<ByokSessionStatus['capability'], 'untested'>,
    ) {
      if (!isSupportedProvider(next.provider))
        throw new Error('Provider is not supported by the editor');
      const safe = normalizeSessionConfig(next);
      clear();
      latestStatus = {
        provider: safe.provider,
        ...(safe.providerId === undefined ? {} : { providerId: safe.providerId }),
        ...(safe.profileName === undefined ? {} : { profileName: safe.profileName }),
        modelId: safe.modelId,
        ...(safe.reasoningEffort === undefined ? {} : { reasoningEffort: safe.reasoningEffort }),
        ...(safe.contextLength === undefined ? {} : { contextLength: safe.contextLength }),
        ...(safe.maxOutputTokens === undefined ? {} : { maxOutputTokens: safe.maxOutputTokens }),
        capability: 'untested',
      };
      const result = await requestStatus('configure', {
        config: safe,
        ...(restoredCapability === undefined ? {} : { restoredCapability }),
      });
      // The Worker receives only the four session fields; the slot is kept here, for the provider calls.
      const slot = parseAgentSlotId(next.slot);
      activeSession = slot === undefined ? safe : Object.freeze({ ...safe, slot });
      configured = true;
      return result;
    },
    testConnection() {
      if (!configured) return Promise.reject(new Error('Configure a model connection first'));
      return requestStatus('test', {});
    },
    probeMediaCapabilities() {
      if (!configured) return Promise.reject(new Error('Configure a model connection first'));
      return requestMediaCapabilities();
    },
    startRun(request, runHost, lifecycleHooks) {
      if (!configured) throw new Error('Configure a model connection first');
      const activeQueueKey = activeQueueKeysByRunId.get(request.runId);
      if (activeQueueKey !== undefined && runQueues.has(activeQueueKey))
        throw new Error('JOY run is already active');
      if (activeQueueKey !== undefined) activeQueueKeysByRunId.delete(request.runId);
      const structured = isStructuredRun(request);
      if (structured && runHost === undefined)
        throw new Error('Structured JOY runs require a trusted main-thread host');
      const epoch = (latestEpochByRunId.get(request.runId) ?? 0) + 1;
      latestEpochByRunId.set(request.runId, epoch);
      const run = Object.freeze({ runId: request.runId, epoch });
      const stream =
        request.mode === 'tool-loop' &&
        providerCall === requestAgentCompletion &&
        supportsDesktopStream(activeSession)
          ? lifecycleHooks?.stream
          : undefined;
      const workerRequest: JoyAgentRunRequest = {
        runId: request.runId,
        runEpoch: epoch,
        prompt: request.prompt,
        ...(request.taskKind === undefined ? {} : { taskKind: request.taskKind }),
        ...(request.baseRevision === undefined ? {} : { baseRevision: request.baseRevision }),
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        ...(stream === undefined ? {} : { streamVersion: 1 }),
        ...(structured && runHost?.allowedToolNames !== undefined
          ? { allowedToolNames: [...runHost.allowedToolNames] }
          : {}),
        ...(structured && runHost?.allowedOperationKinds !== undefined
          ? { allowedOperationKinds: [...runHost.allowedOperationKinds] }
          : {}),
        ...(request.skillScopeVersion === undefined
          ? {}
          : { skillScopeVersion: request.skillScopeVersion }),
        ...(request.compactSkillDirectory === undefined
          ? {}
          : { compactSkillDirectory: request.compactSkillDirectory }),
        ...(request.activeSkillBody === undefined
          ? {}
          : { activeSkillBody: request.activeSkillBody }),
        ...(request.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: request.contextWindowTokens }),
        ...(request.permissionPolicy === undefined
          ? {}
          : { permissionPolicy: request.permissionPolicy }),
        ...(request.localVisualTarget === undefined
          ? {}
          : { localVisualTarget: request.localVisualTarget }),
        ...(request.budgetPolicy === undefined ? {} : { budgetPolicy: request.budgetPolicy }),
        ...(!structured && request.context !== undefined ? { context: request.context } : {}),
      };
      const queue: RunQueue = {
        run,
        boundSession: activeSession,
        events: [],
        waiters: [],
        done: false,
        lastSeq: -1,
        keepHostUntilCancel: false,
        hostDisposed: false,
      };
      if (lifecycleHooks?.onConnectionCleared !== undefined)
        queue.onConnectionCleared = lifecycleHooks.onConnectionCleared;
      if (lifecycleHooks?.onCancelAck !== undefined) queue.onCancelAck = lifecycleHooks.onCancelAck;
      if (stream !== undefined) queue.stream = stream;
      if (runHost !== undefined) {
        if (runHost.onCancelled !== undefined) queue.onCancelled = runHost.onCancelled;
        queue.host = createHostRpcHost({
          methods: runHost.methods,
          transport: {
            postMessage(message): void {
              const current = queueFor(run.runId, run.epoch);
              if (current !== queue || current.done) return;
              worker?.postMessage({
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                type: 'host-rpc',
                message,
              });
            },
          },
        });
      }
      const queueKey = runQueueKey(run);
      runQueues.set(queueKey, queue);
      activeQueueKeysByRunId.set(run.runId, queueKey);
      const resolvedRunPolicy = resolveJoyAgentPolicy(request.budgetPolicy);
      const runDeadlineMs = Math.max(
        1,
        clientOptions.maxRunWallTimeMs ?? resolvedRunPolicy.activeTimeMs + watchdogGraceMs,
      );
      const expireRun = () => {
        const current = queueFor(run.runId, run.epoch);
        if (current !== queue || current.done) return;
        const ownerAtTimeout = worker;
        const genAtTimeout = generation;
        try {
          ownerAtTimeout?.postMessage({
            protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
            type: 'cancel',
            runId: run.runId,
            runEpoch: run.epoch,
          });
        } catch {
          // Ignore worker postMessage errors before hard termination.
        }
        failQueue(queue, new Error('JOY_AGENT_TIMEOUT: Worker run deadline exceeded'));
        const graceTimer = setTimeout(
          () => {
            pendingWorkerGraceTimers.delete(graceTimer);
            if (generation === genAtTimeout && worker === ownerAtTimeout && worker !== undefined) {
              generation += 1;
              terminateWorker();
              worker = undefined;
              configured = false;
            }
          },
          Math.max(0, abortGraceMs),
        );
        graceTimer.unref?.();
        pendingWorkerGraceTimers.add(graceTimer);
      };
      // Unified active-time watchdog (300 s default from `DEFAULT_JOY_AGENT_POLICY`, or caller override).
      const wallTimer = setTimeout(expireRun, runDeadlineMs);
      wallTimer.unref?.();
      runWatchdogs.set(queueKey, { wallTimer });
      ensureWorker().postMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'run',
        request: workerRequest,
      });
      const iterator: JoyAgentRunIterator = {
        run,
        [Symbol.asyncIterator]() {
          return this;
        },
        next: async (): Promise<IteratorResult<JoyAgentSafeEvent>> => {
          if (queue.events.length > 0) return { value: queue.events.shift()!, done: false };
          if (queue.error !== undefined) throw queue.error;
          if (queue.done) return { value: undefined, done: true };
          return new Promise<IteratorResult<JoyAgentSafeEvent>>((resolve, reject) =>
            queue.waiters.push({ resolve, reject }),
          );
        },
        return: async (): Promise<IteratorResult<JoyAgentSafeEvent>> => {
          cancelQueue(queue);
          return { value: undefined, done: true };
        },
      };
      return Object.freeze(iterator);
    },
    async cancel(runId) {
      const activeQueueKey = activeQueueKeysByRunId.get(runId);
      const queue = activeQueueKey === undefined ? undefined : runQueues.get(activeQueueKey);
      if (queue !== undefined) void cancelQueue(queue);
    },
    async cancelWithAck(runId) {
      const requestedAtMs = performance.now();
      const activeQueueKey = activeQueueKeysByRunId.get(runId);
      const queue = activeQueueKey === undefined ? undefined : runQueues.get(activeQueueKey);
      if (queue !== undefined) return cancelQueue(queue);
      return Object.freeze({
        version: 1,
        runId,
        match: 'unknown',
        abortDispatched: false,
        requestedAtMs,
        acknowledgedAtMs: performance.now(),
      });
    },
    clear,
    dispose: clear,
    getStatus: () => latestStatus,
    getMediaCapabilities: () => latestMediaCapabilities,
    registerObservationReviewLease,
    sendApprovedImageObservation,
  };
}

/**
 * Main-thread agent dispatcher. It keeps one provider session, served by one Worker-backed client.
 */
function withDesktopAuthentication(
  status: ByokSessionStatus,
  oauthProfileId?: string,
): ByokSessionStatus {
  const session = { ...status };
  delete session.desktopAuthentication;
  return oauthProfileId === undefined
    ? session
    : { ...session, desktopAuthentication: { kind: 'chatgpt-oauth', profileId: oauthProfileId } };
}

export function createJoyAgentEngineClient(
  workerFactory?: () => Worker,
  providerCall?: ProviderCall,
  clientOptions?: { readonly maxRunWallTimeMs?: number; readonly abortGraceMs?: number },
): JoyAgentEngineClient {
  let singleClient: SingleWorkerEngineClient | undefined;
  let currentStatus: ByokSessionStatus | undefined;
  let configuredProfileId: string | undefined;
  let configuredCapability: { config: ByokSessionConfig; binding: string } | undefined;
  let probeController: AbortController | undefined;

  const ensureSingleClient = (): SingleWorkerEngineClient => {
    if (!singleClient) {
      singleClient = createSingleWorkerEngineClient(workerFactory, providerCall, clientOptions);
    }
    return singleClient;
  };

  const clearClients = () => {
    probeController?.abort();
    probeController = undefined;
    singleClient?.clear();
    singleClient?.dispose();
    singleClient = undefined;
    currentStatus = undefined;
    configuredProfileId = undefined;
    configuredCapability = undefined;
  };

  return {
    async configure(config: ByokSessionConfig): Promise<ByokSessionStatus> {
      // Refuse before any client is torn down: a rejected configure keeps the current session.
      if (!isSupportedProvider(config.provider)) {
        throw new Error('Provider is not supported by the editor');
      }
      clearClients();
      const client = ensureSingleClient();
      const { profileId, baseUrl, modelId } = config;
      const request = { profileId, baseUrl, modelId };
      const receipt =
        isDesktopHost() && (config.slot === undefined || config.slot === 'workhorse')
          ? await desktopWorkhorseCapability(request).catch(() => undefined)
          : undefined;
      if (client !== singleClient) throw new Error('JOY Agent connection request was superseded');
      const resolvedConfig: ByokSessionConfig = {
        ...config,
        ...(config.providerId === undefined && receipt?.providerId !== undefined
          ? { providerId: receipt.providerId }
          : {}),
        ...(config.profileName === undefined && receipt?.profileName !== undefined
          ? { profileName: receipt.profileName }
          : {}),
        ...(config.reasoningEffort === undefined && receipt?.reasoningEffort !== undefined
          ? { reasoningEffort: receipt.reasoningEffort }
          : {}),
      };
      const result = await client.configure(resolvedConfig, receipt?.capability);
      if (client !== singleClient) throw new Error('JOY Agent connection request was superseded');
      currentStatus = withDesktopAuthentication(
        result,
        receipt?.authentication === 'chatgpt-oauth' ? profileId : undefined,
      );
      configuredProfileId = resolvedConfig.profileId;
      configuredCapability =
        receipt === undefined ? undefined : { config: resolvedConfig, binding: receipt.binding };
      return currentStatus;
    },

    async testConnection(): Promise<ByokSessionStatus> {
      const client = singleClient;
      if (!client) throw new Error('Configure a model connection first');
      if (configuredCapability === undefined) {
        const result = await client.testConnection();
        if (client !== singleClient) throw new Error('JOY Agent connection request was superseded');
        return (currentStatus = withDesktopAuthentication(result));
      }
      const { config, binding } = configuredCapability;
      const { profileId, baseUrl, modelId } = config;
      probeController?.abort();
      const controller = new AbortController();
      probeController = controller;
      try {
        const tested = await testDesktopWorkhorseCapability(
          { profileId, baseUrl, modelId, binding },
          controller.signal,
        );
        controller.signal.throwIfAborted();
        const result = await client.configure(config, tested.capability);
        controller.signal.throwIfAborted();
        const { authentication, ...testedStatus } = tested;
        return (currentStatus = withDesktopAuthentication(
          { ...result, ...testedStatus },
          authentication === 'chatgpt-oauth' ? profileId : undefined,
        ));
      } finally {
        if (probeController === controller) probeController = undefined;
      }
    },

    async probeMediaCapabilities(): Promise<JoyAgentMediaCapabilityReport> {
      if (!singleClient) throw new Error('Configure a model connection first');
      return singleClient.probeMediaCapabilities();
    },

    startRun(request, runHost, lifecycleHooks): JoyAgentRunIterator {
      if (!singleClient) throw new Error('Configure a model connection first');
      return singleClient.startRun(request, runHost, lifecycleHooks);
    },

    async cancel(runId: string): Promise<void> {
      await singleClient?.cancel(runId);
    },

    async cancelWithAck(runId: string): Promise<JoyAgentCancelAcknowledgement> {
      const requestedAtMs = performance.now();
      if (singleClient?.cancelWithAck !== undefined) {
        return singleClient.cancelWithAck(runId);
      }
      await singleClient?.cancel(runId);
      return Object.freeze({
        version: 1,
        runId,
        match: 'unknown',
        abortDispatched: false,
        requestedAtMs,
        acknowledgedAtMs: performance.now(),
      });
    },

    clear(): void {
      clearClients();
    },

    dispose(): void {
      clearClients();
    },

    getStatus(): ByokSessionStatus | undefined {
      if (currentStatus !== undefined) return currentStatus;
      const workerStatus = singleClient?.getStatus();
      return workerStatus === undefined ? undefined : withDesktopAuthentication(workerStatus);
    },
    getConfiguredProfileId: () => configuredProfileId,

    getMediaCapabilities(): JoyAgentMediaCapabilityReport | undefined {
      return singleClient?.getMediaCapabilities();
    },

    registerObservationReviewLease(
      input: JoyAgentObservationReviewLeaseRequest,
    ): Promise<JoyAgentObservationReviewLease | undefined> {
      if (!singleClient) return Promise.resolve(undefined);
      return singleClient.registerObservationReviewLease(input);
    },

    sendApprovedImageObservation(
      input: JoyAgentApprovedImageObservationRequest,
    ): Promise<PrivateObservationTransferResult> {
      if (!singleClient) {
        return Promise.resolve({ ok: false, code: 'capability-unavailable' });
      }
      return singleClient.sendApprovedImageObservation(input);
    },
  };
}
