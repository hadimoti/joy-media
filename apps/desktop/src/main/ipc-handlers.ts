import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatTelegramEditPlanningPrompt,
  isAcpAgentId,
  TELEGRAM_EDIT_PLANNING_SYSTEM_PROMPT,
  validateTelegramCompositionSnapshotJson,
  type AcpAgentId,
} from '@joy-media/joy-agent-engine';
import {
  parseJoyCodeStreamCommand,
  parseJoyCodeStreamEvent,
  type JoyCodeStreamCommand,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from '@joy-media/joy-agent-engine/desktop-stream';
import type { AcpBridgeUiEvent, AcpRemoteErrorCode, JoyAcpBridge } from './acp/joy-acp-bridge.js';
import type { CodingSessionManager } from './coding/index.js';
import type {
  AcpBindingInspectRequest,
  AcpBindingInspectionResult,
  AcpPromptBindingScope,
  AcpSessionPromptRequest,
  TelegramRemoteAcpCancelRequest,
  TelegramRemoteAcpExecuteErrorCode,
  TelegramRemoteAcpExecuteRequest,
  TelegramRemoteAcpExecuteResult,
} from '../ipc.js';
import {
  isAllowedIpcRequest,
  isApprovedProjectHeadChannel,
  isJoyCodeSessionChannel,
  PAIRED_TITLE_CHANNEL,
  SAVED_FOLDER_ORIGINAL_CHANNEL,
  WAVEFORM_PEAK_READ_CHANNEL,
  WAVEFORM_PEAK_CANCEL_CHANNEL,
} from '../ipc.js';
import type { IpcChannel, IpcRequest } from '../ipc.js';
import {
  isSafeLocalPathSyntax,
  type DerivativeKind,
  type OpaqueFileRef,
} from '../file-boundary.js';
import { normalizeStartupPreference } from '../worker-status.js';
import type { WorkerStatus } from '../worker-status.js';
import type { FileRegistry } from './file-registry.js';
import type { WorkerSupervisor } from './worker-supervisor.js';
import type {
  AssetLibrarySettings,
  JobRecord,
  LocalDatabase,
  MediaKind,
  ProviderProfile,
} from '../store/local-database.js';
import type { AssetLibraryDriveType } from '../store/asset-library-drive.js';
import {
  countLibraryAssets,
  EMPTY_ASSET_LIBRARY_COUNTS,
  isVisibleLibraryAsset,
} from '../store/asset-library-counts.js';
import {
  ASSET_LIBRARY_IDENTITY_UNAVAILABLE,
  ASSET_LIBRARY_IDENTITY_UNSUPPORTED,
  ASSET_LIBRARY_ROOT_CHANGED,
  queryAssetLibraryCatalog,
  readAssetLibrary3dIndex,
  readAssetLibrary3dIndexCount,
  readAssetLibraryCatalog,
  readAssetLibraryCatalogEntry,
  readVerifiedAssetLibrary3dModel,
  readVerifiedAssetLibraryOriginal,
  type AssetLibraryCatalogWitnesses,
  type AssetLibraryQueryMode,
  type AssetLibraryQueryOptions,
} from '../store/asset-library.js';
import { LEGACY_PROVIDER_IDS } from '../store/migrations.js';
import {
  clearAgentSlotsForProfile,
  readAgentSlot,
  readAgentSlots,
  writeAgentSlot,
} from '../store/agent-slots.js';
import { resolveSlotRequest } from './agent-slot-request.js';
import { AgentRequestRegistry } from './agent-requests.js';
import type { createWaveformPeakIpc, WaveformPeakPage } from './waveform-peak-ipc.js';
import { isRecord } from './providers/request-body.js';
import { OAuthFlowError } from './oauth/errors.js';
import { decodeTokenRecord, type ChatGptTokenRecord } from './oauth/chatgpt.js';
import { decodeXaiTokenRecord } from './oauth/xai.js';
import type {
  ProviderSignInCall,
  ProviderSignInContext,
  SignInProvider,
  SignInResult,
} from './oauth/sign-in.js';
import type { SignInAttemptContext, SignInAttempts } from './oauth/sign-in-attempts.js';
import type { GenerationJobs } from './generation-jobs.js';
import {
  isPersonalMcpProviderId,
  type PersonalMcpService,
} from './providers/generation/personal-mcp-service.js';
import type {
  PersonalGenerationOrchestrator,
  PersonalGenerationSubmitPayload,
} from './providers/generation/personal-generation-orchestrator.js';
import type { GenerationJobRecord } from '../store/generation-job-store.js';
import type { LocalBridgesStore } from './store/local-bridges-store.js';
import {
  controlStrataModel,
  inspectStrataBridge,
  type ControlStrataModelOptions,
  type InspectStrataBridgeOptions,
  type StrataControlAction,
  type StrataControlResult,
  type StrataInspectResult,
} from './providers/strata-bridge.js';
import { validateJoyCodeProjectSessionRecord } from '@joy-media/project-persistence';
import { MEDIA_CHANNELS, type MediaChannel, type MediaResult } from './media-channel.js';
import {
  STRATA_PROVIDER_ID,
  isAgentSlotConfigured,
  isSignInProvider,
  parseAgentSlotId,
  validateProviderProfileInput,
  type AgentSlot,
  type AgentSlotId,
  type AgentSlotResult,
} from '@joy-media/provider-sdk';
import {
  evaluateEndpoint,
  findRegistryRegion,
  JOY_CONNECTION_PROBE_CALL_TIMEOUT_MS,
  JOY_CONNECTION_PROBE_CONTRACT_VERSION,
  normalizeBaseUrl,
  probeJoyProviderConnection,
  redactDiagnosticText,
  type SecretStore,
} from '@joy-media/provider-sdk';
import {
  isSessionId,
  isSessionRevision,
  joyCodeProjectSessionHandlers,
  joyCodeProjectSessionUnavailable,
  type JoyCodeProjectSessionAction,
} from '../store/joy-code-session-ipc.js';
import type { ProjectFolderWorkerClient } from '../store/project-folder-service.js';
import {
  STOCK_CREDENTIAL_STORAGE_ERROR,
  STOCK_LIBRARY_STORAGE_ERROR,
} from '@joy-media/project-persistence/stock-errors';
import {
  downloadStockAssetToLibrary,
  isStockProviderId,
  listStockProvidersStatus,
  removeStockProviderKey,
  sanitizePublicAttributionUrl,
  createStockSearchPager,
  searchStockAssets,
  setStockProviderKey,
  testStockProviderKey,
  toPublicStockAssetItem,
  toSafeStockErrorMessage,
  type StockProviderId,
  type StockSearchKind,
} from '@joy-media/project-persistence/stock-providers';
import {
  clearElectronSecretRevocation,
  recordElectronSecretRevocation,
} from './secrets/electron-secret-store.js';
import type { EditorSenderIdentity, TelegramGateway } from './telegram/gateway.js';
import {
  isSafeIdentifier,
  isTrustedHostCodingSummary,
  isValidChannelOutcome,
  MAX_ALIAS_LENGTH,
  MAX_HOST_SUMMARY_LENGTH,
  MAX_PROMPT_TEXT_LENGTH,
  stripTelegramSecrets,
  type ChannelRequest,
} from './telegram/types.js';
import { parseApprovedModelRoute, type ApprovedModelRoute } from '../store/telegram-state.js';
import type {
  AcpAdapterKind,
  AcpBindingPublicSummary,
  AcpContinuationMode,
} from '../store/acp-bindings.js';
import {
  endpointBindingDigest,
  OPENAI_COMPATIBLE_SPEECH_VOICES,
  publicEndpointConfirmed,
  type OpenAiCompatibleSpeechVoice,
  type ProviderBroker,
  type ProviderDraft,
} from './providers/provider-broker.js';

/** Native "select a file" prompt, injected so main-process wiring stays unit-testable. */
export type ShowOpenDialog = () => Promise<{
  readonly canceled: boolean;
  readonly path: string | undefined;
}>;

/** Records a freshly selected file into the media manifest. Injected so ipc-handlers.ts never
 * touches real disk I/O directly — see main/media-checksum.ts for the real implementation. */
export type ProbeMedia = (path: string) => Promise<{
  readonly checksum: string;
  readonly byteSize: number;
  readonly kind: MediaKind;
}>;

/**
 * Narrow main-process ACP broker interface used by IPC handlers to inspect durable
 * local bindings and run main-authorized replies-only remote ACP turns.
 */
export interface TelegramAcpBroker {
  inspectConversationBinding(request: {
    readonly profileId: string;
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
    readonly sessionId: string;
    readonly conversationId: string;
    readonly agentId: AcpAgentId;
    readonly modelId?: string | undefined;
    readonly effort?: string | undefined;
    readonly joyCodeIndexRevision?: string | undefined;
  }): Promise<{
    readonly agentId: AcpAgentId;
    readonly adapterKind?: AcpAdapterKind | undefined;
    readonly capability: {
      readonly supportsRemotePlanOnly: boolean;
      readonly exactResumeSupported: boolean;
      readonly historyContinuationSupported: boolean;
      readonly reason?: string | undefined;
    };
    readonly availableMode: 'exact' | 'history' | 'unavailable';
    readonly binding?: AcpBindingPublicSummary | undefined;
    readonly modelId?: string | undefined;
    readonly effort?: string | undefined;
    readonly configGeneration?: number | undefined;
    readonly reason?: string | undefined;
  }>;
  runRemotePlanOnlyPrompt(request: {
    readonly remoteRunId: string;
    readonly parentRemoteRunId?: string | undefined;
    readonly requestId: string;
    readonly profileId: string;
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
    readonly sessionId: string;
    readonly conversationId: string;
    readonly agentId: AcpAgentId;
    readonly adapterKind: AcpAdapterKind;
    readonly modelId: string;
    readonly effort?: string | undefined;
    readonly continuationMode: AcpContinuationMode;
    readonly bindingRefId?: string | undefined;
    readonly expectedBindingRevision?: number | undefined;
    readonly expectedConfigGeneration?: number | undefined;
    readonly joyCodeIndexRevision?: string | undefined;
    readonly promptText: string;
    readonly historyContextText?: string | undefined;
    readonly remoteSystemPromptOverride?: string | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly replyText?: string | undefined;
    readonly stopReason?: 'end_turn' | 'cancelled' | 'failed' | undefined;
    readonly errorCode?: AcpRemoteErrorCode | undefined;
    readonly error?: string | undefined;
    readonly bindingRefId?: string | undefined;
    readonly bindingRevision?: number | undefined;
    readonly continuationMode?: AcpContinuationMode | undefined;
    readonly modelId?: string | undefined;
    readonly upstreamStarted: boolean;
    readonly usageKnown: false;
  }>;
  cancelRemotePrompt(request: {
    readonly remoteRunId: string;
    readonly requestId?: string | undefined;
    readonly conversationId?: string | undefined;
  }): Promise<{ readonly cancelled: boolean }>;
}

export interface IpcHandlerDeps {
  readonly fileRegistry: FileRegistry;
  readonly workerSupervisor: WorkerSupervisor;
  /** The provider calls in progress. The entry point shares it with the window, which ends them on reload. */
  readonly agentRequests?: AgentRequestRegistry;
  readonly onRegisterCancelHandler?: (cancel: () => void) => void;
  /** The `desktop.media.*` handlers (media-channel.ts). Absent means every media call is refused. */
  readonly mediaChannel?: Readonly<
    Record<MediaChannel, (payload: unknown) => MediaResult | Promise<MediaResult>>
  >;
  readonly showOpenDialog: ShowOpenDialog;
  readonly showOpenDirectoryDialog?: ShowOpenDialog;
  /** Opens a folder in the OS file browser. Absent means the action is unavailable.
   * Resolves with the reason it failed, or with nothing when the folder opened. */
  readonly openDirectory?: (directory: string) => Promise<string | void>;
  /** Works out what kind of drive a folder sits on (fixed, removable, network).
   * Absent means "unknown", and the owner is not warned about a drive we know nothing about. */
  readonly classifyDrive?: (
    directory: string,
  ) => Promise<AssetLibraryDriveType> | AssetLibraryDriveType;
  readonly localDatabase: LocalDatabase;
  readonly folderWorker?: Pick<ProjectFolderWorkerClient, 'request'>;
  readonly assetLibraryWitnesses?: AssetLibraryCatalogWitnesses;
  readonly waveformPeaks?: ReturnType<typeof createWaveformPeakIpc>;
  readonly probeMedia: ProbeMedia;
  readonly secretStore: SecretStore;
  /** Every provider call goes through the broker (providers/provider-broker.ts). */
  readonly providerBroker: ProviderBroker;
  /** The persisted picture/video job manager. Absent means generation is unavailable. */
  readonly generationJobs?: GenerationJobs;
  /** Personal AI media-generation OAuth + MCP service (Runway & Kling). */
  readonly personalMcpService?: PersonalMcpService;
  /** Personal AI media-generation orchestrator (Runway, Kling & WanGP adapters + durable jobs). */
  readonly personalGenerationOrchestrator?: PersonalGenerationOrchestrator;
  /** Main-process directory for staged monitor frame PNGs (`<userData>/generated/frames`). */
  readonly stagedFramesDirectory?: string | undefined;
  /** Persistent local open-weight bridge store (Strata + WanGP, non-secret mirror + DPAPI keys). */
  readonly localBridgesStore?: LocalBridgesStore;
  /** Optional override for inspecting a Strata bridge (used by unit tests). */
  readonly inspectStrataBridgeFn?: (
    options: InspectStrataBridgeOptions,
  ) => Promise<StrataInspectResult>;
  /** Optional override for controlling a Strata bridge model (used by unit tests). */
  readonly controlStrataModelFn?: (
    options: ControlStrataModelOptions,
  ) => Promise<StrataControlResult>;
  /** Optional Main-process `local-only` privacy flag; blocks non-loopback local bridge probes/controls. */
  readonly isLocalOnly?: (() => boolean) | undefined;
  /** External ACP coding-agent harness bridge (WP-1.2). Absent means ACP harness is unavailable. */
  readonly acpBridge?: JoyAcpBridge;
  /** Desktop-local Telegram continuation gateway (off by default). Absent means unavailable. */
  readonly telegramGateway?: TelegramGateway;
  /** Main-process ACP binding inspector & replies-only remote turn executor. */
  readonly telegramAcpBroker?: TelegramAcpBroker;
  /** Shared desktop coding workspace & loop manager. */
  readonly codingSessions?: CodingSessionManager;
  /** Local profile identifier derived in main (never supplied by renderer). */
  readonly profileId?: string;
  /** Runs a sign-in (oauth/sign-in.ts). Absent means sign-in is refused. The result is saved as a profile. */
  readonly providerSignIn?: (
    provider: SignInProvider,
    context?: ProviderSignInContext,
    call?: ProviderSignInCall,
  ) => Promise<SignInResult>;
  /** Opens the authorization page for a sign-in attempt. */
  readonly openExternal?: (url: string) => void | Promise<void>;
  /** Cancels or reopens the running sign-in of a provider (T-J03). Absent means both are refused. */
  readonly signInAttempts?: Pick<SignInAttempts, 'start' | 'cancel' | 'reopen'>;
  /** Revokes a ChatGPT refresh token. Credentials stay in the main process. */
  readonly providerSignOut?: (record: ChatGptTokenRecord) => Promise<void>;
  /** Optional provider session revocation hook for non-ChatGPT OAuth/CLI/session profiles. */
  readonly revokeProviderSession?: (
    profile: ProviderProfile,
    rawSecret: string | null,
  ) => Promise<void>;
  readonly handleWindowControl?: (
    action: 'minimize' | 'maximize' | 'fullscreen' | 'close' | 'is-maximized',
  ) => Promise<boolean | void> | boolean | void;
  /** Flushes Electron's DOM storage after the renderer has written localStorage. */
  readonly flushStorageData?: () => void;
  readonly now?: () => string;
  readonly newId?: () => string;
}

export interface IpcResult {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: string;
  readonly code?: 'GENERATION_APPROVAL_UNAVAILABLE';
}

interface IpcHandlerContext {
  readonly openChatGptInChrome?: (link: string) => Promise<void>;
  readonly stockSearchOwner?: string;
  readonly signal?: AbortSignal;
  readonly onProfileSaved?: () => void;
  readonly agentPage?: object;
  readonly waveformPage?: WaveformPeakPage;
  readonly agentStream?: {
    readonly page: object;
    readonly publish: (event: JoyCodeStreamEvent) => void;
  };
  readonly acpStream?: {
    readonly page: object;
    readonly publish: (event: JoyCodeStreamEvent) => void;
    readonly publishUiEvent?: (event: AcpBridgeUiEvent) => void;
  };
  /** Verified main-frame sender identity and channel push hook for Telegram IPC. */
  readonly telegramSender?: EditorSenderIdentity & {
    readonly sendRequest: (request: ChannelRequest) => void;
  };
}

export type IpcHandler = (
  payload: unknown,
  context?: IpcHandlerContext,
) => Promise<IpcResult> | IpcResult;

/** Builds the channel -> handler dispatch table. Never exposed directly to the renderer. */
/** The longest the library settings reply waits for the drive type; see `driveTypeOf`. */
export const DRIVE_TYPE_WAIT_MS = 400;

function stripGenerationFilePath(job: GenerationJobRecord): Omit<GenerationJobRecord, 'filePath'> {
  const { filePath: _filePath, ...rendererJob } = job;
  return rendererJob;
}

export function createIpcHandlers(deps: IpcHandlerDeps): Record<IpcChannel, IpcHandler> {
  const stockSearchPager = createStockSearchPager();
  const projectSession = async (
    action: JoyCodeProjectSessionAction,
    payload: unknown,
  ): Promise<IpcResult> => {
    const legacy = () =>
      joyCodeProjectSessionHandlers[action](deps.localDatabase.joyCodeSessions, payload);
    if (deps.folderWorker === undefined) return legacy();
    const id = (payload as { projectId?: unknown } | null)?.projectId;
    if (!isSessionId(id)) return legacy();
    try {
      const response = await deps.folderWorker.request(id, 'joy-code.project-session', {
        action,
        request: payload,
      });
      if (!response.ok || typeof response.value !== 'object' || response.value === null)
        return joyCodeProjectSessionUnavailable();
      const scope = response.value as { kind?: unknown; value?: IpcResult };
      if (scope.kind === 'unbound') return legacy();
      if (scope.kind === 'bound' && scope.value !== undefined) return scope.value;
    } catch {
      return joyCodeProjectSessionUnavailable();
    }
    return joyCodeProjectSessionUnavailable();
  };

  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const agentRequests = deps.agentRequests ?? new AgentRequestRegistry();
  const activeAgentStreams = new Set<AbortController>();

  function agentTarget(request: AgentRequestInput): TargetResult {
    // A slot's stored profile, model, and instructions remain authoritative (D17).
    return request.kind === 'slot'
      ? slotTarget(deps.localDatabase, request.slot, request.body)
      : request.slot !== undefined
        ? slotBoundTarget(deps.localDatabase, request.slot, request)
        : {
            ok: true,
            value: {
              profileId: request.profileId,
              baseUrl: request.baseUrl,
              body: request.body,
              ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
            },
          };
  }
  const workhorseProbe: { current?: AbortController | undefined } = {};
  const providerSpeechRequests = new Map<string, AbortController>();
  const activeStockDownloads = new Map<string, AbortController>();
  const abortTransientRequests = (): void => {
    for (const controller of providerSpeechRequests.values()) {
      controller.abort();
    }
    providerSpeechRequests.clear();
    for (const controller of activeStockDownloads.values()) {
      controller.abort();
    }
    activeStockDownloads.clear();
  };
  deps.onRegisterCancelHandler?.(abortTransientRequests);

  /** The kind of drive a folder is on, asked for gently: a failure means "unknown",
   * never a broken settings dialog. */
  const driveTypeOf = async (directory: string): Promise<AssetLibraryDriveType> => {
    if (deps.classifyDrive === undefined) return 'unknown';
    // The answer comes from a Windows query that can take seconds the first time. The settings dialog shows the
    // folder as soon as it has the reply, so the reply never waits longer than DRIVE_TYPE_WAIT_MS: a slower answer
    // is "unknown" now and is cached by the probe for the next time (the app also asks once at start).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<AssetLibraryDriveType>((resolve) => {
      timer = setTimeout(() => resolve('unknown'), DRIVE_TYPE_WAIT_MS);
    });
    try {
      const answer = Promise.resolve(deps.classifyDrive(directory)).then(
        (type) => type ?? 'unknown',
        () => 'unknown' as const,
      );
      return await Promise.race([answer, patience]);
    } catch {
      return 'unknown';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /** The library's settings plus the kind of drive it sits on. */
  const librarySettings = async (): Promise<AssetLibrarySettings> => {
    const info = deps.localDatabase.getAssetLibraryInfo();
    return {
      ...info,
      driveType: await driveTypeOf(info.directory),
      additionalDirectories: deps.localDatabase.getAssetLibraryDirectories().slice(1),
    };
  };

  const handlers: Record<IpcChannel, IpcHandler> = {
    [WAVEFORM_PEAK_READ_CHANNEL]: async (payload, context) => ({
      ok: true,
      data: (await deps.waveformPeaks?.read(payload, context?.waveformPage)) ?? {
        kind: 'unavailable',
      },
    }),
    [WAVEFORM_PEAK_CANCEL_CHANNEL]: (payload, context) => ({
      ok: true,
      data: deps.waveformPeaks?.cancel(payload, context?.waveformPage) ?? { kind: 'unknown' },
    }),
    ...mediaChannelTable(deps.mediaChannel),
    [PAIRED_TITLE_CHANNEL]: () => ({
      ok: false,
      error: 'Title action requires the Desktop editor frame',
    }),
    'desktop.storage.flush': (): IpcResult => {
      if (deps.flushStorageData === undefined)
        return { ok: false, error: 'Storage flush is not available in this build' };
      deps.flushStorageData();
      return { ok: true, data: undefined };
    },
    'desktop.provider-profile.sign-in': async (payload, host): Promise<IpcResult> => {
      const request = asSignInRequest(payload);
      if (request === undefined) return { ok: false, error: 'Invalid sign-in request' };
      const providerSignIn = deps.providerSignIn;
      if (providerSignIn === undefined) {
        return { ok: false, error: 'Sign-in is not available in this build' };
      }
      const run = async (attempt?: SignInAttemptContext): Promise<IpcResult> => {
        const ensureActive = (): void => throwIfAttemptCancelled(attempt);
        try {
          ensureActive();
          let savedChatGptRecord: ChatGptTokenRecord | undefined;
          // The model list the profile already holds, so signing in again does not drop it.
          let existingCachedModels: readonly string[] | undefined;
          // A sign-in can only update a profile of the same provider, so it never changes what a profile is.
          if (request.id !== undefined) {
            const existing = deps.localDatabase.getProviderProfile(request.id);
            if (existing === undefined || existing.provider !== request.provider) {
              return { ok: false, error: 'That profile cannot be signed in again' };
            }
            existingCachedModels = existing.cachedModels;
            if (request.provider === 'chatgpt') {
              try {
                const stored = await deps.secretStore.get(existing.secretHandleId);
                ensureActive();
                savedChatGptRecord = stored === null ? undefined : decodeTokenRecord(stored);
              } catch (error) {
                ensureActive();
                if (error instanceof OAuthFlowError) throw error;
                return { ok: false, error: 'The saved ChatGPT connection could not be read.' };
              }
              if (savedChatGptRecord === undefined) {
                return {
                  ok: false,
                  error:
                    'The saved ChatGPT connection cannot be reauthorized; remove it locally and sign in again.',
                };
              }
            }
          }
          const context: ProviderSignInContext | undefined =
            savedChatGptRecord === undefined
              ? undefined
              : {
                  savedChatGptAccount: {
                    clientId: savedChatGptRecord.clientId,
                    accountId: savedChatGptRecord.accountId,
                  },
                };
          const call: ProviderSignInCall | undefined =
            attempt === undefined
              ? undefined
              : {
                  signal: attempt.signal,
                  onBrowserFinished: attempt.clearAuthorizationUrl,
                  openExternal: (url) => {
                    ensureActive();
                    attempt.setAuthorizationUrl(url);
                    if (request.provider === 'chatgpt' && host?.openChatGptInChrome)
                      return host.openChatGptInChrome(url);
                    if (deps.openExternal === undefined) {
                      throw new OAuthFlowError(
                        'EXCHANGE_FAILED',
                        'The sign-in page could not be opened.',
                      );
                    }
                    return deps.openExternal(url);
                  },
                };
          const signedIn = await providerSignIn(request.provider, context, call);
          ensureActive();
          // The result must name the provider that was asked for, and that provider must permit a sign-in. A runner that
          // answered with another provider would otherwise save a profile for a provider that is set up with an API key.
          if (signedIn.provider !== request.provider || !isSignInProvider(signedIn.provider)) {
            return {
              ok: false,
              error: 'The sign-in did not return a provider that can be signed in to',
            };
          }
          if (savedChatGptRecord !== undefined) {
            const replacement = decodeTokenRecord(signedIn.secret);
            if (replacement === undefined) {
              return {
                ok: false,
                error:
                  'ChatGPT did not return a valid replacement authorization. The saved connection was kept.',
              };
            }
            if (
              replacement.accountId !== savedChatGptRecord.accountId ||
              replacement.clientId !== savedChatGptRecord.clientId
            ) {
              const accountMismatch = replacement.accountId !== savedChatGptRecord.accountId;
              try {
                if (deps.providerSignOut === undefined) throw new Error('revocation unavailable');
                await deps.providerSignOut(replacement);
              } catch {
                return {
                  ok: false,
                  error:
                    'ChatGPT returned an authorization that did not match the saved account. The saved connection was kept, but JOY Media could not revoke the new grant; remove it in ChatGPT settings.',
                };
              }
              throw new OAuthFlowError(
                accountMismatch ? 'ACCOUNT_MISMATCH' : 'CLIENT_MISMATCH',
                accountMismatch
                  ? 'ChatGPT returned a different account. The new grant was revoked and the saved connection was kept.'
                  : 'ChatGPT returned a different client. The new grant was revoked and the saved connection was kept.',
              );
            }
          }
          // Recheck at the save boundary; the save route also guards its async secret write.
          ensureActive();
          const cachedModels = signedIn.cachedModels ?? existingCachedModels;
          const saved = await handlers['desktop.provider-profile.save'](
            {
              ...(request.id === undefined ? {} : { id: request.id }),
              ...(cachedModels === undefined ? {} : { cachedModels }),
              provider: signedIn.provider,
              baseUrl: signedIn.baseUrl,
              modelId: signedIn.modelId,
              apiKey: signedIn.secret,
            },
            attempt === undefined
              ? undefined
              : { signal: attempt.signal, onProfileSaved: attempt.markCommitted },
          );
          // A first sign-in fills an empty Workhorse, so the new subscription is in use without a pick. A slot that already
          // names a profile is left as it is.
          if (saved.ok && request.id === undefined) {
            const profileId = (saved.data as { readonly id?: unknown } | undefined)?.id;
            if (
              typeof profileId === 'string' &&
              readAgentSlot(deps.localDatabase, 'workhorse').profileId === undefined
            ) {
              writeAgentSlot(deps.localDatabase, 'workhorse', {
                profileId,
                model: signedIn.modelId,
              });
            }
          }
          return saved;
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof OAuthFlowError
                ? redactDiagnosticText(error.message, [], deps.secretStore)
                : 'The sign-in did not complete.',
          };
        }
      };

      try {
        return deps.signInAttempts === undefined
          ? await run()
          : await deps.signInAttempts.start(request.provider, run);
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof OAuthFlowError
              ? redactDiagnosticText(error.message, [], deps.secretStore)
              : 'The sign-in did not complete.',
        };
      }
    },
    'desktop.select-file': async () => {
      const result = await deps.showOpenDialog();
      if (result.canceled || result.path === undefined) return { ok: true, data: undefined };
      const ref = deps.fileRegistry.registerSelection(result.path);
      // Record what we know locally right away; the Worker remains the owner of real probing
      // (demuxing, precise duration/codec) once it picks up a job for this ref.
      const probe = await deps.probeMedia(result.path);
      deps.localDatabase.recordMedia({
        refId: ref.id,
        checksum: probe.checksum,
        kind: probe.kind,
        byteSize: probe.byteSize,
        lastVerifiedAt: now(),
      });
      return { ok: true, data: ref };
    },
    'desktop.revoke-file': (payload) => {
      const ref = asOpaqueFileRef(payload);
      if (ref === undefined) return { ok: false, error: 'Invalid file reference' };
      deps.fileRegistry.revoke(ref);
      deps.localDatabase.removeMedia(ref.id);
      return { ok: true };
    },
    'desktop.request-derivative': (payload) => {
      const request = asDerivativeRequest(payload);
      if (request === undefined) return { ok: false, error: 'Invalid derivative request' };
      try {
        const approval = deps.fileRegistry.requestDerivative(request.ref, request.kind);
        const job = deps.localDatabase.enqueueJob(`derivative:${request.kind}`, request.ref.id);
        return { ok: true, data: { ...approval, jobId: job.id } };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'Unknown error' };
      }
    },
    'desktop.worker-status': (): IpcResult => ({ ok: true, data: deps.workerSupervisor.status() }),
    // The owner's manual retry after the bounded automatic attempts are used up. It starts a new budget.
    'desktop.worker-retry': (): IpcResult => {
      deps.workerSupervisor.start();
      return { ok: true, data: deps.workerSupervisor.status() };
    },
    'desktop.startup-preference': (payload): IpcResult => {
      const preference = normalizeStartupPreference(payload);
      if (preference === 'start-worker') deps.workerSupervisor.start();
      return { ok: true, data: preference };
    },
    'desktop.job-status': (payload): IpcResult => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      const job = deps.localDatabase.getJob(jobId);
      if (job === undefined) return { ok: false, error: 'Unknown job id' };
      return { ok: true, data: job };
    },
    'desktop.cancel-job': (payload): IpcResult => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      const job = deps.localDatabase.getJob(jobId);
      if (job === undefined) return { ok: false, error: 'Unknown job id' };
      if (job.status !== 'queued' && job.status !== 'running') {
        return { ok: false, error: `Cannot cancel a job in status "${job.status}"` };
      }
      const updated: JobRecord | undefined = deps.localDatabase.updateJobStatus(
        jobId,
        'cancelled',
        'cancelled by user',
      );
      return { ok: true, data: updated };
    },
    // Renderer consent is not proof of a bound, one-time approval and cost contract.
    'desktop.generation.start': (): IpcResult => ({
      ok: false,
      code: 'GENERATION_APPROVAL_UNAVAILABLE',
      error:
        'Generation is unavailable until per-request cost approval is supported. No job was started.',
    }),
    'desktop.generation.status': (payload): IpcResult => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid generation job id' };
      const job = deps.generationJobs?.status(jobId);
      if (job === undefined) return { ok: false, error: 'Unknown generation job id' };
      return { ok: true, data: stripGenerationFilePath(job) };
    },
    'desktop.generation.cancel': async (payload): Promise<IpcResult> => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid generation job id' };
      if (deps.generationJobs === undefined) {
        return { ok: false, error: 'Generation is not available in this build' };
      }
      const job = await deps.generationJobs.cancel(jobId);
      if (job === undefined) return { ok: false, error: 'Unknown generation job id' };
      return { ok: true, data: stripGenerationFilePath(job) };
    },
    'desktop.generation.list': (): IpcResult => {
      if (deps.generationJobs === undefined) {
        return { ok: false, error: 'Generation is not available in this build' };
      }
      return { ok: true, data: deps.generationJobs.list().map(stripGenerationFilePath) };
    },
    'desktop.generation.bytes': async (payload): Promise<IpcResult> => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid generation job id' };
      if (deps.generationJobs === undefined) {
        return { ok: false, error: 'Generation is not available in this build' };
      }
      try {
        const result = await deps.generationJobs.readBytes(jobId);
        if (result === undefined) return { ok: false, error: 'Generated media is not available' };
        // The renderer addresses media by job id only; the local file path never crosses IPC.
        const { filePath: _filePath, ...job } = result.job;
        return {
          ok: true,
          data: { bytes: result.bytes, mimeType: result.mimeType, fileName: result.fileName, job },
        };
      } catch {
        return { ok: false, error: 'Generated media could not be read' };
      }
    },
    'desktop.provider-profile.save': async (payload, saveContext): Promise<IpcResult> => {
      throwIfAttemptSignalCancelled(saveContext?.signal);
      const request = asSaveProviderProfileRequest(payload);
      if (request === undefined) {
        return { ok: false, error: 'Invalid provider profile request' };
      }
      const issues = validateProviderProfileInput(request);
      if (issues.length > 0) {
        return { ok: false, error: issues.map((issue) => issue.message).join('; ') };
      }
      // v1.1.1 no longer offers these providers, so nothing new can be saved under them.
      if (LEGACY_PROVIDER_IDS.includes(request.provider)) {
        return { ok: false, error: 'This provider is no longer offered in v1.1.1' };
      }

      const timestamp = now();
      let id = request.id;
      let secretHandleId: string;
      let createdAt: string;
      let existing: ProviderProfile | undefined;
      if (id !== undefined) {
        existing = deps.localDatabase.getProviderProfile(id);
        if (existing === undefined) return { ok: false, error: 'Unknown provider profile id' };
        // The stored key may stay only while it still belongs to this exact endpoint (PLAN-v4 §6c).
        if (
          request.apiKey === undefined &&
          (existing.provider !== request.provider ||
            normalizeBaseUrl(existing.baseUrl) !== normalizeBaseUrl(request.baseUrl))
        ) {
          return { ok: false, error: 'Enter the key again to change the endpoint' };
        }
        // A new key gets a new handle. Until the profile points at it, the saved profile keeps its
        // old handle, so a key is never paired with the wrong endpoint (PLAN-v4 §6c).
        secretHandleId = request.apiKey === undefined ? existing.secretHandleId : newId();
        createdAt = existing.createdAt;
      } else {
        id = newId();
        secretHandleId = newId();
        createdAt = timestamp;
      }
      // Whether this save writes a handle the profile does not hold yet.
      const freshHandle = secretHandleId !== existing?.secretHandleId;
      let wroteSecret = false;
      const cleanCancelledSecret = async (): Promise<never> => {
        if (wroteSecret && freshHandle) {
          await deps.secretStore.delete(secretHandleId).catch(() => undefined);
        }
        throw new OAuthFlowError('CANCELLED', 'The sign-in was cancelled.');
      };

      // Validation already refused any URL the policy would not allow, so the verdict is allowed here.
      const allowLanBridge =
        request.provider === STRATA_PROVIDER_ID &&
        (request.allowExplicitLanBridge === true ||
          deps.localBridgesStore?.getConfig().strata.allowLan === true);
      const verdict = evaluateEndpoint(request.provider, request.baseUrl, {
        consentToPublicEndpoint: request.acknowledgedPublicEndpoint === true,
        allowExplicitLanBridge: allowLanBridge,
      });
      if (!verdict.allowed) return { ok: false, error: verdict.reason };

      // The key is written to OS-protected storage before the (secret-free) profile metadata is
      // saved, so a crash between the two calls never leaves a profile pointing at a handle that was
      // never actually written.
      if (request.apiKey !== undefined) {
        await deps.secretStore.set(secretHandleId, request.apiKey);
        wroteSecret = true;
        if (saveContext?.signal?.aborted) await cleanCancelledSecret();
      } else if (existing === undefined) {
        // A keyless local model (loopback or opted-in Strata LAN bridge) stores the placeholder,
        // so its profile still reads as present.
        const keylessAllowed =
          verdict.kind === 'loopback' ||
          (request.provider === STRATA_PROVIDER_ID && verdict.kind === 'lan-bridge');
        if (!keylessAllowed) {
          return { ok: false, error: 'An API key is required for this endpoint' };
        }
        await deps.secretStore.set(secretHandleId, 'not-provided');
        wroteSecret = true;
        if (saveContext?.signal?.aborted) await cleanCancelledSecret();
      }

      if (saveContext?.signal?.aborted) await cleanCancelledSecret();

      // A saved key keeps the binding it has. A key written now, or a new profile, is bound to this
      // endpoint and to the version of the key just written (PLAN-v4 §6c). A keyless save therefore
      // never binds a key that was never confirmed for this endpoint.
      const rebinds = request.apiKey !== undefined || existing === undefined;
      const profile: ProviderProfile = {
        id,
        ...(request.name !== undefined ? { name: request.name } : {}),
        provider: request.provider,
        baseUrl: request.baseUrl,
        modelId: request.modelId,
        ...(request.cachedModels !== undefined ? { cachedModels: request.cachedModels } : {}),
        secretHandleId,
        bindingDigest: rebinds
          ? endpointBindingDigest(id, verdict.origin, verdict.basePath)
          : existing?.bindingDigest,
        bindingSecretDigest: rebinds
          ? deps.localDatabase.secretVersion(secretHandleId)
          : existing?.bindingSecretDigest,
        createdAt,
        updatedAt: timestamp,
      };
      try {
        deps.localDatabase.saveProviderProfile(profile);
        saveContext?.onProfileSaved?.();
      } catch (error) {
        // The profile still points at its old key, so the key this save wrote is removed.
        if (freshHandle) await deps.secretStore.delete(secretHandleId).catch(() => undefined);
        throw error;
      }
      // The old key goes only now, after the profile points at the new one.
      if (existing !== undefined && freshHandle) {
        await deps.secretStore.delete(existing.secretHandleId).catch(() => undefined);
      }
      // A key saved again makes the profile usable again, without waiting for a restart.
      clearElectronSecretRevocation(deps.localDatabase, secretHandleId);
      deps.localDatabase.clearProfileCredentialUnavailable(id);
      if (
        existing !== undefined &&
        (rebinds || existing.baseUrl !== profile.baseUrl || existing.modelId !== profile.modelId)
      ) {
        agentRequests.retireAccount(id);
      }
      const versionOf = (handleId: string): string => deps.localDatabase.secretVersion(handleId);
      return { ok: true, data: listedProfile(profile, isBound(profile, versionOf)) };
    },
    'desktop.provider-profile.list': async (): Promise<IpcResult> => {
      const states = new Map(deps.localDatabase.listProfileStates().map((s) => [s.profileId, s]));
      const versionOf = (handleId: string): string => deps.localDatabase.secretVersion(handleId);
      const profiles = await Promise.all(
        deps.localDatabase.listProviderProfiles().map(async (profile) => {
          const state = states.get(profile.id);
          const bound = isBound(profile, versionOf);
          // xAI's API key and OAuth use the same URL. Inspect the bound credential in main,
          // then expose only the access expiration to the renderer.
          let xaiAuthorizationExpiresAt: number | undefined;
          const chatGptOAuth =
            bound &&
            (state?.state ?? 'active') === 'active' &&
            (await hasBoundChatGptOAuth(deps, profile));
          if (profile.provider === 'xai' && bound && (state?.state ?? 'active') === 'active') {
            try {
              const stored = await deps.secretStore.get(profile.secretHandleId);
              const latest = deps.localDatabase.getProviderProfile(profile.id);
              if (
                stored !== null &&
                latest?.secretHandleId === profile.secretHandleId &&
                isBound(latest, versionOf)
              ) {
                xaiAuthorizationExpiresAt = decodeXaiTokenRecord(stored)?.accessExpiresAt;
              }
            } catch {
              // A failed credential read cannot confirm that this profile is signed in.
            }
          }
          return {
            ...listedProfile(profile, bound),
            state: state?.state ?? 'active',
            ...(state?.decision === undefined ? {} : { decision: state.decision }),
            ...(xaiAuthorizationExpiresAt === undefined ? {} : { xaiAuthorizationExpiresAt }),
            ...(chatGptOAuth ? { authentication: 'chatgpt-oauth' } : {}),
          };
        }),
      );
      return { ok: true, data: profiles };
    },
    'desktop.provider-profile.later': (payload): IpcResult => {
      const id = asProfileId(payload);
      if (id === undefined) return { ok: false, error: 'Invalid profile id' };
      const profile = deps.localDatabase.getProviderProfile(id);
      if (profile === undefined) return { ok: false, error: 'Unknown provider profile id' };
      // "Later" only applies to a legacy profile. Any other profile is left alone.
      if (!LEGACY_PROVIDER_IDS.includes(profile.provider)) {
        return { ok: false, error: 'Only a legacy profile can be deferred' };
      }
      deps.localDatabase.recordProfileLater(id);
      return { ok: true };
    },
    'desktop.provider-profile.delete': async (payload): Promise<IpcResult> => {
      const id = asProfileId(payload);
      if (id === undefined) return { ok: false, error: 'Invalid profile id' };
      const existing = deps.localDatabase.getProviderProfile(id);
      if (existing === undefined) return { ok: false, error: 'Unknown provider profile id' };
      await deps.secretStore.delete(existing.secretHandleId);
      recordElectronSecretRevocation(
        deps.localDatabase,
        existing.secretHandleId,
        'CREDENTIAL_DELETED',
        now(),
      );
      deps.localDatabase.deleteProviderProfile(id);
      // A slot that named the profile is left without one, so it cannot run until the owner picks another.
      clearAgentSlotsForProfile(deps.localDatabase, id);
      agentRequests.retireAccount(id);
      return { ok: true };
    },
    'desktop.provider-profile.sign-in-cancel': async (payload): Promise<IpcResult> => {
      const provider = asSignInProviderPayload(payload);
      if (provider === undefined) return { ok: false, error: 'Invalid sign-in request' };
      if (deps.signInAttempts === undefined) {
        return { ok: false, error: 'Sign-in is not available in this build' };
      }
      // The attempt's own listener closes and frees its port; the sign-in then fails as cancelled.
      return { ok: true, data: { cancelled: deps.signInAttempts.cancel(provider) } };
    },
    'desktop.provider-profile.sign-in-reopen': async (payload): Promise<IpcResult> => {
      const provider = asSignInProviderPayload(payload);
      if (provider === undefined) return { ok: false, error: 'Invalid sign-in request' };
      if (deps.signInAttempts === undefined) {
        return { ok: false, error: 'Sign-in is not available in this build' };
      }
      return { ok: true, data: { reopened: await deps.signInAttempts.reopen(provider) } };
    },
    'desktop.provider-profile.sign-out': async (payload): Promise<IpcResult> => {
      const id = asProfileId(payload);
      if (id === undefined) return { ok: false, error: 'Invalid profile id' };
      const existing = deps.localDatabase.getProviderProfile(id);
      if (existing === undefined) return { ok: false, error: 'Unknown provider profile id' };

      if (existing.provider === 'chatgpt') {
        if (deps.providerSignOut === undefined) {
          return { ok: false, error: 'ChatGPT sign-out is not available in this build.' };
        }
        let record: ChatGptTokenRecord | undefined;
        try {
          const stored = await deps.secretStore.get(existing.secretHandleId);
          record = stored === null ? undefined : decodeTokenRecord(stored);
        } catch {
          return { ok: false, error: 'The saved ChatGPT connection could not be read.' };
        }
        if (record === undefined) {
          return {
            ok: false,
            error: 'This profile has no valid ChatGPT authorization to revoke. It remains saved.',
          };
        }
        try {
          await deps.providerSignOut(record);
        } catch {
          return {
            ok: false,
            error: 'ChatGPT could not confirm sign-out. The saved connection was kept.',
          };
        }
        try {
          await deps.secretStore.delete(existing.secretHandleId);
          recordElectronSecretRevocation(
            deps.localDatabase,
            existing.secretHandleId,
            'SESSION_REVOKED',
            now(),
          );
        } catch {
          return {
            ok: false,
            error: 'ChatGPT access was revoked, but the local connection could not be removed.',
          };
        }
        deps.localDatabase.deleteProviderProfile(id);
        // A slot that named the profile is left without one, so it cannot run until the owner picks another.
        clearAgentSlotsForProfile(deps.localDatabase, id);
        agentRequests.retireAccount(id);
        return { ok: true };
      }

      const storedSecret = await deps.secretStore.get(existing.secretHandleId).catch(() => null);
      if (deps.revokeProviderSession !== undefined) {
        try {
          await deps.revokeProviderSession(existing, storedSecret);
        } catch (error) {
          return {
            ok: false,
            error: redactDiagnosticText(
              error instanceof Error
                ? error.message
                : 'Provider sign-out could not be confirmed. The saved connection was kept.',
              storedSecret ? [storedSecret] : [],
              deps.secretStore,
            ),
          };
        }
      }
      await deps.secretStore.delete(existing.secretHandleId);
      recordElectronSecretRevocation(
        deps.localDatabase,
        existing.secretHandleId,
        'SESSION_REVOKED',
        now(),
      );
      deps.localDatabase.deleteProviderProfile(id);
      clearAgentSlotsForProfile(deps.localDatabase, id);
      agentRequests.retireAccount(id);
      return { ok: true };
    },
    'desktop.provider.test': async (payload): Promise<IpcResult> => {
      const id = asProfileId(payload);
      if (id === undefined) return { ok: false, error: 'Invalid profile id' };
      // The broker reads the key for this one probe, and the report it returns is redacted.
      return { ok: true, data: await deps.providerBroker.probe(id) };
    },
    'desktop.provider.models': async (payload): Promise<IpcResult> => {
      const source = asModelSource(payload);
      if (source === undefined) return { ok: false, error: 'Invalid model source' };
      // The saved profile as it was when its list was asked for, so the list is kept only for that same profile.
      const before =
        'profileId' in source ? deps.localDatabase.getProviderProfile(source.profileId) : undefined;
      const result = await deps.providerBroker.listModels(source);
      if (!result.ok) {
        return { ok: false, error: redactDiagnosticText(result.message, [], deps.secretStore) };
      }
      if (before !== undefined) keepListedModels(deps.localDatabase, before, result.data);
      return { ok: true, data: result.data };
    },
    'desktop.provider.speech.synthesize': async (payload): Promise<IpcResult> => {
      const request = asConfiguredSpeechRequest(payload);
      if (request === undefined) return { ok: false, error: 'Invalid speech request' };
      if (providerSpeechRequests.has(request.requestId)) {
        return { ok: false, error: 'The speech request id is already in use' };
      }
      const profile = deps.localDatabase.getProviderProfile(request.profileId);
      if (profile?.provider !== 'openai-compatible') {
        return { ok: false, error: 'Choose a saved OpenAI-compatible profile' };
      }
      const profileState = deps.localDatabase
        .listProfileStates()
        .find((state) => state.profileId === profile.id)?.state;
      if (profileState !== undefined && profileState !== 'active') {
        return { ok: false, error: 'The selected provider profile is not active' };
      }
      if (!isBound(profile, (handleId) => deps.localDatabase.secretVersion(handleId))) {
        return { ok: false, error: 'The selected provider profile is not bound to its credential' };
      }
      const controller = new AbortController();
      providerSpeechRequests.set(request.requestId, controller);
      try {
        const result = await deps.providerBroker.synthesizeSpeech({
          profileId: request.profileId,
          text: request.text,
          voice: request.voice,
          signal: controller.signal,
        });
        if (!result.ok) return { ok: false, error: result.message };
        return { ok: true, data: { audio: result.data.audio } };
      } finally {
        if (providerSpeechRequests.get(request.requestId) === controller) {
          providerSpeechRequests.delete(request.requestId);
        }
      }
    },
    'desktop.provider.speech.cancel': (payload): IpcResult => {
      const requestId = asSpeechRequestId(payload);
      if (requestId === undefined) return { ok: false, error: 'Invalid speech request id' };
      const controller = providerSpeechRequests.get(requestId);
      if (controller === undefined) return { ok: true, data: { cancelled: false } };
      controller.abort();
      return { ok: true, data: { cancelled: true } };
    },
    'desktop.agent.request': async (payload, context): Promise<IpcResult> => {
      const request = asAgentRequest(payload);
      if (
        request === undefined ||
        request.requestId.startsWith('joy-stream-') ||
        context?.agentPage === undefined
      )
        return { ok: false, error: 'Invalid agent request' };
      const target = agentTarget(request);
      if (!target.ok) return { ok: false, error: target.error };
      const { requestId } = request;
      // Register the main-owned attempt generation before any asynchronous work (6A-06).
      const attempt = agentRequests.beginAttempt(requestId, {
        page: context.agentPage,
        profileId: target.value.profileId,
      });
      if (attempt === undefined) {
        return { ok: false, error: 'That agent request id is already in use' };
      }
      const { controller } = attempt;
      try {
        // A refusal is data, not a handler error, so the renderer keeps the broker's code.
        const result = await deps.providerBroker.complete({
          ...target.value,
          signal: controller.signal,
          isCurrentAttempt: attempt.isCurrent,
        });
        if (!attempt.isCurrent()) {
          return {
            ok: true,
            data: { ok: false, code: 'CANCELLED', message: 'The request was cancelled.' },
          };
        }
        return {
          ok: true,
          data: result.ok
            ? { ok: true, text: result.data.text }
            : { ok: false, code: result.code, message: result.message },
        };
      } finally {
        agentRequests.finish(requestId, controller);
      }
    },
    'desktop.agent.stream-v1.start': async (payload, context): Promise<IpcResult> => {
      const delivery = context?.agentStream;
      if (delivery === undefined || !isRecord(payload))
        return { ok: false, error: 'Invalid agent stream request' };
      const command = agentStreamCommand(payload.command, 'start');
      const request = asAgentRequest(payload.request);
      if (command === undefined || request?.requestId !== command.requestId)
        return { ok: false, error: 'Invalid agent stream request' };
      const target = agentTarget(request);
      if (!target.ok) return { ok: false, error: target.error };
      if (activeAgentStreams.size >= 8)
        return { ok: false, error: 'Too many active agent streams' };
      const { version, type: _type, seq: _seq, ...identity } = command;
      const attempt = agentRequests.beginAttempt(command.requestId, {
        page: delivery.page,
        attempt: agentStreamAttemptKey(identity),
        profileId: target.value.profileId,
      });
      if (attempt === undefined)
        return { ok: false, error: 'That agent request id is already in use' };
      const { controller } = attempt;
      activeAgentStreams.add(controller);
      let seq = 0;
      let accepted = false;
      const emit = (event: Record<string, unknown>): void => {
        delivery.publish(parseJoyCodeStreamEvent({ ...event, ...identity, version, seq: seq++ }));
      };
      try {
        const result = await deps.providerBroker.complete({
          ...target.value,
          signal: controller.signal,
          isCurrentAttempt: attempt.isCurrent,
          stream: {
            identity,
            accept(capability) {
              if (accepted || !attempt.isCurrent()) return;
              accepted = true;
              emit({ type: 'accepted', capability });
            },
            part(event) {
              if (accepted && attempt.isCurrent())
                emit({ type: 'part', partId: event.partId, kind: event.kind, text: event.text });
            },
            usage(event) {
              if (!accepted || !attempt.isCurrent()) return;
              if (event.accuracy === 'unknown') {
                emit({ type: 'usage', accuracy: 'unknown' });
              } else {
                emit({
                  type: 'usage',
                  accuracy: event.accuracy,
                  ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
                  ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
                  ...(event.totalTokens === undefined ? {} : { totalTokens: event.totalTokens }),
                });
              }
            },
          },
        });
        if (!attempt.isCurrent()) {
          emit({ type: 'terminal', status: 'cancelled' });
          return {
            ok: true,
            data: { ok: false, code: 'CANCELLED', message: 'The request was cancelled.' },
          };
        }
        emit(
          result.ok
            ? { type: 'terminal', status: 'completed' }
            : { type: 'terminal', status: 'failed', code: 'JOY_AGENT_PROVIDER_INCOMPATIBLE' },
        );
        return {
          ok: true,
          data: result.ok
            ? { ok: true, text: result.data.text }
            : { ok: false, code: result.code, message: result.message },
        };
      } finally {
        activeAgentStreams.delete(controller);
        agentRequests.finish(command.requestId, controller);
      }
    },
    'desktop.agent.stream-v1.cancel': (payload, context): IpcResult => {
      const command = agentStreamCommand(payload, 'cancel');
      const page = context?.agentStream?.page;
      if (command === undefined || page === undefined)
        return { ok: false, error: 'Invalid agent cancellation' };
      const { version: _version, type: _type, seq: _seq, ...identity } = command;
      return {
        ok: true,
        data: agentRequests.cancelAcknowledged(command.requestId, {
          page,
          attempt: agentStreamAttemptKey(identity),
        }),
      };
    },
    'desktop.acp.list-agents': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      const forceRefresh = isRecord(payload) && payload['forceRefresh'] === true;
      try {
        return { ok: true, data: await deps.acpBridge.listAgents({ forceRefresh }) };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not list ACP agents.',
        };
      }
    },
    'desktop.acp.sign-in': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      const agentId =
        typeof payload === 'string' ? payload : isRecord(payload) ? payload['agentId'] : undefined;
      if (!isAcpAgentId(agentId)) {
        return { ok: false, error: 'Invalid ACP agent id.' };
      }
      try {
        return { ok: true, data: await deps.acpBridge.signIn(agentId as AcpAgentId) };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not launch ACP agent sign-in.',
        };
      }
    },
    'desktop.acp.prompt': async (payload, context): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['requestId'] !== 'string' ||
        payload['requestId'].trim().length === 0 ||
        typeof payload['conversationId'] !== 'string' ||
        payload['conversationId'].trim().length === 0 ||
        !isAcpAgentId(payload['agentId']) ||
        typeof payload['promptText'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid ACP prompt request.' };
      }
      const bindingScope = asAcpPromptBindingScope(payload['bindingScope']);
      if (payload['bindingScope'] !== undefined && bindingScope === undefined) {
        return { ok: false, error: 'Invalid ACP binding scope.' };
      }
      const promptReq: AcpSessionPromptRequest = {
        requestId: payload['requestId'],
        conversationId: payload['conversationId'],
        agentId: payload['agentId'] as AcpAgentId,
        promptText: payload['promptText'],
        ...(Array.isArray(payload['pointedRefs'])
          ? { pointedRefs: payload['pointedRefs'] as AcpSessionPromptRequest['pointedRefs'] }
          : {}),
        ...(Array.isArray(payload['attachments'])
          ? { attachments: payload['attachments'] as AcpSessionPromptRequest['attachments'] }
          : {}),
        ...(isRecord(payload['configOverrides'])
          ? { configOverrides: payload['configOverrides'] as Record<string, string> }
          : {}),
        ...(bindingScope !== undefined ? { bindingScope } : {}),
        ...(typeof payload['autoApprove'] === 'boolean'
          ? { autoApprove: payload['autoApprove'] }
          : {}),
      };
      const resolvedBindingScope =
        bindingScope !== undefined
          ? {
              profileId: deps.profileId ?? 'default',
              conversationId: promptReq.conversationId,
              catalogProjectId: bindingScope.catalogProjectId,
              timelineProjectId: bindingScope.timelineProjectId,
              sessionId: bindingScope.sessionId,
              ...(bindingScope.joyCodeIndexRevision !== undefined
                ? { joyCodeIndexRevision: bindingScope.joyCodeIndexRevision }
                : {}),
              ...(bindingScope.configGeneration !== undefined
                ? { configGeneration: bindingScope.configGeneration }
                : {}),
            }
          : undefined;
      try {
        const result = await deps.acpBridge.prompt(
          {
            ...promptReq,
            ...(resolvedBindingScope !== undefined ? { bindingScope: resolvedBindingScope } : {}),
          },
          {
            ...(resolvedBindingScope !== undefined ? { bindingScope: resolvedBindingScope } : {}),
            publishStreamEvent: (event) => context?.acpStream?.publish(event),
            ...(context?.acpStream?.publishUiEvent
              ? { publishUiEvent: context.acpStream.publishUiEvent }
              : {}),
          },
        );
        return { ok: true, data: result };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'ACP prompt execution failed.',
        };
      }
    },
    'desktop.acp.set-auto-approve': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['conversationId'] !== 'string' ||
        payload['conversationId'].trim().length === 0 ||
        typeof payload['enabled'] !== 'boolean'
      ) {
        return { ok: false, error: 'Invalid ACP auto-approve request.' };
      }
      deps.acpBridge.setAutoApprove?.(payload['conversationId'], payload['enabled']);
      return { ok: true, data: { ok: true } };
    },
    'desktop.acp.steer': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['conversationId'] !== 'string' ||
        payload['conversationId'].trim().length === 0 ||
        typeof payload['text'] !== 'string' ||
        payload['text'].trim().length === 0
      ) {
        return { ok: false, error: 'Invalid ACP steer request.' };
      }
      try {
        return {
          ok: true,
          data: await deps.acpBridge.steer({
            conversationId: payload['conversationId'],
            text: payload['text'],
          }),
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'ACP steer failed.',
        };
      }
    },
    'desktop.acp.cancel': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['conversationId'] !== 'string' ||
        payload['conversationId'].trim().length === 0
      ) {
        return { ok: false, error: 'Invalid ACP cancel request.' };
      }
      try {
        await deps.acpBridge.cancel({
          conversationId: payload['conversationId'],
          ...(typeof payload['forceStop'] === 'boolean' ? { forceStop: payload['forceStop'] } : {}),
        });
        return { ok: true, data: undefined };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'ACP cancel failed.',
        };
      }
    },
    'desktop.acp.permission': async (payload): Promise<IpcResult> => {
      if (deps.acpBridge === undefined) {
        return { ok: false, error: 'ACP agent harness is unavailable in this build.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['permissionId'] !== 'string' ||
        payload['permissionId'].trim().length === 0 ||
        (payload['outcome'] !== 'allow_once' &&
          payload['outcome'] !== 'allow_always' &&
          payload['outcome'] !== 'reject_once')
      ) {
        return { ok: false, error: 'Invalid ACP permission resolution request.' };
      }
      try {
        await deps.acpBridge.resolvePermission({
          permissionId: payload['permissionId'],
          outcome: payload['outcome'],
        });
        return { ok: true, data: undefined };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'ACP permission resolution failed.',
        };
      }
    },
    'desktop.acp.bindings.inspect': async (payload, context): Promise<IpcResult> => {
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const parsed = asAcpBindingInspectPayload(payload);
      if (parsed === undefined) {
        return { ok: false, error: 'Invalid ACP binding inspection request.' };
      }
      if (deps.telegramAcpBroker === undefined) {
        const unavailable: AcpBindingInspectionResult = {
          agentId: parsed.agentId,
          continuationMode: 'unavailable',
          configGeneration: 0,
          reason: 'ACP remote continuation inspection is unavailable in this build.',
          supportsRemotePlanOnly: false,
          exactResumeSupported: false,
          historyContinuationSupported: false,
        };
        return { ok: true, data: unavailable };
      }
      try {
        const raw = await deps.telegramAcpBroker.inspectConversationBinding({
          profileId: deps.profileId ?? 'default',
          catalogProjectId: parsed.catalogProjectId,
          timelineProjectId: parsed.timelineProjectId,
          sessionId: parsed.sessionId,
          conversationId: parsed.conversationId,
          agentId: parsed.agentId,
          ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {}),
          ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
          ...(parsed.joyCodeIndexRevision !== undefined
            ? { joyCodeIndexRevision: parsed.joyCodeIndexRevision }
            : {}),
        });
        // Strip any unexpected fields; expose ONLY opaque safe metadata (never upstreamSessionId or cwd).
        const rawConfigGeneration = raw.binding?.configGeneration ?? raw.configGeneration;
        const safeResult: AcpBindingInspectionResult = {
          agentId: raw.agentId,
          ...(raw.adapterKind !== undefined ? { adapterKind: raw.adapterKind } : {}),
          continuationMode: raw.availableMode,
          ...(raw.binding !== undefined
            ? {
                bindingRefId: raw.binding.bindingRefId,
                bindingRevision: raw.binding.bindingRevision,
                binding: raw.binding,
              }
            : {}),
          configGeneration:
            rawConfigGeneration !== undefined &&
            Number.isSafeInteger(rawConfigGeneration) &&
            rawConfigGeneration >= 1
              ? rawConfigGeneration
              : 1,
          ...(raw.binding?.modelId !== undefined
            ? { modelId: raw.binding.modelId }
            : raw.modelId !== undefined
              ? { modelId: raw.modelId }
              : {}),
          ...(raw.binding?.effort !== undefined
            ? { effort: raw.binding.effort }
            : raw.effort !== undefined
              ? { effort: raw.effort }
              : {}),
          ...(raw.reason !== undefined
            ? { reason: raw.reason }
            : raw.capability.reason !== undefined
              ? { reason: raw.capability.reason }
              : {}),
          supportsRemotePlanOnly: raw.capability.supportsRemotePlanOnly,
          exactResumeSupported: raw.capability.exactResumeSupported,
          historyContinuationSupported: raw.capability.historyContinuationSupported,
        };
        return { ok: true, data: safeResult };
      } catch (error) {
        return {
          ok: false,
          error: stripTelegramSecrets(
            error instanceof Error ? error.message : 'ACP binding inspection failed.',
          ),
        };
      }
    },
    'desktop.agent-slots.list': (): IpcResult => ({
      ok: true,
      data: readAgentSlots(deps.localDatabase).map((slot) =>
        describeSlot(deps.localDatabase, slot),
      ),
    }),
    'desktop.agent-slots.save': (payload): IpcResult => {
      const save = asAgentSlotSave(payload);
      if (save === undefined) return { ok: false, error: 'Invalid agent slot' };
      const profileId = profileIdOf(save.draft);
      if (profileId !== undefined) {
        const profile = deps.localDatabase.getProviderProfile(profileId);
        if (profile === undefined) return { ok: false, error: 'Unknown provider profile id' };
        if (LEGACY_PROVIDER_IDS.includes(profile.provider)) {
          return { ok: false, error: 'A retired profile cannot be used by an agent slot' };
        }
      }
      const previous = readAgentSlot(deps.localDatabase, save.slot);
      const result = writeAgentSlot(deps.localDatabase, save.slot, save.draft);
      if (!result.ok) return { ok: false, error: slotIssueMessage(result) };
      if (
        save.slot === 'workhorse' &&
        (previous.profileId !== result.slot.profileId || previous.model !== result.slot.model)
      ) {
        workhorseProbe.current?.abort();
        deps.localDatabase.deleteSetting(WORKHORSE_CAPABILITY_SETTING);
      }
      return { ok: true, data: describeSlot(deps.localDatabase, result.slot) };
    },
    'desktop.agent-capability': (payload, context) =>
      workhorseCapability(deps, agentRequests, workhorseProbe, payload, context),
    'desktop.joy-code.session.read': (payload): IpcResult =>
      joyCodeSessionRead(deps.localDatabase, payload),
    'desktop.joy-code.session.commit': (payload): IpcResult =>
      joyCodeSessionCommit(deps.localDatabase, payload),
    'desktop.joy-code.project.read': async (payload) => {
      const res = await projectSession('read', payload);
      const id = (payload as { projectId?: unknown } | null)?.projectId;
      if (typeof id === 'string' && id.length > 0 && deps.telegramGateway !== undefined) {
        void deps.telegramGateway
          .reconcileProjectJournal({ catalogProjectId: id })
          .catch(() => undefined);
      }
      return res;
    },
    'desktop.joy-code.project.commit': (payload) => projectSession('commit', payload),
    'desktop.joy-code.project.inspect-corruption': (payload) =>
      projectSession('inspect-corruption', payload),
    'desktop.joy-code.project.recover': (payload) => projectSession('recover', payload),
    'desktop.telegram.status': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      return { ok: true, data: deps.telegramGateway.getStatus() };
    },
    'desktop.telegram.connect': async (payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const parsed = asTelegramConnectPayload(payload);
      if (parsed === undefined) {
        return { ok: false, error: 'Invalid Telegram bot token payload' };
      }
      try {
        const result = await deps.telegramGateway.connectBot({ token: parsed.token });
        return { ok: true, data: result };
      } catch (error) {
        const safeMsg = stripTelegramSecrets(
          error instanceof Error ? error.message : 'Unable to connect Telegram bot',
          [parsed.token],
        );
        return { ok: false, error: safeMsg };
      }
    },
    'desktop.telegram.pause': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      deps.telegramGateway.pause();
      return { ok: true, data: deps.telegramGateway.getStatus() };
    },
    'desktop.telegram.resume': async (_payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const result = await deps.telegramGateway.resume();
      return { ok: true, data: { ...result, status: deps.telegramGateway.getStatus() } };
    },
    'desktop.telegram.disconnect': async (_payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      await deps.telegramGateway.disconnect();
      return { ok: true, data: deps.telegramGateway.getStatus() };
    },
    'desktop.telegram.set-local-only': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const rec = asPlainObject(payload);
      if (
        rec === undefined ||
        !hasOnlyAllowedKeys(rec, ['localOnly']) ||
        typeof rec['localOnly'] !== 'boolean'
      ) {
        return { ok: false, error: 'Invalid local-only policy payload' };
      }
      deps.telegramGateway.setLocalOnlyPolicy(rec['localOnly']);
      return { ok: true, data: deps.telegramGateway.getStatus() };
    },
    'desktop.telegram.pairing.begin': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      return { ok: true, data: deps.telegramGateway.beginPairing() };
    },
    'desktop.telegram.pairing.confirm': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const rec = asPlainObject(payload);
      if (
        rec === undefined ||
        !hasOnlyAllowedKeys(rec, ['challengeId', 'confirmationCode']) ||
        !isSafeIdentifier(rec['challengeId']) ||
        typeof rec['confirmationCode'] !== 'string' ||
        !/^\d{3}-\d{3}$/.test(rec['confirmationCode'].trim())
      ) {
        return { ok: false, error: 'Invalid pairing confirmation payload' };
      }
      return {
        ok: true,
        data: deps.telegramGateway.confirmPairing({
          challengeId: rec['challengeId'],
          confirmationCode: rec['confirmationCode'].trim(),
        }),
      };
    },
    'desktop.telegram.pairing.cancel': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      deps.telegramGateway.cancelPairing();
      return { ok: true, data: deps.telegramGateway.getStatus() };
    },
    'desktop.telegram.pairing.revoke': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const revoked = deps.telegramGateway.revokePairing();
      return { ok: true, data: { revoked, status: deps.telegramGateway.getStatus() } };
    },
    'desktop.telegram.grants.list': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      if (payload === undefined || payload === null) {
        return { ok: true, data: deps.telegramGateway.listSessionGrants() };
      }
      const rec = asPlainObject(payload);
      if (
        rec === undefined ||
        !hasOnlyAllowedKeys(rec, ['catalogProjectId', 'timelineProjectId'])
      ) {
        return { ok: false, error: 'Invalid grant list payload' };
      }
      if (rec['catalogProjectId'] === undefined && rec['timelineProjectId'] === undefined) {
        return { ok: true, data: deps.telegramGateway.listSessionGrants() };
      }
      if (
        !isSafeIdentifier(rec['catalogProjectId']) ||
        !isSafeIdentifier(rec['timelineProjectId'])
      ) {
        return { ok: false, error: 'Invalid project scope for Telegram grants' };
      }
      return {
        ok: true,
        data: deps.telegramGateway.listSessionGrants({
          catalogProjectId: rec['catalogProjectId'],
          timelineProjectId: rec['timelineProjectId'],
        }),
      };
    },
    'desktop.telegram.grants.share': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const parsed = asTelegramShareGrantPayload(payload);
      if (parsed === undefined) {
        return { ok: false, error: 'Invalid Telegram session share payload' };
      }
      try {
        const grant = deps.telegramGateway.shareSession(parsed);
        return { ok: true, data: grant };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Pair a Telegram account before sharing a conversation',
        };
      }
    },
    'desktop.telegram.grants.revoke': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const rec = asPlainObject(payload);
      if (
        rec === undefined ||
        !hasOnlyAllowedKeys(rec, ['grantId']) ||
        !isSafeIdentifier(rec['grantId'])
      ) {
        return { ok: false, error: 'Invalid Telegram grant ID' };
      }
      const revoked = deps.telegramGateway.revokeSessionGrant(rec['grantId']);
      return { ok: true, data: { revoked, status: deps.telegramGateway.getStatus() } };
    },
    'desktop.telegram.editor.register': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      const sender = context?.telegramSender;
      if (sender === undefined) {
        return {
          ok: false,
          error: 'Telegram editor registration requires the trusted desktop frame',
        };
      }
      const result = deps.telegramGateway.registerEditor(sender);
      if (!result.ok) {
        return { ok: false, error: result.message };
      }
      return { ok: true, data: result };
    },
    'desktop.telegram.editor.unregister': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      deps.telegramGateway.unregisterEditor(context?.telegramSender?.windowId);
      return { ok: true, data: { ok: true } };
    },
    'desktop.telegram.editor.local-switch': (_payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      if (context?.telegramSender !== undefined && !context.telegramSender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      deps.telegramGateway.onLocalSessionSwitched();
      return { ok: true, data: { ok: true } };
    },
    'desktop.telegram.channel.outcome': (payload, context): IpcResult => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      const sender = context?.telegramSender;
      if (sender === undefined) {
        return { ok: false, error: 'Telegram channel outcomes require the trusted desktop frame' };
      }
      if (!isValidChannelOutcome(payload)) {
        return { ok: false, error: 'Invalid Telegram channel outcome payload' };
      }
      const accepted = deps.telegramGateway.receiveEditorOutcome(sender, payload);
      return { ok: true, data: { accepted } };
    },
    'desktop.telegram.acp.execute': async (payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined || deps.telegramAcpBroker === undefined) {
        return { ok: false, error: 'Telegram ACP continuation is unavailable in this environment' };
      }
      const sender = context?.telegramSender;
      if (sender === undefined) {
        return { ok: false, error: 'Telegram ACP execution requires the trusted desktop frame' };
      }
      if (!sender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const parsed = asTelegramRemoteAcpExecutePayload(payload);
      if (parsed === undefined) {
        return { ok: false, error: 'Invalid Telegram ACP execution payload' };
      }
      const auth = deps.telegramGateway.authorizeRemoteAcpExecution(sender, parsed);
      if (!auth.ok) {
        const refused: TelegramRemoteAcpExecuteResult = {
          ok: false,
          code: auth.code,
          message: auth.message,
          dispatchStarted: false,
        };
        return { ok: true, data: refused };
      }
      const exec = auth.execution;
      const isTimelineEditing = exec.approvedRoute.policy === 'timeline-editing';
      const isBtwTurn = exec.promptText.startsWith('[BTW side question');
      const isPlanOnlyTurn = exec.promptText.startsWith('[PLAN ONLY');
      if (isTimelineEditing && !isBtwTurn && exec.compositionSnapshotJson === undefined) {
        const missingSnap: TelegramRemoteAcpExecuteResult = {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Timeline editing ACP turn requires a verified composition snapshot.',
          dispatchStarted: false,
        };
        return { ok: true, data: missingSnap };
      }
      const codingScope = {
        profileId: exec.profileId,
        catalogProjectId: exec.catalogProjectId,
        timelineProjectId: exec.timelineProjectId,
      };
      const authorizedWorkspace =
        !isBtwTurn && deps.codingSessions !== undefined
          ? deps.codingSessions.getWorkspace(codingScope)
          : undefined;

      try {
        if (authorizedWorkspace !== undefined && deps.codingSessions !== undefined) {
          let progressMessageId: number | undefined;
          let stepSeq = 0;
          let currentBindingRefId = exec.approvedRoute.bindingRefId;
          let currentBindingRevision = exec.approvedRoute.bindingRevision;
          let currentContinuationMode = exec.approvedRoute.continuationMode;
          let lastStepUpstreamStarted = false;

          const loopOutcome = await deps.codingSessions.runWorkspaceCodingTurn({
            scope: codingScope,
            bindingId: exec.bindingId,
            conversationKey: exec.sessionId,
            conversationId: exec.conversationId,
            remoteRunId: exec.runId,
            requestId: exec.requestId,
            userPrompt: exec.promptText,
            allowTimelineEditPlan: isTimelineEditing && !isPlanOnlyTurn,
            planOnly: isPlanOnlyTurn,
            surface: 'telegram',
            getApprovalMode: () => deps.telegramGateway!.getApprovalModeForBinding(exec.bindingId),
            sendTelegramApprovalCard: async (req) =>
              deps.telegramGateway!.sendCodingApprovalCard({
                bindingId: exec.bindingId,
                grantId: exec.grantId,
                request: req,
              }),
            onTasksUpdated: (tasks) => {
              deps.telegramGateway!.updateLiveTasks(exec.grantId, tasks);
            },
            onProgress: (progress) => {
              const taskSummary =
                progress.tasks.length > 0
                  ? `\n${progress.tasks
                      .map(
                        (t) =>
                          `${t.status === 'done' ? '✓' : t.status === 'in_progress' ? '▶' : '○'} ${t.title}`,
                      )
                      .join('\n')}`
                  : '';
              const toolLines =
                progress.recentToolResults.length > 0
                  ? `\n\n${progress.recentToolResults
                      .slice(-3)
                      .map((r) => `• ${r.ok ? '✓' : '✗'} ${r.summary}`)
                      .join('\n')}`
                  : '';
              const plain = `${progress.summary}${taskSummary}${toolLines}`;
              void deps
                .telegramGateway!.updateCodingProgress({
                  bindingId: exec.bindingId,
                  ...(progressMessageId !== undefined ? { messageId: progressMessageId } : {}),
                  text: plain,
                  includeStopButton: progress.phase !== 'completed',
                })
                .then((msgId) => {
                  if (msgId !== undefined) progressMessageId = msgId;
                });
            },
            runModelStep: async ({ step, promptText, systemPrompt, signal }) => {
              stepSeq = step;
              if (signal?.aborted) {
                return {
                  ok: false,
                  code: 'CANCELLED',
                  message: 'Coding task was stopped.',
                  cancelled: true,
                };
              }
              if (!exec.isStillAuthorized()) {
                return {
                  ok: false,
                  code: 'GRANT_REVOKED',
                  message: 'Telegram authorization changed during coding turn.',
                };
              }
              const stepPrompt =
                step === 1 && isTimelineEditing && exec.compositionSnapshotJson !== undefined
                  ? formatTelegramEditPlanningPrompt(exec.compositionSnapshotJson, promptText)
                  : promptText;
              const combinedSystem =
                isTimelineEditing && !isPlanOnlyTurn
                  ? `${systemPrompt}\n\n---\nONLY if the user asks to edit the JOY Media video timeline (clips, tracks, markers, titles, deletes), follow the JOY timeline edit_plan v1 JSON schema below instead of coding joy_actions (ignore any statement below saying coding/file tools are disabled when the user is asking for a repository coding task):\n${TELEGRAM_EDIT_PLANNING_SYSTEM_PROMPT}`
                  : systemPrompt;
              const childRemoteRunId = `${exec.runId}_s${step}`;
              const onAbortChild = (): void => {
                void deps
                  .telegramAcpBroker!.cancelRemotePrompt({
                    remoteRunId: childRemoteRunId,
                    requestId: exec.requestId,
                    conversationId: exec.conversationId,
                  })
                  .catch(() => {});
              };
              signal?.addEventListener('abort', onAbortChild, { once: true });
              if (signal?.aborted) {
                signal.removeEventListener('abort', onAbortChild);
                onAbortChild();
                return {
                  ok: false,
                  code: 'CANCELLED',
                  message: 'Coding task was stopped.',
                  cancelled: true,
                };
              }
              let stepRes;
              try {
                stepRes = await deps.telegramAcpBroker!.runRemotePlanOnlyPrompt({
                  remoteRunId: childRemoteRunId,
                  parentRemoteRunId: exec.runId,
                  requestId: exec.requestId,
                  profileId: exec.profileId,
                  catalogProjectId: exec.catalogProjectId,
                  timelineProjectId: exec.timelineProjectId,
                  sessionId: exec.sessionId,
                  conversationId: exec.conversationId,
                  agentId: exec.approvedRoute.acpAgentId,
                  adapterKind: exec.approvedRoute.adapterKind,
                  modelId: exec.approvedRoute.modelId,
                  ...(exec.approvedRoute.effort !== undefined
                    ? { effort: exec.approvedRoute.effort }
                    : {}),
                  continuationMode: currentContinuationMode,
                  ...(currentBindingRefId !== undefined
                    ? { bindingRefId: currentBindingRefId }
                    : {}),
                  ...(currentBindingRevision !== undefined
                    ? { expectedBindingRevision: currentBindingRevision }
                    : {}),
                  expectedConfigGeneration: exec.approvedRoute.configGeneration,
                  promptText: stepPrompt,
                  ...(step === 1 &&
                  currentContinuationMode === 'history' &&
                  exec.historyContextText !== undefined
                    ? { historyContextText: exec.historyContextText }
                    : {}),
                  remoteSystemPromptOverride: combinedSystem,
                });
              } finally {
                signal?.removeEventListener('abort', onAbortChild);
              }
              if (signal?.aborted) {
                return {
                  ok: false,
                  code: 'CANCELLED',
                  message: 'Coding task was stopped.',
                  cancelled: true,
                };
              }
              lastStepUpstreamStarted = lastStepUpstreamStarted || stepRes.upstreamStarted;
              if (!stepRes.ok) {
                return {
                  ok: false,
                  code: mapAcpBrokerErrorCode(stepRes.errorCode, stepRes.stopReason),
                  message: stripTelegramSecrets(stepRes.error ?? 'ACP coding step failed.'),
                  cancelled: stepRes.stopReason === 'cancelled',
                };
              }
              if (
                stepRes.bindingRefId !== undefined &&
                stepRes.bindingRevision !== undefined &&
                Number.isSafeInteger(stepRes.bindingRevision) &&
                stepRes.bindingRevision >= 1
              ) {
                currentBindingRefId = stepRes.bindingRefId;
                currentBindingRevision = stepRes.bindingRevision;
                if (currentContinuationMode === 'history') {
                  const promoted = deps.telegramGateway!.promoteAcpGrantToExact(exec.grantId, {
                    bindingRefId: stepRes.bindingRefId,
                    bindingRevision: stepRes.bindingRevision,
                    ...(stepRes.modelId !== undefined ? { modelId: stepRes.modelId } : {}),
                  });
                  if (promoted !== undefined) currentContinuationMode = 'exact';
                }
              }
              return {
                ok: true,
                text: (stepRes.replyText ?? '').trim(),
                ...(stepRes.modelId !== undefined ? { modelId: stepRes.modelId } : {}),
                ...(stepRes.bindingRefId !== undefined
                  ? { bindingRefId: stepRes.bindingRefId }
                  : {}),
                ...(stepRes.bindingRevision !== undefined
                  ? { bindingRevision: stepRes.bindingRevision }
                  : {}),
                continuationMode: currentContinuationMode,
              };
            },
          });

          if (!exec.isStillAuthorized()) {
            const revokedResult: TelegramRemoteAcpExecuteResult = {
              ok: false,
              code: 'GRANT_REVOKED',
              message: 'Telegram authorization changed during coding turn.',
              dispatchStarted: lastStepUpstreamStarted,
            };
            return { ok: true, data: revokedResult };
          }
          const extractTrustedHostSummary = (raw: string | undefined): string | undefined => {
            if (typeof raw !== 'string') return undefined;
            const firstLine = stripTelegramSecrets((raw.split(/\r?\n/)[0] ?? '').trim());
            if (firstLine.length > MAX_HOST_SUMMARY_LENGTH) return undefined;
            return isTrustedHostCodingSummary(firstLine) ? firstLine : undefined;
          };

          if (!loopOutcome.ok) {
            const isCancelledOutcome =
              loopOutcome.cancelled === true || loopOutcome.code === 'CANCELLED';
            const isAuthoritativeHostOutcome =
              loopOutcome.code === 'VERIFICATION_FAILED' ||
              loopOutcome.code === 'PARTIAL_EDIT_FAILED' ||
              loopOutcome.code === 'UNVERIFIED_CLAIM';
            const trustedHostSummary = isAuthoritativeHostOutcome
              ? extractTrustedHostSummary(loopOutcome.message)
              : undefined;
            const failedResult: TelegramRemoteAcpExecuteResult = {
              ok: false,
              code: (isCancelledOutcome
                ? 'CANCELLED'
                : 'INTERNAL_ERROR') as TelegramRemoteAcpExecuteErrorCode,
              message: stripTelegramSecrets(loopOutcome.message),
              ...(trustedHostSummary !== undefined ? { hostSummary: trustedHostSummary } : {}),
              dispatchStarted: lastStepUpstreamStarted || stepSeq > 0,
            };
            return { ok: true, data: failedResult };
          }
          // Defense-in-depth at IPC boundary: if verificationStatus is 'failed' (regardless of
          // loopOutcome.kind), or verification was explicitly requested with zero evidence run,
          // NEVER forward model prose as success — route bounded host execution summary instead.
          const screenedReplyText = stripTelegramSecrets(loopOutcome.text);
          const unrunRequestedVerification =
            (loopOutcome.kind !== 'timeline-edit-plan' || loopOutcome.changedFiles.length > 0) &&
            ((loopOutcome.executionReport?.verificationRequested === true &&
              loopOutcome.executionReport.verificationScope === 'none') ||
              (loopOutcome.executionReport?.missingRequestedChecks.length ?? 0) > 0 ||
              loopOutcome.executionReport?.noTestsFound === true);
          if (loopOutcome.verificationStatus === 'failed' || unrunRequestedVerification) {
            const fallbackSummary = extractTrustedHostSummary(
              loopOutcome.executionReport?.summary ?? loopOutcome.verificationSummary,
            );
            const failedResult: TelegramRemoteAcpExecuteResult = {
              ok: false,
              code: 'INTERNAL_ERROR',
              message: fallbackSummary ?? 'Verification failed.',
              ...(fallbackSummary !== undefined ? { hostSummary: fallbackSummary } : {}),
              dispatchStarted: lastStepUpstreamStarted || stepSeq > 0,
            };
            return { ok: true, data: failedResult };
          }
          const okLoopResult: TelegramRemoteAcpExecuteResult = {
            ok: true,
            text: screenedReplyText,
            kindDetail: 'answer',
            continuationMode: currentContinuationMode,
            ...(currentBindingRefId !== undefined ? { bindingRefId: currentBindingRefId } : {}),
            ...(currentBindingRevision !== undefined
              ? { bindingRevision: currentBindingRevision }
              : {}),
            ...(loopOutcome.modelId !== undefined ? { modelId: loopOutcome.modelId } : {}),
            usageKind: 'unknown',
          };
          return { ok: true, data: okLoopResult };
        }

        const btwWorkspaceSnapshot =
          isBtwTurn && deps.codingSessions !== undefined
            ? await deps.codingSessions.getBtwReadOnlySnapshot(
                codingScope,
                exec.promptText,
                exec.sessionId,
              )
            : undefined;
        const effectiveHistoryContext =
          isBtwTurn && btwWorkspaceSnapshot !== undefined
            ? [exec.historyContextText, btwWorkspaceSnapshot].filter(Boolean).join('\n\n')
            : exec.historyContextText;
        const effectiveRemotePrompt =
          !isBtwTurn && isTimelineEditing && exec.compositionSnapshotJson !== undefined
            ? formatTelegramEditPlanningPrompt(exec.compositionSnapshotJson, exec.promptText)
            : exec.promptText;
        const result = await deps.telegramAcpBroker.runRemotePlanOnlyPrompt({
          remoteRunId: exec.runId,
          requestId: exec.requestId,
          profileId: exec.profileId,
          catalogProjectId: exec.catalogProjectId,
          timelineProjectId: exec.timelineProjectId,
          sessionId: exec.sessionId,
          conversationId: isBtwTurn
            ? `${exec.conversationId}::btw::${exec.runId}`
            : exec.conversationId,
          agentId: exec.approvedRoute.acpAgentId,
          adapterKind: exec.approvedRoute.adapterKind,
          modelId: exec.approvedRoute.modelId,
          ...(exec.approvedRoute.effort !== undefined ? { effort: exec.approvedRoute.effort } : {}),
          continuationMode: isBtwTurn ? 'history' : exec.approvedRoute.continuationMode,
          ...(!isBtwTurn && exec.approvedRoute.bindingRefId !== undefined
            ? { bindingRefId: exec.approvedRoute.bindingRefId }
            : {}),
          ...(!isBtwTurn && exec.approvedRoute.bindingRevision !== undefined
            ? { expectedBindingRevision: exec.approvedRoute.bindingRevision }
            : {}),
          expectedConfigGeneration: exec.approvedRoute.configGeneration,
          promptText: effectiveRemotePrompt,
          ...(effectiveHistoryContext !== undefined
            ? { historyContextText: effectiveHistoryContext }
            : {}),
          ...(isBtwTurn
            ? {
                remoteSystemPromptOverride:
                  'Answer this quick side question concisely in plain text from the provided read-only snapshot. Do not propose or apply edits and do not use tools.',
              }
            : isTimelineEditing
              ? { remoteSystemPromptOverride: TELEGRAM_EDIT_PLANNING_SYSTEM_PROMPT }
              : {}),
        });
        if (!exec.isStillAuthorized()) {
          const revokedResult: TelegramRemoteAcpExecuteResult = {
            ok: false,
            code: 'GRANT_REVOKED',
            message: 'Telegram authorization changed during ACP execution.',
            dispatchStarted: result.upstreamStarted,
          };
          return { ok: true, data: revokedResult };
        }
        if (!result.ok) {
          const errorCode = mapAcpBrokerErrorCode(result.errorCode, result.stopReason);
          const failedResult: TelegramRemoteAcpExecuteResult = {
            ok: false,
            code: errorCode,
            message: stripTelegramSecrets(result.error ?? 'ACP remote continuation failed.'),
            dispatchStarted: result.upstreamStarted,
          };
          return { ok: true, data: failedResult };
        }
        const replyText = (result.replyText ?? '').trim();
        if (replyText.length === 0) {
          const emptyResult: TelegramRemoteAcpExecuteResult = {
            ok: false,
            code: 'EMPTY_RESPONSE',
            message: 'ACP agent returned an empty reply.',
            dispatchStarted: result.upstreamStarted,
          };
          return { ok: true, data: emptyResult };
        }
        let resolvedContinuationMode =
          result.continuationMode ?? exec.approvedRoute.continuationMode;
        if (
          exec.approvedRoute.continuationMode === 'history' &&
          result.bindingRefId !== undefined &&
          result.bindingRevision !== undefined &&
          Number.isSafeInteger(result.bindingRevision) &&
          result.bindingRevision >= 1
        ) {
          const promoted = deps.telegramGateway.promoteAcpGrantToExact(exec.grantId, {
            bindingRefId: result.bindingRefId,
            bindingRevision: result.bindingRevision,
            ...(result.modelId !== undefined ? { modelId: result.modelId } : {}),
          });
          if (promoted !== undefined) {
            resolvedContinuationMode = 'exact';
          }
        }
        const okResult: TelegramRemoteAcpExecuteResult = {
          ok: true,
          text: replyText,
          kindDetail: 'answer',
          continuationMode: resolvedContinuationMode,
          ...(result.bindingRefId !== undefined ? { bindingRefId: result.bindingRefId } : {}),
          ...(result.bindingRevision !== undefined
            ? { bindingRevision: result.bindingRevision }
            : {}),
          ...(result.modelId !== undefined ? { modelId: result.modelId } : {}),
          usageKind: 'unknown',
        };
        return { ok: true, data: okResult };
      } catch (error) {
        const failedResult: TelegramRemoteAcpExecuteResult = {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: stripTelegramSecrets(
            error instanceof Error ? error.message : 'ACP remote continuation failed.',
          ),
          dispatchStarted: true,
        };
        return { ok: true, data: failedResult };
      } finally {
        deps.telegramGateway.completeRemoteAcpExecution(exec.requestId);
      }
    },
    'desktop.telegram.acp.cancel': async (payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined || deps.telegramAcpBroker === undefined) {
        return { ok: false, error: 'Telegram ACP continuation is unavailable in this environment' };
      }
      const sender = context?.telegramSender;
      if (sender === undefined) {
        return { ok: false, error: 'Telegram ACP cancellation requires the trusted desktop frame' };
      }
      if (!sender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const parsed = asTelegramRemoteAcpCancelPayload(payload);
      if (parsed === undefined) {
        return { ok: false, error: 'Invalid Telegram ACP cancel payload' };
      }
      const run = deps.telegramGateway.authorizeRemoteAcpCancel(sender, parsed);
      if (run === undefined) {
        return { ok: true, data: { cancelled: false } };
      }
      const codingCancel = deps.codingSessions?.cancelRemoteRun({
        remoteRunId: run.runId,
        requestId: run.requestId,
        bindingId: run.bindingId,
        conversationId: run.conversationId,
        reason: 'Stopped by user.',
      });
      let acpCancelled = false;
      try {
        const res = await deps.telegramAcpBroker.cancelRemotePrompt({
          remoteRunId: run.runId,
          requestId: run.requestId,
          conversationId: run.conversationId,
        });
        acpCancelled = res.cancelled === true;
      } catch {
        acpCancelled = false;
      }
      return {
        ok: true,
        data: { cancelled: acpCancelled || codingCancel?.cancelled === true },
      };
    },
    'desktop.telegram.proposals.decide': async (payload, context): Promise<IpcResult> => {
      if (deps.telegramGateway === undefined) {
        return { ok: false, error: 'Telegram continuation is unavailable in this environment' };
      }
      const sender = context?.telegramSender;
      if (sender === undefined || !sender.isMainFrame) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const rec = asPlainObject(payload);
      if (
        rec === undefined ||
        !hasOnlyAllowedKeys(rec, ['proposalId', 'decision']) ||
        !isSafeIdentifier(rec['proposalId']) ||
        (rec['decision'] !== 'approve' && rec['decision'] !== 'reject')
      ) {
        return { ok: false, error: 'Invalid Telegram proposal decision payload' };
      }
      const result = await deps.telegramGateway.decideEditProposalFromDesktop({
        proposalId: rec['proposalId'],
        decision: rec['decision'],
      });
      return { ok: true, data: result };
    },
    'desktop.coding.get-workspace': async (payload): Promise<IpcResult> => {
      if (deps.codingSessions === undefined || deps.profileId === undefined) {
        return { ok: true, data: null };
      }
      if (
        !isRecord(payload) ||
        typeof payload['catalogProjectId'] !== 'string' ||
        typeof payload['timelineProjectId'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid project scope for workspace lookup.' };
      }
      const ws = deps.codingSessions.getWorkspace({
        profileId: deps.profileId,
        catalogProjectId: payload['catalogProjectId'],
        timelineProjectId: payload['timelineProjectId'],
      });
      return {
        ok: true,
        data: ws
          ? { displayName: ws.displayName, rootPath: ws.rootPath, authorizedAt: ws.authorizedAt }
          : null,
      };
    },
    'desktop.coding.select-workspace': async (payload): Promise<IpcResult> => {
      if (
        deps.codingSessions === undefined ||
        deps.profileId === undefined ||
        deps.showOpenDirectoryDialog === undefined
      ) {
        return {
          ok: false,
          error: 'Workspace folder selection is unavailable in this environment.',
        };
      }
      if (
        !isRecord(payload) ||
        typeof payload['catalogProjectId'] !== 'string' ||
        typeof payload['timelineProjectId'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid project scope for workspace selection.' };
      }
      const picked = await deps.showOpenDirectoryDialog();
      if (picked.canceled || !picked.path) {
        return { ok: true, data: { canceled: true } };
      }
      const scope = {
        profileId: deps.profileId,
        catalogProjectId: payload['catalogProjectId'],
        timelineProjectId: payload['timelineProjectId'],
      };
      const prevRoot = deps.codingSessions.getWorkspace(scope)?.rootPath;
      const res = deps.codingSessions.setWorkspace(scope, picked.path);
      if (!res.ok) return { ok: false, error: res.message };
      if (prevRoot !== undefined && prevRoot !== res.record.rootPath) {
        deps.telegramGateway?.clearLiveTasksForProject?.({
          catalogProjectId: scope.catalogProjectId,
          timelineProjectId: scope.timelineProjectId,
        });
      }
      return {
        ok: true,
        data: {
          canceled: false,
          displayName: res.record.displayName,
          rootPath: res.record.rootPath,
          authorizedAt: res.record.authorizedAt,
        },
      };
    },
    'desktop.coding.set-workspace': async (payload): Promise<IpcResult> => {
      if (deps.codingSessions === undefined || deps.profileId === undefined) {
        return { ok: false, error: 'Coding workspace manager is unavailable.' };
      }
      if (
        !isRecord(payload) ||
        typeof payload['catalogProjectId'] !== 'string' ||
        typeof payload['timelineProjectId'] !== 'string' ||
        typeof payload['rootPath'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid workspace payload.' };
      }
      const scope = {
        profileId: deps.profileId,
        catalogProjectId: payload['catalogProjectId'],
        timelineProjectId: payload['timelineProjectId'],
      };
      const prevRoot = deps.codingSessions.getWorkspace(scope)?.rootPath;
      const res = deps.codingSessions.setWorkspace(scope, payload['rootPath']);
      if (!res.ok) return { ok: false, error: res.message };
      if (prevRoot !== undefined && prevRoot !== res.record.rootPath) {
        deps.telegramGateway?.clearLiveTasksForProject?.({
          catalogProjectId: scope.catalogProjectId,
          timelineProjectId: scope.timelineProjectId,
        });
      }
      return {
        ok: true,
        data: {
          displayName: res.record.displayName,
          rootPath: res.record.rootPath,
          authorizedAt: res.record.authorizedAt,
        },
      };
    },
    'desktop.coding.clear-workspace': async (payload): Promise<IpcResult> => {
      if (deps.codingSessions === undefined || deps.profileId === undefined) {
        return { ok: true, data: { cleared: false } };
      }
      if (
        !isRecord(payload) ||
        typeof payload['catalogProjectId'] !== 'string' ||
        typeof payload['timelineProjectId'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid project scope.' };
      }
      const cleared = deps.codingSessions.clearWorkspace({
        profileId: deps.profileId,
        catalogProjectId: payload['catalogProjectId'],
        timelineProjectId: payload['timelineProjectId'],
      });
      deps.telegramGateway?.clearLiveTasksForProject?.({
        catalogProjectId: payload['catalogProjectId'],
        timelineProjectId: payload['timelineProjectId'],
      });
      return { ok: true, data: { cleared } };
    },
    'desktop.coding.diff': async (payload): Promise<IpcResult> => {
      if (deps.codingSessions === undefined || deps.profileId === undefined) {
        return { ok: true, data: { ok: false, diff: '', changedFiles: [] } };
      }
      if (
        !isRecord(payload) ||
        typeof payload['catalogProjectId'] !== 'string' ||
        typeof payload['timelineProjectId'] !== 'string'
      ) {
        return { ok: false, error: 'Invalid project scope.' };
      }
      const res = await deps.codingSessions.getDiff(
        {
          profileId: deps.profileId,
          catalogProjectId: payload['catalogProjectId'],
          timelineProjectId: payload['timelineProjectId'],
        },
        typeof payload['path'] === 'string' ? payload['path'] : undefined,
      );
      return { ok: true, data: res };
    },
    'desktop.agent.cancel': (payload): IpcResult => {
      const requestId = asAgentRequestId(
        typeof payload === 'object' && payload !== null
          ? (payload as Record<string, unknown>)['requestId']
          : undefined,
      );
      if (requestId === undefined || requestId.startsWith('joy-stream-'))
        return { ok: false, error: 'Invalid agent request id' };
      agentRequests.cancel(requestId);
      return { ok: true, data: undefined };
    },
    'desktop.agent.cancel-v1': (payload, context): IpcResult => {
      const requestId =
        isRecord(payload) && payload.version === 1
          ? asAgentRequestId(payload.requestId)
          : undefined;
      if (
        requestId === undefined ||
        requestId.startsWith('joy-stream-') ||
        context?.agentPage === undefined
      )
        return { ok: false, error: 'Invalid agent cancellation' };
      return {
        ok: true,
        data: agentRequests.cancelAcknowledged(requestId, { page: context.agentPage }),
      };
    },
    'desktop.window-minimize': async () => {
      await deps.handleWindowControl?.('minimize');
      return { ok: true, data: undefined };
    },
    'desktop.window-maximize': async () => {
      const isMax = await deps.handleWindowControl?.('maximize');
      return { ok: true, data: isMax };
    },
    'desktop.window-fullscreen': async () => {
      const isFullscreen = await deps.handleWindowControl?.('fullscreen');
      return { ok: true, data: isFullscreen };
    },
    'desktop.window-close': async () => {
      await deps.handleWindowControl?.('close');
      return { ok: true, data: undefined };
    },
    'desktop.window-is-maximized': async () => {
      const isMax = await deps.handleWindowControl?.('is-maximized');
      return { ok: true, data: Boolean(isMax) };
    },
    'desktop.asset-library.get-settings': async () => {
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.set-directory': async (payload) => {
      if (typeof payload !== 'object' || payload === null) {
        return { ok: false, error: 'Payload must be an object' };
      }
      const dir = (payload as { directory?: unknown }).directory;
      if (typeof dir !== 'string' || dir.trim().length === 0) {
        return { ok: false, error: 'Directory path must be a non-empty string' };
      }
      deps.assetLibraryWitnesses?.invalidate();
      deps.localDatabase.setAssetLibraryDirectory(dir.trim());
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.select-directory': async () => {
      if (!deps.showOpenDirectoryDialog) {
        return { ok: false, error: 'Directory selection is unavailable in this environment' };
      }
      const result = await deps.showOpenDirectoryDialog();
      if (result.canceled || !result.path) {
        return { ok: true, data: null };
      }
      deps.assetLibraryWitnesses?.invalidate();
      deps.localDatabase.setAssetLibraryDirectory(result.path);
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.add-directory': async () => {
      if (!deps.showOpenDirectoryDialog) {
        return { ok: false, error: 'Directory selection is unavailable in this environment' };
      }
      const result = await deps.showOpenDirectoryDialog();
      if (result.canceled || !result.path) return { ok: true, data: null };
      deps.localDatabase.addAssetLibraryDirectory(result.path);
      deps.assetLibraryWitnesses?.invalidate();
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.remove-directory': async (payload) => {
      if (
        typeof payload !== 'object' ||
        payload === null ||
        Array.isArray(payload) ||
        Object.keys(payload).length !== 1 ||
        typeof (payload as { directory?: unknown }).directory !== 'string'
      )
        return { ok: false, error: 'Invalid library root.' };
      const directory = (payload as { directory: string }).directory;
      if (!deps.localDatabase.getAssetLibraryDirectories().slice(1).includes(directory))
        return { ok: false, error: 'Library root is not configured.' };
      deps.localDatabase.removeAssetLibraryDirectory(directory);
      deps.assetLibraryWitnesses?.invalidate();
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.reset-directory': async () => {
      deps.assetLibraryWitnesses?.invalidate();
      deps.localDatabase.resetAssetLibraryDirectory();
      return { ok: true, data: await librarySettings() };
    },
    'desktop.asset-library.open-directory': async () => {
      // The renderer never names a path here: only the folder the library is
      // already configured to use may ever be opened.
      if (!deps.openDirectory) {
        return { ok: false, error: 'Opening the folder is unavailable in this environment' };
      }
      const dir = deps.localDatabase.getAssetLibraryDirectory();
      if (!fs.existsSync(dir)) {
        return { ok: false, error: 'The asset library folder does not exist on this system' };
      }
      if (!fs.statSync(dir).isDirectory()) {
        return { ok: false, error: 'The configured asset library path is not a directory' };
      }
      const problem = await deps.openDirectory(dir);
      if (typeof problem === 'string' && problem.length > 0) {
        return { ok: false, error: problem };
      }
      return { ok: true, data: { directory: dir } };
    },
    'desktop.asset-library.read-original': async (payload) => {
      if (
        typeof payload !== 'object' ||
        payload === null ||
        Array.isArray(payload) ||
        Object.keys(payload).length !== 2 ||
        typeof (payload as { witness?: unknown }).witness !== 'string' ||
        typeof (payload as { assetId?: unknown }).assetId !== 'string'
      )
        return { ok: false, error: 'Invalid library original request.' };
      const { witness, assetId } = payload as { witness: string; assetId: string };
      const binding = deps.assetLibraryWitnesses?.resolve(witness);
      if (!binding || binding.isValid?.() !== true)
        return { ok: false, error: 'Library root is unavailable.' };
      try {
        return { ok: true, data: await readVerifiedAssetLibraryOriginal(binding, assetId) };
      } catch {
        return { ok: false, error: 'Library original is unavailable or changed.' };
      }
    },
    'desktop.asset-library.get-catalog': async (payload) => {
      if (
        payload !== undefined &&
        (typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          typeof (payload as { directory?: unknown }).directory !== 'string')
      )
        return { ok: false, error: 'Invalid library root.' };
      const dir =
        payload === undefined
          ? deps.localDatabase.getAssetLibraryDirectory()
          : (payload as { directory: string }).directory;
      const normalizeLibDir = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const configuredDirs = deps.localDatabase.getAssetLibraryDirectories();
      const normalizedDir = normalizeLibDir(dir);
      if (!configuredDirs.some((entry) => normalizeLibDir(entry) === normalizedDir))
        return { ok: false, error: 'Library root is not configured.' };
      const catalogPath = path.join(dir, 'catalog.json');
      try {
        let read: Awaited<ReturnType<AssetLibraryCatalogWitnesses['beginRead']>> | undefined;
        let identityError: string | undefined;
        if (deps.assetLibraryWitnesses !== undefined) {
          try {
            read = await deps.assetLibraryWitnesses.beginRead(dir);
          } catch (error) {
            if (error instanceof Error && error.message === ASSET_LIBRARY_ROOT_CHANGED) throw error;
            identityError =
              error instanceof Error && error.message === ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                ? ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                : ASSET_LIBRARY_IDENTITY_UNAVAILABLE;
          }
        }
        const readModels3dTotal = async (): Promise<number> => {
          try {
            return await readAssetLibrary3dIndexCount(dir);
          } catch {
            /* 3D index count is best-effort metadata alongside catalog read */
          }
          return 0;
        };
        const withIdentity = async (
          record: Record<string, unknown>,
        ): Promise<Record<string, unknown>> => {
          const safe = { ...record };
          delete safe['libraryWitness'];
          delete safe['libraryIdentityError'];
          safe['libraryRoot'] = dir;
          const models3dTotal = await readModels3dTotal();
          if (models3dTotal > 0) {
            safe['models3dTotal'] = models3dTotal;
          }
          if (read !== undefined) {
            safe['libraryWitness'] = await deps.assetLibraryWitnesses!.finishRead(read);
          } else if (identityError !== undefined) {
            safe['libraryIdentityError'] = identityError;
          }
          return safe;
        };
        if (!fs.existsSync(catalogPath)) {
          return {
            ok: true,
            data: await withIdentity({
              version: 1,
              counts: EMPTY_ASSET_LIBRARY_COUNTS,
              assets: [],
            }),
          };
        }
        const catalog = await readAssetLibraryCatalog(dir);
        if (
          typeof catalog === 'object' &&
          catalog !== null &&
          !Array.isArray(catalog) &&
          Array.isArray((catalog as Record<string, unknown>)['assets'])
        ) {
          const record = catalog as Record<string, unknown> & { assets: unknown[] };
          const assets = record.assets.filter(isVisibleLibraryAsset);
          if (assets.length !== record.assets.length) {
            const { total, audio, image, video } = countLibraryAssets(assets);
            return {
              ok: true,
              data: await withIdentity({
                ...record,
                assets,
                counts: { total, audio, image, video },
              }),
            };
          }
          return { ok: true, data: await withIdentity(record) };
        }
        return { ok: true, data: catalog };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to read asset catalog',
        };
      }
    },
    'desktop.asset-library.get-entry': async (payload) => {
      if (!isRecord(payload)) return { ok: false, error: 'Invalid library entry request.' };
      const keys = Object.keys(payload);
      if (
        keys.some((key) => key !== 'assetId' && key !== 'directory') ||
        typeof payload['assetId'] !== 'string' ||
        payload['assetId'].length < 1 ||
        payload['assetId'].length > 256 ||
        (payload['directory'] !== undefined && typeof payload['directory'] !== 'string')
      ) {
        return { ok: false, error: 'Invalid library entry request.' };
      }
      const assetId = payload['assetId'];
      const dir =
        typeof payload['directory'] === 'string'
          ? payload['directory']
          : deps.localDatabase.getAssetLibraryDirectory();
      const normalizeLibDir = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const configuredDirs = deps.localDatabase.getAssetLibraryDirectories();
      const normalizedDir = normalizeLibDir(dir);
      if (!configuredDirs.some((entry) => normalizeLibDir(entry) === normalizedDir)) {
        return { ok: false, error: 'Library root is not configured.' };
      }
      const catalogPath = path.join(dir, 'catalog.json');
      try {
        let read: Awaited<ReturnType<AssetLibraryCatalogWitnesses['beginRead']>> | undefined;
        let identityError: string | undefined;
        if (deps.assetLibraryWitnesses !== undefined) {
          try {
            read = await deps.assetLibraryWitnesses.beginRead(dir);
          } catch (error) {
            if (error instanceof Error && error.message === ASSET_LIBRARY_ROOT_CHANGED) throw error;
            identityError =
              error instanceof Error && error.message === ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                ? ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                : ASSET_LIBRARY_IDENTITY_UNAVAILABLE;
          }
        }
        const entry = fs.existsSync(catalogPath)
          ? await readAssetLibraryCatalogEntry(dir, assetId)
          : null;
        const data: Record<string, unknown> = {
          entry,
          libraryRoot: dir,
        };
        if (read !== undefined) {
          data['libraryWitness'] = await deps.assetLibraryWitnesses!.finishRead(read);
        } else if (identityError !== undefined) {
          data['libraryIdentityError'] = identityError;
        }
        return { ok: true, data };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to read asset catalog entry',
        };
      }
    },
    'desktop.asset-library.query': async (payload) => {
      if (payload !== undefined && !isRecord(payload)) {
        return { ok: false, error: 'Invalid library query request.' };
      }
      const req = (payload ?? {}) as Record<string, unknown>;
      const allowedKeys = new Set(['directory', 'query', 'kind', 'cursor', 'pageSize', 'mode']);
      if (Object.keys(req).some((key) => !allowedKeys.has(key))) {
        return { ok: false, error: 'Invalid library query request.' };
      }
      if (req['directory'] !== undefined && typeof req['directory'] !== 'string') {
        return { ok: false, error: 'Invalid library root.' };
      }
      if (
        req['query'] !== undefined &&
        (typeof req['query'] !== 'string' || req['query'].length > 512)
      ) {
        return { ok: false, error: 'Invalid library query.' };
      }
      if (
        req['kind'] !== undefined &&
        req['kind'] !== 'audio' &&
        req['kind'] !== 'image' &&
        req['kind'] !== 'video'
      ) {
        return { ok: false, error: 'Invalid library query kind.' };
      }
      if (
        req['mode'] !== undefined &&
        req['mode'] !== 'full' &&
        req['mode'] !== 'agent' &&
        req['mode'] !== 'image-ref' &&
        req['mode'] !== 'speech-ref'
      ) {
        return { ok: false, error: 'Invalid library query mode.' };
      }
      const mode = (req['mode'] ?? 'full') as AssetLibraryQueryMode;
      const maxPageSize = mode === 'image-ref' || mode === 'speech-ref' ? 50000 : 500;
      if (
        req['cursor'] !== undefined &&
        (typeof req['cursor'] !== 'number' ||
          !Number.isSafeInteger(req['cursor']) ||
          req['cursor'] < 0)
      ) {
        return { ok: false, error: 'Invalid library query cursor.' };
      }
      if (
        req['pageSize'] !== undefined &&
        (typeof req['pageSize'] !== 'number' ||
          !Number.isSafeInteger(req['pageSize']) ||
          req['pageSize'] < 1 ||
          req['pageSize'] > maxPageSize)
      ) {
        return { ok: false, error: 'Invalid library query pageSize.' };
      }
      const dir =
        typeof req['directory'] === 'string'
          ? req['directory']
          : deps.localDatabase.getAssetLibraryDirectory();
      const normalizeLibDir = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const configuredDirs = deps.localDatabase.getAssetLibraryDirectories();
      const normalizedDir = normalizeLibDir(dir);
      if (!configuredDirs.some((entry) => normalizeLibDir(entry) === normalizedDir)) {
        return { ok: false, error: 'Library root is not configured.' };
      }
      const catalogPath = path.join(dir, 'catalog.json');
      try {
        let read: Awaited<ReturnType<AssetLibraryCatalogWitnesses['beginRead']>> | undefined;
        let identityError: string | undefined;
        if (deps.assetLibraryWitnesses !== undefined) {
          try {
            read = await deps.assetLibraryWitnesses.beginRead(dir);
          } catch (error) {
            if (error instanceof Error && error.message === ASSET_LIBRARY_ROOT_CHANGED) throw error;
            identityError =
              error instanceof Error && error.message === ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                ? ASSET_LIBRARY_IDENTITY_UNSUPPORTED
                : ASSET_LIBRARY_IDENTITY_UNAVAILABLE;
          }
        }
        const queryOptions: AssetLibraryQueryOptions = {
          mode,
          ...(typeof req['query'] === 'string' ? { query: req['query'] } : {}),
          ...(req['kind'] !== undefined
            ? { kind: req['kind'] as 'audio' | 'image' | 'video' }
            : {}),
          ...(typeof req['cursor'] === 'number' ? { cursor: req['cursor'] } : {}),
          ...(typeof req['pageSize'] === 'number' ? { pageSize: req['pageSize'] } : {}),
        };
        const result = fs.existsSync(catalogPath)
          ? await queryAssetLibraryCatalog(dir, queryOptions)
          : { items: [], total: 0 };
        const data: Record<string, unknown> = {
          ...result,
          libraryRoot: dir,
        };
        if (read !== undefined) {
          data['libraryWitness'] = await deps.assetLibraryWitnesses!.finishRead(read);
        } else if (identityError !== undefined) {
          data['libraryIdentityError'] = identityError;
        }
        return { ok: true, data };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to query asset catalog',
        };
      }
    },
    'desktop.asset-library.get-3d-index': async (payload) => {
      if (
        payload !== undefined &&
        (typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          typeof (payload as { directory?: unknown }).directory !== 'string')
      ) {
        return { ok: false, error: 'Invalid library root.' };
      }
      const dir =
        payload === undefined
          ? deps.localDatabase.getAssetLibraryDirectory()
          : (payload as { directory: string }).directory;
      const normalizeLibDir = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const configuredDirs = deps.localDatabase.getAssetLibraryDirectories();
      const normalizedDir = normalizeLibDir(dir);
      if (!configuredDirs.some((entry) => normalizeLibDir(entry) === normalizedDir)) {
        return { ok: false, error: 'Library root is not configured.' };
      }
      try {
        const index = await readAssetLibrary3dIndex(dir);
        if (typeof index === 'object' && index !== null && !Array.isArray(index)) {
          return { ok: true, data: { ...(index as Record<string, unknown>), libraryRoot: dir } };
        }
        return { ok: true, data: { version: 2, total: 0, models: [], libraryRoot: dir } };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to read 3D asset index',
        };
      }
    },
    'desktop.asset-library.read-3d-model': async (payload) => {
      if (
        typeof payload !== 'object' ||
        payload === null ||
        Array.isArray(payload) ||
        typeof (payload as { relativePath?: unknown }).relativePath !== 'string'
      ) {
        return { ok: false, error: 'Invalid 3D model request.' };
      }
      const req = payload as { relativePath: string; directory?: unknown };
      const dir =
        typeof req.directory === 'string'
          ? req.directory
          : deps.localDatabase.getAssetLibraryDirectory();
      const normalizeLibDir = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const configuredDirs = deps.localDatabase.getAssetLibraryDirectories();
      const normalizedDir = normalizeLibDir(dir);
      if (!configuredDirs.some((entry) => normalizeLibDir(entry) === normalizedDir)) {
        return { ok: false, error: 'Library root is not configured.' };
      }
      try {
        const result = await readVerifiedAssetLibrary3dModel(dir, req.relativePath);
        return { ok: true, data: result };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to read 3D model',
        };
      }
    },
    'desktop.stock.list-providers': (payload): IpcResult => {
      if (!isEmptyStockPayload(payload)) {
        return { ok: false, error: 'Invalid stock provider list request.' };
      }
      try {
        return { ok: true, data: listStockProvidersStatus() };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, STOCK_CREDENTIAL_STORAGE_ERROR),
        };
      }
    },
    'desktop.stock.set-key': async (payload): Promise<IpcResult> => {
      const req = asStockSetKeyPayload(payload);
      if (req === undefined) return { ok: false, error: 'Invalid stock API key request.' };
      try {
        return { ok: true, data: await setStockProviderKey(req.provider, req.apiKey) };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, STOCK_CREDENTIAL_STORAGE_ERROR),
        };
      }
    },
    'desktop.stock.remove-key': async (payload): Promise<IpcResult> => {
      const provider = asStockProviderPayload(payload);
      if (provider === undefined) return { ok: false, error: 'Invalid stock provider request.' };
      try {
        return { ok: true, data: await removeStockProviderKey(provider) };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, STOCK_CREDENTIAL_STORAGE_ERROR),
        };
      }
    },
    'desktop.stock.test-key': async (payload): Promise<IpcResult> => {
      const req = asStockTestKeyPayload(payload);
      if (req === undefined) return { ok: false, error: 'Invalid stock key test request.' };
      try {
        const result = await testStockProviderKey(
          req.provider,
          req.apiKey === undefined ? undefined : { overrideKey: req.apiKey },
        );
        return { ok: true, data: result };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, 'Failed to verify stock API key.'),
        };
      }
    },
    'desktop.stock.search': async (payload): Promise<IpcResult> => {
      const req = asStockSearchPayload(payload);
      if (req === undefined) return { ok: false, error: 'Invalid stock search request.' };
      try {
        const res = await searchStockAssets(req);
        return {
          ok: true,
          data: {
            ...res,
            items: res.items.map((item) => toPublicStockAssetItem(item)),
          },
        };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, 'Stock media search failed.'),
        };
      }
    },
    'desktop.stock.search-page': async (payload, context): Promise<IpcResult> => {
      const owner = context?.stockSearchOwner;
      const rec = asPlainObject(payload);
      if (owner === undefined || rec === undefined) {
        return { ok: false, error: 'Invalid stock search request.' };
      }
      const { searchId, cursor, ...filters } = rec;
      const req = asStockSearchPayload(filters);
      if (
        req === undefined ||
        req.page !== undefined ||
        !isStockSearchToken(searchId) ||
        (cursor !== undefined && !isStockSearchToken(cursor))
      ) {
        return { ok: false, error: 'Invalid stock search request.' };
      }
      try {
        const res = await stockSearchPager.search(owner, {
          ...req,
          searchId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        return {
          ok: true,
          data: { ...res, items: res.items.map((item) => toPublicStockAssetItem(item)) },
        };
      } catch (error) {
        return { ok: false, error: toSafeStockErrorMessage(error, 'Stock media search failed.') };
      }
    },
    'desktop.stock.cancel-search': (payload, context): IpcResult => {
      const owner = context?.stockSearchOwner;
      if (owner === undefined || !isStockSearchToken(payload)) {
        return { ok: false, error: 'Invalid stock search cancel request.' };
      }
      return { ok: true, data: stockSearchPager.cancel(owner, payload) };
    },
    'desktop.stock.download': async (payload): Promise<IpcResult> => {
      const req = asStockDownloadPayload(payload);
      if (req === undefined) return { ok: false, error: 'Invalid stock download request.' };
      if (req.requestId !== undefined && activeStockDownloads.has(req.requestId)) {
        return { ok: false, error: 'Duplicate stock download request.' };
      }
      const controller = new AbortController();
      if (req.requestId !== undefined) {
        activeStockDownloads.set(req.requestId, controller);
      }
      try {
        const configuredDir = deps.localDatabase.getAssetLibraryDirectory().trim();
        const libraryDirectory = configuredDir || path.join(os.homedir(), 'joy-media-assets');
        const downloaded = await downloadStockAssetToLibrary(
          { stockId: req.stockId, libraryDirectory },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) {
          return { ok: false, error: 'Stock request was canceled.' };
        }
        // Appending stock does not change library roots. Earlier clips in the same
        // proposal still need their root witnesses. Resolution rechecks the physical
        // root, current catalog entry and file before issuing each folder ticket.
        const { absolutePath: _omitPath, ...safeDownload } = downloaded;
        return { ok: true, data: safeDownload };
      } catch (err: unknown) {
        return {
          ok: false,
          error: toSafeStockErrorMessage(err, STOCK_LIBRARY_STORAGE_ERROR),
        };
      } finally {
        if (req.requestId !== undefined && activeStockDownloads.get(req.requestId) === controller) {
          activeStockDownloads.delete(req.requestId);
        }
      }
    },
    'desktop.stock.cancel-download': (payload): IpcResult => {
      const requestId = asStockCancelDownloadPayload(payload);
      if (requestId === undefined) {
        return { ok: false, error: 'Invalid stock download cancel request.' };
      }
      const controller = activeStockDownloads.get(requestId);
      if (controller === undefined) {
        return { ok: true, data: { cancelled: false } };
      }
      activeStockDownloads.delete(requestId);
      controller.abort();
      return { ok: true, data: { cancelled: true } };
    },
    'desktop.stock.open-attribution': async (payload): Promise<IpcResult> => {
      const req = asStockOpenAttributionPayload(payload);
      if (req === undefined) {
        return { ok: false, error: 'Invalid stock attribution link request.' };
      }
      const safeUrl = sanitizePublicAttributionUrl(req.provider, req.url);
      if (safeUrl === undefined) {
        return { ok: false, error: 'Disallowed stock attribution link.' };
      }
      if (deps.openExternal === undefined) {
        return { ok: false, error: 'Opening external links is unavailable.' };
      }
      try {
        await deps.openExternal(safeUrl);
        return { ok: true, data: { opened: true } };
      } catch {
        return { ok: false, error: 'Could not open stock attribution link.' };
      }
    },
    'desktop.personal-providers.list': (): IpcResult => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      return { ok: true, data: deps.personalMcpService.list() };
    },
    'desktop.personal-providers.connect': async (payload): Promise<IpcResult> => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      const providerId =
        typeof payload === 'object' && payload !== null && 'providerId' in payload
          ? (payload as { providerId?: unknown }).providerId
          : undefined;
      if (!isPersonalMcpProviderId(providerId)) {
        return { ok: false, error: 'Invalid personal AI provider ID.' };
      }
      try {
        const entry = await deps.personalMcpService.connect(providerId);
        return { ok: true, data: entry };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Personal AI sign-in did not complete.',
        };
      }
    },
    'desktop.personal-providers.refresh': async (payload): Promise<IpcResult> => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as { providerId?: unknown; accountRefId?: unknown })
          : undefined;
      if (!isPersonalMcpProviderId(req?.providerId) || typeof req?.accountRefId !== 'string') {
        return { ok: false, error: 'Invalid refresh request.' };
      }
      try {
        const entry = await deps.personalMcpService.refresh(req.providerId, req.accountRefId);
        return { ok: true, data: entry };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not refresh personal AI account.',
        };
      }
    },
    'desktop.personal-providers.reconnect': async (payload): Promise<IpcResult> => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as { providerId?: unknown; accountRefId?: unknown })
          : undefined;
      if (!isPersonalMcpProviderId(req?.providerId) || typeof req?.accountRefId !== 'string') {
        return { ok: false, error: 'Invalid reconnect request.' };
      }
      try {
        const entry = await deps.personalMcpService.reconnect(req.providerId, req.accountRefId);
        return { ok: true, data: entry };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Could not reconnect personal AI account.',
        };
      }
    },
    'desktop.personal-providers.switch': (payload): IpcResult => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as { providerId?: unknown; accountRefId?: unknown })
          : undefined;
      if (!isPersonalMcpProviderId(req?.providerId) || typeof req?.accountRefId !== 'string') {
        return { ok: false, error: 'Invalid account switch request.' };
      }
      try {
        const entry = deps.personalMcpService.switchAccount(req.providerId, req.accountRefId);
        return { ok: true, data: entry };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not switch personal AI account.',
        };
      }
    },
    'desktop.personal-providers.disconnect': async (payload): Promise<IpcResult> => {
      if (deps.personalMcpService === undefined) {
        return { ok: false, error: 'Personal AI providers are unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as { providerId?: unknown; accountRefId?: unknown })
          : undefined;
      if (!isPersonalMcpProviderId(req?.providerId) || typeof req?.accountRefId !== 'string') {
        return { ok: false, error: 'Invalid disconnect request.' };
      }
      try {
        const entry = await deps.personalMcpService.disconnect(req.providerId, req.accountRefId);
        return { ok: true, data: entry };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Could not disconnect personal AI account.',
        };
      }
    },
    'desktop.personal-generation.discover': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const providerId =
        typeof payload === 'object' && payload !== null && 'providerId' in payload
          ? (payload as { providerId?: unknown }).providerId
          : undefined;
      if (!isPersonalMcpProviderId(providerId)) {
        return { ok: false, error: 'Unsupported personal generation provider.' };
      }
      try {
        const snapshot = await deps.personalGenerationOrchestrator.discover(providerId);
        return { ok: true, data: snapshot };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Could not discover personal provider capabilities.',
        };
      }
    },
    'desktop.personal-generation.quote': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as Record<string, unknown>)
          : undefined;
      if (
        !req ||
        !isPersonalMcpProviderId(req.providerId) ||
        typeof req.projectId !== 'string' ||
        typeof req.modelId !== 'string' ||
        (req.mediaKind !== 'image' && req.mediaKind !== 'video') ||
        typeof req.prompt !== 'string'
      ) {
        return { ok: false, error: 'Invalid personal generation quote request.' };
      }
      try {
        const refList = Array.isArray(req.referenceAssetRefs)
          ? req.referenceAssetRefs.filter(
              (r): r is string => typeof r === 'string' && r.trim().length > 0,
            )
          : undefined;
        const quoted = await deps.personalGenerationOrchestrator.quote({
          projectId: req.projectId,
          ...(typeof req.approvedRootId === 'string' ? { approvedRootId: req.approvedRootId } : {}),
          providerId: req.providerId,
          modelId: req.modelId,
          mediaKind: req.mediaKind,
          prompt: req.prompt,
          ...(typeof req.durationSeconds === 'number'
            ? { durationSeconds: req.durationSeconds }
            : {}),
          ...(typeof req.aspectRatio === 'string' ? { aspectRatio: req.aspectRatio } : {}),
          ...(typeof req.resolution === 'string' ? { resolution: req.resolution } : {}),
          ...(typeof req.fps === 'number' ? { fps: req.fps } : {}),
          ...(typeof req.seed === 'number' && Number.isInteger(req.seed) ? { seed: req.seed } : {}),
          ...(typeof req.templateId === 'string' ? { templateId: req.templateId } : {}),
          ...(typeof req.steps === 'number' && Number.isInteger(req.steps)
            ? { steps: req.steps }
            : {}),
          ...(typeof req.negativePrompt === 'string' ? { negativePrompt: req.negativePrompt } : {}),
          ...(typeof req.loraPreset === 'string' ? { loraPreset: req.loraPreset } : {}),
          ...(typeof req.startImageRef === 'string' ? { startImageRef: req.startImageRef } : {}),
          ...(typeof req.endImageRef === 'string' ? { endImageRef: req.endImageRef } : {}),
          ...(refList && refList.length > 0 ? { referenceAssetRefs: refList } : {}),
        });
        return { ok: true, data: quoted };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Could not quote personal generation cost.',
        };
      }
    },
    'desktop.personal-generation.submit': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as Record<string, unknown>)
          : undefined;
      if (
        !req ||
        typeof req.durableJobId !== 'string' ||
        typeof req.projectId !== 'string' ||
        typeof req.approvedRootId !== 'string' ||
        !isPersonalMcpProviderId(req.providerId) ||
        typeof req.accountRefId !== 'string' ||
        typeof req.connectionGeneration !== 'number' ||
        typeof req.modelId !== 'string' ||
        (req.mediaKind !== 'image' && req.mediaKind !== 'video') ||
        typeof req.prompt !== 'string' ||
        typeof req.approvalDigest !== 'string'
      ) {
        return { ok: false, error: 'Invalid approved personal generation submit request.' };
      }
      try {
        const refList = Array.isArray(req.referenceAssetRefs)
          ? req.referenceAssetRefs.filter(
              (r): r is string => typeof r === 'string' && r.trim().length > 0,
            )
          : undefined;
        const pricingSource =
          req.pricingSource === 'provider-quote' ||
          req.pricingSource === 'provider-upper-bound' ||
          req.pricingSource === 'free-local' ||
          req.pricingSource === 'unknown'
            ? req.pricingSource
            : undefined;
        const submitPayload: PersonalGenerationSubmitPayload = {
          durableJobId: req.durableJobId,
          projectId: req.projectId,
          approvedRootId: req.approvedRootId,
          providerId: req.providerId,
          accountRefId: req.accountRefId,
          connectionGeneration: req.connectionGeneration,
          modelId: req.modelId,
          mediaKind: req.mediaKind,
          prompt: req.prompt,
          ...(typeof req.durationSeconds === 'number'
            ? { durationSeconds: req.durationSeconds }
            : {}),
          ...(typeof req.aspectRatio === 'string' ? { aspectRatio: req.aspectRatio } : {}),
          ...(typeof req.resolution === 'string' ? { resolution: req.resolution } : {}),
          ...(typeof req.fps === 'number' ? { fps: req.fps } : {}),
          ...(typeof req.seed === 'number' && Number.isInteger(req.seed) ? { seed: req.seed } : {}),
          ...(typeof req.templateId === 'string' ? { templateId: req.templateId } : {}),
          ...(typeof req.steps === 'number' && Number.isInteger(req.steps)
            ? { steps: req.steps }
            : {}),
          ...(typeof req.negativePrompt === 'string' ? { negativePrompt: req.negativePrompt } : {}),
          ...(typeof req.loraPreset === 'string' ? { loraPreset: req.loraPreset } : {}),
          ...(typeof req.startImageRef === 'string' ? { startImageRef: req.startImageRef } : {}),
          ...(typeof req.endImageRef === 'string' ? { endImageRef: req.endImageRef } : {}),
          ...(refList && refList.length > 0 ? { referenceAssetRefs: refList } : {}),
          ...(typeof req.quoteId === 'string' ? { quoteId: req.quoteId } : {}),
          ...(typeof req.estimatedCredits === 'number'
            ? { estimatedCredits: req.estimatedCredits }
            : {}),
          ...(pricingSource !== undefined ? { pricingSource } : {}),
          ...(typeof req.blocksCharge === 'boolean' ? { blocksCharge: req.blocksCharge } : {}),
          approvalDigest: req.approvalDigest,
        };
        const job = await deps.personalGenerationOrchestrator.submitApproved(submitPayload);
        return { ok: true, data: job };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Could not submit personal generation job.',
        };
      }
    },
    'desktop.personal-generation.list-jobs': (): IpcResult => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      return { ok: true, data: deps.personalGenerationOrchestrator.listJobs() };
    },
    'desktop.personal-generation.cancel-or-stop': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as Record<string, unknown>)
          : undefined;
      if (
        !req ||
        typeof req.durableJobId !== 'string' ||
        (req.mode !== 'cancel' && req.mode !== 'stop-tracking')
      ) {
        return { ok: false, error: 'Invalid cancel/stop request.' };
      }
      try {
        const job = await deps.personalGenerationOrchestrator.cancelOrStop(
          req.durableJobId,
          req.mode,
        );
        return { ok: true, data: job };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Could not update personal generation job.',
        };
      }
    },
    'desktop.personal-generation.retry-download': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const durableJobId =
        typeof payload === 'object' && payload !== null && 'durableJobId' in payload
          ? (payload as { durableJobId?: unknown }).durableJobId
          : undefined;
      if (typeof durableJobId !== 'string') {
        return { ok: false, error: 'Invalid retry-download request.' };
      }
      try {
        const job = await deps.personalGenerationOrchestrator.retryDownload(durableJobId);
        return { ok: true, data: job };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not retry download.',
        };
      }
    },
    'desktop.personal-generation.reconcile': async (payload): Promise<IpcResult> => {
      if (deps.personalGenerationOrchestrator === undefined) {
        return { ok: false, error: 'Personal AI generation is unavailable in this build.' };
      }
      const durableJobId =
        typeof payload === 'object' && payload !== null && 'durableJobId' in payload
          ? (payload as { durableJobId?: unknown }).durableJobId
          : undefined;
      if (typeof durableJobId !== 'string') {
        return { ok: false, error: 'Invalid reconcile request.' };
      }
      try {
        const job = await deps.personalGenerationOrchestrator.reconcileJob(durableJobId);
        return { ok: true, data: job };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not reconcile job.',
        };
      }
    },
    'desktop.personal-generation.stage-frame': async (payload): Promise<IpcResult> => {
      if (!deps.stagedFramesDirectory || !isSafeLocalPathSyntax(deps.stagedFramesDirectory)) {
        return { ok: false, error: 'Monitor frame staging is unavailable in this build.' };
      }
      const req =
        typeof payload === 'object' && payload !== null
          ? (payload as Record<string, unknown>)
          : undefined;
      const dataUrl = typeof req?.dataUrl === 'string' ? req.dataUrl : undefined;
      const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
      if (!dataUrl || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
        return { ok: false, error: 'Frame payload must be a PNG base64 data URL.' };
      }
      const MAX_FRAME_BYTES = 16 * 1024 * 1024;
      const MAX_BASE64_LENGTH = Math.ceil(MAX_FRAME_BYTES / 3) * 4;
      const base64Body = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
      if (
        base64Body.length === 0 ||
        base64Body.length > MAX_BASE64_LENGTH ||
        base64Body.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(base64Body)
      ) {
        return { ok: false, error: 'Invalid or oversized base64 PNG frame payload (max 16 MiB).' };
      }
      const bytes = Buffer.from(base64Body, 'base64');
      if (bytes.byteLength < 8 || bytes.byteLength > MAX_FRAME_BYTES) {
        return {
          ok: false,
          error: 'Decoded PNG frame size is outside allowed bounds (max 16 MiB).',
        };
      }
      const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) {
        return { ok: false, error: 'Staged frame bytes failed PNG magic-byte verification.' };
      }
      const rawLabel = typeof req?.label === 'string' ? req.label : '';
      const safeLabel =
        Array.from(path.basename(rawLabel))
          .filter((ch) => {
            const cp = ch.codePointAt(0) ?? 0;
            return cp >= 0x20 && cp !== 0x7f;
          })
          .join('')
          .trim()
          .slice(0, 120) || 'stage-frame.png';

      let tmpPath: string | undefined;
      try {
        const resolvedDir = path.resolve(deps.stagedFramesDirectory);
        const parsedRoot = path.parse(resolvedDir).root;
        const segments = path.relative(parsedRoot, resolvedDir).split(path.sep).filter(Boolean);
        let cursor = parsedRoot;
        for (const segment of segments) {
          cursor = path.join(cursor, segment);
          let entry: fs.Stats | undefined;
          try {
            entry = await fs.promises.lstat(cursor);
          } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
          }
          if (!entry) {
            await fs.promises.mkdir(cursor);
            entry = await fs.promises.lstat(cursor);
          }
          if (entry.isSymbolicLink() || !entry.isDirectory()) {
            return { ok: false, error: 'Refused symlink or non-directory in frame staging path.' };
          }
        }
        const canonicalDir = await fs.promises.realpath(resolvedDir);
        const filePath = path.join(canonicalDir, `frame-${randomUUID()}.png`);
        tmpPath = `${filePath}.tmp`;
        await fs.promises.writeFile(tmpPath, bytes, { flag: 'wx', mode: 0o600 });
        await fs.promises.rename(tmpPath, filePath);
        tmpPath = undefined;
        const ref = deps.fileRegistry.registerSelection(filePath, safeLabel);
        return { ok: true, data: { refId: ref.id, label: ref.displayName } };
      } catch {
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => undefined);
        }
        return {
          ok: false,
          error: 'Could not stage monitor frame PNG.',
        };
      }
    },
    'desktop.local-bridges.get': async (): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const config = deps.localBridgesStore.getConfig();
      const [hasStrataApiKey, hasWangpBearerToken] = await Promise.all([
        deps.localBridgesStore.hasStrataApiKey(),
        deps.localBridgesStore.hasWanGpBearerToken(),
      ]);
      return {
        ok: true,
        data: {
          config,
          hasStrataApiKey,
          hasWangpBearerToken,
        },
      };
    },
    'desktop.local-bridges.save': async (payload): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const saved = deps.localBridgesStore.saveConfig(payload);
      if (!saved.ok) {
        return {
          ok: false,
          error: saved.issues
            .map((issue) => `${issue.path || 'config'}: ${issue.message}`)
            .join('; '),
        };
      }
      // Keep linked Strata ProviderProfile baseUrl and bindingDigest in sync with Local Bridges config.
      const strataVerdict = evaluateEndpoint(STRATA_PROVIDER_ID, saved.value.strata.baseUrl, {
        allowExplicitLanBridge: saved.value.strata.allowLan,
      });
      if (strataVerdict.allowed) {
        const nowIso = new Date().toISOString();
        for (const profile of deps.localDatabase.listProviderProfiles()) {
          if (profile.provider !== STRATA_PROVIDER_ID) continue;
          const nextDigest = endpointBindingDigest(
            profile.id,
            strataVerdict.origin,
            strataVerdict.basePath,
          );
          if (
            profile.baseUrl !== saved.value.strata.baseUrl ||
            profile.bindingDigest !== nextDigest
          ) {
            deps.localDatabase.saveProviderProfile({
              ...profile,
              baseUrl: saved.value.strata.baseUrl,
              bindingDigest: nextDigest,
              bindingSecretDigest:
                profile.bindingSecretDigest ??
                deps.localDatabase.secretVersion(profile.secretHandleId),
              updatedAt: nowIso,
            });
            agentRequests.retireAccount(profile.id);
          }
        }
      }
      const [hasStrataApiKey, hasWangpBearerToken] = await Promise.all([
        deps.localBridgesStore.hasStrataApiKey(),
        deps.localBridgesStore.hasWanGpBearerToken(),
      ]);
      return {
        ok: true,
        data: {
          config: saved.value,
          hasStrataApiKey,
          hasWangpBearerToken,
        },
      };
    },
    'desktop.local-bridges.set-secret': async (payload): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const rec = asPlainObject(payload);
      const bridge = rec?.['bridge'];
      const secret = rec?.['secret'];
      if (
        (bridge !== 'strata' && bridge !== 'wangp') ||
        typeof secret !== 'string' ||
        secret.trim().length === 0
      ) {
        return { ok: false, error: 'Invalid local bridge secret request.' };
      }
      try {
        if (bridge === 'strata') {
          await deps.localBridgesStore.setStrataApiKey(secret.trim());
        } else {
          await deps.localBridgesStore.setWanGpBearerToken(secret.trim());
        }
        const [hasStrataApiKey, hasWangpBearerToken] = await Promise.all([
          deps.localBridgesStore.hasStrataApiKey(),
          deps.localBridgesStore.hasWanGpBearerToken(),
        ]);
        return { ok: true, data: { bridge, hasStrataApiKey, hasWangpBearerToken } };
      } catch {
        return { ok: false, error: 'Could not save secret in OS-protected storage.' };
      }
    },
    'desktop.local-bridges.clear-secret': async (payload): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const rec = asPlainObject(payload);
      const bridge = rec?.['bridge'];
      if (bridge !== 'strata' && bridge !== 'wangp') {
        return { ok: false, error: 'Invalid local bridge secret clear request.' };
      }
      try {
        if (bridge === 'strata') {
          await deps.localBridgesStore.setStrataApiKey(null);
        } else {
          await deps.localBridgesStore.setWanGpBearerToken(null);
        }
        const [hasStrataApiKey, hasWangpBearerToken] = await Promise.all([
          deps.localBridgesStore.hasStrataApiKey(),
          deps.localBridgesStore.hasWanGpBearerToken(),
        ]);
        return { ok: true, data: { bridge, hasStrataApiKey, hasWangpBearerToken } };
      } catch {
        return { ok: false, error: 'Could not clear secret from OS-protected storage.' };
      }
    },
    'desktop.local-bridges.inspect-strata': async (payload): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const config = deps.localBridgesStore.getConfig();
      const rec = asPlainObject(payload);
      const baseUrl =
        typeof rec?.['baseUrl'] === 'string' && rec['baseUrl'].trim().length > 0
          ? rec['baseUrl'].trim()
          : config.strata.baseUrl;
      const allowLan =
        typeof rec?.['allowLan'] === 'boolean' ? rec['allowLan'] : config.strata.allowLan;
      const localOnlyActive =
        deps.isLocalOnly?.() === true ||
        deps.telegramGateway?.getStatus().localOnly === true ||
        (deps.profileId !== undefined &&
          deps.localDatabase.telegramState.getBotConfig(deps.profileId)?.localOnly === true);
      if (localOnlyActive) {
        const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, baseUrl, {
          allowExplicitLanBridge: allowLan,
        });
        if (!verdict.allowed || verdict.kind !== 'loopback') {
          return {
            ok: false,
            error:
              'Local-only privacy mode is enabled; only loopback Strata endpoints are permitted.',
          };
        }
      }
      const apiKey = await deps.localBridgesStore.getStrataApiKey();
      const inspectFn = deps.inspectStrataBridgeFn ?? inspectStrataBridge;
      const result = await inspectFn({ baseUrl, apiKey, allowLan });
      if (!result.ok) {
        return { ok: false, error: result.message };
      }
      const activeModel =
        result.models.find((m) => m.id === config.strata.defaultModelId) ?? result.models[0];
      const nextConfig = {
        ...config,
        strata: {
          ...config.strata,
          baseUrl: result.baseUrl,
          allowLan,
          ...(config.strata.defaultModelId.trim().length === 0 && activeModel !== undefined
            ? { defaultModelId: activeModel.id }
            : {}),
          detectedMeta: {
            ...(activeModel?.contextLength !== undefined
              ? { contextLength: activeModel.contextLength }
              : {}),
            ...(activeModel?.maxOutputTokens !== undefined
              ? { maxOutputTokens: activeModel.maxOutputTokens }
              : {}),
            supportsTools: result.capabilities.supportsTools,
            supportsParallelToolCalls: result.capabilities.supportsParallelToolCalls,
            supportsVision: result.capabilities.supportsVision,
            engineLoaded: result.loaded,
            isSleeping: result.capabilities.isSleeping,
          },
        },
      };
      deps.localBridgesStore.saveConfig(nextConfig);
      return {
        ok: true,
        data: {
          inspection: result,
          config: deps.localBridgesStore.getConfig(),
        },
      };
    },
    'desktop.local-bridges.control-strata': async (payload): Promise<IpcResult> => {
      if (deps.localBridgesStore === undefined) {
        return { ok: false, error: 'Local bridges store is unavailable in this build.' };
      }
      const rec = asPlainObject(payload);
      const action = rec?.['action'];
      if (
        action !== 'load' &&
        action !== 'unload' &&
        action !== 'vram-shrink' &&
        action !== 'vram-restore'
      ) {
        return { ok: false, error: 'Invalid Strata control action.' };
      }
      const config = deps.localBridgesStore.getConfig();
      const localOnlyActive =
        deps.isLocalOnly?.() === true ||
        deps.telegramGateway?.getStatus().localOnly === true ||
        (deps.profileId !== undefined &&
          deps.localDatabase.telegramState.getBotConfig(deps.profileId)?.localOnly === true);
      if (localOnlyActive) {
        const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, config.strata.baseUrl, {
          allowExplicitLanBridge: config.strata.allowLan,
        });
        if (!verdict.allowed || verdict.kind !== 'loopback') {
          return {
            ok: false,
            error:
              'Local-only privacy mode is enabled; only loopback Strata endpoints are permitted.',
          };
        }
      }
      const apiKey = await deps.localBridgesStore.getStrataApiKey();
      const reserveMib =
        typeof rec?.['reserveMib'] === 'number' && Number.isInteger(rec['reserveMib'])
          ? rec['reserveMib']
          : config.strata.elasticReserveMib;
      const controlFn = deps.controlStrataModelFn ?? controlStrataModel;
      const result = await controlFn({
        baseUrl: config.strata.baseUrl,
        apiKey,
        allowLan: config.strata.allowLan,
        action: action as StrataControlAction,
        ...(action === 'vram-shrink' ? { reserveMib } : {}),
      });
      if (!result.ok) {
        return { ok: false, error: result.message };
      }
      if (action === 'load' || action === 'unload') {
        const updatedMeta = {
          ...(config.strata.detectedMeta ?? {}),
          engineLoaded: action === 'load',
          ...(action === 'load' ? { isSleeping: false } : {}),
        };
        deps.localBridgesStore.saveConfig({
          ...config,
          strata: {
            ...config.strata,
            detectedMeta: updatedMeta,
          },
        });
      }
      return {
        ok: true,
        data: {
          control: result,
          config: deps.localBridgesStore.getConfig(),
        },
      };
    },
  };
  return handlers;
}

