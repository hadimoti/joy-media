import {
  evaluateEndpoint,
  parseAgentReasoningEffort,
  type AgentReasoningEffort,
  type AgentSlotId,
  type LocalBridgesConfig,
  type RegistryProviderId,
} from '@joy-media/provider-sdk';
import { isJoyAgentProviderId, type JoyAgentProviderId } from './joy-agent/protocol.js';
import {
  ProviderCallError,
  type AgentCancelAcknowledgement,
  type ProviderCallRequest,
} from './joy-agent/provider-call.js';
import {
  beginScopedStream,
  parseJoyCodeStreamCancelAck,
  type AcpAgentId,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from '@joy-media/joy-agent-engine';
import type { WaveformPeakResult, WaveformPeakSourceRequest } from '@joy-media/audio-core';
import type {
  ProfileSettingsBridgeRequest,
  ProfileSettingsSnapshot,
} from '@joy-media/project-persistence';
/**
 * Typed helpers for the desktop host bridge (`window.joyDesktop`), injected by
 * `apps/desktop/src/preload/preload.cjs` via `contextBridge.exposeInMainWorld` when
 * editor-web is running inside the Electron desktop shell. `window.joyDesktop` is undefined
 * in every browser context (the normal, hosted editor).
 *
 * The bridge itself only exposes a generic `invoke(channel, payload)` plus the allow-listed
 * channel list — see that file. apps/desktop is a sibling app, not a workspace package, so
 * this module never imports from it; it re-declares the minimal request/response shapes it
 * needs to talk to the `desktop.*` IPC channels documented there
 * (apps/desktop/src/ipc.ts, apps/desktop/src/main/ipc-handlers.ts).
 *
 * Call these helpers instead of touching `window.joyDesktop` directly so the channel names
 * and payload/response shapes stay in one place.
 */

/** The shape `preload.cjs` actually installs on `window.joyDesktop`. */
export interface DesktopJoyBridge {
  claimFreshAgentPolicy?(): boolean;
  profileSettings?(request: ProfileSettingsBridgeRequest): ProfileSettingsSnapshot;
  signInChatGptChrome?(id?: string): Promise<boolean>;
  copyChatGptSignInLink?(): Promise<boolean>;
  copySupportReport?(report: string): Promise<boolean>;
  beginVoiceoverMicrophoneAccess?(): string;
  endVoiceoverMicrophoneAccess?(id: string): void;
  readonly channels: readonly string[];
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  onAgentStreamV1?(listener: (event: unknown) => void): () => void;
  onTelegramChannelRequest?(listener: (request: DesktopTelegramChannelRequest) => void): () => void;
  onTelegramStatus?(listener: (status: DesktopTelegramStatus) => void): () => void;
  importDroppedFiles?(files: readonly File[]): Promise<DesktopDroppedFileBatch>;
  onDroppedImportProgress?(listener: (progress: DesktopDroppedImportProgress) => void): () => void;
  acpRevealExport?(exportId: string): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface DesktopDroppedFileTicket {
  readonly kind: 'local-file';
  readonly id: string;
  readonly displayName: string;
  readonly mediaKind: 'video' | 'audio' | 'image';
  readonly mimeType: string;
  readonly sourceIndex: number;
}

export interface DesktopDroppedRejectedItem {
  readonly displayName: string;
  readonly reason:
    | 'unsupported-type'
    | 'empty-file'
    | 'too-large'
    | 'directory'
    | 'unsafe-path'
    | 'unreadable'
    | 'invalid-input';
  readonly message: string;
}

export interface DesktopDroppedFileBatch {
  readonly tickets: readonly DesktopDroppedFileTicket[];
  readonly skippedMessage?: string;
  readonly rejectedItems?: readonly DesktopDroppedRejectedItem[];
  readonly folderDepth: 1;
  readonly folderCount: number;
}

export interface DesktopDroppedImportProgress {
  readonly ticketId: string;
  readonly stage: 'hash' | 'store';
  readonly ratio: number;
}

declare global {
  interface Window {
    /** Present only inside the Electron desktop shell; undefined in the browser. */
    joyDesktop?: DesktopJoyBridge;
  }
}

/** Fetches checked waveform bytes from an existing Desktop source owner. */
export async function requestDesktopWaveformPeaks(
  source: WaveformPeakSourceRequest,
  signal?: AbortSignal,
): Promise<WaveformPeakResult> {
  const bridge = typeof window === 'undefined' ? undefined : window.joyDesktop;
  const channel = 'desktop.media.get-waveform-peaks';
  const cancelChannel = 'desktop.media.get-waveform-peaks.cancel';
  if (signal?.aborted) return { kind: 'cancelled' };
  if (!bridge?.channels.includes(channel) || !bridge.channels.includes(cancelChannel))
    return { kind: 'unsupported' };
  const requestId = `waveform-${crypto.randomUUID()}`;
  let stop: (() => void) | undefined;
  const cancelled = new Promise<WaveformPeakResult>((resolve) => {
    stop = () => resolve({ kind: 'cancelled' });
  });
  const cancel = (): void => {
    stop?.();
    void bridge.invoke(cancelChannel, { version: 1, requestId }).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const data = await Promise.race([
      bridge.invoke(channel, { version: 1, requestId, source }),
      cancelled,
    ]);
    if (signal?.aborted) return { kind: 'cancelled' };
    if (!data || typeof data !== 'object' || !('kind' in data)) return { kind: 'unavailable' };
    switch (data.kind) {
      case 'ready':
        return 'identity' in data &&
          data.identity !== null &&
          typeof data.identity === 'object' &&
          'bytes' in data &&
          data.bytes instanceof Uint8Array
          ? (data as WaveformPeakResult)
          : { kind: 'unavailable' };
      case 'invalid':
      case 'cancelled':
      case 'stale':
      case 'missing':
      case 'unsupported':
      case 'unavailable':
      case 'busy':
        return { kind: data.kind };
      default:
        return { kind: 'unavailable' };
    }
  } catch {
    return { kind: signal?.aborted ? 'cancelled' : 'unavailable' };
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export type DesktopWorkerConnection =
  'unknown' | 'starting' | 'offline' | 'online' | 'degraded' | 'stopping';

/** Mirrors apps/desktop/src/worker-status.ts's `WorkerStatus`. */
export interface DesktopWorkerStatus {
  readonly connection: DesktopWorkerConnection;
  readonly workerId?: string;
  readonly capabilities: readonly string[];
  readonly lastSeenAt?: string;
  /** Why the local service stopped. Logged for diagnostics; the Jobs panel shows plain status text. */
  readonly lastError?: string;
}

/** Mirrors apps/desktop/src/file-boundary.ts's `OpaqueFileRef`. */
export interface DesktopFileSelection {
  readonly kind: 'local-file';
  readonly id: string;
  readonly displayName: string;
}

/** True only inside the Electron desktop shell. Safe to call from any environment, including
 * server-side rendering, where `window` itself may not exist. */
export function isDesktopHost(): boolean {
  return typeof window !== 'undefined' && window.joyDesktop !== undefined;
}

export async function copySupportReport(report: string): Promise<void> {
  if (isDesktopHost()) {
    if ((await requireBridge().copySupportReport?.(report)) !== true)
      throw new Error('Desktop copy unavailable');
    return;
  }
  await navigator.clipboard.writeText(report);
}

/** Gets filesystem-backed import tickets from the preload without exposing their paths. */
export async function prepareDesktopDroppedFiles(
  files: readonly File[],
): Promise<DesktopDroppedFileBatch | undefined> {
  if (!isDesktopHost()) return undefined;
  const prepare = requireBridge().importDroppedFiles;
  return prepare === undefined ? undefined : prepare(files);
}

/** Subscribes to sanitized progress emitted by the main-process streaming importer. */
export function onDesktopDroppedImportProgress(
  listener: (progress: DesktopDroppedImportProgress) => void,
): () => void {
  const subscribe =
    typeof window === 'undefined' ? undefined : window.joyDesktop?.onDroppedImportProgress;
  return subscribe?.(listener) ?? (() => undefined);
}

/** Revokes every unused ticket returned for a dropped batch. */
export async function revokeDesktopDroppedFileTickets(ticketIds: readonly string[]): Promise<void> {
  if (!isDesktopHost() || ticketIds.length === 0) return;
  await requireBridge().invoke('desktop.media.asset.revoke-dropped', { ticketIds });
}

function requireBridge(): DesktopJoyBridge {
  if (typeof window === 'undefined' || window.joyDesktop === undefined) {
    throw new Error('joy-desktop bridge is unavailable outside the desktop host');
  }
  return window.joyDesktop;
}

/** Reads the desktop Worker supervisor's current status via `desktop.worker-status`. */
export async function getDesktopWorkerStatus(): Promise<DesktopWorkerStatus> {
  const data = await requireBridge().invoke('desktop.worker-status');
  return data as DesktopWorkerStatus;
}

/** Starts the desktop's Worker again, after its automatic restarts are used up, via `desktop.worker-retry`. */
export async function retryDesktopWorker(): Promise<DesktopWorkerStatus> {
  const data = await requireBridge().invoke('desktop.worker-retry');
  return data as DesktopWorkerStatus;
}

/**
 * Opens the native "select a file" dialog via `desktop.select-file`. Resolves to `undefined`
 * if the user cancels the dialog.
 */
export async function selectDesktopFile(): Promise<DesktopFileSelection | undefined> {
  const data = await requireBridge().invoke('desktop.select-file');
  return data as DesktopFileSelection | undefined;
}

export interface DesktopProviderProfile {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly cachedModels?: readonly string[] | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Current main-process eligibility state; omitted only for older profile responses. */
  readonly state?: 'active' | 'disabled-legacy' | 'credential-unavailable';
  /** Current, bound ChatGPT credential verified in desktop main. */
  readonly authentication?: 'chatgpt-oauth';
  /** False until the saved key is confirmed for this endpoint. Such a profile asks for its key again. */
  /** Main-process metadata for a bound xAI sign-in. API-key profiles have no expiration here. */
  readonly xaiAuthorizationExpiresAt?: number | undefined;
  readonly bound?: boolean | undefined;
}

export interface SaveDesktopProviderProfileRequest {
  /** The owner has confirmed this public custom endpoint (S8). */
  readonly acknowledgedPublicEndpoint?: boolean | undefined;
  /** Explicit opt-in allowing RFC1918 LAN bridge addresses for `strata`. */
  readonly allowExplicitLanBridge?: boolean | undefined;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly cachedModels?: readonly string[] | undefined;
  readonly apiKey?: string | undefined;
}

export interface DiscoveredModel {
  readonly id: string;
  readonly name: string;
}

/**
 * Saves or updates a BYOK provider profile in the desktop host's local database and DPAPI secret store.
 */
export async function saveDesktopProviderProfile(
  request: SaveDesktopProviderProfileRequest,
): Promise<DesktopProviderProfile> {
  // A new profile for a local endpoint may be saved with no key (PLAN-v4 D8). It is stored with the
  // placeholder, so the profile still reads as having a key. An existing profile is left alone.
  const keyless = request.apiKey === undefined || request.apiKey === '';
  const verdict = evaluateEndpoint(request.provider, request.baseUrl, {
    consentToPublicEndpoint: request.acknowledgedPublicEndpoint === true,
    allowExplicitLanBridge: request.allowExplicitLanBridge === true,
  });
  const local =
    verdict.allowed &&
    (verdict.kind === 'loopback' ||
      (request.provider === 'strata' && verdict.kind === 'lan-bridge'));
  const payload =
    request.id === undefined && keyless && local ? { ...request, apiKey: 'not-provided' } : request;
  const data = await requireBridge().invoke('desktop.provider-profile.save', payload);
  return data as DesktopProviderProfile;
}

/**
 * Lists all provider profiles saved in the desktop host's local database.
 */
export async function listDesktopProviderProfiles(): Promise<readonly DesktopProviderProfile[]> {
  const data = await requireBridge().invoke('desktop.provider-profile.list');
  return (data as readonly DesktopProviderProfile[]) ?? [];
}

export type DesktopVerifiedAgentCapability = 'tool-loop' | 'plan-only';
type DesktopWorkhorseIdentity = {
  readonly profileId: string;
  readonly modelId: string;
  readonly baseUrl: string;
};

export async function desktopWorkhorseCapability(request: DesktopWorkhorseIdentity): Promise<
  | {
      readonly binding: string;
      readonly capability?: DesktopVerifiedAgentCapability;
      readonly authentication?: 'chatgpt-oauth';
      readonly providerId?: JoyAgentProviderId;
      readonly profileName?: string;
      readonly reasoningEffort?: AgentReasoningEffort;
    }
  | undefined
> {
  const raw = await requireBridge().invoke('desktop.agent-capability', request);
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { binding, capability, authentication, providerId, profileName, reasoningEffort } =
    raw as Record<string, unknown>;
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return undefined;
  const parsedEffort = parseAgentReasoningEffort(reasoningEffort);
  return {
    binding,
    ...(capability === 'tool-loop' || capability === 'plan-only' ? { capability } : {}),
    ...(authentication === 'chatgpt-oauth' ? { authentication } : {}),
    ...(isJoyAgentProviderId(providerId) ? { providerId } : {}),
    ...(typeof profileName === 'string' && profileName.length > 0 && profileName.length <= 128
      ? { profileName }
      : {}),
    ...(parsedEffort === undefined ? {} : { reasoningEffort: parsedEffort }),
  };
}

export async function testDesktopWorkhorseCapability(
  request: DesktopWorkhorseIdentity & { readonly binding: string },
  signal: AbortSignal,
): Promise<{
  capability: DesktopVerifiedAgentCapability | 'incompatible';
  message?: string;
  reason?: 'rate-limited';
  authentication?: 'chatgpt-oauth';
}> {
  const bridge = requireBridge();
  const requestId = `workhorse-probe-${crypto.randomUUID()}`;
  const cancel = () => {
    const cancelInvoke = bridge.channels.includes('desktop.agent.cancel-v1')
      ? bridge.invoke('desktop.agent.cancel-v1', { version: 1, requestId })
      : bridge.invoke('desktop.agent.cancel', { requestId });
    void cancelInvoke.catch(() => undefined);
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const raw = await bridge.invoke('desktop.agent-capability', { ...request, requestId });
    signal.throwIfAborted();
    if (typeof raw !== 'object' || raw === null)
      throw new Error('The Workhorse configuration changed.');
    const { binding, capability, message, reason, authentication } = raw as Record<string, unknown>;
    if (
      binding !== request.binding ||
      (capability !== 'tool-loop' && capability !== 'plan-only' && capability !== 'incompatible')
    )
      throw new Error('The Workhorse configuration changed.');
    return {
      capability,
      ...(typeof message === 'string' ? { message } : {}),
      ...(reason === 'rate-limited' ? { reason } : {}),
      ...(authentication === 'chatgpt-oauth' ? { authentication } : {}),
    };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/**
 * Deletes a provider profile and its associated encrypted secret key.
 */
export async function deleteDesktopProviderProfile(id: string): Promise<void> {
  await requireBridge().invoke('desktop.provider-profile.delete', { id });
}

/**
 * Signs in to a provider in the desktop app, and saves the profile it makes. The key or token stays in the
 * desktop: the reply is the saved profile, which holds no secret (PLAN-v4 §6b, §6d). The registry decides which
 * providers may be signed in to (PLAN-v4 §6d-1 rule 5, D20).
 */
export async function signInDesktopProviderProfile(request: {
  readonly provider: RegistryProviderId;
  readonly id?: string | undefined;
}): Promise<DesktopProviderProfile> {
  const data = await requireBridge().invoke('desktop.provider-profile.sign-in', request);
  return data as DesktopProviderProfile;
}

/** Cancels the running sign-in of a provider: its callback listener closes and the port is freed (T-J03). */
export async function cancelDesktopSignIn(provider: RegistryProviderId): Promise<void> {
  await requireBridge().invoke('desktop.provider-profile.sign-in-cancel', { provider });
}

/** Opens the sign-in page of the running sign-in of a provider again (T-J03). */
export async function reopenDesktopSignIn(provider: RegistryProviderId): Promise<boolean> {
  const data = await requireBridge().invoke('desktop.provider-profile.sign-in-reopen', {
    provider,
  });
  return (data as { reopened?: boolean } | undefined)?.reopened === true;
}

/** Revokes a saved ChatGPT authorization and removes its local profile on success. */
export async function signOutDesktopProviderProfile(id: string): Promise<void> {
  await requireBridge().invoke('desktop.provider-profile.sign-out', { id });
}

/**
 * Probes the provider profile connectivity in the desktop host without exposing the key.
 */
export async function testDesktopProviderProfile(id: string): Promise<unknown> {
  const data = await requireBridge().invoke('desktop.provider.test', { id });
  return data;
}

/**
 * Discovers models available behind an API endpoint (via desktop bridge if available, or direct fetch in browser).
 */
export async function fetchDesktopProviderModels(request: {
  /** The owner has confirmed this public custom endpoint (S8). */
  readonly acknowledgedPublicEndpoint?: boolean | undefined;
  id?: string | undefined;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  provider?: string | undefined;
}): Promise<readonly DiscoveredModel[]> {
  if (!isDesktopHost()) throw new Error('Model lists are available in the desktop app only');
  const payload =
    request.id === undefined || request.id.length === 0
      ? {
          draft: {
            provider: request.provider ?? '',
            baseUrl: request.baseUrl ?? '',
            apiKey: request.apiKey ?? '',
          },
        }
      : { id: request.id };
  const data = await requireBridge().invoke('desktop.provider.models', payload);
  return (data as readonly DiscoveredModel[]) ?? [];
}

const UNKNOWN_CANCEL_ACK: AgentCancelAcknowledgement = Object.freeze({
  version: 1,
  match: 'unknown',
  abortDispatched: false,
});

export function parseAgentCancelAcknowledgement(value: unknown): AgentCancelAcknowledgement {
  return parseJoyCodeStreamCancelAck(value) ?? UNKNOWN_CANCEL_ACK;
}

/**
 * One model call through the desktop broker. The key never reaches this side (PLAN-v4 §6a). A call that
 * is aborted here is cancelled in the desktop as well, so the provider request it began is not left running.
 */
export async function requestAgentCompletion(request: ProviderCallRequest): Promise<string> {
  const bridge = requireBridge();
  const { signal, onCancelAck, ...payload } = request;
  if (signal?.aborted) throw cancelledAgentRequest();
  // A random id per call: a counter restarts on every reload, and an old page's id could then match a new call.
  const requestId = `agent-${crypto.randomUUID()}`;
  let interrupt: ((error: ProviderCallError) => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    interrupt = reject;
  });
  let ackReported = false;
  const reportAck = (raw: unknown): void => {
    if (ackReported) return;
    ackReported = true;
    onCancelAck?.(parseAgentCancelAcknowledgement(raw));
  };
  const cancel = (): void => {
    const acknowledgement = bridge.channels.includes('desktop.agent.cancel-v1')
      ? bridge.invoke('desktop.agent.cancel-v1', { version: 1, requestId })
      : bridge.invoke('desktop.agent.cancel', { requestId }).then(() => UNKNOWN_CANCEL_ACK);
    void acknowledgement.then(
      (raw) => reportAck(raw),
      () => reportAck(UNKNOWN_CANCEL_ACK),
    );
    interrupt?.(cancelledAgentRequest());
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const data = await Promise.race([
      bridge.invoke('desktop.agent.request', { ...payload, requestId }),
      interrupted,
    ]);
    // A reply that lands after the caller aborted is not returned: the caller has stopped waiting for it.
    if (signal?.aborted) throw cancelledAgentRequest();
    return agentCompletionText(data);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

function cancelledAgentRequest(): ProviderCallError {
  return new ProviderCallError('CANCELLED', 'The request was cancelled.');
}

function agentCompletionText(value: unknown): string {
  const data =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  if (data?.ok === true && typeof data.text === 'string') return data.text;
  throw new ProviderCallError(
    typeof data?.code === 'string' ? data.code : 'NETWORK_ERROR',
    typeof data?.message === 'string' ? data.message : 'The provider request failed',
  );
}

export async function requestAgentCompletionStream(
  request: ProviderCallRequest,
  scope: Omit<JoyCodeStreamIdentity, 'requestId'>,
  onBatch: (events: readonly JoyCodeStreamEvent[]) => void,
): Promise<string> {
  const bridge = requireBridge();
  const subscribe = bridge.onAgentStreamV1?.bind(bridge);
  if (
    subscribe === undefined ||
    !bridge.channels.includes('desktop.agent.stream-v1.start') ||
    !bridge.channels.includes('desktop.agent.stream-v1.cancel')
  )
    return requestAgentCompletion(request);
  const { signal, onCancelAck, ...payload } = request;
  if (signal?.aborted) throw cancelledAgentRequest();
  const identity = { ...scope, requestId: `joy-stream-${crypto.randomUUID()}` };
  let reply: Promise<unknown> | undefined;
  let accepted = false;
  let terminal: Extract<JoyCodeStreamEvent, { type: 'terminal' }> | undefined;
  let session: Awaited<ReturnType<typeof beginScopedStream>> | undefined;
  let resolveTerminal: (() => void) | undefined;
  let interrupt: ((error: Error) => void) | undefined;
  const terminalReady = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });
  const interrupted = new Promise<never>((_resolve, reject) => {
    interrupt = reject;
  });
  void interrupted.catch(() => undefined);
  let cancelSent = false;
  let ackReported = false;
  const reportAck = (raw: unknown): void => {
    if (ackReported) return;
    ackReported = true;
    onCancelAck?.(parseAgentCancelAcknowledgement(raw));
  };
  const stop = (reportToCaller: boolean): void => {
    if (reply === undefined || terminal !== undefined || cancelSent) {
      if (reportToCaller && !ackReported) {
        reportAck(
          terminal !== undefined
            ? { version: 1, match: 'settled', abortDispatched: false }
            : UNKNOWN_CANCEL_ACK,
        );
      }
      return;
    }
    cancelSent = true;
    const cancelOp =
      session !== undefined
        ? session.cancel()
        : bridge.invoke('desktop.agent.stream-v1.cancel', {
            ...identity,
            version: 1,
            seq: 1,
            type: 'cancel',
          });
    void cancelOp.then(
      (raw) => {
        if (reportToCaller) reportAck(raw);
      },
      () => {
        if (reportToCaller) reportAck(UNKNOWN_CANCEL_ACK);
      },
    );
  };
  const cancel = (): void => {
    stop(true);
    interrupt?.(cancelledAgentRequest());
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let deliveryDeadline: ReturnType<typeof setTimeout> | undefined;
  try {
    session = await beginScopedStream(
      {
        subscribe: (listener) => subscribe((event) => listener(event as JoyCodeStreamEvent)),
        async start(command) {
          reply = bridge.invoke('desktop.agent.stream-v1.start', {
            command,
            request: { ...payload, requestId: identity.requestId },
          });
          void reply.catch(() => undefined);
        },
        async cancel(command) {
          const raw = await bridge.invoke('desktop.agent.stream-v1.cancel', command);
          return parseAgentCancelAcknowledgement(raw);
        },
      },
      identity,
      (events) => {
        if (signal?.aborted) return;
        for (const event of events) {
          if (event.type === 'accepted' && !accepted) accepted = true;
          else if (event.type === 'terminal' && (accepted || event.status !== 'completed')) {
            terminal = event;
            resolveTerminal?.();
          } else if (!accepted || event.type === 'accepted' || event.type === 'terminal') {
            throw new ProviderCallError('PROVIDER_INCOMPATIBLE', 'Invalid agent stream lifecycle.');
          }
        }
        onBatch(events);
      },
      (error) => {
        stop(false);
        interrupt?.(error);
      },
    );
    const result = await Promise.race([reply, interrupted]);
    // Stream delivery and invoke settlement travel independently across Electron.
    // Keep the listener for an in-flight terminal, with a bound if the channel closed.
    deliveryDeadline = setTimeout(() => resolveTerminal?.(), 500);
    await Promise.race([terminalReady, interrupted]);
    if (signal?.aborted) throw cancelledAgentRequest();
    const text = agentCompletionText(result);
    if (terminal?.status !== 'completed')
      throw new ProviderCallError('PROVIDER_INCOMPATIBLE', 'The agent stream did not complete.');
    return text;
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (deliveryDeadline !== undefined) clearTimeout(deliveryDeadline);
    session?.dispose();
    stop(false);
  }
}

/**
 * Minimizes the host application window.
 */
/** One agent slot as the desktop reports it. The key stays in the desktop, and the profile is named, not sent. */
export interface DesktopAgentSlot {
  readonly id: AgentSlotId;
  readonly label: string;
  readonly profileId: string | null;
  readonly profileName: string | null;
  readonly profileProvider: string | null;
  readonly model: string | null;
  readonly instructions: string;
  readonly settings: {
    readonly temperature?: number;
    readonly maxOutputTokens?: number;
    readonly reasoningEffort?: AgentReasoningEffort;
  };
  /** True when the slot names a saved profile and a model, and that profile is not a retired one. */
  readonly ready: boolean;
}

/** What the owner sets for a slot. An absent field is not set, and an empty draft empties the slot. */
export interface DesktopAgentSlotDraft {
  readonly profileId?: string | undefined;
  readonly model?: string | undefined;
  readonly instructions?: string | undefined;
  readonly settings?:
    | {
        readonly temperature?: number | undefined;
        readonly maxOutputTokens?: number | undefined;
        readonly reasoningEffort?: AgentReasoningEffort | undefined;
      }
    | undefined;
}

/** Both agent slots, through `desktop.agent-slots.list`. */
export async function listDesktopAgentSlots(): Promise<readonly DesktopAgentSlot[]> {
  const data = await requireBridge().invoke('desktop.agent-slots.list');
  return Array.isArray(data) ? (data as readonly DesktopAgentSlot[]) : [];
}

/** Saves one slot through `desktop.agent-slots.save`. The desktop refuses a draft that breaks the rules. */
export async function saveDesktopAgentSlot(
  id: AgentSlotId,
  draft: DesktopAgentSlotDraft,
): Promise<DesktopAgentSlot> {
  const data = await requireBridge().invoke('desktop.agent-slots.save', { id, draft });
  return data as DesktopAgentSlot;
}

export async function minimizeDesktopWindow(): Promise<void> {
  await requireBridge().invoke('desktop.window-minimize');
}

/**
 * Toggles maximize / restore on the host application window.
 * Returns whether the window is currently maximized after toggling.
 */
export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const isMax = await requireBridge().invoke('desktop.window-maximize');
  return Boolean(isMax);
}

/** Toggles native fullscreen on the desktop host window. */
export async function toggleFullscreenDesktopWindow(): Promise<boolean> {
  const fullscreen = await requireBridge().invoke('desktop.window-fullscreen');
  return Boolean(fullscreen);
}

/**
 * Closes the host application window.
 */
export async function closeDesktopWindow(): Promise<void> {
  await requireBridge().invoke('desktop.window-close');
}

/**
 * Checks whether the host application window is maximized.
 */
export async function isDesktopWindowMaximized(): Promise<boolean> {
  const isMax = await requireBridge().invoke('desktop.window-is-maximized');
  return Boolean(isMax);
}

/**
 * The kind of drive the asset library sits on. "removable" and "network" come
 * and go, so the library warns about them; "unknown" means we could not tell,
 * and stays quiet.
 */
export type DesktopAssetLibraryDriveType = 'fixed' | 'removable' | 'network' | 'unknown';

export interface DesktopAssetLibraryCounts {
  readonly total: number;
  readonly video: number;
  readonly image: number;
  readonly audio: number;
  /** Items of a kind the dialog does not name separately. */
  readonly other: number;
}

export interface DesktopAssetLibrarySettings {
  readonly directory: string;
  readonly exists: boolean;
  readonly hasCatalog: boolean;
  readonly isDefault: boolean;
  readonly counts: DesktopAssetLibraryCounts;
  /** Absent on builds that cannot tell, which is treated as "unknown". */
  readonly driveType?: DesktopAssetLibraryDriveType;
  readonly additionalDirectories?: readonly string[];
}

export interface DesktopAssetCatalog {
  readonly version: number;
  /** Root captured by the desktop at the same time as the catalog read. */
  readonly libraryRoot?: string;
  /** Opaque main-process witness authorizing deletion against that catalog root. */
  readonly libraryWitness?: string;
  readonly libraryIdentityError?: string;
  readonly generatedAt?: string;
  readonly counts: {
    readonly total: number;
    readonly audio: number;
    readonly image: number;
    readonly video?: number;
  };
  /** Stat-cached 3D model count returned with catalog metadata so the 3D tab badge is accurate before opening 3D. */
  readonly models3dTotal?: number;
  readonly assets: readonly unknown[];
}

export interface DesktopAssetLibraryEntryResult {
  readonly entry: unknown | null;
  readonly libraryRoot?: string;
  readonly libraryWitness?: string;
  readonly libraryIdentityError?: string;
}

export type DesktopAssetLibraryQueryMode = 'full' | 'agent' | 'image-ref' | 'speech-ref';

export interface DesktopAssetLibraryQueryOptions {
  readonly directory?: string;
  readonly query?: string;
  readonly kind?: 'audio' | 'image' | 'video';
  readonly cursor?: number;
  readonly pageSize?: number;
  readonly mode?: DesktopAssetLibraryQueryMode;
}

export interface DesktopAssetLibraryQueryResult {
  readonly items: readonly unknown[];
  readonly total: number;
  readonly nextCursor?: number;
  readonly libraryRoot?: string;
  readonly libraryWitness?: string;
  readonly libraryIdentityError?: string;
}

/**
 * Retrieves the currently configured local asset library folder settings and counts.
 */
export async function getDesktopAssetLibrarySettings(): Promise<DesktopAssetLibrarySettings> {
  return (await requireBridge().invoke(
    'desktop.asset-library.get-settings',
  )) as DesktopAssetLibrarySettings;
}

/**
 * Updates the configured local asset library directory.
 */
export async function setDesktopAssetLibraryDirectory(
  directory: string,
): Promise<DesktopAssetLibrarySettings> {
  return (await requireBridge().invoke('desktop.asset-library.set-directory', {
    directory,
  })) as DesktopAssetLibrarySettings;
}

/**
 * Prompts the user with a native folder picker dialog to select an asset library folder.
 */
export async function selectDesktopAssetLibraryDirectory(): Promise<DesktopAssetLibrarySettings | null> {
  const result = await requireBridge().invoke('desktop.asset-library.select-directory');
  return result ? (result as DesktopAssetLibrarySettings) : null;
}

/**
 * Resets the configured local asset library directory to its default.
 */
export async function resetDesktopAssetLibraryDirectory(): Promise<DesktopAssetLibrarySettings> {
  return (await requireBridge().invoke(
    'desktop.asset-library.reset-directory',
  )) as DesktopAssetLibrarySettings;
}

export interface Desktop3dModelEntry {
  readonly id: string;
  readonly sha256: string;
  readonly category: string;
  readonly subcategory?: string;
  readonly pack?: string;
  readonly title: string;
  readonly relativePath: string;
  readonly bytes: number;
  readonly source?: string;
  readonly license?: string;
  readonly tags?: readonly string[];
  readonly libraryRoot?: string;
}

export interface Desktop3dModelIndex {
  readonly version?: number;
  readonly total: number;
  readonly models: readonly Desktop3dModelEntry[];
  readonly libraryRoot?: string;
}

const EMPTY_DESKTOP_3D_MODEL_INDEX: Desktop3dModelIndex = Object.freeze({
  version: 2,
  total: 0,
  models: Object.freeze([]),
});

function normalizeDesktop3dModelEntry(value: unknown): Desktop3dModelEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.id !== 'string' ||
    entry.id.trim().length === 0 ||
    typeof entry.category !== 'string' ||
    typeof entry.title !== 'string' ||
    typeof entry.relativePath !== 'string' ||
    entry.relativePath.trim().length === 0 ||
    typeof entry.bytes !== 'number' ||
    !Number.isFinite(entry.bytes) ||
    entry.bytes < 0
  ) {
    return undefined;
  }
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256 : '';
  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter((tag): tag is string => typeof tag === 'string')
    : undefined;
  return {
    id: entry.id,
    sha256,
    category: entry.category,
    title: entry.title,
    relativePath: entry.relativePath,
    bytes: entry.bytes,
    ...(typeof entry.subcategory === 'string' ? { subcategory: entry.subcategory } : {}),
    ...(typeof entry.pack === 'string' ? { pack: entry.pack } : {}),
    ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
    ...(typeof entry.license === 'string' ? { license: entry.license } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(typeof entry.libraryRoot === 'string' && entry.libraryRoot.trim().length > 0
      ? { libraryRoot: entry.libraryRoot }
      : {}),
  };
}

/** Validates an optional 3D index payload, returning an empty index when missing or malformed. */
export function normalizeDesktop3dModelIndex(raw: unknown): Desktop3dModelIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return EMPTY_DESKTOP_3D_MODEL_INDEX;
  }
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.models)) {
    return EMPTY_DESKTOP_3D_MODEL_INDEX;
  }
  const models: Desktop3dModelEntry[] = [];
  for (const item of value.models) {
    const normalized = normalizeDesktop3dModelEntry(item);
    if (normalized !== undefined) models.push(normalized);
  }
  const version =
    typeof value.version === 'number' && Number.isFinite(value.version) ? value.version : undefined;
  const libraryRoot =
    typeof value.libraryRoot === 'string' && value.libraryRoot.trim().length > 0
      ? value.libraryRoot
      : undefined;
  const total =
    typeof value.total === 'number' && Number.isFinite(value.total) && value.total >= models.length
      ? value.total
      : models.length;
  return {
    ...(version !== undefined ? { version } : {}),
    total,
    models,
    ...(libraryRoot !== undefined ? { libraryRoot } : {}),
  };
}

