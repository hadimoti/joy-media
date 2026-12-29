import {
  buildCompactSkillDirectory,
  getCreativeSkillBody,
  renderSkillBodyForBudget,
  resolveCreativeSkillBodyId,
  searchSkillDirectory,
} from '@joy-media/agent-tools';
import type {
  JoyAgentToolBridge,
  JoyDocumentOperation,
  JoyTimelineOperation,
} from '@joy-media/joy-agent-engine';
import { JOY_CAPTION_TEMPLATES } from '@joy-media/captions-core';
import { listTransitionShaders, resolveTransitionShaderId } from '@joy-media/transition-shaders';
import { BUILTIN_PRESETS } from '@joy-media/visual-effects';
import { TEXT_TEMPLATES } from '../text-template-catalog.js';
import {
  createJoyAgentPagedContext,
  type JoyAgentContextSnapshot,
  type JoyAgentContextSnapshotInput,
  type JoyAgentLookInstanceContext,
  type JoyAgentPagedContext,
} from './context-snapshot.js';
import { isJoyAgentConversationEntityReference } from './conversation-entity-references.js';
import { validateBrowserProposal, type BrowserProposal } from './bounded-tool-loop.js';
import {
  GENERATION_ASPECTS,
  GENERATION_MAX_SECONDS,
  GENERATION_PROMPT_MAX_CHARS,
  STOCK_PROVIDER_CHOICES,
  STOCK_SEARCH_KINDS,
} from './host-tool-contract.js';
import { createLookHostRpcMethods, type PrepareLookHandler } from './look-tool-bridge.js';
import {
  HostRpcDiagnosticError,
  type HostRpcHandlerContext,
  type HostRpcJson,
  type HostRpcMethod,
  type HostRpcMethods,
} from './host-rpc.js';

/** Main-thread bridge: read frozen context and stage proposals without commit access. */
export function createJoyAgentToolBridge(
  snapshot: JoyAgentContextSnapshot,
  onPreview?: (kind: 'timeline' | 'document', count: number) => void,
): JoyAgentToolBridge {
  return {
    readProjectSummary: async () => ({
      projectId: snapshot.projectId,
      revision: snapshot.revision,
      clipCount: snapshot.clips.length,
      assetCount: snapshot.assets.length,
      omitted: snapshot.omitted,
    }),
    readSelection: async () => ({
      selectedClipIds: snapshot.selectedClipIds,
      playheadUs: snapshot.playheadUs,
    }),
    readTimelineWindow: async ({ startUs, endUs }) => ({
      clips: snapshot.clips.filter(
        (clip) => clip.startUs < endUs && clip.startUs + clip.durationUs > startUs,
      ),
    }),
    readAssetMetadata: async ({ assetIds }) => ({
      assets: snapshot.assets.filter((asset) => assetIds.includes(asset.id)),
    }),
    readStyleCatalog: async () => ({ styles: [] }),
    proposeTimelineOperations: async ({
      operations,
    }: {
      readonly operations: readonly JoyTimelineOperation[];
    }) => {
      onPreview?.('timeline', operations.length);
      return { staged: true, operationCount: operations.length, revision: snapshot.revision };
    },
    proposeDocumentOperations: async ({
      operations,
    }: {
      readonly operations: readonly JoyDocumentOperation[];
    }) => {
      onPreview?.('document', operations.length);
      return { staged: true, operationCount: operations.length, revision: snapshot.revision };
    },
    submitPlan: async () => ({ awaitingApproval: true, revision: snapshot.revision }),
  };
}

const HOST_CONTEXT_DOMAINS = [
  'overview',
  'brief',
  'tracks',
  'clips',
  'assets',
  'visual-objects',
  'titles',
  'scenes',
  'presets',
  'skills',
  'looks',
  'library',
] as const;
type HostContextDomain = (typeof HOST_CONTEXT_DOMAINS)[number];
const TRANSITION_PRESET_OPERATION_IDS = ['dissolve', 'wipe', 'slide'] as const;
const MAX_HOST_PAGE_SIZE = 32;
const JOY_CODE_SKILL_GUIDES = [
  {
    id: 'joy-code-speech-subtitles',
    name: 'Speech Subtitles',
    description: 'Speech subtitles, transcript corrections, and cue timing.',
    guidance:
      'Resolve the selected clip, language, transcript and cue range. Preserve reviewed words, negations, units and punctuation. Edit existing segments with caption.setSegmentText or caption.setSegmentTiming only when advertised. Use the Captions workflow for transcription or new cues. Check neighboring speech boundaries.',
  },
  {
    id: 'joy-code-caption-styling',
    name: 'Caption Styling',
    description: 'Readable caption styling for general, RTL, portrait, or word-timed captions.',
    guidance:
      'Preserve caption text, cue timing and burn-in. Check live presets for joy-clean, joy-rtl-classic for Persian or Arabic, or joy-karaoke-pop for requested emphasis with reliable word timing. Use caption.setTemplate only when advertised. Inspect the longest cue and lowest contrast at delivery size.',
  },
  {
    id: 'joy-code-titles-and-lower-thirds',
    name: 'Titles and Lower Thirds',
    description: 'Openers, titles, quotes, speaker IDs, lower thirds, and end slates.',
    guidance:
      'Check available presets for clean-title or rtl-editorial-title and name-role or rtl-name-role. Preserve supplied copy and interval. Use text.insertTemplate for new text or text.setContent/text.setTemplate for resolved objects only when advertised. joy.product-card is a content reference. Check glyphs and caption clearance through exit. Search local category-icon, category-ui or category-background before stock.',
  },
  {
    id: 'joy-code-cuts-and-motion',
    name: 'Cuts and Motion',
    description: 'Scoped rough cuts, transitions at real junctions, and bounded object motion.',
    guidance:
      'Use build-rough-cut when available. Resolve adjacent clips, junction, rate and handles before transition.addAtJunction. Use only runnable preset pairs and supported motion.setKeyframe bindings. Check a moving edge across both sides of the cut. For hits, check category-sfx or category-music locally first, then sync the audible attack.',
  },
  {
    id: 'joy-code-look-and-effects',
    name: 'Look and Effects',
    description: 'Living Looks, filters, text backdrops, and visual effects.',
    guidance:
      'Check looks for compatible Living Looks and existing instances. Use look_apply only when exposed and eligible. Check presets for status. Ordinary effects are editor-only. Compare highlight and shadow detail at the same time and crop. Search local category-texture, category-effects or category-background before stock. Keep unmatched targets advisory.',
  },
  {
    id: 'joy-code-format-and-delivery',
    name: 'Format and Delivery',
    description: 'Destination formats, crop planning, caption safe areas, and export checks.',
    guidance:
      'Recommend an export preset by ID and use the export UI. Crop only through a supported operation. Check a requested cover at full frame and target crop. Use verify-deliverable only when available with a readable artifact. Distinguish preview, decoded frames, playback and listening.',
  },
  {
    id: 'joy-code-asset-discovery',
    name: 'Asset Discovery',
    description:
      'Local offline Asset Library search, category tags, pack cohesion, and license checks before cloud stock.',
    guidance:
      'Check imported assets first for timeline.insertExistingAsset. Before stock_search query the local library by keyword, kind (audio, image, video) or tags (category-sfx, category-ambience, category-music, category-voice, category-icon, category-ui, category-sprite, category-background, category-illustration, category-photo, category-texture, category-effects, category-clips). Check durationUs, crop, style, CC BY attribution and Sonniss restrictions on training and redistribution. Recommend exact library displayName/id for Assets-panel import. Use Assets/3D/Look workflows for GLBs, HDRIs, PBR and LUTs. Never invent paths or import operations. Respect offline-only requests.',
  },
] as const;
const LOOK_INSTANCE_ID_PATTERN = /^look-[A-Za-z0-9][A-Za-z0-9-]{7,64}$/;
const LOOK_DEFINITION_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

/**
 * Re-assert the opaque-id shape of every Look instance at the host-RPC
 * publication boundary. The snapshot sanitized these already; repeating the
 * check here means a hand-constructed context cannot smuggle an arbitrary token
 * into a Worker response, and — crucially — a record dropped *here* is reported
 * as an omission so `overview` and `looks` never present an incomplete
 * projection as an empty one.
 */
function assertedLookInstances(context: JoyAgentPagedContext): {
  readonly instances: readonly JoyAgentLookInstanceContext[];
  readonly incomplete: boolean;
} {
  const instances = context.lookInstances.filter(
    (instance) =>
      LOOK_INSTANCE_ID_PATTERN.test(instance.instanceId) &&
      LOOK_DEFINITION_ID_PATTERN.test(instance.definitionId),
  );
  return { instances, incomplete: instances.length !== context.lookInstances.length };
}

function withLookOmission(omitted: readonly string[], incomplete: boolean): readonly string[] {
  return incomplete ? [...new Set([...omitted, 'lookInstances'])] : omitted;
}

export interface JoyAgentPreparedHostResult {
  readonly summary: string;
  readonly baseRevision: string;
  readonly changeSetId: string;
  readonly operationDigest: string;
  readonly bindingDigest: string;
  readonly operationCount: number;
}

/** The host—not the Worker—binds an observation request to one live run epoch. */
export interface JoyAgentObservationToolAuthority {
  readonly projectId: string;
  readonly revision: string;
  readonly run: HostRpcHandlerContext['run'];
}

export interface JoyAgentObservationRange {
  readonly startUs: number;
  readonly endUs: number;
}

export type JoyAgentObservationMode = 'overview' | 'focus' | 'exhaustive';
export type JoyAgentEvidenceStatus = 'running' | 'complete' | 'partial' | 'failed' | 'cancelled';

export interface JoyAgentMediaDescribeRequest {
  readonly assetId: string;
}

export interface JoyAgentMediaObserveRequest {
  readonly assetId: string;
  readonly range: JoyAgentObservationRange;
  readonly mode: JoyAgentObservationMode;
  readonly maxFrames: number;
  /** Bound on adapter-generated JSON metadata, not media bytes. */
  readonly maxMetadataBytes: number;
}

export interface JoyAgentMediaFramesRequest {
  readonly observationId: string;
  readonly cursor: number;
  readonly pageSize: number;
}

export interface JoyAgentMediaTranscriptRequest {
  readonly assetId: string;
  readonly range: JoyAgentObservationRange;
  readonly cursor: number;
  readonly pageSize: number;
}

export interface JoyAgentEvidenceReadRequest {
  readonly manifestId: string;
  readonly pageIndex: number;
}

export interface JoyAgentEvidenceCoverageRequest {
  readonly manifestId: string;
}

/** Metadata-only frame descriptor. Deliberately excludes Blob/bytes/location. */
export interface JoyAgentObservedFrameMetadata {
  readonly id: string;
  readonly actualTimeUs: number;
  readonly durationUs: number;
  readonly presentationIndex: number;
  readonly width: number;
  readonly height: number;
  readonly cacheHit: boolean;
}

/** Transcript timing metadata intentionally excludes transcript word text. */
export interface JoyAgentTranscriptWordMetadata {
  readonly id: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly confidence?: number;
  readonly speakerId?: string;
}

export interface JoyAgentEvidenceCoverageSummary {
  readonly intendedFrameCount: number;
  readonly decodedFrameCount: number;
  readonly submittedFrameCount: number;
  readonly reviewedFrameCount: number;
  readonly exhaustiveInput: boolean;
  readonly modelComprehensionGuaranteed: false;
}

export interface JoyAgentMediaDescribeResult {
  readonly assetId: string;
  readonly assetDigest: string;
  readonly kind: 'image' | 'audio' | 'video';
  readonly durationUs: number;
  readonly streamCount: number;
  readonly transcriptAvailable: boolean;
}

export interface JoyAgentMediaObserveResult {
  readonly observationId: string;
  readonly manifestId: string;
  readonly mode: JoyAgentObservationMode;
  readonly range: JoyAgentObservationRange;
  readonly status: JoyAgentEvidenceStatus;
  readonly intendedFrameCount: number;
  readonly decodedFrameCount: number;
  readonly omittedFrameCount: number;
}

export interface JoyAgentMediaFramesResult {
  readonly observationId: string;
  readonly items: readonly JoyAgentObservedFrameMetadata[];
  readonly nextCursor?: number;
}

export interface JoyAgentMediaTranscriptResult {
  readonly transcriptId: string;
  readonly assetId: string;
  readonly language: string;
  readonly range: JoyAgentObservationRange;
  readonly wordCount: number;
  /**
   * This host-query slice never sends spoken text to a model. A later
   * consent-bound adapter may expose separately sanitized content.
   */
  readonly contentAvailable: false;
  readonly items: readonly JoyAgentTranscriptWordMetadata[];
  readonly nextCursor?: number;
}

export interface JoyAgentEvidenceReadResult {
  readonly manifestId: string;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly mode: JoyAgentObservationMode;
  readonly status: JoyAgentEvidenceStatus;
  readonly intendedFrameIds: readonly string[];
  readonly decodedFrameIds: readonly string[];
  readonly submittedFrameIds: readonly string[];
  readonly reviewedFrameIds: readonly string[];
  readonly summary: JoyAgentEvidenceCoverageSummary;
}

export interface JoyAgentEvidenceCoverageResult extends JoyAgentEvidenceCoverageSummary {
  readonly manifestId: string;
  readonly mode: JoyAgentObservationMode;
  readonly status: JoyAgentEvidenceStatus;
}

