import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createProjectDirectoryPicker } from './project-directory-picker.js';

let scratch: string | undefined;
afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

it('cancels without opening and authorizes only the selected directory for a single request', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'joy-picker-test-'));
  const parent = join(scratch, 'new-project-parent');
  mkdirSync(parent);
  const folder = join(scratch, 'Existing.joyproj');
  const choose = vi
    .fn<(kind: 'open' | 'location') => Promise<string | undefined>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(folder)
    .mockResolvedValueOnce(parent)
    .mockResolvedValueOnce(join(folder, 'assets'));
  const register = vi.fn(async () => ({ kind: 'opened', projectId: 'p1' }));
  const picker = createProjectDirectoryPicker({ choose, register });

  await expect(picker.pick('open')).resolves.toEqual({ kind: 'cancelled' });
  expect(register).not.toHaveBeenCalled();
  await expect(picker.pick('open')).resolves.toEqual({ kind: 'opened', projectId: 'p1' });
  expect(register).toHaveBeenCalledExactlyOnceWith(folder);

  const location = (await picker.pick('location')) as { kind: string; token: string; path: string };
  expect(location).toMatchObject({ kind: 'selected', path: parent });
  const commit = { projectId: 'p1', requestKey: 'key-1' };
  expect(picker.locationFor('forged', commit)).toBeUndefined();
  expect(picker.locationFor(location.token, commit)).toMatchObject({
    root: parent,
    parentIdentity: expect.stringMatching(/^\d+:\d+:\d+$/u),
  });
  expect(picker.locationFor(location.token, { ...commit, requestKey: 'key-2' })).toBeUndefined();
  expect(picker.locationFor(location.token, commit)).toMatchObject({
    root: parent,
    parentIdentity: expect.stringMatching(/^\d+:\d+:\d+$/u),
  });
  await expect(picker.pick('location')).resolves.toEqual({
    kind: 'error',
    code: 'project-container',
  });
});

it('does not open a second dialog while a project picker is running', async () => {
  let cancel!: () => void;
  const choose = vi.fn(
    () =>
      new Promise<undefined>((resolve) => {
        cancel = () => resolve(undefined);
      }),
  );
  const register = vi.fn();
  const picker = createProjectDirectoryPicker({ choose, register });
  const first = picker.pick('open');
  await expect(picker.pick('location')).resolves.toEqual({ kind: 'cancelled' });
  cancel();
  await expect(first).resolves.toEqual({ kind: 'cancelled' });
  expect(choose).toHaveBeenCalledOnce();
  expect(register).not.toHaveBeenCalled();
});
