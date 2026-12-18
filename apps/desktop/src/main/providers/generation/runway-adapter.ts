/**
 * PA-R-01 / PA-R-02 / PA-R-03: Approved Runway Personal MCP Media Generation Adapter.
 *
 * - Resolves personal account + usable credit class via `PersonalMcpService`.
 * - Discovers real models and credit balance via non-billable MCP tools (`list_models`,
 *   `show_plans_and_credits`, `estimate_cost`).
 * - Supports text-to-image & text-to-video first; enables image-conditioned variants ONLY
 *   when discovered and explicitly authorized.
 * - Fails closed on unsupported models, ineligible plans, exhausted balances, schema drift,
 *   revoked accounts, expired results, or disconnected sessions — NEVER mutates account,
 *   model, input, or price and NEVER performs an automatic chargeable retry.
 * - Keeps signed asset URLs strictly in main-process memory behind opaque `resultRef` handles.
 */

import { createHash } from 'node:crypto';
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
import type { DiscoveredMcpTool, PersonalMcpService } from './personal-mcp-service.js';

export const RUNWAY_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = Object.freeze([
  'runwayml.com',
  'cdn.runwayml.com',
  'dnznrvs05pmza.cloudfront.net',
  'storage.googleapis.com',
  'cloudfront.net',
  'amazonaws.com',
]);

