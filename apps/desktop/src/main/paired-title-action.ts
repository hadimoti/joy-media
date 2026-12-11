import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  PAIRED_EDIT_DEADLINE_MS,
  PairedEditTransportError,
  type createPreparedEditPlan,
  type PREPARED_EDIT_POLICY,
  type TextInsertTemplateOperation,
} from '@joy-media/project-persistence/desktop';
import { validatePairedEditRequest } from '../store/paired-edit-guard.js';
import type { ProjectFolderWorkerClient } from '../store/project-folder-service.js';

export type PairedTrackColorActionRequest = {
  verb: 'track-color';
  expectedRevision: string;
  requestId: string;
  compositionId: string;
  trackId: string;
  color: string;
};

export type PairedTitleActionRequest =
  | { verb: 'prepare'; operation: TextInsertTemplateOperation }
  | {
      verb: 'apply' | 'undo';
      plan: ReturnType<
        typeof createPreparedEditPlan<TextInsertTemplateOperation, typeof PREPARED_EDIT_POLICY>
      >;
    };

interface PairedTitleCli {
  readonly command: string;
  readonly entry: string;
}

export class PairedTitleOutcomeUnknownError extends Error {
  readonly code = 'PAIRED_TITLE_OUTCOME_UNKNOWN';

  constructor() {
    super('Paired title outcome is unknown');
    this.name = 'PairedTitleOutcomeUnknownError';
  }
}

export function resolvePackagedPairedTitleCli(resourcesPath: string | undefined): PairedTitleCli {
  const executable = process.platform === 'win32' ? 'joy-cli-node.exe' : 'joy-cli-node';
  if (
    (process.platform !== 'win32' && process.platform !== 'linux') ||
    resourcesPath === undefined ||
    !isAbsolute(resourcesPath)
  )
    throw new PairedEditTransportError();
  const command = resolve(resourcesPath, '..', 'bin', executable);
  const entry = resolve(resourcesPath, 'app', 'cli', 'joy-media-bundle.mjs');
  if (!existsSync(command) || !existsSync(entry)) throw new PairedEditTransportError();
  return { command, entry };
}

/** Main-only action. The caller explicitly selects the verb, project and saved revision. */
export async function runPairedTitleAction(
  client: Pick<ProjectFolderWorkerClient, 'offerPairedTitle'>,
  cli: PairedTitleCli,
  projectId: string,
  expectedRevision: string,
  request: PairedTitleActionRequest | PairedTrackColorActionRequest,
  cancellation?: AbortSignal,
): Promise<object> {
  const timeout = AbortSignal.timeout(PAIRED_EDIT_DEADLINE_MS);
  const signal = cancellation === undefined ? timeout : AbortSignal.any([timeout, cancellation]);
  const frame = JSON.stringify({ ...request, version: 1, projectId });
  const operation =
    request.verb === 'track-color'
      ? undefined
      : request.verb === 'prepare'
        ? request.operation
        : request.plan.operation;
  if (
    signal.aborted ||
    (request.verb !== 'track-color' && operation?.kind !== 'text.insertTemplate') ||
    (request.verb === 'track-color' && request.expectedRevision !== expectedRevision) ||
    !isAbsolute(cli.command) ||
    !isAbsolute(cli.entry) ||
    Buffer.byteLength(frame) >= 15 * 1024 ||
    !validatePairedEditRequest(frame, { projectId, bindingId: 'desktop', sessionId: 'desktop' })
  )
    throw new PairedEditTransportError();

  const offer = await client.offerPairedTitle(
    projectId,
    expectedRevision,
    signal,
    {
      retainPlans: true,
    },
    request.verb === 'track-color' ? 'human-color' : 'prepared-title',
    request.verb === 'track-color' ? frame : undefined,
  );
  let sent = false;
  try {
    if (signal.aborted) throw new PairedEditTransportError();
    const result = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(cli.command, [cli.entry, 'paired-title', projectId], {
        cwd: dirname(cli.entry),
        env: process.platform === 'win32' ? { SystemRoot: process.env['SystemRoot'] } : {},
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const output: Buffer[] = [];
      let size = 0;
      let failed = false;
      const stop = () => {
        if (failed) return;
        failed = true;
        child.stdin.destroy();
        child.kill();
      };
      signal.addEventListener('abort', stop, { once: true });
      child.on('error', stop);
      child.stdin.on('error', stop);
      child.stdout.on('error', stop);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) stop();
        else output.push(chunk);
      });
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        if (code !== 0 || failed || !sent || signal.aborted) reject(new PairedEditTransportError());
        else resolve(Buffer.concat(output));
      });
      child.once('spawn', () => {
        if (signal.aborted) return stop();
        try {
          const input = offer.takeStdinLine() + frame;
          sent = true;
          child.stdin.end(input);
        } catch {
          stop();
        }
      });
    });
    const response: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result));
    if (response === null || typeof response !== 'object' || Array.isArray(response))
      throw new PairedEditTransportError();
    return response;
  } catch {
    if (sent && request.verb !== 'prepare') throw new PairedTitleOutcomeUnknownError();
    throw new PairedEditTransportError();
  } finally {
    // A stalled worker must not hold the caller indefinitely. The worker owns offer expiry.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        offer.revoke().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PAIRED_EDIT_DEADLINE_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