function throwIfAttemptCancelled(attempt: SignInAttemptContext | undefined): void {
  throwIfAttemptSignalCancelled(attempt?.signal);
}

function throwIfAttemptSignalCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new OAuthFlowError('CANCELLED', 'The sign-in was cancelled.');
  }
}

/**
 * Dispatches a raw IPC request through the origin/channel policy in `../ipc.ts` before
 * running the matching handler. This is the only place a request payload should touch
 * a handler function.
 */
/** isAllowedIpcRequest throws on a disallowed origin (see ../ipc.ts) and returns false for a
 * disallowed channel; both must fail closed here without ever reaching a handler. */
function safeIsAllowedIpcRequest(
  request: IpcRequest,
): request is IpcRequest & { channel: IpcChannel } {
  try {
    if (
      (isJoyCodeSessionChannel(request.channel) ||
        isApprovedProjectHeadChannel(request.channel) ||
        request.channel === SAVED_FOLDER_ORIGINAL_CHANNEL ||
        request.channel === 'desktop.media.project.folder.prores-preview' ||
        request.channel === 'desktop.media.project.folder.package-import' ||
        request.channel === 'desktop.media.project.folder.duplicate' ||
        request.channel === 'desktop.media.project.folder.create' ||
        request.channel === 'desktop.media.project.folder.pick' ||
        request.channel === 'desktop.media.project.folder.close' ||
        request.channel === 'desktop.media.project.folder.preview' ||
        request.channel === 'desktop.media.project.folder.preview.release' ||
        request.channel === 'desktop.media.project.folder.proxy' ||
        request.channel === 'desktop.media.project.folder.restore-original' ||
        request.channel === 'desktop.media.project.folder.recovery' ||
        request.channel === 'desktop.media.project.folder.import-dropped' ||
        request.channel === 'desktop.media.project.folder.import-stream' ||
        request.channel === 'desktop.media.project.folder.font-read' ||
        request.channel === 'desktop.media.project.folder.font-import' ||
        request.channel === 'desktop.media.project.folder.replacement-stream' ||
        request.channel === 'desktop.media.project.folder.import-replacement') &&
      request.origin !== 'joy-media-app://renderer'
    )
      return false;
    return isAllowedIpcRequest(request);
  } catch {
    return false;
  }
}

