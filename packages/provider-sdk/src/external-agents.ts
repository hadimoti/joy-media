import {
  createConnectionDescriptor,
  type HubConnectionDescriptor,
  type HubModalityCapability,
} from './connections-hub.js';
import { findLeakedCredentials, redactDiagnosticText, scrubProcessArgs } from './secrets.js';
import type { SecretStore } from './types.js';

export const EXTERNAL_AGENT_IDS = ['codex', 'claude-code', 'cursor', 'generic-acp'] as const;

export type BuiltinExternalAgentId = (typeof EXTERNAL_AGENT_IDS)[number];
export type ExternalAgentId = BuiltinExternalAgentId | (string & {});

export type ExternalAgentRouteKind = 'cli-session' | 'local-loopback';
export type ExternalAgentTransport = 'cli-stdio' | 'acp-stdio' | 'local-http';
export type ExternalAgentSlotRole = 'workhorse' | 'creative' | 'external-acp';

export interface ExternalAgentDefinition {
  readonly agentId: ExternalAgentId;
  readonly displayName: string;
  readonly providerId: string;
  readonly executableNames: readonly string[];
  readonly routeKind: ExternalAgentRouteKind;
  readonly transport: ExternalAgentTransport;
  readonly defaultSlotId: ExternalAgentSlotRole;
  readonly defaultModelId: string;
  readonly availableModels: readonly string[];
  readonly capabilities: readonly HubModalityCapability[];
}

export const BUILTIN_EXTERNAL_AGENTS: readonly ExternalAgentDefinition[] = Object.freeze([
  {
    agentId: 'codex',
    displayName: 'Codex CLI',
    providerId: 'codex-cli',
    executableNames: ['codex'],
    routeKind: 'cli-session',
    transport: 'cli-stdio',
    defaultSlotId: 'workhorse',
    defaultModelId: 'gpt-5-codex',
    availableModels: ['gpt-5-codex', 'o3'],
    capabilities: ['text'],
  },
  {
    agentId: 'claude-code',
    displayName: 'Claude Code CLI',
    providerId: 'claude-code-cli',
    executableNames: ['claude'],
    routeKind: 'cli-session',
    transport: 'cli-stdio',
    defaultSlotId: 'creative',
    defaultModelId: 'claude-sonnet-4',
    availableModels: ['claude-sonnet-4', 'claude-opus-4'],
    capabilities: ['text'],
  },
  {
    agentId: 'cursor',
    displayName: 'Cursor Agent CLI',
    providerId: 'cursor-agent',
    executableNames: ['cursor-agent', 'cursor'],
    routeKind: 'cli-session',
    transport: 'cli-stdio',
    defaultSlotId: 'workhorse',
    defaultModelId: 'cursor-default',
    availableModels: ['cursor-default'],
    capabilities: ['text'],
  },
  {
    agentId: 'generic-acp',
    displayName: 'External ACP / CLI Agent',
    providerId: 'acp-external',
    executableNames: ['joy-acp-agent', 'acp-agent'],
    routeKind: 'cli-session',
    transport: 'acp-stdio',
    defaultSlotId: 'external-acp',
    defaultModelId: 'acp-default',
    availableModels: ['acp-default'],
    capabilities: ['text'],
  },
]);

export interface ExternalAgentFsStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode?: number;
}

export interface ExternalAgentFsProbe {
  readonly platform: 'win32' | 'posix';
  readonly resolve: (...segments: string[]) => string;
  readonly lstatSync: (candidatePath: string) => ExternalAgentFsStat | undefined;
}

export interface InjectedExternalAgentEntry {
  readonly available: boolean;
  readonly executablePath?: string;
  readonly endpointUrl?: string;
  readonly version?: string;
  readonly modelId?: string;
  readonly reason?: string;
}

export type ExternalAgentDiagnosticCode =
  'AGENT_EXECUTABLE_NOT_FOUND' | 'AGENT_PATH_UNSAFE_OR_SYMLINK' | 'AGENT_UNAVAILABLE';

