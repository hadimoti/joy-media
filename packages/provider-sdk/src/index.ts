import type { CaptionDocumentV1 } from '@joy-media/project-schema';
import type { Provider, TranscriptionResult } from './types.js';
import { ProviderUnavailableError } from './errors.js';

// Re-export all types
export type {
  // V1 types
  ProviderManifest,
  TranscriptionWord,
  TranscriptionResult,
  Provider,
  // V2 types
  JsonSchema,
  CapabilityId,
  ModelDescriptor,
  ResourceEstimate,
  PricingDescriptor,
  ProviderHealthSpec,
  Money,
  CapabilityDeclaration,
  ProviderManifestV2,
  ProviderV2,
  AnyProvider,
  // Request types
  CapabilityRequest,
  ProviderPolicy,
  ProviderResolution,
  // Lifecycle types
  ProviderLifecycleState,
  ProviderStatus,
  // Privacy types
  PrivacyPreflight,
  // Secret types
  SecretHandle,
  SecretStore,
  ServerSecretReference,
  ReasoningModelReference,
  MediaProviderReference,
  LocalExecutorReference,
  AgentHostToolDescriptor,
  AgentHostManifest,
  // Provenance types
  GenerationProvenance,
  ProviderUsage,
  UsageRecord,
  // Result types
  CapabilityResult,
  GeneratedOutput,
  Diagnostic,
} from './types.js';

// Re-export error
export { ProviderUnavailableError } from './errors.js';

// Re-export implementations
export { resolveProvider } from './resolution.js';
export { ProviderLifecycle } from './lifecycle.js';
export { computePrivacyPreflight } from './privacy.js';
export type {
  AcquireCredentialResult,
  ConnectionCredentialManager,
  ConnectionCredentialStateStore,
  CredentialKind,
  CredentialStatus,
  DeleteCredentialResult,
  EncryptedSecretStore,
  KeychainBackend,
  LogoutConnectionResult,
  NodeAes256GcmKeychainOptions,
  NodeAes256GcmStorage,
  StoredConnectionCredentialMeta,
} from './secrets.js';
export {
  REDACTED_SECRET_MARKER,
  createConnectionCredentialManager,
  createEncryptedSecretStore,
  createMemoryCredentialStateStore,
  createMemorySecretStore,
  createNodeAes256GcmKeychainBackend,
  createNodeAes256GcmSecretStore,
  createSecretHandle,
  createStorageCredentialStateStore,
  deleteConnectionCredentials,
  expandSecretVariants,
  findLeakedCredentials,
  logoutConnection,
  redactDiagnosticText,
  redactDiagnostics,
  redactSecretValues,
  scrubProcessArgs,
} from './secrets.js';
export type {
  CategorizedConnections,
  ConnectionAuthState,
  ConnectionCategory,
  ConnectionDataEgressDisclosure,
  ConnectionEntitlement,
  ConnectionFailureCode,
  ConnectionFailureDetail,
  ConnectionRouteKind,
  ConnectionTermsEvidence,
  ConnectionsHubSnapshot,
  ConnectionsHubStorage,
  EffortTier,
  HubConnectionDescriptor,
  HubConnectionInput,
  HubModalityCapability,
  ModalityCapabilityEntry,
  ModalityMatrixItem,
  ModalityRouteRequest,
  ModalityRouteResolution,
  ModalityUnavailableCode,
  PersistedConnectionSelection,
} from './connections-hub.js';
export {
  CONNECTIONS_HUB_STORAGE_KEY,
  HUB_MODALITY_CAPABILITIES,
  REMOVED_JOY_ACCOUNT_PROVIDERS,
  assertNotRemovedJoyAccount,
  categorizeConnections,
  classifyConnectionError,
  createConnectionDescriptor,
  inspectModalityCapabilities,
  isRemovedJoyAccountProvider,
  loadConnectionsHubSnapshot,
  reopenConnectionsHub,
  routeModalityCapability,
  saveConnectionsHubSnapshot,
} from './connections-hub.js';
export type { AgentHostManifestValidation } from './agent-host.js';
export { validateAgentHostManifest } from './agent-host.js';
export { aggregateUsage } from './provenance.js';
export {
  createMockProvider,
  validateManifest,
  createTestRequest,
  assertResultSucceeded,
  simulateProviderFailure,
} from './testing.js';

