import type { JoyAgentPublicUsage, JoyCodeStreamEvent } from '@joy-media/joy-agent-engine';
import type {
  JoyCodePublicEvent,
  JoyCodePublicPart,
  JoyCodePublicSession,
} from '@joy-media/joy-agent-engine/parts';

type Attempt = NonNullable<JoyCodePublicSession['messages'][number]['attempt']>;
type Terminal = Extract<JoyCodePublicEvent, { type: 'terminal' }>;

/**
 * Formats an honest public usage summary without fabricating zero counters when
 * token accounting is unavailable (`unknown`).
 */
export function formatJoyCodePublicUsage(usage: JoyAgentPublicUsage): string {
  if (usage.accuracy === 'unknown') return 'Usage unknown';
  const label = usage.accuracy === 'measured' ? 'Measured' : 'Estimated';
  const prefix = usage.accuracy === 'estimated' ? '~' : '';
  return `${label} · ${prefix}${usage.totalTokens.toLocaleString('en-US')} tokens (${usage.inputTokens.toLocaleString('en-US')} in / ${usage.outputTokens.toLocaleString('en-US')} out)`;
}

/** Reads the latest honest usage observation persisted on a public session, if any. */
export function readLatestJoyCodePublicUsage(
  session: JoyCodePublicSession | undefined,
): JoyAgentPublicUsage | undefined {
  if (session === undefined) return undefined;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const parts = session.messages[i]?.parts ?? [];
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const part = parts[j];
      if (part?.kind !== 'usage') continue;
      if (part.accuracy === 'unknown') return Object.freeze({ accuracy: 'unknown' });
      const inputTokens = part.inputTokens ?? 0;
      const outputTokens = part.outputTokens ?? 0;
      const totalTokens = part.totalTokens ?? inputTokens + outputTokens;
      return Object.freeze({
        accuracy: part.accuracy === 'reported' ? 'measured' : 'estimated',
        inputTokens,
        outputTokens,
        totalTokens,
      });
    }
  }
  return undefined;
}

function toPublicUsagePart(
  usage: JoyAgentPublicUsage,
): Extract<JoyCodePublicPart, { kind: 'usage' }> {
  if (usage.accuracy === 'unknown') {
    return Object.freeze({
      version: 1 as const,
      kind: 'usage' as const,
      accuracy: 'unknown' as const,
    });
  }
  return Object.freeze({
    version: 1 as const,
    kind: 'usage' as const,
    accuracy: usage.accuracy === 'measured' ? ('reported' as const) : ('estimated' as const),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  });
}

function mergePublicUsage(
  current: JoyAgentPublicUsage | undefined,
  incoming: JoyAgentPublicUsage,
): JoyAgentPublicUsage {
  if (incoming.accuracy === 'unknown' || current?.accuracy === 'unknown') {
    return Object.freeze({ accuracy: 'unknown' });
  }
  if (current === undefined) {
    return Object.freeze({
      accuracy: incoming.accuracy,
      inputTokens: incoming.inputTokens,
      outputTokens: incoming.outputTokens,
      totalTokens: incoming.totalTokens,
    });
  }
  return Object.freeze({
    accuracy:
      current.accuracy === 'estimated' || incoming.accuracy === 'estimated'
        ? 'estimated'
        : 'measured',
    inputTokens: current.inputTokens + incoming.inputTokens,
    outputTokens: current.outputTokens + incoming.outputTokens,
    totalTokens: current.totalTokens + incoming.totalTokens,
  });
}

