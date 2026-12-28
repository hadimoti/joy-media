/**
 * Typed non-secret configuration schemas, defaults, normalizers, and validators for
 * local open-weight model bridges (`Strata` LLM + `WanGP` visual generation, v1.2.3).
 *
 * Pure module with zero I/O so Desktop Main, CLI, Stdio MCP, and Editor share one contract.
 * Secrets (optional Strata API keys, WanGP Bearer tokens, OAuth tokens) NEVER live here;
 * they stay exclusively in OS-encrypted secret storage.
 */

import {
  STRATA_DEFAULT_BASE_URL,
  STRATA_PROVIDER_ID,
  WANGP_DEFAULT_MCP_URL,
  WANGP_PROVIDER_ID,
  evaluateEndpoint,
  normalizeStrataBaseUrl,
  normalizeWanGpMcpUrl,
} from './registry.js';
import { findLeakedCredentials } from './secrets.js';
import type { SecretStore } from './types.js';

export const LOCAL_BRIDGES_CONFIG_VERSION = 1 as const;
export const LOCAL_BRIDGES_STORAGE_KEY = 'joy-media.local-bridges.v1' as const;

export const STRATA_EFFORT_VALUES = ['off', 'low', 'medium', 'high'] as const;
export type StrataReasoningEffort = (typeof STRATA_EFFORT_VALUES)[number];

export const STRATA_GPU_COEXISTENCE_MODES = [
  'unload-during-visual',
  'elastic-vram',
  'keep-loaded',
] as const;
export type StrataGpuCoexistenceMode = (typeof STRATA_GPU_COEXISTENCE_MODES)[number];

export const WANGP_AUTH_MODES = ['none', 'bearer-token', 'mcp-oauth'] as const;
export type WanGpAuthMode = (typeof WANGP_AUTH_MODES)[number];

export const WANGP_WORKSPACE_MODES = ['per-project', 'selected'] as const;
export type WanGpWorkspaceMode = (typeof WANGP_WORKSPACE_MODES)[number];

export const STRATA_DEFAULT_TIMEOUT_MS = 600_000 as const;
export const STRATA_MIN_TIMEOUT_MS = 10_000 as const;
export const STRATA_MAX_TIMEOUT_MS = 1_800_000 as const;

export const STRATA_DEFAULT_ELASTIC_RESERVE_MIB = 12_000 as const;
export const STRATA_MIN_ELASTIC_RESERVE_MIB = 1_024 as const;
export const STRATA_MAX_ELASTIC_RESERVE_MIB = 131_072 as const;

export const STRATA_MIN_REASONING_BUDGET_TOKENS = 64 as const;
export const STRATA_MAX_REASONING_BUDGET_TOKENS = 32_768 as const;

export interface StrataDetectedMeta {
  readonly contextLength?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly supportsTools?: boolean | undefined;
  readonly supportsParallelToolCalls?: boolean | undefined;
  readonly supportsVision?: boolean | undefined;
  readonly engineLoaded?: boolean | undefined;
  readonly isSleeping?: boolean | undefined;
}

export interface StrataBridgeConfig {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly allowLan: boolean;
  readonly profileId: string;
  readonly defaultModelId: string;
  readonly defaultEffort: StrataReasoningEffort;
  readonly reasoningBudgetTokens?: number | undefined;
  readonly timeoutMs: number;
  readonly gpuCoexistenceMode: StrataGpuCoexistenceMode;
  readonly elasticReserveMib: number;
  readonly detectedMeta?: StrataDetectedMeta | undefined;
}

export interface WanGpBridgeConfig {
  readonly enabled: boolean;
  readonly mcpUrl: string;
  readonly allowLan: boolean;
  readonly authMode: WanGpAuthMode;
  readonly defaultVideoModelId?: string | undefined;
  readonly defaultImageModelId?: string | undefined;
  readonly defaultTemplateVideo?: string | undefined;
  readonly defaultTemplateImage?: string | undefined;
  readonly workspaceMode: WanGpWorkspaceMode;
}

export interface LocalBridgesConfig {
  readonly version: typeof LOCAL_BRIDGES_CONFIG_VERSION;
  readonly strata: StrataBridgeConfig;
  readonly wangp: WanGpBridgeConfig;
}

export interface LocalBridgeValidationIssue {
  readonly path: string;
  readonly code:
    | 'INVALID_TYPE'
    | 'INVALID_VALUE'
    | 'ENDPOINT_REFUSED'
    | 'SECRET_NOT_ALLOWED'
    | 'UNSUPPORTED_VERSION';
  readonly message: string;
}

