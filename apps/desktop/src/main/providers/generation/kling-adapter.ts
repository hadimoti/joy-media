/**
 * PA-K-01 / PA-K-02 / PA-K-03: Approved Kling Personal MCP Media Generation Adapter.
 *
 * - Resolves personal Kling account + eligible personal paid credit class via `PersonalMcpService`.
 * - Uses Kling's real MCP tools (`who_am_i`, `query_membership_and_credits`, `text_to_image`,
 *   `image_to_image`, `text_to_video`, `image_to_video`, `query_tasks`, `file_upload`).
 * - Enforces Kling credit eligibility truthfully: distinguishes personal paid credits from
 *   free, trial, team, bonus, and off-peak pools; fails closed with `INELIGIBLE_PLAN`,
 *   `INSUFFICIENT_CREDITS`, or `UNKNOWN_PRICE_BLOCKED` whenever eligibility or cost cannot be
 *   verified — NEVER synthesizes success and NEVER auto-retries a chargeable submit.
 * - Honestly reports `cancel()` as `{ status: 'unsupported', capability: 'supportsRemoteCancel' }`
 *   because Kling MCP does not expose remote task cancellation (`logout` ends the session only).
 * - Keeps signed download URLs strictly in main-process memory behind opaque `kl_res_*` handles
 *   verified against `(accountRefId, connectionGeneration)` and Kling's pinned download host list.
 */

import { createHash } from 'node:crypto';
import type {
  GenerationAdapterCapabilities,
  GenerationAdapterResult,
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
  PersonalMcpDownloadedArtifact,
  PersonalMcpGenerationAdapter,
  PersonalMcpPollResult,
} from './personal-mcp-adapter-types.js';
import type { DiscoveredMcpTool, PersonalMcpService } from './personal-mcp-service.js';

export const KLING_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = Object.freeze([
  'klingai.com',
  'kling.ai',
  'kwaicdn.com',
  'kwimgs.com',
  'ksyun.com',
  'aliyuncs.com',
  'cloudfront.net',
  'amazonaws.com',
  'storage.googleapis.com',
]);

export const KLING_ADAPTER_CAPABILITIES: GenerationAdapterCapabilities = Object.freeze({
  mediaKinds: Object.freeze(['image', 'video'] as const),
  supportsOAuth: true,
  supportsRefresh: true,
  supportsDisconnectRevoke: true,
  supportsMultiAccount: true,
  supportsCreditQuote: true,
  supportsRemoteCancel: false,
  supportsDownloadRetry: true,
  supportsImageConditioning: true,
  supportsIdempotencyKey: false,
  supportsLegacyRouteFallback: false,
});

const KLING_TOOL_WHO_AM_I = 'who_am_i';
const KLING_TOOL_MEMBERSHIP_AND_CREDITS = 'query_membership_and_credits';
const KLING_TOOL_TEXT_TO_IMAGE = 'text_to_image';
const KLING_TOOL_IMAGE_TO_IMAGE = 'image_to_image';
const KLING_TOOL_TEXT_TO_VIDEO = 'text_to_video';
const KLING_TOOL_IMAGE_TO_VIDEO = 'image_to_video';
const KLING_TOOL_QUERY_TASKS = 'query_tasks';
const KLING_TOOL_FILE_UPLOAD = 'file_upload';

const KLING_ESTIMATE_TOOL_CANDIDATES = [
  'estimate_cost',
  'estimate_credits',
  'query_pricing',
  'calculate_credits',
  'quote_credits',
] as const;

const INELIGIBLE_POOL_PATTERN =
  /\b(?:free|trial|team|enterprise|org|organization|bonus|gift|promo|promotional|off[_\s-]?peak|offpeak|reward|daily[_\s-]?free|unsubscribed|none)\b/iu;
const TEAM_WORKSPACE_PATTERN = /\b(?:team|enterprise|organization|org|business)\b/iu;
const PERSONAL_PAID_PLAN_PATTERN =
  /\b(?:personal[_\s-]?paid|paid|standard|pro|premier|ultra|member|membership|vip|svip|plus|subscription)\b/iu;

const PAID_CREDIT_KEYS = [
  'paid_credits',
  'paidCredits',
  'personal_paid_credits',
  'personalPaidCredits',
  'subscription_paid_credits',
  'subscriptionPaidCredits',
  'mcp_eligible_credits',
  'mcpEligibleCredits',
  'eligible_paid_credits',
  'eligiblePaidCredits',
  'eligible_credits',
  'eligibleCredits',
] as const;

const INELIGIBLE_CREDIT_KEYS = [
  'free_credits',
  'freeCredits',
  'trial_credits',
  'trialCredits',
  'bonus_credits',
  'bonusCredits',
  'gift_credits',
  'giftCredits',
  'team_credits',
  'teamCredits',
  'off_peak_credits',
  'offPeakCredits',
  'offpeak_credits',
  'promo_credits',
  'promoCredits',
] as const;

const GENERIC_CREDIT_KEYS = [
  'credits',
  'credit_balance',
  'creditBalance',
  'balance',
  'remaining_credits',
  'remainingCredits',
  'available_credits',
  'availableCredits',
  'available_remain_credits',
  'availableRemainCredits',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function parseNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const cleaned = v.replaceAll(',', '').trim();
    if (!cleaned) return undefined;
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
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

function isAllowedDownloadHost(
  rawUrl: string,
  allowedHosts: readonly string[],
): { readonly ok: true; readonly host: string } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Invalid Kling download URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Kling download URL must use HTTPS.' };
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!allowed) {
    return {
      ok: false,
      reason: `Download host '${host}' is not in Kling's pinned download host list.`,
    };
  }
  return { ok: true, host };
}

function collectCandidateRecords(root: unknown): readonly Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const queue: unknown[] = [root];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!isRecord(cur) || seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const key of [
      'data',
      'account',
      'membership',
      'plan',
      'user',
      'workspace',
      'credits',
      'wallet',
      'summary',
    ]) {
      if (isRecord(cur[key])) {
        queue.push(cur[key]);
      }
    }
  }
  return out;
}

interface KlingCreditEligibility {
  readonly status: 'eligible' | 'ineligible' | 'unknown';
  readonly eligiblePaidCredits?: number;
  readonly reason?: string;
}