/** Loads optional 3d-index.json from the configured local asset library folder. */
export async function getDesktopAssetLibrary3dIndex(
  directory?: string,
): Promise<Desktop3dModelIndex> {
  const bridge = requireBridge();
  try {
    const result =
      directory === undefined
        ? bridge.invoke('desktop.asset-library.get-3d-index')
        : bridge.invoke('desktop.asset-library.get-3d-index', { directory });
    return normalizeDesktop3dModelIndex(await result);
  } catch {
    return EMPTY_DESKTOP_3D_MODEL_INDEX;
  }
}

/** Reads a verified .glb/.gltf model under 3d/ from the configured local asset library folder. */
export async function readDesktopLibrary3dModel(
  relativePath: string,
  directory?: string,
): Promise<{ readonly data: Uint8Array; readonly bytes: number; readonly relativePath: string }> {
  const bridge = requireBridge();
  const payload = directory === undefined ? { relativePath } : { relativePath, directory };
  return (await bridge.invoke('desktop.asset-library.read-3d-model', payload)) as {
    readonly data: Uint8Array;
    readonly bytes: number;
    readonly relativePath: string;
  };
}

/**
 * Loads the local catalog.json from the configured local asset library folder.
 */
export async function getDesktopAssetLibraryCatalog(
  directory?: string,
): Promise<DesktopAssetCatalog> {
  const bridge = requireBridge();
  const result =
    directory === undefined
      ? bridge.invoke('desktop.asset-library.get-catalog')
      : bridge.invoke('desktop.asset-library.get-catalog', { directory });
  return (await result) as DesktopAssetCatalog;
}

