import type { Readable } from 'node:stream';
import { connectPairedEdit, readPairedEditHandoff } from '@joy-media/project-persistence/desktop';

/** A paired request has a single transport. Failure must never open the project directly. */
export async function requestPairedTitleFromStdin(
  projectId: string,
  request: string,
  options: { input?: Readable & { isTTY?: boolean }; signal?: AbortSignal } = {},
): Promise<string> {
  const handoff = await readPairedEditHandoff(
    options.input ?? process.stdin,
    projectId,
    options.signal,
  );
  return connectPairedEdit({
    ...handoff,
    request,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