export async function dispatchIpcRequest(
  handlers: Record<IpcChannel, IpcHandler>,
  request: IpcRequest,
  context?: IpcHandlerContext,
): Promise<IpcResult> {
  if (!safeIsAllowedIpcRequest(request)) {
    return { ok: false, error: `Blocked IPC request: ${request.channel}` };
  }
  try {
    return await handlers[request.channel](request.payload, context);
  } catch (error) {
    // A thrown message can carry a file path, so the renderer gets a fixed message. The detail
    // stays in the main process log.
    console.error(`[joy-desktop] IPC ${request.channel} failed`, error);
    return { ok: false, error: 'The request failed' };
  }
}

type JoyCodeSessionRequest = {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly sessionId: string;
  readonly expectedProjectRevision: string;
};

function joyCodeSessionRead(database: LocalDatabase, payload: unknown): IpcResult {
  if (
    !isScopedSessionRequest(payload, [
      'schemaVersion',
      'projectId',
      'sessionId',
      'expectedProjectRevision',
    ])
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as JoyCodeSessionRequest;
  try {
    const head = database.projectHeads.readHead(request.projectId);
    if (head === undefined)
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'project-missing',
          projectId: request.projectId,
          sessionId: request.sessionId,
        },
      };
    if (head.revision !== request.expectedProjectRevision)
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: request.projectId,
          sessionId: request.sessionId,
          currentProjectRevision: head.revision,
        },
      };
    const scoped = database.joyCodeSessions.readInProjectScope(
      request.projectId,
      request.sessionId,
      request.expectedProjectRevision,
    );
    if (scoped.status === 'project-missing')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'project-missing',
          projectId: request.projectId,
          sessionId: request.sessionId,
        },
      };
    if (scoped.status === 'stale-project')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: request.projectId,
          sessionId: request.sessionId,
          currentProjectRevision: scoped.currentProjectRevision,
        },
      };
    if (scoped.status === 'missing')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'missing',
          projectId: request.projectId,
          sessionId: request.sessionId,
          projectRevision: request.expectedProjectRevision,
        },
      };
    let value: unknown;
    try {
      value = JSON.parse(scoped.record.payload);
    } catch {
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    }
    const valid = validateJoyCodeProjectSessionRecord(value, request.projectId, request.sessionId);
    if (!valid.valid)
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: 'ready',
        projectId: request.projectId,
        sessionId: request.sessionId,
        projectRevision: scoped.projectRevision,
        sessionRevision: scoped.record.revision,
        record: valid.record,
      },
    };
  } catch {
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function joyCodeSessionCommit(database: LocalDatabase, payload: unknown): IpcResult {
  if (
    !isScopedSessionRequest(payload, [
      'schemaVersion',
      'projectId',
      'sessionId',
      'expectedProjectRevision',
      'expectedSessionRevision',
      'sessionRevision',
      'operationId',
      'record',
    ])
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as JoyCodeSessionRequest & {
    readonly expectedSessionRevision: string | null;
    readonly sessionRevision: string;
    readonly operationId: string;
    readonly record: unknown;
  };
  const valid = validateJoyCodeProjectSessionRecord(
    request.record,
    request.projectId,
    request.sessionId,
  );
  if (!valid.valid)
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'invalid-record', code: 'INVALID_RECORD' },
    };
  try {
    const head = database.projectHeads.readHead(request.projectId);
    if (head === undefined)
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'project-missing',
          projectId: request.projectId,
          sessionId: request.sessionId,
        },
      };
    if (head.revision !== request.expectedProjectRevision)
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: request.projectId,
          sessionId: request.sessionId,
          currentProjectRevision: head.revision,
        },
      };
    const result = database.joyCodeSessions.commit({
      projectId: request.projectId,
      sessionId: request.sessionId,
      expectedProjectRevision: request.expectedProjectRevision,
      operationId: request.operationId,
      expectedRevision: request.expectedSessionRevision,
      revision: request.sessionRevision,
      payload: JSON.stringify(valid.record),
    });
    if (result.status === 'project-missing')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'project-missing',
          projectId: request.projectId,
          sessionId: request.sessionId,
        },
      };
    if (result.status === 'stale-project')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: request.projectId,
          sessionId: request.sessionId,
          currentProjectRevision: result.currentProjectRevision,
        },
      };
    if (result.status === 'stale')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-session',
          projectId: request.projectId,
          sessionId: request.sessionId,
          currentSessionRevision: result.actualRevision,
        },
      };
    if (result.status === 'conflict')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'conflict',
          projectId: request.projectId,
          sessionId: request.sessionId,
        },
      };
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: result.status,
        projectId: request.projectId,
        sessionId: request.sessionId,
        projectRevision: request.expectedProjectRevision,
        sessionRevision: result.revision,
      },
    };
  } catch {
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function isScopedSessionRequest(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(candidate, key))
  )
    return false;
  if (
    candidate.schemaVersion !== 1 ||
    !isSessionId(candidate.projectId) ||
    !isSessionId(candidate.sessionId) ||
    !isSessionRevision(candidate.expectedProjectRevision)
  )
    return false;
  if (
    'expectedSessionRevision' in candidate &&
    candidate.expectedSessionRevision !== null &&
    !isSessionRevision(candidate.expectedSessionRevision)
  )
    return false;
  if ('sessionRevision' in candidate && !isSessionRevision(candidate.sessionRevision)) return false;
  if ('operationId' in candidate && !isSessionId(candidate.operationId)) return false;
  return true;
}