/** True when the preload bridge advertises the main-process `desktop.asset-library.query` channel. */
export function hasDesktopAssetLibraryQueryBridge(): boolean {
  const bridge = typeof window !== 'undefined' ? window.joyDesktop : undefined;
  return (
    bridge !== undefined &&
    Array.isArray(bridge.channels) &&
    bridge.channels.includes('desktop.asset-library.query')
  );
}

/**
 * Fetches a single catalog entry by ID plus its root witness without cloning the full
 * catalog across IPC. Falls back cleanly to `getDesktopAssetLibraryCatalog` when the
 * preload bridge or test mock does not advertise `desktop.asset-library.get-entry`.
 */
export async function getDesktopAssetLibraryEntry(
  assetId: string,
  directory?: string,
): Promise<DesktopAssetLibraryEntryResult> {
  const bridge = requireBridge();
  if (
    Array.isArray(bridge.channels) &&
    bridge.channels.includes('desktop.asset-library.get-entry')
  ) {
    const payload = directory === undefined ? { assetId } : { assetId, directory };
    const result = await bridge.invoke('desktop.asset-library.get-entry', payload);
    if (result && typeof result === 'object' && !Array.isArray(result) && 'entry' in result) {
      return result as DesktopAssetLibraryEntryResult;
    }
  }
  const catalog = await getDesktopAssetLibraryCatalog(directory);
  const assets = Array.isArray(catalog.assets) ? catalog.assets : [];
  const entry =
    assets.find(
      (candidate) =>
        candidate !== null &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate) &&
        (candidate as Record<string, unknown>)['id'] === assetId,
    ) ?? null;
  return {
    entry,
    ...(catalog.libraryRoot !== undefined ? { libraryRoot: catalog.libraryRoot } : {}),
    ...(catalog.libraryWitness !== undefined ? { libraryWitness: catalog.libraryWitness } : {}),
    ...(catalog.libraryIdentityError !== undefined
      ? { libraryIdentityError: catalog.libraryIdentityError }
      : {}),
  };
}

