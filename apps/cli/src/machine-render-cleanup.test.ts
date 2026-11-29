import { describe, expect, it, vi } from 'vitest';
import { runMachineCommand, signalMachineCommand } from './machine-command.js';
import { emitStructuredCliValue } from './utils/logger.js';
import type { ParsedCommandLine } from './utils/flags.js';

describe('renderer cleanup machine error', () => {
  it('preserves unconfirmed cleanup over cancellation without exposing private details', async () => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      const parsed = {
        values: { format: 'json' },
        positionals: ['render', 'encode'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const code = await runMachineCommand(parsed, ['render'], async () => {
        expect(signalMachineCommand('SIGINT')).toBe(true);
        emitStructuredCliValue({
          kind: 'error',
          code: 'renderer_cleanup_unconfirmed',
          message: 'CANARY_PRIVATE',
        });
        return 1;
      });
      expect(code).toBe(1);
      const response = JSON.parse(output.join(''));
      expect(response.error.code).toBe('RENDERER_CLEANUP_UNCONFIRMED');
      expect(response.error.retryable).toBe(false);
      expect(output.join('')).not.toContain('CANARY_PRIVATE');
    } finally {
      write.mockRestore();
    }
  });
});
