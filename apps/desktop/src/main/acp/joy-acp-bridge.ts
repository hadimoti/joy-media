import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { AcpAgentId, JoyAgentErrorCode } from '@joy-media/joy-agent-engine';
import {
  JOY_CODE_STREAM_VERSION,
  parseJoyCodeStreamEvent,
  type JoyCodeStreamEvent,
  type JoyCodeStreamIdentity,
} from '@joy-media/joy-agent-engine/desktop-stream';
import type {
  AcpCancelRequest,
  AcpInstalledAgentInfo,
  AcpPermissionResolutionRequest,
  AcpPointedContextRef,
  AcpSessionPromptRequest,
  AcpSteerRequest,
} from '../../ipc.js';
import type {
  JoyLiveMcpBridge,
  LiveEditorStagedProposal,
  LiveProposalApprovalVerdict,
} from './joy-live-mcp-bridge.js';
import {
  AgentSession,
  isAgentId,
  listAgents as discoverVendorAgents,
  openAgentSignIn,
  readClaudeProxyConfig,
  stopTree,
  tryResolveAdapterScript,
  type AcpConfigOption,
  type AcpSpawnOverride,
  type ExternalAcpAgentId,
} from './vendor/openfilm/agents.js';
import { CliStreamSession, isCliStreamAgentId } from './cli-stream-adapter.js';

export interface JoyAcpPlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'failed';
}

export interface AcpToolCallRecord {
  readonly callId: string;
  readonly title: string;
  readonly kind: string;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly input?: unknown;
  readonly output?: unknown;
  readonly locations?: readonly unknown[] | undefined;
}

export type AcpBridgeUiEvent =
  | {
      readonly kind: 'update_plan_steps';
      readonly conversationId: string;
      readonly requestId: string;
      readonly steps: readonly JoyAcpPlanStep[];
    }
  | {
      readonly kind: 'tool-call';
      readonly conversationId: string;
      readonly requestId: string;
      readonly toolCall: AcpToolCallRecord;
    }
  | {
      readonly kind: 'tool-call-update';
      readonly conversationId: string;
      readonly requestId: string;
      readonly toolCall: AcpToolCallRecord;
    }
  | {
      readonly kind: 'permission-request';
      readonly conversationId: string;
      readonly requestId: string;
      readonly permissionId: string;
      readonly callId: string;
      readonly title: string;
      readonly toolKind: string;
      readonly options: ReadonlyArray<{
        readonly optionId: string;
        readonly name: string;
        readonly kind: string;
      }>;
    }
  | {
      readonly kind: 'protected-file-rejected';
      readonly conversationId: string;
      readonly requestId: string;
      readonly target: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'session-info';
      readonly conversationId: string;
      readonly agentId: AcpAgentId;
      readonly sessionId: string;
      readonly steering: boolean;
      readonly configOptions: readonly AcpConfigOption[] | null;
    }
  | {
      readonly kind: 'live-project-head-updated';
      readonly projectId: string;
      readonly revision: string;
    };

export interface AcpPromptStreamSink {
  readonly identity?: Partial<JoyCodeStreamIdentity> | undefined;
  readonly publishStreamEvent: (event: JoyCodeStreamEvent) => void;
  readonly publishUiEvent?: ((event: AcpBridgeUiEvent) => void) | undefined;
}

export interface JoyAcpBridgeOptions {
  readonly cwd: () => string;
  readonly liveMcpBridge?: (() => JoyLiveMcpBridge | undefined) | undefined;
  readonly systemGuidance?: string | undefined;
  readonly appHomes?: readonly string[] | undefined;
  readonly projectDirs?: (() => readonly string[]) | undefined;
  /** Optional custom launcher factory (primarily for tests or custom stdio ACP adapters). */
  readonly resolveSpawnOverride?:
    ((agentId: ExternalAcpAgentId) => AcpSpawnOverride | undefined) | undefined;
  readonly listAgentsOptions?:
    | {
        readonly pathDirs?: readonly string[] | undefined;
        readonly home?: string | undefined;
        readonly checkAuth?: boolean | undefined;
      }
    | undefined;
}

