import { beforeEach, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';
import type * as NodeFs from 'node:fs';
import type * as ProjectPersistence from '@joy-media/project-persistence/desktop';

const synthetic = vi.hoisted(() => ({
  mkdir: vi.fn(),
  stat: vi.fn(),
  access: vi.fn(),
  reserve: vi.fn(),
  close: vi.fn(),
  create: vi.fn(),
}));

vi.mock('node:fs', async (original) => ({
  ...(await original<typeof NodeFs>()),
  mkdirSync: synthetic.mkdir,
  statSync: synthetic.stat,
  accessSync: synthetic.access,
}));
vi.mock('@joy-media/project-persistence/desktop', async (original) => ({
  ...(await original<typeof ProjectPersistence>()),
  SqliteProjectFolderCatalog: class {
    reserveCreateSeed = synthetic.reserve;
    close = synthetic.close;
  },
  createFolderProject: synthetic.create,
}));

import { handleProjectCommand } from './project-cmd.js';
import { CommandFailure } from '../utils/project-loader.js';

beforeEach(() => {
  vi.resetAllMocks();
  synthetic.stat.mockReturnValue({ isDirectory: () => true });
  synthetic.reserve.mockReturnValue({
    kind: 'seed',
    createdAt: '2026-01-01T00:00:00.000Z',
    replayed: false,
  });
  synthetic.create.mockResolvedValue({
    ok: true,
    value: { revision: 'revision-1', replayed: false },
  });
});

async function create(key = 'synthetic-key') {
  let output = '';
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const exit = await handleProjectCommand(['create', 'Synthetic'], {
      json: true,
      sqlitePath: 'synthetic/catalog.sqlite',
      projectsRoot: 'synthetic/projects',
      idempotencyKey: key,
    } as CliFlags);
    return { exit, body: JSON.parse(output) };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

it('reports a definite setup failure before reservation without exposing its detail', async () => {
  synthetic.mkdir.mockImplementationOnce(() => {
    throw new Error('CANARY_PRIVATE');
  });
  const { exit, body } = await create();
  expect(exit).toBe(1);
  expect(body.code).toBe('PROJECT_CREATE_FAILED');
  expect(JSON.stringify(body)).not.toContain('CANARY_PRIVATE');
  expect(synthetic.reserve).not.toHaveBeenCalled();
});

it.each(['reserve', 'close'] as const)(
  'keeps the outcome unknown when %s fails after reservation could start',
  async (phase) => {
    synthetic[phase].mockImplementationOnce(() => {
      throw new Error('CANARY_PRIVATE');
    });
    const { exit, body } = await create();
    expect(exit).toBe(1);
    expect(body).toMatchObject({
      code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
      requestKey: 'synthetic-key',
    });
    expect(JSON.stringify(body)).not.toContain('CANARY_PRIVATE');
  },
);

it('does not mistake an unexpected typed reservation exception for a definite refusal', async () => {
  synthetic.reserve.mockImplementationOnce(() => {
    throw new CommandFailure('PROJECT_FOLDER_BUSY', 'CANARY_PRIVATE');
  });
  const { body } = await create();
  expect(body.code).toBe('PROJECT_CREATE_OUTCOME_UNKNOWN');
  expect(JSON.stringify(body)).not.toContain('CANARY_PRIVATE');
});

it('retains the definite root-unavailable refusal before reservation', async () => {
  synthetic.access.mockImplementationOnce(() => {
    throw new Error('CANARY_PRIVATE');
  });
  const { body } = await create();
  expect(body.code).toBe('PROJECT_FOLDER_ROOT_UNAVAILABLE');
  expect(synthetic.reserve).not.toHaveBeenCalled();
});

it('describes a reserved identity conflict without assuming the cause', async () => {
  synthetic.reserve.mockReturnValue({ kind: 'conflict' });
  const { exit, body } = await create();
  expect(exit).toBe(1);
  expect(body.code).toBe('PROJECT_CREATE_CONFLICT');
  expect(body.message).not.toMatch(/already used for different project settings/);
});

it.each(['\ud800', '\udfff', '\ufffd\ud800'])(
  'rejects a malformed legacy key before hashing or reservation',
  async (key) => {
    const { exit } = await create(key);
    expect(exit).toBe(2);
    expect(synthetic.mkdir).not.toHaveBeenCalled();
    expect(synthetic.reserve).not.toHaveBeenCalled();
  },
);

it.each(['synthetic-😀', 'synthetic-\ufffd'])(
  'continues to accept a well-formed legacy key %s',
  async (key) => {
    const { exit, body } = await create(key);
    expect(exit).toBe(0);
    expect(body.requestKey).toBe(key);
  },
);