/**
 * Queries bounded, filtered/scored entries from the main-process stat-cached search index
 * without cloning the full 20+ MiB catalog over IPC. Falls back cleanly to
 * `getDesktopAssetLibraryCatalog` when `desktop.asset-library.query` is unavailable.
 */
export async function queryDesktopAssetLibrary(
  options: DesktopAssetLibraryQueryOptions = {},
): Promise<DesktopAssetLibraryQueryResult> {
  const bridge = requireBridge();
  if (Array.isArray(bridge.channels) && bridge.channels.includes('desktop.asset-library.query')) {
    const payload: Record<string, unknown> = {};
    if (options.directory !== undefined) payload['directory'] = options.directory;
    if (options.query !== undefined) payload['query'] = options.query;
    if (options.kind !== undefined) payload['kind'] = options.kind;
    if (options.cursor !== undefined) payload['cursor'] = options.cursor;
    if (options.pageSize !== undefined) payload['pageSize'] = options.pageSize;
    if (options.mode !== undefined) payload['mode'] = options.mode;
    const result = await bridge.invoke('desktop.asset-library.query', payload);
    if (
      result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      Array.isArray((result as Record<string, unknown>)['items'])
    ) {
      return result as DesktopAssetLibraryQueryResult;
    }
  }
  const catalog = await getDesktopAssetLibraryCatalog(options.directory);
  const rawAssets = Array.isArray(catalog.assets) ? catalog.assets : [];
  const kindFiltered =
    options.kind === undefined
      ? rawAssets
      : rawAssets.filter(
          (candidate) =>
            candidate !== null &&
            typeof candidate === 'object' &&
            !Array.isArray(candidate) &&
            (candidate as Record<string, unknown>)['kind'] === options.kind,
        );
  const rawQuery = options.query?.trim();
  const queryTokens =
    rawQuery === undefined || rawQuery.length === 0
      ? []
      : rawQuery
          .normalize('NFC')
          .toLowerCase()
          .replace(/[^a-z0-9\u0600-\u06ff-]+/gi, ' ')
          .trim()
          .split(/\s+/)
          .filter((token) => token.length > 0);
  let filtered = kindFiltered;
  if (queryTokens.length > 0) {
    const scored = kindFiltered
      .map((candidate, index) => {
        const rec =
          candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
            ? (candidate as Record<string, unknown>)
            : undefined;
        const displayName =
          typeof rec?.['displayName'] === 'string'
            ? rec['displayName'].normalize('NFC').toLowerCase()
            : '';
        const kind = typeof rec?.['kind'] === 'string' ? rec['kind'].toLowerCase() : '';
        const descriptor =
          rec?.['descriptor'] !== null &&
          typeof rec?.['descriptor'] === 'object' &&
          !Array.isArray(rec?.['descriptor'])
            ? (rec['descriptor'] as Record<string, unknown>)
            : undefined;
        const mime =
          typeof descriptor?.['mimeType'] === 'string' ? descriptor['mimeType'].toLowerCase() : '';
        const tags = Array.isArray(rec?.['tags'])
          ? rec['tags']
              .filter((tag): tag is string => typeof tag === 'string')
              .map((tag) => tag.normalize('NFC').toLowerCase())
          : [];
        const tagsJoined = tags.join(' ');
        const haystack = `${displayName} ${kind} ${tagsJoined} ${mime}`;
        let matchedTokens = 0;
        let score = 0;
        for (const token of queryTokens) {
          if (!haystack.includes(token)) continue;
          matchedTokens += 1;
          if (tags.some((tag) => tag === token || tag === `category-${token}`)) score += 45;
          else if (tagsJoined.includes(token)) score += 25;
          if (displayName.startsWith(token)) score += 35;
          else if (displayName.includes(token)) score += 22;
          if (kind === token) score += 20;
          if (mime.includes(token)) score += 6;
        }
        return { candidate, index, matchedTokens, score };
      })
      .filter((entry) => entry.matchedTokens > 0);
    const strict = scored.filter((entry) => entry.matchedTokens === queryTokens.length);
    const pool = strict.length > 0 ? strict : scored;
    pool.sort(
      (a, b) => b.matchedTokens - a.matchedTokens || b.score - a.score || a.index - b.index,
    );
    filtered = pool.map((entry) => entry.candidate);
  }
  const cursor =
    typeof options.cursor === 'number' && Number.isSafeInteger(options.cursor) && options.cursor > 0
      ? options.cursor
      : 0;
  const end =
    typeof options.pageSize === 'number' &&
    Number.isSafeInteger(options.pageSize) &&
    options.pageSize > 0
      ? cursor + options.pageSize
      : filtered.length;
  const items = cursor === 0 && end >= filtered.length ? filtered : filtered.slice(cursor, end);
  const nextCursor = cursor + items.length;
  return {
    items,
    total: filtered.length,
    ...(nextCursor < filtered.length ? { nextCursor } : {}),
    ...(catalog.libraryRoot !== undefined ? { libraryRoot: catalog.libraryRoot } : {}),
    ...(catalog.libraryWitness !== undefined ? { libraryWitness: catalog.libraryWitness } : {}),
    ...(catalog.libraryIdentityError !== undefined
      ? { libraryIdentityError: catalog.libraryIdentityError }
      : {}),
  };
}

export async function addDesktopAssetLibraryDirectory(): Promise<DesktopAssetLibrarySettings | null> {
  return (await requireBridge().invoke(
    'desktop.asset-library.add-directory',
  )) as DesktopAssetLibrarySettings | null;
}

export async function removeDesktopAssetLibraryDirectory(
  directory: string,
): Promise<DesktopAssetLibrarySettings> {
  return (await requireBridge().invoke('desktop.asset-library.remove-directory', {
    directory,
  })) as DesktopAssetLibrarySettings;
}

/** Stores a checksum-bound WAV project reference without changing the shared library catalog. */
export async function storeDesktopSpeechReference(input: {
  readonly id: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: object;
  readonly original: Uint8Array;
}): Promise<void> {
  const value = await requireBridge().invoke('desktop.media.asset.store-speech-reference', {
    ...input,
    kind: 'audio',
  });
  if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== input.id)
    throw new Error('The selected reference could not be imported.');
}

/**
 * Opens the asset library folder in the OS file browser. The desktop decides
 * which folder that is; the renderer never names a path.
 */
export async function openDesktopAssetLibraryDirectory(): Promise<void> {
  await requireBridge().invoke('desktop.asset-library.open-directory');
}

/**
 * Formats a local asset relative path or ID to the joy-asset:// protocol for instant local streaming.
 */
export function resolveDesktopAssetUrl(relativePathOrId: string): string {
  const alreadyUrl = /^joy-asset:\/\/library\/?/.test(relativePathOrId);
  const clean = relativePathOrId.replace(/^joy-asset:\/\/library\/?/, '').replace(/^\/+/, '');
  const encodedPath = clean
    .split('/')
    // A joy-asset URL is already encoded; a plain relative path is not (a file name may hold a real "%").
    .map((segment) => encodeURIComponent(alreadyUrl ? decodeSegment(segment) : segment))
    .join('/');
  return `joy-asset://library/${encodedPath}`;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Materialize a selected catalog item only after matching its exact root-bound original. */
export async function readDesktopLibraryOriginal(
  witness: string,
  asset: {
    readonly id: string;
    readonly kind: string;
    readonly sha256?: string | undefined;
    readonly bytes?: number | undefined;
    readonly displayName: string;
    readonly descriptor: { readonly mimeType: string };
  },
): Promise<File> {
  const fail = () => new Error('The library original is unavailable or changed.');
  const bridge = requireBridge();
  if (
    window.location.origin !== 'joy-media-app://renderer' ||
    !bridge.channels.includes('desktop.asset-library.read-original') ||
    typeof witness !== 'string' ||
    witness.length < 1 ||
    !/^joylib-[a-f0-9]{64}$/u.test(asset.id) ||
    asset.sha256 !== asset.id.slice('joylib-'.length) ||
    !Number.isSafeInteger(asset.bytes) ||
    Number(asset.bytes) < 1 ||
    Number(asset.bytes) > 32 * 1024 * 1024
  )
    throw fail();
  const reply = await bridge.invoke('desktop.asset-library.read-original', {
    witness,
    assetId: asset.id,
  });
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw fail();
  const value = reply as Record<string, unknown>;
  if (
    !(value.data instanceof Uint8Array) ||
    value.data.byteLength !== asset.bytes ||
    value.sha256 !== asset.sha256 ||
    value.kind !== asset.kind ||
    value.mimeType !== asset.descriptor.mimeType
  )
    throw fail();
  const copy = new Uint8Array(value.data);
  const actual = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer)),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  if (actual !== asset.sha256) throw fail();
  return new File([copy], asset.displayName, { type: asset.descriptor.mimeType });
}

export type StockProviderId = 'pexels' | 'pixabay' | 'unsplash' | 'coverr';
export type StockMediaKind = 'image' | 'video';
export type StockSearchKind = 'all' | StockMediaKind;

export interface DesktopStockProviderStatus {
  readonly id: StockProviderId;
  readonly label: string;
  readonly supports: readonly StockMediaKind[];
  readonly configured: boolean;
  readonly source: 'stored' | 'env' | 'none';
  readonly docsUrl: string;
}

export interface DesktopStockAssetItem {
  readonly id: string;
  readonly provider: StockProviderId;
  readonly providerAssetId: string;
  readonly kind: StockMediaKind;
  readonly title: string;
  readonly author: string;
  readonly authorUrl?: string | undefined;
  readonly sourceUrl?: string | undefined;
  readonly thumbnailToken: string;
  readonly thumbnailFallbackToken?: string | undefined;
  readonly previewToken: string;
  readonly width: number;
  readonly height: number;
  readonly durationSec?: number | undefined;
  readonly mimeType: string;
  readonly tags: readonly string[];
}

export interface DesktopStockProviderError {
  readonly provider: StockProviderId;
  readonly message: string;
}

export interface DesktopStockSearchResult {
  readonly query: string;
  readonly kind: StockSearchKind;
  readonly page: number;
  readonly items: readonly DesktopStockAssetItem[];
  readonly configuredProviders: readonly StockProviderId[];
  readonly providerErrors: readonly DesktopStockProviderError[];
}

export interface DesktopStockDownloadResult {
  readonly stockId: string;
  readonly provider: StockProviderId;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly kind: StockMediaKind;
  readonly displayName: string;
  readonly mimeType: string;
  readonly relativePath: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number | undefined;
  readonly alreadyInLibrary: boolean;
  readonly attributionTracked?: boolean | undefined;
  readonly attribution: {
    readonly provider: StockProviderId;
    readonly author: string;
    readonly authorUrl?: string | undefined;
    readonly sourceUrl?: string | undefined;
  };
}

