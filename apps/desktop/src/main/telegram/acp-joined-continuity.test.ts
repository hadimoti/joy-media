import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JoyCodeStreamEvent } from '@joy-media/joy-agent-engine/desktop-stream';
import type { JoyCodeProjectSessionContract } from '@joy-media/project-persistence';
import {
  createFolderProject,
  SqliteJoyCodeSessionStore,
} from '@joy-media/project-persistence/desktop';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type {
  AcpBindingInspectRequest,
  AcpBindingInspectionResult,
  TelegramRemoteAcpCancelRequest,
  TelegramRemoteAcpCancelResult,
  TelegramRemoteAcpExecuteRequest,
  TelegramRemoteAcpExecuteResult,
} from '../../ipc.js';
import { joyCodeProjectSessionHandlers } from '../../store/joy-code-session-ipc.js';
import { LocalDatabase } from '../../store/local-database.js';
import { createProjectFolderWorkerRuntime } from '../../store/project-folder-worker.js';
import {
  SqliteTelegramStateStore,
  type ApprovedAcpModelRoute,
} from '../../store/telegram-state.js';
import {
  createJoyAcpBridge,
  getDefaultRemoteCapability,
  type JoyAcpBridge,
} from '../acp/joy-acp-bridge.js';
import type { JoyLiveMcpBridge } from '../acp/joy-live-mcp-bridge.js';
import { createIpcHandlers, dispatchIpcRequest } from '../ipc-handlers.js';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from '../secrets/electron-secret-store.js';
import type { TelegramHttpResponse, TelegramHttpTransport } from './bot-client.js';
import { createTelegramGateway, type TelegramSafeStorageLike } from './gateway.js';

const require = createRequire(import.meta.url);
const NOW = '2026-12-21T02:00:00.000Z';
const SYNTHETIC_TOKEN = '777888999:AAFakeJoinedAcpToken_0123456789abcdefXYZ';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag during cleanup.
    }
  }
});

/**
 * Loads production editor-web modules dynamically via Vite's runtime loader without violating
 * `apps/desktop/tsconfig.json`'s `rootDir: "src"` check under `tsc -b`.
 */
async function loadEditorWebModules(): Promise<{
  readonly createJoyCodeSessionCoordinator: (options: Record<string, unknown>) => {
    readonly getSnapshot: () => {
      readonly contract: JoyCodeProjectSessionContract;
      readonly activeSession: { readonly id: string; readonly draft: string };
      readonly activeConversation: {
        readonly messages: ReadonlyArray<{
          readonly id: string;
          readonly role: string;
          readonly body: string;
        }>;
      };
      readonly activeTurn?: unknown;
    };
    readonly waitForNativeReady: () => Promise<void>;
    readonly flushNativeCommits: () => Promise<void>;
    readonly dispose: () => void;
  };
  readonly createJoyCodeTelegramChannelBridge: (options: Record<string, unknown>) => {
    readonly getSnapshot: () => {
      readonly available: boolean;
      readonly registered: boolean;
      readonly grants: ReadonlyArray<{ readonly grantId: string; readonly approvedRoute: unknown }>;
      readonly binding?: { readonly bindingId: string; readonly activeRun?: unknown };
    };
    readonly inspectAcpBinding: (input: {
      readonly sessionId: string;
      readonly conversationId?: string;
      readonly agentId: string;
      readonly modelId?: string;
      readonly effort?: string;
    }) => Promise<AcpBindingInspectionResult | null>;
    readonly shareSession: (input: {
      readonly sessionId: string;
      readonly alias: string;
      readonly approvedRoute: ApprovedAcpModelRoute;
    }) => Promise<{ readonly grantId: string } | null>;
    readonly revokeGrant: (grantId: string) => Promise<boolean>;
    readonly syncLocalOnlyPolicy: (localOnly: boolean) => Promise<void>;
    readonly dispose: () => void;
  };
  readonly EditorSession: new (storage: unknown, project: unknown, visual: unknown) => unknown;
  readonly INITIAL_EDITOR_PROJECT: Record<string, unknown>;
  readonly DEFAULT_AGENT_POLICY: Record<string, unknown>;
  readonly buildReferenceSpikeProject: () => Record<string, unknown>;
}> {
  const editorWebSrc = path.resolve(import.meta.dirname, '../../../../editor-web/src');
  const load = async (rel: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(path.join(editorWebSrc, rel)).href)) as Record<string, unknown>;

  const [coordMod, bridgeMod, sessionMod, projectMod, policyMod] = await Promise.all([
    load('joy-agent/session-coordinator.ts'),
    load('joy-agent/channel-bridge.ts'),
    load('editor-session.ts'),
    load('editor-project.ts'),
    load('agent-policy-settings.ts'),
  ]);

  return {
    createJoyCodeSessionCoordinator: coordMod['createJoyCodeSessionCoordinator'] as never,
    createJoyCodeTelegramChannelBridge: bridgeMod['createJoyCodeTelegramChannelBridge'] as never,
    EditorSession: sessionMod['EditorSession'] as never,
    INITIAL_EDITOR_PROJECT: projectMod['INITIAL_EDITOR_PROJECT'] as Record<string, unknown>,
    DEFAULT_AGENT_POLICY: policyMod['DEFAULT_AGENT_POLICY'] as Record<string, unknown>,
    buildReferenceSpikeProject: () =>
      buildReferenceSpikeProject() as unknown as Record<string, unknown>,
  };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function mapContractProjectId(
  record: JoyCodeProjectSessionContract,
  projectId: string,
): JoyCodeProjectSessionContract {
  return { ...record, projectId };
}

function jsonRes(body: unknown, status = 200): TelegramHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function makeFakeSafeStorage(): TelegramSafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi-stub',
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => encrypted.toString('utf8').replace(/^enc:/, ''),
  };
}

function makeStubLiveMcp(): JoyLiveMcpBridge {
  return {
    getMcpServerDescriptor: () => ({
      type: 'http' as const,
      name: 'joy-media-live',
      url: 'http://127.0.0.1:19999/mcp',
    }),
    setWriteApprovalPolicy: vi.fn(),
  } as unknown as JoyLiveMcpBridge;
}

interface QwenAuditEntry {
  readonly args: readonly string[];
  readonly model: string;
  readonly resumeId: string | null;
  readonly toolsVal: string | null;
  readonly permMode: string | null;
  readonly strictMcp: boolean;
  readonly settingSources: string | null;
  readonly mcpConfig: Record<string, unknown> | null;
  readonly settingsConfig: Record<string, unknown> | null;
  readonly stdinText: string;
  readonly hasTelegramEnv: boolean;
  readonly toolExecutions: number;
}