export interface DiscoveredExternalAgent {
  readonly agentId: string;
  readonly displayName: string;
  readonly providerId: string;
  readonly slotId: ExternalAgentSlotRole;
  readonly routeKind: ExternalAgentRouteKind;
  readonly transport: ExternalAgentTransport;
  readonly modelId: string;
  readonly availableModels: readonly string[];
  readonly capabilities: readonly HubModalityCapability[];
  readonly available: boolean;
  readonly billable: false;
  readonly source: 'configured-path' | 'search-path' | 'injected-table' | 'missing';
  readonly executablePath?: string;
  readonly endpointUrl?: string;
  readonly version?: string;
  readonly diagnosticCode?: ExternalAgentDiagnosticCode;
  readonly reason?: string;
}

export interface DiscoverExternalAgentsOptions {
  /** Explicit search directories (never scans process.env.PATH implicitly). */
  readonly searchPaths?: readonly string[];
  /** Explicit configured executable paths keyed by agentId. */
  readonly configuredPaths?: Readonly<Record<string, string | undefined>>;
  /** Optional custom or ACP slot agent definitions appended to built-ins. */
  readonly customAgents?: readonly ExternalAgentDefinition[];
  /** Optional injected discovery table for pure tests/sandboxes. */
  readonly injectedInstalled?: Readonly<Record<string, InjectedExternalAgentEntry | undefined>>;
  /** Optional filesystem probe override; defaults to safe Node lstat probe when in Node. */
  readonly fsProbe?: ExternalAgentFsProbe;
  /** Optional Windows executable extensions (defaults to .exe, .cmd, .bat, .com, .mjs). */
  readonly windowsExtensions?: readonly string[];
  /** Optional secret store used to redact any diagnostic text. */
  readonly secretStore?: SecretStore;
}

export interface ExternalAgentDiscoveryReport {
  readonly discoveredAt: string;
  readonly agents: readonly DiscoveredExternalAgent[];
  readonly availableCount: number;
}

export type ExternalAgentRouteSelection =
  | {
      readonly ok: true;
      readonly agent: DiscoveredExternalAgent;
      readonly routeKind: ExternalAgentRouteKind;
      readonly transport: ExternalAgentTransport;
      readonly billable: false;
      readonly fallbackUsed: false;
    }
  | {
      readonly ok: false;
      readonly code: 'EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK' | 'PAID_FALLBACK_DISALLOWED';
      readonly hubCode: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK';
      readonly requestedAgentId: string;
      readonly fallbackBlocked: true;
      readonly candidatePaidRouteIds: readonly string[];
      readonly diagnosticCode: ExternalAgentDiagnosticCode | 'UNKNOWN_EXTERNAL_AGENT';
      readonly reason: string;
    };

export interface SelectExternalAgentRouteInput {
  readonly discoveredAgents: readonly DiscoveredExternalAgent[];
  readonly requestedAgentId: string;
  /** Optional Hub connections used only to report blocked paid candidates transparently. */
  readonly connections?: readonly HubConnectionDescriptor[];
  /**
   * Silent fallback from an external agent to a paid cloud route is NEVER
   * allowed. Even if set true, external agent selection stays fail-closed unless
   * the caller explicitly routes through Connections Hub with user consent.
   */
  readonly allowPaidFallback?: boolean;
  readonly secretStore?: SecretStore;
}

export interface ExternalAgentLocalInvokeInput {
  readonly agent: DiscoveredExternalAgent;
  readonly args: readonly string[];
  readonly stdinText?: string;
  readonly timeoutMs?: number;
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  readonly secretStore?: SecretStore;
  readonly extraSecrets?: readonly string[];
}

export type ExternalAgentLocalInvokeResult =
  | {
      readonly ok: true;
      readonly exitCode: 0;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'AGENT_NOT_AVAILABLE'
        | 'AGENT_PATH_UNSAFE_OR_SYMLINK'
        | 'AGENT_UNSUPPORTED_EXEC_TARGET'
        | 'AGENT_EXEC_FAILED';
      readonly exitCode?: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly reason: string;
    };

interface NodeFsModule {
  lstatSync(path: string): { isFile(): boolean; isSymbolicLink(): boolean; mode: number };
}

interface NodePathModule {
  resolve(...paths: string[]): string;
}

