import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OwnedSpeechOutcome = 'completed' | 'cancelled' | 'orphaned' | 'failed';
export interface OwnedSpeechResult {
  readonly outcome: OwnedSpeechOutcome;
  readonly verifiedEmpty: true;
}

/** A missing authenticated receipt means callers must preserve private work. */
export class SpeechOwnershipUnverified extends Error {
  constructor() {
    super('The speech process tree could not be verified as stopped.');
    this.name = 'SpeechOwnershipUnverified';
  }
}

function controllerPath(platform: 'win32' | 'linux'): string {
  const filename = platform === 'win32' ? 'owned_speech_controller.py' : 'owned_speech_linux.py';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '..', 'speech', filename),
    resolve(moduleDir, '..', '..', '..', 'apps', 'worker', 'speech', filename),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

/** Only the retained job controller may attest that every contained process has exited. */
interface OwnedSpeechOptions {
  readonly python: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cancelled: () => boolean;
  readonly progress: (line: string) => void;
}

export function runWindowsOwnedSpeechProcess(
  options: OwnedSpeechOptions,
): Promise<OwnedSpeechResult> {
  return runOwnedSpeechProcess(options, 'win32');
}

export function runLinuxOwnedSpeechProcess(
  options: OwnedSpeechOptions,
): Promise<OwnedSpeechResult> {
  return runOwnedSpeechProcess(options, 'linux');
}

async function runOwnedSpeechProcess(
  options: OwnedSpeechOptions,
  platform: 'win32' | 'linux',
): Promise<OwnedSpeechResult> {
  if (process.platform !== platform || !existsSync(controllerPath(platform)))
    throw new SpeechOwnershipUnverified();
  const nonce = randomBytes(32).toString('hex');
  const child = spawn(
    options.python,
    [
      '-I',
      '-S',
      '-B',
      ...(platform === 'win32' ? ['-X', 'utf8', '-X', 'pycache_prefix=NUL'] : []),
      controllerPath(platform),
      options.command,
      ...options.args,
    ],
    {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(platform === 'win32' ? { env: { ...process.env, PYTHONUTF8: '1' } } : {}),
    },
  );
  return await new Promise<OwnedSpeechResult>((resolveResult, rejectResult) => {
    let buffer = '';
    let receipt: OwnedSpeechResult | undefined;
    let stopping = false;
    let settled = false;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const monitor = setInterval(() => {
      if (stopping) return;
      let shouldStop: boolean;
      try {
        shouldStop = options.cancelled();
      } catch {
        finish(new SpeechOwnershipUnverified());
        return;
      }
      if (!shouldStop) return;
      stopping = true;
      child.stdin.end('cancel\n');
      cleanupTimer = setTimeout(() => finish(new SpeechOwnershipUnverified()), 2000);
    }, 50);
    function finish(error?: Error, result?: OwnedSpeechResult) {
      if (settled) return;
      settled = true;
      clearInterval(monitor);
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      if (error !== undefined) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        rejectResult(error);
      } else if (result !== undefined) resolveResult(result);
      else rejectResult(new SpeechOwnershipUnverified());
    }
    child.stdin.on('error', () => finish(new SpeechOwnershipUnverified()));
    child.stderr.on('data', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer = (buffer + chunk).slice(-16_384);
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('JOY_SPEECH_JOB_RESULT ')) {
          if (line.length <= 512) {
            try {
              options.progress(line);
            } catch {
              return finish(new SpeechOwnershipUnverified());
            }
          }
          continue;
        }
        try {
          const data: unknown = JSON.parse(line.slice('JOY_SPEECH_JOB_RESULT '.length));
          if (typeof data !== 'object' || data === null) continue;
          const value = data as Record<string, unknown>;
          if (value.nonce !== nonce) continue;
          if (
            receipt !== undefined ||
            value.controllerPid !== child.pid ||
            value.verifiedEmpty !== true ||
            !['completed', 'cancelled', 'orphaned', 'failed'].includes(String(value.outcome)) ||
            !Number.isInteger(value.workerExitCode) ||
            (value.outcome === 'completed' && value.workerExitCode !== 0) ||
            (value.outcome === 'failed' && value.workerExitCode === 0)
          )
            return finish(new SpeechOwnershipUnverified());
          receipt = { outcome: value.outcome as OwnedSpeechOutcome, verifiedEmpty: true };
        } catch {
          // A runner's arbitrary output cannot authenticate a receipt.
        }
      }
    });
    child.on('error', () => finish(new SpeechOwnershipUnverified()));
    child.on('close', (code, signal) => {
      if (code !== 0 || signal !== null || receipt === undefined)
        finish(new SpeechOwnershipUnverified());
      else finish(undefined, receipt);
    });
    child.stdin.write(nonce + '\n');
  });
}
