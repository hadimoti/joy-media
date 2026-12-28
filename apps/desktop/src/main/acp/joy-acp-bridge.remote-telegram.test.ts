import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JoyCodeStreamEvent } from '@joy-media/joy-agent-engine/desktop-stream';
import { LocalDatabase } from '../../store/local-database.js';
import type { CliStreamSpawnAuditInfo } from './cli-stream-adapter.js';
import {
  createJoyAcpBridge,
  getDefaultRemoteCapability,
  type JoyAcpBridge,
} from './joy-acp-bridge.js';
import type { JoyLiveMcpBridge } from './joy-live-mcp-bridge.js';

const require = createRequire(import.meta.url);

/**
 * Writes a deterministic local fake Qwen CLI Node script + shim that simulates real Qwen Code
 * `1.0.0-preview.2` behavior:
 * - Persists facts per upstream session in a local JSON state file so exact `--resume <id>` truly
 *   recalls prior desktop/phone facts while fresh sessions do NOT.
 * - Rejects unknown flags and non-existent `--resume` IDs with exit code 42.
 * - Records every invocation's argv, env keys, mcp config contents, settings config contents, and
 *   stdin prompt text into an audit log file.
 * - Supports test directives in prompt text (`[SYNTHETIC_ONLY]`, `[MISMATCH_SESSION]`,
 *   `[MODEL_DRIFT]`, `[TRIGGER_TOOL_USE]`, `[EMPTY_REPLY]`, `[SLOW_TURN]`, `REMEMBER:<fact>`,
 *   `RECALL`).
 */
function writeFakeQwenCli(dir: string): {
  readonly cliPath: string;
  readonly auditLogPath: string;
  readonly statePath: string;
} {
  const scriptPath = join(dir, 'fake-qwen-cli.mjs');
  const auditLogPath = join(dir, 'qwen-audit.jsonl');
  const statePath = join(dir, 'qwen-sessions.json');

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
  }) + '\\n',
  'utf8',
);

function withStateLock(fn) {
  const lockDir = statePath + '.lock';
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  let locked = false;
  while (!locked) {
    try {
      fs.mkdirSync(lockDir);
      locked = true;
    } catch (err) {
      if (err && err.code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(waitBuf, 0, 0, 5);
        continue;
      }
      throw err;
    }
  }
  try {
    const state = fs.existsSync(statePath)
      ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
      : { counter: 0, sessions: {} };
    const result = fn(state);
    if (result.dirty) {
      const tmpPath = statePath + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmpPath, statePath);
    }
    return result.value;
  } finally {
    try {
      fs.rmdirSync(lockDir);
    } catch {}
  }
}

const outcome = withStateLock((state) => {
  let resolvedId;
  let resolvedFacts = [];
  if (resumeId) {
    if (!state.sessions[resumeId]) {
      return { dirty: false, value: { missingResume: true } };
    }
    resolvedId = resumeId;
    resolvedFacts = [...state.sessions[resumeId].facts];
  } else {
    state.counter += 1;
    const suffix = String(state.counter).padStart(12, '0');
    resolvedId = stdinText.includes('[SYNTHETIC_ONLY]')
      ? 'qwen-placeholder-' + state.counter
      : '550e8400-e29b-41d4-a716-' + (state.counter < 10 ? '44665544000' + state.counter : suffix);
    state.sessions[resolvedId] = { facts: [] };
  }
  for (const match of stdinText.matchAll(/REMEMBER:([A-Za-z0-9_-]+)/g)) {
    if (match[1] && !resolvedFacts.includes(match[1])) resolvedFacts.push(match[1]);
  }
  const dirty = !stdinText.includes('[SYNTHETIC_ONLY]');
  if (dirty) {
    state.sessions[resolvedId] = { facts: resolvedFacts };
  }
  return { dirty, value: { missingResume: false, sessionId: resolvedId, facts: resolvedFacts } };
});
if (outcome.missingResume) {
  process.stderr.write(
    'Error resuming session: Invalid session identifier "' + resumeId + '".\\n',
  );
  process.exit(42);
}
const { sessionId, facts } = outcome;

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const reportedSessionId = stdinText.includes('[MISMATCH_SESSION]')
  ? '99999999-9999-4999-8999-999999999999'
  : sessionId;
const reportedModel = stdinText.includes('[MODEL_DRIFT]')
  ? 'qwen4-max'
  : stdinText.includes('[SUBSCRIPTION_MODEL_PREFIX]')
    ? 'qwen-subscription/qwen4-max'
    : model;

const initTools = stdinText.includes('[NON_EMPTY_INIT_TOOLS]') ? ['bash'] : [];
const initMcpServers = stdinText.includes('[NON_EMPTY_INIT_MCP]') ? [{ name: 'joy-media-live' }] : [];
const initPermissionMode = stdinText.includes('[BAD_PERMISSION_MODE]')
  ? 'bypassPermissions'
  : stdinText.includes('[MISSING_PERMISSION_MODE]')
    ? undefined
    : permMode === 'dont_ask'
      ? 'dontAsk'
      : (permMode ?? 'default');

write({
  type: 'system',
  subtype: 'init',
  session_id: reportedSessionId,
  model: reportedModel,
  tools: initTools,
  mcp_servers: initMcpServers,
  permissionMode: initPermissionMode,
});
write({ type: 'stream_event', session_id: reportedSessionId, event: { type: 'message_start' } });

if (stdinText.includes('[SLOW_TURN]')) {
  await new Promise((r) => setTimeout(r, 10_000));
  process.exit(0);
}
write({
  type: 'stream_event',
  session_id: reportedSessionId,
  event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'INTERNAL_SECRET_THOUGHT' } },
});

