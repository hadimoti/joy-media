import { describe, expect, it } from 'vitest';
import {
  appendJoyCodePublicHistory,
  readJoyCodePublicHistory,
  type JoyCodePublicEvent,
  type JoyCodePublicHistory,
} from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeStreamEvent } from '@joy-media/joy-agent-engine';
import {
  createJoyCodePublicRun,
  formatJoyCodePublicUsage,
  readLatestJoyCodePublicUsage,
} from './joy-code-public-run.js';

function baseIdentity(overrides: Partial<JoyCodeStreamEvent> = {}) {
  return {
    version: 1 as const,
    pageId: 'page-1',
    windowGeneration: 'worker-0',
    projectId: 'project-1',
    sessionId: 'session-1',
    runId: 'run-1',
    attemptId: 'epoch-1.provider-1',
    requestId: 'req-1',
    ...overrides,
  };
}

describe('joy-code-public-run honest usage propagation (6B.1-03)', () => {
  it('propagates measured streaming usage into public history and formats it honestly', () => {
    let history: JoyCodePublicHistory | undefined;
    let nextMessage = 0;
    const publicRun = createJoyCodePublicRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      runId: 'run-1',
      makeMessageId: () => `msg-${++nextMessage}`,
      read: () => readJoyCodePublicHistory(history, 'project-1', 'session-1'),
      append: (events: readonly JoyCodePublicEvent[]) => {
        const next = appendJoyCodePublicHistory(history, events);
        if (next === undefined) return false;
        history = next;
        return true;
      },
    });

    publicRun.receive([
      { ...baseIdentity(), seq: 0, type: 'accepted', capability: 'streaming' },
      {
        ...baseIdentity(),
        seq: 1,
        type: 'usage',
        accuracy: 'measured',
        inputTokens: 800,
        outputTokens: 440,
        totalTokens: 1240,
      },
      { ...baseIdentity(), seq: 2, type: 'terminal', status: 'completed' },
    ]);

    expect(publicRun.getUsage()).toEqual({
      accuracy: 'measured',
      inputTokens: 800,
      outputTokens: 440,
      totalTokens: 1240,
    });
    expect(publicRun.finish('completed', '2026-12-16T17:00:00.000Z', 'Done.')).toBe(true);

    const restored = readJoyCodePublicHistory(history, 'project-1', 'session-1');
    const latestUsage = readLatestJoyCodePublicUsage(restored);
    expect(latestUsage).toEqual({
      accuracy: 'measured',
      inputTokens: 800,
      outputTokens: 440,
      totalTokens: 1240,
    });
    expect(formatJoyCodePublicUsage(latestUsage!)).toBe(
      'Measured · 1,240 tokens (800 in / 440 out)',
    );
  });

  it('propagates unknown usage without fabricating zero counters on stream or buffered finish', () => {
    let history: JoyCodePublicHistory | undefined;
    let nextMessage = 0;
    const publicRun = createJoyCodePublicRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      runId: 'run-2',
      makeMessageId: () => `msg-${++nextMessage}`,
      read: () => readJoyCodePublicHistory(history, 'project-1', 'session-1'),
      append: (events: readonly JoyCodePublicEvent[]) => {
        const next = appendJoyCodePublicHistory(history, events);
        if (next === undefined) return false;
        history = next;
        return true;
      },
    });

    publicRun.receive([
      { ...baseIdentity({ runId: 'run-2' }), seq: 0, type: 'accepted', capability: 'buffered' },
      { ...baseIdentity({ runId: 'run-2' }), seq: 1, type: 'usage', accuracy: 'unknown' },
      { ...baseIdentity({ runId: 'run-2' }), seq: 2, type: 'terminal', status: 'completed' },
    ]);

    expect(publicRun.getUsage()).toEqual({ accuracy: 'unknown' });
    expect('totalTokens' in (publicRun.getUsage() as object)).toBe(false);
    expect(publicRun.finish('completed', '2026-12-16T17:01:00.000Z', 'Done without usage.')).toBe(
      true,
    );

    const restored = readJoyCodePublicHistory(history, 'project-1', 'session-1');
    const latestUsage = readLatestJoyCodePublicUsage(restored);
    expect(latestUsage).toEqual({ accuracy: 'unknown' });
    const formatted = formatJoyCodePublicUsage(latestUsage!);
    expect(formatted).toBe('Usage unknown');
    expect(formatted).not.toContain('0');
  });

  it('downgrades cumulative accuracy to estimated when an estimated observation arrives and to unknown if any turn is unknown', () => {
    const publicRun = createJoyCodePublicRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      runId: 'run-3',
      makeMessageId: () => 'msg-1',
      read: () => undefined,
      append: () => true,
    });

    publicRun.recordUsage({
      accuracy: 'measured',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });
    publicRun.recordUsage({
      accuracy: 'estimated',
      inputTokens: 200,
      outputTokens: 50,
      totalTokens: 250,
    });
    expect(publicRun.getUsage()).toEqual({
      accuracy: 'estimated',
      inputTokens: 300,
      outputTokens: 100,
      totalTokens: 400,
    });
    expect(formatJoyCodePublicUsage(publicRun.getUsage()!)).toBe(
      'Estimated · ~400 tokens (300 in / 100 out)',
    );

    publicRun.recordUsage({ accuracy: 'unknown' });
    expect(publicRun.getUsage()).toEqual({ accuracy: 'unknown' });
  });

  it('does not double-count buffered usage when recordUsage and finish both receive the completed usage (6B.1-03 audit)', () => {
    let history: JoyCodePublicHistory | undefined;
    let nextMessage = 0;
    const publicRun = createJoyCodePublicRun({
      projectId: 'project-1',
      sessionId: 'session-1',
      runId: 'run-4',
      makeMessageId: () => `msg-${++nextMessage}`,
      read: () => readJoyCodePublicHistory(history, 'project-1', 'session-1'),
      append: (events: readonly JoyCodePublicEvent[]) => {
        const next = appendJoyCodePublicHistory(history, events);
        if (next === undefined) return false;
        history = next;
        return true;
      },
    });

    publicRun.receive([
      { ...baseIdentity({ runId: 'run-4' }), seq: 0, type: 'accepted', capability: 'buffered' },
      { ...baseIdentity({ runId: 'run-4' }), seq: 1, type: 'terminal', status: 'completed' },
    ]);

    const bufferedUsage = {
      accuracy: 'measured' as const,
      inputTokens: 320,
      outputTokens: 80,
      totalTokens: 400,
    };
    publicRun.recordUsage(bufferedUsage);
    expect(
      publicRun.finish('completed', '2026-12-16T17:02:00.000Z', 'Buffered done.', bufferedUsage),
    ).toBe(true);

    expect(publicRun.getUsage()).toEqual(bufferedUsage);
    const restored = readJoyCodePublicHistory(history, 'project-1', 'session-1');
    expect(readLatestJoyCodePublicUsage(restored)).toEqual(bufferedUsage);
  });
});
