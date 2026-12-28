/**
 * Strata local LLM bridge inspector, VRAM lifecycle controller, and GPU handoff coordinator
 * (JOY Media v1.2.3).
 *
 * Security invariants:
 * - Every HTTP call validates the endpoint via `evaluateEndpoint('strata', ...)` first.
 * - Optional API keys are sent only as `Authorization: Bearer <key>` headers and are never
 *   included in error messages, logs, or returned metadata.
 * - Redirects are never followed (`redirect: 'manual'`).
 */

import {
  STRATA_PROVIDER_ID,
  evaluateEndpoint,
  normalizeStrataBaseUrl,
  type StrataBridgeConfig,
} from '@joy-media/provider-sdk';
import { holdsCredential } from './credential-screen.js';

const DEFAULT_INSPECT_TIMEOUT_MS = 10_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const MAX_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024;
const NO_KEY_PLACEHOLDER = 'not-provided';

export interface StrataModelInfo {
  readonly id: string;
  readonly name: string;
  readonly contextLength?: number;
  readonly maxOutputTokens?: number;
  readonly modalities?: readonly string[];
}

export interface StrataCapabilities {
  readonly supportsTools: boolean;
  readonly supportsParallelToolCalls: boolean;
  readonly supportsVision: boolean;
  readonly isSleeping: boolean;
}

export type StrataInspectResult =
  | {
      readonly ok: true;
      readonly loaded: boolean;
      readonly origin: string;
      readonly baseUrl: string;
      readonly models: readonly StrataModelInfo[];
      readonly capabilities: StrataCapabilities;
      readonly healthStatus?: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'ENDPOINT_REFUSED'
        | 'AUTH_FAILED'
        | 'TIMEOUT'
        | 'NETWORK_ERROR'
        | 'REDIRECT_REFUSED'
        | 'RESPONSE_INVALID';
      readonly message: string;
    };

export type StrataControlAction = 'load' | 'unload' | 'vram-shrink' | 'vram-restore';

export type StrataControlResult =
  | {
      readonly ok: true;
      readonly action: StrataControlAction;
      readonly status: number;
      readonly message?: string;
    }
  | {
      readonly ok: false;
      readonly busy: boolean;
      readonly action: StrataControlAction;
      readonly status?: number;
      readonly code:
        | 'ENDPOINT_REFUSED'
        | 'INVALID_ARGUMENT'
        | 'AUTH_FAILED'
        | 'BUSY'
        | 'TIMEOUT'
        | 'NETWORK_ERROR'
        | 'REDIRECT_REFUSED'
        | 'HTTP_ERROR';
      readonly message: string;
    };

export type StrataFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface InspectStrataBridgeOptions {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly allowLan?: boolean | undefined;
  readonly fetchFn?: StrataFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ControlStrataModelOptions {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly allowLan?: boolean | undefined;
  readonly action: StrataControlAction;
  readonly reserveMib?: number | undefined;
  readonly waitSeconds?: number | undefined;
  readonly fetchFn?: StrataFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface StrataGpuHandoffDeps {
  readonly getConfig: () => StrataBridgeConfig | Promise<StrataBridgeConfig>;
  readonly getApiKey?: (() => string | undefined | Promise<string | undefined>) | undefined;
  readonly controlModel?:
    ((options: ControlStrataModelOptions) => Promise<StrataControlResult>) | undefined;
  readonly fetchFn?: StrataFetch | undefined;
  readonly logger?: ((message: string) => void) | undefined;
}

export interface StrataGpuHandoffCoordinator {
  /**
   * Yields Strata VRAM before visual generation according to `gpuCoexistenceMode`.
   * Always resolves to a one-shot restore callback that swallows/logs non-fatal errors so
   * visual download/import never fails.
   */
  prepareForVisualGeneration(): Promise<() => Promise<void>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeKey(apiKey: string | undefined): string | undefined {
  if (apiKey === undefined) return undefined;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0 || trimmed === NO_KEY_PLACEHOLDER) return undefined;
  return trimmed;
}

function scrubMessage(message: string, apiKey: string | undefined): string {
  if (apiKey !== undefined && holdsCredential(message, apiKey)) {
    return 'Strata response or error message was redacted because it contained a credential.';
  }
  return message;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function optionalBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function bridgeHeaders(apiKey: string | undefined, jsonBody = false): Record<string, string> {
  return {
    accept: 'application/json',
    ...(jsonBody ? { 'content-type': 'application/json' } : {}),
    ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
  };
}

function validateStrataEndpoint(
  rawBaseUrl: string,
  allowLan: boolean,
):
  | { readonly ok: true; readonly origin: string; readonly baseUrl: string }
  | { readonly ok: false; readonly message: string } {
  const normalized = normalizeStrataBaseUrl(rawBaseUrl);
  const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, normalized, {
    allowExplicitLanBridge: allowLan,
  });
  if (!verdict.allowed) {
    return { ok: false, message: verdict.reason };
  }
  return {
    ok: true,
    origin: verdict.origin,
    baseUrl: `${verdict.origin}${verdict.basePath}`,
  };
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  const announced = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(announced) && announced > limit) {
    throw new Error('RESPONSE_TOO_LARGE');
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error('RESPONSE_TOO_LARGE');
    }
    chunks.push(next.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

interface HttpCallOutcome {
  readonly ok: true;
  readonly status: number;
  readonly text: string;
}

interface HttpCallFailure {
  readonly ok: false;
  readonly code: 'TIMEOUT' | 'NETWORK_ERROR' | 'REDIRECT_REFUSED';
  readonly message: string;
}

async function fetchStrata(
  fetchFn: StrataFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpCallOutcome | HttpCallFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        code: 'REDIRECT_REFUSED',
        message: 'Strata redirected the request. Redirects are not followed.',
      };
    }
    const text = await readBoundedText(response, MAX_BRIDGE_RESPONSE_BYTES);
    return { ok: true, status: response.status, text };
  } catch (error) {
    if (isRecord(error) && error.name === 'AbortError') {
      return {
        ok: false,
        code: 'TIMEOUT',
        message: 'Strata did not respond before the timeout elapsed.',
      };
    }
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: 'Could not reach the Strata server.',
    };
  } finally {
    clearTimeout(timer);
  }
}