function asOpaqueFileRef(value: unknown): OpaqueFileRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Partial<OpaqueFileRef>;
  if (
    candidate.kind === 'local-file' &&
    typeof candidate.id === 'string' &&
    typeof candidate.displayName === 'string'
  ) {
    return { kind: 'local-file', id: candidate.id, displayName: candidate.displayName };
  }
  return undefined;
}

function asDerivativeRequest(
  value: unknown,
): { readonly ref: OpaqueFileRef; readonly kind: DerivativeKind } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as { ref?: unknown; kind?: unknown };
  const ref = asOpaqueFileRef(candidate.ref);
  if (ref === undefined) return undefined;
  if (candidate.kind !== 'thumbnail' && candidate.kind !== 'proxy') return undefined;
  return { ref, kind: candidate.kind };
}

function asJobId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = (value as { jobId?: unknown }).jobId;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

/** The provider to sign in to, and the saved profile to update, when there is one. */
/** The provider a cancel or reopen names: a sign-in provider and nothing else. */
function asSignInProviderPayload(value: unknown): SignInProvider | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const provider = (value as Record<string, unknown>)['provider'];
  return typeof provider === 'string' && isSignInProvider(provider) ? provider : undefined;
}

function asSignInRequest(
  value: unknown,
): { readonly provider: SignInProvider; readonly id?: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const provider = candidate['provider'];
  // The registry decides which providers may be signed in to (PLAN-v4 §6d-1 rule 5, D20). A provider that is set up
  // with an API key, such as OpenRouter, is not one of them.
  if (typeof provider !== 'string' || !isSignInProvider(provider)) return undefined;
  const id = candidate['id'];
  if (id !== undefined && (typeof id !== 'string' || id.length === 0)) return undefined;
  const hasRegion = Object.prototype.hasOwnProperty.call(candidate, 'region');
  if (hasRegion) return undefined;
  return { provider, ...(typeof id === 'string' ? { id } : {}) };
}