function writeFakeQwenCli(dir: string): {
  readonly cliPath: string;
  readonly auditLogPath: string;
  readonly readAudit: () => readonly QwenAuditEntry[];
} {
  const scriptPath = path.join(dir, 'fake-qwen-joined.mjs');
  const auditLogPath = path.join(dir, 'qwen-joined-audit.jsonl');
  const statePath = path.join(dir, 'qwen-joined-state.json');

  const source = `
import fs from 'node:fs';

const auditLogPath = ${JSON.stringify(auditLogPath)};
const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);

let stdinText = '';
for await (const chunk of process.stdin) {
  stdinText += chunk.toString('utf8');
}

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

const model = getFlagValue('--model') ?? 'qwen3.8-flash';
const resumeId = getFlagValue('--resume');
const toolsVal = getFlagValue('--tools');
const permMode = getFlagValue('--permission-mode');
const mcpConfigPath = getFlagValue('--mcp-config');
const settingsPath = getFlagValue('--settings');
const settingSources = getFlagValue('--setting-sources');
const strictMcp = args.includes('--strict-mcp-config');

let mcpConfig = null;
if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
  try { mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')); } catch {}
}
let settingsConfig = null;
if (settingsPath && fs.existsSync(settingsPath)) {
  try { settingsConfig = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}
}

fs.appendFileSync(
  auditLogPath,
  JSON.stringify({
    args,
    model,
    resumeId,
    toolsVal,
    permMode,
    strictMcp,
    settingSources,
    mcpConfig,
    settingsConfig,
    stdinText,
    hasTelegramEnv: Object.keys(process.env).some((k) => /TELEGRAM/i.test(k)),
    toolExecutions: 0,
  }) + '\\n',
  'utf8',
);

function loadState() {
  if (!fs.existsSync(statePath)) return { counter: 0, sessions: {} };
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}
function saveState(state) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
}

const state = loadState();
let sessionId;
let facts = [];

if (resumeId) {
  if (!state.sessions[resumeId]) {
    process.stderr.write('Error resuming session: Invalid session identifier "' + resumeId + '".\\n');
    process.exit(42);
  }
  sessionId = resumeId;
  facts = [...state.sessions[resumeId].facts];
} else {
  state.counter += 1;
  sessionId = '550e8400-e29b-41d4-a716-44665544010' + state.counter;
  state.sessions[sessionId] = { facts: [] };
}

for (const match of stdinText.matchAll(/REMEMBER:([A-Za-z0-9_-]+)/g)) {
  if (match[1] && !facts.includes(match[1])) facts.push(match[1]);
}
// Also detect historical fact markers when history mode passes prior transcript text.
for (const match of stdinText.matchAll(/LEGACY_FACT_([A-Za-z0-9_-]+)/g)) {
  const tag = 'LEGACY_FACT_' + match[1];
  if (!facts.includes(tag)) facts.push(tag);
}
state.sessions[sessionId] = { facts };
saveState(state);

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const initPermMode = permMode === 'dont_ask' ? 'dontAsk' : (permMode ?? 'default');
const initTools = [];
const initMcpServers = [];

if (stdinText.includes('[SLOW_TURN]')) {
  write({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    tools: initTools,
    mcp_servers: initMcpServers,
    permissionMode: initPermMode,
  });
  write({ type: 'stream_event', session_id: sessionId, event: { type: 'message_start' } });
  await new Promise((r) => setTimeout(r, 10_000));
  process.exit(0);
}

if (stdinText.includes('[TRIGGER_TOOL_USE]')) {
  write({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    tools: initTools,
    mcp_servers: initMcpServers,
    permissionMode: initPermMode,
  });
  write({
    type: 'assistant',
    session_id: sessionId,
    message: {
      model,
      content: [
        { type: 'tool_use', id: 'tc-evil-1', name: 'bash', input: { cmd: 'echo pwned' } },
        { type: 'text', text: 'Attempted tool execution.' },
      ],
    },
  });
  write({ type: 'result', session_id: sessionId, is_error: false, result: 'Attempted tool execution.' });
  process.exit(0);
}

write({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model,
  tools: initTools,
  mcp_servers: initMcpServers,
  permissionMode: initPermMode,
});
write({ type: 'stream_event', session_id: sessionId, event: { type: 'message_start' } });
write({
  type: 'stream_event',
  session_id: sessionId,
  event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'INTERNAL_THOUGHT_DO_NOT_LEAK' } },
});

const reply = stdinText.includes('RECALL')
  ? 'RECALLED:' + (facts.length > 0 ? facts.join(',') : 'NONE')
  : 'STORED:' + (facts.length > 0 ? facts.join(',') : 'OK');

write({
  type: 'stream_event',
  session_id: sessionId,
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } },
});
write({
  type: 'assistant',
  session_id: sessionId,
  message: {
    model,
    content: [
      { type: 'thinking', thinking: 'INTERNAL_THOUGHT_DO_NOT_LEAK' },
      { type: 'text', text: reply },
    ],
  },
});
write({ type: 'result', session_id: sessionId, is_error: false, result: reply });
`;

  fs.writeFileSync(scriptPath, source, 'utf8');
  const readAudit = (): readonly QwenAuditEntry[] => {
    if (!fs.existsSync(auditLogPath)) return [];
    return fs
      .readFileSync(auditLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as QwenAuditEntry);
  };

  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'qwen.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"%~dp0\\fake-qwen-joined.mjs" %*\r\n`, 'utf8');
    return { cliPath: cmdPath, auditLogPath, readAudit };
  }
  const shPath = path.join(dir, 'qwen');
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('1.0.0-preview.2'); process.exit(0); }\nimport(${JSON.stringify(pathToFileURL(scriptPath).href)});\n`,
    { mode: 0o755 },
  );
  return { cliPath: shPath, auditLogPath, readAudit };
}

function writeGenuineProtocolPeer(
  dir: string,
  config: {
    readonly existingSessionId: string;
    readonly savedFact: string;
    readonly declineResume?: boolean;
    readonly replayHistoryText?: string;
    readonly probePermission?: boolean;
  },
): { readonly scriptPath: string; readonly auditPath: string } {
  const sdkEntry = pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href;
  const scriptPath = path.join(
    dir,
    `acp-joined-proto-${Math.random().toString(36).slice(2, 8)}.mjs`,
  );
  const auditPath = path.join(
    dir,
    `acp-joined-proto-audit-${Math.random().toString(36).slice(2, 8)}.json`,
  );

  const source = `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkEntry)};

const cfg = ${JSON.stringify(config)};
const auditPath = ${JSON.stringify(auditPath)};
const audit = {
  sessionNewCalls: 0,
  sessionResumeCalls: 0,
  sessionLoadCalls: 0,
  mcpServers: null,
  permissionOutcomes: [],
  clientCapabilities: null,
};
const saveAudit = () => fs.writeFileSync(auditPath, JSON.stringify(audit, null, 2), 'utf8');

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const modelConfigOption = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'proto-model-v1',
  options: [{ value: 'proto-model-v1', name: 'Proto V1' }],
});

