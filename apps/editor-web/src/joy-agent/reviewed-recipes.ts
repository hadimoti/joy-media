/**
 * 6B.2-04: Reviewed recipes with fresh target resolution and fresh authorization.
 *
 * Reusable recipe definitions persist ONLY versioned workflow variables,
 * allowed operations, prerequisites, and expected checks — never private paths,
 * raw prompts, credentials, saved approvals, or baked-in project IDs. Every
 * invocation resolves targets afresh, builds a fresh prepared diff, and checks
 * fresh non-expired authorization before any edit can proceed.
 */

export const REVIEWED_RECIPE_SCHEMA_VERSION = 1 as const;

export type ReviewedRecipeDomain = 'creative-brief' | 'recipe' | 'living-look' | 'qc';

export interface ReviewedRecipeVariable {
  readonly name: string;
  readonly kind: 'string' | 'number' | 'boolean' | 'enum';
  readonly required: boolean;
  readonly defaultValue?: string | number | boolean;
  readonly allowedValues?: readonly (string | number)[];
}

export interface ReviewedRecipeDefinition {
  readonly schemaVersion: typeof REVIEWED_RECIPE_SCHEMA_VERSION;
  readonly id: string;
  readonly version: string;
  readonly domain: ReviewedRecipeDomain;
  readonly title: string;
  readonly localOnly: boolean;
  readonly variables: readonly ReviewedRecipeVariable[];
  readonly allowedOperations: readonly string[];
  readonly prerequisites: readonly string[];
  readonly expectedChecks: readonly string[];
}

export interface RecipeValidationResult {
  readonly valid: boolean;
  readonly violations: readonly string[];
}

const FORBIDDEN_RECIPE_KEYS = new Set([
  'projectid',
  'prompt',
  'systemprompt',
  'messages',
  'apikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'password',
  'authorization',
  'approval',
  'approvaldigest',
  'approvaltoken',
  'signedurl',
  'filepath',
  'absolutepath',
]);

const PRIVATE_PATH_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\[^\s"']+/u,
  /\/(?:Users|home|var|private|Volumes)\/[^\s"']+/u,
  /file:\/\/\/[^\s"']+/iu,
  /Bearer\s+[A-Za-z0-9._-]{8,}/iu,
  /sk-[A-Za-z0-9]{16,}/u,
];

function scanForForbiddenRecipeData(value: unknown, path = ''): readonly string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const hits: string[] = [];
    for (const pattern of PRIVATE_PATH_PATTERNS) {
      if (pattern.test(value)) {
        hits.push(`forbidden-literal:${path || 'root'}`);
        break;
      }
    }
    return hits;
  }
  if (typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => scanForForbiddenRecipeData(entry, `${path}[${index}]`));
  }
  const findings: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_RECIPE_KEYS.has(key.toLowerCase())) {
      findings.push(`forbidden-field:${nextPath}`);
      continue;
    }
    findings.push(...scanForForbiddenRecipeData(entry, nextPath));
  }
  return findings;
}

/**
 * Validate that a reusable recipe definition excludes private paths, raw
 * prompts, credentials, approvals, and project IDs.
 */
export function validateReviewedRecipeDefinition(raw: unknown): RecipeValidationResult {
  const violations: string[] = [...scanForForbiddenRecipeData(raw)];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, violations: ['invalid-recipe-object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== REVIEWED_RECIPE_SCHEMA_VERSION) {
    violations.push('unsupported-schema-version');
  }
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) violations.push('missing-id');
  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    violations.push('missing-version');
  }
  if (
    obj.domain !== 'creative-brief' &&
    obj.domain !== 'recipe' &&
    obj.domain !== 'living-look' &&
    obj.domain !== 'qc'
  ) {
    violations.push('invalid-domain');
  }
  if (!Array.isArray(obj.allowedOperations) || obj.allowedOperations.length === 0) {
    violations.push('missing-allowed-operations');
  }
  if (!Array.isArray(obj.expectedChecks) || obj.expectedChecks.length === 0) {
    violations.push('missing-expected-checks');
  }
  return { valid: violations.length === 0, violations };
}

export interface FreshRecipeTargetResolution {
  readonly resolved: boolean;
  readonly targetIds: readonly string[];
  readonly reason?: string;
}

export interface FreshRecipePreparedDiff {
  readonly digest: string;
  readonly operations: readonly { readonly kind: string; readonly targetId: string }[];
  readonly summary: string;
}