function tryParseJson(text: string): unknown {
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseModalities(item: Record<string, unknown>): readonly string[] | undefined {
  const raw =
    item.modalities ??
    (isRecord(item.architecture) ? item.architecture.input_modalities : undefined) ??
    (isRecord(item.meta) ? item.meta.modalities : undefined);
  if (Array.isArray(raw)) {
    const values = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return values.length > 0 ? Object.freeze([...new Set(values)]) : undefined;
  }
  if (isRecord(raw)) {
    const values = Object.entries(raw)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name);
    return values.length > 0 ? Object.freeze(values) : undefined;
  }
  return undefined;
}

function parseStrataModels(
  payload: unknown,
  apiKey: string | undefined,
): readonly StrataModelInfo[] {
  const list =
    isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : [];
  const models: StrataModelInfo[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (item.length === 0 || (apiKey !== undefined && holdsCredential(item, apiKey))) continue;
      models.push({ id: item, name: item });
      continue;
    }
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) continue;
    if (apiKey !== undefined && holdsCredential(item.id, apiKey)) continue;
    const rawName = typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id;
    const name = apiKey !== undefined && holdsCredential(rawName, apiKey) ? item.id : rawName;
    const meta = isRecord(item.meta) ? item.meta : undefined;
    const limit = isRecord(item.limit) ? item.limit : undefined;
    const llamaswap = meta !== undefined && isRecord(meta.llamaswap) ? meta.llamaswap : undefined;
    const contextLength =
      positiveInt(item.context_length) ??
      positiveInt(item.max_model_len) ??
      positiveInt(meta?.n_ctx) ??
      positiveInt(item.n_ctx);
    const maxOutputTokens =
      positiveInt(limit?.output) ??
      positiveInt(llamaswap?.max_output_tokens) ??
      positiveInt(item.max_output_tokens);
    const modalities = parseModalities(item);
    models.push({
      id: item.id,
      name,
      ...(contextLength === undefined ? {} : { contextLength }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(modalities === undefined ? {} : { modalities }),
    });
  }
  return models;
}