/**
 * Trusted adapter seam for local evidence services. Implementations may use
 * browser workers, caches, manifests, or transcript stores internally, but
 * these methods can return only the metadata contracts declared above.
 */
export interface JoyAgentObservationToolAdapter {
  isAuthorityCurrent(authority: JoyAgentObservationToolAuthority): boolean;
  describe(
    input: JoyAgentMediaDescribeRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentMediaDescribeResult | Promise<JoyAgentMediaDescribeResult>;
  observe(
    input: JoyAgentMediaObserveRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentMediaObserveResult | Promise<JoyAgentMediaObserveResult>;
  frames(
    input: JoyAgentMediaFramesRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentMediaFramesResult | Promise<JoyAgentMediaFramesResult>;
  transcript(
    input: JoyAgentMediaTranscriptRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentMediaTranscriptResult | Promise<JoyAgentMediaTranscriptResult>;
  readEvidence(
    input: JoyAgentEvidenceReadRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentEvidenceReadResult | Promise<JoyAgentEvidenceReadResult>;
  coverage(
    input: JoyAgentEvidenceCoverageRequest,
    authority: JoyAgentObservationToolAuthority,
    signal: AbortSignal,
  ): JoyAgentEvidenceCoverageResult | Promise<JoyAgentEvidenceCoverageResult>;
}

export interface JoyAgentQcReportReadRequest {
  readonly reportId: string;
  readonly includeFindings: boolean;
}

export type JoyAgentQcFrameReviewRequest =
  | {
      readonly tool: 'media_frames_view';
      readonly reportId: string;
      readonly frameIds: readonly string[];
      readonly reason: string;
    }
  | {
      readonly tool: 'media_contact_sheet';
      readonly reportId: string;
      readonly frameIds: readonly string[];
      readonly columns: number;
    };

export interface JoyAgentQcFrameReviewSuccess {
  readonly ok: true;
  readonly analysis: string;
  readonly submittedFrameIds: readonly string[];
  /** Count of frames actually sent to the provider, including failed replies. */
  readonly framesSent: number;
}

export interface JoyAgentQcFrameReviewRefusal {
  readonly ok: false;
  readonly code:
    | 'JOY_AGENT_QC_CAPABILITY_UNAVAILABLE'
    | 'JOY_AGENT_QC_PRIVACY_BLOCKED'
    | 'JOY_AGENT_QC_CONSENT_REQUIRED'
    | 'JOY_AGENT_QC_REPORT_UNAVAILABLE'
    | 'JOY_AGENT_QC_FRAME_NOT_LISTED'
    | 'JOY_AGENT_QC_REVIEW_FAILED';
  readonly message: string;
  readonly framesSent: number;
}

/**
 * Trusted host seam for saved QC reports and frame review. Implementations
 * keep report/evidence stores local, reuse the existing consent card and
 * private one-shot transport, and return analysis text only over HostRpc.
 */
export interface JoyAgentQcToolAdapter {
  readReport(
    input: JoyAgentQcReportReadRequest,
    context: HostRpcHandlerContext,
  ): HostRpcJson | Promise<HostRpcJson>;
  isReportFrameSelectionValid(
    input: JoyAgentQcFrameReviewRequest,
    context: HostRpcHandlerContext,
  ): boolean | Promise<boolean>;
  /** Must reflect the active model's cached synthetic image-capability probe. */
  isCachedImageSupported(context: HostRpcHandlerContext): boolean | Promise<boolean>;
  isPrivacyModeAllowed(context: HostRpcHandlerContext): boolean | Promise<boolean>;
  hasApprovedConsent(
    input: JoyAgentQcFrameReviewRequest,
    context: HostRpcHandlerContext,
  ): boolean | Promise<boolean>;
  reviewFrames(
    input: JoyAgentQcFrameReviewRequest,
    context: HostRpcHandlerContext,
  ):
    | JoyAgentQcFrameReviewSuccess
    | JoyAgentQcFrameReviewRefusal
    | Promise<JoyAgentQcFrameReviewSuccess | JoyAgentQcFrameReviewRefusal>;
  /** Runs the bounded deterministic repair loop; every applied round waits for owner approval. */
  runRepair?(context: HostRpcHandlerContext): HostRpcJson | Promise<HostRpcJson>;
}

export type JoyAgentGenerationKind = 'image' | 'video';
export type JoyAgentGenerationAspect = (typeof GENERATION_ASPECTS)[number];

export interface JoyAgentGenerateMediaRequest {
  readonly kind: JoyAgentGenerationKind;
  readonly prompt: string;
  readonly aspect: JoyAgentGenerationAspect;
  readonly seconds?: number;
}

export interface JoyAgentAttachGeneratedMediaRequest {
  readonly jobId: string;
  readonly target: 'library' | 'timeline';
  readonly atSeconds?: number;
  readonly track?: string;
}

export interface JoyAgentGenerationJobOutcome {
  readonly jobId: string;
  readonly kind: JoyAgentGenerationKind;
  readonly status: 'completed' | 'failed' | 'cancelled';
}

export interface JoyAgentGenerationJobSnapshot {
  readonly id: string;
  readonly kind: JoyAgentGenerationKind;
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly state:
    | 'queued'
    | 'running'
    | 'downloading'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'abandoned-locally'
    | 'timed-out';
  readonly error?: string;
}

export interface JoyAgentGeneratedAttachResult {
  readonly assetId: string;
  readonly placed: boolean;
}

/**
 * Trusted host seam for generated media. The order is part of the contract:
 * the legacy `start` path is never called unless `requestApproval` resolved
 * true. Hosts with `enqueue` take ownership of the durable approval/job flow
 * and return immediately with an opaque request identity.
 */
export interface JoyAgentGenerationToolAdapter {
  /** The host cannot start new jobs; show this instead of an approval card. */
  readonly unavailableReason?: string;
  /** Enqueues generation outside Host RPC's bounded request lifetime. */
  enqueue?(input: JoyAgentGenerateMediaRequest, context: HostRpcHandlerContext): string;
  /** Optional desktop lifecycle surface used by the durable conversation cards. */
  status?(jobId: string): Promise<JoyAgentGenerationJobSnapshot | undefined>;
  list?(): Promise<readonly JoyAgentGenerationJobSnapshot[]>;
  cancel?(jobId: string): Promise<JoyAgentGenerationJobSnapshot | undefined>;
  /** Confirms that a completed job may be attached across runs. */
  canAttachCompletedJob?(jobId: string, context: HostRpcHandlerContext): boolean | Promise<boolean>;
  requestApproval(
    input: JoyAgentGenerateMediaRequest,
    context: HostRpcHandlerContext,
  ): boolean | Promise<boolean>;
  start(
    input: JoyAgentGenerateMediaRequest,
    context: HostRpcHandlerContext,
  ): string | Promise<string>;
  awaitJob(
    jobId: string,
    context: HostRpcHandlerContext,
  ): JoyAgentGenerationJobOutcome | Promise<JoyAgentGenerationJobOutcome>;
  /** Attaches a job this run completed (T-C06). The bridge checks the job id first. */
  attach(
    input: JoyAgentAttachGeneratedMediaRequest,
    context: HostRpcHandlerContext,
  ): JoyAgentGeneratedAttachResult | Promise<JoyAgentGeneratedAttachResult>;
}

export type JoyAgentStockSearchKind = 'all' | 'image' | 'video';
export type JoyAgentStockProviderChoice = 'all' | 'pexels' | 'pixabay' | 'unsplash' | 'coverr';

export interface JoyAgentStockSearchRequest {
  readonly query: string;
  readonly kind?: JoyAgentStockSearchKind;
  readonly provider?: JoyAgentStockProviderChoice;
  readonly limit?: number;
}

export interface JoyAgentStockImportRequest {
  readonly stockId: string;
}

export interface JoyAgentStockToolAdapter {
  search(
    request: JoyAgentStockSearchRequest,
    context: HostRpcHandlerContext,
  ): HostRpcJson | Promise<HostRpcJson>;
  importStock(
    request: JoyAgentStockImportRequest,
    context: HostRpcHandlerContext,
  ): HostRpcJson | Promise<HostRpcJson>;
}

export interface JoyAgentPlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'failed';
}

export interface JoyAgentLocalVisualToolAdapter {
  /** Optional live bridge egress metadata so `local-only` privacy mode rejects LAN WanGP in the Worker. */
  getLocalVisualTarget?(): Promise<
    | {
        readonly isLanBridge?: boolean | undefined;
        readonly dataLeavesDevice?: boolean | undefined;
      }
    | undefined
  >;
  listLocalVisualModels(
    input: {
      readonly kind?: 'all' | 'image' | 'video' | undefined;
      readonly query?: string | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
  generateLocalVisual(
    input: {
      readonly mediaKind: 'image' | 'video';
      readonly prompt: string;
      readonly modelId?: string | undefined;
      readonly templateId?: string | undefined;
      readonly aspectRatio?: string | undefined;
      readonly resolution?: string | undefined;
      readonly durationSeconds?: number | undefined;
      readonly fps?: number | undefined;
      readonly seed?: number | undefined;
      readonly negativePrompt?: string | undefined;
      readonly steps?: number | undefined;
      readonly startAssetId?: string | undefined;
      readonly endAssetId?: string | undefined;
      readonly referenceAssetIds?: readonly string[] | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
  getLocalVisualStatus(
    input: {
      readonly jobId?: string | undefined;
      readonly action?: 'status' | 'list' | 'cancel' | undefined;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
}

export interface JoyAgentHostToolBridgeOptions {
  /** Frozen, sanitized project facts retained only on the trusted main thread. */
  readonly context: JoyAgentPagedContext;
  /** Optional live checklist callback invoked when the model calls `update_plan_steps`. */
  readonly onPlanSteps?: (steps: readonly JoyAgentPlanStep[]) => void;
  /** Read-only catalog supplied by the trusted desktop host. */
  readonly readLibraryCatalog?: () => Promise<readonly JoyAgentLibraryEntry[]>;
  /**
   * Optional bounded main-process query adapter so library discovery never clones
   * the entire catalog across IPC when `desktop.asset-library.query` is available.
   */
  readonly queryLibraryCatalog?: (input: {
    readonly query?: string;
    readonly cursor: number;
    readonly pageSize: number;
  }) => Promise<{
    readonly items: readonly JoyAgentLibraryEntry[];
    readonly nextCursor?: number;
  }>;
  /**
   * The caller must use the canonical compiler and the session-owned prepared
   * change store. It returns display-safe opaque identities only.
   */
  /**
   * Required for every run that advertises `validate_proposal`. A Look-scoped
   * run omits it — `validate_proposal` stays in the method map but is never in
   * that run's allow-list, so the model cannot reach it.
   */
  readonly prepareProposal?: (
    proposal: BrowserProposal,
    context: HostRpcHandlerContext,
  ) => Promise<JoyAgentPreparedHostResult> | JoyAgentPreparedHostResult;
  /**
   * The deterministic Living Look intent handler (R2 / GAP 5). Present only for
   * a Look-scoped run; it resolves + compiles the Look and stages a reversible
   * preview through the same `validate_proposal` staging handler.
   */
  readonly prepareLook?: PrepareLookHandler;
  /** Optional until the trusted host wires a concrete local observation adapter. */
  readonly observation?: JoyAgentObservationToolAdapter;
  /** Available only on an explicitly scoped QC run. */
  readonly qc?: JoyAgentQcToolAdapter;
  /** Available only when the trusted host wires generated media (T-C04). */
  readonly generation?: JoyAgentGenerationToolAdapter;
  /** Available on Desktop host for cloud stock search & library/timeline import. */
  readonly stock?: JoyAgentStockToolAdapter;
  /** Available on Desktop host for local WanGP visual bridge tools (0 credits). */
  readonly localVisual?: JoyAgentLocalVisualToolAdapter;
  /**
   * Private host notification after a bounded source observation completes.
   * It is never serialized through Host RPC and cannot widen the model tool
   * catalog. A caller may use it to mint a short-lived Worker review lease.
   */
  readonly onObservationCompleted?: (
    result: JoyAgentMediaObserveResult,
    authority: JoyAgentObservationToolAuthority,
  ) => void | Promise<void>;
}

export interface JoyAgentLibraryEntry {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly bytes: number;
  readonly createdAt: number;
  readonly tags?: readonly string[];
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly descriptor?: {
    readonly mimeType?: string;
    readonly width?: number;
    readonly height?: number;
    readonly durationUs?: number;
  };
}

function isRecord(value: unknown): value is { readonly [key: string]: HostRpcJson } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(
  value: { readonly [key: string]: HostRpcJson },
  keys: readonly string[],
): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function diagnostic(
  code: 'JOY_AGENT_RPC_INVALID_REQUEST' | 'JOY_AGENT_RPC_CANONICAL_REJECTED',
  options: {
    readonly field?: string;
    readonly operation?: string;
    readonly compilerCode?: string;
    readonly retryable?: boolean;
  } = {},
): HostRpcDiagnosticError {
  return new HostRpcDiagnosticError({
    code,
    retryable: options.retryable ?? true,
    ...(options.operation === undefined ? {} : { operation: options.operation }),
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.compilerCode === undefined
      ? {}
      : { facts: { compilerCode: options.compilerCode } }),
  });
}

const OBSERVATION_MODES = ['overview', 'focus', 'exhaustive'] as const;
const EVIDENCE_STATUSES = ['running', 'complete', 'partial', 'failed', 'cancelled'] as const;
const MAX_OBSERVATION_RANGE_US = 6 * 60 * 60 * 1_000_000;
const MAX_OBSERVATION_TIME_US = Number.MAX_SAFE_INTEGER - MAX_OBSERVATION_RANGE_US;
const MAX_OBSERVATION_FRAMES = 512;
const MAX_OBSERVATION_METADATA_BYTES = 32 * 1024;
const MAX_OBSERVATION_PAGE_SIZE = 128;
const MAX_OBSERVATION_CURSOR = 2_097_152;
const MAX_OBSERVATION_DIMENSION = 16_384;
const MAX_EVIDENCE_FRAME_IDS_PER_PAGE = 512;
const MAX_QC_FRAME_REVIEW_SIZE = 16;
const MAX_QC_REPORT_RESULT_BYTES = 48 * 1024;
const MAX_QC_ANALYSIS_BYTES = 16 * 1024;
const SAFE_OPAQUE_IDENTIFIER =
  /^[A-Za-z0-9][A-Za-z0-9._:@=-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@=-]*)*$/;
const SAFE_LANGUAGE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,3}$/;
const SHA_256 = /^[a-f0-9]{64}$/i;
const UNSAFE_HOST_VALUE =
  /(?:\b(?:https?|file|data|blob):|\b[A-Za-z]:|(?:^|\s|=|:|\(|\[)(?:~?\/|\\\\)|(?:^|\/)\.{1,2}(?:\/|$)|\\|\b(?:api[_-]?key|authorization|bearer)\b|\b(?:sk|rk|pk)-[A-Za-z0-9])/i;

function invalidObservationRequest(field: string): never {
  throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field });
}

function exactKeysWithOptional(
  value: { readonly [key: string]: HostRpcJson },
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length >= required.length &&
    keys.length <= required.length + optional.length &&
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function readObservationRecord(
  value: HostRpcJson,
  required: readonly string[],
  optional: readonly string[] = [],
  field = 'arguments',
): { readonly [key: string]: HostRpcJson } {
  if (!isRecord(value) || !exactKeysWithOptional(value, required, optional))
    invalidObservationRequest(field);
  return value;
}

function requiredObservationField(
  record: { readonly [key: string]: HostRpcJson },
  key: string,
  field = key,
): HostRpcJson {
  const value = record[key];
  if (value === undefined) invalidObservationRequest(field);
  return value;
}

function isSafeOpaqueIdentifier(value: unknown, maxLength = 128): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    SAFE_OPAQUE_IDENTIFIER.test(value) &&
    !UNSAFE_HOST_VALUE.test(value)
  );
}

function readSafeOpaqueIdentifier(value: unknown, field: string, maxLength = 128): string {
  if (!isSafeOpaqueIdentifier(value, maxLength)) invalidObservationRequest(field);
  return value;
}

function readNonNegativeInteger(
  value: unknown,
  field: string,
  max = MAX_OBSERVATION_CURSOR,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    invalidObservationRequest(field);
  return value;
}

function readPositiveInteger(value: unknown, field: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    invalidObservationRequest(field);
  return value;
}

function parseObservationRange(value: HostRpcJson, field = 'range'): JoyAgentObservationRange {
  const record = readObservationRecord(value, ['startUs', 'endUs'], [], field);
  const startUs = readNonNegativeInteger(
    record.startUs,
    `${field}.startUs`,
    MAX_OBSERVATION_TIME_US,
  );
  const endUs = readNonNegativeInteger(record.endUs, `${field}.endUs`, MAX_OBSERVATION_TIME_US);
  if (endUs <= startUs || endUs - startUs > MAX_OBSERVATION_RANGE_US)
    invalidObservationRequest(field);
  return Object.freeze({ startUs, endUs });
}

function parseMediaDescribeArgs(value: HostRpcJson): JoyAgentMediaDescribeRequest {
  const record = readObservationRecord(value, ['assetId']);
  return Object.freeze({ assetId: readSafeOpaqueIdentifier(record.assetId, 'assetId') });
}

function parseMediaObserveArgs(value: HostRpcJson): JoyAgentMediaObserveRequest {
  const record = readObservationRecord(value, [
    'assetId',
    'range',
    'mode',
    'maxFrames',
    'maxMetadataBytes',
  ]);
  if (
    typeof record.mode !== 'string' ||
    !OBSERVATION_MODES.includes(record.mode as JoyAgentObservationMode)
  )
    invalidObservationRequest('mode');
  return Object.freeze({
    assetId: readSafeOpaqueIdentifier(record.assetId, 'assetId'),
    range: parseObservationRange(requiredObservationField(record, 'range')),
    mode: record.mode as JoyAgentObservationMode,
    maxFrames: readPositiveInteger(record.maxFrames, 'maxFrames', MAX_OBSERVATION_FRAMES),
    maxMetadataBytes: readPositiveInteger(
      record.maxMetadataBytes,
      'maxMetadataBytes',
      MAX_OBSERVATION_METADATA_BYTES,
    ),
  });
}

function parseMediaFramesArgs(value: HostRpcJson): JoyAgentMediaFramesRequest {
  const record = readObservationRecord(value, ['observationId', 'cursor', 'pageSize']);
  return Object.freeze({
    observationId: readSafeOpaqueIdentifier(record.observationId, 'observationId'),
    cursor: readNonNegativeInteger(record.cursor, 'cursor'),
    pageSize: readPositiveInteger(record.pageSize, 'pageSize', MAX_OBSERVATION_PAGE_SIZE),
  });
}

function parseMediaTranscriptArgs(value: HostRpcJson): JoyAgentMediaTranscriptRequest {
  const record = readObservationRecord(value, ['assetId', 'range', 'cursor', 'pageSize']);
  return Object.freeze({
    assetId: readSafeOpaqueIdentifier(record.assetId, 'assetId'),
    range: parseObservationRange(requiredObservationField(record, 'range')),
    cursor: readNonNegativeInteger(record.cursor, 'cursor'),
    pageSize: readPositiveInteger(record.pageSize, 'pageSize', MAX_OBSERVATION_PAGE_SIZE),
  });
}

function parseEvidenceReadArgs(value: HostRpcJson): JoyAgentEvidenceReadRequest {
  const record = readObservationRecord(value, ['manifestId', 'pageIndex']);
  return Object.freeze({
    manifestId: readSafeOpaqueIdentifier(record.manifestId, 'manifestId'),
    pageIndex: readNonNegativeInteger(record.pageIndex, 'pageIndex', MAX_OBSERVATION_CURSOR),
  });
}

function parseEvidenceCoverageArgs(value: HostRpcJson): JoyAgentEvidenceCoverageRequest {
  const record = readObservationRecord(value, ['manifestId']);
  return Object.freeze({ manifestId: readSafeOpaqueIdentifier(record.manifestId, 'manifestId') });
}

function parseQcReportReadArgs(value: HostRpcJson): JoyAgentQcReportReadRequest {
  const record = readObservationRecord(value, ['reportId', 'includeFindings']);
  if (typeof record.includeFindings !== 'boolean') invalidObservationRequest('includeFindings');
  return Object.freeze({
    reportId: readSafeOpaqueIdentifier(record.reportId, 'reportId'),
    includeFindings: record.includeFindings,
  });
}

function parseQcRepairRunArgs(value: HostRpcJson): Record<string, never> {
  readObservationRecord(value, []);
  return Object.freeze({});
}

function parseQcFrameIds(value: HostRpcJson): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > MAX_QC_FRAME_REVIEW_SIZE ||
    value.some((id) => !isSafeOpaqueIdentifier(id, 512)) ||
    new Set(value).size !== value.length
  )
    invalidObservationRequest('frameIds');
  return Object.freeze([...value] as string[]);
}

function parseQcFrameReviewArgs(
  tool: 'media_frames_view' | 'media_contact_sheet',
  value: HostRpcJson,
): JoyAgentQcFrameReviewRequest {
  if (tool === 'media_frames_view') {
    const record = readObservationRecord(value, ['reportId', 'frameIds', 'reason']);
    if (typeof record.reason !== 'string' || record.reason.length > 280)
      invalidObservationRequest('reason');
    return Object.freeze({
      tool,
      reportId: readSafeOpaqueIdentifier(record.reportId, 'reportId'),
      frameIds: parseQcFrameIds(requiredObservationField(record, 'frameIds')),
      reason: record.reason,
    });
  }
  const record = readObservationRecord(value, ['reportId', 'frameIds', 'columns']);
  const frameIds = parseQcFrameIds(requiredObservationField(record, 'frameIds'));
  return Object.freeze({
    tool,
    reportId: readSafeOpaqueIdentifier(record.reportId, 'reportId'),
    frameIds,
    columns: readPositiveInteger(
      record.columns,
      'columns',
      Math.min(MAX_QC_FRAME_REVIEW_SIZE, frameIds.length),
    ),
  });
}

function qcRefusal(
  code: JoyAgentQcFrameReviewRefusal['code'],
  message: string,
  framesSent = 0,
): JoyAgentQcFrameReviewRefusal {
  return Object.freeze({ ok: false, code, message, framesSent });
}

function safeQcText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).byteLength <= maxBytes &&
    // Keep tabs and line breaks; reject control characters and bidi overrides.
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    !/(?:\b(?:https?|file|data|blob):|\\|\b(?:api[_-]?key|authorization|bearer|cookie|headers?)\b|\b[A-Z]:\\)/i.test(
      value,
    )
  );
}

function safeQcReportJson(value: unknown, depth = 0, budget = { nodes: 0 }): value is HostRpcJson {
  budget.nodes += 1;
  if (budget.nodes > 4_096 || depth > 12) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length === 0 || safeQcText(value, 4_096);
  if (Array.isArray(value))
    return (
      value.length <= 1_024 && value.every((item) => safeQcReportJson(item, depth + 1, budget))
    );
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= 128 &&
    entries.every(
      ([key, item]) =>
        !/^(?:path|url|bytes|blob|jpeg|rgba|pixels|image|data|base64|encoded|payload)$/i.test(
          key,
        ) && safeQcReportJson(item, depth + 1, budget),
    )
  );
}