export const DESKTOP_STOCK_PROVIDERS: readonly {
  readonly id: StockProviderId;
  readonly label: string;
  readonly supports: readonly StockMediaKind[];
  readonly homeUrl: string;
}[] = [
  {
    id: 'pexels',
    label: 'Pexels',
    supports: ['image', 'video'],
    homeUrl: 'https://www.pexels.com',
  },
  {
    id: 'pixabay',
    label: 'Pixabay',
    supports: ['image', 'video'],
    homeUrl: 'https://pixabay.com',
  },
  { id: 'unsplash', label: 'Unsplash', supports: ['image'], homeUrl: 'https://unsplash.com' },
  { id: 'coverr', label: 'Coverr', supports: ['video'], homeUrl: 'https://coverr.co' },
];

export function hasDesktopStockBridge(): boolean {
  if (!isDesktopHost()) return false;
  const channels = window.joyDesktop?.channels;
  return Array.isArray(channels) && channels.includes('desktop.stock.list-providers');
}

export function buildStockPreviewUrl(token: string): string {
  return `joy-stock-preview://media/${encodeURIComponent(token)}`;
}

export async function listDesktopStockProviders(): Promise<readonly DesktopStockProviderStatus[]> {
  return (await requireBridge().invoke(
    'desktop.stock.list-providers',
  )) as readonly DesktopStockProviderStatus[];
}

export async function setDesktopStockProviderKey(
  provider: StockProviderId,
  apiKey: string,
): Promise<DesktopStockProviderStatus> {
  return (await requireBridge().invoke('desktop.stock.set-key', {
    provider,
    apiKey,
  })) as DesktopStockProviderStatus;
}

export async function removeDesktopStockProviderKey(
  provider: StockProviderId,
): Promise<DesktopStockProviderStatus> {
  return (await requireBridge().invoke('desktop.stock.remove-key', {
    provider,
  })) as DesktopStockProviderStatus;
}

export async function testDesktopStockProviderKey(
  provider: StockProviderId,
  apiKey?: string,
): Promise<{ readonly ok: boolean; readonly provider: StockProviderId; readonly message: string }> {
  return (await requireBridge().invoke('desktop.stock.test-key', {
    provider,
    ...(apiKey === undefined || apiKey.trim().length === 0 ? {} : { apiKey: apiKey.trim() }),
  })) as { readonly ok: boolean; readonly provider: StockProviderId; readonly message: string };
}

export async function searchDesktopStockAssets(params: {
  readonly query: string;
  readonly kind?: StockSearchKind | undefined;
  readonly provider?: 'all' | StockProviderId | undefined;
  readonly limit?: number | undefined;
  readonly page?: number | undefined;
}): Promise<DesktopStockSearchResult> {
  return (await requireBridge().invoke('desktop.stock.search', {
    query: params.query,
    ...(params.kind === undefined ? {} : { kind: params.kind }),
    ...(params.provider === undefined ? {} : { provider: params.provider }),
    ...(params.limit === undefined ? {} : { limit: params.limit }),
    ...(params.page === undefined ? {} : { page: params.page }),
  })) as DesktopStockSearchResult;
}

export async function searchDesktopStockPage(params: {
  readonly query: string;
  readonly kind: StockSearchKind;
  readonly provider: 'all' | StockProviderId;
  readonly limit: number;
  readonly searchId: string;
  readonly cursor?: string;
}): Promise<DesktopStockSearchResult & { readonly nextCursor?: string }> {
  return (await requireBridge().invoke(
    'desktop.stock.search-page',
    params,
  )) as DesktopStockSearchResult & { readonly nextCursor?: string };
}

export async function cancelDesktopStockSearch(searchId: string): Promise<void> {
  await requireBridge().invoke('desktop.stock.cancel-search', searchId);
}

export async function downloadDesktopStockAsset(
  stockId: string,
  options?: { readonly requestId?: string | undefined },
): Promise<DesktopStockDownloadResult> {
  const requestId = options?.requestId?.trim();
  return (await requireBridge().invoke('desktop.stock.download', {
    stockId,
    ...(requestId !== undefined && requestId.length > 0 ? { requestId } : {}),
  })) as DesktopStockDownloadResult;
}

export async function cancelDesktopStockDownload(requestId: string): Promise<boolean> {
  const bridge = requireBridge();
  if (
    Array.isArray(bridge.channels) &&
    !bridge.channels.includes('desktop.stock.cancel-download')
  ) {
    return false;
  }
  const result = (await bridge.invoke('desktop.stock.cancel-download', { requestId })) as
    { readonly cancelled?: boolean } | undefined;
  return result?.cancelled === true;
}

export async function openDesktopStockAttribution(
  provider: StockProviderId,
  url: string,
): Promise<void> {
  await requireBridge().invoke('desktop.stock.open-attribution', {
    provider,
    url,
  });
}

export interface DesktopPersonalProviderAccountOption {
  readonly accountRefId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly discoveredTools?: readonly string[] | undefined;
  readonly creditSummary?: string | undefined;
}

export interface DesktopPersonalProviderEntry {
  readonly providerId: 'runway' | 'kling';
  readonly displayName: string;
  readonly status:
    'connected' | 'disconnected' | 'reauth-required' | 'unsupported' | 'hold-disabled';
  readonly activeAccountRefId?: string | undefined;
  readonly accounts: readonly DesktopPersonalProviderAccountOption[];
  readonly oauthDisclosure: string;
  readonly creditDisclosure: string;
  readonly reason?: string | undefined;
}

export async function listDesktopPersonalProviders(): Promise<
  readonly DesktopPersonalProviderEntry[]
> {
  const data = await requireBridge().invoke('desktop.personal-providers.list');
  return Array.isArray(data) ? (data as readonly DesktopPersonalProviderEntry[]) : [];
}

/** Dispatched when WanGP local bridges or personal visual providers (Runway/Kling) change. */
export const GENERATION_PROVIDERS_CHANGED_EVENT = 'joy:generation-providers-changed';

function notifyGenerationProvidersChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(GENERATION_PROVIDERS_CHANGED_EVENT));
  }
}

export async function connectDesktopPersonalProvider(
  providerId: 'runway' | 'kling' | 'wangp',
): Promise<DesktopPersonalProviderEntry> {
  const result = (await requireBridge().invoke('desktop.personal-providers.connect', {
    providerId,
  })) as DesktopPersonalProviderEntry;
  notifyGenerationProvidersChanged();
  return result;
}

