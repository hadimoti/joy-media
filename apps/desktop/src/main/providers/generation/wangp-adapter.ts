/**
 * Cleanroom MIT TypeScript adapter for WanGP External MCP API v2.1 (local visual generation).
 *
 * Legal & security boundary:
 * - ZERO WanGP source code, assets, models, or binaries are included or copied here.
 * - Communicates solely over Streamable HTTP MCP v2.1 with user-hosted WanGP servers.
 * - Enforces `evaluateEndpoint('wangp', mcpUrl, { allowExplicitLanBridge: allowLan })`
 *   before every network call and pins all uploads/downloads strictly to that MCP origin.
 * - Resolves image-conditioning inputs (`startImageRef`, `endImageRef`, `referenceAssetRefs`)
 *   exclusively through Main `FileRegistry` + 3-layer path guard (syntax + lstat non-symlink
 *   + realpathSync canonical confinement) — raw renderer paths are NEVER accepted.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  WANGP_DEFAULT_MCP_URL,
  WANGP_PROVIDER_ID,
  evaluateEndpoint,
  normalizeWanGpMcpUrl,
  type WanGpAuthMode,
} from '@joy-media/provider-sdk';
import type { FetchLike } from '@joy-media/provider-oauth';
import { isSafeLocalPathSyntax, type OpaqueFileRef } from '../../../file-boundary.js';
import type { FileRegistry } from '../../file-registry.js';
import type {
  GenerationAdapterCapabilities,
  GenerationAdapterResult,
  GenerationCancelOutcome,
  GenerationCancelRequest,
  GenerationCreditQuote,
  GenerationDiscoveredModel,
  GenerationDiscoverySnapshot,
  GenerationMediaKind,
  GenerationPollRequest,
  GenerationPreflightMeta,
  GenerationQuoteRequest,
  GenerationSubmissionReceipt,
  GenerationSubmitRequest,
} from './adapter-contract.js';
import {
  GENERATION_DOWNLOAD_TIMEOUT_MS,
  MAX_GENERATED_IMAGE_BYTES,
  MAX_GENERATED_VIDEO_BYTES,
} from './limits.js';
import type {
  PersonalMcpGenerationAdapter,
  PersonalMcpPollResult,
} from './personal-mcp-adapter-types.js';
import {
  createWanGpMcpClient,
  type StreamableHttpMcpClientHandle,
} from './personal-mcp-service.js';

export const WANGP_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = Object.freeze([
  '127.0.0.1',
  'localhost',
]);

export const WANGP_ADAPTER_CAPABILITIES: GenerationAdapterCapabilities = Object.freeze({
  mediaKinds: Object.freeze(['image', 'video'] as const),
  supportsOAuth: true,
  supportsRefresh: true,
  supportsDisconnectRevoke: true,
  supportsMultiAccount: false,
  supportsCreditQuote: true,
  supportsRemoteCancel: true,
  supportsDownloadRetry: true,
  supportsImageConditioning: true,
  supportsIdempotencyKey: true,
  supportsLegacyRouteFallback: false,
});

const DEFAULT_SYNC_FALLBACK_TIMEOUT_SECONDS = 600;
const MAX_UPLOAD_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const MAX_RESULT_VAULT_ENTRIES = 128;
const MAX_SYNC_TASKS_ENTRIES = 128;
const CACHE_ENTRY_TTL_MS = 60 * 60 * 1000;

const ASPECT_RATIO_RESOLUTIONS: Readonly<
  Record<GenerationMediaKind, Readonly<Record<string, string>>>
> = Object.freeze({
  video: Object.freeze({
    '16:9': '1280x720',
    '9:16': '720x1280',
    '1:1': '720x720',
    '4:5': '768x960',
    '4:3': '960x720',
  }),
  image: Object.freeze({
    '16:9': '1280x720',
    '9:16': '720x1280',
    '1:1': '1024x1024',
    '4:5': '896x1120',
    '4:3': '1024x768',
  }),
});

export interface WanGpAdapterRuntimeConfig {
  readonly mcpUrl?: string | undefined;
  readonly allowLan?: boolean | undefined;
  readonly authMode?: WanGpAuthMode | undefined;
  readonly projectId?: string | undefined;
}

export interface WanGpAdapterDeps {
  readonly mcpUrl?: string | undefined;
  readonly allowLan?: boolean | undefined;
  readonly authMode?: WanGpAuthMode | undefined;
  readonly agentId: string;
  readonly projectId?: string | undefined;
  readonly getConfig?: (() => WanGpAdapterRuntimeConfig) | undefined;
  readonly getBearerToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly getOAuthAccessToken?:
    (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly onOAuthUnauthorized?: (() => Promise<boolean> | boolean) | undefined;
  readonly fileRegistry?: Pick<FileRegistry, 'resolvePath'> | undefined;
  /** Maps an opaque ref ID string from a quote/submit request to its Main-owned `OpaqueFileRef`. */
  readonly resolveOpaqueRef?: ((refId: string) => OpaqueFileRef | undefined) | undefined;
  /** Optional explicit canonical directory allowlist confining staged input files. */
  readonly allowedInputRoots?: readonly string[] | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly syncFallbackTimeoutSeconds?: number | undefined;
}

interface StoredWanGpResultRef {
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly mediaId: string;
  readonly mcpUrl: string;
  readonly allowLan: boolean;
  readonly filename?: string | undefined;
  readonly createdAtMs: number;
}

