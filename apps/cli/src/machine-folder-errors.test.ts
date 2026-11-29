import { describe, expect, it, vi } from 'vitest';
import { runMachineCommand } from './machine-command.js';
import { emitStructuredCliValue } from './utils/logger.js';
import type { ParsedCommandLine } from './utils/flags.js';

const folderCodes = [
  'PROJECT_FOLDER_INVALID_INPUT', 'PROJECT_FOLDER_EXISTS', 'PROJECT_FOLDER_MISSING',
  'PROJECT_FOLDER_WRONG_PROJECT', 'PROJECT_FOLDER_DAMAGED', 'PROJECT_FOLDER_BUSY',
  'PROJECT_FOLDER_CHANGED', 'PROJECT_FOLDER_UNSAFE_PATH', 'PROJECT_FOLDER_READ_ONLY',
  'PROJECT_FOLDER_CLOSED', 'PROJECT_FOLDER_UNSUPPORTED', 'PROJECT_FOLDER_RECOVERY',
  'PROJECT_FOLDER_IO', 'PROJECT_FOLDER_CATALOG_UNREADABLE', 'PROJECT_FOLDER_BINDING_UNVERIFIED',
];

async function machineFailure(code: string) {
  const output: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output.push(String(chunk));
    return true;
  });
  try {
    const parsed = {
      values: { format: 'json', 'request-id': 'test-request' },
      positionals: ['project', 'show'], help: false, version: false, error: undefined,
    } satisfies ParsedCommandLine;
    const exitCode = await runMachineCommand(parsed, ['project'], async () => {
      emitStructuredCliValue({ kind: 'error', code, message: 'C:\\private\\CANARY_SECRET', path: 'CANARY_PATH' });
      return 1;
    });
    expect(exitCode).toBe(1);
    const text = output.join('');
    expect(text).not.toContain('CANARY');
    return JSON.parse(text);
  } finally { write.mockRestore(); }
}

describe('folder failures in machine envelopes', () => {
  it.each(folderCodes)('preserves known code %s using the redacted generic details', async code => {
    const response = await machineFailure(code);
    expect(response).toMatchObject({ schemaVersion: 1, requestId: 'test-request', command: 'project show',
      ok: false, exitCode: 1, warnings: [], error: { code,
        message: 'The saved project, plan, or media failed validation.', retryable: false,
        remediation: 'Check the supplied project, reviewed plan and available files.' } });
  });

  it('reports an uncertain rename outcome with fixed reconciliation guidance', async () => {
    const response = await machineFailure('PROJECT_RENAME_OUTCOME_UNKNOWN');
    expect(response.error).toEqual({
      code: 'PROJECT_RENAME_OUTCOME_UNKNOWN',
      message: 'The rename may have completed, but the project folder did not close cleanly.',
      retryable: false,
      remediation: 'Inspect the saved project. Retry only the exact original rename request, including its expected revision and idempotency key.',
    });
  });

  it('reports the exact per-original duplication size limit', async () => {
    const response = await machineFailure('PROJECT_DUPLICATE_MEDIA_LIMIT');
    expect(response.error).toMatchObject({
      code: 'PROJECT_DUPLICATE_MEDIA_LIMIT',
      message: 'A source original exceeds the 5 GiB per-original duplication limit.',
      retryable: false,
    });
  });

  it.each([true, false])('preserves the confirmed result or primary error and reports a fixed cleanup warning (success=%s)', async success => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      output.push(String(chunk)); return true;
    });
    try {
      const parsed = {
        values: { format: 'json', 'request-id': 'duplicate-cleanup', apply: true,
          'expected-revision': 'revision-1', 'idempotency-key': 'duplicate-key' },
        positionals: ['project', 'duplicate', 'source', 'Copy'], help: false, version: false, error: undefined,
      } satisfies ParsedCommandLine;
      const exitCode = await runMachineCommand(parsed, ['project'], async () => {
        emitStructuredCliValue(success
          ? { kind: 'project-duplicated', projectId: 'copy', resultingRevision: 'revision-2', cleanupWarning: true }
          : { type: 'error', code: 'PROJECT_FOLDER_MISSING', cleanupWarning: true });
        return success ? 0 : 1;
      });
      const result = JSON.parse(output.join(''));
      expect(exitCode).toBe(success ? 0 : 1);
      expect(result.warnings).toEqual(['Project duplication cleanup was not confirmed. Temporary media or open folder resources may remain.']);
      if (success) expect(result.result).toMatchObject({ resultingRevision: 'revision-2' });
      else expect(result.error.code).toBe('PROJECT_FOLDER_MISSING');
    } finally { write.mockRestore(); }
  });

  it.each([['create', 'New'], ['package', 'unpack', 'fixture.json']])('reports fixed creation cleanup warnings in the machine envelope', async (...positionals) => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true; });
    try {
      const parsed = {
        values: { format: 'json', 'request-id': 'creation-cleanup' },
        positionals: ['project', ...positionals], help: false, version: false, error: undefined,
      } satisfies ParsedCommandLine;
      const exitCode = await runMachineCommand(parsed, ['project'], async () => {
        emitStructuredCliValue({ type: 'error', code: 'PROJECT_FOLDER_CHANGED', cleanupWarning: true });
        return 1;
      });
      expect(exitCode).toBe(1);
      expect(JSON.parse(output.join(''))).toMatchObject({ ok: false, error: { code: 'PROJECT_FOLDER_CHANGED' },
        warnings: ['Project folder creation cleanup was not confirmed. Temporary media or open folder resources may remain.'] });
    } finally { write.mockRestore(); }
  });

  it('does not accept an unknown folder-prefixed code', async () => {
    const response = await machineFailure('PROJECT_FOLDER_UNRECOGNIZED');
    expect(response.error).toEqual({ code: 'COMMAND_FAILED', message: 'The command could not finish.',
      retryable: false, remediation: 'Inspect the local project and retry after resolving the problem.' });
  });
});
