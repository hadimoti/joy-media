/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`packages/openfilm/src/browser-memory.mjs`).
 * Per-browser working-set watchdog (`MEMORY_MAX_MB`, shared Windows PowerShell `WINDOWS_READER`,
 * macOS `footprint`, Linux `/proc/<pid>/status`) throwing typed `BrowserMemoryError`.
 */

import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Browser, CDPSession } from 'playwright-core';

const run = promisify(execFile);

/** The most one process of a headless browser may hold, in MB: a quarter of RAM, clamped to 2–8 GB. */
export const MEMORY_MAX_MB = Math.round(
  Math.min(8192, Math.max(2048, (totalmem() / 1048576) * 0.25)),
);
const WATCH_MS = 500;

/** Thrown when a headless browser exceeds its memory ceiling and is stopped/recycled. */
export class BrowserMemoryError extends Error {
  readonly mb: number;
  readonly maxMb: number;

  constructor(mb: number, maxMb = MEMORY_MAX_MB) {
    super(
      `the scene took more memory than this computer can spare (${(mb / 1024).toFixed(1)} GB, the most is ${(maxMb / 1024).toFixed(1)} GB) and was stopped`,
    );
    this.name = 'BrowserMemoryError';
    this.mb = mb;
    this.maxMb = maxMb;
  }
}

const exceeded = new WeakMap<object, { mb: number; maxMb: number }>();

/** How much (MB) the browser held when ended for memory; `null` if it was not. */
export const memoryExceeded = (browser: object): number | null => exceeded.get(browser)?.mb ?? null;

/** The typed `BrowserMemoryError` for a browser stopped for memory; `null` otherwise. */
export function memoryError(browser: object): BrowserMemoryError | null {
  const entry = exceeded.get(browser);
  return entry == null ? null : new BrowserMemoryError(entry.mb, entry.maxMb);
}

const windowsBrowsers = new Map<string, () => Promise<number[]>>();

function windowsProcessReader(browser: Browser): () => Promise<number[]> {
  let session: Promise<CDPSession> | undefined;
  let pending: Promise<number[]> | undefined;
  const read = async (): Promise<number[]> => {
    const current = (session ??= browser.newBrowserCDPSession());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('browser process list timed out')), 5000);
      timer.unref?.();
    });
    try {
      const request = current.then(
        (cdp) =>
          cdp.send('SystemInfo.getProcessInfo') as Promise<{
            processInfo: Array<{ id: number }>;
          }>,
      );
      const { processInfo } = await Promise.race([request, late]);
      return processInfo.map((p) => p.id);
    } catch {
      session = undefined;
      current.then((cdp) => cdp.detach()).catch(() => {});
      return [];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return () =>
    (pending ??= read().finally(() => {
      pending = undefined;
    }));
}

// One hidden PowerShell reader shared across all watched browsers on Windows.
const WINDOWS_READER = `
$ErrorActionPreference = 'Stop'
while ($null -ne ($line = [Console]::ReadLine())) {
  $ids = [int[]]$line.Split(' ')
  $rows = foreach ($p in [Diagnostics.Process]::GetProcesses()) {
    try {
      if ($ids -contains $p.Id) { "$($p.Id)=$($p.WorkingSet64)" }
    } finally { $p.Dispose() }
  }
  [Console]::WriteLine([string]($rows -join ' '))
}`;

interface WindowsReaderHandle {
  stop(failed?: boolean): void;
  read(ids: number[]): Promise<Map<number, number>>;
}

let windowsReader: WindowsReaderHandle | undefined;
let retryAfter = 0;

function startWindowsReader(): WindowsReaderHandle {
  const exe = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const child = spawn(
    exe,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_READER],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const pending: Array<(sizes: Map<number, number>) => void> = [];
  const gathering: Array<{ ids: number[]; resolve: (sizes: Map<number, number>) => void }> = [];
  let batchTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = (failed = false): void => {
    if (windowsReader !== reader) return;
    windowsReader = undefined;
    if (batchTimer !== undefined) clearTimeout(batchTimer);
    child.kill();
    if (failed) retryAfter = Date.now() + 30_000;
    for (const { resolve } of gathering.splice(0)) resolve(new Map());
    for (const done of pending.splice(0)) done(new Map());
  };
  const fail = (): void => stop(true);

  const flush = (): void => {
    const batch = gathering.splice(0);
    if (!batch.length) return;
    const pids = new Set(batch.flatMap((r) => r.ids));
    const deadline = setTimeout(fail, 5000);
    pending.push((sizes) => {
      clearTimeout(deadline);
      for (const { ids, resolve } of batch) {
        const own = new Map<number, number>();
        for (const id of ids) {
          const size = sizes.get(id);
          if (size !== undefined) own.set(id, size);
        }
        resolve(own);
      }
    });
    child.stdin.write([...pids].join(' ') + '\n');
  };

  const reader: WindowsReaderHandle = {
    stop,
    read(ids: number[]): Promise<Map<number, number>> {
      return new Promise((resolve) => {
        gathering.push({ ids, resolve });
        if (gathering.length > 1) return;
        if (windowsBrowsers.size > 1) batchTimer = setTimeout(flush, 10);
        else queueMicrotask(flush);
      });
    },
  };

  child.once('error', fail);
  child.once('close', fail);
  child.stdin.on('error', fail);
  createInterface({ input: child.stdout })
    .on('error', fail)
    .on('line', (line) => {
      const sizes = new Map<number, number>();
      for (const m of line.matchAll(/(\d+)=(\d+)/g)) {
        sizes.set(Number(m[1]), Number(m[2]) / 1048576);
      }
      pending.shift()?.(sizes);
      if (!pending.length && !gathering.length && !windowsBrowsers.size) stop();
    });
  return reader;
}