function parseLoadedFromHealth(
  status: number,
  body: unknown,
): {
  readonly loaded: boolean | undefined;
  readonly isSleeping: boolean;
  readonly healthStatus: string | undefined;
} {
  if (isRecord(body)) {
    const rawStatus =
      typeof body.status === 'string'
        ? body.status.toLowerCase()
        : typeof body.state === 'string'
          ? body.state.toLowerCase()
          : undefined;
    const explicitSleeping =
      body.is_sleeping === true || body.sleeping === true || rawStatus === 'sleeping';
    const explicitLoaded =
      optionalBool(body.loaded) ??
      optionalBool(body.engine_loaded) ??
      optionalBool(body.model_loaded);
    if (explicitLoaded !== undefined) {
      return {
        loaded: explicitSleeping ? false : explicitLoaded,
        isSleeping: explicitSleeping,
        healthStatus: rawStatus,
      };
    }
    if (
      rawStatus === 'unloaded' ||
      rawStatus === 'lazy' ||
      rawStatus === 'loading' ||
      rawStatus === 'sleeping'
    ) {
      return { loaded: false, isSleeping: explicitSleeping, healthStatus: rawStatus };
    }
    if (rawStatus === 'ok' || rawStatus === 'loaded' || rawStatus === 'ready') {
      return { loaded: true, isSleeping: false, healthStatus: rawStatus };
    }
  }
  if (status === 503) {
    return { loaded: false, isSleeping: false, healthStatus: 'loading' };
  }
  return { loaded: undefined, isSleeping: false, healthStatus: undefined };
}

function parsePropsCapabilities(
  props: unknown,
  models: readonly StrataModelInfo[],
): {
  readonly capabilities: StrataCapabilities;
  readonly loadedHint: boolean | undefined;
  readonly defaultContextLength: number | undefined;
} {
  const obj = isRecord(props) ? props : undefined;
  const caps = obj !== undefined && isRecord(obj.chat_template_caps) ? obj.chat_template_caps : {};
  const modalities = obj !== undefined && isRecord(obj.modalities) ? obj.modalities : undefined;
  const modelHasVision = models.some(
    (model) =>
      model.modalities?.some((m) => {
        const lower = m.toLowerCase();
        return lower === 'vision' || lower === 'image' || lower === 'multimodal';
      }) === true,
  );

  const supportsTools =
    optionalBool(caps.supports_tools) ??
    optionalBool(caps.supports_tool_calls) ??
    optionalBool(caps.tools) ??
    false;
  const supportsParallelToolCalls =
    optionalBool(caps.supports_parallel_tool_calls) ??
    optionalBool(caps.parallel_tool_calls) ??
    false;
  const supportsVision =
    optionalBool(caps.supports_vision) ??
    optionalBool(caps.vision) ??
    optionalBool(caps.multimodal) ??
    optionalBool(modalities?.vision) ??
    optionalBool(modalities?.image) ??
    modelHasVision;
  const isSleeping = obj?.is_sleeping === true || obj?.sleeping === true;
  const loadedHint = isSleeping
    ? false
    : (optionalBool(obj?.loaded) ?? optionalBool(obj?.engine_loaded));
  const defaultContextLength =
    positiveInt(obj?.n_ctx) ??
    (obj !== undefined && isRecord(obj.default_generation_settings)
      ? positiveInt(obj.default_generation_settings.n_ctx)
      : undefined);

  return {
    capabilities: {
      supportsTools,
      supportsParallelToolCalls,
      supportsVision,
      isSleeping,
    },
    loadedHint,
    defaultContextLength,
  };
}

/**
 * Probes a Strata server's `/health` (or `/v1/status`), `<baseUrl>/models`, and `/props` endpoints
 * to report load state, model metadata, and tool/vision capabilities.
 */