interface NodeChildProcessModule {
  execFile(
    file: string,
    args: readonly string[],
    options: {
      readonly shell: false;
      readonly timeout: number;
      readonly windowsHide: boolean;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly maxBuffer: number;
    },
    callback: (
      error: (Error & { readonly code?: string | number | undefined }) | null,
      stdout: string,
      stderr: string,
    ) => void,
  ): { stdin?: { end(data?: string): void } | null };
}

const DEFAULT_WINDOWS_EXTS = ['.exe', '.cmd', '.bat', '.com', '.mjs'] as const;
const SAFE_DIRECT_EXEC_WINDOWS_EXTS = new Set(['.exe', '.com']);
const SAFE_NODE_SCRIPT_EXTS = new Set(['.mjs', '.cjs', '.js']);
const SENSITIVE_ENV_KEY_PATTERN =
  /(?:api[_-]?key|secret|token|password|credential|private[_-]?key|auth|cookie)/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function getNodeBuiltin<T>(name: string): T | undefined {
  const proc = (
    globalThis as {
      readonly process?: { readonly getBuiltinModule?: (moduleName: string) => unknown };
    }
  ).process;
  return proc?.getBuiltinModule?.(name) as T | undefined;
}

function getNodeProcessInfo(): {
  readonly platform: 'win32' | 'posix';
  readonly execPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
} {
  const proc = (
    globalThis as {
      readonly process?: {
        readonly platform?: string;
        readonly execPath?: string;
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }
  ).process;
  return {
    platform: proc?.platform === 'win32' ? 'win32' : 'posix',
    ...(proc?.execPath === undefined ? {} : { execPath: proc.execPath }),
    ...(proc?.env === undefined ? {} : { env: proc.env }),
  };
}

/** Explicitly splits an environment PATH value into normalized directory entries. */
export function readEnvSearchPaths(
  env?: Readonly<Record<string, string | undefined>>,
  platform: 'win32' | 'posix' = getNodeProcessInfo().platform,
): readonly string[] {
  const raw = env?.PATH ?? env?.Path;
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  const separator = platform === 'win32' ? ';' : ':';
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !hasControlChars(entry));
}

function createDefaultNodeFsProbe(): ExternalAgentFsProbe | undefined {
  const nodeFs = getNodeBuiltin<NodeFsModule>('node:fs');
  const nodePath = getNodeBuiltin<NodePathModule>('node:path');
  if (nodeFs === undefined || nodePath === undefined) return undefined;
  const platform = getNodeProcessInfo().platform;
  return {
    platform,
    resolve: (...segments) => nodePath.resolve(...segments),
    lstatSync: (candidatePath) => {
      try {
        const stat = nodeFs.lstatSync(candidatePath);
        return {
          isFile: stat.isFile(),
          isSymbolicLink: stat.isSymbolicLink(),
          mode: stat.mode,
        };
      } catch {
        return undefined;
      }
    },
  };
}

function isSafePathInput(candidate: string): boolean {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > 1024 || hasControlChars(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/[\\/]+/);
  return !segments.includes('..');
}