interface SyncFallbackTaskEntry {
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly controller: AbortController;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  phase?: string | undefined;
  progressPercent?: number | undefined;
  message?: string | undefined;
  resultRefs?: readonly string[] | undefined;
  updatedAtMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function sanitizeSafeText(raw: string, maxLen = 240): string {
  const cleaned = raw
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replaceAll(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/gu, '[redacted-jwt]')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function extractStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function isAsyncUnsupportedError(text: string): boolean {
  return /(?:wait\s*[=:]\s*false|wait.*not\s+support|wait.*must\s+be\s+true|--mcp-async|--mcp-webui|async.*(?:disabled|not\s+enabled|unavailable|unsupported)|standalone.*sync)/iu.test(
    text,
  );
}

function resolvePinnedOriginUrl(rawUrl: string, pinnedOrigin: string): URL {
  let resolved: URL;
  try {
    resolved = new URL(rawUrl, `${pinnedOrigin}/`);
  } catch {
    throw new Error('WanGP returned an invalid transfer URL.');
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error('WanGP transfer URL must use http:// or https://.');
  }
  if (resolved.username !== '' || resolved.password !== '') {
    throw new Error('WanGP transfer URL must not contain credentials.');
  }
  if (resolved.origin !== pinnedOrigin) {
    throw new Error(
      `Refused cross-origin transfer URL '${resolved.origin}' (pinned to '${pinnedOrigin}').`,
    );
  }
  return resolved;
}

function inferMediaKindFromRecord(entry: Record<string, unknown>, id: string): GenerationMediaKind {
  const hint = [
    asNonEmptyString(entry.media_kind),
    asNonEmptyString(entry.mediaKind),
    asNonEmptyString(entry.kind),
    asNonEmptyString(entry.type),
    asNonEmptyString(entry.category),
    asNonEmptyString(entry.output_type),
    asNonEmptyString(entry.task),
    id,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (
    /\bgen_image\b|\bt2i\b|\bi2i\b|\bflux\b|\bqwen[_\s-]*image\b|\bkrea\b|\bimage\b/u.test(hint)
  ) {
    if (!/\bi2v\b|\bt2v\b|\bvideo\b|\bgen_video\b|\bimage_to_video\b/u.test(hint)) {
      return 'image';
    }
  }
  return 'video';
}

function parseModelsPayload(parsed: unknown): readonly GenerationDiscoveredModel[] {
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models)
      ? parsed.models
      : isRecord(parsed) && Array.isArray(parsed.items)
        ? parsed.items
        : isRecord(parsed) && Array.isArray(parsed.results)
          ? parsed.results
          : isRecord(parsed) && Array.isArray(parsed.data)
            ? parsed.data
            : [];

  const models: GenerationDiscoveredModel[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const modelId =
      asNonEmptyString(raw.model_type) ??
      asNonEmptyString(raw.id) ??
      asNonEmptyString(raw.model_id) ??
      asNonEmptyString(raw.name);
    if (!modelId) continue;

    const mediaKind = inferMediaKindFromRecord(raw, modelId);
    const allowedResolutions =
      extractStringArray(raw.allowed_resolutions) ?? extractStringArray(raw.resolutions);
    const resolutionBudget =
      asNonEmptyString(raw.resolution_budget) ??
      (isRecord(raw.resolution_budget) ? JSON.stringify(raw.resolution_budget) : undefined);
    const aspectRatios =
      extractStringArray(raw.aspect_ratios) ?? extractStringArray(raw.aspectRatios);
    const durations = Array.isArray(raw.durations_seconds)
      ? raw.durations_seconds.filter(
          (d): d is number => typeof d === 'number' && Number.isFinite(d),
        )
      : Array.isArray(raw.durations)
        ? raw.durations.filter((d): d is number => typeof d === 'number' && Number.isFinite(d))
        : undefined;

    const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined;
    const supportsImageConditioning =
      raw.supports_image_conditioning === true ||
      raw.supportsImageConditioning === true ||
      raw.image_to_video === true ||
      raw.i2v === true ||
      raw.supports_image_start === true ||
      caps?.image_start === true ||
      caps?.image_refs === true ||
      caps?.i2v === true ||
      /\bi2v\b|\bi2i\b|image_to_video|image_start|edit/iu.test(
        `${modelId} ${asNonEmptyString(raw.description) ?? ''} ${asNonEmptyString(raw.task) ?? ''}`,
      );

    models.push({
      modelId,
      displayName:
        asNonEmptyString(raw.display_name) ??
        asNonEmptyString(raw.displayName) ??
        asNonEmptyString(raw.label) ??
        asNonEmptyString(raw.name) ??
        modelId,
      mediaKind,
      supportsImageConditioning,
      ...(allowedResolutions ? { allowedResolutions } : {}),
      ...(resolutionBudget ? { resolutionBudget } : {}),
      ...(aspectRatios ? { aspectRatios } : {}),
      ...(durations && durations.length > 0 ? { durationsSeconds: durations } : {}),
      maxQuantity: 1,
      pricingSource: 'free-local',
    });
  }
  return models;
}

function parseTemplatesPayload(parsed: unknown): readonly GenerationDiscoveredModel[] {
  const templates: GenerationDiscoveredModel[] = [];

  const pushEntry = (raw: unknown, hintedKind?: GenerationMediaKind): void => {
    if (!isRecord(raw)) return;
    const templateId =
      asNonEmptyString(raw.template) ??
      asNonEmptyString(raw.id) ??
      asNonEmptyString(raw.template_id) ??
      asNonEmptyString(raw.name);
    if (!templateId) return;
    const mediaKind = hintedKind ?? inferMediaKindFromRecord(raw, templateId);
    const allowedResolutions =
      extractStringArray(raw.allowed_resolutions) ?? extractStringArray(raw.resolutions);
    const resolutionBudget = asNonEmptyString(raw.resolution_budget);
    const supportsImageConditioning =
      raw.supports_image_conditioning === true ||
      raw.image_start === true ||
      raw.i2v === true ||
      /\bi2v\b|\bi2i\b|image_to_video|edit/iu.test(
        `${templateId} ${asNonEmptyString(raw.description) ?? ''}`,
      );
    templates.push({
      modelId: templateId,
      displayName:
        asNonEmptyString(raw.display_name) ??
        asNonEmptyString(raw.label) ??
        asNonEmptyString(raw.title) ??
        templateId,
      mediaKind,
      supportsImageConditioning,
      ...(allowedResolutions ? { allowedResolutions } : {}),
      ...(resolutionBudget ? { resolutionBudget } : {}),
      isTemplate: true,
      maxQuantity: 1,
      pricingSource: 'free-local',
    });
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) pushEntry(item);
    return templates;
  }
  if (!isRecord(parsed)) return templates;

  const containers: ReadonlyArray<readonly [string, GenerationMediaKind | undefined]> = [
    ['gen_video', 'video'],
    ['gen_image', 'image'],
    ['templates', undefined],
    ['items', undefined],
  ];
  for (const [key, kind] of containers) {
    const val = parsed[key];
    if (Array.isArray(val)) {
      for (const item of val) pushEntry(item, kind);
    } else if (isRecord(val)) {
      for (const [subId, subVal] of Object.entries(val)) {
        if (isRecord(subVal)) {
          pushEntry({ id: subId, ...subVal }, kind);
        }
      }
    }
  }
  return templates;
}

function buildWanGpSettings(request: GenerationQuoteRequest): Record<string, unknown> {
  const settings: Record<string, unknown> = {
    prompt: request.prompt,
  };
  if (request.templateId && request.templateId.trim().length > 0) {
    settings.template = request.templateId.trim();
  } else {
    settings.model_type = request.modelId;
  }

  const resolvedResolution =
    request.resolution && request.resolution.trim().length > 0
      ? request.resolution.trim()
      : request.aspectRatio
        ? ASPECT_RATIO_RESOLUTIONS[request.mediaKind][request.aspectRatio]
        : undefined;
  if (resolvedResolution) {
    settings.resolution = resolvedResolution;
  }
  if (request.durationSeconds !== undefined && request.mediaKind === 'video') {
    settings.duration_seconds = request.durationSeconds;
  }
  if (request.fps !== undefined && request.mediaKind === 'video') {
    settings.force_fps = request.fps;
  }
  if (request.seed !== undefined) {
    settings.seed = request.seed;
  }
  if (request.negativePrompt !== undefined && request.negativePrompt.length > 0) {
    settings.negative_prompt = request.negativePrompt;
  }
  if (request.steps !== undefined) {
    settings.num_inference_steps = request.steps;
  }
  if (request.loraPreset && request.loraPreset.trim().length > 0) {
    settings.loras_multipliers = request.loraPreset.trim();
  }
  return settings;
}

function formatValidationRefusal(parsed: unknown, rawText: string): string {
  if (isRecord(parsed)) {
    const parts: string[] = [];
    const topMsg =
      asNonEmptyString(parsed.error) ??
      asNonEmptyString(parsed.message) ??
      asNonEmptyString(parsed.reason);
    if (topMsg) parts.push(topMsg);
    for (const key of ['errors', 'issues', 'missing_checkpoints', 'missing', 'violations']) {
      const val = parsed[key];
      if (Array.isArray(val) && val.length > 0) {
        const rendered = val
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (isRecord(item)) {
              return (
                asNonEmptyString(item.message) ??
                asNonEmptyString(item.detail) ??
                asNonEmptyString(item.field) ??
                JSON.stringify(item)
              );
            }
            return String(item);
          })
          .filter(Boolean);
        if (rendered.length > 0) {
          parts.push(rendered.join('; '));
        }
      }
    }
    if (parts.length > 0) return sanitizeSafeText(parts.join(' — '), 320);
  }
  const fallback = sanitizeSafeText(rawText, 320);
  return fallback || 'WanGP rejected the requested settings during validation.';
}

