/* global process */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { getJoyMediaHome } from '@joy-media/project-persistence/joy-media-home';
import {
  STRATA_EFFORT_VALUES,
  STRATA_GPU_COEXISTENCE_MODES,
  STRATA_MAX_TIMEOUT_MS,
  STRATA_MIN_TIMEOUT_MS,
  STRATA_PROVIDER_ID,
  WANGP_AUTH_MODES,
  WANGP_PROVIDER_ID,
  createDefaultLocalBridgesConfig,
  evaluateEndpoint,
  normalizeStrataBaseUrl,
  normalizeWanGpMcpUrl,
  parseLocalBridgesConfig,
  validateLocalBridgesConfig,
  type LocalBridgeValidationIssue,
  type LocalBridgesConfig,
  type StrataBridgeConfig,
  type StrataGpuCoexistenceMode,
  type StrataReasoningEffort,
  type WanGpAuthMode,
  type WanGpBridgeConfig,
} from '@joy-media/provider-sdk';
import type { CliFlags } from '../cli.js';
import { c, logError, logLine, logSuccess, logWarn, printJson } from '../utils/logger.js';

export const LOCAL_BRIDGES_MIRROR_FILENAME = 'local-bridges.json' as const;
export const WANGP_AGENT_ID_HEADER = 'X-WanGP-Agent-Id' as const;
export const WANGP_PROJECT_ID_HEADER = 'X-WanGP-Project-Id' as const;

const IS_POSIX = process.platform !== 'win32';
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_GENERATED_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_GENERATED_VIDEO_BYTES = 512 * 1024 * 1024;

export type BridgeFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface LoadedLocalBridgesConfig {
  readonly path: string;
  readonly exists: boolean;
  readonly config: LocalBridgesConfig;
  readonly degraded: boolean;
  readonly issues: readonly LocalBridgeValidationIssue[];
}

export function resolveCliLocalBridgesPath(overridePath?: string): string {
  return overridePath ?? join(getJoyMediaHome(), LOCAL_BRIDGES_MIRROR_FILENAME);
}

function makePrivate(filePath: string, mode: number): void {
  if (!IS_POSIX) return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Ignore on filesystems that do not enforce POSIX mode bits.
  }
}