function asProfileId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = (value as { id?: unknown }).id;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

interface ConfiguredSpeechRequest {
  readonly requestId: string;
  readonly profileId: string;
  readonly text: string;
  readonly voice: OpenAiCompatibleSpeechVoice;
}

function asConfiguredSpeechRequest(value: unknown): ConfiguredSpeechRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== 4 ||
    typeof candidate.requestId !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(candidate.requestId) ||
    typeof candidate.profileId !== 'string' ||
    candidate.profileId.length === 0 ||
    candidate.profileId.length > 128 ||
    typeof candidate.text !== 'string' ||
    candidate.text.trim().length === 0 ||
    Buffer.byteLength(candidate.text, 'utf8') > 16 * 1024 ||
    typeof candidate.voice !== 'string' ||
    !(OPENAI_COMPATIBLE_SPEECH_VOICES as readonly string[]).includes(candidate.voice)
  ) {
    return undefined;
  }
  return {
    requestId: candidate.requestId,
    profileId: candidate.profileId,
    text: candidate.text,
    voice: candidate.voice as OpenAiCompatibleSpeechVoice,
  };
}

function asSpeechRequestId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  return Object.keys(candidate).length === 1 &&
    typeof candidate.requestId === 'string' &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(candidate.requestId)
    ? candidate.requestId
    : undefined;
}