function extractPreflightMeta(parsed: unknown): GenerationPreflightMeta | undefined {
  if (!isRecord(parsed)) return undefined;
  const canvasRaw = parsed.canvas_dimensions ?? parsed.canvasDimensions ?? parsed.resolution;
  const canvasDimensions =
    typeof canvasRaw === 'string'
      ? canvasRaw.trim()
      : isRecord(canvasRaw) &&
          asFiniteNumber(canvasRaw.width) !== undefined &&
          asFiniteNumber(canvasRaw.height) !== undefined
        ? `${canvasRaw.width}x${canvasRaw.height}`
        : undefined;
  const windowRaw = parsed.window_plan ?? parsed.windowPlan;
  const windowPlan =
    typeof windowRaw === 'string'
      ? windowRaw.trim()
      : isRecord(windowRaw)
        ? JSON.stringify(windowRaw)
        : undefined;
  const queueDepth = asFiniteNumber(parsed.queue_count ?? parsed.queueDepth ?? parsed.pending_jobs);
  if (canvasDimensions === undefined && windowPlan === undefined && queueDepth === undefined) {
    return undefined;
  }
  return {
    ...(canvasDimensions ? { canvasDimensions } : {}),
    ...(windowPlan ? { windowPlan } : {}),
    ...(queueDepth !== undefined ? { queueDepth } : {}),
  };
}

function extractFinalGalleryMediaIds(parsed: unknown): readonly {
  readonly mediaId: string;
  readonly filename?: string | undefined;
}[] {
  if (!isRecord(parsed)) return [];
  const rawItems = Array.isArray(parsed.gallery_items)
    ? parsed.gallery_items
    : Array.isArray(parsed.items)
      ? parsed.items
      : [];
  const finals: { readonly mediaId: string; readonly filename?: string | undefined }[] = [];
  for (const item of rawItems) {
    if (!isRecord(item)) continue;
    const role = asNonEmptyString(item.role)?.toLowerCase();
    // Strictly select only final outputs — skip intermediate/preview frames.
    if (role !== 'final') continue;
    const mediaId =
      asNonEmptyString(item.media_id) ??
      asNonEmptyString(item.mediaId) ??
      asNonEmptyString(item.id) ??
      asNonEmptyString(item.source) ??
      asNonEmptyString(item.path);
    if (!mediaId) continue;
    const filename = asNonEmptyString(item.filename) ?? asNonEmptyString(item.name);
    finals.push({ mediaId, ...(filename ? { filename } : {}) });
  }
  return finals;
}

function extractJobProgress(parsed: unknown): {
  readonly progressPercent?: number | undefined;
  readonly phase?: string | undefined;
} {
  if (!isRecord(parsed)) return {};
  const progress = isRecord(parsed.progress) ? parsed.progress : parsed;
  const currentStep = asFiniteNumber(progress.current_step ?? progress.step);
  const totalSteps = asFiniteNumber(progress.total_steps ?? progress.steps);
  const directPct = asFiniteNumber(progress.percent ?? progress.progress_percent);
  const phase = asNonEmptyString(progress.phase) ?? asNonEmptyString(parsed.phase);

  let progressPercent: number | undefined;
  if (currentStep !== undefined && totalSteps !== undefined && totalSteps > 0) {
    progressPercent = Math.max(0, Math.min(100, Math.round((currentStep / totalSteps) * 100)));
  } else if (directPct !== undefined) {
    progressPercent = Math.max(
      0,
      Math.min(100, Math.round(directPct <= 1 && directPct > 0 ? directPct * 100 : directPct)),
    );
  }
  return {
    ...(progressPercent !== undefined ? { progressPercent } : {}),
    ...(phase ? { phase } : {}),
  };
}

function isInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readStreamBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string }
> {
  const contentLenHeader = res.headers.get('content-length');
  if (contentLenHeader) {
    const declared = Number(contentLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        reason: `Download exceeds maximum allowed byte budget (${maxBytes} bytes).`,
      };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: 'Download aborted.' };
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: `Downloaded payload exceeds maximum allowed byte budget (${maxBytes} bytes).`,
          };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: merged };
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    return {
      ok: false,
      reason: `Downloaded payload (${buf.byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
    };
  }
  return { ok: true, bytes: buf };
}

function suggestExtension(
  mediaKind: GenerationMediaKind,
  contentType: string,
  filename?: string,
): string {
  const fromName = filename ? path.extname(filename).toLowerCase() : '';
  if (fromName && /^\.(?:mp4|webm|mov|mkv|png|jpe?g|webp)$/u.test(fromName)) {
    return fromName === '.jpeg' ? '.jpg' : fromName;
  }
  const ct = contentType.toLowerCase();
  if (mediaKind === 'video') {
    if (ct.includes('webm')) return '.webm';
    if (ct.includes('quicktime') || ct.includes('mov')) return '.mov';
    return '.mp4';
  }
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('webp')) return '.webp';
  return '.png';
}

export function createWanGpPersonalAdapter(deps: WanGpAdapterDeps): PersonalMcpGenerationAdapter {
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? (() => Date.now());
  const syncTimeoutSeconds = Math.max(
    10,
    Math.min(3600, deps.syncFallbackTimeoutSeconds ?? DEFAULT_SYNC_FALLBACK_TIMEOUT_SECONDS),
  );

  // Main-process-only opaque resultRef vault (never exposed to renderer or persisted DB).
  const resultVault = new Map<string, StoredWanGpResultRef>();
  // Internal tracked background tasks for standalone `--mcp` sync-only fallback.
  const syncTasks = new Map<string, SyncFallbackTaskEntry>();

  function pruneResultVault(): void {
    const cutoff = now() - CACHE_ENTRY_TTL_MS;
    for (const [key, value] of resultVault) {
      if (value.createdAtMs < cutoff) {
        resultVault.delete(key);
      }
    }
    while (resultVault.size >= MAX_RESULT_VAULT_ENTRIES) {
      const oldestKey = resultVault.keys().next().value;
      if (oldestKey === undefined) break;
      resultVault.delete(oldestKey);
    }
  }

  function pruneSyncTasks(): void {
    const cutoff = now() - CACHE_ENTRY_TTL_MS;
    for (const [key, value] of syncTasks) {
      if (value.state !== 'running' && value.updatedAtMs < cutoff) {
        syncTasks.delete(key);
      }
    }
    while (syncTasks.size >= MAX_SYNC_TASKS_ENTRIES) {
      let evictKey: string | undefined;
      for (const [key, value] of syncTasks) {
        if (value.state !== 'running') {
          evictKey = key;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = syncTasks.keys().next().value;
      }
      if (evictKey === undefined) break;
      syncTasks.delete(evictKey);
    }
  }

  function getRuntimeEndpoint():
    | {
        readonly ok: true;
        readonly mcpUrl: string;
        readonly pinnedOrigin: string;
        readonly allowLan: boolean;
        readonly authMode: WanGpAuthMode;
        readonly projectId?: string | undefined;
      }
    | { readonly ok: false; readonly result: GenerationAdapterResult<never> } {
    const dynamic = deps.getConfig?.();
    const rawUrl = dynamic?.mcpUrl ?? deps.mcpUrl ?? WANGP_DEFAULT_MCP_URL;
    const mcpUrl = normalizeWanGpMcpUrl(rawUrl);
    const allowLan = dynamic?.allowLan ?? deps.allowLan ?? false;
    const authMode = dynamic?.authMode ?? deps.authMode ?? 'none';
    const projectId = dynamic?.projectId ?? deps.projectId;

    const verdict = evaluateEndpoint(WANGP_PROVIDER_ID, mcpUrl, {
      allowExplicitLanBridge: allowLan,
    });
    if (!verdict.allowed) {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'POLICY_REFUSED',
          message: verdict.reason,
        },
      };
    }

    return {
      ok: true,
      mcpUrl,
      pinnedOrigin: verdict.origin,
      allowLan,
      authMode,
      projectId,
    };
  }

  function makeClient(endpoint: {
    readonly mcpUrl: string;
    readonly authMode: WanGpAuthMode;
    readonly projectId?: string | undefined;
  }): StreamableHttpMcpClientHandle {
    return createWanGpMcpClient({
      mcpUrl: endpoint.mcpUrl,
      authMode: endpoint.authMode,
      agentId: deps.agentId,
      projectId: endpoint.projectId,
      getBearerToken: deps.getBearerToken,
      getOAuthAccessToken: deps.getOAuthAccessToken,
      onUnauthorized: deps.onOAuthUnauthorized,
      fetchFn,
    });
  }

  async function buildAuthHeaderRecord(authMode: WanGpAuthMode): Promise<Record<string, string>> {
    if (authMode === 'none') return {};
    if (authMode === 'bearer-token') {
      const token = (await deps.getBearerToken?.())?.trim();
      return token ? { Authorization: `Bearer ${token}` } : {};
    }
    const token = (await deps.getOAuthAccessToken?.())?.trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function storeFinalResultRefs(
    durableJobId: string,
    accountRefId: string,
    connectionGeneration: number,
    endpoint: { readonly mcpUrl: string; readonly allowLan: boolean },
    finals: readonly { readonly mediaId: string; readonly filename?: string | undefined }[],
  ): readonly string[] {
    const createdAtMs = now();
    return finals.map((item, idx) => {
      pruneResultVault();
      const ref = `wgp_res_${durableJobId}_${idx}_${createHash('sha256')
        .update(`${item.mediaId}:${idx}`)
        .digest('hex')
        .slice(0, 12)}`;
      resultVault.set(ref, {
        accountRefId,
        connectionGeneration,
        mediaId: item.mediaId,
        mcpUrl: endpoint.mcpUrl,
        allowLan: endpoint.allowLan,
        ...(item.filename ? { filename: item.filename } : {}),
        createdAtMs,
      });
      return ref;
    });
  }

  /**
   * 3-layer guarded input resolution strictly through Main `FileRegistry`:
   * 1. `isSafeLocalPathSyntax` (rejects UNC/device/NUL/reserved DOS names)
   * 2. `lstat` walk rejecting symlinks & junctions on every component
   * 3. `realpathSync` canonicalization + optional root confinement check
   */
  async function resolveAndGuardInputFile(
    opaqueRefId: string,
  ): Promise<
    | { readonly ok: true; readonly canonicalPath: string; readonly filename: string }
    | { readonly ok: false; readonly reason: string }
  > {
    if (!deps.fileRegistry || !deps.resolveOpaqueRef) {
      return {
        ok: false,
        reason: 'Main FileRegistry is unavailable to resolve image-conditioning input references.',
      };
    }
    const opaqueRef = deps.resolveOpaqueRef(opaqueRefId);
    if (!opaqueRef) {
      return {
        ok: false,
        reason: `Unknown or revoked opaque input reference '${sanitizeSafeText(opaqueRefId, 64)}'.`,
      };
    }
    let rawPath: string;
    try {
      rawPath = deps.fileRegistry.resolvePath(opaqueRef);
    } catch {
      return {
        ok: false,
        reason: `Failed to resolve opaque input reference '${sanitizeSafeText(opaqueRefId, 64)}'.`,
      };
    }
    if (!isSafeLocalPathSyntax(rawPath)) {
      return { ok: false, reason: 'Refused unsafe local path syntax for input reference.' };
    }

    const absolutePath = path.resolve(rawPath);
    const parsedRoot = path.parse(absolutePath).root;
    const relative = path.relative(parsedRoot, absolutePath);
    const segments = relative.split(path.sep).filter(Boolean);
    let cursor = parsedRoot;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      let entry;
      try {
        entry = await lstat(cursor);
      } catch {
        return { ok: false, reason: 'Input reference file is missing or inaccessible.' };
      }
      if (entry.isSymbolicLink()) {
        return { ok: false, reason: 'Refused symlink or junction in input reference path.' };
      }
    }

    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(absolutePath);
    } catch {
      return { ok: false, reason: 'Could not canonicalize input reference path.' };
    }

    const fileStat = await stat(canonicalPath).catch(() => undefined);
    if (!fileStat || !fileStat.isFile()) {
      return { ok: false, reason: 'Input reference must resolve to a regular file.' };
    }
    if (fileStat.size === 0 || fileStat.size > MAX_UPLOAD_INPUT_BYTES) {
      return {
        ok: false,
        reason: `Input reference size (${fileStat.size} bytes) is outside allowed bounds.`,
      };
    }

    if (deps.allowedInputRoots && deps.allowedInputRoots.length > 0) {
      let confined = false;
      for (const rootCandidate of deps.allowedInputRoots) {
        try {
          const canonicalRoot = realpathSync(rootCandidate);
          if (isInsideRoot(canonicalPath, canonicalRoot)) {
            confined = true;
            break;
          }
        } catch {
          /* skip inaccessible root */
        }
      }
      if (!confined) {
        return { ok: false, reason: 'Input reference lies outside approved local roots.' };
      }
    }

    return {
      ok: true,
      canonicalPath,
      filename: path.basename(canonicalPath),
    };
  }

  async function uploadInputRef(
    client: StreamableHttpMcpClientHandle,
    endpoint: {
      readonly pinnedOrigin: string;
      readonly authMode: WanGpAuthMode;
    },
    opaqueRefId: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly remoteRef: string }
    | { readonly ok: false; readonly reason: string }
  > {
    const guarded = await resolveAndGuardInputFile(opaqueRefId);
    if (!guarded.ok) return guarded;

    const bytes = await readFile(guarded.canonicalPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const ticket = await client.callToolDetailed('wangp_session', {
      action: 'create_file_upload',
      arguments: {
        filename: guarded.filename,
        size_bytes: bytes.byteLength,
        sha256,
      },
    });
    if (ticket.isError || !isRecord(ticket.parsed)) {
      return {
        ok: false,
        reason: `WanGP failed to create upload ticket: ${sanitizeSafeText(ticket.text, 180)}`,
      };
    }

    const uploadUrlRaw =
      asNonEmptyString(ticket.parsed.upload_url) ?? asNonEmptyString(ticket.parsed.url);
    if (!uploadUrlRaw) {
      return { ok: false, reason: 'WanGP upload ticket did not include an upload_url.' };
    }

    let uploadUrl: URL;
    try {
      uploadUrl = resolvePinnedOriginUrl(uploadUrlRaw, endpoint.pinnedOrigin);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : 'Invalid WanGP upload URL.',
      };
    }

    const authHeaders = await buildAuthHeaderRecord(endpoint.authMode);
    let currentUrl = uploadUrl;
    let res: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      res = await fetchFn(currentUrl.toString(), {
        method: 'PUT',
        redirect: 'manual',
        ...(signal ? { signal } : {}),
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.byteLength),
          'X-Content-SHA256': sha256,
          ...authHeaders,
        },
        body: bytes,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || hop === MAX_REDIRECT_HOPS) {
          return { ok: false, reason: 'WanGP upload redirect blocked or exceeded limit.' };
        }
        try {
          currentUrl = resolvePinnedOriginUrl(location, endpoint.pinnedOrigin);
        } catch (err) {
          return {
            ok: false,
            reason: err instanceof Error ? err.message : 'Refused cross-origin upload redirect.',
          };
        }
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      return {
        ok: false,
        reason: `WanGP file upload failed (HTTP ${res?.status ?? 'unknown'}).`,
      };
    }

    const remoteRef =
      asNonEmptyString(ticket.parsed.document_ref) ??
      asNonEmptyString(ticket.parsed.file_ref) ??
      asNonEmptyString(ticket.parsed.source) ??
      asNonEmptyString(ticket.parsed.path) ??
      `@documents/${guarded.filename}`;
    return { ok: true, remoteRef };
  }

  return {
    providerId: 'wangp',
    capabilities: WANGP_ADAPTER_CAPABILITIES,
    get allowedDownloadHosts(): readonly string[] {
      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return WANGP_ALLOWED_DOWNLOAD_HOSTS;
      try {
        const host = new URL(endpoint.pinnedOrigin).hostname.toLowerCase();
        if (host === '127.0.0.1' || host === 'localhost') {
          return WANGP_ALLOWED_DOWNLOAD_HOSTS;
        }
        return Object.freeze([host]);
      } catch {
        return WANGP_ALLOWED_DOWNLOAD_HOSTS;
      }
    },

    async discover({ accountRefId, connectionGeneration }) {
      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return endpoint.result;

      try {
        const client = makeClient(endpoint);
        await client.initialize();
        const modelsRes = await client.callToolDetailed('wangp_models', {
          action: 'search',
          arguments: { limit: 100 },
        });
        if (modelsRes.isError) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(modelsRes.text || 'WanGP model search failed.'),
            retryable: true,
          };
        }

        const models = [...parseModelsPayload(modelsRes.parsed)];

        // Templates are optional additive metadata; tolerate servers without templates cleanly.
        try {
          const tplRes = await client.callToolDetailed('wangp_templates', {});
          if (!tplRes.isError) {
            const seen = new Set(models.map((m) => `${m.mediaKind}:${m.modelId}`));
            for (const tpl of parseTemplatesPayload(tplRes.parsed)) {
              const key = `${tpl.mediaKind}:${tpl.modelId}`;
              if (!seen.has(key)) {
                seen.add(key);
                models.push(tpl);
              }
            }
          }
        } catch {
          /* templates call is best-effort during discovery */
        }

        const snapshot: GenerationDiscoverySnapshot = {
          providerId: 'wangp',
          accountRefId,
          connectionGeneration,
          discoveredAt: new Date(now()).toISOString(),
          models,
          eligibleBalanceKnown: true,
          eligibleBalanceUnits: 0,
          balanceUnitLabel: 'local GPU (0 credits)',
        };
        return { status: 'succeeded', data: snapshot };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: true,
        };
      }
    },

    async quote(request: GenerationQuoteRequest) {
      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return endpoint.result;

      if (!request.prompt.trim()) {
        return { status: 'refused', code: 'BAD_PROMPT', message: 'Prompt cannot be empty.' };
      }
      if (request.mediaKind !== 'image' && request.mediaKind !== 'video') {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `WanGP does not support media kind '${request.mediaKind}'.`,
        };
      }

      const settings = buildWanGpSettings(request);
      try {
        const client = makeClient(endpoint);
        await client.initialize();
        const res = await client.callToolDetailed('wangp_validate', { settings });
        const parsed = res.parsed;

        if (res.isError || (isRecord(parsed) && parsed.valid === false)) {
          return {
            status: 'refused',
            code: 'POLICY_REFUSED',
            message: formatValidationRefusal(parsed, res.text),
          };
        }

        const preflightMeta = extractPreflightMeta(parsed);
        const quoteId = `wgpq_${createHash('sha256')
          .update(`${request.accountRefId}:${request.modelId}:${JSON.stringify(settings)}:${now()}`)
          .digest('hex')
          .slice(0, 16)}`;

        const quote: GenerationCreditQuote = {
          known: true,
          quoteId,
          accountRefId: request.accountRefId,
          connectionGeneration: request.connectionGeneration,
          estimatedCredits: 0,
          upperBoundCredits: 0,
          unitLabel: 'local GPU (0 credits)',
          quotedAt: new Date(now()).toISOString(),
          blocksCharge: false,
          pricingSource: 'free-local',
          ...(preflightMeta ? { preflightMeta } : {}),
        };
        return { status: 'succeeded', data: quote };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: true,
        };
      }
    },

    async submit(request: GenerationSubmitRequest) {
      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return endpoint.result;

      if (!request.prompt.trim()) {
        return { status: 'refused', code: 'BAD_PROMPT', message: 'Prompt cannot be empty.' };
      }

      const settings = buildWanGpSettings(request);

      let client: StreamableHttpMcpClientHandle;
      try {
        client = makeClient(endpoint);
        await client.initialize();
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: false,
        };
      }

      // Stage optional I2V/reference inputs strictly via Main FileRegistry + 3-layer guard.
      try {
        if (request.startImageRef) {
          const uploaded = await uploadInputRef(
            client,
            endpoint,
            request.startImageRef,
            request.signal,
          );
          if (!uploaded.ok) {
            return { status: 'refused', code: 'POLICY_REFUSED', message: uploaded.reason };
          }
          settings.image_start = uploaded.remoteRef;
        }
        if (request.endImageRef) {
          const uploaded = await uploadInputRef(
            client,
            endpoint,
            request.endImageRef,
            request.signal,
          );
          if (!uploaded.ok) {
            return { status: 'refused', code: 'POLICY_REFUSED', message: uploaded.reason };
          }
          settings.image_end = uploaded.remoteRef;
        }
        if (request.referenceAssetRefs && request.referenceAssetRefs.length > 0) {
          const uploadedRefs: string[] = [];
          for (const refId of request.referenceAssetRefs) {
            const uploaded = await uploadInputRef(client, endpoint, refId, request.signal);
            if (!uploaded.ok) {
              return { status: 'refused', code: 'POLICY_REFUSED', message: uploaded.reason };
            }
            uploadedRefs.push(uploaded.remoteRef);
          }
          settings.image_refs = uploadedRefs;
        }
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: false,
        };
      }

      const requestId = request.idempotencyKey ?? request.durableJobId;

      try {
        const genRes = await client.callToolDetailed('wangp_generate', {
          settings,
          request_id: requestId,
          wait: false,
        });

        if (genRes.isError) {
          if (isAsyncUnsupportedError(genRes.text)) {
            // Standalone Sync Fallback: dispatch wait: true in tracked background promise.
            const remoteJobId = `wangp_sync_${request.durableJobId}`;
            const controller = new AbortController();
            const entry: SyncFallbackTaskEntry = {
              durableJobId: request.durableJobId,
              accountRefId: request.accountRefId,
              connectionGeneration: request.connectionGeneration,
              controller,
              state: 'running',
              phase: 'generating (sync fallback)',
              updatedAtMs: now(),
            };
            pruneSyncTasks();
            syncTasks.set(remoteJobId, entry);

            void (async () => {
              try {
                const syncClient = makeClient(endpoint);
                await syncClient.initialize();
                if (controller.signal.aborted) {
                  entry.state = 'cancelled';
                  entry.updatedAtMs = now();
                  return;
                }
                const syncRes = await syncClient.callToolDetailed('wangp_generate', {
                  settings,
                  request_id: requestId,
                  wait: true,
                  timeout_s: syncTimeoutSeconds,
                });
                if (controller.signal.aborted) {
                  entry.state = 'cancelled';
                  entry.updatedAtMs = now();
                  return;
                }
                if (syncRes.isError) {
                  entry.state = 'failed';
                  entry.message = sanitizeSafeText(syncRes.text || 'WanGP generation failed.');
                  entry.updatedAtMs = now();
                  return;
                }
                const finals = extractFinalGalleryMediaIds(syncRes.parsed);
                if (finals.length === 0) {
                  entry.state = 'failed';
                  entry.message = 'WanGP sync generation completed without final gallery items.';
                  entry.updatedAtMs = now();
                  return;
                }
                entry.resultRefs = storeFinalResultRefs(
                  request.durableJobId,
                  request.accountRefId,
                  request.connectionGeneration,
                  endpoint,
                  finals,
                );
                entry.progressPercent = 100;
                entry.state = 'succeeded';
                entry.updatedAtMs = now();
              } catch (syncErr) {
                if (controller.signal.aborted) {
                  entry.state = 'cancelled';
                  entry.updatedAtMs = now();
                  return;
                }
                entry.state = 'failed';
                entry.message = sanitizeSafeText(
                  syncErr instanceof Error ? syncErr.message : String(syncErr),
                  180,
                );
                entry.updatedAtMs = now();
              }
            })();

            return {
              status: 'succeeded',
              data: {
                durableJobId: request.durableJobId,
                accountRefId: request.accountRefId,
                connectionGeneration: request.connectionGeneration,
                providerTaskRef: remoteJobId,
                acceptedAt: new Date(now()).toISOString(),
                remoteState: 'running',
              },
            };
          }

          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(genRes.text || 'WanGP rejected generation request.'),
            retryable: false,
          };
        }

        const parsed = genRes.parsed;
        const jobId = isRecord(parsed)
          ? (asNonEmptyString(parsed.job_id) ??
            asNonEmptyString(parsed.jobId) ??
            asNonEmptyString(parsed.id))
          : undefined;

        if (!jobId) {
          return {
            status: 'failed',
            code: 'SCHEMA_DRIFT',
            message: 'WanGP generate response did not include a job_id.',
            retryable: false,
          };
        }

        const receipt: GenerationSubmissionReceipt = {
          durableJobId: request.durableJobId,
          accountRefId: request.accountRefId,
          connectionGeneration: request.connectionGeneration,
          providerTaskRef: jobId,
          acceptedAt: new Date(now()).toISOString(),
          remoteState: 'queued',
        };
        return { status: 'succeeded', data: receipt };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: false,
        };
      }
    },

    async poll(request: GenerationPollRequest) {
      const syncEntry = syncTasks.get(request.providerTaskRef);
      if (syncEntry) {
        if (
          syncEntry.accountRefId !== request.accountRefId ||
          syncEntry.connectionGeneration !== request.connectionGeneration
        ) {
          return {
            status: 'refused',
            code: 'ACCOUNT_MISMATCH',
            message: 'Generation task belongs to a different session binding.',
          };
        }
        const snap: PersonalMcpPollResult = {
          durableJobId: request.durableJobId,
          providerTaskRef: request.providerTaskRef,
          remoteState: syncEntry.state,
          ...(syncEntry.progressPercent !== undefined
            ? { progressPercent: syncEntry.progressPercent }
            : {}),
          ...(syncEntry.resultRefs
            ? { outputCount: syncEntry.resultRefs.length, resultRefs: syncEntry.resultRefs }
            : {}),
          ...(syncEntry.message ? { message: syncEntry.message } : {}),
        };
        return { status: 'succeeded', data: snap };
      }

      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return endpoint.result;

      try {
        const client = makeClient(endpoint);
        await client.initialize();
        const res = await client.callToolDetailed('wangp_session', {
          action: 'get_job',
          arguments: {
            job_id: request.providerTaskRef,
            event_limit: 0,
          },
        });
        if (res.isError || !isRecord(res.parsed)) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(res.text || 'WanGP get_job failed.'),
            retryable: true,
          };
        }

        const rawStatus = asNonEmptyString(res.parsed.status)?.toLowerCase() ?? '';
        const { progressPercent, phase } = extractJobProgress(res.parsed);

        if (rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'succeeded') {
          const finals = extractFinalGalleryMediaIds(res.parsed);
          if (finals.length === 0) {
            return {
              status: 'failed',
              code: 'SCHEMA_DRIFT',
              message: 'WanGP job finished without any role="final" gallery items.',
              retryable: false,
            };
          }
          const resultRefs = storeFinalResultRefs(
            request.durableJobId,
            request.accountRefId,
            request.connectionGeneration,
            endpoint,
            finals,
          );
          const snap: PersonalMcpPollResult = {
            durableJobId: request.durableJobId,
            providerTaskRef: request.providerTaskRef,
            remoteState: 'succeeded',
            progressPercent: 100,
            outputCount: resultRefs.length,
            resultRefs,
            ...(phase ? { message: phase } : {}),
          };
          return { status: 'succeeded', data: snap };
        }

        if (rawStatus === 'failed' || rawStatus === 'error') {
          return {
            status: 'succeeded',
            data: {
              durableJobId: request.durableJobId,
              providerTaskRef: request.providerTaskRef,
              remoteState: 'failed',
              message: sanitizeSafeText(
                asNonEmptyString(res.parsed.error) ??
                  asNonEmptyString(res.parsed.message) ??
                  'WanGP job failed.',
              ),
            },
          };
        }

        if (rawStatus === 'cancelled' || rawStatus === 'canceled') {
          return {
            status: 'succeeded',
            data: {
              durableJobId: request.durableJobId,
              providerTaskRef: request.providerTaskRef,
              remoteState: 'cancelled',
              message: 'WanGP job cancelled.',
            },
          };
        }

        const remoteState: PersonalMcpPollResult['remoteState'] =
          rawStatus === 'queued' || rawStatus === 'pending' ? 'queued' : 'running';

        return {
          status: 'succeeded',
          data: {
            durableJobId: request.durableJobId,
            providerTaskRef: request.providerTaskRef,
            remoteState,
            ...(progressPercent !== undefined ? { progressPercent } : {}),
            ...(phase ? { message: phase } : {}),
          },
        };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: true,
        };
      }
    },

    async cancel(request: GenerationCancelRequest) {
      const syncEntry = syncTasks.get(request.providerTaskRef);
      if (syncEntry) {
        syncEntry.controller.abort();
        syncEntry.state = 'cancelled';
        syncEntry.updatedAtMs = now();
        const outcome: GenerationCancelOutcome = {
          durableJobId: request.durableJobId,
          providerTaskRef: request.providerTaskRef,
          disposition: 'remote-cancel-requested',
          creditNote: 'Stopped local tracking and aborted standalone WanGP sync request.',
        };
        return { status: 'succeeded', data: outcome };
      }

      const endpoint = getRuntimeEndpoint();
      if (!endpoint.ok) return endpoint.result;

      try {
        const client = makeClient(endpoint);
        await client.initialize();
        const res = await client.callToolDetailed('wangp_session', {
          action: 'cancel_job',
          arguments: { job_id: request.providerTaskRef },
        });
        if (res.isError) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(res.text || 'WanGP failed to cancel job.'),
            retryable: false,
          };
        }
        return {
          status: 'succeeded',
          data: {
            durableJobId: request.durableJobId,
            providerTaskRef: request.providerTaskRef,
            disposition: 'remote-cancel-requested',
            creditNote: 'Requested WanGP cooperative GPU cancellation (0 credits charged).',
          },
        };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: true,
        };
      }
    },

    async download({
      durableJobId,
      accountRefId,
      connectionGeneration,
      resultRef,
      mediaKind,
      providerTaskRef,
      signal,
    }) {
      let entry = resultVault.get(resultRef);
      if (!entry) {
        // Attempt restart-safe re-hydration from WanGP get_job before failing.
        const rehydrateEndpoint = getRuntimeEndpoint();
        if (rehydrateEndpoint.ok) {
          try {
            const client = makeClient(rehydrateEndpoint);
            await client.initialize();
            const res = await client.callToolDetailed('wangp_session', {
              action: 'get_job',
              arguments: {
                job_id: providerTaskRef ?? durableJobId,
                event_limit: 0,
              },
            });
            const status = isRecord(res.parsed)
              ? (asNonEmptyString(res.parsed.status)?.toLowerCase() ?? '')
              : '';
            if (
              !res.isError &&
              (status === 'done' || status === 'completed' || status === 'succeeded')
            ) {
              const finals = extractFinalGalleryMediaIds(res.parsed);
              if (finals.length > 0) {
                const refs = storeFinalResultRefs(
                  durableJobId,
                  accountRefId,
                  connectionGeneration,
                  rehydrateEndpoint,
                  finals,
                );
                entry = resultVault.get(resultRef);
                if (!entry) {
                  const idxMatch = resultRef.match(/_(\d+)_[0-9a-f]{12}$/iu);
                  const idx = idxMatch ? Number(idxMatch[1]) : 0;
                  const fallbackRef =
                    refs[Number.isInteger(idx) && idx >= 0 && idx < refs.length ? idx : 0];
                  if (fallbackRef) {
                    entry = resultVault.get(fallbackRef);
                  }
                }
              }
            }
          } catch {
            /* fall through to EXPIRED_RESULT */
          }
        }
      }
      if (!entry) {
        return {
          status: 'failed',
          code: 'EXPIRED_RESULT',
          message: 'WanGP download reference is unavailable or expired; refresh job status.',
          retryable: false,
        };
      }
      if (
        entry.accountRefId !== accountRefId ||
        entry.connectionGeneration !== connectionGeneration
      ) {
        return {
          status: 'refused',
          code: 'ACCOUNT_MISMATCH',
          message: 'Download reference belongs to a different WanGP session.',
        };
      }

      const verdict = evaluateEndpoint(WANGP_PROVIDER_ID, entry.mcpUrl, {
        allowExplicitLanBridge: entry.allowLan,
      });
      if (!verdict.allowed) {
        return { status: 'refused', code: 'POLICY_REFUSED', message: verdict.reason };
      }

      const endpoint = getRuntimeEndpoint();
      const authMode = endpoint.ok ? endpoint.authMode : 'none';
      const projectId = endpoint.ok ? endpoint.projectId : undefined;
      const started = now();
      const maxBytes =
        mediaKind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;

      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        Math.max(1_000, GENERATION_DOWNLOAD_TIMEOUT_MS),
      );
      const onExternalAbort = () => controller.abort();
      signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const client = makeClient({ mcpUrl: entry.mcpUrl, authMode, projectId });
        await client.initialize();
        const ticket = await client.callToolDetailed('wangp_session', {
          action: 'create_file_download',
          arguments: { source: entry.mediaId, include_sha256: true },
        });
        if (ticket.isError || !isRecord(ticket.parsed)) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(ticket.text || 'WanGP failed to create download link.'),
            retryable: true,
          };
        }

        const downloadUrlRaw =
          asNonEmptyString(ticket.parsed.download_url) ?? asNonEmptyString(ticket.parsed.url);
        if (!downloadUrlRaw) {
          return {
            status: 'failed',
            code: 'SCHEMA_DRIFT',
            message: 'WanGP create_file_download response omitted download_url.',
            retryable: false,
          };
        }
        const expectedSha256 = asNonEmptyString(ticket.parsed.sha256)?.toLowerCase();

        let currentUrl: URL;
        try {
          currentUrl = resolvePinnedOriginUrl(downloadUrlRaw, verdict.origin);
        } catch (err) {
          return {
            status: 'refused',
            code: 'POLICY_REFUSED',
            message: err instanceof Error ? err.message : 'Cross-origin download URL refused.',
          };
        }

        const authHeaders = await buildAuthHeaderRecord(authMode);
        let res: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
          res = await fetchFn(currentUrl.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: authHeaders,
          });
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            if (!location || hop === MAX_REDIRECT_HOPS) {
              return {
                status: 'refused',
                code: 'POLICY_REFUSED',
                message: 'Download redirect limit exceeded or missing redirect Location.',
              };
            }
            try {
              currentUrl = resolvePinnedOriginUrl(location, verdict.origin);
            } catch (err) {
              return {
                status: 'refused',
                code: 'POLICY_REFUSED',
                message:
                  err instanceof Error ? err.message : 'Refused cross-origin download redirect.',
              };
            }
            continue;
          }
          break;
        }

        if (!res) {
          return {
            status: 'failed',
            code: 'NETWORK_OR_TIMEOUT',
            message: 'No response received from WanGP download endpoint.',
            retryable: true,
          };
        }
        if (res.status === 404 || res.status === 410) {
          return {
            status: 'failed',
            code: 'EXPIRED_RESULT',
            message: `WanGP media artifact expired or unavailable (HTTP ${res.status}).`,
            retryable: false,
          };
        }
        if (!res.ok) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: `WanGP download failed (HTTP ${res.status}).`,
            retryable: res.status >= 500,
          };
        }

        const readResult = await readStreamBounded(res, maxBytes, controller.signal);
        if (!readResult.ok) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: readResult.reason,
            retryable: false,
          };
        }

        const actualSha256 = createHash('sha256').update(readResult.bytes).digest('hex');
        if (expectedSha256 && actualSha256 !== expectedSha256) {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: 'WanGP download SHA-256 verification failed (artifact corrupted or tampered).',
            retryable: true,
          };
        }

        const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
        return {
          status: 'succeeded',
          data: {
            resultRef,
            mediaKind,
            bytes: readResult.bytes,
            contentType,
            finalHost: currentUrl.hostname.toLowerCase(),
            elapsedMs: Math.max(0, now() - started),
            sha256: actualSha256,
            suggestedExtension: suggestExtension(mediaKind, contentType, entry.filename),
          },
        };
      } catch (err) {
        return {
          status: 'failed',
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizeSafeText(err instanceof Error ? err.message : String(err), 180),
          retryable: true,
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}