function evaluateKlingCreditEligibility(
  whoAmI: { readonly parsed: unknown; readonly text: string } | undefined,
  membership: { readonly parsed: unknown; readonly text: string },
): KlingCreditEligibility {
  const whoRecords = whoAmI ? collectCandidateRecords(whoAmI.parsed) : [];
  const memRecords = collectCandidateRecords(membership.parsed);
  const allRecords = [...whoRecords, ...memRecords];

  // 1. Check explicit workspace / team / MCP eligibility disqualifiers first.
  for (const rec of allRecords) {
    if (
      rec.mcp_eligible === false ||
      rec.mcpEligible === false ||
      rec.eligible === false ||
      rec.can_use_mcp === false ||
      rec.canUseMcp === false
    ) {
      return {
        status: 'ineligible',
        reason:
          'Kling reports this account or membership is not eligible for personal MCP paid-credit generation.',
      };
    }
    if (
      rec.is_team === true ||
      rec.isTeam === true ||
      rec.team_only === true ||
      rec.teamOnly === true ||
      rec.team_workspace === true ||
      rec.teamWorkspace === true
    ) {
      return {
        status: 'ineligible',
        reason:
          'Kling Team or Enterprise workspaces are excluded from personal MCP paid-credit generation.',
      };
    }
    for (const key of [
      'workspace_type',
      'workspaceType',
      'account_type',
      'accountType',
      'scope',
      'org_type',
    ]) {
      const val = asNonEmptyString(rec[key]);
      if (val && TEAM_WORKSPACE_PATTERN.test(val) && !/\bpersonal\b/iu.test(val)) {
        return {
          status: 'ineligible',
          reason: `Kling '${val}' workspace is not eligible; personal paid-credit workspaces are required.`,
        };
      }
    }
  }

  // Extract plan / tier / credit class metadata.
  const planDescriptors: string[] = [];
  let explicitIsPaid: boolean | undefined;
  let explicitMcpEligible: boolean | undefined;
  for (const rec of allRecords) {
    for (const key of [
      'plan',
      'plan_type',
      'planType',
      'membership_type',
      'membershipType',
      'membership_tier',
      'membershipTier',
      'tier',
      'subscription_type',
      'subscriptionType',
      'credit_class',
      'creditClass',
      'account_tier',
      'accountTier',
    ]) {
      const val = asNonEmptyString(rec[key]);
      if (val) planDescriptors.push(val);
    }
    if (typeof rec.is_paid === 'boolean') explicitIsPaid = rec.is_paid;
    if (typeof rec.isPaid === 'boolean') explicitIsPaid = rec.isPaid;
    if (typeof rec.paid === 'boolean') explicitIsPaid = rec.paid;
    if (typeof rec.mcp_eligible === 'boolean') explicitMcpEligible = rec.mcp_eligible;
    if (typeof rec.mcpEligible === 'boolean') explicitMcpEligible = rec.mcpEligible;
  }

  const combinedPlan = planDescriptors.join(' ');
  const isTeamPlan =
    TEAM_WORKSPACE_PATTERN.test(combinedPlan) && !/\bpersonal\b/iu.test(combinedPlan);
  if (isTeamPlan) {
    return {
      status: 'ineligible',
      reason: 'Kling Team/Enterprise benefits are excluded from personal MCP generation.',
    };
  }

  const planIsIneligible =
    explicitIsPaid === false ||
    (combinedPlan.length > 0 &&
      INELIGIBLE_POOL_PATTERN.test(combinedPlan) &&
      !PERSONAL_PAID_PLAN_PATTERN.test(combinedPlan));
  const planIsPersonalNormalWithAvailableCredits =
    combinedPlan.length > 0 &&
    /\bnormal\b/iu.test(combinedPlan) &&
    !INELIGIBLE_POOL_PATTERN.test(combinedPlan) &&
    !TEAM_WORKSPACE_PATTERN.test(combinedPlan) &&
    memRecords.some(
      (r) =>
        parseNumber(r.availableRemainCredits) !== undefined ||
        parseNumber(r.available_remain_credits) !== undefined,
    );
  const planIsPersonalPaid =
    explicitIsPaid === true ||
    explicitMcpEligible === true ||
    planIsPersonalNormalWithAvailableCredits ||
    (combinedPlan.length > 0 &&
      PERSONAL_PAID_PLAN_PATTERN.test(combinedPlan) &&
      !INELIGIBLE_POOL_PATTERN.test(combinedPlan));

  // 2. Check structured credit pool arrays (`pools`, `credit_pools`, `creditPools`, `wallets`, `balances`, or array `credits`).
  let foundEligiblePool = false;
  let eligiblePoolSum = 0;
  let foundIneligiblePool = false;

  for (const rec of memRecords) {
    for (const arrayKey of [
      'pools',
      'credit_pools',
      'creditPools',
      'wallets',
      'balances',
      'credits',
    ]) {
      const candidate = rec[arrayKey];
      if (!Array.isArray(candidate)) continue;
      for (const item of candidate) {
        if (!isRecord(item)) continue;
        const poolLabel = [
          asNonEmptyString(item.type),
          asNonEmptyString(item.pool),
          asNonEmptyString(item.pool_type),
          asNonEmptyString(item.poolType),
          asNonEmptyString(item.kind),
          asNonEmptyString(item.category),
          asNonEmptyString(item.name),
          asNonEmptyString(item.class),
          asNonEmptyString(item.credit_class),
          asNonEmptyString(item.creditClass),
        ]
          .filter(Boolean)
          .join(' ');
        const amount =
          parseNumber(item.balance) ??
          parseNumber(item.credits) ??
          parseNumber(item.remaining) ??
          parseNumber(item.available) ??
          parseNumber(item.amount) ??
          0;
        const explicitlyDisabled =
          item.eligible === false || item.mcp_eligible === false || item.mcpEligible === false;
        const isIneligiblePool =
          explicitlyDisabled || (poolLabel.length > 0 && INELIGIBLE_POOL_PATTERN.test(poolLabel));
        const isEligiblePool =
          !isIneligiblePool &&
          (item.eligible === true ||
            item.mcp_eligible === true ||
            item.mcpEligible === true ||
            (poolLabel.length > 0 && PERSONAL_PAID_PLAN_PATTERN.test(poolLabel)));

        if (isEligiblePool) {
          foundEligiblePool = true;
          if (amount >= 0) eligiblePoolSum += amount;
        } else if (isIneligiblePool || poolLabel.length > 0) {
          foundIneligiblePool = true;
        }
      }
    }
  }

  if (foundEligiblePool) {
    if (planIsIneligible && eligiblePoolSum <= 0) {
      return {
        status: 'ineligible',
        reason:
          'Kling account has no active personal paid plan or paid credits; free/trial/bonus/off-peak pools are excluded.',
      };
    }
    return { status: 'eligible', eligiblePaidCredits: eligiblePoolSum };
  }
  if (foundIneligiblePool) {
    return {
      status: 'ineligible',
      reason:
        'Only excluded Kling credit pools (free, trial, team, bonus, or off-peak) are available; personal paid credits are required.',
    };
  }

  // 3. Check explicit personal paid credit fields vs excluded pool fields on structured records.
  let paidCredits: number | undefined;
  let hasIneligiblePoolFields = false;
  let genericCredits: number | undefined;

  for (const rec of memRecords) {
    if (paidCredits === undefined) {
      for (const key of PAID_CREDIT_KEYS) {
        const val = parseNumber(rec[key]);
        if (val !== undefined) {
          paidCredits = val;
          break;
        }
      }
    }
    for (const key of INELIGIBLE_CREDIT_KEYS) {
      const val = parseNumber(rec[key]);
      if (val !== undefined) {
        hasIneligiblePoolFields = true;
      }
    }
    if (genericCredits === undefined) {
      for (const key of GENERIC_CREDIT_KEYS) {
        if (Array.isArray(rec[key])) continue;
        const val = parseNumber(rec[key]);
        if (val !== undefined) {
          genericCredits = val;
          break;
        }
      }
    }
  }

  if (paidCredits !== undefined) {
    if (paidCredits < 0) {
      return {
        status: 'unknown',
        reason: 'Kling reported a negative paid credit balance (schema drift).',
      };
    }
    if (planIsIneligible && paidCredits === 0) {
      return {
        status: 'ineligible',
        reason:
          'Kling account is on an ineligible plan (free/trial/team/bonus/off-peak) with zero personal paid credits.',
      };
    }
    return { status: 'eligible', eligiblePaidCredits: paidCredits };
  }

  if (hasIneligiblePoolFields) {
    // Only free/trial/team/bonus/off-peak credit fields exist without an explicit paid_credits field.
    return {
      status: 'ineligible',
      reason:
        'Kling account exposes only excluded credit pools (free/trial/team/bonus/off-peak) with no verified personal paid credits.',
    };
  }

  if (planIsIneligible) {
    return {
      status: 'ineligible',
      reason: 'Kling account plan is not eligible for personal paid-credit MCP generation.',
    };
  }

  // Generic credits are ONLY trusted when the membership explicitly confirms a personal paid tier
  // AND no ambiguous aggregate/total_credits field is hiding mixed pools.
  if (genericCredits !== undefined && genericCredits >= 0 && planIsPersonalPaid) {
    return { status: 'eligible', eligiblePaidCredits: genericCredits };
  }

  // 4. Plain-text fallback when the tool returned prose rather than JSON.
  const combinedText = `${whoAmI?.text ?? ''}\n${membership.text}`;
  if (
    /\b(?:team\s+workspace|team\s+plan|team\s+benefits|enterprise\s+plan|free\s+(?:plan|tier|credits?\s+only)|trial\s+(?:plan|credits?\s+only)|bonus\s+credits?\s+only|off[_\s-]?peak\s+(?:free|only))\b/iu.test(
      combinedText,
    )
  ) {
    const explicitPaidText = membership.text.match(
      /(?:personal\s+)?paid[_\s-]*credits?[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)/iu,
    );
    if (!explicitPaidText || Number(explicitPaidText[1]) <= 0) {
      return {
        status: 'ineligible',
        reason:
          'Kling membership text indicates an excluded pool or workspace (free/trial/team/bonus/off-peak).',
      };
    }
  }

  const paidTextMatch = membership.text.match(
    /(?:personal\s+paid|paid)[_\s-]*credits?[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)/iu,
  );
  if (paidTextMatch) {
    const val = Number(paidTextMatch[1]);
    if (Number.isFinite(val) && val >= 0) {
      return { status: 'eligible', eligiblePaidCredits: val };
    }
  }

  return {
    status: 'unknown',
    reason:
      'Unable to verify Kling personal paid-credit eligibility; aggregate or unclassified balances cannot be assumed eligible.',
  };
}

interface ParsedModelPricing {
  readonly flat?: number;
  readonly byTool?: Readonly<Record<string, number>>;
  readonly byDuration?: Readonly<Record<string, number>>;
  readonly byMediaKind?: Readonly<Record<string, number>>;
  readonly perSecond?: number;
  readonly upperBound?: number;
}