/** Returns PIDs belonging to the browser identified by `marker`. */
export async function processesOf(marker: string): Promise<number[]> {
  if (process.platform === 'win32') return (await windowsBrowsers.get(marker)?.()) ?? [];
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = stdout
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? '' }));
  const root = rows.find((r) => r.command.includes(marker));
  if (!root) return [];
  const pids = [root.pid];
  for (let i = 0; i < pids.length; i += 1) {
    for (const r of rows) {
      if (r.ppid === pids[i]) pids.push(r.pid);
    }
  }
  return pids;
}

const UNIT: Readonly<Record<string, number>> = {
  B: 1 / 1048576,
  KB: 1 / 1024,
  MB: 1,
  GB: 1024,
  TB: 1048576,
};

let supportsMinimum = true;

/** Reads each process's footprint / working set in MB, keyed by PID. */
export async function footprints(
  pids: readonly number[],
  minimumMB = 0,
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  if (process.platform === 'win32') {
    const ids = pids.filter((p) => Number.isInteger(p) && p > 0 && p <= 0x7fffffff);
    if (!ids.length || Date.now() < retryAfter) return out;
    return (windowsReader ??= startWindowsReader()).read(ids);
  }
  if (process.platform === 'darwin') {
    const targets = pids.flatMap((p) => ['-p', String(p)]);
    const options = { maxBuffer: 16 * 1024 * 1024 };
    const minimum = Math.floor(minimumMB);
    const filter = supportsMinimum && minimum > 0;
    const { stdout } = await run(
      '/usr/bin/footprint',
      filter ? ['--minFootprint', String(minimum), '-f', 'bytes', ...targets] : targets,
      options,
    ).catch(async (e: { stderr?: unknown; stdout?: unknown }) => {
      if (
        filter &&
        /unknown option|unrecognized option|illegal option|usage: footprint/i.test(String(e.stderr))
      ) {
        supportsMinimum = false;
        return run('/usr/bin/footprint', targets, options).catch((err: { stdout?: unknown }) => ({
          stdout: String(err.stdout ?? ''),
        }));
      }
      return { stdout: String(e.stdout ?? '') };
    });
    for (const m of stdout.matchAll(/\[(\d+)\]:.*?Footprint:\s*([\d.]+)\s*(B|KB|MB|GB|TB)/g)) {
      const unit = m[3] ?? 'MB';
      out.set(Number(m[1]), Number(m[2]) * (UNIT[unit] ?? 1));
    }
  } else if (process.platform === 'linux') {
    await Promise.all(
      pids.map(async (p) => {
        const status = await readFile(`/proc/${p}/status`, 'utf8').catch(() => '');
        const kb = status.match(/^VmRSS:\s*(\d+)\s*kB/m);
        if (kb) out.set(p, Number(kb[1]) / 1024);
      }),
    );
  }
  return out;
}

const READABLE =
  process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32';

const readMemory = async (marker: string, minimumMB: number): Promise<number[]> => {
  const pids = await processesOf(marker);
  if (process.platform === 'win32' && !windowsBrowsers.has(marker)) return [];
  return [...(await footprints(pids, minimumMB)).values()];
};

export interface GuardBrowserLike {
  on(event: 'disconnected', listener: () => void): void;
  close(): Promise<void>;
  newBrowserCDPSession?: (() => Promise<CDPSession>) | undefined;
}

export interface BrowserMemoryGuardOptions {
  readonly max?: number | undefined;
  readonly every?: number | undefined;
  readonly read?: ((marker: string) => Promise<number[]>) | undefined;
  readonly onSample?: ((maxProcessMb: number) => void) | undefined;
  readonly onExceeded?: ((error: BrowserMemoryError) => void) | undefined;
}

export interface BrowserMemoryGuardHandle {
  stop(): void;
}

/**
 * Watches `browser` until it disconnects or `stop()` is called.
 * When any browser process exceeds `max` MB, marks `memoryExceeded(browser)`, calls `onExceeded`,
 * and closes the browser cleanly.
 */
export function guard(
  browser: GuardBrowserLike,
  marker: string,
  {
    max = MEMORY_MAX_MB,
    every = WATCH_MS,
    read,
    onSample,
    onExceeded,
  }: BrowserMemoryGuardOptions = {},
): BrowserMemoryGuardHandle {
  const windows = !read && process.platform === 'win32';
  const sampler = read ?? (READABLE ? (name: string) => readMemory(name, max) : undefined);
  if (!sampler) {
    return { stop: () => undefined };
  }
  if (windows && typeof browser.newBrowserCDPSession === 'function') {
    windowsBrowsers.set(marker, windowsProcessReader(browser as unknown as Browser));
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (windows && windowsBrowsers.delete(marker) && !windowsBrowsers.size) {
      windowsReader?.stop();
    }
  };
  browser.on('disconnected', stop);

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const sizes = await sampler(marker);
      const most = Math.max(0, ...sizes);
      onSample?.(most);
      if (!stopped && most > max) {
        const rounded = Math.round(most);
        exceeded.set(browser, { mb: rounded, maxMb: max });
        stop();
        const err = new BrowserMemoryError(rounded, max);
        onExceeded?.(err);
        if (process.platform !== 'win32' && !read) {
          for (const pid of await processesOf(marker).catch(() => [])) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              /* already gone */
            }
          }
        }
        await browser.close().catch(() => {});
        return;
      }
    } catch {
      /* not read this tick */
    }
    if (!stopped) {
      timer = setTimeout(() => {
        void tick();
      }, every);
      timer.unref?.();
    }
  };

  timer = setTimeout(
    () => {
      void tick();
    },
    windows && !windowsReader ? 2 * every : every,
  );
  timer.unref?.();
  return { stop };
}