function isExecutableFile(
  candidatePath: string,
  stat: ExternalAgentFsStat,
  platform: 'win32' | 'posix',
  windowsExtensions: readonly string[],
): boolean {
  if (!stat.isFile || stat.isSymbolicLink) return false;
  if (platform === 'posix') {
    return stat.mode === undefined ? true : (stat.mode & 0o111) !== 0;
  }
  const lower = candidatePath.toLowerCase();
  return windowsExtensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

function validateExecutableCandidate(
  candidatePath: string,
  probe: ExternalAgentFsProbe,
  windowsExtensions: readonly string[],
):
  | { readonly ok: true; readonly resolvedPath: string }
  | {
      readonly ok: false;
      readonly reasonCode: 'NOT_FOUND' | 'UNSAFE_OR_SYMLINK';
      readonly reason: string;
    } {
  if (!isSafePathInput(candidatePath)) {
    return {
      ok: false,
      reasonCode: 'UNSAFE_OR_SYMLINK',
      reason: 'Rejected executable path with traversal or control characters.',
    };
  }
  const resolved = probe.resolve(candidatePath.trim());
  const stat = probe.lstatSync(resolved);
  if (stat === undefined) {
    return { ok: false, reasonCode: 'NOT_FOUND', reason: 'Executable path does not exist.' };
  }
  if (stat.isSymbolicLink || !stat.isFile) {
    return {
      ok: false,
      reasonCode: 'UNSAFE_OR_SYMLINK',
      reason: 'Refused symlink or non-regular file for external agent executable.',
    };
  }
  if (!isExecutableFile(resolved, stat, probe.platform, windowsExtensions)) {
    return {
      ok: false,
      reasonCode: 'UNSAFE_OR_SYMLINK',
      reason: 'Target file is not an executable binary or supported agent shim.',
    };
  }
  return { ok: true, resolvedPath: resolved };
}

function candidateFilenames(
  executableName: string,
  platform: 'win32' | 'posix',
  windowsExtensions: readonly string[],
): readonly string[] {
  if (platform === 'posix') return [executableName];
  const lower = executableName.toLowerCase();
  if (windowsExtensions.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return [executableName];
  }
  return windowsExtensions.map((ext) => `${executableName}${ext}`);
}

/**
 * Discovers installed compatible external coding/creative agents (Codex, Claude
 * Code, Cursor, generic ACP/CLI) using explicit search paths, configured paths,
 * or injected fixtures, while rejecting symlinks/traversal and leaking zero secrets.
 */
export function discoverInstalledExternalAgents(
  options: DiscoverExternalAgentsOptions = {},
): ExternalAgentDiscoveryReport {
  const probe = options.fsProbe ?? createDefaultNodeFsProbe();
  const windowsExtensions = options.windowsExtensions ?? DEFAULT_WINDOWS_EXTS;
  const definitions = [...BUILTIN_EXTERNAL_AGENTS, ...(options.customAgents ?? [])];
  const deduped = new Map<string, ExternalAgentDefinition>();
  for (const def of definitions) deduped.set(def.agentId, def);

  const agents: DiscoveredExternalAgent[] = [];

  for (const def of deduped.values()) {
    const injected = options.injectedInstalled?.[def.agentId];
    if (injected !== undefined) {
      if (injected.available) {
        const pathCheck =
          injected.executablePath !== undefined && probe !== undefined
            ? validateExecutableCandidate(injected.executablePath, probe, windowsExtensions)
            : injected.executablePath !== undefined && !isSafePathInput(injected.executablePath)
              ? {
                  ok: false as const,
                  reasonCode: 'UNSAFE_OR_SYMLINK' as const,
                  reason: 'Injected executable path failed safety validation.',
                }
              : undefined;
        if (pathCheck !== undefined && !pathCheck.ok) {
          agents.push(
            Object.freeze({
              agentId: def.agentId,
              displayName: def.displayName,
              providerId: def.providerId,
              slotId: def.defaultSlotId,
              routeKind: def.routeKind,
              transport: def.transport,
              modelId: injected.modelId ?? def.defaultModelId,
              availableModels: def.availableModels,
              capabilities: def.capabilities,
              available: false,
              billable: false,
              source: 'injected-table',
              diagnosticCode: 'AGENT_PATH_UNSAFE_OR_SYMLINK',
              reason: redactDiagnosticText(pathCheck.reason, [], options.secretStore),
            }),
          );
          continue;
        }
        agents.push(
          Object.freeze({
            agentId: def.agentId,
            displayName: def.displayName,
            providerId: def.providerId,
            slotId: def.defaultSlotId,
            routeKind: def.routeKind,
            transport: def.transport,
            modelId: injected.modelId ?? def.defaultModelId,
            availableModels: def.availableModels,
            capabilities: def.capabilities,
            available: true,
            billable: false,
            source: 'injected-table',
            ...(pathCheck !== undefined && pathCheck.ok
              ? { executablePath: pathCheck.resolvedPath }
              : injected.executablePath !== undefined
                ? { executablePath: injected.executablePath }
                : {}),
            ...(injected.endpointUrl !== undefined ? { endpointUrl: injected.endpointUrl } : {}),
            ...(injected.version !== undefined ? { version: injected.version } : {}),
          }),
        );
      } else {
        agents.push(
          Object.freeze({
            agentId: def.agentId,
            displayName: def.displayName,
            providerId: def.providerId,
            slotId: def.defaultSlotId,
            routeKind: def.routeKind,
            transport: def.transport,
            modelId: injected.modelId ?? def.defaultModelId,
            availableModels: def.availableModels,
            capabilities: def.capabilities,
            available: false,
            billable: false,
            source: 'injected-table',
            diagnosticCode: 'AGENT_UNAVAILABLE',
            reason: redactDiagnosticText(
              injected.reason ?? `${def.displayName} is unavailable.`,
              [],
              options.secretStore,
            ),
          }),
        );
      }
      continue;
    }

    const configured = options.configuredPaths?.[def.agentId];
    if (configured !== undefined && probe !== undefined) {
      const verdict = validateExecutableCandidate(configured, probe, windowsExtensions);
      if (verdict.ok) {
        agents.push(
          Object.freeze({
            agentId: def.agentId,
            displayName: def.displayName,
            providerId: def.providerId,
            slotId: def.defaultSlotId,
            routeKind: def.routeKind,
            transport: def.transport,
            modelId: def.defaultModelId,
            availableModels: def.availableModels,
            capabilities: def.capabilities,
            available: true,
            billable: false,
            source: 'configured-path',
            executablePath: verdict.resolvedPath,
          }),
        );
      } else {
        agents.push(
          Object.freeze({
            agentId: def.agentId,
            displayName: def.displayName,
            providerId: def.providerId,
            slotId: def.defaultSlotId,
            routeKind: def.routeKind,
            transport: def.transport,
            modelId: def.defaultModelId,
            availableModels: def.availableModels,
            capabilities: def.capabilities,
            available: false,
            billable: false,
            source: 'configured-path',
            diagnosticCode:
              verdict.reasonCode === 'UNSAFE_OR_SYMLINK'
                ? 'AGENT_PATH_UNSAFE_OR_SYMLINK'
                : 'AGENT_EXECUTABLE_NOT_FOUND',
            reason: redactDiagnosticText(verdict.reason, [], options.secretStore),
          }),
        );
      }
      continue;
    }

    let discoveredFromSearch: DiscoveredExternalAgent | undefined;
    let unsafeDiagnostic: string | undefined;

    if (probe !== undefined && options.searchPaths !== undefined) {
      for (const dir of options.searchPaths) {
        if (!isSafePathInput(dir)) continue;
        for (const baseName of def.executableNames) {
          for (const filename of candidateFilenames(baseName, probe.platform, windowsExtensions)) {
            const candidate = probe.resolve(dir, filename);
            const verdict = validateExecutableCandidate(candidate, probe, windowsExtensions);
            if (verdict.ok) {
              discoveredFromSearch = Object.freeze({
                agentId: def.agentId,
                displayName: def.displayName,
                providerId: def.providerId,
                slotId: def.defaultSlotId,
                routeKind: def.routeKind,
                transport: def.transport,
                modelId: def.defaultModelId,
                availableModels: def.availableModels,
                capabilities: def.capabilities,
                available: true,
                billable: false,
                source: 'search-path',
                executablePath: verdict.resolvedPath,
              });
              break;
            }
            if (verdict.reasonCode === 'UNSAFE_OR_SYMLINK' && unsafeDiagnostic === undefined) {
              unsafeDiagnostic = verdict.reason;
            }
          }
          if (discoveredFromSearch !== undefined) break;
        }
        if (discoveredFromSearch !== undefined) break;
      }
    }

    if (discoveredFromSearch !== undefined) {
      agents.push(discoveredFromSearch);
    } else {
      agents.push(
        Object.freeze({
          agentId: def.agentId,
          displayName: def.displayName,
          providerId: def.providerId,
          slotId: def.defaultSlotId,
          routeKind: def.routeKind,
          transport: def.transport,
          modelId: def.defaultModelId,
          availableModels: def.availableModels,
          capabilities: def.capabilities,
          available: false,
          billable: false,
          source: 'missing',
          diagnosticCode:
            unsafeDiagnostic !== undefined
              ? 'AGENT_PATH_UNSAFE_OR_SYMLINK'
              : 'AGENT_EXECUTABLE_NOT_FOUND',
          reason: redactDiagnosticText(
            unsafeDiagnostic ??
              `${def.displayName} executable (${def.executableNames.join(' / ')}) was not found in configured paths.`,
            [],
            options.secretStore,
          ),
        }),
      );
    }
  }

  return Object.freeze({
    discoveredAt: new Date().toISOString(),
    agents: Object.freeze(agents),
    availableCount: agents.filter((agent) => agent.available).length,
  });
}

/**
 * Selects an installed external agent route. When the requested agent is missing
 * or unavailable, ALWAYS fails closed with `EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK`
 * and never triggers a silent fallback to a paid API route.
 */
export function selectExternalAgentRoute(
  input: SelectExternalAgentRouteInput,
): ExternalAgentRouteSelection {
  const candidatePaidRouteIds = (input.connections ?? [])
    .filter((conn) => conn.billable && conn.authState === 'connected')
    .map((conn) => conn.id);

  const target = input.discoveredAgents.find((agent) => agent.agentId === input.requestedAgentId);
  if (target === undefined) {
    return Object.freeze({
      ok: false,
      code: 'EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK',
      hubCode: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      requestedAgentId: input.requestedAgentId,
      fallbackBlocked: true,
      candidatePaidRouteIds: Object.freeze(candidatePaidRouteIds),
      diagnosticCode: 'UNKNOWN_EXTERNAL_AGENT',
      reason: redactDiagnosticText(
        `External agent '${input.requestedAgentId}' is unknown; silent fallback to paid API routes is blocked.`,
        [],
        input.secretStore,
      ),
    });
  }

  if (!target.available) {
    return Object.freeze({
      ok: false,
      code: 'EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK',
      hubCode: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      requestedAgentId: target.agentId,
      fallbackBlocked: true,
      candidatePaidRouteIds: Object.freeze(candidatePaidRouteIds),
      diagnosticCode: target.diagnosticCode ?? 'AGENT_UNAVAILABLE',
      reason: redactDiagnosticText(
        `${target.displayName} is unavailable (${target.reason ?? 'not installed'}). Silent fallback to paid API routes is blocked.`,
        [],
        input.secretStore,
      ),
    });
  }

  return Object.freeze({
    ok: true,
    agent: target,
    routeKind: target.routeKind,
    transport: target.transport,
    billable: false,
    fallbackUsed: false,
  });
}

/** Converts a discovered external agent into a Connections Hub descriptor (`cli-session` / `local-loopback`). */
export function toExternalAgentHubConnection(
  agent: DiscoveredExternalAgent,
  modelId: string = agent.modelId,
): HubConnectionDescriptor {
  const category = agent.routeKind === 'local-loopback' ? 'local-endpoint' : 'subscription-oauth';
  const baseUrl =
    agent.routeKind === 'local-loopback'
      ? (agent.endpointUrl ?? 'http://127.0.0.1:4317')
      : `local://${agent.providerId}`;
  return createConnectionDescriptor({
    id: `ext-${agent.agentId}`,
    category,
    routeKind: agent.routeKind,
    providerId: agent.providerId,
    displayName: agent.displayName,
    baseUrl,
    modelId,
    availableModels: agent.availableModels,
    authState: agent.available ? 'connected' : 'unavailable',
    ...(agent.available
      ? {}
      : {
          failureReason: {
            code: 'UNAVAILABLE',
            message: agent.reason ?? `${agent.displayName} is not installed.`,
            retryable: false,
          },
        }),
    advertisedCapabilities: agent.capabilities,
  });
}

/**
 * Safely executes a verified local external agent binary/script with `shell: false`,
 * non-symlink lstat re-verification, secret-scrubbed environment & args, and redacted logs.
 */
export async function invokeExternalAgentLocal(
  input: ExternalAgentLocalInvokeInput,
): Promise<ExternalAgentLocalInvokeResult> {
  if (!input.agent.available || input.agent.executablePath === undefined) {
    return Object.freeze({
      ok: false,
      code: 'AGENT_NOT_AVAILABLE',
      stdout: '',
      stderr: '',
      reason: redactDiagnosticText(
        `${input.agent.displayName} has no verified executable path.`,
        input.extraSecrets,
        input.secretStore,
      ),
    });
  }

  const probe = createDefaultNodeFsProbe();
  const childProcess = getNodeBuiltin<NodeChildProcessModule>('node:child_process');
  if (probe === undefined || childProcess === undefined) {
    return Object.freeze({
      ok: false,
      code: 'AGENT_UNSUPPORTED_EXEC_TARGET',
      stdout: '',
      stderr: '',
      reason: 'Local external-agent execution requires a Node host runtime.',
    });
  }

  const check = validateExecutableCandidate(
    input.agent.executablePath,
    probe,
    DEFAULT_WINDOWS_EXTS,
  );
  if (!check.ok) {
    return Object.freeze({
      ok: false,
      code: 'AGENT_PATH_UNSAFE_OR_SYMLINK',
      stdout: '',
      stderr: '',
      reason: redactDiagnosticText(check.reason, input.extraSecrets, input.secretStore),
    });
  }

  for (const arg of input.args) {
    if (typeof arg !== 'string' || hasControlChars(arg)) {
      return Object.freeze({
        ok: false,
        code: 'AGENT_EXEC_FAILED',
        stdout: '',
        stderr: '',
        reason: 'Refused external agent argument containing control characters.',
      });
    }
  }
  const argLeaks = findLeakedCredentials(input.args, input.secretStore, input.extraSecrets);
  if (argLeaks.length > 0) {
    return Object.freeze({
      ok: false,
      code: 'AGENT_EXEC_FAILED',
      stdout: '',
      stderr: '',
      reason: 'Refused to pass credential material in external agent arguments.',
    });
  }

  const lower = check.resolvedPath.toLowerCase();
  const nodeInfo = getNodeProcessInfo();
  const isNodeScript = [...SAFE_NODE_SCRIPT_EXTS].some((ext) => lower.endsWith(ext));
  let execTarget = check.resolvedPath;
  let execArgs = [...input.args];

  if (isNodeScript) {
    if (nodeInfo.execPath === undefined) {
      return Object.freeze({
        ok: false,
        code: 'AGENT_UNSUPPORTED_EXEC_TARGET',
        stdout: '',
        stderr: '',
        reason: 'Node executable path is unavailable for script target.',
      });
    }
    execTarget = nodeInfo.execPath;
    execArgs = [check.resolvedPath, ...input.args];
  } else if (
    nodeInfo.platform === 'win32' &&
    ![...SAFE_DIRECT_EXEC_WINDOWS_EXTS].some((ext) => lower.endsWith(ext))
  ) {
    return Object.freeze({
      ok: false,
      code: 'AGENT_UNSUPPORTED_EXEC_TARGET',
      stdout: '',
      stderr: '',
      reason:
        'Refused batch/shell wrapper target on Windows to preserve shell:false isolation; use .exe or .mjs.',
    });
  }

  const sanitizedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(nodeInfo.env ?? {})) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    if (findLeakedCredentials(value, input.secretStore, input.extraSecrets).length > 0) continue;
    sanitizedEnv[key] = value;
  }
  for (const [key, value] of Object.entries(input.envOverrides ?? {})) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    if (findLeakedCredentials(value, input.secretStore, input.extraSecrets).length > 0) continue;
    sanitizedEnv[key] = value;
  }

  // Scrub arguments once more before reporting or spawning.
  const scrubbedPreview = scrubProcessArgs(execArgs, input.secretStore, input.extraSecrets);
  void scrubbedPreview;

  return new Promise<ExternalAgentLocalInvokeResult>((resolve) => {
    const child = childProcess.execFile(
      execTarget,
      execArgs,
      {
        shell: false,
        timeout: input.timeoutMs ?? 15_000,
        windowsHide: true,
        env: sanitizedEnv,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const safeStdout = redactDiagnosticText(
          stdout ?? '',
          input.extraSecrets,
          input.secretStore,
        );
        const safeStderr = redactDiagnosticText(
          stderr ?? '',
          input.extraSecrets,
          input.secretStore,
        );
        if (error === null) {
          resolve(
            Object.freeze({
              ok: true,
              exitCode: 0,
              stdout: safeStdout,
              stderr: safeStderr,
            }),
          );
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : undefined;
        resolve(
          Object.freeze({
            ok: false,
            code: 'AGENT_EXEC_FAILED',
            ...(exitCode === undefined ? {} : { exitCode }),
            stdout: safeStdout,
            stderr: safeStderr,
            reason: redactDiagnosticText(error.message, input.extraSecrets, input.secretStore),
          }),
        );
      },
    );
    if (input.stdinText !== undefined) {
      child.stdin?.end(input.stdinText);
    }
  });
}