export interface JoyAcpBridge {
  listAgents(): Promise<readonly AcpInstalledAgentInfo[]>;
  signIn(agentId: AcpAgentId): Promise<{ readonly ok: boolean; readonly error?: string }>;
  prompt(
    request: AcpSessionPromptRequest,
    sink: AcpPromptStreamSink,
  ): Promise<{ readonly accepted: boolean; readonly stopReason?: string; readonly error?: string }>;
  steer(request: AcpSteerRequest): Promise<{ readonly steered: boolean }>;
  cancel(request: AcpCancelRequest): Promise<void>;
  resolvePermission(request: AcpPermissionResolutionRequest): Promise<void>;
  requestLiveProposalApproval(
    proposal: LiveEditorStagedProposal,
    signal: AbortSignal,
  ): Promise<LiveProposalApprovalVerdict>;
  dispose(): void;
}

const DEFAULT_SYSTEM_GUIDANCE =
  'You are assisting inside JOY Media Desktop. Never edit .joyproj or .sqlite* files directly on disk; use the joy-media-live MCP tools (joy_project_inspect, joy_edit, joy_undo, joy_scene_write_html, joy_scene_inspect_frame) so edits stay transactional and undoable. Long renders or frame captures must either finish synchronously within the turn or be spawned fully detached with redirected stdio so they survive turn boundaries.';

const MAX_STREAM_PART_UTF8_BYTES = 8000;

function sanitizeStreamId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
  if (cleaned.length > 0 && /^[A-Za-z0-9]/.test(cleaned)) return cleaned;
  return `${fallback}-${cleaned}`.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
}

function sanitizeStreamCallId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

function splitUtf8Chunks(text: string, maxBytes = MAX_STREAM_PART_UTF8_BYTES): string[] {
  if (text.length === 0) return [];
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + Math.floor(maxBytes / 2));
    while (end < text.length && encoder.encode(text.slice(start, end + 1)).length <= maxBytes) {
      end += 1;
    }
    if (end === start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Maps ACP `plan` notification entries (`{ content, status, priority }`) onto JOY Media's
 * `update_plan_steps` `JoyAgentPlanStep[]` contract (`pending | in_progress | done | failed`).
 */
export function mapAcpPlanToJoySteps(entries: unknown): JoyAcpPlanStep[] {
  if (!Array.isArray(entries)) return [];
  const steps: JoyAcpPlanStep[] = [];
  for (let i = 0; i < entries.length && steps.length < 12; i += 1) {
    const raw = entries[i] as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const rawTitle =
      typeof raw['content'] === 'string'
        ? raw['content']
        : typeof raw['title'] === 'string'
          ? raw['title']
          : '';
    const title = rawTitle.trim().slice(0, 90);
    if (title.length === 0) continue;
    const rawStatus = String(raw['status'] ?? 'pending').toLowerCase();
    const status: JoyAcpPlanStep['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'done'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : 'pending';
    const id =
      typeof raw['id'] === 'string' && raw['id'].trim().length > 0
        ? raw['id'].trim().slice(0, 64)
        : `plan-step-${steps.length + 1}`;
    steps.push({ id, title, status });
  }
  return steps;
}

function buildPointedRefBlocks(
  refs: readonly AcpPointedContextRef[] | undefined,
  supportsImages: boolean,
): Record<string, unknown>[] {
  if (!refs || refs.length === 0) return [];
  const summaryLines = refs.map((ref) => {
    const { cropThumbDataUrl: _omit, ...safeMeta } = ref as Record<string, unknown>;
    return `[${ref.ordinal}] ${ref.label} — ${JSON.stringify(safeMeta)}`;
  });
  const blocks: Record<string, unknown>[] = [
    {
      type: 'text',
      text: `<pointed_context>\n${summaryLines.join('\n')}\n</pointed_context>`,
    },
  ];
  if (supportsImages) {
    for (const ref of refs) {
      if (ref.kind === 'monitor-box' && typeof ref.cropThumbDataUrl === 'string') {
        const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(
          ref.cropThumbDataUrl.trim(),
        );
        if (match && match[1] && match[2]) {
          blocks.push({
            type: 'image',
            mimeType: match[1],
            data: match[2],
          });
        }
      }
    }
  }
  return blocks;
}

function mapErrorCode(err: unknown): JoyAgentErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'sign-in') return 'JOY_AGENT_AUTH_FAILED';
  if (code === 'agent-stalled') return 'JOY_AGENT_IDLE_TIMEOUT';
  if (code === 'empty-turn') return 'JOY_AGENT_EMPTY_ANSWER';
  return 'JOY_AGENT_PROVIDER_INCOMPATIBLE';
}