// Re-export utilities
export {
  isV2Provider,
  getProviderId,
  getCapabilityIds,
  supportsCapability,
  getExecution,
  getDataLeavesDevice,
  getAdapterVersion,
  getModelVersions,
  getCapabilityDeclaration,
  isLocalExecution,
  isRemoteExecution,
  compareMoney,
  addMoney,
} from './utils.js';

// Re-export voice consent (WP-05.5)
export type { VoiceConsentManager, EnrollVoiceParams } from './voice-consent.js';
export {
  createVoiceConsentManager,
  requireVoiceConsent,
  VoiceConsentError,
} from './voice-consent.js';

// Re-export voice labels (WP-05.5)
export type { VoiceUsageLabel } from './voice-labels.js';
export { extractVoiceUsage, formatVoiceLabel, attachVoiceMetadata } from './voice-labels.js';

// Re-export synthesis audit (WP-05.5)
export type { SynthesisAuditLog, SynthesisAuditEntry } from './synthesis-audit.js';
export { createSynthesisAuditLog } from './synthesis-audit.js';

// Re-export BYOK provider-profile validation (JOY Media desktop migration, wave 3)
export type { ByokProvider, ProviderProfileInput, ValidationIssue } from './validation.js';
export { BYOK_PROVIDERS, validateProviderProfileInput } from './validation.js';
export type {
  ProviderApi,
  ProviderAuthMethod,
  ProviderAuthRule,
  ProviderRegion,
  ProviderRegionId,
  ProviderThinkingMode,
  GenerationCapability,
  GenerationKind,
  GenerationSupport,
  LocalBridgeProviderId,
  ProviderGeneration,
  RegistryProvider,
  RegistryProviderId,
  EndpointOptions,
  EndpointVerdict,
} from './registry.js';
export {
  CUSTOM_PROVIDER_ALIAS,
  CUSTOM_PROVIDER_AUTH,
  CUSTOM_PROVIDER_ID,
  LOCAL_BRIDGE_AUTH,
  LOCAL_BRIDGE_PROVIDER_IDS,
  PROVIDER_REGISTRY,
  REGISTRY_PROVIDER_IDS,
  STRATA_DEFAULT_BASE_URL,
  STRATA_PROVIDER_ID,
  WANGP_DEFAULT_MCP_URL,
  WANGP_PROVIDER_ID,
  WANGP_STANDALONE_MCP_URL,
  XAI_OAUTH_INFERENCE_BASE_URL,
  defaultBaseUrl,
  endpointUrl,
  evaluateEndpoint,
  findRegistryProvider,
  findRegistryRegion,
  generationSupport,
  getProviderThinkingMode,
  isAuthGated,
  isAuthMethodPermitted,
  isCustomProviderId,
  isLocalBridgeProviderId,
  isLoopbackHostname,
  isRfc1918Ipv4,
  isSignInProvider,
  normalizeBaseUrl,
  normalizeStrataBaseUrl,
  normalizeWanGpMcpUrl,
  offeredAuthMethods,
  permittedAuthMethods,
  signInProviders,
} from './registry.js';
// Typed non-secret local open-weight bridge config contracts (Strata + WanGP, v1.2.3).
export type {
  LocalBridgeValidationIssue,
  LocalBridgeValidationResult,
  LocalBridgesConfig,
  ParsedLocalBridgesConfig,
  StrataBridgeConfig,
  StrataDetectedMeta,
  StrataGpuCoexistenceMode,
  StrataReasoningEffort,
  WanGpAuthMode,
  WanGpBridgeConfig,
  WanGpWorkspaceMode,
} from './local-bridges.js';
export {
  LOCAL_BRIDGES_CONFIG_VERSION,
  LOCAL_BRIDGES_STORAGE_KEY,
  STRATA_DEFAULT_ELASTIC_RESERVE_MIB,
  STRATA_DEFAULT_TIMEOUT_MS,
  STRATA_EFFORT_VALUES,
  STRATA_GPU_COEXISTENCE_MODES,
  STRATA_MAX_ELASTIC_RESERVE_MIB,
  STRATA_MAX_REASONING_BUDGET_TOKENS,
  STRATA_MAX_TIMEOUT_MS,
  STRATA_MIN_ELASTIC_RESERVE_MIB,
  STRATA_MIN_REASONING_BUDGET_TOKENS,
  STRATA_MIN_TIMEOUT_MS,
  WANGP_AUTH_MODES,
  WANGP_WORKSPACE_MODES,
  createDefaultLocalBridgesConfig,
  createDefaultStrataBridgeConfig,
  createDefaultWanGpBridgeConfig,
  parseLocalBridgesConfig,
  validateLocalBridgesConfig,
  validateStrataBridgeConfig,
  validateWanGpBridgeConfig,
} from './local-bridges.js';
// The one internal-address rule, used by the endpoint policy and by the desktop and CLI pinned transports.
export { isPrivateOrInternalHost } from './internal-address.js';
export type { OAuthClient, OAuthClientProviderId } from './oauth-clients.js';
export { getOAuthClient } from './oauth-clients.js';
export { SIGN_IN_WAIT_MS } from './sign-in-wait.js';