function parseQcReportResult(value: HostRpcJson): HostRpcJson {
  if (
    !safeQcReportJson(value) ||
    new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_QC_REPORT_RESULT_BYTES
  )
    return {
      ok: false,
      code: 'JOY_AGENT_QC_REPORT_UNAVAILABLE',
      message: 'The saved QC report is unavailable or contains unsupported data.',
    };
  return value;
}

function parseQcFrameReviewResult(
  value: unknown,
  input?: JoyAgentQcFrameReviewRequest,
): JoyAgentQcFrameReviewSuccess | JoyAgentQcFrameReviewRefusal {
  if (!isRecord(value))
    return qcRefusal('JOY_AGENT_QC_REVIEW_FAILED', 'JOY could not complete that frame review.');
  if (value.ok === true) {
    const ids = value.submittedFrameIds;
    if (
      !safeQcText(value.analysis, MAX_QC_ANALYSIS_BYTES) ||
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > MAX_QC_FRAME_REVIEW_SIZE ||
      ids.some((id) => !isSafeOpaqueIdentifier(id, 512)) ||
      (input !== undefined &&
        (ids.length !== input.frameIds.length ||
          ids.some((id, index) => id !== input.frameIds[index]))) ||
      value.framesSent !== (input?.frameIds.length ?? ids.length)
    )
      return qcRefusal(
        'JOY_AGENT_QC_REVIEW_FAILED',
        'JOY could not verify the frames returned by that review.',
        input?.frameIds.length ?? (Array.isArray(ids) ? ids.length : 0),
      );
    return Object.freeze({
      ok: true,
      analysis: value.analysis,
      submittedFrameIds: Object.freeze([...ids] as string[]),
      framesSent: value.framesSent,
    });
  }
  const refusalCodes: readonly string[] = [
    'JOY_AGENT_QC_CAPABILITY_UNAVAILABLE',
    'JOY_AGENT_QC_PRIVACY_BLOCKED',
    'JOY_AGENT_QC_CONSENT_REQUIRED',
    'JOY_AGENT_QC_REPORT_UNAVAILABLE',
    'JOY_AGENT_QC_FRAME_NOT_LISTED',
    'JOY_AGENT_QC_REVIEW_FAILED',
  ];
  if (
    value.ok !== false ||
    typeof value.code !== 'string' ||
    !refusalCodes.includes(value.code) ||
    !safeQcText(value.message, 512) ||
    typeof value.framesSent !== 'number' ||
    !Number.isSafeInteger(value.framesSent) ||
    value.framesSent < 0 ||
    value.framesSent > (input?.frameIds.length ?? MAX_QC_FRAME_REVIEW_SIZE)
  )
    return qcRefusal('JOY_AGENT_QC_REVIEW_FAILED', 'JOY could not complete that frame review.');
  return Object.freeze({
    ok: false,
    code: value.code as JoyAgentQcFrameReviewRefusal['code'],
    message: value.message,
    framesSent: value.framesSent,
  });
}

function readObservationResultRecord(
  value: HostRpcJson,
  required: readonly string[],
  optional: readonly string[] = [],
): { readonly [key: string]: HostRpcJson } {
  if (!isRecord(value) || !exactKeysWithOptional(value, required, optional))
    throw new RangeError('observation result has an invalid schema');
  return value;
}

function requiredObservationResultField(
  record: { readonly [key: string]: HostRpcJson },
  key: string,
): HostRpcJson {
  const value = record[key];
  if (value === undefined) throw new RangeError('observation result is missing a required field');
  return value;
}

