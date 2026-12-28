import { buildTimelineCompact, type CompactGroundingBudgetTier } from './compact-grounding.js';
import {
  collectMicrosecondFields,
  createJoyEditorOperationDescriptor,
} from './editor-operation-descriptor.js';
import type { JoyMcpOperationDefinition } from './editor-operation-definition.js';
import {
  JOY_MCP_ONLY_OPERATION_DEFINITIONS,
  JOY_MCP_OPERATION_DEFINITIONS,
  listJoyEditorOperations,
  listModelVisibleJoyMcpOperationDefinitions,
} from './editor-operation-registry.js';
import type { JoyMcpOperation } from './joy-code-plan.js';
import type { JsonSchema } from './types.js';

export const JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26'] as const;
export type JoyMcpProtocolVersion = (typeof JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];
export const JOY_MCP_DEFAULT_PROTOCOL_VERSION: JoyMcpProtocolVersion = '2025-03-26';
export const JOY_MCP_HOST_VERSION = '1.2.3' as const;
export const JOY_MCP_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const JOY_MCP_MAX_BATCH_OPERATIONS = 32;

export const JOY_MCP_ERROR_CODES = {
  MCP_NOT_INITIALIZED: 'MCP_NOT_INITIALIZED',
  MCP_ALREADY_INITIALIZED: 'MCP_ALREADY_INITIALIZED',
  MCP_PROTOCOL_UNSUPPORTED: 'MCP_PROTOCOL_UNSUPPORTED',
  JOY_HOST_INCOMPATIBLE: 'JOY_HOST_INCOMPATIBLE',
  JOY_HOST_UNAVAILABLE: 'JOY_HOST_UNAVAILABLE',
  MCP_MESSAGE_TOO_LARGE: 'MCP_MESSAGE_TOO_LARGE',
  MCP_INVALID_ARGUMENTS: 'MCP_INVALID_ARGUMENTS',
  MCP_PATH_CONFINEMENT_VIOLATION: 'MCP_PATH_CONFINEMENT_VIOLATION',
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  OPERATION_VALIDATION_FAILED: 'OPERATION_VALIDATION_FAILED',
  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  JOB_NOT_CANCELLABLE: 'JOB_NOT_CANCELLABLE',
  JOB_CANCELED: 'JOB_CANCELED',
  RENDER_FAILED: 'RENDER_FAILED',
  DATABASE_LOCKED: 'DATABASE_LOCKED',
} as const;

export type JoyMcpErrorCode = (typeof JOY_MCP_ERROR_CODES)[keyof typeof JOY_MCP_ERROR_CODES];
export type JoyMcpTargetKind =
  'all' | 'clips' | 'tracks' | 'markers' | 'captions' | 'scenes' | 'objects' | 'assets' | 'stock';
export type JoyMcpStockProviderId = 'pexels' | 'pixabay' | 'unsplash' | 'coverr';
export type JoyMcpRenderPreset =
  'png' | 'rgba' | 'mp4' | 'prores' | 'headless-png' | 'headless-mp4' | 'workprint' | 'master';
export type JoyMcpRenderFormat = 'png' | 'rgba' | 'mp4' | 'prores';

type JsonObject = Record<string, unknown>;

export interface JoyMcpProjectQuery {
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly compact?: boolean;
  readonly budgetTier?: CompactGroundingBudgetTier;
}

export interface JoyMcpProjectSnapshot {
  readonly projectId: string;
  readonly title: string;
  readonly revision: string;
  readonly sourceKind: 'sqlite-native' | 'joyproj-folder' | 'json-file';
  readonly summary: {
    readonly width: number;
    readonly height: number;
    readonly fps: number;
    readonly durationUs: number;
    readonly tracksCount: number;
    readonly visualTracksCount?: number;
    readonly audioTracksCount?: number;
    readonly clipsCount: number;
    readonly captionsCount: number;
    readonly scenesCount: number;
    readonly assetsCount: number;
    readonly visualObjectsCount: number;
  };
}

export interface JoyMcpGeometrySidecarCapability {
  readonly id: 'geometry';
  readonly sidecar: 'sculta';
  readonly licenseBoundary: 'external-mit-firewall';
  readonly boundaryArtifact: 'glb-v2';
  readonly tier: 'unavailable' | 'supervised' | 'managed';
  readonly available: boolean;
  readonly configured: boolean;
  readonly networkIsolation: 'none' | 'discouraged-flags-env' | 'os-egress-policy-verified';
  readonly probesAttempted: number;
  readonly cacheHit: boolean;
  readonly executablePath?: string;
  readonly version?: string;
  readonly reasonCode?: string;
  readonly reason?: string;
  readonly maxSourceBytes: number;
  readonly maxOutputGlbBytes: number;
  readonly executionTimeoutMs: number;
  readonly note: string;
}

export const DEFAULT_UNAVAILABLE_GEOMETRY_CAPABILITY: JoyMcpGeometrySidecarCapability =
  Object.freeze({
    id: 'geometry',
    sidecar: 'sculta',
    licenseBoundary: 'external-mit-firewall',
    boundaryArtifact: 'glb-v2',
    tier: 'unavailable',
    available: false,
    configured: false,
    networkIsolation: 'none',
    probesAttempted: 0,
    cacheHit: false,
    reasonCode: 'SIDECAR_UNAVAILABLE',
    reason: 'Optional external sculta sidecar is not configured.',
    maxSourceBytes: 256 * 1024,
    maxOutputGlbBytes: 16 * 1024 * 1024,
    executionTimeoutMs: 5_000,
    note: 'Optional external sculta sidecar is disabled/unconfigured; zero probes executed. Built-in MIT presets remain available offline.',
  });

export interface JoyMcpProjectInspection extends JoyMcpProjectSnapshot {
  readonly composition: {
    readonly id: string;
    readonly width: number;
    readonly height: number;
    readonly fps: number;
    readonly durationUs: number;
  };
  readonly tracks: readonly {
    readonly id: string;
    readonly name: string;
    readonly family: 'visual' | 'audio';
    readonly enabled: boolean;
    readonly locked: boolean;
    readonly clipCount: number;
  }[];
  readonly clips: readonly {
    readonly id: string;
    readonly compositionId: string;
    readonly trackId: string;
    readonly kind: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly visualObjectId?: string;
  }[];
  readonly visualObjects: readonly {
    readonly id: string;
    readonly kind: string;
    readonly text?: string;
    readonly clipId?: string;
    readonly trackId?: string;
    readonly startUs?: number;
    readonly durationUs?: number;
  }[];
  readonly captions: readonly {
    readonly documentId: string;
    readonly clipId?: string;
    readonly segmentCount: number;
  }[];
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly nodeCount: number;
  }[];
  readonly assets: readonly {
    readonly id: string;
    readonly kind: string;
    readonly displayName: string;
  }[];
  readonly capabilities?: {
    readonly supportedOperations: readonly string[];
    readonly renderPresets: readonly string[];
    readonly supports3dScenes: boolean;
    readonly supportsHtmlScenes: boolean;
    readonly geometry?: JoyMcpGeometrySidecarCapability;
  };
  readonly sidecars?: {
    readonly geometry: JoyMcpGeometrySidecarCapability;
  };
  readonly fonts?: readonly {
    readonly id: string;
    readonly family: string;
    readonly label: string;
    readonly rtlCapable: boolean;
  }[];
  readonly compactGrounding?: string;
}

export interface JoyMcpStockProviderStatus {
  readonly id: JoyMcpStockProviderId;
  readonly label: string;
  readonly supports: readonly ('image' | 'video')[];
  readonly configured: boolean;
  readonly source: 'stored' | 'env' | 'none';
  readonly docsUrl: string;
}

export interface JoyMcpStockAssetItem {
  readonly id: string;
  readonly provider: JoyMcpStockProviderId;
  readonly providerAssetId: string;
  readonly kind: 'image' | 'video';
  readonly title: string;
  readonly author: string;
  readonly authorUrl?: string;
  readonly sourceUrl?: string;
  readonly thumbnailToken?: string;
  readonly previewToken?: string;
  readonly width: number;
  readonly height: number;
  readonly durationSec?: number;
  readonly mimeType: string;
  readonly tags: readonly string[];
}

export interface JoyMcpProjectTargetsDiscoveryResult {
  readonly projectId: string;
  readonly revision: string;
  readonly kind: Exclude<JoyMcpTargetKind, 'stock'>;
  readonly offset: number;
  readonly limit: number;
  readonly tracks: readonly {
    readonly id: string;
    readonly compositionId: string;
    readonly name: string;
    readonly family: 'visual' | 'audio';
    readonly enabled: boolean;
    readonly locked: boolean;
  }[];
  readonly clips: readonly {
    readonly id: string;
    readonly compositionId: string;
    readonly trackId: string;
    readonly kind: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly visualObjectId?: string;
  }[];
  readonly objects: readonly {
    readonly id: string;
    readonly kind: string;
    readonly text?: string;
    readonly clipId?: string;
    readonly trackId?: string;
    readonly startUs?: number;
    readonly durationUs?: number;
  }[];
  readonly markers: readonly {
    readonly id: string;
    readonly label: string;
    readonly timeUs: number;
  }[];
  readonly captions: readonly {
    readonly clipId?: string;
    readonly documentId: string;
    readonly segments: readonly {
      readonly id: string;
      readonly startUs: number;
      readonly endUs: number;
      readonly text: string;
    }[];
  }[];
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly nodes: readonly {
      readonly id: string;
      readonly name: string;
      readonly kind: string;
    }[];
  }[];
  readonly assets?: readonly {
    readonly id: string;
    readonly kind: string;
    readonly displayName: string;
  }[];
  readonly nextOffset?: number;
}

export interface JoyMcpStockTargetsDiscoveryResult {
  readonly kind: 'stock';
  readonly query: string;
  readonly mediaKind: 'all' | 'image' | 'video';
  readonly page: number;
  readonly items: readonly JoyMcpStockAssetItem[];
  readonly configuredProviders: readonly JoyMcpStockProviderId[];
  readonly providerErrors: readonly {
    readonly provider: JoyMcpStockProviderId;
    readonly message: string;
  }[];
}

export type JoyMcpTargetsDiscoveryResult =
  JoyMcpProjectTargetsDiscoveryResult | JoyMcpStockTargetsDiscoveryResult;

export interface JoyMcpEditBatchItemReceipt {
  readonly index: number;
  readonly operationKind: string;
  readonly assetId?: string;
  readonly sceneId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly trackId?: string;
}

export interface JoyMcpEditReceipt {
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly receiptId: string;
  readonly operationKind: string;
  readonly replayed: boolean;
  readonly appliedCount?: number;
  readonly results?: readonly JoyMcpEditBatchItemReceipt[];
  readonly assetId?: string;
  readonly sceneId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly trackId?: string;
  readonly sourceSha256?: string;
  readonly attributionTracked?: boolean;
  readonly attribution?: {
    readonly provider: JoyMcpStockProviderId;
    readonly author: string;
    readonly authorUrl?: string;
    readonly sourceUrl?: string;
  };
  readonly mode?: 'imported' | 'generated' | 'preset-fallback';
  readonly substitutedPreset?: string | null;
  readonly fallbackReason?: string | null;
  readonly probesAttempted?: number;
  readonly capabilityTier?: 'unavailable' | 'supervised' | 'managed';
}

export interface JoyMcpUndoReceipt {
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly undoneRevision: string;
  readonly restoredRevision: string;
  readonly receiptId: string;
  readonly replayed: boolean;
  readonly remainingUndoDepth?: number;
}

export interface JoyMcpRenderReceipt {
  readonly jobId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: JoyMcpRenderPreset;
  readonly format: JoyMcpRenderFormat;
  readonly outputPath: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly replayed: boolean;
  readonly workprintPath?: string;
  readonly workprintSha256?: string;
  readonly outputSha256?: string;
  readonly contactSheetPath?: string;
  readonly seamFrames?: readonly unknown[];
  readonly textCrops?: readonly string[];
  readonly audioPeakDb?: number;
  readonly proofFrame?: { readonly frameIndex: number; readonly path: string };
  readonly frameCount?: number;
  readonly rate?: string;
  readonly durationUs?: number;
  readonly elapsedMs?: number;
  readonly omittedSeams?: readonly unknown[];
  readonly dimensions?: { readonly width: number; readonly height: number };
  readonly videoEndPtsUs?: number;
  readonly audioChannels?: number;
  readonly audioSampleRate?: number;
  readonly avSyncOffsetUs?: number | null;
  readonly primingCompensationUs?: number;
  readonly avSyncWithinOneFrame?: boolean;
  readonly samplePts?: readonly number[];
  readonly coverage?: unknown;
  readonly checkedFrames?: readonly string[];
  readonly compositor?: string;
  readonly encoder?: string;
  readonly maxQueueDepth?: number;
  readonly excerptOnly?: boolean;
  readonly coveredRangeUs?: readonly [number, number];
  readonly programSeamInventory?: readonly unknown[];
  readonly requestDigest?: string;
}