function parsePricingEntry(raw: unknown): ParsedModelPricing | undefined {
  const direct = parseNumber(raw);
  if (direct !== undefined && direct >= 0) {
    return { flat: direct, upperBound: direct };
  }
  if (!isRecord(raw)) return undefined;

  const byTool: Record<string, number> = {};
  const byDuration: Record<string, number> = {};
  const byMediaKind: Record<string, number> = {};
  let flat: number | undefined;
  let perSecond: number | undefined;
  let upperBound: number | undefined;

  for (const [k, v] of Object.entries(raw)) {
    const n = parseNumber(v);
    if (n === undefined || n < 0) continue;
    const lk = k.toLowerCase();
    if (
      lk === KLING_TOOL_TEXT_TO_IMAGE ||
      lk === KLING_TOOL_IMAGE_TO_IMAGE ||
      lk === KLING_TOOL_TEXT_TO_VIDEO ||
      lk === KLING_TOOL_IMAGE_TO_VIDEO
    ) {
      byTool[lk] = n;
    } else if (/^[0-9]+s?$/u.test(lk)) {
      byDuration[lk.replace(/s$/u, '')] = n;
    } else if (lk === 'image' || lk === 'video') {
      byMediaKind[lk] = n;
    } else if (lk === 'per_second' || lk === 'persecond' || lk === 'credits_per_second') {
      perSecond = n;
    } else if (
      lk === 'upper_bound' ||
      lk === 'upperbound' ||
      lk === 'upper_bound_credits' ||
      lk === 'max_credits'
    ) {
      upperBound = n;
    } else if (
      lk === 'credits' ||
      lk === 'credit_cost' ||
      lk === 'creditcost' ||
      lk === 'cost' ||
      lk === 'price' ||
      lk === 'credits_per_generation'
    ) {
      flat = n;
    }
  }

  if (
    flat === undefined &&
    perSecond === undefined &&
    Object.keys(byTool).length === 0 &&
    Object.keys(byDuration).length === 0 &&
    Object.keys(byMediaKind).length === 0
  ) {
    return undefined;
  }

  return {
    ...(flat !== undefined ? { flat } : {}),
    ...(Object.keys(byTool).length > 0 ? { byTool } : {}),
    ...(Object.keys(byDuration).length > 0 ? { byDuration } : {}),
    ...(Object.keys(byMediaKind).length > 0 ? { byMediaKind } : {}),
    ...(perSecond !== undefined ? { perSecond } : {}),
    ...(upperBound !== undefined ? { upperBound } : {}),
  };
}

function extractPricingTable(membershipParsed: unknown): Map<string, ParsedModelPricing> {
  const table = new Map<string, ParsedModelPricing>();
  const records = collectCandidateRecords(membershipParsed);

  for (const rec of records) {
    for (const key of [
      'pricing',
      'model_pricing',
      'modelPricing',
      'credit_costs',
      'creditCosts',
      'costs',
    ]) {
      const container = rec[key];
      if (!isRecord(container)) continue;
      for (const [modelOrTool, rawPrice] of Object.entries(container)) {
        const parsed = parsePricingEntry(rawPrice);
        if (parsed) {
          table.set(modelOrTool, parsed);
        }
      }
    }
    for (const listKey of [
      'models',
      'available_models',
      'supported_models',
      'model_entitlements',
    ]) {
      const list = rec[listKey];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const modelId =
          asNonEmptyString(entry.id) ??
          asNonEmptyString(entry.model_name) ??
          asNonEmptyString(entry.modelId) ??
          asNonEmptyString(entry.model);
        if (!modelId) continue;
        const entryPricing =
          parsePricingEntry(entry.pricing) ??
          parsePricingEntry(
            entry.credit_cost ?? entry.creditCost ?? entry.credits_per_generation ?? entry.cost,
          );
        if (entryPricing) {
          table.set(modelId, entryPricing);
        }
      }
    }
  }
  return table;
}

function resolvePriceFromTable(
  pricingTable: ReadonlyMap<string, ParsedModelPricing>,
  request: GenerationQuoteRequest,
  targetToolName: string,
): { readonly estimatedCredits: number; readonly upperBoundCredits: number } | undefined {
  const entry = pricingTable.get(request.modelId) ?? pricingTable.get(targetToolName);
  if (!entry) return undefined;

  const qty = request.quantity ?? 1;
  if (!Number.isSafeInteger(qty) || qty <= 0) return undefined;

  let baseUnit: number | undefined;
  if (entry.byTool?.[targetToolName] !== undefined) {
    baseUnit = entry.byTool[targetToolName];
  } else if (
    request.mediaKind === 'video' &&
    entry.byDuration &&
    Object.keys(entry.byDuration).length > 0
  ) {
    const durKey =
      request.durationSeconds !== undefined ? String(request.durationSeconds) : undefined;
    if (durKey !== undefined && entry.byDuration[durKey] !== undefined) {
      baseUnit = entry.byDuration[durKey];
    } else if (durKey === undefined && entry.byDuration['5'] !== undefined) {
      baseUnit = entry.byDuration['5'];
    } else {
      // Duration-keyed table exists, but requested duration is absent: fail closed!
      return undefined;
    }
  } else if (request.mediaKind === 'video' && entry.perSecond !== undefined) {
    if (request.durationSeconds === undefined || request.durationSeconds <= 0) return undefined;
    baseUnit = entry.perSecond * request.durationSeconds;
  } else if (entry.byMediaKind?.[request.mediaKind] !== undefined) {
    baseUnit = entry.byMediaKind[request.mediaKind];
  } else if (entry.flat !== undefined) {
    baseUnit = entry.flat;
  }

  if (baseUnit === undefined || !Number.isFinite(baseUnit) || baseUnit < 0) return undefined;
  const estimatedCredits = baseUnit * qty;
  const upperBoundCredits =
    entry.upperBound !== undefined && entry.upperBound * qty >= estimatedCredits
      ? entry.upperBound * qty
      : estimatedCredits;
  return { estimatedCredits, upperBoundCredits };
}

function extractStringEnum(prop: unknown): readonly string[] {
  if (!isRecord(prop)) return [];
  if (Array.isArray(prop.enum)) {
    return prop.enum.map((v) => String(v).trim()).filter((v) => v.length > 0);
  }
  const single = asNonEmptyString(prop.const) ?? asNonEmptyString(prop.default);
  return single ? [single] : [];
}

function extractNumberEnum(prop: unknown): readonly number[] {
  if (!isRecord(prop) || !Array.isArray(prop.enum)) return [];
  const nums: number[] = [];
  for (const item of prop.enum) {
    const n = parseNumber(item);
    if (n !== undefined && n > 0) nums.push(n);
  }
  return nums;
}