if (stdinText.includes('[TRIGGER_TOOL_USE]')) {
  write({
    type: 'assistant',
    session_id: reportedSessionId,
    message: {
      model: reportedModel,
      content: [
        { type: 'tool_use', id: 'tc-bad', name: 'bash', input: { cmd: 'rm -rf .' } },
        { type: 'text', text: 'Tried running tool.' },
      ],
    },
  });
  write({ type: 'result', session_id: reportedSessionId, is_error: false, result: 'Tried running tool.' });
  process.exit(0);
}

if (stdinText.includes('[EMPTY_REPLY]')) {
  write({ type: 'result', session_id: reportedSessionId, is_error: false, result: '' });
  process.exit(0);
}

const reply = stdinText.includes('RECALL')
  ? 'FACTS:' + (facts.length > 0 ? facts.join(',') : 'NONE') + '|MODEL:' + reportedModel
  : 'ACK:' + (facts.length > 0 ? facts.join(',') : 'OK') + '|MODEL:' + reportedModel;

write({
  type: 'stream_event',
  session_id: reportedSessionId,
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } },
});
write({
  type: 'assistant',
  session_id: reportedSessionId,
  message: {
    model: reportedModel,
    content: [
      { type: 'thinking', thinking: 'INTERNAL_SECRET_THOUGHT' },
      { type: 'text', text: reply },
    ],
  },
});
write({ type: 'result', session_id: reportedSessionId, is_error: false, result: reply });
`;

  writeFileSync(scriptPath, source, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'qwen.cmd');
    // Standard npm-style shim pattern resolved directly to `process.execPath` (zero cmd.exe!)
    writeFileSync(cmdPath, `@echo off\r\n"%~dp0\\fake-qwen-cli.mjs" %*\r\n`, 'utf8');
    return { cliPath: cmdPath, auditLogPath, statePath };
  }
  const shPath = join(dir, 'qwen');
  writeFileSync(
    shPath,
    `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('1.0.0-preview.2'); process.exit(0); }\nimport(${JSON.stringify(pathToFileURL(scriptPath).href)});\n`,
    {
      mode: 0o755,
    },
  );
  return { cliPath: shPath, auditLogPath, statePath };
}

/**
 * Writes a genuine `@agentclientprotocol/sdk` JSON-RPC stdio agent peer supporting:
 * - Configurable capabilities (`resume`, `loadSession`, `repliesOnlyEnforced`, `declineResume`).
 * - History replay notifications during `session/load`.
 * - Permission request probe (`[PROBE_PERMISSION]`) and unexpected tool_call probe (`[PROBE_TOOL]`).
 * - Audit log recording negotiated `clientCapabilities`, `mcpServers`, `session/new` calls, etc.
 */
function writeGenuineProtocolPeer(
  dir: string,
  config: {
    readonly supportsResume?: boolean;
    readonly supportsLoadSession?: boolean;
    readonly repliesOnlyEnforced?: boolean;
    readonly declineResume?: boolean;
    readonly replayHistoryText?: string;
    readonly resumeReplayText?: string;
    readonly existingSessionId?: string;
    readonly savedFact?: string;
  },
): { readonly scriptPath: string; readonly auditPath: string } {
  const sdkEntry = pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href;
  const scriptPath = join(dir, `protocol-peer-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const auditPath = join(dir, `protocol-audit-${Math.random().toString(36).slice(2, 8)}.json`);

  const source = `
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkEntry)};

const cfg = ${JSON.stringify(config)};
const auditPath = ${JSON.stringify(auditPath)};
const audit = {
  initializeClientCapabilities: null,
  sessionNewCalls: 0,
  sessionResumeCalls: 0,
  sessionLoadCalls: 0,
  receivedMcpServers: null,
  receivedSessionMeta: null,
  permissionOutcomes: [],
  configuredModel: 'proto-model-1',
};
const saveAudit = () => fs.writeFileSync(auditPath, JSON.stringify(audit, null, 2), 'utf8');

const sessions = new Map();
if (cfg.existingSessionId) {
  sessions.set(cfg.existingSessionId, { facts: cfg.savedFact ? [cfg.savedFact] : [] });
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

const modelConfigOption = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: audit.configuredModel,
  options: [
    { value: 'proto-model-1', name: 'Proto Model 1' },
    { value: 'proto-model-2', name: 'Proto Model 2' },
  ],
});

const agent = acp
  .agent({ name: 'genuine-protocol-peer' })
  .onRequest(acp.methods.agent.initialize, async (ctx) => {
    audit.initializeClientCapabilities = ctx.params.clientCapabilities;
    saveAudit();
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: 'genuine-protocol-peer', version: '1.0.0' },
      agentCapabilities: {
        ...(cfg.supportsLoadSession ? { loadSession: true } : {}),
        sessionCapabilities: {
          ...(cfg.supportsResume ? { resume: {} } : {}),
        },
        ...(cfg.repliesOnlyEnforced
          ? { _meta: { joyMedia: { repliesOnlyEnforced: true } } }
          : {}),
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    audit.sessionNewCalls += 1;
    audit.receivedMcpServers = ctx.params.mcpServers ?? [];
    audit.receivedSessionMeta = ctx.params._meta ?? null;
    saveAudit();
    const sid = 'proto-new-' + audit.sessionNewCalls;
    sessions.set(sid, { facts: [] });
    return { sessionId: sid, configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.resume, async (ctx) => {
    audit.sessionResumeCalls += 1;
    audit.receivedMcpServers = ctx.params.mcpServers ?? [];
    audit.receivedSessionMeta = ctx.params._meta ?? null;
    saveAudit();
    if (cfg.declineResume || !sessions.has(ctx.params.sessionId)) {
      throw acp.RequestError.invalidParams({ sessionId: ctx.params.sessionId }, 'Session not found');
    }
    if (cfg.resumeReplayText) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: cfg.resumeReplayText },
        },
      });
    }
    return { sessionId: ctx.params.sessionId, configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    audit.sessionLoadCalls += 1;
    audit.receivedMcpServers = ctx.params.mcpServers ?? [];
    audit.receivedSessionMeta = ctx.params._meta ?? null;
    saveAudit();
    if (cfg.declineResume || !sessions.has(ctx.params.sessionId)) {
      throw acp.RequestError.invalidParams({ sessionId: ctx.params.sessionId }, 'Session not found');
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
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === 'model') {
      audit.configuredModel = String(ctx.params.value);
      saveAudit();
    }
    return { configOptions: [modelConfigOption()] };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const state = sessions.get(sid) ?? { facts: [] };
    const text = (ctx.params.prompt ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\\n');

    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'HIDDEN_THOUGHT_MUST_NOT_LEAK' },
      },
    });

    if (text.includes('[PROBE_PERMISSION]')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-perm', title: 'Write file', kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      audit.permissionOutcomes.push(perm.outcome.outcome);
      saveAudit();
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'PERM:' + perm.outcome.outcome },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('[PROBE_TOOL]')) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-unexpected',
          title: 'bash',
          kind: 'execute',
          status: 'in_progress',
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Should be rejected' },
        },
      });
      return { stopReason: 'end_turn' };
    }

    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PROTO_REPLY:' + state.facts.join(',') + ':' + audit.configuredModel },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
void agent;
`;
  writeFileSync(scriptPath, source, 'utf8');
  return { scriptPath, auditPath };
}

