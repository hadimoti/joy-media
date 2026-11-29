import { describe, expect, it, vi } from 'vitest';
import { runMachineCommand } from './machine-command.js';
import { emitStructuredCliValue } from './utils/logger.js';
import type { ParsedCommandLine } from './utils/flags.js';

describe('native AAC machine error', () => {
  it('returns fixed actionable guidance without exposing the supplied error message', async () => {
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
        emitStructuredCliValue({
          kind: 'error',
          code: 'native_aac_unavailable',
          message: 'CANARY_PRIVATE',
        });
        return 1;
      });
      expect(code).toBe(1);
      const response = JSON.parse(output.join(''));
      expect(response.error.code).toBe('NATIVE_AAC_UNAVAILABLE');
      expect(response.error.message).toContain('FFmpeg');
      expect(response.error.remediation).toContain('ffprobe');
      expect(response.error.remediation).toContain('PATH');
      expect(output.join('')).not.toContain('CANARY_PRIVATE');
    } finally {
      write.mockRestore();
    }
  });
});
