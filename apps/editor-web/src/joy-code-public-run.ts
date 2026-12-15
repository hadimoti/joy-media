import type { JoyCodeStreamEvent } from '@joy-media/joy-agent-engine';
import type { JoyCodePublicEvent, JoyCodePublicSession } from '@joy-media/joy-agent-engine/parts';

type Attempt = NonNullable<JoyCodePublicSession['messages'][number]['attempt']>;
type Terminal = Extract<JoyCodePublicEvent, { type: 'terminal' }>;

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
    receive(events: readonly JoyCodeStreamEvent[]) {
      if (finished) return;
      for (const event of events) {
        if (event.projectId !== projectId || event.sessionId !== sessionId || event.runId !== runId)
          continue;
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
    ): boolean {
      if (finished) return false;
      finished = true;
      const attempt = lastAttempt();
      if (
        attempt?.status !== 'running' ||
        attempt.runId !== runId ||
        attempt.attemptId !== live?.id
      )
        return false;
      const done = terminal(attempt, status);
      if (status !== 'completed' || live.transportStatus !== 'completed' || !text) {
        append([done], at);
        return false;
      }
      // Only a Worker-admitted answer is durable. Provider chunks can contain
      // incomplete JSON and the transport can finish before tool validation.
      const saved = append(
        [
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
          { ...done, sequence: done.sequence + 1 },
        ],
        at,
      );
      if (!saved) append([done], at);
      return saved;
    },
  };
}