// Re-export the two general-purpose agent slots (D17, PLAN-v4 §6d-1)
export type {
  AgentReasoningEffort,
  AgentSlot,
  AgentSlotDraft,
  AgentSlotId,
  AgentSlotIssue,
  AgentSlotResult,
  AgentSlotSettings,
} from './agent-slots.js';
export {
  AGENT_REASONING_EFFORTS,
  AGENT_SLOT_IDS,
  AGENT_SLOT_LABELS,
  AGENT_SLOT_LIMITS,
  agentSlotDraft,
  emptyAgentSlot,
  isAgentSlotConfigured,
  parseAgentReasoningEffort,
  parseAgentSlotId,
  validateAgentSlot,
} from './agent-slots.js';

// Re-export the direct-provider capability probe adapter (wave 3)
export type {
  DirectProviderErrorCode,
  DirectProviderProbeRequest,
  DirectProviderProbeReport,
  FetchLike,
  FetchResponseLike,
} from './adapters/openai-compatible.js';
export { probeOpenAiCompatibleProvider } from './adapters/openai-compatible.js';

// The one wording for a provider usage limit, shared by the desktop broker, the Worker, the dialog and the CLI.
export { USAGE_LIMIT_MESSAGE, USAGE_LIMIT_REACHED } from './usage-limit.js';

// Re-export the fixed sign-in origins (PLAN-v4 §5, §6d), so the desktop names no remote host itself.
export {
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_ISSUER,
  CHATGPT_JWKS_URL,
  CHATGPT_RESPONSES_BASE_URL,
  CHATGPT_TOKEN_URL,
  KLING_DEFAULT_ISSUER,
  KLING_MCP_URL,
  OPENROUTER_BASE_URL,
  RUNWAY_DEFAULT_ISSUER,
  RUNWAY_MCP_URL,
} from './sign-in-endpoints.js';

// Re-export EXT-03 direct user-credential / OAuth / MCP connector consent & allowlist contract.
export type {
  ConnectorAuthScheme,
  ConnectorConsentErrorCode,
  ConnectorConsentGuard,
  ConnectorConsentPolicy,
  ConnectorFetchRequest,
  ConnectorFetchResponse,
  ConnectorUrlDecision,
} from './connector-consent.js';
export {
  ConnectorConsentError,
  createConnectorConsentGuard,
  evaluateConnectorEndpoint,
  revokeConnectorConsent,
} from './connector-consent.js';