export interface JoyMcpJobCancelReceipt {
  readonly jobId: string;
  readonly status: 'canceled';
  readonly outputPath?: string;
  readonly partialFilePresent: false;
  readonly alreadyCanceled?: boolean;
}

export interface JoyMcpSceneWriteHtmlInput {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
  readonly sceneId?: string;
  readonly title: string;
  readonly entryPath?: string;
  /** Primary HTML document content (written to entryPath, default 'index.html'). */
  readonly html: string;
  /** Optional relative sidecar files inside the scene directory (e.g. 'style.css', 'scene.js'). */
  readonly files?: Readonly<Record<string, string>>;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly startUs?: number;
  readonly durationUs: number;
  readonly trackId?: string;
  readonly transparentBackground?: boolean;
  readonly placeOnTimeline?: boolean;
}

export interface JoyMcpSceneWriteHtmlResult {
  readonly sceneId: string;
  readonly clipId: string;
  readonly visualObjectId?: string;
  readonly trackId?: string;
  readonly revision?: string;
  readonly contentRevision?: number;
  readonly replayed?: boolean;
  readonly consoleErrors: readonly string[];
  readonly missingAssets: readonly string[];
  readonly orphanedOverrideSelectors: readonly string[];
}

export interface JoyMcpSceneInspectFrameInput {
  readonly projectId: string;
  readonly sceneId: string;
  readonly timeUs: number;
  readonly width?: number;
  readonly height?: number;
  readonly visualObjectId?: string;
  readonly includeDomOverrides?: boolean;
  readonly mode?: 'scrub' | 'render';
}

export interface JoyMcpSceneInspectFrameResult {
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly consoleErrors: readonly string[];
  readonly orphanedOverrideSelectors: readonly string[];
}