function readResultOpaqueIdentifier(value: unknown, maxLength = 128): string {
  if (!isSafeOpaqueIdentifier(value, maxLength))
    throw new RangeError('observation result contains an unsafe identifier');
  return value;
}

function readResultNonNegativeInteger(value: unknown, max = MAX_OBSERVATION_CURSOR): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new RangeError('observation result contains an invalid count');
  return value;
}

function readResultPositiveInteger(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new RangeError('observation result contains an invalid count');
  return value;
}

function parseObservationResultRange(value: HostRpcJson): JoyAgentObservationRange {
  const record = readObservationResultRecord(value, ['startUs', 'endUs']);
  const startUs = readResultNonNegativeInteger(record.startUs, MAX_OBSERVATION_TIME_US);
  const endUs = readResultNonNegativeInteger(record.endUs, MAX_OBSERVATION_TIME_US);
  if (endUs <= startUs || endUs - startUs > MAX_OBSERVATION_RANGE_US)
    throw new RangeError('observation result contains an invalid range');
  return Object.freeze({ startUs, endUs });
}

function readObservationMode(value: unknown): JoyAgentObservationMode {
  if (typeof value !== 'string' || !OBSERVATION_MODES.includes(value as JoyAgentObservationMode))
    throw new RangeError('observation result contains an invalid mode');
  return value as JoyAgentObservationMode;
}

function readEvidenceStatus(value: unknown): JoyAgentEvidenceStatus {
  if (typeof value !== 'string' || !EVIDENCE_STATUSES.includes(value as JoyAgentEvidenceStatus))
    throw new RangeError('observation result contains an invalid status');
  return value as JoyAgentEvidenceStatus;
}

function parseMediaDescribeResult(value: HostRpcJson): JoyAgentMediaDescribeResult {
  const record = readObservationResultRecord(value, [
    'assetId',
    'assetDigest',
    'kind',
    'durationUs',
    'streamCount',
    'transcriptAvailable',
  ]);
  if (
    typeof record.assetDigest !== 'string' ||
    !SHA_256.test(record.assetDigest) ||
    (record.kind !== 'image' && record.kind !== 'audio' && record.kind !== 'video') ||
    typeof record.transcriptAvailable !== 'boolean'
  )
    throw new RangeError('observation result contains unsafe metadata');
  return Object.freeze({
    assetId: readResultOpaqueIdentifier(record.assetId),
    assetDigest: record.assetDigest.toLowerCase(),
    kind: record.kind,
    durationUs: readResultNonNegativeInteger(record.durationUs, MAX_OBSERVATION_TIME_US),
    streamCount: readResultPositiveInteger(record.streamCount, MAX_OBSERVATION_PAGE_SIZE),
    transcriptAvailable: record.transcriptAvailable,
  });
}

function parseMediaObserveResult(value: HostRpcJson): JoyAgentMediaObserveResult {
  const record = readObservationResultRecord(value, [
    'observationId',
    'manifestId',
    'mode',
    'range',
    'status',
    'intendedFrameCount',
    'decodedFrameCount',
    'omittedFrameCount',
  ]);
  const intendedFrameCount = readResultNonNegativeInteger(record.intendedFrameCount);
  const decodedFrameCount = readResultNonNegativeInteger(record.decodedFrameCount);
  const omittedFrameCount = readResultNonNegativeInteger(record.omittedFrameCount);
  if (decodedFrameCount > intendedFrameCount || omittedFrameCount > intendedFrameCount)
    throw new RangeError('observation result contains inconsistent coverage');
  return Object.freeze({
    observationId: readResultOpaqueIdentifier(record.observationId),
    manifestId: readResultOpaqueIdentifier(record.manifestId),
    mode: readObservationMode(record.mode),
    range: parseObservationResultRange(requiredObservationResultField(record, 'range')),
    status: readEvidenceStatus(record.status),
    intendedFrameCount,
    decodedFrameCount,
    omittedFrameCount,
  });
}

function parseFrameMetadata(value: HostRpcJson): JoyAgentObservedFrameMetadata {
  const record = readObservationResultRecord(value, [
    'id',
    'actualTimeUs',
    'durationUs',
    'presentationIndex',
    'width',
    'height',
    'cacheHit',
  ]);
  if (typeof record.cacheHit !== 'boolean')
    throw new RangeError('observation frame metadata is invalid');
  return Object.freeze({
    id: readResultOpaqueIdentifier(record.id, 512),
    actualTimeUs: readResultNonNegativeInteger(record.actualTimeUs, MAX_OBSERVATION_TIME_US),
    durationUs: readResultPositiveInteger(record.durationUs, MAX_OBSERVATION_TIME_US),
    presentationIndex: readResultNonNegativeInteger(record.presentationIndex),
    width: readResultPositiveInteger(record.width, MAX_OBSERVATION_DIMENSION),
    height: readResultPositiveInteger(record.height, MAX_OBSERVATION_DIMENSION),
    cacheHit: record.cacheHit,
  });
}

function parseMediaFramesResult(value: HostRpcJson): JoyAgentMediaFramesResult {
  const record = readObservationResultRecord(value, ['observationId', 'items'], ['nextCursor']);
  if (!Array.isArray(record.items) || record.items.length > MAX_OBSERVATION_PAGE_SIZE)
    throw new RangeError('observation frame page is invalid');
  const items = Object.freeze(record.items.map((item) => parseFrameMetadata(item)));
  const nextCursor =
    record.nextCursor === undefined ? undefined : readResultNonNegativeInteger(record.nextCursor);
  return Object.freeze({
    observationId: readResultOpaqueIdentifier(record.observationId),
    items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

function parseTranscriptWordMetadata(value: HostRpcJson): JoyAgentTranscriptWordMetadata {
  const record = readObservationResultRecord(
    value,
    ['id', 'startUs', 'endUs'],
    ['confidence', 'speakerId'],
  );
  const startUs = readResultNonNegativeInteger(record.startUs, MAX_OBSERVATION_TIME_US);
  const endUs = readResultNonNegativeInteger(record.endUs, MAX_OBSERVATION_TIME_US);
  if (endUs <= startUs) throw new RangeError('transcript timing metadata is invalid');
  if (
    record.confidence !== undefined &&
    (typeof record.confidence !== 'number' ||
      !Number.isFinite(record.confidence) ||
      record.confidence < 0 ||
      record.confidence > 1)
  )
    throw new RangeError('transcript confidence is invalid');
  const speakerId =
    record.speakerId === undefined ? undefined : readResultOpaqueIdentifier(record.speakerId);
  return Object.freeze({
    id: readResultOpaqueIdentifier(record.id),
    startUs,
    endUs,
    ...(record.confidence === undefined ? {} : { confidence: record.confidence }),
    ...(speakerId === undefined ? {} : { speakerId }),
  });
}

function parseMediaTranscriptResult(value: HostRpcJson): JoyAgentMediaTranscriptResult {
  const record = readObservationResultRecord(
    value,
    ['transcriptId', 'assetId', 'language', 'range', 'wordCount', 'contentAvailable', 'items'],
    ['nextCursor'],
  );
  if (
    typeof record.language !== 'string' ||
    !SAFE_LANGUAGE.test(record.language) ||
    record.contentAvailable !== false ||
    !Array.isArray(record.items) ||
    record.items.length > MAX_OBSERVATION_PAGE_SIZE
  )
    throw new RangeError('transcript metadata is invalid');
  const items = Object.freeze(record.items.map((item) => parseTranscriptWordMetadata(item)));
  const wordCount = readResultNonNegativeInteger(record.wordCount);
  if (items.length > wordCount) throw new RangeError('transcript metadata is inconsistent');
  const nextCursor =
    record.nextCursor === undefined ? undefined : readResultNonNegativeInteger(record.nextCursor);
  return Object.freeze({
    transcriptId: readResultOpaqueIdentifier(record.transcriptId),
    assetId: readResultOpaqueIdentifier(record.assetId),
    language: record.language,
    range: parseObservationResultRange(requiredObservationResultField(record, 'range')),
    wordCount,
    contentAvailable: false,
    items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

function parseFrameIds(value: HostRpcJson): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE_FRAME_IDS_PER_PAGE)
    throw new RangeError('evidence result contains an invalid frame page');
  const ids = value.map((item) => readResultOpaqueIdentifier(item, 512));
  if (new Set(ids).size !== ids.length)
    throw new RangeError('evidence result duplicates a frame id');
  return Object.freeze(ids);
}

function parseEvidenceSummary(value: HostRpcJson): JoyAgentEvidenceCoverageSummary {
  const record = readObservationResultRecord(value, [
    'intendedFrameCount',
    'decodedFrameCount',
    'submittedFrameCount',
    'reviewedFrameCount',
    'exhaustiveInput',
    'modelComprehensionGuaranteed',
  ]);
  if (typeof record.exhaustiveInput !== 'boolean' || record.modelComprehensionGuaranteed !== false)
    throw new RangeError('evidence summary is invalid');
  const intendedFrameCount = readResultNonNegativeInteger(record.intendedFrameCount);
  const decodedFrameCount = readResultNonNegativeInteger(record.decodedFrameCount);
  const submittedFrameCount = readResultNonNegativeInteger(record.submittedFrameCount);
  const reviewedFrameCount = readResultNonNegativeInteger(record.reviewedFrameCount);
  if (
    decodedFrameCount > intendedFrameCount ||
    submittedFrameCount > decodedFrameCount ||
    reviewedFrameCount > submittedFrameCount
  )
    throw new RangeError('evidence summary is inconsistent');
  return Object.freeze({
    intendedFrameCount,
    decodedFrameCount,
    submittedFrameCount,
    reviewedFrameCount,
    exhaustiveInput: record.exhaustiveInput,
    modelComprehensionGuaranteed: false,
  });
}

function parseEvidenceReadResult(value: HostRpcJson): JoyAgentEvidenceReadResult {
  const record = readObservationResultRecord(value, [
    'manifestId',
    'pageIndex',
    'pageCount',
    'mode',
    'status',
    'intendedFrameIds',
    'decodedFrameIds',
    'submittedFrameIds',
    'reviewedFrameIds',
    'summary',
  ]);
  const intendedFrameIds = parseFrameIds(
    requiredObservationResultField(record, 'intendedFrameIds'),
  );
  const decodedFrameIds = parseFrameIds(requiredObservationResultField(record, 'decodedFrameIds'));
  const submittedFrameIds = parseFrameIds(
    requiredObservationResultField(record, 'submittedFrameIds'),
  );
  const reviewedFrameIds = parseFrameIds(
    requiredObservationResultField(record, 'reviewedFrameIds'),
  );
  const intended = new Set(intendedFrameIds);
  const submitted = new Set(submittedFrameIds);
  if (
    decodedFrameIds.some((id) => !intended.has(id)) ||
    submittedFrameIds.some((id) => !intended.has(id)) ||
    reviewedFrameIds.some((id) => !submitted.has(id))
  )
    throw new RangeError('evidence result contains an invalid frame relation');
  const pageCount = readResultPositiveInteger(record.pageCount, MAX_OBSERVATION_CURSOR);
  const pageIndex = readResultNonNegativeInteger(record.pageIndex);
  if (pageIndex >= pageCount) throw new RangeError('evidence page is out of range');
  return Object.freeze({
    manifestId: readResultOpaqueIdentifier(record.manifestId),
    pageIndex,
    pageCount,
    mode: readObservationMode(record.mode),
    status: readEvidenceStatus(record.status),
    intendedFrameIds,
    decodedFrameIds,
    submittedFrameIds,
    reviewedFrameIds,
    summary: parseEvidenceSummary(requiredObservationResultField(record, 'summary')),
  });
}

function parseEvidenceCoverageResult(value: HostRpcJson): JoyAgentEvidenceCoverageResult {
  const record = readObservationResultRecord(value, [
    'manifestId',
    'mode',
    'status',
    'intendedFrameCount',
    'decodedFrameCount',
    'submittedFrameCount',
    'reviewedFrameCount',
    'exhaustiveInput',
    'modelComprehensionGuaranteed',
  ]);
  const summary = parseEvidenceSummary({
    intendedFrameCount: requiredObservationResultField(record, 'intendedFrameCount'),
    decodedFrameCount: requiredObservationResultField(record, 'decodedFrameCount'),
    submittedFrameCount: requiredObservationResultField(record, 'submittedFrameCount'),
    reviewedFrameCount: requiredObservationResultField(record, 'reviewedFrameCount'),
    exhaustiveInput: requiredObservationResultField(record, 'exhaustiveInput'),
    modelComprehensionGuaranteed: requiredObservationResultField(
      record,
      'modelComprehensionGuaranteed',
    ),
  });
  return Object.freeze({
    manifestId: readResultOpaqueIdentifier(record.manifestId),
    mode: readObservationMode(record.mode),
    status: readEvidenceStatus(record.status),
    ...summary,
  });
}

function assertMediaObserveResultWithinBudget(
  input: JoyAgentMediaObserveRequest,
  value: HostRpcJson,
): JoyAgentMediaObserveResult {
  const result = parseMediaObserveResult(value);
  const resultBytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (
    result.mode !== input.mode ||
    result.range.startUs < input.range.startUs ||
    result.range.endUs > input.range.endUs ||
    result.intendedFrameCount > input.maxFrames ||
    result.decodedFrameCount > input.maxFrames ||
    resultBytes > input.maxMetadataBytes
  )
    throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
      operation: 'media_observe',
      field: 'budget',
      retryable: false,
    });
  return result;
}

function assertMediaFramesResultWithinBudget(
  input: JoyAgentMediaFramesRequest,
  value: HostRpcJson,
): JoyAgentMediaFramesResult {
  const result = parseMediaFramesResult(value);
  if (
    result.items.length > input.pageSize ||
    (result.nextCursor !== undefined && result.nextCursor <= input.cursor)
  )
    throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
      operation: 'media_frames',
      field: 'budget',
      retryable: false,
    });
  return result;
}