/**
 * Keeps a list read by Refresh models on its saved profile, so the list is offered again after a reload. The list is
 * kept only while the profile still has the provider, endpoint and key it had when the list was asked for.
 */
function keepListedModels(
  database: LocalDatabase,
  before: ProviderProfile,
  models: readonly { readonly id: string }[],
): void {
  const now = database.getProviderProfile(before.id);
  if (
    now === undefined ||
    now.provider !== before.provider ||
    now.baseUrl !== before.baseUrl ||
    now.secretHandleId !== before.secretHandleId
  ) {
    return;
  }
  database.setProviderProfileCachedModels(
    before.id,
    models.map((model) => model.id),
  );
}

/**
 * A profile the renderer may connect without its key being entered again: its key is confirmed for the
 * endpoint the record now holds, and that key is still the one confirmed (PLAN-v4 §6c).
 */
function isBound(profile: ProviderProfile, versionOf: (handleId: string) => string): boolean {
  if (profile.bindingDigest === undefined || profile.bindingSecretDigest === undefined)
    return false;
  const verdict = evaluateEndpoint(profile.provider, profile.baseUrl, {
    consentToPublicEndpoint: publicEndpointConfirmed(profile),
  });
  if (!verdict.allowed) return false;
  return (
    profile.bindingDigest === endpointBindingDigest(profile.id, verdict.origin, verdict.basePath) &&
    profile.bindingSecretDigest === versionOf(profile.secretHandleId)
  );
}