export interface JoyMcpSceneToolHandlers {
  readonly writeHtmlScene?: (
    input: JoyMcpSceneWriteHtmlInput,
  ) => Promise<JoyMcpSceneWriteHtmlResult> | JoyMcpSceneWriteHtmlResult;
  readonly inspectSceneFrame?: (
    input: JoyMcpSceneInspectFrameInput,
  ) => Promise<JoyMcpSceneInspectFrameResult> | JoyMcpSceneInspectFrameResult;
  readonly bridgesStatus?: (
    input: JoyMcpBridgeStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationModels?: (
    input: JoyMcpGenerationModelsInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationSubmit?: (
    input: JoyMcpGenerationSubmitInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationStatus?: (
    input: JoyMcpGenerationStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface JoyMcpBridgeStatusInput {
  readonly probe?: boolean;
}

export interface JoyMcpGenerationModelsInput {
  readonly providerId?: 'wangp';
  readonly kind?: 'all' | 'video' | 'image';
  readonly search?: string;
  readonly limit?: number;
}

export interface JoyMcpGenerationSubmitInput {
  readonly providerId?: 'wangp';
  readonly kind: 'video' | 'image';
  readonly prompt: string;
  readonly modelId?: string;
  readonly templateId?: string;
  readonly aspectRatio?: string;
  readonly resolution?: string;
  readonly durationSeconds?: number;
  readonly fps?: number;
  readonly seed?: number;
  readonly steps?: number;
  readonly negativePrompt?: string;
  readonly startImagePath?: string;
  readonly outputPath?: string;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly idempotencyKey?: string;
  readonly awaitCompletion?: boolean;
}

export interface JoyMcpGenerationStatusInput {
  readonly providerId?: 'wangp';
  readonly jobId?: string;
  readonly action?: 'get' | 'list' | 'cancel';
  readonly limit?: number;
  readonly outputPath?: string;
  readonly downloadOnComplete?: boolean;
}

export interface JoyMcpBridgeToolHandlers {
  readonly bridgesStatus?: (
    input: JoyMcpBridgeStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationModels?: (
    input: JoyMcpGenerationModelsInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationSubmit?: (
    input: JoyMcpGenerationSubmitInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationStatus?: (
    input: JoyMcpGenerationStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface JoyMcpServerOptions {
  /** Decoupled host callbacks for HTML scene authoring & frame inspection (WP-2.1). */
  readonly sceneTools?: JoyMcpSceneToolHandlers;
  /**
   * When true, advertises `joy_scene_write_html` and `joy_scene_inspect_frame` even if
   * callbacks are omitted (calls then return a `JOY_HOST_UNAVAILABLE` tool error).
   * By default, each scene tool is registered automatically whenever its callback is provided.
   */
  readonly advertiseUnavailableSceneTools?: boolean;
  /** Decoupled host callbacks for local open-weight bridges & WanGP generation (v1.2.3). */
  readonly bridgeTools?: JoyMcpBridgeToolHandlers;
  /**
   * When true, advertises `joy_bridges_status`, `joy_generation_models`, `joy_generation_submit`,
   * and `joy_generation_status` even if callbacks are omitted (returning `JOY_HOST_UNAVAILABLE`).
   */
  readonly advertiseUnavailableBridgeTools?: boolean;
}

export interface JoyMcpHostAdapter {
  readonly hostVersion: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly platform?: string;
  readonly allowedProjectRoots: readonly string[];
  readonly allowedOutputRoots: readonly string[];
  readonly getGeometrySidecarCapability?: () =>
    Promise<JoyMcpGeometrySidecarCapability> | JoyMcpGeometrySidecarCapability;
  readonly getStockProvidersStatus?: () =>
    Promise<readonly JoyMcpStockProviderStatus[]> | readonly JoyMcpStockProviderStatus[];
  readonly resolveConfinedPath?: (
    rawPath: string,
    rootKind: 'project' | 'output',
  ) => Promise<string> | string;
  readonly openProject: (query: JoyMcpProjectQuery) => Promise<JoyMcpProjectSnapshot>;
  readonly inspectProject: (query: JoyMcpProjectQuery) => Promise<JoyMcpProjectInspection>;
  readonly discoverTargets: (
    query: JoyMcpProjectQuery & {
      readonly kind: JoyMcpTargetKind;
      readonly offset: number;
      readonly limit: number;
      readonly query?: string;
      readonly mediaKind?: 'all' | 'image' | 'video';
      readonly provider?: 'all' | JoyMcpStockProviderId;
      readonly page?: number;
    },
  ) => Promise<JoyMcpTargetsDiscoveryResult>;
  readonly applyEdit: (input: {
    readonly projectId: string;
    readonly expectedRevision: string;
    readonly idempotencyKey: string;
    readonly operation: JoyMcpOperation;
  }) => Promise<JoyMcpEditReceipt>;
  readonly applyEditBatch?: (input: {
    readonly projectId: string;
    readonly expectedRevision: string;
    readonly idempotencyKey: string;
    readonly operations: readonly JoyMcpOperation[];
  }) => Promise<JoyMcpEditReceipt>;
  readonly undoEdit: (input: {
    readonly projectId: string;
    readonly expectedRevision: string;
    readonly idempotencyKey: string;
  }) => Promise<JoyMcpUndoReceipt>;
  readonly renderProject: (input: {
    readonly projectId: string;
    readonly expectedRevision?: string;
    readonly idempotencyKey?: string;
    readonly preset: JoyMcpRenderPreset;
    readonly format: JoyMcpRenderFormat;
    readonly outputPath: string;
    readonly timeUs?: number;
    readonly async?: boolean;
    readonly startUs?: number;
    readonly endUs?: number;
    readonly width?: number;
    readonly height?: number;
    readonly quality?: 'standard' | '960x540' | 'high';
    readonly rate?: string;
    readonly proofFrameIndex?: number;
    readonly strictRange?: boolean;
    readonly deliver?: boolean;
    readonly jobId?: string;
    readonly maxWaitMs?: number;
  }) => Promise<JoyMcpRenderReceipt>;
  readonly cancelJob: (input: { readonly jobId: string }) => Promise<JoyMcpJobCancelReceipt>;
  readonly writeHtmlScene?: (
    input: JoyMcpSceneWriteHtmlInput,
  ) => Promise<JoyMcpSceneWriteHtmlResult> | JoyMcpSceneWriteHtmlResult;
  readonly inspectSceneFrame?: (
    input: JoyMcpSceneInspectFrameInput,
  ) => Promise<JoyMcpSceneInspectFrameResult> | JoyMcpSceneInspectFrameResult;
  readonly bridgesStatus?: (
    input: JoyMcpBridgeStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationModels?: (
    input: JoyMcpGenerationModelsInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationSubmit?: (
    input: JoyMcpGenerationSubmitInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly generationStatus?: (
    input: JoyMcpGenerationStatusInput,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface JoyMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint: boolean;
  };
}

export class JoyMcpError extends Error {
  constructor(
    readonly code: JoyMcpErrorCode,
    message: string,
    readonly kind: 'protocol' | 'tool' = 'tool',
    readonly rpcCode = -32602,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(scrubMcpSecrets(message));
    this.name = 'JoyMcpError';
  }
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const URL_SCHEME_RE = /(?:(?:https?|wss?|ftp|file):\/\/|\b(?:data|javascript):)/iu;
const RAW_SQL_RE =
  /(?:\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+.+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE)|ALTER\s+TABLE|UNION\s+SELECT)\b|;\s*--)/iu;
const SHELL_META_RE =
  /(?:\$\(|`|\|\||&&|;\s*(?:rm|sh|bash|curl|wget|powershell|cmd)\b|\|\s*(?:sh|bash)\b|\b(?:cmd\.exe|powershell\.exe|\/bin\/(?:sh|bash))\b)/iu;

export function scrubMcpSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._-]{6,}/giu, 'Bearer ***REDACTED***')
    .replace(/\b(?:sk|xai|ghp|AIza)[A-Za-z0-9_-]{6,}/gu, '***REDACTED***')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\s*[:=]\s*(['"]?)[^\s,'";\r\n]{4,}\2/giu,
      '$1=***REDACTED***',
    );
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isPlainRecord(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeJsonStructure(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      'Input nesting depth exceeds limit.',
      'protocol',
      -32602,
    );
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Non-finite numeric value is not permitted.',
        'protocol',
        -32602,
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'NUL bytes are not permitted.',
        'protocol',
        -32602,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 500) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Array length exceeds limit.',
        'protocol',
        -32602,
      );
    }
    for (const item of value) assertSafeJsonStructure(item, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      'Unsupported object prototype.',
      'protocol',
      -32602,
    );
  }
  const names = Object.getOwnPropertyNames(value);
  if (names.length > 200) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      'Object key count exceeds limit.',
      'protocol',
      -32602,
    );
  }
  for (const key of names) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        `Forbidden key "${key}" rejected.`,
        'protocol',
        -32602,
      );
    }
    assertSafeJsonStructure(value[key], depth + 1);
  }
}

function assertNoInjectionStrings(value: unknown, allowTextContent = false): void {
  if (typeof value === 'string') {
    if (URL_SCHEME_RE.test(value) || RAW_SQL_RE.test(value) || SHELL_META_RE.test(value)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Disallowed URL, SQL, or shell pattern in arguments.',
        'protocol',
        -32602,
      );
    }
    if (!allowTextContent && /[\r\n]/u.test(value)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Control line breaks are not permitted in identifier or path arguments.',
        'protocol',
        -32602,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoInjectionStrings(item, allowTextContent);
    return;
  }
  if (isPlainRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      assertNoInjectionStrings(k, false);
      if (k === 'html') continue;
      if (k === 'files' && isPlainRecord(v)) {
        for (const relKey of Object.keys(v)) {
          assertNoInjectionStrings(relKey, false);
        }
        continue;
      }
      const isTextLeaf =
        k === 'content' ||
        k === 'text' ||
        k === 'scultaInlineSource' ||
        k === 'prompt' ||
        k === 'negativePrompt';
      assertNoInjectionStrings(v, isTextLeaf);
    }
  }
}

function isWindowsDrivePrefix(value: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(value);
}

function normalizeLexicalPath(raw: string): {
  readonly absolute: string;
  readonly segments: readonly string[];
} {
  const forward = raw.replaceAll('\\', '/');
  const driveMatch = /^([A-Za-z]:)\/(.*)$/u.exec(forward);
  const rootPrefix = driveMatch
    ? `${driveMatch[1]!.toLowerCase()}/`
    : forward.startsWith('/')
      ? '/'
      : '';
  const body = driveMatch ? driveMatch[2]! : forward.startsWith('/') ? forward.slice(1) : forward;
  const parts = body.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  const normalized = `${rootPrefix}${parts.join('/')}`;
  return { absolute: normalized, segments: parts };
}

export function validateConfinedPathSyntax(
  rawPath: unknown,
  allowedRoots: readonly string[],
  rootKind: 'project' | 'output',
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.length > 4096) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Invalid ${rootKind} path.`,
      'protocol',
      -32602,
    );
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Path contains forbidden control characters.`,
      'protocol',
      -32602,
    );
  }
  if (
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    /^\\\\[?.][\\/]/u.test(rawPath) ||
    /^\/\/[?.]\//u.test(rawPath)
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'UNC and Windows device paths are not permitted.',
      'protocol',
      -32602,
    );
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'Drive-relative paths are not permitted.',
      'protocol',
      -32602,
    );
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(rawPath) && !isWindowsDrivePrefix(rawPath)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'URI schemes are not permitted in filesystem paths.',
      'protocol',
      -32602,
    );
  }
  const segments = rawPath.split(/[\\/]+/u);
  if (segments.some((segment) => segment === '..')) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'Path traversal segments ("..") are not permitted.',
      'protocol',
      -32602,
    );
  }
  const bodyAfterDrive = isWindowsDrivePrefix(rawPath) ? rawPath.slice(2) : rawPath;
  if (bodyAfterDrive.includes(':')) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'NTFS alternate data streams are not permitted in filesystem paths.',
      'protocol',
      -32602,
    );
  }
  for (const segment of bodyAfterDrive.split(/[\\/]+/u)) {
    if (!segment || segment === '.') continue;
    if (/[. ]$/u.test(segment)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        'Trailing dots or spaces are not permitted in path segments.',
        'protocol',
        -32602,
      );
    }
    const baseName = segment.split('.')[0]?.trim() ?? '';
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(baseName)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        'Reserved DOS device names are not permitted in filesystem paths.',
        'protocol',
        -32602,
      );
    }
  }
  if (allowedRoots.length === 0) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `No ${rootKind} confinement roots are configured.`,
      'protocol',
      -32602,
    );
  }
  const isAbs = rawPath.startsWith('/') || isWindowsDrivePrefix(rawPath);
  if (!isAbs) {
    return rawPath;
  }
  const normTarget = normalizeLexicalPath(rawPath).absolute;
  const inside = allowedRoots.some((root) => {
    const normRoot = normalizeLexicalPath(root).absolute;
    if (normTarget === normRoot) return rootKind === 'project';
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    return normTarget.startsWith(prefix);
  });
  if (!inside) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Path escapes configured ${rootKind} confinement root.`,
      'protocol',
      -32602,
    );
  }
  return rawPath;
}

function isSafeId(value: unknown, maxLen = 256): value is string {
  return typeof value === 'string' && value.length <= maxLen && SAFE_ID_RE.test(value);
}

function validateAgainstJsonSchema(
  value: unknown,
  schema: JsonSchema,
  path: string,
): string | null {
  if ('const' in schema) {
    return value === schema.const ? null : `${path} must equal ${JSON.stringify(schema.const)}`;
  }
  if ('enum' in schema && Array.isArray(schema.enum)) {
    return schema.enum.includes(value)
      ? null
      : `${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  }
  if ('anyOf' in schema && Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((sub) => validateAgainstJsonSchema(value, sub, path));
    if (branchErrors.every((err) => err !== null)) {
      return `${path} did not satisfy any valid schema branch (${branchErrors.join(' OR ')})`;
    }
  }
  if ('oneOf' in schema && Array.isArray(schema.oneOf)) {
    const branchErrors = schema.oneOf.map((sub) => validateAgainstJsonSchema(value, sub, path));
    const matches = branchErrors.filter((err) => err === null);
    if (matches.length !== 1) {
      if (matches.length > 1) {
        return `${path} matched multiple mutually exclusive schema branches`;
      }
      const uniqueErrors = [...new Set(branchErrors.filter((e): e is string => e !== null))];
      return `${path} must match one valid schema branch (${uniqueErrors.slice(0, 3).join('; ')})`;
    }
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `${path} must be a string`;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return `${path} length must be >= ${schema.minLength}`;
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return `${path} length must be <= ${schema.maxLength}`;
    }
    return null;
  }
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      return `${path} must be a safe integer`;
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
    return null;
  }
  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${path} must be a finite number`;
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
    return null;
  }
  if (schema.type === 'boolean') {
    return typeof value === 'boolean' ? null : `${path} must be a boolean`;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path} length must be <= ${schema.maxItems}`;
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateAgainstJsonSchema(
          value[i],
          schema.items as JsonSchema,
          `${path}[${i}]`,
        );
        if (err !== null) return err;
      }
    }
    return null;
  }
  if (schema.type === 'object') {
    if (!isPlainRecord(value)) return `${path} must be an object`;
    const props = isPlainRecord(schema.properties)
      ? (schema.properties as Record<string, JsonSchema>)
      : {};
    const required = Array.isArray(schema.required) ? (schema.required as readonly string[]) : [];
    for (const reqKey of required) {
      if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
        return `${path}.${reqKey} is required`;
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          return `${path}.${key} is not an allowed property`;
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, key) && value[key] !== undefined) {
        const err = validateAgainstJsonSchema(value[key], propSchema, `${path}.${key}`);
        if (err !== null) return err;
      }
    }
    return null;
  }
  if (Array.isArray(schema.required) && isPlainRecord(value)) {
    for (const reqKey of schema.required as readonly string[]) {
      if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
        return `${path}.${reqKey} is required`;
      }
    }
  }
  return null;
}

export function validateJoyMcpOperation(
  rawOperation: unknown,
  defaultOperationId = 'mcp-op',
  allowedDependencyIds?: ReadonlySet<string>,
): JoyMcpOperation {
  assertSafeJsonStructure(rawOperation);
  assertNoInjectionStrings(rawOperation, false);
  if (!isPlainRecord(rawOperation) || typeof rawOperation.kind !== 'string') {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'Operation must be an object with a registered kind.',
      'protocol',
      -32602,
    );
  }
  const normalizedKind =
    rawOperation.kind === 'track.create' ? 'timeline.addTrack' : rawOperation.kind;
  const definition: JoyMcpOperationDefinition | undefined = JOY_MCP_OPERATION_DEFINITIONS.find(
    (entry) => entry.kind === normalizedKind,
  );
  if (definition === undefined || definition.evidence.status !== 'verified') {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      `Operation kind "${rawOperation.kind}" is not registered for MCP execution.`,
      'protocol',
      -32602,
    );
  }
  const candidate: JsonObject = {
    ...(Object.hasOwn(rawOperation, 'id') ? {} : { id: defaultOperationId }),
    ...(Object.hasOwn(rawOperation, 'dependsOn') ? {} : { dependsOn: [] }),
    ...rawOperation,
    kind: normalizedKind,
  };
  if (candidate.kind === 'scene.importAndPlace') {
    const isHtmlSceneInput =
      candidate.html !== undefined ||
      candidate.files !== undefined ||
      candidate.sceneDir !== undefined ||
      candidate.htmlPath !== undefined ||
      candidate.filePath !== undefined ||
      candidate.path !== undefined;
    if (isHtmlSceneInput) {
      if (candidate.targetTrack === undefined) {
        candidate.targetTrack =
          typeof candidate.trackId === 'string' && candidate.trackId.trim().length > 0
            ? candidate.trackId.trim()
            : 'new-visual-track';
      }
      if (candidate.startUs === undefined) {
        candidate.startUs = 0;
      }
      if (candidate.durationUs === undefined) {
        candidate.durationUs = 5_000_000;
      }
    }
  }
  if (
    candidate.kind === 'text.insertTemplate' &&
    candidate.placementPreset === undefined &&
    (candidate.xPx !== undefined || candidate.yPx !== undefined)
  ) {
    candidate.placementPreset = 'center';
  } else if (candidate.kind === 'text.insertTemplate' && candidate.placementPreset === undefined) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'operation.placementPreset is required unless numeric xPx or yPx is provided.',
      'protocol',
      -32602,
    );
  }
  // Normalize unambiguous motion binding shorthand `{ objectId, property }` -> canonical binding.
  if (
    (candidate.kind === 'motion.setKeyframe' || candidate.kind === 'motion.removeKeyframe') &&
    isPlainRecord(candidate.binding)
  ) {
    const rawBinding = candidate.binding;
    const hasShorthand =
      Object.hasOwn(rawBinding, 'objectId') || Object.hasOwn(rawBinding, 'property');
    const hasCanonicalOwner =
      Object.hasOwn(rawBinding, 'ownerId') || Object.hasOwn(rawBinding, 'ownerRef');
    if (hasShorthand && !hasCanonicalOwner && !Object.hasOwn(rawBinding, 'ownerKind')) {
      const normalizedBinding: JsonObject = {};
      if (typeof rawBinding.objectId === 'string') {
        normalizedBinding.ownerKind = 'visual-object';
        normalizedBinding.ownerId = rawBinding.objectId;
      }
      if (typeof rawBinding.propertyId === 'string') {
        normalizedBinding.propertyId = rawBinding.propertyId;
      } else if (typeof rawBinding.property === 'string') {
        normalizedBinding.propertyId = rawBinding.property;
      }
      normalizedBinding.timeDomain =
        typeof rawBinding.timeDomain === 'string' ? rawBinding.timeDomain : 'composition';
      // Copy any unexpected keys through so strict validation still rejects them.
      for (const [key, val] of Object.entries(rawBinding)) {
        if (!['objectId', 'property', 'propertyId', 'timeDomain'].includes(key)) {
          normalizedBinding[key] = val;
        }
      }
      candidate.binding = normalizedBinding;
    }
  }
  const schemaErr = validateAgainstJsonSchema(candidate, definition.modelInputSchema, 'operation');
  if (schemaErr !== null) {
    const hint =
      candidate.kind === 'motion.setKeyframe'
        ? ' Expected binding: { ownerKind: "visual-object", ownerId: "<id>", propertyId: "<opacity|x|y|scaleX|scaleY|rotationDeg|text.gradientPhase|text.gradientAngleDeg>", timeDomain: "composition" } and key: { kind: "scalar"|"angle"|"hue", timeUs: <int>=0, value: <number>, interpolation: "hold"|"linear"|"eased"|"bezier" }.'
        : candidate.kind === 'motion.removeKeyframe'
          ? ' Expected binding: { ownerKind: "visual-object", ownerId: "<id>", propertyId: "<opacity|x|y|scaleX|scaleY|rotationDeg|text.gradientPhase|text.gradientAngleDeg>", timeDomain: "composition" } and timeUs: <int>=0.'
          : '';
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      `${schemaErr}${hint}`,
      'protocol',
      -32602,
    );
  }
  if (!isSafeId(candidate.id, 128)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'operation.id must be a safe identifier.',
      'protocol',
      -32602,
    );
  }
  if (!Array.isArray(candidate.dependsOn)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'operation.dependsOn must be an array of operation IDs.',
      'protocol',
      -32602,
    );
  }
  if (allowedDependencyIds === undefined) {
    if (candidate.dependsOn.length > 0) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'Single-operation joy_edit requires an empty dependsOn array.',
        'protocol',
        -32602,
      );
    }
  } else {
    for (const dep of candidate.dependsOn) {
      if (typeof dep !== 'string' || !allowedDependencyIds.has(dep)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          `dependsOn references unknown or forward operation id "${String(dep)}".`,
          'protocol',
          -32602,
        );
      }
    }
  }
  if (
    candidate.kind === 'timeline.trimClip' &&
    typeof candidate.newStartUs === 'number' &&
    typeof candidate.newEndUs === 'number' &&
    candidate.newEndUs <= candidate.newStartUs
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'timeline.trimClip requires newEndUs > newStartUs.',
      'protocol',
      -32602,
    );
  }
  if (
    candidate.kind === 'caption.setSegmentTiming' &&
    typeof candidate.startUs === 'number' &&
    typeof candidate.endUs === 'number' &&
    candidate.endUs <= candidate.startUs
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'caption.setSegmentTiming requires endUs > startUs.',
      'protocol',
      -32602,
    );
  }
  if (
    (candidate.kind === 'text.setContent' || candidate.kind === 'text.insertTemplate') &&
    typeof candidate.content === 'string' &&
    candidate.content.trim().length === 0
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'Text content must not be blank.',
      'protocol',
      -32602,
    );
  }
  if (
    candidate.kind === 'caption.setSegmentText' &&
    typeof candidate.text === 'string' &&
    candidate.text.trim().length === 0
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'Caption segment text must not be blank.',
      'protocol',
      -32602,
    );
  }
  if (
    candidate.kind === 'scene.importAndPlace' ||
    candidate.kind === 'scene.placeScene' ||
    candidate.kind === 'scene.placePreset'
  ) {
    if (
      typeof candidate.startUs !== 'number' ||
      !Number.isSafeInteger(candidate.startUs) ||
      candidate.startUs < 0 ||
      typeof candidate.durationUs !== 'number' ||
      !Number.isSafeInteger(candidate.durationUs) ||
      candidate.durationUs <= 0 ||
      !Number.isSafeInteger(candidate.startUs + candidate.durationUs)
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        `${candidate.kind} requires bounded non-negative startUs and positive durationUs.`,
        'protocol',
        -32602,
      );
    }
    if (candidate.targetTrack !== 'new-visual-track' && !isSafeId(candidate.targetTrack)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'targetTrack must be "new-visual-track" or a valid visual track identifier.',
        'protocol',
        -32602,
      );
    }
    if (
      typeof candidate.camera === 'string' &&
      candidate.camera !== 'fit' &&
      candidate.camera !== 'imported' &&
      candidate.camera !== 'full-body-three-quarter' &&
      candidate.camera !== 'medium-reaction'
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'camera string preset must be "fit", "imported", "full-body-three-quarter", or "medium-reaction".',
        'protocol',
        -32602,
      );
    }
    if (isPlainRecord(candidate.camera)) {
      const pos = candidate.camera.position;
      const tgt = candidate.camera.target;
      if (!Array.isArray(pos) || pos.length !== 3 || !Array.isArray(tgt) || tgt.length !== 3) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          'Explicit camera requires 3-element position and target coordinates.',
          'protocol',
          -32602,
        );
      }
      const dist = Math.hypot(
        Number(pos[0]) - Number(tgt[0]),
        Number(pos[1]) - Number(tgt[1]),
        Number(pos[2]) - Number(tgt[2]),
      );
      if (!(dist > 1e-5)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          'Explicit camera position and target must differ.',
          'protocol',
          -32602,
        );
      }
    }
    if (isPlainRecord(candidate.take) && !isSafeId(candidate.take.animationId)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'take.animationId must be a valid scene animation identifier.',
        'protocol',
        -32602,
      );
    }
    if (candidate.kind === 'scene.importAndPlace') {
      if (
        typeof candidate.expectedSha256 === 'string' &&
        !/^[0-9a-f]{64}$/iu.test(candidate.expectedSha256)
      ) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          'expectedSha256 must be a 64-character hexadecimal SHA-256 digest.',
          'protocol',
          -32602,
        );
      }
      if (
        candidate.glbPath === undefined &&
        candidate.scultaSource === undefined &&
        candidate.scultaInlineSource === undefined &&
        candidate.presetFallback === undefined &&
        candidate.html === undefined &&
        candidate.sceneDir === undefined &&
        candidate.htmlPath === undefined &&
        candidate.filePath === undefined &&
        candidate.path === undefined
      ) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          'scene.importAndPlace requires glbPath, scultaSource, scultaInlineSource, presetFallback, html, or an HTML scene path (sceneDir, htmlPath, filePath, path).',
          'protocol',
          -32602,
        );
      }
      for (const pathField of [
        'glbPath',
        'scultaSource',
        'sceneDir',
        'htmlPath',
        'filePath',
        'path',
      ] as const) {
        const rawPath = candidate[pathField];
        if (typeof rawPath === 'string') {
          if (
            rawPath.trim().length === 0 ||
            rawPath.includes('\0') ||
            /[\r\n]/u.test(rawPath) ||
            rawPath.startsWith('\\\\') ||
            rawPath.startsWith('//') ||
            rawPath.split(/[\\/]+/u).includes('..') ||
            (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(rawPath) && !isWindowsDrivePrefix(rawPath))
          ) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
              `${pathField} must be a local confined path without traversal, UNC/device prefixes, or URI schemes.`,
              'protocol',
              -32602,
            );
          }
        }
      }
      if (candidate.entryPath !== undefined) {
        validateRelativeScenePath(candidate.entryPath, 'operation.entryPath');
      }
      if (typeof candidate.html === 'string' && candidate.html.trim().length === 0) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          'scene.importAndPlace html must be non-empty when provided.',
          'protocol',
          -32602,
        );
      }
      if (candidate.html !== undefined || candidate.files !== undefined) {
        let totalBytes = typeof candidate.html === 'string' ? utf8ByteLength(candidate.html) : 0;
        if (candidate.files !== undefined) {
          if (!isPlainRecord(candidate.files)) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
              'scene.importAndPlace files must be an object mapping relative paths to strings.',
              'protocol',
              -32602,
            );
          }
          const entries = Object.entries(candidate.files);
          if (entries.length > SCENE_WRITE_HTML_MAX_FILES) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
              `scene.importAndPlace supports at most ${SCENE_WRITE_HTML_MAX_FILES} sidecar files.`,
              'protocol',
              -32602,
            );
          }
          for (const [relPath, content] of entries) {
            validateRelativeScenePath(relPath, `operation.files["${relPath}"]`);
            if (typeof content !== 'string') {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                `operation.files["${relPath}"] must be a string.`,
                'protocol',
                -32602,
              );
            }
            totalBytes += utf8ByteLength(content);
          }
        }
        if (totalBytes > SCENE_WRITE_HTML_MAX_BYTES) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE,
            'HTML scene payload exceeds 2 MiB limit.',
            'protocol',
            -32602,
          );
        }
      }
      if (typeof candidate.scultaInlineSource === 'string') {
        if (
          candidate.scultaInlineSource.trim().length === 0 ||
          utf8ByteLength(candidate.scultaInlineSource) > 256 * 1024
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
            'scultaInlineSource must be non-empty UTF-8 text <= 256 KiB.',
            'protocol',
            -32602,
          );
        }
      }
    }
  }
  if (candidate.kind === 'stock.importAndPlace') {
    const stockId = typeof candidate.stockId === 'string' ? candidate.stockId.trim() : '';
    const stockParts = stockId.split(':');
    const [stockProvider, stockKind, stockAssetId] = stockParts;
    if (
      stockParts.length !== 3 ||
      (stockProvider !== 'pexels' &&
        stockProvider !== 'pixabay' &&
        stockProvider !== 'unsplash' &&
        stockProvider !== 'coverr') ||
      (stockKind !== 'image' && stockKind !== 'video') ||
      !stockAssetId ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(stockAssetId)
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'stock.importAndPlace requires stockId in "<pexels|pixabay|unsplash|coverr>:<image|video>:<id>" format.',
        'protocol',
        -32602,
      );
    }
    if (candidate.trackId !== undefined && !isSafeId(candidate.trackId)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'trackId must be a valid timeline track identifier.',
        'protocol',
        -32602,
      );
    }
    if (
      candidate.startUs !== undefined &&
      (typeof candidate.startUs !== 'number' ||
        !Number.isSafeInteger(candidate.startUs) ||
        candidate.startUs < 0)
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'startUs must be a bounded non-negative safe integer.',
        'protocol',
        -32602,
      );
    }
    if (
      candidate.durationUs !== undefined &&
      (typeof candidate.durationUs !== 'number' ||
        !Number.isSafeInteger(candidate.durationUs) ||
        candidate.durationUs <= 0)
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'durationUs must be a bounded positive safe integer.',
        'protocol',
        -32602,
      );
    }
    if (
      typeof candidate.startUs === 'number' &&
      typeof candidate.durationUs === 'number' &&
      !Number.isSafeInteger(candidate.startUs + candidate.durationUs)
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        'startUs + durationUs exceeds safe integer range.',
        'protocol',
        -32602,
      );
    }
  }
  return candidate as unknown as JoyMcpOperation;
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/u;

function parseSemver(
  value: unknown,
): { readonly major: number; readonly minor: number; readonly patch: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = SEMVER_RE.exec(value);
  if (!match) return undefined;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
  };
}

function isJoyVersionCompatible(hostVersion: string, requested?: unknown): boolean {
  const host = parseSemver(hostVersion);
  if (host === undefined || host.major !== 1 || host.minor < 1) return false;
  if (requested === undefined) return true;
  const req = parseSemver(requested);
  return req !== undefined && req.major === host.major && req.minor >= 1 && req.minor <= host.minor;
}

function isJoyMinVersionSatisfied(hostVersion: string, minRequested: unknown): boolean {
  const host = parseSemver(hostVersion);
  const min = parseSemver(minRequested);
  if (host === undefined || min === undefined) return false;
  if (host.major !== min.major) return false;
  return host.minor > min.minor || (host.minor === min.minor && host.patch >= min.patch);
}

const TOOL_DEFINITIONS: readonly JoyMcpToolDefinition[] = [
  {
    name: 'joy_capabilities',
    description:
      'List JOY Media host version, MCP protocol support, active filesystem confinement roots, and schema-validated editor operations.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_project_open',
    description:
      'Open a saved JOY Media project by catalog projectId or confined projectPath and return its current revision and summary.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 256 },
        projectPath: { type: 'string', minLength: 1, maxLength: 4096 },
      },
      oneOf: [{ required: ['projectId'] }, { required: ['projectPath'] }],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_project_inspect',
    description:
      'Inspect a saved JOY Media project structure including revision, tracks, clips, visual objects, captions, scenes, assets, and optional bounded compact grounding.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 256 },
        projectPath: { type: 'string', minLength: 1, maxLength: 4096 },
        compact: { type: 'boolean' },
        budgetTier: { enum: ['4k', 'standard'] },
      },
      oneOf: [{ required: ['projectId'] }, { required: ['projectPath'] }],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'joy_targets_discover',
    description:
      'Discover addressable timeline clips, tracks, visual objects, markers, captions, 3D scene nodes, project assets, or online stock media (kind="stock").',
    inputSchema: {
      type: 'object',
      oneOf: [
        {
          type: 'object',
          properties: {
            kind: { const: 'stock' },
            query: { type: 'string', minLength: 1, maxLength: 256 },
            mediaKind: { enum: ['all', 'image', 'video'] },
            provider: { enum: ['all', 'pexels', 'pixabay', 'unsplash', 'coverr'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            page: { type: 'integer', minimum: 1 },
            projectId: { type: 'string', minLength: 1, maxLength: 256 },
            projectPath: { type: 'string', minLength: 1, maxLength: 4096 },
          },
          required: ['kind', 'query'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            projectId: { type: 'string', minLength: 1, maxLength: 256 },
            projectPath: { type: 'string', minLength: 1, maxLength: 4096 },
            kind: {
              enum: [
                'all',
                'clips',
                'tracks',
                'markers',
                'captions',
                'scenes',
                'objects',
                'assets',
              ],
            },
            offset: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
          oneOf: [{ required: ['projectId'] }, { required: ['projectPath'] }],
          additionalProperties: false,
        },
      ],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'joy_edit',
    description:
      'Apply one schema-validated JOY editor operation (`operation`) or an atomic batch of 1-32 operations (`operations`) under one CAS expectedRevision, one SQLite transaction/undo entry, and one durable idempotencyKey.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 256 },
        expectedRevision: { type: 'string', minLength: 1, maxLength: 256 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
        operation: {
          type: 'object',
          properties: { kind: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['kind'],
        },
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: JOY_MCP_MAX_BATCH_OPERATIONS,
          items: {
            type: 'object',
            properties: { kind: { type: 'string', minLength: 1, maxLength: 128 } },
            required: ['kind'],
          },
        },
      },
      required: ['projectId', 'expectedRevision', 'idempotencyKey'],
      oneOf: [{ required: ['operation'] }, { required: ['operations'] }],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'joy_undo',
    description:
      'Undo the latest committed edit on a saved project under CAS expectedRevision and durable idempotencyKey.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 256 },
        expectedRevision: { type: 'string', minLength: 1, maxLength: 256 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['projectId', 'expectedRevision', 'idempotencyKey'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'joy_render',
    description:
      'Render deterministic media (including zero-poll workprint QC bundle, async master, and bounded master delivery) from a saved project revision into a confined outputPath with CAS revision check and idempotency.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 256 },
        expectedRevision: { type: 'string', minLength: 1, maxLength: 256 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
        preset: {
          enum: [
            'png',
            'rgba',
            'mp4',
            'prores',
            'headless-png',
            'headless-mp4',
            'workprint',
            'master',
          ],
        },
        format: { enum: ['png', 'rgba', 'mp4', 'prores'] },
        outputPath: { type: 'string', minLength: 1, maxLength: 4096 },
        timeUs: { type: 'integer', minimum: 0 },
        async: { type: 'boolean' },
        startUs: { type: 'integer', minimum: 0 },
        endUs: { type: 'integer', minimum: 1 },
        width: { type: 'integer', minimum: 2, maximum: 7680 },
        height: { type: 'integer', minimum: 2, maximum: 7680 },
        quality: { enum: ['standard', '960x540', 'high'] },
        rate: { type: 'string', minLength: 1, maxLength: 32 },
        proofFrameIndex: { type: 'integer', minimum: 0 },
        strictRange: { type: 'boolean' },
        deliver: { type: 'boolean' },
        jobId: { type: 'string', minLength: 1, maxLength: 256 },
        maxWaitMs: { type: 'integer', minimum: 1, maximum: 600000 },
      },
      anyOf: [
        { required: ['projectId', 'expectedRevision', 'idempotencyKey'] },
        {
          properties: { deliver: { const: true } },
          required: ['projectId', 'deliver', 'jobId'],
        },
      ],
      required: ['projectId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'joy_job_cancel',
    description:
      'Cancel an in-flight render job by jobId, ensuring terminal canceled state and zero partial published file.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'joy_list_operations',
    description:
      'List static editor and CLI/Studio operation metadata (compatibility view; use joy_capabilities and joy_edit for typed MCP tools).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];

const SCENE_WRITE_HTML_MAX_BYTES = 2 * 1024 * 1024;
const SCENE_WRITE_HTML_MAX_FILES = 64;

function validateRelativeScenePath(rawPath: unknown, fieldLabel: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.length > 256) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `${fieldLabel} must be a non-empty relative scene path <= 256 characters.`,
      'protocol',
      -32602,
    );
  }
  if (
    rawPath.includes('\0') ||
    /[\r\n]/u.test(rawPath) ||
    rawPath.includes('\\') ||
    rawPath.startsWith('/') ||
    rawPath.includes(':')
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `${fieldLabel} must be a confined relative POSIX path without drive letters, URI schemes, or backslashes.`,
      'protocol',
      -32602,
    );
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `${fieldLabel} must not contain empty, ".", or ".." path segments.`,
      'protocol',
      -32602,
    );
  }
  return rawPath;
}

const SCENE_WRITE_HTML_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_scene_write_html',
  description:
    'Create or update an offline openfilm-0.1 freeform HTML scene record, bind it to a timeline clip under CAS expectedRevision and idempotencyKey, run a 1-frame smoke seek, and report consoleErrors, missingAssets, and orphanedOverrideSelectors.',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', minLength: 1, maxLength: 256 },
      expectedRevision: { type: 'string', minLength: 1, maxLength: 256 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
      sceneId: { type: 'string', minLength: 1, maxLength: 256 },
      title: { type: 'string', minLength: 1, maxLength: 200 },
      entryPath: { type: 'string', minLength: 1, maxLength: 256 },
      html: { type: 'string', minLength: 1 },
      files: { type: 'object' },
      width: { type: 'integer', minimum: 2, maximum: 7680 },
      height: { type: 'integer', minimum: 2, maximum: 7680 },
      fps: { type: 'number', minimum: 1, maximum: 240 },
      startUs: { type: 'integer', minimum: 0 },
      durationUs: { type: 'integer', minimum: 1 },
      trackId: { type: 'string', minLength: 1, maxLength: 256 },
      transparentBackground: { type: 'boolean' },
      placeOnTimeline: { type: 'boolean' },
    },
    required: ['projectId', 'expectedRevision', 'idempotencyKey', 'title', 'html', 'durationUs'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const SCENE_INSPECT_FRAME_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_scene_inspect_frame',
  description:
    'Render a deterministic frame of an openfilm-0.1 HTML scene at timeUs (with active domOverrides applied) and return pngBase64, width, height, consoleErrors, and orphanedOverrideSelectors for visual self-verification.',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', minLength: 1, maxLength: 256 },
      sceneId: { type: 'string', minLength: 1, maxLength: 256 },
      timeUs: { type: 'integer', minimum: 0 },
      width: { type: 'integer', minimum: 2, maximum: 7680 },
      height: { type: 'integer', minimum: 2, maximum: 7680 },
      visualObjectId: { type: 'string', minLength: 1, maxLength: 256 },
      includeDomOverrides: { type: 'boolean' },
      mode: { enum: ['scrub', 'render'] },
    },
    required: ['projectId', 'sceneId', 'timeUs'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const JOY_MCP_SCENE_TOOL_DEFINITIONS: readonly [JoyMcpToolDefinition, JoyMcpToolDefinition] =
  [SCENE_WRITE_HTML_TOOL_DEFINITION, SCENE_INSPECT_FRAME_TOOL_DEFINITION];

export const JOY_MCP_SCENE_TOOL_NAMES = [
  'joy_scene_write_html',
  'joy_scene_inspect_frame',
] as const;

const BRIDGES_STATUS_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_bridges_status',
  description:
    'Read local open-weight bridge configuration (Strata LLM + WanGP visual generation) from ~/.joy-media/local-bridges.json and optionally probe live health.',
  inputSchema: {
    type: 'object',
    properties: {
      probe: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

const GENERATION_MODELS_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_generation_models',
  description:
    'List available local visual generation models and templates from the configured WanGP MCP v2.1 bridge (0 credits).',
  inputSchema: {
    type: 'object',
    properties: {
      providerId: { enum: ['wangp'] },
      kind: { enum: ['all', 'video', 'image'] },
      search: { type: 'string', maxLength: 200 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

const GENERATION_SUBMIT_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_generation_submit',
  description:
    'Validate and submit a 0-credit local visual generation job via the configured WanGP MCP v2.1 bridge (supports optional Strata VRAM handoff, I2V startImagePath, and SHA-256 verified downloads).',
  inputSchema: {
    type: 'object',
    properties: {
      providerId: { enum: ['wangp'] },
      kind: { enum: ['video', 'image'] },
      prompt: { type: 'string', minLength: 1, maxLength: 8000 },
      modelId: { type: 'string', minLength: 1, maxLength: 256 },
      templateId: { type: 'string', minLength: 1, maxLength: 256 },
      aspectRatio: { type: 'string', minLength: 1, maxLength: 32 },
      resolution: { type: 'string', minLength: 3, maxLength: 32 },
      durationSeconds: { type: 'number', minimum: 0.5, maximum: 120 },
      fps: { type: 'number', minimum: 1, maximum: 120 },
      seed: { type: 'integer', minimum: -1, maximum: 4_294_967_295 },
      steps: { type: 'integer', minimum: 1, maximum: 200 },
      negativePrompt: { type: 'string', maxLength: 4000 },
      startImagePath: { type: 'string', minLength: 1, maxLength: 4096 },
      outputPath: { type: 'string', minLength: 1, maxLength: 4096 },
      projectId: { type: 'string', minLength: 1, maxLength: 256 },
      projectPath: { type: 'string', minLength: 1, maxLength: 4096 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
      awaitCompletion: { type: 'boolean' },
    },
    required: ['kind', 'prompt'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

const GENERATION_STATUS_TOOL_DEFINITION: JoyMcpToolDefinition = {
  name: 'joy_generation_status',
  description:
    'Poll a local WanGP generation job by jobId, list active/recent jobs, or cancel a job by jobId. When status is "done" and downloadOnComplete is not false, downloads and SHA-256 verifies the final output into a confined outputPath.',
  inputSchema: {
    type: 'object',
    properties: {
      providerId: { enum: ['wangp'] },
      jobId: { type: 'string', minLength: 1, maxLength: 256 },
      action: { enum: ['get', 'list', 'cancel'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      outputPath: { type: 'string', minLength: 1, maxLength: 4096 },
      downloadOnComplete: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

export const JOY_MCP_BRIDGE_TOOL_DEFINITIONS: readonly [
  JoyMcpToolDefinition,
  JoyMcpToolDefinition,
  JoyMcpToolDefinition,
  JoyMcpToolDefinition,
] = [
  BRIDGES_STATUS_TOOL_DEFINITION,
  GENERATION_MODELS_TOOL_DEFINITION,
  GENERATION_SUBMIT_TOOL_DEFINITION,
  GENERATION_STATUS_TOOL_DEFINITION,
];

export const JOY_MCP_BRIDGE_TOOL_NAMES = [
  'joy_bridges_status',
  'joy_generation_models',
  'joy_generation_submit',
  'joy_generation_status',
] as const;

export const JOY_MCP_TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.map((tool) => tool.name);

function formatValidationFailure(
  error: unknown,
  fallbackCode: JoyMcpErrorCode = JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
): JoyMcpError {
  if (error instanceof JoyMcpError) return error;
  const msg = error instanceof Error ? error.message : String(error);
  return new JoyMcpError(fallbackCode, msg, 'tool', -32602);
}

function validateStrictArgs(args: unknown, schema: JsonSchema): JsonObject {
  const normalized = args === undefined ? {} : args;
  assertSafeJsonStructure(normalized);
  assertNoInjectionStrings(normalized, false);
  if (!isPlainRecord(normalized)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      'Tool arguments must be a JSON object.',
      'protocol',
      -32602,
    );
  }
  const err = validateAgainstJsonSchema(normalized, schema, 'arguments');
  if (err !== null) {
    throw new JoyMcpError(JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS, err, 'protocol', -32602);
  }
  return normalized;
}

function resolvePresetAndFormat(args: JsonObject): {
  readonly preset: JoyMcpRenderPreset;
  readonly format: JoyMcpRenderFormat;
} {
  const rawPreset = args.preset as JoyMcpRenderPreset | undefined;
  const rawFormat = args.format as JoyMcpRenderFormat | undefined;
  if (rawPreset === undefined && rawFormat === undefined) {
    if (args.deliver === true && typeof args.jobId === 'string') {
      return { preset: 'master', format: 'mp4' };
    }
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      'joy_render requires preset or format.',
      'protocol',
      -32602,
    );
  }
  const derivedFormat: JoyMcpRenderFormat =
    rawFormat ??
    (rawPreset === 'headless-png'
      ? 'png'
      : rawPreset === 'headless-mp4' || rawPreset === 'workprint' || rawPreset === 'master'
        ? 'mp4'
        : rawPreset!);
  const derivedPreset: JoyMcpRenderPreset = rawPreset ?? derivedFormat;
  if (
    rawPreset !== undefined &&
    rawFormat !== undefined &&
    ((rawPreset === 'headless-png' && rawFormat !== 'png') ||
      ((rawPreset === 'headless-mp4' || rawPreset === 'workprint' || rawPreset === 'master') &&
        rawFormat !== 'mp4') ||
      (rawPreset !== 'headless-png' &&
        rawPreset !== 'headless-mp4' &&
        rawPreset !== 'workprint' &&
        rawPreset !== 'master' &&
        rawPreset !== rawFormat))
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
      `Conflicting preset "${rawPreset}" and format "${rawFormat}".`,
      'protocol',
      -32602,
    );
  }
  return { preset: derivedPreset, format: derivedFormat };
}

function buildListOperationsPayload() {
  const descriptor = createJoyEditorOperationDescriptor();
  const descriptorsById = new Map(
    descriptor.operations.map((operation) => [operation.id, operation]),
  );
  return {
    authority: 'static-editor-operation-registry',
    descriptorSchemaVersion: descriptor.schemaVersion,
    availabilityScope: 'static-descriptor',
    mcpExecution: 'not-supported',
    operations: listJoyEditorOperations().map(({ kind, domain, description, evidence }) => {
      const operation = descriptorsById.get(kind);
      if (operation === undefined) throw new Error(`Missing operation descriptor: ${kind}`);
      return {
        id: kind,
        domain,
        description,
        registryEvidenceStatus: evidence.status,
        mcpExecution: 'not-supported',
        availability: operation.availability,
        ...(operation.preparedCli === undefined ? {} : { preparedCli: operation.preparedCli }),
      };
    }),
    mcpOperations: listModelVisibleJoyMcpOperationDefinitions(
      JOY_MCP_ONLY_OPERATION_DEFINITIONS,
    ).map((op) => ({
      id: op.kind,
      domain: op.domain,
      description: op.description,
      registryEvidenceStatus: op.evidence.status,
      mcpExecution: 'supported',
    })),
    nativeOnlyCli: descriptor.nativeOnlyCli.map((route) => ({
      ...route,
      mcpExecution: 'not-supported',
    })),
  };
}

export interface JoyMcpServer {
  handleRawMessage(rawText: string): Promise<JsonObject | null>;
  handleRequest(request: unknown): Promise<JsonObject | null>;
  getState(): 'new' | 'awaiting-notification' | 'ready';
  getNegotiatedProtocolVersion(): JoyMcpProtocolVersion | undefined;
  listTools(): readonly JoyMcpToolDefinition[];
}

export function createJoyMcpServer(
  adapter: JoyMcpHostAdapter,
  options?: JoyMcpServerOptions,
): JoyMcpServer {
  let state: 'new' | 'awaiting-notification' | 'ready' = 'new';
  let negotiatedProtocolVersion: JoyMcpProtocolVersion | undefined;

  const writeHtmlSceneHandler = options?.sceneTools?.writeHtmlScene ?? adapter.writeHtmlScene;
  const inspectSceneFrameHandler =
    options?.sceneTools?.inspectSceneFrame ?? adapter.inspectSceneFrame;
  const bridgesStatusHandler = options?.bridgeTools?.bridgesStatus ?? adapter.bridgesStatus;
  const generationModelsHandler =
    options?.bridgeTools?.generationModels ?? adapter.generationModels;
  const generationSubmitHandler =
    options?.bridgeTools?.generationSubmit ?? adapter.generationSubmit;
  const generationStatusHandler =
    options?.bridgeTools?.generationStatus ?? adapter.generationStatus;
  const activeTools: readonly JoyMcpToolDefinition[] = [
    ...TOOL_DEFINITIONS,
    ...(writeHtmlSceneHandler !== undefined || options?.advertiseUnavailableSceneTools === true
      ? [SCENE_WRITE_HTML_TOOL_DEFINITION]
      : []),
    ...(inspectSceneFrameHandler !== undefined || options?.advertiseUnavailableSceneTools === true
      ? [SCENE_INSPECT_FRAME_TOOL_DEFINITION]
      : []),
    ...(bridgesStatusHandler !== undefined || options?.advertiseUnavailableBridgeTools === true
      ? [BRIDGES_STATUS_TOOL_DEFINITION]
      : []),
    ...(generationModelsHandler !== undefined || options?.advertiseUnavailableBridgeTools === true
      ? [GENERATION_MODELS_TOOL_DEFINITION]
      : []),
    ...(generationSubmitHandler !== undefined || options?.advertiseUnavailableBridgeTools === true
      ? [GENERATION_SUBMIT_TOOL_DEFINITION]
      : []),
    ...(generationStatusHandler !== undefined || options?.advertiseUnavailableBridgeTools === true
      ? [GENERATION_STATUS_TOOL_DEFINITION]
      : []),
  ];

  const rpcError = (
    id: unknown,
    code: number,
    message: string,
    mcpCode?: JoyMcpErrorCode,
    details?: Readonly<Record<string, unknown>>,
  ): JsonObject => ({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: scrubMcpSecrets(message),
      ...(mcpCode === undefined ? {} : { data: { code: mcpCode, ...details } }),
    },
  });

  const toolSuccess = (id: unknown, payload: unknown): JsonObject => ({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  });

  const toolFailure = (id: unknown, err: JoyMcpError): JsonObject => ({
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: err.code,
            message: scrubMcpSecrets(err.message),
            ...err.details,
          }),
        },
      ],
    },
  });

  const resolveQuery = async (args: JsonObject): Promise<JoyMcpProjectQuery> => {
    const projectId = args.projectId as string | undefined;
    const rawPath = args.projectPath as string | undefined;
    if (projectId !== undefined && !isSafeId(projectId)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Invalid projectId.',
        'protocol',
        -32602,
      );
    }
    let projectPath: string | undefined;
    if (rawPath !== undefined) {
      validateConfinedPathSyntax(rawPath, adapter.allowedProjectRoots, 'project');
      projectPath = adapter.resolveConfinedPath
        ? await adapter.resolveConfinedPath(rawPath, 'project')
        : rawPath;
    }
    return {
      ...(projectId === undefined ? {} : { projectId }),
      ...(projectPath === undefined ? {} : { projectPath }),
    };
  };

  const executeTool = async (name: string, rawArgs: unknown): Promise<unknown> => {
    const toolDef = activeTools.find((entry) => entry.name === name);
    if (toolDef === undefined) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        'Unknown tool',
        'protocol',
        -32602,
      );
    }
    if (name === 'joy_scene_write_html') {
      const normalized = rawArgs === undefined ? {} : rawArgs;
      assertSafeJsonStructure(normalized);
      if (!isPlainRecord(normalized)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_scene_write_html arguments must be an object.',
          'protocol',
          -32602,
        );
      }
      const schemaErr = validateAgainstJsonSchema(normalized, toolDef.inputSchema, 'arguments');
      if (schemaErr !== null) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          schemaErr,
          'protocol',
          -32602,
        );
      }
      assertNoInjectionStrings(normalized.projectId, false);
      assertNoInjectionStrings(normalized.expectedRevision, false);
      assertNoInjectionStrings(normalized.idempotencyKey, false);
      assertNoInjectionStrings(normalized.title, false);
      if (normalized.sceneId !== undefined) assertNoInjectionStrings(normalized.sceneId, false);
      if (normalized.entryPath !== undefined) assertNoInjectionStrings(normalized.entryPath, false);
      if (normalized.trackId !== undefined) assertNoInjectionStrings(normalized.trackId, false);

      const projectId = normalized.projectId as string;
      const expectedRevision = normalized.expectedRevision as string;
      const idempotencyKey = normalized.idempotencyKey as string;
      const title = normalized.title as string;
      const html = normalized.html as string;
      const durationUs = normalized.durationUs as number;
      const startUs = normalized.startUs as number | undefined;
      const sceneId = normalized.sceneId as string | undefined;
      const trackId = normalized.trackId as string | undefined;
      const width = normalized.width as number | undefined;
      const height = normalized.height as number | undefined;
      const fps = normalized.fps as number | undefined;
      const transparentBackground = normalized.transparentBackground as boolean | undefined;
      const placeOnTimeline = normalized.placeOnTimeline as boolean | undefined;

      if (
        !isSafeId(projectId) ||
        expectedRevision.trim().length === 0 ||
        idempotencyKey.trim().length === 0 ||
        title.trim().length === 0
      ) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_scene_write_html requires valid projectId, expectedRevision, idempotencyKey, and non-blank title.',
          'protocol',
          -32602,
        );
      }
      if (sceneId !== undefined && !isSafeId(sceneId)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'Invalid sceneId.',
          'protocol',
          -32602,
        );
      }
      if (trackId !== undefined && trackId !== 'new-visual-track' && !isSafeId(trackId)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'trackId must be "new-visual-track" or a valid timeline track identifier.',
          'protocol',
          -32602,
        );
      }
      if (startUs !== undefined && !Number.isSafeInteger(startUs + durationUs)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'startUs + durationUs exceeds safe integer range.',
          'protocol',
          -32602,
        );
      }
      const entryPath =
        normalized.entryPath !== undefined
          ? validateRelativeScenePath(normalized.entryPath, 'entryPath')
          : undefined;

      if (html.trim().length === 0) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_scene_write_html requires non-empty html content.',
          'protocol',
          -32602,
        );
      }

      let totalBytes = utf8ByteLength(html);
      let validatedFiles: Record<string, string> | undefined;
      if (normalized.files !== undefined) {
        const rawFiles = normalized.files as JsonObject;
        const entries = Object.entries(rawFiles);
        if (entries.length > SCENE_WRITE_HTML_MAX_FILES) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            `joy_scene_write_html supports at most ${SCENE_WRITE_HTML_MAX_FILES} sidecar files.`,
            'protocol',
            -32602,
          );
        }
        validatedFiles = {};
        for (const [relPath, content] of entries) {
          assertNoInjectionStrings(relPath, false);
          const safeRelPath = validateRelativeScenePath(relPath, `files["${relPath}"]`);
          if (typeof content !== 'string') {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
              `files["${safeRelPath}"] must be a string.`,
              'protocol',
              -32602,
            );
          }
          totalBytes += utf8ByteLength(content);
          validatedFiles[safeRelPath] = content;
        }
      }
      if (totalBytes > SCENE_WRITE_HTML_MAX_BYTES) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE,
          'HTML scene payload exceeds 2 MiB limit.',
          'protocol',
          -32602,
        );
      }
      if (writeHtmlSceneHandler === undefined) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
          'HTML scene write handler is not configured on this host.',
          'tool',
          -32002,
        );
      }
      const result = await writeHtmlSceneHandler({
        projectId,
        expectedRevision,
        idempotencyKey,
        title,
        html,
        durationUs,
        ...(sceneId === undefined ? {} : { sceneId }),
        ...(entryPath === undefined ? {} : { entryPath }),
        ...(validatedFiles === undefined ? {} : { files: validatedFiles }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(fps === undefined ? {} : { fps }),
        ...(startUs === undefined ? {} : { startUs }),
        ...(trackId === undefined ? {} : { trackId }),
        ...(transparentBackground === undefined ? {} : { transparentBackground }),
        ...(placeOnTimeline === undefined ? {} : { placeOnTimeline }),
      });
      return {
        ok: true,
        sceneId: result.sceneId,
        clipId: result.clipId,
        ...(result.visualObjectId === undefined ? {} : { visualObjectId: result.visualObjectId }),
        ...(result.trackId === undefined ? {} : { trackId: result.trackId }),
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        ...(result.contentRevision === undefined
          ? {}
          : { contentRevision: result.contentRevision }),
        ...(result.replayed === undefined ? {} : { replayed: result.replayed }),
        consoleErrors: result.consoleErrors,
        missingAssets: result.missingAssets,
        orphanedOverrideSelectors: result.orphanedOverrideSelectors,
      };
    }
    if (name === 'joy_edit') {
      if (rawArgs === undefined || !isPlainRecord(rawArgs)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_edit arguments must be an object.',
          'protocol',
          -32602,
        );
      }
      assertSafeJsonStructure(rawArgs);
      for (const key of Object.keys(rawArgs)) {
        if (
          !['projectId', 'expectedRevision', 'idempotencyKey', 'operation', 'operations'].includes(
            key,
          )
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            `arguments.${key} is not an allowed property`,
            'protocol',
            -32602,
          );
        }
      }
      assertNoInjectionStrings(rawArgs.projectId, false);
      assertNoInjectionStrings(rawArgs.expectedRevision, false);
      assertNoInjectionStrings(rawArgs.idempotencyKey, false);
      if (
        !isSafeId(rawArgs.projectId) ||
        typeof rawArgs.expectedRevision !== 'string' ||
        rawArgs.expectedRevision.trim().length === 0 ||
        rawArgs.expectedRevision.length > 256 ||
        typeof rawArgs.idempotencyKey !== 'string' ||
        rawArgs.idempotencyKey.trim().length === 0 ||
        rawArgs.idempotencyKey.length > 256
      ) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_edit requires valid projectId, expectedRevision, and idempotencyKey.',
          'protocol',
          -32602,
        );
      }
      const hasSingle = Object.hasOwn(rawArgs, 'operation') && rawArgs.operation !== undefined;
      const hasBatch = Object.hasOwn(rawArgs, 'operations') && rawArgs.operations !== undefined;
      if (hasSingle && hasBatch) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_edit accepts either operation or operations, not both.',
          'protocol',
          -32602,
        );
      }
      if (!hasSingle && !hasBatch) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_edit requires either operation or operations.',
          'protocol',
          -32602,
        );
      }
      if (hasSingle) {
        const operation = validateJoyMcpOperation(rawArgs.operation, rawArgs.idempotencyKey);
        const receipt = await adapter.applyEdit({
          projectId: rawArgs.projectId,
          expectedRevision: rawArgs.expectedRevision,
          idempotencyKey: rawArgs.idempotencyKey,
          operation,
        });
        return { ok: true, ...receipt };
      }
      if (!Array.isArray(rawArgs.operations)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'joy_edit operations must be an array of 1 to 32 operations.',
          'protocol',
          -32602,
        );
      }
      if (
        rawArgs.operations.length < 1 ||
        rawArgs.operations.length > JOY_MCP_MAX_BATCH_OPERATIONS
      ) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          `joy_edit operations must contain between 1 and ${JOY_MCP_MAX_BATCH_OPERATIONS} items (received ${rawArgs.operations.length}).`,
          'protocol',
          -32602,
        );
      }
      const safeBatchPrefix =
        rawArgs.idempotencyKey.replace(/[^A-Za-z0-9._:-]/gu, '-').slice(0, 100) || 'mcp-batch';
      const seenBatchOperationIds = new Set<string>();
      const validatedOperations: JoyMcpOperation[] = rawArgs.operations.map((rawOp, index) => {
        try {
          const validated = validateJoyMcpOperation(
            rawOp,
            `${safeBatchPrefix}-op${index}`,
            seenBatchOperationIds,
          );
          if (seenBatchOperationIds.has(validated.id)) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
              `Duplicate operation id "${validated.id}" in operations[].`,
              'protocol',
              -32602,
            );
          }
          seenBatchOperationIds.add(validated.id);
          return validated;
        } catch (error) {
          if (error instanceof JoyMcpError) {
            throw new JoyMcpError(
              error.code,
              `operations[${index}]: ${error.message}`,
              error.kind,
              error.rpcCode,
              { ...(error.details ?? {}), operationIndex: index },
            );
          }
          throw error;
        }
      });
      if (adapter.applyEditBatch !== undefined) {
        const receipt = await adapter.applyEditBatch({
          projectId: rawArgs.projectId,
          expectedRevision: rawArgs.expectedRevision,
          idempotencyKey: rawArgs.idempotencyKey,
          operations: validatedOperations,
        });
        return { ok: true, ...receipt };
      }
      if (validatedOperations.length === 1) {
        const singleOp = validatedOperations[0]!;
        const receipt = await adapter.applyEdit({
          projectId: rawArgs.projectId,
          expectedRevision: rawArgs.expectedRevision,
          idempotencyKey: rawArgs.idempotencyKey,
          operation: singleOp,
        });
        const itemReceipt: JoyMcpEditBatchItemReceipt = {
          index: 0,
          operationKind: receipt.operationKind,
          ...(receipt.assetId === undefined ? {} : { assetId: receipt.assetId }),
          ...(receipt.sceneId === undefined ? {} : { sceneId: receipt.sceneId }),
          ...(receipt.clipId === undefined ? {} : { clipId: receipt.clipId }),
          ...(receipt.objectId === undefined ? {} : { objectId: receipt.objectId }),
          ...(receipt.trackId === undefined ? {} : { trackId: receipt.trackId }),
        };
        return {
          ok: true,
          ...receipt,
          appliedCount: 1,
          results: [itemReceipt],
        };
      }
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
        'Batch joy_edit operations are not supported by this host adapter.',
        'tool',
        -32001,
      );
    }

    const args = validateStrictArgs(rawArgs, toolDef.inputSchema);
    switch (name) {
      case 'joy_list_operations':
        return buildListOperationsPayload();
      case 'joy_capabilities': {
        const descriptor = createJoyEditorOperationDescriptor();
        const geometry = adapter.getGeometrySidecarCapability
          ? await adapter.getGeometrySidecarCapability()
          : DEFAULT_UNAVAILABLE_GEOMETRY_CAPABILITY;
        const stockProviders = adapter.getStockProvidersStatus
          ? await adapter.getStockProvidersStatus()
          : [];
        return {
          ok: true,
          joyVersion: adapter.hostVersion,
          mcpProtocolVersions: JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
          confinement: {
            allowedProjectRoots: adapter.allowedProjectRoots,
            allowedOutputRoots: adapter.allowedOutputRoots,
          },
          host: {
            available: adapter.available,
            platform: adapter.platform ?? 'unknown',
            renderPresets: ['png', 'rgba', 'mp4', 'prores'],
          },
          capabilities: {
            supports3dScenes: true,
            supportsHtmlScenes: true,
            geometry,
          },
          sidecars: {
            geometry,
          },
          stockProviders,
          operations: [
            ...descriptor.operations.map((op) => ({
              id: op.id,
              domain: op.domain,
              description: op.description,
              access: op.access,
              argumentSchema: op.argumentSchema,
              units: op.units,
              mcpSupported: true,
            })),
            ...listModelVisibleJoyMcpOperationDefinitions(JOY_MCP_ONLY_OPERATION_DEFINITIONS).map(
              (op) => ({
                id: op.kind,
                domain: op.domain,
                description: op.description,
                access: op.access,
                argumentSchema: op.modelInputSchema,
                units: collectMicrosecondFields(op.modelInputSchema),
                mcpSupported: true,
              }),
            ),
          ].sort((left, right) => left.id.localeCompare(right.id)),
        };
      }
      case 'joy_project_open': {
        const query = await resolveQuery(args);
        const snapshot = await adapter.openProject(query);
        return { ok: true, ...snapshot };
      }
      case 'joy_project_inspect': {
        const query = await resolveQuery(args);
        const compact = args.compact === true;
        const budgetTier = args.budgetTier as CompactGroundingBudgetTier | undefined;
        const inspection = await adapter.inspectProject({
          ...query,
          ...(compact ? { compact: true } : {}),
          ...(budgetTier === undefined ? {} : { budgetTier }),
        });
        if (!compact || inspection.compactGrounding !== undefined) {
          return { ok: true, ...inspection };
        }
        const clipsByTrack = new Map<
          string,
          Array<{
            readonly id: string;
            readonly startUs: number;
            readonly durationUs: number;
            readonly kind: string;
            readonly label?: string;
          }>
        >();
        const objectTextById = new Map<string, string>();
        for (const obj of inspection.visualObjects) {
          if (typeof obj.text === 'string' && obj.text.trim().length > 0) {
            objectTextById.set(obj.id, obj.text);
          }
        }
        for (const clip of inspection.clips) {
          const list = clipsByTrack.get(clip.trackId) ?? [];
          const label =
            clip.visualObjectId !== undefined ? objectTextById.get(clip.visualObjectId) : undefined;
          list.push({
            id: clip.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            kind: clip.kind,
            ...(label === undefined ? {} : { label }),
          });
          clipsByTrack.set(clip.trackId, list);
        }
        const compactGrounding = buildTimelineCompact(
          {
            projectId: inspection.projectId,
            revision: inspection.revision,
            width: inspection.composition.width,
            height: inspection.composition.height,
            fps: { num: Math.round(inspection.composition.fps * 1000), den: 1000 },
            durationUs: inspection.composition.durationUs,
            tracks: inspection.tracks.map((track) => ({
              id: track.id,
              kind: track.family,
              label: track.name,
              clips: clipsByTrack.get(track.id) ?? [],
            })),
          },
          { budgetTier: budgetTier ?? 'standard' },
        );
        return { ok: true, ...inspection, compactGrounding };
      }
      case 'joy_targets_discover': {
        const kind = (args.kind as JoyMcpTargetKind | undefined) ?? 'all';
        const offset = (args.offset as number | undefined) ?? 0;
        const limit = (args.limit as number | undefined) ?? (kind === 'stock' ? 12 : 50);
        if (kind === 'stock') {
          const searchText = typeof args.query === 'string' ? args.query.trim() : '';
          if (searchText.length === 0) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
              'joy_targets_discover with kind="stock" requires a non-empty query.',
              'protocol',
              -32602,
            );
          }
          const query =
            args.projectId !== undefined || args.projectPath !== undefined
              ? await resolveQuery(args)
              : {};
          const mediaKind = (args.mediaKind as 'all' | 'image' | 'video' | undefined) ?? 'all';
          const provider = (args.provider as 'all' | JoyMcpStockProviderId | undefined) ?? 'all';
          const page = (args.page as number | undefined) ?? 1;
          const targets = await adapter.discoverTargets({
            ...query,
            kind,
            offset: 0,
            limit: Math.min(48, limit),
            query: searchText,
            mediaKind,
            provider,
            page,
          });
          return { ok: true, ...targets };
        }
        if (
          args.query !== undefined ||
          args.mediaKind !== undefined ||
          args.provider !== undefined ||
          args.page !== undefined
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'query, mediaKind, provider, and page are only valid when kind="stock".',
            'protocol',
            -32602,
          );
        }
        const hasProjectId = args.projectId !== undefined;
        const hasProjectPath = args.projectPath !== undefined;
        if (hasProjectId === hasProjectPath) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_targets_discover requires exactly one of projectId or projectPath unless kind="stock".',
            'protocol',
            -32602,
          );
        }
        const query = await resolveQuery(args);
        const targets = await adapter.discoverTargets({ ...query, kind, offset, limit });
        return { ok: true, ...targets };
      }
      case 'joy_undo': {
        const projectId = args.projectId as string;
        const expectedRevision = args.expectedRevision as string;
        const idempotencyKey = args.idempotencyKey as string;
        if (
          !isSafeId(projectId) ||
          expectedRevision.trim().length === 0 ||
          idempotencyKey.trim().length === 0
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_undo requires valid projectId, expectedRevision, and idempotencyKey.',
            'protocol',
            -32602,
          );
        }
        const receipt = await adapter.undoEdit({ projectId, expectedRevision, idempotencyKey });
        return { ok: true, ...receipt };
      }
      case 'joy_render': {
        const projectId = args.projectId as string;
        const expectedRevision = args.expectedRevision as string | undefined;
        const idempotencyKey = args.idempotencyKey as string | undefined;
        const rawOutputPath = args.outputPath as string | undefined;
        const deliver = args.deliver === true;
        const jobId = args.jobId as string | undefined;
        const isDeliverCall = deliver && jobId !== undefined;
        if (!isSafeId(projectId)) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_render requires a valid projectId.',
            'protocol',
            -32602,
          );
        }
        if (isDeliverCall) {
          if (expectedRevision !== undefined && expectedRevision.trim().length === 0) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
              'joy_render expectedRevision must be non-empty when provided.',
              'protocol',
              -32602,
            );
          }
          if (idempotencyKey !== undefined && idempotencyKey.trim().length === 0) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
              'joy_render idempotencyKey must be non-empty when provided.',
              'protocol',
              -32602,
            );
          }
        } else if (
          typeof expectedRevision !== 'string' ||
          expectedRevision.trim().length === 0 ||
          typeof idempotencyKey !== 'string' ||
          idempotencyKey.trim().length === 0
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_render requires valid projectId, expectedRevision, and idempotencyKey unless deliver=true with jobId.',
            'protocol',
            -32602,
          );
        }
        const { preset, format } = resolvePresetAndFormat(args);
        let outputPath: string | undefined;
        if (rawOutputPath !== undefined) {
          validateConfinedPathSyntax(rawOutputPath, adapter.allowedOutputRoots, 'output');
          outputPath = adapter.resolveConfinedPath
            ? await adapter.resolveConfinedPath(rawOutputPath, 'output')
            : rawOutputPath;
        } else if (!isDeliverCall) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_render requires outputPath unless deliver=true with jobId.',
            'protocol',
            -32602,
          );
        }
        const timeUs = args.timeUs as number | undefined;
        const asyncMode = args.async as boolean | undefined;
        const startUs = args.startUs as number | undefined;
        const endUs = args.endUs as number | undefined;
        const width = args.width as number | undefined;
        const height = args.height as number | undefined;
        const quality = args.quality as 'standard' | '960x540' | 'high' | undefined;
        const rate = args.rate as string | undefined;
        const proofFrameIndex = args.proofFrameIndex as number | undefined;
        const strictRange = args.strictRange as boolean | undefined;
        const maxWaitMs = args.maxWaitMs as number | undefined;
        const receipt = await adapter.renderProject({
          projectId,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          preset,
          format,
          outputPath: outputPath ?? '',
          ...(timeUs === undefined ? {} : { timeUs }),
          ...(asyncMode === undefined ? {} : { async: asyncMode }),
          ...(startUs === undefined ? {} : { startUs }),
          ...(endUs === undefined ? {} : { endUs }),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(quality === undefined ? {} : { quality }),
          ...(rate === undefined ? {} : { rate }),
          ...(proofFrameIndex === undefined ? {} : { proofFrameIndex }),
          ...(strictRange === undefined ? {} : { strictRange }),
          ...(deliver ? { deliver: true } : {}),
          ...(jobId === undefined ? {} : { jobId }),
          ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
        });
        return { ok: true, ...receipt };
      }
      case 'joy_job_cancel': {
        const jobId = args.jobId as string;
        if (!isSafeId(jobId, 128)) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'Invalid jobId.',
            'protocol',
            -32602,
          );
        }
        const receipt = await adapter.cancelJob({ jobId });
        return { ok: true, ...receipt };
      }
      case 'joy_scene_inspect_frame': {
        const projectId = args.projectId as string;
        const sceneId = args.sceneId as string;
        const timeUs = args.timeUs as number;
        const width = args.width as number | undefined;
        const height = args.height as number | undefined;
        const visualObjectId = args.visualObjectId as string | undefined;
        const includeDomOverrides = args.includeDomOverrides as boolean | undefined;
        const mode = args.mode as 'scrub' | 'render' | undefined;
        if (!isSafeId(projectId) || !isSafeId(sceneId)) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_scene_inspect_frame requires valid projectId and sceneId.',
            'protocol',
            -32602,
          );
        }
        if (visualObjectId !== undefined && !isSafeId(visualObjectId)) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'Invalid visualObjectId.',
            'protocol',
            -32602,
          );
        }
        if (inspectSceneFrameHandler === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
            'HTML scene frame inspection handler is not configured on this host.',
            'tool',
            -32002,
          );
        }
        const result = await inspectSceneFrameHandler({
          projectId,
          sceneId,
          timeUs,
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(visualObjectId === undefined ? {} : { visualObjectId }),
          ...(includeDomOverrides === undefined ? {} : { includeDomOverrides }),
          ...(mode === undefined ? {} : { mode }),
        });
        return {
          ok: true,
          pngBase64: result.pngBase64,
          width: result.width,
          height: result.height,
          consoleErrors: result.consoleErrors,
          orphanedOverrideSelectors: result.orphanedOverrideSelectors,
        };
      }
      case 'joy_bridges_status': {
        if (bridgesStatusHandler === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
            'Local bridges status handler is not configured on this host.',
            'tool',
            -32002,
          );
        }
        const probe = args.probe === true;
        return await bridgesStatusHandler({ probe });
      }
      case 'joy_generation_models': {
        if (generationModelsHandler === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
            'Local generation model discovery handler is not configured on this host.',
            'tool',
            -32002,
          );
        }
        return await generationModelsHandler({
          ...(args.providerId === 'wangp' ? { providerId: 'wangp' } : {}),
          ...(args.kind === 'all' || args.kind === 'video' || args.kind === 'image'
            ? { kind: args.kind }
            : {}),
          ...(typeof args.search === 'string' ? { search: args.search } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
      }
      case 'joy_generation_submit': {
        if (generationSubmitHandler === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
            'Local generation submission handler is not configured on this host.',
            'tool',
            -32002,
          );
        }
        const combinedReadRoots = [...adapter.allowedProjectRoots, ...adapter.allowedOutputRoots];
        const rawStartImagePath =
          typeof args.startImagePath === 'string' ? args.startImagePath : undefined;
        if (rawStartImagePath !== undefined) {
          validateConfinedPathSyntax(rawStartImagePath, combinedReadRoots, 'project');
        }
        const rawProjectPath = typeof args.projectPath === 'string' ? args.projectPath : undefined;
        if (rawProjectPath !== undefined) {
          validateConfinedPathSyntax(rawProjectPath, combinedReadRoots, 'project');
        }
        const rawOutputPath = typeof args.outputPath === 'string' ? args.outputPath : undefined;
        if (rawOutputPath !== undefined) {
          validateConfinedPathSyntax(rawOutputPath, adapter.allowedOutputRoots, 'output');
        }
        return await generationSubmitHandler({
          providerId: 'wangp',
          kind: args.kind as 'video' | 'image',
          prompt: args.prompt as string,
          ...(typeof args.modelId === 'string' ? { modelId: args.modelId } : {}),
          ...(typeof args.templateId === 'string' ? { templateId: args.templateId } : {}),
          ...(typeof args.aspectRatio === 'string' ? { aspectRatio: args.aspectRatio } : {}),
          ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
          ...(typeof args.durationSeconds === 'number'
            ? { durationSeconds: args.durationSeconds }
            : {}),
          ...(typeof args.fps === 'number' ? { fps: args.fps } : {}),
          ...(typeof args.seed === 'number' ? { seed: args.seed } : {}),
          ...(typeof args.steps === 'number' ? { steps: args.steps } : {}),
          ...(typeof args.negativePrompt === 'string'
            ? { negativePrompt: args.negativePrompt }
            : {}),
          ...(rawStartImagePath !== undefined ? { startImagePath: rawStartImagePath } : {}),
          ...(rawOutputPath !== undefined ? { outputPath: rawOutputPath } : {}),
          ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
          ...(rawProjectPath !== undefined ? { projectPath: rawProjectPath } : {}),
          ...(typeof args.idempotencyKey === 'string'
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
          ...(typeof args.awaitCompletion === 'boolean'
            ? { awaitCompletion: args.awaitCompletion }
            : {}),
        });
      }
      case 'joy_generation_status': {
        if (generationStatusHandler === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
            'Local generation status handler is not configured on this host.',
            'tool',
            -32002,
          );
        }
        const jobId = typeof args.jobId === 'string' ? args.jobId : undefined;
        const action =
          args.action === 'get' || args.action === 'list' || args.action === 'cancel'
            ? args.action
            : jobId !== undefined
              ? 'get'
              : 'list';
        if ((action === 'get' || action === 'cancel') && jobId === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            `joy_generation_status requires jobId when action is "${action}".`,
            'protocol',
            -32602,
          );
        }
        const rawOutputPath = typeof args.outputPath === 'string' ? args.outputPath : undefined;
        if (rawOutputPath !== undefined) {
          validateConfinedPathSyntax(rawOutputPath, adapter.allowedOutputRoots, 'output');
        }
        return await generationStatusHandler({
          providerId: 'wangp',
          action,
          ...(jobId === undefined ? {} : { jobId }),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(rawOutputPath !== undefined ? { outputPath: rawOutputPath } : {}),
          ...(typeof args.downloadOnComplete === 'boolean'
            ? { downloadOnComplete: args.downloadOnComplete }
            : {}),
        });
      }
      default:
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'Unknown tool',
          'protocol',
          -32602,
        );
    }
  };

  const handleRequest = async (request: unknown): Promise<JsonObject | null> => {
    const requestId =
      isPlainRecord(request) &&
      Object.hasOwn(request, 'id') &&
      (typeof request.id === 'string' ||
        (typeof request.id === 'number' && Number.isSafeInteger(request.id)))
        ? request.id
        : null;
    try {
      assertSafeJsonStructure(request);
    } catch (error) {
      const err = formatValidationFailure(error);
      const isParamsError =
        isPlainRecord(request) &&
        Object.keys(request).every((k) => !FORBIDDEN_PROTO_KEYS.has(k)) &&
        err.rpcCode === -32602;
      return rpcError(requestId, isParamsError ? -32602 : -32600, err.message, err.code);
    }
    if (
      !isPlainRecord(request) ||
      request.jsonrpc !== '2.0' ||
      typeof request.method !== 'string' ||
      ('id' in request &&
        !(
          typeof request.id === 'string' ||
          (typeof request.id === 'number' && Number.isSafeInteger(request.id))
        )) ||
      ('params' in request && request.params !== undefined && !isPlainRecord(request.params))
    ) {
      return rpcError(null, -32600, 'Invalid Request', JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS);
    }

    const hasId = Object.hasOwn(request, 'id');
    if (!hasId) {
      if (request.method === 'notifications/initialized' && state === 'awaiting-notification') {
        state = 'ready';
      }
      return null;
    }

    const id = request.id;
    if (request.method === 'initialize') {
      const params = request.params;
      if (state !== 'new') {
        return rpcError(
          id,
          -32600,
          'MCP server already initialized.',
          JOY_MCP_ERROR_CODES.MCP_ALREADY_INITIALIZED,
        );
      }
      if (
        !isPlainRecord(params) ||
        typeof params.protocolVersion !== 'string' ||
        !isPlainRecord(params.capabilities) ||
        !isPlainRecord(params.clientInfo) ||
        typeof params.clientInfo.name !== 'string' ||
        params.clientInfo.name.trim().length === 0 ||
        typeof params.clientInfo.version !== 'string' ||
        params.clientInfo.version.trim().length === 0
      ) {
        return rpcError(
          id,
          -32600,
          'Invalid initialize request',
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        );
      }
      for (const paramKey of Object.keys(params)) {
        if (
          ![
            'protocolVersion',
            'capabilities',
            'clientInfo',
            'joyHostVersion',
            'joyMinVersion',
            '_meta',
          ].includes(paramKey)
        ) {
          return rpcError(
            id,
            -32602,
            `Unsupported initialize parameter "${paramKey}".`,
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          );
        }
      }
      if (params._meta !== undefined && !isPlainRecord(params._meta)) {
        return rpcError(
          id,
          -32602,
          'Initialize parameter "_meta" must be an object when present.',
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        );
      }
      if (!adapter.available) {
        return rpcError(
          id,
          -32002,
          adapter.unavailableReason ?? 'JOY host adapter is unavailable.',
          JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
        );
      }
      const compatibleNewerProtocolVersions: ReadonlySet<string> = new Set([
        '2025-06-18',
        '2025-11-25',
      ]);
      const resolvedProtocolVersion: JoyMcpProtocolVersion | undefined = (
        JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]
      ).includes(params.protocolVersion)
        ? (params.protocolVersion as JoyMcpProtocolVersion)
        : compatibleNewerProtocolVersions.has(params.protocolVersion)
          ? JOY_MCP_DEFAULT_PROTOCOL_VERSION
          : undefined;
      if (resolvedProtocolVersion === undefined) {
        return rpcError(
          id,
          -32602,
          `Unsupported MCP protocolVersion "${params.protocolVersion}".`,
          JOY_MCP_ERROR_CODES.MCP_PROTOCOL_UNSUPPORTED,
          {
            requestedVersion: params.protocolVersion,
            supportedVersions: JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
          },
        );
      }
      const requestedHost =
        params.joyHostVersion ??
        (isPlainRecord(params.capabilities.experimental)
          ? params.capabilities.experimental.joyHostVersion
          : undefined);
      if (
        !isJoyVersionCompatible(adapter.hostVersion, requestedHost) ||
        (params.joyMinVersion !== undefined &&
          (!isJoyVersionCompatible(adapter.hostVersion, params.joyMinVersion) ||
            !isJoyMinVersionSatisfied(adapter.hostVersion, params.joyMinVersion)))
      ) {
        return rpcError(
          id,
          -32602,
          `Incompatible JOY host version (${adapter.hostVersion}).`,
          JOY_MCP_ERROR_CODES.JOY_HOST_INCOMPATIBLE,
          {
            hostVersion: adapter.hostVersion,
            expectedVersion: JOY_MCP_HOST_VERSION,
          },
        );
      }
      negotiatedProtocolVersion = resolvedProtocolVersion;
      state = 'awaiting-notification';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedProtocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'joy-media',
            version: adapter.hostVersion,
          },
          joyHost: {
            version: adapter.hostVersion,
            supportedProtocolVersions: JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
            allowedProjectRoots: adapter.allowedProjectRoots,
            allowedOutputRoots: adapter.allowedOutputRoots,
          },
        },
      };
    }

    if (state !== 'ready') {
      return rpcError(
        id,
        -32002,
        'Server not initialized',
        JOY_MCP_ERROR_CODES.MCP_NOT_INITIALIZED,
      );
    }

    if (request.method === 'ping') {
      const params = request.params;
      if (params !== undefined) {
        if (
          !isPlainRecord(params) ||
          Object.keys(params).some((key) => key !== '_meta') ||
          (params._meta !== undefined && !isPlainRecord(params._meta))
        ) {
          return rpcError(
            id,
            -32602,
            'Invalid ping parameters',
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          );
        }
      }
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (request.method === 'tools/list') {
      const params = request.params;
      if (params !== undefined) {
        if (
          !isPlainRecord(params) ||
          Object.keys(params).some((key) => key !== 'cursor' && key !== '_meta') ||
          (params.cursor !== undefined && typeof params.cursor !== 'string') ||
          (params._meta !== undefined && !isPlainRecord(params._meta))
        ) {
          return rpcError(
            id,
            -32602,
            'Invalid tools/list parameters',
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          );
        }
      }
      return { jsonrpc: '2.0', id, result: { tools: activeTools } };
    }
    if (request.method === 'tools/call') {
      const params = request.params;
      if (
        !isPlainRecord(params) ||
        typeof params.name !== 'string' ||
        Object.keys(params).some(
          (key) => key !== 'name' && key !== 'arguments' && key !== '_meta',
        ) ||
        (params._meta !== undefined && !isPlainRecord(params._meta))
      ) {
        return rpcError(
          id,
          -32602,
          'Invalid tool parameters',
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
        );
      }
      if (!activeTools.some((tool) => tool.name === params.name)) {
        return rpcError(id, -32602, 'Unknown tool', JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS);
      }
      try {
        const result = await executeTool(params.name, params.arguments);
        return toolSuccess(id, result);
      } catch (error) {
        const mcpErr = formatValidationFailure(error);
        if (mcpErr.kind === 'protocol') {
          return rpcError(id, mcpErr.rpcCode, mcpErr.message, mcpErr.code, mcpErr.details);
        }
        return toolFailure(id, mcpErr);
      }
    }
    return rpcError(id, -32601, 'Method not found');
  };

  const handleRawMessage = async (rawText: string): Promise<JsonObject | null> => {
    if (utf8ByteLength(rawText) > JOY_MCP_MAX_MESSAGE_BYTES) {
      return rpcError(
        null,
        -32600,
        'MCP message exceeds 4 MiB limit.',
        JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    return await handleRequest(parsed);
  };

  return {
    handleRawMessage,
    handleRequest,
    getState: () => state,
    getNegotiatedProtocolVersion: () => negotiatedProtocolVersion,
    listTools: () => activeTools,
  };
}
