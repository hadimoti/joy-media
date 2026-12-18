import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_COOPERATIVE_ABORT_GRACE_MS = 500;
const DEFAULT_TREE_KILL_TIMEOUT_MS = 5_000;
const WINDOWS_PID_CREATION_TOLERANCE_MS = 20_000;

export interface TerminableWorkerLike {
  terminate(): Promise<number> | number | void;
}

export interface ManagedChildProcess {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly spawnedAtMs: number;
  readonly exitPromise: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  terminate(options?: {
    readonly graceMs?: number;
    readonly reason?: string;
  }): Promise<ProcessTreeKillResult>;
}

export interface ProcessTreeKillResult {
  readonly pid: number | undefined;
  readonly exitedCleanly: boolean;
  readonly treeKilled: boolean;
  readonly pidReusedGuardTriggered: boolean;
  readonly reaped: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

async function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function raceWithTimeout<T, U>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => U,
): Promise<T | U> {
  if (ms <= 0) return onTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<U>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readWindowsPidStartTimeMs(pid: number): Promise<number | 'not-found' | 'unknown'> {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($null -eq $p) { 'NOT_FOUND' } else { $p.StartTime.ToUniversalTime().ToString('o') }`,
      ],
      { shell: false, windowsHide: true, timeout: 2_500 },
    );
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === 'NOT_FOUND') return 'not-found';
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Terminate a child process and its descendant process tree with cooperative grace,
 * Windows PID creation-time verification against PID reuse, and exit reaping.
 */
export async function terminateProcessTree(options: {
  readonly child?: ChildProcess;
  readonly pid?: number;
  readonly spawnedAtMs?: number;
  readonly graceMs?: number;
  readonly treeKillTimeoutMs?: number;
  readonly requestCooperativeStop?: () => void;
  readonly exitPromise?: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
}): Promise<ProcessTreeKillResult> {
  const pid = options.pid ?? options.child?.pid;
  const graceMs = Math.max(
    0,
    Math.min(5_000, options.graceMs ?? DEFAULT_COOPERATIVE_ABORT_GRACE_MS),
  );
  const treeKillTimeoutMs = Math.max(
    500,
    options.treeKillTimeoutMs ?? DEFAULT_TREE_KILL_TIMEOUT_MS,
  );

  const trackedExit =
    options.exitPromise ??
    (options.child !== undefined
      ? new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
          (resolve) => {
            const c = options.child!;
            if (c.exitCode !== null || c.signalCode !== null) {
              resolve({ code: c.exitCode, signal: c.signalCode });
              return;
            }
            c.once('close', (code, signal) => resolve({ code, signal }));
          },
        )
      : undefined);

  let exitedCleanly = false;
  if (options.requestCooperativeStop !== undefined) {
    try {
      options.requestCooperativeStop();
    } catch {
      // Ignore cooperative abort listener errors and escalate to tree kill.
    }
  } else if (
    options.child !== undefined &&
    options.child.exitCode === null &&
    options.child.signalCode === null
  ) {
    try {
      options.child.kill('SIGTERM');
    } catch {
      // Fall through to grace wait & OS tree kill.
    }
  }

  if (trackedExit !== undefined && graceMs > 0) {
    const winner = await raceWithTimeout(
      trackedExit.then((outcome) => ({ kind: 'exited' as const, outcome })),
      graceMs,
      () => ({ kind: 'timeout' as const }),
    );
    if (winner.kind === 'exited') {
      exitedCleanly = true;
      if (
        process.platform !== 'win32' &&
        pid !== undefined &&
        Number.isSafeInteger(pid) &&
        pid > 0
      ) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Process group already empty or exited.
        }
      }
      return {
        pid,
        exitedCleanly: true,
        treeKilled: false,
        pidReusedGuardTriggered: false,
        reaped: true,
        exitCode: winner.outcome.code,
        signal: winner.outcome.signal,
      };
    }
  } else if (pid !== undefined && !isProcessAlive(pid)) {
    return {
      pid,
      exitedCleanly: true,
      treeKilled: false,
      pidReusedGuardTriggered: false,
      reaped: true,
      exitCode: options.child?.exitCode ?? null,
      signal: options.child?.signalCode ?? null,
    };
  }

  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
    return {
      pid,
      exitedCleanly,
      treeKilled: false,
      pidReusedGuardTriggered: false,
      reaped: trackedExit === undefined,
      exitCode: null,
      signal: null,
    };
  }

  let treeKilled = false;
  let pidReusedGuardTriggered = false;

  if (process.platform === 'win32') {
    if (isProcessAlive(pid)) {
      let safeToKill = true;
      if (options.spawnedAtMs !== undefined) {
        const startMs = await readWindowsPidStartTimeMs(pid);
        if (startMs === 'not-found') {
          safeToKill = false;
        } else if (
          typeof startMs === 'number' &&
          Math.abs(startMs - options.spawnedAtMs) > WINDOWS_PID_CREATION_TOLERANCE_MS
        ) {
          safeToKill = false;
          pidReusedGuardTriggered = true;
        }
      }
      if (safeToKill && isProcessAlive(pid)) {
        try {
          await execFileAsync('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
            shell: false,
            windowsHide: true,
            timeout: treeKillTimeoutMs,
          });
          treeKilled = true;
        } catch {
          if (isProcessAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
              treeKilled = true;
            } catch {
              // ignore if exited concurrently
            }
          } else {
            treeKilled = true;
          }
        }
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already dead
      }
    }
    await delayMs(Math.min(200, graceMs > 0 ? graceMs : 150));
    try {
      // Signal the entire process group unconditionally so descendants are killed
      // even if the group leader already exited or became a zombie.
      process.kill(-pid, 'SIGKILL');
      treeKilled = true;
    } catch {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
          treeKilled = true;
        } catch {
          // already exited
        }
      }
    }
  }

  let exitCode: number | null = options.child?.exitCode ?? null;
  let signal: NodeJS.Signals | null = options.child?.signalCode ?? null;
  let reaped = false;
  if (trackedExit !== undefined) {
    const outcome = await raceWithTimeout(
      trackedExit.then((res) => ({ kind: 'reaped' as const, res })),
      treeKillTimeoutMs,
      () => ({ kind: 'timeout' as const }),
    );
    if (outcome.kind === 'reaped') {
      reaped = true;
      exitCode = outcome.res.code;
      signal = outcome.res.signal;
    }
  } else {
    const deadline = Date.now() + Math.min(2_000, treeKillTimeoutMs);
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await delayMs(25);
    }
    reaped = !isProcessAlive(pid);
  }

  return {
    pid,
    exitedCleanly,
    treeKilled,
    pidReusedGuardTriggered,
    reaped,
    exitCode,
    signal,
  };
}

/**
 * Spawn an isolated child process ready for deterministic cross-platform OS tree termination:
 * POSIX uses a dedicated process group (`detached: true`); Windows enables `windowsHide` and
 * tracks `spawnedAtMs` so PID-reuse checks protect `taskkill.exe /T /F`.
 */
export function spawnManagedTreeProcess(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, 'shell'> & { readonly detached?: boolean } = {},
): ManagedChildProcess {
  const spawnedAtMs = Date.now();
  const child = spawn(command, [...args], {
    ...options,
    shell: false,
    detached: options.detached ?? process.platform !== 'win32',
    windowsHide: options.windowsHide ?? true,
  });
  const pid = child.pid;
  const exitPromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: child.exitCode ?? 1, signal: child.signalCode }));
  });
  return {
    child,
    pid,
    spawnedAtMs,
    exitPromise,
    terminate(killOptions) {
      return terminateProcessTree({
        child,
        ...(pid === undefined ? {} : { pid }),
        spawnedAtMs,
        exitPromise,
        ...(killOptions?.graceMs === undefined ? {} : { graceMs: killOptions.graceMs }),
        requestCooperativeStop: () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        },
      });
    },
  };
}

export async function terminateWorkerWithGrace(options: {
  readonly worker: TerminableWorkerLike;
  readonly abortController?: AbortController;
  readonly settlePromise?: Promise<unknown>;
  readonly graceMs?: number;
}): Promise<{ readonly terminatedHard: boolean; readonly exitCode?: number | void }> {
  const graceMs = Math.max(
    0,
    Math.min(5_000, options.graceMs ?? DEFAULT_COOPERATIVE_ABORT_GRACE_MS),
  );
  options.abortController?.abort();
  if (options.settlePromise !== undefined && graceMs > 0) {
    const settled = await raceWithTimeout(
      options.settlePromise.then(
        () => true,
        () => true,
      ),
      graceMs,
      () => false,
    );
    if (settled) {
      return { terminatedHard: false };
    }
  }
  const exitCode = await options.worker.terminate();
  return { terminatedHard: true, exitCode };
}