export function readCliLocalBridgesConfig(overridePath?: string): LoadedLocalBridgesConfig {
  const path = resolveCliLocalBridgesPath(overridePath);
  if (!existsSync(path)) {
    return {
      path,
      exists: false,
      config: createDefaultLocalBridgesConfig(),
      degraded: false,
      issues: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return {
      path,
      exists: true,
      config: createDefaultLocalBridgesConfig(),
      degraded: true,
      issues: [
        {
          path: '',
          code: 'INVALID_VALUE',
          message: 'local-bridges.json is not valid JSON.',
        },
      ],
    };
  }
  const result = parseLocalBridgesConfig(parsed);
  return {
    path,
    exists: true,
    config: result.config,
    degraded: result.degraded,
    issues: result.issues,
  };
}

export function writeCliLocalBridgesConfig(
  next: LocalBridgesConfig,
  overridePath?: string,
):
  | { readonly ok: true; readonly path: string; readonly config: LocalBridgesConfig }
  | {
      readonly ok: false;
      readonly issues: readonly LocalBridgeValidationIssue[];
    } {
  const validation = validateLocalBridgesConfig(next);
  if (!validation.ok) return validation;
  const path = resolveCliLocalBridgesPath(overridePath);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  makePrivate(dir, PRIVATE_DIR_MODE);
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const payload = `${JSON.stringify(validation.value, null, 2)}\n`;
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file may already be gone.
    }
    throw error;
  }
  makePrivate(path, PRIVATE_FILE_MODE);
  return { ok: true, path, config: validation.value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function sanitizeSafeText(raw: string, maxLen = 240): string {
  const cleaned = raw
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replaceAll(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/gu, '[redacted-jwt]')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function resolveOptionalEnvKey(...names: string[]): string | undefined {
  for (const name of names) {
    const raw = process.env[name];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  return undefined;
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  const contentLen = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLen) && contentLen > limit) {
    throw new Error(`Response exceeded byte limit (${limit}).`);
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Response exceeded byte limit (${limit}).`);
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock?.();
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > limit) {
    throw new Error(`Response exceeded byte limit (${limit}).`);
  }
  return text;
}

async function fetchWithTimeout(
  fetchFn: BridgeFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly code: string; readonly message: string }
> {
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
        message: 'Bridge redirected the request; redirects are not followed.',
      };
    }
    return { ok: true, response };
  } catch (error) {
    if (isRecord(error) && error.name === 'AbortError') {
      return { ok: false, code: 'TIMEOUT', message: 'Bridge did not respond before timeout.' };
    }
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach bridge server.' };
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

export function parseJsonOrSsePayload(contentType: string, rawText: string): unknown {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/event-stream') || /^\s*(?:event|data):/mu.test(rawText)) {
    const dataLines: string[] = [];
    for (const line of rawText.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        const piece = line.slice(5).trim();
        if (piece && piece !== '[DONE]') dataLines.push(piece);
      }
    }
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      const parsed = tryParseJson(dataLines[i]!);
      if (parsed !== undefined) return parsed;
    }
  }
  return tryParseJson(rawText);
}

export interface StrataProbeSummary {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly origin?: string;
  readonly endpointKind?: 'loopback' | 'lan-bridge';
  readonly localOnly?: boolean;
  readonly loaded?: boolean;
  readonly healthStatus?: string;
  readonly models?: readonly {
    readonly id: string;
    readonly name: string;
    readonly contextLength?: number;
    readonly maxOutputTokens?: number;
  }[];
  readonly capabilities?: {
    readonly supportsTools: boolean;
    readonly supportsVision: boolean;
    readonly isSleeping: boolean;
  };
  readonly code?: string;
  readonly message?: string;
}

export async function probeStrataServer(
  strata: Pick<StrataBridgeConfig, 'baseUrl' | 'allowLan'>,
  options: {
    readonly apiKey?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<StrataProbeSummary> {
  const normalized = normalizeStrataBaseUrl(strata.baseUrl);
  const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, normalized, {
    allowExplicitLanBridge: strata.allowLan,
  });
  if (!verdict.allowed) {
    return { ok: false, baseUrl: normalized, code: 'ENDPOINT_REFUSED', message: verdict.reason };
  }
  const baseUrl = `${verdict.origin}${verdict.basePath}`;
  const endpointKind = verdict.kind === 'lan-bridge' ? 'lan-bridge' : 'loopback';
  const localOnly = endpointKind === 'loopback';
  const fetchFn: BridgeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const apiKey = options.apiKey?.trim() || resolveOptionalEnvKey('STRATA_API_KEY');
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };

  let healthCall = await fetchWithTimeout(
    fetchFn,
    `${verdict.origin}/health`,
    { method: 'GET', headers },
    timeoutMs,
  );
  if (!healthCall.ok) {
    return {
      ok: false,
      baseUrl,
      origin: verdict.origin,
      endpointKind,
      localOnly,
      code: healthCall.code,
      message: healthCall.message,
    };
  }
  if (healthCall.response.status === 404 || healthCall.response.status === 405) {
    healthCall = await fetchWithTimeout(
      fetchFn,
      `${verdict.origin}/v1/status`,
      { method: 'GET', headers },
      timeoutMs,
    );
    if (!healthCall.ok) {
      return {
        ok: false,
        baseUrl,
        origin: verdict.origin,
        endpointKind,
        localOnly,
        code: healthCall.code,
        message: healthCall.message,
      };
    }
  }
  if (healthCall.response.status === 401 || healthCall.response.status === 403) {
    return {
      ok: false,
      baseUrl,
      origin: verdict.origin,
      endpointKind,
      localOnly,
      code: 'AUTH_FAILED',
      message: `Strata rejected credentials (HTTP ${healthCall.response.status}).`,
    };
  }

  const healthBody = tryParseJson(
    await readBoundedText(healthCall.response, MAX_JSON_RESPONSE_BYTES),
  );
  const [modelsCall, propsCall] = await Promise.all([
    fetchWithTimeout(fetchFn, `${baseUrl}/models`, { method: 'GET', headers }, timeoutMs),
    fetchWithTimeout(fetchFn, `${verdict.origin}/props`, { method: 'GET', headers }, timeoutMs),
  ]);

  if (!modelsCall.ok) {
    return {
      ok: false,
      baseUrl,
      origin: verdict.origin,
      endpointKind,
      localOnly,
      code: modelsCall.code,
      message: modelsCall.message,
    };
  }
  if (modelsCall.response.status === 401 || modelsCall.response.status === 403) {
    return {
      ok: false,
      baseUrl,
      origin: verdict.origin,
      endpointKind,
      localOnly,
      code: 'AUTH_FAILED',
      message: `Strata rejected credentials (HTTP ${modelsCall.response.status}).`,
    };
  }

  const modelsBody =
    modelsCall.response.status >= 200 && modelsCall.response.status < 300
      ? tryParseJson(await readBoundedText(modelsCall.response, MAX_JSON_RESPONSE_BYTES))
      : undefined;
  const rawList =
    isRecord(modelsBody) && Array.isArray(modelsBody.data)
      ? modelsBody.data
      : Array.isArray(modelsBody)
        ? modelsBody
        : [];
  const models: Array<{
    readonly id: string;
    readonly name: string;
    readonly contextLength?: number;
    readonly maxOutputTokens?: number;
  }> = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      models.push({ id: item.trim(), name: item.trim() });
      continue;
    }
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.trim().length === 0) continue;
    const meta = isRecord(item.meta) ? item.meta : undefined;
    const limit = isRecord(item.limit) ? item.limit : undefined;
    const llamaswap = meta && isRecord(meta.llamaswap) ? meta.llamaswap : undefined;
    const contextLength =
      positiveInt(item.context_length) ??
      positiveInt(item.max_model_len) ??
      positiveInt(meta?.n_ctx);
    const maxOutputTokens =
      positiveInt(limit?.output) ??
      positiveInt(llamaswap?.max_output_tokens) ??
      positiveInt(item.max_output_tokens);
    models.push({
      id: item.id.trim(),
      name: asNonEmptyString(item.name) ?? item.id.trim(),
      ...(contextLength === undefined ? {} : { contextLength }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
  }

  const propsBody =
    propsCall.ok && propsCall.response.status >= 200 && propsCall.response.status < 300
      ? tryParseJson(await readBoundedText(propsCall.response, MAX_JSON_RESPONSE_BYTES))
      : undefined;
  const propsObj = isRecord(propsBody) ? propsBody : undefined;
  const caps = propsObj && isRecord(propsObj.chat_template_caps) ? propsObj.chat_template_caps : {};
  const mods = propsObj && isRecord(propsObj.modalities) ? propsObj.modalities : undefined;
  const healthObj = isRecord(healthBody) ? healthBody : undefined;
  const healthStatus =
    asNonEmptyString(healthObj?.status)?.toLowerCase() ??
    asNonEmptyString(healthObj?.state)?.toLowerCase();
  const isSleeping =
    healthObj?.is_sleeping === true ||
    healthObj?.sleeping === true ||
    propsObj?.is_sleeping === true ||
    healthStatus === 'sleeping';
  const explicitLoaded =
    typeof healthObj?.loaded === 'boolean'
      ? healthObj.loaded
      : typeof healthObj?.engine_loaded === 'boolean'
        ? healthObj.engine_loaded
        : typeof propsObj?.loaded === 'boolean'
          ? propsObj.loaded
          : undefined;
  const loaded = isSleeping
    ? false
    : explicitLoaded !== undefined
      ? explicitLoaded
      : healthStatus === 'unloaded' || healthStatus === 'lazy' || healthStatus === 'loading'
        ? false
        : healthCall.response.status >= 200 &&
          healthCall.response.status < 300 &&
          models.length > 0;

  return {
    ok: true,
    baseUrl,
    origin: verdict.origin,
    endpointKind,
    localOnly,
    loaded,
    ...(healthStatus ? { healthStatus } : {}),
    models,
    capabilities: {
      supportsTools:
        caps.supports_tools === true || caps.supports_tool_calls === true || caps.tools === true,
      supportsVision:
        caps.supports_vision === true ||
        caps.vision === true ||
        caps.multimodal === true ||
        mods?.vision === true ||
        mods?.image === true,
      isSleeping,
    },
  };
}

export type StrataVramAction = 'load' | 'unload' | 'vram-shrink' | 'vram-restore';

export async function controlStrataVram(
  strata: Pick<StrataBridgeConfig, 'baseUrl' | 'allowLan' | 'elasticReserveMib'>,
  action: StrataVramAction,
  options: {
    readonly apiKey?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<{
  readonly ok: boolean;
  readonly busy?: boolean;
  readonly status?: number;
  readonly message?: string;
}> {
  const normalized = normalizeStrataBaseUrl(strata.baseUrl);
  const verdict = evaluateEndpoint(STRATA_PROVIDER_ID, normalized, {
    allowExplicitLanBridge: strata.allowLan,
  });
  if (!verdict.allowed) {
    return { ok: false, message: verdict.reason };
  }
  const url =
    action === 'load'
      ? `${verdict.origin}/v1/load`
      : action === 'unload'
        ? `${verdict.origin}/v1/unload?wait=1`
        : `${verdict.origin}/v1/vram`;
  const body =
    action === 'vram-shrink'
      ? { reserve_mib: strata.elasticReserveMib }
      : action === 'vram-restore'
        ? { reserve_mib: null }
        : {};
  const apiKey = options.apiKey?.trim() || resolveOptionalEnvKey('STRATA_API_KEY');
  const fetchFn: BridgeFetch = options.fetchFn ?? ((target, init) => fetch(target, init));
  const outcome = await fetchWithTimeout(
    fetchFn,
    url,
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    },
    options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
  );
  if (!outcome.ok) return { ok: false, message: outcome.message };
  if (outcome.response.status === 409) {
    return {
      ok: false,
      busy: true,
      status: 409,
      message: 'Strata is busy handling an active request.',
    };
  }
  if (!outcome.response.ok) {
    return {
      ok: false,
      status: outcome.response.status,
      message: `Strata returned HTTP ${outcome.response.status} for ${action}.`,
    };
  }
  return { ok: true, status: outcome.response.status };
}

export interface WanGpMcpCallResult {
  readonly text: string;
  readonly parsed: unknown;
  readonly isError: boolean;
}

export interface CliWanGpMcpClient {
  readonly mcpUrl: string;
  readonly pinnedOrigin: string;
  readonly endpointKind: 'loopback' | 'lan-bridge';
  readonly localOnly: boolean;
  initialize(): Promise<void>;
  callTool(name: string, args?: Record<string, unknown>): Promise<WanGpMcpCallResult>;
  getAuthHeaders(): Record<string, string>;
}

export function createCliWanGpMcpClient(
  wangp: Pick<WanGpBridgeConfig, 'mcpUrl' | 'allowLan' | 'authMode'>,
  options: {
    readonly agentId?: string | undefined;
    readonly projectId?: string | undefined;
    readonly bearerToken?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
):
  | { readonly ok: true; readonly client: CliWanGpMcpClient }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const mcpUrl = normalizeWanGpMcpUrl(wangp.mcpUrl);
  const verdict = evaluateEndpoint(WANGP_PROVIDER_ID, mcpUrl, {
    allowExplicitLanBridge: wangp.allowLan,
  });
  if (!verdict.allowed) {
    return { ok: false, code: 'ENDPOINT_REFUSED', message: verdict.reason };
  }

  const endpointKind = verdict.kind === 'lan-bridge' ? 'lan-bridge' : 'loopback';
  const localOnly = endpointKind === 'loopback';
  const fetchFn: BridgeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const agentId = options.agentId?.trim() || 'joy-media-cli';
  const bearerToken =
    wangp.authMode === 'none'
      ? undefined
      : options.bearerToken?.trim() || resolveOptionalEnvKey('WANGP_BEARER_TOKEN', 'WANGP_API_KEY');
  let sessionId: string | undefined;
  let nextId = 1;

  const getAuthHeaders = (): Record<string, string> =>
    bearerToken ? { authorization: `Bearer ${bearerToken}` } : {};

  async function rpc(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      [WANGP_AGENT_ID_HEADER]: agentId,
      ...(options.projectId ? { [WANGP_PROJECT_ID_HEADER]: options.projectId } : {}),
      ...getAuthHeaders(),
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    };
    const payload = isNotification
      ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
      : { jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) };
    const outcome = await fetchWithTimeout(
      fetchFn,
      mcpUrl,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      timeoutMs,
    );
    if (!outcome.ok) {
      throw new Error(`${outcome.code}: ${outcome.message}`);
    }
    const newSession = outcome.response.headers.get('mcp-session-id');
    if (newSession) sessionId = newSession;
    const rawText = await readBoundedText(outcome.response, MAX_JSON_RESPONSE_BYTES);
    if (!outcome.response.ok) {
      throw new Error(
        `MCP ${method} failed (HTTP ${outcome.response.status}): ${sanitizeSafeText(rawText, 160)}`,
      );
    }
    if (isNotification) return null;
    const decoded = parseJsonOrSsePayload(
      outcome.response.headers.get('content-type') ?? '',
      rawText,
    );
    if (isRecord(decoded) && isRecord(decoded.error)) {
      const msg = asNonEmptyString(decoded.error.message) ?? 'MCP JSON-RPC error';
      throw new Error(`MCP ${method} error: ${sanitizeSafeText(msg, 160)}`);
    }
    return isRecord(decoded) ? decoded.result : decoded;
  }

  return {
    ok: true,
    client: {
      mcpUrl,
      pinnedOrigin: verdict.origin,
      endpointKind,
      localOnly,
      getAuthHeaders,
      async initialize(): Promise<void> {
        await rpc('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'joy-media-cli', version: '1.2.3' },
        });
        try {
          await rpc('notifications/initialized', undefined, true);
        } catch {
          // Some MCP servers ignore notifications/initialized.
        }
      },
      async callTool(
        name: string,
        args: Record<string, unknown> = {},
      ): Promise<WanGpMcpCallResult> {
        const result = await rpc('tools/call', { name, arguments: args });
        if (!isRecord(result)) return { text: '', parsed: result, isError: false };
        const isError = result.isError === true;
        let text = '';
        if (Array.isArray(result.content)) {
          const parts: string[] = [];
          for (const entry of result.content) {
            if (isRecord(entry) && typeof entry.text === 'string') parts.push(entry.text);
          }
          text = parts.join('\n');
        }
        if (!text && result.structuredContent !== undefined) {
          text = JSON.stringify(result.structuredContent);
        }
        if (!text) text = JSON.stringify(result);
        let parsed: unknown = result.structuredContent;
        if (parsed === undefined) {
          parsed = tryParseJson(text);
          if (parsed === undefined) {
            const match = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/u);
            if (match) parsed = tryParseJson(match[0]);
          }
        }
        return { text, parsed, isError };
      },
    },
  };
}

export interface WanGpDiscoveredItem {
  readonly id: string;
  readonly displayName: string;
  readonly mediaKind: 'video' | 'image';
  readonly isTemplate: boolean;
  readonly supportsImageConditioning: boolean;
  readonly pricingSource: 'free-local';
}

function inferWanGpMediaKind(entry: Record<string, unknown>, id: string): 'video' | 'image' {
  const hint = [
    asNonEmptyString(entry.media_kind),
    asNonEmptyString(entry.kind),
    asNonEmptyString(entry.type),
    asNonEmptyString(entry.category),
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

export function parseWanGpModelsList(parsed: unknown): WanGpDiscoveredItem[] {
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
  const items: WanGpDiscoveredItem[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const id =
      asNonEmptyString(raw.model_type) ??
      asNonEmptyString(raw.id) ??
      asNonEmptyString(raw.model_id) ??
      asNonEmptyString(raw.name);
    if (!id) continue;
    const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined;
    items.push({
      id,
      displayName:
        asNonEmptyString(raw.display_name) ??
        asNonEmptyString(raw.label) ??
        asNonEmptyString(raw.name) ??
        id,
      mediaKind: inferWanGpMediaKind(raw, id),
      isTemplate: false,
      supportsImageConditioning:
        raw.supports_image_conditioning === true ||
        raw.image_to_video === true ||
        raw.i2v === true ||
        caps?.image_start === true ||
        /\bi2v\b|\bi2i\b|image_to_video|edit/iu.test(`${id} ${asNonEmptyString(raw.task) ?? ''}`),
      pricingSource: 'free-local',
    });
  }
  return items;
}

export function parseWanGpTemplatesList(parsed: unknown): WanGpDiscoveredItem[] {
  const items: WanGpDiscoveredItem[] = [];
  const push = (raw: unknown, hinted?: 'video' | 'image'): void => {
    if (!isRecord(raw)) return;
    const id =
      asNonEmptyString(raw.template) ??
      asNonEmptyString(raw.id) ??
      asNonEmptyString(raw.template_id) ??
      asNonEmptyString(raw.name);
    if (!id) return;
    items.push({
      id,
      displayName:
        asNonEmptyString(raw.display_name) ??
        asNonEmptyString(raw.label) ??
        asNonEmptyString(raw.title) ??
        id,
      mediaKind: hinted ?? inferWanGpMediaKind(raw, id),
      isTemplate: true,
      supportsImageConditioning:
        raw.supports_image_conditioning === true ||
        raw.image_start === true ||
        raw.i2v === true ||
        /\bi2v\b|\bi2i\b|image_to_video|edit/iu.test(id),
      pricingSource: 'free-local',
    });
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed) push(item);
    return items;
  }
  if (!isRecord(parsed)) return items;
  for (const [key, kind] of [
    ['gen_video', 'video'],
    ['gen_image', 'image'],
    ['templates', undefined],
    ['items', undefined],
  ] as const) {
    const val = parsed[key];
    if (Array.isArray(val)) {
      for (const item of val) push(item, kind);
    } else if (isRecord(val)) {
      for (const [subId, subVal] of Object.entries(val)) {
        if (isRecord(subVal)) push({ id: subId, ...subVal }, kind);
      }
    }
  }
  return items;
}

export interface WanGpProbeSummary {
  readonly ok: boolean;
  readonly mcpUrl: string;
  readonly endpointKind?: 'loopback' | 'lan-bridge';
  readonly localOnly?: boolean;
  readonly modelCount?: number;
  readonly templateCount?: number;
  readonly models?: readonly WanGpDiscoveredItem[];
  readonly templates?: readonly WanGpDiscoveredItem[];
  readonly code?: string;
  readonly message?: string;
}

export async function probeWanGpServer(
  wangp: Pick<WanGpBridgeConfig, 'mcpUrl' | 'allowLan' | 'authMode'>,
  options: {
    readonly limit?: number | undefined;
    readonly bearerToken?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<WanGpProbeSummary> {
  const created = createCliWanGpMcpClient(wangp, options);
  if (!created.ok) {
    return {
      ok: false,
      mcpUrl: normalizeWanGpMcpUrl(wangp.mcpUrl),
      code: created.code,
      message: created.message,
    };
  }
  const { client } = created;
  try {
    await client.initialize();
    const modelsRes = await client.callTool('wangp_models', {
      action: 'search',
      arguments: { limit: options.limit ?? 100 },
    });
    const models = modelsRes.isError ? [] : parseWanGpModelsList(modelsRes.parsed);
    let templates: WanGpDiscoveredItem[] = [];
    try {
      const tplRes = await client.callTool('wangp_templates', {});
      if (!tplRes.isError) templates = parseWanGpTemplatesList(tplRes.parsed);
    } catch {
      // Older WanGP builds may omit wangp_templates.
    }
    return {
      ok: true,
      mcpUrl: client.mcpUrl,
      endpointKind: client.endpointKind,
      localOnly: client.localOnly,
      modelCount: models.length,
      templateCount: templates.length,
      models,
      templates,
    };
  } catch (error) {
    return {
      ok: false,
      mcpUrl: client.mcpUrl,
      endpointKind: client.endpointKind,
      localOnly: client.localOnly,
      code: 'PROBE_FAILED',
      message: sanitizeSafeText(error instanceof Error ? error.message : String(error), 200),
    };
  }
}

export function resolvePinnedWanGpTransferUrl(rawUrl: string, pinnedOrigin: string): URL {
  const resolved = new URL(rawUrl, `${pinnedOrigin}/`);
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

export async function downloadVerifiedWanGpFile(
  rawUrl: string,
  pinnedOrigin: string,
  options: {
    readonly expectedSha256?: string | undefined;
    readonly maxBytes: number;
    readonly headers?: Record<string, string> | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string; readonly contentType: string }> {
  const target = resolvePinnedWanGpTransferUrl(rawUrl, pinnedOrigin);
  const fetchFn: BridgeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  const outcome = await fetchWithTimeout(
    fetchFn,
    target.toString(),
    { method: 'GET', headers: options.headers ?? {} },
    options.timeoutMs ?? 60_000,
  );
  if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
  if (!outcome.response.ok) {
    throw new Error(`WanGP download failed (HTTP ${outcome.response.status}).`);
  }
  const res = outcome.response;
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    throw new Error(`Download exceeds byte cap (${options.maxBytes}).`);
  }

  let bytes: Uint8Array;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > options.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Download exceeded byte cap (${options.maxBytes}).`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    bytes = Buffer.concat(chunks);
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > options.maxBytes) {
      throw new Error(`Download exceeded byte cap (${options.maxBytes}).`);
    }
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (options.expectedSha256) {
    const expected = options.expectedSha256.trim().toLowerCase();
    if (expected.length === 64 && sha256 !== expected) {
      throw new Error(`SHA-256 verification failed: expected ${expected}, got ${sha256}.`);
    }
  }
  return {
    bytes,
    sha256,
    contentType: res.headers.get('content-type') ?? '',
  };
}

export function extractWanGpFinalMediaIds(
  parsed: unknown,
): readonly { readonly mediaId: string; readonly filename?: string | undefined }[] {
  if (!isRecord(parsed)) return [];
  const rawItems = Array.isArray(parsed.gallery_items)
    ? parsed.gallery_items
    : Array.isArray(parsed.items)
      ? parsed.items
      : [];
  const finals: Array<{ readonly mediaId: string; readonly filename?: string | undefined }> = [];
  for (const item of rawItems) {
    if (!isRecord(item)) continue;
    const role = asNonEmptyString(item.role)?.toLowerCase();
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

export function extractWanGpJobProgress(parsed: unknown): {
  readonly status: string;
  readonly progressPercent?: number | undefined;
  readonly phase?: string | undefined;
  readonly error?: string | undefined;
} {
  if (!isRecord(parsed)) return { status: 'unknown' };
  const status = asNonEmptyString(parsed.status)?.toLowerCase() ?? 'unknown';
  const progress = isRecord(parsed.progress) ? parsed.progress : parsed;
  const currentStep = asFiniteNumber(progress.current_step ?? progress.step);
  const totalSteps = asFiniteNumber(progress.total_steps ?? progress.steps);
  const directPct = asFiniteNumber(progress.percent ?? progress.progress_percent);
  const phase = asNonEmptyString(progress.phase) ?? asNonEmptyString(parsed.phase);
  const error = asNonEmptyString(parsed.error) ?? asNonEmptyString(parsed.message);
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
    status,
    ...(progressPercent !== undefined ? { progressPercent } : {}),
    ...(phase ? { phase } : {}),
    ...(error ? { error: sanitizeSafeText(error, 240) } : {}),
  };
}

export function isWanGpAsyncUnsupportedError(text: string): boolean {
  return /(?:wait\s*[=:]\s*false|wait.*not\s+support|wait.*must\s+be\s+true|--mcp-async|--mcp-webui|async.*(?:disabled|not\s+enabled|unavailable|unsupported)|standalone.*sync)/iu.test(
    text,
  );
}

export function buildWanGpSettingsFromInput(input: {
  readonly kind: 'video' | 'image';
  readonly prompt: string;
  readonly modelId?: string | undefined;
  readonly templateId?: string | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly durationSeconds?: number | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
}): Record<string, unknown> {
  const aspectDefaults: Record<'video' | 'image', Record<string, string>> = {
    video: {
      '16:9': '1280x720',
      '9:16': '720x1280',
      '1:1': '720x720',
      '4:5': '768x960',
      '4:3': '960x720',
    },
    image: {
      '16:9': '1280x720',
      '9:16': '720x1280',
      '1:1': '1024x1024',
      '4:5': '896x1120',
      '4:3': '1024x768',
    },
  };
  const settings: Record<string, unknown> = { prompt: input.prompt };
  if (input.templateId?.trim()) settings.template = input.templateId.trim();
  else if (input.modelId?.trim()) settings.model_type = input.modelId.trim();
  const resolution =
    input.resolution?.trim() ||
    (input.aspectRatio ? aspectDefaults[input.kind][input.aspectRatio] : undefined);
  if (resolution) settings.resolution = resolution;
  if (input.durationSeconds !== undefined && input.kind === 'video') {
    settings.duration_seconds = input.durationSeconds;
  }
  if (input.fps !== undefined && input.kind === 'video') settings.force_fps = input.fps;
  if (input.seed !== undefined) settings.seed = input.seed;
  if (input.steps !== undefined) settings.num_inference_steps = input.steps;
  if (input.negativePrompt && input.negativePrompt.length > 0) {
    settings.negative_prompt = input.negativePrompt;
  }
  return settings;
}

export function generateRequestId(): string {
  return `joy-cli-${randomUUID()}`;
}

export async function handleBridgesCommand(
  subArgs: readonly string[],
  flags: Partial<CliFlags>,
  deps: {
    readonly configPath?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
  } = {},
): Promise<number> {
  const action = subArgs[0] ?? 'status';

  if (action === 'status') {
    const loaded = readCliLocalBridgesConfig(deps.configPath);
    const shouldProbe = flags.probe === true;
    const probes = shouldProbe
      ? {
          strata: await probeStrataServer(loaded.config.strata, {
            fetchFn: deps.fetchFn,
            timeoutMs: flags.timeoutMs,
          }),
          wangp: await probeWanGpServer(loaded.config.wangp, {
            fetchFn: deps.fetchFn,
            timeoutMs: flags.timeoutMs,
          }),
        }
      : undefined;

    const payload = {
      ok: true,
      configPath: loaded.path,
      configExists: loaded.exists,
      degraded: loaded.degraded,
      ...(loaded.issues.length > 0 ? { issues: loaded.issues } : {}),
      strata: loaded.config.strata,
      wangp: loaded.config.wangp,
      ...(probes ? { probes } : {}),
    };

    if (flags.json) {
      printJson(payload);
      return 0;
    }

    logLine(`  ${c('Local Open-Weight Bridges', 'bold')} (${loaded.path})`);
    logLine(
      `  Strata: ${loaded.config.strata.enabled ? c('enabled', 'green') : 'disabled'} · ${loaded.config.strata.baseUrl} · allowLan=${loaded.config.strata.allowLan} · coexistence=${loaded.config.strata.gpuCoexistenceMode} · effort=${loaded.config.strata.defaultEffort}`,
    );
    logLine(
      `  WanGP:  ${loaded.config.wangp.enabled ? c('enabled', 'green') : 'disabled'} · ${loaded.config.wangp.mcpUrl} · allowLan=${loaded.config.wangp.allowLan} · auth=${loaded.config.wangp.authMode}`,
    );
    if (probes) {
      if (probes.strata.ok) {
        logSuccess(
          `Strata probe OK (${probes.strata.loaded ? 'loaded' : 'unloaded'}, ${probes.strata.models?.length ?? 0} model(s))`,
        );
      } else {
        logWarn(`Strata probe failed: ${probes.strata.message ?? probes.strata.code}`);
      }
      if (probes.wangp.ok) {
        logSuccess(
          `WanGP probe OK (${probes.wangp.modelCount ?? 0} model(s), ${probes.wangp.templateCount ?? 0} template(s))`,
        );
      } else {
        logWarn(`WanGP probe failed: ${probes.wangp.message ?? probes.wangp.code}`);
      }
    }
    if (loaded.degraded) {
      logWarn(
        `local-bridges.json had ${loaded.issues.length} validation issue(s); safe defaults applied.`,
      );
    }
    return 0;
  }

  if (action === 'set') {
    const target = subArgs[1];
    if (target !== 'strata' && target !== 'wangp') {
      const msg = 'Use: joy-media bridges set <strata|wangp> --url <url> [options]';
      if (flags.json) printJson({ ok: false, code: 'USAGE_ERROR', message: msg });
      else logError(msg);
      return 2;
    }

    if (flags.allowLan && flags.noAllowLan) {
      const msg = 'Cannot pass both --allow-lan and --no-allow-lan.';
      if (flags.json) printJson({ ok: false, code: 'USAGE_ERROR', message: msg });
      else logError(msg);
      return 2;
    }
    if (flags.enable && flags.disable) {
      const msg = 'Cannot pass both --enable and --disable.';
      if (flags.json) printJson({ ok: false, code: 'USAGE_ERROR', message: msg });
      else logError(msg);
      return 2;
    }

    const loaded = readCliLocalBridgesConfig(deps.configPath);
    let nextConfig: LocalBridgesConfig;

    if (target === 'strata') {
      if (
        flags.coexistence !== undefined &&
        !(STRATA_GPU_COEXISTENCE_MODES as readonly string[]).includes(flags.coexistence)
      ) {
        const msg = `Invalid --coexistence "${flags.coexistence}". Expected one of: ${STRATA_GPU_COEXISTENCE_MODES.join(', ')}.`;
        if (flags.json) printJson({ ok: false, code: 'INVALID_VALUE', message: msg });
        else logError(msg);
        return 2;
      }
      if (
        flags.effort !== undefined &&
        !(STRATA_EFFORT_VALUES as readonly string[]).includes(flags.effort)
      ) {
        const msg = `Invalid --effort "${flags.effort}". Expected one of: ${STRATA_EFFORT_VALUES.join(', ')}.`;
        if (flags.json) printJson({ ok: false, code: 'INVALID_VALUE', message: msg });
        else logError(msg);
        return 2;
      }
      if (
        flags.timeoutMs !== undefined &&
        (!Number.isInteger(flags.timeoutMs) ||
          flags.timeoutMs < STRATA_MIN_TIMEOUT_MS ||
          flags.timeoutMs > STRATA_MAX_TIMEOUT_MS)
      ) {
        const msg = `Invalid --timeout-ms "${flags.timeoutMs}". Expected integer ${STRATA_MIN_TIMEOUT_MS}..${STRATA_MAX_TIMEOUT_MS}.`;
        if (flags.json) printJson({ ok: false, code: 'INVALID_VALUE', message: msg });
        else logError(msg);
        return 2;
      }

      const nextAllowLan = flags.allowLan
        ? true
        : flags.noAllowLan
          ? false
          : loaded.config.strata.allowLan;
      const nextUrl = flags.baseUrl
        ? normalizeStrataBaseUrl(flags.baseUrl)
        : loaded.config.strata.baseUrl;
      const nextEnabled = flags.enable
        ? true
        : flags.disable
          ? false
          : flags.baseUrl
            ? true
            : loaded.config.strata.enabled;

      const strata: StrataBridgeConfig = {
        ...loaded.config.strata,
        enabled: nextEnabled,
        baseUrl: nextUrl,
        allowLan: nextAllowLan,
        ...(flags.coexistence === undefined
          ? {}
          : { gpuCoexistenceMode: flags.coexistence as StrataGpuCoexistenceMode }),
        ...(flags.effort === undefined
          ? {}
          : { defaultEffort: flags.effort as StrataReasoningEffort }),
        ...(flags.timeoutMs === undefined ? {} : { timeoutMs: flags.timeoutMs }),
        ...(flags.model ? { defaultModelId: flags.model } : {}),
      };
      nextConfig = { ...loaded.config, strata };
    } else {
      if (
        flags.auth !== undefined &&
        !(WANGP_AUTH_MODES as readonly string[]).includes(flags.auth)
      ) {
        const msg = `Invalid --auth "${flags.auth}". Expected one of: ${WANGP_AUTH_MODES.join(', ')}.`;
        if (flags.json) printJson({ ok: false, code: 'INVALID_VALUE', message: msg });
        else logError(msg);
        return 2;
      }
      const nextAllowLan = flags.allowLan
        ? true
        : flags.noAllowLan
          ? false
          : loaded.config.wangp.allowLan;
      const nextUrl = flags.baseUrl
        ? normalizeWanGpMcpUrl(flags.baseUrl)
        : loaded.config.wangp.mcpUrl;
      const nextEnabled = flags.enable
        ? true
        : flags.disable
          ? false
          : flags.baseUrl
            ? true
            : loaded.config.wangp.enabled;

      const wangp: WanGpBridgeConfig = {
        ...loaded.config.wangp,
        enabled: nextEnabled,
        mcpUrl: nextUrl,
        allowLan: nextAllowLan,
        ...(flags.auth === undefined ? {} : { authMode: flags.auth as WanGpAuthMode }),
      };
      nextConfig = { ...loaded.config, wangp };
    }

    const saved = writeCliLocalBridgesConfig(nextConfig, deps.configPath);
    if (!saved.ok) {
      const msg = saved.issues.map((i) => i.message).join('; ');
      if (flags.json) {
        printJson({
          ok: false,
          code: saved.issues[0]?.code ?? 'INVALID_CONFIG',
          issues: saved.issues,
          message: msg,
        });
      } else {
        logError(msg);
      }
      return 2;
    }

    if (flags.json) {
      printJson({ ok: true, configPath: saved.path, target, config: saved.config[target] });
    } else {
      logSuccess(`Updated ${target} bridge config in ${saved.path}`);
    }
    return 0;
  }

  const msg = `Unknown bridges subcommand "${action}". Use: status | set <strata|wangp>.`;
  if (flags.json) printJson({ ok: false, code: 'USAGE_ERROR', message: msg });
  else logError(msg);
  return 2;
}