export async function refreshDesktopPersonalProvider(
  providerId: 'runway' | 'kling',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  return (await requireBridge().invoke('desktop.personal-providers.refresh', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
}

export async function reconnectDesktopPersonalProvider(
  providerId: 'runway' | 'kling',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  const result = (await requireBridge().invoke('desktop.personal-providers.reconnect', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
  notifyGenerationProvidersChanged();
  return result;
}

export async function switchDesktopPersonalProviderAccount(
  providerId: 'runway' | 'kling',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  const result = (await requireBridge().invoke('desktop.personal-providers.switch', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
  notifyGenerationProvidersChanged();
  return result;
}

export async function disconnectDesktopPersonalProvider(
  providerId: 'runway' | 'kling' | 'wangp',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  const result = (await requireBridge().invoke('desktop.personal-providers.disconnect', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
  notifyGenerationProvidersChanged();
  return result;
}

export type DesktopPersonalGenerationProviderId = 'runway' | 'kling' | 'wangp';

export interface DesktopPersonalGenerationModel {
  readonly modelId: string;
  readonly displayName: string;
  readonly mediaKind: 'image' | 'video';
  readonly supportsImageConditioning: boolean;
  readonly aspectRatios?: readonly string[] | undefined;
  readonly durationsSeconds?: readonly number[] | undefined;
  readonly allowedResolutions?: readonly string[] | undefined;
  readonly resolutionBudget?: string | undefined;
  readonly isTemplate?: boolean | undefined;
  readonly pricingSource?:
    'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
}

export interface DesktopPersonalGenerationDiscovery {
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly discoveredAt: string;
  readonly models: readonly DesktopPersonalGenerationModel[];
  readonly eligibleBalanceKnown: boolean;
  readonly eligibleBalanceUnits?: number | undefined;
  readonly balanceUnitLabel?: string | undefined;
}

export interface DesktopPersonalGenerationPreflightMeta {
  readonly canvasDimensions?: string | undefined;
  readonly windowPlan?: string | undefined;
  readonly queueDepth?: number | undefined;
}

export interface DesktopPersonalGenerationQuote {
  readonly durableJobId: string;
  readonly approvedRootId?: string | undefined;
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
  readonly quote:
    | {
        readonly known: true;
        readonly quoteId: string;
        readonly estimatedCredits: number;
        readonly upperBoundCredits?: number | undefined;
        readonly unitLabel: string;
        readonly pricingSource?:
          'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
        readonly blocksCharge: false;
        readonly preflightMeta?: DesktopPersonalGenerationPreflightMeta | undefined;
      }
    | {
        readonly known: false;
        readonly reason: string;
        readonly blocksCharge: true;
      };
  readonly approvalDigest: string;
}

export interface DesktopPersonalGenerationJob {
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly originalAccountRefId: string;
  readonly originalConnectionGeneration: number;
  readonly approvalDigest: string;
  readonly estimatedCredits?: number | undefined;
  readonly unitLabel?: string | undefined;
  readonly pricingSource?:
    'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
  readonly blocksCharge?: boolean | undefined;
  readonly phase:
    | 'queued'
    | 'submitting'
    | 'uncertain-send'
    | 'polling'
    | 'downloading'
    | 'importing'
    | 'completed'
    | 'cancelled'
    | 'failed';
  readonly providerTaskRef?: string | undefined;
  readonly progressPercent?: number | undefined;
  readonly safeError?: string | undefined;
  readonly importedOutputs: readonly {
    readonly outputIndex: number;
    readonly sha256: string;
    readonly bytes: number;
    readonly localPath: string;
    readonly libraryAssetId: string;
    readonly mediaKind: 'image' | 'video';
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly durationSec?: number | undefined;
  }[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export async function discoverDesktopPersonalGeneration(
  providerId: DesktopPersonalGenerationProviderId,
): Promise<DesktopPersonalGenerationDiscovery> {
  return (await requireBridge().invoke('desktop.personal-generation.discover', {
    providerId,
  })) as DesktopPersonalGenerationDiscovery;
}

export async function quoteDesktopPersonalGeneration(input: {
  readonly projectId: string;
  readonly approvedRootId?: string | undefined;
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
}): Promise<DesktopPersonalGenerationQuote> {
  return (await requireBridge().invoke(
    'desktop.personal-generation.quote',
    input,
  )) as DesktopPersonalGenerationQuote;
}

export async function submitDesktopPersonalGeneration(input: {
  readonly durableJobId: string;
  readonly projectId: string;
  readonly approvedRootId: string;
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly templateId?: string | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly loraPreset?: string | undefined;
  readonly startImageRef?: string | undefined;
  readonly endImageRef?: string | undefined;
  readonly referenceAssetRefs?: readonly string[] | undefined;
  readonly quoteId?: string | undefined;
  readonly estimatedCredits?: number | undefined;
  readonly pricingSource?:
    'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown' | undefined;
  readonly blocksCharge?: boolean | undefined;
  readonly approvalDigest: string;
}): Promise<DesktopPersonalGenerationJob> {
  return (await requireBridge().invoke(
    'desktop.personal-generation.submit',
    input,
  )) as DesktopPersonalGenerationJob;
}

export async function stageDesktopPersonalGenerationFrame(
  dataUrl: string,
  label?: string,
): Promise<{ readonly refId: string; readonly label: string }> {
  return (await requireBridge().invoke('desktop.personal-generation.stage-frame', {
    dataUrl,
    ...(label !== undefined ? { label } : {}),
  })) as { readonly refId: string; readonly label: string };
}

// ===== Local Open-Weight Model Bridges (Strata LLM + WanGP Visuals, v1.2.3) =====

export interface DesktopLocalBridgesSnapshot {
  readonly config: LocalBridgesConfig;
  readonly hasStrataApiKey: boolean;
  readonly hasWangpBearerToken: boolean;
}

export interface DesktopStrataModelInfo {
  readonly id: string;
  readonly name: string;
  readonly contextLength?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly modalities?: readonly string[] | undefined;
}

export interface DesktopStrataInspectResponse {
  readonly inspection: {
    readonly ok: true;
    readonly loaded: boolean;
    readonly origin: string;
    readonly baseUrl: string;
    readonly models: readonly DesktopStrataModelInfo[];
    readonly capabilities: {
      readonly supportsTools: boolean;
      readonly supportsParallelToolCalls: boolean;
      readonly supportsVision: boolean;
      readonly isSleeping: boolean;
    };
    readonly healthStatus?: string | undefined;
  };
  readonly config: LocalBridgesConfig;
}

export type DesktopStrataControlAction = 'load' | 'unload' | 'vram-shrink' | 'vram-restore';

export interface DesktopStrataControlResponse {
  readonly control: {
    readonly ok: true;
    readonly action: DesktopStrataControlAction;
    readonly status: number;
    readonly message?: string | undefined;
  };
  readonly config: LocalBridgesConfig;
}

export async function getDesktopLocalBridges(): Promise<DesktopLocalBridgesSnapshot> {
  return (await requireBridge().invoke('desktop.local-bridges.get')) as DesktopLocalBridgesSnapshot;
}

export async function saveDesktopLocalBridges(
  config: LocalBridgesConfig,
): Promise<DesktopLocalBridgesSnapshot> {
  const result = (await requireBridge().invoke(
    'desktop.local-bridges.save',
    config,
  )) as DesktopLocalBridgesSnapshot;
  notifyGenerationProvidersChanged();
  return result;
}

export async function setDesktopLocalBridgeSecret(
  bridge: 'strata' | 'wangp',
  secret: string,
): Promise<{
  readonly bridge: 'strata' | 'wangp';
  readonly hasStrataApiKey: boolean;
  readonly hasWangpBearerToken: boolean;
}> {
  return (await requireBridge().invoke('desktop.local-bridges.set-secret', {
    bridge,
    secret,
  })) as {
    readonly bridge: 'strata' | 'wangp';
    readonly hasStrataApiKey: boolean;
    readonly hasWangpBearerToken: boolean;
  };
}

export async function clearDesktopLocalBridgeSecret(bridge: 'strata' | 'wangp'): Promise<{
  readonly bridge: 'strata' | 'wangp';
  readonly hasStrataApiKey: boolean;
  readonly hasWangpBearerToken: boolean;
}> {
  return (await requireBridge().invoke('desktop.local-bridges.clear-secret', {
    bridge,
  })) as {
    readonly bridge: 'strata' | 'wangp';
    readonly hasStrataApiKey: boolean;
    readonly hasWangpBearerToken: boolean;
  };
}

export async function inspectDesktopStrataBridge(input?: {
  readonly baseUrl?: string | undefined;
  readonly allowLan?: boolean | undefined;
}): Promise<DesktopStrataInspectResponse> {
  return (await requireBridge().invoke(
    'desktop.local-bridges.inspect-strata',
    input ?? {},
  )) as DesktopStrataInspectResponse;
}

export async function controlDesktopStrataBridge(
  action: DesktopStrataControlAction,
  reserveMib?: number,
): Promise<DesktopStrataControlResponse> {
  return (await requireBridge().invoke('desktop.local-bridges.control-strata', {
    action,
    ...(reserveMib !== undefined ? { reserveMib } : {}),
  })) as DesktopStrataControlResponse;
}

export async function listDesktopPersonalGenerationJobs(): Promise<
  readonly DesktopPersonalGenerationJob[]
> {
  const data = await requireBridge().invoke('desktop.personal-generation.list-jobs');
  return Array.isArray(data) ? (data as readonly DesktopPersonalGenerationJob[]) : [];
}

export async function cancelDesktopPersonalGenerationJob(
  durableJobId: string,
  mode: 'cancel' | 'stop-tracking',
): Promise<DesktopPersonalGenerationJob> {
  return (await requireBridge().invoke('desktop.personal-generation.cancel-or-stop', {
    durableJobId,
    mode,
  })) as DesktopPersonalGenerationJob;
}

export async function retryDesktopPersonalGenerationDownload(
  durableJobId: string,
): Promise<DesktopPersonalGenerationJob> {
  return (await requireBridge().invoke('desktop.personal-generation.retry-download', {
    durableJobId,
  })) as DesktopPersonalGenerationJob;
}

export async function reconcileDesktopPersonalGenerationJob(
  durableJobId: string,
): Promise<DesktopPersonalGenerationJob> {
  return (await requireBridge().invoke('desktop.personal-generation.reconcile', {
    durableJobId,
  })) as DesktopPersonalGenerationJob;
}

// ===== Desktop Telegram Continuation Bridge (v1, Desktop-only, OFF by default) =====

export const DESKTOP_TELEGRAM_CONTRACT_VERSION = 1 as const;

export type DesktopTelegramApprovalMode = 'off' | 'auto-safe' | 'auto-all';
export type DesktopTelegramEditRiskLevel = 'safe-addition' | 'review-required' | 'destructive';

export interface DesktopTelegramEditProposalPublicSummary {
  readonly proposalId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly compositionId: string;
  readonly planDigest: string;
  readonly riskLevel: DesktopTelegramEditRiskLevel;
  readonly destructive: boolean;
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
  readonly status:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'expired'
    | 'stale'
    | 'cancelled'
    | 'committed'
    | 'failed';
  readonly expiresAtMs: number;
  readonly createdAt: string;
}

export type DesktopTelegramProposalDecisionResult =
  | {
      readonly ok: true;
      readonly outcome: 'committed' | 'rejected';
      readonly messageId?: string;
      readonly commitReceiptId?: string;
      readonly resultingRevision?: string;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly code: 'ALREADY_DECIDED' | 'EXPIRED' | 'STALE' | 'UNAUTHORIZED' | 'FAILED';
      readonly message: string;
    };

export type DesktopTelegramIntent =
  | { readonly kind: 'list' }
  | { readonly kind: 'select'; readonly grantId: string }
  | {
      readonly kind: 'prompt';
      readonly bindingId: string;
      readonly text: string;
      readonly approvalModeAtReceipt?: DesktopTelegramApprovalMode;
    }
  | { readonly kind: 'status'; readonly bindingId: string }
  | { readonly kind: 'detach'; readonly bindingId: string }
  | {
      readonly kind: 'stop';
      readonly bindingId: string;
      readonly runId: string;
      readonly epoch: number;
    }
  | {
      readonly kind: 'commit-proposal';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly planDigest: string;
      readonly baseBrowserRevision: string;
      readonly baseNativeRevision: string;
      readonly decisionSurface: 'telegram' | 'desktop';
      readonly autoApplied?: boolean;
    }
  | {
      readonly kind: 'reject-proposal';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly reason: 'rejected' | 'expired' | 'stale' | 'cancelled' | 'stopped' | 'detached';
      readonly decisionSurface: 'telegram' | 'desktop' | 'system';
    }
  | {
      readonly kind: 'control';
      readonly bindingId: string;
      readonly action:
        | 'list-models'
        | 'set-model'
        | 'list-efforts'
        | 'set-effort'
        | 'compact'
        | 'compact-reset-acp'
        | 'set-goal'
        | 'get-goal'
        | 'clear-goal'
        | 'btw'
        | 'history'
        | 'rename'
        | 'branch'
        | 'context'
        | 'usage'
        | 'undo-preview'
        | 'undo-apply';
      readonly value?: string;
      readonly expectedValue?: string;
      readonly previousValue?: string | null;
      readonly rollbackToken?: string;
    }
  | {
      readonly kind: 'control';
      readonly bindingId: string;
      readonly action: 'rename-rollback';
      readonly value?: string;
      readonly expectedValue?: string;
      readonly previousValue?: string | null;
      readonly rollbackToken: string;
    };

export interface DesktopTelegramChannelRequest {
  readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly intent: DesktopTelegramIntent;
}

export type DesktopTelegramChannelRefusalCode =
  | 'NO_OPEN_PROJECT'
  | 'NOT_REGISTERED'
  | 'STALE_GENERATION'
  | 'GRANT_NOT_FOUND'
  | 'GRANT_REVOKED'
  | 'SESSION_ARCHIVED'
  | 'SESSION_MISSING'
  | 'PROJECT_MISMATCH'
  | 'DESKTOP_BUSY'
  | 'REMOTE_BUSY'
  | 'NO_ACTIVE_BINDING'
  | 'BINDING_MISMATCH'
  | 'RUN_NOT_OWNED'
  | 'NO_ACTIVE_RUN'
  | 'LOCAL_ONLY_POLICY'
  | 'MODEL_UNAVAILABLE'
  | 'CAPACITY_EXHAUSTED'
  | 'UNSAFE_INPUT'
  | 'PROPOSAL_NOT_FOUND'
  | 'PROPOSAL_STALE'
  | 'EDITOR_DIRTY'
  | 'EXPORT_IN_PROGRESS'
  | 'EDIT_NOT_PERMITTED'
  | 'INTERNAL_ERROR';

export interface DesktopTelegramAuthorizedSessionAlias {
  readonly grantId: string;
  readonly alias: string;
  readonly modelLabel: string;
  readonly routeKind?: 'provider' | 'acp';
  readonly continuationMode?: DesktopAcpContinuationMode;
  readonly policy?: DesktopTelegramRoutePolicy;
  readonly allowAutoSafeAdditions?: boolean;
}

export type DesktopTelegramChannelOutcome =
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'session-list';
      readonly sessions: readonly DesktopTelegramAuthorizedSessionAlias[];
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'selected';
      readonly bindingId: string;
      readonly grantId: string;
      readonly alias: string;
      readonly modelLabel: string;
      readonly routeKind?: 'provider' | 'acp';
      readonly continuationMode?: DesktopAcpContinuationMode;
      readonly policy?: DesktopTelegramRoutePolicy;
      readonly allowAutoSafeAdditions?: boolean;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'status';
      readonly state: 'idle' | 'running' | 'paused' | 'detached';
      readonly alias?: string;
      readonly runId?: string;
      readonly epoch?: number;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'detached';
      readonly bindingId: string;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'stopped';
      readonly bindingId: string;
      readonly runId: string;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'prompt-accepted';
      readonly bindingId: string;
      readonly runId: string;
      readonly epoch: number;
      readonly userMessageId: string;
      readonly assistantMessageId: string;
      readonly stage: 'user-saved' | 'dispatch-started' | 'reply-saved';
      readonly savedOutcomeKind?: 'answer' | 'refusal' | 'interruption' | 'committed-edit';
      readonly terminalOperationId?: string;
      readonly commitReceiptId?: string;
      readonly savedReplyHash?: string;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'prompt-completed';
      readonly bindingId: string;
      readonly runId: string;
      readonly messageId: string;
      readonly text: string;
      readonly kindDetail: 'answer' | 'clarification';
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-proposed';
      readonly bindingId: string;
      readonly runId: string;
      readonly proposalId: string;
      readonly compositionId: string;
      readonly baseBrowserRevision: string;
      readonly baseNativeRevision: string;
      readonly planDigest: string;
      readonly riskLevel: DesktopTelegramEditRiskLevel;
      readonly destructive: boolean;
      readonly summary: string;
      readonly details: readonly string[];
      readonly approveLabel: string;
      readonly expiresAtMs: number;
      readonly userMessageId: string;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-committed';
      readonly bindingId: string;
      readonly runId: string;
      readonly proposalId: string;
      readonly messageId: string;
      readonly commitReceiptId: string;
      readonly resultingRevision: string;
      readonly receiptText: string;
      readonly autoApplied: boolean;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'edit-rejected';
      readonly bindingId: string;
      readonly proposalId: string;
      readonly messageId?: string;
      readonly reason:
        'rejected' | 'expired' | 'stale' | 'cancelled' | 'stopped' | 'detached' | 'conflict';
      readonly text: string;
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'control-result';
      readonly bindingId: string;
      readonly action: string;
      readonly text: string;
      readonly updatedModelId?: string;
      readonly updatedModelLabel?: string;
      readonly updatedEffort?: string;
      readonly updatedContinuationMode?: 'exact' | 'history';
      readonly updatedAlias?: string;
      readonly previousDesktopTitle?: string | null;
      readonly renameRollbackToken?: string;
      readonly rollbackStatus?: 'reverted' | 'skipped-newer-rename';
      readonly activeGoal?: string | null;
      readonly canCompactResetAcp?: boolean;
      readonly undoAvailable?: boolean;
      readonly undoSummary?: string;
      readonly undoToken?: string;
      readonly options?: readonly {
        readonly id: string;
        readonly label: string;
        readonly active?: boolean;
      }[];
    }
  | {
      readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
      readonly requestId: string;
      readonly editorGeneration: number;
      readonly kind: 'refused';
      readonly code: DesktopTelegramChannelRefusalCode;
      readonly message: string;
      readonly hostSummary?: string;
    };

export interface DesktopTelegramPendingSender {
  readonly chatId: string;
  readonly senderId: string;
  readonly senderLabel: string;
}

export interface DesktopTelegramPairingChallengeSnapshot {
  readonly status: 'idle' | 'challenge-active' | 'awaiting-confirmation';
  readonly challengeId?: string;
  readonly confirmationCode?: string;
  readonly expiresAtMs?: number;
  readonly pendingSender?: DesktopTelegramPendingSender;
}

export interface DesktopTelegramStatus {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pauseReason?: 'manual' | 'local-only';
  readonly connected: boolean;
  readonly polling: boolean;
  readonly localOnly: boolean;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly editorRegistered: boolean;
  readonly bot?: {
    readonly id: string;
    readonly username?: string;
    readonly firstName: string;
  };
  readonly pairing: {
    readonly confirmed: boolean;
    readonly pairingId?: string;
    readonly senderLabel?: string;
    readonly pairedAt?: string;
    readonly challenge: DesktopTelegramPairingChallengeSnapshot;
  };
  readonly activeBinding?: {
    readonly bindingId: string;
    readonly grantId: string;
    readonly alias: string;
    readonly modelLabel: string;
    readonly running: boolean;
    readonly policy?: DesktopTelegramRoutePolicy;
    readonly allowAutoSafeAdditions?: boolean;
    readonly approvalMode?: DesktopTelegramApprovalMode;
  };
  readonly pendingProposals?: readonly DesktopTelegramEditProposalPublicSummary[];
  readonly activeGrantCount: number;
  readonly lastError?: {
    readonly code: string;
    readonly message: string;
  };
}

export type DesktopTelegramConnectErrorCode =
  | 'ENCRYPTION_UNAVAILABLE'
  | 'LOCAL_ONLY_POLICY'
  | 'INVALID_TOKEN'
  | 'UNAUTHORIZED'
  | 'WEBHOOK_PRESENT'
  | 'BOT_MISSING_USERNAME'
  | 'BOT_ALREADY_OWNED'
  | 'NETWORK_ERROR'
  | 'UNAVAILABLE';

export type DesktopTelegramConnectResult =
  | {
      readonly ok: true;
      readonly bot: { readonly id: string; readonly username: string; readonly firstName: string };
      readonly tokenReplaced: boolean;
    }
  | {
      readonly ok: false;
      readonly code: DesktopTelegramConnectErrorCode;
      readonly message: string;
    };

export type DesktopTelegramBeginPairingResult =
  | {
      readonly ok: true;
      readonly challengeId: string;
      readonly startToken: string;
      readonly deepLinkUrl: string;
      readonly confirmationCode: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly code: 'INVALID_BOT_USERNAME' | 'CHALLENGE_RATE_LIMITED' | 'UNAVAILABLE';
      readonly message: string;
    };

export type DesktopTelegramConfirmPairingResult =
  | {
      readonly ok: true;
      readonly pairing: {
        readonly chatId: string;
        readonly senderId: string;
        readonly senderLabel: string;
        readonly confirmedAtMs: number;
      };
    }
  | {
      readonly ok: false;
      readonly code: 'NO_PENDING_PAIRING' | 'CHALLENGE_EXPIRED' | 'CODE_MISMATCH' | 'UNAVAILABLE';
      readonly message: string;
    };

export type DesktopAcpAdapterKind = 'cli-stream-json' | 'acp-stdio';
export type DesktopAcpContinuationMode = 'exact' | 'history';
export type DesktopAcpBindingStatus = 'verified' | 'quarantined' | 'revoked';
export type DesktopTelegramRoutePolicy = 'replies-only' | 'timeline-editing';

export interface DesktopAcpPromptBindingScope {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly configGeneration?: number | undefined;
}

/** Opaque renderer-safe summary of a durable main-process ACP binding (never exposes upstreamSessionId or paths). */
export interface DesktopAcpBindingPublicSummary {
  readonly bindingRefId: string;
  readonly bindingRevision: number;
  readonly agentId: AcpAgentId;
  readonly adapterKind: DesktopAcpAdapterKind;
  readonly modelId: string;
  readonly effort?: string | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly continuationMode: DesktopAcpContinuationMode;
  readonly status: DesktopAcpBindingStatus;
  readonly quarantineReason?: string | undefined;
  readonly configGeneration: number;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string | undefined;
}

export interface DesktopAcpBindingInspectRequest {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
}

export interface DesktopAcpBindingInspectionResult {
  readonly agentId: AcpAgentId;
  readonly adapterKind?: DesktopAcpAdapterKind | undefined;
  readonly continuationMode: 'exact' | 'history' | 'unavailable';
  /** Opaque handle safe outside main; never a raw upstream session ID or path. */
  readonly bindingRefId?: string | undefined;
  readonly bindingRevision?: number | undefined;
  readonly configGeneration: number;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly reason?: string | undefined;
  readonly supportsRemotePlanOnly: boolean;
  readonly exactResumeSupported: boolean;
  readonly historyContinuationSupported: boolean;
  readonly binding?: DesktopAcpBindingPublicSummary | undefined;
}

export interface DesktopTelegramApprovedProviderRoute {
  /** Optional for legacy persisted engine grants; never inferred as ACP. */
  readonly engineKind?: 'provider';
  readonly connectionId: string;
  readonly profileId?: string;
  readonly provider: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly policy?: DesktopTelegramRoutePolicy;
  readonly allowAutoSafeAdditions?: boolean;
}

export interface DesktopTelegramApprovedAcpRoute {
  readonly engineKind: 'acp';
  readonly acpAgentId: AcpAgentId;
  readonly adapterKind: DesktopAcpAdapterKind;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly effort?: string;
  readonly configGeneration: number;
  /** Opaque binding reference from main (required in 'exact' mode; optional in 'history' mode). */
  readonly bindingRefId?: string;
  readonly bindingRevision?: number;
  readonly continuationMode: DesktopAcpContinuationMode;
  readonly policy: DesktopTelegramRoutePolicy;
  readonly allowAutoSafeAdditions?: boolean;
}

export type DesktopTelegramApprovedRoute =
  DesktopTelegramApprovedProviderRoute | DesktopTelegramApprovedAcpRoute;

export function isDesktopTelegramApprovedAcpRoute(
  route: DesktopTelegramApprovedRoute | undefined,
): route is DesktopTelegramApprovedAcpRoute {
  return route !== undefined && route.engineKind === 'acp';
}

export function isDesktopTelegramApprovedProviderRoute(
  route: DesktopTelegramApprovedRoute | undefined,
): route is DesktopTelegramApprovedProviderRoute {
  return (
    route !== undefined &&
    (route.engineKind === undefined || route.engineKind === 'provider') &&
    'connectionId' in route &&
    'provider' in route
  );
}

export interface DesktopTelegramRemoteAcpExecuteRequest {
  readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly grantId: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly promptText: string;
  /** Screened bounded history text; allowed ONLY when the pinned grant uses continuationMode: 'history'. */
  readonly historyContextText?: string | undefined;
  /** Minimal read-only opaque-handle composition snapshot JSON; allowed ONLY when policy === 'timeline-editing'. */
  readonly compositionSnapshotJson?: string | undefined;
}

export type DesktopTelegramRemoteAcpExecuteErrorCode =
  | 'UNAUTHORIZED'
  | 'STALE_GENERATION'
  | 'LOCAL_ONLY_POLICY'
  | 'GRANT_REVOKED'
  | 'MODEL_UNAVAILABLE'
  | 'RESUME_FAILED'
  | 'BUSY'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'TIMEOUT'
  | 'EMPTY_RESPONSE'
  | 'INTERNAL_ERROR';

export type DesktopTelegramRemoteAcpExecuteResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly kindDetail: 'answer' | 'clarification';
      readonly continuationMode: DesktopAcpContinuationMode;
      readonly bindingRefId?: string | undefined;
      readonly bindingRevision?: number | undefined;
      readonly modelId?: string | undefined;
      readonly usageKind: 'unknown';
    }
  | {
      readonly ok: false;
      readonly code: DesktopTelegramRemoteAcpExecuteErrorCode;
      readonly message: string;
      /** Bounded, single-line, host-generated factual summary for completion/verification failures. */
      readonly hostSummary?: string | undefined;
      /** True if upstream execution was started before failure/cancel (ambiguous state/usage). */
      readonly dispatchStarted: boolean;
    };

export interface DesktopTelegramRemoteAcpCancelRequest {
  readonly version: typeof DESKTOP_TELEGRAM_CONTRACT_VERSION;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly bindingId: string;
  readonly runId: string;
  readonly epoch: number;
}

export interface DesktopTelegramRemoteAcpCancelResult {
  readonly cancelled: boolean;
}

export interface DesktopTelegramSessionGrant {
  readonly grantId: string;
  readonly profileId: string;
  readonly botId?: string;
  readonly pairingId?: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: DesktopTelegramApprovedRoute;
  readonly grantGeneration: number;
  readonly status: 'active' | 'revoked';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt?: string;
}

export interface DesktopTelegramShareGrantInput {
  readonly grantId: string;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly approvedRoute: DesktopTelegramApprovedRoute;
}

function getTelegramBridge(channel?: string): DesktopJoyBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const bridge = window.joyDesktop;
  if (bridge === undefined || !Array.isArray(bridge.channels)) return undefined;
  const required = channel ?? 'desktop.telegram.status';
  return bridge.channels.includes(required) ? bridge : undefined;
}

function scrubTelegramTokenFromText(text: string, token?: string): string {
  let out = text
    .replace(
      /https?:\/\/api\.telegram\.org\/bot[^\s/?#]+/gi,
      'https://api.telegram.org/bot[REDACTED]',
    )
    .replace(/\b\d{5,15}(?::|%3A)[A-Za-z0-9_-]{12,128}\b/gi, '[REDACTED]');
  if (token !== undefined && token.length > 0) {
    out = out.split(token).join('[REDACTED]');
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

/** True only inside JOY Media Desktop when the closed Telegram IPC channels are exposed. */
export function isDesktopTelegramAvailable(): boolean {
  return getTelegramBridge('desktop.telegram.status') !== undefined;
}

export async function getDesktopTelegramStatus(): Promise<DesktopTelegramStatus | null> {
  const bridge = getTelegramBridge('desktop.telegram.status');
  if (bridge === undefined) return null;
  try {
    return (await bridge.invoke('desktop.telegram.status')) as DesktopTelegramStatus;
  } catch {
    return null;
  }
}

export async function connectDesktopTelegramBot(
  token: string,
): Promise<DesktopTelegramConnectResult> {
  const bridge = getTelegramBridge('desktop.telegram.connect');
  if (bridge === undefined) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      message: 'Telegram continuation is only available in JOY Media Desktop.',
    };
  }
  const trimmed = token.trim();
  try {
    const result = (await bridge.invoke('desktop.telegram.connect', {
      token: trimmed,
    })) as DesktopTelegramConnectResult;
    if (!result.ok) {
      return {
        ...result,
        message: scrubTelegramTokenFromText(result.message, trimmed),
      };
    }
    return result;
  } catch (error) {
    const raw = error instanceof Error ? error.message : 'Unable to connect Telegram bot.';
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: scrubTelegramTokenFromText(raw, trimmed),
    };
  }
}

export async function pauseDesktopTelegram(): Promise<DesktopTelegramStatus | null> {
  const bridge = getTelegramBridge('desktop.telegram.pause');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.pause')) as DesktopTelegramStatus;
}

export async function resumeDesktopTelegram(): Promise<{
  readonly ok: boolean;
  readonly message?: string;
  readonly status: DesktopTelegramStatus;
} | null> {
  const bridge = getTelegramBridge('desktop.telegram.resume');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.resume')) as {
    readonly ok: boolean;
    readonly message?: string;
    readonly status: DesktopTelegramStatus;
  };
}

export async function disconnectDesktopTelegram(): Promise<DesktopTelegramStatus | null> {
  const bridge = getTelegramBridge('desktop.telegram.disconnect');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.disconnect')) as DesktopTelegramStatus;
}

export async function setDesktopTelegramLocalOnly(
  localOnly: boolean,
): Promise<DesktopTelegramStatus | null> {
  const bridge = getTelegramBridge('desktop.telegram.set-local-only');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.set-local-only', {
    localOnly,
  })) as DesktopTelegramStatus;
}

export async function beginDesktopTelegramPairing(): Promise<DesktopTelegramBeginPairingResult | null> {
  const bridge = getTelegramBridge('desktop.telegram.pairing.begin');
  if (bridge === undefined) return null;
  return (await bridge.invoke(
    'desktop.telegram.pairing.begin',
  )) as DesktopTelegramBeginPairingResult;
}

export async function confirmDesktopTelegramPairing(input: {
  readonly challengeId: string;
  readonly confirmationCode: string;
}): Promise<DesktopTelegramConfirmPairingResult | null> {
  const bridge = getTelegramBridge('desktop.telegram.pairing.confirm');
  if (bridge === undefined) return null;
  return (await bridge.invoke(
    'desktop.telegram.pairing.confirm',
    input,
  )) as DesktopTelegramConfirmPairingResult;
}

export async function cancelDesktopTelegramPairing(): Promise<DesktopTelegramStatus | null> {
  const bridge = getTelegramBridge('desktop.telegram.pairing.cancel');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.pairing.cancel')) as DesktopTelegramStatus;
}

export async function revokeDesktopTelegramPairing(): Promise<{
  readonly revoked: boolean;
  readonly status: DesktopTelegramStatus;
} | null> {
  const bridge = getTelegramBridge('desktop.telegram.pairing.revoke');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.pairing.revoke')) as {
    readonly revoked: boolean;
    readonly status: DesktopTelegramStatus;
  };
}

export async function listDesktopTelegramGrants(scope?: {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
}): Promise<readonly DesktopTelegramSessionGrant[]> {
  const bridge = getTelegramBridge('desktop.telegram.grants.list');
  if (bridge === undefined) return [];
  const data = await bridge.invoke('desktop.telegram.grants.list', scope);
  return Array.isArray(data) ? (data as readonly DesktopTelegramSessionGrant[]) : [];
}

export async function shareDesktopTelegramSession(
  input: DesktopTelegramShareGrantInput,
): Promise<DesktopTelegramSessionGrant | null> {
  const bridge = getTelegramBridge('desktop.telegram.grants.share');
  if (bridge === undefined) return null;
  return (await bridge.invoke(
    'desktop.telegram.grants.share',
    input,
  )) as DesktopTelegramSessionGrant;
}

export async function revokeDesktopTelegramGrant(grantId: string): Promise<{
  readonly revoked: boolean;
  readonly status: DesktopTelegramStatus;
} | null> {
  const bridge = getTelegramBridge('desktop.telegram.grants.revoke');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.grants.revoke', { grantId })) as {
    readonly revoked: boolean;
    readonly status: DesktopTelegramStatus;
  };
}

export async function registerDesktopTelegramEditor(): Promise<{
  readonly ok: true;
  readonly editorGeneration: number;
} | null> {
  const bridge = getTelegramBridge('desktop.telegram.editor.register');
  if (bridge === undefined) return null;
  return (await bridge.invoke('desktop.telegram.editor.register')) as {
    readonly ok: true;
    readonly editorGeneration: number;
  };
}

export async function unregisterDesktopTelegramEditor(): Promise<boolean> {
  const bridge = getTelegramBridge('desktop.telegram.editor.unregister');
  if (bridge === undefined) return false;
  try {
    await bridge.invoke('desktop.telegram.editor.unregister');
    return true;
  } catch {
    return false;
  }
}

export async function notifyDesktopTelegramLocalSwitch(): Promise<boolean> {
  const bridge = getTelegramBridge('desktop.telegram.editor.local-switch');
  if (bridge === undefined) return false;
  try {
    await bridge.invoke('desktop.telegram.editor.local-switch');
    return true;
  } catch {
    return false;
  }
}

export async function sendDesktopTelegramChannelOutcome(
  outcome: DesktopTelegramChannelOutcome,
): Promise<boolean> {
  const bridge = getTelegramBridge('desktop.telegram.channel.outcome');
  if (bridge === undefined) return false;
  try {
    const result = (await bridge.invoke('desktop.telegram.channel.outcome', outcome)) as {
      readonly accepted?: boolean;
    };
    return result?.accepted === true;
  } catch {
    return false;
  }
}

export function subscribeDesktopTelegramChannelRequests(
  listener: (request: DesktopTelegramChannelRequest) => void,
): () => void {
  const bridge = getTelegramBridge('desktop.telegram.channel.outcome');
  if (bridge?.onTelegramChannelRequest === undefined) return () => {};
  return bridge.onTelegramChannelRequest(listener);
}

export function subscribeDesktopTelegramStatus(
  listener: (status: DesktopTelegramStatus) => void,
): () => void {
  const bridge = getTelegramBridge('desktop.telegram.status');
  if (bridge?.onTelegramStatus === undefined) return () => {};
  return bridge.onTelegramStatus(listener);
}

/** True when desktop main exposes durable ACP binding inspection (`desktop.acp.bindings.inspect`). */
export function isDesktopAcpBindingsAvailable(): boolean {
  return getTelegramBridge('desktop.acp.bindings.inspect') !== undefined;
}

/** Inspects opaque durable ACP binding and remote continuation mode for one saved conversation. */
export async function inspectDesktopAcpBinding(
  request: DesktopAcpBindingInspectRequest,
): Promise<DesktopAcpBindingInspectionResult | null> {
  const bridge = getTelegramBridge('desktop.acp.bindings.inspect');
  if (bridge === undefined) return null;
  try {
    return (await bridge.invoke(
      'desktop.acp.bindings.inspect',
      request,
    )) as DesktopAcpBindingInspectionResult;
  } catch {
    return null;
  }
}

/** True when desktop main exposes the authorized Telegram remote ACP broker channels. */
export function isDesktopTelegramAcpAvailable(): boolean {
  return (
    getTelegramBridge('desktop.telegram.acp.execute') !== undefined &&
    getTelegramBridge('desktop.telegram.acp.cancel') !== undefined
  );
}

/**
 * Executes one single-use, main-authorized replies-only remote ACP turn correlated to a real
 * pending Telegram gateway prompt ticket. Never invokes unrestricted `desktop.acp.prompt`.
 */
export async function executeDesktopTelegramAcpTurn(
  request: DesktopTelegramRemoteAcpExecuteRequest,
): Promise<DesktopTelegramRemoteAcpExecuteResult> {
  const bridge = getTelegramBridge('desktop.telegram.acp.execute');
  if (bridge === undefined) {
    return {
      ok: false,
      code: 'MODEL_UNAVAILABLE',
      message: 'Telegram ACP continuation is unavailable in this environment.',
      dispatchStarted: false,
    };
  }
  try {
    const raw = (await bridge.invoke('desktop.telegram.acp.execute', request)) as
      DesktopTelegramRemoteAcpExecuteResult | undefined;
    if (raw === undefined || typeof raw !== 'object' || typeof raw.ok !== 'boolean') {
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Unexpected response from desktop ACP continuation broker.',
        dispatchStarted: true,
      };
    }
    return raw;
  } catch (error) {
    const rawMsg =
      error instanceof Error ? error.message : 'Unable to execute remote ACP continuation.';
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: scrubTelegramTokenFromText(rawMsg),
      dispatchStarted: true,
    };
  }
}

