import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('creates a folder, replays an identical request and refuses changed inputs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-folder-create-'));
  fixtures.push(root);
  const profile = join(root, 'profile.sqlite');
  const args = ['project', 'create', 'نمونه', '--projects-root', root, '--sqlite-path', profile,
    '--idempotency-key', 'create-one', '--json'];
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(await runCli(args)).toBe(0);
  const first = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(first).toMatchObject({ kind: 'project-created', title: 'نمونه', requestKey: 'create-one' });
  expect(readdirSync(root).filter(name => name.endsWith('.joyproj'))).toHaveLength(1);
  output.mockClear();
  expect(await runCli(args)).toBe(0);
  const replay = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(replay).toMatchObject({ projectId: first.projectId, revision: first.revision, replayed: true });
  output.mockClear();
  const changed = [...args];
  changed[2] = 'different';
  expect(await runCli(changed)).toBe(1);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({ code: 'PROJECT_CREATE_CONFLICT' });
  expect(readdirSync(root).filter(name => name.endsWith('.joyproj'))).toHaveLength(1);
});
