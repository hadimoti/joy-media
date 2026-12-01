import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import * as persistence from '@joy-media/project-persistence/desktop';
import { FOLDER_CREATION_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('creates a folder, replays an identical request and refuses changed inputs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-folder-create-'));
  fixtures.push(root);
  const profile = join(root, 'profile.sqlite');
  const args = [
    'project',
    'create',
    'نمونه',
    '--projects-root',
    root,
    '--sqlite-path',
    profile,
    '--idempotency-key',
    'create-one',
    '--json',
  ];
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const initialExit = await runCli(args);
  expect(initialExit, JSON.stringify(output.mock.calls)).toBe(0);
  const first = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(first).toMatchObject({
    kind: 'project-created',
    title: 'نمونه',
    requestKey: 'create-one',
  });
  expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(1);
  output.mockClear();
  expect(await runCli(args)).toBe(0);
  const replay = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(replay).toMatchObject({
    projectId: first.projectId,
    revision: first.revision,
    replayed: true,
  });
  output.mockClear();
  const changed = [...args];
  changed[2] = 'different';
  expect(await runCli(changed)).toBe(1);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
    code: 'PROJECT_CREATE_CONFLICT',
  });
  expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(1);
});

it('retains a confirmed creation revision or original refusal with the fixed cleanup warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-create-cleanup-'));
  fixtures.push(root);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const create = vi.spyOn(persistence, 'createFolderProject');
  create.mockImplementationOnce(async (options) => ({
    ok: true,
    value: { projectId: options.commit.projectId, revision: 'revision-created', replayed: false },
    cleanupWarning: true,
  }));
  const args = [
    'project',
    'create',
    'New',
    '--projects-root',
    root,
    '--sqlite-path',
    join(root, 'profile.sqlite'),
    '--idempotency-key',
    'cleanup-create',
    '--format',
    'json',
  ];
  expect(await runCli(args)).toBe(0);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
    ok: true,
    result: { kind: 'project-created', revision: 'revision-created', cleanupWarning: true },
    warnings: [FOLDER_CREATION_CLEANUP_WARNING],
  });
  create.mockResolvedValueOnce({
    ok: false,
    code: 'changed',
    message: 'Original refusal',
    cleanupWarning: true,
  });
  expect(await runCli(args)).toBe(1);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
    ok: false,
    error: { code: 'PROJECT_FOLDER_CHANGED' },
    warnings: [FOLDER_CREATION_CLEANUP_WARNING],
  });
});

it('retains explicit native creation and rejects a conflicting folder root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-native-create-'));
  fixtures.push(root);
  const profile = join(root, 'profile.sqlite');
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(
    await runCli(['project', 'create', 'Native', '--native', '--sqlite-path', profile, '--json']),
  ).toBe(0);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
    kind: 'project-created',
    title: 'Native',
  });
  expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(0);
  output.mockClear();
  expect(
    await runCli([
      'project',
      'create',
      'Invalid',
      '--native',
      '--projects-root',
      root,
      '--sqlite-path',
      profile,
      '--json',
    ]),
  ).toBe(2);
  expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(0);
});

it('rejects the previously ignored output flag without creating anything', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-output-create-'));
  fixtures.push(root);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(
    await runCli([
      'project',
      'create',
      'Name',
      '--output',
      join(root, 'x.json'),
      '--sqlite-path',
      join(root, 'profile.sqlite'),
      '--json',
    ]),
  ).toBe(2);
  expect(readdirSync(root)).toEqual([]);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({ type: 'error' });
});

it('rejects an inaccessible projects root without leaving a pending create seed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-bad-root-'));
  fixtures.push(root);
  const blockedRoot = join(root, 'not-a-directory');
  writeFileSync(blockedRoot, 'occupied');
  const profile = join(root, 'profile.sqlite');
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  expect(
    await runCli([
      'project',
      'create',
      'Blocked',
      '--projects-root',
      blockedRoot,
      '--sqlite-path',
      profile,
      '--idempotency-key',
      'bad-root-key',
      '--json',
    ]),
  ).toBe(1);
  const body = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
  expect(body).toMatchObject({ type: 'error', code: 'PROJECT_FOLDER_ROOT_UNAVAILABLE' });
  expect(existsSync(blockedRoot)).toBe(true);
  const catalog = new persistence.SqliteProjectFolderCatalog(profile, { readOnly: true });
  try {
    expect(catalog.projectDisposition(body.projectId)).toEqual({ kind: 'unbound' });
  } finally {
    catalog.close();
  }
});