/** Cancels ONLY the phone-owned active remote ACP run matching `(requestId, bindingId, runId, epoch)`. */
export async function cancelDesktopTelegramAcpTurn(
  request: DesktopTelegramRemoteAcpCancelRequest,
): Promise<DesktopTelegramRemoteAcpCancelResult> {
  const bridge = getTelegramBridge('desktop.telegram.acp.cancel');
  if (bridge === undefined) return { cancelled: false };
  try {
    const raw = (await bridge.invoke('desktop.telegram.acp.cancel', request)) as
      DesktopTelegramRemoteAcpCancelResult | undefined;
    return { cancelled: raw?.cancelled === true };
  } catch {
    return { cancelled: false };
  }
}

/** Authoritative desktop-surface Approve once / Reject for a pending Telegram edit proposal. */
export async function decideDesktopTelegramEditProposal(input: {
  readonly proposalId: string;
  readonly decision: 'approve' | 'reject';
}): Promise<DesktopTelegramProposalDecisionResult | null> {
  const bridge = getTelegramBridge('desktop.telegram.proposals.decide');
  if (bridge === undefined) return null;
  try {
    return (await bridge.invoke(
      'desktop.telegram.proposals.decide',
      input,
    )) as DesktopTelegramProposalDecisionResult;
  } catch (error) {
    return {
      ok: false,
      code: 'FAILED',
      message: error instanceof Error ? error.message : 'Unable to decide edit proposal.',
    };
  }
}