export type LocalBridgeValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly LocalBridgeValidationIssue[] };

export interface ParsedLocalBridgesConfig {
  readonly config: LocalBridgesConfig;
  readonly issues: readonly LocalBridgeValidationIssue[];
  readonly degraded: boolean;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'apikey',
  'api_key',
  'token',
  'bearertoken',
  'bearer_token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'password',
  'clientsecret',
  'client_secret',
  'secret',
]);

export function createDefaultStrataBridgeConfig(): StrataBridgeConfig {
  return Object.freeze({
    enabled: false,
    baseUrl: STRATA_DEFAULT_BASE_URL,
    allowLan: false,
    profileId: '',
    defaultModelId: '',
    defaultEffort: 'medium',
    timeoutMs: STRATA_DEFAULT_TIMEOUT_MS,
    gpuCoexistenceMode: 'unload-during-visual',
    elasticReserveMib: STRATA_DEFAULT_ELASTIC_RESERVE_MIB,
  });
}

export function createDefaultWanGpBridgeConfig(): WanGpBridgeConfig {
  return Object.freeze({
    enabled: false,
    mcpUrl: WANGP_DEFAULT_MCP_URL,
    allowLan: false,
    authMode: 'none',
    workspaceMode: 'per-project',
  });
}

export function createDefaultLocalBridgesConfig(): LocalBridgesConfig {
  return Object.freeze({
    version: LOCAL_BRIDGES_CONFIG_VERSION,
    strata: createDefaultStrataBridgeConfig(),
    wangp: createDefaultWanGpBridgeConfig(),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoForbiddenSecretFields(
  obj: Record<string, unknown>,
  prefix: string,
  issues: LocalBridgeValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      issues.push({
        path: `${prefix}.${key}`,
        code: 'SECRET_NOT_ALLOWED',
        message: `Secret field '${key}' must not be stored in non-secret local bridge config.`,
      });
    }
  }
}

function optionalNonEmptyString(
  value: unknown,
  path: string,
  issues: LocalBridgeValidationIssue[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    issues.push({ path, code: 'INVALID_TYPE', message: `Expected a string for '${path}'.` });
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalPositiveInt(
  value: unknown,
  path: string,
  issues: LocalBridgeValidationIssue[],
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    issues.push({
      path,
      code: 'INVALID_VALUE',
      message: `Expected a positive integer for '${path}'.`,
    });
    return undefined;
  }
  return value;
}

function optionalBoolean(
  value: unknown,
  path: string,
  issues: LocalBridgeValidationIssue[],
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    issues.push({ path, code: 'INVALID_TYPE', message: `Expected a boolean for '${path}'.` });
    return undefined;
  }
  return value;
}

function parseDetectedMeta(
  raw: unknown,
  issues: LocalBridgeValidationIssue[],
): StrataDetectedMeta | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({
      path: 'strata.detectedMeta',
      code: 'INVALID_TYPE',
      message: 'Expected an object for strata.detectedMeta.',
    });
    return undefined;
  }
  assertNoForbiddenSecretFields(raw, 'strata.detectedMeta', issues);
  const contextLength = optionalPositiveInt(
    raw.contextLength,
    'strata.detectedMeta.contextLength',
    issues,
  );
  const maxOutputTokens = optionalPositiveInt(
    raw.maxOutputTokens,
    'strata.detectedMeta.maxOutputTokens',
    issues,
  );
  const supportsTools = optionalBoolean(
    raw.supportsTools,
    'strata.detectedMeta.supportsTools',
    issues,
  );
  const supportsParallelToolCalls = optionalBoolean(
    raw.supportsParallelToolCalls,
    'strata.detectedMeta.supportsParallelToolCalls',
    issues,
  );
  const supportsVision = optionalBoolean(
    raw.supportsVision,
    'strata.detectedMeta.supportsVision',
    issues,
  );
  const engineLoaded = optionalBoolean(
    raw.engineLoaded,
    'strata.detectedMeta.engineLoaded',
    issues,
  );
  const isSleeping = optionalBoolean(raw.isSleeping, 'strata.detectedMeta.isSleeping', issues);

  return Object.freeze({
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(supportsTools === undefined ? {} : { supportsTools }),
    ...(supportsParallelToolCalls === undefined ? {} : { supportsParallelToolCalls }),
    ...(supportsVision === undefined ? {} : { supportsVision }),
    ...(engineLoaded === undefined ? {} : { engineLoaded }),
    ...(isSleeping === undefined ? {} : { isSleeping }),
  });
}