export async function inspectStrataBridge(
  options: InspectStrataBridgeOptions,
): Promise<StrataInspectResult> {
  const apiKey = sanitizeKey(options.apiKey);
  const endpoint = validateStrataEndpoint(options.baseUrl, options.allowLan === true);
  if (!endpoint.ok) {
    return { ok: false, code: 'ENDPOINT_REFUSED', message: scrubMessage(endpoint.message, apiKey) };
  }

  const fetchFn: StrataFetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS;
  const headers = bridgeHeaders(apiKey);

  // 1. Probe /health, falling back to /v1/status on 404/405.
  let healthResult = await fetchStrata(
    fetchFn,
    `${endpoint.origin}/health`,
    { method: 'GET', headers },
    timeoutMs,
  );
  if (!healthResult.ok) {
    return {
      ok: false,
      code: healthResult.code,
      message: scrubMessage(healthResult.message, apiKey),
    };
  }
  if (healthResult.status === 401 || healthResult.status === 403) {
    return {
      ok: false,
      code: 'AUTH_FAILED',
      message: `Strata rejected the credentials (HTTP ${healthResult.status}).`,
    };
  }
  if (healthResult.status === 404 || healthResult.status === 405) {
    const statusResult = await fetchStrata(
      fetchFn,
      `${endpoint.origin}/v1/status`,
      { method: 'GET', headers },
      timeoutMs,
    );
    if (!statusResult.ok) {
      return {
        ok: false,
        code: statusResult.code,
        message: scrubMessage(statusResult.message, apiKey),
      };
    }
    if (statusResult.status === 401 || statusResult.status === 403) {
      return {
        ok: false,
        code: 'AUTH_FAILED',
        message: `Strata rejected the credentials (HTTP ${statusResult.status}).`,
      };
    }
    healthResult = statusResult;
  }

  const healthBody = tryParseJson(healthResult.text);
  const healthInfo = parseLoadedFromHealth(healthResult.status, healthBody);

  // 2. Probe <baseUrl>/models and <origin>/props concurrently.
  const [modelsResult, propsResult] = await Promise.all([
    fetchStrata(fetchFn, `${endpoint.baseUrl}/models`, { method: 'GET', headers }, timeoutMs),
    fetchStrata(fetchFn, `${endpoint.origin}/props`, { method: 'GET', headers }, timeoutMs),
  ]);

  if (!modelsResult.ok) {
    return {
      ok: false,
      code: modelsResult.code,
      message: scrubMessage(modelsResult.message, apiKey),
    };
  }
  if (modelsResult.status === 401 || modelsResult.status === 403) {
    return {
      ok: false,
      code: 'AUTH_FAILED',
      message: `Strata rejected the credentials (HTTP ${modelsResult.status}).`,
    };
  }
  const modelsBody =
    modelsResult.status >= 200 && modelsResult.status < 300
      ? tryParseJson(modelsResult.text)
      : undefined;
  const rawModels = modelsBody === undefined ? [] : parseStrataModels(modelsBody, apiKey);

  if (propsResult.ok && (propsResult.status === 401 || propsResult.status === 403)) {
    return {
      ok: false,
      code: 'AUTH_FAILED',
      message: `Strata rejected the credentials (HTTP ${propsResult.status}).`,
    };
  }
  const propsBody =
    propsResult.ok && propsResult.status >= 200 && propsResult.status < 300
      ? tryParseJson(propsResult.text)
      : undefined;
  const propsInfo = parsePropsCapabilities(propsBody, rawModels);

  const defaultCtx = propsInfo.defaultContextLength;
  const models: readonly StrataModelInfo[] =
    defaultCtx === undefined
      ? rawModels
      : rawModels.map((model) =>
          model.contextLength === undefined ? { ...model, contextLength: defaultCtx } : model,
        );

  const isSleeping = healthInfo.isSleeping || propsInfo.capabilities.isSleeping;
  const loaded = isSleeping
    ? false
    : healthInfo.loaded !== undefined
      ? healthInfo.loaded
      : propsInfo.loadedHint !== undefined
        ? propsInfo.loadedHint
        : models.length > 0 && healthResult.status >= 200 && healthResult.status < 300;

  return {
    ok: true,
    loaded,
    origin: endpoint.origin,
    baseUrl: endpoint.baseUrl,
    models,
    capabilities: {
      ...propsInfo.capabilities,
      isSleeping,
    },
    ...(healthInfo.healthStatus === undefined ? {} : { healthStatus: healthInfo.healthStatus }),
  };
}

/**
 * Invokes Strata's VRAM lifecycle endpoints (`/v1/load`, `/v1/unload?wait=1`, `/v1/vram`).
 * Gracefully reports `409 Conflict` as `{ ok: false, busy: true }` without throwing.
 */
