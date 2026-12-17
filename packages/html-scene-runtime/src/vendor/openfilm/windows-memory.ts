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
 * Adapted from OpenFilm commit da6c2f0 (`plugins/film/lib/windows-memory.mjs`).
 * Windows commit-charge headroom monitoring (swapFree * 1024 < 1 GiB short threshold).
 */

import { freemem } from 'node:os';

/** Commit allowance last reported to this process when OS counters aren't directly exposed. */
let told: number | undefined;

export const tellCommitAvailable = (bytes: number | undefined): void => {
  told = bytes;
};

export interface WindowsMemoryRuntime {
  readonly platform: string;
  readonly getSystemMemoryInfo?: (() => { readonly swapFree?: number | undefined }) | undefined;
}

/**
 * On Windows, Electron/Chromium's `process.getSystemMemoryInfo().swapFree` is
 * `GlobalMemoryStatusEx.ullAvailPageFile` in KiB: remaining commit allowance.
 */
export function windowsCommitAvailable(
  runtime: WindowsMemoryRuntime = process as unknown as WindowsMemoryRuntime,
): number | undefined {
  if (runtime.platform !== 'win32') return undefined;
  try {
    const kb = runtime.getSystemMemoryInfo?.().swapFree;
    if (kb != null && Number.isFinite(kb) && kb >= 0) return kb * 1024;
  } catch {
    /* OS counters unavailable */
  }
  return told;
}

export interface WindowsMemorySnapshot {
  readonly free: number;
  readonly commit?: number | undefined;
}

export interface WindowsMemoryStats {
  freeMemoryAtStartBytes: number;
  minFreeMemoryBytes: number;
  commitAvailableAtStartBytes?: number;
  minCommitAvailableBytes?: number;
}

export interface WindowsMemoryWatcher {
  readonly stats: WindowsMemoryStats;
  short(): boolean;
  stop(): void;
}

const snapshot = (): WindowsMemorySnapshot => ({
  free: freemem(),
  commit: windowsCommitAvailable(),
});

/** Less than 1 GiB remaining commit/free memory is considered short. */
export const WINDOWS_COMMIT_SHORT_BYTES = 2 ** 30;
const LATELY_MS = 90_000;

/**
 * Watches Windows memory headroom while rendering.
 * `short()` reports whether headroom dropped below 1 GiB recently.
 */
export function watchWindowsMemory(
  options: {
    readonly read?: (() => WindowsMemorySnapshot) | undefined;
    readonly intervalMs?: number | undefined;
  } = {},
): WindowsMemoryWatcher {
  const read = options.read ?? snapshot;
  const intervalMs = options.intervalMs ?? 500;
  const first = read();
  const stats: WindowsMemoryStats = {
    freeMemoryAtStartBytes: first.free,
    minFreeMemoryBytes: first.free,
  };
  if (first.commit != null) stats.commitAvailableAtStartBytes = first.commit;
  let shortAt = -Infinity;

  const note = ({ free, commit }: WindowsMemorySnapshot): void => {
    stats.minFreeMemoryBytes = Math.min(stats.minFreeMemoryBytes, free);
    if (commit != null) {
      stats.minCommitAvailableBytes = Math.min(stats.minCommitAvailableBytes ?? commit, commit);
    }
    if (Math.min(free, commit ?? Infinity) < WINDOWS_COMMIT_SHORT_BYTES) {
      shortAt = Date.now();
    }
  };
  note(first);
  const timer = setInterval(() => note(read()), intervalMs);
  timer.unref?.();
  return {
    stats,
    short: () => Date.now() - shortAt < LATELY_MS,
    stop: () => clearInterval(timer),
  };
}