export function validateStrataBridgeConfig(
  raw: unknown,
): LocalBridgeValidationResult<StrataBridgeConfig> {
  const defaults = createDefaultStrataBridgeConfig();
  const issues: LocalBridgeValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ path: 'strata', code: 'INVALID_TYPE', message: 'Expected an object for strata.' }],
    };
  }
  assertNoForbiddenSecretFields(raw, 'strata', issues);

  const enabled =
    raw.enabled === undefined
      ? defaults.enabled
      : (optionalBoolean(raw.enabled, 'strata.enabled', issues) ?? defaults.enabled);
  const allowLan =
    raw.allowLan === undefined
      ? defaults.allowLan
      : (optionalBoolean(raw.allowLan, 'strata.allowLan', issues) ?? defaults.allowLan);

  let baseUrl = defaults.baseUrl;
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== 'string') {
      issues.push({
        path: 'strata.baseUrl',
        code: 'INVALID_TYPE',
        message: 'Expected a string for strata.baseUrl.',
      });
    } else {
      const normalized = normalizeStrataBaseUrl(raw.baseUrl);
      const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, normalized, {
        allowExplicitLanBridge: allowLan,
      });
      if (!verdict.allowed) {
        issues.push({
          path: 'strata.baseUrl',
          code: 'ENDPOINT_REFUSED',
          message: verdict.reason,
        });
      } else {
        baseUrl = normalized;
      }
    }
  }

  let profileId = defaults.profileId;
  if (raw.profileId !== undefined) {
    if (typeof raw.profileId !== 'string') {
      issues.push({
        path: 'strata.profileId',
        code: 'INVALID_TYPE',
        message: 'Expected a string for strata.profileId.',
      });
    } else {
      profileId = raw.profileId.trim();
    }
  }

  let defaultModelId = defaults.defaultModelId;
  if (raw.defaultModelId !== undefined) {
    if (typeof raw.defaultModelId !== 'string') {
      issues.push({
        path: 'strata.defaultModelId',
        code: 'INVALID_TYPE',
        message: 'Expected a string for strata.defaultModelId.',
      });
    } else {
      defaultModelId = raw.defaultModelId.trim();
    }
  }

  let defaultEffort: StrataReasoningEffort = defaults.defaultEffort;
  if (raw.defaultEffort !== undefined) {
    if (
      typeof raw.defaultEffort === 'string' &&
      (STRATA_EFFORT_VALUES as readonly string[]).includes(raw.defaultEffort)
    ) {
      defaultEffort = raw.defaultEffort as StrataReasoningEffort;
    } else {
      issues.push({
        path: 'strata.defaultEffort',
        code: 'INVALID_VALUE',
        message: `strata.defaultEffort must be one of: ${STRATA_EFFORT_VALUES.join(', ')}.`,
      });
    }
  }

  let reasoningBudgetTokens: number | undefined;
  if (raw.reasoningBudgetTokens !== undefined) {
    if (
      typeof raw.reasoningBudgetTokens !== 'number' ||
      !Number.isInteger(raw.reasoningBudgetTokens) ||
      raw.reasoningBudgetTokens < STRATA_MIN_REASONING_BUDGET_TOKENS ||
      raw.reasoningBudgetTokens > STRATA_MAX_REASONING_BUDGET_TOKENS
    ) {
      issues.push({
        path: 'strata.reasoningBudgetTokens',
        code: 'INVALID_VALUE',
        message: `strata.reasoningBudgetTokens must be an integer between ${STRATA_MIN_REASONING_BUDGET_TOKENS} and ${STRATA_MAX_REASONING_BUDGET_TOKENS}.`,
      });
    } else {
      reasoningBudgetTokens = raw.reasoningBudgetTokens;
    }
  }

  let timeoutMs: number = defaults.timeoutMs;
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number' ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < STRATA_MIN_TIMEOUT_MS ||
      raw.timeoutMs > STRATA_MAX_TIMEOUT_MS
    ) {
      issues.push({
        path: 'strata.timeoutMs',
        code: 'INVALID_VALUE',
        message: `strata.timeoutMs must be an integer between ${STRATA_MIN_TIMEOUT_MS} and ${STRATA_MAX_TIMEOUT_MS}.`,
      });
    } else {
      timeoutMs = raw.timeoutMs;
    }
  }

  let gpuCoexistenceMode: StrataGpuCoexistenceMode = defaults.gpuCoexistenceMode;
  if (raw.gpuCoexistenceMode !== undefined) {
    if (
      typeof raw.gpuCoexistenceMode === 'string' &&
      (STRATA_GPU_COEXISTENCE_MODES as readonly string[]).includes(raw.gpuCoexistenceMode)
    ) {
      gpuCoexistenceMode = raw.gpuCoexistenceMode as StrataGpuCoexistenceMode;
    } else {
      issues.push({
        path: 'strata.gpuCoexistenceMode',
        code: 'INVALID_VALUE',
        message: `strata.gpuCoexistenceMode must be one of: ${STRATA_GPU_COEXISTENCE_MODES.join(', ')}.`,
      });
    }
  }

  let elasticReserveMib: number = defaults.elasticReserveMib;
  if (raw.elasticReserveMib !== undefined) {
    if (
      typeof raw.elasticReserveMib !== 'number' ||
      !Number.isInteger(raw.elasticReserveMib) ||
      raw.elasticReserveMib < STRATA_MIN_ELASTIC_RESERVE_MIB ||
      raw.elasticReserveMib > STRATA_MAX_ELASTIC_RESERVE_MIB
    ) {
      issues.push({
        path: 'strata.elasticReserveMib',
        code: 'INVALID_VALUE',
        message: `strata.elasticReserveMib must be an integer between ${STRATA_MIN_ELASTIC_RESERVE_MIB} and ${STRATA_MAX_ELASTIC_RESERVE_MIB}.`,
      });
    } else {
      elasticReserveMib = raw.elasticReserveMib;
    }
  }

  const detectedMeta = parseDetectedMeta(raw.detectedMeta, issues);

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: Object.freeze({
      enabled,
      baseUrl,
      allowLan,
      profileId,
      defaultModelId,
      defaultEffort,
      ...(reasoningBudgetTokens === undefined ? {} : { reasoningBudgetTokens }),
      timeoutMs,
      gpuCoexistenceMode,
      elasticReserveMib,
      ...(detectedMeta === undefined ? {} : { detectedMeta }),
    }),
  };
}