function assertMediaTranscriptResultWithinBudget(
  input: JoyAgentMediaTranscriptRequest,
  value: HostRpcJson,
): JoyAgentMediaTranscriptResult {
  const result = parseMediaTranscriptResult(value);
  if (
    result.items.length > input.pageSize ||
    result.range.startUs < input.range.startUs ||
    result.range.endUs > input.range.endUs ||
    result.items.some(
      (item) => item.startUs < input.range.startUs || item.endUs > input.range.endUs,
    ) ||
    (result.nextCursor !== undefined && result.nextCursor <= input.cursor)
  )
    throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
      operation: 'media_transcript',
      field: 'budget',
      retryable: false,
    });
  return result;
}

function assertObservationAuthority(
  adapter: JoyAgentObservationToolAdapter,
  authority: JoyAgentObservationToolAuthority,
  operation: string,
): void {
  let current = false;
  try {
    current = adapter.isAuthorityCurrent(authority);
  } catch {
    current = false;
  }
  if (!current)
    throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
      operation,
      field: 'scope',
      retryable: false,
    });
}

async function executeObservationQuery<Result>(
  adapter: JoyAgentObservationToolAdapter,
  projectId: string,
  revision: string,
  context: HostRpcHandlerContext,
  operation: string,
  invoke: (authority: JoyAgentObservationToolAuthority) => Result | Promise<Result>,
): Promise<Result> {
  const authority: JoyAgentObservationToolAuthority = Object.freeze({
    projectId,
    revision,
    run: Object.freeze({ runId: context.run.runId, epoch: context.run.epoch }),
  });
  try {
    context.signal.throwIfAborted();
    assertObservationAuthority(adapter, authority, operation);
    const result = await invoke(authority);
    context.signal.throwIfAborted();
    assertObservationAuthority(adapter, authority, operation);
    return result;
  } catch (error) {
    if (error instanceof HostRpcDiagnosticError) throw error;
    if (context.signal.aborted)
      throw new HostRpcDiagnosticError({
        code: 'JOY_AGENT_RPC_CANCELLED',
        retryable: false,
        operation,
      });
    throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
      operation,
      field: 'observation',
      retryable: true,
    });
  }
}

function parseContextReadArgs(value: HostRpcJson): {
  readonly domain: HostContextDomain;
  readonly cursor: number;
  readonly pageSize: number;
  readonly query?: string;
} {
  if (!isRecord(value)) throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'arguments' });
  if (!Object.keys(value).every((key) => ['domain', 'cursor', 'pageSize', 'query'].includes(key)))
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'arguments' });
  const domain = value.domain ?? 'overview';
  const cursor = value.cursor ?? 0;
  const pageSize = value.pageSize ?? MAX_HOST_PAGE_SIZE;
  const query = value.query;
  if (
    typeof domain !== 'string' ||
    !HOST_CONTEXT_DOMAINS.includes(domain as HostContextDomain) ||
    typeof cursor !== 'number' ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    typeof pageSize !== 'number' ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_HOST_PAGE_SIZE ||
    (query !== undefined &&
      (typeof query !== 'string' || query.trim().length === 0 || query.length > 120))
  )
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'arguments' });
  return {
    domain: domain as HostContextDomain,
    cursor,
    pageSize,
    ...(query === undefined ? {} : { query: query.trim().toLowerCase() }),
  };
}

function nextPage<T extends HostRpcJson>(
  records: readonly T[],
  cursor: number,
  pageSize: number,
): { readonly items: readonly T[]; readonly nextCursor?: number } {
  const items = records
    .slice(cursor, cursor + pageSize)
    .map((record) => JSON.parse(JSON.stringify(record)) as T);
  const nextCursor = cursor + items.length;
  return {
    items,
    ...(nextCursor < records.length ? { nextCursor } : {}),
  };
}

function pageForContext(
  context: JoyAgentPagedContext,
  input: ReturnType<typeof parseContextReadArgs>,
  canPrepare: boolean,
): HostRpcJson {
  const revision = context.snapshot.revision;
  if (input.domain === 'scenes') {
    const query = input.query;
    const filtered = context.scenes.filter((scene) => {
      if (query === undefined) return true;
      return (
        scene.sceneId.toLowerCase().includes(query) ||
        scene.name.toLowerCase().includes(query) ||
        scene.cameras.some(
          (cam) => cam.id.toLowerCase().includes(query) || cam.name.toLowerCase().includes(query),
        ) ||
        scene.animations.some(
          (anim) =>
            anim.id.toLowerCase().includes(query) || anim.name.toLowerCase().includes(query),
        ) ||
        scene.objects.some(
          (obj) =>
            obj.id.toLowerCase().includes(query) ||
            obj.name.toLowerCase().includes(query) ||
            obj.kind.toLowerCase().includes(query),
        ) ||
        scene.materials.some((material) => material.toLowerCase().includes(query)) ||
        scene.usages.some((usage) => usage.clipId.toLowerCase().includes(query))
      );
    });
    const page = nextPage(
      filtered as unknown as readonly HostRpcJson[],
      input.cursor,
      input.pageSize,
    );
    return {
      projectId: context.snapshot.projectId,
      revision,
      domain: 'scenes',
      totalCount: filtered.length,
      ...page,
      ...(context.omitted.length === 0 ? {} : { omitted: [...context.omitted] }),
    };
  }
  if (input.domain === 'skills') {
    const query = input.query;
    const directory = buildCompactSkillDirectory();

    // 1. Exact creative skill body ID, `id@v1`, or legacy `joy-code-*` alias -> return bounded single body.
    if (query !== undefined) {
      if (query === 'directory' || query === 'index') {
        const indexRecords: HostRpcJson[] = directory.entries.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          version: entry.version,
          name: entry.name,
          description: entry.purpose,
          category: entry.category,
          availability: entry.availability,
          guidanceLocation: entry.guidanceLocation,
          mode: 'guidance-only',
        }));
        return {
          projectId: context.snapshot.projectId,
          revision,
          domain: 'skills',
          compactDirectory: directory.compactText,
          ...nextPage(indexRecords, input.cursor, input.pageSize),
        };
      }

      const canonicalBodyId = resolveCreativeSkillBodyId(query);
      if (canonicalBodyId !== undefined) {
        const body = getCreativeSkillBody(canonicalBodyId);
        // The resolver already validated the version. Preserve the alias-specific
        // instructions for both bare and versioned lookups.
        const guideId = query.split('@', 1)[0];
        const legacyGuide = JOY_CODE_SKILL_GUIDES.find((g) => g.id === guideId);
        if (body !== undefined) {
          const rendered = renderSkillBodyForBudget(body.id, 'standard') ?? body.compactCard;
          const record: HostRpcJson = {
            id: legacyGuide?.id ?? body.id,
            canonicalId: body.id,
            version: body.version,
            name: body.title,
            description: body.purpose,
            guidance:
              legacyGuide !== undefined
                ? `${rendered}\n\nLegacy note: ${legacyGuide.guidance}`
                : rendered,
            compactCard: body.compactCard,
            supportedOperations: [...body.supportedOperations],
            mode: 'guidance-only',
          };
          return {
            projectId: context.snapshot.projectId,
            revision,
            domain: 'skills',
            items: [record],
          };
        }
      }

      // 2. Keyword query -> preserve legacy guide matches when present, plus ranked directory matches.
      const legacyMatches = JOY_CODE_SKILL_GUIDES.filter((guide) =>
        [guide.id, guide.name, guide.description, guide.guidance].some((value) =>
          value.toLowerCase().includes(query),
        ),
      ).map((guide) => ({ ...guide, mode: 'guidance-only' }));
      const matchedEntries = searchSkillDirectory(directory, query, 3).map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        version: entry.version,
        name: entry.name,
        description: entry.purpose,
        category: entry.category,
        availability: entry.availability,
        guidanceLocation: entry.guidanceLocation,
        supportedOperations: [...entry.supportedOperations],
        mode: 'guidance-only',
      }));
      const records: HostRpcJson[] =
        legacyMatches.length > 0
          ? (legacyMatches as unknown as HostRpcJson[])
          : (matchedEntries as unknown as HostRpcJson[]);
      return {
        projectId: context.snapshot.projectId,
        revision,
        domain: 'skills',
        ...(matchedEntries.length > 0 && legacyMatches.length > 0
          ? { directoryMatches: matchedEntries as unknown as HostRpcJson[] }
          : {}),
        ...nextPage(records, input.cursor, input.pageSize),
      };
    }

    // 3. Empty query -> preserve paged legacy guides AND expose compact directory overview.
    const legacyRecords = JOY_CODE_SKILL_GUIDES.map((guide) => ({
      ...guide,
      mode: 'guidance-only',
    }));
    return {
      projectId: context.snapshot.projectId,
      revision,
      domain: 'skills',
      compactDirectory: directory.compactText,
      directoryCount: directory.entries.length,
      ...nextPage(legacyRecords, input.cursor, input.pageSize),
    };
  }
  if (input.domain === 'presets') {
    const titles = TEXT_TEMPLATES.map((template) => ({
      family: 'title',
      id: template.id,
      name: template.label,
      description: template.description,
      category: template.category,
      operations: ['text.insertTemplate', 'text.setTemplate'],
      runnable: canPrepare,
    }));
    const captions = JOY_CAPTION_TEMPLATES.map((template) => ({
      family: 'caption',
      id: template.id,
      name: template.name,
      description: template.description,
      karaoke: template.karaoke,
      operation: 'caption.setTemplate',
      runnable: canPrepare,
    }));
    const transitions = listTransitionShaders().map((transition) => {
      const operationId = TRANSITION_PRESET_OPERATION_IDS.find(
        (id) => resolveTransitionShaderId(id) === transition.id,
      );
      return {
        family: 'transition',
        id: transition.id,
        name: transition.label,
        description: transition.description,
        runnable: canPrepare && operationId !== undefined,
        ...(operationId === undefined
          ? { status: 'Available in the editor. Joy Code cannot prepare this transition.' }
          : { operation: 'transition.addAtJunction', operationId }),
      };
    });
    const effectPresets = BUILTIN_PRESETS.map((preset) => ({
      family: 'effect-preset',
      id: preset.id,
      name: preset.name,
      ...(preset.description === undefined ? {} : { description: preset.description }),
      effectIds: preset.effects.map((effect) => effect.effectId),
      runnable: false,
      status: 'Available in Effect Studio. Joy Code has no effect-preset apply operation.',
    }));
    const query = input.query;
    const records = [...titles, ...captions, ...transitions, ...effectPresets].filter(
      (preset) =>
        query === undefined ||
        [preset.family, preset.id.toLowerCase(), preset.name.toLowerCase()].some((value) =>
          value.includes(query),
        ),
    );
    return {
      projectId: context.snapshot.projectId,
      revision,
      domain: 'presets',
      ...nextPage(records, input.cursor, input.pageSize),
    };
  }
  if (input.domain === 'overview') {
    if (input.cursor !== 0 || input.query !== undefined)
      throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'cursor' });
    const overviewLooks = assertedLookInstances(context);
    // The snapshot normally performed this validation already. Repeat it at
    // the actual host-RPC publication boundary so a hand-constructed context
    // cannot smuggle arbitrary project names, text, URLs, or credentials into
    // the Worker response.
    const recentEntityReferences = (context.snapshot.recentEntityReferences ?? [])
      .filter(
        (reference) =>
          isJoyAgentConversationEntityReference(reference) &&
          reference.projectId ===
            (context.snapshot.entityReferenceProjectId ?? context.snapshot.projectId),
      )
      .map((reference) => ({
        version: reference.version,
        projectId: reference.projectId,
        executionId: reference.executionId,
        resultRevision: reference.resultRevision,
        entityId: reference.entityId,
        entityKind: reference.entityKind,
        label: reference.label,
      }));
    return {
      projectId: context.snapshot.projectId,
      revision,
      ...(context.snapshot.compositionId === undefined
        ? {}
        : { compositionId: context.snapshot.compositionId }),
      selectedClipIds: [...context.snapshot.selectedClipIds],
      playheadUs: context.snapshot.playheadUs,
      trackCount: context.trackIds.length,
      clipCount: context.clips.length,
      assetCount: context.assets.length,
      visualObjectCount: context.visualObjects.length,
      sceneCount: context.scenes.length,
      // A reopened project's applied Looks are discoverable from `overview`
      // alone: a non-zero count tells a fresh session to page the `looks`
      // domain for the instance ids / pinned pack + version / bindings /
      // overrides it needs, with no prior chat context. The count reflects the
      // boundary-re-asserted set; if any record was rejected here the `omitted`
      // list carries `lookInstances` so a zero count is never mistaken for
      // "no Look applied".
      lookInstanceCount: overviewLooks.instances.length,
      orphanedLookInstanceCount: overviewLooks.instances.filter((instance) => instance.orphaned)
        .length,
      creativeBriefAvailable: context.snapshot.creativeBrief !== undefined,
      ...(recentEntityReferences.length === 0 ? {} : { recentEntityReferences }),
      omitted: [...withLookOmission(context.omitted, overviewLooks.incomplete)],
      catalogs: {
        text: TEXT_TEMPLATES.map((template) => template.id),
        captions: JOY_CAPTION_TEMPLATES.map((template) => template.id),
        transitions: [...TRANSITION_PRESET_OPERATION_IDS],
      },
    };
  }
  if (input.domain === 'brief') {
    if (input.cursor !== 0 || input.query !== undefined)
      throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'cursor' });
    if (context.snapshot.creativeBrief === undefined)
      return { projectId: context.snapshot.projectId, revision, available: false };
    return {
      projectId: context.snapshot.projectId,
      revision,
      available: true,
      creativeBrief: JSON.parse(JSON.stringify(context.snapshot.creativeBrief)) as HostRpcJson,
    };
  }
  if (input.domain === 'looks') {
    // Boundary-re-assert every record, then apply the optional `query` (pack id
    // / instance id / pack title). A record rejected by the re-assertion is an
    // omission; a record merely filtered out by `query` is not.
    const asserted = assertedLookInstances(context);
    const instances = asserted.instances.filter(
      (instance) =>
        input.query === undefined ||
        instance.definitionId.includes(input.query) ||
        instance.instanceId.toLowerCase().includes(input.query) ||
        (instance.packTitle ?? '').toLowerCase().includes(input.query),
    );
    const page = nextPage(
      instances as unknown as readonly HostRpcJson[],
      input.cursor,
      input.pageSize,
    );
    const omitted = withLookOmission(context.omitted, asserted.incomplete);
    return {
      projectId: context.snapshot.projectId,
      revision,
      domain: 'looks',
      ...page,
      ...(omitted.length === 0 ? {} : { omitted: [...omitted] }),
    };
  }
  const source =
    input.domain === 'tracks'
      ? context.trackIds.map((id) => ({ id }))
      : input.domain === 'clips'
        ? context.clips
        : input.domain === 'assets'
          ? context.assets
          : input.domain === 'visual-objects'
            ? context.visualObjects
            : context.visualObjects.filter(
                (object) =>
                  object.text !== undefined &&
                  (input.query === undefined || object.text.toLowerCase().includes(input.query)),
              );
  const page = nextPage(source as readonly HostRpcJson[], input.cursor, input.pageSize);
  return {
    projectId: context.snapshot.projectId,
    revision,
    domain: input.domain,
    ...page,
    ...(context.omitted.length === 0 ? {} : { omitted: [...context.omitted] }),
  };
}

