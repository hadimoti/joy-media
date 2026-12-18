import {
  admitJoyCodeStreamEvent,
  parseJoyCodeStreamCancelAck,
  parseJoyCodeStreamCommand,
  parseJoyCodeStreamEvent,
  type JoyCodeStreamCancelAck,
  type JoyCodeStreamIdentity,
  type JoyCodeStreamPort,
  type JoyCodeStreamEvent,
} from './joy-code-stream-contract.js';

/** Subscribe before start. Paint batches retain every validated event and its original sequence. */
export async function beginScopedStream(
  port: JoyCodeStreamPort,
  identity: JoyCodeStreamIdentity,
  onBatch: (events: readonly JoyCodeStreamEvent[]) => void,
  onError: (error: Error) => void,
) {
  let disposed = false,
    sequence = -1,
    terminal = false,
    started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: JoyCodeStreamEvent[] = [];
  let queuedBytes = 0;
  let cancelPromise: Promise<JoyCodeStreamCancelAck | undefined> | undefined;
  const keys: (keyof JoyCodeStreamIdentity)[] = [
    'pageId',
    'windowGeneration',
    'projectId',
    'sessionId',
    'runId',
    'attemptId',
    'requestId',
  ];
  const binding = Object.freeze({ ...identity });
  const start = parseJoyCodeStreamCommand({ ...binding, version: 1, seq: 0, type: 'start' });
  if (start.type !== 'start') throw new Error('Invalid start');
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    queue = [];
    queuedBytes = 0;
    if (started) unsubscribe();
  }
  function fail(error: unknown) {
    dispose();
    onError(error instanceof Error ? error : new Error('Stream listener failed'));
  }
  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (disposed || queue.length === 0) return;
    const batch = queue;
    queue = [];
    queuedBytes = 0;
    try {
      onBatch(batch);
    } catch (error) {
      fail(error);
    }
  }
  const unsubscribe = port.subscribe((raw) => {
    if (disposed || terminal) return;
    try {
      const parsed = parseJoyCodeStreamEvent(raw);
      if (!keys.every((key) => parsed[key] === binding[key])) return;
      if (!started) throw new Error('Event arrived before start');
      const event = admitJoyCodeStreamEvent(parsed, binding, sequence);
      sequence = event.seq;
      const bytes = event.type === 'part' ? new TextEncoder().encode(event.text).length : 0;
      if (queue.length >= 128 || queuedBytes + bytes > 65_536) flush();
      if (disposed) return;
      queue.push(event);
      queuedBytes += bytes;
      if (event.type === 'terminal') {
        terminal = true;
        flush();
        dispose();
      } else if (event.type !== 'part') flush();
      else if (timer === undefined) timer = setTimeout(flush, 16);
    } catch (error) {
      fail(error);
    }
  });
  if (disposed) {
    unsubscribe();
    throw new Error('Stream closed during subscription');
  }
  started = true;
  try {
    await port.start(start);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    dispose,
    cancel(): Promise<JoyCodeStreamCancelAck | undefined> {
      if (cancelPromise) return cancelPromise;
      if (disposed) {
        return Promise.resolve(
          Object.freeze({ version: 1 as const, match: 'settled' as const, abortDispatched: false }),
        );
      }
      const command = parseJoyCodeStreamCommand({
        ...binding,
        version: 1,
        seq: 1,
        type: 'cancel',
      });
      if (command.type !== 'cancel') throw new Error('Invalid cancel');
      // Dispatch port.cancel synchronously so an immediate dispose() in a caller's finally block
      // never prevents the cancel IPC from reaching the main-process registry (6A-05).
      cancelPromise = Promise.resolve()
        .then(() => port.cancel(command))
        .then((raw) => parseJoyCodeStreamCancelAck(raw))
        .catch((error) => {
          fail(error);
          throw error;
        });
      return cancelPromise;
    },
  };
}
