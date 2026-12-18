/**
 * PA-A-04: Reviewed media capability negotiation, bounded paginated discovery,
 * untrusted remote description isolation, and credible per-account pricing gate.
 */

import {
  findForbiddenSecretPaths,
  type GenerationAdapterResult,
  type GenerationCreditQuote,
  type GenerationDiscoveredModel,
  type GenerationDiscoverySnapshot,
  type GenerationMediaKind,
  type OpaqueGenerationAccountRef,
} from './adapter-contract.js';

export const MAX_DISCOVERY_PAGES = 16;
export const MAX_DISCOVERY_TOOLS = 256;
export const DEFAULT_DISCOVERY_TTL_MS = 5 * 60_000;

/** Strictly reviewed media-generation tool categories permitted for negotiation. */
export const REVIEWED_MEDIA_TOOL_ACTIONS = Object.freeze([
  'generate_image',
  'generate_video',
  'quote_generation',
  'poll_generation',
  'cancel_generation',
] as const);

export type ReviewedMediaToolAction = (typeof REVIEWED_MEDIA_TOOL_ACTIONS)[number];

export interface RawDiscoveredTool {
  readonly name: string;
  readonly action?: string | undefined;
  readonly mediaKind?: GenerationMediaKind | undefined;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly mutatesAccountOrBilling?: boolean | undefined;
  readonly supportsImageConditioning?: boolean | undefined;
  readonly aspectRatios?: readonly string[] | undefined;
  readonly durationsSeconds?: readonly number[] | undefined;
  readonly maxQuantity?: number | undefined;
  readonly pricingSource?: 'provider-quote' | 'provider-upper-bound' | 'unknown' | undefined;
}

export interface DiscoveryPageResponse {
  readonly tools: readonly RawDiscoveredTool[];
  readonly listRevision: string;
  readonly nextCursor?: string | undefined;
  readonly eligibleBalanceKnown: boolean;
  readonly eligibleBalanceUnits?: number | undefined;
  readonly balanceUnitLabel?: string | undefined;
}

export interface NegotiatedMediaTool {
  readonly toolName: string;
  readonly action: ReviewedMediaToolAction;
  readonly model: GenerationDiscoveredModel;
  /** Sanitized, untrusted plain-text summary (never interpreted as executable instruction). */
  readonly untrustedSummary: string;
  readonly remoteDescriptionTrusted: false;
}

export interface NegotiatedCapabilitySnapshot {
  readonly providerId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly listRevision: string;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
  readonly discovery: GenerationDiscoverySnapshot;
  readonly reviewedTools: readonly NegotiatedMediaTool[];
  readonly rejectedToolNames: readonly string[];
}

const REVIEWED_ACTION_SET: ReadonlySet<string> = new Set(REVIEWED_MEDIA_TOOL_ACTIONS);
const FORBIDDEN_TOOL_PATTERN =
  /\b(purchase|buy|subscribe|billing|upgrade|delete_account|transfer_credits|admin|exec|shell|eval)\b/i;