// Re-export AI-04 external coding/creative agent discovery and no-paid-fallback routing.
export type {
  BuiltinExternalAgentId,
  DiscoverExternalAgentsOptions,
  DiscoveredExternalAgent,
  ExternalAgentDefinition,
  ExternalAgentDiagnosticCode,
  ExternalAgentDiscoveryReport,
  ExternalAgentFsProbe,
  ExternalAgentFsStat,
  ExternalAgentId,
  ExternalAgentLocalInvokeInput,
  ExternalAgentLocalInvokeResult,
  ExternalAgentRouteKind,
  ExternalAgentRouteSelection,
  ExternalAgentSlotRole,
  ExternalAgentTransport,
  InjectedExternalAgentEntry,
  SelectExternalAgentRouteInput,
} from './external-agents.js';
export {
  BUILTIN_EXTERNAL_AGENTS,
  EXTERNAL_AGENT_IDS,
  discoverInstalledExternalAgents,
  invokeExternalAgentLocal,
  readEnvSearchPaths,
  selectExternalAgentRoute,
  toExternalAgentHubConnection,
} from './external-agents.js';

// Re-export AI-05 visual generation capabilities, mask preservation, and atomic project storage.
export type {
  ImageToVideoGenerationRequest,
  MaskAwareInpaintGenerationRequest,
  MaskPreservationCheck,
  MaskPreservationEnforcement,
  ProjectMediaStorageSink,
  ProjectMediaWriteInput,
  ProjectMediaWriteReceipt,
  ReferenceGuidedGenerationRequest,
  TextToImageGenerationRequest,
  VisualGenerationAdapter,
  VisualGenerationAdapterOutput,
  VisualGenerationAspect,
  VisualGenerationBaseRequest,
  VisualGenerationCapabilityMatrix,
  VisualGenerationCapabilityOptions,
  VisualGenerationErrorCode,
  VisualGenerationMode,
  VisualGenerationModeSupport,
  VisualGenerationProvenance,
  VisualGenerationReferenceImage,
  VisualGenerationRequest,
  VisualGenerationResult,
} from './registry.generation.js';
export {
  VISUAL_GENERATION_MODES,
  createAtomicNodeProjectMediaSink,
  createInMemoryProjectMediaSink,
  enforceOutsideMaskPreservation,
  executeVisualGeneration,
  getVisualGenerationCapabilities,
  sha256HexBytes,
  verifyOutsideMaskPreservation,
} from './registry.generation.js';

// ===== V1 Backward Compatibility =====

export function createLocalWhisperProvider(
  execute: Provider['invoke'],
  modelId = 'whisper-local',
): Provider {
  return {
    manifest: { id: 'joy.local-whisper', version: 1, capabilities: ['speech.transcribe'] },
    invoke: async (capability, input) => {
      try {
        const result = await execute(capability, input);
        return {
          ...result,
          provenance: { ...result.provenance, providerId: 'joy.local-whisper', modelId },
        };
      } catch (error) {
        throw new ProviderUnavailableError(
          `local Whisper runtime unavailable: ${(error as Error).message}`,
        );
      }
    },
  };
}

export function captionDocumentFromTranscription(
  id: string,
  result: TranscriptionResult,
): CaptionDocumentV1 {
  const words = Object.fromEntries(
    result.words.map((word, index) => [`word-${index}`, { id: `word-${index}`, ...word }]),
  );
  return {
    id,
    language: result.language,
    direction: 'auto',
    speakers: result.speakers ?? [],
    words,
    segments:
      result.words.length === 0
        ? []
        : [
            {
              id: 'segment-0',
              startUs: result.words[0]!.startUs,
              endUs: result.words.at(-1)!.endUs,
              wordIds: result.words.map((_, index) => `word-${index}`),
            },
          ],
    provenance: result.provenance,
  };
}

export * from './joy-provider-capabilities.js';