const DEFAULT_QWEN_CLI_MODELS: ReadonlyArray<{ readonly value: string; readonly name: string }> = [
  { value: 'qwen4-max', name: 'Qwen4-Max' },
  { value: 'qwen3.8-max', name: 'Qwen3.8-Max' },
  { value: 'qwen3.8-flash', name: 'Qwen3.8-Flash' },
];

/**
 * Parses `qwen --list-models` output lines such as:
 * `Qwen4-Max (qwen-subscription/qwen4-max)` -> `{ value: 'qwen4-max', name: 'Qwen4-Max' }`.
 */
export function parseQwenListModelsOutput(
  raw: string,
): Array<{ readonly value: string; readonly name: string }> {
  const seen = new Set<string>();
  const models: Array<{ readonly value: string; readonly name: string }> = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || /^model\b/iu.test(line) || line.startsWith('-')) continue;
    const parenMatch = /^(.+?)\s*\(([^()]+)\)\s*$/u.exec(line);
    let name: string;
    let value: string;
    if (parenMatch && parenMatch[1] && parenMatch[2]) {
      name = parenMatch[1].trim();
      value = parenMatch[2].trim().replace(/^qwen-subscription\//iu, '');
    } else if (/^[A-Za-z0-9_.:/@~+-]+$/u.test(line)) {
      value = line.replace(/^qwen-subscription\//iu, '');
      name = value;
    } else {
      continue;
    }
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    models.push({ value, name: name || value });
  }
  return models;
}

function discoverQwenCliModels(
  cliPath: string,
): Promise<Array<{ readonly value: string; readonly name: string }>> {
  return new Promise((resolveModels) => {
    let execCmd = cliPath;
    let execArgs: string[] = ['--list-models'];
    let execEnv: NodeJS.ProcessEnv = process.env;
    if (process.platform === 'win32' && /\.cmd$/iu.test(cliPath)) {
      try {
        const shim = readFileSync(cliPath, 'utf8');
        const m = /"%~?dp0%?\\([^"\r\n]+\.(?:c|m)?js)"/iu.exec(shim);
        const jsPath = m?.[1] ? resolve(dirname(cliPath), m[1]) : null;
        if (jsPath && existsSync(jsPath)) {
          execCmd = process.execPath;
          execArgs = [jsPath, '--list-models'];
          if (process.versions['electron']) {
            execEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
          }
        } else {
          execCmd = process.env['ComSpec'] || 'cmd.exe';
          execArgs = ['/d', '/s', '/c', `"${cliPath}" --list-models`];
        }
      } catch {
        execCmd = process.env['ComSpec'] || 'cmd.exe';
        execArgs = ['/d', '/s', '/c', `"${cliPath}" --list-models`];
      }
    }
    execFile(
      execCmd,
      execArgs,
      {
        timeout: 3500,
        windowsHide: true,
        env: execEnv,
        windowsVerbatimArguments:
          process.platform === 'win32' && /cmd\.exe$/iu.test(execCmd) && execArgs[2] === '/c',
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolveModels([...DEFAULT_QWEN_CLI_MODELS]);
          return;
        }
        const parsed = parseQwenListModelsOutput(stdout);
        resolveModels(parsed.length > 0 ? parsed : [...DEFAULT_QWEN_CLI_MODELS]);
      },
    );
  });
}

interface PendingPermissionEntry {
  readonly permissionId: string;
  readonly conversationId: string;
  readonly options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>;
  readonly resolve: (optionId: string | null) => void;
}

interface ConversationSessionEntry {
  readonly conversationId: string;
  readonly agentId: ExternalAcpAgentId;
  readonly session: AgentSession | CliStreamSession;
  readonly toolCalls: Map<string, AcpToolCallRecord>;
  activeSink: AcpPromptStreamSink | null;
  activeIdentity: JoyCodeStreamIdentity | null;
  activeRequestId: string | null;
  seq: number;
  inFlight: boolean;
  cancelled: boolean;
}

/**
 * Main-process bridge connecting vendored OpenFilm `AgentSession` (ACP stdio processes) to JOY
 * Media's `joy-desktop-agent-stream-v1-event` contract, `update_plan_steps`, permission cards, and
 * `JoyLiveMcpBridge`.
 */
