import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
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
  vi.unstubAllEnvs();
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

it.each([
  ['legacy JSON', ['--json']],
  ['versioned JSON', ['--format', 'json']],
  ['versioned NDJSON', ['--format', 'ndjson']],
] as const)(
  'retains the recovery key after a committed create loses its %s response',
  async (format, outputFlags) => {
    const root = mkdtempSync(join(qualifiedTestRoot(), 'joy-cli-create-outcome-'));
    fixtures.push(root);
    // Keep any runtime default paths inside this synthetic fixture as well as
    // passing explicit database and project roots to the create command.
    vi.stubEnv('JOY_MEDIA_HOME', join(root, 'joy-home'));
    vi.stubEnv('APPDATA', join(root, 'appdata'));
    vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const actualCreate = persistence.createFolderProject;
    const create = vi.spyOn(persistence, 'createFolderProject');
    let committedSuccessfully = false;
    create.mockImplementationOnce(async (options) => {
      committedSuccessfully = (await actualCreate(options)).ok;
      throw new Error('CANARY_PRIVATE_EXCEPTION');
    });
    const args = [
      'project',
      'create',
      'Synthetic',
      '--projects-root',
      root,
      '--sqlite-path',
      join(root, 'profile.sqlite'),
      ...outputFlags,
      ...(format === 'legacy JSON' ? [] : ['--idempotency-key', 'synthetic-folder-create']),
    ];
    expect(await runCli(args)).toBe(1);
    expect(committedSuccessfully).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    const text = output.mock.calls.map((call) => String(call[0])).join('');
    expect(text).not.toContain('CANARY_PRIVATE_EXCEPTION');
    const frames = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const error = format === 'legacy JSON' ? frames[0] : frames.at(-1).error;
    const usedRequest = create.mock.calls[0]![0].commit;
    expect(error).toMatchObject({
      code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
      requestKey: usedRequest.requestKey,
    });
    expect(frames.at(-1).projectId).toBe(usedRequest.projectId);
    if (format === 'legacy JSON')
      expect(usedRequest.requestKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
    else expect(usedRequest.requestKey).toBe('synthetic-folder-create');
    expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(1);

    // A deliberate replay of the identical synthetic request must find its
    // original receipt; the machine wrapper itself never retries the create.
    output.mockClear();
    expect(
      await runCli(
        format === 'legacy JSON' ? [...args, '--idempotency-key', error.requestKey] : args,
      ),
    ).toBe(0);
    expect(create).toHaveBeenCalledTimes(2);
    const replayFrames = output.mock.calls
      .map((call) => String(call[0]))
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const replay = format === 'legacy JSON' ? replayFrames[0] : replayFrames.at(-1).result;
    expect(replay).toMatchObject({
      projectId: usedRequest.projectId,
      requestKey: usedRequest.requestKey,
      replayed: true,
    });
    expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(1);
  },
);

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

it('retains explicit native creation and routes --native --projects-root to native .joyproj folder creation', async () => {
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
      'FolderNative',
      '--native',
      '--projects-root',
      root,
      '--sqlite-path',
      profile,
      '--json',
    ]),
  ).toBe(0);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
    kind: 'project-created',
    title: 'FolderNative',
  });
  expect(readdirSync(root).filter((name) => name.endsWith('.joyproj'))).toHaveLength(1);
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
