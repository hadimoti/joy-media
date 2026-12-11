import { Socket } from 'node:net';
import { addAbortSignal, Readable } from 'node:stream';
import {
  PAIRED_EDIT_DEADLINE_MS,
  PAIRED_EDIT_REFUSAL,
} from '@joy-media/project-persistence/desktop';
import { requestPairedTitleFromStdin } from '../utils/paired-title-stdin.js';

/** Private pipe protocol: one handoff line followed by one request JSON object and EOF. */
export async function runPairedTitleCommand(args: string[]): Promise<number> {
  const [projectId] = args;
  const signal = AbortSignal.timeout(PAIRED_EDIT_DEADLINE_MS);
  const buffer = Buffer.alloc(16 * 1024);
  try {
    if (args.length !== 1 || projectId === undefined || !(process.stdin instanceof Socket))
      throw new Error(PAIRED_EDIT_REFUSAL);
    let size = 0;
    for await (const chunk of addAbortSignal(signal, process.stdin)) {
      if (!Buffer.isBuffer(chunk) || size + chunk.length > buffer.length)
        throw new Error(PAIRED_EDIT_REFUSAL);
      chunk.copy(buffer, size);
      size += chunk.length;
    }
    const input = buffer.subarray(0, size);
    const newline = input.indexOf(0x0a);
    if (newline < 0) throw new Error(PAIRED_EDIT_REFUSAL);
    const request = new TextDecoder('utf-8', { fatal: true }).decode(input.subarray(newline + 1));
    const frame = JSON.parse(request) as {
      version?: unknown;
      projectId?: unknown;
      verb?: unknown;
      operation?: { kind?: unknown };
      plan?: { projectId?: unknown; operation?: { kind?: unknown } };
      expectedRevision?: unknown;
      requestId?: unknown;
      compositionId?: unknown;
      trackId?: unknown;
      color?: unknown;
    } | null;
    if (frame?.version !== 1 || frame.projectId !== projectId) throw new Error(PAIRED_EDIT_REFUSAL);
    const title = frame.verb === 'prepare' && frame.operation?.kind === 'text.insertTemplate';
    const preparedTitle =
      (frame.verb === 'apply' || frame.verb === 'undo') &&
      frame.plan?.projectId === projectId &&
      frame.plan.operation?.kind === 'text.insertTemplate';
    const trackColor =
      frame.verb === 'track-color' &&
      Object.keys(frame).length === 8 &&
      ['expectedRevision', 'requestId', 'compositionId', 'trackId', 'color'].every(
        (key) => typeof (frame as Record<string, unknown>)[key] === 'string',
      );
    if (!title && !preparedTitle && !trackColor) throw new Error(PAIRED_EDIT_REFUSAL);
    const response = await requestPairedTitleFromStdin(projectId, request, {
      input: Readable.from([input.subarray(0, newline + 1)]),
      signal,
    });
    process.stdout.write(response + '\n');
    return 0;
  } catch {
    process.stderr.write(PAIRED_EDIT_REFUSAL + '\n');
    return 1;
  } finally {
    buffer.fill(0);
  }
}