/** Only main can distinguish a bound ChatGPT credential from renderer model and URL hints. */
async function hasBoundChatGptOAuth(
  deps: IpcHandlerDeps,
  profile: ProviderProfile,
): Promise<boolean> {
  if (profile.provider !== 'chatgpt' || !findRegistryRegion(profile.provider, profile.baseUrl))
    return false;
  const store = deps.localDatabase;
  const versionOf = (id: string) => store.secretVersion(id);
  if (!isBound(profile, versionOf)) return false;
  try {
    const stored = await deps.secretStore.get(profile.secretHandleId);
    const latest = store.getProviderProfile(profile.id);
    return (
      stored !== null &&
      decodeTokenRecord(stored) !== undefined &&
      latest?.provider === 'chatgpt' &&
      latest.secretHandleId === profile.secretHandleId &&
      latest.bindingSecretDigest === profile.bindingSecretDigest &&
      normalizeBaseUrl(latest.baseUrl) === normalizeBaseUrl(profile.baseUrl) &&
      isBound(latest, versionOf) &&
      (store.listProfileStates().find((state) => state.profileId === profile.id)?.state ??
        'active') === 'active'
    );
  } catch {
    return false;
  }
}

/** The profile as the renderer sees it: the binding digests stay in the main process. */
function listedProfile(
  profile: ProviderProfile,
  bound: boolean,
): Omit<ProviderProfile, 'bindingDigest' | 'bindingSecretDigest'> & { readonly bound: boolean } {
  const {
    bindingDigest: _bindingDigest,
    bindingSecretDigest: _bindingSecretDigest,
    ...visible
  } = profile;
  return { ...visible, bound };
}

/** A saved profile by id, or an unsaved draft. A draft's key is used for this one call only. */
function asModelSource(
  value: unknown,
): { profileId: string } | { draft: ProviderDraft } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate['draft'] !== undefined) {
    const draft = candidate['draft'];
    if (typeof draft !== 'object' || draft === null) return undefined;
    const fields = draft as Record<string, unknown>;
    if (
      typeof fields['provider'] !== 'string' ||
      typeof fields['baseUrl'] !== 'string' ||
      typeof fields['apiKey'] !== 'string'
    ) {
      return undefined;
    }
    return {
      draft: {
        provider: fields['provider'],
        baseUrl: fields['baseUrl'],
        apiKey: fields['apiKey'],
        ...(fields['acknowledgedPublicEndpoint'] === true
          ? { acknowledgedPublicEndpoint: true }
          : {}),
      },
    };
  }
  const id = asProfileId(value);
  return id === undefined ? undefined : { profileId: id };
}

/** A provider call: either a saved profile named directly (the editor's session), or an agent slot (D17). */
type AgentRequestInput =
  | {
      readonly kind: 'profile';
      readonly requestId: string;
      readonly profileId: string;
      readonly baseUrl: string;
      readonly modelId?: string;
      /** The slot the renderer's session runs in, when there is one. The main process checks the request against it. */
      readonly slot?: AgentSlotId;
      readonly body: unknown;
    }
  | {
      readonly kind: 'slot';
      readonly requestId: string;
      readonly slot: AgentSlotId;
      readonly body: unknown;
    };

function asAgentRequest(value: unknown): AgentRequestInput | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const requestId = asAgentRequestId(candidate['requestId']);
  if (requestId === undefined) return undefined;
  // A request with no profile names only its slot. A request with a profile may also name its slot (checked below).
  if (candidate['slot'] !== undefined && candidate['profileId'] === undefined) {
    const slot = parseAgentSlotId(candidate['slot']);
    return slot === undefined
      ? undefined
      : { kind: 'slot', requestId, slot, body: candidate['body'] };
  }
  const profileId = candidate['profileId'];
  const baseUrl = candidate['baseUrl'];
  if (typeof profileId !== 'string' || profileId.length === 0) return undefined;
  if (typeof baseUrl !== 'string' || baseUrl.length === 0 || baseUrl.length > 2048)
    return undefined;
  const modelId = candidate['modelId'];
  const slot = candidate['slot'];
  const parsedSlot = slot === undefined ? undefined : parseAgentSlotId(slot);
  if (slot !== undefined && parsedSlot === undefined) return undefined;
  return {
    kind: 'profile',
    profileId,
    baseUrl,
    body: candidate['body'],
    ...(typeof modelId === 'string' ? { modelId } : {}),
    ...(parsedSlot === undefined ? {} : { slot: parsedSlot }),
    requestId,
  };
}

interface BrokerTarget {
  readonly profileId: string;
  readonly baseUrl: string;
  readonly modelId?: string;
  readonly body: unknown;
}

type TargetResult =
  | { readonly ok: true; readonly value: BrokerTarget }
  | { readonly ok: false; readonly error: string };

/** The profile, model and body a slot request sends. The profile must be saved and must not be a retired one. */
function slotTarget(store: LocalDatabase, slot: AgentSlotId, body: unknown): TargetResult {
  const resolved = resolveSlotRequest(store, slot, body);
  if (!resolved.ok) return resolved;
  const profile = store.getProviderProfile(resolved.profileId);
  if (profile === undefined)
    return { ok: false, error: 'The profile of this agent slot was removed' };
  if (LEGACY_PROVIDER_IDS.includes(profile.provider)) {
    return { ok: false, error: 'The profile of this agent slot is retired' };
  }
  return {
    ok: true,
    value: {
      profileId: resolved.profileId,
      baseUrl: profile.baseUrl,
      modelId: resolved.modelId,
      body: resolved.body,
    },
  };
}

/** A profile request that names its slot: the request must use the slot's profile and model, and the slot's instructions apply. */
function slotBoundTarget(
  store: LocalDatabase,
  slot: AgentSlotId,
  request: {
    readonly profileId: string;
    readonly baseUrl: string;
    readonly modelId?: string;
    readonly body: unknown;
  },
): TargetResult {
  const resolved = resolveSlotRequest(store, slot, request.body);
  if (!resolved.ok) return resolved;
  if (resolved.profileId !== request.profileId || resolved.modelId !== request.modelId) {
    return { ok: false, error: 'The request does not match its agent slot' };
  }
  if (
    resolved.reasoningEffort !== undefined &&
    isRecord(request.body) &&
    request.body.reasoning_effort !== undefined &&
    request.body.reasoning_effort !== resolved.reasoningEffort
  ) {
    return { ok: false, error: 'The request does not match its agent slot' };
  }
  return {
    ok: true,
    value: {
      profileId: request.profileId,
      baseUrl: request.baseUrl,
      modelId: resolved.modelId,
      body: resolved.body,
    },
  };
}

function describeSlot(store: LocalDatabase, slot: AgentSlot) {
  const profile =
    slot.profileId === undefined ? undefined : store.getProviderProfile(slot.profileId);
  return {
    id: slot.id,
    label: slot.label,
    profileId: slot.profileId ?? null,
    profileName: profile?.name ?? profile?.id ?? null,
    profileProvider: profile?.provider ?? null,
    model: slot.model ?? null,
    instructions: slot.instructions,
    settings: slot.settings,
    ready:
      isAgentSlotConfigured(slot) &&
      profile !== undefined &&
      !LEGACY_PROVIDER_IDS.includes(profile.provider),
  };
}

const WORKHORSE_CAPABILITY_SETTING = 'agent_slot.workhorse.capability';
function isVerifiedCapability(value: unknown): value is 'tool-loop' | 'plan-only' {
  return value === 'tool-loop' || value === 'plan-only';
}