export async function controlStrataModel(
  options: ControlStrataModelOptions,
): Promise<StrataControlResult> {
  const apiKey = sanitizeKey(options.apiKey);
  const endpoint = validateStrataEndpoint(options.baseUrl, options.allowLan === true);
  if (!endpoint.ok) {
    return {
      ok: false,
      busy: false,
      action: options.action,
      code: 'ENDPOINT_REFUSED',
      message: scrubMessage(endpoint.message, apiKey),
    };
  }

  let url: string;
  let body: Record<string, unknown>;
  switch (options.action) {
    case 'load':
      url = `${endpoint.origin}/v1/load`;
      body =
        typeof options.waitSeconds === 'number' && Number.isFinite(options.waitSeconds)
          ? { wait_seconds: options.waitSeconds }
          : {};
      break;
    case 'unload':
      url = `${endpoint.origin}/v1/unload?wait=1`;
      body =
        typeof options.waitSeconds === 'number' && Number.isFinite(options.waitSeconds)
          ? { wait_seconds: options.waitSeconds }
          : {};
      break;
    case 'vram-shrink':
      if (
        typeof options.reserveMib !== 'number' ||
        !Number.isInteger(options.reserveMib) ||
        options.reserveMib <= 0
      ) {
        return {
          ok: false,
          busy: false,
          action: options.action,
          code: 'INVALID_ARGUMENT',
          message: 'reserveMib must be a positive integer for vram-shrink.',
        };
      }
      url = `${endpoint.origin}/v1/vram`;
      body = { reserve_mib: options.reserveMib };
      break;
    case 'vram-restore':
      url = `${endpoint.origin}/v1/vram`;
      body = { reserve_mib: null };
      break;
  }

  const fetchFn: StrataFetch = options.fetchFn ?? ((target, init) => fetch(target, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const response = await fetchStrata(
    fetchFn,
    url,
    {
      method: 'POST',
      headers: bridgeHeaders(apiKey, true),
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!response.ok) {
    return {
      ok: false,
      busy: false,
      action: options.action,
      code: response.code,
      message: scrubMessage(response.message, apiKey),
    };
  }
  if (response.status === 409) {
    return {
      ok: false,
      busy: true,
      action: options.action,
      status: 409,
      message: 'Strata is currently busy handling an active request.',
      code: 'BUSY',
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      busy: false,
      action: options.action,
      status: response.status,
      code: 'AUTH_FAILED',
      message: `Strata rejected the credentials (HTTP ${response.status}).`,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      busy: false,
      action: options.action,
      status: response.status,
      code: 'HTTP_ERROR',
      message: `Strata returned HTTP ${response.status} for ${options.action}.`,
    };
  }
  const parsed = tryParseJson(response.text);
  const msg =
    isRecord(parsed) && typeof parsed.message === 'string' && parsed.message.trim().length > 0
      ? scrubMessage(parsed.message.trim(), apiKey)
      : undefined;
  return {
    ok: true,
    action: options.action,
    status: response.status,
    ...(msg === undefined ? {} : { message: msg }),
  };
}

/**
 * Coordinates single-GPU VRAM handoff between Strata and local visual generation (WanGP).
 */
export function createStrataGpuHandoffCoordinator(
  deps: StrataGpuHandoffDeps,
): StrataGpuHandoffCoordinator {
  const controlFn = deps.controlModel ?? controlStrataModel;
  const noop = async (): Promise<void> => undefined;
  const log = (message: string): void => {
    deps.logger?.(message);
  };

  return {
    async prepareForVisualGeneration(): Promise<() => Promise<void>> {
      const config = await deps.getConfig();
      if (!config.enabled || config.gpuCoexistenceMode === 'keep-loaded') {
        return noop;
      }

      const apiKey = await deps.getApiKey?.();
      const action: StrataControlAction =
        config.gpuCoexistenceMode === 'unload-during-visual' ? 'unload' : 'vram-shrink';
      const restoreAction: StrataControlAction =
        config.gpuCoexistenceMode === 'unload-during-visual' ? 'load' : 'vram-restore';

      let yielded: StrataControlResult;
      try {
        yielded = await controlFn({
          baseUrl: config.baseUrl,
          apiKey,
          allowLan: config.allowLan,
          action,
          ...(action === 'vram-shrink' ? { reserveMib: config.elasticReserveMib } : {}),
          ...(deps.fetchFn === undefined ? {} : { fetchFn: deps.fetchFn }),
        });
      } catch (error) {
        log(
          `Strata GPU handoff (${action}) failed non-fatally: ${scrubMessage(
            error instanceof Error ? error.message : String(error),
            sanitizeKey(apiKey),
          )}`,
        );
        return noop;
      }

      if (!yielded.ok) {
        log(
          `Strata GPU handoff (${action}) skipped: ${scrubMessage(yielded.message, sanitizeKey(apiKey))}`,
        );
        return noop;
      }

      let restored = false;
      return async (): Promise<void> => {
        if (restored) return;
        restored = true;
        try {
          const result = await controlFn({
            baseUrl: config.baseUrl,
            apiKey,
            allowLan: config.allowLan,
            action: restoreAction,
            ...(deps.fetchFn === undefined ? {} : { fetchFn: deps.fetchFn }),
          });
          if (!result.ok) {
            log(
              `Strata GPU restore (${restoreAction}) failed non-fatally: ${scrubMessage(
                result.message,
                sanitizeKey(apiKey),
              )}`,
            );
          }
        } catch (error) {
          log(
            `Strata GPU restore (${restoreAction}) threw non-fatally: ${scrubMessage(
              error instanceof Error ? error.message : String(error),
              sanitizeKey(apiKey),
            )}`,
          );
        }
      };
    },
  };
}