export function validateWanGpBridgeConfig(
  raw: unknown,
): LocalBridgeValidationResult<WanGpBridgeConfig> {
  const defaults = createDefaultWanGpBridgeConfig();
  const issues: LocalBridgeValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ path: 'wangp', code: 'INVALID_TYPE', message: 'Expected an object for wangp.' }],
    };
  }
  assertNoForbiddenSecretFields(raw, 'wangp', issues);

  const enabled =
    raw.enabled === undefined
      ? defaults.enabled
      : (optionalBoolean(raw.enabled, 'wangp.enabled', issues) ?? defaults.enabled);
  const allowLan =
    raw.allowLan === undefined
      ? defaults.allowLan
      : (optionalBoolean(raw.allowLan, 'wangp.allowLan', issues) ?? defaults.allowLan);

  let mcpUrl = defaults.mcpUrl;
  if (raw.mcpUrl !== undefined) {
    if (typeof raw.mcpUrl !== 'string') {
      issues.push({
        path: 'wangp.mcpUrl',
        code: 'INVALID_TYPE',
        message: 'Expected a string for wangp.mcpUrl.',
      });
    } else {
      const normalized = normalizeWanGpMcpUrl(raw.mcpUrl);
      const verdict = evaluateEndpoint(WANGP_PROVIDER_ID, normalized, {
        allowExplicitLanBridge: allowLan,
      });
      if (!verdict.allowed) {
        issues.push({
          path: 'wangp.mcpUrl',
          code: 'ENDPOINT_REFUSED',
          message: verdict.reason,
        });
      } else {
        mcpUrl = normalized;
      }
    }
  }

  let authMode: WanGpAuthMode = defaults.authMode;
  if (raw.authMode !== undefined) {
    if (
      typeof raw.authMode === 'string' &&
      (WANGP_AUTH_MODES as readonly string[]).includes(raw.authMode)
    ) {
      authMode = raw.authMode as WanGpAuthMode;
    } else {
      issues.push({
        path: 'wangp.authMode',
        code: 'INVALID_VALUE',
        message: `wangp.authMode must be one of: ${WANGP_AUTH_MODES.join(', ')}.`,
      });
    }
  }

  let workspaceMode: WanGpWorkspaceMode = defaults.workspaceMode;
  if (raw.workspaceMode !== undefined) {
    if (
      typeof raw.workspaceMode === 'string' &&
      (WANGP_WORKSPACE_MODES as readonly string[]).includes(raw.workspaceMode)
    ) {
      workspaceMode = raw.workspaceMode as WanGpWorkspaceMode;
    } else {
      issues.push({
        path: 'wangp.workspaceMode',
        code: 'INVALID_VALUE',
        message: `wangp.workspaceMode must be one of: ${WANGP_WORKSPACE_MODES.join(', ')}.`,
      });
    }
  }

  const defaultVideoModelId = optionalNonEmptyString(
    raw.defaultVideoModelId,
    'wangp.defaultVideoModelId',
    issues,
  );
  const defaultImageModelId = optionalNonEmptyString(
    raw.defaultImageModelId,
    'wangp.defaultImageModelId',
    issues,
  );
  const defaultTemplateVideo = optionalNonEmptyString(
    raw.defaultTemplateVideo,
    'wangp.defaultTemplateVideo',
    issues,
  );
  const defaultTemplateImage = optionalNonEmptyString(
    raw.defaultTemplateImage,
    'wangp.defaultTemplateImage',
    issues,
  );

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: Object.freeze({
      enabled,
      mcpUrl,
      allowLan,
      authMode,
      ...(defaultVideoModelId === undefined ? {} : { defaultVideoModelId }),
      ...(defaultImageModelId === undefined ? {} : { defaultImageModelId }),
      ...(defaultTemplateVideo === undefined ? {} : { defaultTemplateVideo }),
      ...(defaultTemplateImage === undefined ? {} : { defaultTemplateImage }),
      workspaceMode,
    }),
  };
}