/** Project admitted transport attempts and the terminal Worker result into public events. */
export function createJoyCodePublicRun(options: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly makeMessageId: () => string;
  readonly read: () => JoyCodePublicSession | undefined;
  readonly append: (events: readonly JoyCodePublicEvent[], at: string) => boolean;
}) {
  const { projectId, sessionId, runId, makeMessageId, read, append } = options;
  let live: { id: string; transportStatus?: 'completed' | 'failed' | 'cancelled' } | undefined;
  let finished = false;
  let usageState: JoyAgentPublicUsage | undefined;
  let hasStreamUsage = false;
  const lastAttempt = () => read()?.messages.at(-1)?.attempt;
  const terminal = (attempt: Attempt, status: Terminal['status']): Terminal => ({
    version: 1,
    projectId,
    sessionId,
    runId: attempt.runId,
    attemptId: attempt.attemptId,
    type: 'terminal',
    sequence: attempt.lastSequence + 1,
    status,
  });
  return {
    getUsage(): JoyAgentPublicUsage | undefined {
      return usageState;
    },
    recordUsage(usage: JoyAgentPublicUsage): JoyAgentPublicUsage {
      if (!hasStreamUsage) {
        usageState = mergePublicUsage(usageState, usage);
      }
      return usageState ?? usage;
    },
    receive(events: readonly JoyCodeStreamEvent[]) {
      if (finished) return;
      for (const event of events) {
        if (event.projectId !== projectId || event.sessionId !== sessionId || event.runId !== runId)
          continue;
        if (event.type === 'usage') {
          hasStreamUsage = true;
          if (event.accuracy === 'unknown') {
            usageState = mergePublicUsage(usageState, { accuracy: 'unknown' });
          } else {
            const inputTokens = event.inputTokens ?? 0;
            const outputTokens = event.outputTokens ?? 0;
            const totalTokens = event.totalTokens ?? inputTokens + outputTokens;
            usageState = mergePublicUsage(usageState, {
              accuracy: event.accuracy,
              inputTokens,
              outputTokens,
              totalTokens,
            });
          }
          continue;
        }
        if (event.type === 'terminal' && live?.id === event.attemptId) {
          live.transportStatus = event.status;
        }
        if (event.type !== 'accepted' || event.seq !== 0 || live?.id === event.attemptId) continue;
        const history = read();
        if (
          history?.messages.some(
            ({ attempt }) => attempt?.runId === runId && attempt.attemptId === event.attemptId,
          )
        )
          continue;
        const previous = history?.messages.at(-1)?.attempt;
        const at = new Date().toISOString();
        const next: JoyCodePublicEvent[] = [];
        if (previous?.status === 'running') {
          const previousStatus =
            previous.runId === runId && previous.attemptId === live?.id
              ? live.transportStatus
              : undefined;
          next.push(
            terminal(
              previous,
              previousStatus === 'completed' ? 'continued' : (previousStatus ?? 'interrupted'),
            ),
          );
        }
        next.push({
          version: 1,
          projectId,
          sessionId,
          runId,
          attemptId: event.attemptId,
          messageId: makeMessageId(),
          type: 'start',
          sequence: 0,
          at,
        });
        if (append(next, at)) live = { id: event.attemptId };
      }
    },
    finish(
      status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
      at: string,
      text?: string,
      bufferedUsage?: JoyAgentPublicUsage,
    ): boolean {
      if (finished) return false;
      finished = true;
      if (bufferedUsage !== undefined && !hasStreamUsage && usageState === undefined) {
        usageState = mergePublicUsage(usageState, bufferedUsage);
      }
      const attempt = lastAttempt();
      if (
        attempt?.status !== 'running' ||
        attempt.runId !== runId ||
        attempt.attemptId !== live?.id
      )
        return false;
      const done = terminal(attempt, status);
      if (status !== 'completed' || live.transportStatus !== 'completed' || !text) {
        if (usageState !== undefined) {
          const withUsage = append(
            [
              {
                version: 1,
                projectId,
                sessionId,
                runId,
                attemptId: attempt.attemptId,
                type: 'part',
                sequence: done.sequence,
                part: toPublicUsagePart(usageState),
              },
              { ...done, sequence: done.sequence + 1 },
            ],
            at,
          );
          if (!withUsage) append([done], at);
          return false;
        }
        append([done], at);
        return false;
      }
      // Only a Worker-admitted answer is durable. Provider chunks can contain
      // incomplete JSON and the transport can finish before tool validation.
      const eventsToSave: JoyCodePublicEvent[] = [
        {
          version: 1,
          projectId,
          sessionId,
          runId,
          attemptId: attempt.attemptId,
          type: 'part',
          sequence: done.sequence,
          part: { version: 1, kind: 'text', text: text.slice(0, 8_000) },
        },
      ];
      let nextSeq = done.sequence + 1;
      if (usageState !== undefined) {
        eventsToSave.push({
          version: 1,
          projectId,
          sessionId,
          runId,
          attemptId: attempt.attemptId,
          type: 'part',
          sequence: nextSeq,
          part: toPublicUsagePart(usageState),
        });
        nextSeq += 1;
      }
      eventsToSave.push({ ...done, sequence: nextSeq });
      const saved = append(eventsToSave, at);
      if (!saved) append([done], at);
      return saved;
    },
  };
}
