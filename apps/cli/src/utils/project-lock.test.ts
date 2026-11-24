/* global process */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { withExclusiveLock } from './project-loader.js';

let directory: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
});

it('keeps a stale-looking lock while its writer is still alive', async () => {
  // A second module instance has its own reentrant lock state, as a second CLI process does.
  vi.resetModules();
  const contender = (await import('./project-loader.js')).withExclusiveLock;
  directory = mkdtempSync(join(tmpdir(), 'joy-cli-active-lock-'));
  const path = join(directory, 'project.json');
  const lock = `${path}.lock`;

  withExclusiveLock(path, () => {
    const now = Date.now();
    const tenMinutesAgo = new Date(now - 10 * 60_000);
    utimesSync(lock, tenMinutesAgo, tenMinutesAgo);
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 31_000);
    expect(() => contender(path, () => undefined)).toThrow(/Timed out waiting/);
    expect(existsSync(lock)).toBe(true);
  });

  expect(existsSync(lock)).toBe(false);
});

it('recovers the exact lock marker of a process that has exited', () => {
  const deadWriter = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  expect(deadWriter.status).toBe(0);
  directory = mkdtempSync(join(tmpdir(), 'joy-cli-exited-lock-'));
  const path = join(directory, 'project.json');
  const lock = `${path}.lock`;
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${deadWriter.pid}-0000000000000001`), '');
  expect(withExclusiveLock(path, () => 'resumed')).toBe('resumed');
  expect(existsSync(lock)).toBe(false);
});