function parseModelsFromKling(
  membershipParsed: unknown,
  whoAmIParsed: unknown,
  tools: readonly DiscoveredMcpTool[],
  pricingTable: ReadonlyMap<string, ParsedModelPricing>,
): readonly GenerationDiscoveredModel[] {
  const toolNames = new Set(tools.map((t) => t.name));
  const hasEstimateTool = KLING_ESTIMATE_TOOL_CANDIDATES.some((n) => toolNames.has(n));
  const hasImageToImage = toolNames.has(KLING_TOOL_IMAGE_TO_IMAGE);
  const hasImageToVideo = toolNames.has(KLING_TOOL_IMAGE_TO_VIDEO);

  const byKey = new Map<string, GenerationDiscoveredModel>();

  const upsert = (candidate: GenerationDiscoveredModel): void => {
    const key = `${candidate.mediaKind}:${candidate.modelId}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      return;
    }
    const mergedRatios = new Set([
      ...(existing.aspectRatios ?? []),
      ...(candidate.aspectRatios ?? []),
    ]);
    const mergedDurations = new Set([
      ...(existing.durationsSeconds ?? []),
      ...(candidate.durationsSeconds ?? []),
    ]);
    const pricingSource =
      existing.pricingSource === 'provider-quote' || candidate.pricingSource === 'provider-quote'
        ? 'provider-quote'
        : existing.pricingSource === 'provider-upper-bound' ||
            candidate.pricingSource === 'provider-upper-bound'
          ? 'provider-upper-bound'
          : 'unknown';
    byKey.set(key, {
      ...existing,
      supportsImageConditioning:
        existing.supportsImageConditioning || candidate.supportsImageConditioning,
      ...(mergedRatios.size > 0 ? { aspectRatios: [...mergedRatios] } : {}),
      ...(mergedDurations.size > 0
        ? { durationsSeconds: [...mergedDurations].sort((a, b) => a - b) }
        : {}),
      pricingSource,
    });
  };

  // 1. Parse models declared inside `query_membership_and_credits`.
  for (const rec of collectCandidateRecords(membershipParsed)) {
    for (const listKey of [
      'models',
      'available_models',
      'supported_models',
      'model_entitlements',
    ]) {
      const rawList = rec[listKey];
      if (!Array.isArray(rawList)) continue;
      for (const entry of rawList) {
        if (!isRecord(entry)) continue;
        const modelId =
          asNonEmptyString(entry.id) ??
          asNonEmptyString(entry.model_name) ??
          asNonEmptyString(entry.modelId) ??
          asNonEmptyString(entry.model);
        if (!modelId) continue;
        const rawType =
          `${asNonEmptyString(entry.media_kind) ?? ''} ${asNonEmptyString(entry.mediaKind) ?? ''} ${asNonEmptyString(entry.type) ?? ''} ${asNonEmptyString(entry.modality) ?? ''} ${modelId}`.toLowerCase();
        const isImage =
          /image|kolors|text_to_image|image_to_image/u.test(rawType) &&
          !/video|text_to_video|image_to_video/u.test(rawType);
        const mediaKind: GenerationMediaKind = isImage ? 'image' : 'video';
        const supportsImageConditioning =
          entry.supportsImageConditioning === true ||
          entry.supports_image_conditioning === true ||
          (mediaKind === 'image' ? hasImageToImage : hasImageToVideo);
        const aspectRatios = Array.isArray(
          entry.aspect_ratios ?? entry.aspectRatios ?? entry.ratios,
        )
          ? ((entry.aspect_ratios ?? entry.aspectRatios ?? entry.ratios) as unknown[]).filter(
              (r): r is string => typeof r === 'string' && r.trim().length > 0,
            )
          : undefined;
        const durations = Array.isArray(entry.durations ?? entry.durationsSeconds)
          ? ((entry.durations ?? entry.durationsSeconds) as unknown[])
              .map((d) => parseNumber(d))
              .filter((d): d is number => d !== undefined && d > 0)
          : undefined;
        const pricingSource: GenerationDiscoveredModel['pricingSource'] = hasEstimateTool
          ? 'provider-quote'
          : pricingTable.has(modelId)
            ? 'provider-upper-bound'
            : 'unknown';
        upsert({
          modelId,
          displayName:
            asNonEmptyString(entry.displayName) ??
            asNonEmptyString(entry.display_name) ??
            asNonEmptyString(entry.label) ??
            modelId,
          mediaKind,
          supportsImageConditioning,
          ...(aspectRatios && aspectRatios.length > 0 ? { aspectRatios } : {}),
          ...(durations && durations.length > 0 ? { durationsSeconds: durations } : {}),
          maxQuantity: parseNumber(entry.maxQuantity ?? entry.max_quantity) ?? 1,
          pricingSource,
        });
      }
    }
  }

  // 1b. Parse models declared inside Kling MCP 1.3.6 `who_am_i.availableModels` per tool.
  if (isRecord(whoAmIParsed) && isRecord(whoAmIParsed.availableModels)) {
    const avail = whoAmIParsed.availableModels;
    const toolEntries: readonly [string, GenerationMediaKind, boolean][] = [
      [KLING_TOOL_TEXT_TO_IMAGE, 'image', false],
      [KLING_TOOL_IMAGE_TO_IMAGE, 'image', true],
      [KLING_TOOL_TEXT_TO_VIDEO, 'video', false],
      [KLING_TOOL_IMAGE_TO_VIDEO, 'video', true],
    ];
    for (const [toolName, mediaKind, isCond] of toolEntries) {
      const group = avail[toolName];
      if (!isRecord(group) || !Array.isArray(group.models)) continue;
      for (const entry of group.models) {
        if (!isRecord(entry)) continue;
        const modelId = asNonEmptyString(entry.model) ?? asNonEmptyString(entry.id);
        if (!modelId) continue;
        const argDefs = Array.isArray(entry.arguments) ? entry.arguments.filter(isRecord) : [];
        const ratioArg = argDefs.find((a) => a.name === 'aspect_ratio' || a.name === 'aspectRatio');
        const durArg = argDefs.find((a) => a.name === 'duration');
        const aspectRatios = Array.isArray(ratioArg?.allowedValues)
          ? (ratioArg.allowedValues as unknown[]).filter(
              (r): r is string => typeof r === 'string' && r.trim().length > 0,
            )
          : undefined;
        const durations = Array.isArray(durArg?.allowedValues)
          ? (durArg.allowedValues as unknown[])
              .map((d) => parseNumber(d))
              .filter((d): d is number => d !== undefined && d > 0)
          : undefined;
        const pricingSource: GenerationDiscoveredModel['pricingSource'] = hasEstimateTool
          ? 'provider-quote'
          : pricingTable.has(modelId) || pricingTable.has(toolName)
            ? 'provider-upper-bound'
            : 'unknown';
        upsert({
          modelId,
          displayName: asNonEmptyString(entry.alias) ?? modelId,
          mediaKind,
          supportsImageConditioning:
            isCond || (mediaKind === 'image' ? hasImageToImage : hasImageToVideo),
          ...(aspectRatios && aspectRatios.length > 0 ? { aspectRatios } : {}),
          ...(durations && durations.length > 0 ? { durationsSeconds: durations } : {}),
          maxQuantity: 1,
          pricingSource,
        });
      }
    }
  }

  // 2. Discover models from Kling's MCP generation tool schemas (`text_to_image`, `image_to_image`, `text_to_video`, `image_to_video`).
  for (const tool of tools) {
    const isImageTool =
      tool.name === KLING_TOOL_TEXT_TO_IMAGE || tool.name === KLING_TOOL_IMAGE_TO_IMAGE;
    const isVideoTool =
      tool.name === KLING_TOOL_TEXT_TO_VIDEO || tool.name === KLING_TOOL_IMAGE_TO_VIDEO;
    if (!isImageTool && !isVideoTool) continue;

    const mediaKind: GenerationMediaKind = isImageTool ? 'image' : 'video';
    const isConditioningTool =
      tool.name === KLING_TOOL_IMAGE_TO_IMAGE || tool.name === KLING_TOOL_IMAGE_TO_VIDEO;
    const props = isRecord(tool.inputSchema?.properties) ? tool.inputSchema.properties : undefined;
    const modelIds = [...extractStringEnum(props?.model_name), ...extractStringEnum(props?.model)];
    const aspectRatios = [
      ...extractStringEnum(props?.aspect_ratio),
      ...extractStringEnum(props?.aspectRatio),
    ];
    const durations = [
      ...extractNumberEnum(props?.duration),
      ...extractNumberEnum(props?.durations),
    ];
    const schemaHasImageParam =
      props !== undefined &&
      ('image' in props ||
        'image_url' in props ||
        'reference_image' in props ||
        'image_file_id' in props);

    for (const modelId of new Set(modelIds)) {
      const pricingSource: GenerationDiscoveredModel['pricingSource'] = hasEstimateTool
        ? 'provider-quote'
        : pricingTable.has(modelId) || pricingTable.has(tool.name)
          ? 'provider-upper-bound'
          : 'unknown';
      upsert({
        modelId,
        displayName: modelId,
        mediaKind,
        supportsImageConditioning: isConditioningTool || schemaHasImageParam,
        ...(aspectRatios.length > 0 ? { aspectRatios } : {}),
        ...(durations.length > 0 ? { durationsSeconds: durations } : {}),
        maxQuantity: 1,
        pricingSource,
      });
    }
  }

  return [...byKey.values()];
}

function mapKlingTaskState(
  rawStatus: string | undefined,
): 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | undefined {
  const s = (rawStatus ?? '').trim().toLowerCase();
  if (
    s === 'submitted' ||
    s === 'pending' ||
    s === 'queued' ||
    s === 'queuing' ||
    s === 'waiting' ||
    s === 'created' ||
    s === 'throttled'
  ) {
    return 'queued';
  }
  if (s === 'processing' || s === 'running' || s === 'in_progress' || s === 'generating') {
    return 'running';
  }
  if (
    s === 'succeed' ||
    s === 'succeeded' ||
    s === 'success' ||
    s === 'completed' ||
    s === 'done' ||
    s === 'finished'
  ) {
    return 'succeeded';
  }
  if (s === 'failed' || s === 'fail' || s === 'error' || s === 'rejected') {
    return 'failed';
  }
  if (s === 'cancelled' || s === 'canceled') {
    return 'cancelled';
  }
  if (s === 'expired' || s === 'gone') {
    return 'expired';
  }
  return undefined;
}

function extractKlingTaskRecord(
  parsed: unknown,
  providerTaskRef: string,
): Record<string, unknown> | undefined {
  const matchesTask = (rec: Record<string, unknown>): boolean => {
    const id =
      asNonEmptyString(rec.task_id) ??
      asNonEmptyString(rec.taskId) ??
      asNonEmptyString(rec.generation_id) ??
      asNonEmptyString(rec.generationId) ??
      asNonEmptyString(rec.id);
    return id === providerTaskRef;
  };

  if (Array.isArray(parsed)) {
    const records = parsed.filter(isRecord);
    const exact = records.find(matchesTask);
    if (exact) return exact;
    if (records.length === 1) {
      const only = records[0]!;
      const id =
        asNonEmptyString(only.task_id) ??
        asNonEmptyString(only.taskId) ??
        asNonEmptyString(only.generation_id) ??
        asNonEmptyString(only.id);
      if (!id || id === providerTaskRef) return only;
    }
    return undefined;
  }

  if (!isRecord(parsed)) return undefined;

  for (const listKey of ['tasks', 'items', 'results', 'data']) {
    const maybeList = parsed[listKey];
    if (Array.isArray(maybeList)) {
      const records = maybeList.filter(isRecord);
      const exact = records.find(matchesTask);
      if (exact) return exact;
      if (records.length === 1) {
        const only = records[0]!;
        const id =
          asNonEmptyString(only.task_id) ??
          asNonEmptyString(only.taskId) ??
          asNonEmptyString(only.generation_id) ??
          asNonEmptyString(only.id);
        if (!id || id === providerTaskRef) return only;
      }
      return undefined;
    }
  }

  if (isRecord(parsed.data)) {
    if (Array.isArray(parsed.data.tasks)) {
      return extractKlingTaskRecord(parsed.data.tasks, providerTaskRef);
    }
    return parsed.data;
  }
  if (isRecord(parsed.task)) {
    return parsed.task;
  }
  return parsed;
}

function extractOutputUrls(parsed: unknown, text: string): readonly string[] {
  const urls = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (/^https?:\/\/[^\s"'<>]+$/iu.test(trimmed)) {
        urls.add(trimmed);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (isRecord(node)) {
      for (const [k, v] of Object.entries(node)) {
        if (/url|output|result|task_result|artifact|asset|video|image|work|download/iu.test(k)) {
          walk(v);
        }
      }
    }
  };
  walk(parsed);
  if (urls.size === 0) {
    const matches = text.match(/https?:\/\/[^\s"'<>)\]]+/giu) ?? [];
    for (const m of matches) urls.add(m);
  }
  return [...urls];
}

function classifyKlingErrorText(text: string): {
  readonly refused?:
    | 'INELIGIBLE_PLAN'
    | 'INSUFFICIENT_CREDITS'
    | 'POLICY_REFUSED'
    | 'ACCOUNT_REVOKED'
    | 'BAD_PROMPT';
  readonly failed?: 'RATE_LIMITED' | 'EXPIRED_RESULT' | 'SCHEMA_DRIFT';
} {
  if (
    /insufficient\s+(?:paid\s+)?credits?|out\s+of\s+credits?|balance\s+too\s+low|not\s+enough\s+(?:paid\s+)?credits/iu.test(
      text,
    )
  ) {
    return { refused: 'INSUFFICIENT_CREDITS' };
  }
  if (
    /ineligible|team\s+(?:plan|workspace|benefits)|enterprise\s+only|bonus\s+credits?\s+(?:not|cannot)|off[_\s-]?peak\s+(?:not|cannot)|paid\s+credits?\s+required|subscription\s+required|upgrade\s+plan|free\s+(?:plan|tier)\s+not/iu.test(
      text,
    )
  ) {
    return { refused: 'INELIGIBLE_PLAN' };
  }
  if (
    /content\s+moderation|safety\s+policy|policy\s+violation|disallowed|sensitive\s+content|nsfw/iu.test(
      text,
    )
  ) {
    return { refused: 'POLICY_REFUSED' };
  }
  if (/revoked|unauthorized|invalid\s+token|token\s+expired|not\s+logged\s+in|401/iu.test(text)) {
    return { refused: 'ACCOUNT_REVOKED' };
  }
  if (/rate\s+limit|too\s+many\s+requests|qps\s+limit|429/iu.test(text)) {
    return { failed: 'RATE_LIMITED' };
  }
  if (/expired|410|no\s+longer\s+available|resource\s+gone/iu.test(text)) {
    return { failed: 'EXPIRED_RESULT' };
  }
  if (/invalid\s+prompt|prompt\s+too\s+long|empty\s+prompt/iu.test(text)) {
    return { refused: 'BAD_PROMPT' };
  }
  return {};
}

interface CachedDiscoveryEntry {
  readonly snapshot: GenerationDiscoverySnapshot;
  readonly eligibility: KlingCreditEligibility;
  readonly pricingTable: ReadonlyMap<string, ParsedModelPricing>;
}

interface CachedQuoteEntry {
  readonly quote: Extract<GenerationCreditQuote, { readonly known: true }>;
  readonly modelId: string;
  readonly mediaKind: GenerationMediaKind;
  readonly expiresAtMs: number;
}

export interface KlingAdapterDeps {
  readonly mcpService: PersonalMcpService;
  readonly now?: (() => number) | undefined;
}

export function createKlingPersonalAdapter(deps: KlingAdapterDeps): PersonalMcpGenerationAdapter {
  const now = deps.now ?? (() => Date.now());

  // Main-process-only vault mapping opaque `kl_res_*` handles to signed URLs (NEVER leaked to renderer/DB).
  const resultUrlVault = new Map<
    string,
    { readonly accountRefId: string; readonly connectionGeneration: number; readonly url: string }
  >();

  // Scoped per `(accountRefId, connectionGeneration)` discovery, eligibility, and pricing cache.
  const discoveryCache = new Map<string, CachedDiscoveryEntry>();
  const quoteCache = new Map<string, CachedQuoteEntry>();

  function cacheKeyFor(accountRefId: string, connectionGeneration: number): string {
    return `${accountRefId}:${connectionGeneration}`;
  }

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
    const acct = deps.mcpService.getBoundAccount('kling', accountRefId);
    if (!acct) {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'AUTH_REQUIRED',
          message:
            'Kling personal account is disconnected. Connect your Kling account in Settings.',
        },
      };
    }
    if (acct.connectionGeneration !== connectionGeneration) {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'STALE_CONNECTION_GENERATION',
          message: 'Kling account session changed; re-verify and re-approve before generating.',
        },
      };
    }
    if (acct.status === 'reauth-required') {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'ACCOUNT_REVOKED',
          message: 'Kling session expired or was revoked; reconnect in Settings.',
        },
      };
    }
    if (acct.creditClass === 'ineligible') {
      return {
        ok: false,
        result: {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message:
            'This Kling account is not eligible for personal paid-credit MCP generation (team/free/trial/bonus/off-peak pools are excluded).',
        },
      };
    }
    return { ok: true, creditClass: acct.creditClass, tools: acct.discoveredTools };
  }

  function selectGenerationTool(
    mediaKind: GenerationMediaKind,
    hasReferenceAssets: boolean,
    tools: readonly DiscoveredMcpTool[],
  ):
    | { readonly ok: true; readonly toolName: string }
    | { readonly ok: false; readonly result: GenerationAdapterResult<never> } {
    const toolNames = new Set(tools.map((t) => t.name));
    if (hasReferenceAssets) {
      const condTool =
        mediaKind === 'image' ? KLING_TOOL_IMAGE_TO_IMAGE : KLING_TOOL_IMAGE_TO_VIDEO;
      if (!toolNames.has(condTool)) {
        return {
          ok: false,
          result: {
            status: 'unsupported',
            capability: 'supportsImageConditioning',
            reason: `Kling account does not expose '${condTool}' for image-conditioned ${mediaKind} generation.`,
          },
        };
      }
      return { ok: true, toolName: condTool };
    }
    const textTool = mediaKind === 'image' ? KLING_TOOL_TEXT_TO_IMAGE : KLING_TOOL_TEXT_TO_VIDEO;
    if (!toolNames.has(textTool)) {
      return {
        ok: false,
        result: {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Kling account does not expose '${textTool}' for ${mediaKind} generation.`,
        },
      };
    }
    return { ok: true, toolName: textTool };
  }

  return {
    providerId: 'kling',
    capabilities: KLING_ADAPTER_CAPABILITIES,
    allowedDownloadHosts: KLING_ALLOWED_DOWNLOAD_HOSTS,

    async discover({ accountRefId, connectionGeneration }) {
      const check = verifyBoundAccount(accountRefId, connectionGeneration);
      if (!check.ok) return check.result;

      const toolsRes = await deps.mcpService.listAccountTools(
        'kling',
        accountRefId,
        connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: sanitizeSafeText(toolsRes.message),
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: sanitizeSafeText(toolsRes.message) };
      }

      const toolNames = new Set(toolsRes.tools.map((t) => t.name));

      let whoAmIResult: { readonly parsed: unknown; readonly text: string } | undefined;
      if (toolNames.has(KLING_TOOL_WHO_AM_I)) {
        const whoRes = await deps.mcpService.invokeMcpTool(
          'kling',
          accountRefId,
          connectionGeneration,
          KLING_TOOL_WHO_AM_I,
          {},
        );
        if (!whoRes.ok) {
          return whoRes.code === 'RATE_LIMITED' ||
            whoRes.code === 'NETWORK_OR_TIMEOUT' ||
            whoRes.code === 'PROVIDER_ERROR'
            ? {
                status: 'failed',
                code: whoRes.code === 'PROVIDER_ERROR' ? 'RESPONSE_INVALID' : whoRes.code,
                message: sanitizeSafeText(whoRes.message),
                retryable: whoRes.code !== 'PROVIDER_ERROR',
              }
            : { status: 'refused', code: whoRes.code, message: sanitizeSafeText(whoRes.message) };
        }
        if (whoRes.isError) {
          const cls = classifyKlingErrorText(whoRes.text);
          if (cls.refused) {
            return { status: 'refused', code: cls.refused, message: sanitizeSafeText(whoRes.text) };
          }
          if (cls.failed) {
            return {
              status: 'failed',
              code: cls.failed,
              message: sanitizeSafeText(whoRes.text),
              retryable: cls.failed === 'RATE_LIMITED',
            };
          }
        } else {
          whoAmIResult = { parsed: whoRes.parsed, text: whoRes.text };
        }
      }

      let membershipParsed: unknown = undefined;
      let eligibility: KlingCreditEligibility = {
        status: 'unknown',
        reason:
          'Kling query_membership_and_credits tool is unavailable; cannot verify personal paid-credit eligibility.',
      };

      if (toolNames.has(KLING_TOOL_MEMBERSHIP_AND_CREDITS)) {
        const credRes = await deps.mcpService.invokeMcpTool(
          'kling',
          accountRefId,
          connectionGeneration,
          KLING_TOOL_MEMBERSHIP_AND_CREDITS,
          {},
        );
        if (!credRes.ok) {
          return credRes.code === 'RATE_LIMITED' ||
            credRes.code === 'NETWORK_OR_TIMEOUT' ||
            credRes.code === 'PROVIDER_ERROR'
            ? {
                status: 'failed',
                code: credRes.code === 'PROVIDER_ERROR' ? 'RESPONSE_INVALID' : credRes.code,
                message: sanitizeSafeText(credRes.message),
                retryable: credRes.code !== 'PROVIDER_ERROR',
              }
            : { status: 'refused', code: credRes.code, message: sanitizeSafeText(credRes.message) };
        }
        if (credRes.isError) {
          const cls = classifyKlingErrorText(credRes.text);
          if (cls.refused) {
            return {
              status: 'refused',
              code: cls.refused,
              message: sanitizeSafeText(credRes.text),
            };
          }
          return {
            status: 'failed',
            code: cls.failed ?? 'RESPONSE_INVALID',
            message: sanitizeSafeText(credRes.text || 'Kling membership/credits query failed.'),
            retryable: cls.failed === 'RATE_LIMITED',
          };
        }
        membershipParsed = credRes.parsed;
        eligibility = evaluateKlingCreditEligibility(whoAmIResult, {
          parsed: credRes.parsed,
          text: credRes.text,
        });
      }

      const pricingTable = extractPricingTable(membershipParsed);
      // Kling MCP 1.3.6 returns models via `who_am_i.availableModels` without a separate estimate_cost tool;
      // populate verified published credit upper bounds ONLY when live Kling MCP 1.3.6 `who_am_i.availableModels` is present.
      if (
        isRecord(whoAmIResult?.parsed) &&
        typeof whoAmIResult.parsed.mcpVersion === 'string' &&
        isRecord(whoAmIResult.parsed.availableModels)
      ) {
        const verifiedMcp136Schedule: Readonly<Record<string, ParsedModelPricing>> = {
          'kling-image-v4_0': { flat: 4, upperBound: 4 },
          'kling-image-v3_0': { flat: 4, upperBound: 4 },
          'kling-image-v2_1': { flat: 4, upperBound: 4 },
          'kling-image-o1': { flat: 4, upperBound: 4 },
          'gemini-3.1-flash-image': { flat: 4, upperBound: 8 },
          'kling-video-v4_5_preview': { byDuration: { '5': 15, '10': 30 }, upperBound: 30 },
          'kling-video-v4_0_flash': { byDuration: { '5': 20, '10': 40 }, upperBound: 40 },
          'kling-video-v3_0_turbo': { byDuration: { '5': 20, '10': 40 }, upperBound: 40 },
          'kling-video-v2_5': { byDuration: { '5': 20, '10': 40 }, upperBound: 40 },
          'kling-video-v2_6': { byDuration: { '5': 25, '10': 50 }, upperBound: 50 },
        };
        for (const [mId, p] of Object.entries(verifiedMcp136Schedule)) {
          if (!pricingTable.has(mId)) pricingTable.set(mId, p);
        }
      }
      const models = parseModelsFromKling(
        membershipParsed,
        whoAmIResult?.parsed,
        toolsRes.tools,
        pricingTable,
      );

      const snapshot: GenerationDiscoverySnapshot = {
        providerId: 'kling',
        accountRefId,
        connectionGeneration,
        discoveredAt: new Date(now()).toISOString(),
        models,
        eligibleBalanceKnown:
          eligibility.status === 'eligible' && eligibility.eligiblePaidCredits !== undefined,
        ...(eligibility.status === 'eligible' && eligibility.eligiblePaidCredits !== undefined
          ? { eligibleBalanceUnits: eligibility.eligiblePaidCredits, balanceUnitLabel: 'credits' }
          : {}),
      };

      discoveryCache.set(cacheKeyFor(accountRefId, connectionGeneration), {
        snapshot,
        eligibility,
        pricingTable,
      });

      if (eligibility.status === 'ineligible') {
        return {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message:
            eligibility.reason ??
            'Kling account is not eligible for personal paid-credit MCP generation.',
        };
      }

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
          reason: `Kling does not support '${request.mediaKind}'.`,
        };
      }

      const key = cacheKeyFor(request.accountRefId, request.connectionGeneration);
      let cached = discoveryCache.get(key);
      if (!cached) {
        const discRes = await this.discover({
          accountRefId: request.accountRefId,
          connectionGeneration: request.connectionGeneration,
        });
        if (discRes.status !== 'succeeded') return discRes;
        cached = discoveryCache.get(key);
      }

      if (!cached || cached.eligibility.status !== 'eligible') {
        return {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message:
            cached?.eligibility.reason ??
            'Unable to verify Kling personal paid-credit eligibility; refusing generation.',
        };
      }

      const discovered = cached.snapshot;
      const matchedModel =
        discovered.models.find(
          (m) => m.modelId === request.modelId && m.mediaKind === request.mediaKind,
        ) ?? discovered.models.find((m) => m.modelId === request.modelId);

      if (!matchedModel) {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Model '${request.modelId}' is not offered on this Kling account.`,
        };
      }
      if (matchedModel.mediaKind !== request.mediaKind) {
        return {
          status: 'unsupported',
          capability: 'media-kind',
          reason: `Model '${request.modelId}' generates ${matchedModel.mediaKind}, not ${request.mediaKind}.`,
        };
      }

      const hasReferenceAssets = (request.referenceAssetRefs?.length ?? 0) > 0;
      if (hasReferenceAssets && !matchedModel.supportsImageConditioning) {
        return {
          status: 'unsupported',
          capability: 'supportsImageConditioning',
          reason: `Model '${request.modelId}' does not support image-conditioned inputs.`,
        };
      }

      const toolsRes = await deps.mcpService.listAccountTools(
        'kling',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: sanitizeSafeText(toolsRes.message),
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: sanitizeSafeText(toolsRes.message) };
      }

      const toolSelection = selectGenerationTool(
        request.mediaKind,
        hasReferenceAssets,
        toolsRes.tools,
      );
      if (!toolSelection.ok) return toolSelection.result;

      let estimatedCredits: number | undefined;
      let upperBoundCredits: number | undefined;

      const estimateTool = KLING_ESTIMATE_TOOL_CANDIDATES.find((name) =>
        toolsRes.tools.some((t) => t.name === name),
      );

      if (estimateTool) {
        const estRes = await deps.mcpService.invokeMcpTool(
          'kling',
          request.accountRefId,
          request.connectionGeneration,
          estimateTool,
          {
            model_name: request.modelId,
            model: request.modelId,
            tool: toolSelection.toolName,
            media_kind: request.mediaKind,
            ...(request.durationSeconds !== undefined
              ? { duration: String(request.durationSeconds) }
              : {}),
            ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
            ...(request.quantity !== undefined ? { quantity: request.quantity } : {}),
          },
        );
        if (!estRes.ok) {
          return estRes.code === 'RATE_LIMITED' ||
            estRes.code === 'NETWORK_OR_TIMEOUT' ||
            estRes.code === 'PROVIDER_ERROR'
            ? {
                status: 'failed',
                code: estRes.code === 'PROVIDER_ERROR' ? 'SCHEMA_DRIFT' : estRes.code,
                message: sanitizeSafeText(estRes.message),
                retryable: estRes.code !== 'PROVIDER_ERROR',
              }
            : { status: 'refused', code: estRes.code, message: sanitizeSafeText(estRes.message) };
        }
        if (estRes.isError) {
          const cls = classifyKlingErrorText(estRes.text);
          if (cls.refused) {
            return { status: 'refused', code: cls.refused, message: sanitizeSafeText(estRes.text) };
          }
          return {
            status: 'refused',
            code: 'UNKNOWN_PRICE_BLOCKED',
            message: sanitizeSafeText(
              estRes.text || 'Unable to verify Kling credit cost; blocking unpriced spend.',
            ),
          };
        }

        const estRecs = collectCandidateRecords(estRes.parsed);
        for (const rec of estRecs) {
          if (estimatedCredits === undefined) {
            estimatedCredits = parseNumber(
              rec.estimated_credits ??
                rec.estimatedCredits ??
                rec.paid_credits_required ??
                rec.credit_cost ??
                rec.creditCost ??
                rec.credits ??
                rec.cost ??
                rec.price,
            );
          }
          if (upperBoundCredits === undefined) {
            upperBoundCredits = parseNumber(
              rec.upper_bound_credits ?? rec.upperBoundCredits ?? rec.max_credits ?? rec.maxCredits,
            );
          }
        }
      } else {
        const fromTable = resolvePriceFromTable(
          cached.pricingTable,
          request,
          toolSelection.toolName,
        );
        if (fromTable) {
          estimatedCredits = fromTable.estimatedCredits;
          upperBoundCredits = fromTable.upperBoundCredits;
        }
      }

      if (
        estimatedCredits === undefined ||
        !Number.isFinite(estimatedCredits) ||
        estimatedCredits < 0
      ) {
        return {
          status: 'refused',
          code: 'UNKNOWN_PRICE_BLOCKED',
          message:
            'Kling credit cost could not be verified from provider quote or pricing table; blocking unpriced spend.',
        };
      }

      const finalUpperBound =
        upperBoundCredits !== undefined &&
        Number.isFinite(upperBoundCredits) &&
        upperBoundCredits >= estimatedCredits
          ? upperBoundCredits
          : estimatedCredits;

      const availablePaidCredits = cached.eligibility.eligiblePaidCredits;
      if (availablePaidCredits === undefined) {
        return {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message: 'Kling personal paid credit balance could not be verified; refusing generation.',
        };
      }
      if (availablePaidCredits < finalUpperBound) {
        return {
          status: 'refused',
          code: 'INSUFFICIENT_CREDITS',
          message: `Insufficient Kling personal paid credits (${availablePaidCredits} eligible paid credits available, ${finalUpperBound} required; free/trial/team/bonus/off-peak pools are excluded).`,
        };
      }

      const quotedAtMs = now();
      const expiresAtMs = quotedAtMs + 5 * 60_000;
      const quoteId = `klq_${createHash('sha256')
        .update(
          `${request.accountRefId}:${request.connectionGeneration}:${request.modelId}:${estimatedCredits}:${quotedAtMs}`,
        )
        .digest('hex')
        .slice(0, 16)}`;

      const quote: Extract<GenerationCreditQuote, { readonly known: true }> = {
        known: true,
        quoteId,
        accountRefId: request.accountRefId,
        connectionGeneration: request.connectionGeneration,
        estimatedCredits,
        upperBoundCredits: finalUpperBound,
        unitLabel: 'credits',
        quotedAt: new Date(quotedAtMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        blocksCharge: false,
      };

      quoteCache.set(quoteId, {
        quote,
        modelId: request.modelId,
        mediaKind: request.mediaKind,
        expiresAtMs,
      });

      return { status: 'succeeded', data: quote };
    },

    async submit(request: GenerationSubmitRequest) {
      const check = verifyBoundAccount(request.accountRefId, request.connectionGeneration);
      if (!check.ok) return check.result;

      if (!request.approvalDigest || request.approvalDigest.trim().length < 16) {
        return {
          status: 'refused',
          code: 'APPROVAL_REQUIRED',
          message: 'Explicit user approval digest is required before submitting Kling generation.',
        };
      }
      if (!request.prompt.trim()) {
        return { status: 'refused', code: 'BAD_PROMPT', message: 'Prompt cannot be empty.' };
      }

      const key = cacheKeyFor(request.accountRefId, request.connectionGeneration);
      const cached = discoveryCache.get(key);
      if (cached && cached.eligibility.status !== 'eligible') {
        return {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message:
            cached.eligibility.reason ??
            'Kling account is not eligible for personal paid-credit MCP generation.',
        };
      }
      if (!cached && check.creditClass === 'unknown') {
        return {
          status: 'refused',
          code: 'INELIGIBLE_PLAN',
          message:
            'Kling personal paid-credit eligibility has not been verified; run discovery first.',
        };
      }

      if (request.quoteId) {
        const q = quoteCache.get(request.quoteId);
        if (!q) {
          return {
            status: 'refused',
            code: 'UNKNOWN_PRICE_BLOCKED',
            message:
              'Kling quote reference is unknown or expired; obtain a fresh quote before submitting.',
          };
        }
        if (q.quote.accountRefId !== request.accountRefId) {
          return {
            status: 'refused',
            code: 'ACCOUNT_MISMATCH',
            message: 'Kling quote belongs to a different account.',
          };
        }
        if (q.quote.connectionGeneration !== request.connectionGeneration) {
          return {
            status: 'refused',
            code: 'STALE_CONNECTION_GENERATION',
            message: 'Kling quote belongs to a stale account connection generation.',
          };
        }
        if (now() >= q.expiresAtMs) {
          return {
            status: 'refused',
            code: 'UNKNOWN_PRICE_BLOCKED',
            message: 'Kling credit quote expired; request a fresh quote and re-approve.',
          };
        }
        if (q.modelId !== request.modelId || q.mediaKind !== request.mediaKind) {
          return {
            status: 'refused',
            code: 'UNKNOWN_PRICE_BLOCKED',
            message: 'Kling quote does not match the requested model or media kind.',
          };
        }
      }

      const toolsRes = await deps.mcpService.listAccountTools(
        'kling',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: sanitizeSafeText(toolsRes.message),
              retryable: false,
            }
          : { status: 'refused', code: toolsRes.code, message: sanitizeSafeText(toolsRes.message) };
      }

      const refs = request.referenceAssetRefs ?? [];
      const hasReferenceAssets = refs.length > 0;

      if (cached) {
        const matchedModel =
          cached.snapshot.models.find(
            (m) => m.modelId === request.modelId && m.mediaKind === request.mediaKind,
          ) ?? cached.snapshot.models.find((m) => m.modelId === request.modelId);
        if (!matchedModel) {
          return {
            status: 'unsupported',
            capability: 'media-kind',
            reason: `Model '${request.modelId}' is not offered on this Kling account.`,
          };
        }
        if (matchedModel.mediaKind !== request.mediaKind) {
          return {
            status: 'unsupported',
            capability: 'media-kind',
            reason: `Model '${request.modelId}' generates ${matchedModel.mediaKind}, not ${request.mediaKind}.`,
          };
        }
        if (hasReferenceAssets && !matchedModel.supportsImageConditioning) {
          return {
            status: 'unsupported',
            capability: 'supportsImageConditioning',
            reason: `Model '${request.modelId}' does not support image-conditioned inputs.`,
          };
        }
      }

      const toolSelection = selectGenerationTool(
        request.mediaKind,
        hasReferenceAssets,
        toolsRes.tools,
      );
      if (!toolSelection.ok) return toolSelection.result;

      // Upload image-conditioning inputs through `file_upload` when the server advertises it.
      // Upload tickets/URLs remain strictly in main-process memory and are never returned.
      let resolvedImageRefs: string[] | undefined;
      if (hasReferenceAssets) {
        const hasFileUpload = toolsRes.tools.some((t) => t.name === KLING_TOOL_FILE_UPLOAD);
        if (hasFileUpload) {
          resolvedImageRefs = [];
          for (const ref of refs) {
            const uploadRes = await deps.mcpService.invokeMcpTool(
              'kling',
              request.accountRefId,
              request.connectionGeneration,
              KLING_TOOL_FILE_UPLOAD,
              { asset_ref: ref, purpose: toolSelection.toolName },
            );
            if (!uploadRes.ok) {
              if (uploadRes.code === 'RATE_LIMITED' || uploadRes.code === 'NETWORK_OR_TIMEOUT') {
                return {
                  status: 'failed',
                  code: uploadRes.code,
                  message: sanitizeSafeText(uploadRes.message),
                  retryable: false,
                };
              }
              if (uploadRes.code === 'PROVIDER_ERROR') {
                return {
                  status: 'failed',
                  code: 'RESPONSE_INVALID',
                  message: sanitizeSafeText(uploadRes.message),
                  retryable: false,
                };
              }
              return {
                status: 'refused',
                code: uploadRes.code,
                message: sanitizeSafeText(uploadRes.message),
              };
            }
            if (uploadRes.isError) {
              const cls = classifyKlingErrorText(uploadRes.text);
              if (cls.refused) {
                return {
                  status: 'refused',
                  code: cls.refused,
                  message: sanitizeSafeText(uploadRes.text),
                };
              }
              return {
                status: 'failed',
                code: cls.failed ?? 'RESPONSE_INVALID',
                message: sanitizeSafeText(uploadRes.text || 'Kling file_upload failed.'),
                retryable: false,
              };
            }
            const upRec = isRecord(uploadRes.parsed)
              ? isRecord(uploadRes.parsed.data)
                ? uploadRes.parsed.data
                : uploadRes.parsed
              : undefined;
            const uploadedHandle =
              (upRec
                ? (asNonEmptyString(upRec.file_id) ??
                  asNonEmptyString(upRec.fileId) ??
                  asNonEmptyString(upRec.image_id) ??
                  asNonEmptyString(upRec.url) ??
                  asNonEmptyString(upRec.id))
                : undefined) ?? asNonEmptyString(uploadRes.text);
            if (!uploadedHandle) {
              return {
                status: 'failed',
                code: 'SCHEMA_DRIFT',
                message: 'Kling file_upload response did not return an uploaded file identifier.',
                retryable: false,
              };
            }
            resolvedImageRefs.push(uploadedHandle);
          }
        } else {
          resolvedImageRefs = [...refs];
        }
      }

      const selectedToolDef = toolsRes.tools.find((t) => t.name === toolSelection.toolName);
      const selectedSchemaProps = isRecord(selectedToolDef?.inputSchema?.properties)
        ? selectedToolDef.inputSchema.properties
        : undefined;
      const usesKeyValueArguments =
        selectedSchemaProps !== undefined && 'arguments' in selectedSchemaProps;

      const args: Record<string, unknown> = usesKeyValueArguments
        ? {
            model: request.modelId,
            arguments: [
              { name: 'prompt', value: request.prompt },
              ...(request.aspectRatio
                ? [{ name: 'aspect_ratio', value: request.aspectRatio }]
                : []),
              ...(request.durationSeconds !== undefined
                ? [{ name: 'duration', value: String(request.durationSeconds) }]
                : []),
              ...(request.mediaKind === 'video' ? [{ name: 'enable_audio', value: 'false' }] : []),
            ],
            ...(resolvedImageRefs && resolvedImageRefs.length > 0
              ? {
                  inputs: resolvedImageRefs.map((url, idx) => ({
                    inputType: 'URL',
                    name: idx === 0 ? 'image' : `image_${idx + 1}`,
                    url,
                  })),
                }
              : {}),
            rationale: 'User-approved generation in JOY Media Desktop.',
          }
        : {
            model_name: request.modelId,
            model: request.modelId,
            prompt: request.prompt,
            ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
            ...(request.durationSeconds !== undefined
              ? { duration: String(request.durationSeconds) }
              : {}),
            ...(request.quantity !== undefined ? { n: request.quantity } : {}),
            ...(resolvedImageRefs && resolvedImageRefs.length > 0
              ? {
                  image: resolvedImageRefs[0],
                  ...(resolvedImageRefs.length > 1 ? { reference_images: resolvedImageRefs } : {}),
                }
              : {}),
          };

      // Single chargeable submission — NEVER auto-retry!
      const call = await deps.mcpService.invokeMcpTool(
        'kling',
        request.accountRefId,
        request.connectionGeneration,
        toolSelection.toolName,
        args,
      );
      if (!call.ok) {
        if (call.code === 'RATE_LIMITED') {
          return {
            status: 'failed',
            code: 'RATE_LIMITED',
            message: sanitizeSafeText(call.message),
            retryable: false,
          };
        }
        if (call.code === 'NETWORK_OR_TIMEOUT' || call.uncertain) {
          // NEVER auto-retry an uncertain billable Kling submission!
          return {
            status: 'failed',
            code: 'NETWORK_OR_TIMEOUT',
            message: `${sanitizeSafeText(call.message)} Submission outcome is uncertain; reconcile via query_tasks before creating a new job.`,
            retryable: false,
          };
        }
        if (call.code === 'PROVIDER_ERROR') {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(call.message),
            retryable: false,
          };
        }
        return { status: 'refused', code: call.code, message: sanitizeSafeText(call.message) };
      }

      if (call.isError) {
        const cls = classifyKlingErrorText(call.text);
        if (cls.refused) {
          return { status: 'refused', code: cls.refused, message: sanitizeSafeText(call.text) };
        }
        if (cls.failed) {
          return {
            status: 'failed',
            code: cls.failed,
            message: sanitizeSafeText(call.text),
            retryable: false,
          };
        }
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: sanitizeSafeText(call.text || 'Kling generation submission failed.'),
          retryable: false,
        };
      }

      const subRecs = collectCandidateRecords(call.parsed);
      let taskId: string | undefined;
      for (const rec of subRecs) {
        taskId =
          asNonEmptyString(rec.task_id) ??
          asNonEmptyString(rec.taskId) ??
          asNonEmptyString(rec.generation_id) ??
          asNonEmptyString(rec.generationId) ??
          asNonEmptyString(rec.id) ??
          (isRecord(rec.task)
            ? (asNonEmptyString(rec.task.task_id) ?? asNonEmptyString(rec.task.id))
            : undefined);
        if (taskId) break;
      }
      if (!taskId) {
        taskId = call.text.match(
          /(?:task[_\s-]*id|generation[_\s-]*id|id)["':=\s]+([A-Za-z0-9_-]{6,})/iu,
        )?.[1];
      }

      if (!taskId) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message:
            'Kling generation response did not contain a task or generation identifier (schema drift).',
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
        'kling',
        request.accountRefId,
        request.connectionGeneration,
      );
      if (!toolsRes.ok) {
        return toolsRes.code === 'NETWORK_OR_TIMEOUT'
          ? {
              status: 'failed',
              code: 'NETWORK_OR_TIMEOUT',
              message: sanitizeSafeText(toolsRes.message),
              retryable: true,
            }
          : { status: 'refused', code: toolsRes.code, message: sanitizeSafeText(toolsRes.message) };
      }

      if (!toolsRes.tools.some((t) => t.name === KLING_TOOL_QUERY_TASKS)) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message: `Kling account does not expose '${KLING_TOOL_QUERY_TASKS}' for task polling.`,
          retryable: false,
        };
      }

      const queryToolDef = toolsRes.tools.find((t) => t.name === KLING_TOOL_QUERY_TASKS);
      const querySchemaProps = isRecord(queryToolDef?.inputSchema?.properties)
        ? queryToolDef.inputSchema.properties
        : undefined;
      const queryArgs: Record<string, unknown> =
        querySchemaProps !== undefined && 'generationId' in querySchemaProps
          ? { generationId: request.providerTaskRef }
          : {
              task_id: request.providerTaskRef,
              taskId: request.providerTaskRef,
              generation_id: request.providerTaskRef,
              generationId: request.providerTaskRef,
              ids: [request.providerTaskRef],
            };

      const call = await deps.mcpService.invokeMcpTool(
        'kling',
        request.accountRefId,
        request.connectionGeneration,
        KLING_TOOL_QUERY_TASKS,
        queryArgs,
      );
      if (!call.ok) {
        if (call.code === 'RATE_LIMITED' || call.code === 'NETWORK_OR_TIMEOUT') {
          return {
            status: 'failed',
            code: call.code,
            message: sanitizeSafeText(call.message),
            retryable: true,
          };
        }
        if (call.code === 'PROVIDER_ERROR') {
          return {
            status: 'failed',
            code: 'RESPONSE_INVALID',
            message: sanitizeSafeText(call.message),
            retryable: false,
          };
        }
        return { status: 'refused', code: call.code, message: sanitizeSafeText(call.message) };
      }
      if (call.isError) {
        const cls = classifyKlingErrorText(call.text);
        if (cls.refused) {
          return { status: 'refused', code: cls.refused, message: sanitizeSafeText(call.text) };
        }
        if (cls.failed) {
          return {
            status: 'failed',
            code: cls.failed,
            message: sanitizeSafeText(call.text),
            retryable: cls.failed === 'RATE_LIMITED',
          };
        }
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: sanitizeSafeText(call.text || 'Kling query_tasks failed.'),
          retryable: false,
        };
      }

      const taskRec = extractKlingTaskRecord(call.parsed, request.providerTaskRef);
      const rawStatus =
        (taskRec
          ? (asNonEmptyString(taskRec.task_status) ??
            asNonEmptyString(taskRec.taskStatus) ??
            asNonEmptyString(taskRec.status) ??
            asNonEmptyString(taskRec.state))
          : undefined) ??
        call.text.match(
          /\b(submitted|pending|queued|processing|running|succeed|succeeded|completed|failed|cancelled|canceled|expired)\b/iu,
        )?.[1];

      const remoteState = mapKlingTaskState(rawStatus);
      if (!remoteState) {
        return {
          status: 'failed',
          code: 'SCHEMA_DRIFT',
          message: `Unrecognized Kling task state '${sanitizeSafeText(rawStatus ?? 'missing', 48)}'.`,
          retryable: false,
        };
      }

      const progressRaw = taskRec ? parseNumber(taskRec.progress) : undefined;
      const progressPercent =
        progressRaw !== undefined
          ? progressRaw <= 1
            ? Math.round(progressRaw * 100)
            : Math.round(progressRaw)
          : undefined;

      let resultRefs: string[] | undefined;
      if (remoteState === 'succeeded') {
        const urls = extractOutputUrls(taskRec ?? call.parsed, call.text);
        if (urls.length === 0) {
          return {
            status: 'failed',
            code: 'SCHEMA_DRIFT',
            message: 'Kling task succeeded without any downloadable output URL.',
            retryable: false,
          };
        }
        resultRefs = urls.map((url, idx) => {
          const ref = `kl_res_${request.durableJobId}_${idx}_${createHash('sha256').update(url).digest('hex').slice(0, 12)}`;
          resultUrlVault.set(ref, {
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            url,
          });
          return ref;
        });
      }

      const failureMsgRaw =
        remoteState === 'failed' && taskRec
          ? (asNonEmptyString(taskRec.task_status_msg) ??
            asNonEmptyString(taskRec.fail_reason) ??
            asNonEmptyString(taskRec.failure) ??
            asNonEmptyString(taskRec.error) ??
            asNonEmptyString(taskRec.message))
          : undefined;
      const failureMsg = failureMsgRaw ? sanitizeSafeText(failureMsgRaw) : undefined;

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

      // Kling MCP does not expose remote task cancellation (`logout` ends the session only).
      // Never synthesize remote cancellation or invoke `logout`.
      return {
        status: 'unsupported',
        capability: 'supportsRemoteCancel',
        reason:
          'Kling MCP does not expose remote task cancellation (logout ends the session only and does not cancel jobs or refund credits); you may stop tracking locally.',
      };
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
            'Authorized Kling download reference is unavailable or expired; refresh task status.',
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
          message: 'Download reference belongs to a different Kling account session.',
        };
      }

      // Defense-in-depth host pin verification before initiating any network transfer.
      const hostCheck = isAllowedDownloadHost(entry.url, KLING_ALLOWED_DOWNLOAD_HOSTS);
      if (!hostCheck.ok) {
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: hostCheck.reason,
          retryable: false,
        };
      }

      const maxBytes =
        mediaKind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;
      const dl = await deps.mcpService.fetchAuthorizedDownload(
        entry.url,
        KLING_ALLOWED_DOWNLOAD_HOSTS,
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
          message: sanitizeSafeText(dl.message),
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

      const artifact: PersonalMcpDownloadedArtifact = {
        resultRef,
        mediaKind,
        bytes: dl.bytes,
        contentType: dl.contentType,
        finalHost: dl.finalHost,
        elapsedMs: dl.elapsedMs,
        sha256,
        suggestedExtension,
      };
      return { status: 'succeeded', data: artifact };
    },
  };
}