function sanitizeUntrustedDescription(raw: string | undefined): string {
  if (!raw) return '';
  // Strip control characters and clamp length; callers must treat text strictly as untrusted data.
  return raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function isSafeToolName(name: string): boolean {
  return /^[a-zA-Z0-9._:-]{1,96}$/.test(name);
}

/**
 * Negotiate bounded paginated discovery for a bound account generation, filtering
 * strictly to reviewed media-generation tools and preserving unknown balances cleanly.
 */
export async function negotiateReviewedMediaCapabilities(options: {
  readonly account: OpaqueGenerationAccountRef;
  readonly fetchPage: (cursor: string | undefined) => Promise<DiscoveryPageResponse>;
  readonly nowMs?: (() => number) | undefined;
  readonly ttlMs?: number | undefined;
  readonly maxPages?: number | undefined;
  readonly maxTools?: number | undefined;
}): Promise<GenerationAdapterResult<NegotiatedCapabilitySnapshot>> {
  const now = (options.nowMs ?? Date.now)();
  const maxPages = Math.min(
    MAX_DISCOVERY_PAGES,
    Math.max(1, options.maxPages ?? MAX_DISCOVERY_PAGES),
  );
  const maxTools = Math.min(
    MAX_DISCOVERY_TOOLS,
    Math.max(1, options.maxTools ?? MAX_DISCOVERY_TOOLS),
  );
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_DISCOVERY_TTL_MS);

  const reviewedTools: NegotiatedMediaTool[] = [];
  const rejectedToolNames: string[] = [];
  const seenNames = new Set<string>();
  const seenCursors = new Set<string>();

  let cursor: string | undefined;
  let pages = 0;
  let listRevision = '';
  let eligibleBalanceKnown = false;
  let eligibleBalanceUnits: number | undefined;
  let balanceUnitLabel: string | undefined;

  while (true) {
    if (pages >= maxPages) {
      return {
        status: 'failed',
        code: 'RESPONSE_INVALID',
        message: `Discovery pagination exceeded bounded limit (${maxPages} pages).`,
        retryable: false,
      };
    }
    const page = await options.fetchPage(cursor);
    pages += 1;

    if (findForbiddenSecretPaths(page).length > 0) {
      return {
        status: 'failed',
        code: 'RESPONSE_INVALID',
        message: 'Discovery payload contained forbidden secret or signed-URL fields.',
        retryable: false,
      };
    }
    if (!page.listRevision || page.listRevision.trim().length === 0) {
      return {
        status: 'failed',
        code: 'SCHEMA_DRIFT',
        message: 'Discovery page is missing a valid tool-list revision.',
        retryable: false,
      };
    }
    listRevision = page.listRevision;
    if (page.eligibleBalanceKnown && Number.isFinite(page.eligibleBalanceUnits)) {
      eligibleBalanceKnown = true;
      eligibleBalanceUnits = page.eligibleBalanceUnits;
      balanceUnitLabel = page.balanceUnitLabel;
    } else if (pages === 1) {
      // Unknown credits must remain strictly unknown (never coerced to 0).
      eligibleBalanceKnown = false;
      eligibleBalanceUnits = undefined;
    }

    for (const raw of page.tools) {
      if (reviewedTools.length + rejectedToolNames.length >= maxTools) {
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: `Discovery exceeded bounded tool limit (${maxTools}).`,
          retryable: false,
        };
      }
      if (!isSafeToolName(raw.name) || seenNames.has(raw.name)) {
        rejectedToolNames.push(String(raw.name ?? 'invalid'));
        continue;
      }
      seenNames.add(raw.name);

      const action = raw.action ?? '';
      if (
        raw.mutatesAccountOrBilling === true ||
        !REVIEWED_ACTION_SET.has(action) ||
        FORBIDDEN_TOOL_PATTERN.test(raw.name)
      ) {
        rejectedToolNames.push(raw.name);
        continue;
      }
      const mediaKind: GenerationMediaKind = raw.mediaKind === 'video' ? 'video' : 'image';
      const pricingSource =
        raw.pricingSource === 'provider-quote' || raw.pricingSource === 'provider-upper-bound'
          ? raw.pricingSource
          : 'unknown';

      const model: GenerationDiscoveredModel = Object.freeze({
        modelId: raw.name,
        displayName: sanitizeUntrustedDescription(raw.displayName) || raw.name,
        mediaKind,
        supportsImageConditioning: raw.supportsImageConditioning === true,
        ...(raw.aspectRatios ? { aspectRatios: Object.freeze([...raw.aspectRatios]) } : {}),
        ...(raw.durationsSeconds
          ? { durationsSeconds: Object.freeze([...raw.durationsSeconds]) }
          : {}),
        ...(raw.maxQuantity !== undefined &&
        Number.isSafeInteger(raw.maxQuantity) &&
        raw.maxQuantity > 0
          ? { maxQuantity: raw.maxQuantity }
          : {}),
        pricingSource,
      });

      reviewedTools.push(
        Object.freeze({
          toolName: raw.name,
          action: action as ReviewedMediaToolAction,
          model,
          untrustedSummary: sanitizeUntrustedDescription(raw.description),
          remoteDescriptionTrusted: false as const,
        }),
      );
    }

    if (!page.nextCursor) break;
    if (seenCursors.has(page.nextCursor)) {
      return {
        status: 'failed',
        code: 'RESPONSE_INVALID',
        message: 'Discovery pagination cursor repeated (cycle refused).',
        retryable: false,
      };
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const discovery: GenerationDiscoverySnapshot = Object.freeze({
    providerId: options.account.providerId,
    accountRefId: options.account.accountRefId,
    connectionGeneration: options.account.connectionGeneration,
    discoveredAt: new Date(now).toISOString(),
    models: Object.freeze(reviewedTools.map((t) => t.model)),
    eligibleBalanceKnown,
    ...(eligibleBalanceKnown && eligibleBalanceUnits !== undefined ? { eligibleBalanceUnits } : {}),
    ...(balanceUnitLabel !== undefined ? { balanceUnitLabel } : {}),
  });

  return {
    status: 'succeeded',
    data: Object.freeze({
      providerId: options.account.providerId,
      accountRefId: options.account.accountRefId,
      connectionGeneration: options.account.connectionGeneration,
      listRevision,
      fetchedAtMs: now,
      expiresAtMs: now + ttlMs,
      discovery,
      reviewedTools: Object.freeze(reviewedTools),
      rejectedToolNames: Object.freeze(rejectedToolNames),
    }),
  };
}

export function needsCapabilityRefresh(
  snapshot: NegotiatedCapabilitySnapshot | undefined,
  options: {
    readonly accountRefId: string;
    readonly connectionGeneration: number;
    readonly observedListRevision?: string | undefined;
    readonly nowMs?: number | undefined;
  },
): boolean {
  if (!snapshot) return true;
  if (
    snapshot.accountRefId !== options.accountRefId ||
    snapshot.connectionGeneration !== options.connectionGeneration
  ) {
    return true;
  }
  if (
    options.observedListRevision !== undefined &&
    options.observedListRevision !== snapshot.listRevision
  ) {
    return true;
  }
  const now = options.nowMs ?? Date.now();
  return now >= snapshot.expiresAtMs;
}

/**
 * Re-validates a reviewed media tool and credible credit quote at execution time (PA-A-04).
 * Blocks arbitrary/unreviewed tools, stale account generations, expired snapshots, and
 * chargeable submissions whose price is unknown or lacks a credible estimate/upper bound.
 */
export function validateReviewedToolExecution(options: {
  readonly snapshot: NegotiatedCapabilitySnapshot;
  readonly account: OpaqueGenerationAccountRef;
  readonly toolName: string;
  readonly expectedAction: ReviewedMediaToolAction;
  readonly quote: GenerationCreditQuote;
  readonly isChargeable: boolean;
  readonly nowMs?: number | undefined;
}): GenerationAdapterResult<{
  readonly tool: NegotiatedMediaTool;
  readonly quote: GenerationCreditQuote;
}> {
  const now = options.nowMs ?? Date.now();
  if (
    options.snapshot.accountRefId !== options.account.accountRefId ||
    options.snapshot.connectionGeneration !== options.account.connectionGeneration
  ) {
    return {
      status: 'refused',
      code: 'STALE_CONNECTION_GENERATION',
      message: 'Discovered capabilities belong to a different or stale account generation.',
    };
  }
  if (now >= options.snapshot.expiresAtMs) {
    return {
      status: 'failed',
      code: 'SCHEMA_DRIFT',
      message: 'Discovered media capabilities expired; refresh capabilities before executing.',
      retryable: true,
    };
  }
  const tool = options.snapshot.reviewedTools.find(
    (entry) => entry.toolName === options.toolName && entry.action === options.expectedAction,
  );
  if (!tool) {
    return {
      status: 'refused',
      code: 'POLICY_REFUSED',
      message: `Tool "${options.toolName}" is not in the reviewed media-generation allowlist for ${options.expectedAction}.`,
    };
  }
  if (options.isChargeable) {
    if (
      !options.quote.known ||
      options.quote.blocksCharge ||
      options.quote.accountRefId !== options.account.accountRefId ||
      options.quote.connectionGeneration !== options.account.connectionGeneration
    ) {
      return {
        status: 'refused',
        code: 'UNKNOWN_PRICE_BLOCKED',
        message:
          'Chargeable generation is blocked until a credible account-bound credit estimate or upper bound is available.',
      };
    }
    const credibleEstimate =
      Number.isFinite(options.quote.estimatedCredits) && options.quote.estimatedCredits >= 0;
    const credibleUpperBound =
      options.quote.upperBoundCredits !== undefined &&
      Number.isFinite(options.quote.upperBoundCredits) &&
      options.quote.upperBoundCredits >= options.quote.estimatedCredits;
    if (!credibleEstimate && !credibleUpperBound) {
      return {
        status: 'refused',
        code: 'UNKNOWN_PRICE_BLOCKED',
        message: 'Quote lacks a credible numeric estimate or upper bound.',
      };
    }
    if (
      options.quote.expiresAt !== undefined &&
      Number.isFinite(Date.parse(options.quote.expiresAt)) &&
      Date.parse(options.quote.expiresAt) <= now
    ) {
      return {
        status: 'refused',
        code: 'UNKNOWN_PRICE_BLOCKED',
        message: 'Generation price quote expired; request a fresh quote and approval.',
      };
    }
  }
  return {
    status: 'succeeded',
    data: { tool, quote: options.quote },
  };
}