export interface FreshRecipeAuthorization {
  readonly projectId: string;
  readonly baseRevision: string;
  readonly recipeId: string;
  readonly recipeVersion: string;
  readonly diffDigest: string;
  readonly grantedAtMs: number;
  readonly expiresAtMs: number;
  readonly replayedFromRecipe?: boolean;
}

export type ReviewedRecipeInvocationResult =
  | {
      readonly status: 'authorized';
      readonly recipeId: string;
      readonly domain: ReviewedRecipeDomain;
      readonly targetIds: readonly string[];
      readonly preparedDiff: FreshRecipePreparedDiff;
    }
  | {
      readonly status: 'awaiting-fresh-authorization';
      readonly recipeId: string;
      readonly domain: ReviewedRecipeDomain;
      readonly targetIds: readonly string[];
      readonly preparedDiff: FreshRecipePreparedDiff;
      readonly reason: string;
    }
  | {
      readonly status: 'refused';
      readonly code:
        | 'INVALID_RECIPE'
        | 'LOCAL_ONLY_RESTRICTED'
        | 'TARGETS_UNRESOLVED'
        | 'DISALLOWED_OPERATION'
        | 'EXPIRED_OR_STALE_AUTHORIZATION';
      readonly reason: string;
      readonly violations?: readonly string[];
    };

/**
 * Qualify a reviewed recipe invocation with fresh target resolution, fresh
 * prepared diff, local-only enforcement, and fresh non-expired authorization.
 */
export async function prepareReviewedRecipeInvocation<TTargetContext>(input: {
  readonly recipe: ReviewedRecipeDefinition;
  readonly targetContext: TTargetContext;
  readonly activeProjectId: string;
  readonly activeProjectRevision: string;
  readonly remoteProviderRequested?: boolean;
  readonly nowMs?: number;
  readonly resolveTargets: (context: TTargetContext) => Promise<FreshRecipeTargetResolution>;
  readonly buildPreparedDiff: (
    targetIds: readonly string[],
  ) => Promise<FreshRecipePreparedDiff>;
  readonly authorization?: FreshRecipeAuthorization;
}): Promise<ReviewedRecipeInvocationResult> {
  const validation = validateReviewedRecipeDefinition(input.recipe);
  if (!validation.valid) {
    return {
      status: 'refused',
      code: 'INVALID_RECIPE',
      reason: 'Recipe failed static safety validation.',
      violations: validation.violations,
    };
  }

  if (input.recipe.localOnly && input.remoteProviderRequested === true) {
    return {
      status: 'refused',
      code: 'LOCAL_ONLY_RESTRICTED',
      reason: `Recipe "${input.recipe.id}" is restricted to local-only execution.`,
    };
  }

  const targetResolution = await input.resolveTargets(input.targetContext);
  if (!targetResolution.resolved || targetResolution.targetIds.length === 0) {
    return {
      status: 'refused',
      code: 'TARGETS_UNRESOLVED',
      reason: targetResolution.reason ?? 'Fresh target resolution found no matching targets.',
    };
  }

  const preparedDiff = await input.buildPreparedDiff(targetResolution.targetIds);
  const allowed = new Set(input.recipe.allowedOperations);
  const disallowed = preparedDiff.operations.find((op) => !allowed.has(op.kind));
  if (disallowed !== undefined) {
    return {
      status: 'refused',
      code: 'DISALLOWED_OPERATION',
      reason: `Prepared diff operation "${disallowed.kind}" is outside recipe allowedOperations.`,
    };
  }

  const auth = input.authorization;
  if (auth === undefined) {
    return {
      status: 'awaiting-fresh-authorization',
      recipeId: input.recipe.id,
      domain: input.recipe.domain,
      targetIds: targetResolution.targetIds,
      preparedDiff,
      reason: 'Fresh user authorization is required for this prepared diff.',
    };
  }

  const now = input.nowMs ?? Date.now();
  if (
    auth.replayedFromRecipe === true ||
    auth.expiresAtMs <= now ||
    auth.projectId !== input.activeProjectId ||
    auth.baseRevision !== input.activeProjectRevision ||
    auth.recipeId !== input.recipe.id ||
    auth.recipeVersion !== input.recipe.version ||
    auth.diffDigest !== preparedDiff.digest
  ) {
    return {
      status: 'refused',
      code: 'EXPIRED_OR_STALE_AUTHORIZATION',
      reason:
        'Replaying a saved recipe cannot reuse expired, replayed, cross-project, or stale authorization.',
    };
  }

  return {
    status: 'authorized',
    recipeId: input.recipe.id,
    domain: input.recipe.domain,
    targetIds: targetResolution.targetIds,
    preparedDiff,
  };
}