export const RUNWAY_ADAPTER_CAPABILITIES: GenerationAdapterCapabilities = Object.freeze({
  mediaKinds: Object.freeze(['image', 'video'] as const),
  supportsOAuth: true,
  supportsRefresh: true,
  supportsDisconnectRevoke: true,
  supportsMultiAccount: true,
  supportsCreditQuote: true,
  supportsRemoteCancel: true,
  supportsDownloadRetry: true,
  supportsImageConditioning: true,
  supportsIdempotencyKey: false,
  supportsLegacyRouteFallback: false,
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function sanitizeSafeText(raw: string, maxLen = 200): string {
  const cleaned = raw
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replaceAll(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/gu, '[redacted-jwt]')
    .replaceAll(
      /\b(?:access_token|refresh_token|authorization|token|api_key|apikey|secret|sig|signature|x-amz-signature|ossaccesskeyid)\s*[=:]\s*[^\s&"',;)}\]]+/giu,
      '[redacted-secret]',
    )
    .replaceAll(/https?:\/\/[^\s"'<>)\]]+/giu, '[redacted-url]')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function parseNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replaceAll(',', '').trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseBalanceFromPayload(parsed: unknown, text: string): number | undefined {
  if (isRecord(parsed)) {
    for (const key of [
      'credits',
      'creditBalance',
      'credit_balance',
      'remainingCredits',
      'balance',
      'availableCredits',
    ]) {
      const n = parseNumber(parsed[key]);
      if (n !== undefined) return n;
    }
    if (isRecord(parsed.organization)) {
      const n = parseNumber(parsed.organization.creditBalance ?? parsed.organization.credits);
      if (n !== undefined) return n;
    }
    if (isRecord(parsed.data)) {
      const n = parseNumber(
        parsed.data.credits ?? parsed.data.creditBalance ?? parsed.data.balance,
      );
      if (n !== undefined) return n;
    }
  }
  const m = text.match(/(?:credits?|balance|remaining)[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)/iu);
  return m ? Number(m[1]) : undefined;
}

function parseModelsFromRunway(
  parsed: unknown,
  tools: readonly DiscoveredMcpTool[],
): readonly GenerationDiscoveredModel[] {
  const models: GenerationDiscoveredModel[] = [];
  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models)
      ? parsed.models
      : isRecord(parsed) && Array.isArray(parsed.data)
        ? parsed.data
        : [];

  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const modelId =
      asNonEmptyString(entry.id) ?? asNonEmptyString(entry.model) ?? asNonEmptyString(entry.name);
    if (!modelId) continue;
    if (entry.availability !== undefined && entry.availability !== 'available') continue;
    const entryTool = asNonEmptyString(entry.tool);
    if (
      entryTool !== undefined &&
      entryTool !== 'generate_video' &&
      entryTool !== 'generate_image'
    ) {
      continue;
    }
    const rawType =
      `${asNonEmptyString(entry.type) ?? ''} ${asNonEmptyString(entry.modality) ?? ''} ${asNonEmptyString(entry.category) ?? ''} ${modelId}`.toLowerCase();
    const isImage =
      entryTool === 'generate_image' ||
      (/image|gen4_image|nano_banana|photon/u.test(rawType) &&
        !/image_to_video|text_to_video|video/u.test(rawType));
    const mediaKind: GenerationMediaKind = isImage ? 'image' : 'video';
    const inputsArr = Array.isArray(entry.inputs)
      ? entry.inputs.filter((x): x is string => typeof x === 'string')
      : [];
    const supportsImageConditioning =
      entry.supportsImageConditioning === true ||
      entry.image_to_video === true ||
      inputsArr.includes('image') ||
      /image_to_video|turbo|gen4|gen3/u.test(rawType);
    const durations = Array.isArray(entry.durations)
      ? entry.durations.filter((d): d is number => typeof d === 'number' && Number.isFinite(d))
      : undefined;
    const aspectRatios = Array.isArray(entry.ratios)
      ? entry.ratios.filter((r): r is string => typeof r === 'string')
      : Array.isArray(entry.aspectRatios)
        ? entry.aspectRatios.filter((r): r is string => typeof r === 'string')
        : undefined;
    models.push({
      modelId,
      displayName: asNonEmptyString(entry.displayName) ?? asNonEmptyString(entry.label) ?? modelId,
      mediaKind,
      supportsImageConditioning,
      ...(aspectRatios && aspectRatios.length > 0 ? { aspectRatios } : {}),
      ...(durations && durations.length > 0 ? { durationsSeconds: durations } : {}),
      maxQuantity: 1,
      pricingSource: tools.some((t) => t.name === 'estimate_cost') ? 'provider-quote' : 'unknown',
    });
  }

  // Fallback to tool-schema enum discovery when `list_models` returns prose instead of JSON array.
  if (models.length === 0) {
    for (const tool of tools) {
      if (tool.name !== 'generate_video' && tool.name !== 'generate_image') continue;
      const kind: GenerationMediaKind = tool.name === 'generate_image' ? 'image' : 'video';
      const props = isRecord(tool.inputSchema?.properties)
        ? tool.inputSchema.properties
        : undefined;
      const modelProp = props && isRecord(props.model) ? props.model : undefined;
      const enumVals = Array.isArray(modelProp?.enum)
        ? modelProp.enum.filter((v): v is string => typeof v === 'string')
        : [];
      for (const m of enumVals) {
        models.push({
          modelId: m,
          displayName: m,
          mediaKind: kind,
          supportsImageConditioning:
            props !== undefined && ('promptImage' in props || 'referenceImages' in props),
          maxQuantity: 1,
          pricingSource: tools.some((t) => t.name === 'estimate_cost')
            ? 'provider-quote'
            : 'unknown',
        });
      }
    }
  }
  return models;
}

function extractOutputUrls(parsed: unknown, text: string): readonly string[] {
  const primaryUrls: string[] = [];
  const fallbackUrls: string[] = [];
  const seen = new Set<string>();
  const addUrl = (raw: string, primary: boolean): void => {
    const clean = raw.trim();
    if (!/^https:\/\/[^\s"'<>]+$/u.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    if (primary) primaryUrls.push(clean);
    else fallbackUrls.push(clean);
  };
  const walk = (node: unknown, inPrimary: boolean): void => {
    if (typeof node === 'string') {
      addUrl(node, inPrimary);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inPrimary);
      return;
    }
    if (isRecord(node)) {
      for (const [k, v] of Object.entries(node)) {
        // Skip thumbnail/poster/preview/avatar URLs so video tasks never download a poster image.
        if (/thumb|poster|preview|avatar|icon|cover/iu.test(k)) continue;
        if (
          /^(?:output|outputs|artifacts|video|videoUrl|video_url|mediaUrl|media_url)$/iu.test(k)
        ) {
          walk(v, true);
        } else if (/url|output|artifact|asset|video|image|download/iu.test(k)) {
          walk(v, inPrimary);
        }
      }
    }
  };
  walk(parsed, false);
  const combined = primaryUrls.length > 0 ? primaryUrls : fallbackUrls;
  if (combined.length === 0) {
    const matches = text.match(/https:\/\/[^\s"'<>)\]]+/gu) ?? [];
    for (const m of matches) {
      if (!/thumb|poster|preview/iu.test(m)) addUrl(m, false);
    }
    combined.push(...fallbackUrls);
  }
  // If both video and image URLs appear in the same payload, prefer video assets first and drop stray image previews.
  const videoOnly = combined.filter((u) => /\.(?:mp4|webm|mov)(?:\?|$)/iu.test(u));
  return videoOnly.length > 0 ? videoOnly : combined;
}

function mapRunwayTaskState(
  rawStatus: string | undefined,
): 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | undefined {
  const s = (rawStatus ?? '').trim().toUpperCase();
  if (s === 'PENDING' || s === 'QUEUED' || s === 'THROTTLED' || s === 'SUBMITTED') return 'queued';
  if (s === 'RUNNING' || s === 'PROCESSING' || s === 'IN_PROGRESS') return 'running';
  if (s === 'SUCCEEDED' || s === 'COMPLETED' || s === 'DONE' || s === 'SUCCESS') return 'succeeded';
  if (s === 'FAILED' || s === 'ERROR') return 'failed';
  if (s === 'CANCELLED' || s === 'CANCELED') return 'cancelled';
  if (s === 'EXPIRED' || s === 'GONE') return 'expired';
  return undefined;
}

function classifyErrorText(text: string): {
  readonly refused?:
    | 'INELIGIBLE_PLAN'
    | 'INSUFFICIENT_CREDITS'
    | 'POLICY_REFUSED'
    | 'ACCOUNT_REVOKED'
    | 'BAD_PROMPT';
  readonly failed?: 'RATE_LIMITED' | 'EXPIRED_RESULT' | 'SCHEMA_DRIFT';
} {
  if (
    /insufficient\s+credits?|out\s+of\s+credits?|balance\s+too\s+low|not\s+enough\s+credits/iu.test(
      text,
    )
  ) {
    return { refused: 'INSUFFICIENT_CREDITS' };
  }
  if (
    /ineligible|team\s+plan|enterprise\s+only|subscription\s+required|upgrade\s+plan|plan\s+not\s+eligible/iu.test(
      text,
    )
  ) {
    return { refused: 'INELIGIBLE_PLAN' };
  }
  if (/content\s+moderation|safety\s+policy|policy\s+violation|disallowed/iu.test(text)) {
    return { refused: 'POLICY_REFUSED' };
  }
  if (/revoked|unauthorized|invalid\s+token|token\s+expired|401/iu.test(text)) {
    return { refused: 'ACCOUNT_REVOKED' };
  }
  if (/rate\s+limit|too\s+many\s+requests|429/iu.test(text)) {
    return { failed: 'RATE_LIMITED' };
  }
  if (/expired|410|no\s+longer\s+available/iu.test(text)) {
    return { failed: 'EXPIRED_RESULT' };
  }
  if (/invalid\s+prompt|prompt\s+too\s+long|empty\s+prompt/iu.test(text)) {
    return { refused: 'BAD_PROMPT' };
  }
  return {};
}

export interface RunwayAdapterDeps {
  readonly mcpService: PersonalMcpService;
  readonly now?: (() => number) | undefined;
}

export function createRunwayPersonalAdapter(deps: RunwayAdapterDeps): PersonalMcpGenerationAdapter {
  const now = deps.now ?? (() => Date.now());
  // Main-process-only map of opaque resultRef -> signed provider download URL (NEVER serialized to renderer/DB).
  const resultUrlVault = new Map<
    string,
    { readonly accountRefId: string; readonly connectionGeneration: number; readonly url: string }
  >();
  // Last discovered snapshots per account+generation for model & balance enforcement.
  const discoveryCache = new Map<string, GenerationDiscoverySnapshot>();

  function verifyBoundAccount(
    accountRefId: string,
    connectionGeneration: number,
  ):
    | {
        readonly ok: true;
        readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
        readonly tools: readonly string[];
      }
    | { readonly ok: false; readonly result: GenerationAdapterResult<never> } {
    const acct = deps.mcpService.getBoundAccount('runway', accountRefId);
    if (!acct) {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'AUTH_REQUIRED',
          message:
            'Runway personal account is disconnected. Connect your Runway account in Settings.',
        },
      };
    }
    if (acct.connectionGeneration !== connectionGeneration) {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'STALE_CONNECTION_GENERATION',
          message: 'Runway account session changed; re-verify and re-approve before generating.',
        },
      };
    }
    if (acct.status === 'reauth-required') {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'ACCOUNT_REVOKED',
          message: 'Runway session expired or was revoked; reconnect in Settings.',
        },
      };
    }
    if (acct.creditClass === 'ineligible') {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message: 'This Runway workspace plan is not eligible for personal credit generation.',
        },
      };
    }
    return { ok: true, creditClass: acct.creditClass, tools: acct.discoveredTools };
  }

  return {
    providerId: 'runway',
    capabilities: RUNWAY_ADAPTER_CAPABILITIES,
    allowedDownloadHosts: RUNWAY_ALLOWED_DOWNLOAD_HOSTS,

    async discover({ accountRefId, connectionGeneration }) {
      const check = verifyBoundAccount(accountRefId, connectionGeneration);
      if (!check.ok) return check.result;

      const toolsRes = await deps.mcpService.listAccountTools(
        'runway',
        accountRefId,
        connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: toolsRes.message,
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: toolsRes.message };
      }

      const toolNames = new Set(toolsRes.tools.map((t) => t.name));
      let modelsParsed: unknown = undefined;
      if (toolNames.has('list_models')) {
        const res = await deps.mcpService.invokeMcpTool(
          'runway',
          accountRefId,
          connectionGeneration,
          'list_models',
          {},
        );
        if (!res.ok) {
          return res.code === 'RATE_LIMITED' ||
            res.code === 'NETWORK_OR_TIMEOUT' ||
            res.code === 'PROVIDER_ERROR'
            ? {
                status: 'failed',
                code: res.code === 'PROVIDER_ERROR' ? 'RESPONSE_INVALID' : res.code,
                message: res.message,
                retryable: res.code !== 'PROVIDER_ERROR',
              }
            : { status: 'refused', code: res.code, message: res.message };
        }
        modelsParsed = res.parsed;
      }

      let balance: number | undefined;
      const creditTool = [
        'show_plans_and_credits',
        'get_credits',
        'credits',
        'account_credits',
      ].find((n) => toolNames.has(n));
      if (creditTool) {
        const credRes = await deps.mcpService.invokeMcpTool(
          'runway',
          accountRefId,
          connectionGeneration,
          creditTool,
          {},
        );
        if (credRes.ok && !credRes.isError) {
          balance = parseBalanceFromPayload(credRes.parsed, credRes.text);
        }
      }

      const models = parseModelsFromRunway(modelsParsed, toolsRes.tools);
      const snapshot: GenerationDiscoverySnapshot = {
        providerId: 'runway',
        accountRefId,
        connectionGeneration,
        discoveredAt: new Date(now()).toISOString(),
        models,
        eligibleBalanceKnown: balance !== undefined,
        ...(balance !== undefined
          ? { eligibleBalanceUnits: balance, balanceUnitLabel: 'credits' }
          : {}),
      };
      discoveryCache.set(`${accountRefId}:${connectionGeneration}`, snapshot);
      return { status: 'succeeded', data: snapshot };
    },

    async quote(request: GenerationQuoteRequest) {
      const check = verifyBoundAccount(request.accountRefId, request.connectionGeneration);
      if (!check.ok) return check.result;

      if (!request.prompt.trim()) {
        return { status: 'refused', code: 'BAD_PROMPT', message: 'Prompt cannot be empty.' };
      }
      if (request.mediaKind !== 'image' && request.mediaKind !== 'video') {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Runway does not support '${request.mediaKind}'.`,
        };
      }

      const cacheKey = `${request.accountRefId}:${request.connectionGeneration}`;
      let discovered = discoveryCache.get(cacheKey);
      if (!discovered) {
        const discRes = await this.discover({
          accountRefId: request.accountRefId,
          connectionGeneration: request.connectionGeneration,
        });
        if (discRes.status !== 'succeeded') return discRes;
        discovered = discRes.data;
      }

      const matchedModel = discovered.models.find((m) => m.modelId === request.modelId);
      if (!matchedModel) {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Model '${request.modelId}' is not offered on this Runway account.`,
        };
      }
      if (matchedModel.mediaKind !== request.mediaKind) {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Model '${request.modelId}' generates ${matchedModel.mediaKind}, not ${request.mediaKind}.`,
        };
      }
      if (
        (request.referenceAssetRefs?.length ?? 0) > 0 &&
        !matchedModel.supportsImageConditioning
      ) {
        return {
          status: 'unsupported',
          capability: 'supportsImageConditioning',
          reason: `Model '${request.modelId}' does not support image-conditioned inputs.`,
        };
      }

      const toolsRes = await deps.mcpService.listAccountTools(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: toolsRes.message,
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: toolsRes.message };
      }

      const hasEstimateTool = toolsRes.tools.some((t) => t.name === 'estimate_cost');
      if (!hasEstimateTool) {
        return {
          status: 'succeeded',
          data: {
            known: false,
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            reason: 'Runway estimate_cost tool is unavailable; blocking unpriced spend.',
            blocksCharge: true,
          },
        };
      }

      const genToolName = request.mediaKind === 'image' ? 'generate_image' : 'generate_video';
      const estArgs: Record<string, unknown> = {
        rationale: 'Quote exact credit cost prior to user approval in JOY Media Desktop.',
        tool: genToolName,
        arguments: {
          model: request.modelId,
          promptText: request.prompt,
          ...(request.durationSeconds !== undefined ? { duration: request.durationSeconds } : {}),
          ...(request.aspectRatio ? { ratio: request.aspectRatio } : {}),
        },
      };
      const estRes = await deps.mcpService.invokeMcpTool(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
        'estimate_cost',
        estArgs,
      );
      if (!estRes.ok) {
        return estRes.code === 'RATE_LIMITED' ||
          estRes.code === 'NETWORK_OR_TIMEOUT' ||
          estRes.code === 'PROVIDER_ERROR'
          ? {
              status: 'failed',
              code: estRes.code === 'PROVIDER_ERROR' ? 'SCHEMA_DRIFT' : estRes.code,
              message: estRes.message,
              retryable: estRes.code !== 'PROVIDER_ERROR',
            }
          : { status: 'refused', code: estRes.code, message: estRes.message };
      }
      if (estRes.isError) {
        const safeText = sanitizeSafeText(estRes.text);
        const cls = classifyErrorText(estRes.text);
        if (cls.refused) return { status: 'refused', code: cls.refused, message: safeText };
        return {
          status: 'succeeded',
          data: {
            known: false,
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            reason: safeText || 'Unable to obtain Runway credit estimate.',
            blocksCharge: true,
          },
        };
      }

      const estimatedCredits =
        (isRecord(estRes.parsed)
          ? parseNumber(
              estRes.parsed.credits ??
                estRes.parsed.estimatedCredits ??
                estRes.parsed.estimated_credits ??
                estRes.parsed.cost,
            )
          : undefined) ?? parseBalanceFromPayload(estRes.parsed, estRes.text);

      if (estimatedCredits === undefined || estimatedCredits < 0) {
        return {
          status: 'succeeded',
          data: {
            known: false,
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            reason:
              'Runway estimate_cost response did not include a numeric credit cost (schema drift).',
            blocksCharge: true,
          },
        };
      }

      if (
        discovered.eligibleBalanceKnown &&
        discovered.eligibleBalanceUnits !== undefined &&
        discovered.eligibleBalanceUnits < estimatedCredits
      ) {
        return {
          status: 'refused',
          code: 'INSUFFICIENT_CREDITS',
          message: `Insufficient Runway credits (${discovered.eligibleBalanceUnits} available, ${estimatedCredits} required).`,
        };
      }

      const quoteId = `rwq_${createHash('sha256')
        .update(`${request.accountRefId}:${request.modelId}:${estimatedCredits}:${now()}`)
        .digest('hex')
        .slice(0, 16)}`;

      const quote: GenerationCreditQuote = {
        known: true,
        quoteId,
        accountRefId: request.accountRefId,
        connectionGeneration: request.connectionGeneration,
        estimatedCredits,
        upperBoundCredits: estimatedCredits,
        unitLabel: 'credits',
        quotedAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + 5 * 60_000).toISOString(),
        blocksCharge: false,
      };
      return { status: 'succeeded', data: quote };
    },

    async submit(request: GenerationSubmitRequest) {
      const check = verifyBoundAccount(request.accountRefId, request.connectionGeneration);
      if (!check.ok) return check.result;

      if (!request.approvalDigest || request.approvalDigest.trim().length < 16) {
        return {
          status: 'refused',
          code: 'APPROVAL_REQUIRED',
          message: 'Explicit user approval digest is required before submitting Runway generation.',
        };
      }
      if (!request.prompt.trim()) {
        return { status: 'refused', code: 'BAD_PROMPT', message: 'Prompt cannot be empty.' };
      }

      const toolsRes = await deps.mcpService.listAccountTools(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: toolsRes.message,
              retryable: false,
            }
          : { status: 'refused', code: toolsRes.code, message: toolsRes.message };
      }

      const toolName =
        request.mediaKind === 'image'
          ? ['generate_image', 'text_to_image'].find((n) =>
              toolsRes.tools.some((t) => t.name === n),
            )
          : ['generate_video', 'text_to_video', 'image_to_video'].find((n) =>
              toolsRes.tools.some((t) => t.name === n),
            );
      if (!toolName) {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Runway account does not expose a ${request.mediaKind} generation tool.`,
        };
      }

      const args: Record<string, unknown> = {
        rationale: 'User-approved generation in JOY Media Desktop.',
        model: request.modelId,
        promptText: request.prompt,
        ...(request.aspectRatio ? { ratio: request.aspectRatio } : {}),
        ...(request.durationSeconds !== undefined ? { duration: request.durationSeconds } : {}),
      };

      const call = await deps.mcpService.invokeMcpTool(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
        toolName,
        args,
      );
      if (!call.ok) {
        if (call.code === 'RATE_LIMITED') {
          return {
            status: 'failed',
            code: 'RATE_LIMITED',
            message: call.message,
            retryable: false,
          };
        }
        if (call.code === 'NETWORK_OR_TIMEOUT') {
          // NEVER auto-retry a potentially submitted billable request!
          return {
            status: 'failed',
            code: 'NETWORK_OR_TIMEOUT',
            message: `${call.message} Submission outcome is uncertain; reconcile before retrying.`,
            retryable: false,
          };
        }
        if (call.code === 'PROVIDER_ERROR') {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: call.message,
            retryable: false,
          };
        }
        return { status: 'refused', code: call.code, message: call.message };
      }

      if (call.isError) {
        const safeText = sanitizeSafeText(call.text);
        const cls = classifyErrorText(call.text);
        if (cls.refused) return { status: 'refused', code: cls.refused, message: safeText };
        if (cls.failed)
          return { status: 'failed', code: cls.failed, message: safeText, retryable: false };
        return { status: 'failed', code: 'RESPONSE_INVALID', message: safeText, retryable: false };
      }

      const parsed = call.parsed;
      const taskId =
        (isRecord(parsed)
          ? (asNonEmptyString(parsed.id) ??
            asNonEmptyString(parsed.taskId) ??
            asNonEmptyString(parsed.task_id) ??
            (isRecord(parsed.task) ? asNonEmptyString(parsed.task.id) : undefined))
          : undefined) ??
        call.text.match(/(?:task[_\s-]*id|id)["':=\s]+([A-Za-z0-9_-]{8,})/iu)?.[1];

      if (!taskId) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message: 'Runway generation response did not contain a task identifier (schema drift).',
          retryable: false,
        };
      }

      const receipt: GenerationSubmissionReceipt = {
        durableJobId: request.durableJobId,
        accountRefId: request.accountRefId,
        connectionGeneration: request.connectionGeneration,
        providerTaskRef: taskId,
        acceptedAt: new Date(now()).toISOString(),
        remoteState: 'queued',
      };
      return { status: 'succeeded', data: receipt };
    },

    async poll(request: GenerationPollRequest) {
      const check = verifyBoundAccount(request.accountRefId, request.connectionGeneration);
      if (!check.ok) return check.result;

      const toolsRes = await deps.mcpService.listAccountTools(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: toolsRes.message,
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: toolsRes.message };
      }

      const pollTool = ['get_task', 'get_generation', 'task_status'].find((n) =>
        toolsRes.tools.some((t) => t.name === n),
      );
      if (!pollTool) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message: 'Runway account does not expose a task polling tool.',
          retryable: false,
        };
      }

      const call = await deps.mcpService.invokeMcpTool(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
        pollTool,
        { id: request.providerTaskRef },
      );
      if (!call.ok) {
        if (call.code === 'RATE_LIMITED' || call.code === 'NETWORK_OR_TIMEOUT') {
          return { status: 'failed', code: call.code, message: call.message, retryable: true };
        }
        if (call.code === 'PROVIDER_ERROR') {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: call.message,
            retryable: false,
          };
        }
        return { status: 'refused', code: call.code, message: call.message };
      }
      if (call.isError) {
        const safeText = sanitizeSafeText(call.text);
        const cls = classifyErrorText(call.text);
        if (cls.refused) return { status: 'refused', code: cls.refused, message: safeText };
        if (cls.failed)
          return {
            status: 'failed',
            code: cls.failed,
            message: safeText,
            retryable: cls.failed === 'RATE_LIMITED',
          };
        return { status: 'failed', code: 'RESPONSE_INVALID', message: safeText, retryable: false };
      }

      const parsed = call.parsed;
      const rawStatus =
        (isRecord(parsed)
          ? (asNonEmptyString(parsed.status) ??
            asNonEmptyString(parsed.state) ??
            (isRecord(parsed.task) ? asNonEmptyString(parsed.task.status) : undefined))
          : undefined) ??
        call.text.match(
          /\b(PENDING|THROTTLED|RUNNING|SUCCEEDED|FAILED|CANCELLED|EXPIRED)\b/iu,
        )?.[1];

      const remoteState = mapRunwayTaskState(rawStatus);
      if (!remoteState) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message: `Unrecognized Runway task state '${rawStatus ?? 'missing'}'.`,
          retryable: false,
        };
      }

      const progressRaw = isRecord(parsed) ? parseNumber(parsed.progress) : undefined;
      const progressPercent =
        progressRaw !== undefined
          ? progressRaw <= 1
            ? Math.round(progressRaw * 100)
            : Math.round(progressRaw)
          : undefined;

      let resultRefs: string[] | undefined;
      if (remoteState === 'succeeded') {
        const urls = extractOutputUrls(parsed, call.text);
        if (urls.length === 0) {
          return {
            status: 'failed',
            code: 'SCHEMA_DRIFT',
            message: 'Runway task succeeded without any downloadable output URL.',
            retryable: false,
          };
        }
        resultRefs = urls.map((url, idx) => {
          const ref = `rw_res_${request.durableJobId}_${idx}_${createHash('sha256').update(url).digest('hex').slice(0, 12)}`;
          resultUrlVault.set(ref, {
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            url,
          });
          return ref;
        });
      }

      const rawFailureMsg =
        remoteState === 'failed' && isRecord(parsed)
          ? (asNonEmptyString(parsed.failure) ??
            asNonEmptyString(parsed.error) ??
            asNonEmptyString(parsed.failureCode))
          : undefined;
      const failureMsg = rawFailureMsg ? sanitizeSafeText(rawFailureMsg) : undefined;

      const snapshot: PersonalMcpPollResult = {
        durableJobId: request.durableJobId,
        providerTaskRef: request.providerTaskRef,
        remoteState,
        ...(progressPercent !== undefined ? { progressPercent } : {}),
        ...(resultRefs ? { outputCount: resultRefs.length, resultRefs } : {}),
        ...(failureMsg ? { message: failureMsg } : {}),
      };
      return { status: 'succeeded', data: snapshot };
    },

    async cancel(request: GenerationCancelRequest) {
      const check = verifyBoundAccount(request.accountRefId, request.connectionGeneration);
      if (!check.ok) return check.result;

      const toolsRes = await deps.mcpService.listAccountTools(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: toolsRes.message,
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: toolsRes.message };
      }

      const cancelTool = ['cancel_task', 'delete_task'].find((n) =>
        toolsRes.tools.some((t) => t.name === n),
      );
      if (!cancelTool) {
        return {
          status: 'unsupported',
          capability: 'supportsRemoteCancel',
          reason:
            'Runway account does not expose a remote cancel tool; you may stop tracking locally.',
        };
      }

      const call = await deps.mcpService.invokeMcpTool(
        'runway',
        request.accountRefId,
        request.connectionGeneration,
        cancelTool,
        { id: request.providerTaskRef, taskId: request.providerTaskRef },
      );
      if (!call.ok) {
        return {
          status: 'failed',
          code:
            call.code === 'RATE_LIMITED' || call.code === 'NETWORK_OR_TIMEOUT'
              ? call.code
              : 'RESPONSE_INVALID',
          message: call.message,
          retryable: call.code === 'NETWORK_OR_TIMEOUT',
        };
      }

      const outcome: GenerationCancelOutcome = {
        durableJobId: request.durableJobId,
        providerTaskRef: request.providerTaskRef,
        disposition: 'remote-cancel-requested',
        creditNote:
          'Requested Runway task cancellation; cancellation does not guarantee a credit refund.',
      };
      return { status: 'succeeded', data: outcome };
    },

    async download({ accountRefId, connectionGeneration, resultRef, mediaKind, signal }) {
      const check = verifyBoundAccount(accountRefId, connectionGeneration);
      if (!check.ok) return check.result;

      const entry = resultUrlVault.get(resultRef);
      if (!entry) {
        return {
          status: 'failed',
          code: 'EXPIRED_RESULT',
          message:
            'Authorized Runway download reference is unavailable or expired; refresh task status.',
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
          message: 'Download reference belongs to a different Runway account session.',
        };
      }

      const maxBytes =
        mediaKind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;
      const dl = await deps.mcpService.fetchAuthorizedDownload(
        entry.url,
        RUNWAY_ALLOWED_DOWNLOAD_HOSTS,
        maxBytes,
        GENERATION_DOWNLOAD_TIMEOUT_MS,
        signal,
      );
      if (!dl.ok) {
        return {
          status: 'failed',
          code:
            dl.code === 'EXPIRED_RESULT'
              ? 'EXPIRED_RESULT'
              : dl.code === 'TIMEOUT'
                ? 'NETWORK_OR_TIMEOUT'
                : 'RESPONSE_INVALID',
          message: dl.message,
          retryable: dl.code === 'TIMEOUT' || dl.code === 'DOWNLOAD_FAILED',
        };
      }

      const sha256 = createHash('sha256').update(dl.bytes).digest('hex');
      const ct = dl.contentType.toLowerCase();
      const suggestedExtension =
        mediaKind === 'video'
          ? ct.includes('webm')
            ? '.webm'
            : '.mp4'
          : ct.includes('jpeg') || ct.includes('jpg')
            ? '.jpg'
            : ct.includes('webp')
              ? '.webp'
              : '.png';

      return {
        status: 'succeeded',
        data: {
          resultRef,
          mediaKind,
          bytes: dl.bytes,
          contentType: dl.contentType,
          finalHost: dl.finalHost,
          elapsedMs: dl.elapsedMs,
          sha256,
          suggestedExtension,
        },
      };
    },
  };
}
