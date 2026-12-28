import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../../store/local-database.js';
import { isBackgroundToolResultStillRunning } from './cli-stream-adapter.js';
import { createJoyAcpBridge } from './joy-acp-bridge.js';

const require = createRequire(import.meta.url);

function writeConfigurableQwenFixture(dir: string): {
  readonly cliPath: string;
} {
  const scriptPath = join(dir, 'qwen-phase1-fixture.mjs');
  const source = `
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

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
const sid = resumeId ?? randomUUID();
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const baseInit = {
  type: 'system',
  subtype: 'init',
  session_id: sid,
  model,
  tools: [],
  mcp_servers: [],
  permissionMode: 'dontAsk',
};

if (stdinText.includes('[CASE:MISSING_TOOLS]')) {
  const { tools: _t, ...rest } = baseInit;
  write(rest);
} else if (stdinText.includes('[CASE:NON_ARRAY_TOOLS]')) {
  write({ ...baseInit, tools: 'none' });
} else if (stdinText.includes('[CASE:MISSING_MCP]')) {
  const { mcp_servers: _m, ...rest } = baseInit;
  write(rest);
} else if (stdinText.includes('[CASE:NON_ARRAY_MCP]')) {
  write({ ...baseInit, mcp_servers: {} });
} else if (stdinText.includes('[CASE:MISSING_PERM]')) {
  const { permissionMode: _p, ...rest } = baseInit;
  write(rest);
} else if (stdinText.includes('[CASE:BAD_PERM]')) {
  write({ ...baseInit, permissionMode: 'bypassPermissions' });
} else if (stdinText.includes('[CASE:CONTRADICTORY_PERM]')) {
  write({ ...baseInit, permissionMode: 'dontAsk', permission_mode: 'auto' });
} else if (stdinText.includes('[CASE:PERM_ESCALATE_MID_TURN]')) {
  write(baseInit);
  write({ type: 'system', subtype: 'status', session_id: sid, permissionMode: 'bypassPermissions' });
} else if (stdinText.includes('[CASE:MISSING_MODEL]')) {
  const { model: _mod, ...rest } = baseInit;
  write(rest);
} else if (stdinText.includes('[CASE:MASKED_MODEL_DRIFT]')) {
  write(baseInit);
  write({
    type: 'assistant',
    session_id: sid,
    message: { model: 'qwen4-max', content: [{ type: 'text', text: 'Drifted reply' }] },
  });
  write({ type: 'result', session_id: sid, model, is_error: false, result: 'Drifted reply' });
  process.exit(0);
} else if (stdinText.includes('[CASE:ABSENT_INIT]')) {
  // Emit output directly without system.init
} else if (stdinText.includes('[CASE:LATE_INIT]')) {
  write({
    type: 'stream_event',
    session_id: sid,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Too early!' } },
  });
  write(baseInit);
} else if (stdinText.includes('[CASE:DUPLICATE_INIT]')) {
  write(baseInit);
  write(baseInit);
} else if (stdinText.includes('[CASE:MID_SESSION_DRIFT]')) {
  write(baseInit);
  write({
    type: 'assistant',
    session_id: '550e8400-e29b-41d4-a716-446655449999',
    message: { model, content: [{ type: 'text', text: 'Wrong session mid-turn' }] },
  });
  process.exit(0);
} else if (stdinText.includes('[CASE:STREAM_TOOL_BLOCK]')) {
  write(baseInit);
  write({
    type: 'stream_event',
    session_id: sid,
    event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'bash' } },
  });
  process.exit(0);
} else if (stdinText.includes('[CASE:USER_TOOL_RESULT]')) {
  write(baseInit);
  write({
    type: 'user',
    session_id: sid,
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'pwned' }] },
  });
  process.exit(0);
} else if (stdinText.includes('[CASE:SNAKE_DONT_ASK]')) {
  write({ ...baseInit, permissionMode: undefined, permission_mode: 'dont_ask' });
} else {
  write(baseInit);
}

write({
  type: 'assistant',
  session_id: sid,
  message: { model, content: [{ type: 'text', text: 'SAFE_OK_REPLY' }] },
});
write({ type: 'result', session_id: sid, is_error: false, result: 'SAFE_OK_REPLY' });
`;
  writeFileSync(scriptPath, source, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'qwen.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"%~dp0\\qwen-phase1-fixture.mjs" %*\r\n`, 'utf8');
    return { cliPath: cmdPath };
  }
  const shPath = join(dir, 'qwen');
  writeFileSync(
    shPath,
    `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('1.0.0-preview.2'); process.exit(0); }\nimport(${JSON.stringify(pathToFileURL(scriptPath).href)});\n`,
    { mode: 0o755 },
  );
  return { cliPath: shPath };
}

