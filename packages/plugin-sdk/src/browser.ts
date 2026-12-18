/** Browser-safe plugin-sdk surface — no Node crypto or fs (WP-18, EXT-01). */

export type { PluginCapability, PluginSdkHost } from './api.js';
export {
  JOY_ENGINE_VERSION,
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  PluginCapabilityUnavailableError,
  createPluginSdkHost,
} from './api.js';

export type {
  PluginCompatibilityTarget,
  PluginEngineCompatibilityTarget,
  CompatibilityResult,
  EngineCompatibilityResult,
} from './compatibility.js';
export {
  checkSemverRange,
  checkPluginCompatibility,
  checkEngineCompatibility,
  isValidSemverRange,
} from './compatibility.js';

export type {
  PluginDependencyIssue,
  PluginDependencyHealth,
  PluginDependencyGraphResolution,
  ResolvePluginDependenciesOptions,
} from './dependencies.js';
export { resolvePluginDependencyGraph } from './dependencies.js';

export type {
  PluginEntrypoint,
  PluginExecutionTier,
  PluginManifestV1,
  PluginManifestIssue,
  ValidatedPluginManifest,
  ValidatePluginManifestOptions,
  PluginDependencySpec,
  PluginPermission,
  PluginEntrypointMap,
  PluginSkillContributionV1,
  PluginContributionsV1,
  ReviewedSkillPluginCatalogEntry,
  ReviewedSkillPluginValidationResult,
} from './manifest.js';
export {
  PLUGIN_ENTRYPOINTS,
  PLUGIN_EXECUTION_TIERS,
  FIRST_PARTY_SKILL_PLUGIN_CATALOG,
  REVIEWED_SKILL_PLUGIN_CATALOG,
  executionTierFor,
  isPluginPermission,
  validatePluginManifest,
  validateReviewedSkillPluginEntry,
} from './manifest.js';

export type {
  ParsedSkillFile,
  SkillFileAdvice,
  SkillFileProblems,
} from './vendor/openfilm/skill-file.js';
export {
  DESCRIPTION_KEPT,
  DESCRIPTION_MAX,
  parseSkillFile,
  skillFileProblems,
} from './vendor/openfilm/skill-file.js';

export type {
  BuildEnabledPluginSkillCatalogueOptions,
  BundledPluginSkillDocument,
  EnabledPluginSkillCatalogue,
  EnabledPluginSkillEntry,
  PluginSkillCatalogueInput,
  PluginSkillCategory,
  RequiredSkillsResult,
  SkillCatalogueEntry,
  SkillCatalogueSource,
  SkillCatalogueSourceItem,
  SkillDependencyNode,
} from './vendor/openfilm/plugin-skills.js';
export {
  CATALOGUE_HEAD,
  PLUGIN_SKILL_CATEGORIES,
  agentName,
  agentNames,
  buildEnabledPluginSkillCatalogue,
  catalogueLine,
  catalogueLines,
  catalogueOrder,
  inPersonsOrder,
  requiredSkills,
  skillCatalogue,
} from './vendor/openfilm/plugin-skills.js';

export type { PluginExecutionDecision, PluginExecutionPolicy } from './policy.js';
export { decidePluginExecution } from './policy.js';

export type {
  SandboxDenialCode,
  PluginFaultRecord,
  PluginContributionFallback,
  ContributionMountResult,
  PrincipalRecord,
  RegisteredContribution,
  SandboxNetworkDecision,
  ScopedPluginCapabilityHandle,
} from './sandbox.js';
export {
  PluginCapabilityDeniedError,
  PluginPrincipalSandboxHost,
  principalIdForPlugin,
  validateSandboxNetworkUrl,
} from './sandbox.js';

export type {
  PersonalLibraryCategory,
  PersonalLibraryCategoryDescriptor,
  AssetAttribution,
  PersonalLibraryPreview,
  PersonalLibraryAssetMetadata,
  PersonalLibraryAssetV1,
  PersonalLibraryPackEntryV1,
  PersonalLibraryPackV1,
  ImportedPersonalLibraryPackV1,
  PersonalLibraryCatalogItem,
  PersonalLibrarySearchFilter,
  PersonalLibraryPreviewResult,
  PersonalLibraryCatalogSnapshot,
  CuratedProjectExampleV1,
  RemixedProjectResult,
} from './personal-library.js';
export {
  PERSONAL_LIBRARY_CATEGORIES,
  PERSONAL_LIBRARY_CATEGORY_DESCRIPTORS,
  DEFAULT_PERSONAL_LIBRARY_ITEMS,
  DEFAULT_CURATED_PROJECT_EXAMPLES,
  PersonalLibraryCatalog,
  PersonalLibraryPathSet,
  assertPersonalLibraryPath,
  exportPersonalLibraryPackData,
  importPersonalLibraryPackData,
  hashPersonalLibraryManifestData,
  normalizeLibrarySearchText,
  matchesLibrarySearchQuery,
  createCuratedProjectExample,
  hashCuratedExampleBundle,
  remixCuratedProjectExample,
  sha256Hex,
  sha256Utf8,
  uint8ArrayToBase64,
  base64ToUint8ArrayStrict,
} from './personal-library.js';

export type {
  FirstPartyInstalledPlugin,
  FirstPartyPluginState,
  FirstPartyUpdateResult,
} from './first-party-host.js';
export { FirstPartyPluginHost } from './first-party-host.js';

export {
  DEMO_PANEL_PLUGIN_ID,
  DEMO_PANEL_MANIFEST,
  editorPluginPolicy,
  editorPluginEnablement,
} from './editor-first-party.js';

export type {
  ConnectorAuthScheme,
  ConnectorConsentErrorCode,
  ConnectorConsentGuard,
  ConnectorConsentPolicy,
  ConnectorFetchRequest,
  ConnectorFetchResponse,
  ConnectorUrlDecision,
} from './connector-guard.js';
export {
  REDACTED_CONNECTOR_SECRET,
  ConnectorConsentError,
  createConnectorConsentGuard,
  evaluateConnectorEndpoint,
  isPrivateOrInternalConnectorHost,
  redactConnectorDiagnostics,
  redactConnectorText,
  revokeConnectorConsent,
} from './connector-guard.js';

export type {
  AdobeActionOutcome,
  AdobeConnector,
  AdobeConnectorAction,
  CanvaConnector,
  CanvaDesignAttribution,
  CanvaImportedDesign,
  CanvaRepresentationKind,
  ExternalConnectorConfig,
  ExternalConnectorId,
  ExternalConnectorRoleDescriptor,
  ExternalConnectorRoleEvaluation,
  ExternalConnectorStatus,
  ExternalMcpConnector,
  FrameIoConnector,
  FrameIoProjectNote,
  NotionConnector,
  RationalTimebase,
  VimeoAllowedPrivateVisibility,
  VimeoConnector,
  VimeoOutboundDisclosure,
} from './external-connectors.js';
export {
  EXTERNAL_CONNECTOR_IDS,
  EXTERNAL_CONNECTOR_ROLES,
  classifyCanvaRepresentation,
  createAdobeConnector,
  createCanvaConnector,
  createExternalMcpConnector,
  createFrameIoConnector,
  createNotionConnector,
  createVimeoConnector,
  evaluateAllExternalConnectorRoles,
  evaluateExternalConnectorRole,
  rationalFrameToMicroseconds,
} from './external-connectors.js';

export type {
  LocalAutomationConfig,
  LocalAutomationDryRun,
  LocalAutomationEvent,
} from './local-automation.js';
export { planLocalAutomation } from './local-automation.js';