const SAFE_LIBRARY_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,47}$/;
const MAX_LIBRARY_TAGS_PER_ENTRY = 12;

function sanitizeLibraryTags(tags: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const cleaned: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const trimmed = tag.trim();
    if (!SAFE_LIBRARY_TAG_PATTERN.test(trimmed)) continue;
    cleaned.push(trimmed);
    if (cleaned.length >= MAX_LIBRARY_TAGS_PER_ENTRY) break;
  }
  return cleaned;
}

function scoreLibraryEntry(
  entry: {
    readonly kind: string;
    readonly displayName: string;
    readonly mimeType?: string;
    readonly tags: readonly string[];
  },
  tokens: readonly string[],
): { readonly matchedTokens: number; readonly score: number } {
  const nameLower = entry.displayName.toLowerCase();
  const kindLower = entry.kind.toLowerCase();
  const mimeLower = (entry.mimeType ?? '').toLowerCase();
  const tagsLower = entry.tags.map((tag) => tag.toLowerCase());
  const tagsJoined = tagsLower.join(' ');
  const haystack = `${nameLower} ${kindLower} ${tagsJoined} ${mimeLower}`;
  let matchedTokens = 0;
  let score = 0;
  for (const token of tokens) {
    if (!haystack.includes(token)) continue;
    matchedTokens += 1;
    if (tagsLower.some((tag) => tag === token || tag === `category-${token}`)) score += 45;
    else if (tagsJoined.includes(token)) score += 25;
    if (nameLower.startsWith(token)) score += 35;
    else if (nameLower.includes(token)) score += 22;
    if (kindLower === token) score += 20;
    if (mimeLower.includes(token)) score += 6;
  }
  return { matchedTokens, score };
}

function projectSafeLibraryEntry(entry: JoyAgentLibraryEntry): {
  readonly record: HostRpcJson;
  readonly kind: string;
  readonly displayName: string;
  readonly mimeType?: string;
  readonly tags: readonly string[];
} {
  const tags = sanitizeLibraryTags(entry.tags);
  const mimeType =
    typeof entry.mimeType === 'string'
      ? entry.mimeType
      : typeof entry.descriptor?.mimeType === 'string'
        ? entry.descriptor.mimeType
        : undefined;
  const width =
    typeof entry.width === 'number' && Number.isFinite(entry.width)
      ? entry.width
      : typeof entry.descriptor?.width === 'number' && Number.isFinite(entry.descriptor.width)
        ? entry.descriptor.width
        : undefined;
  const height =
    typeof entry.height === 'number' && Number.isFinite(entry.height)
      ? entry.height
      : typeof entry.descriptor?.height === 'number' && Number.isFinite(entry.descriptor.height)
        ? entry.descriptor.height
        : undefined;
  const durationUs =
    typeof entry.durationUs === 'number' && Number.isFinite(entry.durationUs)
      ? entry.durationUs
      : typeof entry.descriptor?.durationUs === 'number' &&
          Number.isFinite(entry.descriptor.durationUs)
        ? entry.descriptor.durationUs
        : undefined;
  return {
    record: {
      id: entry.id,
      kind: entry.kind,
      displayName: entry.displayName,
      bytes: entry.bytes,
      createdAt: entry.createdAt,
      ...(tags.length > 0 ? { tags } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(durationUs !== undefined ? { durationUs } : {}),
    },
    kind: entry.kind,
    displayName: entry.displayName,
    ...(mimeType === undefined ? {} : { mimeType }),
    tags,
  };
}

async function pageForLibrary(
  context: JoyAgentPagedContext,
  input: ReturnType<typeof parseContextReadArgs>,
  readLibraryCatalog: JoyAgentHostToolBridgeOptions['readLibraryCatalog'],
  queryLibraryCatalog?: JoyAgentHostToolBridgeOptions['queryLibraryCatalog'],
): Promise<HostRpcJson> {
  const projectId = context.snapshot.projectId;
  const revision = context.snapshot.revision;
  if (queryLibraryCatalog !== undefined) {
    try {
      const queried = await queryLibraryCatalog({
        ...(input.query === undefined ? {} : { query: input.query }),
        cursor: input.cursor,
        pageSize: input.pageSize,
      });
      const items = queried.items
        .slice(0, input.pageSize)
        .map(
          (entry) =>
            JSON.parse(JSON.stringify(projectSafeLibraryEntry(entry).record)) as HostRpcJson,
        );
      return {
        projectId,
        revision,
        domain: 'library',
        items,
        ...(typeof queried.nextCursor === 'number' ? { nextCursor: queried.nextCursor } : {}),
      };
    } catch {
      if (readLibraryCatalog === undefined) {
        return { projectId, revision, domain: 'library', items: [], unavailable: true };
      }
    }
  }
  if (readLibraryCatalog === undefined)
    return { projectId, revision, domain: 'library', items: [], unavailable: true };
  try {
    const entries = await readLibraryCatalog();
    const mapped = entries.map(projectSafeLibraryEntry);

    let records: readonly HostRpcJson[];
    const tokens =
      input.query === undefined
        ? []
        : input.query
            .normalize('NFC')
            .toLowerCase()
            .replace(/[^a-z0-9\u0600-\u06ff-]+/gi, ' ')
            .trim()
            .split(/\s+/)
            .filter((token) => token.length > 0);
    if (tokens.length === 0) {
      records = mapped.map((item) => item.record as HostRpcJson);
    } else {
      const scored = mapped
        .map((item, index) => ({
          record: item.record as HostRpcJson,
          index,
          ...scoreLibraryEntry(item, tokens),
        }))
        .filter((item) => item.matchedTokens > 0);
      const strictAnd = scored.filter((item) => item.matchedTokens === tokens.length);
      const pool = strictAnd.length > 0 ? strictAnd : scored;
      pool.sort(
        (a, b) => b.matchedTokens - a.matchedTokens || b.score - a.score || a.index - b.index,
      );
      records = pool.map((item) => item.record);
    }
    const page = nextPage(records, input.cursor, input.pageSize);
    return { projectId, revision, domain: 'library', ...page };
  } catch {
    return { projectId, revision, domain: 'library', items: [], unavailable: true };
  }
}

function parseContextPageResult(value: HostRpcJson): HostRpcJson {
  if (
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    typeof value.revision !== 'string' ||
    (value.domain !== undefined && typeof value.domain !== 'string')
  )
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'result' });
  return value;
}

function parsePreparedHostResult(value: HostRpcJson): JoyAgentPreparedHostResult {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'summary',
      'baseRevision',
      'changeSetId',
      'operationDigest',
      'bindingDigest',
      'operationCount',
    ])
  )
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'result' });
  if (
    typeof value.summary !== 'string' ||
    value.summary.length > 512 ||
    typeof value.baseRevision !== 'string' ||
    value.baseRevision.length > 256 ||
    typeof value.changeSetId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value.changeSetId) ||
    typeof value.operationDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.operationDigest) ||
    typeof value.bindingDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.bindingDigest) ||
    typeof value.operationCount !== 'number' ||
    !Number.isSafeInteger(value.operationCount) ||
    value.operationCount <= 0 ||
    value.operationCount > 32
  )
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'result' });
  return {
    summary: value.summary,
    baseRevision: value.baseRevision,
    changeSetId: value.changeSetId,
    operationDigest: value.operationDigest,
    bindingDigest: value.bindingDigest,
    operationCount: value.operationCount,
  };
}

function readNumberInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    invalidObservationRequest(field);
  return value;
}

function parseGenerateMediaArgs(value: HostRpcJson): JoyAgentGenerateMediaRequest {
  const record = readObservationRecord(value, ['kind', 'prompt', 'aspect'], ['seconds']);
  const kind = record.kind;
  if (kind !== 'image' && kind !== 'video') invalidObservationRequest('kind');
  const prompt = record.prompt;
  if (
    typeof prompt !== 'string' ||
    prompt.trim().length === 0 ||
    prompt.length > GENERATION_PROMPT_MAX_CHARS
  )
    invalidObservationRequest('prompt');
  const aspect = record.aspect;
  if (!GENERATION_ASPECTS.includes(aspect as JoyAgentGenerationAspect))
    invalidObservationRequest('aspect');
  if (record.seconds !== undefined && kind === 'image') invalidObservationRequest('seconds');
  const seconds =
    record.seconds === undefined
      ? undefined
      : readPositiveInteger(record.seconds, 'seconds', GENERATION_MAX_SECONDS);
  return Object.freeze({
    kind,
    prompt,
    aspect: aspect as JoyAgentGenerationAspect,
    ...(seconds === undefined ? {} : { seconds }),
  });
}

function parseAttachGeneratedMediaArgs(value: HostRpcJson): JoyAgentAttachGeneratedMediaRequest {
  const record = readObservationRecord(value, ['jobId', 'target'], ['atSeconds', 'track']);
  const jobId = readSafeOpaqueIdentifier(record.jobId, 'jobId');
  const target = record.target;
  if (target !== 'library' && target !== 'timeline') invalidObservationRequest('target');
  if (target === 'library' && (record.atSeconds !== undefined || record.track !== undefined))
    invalidObservationRequest('target');
  const atSeconds =
    record.atSeconds === undefined
      ? undefined
      : readNumberInRange(record.atSeconds, 'atSeconds', 0, MAX_OBSERVATION_RANGE_US / 1_000_000);
  const track =
    record.track === undefined ? undefined : readSafeOpaqueIdentifier(record.track, 'track');
  return Object.freeze({
    jobId,
    target,
    ...(atSeconds === undefined ? {} : { atSeconds }),
    ...(track === undefined ? {} : { track }),
  });
}

function generationRefusalResult(
  code: string,
  message: string,
): { readonly ok: false; readonly code: string; readonly message: string } {
  return Object.freeze({ ok: false, code, message });
}

function parseGenerationResult(value: HostRpcJson): HostRpcJson {
  if (!isRecord(value) || typeof value.ok !== 'boolean')
    throw diagnostic('JOY_AGENT_RPC_INVALID_REQUEST', { field: 'result' });
  return value;
}

/**
 * The two generation methods share one closure per run. `attach_generated_media`
 * accepts jobs this run saw complete or jobs the host separately authorizes,
 * so a model cannot place an older or foreign file by guessing an id.
 */
