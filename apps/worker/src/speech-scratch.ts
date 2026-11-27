import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class SpeechScratchUnverified extends Error {
  constructor() {
    super('The private speech workspace could not be verified as cleaned.');
    this.name = 'SpeechScratchUnverified';
  }
}

export interface SpeechScratch {
  readonly path: string;
  cleanup(): Promise<void>;
  preserve(): Promise<void>;
}

function guardPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '..', 'speech', 'owned_speech_scratch.py'),
    resolve(moduleDir, '..', '..', '..', 'apps', 'worker', 'speech', 'owned_speech_scratch.py'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

/** The guard holds the trusted scratch boundary until it confirms cleanup or preservation. */
export async function acquireSpeechScratch(python: string, parent: string): Promise<SpeechScratch> {
  if (!['win32', 'linux'].includes(process.platform) || !existsSync(guardPath()))
    throw new SpeechScratchUnverified();
  const nonce = randomBytes(32).toString('hex');
  const child = spawn(
    python,
    [
      '-I',
      '-S',
      '-B',
      ...(process.platform === 'win32' ? ['-X', 'pycache_prefix=NUL'] : []),
      guardPath(),
      resolve(parent),
    ],
    {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let buffer = '';
  let readyPath: string | undefined;
  let clean = false;
  let error: Error | undefined;
  let wake: (() => void) | undefined;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const changed = () => {
    wake?.();
    wake = undefined;
  };
  const streamFailed = () => {
    error = new SpeechScratchUnverified();
    changed();
  };
  child.stderr.on('data', () => undefined);
  child.stderr.on('error', streamFailed);
  child.stdout.on('error', streamFailed);
  child.stdin.on('error', () => {
    error = new SpeechScratchUnverified();
    changed();
  });
  child.on('error', () => {
    error = new SpeechScratchUnverified();
    changed();
  });
  child.on('close', (code, signal) => {
    if (buffer.length !== 0) error = new SpeechScratchUnverified();
    exited = true;
    exitCode = code;
    exitSignal = signal;
    changed();
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 16_384) {
      error = new SpeechScratchUnverified();
      changed();
      return;
    }
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const match = /^(JOY_SPEECH_SCRATCH_READY|JOY_SPEECH_SCRATCH_CLEAN) (.+)$/u.exec(line);
      if (match === null) {
        error = new SpeechScratchUnverified();
        changed();
        return;
      }
      try {
        const value: unknown = JSON.parse(match[2]!);
        if (typeof value !== 'object' || value === null) throw new Error('invalid');
        const receipt = value as Record<string, unknown>;
        if (receipt.nonce !== nonce || receipt.guardPid !== child.pid) throw new Error('identity');
        if (match[1] === 'JOY_SPEECH_SCRATCH_READY') {
          if (readyPath !== undefined || typeof receipt.path !== 'string') throw new Error('ready');
          const path = resolve(receipt.path);
          const expectedParent = resolve(parent);
          const actualParent = dirname(path);
          const sameParent =
            process.platform === 'win32'
              ? actualParent.toLowerCase() === expectedParent.toLowerCase()
              : actualParent === expectedParent;
          if (!sameParent || !/^\.joy-speech-[a-f0-9]{32}$/u.test(basename(path)))
            throw new Error('path');
          readyPath = path;
        } else {
          if (readyPath === undefined || clean) throw new Error('clean');
          clean = true;
        }
        changed();
      } catch {
        error = new SpeechScratchUnverified();
        changed();
        return;
      }
    }
  });
  async function waitFor(predicate: () => boolean, milliseconds: number): Promise<void> {
    const deadline = Date.now() + milliseconds;
    for (;;) {
      if (error !== undefined) throw new SpeechScratchUnverified();
      if (predicate()) return;
      if (exited || Date.now() >= deadline) throw new SpeechScratchUnverified();
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(
          () => {
            if (wake === notify) wake = undefined;
            resolveWait();
          },
          Math.max(1, deadline - Date.now()),
        );
        const notify = () => {
          clearTimeout(timer);
          resolveWait();
        };
        wake = notify;
      });
    }
  }
  child.stdin.write(nonce + '\n');
  try {
    await waitFor(() => readyPath !== undefined, 10_000);
  } catch (failure) {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    throw failure;
  }
  const path = readyPath!;
  let finished = false;
  return {
    path,
    async cleanup() {
      if (finished) throw new SpeechScratchUnverified();
      finished = true;
      try {
        child.stdin.end('cleanup\n');
        await waitFor(() => clean && exited, 10_000);
        if (exitCode !== 0 || exitSignal !== null || existsSync(path))
          throw new SpeechScratchUnverified();
      } catch {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        throw new SpeechScratchUnverified();
      }
    },
    async preserve() {
      if (finished) return;
      finished = true;
      child.stdin.end('preserve\n');
      try {
        await waitFor(() => exited, 10_000);
      } catch {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
    },
  };
}

/** Settle the guard even if removing a retained derivative fails. */
export async function settleSpeechScratch(
  scratch: SpeechScratch,
  removeDerivative?: () => void,
): Promise<void> {
  try {
    removeDerivative?.();
  } catch {
    await scratch.preserve();
    throw new SpeechScratchUnverified();
  }
  await scratch.cleanup();
}