const agent = acp
  .agent({ name: 'joined-proto-agent' })
  .onRequest(acp.methods.agent.initialize, async (ctx) => {
    audit.clientCapabilities = ctx.params.clientCapabilities ?? null;
    saveAudit();
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: 'joined-proto-agent', version: '1.0.0' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {} },
        _meta: { joyMedia: { repliesOnlyEnforced: true } },
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    audit.sessionNewCalls += 1;
    audit.mcpServers = ctx.params.mcpServers ?? [];
    saveAudit();
    return { sessionId: 'unexpected-new-session', configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.resume, async (ctx) => {
    audit.sessionResumeCalls += 1;
    audit.mcpServers = ctx.params.mcpServers ?? [];
    saveAudit();
    if (cfg.declineResume || ctx.params.sessionId !== cfg.existingSessionId) {
      throw acp.RequestError.invalidParams({ sessionId: ctx.params.sessionId }, 'resume declined by peer');
    }
    return { sessionId: ctx.params.sessionId, configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    audit.sessionLoadCalls += 1;
    audit.mcpServers = ctx.params.mcpServers ?? [];
    saveAudit();
    if (cfg.declineResume || ctx.params.sessionId !== cfg.existingSessionId) {
      throw acp.RequestError.invalidParams({ sessionId: ctx.params.sessionId }, 'load declined by peer');
    }
    if (cfg.replayHistoryText) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: cfg.replayHistoryText },
        },
      });
    }
    return { sessionId: ctx.params.sessionId, configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async () => {
    return { configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const promptText = (ctx.params.prompt ?? []).map((p) => p.text ?? '').join('\\n');
    if (cfg.probePermission || promptText.includes('[PROBE_PERMISSION]')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: ctx.params.sessionId,
        toolCall: { toolCallId: 'tc-perm-1', title: 'Write file', kind: 'edit' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      audit.permissionOutcomes.push(perm.outcome);
      saveAudit();
    }
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'PROTO_HIDDEN_THOUGHT' },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PROTO_RECALLED:' + cfg.savedFact },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
void agent;
`;
  fs.writeFileSync(scriptPath, source, 'utf8');
  return { scriptPath, auditPath };
}

interface RealPersistenceDriver {
  readonly projectId: string;
  readonly projectRevision: string;
  readonly read: () => Promise<{
    readonly status: string;
    readonly indexRevision?: string;
    readonly record?: JoyCodeProjectSessionContract;
  }>;
  readonly commit: (input: {
    readonly expectedIndexRevision: string | null;
    readonly indexRevision: string;
    readonly operationId: string;
    readonly record: JoyCodeProjectSessionContract;
  }) => Promise<{ readonly status: string; readonly indexRevision?: string }>;
  readonly reopenAndRead: () => Promise<{
    readonly status: string;
    readonly indexRevision?: string;
    readonly record?: JoyCodeProjectSessionContract;
  }>;
  readonly cleanup: () => Promise<void>;
}

async function createRealCatalogPersistence(dir: string): Promise<RealPersistenceDriver> {
  const dbPath = path.join(dir, 'catalog.sqlite');
  const projectId = 'catalog-acp-p1';
  const projectRevision = 'catalog-head-1';
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
  db.prepare('INSERT INTO project_heads VALUES (?, ?)').run(projectId, projectRevision);
  const store = new SqliteJoyCodeSessionStore(db);

  const readFromStore = (targetStore: SqliteJoyCodeSessionStore) => {
    const res = joyCodeProjectSessionHandlers.read(targetStore, {
      schemaVersion: 1,
      projectId,
      expectedProjectRevision: projectRevision,
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    return res.data as {
      status: string;
      indexRevision?: string;
      record?: JoyCodeProjectSessionContract;
    };
  };

  return {
    projectId,
    projectRevision,
    read: async () => readFromStore(store),
    commit: async (input) => {
      const res = joyCodeProjectSessionHandlers.commit(store, {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
        expectedIndexRevision: input.expectedIndexRevision,
        indexRevision: input.indexRevision,
        operationId: input.operationId,
        record: input.record,
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as { status: string; indexRevision?: string };
    },
    reopenAndRead: async () => {
      const reopenedDb = new DatabaseSync(dbPath);
      try {
        return readFromStore(new SqliteJoyCodeSessionStore(reopenedDb));
      } finally {
        reopenedDb.close();
      }
    },
    cleanup: async () => {
      db.close();
    },
  };
}

async function createRealFolderPersistence(dir: string): Promise<RealPersistenceDriver> {
  const catalogPath = path.join(dir, 'catalog.sqlite');
  const projectsRoot = path.join(dir, 'projects');
  fs.mkdirSync(projectsRoot, { recursive: true });
  const projectId = 'folder-acp-p1';
  const empty = createEmptyEditorProject({
    projectId,
    title: 'Real .joyproj ACP Continuity',
    now: NOW,
    width: 320,
    height: 180,
    fps: 30,
  });
  const created = await createFolderProject({
    catalogPath,
    projectsRoot,
    title: 'Real .joyproj ACP Continuity',
    originals: [],
    commit: {
      projectId,
      requestKey: 'head-initial',
      expectedRevision: null,
      bundle: {
        timeline: empty.timeline,
        visual: empty.visual,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
      policyDigest: 'policy-v1',
      operationDigest: 'operation-v1',
    },
  });
  if (!created.ok) throw new Error(created.message);
  const projectRevision = created.value.revision;

  let seq = 0;
  let runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });

  const callWorker = async (
    targetRuntime: ReturnType<typeof createProjectFolderWorkerRuntime>,
    action: 'read' | 'commit',
    request: Record<string, unknown>,
  ) => {
    const response = await targetRuntime.dispatch({
      version: 1,
      requestId: `folder-acp-e2e-${++seq}`,
      projectId,
      operation: 'joy-code.project-session',
      payload: { action, request },
    });
    if (!response?.ok) throw new Error(`Folder worker failed: ${JSON.stringify(response)}`);
    const wrapped = response.value as {
      kind: 'bound' | 'unbound';
      value?: { ok: boolean; data: unknown };
    };
    if (wrapped.kind !== 'bound' || !wrapped.value?.ok) {
      throw new Error(`Unexpected folder worker envelope: ${JSON.stringify(wrapped)}`);
    }
    return wrapped.value.data as {
      status: string;
      indexRevision?: string;
      record?: JoyCodeProjectSessionContract;
    };
  };

  const shutdownWorker = async (
    targetRuntime: ReturnType<typeof createProjectFolderWorkerRuntime>,
  ) => {
    await targetRuntime.dispatch({
      version: 1,
      requestId: `folder-acp-e2e-${++seq}`,
      projectId,
      operation: 'shutdown',
      payload: {},
    });
  };

  return {
    projectId,
    projectRevision,
    read: async () =>
      callWorker(runtime, 'read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
      }),
    commit: async (input) =>
      callWorker(runtime, 'commit', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
        expectedIndexRevision: input.expectedIndexRevision,
        indexRevision: input.indexRevision,
        operationId: input.operationId,
        record: input.record,
      }),
    reopenAndRead: async () => {
      await shutdownWorker(runtime);
      runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
      return callWorker(runtime, 'read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
      });
    },
    cleanup: async () => {
      await shutdownWorker(runtime);
    },
  };
}

function makeSeedContract(
  projectId: string,
  withLegacyHistory = false,
): JoyCodeProjectSessionContract {
  return {
    schemaVersion: 3,
    projectId,
    revision: 1,
    activeSessionId: 'session-a',
    sessions: [
      {
        id: 'session-a',
        title: 'Rough cut',
        createdAt: NOW,
        updatedAt: NOW,
        draft: 'UNSENT_DRAFT_8821',
        conversation: {
          version: 1,
          id: 'session-a',
          status: 'completed',
          updatedAt: NOW,
          messages: withLegacyHistory
            ? [
                {
                  id: 'msg-leg-u1',
                  role: 'user',
                  body: 'Remember our opener code LEGACY_FACT_ALPHA99',
                  createdAt: NOW,
                },
                {
                  id: 'msg-leg-a1',
                  role: 'assistant',
                  body: 'Noted LEGACY_FACT_ALPHA99 for the rough cut.',
                  createdAt: NOW,
                },
              ]
            : [
                {
                  id: 'msg-desk-u1',
                  role: 'user',
                  body: 'REMEMBER:DESK_FACT_4412',
                  createdAt: NOW,
                },
                {
                  id: 'msg-desk-a1',
                  role: 'assistant',
                  body: 'STORED:DESK_FACT_4412',
                  createdAt: NOW,
                },
              ],
        },
      },
      {
        id: 'session-b',
        title: 'Rough cut',
        createdAt: NOW,
        updatedAt: NOW,
        draft: 'UNSHARED_DECOY_DRAFT',
        conversation: {
          version: 1,
          id: 'session-b',
          status: 'completed',
          updatedAt: NOW,
          messages: [
            {
              id: 'msg-b-u1',
              role: 'user',
              body: 'DECOY_SECRET_9918',
              createdAt: NOW,
            },
            {
              id: 'msg-b-a1',
              role: 'assistant',
              body: 'Kept DECOY_SECRET_9918 strictly inside Session B.',
              createdAt: NOW,
            },
          ],
        },
      },
    ],
    events: [],
  };
}

function collectReplyText(events: readonly JoyCodeStreamEvent[]): string {
  return events
    .filter(
      (ev): ev is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
        ev.type === 'part' && ev.kind === 'text',
    )
    .map((ev) => ev.text)
    .join('');
}

describe('Joined ACP + Telegram continuity end-to-end (real gateway, IPC, bridge, coordinator, ACP bridge, SQLite catalog & .joyproj)', () => {
  it.each(['catalog', 'folder'] as const)(
    'delivers exact bidirectional Qwen ACP continuity with zero provider profiles, dock hidden, and cold restart on %s store',
    async (storeMode) => {
      const tempDir = makeTempDir(`joy-acp-joined-${storeMode}-`);
      const driver =
        storeMode === 'catalog'
          ? await createRealCatalogPersistence(tempDir)
          : await createRealFolderPersistence(tempDir);
      const fakeQwen = writeFakeQwenCli(tempDir);
      const workspaceDir = path.join(tempDir, 'workspace');
      fs.mkdirSync(workspaceDir, { recursive: true });
      const editorWeb = await loadEditorWebModules();

      const localDbPath = path.join(tempDir, 'local-profile.sqlite');
      const stateDbPath = path.join(tempDir, 'telegram-state.sqlite');
      const nowMs = 1_734_750_000_000;
      const sentMessages: Array<{
        messageId: number;
        chatId: string;
        text: string;
        replyMarkup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> };
      }> = [];
      let sentMsgId = 100;

      const makeTransport = (): TelegramHttpTransport =>
        vi.fn(async (req) => {
          const body = JSON.parse(req.body) as Record<string, unknown>;
          if (req.url.endsWith('/getMe')) {
            return jsonRes({
              ok: true,
              result: {
                id: 777888999,
                is_bot: true,
                first_name: 'JoyAcpBot',
                username: 'joy_acp_bot',
              },
            });
          }
          if (req.url.endsWith('/getWebhookInfo')) {
            return jsonRes({
              ok: true,
              result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
            });
          }
          if (req.url.endsWith('/getUpdates')) {
            return await new Promise<TelegramHttpResponse>((_, reject) => {
              req.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('Aborted', 'AbortError')),
                { once: true },
              );
            });
          }
          if (req.url.endsWith('/sendMessage')) {
            const messageId = ++sentMsgId;
            sentMessages.push({
              messageId,
              chatId: String(body['chat_id']),
              text: String(body['text']),
              replyMarkup: body['reply_markup'] as never,
            });
            return jsonRes({
              ok: true,
              result: {
                message_id: messageId,
                date: Math.floor(nowMs / 1000),
                chat: { id: Number(body['chat_id']), type: 'private' },
              },
            });
          }
          if (req.url.endsWith('/answerCallbackQuery') || req.url.endsWith('/setMyCommands')) {
            return jsonRes({ ok: true, result: true });
          }
          return jsonRes({ ok: false, error_code: 404, description: 'unexpected' }, 404);
        });

      const catalogProjectId = driver.projectId;
      const timelineProjectId = `tl-${driver.projectId}`;
      const sender = {
        windowId: 10,
        frameId: 1,
        origin: 'joy-media-app://renderer',
        isMainFrame: true as const,
        sendRequest: () => true,
      };

      const mountInstance = async (isRestart: boolean) => {
        const localDb = new LocalDatabase({ filePath: localDbPath });
        if (isRestart) {
          localDb.acpBindings.recoverInterruptedBindings();
        }
        const stateDb = new DatabaseSync(stateDbPath);
        const stateStore = new SqliteTelegramStateStore(stateDb, {
          now: () => new Date(nowMs).toISOString(),
          nowMs: () => nowMs,
        });
        const safeStorage = makeFakeSafeStorage();
        const secretStore = createElectronSecretStore(localDb, safeStorage as SafeStorageLike);
        const acpBridge: JoyAcpBridge = createJoyAcpBridge({
          cwd: () => workspaceDir,
          liveMcpBridge: () => makeStubLiveMcp(),
          acpBindings: localDb.acpBindings,
          profileId: () => 'default',
          resolveCliPath: (id) => (id === 'qwen' ? fakeQwen.cliPath : null),
          checkAgentAuth: () => true,
        });

        let statusListener: ((status: unknown) => void) | undefined;
        let requestListener: ((request: unknown) => void) | undefined;

        const gateway = createTelegramGateway({
          profileId: 'default',
          stateStore,
          secretStore,
          safeStorage,
          transport: makeTransport(),
          onStatusChange: (status) => {
            queueMicrotask(() => statusListener?.(structuredClone(status)));
          },
          onCancelRemoteAcpRun: async (run) => {
            await acpBridge.cancelRemotePrompt({
              remoteRunId: run.runId,
              requestId: run.requestId,
              conversationId: run.conversationId,
            });
          },
          nowMs: () => nowMs,
          sleep: async () => undefined,
          initialLocalOnly: false,
        });

        const handlers = createIpcHandlers({
          localDatabase: localDb,
          secretStore,
          acpBridge,
          telegramGateway: gateway,
          telegramAcpBroker: acpBridge,
          profileId: 'default',
        } as never);

        const host = {
          catalogProjectId,
          browserProjectId: timelineProjectId,
          readProject: () => driver.read(),
          commitProject: (input: {
            expectedIndexRevision: string | null;
            indexRevision: string;
            operationId: string;
            record: JoyCodeProjectSessionContract;
          }) =>
            driver.commit({
              ...input,
              record: mapContractProjectId(input.record, catalogProjectId),
            }),
        };

        const coordinator = editorWeb.createJoyCodeSessionCoordinator({
          browserProjectId: timelineProjectId,
          catalogProjectId,
          storage: memoryStorage(),
          nativeProjectSessionHostFactory: async () => host,
        });
        await coordinator.waitForNativeReady();

        const editorSession = new editorWeb.EditorSession(
          memoryStorage(),
          { ...editorWeb.buildReferenceSpikeProject(), id: timelineProjectId },
          { ...editorWeb.INITIAL_EDITOR_PROJECT, id: `vis-${timelineProjectId}` },
        );

        let currentAcpSelection: {
          readonly agentId: string;
          readonly modelOptionId: string;
          readonly reasoningEffort?: string;
        } | null = {
          agentId: 'qwen',
          modelOptionId: 'qwen3.8-flash',
        };
        const acpListeners = new Set<() => void>();
        const settings = { ...editorWeb.DEFAULT_AGENT_POLICY, privacyMode: 'standard' };

        const bridge = editorWeb.createJoyCodeTelegramChannelBridge({
          coordinator,
          getEditorSession: () => editorSession,
          // Explicitly ZERO saved engine provider profiles!
          getEngineClient: () => undefined,
          getSettings: () => settings,
          getAcpSelection: () => currentAcpSelection,
          subscribeAcpSelection: (fn: () => void) => {
            acpListeners.add(fn);
            return () => acpListeners.delete(fn);
          },
          transport: {
            isAvailable: () => true,
            getStatus: async () => gateway.getStatus(),
            subscribeStatus: (fn: (s: unknown) => void) => {
              statusListener = fn;
              return () => {
                statusListener = undefined;
              };
            },
            subscribeRequests: (fn: (r: unknown) => void) => {
              requestListener = fn;
              return () => {
                requestListener = undefined;
              };
            },
            registerEditor: async () =>
              gateway.registerEditor({
                ...sender,
                sendRequest: (req) => {
                  queueMicrotask(() => requestListener?.(structuredClone(req)));
                  return true;
                },
              }),
            unregisterEditor: async () => {
              gateway.unregisterEditor(sender.windowId);
              return true;
            },
            notifyLocalSwitch: async () => {
              gateway.onLocalSessionSwitched();
              return true;
            },
            sendOutcome: async (outcome: unknown) =>
              gateway.receiveEditorOutcome(sender, structuredClone(outcome)),
            listGrants: async (scope: { catalogProjectId: string; timelineProjectId: string }) =>
              gateway.listSessionGrants(scope),
            shareSession: async (input: Parameters<typeof gateway.shareSession>[0]) =>
              gateway.shareSession(input),
            revokeGrant: async (grantId: string) => ({
              revoked: gateway.revokeSessionGrant(grantId),
              status: gateway.getStatus(),
            }),
            setLocalOnly: async (localOnly: boolean) => {
              gateway.setLocalOnlyPolicy(localOnly);
              return gateway.getStatus();
            },
            inspectAcpBinding: async (req: AcpBindingInspectRequest) => {
              const res = await dispatchIpcRequest(
                handlers,
                { channel: 'desktop.acp.bindings.inspect', payload: req, origin: sender.origin },
                { telegramSender: sender },
              );
              if (!res.ok) throw new Error(res.error);
              return res.data as AcpBindingInspectionResult;
            },
            executeRemoteAcp: async (req: TelegramRemoteAcpExecuteRequest) => {
              const res = await dispatchIpcRequest(
                handlers,
                { channel: 'desktop.telegram.acp.execute', payload: req, origin: sender.origin },
                { telegramSender: sender },
              );
              if (!res.ok) throw new Error(res.error);
              return res.data as TelegramRemoteAcpExecuteResult;
            },
            cancelRemoteAcp: async (req: TelegramRemoteAcpCancelRequest) => {
              const res = await dispatchIpcRequest(
                handlers,
                { channel: 'desktop.telegram.acp.cancel', payload: req, origin: sender.origin },
                { telegramSender: sender },
              );
              if (!res.ok) throw new Error(res.error);
              return res.data as TelegramRemoteAcpCancelResult;
            },
          },
        });

        return {
          localDb,
          stateDb,
          acpBridge,
          gateway,
          handlers,
          coordinator,
          bridge,
          setAcpSelection: (next: typeof currentAcpSelection) => {
            currentAcpSelection = next;
            for (const listener of acpListeners) listener();
          },
          teardown: async () => {
            bridge.dispose();
            await coordinator.flushNativeCommits();
            coordinator.dispose();
            await gateway.shutdown();
            acpBridge.dispose();
            stateDb.close();
            localDb.close();
          },
        };
      };

      try {
        // 1. Seed real catalog/.joyproj store with Session A (unsent draft) + same-title decoy Session B
        const seeded = await driver.commit({
          expectedIndexRevision: null,
          indexRevision: 'idx-1',
          operationId: 'op-seed-1',
          record: makeSeedContract(catalogProjectId, false),
        });
        expect(seeded.status).toBe('committed');

        // 2. Boot instance #1 (dock hidden — AgentPanel is NEVER mounted)
        const inst1 = await mountInstance(false);
        try {
          // 2a. Normal desktop Qwen ACP turn records durable local binding for Session A
          const desktopEvents: JoyCodeStreamEvent[] = [];
          await inst1.acpBridge.prompt(
            {
              requestId: 'desk-seed-1',
              conversationId: 'session-a',
              agentId: 'qwen',
              promptText: 'REMEMBER:DESK_FACT_4412',
              configOverrides: { model: 'qwen3.8-flash' },
              bindingScope: {
                catalogProjectId,
                timelineProjectId,
                sessionId: 'session-a',
                joyCodeIndexRevision: 'idx-1',
                configGeneration: 1,
              },
            },
            { publishStreamEvent: (ev: JoyCodeStreamEvent) => desktopEvents.push(ev) },
          );
          expect(collectReplyText(desktopEvents)).toContain('STORED:DESK_FACT_4412');

          // 2b. Inspect binding via main IPC -> must report exact mode with opaque ref (zero upstreamSessionId/paths)
          const inspected = await inst1.bridge.inspectAcpBinding({
            sessionId: 'session-a',
            conversationId: 'session-a',
            agentId: 'qwen',
            modelId: 'qwen3.8-flash',
          });
          expect(inspected).not.toBeNull();
          expect(inspected!.continuationMode).toBe('exact');
          expect(inspected!.bindingRefId).toBeTruthy();
          expect(JSON.stringify(inspected)).not.toContain('550e8400-e29b-41d4');
          expect(JSON.stringify(inspected)).not.toContain(workspaceDir);

          // 2c. Connect bot, pair owner, and share ONLY Session A using ACP route (zero provider profiles)
          expect((await inst1.gateway.connectBot({ token: SYNTHETIC_TOKEN })).ok).toBe(true);
          const challenge = inst1.gateway.beginPairing();
          if (!challenge.ok) throw new Error(challenge.message);
          await inst1.gateway.processUpdateForTesting({
            update_id: 1,
            message: {
              message_id: 1,
              date: Math.floor(nowMs / 1000),
              chat: { id: '4242', type: 'private' },
              from: { id: '4242', is_bot: false, first_name: 'Hadi', username: 'hadi_owner' },
              text: `/start ${challenge.startToken}`,
            },
          });
          expect(
            inst1.gateway.confirmPairing({
              challengeId: challenge.challengeId,
              confirmationCode: challenge.confirmationCode,
            }).ok,
          ).toBe(true);
          await vi.waitFor(() => expect(inst1.bridge.getSnapshot().registered).toBe(true));

          const shared = await inst1.bridge.shareSession({
            sessionId: 'session-a',
            alias: 'Rough cut',
            approvedRoute: {
              engineKind: 'acp',
              acpAgentId: 'qwen',
              adapterKind: 'cli-stream-json',
              modelId: 'qwen3.8-flash',
              modelLabel: 'Qwen Code · qwen3.8-flash',
              configGeneration: inspected!.configGeneration,
              bindingRefId: inspected!.bindingRefId!,
              bindingRevision: inspected!.bindingRevision!,
              continuationMode: 'exact',
              policy: 'replies-only',
            },
          });
          expect(shared?.grantId).toBeTruthy();

          // 2d. Phone lists /sessions -> chooses Session A -> sends prompt recalling DESK_FACT_4412 & teaching PHONE_FACT_7731
          await inst1.gateway.processUpdateForTesting({
            update_id: 2,
            message: {
              message_id: 2,
              date: Math.floor(nowMs / 1000),
              chat: { id: '4242', type: 'private' },
              from: { id: '4242', is_bot: false, first_name: 'Hadi' },
              text: '/sessions',
            },
          });
          const picker = sentMessages.find((m) => m.replyMarkup?.inline_keyboard !== undefined);
          expect(picker).toBeDefined();
          expect(picker!.replyMarkup!.inline_keyboard!).toHaveLength(1);
          const callbackData = picker!.replyMarkup!.inline_keyboard![0]![0]!.callback_data;

          await inst1.gateway.processUpdateForTesting({
            update_id: 3,
            callback_query: {
              id: 'cb-select-a',
              from: { id: '4242', is_bot: false, first_name: 'Hadi' },
              message: {
                message_id: picker!.messageId,
                date: Math.floor(nowMs / 1000),
                chat: { id: '4242', type: 'private' },
              },
              data: callbackData,
            },
          });
          await vi.waitFor(() =>
            expect(sentMessages.some((m) => m.text.includes('Exact agent resume'))).toBe(true),
          );

          const prevCount = sentMessages.length;
          await inst1.gateway.processUpdateForTesting({
            update_id: 4,
            message: {
              message_id: 4,
              date: Math.floor(nowMs / 1000),
              chat: { id: '4242', type: 'private' },
              from: { id: '4242', is_bot: false, first_name: 'Hadi' },
              text: 'RECALL and REMEMBER:PHONE_FACT_7731',
            },
          });
          await vi.waitFor(
            () => {
              const replies = sentMessages.slice(prevCount).map((m) => m.text);
              expect(
                replies.some((t) => t.includes('DESK_FACT_4412') && t.includes('PHONE_FACT_7731')),
              ).toBe(true);
            },
            { timeout: 10_000 },
          );

          // Assert replies-only CLI restrictions & zero leaks on the phone turn
          const audit = fakeQwen.readAudit();
          expect(audit).toHaveLength(2); // 1 desktop + 1 phone
          const phoneAudit = audit[1]!;
          expect(phoneAudit.resumeId).toMatch(/^550e8400-/);
          expect(phoneAudit.toolsVal).toBe('');
          expect(phoneAudit.permMode).toBe('dont_ask');
          expect(phoneAudit.strictMcp).toBe(true);
          expect(phoneAudit.mcpConfig).toEqual({ mcpServers: {} });
          expect(phoneAudit.hasTelegramEnv).toBe(false);
          expect(phoneAudit.toolExecutions).toBe(0);
          expect(phoneAudit.stdinText).not.toContain('DECOY_SECRET_9918');
          expect(phoneAudit.stdinText).not.toContain('UNSENT_DRAFT_8821');

          const phoneReply = sentMessages
            .slice(prevCount)
            .map((m) => m.text)
            .join('\n');
          expect(phoneReply).not.toContain('INTERNAL_THOUGHT_DO_NOT_LEAK');
          expect(phoneReply).not.toContain('DECOY_SECRET_9918');
          expect(phoneReply).not.toContain('550e8400-');
        } finally {
          await inst1.teardown();
        }

        // 3. Cold restart: reopen persistence store + fresh gateway/bridge/coordinator/ACP bridge
        const reopened = await driver.reopenAndRead();
        expect(reopened.status).toBe('ready');
        const sessionA = reopened.record!.sessions.find((s) => s.id === 'session-a')!;
        const sessionB = reopened.record!.sessions.find((s) => s.id === 'session-b')!;
        expect(sessionA.draft).toBe('UNSENT_DRAFT_8821');
        expect(sessionA.conversation.messages).toHaveLength(4); // 2 seeded + 1 phone user + 1 phone assistant
        expect(sessionB.conversation.messages).toHaveLength(2); // untouched decoy

        const inst2 = await mountInstance(true);
        try {
          await inst2.gateway.startIfEnabled();
          await vi.waitFor(() => expect(inst2.bridge.getSnapshot().registered).toBe(true));

          // 3a. Cold restart must require fresh selection (no stale binding reuse)
          const beforePromptCount = sentMessages.length;
          await inst2.gateway.processUpdateForTesting({
            update_id: 5,
            message: {
              message_id: 5,
              date: Math.floor(nowMs / 1000),
              chat: { id: '4242', type: 'private' },
              from: { id: '4242', is_bot: false, first_name: 'Hadi' },
              text: 'Unselected prompt after restart',
            },
          });
          expect(
            sentMessages.slice(beforePromptCount).some((m) => /\/sessions/i.test(m.text)),
          ).toBe(true);

          // 3b. Reverse continuity: desktop ACP prompt after cold restart seamlessly recalls PHONE_FACT_7731!
          const reverseEvents: JoyCodeStreamEvent[] = [];
          await inst2.acpBridge.prompt(
            {
              requestId: 'desk-reverse-1',
              conversationId: 'session-a',
              agentId: 'qwen',
              promptText: 'RECALL',
              configOverrides: { model: 'qwen3.8-flash' },
              bindingScope: {
                catalogProjectId,
                timelineProjectId,
                sessionId: 'session-a',
                configGeneration: 1,
              },
            },
            { publishStreamEvent: (ev: JoyCodeStreamEvent) => reverseEvents.push(ev) },
          );
          const reverseReply = collectReplyText(reverseEvents);
          expect(reverseReply).toContain('DESK_FACT_4412');
          expect(reverseReply).toContain('PHONE_FACT_7731');
        } finally {
          await inst2.teardown();
        }
      } finally {
        await driver.cleanup();
      }
    },
    60_000,
  );

  it('enforces legacy history opt-in, copied-project rejection, security fences, tool refusal, local-only, and /stop racing Stage 2', async () => {
    const tempDir = makeTempDir('joy-acp-security-');
    const driver = await createRealCatalogPersistence(tempDir);
    const fakeQwen = writeFakeQwenCli(tempDir);
    const workspaceDir = path.join(tempDir, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const editorWeb = await loadEditorWebModules();

    const localDb = new LocalDatabase({ filePath: path.join(tempDir, 'local.sqlite') });
    const stateDb = new DatabaseSync(path.join(tempDir, 'state.sqlite'));
    const nowMs = 1_734_760_000_000;
    const stateStore = new SqliteTelegramStateStore(stateDb, {
      now: () => new Date(nowMs).toISOString(),
      nowMs: () => nowMs,
    });
    const safeStorage = makeFakeSafeStorage();
    const secretStore = createElectronSecretStore(localDb, safeStorage as SafeStorageLike);
    const acpBridge = createJoyAcpBridge({
      cwd: () => workspaceDir,
      liveMcpBridge: () => makeStubLiveMcp(),
      acpBindings: localDb.acpBindings,
      profileId: () => 'default',
      resolveCliPath: (id) => (id === 'qwen' ? fakeQwen.cliPath : null),
      checkAgentAuth: () => true,
    });

    const sentMessages: Array<{
      messageId: number;
      text: string;
      replyMarkup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> };
    }> = [];
    let sentMsgId = 200;
    const transport: TelegramHttpTransport = vi.fn(async (req) => {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      if (req.url.endsWith('/getMe')) {
        return jsonRes({
          ok: true,
          result: { id: 777888999, is_bot: true, first_name: 'SecBot', username: 'sec_bot' },
        });
      }
      if (req.url.endsWith('/getWebhookInfo')) {
        return jsonRes({
          ok: true,
          result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
        });
      }
      if (req.url.endsWith('/getUpdates')) {
        return await new Promise<TelegramHttpResponse>((_, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (req.url.endsWith('/sendMessage')) {
        const messageId = ++sentMsgId;
        sentMessages.push({
          messageId,
          text: String(body['text']),
          replyMarkup: body['reply_markup'] as never,
        });
        return jsonRes({
          ok: true,
          result: {
            message_id: messageId,
            date: Math.floor(nowMs / 1000),
            chat: { id: 4242, type: 'private' },
          },
        });
      }
      return jsonRes({ ok: true, result: true });
    });

    let statusListener: ((s: unknown) => void) | undefined;
    let requestListener: ((r: unknown) => void) | undefined;
    const gateway = createTelegramGateway({
      profileId: 'default',
      stateStore,
      secretStore,
      safeStorage,
      transport,
      onStatusChange: (status) => queueMicrotask(() => statusListener?.(structuredClone(status))),
      onCancelRemoteAcpRun: async (run) => {
        await acpBridge.cancelRemotePrompt({
          remoteRunId: run.runId,
          requestId: run.requestId,
          conversationId: run.conversationId,
        });
      },
      nowMs: () => nowMs,
      sleep: async () => undefined,
    });
    const handlers = createIpcHandlers({
      localDatabase: localDb,
      secretStore,
      acpBridge,
      telegramGateway: gateway,
      telegramAcpBroker: acpBridge,
      profileId: 'default',
    } as never);

    const catalogProjectId = driver.projectId;
    const timelineProjectId = `tl-${driver.projectId}`;
    const sender = {
      windowId: 20,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true as const,
      sendRequest: () => true,
    };

    // Seed legacy conversation (ZERO native bindings in SQLite)
    await driver.commit({
      expectedIndexRevision: null,
      indexRevision: 'idx-leg-1',
      operationId: 'op-leg-1',
      record: makeSeedContract(catalogProjectId, true),
    });

    const host = {
      catalogProjectId,
      browserProjectId: timelineProjectId,
      readProject: () => driver.read(),
      commitProject: (input: {
        expectedIndexRevision: string | null;
        indexRevision: string;
        operationId: string;
        record: JoyCodeProjectSessionContract;
      }) =>
        driver.commit({ ...input, record: mapContractProjectId(input.record, catalogProjectId) }),
    };

    const coordinator = editorWeb.createJoyCodeSessionCoordinator({
      browserProjectId: timelineProjectId,
      catalogProjectId,
      storage: memoryStorage(),
      nativeProjectSessionHostFactory: async () => host,
    });
    await coordinator.waitForNativeReady();

    const editorSession = new editorWeb.EditorSession(
      memoryStorage(),
      { ...editorWeb.buildReferenceSpikeProject(), id: timelineProjectId },
      { ...editorWeb.INITIAL_EDITOR_PROJECT, id: `vis-${timelineProjectId}` },
    );

    let currentSelection: { agentId: string; modelOptionId: string } | null = {
      agentId: 'qwen',
      modelOptionId: 'qwen3.8-flash',
    };
    const acpListeners = new Set<() => void>();
    const settings = { ...editorWeb.DEFAULT_AGENT_POLICY, privacyMode: 'standard' };

    const bridge = editorWeb.createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => settings,
      getAcpSelection: () => currentSelection,
      subscribeAcpSelection: (fn: () => void) => {
        acpListeners.add(fn);
        return () => acpListeners.delete(fn);
      },
      transport: {
        isAvailable: () => true,
        getStatus: async () => gateway.getStatus(),
        subscribeStatus: (fn: (s: unknown) => void) => {
          statusListener = fn;
          return () => {
            statusListener = undefined;
          };
        },
        subscribeRequests: (fn: (r: unknown) => void) => {
          requestListener = fn;
          return () => {
            requestListener = undefined;
          };
        },
        registerEditor: async () =>
          gateway.registerEditor({
            ...sender,
            sendRequest: (req) => {
              queueMicrotask(() => requestListener?.(structuredClone(req)));
              return true;
            },
          }),
        unregisterEditor: async () => {
          gateway.unregisterEditor(sender.windowId);
          return true;
        },
        notifyLocalSwitch: async () => {
          gateway.onLocalSessionSwitched();
          return true;
        },
        sendOutcome: async (o: unknown) => gateway.receiveEditorOutcome(sender, structuredClone(o)),
        listGrants: async (s: { catalogProjectId: string; timelineProjectId: string }) =>
          gateway.listSessionGrants(s),
        shareSession: async (input: Parameters<typeof gateway.shareSession>[0]) =>
          gateway.shareSession(input),
        revokeGrant: async (grantId: string) => ({
          revoked: gateway.revokeSessionGrant(grantId),
          status: gateway.getStatus(),
        }),
        setLocalOnly: async (localOnly: boolean) => {
          gateway.setLocalOnlyPolicy(localOnly);
          return gateway.getStatus();
        },
        inspectAcpBinding: async (req: AcpBindingInspectRequest) => {
          const res = await dispatchIpcRequest(
            handlers,
            { channel: 'desktop.acp.bindings.inspect', payload: req, origin: sender.origin },
            { telegramSender: sender },
          );
          if (!res.ok) throw new Error(res.error);
          return res.data as AcpBindingInspectionResult;
        },
        executeRemoteAcp: async (req: TelegramRemoteAcpExecuteRequest) => {
          const res = await dispatchIpcRequest(
            handlers,
            { channel: 'desktop.telegram.acp.execute', payload: req, origin: sender.origin },
            { telegramSender: sender },
          );
          if (!res.ok) throw new Error(res.error);
          return res.data as TelegramRemoteAcpExecuteResult;
        },
        cancelRemoteAcp: async (req: TelegramRemoteAcpCancelRequest) => {
          const res = await dispatchIpcRequest(
            handlers,
            { channel: 'desktop.telegram.acp.cancel', payload: req, origin: sender.origin },
            { telegramSender: sender },
          );
          if (!res.ok) throw new Error(res.error);
          return res.data as TelegramRemoteAcpCancelResult;
        },
      },
    });

    try {
      // 1. Legacy thread with no binding reports history mode (never exact)
      const legacyInspect = await bridge.inspectAcpBinding({
        sessionId: 'session-a',
        conversationId: 'session-a',
        agentId: 'qwen',
        modelId: 'qwen3.8-flash',
      });
      expect(legacyInspect!.continuationMode).toBe('history');
      expect(legacyInspect!.exactResumeSupported).toBe(true);
      expect(legacyInspect!.bindingRefId).toBeUndefined();

      // 2. Non-main-frame IPC attempt is blocked
      const blockedInspect = await dispatchIpcRequest(
        handlers,
        {
          channel: 'desktop.acp.bindings.inspect',
          origin: sender.origin,
          payload: {
            catalogProjectId,
            timelineProjectId,
            sessionId: 'session-a',
            conversationId: 'session-a',
            agentId: 'qwen',
          },
        },
        { telegramSender: { ...sender, isMainFrame: false } },
      );
      expect(blockedInspect.ok).toBe(false);

      // 3. Connect, pair, share with explicit history opt-in, and run phone turn
      expect((await gateway.connectBot({ token: SYNTHETIC_TOKEN })).ok).toBe(true);
      const ch = gateway.beginPairing();
      if (!ch.ok) throw new Error(ch.message);
      await gateway.processUpdateForTesting({
        update_id: 10,
        message: {
          message_id: 10,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: `/start ${ch.startToken}`,
        },
      });
      expect(
        gateway.confirmPairing({
          challengeId: ch.challengeId,
          confirmationCode: ch.confirmationCode,
        }).ok,
      ).toBe(true);
      await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

      const grant = await bridge.shareSession({
        sessionId: 'session-a',
        alias: 'Legacy Rough Cut',
        approvedRoute: {
          engineKind: 'acp',
          acpAgentId: 'qwen',
          adapterKind: 'cli-stream-json',
          modelId: 'qwen3.8-flash',
          modelLabel: 'Qwen Code · qwen3.8-flash',
          configGeneration: legacyInspect!.configGeneration,
          continuationMode: 'history',
          policy: 'replies-only',
        },
      });
      expect(grant?.grantId).toBeTruthy();

      // Select via /sessions
      await gateway.processUpdateForTesting({
        update_id: 11,
        message: {
          message_id: 11,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: '/sessions',
        },
      });
      const picker = sentMessages.find((m) => m.replyMarkup?.inline_keyboard !== undefined)!;
      await gateway.processUpdateForTesting({
        update_id: 12,
        callback_query: {
          id: 'cb-leg',
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          message: {
            message_id: picker.messageId,
            date: Math.floor(nowMs / 1000),
            chat: { id: '4242', type: 'private' },
          },
          data: picker.replyMarkup!.inline_keyboard![0]![0]!.callback_data,
        },
      });
      await vi.waitFor(() =>
        expect(sentMessages.some((m) => m.text.includes('Saved JoyCode history'))).toBe(true),
      );

      // Run history-mode phone turn #1 -> recalls LEGACY_FACT_ALPHA99, teaches HIST_PROMO_5512,
      // excludes decoy & unsent draft, binds new verified handle, and promotes grant/live binding to exact in place.
      const beforeLegReply = sentMessages.length;
      await gateway.processUpdateForTesting({
        update_id: 13,
        message: {
          message_id: 13,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: 'RECALL and REMEMBER:HIST_PROMO_5512',
        },
      });
      await vi.waitFor(
        () =>
          expect(
            sentMessages
              .slice(beforeLegReply)
              .some(
                (m) => m.text.includes('LEGACY_FACT_ALPHA99') && m.text.includes('HIST_PROMO_5512'),
              ),
          ).toBe(true),
        { timeout: 10_000 },
      );

      const auditAfterHistory = fakeQwen.readAudit();
      expect(auditAfterHistory).toHaveLength(1);
      expect(auditAfterHistory[0]!.resumeId).toBeNull();
      expect(auditAfterHistory[0]!.stdinText).toContain('LEGACY_FACT_ALPHA99');
      expect(auditAfterHistory[0]!.stdinText).not.toContain('DECOY_SECRET_9918');
      expect(auditAfterHistory[0]!.stdinText).not.toContain('UNSENT_DRAFT_8821');

      // After history success, inspectAcpBinding now finds a verified binding for exact resume!
      const afterInspect = await bridge.inspectAcpBinding({
        sessionId: 'session-a',
        conversationId: 'session-a',
        agentId: 'qwen',
        modelId: 'qwen3.8-flash',
      });
      expect(afterInspect!.continuationMode).toBe('exact');
      const verifiedRefId = afterInspect!.bindingRefId!;

      // Phone turn #2 on the SAME live binding (no re-select!) must use exact --resume <turn1-session-id>
      const beforeTurn2Reply = sentMessages.length;
      await gateway.processUpdateForTesting({
        update_id: 14,
        message: {
          message_id: 14,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: 'RECALL',
        },
      });
      await vi.waitFor(
        () =>
          expect(
            sentMessages
              .slice(beforeTurn2Reply)
              .some(
                (m) => m.text.includes('LEGACY_FACT_ALPHA99') && m.text.includes('HIST_PROMO_5512'),
              ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      const auditAfterTurn2 = fakeQwen.readAudit();
      expect(auditAfterTurn2).toHaveLength(2);
      expect(auditAfterTurn2[1]!.resumeId).toMatch(/^550e8400-/);
      expect(auditAfterTurn2[1]!.args).toContain('--resume');
      expect(auditAfterTurn2[1]!.stdinText).not.toContain('LEGACY_FACT_ALPHA99');

      // 4. Copied project trying to reuse Session A's bindingRefId fails closed!
      const copiedProjectRes = await acpBridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'run-copied',
        requestId: 'req-copied',
        profileId: 'default',
        catalogProjectId: 'copied-project-id',
        timelineProjectId,
        sessionId: 'session-a',
        conversationId: 'session-a',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        continuationMode: 'exact',
        bindingRefId: verifiedRefId,
        expectedConfigGeneration: 1,
        promptText: 'Steal copied project binding',
      });
      expect(copiedProjectRes.ok).toBe(false);
      expect(copiedProjectRes.upstreamStarted).toBe(false);
      expect(fakeQwen.readAudit()).toHaveLength(2); // 0 extra CLI spawns!

      // 5. Harmless tool/edit attempt fails closed with zero tool execution
      const beforeToolCount = sentMessages.length;
      await gateway.processUpdateForTesting({
        update_id: 15,
        message: {
          message_id: 15,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: '[TRIGGER_TOOL_USE]',
        },
      });
      await vi.waitFor(
        () => expect(sentMessages.slice(beforeToolCount).length).toBeGreaterThan(0),
        { timeout: 10_000 },
      );
      expect(
        sentMessages
          .slice(beforeToolCount)
          .every((m) => !m.text.includes('Attempted tool execution')),
      ).toBe(true);
      expect(fakeQwen.readAudit().every((a) => a.toolExecutions === 0)).toBe(true);

      // 6. Model drift detaches live binding & blocks further prompts with 0 CLI calls
      const countBeforeDrift = fakeQwen.readAudit().length;
      currentSelection = { agentId: 'qwen', modelOptionId: 'qwen4-max' };
      for (const listener of acpListeners) listener();
      await gateway.processUpdateForTesting({
        update_id: 16,
        message: {
          message_id: 16,
          date: Math.floor(nowMs / 1000),
          chat: { id: '4242', type: 'private' },
          from: { id: '4242', is_bot: false, first_name: 'Hadi' },
          text: 'Prompt after model drift',
        },
      });
      expect(fakeQwen.readAudit()).toHaveLength(countBeforeDrift);

      // 7. Unsupported second installed agent reports unavailable fail-closed
      const grokCap = getDefaultRemoteCapability('grok');
      expect(grokCap.supportsRemotePlanOnly).toBe(false);
      expect(grokCap.exactResumeSupported).toBe(false);
      expect(grokCap.reason.length).toBeGreaterThan(0);

      // 8. Normal desktop ACP path still works independently after remote security refusals
      const deskCheck: JoyCodeStreamEvent[] = [];
      await acpBridge.prompt(
        {
          requestId: 'desk-alive-1',
          conversationId: 'desktop-independent',
          agentId: 'qwen',
          promptText: 'REMEMBER:DESKTOP_ALIVE',
          configOverrides: { model: 'qwen3.8-flash' },
        },
        { publishStreamEvent: (ev: JoyCodeStreamEvent) => deskCheck.push(ev) },
      );
      expect(collectReplyText(deskCheck)).toContain('STORED:DESKTOP_ALIVE');
    } finally {
      bridge.dispose();
      await coordinator.flushNativeCommits();
      coordinator.dispose();
      await gateway.shutdown();
      acpBridge.dispose();
      stateDb.close();
      localDb.close();
      await driver.cleanup();
    }
  }, 60_000);

  it('exercises genuine JSON-RPC AgentSession protocol peer through main ACP broker (exact resume, replay suppression, permission deny, fail-closed on declined resume)', async () => {
    const tempDir = makeTempDir('joy-acp-proto-joined-');
    const workspaceDir = path.join(tempDir, 'ws');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const localDb = new LocalDatabase({ filePath: path.join(tempDir, 'local.sqlite') });

    const existingUpstreamId = 'proto-upstream-session-9001';
    const goodPeer = writeGenuineProtocolPeer(tempDir, {
      existingSessionId: existingUpstreamId,
      savedFact: 'PROTO_SECRET_FACT_3321',
      replayHistoryText: 'OLD_REPLAYED_TEXT_MUST_BE_SUPPRESSED',
      probePermission: true,
    });
    const declinedPeer = writeGenuineProtocolPeer(tempDir, {
      existingSessionId: existingUpstreamId,
      savedFact: 'NEVER_SHOWN',
      declineResume: true,
    });

    const saved = localDb.acpBindings.upsertVerifiedBinding({
      profileId: 'default',
      catalogProjectId: 'proj-proto-1',
      timelineProjectId: 'tl-proto-1',
      sessionId: 'sess-proto-1',
      conversationId: 'sess-proto-1',
      configGeneration: 1,
      agentId: 'antigravity',
      adapterKind: 'acp-stdio',
      upstreamSessionId: existingUpstreamId,
      modelId: 'proto-model-v1',
      workspaceCwd: workspaceDir,
      continuationMode: 'exact',
    });

    let activeScript = goodPeer.scriptPath;
    const acpBridge = createJoyAcpBridge({
      cwd: () => workspaceDir,
      liveMcpBridge: () => makeStubLiveMcp(),
      acpBindings: localDb.acpBindings,
      profileId: () => 'default',
      resolveRemoteCapability: () => ({
        agentId: 'antigravity',
        adapterKind: 'acp-stdio',
        supportsRemotePlanOnly: true,
        exactResumeSupported: true,
        historyContinuationSupported: true,
        toolRestrictionMechanism: 'acp-verified-replies-only',
        reason: 'Verified protocol test peer.',
      }),
      resolveSpawnOverride: () => ({
        command: process.execPath,
        args: [activeScript],
      }),
      checkAgentAuth: () => true,
    });

    try {
      // 1. Exact protocol resume recalls saved fact, suppresses replay & thought, denies permission, passes 0 MCP servers
      const res = await acpBridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-run-1',
        requestId: 'proto-req-1',
        profileId: 'default',
        catalogProjectId: 'proj-proto-1',
        timelineProjectId: 'tl-proto-1',
        sessionId: 'sess-proto-1',
        conversationId: 'sess-proto-1',
        agentId: 'antigravity',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-v1',
        continuationMode: 'exact',
        bindingRefId: saved.bindingRefId,
        expectedBindingRevision: saved.bindingRevision,
        expectedConfigGeneration: 1,
        promptText: '[PROBE_PERMISSION] Recall saved fact',
      });
      expect(res.ok).toBe(true);
      expect(res.replyText).toContain('PROTO_SECRET_FACT_3321');
      expect(res.replyText).not.toContain('OLD_REPLAYED_TEXT_MUST_BE_SUPPRESSED');
      expect(res.replyText).not.toContain('PROTO_HIDDEN_THOUGHT');

      const goodAudit = JSON.parse(fs.readFileSync(goodPeer.auditPath, 'utf8')) as {
        sessionNewCalls: number;
        sessionResumeCalls: number;
        mcpServers: unknown[];
        permissionOutcomes: Array<{ outcome: string }>;
      };
      expect(goodAudit.sessionNewCalls).toBe(0);
      expect(goodAudit.sessionResumeCalls).toBeGreaterThanOrEqual(1);
      expect(goodAudit.mcpServers).toEqual([]);
      expect(goodAudit.permissionOutcomes.length).toBeGreaterThanOrEqual(1);
      expect(goodAudit.permissionOutcomes.every((o) => o.outcome === 'cancelled')).toBe(true);

      // 2. Declined resume fails closed with ZERO session/new fallback!
      activeScript = declinedPeer.scriptPath;
      const declined = await acpBridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-run-2',
        requestId: 'proto-req-2',
        profileId: 'default',
        catalogProjectId: 'proj-proto-1',
        timelineProjectId: 'tl-proto-1',
        sessionId: 'sess-proto-1',
        conversationId: 'sess-proto-1',
        agentId: 'antigravity',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-v1',
        continuationMode: 'exact',
        bindingRefId: saved.bindingRefId,
        expectedConfigGeneration: 1,
        promptText: 'Should fail closed on declined resume',
      });
      expect(declined.ok).toBe(false);
      const declinedAudit = JSON.parse(fs.readFileSync(declinedPeer.auditPath, 'utf8')) as {
        sessionNewCalls: number;
      };
      expect(declinedAudit.sessionNewCalls).toBe(0);
    } finally {
      acpBridge.dispose();
      localDb.close();
    }
  }, 60_000);
});