function createGenerationHostRpcMethods(
  adapter: JoyAgentGenerationToolAdapter,
): Readonly<Record<'generate_media' | 'attach_generated_media', HostRpcMethod<unknown, unknown>>> {
  const completedJobIds = new Set<string>();
  const generateMedia: HostRpcMethod<JoyAgentGenerateMediaRequest, HostRpcJson> = {
    parseArgs: parseGenerateMediaArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      if (adapter.enqueue !== undefined) {
        const requestId = adapter.enqueue(input, context);
        if (!isSafeOpaqueIdentifier(requestId))
          return generationRefusalResult(
            'JOY_AGENT_GENERATION_FAILED',
            'JOY could not hand the generation request to the host.',
          );
        return { ok: true, terminal: 'generation', requestId, kind: input.kind };
      }
      let approved: boolean;
      try {
        approved = (await adapter.requestApproval(input, context)) === true;
      } catch (error) {
        if (context.signal.aborted) throw error;
        return generationRefusalResult(
          'JOY_AGENT_GENERATION_FAILED',
          'JOY could not show the cost card, so nothing was sent.',
        );
      }
      context.signal.throwIfAborted();
      if (!approved)
        return generationRefusalResult(
          'JOY_AGENT_GENERATION_DECLINED',
          'The user declined the cost card. JOY made no provider request and created nothing. Do not ask again in this run unless the user asks.',
        );
      let jobId: string | undefined;
      try {
        const started = await adapter.start(input, context);
        if (!isSafeOpaqueIdentifier(started)) throw new RangeError('generation job id is invalid');
        jobId = started;
        const outcome = await adapter.awaitJob(jobId, context);
        context.signal.throwIfAborted();
        if (outcome.jobId !== jobId || outcome.kind !== input.kind)
          throw new RangeError('generation outcome does not match its job');
        if (outcome.status === 'completed') completedJobIds.add(jobId);
        return outcome.status === 'completed'
          ? { ok: true, jobId, kind: input.kind, status: outcome.status }
          : {
              ok: false,
              jobId,
              kind: input.kind,
              status: outcome.status,
              code: 'JOY_AGENT_GENERATION_FAILED',
              message: `The ${input.kind} job ${outcome.status}. Nothing was attached.`,
            };
      } catch (error) {
        if (context.signal.aborted) throw error;
        return {
          ok: false,
          ...(jobId === undefined ? {} : { jobId }),
          code: 'JOY_AGENT_GENERATION_FAILED',
          message: 'The generation job could not be completed. Nothing was attached.',
        };
      }
    },
    parseResult: parseGenerationResult,
  };
  const attachGeneratedMedia: HostRpcMethod<JoyAgentAttachGeneratedMediaRequest, HostRpcJson> = {
    parseArgs: parseAttachGeneratedMediaArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      const completedInRun = completedJobIds.has(input.jobId);
      const completedAcrossRuns =
        !completedInRun && (await adapter.canAttachCompletedJob?.(input.jobId, context)) === true;
      context.signal.throwIfAborted();
      if (!completedInRun && !completedAcrossRuns)
        return generationRefusalResult(
          'JOY_AGENT_GENERATION_JOB_UNAVAILABLE',
          'That job is not a completed generation from this run, so nothing was attached.',
        );
      try {
        const attached = await adapter.attach(input, context);
        context.signal.throwIfAborted();
        return { ok: true, assetId: attached.assetId, placed: attached.placed };
      } catch (error) {
        if (context.signal.aborted) throw error;
        return generationRefusalResult(
          'JOY_AGENT_GENERATION_ATTACH_FAILED',
          'JOY could not attach that file. The project was not changed.',
        );
      }
    },
    parseResult: parseGenerationResult,
  };
  return {
    generate_media: generateMedia as HostRpcMethod<unknown, unknown>,
    attach_generated_media: attachGeneratedMedia as HostRpcMethod<unknown, unknown>,
  };
}

function parseStockSearchArgs(value: HostRpcJson): JoyAgentStockSearchRequest {
  const record = readObservationRecord(value, ['query'], ['kind', 'provider', 'limit']);
  const queryRaw = record.query;
  if (typeof queryRaw !== 'string') invalidObservationRequest('query');
  const query = queryRaw.trim();
  if (query.length === 0 || query.length > 200) invalidObservationRequest('query');
  const kind = record.kind;
  if (kind !== undefined && !(STOCK_SEARCH_KINDS as readonly unknown[]).includes(kind)) {
    invalidObservationRequest('kind');
  }
  const provider = record.provider;
  if (
    provider !== undefined &&
    !(STOCK_PROVIDER_CHOICES as readonly unknown[]).includes(provider)
  ) {
    invalidObservationRequest('provider');
  }
  const limit =
    record.limit === undefined ? undefined : readPositiveInteger(record.limit, 'limit', 30);
  return Object.freeze({
    query,
    ...(kind === undefined ? {} : { kind: kind as JoyAgentStockSearchKind }),
    ...(provider === undefined ? {} : { provider: provider as JoyAgentStockProviderChoice }),
    ...(limit === undefined ? {} : { limit }),
  });
}

function parseStockImportArgs(value: HostRpcJson): JoyAgentStockImportRequest {
  const record = readObservationRecord(value, ['stockId'], [], 'stockId');
  const stockIdRaw = record.stockId;
  if (typeof stockIdRaw !== 'string') invalidObservationRequest('stockId');
  const stockId = stockIdRaw.trim();
  if (!/^(?:pexels|pixabay|unsplash|coverr):(?:image|video):[A-Za-z0-9_-]{1,128}$/.test(stockId)) {
    invalidObservationRequest('stockId');
  }
  return Object.freeze({ stockId });
}

function parseStockResult(value: HostRpcJson): HostRpcJson {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    // The adapter already ran and may have saved media. Never retry this as input.
    throw new HostRpcDiagnosticError({
      code: 'JOY_AGENT_RPC_INVALID_RESPONSE',
      field: 'result',
      retryable: false,
    });
  }
  return value;
}

function createStockHostRpcMethods(
  adapter: JoyAgentStockToolAdapter,
): Readonly<Record<'stock_search' | 'stock_import', HostRpcMethod<unknown, unknown>>> {
  const stockSearch: HostRpcMethod<JoyAgentStockSearchRequest, HostRpcJson> = {
    parseArgs: parseStockSearchArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      try {
        const res = await adapter.search(input, context);
        context.signal.throwIfAborted();
        return res;
      } catch (error) {
        if (context.signal.aborted) throw error;
        return {
          ok: false,
          code: 'STOCK_REQUEST_FAILED',
          message: 'Cloud stock search failed.',
        };
      }
    },
    parseResult: parseStockResult,
  };
  const stockImport: HostRpcMethod<JoyAgentStockImportRequest, HostRpcJson> = {
    parseArgs: parseStockImportArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      try {
        const res = await adapter.importStock(input, context);
        context.signal.throwIfAborted();
        return res;
      } catch (error) {
        if (context.signal.aborted) throw error;
        return {
          ok: false,
          code: 'STOCK_STORAGE_ERROR',
          message: 'Could not save the stock media asset to the local Asset Library.',
        };
      }
    },
    parseResult: parseStockResult,
  };
  return {
    stock_search: stockSearch as HostRpcMethod<unknown, unknown>,
    stock_import: stockImport as HostRpcMethod<unknown, unknown>,
  };
}

function parseOptionalBoundedString(
  record: { readonly [key: string]: HostRpcJson },
  field: string,
  maxLength: number,
  allowEmpty = false,
): string | undefined {
  const val = record[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') invalidObservationRequest(field);
  const trimmed = val.trim();
  if ((!allowEmpty && trimmed.length === 0) || trimmed.length > maxLength) {
    invalidObservationRequest(field);
  }
  return trimmed;
}

function createLocalVisualHostRpcMethods(
  adapter: JoyAgentLocalVisualToolAdapter,
): Readonly<
  Record<
    'local_visual_models' | 'local_visual_generate' | 'local_visual_status',
    HostRpcMethod<unknown, unknown>
  >
> {
  const listModels: HostRpcMethod<
    { readonly kind?: 'all' | 'image' | 'video' | undefined; readonly query?: string | undefined },
    HostRpcJson
  > = {
    parseArgs: (value) => {
      const record = readObservationRecord(value, [], ['kind', 'query']);
      const kind = record.kind;
      if (kind !== undefined && kind !== 'all' && kind !== 'image' && kind !== 'video') {
        invalidObservationRequest('kind');
      }
      const query = parseOptionalBoundedString(record, 'query', 120);
      return Object.freeze({
        ...(kind === undefined ? {} : { kind }),
        ...(query === undefined ? {} : { query }),
      });
    },
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      const res = await adapter.listLocalVisualModels(input, context.signal);
      context.signal.throwIfAborted();
      return res as HostRpcJson;
    },
    parseResult: parseStockResult,
  };
  const generate: HostRpcMethod<
    Parameters<JoyAgentLocalVisualToolAdapter['generateLocalVisual']>[0],
    HostRpcJson
  > = {
    parseArgs: (value) => {
      const record = readObservationRecord(
        value,
        ['mediaKind', 'prompt'],
        [
          'modelId',
          'templateId',
          'aspectRatio',
          'resolution',
          'durationSeconds',
          'fps',
          'seed',
          'negativePrompt',
          'steps',
          'startAssetId',
          'endAssetId',
          'referenceAssetIds',
        ],
      );
      if (record.mediaKind !== 'image' && record.mediaKind !== 'video') {
        invalidObservationRequest('mediaKind');
      }
      if (typeof record.prompt !== 'string') invalidObservationRequest('prompt');
      const prompt = record.prompt.trim();
      if (prompt.length === 0 || prompt.length > GENERATION_PROMPT_MAX_CHARS) {
        invalidObservationRequest('prompt');
      }
      const modelId = parseOptionalBoundedString(record, 'modelId', 160);
      const templateId = parseOptionalBoundedString(record, 'templateId', 160);
      const aspectRatio = parseOptionalBoundedString(record, 'aspectRatio', 32);
      const resolution = parseOptionalBoundedString(record, 'resolution', 32);
      const negativePrompt = parseOptionalBoundedString(
        record,
        'negativePrompt',
        GENERATION_PROMPT_MAX_CHARS,
        true,
      );
      const startAssetId = parseOptionalBoundedString(record, 'startAssetId', 256);
      const endAssetId = parseOptionalBoundedString(record, 'endAssetId', 256);
      const durationSeconds = record.durationSeconds;
      if (
        durationSeconds !== undefined &&
        (typeof durationSeconds !== 'number' ||
          !Number.isFinite(durationSeconds) ||
          durationSeconds < 1 ||
          durationSeconds > 60)
      ) {
        invalidObservationRequest('durationSeconds');
      }
      const fps = record.fps;
      if (
        fps !== undefined &&
        (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 1 || fps > 60)
      ) {
        invalidObservationRequest('fps');
      }
      const seed = record.seed;
      if (
        seed !== undefined &&
        (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 4_294_967_295)
      ) {
        invalidObservationRequest('seed');
      }
      const steps = record.steps;
      if (
        steps !== undefined &&
        (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 1 || steps > 200)
      ) {
        invalidObservationRequest('steps');
      }
      let referenceAssetIds: readonly string[] | undefined;
      if (record.referenceAssetIds !== undefined) {
        if (
          !Array.isArray(record.referenceAssetIds) ||
          record.referenceAssetIds.length > 8 ||
          !record.referenceAssetIds.every(
            (id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 256,
          )
        ) {
          invalidObservationRequest('referenceAssetIds');
        }
        referenceAssetIds = record.referenceAssetIds.map((id) => (id as string).trim());
      }
      return Object.freeze({
        mediaKind: record.mediaKind,
        prompt,
        ...(modelId === undefined ? {} : { modelId }),
        ...(templateId === undefined ? {} : { templateId }),
        ...(aspectRatio === undefined ? {} : { aspectRatio }),
        ...(resolution === undefined ? {} : { resolution }),
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
        ...(fps === undefined ? {} : { fps }),
        ...(seed === undefined ? {} : { seed }),
        ...(negativePrompt === undefined ? {} : { negativePrompt }),
        ...(steps === undefined ? {} : { steps }),
        ...(startAssetId === undefined ? {} : { startAssetId }),
        ...(endAssetId === undefined ? {} : { endAssetId }),
        ...(referenceAssetIds === undefined ? {} : { referenceAssetIds }),
      });
    },
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      const res = await adapter.generateLocalVisual(input, context.signal);
      context.signal.throwIfAborted();
      return res as HostRpcJson;
    },
    parseResult: parseStockResult,
  };
  const status: HostRpcMethod<
    {
      readonly jobId?: string | undefined;
      readonly action?: 'status' | 'list' | 'cancel' | undefined;
    },
    HostRpcJson
  > = {
    parseArgs: (value) => {
      const record = readObservationRecord(value, [], ['jobId', 'action']);
      const jobId = parseOptionalBoundedString(record, 'jobId', 160);
      const action = record.action;
      if (action !== undefined && action !== 'status' && action !== 'list' && action !== 'cancel') {
        invalidObservationRequest('action');
      }
      return Object.freeze({
        ...(jobId === undefined ? {} : { jobId }),
        ...(action === undefined ? {} : { action }),
      });
    },
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      const res = await adapter.getLocalVisualStatus(input, context.signal);
      context.signal.throwIfAborted();
      return res as HostRpcJson;
    },
    parseResult: parseStockResult,
  };
  return {
    local_visual_models: listModels as HostRpcMethod<unknown, unknown>,
    local_visual_generate: generate as HostRpcMethod<unknown, unknown>,
    local_visual_status: status as HostRpcMethod<unknown, unknown>,
  };
}

/**
 * Build the production host method map. The Worker sees only the returned
 * JSON pages and prepared identities; the full frozen project and canonical
 * compiler remain in this main-thread closure.
 */
