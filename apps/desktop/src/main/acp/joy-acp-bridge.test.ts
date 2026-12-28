import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import type { JoyCodeStreamEvent } from '@joy-media/joy-agent-engine/desktop-stream';
import { AgentRequestRegistry, cancelWhenPageGoes } from '../agent-requests.js';
import { createDesktopSkillCoordinator } from '../agent-skill-session.js';
import {
  attachTelegramEditorWindowLifecycle,
  createTrustedMainWindowDelivery,
} from '../trusted-window-delivery.js';
import { createAcpDailiesBroker } from './acp-dailies-broker.js';
import { attachDesktopSkillWindowLifecycle } from './joy-live-mcp-bridge.js';
import {
  buildAcpPerTurnSkillBlock,
  createJoyAcpBridge,
  mapAcpPlanToJoySteps,
  type AcpBridgeUiEvent,
  type JoyAcpBridge,
} from './joy-acp-bridge.js';
import {
  evaluateProtectedProjectFileAccess,
  isProtectedProjectStorageCommand,
  isProtectedProjectStoragePath,
  keyFileRules,
  parseAgyModelsOutput,
  parseLineModelsOutput,
  readCodexModelsConfig,
  readDeepSeekHarnessModelsConfig,
  readGrokModelsConfig,
  readKiloAuthConfig,
  readKiloModelsConfig,
  readQwenAuthConfig,
  resolveAcpConfigOptionValue,
} from './vendor/openfilm/agents.js';
import { CliStreamSession } from './cli-stream-adapter.js';

/**
 * Writes a real Node ESM mock ACP stdio agent script using `@agentclientprotocol/sdk` into `dir`.
 * Supports modes via prompt text:
 * - normal: emits plan + thought + tool_call + tool_call_update + agent_message_chunk
 * - `trigger-joyproj-fs`: attempts `fs/write_text_file` on `demo.joyproj`
 * - `trigger-sqlite-perm`: requests permission to edit `project.sqlite-wal`
 * - `trigger-interactive-perm`: requests permission for a safe `joy_edit` tool call
 * - `trigger-long-turn`: waits for `_session/steering` or `session/cancel`
 */
const require = createRequire(import.meta.url);

