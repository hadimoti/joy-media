import { describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { DEFAULT_JOY_AGENT_LIMITS } from './limits.js';
import { composeAgentInstructions, JoyAgentEngine, probeJoyAgentModel } from './engine.js';
import type { JoyAgentRunRequest } from './contracts.js';
import {
  JoyAgentBudgetError,
  createJoyAgentRunBudgetGuard,
  createJoyAgentTools,
  type JoyAgentToolBridge,
} from './tools.js';
import { spawnManagedTreeProcess } from './process-tree.js';
import { createJoyAgentProvider, type JoyFetch } from './provider.js';
import { normalizeByokSessionConfig } from './provider-config.js';

const request: JoyAgentRunRequest = {
  runId: 'run-1',
  taskKind: 'joy-code-edit',
  baseRevision: 'revision-1',
  request: 'Make the title shorter.',
  context: {},
};

const bridge: JoyAgentToolBridge = {
  readProjectSummary: async () => ({ project: 'safe' }),
  readSelection: async () => ({ selection: [] }),
  readTimelineWindow: async () => ({ clips: [] }),
  readAssetMetadata: async () => ({ assets: [] }),
  readStyleCatalog: async () => ({ styles: [] }),
  proposeTimelineOperations: async () => ({ accepted: true }),
  proposeDocumentOperations: async () => ({ accepted: true }),
  submitPlan: async () => ({ pendingApproval: true }),
};

function textModel(text = 'Done.') {
  return new MockLanguageModelV3({
    doGenerate: {
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  });
}

describe('JOY Agent bounded model loop', () => {
  it('uses an explicit capability result and no fallback provider', async () => {
    const result = await probeJoyAgentModel(textModel());
    expect(['tool-loop', 'plan-only', 'incompatible']).toContain(result.capability);
  });

  it('fails closed for an explicitly incompatible model', async () => {
    const events: unknown[] = [];
    const engine = new JoyAgentEngine({
      model: textModel(),
      bridge,
      capability: 'incompatible',
      onEvent: (event) => events.push(event),
    });
    await expect(engine.run(request)).rejects.toThrow('JOY_AGENT_PROVIDER_INCOMPATIBLE');
    expect(events).toHaveLength(0);
  });

  it('appends the slot instructions after the built-in rules', () => {
    expect(composeAgentInstructions(undefined)).toBe(composeAgentInstructions('  '));
    const composed = composeAgentInstructions('Answer in one sentence.');
    expect(composed.startsWith(composeAgentInstructions(undefined))).toBe(true);
    expect(composed).toContain('Answer in one sentence.');
    expect(composed).toContain('never widen the tools or the limits');
  });

  it('sends the slot instructions as a system message, and applies its settings', async () => {
    const calls: Array<{
      prompt: unknown;
      temperature: number | undefined;
      maxOutputTokens: number | undefined;
    }> = [];
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        calls.push({
          prompt: options.prompt,
          temperature: options.temperature,
          maxOutputTokens: options.maxOutputTokens,
        });
        return {
          content: [{ type: 'text', text: 'Done.' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });
    const engine = new JoyAgentEngine({
      model,
      bridge,
      slot: { instructions: 'Answer in one sentence.', temperature: 0.2, maxOutputTokens: 500 },
    });
    await engine.run(request);

    expect(JSON.stringify(calls[0]?.prompt)).toContain('Answer in one sentence.');
    expect(calls[0]?.temperature).toBe(0.2);
    expect(calls[0]?.maxOutputTokens).toBe(500);
  });

  it('keeps engine limits at or below approved defaults', () => {
    const engine = new JoyAgentEngine({
      model: textModel(),
      bridge,
      limits: { maxSteps: 999, maxToolCalls: 4, maxOutputTokens: 128 },
    });
    expect(engine.getLimits().maxSteps).toBe(DEFAULT_JOY_AGENT_LIMITS.maxSteps);
    expect(engine.getLimits().maxToolCalls).toBe(4);
    expect(engine.getLimits().maxOutputTokens).toBe(128);
  });

  it('reports the token count of a ChatGPT reply in its usage event', async () => {
    const events: unknown[] = [];
    const fetchImpl = vi.fn<JoyFetch>(
      async () =>
        new Response(
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
              usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
            },
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const config = normalizeByokSessionConfig({
      provider: 'chatgpt-responses',
      modelId: 'gpt-test',
      auth: { kind: 'bearer-token', token: 'chatgpt-access-token' },
    });
    const { model } = createJoyAgentProvider(config, fetchImpl);
    const engine = new JoyAgentEngine({
      model,
      bridge,
      onEvent: (event) => events.push(event),
    });

    await engine.run(request);

    const usage = events.find((event) => (event as { type: string }).type === 'usage');
    expect(usage).toMatchObject({
      accuracy: 'measured',
      inputTokens: 9,
      outputTokens: 2,
      totalTokens: 11,
    });
  });

  it('reports unknown usage without fake zero counts for a ChatGPT reply that carries none', async () => {
    const events: unknown[] = [];
    const fetchImpl = vi.fn<JoyFetch>(
      async () =>
        new Response(
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
            },
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const config = normalizeByokSessionConfig({
      provider: 'chatgpt-responses',
      modelId: 'gpt-test',
      auth: { kind: 'bearer-token', token: 'chatgpt-access-token' },
    });
    const { model } = createJoyAgentProvider(config, fetchImpl);
    const engine = new JoyAgentEngine({
      model,
      bridge,
      onEvent: (event) => events.push(event),
    });

    await engine.run(request);

    const usage = events.find((event) => (event as { type: string }).type === 'usage');
    expect(usage).toMatchObject({ type: 'usage', accuracy: 'unknown' });
    expect(usage).not.toHaveProperty('inputTokens');
    expect(usage).not.toHaveProperty('outputTokens');
    expect(usage).not.toHaveProperty('totalTokens');
  });

  it('reserves tool slots atomically pre-dispatch across concurrent Promise.all calls', async () => {
    let releaseFirst: (() => void) | undefined;
    const invoked = { summary: 0, selection: 0, style: 0 };
    const slowBridge: JoyAgentToolBridge = {
      ...bridge,
      readProjectSummary: () =>
        new Promise((resolve) => {
          invoked.summary += 1;
          releaseFirst = () => resolve({ project: 'slow-ok' });
        }),
      readSelection: async () => {
        invoked.selection += 1;
        return { selection: [] };
      },
      readStyleCatalog: async () => {
        invoked.style += 1;
        return { styles: [] };
      },
    };
    const dispatchedBudgets: number[] = [];
    let currentTime = 1_000;
    const guard = createJoyAgentRunBudgetGuard({
      limits: { maxToolCalls: 2, wallTimeMs: 5_000 },
      startedAtMs: 1_000,
      now: () => currentTime,
    });
    const tools = createJoyAgentTools(slowBridge, undefined, {
      guard,
      stageLimitMs: 3_000,
      onToolDispatch: (info) => dispatchedBudgets.push(info.stageDeadlineMs),
    });

    const callExec = (toolEntry: unknown, input: unknown, callId: string) =>
      (toolEntry as { execute: (arg: unknown, opts: unknown) => Promise<unknown> }).execute(input, {
        toolCallId: callId,
        messages: [],
        context: undefined,
      });

    const p1 = callExec(tools.read_project_summary, {}, 'c1');
    currentTime = 3_500;
    const p2 = callExec(tools.read_selection, {}, 'c2');
    const p3 = callExec(tools.read_style_catalog, {}, 'c3');

    await expect(p3).rejects.toBeInstanceOf(JoyAgentBudgetError);
    await expect(p3).rejects.toThrow('TOOL_CALL_LIMIT_EXCEEDED');
    expect(invoked.style).toBe(0);
    expect(dispatchedBudgets).toEqual([3_000, 2_500]);

    releaseFirst?.();
    await expect(Promise.all([p1, p2])).resolves.toHaveLength(2);
    expect(invoked).toEqual({ summary: 1, selection: 1, style: 0 });
  });

  it('terminates and reaps an uncooperative child process tree across OS processes', async () => {
    const childCode = `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const sub = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log(JSON.stringify({ parentPid: process.pid, childPid: sub.pid }));
      setInterval(() => {}, 1000);
    `;
    const managed = spawnManagedTreeProcess(process.execPath, ['-e', childCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let line = '';
    const pids = await new Promise<{ parentPid: number; childPid: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for child pids')), 5_000);
      managed.child.stdout?.setEncoding('utf8');
      managed.child.stdout?.on('data', (chunk: string) => {
        line += chunk;
        const nl = line.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice(0, nl).trim()));
        }
      });
    });

    const killOutcome = await managed.terminate({ graceMs: 100 });
    expect(killOutcome.reaped).toBe(true);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 2_000;
    while ((alive(pids.parentPid) || alive(pids.childPid)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(alive(pids.parentPid)).toBe(false);
    expect(alive(pids.childPid)).toBe(false);
  });
});
