import {
  evaluateEndpoint,
  parseAgentReasoningEffort,
  type AgentReasoningEffort,
  type AgentSlotId,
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
  importDroppedFiles?(files: readonly File[]): Promise<DesktopDroppedFileBatch>;
  onDroppedImportProgress?(listener: (progress: DesktopDroppedImportProgress) => void): () => void;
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
  });
  const local = verdict.allowed && verdict.kind === 'loopback';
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
  readonly assets: readonly unknown[];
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

export async function connectDesktopPersonalProvider(
  providerId: 'runway' | 'kling',
): Promise<DesktopPersonalProviderEntry> {
  return (await requireBridge().invoke('desktop.personal-providers.connect', {
    providerId,
  })) as DesktopPersonalProviderEntry;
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
  return (await requireBridge().invoke('desktop.personal-providers.reconnect', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
}

export async function switchDesktopPersonalProviderAccount(
  providerId: 'runway' | 'kling',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  return (await requireBridge().invoke('desktop.personal-providers.switch', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
}

export async function disconnectDesktopPersonalProvider(
  providerId: 'runway' | 'kling',
  accountRefId: string,
): Promise<DesktopPersonalProviderEntry> {
  return (await requireBridge().invoke('desktop.personal-providers.disconnect', {
    providerId,
    accountRefId,
  })) as DesktopPersonalProviderEntry;
}

export interface DesktopPersonalGenerationModel {
  readonly modelId: string;
  readonly displayName: string;
  readonly mediaKind: 'image' | 'video';
  readonly supportsImageConditioning: boolean;
  readonly aspectRatios?: readonly string[] | undefined;
  readonly durationsSeconds?: readonly number[] | undefined;
}

export interface DesktopPersonalGenerationDiscovery {
  readonly providerId: 'runway' | 'kling';
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly discoveredAt: string;
  readonly models: readonly DesktopPersonalGenerationModel[];
  readonly eligibleBalanceKnown: boolean;
  readonly eligibleBalanceUnits?: number | undefined;
  readonly balanceUnitLabel?: string | undefined;
}

export interface DesktopPersonalGenerationQuote {
  readonly durableJobId: string;
  readonly providerId: 'runway' | 'kling';
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly quote:
    | {
        readonly known: true;
        readonly quoteId: string;
        readonly estimatedCredits: number;
        readonly upperBoundCredits?: number | undefined;
        readonly unitLabel: string;
        readonly blocksCharge: false;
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
  readonly providerId: 'runway' | 'kling';
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly originalAccountRefId: string;
  readonly originalConnectionGeneration: number;
  readonly approvalDigest: string;
  readonly estimatedCredits?: number | undefined;
  readonly unitLabel?: string | undefined;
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
  providerId: 'runway' | 'kling',
): Promise<DesktopPersonalGenerationDiscovery> {
  return (await requireBridge().invoke('desktop.personal-generation.discover', {
    providerId,
  })) as DesktopPersonalGenerationDiscovery;
}

export async function quoteDesktopPersonalGeneration(input: {
  readonly projectId: string;
  readonly approvedRootId?: string | undefined;
  readonly providerId: 'runway' | 'kling';
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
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
  readonly providerId: 'runway' | 'kling';
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly modelId: string;
  readonly mediaKind: 'image' | 'video';
  readonly prompt: string;
  readonly durationSeconds?: number | undefined;
  readonly aspectRatio?: string | undefined;
  readonly quoteId?: string | undefined;
  readonly estimatedCredits?: number | undefined;
  readonly approvalDigest: string;
}): Promise<DesktopPersonalGenerationJob> {
  return (await requireBridge().invoke(
    'desktop.personal-generation.submit',
    input,
  )) as DesktopPersonalGenerationJob;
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
