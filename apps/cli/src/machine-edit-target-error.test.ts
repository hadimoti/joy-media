import { describe, expect, it, vi } from 'vitest';
import { CommandFailure, reportFailure } from './utils/project-loader.js';
import type * as EditCommand from './commands/edit-cmd.js';

vi.mock('./commands/edit-cmd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EditCommand>();
  return {
    ...actual,
    handleFolderAwareEdit: vi.fn(async (...args: Parameters<typeof actual.handleFolderAwareEdit>) =>
      reportFailure(
        new CommandFailure('EDIT_TARGET_MISSING', 'The saved track is unavailable.', 2),
        Boolean(args[1].json),
        'edit',
      ),
    ),
  };
});

import { runCli } from './cli.js';

describe('missing edit target output', () => {
  it.each(['json', 'ndjson'] as const)('preserves the typed failure in %s', async (format) => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      const exit = await runCli([
        'edit',
        'prepare',
        'track.setSolo',
        '--format',
        format,
        '--request-id',
        'target-test',
      ]);
      const frames = output
        .join('')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(exit).toBe(2);
      expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
      if (format === 'ndjson') expect(frames[0]).toMatchObject({ type: 'started', sequence: 1 });
      expect(frames.at(-1)).toMatchObject({
        command: 'edit prepare',
        requestId: 'target-test',
        ok: false,
        exitCode: 2,
        error: { code: 'EDIT_TARGET_MISSING', retryable: false },
        ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
      });
    } finally {
      write.mockRestore();
    }
  });

  it('keeps the legacy JSON failure unchanged', async () => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const exit = await runCli(['edit', 'prepare', 'track.setSolo', '--json']);
      expect(exit).toBe(2);
      expect(JSON.parse(output.join(''))).toEqual({
        type: 'error',
        code: 'EDIT_TARGET_MISSING',
        message: 'The saved track is unavailable.',
      });
    } finally {
      stderr.mockRestore();
      write.mockRestore();
    }
  });
});