describe('JoyAcpBridge remote Telegram replies-only continuation & exact resume', () => {
  const tempDirs: string[] = [];
  const bridges: JoyAcpBridge[] = [];
  const dbs: LocalDatabase[] = [];

  afterEach(() => {
    while (bridges.length > 0) {
      bridges.pop()!.dispose();
    }
    while (dbs.length > 0) {
      try {
        dbs.pop()!.close();
      } catch {
        /* already closed */
      }
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore Windows file handle delay */
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'joy-acp-remote-'));
    tempDirs.push(dir);
    return dir;
  }

  function openTestDb(dir: string): LocalDatabase {
    const db = new LocalDatabase({ filePath: join(dir, 'profile.sqlite') });
    dbs.push(db);
    return db;
  }

  it('exposes the audited installed-agent capability matrix and fails closed for unsupported agents', async () => {
    const dir = makeTempDir();
    const db = openTestDb(dir);
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      acpBindings: db.acpBindings,
      listAgentsOptions: { pathDirs: [dir], home: dir, checkAuth: false },
    });
    bridges.push(bridge);

    const listed = await bridge.listAgents();
    const listedQwen = listed.find((a) => a.id === 'qwen');
    const listedGrok = listed.find((a) => a.id === 'grok');
    expect(listedQwen?.remoteCapability).toMatchObject({
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
    });
    expect(listedGrok?.remoteCapability).toMatchObject({
      supportsRemotePlanOnly: false,
      exactResumeSupported: false,
      historyContinuationSupported: false,
    });
    expect(listedGrok?.remoteCapability?.reason.length).toBeGreaterThan(20);

    const qwenCap = bridge.getRemoteCapability('qwen');
    expect(qwenCap).toMatchObject({
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
      toolRestrictionMechanism: 'cli-empty-tools-and-strict-mcp',
    });

    for (const id of [
      'antigravity',
      'grok',
      'kilo',
      'cursor',
      'deepseek',
      'hermes',
      'mistral-vibe',
    ] as const) {
      const cap = getDefaultRemoteCapability(id);
      expect(cap.supportsRemotePlanOnly).toBe(false);
      expect(cap.exactResumeSupported).toBe(false);
      expect(cap.historyContinuationSupported).toBe(false);
      expect(cap.reason.length).toBeGreaterThan(20);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: `run-${id}`,
        requestId: `req-${id}`,
        profileId: 'default',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        agentId: id,
        adapterKind: 'acp-stdio',
        modelId: 'any-model',
        continuationMode: 'history',
        promptText: 'Hello',
      });
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'REMOTE_UNSUPPORTED',
        upstreamStarted: false,
        usageKnown: false,
      });
    }
  });

  it('records verified Qwen desktop bindings, executes replies-only exact resume with empty --tools and strict MCP, and supports reverse phone-to-desktop continuity across restart', async () => {
    const dir = makeTempDir();
    const { cliPath, auditLogPath } = writeFakeQwenCli(dir);
    const db = openTestDb(dir);
    const spawnAudits: CliStreamSpawnAuditInfo[] = [];
    const setWriteApprovalPolicy = vi.fn();
    const fakeLiveMcp = {
      getMcpServerDescriptor: () => ({
        type: 'http' as const,
        name: 'joy-media-live',
        url: 'http://127.0.0.1:41234/mcp',
      }),
      setWriteApprovalPolicy,
    } as unknown as JoyLiveMcpBridge;

    const origTelegramToken = process.env['TELEGRAM_BOT_TOKEN'];
    process.env['TELEGRAM_BOT_TOKEN'] = '123456:FAKE_SECRET_TOKEN_MUST_NOT_LEAK';

    try {
      const bridge1 = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        profileId: () => 'profile-main',
        liveMcpBridge: () => fakeLiveMcp,
        resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
        checkAgentAuth: () => true,
        onRemoteSpawnAudit: (info) => spawnAudits.push(info),
      });
      bridges.push(bridge1);

      const scope = {
        catalogProjectId: 'cat-A',
        timelineProjectId: 'tl-A',
        sessionId: 'sess-A',
        joyCodeIndexRevision: 'rev-1',
        configGeneration: 1,
      };

      // 1. Desktop Qwen turn supplies fact D1 and receives real upstream session ID after synthetic startup.
      const desktopStream1: JoyCodeStreamEvent[] = [];
      const desktopRes1 = await bridge1.prompt(
        {
          requestId: 'desk-1',
          conversationId: 'conv-A',
          agentId: 'qwen',
          promptText: 'REMEMBER:FACT_D1',
          configOverrides: { model: 'qwen3.8-flash', reasoningEffort: 'low' },
          bindingScope: scope,
        },
        { publishStreamEvent: (e) => desktopStream1.push(e) },
      );
      expect(desktopRes1).toEqual({ accepted: true, stopReason: 'end_turn' });

      // Inspect binding: exact mode available, opaque bindingRefId, zero sensitive leaks.
      const inspected = await bridge1.inspectConversationBinding({
        profileId: 'profile-main',
        catalogProjectId: 'cat-A',
        timelineProjectId: 'tl-A',
        sessionId: 'sess-A',
        conversationId: 'conv-A',
        agentId: 'qwen',
        modelId: 'qwen3.8-flash',
        effort: 'low',
      });
      expect(inspected.availableMode).toBe('exact');
      expect(inspected.exactAvailable).toBe(true);
      expect(inspected.binding?.bindingRefId).toMatch(/^acpb_/);
      expect(JSON.stringify(inspected)).not.toContain('550e8400-e29b-41d4-a716-446655440001');
      expect(JSON.stringify(inspected)).not.toContain(dir);

      // 2. Remote Telegram replies-only turn in exact mode recalls FACT_D1 and supplies FACT_P1.
      const remoteRes = await bridge1.runRemotePlanOnlyPrompt({
        remoteRunId: 'remote-run-1',
        requestId: 'tg-req-1',
        profileId: 'profile-main',
        catalogProjectId: 'cat-A',
        timelineProjectId: 'tl-A',
        sessionId: 'sess-A',
        conversationId: 'conv-A',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        effort: 'low',
        continuationMode: 'exact',
        bindingRefId: inspected.binding!.bindingRefId,
        expectedBindingRevision: inspected.binding!.bindingRevision,
        expectedConfigGeneration: 1,
        joyCodeIndexRevision: 'rev-2',
        promptText: 'REMEMBER:FACT_P1 RECALL',
      });

      expect(remoteRes.ok).toBe(true);
      expect(remoteRes.replyText).toBe('FACTS:FACT_D1,FACT_P1|MODEL:qwen3.8-flash');
      expect(remoteRes.replyText).not.toContain('INTERNAL_SECRET_THOUGHT');
      expect(remoteRes.bindingRefId).toBe(inspected.binding!.bindingRefId);
      expect(remoteRes.bindingRevision).toBe(2);
      expect(remoteRes.upstreamStarted).toBe(true);
      expect(remoteRes.usageKnown).toBe(false);
      expect(setWriteApprovalPolicy).not.toHaveBeenCalled();

      // Verify exact spawn arguments & security boundary on the remote turn.
      expect(spawnAudits).toHaveLength(1);
      const spawnAudit = spawnAudits[0]!;
      expect(spawnAudit.usedShellFallback).toBe(false);
      expect(spawnAudit.envKeys).not.toContain('TELEGRAM_BOT_TOKEN');
      const toolsIdx = spawnAudit.args.indexOf('--tools');
      expect(toolsIdx).toBeGreaterThan(-1);
      expect(spawnAudit.args[toolsIdx + 1]).toBe('');
      expect(spawnAudit.args).toContain('--permission-mode');
      expect(spawnAudit.args[spawnAudit.args.indexOf('--permission-mode') + 1]).toBe('dont_ask');
      expect(spawnAudit.args).toContain('--strict-mcp-config');
      expect(spawnAudit.args).toContain('--setting-sources');
      expect(spawnAudit.args[spawnAudit.args.indexOf('--setting-sources') + 1]).toBe('user');
      expect(spawnAudit.args).toContain('--append-system-prompt');
      expect(spawnAudit.args[spawnAudit.args.indexOf('--append-system-prompt') + 1]).toContain(
        'replies-only text mode',
      );
      expect(spawnAudit.args).not.toContain('bypass_permissions');
      expect(spawnAudit.args).not.toContain('--dangerously-skip-permissions');
      expect(spawnAudit.args).not.toContain('--continue');
      expect(spawnAudit.args).not.toContain('-c');

      const auditLines = readFileSync(auditLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const remoteCliAudit = auditLines[1]!;
      expect(remoteCliAudit['toolsVal']).toBe('');
      expect(remoteCliAudit['permMode']).toBe('dont_ask');
      expect(remoteCliAudit['strictMcp']).toBe(true);
      expect(remoteCliAudit['mcpConfig']).toEqual({ mcpServers: {} });
      expect(remoteCliAudit['settingsConfig']).toMatchObject({
        permissions: { deny: ['*'], defaultMode: 'dont_ask' },
        disableAllHooks: true,
        enableAllProjectMcpServers: false,
      });
      expect(remoteCliAudit['hasTelegramEnv']).toBe(false);
      expect(remoteCliAudit['resumeId']).toBe('550e8400-e29b-41d4-a716-446655440001');

      // 3. Cold restart (new JoyAcpBridge + reopened SQLite): next desktop turn seamlessly recalls FACT_P1!
      bridge1.dispose();
      const desktopStream2: JoyCodeStreamEvent[] = [];
      const bridge2 = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        profileId: () => 'profile-main',
        resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
        checkAgentAuth: () => true,
      });
      bridges.push(bridge2);

      const desktopRes2 = await bridge2.prompt(
        {
          requestId: 'desk-2',
          conversationId: 'conv-A',
          agentId: 'qwen',
          promptText: 'RECALL',
          configOverrides: { model: 'qwen3.8-flash', reasoningEffort: 'low' },
          bindingScope: scope,
        },
        { publishStreamEvent: (e) => desktopStream2.push(e) },
      );
      expect(desktopRes2).toEqual({ accepted: true, stopReason: 'end_turn' });
      const desktopText2 = desktopStream2
        .filter(
          (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
            e.type === 'part' && e.kind === 'text',
        )
        .map((e) => e.text)
        .join('');
      expect(desktopText2).toBe('FACTS:FACT_D1,FACT_P1|MODEL:qwen3.8-flash');
    } finally {
      if (origTelegramToken === undefined) delete process.env['TELEGRAM_BOT_TOKEN'];
      else process.env['TELEGRAM_BOT_TOKEN'] = origTelegramToken;
    }
  });

  it('rejects synthetic desktop IDs, fails closed on declined/mismatched resume, model drift, unexpected tool use, empty answer, and supports history opt-in + scoped cancel', async () => {
    const dir = makeTempDir();
    const { cliPath } = writeFakeQwenCli(dir);
    const db = openTestDb(dir);

    let authReady = true;
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      acpBindings: db.acpBindings,
      profileId: () => 'profile-1',
      resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
      checkAgentAuth: () => authReady,
    });
    bridges.push(bridge);

    // Synthetic-only desktop turn MUST NOT create an exact binding.
    await bridge.prompt(
      {
        requestId: 'desk-synth',
        conversationId: 'conv-synth',
        agentId: 'qwen',
        promptText: '[SYNTHETIC_ONLY] hello',
        configOverrides: { model: 'qwen3.8-flash' },
        bindingScope: {
          catalogProjectId: 'cat-1',
          timelineProjectId: 'tl-1',
          sessionId: 'sess-synth',
        },
      },
      { publishStreamEvent: () => {} },
    );
    const synthInspect = await bridge.inspectConversationBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-synth',
      conversationId: 'conv-synth',
      agentId: 'qwen',
      modelId: 'qwen3.8-flash',
    });
    expect(synthInspect.availableMode).toBe('history');
    expect(synthInspect.exactAvailable).toBe(false);
    expect(synthInspect.binding).toBeUndefined();
    expect(synthInspect.configGeneration).toBe(1);

    // History opt-in starts a fresh context and binds the newly verified upstream session ID
    // even if a legacy caller passes expectedConfigGeneration: 0 (normalized to 1).
    const histRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'hist-1',
      requestId: 'req-hist-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-synth',
      conversationId: 'conv-synth',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      expectedConfigGeneration: 0,
      historyContextText: 'Prior fact: REMEMBER:LEGACY_FACT',
      promptText: 'RECALL',
    });
    expect(histRes.ok).toBe(true);
    expect(histRes.replyText).toBe('FACTS:LEGACY_FACT|MODEL:qwen3.8-flash');
    expect(histRes.bindingRefId).toMatch(/^acpb_/);
    expect(db.acpBindings.getByRefId(histRes.bindingRefId!)?.configGeneration).toBe(1);

    // Exact resume failure: non-existent upstream session -> EXACT_RESUME_FAILED (no silent new session).
    const bogusBinding = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-missing',
      conversationId: 'conv-missing',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      upstreamSessionId: '550e8400-e29b-41d4-a716-999999999999',
      modelId: 'qwen3.8-flash',
      workspaceCwd: dir,
      continuationMode: 'exact',
    });
    const declinedRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'declined-1',
      requestId: 'req-dec-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-missing',
      conversationId: 'conv-missing',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: bogusBinding.bindingRefId,
      promptText: 'RECALL',
    });
    expect(declinedRes).toMatchObject({ ok: false, errorCode: 'EXACT_RESUME_FAILED' });

    // Mismatched session_id returned on resume -> EXACT_RESUME_MISMATCH + quarantines binding.
    const mismatchRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'mismatch-1',
      requestId: 'req-mis-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-synth',
      conversationId: 'conv-synth',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: histRes.bindingRefId!,
      promptText: '[MISMATCH_SESSION]',
    });
    expect(mismatchRes).toMatchObject({ ok: false, errorCode: 'EXACT_RESUME_MISMATCH' });
    expect(db.acpBindings.getByRefId(histRes.bindingRefId!)?.status).toBe('quarantined');

    // Model drift -> MODEL_MISMATCH.
    const driftRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'drift-1',
      requestId: 'req-drift-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-drift',
      conversationId: 'conv-drift',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: '[MODEL_DRIFT]',
    });
    expect(driftRes).toMatchObject({ ok: false, errorCode: 'MODEL_MISMATCH' });

    // Model-attempted tool_use with empty init.tools: [] -> refuses THAT turn with REMOTE_POLICY_VIOLATION
    // and quarantines the killed mid-tool-call exact binding so subsequent exact turns fail closed.
    const toolTurnSeed = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'tool-seed-1',
      requestId: 'req-tool-seed-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-tool',
      conversationId: 'conv-tool',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'REMEMBER:KEEP_ALIVE',
    });
    expect(toolTurnSeed.ok).toBe(true);
    expect(toolTurnSeed.bindingRefId).toMatch(/^acpb_/);

    const toolRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'tool-1',
      requestId: 'req-tool-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-tool',
      conversationId: 'conv-tool',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: toolTurnSeed.bindingRefId!,
      promptText: '[TRIGGER_TOOL_USE]',
    });
    expect(toolRes).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_POLICY_VIOLATION',
      error: 'Telegram runs in replies-only mode — tool or edit requests stay on desktop.',
    });
    expect(db.acpBindings.getByRefId(toolTurnSeed.bindingRefId!)?.status).toBe('quarantined');
    expect(db.acpBindings.getByRefId(toolTurnSeed.bindingRefId!)?.turnState).toBe('idle');

    // Subsequent exact turn on the quarantined binding fails closed instead of resuming a killed mid-tool-call session.
    const afterRefusedTool = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'tool-after-1',
      requestId: 'req-tool-after-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-tool',
      conversationId: 'conv-tool',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: toolTurnSeed.bindingRefId!,
      promptText: 'RECALL',
    });
    expect(afterRefusedTool).toMatchObject({
      ok: false,
      errorCode: 'BINDING_QUARANTINED',
    });

    // Timeline-editing mode (remoteSystemPromptOverride present) also quarantines unexpected tool_use and returns mode-aware copy.
    const editToolSeed = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'edit-tool-seed-1',
      requestId: 'req-edit-tool-seed-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-edit-tool',
      conversationId: 'conv-edit-tool',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'REMEMBER:EDIT_SCOPE',
    });
    expect(editToolSeed.ok).toBe(true);
    const editToolRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'edit-tool-1',
      requestId: 'req-edit-tool-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-edit-tool',
      conversationId: 'conv-edit-tool',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: editToolSeed.bindingRefId!,
      remoteSystemPromptOverride: 'Strict JSON edit plan only; never invoke agent tools.',
      promptText: '[TRIGGER_TOOL_USE]',
    });
    expect(editToolRes).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_POLICY_VIOLATION',
      error:
        'Remote Telegram turns cannot execute agent tools directly. No agent tools were allowed.',
    });
    expect(db.acpBindings.getByRefId(editToolSeed.bindingRefId!)?.status).toBe('quarantined');

    // Non-empty init.tools (true runtime policy breach) -> REMOTE_POLICY_VIOLATION AND quarantines binding!
    const initToolsSeed = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'init-tools-seed-1',
      requestId: 'req-init-tools-seed-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-init-tools',
      conversationId: 'conv-init-tools',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'REMEMBER:INIT_TOOLS',
    });
    expect(initToolsSeed.ok).toBe(true);
    const initToolsBreachRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'tool-breach-1',
      requestId: 'req-tool-breach-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-init-tools',
      conversationId: 'conv-init-tools',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: initToolsSeed.bindingRefId!,
      promptText: '[NON_EMPTY_INIT_TOOLS]',
    });
    expect(initToolsBreachRes).toMatchObject({ ok: false, errorCode: 'REMOTE_POLICY_VIOLATION' });
    expect(db.acpBindings.getByRefId(initToolsSeed.bindingRefId!)?.status).toBe('quarantined');

    // Empty reply -> EMPTY_ANSWER (never fake success).
    const emptyRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'empty-1',
      requestId: 'req-empty-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-empty',
      conversationId: 'conv-empty',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: '[EMPTY_REPLY]',
    });
    expect(emptyRes).toMatchObject({ ok: false, errorCode: 'EMPTY_ANSWER' });

    // Unauthenticated agent fails closed before spawn.
    authReady = false;
    const unauthRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'unauth-1',
      requestId: 'req-unauth-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-unauth',
      conversationId: 'conv-unauth',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'Hello',
    });
    expect(unauthRes).toMatchObject({
      ok: false,
      errorCode: 'AGENT_NOT_AUTHENTICATED',
      upstreamStarted: false,
    });
    authReady = true;

    // Scoped cancel kills owned child tree and blocks concurrent overlapping turn until cleanup finishes.
    const slowTurn = bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'slow-1',
      requestId: 'req-slow-1',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-slow',
      conversationId: 'conv-slow',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: '[SLOW_TURN]',
    });

    // Wait briefly for child process to start.
    await new Promise((r) => setTimeout(r, 250));

    // Concurrent remote turn on same conversation fails closed with CONCURRENT_SESSION_BUSY.
    const busyRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'slow-2',
      requestId: 'req-slow-2',
      profileId: 'profile-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-slow',
      conversationId: 'conv-slow',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'Overlap attempt',
    });
    expect(busyRes).toMatchObject({
      ok: false,
      errorCode: 'CONCURRENT_SESSION_BUSY',
      upstreamStarted: false,
    });

    // Wrong requestId does not cancel; matching remoteRunId + requestId cancels cleanly.
    expect(
      await bridge.cancelRemotePrompt({ remoteRunId: 'slow-1', requestId: 'wrong-req' }),
    ).toEqual({
      cancelled: false,
    });
    expect(
      await bridge.cancelRemotePrompt({ remoteRunId: 'slow-1', requestId: 'req-slow-1' }),
    ).toEqual({
      cancelled: true,
    });
    const slowResult = await slowTurn;
    expect(slowResult).toMatchObject({
      ok: false,
      stopReason: 'cancelled',
      errorCode: 'CANCELLED',
    });
  });

  it('exercises genuine JSON-RPC AgentSession protocol: exact session/resume, loadSession replay suppression, permission auto-deny, and fail-closed on missing capabilities or tool restriction', async () => {
    const dir = makeTempDir();
    const db = openTestDb(dir);

    const verifiedAcpCap = {
      agentId: 'codex' as const,
      adapterKind: 'acp-stdio' as const,
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
      toolRestrictionMechanism: 'acp-verified-replies-only' as const,
      reason: 'Test verified native ACP peer.',
    };

    const persistedBinding = db.acpBindings.upsertVerifiedBinding({
      profileId: 'profile-proto',
      catalogProjectId: 'cat-proto',
      timelineProjectId: 'tl-proto',
      sessionId: 'sess-proto',
      conversationId: 'conv-proto',
      agentId: 'codex',
      adapterKind: 'acp-stdio',
      upstreamSessionId: 'proto-upstream-777',
      modelId: 'proto-model-2',
      workspaceCwd: dir,
      continuationMode: 'exact',
    });

    // Case 1: Genuine session/resume with verified repliesOnlyEnforced + restricted client capabilities
    // + replay/greeting suppression during session/resume + permission auto-reject.
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsResume: true,
        repliesOnlyEnforced: true,
        existingSessionId: 'proto-upstream-777',
        savedFact: 'ALPHA_42',
        resumeReplayText: 'RESUME_REPLAY_GREETING_MUST_NOT_LEAK',
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-resume-1',
        requestId: 'req-proto-1',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: 'Recall saved fact',
      });
      expect(res.ok).toBe(true);
      expect(res.replyText).toBe('PROTO_REPLY:ALPHA_42:proto-model-2');
      expect(res.replyText).not.toContain('HIDDEN_THOUGHT_MUST_NOT_LEAK');
      expect(res.replyText).not.toContain('RESUME_REPLAY_GREETING_MUST_NOT_LEAK');

      const audit = JSON.parse(readFileSync(peer.auditPath, 'utf8')) as Record<string, unknown>;
      expect(audit['sessionResumeCalls']).toBe(1);
      expect(audit['sessionNewCalls']).toBe(0);
      expect(audit['receivedMcpServers']).toEqual([]);
      expect(audit['initializeClientCapabilities']).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: false },
        session: { notices: {} },
      });

      // Permission request in remotePlanOnly mode MUST auto-reject ('cancelled').
      const permRes = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-perm-1',
        requestId: 'req-proto-perm',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: '[PROBE_PERMISSION]',
      });
      expect(permRes.ok).toBe(true);
      expect(permRes.replyText).toBe('PERM:cancelled');
    }

    // Case 2: Genuine session/load suppresses replay chunks from remote answer output.
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsLoadSession: true,
        repliesOnlyEnforced: true,
        existingSessionId: 'proto-upstream-777',
        savedFact: 'BETA_99',
        replayHistoryText: 'OLD_REPLAY_CHUNK_MUST_NOT_APPEAR',
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-load-1',
        requestId: 'req-proto-load',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: 'Continue after load',
      });
      expect(res.ok).toBe(true);
      expect(res.replyText).toBe('PROTO_REPLY:BETA_99:proto-model-2');
      expect(res.replyText).not.toContain('OLD_REPLAY_CHUNK_MUST_NOT_APPEAR');

      const audit = JSON.parse(readFileSync(peer.auditPath, 'utf8')) as Record<string, unknown>;
      expect(audit['sessionLoadCalls']).toBe(1);
      expect(audit['sessionNewCalls']).toBe(0);
    }

    // Case 3: Declined session/resume fails closed with EXACT_RESUME_FAILED and ZERO session/new calls!
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsResume: true,
        repliesOnlyEnforced: true,
        declineResume: true,
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-decline-1',
        requestId: 'req-proto-decline',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: 'Must not fall back to session/new',
      });
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'EXACT_RESUME_FAILED',
        upstreamStarted: false,
      });
      const audit = JSON.parse(readFileSync(peer.auditPath, 'utf8')) as Record<string, unknown>;
      expect(audit['sessionResumeCalls']).toBe(1);
      expect(audit['sessionNewCalls']).toBe(0);
    }

    // Case 4: Agent missing resume/load capabilities fails closed with EXACT_RESUME_UNSUPPORTED (0 session/new calls).
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsResume: false,
        supportsLoadSession: false,
        repliesOnlyEnforced: true,
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-nocap-1',
        requestId: 'req-proto-nocap',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: 'No resume cap',
      });
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'EXACT_RESUME_UNSUPPORTED',
        upstreamStarted: false,
      });
      const audit = JSON.parse(readFileSync(peer.auditPath, 'utf8')) as Record<string, unknown>;
      expect(audit['sessionNewCalls']).toBe(0);
    }

    // Case 5: Agent NOT advertising verified replies-only tool restriction fails closed BEFORE session/new or prompt!
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsResume: true,
        repliesOnlyEnforced: false,
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-unrestricted-1',
        requestId: 'req-proto-unrestricted',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'history',
        promptText: 'Must reject unrestricted agent',
      });
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'REMOTE_UNSUPPORTED',
        upstreamStarted: false,
      });
      expect(existsSync(peer.auditPath)).toBe(true);
      const audit = JSON.parse(readFileSync(peer.auditPath, 'utf8')) as Record<string, unknown>;
      expect(audit['sessionNewCalls']).toBe(0);
      expect(audit['sessionResumeCalls']).toBe(0);
    }

    // Case 6: Unexpected tool_call emitted during remote ACP turn -> REMOTE_POLICY_VIOLATION + quarantines binding.
    {
      const peer = writeGenuineProtocolPeer(dir, {
        supportsResume: true,
        repliesOnlyEnforced: true,
        existingSessionId: 'proto-upstream-777',
      });
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: db.acpBindings,
        resolveSpawnOverride: () => ({ command: process.execPath, args: [peer.scriptPath] }),
        resolveRemoteCapability: () => verifiedAcpCap,
        checkAgentAuth: () => true,
      });
      bridges.push(bridge);

      const res = await bridge.runRemotePlanOnlyPrompt({
        remoteRunId: 'proto-tool-1',
        requestId: 'req-proto-tool',
        profileId: 'profile-proto',
        catalogProjectId: 'cat-proto',
        timelineProjectId: 'tl-proto',
        sessionId: 'sess-proto',
        conversationId: 'conv-proto',
        agentId: 'codex',
        adapterKind: 'acp-stdio',
        modelId: 'proto-model-2',
        continuationMode: 'exact',
        bindingRefId: persistedBinding.bindingRefId,
        promptText: '[PROBE_TOOL]',
      });
      expect(res).toMatchObject({ ok: false, errorCode: 'REMOTE_POLICY_VIOLATION' });
      expect(db.acpBindings.getByRefId(persistedBinding.bindingRefId)?.status).toBe('quarantined');
    }
  });

  it('canonicalizes qwen-subscription/ model slugs across desktop binding capture and remote exact resume', async () => {
    const dir = makeTempDir();
    const { cliPath } = writeFakeQwenCli(dir);
    const db = openTestDb(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      acpBindings: db.acpBindings,
      profileId: () => 'profile-qwen-norm',
      resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
      checkAgentAuth: () => true,
    });
    bridges.push(bridge);

    // Desktop turn observes subscription-prefixed model `qwen-subscription/qwen4-max` with no explicit override.
    const deskRes = await bridge.prompt(
      {
        requestId: 'desk-norm-1',
        conversationId: 'conv-norm-1',
        agentId: 'qwen',
        promptText: '[SUBSCRIPTION_MODEL_PREFIX] REMEMBER:NORM_FACT',
        bindingScope: {
          catalogProjectId: 'cat-norm',
          timelineProjectId: 'tl-norm',
          sessionId: 'sess-norm',
        },
      },
      { publishStreamEvent: () => {} },
    );
    expect(deskRes).toEqual({ accepted: true, stopReason: 'end_turn' });

    const inspected = await bridge.inspectConversationBinding({
      profileId: 'profile-qwen-norm',
      catalogProjectId: 'cat-norm',
      timelineProjectId: 'tl-norm',
      sessionId: 'sess-norm',
      conversationId: 'conv-norm-1',
      agentId: 'qwen',
      modelId: 'qwen4-max',
    });
    expect(inspected.availableMode).toBe('exact');
    expect(inspected.binding?.modelId).toBe('qwen4-max');

    // Remote exact turn pinned to `qwen4-max` succeeds cleanly even when CLI echoes `qwen-subscription/qwen4-max`.
    const remoteRes = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'remote-norm-1',
      requestId: 'req-norm-1',
      profileId: 'profile-qwen-norm',
      catalogProjectId: 'cat-norm',
      timelineProjectId: 'tl-norm',
      sessionId: 'sess-norm',
      conversationId: 'conv-norm-1',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen4-max',
      continuationMode: 'exact',
      bindingRefId: inspected.binding!.bindingRefId,
      expectedBindingRevision: inspected.binding!.bindingRevision,
      expectedConfigGeneration: 1,
      promptText: '[SUBSCRIPTION_MODEL_PREFIX] RECALL',
    });
    expect(remoteRes.ok).toBe(true);
    expect(remoteRes.modelId).toBe('qwen4-max');
    expect(remoteRes.replyText).toBe('FACTS:NORM_FACT|MODEL:qwen-subscription/qwen4-max');
  });

  it('routes parentRemoteRunId cancellation to an active step-2 child run while leaving unrelated sessions running', async () => {
    const dir = makeTempDir();
    const { cliPath } = writeFakeQwenCli(dir);
    const db = openTestDb(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      acpBindings: db.acpBindings,
      profileId: () => 'profile-parent-cancel',
      resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
      checkAgentAuth: () => true,
    });
    bridges.push(bridge);

    // Step 1 finishes quickly with child ID `<parent>_s1`.
    const step1 = await bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'parent-run-42_s1',
      parentRemoteRunId: 'parent-run-42',
      requestId: 'req-parent-42',
      profileId: 'profile-parent-cancel',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-p42',
      conversationId: 'conv-p42',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'REMEMBER:STEP1_OK',
    });
    expect(step1.ok).toBe(true);

    // Step 2 starts with child ID `<parent>_s2` alongside an unrelated fast/slow session on another conversation.
    const step2 = bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'parent-run-42_s2',
      parentRemoteRunId: 'parent-run-42',
      requestId: 'req-parent-42',
      profileId: 'profile-parent-cancel',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-p42',
      conversationId: 'conv-p42',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'exact',
      bindingRefId: step1.bindingRefId!,
      promptText: '[SLOW_TURN]',
    });

    const unrelated = bridge.runRemotePlanOnlyPrompt({
      remoteRunId: 'unrelated-run_s1',
      parentRemoteRunId: 'unrelated-run',
      requestId: 'req-unrelated',
      profileId: 'profile-parent-cancel',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-other',
      conversationId: 'conv-other',
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      continuationMode: 'history',
      promptText: 'REMEMBER:UNRELATED_OK',
    });

    await new Promise((r) => setTimeout(r, 250));

    // Wrong requestId or conversationId with matching parentRemoteRunId MUST NOT cancel.
    expect(
      await bridge.cancelRemotePrompt({
        remoteRunId: 'parent-run-42',
        requestId: 'wrong-req',
        conversationId: 'conv-p42',
      }),
    ).toEqual({ cancelled: false });
    expect(
      await bridge.cancelRemotePrompt({
        remoteRunId: 'parent-run-42',
        requestId: 'req-parent-42',
        conversationId: 'conv-other',
      }),
    ).toEqual({ cancelled: false });

    // Matching parent runId cancels the active `_s2` child cleanly.
    expect(
      await bridge.cancelRemotePrompt({
        remoteRunId: 'parent-run-42',
        requestId: 'req-parent-42',
        conversationId: 'conv-p42',
      }),
    ).toEqual({ cancelled: true });

    const [step2Res, unrelatedRes] = await Promise.all([step2, unrelated]);
    expect(step2Res).toMatchObject({
      ok: false,
      stopReason: 'cancelled',
      errorCode: 'CANCELLED',
    });
    expect(unrelatedRes.ok).toBe(true);
    expect(unrelatedRes.replyText).toBe('ACK:UNRELATED_OK|MODEL:qwen3.8-flash');
  });
});
