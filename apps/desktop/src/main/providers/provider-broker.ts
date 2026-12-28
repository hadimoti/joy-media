/**
 * The provider broker (PLAN-v4 §6a, §6b, §6c). It is the only code that reads a provider key. The
 * renderer and the Worker name a profile; the broker loads it, applies the endpoint policy, checks
 * that the saved key is bound to that exact endpoint, sends one request and returns a reply that
 * never contains a credential, a base URL or a header.
 */
import { lookup } from 'node:dns/promises';
import type { JoyAgentAdapterKind } from '@joy-media/joy-agent-engine';
import {
  readDesktopAnthropicStream,
  readDesktopChatGptStream,
  readDesktopChatStreamWithContinuation,
  type ChatCompletionPrivateContinuation,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from '@joy-media/joy-agent-engine/desktop-stream';
import {
  type DirectProviderErrorCode,
  type DirectProviderProbeReport,
  type GenerationKind,
  type SecretStore,
  STRATA_DEFAULT_TIMEOUT_MS,
  evaluateEndpoint,
  findRegistryProvider,
  generationSupport,
  normalizeBaseUrl,
  USAGE_LIMIT_MESSAGE,
} from '@joy-media/provider-sdk';
import {
  parseChatModels,
  prepareChatCompletion,
  prepareChatModels,
} from './adapters/chat-completions.js';
import {
  anthropicReplyToChatCompletion,
  parseAnthropicModels,
  prepareAnthropicMessages,
  prepareAnthropicModels,
} from './adapters/anthropic-messages.js';
import { AdapterRequestError, type ModelEntry, type PreparedCall } from './adapters/types.js';
import { isRecord, parseCompletionBody, type CompletionBody } from './request-body.js';
import { isPrivateOrInternalHost } from '@joy-media/provider-sdk';
import { endpointBindingDigest } from '../../store/profile-binding.js';
import { callFingerprint, ContinuationState, historyDigests } from './continuation-state.js';
import {
  CredentialLeakError,
  createStreamingCredentialScreener,
  holdsCredential,
} from './credential-screen.js';
import {
  createChatGptCatalog,
  isUsableModelId,
  needsModelChoice,
  PLAN_LIMIT_CODES,
  prepareChatGptModels,
  prepareChatGptResponses,
  readChatGptModels,
  readChatGptStream,
} from './adapters/chatgpt-responses.js';
import {
  createChatGptTokenKeeper,
  decodeTokenRecord,
  encodeTokenRecord,
  type ChatGptTokenKeeper,
  type ChatGptTokenRecord,
} from '../oauth/chatgpt.js';
import {
  createXaiTokenKeeper,
  decodeXaiTokenRecord,
  encodeXaiTokenRecord,
  type XaiTokenKeeper,
  type XaiTokenRecord,
} from '../oauth/xai.js';
import {
  createKimiTokenKeeper,
  decodeKimiTokenRecord,
  encodeKimiTokenRecord,
  type KimiTokenKeeper,
  type KimiTokenRecord,
} from '../oauth/kimi.js';
import { OAuthFlowError } from '../oauth/errors.js';
import { prepareMiniMaxImage, readMiniMaxImage } from './generation/minimax-image.js';
import { replyFailure } from './generation/minimax-reply.js';
import { MINIMAX_GENERATION_SETTINGS } from './generation/minimax-settings.js';
import { MAX_GENERATED_IMAGE_RESPONSE_BYTES } from './generation/limits.js';
import {
  prepareVideoCancel,
  prepareVideoCreate,
  prepareVideoFile,
  prepareVideoQuery,
  readVideoCreate,
  readVideoFile,
  readVideoStatus,
  type VideoStatus,
} from './generation/minimax-video.js';
import {
  isSafePathId,
  promptProblem,
  type GenerationErrorCode,
  type GenerationOutcome,
  type GenerationRoute,
} from './generation/types.js';

export { endpointBindingDigest };

/**
 * Whether the saved binding confirms this public custom endpoint (S8). The binding ties the key to the profile, the origin
 * and the base path, so a changed endpoint has no confirmation until the key is entered for it again.
 */
export function publicEndpointConfirmed(profile: BrokerProfile): boolean {
  const verdict = evaluateEndpoint(profile.provider, profile.baseUrl, {
    consentToPublicEndpoint: true,
  });
  return (
    verdict.allowed &&
    verdict.kind === 'public' &&
    profile.bindingDigest === endpointBindingDigest(profile.id, verdict.origin, verdict.basePath)
  );
}

/** Largest request the broker sends, and largest reply it reads (PLAN-v4 §6b). */
/** The largest request the Worker route may send (PLAN-v4 §6b). */
export const MAX_WORKER_REQUEST_BYTES = 1024 * 1024;
/** The largest request the editor may send: the observation batch limit (MAX_MULTIMODAL_REQUEST_BYTES). */
export const MAX_AGENT_REQUEST_BYTES = 32 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Provider speech audio is read as a bounded WAV before it leaves the Desktop process. */
export const MAX_PROVIDER_SPEECH_WAV_BYTES = 32 * 1024 * 1024;
const COMPLETE_TIMEOUT_MS = 120_000;
/** Long enough for a local model that is still loading. */
const CONTROL_TIMEOUT_MS = 30_000;
/** The placeholder the editor sends for a keyless local model. It is never a real key. */
const NO_KEY_PLACEHOLDER = 'not-provided';
const BILLING_REQUIRED_MESSAGE = 'The provider account needs credit to complete this request.';

export type BrokerErrorCode =
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_DISABLED'
  | 'ENDPOINT_REFUSED'
  | 'BINDING_MISMATCH'
  | 'CREDENTIAL_UNAVAILABLE'
  | 'REQUEST_INVALID'
  | 'REQUEST_TOO_LARGE'
  | 'AUTH_FAILED'
  | 'BILLING_REQUIRED'
  | 'REDIRECT_REFUSED'
  | 'PROVIDER_HTTP_ERROR'
  | 'PROVIDER_INCOMPATIBLE'
  | 'RESPONSE_TOO_LARGE'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'CANCELLED'
  | 'SIGN_IN_REQUIRED'
  | 'PLAN_LIMIT_REACHED'
  | 'RATE_LIMITED'
  | 'RESPONSE_INCOMPLETE'
  | 'RESPONSE_INTERRUPTED'
  | 'MODEL_CHOICE_REQUIRED'
  | 'GENERATION_NOT_SUPPORTED'
  | 'GENERATION_NOT_ALLOWED'
  | 'GENERATION_QUOTA'
  | 'GENERATION_BAD_PROMPT'
  | 'GENERATION_REJECTED'
  | 'GENERATION_RESPONSE_INVALID';

export interface BrokerFailure {
  readonly ok: false;
  readonly code: BrokerErrorCode;
  readonly message: string;
}

export type BrokerResult<T> = { readonly ok: true; readonly data: T } | BrokerFailure;

export const OPENAI_COMPATIBLE_SPEECH_VOICES = [
  'alloy',
  'echo',
  'fable',
  'onyx',
  'nova',
  'shimmer',
] as const;
export type OpenAiCompatibleSpeechVoice = (typeof OPENAI_COMPATIBLE_SPEECH_VOICES)[number];

/** The non-secret part of a saved profile, as the broker reads it. */
export interface BrokerProfile {
  readonly id: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly secretHandleId: string;
  /** Digest of (profile id, origin, base path) taken at save time. Missing means never bound. */
  readonly bindingDigest?: string | undefined;
  /** The key version the binding was made for. A key written since then no longer matches. */
  readonly bindingSecretDigest?: string | undefined;
  /** Explicit opt-in allowing RFC1918 LAN IPv4 addresses for local bridge profiles (`strata`). */
  readonly allowExplicitLanBridge?: boolean | undefined;
  /** Optional model-advertised output token ceiling (used to raise `strata-local` up to 32,768). */
  readonly maxOutputTokens?: number | undefined;
  /** Optional default reasoning budget tokens for Strata requests. */
  readonly reasoningBudgetTokens?: number | undefined;
}

export interface ProviderBrokerStore {
  getProfile(id: string): BrokerProfile | undefined;
  isDisabledLegacy(id: string): boolean;
  markCredentialUnavailable(id: string): void;
  /** The version of the key stored under a handle (see secretVersionDigest in the store). */
  secretVersion(handleId: string): string;
  /**
   * Records the version of a key this build wrote itself, such as a refreshed ChatGPT token. When it is absent, a
   * refreshed token stops matching its binding, which fails closed until the sign-in is repeated.
   */
  rebindSecretVersion?(profileId: string, version: string): void;
}

/** An unsaved profile, sent once for a model list. The broker holds it in memory only. */
export interface ProviderDraft {
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  /** The owner has confirmed this public endpoint for this one call (S8). */
  readonly acknowledgedPublicEndpoint?: boolean | undefined;
  /** Explicit opt-in allowing RFC1918 LAN IPv4 addresses for `strata` draft model listings. */
  readonly allowExplicitLanBridge?: boolean | undefined;
}

export type ProviderFetch = (url: string, init: RequestInit) => Promise<Response>;

/** A picture or video request for a saved profile. The prompt is text; no key or URL is part of it. */
export interface GenerationRequest {
  readonly profileId: string;
  readonly prompt: string;
  /** The base URL the user saw. It must equal the saved profile's, as for chat. */
  readonly baseUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** A video task, named with the route that started it: the later calls must use the same route. */
export interface VideoTaskRequest {
  readonly profileId: string;
  readonly taskId: string;
  readonly route: GenerationRoute;
  readonly baseUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GeneratedImage {
  readonly base64: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** The model that made the picture, as the route named it. */
  readonly model: string;
  readonly route: GenerationRoute;
}

export interface StartedVideo {
  readonly taskId: string;
  readonly route: GenerationRoute;
}

export interface VideoTaskStatus {
  readonly status: VideoStatus;
  readonly fileId?: string | undefined;
  readonly downloadUrl?: string | undefined;
}

export interface ProviderBrokerDeps {
  readonly store: ProviderBrokerStore;
  readonly secrets: SecretStore;
  readonly fetch: ProviderFetch;
  /** Every address a host name resolves to. Injected so tests never touch DNS. */
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  /** Records the vetted addresses of a public endpoint host, so its connections are pinned to them (S8 item 4). */
  readonly pinPublicHost?: (hostname: string, addresses: readonly string[]) => void;
  /** Test hook: shorter timeouts. Production uses the defaults above. */
  readonly timeoutMs?: {
    readonly complete?: number;
    readonly control?: number;
    readonly strataComplete?: number;
    readonly strataIdle?: number;
  };
  /** Optional DPAPI fallback key reader for keyless-placeholder `strata` profiles (`localBridgesStore.getStrataApiKey()`). */
  readonly getStrataApiKeyFallback?: (() => Promise<string | undefined>) | undefined;
  /** Optional Main-process `local-only` privacy flag; blocks non-loopback endpoints when true. */
  readonly isLocalOnly?: (() => boolean) | undefined;
  /** The clock for ChatGPT token expiry. Production uses the system clock. */
  readonly now?: () => number;
}

export interface ProviderBroker {
  /** One chat request. The reply is the Chat Completions JSON text the engine already parses. */
  complete(request: {
    readonly profileId: string;
    readonly body: unknown;
    /** The model the session chose. The profile's own model is used when this is absent. */
    readonly modelId?: string;
    /** The base URL the user saw. It must equal the saved profile's, or the call is refused. */
    readonly baseUrl?: string;
    /** The largest request this call may send. The Worker route passes its own, smaller limit. */
    readonly maxRequestBytes?: number;
    /** Ends the provider call when the caller has gone, so a request nobody reads is not paid for. */
    readonly signal?: AbortSignal | undefined;
    readonly stream?: BrokerCompletionStream;
    /** Separates capability probes from real agent turns (6A-04). Defaults to `'turn'`. */
    readonly purpose?: 'turn' | 'probe';
    /** Main-owned attempt generation fence re-checked before publication, usage, and continuation admission (6A-06). */
    readonly isCurrentAttempt?: () => boolean;
    /** Independent billing reconciliation observer that stays separate from UI publication and edit receipts (6A-06). */
    readonly onBillingReconciled?: (record: {
      readonly accuracy: 'measured' | 'unknown';
      readonly inputTokens?: number | undefined;
      readonly outputTokens?: number | undefined;
      readonly totalTokens?: number | undefined;
      readonly retiredBeforePublish: boolean;
    }) => void;
  }): Promise<BrokerResult<{ readonly text: string }>>;
  /** One OpenAI-compatible TTS request. The saved profile supplies the model, endpoint and credential. */
  synthesizeSpeech(request: {
    readonly profileId: string;
    readonly text: string;
    readonly voice: OpenAiCompatibleSpeechVoice;
    readonly signal?: AbortSignal | undefined;
  }): Promise<BrokerResult<{ readonly audio: Uint8Array }>>;
  /** The redacted connectivity probe the settings dialog shows. Never throws. */
  probe(profileId: string): Promise<DirectProviderProbeReport>;
  listModels(
    source: { readonly profileId: string } | { readonly draft: ProviderDraft },
  ): Promise<BrokerResult<readonly ModelEntry[]>>;
  /** One picture. The current MiniMax route is tried first; the legacy route only when the current one is missing. */
  generateImage(request: GenerationRequest): Promise<BrokerResult<GeneratedImage>>;
  /** Starts a video task and returns the route that took it. */
  startVideo(request: GenerationRequest): Promise<BrokerResult<StartedVideo>>;
  /** The status of a video task, on the route that started it. */
  videoStatus(request: VideoTaskRequest): Promise<BrokerResult<VideoTaskStatus>>;
  /**
   * Cancels a queued video task. The legacy route has no cancel call, so it reports `cancelled: false` and sends nothing.
   */
  cancelVideo(
    request: VideoTaskRequest,
  ): Promise<BrokerResult<{ readonly cancelled: boolean; readonly message?: string | undefined }>>;
  /**
   * The download link of a finished video file. The link is valid for one hour and sits on a host outside the registry, so
   * the caller fetches it only through a vetted host; this build never does.
   */
  videoFileLink(request: {
    readonly profileId: string;
    readonly fileId: string;
    readonly baseUrl?: string | undefined;
  }): Promise<BrokerResult<{ readonly downloadUrl: string }>>;
  /** Explicitly invalidates private in-memory continuation for a replaced/revoked account (`6A-07`). */
  invalidateAccountContinuation?(profileId: string): number;
  /** Resets in-memory continuation state on restart (`6A-07`). */
  resetContinuationOnRestart?(): void;
  /** Bounded in-memory telemetry for continuation state without exposing private payloads (`6A-07`). */
  continuationStats?(): ReturnType<ContinuationState['stats']>;
}

export interface BrokerCompletionStream {
  readonly identity: JoyCodeStreamIdentity;
  readonly accept: (capability: 'buffered' | 'streaming') => void;
  readonly part: (event: Extract<JoyCodeStreamEvent, { type: 'part' }>) => void;
  readonly usage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void;
}

/** A generation reply as the transport returns it: its status and its text, whatever the status. */
interface GenerationReply {
  readonly status: number;
  readonly text: string;
}

interface Endpoint {
  /** The saved profile this call is for; empty for an unsaved draft. Keys the provider state of a tool call. */
  readonly profileId: string;
  readonly api: 'chat-completions' | 'anthropic-messages' | 'chatgpt-responses';
  readonly adapterKind: JoyAgentAdapterKind;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string | undefined;
  /** For ChatGPT: the account, and the secret handle its token is stored under. */
  readonly chatGpt?: { readonly accountId: string; readonly handleId: string };
  /** Secrets a reply must never carry besides the key, including OAuth refresh and replaced access tokens. */
  readonly screened?: readonly string[];
  /** Account/credential generation scope for ContinuationState invalidation on account or key switches (6A-08). */
  readonly credentialGeneration?: string;
  /** Optional model-advertised output token cap (`strata-local` scales up to 32,768). */
  readonly maxOutputTokens?: number | undefined;
  /** Optional Strata reasoning budget tokens. */
  readonly reasoningBudgetTokens?: number | undefined;
}

/** Thrown inside the broker, turned into a BrokerFailure at each public method. */
class BrokerError extends Error {
  constructor(
    readonly code: BrokerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function createProviderBroker(deps: ProviderBrokerDeps): ProviderBroker {
  const resolveHost = deps.resolveHost ?? defaultResolveHost;
  const completeMs = deps.timeoutMs?.complete ?? COMPLETE_TIMEOUT_MS;
  const strataCompleteMs =
    deps.timeoutMs?.strataComplete ?? deps.timeoutMs?.complete ?? STRATA_DEFAULT_TIMEOUT_MS;
  const strataIdleMs = deps.timeoutMs?.strataIdle ?? strataCompleteMs;
  const controlMs = deps.timeoutMs?.control ?? CONTROL_TIMEOUT_MS;
  const nowMs = deps.now ?? Date.now;
  // The provider state each tool call of a reply carries back. Kept here, never sent on in a reply.
  const continuation = new ContinuationState(nowMs);
  // A ChatGPT record is refreshed here, only just before a request. The refreshed record is written in one call, and
  // the binding is then recorded against that write (PLAN-v4 §6d).
  const tokens: ChatGptTokenKeeper = createChatGptTokenKeeper({
    fetch: deps.fetch,
    now: nowMs,
    save: async (profileId, handleId, record) => {
      const profile = deps.store.getProfile(profileId);
      if (profile === undefined) {
        throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
      }
      // A sign-in that replaced the key while this refresh ran owns the profile now, so the refreshed record is dropped.
      if (profile.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The ChatGPT sign-in changed during this request. Send it again.',
        );
      }
      await deps.secrets.set(handleId, encodeTokenRecord(record));
      // The write settled after an await, and a later sign-in may have taken the profile meanwhile. Then this request
      // fails, and nothing is rebound to the version of a key the profile no longer names.
      if (deps.store.getProfile(profileId)?.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The ChatGPT sign-in changed during this request. Send it again.',
        );
      }
      deps.store.rebindSecretVersion?.(profileId, deps.store.secretVersion(handleId));
    },
  });
  // An xAI OAuth record is used only for xAI profiles; a plain xAI key remains a normal API key.
  const xaiTokens: XaiTokenKeeper = createXaiTokenKeeper({
    fetch: deps.fetch,
    now: nowMs,
    save: async (profileId, handleId, record) => {
      const profile = deps.store.getProfile(profileId);
      if (profile === undefined) {
        throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
      }
      if (profile.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The xAI sign-in changed during this request. Send it again.',
        );
      }
      await deps.secrets.set(handleId, encodeXaiTokenRecord(record));
      if (deps.store.getProfile(profileId)?.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The xAI sign-in changed during this request. Send it again.',
        );
      }
      deps.store.rebindSecretVersion?.(profileId, deps.store.secretVersion(handleId));
    },
  });
  // A Kimi Code OAuth record is used only for Kimi Code profiles; Moonshot Platform API keys remain plain strings.
  const kimiTokens: KimiTokenKeeper = createKimiTokenKeeper({
    fetch: deps.fetch,
    now: nowMs,
    save: async (profileId, handleId, record) => {
      const profile = deps.store.getProfile(profileId);
      if (profile === undefined) {
        throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
      }
      if (profile.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The Kimi sign-in changed during this request. Send it again.',
        );
      }
      await deps.secrets.set(handleId, encodeKimiTokenRecord(record));
      if (deps.store.getProfile(profileId)?.secretHandleId !== handleId) {
        throw new BrokerError(
          'CREDENTIAL_UNAVAILABLE',
          'The Kimi sign-in changed during this request. Send it again.',
        );
      }
      deps.store.rebindSecretVersion?.(profileId, deps.store.secretVersion(handleId));
    },
  });
  const chatGptCatalog = createChatGptCatalog();

  /**
   * The endpoint of a generation call. The kind must be offered before any token is refreshed or any request is made, so
   * a ChatGPT sign-in is refused without a network call.
   */
  async function generationEndpoint(
    profileId: string,
    kind: GenerationKind,
    baseUrl: string | undefined,
  ): Promise<Endpoint> {
    const profile = deps.store.getProfile(profileId);
    if (profile === undefined)
      throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
    const support = generationSupport(profile.provider, kind);
    if (!support.supported) throw new BrokerError('GENERATION_NOT_SUPPORTED', support.reason);
    return resolveProfile(profileId, baseUrl);
  }

  /** One generation request through the chat transport: the same pins and redirect rule, and a reply that holds the key is refused. */
  async function generationReply(
    endpoint: Endpoint,
    call: PreparedCall,
    signal: AbortSignal | undefined,
    maxResponseBytes = MAX_RESPONSE_BYTES,
  ): Promise<GenerationReply> {
    const reply = await sendGeneration(
      deps.fetch,
      call,
      completeMs,
      screenedOf(endpoint),
      signal,
      maxResponseBytes,
    );
    assertNoCredential(reply.text, endpoint);
    return reply;
  }

  /** Never switch to a different model after a failed generation request. */
  async function onRoute(
    endpoint: Endpoint,
    prepare: (route: GenerationRoute) => PreparedCall,
    signal: AbortSignal | undefined,
    maxResponseBytes = MAX_RESPONSE_BYTES,
  ): Promise<{ readonly route: GenerationRoute; readonly text: string }> {
    const first = await generationReply(endpoint, prepare('current'), signal, maxResponseBytes);
    return { route: 'current', text: checkedText(first) };
  }

  /**
   * The record to send with, refreshed first when it is close to expiry. A record that cannot be read means the
   * sign-in must be repeated.
   */
  async function chatGptRecord(
    profileId: string,
    handleId: string,
    stored: string | null,
  ): Promise<ChatGptTokenRecord> {
    const record = stored === null ? undefined : decodeTokenRecord(stored);
    if (record === undefined) {
      deps.store.markCredentialUnavailable(profileId);
      throw new BrokerError('SIGN_IN_REQUIRED', 'Sign in with ChatGPT again.');
    }
    try {
      return await tokens.current(profileId, handleId, record);
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      if (error instanceof OAuthFlowError && error.code === 'SIGN_IN_REQUIRED') {
        deps.store.markCredentialUnavailable(profileId);
        throw new BrokerError('SIGN_IN_REQUIRED', 'ChatGPT needs a new sign-in.');
      }
      if (error instanceof OAuthFlowError) {
        throw new BrokerError('PROVIDER_HTTP_ERROR', error.message);
      }
      // The refreshed record could not be saved. The old refresh token may already be spent, so the person signs in
      // again rather than retrying with a record that may no longer work (PLAN-v4 §6d).
      deps.store.markCredentialUnavailable(profileId);
      throw new BrokerError(
        'SIGN_IN_REQUIRED',
        'The new ChatGPT sign-in could not be saved. Sign in with ChatGPT again.',
      );
    }
  }

  /** Refreshes an xAI token record near expiry and refuses a record it cannot save atomically. */
  async function xaiRecord(
    profileId: string,
    handleId: string,
    record: XaiTokenRecord,
  ): Promise<XaiTokenRecord> {
    try {
      return await xaiTokens.current(profileId, handleId, record);
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      if (error instanceof OAuthFlowError && error.code === 'SIGN_IN_REQUIRED') {
        deps.store.markCredentialUnavailable(profileId);
        throw new BrokerError('SIGN_IN_REQUIRED', 'xAI needs a new sign-in.');
      }
      if (error instanceof OAuthFlowError) {
        throw new BrokerError('PROVIDER_HTTP_ERROR', error.message);
      }
      deps.store.markCredentialUnavailable(profileId);
      throw new BrokerError(
        'SIGN_IN_REQUIRED',
        'The xAI sign-in could not be saved. Sign in again.',
      );
    }
  }

  /** Refreshes a Kimi token record near expiry and refuses a record it cannot save atomically. */
  async function kimiRecord(
    profileId: string,
    handleId: string,
    record: KimiTokenRecord,
  ): Promise<KimiTokenRecord> {
    try {
      return await kimiTokens.current(profileId, handleId, record);
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      if (error instanceof OAuthFlowError && error.code === 'SIGN_IN_REQUIRED') {
        deps.store.markCredentialUnavailable(profileId);
        throw new BrokerError('SIGN_IN_REQUIRED', 'Kimi needs a new sign-in.');
      }
      if (error instanceof OAuthFlowError) {
        throw new BrokerError('PROVIDER_HTTP_ERROR', error.message);
      }
      deps.store.markCredentialUnavailable(profileId);
      throw new BrokerError(
        'SIGN_IN_REQUIRED',
        'The Kimi sign-in could not be saved. Sign in again.',
      );
    }
  }

  const isChatGptProfile = (profileId: string): boolean =>
    findRegistryProvider(deps.store.getProfile(profileId)?.provider ?? '')?.api ===
    'chatgpt-responses';

  /** A saved ChatGPT model that the account no longer lists is refused, so the person chooses again (PLAN-v4 §6d). */
  async function assertChatGptModelListed(endpoint: Endpoint): Promise<void> {
    if (endpoint.chatGpt === undefined) return;
    const accessToken = requireKey(endpoint);
    const models = await chatGptCatalog.list(endpoint.chatGpt.accountId, () =>
      send(
        deps.fetch,
        prepareChatGptModels({ accessToken }),
        controlMs,
        screenedOf(endpoint),
        undefined,
        true,
      ).then((text) => chatGptModelsOf(text, endpoint)),
    );
    if (needsModelChoice(models, endpoint.modelId)) {
      throw new BrokerError(
        'MODEL_CHOICE_REQUIRED',
        'The saved ChatGPT model is no longer listed for this account. Choose another model.',
      );
    }
  }

  async function resolveProfile(
    profileId: string,
    expectedBaseUrl?: string,
    signal?: AbortSignal,
  ): Promise<Endpoint> {
    const profile = deps.store.getProfile(profileId);
    if (profile === undefined)
      throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
    if (
      expectedBaseUrl !== undefined &&
      normalizeBaseUrl(expectedBaseUrl) !== normalizeBaseUrl(profile.baseUrl)
    ) {
      throw new BrokerError(
        'ENDPOINT_REFUSED',
        'The base URL no longer matches the saved profile.',
      );
    }
    if (deps.store.isDisabledLegacy(profileId)) {
      throw new BrokerError(
        'PROFILE_DISABLED',
        'This profile is a v1.0.x provider that v1.1.1 no longer offers',
      );
    }
    const verdict = evaluateEndpoint(profile.provider, profile.baseUrl, {
      consentToPublicEndpoint: publicEndpointConfirmed(profile),
      allowExplicitLanBridge: profile.allowExplicitLanBridge === true,
    });
    if (!verdict.allowed) throw new BrokerError('ENDPOINT_REFUSED', verdict.reason);
    if (deps.isLocalOnly?.() === true && verdict.kind !== 'loopback') {
      throw new BrokerError(
        'ENDPOINT_REFUSED',
        'Local-only privacy mode is enabled; only loopback endpoints are permitted.',
      );
    }
    const expected = endpointBindingDigest(profile.id, verdict.origin, verdict.basePath);
    if (profile.bindingDigest !== expected) {
      throw new BrokerError('BINDING_MISMATCH', 'Enter the key again to confirm this connection.');
    }
    // The key must be the one confirmed for this endpoint. A key written since, by any build, has a
    // new version and is refused until it is entered again (PLAN-v4 §6c item 6).
    if (profile.bindingSecretDigest !== deps.store.secretVersion(profile.secretHandleId)) {
      throw new BrokerError(
        'BINDING_MISMATCH',
        'The saved key changed after it was confirmed for this connection. Enter it again.',
      );
    }
    const hostname = new URL(profile.baseUrl).hostname;
    if (verdict.kind === 'loopback') await assertLoopbackHost(hostname, resolveHost);
    if (verdict.kind === 'public') {
      // The check runs whether or not a pin hook is given: the arguments of an optional call are not evaluated (S8).
      const addresses = await assertPublicHost(hostname, resolveHost);
      deps.pinPublicHost?.(hostname, addresses);
    }
    signal?.throwIfAborted();

    let stored: string | null;
    try {
      stored = await deps.secrets.get(profile.secretHandleId);
    } catch {
      deps.store.markCredentialUnavailable(profileId);
      throw new BrokerError(
        'CREDENTIAL_UNAVAILABLE',
        'The saved key could not be read. Enter it again.',
      );
    }
    signal?.throwIfAborted();
    if (findRegistryProvider(profile.provider)?.api === 'chatgpt-responses') {
      const record = await chatGptRecord(profile.id, profile.secretHandleId, stored);
      return {
        ...makeEndpoint(
          profile.id,
          profile.provider,
          profile.baseUrl,
          profile.modelId,
          record.accessToken,
          verdict.kind,
        ),
        chatGpt: { accountId: record.accountId, handleId: profile.secretHandleId },
        screened: [record.refreshToken],
        credentialGeneration: `${profile.secretHandleId}:${record.accountId}`,
      };
    }
    if (profile.provider === 'xai' && stored !== null) {
      const savedRecord = decodeXaiTokenRecord(stored);
      if (savedRecord !== undefined) {
        const record = await xaiRecord(profile.id, profile.secretHandleId, savedRecord);
        return {
          ...makeEndpoint(
            profile.id,
            profile.provider,
            profile.baseUrl,
            profile.modelId,
            record.accessToken,
            verdict.kind,
          ),
          screened: [
            savedRecord.accessToken,
            savedRecord.refreshToken,
            record.accessToken,
            record.refreshToken,
          ],
          credentialGeneration: profile.secretHandleId,
        };
      }
    }
    if (profile.provider === 'kimi' && stored !== null) {
      const savedRecord = decodeKimiTokenRecord(stored);
      if (savedRecord !== undefined) {
        const record = await kimiRecord(profile.id, profile.secretHandleId, savedRecord);
        return {
          ...makeEndpoint(
            profile.id,
            profile.provider,
            profile.baseUrl,
            profile.modelId,
            record.accessToken,
            verdict.kind,
          ),
          screened: [
            savedRecord.accessToken,
            savedRecord.refreshToken,
            record.accessToken,
            record.refreshToken,
          ],
          credentialGeneration: profile.secretHandleId,
        };
      }
    }
    let apiKey = usableKey(stored, profile.provider);
    if (
      apiKey === undefined &&
      profile.provider === 'strata' &&
      deps.getStrataApiKeyFallback !== undefined
    ) {
      const fallback = await deps.getStrataApiKeyFallback();
      apiKey = usableKey(fallback, profile.provider);
    }
    if (apiKey === undefined && verdict.kind === 'registry') {
      throw new BrokerError('CREDENTIAL_UNAVAILABLE', 'The provider key is no longer available');
    }
    return {
      ...makeEndpoint(
        profile.id,
        profile.provider,
        profile.baseUrl,
        profile.modelId,
        apiKey,
        verdict.kind,
      ),
      credentialGeneration: `${profile.secretHandleId}:${profile.bindingSecretDigest ?? ''}`,
      ...(profile.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: profile.maxOutputTokens }),
      ...(profile.reasoningBudgetTokens === undefined
        ? {}
        : { reasoningBudgetTokens: profile.reasoningBudgetTokens }),
    };
  }

  async function resolveDraft(draft: ProviderDraft): Promise<Endpoint> {
    const verdict = evaluateEndpoint(draft.provider, draft.baseUrl, {
      consentToPublicEndpoint: draft.acknowledgedPublicEndpoint === true,
      allowExplicitLanBridge: draft.allowExplicitLanBridge === true,
    });
    if (!verdict.allowed) throw new BrokerError('ENDPOINT_REFUSED', verdict.reason);
    if (deps.isLocalOnly?.() === true && verdict.kind !== 'loopback') {
      throw new BrokerError(
        'ENDPOINT_REFUSED',
        'Local-only privacy mode is enabled; only loopback endpoints are permitted.',
      );
    }
    const hostname = new URL(draft.baseUrl).hostname;
    if (verdict.kind === 'loopback') await assertLoopbackHost(hostname, resolveHost);
    if (verdict.kind === 'public') {
      const addresses = await assertPublicHost(hostname, resolveHost);
      deps.pinPublicHost?.(hostname, addresses);
    }
    return makeEndpoint(
      '',
      draft.provider,
      draft.baseUrl,
      '',
      usableKey(draft.apiKey, draft.provider),
      verdict.kind,
    );
  }

  async function run(
    endpoint: Endpoint,
    body: CompletionBody,
    timeoutMs: number,
    maxBytes: number,
    signal?: AbortSignal,
    stream?: BrokerCompletionStream,
    purpose: 'turn' | 'probe' = 'turn',
    isCurrentAttempt?: () => boolean,
    onBillingReconciled?: (record: {
      readonly accuracy: 'measured' | 'unknown';
      readonly inputTokens?: number | undefined;
      readonly outputTokens?: number | undefined;
      readonly totalTokens?: number | undefined;
      readonly retiredBeforePublish: boolean;
    }) => void,
  ): Promise<string> {
    const attemptStillCurrent = (): boolean =>
      signal?.aborted !== true && (isCurrentAttempt === undefined || isCurrentAttempt());
    const assertAttemptCurrent = (): void => {
      if (!attemptStillCurrent()) throw cancelledRequest();
    };
    assertAttemptCurrent();
    const history = historyDigests(body.messages);
    const requestStream = stream !== undefined;
    const call = prepareCompletion(
      endpoint,
      body,
      continuation,
      history,
      maxBytes,
      requestStream,
      purpose,
    );
    // The state a call carries back is part of the body, so the limit holds for the body that is sent.
    if (Buffer.byteLength(call.body ?? '') > maxBytes) throw requestTooLarge(maxBytes);
    let streamedUsage: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;
    let streamedNormalized = false;
    let streamedChatContinuation: ChatCompletionPrivateContinuation | undefined;
    let streamedAnthropicBlocks: readonly Record<string, unknown>[] | undefined;
    const requested = requestedToolNames(body);
    const reply = assertNoCredential(
      await send(
        deps.fetch,
        call,
        timeoutMs,
        screenedOf(endpoint),
        signal,
        endpoint.api === 'chatgpt-responses',
        stream === undefined
          ? undefined
          : async (response, responseSignal, resetIdle) => {
              const mime = response.headers
                .get('content-type')
                ?.split(';')[0]
                ?.trim()
                .toLowerCase();
              if (mime !== 'text/event-stream') {
                stream.accept('buffered');
                return readBounded(response, MAX_RESPONSE_BYTES);
              }
              if (response.body === null) return notUnderstood();
              const streamBody =
                endpoint.provider === 'strata' && resetIdle !== undefined
                  ? withStreamActivity(response.body, resetIdle)
                  : response.body;
              const screener = createStreamingCredentialScreener(screenedOf(endpoint));
              const publishEvent = (
                event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>,
              ): void => {
                if (responseSignal.aborted || !attemptStillCurrent()) return;
                if (event.type === 'accepted') stream.accept(event.capability);
                else stream.part(event);
              };
              const onUsage = (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>): void => {
                streamedUsage = event;
              };
              try {
                if (endpoint.api === 'anthropic-messages') {
                  const anthropicResult = await readDesktopAnthropicStream(
                    response.body,
                    stream.identity,
                    endpoint.modelId,
                    requested,
                    responseSignal,
                    publishEvent,
                    onUsage,
                    screener,
                  );
                  streamedNormalized = true;
                  streamedAnthropicBlocks = anthropicResult.anthropicBlocks;
                  return anthropicResult.text;
                }
                if (endpoint.api === 'chatgpt-responses') {
                  const chatGptResult = await readDesktopChatGptStream(
                    response.body,
                    stream.identity,
                    requested,
                    responseSignal,
                    publishEvent,
                    onUsage,
                    screener,
                  );
                  switch (chatGptResult.kind) {
                    case 'completed':
                      streamedNormalized = true;
                      return chatGptResult.text;
                    case 'plan-limit':
                      throw new BrokerError('PLAN_LIMIT_REACHED', PLAN_LIMIT_MESSAGE);
                    case 'incomplete':
                      throw new BrokerError(
                        'RESPONSE_INCOMPLETE',
                        'The ChatGPT reply stopped before it finished.',
                      );
                    case 'interrupted':
                      throw new BrokerError(
                        'RESPONSE_INTERRUPTED',
                        'The ChatGPT reply was cut off before it finished.',
                      );
                    case 'failed':
                      throw new BrokerError(
                        'PROVIDER_HTTP_ERROR',
                        `ChatGPT reported an error (${chatGptResult.code}).`,
                      );
                  }
                }
                const chatResult = await readDesktopChatStreamWithContinuation(
                  streamBody,
                  stream.identity,
                  requested,
                  responseSignal,
                  publishEvent,
                  onUsage,
                  screener,
                );
                streamedNormalized = true;
                streamedChatContinuation = chatResult.continuation;
                return chatResult.text;
              } catch (error) {
                if (responseSignal.aborted) throw error;
                if (error instanceof BrokerError) throw error;
                if (error instanceof CredentialLeakError) {
                  throw new BrokerError(
                    'PROVIDER_INCOMPATIBLE',
                    'The provider reply was refused: it contained a credential.',
                  );
                }
                if (error instanceof Error && error.message === 'ANTHROPIC_PAUSE_TURN') {
                  throw new BrokerError(
                    'PROVIDER_INCOMPATIBLE',
                    'The model paused its turn. This build cannot continue it.',
                  );
                }
                if (
                  error instanceof Error &&
                  (error.message === 'ANTHROPIC_REFUSAL' || error.message === 'CHATGPT_REFUSAL')
                ) {
                  throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The model refused this request.');
                }
                return notUnderstood();
              }
            },
        endpoint.provider === 'strata' ? strataIdleMs : undefined,
      ),
      endpoint,
    );
    const normalized = streamedNormalized
      ? completionEnvelope(reply, requested)
      : completionText(reply, endpoint, requested);
    const text = checkedReply(normalized, endpoint);
    const reconciledUsage =
      streamedUsage !== undefined
        ? streamedUsage.accuracy === 'unknown'
          ? { accuracy: 'unknown' as const }
          : {
              accuracy: 'measured' as const,
              inputTokens: streamedUsage.inputTokens,
              outputTokens: streamedUsage.outputTokens,
              totalTokens: streamedUsage.totalTokens,
            }
        : (() => {
            const measured = completionUsage(parseObject(text)?.usage);
            return measured !== undefined
              ? {
                  accuracy: 'measured' as const,
                  inputTokens: measured.prompt_tokens,
                  outputTokens: measured.completion_tokens,
                  totalTokens: measured.total_tokens,
                }
              : { accuracy: 'unknown' as const };
          })();
    const retiredBeforePublish = !attemptStillCurrent();
    // Final billing reconciliation stays independent even when a late provider response lands after cancellation (6A-06).
    onBillingReconciled?.({ ...reconciledUsage, retiredBeforePublish });
    // Fence UI usage attribution, reply publication, and continuation admission strictly to the current attempt generation.
    assertAttemptCurrent();
    if (stream !== undefined) {
      if (streamedUsage !== undefined) {
        stream.usage?.(streamedUsage);
      } else {
        stream.usage?.(
          reconciledUsage.accuracy === 'measured'
            ? {
                ...stream.identity,
                version: 1,
                seq: 0,
                type: 'usage',
                accuracy: 'measured',
                ...(reconciledUsage.inputTokens === undefined
                  ? {}
                  : { inputTokens: reconciledUsage.inputTokens }),
                ...(reconciledUsage.outputTokens === undefined
                  ? {}
                  : { outputTokens: reconciledUsage.outputTokens }),
                ...(reconciledUsage.totalTokens === undefined
                  ? {}
                  : { totalTokens: reconciledUsage.totalTokens }),
              }
            : {
                ...stream.identity,
                version: 1,
                seq: 0,
                type: 'usage',
                accuracy: 'unknown',
              },
        );
      }
    }
    // Re-check immediately before rememberContinuation so retired/stale attempts leave zero continuation state behind (6A-06).
    assertAttemptCurrent();
    if (streamedAnthropicBlocks !== undefined) {
      rememberAnthropicBlocks(
        continuation,
        endpoint,
        history.at(-1) ?? '',
        streamedAnthropicBlocks,
      );
    } else if (streamedChatContinuation !== undefined) {
      rememberStreamedChatContinuation(
        continuation,
        endpoint,
        history.at(-1) ?? '',
        text,
        streamedChatContinuation,
      );
    } else {
      rememberContinuation(continuation, endpoint, history.at(-1) ?? '', reply);
    }
    return text;
  }

  return {
    async complete(request) {
      try {
        request.signal?.throwIfAborted();
        const parsed = parseCompletionBody(request.body);
        if (!parsed.ok) throw new BrokerError('REQUEST_INVALID', parsed.message);
        const limit = request.maxRequestBytes ?? MAX_AGENT_REQUEST_BYTES;
        if (Buffer.byteLength(JSON.stringify(parsed.body)) > limit) throw requestTooLarge(limit);
        // A field the ChatGPT sign-in never sends is refused before any token is refreshed or request is made (PLAN-v4 §6d).
        if (
          isChatGptProfile(request.profileId) &&
          isRecord(request.body) &&
          'programmatic_tool_calling' in request.body
        ) {
          throw new BrokerError(
            'REQUEST_INVALID',
            'This request cannot be sent with ChatGPT sign-in.',
          );
        }
        const resolved = await resolveProfile(request.profileId, request.baseUrl, request.signal);
        request.signal?.throwIfAborted();
        const endpoint =
          request.modelId === undefined
            ? resolved
            : { ...resolved, modelId: safeModelId(request.modelId) };
        await assertChatGptModelListed(endpoint);
        const effectiveTimeoutMs = endpoint.provider === 'strata' ? strataCompleteMs : completeMs;
        const text = await run(
          endpoint,
          parsed.body,
          effectiveTimeoutMs,
          limit,
          request.signal,
          request.stream,
          request.purpose ?? 'turn',
          request.isCurrentAttempt,
          request.onBillingReconciled,
        );
        if (request.signal?.aborted || request.isCurrentAttempt?.() === false) {
          return failureOf(cancelledRequest());
        }
        return { ok: true, data: { text } };
      } catch (error) {
        if (request.signal?.aborted || request.isCurrentAttempt?.() === false) {
          return failureOf(cancelledRequest());
        }
        return failureOf(error);
      }
    },

    async synthesizeSpeech(request) {
      try {
        const requestText = checkedSpeechText(request.text);
        if (!isOpenAiCompatibleSpeechVoice(request.voice)) {
          throw new BrokerError('REQUEST_INVALID', 'Choose a supported stock speech voice.');
        }
        const savedProfile = deps.store.getProfile(request.profileId);
        if (savedProfile === undefined) {
          throw new BrokerError('PROFILE_NOT_FOUND', 'Unknown provider profile');
        }
        if (savedProfile.provider !== 'openai-compatible') {
          throw new BrokerError(
            'REQUEST_INVALID',
            'Choose a saved OpenAI-compatible profile for speech generation.',
          );
        }
        const endpoint = await resolveProfile(request.profileId);
        if (endpoint.provider !== 'openai-compatible') {
          throw new BrokerError(
            'REQUEST_INVALID',
            'Choose a saved OpenAI-compatible profile for speech generation.',
          );
        }
        const model = safeModelId(endpoint.modelId);
        const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/audio/speech`;
        const body = JSON.stringify({
          model,
          input: requestText,
          voice: request.voice,
          response_format: 'wav',
        });
        if (Buffer.byteLength(body, 'utf8') > 20 * 1024) {
          throw new BrokerError('REQUEST_TOO_LARGE', 'The speech request is too large.');
        }
        const call: PreparedCall = {
          method: 'POST',
          url,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'audio/wav',
            ...(endpoint.apiKey === undefined
              ? {}
              : { Authorization: `Bearer ${endpoint.apiKey}` }),
          },
          body,
        };
        const audio = await exchange(
          deps.fetch,
          call,
          completeMs,
          screenedOf(endpoint),
          request.signal,
          async (response) => {
            if (response.status === 401 || response.status === 403) {
              throw new BrokerError(
                'AUTH_FAILED',
                `The provider rejected the credentials (HTTP ${response.status}).`,
              );
            }
            if (response.status === 402) {
              throw new BrokerError('BILLING_REQUIRED', BILLING_REQUIRED_MESSAGE);
            }
            if (response.status === 429) {
              throw new BrokerError('RATE_LIMITED', USAGE_LIMIT_MESSAGE);
            }
            if (!response.ok) {
              throw new BrokerError(
                'PROVIDER_HTTP_ERROR',
                `The provider returned HTTP ${response.status}.`,
              );
            }
            const mimeType = ((response.headers.get('content-type') ?? '').split(';')[0] ?? '')
              .trim()
              .toLowerCase();
            if (!['audio/wav', 'audio/x-wav', 'audio/wave'].includes(mimeType)) {
              throw new BrokerError(
                'PROVIDER_INCOMPATIBLE',
                'The provider did not return WAV audio.',
              );
            }
            const bytes = await readBoundedBytes(response, MAX_PROVIDER_SPEECH_WAV_BYTES);
            if (!isPcmWav(bytes)) {
              throw new BrokerError(
                'PROVIDER_INCOMPATIBLE',
                'The provider reply is not a valid PCM WAV file.',
              );
            }
            return bytes;
          },
        );
        return { ok: true, data: { audio } };
      } catch (error) {
        return failureOf(error);
      }
    },

    async probe(profileId) {
      const modelId = deps.store.getProfile(profileId)?.modelId ?? '';
      try {
        const endpoint = await resolveProfile(profileId);
        await run(
          endpoint,
          { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 },
          controlMs,
          MAX_AGENT_REQUEST_BYTES,
          undefined,
          undefined,
          'probe',
        );
        return { ok: true, modelId };
      } catch (error) {
        const failure = failureOf(error);
        return {
          ok: false,
          modelId,
          errorCode: probeErrorCode(failure.code),
          message: failure.message,
        };
      }
    },

    async listModels(source) {
      try {
        const endpoint =
          'draft' in source
            ? await resolveDraft(source.draft)
            : await resolveProfile(source.profileId);
        if (endpoint.api === 'chatgpt-responses') {
          // A reload drops the cached list, so the list just read is the one the next request checks against.
          const chatGpt = endpoint.chatGpt;
          if (chatGpt === undefined) {
            throw new BrokerError('REQUEST_INVALID', 'Sign in with ChatGPT to list its models.');
          }
          chatGptCatalog.forget(chatGpt.accountId);
          const listed = await chatGptCatalog.list(chatGpt.accountId, () =>
            send(
              deps.fetch,
              prepareChatGptModels({ accessToken: requireKey(endpoint) }),
              controlMs,
              screenedOf(endpoint),
              undefined,
              true,
            ).then((text) => chatGptModelsOf(text, endpoint)),
          );
          return { ok: true, data: listed };
        }
        const call =
          endpoint.api === 'anthropic-messages'
            ? prepareAnthropicModels({ baseUrl: endpoint.baseUrl, apiKey: requireKey(endpoint) })
            : prepareChatModels({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey });
        const reply = assertNoCredential(
          await send(deps.fetch, call, controlMs, screenedOf(endpoint)),
          endpoint,
        );
        let models: readonly ModelEntry[];
        try {
          models =
            endpoint.api === 'anthropic-messages'
              ? parseAnthropicModels(reply)
              : parseChatModels(reply);
        } catch {
          throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The model list was not understood.');
        }
        return { ok: true, data: models };
      } catch (error) {
        return failureOf(error);
      }
    },

    async generateImage(request) {
      try {
        const endpoint = await generationEndpoint(request.profileId, 'image', request.baseUrl);
        checkPromptOrThrow(request.prompt, MINIMAX_GENERATION_SETTINGS.image.maxPromptCharacters);
        const input = {
          baseUrl: endpoint.baseUrl,
          apiKey: requireKey(endpoint),
          prompt: request.prompt,
        };
        const { route, text } = await onRoute(
          endpoint,
          (picked) => prepareMiniMaxImage(picked, input),
          request.signal,
          MAX_GENERATED_IMAGE_RESPONSE_BYTES,
        );
        const image = unwrapOutcome(readMiniMaxImage(text));
        const settings = MINIMAX_GENERATION_SETTINGS.image;
        return {
          ok: true,
          data: {
            base64: image.base64,
            mimeType: image.mimeType,
            model: route === 'current' ? settings.model : settings.legacyModel,
            route,
          },
        };
      } catch (error) {
        return failureOf(error);
      }
    },

    async startVideo(request) {
      try {
        const endpoint = await generationEndpoint(request.profileId, 'video', request.baseUrl);
        checkPromptOrThrow(request.prompt, MINIMAX_GENERATION_SETTINGS.video.maxPromptCharacters);
        const input = {
          baseUrl: endpoint.baseUrl,
          apiKey: requireKey(endpoint),
          prompt: request.prompt,
        };
        const { route, text } = await onRoute(
          endpoint,
          (picked) => prepareVideoCreate(picked, input),
          request.signal,
        );
        const created = unwrapOutcome(readVideoCreate(text));
        return { ok: true, data: { taskId: created.taskId, route } };
      } catch (error) {
        return failureOf(error);
      }
    },

    async videoStatus(request) {
      try {
        const endpoint = await generationEndpoint(request.profileId, 'video', request.baseUrl);
        requireSafeId(request.taskId, 'The task id is not valid.');
        const reply = await generationReply(
          endpoint,
          prepareVideoQuery(request.route, {
            baseUrl: endpoint.baseUrl,
            apiKey: requireKey(endpoint),
            taskId: request.taskId,
          }),
          request.signal,
        );
        return { ok: true, data: unwrapOutcome(readVideoStatus(checkedText(reply))) };
      } catch (error) {
        return failureOf(error);
      }
    },

    async cancelVideo(request) {
      try {
        const endpoint = await generationEndpoint(request.profileId, 'video', request.baseUrl);
        requireSafeId(request.taskId, 'The task id is not valid.');
        if (request.route === 'legacy') {
          return {
            ok: true,
            data: {
              cancelled: false,
              message: 'The legacy route has no cancel call. Let the task finish.',
            },
          };
        }
        const reply = await generationReply(
          endpoint,
          prepareVideoCancel({
            baseUrl: endpoint.baseUrl,
            apiKey: requireKey(endpoint),
            taskId: request.taskId,
          }),
          request.signal,
        );
        checkedText(reply);
        return { ok: true, data: { cancelled: true } };
      } catch (error) {
        return failureOf(error);
      }
    },

    async videoFileLink(request) {
      try {
        const endpoint = await generationEndpoint(request.profileId, 'video', request.baseUrl);
        requireSafeId(request.fileId, 'The file id is not valid.');
        const reply = await generationReply(
          endpoint,
          prepareVideoFile({
            baseUrl: endpoint.baseUrl,
            apiKey: requireKey(endpoint),
            fileId: request.fileId,
          }),
          undefined,
        );
        const link = unwrapOutcome(readVideoFile(checkedText(reply)));
        return { ok: true, data: { downloadUrl: link.downloadUrl } };
      } catch (error) {
        return failureOf(error);
      }
    },

    invalidateAccountContinuation(profileId: string): number {
      return continuation.invalidateAccount(profileId);
    },

    resetContinuationOnRestart(): void {
      continuation.resetOnRestart();
    },

    continuationStats() {
      return continuation.stats();
    },
  };
}

/** Throws the typed error for a prompt the route refuses. */
function checkPromptOrThrow(prompt: string, maxCharacters: number): void {
  const problem = promptProblem(prompt, maxCharacters);
  if (problem !== undefined) throw new BrokerError('GENERATION_BAD_PROMPT', problem);
}

/** Throws the request error for an id that would not be safe in a URL path. */
function requireSafeId(value: string, message: string): void {
  if (!isSafePathId(value)) throw new BrokerError('REQUEST_INVALID', message);
}

/** The value of a generation outcome, or the typed error it names. */
function unwrapOutcome<T>(outcome: GenerationOutcome<T>): T {
  if (outcome.ok) return outcome.data;
  throw generationFailure(outcome.code, outcome.message);
}

/** The reply's text, or the typed error its status or `base_resp` names. */
function checkedText(reply: GenerationReply): string {
  const failure = replyFailure(reply.status, reply.text);
  if (failure !== undefined) throw generationFailure(failure.code, failure.message);
  return reply.text;
}

/** The broker error of a generation failure. A refused key keeps the sign-in error every other call uses. */
function generationFailure(code: GenerationErrorCode, message: string): BrokerError {
  switch (code) {
    case 'AUTH':
      return new BrokerError('AUTH_FAILED', message);
    case 'NOT_ALLOWED':
      return new BrokerError('GENERATION_NOT_ALLOWED', message);
    case 'QUOTA':
      return new BrokerError('GENERATION_QUOTA', message);
    case 'BAD_PROMPT':
      return new BrokerError('GENERATION_BAD_PROMPT', message);
    case 'RESPONSE_INVALID':
      return new BrokerError('GENERATION_RESPONSE_INVALID', message);
    case 'REJECTED':
    case 'ROUTE_MISSING':
      return new BrokerError('GENERATION_REJECTED', message);
  }
}

function makeEndpoint(
  profileId: string,
  provider: string,
  baseUrl: string,
  modelId: string,
  apiKey: string | undefined,
  verdictKind: 'registry' | 'loopback' | 'public' | 'lan-bridge',
): Endpoint {
  const api = findRegistryProvider(provider)?.api ?? 'chat-completions';
  const adapterKind: JoyAgentAdapterKind =
    provider === 'strata'
      ? 'strata-local'
      : api === 'anthropic-messages'
        ? 'anthropic-messages'
        : api === 'chatgpt-responses'
          ? 'chatgpt-responses'
          : verdictKind === 'loopback'
            ? 'local-loopback'
            : 'chat-completions';
  return {
    profileId,
    api,
    adapterKind,
    provider,
    baseUrl: normalizeBaseUrl(baseUrl),
    modelId,
    apiKey,
  };
}

/**
 * The secrets a reply must never carry, and a redirect target must never name: the key, and the ChatGPT refresh token.
 * Empty values are skipped, since an empty value would match every reply.
 */
function screenedOf(endpoint: Endpoint): readonly string[] {
  return [endpoint.apiKey, ...(endpoint.screened ?? [])].filter(
    (secret): secret is string => secret !== undefined && secret.length > 0,
  );
}

/**
 * A reply that carries any secret the endpoint holds is refused, and its text is never returned.
 */
function assertNoCredential(reply: string, endpoint: Endpoint): string {
  if (screenedOf(endpoint).some((secret) => holdsCredential(reply, secret))) {
    throw new BrokerError(
      'PROVIDER_INCOMPATIBLE',
      'The provider reply was refused: it contained a credential.',
    );
  }
  return reply;
}

/** Thrown for a reply the engine could not read. The text of the reply is never part of the message. */
function notUnderstood(): never {
  throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The provider reply was not understood.');
}

/**
 * A tool call id, as the engine sends it back to the provider. Providers write letters, digits, dashes and
 * underscores, and some add dots and colons (Kimi writes `functions.name:0`). A slash is never part of an id.
 */
const TOOL_CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/**
 * The most tool calls one reply may hold. The engine allows eight tool steps in a run (run-budget.ts), so no reply the
 * engine could use comes near this. A reply above it is refused before any of its state is kept.
 */
const MAX_TOOL_CALLS_PER_REPLY = 64;
/**
 * The finish reasons a provider sends for a turn. The engine does not read the finish reason; the broker reads only
 * `content_filter`, for a refusal. Any other value is dropped, so no provider text reaches the Worker in that field.
 */
const FINISH_REASONS: ReadonlySet<string> = new Set([
  'stop',
  'length',
  'tool_calls',
  'function_call',
  'content_filter',
]);

const PLAN_LIMIT_MESSAGE = 'ChatGPT plan limit reached. You can switch to an API-key profile.';

/**
 * The reply of one ChatGPT stream, as the engine reads it. Only a completed stream is a reply. A stream that ended
 * early, or a usage limit, is a failure, so its partial text is never shown as a whole answer (PLAN-v4 §6d).
 */
function chatGptCompletion(reply: string, requested: ReadonlySet<string>): string {
  const outcome = readChatGptStream(reply);
  switch (outcome.kind) {
    case 'completed':
      return completionEnvelope(outcome.completion, requested);
    case 'plan-limit':
      throw new BrokerError('PLAN_LIMIT_REACHED', PLAN_LIMIT_MESSAGE);
    case 'incomplete':
      throw new BrokerError('RESPONSE_INCOMPLETE', 'The ChatGPT reply stopped before it finished.');
    case 'interrupted':
      throw new BrokerError(
        'RESPONSE_INTERRUPTED',
        'The ChatGPT reply was cut off before it finished.',
      );
    case 'failed':
      throw new BrokerError('PROVIDER_HTTP_ERROR', `ChatGPT reported an error (${outcome.code}).`);
  }
}

/** The completion the engine reads, for a reply of either provider shape. */
function completionText(reply: string, endpoint: Endpoint, requested: ReadonlySet<string>): string {
  if (endpoint.api === 'chatgpt-responses') return chatGptCompletion(reply, requested);
  if (endpoint.api !== 'anthropic-messages') return completionEnvelope(reply, requested);
  if (stopReasonOf(reply) === 'pause_turn') {
    throw new BrokerError(
      'PROVIDER_INCOMPATIBLE',
      'The model paused its turn. This build cannot continue it.',
    );
  }
  let converted: string;
  try {
    converted = anthropicReplyToChatCompletion(reply, endpoint.modelId);
  } catch {
    throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The provider reply was not understood.');
  }
  return completionEnvelope(converted, requested);
}

interface NormalizedUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
}

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : undefined;
}

/**
 * Extracts genuinely measured token usage without forwarding arbitrary provider metadata or
 * fabricating zero counts when either side is absent (6B.1-03 C02).
 */
function completionUsage(raw: unknown): NormalizedUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const promptTokens = safeTokenCount(raw.prompt_tokens) ?? safeTokenCount(raw.input_tokens);
  const completionTokens =
    safeTokenCount(raw.completion_tokens) ?? safeTokenCount(raw.output_tokens);
  if (promptTokens === undefined || completionTokens === undefined) return undefined;
  const totalTokens = safeTokenCount(raw.total_tokens) ?? promptTokens + completionTokens;
  if (totalTokens > 1_000_000_000) return undefined;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
}

/**
 * The completion the engine reads, rebuilt from the fields it needs and nothing else. The engine reads
 * `choices[0].message`, the tool calls in it, and genuinely measured `usage` token counts (`prompt_tokens`,
 * `completion_tokens`, `total_tokens`), so provider envelope metadata (`id`, `object`, `created`, `model`,
 * and any extra fields nested inside `usage`) is dropped and never reaches the Worker. When a provider omits
 * usage, `usage` is omitted rather than fabricating zeros (6B.1-03 C02). A tool call may name only a tool
 * the request offered. Each field the engine or the checks read is type-checked: a wrong type is refused,
 * not dropped. Model-authored strings are kept exactly as written (PLAN-v4 §6b). Both paths pass through
 * here; the Anthropic and ChatGPT Responses replies are converted to this shape first.
 */
function completionEnvelope(reply: string, requested: ReadonlySet<string>): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The provider reply was not valid JSON.');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.choices)) notUnderstood();
  const usage = completionUsage(parsed.usage);
  return JSON.stringify({
    choices: parsed.choices.map((choice) => completionChoice(choice, requested)),
    ...(usage === undefined ? {} : { usage }),
  });
}

function completionChoice(
  choice: unknown,
  requested: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecord(choice)) notUnderstood();
  const out: Record<string, unknown> = {};
  if (choice.finish_reason === null) {
    out.finish_reason = null;
  } else if (choice.finish_reason !== undefined) {
    if (typeof choice.finish_reason !== 'string') notUnderstood();
    if (FINISH_REASONS.has(choice.finish_reason)) out.finish_reason = choice.finish_reason;
  }
  if (choice.message !== undefined) out.message = completionMessage(choice.message, requested);
  return out;
}

function completionMessage(
  message: unknown,
  requested: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecord(message)) notUnderstood();
  const out: Record<string, unknown> = {};
  // The engine reads a present role as the assistant's. Any other value, null included, is refused.
  if (message.role !== undefined) {
    if (message.role !== 'assistant') notUnderstood();
    out.role = message.role;
  }
  if (message.content === null || typeof message.content === 'string') {
    out.content = message.content;
  } else if (message.content !== undefined) {
    notUnderstood();
  }
  if (message.refusal === null || typeof message.refusal === 'string') {
    out.refusal = message.refusal;
  } else if (message.refusal !== undefined) {
    notUnderstood();
  }
  // Some servers send `tool_calls: null` on a text answer. That is the same as no tool calls.
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) notUnderstood();
    if (message.tool_calls.length > MAX_TOOL_CALLS_PER_REPLY) {
      throw new BrokerError(
        'PROVIDER_INCOMPATIBLE',
        'The provider asked for too many tool calls in one reply.',
      );
    }
    out.tool_calls = message.tool_calls.map((call) => completionToolCall(call, requested));
  }
  return out;
}

function completionToolCall(
  call: unknown,
  requested: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecord(call) || !isRecord(call.function)) notUnderstood();
  const fn = call.function;
  if (typeof call.id !== 'string' || !TOOL_CALL_ID.test(call.id)) notUnderstood();
  if (call.type !== undefined && call.type !== 'function') notUnderstood();
  // The engine offers only the tools the request named, so a reply may call only those. The name of any other
  // tool is never passed on, and the reply is refused.
  if (typeof fn.name !== 'string' || !requested.has(fn.name)) {
    throw new BrokerError(
      'PROVIDER_INCOMPATIBLE',
      'The provider called a tool that was not offered.',
    );
  }
  if (typeof fn.arguments !== 'string') notUnderstood();
  // Written back as 'function': a provider requires that type when the call is sent again.
  return { id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
}

/**
 * Keeps the state the calls of an accepted reply must carry back (ContinuationState): a Chat Completions call's
 * `extra_content`, or, for Claude, the turn its tool uses came in. Only the first choice is kept, since it is the one
 * the engine reads. The reply itself does not carry the state onward. `history` is the digest of the request's
 * messages, so the state returns only to the conversation that produced it.
 */
function rememberContinuation(
  state: ContinuationState,
  endpoint: Endpoint,
  history: string,
  reply: string,
): void {
  if (endpoint.profileId === '') return;
  const parsed = parseObject(reply);
  if (parsed === undefined) return;
  if (endpoint.api === 'anthropic-messages') {
    rememberTurn(state, endpoint, history, parsed);
    return;
  }
  const first: unknown = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
  if (!isRecord(first) || !isRecord(first.message) || !Array.isArray(first.message.tool_calls)) {
    return;
  }
  const reasoningContent =
    typeof first.message.reasoning_content === 'string' &&
    first.message.reasoning_content.length > 0
      ? first.message.reasoning_content
      : undefined;
  let storedReasoning = false;
  for (const call of first.message.tool_calls) {
    const carried = carriedCall(call);
    if (carried === undefined || !isRecord(call)) continue;
    const callDigest = callFingerprint(carried.name, carried.arguments);
    if (!storedReasoning && reasoningContent !== undefined) {
      storedReasoning = true;
      state.remember(
        {
          profileId: endpoint.profileId,
          callId: carried.id,
          history,
          call: callDigest,
          credentialGeneration: endpoint.credentialGeneration,
          kind: 'reasoning_content',
        },
        reasoningContent,
      );
    }
    if (call.extra_content === undefined) continue;
    state.remember(
      {
        profileId: endpoint.profileId,
        callId: carried.id,
        history,
        call: callDigest,
        credentialGeneration: endpoint.credentialGeneration,
      },
      call.extra_content,
    );
  }
}

function rememberStreamedChatContinuation(
  state: ContinuationState,
  endpoint: Endpoint,
  history: string,
  normalizedReply: string,
  privateContinuation: ChatCompletionPrivateContinuation,
): void {
  if (endpoint.profileId === '') return;
  const parsed = parseObject(normalizedReply);
  const first: unknown = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined;
  if (!isRecord(first) || !isRecord(first.message) || !Array.isArray(first.message.tool_calls)) {
    return;
  }
  let storedReasoning = false;
  for (const call of first.message.tool_calls) {
    const carried = carriedCall(call);
    if (carried === undefined) continue;
    const callDigest = callFingerprint(carried.name, carried.arguments);
    if (!storedReasoning && privateContinuation.reasoningContent !== undefined) {
      storedReasoning = true;
      state.remember(
        {
          profileId: endpoint.profileId,
          callId: carried.id,
          history,
          call: callDigest,
          credentialGeneration: endpoint.credentialGeneration,
          kind: 'reasoning_content',
        },
        privateContinuation.reasoningContent,
      );
    }
    const extra = privateContinuation.extraContentByCallId[carried.id];
    if (extra !== undefined) {
      state.remember(
        {
          profileId: endpoint.profileId,
          callId: carried.id,
          history,
          call: callDigest,
          credentialGeneration: endpoint.credentialGeneration,
        },
        extra,
      );
    }
  }
}

function rememberAnthropicBlocks(
  state: ContinuationState,
  endpoint: Endpoint,
  history: string,
  blocks: readonly Record<string, unknown>[],
): void {
  if (endpoint.profileId === '') return;
  for (const block of blocks) {
    if (
      block.type === 'tool_use' &&
      typeof block.id === 'string' &&
      typeof block.name === 'string'
    ) {
      const call = callFingerprint(block.name, JSON.stringify(block.input ?? {}));
      state.remember(
        {
          profileId: endpoint.profileId,
          callId: block.id,
          history,
          call,
          credentialGeneration: endpoint.credentialGeneration,
        },
        blocks,
      );
      return;
    }
  }
}

/**
 * A Claude turn is kept whole, as the provider sent it, once: under its first tool use, which is the call the engine
 * sends back first. Its thinking and text come back with the tool uses, in the order they came, so nothing is reordered
 * or rebuilt. Kept once, the turn is charged once, however many tool uses it holds.
 */
function rememberTurn(
  state: ContinuationState,
  endpoint: Endpoint,
  history: string,
  reply: Record<string, unknown>,
): void {
  const blocks: unknown = reply.content;
  if (!Array.isArray(blocks)) return;
  if (!blocks.every((block) => isRecord(block) && typeof block.type === 'string')) return;
  rememberAnthropicBlocks(state, endpoint, history, blocks as Record<string, unknown>[]);
}

/** The id, tool name and arguments text of a call, or undefined when it is not a call the broker can key. */
function carriedCall(
  call: unknown,
): { readonly id: string; readonly name: string; readonly arguments: string } | undefined {
  if (!isRecord(call) || typeof call.id !== 'string' || !isRecord(call.function)) return undefined;
  const fn = call.function;
  if (typeof fn.name !== 'string' || typeof fn.arguments !== 'string') return undefined;
  return { id: call.id, name: fn.name, arguments: fn.arguments };
}

/** The tool names a request offered. A reply may call only these. */
function requestedToolNames(body: CompletionBody): ReadonlySet<string> {
  const names = new Set<string>();
  for (const tool of body.tools ?? []) {
    if (isRecord(tool.function) && typeof tool.function.name === 'string') {
      names.add(tool.function.name);
    }
  }
  return names;
}

function requestTooLarge(limit: number): BrokerError {
  return new BrokerError(
    'REQUEST_TOO_LARGE',
    `The request is larger than ${limit / (1024 * 1024)} MiB.`,
  );
}

/** The reply that leaves the broker holds no credential, and a refusal is not passed off as an answer. */
function checkedReply(text: string, endpoint: Endpoint): string {
  assertNoCredential(text, endpoint);
  if (modelRefused(text)) {
    throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The model refused this request.');
  }
  return text;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function stopReasonOf(reply: string): string | undefined {
  const stop = parseObject(reply)?.stop_reason;
  return typeof stop === 'string' ? stop : undefined;
}

/** A refusal is a finish reason of content_filter, or a refusal message, in the first choice. */
function modelRefused(text: string): boolean {
  const first = parseObject(text)?.choices;
  if (!Array.isArray(first)) return false;
  const choice: unknown = first[0];
  if (!isRecord(choice)) return false;
  if (choice.finish_reason === 'content_filter') return true;
  const message: unknown = choice.message;
  return isRecord(message) && typeof message.refusal === 'string' && message.refusal.length > 0;
}

/** A keyless local model sends no credential; a retired MiniMax token record is never sent as a key. */
function usableKey(value: string | null | undefined, provider: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value.length === 0 || value === NO_KEY_PLACEHOLDER) return undefined;
  if (provider === 'minimax' && isMiniMaxOAuthTokenRecord(value)) {
    throw new BrokerError(
      'CREDENTIAL_UNAVAILABLE',
      'MiniMax OAuth was removed by D23. Add a MiniMax API key to use this profile.',
    );
  }
  return value;
}

/** A legacy MiniMax secret has the OAuth record shape; recognizing it prevents a raw JSON bearer. */
function isMiniMaxOAuthTokenRecord(value: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  return (
    isRecord(parsed) &&
    parsed.version === 1 &&
    typeof parsed.clientId === 'string' &&
    parsed.clientId.length > 0 &&
    (parsed.region === 'global' || parsed.region === 'cn') &&
    typeof parsed.accessToken === 'string' &&
    parsed.accessToken.length > 0 &&
    typeof parsed.refreshToken === 'string' &&
    parsed.refreshToken.length > 0 &&
    typeof parsed.accessExpiresAt === 'number' &&
    Number.isFinite(parsed.accessExpiresAt)
  );
}

/** A model id travels inside a JSON body, so it must pass the same rule a listed model id passes. */
function safeModelId(value: string): string {
  if (!isUsableModelId(value)) {
    throw new BrokerError('REQUEST_INVALID', 'The model id is not valid.');
  }
  return value;
}

/**
 * The model list of a ChatGPT reply, once it is read and its values are screened. A reply that is not a model list is
 * refused, so an account whose list is unknown is never taken for an account with none (PLAN-v4 §6d).
 */
function chatGptModelsOf(text: string, endpoint: Endpoint): readonly ModelEntry[] {
  let models: readonly ModelEntry[];
  try {
    models = readChatGptModels(text);
  } catch {
    throw new BrokerError('PROVIDER_INCOMPATIBLE', 'The model list was not understood.');
  }
  // Only the values that leave the broker are screened. A credential in a field that is never returned cannot reach
  // the renderer, so it does not refuse the list.
  for (const model of models) {
    assertNoCredential(model.id, endpoint);
    assertNoCredential(model.name, endpoint);
  }
  return models;
}

function requireKey(endpoint: Endpoint): string {
  if (endpoint.apiKey === undefined) {
    throw new BrokerError('CREDENTIAL_UNAVAILABLE', 'Enter the provider key first.');
  }
  return endpoint.apiKey;
}

function prepareCompletion(
  endpoint: Endpoint,
  body: CompletionBody,
  continuation: ContinuationState,
  history: readonly string[],
  maxBytes: number,
  stream = false,
  purpose: 'turn' | 'probe' = 'turn',
): PreparedCall {
  // The state a call carries back is counted as it is attached. When the engine continues a conversation as it was, every
  // counted state is sent, and the sent body is at most the limit, so state above twice the limit could never be sent.
  // That bound keeps the work done before the exact check on the sent body (run) finite. The exact check still decides
  // what is sent.
  let attached = 0;
  // The state of a call comes only from the same call in the conversation this request continues.
  const stateFor = (call: unknown, messageIndex: number): unknown => {
    const carried = carriedCall(call);
    if (carried === undefined) return undefined;
    const kept = continuation.recall({
      profileId: endpoint.profileId,
      callId: carried.id,
      history: history[messageIndex] ?? '',
      call: callFingerprint(carried.name, carried.arguments),
      credentialGeneration: endpoint.credentialGeneration,
    });
    if (kept === undefined) return undefined;
    attached += kept.bytes;
    if (attached > 2 * maxBytes) throw requestTooLarge(maxBytes);
    return kept.value;
  };
  const reasoningContentFor = (call: unknown, messageIndex: number): string | undefined => {
    const carried = carriedCall(call);
    if (carried === undefined) return undefined;
    const kept = continuation.recall({
      profileId: endpoint.profileId,
      callId: carried.id,
      history: history[messageIndex] ?? '',
      call: callFingerprint(carried.name, carried.arguments),
      credentialGeneration: endpoint.credentialGeneration,
      kind: 'reasoning_content',
    });
    if (kept === undefined || typeof kept.value !== 'string') return undefined;
    attached += kept.bytes;
    if (attached > 2 * maxBytes) throw requestTooLarge(maxBytes);
    return kept.value;
  };
  try {
    if (endpoint.api === 'chatgpt-responses') {
      return prepareChatGptResponses({
        accessToken: requireKey(endpoint),
        modelId: endpoint.modelId,
        body,
        purpose,
      });
    }
    if (endpoint.api === 'anthropic-messages') {
      return prepareAnthropicMessages({
        baseUrl: endpoint.baseUrl,
        apiKey: requireKey(endpoint),
        modelId: endpoint.modelId,
        body,
        stream,
        purpose,
        turnFor: stateFor,
      });
    }
    return prepareChatCompletion({
      provider: endpoint.provider,
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      modelId: endpoint.modelId,
      body,
      stream,
      purpose,
      adapter:
        endpoint.adapterKind === 'strata-local'
          ? 'strata-local'
          : endpoint.adapterKind === 'local-loopback'
            ? 'local-loopback'
            : 'chat-completions',
      ...(endpoint.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokenCeiling: endpoint.maxOutputTokens }),
      ...(endpoint.reasoningBudgetTokens === undefined
        ? {}
        : { reasoningBudgetTokens: endpoint.reasoningBudgetTokens }),
      // OpenAI's newer models take the completion limit under this name.
      tokenLimitKey: endpoint.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens',
      extraContentFor: stateFor,
      reasoningContentFor,
    });
  } catch (error) {
    if (error instanceof AdapterRequestError)
      throw new BrokerError('REQUEST_INVALID', error.message);
    throw error;
  }
}

/** True when a failed reply names a usage limit. The reply is read for that code only, and is never kept (PLAN-v4 §6d). */
async function isPlanLimitReply(response: Response): Promise<boolean> {
  try {
    const parsed = parseObject(await readBounded(response, MAX_RESPONSE_BYTES));
    const error = parsed?.error;
    const code = isRecord(error) ? error.code : parsed?.code;
    return typeof code === 'string' && PLAN_LIMIT_CODES.has(code);
  } catch (error) {
    // A cancelled or timed-out read is the caller's outcome, not a reply without a limit.
    if (isAbortError(error)) throw error;
    return false;
  }
}

/**
 * The shared path of send and sendGeneration: one request with a deadline and the caller's abort, redirects refused,
 * and every failure to reach the provider mapped to a typed error that never carries the credential. `handle` reads
 * the reply once it has arrived.
 */
async function exchange<T>(
  fetchImpl: ProviderFetch,
  call: PreparedCall,
  timeoutMs: number,
  secrets: readonly string[],
  signal: AbortSignal | undefined,
  handle: (response: Response, signal: AbortSignal, resetIdle: () => void) => Promise<T>,
  idleTimeoutMs?: number,
): Promise<T> {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  const resetIdle = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleTimeoutMs ?? timeoutMs);
  };
  const abortFromCaller = (): void => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  try {
    controller.signal.throwIfAborted();
    const response = await fetchImpl(call.url, {
      method: call.method,
      headers: call.headers,
      ...(call.body === undefined ? {} : { body: call.body }),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const named = namedTarget(response.headers.get('location'), call.url, secrets);
      throw new BrokerError(
        'REDIRECT_REFUSED',
        `The provider redirected${named === '' ? '' : ` to ${named}`}. Redirects are not followed.`,
      );
    }
    controller.signal.throwIfAborted();
    return await handle(response, controller.signal, resetIdle);
  } catch (error) {
    if (signal?.aborted) throw cancelledRequest();
    if (error instanceof BrokerError) throw error;
    if (isAbortError(error))
      throw new BrokerError('TIMEOUT', 'The provider did not answer in time.');
    throw new BrokerError('NETWORK_ERROR', 'The provider could not be reached.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

/** Wraps a response stream so every incoming byte chunk (including SSE `: keep-alive` comments) resets the idle timer. */
function withStreamActivity(
  body: ReadableStream<Uint8Array>,
  onActivity: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        onActivity();
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

function cancelledRequest(): BrokerError {
  return new BrokerError('CANCELLED', 'The request was cancelled.');
}

/**
 * Sends one request and returns the reply text. Redirects are never followed; a credential is
 * never placed in an error message; the reply is read up to MAX_RESPONSE_BYTES.
 */
async function send(
  fetchImpl: ProviderFetch,
  call: PreparedCall,
  timeoutMs: number,
  secrets: readonly string[],
  signal?: AbortSignal,
  planLimits = false,
  read: (response: Response, signal: AbortSignal, resetIdle?: () => void) => Promise<string> = (
    response,
  ) => readBounded(response, MAX_RESPONSE_BYTES),
  idleTimeoutMs?: number,
): Promise<string> {
  return exchange(
    fetchImpl,
    call,
    timeoutMs,
    secrets,
    signal,
    async (response, responseSignal, resetIdle) => {
      if (planLimits && !response.ok && (await isPlanLimitReply(response))) {
        throw new BrokerError('PLAN_LIMIT_REACHED', PLAN_LIMIT_MESSAGE);
      }
      if (response.status === 401 || response.status === 403) {
        throw new BrokerError(
          'AUTH_FAILED',
          `The provider rejected the credentials (HTTP ${response.status}).`,
        );
      }
      if (response.status === 402) {
        throw new BrokerError('BILLING_REQUIRED', BILLING_REQUIRED_MESSAGE);
      }
      // HTTP 429 is the provider's usage limit, not a refusal of the request. The text is safe to show.
      if (response.status === 429) {
        throw new BrokerError('RATE_LIMITED', USAGE_LIMIT_MESSAGE);
      }
      if (!response.ok) {
        throw new BrokerError(
          'PROVIDER_HTTP_ERROR',
          `The provider returned HTTP ${response.status}.`,
        );
      }
      return await read(response, responseSignal, resetIdle);
    },
    idleTimeoutMs,
  );
}

/**
 * One generation request. Unlike send, it returns the status rather than judging it: a generation reply names its own
 * failure by status and by `base_resp`, and a missing route is a reason to try the legacy one. The timeout, abort and
 * redirect rules are the same as send's.
 */
async function sendGeneration(
  fetchImpl: ProviderFetch,
  call: PreparedCall,
  timeoutMs: number,
  secrets: readonly string[],
  signal?: AbortSignal,
  maxResponseBytes = MAX_RESPONSE_BYTES,
): Promise<GenerationReply> {
  return exchange(fetchImpl, call, timeoutMs, secrets, signal, async (response) => ({
    status: response.status,
    text: await readBounded(response, maxResponseBytes),
  }));
}

/**
 * The redirect target without its query or fragment, or nothing when the key could show in it. A
 * target whose escapes cannot be read counts as one that could (PLAN-v4 §6b).
 */
function namedTarget(
  location: string | null,
  requestUrl: string,
  secrets: readonly string[],
): string {
  if (location === null) return '';
  let target: URL;
  try {
    target = new URL(location, requestUrl);
  } catch {
    return '';
  }
  const named = `${target.origin}${target.pathname}`;
  if (secrets.some((secret) => mayShowKey(named, secret))) return '';
  return named;
}

const MAX_DECODE_PASSES = 4;

/** True when the key shows in the text as written, or once its percent escapes are decoded. */
function mayShowKey(text: string, key: string): boolean {
  let current = text;
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass += 1) {
    if (current.includes(key)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) return false;
    current = decoded;
  }
  return true;
}

async function readBounded(response: Response, limit: number): Promise<string> {
  const announced = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(announced) && announced > limit) {
    throw new BrokerError('RESPONSE_TOO_LARGE', 'The provider reply is larger than 4 MiB.');
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new BrokerError('RESPONSE_TOO_LARGE', 'The provider reply is larger than 4 MiB.');
    }
    chunks.push(next.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function checkedSpeechText(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BrokerError('REQUEST_INVALID', 'Enter text to synthesize.');
  }
  const graphemes = Array.from(
    new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value),
  ).length;
  if (graphemes > 1000 || Buffer.byteLength(value, 'utf8') > 16 * 1024) {
    throw new BrokerError(
      'REQUEST_TOO_LARGE',
      'Speech text must fit within 1,000 characters and 16 KiB.',
    );
  }
  return value;
}

function isOpenAiCompatibleSpeechVoice(value: unknown): value is OpenAiCompatibleSpeechVoice {
  return (OPENAI_COMPATIBLE_SPEECH_VOICES as readonly unknown[]).includes(value);
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  const announced = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(announced) && announced > limit) {
    throw new BrokerError('RESPONSE_TOO_LARGE', 'The provider WAV exceeds the 32 MiB limit.');
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new BrokerError('RESPONSE_TOO_LARGE', 'The provider WAV exceeds the 32 MiB limit.');
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isPcmWav(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 44 || bytes.byteLength > MAX_PROVIDER_SPEECH_WAV_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, size: number): string => {
    let value = '';
    for (let index = 0; index < size; index += 1)
      value += String.fromCharCode(bytes[offset + index]!);
    return value;
  };
  if (
    ascii(0, 4) !== 'RIFF' ||
    ascii(8, 4) !== 'WAVE' ||
    view.getUint32(4, true) + 8 !== bytes.byteLength
  ) {
    return false;
  }
  let format:
    | {
        readonly channels: number;
        readonly sampleRate: number;
        readonly byteRate: number;
        readonly blockAlign: number;
        readonly bits: number;
      }
    | undefined;
  let dataBytes: number | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const name = ascii(offset, 4);
    const chunkBytes = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkBytes;
    if (end > bytes.byteLength) return false;
    if (name === 'fmt ') {
      if (format !== undefined || chunkBytes < 16 || view.getUint16(start, true) !== 1)
        return false;
      format = {
        channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true),
        byteRate: view.getUint32(start + 8, true),
        blockAlign: view.getUint16(start + 12, true),
        bits: view.getUint16(start + 14, true),
      };
    } else if (name === 'data') {
      if (dataBytes !== undefined) return false;
      dataBytes = chunkBytes;
    }
    offset = end + (chunkBytes % 2);
    if (offset > bytes.byteLength) return false;
  }
  if (
    offset !== bytes.byteLength ||
    format === undefined ||
    dataBytes === undefined ||
    dataBytes === 0
  ) {
    return false;
  }
  const sampleBytes = format.bits / 8;
  return (
    format.channels >= 1 &&
    format.channels <= 2 &&
    format.sampleRate >= 8_000 &&
    format.sampleRate <= 192_000 &&
    [8, 16, 24, 32].includes(format.bits) &&
    format.blockAlign === format.channels * sampleBytes &&
    format.byteRate === format.sampleRate * format.blockAlign &&
    dataBytes % format.blockAlign === 0 &&
    dataBytes / format.blockAlign > 0
  );
}

/** `localhost` is trusted only when every address it resolves to is this computer (PLAN-v4 §6a). */
/** A public endpoint name must resolve to public addresses only, so a name cannot reach a private one (S8). */
async function assertPublicHost(
  hostname: string,
  resolveHost: (name: string) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  const addresses = await resolveHost(hostname);
  if (addresses.length === 0 || addresses.some((address) => isPrivateOrInternalHost(address))) {
    throw new BrokerError('ENDPOINT_REFUSED', 'This service name resolves to a private address.');
  }
  return addresses;
}

export async function assertLoopbackHost(
  hostname: string,
  resolveHost: (name: string) => Promise<readonly string[]> = defaultResolveHost,
): Promise<void> {
  if (hostname === '127.0.0.1') return;
  const addresses = await resolveHost(hostname);
  if (addresses.length === 0 || !addresses.every(isLoopbackAddress)) {
    throw new BrokerError('ENDPOINT_REFUSED', 'localhost must resolve to this computer only.');
  }
}

function isLoopbackAddress(address: string): boolean {
  return address.startsWith('127.') || address === '::1' || address.startsWith('::ffff:127.');
}

async function defaultResolveHost(hostname: string): Promise<readonly string[]> {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

function failureOf(error: unknown): BrokerFailure {
  if (error instanceof BrokerError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: 'NETWORK_ERROR', message: 'The request failed.' };
}

function probeErrorCode(code: BrokerErrorCode): DirectProviderErrorCode {
  switch (code) {
    case 'AUTH_FAILED':
    case 'CREDENTIAL_UNAVAILABLE':
    case 'SIGN_IN_REQUIRED':
      return 'AUTH_FAILED';
    case 'BILLING_REQUIRED':
      return 'BILLING_REQUIRED';
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'NETWORK_ERROR':
      return 'NETWORK_ERROR';
    case 'RESPONSE_TOO_LARGE':
      return 'RESPONSE_TOO_LARGE';
    case 'RATE_LIMITED':
      return 'RATE_LIMITED';
    default:
      return 'PROVIDER_INCOMPATIBLE';
  }
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error.name === 'AbortError';
}