function writeProtocolPeerModelCheck(
  dir: string,
  mode: 'omit-model-config' | 'mid-turn-drift' | 'valid',
): string {
  const sdkEntry = pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href;
  const scriptPath = join(dir, `peer-${mode}.mjs`);
  const source = `
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkEntry)};

const mode = ${JSON.stringify(mode)};
let currentModel = 'proto-model-1';
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const modelOpt = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: currentModel,
  options: [
    { value: 'proto-model-1', name: 'Proto Model 1' },
    { value: 'proto-model-2', name: 'Proto Model 2' },
  ],
});

const agent = acp
  .agent({ name: 'phase1-peer' })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'phase1-peer', version: '1.0.0' },
    agentCapabilities: {
      sessionCapabilities: { resume: {} },
      _meta: { joyMedia: { repliesOnlyEnforced: true } },
    },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: 'proto-sess-1',
    configOptions: mode === 'omit-model-config' ? [] : [modelOpt()],
  }))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === 'model') currentModel = String(ctx.params.value);
    return { configOptions: mode === 'omit-model-config' ? [] : [modelOpt()] };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    if (mode === 'mid-turn-drift') {
      currentModel = 'proto-model-2';
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [modelOpt()],
        },
      });
    }
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PEER_REPLY' },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
await agent.closed;
`;
  writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

describe('Phase 1 hardening: tool/MCP evidence, model identity, and per-attempt init state machine', () => {
  const dirs: string[] = [];
  const dbs: LocalDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()?.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setupBridge() {
    const dir = mkdtempSync(join(tmpdir(), 'joy-phase1-hardening-'));
    dirs.push(dir);
    const db = new LocalDatabase({ filePath: join(dir, 'local.sqlite3') });
    dbs.push(db);
    const { cliPath } = writeConfigurableQwenFixture(dir);
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      acpBindings: db.acpBindings,
      resolveCliPath: (id) => (id === 'qwen' ? cliPath : null),
      checkAgentAuth: () => true,
    });
    return { dir, db, bridge };
  }

  const baseReq = (tag: string, idx: number) => ({
    remoteRunId: `run-${idx}`,
    requestId: `req-${idx}`,
    profileId: 'prof-1',
    catalogProjectId: 'cat-1',
    timelineProjectId: 'tl-1',
    sessionId: 'sess-1',
    conversationId: `conv-${idx}`,
    agentId: 'qwen' as const,
    adapterKind: 'cli-stream-json' as const,
    modelId: 'qwen3.8-flash',
    continuationMode: 'history' as const,
    promptText: `Check ${tag}`,
  });

  it('rejects every missing, malformed, permissive, or mid-turn escalated tool/MCP/permission evidence case', async () => {
    const { bridge } = setupBridge();
    try {
      const negativeCases = [
        '[CASE:MISSING_TOOLS]',
        '[CASE:NON_ARRAY_TOOLS]',
        '[CASE:MISSING_MCP]',
        '[CASE:NON_ARRAY_MCP]',
        '[CASE:MISSING_PERM]',
        '[CASE:BAD_PERM]',
        '[CASE:CONTRADICTORY_PERM]',
        '[CASE:PERM_ESCALATE_MID_TURN]',
        '[CASE:STREAM_TOOL_BLOCK]',
        '[CASE:USER_TOOL_RESULT]',
      ];
      for (let i = 0; i < negativeCases.length; i++) {
        const res = await bridge.runRemotePlanOnlyPrompt(baseReq(negativeCases[i]!, i));
        expect(res.ok, `${negativeCases[i]} must fail closed`).toBe(false);
        expect(res.errorCode, `${negativeCases[i]} code`).toBe('REMOTE_POLICY_VIOLATION');
        expect(res.replyText).toBeUndefined();
        expect(res.usageKnown).toBe(false);
      }

      // Positive: accepts both camelCase `dontAsk` (real Qwen 1.0.0-preview.2) and snake_case `dont_ask`.
      const okCamel = await bridge.runRemotePlanOnlyPrompt(baseReq('[CASE:OK]', 100));
      expect(okCamel.ok).toBe(true);
      expect(okCamel.replyText).toBe('SAFE_OK_REPLY');

      const okSnake = await bridge.runRemotePlanOnlyPrompt(baseReq('[CASE:SNAKE_DONT_ASK]', 101));
      expect(okSnake.ok).toBe(true);
      expect(okSnake.replyText).toBe('SAFE_OK_REPLY');
    } finally {
      bridge.dispose();
    }
  });

  it('rejects missing model identity, default/unknown model pins, and mid-turn masked model drift', async () => {
    const { bridge } = setupBridge();
    try {
      const missingModel = await bridge.runRemotePlanOnlyPrompt(
        baseReq('[CASE:MISSING_MODEL]', 201),
      );
      expect(missingModel.ok).toBe(false);
      expect(missingModel.errorCode).toBe('MODEL_MISMATCH');
      expect(missingModel.replyText).toBeUndefined();

      const maskedDrift = await bridge.runRemotePlanOnlyPrompt(
        baseReq('[CASE:MASKED_MODEL_DRIFT]', 202),
      );
      expect(maskedDrift.ok).toBe(false);
      expect(maskedDrift.errorCode).toBe('MODEL_MISMATCH');
      expect(maskedDrift.replyText).toBeUndefined();

      const ambiguousPin = await bridge.runRemotePlanOnlyPrompt({
        ...baseReq('[CASE:OK]', 203),
        modelId: 'default',
      });
      expect(ambiguousPin.ok).toBe(false);
      expect(ambiguousPin.errorCode).toBe('MODEL_MISMATCH');
      expect(ambiguousPin.upstreamStarted).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it('enforces explicit per-attempt init state machine and quarantines exact binding on protocol violation', async () => {
    const { db, bridge } = setupBridge();
    try {
      const initCases = ['[CASE:ABSENT_INIT]', '[CASE:LATE_INIT]', '[CASE:DUPLICATE_INIT]'];
      for (let i = 0; i < initCases.length; i++) {
        const res = await bridge.runRemotePlanOnlyPrompt(baseReq(initCases[i]!, 300 + i));
        expect(res.ok, `${initCases[i]} must fail closed`).toBe(false);
        expect(res.errorCode).toBe('REMOTE_POLICY_VIOLATION');
        expect(res.replyText).toBeUndefined();
      }

      // Seed an exact binding and verify mid-turn session drift fails closed and quarantines it.
      const saved = db.acpBindings.upsertVerifiedBinding({
        profileId: 'prof-1',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-exact',
        conversationId: 'conv-exact',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        upstreamSessionId: '550e8400-e29b-41d4-a716-446655449901',
        modelId: 'qwen3.8-flash',
        workspaceCwd: tmpdir(),
        continuationMode: 'exact',
        configGeneration: 1,
      });

      const drifted = await bridge.runRemotePlanOnlyPrompt({
        ...baseReq('[CASE:MID_SESSION_DRIFT]', 350),
        sessionId: 'sess-exact',
        conversationId: 'conv-exact',
        continuationMode: 'exact',
        bindingRefId: saved.bindingRefId,
        expectedBindingRevision: saved.bindingRevision,
        expectedConfigGeneration: 1,
      });
      expect(drifted.ok).toBe(false);
      expect(drifted.errorCode).toBe('EXACT_RESUME_MISMATCH');
      expect(db.acpBindings.getByRefId(saved.bindingRefId)?.status).toBe('quarantined');
    } finally {
      bridge.dispose();
    }
  });

  it('requires affirmative model confirmation and rejects mid-turn model drift on native ACP JSON-RPC peers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-phase1-acp-peer-'));
    dirs.push(dir);
    const omitScript = writeProtocolPeerModelCheck(dir, 'omit-model-config');
    const driftScript = writeProtocolPeerModelCheck(dir, 'mid-turn-drift');
    const validScript = writeProtocolPeerModelCheck(dir, 'valid');

    const runPeer = async (scriptPath: string, runIdx: number) => {
      const bridge = createJoyAcpBridge({
        cwd: () => dir,
        checkAgentAuth: () => true,
        resolveRemoteCapability: () => ({
          agentId: 'kilo',
          adapterKind: 'acp-stdio',
          supportsRemotePlanOnly: true,
          exactResumeSupported: true,
          historyContinuationSupported: true,
          toolRestrictionMechanism: 'acp-verified-replies-only',
          reason: 'Test peer',
        }),
        resolveSpawnOverride: () => ({
          command: process.execPath,
          args: [scriptPath],
        }),
      });
      try {
        return await bridge.runRemotePlanOnlyPrompt({
          remoteRunId: `peer-run-${runIdx}`,
          requestId: `peer-req-${runIdx}`,
          profileId: 'prof-1',
          catalogProjectId: 'cat-1',
          timelineProjectId: 'tl-1',
          sessionId: 'sess-peer',
          conversationId: `conv-peer-${runIdx}`,
          agentId: 'kilo',
          adapterKind: 'acp-stdio',
          modelId: 'proto-model-1',
          continuationMode: 'history',
          promptText: 'Hello peer',
        });
      } finally {
        bridge.dispose();
      }
    };

    const omitted = await runPeer(omitScript, 1);
    expect(omitted.ok).toBe(false);
    expect(omitted.errorCode).toBe('MODEL_MISMATCH');
    expect(omitted.upstreamStarted).toBe(false);

    const drifted = await runPeer(driftScript, 2);
    expect(drifted.ok).toBe(false);
    expect(drifted.errorCode).toBe('MODEL_MISMATCH');

    const valid = await runPeer(validScript, 3);
    expect(valid.ok).toBe(true);
    expect(valid.replyText).toBe('PEER_REPLY');
  });

  it('BUG-P11-JC-07: keeps background shell tool calls in_progress until child process actually exits', () => {
    // Live PID reported in background shell output -> still running (must NOT emit completed)
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: true,
        rawOutput: 'Command started in background (PID 42424): node render.mjs --all --out frames',
        checkPidAlive: (pid) => pid === 42424,
      }),
    ).toBe(true);

    // Same PID after process exit -> completed
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: true,
        rawOutput: 'Command started in background (PID 42424): node render.mjs --all --out frames',
        checkPidAlive: () => false,
      }),
    ).toBe(false);

    // Background start message without PID or exit code -> still running
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        rawOutput: 'Running in background: node render.mjs --all --out frames',
      }),
    ).toBe(true);

    // Background output explicitly reporting exit code 0 -> completed
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: true,
        rawOutput: 'Background task exited with exit code 0',
      }),
    ).toBe(false);

    // Ordinary foreground command output -> completed
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        rawOutput: 'Rendered 720 frames successfully.',
      }),
    ).toBe(false);

    // Ordinary foreground command whose stdout happens to mention a live PID -> MUST NOT stall
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        rawOutput: `TaskList result: node.exe pid: ${process.pid} (completed)`,
        checkPidAlive: () => true,
      }),
    ).toBe(false);

    // Background command that explicitly reports exit even with a PID present -> completed
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: true,
        rawOutput: 'Background task PID 42424 exited with exit code 0',
        checkPidAlive: () => true,
      }),
    ).toBe(false);

    // Non-shell tools (Read / Grep) returning text mentioning "still running" or "background process" -> completed immediately
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        toolName: 'Read',
        rawOutput:
          '// Check if background process is still running before exit\nRunning in background',
      }),
    ).toBe(false);
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        toolName: 'Grep',
        rawOutput: 'src/cli.ts:12: background process still running',
      }),
    ).toBe(false);
    // Even for a shell tool without requestedBackground, bare "still running" or "background process" does not stall
    expect(
      isBackgroundToolResultStillRunning({
        requestedBackground: false,
        toolName: 'Bash',
        rawOutput: 'grep match: background process is still running',
      }),
    ).toBe(false);
  });
});