function writeMockAcpAgentScript(dir: string): string {
  const sdkEntry = pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href;
  const scriptPath = join(dir, 'mock-acp-agent.mjs');
  const source = `
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkEntry)};

let activeCancel = null;
let steeredTexts = [];
let receivedMcpServers = [];
let lastConfiguredModel = 'mock-pro';

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

acp
  .agent({ name: 'mock-acp-agent' })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
    agentCapabilities: {
      promptCapabilities: { image: true },
      sessionCapabilities: { delete: true },
    },
    _meta: { steering: { supported: true } },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    receivedMcpServers = ctx.params.mcpServers ?? [];
    return {
      sessionId: 'mock-sess-1',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'mock-pro',
          options: [
            { value: 'mock-pro', name: 'Mock Pro' },
            { value: 'mock-fast', name: 'Mock Fast' },
          ],
        },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === 'model') {
      lastConfiguredModel = String(ctx.params.value);
    }
    return {
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: lastConfiguredModel,
          options: [
            { value: 'mock-pro', name: 'Mock Pro' },
            { value: 'mock-fast', name: 'Mock Fast' },
          ],
        },
      ],
    };
  })
  .onRequest('_session/steering', (p) => p, async (ctx) => {
    const blocks = ctx.params?.prompt ?? [];
    const text = blocks.map((b) => b.text ?? '').join(' ');
    steeredTexts.push(text);
    return { outcome: 'injected' };
  })
  .onNotification(acp.methods.agent.session.cancel, () => {
    if (activeCancel) activeCancel();
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sessionId = ctx.params.sessionId;
    const text = (ctx.params.prompt ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\\n');

    if (text.includes('trigger-joyproj-fs')) {
      let rejected = '';
      try {
        await ctx.client.request(acp.methods.client.fs.writeTextFile, {
          sessionId,
          path: 'C:/Projects/demo.joyproj/project.sqlite',
          content: 'corrupt',
        });
      } catch (err) {
        rejected = err?.message ?? String(err);
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'FS_REJECTED:' + rejected },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-sqlite-perm-reject-always')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-bad-sqlite-2',
          title: 'Write project.sqlite',
          kind: 'edit',
          locations: [{ path: 'C:/Projects/demo.joyproj/project.sqlite' }],
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny-always', name: 'Never allow', kind: 'reject_always' },
        ],
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'PERM_OUTCOME:' + perm.outcome.outcome + ':' + (perm.outcome.optionId ?? ''),
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-sqlite-perm-no-reject')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-bad-sqlite-3',
          title: 'Write project.sqlite',
          kind: 'edit',
          locations: [{ path: 'C:/Projects/demo.joyproj/project.sqlite' }],
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'PERM_OUTCOME:' + perm.outcome.outcome + ':' + (perm.outcome.optionId ?? ''),
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-sqlite-perm')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-bad-sqlite',
          title: 'Write project.sqlite-wal',
          kind: 'edit',
          locations: [{ path: 'C:/Projects/demo.joyproj/project.sqlite-wal' }],
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'PERM_OUTCOME:' + perm.outcome.outcome + ':' + (perm.outcome.optionId ?? ''),
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-interactive-perm-reject-always')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-safe-edit-ra',
          title: 'joy_edit trim clip',
          kind: 'edit',
        },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-always-1', name: 'Deny always', kind: 'reject_always' },
        ],
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'INTERACTIVE:' + perm.outcome.outcome + ':' + (perm.outcome.optionId ?? ''),
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-interactive-perm')) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-safe-edit',
          title: 'joy_edit trim clip',
          kind: 'edit',
        },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'INTERACTIVE:' + perm.outcome.outcome + ':' + (perm.outcome.optionId ?? ''),
          },
        },
      });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('trigger-long-turn')) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Working on long turn...' },
        },
      });
      let cancelled = false;
      await new Promise((resolve) => {
        activeCancel = () => {
          cancelled = true;
          resolve();
        };
        setTimeout(resolve, 400);
      });
      activeCancel = null;
      if (cancelled) {
        return { stopReason: 'cancelled' };
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'STEERED:' + steeredTexts.join('|') },
        },
      });
      return { stopReason: 'end_turn' };
    }

    // Standard full turn: plan + thought + tool_call + tool_call_update + message chunk
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect live timeline', status: 'completed', priority: 'high' },
          { content: 'Generate intro title scene', status: 'in_progress', priority: 'high' },
          { content: 'Verify Persian RTL render', status: 'pending', priority: 'medium' },
        ],
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Inspecting project clips first.' },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-inspect-1',
        title: 'joy_project_inspect',
        kind: 'read',
        status: 'in_progress',
        rawInput: { projectId: 'p1' },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-inspect-1',
        status: 'completed',
        rawOutput: { clipsCount: 3, mcpCount: receivedMcpServers.length },
      },
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Done (' + lastConfiguredModel + ')! سلام دنیا — ready for review.',
        },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
`;
  writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

describe('JoyAcpBridge + vendored OpenFilm ACP harness (WP-1.2)', () => {
  const tempDirs: string[] = [];
  const bridges: JoyAcpBridge[] = [];

  afterEach(() => {
    while (bridges.length > 0) {
      bridges.pop()!.dispose();
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore transient Windows handle release delay */
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'joy-acp-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('discovers installed CLIs via listAgents gracefully without bundled optional adapters', async () => {
    const binDir = makeTempDir();
    const fakeName = process.platform === 'win32' ? 'qwen.cmd' : 'qwen';
    const fakeCli = join(binDir, fakeName);
    writeFileSync(
      fakeCli,
      process.platform === 'win32' ? '@echo off\r\necho 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n',
      {
        mode: 0o755,
      },
    );

    const bridge = createJoyAcpBridge({
      cwd: () => binDir,
      listAgentsOptions: { pathDirs: [binDir], home: binDir, checkAuth: false },
    });
    bridges.push(bridge);

    const agents = await bridge.listAgents();
    expect(agents.length).toBeGreaterThanOrEqual(19);
    const qwen = agents.find((a) => a.id === 'qwen');
    expect(qwen?.installed).toBe(true);
    const claude = agents.find((a) => a.id === 'claude');
    expect(claude).toBeDefined();
    // Must not crash even though @agentclientprotocol/claude-agent-acp is not bundled
    expect(claude?.name).toBe('Claude Code');
  });

  it('detects Qwen and Kilo local auth configs and parses agy models output without reading secrets', () => {
    const fakeHome = makeTempDir();
    expect(readQwenAuthConfig(fakeHome).hasAuth).toBe(false);
    expect(readKiloAuthConfig(fakeHome).hasAuth).toBe(false);

    mkdirSync(join(fakeHome, '.qwen'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.qwen', 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'qwen-subscription' } } }),
    );
    expect(readQwenAuthConfig(fakeHome)).toEqual({
      hasAuth: true,
      selectedType: 'qwen-subscription',
    });

    mkdirSync(join(fakeHome, '.local', 'share', 'kilo'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.local', 'share', 'kilo', 'auth.json'),
      JSON.stringify({ kilo: { type: 'oauth' } }),
    );
    expect(readKiloAuthConfig(fakeHome)).toEqual({ hasAuth: true });

    const parsed = parseAgyModelsOutput(
      'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-carbon-medium\tGemini Carbon (Medium)\n',
    );
    expect(parsed).toEqual([
      { value: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
      { value: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
    ]);
  });

  it('discovers cached models and configured defaults for Codex, Grok, and Kilo CLIs', () => {
    const fakeHome = makeTempDir();

    // Codex cache + config.toml
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-6.1-terra"\n');
    writeFileSync(
      join(fakeHome, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list' },
          { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
          { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list' },
        ],
      }),
    );
    expect(readCodexModelsConfig(fakeHome)).toEqual({
      defaultModel: 'gpt-6.1-terra',
      models: [
        { value: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
        { value: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
      ],
    });

    // Grok cache + config.toml
    mkdirSync(join(fakeHome, '.grok'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.grok', 'models_cache.json'),
      JSON.stringify({
        models: {
          'grok-4.7': { info: { id: 'grok-4.7', name: 'Grok 4.7', hidden: false } },
          'grok-secret': { info: { id: 'grok-secret', name: 'Hidden', hidden: true } },
          'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', hidden: false } },
        },
      }),
    );
    expect(readGrokModelsConfig(fakeHome)).toEqual({
      hasAuth: true,
      defaultModel: 'grok-4.7',
      models: [
        { value: 'grok-4.7', name: 'Grok 4.7' },
        { value: 'grok-4.6', name: 'Grok 4.6' },
      ],
    });

    // Kilo local cache returns ALL models (aliases first, then remaining models A-Z, no artificial cap)
    mkdirSync(join(fakeHome, '.cache', 'kilo'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.cache', 'kilo', 'models.json'),
      JSON.stringify({
        kilo: {
          models: {
            '~x-ai/grok-latest': { name: 'xAI: Grok Latest' },
            '~anthropic/claude-sonnet-latest': { name: 'Anthropic: Claude Sonnet Latest' },
            'anthropic/claude-sonnet-4.6': { name: 'Anthropic: Claude Sonnet 4.6' },
            'meta/muse-spark-1.3': { name: 'Muse Spark 1.3' },
            'qwen/qwen3-30b': { name: 'Qwen: Qwen3 30B' },
          },
        },
      }),
    );
    const kiloModels = readKiloModelsConfig(fakeHome);
    expect(kiloModels.defaultModel).toBe('kilo/~anthropic/claude-sonnet-latest');
    expect(kiloModels.models.map((m) => m.value)).toEqual([
      'kilo/~anthropic/claude-sonnet-latest',
      'kilo/~x-ai/grok-latest',
      'kilo/anthropic/claude-sonnet-4.6',
      'kilo/meta/muse-spark-1.3',
      'kilo/qwen/qwen3-30b',
    ]);

    // DeepSeek Harness desktop profile YAML model discovery
    mkdirSync(join(fakeHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      [
        '- id: llm',
        '  config:',
        '    providers:',
        '      nvidia:',
        '        apiKey: should-be-ignored',
        '        models:',
        '          - id: deepseek-ai/deepseek-v4.1-flash',
        '            name: DeepSeek V4.1 Flash',
        '          - id: z-ai/glm-5.3-flash',
        '            name: GLM-5.3-Flash',
        '- id: agent-default-model',
        '  config:',
        '    model: z-ai/glm-5.3-flash',
      ].join('\n'),
    );
    expect(readDeepSeekHarnessModelsConfig(fakeHome)).toEqual({
      hasAuth: true,
      defaultModel: 'z-ai/glm-5.3-flash',
      models: [
        { value: 'deepseek-ai/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { value: 'z-ai/glm-5.3-flash', name: 'GLM-5.3-Flash' },
      ],
    });

    // Line-delimited OpenCode CLI model output
    expect(
      parseLineModelsOutput(
        'openrouter/meta/llama\nopencode/big-pickle\nopenrouter/~x-ai/grok-latest\n',
      ),
    ).toEqual([
      { value: 'opencode/big-pickle', name: 'opencode/big-pickle' },
      { value: 'openrouter/~x-ai/grok-latest', name: 'openrouter/~x-ai/grok-latest' },
      { value: 'openrouter/meta/llama', name: 'openrouter/meta/llama' },
    ]);
  });

  it('enforces keyFileRules denying direct writes to .joyproj and .sqlite* files with MCP guidance', () => {
    const rules = keyFileRules(
      ['D:\\Users\\Example\\.joy-media'],
      ['D:\\Projects\\MyFilm'],
      'win32',
    );
    expect(rules).toEqual(
      expect.arrayContaining([
        'Write(**/*.joyproj)',
        'Edit(**/*.joyproj)',
        'Write(**/*.sqlite*)',
        'Edit(**/*.sqlite*)',
        'Write(**/*.joy-lock)',
      ]),
    );

    expect(isProtectedProjectStoragePath('C:\\Projects\\clip.joyproj\\project.sqlite')).toBe(true);
    expect(isProtectedProjectStoragePath('/tmp/test.sqlite-wal')).toBe(true);
    expect(isProtectedProjectStoragePath('/tmp/scene/index.html')).toBe(false);
    expect(isProtectedProjectStorageCommand('sqlite3 project.sqlite "DELETE FROM clips"')).toBe(
      true,
    );
    expect(isProtectedProjectStorageCommand('echo hi > demo.joyproj')).toBe(true);
    expect(isProtectedProjectStorageCommand('ls -la')).toBe(false);

    const verdict = evaluateProtectedProjectFileAccess('C:/Projects/demo.joyproj', 'write');
    expect(verdict.blocked).toBe(true);
    expect(verdict.code).toBe('KEY_FILE_RULE_BLOCKED');
    expect(verdict.reason).toContain('joy_edit');
    expect(verdict.reason).toContain('joy_scene_write_html');
  });

  it('streams prompt chunks, maps ACP plan -> update_plan_steps, and tracks tool_call + tool_call_update via mock ACP stdio process', async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    const streamEvents: JoyCodeStreamEvent[] = [];
    const uiEvents: AcpBridgeUiEvent[] = [];

    const result = await bridge.prompt(
      {
        requestId: 'req-1',
        conversationId: 'conv-1',
        agentId: 'codex',
        promptText: 'Build an intro title scene',
        pointedRefs: [
          {
            kind: 'clip',
            ordinal: 1,
            label: 'Clip: intro',
            clipId: 'clip-1',
            trackId: 'track-v1',
            startUs: 0,
            durationUs: 5_000_000,
          },
        ],
      },
      {
        publishStreamEvent: (ev) => streamEvents.push(ev),
        publishUiEvent: (ev) => uiEvents.push(ev),
      },
    );

    expect(result).toEqual({ accepted: true, stopReason: 'end_turn' });

    // Stream event sequence: accepted -> plan tool-ready -> thought summary -> tool-ready -> text part -> terminal completed
    expect(streamEvents[0]?.type).toBe('accepted');
    expect(streamEvents.at(-1)).toMatchObject({ type: 'terminal', status: 'completed' });

    const textParts = streamEvents
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(textParts).toContain('سلام دنیا');

    const thoughtParts = streamEvents.filter(
      (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
        e.type === 'part' && e.kind === 'summary',
    );
    expect(thoughtParts.length).toBeGreaterThanOrEqual(1);

    // Plan mapping
    const planEvent = uiEvents.find((e) => e.kind === 'update_plan_steps');
    expect(planEvent).toBeDefined();
    expect(planEvent?.kind === 'update_plan_steps' && planEvent.steps).toEqual([
      { id: 'plan-step-1', title: 'Inspect live timeline', status: 'done' },
      { id: 'plan-step-2', title: 'Generate intro title scene', status: 'in_progress' },
      { id: 'plan-step-3', title: 'Verify Persian RTL render', status: 'pending' },
    ]);

    // Tool call + tool_call_update
    const toolCallEvent = uiEvents.find((e) => e.kind === 'tool-call');
    const toolUpdateEvent = uiEvents.find((e) => e.kind === 'tool-call-update');
    expect(toolCallEvent?.kind === 'tool-call' && toolCallEvent.toolCall.title).toBe(
      'joy_project_inspect',
    );
    expect(toolUpdateEvent?.kind === 'tool-call-update' && toolUpdateEvent.toolCall.status).toBe(
      'completed',
    );
  });

  it('blocks runtime fs/write_text_file and permission requests targeting .joyproj / .sqlite files', async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    // 1. Direct fs/write_text_file on .joyproj/project.sqlite
    const fsStream: JoyCodeStreamEvent[] = [];
    const fsUi: AcpBridgeUiEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-fs',
        conversationId: 'conv-guard',
        agentId: 'claude',
        promptText: 'trigger-joyproj-fs',
      },
      {
        publishStreamEvent: (ev) => fsStream.push(ev),
        publishUiEvent: (ev) => fsUi.push(ev),
      },
    );
    const fsReply = fsStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(fsReply).toContain('FS_REJECTED:');
    expect(fsReply).toContain('joy_edit');
    expect(fsUi.some((e) => e.kind === 'protected-file-rejected')).toBe(true);

    // 2. Permission request targeting project.sqlite-wal -> selects reject_once (NOT cancelled!) so turn continues cleanly
    const permStream: JoyCodeStreamEvent[] = [];
    const permUi: AcpBridgeUiEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-perm-bad',
        conversationId: 'conv-guard',
        agentId: 'claude',
        promptText: 'trigger-sqlite-perm',
      },
      {
        publishStreamEvent: (ev) => permStream.push(ev),
        publishUiEvent: (ev) => permUi.push(ev),
      },
    );
    const permReply = permStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(permReply).toContain('PERM_OUTCOME:selected:deny');
    expect(permUi.some((e) => e.kind === 'permission-request')).toBe(false);
    expect(permUi.some((e) => e.kind === 'protected-file-rejected')).toBe(true);
  });

  it('supports interactive permission resolution, mid-turn steer, and cancel', async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    // 1. Interactive permission resolution (allow_once)
    const permStream: JoyCodeStreamEvent[] = [];
    const permPromise = bridge.prompt(
      {
        requestId: 'req-perm-ok',
        conversationId: 'conv-ctrl',
        agentId: 'codex',
        promptText: 'trigger-interactive-perm',
      },
      {
        publishStreamEvent: (ev) => permStream.push(ev),
        publishUiEvent: (ev) => {
          if (ev.kind === 'permission-request') {
            void bridge.resolvePermission({
              permissionId: ev.permissionId,
              outcome: 'allow_once',
            });
          }
        },
      },
    );
    await permPromise;
    const permText = permStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(permText).toBe('INTERACTIVE:selected:allow-1');

    // 2. Mid-turn steer
    const steerStream: JoyCodeStreamEvent[] = [];
    const steerTurn = bridge.prompt(
      {
        requestId: 'req-steer',
        conversationId: 'conv-ctrl',
        agentId: 'codex',
        promptText: 'trigger-long-turn',
      },
      {
        publishStreamEvent: (ev) => {
          steerStream.push(ev);
          if (ev.type === 'part' && ev.kind === 'summary') {
            void bridge.steer({ conversationId: 'conv-ctrl', text: 'Switch to 9:16 vertical' });
          }
        },
      },
    );
    const steerRes = await steerTurn;
    expect(steerRes.stopReason).toBe('end_turn');
    const steerReply = steerStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(steerReply).toContain('STEERED:Switch to 9:16 vertical');

    // 3. Cancel active turn cleanly
    const cancelStream: JoyCodeStreamEvent[] = [];
    const cancelTurn = bridge.prompt(
      {
        requestId: 'req-cancel',
        conversationId: 'conv-ctrl',
        agentId: 'codex',
        promptText: 'trigger-long-turn',
      },
      {
        publishStreamEvent: (ev) => {
          cancelStream.push(ev);
          if (ev.type === 'part' && ev.kind === 'summary') {
            void bridge.cancel({ conversationId: 'conv-ctrl' });
          }
        },
      },
    );
    const cancelRes = await cancelTurn;
    expect(cancelRes.stopReason).toBe('cancelled');
    expect(cancelStream.at(-1)).toMatchObject({ type: 'terminal', status: 'cancelled' });
  });

  it('maps plan statuses accurately including edge cases', () => {
    const steps = mapAcpPlanToJoySteps([
      { content: 'Step A', status: 'completed' },
      { content: 'Step B', status: 'in_progress' },
      { content: 'Step C', status: 'failed' },
      { content: 'Step D', status: 'pending' },
    ]);
    expect(steps.map((s) => s.status)).toEqual(['done', 'in_progress', 'failed', 'pending']);
  });

  it('forwards configOverrides.model end-to-end and normalizes DeepSeek JSON-tuple & Antigravity model IDs', async () => {
    const dshOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["nvidia","z-ai/glm-5.3-flash"]', name: 'GLM-5.3-Flash' },
        ],
      },
    ] as const;
    expect(resolveAcpConfigOptionValue(dshOptions, 'model', 'deepseek-v4-flash')).toEqual({
      resolvedConfigId: 'model',
      resolvedValue: '["deepseek-official","deepseek-v4-flash"]',
    });
    expect(resolveAcpConfigOptionValue(dshOptions, 'model', 'z-ai/glm-5.3-flash')).toEqual({
      resolvedConfigId: 'model',
      resolvedValue: '["nvidia","z-ai/glm-5.3-flash"]',
    });

    const agyOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
      },
    ] as const;
    expect(resolveAcpConfigOptionValue(agyOptions, 'model', 'gemini-4-neon-medium')).toEqual({
      resolvedConfigId: 'model',
      resolvedValue: 'gemini-4-neon-medium',
    });

    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    const streamEvents: JoyCodeStreamEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-model-1',
        conversationId: 'conv-model',
        agentId: 'grok',
        promptText: 'Verify selected model',
        configOverrides: { model: 'mock-fast' },
      },
      { publishStreamEvent: (ev) => streamEvents.push(ev) },
    );

    const text = streamEvents
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(text).toContain('Done (mock-fast)!');
  });

  it('returns stopReason cancelled (without error) when cancel is called with forceStop: true', async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    const streamEvents: JoyCodeStreamEvent[] = [];
    const turn = bridge.prompt(
      {
        requestId: 'req-force-stop',
        conversationId: 'conv-force-stop',
        agentId: 'codex',
        promptText: 'trigger-long-turn',
      },
      {
        publishStreamEvent: (ev) => {
          streamEvents.push(ev);
          if (ev.type === 'part' && ev.kind === 'summary') {
            void bridge.cancel({ conversationId: 'conv-force-stop', forceStop: true });
          }
        },
      },
    );
    const res = await turn;
    expect(res).toEqual({ accepted: true, stopReason: 'cancelled' });
    expect(streamEvents.at(-1)).toMatchObject({ type: 'terminal', status: 'cancelled' });
  });

  it('preserves verified upstream session_id across forceStop cancel so the next turn passes --resume (BUG-DESKTOP-v123-09)', async () => {
    const binDir = makeTempDir();
    const argsLogFile = join(binDir, 'spawn-args.jsonl');
    const mockQwenJs = join(binDir, 'mock-qwen-resume.js');
    const sessionUuid = '11111111-2222-4333-8444-555555555555';
    writeFileSync(
      mockQwenJs,
      [
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify(args) + "\\n");`,
        'const resumeIdx = args.indexOf("--resume");',
        'const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;',
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        `write({ type: "system", subtype: "init", session_id: resumedId || ${JSON.stringify(sessionUuid)} });`,
        'if (!resumedId) {',
        '  write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Built v122" } } });',
        '  setTimeout(() => process.exit(0), 15000);',
        '} else {',
        '  write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Reused " + resumedId } } });',
        '  write({ type: "result", subtype: "success", is_error: false, result: "Reused " + resumedId });',
        '}',
      ].join('\n'),
      'utf8',
    );
    const cliEntry = process.platform === 'win32' ? join(binDir, 'qwen.cmd') : join(binDir, 'qwen');
    if (process.platform === 'win32') {
      writeFileSync(cliEntry, `@echo off\r\n"%~dp0\\mock-qwen-resume.js" %*\r\n`, 'utf8');
    } else {
      writeFileSync(
        cliEntry,
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(mockQwenJs).href)});\n`,
        { mode: 0o755 },
      );
    }
    const bridge = createJoyAcpBridge({
      cwd: () => binDir,
      resolveCliPath: (id) => (id === 'qwen' ? cliEntry : null),
    });
    bridges.push(bridge);

    // Turn 1 starts, emits session_id, then user clicks Stop (forceStop: true)
    const t1 = bridge.prompt(
      {
        requestId: 'r1',
        conversationId: 'conv-keep-ctx',
        agentId: 'qwen',
        promptText: 'Build v122',
      },
      {
        publishStreamEvent: (ev) => {
          if (ev.type === 'part' && ev.kind === 'text') {
            void bridge.cancel({ conversationId: 'conv-keep-ctx', forceStop: true });
          }
        },
      },
    );
    const r1 = await t1;
    expect(r1).toEqual({ accepted: true, stopReason: 'cancelled' });

    // Turn 2 in same thread must resume sessionUuid instead of cold-resetting
    const t2Text: string[] = [];
    const r2 = await bridge.prompt(
      {
        requestId: 'r2',
        conversationId: 'conv-keep-ctx',
        agentId: 'qwen',
        promptText: 'Reuse build/v122',
      },
      {
        publishStreamEvent: (ev) => {
          if (ev.type === 'part' && ev.kind === 'text') t2Text.push(ev.text);
        },
      },
    );
    expect(r2).toEqual({ accepted: true, stopReason: 'end_turn' });
    expect(t2Text.join('')).toContain(`Reused ${sessionUuid}`);
  });

  it('streams partial stream_event deltas live in CliStreamSession with --include-partial-messages and --model without duplicate assistant text', async () => {
    const binDir = makeTempDir();
    const mockQwenJs = join(binDir, 'mock-qwen.js');
    writeFileSync(
      mockQwenJs,
      [
        'const args = process.argv.slice(2);',
        'const hasPartial = args.includes("--include-partial-messages");',
        'const modelIdx = args.indexOf("--model");',
        'const model = modelIdx >= 0 ? args[modelIdx + 1] : "none";',
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'write({ type: "stream_event", event: { type: "message_start" }, session_id: "qwen-sess-42" });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Checking " } } });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "flags." } } });',
        'write({ type: "assistant", message: { content: [{ type: "thinking", thinking: "Checking flags." }] } });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: `from ${model} (partial=${hasPartial})` } } });',
        'write({ type: "assistant", message: { content: [{ type: "text", text: `Hello from ${model} (partial=${hasPartial})` }] } });',
        'write({ type: "result", subtype: "success", is_error: false, result: `Hello from ${model} (partial=${hasPartial})` });',
      ].join('\n'),
      'utf8',
    );
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, 'qwen.cmd'), `@echo off\r\n"%~dp0\\mock-qwen.js" %*\r\n`, 'utf8');
    } else {
      writeFileSync(
        join(binDir, 'qwen'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(mockQwenJs).href)});\n`,
        { mode: 0o755 },
      );
    }

    const origPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}${process.platform === 'win32' ? ';' : ':'}${origPath ?? ''}`;
    try {
      const updates: Array<Record<string, unknown>> = [];
      const session = new CliStreamSession({
        agent: 'qwen',
        cwd: binDir,
        onUpdate: (u) => updates.push(u),
      });
      await session.start();
      await session.setConfigOption('model', 'qwen3.8-flash');
      const stopReason = await session.prompt([{ type: 'text', text: 'Say hello' }]);
      expect(stopReason).toBe('end_turn');

      const thoughts = updates
        .filter((u) => u['sessionUpdate'] === 'agent_thought_chunk')
        .map((u) => (u['content'] as { text: string }).text);
      expect(thoughts).toEqual(['Checking ', 'flags.']);

      const texts = updates
        .filter((u) => u['sessionUpdate'] === 'agent_message_chunk')
        .map((u) => (u['content'] as { text: string }).text);
      expect(texts).toEqual(['Hello ', 'from qwen3.8-flash (partial=true)']);
    } finally {
      process.env['PATH'] = origPath;
    }
  });

  it('inserts a paragraph break between consecutive streamed messages across tool turns (BUG-14)', async () => {
    const binDir = makeTempDir();
    const mockQwenJs = join(binDir, 'mock-qwen-multi.js');
    writeFileSync(
      mockQwenJs,
      [
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'write({ type: "stream_event", event: { type: "message_start" }, session_id: "qwen-multi-1" });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "I will inspect now." } } });',
        'write({ type: "assistant", message: { content: [{ type: "text", text: "I will inspect now." }, { type: "tool_use", id: "t1", name: "joy_project_inspect", input: {} }] } });',
        'write({ type: "stream_event", event: { type: "message_stop" } });',
        'write({ type: "stream_event", event: { type: "message_start" } });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "The live inspection succeeded." } } });',
        'write({ type: "assistant", message: { content: [{ type: "text", text: "The live inspection succeeded." }] } });',
        'write({ type: "result", subtype: "success", is_error: false, result: "The live inspection succeeded." });',
      ].join('\n'),
      'utf8',
    );
    if (process.platform === 'win32') {
      writeFileSync(
        join(binDir, 'qwen.cmd'),
        `@echo off\r\n"${process.execPath}" "%~dp0\\mock-qwen-multi.js" %*\r\n`,
        'utf8',
      );
    } else {
      writeFileSync(
        join(binDir, 'qwen'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(mockQwenJs).href)});\n`,
        { mode: 0o755 },
      );
    }

    const origPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}${process.platform === 'win32' ? ';' : ':'}${origPath ?? ''}`;
    try {
      const updates: Array<Record<string, unknown>> = [];
      const session = new CliStreamSession({
        agent: 'qwen',
        cwd: binDir,
        onUpdate: (u) => updates.push(u),
      });
      await session.start();
      await session.prompt([{ type: 'text', text: 'Inspect' }]);
      const combined = updates
        .filter((u) => u['sessionUpdate'] === 'agent_message_chunk')
        .map((u) => (u['content'] as { text: string }).text)
        .join('');
      expect(combined).toBe('I will inspect now.\n\nThe live inspection succeeded.');
    } finally {
      process.env['PATH'] = origPath;
    }
  });

  it('parses qwen --list-models output and forwards selected model + reasoningEffort flags to qwen CLI', async () => {
    const { parseQwenListModelsOutput } = await import('./joy-acp-bridge.js');
    expect(
      parseQwenListModelsOutput(
        'MODEL\nQwen4-Max (qwen-subscription/qwen4-max)\nQwen3.8-Max (qwen-subscription/qwen3.8-max)\nQwen3.8-Flash (qwen-subscription/qwen3.8-flash)\n',
      ),
    ).toEqual([
      { value: 'qwen4-max', name: 'Qwen4-Max' },
      { value: 'qwen3.8-max', name: 'Qwen3.8-Max' },
      { value: 'qwen3.8-flash', name: 'Qwen3.8-Flash' },
    ]);

    const binDir = makeTempDir();
    const mockQwenArgsJs = join(binDir, 'mock-qwen-args.js');
    writeFileSync(
      mockQwenArgsJs,
      [
        'const argv = process.argv.slice(2).join(" ");',
        'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: argv }) + "\\n");',
      ].join('\n'),
      'utf8',
    );
    if (process.platform === 'win32') {
      writeFileSync(
        join(binDir, 'qwen.cmd'),
        `@echo off\r\n"${process.execPath}" "%~dp0\\mock-qwen-args.js" %*\r\n`,
        'utf8',
      );
    } else {
      writeFileSync(
        join(binDir, 'qwen'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(mockQwenArgsJs).href)});\n`,
        { mode: 0o755 },
      );
    }

    const origPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}${process.platform === 'win32' ? ';' : ':'}${origPath ?? ''}`;
    try {
      const updates: Array<Record<string, unknown>> = [];
      const session = new CliStreamSession({
        agent: 'qwen',
        cwd: binDir,
        onUpdate: (u) => updates.push(u),
      });
      await session.start();
      await session.setConfigOption('model', 'qwen3.8-max');
      await session.setConfigOption('reasoningEffort', 'medium');
      await session.prompt([{ type: 'text', text: 'Check args' }]);
      const firstArgs = updates
        .filter((u) => u['sessionUpdate'] === 'agent_message_chunk')
        .map((u) => (u['content'] as { text: string }).text)
        .join('');
      expect(firstArgs).toContain('--model qwen3.8-max');
      expect(firstArgs).toContain('--reasoning-effort medium');

      updates.length = 0;
      await session.setConfigOption('reasoningEffort', 'off');
      await session.prompt([{ type: 'text', text: 'Check off' }]);
      const offArgs = updates
        .filter((u) => u['sessionUpdate'] === 'agent_message_chunk')
        .map((u) => (u['content'] as { text: string }).text)
        .join('');
      expect(offArgs).toContain('--thinking disabled');
    } finally {
      process.env['PATH'] = origPath;
    }
  });

  it('builds intentional read-only ACP per-turn creative guidance with English default, opt-in Persian/RTL, 3D clamp/hold/loop, and zero noise on trims', () => {
    const persianTitle = buildAcpPerTurnSkillBlock('Add a Persian title.');
    expect(persianTitle).toContain(
      '[JOY Creative Skill Context (read-only; cannot expand MCP permissions)]',
    );
    expect(persianTitle).toContain('Default new copy/design to English');
    expect(persianTitle).toContain('Persian/RTL (opt-in)');
    expect(persianTitle).not.toContain('3D staging:');

    const persianSov = buildAcpPerTurnSkillBlock('به فارسی یک تیتر بنویس');
    expect(persianSov).toContain('Default new copy/design to English');
    expect(persianSov).toContain('Persian/RTL (opt-in)');

    const persianPromptDefaultEn = buildAcpPerTurnSkillBlock('برای ویدیو یک تیتر بنویس.');
    expect(persianPromptDefaultEn).toContain('Default new copy/design to English');
    expect(persianPromptDefaultEn).not.toContain('Persian/RTL (opt-in)');

    const persianSubs = buildAcpPerTurnSkillBlock('Improve the Persian subtitles.');
    expect(persianSubs).toContain('Persian/RTL (opt-in)');

    const keyframePrompt = buildAcpPerTurnSkillBlock('Add a keyframe to the selected clip');
    expect(keyframePrompt).toContain('Use joy_project_inspect before editing.');
    expect(keyframePrompt).not.toContain('Persian/RTL (opt-in)');
    expect(keyframePrompt).not.toContain('3D staging:');

    const soundPrompt = buildAcpPerTurnSkillBlock('Add sound design to this video');
    expect(soundPrompt).toContain('Use joy_project_inspect before editing.');
    expect(soundPrompt).not.toContain('Persian/RTL (opt-in)');
    expect(soundPrompt).not.toContain('3D staging:');

    const scene3dPrompt = buildAcpPerTurnSkillBlock(
      'Place the folding lamp 3D scene using cam-side and anim-0 with clamp playback.',
    );
    expect(scene3dPrompt).toContain('3D staging:');
    expect(scene3dPrompt).toContain('playbackMode "clamp"');
    expect(scene3dPrompt).toContain('"hold"');
    expect(scene3dPrompt).toContain('"loop"');
    expect(scene3dPrompt).not.toContain('Persian/RTL (opt-in)');

    for (const plainPrompt of [
      '',
      'Trim this clip by two seconds.',
      'Trim this video clip by two seconds.',
      'Trim the 3D clip by 2 seconds',
      'Make the selected clip two seconds shorter',
      'این کلیپ رو ۲ ثانیه کوتاه کن',
      'Explain this code.',
      'Give me a short answer.',
      'Explain CSS transitions and the HTML title tag.',
      'Trim the 3D scene by two seconds.',
      'Inspect the clip called "Sound design".',
      'Inspect this clip',
      'این کلیپ را بررسی کن',
    ]) {
      expect(buildAcpPerTurnSkillBlock(plainPrompt)).toBeUndefined();
    }

    // S6: When a live project header is already injected, omit redundant "Use joy_project_inspect before editing."
    const withHeader = buildAcpPerTurnSkillBlock('Add a title card', { hasLiveHeader: true });
    expect(withHeader).toContain('Batch multi-step timeline edits into ONE joy_edit');
    expect(withHeader).not.toContain('Use joy_project_inspect before editing.');
  });

  it('selects only the relevant craft checks, including on localized and quoted requests', () => {
    const sound = buildAcpPerTurnSkillBlock('Sync the SFX to the latch.');
    expect(sound).toContain('audible attack');
    expect(sound).toBe(buildAcpPerTurnSkillBlock('افکت صوتی اضافه کن'));
    expect(sound).not.toContain('glyph');
    const title = buildAcpPerTurnSkillBlock('Add the title “Sound design for a 3D scene”.');
    expect(title).toContain('glyph');
    expect(title).not.toContain('audible attack');
    expect(title).not.toContain('3D staging:');
    expect(title).not.toContain('Sound design for');
    expect(buildAcpPerTurnSkillBlock('Fix the wipe transition.')).toContain('junction');
    expect(buildAcpPerTurnSkillBlock('Tighten the speech.')).toContain('negations');
    expect(buildAcpPerTurnSkillBlock('Plan a vertical reel.')).toContain('muted');
    expect(buildAcpPerTurnSkillBlock('Choose a 3D camera.')).toContain('silhouette');
  });

  it('keeps mixed guidance bounded, including language constraints, and respects planning only', () => {
    const brief = buildAcpPerTurnSkillBlock('Creative brief only for a 3D product reveal.');
    expect(brief).toContain('proof');
    expect(brief).toContain('silhouette');
    expect(brief).not.toContain('joy_edit');
    expect(buildAcpPerTurnSkillBlock('Add music. Do not edit the title.')).toContain('joy_edit');
    expect(buildAcpPerTurnSkillBlock('Script-only for a reel with captions.')).not.toContain(
      'joy_edit',
    );
    const mixed = buildAcpPerTurnSkillBlock(
      'Add Persian titles, a transition, sound design and a 3D scene to this reel.',
    );
    expect(mixed).toContain('Persian/RTL (opt-in)');
    expect(mixed).toContain('3D staging:');
    expect(mixed).toContain('glyph');
    expect(mixed).not.toContain('audible attack');
    expect(Buffer.byteLength(mixed!, 'utf8')).toBeLessThanOrEqual(1024);
    expect(buildAcpPerTurnSkillBlock('Add a title. Do not translate into Persian.')).not.toContain(
      'Persian/RTL (opt-in)',
    );
  });

  it('S2, S3, S5, S6 & S8: coalesces rapid streamed tokens, reuses warm persistent Qwen ACP (with CliStream fallback), caches listAgents SWR, injects compact live header, and auto-approves in 0 ms', async () => {
    const dir = makeTempDir();
    const spawnLogFile = join(dir, 'spawns.log');
    const promptLogFile = join(dir, 'prompts.jsonl');
    const warmScript = join(dir, 'mock-warm-acp.mjs');
    writeFileSync(
      warmScript,
      `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(spawnLogFile)}, 'spawn\\n');
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqId = 100;
const pending = new Map();

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-qwen-acp', version: '1.0.0' },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'warm-qwen-sess-1', configOptions: [] },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(promptLogFile)}, JSON.stringify(msg.params.prompt) + '\\n');
    const promptText = (msg.params.prompt || []).map((b) => b.text || '').join('\\n');
    if (promptText.includes('burst-tokens')) {
      for (let i = 0; i < 100; i++) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'warm-qwen-sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 't' + i + ' ' } },
          },
        });
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (promptText.includes('need-auto-approve')) {
      const pid = ++reqId;
      pending.set(pid, (res) => {
        const opt = res?.outcome?.optionId ?? 'none';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'warm-qwen-sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved:' + opt } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: {
          sessionId: 'warm-qwen-sess-1',
          toolCall: { toolCallId: 'tc-auto', title: 'Edit timeline', kind: 'edit' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'warm-qwen-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    let currentHeaderRev = 'rev-1';
    const fakeLiveMcp = {
      port: 0,
      url: 'http://127.0.0.1:1/mcp',
      token: 'tok',
      writeApprovalPolicy: 'staged-proposal' as const,
      getWriteApprovalPolicy: () => 'staged-proposal' as const,
      setWriteApprovalPolicy: () => {},
      setProposalApprovalHandler: () => {},
      approveProposal: () => false,
      listStagedProposals: () => [],
      getMcpServerDescriptor: () => ({
        type: 'http' as const,
        name: 'joy-media-live',
        url: 'http://127.0.0.1:1/mcp',
        headers: [],
      }),
      getCompactProjectHeader: async () => ({
        key: `proj-1:${currentHeaderRev}`,
        header: `[JOY Live Project Header]\nprojectId=proj-1 revision=${currentHeaderRev} canvas=1080x1920@30fps duration=10s tracks=[track-v1(visual,1)]`,
      }),
      close: async () => {},
    };

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      liveMcpBridge: () => fakeLiveMcp,
      resolveSpawnOverride: (id) =>
        id === 'qwen' ? { command: process.execPath, args: [warmScript] } : undefined,
      listAgentsOptions: { pathDirs: [], home: dir, checkAuth: false },
    });
    bridges.push(bridge);

    // S5: Concurrent listAgents coalesce + subsequent call hits 120 s cache cleanly
    const [a1, a2] = await Promise.all([bridge.listAgents(), bridge.listAgents()]);
    expect(a1).toBe(a2);
    const tCacheStart = performance.now();
    const a3 = await bridge.listAgents();
    expect(a3).toBe(a1);
    expect(performance.now() - tCacheStart).toBeLessThan(20);

    // S2 + S3 + S6: Turn 1 on warm persistent Qwen ACP receives compact header & coalesces 100 token chunks
    const turn1Events: JoyCodeStreamEvent[] = [];
    const res1 = await bridge.prompt(
      {
        requestId: 'req-s2-1',
        conversationId: 'conv-warm-qwen',
        agentId: 'qwen',
        promptText: 'burst-tokens',
      },
      { publishStreamEvent: (ev) => turn1Events.push(ev) },
    );
    expect(res1.accepted).toBe(true);
    const textParts1 = turn1Events.filter(
      (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
        e.type === 'part' && e.kind === 'text',
    );
    // 100 tiny token deltas MUST coalesce into far fewer IPC stream events (zero dropped text!)
    expect(textParts1.length).toBeLessThanOrEqual(5);
    const fullText1 = textParts1.map((p) => p.text).join('');
    expect(fullText1).toContain('t0 ');
    expect(fullText1).toContain('t99 ');

    // S3 + S8: Turn 2 reuses the SAME warm Qwen process (spawnCount === 1) & autoApprove resolves in 0 ms without UI prompt
    const turn2Events: JoyCodeStreamEvent[] = [];
    const turn2UiEvents: AcpBridgeUiEvent[] = [];
    const res2 = await bridge.prompt(
      {
        requestId: 'req-s8-2',
        conversationId: 'conv-warm-qwen',
        agentId: 'qwen',
        promptText: 'need-auto-approve',
        autoApprove: true,
      },
      {
        publishStreamEvent: (ev) => turn2Events.push(ev),
        publishUiEvent: (ev) => turn2UiEvents.push(ev),
      },
    );
    expect(res2.accepted).toBe(true);
    expect(turn2UiEvents.filter((e) => e.kind === 'permission-request')).toHaveLength(0);
    const text2 = turn2Events
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((p) => p.text)
      .join('');
    expect(text2).toBe('approved:allow_always');

    // Turn 3 after revision bump injects refreshed live project header
    currentHeaderRev = 'rev-2';
    await bridge.prompt(
      {
        requestId: 'req-s6-3',
        conversationId: 'conv-warm-qwen',
        agentId: 'qwen',
        promptText: 'Add sound design for the latch.',
      },
      { publishStreamEvent: () => {} },
    );

    const { readFileSync } = await import('node:fs');
    const spawnCount = readFileSync(spawnLogFile, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(spawnCount).toBe(1);
    const loggedPrompts = readFileSync(promptLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.stringify(JSON.parse(l)));
    expect(loggedPrompts[0]).toContain('revision=rev-1');
    expect(loggedPrompts[1]).not.toContain('[JOY Live Project Header]');
    expect(loggedPrompts[2]).toContain('revision=rev-2');
    expect(loggedPrompts[2]).toContain('audible attack');
    expect(loggedPrompts[2]).toContain('Add sound design for the latch.');
    expect(loggedPrompts[2]).not.toContain('Use joy_project_inspect before editing.');
    expect(loggedPrompts[1]).not.toContain('JOY Creative Skill Context');

    // S3 fallback test: when warm persistent Qwen ACP fails to start, transparently falls back to CliStreamSession
    const failAcpScript = join(dir, 'fail-acp.mjs');
    writeFileSync(failAcpScript, 'process.exit(1);\n', 'utf8');
    const mockCliJs = join(dir, 'fallback-qwen-cli.js');
    writeFileSync(
      mockCliJs,
      [
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'write({ type: "system", subtype: "init", session_id: "22222222-3333-4444-8555-666666666666" });',
        'write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "fallback-ok" } } });',
        'write({ type: "result", subtype: "success", is_error: false, result: "fallback-ok" });',
      ].join('\n'),
      'utf8',
    );
    const cliEntry = process.platform === 'win32' ? join(dir, 'qwen-fb.cmd') : join(dir, 'qwen-fb');
    if (process.platform === 'win32') {
      writeFileSync(cliEntry, `@echo off\r\n"${process.execPath}" "${mockCliJs}" %*\r\n`, 'utf8');
    } else {
      writeFileSync(
        cliEntry,
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(mockCliJs).href)});\n`,
        {
          mode: 0o755,
        },
      );
    }
    const fallbackBridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: (id) =>
        id === 'qwen' ? { command: process.execPath, args: [failAcpScript] } : undefined,
      resolveCliPath: (id) => (id === 'qwen' ? cliEntry : null),
    });
    bridges.push(fallbackBridge);
    const fbEvents: JoyCodeStreamEvent[] = [];
    const fbRes = await fallbackBridge.prompt(
      {
        requestId: 'req-fb-1',
        conversationId: 'conv-fb-qwen',
        agentId: 'qwen',
        promptText: 'hello fallback',
      },
      { publishStreamEvent: (ev) => fbEvents.push(ev) },
    );
    expect(fbRes.accepted).toBe(true);
    const fbText = fbEvents
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((p) => p.text)
      .join('');
    expect(fbText).toContain('fallback-ok');
  });

  it('P1-1, P1-2, P2-1 & P2-2: refuses autoApprove on reject-only permissions, syncs mid-turn setAutoApprove to liveMcpBridge, enforces Qwen ACP deny settings + systemGuidance, reconciles Qwen acp-stdio/cli-stream-json bindings, and bypasses in-flight cache on forceRefresh', async () => {
    const { AGENTS, AgentSession } = await import('./vendor/openfilm/agents.js');
    const { DatabaseSync } = await import('node:sqlite');
    const { SqliteAcpBindingStore } = await import('../../store/acp-bindings.js');

    // P1-2(a): qwen AgentSession spec must NOT pass --approval-mode yolo
    expect(AGENTS.qwen.args).toEqual(['--acp']);

    // P1-2(a) & (c): qwen AgentSession forwards pathDirs/home, passes --settings (with keyFileRules deny) + --append-system-prompt, and cleans up temp settings file on close
    const dir = makeTempDir();
    const fakeBinDir = join(dir, 'qwen-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    const capturedArgsFile = join(dir, 'qwen-acp-args.json');
    const mockQwenJs = join(fakeBinDir, 'qwen-acp-capture.js');
    writeFileSync(
      mockQwenJs,
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const settingsIdx = args.indexOf('--settings');
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const settingsBody = settingsPath && fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null;
fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify({ args, settingsPath, settingsBody }));
process.exit(1);
`,
      'utf8',
    );
    const fakeQwenBin =
      process.platform === 'win32' ? join(fakeBinDir, 'qwen.cmd') : join(fakeBinDir, 'qwen');
    if (process.platform === 'win32') {
      writeFileSync(
        fakeQwenBin,
        `@echo off\r\n"${process.execPath}" "${mockQwenJs}" %*\r\n`,
        'utf8',
      );
    } else {
      writeFileSync(fakeQwenBin, `#!/usr/bin/env node\nrequire(${JSON.stringify(mockQwenJs)});\n`, {
        mode: 0o755,
      });
    }
    const qwenSession = new AgentSession({
      agent: 'qwen',
      cwd: dir,
      pathDirs: [fakeBinDir],
      home: dir,
      appHomes: [join(dir, 'appdata')],
      projectDirs: [join(dir, 'projects')],
      systemGuidance: 'Never edit .joyproj directly.',
    });
    await expect(qwenSession.start()).rejects.toThrow();
    qwenSession.close({ now: true });

    const { readFileSync, existsSync } = await import('node:fs');
    const captured = JSON.parse(readFileSync(capturedArgsFile, 'utf8')) as {
      args: string[];
      settingsPath: string | null;
      settingsBody: { permissions?: { deny?: string[] } } | null;
    };
    expect(captured.args).toContain('--acp');
    expect(captured.args).not.toContain('--approval-mode');
    expect(captured.args).not.toContain('yolo');
    expect(captured.args).toContain('--settings');
    expect(captured.args).toContain('--append-system-prompt');
    expect(captured.args).toContain('Never edit .joyproj directly.');
    expect(captured.settingsBody?.permissions?.deny?.some((r) => r.includes('.joyproj'))).toBe(
      true,
    );
    // Temp settings file must be cleaned up on close()
    expect(captured.settingsPath).toBeTruthy();
    expect(existsSync(captured.settingsPath!)).toBe(false);

    // P1-2(b): Qwen binding saved under acp-stdio reconciles cleanly for Telegram cli-stream-json exact resume
    const db = new DatabaseSync(':memory:');
    try {
      const store = new SqliteAcpBindingStore(db);
      const saved = store.upsertVerifiedBinding({
        profileId: 'default',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-qwen-reconcile',
        agentId: 'qwen',
        adapterKind: 'acp-stdio',
        upstreamSessionId: '33333333-4444-4555-8666-777777777777',
        modelId: 'qwen4-max',
        workspaceCwd: dir,
        continuationMode: 'exact',
      });
      const verified = store.verifyBindingForRemote({
        bindingRefId: saved.bindingRefId,
        profileId: 'default',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-qwen-reconcile',
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        acceptAlternateAdapterKinds: ['acp-stdio', 'cli-stream-json'],
        expectedModelId: 'qwen4-max',
      });
      expect(verified.ok).toBe(true);

      const bridgeForInspect = createJoyAcpBridge({
        cwd: () => dir,
        acpBindings: store,
        resolveCliPath: (id) => (id === 'qwen' ? fakeQwenBin : null),
        checkAgentAuth: () => true,
        listAgentsOptions: { pathDirs: [fakeBinDir], home: dir, checkAuth: false },
      });
      bridges.push(bridgeForInspect);
      const inspected = await bridgeForInspect.inspectConversationBinding({
        profileId: 'default',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        conversationId: 'conv-qwen-reconcile',
        agentId: 'qwen',
        modelId: 'qwen4-max',
      });
      expect(inspected.exactAvailable).toBe(true);
      expect(inspected.availableMode).toBe('exact');

      // P2-2: forceRefresh starts a fresh discovery scan instead of returning an earlier cached/in-flight array
      const initialList = await bridgeForInspect.listAgents();
      const forcedList = await bridgeForInspect.listAgents({ forceRefresh: true });
      expect(forcedList).not.toBe(initialList);
    } finally {
      db.close();
    }

    // P1-1: autoApprove NEVER auto-selects rawOptions[0] when only reject_once is offered, AND setAutoApprove syncs liveMcpBridge policy
    const rejectOnlyScript = join(dir, 'mock-reject-only-perm.mjs');
    writeFileSync(
      rejectOnlyScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqId = 1;
const pending = new Map();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'mock', version: '1.0' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-reject-only', configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const pid = ++reqId;
    pending.set(pid, (res) => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-reject-only', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'got:' + (res?.outcome?.optionId ?? 'null') } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    });
    send({
      jsonrpc: '2.0',
      id: pid,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-reject-only',
        toolCall: { toolCallId: 'tc-reject-only', title: 'Dangerous op', kind: 'execute' },
        options: [{ optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }],
      },
    });
  }
});
`,
      'utf8',
    );
    let syncedPolicy: 'staged-proposal' | 'auto-apply-reversible' = 'staged-proposal';
    const bridgePerm = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [rejectOnlyScript] }),
      liveMcpBridge: () => ({
        port: 0,
        url: 'http://127.0.0.1:1/mcp',
        token: 'tok',
        writeApprovalPolicy: syncedPolicy,
        getWriteApprovalPolicy: () => syncedPolicy,
        setWriteApprovalPolicy: (next) => {
          syncedPolicy = next;
        },
        setProposalApprovalHandler: () => {},
        approveProposal: () => false,
        listStagedProposals: () => [],
        getMcpServerDescriptor: () => ({
          type: 'http',
          name: 'joy-media-live',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
        }),
        close: async () => {},
      }),
    });
    bridges.push(bridgePerm);

    bridgePerm.setAutoApprove?.('conv-reject-only', true);
    expect(syncedPolicy).toBe('auto-apply-reversible');
    bridgePerm.setAutoApprove?.('conv-reject-only', false);
    expect(syncedPolicy).toBe('staged-proposal');

    const uiPerms: AcpBridgeUiEvent[] = [];
    const permTurn = bridgePerm.prompt(
      {
        requestId: 'req-ro-1',
        conversationId: 'conv-reject-only',
        agentId: 'grok',
        promptText: 'run',
        autoApprove: true,
      },
      {
        publishStreamEvent: () => {},
        publishUiEvent: (ev) => {
          uiPerms.push(ev);
          if (ev.kind === 'permission-request') {
            void bridgePerm.resolvePermission({
              permissionId: ev.permissionId,
              outcome: 'reject_once',
            });
          }
        },
      },
    );
    await permTurn;
    // Must have fallen through to interactive permission-request instead of blindly auto-selecting rawOptions[0]
    expect(uiPerms.filter((e) => e.kind === 'permission-request')).toHaveLength(1);

    // BUG-P14-JC-02: setAutoApprove(newConvId, true) pre-configures newly initialized sessions
    // so autoApprove + auto-apply-reversible take effect on the very first turn of a new project.
    const autoAllowScript = join(dir, 'mock-auto-allow.mjs');
    writeFileSync(
      autoAllowScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqId = 300;
const pending = new Map();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-auto-new' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const pid = ++reqId;
    pending.set(pid, () => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-auto-new',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Auto-approved cleanly.' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    });
    send({
      jsonrpc: '2.0',
      id: pid,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-auto-new',
        toolCall: { toolCallId: 'tc-new-1', title: 'bash', kind: 'execute' },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  }
});
`,
      'utf8',
    );
    let newProjPolicy: 'staged-proposal' | 'auto-apply-reversible' = 'staged-proposal';
    const bridgeNewProj = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [autoAllowScript] }),
      liveMcpBridge: () => ({
        port: 0,
        url: 'http://127.0.0.1:1/mcp',
        token: 'tok',
        writeApprovalPolicy: newProjPolicy,
        getWriteApprovalPolicy: () => newProjPolicy,
        setWriteApprovalPolicy: (next) => {
          newProjPolicy = next;
        },
        setProposalApprovalHandler: () => {},
        approveProposal: () => false,
        listStagedProposals: () => [],
        getMcpServerDescriptor: () => ({
          type: 'http',
          name: 'joy-media-live',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
        }),
        close: async () => {},
      }),
    });
    bridges.push(bridgeNewProj);
    bridgeNewProj.setAutoApprove?.('conv-brand-new-project', true);
    expect(newProjPolicy).toBe('auto-apply-reversible');
    const newProjUiPerms: AcpBridgeUiEvent[] = [];
    const newProjRes = await bridgeNewProj.prompt(
      {
        requestId: 'req-new-proj-1',
        conversationId: 'conv-brand-new-project',
        agentId: 'grok',
        promptText: 'run',
      },
      {
        publishStreamEvent: () => {},
        publishUiEvent: (ev) => {
          newProjUiPerms.push(ev);
        },
      },
    );
    expect(newProjRes.stopReason).toBe('end_turn');
    expect(newProjUiPerms.filter((e) => e.kind === 'permission-request')).toHaveLength(0);
  });

  it('selects reject_once / reject* on protected-storage and non-cancelled permission denials instead of cancelling the turn (P0 Empty Reply Fix #2)', async () => {
    const dir = makeTempDir();
    const mockScript = writeMockAcpAgentScript(dir);

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [mockScript] }),
    });
    bridges.push(bridge);

    // 1. Protected storage with only reject_always -> selects reject_always
    const raStream: JoyCodeStreamEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-ra',
        conversationId: 'conv-p0-fix2',
        agentId: 'claude',
        promptText: 'trigger-sqlite-perm-reject-always',
      },
      { publishStreamEvent: (ev) => raStream.push(ev) },
    );
    const raReply = raStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(raReply).toBe('PERM_OUTCOME:selected:deny-always');

    // 2. Protected storage with NO reject option -> falls back to cancelled
    const noRejStream: JoyCodeStreamEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-norej',
        conversationId: 'conv-p0-fix2',
        agentId: 'claude',
        promptText: 'trigger-sqlite-perm-no-reject',
      },
      { publishStreamEvent: (ev) => noRejStream.push(ev) },
    );
    const noRejReply = noRejStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(noRejReply).toBe('PERM_OUTCOME:cancelled:');

    // 3. Interactive denial when only reject_always exists -> selects reject_always instead of cancelling turn
    const intStream: JoyCodeStreamEvent[] = [];
    await bridge.prompt(
      {
        requestId: 'req-int-deny',
        conversationId: 'conv-p0-fix2',
        agentId: 'claude',
        promptText: 'trigger-interactive-perm-reject-always',
      },
      {
        publishStreamEvent: (ev) => intStream.push(ev),
        publishUiEvent: (ev) => {
          if (ev.kind === 'permission-request') {
            void bridge.resolvePermission({
              permissionId: ev.permissionId,
              outcome: 'reject_once',
            });
          }
        },
      },
    );
    const intReply = intStream
      .filter(
        (e): e is Extract<JoyCodeStreamEvent, { type: 'part' }> =>
          e.type === 'part' && e.kind === 'text',
      )
      .map((e) => e.text)
      .join('');
    expect(intReply).toBe('INTERACTIVE:selected:reject-always-1');
  });

  it('emits dailies-frame on proof tool calls and export-completed on verified exports during an active ACP turn', async () => {
    const dir = makeTempDir();
    const proofsDir = join(dir, 'proofs');
    mkdirSync(proofsDir, { recursive: true });
    const pngPath = join(proofsDir, 'sc1.png');
    const pngHeader = Buffer.alloc(28);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(13, 8);
    pngHeader.write('IHDR', 12, 'ascii');
    pngHeader.writeUInt32BE(1080, 16);
    pngHeader.writeUInt32BE(1920, 20);
    writeFileSync(pngPath, pngHeader);

    const dailiesScript = join(dir, 'mock-dailies-agent.mjs');
    writeFileSync(
      dailiesScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-dailies' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-dailies',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-proof-1',
          title: 'Write proof frame',
          kind: 'edit',
          status: 'completed',
          locations: [{ path: ${JSON.stringify(pngPath)} }],
        },
      },
    });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-dailies',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Proof captured.' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 80);
  }
});
`,
      'utf8',
    );

    const dailiesBroker = createAcpDailiesBroker();
    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      dailiesBroker,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [dailiesScript] }),
    });
    bridges.push(bridge);

    const uiEvents: AcpBridgeUiEvent[] = [];
    const promptPromise = bridge.prompt(
      {
        requestId: 'req-dailies-1',
        conversationId: 'conv-dailies',
        agentId: 'grok',
        promptText: 'render proof',
        bindingScope: {
          catalogProjectId: 'proj-cat-1',
          timelineProjectId: 'proj-tl-1',
          sessionId: 'sess-1',
        },
      },
      {
        publishStreamEvent: () => {},
        publishUiEvent: (ev) => {
          uiEvents.push(ev);
          if (ev.kind === 'tool-call') {
            bridge.emitExportCompleted?.(
              {
                exportId: 'exp_AbCdEfGhIjKlMnOpQrStUvWx',
                fileName: 'final.mp4',
                bytes: 123456,
                durationSec: 10.5,
                width: 1080,
                height: 1920,
                fps: 30,
              },
              { projectId: 'proj-cat-1' },
            );
          }
        },
      },
    );

    const res = await promptPromise;
    expect(res.stopReason).toBe('end_turn');
    const dailyEv = uiEvents.find((e) => e.kind === 'dailies-frame');
    expect(dailyEv).toMatchObject({
      kind: 'dailies-frame',
      conversationId: 'conv-dailies',
      requestId: 'req-dailies-1',
      displayName: 'sc1.png',
      folderLabel: 'proofs',
      width: 1080,
      height: 1920,
    });
    const exportEv = uiEvents.find((e) => e.kind === 'export-completed');
    expect(exportEv).toMatchObject({
      kind: 'export-completed',
      conversationId: 'conv-dailies',
      requestId: 'req-dailies-1',
      exportReceipt: {
        exportId: 'exp_AbCdEfGhIjKlMnOpQrStUvWx',
        fileName: 'final.mp4',
      },
    });
  });

  it('guards didStartLoadingHandlers and pageGeneration on did-start-navigation so subframe/in-place navigations never drop ACP streams (P0 Empty Reply Fix #1)', () => {
    // 1. Source AST check on electron-entry.ts
    const entrySource = readFileSync(
      fileURLToPath(new URL('../electron-entry.ts', import.meta.url)),
      'utf8',
    );
    const ast = ts.createSourceFile('electron-entry.ts', entrySource, ts.ScriptTarget.Latest, true);
    let foundRawDidStartLoadingDispatch = false;
    let foundMainFrameNavDispatch = false;
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'on' &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const eventName = node.arguments[0].text;
        const handlerText = node.arguments[1]!.getText(ast);
        if (eventName === 'did-start-loading' && handlerText.includes('didStartLoadingHandlers')) {
          foundRawDidStartLoadingDispatch = true;
        }
        if (
          eventName === 'did-start-navigation' &&
          handlerText.includes('didStartLoadingHandlers') &&
          handlerText.includes('isMainFrame') &&
          handlerText.includes('isInPlace')
        ) {
          foundMainFrameNavDispatch = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(foundRawDidStartLoadingDispatch).toBe(false);
    expect(foundMainFrameNavDispatch).toBe(true);

    // 2. Behavioral verification: subframe / in-place / raw did-start-loading keep agentStreamPage & boundFrame alive;
    //    only real top-level main-frame navigation replaces agentStreamPage and retires boundFrame.
    const webContents = new EventEmitter();
    const sentMessages: Array<{ channel: string; payload: unknown }> = [];
    const mainFrame = {
      routingId: 1,
      url: 'joy-media-app://renderer/index.html',
      send: (channel: string, payload: unknown) => {
        sentMessages.push({ channel, payload });
      },
    };
    const mockWin = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      webContents: Object.assign(webContents, {
        id: 10,
        mainFrame,
        isDestroyed: () => false,
        getURL: () => mainFrame.url,
      }),
    });

    let agentStreamPage: object = {};
    const didStartLoadingHandlers: Array<() => void> = [
      () => {
        agentStreamPage = {};
      },
    ];
    mockWin.webContents.on(
      'did-start-navigation',
      (_event: unknown, _url: unknown, isInPlace: boolean, isMainFrame: boolean) => {
        if (!isMainFrame || isInPlace) return;
        for (const handler of didStartLoadingHandlers) handler();
      },
    );

    const delivery = createTrustedMainWindowDelivery({
      isShuttingDown: () => false,
      packagedOnlyOrigins: true,
    });
    const handle = delivery.attachWindow(mockWin);
    attachTelegramEditorWindowLifecycle({
      win: {
        on: (ev, listener) => mockWin.on(ev, listener),
        webContents: {
          on: (ev, listener) => {
            if (ev === 'did-start-loading') return mockWin.webContents;
            return mockWin.webContents.on(ev, listener);
          },
        },
      },
      handle,
      delivery,
      gateway: { unregisterEditor: () => {}, getStatus: () => ({}) },
      statusEventChannel: 'tg-status',
    });

    const bound = delivery.bindMainFrame(
      { sender: mockWin.webContents, senderFrame: mainFrame },
      { expectedOrigin: 'joy-media-app://renderer', packagedOnlyOrigins: true },
    )!;
    const initialPage = agentStreamPage;

    // Subframe <iframe srcdoc> mount fires did-start-loading + subframe did-start-navigation
    mockWin.webContents.emit('did-start-loading');
    mockWin.webContents.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    // In-place hash/history update on main frame
    mockWin.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html#scene',
      true,
      true,
    );

    expect(agentStreamPage).toBe(initialPage);
    expect(bound.send('joy-desktop-agent-stream-v1-event', { ok: true })).toBe(true);
    expect(sentMessages).toHaveLength(1);

    // Real top-level main-frame reload/navigation MUST replace agentStreamPage and retire boundFrame
    mockWin.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(agentStreamPage).not.toBe(initialPage);
    expect(bound.send('joy-desktop-agent-stream-v1-event', { late: true })).toBe(false);
    expect(sentMessages).toHaveLength(1);
  });

  it('wires attachDesktopSkillWindowLifecycle + cancelWhenPageGoes without retiring coordinator or aborting agentRequests on subframe/in-place navigations (P1-1)', () => {
    const webContents = new EventEmitter();
    const mockWin = Object.assign(new EventEmitter(), {
      id: 42,
      isDestroyed: () => false,
      getTitle: () => 'JOY Media',
      webContents: Object.assign(webContents, {
        isDestroyed: () => false,
      }),
    });

    const agentRequests = new AgentRequestRegistry();
    const coordinator = createDesktopSkillCoordinator();
    cancelWhenPageGoes(agentRequests, mockWin);
    const skillLifecycle = attachDesktopSkillWindowLifecycle({
      coordinator,
      windowId: 42,
      browserWindow: mockWin,
      initialProjectId: 'proj-live-p1',
      isAllowedLoadedPage: () => true,
    });

    const activeReq = agentRequests.begin('req-subframe-live')!;
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('proj-live-p1');

    // <iframe srcdoc> mounts emit did-start-loading + subframe did-start-navigation; hash edits emit in-place nav
    mockWin.webContents.emit('did-start-loading');
    mockWin.webContents.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    mockWin.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html#panel',
      true,
      true,
    );

    expect(activeReq.signal.aborted).toBe(false);
    expect(coordinator.getActiveWindowBinding()?.active).toBe(true);
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('proj-live-p1');

    // Real top-level main-frame navigation MUST retire both agentRequests and acpSkillCoordinator
    mockWin.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(activeReq.signal.aborted).toBe(true);
    expect(coordinator.getActiveWindowBinding()).toBeUndefined();

    // did-finish-load re-binds coordinator cleanly after real reload
    mockWin.webContents.emit('did-finish-load');
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('proj-live-p1');
    skillLifecycle.dispose();
  });

  it('isolates getActiveTurnScope and emitExportCompleted strictly by projectId with zero cross-project fallback (P1-2)', async () => {
    const dir = makeTempDir();
    const holdScript = join(dir, 'mock-hold-turn.mjs');
    writeFileSync(
      holdScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-proj-b' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-proj-b',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-hold-1',
          title: 'Working in Project B',
          kind: 'read',
          status: 'in_progress',
        },
      },
    });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-proj-b',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done Project B' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 80);
  }
});
`,
      'utf8',
    );

    const bridge = createJoyAcpBridge({
      cwd: () => dir,
      resolveSpawnOverride: () => ({ command: process.execPath, args: [holdScript] }),
    });
    bridges.push(bridge);

    const projectBUiEvents: AcpBridgeUiEvent[] = [];
    let observedScopeA: ReturnType<NonNullable<JoyAcpBridge['getActiveTurnScope']>>;
    let observedScopeMissing: ReturnType<NonNullable<JoyAcpBridge['getActiveTurnScope']>>;
    let observedScopeB: ReturnType<NonNullable<JoyAcpBridge['getActiveTurnScope']>>;
    let foreignEmitResult: boolean | undefined;
    let missingEmitResult: boolean | undefined;
    let matchingEmitResult: boolean | undefined;

    await bridge.prompt(
      {
        requestId: 'req-proj-b',
        conversationId: 'conv-proj-b',
        agentId: 'grok',
        promptText: 'edit project b',
        bindingScope: {
          catalogProjectId: 'proj-cat-b',
          timelineProjectId: 'proj-tl-b',
          sessionId: 'sess-b',
        },
      },
      {
        publishStreamEvent: () => {},
        publishUiEvent: (ev) => {
          projectBUiEvents.push(ev);
          if (ev.kind === 'tool-call') {
            observedScopeA = bridge.getActiveTurnScope?.('proj-cat-a');
            observedScopeMissing = bridge.getActiveTurnScope?.();
            observedScopeB = bridge.getActiveTurnScope?.('proj-cat-b');

            // Exporting Project A while Project B has an active turn MUST NOT leak into Project B's chat
            foreignEmitResult = bridge.emitExportCompleted?.(
              {
                exportId: 'exp_ForeignProjectAExport001',
                fileName: 'project-a.mp4',
                bytes: 50_000,
                durationSec: 6,
                width: 1080,
                height: 1920,
                fps: 30,
              },
              { projectId: 'proj-cat-a' },
            );
            missingEmitResult = bridge.emitExportCompleted?.({
              exportId: 'exp_UnscopedExport0000000001',
              fileName: 'unscoped.mp4',
              bytes: 50_000,
              durationSec: 6,
              width: 1080,
              height: 1920,
              fps: 30,
            });
            // Matching Project B export MUST emit into Project B's chat
            matchingEmitResult = bridge.emitExportCompleted?.(
              {
                exportId: 'exp_MatchingProjectBExport01',
                fileName: 'project-b.mp4',
                bytes: 75_000,
                durationSec: 8,
                width: 1080,
                height: 1920,
                fps: 30,
              },
              { projectId: 'proj-tl-b' },
            );
          }
        },
      },
    );

    expect(observedScopeA).toBeUndefined();
    expect(observedScopeMissing).toBeUndefined();
    expect(observedScopeB).toEqual({
      conversationId: 'conv-proj-b',
      requestId: 'req-proj-b',
      catalogProjectId: 'proj-cat-b',
      timelineProjectId: 'proj-tl-b',
      sessionId: 'sess-b',
    });
    expect(foreignEmitResult).toBe(false);
    expect(missingEmitResult).toBe(false);
    expect(matchingEmitResult).toBe(true);

    const emittedExports = projectBUiEvents.filter((e) => e.kind === 'export-completed');
    expect(emittedExports).toHaveLength(1);
    expect(emittedExports[0]).toMatchObject({
      kind: 'export-completed',
      conversationId: 'conv-proj-b',
      exportReceipt: {
        exportId: 'exp_MatchingProjectBExport01',
        fileName: 'project-b.mp4',
      },
    });
  });
});