export function createJoyAgentHostRpcMethods(
  options: JoyAgentHostToolBridgeOptions,
): HostRpcMethods {
  const readProjectContext: HostRpcMethod<ReturnType<typeof parseContextReadArgs>, HostRpcJson> = {
    parseArgs: parseContextReadArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      if (input.domain === 'library')
        return pageForLibrary(
          options.context,
          input,
          options.readLibraryCatalog,
          options.queryLibraryCatalog,
        );
      return pageForContext(options.context, input, options.prepareProposal !== undefined);
    },
    parseResult: parseContextPageResult,
  };
  const validateProposal: HostRpcMethod<BrowserProposal, JoyAgentPreparedHostResult> = {
    parseArgs: (value) => {
      try {
        return validateBrowserProposal(value);
      } catch {
        throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
          field: 'operations',
          compilerCode: 'JOY_AGENT_INVALID_PROPOSAL',
        });
      }
    },
    execute: async (proposal, context) => {
      context.signal.throwIfAborted();
      if (options.prepareProposal === undefined)
        throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
          field: 'operations',
          compilerCode: 'JOY_AGENT_VALIDATE_PROPOSAL_UNAVAILABLE',
          retryable: false,
        });
      try {
        return await options.prepareProposal(proposal, context);
      } catch (error) {
        if (error instanceof HostRpcDiagnosticError) throw error;
        const compilerCode =
          error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
            ? error.message
            : 'JOY_AGENT_CANONICAL_COMPILER_REJECTED';
        throw diagnostic('JOY_AGENT_RPC_CANONICAL_REJECTED', {
          field: 'operations',
          compilerCode,
        });
      }
    },
    parseResult: parsePreparedHostResult,
  };
  const qcReportRead: HostRpcMethod<JoyAgentQcReportReadRequest, HostRpcJson> = {
    parseArgs: parseQcReportReadArgs,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      const qc = options.qc;
      if (qc === undefined)
        return {
          ok: false,
          code: 'JOY_AGENT_QC_REPORT_UNAVAILABLE',
          message: 'No saved QC report is available in this JOY session.',
        };
      try {
        const result = await qc.readReport(input, context);
        context.signal.throwIfAborted();
        return result;
      } catch {
        return {
          ok: false,
          code: 'JOY_AGENT_QC_REPORT_UNAVAILABLE',
          message: 'JOY could not read that saved QC report.',
        };
      }
    },
    parseResult: parseQcReportResult,
  };
  const qcRepairRun: HostRpcMethod<Record<string, never>, HostRpcJson> = {
    parseArgs: parseQcRepairRunArgs,
    execute: async (_input, context) => {
      context.signal.throwIfAborted();
      const qc = options.qc;
      if (qc?.runRepair === undefined)
        return {
          ok: false,
          code: 'JOY_AGENT_QC_REPAIR_UNAVAILABLE',
          message: 'QC repairs are unavailable in this JOY session.',
        };
      try {
        const result = await qc.runRepair(context);
        context.signal.throwIfAborted();
        return result;
      } catch {
        return {
          ok: false,
          code: 'JOY_AGENT_QC_REPAIR_FAILED',
          message: 'JOY could not complete the QC repair check.',
        };
      }
    },
    parseResult: (value) => value,
  };
  const executeQcFrameReview = async (
    input: JoyAgentQcFrameReviewRequest,
    context: HostRpcHandlerContext,
  ): Promise<HostRpcJson> => {
    const qc = options.qc;
    if (qc === undefined)
      return qcRefusal(
        'JOY_AGENT_QC_REPORT_UNAVAILABLE',
        'Frame review is unavailable because no saved QC evidence is connected.',
      ) as unknown as HostRpcJson;
    try {
      context.signal.throwIfAborted();
      if (!(await qc.isReportFrameSelectionValid(input, context)))
        return qcRefusal(
          'JOY_AGENT_QC_FRAME_NOT_LISTED',
          'Those frame IDs are not listed by the saved QC report. No frames were sent.',
        ) as unknown as HostRpcJson;
      if (!(await qc.isCachedImageSupported(context)))
        return qcRefusal(
          'JOY_AGENT_QC_CAPABILITY_UNAVAILABLE',
          'The cached provider check does not confirm image support. No frames were sent.',
        ) as unknown as HostRpcJson;
      if (!(await qc.isPrivacyModeAllowed(context)))
        return qcRefusal(
          'JOY_AGENT_QC_PRIVACY_BLOCKED',
          'Privacy settings keep these frames on this device. No frames were sent.',
        ) as unknown as HostRpcJson;
      if (!(await qc.hasApprovedConsent(input, context)))
        return qcRefusal(
          'JOY_AGENT_QC_CONSENT_REQUIRED',
          'Approve the image review in the consent card before sending frames.',
        ) as unknown as HostRpcJson;
      const result = await qc.reviewFrames(input, context);
      context.signal.throwIfAborted();
      return parseQcFrameReviewResult(result, input) as unknown as HostRpcJson;
    } catch {
      // If the one-shot call began before it failed, charge the requested
      // frames conservatively so a provider fault cannot bypass the run cap.
      return qcRefusal(
        'JOY_AGENT_QC_REVIEW_FAILED',
        'JOY could not complete that frame review.',
        input.frameIds.length,
      ) as unknown as HostRpcJson;
    }
  };
  const qcFramesView: HostRpcMethod<JoyAgentQcFrameReviewRequest, HostRpcJson> = {
    parseArgs: (value) => parseQcFrameReviewArgs('media_frames_view', value),
    execute: executeQcFrameReview,
    parseResult: (value) => parseQcFrameReviewResult(value) as unknown as HostRpcJson,
  };
  const qcContactSheet: HostRpcMethod<JoyAgentQcFrameReviewRequest, HostRpcJson> = {
    parseArgs: (value) => parseQcFrameReviewArgs('media_contact_sheet', value),
    execute: executeQcFrameReview,
    parseResult: (value) => parseQcFrameReviewResult(value) as unknown as HostRpcJson,
  };
  const updatePlanSteps: HostRpcMethod<readonly JoyAgentPlanStep[], HostRpcJson> = {
    parseArgs: (value) => {
      if (!isRecord(value) || !Array.isArray(value.steps)) {
        throw new Error('JOY_AGENT_INVALID_PLAN_STEPS');
      }
      const allowedStatuses = new Set(['pending', 'in_progress', 'done', 'failed']);
      const parsed: JoyAgentPlanStep[] = [];
      for (let idx = 0; idx < value.steps.length && parsed.length < 8; idx += 1) {
        const raw = value.steps[idx];
        if (!isRecord(raw) || typeof raw.title !== 'string' || typeof raw.status !== 'string') {
          throw new Error('JOY_AGENT_INVALID_PLAN_STEPS');
        }
        const title = raw.title.trim().slice(0, 90);
        if (title.length < 2 || !allowedStatuses.has(raw.status)) {
          throw new Error('JOY_AGENT_INVALID_PLAN_STEPS');
        }
        parsed.push({
          id: `plan-step-${idx + 1}`,
          title,
          status: raw.status as JoyAgentPlanStep['status'],
        });
      }
      if (parsed.length < 2) throw new Error('JOY_AGENT_INVALID_PLAN_STEPS');
      return parsed;
    },
    execute: async (steps, context) => {
      context.signal.throwIfAborted();
      options.onPlanSteps?.(steps);
      return { ok: true, stepCount: steps.length };
    },
    parseResult: (value) => value as HostRpcJson,
  };
  const baseMethods = {
    read_project_context: readProjectContext as HostRpcMethod<unknown, unknown>,
    update_plan_steps: updatePlanSteps as HostRpcMethod<unknown, unknown>,
    validate_proposal: validateProposal as HostRpcMethod<unknown, unknown>,
    ...(options.qc === undefined
      ? {}
      : {
          qc_report_read: qcReportRead as HostRpcMethod<unknown, unknown>,
          qc_repair_run: qcRepairRun as HostRpcMethod<unknown, unknown>,
          media_frames_view: qcFramesView as HostRpcMethod<unknown, unknown>,
          media_contact_sheet: qcContactSheet as HostRpcMethod<unknown, unknown>,
        }),
    ...(options.prepareLook === undefined ? {} : createLookHostRpcMethods(options.prepareLook)),
    ...(options.generation === undefined ? {} : createGenerationHostRpcMethods(options.generation)),
    ...(options.stock === undefined ? {} : createStockHostRpcMethods(options.stock)),
    ...(options.localVisual === undefined
      ? {}
      : createLocalVisualHostRpcMethods(options.localVisual)),
  } as const;
  const observation = options.observation;
  if (observation === undefined) return baseMethods as HostRpcMethods;

  const projectId = options.context.snapshot.projectId;
  const revision = options.context.snapshot.revision;
  const mediaDescribe: HostRpcMethod<JoyAgentMediaDescribeRequest, JoyAgentMediaDescribeResult> = {
    parseArgs: parseMediaDescribeArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'media_describe',
        (authority) => observation.describe(input, authority, context.signal),
      ),
    parseResult: parseMediaDescribeResult,
  };
  const mediaObserve: HostRpcMethod<JoyAgentMediaObserveRequest, JoyAgentMediaObserveResult> = {
    parseArgs: parseMediaObserveArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'media_observe',
        async (authority) => {
          const result = assertMediaObserveResultWithinBudget(
            input,
            (await observation.observe(input, authority, context.signal)) as unknown as HostRpcJson,
          );
          context.signal.throwIfAborted();
          // A callback fault must not turn a successful local observation into
          // a new model-visible capability. The bounded tool result remains
          // unchanged; a future consent affordance simply stays unavailable.
          try {
            await options.onObservationCompleted?.(result, authority);
          } catch {
            // Private review registration is best effort and fail-closed.
          }
          return result;
        },
      ),
    parseResult: parseMediaObserveResult,
  };
  const mediaFrames: HostRpcMethod<JoyAgentMediaFramesRequest, JoyAgentMediaFramesResult> = {
    parseArgs: parseMediaFramesArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'media_frames',
        async (authority) =>
          assertMediaFramesResultWithinBudget(
            input,
            (await observation.frames(input, authority, context.signal)) as unknown as HostRpcJson,
          ),
      ),
    parseResult: parseMediaFramesResult,
  };
  const mediaTranscript: HostRpcMethod<
    JoyAgentMediaTranscriptRequest,
    JoyAgentMediaTranscriptResult
  > = {
    parseArgs: parseMediaTranscriptArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'media_transcript',
        async (authority) =>
          assertMediaTranscriptResultWithinBudget(
            input,
            (await observation.transcript(
              input,
              authority,
              context.signal,
            )) as unknown as HostRpcJson,
          ),
      ),
    parseResult: parseMediaTranscriptResult,
  };
  const evidenceRead: HostRpcMethod<JoyAgentEvidenceReadRequest, JoyAgentEvidenceReadResult> = {
    parseArgs: parseEvidenceReadArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'evidence_read',
        (authority) => observation.readEvidence(input, authority, context.signal),
      ),
    parseResult: parseEvidenceReadResult,
  };
  const evidenceCoverage: HostRpcMethod<
    JoyAgentEvidenceCoverageRequest,
    JoyAgentEvidenceCoverageResult
  > = {
    parseArgs: parseEvidenceCoverageArgs,
    execute: (input, context) =>
      executeObservationQuery(
        observation,
        projectId,
        revision,
        context,
        'evidence_coverage',
        (authority) => observation.coverage(input, authority, context.signal),
      ),
    parseResult: parseEvidenceCoverageResult,
  };
  return {
    ...baseMethods,
    media_describe: mediaDescribe as HostRpcMethod<unknown, unknown>,
    media_observe: mediaObserve as HostRpcMethod<unknown, unknown>,
    media_frames: mediaFrames as HostRpcMethod<unknown, unknown>,
    media_transcript: mediaTranscript as HostRpcMethod<unknown, unknown>,
    evidence_read: evidenceRead as HostRpcMethod<unknown, unknown>,
    evidence_coverage: evidenceCoverage as HostRpcMethod<unknown, unknown>,
  } as HostRpcMethods;
}

/** Convenience constructor keeps all page data frozen before the RPC host mounts. */
export function createJoyAgentHostRpcMethodsForSnapshot(
  input: JoyAgentContextSnapshotInput,
  prepareProposal: JoyAgentHostToolBridgeOptions['prepareProposal'],
  observation?: JoyAgentObservationToolAdapter,
  onObservationCompleted?: JoyAgentHostToolBridgeOptions['onObservationCompleted'],
  readLibraryCatalog?: JoyAgentHostToolBridgeOptions['readLibraryCatalog'],
  qc?: JoyAgentHostToolBridgeOptions['qc'],
  generation?: JoyAgentHostToolBridgeOptions['generation'],
  stock?: JoyAgentHostToolBridgeOptions['stock'],
  onPlanSteps?: JoyAgentHostToolBridgeOptions['onPlanSteps'],
  localVisual?: JoyAgentHostToolBridgeOptions['localVisual'],
  queryLibraryCatalog?: JoyAgentHostToolBridgeOptions['queryLibraryCatalog'],
): HostRpcMethods {
  return createJoyAgentHostRpcMethods({
    context: createJoyAgentPagedContext(input),
    ...(prepareProposal === undefined ? {} : { prepareProposal }),
    ...(observation === undefined ? {} : { observation }),
    ...(onObservationCompleted === undefined ? {} : { onObservationCompleted }),
    ...(readLibraryCatalog === undefined ? {} : { readLibraryCatalog }),
    ...(queryLibraryCatalog === undefined ? {} : { queryLibraryCatalog }),
    ...(qc === undefined ? {} : { qc }),
    ...(generation === undefined ? {} : { generation }),
    ...(stock === undefined ? {} : { stock }),
    ...(onPlanSteps === undefined ? {} : { onPlanSteps }),
    ...(localVisual === undefined ? {} : { localVisual }),
  });
}