export function createJoyAcpBridge(options: JoyAcpBridgeOptions): JoyAcpBridge {
  const conversations = new Map<string, ConversationSessionEntry>();
  const pendingPermissions = new Map<string, PendingPermissionEntry>();

  const emitStream = (entry: ConversationSessionEntry, payload: Record<string, unknown>): void => {
    if (!entry.activeSink || !entry.activeIdentity) return;
    const event = parseJoyCodeStreamEvent({
      ...entry.activeIdentity,
      version: JOY_CODE_STREAM_VERSION,
      seq: entry.seq++,
      ...payload,
    });
    entry.activeSink.publishStreamEvent(event);
  };

  const emitUi = (entry: ConversationSessionEntry, event: AcpBridgeUiEvent): void => {
    entry.activeSink?.publishUiEvent?.(event);
  };

  const handleSessionUpdate = (
    entry: ConversationSessionEntry,
    update: Record<string, unknown>,
  ): void => {
    const kind = String(update['sessionUpdate'] ?? '');
    const requestId = entry.activeRequestId ?? 'acp-req';

    if (kind === 'agent_message_chunk') {
      const content = update['content'] as Record<string, unknown> | undefined;
      if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
        for (const chunk of splitUtf8Chunks(content['text'])) {
          emitStream(entry, {
            type: 'part',
            partId: 'text',
            kind: 'text',
            text: chunk,
          });
        }
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const content = update['content'] as Record<string, unknown> | undefined;
      if (content?.['type'] === 'text' && typeof content['text'] === 'string') {
        for (const chunk of splitUtf8Chunks(content['text'])) {
          emitStream(entry, {
            type: 'part',
            partId: 'thought',
            kind: 'summary',
            text: chunk,
          });
        }
      }
      return;
    }

    if (kind === 'tool_call') {
      const rawCallId = String(update['toolCallId'] ?? `tc-${randomUUID().slice(0, 8)}`);
      const title = String(update['title'] ?? 'tool');
      const toolKind = String(update['kind'] ?? 'other');
      const statusRaw = String(update['status'] ?? 'in_progress').toLowerCase();
      const status: AcpToolCallRecord['status'] =
        statusRaw === 'completed'
          ? 'completed'
          : statusRaw === 'failed'
            ? 'failed'
            : statusRaw === 'pending'
              ? 'pending'
              : 'in_progress';
      const record: AcpToolCallRecord = {
        callId: rawCallId,
        title,
        kind: toolKind,
        status,
        ...(update['rawInput'] !== undefined ? { input: update['rawInput'] } : {}),
        ...(update['rawOutput'] !== undefined ? { output: update['rawOutput'] } : {}),
        ...(Array.isArray(update['locations']) ? { locations: update['locations'] } : {}),
      };
      entry.toolCalls.set(rawCallId, record);
      emitStream(entry, {
        type: 'tool-ready',
        callId: sanitizeStreamCallId(rawCallId, 'acp-tool'),
        toolId: sanitizeStreamId(title, 'acp-tool'),
      });
      emitUi(entry, {
        kind: 'tool-call',
        conversationId: entry.conversationId,
        requestId,
        toolCall: record,
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const rawCallId = String(update['toolCallId'] ?? '');
      if (!rawCallId) return;
      const existing = entry.toolCalls.get(rawCallId);
      const statusRaw = String(update['status'] ?? existing?.status ?? 'in_progress').toLowerCase();
      const status: AcpToolCallRecord['status'] =
        statusRaw === 'completed'
          ? 'completed'
          : statusRaw === 'failed'
            ? 'failed'
            : statusRaw === 'pending'
              ? 'pending'
              : 'in_progress';
      const updated: AcpToolCallRecord = {
        callId: rawCallId,
        title: typeof update['title'] === 'string' ? update['title'] : (existing?.title ?? 'tool'),
        kind: typeof update['kind'] === 'string' ? update['kind'] : (existing?.kind ?? 'other'),
        status,
        ...(update['rawInput'] !== undefined
          ? { input: update['rawInput'] }
          : existing?.input !== undefined
            ? { input: existing.input }
            : {}),
        ...(update['rawOutput'] !== undefined
          ? { output: update['rawOutput'] }
          : update['content'] !== undefined
            ? { output: update['content'] }
            : existing?.output !== undefined
              ? { output: existing.output }
              : {}),
        ...(Array.isArray(update['locations'])
          ? { locations: update['locations'] }
          : existing?.locations !== undefined
            ? { locations: existing.locations }
            : {}),
      };
      entry.toolCalls.set(rawCallId, updated);
      emitUi(entry, {
        kind: 'tool-call-update',
        conversationId: entry.conversationId,
        requestId,
        toolCall: updated,
      });
      return;
    }

    if (kind === 'plan') {
      const steps = mapAcpPlanToJoySteps(update['entries']);
      if (steps.length > 0) {
        emitStream(entry, {
          type: 'tool-ready',
          callId: sanitizeStreamCallId(`plan-${entry.seq}`, 'plan'),
          toolId: 'update_plan_steps',
        });
        emitUi(entry, {
          kind: 'update_plan_steps',
          conversationId: entry.conversationId,
          requestId,
          steps,
        });
      }
      return;
    }

    if (kind === 'notice') {
      const title = typeof update['title'] === 'string' ? update['title'] : '';
      const description = typeof update['description'] === 'string' ? update['description'] : '';
      const text = [title, description].filter(Boolean).join(': ');
      if (text) {
        for (const chunk of splitUtf8Chunks(text)) {
          emitStream(entry, {
            type: 'part',
            partId: 'notice',
            kind: 'summary',
            text: chunk,
          });
        }
      }
    }
  };

  const ensureSession = async (
    conversationId: string,
    agentId: ExternalAcpAgentId,
  ): Promise<ConversationSessionEntry> => {
    const existing = conversations.get(conversationId);
    if (
      existing &&
      existing.agentId === agentId &&
      !existing.session.exited &&
      existing.session.sessionId
    ) {
      return existing;
    }
    if (existing) {
      existing.session.close({ now: true });
      conversations.delete(conversationId);
    }

    const liveMcp = options.liveMcpBridge?.();
    const mcpServers = liveMcp ? [liveMcp.getMcpServerDescriptor()] : [];
    const spawnOverride = options.resolveSpawnOverride?.(agentId);

    const useBuiltInCliStream =
      spawnOverride === undefined &&
      isCliStreamAgentId(agentId) &&
      (agentId === 'qwen' ||
        (agentId === 'claude' &&
          tryResolveAdapterScript('@agentclientprotocol/claude-agent-acp') === null) ||
        (agentId === 'codex' &&
          tryResolveAdapterScript('@agentclientprotocol/codex-acp') === null));

    let entryRef: ConversationSessionEntry | null = null;
    const session: AgentSession | CliStreamSession = useBuiltInCliStream
      ? new CliStreamSession({
          agent: agentId,
          cwd: options.cwd(),
          mcpServers,
          systemGuidance: options.systemGuidance ?? DEFAULT_SYSTEM_GUIDANCE,
          ...(options.appHomes ? { appHomes: options.appHomes } : {}),
          ...(options.projectDirs ? { projectDirs: options.projectDirs() } : {}),
          onUpdate: (update) => {
            if (entryRef) handleSessionUpdate(entryRef, update);
          },
        })
      : new AgentSession({
          agent: agentId,
          cwd: options.cwd(),
          mcpServers,
          systemGuidance: options.systemGuidance ?? DEFAULT_SYSTEM_GUIDANCE,
          ...(options.appHomes ? { appHomes: options.appHomes } : {}),
          ...(options.projectDirs ? { projectDirs: options.projectDirs() } : {}),
          ...(spawnOverride ? { spawnOverride } : {}),
          onUpdate: (update) => {
            if (entryRef) handleSessionUpdate(entryRef, update);
          },
          onProtectedFileRejected: ({ target, reason }) => {
            if (!entryRef) return;
            emitStream(entryRef, {
              type: 'part',
              partId: 'guard',
              kind: 'summary',
              text: reason.slice(0, MAX_STREAM_PART_UTF8_BYTES),
            });
            emitUi(entryRef, {
              kind: 'protected-file-rejected',
              conversationId,
              requestId: entryRef.activeRequestId ?? 'acp-req',
              target,
              reason,
            });
          },
          onPermission: async (params) => {
            if (!entryRef) return null;
            const rawOptions = Array.isArray(params['options'])
              ? (params['options'] as Array<Record<string, unknown>>).map((o) => ({
                  optionId: String(o['optionId'] ?? ''),
                  name: String(o['name'] ?? o['optionId'] ?? 'Option'),
                  kind: String(o['kind'] ?? 'allow_once'),
                }))
              : [];
            const toolCall = (params['toolCall'] as Record<string, unknown> | undefined) ?? {};
            const callId = sanitizeStreamCallId(
              String(toolCall['toolCallId'] ?? `perm-${randomUUID().slice(0, 8)}`),
              'perm',
            );
            const permissionId = sanitizeStreamId(`perm-${randomUUID().slice(0, 12)}`, 'perm');
            return new Promise<string | null>((resolvePerm) => {
              pendingPermissions.set(permissionId, {
                permissionId,
                conversationId,
                options: rawOptions.map((o) => ({ optionId: o.optionId, kind: o.kind })),
                resolve: resolvePerm,
              });
              emitStream(entryRef!, {
                type: 'approval',
                callId,
                approvalId: permissionId,
              });
              emitUi(entryRef!, {
                kind: 'permission-request',
                conversationId,
                requestId: entryRef!.activeRequestId ?? 'acp-req',
                permissionId,
                callId,
                title: String(toolCall['title'] ?? 'Tool permission request'),
                toolKind: String(toolCall['kind'] ?? 'other'),
                options: rawOptions,
              });
            });
          },
          onExit: () => {
            for (const [permId, perm] of pendingPermissions) {
              if (perm.conversationId === conversationId) {
                pendingPermissions.delete(permId);
                perm.resolve(null);
              }
            }
          },
        });

    entryRef = {
      conversationId,
      agentId,
      session,
      toolCalls: new Map(),
      activeSink: null,
      activeIdentity: null,
      activeRequestId: null,
      seq: 0,
      inFlight: false,
      cancelled: false,
    };

    const info = await session.start();
    conversations.set(conversationId, entryRef);
    emitUi(entryRef, {
      kind: 'session-info',
      conversationId,
      agentId,
      sessionId: info.sessionId,
      steering: info.steering,
      configOptions: info.configOptions,
    });
    return entryRef;
  };

  return {
    async listAgents(): Promise<readonly AcpInstalledAgentInfo[]> {
      const discovered = await discoverVendorAgents({
        ...(options.listAgentsOptions?.pathDirs
          ? { pathDirs: options.listAgentsOptions.pathDirs }
          : {}),
        ...(options.listAgentsOptions?.home ? { home: options.listAgentsOptions.home } : {}),
        checkAuth: options.listAgentsOptions?.checkAuth ?? true,
      });
      const claudeProxy = readClaudeProxyConfig(options.listAgentsOptions?.home);
      const discoveredQwenEntry = discovered.find((a) => a.id === 'qwen' && a.cli !== null);
      const discoveredQwenModels =
        discoveredQwenEntry?.cli?.path
          ? await discoverQwenCliModels(discoveredQwenEntry.cli.path)
          : [...DEFAULT_QWEN_CLI_MODELS];
      return discovered.map((agent) => {
        const extraConfigOptions: Array<
          NonNullable<AcpInstalledAgentInfo['configOptions']>[number]
        > = [];
        if (agent.id === 'claude' && claudeProxy.models.length > 0) {
          extraConfigOptions.push({
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: claudeProxy.model ?? claudeProxy.models[0]!.value,
            options: claudeProxy.models.map((m) => ({ value: m.value, name: m.name })),
          });
        } else if (agent.id === 'claude' && agent.cli !== null && agent.signedIn === true) {
          extraConfigOptions.push({
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'sonnet',
            options: [
              { value: 'sonnet', name: 'Claude Sonnet' },
              { value: 'opus', name: 'Claude Opus' },
              { value: 'haiku', name: 'Claude Haiku' },
            ],
          });
        } else if (agent.id === 'qwen' && agent.cli !== null) {
          const qwenModels: Array<{ readonly value: string; readonly name: string }> = [
            ...discoveredQwenModels,
          ];
          const configuredShort = agent.defaultModel?.replace(/^qwen-subscription\//i, '').trim();
          const matchedDefault = qwenModels.find(
            (m) => m.value.toLowerCase() === (configuredShort ?? '').toLowerCase(),
          );
          if (configuredShort && !matchedDefault) {
            qwenModels.unshift({ value: configuredShort, name: configuredShort });
          }
          extraConfigOptions.push({
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: matchedDefault?.value ?? qwenModels[0]?.value ?? 'qwen4-max',
            options: qwenModels,
          });
        } else if (agent.models && agent.models.length > 0) {
          const currentValue =
            agent.defaultModel && agent.models.some((m) => m.value === agent.defaultModel)
              ? agent.defaultModel
              : agent.models[0]!.value;
          extraConfigOptions.push({
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue,
            options: agent.models.map((m) => ({ value: m.value, name: m.name })),
          });
        }
        return {
          id: agent.id as AcpAgentId,
          name: agent.label,
          summary: agent.summary,
          installed: agent.cli !== null,
          authReady: agent.signedIn === true,
          ...(agent.account?.plan
            ? {
                authLabel: agent.account.org
                  ? `${agent.account.plan} (${agent.account.org})`
                  : agent.account.plan,
              }
            : agent.account?.email
              ? { authLabel: agent.account.email }
              : agent.account?.method
                ? { authLabel: agent.account.method }
                : {}),
          ...(extraConfigOptions.length > 0 ? { configOptions: extraConfigOptions } : {}),
          ...(agent.install !== null ? { installUrl: agent.install } : {}),
        };
      });
    },

    async signIn(agentId: AcpAgentId): Promise<{ readonly ok: boolean; readonly error?: string }> {
      if (!isAgentId(agentId)) {
        return { ok: false, error: `Unsupported ACP agent "${String(agentId)}".` };
      }
      return openAgentSignIn(agentId, {
        ...(options.listAgentsOptions?.pathDirs
          ? { pathDirs: options.listAgentsOptions.pathDirs }
          : {}),
      });
    },

    async prompt(
      request: AcpSessionPromptRequest,
      sink: AcpPromptStreamSink,
    ): Promise<{
      readonly accepted: boolean;
      readonly stopReason?: string;
      readonly error?: string;
    }> {
      if (!isAgentId(request.agentId)) {
        return { accepted: false, error: `Unsupported ACP agent "${String(request.agentId)}".` };
      }

      const identity: JoyCodeStreamIdentity = {
        pageId: sanitizeStreamId(sink.identity?.pageId ?? 'acp-page', 'p'),
        windowGeneration: sanitizeStreamId(sink.identity?.windowGeneration ?? 'w1', 'w'),
        projectId: sanitizeStreamId(sink.identity?.projectId ?? 'live-project', 'proj'),
        sessionId: sanitizeStreamId(sink.identity?.sessionId ?? request.conversationId, 'sess'),
        runId: sanitizeStreamId(sink.identity?.runId ?? request.requestId, 'run'),
        attemptId: sanitizeStreamId(sink.identity?.attemptId ?? 'attempt-1', 'att'),
        requestId: sanitizeStreamId(sink.identity?.requestId ?? request.requestId, 'req'),
      };

      let entry: ConversationSessionEntry;
      try {
        entry = await ensureSession(request.conversationId, request.agentId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sink.publishStreamEvent(
          parseJoyCodeStreamEvent({
            ...identity,
            version: JOY_CODE_STREAM_VERSION,
            seq: 0,
            type: 'terminal',
            status: 'failed',
            code: mapErrorCode(error),
          }),
        );
        return { accepted: false, error: message };
      }

      entry.activeSink = sink;
      entry.activeIdentity = identity;
      entry.activeRequestId = request.requestId;
      entry.seq = 0;
      entry.inFlight = true;
      entry.cancelled = false;

      emitStream(entry, { type: 'accepted', capability: 'streaming' });

      if (request.configOverrides) {
        const policyOverride = request.configOverrides['writeApprovalPolicy'];
        if (
          policyOverride === 'auto-apply-reversible' ||
          policyOverride === 'staged-proposal'
        ) {
          options.liveMcpBridge?.()?.setWriteApprovalPolicy(policyOverride);
        }
        for (const [configId, value] of Object.entries(request.configOverrides)) {
          if (configId === 'writeApprovalPolicy') continue;
          await entry.session.setConfigOption(configId, value).catch(() => null);
        }
      }

      const supportsImages = entry.session.info?.promptCapabilities?.['image'] === true;
      const blocks: Record<string, unknown>[] = [
        ...buildPointedRefBlocks(request.pointedRefs, supportsImages),
        { type: 'text', text: request.promptText },
      ];
      if (supportsImages && request.attachments) {
        for (const att of request.attachments) {
          if (att.mimeType.startsWith('image/')) {
            blocks.push({ type: 'image', mimeType: att.mimeType, data: att.dataBase64 });
          }
        }
      }

      try {
        const stopReason = await entry.session.prompt(blocks);
        const wasCancelled = entry.cancelled || stopReason === 'cancelled';
        emitStream(
          entry,
          wasCancelled
            ? { type: 'terminal', status: 'cancelled' }
            : { type: 'terminal', status: 'completed' },
        );
        return { accepted: true, stopReason: wasCancelled ? 'cancelled' : stopReason };
      } catch (error) {
        if (entry.cancelled) {
          emitStream(entry, { type: 'terminal', status: 'cancelled' });
          return { accepted: true, stopReason: 'cancelled' };
        }
        const message = error instanceof Error ? error.message : String(error);
        emitStream(entry, {
          type: 'terminal',
          status: 'failed',
          code: mapErrorCode(error),
        });
        return { accepted: true, error: message };
      } finally {
        entry.inFlight = false;
      }
    },

    async steer(request: AcpSteerRequest): Promise<{ readonly steered: boolean }> {
      const entry = conversations.get(request.conversationId);
      if (!entry || !entry.inFlight) return { steered: false };
      const outcome = await entry.session.steer([{ type: 'text', text: request.text }]);
      return { steered: outcome === 'injected' };
    },

    async cancel(request: AcpCancelRequest): Promise<void> {
      const entry = conversations.get(request.conversationId);
      if (!entry) return;
      entry.cancelled = true;
      for (const [permId, perm] of pendingPermissions) {
        if (perm.conversationId === request.conversationId) {
          pendingPermissions.delete(permId);
          perm.resolve(null);
        }
      }
      await entry.session.cancel();
      if (request.forceStop === true) {
        stopTree(entry.session.child);
        entry.session.close({ now: true });
        conversations.delete(request.conversationId);
      }
    },

    async resolvePermission(request: AcpPermissionResolutionRequest): Promise<void> {
      const pending = pendingPermissions.get(request.permissionId);
      if (!pending) return;
      pendingPermissions.delete(request.permissionId);
      const outcome = request.outcome as string;
      if (outcome === 'allow_always') {
        const always =
          pending.options.find((o) => o.kind === 'allow_always') ??
          pending.options.find((o) => o.kind === 'allow_once') ??
          pending.options[0];
        pending.resolve(always?.optionId ?? null);
      } else if (outcome === 'allow_once') {
        const allow =
          pending.options.find((o) => o.kind === 'allow_once') ??
          pending.options.find((o) => o.kind === 'allow_always') ??
          pending.options[0];
        pending.resolve(allow?.optionId ?? null);
      } else {
        const reject = pending.options.find((o) => o.kind === 'reject_once');
        pending.resolve(reject?.optionId ?? null);
      }
    },

    async requestLiveProposalApproval(
      proposal: LiveEditorStagedProposal,
      signal: AbortSignal,
    ): Promise<LiveProposalApprovalVerdict> {
      const activeEntry = [...conversations.values()].find(
        (entry) => entry.inFlight && entry.activeSink !== null,
      );
      if (!activeEntry) return 'deferred';
      const permissionId = sanitizeStreamId(`live-prop-${proposal.proposalId}`, 'perm');
      const callId = sanitizeStreamCallId(proposal.proposalId, 'prop');
      const optionsList = [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ];
      return new Promise<LiveProposalApprovalVerdict>((resolveVerdict) => {
        const onAbort = () => {
          if (pendingPermissions.delete(permissionId)) {
            resolveVerdict('deferred');
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pendingPermissions.set(permissionId, {
          permissionId,
          conversationId: activeEntry.conversationId,
          options: optionsList,
          resolve: (optionId) => {
            signal.removeEventListener('abort', onAbort);
            if (optionId === 'allow_always') resolveVerdict('allow-session');
            else if (optionId === 'allow_once') resolveVerdict('approved');
            else resolveVerdict('rejected');
          },
        });
        emitStream(activeEntry, {
          type: 'approval',
          callId,
          approvalId: permissionId,
        });
        emitUi(activeEntry, {
          kind: 'permission-request',
          conversationId: activeEntry.conversationId,
          requestId: activeEntry.activeRequestId ?? 'acp-req',
          permissionId,
          callId,
          title: `${proposal.toolName}: ${proposal.summary}`,
          toolKind: 'edit',
          options: optionsList,
        });
      });
    },

    dispose(): void {
      for (const [permId, perm] of pendingPermissions) {
        pendingPermissions.delete(permId);
        perm.resolve(null);
      }
      for (const [conversationId, entry] of conversations) {
        conversations.delete(conversationId);
        entry.session.close({ now: true });
      }
    },
  };
}