async function workhorseCapability(
  deps: IpcHandlerDeps,
  agentRequests: AgentRequestRegistry,
  activeProbe: { current?: AbortController | undefined },
  payload: unknown,
  context?: IpcHandlerContext,
): Promise<IpcResult> {
  const store = deps.localDatabase;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    return { ok: false, error: 'Invalid capability request' };
  const request = payload as Record<string, unknown>;
  const { profileId, baseUrl, modelId, binding } = request;
  const requestId = asAgentRequestId(request.requestId);
  if (
    typeof profileId !== 'string' ||
    profileId.length > 128 ||
    typeof baseUrl !== 'string' ||
    baseUrl.length > 2048 ||
    typeof modelId !== 'string' ||
    modelId.length > 256 ||
    (binding === undefined
      ? Object.keys(request).length !== 3
      : Object.keys(request).length !== 5 ||
        typeof binding !== 'string' ||
        !/^[a-f0-9]{64}$/.test(binding) ||
        requestId === undefined)
  )
    return { ok: false, error: 'Invalid capability request' };

  const boundWorkhorse = () => {
    const slot = readAgentSlot(store, 'workhorse');
    const profile =
      slot.profileId === profileId && slot.model === modelId
        ? store.getProviderProfile(profileId)
        : undefined;
    if (
      profile === undefined ||
      !isAgentSlotConfigured(slot) ||
      (store.listProfileStates().find((state) => state.profileId === profile.id)?.state ??
        'active') !== 'active' ||
      !isBound(profile, (id) => store.secretVersion(id)) ||
      normalizeBaseUrl(profile.baseUrl) !== normalizeBaseUrl(baseUrl) ||
      findRegistryRegion(profile.provider, profile.baseUrl) === undefined
    )
      return undefined;
    // Account replacement allocates a fresh handle; routine token refresh retains it.
    return createHash('sha256')
      .update(
        JSON.stringify([
          JOY_CONNECTION_PROBE_CONTRACT_VERSION,
          profile.id,
          profile.provider,
          profile.secretHandleId,
          profile.updatedAt,
          normalizeBaseUrl(profile.baseUrl),
          modelId,
        ]),
      )
      .digest('hex');
  };
  const currentBinding = boundWorkhorse();
  if (currentBinding === undefined) return { ok: true, data: null };
  const readAuthentication = async () => {
    const profile = store.getProviderProfile(profileId);
    const slot = readAgentSlot(store, 'workhorse');
    const providerIdentity =
      profile === undefined
        ? {}
        : {
            providerId: profile.provider,
            ...(profile.name !== undefined && profile.name.trim().length > 0
              ? { profileName: profile.name.trim() }
              : {}),
            ...(slot.settings.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: slot.settings.reasoningEffort }),
          };
    return {
      ...providerIdentity,
      ...(profile !== undefined && (await hasBoundChatGptOAuth(deps, profile))
        ? { authentication: 'chatgpt-oauth' as const }
        : {}),
    };
  };
  if (binding !== undefined) {
    if (context?.agentPage === undefined) {
      return { ok: false, error: 'Invalid capability request' };
    }
    if (binding !== currentBinding || requestId === undefined)
      return { ok: false, error: 'The Workhorse configuration changed.' };
    const controller = agentRequests.begin(requestId, { page: context.agentPage });
    if (controller === undefined) return { ok: false, error: 'That request is already in use.' };
    activeProbe.current?.abort();
    activeProbe.current = controller;
    let capability: 'tool-loop' | 'plan-only' | 'incompatible' = 'incompatible';
    let failure: string | undefined;
    try {
      capability = await probeJoyProviderConnection(modelId, async (body) => {
        controller.signal.throwIfAborted();
        if (boundWorkhorse() !== binding) throw new Error('BINDING_MISMATCH');
        const result = await deps.providerBroker.complete({
          profileId,
          modelId,
          baseUrl,
          body,
          purpose: 'probe',
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(JOY_CONNECTION_PROBE_CALL_TIMEOUT_MS),
          ]),
        });
        if (!result.ok) throw new Error(result.code);
        return result.data.text;
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : undefined;
    } finally {
      agentRequests.finish(requestId, controller);
      if (activeProbe.current === controller) activeProbe.current = undefined;
    }
    if (controller.signal.aborted || boundWorkhorse() !== binding)
      return { ok: false, error: 'The Workhorse configuration changed or test was cancelled.' };
    const authentication = await readAuthentication();
    if (controller.signal.aborted || boundWorkhorse() !== binding)
      return { ok: false, error: 'The Workhorse configuration changed or test was cancelled.' };
    if (isVerifiedCapability(capability))
      store.setSetting(WORKHORSE_CAPABILITY_SETTING, JSON.stringify({ binding, capability }));
    else store.deleteSetting(WORKHORSE_CAPABILITY_SETTING);
    return {
      ok: true,
      data: {
        binding,
        capability,
        ...authentication,
        ...(failure === 'RATE_LIMITED' ? { reason: 'rate-limited' } : {}),
        ...(failure === 'AUTH_FAILED' || failure === 'CREDENTIAL_UNAVAILABLE'
          ? { message: 'Provider authentication failed' }
          : failure === 'BILLING_REQUIRED'
            ? { message: 'The provider account needs credit to complete this request.' }
            : failure === 'TIMEOUT'
              ? { message: 'Connection timed out' }
              : failure === 'RESPONSE_TOO_LARGE'
                ? { message: 'Provider response too large' }
                : {}),
      },
    };
  }
  const authentication = await readAuthentication();
  if (boundWorkhorse() !== currentBinding) return { ok: true, data: null };
  const raw = store.getSetting(WORKHORSE_CAPABILITY_SETTING);
  if (raw !== undefined && raw.length <= 160) {
    try {
      const receipt = JSON.parse(raw) as Record<string, unknown> | null;
      if (
        receipt?.binding === currentBinding &&
        Object.keys(receipt).length === 2 &&
        isVerifiedCapability(receipt.capability)
      )
        return {
          ok: true,
          data: { binding: currentBinding, capability: receipt.capability, ...authentication },
        };
    } catch {
      // Corrupt local metadata never grants a verified connection.
    }
  }
  return { ok: true, data: { binding: currentBinding, ...authentication } };
}

function asAgentSlotSave(value: unknown): { slot: AgentSlotId; draft: unknown } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const slot = parseAgentSlotId(candidate['id']);
  return slot === undefined ? undefined : { slot, draft: candidate['draft'] };
}

/** The profile a draft names, trimmed, or undefined when the draft names none. */
function profileIdOf(draft: unknown): string | undefined {
  if (typeof draft !== 'object' || draft === null) return undefined;
  const profileId = (draft as Record<string, unknown>)['profileId'];
  if (typeof profileId !== 'string' || profileId.trim().length === 0) return undefined;
  return profileId.trim();
}

function slotIssueMessage(result: Extract<AgentSlotResult, { ok: false }>): string {
  const where = result.field === undefined ? '' : ` (${result.field})`;
  return `The agent slot was not saved: ${result.issue}${where}.`;
}

/** A cancellable call's id: short, and only letters, digits, dashes and underscores. */
function asAgentRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

function agentStreamAttemptKey(identity: JoyCodeStreamIdentity): string {
  const { pageId, windowGeneration, projectId, sessionId, runId, attemptId } = identity;
  return JSON.stringify([pageId, windowGeneration, projectId, sessionId, runId, attemptId]);
}

function agentStreamCommand<T extends JoyCodeStreamCommand['type']>(
  value: unknown,
  type: T,
): Extract<JoyCodeStreamCommand, { type: T }> | undefined {
  try {
    const command = parseJoyCodeStreamCommand(value);
    if (
      command.type === type &&
      command.seq === (type === 'start' ? 0 : 1) &&
      command.requestId.startsWith('joy-stream-') &&
      asAgentRequestId(command.requestId) !== undefined
    )
      return command as Extract<JoyCodeStreamCommand, { type: T }>;
  } catch {
    return undefined;
  }
  return undefined;
}

interface SaveProviderProfileRequest {
  readonly id?: string;
  readonly name?: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly cachedModels?: readonly string[];
  /** Omitted to keep the stored key. Allowed only while the endpoint is unchanged. */
  readonly apiKey?: string | undefined;
  /** The owner has confirmed this public custom endpoint (S8). */
  readonly acknowledgedPublicEndpoint?: boolean | undefined;
  /** Explicit opt-in allowing RFC1918 LAN bridge addresses for `strata`. */
  readonly allowExplicitLanBridge?: boolean | undefined;
}

function asSaveProviderProfileRequest(value: unknown): SaveProviderProfileRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate['provider'] !== 'string') return undefined;
  if (typeof candidate['baseUrl'] !== 'string') return undefined;
  if (typeof candidate['modelId'] !== 'string') return undefined;
  const apiKey = candidate['apiKey'];
  const keyOmitted = apiKey === undefined || apiKey === '';
  if (!keyOmitted && typeof apiKey !== 'string') return undefined;
  if (candidate['id'] !== undefined && typeof candidate['id'] !== 'string') return undefined;
  return {
    ...(candidate['id'] !== undefined ? { id: candidate['id'] as string } : {}),
    ...(typeof candidate['name'] === 'string' ? { name: candidate['name'] } : {}),
    provider: candidate['provider'],
    baseUrl: candidate['baseUrl'],
    modelId: candidate['modelId'],
    ...(Array.isArray(candidate['cachedModels'])
      ? {
          cachedModels: candidate['cachedModels'].filter((m): m is string => typeof m === 'string'),
        }
      : {}),
    ...(candidate['acknowledgedPublicEndpoint'] === true
      ? { acknowledgedPublicEndpoint: true }
      : {}),
    ...(candidate['allowExplicitLanBridge'] === true ? { allowExplicitLanBridge: true } : {}),
    ...(keyOmitted ? {} : { apiKey: apiKey as string }),
  };
}

/** Every `desktop.media.*` channel, refused when no media handlers were supplied. */
function mediaChannelTable(
  handlers: IpcHandlerDeps['mediaChannel'],
): Record<MediaChannel, IpcHandler> {
  const refused: IpcHandler = () => ({ ok: false, error: 'Media channel is not available' });
  return Object.fromEntries(
    MEDIA_CHANNELS.map((channel) => [channel, handlers?.[channel] ?? refused]),
  ) as Record<MediaChannel, IpcHandler>;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function hasOnlyAllowedKeys(rec: Record<string, unknown>, allowedKeys: readonly string[]): boolean {
  return Object.keys(rec).every((key) => allowedKeys.includes(key));
}

function isEmptyStockPayload(value: unknown): boolean {
  if (value === undefined) return true;
  const rec = asPlainObject(value);
  return rec !== undefined && Object.keys(rec).length === 0;
}

function asStockProviderPayload(value: unknown): StockProviderId | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, ['provider']) ||
    typeof rec['provider'] !== 'string'
  ) {
    return undefined;
  }
  return isStockProviderId(rec['provider']) ? rec['provider'] : undefined;
}

function asStockSetKeyPayload(
  value: unknown,
): { readonly provider: StockProviderId; readonly apiKey: string } | undefined {
  const rec = asPlainObject(value);
  if (rec === undefined || !hasOnlyAllowedKeys(rec, ['provider', 'apiKey'])) return undefined;
  const rawProvider = rec['provider'];
  const rawKey = rec['apiKey'];
  if (
    typeof rawProvider !== 'string' ||
    !isStockProviderId(rawProvider) ||
    typeof rawKey !== 'string' ||
    rawKey.trim().length === 0 ||
    rawKey.length > 512 ||
    /[\r\n\0]/.test(rawKey)
  ) {
    return undefined;
  }
  return { provider: rawProvider, apiKey: rawKey.trim() };
}

function asStockTestKeyPayload(
  value: unknown,
): { readonly provider: StockProviderId; readonly apiKey?: string } | undefined {
  const rec = asPlainObject(value);
  if (rec === undefined || !hasOnlyAllowedKeys(rec, ['provider', 'apiKey'])) return undefined;
  const rawProvider = rec['provider'];
  if (typeof rawProvider !== 'string' || !isStockProviderId(rawProvider)) return undefined;
  const rawKey = rec['apiKey'];
  if (rawKey === undefined) return { provider: rawProvider };
  if (
    typeof rawKey !== 'string' ||
    rawKey.trim().length === 0 ||
    rawKey.length > 512 ||
    /[\r\n\0]/.test(rawKey)
  ) {
    return undefined;
  }
  return { provider: rawProvider, apiKey: rawKey.trim() };
}

function isStockSearchToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function asStockSearchPayload(value: unknown):
  | {
      readonly query: string;
      readonly kind?: StockSearchKind;
      readonly provider?: 'all' | StockProviderId;
      readonly limit?: number;
      readonly page?: number;
    }
  | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, ['query', 'kind', 'provider', 'limit', 'page']) ||
    typeof rec['query'] !== 'string'
  ) {
    return undefined;
  }
  const query = rec['query'].trim();
  if (query.length === 0 || query.length > 200) return undefined;
  const rawKind = rec['kind'];
  if (rawKind !== undefined && rawKind !== 'all' && rawKind !== 'image' && rawKind !== 'video') {
    return undefined;
  }
  const rawProvider = rec['provider'];
  if (
    rawProvider !== undefined &&
    rawProvider !== 'all' &&
    (typeof rawProvider !== 'string' || !isStockProviderId(rawProvider))
  ) {
    return undefined;
  }
  const rawLimit = rec['limit'];
  if (
    rawLimit !== undefined &&
    (typeof rawLimit !== 'number' ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > 30)
  ) {
    return undefined;
  }
  const rawPage = rec['page'];
  if (
    rawPage !== undefined &&
    (typeof rawPage !== 'number' || !Number.isSafeInteger(rawPage) || rawPage < 1 || rawPage > 20)
  ) {
    return undefined;
  }
  return {
    query,
    ...(rawKind === undefined ? {} : { kind: rawKind }),
    ...(rawProvider === undefined ? {} : { provider: rawProvider as 'all' | StockProviderId }),
    ...(rawLimit === undefined ? {} : { limit: rawLimit }),
    ...(rawPage === undefined ? {} : { page: rawPage }),
  };
}

function asStockDownloadPayload(
  value: unknown,
): { readonly stockId: string; readonly requestId?: string } | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, ['stockId', 'requestId']) ||
    typeof rec['stockId'] !== 'string'
  ) {
    return undefined;
  }
  const stockId = rec['stockId'].trim();
  const match = /^([a-z]+):(image|video):([A-Za-z0-9_-]{1,128})$/.exec(stockId);
  if (match === null || !isStockProviderId(match[1]!)) return undefined;
  const rawRequestId = rec['requestId'];
  if (rawRequestId !== undefined) {
    if (typeof rawRequestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(rawRequestId)) {
      return undefined;
    }
    return { stockId, requestId: rawRequestId };
  }
  return { stockId };
}

function asStockCancelDownloadPayload(value: unknown): string | undefined {
  const rec = asPlainObject(value);
  if (rec === undefined || !hasOnlyAllowedKeys(rec, ['requestId'])) return undefined;
  const requestId = rec['requestId'];
  return typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId)
    ? requestId
    : undefined;
}

function asStockOpenAttributionPayload(
  value: unknown,
): { readonly provider: StockProviderId; readonly url: string } | undefined {
  const rec = asPlainObject(value);
  if (rec === undefined || !hasOnlyAllowedKeys(rec, ['provider', 'url'])) return undefined;
  const provider = rec['provider'];
  const url = rec['url'];
  if (
    typeof provider !== 'string' ||
    !isStockProviderId(provider) ||
    typeof url !== 'string' ||
    url.trim().length === 0 ||
    url.length > 2048
  ) {
    return undefined;
  }
  return { provider, url: url.trim() };
}

function asTelegramConnectPayload(value: unknown): { readonly token: string } | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, ['token']) ||
    typeof rec['token'] !== 'string'
  ) {
    return undefined;
  }
  const token = rec['token'].trim();
  if (token.length === 0 || token.length > 256) return undefined;
  return { token };
}

function asAcpPromptBindingScope(value: unknown): AcpPromptBindingScope | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, [
      'catalogProjectId',
      'timelineProjectId',
      'sessionId',
      'joyCodeIndexRevision',
      'configGeneration',
    ]) ||
    !isSafeIdentifier(rec['catalogProjectId']) ||
    !isSafeIdentifier(rec['timelineProjectId']) ||
    !isSafeIdentifier(rec['sessionId'])
  ) {
    return undefined;
  }
  const rev = rec['joyCodeIndexRevision'];
  if (rev !== undefined && !isSafeIdentifier(rev)) return undefined;
  const gen = rec['configGeneration'];
  if (gen !== undefined && (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 0)) {
    return undefined;
  }
  return {
    catalogProjectId: rec['catalogProjectId'],
    timelineProjectId: rec['timelineProjectId'],
    sessionId: rec['sessionId'],
    ...(rev !== undefined ? { joyCodeIndexRevision: rev } : {}),
    ...(gen !== undefined ? { configGeneration: gen } : {}),
  };
}

function asAcpBindingInspectPayload(value: unknown): AcpBindingInspectRequest | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, [
      'catalogProjectId',
      'timelineProjectId',
      'sessionId',
      'conversationId',
      'agentId',
      'modelId',
      'effort',
      'joyCodeIndexRevision',
    ]) ||
    !isSafeIdentifier(rec['catalogProjectId']) ||
    !isSafeIdentifier(rec['timelineProjectId']) ||
    !isSafeIdentifier(rec['sessionId']) ||
    !isSafeIdentifier(rec['conversationId']) ||
    !isAcpAgentId(rec['agentId'])
  ) {
    return undefined;
  }
  const modelId = rec['modelId'];
  if (
    modelId !== undefined &&
    (typeof modelId !== 'string' || modelId.trim().length === 0 || modelId.length > 128)
  ) {
    return undefined;
  }
  const effort = rec['effort'];
  if (
    effort !== undefined &&
    (typeof effort !== 'string' || effort.trim().length === 0 || effort.length > 32)
  ) {
    return undefined;
  }
  const rev = rec['joyCodeIndexRevision'];
  if (rev !== undefined && !isSafeIdentifier(rev)) return undefined;
  return {
    catalogProjectId: rec['catalogProjectId'],
    timelineProjectId: rec['timelineProjectId'],
    sessionId: rec['sessionId'],
    conversationId: rec['conversationId'],
    agentId: rec['agentId'],
    ...(modelId !== undefined ? { modelId: modelId.trim() } : {}),
    ...(effort !== undefined ? { effort: effort.trim() } : {}),
    ...(rev !== undefined ? { joyCodeIndexRevision: rev } : {}),
  };
}

function asTelegramRemoteAcpExecutePayload(
  value: unknown,
): TelegramRemoteAcpExecuteRequest | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, [
      'version',
      'requestId',
      'editorGeneration',
      'grantGeneration',
      'grantId',
      'bindingId',
      'runId',
      'epoch',
      'catalogProjectId',
      'timelineProjectId',
      'sessionId',
      'conversationId',
      'promptText',
      'historyContextText',
      'compositionSnapshotJson',
    ]) ||
    rec['version'] !== 1 ||
    !isSafeIdentifier(rec['requestId']) ||
    typeof rec['editorGeneration'] !== 'number' ||
    !Number.isSafeInteger(rec['editorGeneration']) ||
    rec['editorGeneration'] < 1 ||
    typeof rec['grantGeneration'] !== 'number' ||
    !Number.isSafeInteger(rec['grantGeneration']) ||
    rec['grantGeneration'] < 1 ||
    !isSafeIdentifier(rec['grantId']) ||
    !isSafeIdentifier(rec['bindingId']) ||
    !isSafeIdentifier(rec['runId']) ||
    typeof rec['epoch'] !== 'number' ||
    !Number.isSafeInteger(rec['epoch']) ||
    rec['epoch'] < 0 ||
    !isSafeIdentifier(rec['catalogProjectId']) ||
    !isSafeIdentifier(rec['timelineProjectId']) ||
    !isSafeIdentifier(rec['sessionId']) ||
    !isSafeIdentifier(rec['conversationId']) ||
    typeof rec['promptText'] !== 'string' ||
    rec['promptText'].trim().length === 0 ||
    rec['promptText'].length > MAX_PROMPT_TEXT_LENGTH
  ) {
    return undefined;
  }
  const historyContextText = rec['historyContextText'];
  if (
    historyContextText !== undefined &&
    (typeof historyContextText !== 'string' || historyContextText.length > 60_000)
  ) {
    return undefined;
  }
  const rawSnapshotJson = rec['compositionSnapshotJson'];
  let compositionSnapshotJson: string | undefined;
  if (rawSnapshotJson !== undefined) {
    const validatedSnap = validateTelegramCompositionSnapshotJson(rawSnapshotJson);
    if (validatedSnap === undefined) return undefined;
    compositionSnapshotJson = validatedSnap;
  }
  return {
    version: 1,
    requestId: rec['requestId'],
    editorGeneration: rec['editorGeneration'],
    grantGeneration: rec['grantGeneration'],
    grantId: rec['grantId'],
    bindingId: rec['bindingId'],
    runId: rec['runId'],
    epoch: rec['epoch'],
    catalogProjectId: rec['catalogProjectId'],
    timelineProjectId: rec['timelineProjectId'],
    sessionId: rec['sessionId'],
    conversationId: rec['conversationId'],
    promptText: rec['promptText'],
    ...(historyContextText !== undefined ? { historyContextText } : {}),
    ...(compositionSnapshotJson !== undefined ? { compositionSnapshotJson } : {}),
  };
}

function asTelegramRemoteAcpCancelPayload(
  value: unknown,
): TelegramRemoteAcpCancelRequest | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, [
      'version',
      'requestId',
      'editorGeneration',
      'bindingId',
      'runId',
      'epoch',
    ]) ||
    rec['version'] !== 1 ||
    !isSafeIdentifier(rec['requestId']) ||
    typeof rec['editorGeneration'] !== 'number' ||
    !Number.isSafeInteger(rec['editorGeneration']) ||
    rec['editorGeneration'] < 1 ||
    !isSafeIdentifier(rec['bindingId']) ||
    !isSafeIdentifier(rec['runId']) ||
    typeof rec['epoch'] !== 'number' ||
    !Number.isSafeInteger(rec['epoch']) ||
    rec['epoch'] < 0
  ) {
    return undefined;
  }
  return {
    version: 1,
    requestId: rec['requestId'],
    editorGeneration: rec['editorGeneration'],
    bindingId: rec['bindingId'],
    runId: rec['runId'],
    epoch: rec['epoch'],
  };
}

function mapAcpBrokerErrorCode(
  errorCode: AcpRemoteErrorCode | undefined,
  stopReason: 'end_turn' | 'cancelled' | 'failed' | undefined,
): TelegramRemoteAcpExecuteErrorCode {
  if (stopReason === 'cancelled') return 'CANCELLED';
  if (errorCode === undefined) return 'INTERNAL_ERROR';
  switch (errorCode) {
    case 'EXACT_RESUME_FAILED':
    case 'EXACT_RESUME_MISMATCH':
    case 'EXACT_RESUME_UNSUPPORTED':
    case 'BINDING_COLLISION':
    case 'BINDING_NOT_FOUND':
    case 'BINDING_QUARANTINED':
    case 'BINDING_REVOKED':
    case 'PROJECT_MISMATCH':
      return 'RESUME_FAILED';
    case 'EMPTY_ANSWER':
      return 'EMPTY_RESPONSE';
    case 'REMOTE_UNSUPPORTED':
    case 'AGENT_NOT_INSTALLED':
    case 'AGENT_NOT_AUTHENTICATED':
    case 'REMOTE_POLICY_VIOLATION':
    case 'MODEL_MISMATCH':
    case 'AGENT_MISMATCH':
      return 'MODEL_UNAVAILABLE';
    case 'CONCURRENT_SESSION_BUSY':
      return 'BUSY';
    case 'STALE_GENERATION':
      return 'STALE_GENERATION';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'TIMEOUT':
      return 'TIMED_OUT';
    case 'EXECUTION_FAILED':
      return 'INTERNAL_ERROR';
    default: {
      const _exhaustive: never = errorCode;
      return _exhaustive;
    }
  }
}

function asTelegramShareGrantPayload(value: unknown):
  | {
      readonly grantId: string;
      readonly catalogProjectId: string;
      readonly timelineProjectId: string;
      readonly sessionId: string;
      readonly alias: string;
      readonly approvedRoute: ApprovedModelRoute;
    }
  | undefined {
  const rec = asPlainObject(value);
  if (
    rec === undefined ||
    !hasOnlyAllowedKeys(rec, [
      'grantId',
      'catalogProjectId',
      'timelineProjectId',
      'sessionId',
      'alias',
      'approvedRoute',
    ]) ||
    !isSafeIdentifier(rec['grantId']) ||
    !isSafeIdentifier(rec['catalogProjectId']) ||
    !isSafeIdentifier(rec['timelineProjectId']) ||
    !isSafeIdentifier(rec['sessionId']) ||
    typeof rec['alias'] !== 'string'
  ) {
    return undefined;
  }
  const alias = rec['alias'].replace(/[\r\n\t\0]/g, ' ').trim();
  if (alias.length === 0 || alias.length > MAX_ALIAS_LENGTH) return undefined;
  const approvedRoute = parseApprovedModelRoute(rec['approvedRoute']);
  if (approvedRoute === undefined) return undefined;
  return {
    grantId: rec['grantId'],
    catalogProjectId: rec['catalogProjectId'],
    timelineProjectId: rec['timelineProjectId'],
    sessionId: rec['sessionId'],
    alias,
    approvedRoute,
  };
}

export type { WorkerStatus };
