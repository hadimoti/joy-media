import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as persistence from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';

function fixture(): string {
  return mkdtempSync(
    join(qualifiedTestRoot(), 'joy-create-recovery-'),
  );
}

async function invoke(args: string[]) {
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const code = await runCli(args);
    const text = chunks.join('');
    return {
      code,
      text,
      frames: text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['folder', ['--format', 'json']],
  ['folder', ['--format', 'ndjson']],
  ['folder', ['--non-interactive']],
  ['folder', ['--request-id', 'synthetic-request']],
  ['native', ['--format', 'json']],
  ['native', ['--format', 'ndjson']],
  ['native', ['--non-interactive']],
  ['native', ['--request-id', 'synthetic-request']],
] as const)(
  'refuses a versioned %s create before storage without one valid key (%j)',
  async (kind, outputFlags) => {
    const root = fixture();
    const args = [
      'project',
      'create',
      'Synthetic',
      '--sqlite-path',
      join(root, 'catalog.sqlite'),
      ...(kind === 'native' ? ['--native'] : ['--projects-root', root]),
      ...outputFlags,
    ];
    const streaming = (outputFlags as readonly string[]).includes('ndjson');
    for (const key of [
      [],
      ['--idempotency-key='],
      ['--idempotency-key', '   '],
      ['--idempotency-key', 'x'.repeat(257)],
      ['--idempotency-key', '\ud800'],
      ['--idempotency-key', 'first', '--idempotency-key', 'second'],
    ]) {
      const result = await invoke([...args, ...key]);
      expect(result.code).toBe(2);
      expect(result.frames).toHaveLength(streaming ? 2 : 1);
      if (streaming) expect(result.frames[0]).toMatchObject({ type: 'started', sequence: 1 });
      expect(result.frames.at(-1)).toMatchObject({
        command: 'project create',
        ok: false,
        exitCode: 2,
        error: { code: 'PROJECT_CREATE_KEY_REQUIRED', retryable: false },
        ...(streaming ? { type: 'failed', sequence: 2 } : {}),
      });
      expect(result.frames.at(-1)).not.toHaveProperty('result');
      expect(readdirSync(root)).toEqual([]);
    }
  },
);

it.each(['json', 'ndjson'] as const)(
  'rejects an unrelated project selector in %s create',
  async (format) => {
    const root = fixture();
    const result = await invoke([
      'project',
      'create',
      'Synthetic',
      '--native',
      '--sqlite-path',
      join(root, 'catalog.sqlite'),
      '--project',
      'unrelated-project',
      '--idempotency-key',
      'synthetic-key',
      '--format',
      format,
    ]);
    expect(result.code).toBe(2);
    expect(result.frames.at(-1)).toMatchObject({ ok: false, error: { code: 'USAGE' } });
    expect(readdirSync(root)).toEqual([]);
  },
);

it.each(['json', 'ndjson'] as const)(
  'recovers a native create after its %s terminal is lost',
  async (format) => {
    const root = fixture();
    const databasePath = join(root, 'catalog.sqlite');
    const requestKey = 'synthetic-native-create';
    const args = [
      'project',
      'create',
      'Synthetic',
      '--native',
      '--sqlite-path',
      databasePath,
      '--idempotency-key',
      requestKey,
      '--format',
      format,
    ];
    const originalCommit = persistence.SqliteProjectHeadStore.prototype.commit;
    const commit = vi.spyOn(persistence.SqliteProjectHeadStore.prototype, 'commit');
    let committed: ReturnType<typeof originalCommit> | undefined;
    commit.mockImplementationOnce(function (this: persistence.SqliteProjectHeadStore, request) {
      committed = originalCommit.call(this, request);
      throw new Error('CANARY_PRIVATE_EXCEPTION');
    });

    const interrupted = await invoke(args);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(committed).toBeDefined();
    expect(committed!.projectId).toBe(
      'project-' +
        createHash('sha256')
          .update('joy-cli-native-create-v1\0')
          .update(requestKey)
          .digest('hex')
          .slice(0, 32),
    );
    expect(interrupted.text).not.toContain('CANARY_PRIVATE_EXCEPTION');
    expect(interrupted.frames.at(-1)).toMatchObject({
      ok: false,
      exitCode: 1,
      projectId: committed!.projectId,
      error: { code: 'PROJECT_CREATE_OUTCOME_UNKNOWN', retryable: false, requestKey },
      ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
    });

    // Discard the terminal response: the caller retained the key before launch.
    const replay = await invoke(args);
    expect(replay.code).toBe(0);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(replay.frames).toHaveLength(format === 'ndjson' ? 2 : 1);
    expect(replay.frames.at(-1)).toMatchObject({
      ok: true,
      exitCode: 0,
      projectId: committed!.projectId,
      result: {
        projectId: committed!.projectId,
        revision: committed!.resultingRevision,
        requestKey,
        replayed: true,
      },
      ...(format === 'ndjson' ? { type: 'completed', sequence: 2 } : {}),
    });
    expect(replay.frames.at(-1).result).not.toHaveProperty('tracks');
    const changedTitle = [...args];
    changedTitle[2] = 'Different synthetic title';
    for (const changed of [
      changedTitle,
      [...args, '--width', '640'],
      [...args, '--height', '720'],
      [...args, '--fps', '24'],
      [...args, '--duration', '120'],
    ]) {
      const conflict = await invoke(changed);
      expect(conflict.code).toBe(1);
      expect(conflict.frames.at(-1)).toMatchObject({
        ok: false,
        error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' },
      });
    }
    expect(commit).toHaveBeenCalledTimes(1);
    expect(persistence.readSavedProjectHead(databasePath, committed!.projectId)?.revision).toBe(
      committed!.resultingRevision,
    );
  },
);

it('preserves non-idempotent legacy native JSON creates', async () => {
  const root = fixture();
  const args = [
    'project',
    'create',
    'Synthetic',
    '--native',
    '--sqlite-path',
    join(root, 'catalog.sqlite'),
    '--idempotency-key',
    'legacy-ignored-key',
    '--json',
  ];
  const first = await invoke(args);
  const second = await invoke(args);
  expect(first.code).toBe(0);
  expect(second.code).toBe(0);
  expect(first.frames[0].projectId).not.toBe(second.frames[0].projectId);
});