export interface DesktopAcpAgentOptionSnapshot {
  readonly id: string;
  readonly name: string;
  readonly installed?: boolean;
  readonly authReady?: boolean;
  readonly configOptions?: readonly {
    readonly id: string;
    readonly category?: string;
    readonly currentValue?: string;
    readonly options?: readonly { readonly value: string; readonly name: string }[];
  }[];
}

export async function listDesktopAcpAgentsRaw(): Promise<readonly DesktopAcpAgentOptionSnapshot[]> {
  const bridge = getTelegramBridge('desktop.acp.list-agents');
  if (bridge === undefined) return [];
  try {
    const raw = await bridge.invoke('desktop.acp.list-agents');
    return Array.isArray(raw) ? (raw as readonly DesktopAcpAgentOptionSnapshot[]) : [];
  } catch {
    return [];
  }
}

export interface DesktopCodingWorkspaceInfo {
  readonly displayName: string;
  readonly rootPath: string;
  readonly authorizedAt: string;
}

export async function getDesktopCodingWorkspace(scope: {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
}): Promise<DesktopCodingWorkspaceInfo | null> {
  const bridge = getTelegramBridge('desktop.coding.get-workspace');
  if (bridge === undefined) return null;
  try {
    const raw = await bridge.invoke('desktop.coding.get-workspace', scope);
    return raw && typeof raw === 'object' ? (raw as DesktopCodingWorkspaceInfo) : null;
  } catch {
    return null;
  }
}

export async function selectDesktopCodingWorkspace(scope: {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
}): Promise<
  ({ readonly canceled: true } | ({ readonly canceled: false } & DesktopCodingWorkspaceInfo)) | null
> {
  const bridge = getTelegramBridge('desktop.coding.select-workspace');
  if (bridge === undefined) return null;
  try {
    return (await bridge.invoke('desktop.coding.select-workspace', scope)) as
      { readonly canceled: true } | ({ readonly canceled: false } & DesktopCodingWorkspaceInfo);
  } catch {
    return null;
  }
}

export async function clearDesktopCodingWorkspace(scope: {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
}): Promise<boolean> {
  const bridge = getTelegramBridge('desktop.coding.clear-workspace');
  if (bridge === undefined) return false;
  try {
    const raw = (await bridge.invoke('desktop.coding.clear-workspace', scope)) as {
      readonly cleared?: boolean;
    };
    return raw?.cleared === true;
  } catch {
    return false;
  }
}