export function validateLocalBridgesConfig(
  raw: unknown,
  store?: SecretStore,
): LocalBridgeValidationResult<LocalBridgesConfig> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ path: '', code: 'INVALID_TYPE', message: 'Expected an object.' }],
    };
  }
  const issues: LocalBridgeValidationIssue[] = [];
  assertNoForbiddenSecretFields(raw, 'config', issues);

  if (raw.version !== undefined && raw.version !== LOCAL_BRIDGES_CONFIG_VERSION) {
    issues.push({
      path: 'version',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported local bridges config version: ${String(raw.version)}.`,
    });
  }

  const strataResult =
    raw.strata === undefined
      ? ({ ok: true, value: createDefaultStrataBridgeConfig() } as const)
      : validateStrataBridgeConfig(raw.strata);
  if (!strataResult.ok) issues.push(...strataResult.issues);

  const wangpResult =
    raw.wangp === undefined
      ? ({ ok: true, value: createDefaultWanGpBridgeConfig() } as const)
      : validateWanGpBridgeConfig(raw.wangp);
  if (!wangpResult.ok) issues.push(...wangpResult.issues);

  if (store !== undefined) {
    const leaks = findLeakedCredentials(raw, store);
    for (const leak of leaks) {
      issues.push({
        path: leak,
        code: 'SECRET_NOT_ALLOWED',
        message: 'Refusing to store a known credential value in local bridges config.',
      });
    }
  }

  if (issues.length > 0 || !strataResult.ok || !wangpResult.ok) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: Object.freeze({
      version: LOCAL_BRIDGES_CONFIG_VERSION,
      strata: strataResult.value,
      wangp: wangpResult.value,
    }),
  };
}

/**
 * Tolerant loader for persisted local bridge config: falls back to safe disabled defaults
 * on invalid sections while returning every diagnostic issue honestly.
 */
export function parseLocalBridgesConfig(
  raw: unknown,
  store?: SecretStore,
): ParsedLocalBridgesConfig {
  const strict = validateLocalBridgesConfig(raw, store);
  if (strict.ok) {
    return { config: strict.value, issues: [], degraded: false };
  }
  if (!isPlainObject(raw)) {
    return {
      config: createDefaultLocalBridgesConfig(),
      issues: strict.issues,
      degraded: true,
    };
  }
  const strataResult =
    raw.strata === undefined
      ? ({ ok: true, value: createDefaultStrataBridgeConfig() } as const)
      : validateStrataBridgeConfig(raw.strata);
  const wangpResult =
    raw.wangp === undefined
      ? ({ ok: true, value: createDefaultWanGpBridgeConfig() } as const)
      : validateWanGpBridgeConfig(raw.wangp);

  const strata =
    strataResult.ok && store === undefined ? strataResult.value : createDefaultStrataBridgeConfig();
  const wangp =
    wangpResult.ok && store === undefined ? wangpResult.value : createDefaultWanGpBridgeConfig();

  // If a secret store caught a leaked value, fail closed to disabled defaults for the whole config.
  const hasSecretLeak = strict.issues.some((issue) => issue.code === 'SECRET_NOT_ALLOWED');
  return {
    config: hasSecretLeak
      ? createDefaultLocalBridgesConfig()
      : Object.freeze({
          version: LOCAL_BRIDGES_CONFIG_VERSION,
          strata,
          wangp,
        }),
    issues: strict.issues,
    degraded: true,
  };
}

export { normalizeStrataBaseUrl, normalizeWanGpMcpUrl };
